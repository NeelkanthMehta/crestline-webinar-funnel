/**
 * P2.4.1.3 — Cal.id Physical Meeting & Secure Booking Identity Regression Tests
 *
 * NOTE: All Cal.id webhook payloads in this suite are SYNTHETIC fixtures used to
 * validate defensive parsing, conflict handling, organizer exclusion, and fail-closed
 * behavior. They are NOT verified live Cal.id production webhook captures.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import {
  buildCalIdBookingUrl,
  DEFAULT_FUNNEL_CONFIG,
  extractCalIdParams,
  isSafeGoogleMapsUrl,
} from '../../src/lib/funnel.ts';
import {
  createCalIdWebhookHandler,
  extractCalIdAttendeeIdentity,
} from '../bookingEndpoints.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import type { DownlineRecord, QueryRunner } from '../db.ts';
import type { DownlineTelegramWorkflowId } from '../dlTelegramWorkflows.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';
import type {
  NotificationWorkflowId,
  TelegramSendRequest,
  WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  deriveCalIdMeetingPlatform,
  handlePostBookingNotifications,
} from '../notificationScheduler.ts';
import {
  DEFAULT_CAL_ID_URL,
  DEFAULT_PHYSICAL_MEETING_MAPS_URL,
  DEFAULT_PHYSICAL_MEETING_VENUE,
  INVALID_PHYSICAL_MEETING_CONFIG_CODE,
  isGoogleMapsDirectionsUrl,
  PHYSICAL_MEETING_EVENT_NAME,
  PHYSICAL_MEETING_FORMAT_LABEL,
  resolvePhysicalMeetingConfig,
} from '../physicalMeeting.ts';
import { formatDownlineTelegramMessage } from '../telegram.ts';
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
  booked_at: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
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

function makeLead(overrides: Partial<MockLead> = {}): MockLead {
  return {
    id: 101,
    session_id: 'sess-p2413',
    name: 'Ananya Kulkarni',
    phone: '919876543210',
    email: 'ananya@example.com',
    location: 'Mumbai',
    sponsor_id: 'NEEL',
    referral_phone: null,
    assigned_downline_id: 2,
    assignment_source: 'sponsor_lock',
    downline_counted: 1,
    utm_source: 'meta',
    utm_campaign: 'mumbai_bopp',
    utm_content: 'ad1',
    ref_id: 'NEEL',
    cal_booking_uid: null,
    appointment_start_at: null,
    appointment_join_url: null,
    booking_cancelled_at: null,
    booking_status: 'lead',
    booking_event_name: null,
    booked_at: null,
    reminder_24h_sent: false,
    reminder_1h_sent: false,
    created_at: '2026-12-20T04:00:00.000Z',
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

function createMockDb(initialNowIso = '2026-12-29T04:30:00.000Z') {
  let nowMs = Date.parse(initialNowIso);
  let nextJobId = 1;
  let nextEventId = 1;
  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const webhookEvents: MockWebhookEvent[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      const trimmed = text.trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL|SELECT pg_advisory_xact_lock)/i.test(trimmed)) {
        return { rows: [], rowCount: 0 };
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

      if (/FROM webhook_events[\s\S]*WHERE provider = \$1 AND delivery_id = \$2/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        const ev = webhookEvents.find(
          (e) => e.provider === provider && e.delivery_id === deliveryId
        );
        return { rows: ev ? ([{ ...ev }] as unknown as T[]) : [], rowCount: ev ? 1 : 0 };
      }

      if (/FROM webhook_events[\s\S]*(BOOKING_CANCELLED|rescheduleUid)/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE webhook_events[\s\S]*WHERE id = \$1/i.test(text)) {
        const ev = webhookEvents.find((e) => e.id === Number(params[0]));
        if (!ev) return { rows: [], rowCount: 0 };
        ev.status = String(params[1]);
        const patchIdx = text.indexOf('recovery_payload');
        if (patchIdx !== -1 && typeof params[2] === 'string' && params[2].startsWith('{')) {
          try {
            ev.recovery_payload = JSON.parse(params[2]);
          } catch {
            // ignore non-JSON param
          }
        }
        ev.error_details = params.find((p) => typeof p === 'string' && p.includes(':')) as
          | string
          | null
          | undefined ?? ev.error_details;
        return { rows: [{ id: ev.id }] as unknown as T[], rowCount: 1 };
      }

      // Leads matching & updates
      if (/FROM leads[\s\S]*WHERE cal_booking_uid = \$1/i.test(text)) {
        const matches = leads.filter((l) => l.cal_booking_uid === String(params[0]));
        return { rows: matches.map((l) => ({ ...l })) as unknown as T[], rowCount: matches.length };
      }
      if (/FROM leads[\s\S]*right\(regexp_replace\(phone/i.test(text)) {
        const key = String(params[0]);
        const matches = leads.filter((l) => l.phone.replace(/\D/g, '').endsWith(key));
        return { rows: matches.map((l) => ({ ...l })) as unknown as T[], rowCount: matches.length };
      }
      if (/FROM leads[\s\S]*booking_status = 'booked'[\s\S]*webinar_id IS NULL/i.test(text)) {
        const rows = leads
          .filter(
            (l) =>
              l.booking_status === 'booked' &&
              !l.booking_cancelled_at &&
              l.appointment_start_at &&
              Date.parse(l.appointment_start_at) > nowMs
          )
          .map((l) => ({
            ...l,
            has_wa_opt_out: false,
            has_wa_consent_block: false,
            has_wa_uncertain: false,
          }));
        return { rows: rows as unknown as T[], rowCount: rows.length };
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
      if (/SELECT booking_status, booking_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_status,
              booking_cancelled_at: lead.booking_cancelled_at,
              appointment_start_at: lead.appointment_start_at,
              webinar_id: null,
              whatsapp_opt_in: lead.whatsapp_opt_in,
              whatsapp_opt_out: lead.whatsapp_opt_out,
              whatsapp_suppressed: lead.whatsapp_suppressed,
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/FROM leads\s+WHERE id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = 'lead'/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) {
          lead.booking_status = 'lead';
          lead.booked_at = null;
          lead.appointment_start_at = null;
          lead.booking_cancelled_at = new Date(nowMs).toISOString();
        }
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = 'booked'/i.test(text)) {
        const isReschedUpdate = /reminder_24h_sent = CASE/i.test(text);
        if (isReschedUpdate && params.length >= 11) {
          const lead = leads.find((l) => l.id === Number(params[8]));
          if (lead) {
            lead.booking_status = 'booked';
            lead.cal_booking_uid = String(params[0] || '') || lead.cal_booking_uid;
            lead.booked_at = lead.booked_at || String(params[1]);
            lead.appointment_start_at = (params[2] as string | null) || lead.appointment_start_at;
            lead.appointment_join_url = String(params[3] || '') || lead.appointment_join_url;
            lead.booking_cancelled_at = null;
            lead.assigned_downline_id = (params[4] as number | null) ?? lead.assigned_downline_id;
            lead.assignment_source = (params[6] as string | null) ?? lead.assignment_source;
            lead.booking_event_name = String(params[9] || '') || lead.booking_event_name;
            if (params[10] === true) {
              lead.reminder_24h_sent = false;
              lead.reminder_1h_sent = false;
            }
          }
          return { rows: [], rowCount: lead ? 1 : 0 };
        }
        if (isReschedUpdate && params.length >= 6) {
          const lead = leads.find((l) => l.id === Number(params[3]));
          if (lead) {
            lead.booking_status = 'booked';
            lead.cal_booking_uid = String(params[0] || '') || lead.cal_booking_uid;
            lead.appointment_start_at = (params[1] as string | null) || lead.appointment_start_at;
            lead.appointment_join_url = String(params[2] || '') || lead.appointment_join_url;
            lead.booking_cancelled_at = null;
            lead.booking_event_name = String(params[4] || '') || lead.booking_event_name;
            if (params[5] === true) {
              lead.reminder_24h_sent = false;
              lead.reminder_1h_sent = false;
            }
          }
          return { rows: [], rowCount: lead ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([{ ...dl }] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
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

      // Insert processing outbound job (claimOrEnqueueOutboundJob used by cron)
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text) && /'processing'/i.test(text)) {
        const jobKey = String(params[0]);
        const existing = jobs.find((j) => j.job_key === jobKey);
        if (existing) {
          if (['pending', 'failed_retryable'].includes(existing.status)) {
            existing.status = 'processing';
            existing.attempts += 1;
            return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 };
          }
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
          downline_id: (params[12] as number | null) ?? null,
          phone_key: String(params[6] || ''),
          destination_phone: String(params[7] || ''),
          destination_ref: (params[8] as string | null) ?? null,
          recipient_name: String(params[9] || ''),
          payload: JSON.parse(String(params[10])),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: Number(params[11] || 5),
          scheduled_for: String(params[13] || new Date(nowMs).toISOString()),
          expires_at: (params[14] as string | null) ?? null,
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

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'cancelled'/i.test(text)) {
        let count = 0;
        for (const j of jobs) {
          if (
            j.status === 'pending' ||
            j.status === 'failed_retryable' ||
            j.status === 'blocked_provider_unavailable'
          ) {
            if (/workflow = ANY/i.test(text)) {
              const allowed = Array.isArray(params[2]) ? (params[2] as string[]) : [];
              if (j.lead_id === Number(params[0]) && allowed.includes(j.workflow)) {
                j.status = 'cancelled';
                j.cancel_reason = String(params[1] || '');
                count += 1;
              }
            } else if (/WHERE id = \$1/i.test(text) && j.id === Number(params[0])) {
              j.status = 'cancelled';
              count += 1;
            }
          }
        }
        return { rows: Array.from({ length: count }, (_, idx) => ({ id: idx + 1 })) as unknown as T[], rowCount: count };
      }

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'processing'/i.test(text)) {
        const jobId = Number(params[0]);
        const job = jobs.find(
          (j) =>
            j.id === jobId &&
            (j.status === 'pending' || j.status === 'failed_retryable')
        );
        if (!job) {
          const byKey = jobs.find(
            (j) =>
              j.job_key === String(params[0]) &&
              (j.status === 'pending' || j.status === 'failed_retryable')
          );
          if (!byKey) return { rows: [], rowCount: 0 };
          byKey.status = 'processing';
          byKey.attempts += 1;
          return { rows: [{ ...byKey }] as unknown as T[], rowCount: 1 };
        }
        job.status = 'processing';
        job.attempts += 1;
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'accepted'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1] || '');
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = \$2/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = String(params[1]) as WhatsAppOutboundJobRow['status'];
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      if (/FROM whatsapp_outbound_jobs[\s\S]*WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      if (/FROM whatsapp_outbound_jobs[\s\S]*WHERE job_key = \$1/i.test(text)) {
        const job = jobs.find((j) => j.job_key === String(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    leads,
    downlines,
    jobs,
    webhookEvents,
    getNowMs: () => nowMs,
    setNowIso: (iso: string) => {
      nowMs = Date.parse(iso);
    },
    withTransaction: async <T>(fn: (client: QueryRunner) => Promise<T>) => fn(runner),
  };
}

function makeFakeSenders() {
  const waSent: Array<{ workflow: string; destinationPhone: string; variables: Record<string, string> }> = [];
  const tgSent: Array<{ downlineId: number; workflow: string; variables: Record<string, unknown>; formattedText: string }> = [];

  const sendWhatsAppNotification = async (req: {
    workflow: LeadWhatsAppWorkflowId;
    destinationPhone: string;
    variables: Record<string, string>;
  }): Promise<WhatsAppSendResult> => {
    waSent.push({
      workflow: req.workflow,
      destinationPhone: req.destinationPhone,
      variables: { ...req.variables },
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
      providerMessageId: `wa_${waSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  const sendTelegramNotification = async (req: TelegramSendRequest): Promise<WhatsAppSendResult> => {
    const wf = req.workflow as DownlineTelegramWorkflowId;
    const formatted = formatDownlineTelegramMessage(wf, req.variables as never);
    tgSent.push({
      downlineId: req.downlineId ?? 0,
      workflow: wf,
      variables: { ...(req.variables as Record<string, unknown>) },
      formattedText: formatted.text,
    });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'telegram',
      workflow: wf,
      recipientPhone: null,
      httpStatus: 200,
      providerMessageId: `tg_${tgSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  return { waSent, tgSent, sendWhatsAppNotification, sendTelegramNotification };
}

function invokeSignedWebhook(
  handler: ReturnType<typeof createCalIdWebhookHandler>,
  body: Record<string, unknown>,
  secret: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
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

describe('P2.4.1.3 Cal.id URL & phone prefill', () => {
  it('defaults to approved bopp-meeting destination and URL-encodes international phone', () => {
    assert.equal(DEFAULT_FUNNEL_CONFIG.CAL_ID_URL, 'https://cal.id/rajivmehta/bopp-meeting');
    assert.equal(extractCalIdParams('').publicUrl, 'https://cal.id/rajivmehta/bopp-meeting');
    assert.equal(DEFAULT_CAL_ID_URL, 'https://cal.id/rajivmehta/bopp-meeting');

    const built = buildCalIdBookingUrl(DEFAULT_FUNNEL_CONFIG.CAL_ID_URL, {
      name: 'Ananya Kulkarni',
      email: 'ananya@example.com',
      phone: '98765 43210',
      notes: 'Ref: NEEL | Phone: 919876543210 | ASL: 29/Female/Mumbai',
    });
    assert.ok(built.startsWith('https://cal.id/rajivmehta/bopp-meeting?'));
    assert.ok(built.includes('phone=%2B919876543210'), `Expected encoded E.164 phone in ${built}`);
    assert.ok(built.includes('name=Ananya+Kulkarni'));
    assert.ok(built.includes('email=ananya%40example.com'));
    assert.ok(built.includes('notes=Ref%3A+NEEL'));
    assert.equal(built.includes('token='), false);
    assert.equal(built.includes('secret='), false);
  });
});

describe('P2.4.1.3 Physical meeting config & validation', () => {
  it('uses approved defaults when env vars are unset and rejects Google Maps as a video platform', () => {
    const cfg = resolvePhysicalMeetingConfig({});
    assert.equal(cfg.valid, true);
    assert.equal(cfg.calIdUrl, DEFAULT_CAL_ID_URL);
    assert.equal(cfg.venueAddress, DEFAULT_PHYSICAL_MEETING_VENUE);
    assert.equal(cfg.mapsDirectionsUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
    assert.equal(cfg.eventName, PHYSICAL_MEETING_EVENT_NAME);
    assert.equal(cfg.formatLabel, PHYSICAL_MEETING_FORMAT_LABEL);
    assert.equal(cfg.durationMinutes, 45);
    assert.equal(cfg.timezone, 'Asia/Kolkata');

    assert.equal(isGoogleMapsDirectionsUrl(DEFAULT_PHYSICAL_MEETING_MAPS_URL), true);
    assert.equal(isSafeGoogleMapsUrl(DEFAULT_PHYSICAL_MEETING_MAPS_URL), true);
    assert.equal(
      deriveCalIdMeetingPlatform(DEFAULT_PHYSICAL_MEETING_MAPS_URL),
      'In-person (Google Maps directions)'
    );
    assert.equal(
      deriveCalIdMeetingPlatform(DEFAULT_CAL_ID_URL),
      'Cal.id Booking Link (Not Directions)'
    );
  });

  it('rejects Cal.id, video links, HTTP, and untrusted domains as directions URLs', () => {
    assert.equal(isGoogleMapsDirectionsUrl(DEFAULT_CAL_ID_URL), false);
    assert.equal(isGoogleMapsDirectionsUrl('https://meet.google.com/abc-defg-hij'), false);
    assert.equal(isGoogleMapsDirectionsUrl('https://zoom.us/j/123456'), false);
    assert.equal(isGoogleMapsDirectionsUrl('http://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'), false);
    assert.equal(isGoogleMapsDirectionsUrl('https://evil.example/maps/place'), false);
    assert.equal(isGoogleMapsDirectionsUrl(''), false);

    assert.equal(
      resolvePhysicalMeetingConfig({ FUNNEL_PHYSICAL_MEETING_VENUE: '' }).valid,
      false
    );
    assert.equal(
      resolvePhysicalMeetingConfig({ FUNNEL_PHYSICAL_MEETING_MAPS_URL: DEFAULT_CAL_ID_URL }).valid,
      false
    );
    assert.equal(
      resolvePhysicalMeetingConfig({ FUNNEL_CAL_ID_URL: 'https://evil.example/book' }).valid,
      false
    );
  });

  it('blocks WA and TG notifications safely when physical meeting config is invalid', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'), makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    const lead = makeLead();
    db.leads.push(lead);
    const senders = makeFakeSenders();

    const out = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: 2,
        eventName: 'Business Opportunity Briefing',
        eventStartUtc: '2026-12-30T13:30:00.000Z',
        leadJoinUrl: 'https://meet.google.com/should-be-ignored',
        bookingRef: 'CAL-badcfg',
        bookingKeySuffix: 'cal:badcfg',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
          FUNNEL_PHYSICAL_MEETING_MAPS_URL: DEFAULT_CAL_ID_URL,
        }),
      }
    );

    assert.equal(out.leadConfirmed, false);
    assert.equal(out.dlConfirmed, false);
    assert.equal(out.proprietorConfirmed, false);
    assert.equal(out.remindersScheduled, 0);
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);
    assert.ok(
      db.jobs.every(
        (j) =>
          j.status === 'blocked_provider_unavailable' &&
          j.last_error_code === INVALID_PHYSICAL_MEETING_CONFIG_CODE
      )
    );
  });
});

describe('P2.4.1.3 Secure attendee identity extraction (SYNTHETIC fixtures)', () => {
  it('extracts attendeePhoneNumber from responses and excludes organizer phone/name/email', () => {
    const id1 = extractCalIdAttendeeIdentity({
      triggerEvent: 'BOOKING_CREATED',
      payload: {
        uid: 'syn-1',
        organizer: {
          name: 'Rajiv Mehta',
          email: 'organizer@example.com',
          phone: '+919819084927',
        },
        hosts: [{ phone: '+919819084927' }],
        attendees: [{ name: 'Ananya Kulkarni', email: 'ananya@example.com' }],
        responses: {
          attendeePhoneNumber: { label: 'Phone number', value: '+91 98765 43210' },
        },
        notes: 'FakePhone: +919999999999 | leadId: 999',
      },
    });
    assert.equal(id1.phoneKey, '9876543210');
    assert.equal(id1.phoneConflict, false);
    assert.equal(id1.phoneInvalid, false);
    assert.equal(id1.attendeeNameHint, 'Ananya Kulkarni');
    assert.equal(id1.attendeeEmail, 'ananya@example.com');

    // Organizer-only phone must never be picked as attendee phone
    const orgOnly = extractCalIdAttendeeIdentity({
      triggerEvent: 'BOOKING_CREATED',
      payload: {
        uid: 'syn-2',
        organizer: { phone: '+919819084927', name: 'Rajiv Mehta', email: 'rajiv@example.com' },
        attendees: [{ name: 'Priya' }],
      },
    });
    assert.equal(orgOnly.phoneKey, null);
    assert.equal(orgOnly.phoneConflict, false);
    assert.equal(orgOnly.phoneInvalid, false);
    assert.equal(orgOnly.attendeeNameHint, 'Priya');
    assert.equal(orgOnly.attendeeEmail, '');
  });

  it('flags conflicting and malformed attendee phones and routes webhook to manual reconciliation without notifying', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'), makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    db.leads.push(makeLead({ id: 10, phone: '919876543210', cal_booking_uid: 'syn-uid-conflict' }));
    const senders = makeFakeSenders();
    const secret = 'p2413_secret_key';

    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => secret,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
        PROPRIETOR_DOWNLINE_ID: '1',
      }),
    });

    // Conflicting attendeePhoneNumber vs attendees[0].phoneNumber
    const resConflict = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_CREATED',
        payload: {
          uid: 'syn-uid-100',
          startTime: '2026-12-30T13:30:00.000Z',
          attendees: [{ name: 'Ananya', phoneNumber: '+919876543210' }],
          responses: { attendeePhoneNumber: { value: '+919811112222' } },
        },
      },
      secret
    );
    assert.equal(resConflict.status, 200);
    assert.equal(resConflict.json.status, 'manual_reconciliation_required');
    assert.equal(resConflict.json.reason, 'CONFLICTING_ATTENDEE_PHONE');
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);

    // Invalid edited attendeePhoneNumber
    const resInvalid = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_RESCHEDULED',
        payload: {
          uid: 'syn-uid-conflict',
          startTime: '2026-12-30T13:30:00.000Z',
          responses: { attendeePhoneNumber: { value: '+14155550199' } },
        },
      },
      secret
    );
    assert.equal(resInvalid.status, 200);
    assert.equal(resInvalid.json.status, 'manual_reconciliation_required');
    assert.equal(resInvalid.json.reason, 'INVALID_ATTENDEE_PHONE');
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);

    // Modified phone vs trusted booking UID -> UID_PHONE_CONFLICT (no silent reassignment)
    const resUidMismatch = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_RESCHEDULED',
        payload: {
          uid: 'syn-uid-conflict',
          startTime: '2026-12-30T14:30:00.000Z',
          responses: { attendeePhoneNumber: { value: '+919822223333' } },
        },
      },
      secret
    );
    assert.equal(resUidMismatch.status, 200);
    assert.equal(resUidMismatch.json.status, 'manual_reconciliation_required');
    assert.equal(resUidMismatch.json.reason, 'UID_PHONE_CONFLICT');
    assert.equal(db.leads[0].phone, '919876543210');
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);
  });

  it('routes ambiguous duplicate-phone matches without mutating or notifying', async () => {
    const db = createMockDb();
    db.leads.push(
      makeLead({ id: 1, phone: '919876543210' }),
      makeLead({ id: 2, phone: '919876543210' })
    );
    const senders = makeFakeSenders();
    const secret = 'p2413_secret_amb';
    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => secret,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      getNowMs: db.getNowMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true' }),
    });

    const res = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_CREATED',
        payload: {
          uid: 'syn-amb-1',
          startTime: '2026-12-30T13:30:00.000Z',
          responses: { attendeePhoneNumber: { value: '+919876543210' } },
        },
      },
      secret
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'manual_reconciliation_required');
    assert.equal(res.json.reason, 'MISSING_BOOKING_REF');
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);
  });
});

describe('P2.4.1.3 Physical WhatsApp, Telegram, cron reminders, cancel & reschedule', () => {
  it('delivers all 4 physical WA utility payloads, identical Neelkanth+Rajiv Telegram alerts, and T-60m physical TG reminder', async () => {
    // Booked 25 Dec 2026 09:30 IST -> event 30 Dec 2026 19:00 IST (D=5):
    // schedules alternate-day (26, 28 Dec), event-day (30 Dec), and final 60m reminders.
    const db = createMockDb('2026-12-25T04:00:00.000Z');
    db.downlines.push(
      makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
      makeDownline(2, 'Neelkanth Mehta', 'NEEL')
    );
    const lead = makeLead({ assigned_downline_id: 2, sponsor_id: 'NEEL', booking_status: 'booked' });
    db.leads.push(lead);
    const senders = makeFakeSenders();

    const out = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: 2,
        eventName: 'Business Opportunity Briefing',
        eventStartUtc: '2026-12-30T13:30:00.000Z', // 7:00 PM IST
        leadJoinUrl: 'https://meet.google.com/ignored-online-link',
        bookingRef: 'CAL-phys-1',
        bookingKeySuffix: 'cal:phys-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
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
    assert.equal(out.proprietorConfirmed, true);

    // 1. Booking confirmation WA payload (5 vars)
    const waConfirm = senders.waSent[0];
    assert.equal(waConfirm.workflow, 'crestline_booking_confirmation_lead');
    assert.equal(
      waConfirm.variables.venueOrMode,
      `In-person — ${DEFAULT_PHYSICAL_MEETING_VENUE}`
    );
    assert.equal(waConfirm.variables.joinUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);

    // 2. Identical Telegram confirmation alerts to Neelkanth and Rajiv
    assert.equal(senders.tgSent.length, 2);
    assert.equal(senders.tgSent[0].formattedText, senders.tgSent[1].formattedText);
    const text = senders.tgSent[0].formattedText;
    for (const expected of [
      'Ananya Kulkarni',
      '+919876543210',
      'Neelkanth Mehta',
      '7:00 PM IST',
      'In-person',
      DEFAULT_PHYSICAL_MEETING_VENUE,
      DEFAULT_PHYSICAL_MEETING_MAPS_URL,
    ]) {
      assert.ok(text.includes(expected), `Expected "${expected}" in Telegram message:\n${text}`);
    }
    assert.equal(text.includes('meet.google.com'), false);

    // 3. Scheduled reminders (early, event-day, final lead, final DL) all use Google Maps URL
    for (const wf of [
      'crestline_reminder_booking',
      'crestline_reminder_event_day',
      'crestline_reminder_final_lead',
    ]) {
      const remJob = db.jobs.find((j) => j.workflow === wf);
      assert.ok(remJob, `Expected scheduled job for ${wf}`);
      const vars = (remJob.payload as { variables: Record<string, string> }).variables;
      assert.equal(vars.joinUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
      assert.equal(vars.eventTime, '7:00 PM IST');
    }

    const dlFinalJob = db.jobs.find((j) => j.workflow === 'crestline_reminder_final_dl');
    assert.ok(dlFinalJob);
    const dlFinalFormatted = formatDownlineTelegramMessage(
      'crestline_reminder_final_dl',
      (dlFinalJob.payload as { variables: Record<string, unknown> }).variables as never
    );
    assert.ok(dlFinalFormatted.text.includes('In-Person Meeting Reminder'));
    assert.ok(dlFinalFormatted.text.includes(DEFAULT_PHYSICAL_MEETING_VENUE));
    assert.ok(dlFinalFormatted.text.includes(DEFAULT_PHYSICAL_MEETING_MAPS_URL));
    assert.equal(dlFinalFormatted.text.includes('Session Link'), false);
    assert.equal(dlFinalFormatted.replyMarkup?.inline_keyboard[0][0].text, 'Open Google Maps');
  });

  it('cron generates physical Google Maps reminders and blocks sends on invalid physical config', async () => {
    const db = createMockDb('2026-12-30T12:40:00.000Z'); // T-50m before 7:00 PM IST
    db.downlines.push(makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    db.leads.push(
      makeLead({
        id: 20,
        booking_status: 'booked',
        booked_at: '2026-12-28T04:00:00.000Z',
        appointment_start_at: '2026-12-30T13:30:00.000Z',
        appointment_join_url: 'https://cal.id/rajivmehta/bopp-meeting',
        reminder_1h_sent: false,
      })
    );
    const senders = makeFakeSenders();

    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      }),
    });

    const leadFinal = senders.waSent.find((m) => m.workflow === 'crestline_reminder_final_lead');
    const dlFinal = senders.tgSent.find((m) => m.workflow === 'crestline_reminder_final_dl');
    assert.ok(leadFinal, 'Cron should dispatch physical Lead T-60m reminder');
    assert.equal(leadFinal.variables.joinUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
    assert.ok(dlFinal, 'Cron should dispatch physical DL T-60m reminder');
    assert.ok(dlFinal.formattedText.includes('In-Person Meeting Reminder'));
    assert.ok(dlFinal.formattedText.includes(DEFAULT_PHYSICAL_MEETING_MAPS_URL));

    // Invalid physical config -> cron sends ZERO misleading reminders
    const sendersBlocked = makeFakeSenders();
    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: sendersBlocked.sendWhatsAppNotification as never,
      sendTelegramNotification: sendersBlocked.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
        FUNNEL_PHYSICAL_MEETING_MAPS_URL: 'https://evil.example/fake-maps',
      }),
    });
    assert.equal(sendersBlocked.waSent.length, 0);
    assert.equal(sendersBlocked.tgSent.length, 0);
  });

  it('handles physical booking reschedule & cancellation with fresh Google Maps confirmation and zero online URLs', async () => {
    const db = createMockDb('2026-12-26T04:00:00.000Z');
    db.downlines.push(
      makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
      makeDownline(2, 'Neelkanth Mehta', 'NEEL')
    );
    db.leads.push(
      makeLead({
        id: 50,
        booking_status: 'booked',
        cal_booking_uid: 'syn-resched-50',
        appointment_start_at: '2026-12-29T13:30:00.000Z',
        assigned_downline_id: 2,
      })
    );
    const senders = makeFakeSenders();
    const secret = 'p2413_resched_secret';
    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => secret,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
        PROPRIETOR_DOWNLINE_ID: '1',
      }),
    });

    // Reschedule to 31 Dec 2026 5:30 PM IST (12:00 UTC)
    const resResched = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_RESCHEDULED',
        payload: {
          uid: 'syn-resched-50',
          startTime: '2026-12-31T12:00:00.000Z',
          meetingUrl: 'https://zoom.us/j/999999',
          responses: { attendeePhoneNumber: { value: '+919876543210' } },
        },
      },
      secret
    );
    assert.equal(resResched.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(db.leads[0].appointment_start_at, '2026-12-31T12:00:00.000Z');
    assert.equal(db.leads[0].appointment_join_url, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
    const reschedWa = senders.waSent.find((w) => w.workflow === 'crestline_booking_confirmation_lead');
    assert.ok(reschedWa);
    assert.equal(reschedWa.variables.eventTime, '5:30 PM IST');
    assert.equal(reschedWa.variables.joinUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
    assert.equal(reschedWa.variables.venueOrMode, `In-person — ${DEFAULT_PHYSICAL_MEETING_VENUE}`);
    assert.equal(senders.tgSent.length, 2);
    assert.equal(senders.tgSent[0].formattedText, senders.tgSent[1].formattedText);
    assert.equal(senders.tgSent[0].formattedText.includes('zoom.us'), false);

    // Cancel booking -> cancels pending reminders
    const resCancel = await invokeSignedWebhook(
      handler,
      {
        triggerEvent: 'BOOKING_CANCELLED',
        payload: {
          uid: 'syn-resched-50',
          responses: { attendeePhoneNumber: { value: '+919876543210' } },
        },
      },
      secret
    );
    assert.equal(resCancel.status, 200);
    assert.equal(resCancel.json.cancelled, true);
    assert.equal(db.leads[0].booking_status, 'lead');
    assert.ok(db.jobs.every((j) => j.status === 'accepted' || j.status === 'cancelled'));
  });
});

describe('P2.4.1.4 Targeted Cal.id safety corrections', () => {
  it('Section A: reproduces Lead A -> Lead B initial phone-edit vulnerability and verifies fail-closed guard', async () => {
    const payload = {
      triggerEvent: 'BOOKING_CREATED',
      payload: {
        uid: 'syn-initial-edit-900',
        startTime: '2026-12-30T13:30:00.000Z',
        responses: { attendeePhoneNumber: { value: '+919800000002' } },
      },
    };
    const secret = 'p2414_init_secret';

    // 1. Enforced Option C1 default: phone-only initial booking is ALWAYS blocked
    //    (even without any opt-in env flag) -> zero misassociation to Lead B.
    {
      const db = createMockDb('2026-12-29T04:30:00.000Z');
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(10, 'Sponsor A', 'SPONA'),
        makeDownline(20, 'Sponsor B', 'SPONB')
      );
      db.leads.push(
        makeLead({ id: 1, name: 'Lead A', phone: '919800000001', assigned_downline_id: 10, sponsor_id: 'SPONA' }),
        makeLead({ id: 2, name: 'Lead B', phone: '919800000002', assigned_downline_id: 20, sponsor_id: 'SPONB' })
      );
      const senders = makeFakeSenders();
      const handler = createCalIdWebhookHandler({
        getWebhookSecret: () => secret,
        isProduction: () => false,
        queryFn: db.runner.query as never,
        withTransactionFn: db.withTransaction as never,
        notifyRunner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
        }),
      });
      const res = await invokeSignedWebhook(handler, payload, secret);
      assert.equal(res.status, 200);
      assert.equal(res.json.status, 'manual_reconciliation_required');
      assert.equal(res.json.reason, 'MISSING_BOOKING_REF');
      assert.equal(db.leads[0].cal_booking_uid, null);
      assert.equal(db.leads[1].cal_booking_uid, null);
      assert.equal(senders.waSent.length, 0);
      assert.equal(senders.tgSent.length, 0);
    }

    // 2. Fail-closed mode also blocks unverifiable initial phone-only bookings
    //    and allows established UID cancellation.
    {
      const db = createMockDb('2026-12-29T04:30:00.000Z');
      db.downlines.push(
        makeDownline(1, 'Rajiv Mehta', 'RAJIV'),
        makeDownline(10, 'Sponsor A', 'SPONA'),
        makeDownline(20, 'Sponsor B', 'SPONB')
      );
      db.leads.push(
        makeLead({ id: 1, name: 'Lead A', phone: '919800000001', assigned_downline_id: 10, sponsor_id: 'SPONA' }),
        makeLead({ id: 2, name: 'Lead B', phone: '919800000002', assigned_downline_id: 20, sponsor_id: 'SPONB' })
      );
      const senders = makeFakeSenders();
      const handler = createCalIdWebhookHandler({
        getWebhookSecret: () => secret,
        isProduction: () => false,
        queryFn: db.runner.query as never,
        withTransactionFn: db.withTransaction as never,
        notifyRunner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
          CAL_ID_REQUIRE_VERIFIED_CORRELATION: 'true',
        }),
      });
      const res = await invokeSignedWebhook(handler, payload, secret);
      assert.equal(res.status, 200);
      assert.equal(res.json.status, 'manual_reconciliation_required');
      assert.equal(res.json.reason, 'MISSING_BOOKING_REF');
      assert.equal(db.leads[0].cal_booking_uid, null);
      assert.equal(db.leads[1].cal_booking_uid, null);
      assert.equal(senders.waSent.length, 0);
      assert.equal(senders.tgSent.length, 0);

      // Established UID ownership still allows legitimate cancellation
      db.leads[0].cal_booking_uid = 'syn-owned-uid-1';
      db.leads[0].booking_status = 'booked';
      const cancelRes = await invokeSignedWebhook(
        handler,
        {
          triggerEvent: 'BOOKING_CANCELLED',
          payload: {
            uid: 'syn-owned-uid-1',
            responses: { attendeePhoneNumber: { value: '+919800000001' } },
          },
        },
        secret
      );
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json.cancelled, true);
      assert.equal(db.leads[0].booking_status, 'lead');
    }
  });

  it('Section B: preserves historical online Cal.id bookings in cron without converting them to Ackruti Star physical venue reminders', async () => {
    const db = createMockDb('2026-12-30T12:40:00.000Z');
    db.downlines.push(makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    db.leads.push(
      makeLead({
        id: 30,
        booking_status: 'booked',
        booked_at: '2026-12-28T04:00:00.000Z',
        appointment_start_at: '2026-12-30T13:30:00.000Z',
        appointment_join_url: 'https://meet.google.com/hist-online-room',
        reminder_1h_sent: false,
      })
    );
    const senders = makeFakeSenders();

    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      }),
    });

    const leadFinal = senders.waSent.find((m) => m.workflow === 'crestline_reminder_final_lead');
    const dlFinal = senders.tgSent.find((m) => m.workflow === 'crestline_reminder_final_dl');
    assert.ok(leadFinal);
    assert.equal(leadFinal.variables.joinUrl, 'https://meet.google.com/hist-online-room');
    assert.ok(dlFinal);
    assert.equal(dlFinal.formattedText.includes('Ackruti Star'), false);
    assert.equal(dlFinal.formattedText.includes('In-Person Meeting Reminder'), false);
    assert.equal(dlFinal.formattedText.includes('https://meet.google.com/hist-online-room'), true);
    assert.equal(db.leads[0].appointment_join_url, 'https://meet.google.com/hist-online-room');
  });

  it('Section C: blocks notifications when effective app_meta calIdUrl override is invalid and supports optional email in prefill URL', async () => {
    const builtNoEmail = buildCalIdBookingUrl(DEFAULT_CAL_ID_URL, {
      name: 'Rohit Joshi',
      email: '',
      phone: '+91 98765 43210',
      notes: 'Ref: RAJIV',
    });
    assert.ok(builtNoEmail.includes('phone=%2B919876543210'));
    assert.equal(builtNoEmail.includes('email='), false);

    const db = createMockDb('2026-12-29T04:30:00.000Z');
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'), makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    const lead = makeLead();
    db.leads.push(lead);
    const senders = makeFakeSenders();

    const out = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: 2,
        eventName: 'Business Opportunity Briefing',
        eventStartUtc: '2026-12-30T13:30:00.000Z',
        leadJoinUrl: DEFAULT_PHYSICAL_MEETING_MAPS_URL,
        calIdUrl: 'https://evil.example/hijacked',
        bookingRef: 'CAL-bad-override',
        bookingKeySuffix: 'cal:bad-override',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
        sendTelegramNotification: senders.sendTelegramNotification,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
        getNowMs: db.getNowMs,
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          PROPRIETOR_DOWNLINE_ID: '1',
        }),
      }
    );

    assert.equal(out.leadConfirmed, false);
    assert.equal(out.dlConfirmed, false);
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);
    assert.ok(
      db.jobs.every((j) => j.last_error_code === INVALID_PHYSICAL_MEETING_CONFIG_CODE)
    );
  });

  it('Section D: keeps embed phone/email in URL fragment and enforces no-referrer on Cal.id embed', () => {
    const embedComponent = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/CalIdBooking.tsx'),
      'utf8'
    );
    const embedHtml = fs.readFileSync(
      path.resolve(process.cwd(), 'public/cal-id-embed.html'),
      'utf8'
    );
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

    assert.match(embedComponent, /\/cal-id-embed\.html#\$\{qs\.toString\(\)\}/);
    assert.match(embedComponent, /referrerPolicy="no-referrer"/);
    assert.match(embedHtml, /<meta name="referrer" content="no-referrer" \/>/);
    assert.match(embedHtml, /window\.location\.hash/);
    assert.match(indexHtml, /<meta name="referrer" content="strict-origin-when-cross-origin" \/>/);
  });
});
