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
import express from 'express';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import {
  checkWhatsAppConsentAndSuppression,
  claimDurableWebhookEvent,
  clearWhatsAppOptOut,
  findWhatsAppReferralByPhone,
  isWhatsAppPhoneOptedOut,
  logWhatsAppMessageAttempt,
  normalizePhoneKey,
  recordDownlineConsent,
  recordLeadConsentAtCapture,
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type DownlineRecord,
  type QueryRunner,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import {
  ALL_NOTIFICATION_WORKFLOWS,
  getNotificationChannelForWorkflow,
  parseJobPayload,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  cancelCalIdBookingAndReminders,
  cancelWebinarRegistrationAndReminders,
  computeBookingReminderPlan,
  evaluateDueNudgeStage,
  handlePostBookingNotifications,
  rescheduleCalIdBookingAndReminders,
  rescheduleWebinarRegistrationAndReminders,
  scheduleLeadNudgeSequence,
  suppressPendingJobsForPhone,
} from '../notificationScheduler.ts';
import {
  DOWNLINE_TELEGRAM_WORKFLOWS,
  isDownlineTelegramWorkflowId,
} from '../dlTelegramWorkflows.ts';
import {
  isLeadWhatsAppWorkflowId,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
} from '../leadWhatsAppWorkflows.ts';

interface MockLead {
  id: number;
  name: string;
  phone: string;
  email: string | null;
  ref_id: string | null;
  session_id: string | null;
  assigned_downline_id: number | null;
  downline_counted: boolean;
  booking_status: 'lead' | 'booked' | 'attended' | 'closed';
  booked_at: string | null;
  booking_cancelled_at: string | null;
  booking_event_name: string | null;
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  webinar_id: string | null;
  nudge_anchor_at: string | null;
  nudge_stage_sent: number;
  nudge_cancelled_at: string | null;
  last_morning_reminder_date: string | null;
  dropoff_nudge_sent: boolean;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
  whatsapp_consent_source: string | null;
  whatsapp_consent_at: string | null;
  whatsapp_opt_out_at: string | null;
  created_at: string;
}

interface MockWebinarReg {
  id: number;
  lead_id: number | null;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string;
  webinar_url: string;
  phone: string;
  email: string | null;
  full_name: string;
  status: 'confirmed' | 'cancelled';
  cancelled_at: string | null;
  last_morning_reminder_date: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  created_at: string;
}

interface MockConsent {
  phone_key: string;
  raw_phone: string;
  opt_in_status: boolean | null;
  consent_at: string | null;
  consent_source: string | null;
  consent_version: string | null;
  consent_text: string | null;
  opt_out_at: string | null;
  suppressed: boolean;
  suppression_reason: string | null;
  suppressed_at: string | null;
}

function createPhase1MockDb(initialNowMs = Date.parse('2026-12-18T10:00:00.000Z')) {
  let nowMs = initialNowMs;
  let nextLeadId = 1;
  let nextDownlineId = 1;
  let nextRegId = 1;
  let nextJobId = 1;
  let nextLogId = 1;
  let nextReferralId = 1;
  let nextWebhookId = 1;

  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const webinarRegs: MockWebinarReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const optOuts = new Map<
    string,
    { is_opted_out: boolean; opted_out_at: string; reason: string; source: string }
  >();
  const consents = new Map<string, MockConsent>();
  const webhookEvents = new Map<string, { id: number; status: string }>();
  const referrals = new Map<string, { id: number; phone: string; ref_id: string }>();

  const isoNow = () => new Date(nowMs).toISOString();

  function addLead(partial: Partial<MockLead> & { phone: string; name?: string }): MockLead {
    const lead: MockLead = {
      id: nextLeadId++,
      name: partial.name ?? 'Aarav Sharma',
      phone: partial.phone,
      email: partial.email ?? null,
      ref_id: partial.ref_id ?? 'DIRECT',
      session_id: partial.session_id ?? `sess-${nextLeadId}`,
      assigned_downline_id: partial.assigned_downline_id ?? null,
      downline_counted: partial.downline_counted ?? false,
      booking_status: partial.booking_status ?? 'lead',
      booked_at: partial.booked_at ?? null,
      booking_cancelled_at: partial.booking_cancelled_at ?? null,
      booking_event_name: partial.booking_event_name ?? null,
      cal_booking_uid: partial.cal_booking_uid ?? null,
      appointment_start_at: partial.appointment_start_at ?? null,
      appointment_join_url: partial.appointment_join_url ?? null,
      webinar_id: partial.webinar_id ?? null,
      nudge_anchor_at: partial.nudge_anchor_at ?? null,
      nudge_stage_sent: partial.nudge_stage_sent ?? 0,
      nudge_cancelled_at: partial.nudge_cancelled_at ?? null,
      last_morning_reminder_date: partial.last_morning_reminder_date ?? null,
      dropoff_nudge_sent: partial.dropoff_nudge_sent ?? false,
      reminder_24h_sent: partial.reminder_24h_sent ?? false,
      reminder_1h_sent: partial.reminder_1h_sent ?? false,
      whatsapp_opt_in: partial.whatsapp_opt_in !== undefined ? partial.whatsapp_opt_in : true,
      whatsapp_opt_out: partial.whatsapp_opt_out ?? false,
      whatsapp_suppressed: partial.whatsapp_suppressed ?? false,
      whatsapp_consent_source: partial.whatsapp_consent_source ?? 'lead_form_checkbox',
      whatsapp_consent_at: partial.whatsapp_consent_at ?? isoNow(),
      whatsapp_opt_out_at: partial.whatsapp_opt_out_at ?? null,
      created_at: partial.created_at ?? isoNow(),
    };
    leads.push(lead);
    const pk = normalizePhoneKey(lead.phone);
    if (pk) {
      consents.set(pk, {
        phone_key: pk,
        raw_phone: lead.phone,
        opt_in_status:
          lead.whatsapp_opt_out || lead.whatsapp_suppressed ? false : lead.whatsapp_opt_in,
        consent_at: lead.whatsapp_consent_at,
        consent_source: lead.whatsapp_consent_source,
        consent_version: 'v1',
        consent_text: null,
        opt_out_at: lead.whatsapp_opt_out_at,
        suppressed: Boolean(lead.whatsapp_suppressed || lead.whatsapp_opt_out),
        suppression_reason: null,
        suppressed_at: lead.whatsapp_opt_out_at,
      });
    }
    return lead;
  }

  function addDownline(partial: Partial<DownlineRecord> = {}): DownlineRecord {
    const id = nextDownlineId++;
    const optIn = partial.whatsapp_opt_in !== undefined ? partial.whatsapp_opt_in : true;
    const optOut = partial.whatsapp_opt_out ?? false;
    const dl: DownlineRecord = {
      id,
      slot_number: partial.slot_number ?? id,
      sponsor_code: partial.sponsor_code ?? `DL0${id}`,
      member_id: partial.member_id ?? `91000084730${id}`,
      member_name: partial.member_name ?? 'Priya Leader',
      whatsapp_phone: partial.whatsapp_phone ?? '9898989898',
      city: partial.city ?? 'Mumbai',
      is_active: partial.is_active ?? true,
      leads_assigned_count: partial.leads_assigned_count ?? 0,
      whatsapp_opt_in: optIn,
      whatsapp_opt_in_at: optIn === true ? isoNow() : null,
      whatsapp_consent_source: optIn === true ? 'admin_verified_dl_opt_in' : null,
      whatsapp_consent_version: optIn === true ? 'dl-v1-2026-12' : null,
      whatsapp_opt_out: optOut,
      whatsapp_opt_out_at: optOut ? isoNow() : null,
      updated_at: partial.updated_at ?? isoNow(),
    };
    downlines.push(dl);
    return dl;
  }

  function addWebinarReg(partial: Partial<MockWebinarReg> & { phone: string }): MockWebinarReg {
    const reg: MockWebinarReg = {
      id: nextRegId++,
      lead_id: partial.lead_id ?? null,
      webinar_id: partial.webinar_id ?? 'web-100',
      webinar_title: partial.webinar_title ?? 'Crestline Business Briefing',
      webinar_start_utc:
        partial.webinar_start_utc ?? new Date(nowMs + 4 * 24 * 3600 * 1000).toISOString(),
      webinar_url: partial.webinar_url ?? 'https://webinar.gg/room/web-100?token=tok123',
      phone: partial.phone,
      email: partial.email ?? 'lead@example.com',
      full_name: partial.full_name ?? 'Aarav Sharma',
      status: partial.status ?? 'confirmed',
      cancelled_at: partial.cancelled_at ?? null,
      last_morning_reminder_date: partial.last_morning_reminder_date ?? null,
      reminder_24h_sent: partial.reminder_24h_sent ?? false,
      reminder_1h_sent: partial.reminder_1h_sent ?? false,
      created_at: partial.created_at ?? isoNow(),
    };
    webinarRegs.push(reg);
    return reg;
  }

  function isPhoneOptedOut(phoneKey: string): boolean {
    if (optOuts.get(phoneKey)?.is_opted_out) return true;
    const c = consents.get(phoneKey);
    if (c && (c.suppressed || c.opt_in_status === false)) return true;
    return leads.some(
      (l) => normalizePhoneKey(l.phone) === phoneKey && (l.whatsapp_opt_out || l.whatsapp_suppressed)
    );
  }

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }

      // 1. Stale processing recovery (>5 min)
      if (
        /UPDATE whatsapp_outbound_jobs[\s\S]*status = 'processing'[\s\S]*INTERVAL '5 minutes'/i.test(
          text
        )
      ) {
        const cutoffMs = nowMs - 5 * 60 * 1000;
        const recovered: Array<{ id: number }> = [];
        for (const job of jobs) {
          if (
            job.status === 'processing' &&
            job.locked_at &&
            new Date(job.locked_at).getTime() <= cutoffMs
          ) {
            job.status = 'uncertain_timeout';
            job.locked_at = null;
            job.last_error_code = job.last_error_code || 'PROCESSING_INTERRUPTED';
            job.last_error_message =
              job.last_error_message ||
              'Worker stopped before provider confirmation was persisted; reconcile before retrying.';
            job.updated_at = isoNow();
            recovered.push({ id: job.id });
          }
        }
        return { rows: recovered as unknown as T[], rowCount: recovered.length };
      }

      // 2. Reconcile accepted jobs for flag sync
      if (
        /SELECT id, payload\s+FROM whatsapp_outbound_jobs\s+WHERE status = 'accepted'/i.test(text)
      ) {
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
              (!j.scheduled_for || new Date(j.scheduled_for).getTime() <= nowMs) &&
              new Date(j.next_attempt_at).getTime() <= nowMs
          )
          .sort((a, b) => new Date(a.next_attempt_at).getTime() - new Date(b.next_attempt_at).getTime())
          .slice(0, Number(params[0] || 50));
        return { rows: due as unknown as T[], rowCount: due.length };
      }

      // 4. Cancel / suppress pending nudges or jobs by id / lead / reg / downline / phone
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*cancelled_at = COALESCE/i.test(text)) {
        const cancelled: Array<{ id: number }> = [];

        if (/WHERE id = \$1/i.test(text)) {
          const jobId = Number(params[0]);
          const nextStatus = (params[1] ? String(params[1]) : 'cancelled') as
            | 'cancelled'
            | 'suppressed';
          const reason = String(params[2] || 'cancelled');
          const job = jobs.find(
            (j) =>
              j.id === jobId &&
              (j.status === 'pending' || j.status === 'failed_retryable' || j.status === 'processing')
          );
          if (job) {
            job.status = nextStatus;
            job.cancelled_at = job.cancelled_at || isoNow();
            job.cancel_reason = job.cancel_reason || reason;
            job.locked_at = null;
            job.updated_at = isoNow();
            cancelled.push({ id: job.id });
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }

        const fixedStatus = /SET status = 'suppressed'/i.test(text) ? 'suppressed' : 'cancelled';

        if (/WHERE lead_id = \$1\s+AND workflow = ANY\(\$3::text\[\]\)/i.test(text)) {
          const leadId = Number(params[0]);
          const reason = String(params[1] || 'cancelled');
          const workflows = params[2] as string[];
          for (const j of jobs) {
            if (
              j.lead_id === leadId &&
              workflows.includes(j.workflow) &&
              (j.status === 'pending' || j.status === 'failed_retryable')
            ) {
              j.status = fixedStatus;
              j.cancelled_at = j.cancelled_at || isoNow();
              j.cancel_reason = j.cancel_reason || reason;
              j.locked_at = null;
              j.updated_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }

        if (/WHERE webinar_registration_id = \$1/i.test(text)) {
          const regId = Number(params[0]);
          const reason = String(params[1] || 'cancelled');
          const workflows = params[2] as string[];
          for (const j of jobs) {
            if (
              j.webinar_registration_id === regId &&
              workflows.includes(j.workflow) &&
              j.workflow !== 'crestline_reminder_final_dl' &&
              (j.status === 'pending' || j.status === 'failed_retryable')
            ) {
              j.status = fixedStatus;
              j.cancelled_at = j.cancelled_at || isoNow();
              j.cancel_reason = j.cancel_reason || reason;
              j.locked_at = null;
              j.updated_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }

        if (/WHERE downline_id = \$1\s+AND workflow = 'crestline_reminder_final_dl'/i.test(text)) {
          const dlId = Number(params[0]);
          const prefix = String(params[1]).replace(/%$/, '');
          const reason = String(params[2] || 'cancelled');
          for (const j of jobs) {
            if (
              j.downline_id === dlId &&
              j.workflow === 'crestline_reminder_final_dl' &&
              j.job_key.startsWith(prefix) &&
              (j.status === 'pending' || j.status === 'failed_retryable')
            ) {
              j.status = fixedStatus;
              j.cancelled_at = j.cancelled_at || isoNow();
              j.cancel_reason = j.cancel_reason || reason;
              j.locked_at = null;
              j.updated_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }

        if (/WHERE phone_key = \$1\s+AND workflow = ANY\(\$3::text\[\]\)/i.test(text)) {
          const phoneKey = String(params[0]);
          const reason = String(params[1] || 'cancelled');
          const workflows = params[2] as string[];
          for (const j of jobs) {
            if (
              j.phone_key === phoneKey &&
              workflows.includes(j.workflow) &&
              (j.status === 'pending' || j.status === 'failed_retryable')
            ) {
              j.status = fixedStatus;
              j.cancelled_at = j.cancelled_at || isoNow();
              j.cancel_reason = j.cancel_reason || reason;
              j.locked_at = null;
              j.updated_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }

        if (/WHERE phone_key = \$1[\s\S]*AND status IN \('pending', 'failed_retryable'\)/i.test(text)) {
          const phoneKey = String(params[0]);
          const reason = String(params[1] || 'suppressed');
          const whatsappOnly = /channel = 'whatsapp'/i.test(text);
          for (const j of jobs) {
            if (
              j.phone_key === phoneKey &&
              (!whatsappOnly || (j.channel ?? 'whatsapp') === 'whatsapp') &&
              (j.recipient_role ?? 'lead') !== 'downline' &&
              (j.status === 'pending' || j.status === 'failed_retryable')
            ) {
              j.status = fixedStatus;
              j.cancelled_at = j.cancelled_at || isoNow();
              j.cancel_reason = j.cancel_reason || reason;
              j.locked_at = null;
              j.updated_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
          return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
        }
      }

      // 5a. Record blocked_provider_unavailable Telegram job (ON CONFLICT DO NOTHING)
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'blocked_provider_unavailable'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const schedIso = params[9] ? new Date(String(params[9])).toISOString() : isoNow();
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: 'telegram',
          recipient_role: 'downline',
          workflow: String(params[1]) as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[2] === null ? null : Number(params[2]),
          webinar_registration_id: params[3] === null ? null : Number(params[3]),
          downline_id: params[4] === null ? null : Number(params[4]),
          phone_key: '',
          destination_phone: '',
          destination_ref: params[5] === null ? null : String(params[5]),
          recipient_name: String(params[6]),
          payload: JSON.parse(String(params[7])),
          status: 'blocked_provider_unavailable',
          provider: 'telegram',
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[8] || 5),
          scheduled_for: schedIso,
          expires_at: params[10] ? new Date(String(params[10])).toISOString() : null,
          next_attempt_at: schedIso,
          locked_at: null,
          last_http_status: null,
          last_error_code: params[11] === null ? null : String(params[11]),
          last_error_message: params[12] === null ? null : String(params[12]),
          accepted_at: null,
          reconciled_at: null,
          cancelled_at: null,
          cancel_reason: null,
          created_at: isoNow(),
          updated_at: isoNow(),
        };
        jobs.push(job);
        return { rows: [job] as unknown as T[], rowCount: 1 };
      }

      // 5. Schedule pending outbound job (ON CONFLICT DO NOTHING, 15 params)
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*ON CONFLICT \(job_key\) DO NOTHING/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const schedIso = params[13] ? new Date(String(params[13])).toISOString() : isoNow();
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: String(params[1]) as WhatsAppOutboundJobRow['channel'],
          recipient_role: String(params[2]) as WhatsAppOutboundJobRow['recipient_role'],
          workflow: String(params[3]) as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[4] === null ? null : Number(params[4]),
          webinar_registration_id: params[5] === null ? null : Number(params[5]),
          downline_id: params[6] === null ? null : Number(params[6]),
          phone_key: String(params[7]),
          destination_phone: String(params[8]),
          destination_ref: params[9] === null ? null : String(params[9]),
          recipient_name: String(params[10]),
          payload: JSON.parse(String(params[11])),
          status: 'pending',
          provider: null,
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[12] || 3),
          scheduled_for: schedIso,
          expires_at: params[14] ? new Date(String(params[14])).toISOString() : null,
          next_attempt_at: schedIso,
          locked_at: null,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          cancelled_at: null,
          cancel_reason: null,
          created_at: isoNow(),
          updated_at: isoNow(),
        };
        jobs.push(job);
        return { rows: [job] as unknown as T[], rowCount: 1 };
      }

      // 6. Claim existing due job
      if (
        /UPDATE whatsapp_outbound_jobs\s+SET status = 'processing',\s+attempts = attempts \+ 1/i.test(
          text
        )
      ) {
        const jobId = Number(params[0]);
        const job = jobs.find(
          (j) =>
            j.id === jobId &&
            ((j.status === 'pending' && new Date(j.next_attempt_at).getTime() <= nowMs) ||
              (j.status === 'failed_retryable' && new Date(j.next_attempt_at).getTime() <= nowMs))
        );
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = isoNow();
        job.updated_at = isoNow();
        return { rows: [job] as unknown as T[], rowCount: 1 };
      }

      // 7. Claim-or-create job (enqueueAndDispatchWhatsAppJob, 15 params)
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*ON CONFLICT \(job_key\) DO UPDATE/i.test(text)) {
        const jobKey = String(params[0]);
        let job = jobs.find((j) => j.job_key === jobKey);
        if (!job) {
          const schedIso = params[13] ? new Date(String(params[13])).toISOString() : isoNow();
          job = {
            id: nextJobId++,
            job_key: jobKey,
            channel: String(params[1]) as WhatsAppOutboundJobRow['channel'],
            recipient_role: String(params[2]) as WhatsAppOutboundJobRow['recipient_role'],
            workflow: String(params[3]) as WhatsAppOutboundJobRow['workflow'],
            lead_id: params[4] === null ? null : Number(params[4]),
            webinar_registration_id: params[5] === null ? null : Number(params[5]),
            downline_id: params[12] === null ? null : Number(params[12]),
            phone_key: String(params[6]),
            destination_phone: String(params[7]),
            destination_ref: params[8] === null ? null : String(params[8]),
            recipient_name: String(params[9]),
            payload: JSON.parse(String(params[10])),
            status: 'processing',
            provider: null,
            provider_message_id: null,
            attempts: 1,
            max_attempts: Number(params[11] || 5),
            scheduled_for: schedIso,
            expires_at: params[14] ? new Date(String(params[14])).toISOString() : null,
            next_attempt_at: isoNow(),
            locked_at: isoNow(),
            last_http_status: null,
            last_error_code: null,
            last_error_message: null,
            accepted_at: null,
            reconciled_at: null,
            cancelled_at: null,
            cancel_reason: null,
            created_at: isoNow(),
            updated_at: isoNow(),
          };
          jobs.push(job);
          return { rows: [job] as unknown as T[], rowCount: 1 };
        }
        if (
          (job.status === 'pending' && new Date(job.next_attempt_at).getTime() <= nowMs) ||
          (job.status === 'failed_retryable' && new Date(job.next_attempt_at).getTime() <= nowMs)
        ) {
          job.status = 'processing';
          job.attempts += 1;
          job.locked_at = isoNow();
          job.updated_at = isoNow();
          return { rows: [job] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // 8. Select existing job by key
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE job_key = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.job_key === String(params[0]));
        return { rows: job ? ([job] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }

      // 9. Update payload for DL participant count refresh
      if (/UPDATE whatsapp_outbound_jobs SET payload = \$2::jsonb, updated_at = NOW\(\) WHERE id = \$1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.payload = JSON.parse(String(params[1]));
          job.updated_at = isoNow();
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      // 10. Finalize job outcome after execution
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'accepted'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = params[1] ? String(params[1]) : job.provider;
          job.provider_message_id = params[2] ? String(params[2]) : job.provider_message_id;
          job.last_http_status = params[3] !== null ? Number(params[3]) : job.last_http_status;
          job.last_error_code = null;
          job.last_error_message = null;
          job.accepted_at = job.accepted_at || (params[4] ? String(params[4]) : isoNow());
          job.locked_at = null;
          job.updated_at = isoNow();
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = \$2/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = String(params[1]) as WhatsAppOutboundJobRow['status'];
          job.provider = params[2] ? String(params[2]) : job.provider;
          job.last_http_status = params[3] !== null ? Number(params[3]) : job.last_http_status;
          job.last_error_code = params[4] ? String(params[4]) : null;
          job.last_error_message = params[5] ? String(params[5]) : null;
          if (/next_attempt_at = COALESCE/i.test(text) && params[6]) {
            job.next_attempt_at = new Date(String(params[6])).toISOString();
          }
          job.locked_at = null;
          job.updated_at = isoNow();
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }

      // 11. Morning reminder checks
      if (
        /FROM whatsapp_outbound_jobs\s+WHERE phone_key = \$1\s+AND workflow = ANY\(\$2::text\[\]\)/i.test(
          text
        )
      ) {
        const pk = String(params[0]);
        const workflows = params[1] as string[];
        const istDateKey = String(params[2]);
        const found = jobs.find((j) => {
          if (j.phone_key !== pk || !workflows.includes(j.workflow)) return false;
          if (!['accepted', 'processing', 'uncertain_timeout'].includes(j.status)) return false;
          const p = parseJobPayload(j.payload);
          return p.sentIstDate === istDateKey || p.metadata?.istDateKey === istDateKey;
        });
        return { rows: found ? ([{ id: found.id }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }

      if (
        /FROM whatsapp_message_logs\s+WHERE phone_key = \$1\s+AND workflow = ANY\(\$2::text\[\]\)/i.test(
          text
        )
      ) {
        const pk = String(params[0]);
        const workflows = params[1] as string[];
        const istDateKey = String(params[2]);
        const found = logs.find(
          (l) =>
            l.phone_key === pk &&
            workflows.includes(String(l.workflow)) &&
            l.accepted === true &&
            l.sent_ist_date === istDateKey
        );
        return { rows: found ? ([{ id: found.id }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }

      // 12. Blocked prior nudge stage check
      if (
        /FROM whatsapp_outbound_jobs\s+WHERE lead_id = \$1\s+AND workflow = ANY\(\$2::text\[\]\)\s+AND status IN \('suppressed', 'dead_letter'\)/i.test(
          text
        )
      ) {
        const leadId = Number(params[0]);
        const workflows = params[1] as string[];
        const excludeId = Number(params[2]);
        const found = jobs.find(
          (j) =>
            j.lead_id === leadId &&
            workflows.includes(j.workflow) &&
            (j.status === 'suppressed' || j.status === 'dead_letter') &&
            j.id !== excludeId
        );
        return { rows: found ? ([{ id: found.id }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }

      // 13. Opt-out & consent checks
      if (/SELECT phone_key FROM whatsapp_opt_outs WHERE phone_key = \$1 AND is_opted_out = TRUE/i.test(text)) {
        const pk = String(params[0]);
        const hit = optOuts.get(pk)?.is_opted_out === true;
        return { rows: hit ? ([{ phone_key: pk }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }
      if (/SELECT phone_key FROM leads/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT id, booking_status, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed\s+FROM leads/i.test(text)) {
        const pk = String(params[0]);
        const match = leads
          .filter((l) => normalizePhoneKey(l.phone) === pk)
          .sort((a, b) => b.id - a.id)[0];
        return { rows: match ? ([match] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/FROM whatsapp_consents\s+WHERE phone_key = \$1/i.test(text)) {
        const pk = String(params[0]);
        const c = consents.get(pk);
        return { rows: c ? ([c] as unknown as T[]) : [], rowCount: c ? 1 : 0 };
      }
      if (/FROM whatsapp_opt_outs\s+WHERE phone_key = \$1/i.test(text)) {
        const pk = String(params[0]);
        const row = optOuts.get(pk);
        return {
          rows: row && row.is_opted_out ? ([row] as unknown as T[]) : [],
          rowCount: row && row.is_opted_out ? 1 : 0,
        };
      }
      if (/SELECT whatsapp_opt_out_at\s+FROM leads/i.test(text)) {
        const pk = String(params[0]);
        const match = leads
          .filter((l) => normalizePhoneKey(l.phone) === pk && (l.whatsapp_opt_out || l.whatsapp_suppressed))
          .sort((a, b) => b.id - a.id)[0];
        return {
          rows: match ? ([{ whatsapp_opt_out_at: match.whatsapp_opt_out_at }] as unknown as T[]) : [],
          rowCount: match ? 1 : 0,
        };
      }
      if (/SELECT whatsapp_opt_in, whatsapp_opt_out, COALESCE\(whatsapp_suppressed, FALSE\) AS whatsapp_suppressed\s+FROM leads/i.test(text)) {
        const pk = String(params[0]);
        const match = leads
          .filter((l) => normalizePhoneKey(l.phone) === pk)
          .sort((a, b) => b.id - a.id)[0];
        return { rows: match ? ([match] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/SELECT whatsapp_opt_in, whatsapp_consent_at, whatsapp_opt_out, whatsapp_suppressed\s+FROM leads/i.test(text)) {
        const pk = String(params[0]);
        const match = leads
          .filter((l) => normalizePhoneKey(l.phone) === pk)
          .sort((a, b) => b.id - a.id)[0];
        return { rows: match ? ([match] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/INSERT INTO whatsapp_opt_outs/i.test(text)) {
        const pk = String(params[0]);
        optOuts.set(pk, {
          is_opted_out: true,
          source: String(params[2] || 'STOP'),
          reason: String(params[3] || ''),
          opted_out_at: String(params[4] || isoNow()),
        });
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_opt_outs\s+SET is_opted_out = FALSE/i.test(text)) {
        const pk = String(params[1]);
        const row = optOuts.get(pk);
        if (row) row.is_opted_out = false;
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        const pk = String(params[0]);
        const existing = consents.get(pk);
        if (/suppressed = TRUE/i.test(text)) {
          consents.set(pk, {
            phone_key: pk,
            raw_phone: String(params[1] || pk),
            opt_in_status: false,
            consent_at: existing?.consent_at ?? null,
            consent_source: existing?.consent_source ?? null,
            consent_version: existing?.consent_version ?? null,
            consent_text: existing?.consent_text ?? null,
            opt_out_at: String(params[2] || isoNow()),
            suppressed: true,
            suppression_reason: String(params[3] || 'opt_out'),
            suppressed_at: String(params[2] || isoNow()),
          });
        } else {
          const optInVal = params[2] === undefined ? true : (params[2] as boolean | null);
          consents.set(pk, {
            phone_key: pk,
            raw_phone: String(params[1] || pk),
            opt_in_status: existing?.suppressed ? false : optInVal,
            consent_at: String(params[3] || isoNow()),
            consent_source: params[4] ? String(params[4]) : null,
            consent_version: params[5] ? String(params[5]) : null,
            consent_text: params[6] ? String(params[6]) : null,
            opt_out_at: existing?.opt_out_at ?? null,
            suppressed: existing?.suppressed ?? false,
            suppression_reason: existing?.suppression_reason ?? null,
            suppressed_at: existing?.suppressed_at ?? null,
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT whatsapp_opt_in, COALESCE\(whatsapp_opt_out, FALSE\) AS whatsapp_opt_out\s+FROM downlines/i.test(text)) {
        const pk = String(params[0]);
        const match = [...downlines]
          .filter((d) => normalizePhoneKey(d.whatsapp_phone) === pk)
          .sort((a, b) => Number(b.is_active) - Number(a.is_active) || b.id - a.id)[0];
        return {
          rows: match
            ? ([
                {
                  whatsapp_opt_in: match.whatsapp_opt_in ?? null,
                  whatsapp_opt_out: Boolean(match.whatsapp_opt_out),
                },
              ] as unknown as T[])
            : [],
          rowCount: match ? 1 : 0,
        };
      }
      if (/UPDATE downlines\s+SET whatsapp_opt_out = TRUE/i.test(text)) {
        const pk = String(params[1]);
        for (const d of downlines) {
          if (normalizePhoneKey(d.whatsapp_phone) === pk) {
            d.whatsapp_opt_out = true;
            d.whatsapp_opt_in = false;
            d.whatsapp_opt_out_at = d.whatsapp_opt_out_at || String(params[0] || isoNow());
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE downlines\s+SET whatsapp_opt_out = FALSE,\s+whatsapp_opt_in = TRUE/i.test(text)) {
        const pk = String(params[0]);
        for (const d of downlines) {
          if (normalizePhoneKey(d.whatsapp_phone) === pk) {
            d.whatsapp_opt_out = false;
            d.whatsapp_opt_in = true;
            d.whatsapp_opt_in_at = d.whatsapp_opt_in_at || String(params[1] || isoNow());
            d.whatsapp_consent_source = d.whatsapp_consent_source || 'inbound_whatsapp_start';
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE downlines\s+SET whatsapp_opt_in = TRUE/i.test(text)) {
        const id = Number(params[0]);
        const d = downlines.find((item) => item.id === id);
        if (d && !d.whatsapp_opt_out) {
          d.whatsapp_opt_in = true;
          d.whatsapp_opt_out = false;
          d.whatsapp_opt_in_at = d.whatsapp_opt_in_at || String(params[1] || isoNow());
          d.whatsapp_consent_source = String(params[2] || 'admin_verified_dl_opt_in');
          d.whatsapp_consent_version = String(params[3] || 'dl-v1-2026-12');
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (/UPDATE downlines\s+SET whatsapp_opt_in = FALSE/i.test(text)) {
        const id = Number(params[0]);
        const d = downlines.find((item) => item.id === id);
        if (d) {
          d.whatsapp_opt_in = false;
        }
        return { rows: [], rowCount: d ? 1 : 0 };
      }
      if (/SELECT\s+suppressed\s+FROM whatsapp_consents/i.test(text)) {
        const c = consents.get(String(params[0]));
        return { rows: c ? ([{ suppressed: c.suppressed }] as unknown as T[]) : [], rowCount: c ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET whatsapp_opt_out = TRUE/i.test(text)) {
        const pk = String(params[1]);
        for (const l of leads) {
          if (normalizePhoneKey(l.phone) === pk) {
            l.whatsapp_opt_out = true;
            l.whatsapp_opt_in = false;
            l.whatsapp_suppressed = true;
            l.whatsapp_opt_out_at = String(params[0] || isoNow());
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO whatsapp_message_logs/i.test(text)) {
        logs.push({
          id: nextLogId++,
          lead_id: params[0],
          downline_id: params[1],
          phone_key: params[2],
          workflow: params[3],
          provider: params[4],
          status: params[5],
          accepted: params[6],
          error_code: params[7],
          error_message: params[8],
          provider_message_id: params[9],
          sent_ist_date: params[10],
          created_at: isoNow(),
        });
        return { rows: [{ id: nextLogId - 1 }] as unknown as T[], rowCount: 1 };
      }

      // 14. Downlines & Lead reads/updates
      if (/SELECT id, COALESCE\(whatsapp_opt_out, FALSE\) AS whatsapp_opt_out FROM downlines WHERE id = \$1/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]));
        return {
          rows: (dl ? [{ id: dl.id, whatsapp_opt_out: Boolean(dl.whatsapp_opt_out) }] : []) as unknown as T[],
          rowCount: dl ? 1 : 0,
        };
      }
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE LIMIT 1/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([dl] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }
      if (/SELECT id, booking_status, created_at, nudge_anchor_at,[\s\S]*FROM leads/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return { rows: l ? ([l] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }
      if (/SELECT booking_status, booking_cancelled_at, appointment_start_at,[\s\S]*FROM leads/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return { rows: l ? ([l] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }
      if (/SELECT assigned_downline_id FROM leads WHERE id = \$1 LIMIT 1/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return {
          rows: l ? ([{ assigned_downline_id: l.assigned_downline_id }] as unknown as T[]) : [],
          rowCount: l ? 1 : 0,
        };
      }
      if (/UPDATE leads SET nudge_stage_sent = GREATEST/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.nudge_stage_sent = Math.max(l.nudge_stage_sent, Number(params[1] || 1));
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET dropoff_nudge_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.dropoff_nudge_sent = true;
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET last_morning_reminder_date = \$2/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l && params[1]) l.last_morning_reminder_date = String(params[1]);
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET last_morning_reminder_date = \$2/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        if (reg && params[1]) reg.last_morning_reminder_date = String(params[1]);
        return { rows: [], rowCount: reg ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_24h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.reminder_24h_sent = true;
          if (params[1]) l.last_morning_reminder_date = String(params[1]);
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_1h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) l.reminder_1h_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET nudge_cancelled_at = COALESCE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) l.nudge_cancelled_at = l.nudge_cancelled_at || isoNow();
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = 'lead',\s+booked_at = NULL/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.booking_status = 'lead';
          l.booked_at = null;
          l.appointment_start_at = null;
          l.booking_cancelled_at = isoNow();
          l.nudge_cancelled_at = l.nudge_cancelled_at || isoNow();
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = 'booked',\s+cal_booking_uid =/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[4]));
        if (l) {
          l.booking_status = 'booked';
          l.cal_booking_uid = String(params[0]) || l.cal_booking_uid;
          l.appointment_start_at = String(params[1]);
          l.appointment_join_url = String(params[2]) || l.appointment_join_url;
          l.booking_event_name = String(params[3]) || l.booking_event_name;
          l.booking_cancelled_at = null;
          l.reminder_24h_sent = false;
          l.reminder_1h_sent = false;
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = CASE\s+WHEN webinar_id = \$2[\s\S]*THEN 'lead'/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          if (l.webinar_id === String(params[1]) && l.booking_status === 'booked') {
            l.booking_status = 'lead';
            l.booking_cancelled_at = isoNow();
          }
          l.nudge_cancelled_at = l.nudge_cancelled_at || isoNow();
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }

      // 15. Webinar registrations queries
      if (
        /SELECT (?:wr\.)?id\s+FROM webinar_registrations(?:\s+wr[\s\S]*WHERE wr\.lead_id = \$1|\s+WHERE lead_id = \$1 AND COALESCE\(status, 'confirmed'\) (?:= 'confirmed'|IN \('confirmed', 'pending_schedule'\)))/i.test(
          text
        )
      ) {
        const lid = Number(params[0]);
        const hit = webinarRegs.find(
          (r) =>
            r.lead_id === lid &&
            r.status !== 'cancelled' &&
            !r.cancelled_at
        );
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }
      if (
        /SELECT COALESCE\(status, 'confirmed'\) AS status,[\s\S]*FROM webinar_registrations WHERE id = \$1/i.test(
          text
        )
      ) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([reg] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }
      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS remaining_at_start\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const targetStartMs = Date.parse(String(params[2]));
        const count = webinarRegs.filter((r) => {
          if (r.webinar_id !== webinarId || r.status !== 'confirmed' || r.cancelled_at) return false;
          if (Date.parse(r.webinar_start_utc) !== targetStartMs) return false;
          const lead = leads.find((l) => l.id === r.lead_id);
          return lead?.assigned_downline_id === dlId && !lead.booking_cancelled_at;
        }).length;
        return { rows: [{ remaining_at_start: count }] as unknown as T[], rowCount: 1 };
      }
      if (/WHERE downline_id = \$1\s+AND workflow = 'crestline_reminder_final_dl'\s+AND job_key = \$2/i.test(text)) {
        const dlId = Number(params[0]);
        const jobKey = String(params[1]);
        const ids: Array<{ id: number }> = [];
        for (const job of jobs) {
          if (
            job.downline_id === dlId &&
            job.workflow === 'crestline_reminder_final_dl' &&
            job.job_key === jobKey &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(job.status)
          ) {
            job.status = 'cancelled';
            job.cancelled_at = isoNow();
            job.cancel_reason = 'webinar_rescheduled';
            job.locked_at = null;
            ids.push({ id: job.id });
          }
        }
        return { rows: ids as unknown as T[], rowCount: ids.length };
      }
      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const count = webinarRegs.filter((r) => {
          if (r.webinar_id !== webinarId || r.status !== 'confirmed' || r.cancelled_at) return false;
          const lead = leads.find((l) => l.id === r.lead_id);
          return lead?.assigned_downline_id === dlId && !lead.booking_cancelled_at;
        }).length;
        return { rows: [{ count }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE webinar_registrations\s+SET status = 'cancelled'/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        if (!reg) return { rows: [], rowCount: 0 };
        reg.status = 'cancelled';
        reg.cancelled_at = reg.cancelled_at || isoNow();
        return {
          rows: [{ id: reg.id, lead_id: reg.lead_id, webinar_id: reg.webinar_id }] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/UPDATE webinar_registrations\s+SET webinar_title = \$2/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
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
      if (/UPDATE webinar_registrations SET reminder_24h_sent = TRUE/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        if (reg) {
          reg.reminder_24h_sent = true;
          if (params[1]) reg.last_morning_reminder_date = String(params[1]);
        }
        return { rows: [], rowCount: reg ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_1h_sent = TRUE/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        if (reg) reg.reminder_1h_sent = true;
        return { rows: [], rowCount: reg ? 1 : 0 };
      }

      // 16. Cron discovery queries
      if (/FROM leads\s+WHERE booking_status = 'lead'\s+AND nudge_cancelled_at IS NULL/i.test(text)) {
        const cutoff = nowMs - 30 * 60 * 1000;
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'lead' || l.nudge_cancelled_at || l.booking_cancelled_at) return false;
          if (l.nudge_stage_sent >= 3) return false;
          const anchor = new Date(l.nudge_anchor_at || l.created_at).getTime();
          if (anchor > cutoff) return false;
          const pk = normalizePhoneKey(l.phone);
          if (l.whatsapp_opt_in !== true || !pk || isPhoneOptedOut(pk)) return false;
          if (webinarRegs.some((r) => r.lead_id === l.id && r.status === 'confirmed' && !r.cancelled_at)) {
            return false;
          }
          if (jobs.some((j) => j.lead_id === l.id && ['suppressed', 'dead_letter'].includes(j.status))) {
            return false;
          }
          return true;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (
        /FROM leads\s+WHERE booking_status = 'booked'\s+AND booking_cancelled_at IS NULL(?:\s+AND webinar_id IS NULL)?\s+AND appointment_start_at > NOW\(\)/i.test(
          text
        )
      ) {
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'booked' || l.booking_cancelled_at || !l.appointment_start_at) {
            return false;
          }
          if (new Date(l.appointment_start_at).getTime() <= nowMs) return false;
          const pk = normalizePhoneKey(l.phone);
          if (l.whatsapp_opt_in !== true || !pk || isPhoneOptedOut(pk)) return false;
          return true;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (/FROM webinar_registrations wr\s+LEFT JOIN leads l ON l\.id = wr\.lead_id/i.test(text)) {
        const matched = webinarRegs
          .filter((r) => {
            if (r.status !== 'confirmed' || r.cancelled_at) return false;
            if (new Date(r.webinar_start_utc).getTime() <= nowMs) return false;
            const lead = leads.find((l) => l.id === r.lead_id);
            const pk = normalizePhoneKey(r.phone);
            if (!lead || lead.whatsapp_opt_in !== true || !pk || isPhoneOptedOut(pk)) return false;
            return true;
          })
          .map((r) => {
            const lead = leads.find((l) => l.id === r.lead_id)!;
            return {
              ...r,
              assigned_downline_id: lead.assigned_downline_id,
              whatsapp_opt_in: lead.whatsapp_opt_in,
              whatsapp_opt_out: lead.whatsapp_opt_out,
              whatsapp_suppressed: lead.whatsapp_suppressed,
              lead_whatsapp_opt_in: lead.whatsapp_opt_in,
              lead_whatsapp_opt_out: lead.whatsapp_opt_out,
              lead_whatsapp_suppressed: lead.whatsapp_suppressed,
              has_wa_opt_out: false,
              has_wa_consent_block: false,
              has_wa_consent_allow: lead.whatsapp_opt_in === true,
              has_wa_uncertain: false,
            };
          });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // 17. Lead capture & webhook dedup
      if (/SET LOCAL lock_timeout|pg_advisory_xact_lock/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text) || /active_bookings/i.test(text)) {
        return { rows: [], rowCount: 0 };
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
      if (/SELECT id(?:, status, last_error_code)? FROM whatsapp_outbound_jobs\s+WHERE[\s\S]*lead_id = \$1/i.test(text)) {
        const [lid, workflows, excludeId, phoneKey] = params as [
          number,
          string[],
          number,
          string | undefined,
        ];
        const hit = jobs.find(
          (j) =>
            (j.lead_id === lid ||
              (phoneKey !== undefined &&
                j.phone_key === phoneKey &&
                Date.parse(String(j.created_at)) >= nowMs - 72 * 60 * 60 * 1000)) &&
            workflows.includes(j.workflow) &&
            ['suppressed', 'dead_letter', 'uncertain_timeout'].includes(j.status) &&
            j.id !== excludeId
        );
        return {
          rows: hit
            ? ([{ id: hit.id, status: hit.status, last_error_code: hit.last_error_code }] as unknown as T[])
            : [],
          rowCount: hit ? 1 : 0,
        };
      }
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }
      if (/FROM leads l\s+WHERE l\.id = \$1\s+LIMIT 1/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (!l) return { rows: [], rowCount: 0 };
        const pk = normalizePhoneKey(l.phone);
        const c = consents.get(pk);
        return {
          rows: [
            {
              booking_status: l.booking_status,
              booking_cancelled_at: l.booking_cancelled_at,
              whatsapp_opt_in: l.whatsapp_opt_in,
              whatsapp_opt_out: l.whatsapp_opt_out,
              whatsapp_suppressed: l.whatsapp_suppressed,
              has_wa_opt_out: optOuts.has(pk),
              has_wa_consent_block: Boolean(c && (c.suppressed || c.opt_in_status === false)),
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/SELECT booking_status, attended_at, closed_at\s+FROM leads WHERE id = \$1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return {
          rows: lead
            ? ([
                {
                  booking_status: lead.booking_status,
                  attended_at: null,
                  closed_at: null,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }
      if (/SELECT booking_status, booking_cancelled_at FROM leads WHERE id = \$1/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return {
          rows: l ? ([{ booking_status: l.booking_status, booking_cancelled_at: l.booking_cancelled_at }] as unknown as T[]) : [],
          rowCount: l ? 1 : 0,
        };
      }
      if (/SELECT COALESCE\(status, 'confirmed'\) AS status, cancelled_at\s+FROM webinar_registrations WHERE id = \$1/i.test(text)) {
        const reg = webinarRegs.find((r) => r.id === Number(params[0]));
        return { rows: reg ? ([{ ...reg }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }
      if (/SELECT booking_status, booking_cancelled_at, webinar_id,/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return { rows: l ? ([l] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }
      if (/SELECT id, created_at, booking_status, nudge_anchor_at\s+FROM leads/i.test(text)) {
        const pk = String(params[0]);
        const match = leads
          .filter((l) => normalizePhoneKey(l.phone) === pk)
          .sort((a, b) => b.id - a.id)[0];
        return { rows: match ? ([match] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/INSERT INTO leads/i.test(text)) {
        const created = addLead({
          session_id: params[0] ? String(params[0]) : null,
          name: String(params[1]),
          phone: String(params[7]),
          email: params[8] ? String(params[8]) : null,
          ref_id: params[9] ? String(params[9]) : 'DIRECT',
          assigned_downline_id: params[12] === null ? null : Number(params[12]),
          whatsapp_opt_in: params[19] as boolean | null,
          whatsapp_consent_at: params[20] ? String(params[20]) : null,
          whatsapp_consent_source: params[21] ? String(params[21]) : null,
          whatsapp_opt_out: Boolean(params[24]),
          whatsapp_opt_out_at: params[25] ? String(params[25]) : null,
          whatsapp_suppressed: Boolean(params[26]),
          nudge_anchor_at: params[27] ? String(params[27]) : isoNow(),
        });
        return { rows: [{ id: created.id }] as unknown as T[], rowCount: 1 };
      }
      if (/INSERT INTO webhook_events/i.test(text)) {
        const key = `${String(params[0])}:${String(params[1])}`;
        if (webhookEvents.has(key)) {
          return { rows: [], rowCount: 0 };
        }
        const row = { id: nextWebhookId++, status: 'processing' };
        webhookEvents.set(key, row);
        return { rows: [row] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const id = Number(params[0]);
        const nextStatus = String(params[1]);
        for (const v of webhookEvents.values()) {
          if (v.id === id) v.status = nextStatus;
        }
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO (funnel_sessions|telemetry_events)/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT ref_id FROM whatsapp_referrals WHERE phone_key = \$1/i.test(text)) {
        const row = referrals.get(String(params[0]));
        return { rows: row ? ([{ ref_id: row.ref_id }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        const phone = String(params[0]);
        const refId = String(params[1]);
        const existing = referrals.get(phone);
        if (!existing) {
          referrals.set(phone, { id: nextReferralId++, phone, ref_id: refId });
        } else if (refId !== 'DIRECT') {
          existing.ref_id = refId;
        }
        return { rows: [referrals.get(phone)!] as unknown as T[], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in Phase 1 mock DB: ${text}`);
    },
  };

  return {
    runner,
    leads,
    downlines,
    webinarRegs,
    jobs,
    logs,
    optOuts,
    consents,
    addLead,
    addDownline,
    addWebinarReg,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
  };
}

function createPhase1WhatsAppEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
    WANOTIFIER_PAYLOAD_MODE: 'custom',
    WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://wn.example/funnel',
    WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://wn.example/nudge1',
    WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://wn.example/nudge2',
    WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://wn.example/nudge3',
    WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://wn.example/booking-lead',
    WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://wn.example/rem-booking',
    WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://wn.example/rem-event-day',
    WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://wn.example/rem-final-lead',
    ...extra,
  };
}

function createCapturingService(
  db: ReturnType<typeof createPhase1MockDb>,
  options: { timeoutNext?: boolean; failOnce?: boolean } = {}
) {
  const sentCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const telegramCalls: TelegramSendRequest[] = [];
  let remainingFailures = options.failOnce ? 2 : 0;
  let forceTimeout = Boolean(options.timeoutNext);

  const sendTelegramNotification = async (req: TelegramSendRequest) => {
    telegramCalls.push(req);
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
      providerMessageId: `tg_${telegramCalls.length}`,
      providerResponse: null,
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  const checkDownlineTelegramEligible = async (dl: DownlineRecord) => {
    const match = db.downlines.find((d) => d.id === dl.id && d.is_active);
    if (!match || match.whatsapp_opt_out || match.whatsapp_opt_in !== true) {
      return {
        allowed: false,
        reasonCode: match?.whatsapp_opt_out ? 'TELEGRAM_OPTED_OUT' : 'TELEGRAM_NOT_ACTIVATED',
        reasonMessage: 'DL Telegram not active or opted out',
      };
    }
    return {
      allowed: true,
      reasonCode: null,
      reasonMessage: null,
    };
  };

  const service = createWhatsAppService({
    getEnv: () => createPhase1WhatsAppEnv(),
    timeoutMs: 100,
    retryDelayMs: 1,
    maxAttempts: 2,
    checkOptOut: (phoneKey) => isWhatsAppPhoneOptedOut(phoneKey, db.runner),
    checkConsent: (phoneKey, reqExplicit) =>
      checkWhatsAppConsentAndSuppression(phoneKey, reqExplicit, db.runner, 'lead'),
    logAttempt: (entry) => logWhatsAppMessageAttempt(entry, db.runner),
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      if (forceTimeout) {
        forceTimeout = false;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        return new Response(JSON.stringify({ message: 'Transient 503' }), { status: 503 });
      }
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sentCalls.push({ url: String(url), body: parsedBody });
      return new Response(JSON.stringify({ id: `wamid_${sentCalls.length}`, status: 'accepted' }), {
        status: 200,
      });
    }) as typeof fetch,
  });

  return {
    service,
    sentCalls,
    telegramCalls,
    sendTelegramNotification,
    checkDownlineTelegramEligible,
    setTimeoutNext: (val: boolean) => {
      forceTimeout = val;
    },
  };
}

async function startTestServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

// =========================================================================
// A. NUDGES
// =========================================================================
describe('Phase 1 Section A: 3-stage Nudge sequence', () => {
  it('delivers Nudge 1 at 30m, Nudge 2 at 24h, and Nudge 3 at 48h independently without duplicating stages', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const lead = db.addLead({
      name: 'Riya Verma',
      phone: '9876543210',
      ref_id: '910000847301',
      nudge_anchor_at: '2026-12-18T10:00:00.000Z',
    });
    const { service, sentCalls } = createCapturingService(db);

    await scheduleLeadNudgeSequence(
      {
        id: lead.id,
        name: lead.name,
        phone: lead.phone,
        refId: lead.ref_id,
        anchorAt: lead.nudge_anchor_at!,
        whatsappOptIn: true,
      },
      { runner: db.runner, appUrl: 'https://crestline.example' }
    );

    assert.equal(db.jobs.filter((j) => j.status === 'pending').length, 3);

    // At T+15m: nothing due
    db.setNowMs(Date.parse('2026-12-18T10:15:00.000Z'));
    const res15 = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
      getAppUrl: () => 'https://crestline.example',
    });
    assert.equal(res15.nudges, 0);

    // At T+30m: Nudge 1 fires with [firstName, resumeUrl]
    db.setNowMs(Date.parse('2026-12-18T10:31:00.000Z'));
    const res30 = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
      getAppUrl: () => 'https://crestline.example',
    });
    assert.equal(res30.nudgeBreakdown.nudge1, 1);
    assert.equal(sentCalls[0].url, 'https://wn.example/nudge1');
    assert.equal((sentCalls[0].body.variables as Record<string, unknown>).firstName, 'Riya');
    assert.match(
      String((sentCalls[0].body.variables as Record<string, unknown>).resumeUrl),
      /ref=910000847301/
    );

    // At T+24h: Nudge 2 fires
    db.setNowMs(Date.parse('2026-12-19T10:05:00.000Z'));
    const res24h = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(res24h.nudgeBreakdown.nudge2, 1);
    assert.equal(sentCalls[1].url, 'https://wn.example/nudge2');

    // At T+48h: Nudge 3 fires
    db.setNowMs(Date.parse('2026-12-20T10:05:00.000Z'));
    const res48h = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(res48h.nudgeBreakdown.nudge3, 1);
    assert.equal(sentCalls[2].url, 'https://wn.example/nudge3');

    // Repeating cron at T+50h does not duplicate any stage
    db.setNowMs(Date.parse('2026-12-20T12:00:00.000Z'));
    const resRepeat = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(resRepeat.nudges, 0);
    assert.equal(sentCalls.length, 3);
  });

  it('cancels all pending Nudges immediately when a booking is confirmed and stops future stages', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const dl = db.addDownline({ whatsapp_phone: '9822223333' });
    const lead = db.addLead({
      name: 'Kabir Mehta',
      phone: '9811112222',
      assigned_downline_id: dl.id,
      nudge_anchor_at: '2026-12-18T10:00:00.000Z',
    });
    const { service, sentCalls, sendTelegramNotification, checkDownlineTelegramEligible } =
      createCapturingService(db);

    await scheduleLeadNudgeSequence(
      {
        id: lead.id,
        name: lead.name,
        phone: lead.phone,
        anchorAt: lead.nudge_anchor_at!,
        whatsappOptIn: true,
      },
      { runner: db.runner }
    );

    lead.booking_status = 'booked';
    lead.appointment_start_at = '2026-12-18T15:30:00.000Z';
    const bookingRes = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: dl.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: lead.appointment_start_at,
        leadJoinUrl: 'https://cal.id/priya/room1',
        bookingRef: 'CAL-BK-1',
        bookingKeySuffix: 'cal:BK-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );

    assert.equal(bookingRes.nudgesCancelled, 3);
    assert.equal(bookingRes.leadConfirmed, true);
    assert.equal(bookingRes.dlConfirmed, true);
    assert.ok(
      db.jobs
        .filter((j) => j.workflow.startsWith('crestline_nudge_'))
        .every((j) => j.status === 'cancelled')
    );

    db.setNowMs(Date.parse('2026-12-19T12:00:00.000Z'));
    const cronRes = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(cronRes.nudges, 0);
    assert.equal(sentCalls.filter((c) => c.url.includes('/nudge')).length, 0);
  });

  it('preserves original qualifying timestamp across repeated submissions and skips superseded/stale nudges', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const app = express();
    app.use(express.json());
    const { service } = createCapturingService(db);

    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        recordConsent: (input, runner) => recordLeadConsentAtCapture(input, runner ?? db.runner),
        withTransaction: async (fn) => fn(db.runner),
        lookupExistingNudgeAnchor: async (pk) => {
          const hit = db.leads.find(
            (l) =>
              normalizePhoneKey(l.phone) === pk &&
              l.booking_status === 'lead' &&
              !l.nudge_cancelled_at &&
              !l.booking_cancelled_at
          );
          return hit ? hit.nudge_anchor_at || hit.created_at : null;
        },
        scheduleNudges: (leadInput) => scheduleLeadNudgeSequence(leadInput, { runner: db.runner }),
      })
    );

    const server = await startTestServer(app);
    try {
      const payload = {
        name: 'Sneha Patil',
        phone: '9877776666',
        city: 'Pune',
        age: '27',
        gender: 'Female',
        whatsapp_opt_in: true,
      };
      const first = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(first.status, 201);
      const originalAnchor = db.leads[0].nudge_anchor_at;

      db.advanceMs(20 * 3600 * 1000);
      const second = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(second.status, 201);
      assert.equal(db.leads[1].nudge_anchor_at, originalAnchor);
    } finally {
      await server.close();
    }

    const anchorMs = Date.parse('2026-12-10T10:00:00.000Z');
    const due25h = evaluateDueNudgeStage(anchorMs, anchorMs + 25 * 3600 * 1000, 0);
    assert.equal(due25h.kind, 'due');
    if (due25h.kind === 'due') {
      assert.equal(due25h.stageDef.workflow, 'crestline_nudge_02_interest');
    }
    const expired75h = evaluateDueNudgeStage(anchorMs, anchorMs + 75 * 3600 * 1000, 0);
    assert.equal(expired75h.kind, 'expired');
  });

  it('STOP immediately cancels pending Marketing Nudges and enforces Lead-only 8-workflow WhatsApp registry', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const lead = db.addLead({
      name: 'Nikhil Rao',
      phone: '9855544433',
      nudge_anchor_at: '2026-12-18T10:00:00.000Z',
    });
    const { service, sentCalls } = createCapturingService(db);

    await scheduleLeadNudgeSequence(
      {
        id: lead.id,
        name: lead.name,
        phone: lead.phone,
        anchorAt: lead.nudge_anchor_at!,
        whatsappOptIn: true,
      },
      { runner: db.runner }
    );

    const secret = 'test-webhook-secret';
    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*' }),
      createWaNotifierWebhookHandler({
        getWebhookSecret: () => secret,
        claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
        updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
        upsertWhatsAppReferral: (phone, ref) => upsertWhatsAppReferral(phone, ref, db.runner),
        findWhatsAppReferralByPhone: (phone) => findWhatsAppReferralByPhone(phone, db.runner),
        recordOptOut: (rawPhone, source, reason) =>
          recordWhatsAppOptOut(rawPhone, source, reason, db.runner),
        clearOptOut: (rawPhone) => clearWhatsAppOptOut(rawPhone, db.runner),
        suppressPendingJobs: (rawPhone, reason) =>
          suppressPendingJobsForPhone(rawPhone, reason, db.runner),
        syncContactSubscription: (rawPhone, subscriptionStatus, eventType) =>
          syncProviderContactSubscription(rawPhone, subscriptionStatus, eventType, db.runner),
        sendWhatsAppNotification: service.sendNotification,
      })
    );
    const server = await startTestServer(app);
    try {
      const body = JSON.stringify({
        event: 'message.received',
        phone: '919855544433',
        message: 'STOP',
        message_id: 'stop-1',
      });
      const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
      const res = await fetch(`${server.baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-notifier-signature': sig },
        body,
      });
      assert.equal(res.status, 200);
    } finally {
      await server.close();
    }

    assert.ok(db.jobs.every((j) => j.status === 'suppressed'));

    db.setNowMs(Date.parse('2026-12-18T11:00:00.000Z'));
    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(sentCalls.length, 0);

    // Lead WhatsApp core registry contains strictly 8 workflows; DL core workflows belong to Telegram only
    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    assert.equal(DOWNLINE_TELEGRAM_WORKFLOWS.length, 3);
    // 8 core Lead WA + 1 conversion WA + 3 core DL TG + 2 conversion DL TG = 14
    assert.equal(ALL_NOTIFICATION_WORKFLOWS.length, 14);
    for (const wf of REQUIRED_LEAD_WHATSAPP_WORKFLOWS) {
      assert.equal(getNotificationChannelForWorkflow(wf), 'whatsapp');
    }
    for (const wf of DOWNLINE_TELEGRAM_WORKFLOWS) {
      assert.equal(getNotificationChannelForWorkflow(wf), 'telegram');
      assert.equal(isDownlineTelegramWorkflowId(wf), true);
    }
  });
});

// =========================================================================
// B. BOOKING CONFIRMATION & DL ISOLATION
// =========================================================================
describe('Phase 1 Section B: Booking confirmation, DL isolation, Cal ID vs Webinar.gg', () => {
  it('sends separate Lead and responsible DL confirmations without broadcasting, distinguishing Cal ID vs Webinar.gg', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const dl1 = db.addDownline({ member_name: 'Priya DL', whatsapp_phone: '9800001111' });
    const dl2 = db.addDownline({ member_name: 'Other Unrelated DL', whatsapp_phone: '9800009999' });
    const lead = db.addLead({
      name: 'Meera Kapoor',
      phone: '9812345678',
      email: 'meera@example.com',
      assigned_downline_id: dl1.id,
      booking_status: 'booked',
    });
    const { service, sentCalls, telegramCalls, sendTelegramNotification, checkDownlineTelegramEligible } =
      createCapturingService(db);

    const calOut = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: dl1.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-20T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/priya/session-abc',
        bookingRef: 'CAL-abc',
        bookingKeySuffix: 'cal:abc',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );

    assert.equal(calOut.leadConfirmed, true);
    assert.equal(calOut.dlConfirmed, true);
    assert.equal(sentCalls.length, 1);
    assert.equal(telegramCalls.length, 1);

    const leadCall = sentCalls.find((c) => c.url === 'https://wn.example/booking-lead')!;
    const dlCall = telegramCalls.find((c) => c.workflow === 'crestline_booking_confirmation_dl')!;
    assert.equal((leadCall.body.recipient as Record<string, unknown>).whatsapp_number, '+919812345678');
    assert.equal(
      (leadCall.body.variables as Record<string, unknown>).venueOrMode,
      'In-person — Unit 103, Ackruti Star, MIDC Central Road, Andheri East, Mumbai 400093'
    );
    assert.equal(
      (leadCall.body.variables as Record<string, unknown>).joinUrl,
      'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5'
    );
    assert.equal(dlCall.downlineId, dl1.id);
    assert.equal(dlCall.variables.participantEmail, 'meera@example.com');
    assert.equal(dlCall.variables.bookingRef, 'CAL-abc');
    assert.equal(
      telegramCalls.some((c) => c.downlineId === dl2.id),
      false
    );

    // Repeating same Cal ID booking suffix must deduplicate via idempotency key
    const dupOut = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: dl1.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-20T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/priya/session-abc',
        bookingRef: 'CAL-abc',
        bookingKeySuffix: 'cal:abc',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(dupOut.leadConfirmed, false);
    assert.equal(dupOut.dlConfirmed, false);
    assert.equal(sentCalls.length, 1);
    assert.equal(telegramCalls.length, 1);

    // Webinar.gg registration confirmation strips one-time token from DL 60-min reminder URL
    db.webinarRegs.push({
      id: 99,
      lead_id: lead.id,
      webinar_id: 'w1',
      webinar_title: 'Crestline Live Briefing',
      webinar_start_utc: '2026-12-21T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/w1?token=secret-user-token',
      email: lead.email || 'meera@example.com',
      phone: lead.phone,
      full_name: lead.name,
      status: 'confirmed',
      cancelled_at: null,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
      last_morning_reminder_date: null,
      created_at: db.getNowMs() ? new Date(db.getNowMs()).toISOString() : '2026-12-18T10:00:00.000Z',
    });
    const webOut = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl1.id,
        eventName: 'Crestline Live Briefing',
        eventStartUtc: '2026-12-21T13:30:00.000Z',
        leadJoinUrl: 'https://webinar.gg/room/w1?token=secret-user-token',
        bookingRef: 'WEB-reg-1',
        bookingKeySuffix: 'webinar:reg-1',
        webinarRegistrationId: 99,
        webinarId: 'w1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(webOut.leadConfirmed, true);
    const webLeadCall = sentCalls.find(
      (c) =>
        c.url === 'https://wn.example/booking-lead' &&
        String((c.body.variables as Record<string, unknown>).venueOrMode) ===
          'Live Online Webinar (Webinar.gg)'
    );
    assert.ok(webLeadCall);
    assert.equal(
      (webLeadCall.body.variables as Record<string, unknown>).joinUrl,
      'https://webinar.gg/room/w1?token=secret-user-token'
    );
    const dlFinalJob = db.jobs.find(
      (j) => j.workflow === 'crestline_reminder_final_dl' && j.job_key.includes(':webinar:w1:')
    );
    assert.ok(dlFinalJob);
    const dlFinalVars = parseJobPayload(dlFinalJob.payload).variables;
    assert.equal(dlFinalVars.joinUrl, 'https://webinar.gg/room/w1');
  });

  it('handles missing or invalid DL safely without failing Lead confirmation or picking an arbitrary DL', async () => {
    const db = createPhase1MockDb();
    db.addDownline({ member_name: 'Random Inactive DL', whatsapp_phone: '9800008888', is_active: false });
    const badPhoneDl = db.addDownline({ member_name: 'Bad Phone DL', whatsapp_phone: '12345', is_active: true });
    const lead = db.addLead({ name: 'Arjun Nair', phone: '9822334455', assigned_downline_id: null, booking_status: 'booked' });
    const { service, sentCalls } = createCapturingService(db);

    const outMissing = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: null,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-20T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/rajiv/1on1',
        bookingRef: 'CAL-NO-DL',
        bookingKeySuffix: 'cal:no-dl',
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );
    assert.equal(outMissing.leadConfirmed, true);
    assert.equal(outMissing.dlConfirmed, false);
    assert.equal(sentCalls.length, 1);

    const outBadPhone = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: badPhoneDl.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-20T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/rajiv/1on1',
        bookingRef: 'CAL-BAD-DL',
        bookingKeySuffix: 'cal:bad-dl',
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );
    assert.equal(outBadPhone.dlConfirmed, false);
  });

  it('checks Lead consent and DL opt-out independently on Webinar.gg registration', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const dl = db.addDownline({ member_name: 'Vikram DL', whatsapp_phone: '9833334444' });
    const uncheckedLead = db.addLead({
      name: 'Unchecked Consent Lead',
      phone: '9844445555',
      email: 'unchecked@example.com',
      assigned_downline_id: dl.id,
      whatsapp_opt_in: false,
      booking_status: 'booked',
    });
    const reg = db.addWebinarReg({
      lead_id: uncheckedLead.id,
      webinar_id: 'occ-1',
      webinar_title: 'Dec 21 7 PM IST',
      webinar_start_utc: '2026-12-21T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/occ-1?token=leadtok',
      phone: uncheckedLead.phone,
      email: uncheckedLead.email,
      full_name: uncheckedLead.name,
    });
    const { service, sentCalls, telegramCalls, sendTelegramNotification, checkDownlineTelegramEligible } =
      createCapturingService(db);

    const outLeadNoConsent = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: uncheckedLead,
        downlineId: dl.id,
        eventName: reg.webinar_title,
        eventStartUtc: reg.webinar_start_utc,
        leadJoinUrl: reg.webinar_url,
        bookingRef: `WEB-${reg.id}`,
        bookingKeySuffix: `web:${reg.id}`,
        webinarRegistrationId: reg.id,
        webinarId: 'occ-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(outLeadNoConsent.leadConfirmed, false);
    assert.equal(outLeadNoConsent.dlConfirmed, true);
    assert.equal(sentCalls.some((c) => c.url === 'https://wn.example/booking-lead'), false);
    assert.equal(telegramCalls.some((c) => c.workflow === 'crestline_booking_confirmation_dl'), true);

    // Conversely, if DL opted out via STOP, consented Lead still gets confirmation while DL is suppressed
    dl.whatsapp_opt_out = true;
    const consentedLead = db.addLead({
      name: 'Consented Lead',
      phone: '9844446666',
      email: 'yes@example.com',
      assigned_downline_id: dl.id,
      whatsapp_opt_in: true,
      booking_status: 'booked',
    });
    const reg2 = db.addWebinarReg({
      lead_id: consentedLead.id,
      webinar_id: 'occ-1',
      webinar_title: 'Dec 21 7 PM IST',
      webinar_start_utc: '2026-12-21T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/occ-1?token=leadtok2',
      phone: consentedLead.phone,
      email: consentedLead.email,
      full_name: consentedLead.name,
    });
    sentCalls.length = 0;
    telegramCalls.length = 0;
    const outDlOptedOut = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: consentedLead,
        downlineId: dl.id,
        eventName: reg2.webinar_title,
        eventStartUtc: reg2.webinar_start_utc,
        leadJoinUrl: reg2.webinar_url,
        bookingRef: `WEB-${reg2.id}`,
        bookingKeySuffix: `web:${reg2.id}`,
        webinarRegistrationId: reg2.id,
        webinarId: 'occ-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(outDlOptedOut.leadConfirmed, true);
    assert.equal(outDlOptedOut.dlConfirmed, false);
    assert.equal(sentCalls.some((c) => c.url === 'https://wn.example/booking-lead'), true);
    assert.equal(telegramCalls.length, 0);
  });

  it('requires independent DL consent: active DL without DL opt-in stays suppressed and never borrows Lead consent', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    // DL is active in roster, but has NO recorded WhatsApp consent (whatsapp_opt_in: null)
    const unconsentedDl = db.addDownline({
      member_name: 'Unconsented DL',
      whatsapp_phone: '9833339999',
      is_active: true,
      whatsapp_opt_in: null,
    });
    const consentedLead = db.addLead({
      name: 'Opted In Lead',
      phone: '9811119999',
      email: 'lead@example.com',
      assigned_downline_id: unconsentedDl.id,
      whatsapp_opt_in: true,
      booking_status: 'booked',
    });
    const { service, sentCalls, telegramCalls, sendTelegramNotification, checkDownlineTelegramEligible } =
      createCapturingService(db);

    // 1. Booking with active but unconsented DL -> Lead confirmed, DL suppressed!
    const bookingOut = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead: consentedLead,
        downlineId: unconsentedDl.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-18T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/priya/dl-consent-test',
        bookingRef: 'CAL-DLC-1',
        bookingKeySuffix: 'cal:dlc-1',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(bookingOut.leadConfirmed, true);
    assert.equal(bookingOut.dlConfirmed, false);
    assert.equal(sentCalls.some((c) => c.url === 'https://wn.example/booking-lead'), true);
    assert.equal(telegramCalls.length, 0);

    // Direct DL notification attempts via WhatsApp service are structurally rejected with CHANNEL_MISMATCH
    const directDlAlert = await service.sendNotification({
      workflow: 'downline_lead_alert' as unknown as Parameters<typeof service.sendNotification>[0]['workflow'],
      destinationPhone: unconsentedDl.whatsapp_phone,
      variables: { leadName: 'Test', age: '28', location: 'Mumbai' } as unknown as Parameters<
        typeof service.sendNotification
      >[0]['variables'],
    });
    assert.equal(directDlAlert.accepted, false);
    assert.equal(directDlAlert.errorCode, 'CHANNEL_MISMATCH');

    const directDlFinal = await service.sendNotification({
      workflow: 'crestline_reminder_final_dl' as unknown as Parameters<typeof service.sendNotification>[0]['workflow'],
      destinationPhone: unconsentedDl.whatsapp_phone,
      variables: {
        eventDate: '18 Dec 2026',
        eventTime: '7:00 PM IST',
        participantCount: '1',
        joinUrl: 'https://cal.id/priya/dl-consent-test',
      } as unknown as Parameters<typeof service.sendNotification>[0]['variables'],
    });
    assert.equal(directDlFinal.accepted, false);
    assert.equal(directDlFinal.errorCode, 'CHANNEL_MISMATCH');

    // 2. Even if someone enters the DL's phone in web_lead_form, Lead web form consent NEVER substitutes for DL WhatsApp consent
    const samePhoneLead = db.addLead({
      name: 'Self Form Test',
      phone: '9833338888',
      whatsapp_opt_in: true,
      whatsapp_consent_source: 'web_lead_form',
    });
    const samePhoneDl = db.addDownline({
      member_name: 'Same Phone DL',
      whatsapp_phone: '9833338888',
      is_active: true,
      whatsapp_opt_in: null,
    });
    const borrowedCheck = await checkWhatsAppConsentAndSuppression(
      samePhoneDl.whatsapp_phone,
      true,
      db.runner,
      'downline'
    );
    assert.equal(borrowedCheck.allowed, false);
    assert.equal(borrowedCheck.reasonCode, 'MISSING_WHATSAPP_CONSENT');
    const ownLeadCheck = await checkWhatsAppConsentAndSuppression(
      samePhoneLead.phone,
      true,
      db.runner,
      'lead'
    );
    assert.equal(ownLeadCheck.allowed, true);

    // 3. Lead STOP never touches DL WhatsApp/Telegram state, and deprecated recordDownlineConsent does not write WhatsApp consent tables
    const dlConsentRes = await recordDownlineConsent(
      {
        downlineId: unconsentedDl.id,
        rawPhone: unconsentedDl.whatsapp_phone,
        optInRequested: true,
        consentSource: 'admin_verified_dl_opt_in',
      },
      db.runner
    );
    assert.equal(dlConsentRes.effectiveOptIn, true);
    assert.equal(dlConsentRes.suppressed, false);
    assert.equal(db.consents.has(normalizePhoneKey(unconsentedDl.whatsapp_phone)), false);

    await recordWhatsAppOptOut(consentedLead.phone, 'inbound_keyword', 'STOP', db.runner);
    sentCalls.length = 0;
    telegramCalls.length = 0;
    const postLeadStopOut = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead: { ...consentedLead, whatsapp_opt_out: true, whatsapp_suppressed: true },
        downlineId: unconsentedDl.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-19T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/priya/dl-consent-test-2',
        bookingRef: 'CAL-DLC-2',
        bookingKeySuffix: 'cal:dlc-2',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    assert.equal(postLeadStopOut.leadConfirmed, false);
    assert.equal(postLeadStopOut.dlConfirmed, true);
    assert.equal(sentCalls.some((c) => c.url === 'https://wn.example/booking-lead'), false);
    assert.equal(telegramCalls.some((c) => c.workflow === 'crestline_booking_confirmation_dl'), true);

    // 4. Lead STOP sharing the same phone number never sets downlines.whatsapp_opt_out; explicit DL opt-out blocks override
    await recordWhatsAppOptOut(samePhoneDl.whatsapp_phone, 'inbound_keyword', 'STOP', db.runner);
    assert.equal(samePhoneDl.whatsapp_opt_out, false);
    unconsentedDl.whatsapp_opt_out = true;
    const blockedOverride = await recordDownlineConsent(
      {
        downlineId: unconsentedDl.id,
        rawPhone: unconsentedDl.whatsapp_phone,
        optInRequested: true,
      },
      db.runner
    );
    assert.equal(blockedOverride.suppressed, true);
    assert.equal(blockedOverride.effectiveOptIn, false);
  });
});

// =========================================================================
// C. REMINDERS, IST BOUNDARIES, RESCHEDULING & CANCELLATION
// =========================================================================
describe('Phase 1 Section C: Morning, alternate-day, event-day & 60-min reminders', () => {
  it('computes exact IST reminder schedules across D=0..D=5, late-night bookings, and midnight crossings', () => {
    const planD4 = computeBookingReminderPlan({
      bookedAtUtc: '2026-12-18T04:30:00.000Z',
      eventStartUtc: '2026-12-22T13:30:00.000Z',
    });
    assert.equal(planD4.calendarDaysBefore, 4);
    assert.deepEqual(
      planD4.morningReminders.map((r: { workflow: string; istDateKey: string }) => [r.workflow, r.istDateKey]),
      [
        ['crestline_reminder_booking', '2026-12-19'],
        ['crestline_reminder_booking', '2026-12-21'],
      ]
    );
    assert.equal(planD4.final60m?.scheduledForUtc.toISOString(), '2026-12-22T12:30:00.000Z');

    const planD5 = computeBookingReminderPlan({
      bookedAtUtc: '2026-12-18T04:30:00.000Z',
      eventStartUtc: '2026-12-23T13:30:00.000Z',
    });
    assert.deepEqual(
      planD5.morningReminders.map((r: { workflow: string; istDateKey: string }) => [r.workflow, r.istDateKey]),
      [
        ['crestline_reminder_booking', '2026-12-19'],
        ['crestline_reminder_booking', '2026-12-21'],
        ['crestline_reminder_event_day', '2026-12-23'],
      ]
    );

    const planMidnight = computeBookingReminderPlan({
      bookedAtUtc: '2026-12-18T18:00:00.000Z',
      eventStartUtc: '2026-12-20T19:00:00.000Z',
    });
    assert.equal(planMidnight.bookingDateKey, '2026-12-18');
    assert.equal(planMidnight.eventDateKey, '2026-12-21');
    assert.deepEqual(
      planMidnight.morningReminders.map((r: { workflow: string; istDateKey: string }) => [r.workflow, r.istDateKey]),
      [['crestline_reminder_booking', '2026-12-19']]
    );

    const planSameDayAfter9 = computeBookingReminderPlan({
      bookedAtUtc: '2026-12-18T05:00:00.000Z',
      eventStartUtc: '2026-12-18T13:30:00.000Z',
    });
    assert.equal(planSameDayAfter9.morningReminders.length, 0);
    assert.equal(planSameDayAfter9.final60m?.scheduledForUtc.toISOString(), '2026-12-18T12:30:00.000Z');
  });

  it('prevents sending more than one morning reminder per Lead on the same IST day across bookings', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T04:30:00.000Z')); // Dec 18 10:00 IST
    const dl = db.addDownline({ whatsapp_phone: '9866660000' });
    const lead = db.addLead({ name: 'Multi Booked Lead', phone: '9855511122', assigned_downline_id: dl.id });
    const reg = db.addWebinarReg({
      lead_id: lead.id,
      webinar_id: 'w-dup-morning',
      webinar_start_utc: '2026-12-20T13:30:00.000Z', // Dec 20 19:00 IST
      webinar_url: 'https://webinar.gg/room/w-dup-morning?token=t1',
      phone: lead.phone,
      full_name: lead.name,
    });
    lead.booking_status = 'booked';
    lead.appointment_start_at = '2026-12-20T15:30:00.000Z';

    const { service, sentCalls } = createCapturingService(db);

    await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: dl.id,
        eventName: 'Call',
        eventStartUtc: lead.appointment_start_at,
        leadJoinUrl: 'https://cal.id/x/1',
        bookingRef: 'CAL-D1',
        bookingKeySuffix: 'cal:d1',
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );
    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead,
        downlineId: dl.id,
        eventName: 'Webinar',
        eventStartUtc: reg.webinar_start_utc,
        leadJoinUrl: reg.webinar_url,
        bookingRef: 'WEB-D1',
        bookingKeySuffix: 'web:d1',
        webinarRegistrationId: reg.id,
        webinarId: reg.webinar_id,
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );

    sentCalls.length = 0;
    // Dec 20 09:05 IST -> both bookings scheduled crestline_reminder_event_day, only 1 may send!
    db.setNowMs(Date.parse('2026-12-20T03:35:00.000Z'));
    const cronRes = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(cronRes.reminderBreakdown.eventDayMorning, 1);
    assert.equal(sentCalls.filter((c) => c.url === 'https://wn.example/rem-event-day').length, 1);
  });

  it('dispatches final 60-min Lead and DL reminders with live Webinar participant count and zero PII on DL', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T05:00:00.000Z'));
    const dl = db.addDownline({ member_name: 'Sonal DL', whatsapp_phone: '9866667777' });
    const lead1 = db.addLead({ name: 'Lead One', phone: '9810000001', email: 'one@example.com', assigned_downline_id: dl.id });
    const lead2 = db.addLead({ name: 'Lead Two', phone: '9810000002', email: 'two@example.com', assigned_downline_id: dl.id });
    const reg1 = db.addWebinarReg({
      lead_id: lead1.id,
      webinar_id: 'web-dl-count',
      webinar_start_utc: '2026-12-18T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/web-dl-count?token=t1',
      phone: lead1.phone,
      full_name: lead1.name,
    });
    const reg2 = db.addWebinarReg({
      lead_id: lead2.id,
      webinar_id: 'web-dl-count',
      webinar_start_utc: '2026-12-18T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/web-dl-count?token=t2',
      phone: lead2.phone,
      full_name: lead2.name,
    });
    const { service, sentCalls, telegramCalls, sendTelegramNotification, checkDownlineTelegramEligible } =
      createCapturingService(db);

    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: lead1,
        downlineId: dl.id,
        eventName: 'Crestline Briefing',
        eventStartUtc: reg1.webinar_start_utc,
        leadJoinUrl: reg1.webinar_url,
        bookingRef: `WEB-${reg1.id}`,
        bookingKeySuffix: `web:${reg1.id}`,
        webinarRegistrationId: reg1.id,
        webinarId: 'web-dl-count',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );
    await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: lead2,
        downlineId: dl.id,
        eventName: 'Crestline Briefing',
        eventStartUtc: reg2.webinar_start_utc,
        leadJoinUrl: reg2.webinar_url,
        bookingRef: `WEB-${reg2.id}`,
        bookingKeySuffix: `web:${reg2.id}`,
        webinarRegistrationId: reg2.id,
        webinarId: 'web-dl-count',
      },
      {
        runner: db.runner,
        sendWhatsAppNotification: service.sendNotification,
        sendTelegramNotification,
        checkDownlineTelegramEligible,
        getNowMs: db.getNowMs,
      }
    );

    sentCalls.length = 0;
    telegramCalls.length = 0;
    db.setNowMs(Date.parse('2026-12-18T12:35:00.000Z'));
    const cronRes = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      sendTelegramNotification,
      checkDownlineTelegramEligible,
      getNowMs: db.getNowMs,
    });

    assert.equal(cronRes.reminderBreakdown.finalLead, 2);
    assert.equal(cronRes.reminderBreakdown.finalDl, 1);

    const dlFinalCall = telegramCalls.find((c) => c.workflow === 'crestline_reminder_final_dl')!;
    const dlData = dlFinalCall.variables;
    assert.deepEqual(Object.keys(dlData), ['eventDate', 'eventTime', 'participantCount', 'joinUrl']);
    assert.equal(dlData.participantCount, '2');
    assert.equal(dlData.joinUrl, 'https://webinar.gg/room/web-dl-count');
  });

  it('reconciles reminders cleanly on event rescheduling and event cancellation (Cal ID & Webinar.gg)', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T04:30:00.000Z'));
    const dl = db.addDownline({ whatsapp_phone: '9877711122' });
    const lead = db.addLead({
      name: 'Karan Johar',
      phone: '9899988877',
      assigned_downline_id: dl.id,
      booking_status: 'booked',
      appointment_start_at: '2026-12-20T13:30:00.000Z',
    });
    const { service, sentCalls } = createCapturingService(db);

    await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead,
        downlineId: dl.id,
        eventName: 'Personal 1-on-1 Call',
        eventStartUtc: '2026-12-20T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/priya/slot-old',
        bookingRef: 'CAL-R1',
        bookingKeySuffix: 'cal:R1',
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );

    const resched = await rescheduleCalIdBookingAndReminders(
      {
        lead,
        downlineId: dl.id,
        calBookingUid: 'R1',
        newStartUtc: '2026-12-24T13:30:00.000Z',
        newJoinUrl: 'https://cal.id/priya/slot-new',
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );
    assert.ok(resched.cancelledJobs >= 2);
    assert.ok(resched.scheduledJobs >= 3);

    const cancelled = await cancelCalIdBookingAndReminders(
      { leadId: lead.id, reason: 'user_cancelled' },
      db.runner
    );
    assert.ok(cancelled.cancelledJobs >= 3);

    const leadWeb = db.addLead({ name: 'Web Lead', phone: '9811100022', assigned_downline_id: dl.id });
    const reg = db.addWebinarReg({
      lead_id: leadWeb.id,
      webinar_id: 'w-webhook-1',
      webinar_start_utc: '2026-12-22T13:30:00.000Z',
      webinar_url: 'https://webinar.gg/room/w-webhook-1?token=tok',
      phone: leadWeb.phone,
      full_name: leadWeb.name,
    });
    await rescheduleWebinarRegistrationAndReminders(
      {
        registrationId: reg.id,
        lead: leadWeb,
        downlineId: dl.id,
        webinarId: reg.webinar_id,
        webinarTitle: reg.webinar_title,
        newStartUtc: '2026-12-25T13:30:00.000Z',
        newLeadJoinUrl: reg.webinar_url,
      },
      { runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }
    );
    await cancelWebinarRegistrationAndReminders(
      { registrationId: reg.id, reason: 'cancelled_by_host' },
      db.runner
    );
    assert.equal(
      db.jobs.some(
        (j) =>
          j.webinar_registration_id === reg.id &&
          (j.status === 'pending' || j.status === 'failed_retryable')
      ),
      false
    );
    assert.ok(sentCalls.length >= 2);
  });
});

// =========================================================================
// D. RELIABILITY (CONCURRENCY, RESTART RECOVERY, TIMEOUTS, RETRIES)
// =========================================================================
describe('Phase 1 Section D: Concurrency, restart recovery, timeout safety & retry handling', () => {
  it('prevents duplicate sends under concurrent cron runs, recovers crashed jobs, handles timeout & retries safely', async () => {
    const db = createPhase1MockDb(Date.parse('2026-12-18T10:00:00.000Z'));
    const lead = db.addLead({
      name: 'Reliable User',
      phone: '9822001100',
      nudge_anchor_at: '2026-12-18T10:00:00.000Z',
    });
    const { service, sentCalls, setTimeoutNext } = createCapturingService(db, { failOnce: true });

    await scheduleLeadNudgeSequence(
      {
        id: lead.id,
        name: lead.name,
        phone: lead.phone,
        anchorAt: lead.nudge_anchor_at!,
        whatsappOptIn: true,
      },
      { runner: db.runner }
    );

    db.setNowMs(Date.parse('2026-12-18T10:35:00.000Z'));
    const firstTry = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(firstTry.nudges, 0);
    const nudge1Job = db.jobs.find((j) => j.workflow === 'crestline_nudge_01_gentle')!;
    assert.equal(nudge1Job.status, 'failed_retryable');

    db.advanceMs(10 * 60 * 1000);
    const [rA, rB] = await Promise.all([
      runWhatsAppCronCycle({ runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }),
      runWhatsAppCronCycle({ runner: db.runner, sendWhatsAppNotification: service.sendNotification, getNowMs: db.getNowMs }),
    ]);
    assert.equal(rA.retriesRecovered + rB.retriesRecovered, 1);
    assert.equal(sentCalls.length, 1);

    db.setNowMs(Date.parse('2026-12-19T10:05:00.000Z'));
    setTimeoutNext(true);
    const timeoutCycle = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(timeoutCycle.uncertainTimeouts, 1);
    assert.equal(sentCalls.length, 1);

    db.advanceMs(30 * 60 * 1000);
    await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(sentCalls.length, 1);

    db.jobs.push({
      id: 999,
      job_key: 'stale-restart-job',
      workflow: 'crestline_reminder_booking',
      phone_key: '9822001100',
      destination_phone: '9822001100',
      recipient_name: 'Reliable User',
      lead_id: lead.id,
      webinar_registration_id: null,
      downline_id: null,
      payload: {
        variables: {
          leadName: 'Reliable',
          eventDate: '22 Dec',
          eventTime: '7 PM IST',
          joinUrl: 'https://cal.id/x',
        },
      },
      status: 'processing',
      attempts: 1,
      max_attempts: 3,
      provider: 'wanotifier',
      provider_message_id: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      scheduled_for: new Date(db.getNowMs() - 10 * 60 * 1000).toISOString(),
      expires_at: null,
      next_attempt_at: new Date(db.getNowMs() - 10 * 60 * 1000).toISOString(),
      locked_at: new Date(db.getNowMs() - 10 * 60 * 1000).toISOString(),
      accepted_at: null,
      reconciled_at: null,
      cancelled_at: null,
      cancel_reason: null,
      created_at: new Date(db.getNowMs() - 10 * 60 * 1000).toISOString(),
      updated_at: new Date(db.getNowMs() - 10 * 60 * 1000).toISOString(),
    });
    const staleRes = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: service.sendNotification,
      getNowMs: db.getNowMs,
    });
    assert.equal(staleRes.staleRecoveredToUncertain, 1);
  });
});

// =========================================================================
// E. SCOPE PROTECTION (NO REPLAY; APPROVED P1.2/P1.3 JOIN WORKFLOWS ONLY)
// =========================================================================
describe('Phase 1 Section E: Scope protection (no REPLAY workflows)', () => {
  it('contains zero replay keyword workflows and only approved P1.2/P1.3 conversion workflows', async () => {
    for (const wf of ALL_NOTIFICATION_WORKFLOWS) {
      assert.doesNotMatch(wf, /replay/i);
    }

    const db = createPhase1MockDb();
    const secret = 'scope-secret';
    const { service, sentCalls } = createCapturingService(db);
    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*' }),
      createWaNotifierWebhookHandler({
        getWebhookSecret: () => secret,
        claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
        updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
        upsertWhatsAppReferral: (phone, ref) => upsertWhatsAppReferral(phone, ref, db.runner),
        findWhatsAppReferralByPhone: (phone) => findWhatsAppReferralByPhone(phone, db.runner),
        recordOptOut: (rawPhone, source, reason) =>
          recordWhatsAppOptOut(rawPhone, source, reason, db.runner),
        clearOptOut: (rawPhone) => clearWhatsAppOptOut(rawPhone, db.runner),
        suppressPendingJobs: (rawPhone, reason) =>
          suppressPendingJobsForPhone(rawPhone, reason, db.runner),
        syncContactSubscription: (rawPhone, subscriptionStatus, eventType) =>
          syncProviderContactSubscription(rawPhone, subscriptionStatus, eventType, db.runner),
        sendWhatsAppNotification: service.sendNotification,
      })
    );
    const server = await startTestServer(app);
    try {
      for (const keyword of ['REPLAY', 'JOIN']) {
        const body = JSON.stringify({
          event: 'message.received',
          phone: '919876543210',
          message: keyword,
          message_id: `scope-${keyword}`,
        });
        const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
        const res = await fetch(`${server.baseUrl}/api/webhooks/wanotifier`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-notifier-signature': sig },
          body,
        });
        assert.ok([200, 202].includes(res.status));
      }
      assert.equal(
        sentCalls.some((c) => /replay|join/i.test(c.url)),
        false
      );
    } finally {
      await server.close();
    }
  });
});
