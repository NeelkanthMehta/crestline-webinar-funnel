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
import {
  normalizePhoneKey,
  WHATSAPP_CONSENT_TEXT as DB_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION as DB_CONSENT_VERSION,
  type DownlineRecord,
  type QueryRunner,
} from '../db.ts';
import {
  WHATSAPP_CONSENT_TEXT as UI_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION as UI_CONSENT_VERSION,
} from '../../src/lib/funnel.ts';
import { reconcilePendingWebinarSchedules } from '../cronJobs.ts';
import { detectInboundOptAction } from '../webhookUtils.ts';
import {
  classifyProviderError,
  isPermanentProviderFailure,
  postProviderJson,
} from '../whatsappHttp.ts';
import {
  handlePostBookingNotifications,
  rescheduleWebinarRegistrationAndReminders,
  resolveBookingDateTimeLabels,
} from '../notificationScheduler.ts';
import {
  deriveWhatsAppDeliveryStages,
  parseJobPayload,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { extractWebinarStartUtc, fetchWebinarOccurrenceMetadata } from '../webinarGg.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';

interface MockLead {
  id: number;
  name: string;
  phone: string;
  email: string | null;
  assigned_downline_id: number | null;
  booking_cancelled_at: string | null;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

interface MockWebinarReg {
  id: number;
  lead_id: number;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string;
  webinar_url: string;
  status: 'confirmed' | 'cancelled';
  cancelled_at: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
}

function createBookingMockDb(initialNowIso: string) {
  let nowMs = Date.parse(initialNowIso);
  let nextJobId = 1;
  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const regs: MockWebinarReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      // Load active downline
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([dl] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }

      // Cancel pending nudges
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*status = 'cancelled'[\s\S]*workflow = ANY\(\$3::text\[\]\)/i.test(text)) {
        const target = Number(params[0]);
        const reason = String(params[1] || '');
        const workflows = params[2] as string[];
        const byReg = /WHERE webinar_registration_id = \$1/i.test(text);
        const byPhone = /WHERE phone_key = \$1/i.test(text);
        const excludeDl = /workflow <> 'crestline_reminder_final_dl'/i.test(text);
        const matchedIds: Array<{ id: number }> = [];

        for (const job of jobs) {
          if (!['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(job.status)) {
            continue;
          }
          if (!workflows.includes(job.workflow)) continue;
          if (excludeDl && job.workflow === 'crestline_reminder_final_dl') continue;
          const match = byPhone
            ? job.phone_key === String(params[0])
            : byReg
              ? job.webinar_registration_id === target
              : job.lead_id === target;
          if (match) {
            job.status = 'cancelled';
            job.cancelled_at = new Date(nowMs).toISOString();
            job.cancel_reason = reason;
            job.locked_at = null;
            matchedIds.push({ id: job.id });
          }
        }
        return { rows: matchedIds as unknown as T[], rowCount: matchedIds.length };
      }

      // Cancel specific old-epoch DL reminder
      if (/WHERE downline_id = \$1[\s\S]*workflow = 'crestline_reminder_final_dl'[\s\S]*job_key = \$2/i.test(text)) {
        const dlId = Number(params[0]);
        const jobKey = String(params[1]);
        const matchedIds: Array<{ id: number }> = [];
        for (const job of jobs) {
          if (
            job.downline_id === dlId &&
            job.workflow === 'crestline_reminder_final_dl' &&
            job.job_key === jobKey &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(job.status)
          ) {
            job.status = 'cancelled';
            job.cancelled_at = new Date(nowMs).toISOString();
            job.cancel_reason = 'webinar_rescheduled';
            job.locked_at = null;
            matchedIds.push({ id: job.id });
          }
        }
        return { rows: matchedIds as unknown as T[], rowCount: matchedIds.length };
      }

      // Cancel DL reminders by LIKE when 0 remain
      if (/WHERE downline_id = \$1[\s\S]*workflow = 'crestline_reminder_final_dl'[\s\S]*job_key LIKE \$2/i.test(text)) {
        const dlId = Number(params[0]);
        const prefix = String(params[1]).replace(/%$/, '');
        const reason = String(params[2] || '');
        const matchedIds: Array<{ id: number }> = [];
        for (const job of jobs) {
          if (
            job.downline_id === dlId &&
            job.workflow === 'crestline_reminder_final_dl' &&
            job.job_key.startsWith(prefix) &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(job.status)
          ) {
            job.status = 'cancelled';
            job.cancelled_at = new Date(nowMs).toISOString();
            job.cancel_reason = reason;
            job.locked_at = null;
            matchedIds.push({ id: job.id });
          }
        }
        return { rows: matchedIds as unknown as T[], rowCount: matchedIds.length };
      }

      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      // Read webinar registration
      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at, webinar_start_utc\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      // Update webinar registration on reschedule
      if (/UPDATE webinar_registrations\s+SET webinar_title = \$2/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        if (reg) {
          reg.webinar_title = String(params[1]);
          reg.webinar_start_utc = String(params[2]);
          reg.webinar_url = String(params[3]);
          reg.status = 'confirmed';
          reg.cancelled_at = null;
          reg.reminder_24h_sent = false;
          reg.reminder_1h_sent = false;
        }
        return { rows: [], rowCount: reg ? 1 : 0 };
      }

      // Count remaining confirmed registrations at specific old start time
      if (/AS remaining_at_start\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const targetStartMs = Date.parse(String(params[2]));
        const count = regs.filter((r) => {
          if (r.webinar_id !== webinarId || r.status !== 'confirmed' || r.cancelled_at) return false;
          if (Date.parse(r.webinar_start_utc) !== targetStartMs) return false;
          const lead = leads.find((l) => l.id === r.lead_id);
          return lead?.assigned_downline_id === dlId && !lead.booking_cancelled_at;
        }).length;
        return { rows: [{ remaining_at_start: count }] as unknown as T[], rowCount: 1 };
      }

      // Count confirmed webinar participants for downline (any start time)
      if (/AS count\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const count = regs.filter((r) => {
          if (r.webinar_id !== webinarId || r.status !== 'confirmed' || r.cancelled_at) return false;
          const lead = leads.find((l) => l.id === r.lead_id);
          return lead?.assigned_downline_id === dlId && !lead.booking_cancelled_at;
        }).length;
        return { rows: [{ count }] as unknown as T[], rowCount: 1 };
      }

      // Insert pending or blocked job
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text) && /'blocked_provider_unavailable'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: 'telegram',
          recipient_role: 'downline',
          workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[2] as number | null,
          webinar_registration_id: params[3] as number | null,
          downline_id: params[4] as number | null,
          phone_key: '',
          destination_phone: '',
          destination_ref: params[5] as string | null,
          recipient_name: String(params[6] || ''),
          payload: JSON.parse(String(params[7])),
          status: 'blocked_provider_unavailable',
          provider: 'telegram',
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[8] || 5),
          scheduled_for: String(params[9]),
          expires_at: params[10] as string | null,
          next_attempt_at: String(params[9]),
          locked_at: null,
          last_http_status: null,
          last_error_code: String(params[11]),
          last_error_message: String(params[12]),
          accepted_at: null,
          reconciled_at: null,
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(job);
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      // Immediate claimOrEnqueueOutboundJob ('processing') — check BEFORE 'pending' because ON CONFLICT WHERE mentions 'pending'
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text) && /'processing'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[1] as WhatsAppOutboundJobRow['channel'],
          recipient_role: params[2] as WhatsAppOutboundJobRow['recipient_role'],
          workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[4] as number | null,
          webinar_registration_id: params[5] as number | null,
          phone_key: String(params[6] || ''),
          destination_phone: String(params[7] || ''),
          destination_ref: params[8] as string | null,
          recipient_name: String(params[9] || ''),
          payload: JSON.parse(String(params[10])),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: Number(params[11] || 5),
          downline_id: params[12] as number | null,
          scheduled_for: params[13] as string | null,
          expires_at: params[14] as string | null,
          next_attempt_at: new Date(nowMs).toISOString(),
          locked_at: new Date(nowMs).toISOString(),
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(job);
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text) && /'pending'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[1] as WhatsAppOutboundJobRow['channel'],
          recipient_role: params[2] as WhatsAppOutboundJobRow['recipient_role'],
          workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[4] as number | null,
          webinar_registration_id: params[5] as number | null,
          downline_id: params[6] as number | null,
          phone_key: String(params[7] || ''),
          destination_phone: String(params[8] || ''),
          destination_ref: params[9] as string | null,
          recipient_name: String(params[10] || ''),
          payload: JSON.parse(String(params[11])),
          status: 'pending',
          provider: null,
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[12] || 5),
          scheduled_for: String(params[13]),
          expires_at: params[14] as string | null,
          next_attempt_at: String(params[13]),
          locked_at: null,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(job);
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      // Load job by id (dispatchPersistedOutboundJobById)
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      // Claim existing due job (claimExistingDueJob)
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'[\s\S]*WHERE id = \$1/i.test(text)) {
        const job = jobs.find(
          (j) =>
            j.id === Number(params[0]) &&
            ['pending', 'failed_retryable'].includes(j.status) &&
            j.attempts < j.max_attempts
        );
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = new Date(nowMs).toISOString();
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      // Pre-claim live lead check for transactional booking confirmations
      if (/FROM leads l\s+WHERE l\.id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_cancelled_at ? 'lead' : 'booked',
              booking_cancelled_at: lead.booking_cancelled_at,
              whatsapp_opt_in: lead.whatsapp_opt_in,
              whatsapp_opt_out: lead.whatsapp_opt_out,
              whatsapp_suppressed: lead.whatsapp_suppressed,
              has_wa_opt_out: false,
              has_wa_consent_block: false,
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }

      if (/SELECT booking_status, booking_cancelled_at FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_cancelled_at ? 'lead' : 'booked',
              booking_cancelled_at: lead.booking_cancelled_at,
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }

      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      // Finalize accepted job
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1]);
          job.provider_message_id = params[2] as string | null;
          job.last_http_status = params[3] as number | null;
          job.accepted_at = String(params[4]);
          job.locked_at = null;
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    leads,
    downlines,
    regs,
    jobs,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
  };
}

