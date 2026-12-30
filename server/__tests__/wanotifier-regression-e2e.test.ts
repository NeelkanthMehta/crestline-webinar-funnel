import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

const _origWaEnabled = process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED;
before(() => {
  process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED = 'true';
});
after(() => {
  if (_origWaEnabled === undefined) delete process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED;
  else process.env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED = _origWaEnabled;
});
import express, { type Request, type Response } from 'express';
import {
  collectWebhookRecords,
  safeHttpUrl,
  webhookText,
} from '../webhookUtils.ts';
import {
  extractBearerToken,
  issueAdminToken,
  requireAdminAuth,
  verifyAdminPassword,
  verifyAdminToken,
} from '../auth.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import {
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  type MatchedLeadBookingRow,
  normalizePhoneKey,
  type QueryRunner,
  recordLeadConsentAtCapture,
  resolveLeadBookingRouting,
  upsertWhatsAppReferral,
  claimDurableWebhookEvent,
  updateDurableWebhookEventStatus,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import {
  parseJobPayload,
  reconcileOutboundWhatsAppJob,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  handlePostBookingNotifications,
  sanitizeDlWebinarJoinUrl,
} from '../notificationScheduler.ts';
import { isDownlineTelegramWorkflowId } from '../dlTelegramWorkflows.ts';
import { type LeadWhatsAppWorkflowId, type LeadWhatsAppWorkflowVariablesMap } from '../leadWhatsAppWorkflows.ts';

interface RegLead extends MatchedLeadBookingRow {
  created_at: string;
  booking_status: 'lead' | 'booked';
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  webinar_id: string | null;
  booked_at: string | null;
  nudge_anchor_at: string | null;
  nudge_stage_sent: number;
  nudge_cancelled_at: string | null;
  booking_cancelled_at: string | null;
  last_morning_reminder_date: string | null;
  dropoff_nudge_sent: boolean;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  whatsapp_opt_out_at: string | null;
  whatsapp_suppressed: boolean;
}

interface RegWebinar {
  id: number;
  lead_id: number | null;
  session_id: string;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string;
  webinar_url: string;
  email: string;
  phone: string;
  full_name: string;
  created_at: string;
  status: 'confirmed' | 'cancelled';
  cancelled_at: string | null;
  last_morning_reminder_date: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
}

