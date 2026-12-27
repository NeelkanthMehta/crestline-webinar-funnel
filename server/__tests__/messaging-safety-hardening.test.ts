import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import {
  acquireWebhookDispatchFence,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  claimRecoverableWebhookEvent,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  type QueryRunner,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
} from '../db.ts';
import {
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  type LeadWhatsAppWorkflowId,
} from '../leadWhatsAppWorkflows.ts';
import {
  deriveWhatsAppDeliveryStages,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  handlePostBookingNotifications,
  scheduleBookingReminders,
  scheduleLeadNudgeSequence,
} from '../notificationScheduler.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import { isDownlineTelegramAccountEligible } from '../telegram.ts';
import { sendViaWaNotifier } from '../wanotifier.ts';
import {
  FUNNEL_LINK_REPLY_PURPOSE,
  sendViaWaNotifierMessagingApi,
} from '../wanotifierMessaging.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
} from '../wanotifierWebhook.ts';
import { createWebinarWebhookHandler } from '../webinar.ts';
import { createWhatsAppService, normalizeWhatsAppRecipient } from '../whatsapp.ts';
import {
  getWhatsAppOutboundConfigStatus,
  isWhatsAppLeadNotificationsEnabled,
  logWhatsAppOutboundConfigStatus,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
} from '../whatsappConfig.ts';
import { postProviderJson } from '../whatsappHttp.ts';

const MOCK_WA_URLS: Record<string, string> = {
  WANOTIFIER_API_KEY: 'wn_safety_test_api_key_123456',
  WANOTIFIER_PAYLOAD_MODE: 'custom',
  WANOTIFIER_WEBHOOK_SECRET: 'whsec_safety_test_secret_123456',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-nudge-1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-nudge-2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-nudge-3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-booking-lead',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-rem-booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-rem-event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/safety-rem-final',
  NODE_ENV: 'production',
  APP_URL: 'https://crestline-webinar-funnel.onrender.com',
};

const BASE_NOW_MS = Date.parse('2026-12-22T10:00:00.000Z');

