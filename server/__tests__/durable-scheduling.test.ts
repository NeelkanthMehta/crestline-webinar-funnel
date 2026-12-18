import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import { normalizePhoneKey, type QueryRunner } from '../db.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import {
  enqueueAndDispatchWhatsAppJob,
  parseJobPayload,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../whatsappJobs.ts';

interface MockLead {
  id: number;
  name: string;
  phone: string;
  booking_status: 'lead' | 'booked';
  created_at: string;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  dropoff_nudge_sent: boolean;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

interface MockWebinarReg {
  id: number;
  lead_id: number | null;
  webinar_start_utc: string;
  webinar_url: string;
  phone: string;
  full_name: string;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
}

function createSchedulingMockDb(initialNowMs = Date.parse('2026-12-18T10:00:00.000Z')) {
  let currentNowMs = initialNowMs;
  let nextJobId = 1;
  let nextLogId = 1;
  const leads: MockLead[] = [];
  const webinarRegs: MockWebinarReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let failFlagSyncOnce = false;

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      // 1. Stale processing recovery (> 5 min)
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*status = 'processing'[\s\S]*INTERVAL '5 minutes'/i.test(text)) {
        const cutoffMs = currentNowMs - 5 * 60 * 1000;
        const recoveredIds: Array<{ id: number }> = [];
        for (const job of jobs) {
          if (job.status === 'processing' && job.locked_at && new Date(job.locked_at).getTime() <= cutoffMs) {
            job.status = 'uncertain_timeout';
            job.locked_at = null;
            job.last_error_code = job.last_error_code || 'PROCESSING_INTERRUPTED';
            job.last_error_message =
              job.last_error_message ||
              'Worker stopped before provider confirmation was persisted; reconcile before retrying.';
            job.updated_at = new Date(currentNowMs).toISOString();
            recoveredIds.push({ id: job.id });
          }
        }
        return { rows: recoveredIds as unknown as T[], rowCount: recoveredIds.length };
      }

      // 2. Reconcile accepted jobs for flag sync
      if (/SELECT id, payload\s+FROM whatsapp_outbound_jobs\s+WHERE status = 'accepted'/i.test(text)) {
        const matched = jobs
          .filter(
            (j) =>
              j.status === 'accepted' &&
              ((j.lead_id !== null && j.workflow === 'video_dropoff_nudge') ||
                j.workflow === 'session_reminder')
          )
          .slice(0, Number(params[0] || 100));
        return {
          rows: matched.map((m) => ({ id: m.id, payload: m.payload })) as unknown as T[],
          rowCount: matched.length,
        };
      }

      // 3. Find due retryable jobs
      if (/FROM whatsapp_outbound_jobs\s+WHERE status IN \('pending', 'failed_retryable'\)/i.test(text)) {
        const due = jobs
          .filter(
            (j) =>
              (j.status === 'pending' || j.status === 'failed_retryable') &&
              new Date(j.next_attempt_at).getTime() <= currentNowMs &&
              j.attempts < j.max_attempts
          )
          .slice(0, Number(params[0] || 100));
        return { rows: due.map((d) => ({ ...d })) as unknown as T[], rowCount: due.length };
      }

      // 4. Claim existing due job by ID
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'[\s\S]*WHERE id = \$1/i.test(text)) {
        const id = Number(params[0]);
        const job = jobs.find((j) => j.id === id);
        if (
          !job ||
          (job.status !== 'pending' && job.status !== 'failed_retryable') ||
          new Date(job.next_attempt_at).getTime() > currentNowMs ||
          job.attempts >= job.max_attempts
        ) {
          return { rows: [], rowCount: 0 };
        }
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = new Date(currentNowMs).toISOString();
        job.updated_at = new Date(currentNowMs).toISOString();
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      // 5. Enqueue + atomic claim by job_key
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        const [
          jobKey,
          workflow,
          leadId,
          webinarRegId,
          phoneKey,
          destinationPhone,
          recipientName,
          payloadJson,
          maxAttempts,
        ] = params as [
          string,
          WhatsAppOutboundJobRow['workflow'],
          number | null,
          number | null,
          string,
          string,
          string,
          string,
          number,
        ];
        const existing = jobs.find((j) => j.job_key === jobKey);
        if (existing) {
          if (
            (existing.status === 'pending' || existing.status === 'failed_retryable') &&
            new Date(existing.next_attempt_at).getTime() <= currentNowMs &&
            existing.attempts < existing.max_attempts
          ) {
            existing.status = 'processing';
            existing.attempts += 1;
            existing.locked_at = new Date(currentNowMs).toISOString();
            existing.updated_at = new Date(currentNowMs).toISOString();
            return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }

        const nowIso = new Date(currentNowMs).toISOString();
        const created: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          workflow,
          lead_id: leadId,
          webinar_registration_id: webinarRegId,
          phone_key: phoneKey,
          destination_phone: destinationPhone,
          recipient_name: recipientName,
          payload: JSON.parse(payloadJson),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: maxAttempts,
          next_attempt_at: nowIso,
          locked_at: nowIso,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        jobs.push(created);
        return { rows: [{ ...created }] as unknown as T[], rowCount: 1 };
      }