function createRegressionDb(initialNowMs = Date.parse('2026-12-18T10:00:00.000Z')) {
  let nowMs = initialNowMs;
  let nextLeadId = 1;
  let nextWebinarId = 1;
  let nextJobId = 1;
  let nextEventId = 1;
  let nextLogId = 1;

  const downlines: DownlineRecord[] = [
    {
      id: 1,
      slot_number: 1,
      sponsor_code: 'DL01',
      member_id: '910000847301',
      member_name: 'Rajiv Sponsor',
      whatsapp_phone: '919900000001',
      city: 'Delhi',
      is_active: true,
      leads_assigned_count: 0,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      updated_at: new Date(initialNowMs).toISOString(),
    },
    {
      id: 2,
      slot_number: 2,
      sponsor_code: 'DL02',
      member_id: '910000847302',
      member_name: 'Mumbai Partner',
      whatsapp_phone: '919900000002',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      updated_at: new Date(initialNowMs).toISOString(),
    },
  ];
  const appMeta = new Map<string, string>([['assignment_mode', 'city_match']]);
  const referrals = new Map<string, string>();
  const consents = new Map<string, { opt_in_status: boolean | null; suppressed: boolean }>();
  const leads: RegLead[] = [];
  const webinarRegs: RegWebinar[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const webhookEvents: Array<{ id: number; provider: string; delivery_id: string; status: string }> = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        referrals.set(String(params[0]), String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT ref_id FROM whatsapp_referrals/i.test(text)) {
        const refId = referrals.get(String(params[0]));
        return { rows: refId ? ([{ ref_id: refId }] as unknown as T[]) : [], rowCount: refId ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines[\s\S]*upper\(sponsor_code\) = \$1/i.test(text)) {
        const code = String(params[0]).toUpperCase();
        const match = downlines.find((d) => d.is_active && (d.sponsor_code.toUpperCase() === code || d.member_id.toUpperCase() === code));
        return { rows: match ? ([{ ...match }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const match = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: match ? ([{ ...match }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines WHERE is_active = TRUE ORDER BY slot_number ASC/i.test(text)) {
        return { rows: downlines.filter((d) => d.is_active) as unknown as T[], rowCount: 2 };
      }
      if (/SELECT value FROM app_meta WHERE key = 'assignment_mode'/i.test(text)) {
        return { rows: [{ value: appMeta.get('assignment_mode') || 'round_robin' }] as unknown as T[], rowCount: 1 };
      }
      if (/SELECT value FROM app_meta WHERE key = 'last_assigned_slot'/i.test(text)) {
        const val = appMeta.get('last_assigned_slot');
        return { rows: val ? ([{ value: val }] as unknown as T[]) : [], rowCount: val ? 1 : 0 };
      }
      if (/INSERT INTO app_meta/i.test(text)) {
        if (/last_assigned_slot/i.test(text)) appMeta.set('last_assigned_slot', String(params[0]));
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT whatsapp_opt_in, COALESCE\(whatsapp_opt_out, FALSE\) AS whatsapp_opt_out\s+FROM downlines/i.test(text)) {
        const pk = String(params[0]);
        const match = downlines.find((d) => normalizePhoneKey(d.whatsapp_phone) === pk);
        return {
          rows: match
            ? ([{ whatsapp_opt_in: match.whatsapp_opt_in ?? null, whatsapp_opt_out: Boolean(match.whatsapp_opt_out) }] as unknown as T[])
            : [],
          rowCount: match ? 1 : 0,
        };
      }
      if (/UPDATE downlines SET leads_assigned_count/i.test(text)) {
        const d = downlines.find((item) => item.id === Number(params[1]));
        if (d) d.leads_assigned_count += 1;
        return { rows: [], rowCount: d ? 1 : 0 };
      }

      if (/^SELECT[^]*?FROM whatsapp_consents\s+WHERE/i.test(text.trim())) {
        const row = consents.get(String(params[0]));
        return { rows: row ? ([{ ...row, opt_out_at: null }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/^SELECT[^]*?FROM whatsapp_opt_outs\s+WHERE/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT whatsapp_opt_out_at[\s\S]*FROM leads/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        const phoneKey = String(params[0]);
        const isTrue = /VALUES \(\$1, \$2, TRUE/i.test(text);
        const isFalse = /VALUES \(\$1, \$2, FALSE/i.test(text);
        consents.set(phoneKey, {
          opt_in_status: isTrue ? true : isFalse ? false : null,
          suppressed: false,
        });
        return { rows: [], rowCount: 1 };
      }
      if (/SET LOCAL lock_timeout|pg_advisory_xact_lock/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text) || /active_bookings/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO funnel_sessions|INSERT INTO telemetry_events/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO leads/i.test(text)) {
        const id = nextLeadId++;
        const lead: RegLead = {
          id,
          session_id: String(params[0]),
          name: String(params[1]),
          age: Number(params[2]),
          sex: String(params[4]),
          location: String(params[5]),
          phone: String(params[7]),
          email: (params[8] as string | null) ?? null,
          ref_id: String(params[9]),
          sponsor_id: (params[10] as string | null) ?? null,
          referral_phone: (params[11] as string | null) ?? null,
          assigned_downline_id: (params[12] as number | null) ?? null,
          assignment_source: (params[14] as string | null) ?? null,
          downline_counted: 0,
          utm_source: String(params[15]),
          utm_campaign: String(params[16]),
          utm_content: String(params[17]),
          created_at: String(params[18]),
          booking_status: 'lead',
          cal_booking_uid: null,
          appointment_start_at: null,
          appointment_join_url: null,
          webinar_id: null,
          booked_at: null,
          nudge_anchor_at: (params[27] as string | undefined) || String(params[18]),
          nudge_stage_sent: 0,
          nudge_cancelled_at: null,
          booking_cancelled_at: null,
          last_morning_reminder_date: null,
          dropoff_nudge_sent: false,
          reminder_24h_sent: false,
          reminder_1h_sent: false,
          whatsapp_opt_in: params[19] as boolean | null,
          whatsapp_opt_out: Boolean(params[24]),
          whatsapp_opt_out_at: params[25] as string | null,
          whatsapp_suppressed: Boolean(params[26]),
        };
        leads.push(lead);
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }
      if (/INSERT INTO webinar_registrations/i.test(text)) {
        const id = nextWebinarId++;
        webinarRegs.push({
          id,
          lead_id: params[0] as number | null,
          session_id: String(params[1] || ''),
          webinar_id: String(params[2]),
          webinar_title: String(params[3]),
          webinar_start_utc: String(params[4]),
          webinar_url: String(params[5]),
          email: String(params[6]),
          phone: String(params[7]),
          full_name: String(params[8]),
          created_at: new Date(nowMs).toISOString(),
          status: 'confirmed',
          cancelled_at: null,
          last_morning_reminder_date: null,
          reminder_24h_sent: false,
          reminder_1h_sent: false,
        });
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count\s+FROM webinar_registrations wr/i.test(text)) {
        const [webinarId, downlineId] = params as [string, number];
        const count = webinarRegs.filter((wr) => {
          if (wr.webinar_id !== webinarId || wr.status !== 'confirmed' || wr.cancelled_at) return false;
          const lead = leads.find((l) => l.id === wr.lead_id);
          return Boolean(lead && lead.assigned_downline_id === downlineId && !lead.booking_cancelled_at);
        }).length;
        return { rows: [{ count } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row = { id: nextEventId++, provider, delivery_id: deliveryId, status: 'processing' };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }
      if (/SELECT status FROM webhook_events/i.test(text)) {
        const found = webhookEvents.find(
          (e) => e.provider === String(params[0]) && e.delivery_id === String(params[1])
        );
        return { rows: found ? ([{ status: found.status }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE webhook_events/i.test(text)) {
        const row = webhookEvents.find((e) => e.id === Number(params[0]));
        if (row) row.status = String(params[1]);
        return { rows: [], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        const isPendingSchedule = /VALUES \([\s\S]*'pending', 0/i.test(text);
        if (isPendingSchedule) {
          const [
            jobKey,
            channel,
            recipientRole,
            workflow,
            leadId,
            regId,
            downlineId,
            phoneKey,
            destPhone,
            destRef,
            recName,
            payloadJson,
            maxAttempts,
            scheduledFor,
            expiresAt,
          ] = params as [
            string,
            WhatsAppOutboundJobRow['channel'],
            WhatsAppOutboundJobRow['recipient_role'],
            WhatsAppOutboundJobRow['workflow'],
            number | null,
            number | null,
            number | null,
            string,
            string,
            string | null,
            string,
            string,
            number,
            string,
            string | null,
          ];
          if (jobs.some((j) => j.job_key === jobKey)) {
            return { rows: [], rowCount: 0 };
          }
          const nowIso = new Date(nowMs).toISOString();
          const created: WhatsAppOutboundJobRow = {
            id: nextJobId++,
            job_key: jobKey,
            channel,
            recipient_role: recipientRole,
            workflow,
            lead_id: leadId,
            webinar_registration_id: regId,
            downline_id: downlineId,
            phone_key: phoneKey,
            destination_phone: destPhone,
            destination_ref: destRef ?? null,
            recipient_name: recName,
            payload: JSON.parse(payloadJson),
            status: 'pending',
            provider: null,
            provider_message_id: null,
            attempts: 0,
            max_attempts: maxAttempts,
            scheduled_for: scheduledFor,
            expires_at: expiresAt,
            next_attempt_at: scheduledFor,
            locked_at: null,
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

        const [
          jobKey,
          channel,
          recipientRole,
          workflow,
          leadId,
          regId,
          phoneKey,
          destPhone,
          destRef,
          recName,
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
            new Date(existing.next_attempt_at).getTime() <= nowMs &&
            existing.attempts < existing.max_attempts
          ) {
            existing.status = 'processing';
            existing.attempts += 1;
            existing.locked_at = new Date(nowMs).toISOString();
            return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        const nowIso = new Date(nowMs).toISOString();
        const created: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel,
          recipient_role: recipientRole,
          workflow,
          lead_id: leadId,
          webinar_registration_id: regId,
          downline_id: downlineId ?? null,
          phone_key: phoneKey,
          destination_phone: destPhone,
          recipient_name: recName,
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

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*status = 'processing'[\s\S]*INTERVAL '5 minutes'/i.test(text) ||
          /SELECT id, payload\s+FROM whatsapp_outbound_jobs\s+WHERE status = 'accepted'/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/FROM whatsapp_outbound_jobs\s+WHERE status IN \('pending', 'failed_retryable'\)/i.test(text)) {
        const due = jobs.filter(
          (j) =>
            (j.status === 'pending' || j.status === 'failed_retryable') &&
            new Date(j.next_attempt_at).getTime() <= nowMs &&
            j.attempts < j.max_attempts
        );
        return { rows: due.map((d) => ({ ...d })) as unknown as T[], rowCount: due.length };
      }
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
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
              has_wa_consent_block: (() => {
                const c = consents.get(normalizePhoneKey(lead.phone));
                return Boolean(c && (c.suppressed || c.opt_in_status === false));
              })(),
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/SELECT booking_status, booking_cancelled_at FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ booking_status: lead.booking_status, booking_cancelled_at: lead.booking_cancelled_at }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'[\s\S]*WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (!job || (job.status !== 'pending' && job.status !== 'failed_retryable')) {
          return { rows: [], rowCount: 0 };
        }
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = new Date(nowMs).toISOString();
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text)) {
        let count = 0;
        const workflows = params[2] as string[];
        for (const j of jobs) {
          const matchLead = /WHERE lead_id = \$1/i.test(text) && j.lead_id === Number(params[0]);
          const matchPhone = /WHERE phone_key = \$1/i.test(text) && j.phone_key === String(params[0]);
          if ((matchLead || matchPhone) && workflows.includes(j.workflow) && ['pending', 'failed_retryable'].includes(j.status)) {
            j.status = 'cancelled';
            j.cancelled_at = new Date(nowMs).toISOString();
            j.cancel_reason = String(params[1]);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) lead.nudge_cancelled_at = lead.nudge_cancelled_at || new Date(nowMs).toISOString();
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/SELECT id, booking_status, created_at, nudge_anchor_at[\s\S]*FROM leads[\s\S]*WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/SELECT booking_status, booking_cancelled_at, appointment_start_at[\s\S]*FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/SELECT (?:wr\.)?id\s+FROM webinar_registrations(?:\s+wr[\s\S]*WHERE wr\.lead_id = \$1|\s+WHERE lead_id = \$1)/i.test(text)) {
        const reg = webinarRegs.find((r) => r.lead_id === Number(params[0]) && r.status === 'confirmed');
        return { rows: reg ? ([{ id: reg.id }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }
      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at, webinar_start_utc\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }
      if (/SELECT booking_status, booking_cancelled_at, webinar_id,/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/SELECT id(?:, status, last_error_code)? FROM whatsapp_outbound_jobs\s+WHERE[\s\S]*lead_id = \$1/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^SELECT j\.id FROM whatsapp_outbound_jobs j[\s\S]*j\.last_error_code = '131049'/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }
      if (/^SELECT wml\.id FROM whatsapp_message_logs wml[\s\S]*wml\.error_code = '131049'/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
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
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
        const found = jobs.find((j) => j.id === Number(params[0]));
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*provider_message_id = \$3/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1]);
          job.provider_message_id = (params[2] as string | null) ?? null;
          job.accepted_at = String(params[4]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*reconciled_at/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider_message_id = (params[1] as string | null) ?? job.provider_message_id;
          job.reconciled_at = String(params[2]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'failed_retryable'[\s\S]*reconciled_at/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'failed_retryable';
          job.reconciled_at = String(params[1]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) job.status = params[1] as WhatsAppOutboundJobRow['status'];
        return { rows: [], rowCount: 1 };
      }

      if (/FROM leads\s+WHERE booking_status = 'lead'/i.test(text)) {
        const thirtyMinAgo = nowMs - 30 * 60 * 1000;
        const rows = leads.filter((l) => {
          if (l.booking_status !== 'lead' || l.nudge_cancelled_at || l.booking_cancelled_at) return false;
          if (l.nudge_stage_sent >= 3) return false;
          const anchor = l.nudge_anchor_at || l.created_at;
          if (new Date(anchor).getTime() > thirtyMinAgo) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          return !webinarRegs.some((wr) => wr.lead_id === l.id && wr.status === 'confirmed');
        });
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (/FROM leads\s+WHERE booking_status = 'booked'/i.test(text)) {
        const rows = leads.filter(
          (l) =>
            l.booking_status === 'booked' &&
            !l.booking_cancelled_at &&
            l.appointment_start_at &&
            new Date(l.appointment_start_at).getTime() > nowMs &&
            l.whatsapp_opt_in === true &&
            !l.whatsapp_opt_out &&
            !l.whatsapp_suppressed
        );
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (/FROM webinar_registrations wr/i.test(text)) {
        const rows = webinarRegs
          .filter((wr) => {
            if (new Date(wr.webinar_start_utc).getTime() <= nowMs) return false;
            if (wr.status === 'cancelled' || wr.cancelled_at) return false;
            const lead = leads.find((l) => l.id === wr.lead_id);
            return Boolean(lead && lead.whatsapp_opt_in === true && !lead.whatsapp_opt_out);
          })
          .map((wr) => {
            const lead = leads.find((l) => l.id === wr.lead_id);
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
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }

      if (/UPDATE leads SET dropoff_nudge_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.dropoff_nudge_sent);
        if (l) l.dropoff_nudge_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET nudge_stage_sent = GREATEST/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) l.nudge_stage_sent = Math.max(l.nudge_stage_sent, Number(params[1]));
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_24h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.reminder_24h_sent);
        if (l) l.reminder_24h_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET last_morning_reminder_date = \$2/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) l.last_morning_reminder_date = String(params[1]);
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_1h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.reminder_1h_sent);
        if (l) l.reminder_1h_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_24h_sent = TRUE/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]) && !item.reminder_24h_sent);
        if (r) r.reminder_24h_sent = true;
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET last_morning_reminder_date = \$2/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]));
        if (r) r.last_morning_reminder_date = String(params[1]);
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_1h_sent = TRUE/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]) && !item.reminder_1h_sent);
        if (r) r.reminder_1h_sent = true;
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/UPDATE whatsapp_message_logs/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in regression DB: ${text}`);
    },
  };

  return {
    runner,
    downlines,
    leads,
    webinarRegs,
    jobs,
    logs,
    referrals,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    nextLogId: () => nextLogId++,
  };
}

describe('WANotifier End-to-End Business & Admin Regression Suite', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  it('executes Phase 1 WANotifier workflows across referral, Cal ID, Webinar.gg, progressive nudges, and IST reminders', async () => {
    // 2026-12-18T10:00:00.000Z = Fri 18 Dec 2026, 3:30 PM IST
    const startMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createRegressionDb(startMs);
    const webhookSecret = 'whsec_reg_e2e_123456';

    const wanotifierDispatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const telegramDispatches: TelegramSendRequest[] = [];
    const sendTelegramMock = async (req: TelegramSendRequest) => {
      telegramDispatches.push(req);
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted' as const,
        retryable: false,
        provider: 'telegram',
        workflow: req.workflow,
        recipientPhone: null,
        httpStatus: 200,
        providerMessageId: `tg_e2e_${telegramDispatches.length}`,
        providerResponse: null,
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    };
    const checkDlTelegramEligible = async (dl: DownlineRecord) => {
      const match = db.downlines.find((d) => d.id === dl.id && d.is_active);
      return match
        ? { allowed: true, reasonCode: null, reasonMessage: null }
        : { allowed: false, reasonCode: 'TELEGRAM_NOT_CONFIGURED', reasonMessage: 'DL inactive' };
    };

    const whatsappSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_API_KEY: 'wn_e2e_mock_api_key',
        WANOTIFIER_PAYLOAD_MODE: 'custom',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge1',
        WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge2',
        WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge3',
        WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/booking-lead',
        WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-booking',
        WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-event-day',
        WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-final-lead',
      }),
      getNowMs: db.getNowMs,
      maxAttempts: 1,
      checkConsent: async (phoneKey, requireExplicit) => {
        if (!requireExplicit) return { allowed: true, reasonCode: null, reasonMessage: null };
        const lead = db.leads.find((l) => normalizePhoneKey(l.phone) === phoneKey);
        if (!lead || lead.whatsapp_opt_in !== true || lead.whatsapp_opt_out || lead.whatsapp_suppressed) {
          return { allowed: false, reasonCode: 'MISSING_WHATSAPP_CONSENT', reasonMessage: 'Consent required' };
        }
        return { allowed: true, reasonCode: null, reasonMessage: null };
      },
      logAttempt: async (entry) => {
        const id = db.nextLogId();
        db.logs.push({ ...entry, id });
        return id;
      },
      fetchImpl: (async (input, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        wanotifierDispatches.push({ url: String(input), body });
        return new Response(JSON.stringify({ error: false, id: `wamid_e2e_${wanotifierDispatches.length}` }), {
          status: 200,
        });
      }) as typeof fetch,
    });

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => webhookSecret,
          isProduction: () => false,
          getNowMs: db.getNowMs,
          getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'deliv-reg-1' }),
          acquireDispatchFence: async () => true,
          updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
          upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
          sendWhatsAppNotification: (reqPayload) => whatsappSvc.sendNotification(reqPayload),
        })(req, res);
      }
    );
    app.use(express.json());
    app.post('/api/lead', (req, res) => {
      void createLeadCaptureHandler({
        findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
        findMatchingSponsorDownline: (s, r) => findMatchingSponsorDownline(s, r, db.runner),
        recordConsent: (input, client) => recordLeadConsentAtCapture(input, client),
        withTransaction: async (fn) => fn(db.runner),
        dispatchJob: async (input) => {
          if (input.channel === 'telegram' || isDownlineTelegramWorkflowId(input.workflow)) {
            const res = await sendTelegramMock({
              workflow: input.workflow,
              downlineId: input.downlineId ?? null,
              destinationRef: input.destinationRef ?? null,
              recipientName: input.recipientName || '',
              variables: input.variables as Record<string, unknown>,
              leadId: input.leadId ?? null,
              jobKey: input.jobKey,
            });
            return { claimed: true, finalStatus: 'accepted', result: res };
          }
          const res = await whatsappSvc.sendNotification({
            workflow: input.workflow as LeadWhatsAppWorkflowId,
            destinationPhone: input.destinationPhone || '',
            recipientName: input.recipientName,
            variables: input.variables as LeadWhatsAppWorkflowVariablesMap[LeadWhatsAppWorkflowId],
            leadId: input.leadId,
            jobKey: input.jobKey,
          });
          return { claimed: true, finalStatus: res.accepted ? 'accepted' : 'dead_letter', result: res };
        },
      })(req, res);
    });
    app.post('/api/webhooks/cal-id', async (req, res) => {
      const records = collectWebhookRecords(req.body);
      const phoneRaw = webhookText(records, ['phone', 'attendeePhone']);
      const lastTen = phoneRaw.replace(/\D/g, '').slice(-10);
      const matched = [...db.leads].reverse().find((l) => normalizePhoneKey(l.phone) === lastTen);
      assert.ok(matched);
      const startIso = webhookText(records, ['startTime']);
      const joinUrl = safeHttpUrl(webhookText(records, ['meetingUrl', 'joinUrl']), '');
      const bookingUid = webhookText(records, ['uid']);
      const nowIso = new Date(db.getNowMs()).toISOString();
      const routing = await resolveLeadBookingRouting(db.runner, matched, nowIso);
      matched.booking_status = 'booked';
      matched.cal_booking_uid = bookingUid;
      matched.appointment_start_at = startIso;
      matched.appointment_join_url = joinUrl;
      matched.assigned_downline_id = routing.finalDownlineId;
      matched.assignment_source = routing.finalSource;
      matched.booked_at = nowIso;

      await handlePostBookingNotifications(
        {
          bookingType: 'cal_id',
          lead: matched,
          downlineId: routing.finalDownlineId,
          eventName: 'Personal 1-on-1 Call',
          eventStartUtc: startIso,
          leadJoinUrl: joinUrl,
          dlJoinUrl: joinUrl,
          bookingRef: `CAL-${bookingUid}`,
          bookingKeySuffix: `cal:${bookingUid}`,
        },
        {
          runner: db.runner,
          sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
          sendTelegramNotification: sendTelegramMock,
          checkDownlineTelegramEligible: checkDlTelegramEligible,
          getNowMs: db.getNowMs,
        }
      );
      res.status(200).json({ ok: true });
    });

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert(addr && typeof addr === 'object');
    serversToClose.push(
      () =>
        new Promise<void>((resolve, reject) => {
          srv.closeAllConnections?.();
          srv.close((e) => (e ? reject(e) : resolve()));
        })
    );
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Inbound WhatsApp message with referral code [Ref:910000847301]
    const inboundBody = JSON.stringify({
      event: 'message.received',
      data: {
        contact: { whatsapp_number: '+919800001111' },
        message: {
          message_id: 'wamid_e2e_ref',
          created_datetime: new Date(startMs - 60_000).toISOString(),
          text: { body: 'Send link [Ref:910000847301]' },
        },
      },
    });
    const sig = crypto.createHmac('sha256', webhookSecret).update(inboundBody).digest('hex');
    const inboundRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-reg-1',
        'X-Notifier-Signature': sig,
      },
      body: inboundBody,
    });
    assert.equal(inboundRes.status, 200);
    assert.ok(wanotifierDispatches[0].url.startsWith('https://app.wanotifier.com/api/v1/messages?key='));
    assert.equal(
      ((wanotifierDispatches[0].body.message as { text?: { preview_url?: boolean } })?.text?.preview_url),
      false
    );

    // 2. New lead + Downline Lead Alert routed exclusively to Telegram
    const sponsorLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_sponsor',
        full_name: 'Kiran Verma',
        age: 30,
        gender: 'Female',
        city: 'Delhi',
        whatsapp_phone: '9800001111',
        email: 'kiran@example.com',
        whatsapp_opt_in: true,
        ref: 'DIRECT',
      }),
    });
    assert.equal(sponsorLeadRes.status, 201);
    const sponsorLeadJson = (await sponsorLeadRes.json()) as Record<string, unknown>;
    assert.equal(sponsorLeadJson.ref, '910000847301');
    assert.equal(sponsorLeadJson.assignment_source, 'sponsor_lock');
    for (let i = 0; i < 40 && !telegramDispatches.some((d) => d.workflow === 'downline_lead_alert'); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(telegramDispatches.some((d) => d.workflow === 'downline_lead_alert' && d.downlineId === 1));
    assert.equal(wanotifierDispatches.some((d) => d.body.workflow === 'downline_lead_alert'), false);

    // Direct lead without referral -> Mumbai city_match fallback upon booking
    const directLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_direct',
        full_name: 'Amit Nair',
        age: 32,
        gender: 'Male',
        city: 'Mumbai',
        whatsapp_phone: '9800002222',
        email: 'amit@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(directLeadRes.status, 201);
    db.leads[1].created_at = new Date(startMs).toISOString();

    // 3. Cal ID physical meeting booking confirmation (Lead + DL) for 19 Dec 2026 9:30 PM IST (D = 1)
    const calJoinUrl = 'https://cal.id/rajivmehta/bopp-meeting?booking=cal_uid_reg_1';
    const calStartIso = '2026-12-19T16:00:00.000Z'; // 19 Dec 9:30 PM IST
    const calRes = await fetch(`${baseUrl}/api/webhooks/cal-id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uid: 'cal_uid_reg_1',
        attendeeName: 'Amit Nair',
        phone: '9800002222',
        startTime: calStartIso,
        meetingUrl: calJoinUrl,
      }),
    });
    assert.equal(calRes.status, 200);
    assert.equal(db.leads[1].booking_status, 'booked');
    assert.equal(db.leads[1].assigned_downline_id, 2); // Mumbai city_match fallback
    assert.equal(db.leads[1].assignment_source, 'city_match');
    const calLeadConfirm = wanotifierDispatches.find(
      (d) => d.body.workflow === 'crestline_booking_confirmation_lead'
    )!;
    const calDlConfirm = telegramDispatches.find(
      (d) => d.workflow === 'crestline_booking_confirmation_dl'
    )!;
    assert.equal(
      (calLeadConfirm.body.variables as Record<string, string>).joinUrl,
      'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'
    );
    assert.equal(calDlConfirm.downlineId, 2);
    assert.equal(wanotifierDispatches.some((d) => d.body.workflow === 'crestline_booking_confirmation_dl'), false);

    // 4. Webinar.gg registration persistence & confirmation (Lead + DL)
    const webinarJoinUrl = 'https://webinar.gg/join/reg-token-999?token=secret_tok';
    const webinarStartIso = '2026-12-19T16:00:00.000Z';
    db.leads[0].booking_status = 'booked';
    db.leads[0].webinar_id = 'web_occ_999';
    db.leads[0].booked_at = new Date(startMs).toISOString();
    const regInsertRes = await db.runner.query<{ id: number }>(
      `INSERT INTO webinar_registrations (
        lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [db.leads[0].id, db.leads[0].session_id, 'web_occ_999', 'Live Webinar', webinarStartIso, webinarJoinUrl, 'kiran@example.com', db.leads[0].phone, db.leads[0].name]
    );
    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: { ...db.leads[0], email: 'kiran@example.com' },
        downlineId: db.leads[0].assigned_downline_id,
        eventName: 'Live Webinar',
        eventStartUtc: webinarStartIso,
        leadJoinUrl: webinarJoinUrl,
        dlJoinUrl: sanitizeDlWebinarJoinUrl(webinarJoinUrl),
        bookingRef: `WEB-web_occ_999-${regInsertRes.rows[0].id}`,
        bookingKeySuffix: 'webinar:web_occ_999',
        webinarRegistrationId: regInsertRes.rows[0].id,
        webinarId: 'web_occ_999',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
        sendTelegramNotification: sendTelegramMock,
        checkDownlineTelegramEligible: checkDlTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    const webinarLeadConfirm = wanotifierDispatches.filter(
      (d) => d.body.workflow === 'crestline_booking_confirmation_lead'
    )[1];
    assert.equal((webinarLeadConfirm.body.variables as Record<string, string>).joinUrl, webinarJoinUrl);

    // 5. Video drop-off nudge boundary timing: Lead 3 created at T+0
    const nudgeLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_nudge',
        full_name: 'Nudge Prospect',
        age: 27,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9800003333',
        email: 'nudge@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(nudgeLeadRes.status, 201);
    db.leads[2].created_at = new Date(startMs).toISOString();
    db.leads[2].nudge_anchor_at = new Date(startMs).toISOString();

    // T+20m (<30m): ZERO nudges, ZERO reminders
    db.setNowMs(startMs + 20 * 60 * 1000);
    const earlyCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(earlyCron.nudges, 0);
    assert.equal(earlyCron.reminders, 0);

    // T+31m (>=30m): Nudge 1 fires
    db.setNowMs(startMs + 31 * 60 * 1000);
    const nudgeCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(nudgeCron.nudges, 1);
    assert.equal(nudgeCron.nudgeBreakdown.nudge1, 1);
    assert.equal(db.leads[2].dropoff_nudge_sent, true);

    // 6. Event-day 9:00 AM IST morning reminder (19 Dec 2026 9:05 AM IST = 03:35:00Z)
    db.setNowMs(Date.parse('2026-12-19T03:35:00.000Z'));
    const morningCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(morningCron.reminderBreakdown.eventDayMorning, 2); // Cal ID + Webinar.gg Leads

    // 7. Final 60-min reminder window (19 Dec 2026 8:45 PM IST = 15:15:00Z, 45m before 9:30 PM IST)
    db.setNowMs(Date.parse('2026-12-19T15:15:00.000Z'));
    const finalCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      sendTelegramNotification: sendTelegramMock,
      checkDownlineTelegramEligible: checkDlTelegramEligible,
      getNowMs: db.getNowMs,
    });
    assert.equal(finalCron.reminderBreakdown.finalLead, 2);
    assert.equal(finalCron.reminderBreakdown.finalDl, 2);
    assert.equal(
      telegramDispatches.filter((d) => d.workflow === 'crestline_reminder_final_dl').length,
      2
    );
    assert.equal(
      wanotifierDispatches.some((d) => d.body.workflow === 'crestline_reminder_final_dl'),
      false
    );

    // Past/expired session -> 0 reminders
    db.setNowMs(Date.parse('2026-12-19T16:30:00.000Z'));
    const expiredCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(expiredCron.reminders, 0);
  });

  it('verifies existing admin auth tokens, requireAdminAuth middleware, and outbox reconciliation', async () => {
    const prevPass = process.env.ADMIN_PASSCODE;
    process.env.ADMIN_PASSCODE = 'crestline-admin-pass-2026';
    try {
      assert.equal(await verifyAdminPassword('wrong-pass'), false);
      assert.equal(await verifyAdminPassword('crestline-admin-pass-2026'), true);

      const token = issueAdminToken();
      assert.equal(verifyAdminToken(token), true);
      assert.equal(verifyAdminToken(`${token}tampered`), false);
      assert.equal(verifyAdminToken(undefined), false);

      const app = express();
      app.use(express.json());
      app.get('/api/admin/ping', requireAdminAuth, (req, res) => {
        res.json({ ok: true, hasToken: Boolean(extractBearerToken(req)) });
      });

      const srv = http.createServer(app);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address();
      assert(addr && typeof addr === 'object');
      serversToClose.push(
        () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
      );
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const unauth = await fetch(`${baseUrl}/api/admin/ping`);
      assert.equal(unauth.status, 401);

      const authed = await fetch(`${baseUrl}/api/admin/ping`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authed.status, 200);
      assert.deepEqual(await authed.json(), { ok: true, hasToken: true });

      const db = createRegressionDb();
      db.jobs.push({
        id: 77,
        job_key: 'crestline_nudge_01_gentle:lead:77',
        workflow: 'crestline_nudge_01_gentle',
        lead_id: 77,
        webinar_registration_id: null,
        phone_key: '9800007777',
        destination_phone: '9800007777',
        recipient_name: 'Timeout Lead',
        payload: {
          variables: {
            firstName: 'Timeout',
            resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9800007777',
          },
        },
        status: 'uncertain_timeout',
        provider: 'wanotifier',
        provider_message_id: null,
        attempts: 1,
        max_attempts: 5,
        next_attempt_at: new Date().toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: 'REQUEST_TIMEOUT',
        last_error_message: 'Timeout',
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const requeued = await reconcileOutboundWhatsAppJob(77, 'requeue_retry', {}, db.runner);
      assert.equal(requeued.found, true);
      assert.equal(requeued.status, 'failed_retryable');
    } finally {
      if (prevPass === undefined) delete process.env.ADMIN_PASSCODE;
      else process.env.ADMIN_PASSCODE = prevPass;
    }
  });
});