function sampleVarsForWorkflow(workflow: LeadWhatsAppWorkflowId) {
  switch (workflow) {
    case 'funnel_link_reply':
      return { recipientName: 'Aarav', trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?ref=DL01' };
    case 'crestline_nudge_01_gentle':
    case 'crestline_nudge_02_interest':
    case 'crestline_nudge_03_action':
      return { firstName: 'Aarav', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' };
    case 'crestline_booking_confirmation_lead':
      return {
        leadName: 'Aarav',
        eventDate: 'Tue, 22 Dec 2026',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Live Online Webinar (Webinar.gg)',
        joinUrl: 'https://webinar.gg/join/abc',
      };
    case 'crestline_reminder_booking':
    case 'crestline_reminder_event_day':
    case 'crestline_reminder_final_lead':
      return {
        leadName: 'Aarav',
        eventDate: 'Tue, 22 Dec 2026',
        eventTime: '7:00 PM IST',
        joinUrl: 'https://webinar.gg/join/abc',
      };
    case 'conversion_reply':
      return { messageBody: 'Approved conversion reply' };
  }
}

function makeFreshWindow(deliveryId = 'deliv-fresh', nowMs = BASE_NOW_MS) {
  return {
    isAuthenticatedInbound: true,
    sourceEventId: deliveryId,
    sourceMessageId: `wamid.${deliveryId}`,
    inboundTimestampIso: new Date(nowMs - 60_000).toISOString(),
    inboundTimestampSource: 'data.message.created_datetime',
    serviceWindowExpiresAtIso: new Date(nowMs - 60_000 + 24 * 60 * 60 * 1000).toISOString(),
    replyPurpose: FUNNEL_LINK_REPLY_PURPOSE as typeof FUNNEL_LINK_REPLY_PURPOSE,
  };
}

function createMockRes() {
  let statusCode = 200;
  let jsonBody: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody as Record<string, unknown>,
  };
}

function createOutboxMemoryDb(initialNowMs = BASE_NOW_MS) {
  let nowMs = initialNowMs;
  let nextJobId = 1;
  const jobs: WhatsAppOutboundJobRow[] = [];
  const logs: Array<{
    id: number;
    job_id: number | null;
    lead_id: number | null;
    workflow: string;
    status: string;
    reconciled_at: string | null;
  }> = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'blocked_provider_unavailable'/i.test(text)) {
        const [
          jobKey,
          workflow,
          leadId,
          webinarRegId,
          downlineId,
          destinationRef,
          recipientName,
          payloadJson,
          maxAttempts,
          scheduledFor,
          expiresAt,
          errorCode,
          errorMessage,
          channel,
          recipientRole,
          phoneKey,
          destinationPhone,
          provider,
        ] = params as [
          string,
          string,
          number | null,
          number | null,
          number | null,
          string | null,
          string,
          string,
          number,
          string,
          string | null,
          string,
          string,
          'whatsapp' | 'telegram',
          'lead' | 'inbound_contact' | 'downline',
          string,
          string,
          string,
        ];
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel,
          recipient_role: recipientRole,
          workflow: workflow as WhatsAppOutboundJobRow['workflow'],
          lead_id: leadId,
          webinar_registration_id: webinarRegId,
          downline_id: downlineId,
          phone_key: phoneKey,
          destination_phone: destinationPhone,
          destination_ref: destinationRef,
          recipient_name: recipientName,
          payload: JSON.parse(payloadJson),
          status: 'blocked_provider_unavailable',
          provider,
          provider_message_id: null,
          attempts: 0,
          max_attempts: maxAttempts,
          scheduled_for: scheduledFor,
          expires_at: expiresAt,
          next_attempt_at: scheduledFor,
          locked_at: null,
          last_http_status: null,
          last_error_code: errorCode,
          last_error_message: errorMessage,
          accepted_at: null,
          reconciled_at: null,
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'pending'/i.test(text)) {
        const [
          jobKey,
          channel,
          recipientRole,
          workflow,
          leadId,
          webinarRegId,
          downlineId,
          phoneKey,
          destinationPhone,
          destinationRef,
          recipientName,
          payloadJson,
          maxAttempts,
          scheduledFor,
          expiresAt,
        ] = params as [
          string,
          'whatsapp' | 'telegram',
          'lead' | 'inbound_contact' | 'downline',
          string,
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
        if (jobs.some((j) => j.job_key === jobKey)) return { rows: [], rowCount: 0 };
        const row: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel,
          recipient_role: recipientRole,
          workflow: workflow as WhatsAppOutboundJobRow['workflow'],
          lead_id: leadId,
          webinar_registration_id: webinarRegId,
          downline_id: downlineId,
          phone_key: phoneKey,
          destination_phone: destinationPhone,
          destination_ref: destinationRef,
          recipient_name: recipientName,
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
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'processing'/i.test(text)) {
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
          'whatsapp' | 'telegram',
          'lead' | 'inbound_contact' | 'downline',
          string,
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
            return { rows: [{ ...existing } as unknown as T], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        const row: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel,
          recipient_role: recipientRole,
          workflow: workflow as WhatsAppOutboundJobRow['workflow'],
          lead_id: leadId,
          webinar_registration_id: webinarRegId,
          downline_id: downlineId,
          phone_key: phoneKey,
          destination_phone: destinationPhone,
          destination_ref: destinationRef,
          recipient_name: recipientName,
          payload: JSON.parse(payloadJson),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: maxAttempts,
          scheduled_for: scheduledFor,
          expires_at: expiresAt,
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
        jobs.push(row);
        return { rows: [{ ...row } as unknown as T], rowCount: 1 };
      }

      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const [id] = params as [number];
        const hit = jobs.find((j) => j.id === id);
        return { rows: hit ? ([{ ...hit }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      if (/SELECT \*[\s\S]*FROM whatsapp_outbound_jobs[\s\S]*status IN \('pending', 'failed_retryable'\)/i.test(text)) {
        const [limit] = params as [number];
        const due = jobs
          .filter(
            (j) =>
              (j.status === 'pending' || j.status === 'failed_retryable') &&
              new Date(j.next_attempt_at).getTime() <= nowMs &&
              j.attempts < j.max_attempts
          )
          .slice(0, limit);
        return { rows: due.map((j) => ({ ...j })) as unknown as T[], rowCount: due.length };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'/i.test(text)) {
        const [id] = params as [number];
        const hit = jobs.find(
          (j) =>
            j.id === id &&
            (j.status === 'pending' || j.status === 'failed_retryable') &&
            new Date(j.next_attempt_at).getTime() <= nowMs &&
            j.attempts < j.max_attempts
        );
        if (!hit) return { rows: [], rowCount: 0 };
        hit.status = 'processing';
        hit.attempts += 1;
        hit.locked_at = new Date(nowMs).toISOString();
        return { rows: [{ ...hit } as unknown as T], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'blocked_provider_unavailable'/i.test(text)) {
        const [id, code, msg, provider] = params as [number, string, string, string];
        const hit = jobs.find(
          (j) =>
            j.id === id &&
            (j.status === 'pending' || j.status === 'failed_retryable' || j.status === 'processing')
        );
        if (!hit) return { rows: [], rowCount: 0 };
        hit.status = 'blocked_provider_unavailable';
        hit.provider = hit.provider ?? provider;
        hit.locked_at = null;
        hit.last_error_code = code;
        hit.last_error_message = msg;
        return { rows: [{ id: hit.id } as unknown as T], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'/i.test(text)) {
        const [id, providerOrMsgId] = params as [number, string];
        const hit = jobs.find((j) => j.id === id);
        if (!hit) return { rows: [], rowCount: 0 };
        hit.status = 'accepted';
        if (/provider = \$2/i.test(text)) {
          hit.provider = providerOrMsgId;
          hit.provider_message_id = (params[2] as string | null) ?? null;
          hit.accepted_at = (params[4] as string) ?? new Date(nowMs).toISOString();
        } else {
          hit.provider_message_id = providerOrMsgId ?? hit.provider_message_id;
          hit.accepted_at = hit.accepted_at ?? (params[2] as string);
          hit.reconciled_at = (params[2] as string) ?? new Date(nowMs).toISOString();
          hit.last_error_code = null;
          hit.last_error_message = null;
        }
        hit.locked_at = null;
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'failed_retryable'/i.test(text)) {
        const [id, reconciledAt] = params as [number, string];
        const hit = jobs.find((j) => j.id === id);
        if (!hit) return { rows: [], rowCount: 0 };
        hit.status = 'failed_retryable';
        hit.reconciled_at = reconciledAt;
        hit.locked_at = null;
        if (/attempts = 0/i.test(text)) {
          hit.attempts = 0;
          hit.last_error_code = null;
          hit.last_error_message = null;
        } else {
          hit.max_attempts = Math.max(hit.max_attempts, hit.attempts + 1);
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2/i.test(text)) {
        const [id, status, provider, httpStatus, errorCode, errorMessage, nextAttemptAt, rollback] =
          params as [number, WhatsAppOutboundJobRow['status'], string, number | null, string | null, string | null, string | null, boolean];
        const hit = jobs.find((j) => j.id === id);
        if (!hit) return { rows: [], rowCount: 0 };
        hit.status = status;
        hit.provider = provider;
        if (rollback) hit.attempts = Math.max(0, hit.attempts - 1);
        hit.locked_at = null;
        hit.last_http_status = httpStatus;
        hit.last_error_code = errorCode;
        hit.last_error_message = errorMessage;
        if (nextAttemptAt) hit.next_attempt_at = nextAttemptAt;
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_message_logs\s+SET reconciled_at/i.test(text)) {
        const [jobId, iso, leadId, workflow] = params as [number, string, number | null, string];
        for (const l of logs) {
          if (l.job_id === jobId || (l.lead_id === leadId && l.workflow === workflow && l.status === 'uncertain_timeout' && !l.reconciled_at)) {
            l.reconciled_at = l.reconciled_at ?? iso;
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT booking_status, booking_cancelled_at, appointment_start_at/i.test(text)) {
        const [id] = params as [number];
        return {
          rows: [
            {
              id,
              booking_status: 'booked',
              booking_cancelled_at: null,
              appointment_start_at: new Date(nowMs + 60 * 60_000).toISOString(),
              whatsapp_opt_in: true,
              whatsapp_opt_out: false,
              whatsapp_suppressed: false,
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }

      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    jobs,
    logs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
  };
}

function createWebhookMemoryDb(initialNowMs = BASE_NOW_MS) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const rows: WebhookEventRow[] = [];
  const referrals = new Map<string, string>();
  let fenceCalls = 0;

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO webhook_events[\s\S]*'message\.received\.dedup'/i.test(text)) {
        const [provider, deliveryId, recoveryJson] = params as [string, string, string];
        if (rows.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextId++,
          provider,
          delivery_id: deliveryId,
          event_type: 'message.received.dedup',
          phone_key: null,
          ref_id: null,
          recovery_payload: JSON.parse(recoveryJson),
          status: 'processed',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: new Date(nowMs).toISOString(),
        };
        rows.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT recovery_payload->>'winnerDeliveryId'/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        const winner =
          (existing?.recovery_payload as { winnerDeliveryId?: string | null } | null)
            ?.winnerDeliveryId ?? null;
        return { rows: existing ? ([{ winner }] as unknown as T[]) : [], rowCount: existing ? 1 : 0 };
      }

      if (/UPDATE webhook_events\s+SET recovery_payload = \$2::jsonb/i.test(text)) {
        fenceCalls += 1;
        const [id, recoveryJson, phoneKey, refId] = params as [number, string, string | null, string | null];
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const p = (row.recovery_payload || {}) as Record<string, unknown>;
        const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
        if (
          row.status !== 'processing' ||
          p.recoverable === false ||
          ['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state) ||
          p.dispatchOwner
        ) {
          return { rows: [], rowCount: 0 };
        }
        row.recovery_payload = JSON.parse(recoveryJson);
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId, eventType, phoneKey, refId, recoveryJson] = params as [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
        ];
        if (rows.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: recoveryJson ? JSON.parse(recoveryJson) : null,
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        rows.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT status FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const hit = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        return { rows: hit ? ([{ status: hit.status }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      if (/SELECT id, status, received_at FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const hit = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        return {
          rows: hit ? ([{ id: hit.id, status: hit.status, received_at: hit.received_at }] as unknown as T[]) : [],
          rowCount: hit ? 1 : 0,
        };
      }

      if (/SELECT id, provider, delivery_id, event_type/i.test(text)) {
        const [provider, limit] = params as [string, number];
        const pending = rows
          .filter((r) => {
            if (r.provider !== provider || r.event_type !== 'message.received') return false;
            const p = (r.recovery_payload || {}) as Record<string, unknown>;
            const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
            return (
              r.recovery_payload !== null &&
              p.recoverable !== false &&
              !['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state) &&
              !p.dispatchOwner &&
              r.attempts < 5 &&
              (r.status === 'received' || r.status === 'failed')
            );
          })
          .slice(0, limit);
        return { rows: pending.map((r) => ({ ...r })) as unknown as T[], rowCount: pending.length };
      }

      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const [id] = params as [number];
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const p = (row.recovery_payload || {}) as Record<string, unknown>;
        const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
        if (
          p.recoverable === false ||
          ['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state) ||
          p.dispatchOwner ||
          (row.status !== 'received' && row.status !== 'failed')
        ) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'processing';
        row.attempts += 1;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const [id, status, phoneKey, refId, errorDetails, isTerminal, hasExtra] = params as [
          number,
          WebhookEventRow['status'],
          string | null,
          string | null,
          string | null,
          boolean,
          unknown,
          string | null,
        ];
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const expectedOwner = (params[7] as string | null) ?? null;
        const currentOwner =
          ((row.recovery_payload as Record<string, unknown> | null)?.dispatchOwner as string | null) ??
          null;
        if (expectedOwner !== null && currentOwner !== expectedOwner) {
          return { rows: [], rowCount: 0 };
        }
        row.status = status;
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        row.error_details = errorDetails;
        if (typeof hasExtra === 'string') {
          row.recovery_payload = JSON.parse(hasExtra);
        } else if (hasExtra === true) {
          row.recovery_payload = null;
        }
        if (isTerminal) row.processed_at = new Date(nowMs).toISOString();
        return { rows: [], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        const [phoneKey, , refId] = params as [string, string, string];
        referrals.set(phoneKey, refId);
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT ref_id FROM whatsapp_referrals/i.test(text)) {
        const [phoneKey] = params as [string];
        const refId = referrals.get(phoneKey);
        return { rows: refId ? ([{ ref_id: refId }] as unknown as T[]) : [], rowCount: refId ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    rows,
    getFenceCalls: () => fenceCalls,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
  };
}

describe('Part A — WhatsApp global outbound kill switch configuration contract', () => {
  it('enables sending ONLY for exact "true" and disables false/missing/empty/malformed values', () => {
    assert.equal(
      isWhatsAppLeadNotificationsEnabled({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      true
    );
    assert.deepEqual(
      getWhatsAppOutboundConfigStatus({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      {
        leadNotificationsEnabled: true,
        configuredValueState: 'true',
        envVar: 'WHATSAPP_LEAD_NOTIFICATIONS_ENABLED',
      }
    );

    const disabledCases: Array<[string | undefined, string]> = [
      ['false', 'false'],
      [undefined, 'missing'],
      ['', 'empty'],
      ['   ', 'empty'],
      ['TRUE', 'invalid'],
      [' true ', 'invalid'],
      ['true\n', 'invalid'],
      ['1', 'invalid'],
      ['yes', 'invalid'],
      ['on', 'invalid'],
      ['enabled', 'invalid'],
      ['false ', 'invalid'],
    ];

    for (const [value, expectedState] of disabledCases) {
      const env = { ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: value };
      assert.equal(
        isWhatsAppLeadNotificationsEnabled(env),
        false,
        `Expected value ${JSON.stringify(value)} to disable WhatsApp outbound`
      );
      assert.equal(getWhatsAppOutboundConfigStatus(env).configuredValueState, expectedState);
    }
  });

  it('logs safe non-secret startup diagnostics without leaking credentials', () => {
    const messages: string[] = [];
    const logger = {
      info: (msg: string) => messages.push(msg),
      warn: (msg: string) => messages.push(msg),
    };
    logWhatsAppOutboundConfigStatus(
      { ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'TRUE' },
      logger
    );
    assert.equal(messages.length, 1);
    assert.match(messages[0], /DISABLED/);
    assert.ok(!messages[0].includes(MOCK_WA_URLS.WANOTIFIER_API_KEY));
    assert.ok(!messages[0].includes(MOCK_WA_URLS.WANOTIFIER_WEBHOOK_SECRET));
  });
});

describe('Part A — Complete outbound transport & orchestration kill-switch coverage', () => {
  it('blocks all 8 Lead WhatsApp workflows with zero HTTP calls when disabled', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response(JSON.stringify({ error: false, id: 'should-not-happen' }), { status: 200 });
    }) as typeof fetch;

    const svc = createWhatsAppService({
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
      getNowMs: () => BASE_NOW_MS,
      fetchImpl: mockFetch,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
    });

    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    for (const wf of REQUIRED_LEAD_WHATSAPP_WORKFLOWS) {
      const res = await svc.sendNotification({
        workflow: wf,
        destinationPhone: '9876543210',
        recipientName: 'Aarav',
        serviceWindow: wf === 'funnel_link_reply' ? makeFreshWindow() : undefined,
        variables: sampleVarsForWorkflow(wf) as never,
      });
      assert.equal(res.ok, false);
      assert.equal(res.accepted, false);
      assert.equal(res.deliveryConfirmed, false);
      assert.equal(res.reconciliationRequired, false);
      assert.equal(res.retryable, false);
      assert.equal(res.state, 'provider_unavailable');
      assert.equal(res.errorCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);
      assert.equal(res.attempts, 0);
      assert.equal(res.httpStatus, null);
    }
    assert.equal(httpCalls, 0);
  });

  it('blocks direct transport calls to sendViaWaNotifier, sendViaWaNotifierMessagingApi, and postProviderJson', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const recipient = normalizeWhatsAppRecipient('9876543210');
    assert.equal(recipient.ok, true);
    const disabledEnv = { ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' };

    const tplRes = await sendViaWaNotifier({
      workflow: 'crestline_nudge_01_gentle',
      recipient: recipient.recipient,
      recipientName: 'Aarav',
      template: {
        workflow: 'crestline_nudge_01_gentle',
        channel: 'whatsapp',
        messageKind: 'template',
        category: 'marketing',
        recipientRole: 'lead',
        requiresExplicitConsent: true,
        requiresActiveServiceWindow: false,
        wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_01_WEBHOOK_URL',
        wanotifierWebhookUrl: MOCK_WA_URLS.WANOTIFIER_NUDGE_01_WEBHOOK_URL,
        wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_01_VAR_KEYS',
        wanotifierDefaultVarKeys: null,
        wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_01_PARAM_COUNT',
        wanotifierConfiguredParamCount: 2,
        wanotifierParamCountInvalid: false,
        defaultRecipientName: 'Prospect',
        positionalParams: ['Aarav', 'https://crestline-webinar-funnel.onrender.com/'],
        namedVariables: { firstName: 'Aarav', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/' },
      },
      timeoutMs: 1000,
      fetchImpl: mockFetch,
      env: disabledEnv,
    });
    assert.equal(tplRes.state, 'provider_unavailable');
    assert.equal(tplRes.errorCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);

    const sessionRes = await sendViaWaNotifierMessagingApi({
      recipient: recipient.recipient,
      recipientName: 'Aarav',
      trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?ref=DL01',
      serviceWindow: makeFreshWindow(),
      timeoutMs: 1000,
      fetchImpl: mockFetch,
      env: disabledEnv,
      nowMs: BASE_NOW_MS,
    });
    assert.equal(sessionRes.state, 'provider_unavailable');
    assert.equal(sessionRes.errorCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);

    const httpRes = await postProviderJson({
      provider: 'wanotifier',
      workflow: 'crestline_reminder_final_lead',
      recipientPhone: recipient.recipient.digits,
      url: MOCK_WA_URLS.WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL,
      body: { test: true },
      timeoutMs: 1000,
      fetchImpl: mockFetch,
      env: disabledEnv,
    });
    assert.equal(httpRes.state, 'provider_unavailable');
    assert.equal(httpRes.errorCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);

    assert.equal(httpCalls, 0);
  });

  it('halts retry attempt 2 if the kill switch is flipped off mid-flight', async () => {
    let enabled = true;
    let httpCalls = 0;
    const svc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WA_URLS,
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: enabled ? 'true' : 'false',
      }),
      maxAttempts: 2,
      retryDelayMs: 0,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      fetchImpl: (async () => {
        httpCalls += 1;
        enabled = false;
        return new Response('server error', { status: 500 });
      }) as typeof fetch,
    });

    const res = await svc.sendNotification({
      workflow: 'crestline_reminder_booking',
      destinationPhone: '9876543210',
      recipientName: 'Aarav',
      variables: sampleVarsForWorkflow('crestline_reminder_booking') as never,
    });
    assert.equal(httpCalls, 1);
    assert.equal(res.state, 'provider_unavailable');
    assert.equal(res.errorCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);
    assert.equal(res.attempts, 1);
  });

  it('records immediate confirmations, scheduled nudges, and reminders as blocked_provider_unavailable (attempts=0) and never auto-releases after re-enablement', async () => {
    const db = createOutboxMemoryDb();
    let waCalls = 0;
    const disabledEnv = () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' });

    const confirmRes = await handlePostBookingNotifications(
      {
        bookingType: 'webinar_gg',
        lead: {
          id: 10,
          name: 'Aarav Mehta',
          phone: '9876543210',
          email: 'aarav@example.com',
          whatsapp_opt_in: true,
        },
        downlineId: null,
        eventName: 'Live Webinar',
        eventStartUtc: new Date(BASE_NOW_MS + 4 * 24 * 60 * 60 * 1000).toISOString(),
        leadJoinUrl: 'https://webinar.gg/join/123',
        bookingRef: 'WEB-123-10',
        bookingKeySuffix: 'webinar:123',
        webinarRegistrationId: 5,
        webinarId: '123',
      },
      {
        runner: db.runner,
        getNowMs: () => BASE_NOW_MS,
        getEnv: disabledEnv,
        sendWhatsAppNotification: async () => {
          waCalls += 1;
          throw new Error('Must not be invoked while disabled');
        },
      }
    );
    assert.equal(confirmRes.leadConfirmed, false);

    await scheduleLeadNudgeSequence(
      {
        id: 11,
        name: 'Diya Patel',
        phone: '9876543211',
        anchorAt: new Date(BASE_NOW_MS),
        whatsappOptIn: true,
      },
      { runner: db.runner, env: disabledEnv() }
    );

    await scheduleBookingReminders(
      {
        bookingType: 'cal_id',
        lead: { id: 12, name: 'Kabir', phone: '9876543212', whatsapp_opt_in: true },
        downline: null,
        eventStartUtc: new Date(BASE_NOW_MS + 2 * 60 * 60 * 1000).toISOString(),
        bookedAtUtc: new Date(BASE_NOW_MS).toISOString(),
        leadJoinUrl: 'https://cal.id/rajivmehta/bizopp-meeting',
      },
      db.runner,
      { getEnv: disabledEnv }
    );

    assert.equal(waCalls, 0);
    assert.ok(db.jobs.length > 0);
    for (const job of db.jobs) {
      assert.equal(job.status, 'blocked_provider_unavailable');
      assert.equal(job.provider, 'wanotifier');
      assert.equal(job.attempts, 0);
      assert.equal(job.last_error_code, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);
      const stages = deriveWhatsAppDeliveryStages(job);
      assert.equal(stages.requestAttempted, false);
      assert.equal(stages.providerAccepted, null);
      assert.equal(stages.messageDelivered, null);
      assert.equal(stages.messageFailed, false);
      assert.equal(stages.blockedUnavailable, true);
      assert.match(stages.honestSummary, /WHATSAPP_LEAD_NOTIFICATIONS_ENABLED/);
    }

    // Later re-enablement + cron cycle must NOT automatically release blocked jobs.
    const summaryAfterEnable = await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: () => BASE_NOW_MS + 3 * 60 * 60 * 1000,
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      sendWhatsAppNotification: async () => {
        waCalls += 1;
        throw new Error('Blocked jobs must not auto-release on re-enablement');
      },
    });
    assert.equal(waCalls, 0);
    assert.equal(summaryAfterEnable.nudges, 0);
    assert.equal(summaryAfterEnable.reminders, 0);
  });

  it('transitions pre-existing due pending jobs to blocked_provider_unavailable during cron without consuming attempts', async () => {
    const db = createOutboxMemoryDb();
    db.jobs.push({
      id: 99,
      job_key: 'crestline_reminder_final_lead:lead:1:cal:999',
      channel: 'whatsapp',
      recipient_role: 'lead',
      workflow: 'crestline_reminder_final_lead',
      lead_id: 1,
      webinar_registration_id: null,
      downline_id: null,
      phone_key: '9876543210',
      destination_phone: '9876543210',
      destination_ref: null,
      recipient_name: 'Aarav',
      payload: { variables: sampleVarsForWorkflow('crestline_reminder_final_lead') },
      status: 'pending',
      provider: null,
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      scheduled_for: new Date(BASE_NOW_MS - 60_000).toISOString(),
      expires_at: new Date(BASE_NOW_MS + 60 * 60_000).toISOString(),
      next_attempt_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
      updated_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
    });

    let waCalls = 0;
    const summary = await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
      sendWhatsAppNotification: async () => {
        waCalls += 1;
        throw new Error('Should not dispatch');
      },
    });
    assert.equal(waCalls, 0);
    assert.equal(summary.blockedUnavailable, 1);
    assert.equal(db.jobs[0].status, 'blocked_provider_unavailable');
    assert.equal(db.jobs[0].attempts, 0);
    assert.equal(db.jobs[0].last_error_code, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);
    assert.equal(db.jobs[0].provider, 'wanotifier');
  });

  it('blocks admin requeue/retry on WhatsApp jobs when disabled while preserving confirm_sent on uncertain_timeout', async () => {
    const db = createOutboxMemoryDb();
    db.jobs.push(
      {
        id: 1,
        job_key: 'wa:blocked:1',
        channel: 'whatsapp',
        recipient_role: 'lead',
        workflow: 'crestline_nudge_01_gentle',
        lead_id: 1,
        webinar_registration_id: null,
        downline_id: null,
        phone_key: '9876543210',
        destination_phone: '9876543210',
        destination_ref: null,
        recipient_name: 'Aarav',
        payload: { variables: {} },
        status: 'blocked_provider_unavailable',
        provider: 'wanotifier',
        provider_message_id: null,
        attempts: 0,
        max_attempts: 5,
        next_attempt_at: new Date(BASE_NOW_MS).toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
        last_error_message: 'disabled',
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date(BASE_NOW_MS).toISOString(),
        updated_at: new Date(BASE_NOW_MS).toISOString(),
      },
      {
        id: 2,
        job_key: 'wa:uncertain:2',
        channel: 'whatsapp',
        recipient_role: 'lead',
        workflow: 'crestline_booking_confirmation_lead',
        lead_id: 2,
        webinar_registration_id: null,
        downline_id: null,
        phone_key: '9876543211',
        destination_phone: '9876543211',
        destination_ref: null,
        recipient_name: 'Diya',
        payload: { variables: {} },
        status: 'uncertain_timeout',
        provider: 'wanotifier',
        provider_message_id: null,
        attempts: 1,
        max_attempts: 5,
        next_attempt_at: new Date(BASE_NOW_MS).toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: 'REQUEST_TIMEOUT',
        last_error_message: 'timed out',
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date(BASE_NOW_MS).toISOString(),
        updated_at: new Date(BASE_NOW_MS).toISOString(),
      }
    );

    const blockedConfirm = await reconcileOutboundWhatsAppJob(
      1,
      'confirm_sent',
      { whatsappOperational: false },
      db.runner
    );
    assert.equal(blockedConfirm.blocked, true);

    const blockedRequeue = await reconcileOutboundWhatsAppJob(
      1,
      'requeue_retry',
      { whatsappOperational: false },
      db.runner
    );
    assert.equal(blockedRequeue.blocked, true);
    assert.equal(db.jobs[0].status, 'blocked_provider_unavailable');

    const uncertainRequeue = await reconcileOutboundWhatsAppJob(
      2,
      'requeue_retry',
      { whatsappOperational: false },
      db.runner
    );
    assert.equal(uncertainRequeue.blocked, true);
    assert.equal(db.jobs[1].status, 'uncertain_timeout');

    // Delivery reconciliation (confirm_sent) for already-dispatched uncertain_timeout remains operational.
    const uncertainConfirm = await reconcileOutboundWhatsAppJob(
      2,
      'confirm_sent',
      { providerMessageId: 'wamid.pre-shutdown', whatsappOperational: false },
      db.runner
    );
    assert.equal(uncertainConfirm.blocked, undefined);
    assert.equal(uncertainConfirm.status, 'accepted');
    assert.equal(db.jobs[1].provider_message_id, 'wamid.pre-shutdown');
  });
});

describe('Part A — Session reply dispatch fence & inbound consent/STOP preservation', () => {
  it('keeps STOP processing and dedup operational while disabled and avoids false dispatch_started / ambiguous sends', async () => {
    const db = createWebhookMemoryDb();
    const secret = 'whsec_inbound_disabled_test_1234';
    const optOuts: string[] = [];
    const suppressed: string[] = [];
    let notifyCalls = 0;

    const handler = createWaNotifierWebhookHandler({
      getWebhookSecret: () => secret,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
      claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
      claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      recordOptOut: async (phone) => {
        optOuts.push(phone);
      },
      clearOptOut: async () => {},
      suppressPendingJobs: async (phone) => {
        suppressed.push(phone);
        return 1;
      },
      syncContactSubscription: async () => ({
        phoneKey: null,
        optedOutRecorded: false,
        reactivationBlocked: false,
      }),
      sendWhatsAppNotification: async () => {
        notifyCalls += 1;
        throw new Error('Must not be called while disabled');
      },
    });

    const sendSigned = async (deliveryId: string, bodyObj: Record<string, unknown>) => {
      const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
      const req = {
        body: raw,
        headers: {
          'x-notifier-signature': sig,
          'x-notifier-event': 'message.received',
          'x-notifier-delivery-id': deliveryId,
        },
      } as unknown as Request;
      const mockRes = createMockRes();
      await handler(req, mockRes.res);
      return mockRes;
    };

    // 1. Valid inbound referral while disabled: NO dispatch_started, NO HTTP, NO uncertain state
    const refRes = await sendSigned('deliv-ref-1', {
      event: 'message.received',
      data: {
        contact: { whatsapp_number: '+919876543210', first_name: 'Aarav' },
        message: {
          wa_message_id: 'wamid.ref.1',
          created_datetime: '2026-12-22 15:25:00',
          message: { body: 'Hi [Ref:DL01]' },
        },
      },
    });
    assert.equal(refRes.getStatus(), 200);
    assert.equal(refRes.getBody().sessionReplySent, false);
    assert.equal(refRes.getBody().notificationsDisabled, true);
    assert.equal(refRes.getBody().reasonCode, WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE);
    assert.equal(db.getFenceCalls(), 0);
    assert.equal(notifyCalls, 0);

    const storedRefRow = db.rows.find((r) => r.delivery_id === 'deliv-ref-1');
    assert.equal(storedRefRow?.status, 'processed');
    const payload = storedRefRow?.recovery_payload as Record<string, unknown>;
    assert.equal(payload.recoverable, false);
    assert.equal(payload.dispatchState, 'completed');
    assert.equal((payload.audit as Record<string, unknown>).outcome, 'whatsapp_notifications_disabled');
    // Original Asia/Kolkata -> UTC timestamp preserved unchanged
    assert.equal(
      (payload.audit as Record<string, unknown>).inboundTimestampIso,
      '2026-12-22T09:55:00.000Z'
    );

    // 2. Duplicate delivery with same wa_message_id stays deduplicated
    const dupRes = await sendSigned('deliv-ref-2', {
      event: 'message.received',
      data: {
        contact: { whatsapp_number: '+919876543210', first_name: 'Aarav' },
        message: {
          wa_message_id: 'wamid.ref.1',
          created_datetime: '2026-12-22 15:25:00',
          message: { body: 'Hi [Ref:DL01]' },
        },
      },
    });
    assert.equal(dupRes.getStatus(), 200);
    assert.equal(dupRes.getBody().duplicate, true);
    assert.equal(dupRes.getBody().duplicateReason, 'wa_message_id');

    // 3. STOP keyword remains fully operational while outbound disabled
    const stopRes = await sendSigned('deliv-stop-1', {
      event: 'message.received',
      data: {
        contact: { whatsapp_number: '+919876543210' },
        message: {
          wa_message_id: 'wamid.stop.1',
          created_datetime: '2026-12-22 15:28:00',
          message: { body: 'STOP' },
        },
      },
    });
    assert.equal(stopRes.getStatus(), 200);
    assert.equal(stopRes.getBody().optedOut, true);
    assert.deepEqual(optOuts, ['+919876543210']);
    assert.deepEqual(suppressed, ['+919876543210']);

    // 4. Re-enabling and running recovery must NOT release deliv-ref-1
    const recoveryRes = await recoverPendingWaNotifierWebhooks({
      getNowMs: () => BASE_NOW_MS + 60_000,
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      markStaleUncertainEvents: async () => 0,
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      sendWhatsAppNotification: async () => {
        notifyCalls += 1;
        throw new Error('Disabled inbound reply must not release on re-enablement');
      },
    });
    assert.equal(recoveryRes.attempted, 0);
    assert.equal(notifyCalls, 0);
  });

  it('handles transport block AFTER fence acquisition safely without false HTTP attempt or uncertain_manual_review', async () => {
    const db = createWebhookMemoryDb();
    const secret = 'whsec_post_fence_disabled_1234';
    let httpCalls = 0;

    let flipAfterFence = false;
    const svc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WA_URLS,
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: flipAfterFence ? 'false' : 'true',
      }),
      getNowMs: () => BASE_NOW_MS,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      fetchImpl: (async () => {
        httpCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const handler = createWaNotifierWebhookHandler({
      getWebhookSecret: () => secret,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => ({ ...MOCK_WA_URLS, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
      claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, db.runner),
      acquireDispatchFence: async (id, input) => {
        const ok = await acquireWebhookDispatchFence(id, input, db.runner);
        if (ok) flipAfterFence = true; // Simulate kill switch flipped after ownership acquired
        return ok;
      },
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      recordOptOut: async () => {},
      clearOptOut: async () => {},
      syncContactSubscription: async () => ({
        phoneKey: null,
        optedOutRecorded: false,
        reactivationBlocked: false,
      }),
      sendWhatsAppNotification: (req) => svc.sendNotification(req),
    });

    const raw = Buffer.from(
      JSON.stringify({
        event: 'message.received',
        data: {
          contact: { whatsapp_number: '+919876543210', first_name: 'Aarav' },
          message: {
            wa_message_id: 'wamid.postfence.1',
            created_datetime: '2026-12-22 15:25:00',
            message: { body: 'Hi [Ref:DL01]' },
          },
        },
      }),
      'utf8'
    );
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const mockRes = createMockRes();
    await handler(
      {
        body: raw,
        headers: {
          'x-notifier-signature': sig,
          'x-notifier-event': 'message.received',
          'x-notifier-delivery-id': 'deliv-postfence-1',
        },
      } as unknown as Request,
      mockRes.res
    );

    assert.equal(httpCalls, 0);
    assert.equal(db.getFenceCalls(), 1);
    assert.equal(mockRes.getStatus(), 200);
    assert.equal(mockRes.getBody().reconciliationRequired, undefined);
    assert.equal(mockRes.getBody().notificationsDisabled, true);
    const row = db.rows.find((r) => r.delivery_id === 'deliv-postfence-1');
    assert.equal(row?.status, 'processed');
    const p = row?.recovery_payload as Record<string, unknown>;
    assert.equal(p.dispatchState, 'completed');
    assert.equal(p.recoverable, false);
    assert.equal((p.audit as Record<string, unknown>).outcome, 'whatsapp_notifications_disabled');
  });
});

describe('Part B — Webinar.gg webhook authentication hardening', () => {
  const samplePayload = JSON.stringify({
    event: 'webinar.cancelled',
    webinarId: 'cmxemz8zv003zs60yy4xen51b',
  });

  it('fails closed with 503 in production when WEBINAR_GG_WEBHOOK_SECRET is missing, empty, or whitespace', async () => {
    for (const secretVal of [undefined, '', '   \t\n  ']) {
      let dbCalls = 0;
      let fetchCalls = 0;
      const handler = createWebinarWebhookHandler({
        getWebhookSecret: () => secretVal,
        isProduction: () => true,
        queryFn: (async () => {
          dbCalls += 1;
          return { rows: [], rowCount: 0 };
        }) as never,
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });

      const mockRes = createMockRes();
      await handler(
        { body: Buffer.from(samplePayload, 'utf8'), headers: {} } as unknown as Request,
        mockRes.res
      );
      assert.equal(mockRes.getStatus(), 503);
      assert.equal(dbCalls, 0);
      assert.equal(fetchCalls, 0);
    }
  });

  it('rejects missing and invalid signatures with 401 and zero side effects in both prod and non-prod when configured', async () => {
    const secret = 'wgg_secret_never_echo_me_12345';
    for (const isProd of [true, false]) {
      for (const sig of [undefined, 'bad-signature', 'sha256=' + '0'.repeat(64)]) {
        let dbCalls = 0;
        let cancelCalls = 0;
        let fetchCalls = 0;
        const handler = createWebinarWebhookHandler({
          getWebhookSecret: () => secret,
          isProduction: () => isProd,
          queryFn: (async () => {
            dbCalls += 1;
            return { rows: [], rowCount: 0 };
          }) as never,
          cancelWebinar: async () => {
            cancelCalls += 1;
            return { cancelledJobs: 0 };
          },
          fetchImpl: (async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
          }) as typeof fetch,
        });

        const mockRes = createMockRes();
        await handler(
          {
            body: Buffer.from(samplePayload, 'utf8'),
            headers: sig ? { 'x-webinar-signature': sig } : {},
          } as unknown as Request,
          mockRes.res
        );
        assert.equal(mockRes.getStatus(), 401);
        assert.ok(!JSON.stringify(mockRes.getBody()).includes(secret));
        assert.ok(!JSON.stringify(mockRes.getBody()).includes('cmxemz8zv003zs60yy4xen51b'));
        assert.equal(dbCalls, 0);
        assert.equal(cancelCalls, 0);
        assert.equal(fetchCalls, 0);
      }
    }
  });

  it('accepts valid raw-body HMAC signature and proceeds to existing cancellation path', async () => {
    const secret = 'wgg_valid_secret_987654';
    const raw = Buffer.from(samplePayload, 'utf8');
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    const cancelledIds: number[] = [];

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => secret,
      isProduction: () => true,
      queryFn: (async () => ({ rows: [{ id: 42 }], rowCount: 1 })) as never,
      cancelWebinar: async (input) => {
        cancelledIds.push(input.registrationId);
        return { cancelledJobs: 2 };
      },
    });

    const mockRes = createMockRes();
    await handler(
      {
        body: raw,
        headers: { 'x-webinar-signature': sig },
      } as unknown as Request,
      mockRes.res
    );
    assert.equal(mockRes.getStatus(), 200);
    assert.equal(mockRes.getBody().ok, true);
    assert.equal(mockRes.getBody().cancelledRegistrations, 1);
    assert.equal(mockRes.getBody().cancelledJobs, 2);
    assert.deepEqual(cancelledIds, [42]);
  });
});

describe('Part C — Telegram isolation unaffected by WhatsApp kill switch', () => {
  it('evaluates DL Telegram eligibility identically regardless of WHATSAPP_LEAD_NOTIFICATIONS_ENABLED', async () => {
    const dl = {
      id: 7,
      slot_number: 1,
      sponsor_code: 'DL01',
      member_id: '910000847301',
      member_name: 'Partner One',
      whatsapp_phone: '9876543210',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: new Date(BASE_NOW_MS).toISOString(),
    };

    const runner: QueryRunner = {
      async query<T extends Record<string, unknown>>() {
        return {
          rows: [
            {
              id: 1,
              downline_id: 7,
              telegram_user_id: '123456789',
              telegram_chat_id: '123456789',
              telegram_username: 'partner_one',
              status: 'active',
              notifications_enabled: true,
              opted_out: false,
              opted_out_at: null,
              opt_out_reason: null,
              verified_at: new Date(BASE_NOW_MS).toISOString(),
              verification_token_id: null,
              reactivated_at: null,
              unbound_at: null,
              created_at: new Date(BASE_NOW_MS).toISOString(),
              updated_at: new Date(BASE_NOW_MS).toISOString(),
            } as unknown as T,
          ],
          rowCount: 1,
        };
      },
    };

    const validTgEnv = {
      TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij',
      TELEGRAM_WEBHOOK_SECRET: 'tg_webhook_secret_1234567890',
      TELEGRAM_BOT_USERNAME: 'CrestlineTestBot',
      TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
    };

    const resWaOffTgOn = await isDownlineTelegramAccountEligible(dl, runner, validTgEnv);
    assert.equal(resWaOffTgOn.allowed, true);

    const resWaOnTgOff = await isDownlineTelegramAccountEligible(dl, runner, {
      ...validTgEnv,
      TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
    });
    assert.equal(resWaOnTgOff.allowed, false);
    assert.equal(resWaOnTgOff.reasonCode, 'TELEGRAM_NOT_ACTIVATED');
  });

  it('allows DL Telegram cron dispatch even while WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=false', async () => {
    const db = createOutboxMemoryDb();
    db.jobs.push(
      {
        id: 10,
        job_key: 'wa:lead:due:10',
        channel: 'whatsapp',
        recipient_role: 'lead',
        workflow: 'crestline_reminder_final_lead',
        lead_id: 1,
        webinar_registration_id: null,
        downline_id: null,
        phone_key: '9876543210',
        destination_phone: '9876543210',
        destination_ref: null,
        recipient_name: 'Aarav',
        payload: { variables: sampleVarsForWorkflow('crestline_reminder_final_lead') },
        status: 'pending',
        provider: null,
        provider_message_id: null,
        attempts: 0,
        max_attempts: 5,
        scheduled_for: new Date(BASE_NOW_MS - 60_000).toISOString(),
        expires_at: new Date(BASE_NOW_MS + 60 * 60_000).toISOString(),
        next_attempt_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: null,
        last_error_message: null,
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
        updated_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
      },
      {
        id: 11,
        job_key: 'tg:dl:due:11',
        channel: 'telegram',
        recipient_role: 'downline',
        workflow: 'downline_lead_alert',
        lead_id: 1,
        webinar_registration_id: null,
        downline_id: 7,
        phone_key: '',
        destination_phone: '',
        destination_ref: null,
        recipient_name: 'Partner One',
        payload: { variables: { leadName: 'Aarav', age: 29, location: 'Mumbai' } },
        status: 'pending',
        provider: null,
        provider_message_id: null,
        attempts: 0,
        max_attempts: 5,
        scheduled_for: new Date(BASE_NOW_MS - 60_000).toISOString(),
        expires_at: new Date(BASE_NOW_MS + 60 * 60_000).toISOString(),
        next_attempt_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: null,
        last_error_message: null,
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
        updated_at: new Date(BASE_NOW_MS - 120_000).toISOString(),
      }
    );

    const origQuery = db.runner.query.bind(db.runner);
    db.runner.query = async (text, params) => {
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        return {
          rows: [
            {
              id: 7,
              slot_number: 1,
              sponsor_code: 'DL01',
              member_id: '910000847301',
              member_name: 'Partner One',
              whatsapp_phone: '9876543210',
              city: 'Mumbai',
              is_active: true,
              leads_assigned_count: 0,
              updated_at: new Date(BASE_NOW_MS).toISOString(),
            } as never,
          ],
          rowCount: 1,
        };
      }
      return origQuery(text, params);
    };

    let waCalls = 0;
    let tgCalls = 0;
    const summary = await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => ({
        ...MOCK_WA_URLS,
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
        TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      }),
      checkDownlineTelegramEligible: async () => ({
        allowed: true,
        reasonCode: null,
        reasonMessage: null,
      }),
      sendWhatsAppNotification: async () => {
        waCalls += 1;
        throw new Error('WhatsApp must stay blocked');
      },
      sendTelegramNotification: async () => {
        tgCalls += 1;
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'telegram',
          workflow: 'downline_lead_alert',
          recipientPhone: null,
          httpStatus: 200,
          providerMessageId: 'tg_msg_99',
          providerResponse: { ok: true },
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        };
      },
    });

    assert.equal(waCalls, 0);
    assert.equal(tgCalls, 1);
    assert.equal(summary.blockedUnavailable, 1);
    assert.equal(db.jobs.find((j) => j.id === 10)?.status, 'blocked_provider_unavailable');
    assert.equal(db.jobs.find((j) => j.id === 11)?.status, 'accepted');
  });
});
