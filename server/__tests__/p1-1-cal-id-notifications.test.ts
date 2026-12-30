import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import { createCalIdWebhookHandler } from '../bookingEndpoints.ts';
import {
  generateCalIdBookingRef,
  type CalIdBookingIntentRow,
} from '../calIdCorrelation.ts';
import type { DownlineRecord, QueryRunner } from '../db.ts';
import type { DownlineTelegramWorkflowId } from '../dlTelegramWorkflows.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';
import {
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  deriveCalIdMeetingPlatform,
  handlePostBookingNotifications,
} from '../notificationScheduler.ts';
import { formatDownlineTelegramMessage } from '../telegram.ts';
import { parseProprietorDownlineId } from '../telegramConfig.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';

interface MockLead {
  id: number;
  session_id: string;
  name: string;
  phone: string;
  email: string | null;
  location: string;
  sponsor_id: string | null;
  referral_phone: string | null;
  assigned_downline_id: number | null;
  assignment_source: string | null;
  downline_counted: number;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  ref_id: string;
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  booking_cancelled_at: string | null;
  booking_status: string;
  booking_event_name: string | null;
  created_at: string;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

interface MockWebhookEvent {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: Record<string, unknown>;
  status: string;
  error_details: string | null;
  attempts: number;
  received_at: string;
  processed_at: string | null;
}

function makeDownline(
  id: number,
  memberName: string,
  sponsorCode: string,
  isActive = true
): DownlineRecord {
  return {
    id,
    slot_number: id,
    sponsor_code: sponsorCode,
    member_id: `91000000000${id}`.slice(0, 12),
    member_name: memberName,
    whatsapp_phone: `91980000000${id}`,
    city: 'Mumbai',
    is_active: isActive,
    leads_assigned_count: 0,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function createMockDb(initialNowIso = '2026-12-26T06:00:00.000Z') {
  let nowMs = Date.parse(initialNowIso);
  let nextJobId = 1;
  let nextEventId = 1;
  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const webhookEvents: MockWebhookEvent[] = [];
  const intents: CalIdBookingIntentRow[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      // Advisory lock / transaction control no-ops
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL|SELECT pg_advisory_xact_lock)/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }

      // Option C1 booking intents
      if (/FROM cal_id_booking_intents[\s\S]*WHERE ref_hash = \$1/i.test(text)) {
        const found = intents.find((i) => i.ref_hash === String(params[0]));
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE cal_id_booking_intents[\s\S]*SET status = 'consumed'/i.test(text)) {
        const row = intents.find((i) => i.id === Number(params[0]) && i.status === 'active');
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'consumed';
        row.consumed_booking_uid = String(params[1]);
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }
      if (/FROM cal_id_bookings/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO cal_id_bookings/i.test(text)) {
        return { rows: [{ id: 1 }] as unknown as T[], rowCount: 1 };
      }

      // Persist Cal.id webhook event
      if (/INSERT INTO webhook_events/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const ev: MockWebhookEvent = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: String(params[2]),
          phone_key: (params[3] as string | null) ?? null,
          ref_id: (params[4] as string | null) ?? null,
          recovery_payload: JSON.parse(String(params[5])),
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        webhookEvents.push(ev);
        return { rows: [{ ...ev }] as unknown as T[], rowCount: 1 };
      }

      // Load existing webhook event
      if (/FROM webhook_events[\s\S]*WHERE provider = \$1 AND delivery_id = \$2/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        const ev = webhookEvents.find(
          (e) => e.provider === provider && e.delivery_id === deliveryId
        );
        return { rows: ev ? ([{ ...ev }] as unknown as T[]) : [], rowCount: ev ? 1 : 0 };
      }

      // Superseded UID / cancel-before-create checks
      if (/FROM webhook_events[\s\S]*(BOOKING_CANCELLED|rescheduleUid)/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      // Update Cal.id webhook event outcome
      if (/UPDATE webhook_events[\s\S]*WHERE id = \$1/i.test(text)) {
        const ev = webhookEvents.find((e) => e.id === Number(params[0]));
        if (!ev) return { rows: [], rowCount: 0 };
        ev.status = String(params[1]);
        return { rows: [{ id: ev.id }] as unknown as T[], rowCount: 1 };
      }

      // Lead matching queries
      if (/FROM leads[\s\S]*WHERE cal_booking_uid = \$1/i.test(text)) {
        const matches = leads.filter((l) => l.cal_booking_uid === String(params[0]));
        return { rows: matches.map((l) => ({ ...l })) as unknown as T[], rowCount: matches.length };
      }
      if (/FROM leads[\s\S]*right\(regexp_replace\(phone/i.test(text)) {
        const key = String(params[0]);
        const matches = leads.filter((l) => l.phone.replace(/\D/g, '').endsWith(key));
        return { rows: matches.map((l) => ({ ...l })) as unknown as T[], rowCount: matches.length };
      }
      if (/FROM leads l\s+WHERE l\.id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_status,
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
            { booking_status: lead.booking_status, booking_cancelled_at: lead.booking_cancelled_at },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/FROM leads\s+WHERE id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }

      // Downlines queries
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([{ ...dl }] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }
      if (/UPDATE downlines SET leads_assigned_count/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[1]));
        if (dl) dl.leads_assigned_count += 1;
        return { rows: [], rowCount: dl ? 1 : 0 };
      }

      // Lead booking update
      if (/UPDATE leads[\s\S]*SET booking_status = 'booked'/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[8]));
        if (lead) {
          lead.booking_status = 'booked';
          lead.cal_booking_uid = String(params[0] || '') || lead.cal_booking_uid;
          lead.appointment_start_at = (params[2] as string | null) ?? lead.appointment_start_at;
          lead.appointment_join_url = String(params[3] || '') || lead.appointment_join_url;
          lead.assigned_downline_id = (params[4] as number | null) ?? null;
          lead.assignment_source = (params[6] as string | null) ?? null;
          if (params[7]) lead.downline_counted = 1;
        }
        return { rows: [], rowCount: lead ? 1 : 0 };
      }

      if (/UPDATE leads[\s\S]*last_meaningful_interaction_at/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      // Cancel nudges
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*status = 'cancelled'/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      // Insert blocked outbound job
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text) && /'blocked_provider_unavailable'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[13] as WhatsAppOutboundJobRow['channel'],
          recipient_role: params[14] as WhatsAppOutboundJobRow['recipient_role'],
          workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[2] as number | null,
          webinar_registration_id: params[3] as number | null,
          downline_id: params[4] as number | null,
          phone_key: String(params[15] || ''),
          destination_phone: String(params[16] || ''),
          destination_ref: params[5] as string | null,
          recipient_name: String(params[6] || ''),
          payload: JSON.parse(String(params[7])),
          status: 'blocked_provider_unavailable',
          provider: String(params[17] || 'telegram'),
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

      // Insert pending outbound job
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

      // Load job by id
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      // Claim job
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

      // Mark blocked unavailable
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'blocked_provider_unavailable'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'blocked_provider_unavailable';
          job.last_error_code = String(params[1]);
          job.last_error_message = String(params[2]);
          job.locked_at = null;
        }
        return { rows: job ? ([{ id: job.id }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    withTransaction: async <T>(fn: (client: QueryRunner) => Promise<T>) => fn(runner),
    leads,
    downlines,
    jobs,
    webhookEvents,
    intents,
    getNowMs: () => nowMs,
  };
}

function makeFakeSenders() {
  const waSent: Array<{ workflow: LeadWhatsAppWorkflowId; destinationPhone: string; variables: Record<string, unknown> }> = [];
  const tgSent: Array<TelegramSendRequest & { formattedText: string }> = [];

  const sendWhatsAppNotification = async (req: {
    workflow: LeadWhatsAppWorkflowId;
    destinationPhone: string;
    variables: Record<string, unknown>;
  }): Promise<WhatsAppSendResult> => {
    waSent.push({
      workflow: req.workflow,
      destinationPhone: req.destinationPhone,
      variables: req.variables,
    });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'wanotifier',
      workflow: req.workflow,
      recipientPhone: req.destinationPhone,
      httpStatus: 200,
      providerMessageId: `wa-${waSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  const sendTelegramNotification = async (
    req: TelegramSendRequest
  ): Promise<WhatsAppSendResult> => {
    const formatted = formatDownlineTelegramMessage(
      req.workflow as DownlineTelegramWorkflowId,
      req.variables as never
    );
    tgSent.push({ ...req, formattedText: formatted.text });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'telegram',
      workflow: req.workflow as DownlineTelegramWorkflowId,
      recipientPhone: null,
      httpStatus: 200,
      providerMessageId: `tg-${tgSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  return { waSent, tgSent, sendWhatsAppNotification, sendTelegramNotification };
}

function makeLead(overrides: Partial<MockLead> = {}): MockLead {
  return {
    id: 101,
    session_id: 'sess-101',
    name: 'Aarav Sharma',
    phone: '9876543210',
    email: 'aarav@example.com',
    location: 'Mumbai',
    sponsor_id: 'DL02',
    referral_phone: null,
    assigned_downline_id: 2,
    assignment_source: 'sponsor_lock',
    downline_counted: 0,
    utm_source: 'meta',
    utm_campaign: 'bizopp',
    utm_content: 'ad1',
    ref_id: 'DL02',
    cal_booking_uid: null,
    appointment_start_at: null,
    appointment_join_url: null,
    booking_cancelled_at: null,
    booking_status: 'lead',
    booking_event_name: null,
    created_at: '2026-12-25T10:00:00.000Z',
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

function invokeWebhook(
  handler: (req: Request, res: Response) => Promise<void>,
  body: Record<string, unknown>,
  secret: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return new Promise((resolve) => {
    let statusCode = 200;
    const req = {
      body,
      rawBody,
      headers: { 'x-cal-signature-256': sig },
      query: {},
    } as unknown as Request;
    const res = {
      setHeader() {
        return res;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: Record<string, unknown>) {
        resolve({ status: statusCode, json: payload });
        return res;
      },
    } as unknown as Response;
    void handler(req, res);
  });
}

describe('P1.1 helpers: proprietor config and safe platform derivation', () => {
  it('parses PROPRIETOR_DOWNLINE_ID strictly as a positive integer', () => {
    assert.deepEqual(parseProprietorDownlineId({}), {
      downlineId: null,
      configured: false,
      error: null,
    });
    assert.deepEqual(parseProprietorDownlineId({ PROPRIETOR_DOWNLINE_ID: '1' }), {
      downlineId: 1,
      configured: true,
      error: null,
    });
    const invalid = parseProprietorDownlineId({ PROPRIETOR_DOWNLINE_ID: 'rajiv' });
    assert.equal(invalid.downlineId, null);
    assert.equal(invalid.configured, true);
    assert.ok(invalid.error);
    assert.equal(parseProprietorDownlineId({ PROPRIETOR_DOWNLINE_ID: '0' }).downlineId, null);
    assert.equal(parseProprietorDownlineId({ PROPRIETOR_DOWNLINE_ID: '-5' }).downlineId, null);
  });

  it('derives clean meeting platform labels without exposing tokens or query params', () => {
    assert.equal(
      deriveCalIdMeetingPlatform('https://meet.google.com/abc-defg-hij?authuser=0&secret=tok'),
      'Google Meet'
    );
    assert.equal(
      deriveCalIdMeetingPlatform('https://us02web.zoom.us/j/123456789?pwd=SECRET'),
      'Zoom'
    );
    assert.equal(
      deriveCalIdMeetingPlatform('https://teams.microsoft.com/l/meetup-join/19%3aabc?token=x'),
      'Microsoft Teams'
    );
    assert.equal(
      deriveCalIdMeetingPlatform('https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'),
      'In-person (Google Maps directions)'
    );
    assert.equal(
      deriveCalIdMeetingPlatform('https://cal.id/rajivmehta/bopp-meeting?token=abc'),
      'Cal.id Booking Link (Not Directions)'
    );
    assert.equal(
      deriveCalIdMeetingPlatform('https://video.example.org/room/1?token=SUPERSECRET'),
      'Online Video (video.example.org)'
    );
    assert.equal(deriveCalIdMeetingPlatform(''), 'To be confirmed');
    assert.equal(deriveCalIdMeetingPlatform('javascript:alert(1)'), 'To be confirmed');
  });
});

describe('P1.1 Cal.id One-to-One Appointment Communications', () => {
  it('Scenario 1, 2, 3, 6: webhook sends prospect WA + identical proprietor & sponsor Telegram, preserves sponsor attribution, and deduplicates replays', async () => {
    const db = createMockDb('2026-12-26T06:00:00.000Z');
    db.downlines.push(
      makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
      makeDownline(2, 'Priya Deshmukh', 'DL02'),
      makeDownline(3, 'Other Partner', 'DL03')
    );
    db.leads.push(makeLead({ assigned_downline_id: 2, sponsor_id: 'DL02' }));

    const senders = makeFakeSenders();
    const secret = 'cal_test_secret_123456';
    const env = {
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      PROPRIETOR_DOWNLINE_ID: '1',
    };

    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => secret,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({
        allowed: true,
        reasonCode: null,
        reasonMessage: null,
      }),
      getNowMs: db.getNowMs,
      getEnv: () => env,
    });

    const genRef = generateCalIdBookingRef();
    db.intents.push({
      id: 1,
      ref_hash: genRef.refHash,
      ref_hint: genRef.refHint,
      lead_id: 101,
      session_id: 'sess-101',
      phone_key: '9876543210',
      assigned_downline_id: 2,
      sponsor_id: 'DL02',
      cal_event_link: 'rajivmehta/bopp-meeting',
      status: 'active',
      consumed_booking_uid: null,
      consumed_booking_id: null,
      consumed_at: null,
      revoked_at: null,
      revoke_reason: null,
      expires_at: '2026-12-26T12:00:00.000Z',
      created_at: '2026-12-26T06:00:00.000Z',
      updated_at: '2026-12-26T06:00:00.000Z',
    });

    const payload = {
      triggerEvent: 'BOOKING_CREATED',
      payload: {
        uid: 'cal-uid-p11-001',
        bookingId: 11001,
        title: 'Personal 1-on-1 Call',
        startTime: '2026-12-28T13:30:00.000Z', // 7:00 PM IST
        responses: {
          name: { value: 'Aarav Sharma', isHidden: false },
          email: { value: 'aarav@example.com', isHidden: false },
          attendeePhoneNumber: { value: '+919876543210', isHidden: false },
          cwf_booking_ref: { value: genRef.rawRef, isHidden: true },
        },
        userFieldsResponses: {
          cwf_booking_ref: { value: genRef.rawRef, isHidden: true },
        },
        meetingUrl: 'https://meet.google.com/xyz-abcd-efg?token=PRIVATE_TOKEN_123',
      },
    };

    const res1 = await invokeWebhook(handler, payload, secret);
    assert.equal(res1.status, 200);
    // Allow async fire-and-forget post-commit dispatch to settle
    await new Promise((r) => setTimeout(r, 40));

    // Scenario 1: 1 prospect WA + 2 Telegram notifications (sponsor + proprietor)
    assert.equal(senders.waSent.length, 1);
    assert.equal(senders.waSent[0].workflow, 'crestline_booking_confirmation_lead');
    assert.equal(senders.waSent[0].variables.leadName, 'Aarav Sharma');
    assert.equal(senders.waSent[0].variables.eventTime, '7:00 PM IST');
    assert.equal(
      senders.waSent[0].variables.venueOrMode,
      'In-person — Unit 103, Ackruti Star, MIDC Central Road, Andheri East, Mumbai 400093'
    );
    assert.equal(
      senders.waSent[0].variables.joinUrl,
      'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'
    );

    assert.equal(senders.tgSent.length, 2);
    const sponsorMsg = senders.tgSent.find((m) => m.downlineId === 2)!;
    const propMsg = senders.tgSent.find((m) => m.downlineId === 1)!;
    assert.ok(sponsorMsg, 'Assigned sponsor must be notified');
    assert.ok(propMsg, 'Proprietor must be notified');
    assert.equal(
      senders.tgSent.some((m) => m.downlineId === 3),
      false,
      'Unrelated downline must never be notified'
    );

    // Scenario 2: identical Telegram content, clean physical meeting format, zero leaked tokens or video links
    assert.equal(sponsorMsg.formattedText, propMsg.formattedText);
    assert.deepEqual(sponsorMsg.variables, propMsg.variables);
    assert.ok(sponsorMsg.formattedText.includes('New One-to-One Meeting Scheduled'));
    assert.ok(sponsorMsg.formattedText.includes('Aarav Sharma'));
    assert.ok(sponsorMsg.formattedText.includes('+919876543210'));
    assert.ok(sponsorMsg.formattedText.includes('7:00 PM IST'));
    assert.ok(sponsorMsg.formattedText.includes('In-person'));
    assert.ok(sponsorMsg.formattedText.includes('Ackruti Star'));
    assert.ok(sponsorMsg.formattedText.includes('https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'));
    assert.equal(sponsorMsg.formattedText.includes('PRIVATE_TOKEN_123'), false);
    assert.equal(sponsorMsg.formattedText.includes('meet.google.com'), false);

    // Scenario 3: correct sponsor attribution preserved
    assert.ok(sponsorMsg.formattedText.includes('Priya Deshmukh'));
    assert.equal(db.leads[0].assigned_downline_id, 2);
    assert.equal(db.leads[0].assignment_source, 'sponsor_lock');

    // Scenario 6: duplicate webhook produces zero duplicate notifications
    const res2 = await invokeWebhook(handler, payload, secret);
    assert.equal(res2.status, 200);
    assert.equal(res2.json.deduplicated, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(senders.waSent.length, 1);
    assert.equal(senders.tgSent.length, 2);
  });

  it('Scenario 4: proprietor acting as sponsor receives only one Telegram notification', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'));
    const lead = makeLead({ assigned_downline_id: 1, sponsor_id: 'RAJIV', booking_status: 'booked' });
    db.leads.push(lead);
    const senders = makeFakeSenders();

    const out = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: 1,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-28T13:30:00.000Z',
        leadJoinUrl: 'https://us02web.zoom.us/j/123?pwd=SECRET',
        bookingRef: 'CAL-same-1',
        bookingKeySuffix: 'cal:same-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
        }),
      }
    );

    assert.equal(out.leadConfirmed, true);
    assert.equal(out.dlConfirmed, true);
    assert.equal(out.proprietorConfirmed, false);
    assert.equal(senders.tgSent.length, 1);
    assert.equal(senders.tgSent[0].downlineId, 1);
    assert.ok(senders.tgSent[0].formattedText.includes('In-person'));
    assert.ok(senders.tgSent[0].formattedText.includes('https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'));
    assert.equal(senders.tgSent[0].formattedText.includes('zoom.us'), false);
    assert.equal(senders.tgSent[0].formattedText.includes('SECRET'), false);
  });

  it('Scenario 5: one unavailable or throwing Telegram recipient does not block the other', async () => {
    // 5a: Sponsor unlinked -> proprietor still receives notification
    {
      const db = createMockDb();
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(2, 'Priya Deshmukh', 'DL02')
      );
      const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked' });
      db.leads.push(lead);
      const senders = makeFakeSenders();

      const out = await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead,
          downlineId: 2,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: '2026-12-28T13:30:00.000Z',
          leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
          bookingRef: 'CAL-iso-1',
          bookingKeySuffix: 'cal:iso-1',
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
          sendTelegramNotification: senders.sendTelegramNotification,
          checkDownlineTelegramEligible: async (dl) =>
            dl.id === 2
              ? { allowed: false, reasonCode: 'TELEGRAM_NOT_LINKED', reasonMessage: 'Unlinked' }
              : { allowed: true, reasonCode: null, reasonMessage: null },
          getNowMs: db.getNowMs,
          getEnv: () => ({
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
            PROPRIETOR_DOWNLINE_ID: '1',
          }),
        }
      );

      assert.equal(out.dlConfirmed, false);
      assert.equal(out.proprietorConfirmed, true);
      assert.equal(senders.tgSent.length, 1);
      assert.equal(senders.tgSent[0].downlineId, 1);
      assert.ok(senders.tgSent[0].formattedText.includes('Priya Deshmukh'));
    }