      // 6. Finalize accepted
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*provider_message_id = \$3/i.test(text)) {
        const [id, provider, msgId, httpStatus, acceptedIso] = params as [
          number,
          string,
          string | null,
          number | null,
          string,
        ];
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = 'accepted';
          job.provider = provider;
          job.provider_message_id = msgId;
          job.locked_at = null;
          job.last_http_status = httpStatus;
          job.last_error_code = null;
          job.last_error_message = null;
          job.accepted_at = job.accepted_at || acceptedIso;
          job.updated_at = new Date(currentNowMs).toISOString();
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      // 7. Reconcile confirm_sent / requeue_retry
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*reconciled_at = \$3/i.test(text)) {
        const [id, msgId, nowIso] = params as [number, string | null, string];
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = 'accepted';
          job.provider_message_id = msgId;
          job.accepted_at = job.accepted_at || nowIso;
          job.reconciled_at = nowIso;
          job.locked_at = null;
          job.last_error_code = null;
          job.last_error_message = null;
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'failed_retryable'[\s\S]*reconciled_at = \$2/i.test(text)) {
        const [id, nowIso] = params as [number, string];
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = 'failed_retryable';
          job.reconciled_at = nowIso;
          job.next_attempt_at = nowIso;
          job.locked_at = null;
          job.max_attempts = Math.max(job.max_attempts, job.attempts + 1);
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      // 8. Finalize failed / dead_letter / uncertain_timeout / suppressed
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2/i.test(text)) {
        const [id, status, provider, httpStatus, errorCode, errorMessage, nextAttemptIso] = params as [
          number,
          WhatsAppOutboundJobRow['status'],
          string,
          number | null,
          string | null,
          string | null,
          string | null,
        ];
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = status;
          job.provider = provider;
          job.locked_at = null;
          job.last_http_status = httpStatus;
          job.last_error_code = errorCode;
          job.last_error_message = errorMessage;
          if (nextAttemptIso) job.next_attempt_at = nextAttemptIso;
          job.updated_at = new Date(currentNowMs).toISOString();
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      // 9. Due drop-off nudges query
      if (/FROM leads\s+WHERE booking_status = 'lead'/i.test(text)) {
        const thirtyMinAgo = currentNowMs - 30 * 60 * 1000;
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'lead' || l.dropoff_nudge_sent) return false;
          if (new Date(l.created_at).getTime() > thirtyMinAgo) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          const existingJob = jobs.find(
            (j) =>
              j.job_key === `video_dropoff_nudge:lead:${l.id}` &&
              ['accepted', 'processing', 'uncertain_timeout', 'suppressed', 'dead_letter'].includes(
                j.status
              )
          );
          if (existingJob) return false;
          const unresolvedLog = logs.some(
            (log) =>
              log.leadId === l.id &&
              log.workflow === 'video_dropoff_nudge' &&
              log.status === 'uncertain_timeout' &&
              !log.reconciledAt
          );
          return !unresolvedLog;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 10. Due appointment reminders query
      if (/FROM leads\s+WHERE booking_status = 'booked'/i.test(text)) {
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'booked' || !l.appointment_start_at) return false;
          if (new Date(l.appointment_start_at).getTime() <= currentNowMs) return false;
          if (l.reminder_24h_sent && l.reminder_1h_sent) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          const unresolvedLog = logs.some(
            (log) =>
              log.leadId === l.id &&
              log.workflow === 'session_reminder' &&
              log.status === 'uncertain_timeout' &&
              !log.reconciledAt
          );
          return !unresolvedLog;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 11. Due webinar reminders query
      if (/FROM webinar_registrations wr/i.test(text)) {
        const matched = webinarRegs.filter((wr) => {
          if (new Date(wr.webinar_start_utc).getTime() <= currentNowMs) return false;
          if (wr.reminder_24h_sent && wr.reminder_1h_sent) return false;
          const lead = wr.lead_id ? leads.find((l) => l.id === wr.lead_id) : null;
          if (!lead || lead.whatsapp_opt_out || lead.whatsapp_suppressed || lead.whatsapp_opt_in !== true) {
            return false;
          }
          return true;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 12. Legacy flag updates
      if (/UPDATE leads SET dropoff_nudge_sent = TRUE/i.test(text)) {
        if (failFlagSyncOnce) {
          failFlagSyncOnce = false;
          throw new Error('Simulated crash before leads flag update');
        }
        const lead = leads.find((l) => l.id === Number(params[0]) && !l.dropoff_nudge_sent);
        if (lead) lead.dropoff_nudge_sent = true;
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_24h_sent = TRUE/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]) && !l.reminder_24h_sent);
        if (lead) lead.reminder_24h_sent = true;
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_1h_sent = TRUE/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]) && !l.reminder_1h_sent);
        if (lead) lead.reminder_1h_sent = true;
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_24h_sent = TRUE/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]) && !r.reminder_24h_sent);
        if (reg) reg.reminder_24h_sent = true;
        return { rows: [], rowCount: reg ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_1h_sent = TRUE/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]) && !r.reminder_1h_sent);
        if (reg) reg.reminder_1h_sent = true;
        return { rows: [], rowCount: reg ? 1 : 0 };
      }

      if (/UPDATE whatsapp_message_logs\s+SET reconciled_at/i.test(text)) {
        const [jobId, nowIso] = params as [number, string];
        for (const l of logs) {
          if (l.jobId === jobId && l.status === 'uncertain_timeout') {
            l.reconciledAt = nowIso;
          }
        }
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in scheduling mock DB: ${text}`);
    },
  };

  return {
    runner,
    leads,
    webinarRegs,
    jobs,
    logs,
    setNowMs: (ms: number) => {
      currentNowMs = ms;
    },
    advanceMs: (delta: number) => {
      currentNowMs += delta;
    },
    getNowMs: () => currentNowMs,
    triggerFlagSyncFailureOnce: () => {
      failFlagSyncOnce = true;
    },
    nextLogId: () => nextLogId++,
  };
}

function createServiceHarness(
  db: ReturnType<typeof createSchedulingMockDb>,
  providerRef: { current: 'aisensy' | 'wanotifier' },
  fetchHandler: (url: string, body: Record<string, unknown>, init?: RequestInit) => Promise<Response>
) {
  const providerCalls: Array<{ provider: string; workflow: string; phone: string }> = [];

  const service = createWhatsAppService({
    getEnv: () => ({
      WHATSAPP_PROVIDER: providerRef.current,
      AISENSY_API_KEY: 'aisensy-key',
      AISENSY_FUNNEL_CAMPAIGN: 'funnel_link_reply',
      AISENSY_ALERT_CAMPAIGN: 'downline_lead_alert',
      AISENSY_BOOKING_CAMPAIGN: 'booking_confirmed',
      AISENSY_NUDGE_CAMPAIGN: 'video_dropoff_nudge',
      AISENSY_REMINDER_CAMPAIGN: 'session_reminder',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/f',
      WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/a',
      WANOTIFIER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/b',
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n',
      WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/r',
    }),
    timeoutMs: 100,
    maxAttempts: 1, // Outbox owns bounded retry cadence safely across cron ticks
    checkConsent: async (phoneKey) => {
      const lead = db.leads.find((l) => normalizePhoneKey(l.phone) === phoneKey);
      if (lead && (lead.whatsapp_opt_out || lead.whatsapp_suppressed)) {
        return { allowed: false, reasonCode: 'RECIPIENT_OPTED_OUT', reasonMessage: 'Opted out' };
      }
      return { allowed: true, reasonCode: null, reasonMessage: null };
    },
    logAttempt: async (entry) => {
      const id = db.nextLogId();
      db.logs.push({ ...entry, id, reconciledAt: null });
      return id;
    },
    fetchImpl: (async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      providerCalls.push({
        provider: providerRef.current,
        workflow: String(body.workflow || body.campaignName || 'unknown'),
        phone: String(
          (body.recipient as Record<string, unknown> | undefined)?.phone || body.destination || ''
        ),
      });
      return fetchHandler(url, body, init);
    }) as typeof fetch,
  });

  return { service, providerCalls };
}

describe('PostgreSQL durable WhatsApp scheduling & migration safety', () => {
  it('1 & 2. processes pending nudge, Cal ID, and webinar reminders once and skips already-sent reminders', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createSchedulingMockDb(baseMs);
    db.leads.push(
      {
        id: 1,
        name: 'Dropoff Prospect',
        phone: '9811110001',
        booking_status: 'lead',
        created_at: new Date(baseMs - 45 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      },
      {
        id: 2,
        name: 'Cal Prospect',
        phone: '9811110002',
        booking_status: 'booked',
        created_at: new Date(baseMs - 120 * 60 * 1000).toISOString(),
        appointment_start_at: new Date(baseMs + 20 * 60 * 60 * 1000).toISOString(), // 20h ahead -> 24h window
        appointment_join_url: 'https://cal.id/rajiv/call-2',
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      },
      {
        id: 3,
        name: 'Already Sent Prospect',
        phone: '9811110003',
        booking_status: 'lead',
        created_at: new Date(baseMs - 60 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: true, // already sent!
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      }
    );
    db.webinarRegs.push({
      id: 11,
      lead_id: 2,
      webinar_start_utc: new Date(baseMs + 30 * 60 * 1000).toISOString(), // 30m ahead -> 1h window
      webinar_url: 'https://webinar.gg/join/tok11',
      phone: '9811110002',
      full_name: 'Cal Prospect',
      reminder_24h_sent: true,
      reminder_1h_sent: false,
    });

    const providerRef = { current: 'wanotifier' as const };
    const { service, providerCalls } = createServiceHarness(db, providerRef, async () =>
      new Response(JSON.stringify({ ok: true, id: `wamid_${providerCalls.length}` }), { status: 200 })
    );

    const summary = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });

    assert.equal(summary.nudges, 1);
    assert.equal(summary.reminders, 2); // 1 Cal 24h + 1 Webinar 1h
    assert.equal(providerCalls.length, 3);
    assert.equal(db.leads[0].dropoff_nudge_sent, true);
    assert.equal(db.leads[1].reminder_24h_sent, true);
    assert.equal(db.leads[1].reminder_1h_sent, false);
    assert.equal(db.webinarRegs[0].reminder_1h_sent, true);
    assert.equal(db.jobs.length, 3);
    assert.ok(db.jobs.every((j) => j.status === 'accepted' && j.provider === 'wanotifier'));

    // Re-running cron immediately -> already-sent reminders & nudge are NEVER duplicated
    const secondSummary = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(secondSummary.nudges, 0);
    assert.equal(secondSummary.reminders, 0);
    assert.equal(providerCalls.length, 3);
  });

  it('3 & 8. prevents duplicate sends across concurrent cron runs and duplicate enqueues', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createSchedulingMockDb(baseMs);
    db.leads.push({
      id: 21,
      name: 'Concurrent Lead',
      phone: '9822220001',
      booking_status: 'lead',
      created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
      appointment_start_at: null,
      appointment_join_url: null,
      dropoff_nudge_sent: false,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    });

    const providerRef = { current: 'wanotifier' as const };
    const { service, providerCalls } = createServiceHarness(db, providerRef, async () => {
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify({ id: 'wamid_concurrent' }), { status: 200 });
    });

    const [s1, s2] = await Promise.all([
      runWhatsAppCronCycle({
        runner: db.runner,
        sendWhatsAppNotification: (req) => service.sendNotification(req),
        getNowMs: db.getNowMs,
      }),
      runWhatsAppCronCycle({
        runner: db.runner,
        sendWhatsAppNotification: (req) => service.sendNotification(req),
        getNowMs: db.getNowMs,
      }),
    ]);

    assert.equal(s1.nudges + s2.nudges, 1);
    assert.equal(providerCalls.length, 1);

    // Direct duplicate jobKey enqueue after accepted also returns claimed: false
    const dupAttempt = await enqueueAndDispatchWhatsAppJob(
      {
        jobKey: 'video_dropoff_nudge:lead:21',
        workflow: 'video_dropoff_nudge',
        destinationPhone: '9822220001',
        leadId: 21,
        variables: { leadName: 'Concurrent Lead' },
      },
      { runner: db.runner, sendWhatsAppNotification: (req) => service.sendNotification(req) }
    );
    assert.equal(dupAttempt.claimed, false);
    assert.equal(providerCalls.length, 1);
  });

  it('4 & 5. holds provider timeouts and interrupted processing safely for reconciliation without auto-resending', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createSchedulingMockDb(baseMs);
    db.leads.push(
      {
        id: 31,
        name: 'Timeout Lead',
        phone: '9833330001',
        booking_status: 'lead',
        created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      },
      {
        id: 32,
        name: 'Lost Flag Sync Lead',
        phone: '9833330002',
        booking_status: 'lead',
        created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      }
    );

    const providerRef = { current: 'wanotifier' as const };
    const { service, providerCalls } = createServiceHarness(db, providerRef, async (_url, body, init) => {
      if ((body.recipient as Record<string, unknown>)?.name === 'Timeout Lead') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Timed out');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return new Response(JSON.stringify({ id: 'wamid_accepted_before_crash' }), { status: 200 });
    });

    // Lead 32 accepted by provider, THEN flag write crashes before updating leads table
    db.triggerFlagSyncFailureOnce();
    await assert.rejects(
      runWhatsAppCronCycle({
        runner: db.runner,
        sendWhatsAppNotification: (req) => service.sendNotification(req),
        getNowMs: db.getNowMs,
      }),
      /Simulated crash/
    );

    // Lead 31 timed out before crash OR let's run cron after restart
    const afterCrash = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });

    // Lead 31's job was accepted before crash -> its flag is synced WITHOUT resending!
    assert.equal(afterCrash.acceptedFlagsSynced, 1);
    assert.equal(db.leads[0].dropoff_nudge_sent, false); // timed out
    assert.equal(db.leads[1].dropoff_nudge_sent, true); // synced!
    const timeoutJob = db.jobs.find((j) => j.lead_id === 31);
    assert.equal(timeoutJob?.status, 'uncertain_timeout');

    // Subsequent cron run NEVER auto-retries uncertain_timeout Lead 31
    const thirdRun = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(thirdRun.nudges, 0);
    assert.equal(providerCalls.length, 2); // 1 for Lead 31 (timeout) + 1 for Lead 32 (accepted)

    // Operator confirms Lead 31 actually went out -> syncs flag cleanly
    const reconciled = await reconcileOutboundWhatsAppJob(
      timeoutJob!.id,
      'confirm_sent',
      { providerMessageId: 'wamid_confirmed_from_dashboard' },
      db.runner
    );
    assert.equal(reconciled.status, 'accepted');
    assert.equal(reconciled.flagSynced, true);
    assert.equal(db.leads[0].dropoff_nudge_sent, true);

    // Stale 'processing' lock > 5 min (mid-HTTP crash / lost response) transitions to uncertain_timeout
    db.jobs.push({
      id: 999,
      job_key: 'booking_confirmed:lead:31:cal:crashed',
      workflow: 'booking_confirmed',
      lead_id: 31,
      webinar_registration_id: null,
      phone_key: '9833330001',
      destination_phone: '9833330001',
      recipient_name: 'Timeout Lead',
      payload: parseJobPayload({
        variables: { recipientName: 'Timeout Lead', sessionTimeLabel: '7 PM', actionUrl: 'https://cal.id/x' },
      }),
      status: 'processing',
      provider: 'wanotifier',
      provider_message_id: null,
      attempts: 1,
      max_attempts: 5,
      next_attempt_at: new Date(baseMs).toISOString(),
      locked_at: new Date(baseMs - 10 * 60 * 1000).toISOString(),
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: new Date(baseMs - 10 * 60 * 1000).toISOString(),
      updated_at: new Date(baseMs - 10 * 60 * 1000).toISOString(),
    });
    const staleRecovery = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(staleRecovery.staleRecoveredToUncertain, 1);
    assert.equal(db.jobs.find((j) => j.id === 999)?.status, 'uncertain_timeout');
    assert.equal(providerCalls.length, 2); // never blindly resent!
  });

  it('6 & 7. retries transient failures with backoff, recovers after restart, and dead-letters permanent errors', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createSchedulingMockDb(baseMs);
    db.leads.push(
      {
        id: 41,
        name: 'Transient User',
        phone: '9844440001',
        booking_status: 'lead',
        created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      },
      {
        id: 42,
        name: 'AuthFail User',
        phone: '9844440002',
        booking_status: 'lead',
        created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      }
    );

    let transientCount = 0;
    const providerRef = { current: 'wanotifier' as const };
    const { service, providerCalls } = createServiceHarness(db, providerRef, async (_url, body) => {
      const name = (body.recipient as Record<string, unknown>)?.name;
      if (name === 'AuthFail User') {
        return new Response(JSON.stringify({ message: 'Invalid webhook secret' }), { status: 401 });
      }
      transientCount += 1;
      if (transientCount === 1) {
        return new Response('Upstream 503', { status: 503 });
      }
      return new Response(JSON.stringify({ id: 'wamid_retry_success' }), { status: 200 });
    });

    const first = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(first.nudges, 0);
    assert.equal(first.deadLettered, 1);
    const transientJob = db.jobs.find((j) => j.lead_id === 41);
    const permanentJob = db.jobs.find((j) => j.lead_id === 42);
    assert.equal(transientJob?.status, 'failed_retryable');
    assert.equal(permanentJob?.status, 'dead_letter');
    assert.equal(providerCalls.length, 2);

    // Before backoff expires -> NOT retried yet
    db.advanceMs(10 * 1000);
    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(providerCalls.length, 2);

    // After backoff expires (e.g. server restarted) -> retries transient ONLY, dead_letter stays untouched
    db.advanceMs(90 * 1000);
    const recovered = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(recovered.retriesRecovered, 1);
    assert.equal(recovered.nudges, 1);
    assert.equal(providerCalls.length, 3);
    assert.equal(db.leads[0].dropoff_nudge_sent, true);
    assert.equal(db.leads[1].dropoff_nudge_sent, false);
  });

  it('9. rollback safety: AiSensy never resends WANotifier-accepted jobs but delivers queued/new windows', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createSchedulingMockDb(baseMs);
    db.leads.push(
      {
        id: 51,
        name: 'AlreadySentOnWaNotifier',
        phone: '9855550001',
        booking_status: 'lead',
        created_at: new Date(baseMs - 40 * 60 * 1000).toISOString(),
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      },
      {
        id: 52,
        name: 'QueuedDuringCutover',
        phone: '9855550002',
        booking_status: 'booked',
        created_at: new Date(baseMs - 120 * 60 * 1000).toISOString(),
        appointment_start_at: new Date(baseMs + 5 * 60 * 60 * 1000).toISOString(), // 5h -> 24h window first, then 1h later
        appointment_join_url: 'https://cal.id/rajiv/52',
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      }
    );

    const providerRef = { current: 'wanotifier' as 'aisensy' | 'wanotifier' };
    const { service, providerCalls } = createServiceHarness(db, providerRef, async (_url, body) => {
      if (providerRef.current === 'wanotifier' && body.workflow === 'session_reminder') {
        // Simulated WANotifier reminder outage triggering emergency rollback
        return new Response('WANotifier 502', { status: 502 });
      }
      return new Response(JSON.stringify({ id: `msg_${providerCalls.length}` }), { status: 200 });
    });

    // Step 1: Under WANotifier -> Lead 51 nudge is ACCEPTED; Lead 52 24h reminder fails 502 (queued failed_retryable)
    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(db.jobs.find((j) => j.job_key === 'video_dropoff_nudge:lead:51')?.provider, 'wanotifier');
    assert.equal(db.jobs.find((j) => j.job_key === 'video_dropoff_nudge:lead:51')?.status, 'accepted');
    assert.equal(
      db.jobs.find((j) => j.job_key === 'session_reminder:lead:52:24h')?.status,
      'failed_retryable'
    );

    // Step 2: Emergency rollback -> switch WHATSAPP_PROVIDER back to 'aisensy' + advance 2 min past backoff
    providerRef.current = 'aisensy';
    db.advanceMs(2 * 60 * 1000);

    // Even if an external glitch cleared leads[0].dropoff_nudge_sent = false, AiSensy MUST NOT resend Lead 51!
    db.leads[0].dropoff_nudge_sent = false;

    const rollbackSummary = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(rollbackSummary.retriesRecovered, 1); // Lead 52 24h recovered via AiSensy!
    assert.equal(rollbackSummary.acceptedFlagsSynced, 1); // Lead 51 flag re-synced without resend!
    assert.equal(db.leads[0].dropoff_nudge_sent, true);

    const aisensyCalls = providerCalls.filter((c) => c.provider === 'aisensy');
    assert.equal(aisensyCalls.length, 1);
    assert.equal(aisensyCalls[0].phone, '919855550002');
    assert.equal(aisensyCalls[0].workflow, 'session_reminder');
  });
});