function createFakeWhatsAppSender() {
  const sent: Array<{ workflow: LeadWhatsAppWorkflowId; variables: Record<string, unknown>; jobKey?: string | null }> = [];
  const sendWhatsAppNotification = async (req: {
    workflow: LeadWhatsAppWorkflowId;
    variables: Record<string, unknown>;
    jobKey?: string | null;
  }): Promise<WhatsAppSendResult> => {
    sent.push({ workflow: req.workflow, variables: req.variables, jobKey: req.jobKey });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      provider: 'wanotifier',
      workflow: req.workflow,
      recipientPhone: '910000000000',
      state: 'accepted',
      httpStatus: 200,
      providerMessageId: `wa-msg-${sent.length}`,
      providerResponse: { ok: true },
      attempts: 1,
      retryable: false,
      retryAfterSeconds: null,
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
    };
  };
  return { sent, sendWhatsAppNotification };
}

function makeDownline(id: number): DownlineRecord {
  return {
    id,
    slot_number: id,
    sponsor_code: `DL${id}`,
    member_id: `10000000000${id}`,
    member_name: `Leader ${id}`,
    whatsapp_phone: `91980000000${id}`,
    city: 'Mumbai',
    is_active: true,
    leads_assigned_count: 0,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

describe('Objective 1: Static webinar booking date and time resolution', () => {
  it('extracts authoritative timestamps from Webinar.gg payloads without ever inventing one', () => {
    assert.equal(
      extractWebinarStartUtc({ data: { dateTime: '2026-12-26T13:30:00.000Z' } }),
      '2026-12-26T13:30:00.000Z'
    );
    assert.equal(
      extractWebinarStartUtc({ data: { webinar: { start_time: '2026-12-27T05:30:00+00:00' } } }),
      '2026-12-27T05:30:00.000Z'
    );
    assert.equal(extractWebinarStartUtc({ data: { title: 'No date field' } }), null);
    assert.equal(extractWebinarStartUtc({ data: { dateTime: 'not-a-date' } }), null);
    assert.equal(extractWebinarStartUtc(null), null);
  });

  it('fetches occurrence metadata via GET /webinar/:id and returns startUtc: null when missing', async () => {
    const withDate = await fetchWebinarOccurrenceMetadata('cmx123abc', {
      token: 'wg_test_token',
      apiBase: 'https://webinar-api.example.test/api/v1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              title: 'Forever Live Briefing',
              dateTime: '2026-12-26T13:30:00.000Z',
              timezone: 'Asia/Kolkata',
              url: 'https://webinar.gg/register/cmx123abc',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.deepEqual(withDate, {
      webinarId: 'cmx123abc',
      title: 'Forever Live Briefing',
      startUtc: '2026-12-26T13:30:00.000Z',
      timezone: 'Asia/Kolkata',
      url: 'https://webinar.gg/register/cmx123abc',
    });

    const withoutDate = await fetchWebinarOccurrenceMetadata('cmx123nodate', {
      token: 'wg_test_token',
      apiBase: 'https://webinar-api.example.test/api/v1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: { title: 'Unscheduled Webinar', url: 'https://webinar.gg/register/cmx123nodate' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(withoutDate?.startUtc, null);
    assert.equal(withoutDate?.title, 'Unscheduled Webinar');
  });

  it('formats authoritative timestamps separately in IST and never duplicates fallback labels', () => {
    const resolved = resolveBookingDateTimeLabels({
      eventStartUtc: '2026-12-26T13:30:00.000Z',
      fallbackTimeLabel: 'Ignored fallback',
    });
    assert.equal(resolved.hasTimestamp, true);
    assert.match(resolved.eventDate, /26 Dec,? 2026/);
    assert.equal(resolved.eventTime, '7:00 PM IST');
    assert.notEqual(resolved.eventDate, resolved.eventTime);

    const generic = resolveBookingDateTimeLabels({
      eventStartUtc: null,
      fallbackTimeLabel: 'Confirmed',
    });
    assert.equal(generic.hasTimestamp, false);
    assert.equal(generic.eventDate, 'Date to be confirmed');
    assert.equal(generic.eventTime, 'Time to be confirmed');
    assert.notEqual(generic.eventDate, generic.eventTime);

    const splitAt = resolveBookingDateTimeLabels({
      eventStartUtc: null,
      fallbackTimeLabel: 'Sat, 26 Dec 2026 at 7:00 PM IST',
    });
    assert.equal(splitAt.hasTimestamp, false);
    assert.equal(splitAt.eventDate, 'Sat, 26 Dec 2026');
    assert.equal(splitAt.eventTime, '7:00 PM IST');
    assert.notEqual(splitAt.eventDate, splitAt.eventTime);

    const timeOnly = resolveBookingDateTimeLabels({
      eventStartUtc: null,
      fallbackTimeLabel: '7:00 PM IST',
    });
    assert.equal(timeOnly.eventDate, 'Date to be confirmed');
    assert.equal(timeOnly.eventTime, '7:00 PM IST');
  });

  it('sends safe non-duplicated placeholders and schedules zero reminders when eventStartUtc is missing', async () => {
    const db = createBookingMockDb('2026-12-21T06:00:00.000Z');
    const dl = makeDownline(1);
    db.downlines.push(dl);
    const lead: MockLead = {
      id: 10,
      name: 'Asha Patel',
      phone: '9876543210',
      email: 'asha@example.com',
      assigned_downline_id: dl.id,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    };
    db.leads.push(lead);

    const wa = createFakeWhatsAppSender();
    const outcome = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl.id,
        eventName: 'Live Training Webinar',
        eventStartUtc: null,
        fallbackTimeLabel: 'Confirmed',
        leadJoinUrl: 'https://webinar.gg/room/static-1',
        bookingRef: 'WEB-static-1-10',
        bookingKeySuffix: 'webinar:static-1',
        webinarId: 'static-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
        checkDownlineTelegramEligible: async () => ({
          allowed: false,
          reasonCode: 'TELEGRAM_NOT_ACTIVATED',
          reasonMessage: 'DL not activated',
        }),
        getNowMs: db.getNowMs,
      }
    );

    assert.equal(outcome.leadConfirmed, true);
    assert.equal(outcome.remindersScheduled, 0);
    assert.equal(wa.sent.length, 1);
    assert.equal(wa.sent[0].variables.eventDate, 'Date to be confirmed');
    assert.equal(wa.sent[0].variables.eventTime, 'Time to be confirmed');
    assert.notEqual(wa.sent[0].variables.eventDate, wa.sent[0].variables.eventTime);
    assert.equal(
      db.jobs.some((j) => j.workflow.startsWith('crestline_reminder_')),
      false
    );
  });
});

describe('Objective 2: Static webinar reminder scheduling with authoritative timestamp', () => {
  it('schedules alternate-day early reminders, event-day/preceding-day rules, and final 60-minute reminders', async () => {
    // Booked 21 Dec 11:30 AM IST; event 26 Dec 7:00 PM IST (5 calendar days ahead)
    // Expect morning reminders on D+1 (22 Dec) and D+3 (24 Dec), plus event-day (26 Dec), plus T-60m Lead + DL
    const db = createBookingMockDb('2026-12-21T06:00:00.000Z');
    const dl = makeDownline(2);
    db.downlines.push(dl);
    const lead: MockLead = {
      id: 20,
      name: 'Vikram Rao',
      phone: '9876500011',
      email: 'vikram@example.com',
      assigned_downline_id: dl.id,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    };
    db.leads.push(lead);
    db.regs.push({
      id: 200,
      lead_id: lead.id,
      webinar_id: 'static-occ-5d',
      webinar_title: 'Forever Live Briefing',
      webinar_start_utc: '2026-12-26T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/static-occ-5d',
      status: 'confirmed',
      cancelled_at: null,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
    });

    const wa = createFakeWhatsAppSender();
    const outcome = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl.id,
        eventName: 'Forever Live Briefing',
        eventStartUtc: '2026-12-26T13:30:00.000Z',
        leadJoinUrl: 'https://webinar.gg/room/static-occ-5d',
        bookingRef: 'WEB-static-occ-5d-200',
        bookingKeySuffix: 'webinar:static-occ-5d',
        webinarRegistrationId: 200,
        webinarId: 'static-occ-5d',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
        checkDownlineTelegramEligible: async () => ({
          allowed: false,
          reasonCode: 'TELEGRAM_NOT_ACTIVATED',
          reasonMessage: 'DL not activated',
        }),
        getNowMs: db.getNowMs,
      }
    );

    assert.equal(outcome.leadConfirmed, true);
    assert.equal(wa.sent[0].variables.eventTime, '7:00 PM IST');
    assert.match(String(wa.sent[0].variables.eventDate), /26 Dec,? 2026/);

    const morningKeys = db.jobs
      .filter((j) => j.workflow === 'crestline_reminder_booking')
      .map((j) => parseJobPayload(j.payload).sentIstDate)
      .sort();
    assert.deepEqual(morningKeys, ['2026-12-22', '2026-12-24']);

    const eventDayJobs = db.jobs.filter((j) => j.workflow === 'crestline_reminder_event_day');
    assert.equal(eventDayJobs.length, 1);
    assert.equal(parseJobPayload(eventDayJobs[0].payload).sentIstDate, '2026-12-26');

    const finalLeadJobs = db.jobs.filter((j) => j.workflow === 'crestline_reminder_final_lead');
    assert.equal(finalLeadJobs.length, 1);
    assert.equal(finalLeadJobs[0].phone_key, normalizePhoneKey(lead.phone));

    // Re-running with the same booking key deduplicates cleanly
    const second = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl.id,
        eventName: 'Forever Live Briefing',
        eventStartUtc: '2026-12-26T13:30:00.000Z',
        leadJoinUrl: 'https://webinar.gg/room/static-occ-5d',
        bookingRef: 'WEB-static-occ-5d-200',
        bookingKeySuffix: 'webinar:static-occ-5d',
        webinarRegistrationId: 200,
        webinarId: 'static-occ-5d',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
        checkDownlineTelegramEligible: async () => ({
          allowed: false,
          reasonCode: 'TELEGRAM_NOT_ACTIVATED',
          reasonMessage: 'DL not activated',
        }),
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(second.leadConfirmed, false);
    assert.equal(second.remindersScheduled, 0);
    assert.equal(wa.sent.length, 1);
  });
});

describe('Objective 3: Webinar.gg rescheduling confirmation and idempotency', () => {
  it('cancels outdated reminders, sends fresh confirmation, schedules new reminders, and ignores duplicates', async () => {
    const db = createBookingMockDb('2026-12-21T06:00:00.000Z');
    const dl = makeDownline(3);
    db.downlines.push(dl);
    const lead: MockLead = {
      id: 30,
      name: 'Neha Singh',
      phone: '9899001122',
      email: 'neha@example.com',
      assigned_downline_id: dl.id,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    };
    db.leads.push(lead);
    const initialStart = '2026-12-24T13:30:00.000Z';
    const rescheduledStart = '2026-12-28T05:30:00.000Z'; // 11:00 AM IST
    const reg: MockWebinarReg = {
      id: 300,
      lead_id: lead.id,
      webinar_id: 'occ-resched-1',
      webinar_title: 'Forever Live Briefing',
      webinar_start_utc: initialStart,
      webinar_url: 'https://webinar.gg/room/occ-resched-1',
      status: 'confirmed',
      cancelled_at: null,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
    };
    db.regs.push(reg);

    const wa = createFakeWhatsAppSender();
    const deps = {
      runner: db.runner,
      sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
      checkDownlineTelegramEligible: async () => ({
        allowed: false,
        reasonCode: 'TELEGRAM_NOT_ACTIVATED',
        reasonMessage: 'DL not activated',
      }),
      getNowMs: db.getNowMs,
    };

    // Initial booking
    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl.id,
        eventName: reg.webinar_title,
        eventStartUtc: initialStart,
        leadJoinUrl: reg.webinar_url,
        bookingRef: `WEB-${reg.webinar_id}-${reg.id}`,
        bookingKeySuffix: `webinar:${reg.webinar_id}`,
        webinarRegistrationId: reg.id,
        webinarId: reg.webinar_id,
      },
      deps
    );
    assert.equal(wa.sent.length, 1);

    // Genuine reschedule T1 -> T2
    const r1 = await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: reg.id,
        lead,
        downlineId: dl.id,
        webinarId: reg.webinar_id,
        webinarTitle: reg.webinar_title,
        newStartUtc: rescheduledStart,
        newLeadJoinUrl: reg.webinar_url,
      },
      deps
    );
    assert.equal(r1.skipped, false);
    assert.equal(r1.leadConfirmed, true);
    assert.ok(r1.cancelledJobs >= 2);
    assert.ok(r1.scheduledJobs >= 3);
    assert.equal(wa.sent.length, 2);
    assert.equal(wa.sent[1].workflow, 'crestline_booking_confirmation_lead');
    assert.match(String(wa.sent[1].variables.eventDate), /28 Dec,? 2026/);
    assert.equal(wa.sent[1].variables.eventTime, '11:00 AM IST');

    // Old DL T-60m reminder for T1 is cancelled since 0 confirmed registrations remain at T1
    const t1Epoch = Math.floor(Date.parse(initialStart) / 1000);
    const oldDlJob = db.jobs.find(
      (j) =>
        j.workflow === 'crestline_reminder_final_dl' &&
        j.job_key.endsWith(`:${t1Epoch}`)
    );
    assert.equal(oldDlJob?.status, 'cancelled');

    // Duplicate webhook / registration with identical T2 start time is ignored
    const rDup = await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: reg.id,
        lead,
        downlineId: dl.id,
        webinarId: reg.webinar_id,
        webinarTitle: reg.webinar_title,
        newStartUtc: rescheduledStart,
        newLeadJoinUrl: reg.webinar_url,
      },
      deps
    );
    assert.equal(rDup.skipped, true);
    assert.equal(rDup.cancelledJobs, 0);
    assert.equal(rDup.scheduledJobs, 0);
    assert.equal(rDup.leadConfirmed, false);
    assert.equal(wa.sent.length, 2);

    // Even if skipIfUnchanged=false, UNIQUE(job_key) prevents a duplicate confirmation for T2
    const rRace = await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: reg.id,
        lead,
        downlineId: dl.id,
        webinarId: reg.webinar_id,
        webinarTitle: reg.webinar_title,
        newStartUtc: rescheduledStart,
        newLeadJoinUrl: reg.webinar_url,
        skipIfUnchanged: false,
      },
      deps
    );
    assert.equal(rRace.leadConfirmed, false);
    assert.equal(wa.sent.length, 2);

    // Opted-out Lead rescheduled T2 -> T3 cancels reminders and sends zero Lead confirmations
    lead.whatsapp_opt_out = true;
    const thirdStart = '2026-12-30T13:30:00.000Z';
    const rOptOut = await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: reg.id,
        lead,
        downlineId: dl.id,
        webinarId: reg.webinar_id,
        webinarTitle: reg.webinar_title,
        newStartUtc: thirdStart,
        newLeadJoinUrl: reg.webinar_url,
      },
      deps
    );
    assert.equal(rOptOut.skipped, false);
    assert.equal(rOptOut.leadConfirmed, false);
    assert.equal(wa.sent.length, 2);
    assert.equal(
      db.jobs.some(
        (j) =>
          j.lead_id === lead.id &&
          j.workflow.startsWith('crestline_reminder_') &&
          j.status === 'pending' &&
          parseJobPayload(j.payload).metadata?.eventStartUtc === thirdStart
      ),
      false
    );
  });

  it('preserves old-epoch DL reminder when another confirmed lead remains at the previous start time', async () => {
    const db = createBookingMockDb('2026-12-21T06:00:00.000Z');
    const dl = makeDownline(4);
    db.downlines.push(dl);
    const lead1: MockLead = {
      id: 41,
      name: 'Lead One',
      phone: '9800011111',
      email: 'one@example.com',
      assigned_downline_id: dl.id,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    };
    const lead2: MockLead = {
      id: 42,
      name: 'Lead Two',
      phone: '9800022222',
      email: 'two@example.com',
      assigned_downline_id: dl.id,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    };
    db.leads.push(lead1, lead2);
    const t1 = '2026-12-25T13:30:00.000Z';
    const t2 = '2026-12-29T13:30:00.000Z';
    db.regs.push(
      {
        id: 401,
        lead_id: lead1.id,
        webinar_id: 'shared-occ',
        webinar_title: 'Shared Briefing',
        webinar_start_utc: t1,
        webinar_url: 'https://webinar.gg/room/shared-occ',
        status: 'confirmed',
        cancelled_at: null,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      },
      {
        id: 402,
        lead_id: lead2.id,
        webinar_id: 'shared-occ',
        webinar_title: 'Shared Briefing',
        webinar_start_utc: t1,
        webinar_url: 'https://webinar.gg/room/shared-occ',
        status: 'confirmed',
        cancelled_at: null,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      }
    );

    const wa = createFakeWhatsAppSender();
    const deps = {
      runner: db.runner,
      sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
      checkDownlineTelegramEligible: async () => ({
        allowed: false,
        reasonCode: 'TELEGRAM_NOT_ACTIVATED',
        reasonMessage: 'DL not activated',
      }),
      getNowMs: db.getNowMs,
    };

    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: lead1,
        downlineId: dl.id,
        eventName: 'Shared Briefing',
        eventStartUtc: t1,
        leadJoinUrl: 'https://webinar.gg/room/shared-occ',
        bookingRef: 'WEB-shared-occ-401',
        bookingKeySuffix: 'webinar:shared-occ',
        webinarRegistrationId: 401,
        webinarId: 'shared-occ',
      },
      deps
    );

    await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: 401,
        lead: lead1,
        downlineId: dl.id,
        webinarId: 'shared-occ',
        webinarTitle: 'Shared Briefing',
        newStartUtc: t2,
        newLeadJoinUrl: 'https://webinar.gg/room/shared-occ',
      },
      deps
    );

    const t1Epoch = Math.floor(Date.parse(t1) / 1000);
    const t2Epoch = Math.floor(Date.parse(t2) / 1000);
    const dlT1 = db.jobs.find(
      (j) => j.workflow === 'crestline_reminder_final_dl' && j.job_key.endsWith(`:${t1Epoch}`)
    );
    const dlT2 = db.jobs.find(
      (j) => j.workflow === 'crestline_reminder_final_dl' && j.job_key.endsWith(`:${t2Epoch}`)
    );
    assert.equal(dlT1?.status, 'blocked_provider_unavailable');
    assert.equal(dlT2?.status, 'blocked_provider_unavailable');
  });
});