    // 5b: Sponsor dispatch throws -> proprietor still receives notification
    {
      const db = createMockDb();
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(2, 'Priya Deshmukh', 'DL02')
      );
      const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked' });
      db.leads.push(lead);
      const senders = makeFakeSenders();

      const out = await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead,
          downlineId: 2,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: '2026-12-28T13:30:00.000Z',
          leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
          bookingRef: 'CAL-iso-2',
          bookingKeySuffix: 'cal:iso-2',
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
          sendTelegramNotification: async (req) => {
            if (req.downlineId === 2) throw new Error('Simulated transient failure');
            return senders.sendTelegramNotification(req);
          },
          checkDownlineTelegramEligible: async () => ({
            allowed: true,
            reasonCode: null,
            reasonMessage: null,
          }),
          getNowMs: db.getNowMs,
          getEnv: () => ({
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
            PROPRIETOR_DOWNLINE_ID: '1',
          }),
        }
      );

      assert.equal(out.dlConfirmed, false);
      assert.equal(out.proprietorConfirmed, true);
      assert.equal(senders.tgSent.length, 1);
      assert.equal(senders.tgSent[0].downlineId, 1);
    }
  });

  it('Scenario 7: consent, Telegram preferences, and global kill switches remain effective', async () => {
    // 7a: WhatsApp kill switch blocks prospect WA without blocking Telegram
    {
      const db = createMockDb();
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(2, 'Priya Deshmukh', 'DL02')
      );
      const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked' });
      db.leads.push(lead);
      const senders = makeFakeSenders();

      const out = await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead,
          downlineId: 2,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: '2026-12-28T13:30:00.000Z',
          leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
          bookingRef: 'CAL-ks-wa',
          bookingKeySuffix: 'cal:ks-wa',
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
          sendTelegramNotification: senders.sendTelegramNotification,
          checkDownlineTelegramEligible: async () => ({
            allowed: true,
            reasonCode: null,
            reasonMessage: null,
          }),
          getNowMs: db.getNowMs,
          getEnv: () => ({
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
            PROPRIETOR_DOWNLINE_ID: '1',
          }),
        }
      );

      assert.equal(out.leadConfirmed, false);
      assert.equal(out.dlConfirmed, true);
      assert.equal(out.proprietorConfirmed, true);
      assert.equal(senders.waSent.length, 0);
      assert.equal(senders.tgSent.length, 2);
      assert.equal(
        db.jobs.find((j) => j.workflow === 'crestline_booking_confirmation_lead')?.status,
        'blocked_provider_unavailable'
      );
    }

    // 7b: Telegram kill switch blocks BOTH Telegram jobs with zero WhatsApp fallback
    {
      const db = createMockDb();
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(2, 'Priya Deshmukh', 'DL02')
      );
      const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked' });
      db.leads.push(lead);
      const senders = makeFakeSenders();

      const out = await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead,
          downlineId: 2,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: '2026-12-28T13:30:00.000Z',
          leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
          bookingRef: 'CAL-ks-tg',
          bookingKeySuffix: 'cal:ks-tg',
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
          sendTelegramNotification: senders.sendTelegramNotification,
          checkDownlineTelegramEligible: async () => ({
            allowed: false,
            reasonCode: 'TELEGRAM_NOT_ACTIVATED',
            reasonMessage: 'Kill switch disabled',
          }),
          getNowMs: db.getNowMs,
          getEnv: () => ({
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
            PROPRIETOR_DOWNLINE_ID: '1',
          }),
        }
      );

      assert.equal(out.leadConfirmed, true);
      assert.equal(out.dlConfirmed, false);
      assert.equal(out.proprietorConfirmed, false);
      assert.equal(senders.tgSent.length, 0);
      assert.equal(
        db.jobs.filter(
          (j) =>
            j.workflow === 'crestline_booking_confirmation_dl' &&
            j.status === 'blocked_provider_unavailable'
        ).length,
        2
      );
      assert.equal(
        db.jobs.some(
          (j) => j.workflow === 'crestline_booking_confirmation_dl' && j.channel === 'whatsapp'
        ),
        false
      );
    }

    // 7c: Opted-out prospect skips WA without blocking Telegram
    {
      const db = createMockDb();
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(2, 'Priya Deshmukh', 'DL02')
      );
      const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked', whatsapp_opt_out: true });
      db.leads.push(lead);
      const senders = makeFakeSenders();

      const out = await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead,
          downlineId: 2,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: '2026-12-28T13:30:00.000Z',
          leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
          bookingRef: 'CAL-optout',
          bookingKeySuffix: 'cal:optout',
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
          sendTelegramNotification: senders.sendTelegramNotification,
          checkDownlineTelegramEligible: async () => ({
            allowed: true,
            reasonCode: null,
            reasonMessage: null,
          }),
          getNowMs: db.getNowMs,
          getEnv: () => ({
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
            PROPRIETOR_DOWNLINE_ID: '1',
          }),
        }
      );

      assert.equal(out.leadConfirmed, false);
      assert.equal(out.dlConfirmed, true);
      assert.equal(out.proprietorConfirmed, true);
      assert.equal(senders.waSent.length, 0);
      assert.equal(senders.tgSent.length, 2);
    }
  });

  it('Scenario 8: existing webinar notifications remain unaffected (single sponsor, existing format)', async () => {
    const db = createMockDb();
    db.downlines.push(
      makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
      makeDownline(2, 'Priya Deshmukh', 'DL02')
    );
    const lead = makeLead({ assigned_downline_id: 2, booking_status: 'booked' });
    db.leads.push(lead);
    const senders = makeFakeSenders();

    const out = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: 2,
        eventName: 'Live Training Webinar',
        eventStartUtc: '2026-12-28T13:30:00.000Z',
        leadJoinUrl: 'https://webinar.gg/join/room-1?token=secret',
        dlJoinUrl: 'https://webinar.gg/join/room-1',
        bookingRef: 'WEB-room-1-101',
        bookingKeySuffix: 'webinar:room-1',
        webinarId: 'room-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
        }),
      }
    );

    assert.equal(out.leadConfirmed, true);
    assert.equal(out.dlConfirmed, true);
    assert.equal(out.proprietorConfirmed, false);
    assert.equal(senders.tgSent.length, 1);
    assert.equal(senders.tgSent[0].downlineId, 2);
    assert.ok(senders.tgSent[0].formattedText.includes('Session Booking Confirmed'));
    assert.equal(senders.tgSent[0].formattedText.includes('New One-to-One Meeting Scheduled'), false);
    assert.equal(
      senders.waSent[0].variables.venueOrMode,
      'Live Online Webinar (Webinar.gg)'
    );
  });
});
