import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import type { DownlineRecord, QueryRunner } from '../db.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';
import {
  cancelWebinarRegistrationAndReminders,
  rescheduleWebinarRegistrationAndReminders,
  validateTransactionalJobEligibility,
} from '../notificationScheduler.ts';
import type { WhatsAppOutboundJobRow } from '../notificationJobs.ts';
import {
  createWebinarWebhookHandler,
  deriveWebinarWebhookDeliveryId,
  extractAuthenticatedWebhookEventTime,
  WEBINAR_WEBHOOK_PROVIDER,
} from '../webinar.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';
import { WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE } from '../whatsappConfig.ts';

function createMockRes() {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  const res = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      jsonBody = body;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
  };
}

function signRawBody(rawBody: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function signTimestampedBody(rawBody: Buffer, timestamp: string, secret: string): string {
  return `sha256=${crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex')}`;
}

interface MockWebhookEventRow {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: Record<string, unknown> | null;
  status: 'received' | 'processing' | 'processed' | 'ignored' | 'failed';
  error_details: string | null;
  attempts: number;
  received_at: string;
  processed_at: string | null;
}

interface MockLead {
  id: number;
  name: string;
  phone: string;
  email: string;
  assigned_downline_id: number | null;
  booking_status: 'lead' | 'booked' | 'attended' | 'closed';
  webinar_id: string | null;
  booking_cancelled_at: string | null;
  nudge_cancelled_at: string | null;
  attended_at: string | null;
  closed_at: string | null;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

interface MockReg {
  id: number;
  lead_id: number | null;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string | null;
  webinar_url: string;
  email: string;
  phone: string;
  full_name: string;
  status: 'confirmed' | 'pending_schedule' | 'cancelled';
  cancelled_at: string | null;
  attended: boolean;
  watch_duration_seconds: number;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  created_at: string;
}

function createWebhookSafetyMockDb(initialNowIso: string) {
  let nowMs = Date.parse(initialNowIso);
  let nextEventId = 1;
  let nextJobId = 1;

  const webhookEvents: MockWebhookEventRow[] = [];
  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const regs: MockReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const text = sql.trim();

      // Advisory lock no-ops
      if (/pg_advisory_xact_lock|SET LOCAL lock_timeout/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      // INSERT INTO webhook_events (atomic UNIQUE(provider, delivery_id))
      if (/INSERT INTO webhook_events/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: MockWebhookEventRow = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: String(params[2]),
          phone_key: null,
          ref_id: params[3] ? String(params[3]) : null,
          recovery_payload: JSON.parse(String(params[4] || '{}')),
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      // SELECT existing webhook_events by (provider, delivery_id)
      if (/FROM webhook_events\s+WHERE provider = \$1 AND delivery_id = \$2/i.test(text)) {
        const row = webhookEvents.find(
          (e) => e.provider === String(params[0]) && e.delivery_id === String(params[1])
        );
        return {
          rows: row ? ([{ ...row }] as unknown as T[]) : [],
          rowCount: row ? 1 : 0,
        };
      }

      // Re-claim retryable/stale webhook_events row
      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const id = Number(params[0]);
        const provider = String(params[2]);
        const maxAttempts = Number(params[3]);
        const row = webhookEvents.find((e) => e.id === id && e.provider === provider);
        if (!row || row.attempts >= maxAttempts) {
          return { rows: [], rowCount: 0 };
        }
        const payload = row.recovery_payload || {};
        const retryable = row.status === 'failed' && payload.retryable === true;
        const staleInFlight =
          row.status === 'processing' &&
          payload.inFlight === true &&
          nowMs - Date.parse(String(payload.claimedAtIso || row.received_at)) >= 120_000;
        if (!retryable && !staleInFlight) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'processing';
        row.attempts += 1;
        row.error_details = null;
        row.recovery_payload = {
          ...payload,
          inFlight: true,
          outcome: 'processing',
          claimedAtIso: String(params[1]),
        };
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      // Finalize webhook_events row
      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const id = Number(params[0]);
        const row = webhookEvents.find((e) => e.id === id && e.provider === String(params[5]));
        if (!row) return { rows: [], rowCount: 0 };
        row.status = params[1] as MockWebhookEventRow['status'];
        row.error_details = (params[2] as string | null) ?? null;
        row.recovery_payload = JSON.parse(String(params[3] || '{}'));
        if (params[4] === true) {
          row.processed_at = new Date(nowMs).toISOString();
        }
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      // Latest applied lifecycle event query
      if (/SELECT id, recovery_payload\s+FROM webhook_events/i.test(text)) {
        const provider = String(params[0]);
        const refId = String(params[1]);
        const excludeId = params[2] === null ? null : Number(params[2]);
        const hits = webhookEvents
          .filter(
            (e) =>
              e.provider === provider &&
              e.ref_id === refId &&
              e.status === 'processed' &&
              (excludeId === null || e.id !== excludeId)
          )
          .sort((a, b) => b.id - a.id)
          .slice(0, 20);
        return { rows: hits as unknown as T[], rowCount: hits.length };
      }

      // Cancel webhook registration query (SELECT joined with leads)
      if (/FROM webinar_registrations wr\s+LEFT JOIN leads l ON l\.id = wr\.lead_id\s+WHERE wr\.webinar_id = \$1/i.test(text)) {
        const webinarId = String(params[0]);
        const isReschedSelect = /wr\.webinar_title/i.test(text);
        const rows = regs
          .filter((r) => r.webinar_id === webinarId)
          .filter((r) =>
            isReschedSelect
              ? (r.status === 'confirmed' || r.status === 'pending_schedule') && !r.cancelled_at
              : true
          )
          .map((r) => {
            const lead = leads.find((l) => l.id === r.lead_id);
            if (isReschedSelect) {
              return {
                id: r.id,
                lead_id: r.lead_id,
                webinar_title: r.webinar_title,
                webinar_start_utc: r.webinar_start_utc,
                webinar_url: r.webinar_url,
                email: r.email,
                phone: r.phone,
                full_name: r.full_name,
                status: r.status,
                attended: r.attended,
                created_at: r.created_at,
                assigned_downline_id: lead?.assigned_downline_id ?? null,
                lead_booking_status: lead?.booking_status ?? null,
                lead_attended_at: lead?.attended_at ?? null,
                lead_closed_at: lead?.closed_at ?? null,
                whatsapp_opt_in: lead?.whatsapp_opt_in ?? null,
                whatsapp_opt_out: lead?.whatsapp_opt_out ?? false,
                whatsapp_suppressed: lead?.whatsapp_suppressed ?? false,
              };
            }
            return {
              id: r.id,
              lead_id: r.lead_id,
              webinar_id: r.webinar_id,
              webinar_start_utc: r.webinar_start_utc,
              status: r.status,
              cancelled_at: r.cancelled_at,
              attended: r.attended,
              created_at: r.created_at,
              lead_booking_status: lead?.booking_status ?? null,
              lead_webinar_id: lead?.webinar_id ?? null,
              lead_attended_at: lead?.attended_at ?? null,
              lead_closed_at: lead?.closed_at ?? null,
            };
          });
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }

      // Phone lookup for attendance
      if (/SELECT wr\.phone AS reg_phone, l\.phone AS lead_phone/i.test(text)) {
        const webinarId = String(params[0]);
        const emails = (params[1] as string[]) || [];
        const rows = regs
          .filter((r) => r.webinar_id === webinarId && emails.includes(r.email.toLowerCase()))
          .map((r) => ({
            reg_phone: r.phone,
            lead_phone: leads.find((l) => l.id === r.lead_id)?.phone ?? null,
          }));
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }

      // Guarded cancellation UPDATE webinar_registrations
      if (/UPDATE webinar_registrations\s+SET status = 'cancelled'/i.test(text)) {
        const regId = Number(params[0]);
        const expectedWebinarId = params[1] ? String(params[1]) : null;
        const expectedLeadId = params[2] === null || params[2] === undefined ? null : Number(params[2]);
        const reg = regs.find((r) => r.id === regId);
        if (!reg) return { rows: [], rowCount: 0 };
        if (expectedWebinarId && reg.webinar_id !== expectedWebinarId) {
          return { rows: [], rowCount: 0 };
        }
        if (expectedLeadId !== null && reg.lead_id !== expectedLeadId) {
          return { rows: [], rowCount: 0 };
        }
        if (reg.attended || reg.cancelled_at || (reg.status !== 'confirmed' && reg.status !== 'pending_schedule')) {
          return { rows: [], rowCount: 0 };
        }
        const lead = leads.find((l) => l.id === reg.lead_id);
        if (
          lead &&
          (lead.booking_status === 'attended' ||
            lead.booking_status === 'closed' ||
            lead.attended_at ||
            lead.closed_at)
        ) {
          return { rows: [], rowCount: 0 };
        }
        reg.status = 'cancelled';
        reg.cancelled_at = new Date(nowMs).toISOString();
        return {
          rows: [{ id: reg.id, lead_id: reg.lead_id, webinar_id: reg.webinar_id }] as unknown as T[],
          rowCount: 1,
        };
      }

      // Guarded cancellation UPDATE leads
      if (/UPDATE leads\s+SET booking_status = CASE\s+WHEN webinar_id = \$2/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        const webinarId = String(params[1]);
        if (lead) {
          if (
            lead.webinar_id === webinarId &&
            lead.booking_status === 'booked' &&
            !lead.attended_at &&
            !lead.closed_at
          ) {
            lead.booking_status = 'lead';
            lead.booking_cancelled_at = new Date(nowMs).toISOString();
          }
          lead.nudge_cancelled_at = lead.nudge_cancelled_at || new Date(nowMs).toISOString();
        }
        return { rows: [], rowCount: lead ? 1 : 0 };
      }

      // Attendance UPDATE webinar_registrations
      if (/UPDATE webinar_registrations\s+SET attended = TRUE/i.test(text)) {
        const watchSeconds = Number(params[0]);
        const webinarId = String(params[1]);
        const email = String(params[2]).toLowerCase();
        const matches = regs.filter(
          (r) => r.webinar_id === webinarId && r.email.toLowerCase() === email
        );
        for (const r of matches) {
          r.attended = true;
          r.watch_duration_seconds = Math.max(r.watch_duration_seconds, watchSeconds);
        }
        return {
          rows: matches.map((r) => ({ id: r.id, lead_id: r.lead_id, webinar_id: r.webinar_id })) as unknown as T[],
          rowCount: matches.length,
        };
      }

      // Attendance SELECT lead FOR UPDATE
      if (/SELECT id, booking_status, webinar_id, closed_at, attended_at\s+FROM leads\s+WHERE id = \$1\s+FOR UPDATE/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead
            ? ([
                {
                  id: lead.id,
                  booking_status: lead.booking_status,
                  webinar_id: lead.webinar_id,
                  closed_at: lead.closed_at,
                  attended_at: lead.attended_at,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      // Attendance guarded UPDATE leads l
      if (/UPDATE leads l\s+SET booking_status = CASE/i.test(text)) {
        const attendanceIso = params[0] === null ? null : String(params[0]);
        const lead = leads.find((l) => l.id === Number(params[1]));
        const regId = Number(params[2]);
        const webinarId = String(params[3]);
        if (
          lead &&
          lead.booking_status !== 'closed' &&
          !lead.closed_at &&
          !lead.booking_cancelled_at
        ) {
          const ownReg = regs.find(
            (r) =>
              r.id === regId &&
              r.webinar_id === webinarId &&
              r.lead_id === lead.id &&
              r.status !== 'cancelled' &&
              !r.cancelled_at
          );
          if (ownReg && lead.webinar_id === webinarId) {
            if (lead.booking_status === 'lead' || lead.booking_status === 'booked') {
              lead.booking_status = 'attended';
            }
            if (attendanceIso && !lead.attended_at) {
              lead.attended_at = attendanceIso;
            }
            return { rows: [{ id: lead.id }] as unknown as T[], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE leads\s+SET last_meaningful_interaction_at/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      // Select lead assigned_downline_id
      if (/SELECT assigned_downline_id FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead ? ([{ assigned_downline_id: lead.assigned_downline_id }] as unknown as T[]) : [],
          rowCount: lead ? 1 : 0,
        };
      }

      // Select lead booking_status/attended_at/closed_at guard
      if (/SELECT booking_status, attended_at, closed_at\s+FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead
            ? ([
                {
                  booking_status: lead.booking_status,
                  attended_at: lead.attended_at,
                  closed_at: lead.closed_at,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      // Select locked webinar registration for reschedule
      if (/FROM webinar_registrations WHERE id = \$1 LIMIT 1/i.test(text) && /COALESCE\(attended, FALSE\)/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      // Select webinar_start_utc for expired confirmation check
      if (/SELECT webinar_start_utc FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        return {
          rows: reg ? ([{ webinar_start_utc: reg.webinar_start_utc }] as unknown as T[]) : [],
          rowCount: reg ? 1 : 0,
        };
      }

      // Select status/cancelled_at for transactional confirmation check
      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = regs.find((r) => r.id === Number(params[0]));
        return {
          rows: reg ? ([{ status: reg.status, cancelled_at: reg.cancelled_at }] as unknown as T[]) : [],
          rowCount: reg ? 1 : 0,
        };
      }

      // UPDATE webinar_registrations reschedule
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

      // Load active downline
      if (/SELECT \* FROM downlines WHERE id = \$1/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([{ ...dl }] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }

      // Count confirmed webinar participants for DL
      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count/i.test(text)) {
        const webinarId = String(params[0]);
        const downlineId = Number(params[1]);
        const startIso = params[2] ? String(params[2]) : null;
        const count = regs.filter((r) => {
          const lead = leads.find((l) => l.id === r.lead_id);
          return (
            r.webinar_id === webinarId &&
            r.status === 'confirmed' &&
            !r.cancelled_at &&
            (!startIso || r.webinar_start_utc === startIso) &&
            lead?.assigned_downline_id === downlineId &&
            !lead?.booking_cancelled_at
          );
        }).length;
        return { rows: [{ count }] as unknown as T[], rowCount: 1 };
      }

      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS remaining_at_start/i.test(text)) {
        return { rows: [{ remaining_at_start: 0 }] as unknown as T[], rowCount: 1 };
      }

      // Cancel outbound jobs
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text) && /WHERE webinar_registration_id = \$1/i.test(text)) {
        const regId = Number(params[0]);
        const reason = String(params[1]);
        const workflows = (params[2] as string[]) || [];
        let count = 0;
        for (const j of jobs) {
          if (
            j.webinar_registration_id === regId &&
            workflows.includes(j.workflow) &&
            j.workflow !== 'crestline_reminder_final_dl' &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(j.status)
          ) {
            j.status = 'cancelled';
            j.cancel_reason = reason;
            count += 1;
          }
        }
        return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })) as unknown as T[], rowCount: count };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text) && /WHERE downline_id = \$1/i.test(text)) {
        const dlId = Number(params[0]);
        const pattern = String(params[1]);
        let count = 0;
        for (const j of jobs) {
          const match = pattern.endsWith('%')
            ? j.job_key.startsWith(pattern.slice(0, -1))
            : j.job_key === pattern;
          if (
            j.downline_id === dlId &&
            j.workflow === 'crestline_reminder_final_dl' &&
            match &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(j.status)
          ) {
            j.status = 'cancelled';
            count += 1;
          }
        }
        return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })) as unknown as T[], rowCount: count };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text) && /WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job && ['pending', 'failed_retryable', 'processing'].includes(job.status)) {
          job.status = 'cancelled';
          job.cancel_reason = String(params[2]);
          return { rows: [{ id: job.id }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead && !lead.nudge_cancelled_at) lead.nudge_cancelled_at = new Date(nowMs).toISOString();
        return { rows: [], rowCount: lead ? 1 : 0 };
      }

      // INSERT INTO whatsapp_outbound_jobs (pending or blocked)
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const isBlocked = /'blocked_provider_unavailable'/i.test(text);
        const job: WhatsAppOutboundJobRow = isBlocked
          ? {
              id: nextJobId++,
              job_key: jobKey,
              channel: params[13] as 'whatsapp' | 'telegram',
              recipient_role: params[14] as 'lead' | 'downline' | 'inbound_contact',
              workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
              lead_id: params[2] as number | null,
              webinar_registration_id: params[3] as number | null,
              downline_id: params[4] as number | null,
              phone_key: String(params[15] || ''),
              destination_phone: String(params[16] || ''),
              destination_ref: params[5] as string | null,
              recipient_name: String(params[6] || ''),
              payload: JSON.parse(String(params[7] || '{}')),
              status: 'blocked_provider_unavailable',
              provider: String(params[17] || 'wanotifier'),
              provider_message_id: null,
              attempts: 0,
              max_attempts: Number(params[8] || 5),
              scheduled_for: String(params[9]),
              expires_at: params[10] as string | null,
              next_attempt_at: String(params[9]),
              locked_at: null,
              last_http_status: null,
              last_error_code: String(params[11] || ''),
              last_error_message: String(params[12] || ''),
              accepted_at: null,
              reconciled_at: null,
              created_at: new Date(nowMs).toISOString(),
              updated_at: new Date(nowMs).toISOString(),
            }
          : {
              id: nextJobId++,
              job_key: jobKey,
              channel: params[1] as 'whatsapp' | 'telegram',
              recipient_role: params[2] as 'lead' | 'downline' | 'inbound_contact',
              workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
              lead_id: params[4] as number | null,
              webinar_registration_id: params[5] as number | null,
              downline_id: params[6] as number | null,
              phone_key: String(params[7] || ''),
              destination_phone: String(params[8] || ''),
              destination_ref: params[9] as string | null,
              recipient_name: String(params[10] || ''),
              payload: JSON.parse(String(params[11] || '{}')),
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

      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      if (/FROM leads l\s+WHERE l\.id = \$1/i.test(text)) {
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
        return {
          rows: lead
            ? ([{ booking_status: lead.booking_status, booking_cancelled_at: lead.booking_cancelled_at }] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]) && j.status === 'pending');
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'processing';
        job.attempts += 1;
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1]);
          job.provider_message_id = params[2] as string | null;
          job.accepted_at = String(params[4]);
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    webhookEvents,
    leads,
    downlines,
    regs,
    jobs,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    withTransactionFn: async <T>(fn: (client: PoolClient) => Promise<T>) =>
      fn(runner as unknown as PoolClient),
  };
}

function makeLead(overrides: Partial<MockLead> & { id: number }): MockLead {
  return {
    name: 'Test Prospect',
    phone: '9876543210',
    email: 'prospect@example.com',
    assigned_downline_id: 1,
    booking_status: 'booked',
    webinar_id: 'occ-future-1',
    booking_cancelled_at: null,
    nudge_cancelled_at: null,
    attended_at: null,
    closed_at: null,
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

function makeReg(overrides: Partial<MockReg> & { id: number; webinar_id: string }): MockReg {
  return {
    lead_id: 1,
    webinar_title: 'Forever Live Briefing',
    webinar_start_utc: '2027-01-05T13:30:00.000Z',
    webinar_url: `https://webinar.gg/room/${overrides.webinar_id}`,
    email: 'prospect@example.com',
    phone: '9876543210',
    full_name: 'Test Prospect',
    status: 'confirmed',
    cancelled_at: null,
    attended: false,
    watch_duration_seconds: 0,
    reminder_24h_sent: false,
    reminder_1h_sent: false,
    created_at: '2026-12-20T06:00:00.000Z',
    ...overrides,
  };
}

function makeDownline(id = 1): DownlineRecord {
  return {
    id,
    slot_number: id,
    sponsor_code: `DL${id}`,
    member_id: `10000000000${id}`,
    member_name: `Leader ${id}`,
    whatsapp_phone: '919800000001',
    city: 'Mumbai',
    is_active: true,
    leads_assigned_count: 0,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function makeFakeWaSender() {
  const sent: Array<{ workflow: LeadWhatsAppWorkflowId; variables: Record<string, unknown> }> = [];
  const sendWhatsAppNotification = async (req: {
    workflow: LeadWhatsAppWorkflowId;
    variables: Record<string, unknown>;
  }): Promise<WhatsAppSendResult> => {
    sent.push({ workflow: req.workflow, variables: req.variables });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      provider: 'wanotifier',
      workflow: req.workflow,
      recipientPhone: '919876543210',
      state: 'accepted',
      httpStatus: 200,
      providerMessageId: `wa-${sent.length}`,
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

describe('P2.4.4.4 — Webinar.gg Webhook Safety & Backlog Isolation', () => {
  const SECRET = 'wgg_p2444_test_secret_123456';
  const NOW_ISO = '2026-12-31T08:00:00.000Z';

  it('A: historical reschedule (past webinar start or before cutoff) cannot cancel reminders or send outdated confirmations', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.downlines.push(makeDownline(1));
    db.leads.push(makeLead({ id: 1, webinar_id: 'occ-hist-1' }));
    db.regs.push(makeReg({ id: 10, lead_id: 1, webinar_id: 'occ-hist-1' }));

    let rescheduleCalls = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_MIN_EVENT_AT: '2026-12-31T07:00:00.000Z' }),
      rescheduleWebinar: async () => {
        rescheduleCalls += 1;
        return { skipped: false, cancelledJobs: 0, scheduledJobs: 0, leadConfirmed: true, dlConfirmed: false };
      },
    });

    // 1. Past webinar start time (even with a fresh header timestamp)
    const pastBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.rescheduled',
        webinarId: 'occ-hist-1',
        occurredAt: '2026-12-31T07:30:00.000Z',
        dateTime: '2026-12-15T13:30:00.000Z',
      })
    );
    const r1 = createMockRes();
    await handler(
      {
        body: pastBody,
        headers: {
          'x-webinar-signature': signTimestampedBody(pastBody, '1798704000', SECRET),
          'x-webinar-timestamp': '1798704000',
        },
      } as unknown as Request,
      r1.res
    );
    assert.equal(r1.getStatus(), 200);
    assert.equal(r1.getBody().isolated, true);
    assert.equal(r1.getBody().reasonCode, 'HISTORICAL_WEBINAR_START_PAST');
    assert.equal(rescheduleCalls, 0);

    // 2. Event occurred BEFORE restoration cutoff (even if target start is in future)
    const preCutoffBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.rescheduled',
        webinarId: 'occ-hist-1',
        occurredAt: '2026-12-10T10:00:00.000Z',
        dateTime: '2027-01-08T13:30:00.000Z',
      })
    );
    const r2 = createMockRes();
    await handler(
      {
        body: preCutoffBody,
        headers: {
          'x-webinar-signature': signRawBody(preCutoffBody, SECRET),
          'x-webinar-timestamp': String(Math.floor(Date.parse(NOW_ISO) / 1000)),
        },
      } as unknown as Request,
      r2.res
    );
    assert.equal(r2.getStatus(), 200);
    assert.equal(r2.getBody().isolated, true);
    assert.equal(r2.getBody().reasonCode, 'HISTORICAL_EVENT_BEFORE_CUTOFF');
    assert.equal(rescheduleCalls, 0);
    assert.equal(db.regs[0].webinar_start_utc, '2027-01-05T13:30:00.000Z');

    // 3. Direct scheduler guard: past reschedule never cancels existing reminders
    const existingReminder: WhatsAppOutboundJobRow = {
      id: 99,
      job_key: 'crestline_reminder_final_lead:webinar:10:occ-hist-1:1',
      channel: 'whatsapp',
      recipient_role: 'lead',
      workflow: 'crestline_reminder_final_lead',
      lead_id: 1,
      webinar_registration_id: 10,
      downline_id: null,
      phone_key: '9876543210',
      destination_phone: '9876543210',
      recipient_name: 'Test Prospect',
      payload: { variables: {} },
      status: 'pending',
      provider: null,
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: NOW_ISO,
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    db.jobs.push(existingReminder);

    const directOut = await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: 10,
        lead: db.leads[0],
        downlineId: 1,
        webinarId: 'occ-hist-1',
        webinarTitle: 'Forever Live Briefing',
        newStartUtc: '2026-12-10T13:30:00.000Z',
        newLeadJoinUrl: 'https://webinar.gg/room/occ-hist-1',
      },
      { runner: db.runner, getNowMs: db.getNowMs }
    );
    assert.equal(directOut.skipped, true);
    assert.equal(directOut.skipReason, 'HISTORICAL_WEBINAR_START_PAST');
    assert.equal(db.jobs[0].status, 'pending');
  });

  it('B: historical, out-of-order, and undated updates cannot overwrite a newer booking', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.downlines.push(makeDownline(1));
    db.leads.push(makeLead({ id: 2, webinar_id: 'occ-upd-1' }));
    db.regs.push(
      makeReg({
        id: 20,
        lead_id: 2,
        webinar_id: 'occ-upd-1',
        webinar_start_utc: '2027-01-10T13:30:00.000Z',
        created_at: '2026-12-25T08:00:00.000Z',
      })
    );
    // Seed a previously applied event newer than the stale update
    db.webhookEvents.push({
      id: 900,
      provider: WEBINAR_WEBHOOK_PROVIDER,
      delivery_id: 'wgg:prior-newer',
      event_type: 'webinar.rescheduled',
      phone_key: null,
      ref_id: 'occ-upd-1',
      recovery_payload: {
        kind: 'webinar_gg_webhook',
        webinarId: 'occ-upd-1',
        outcome: 'processed',
        payloadEventAt: '2026-12-29T12:00:00.000Z',
      },
      status: 'processed',
      error_details: null,
      attempts: 1,
      received_at: '2026-12-29T12:00:05.000Z',
      processed_at: '2026-12-29T12:00:05.000Z',
    });

    let rescheduleCalls = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({}),
      rescheduleWebinar: async () => {
        rescheduleCalls += 1;
        return { skipped: false, cancelledJobs: 0, scheduledJobs: 0, leadConfirmed: true, dlConfirmed: false };
      },
    });

    // 1. Out-of-order update older than previously applied event
    const outOfOrderBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.updated',
        webinarId: 'occ-upd-1',
        updatedAt: '2026-12-27T10:00:00.000Z',
        dateTime: '2027-01-03T13:30:00.000Z',
      })
    );
    const r1 = createMockRes();
    await handler(
      { body: outOfOrderBody, headers: { 'x-webinar-signature': signRawBody(outOfOrderBody, SECRET) } } as unknown as Request,
      r1.res
    );
    assert.equal(r1.getBody().isolated, true);
    assert.equal(r1.getBody().reasonCode, 'STALE_EVENT_OUT_OF_ORDER');

    // 2. Undated webinar.updated against existing confirmed future booking
    const undatedBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.updated',
        webinarId: 'occ-upd-1',
        dateTime: '2027-01-04T13:30:00.000Z',
      })
    );
    const r2 = createMockRes();
    await handler(
      { body: undatedBody, headers: { 'x-webinar-signature': signRawBody(undatedBody, SECRET) } } as unknown as Request,
      r2.res
    );
    assert.equal(r2.getBody().isolated, true);
    assert.equal(r2.getBody().reasonCode, 'AMBIGUOUS_UPDATE_WITHOUT_CHRONOLOGY');

    // 3. Stale update before registration created_at (fresh webinar with no prior events)
    db.leads.push(makeLead({ id: 3, webinar_id: 'occ-upd-2' }));
    db.regs.push(
      makeReg({
        id: 21,
        lead_id: 3,
        webinar_id: 'occ-upd-2',
        webinar_start_utc: '2027-01-12T13:30:00.000Z',
        created_at: '2026-12-28T08:00:00.000Z',
      })
    );
    const preRegBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.updated',
        webinarId: 'occ-upd-2',
        updatedAt: '2026-12-20T08:00:00.000Z',
        dateTime: '2027-01-09T13:30:00.000Z',
      })
    );
    const r3 = createMockRes();
    await handler(
      { body: preRegBody, headers: { 'x-webinar-signature': signRawBody(preRegBody, SECRET) } } as unknown as Request,
      r3.res
    );
    assert.equal(r3.getBody().isolated, true);
    assert.equal(r3.getBody().reasonCode, 'STALE_EVENT_BEFORE_REGISTRATION');

    assert.equal(rescheduleCalls, 0);
    assert.equal(db.regs[0].webinar_start_utc, '2027-01-10T13:30:00.000Z');
    assert.equal(db.regs[1].webinar_start_utc, '2027-01-12T13:30:00.000Z');
  });

  it('C: historical cancellation cannot downgrade attended or closed leads or mismatch ownership', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.leads.push(
      makeLead({ id: 10, booking_status: 'attended', attended_at: '2026-12-20T15:00:00.000Z', webinar_id: 'occ-canc-prot' }),
      makeLead({ id: 11, booking_status: 'closed', closed_at: '2026-12-22T15:00:00.000Z', webinar_id: 'occ-canc-prot' }),
      makeLead({ id: 12, booking_status: 'booked', webinar_id: 'occ-other-newer' })
    );
    db.regs.push(
      makeReg({ id: 100, lead_id: 10, webinar_id: 'occ-canc-prot', attended: true }),
      makeReg({ id: 101, lead_id: 11, webinar_id: 'occ-canc-prot', attended: false }),
      makeReg({ id: 102, lead_id: 12, webinar_id: 'occ-canc-prot', attended: false })
    );

    // Direct helper safety for attended and closed leads
    const directAttended = await cancelWebinarRegistrationAndReminders(
      { registrationId: 100, expectedWebinarId: 'occ-canc-prot', expectedLeadId: 10 },
      db.runner
    );
    assert.equal(directAttended.skipped, true);
    assert.equal(db.leads[0].booking_status, 'attended');
    assert.equal(db.regs[0].status, 'confirmed');

    const directClosed = await cancelWebinarRegistrationAndReminders(
      { registrationId: 101, expectedWebinarId: 'occ-canc-prot', expectedLeadId: 11 },
      db.runner
    );
    assert.equal(directClosed.skipped, true);
    assert.equal(db.leads[1].booking_status, 'closed');
    assert.equal(db.regs[1].status, 'confirmed');

    // Ownership mismatch rejected cleanly
    const wrongWebinar = await cancelWebinarRegistrationAndReminders(
      { registrationId: 102, expectedWebinarId: 'occ-wrong', expectedLeadId: 12 },
      db.runner
    );
    assert.equal(wrongWebinar.skipped, true);
    assert.equal(db.regs[2].status, 'confirmed');

    // Handler protects attended & closed while cancelling only old reg without downgrading newer booking
    const body = Buffer.from(
      JSON.stringify({
        event: 'webinar.cancelled',
        webinarId: 'occ-canc-prot',
        cancelledAt: '2026-12-31T07:50:00.000Z',
      })
    );
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({}),
      cancelWebinar: (input) => cancelWebinarRegistrationAndReminders(input, db.runner),
    });
    const res = createMockRes();
    await handler(
      { body, headers: { 'x-webinar-signature': signRawBody(body, SECRET) } } as unknown as Request,
      res.res
    );
    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().protectedAttendedOrClosed, 2);
    assert.equal(res.getBody().cancelledRegistrations, 1);
    assert.equal(db.leads[0].booking_status, 'attended');
    assert.equal(db.leads[1].booking_status, 'closed');
    assert.equal(db.leads[2].booking_status, 'booked'); // newer webinar booking untouched!
    assert.equal(db.regs[2].status, 'cancelled');
  });

  it('D: duplicate and concurrent deliveries produce at most one side effect (ignoring unsigned headers)', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.leads.push(makeLead({ id: 20, webinar_id: 'occ-dup-1' }));
    db.regs.push(makeReg({ id: 200, lead_id: 20, webinar_id: 'occ-dup-1' }));

    let cancelCalls = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({}),
      cancelWebinar: async (input) => {
        cancelCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return cancelWebinarRegistrationAndReminders(input, db.runner);
      },
    });

    const payloadJson = JSON.stringify({
      event: 'webinar.cancelled',
      webinarId: 'occ-dup-1',
      cancelledAt: '2026-12-31T07:55:00.000Z',
    });
    const raw = Buffer.from(payloadJson);

    // Same authenticated payload sent concurrently with DIFFERENT unsigned event IDs and regenerated timestamps
    const rA = createMockRes();
    const rB = createMockRes();
    await Promise.all([
      handler(
        {
          body: raw,
          headers: {
            'x-webinar-signature': signTimestampedBody(raw, '1798703900', SECRET),
            'x-webinar-timestamp': '1798703900',
            'x-webinar-event-id': 'unsigned-header-1',
          },
        } as unknown as Request,
        rA.res
      ),
      handler(
        {
          body: raw,
          headers: {
            'x-webinar-signature': signTimestampedBody(raw, '1798704000', SECRET),
            'x-webinar-timestamp': '1798704000',
            'x-webinar-event-id': 'unsigned-header-2',
          },
        } as unknown as Request,
        rB.res
      ),
    ]);

    assert.equal(cancelCalls, 1);
    const dedupCount = [rA.getBody(), rB.getBody()].filter((b) => b.deduplicated === true).length;
    assert.equal(dedupCount, 1);

    // Verify helper never uses unsigned headers for delivery identity
    const id1 = deriveWebinarWebhookDeliveryId({
      payload: JSON.parse(payloadJson),
      eventType: 'webinar.cancelled',
      webinarId: 'occ-dup-1',
    });
    const id2 = deriveWebinarWebhookDeliveryId({
      payload: JSON.parse(payloadJson),
      eventType: 'webinar.cancelled',
      webinarId: 'occ-dup-1',
    });
    assert.equal(id1.deliveryId, id2.deliveryId);
    assert.equal(id1.source, 'payload_semantic_hash');
  });

  it('E: ambiguous historical events are isolated with auditable reason and zero PII; invalid cutoff fails closed', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.leads.push(makeLead({ id: 30, webinar_id: 'occ-amb-1', email: 'secret-pii@example.com', phone: '9911223344' }));
    db.regs.push(makeReg({ id: 300, lead_id: 30, webinar_id: 'occ-amb-1', email: 'secret-pii@example.com', phone: '9911223344' }));

    // Fresh x-webinar-timestamp header does NOT substitute for missing authenticated event timestamp
    const parsedTime = extractAuthenticatedWebhookEventTime(
      { event: 'webinar.cancelled', webinarId: 'occ-amb-1', dateTime: '2027-01-05T13:30:00.000Z' },
      'webinar.cancelled',
      db.getNowMs()
    );
    assert.equal(parsedTime.eventAtIso, null);
    assert.equal(parsedTime.source, 'none');

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_MIN_EVENT_AT: '2026-12-31T07:00:00.000Z' }),
    });
    const body = Buffer.from(
      JSON.stringify({
        event: 'webinar.cancelled',
        webinarId: 'occ-amb-1',
        dateTime: '2027-01-05T13:30:00.000Z',
      })
    );
    const res = createMockRes();
    await handler(
      {
        body,
        headers: {
          'x-webinar-signature': signTimestampedBody(body, '1798704000', SECRET),
          'x-webinar-timestamp': '1798704000',
        },
      } as unknown as Request,
      res.res
    );
    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().isolated, true);
    assert.equal(res.getBody().reasonCode, 'AMBIGUOUS_MISSING_EVENT_TIMESTAMP');
    assert.equal(db.regs[0].status, 'confirmed');
    assert.equal(db.webhookEvents.length, 1);
    const audit = db.webhookEvents[0];
    assert.equal(audit.status, 'ignored');
    assert.equal(audit.recovery_payload?.isolated, true);
    assert.equal(audit.recovery_payload?.reconciliationRequired, true);
    assert.ok(!JSON.stringify(audit).includes('secret-pii@example.com'));
    assert.ok(!JSON.stringify(audit).includes('9911223344'));

    // Hold mode quarantines lifecycle events safely
    const holdHandler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
    });
    const holdBody = Buffer.from(
      JSON.stringify({
        event: 'webinar.rescheduled',
        webinarId: 'occ-amb-1',
        occurredAt: '2026-12-31T07:59:00.000Z',
        dateTime: '2027-01-06T13:30:00.000Z',
      })
    );
    const holdRes = createMockRes();
    await holdHandler(
      { body: holdBody, headers: { 'x-webinar-signature': signRawBody(holdBody, SECRET) } } as unknown as Request,
      holdRes.res
    );
    assert.equal(holdRes.getBody().isolated, true);
    assert.equal(holdRes.getBody().reasonCode, 'BACKLOG_HOLD_MODE_ACTIVE');

    // Invalid cutoff fails closed with 503
    const badCfgHandler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_MIN_EVENT_AT: 'not-a-valid-date' }),
    });
    const badCfgRes = createMockRes();
    await badCfgHandler(
      { body: holdBody, headers: { 'x-webinar-signature': signRawBody(holdBody, SECRET) } } as unknown as Request,
      badCfgRes.res
    );
    assert.equal(badCfgRes.getStatus(), 503);
    assert.equal(badCfgRes.getBody().code, 'INVALID_RESTORE_CUTOFF_CONFIG');
  });

  it('F: valid future reschedule continues to work and sets expiry on confirmation jobs', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    const wa = makeFakeWaSender();
    db.downlines.push(makeDownline(1));
    db.leads.push(makeLead({ id: 40, webinar_id: 'occ-fut-1' }));
    db.regs.push(
      makeReg({
        id: 400,
        lead_id: 40,
        webinar_id: 'occ-fut-1',
        webinar_start_utc: '2027-01-03T13:30:00.000Z',
        created_at: '2026-12-28T08:00:00.000Z',
      })
    );

    const newStart = '2027-01-07T13:30:00.000Z';
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({
        WEBINAR_GG_WEBHOOK_MIN_EVENT_AT: '2026-12-31T07:00:00.000Z',
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      }),
      rescheduleWebinar: (input) =>
        rescheduleWebinarRegistrationAndReminders(input, {
          runner: db.runner,
          sendWhatsAppNotification: wa.sendWhatsAppNotification as never,
          checkDownlineTelegramEligible: async () => ({
            allowed: false,
            reasonCode: 'TELEGRAM_NOT_ACTIVATED',
            reasonMessage: 'DL not activated',
          }),
          getNowMs: db.getNowMs,
          getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        }),
    });

    const body = Buffer.from(
      JSON.stringify({
        event: 'webinar.rescheduled',
        webinarId: 'occ-fut-1',
        occurredAt: '2026-12-31T07:45:00.000Z',
        dateTime: newStart,
      })
    );
    const res = createMockRes();
    await handler(
      { body, headers: { 'x-webinar-signature': signRawBody(body, SECRET) } } as unknown as Request,
      res.res
    );
    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().reconciledRegistrations, 1);
    assert.equal(db.regs[0].webinar_start_utc, newStart);
    assert.equal(wa.sent.length, 1);
    assert.equal(wa.sent[0].workflow, 'crestline_booking_confirmation_lead');

    // Confirm webinar confirmation jobs now carry expires_at = newStart
    const confirmJob = db.jobs.find((j) => j.workflow === 'crestline_booking_confirmation_lead');
    assert.ok(confirmJob);
    assert.equal(confirmJob!.expires_at, newStart);
    const dlConfirmJob = db.jobs.find((j) => j.workflow === 'crestline_booking_confirmation_dl');
    assert.ok(dlConfirmJob);
    assert.equal(dlConfirmJob!.expires_at, newStart);
  });

  it('G: valid current cancellation cancels registration and reminders and treats duplicates harmlessly', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.leads.push(makeLead({ id: 50, booking_status: 'booked', webinar_id: 'occ-curr-c1' }));
    db.regs.push(
      makeReg({
        id: 500,
        lead_id: 50,
        webinar_id: 'occ-curr-c1',
        webinar_start_utc: '2027-01-05T13:30:00.000Z',
      })
    );
    db.jobs.push({
      id: 501,
      job_key: 'crestline_reminder_final_lead:webinar:500:occ-curr-c1:1',
      channel: 'whatsapp',
      recipient_role: 'lead',
      workflow: 'crestline_reminder_final_lead',
      lead_id: 50,
      webinar_registration_id: 500,
      downline_id: null,
      phone_key: '9876543210',
      destination_phone: '9876543210',
      recipient_name: 'Test Prospect',
      payload: { variables: {} },
      status: 'pending',
      provider: null,
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: NOW_ISO,
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    });

    const first = await cancelWebinarRegistrationAndReminders(
      { registrationId: 500, expectedWebinarId: 'occ-curr-c1', expectedLeadId: 50, reason: 'webinar.cancelled' },
      db.runner
    );
    assert.equal(first.skipped, false);
    assert.equal(first.cancelledJobs, 1);
    assert.equal(db.regs[0].status, 'cancelled');
    assert.equal(db.leads[0].booking_status, 'lead');
    assert.equal(db.jobs[0].status, 'cancelled');

    const second = await cancelWebinarRegistrationAndReminders(
      { registrationId: 500, expectedWebinarId: 'occ-curr-c1', expectedLeadId: 50, reason: 'webinar.cancelled' },
      db.runner
    );
    assert.equal(second.skipped, true);
    assert.equal(second.cancelledJobs, 0);
  });

  it('H: attendance processing continues even in hold mode and retries cleanly after transient 502', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    db.leads.push(makeLead({ id: 60, booking_status: 'booked', webinar_id: 'occ-att-1' }));
    db.regs.push(makeReg({ id: 600, lead_id: 60, webinar_id: 'occ-att-1', email: 'att@example.com' }));

    let fetchAttempt = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () => {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          return new Response('Upstream error', { status: 502 });
        }
        return new Response(
          JSON.stringify({ attendees: [{ email: 'att@example.com', watchDurationSeconds: 1800 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });

    const body = Buffer.from(
      JSON.stringify({ event: 'webinar.attendance.ready', webinarId: 'occ-att-1' })
    );
    const sig = signRawBody(body, SECRET);

    // First attempt hits transient 502 -> recorded failed & retryable
    const r1 = createMockRes();
    await handler({ body, headers: { 'x-webinar-signature': sig } } as unknown as Request, r1.res);
    assert.equal(r1.getStatus(), 502);
    assert.equal(db.webhookEvents[0].status, 'failed');
    assert.equal(db.webhookEvents[0].recovery_payload?.retryable, true);

    // Provider retry succeeds and promotes lead to attended
    const r2 = createMockRes();
    await handler({ body, headers: { 'x-webinar-signature': sig } } as unknown as Request, r2.res);
    assert.equal(r2.getStatus(), 200);
    assert.equal(r2.getBody().updatedRegistrations, 1);
    assert.equal(db.regs[0].attended, true);
    assert.equal(db.regs[0].watch_duration_seconds, 1800);
    assert.equal(db.leads[0].booking_status, 'attended');

    // Third duplicate delivery is deduplicated without calling Webinar.gg again
    const r3 = createMockRes();
    await handler({ body, headers: { 'x-webinar-signature': sig } } as unknown as Request, r3.res);
    assert.equal(r3.getStatus(), 200);
    assert.equal(r3.getBody().deduplicated, true);
    assert.equal(fetchAttempt, 2);
  });

  it('I: rejects invalid signatures and accepts old x-webinar-timestamp retry without 5-minute cutoff', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      getNowMs: db.getNowMs,
      getEnv: () => ({}),
      cancelWebinar: async () => ({ cancelledJobs: 0, skipped: false }),
    });

    const body = Buffer.from(
      JSON.stringify({
        event: 'webinar.cancelled',
        webinarId: 'occ-sig-1',
        cancelledAt: '2026-12-31T07:50:00.000Z',
      })
    );

    const badSig = createMockRes();
    await handler(
      { body, headers: { 'x-webinar-signature': signRawBody(body, 'wrong-secret') } } as unknown as Request,
      badSig.res
    );
    assert.equal(badSig.getStatus(), 401);
    assert.equal(db.webhookEvents.length, 0);

    // Legitimate retry signed with a 48-hour-old x-webinar-timestamp is NOT rejected by a 5-min cutoff
    const oldHeaderTs = String(Math.floor((Date.parse(NOW_ISO) - 48 * 3600 * 1000) / 1000));
    const oldRetry = createMockRes();
    await handler(
      {
        body,
        headers: {
          'x-webinar-signature': signTimestampedBody(body, oldHeaderTs, SECRET),
          'x-webinar-timestamp': oldHeaderTs,
        },
      } as unknown as Request,
      oldRetry.res
    );
    assert.equal(oldRetry.getStatus(), 200);
    assert.equal(oldRetry.getBody().ok, true);
  });

  it('J: kill switches, opt-out/suppression, and expired webinar confirmation checks remain enforced', async () => {
    const db = createWebhookSafetyMockDb(NOW_ISO);
    const wa = makeFakeWaSender();
    db.downlines.push(makeDownline(1));
    db.leads.push(
      makeLead({ id: 70, webinar_id: 'occ-ks-1', whatsapp_opt_in: true }),
      makeLead({ id: 71, webinar_id: 'occ-ks-1', whatsapp_opt_out: true })
    );
    db.regs.push(
      makeReg({ id: 700, lead_id: 70, webinar_id: 'occ-ks-1', webinar_start_utc: '2027-01-03T13:30:00.000Z' }),
      makeReg({ id: 701, lead_id: 71, webinar_id: 'occ-ks-1', webinar_start_utc: '2027-01-03T13:30:00.000Z' })
    );

    // 1. Kill switch disabled -> confirmation job recorded as blocked_provider_unavailable, zero WA sends
    await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: 700,
        lead: db.leads[0],
        downlineId: 1,
        webinarId: 'occ-ks-1',
        webinarTitle: 'Forever Live Briefing',
        newStartUtc: '2027-01-08T13:30:00.000Z',
        newLeadJoinUrl: 'https://webinar.gg/room/occ-ks-1',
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
        getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
      }
    );
    assert.equal(wa.sent.length, 0);
    const blockedConfirm = db.jobs.find(
      (j) => j.lead_id === 70 && j.workflow === 'crestline_booking_confirmation_lead'
    );
    assert.equal(blockedConfirm?.status, 'blocked_provider_unavailable');
    assert.equal(blockedConfirm?.last_error_code, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);

    // 2. Opted-out lead -> zero confirmation jobs persisted or sent
    await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: 701,
        lead: db.leads[1],
        downlineId: 1,
        webinarId: 'occ-ks-1',
        webinarTitle: 'Forever Live Briefing',
        newStartUtc: '2027-01-08T13:30:00.000Z',
        newLeadJoinUrl: 'https://webinar.gg/room/occ-ks-1',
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
        getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      }
    );
    assert.equal(wa.sent.length, 0);
    assert.equal(
      db.jobs.some((j) => j.lead_id === 71 && j.workflow === 'crestline_booking_confirmation_lead'),
      false
    );

    // 3. Legacy webinar confirmation job with no expires_at is cancelled once webinar start has passed
    const legacyExpiredConfirm: WhatsAppOutboundJobRow = {
      id: 799,
      job_key: 'crestline_booking_confirmation_lead:lead:70:webinar:occ-ks-1',
      channel: 'whatsapp',
      recipient_role: 'lead',
      workflow: 'crestline_booking_confirmation_lead',
      lead_id: 70,
      webinar_registration_id: 700,
      downline_id: null,
      phone_key: '9876543210',
      destination_phone: '9876543210',
      recipient_name: 'Test Prospect',
      payload: {
        variables: {},
        metadata: { bookingType: 'webinar_gg', eventStartUtc: '2026-12-20T13:30:00.000Z' },
      },
      status: 'pending',
      provider: null,
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: NOW_ISO,
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const decision = await validateTransactionalJobEligibility(legacyExpiredConfirm, db.runner, {
      whatsappEnabled: true,
      nowMs: db.getNowMs(),
    });
    assert.deepEqual(decision, {
      action: 'cancel',
      reason: 'webinar_already_started',
      status: 'cancelled',
    });
  });
});