describe('Pending schedule recovery, consent sync, and Meta 131049 error classification', () => {
  it('reconciles pending_schedule registrations idempotently, caches per webinar_id, skips expired events, and never invents timestamps', async () => {
    const nowMs = Date.parse('2026-12-21T06:00:00.000Z');
    const createdJobs: Array<{ jobKey: string; workflow: string }> = [];
    const pendingRegs = [
      {
        id: 1,
        lead_id: 101,
        webinar_id: 'w-future',
        webinar_title: 'Live Training Webinar',
        webinar_url: 'https://webinar.gg/room/w-future',
        email: 'a@example.com',
        phone: '9876543210',
        full_name: 'Lead A',
        created_at: '2026-12-21T05:00:00.000Z',
        assigned_downline_id: null,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
        webinar_start_utc: null as string | null,
        status: 'pending_schedule',
        cancelled_at: null as string | null,
      },
      {
        id: 2,
        lead_id: 102,
        webinar_id: 'w-still-null',
        webinar_title: 'Live Training Webinar',
        webinar_url: 'https://webinar.gg/room/w-still-null',
        email: 'b@example.com',
        phone: '9876543211',
        full_name: 'Lead B',
        created_at: '2026-12-21T05:00:00.000Z',
        assigned_downline_id: null,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
        webinar_start_utc: null as string | null,
        status: 'pending_schedule',
        cancelled_at: null as string | null,
      },
      {
        id: 3,
        lead_id: 103,
        webinar_id: 'w-expired',
        webinar_title: 'Live Training Webinar',
        webinar_url: 'https://webinar.gg/room/w-expired',
        email: 'c@example.com',
        phone: '9876543212',
        full_name: 'Lead C',
        created_at: '2026-12-19T05:00:00.000Z',
        assigned_downline_id: null,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
        webinar_start_utc: null as string | null,
        status: 'pending_schedule',
        cancelled_at: null as string | null,
      },
      {
        id: 4,
        lead_id: 104,
        webinar_id: 'w-future',
        webinar_title: 'Live Training Webinar',
        webinar_url: 'https://webinar.gg/room/w-future',
        email: 'd@example.com',
        phone: '9876543213',
        full_name: 'Lead D',
        created_at: '2026-12-21T05:10:00.000Z',
        assigned_downline_id: null,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        whatsapp_suppressed: false,
        webinar_start_utc: null as string | null,
        status: 'pending_schedule',
        cancelled_at: null as string | null,
      },
    ];

    const runner: QueryRunner = {
      async query<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
        if (/FROM webinar_registrations wr[\s\S]*status = 'pending_schedule'/i.test(text)) {
          const rows = pendingRegs.filter(
            (r) => r.webinar_start_utc === null && r.status === 'pending_schedule' && !r.cancelled_at
          );
          return { rows: rows as unknown as T[], rowCount: rows.length };
        }
        if (/UPDATE webinar_registrations[\s\S]*status = 'confirmed'[\s\S]*WHERE id = \$1/i.test(text)) {
          const reg = pendingRegs.find(
            (r) => r.id === Number(params[0]) && r.webinar_start_utc === null && r.status === 'pending_schedule'
          );
          if (!reg) return { rows: [], rowCount: 0 };
          reg.webinar_start_utc = String(params[1]);
          reg.webinar_title = String(params[2]);
          reg.status = 'confirmed';
          return { rows: [{ id: reg.id }] as unknown as T[], rowCount: 1 };
        }
        if (/UPDATE leads\s+SET booking_event_name/i.test(text)) {
          return { rows: [], rowCount: 1 };
        }
        if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
          const jobKey = String(params[0]);
          if (createdJobs.some((j) => j.jobKey === jobKey)) {
            return { rows: [], rowCount: 0 };
          }
          createdJobs.push({ jobKey, workflow: String(params[3]) });
          return { rows: [{ id: createdJobs.length }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const metaCalls: string[] = [];
    const fetchMeta = async (webinarId: string) => {
      metaCalls.push(webinarId);
      if (webinarId === 'w-future') {
        return {
          webinarId,
          title: 'Future Live Session',
          startUtc: '2026-12-26T13:30:00.000Z',
          timezone: 'Asia/Kolkata',
          url: 'https://webinar.gg/room/w-future',
        };
      }
      if (webinarId === 'w-expired') {
        return {
          webinarId,
          title: 'Past Session',
          startUtc: '2026-12-20T13:30:00.000Z',
          timezone: 'Asia/Kolkata',
          url: 'https://webinar.gg/room/w-expired',
        };
      }
      return {
        webinarId,
        title: 'Still Unscheduled',
        startUtc: null,
        timezone: null,
        url: null,
      };
    };

    const resolved = await reconcilePendingWebinarSchedules({
      runner,
      fetchWebinarOccurrenceMetadata: fetchMeta,
      getNowMs: () => nowMs,
    });
    assert.equal(resolved, 3);
    assert.deepEqual(metaCalls, ['w-future', 'w-still-null', 'w-expired']);
    assert.equal(pendingRegs[1].status, 'pending_schedule');
    assert.equal(pendingRegs[1].webinar_start_utc, null);
    assert.equal(pendingRegs[2].status, 'confirmed');
    assert.equal(createdJobs.some((j) => j.jobKey.includes('w-expired')), false);
    assert.equal(createdJobs.some((j) => j.jobKey.includes('w-still-null')), false);
    assert.ok(createdJobs.some((j) => j.jobKey.includes('w-future') && j.workflow === 'crestline_reminder_booking'));
    assert.ok(createdJobs.some((j) => j.jobKey.includes('w-future') && j.workflow === 'crestline_reminder_final_lead'));
    assert.equal(createdJobs.some((j) => j.workflow === 'crestline_booking_confirmation_lead'), false);

    const resolvedAgain = await reconcilePendingWebinarSchedules({
      runner,
      fetchWebinarOccurrenceMetadata: fetchMeta,
      getNowMs: () => nowMs,
    });
    assert.equal(resolvedAgain, 0);
  });

  it('keeps UI and DB consent text/version synchronized and recognizes STOP/UNSUBSCRIBE', () => {
    assert.equal(UI_CONSENT_VERSION, DB_CONSENT_VERSION);
    assert.equal(UI_CONSENT_TEXT, DB_CONSENT_TEXT);
    assert.match(UI_CONSENT_TEXT, /60-minute reminder/i);
    assert.match(UI_CONSENT_TEXT, /up to 3 follow-up/i);
    assert.equal(detectInboundOptAction(['STOP']), 'opt_out');
    assert.equal(detectInboundOptAction(['UNSUBSCRIBE']), 'opt_out');
    assert.equal(detectInboundOptAction(['START']), 'opt_in');
  });

  it('classifies Meta 131049 as non-retryable marketing restriction without conflating acceptance with delivery', async () => {
    const acceptedRes = await postProviderJson({
      provider: 'wanotifier',
      workflow: 'crestline_nudge_01_gentle',
      recipientPhone: '919876543210',
      url: 'https://example.test/webhook',
      body: { test: true },
      timeoutMs: 2_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, message_id: 'wamid.test123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(acceptedRes.accepted, true);
    assert.equal(acceptedRes.deliveryConfirmed, false);
    const acceptedStages = deriveWhatsAppDeliveryStages({
      status: acceptedRes.state,
      provider: 'wanotifier',
      attempts: 1,
      accepted: true,
    });
    assert.equal(acceptedStages.providerAccepted, true);
    assert.equal(acceptedStages.messageDelivered, null);

    assert.equal(isPermanentProviderFailure('131049', 500), true);
    assert.equal(classifyProviderError('131049', 'Healthy ecosystem engagement', 500), 'marketing_delivery_restricted');
    assert.equal(classifyProviderError('131026', 'Message undeliverable', 400), 'invalid_recipient');
    assert.equal(classifyProviderError('131050', 'User opted out', 400), 'opt_out_suppressed');

    const res131049 = await postProviderJson({
      provider: 'wanotifier',
      workflow: 'crestline_nudge_01_gentle',
      recipientPhone: '919876543210',
      url: 'https://example.test/webhook',
      body: { test: true },
      timeoutMs: 2_000,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 131049,
              message: 'This message was not delivered to maintain healthy ecosystem engagement.',
            },
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(res131049.accepted, false);
    assert.equal(res131049.retryable, false);
    assert.equal(res131049.deliveryConfirmed, false);
    assert.equal(res131049.state, 'rejected_permanent');
    assert.equal(res131049.errorCategory, 'marketing_delivery_restricted');

    const restrictedStages = deriveWhatsAppDeliveryStages({
      status: 'dead_letter',
      provider: 'wanotifier',
      attempts: 1,
      last_error_code: '131049',
    });
    assert.match(restrictedStages.honestSummary, /131049/);
    assert.match(restrictedStages.honestSummary, /consent unchanged/i);
  });
});
