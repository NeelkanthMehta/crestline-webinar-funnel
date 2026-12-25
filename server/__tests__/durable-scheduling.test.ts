import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

const _origWaEnabled = process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED;
before(() => {
  process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED = 'true';
});
after(() => {
  if (_origWaEnabled === undefined) delete process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED;
  else process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED = _origWaEnabled;
});
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import { normalizePhoneKey, type QueryRunner } from '../db.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import {
  enqueueAndDispatchWhatsAppJob,
  parseJobPayload,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';

interface MockLead {
  id: number;
  name: string;
  phone: string;
  ref_id?: string | null;
  assigned_downline_id?: number | null;
  booking_status: 'lead' | 'booked';
  created_at: string;
  booked_at?: string | null;
  nudge_anchor_at?: string | null;
  nudge_stage_sent?: number;
  nudge_cancelled_at?: string | null;
  booking_cancelled_at?: string | null;
  last_morning_reminder_date?: string | null;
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
  webinar_id?: string;
  webinar_start_utc: string;
  webinar_url: string;
  phone: string;
  full_name: string;
  created_at?: string;
  status?: 'confirmed' | 'cancelled';
  cancelled_at?: string | null;
  last_morning_reminder_date?: string | null;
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
          .filter((j) => j.status === 'accepted')
          .slice(0, Number(params[0] || 100));
        return {
          rows: matched.map((m) => ({ id: m.id, payload: m.payload })) as unknown as T[],
          rowCount: matched.length,
        };
      }

      // 3. Find due retryable/pending jobs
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

      // 3b. Pre-dispatch live checks
      if (/SELECT id, booking_status, created_at, nudge_anchor_at[\s\S]*FROM leads[\s\S]*WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead
            ? ([
                {
                  id: lead.id,
                  booking_status: lead.booking_status,
                  created_at: lead.created_at,
                  nudge_anchor_at: lead.nudge_anchor_at ?? null,
                  nudge_stage_sent: lead.nudge_stage_sent ?? 0,
                  nudge_cancelled_at: lead.nudge_cancelled_at ?? null,
                  booking_cancelled_at: lead.booking_cancelled_at ?? null,
                  whatsapp_opt_in: lead.whatsapp_opt_in,
                  whatsapp_opt_out: lead.whatsapp_opt_out,
                  whatsapp_suppressed: lead.whatsapp_suppressed,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      if (/SELECT booking_status, booking_cancelled_at, appointment_start_at[\s\S]*FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead
            ? ([
                {
                  booking_status: lead.booking_status,
                  booking_cancelled_at: lead.booking_cancelled_at ?? null,
                  appointment_start_at: lead.appointment_start_at,
                  whatsapp_opt_in: lead.whatsapp_opt_in,
                  whatsapp_opt_out: lead.whatsapp_opt_out,
                  whatsapp_suppressed: lead.whatsapp_suppressed,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      if (/SELECT (?:wr\.)?id(?:\s+FROM webinar_registrations wr[\s\S]*WHERE wr\.lead_id = \$1|\s+FROM webinar_registrations\s+WHERE lead_id = \$1)/i.test(text)) {
        const reg = webinarRegs.find(
          (r) => r.lead_id === Number(params[0]) && (r.status ?? 'confirmed') === 'confirmed' && !r.cancelled_at
        );
        return { rows: reg ? ([{ id: reg.id }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at, webinar_start_utc\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        return {
          rows: reg
            ? ([
                {
                  status: reg.status ?? 'confirmed',
                  cancelled_at: reg.cancelled_at ?? null,
                  webinar_start_utc: reg.webinar_start_utc,
                },
              ] as unknown as T[])
            : [],
          rowCount: reg ? 1 : 0,
        };
      }

      if (/SELECT id(?:, status, last_error_code)? FROM whatsapp_outbound_jobs\s+WHERE[\s\S]*lead_id = \$1[\s\S]*status IN \('suppressed', 'dead_letter'/i.test(text)) {
        const [leadId, workflows, excludeId, phoneKey] = params as [
          number,
          string[],
          number,
          string | undefined,
        ];
        const hit = jobs.find(
          (j) =>
            (j.lead_id === leadId ||
              (phoneKey !== undefined &&
                j.phone_key === phoneKey &&
                Date.parse(String(j.created_at)) >= currentNowMs - 72 * 60 * 60 * 1000)) &&
            workflows.includes(j.workflow) &&
            (j.status === 'suppressed' || j.status === 'dead_letter' || j.status === 'uncertain_timeout') &&
            j.id !== excludeId
        );
        return {
          rows: hit
            ? ([{ id: hit.id, status: hit.status, last_error_code: hit.last_error_code }] as unknown as T[])
            : [],
          rowCount: hit ? 1 : 0,
        };
      }

      if (/^SELECT j\.id FROM whatsapp_outbound_jobs j[\s\S]*j\.last_error_code = '131049'/i.test(text.trim())) {
        const [phoneKey, workflows, excludeId] = params as [string, string[], number];
        const hit = jobs.find(
          (j) =>
            normalizePhoneKey(j.phone_key || j.destination_phone) === phoneKey &&
            workflows.includes(j.workflow) &&
            j.status === 'dead_letter' &&
            j.last_error_code === '131049' &&
            j.id !== excludeId
        );
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      if (/^SELECT wml\.id FROM whatsapp_message_logs wml[\s\S]*wml\.error_code = '131049'/i.test(text.trim())) {
        const [phoneKey, workflows] = params as [string, string[]];
        const hit = logs.find(
          (l) =>
            normalizePhoneKey(l.phoneKey) === phoneKey &&
            workflows.includes(String(l.workflow)) &&
            l.errorCode === '131049' &&
            ['dead_letter', 'rejected_permanent'].includes(String(l.status)) &&
            !l.reconciledAt
        );
        return { rows: hit ? ([{ id: Number(hit.id) }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      if (/^SELECT j\.id,\s+j\.lead_id,\s+j\.status,\s+j\.last_error_code/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }

      if (/^SELECT wml\.id\s+FROM whatsapp_message_logs wml\s+LEFT JOIN leads l_u/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }

      if (/UNION ALL\s+SELECT l_b\.id/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT id\s+FROM whatsapp_outbound_jobs\s+WHERE phone_key = \$1/i.test(text)) {
        const [phoneKey, workflows, istDateKey] = params as [string, string[], string];
        const hit = jobs.find((j) => {
          if (j.phone_key !== phoneKey || !workflows.includes(j.workflow)) return false;
          if (!['accepted', 'processing', 'uncertain_timeout'].includes(j.status)) return false;
          const p = parseJobPayload(j.payload);
          return p.sentIstDate === istDateKey || p.metadata?.istDateKey === istDateKey;
        });
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      if (/SELECT id\s+FROM whatsapp_message_logs\s+WHERE phone_key = \$1/i.test(text)) {
        const [phoneKey, workflows, istDateKey] = params as [string, string[], string];
        const hit = logs.find(
          (l) =>
            l.phoneKey === phoneKey &&
            workflows.includes(String(l.workflow)) &&
            l.accepted === true &&
            l.sentIstDate === istDateKey
        );
        return { rows: hit ? ([{ id: Number(hit.id) }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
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

      // 4b. Cancel job by ID
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2,\s+cancelled_at/i.test(text)) {
        const [id, nextStatus, reason] = params as [number, WhatsAppOutboundJobRow['status'], string];
        const job = jobs.find((j) => j.id === id);
        if (job && ['pending', 'failed_retryable', 'processing'].includes(job.status)) {
          job.status = nextStatus;
          job.cancelled_at = new Date(currentNowMs).toISOString();
          job.cancel_reason = reason;
          job.locked_at = null;
          return { rows: [{ id: job.id } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // 5. Enqueue + atomic claim by job_key (15 params with channel, recipient_role, destination_ref)
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        const [
          jobKey,
          channel,
          recipientRole,
          workflow,
          leadId,
          webinarRegId,
          phoneKey,
          destinationPhone,
          destinationRef,
          recipientName,
          payloadJson,
          maxAttempts,
          downlineId,
          scheduledFor,
          expiresAt,
        ] = params as [
          string,
          WhatsAppOutboundJobRow['channel'],
          WhatsAppOutboundJobRow['recipient_role'],
          WhatsAppOutboundJobRow['workflow'],
          number | null,
          number | null,
          string,
          string,
          string | null,
          string,
          string,
          number,
          number | null,
          string | null,
          string | null,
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
          channel,
          recipient_role: recipientRole,
          workflow,
          lead_id: leadId,
          webinar_registration_id: webinarRegId,
          downline_id: downlineId ?? null,
          phone_key: phoneKey,
          destination_phone: destinationPhone,
          destination_ref: destinationRef ?? null,
          recipient_name: recipientName,
          payload: JSON.parse(payloadJson),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: maxAttempts,
          scheduled_for: scheduledFor ?? null,
          expires_at: expiresAt ?? null,
          next_attempt_at: nowIso,
          locked_at: nowIso,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          cancelled_at: null,
          cancel_reason: null,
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
        const nudgeWorkflows = (params[0] as string[]) || [];
        const thirtyMinAgo = currentNowMs - 30 * 60 * 1000;
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'lead' || l.nudge_cancelled_at || l.booking_cancelled_at) return false;
          if ((l.nudge_stage_sent ?? 0) >= 3) return false;
          const anchor = l.nudge_anchor_at || l.created_at;
          if (new Date(anchor).getTime() > thirtyMinAgo) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          const hasReg = webinarRegs.some(
            (wr) => wr.lead_id === l.id && (wr.status ?? 'confirmed') === 'confirmed' && !wr.cancelled_at
          );
          if (hasReg) return false;
          const blockedJob = jobs.find(
            (j) =>
              j.lead_id === l.id &&
              nudgeWorkflows.includes(j.workflow) &&
              ['suppressed', 'dead_letter'].includes(j.status)
          );
          if (blockedJob) return false;
          const unresolvedLog = logs.some(
            (log) =>
              log.leadId === l.id &&
              nudgeWorkflows.includes(String(log.workflow)) &&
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
          if (l.booking_status !== 'booked' || l.booking_cancelled_at || !l.appointment_start_at) return false;
          if (new Date(l.appointment_start_at).getTime() <= currentNowMs) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          const unresolvedLog = logs.some(
            (log) =>
              log.leadId === l.id &&
              ['session_reminder', 'crestline_reminder_booking', 'crestline_reminder_event_day', 'crestline_reminder_final_lead'].includes(String(log.workflow)) &&
              log.status === 'uncertain_timeout' &&
              !log.reconciledAt
          );
          return !unresolvedLog;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 11. Due webinar reminders query
      if (/FROM webinar_registrations wr/i.test(text)) {
        const matched = webinarRegs
          .filter((wr) => {
            if (new Date(wr.webinar_start_utc).getTime() <= currentNowMs) return false;
            if ((wr.status ?? 'confirmed') === 'cancelled' || wr.cancelled_at) return false;
            const lead = wr.lead_id ? leads.find((l) => l.id === wr.lead_id) : null;
            if (!lead || lead.whatsapp_opt_out || lead.whatsapp_suppressed || lead.whatsapp_opt_in !== true) {
              return false;
            }
            return true;
          })
          .map((wr) => {
            const lead = wr.lead_id ? leads.find((l) => l.id === wr.lead_id) : null;
            return {
              ...wr,
              assigned_downline_id: lead?.assigned_downline_id ?? null,
              lead_whatsapp_opt_in: lead?.whatsapp_opt_in ?? null,
              lead_whatsapp_opt_out: lead?.whatsapp_opt_out ?? false,
              lead_whatsapp_suppressed: lead?.whatsapp_suppressed ?? false,
              has_wa_opt_out: false,
              has_wa_consent_block: false,
              has_wa_consent_allow: lead?.whatsapp_opt_in === true,
              has_wa_uncertain: false,
            };
          });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 12. Legacy flag updates & stage/date updates
      if (/UPDATE leads SET dropoff_nudge_sent = TRUE/i.test(text)) {
        if (failFlagSyncOnce) {
          failFlagSyncOnce = false;
          throw new Error('Simulated crash before leads flag update');
        }
        const lead = leads.find((l) => l.id === Number(params[0]) && !l.dropoff_nudge_sent);
        if (lead) lead.dropoff_nudge_sent = true;
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads SET nudge_stage_sent = GREATEST/i.test(text)) {
        const [id, stage] = params as [number, number];
        const lead = leads.find((l) => l.id === id);
        if (lead) lead.nudge_stage_sent = Math.max(lead.nudge_stage_sent ?? 0, stage);
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_24h_sent = TRUE/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]) && !l.reminder_24h_sent);
        if (lead) lead.reminder_24h_sent = true;
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads SET last_morning_reminder_date = \$2/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) lead.last_morning_reminder_date = String(params[1]);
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
      if (/UPDATE webinar_registrations SET last_morning_reminder_date = \$2/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        if (reg) reg.last_morning_reminder_date = String(params[1]);
        return { rows: [], rowCount: reg ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_1h_sent = TRUE/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]) && !r.reminder_1h_sent);
        if (reg) reg.reminder_1h_sent = true;
        return { rows: [], rowCount: reg ? 1 : 0 };
      }

      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) lead.nudge_cancelled_at = new Date(currentNowMs).toISOString();
        return { rows: [], rowCount: lead ? 1 : 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text)) {
        return { rows: [], rowCount: 0 };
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
  fetchHandler: (url: string, body: Record<string, unknown>, init?: RequestInit) => Promise<Response>
) {
  const providerCalls: Array<{ provider: string; workflow: string; phone: string }> = [];

  const service = createWhatsAppService({
    getEnv: () => ({
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/f',
      WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n1',
      WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n2',
      WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n3',
      WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/bl',
      WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rb',
      WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/red',
      WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rfl',
    }),
    timeoutMs: 100,
    maxAttempts: 1,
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
        provider: 'wanotifier',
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
    // 2026-12-18T10:00:00.000Z = 3:30 PM IST Dec 18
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
        booked_at: new Date(baseMs - 90 * 60 * 1000).toISOString(),
        // Event at 19 Dec 10:45 AM IST (45 min away from 10:00 AM IST, or let's put it 30m ahead of baseMs)
        appointment_start_at: new Date(baseMs + 45 * 60 * 1000).toISOString(), // 45m ahead -> 60m final window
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
        nudge_stage_sent: 1,
        appointment_start_at: null,
        appointment_join_url: null,
        dropoff_nudge_sent: true, // stage 1 already sent, stage 2 not due until 24h!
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
      webinar_id: 'web_11',
      webinar_start_utc: new Date(baseMs + 30 * 60 * 1000).toISOString(), // 30m ahead -> 60m final window
      webinar_url: 'https://webinar.gg/join/tok11',
      phone: '9811110002',
      full_name: 'Cal Prospect',
      created_at: new Date(baseMs - 2 * 60 * 60 * 1000).toISOString(),
      reminder_24h_sent: true,
      reminder_1h_sent: false,
    });

    const { service, providerCalls } = createServiceHarness(db, async () =>
      new Response(JSON.stringify({ ok: true, id: `wamid_${providerCalls.length}` }), { status: 200 })
    );

    const summary = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });

    assert.equal(summary.nudges, 1);
    assert.equal(summary.nudgeBreakdown.nudge1, 1);
    assert.equal(summary.reminders, 2); // 1 Cal 60m + 1 Webinar 60m
    assert.equal(summary.reminderBreakdown.finalLead, 2);
    assert.equal(providerCalls.length, 3);
    assert.equal(db.leads[0].dropoff_nudge_sent, true);
    assert.equal(db.leads[0].nudge_stage_sent, 1);
    assert.equal(db.leads[1].reminder_1h_sent, true);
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

    const { service, providerCalls } = createServiceHarness(db, async () => {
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
        jobKey: 'crestline_nudge_01_gentle:lead:21',
        workflow: 'crestline_nudge_01_gentle',
        destinationPhone: '9822220001',
        leadId: 21,
        variables: {
          firstName: 'Concurrent',
          resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9822220001',
        },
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

    const { service, providerCalls } = createServiceHarness(db, async (_url, body, init) => {
      if ((body.recipient as Record<string, unknown>)?.name === 'Timeout Lead') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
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

    const afterCrash = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });

    assert.equal(afterCrash.acceptedFlagsSynced, 1);
    assert.equal(db.leads[0].dropoff_nudge_sent, false);
    assert.equal(db.leads[1].dropoff_nudge_sent, true);
    const timeoutJob = db.jobs.find((j) => j.lead_id === 31);
    assert.equal(timeoutJob?.status, 'uncertain_timeout');

    // Subsequent cron run NEVER auto-retries uncertain_timeout Lead 31
    const thirdRun = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(thirdRun.nudges, 0);
    assert.equal(providerCalls.length, 2);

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

    // Stale 'processing' lock > 5 min transitions to uncertain_timeout
    db.jobs.push({
      id: 999,
      job_key: 'crestline_booking_confirmation_lead:lead:31:cal:crashed',
      workflow: 'crestline_booking_confirmation_lead',
      lead_id: 31,
      webinar_registration_id: null,
      phone_key: '9833330001',
      destination_phone: '9833330001',
      recipient_name: 'Timeout Lead',
      payload: parseJobPayload({
        variables: {
          leadName: 'Timeout Lead',
          eventDate: 'Fri, 18 Dec 2026',
          eventTime: '7:00 PM IST',
          venueOrMode: 'Personal 1-on-1 Call (Cal ID)',
          joinUrl: 'https://cal.id/x',
        },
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
    assert.equal(providerCalls.length, 2);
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
    const { service, providerCalls } = createServiceHarness(db, async (_url, body) => {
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

    // After backoff expires -> retries transient ONLY, dead_letter stays untouched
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

  it('9. retry safety: WANotifier never resends accepted jobs and recovers failed_retryable + unsynced flags', async () => {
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
        name: 'QueuedDuringOutage',
        phone: '9855550002',
        booking_status: 'booked',
        created_at: new Date(baseMs - 120 * 60 * 1000).toISOString(),
        booked_at: new Date(baseMs - 90 * 60 * 1000).toISOString(),
        appointment_start_at: new Date(baseMs + 45 * 60 * 1000).toISOString(),
        appointment_join_url: 'https://cal.id/rajiv/52',
        dropoff_nudge_sent: false,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
      }
    );

    let failReminder = true;
    const { service, providerCalls } = createServiceHarness(db, async (_url, body) => {
      if (failReminder && body.workflow === 'crestline_reminder_final_lead') {
        return new Response('WANotifier 502', { status: 502 });
      }
      return new Response(JSON.stringify({ id: `msg_${providerCalls.length}` }), { status: 200 });
    });

    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(db.jobs.find((j) => j.job_key === 'crestline_nudge_01_gentle:lead:51')?.provider, 'wanotifier');
    assert.equal(db.jobs.find((j) => j.job_key === 'crestline_nudge_01_gentle:lead:51')?.status, 'accepted');
    const remJob = db.jobs.find((j) => j.workflow === 'crestline_reminder_final_lead' && j.lead_id === 52);
    assert.equal(remJob?.status, 'failed_retryable');

    // WANotifier recovers -> advance 2 min past backoff and verify accepted nudge is NEVER resent
    failReminder = false;
    db.advanceMs(2 * 60 * 1000);
    db.leads[0].dropoff_nudge_sent = false;

    const recoverySummary = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (req) => service.sendNotification(req),
      getNowMs: db.getNowMs,
    });
    assert.equal(recoverySummary.retriesRecovered, 1);
    assert.equal(recoverySummary.acceptedFlagsSynced, 1);
    assert.equal(db.leads[0].dropoff_nudge_sent, true);

    assert.equal(
      providerCalls.filter((c) => c.phone === '919855550001' && c.workflow === 'crestline_nudge_01_gentle').length,
      1
    );
    assert.equal(
      providerCalls.filter((c) => c.phone === '919855550002' && c.workflow === 'crestline_reminder_final_lead').length,
      2
    );
  });
});
