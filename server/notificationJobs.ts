import type { CronAttemptBudget } from './cronBudget.ts';
import { getPool, normalizePhoneKey, type QueryRunner } from './db.ts';
import {
  CONVERSION_TELEGRAM_WORKFLOWS,
  type DownlineTelegramWorkflowId,
  DOWNLINE_TELEGRAM_WORKFLOWS,
  type DownlineTelegramWorkflowVariablesMap,
  isDownlineTelegramWorkflowId,
} from './dlTelegramWorkflows.ts';
import {
  CONVERSION_WHATSAPP_WORKFLOWS,
  type LeadWhatsAppWorkflowId,
  type LeadWhatsAppWorkflowVariablesMap,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
} from './leadWhatsAppWorkflows.ts';
import {
  createTelegramNotificationService,
  sendDownlineTelegramNotification,
} from './telegram.ts';
import { sendWhatsAppNotification, type WhatsAppSendResult } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';

export type NotificationChannel = 'whatsapp' | 'telegram';
export type NotificationRecipientRole = 'lead' | 'inbound_contact' | 'downline';
export type NotificationWorkflowId = LeadWhatsAppWorkflowId | DownlineTelegramWorkflowId;
export type NotificationWorkflowVariablesMap = LeadWhatsAppWorkflowVariablesMap &
  DownlineTelegramWorkflowVariablesMap;

export const ALL_NOTIFICATION_WORKFLOWS: readonly NotificationWorkflowId[] = [
  ...REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  ...CONVERSION_WHATSAPP_WORKFLOWS,
  ...DOWNLINE_TELEGRAM_WORKFLOWS,
  ...CONVERSION_TELEGRAM_WORKFLOWS,
] as const;

export function getNotificationChannelForWorkflow(
  workflow: NotificationWorkflowId
): NotificationChannel {
  return isDownlineTelegramWorkflowId(workflow) ? 'telegram' : 'whatsapp';
}

export function getRecipientRoleForWorkflow(
  workflow: NotificationWorkflowId
): NotificationRecipientRole {
  if (isDownlineTelegramWorkflowId(workflow)) return 'downline';
  if (workflow === 'funnel_link_reply' || workflow === 'conversion_reply') return 'inbound_contact';
  return 'lead';
}

export type OutboundJobStatus =
  | 'pending'
  | 'processing'
  | 'accepted'
  | 'failed_retryable'
  | 'dead_letter'
  | 'uncertain_timeout'
  | 'suppressed'
  | 'cancelled'
  | 'blocked_provider_unavailable';

export const TELEGRAM_UNAVAILABLE_REASON_CODES = new Set([
  'TELEGRAM_NOT_IMPLEMENTED',
  'TELEGRAM_NOT_CONFIGURED',
  'TELEGRAM_NOT_ACTIVATED',
]);

export function isTelegramUnavailableReason(reasonCode: string | null | undefined): boolean {
  return Boolean(reasonCode && TELEGRAM_UNAVAILABLE_REASON_CODES.has(reasonCode));
}

export function isWhatsAppNotificationsDisabledReason(
  reasonCode: string | null | undefined
): boolean {
  return reasonCode === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE;
}

export interface OutboundJobFlagSync {
  table: 'leads' | 'webinar_registrations';
  id: number;
  column: 'dropoff_nudge_sent' | 'reminder_24h_sent' | 'reminder_1h_sent';
  nudgeStage?: number;
  morningIstDate?: string;
}

export interface WhatsAppOutboundJobPayload {
  variables: Record<string, unknown>;
  campaignNameOverride?: string;
  flagSync?: OutboundJobFlagSync;
  sentIstDate?: string;
  metadata?: Record<string, unknown>;
}

export interface WhatsAppOutboundJobRow {
  id: number;
  job_key: string;
  channel?: NotificationChannel;
  recipient_role?: NotificationRecipientRole;
  workflow: NotificationWorkflowId;
  lead_id: number | null;
  webinar_registration_id: number | null;
  downline_id?: number | null;
  phone_key: string;
  destination_phone: string;
  destination_ref?: string | null;
  recipient_name: string;
  payload: WhatsAppOutboundJobPayload;
  status: OutboundJobStatus;
  provider: string | null;
  provider_message_id: string | null;
  attempts: number;
  max_attempts: number;
  scheduled_for?: string | Date | null;
  expires_at?: string | Date | null;
  next_attempt_at: string | Date;
  locked_at: string | Date | null;
  last_http_status: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  accepted_at: string | Date | null;
  reconciled_at: string | Date | null;
  cancelled_at?: string | Date | null;
  cancel_reason?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface EnqueueWhatsAppJobInput<W extends NotificationWorkflowId = NotificationWorkflowId> {
  jobKey: string;
  channel?: NotificationChannel;
  recipientRole?: NotificationRecipientRole;
  workflow: W;
  destinationPhone?: string;
  destinationRef?: string | null;
  recipientName?: string;
  variables: NotificationWorkflowVariablesMap[W];
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  downlineId?: number | null;
  scheduledFor?: string | Date | null;
  expiresAt?: string | Date | null;
  sentIstDate?: string | null;
  metadata?: Record<string, unknown>;
  flagSync?: OutboundJobFlagSync;
  maxAttempts?: number;
}

export interface TelegramSendRequest {
  workflow: NotificationWorkflowId;
  downlineId: number | null;
  destinationRef?: string | null;
  recipientName: string;
  variables: Record<string, unknown>;
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  jobId?: number | null;
  jobKey?: string | null;
  timeoutMs?: number;
}

export interface WhatsAppJobsDeps {
  runner?: QueryRunner;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  sendTelegramNotification?: (req: TelegramSendRequest) => Promise<WhatsAppSendResult>;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  attemptBudget?: CronAttemptBudget;
}

const VALID_FLAG_TABLES = new Set(['leads', 'webinar_registrations']);
const VALID_FLAG_COLUMNS = new Set([
  'dropoff_nudge_sent',
  'reminder_24h_sent',
  'reminder_1h_sent',
]);

export function parseJobPayload(raw: unknown): WhatsAppOutboundJobPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { variables: {} };
  }
  const rec = raw as Record<string, unknown>;
  const variables =
    rec.variables && typeof rec.variables === 'object' && !Array.isArray(rec.variables)
      ? (rec.variables as Record<string, unknown>)
      : {};
  const campaignNameOverride =
    typeof rec.campaignNameOverride === 'string' && rec.campaignNameOverride.trim()
      ? rec.campaignNameOverride.trim()
      : undefined;

  let flagSync: OutboundJobFlagSync | undefined;
  if (rec.flagSync && typeof rec.flagSync === 'object' && !Array.isArray(rec.flagSync)) {
    const f = rec.flagSync as Record<string, unknown>;
    if (
      typeof f.table === 'string' &&
      VALID_FLAG_TABLES.has(f.table) &&
      typeof f.column === 'string' &&
      VALID_FLAG_COLUMNS.has(f.column) &&
      typeof f.id === 'number' &&
      Number.isInteger(f.id) &&
      f.id > 0
    ) {
      flagSync = {
        table: f.table as OutboundJobFlagSync['table'],
        id: f.id,
        column: f.column as OutboundJobFlagSync['column'],
        ...(typeof f.nudgeStage === 'number' && Number.isInteger(f.nudgeStage)
          ? { nudgeStage: f.nudgeStage }
          : {}),
        ...(typeof f.morningIstDate === 'string' && f.morningIstDate.trim()
          ? { morningIstDate: f.morningIstDate.trim() }
          : {}),
      };
    }
  }

  const sentIstDate =
    typeof rec.sentIstDate === 'string' && rec.sentIstDate.trim()
      ? rec.sentIstDate.trim()
      : undefined;
  const metadata =
    rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)
      ? (rec.metadata as Record<string, unknown>)
      : undefined;

  return { variables, campaignNameOverride, flagSync, sentIstDate, metadata };
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function schedulePendingOutboundJob<W extends NotificationWorkflowId>(
  input: EnqueueWhatsAppJobInput<W>,
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow | null> {
  const cleanJobKey = input.jobKey.trim().slice(0, 128);
  const channel = input.channel ?? getNotificationChannelForWorkflow(input.workflow);
  const recipientRole = input.recipientRole ?? getRecipientRoleForWorkflow(input.workflow);
  const rawDestPhone = (input.destinationPhone || '').trim();
  const phoneKey =
    channel === 'whatsapp'
      ? normalizePhoneKey(rawDestPhone) || rawDestPhone.slice(0, 32)
      : '';
  const destinationPhone = channel === 'whatsapp' ? rawDestPhone.slice(0, 32) : '';
  const destinationRef = input.destinationRef ? input.destinationRef.trim().slice(0, 128) : null;
  const recipientName = (input.recipientName || '').trim().slice(0, 120);
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 5)));
  const scheduledIso = toIsoOrNull(input.scheduledFor);
  const expiresIso = toIsoOrNull(input.expiresAt);
  const payload: WhatsAppOutboundJobPayload = {
    variables: { ...(input.variables as Record<string, unknown>) },
    ...(input.flagSync ? { flagSync: input.flagSync } : {}),
    ...(input.sentIstDate ? { sentIstDate: input.sentIstDate } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };

  const res = await runner.query<WhatsAppOutboundJobRow>(
    `INSERT INTO whatsapp_outbound_jobs (
      job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, downline_id, phone_key,
      destination_phone, destination_ref, recipient_name, payload, status, attempts, max_attempts,
      scheduled_for, expires_at, next_attempt_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8,
      $9, $10, $11, $12::jsonb, 'pending', 0, $13,
      COALESCE($14::timestamptz, NOW()), $15::timestamptz, COALESCE($14::timestamptz, NOW()), NOW()
    )
    ON CONFLICT (job_key) DO NOTHING
    RETURNING *`,
    [
      cleanJobKey,
      channel,
      recipientRole,
      input.workflow,
      input.leadId ?? null,
      input.webinarRegistrationId ?? null,
      input.downlineId ?? null,
      phoneKey,
      destinationPhone,
      destinationRef,
      recipientName,
      JSON.stringify(payload),
      maxAttempts,
      scheduledIso,
      expiresIso,
    ]
  );

  return res.rows[0] ?? null;
}

export async function cancelOutboundJobById(
  id: number,
  reason: string,
  runner: QueryRunner = getPool(),
  nextStatus: 'cancelled' | 'suppressed' = 'cancelled'
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE whatsapp_outbound_jobs
     SET status = $2,
         cancelled_at = COALESCE(cancelled_at, NOW()),
         cancel_reason = COALESCE(cancel_reason, $3),
         locked_at = NULL,
         updated_at = NOW()
     WHERE id = $1
       AND status IN ('pending', 'failed_retryable', 'processing')
     RETURNING id`,
    [id, nextStatus, reason.slice(0, 200)]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

/**
 * Durably records a blocked outbound notification in 'blocked_provider_unavailable' state
 * (attempts = 0) so unconfigured/disabled notifications are NEVER marked sent/delivered,
 * never consume an outbound HTTP attempt, never enter retry loops, and do not become
 * automatically dispatchable when a global kill switch is later re-enabled.
 */
export async function recordBlockedOutboundJob<W extends NotificationWorkflowId>(
  input: EnqueueWhatsAppJobInput<W> & {
    reasonCode: string;
    reasonMessage: string;
    provider?: 'telegram' | 'wanotifier';
  },
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow | null> {
  const cleanJobKey = input.jobKey.trim().slice(0, 128);
  const channel = input.channel ?? getNotificationChannelForWorkflow(input.workflow);
  const recipientRole = input.recipientRole ?? getRecipientRoleForWorkflow(input.workflow);
  const provider = input.provider ?? (channel === 'telegram' ? 'telegram' : 'wanotifier');
  const rawDestPhone = (input.destinationPhone || '').trim();
  const phoneKey =
    channel === 'whatsapp'
      ? normalizePhoneKey(rawDestPhone) || rawDestPhone.slice(0, 32)
      : '';
  const destinationPhone = channel === 'whatsapp' ? rawDestPhone.slice(0, 32) : '';
  const recipientName = (input.recipientName || '').trim().slice(0, 120);
  const destinationRef = input.destinationRef ? input.destinationRef.trim().slice(0, 128) : null;
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 5)));
  const scheduledIso = toIsoOrNull(input.scheduledFor) || new Date().toISOString();
  const expiresIso = toIsoOrNull(input.expiresAt);
  const payload: WhatsAppOutboundJobPayload = {
    variables: { ...(input.variables as Record<string, unknown>) },
    ...(input.flagSync ? { flagSync: input.flagSync } : {}),
    ...(input.sentIstDate ? { sentIstDate: input.sentIstDate } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };

  const res = await runner.query<WhatsAppOutboundJobRow>(
    `INSERT INTO whatsapp_outbound_jobs (
      job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, downline_id, phone_key,
      destination_phone, destination_ref, recipient_name, payload, status, provider, attempts, max_attempts,
      scheduled_for, expires_at, next_attempt_at, last_error_code, last_error_message, updated_at
    ) VALUES (
      $1, $14, $15, $2, $3, $4, $5, $16,
      $17, $6, $7, $8::jsonb, 'blocked_provider_unavailable', $18, 0, $9,
      $10::timestamptz, $11::timestamptz, $10::timestamptz, $12, $13, NOW()
    )
    ON CONFLICT (job_key) DO NOTHING
    RETURNING *`,
    [
      cleanJobKey,
      input.workflow,
      input.leadId ?? null,
      input.webinarRegistrationId ?? null,
      input.downlineId ?? null,
      destinationRef,
      recipientName,
      JSON.stringify(payload),
      maxAttempts,
      scheduledIso,
      expiresIso,
      input.reasonCode.slice(0, 64),
      input.reasonMessage.slice(0, 300),
      channel,
      recipientRole,
      phoneKey,
      destinationPhone,
      provider,
    ]
  );

  return res.rows[0] ?? null;
}

export async function markOutboundJobBlockedUnavailable(
  id: number,
  reasonCode: string,
  reasonMessage: string,
  runner: QueryRunner = getPool(),
  provider: 'telegram' | 'wanotifier' = 'telegram'
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'blocked_provider_unavailable',
         provider = COALESCE(provider, $4),
         locked_at = NULL,
         last_error_code = $2,
         last_error_message = $3,
         updated_at = NOW()
     WHERE id = $1
       AND status IN ('pending', 'failed_retryable', 'processing')
     RETURNING id`,
    [id, reasonCode.slice(0, 64), reasonMessage.slice(0, 300), provider]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

export async function syncLegacySentFlag(
  flagSync: OutboundJobFlagSync | undefined,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  if (!flagSync) return false;
  if (!VALID_FLAG_TABLES.has(flagSync.table) || !VALID_FLAG_COLUMNS.has(flagSync.column)) {
    return false;
  }

  let synced = false;
  if (flagSync.table === 'leads' && flagSync.column === 'dropoff_nudge_sent') {
    const res = await runner.query(
      'UPDATE leads SET dropoff_nudge_sent = TRUE WHERE id = $1 AND dropoff_nudge_sent = FALSE',
      [flagSync.id]
    );
    synced = (res.rowCount ?? 0) > 0;
    if (flagSync.nudgeStage && flagSync.nudgeStage > 0) {
      await runner.query(
        'UPDATE leads SET nudge_stage_sent = GREATEST(COALESCE(nudge_stage_sent, 0), $2) WHERE id = $1 AND COALESCE(nudge_stage_sent, 0) < $2',
        [flagSync.id, flagSync.nudgeStage]
      );
    }
    return synced;
  }
  if (flagSync.table === 'leads' && flagSync.column === 'reminder_24h_sent') {
    const res = await runner.query(
      'UPDATE leads SET reminder_24h_sent = TRUE WHERE id = $1 AND reminder_24h_sent = FALSE',
      [flagSync.id]
    );
    synced = (res.rowCount ?? 0) > 0;
    if (flagSync.morningIstDate) {
      await runner.query(
        'UPDATE leads SET last_morning_reminder_date = $2 WHERE id = $1 AND COALESCE(last_morning_reminder_date, \'\') < $2',
        [flagSync.id, flagSync.morningIstDate]
      );
    }
    return synced;
  }
  if (flagSync.table === 'leads' && flagSync.column === 'reminder_1h_sent') {
    const res = await runner.query(
      'UPDATE leads SET reminder_1h_sent = TRUE WHERE id = $1 AND reminder_1h_sent = FALSE',
      [flagSync.id]
    );
    return (res.rowCount ?? 0) > 0;
  }
  if (flagSync.table === 'webinar_registrations' && flagSync.column === 'reminder_24h_sent') {
    const res = await runner.query(
      'UPDATE webinar_registrations SET reminder_24h_sent = TRUE WHERE id = $1 AND COALESCE(reminder_24h_sent, FALSE) = FALSE',
      [flagSync.id]
    );
    synced = (res.rowCount ?? 0) > 0;
    if (flagSync.morningIstDate) {
      await runner.query(
        'UPDATE webinar_registrations SET last_morning_reminder_date = $2 WHERE id = $1 AND COALESCE(last_morning_reminder_date, \'\') < $2',
        [flagSync.id, flagSync.morningIstDate]
      );
    }
    return synced;
  }
  if (flagSync.table === 'webinar_registrations' && flagSync.column === 'reminder_1h_sent') {
    const res = await runner.query(
      'UPDATE webinar_registrations SET reminder_1h_sent = TRUE WHERE id = $1 AND COALESCE(reminder_1h_sent, FALSE) = FALSE',
      [flagSync.id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  return false;
}

export async function claimOrEnqueueOutboundJob<W extends NotificationWorkflowId>(
  input: EnqueueWhatsAppJobInput<W>,
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow | null> {
  const cleanJobKey = input.jobKey.trim().slice(0, 128);
  const channel = input.channel ?? getNotificationChannelForWorkflow(input.workflow);
  const recipientRole = input.recipientRole ?? getRecipientRoleForWorkflow(input.workflow);
  const rawDestPhone = (input.destinationPhone || '').trim();
  const phoneKey =
    channel === 'whatsapp'
      ? normalizePhoneKey(rawDestPhone) || rawDestPhone.slice(0, 32)
      : '';
  const destinationPhone = channel === 'whatsapp' ? rawDestPhone.slice(0, 32) : '';
  const destinationRef = input.destinationRef ? input.destinationRef.trim().slice(0, 128) : null;
  const recipientName = (input.recipientName || '').trim().slice(0, 120);
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 5)));
  const payload: WhatsAppOutboundJobPayload = {
    variables: { ...(input.variables as Record<string, unknown>) },
    ...(input.flagSync ? { flagSync: input.flagSync } : {}),
    ...(input.sentIstDate ? { sentIstDate: input.sentIstDate } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };

  const res = await runner.query<WhatsAppOutboundJobRow>(
    `INSERT INTO whatsapp_outbound_jobs (
      job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, phone_key,
      destination_phone, destination_ref, recipient_name, payload, status, attempts, max_attempts,
      next_attempt_at, locked_at, updated_at, downline_id, scheduled_for, expires_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11::jsonb, 'processing', 1, $12,
      NOW(), NOW(), NOW(), $13, $14::timestamptz, $15::timestamptz
    )
    ON CONFLICT (job_key) DO UPDATE
    SET status = 'processing',
        attempts = whatsapp_outbound_jobs.attempts + 1,
        locked_at = NOW(),
        updated_at = NOW()
    WHERE whatsapp_outbound_jobs.status IN ('pending', 'failed_retryable')
      AND whatsapp_outbound_jobs.next_attempt_at <= NOW()
      AND whatsapp_outbound_jobs.attempts < whatsapp_outbound_jobs.max_attempts
    RETURNING *`,
    [
      cleanJobKey,
      channel,
      recipientRole,
      input.workflow,
      input.leadId ?? null,
      input.webinarRegistrationId ?? null,
      phoneKey,
      destinationPhone,
      destinationRef,
      recipientName,
      JSON.stringify(payload),
      maxAttempts,
      input.downlineId ?? null,
      toIsoOrNull(input.scheduledFor),
      toIsoOrNull(input.expiresAt),
    ]
  );

  return res.rows[0] ?? null;
}

export async function claimExistingDueJob(
  id: number,
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow | null> {
  const res = await runner.query<WhatsAppOutboundJobRow>(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'processing',
         attempts = attempts + 1,
         locked_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
       AND status IN ('pending', 'failed_retryable')
       AND next_attempt_at <= NOW()
       AND attempts < max_attempts
     RETURNING *`,
    [id]
  );
  return res.rows[0] ?? null;
}

function computeRetryDelaySeconds(attemptNumber: number): number {
  return Math.min(3600, 60 * 2 ** Math.max(0, attemptNumber - 1));
}

export async function releaseUnstartedClaimedJob(
  id: number,
  reasonMessage: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE whatsapp_outbound_jobs
     SET status = CASE WHEN attempts <= 1 THEN 'pending' ELSE 'failed_retryable' END,
         attempts = GREATEST(0, attempts - 1),
         locked_at = NULL,
         last_error_code = 'BUDGET_DEFERRED',
         last_error_message = $2,
         updated_at = NOW()
     WHERE id = $1
       AND status = 'processing'
     RETURNING id`,
    [id, reasonMessage.slice(0, 300)]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

export async function finalizeOutboundJobFromResult(
  job: WhatsAppOutboundJobRow,
  result: WhatsAppSendResult,
  runner: QueryRunner = getPool(),
  nowMs = Date.now()
): Promise<{
  finalStatus: OutboundJobStatus;
  flagSynced: boolean;
}> {
  if (result.accepted) {
    const acceptedIso = new Date(nowMs).toISOString();
    try {
      await runner.query(
        `UPDATE whatsapp_outbound_jobs
         SET status = 'accepted',
             provider = $2,
             provider_message_id = $3,
             locked_at = NULL,
             last_http_status = $4,
             last_error_code = NULL,
             last_error_message = NULL,
             accepted_at = COALESCE(accepted_at, $5::timestamptz),
             updated_at = NOW()
         WHERE id = $1`,
        [
          job.id,
          result.provider,
          result.providerMessageId ? result.providerMessageId.slice(0, 128) : null,
          result.httpStatus ?? null,
          acceptedIso,
        ]
      );
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'DB_ERROR';
      console.error(
        `[Outbox] CRITICAL: FINALIZE_AFTER_ACCEPT_FAILED jobId=${job.id} workflow=${job.workflow} provider=${result.provider} errorCode=${code}; leaving job in processing for uncertain_timeout recovery (no auto-retry).`
      );
      throw err;
    }
    const parsedPayload = parseJobPayload(job.payload);
    const flagSynced = await syncLegacySentFlag(parsedPayload.flagSync, runner);
    return { finalStatus: 'accepted', flagSynced };
  }

  // Only safe to release without consuming an attempt or applying retry backoff
  // when zero provider HTTP transmission occurred.
  if (result.errorCode === 'BUDGET_DEFERRED' && result.attempts === 0) {
    await releaseUnstartedClaimedJob(
      job.id,
      result.errorMessage || 'Deferred before provider request due to execution budget.',
      runner
    );
    return {
      finalStatus: job.attempts <= 1 ? 'pending' : 'failed_retryable',
      flagSynced: false,
    };
  }

  let nextStatus: OutboundJobStatus;
  let nextAttemptAtIso: string | null = null;
  const rollbackAttemptCount =
    result.state === 'provider_unavailable' && result.attempts === 0;

  if (result.state === 'provider_unavailable') {
    nextStatus = 'blocked_provider_unavailable';
  } else if (result.state === 'suppressed_opt_out' || result.state === 'suppressed_no_consent') {
    nextStatus = 'suppressed';
  } else if (result.state === 'uncertain_timeout') {
    nextStatus = 'uncertain_timeout';
  } else if (result.retryable && job.attempts < job.max_attempts) {
    nextStatus = 'failed_retryable';
    const baseBackoffSec = computeRetryDelaySeconds(job.attempts);
    const providerRetrySec =
      typeof result.retryAfterSeconds === 'number' &&
      Number.isFinite(result.retryAfterSeconds) &&
      result.retryAfterSeconds > 0
        ? Math.min(86_400, Math.ceil(result.retryAfterSeconds))
        : 0;
    const backoffSec = Math.max(baseBackoffSec, providerRetrySec);
    nextAttemptAtIso = new Date(nowMs + backoffSec * 1000).toISOString();
  } else {
    nextStatus = 'dead_letter';
  }

  await runner.query(
    `UPDATE whatsapp_outbound_jobs
     SET status = $2,
         provider = $3,
         attempts = CASE WHEN $8::boolean THEN GREATEST(0, attempts - 1) ELSE attempts END,
         locked_at = NULL,
         last_http_status = $4,
         last_error_code = $5,
         last_error_message = $6,
         next_attempt_at = COALESCE($7::timestamptz, next_attempt_at),
         updated_at = NOW()
     WHERE id = $1`,
    [
      job.id,
      nextStatus,
      result.provider,
      result.httpStatus ?? null,
      result.errorCode ? result.errorCode.slice(0, 64) : null,
      result.errorMessage ? result.errorMessage.slice(0, 300) : null,
      nextAttemptAtIso,
      rollbackAttemptCount,
    ]
  );

  return { finalStatus: nextStatus, flagSynced: false };
}

export async function executeClaimedOutboundJob(
  job: WhatsAppOutboundJobRow,
  deps: WhatsAppJobsDeps = {}
): Promise<{
  finalStatus: OutboundJobStatus;
  flagSynced: boolean;
  result: WhatsAppSendResult;
}> {
  const runner = deps.runner ?? getPool();
  const notify = deps.sendWhatsAppNotification ?? sendWhatsAppNotification;
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const payload = parseJobPayload(job.payload);
  const channel = job.channel ?? getNotificationChannelForWorkflow(job.workflow);

  let result: WhatsAppSendResult;
  if (channel === 'telegram' || isDownlineTelegramWorkflowId(job.workflow)) {
    const dispatchTelegram =
      deps.sendTelegramNotification ??
      (deps.runner ? createTelegramNotificationService({ runner: deps.runner }) : sendDownlineTelegramNotification);
    let telegramTimeoutMs: number | undefined;
    if (deps.attemptBudget) {
      const avail = Math.floor(
        deps.attemptBudget.remainingProcessingMs() - deps.attemptBudget.minFinalizeBufferMs
      );
      if (avail < deps.attemptBudget.minAttemptMs) {
        const deferredMessage =
          'Insufficient remaining execution budget before starting Telegram send; deferred safely.';
        await releaseUnstartedClaimedJob(job.id, deferredMessage, runner);
        return {
          finalStatus: job.attempts <= 1 ? 'pending' : 'failed_retryable',
          flagSynced: false,
          result: {
            ok: false,
            accepted: false,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: 'failed_transient',
            retryable: true,
            provider: 'telegram',
            workflow: job.workflow,
            recipientPhone: null,
            httpStatus: null,
            providerMessageId: null,
            providerResponse: null,
            errorCategory: 'network_timeout',
            errorCode: 'BUDGET_DEFERRED',
            errorMessage: deferredMessage,
            attempts: 0,
          },
        };
      }
      telegramTimeoutMs = Math.min(deps.attemptBudget.maxTimeoutMs, avail);
    }
    result = await dispatchTelegram({
      workflow: job.workflow,
      downlineId: job.downline_id ?? null,
      destinationRef: job.destination_ref ?? null,
      recipientName: job.recipient_name,
      variables: payload.variables,
      leadId: job.lead_id,
      webinarRegistrationId: job.webinar_registration_id,
      jobId: job.id,
      jobKey: job.job_key,
      ...(telegramTimeoutMs !== undefined ? { timeoutMs: telegramTimeoutMs } : {}),
    });
  } else {
    const leadWorkflow = job.workflow as LeadWhatsAppWorkflowId;
    const env = (deps.getEnv ?? (() => process.env))();
    if (!isWhatsAppLeadNotificationsEnabled(env)) {
      result = {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'provider_unavailable',
        retryable: false,
        provider: 'wanotifier',
        workflow: leadWorkflow,
        recipientPhone: job.destination_phone || null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'configuration_error',
        errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
        errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        attempts: 0,
      };
    } else {
      result = await notify({
        workflow: leadWorkflow,
        destinationPhone: job.destination_phone,
        recipientName: job.recipient_name,
        variables: payload.variables as LeadWhatsAppWorkflowVariablesMap[typeof leadWorkflow],
        leadId: job.lead_id,
        webinarRegistrationId: job.webinar_registration_id,
        sentIstDate: payload.sentIstDate ?? null,
        jobId: job.id,
        jobKey: job.job_key,
        ...(deps.attemptBudget ? { attemptBudget: deps.attemptBudget } : {}),
      });
    }
  }

  const finalized = await finalizeOutboundJobFromResult(job, result, runner, nowMs);
  return {
    finalStatus: finalized.finalStatus,
    flagSynced: finalized.flagSynced,
    result,
  };
}

export type PreClaimJobDecision =
  | { action: 'dispatch' }
  | { action: 'cancel'; reason: string; status: 'cancelled' | 'suppressed' }
  | {
      action: 'block_unavailable';
      reason: string;
      message: string;
      provider: 'telegram' | 'wanotifier';
    }
  | { action: 'defer' };

/**
 * Dispatches an ALREADY-PERSISTED durable outbox job by its database ID.
 * - Never creates a second job row.
 * - Optionally runs live pre-claim eligibility validation (recipient opt-out/consent,
 *   erasure, booking cancellation, DL Telegram identity, global kill switches).
 * - Uses the atomic `claimExistingDueJob()` guard so immediate post-commit dispatch
 *   racing against cron produces at most one claim and one provider invocation.
 */
export async function dispatchPersistedOutboundJobById(
  jobId: number,
  deps: WhatsAppJobsDeps & {
    beforeClaimCheck?: (
      job: WhatsAppOutboundJobRow,
      runner: QueryRunner
    ) => Promise<PreClaimJobDecision>;
  } = {}
): Promise<{
  claimed: boolean;
  attempts?: number;
  finalStatus?: OutboundJobStatus;
  flagSynced?: boolean;
  result?: WhatsAppSendResult;
}> {
  const runner = deps.runner ?? getPool();
  const env = (deps.getEnv ?? (() => process.env))();
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();

  const existingRes = await runner.query<WhatsAppOutboundJobRow>(
    'SELECT * FROM whatsapp_outbound_jobs WHERE id = $1 LIMIT 1',
    [jobId]
  );
  const candidate = existingRes.rows[0];
  if (!candidate) {
    return { claimed: false };
  }
  if (candidate.status !== 'pending' && candidate.status !== 'failed_retryable') {
    return { claimed: false, finalStatus: candidate.status };
  }

  if (candidate.expires_at) {
    const expiresMs = new Date(candidate.expires_at).getTime();
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      const cancelled = await cancelOutboundJobById(
        candidate.id,
        'expired_before_dispatch',
        runner,
        'cancelled'
      );
      return {
        claimed: false,
        finalStatus: cancelled ? 'cancelled' : candidate.status,
      };
    }
  }

  if (deps.beforeClaimCheck) {
    const decision = await deps.beforeClaimCheck(candidate, runner);
    if (decision.action === 'cancel') {
      const changed = await cancelOutboundJobById(
        candidate.id,
        decision.reason,
        runner,
        decision.status
      );
      return {
        claimed: false,
        finalStatus: changed ? decision.status : candidate.status,
      };
    }
    if (decision.action === 'block_unavailable') {
      const changed = await markOutboundJobBlockedUnavailable(
        candidate.id,
        decision.reason,
        decision.message,
        runner,
        decision.provider
      );
      return {
        claimed: false,
        finalStatus: changed ? 'blocked_provider_unavailable' : candidate.status,
      };
    }
    if (decision.action === 'defer') {
      return { claimed: false, finalStatus: candidate.status };
    }
  }

  const isTelegramJob =
    candidate.channel === 'telegram' || isDownlineTelegramWorkflowId(candidate.workflow);
  if (!isTelegramJob && !isWhatsAppLeadNotificationsEnabled(env)) {
    const changed = await markOutboundJobBlockedUnavailable(
      candidate.id,
      WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
      WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
      runner,
      'wanotifier'
    );
    return {
      claimed: false,
      finalStatus: changed ? 'blocked_provider_unavailable' : candidate.status,
    };
  }

  const claimedJob = await claimExistingDueJob(candidate.id, runner);
  if (!claimedJob) {
    return { claimed: false };
  }
  const executed = await executeClaimedOutboundJob(claimedJob, deps);
  return {
    claimed: true,
    attempts: claimedJob.attempts,
    finalStatus: executed.finalStatus,
    flagSynced: executed.flagSynced,
    result: executed.result,
  };
}

/**
 * Enqueues a durable outbox job and attempts immediate delivery once claimed.
 * Safe across restarts and concurrent triggers via UNIQUE(job_key).
 */
export async function enqueueAndDispatchWhatsAppJob<W extends NotificationWorkflowId>(
  input: EnqueueWhatsAppJobInput<W>,
  deps: WhatsAppJobsDeps = {}
): Promise<{
  claimed: boolean;
  attempts?: number;
  finalStatus?: OutboundJobStatus;
  flagSynced?: boolean;
  result?: WhatsAppSendResult;
}> {
  const runner = deps.runner ?? getPool();
  const claimedJob = await claimOrEnqueueOutboundJob(input, runner);
  if (!claimedJob) {
    return { claimed: false };
  }
  const executed = await executeClaimedOutboundJob(claimedJob, deps);
  return {
    claimed: true,
    attempts: claimedJob.attempts,
    finalStatus: executed.finalStatus,
    flagSynced: executed.flagSynced,
    result: executed.result,
  };
}

/**
 * Recovers jobs orphaned in 'processing' state after a mid-flight server crash/restart.
 * Moves stale locked jobs to 'uncertain_timeout' so operators reconcile instead of blindly resending.
 */
export async function recoverStaleProcessingJobs(
  runner: QueryRunner = getPool()
): Promise<number> {
  const res = await runner.query<{ id: number }>(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'uncertain_timeout',
         locked_at = NULL,
         last_error_code = COALESCE(last_error_code, 'PROCESSING_INTERRUPTED'),
         last_error_message = COALESCE(
           last_error_message,
           'Worker stopped before provider confirmation was persisted; reconcile before retrying.'
         ),
         updated_at = NOW()
     WHERE status = 'processing'
       AND locked_at <= NOW() - INTERVAL '5 minutes'
     RETURNING id`
  );
  return res.rowCount ?? res.rows.length;
}

/**
 * Syncs leads/webinar_registrations legacy boolean flags for jobs already marked 'accepted'
 * in case a restart interrupted post-send flag updates. Never re-calls providers.
 */
export async function reconcileAcceptedJobFlags(
  runner: QueryRunner = getPool(),
  limit = 100
): Promise<number> {
  const res = await runner.query<WhatsAppOutboundJobRow>(
    `SELECT id, payload
     FROM whatsapp_outbound_jobs
     WHERE status = 'accepted'
       AND (
         (lead_id IS NOT NULL AND workflow IN (
           'video_dropoff_nudge',
           'crestline_nudge_01_gentle',
           'crestline_nudge_02_interest',
           'crestline_nudge_03_action'
         ))
         OR workflow IN (
           'session_reminder',
           'crestline_reminder_booking',
           'crestline_reminder_event_day',
           'crestline_reminder_final_lead'
         )
       )
       AND updated_at >= NOW() - INTERVAL '7 days'
     ORDER BY id DESC
     LIMIT $1`,
    [limit]
  );

  let synced = 0;
  for (const row of res.rows) {
    const parsed = parseJobPayload(row.payload);
    if (await syncLegacySentFlag(parsed.flagSync, runner)) {
      synced += 1;
    }
  }
  return synced;
}

export async function findDueRetryableOutboundJobs(
  limit = 100,
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow[]> {
  // Prioritize time-sensitive reminders expiring within the next 2 hours (soonest expiry first)
  // so non-expiring nudges cannot push imminent session reminders past expiry.
  const res = await runner.query<WhatsAppOutboundJobRow>(
    `SELECT *
     FROM whatsapp_outbound_jobs
     WHERE status IN ('pending', 'failed_retryable')
       AND next_attempt_at <= NOW()
       AND attempts < max_attempts
     ORDER BY
       CASE
         WHEN expires_at IS NOT NULL
           AND expires_at > NOW()
           AND expires_at <= NOW() + INTERVAL '2 hours'
           AND workflow IN (
             'crestline_reminder_final_lead',
             'crestline_reminder_final_dl',
             'crestline_reminder_event_day',
             'crestline_reminder_booking',
             'session_reminder'
           )
         THEN 0
         ELSE 1
       END ASC,
       CASE
         WHEN expires_at IS NOT NULL
           AND expires_at > NOW()
           AND expires_at <= NOW() + INTERVAL '2 hours'
           AND workflow IN (
             'crestline_reminder_final_lead',
             'crestline_reminder_final_dl',
             'crestline_reminder_event_day',
             'crestline_reminder_booking',
             'session_reminder'
           )
         THEN expires_at
         ELSE NULL
       END ASC NULLS LAST,
       next_attempt_at ASC,
       id ASC
     LIMIT $1`,
    [limit]
  );
  return res.rows;
}

export async function reconcileOutboundWhatsAppJob(
  jobId: number,
  action: 'confirm_sent' | 'requeue_retry',
  options: {
    providerMessageId?: string | null;
    telegramOperational?: boolean;
    whatsappOperational?: boolean;
  } = {},
  runner: QueryRunner = getPool()
): Promise<{
  found: boolean;
  blocked?: boolean;
  error?: string;
  status?: OutboundJobStatus;
  flagSynced?: boolean;
}> {
  const existingRes = await runner.query<WhatsAppOutboundJobRow>(
    'SELECT * FROM whatsapp_outbound_jobs WHERE id = $1 LIMIT 1',
    [jobId]
  );
  const job = existingRes.rows[0];
  if (!job) {
    return { found: false };
  }

  const isTelegramJob = job.channel === 'telegram' || isDownlineTelegramWorkflowId(job.workflow);
  const nowIso = new Date().toISOString();
  if (action === 'confirm_sent') {
    if (
      job.status === 'blocked_provider_unavailable' ||
      isTelegramUnavailableReason(job.last_error_code) ||
      isWhatsAppNotificationsDisabledReason(job.last_error_code)
    ) {
      return {
        found: true,
        blocked: true,
        status: job.status,
        error: isTelegramJob
          ? 'Cannot mark a blocked/unavailable Telegram notification as sent or delivered until Telegram integration is active.'
          : 'Cannot mark a blocked/disabled WhatsApp notification as sent or delivered (no outbound HTTP request was attempted).',
      };
    }
    const cleanMsgId =
      options.providerMessageId && options.providerMessageId.trim()
        ? options.providerMessageId.trim().slice(0, 128)
        : job.provider_message_id;

    await runner.query(
      `UPDATE whatsapp_outbound_jobs
       SET status = 'accepted',
           provider_message_id = $2,
           accepted_at = COALESCE(accepted_at, $3::timestamptz),
           reconciled_at = $3::timestamptz,
           locked_at = NULL,
           last_error_code = NULL,
           last_error_message = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [jobId, cleanMsgId, nowIso]
    );

    await runner.query(
      `UPDATE whatsapp_message_logs
       SET reconciled_at = COALESCE(reconciled_at, $2::timestamptz),
           updated_at = NOW()
       WHERE job_id = $1 OR (lead_id = $3 AND workflow = $4 AND status = 'uncertain_timeout' AND reconciled_at IS NULL)`,
      [jobId, nowIso, job.lead_id, job.workflow]
    );

    const parsed = parseJobPayload(job.payload);
    const flagSynced = await syncLegacySentFlag(parsed.flagSync, runner);
    return { found: true, status: 'accepted', flagSynced };
  }

  // action === 'requeue_retry'
  if (job.status === 'blocked_provider_unavailable') {
    if (isTelegramJob) {
      if (options.telegramOperational !== true) {
        return {
          found: true,
          blocked: true,
          status: job.status,
          error:
            'Telegram outbound delivery is not currently operational (check configuration and TELEGRAM_DL_NOTIFICATIONS_ENABLED); blocked job cannot be requeued yet.',
        };
      }
    } else if (options.whatsappOperational !== true) {
      return {
        found: true,
        blocked: true,
        status: job.status,
        error:
          'WhatsApp lead outbound delivery is disabled (WHATSAPP_LEAD_NOTIFICATIONS_ENABLED is not explicitly "true"); blocked job cannot be requeued.',
      };
    }
    await runner.query(
      `UPDATE whatsapp_outbound_jobs
       SET status = 'failed_retryable',
           reconciled_at = $2::timestamptz,
           next_attempt_at = NOW(),
           locked_at = NULL,
           attempts = 0,
           last_error_code = NULL,
           last_error_message = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [jobId, nowIso]
    );
    return { found: true, status: 'failed_retryable', flagSynced: false };
  }

  // Prevent bypassing the global WhatsApp kill switch via admin retry/requeue on any WhatsApp job.
  if (!isTelegramJob && options.whatsappOperational === false) {
    return {
      found: true,
      blocked: true,
      status: job.status,
      error:
        'WhatsApp lead outbound delivery is disabled (WHATSAPP_LEAD_NOTIFICATIONS_ENABLED is not explicitly "true"); WhatsApp job cannot be requeued for retry.',
    };
  }

  await runner.query(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'failed_retryable',
         reconciled_at = $2::timestamptz,
         next_attempt_at = NOW(),
         locked_at = NULL,
         max_attempts = GREATEST(max_attempts, attempts + 1),
         updated_at = NOW()
     WHERE id = $1`,
    [jobId, nowIso]
  );

  await runner.query(
    `UPDATE whatsapp_message_logs
     SET reconciled_at = COALESCE(reconciled_at, $2::timestamptz),
         updated_at = NOW()
     WHERE job_id = $1 OR (lead_id = $3 AND workflow = $4 AND status = 'uncertain_timeout' AND reconciled_at IS NULL)`,
    [jobId, nowIso, job.lead_id, job.workflow]
  );

  return { found: true, status: 'failed_retryable', flagSynced: false };
}

export interface HonestDeliveryStages {
  requestAttempted: boolean;
  providerAccepted: boolean | null;
  messageSent: 'confirmed_manual' | null;
  messageDelivered: null;
  messageRead: null;
  messageFailed: boolean;
  blockedUnavailable: boolean;
  reconciliationRequired: boolean;
  reconciliationSource: 'wanotifier_dashboard_logs' | 'telegram_bot_api' | 'historical_aisensy' | null;
  honestSummary: string;
}

export function deriveWhatsAppDeliveryStages(input: {
  status: string;
  provider?: string | null;
  attempts?: number | null;
  accepted?: boolean | null;
  accepted_at?: string | Date | null;
  reconciled_at?: string | Date | null;
  last_error_code?: string | null;
  cancel_reason?: string | null;
}): HonestDeliveryStages {
  const status = String(input.status || '').trim().toLowerCase();
  const provider = String(input.provider || '').trim().toLowerCase();
  const lastErrorCode = String(input.last_error_code || '').trim();
  const cancelReason = String(input.cancel_reason || '').trim();
  const attempts = Number(input.attempts ?? 0);
  const isBlockedUnavailable =
    status === 'blocked_provider_unavailable' || status === 'provider_unavailable';
  const isSuppressed =
    status === 'suppressed' || status === 'suppressed_opt_out' || status === 'suppressed_no_consent';
  const isCancelled = status === 'cancelled';
  const isDeferred =
    lastErrorCode === 'BUDGET_DEFERRED' &&
    (status === 'pending' || status === 'failed_retryable');
  const requestAttempted = !isBlockedUnavailable && !isSuppressed && !isCancelled && attempts > 0;

  const isAccepted =
    !isBlockedUnavailable &&
    (status === 'accepted' || input.accepted === true || Boolean(input.accepted_at));
  const isFailed =
    !isBlockedUnavailable &&
    !isDeferred &&
    (status === 'dead_letter' ||
      status === 'rejected_permanent' ||
      status === 'failed_transient' ||
      status === 'failed_retryable');
  const isUncertain = status === 'uncertain_timeout';

  const providerAccepted: boolean | null = isAccepted ? true : isFailed ? false : null;
  const messageSent: 'confirmed_manual' | null =
    isAccepted && Boolean(input.reconciled_at) ? 'confirmed_manual' : null;
  const reconciliationSource =
    provider === 'wanotifier'
      ? 'wanotifier_dashboard_logs'
      : provider === 'telegram'
        ? 'telegram_bot_api'
        : provider === 'aisensy'
          ? 'historical_aisensy'
          : null;

  let honestSummary = 'Pending attempt';
  if (isBlockedUnavailable) {
    honestSummary =
      lastErrorCode === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE ||
      provider === 'wanotifier'
        ? 'Blocked: Outbound WhatsApp lead notifications are disabled (WHATSAPP_LEAD_NOTIFICATIONS_ENABLED is not "true") — retained in outbox (no HTTP attempt, not delivered)'
        : 'Blocked: Telegram delivery is unavailable (unconfigured or global kill switch disabled) — retained in outbox (no WhatsApp fallback, not delivered)';
  } else if (isDeferred) {
    honestSummary =
      'Deferred before provider request (cron execution budget reserve reached); retained for next cycle';
  } else if (isCancelled) {
    honestSummary =
      cancelReason === 'prior_nudge_marketing_restricted_131049'
        ? 'Cancelled before send (held after prior Meta 131049 marketing restriction; consent unchanged, pending provider guidance)'
        : cancelReason === 'duplicate_nudge_phone_journey_already_sent'
          ? 'Cancelled before send (duplicate overlapping nudge journey already sent for this phone)'
          : 'Cancelled before send (booking confirmed, rescheduled, cancelled, or expired)';
  } else if (isSuppressed) {
    honestSummary =
      provider === 'telegram'
        ? 'Suppressed before send (DL Telegram unlinked, disabled, blocked, or opted out)'
        : 'Suppressed before provider request (PostgreSQL opt-out/consent guard)';
  } else if (isUncertain) {
    honestSummary =
      provider === 'telegram'
        ? 'Request attempted; Telegram sendMessage timed out — outcome uncertain (no provider idempotency key; do not blind-retry)'
        : 'Request attempted; outcome uncertain after timeout — verify in provider dashboard logs before retrying';
  } else if (messageSent === 'confirmed_manual') {
    honestSummary =
      'Provider accepted; operator confirmed sent via dashboard logs (delivered/read unverified)';
  } else if (isAccepted) {
    honestSummary =
      provider === 'telegram'
        ? 'Telegram Bot API accepted request (message_id recorded); read status unverified'
        : 'Provider accepted HTTP request; WhatsApp sent/delivered/read status requires WANotifier dashboard check';
  } else if (isFailed) {
    if (lastErrorCode === '131049') {
      honestSummary =
        'Not delivered (Meta 131049): recipient-level marketing ecosystem restriction — no auto-retry, consent unchanged, subsequent marketing nudges held pending provider guidance, utility/unrelated messages unaffected';
    } else if (lastErrorCode === '131026') {
      honestSummary =
        'Failed (Meta 131026): recipient number is invalid or undeliverable on WhatsApp';
    } else if (lastErrorCode === '131050') {
      honestSummary =
        'Not delivered (Meta 131050): recipient opted out of marketing messages on WhatsApp';
    } else {
      honestSummary = 'Request failed at provider or validation';
    }
  }

  return {
    requestAttempted,
    providerAccepted,
    messageSent,
    messageDelivered: null,
    messageRead: null,
    messageFailed: isFailed,
    blockedUnavailable: isBlockedUnavailable,
    reconciliationRequired: isUncertain,
    reconciliationSource,
    honestSummary,
  };
}

export type BlockedTelegramJobClassification =
  | 'expired_or_stale'
  | 'cancelled_or_superseded'
  | 'inactive_downline'
  | 'unlinked_account'
  | 'account_blocked'
  | 'opted_out'
  | 'eligible_for_requeue';

export interface ClassifiedBlockedTelegramJob {
  id: number;
  jobKey: string;
  workflow: string;
  downlineId: number | null;
  leadId: number | null;
  webinarRegistrationId: number | null;
  createdAt: string | Date;
  expiresAt: string | Date | null;
  lastErrorCode: string | null;
  classification: BlockedTelegramJobClassification;
  reason: string;
}

/**
 * Read-only classifier for `blocked_provider_unavailable` Telegram jobs.
 * Never mutates or requeues jobs; prepares operators for controlled post-validation reconciliation.
 */
export async function inspectBlockedTelegramJobs(
  options: { runner?: QueryRunner; limit?: number; nowMs?: number } = {}
): Promise<{
  total: number;
  counts: Record<BlockedTelegramJobClassification, number>;
  jobs: ClassifiedBlockedTelegramJob[];
}> {
  const runner = options.runner ?? getPool();
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 200)));
  const nowMs = options.nowMs ?? Date.now();

  const counts: Record<BlockedTelegramJobClassification, number> = {
    expired_or_stale: 0,
    cancelled_or_superseded: 0,
    inactive_downline: 0,
    unlinked_account: 0,
    account_blocked: 0,
    opted_out: 0,
    eligible_for_requeue: 0,
  };

  const res = await runner.query<
    WhatsAppOutboundJobRow & {
      dl_is_active: boolean | null;
      tg_status: string | null;
      tg_notifications_enabled: boolean | null;
      tg_opted_out: boolean | null;
      lead_booking_status: string | null;
      lead_booking_cancelled_at: string | Date | null;
      lead_appointment_start_at: string | Date | null;
      wr_status: string | null;
      wr_cancelled_at: string | Date | null;
      wr_start_utc: string | Date | null;
    }
  >(
    `SELECT j.*,
            d.is_active AS dl_is_active,
            ta.status AS tg_status,
            ta.notifications_enabled AS tg_notifications_enabled,
            ta.opted_out AS tg_opted_out,
            l.booking_status AS lead_booking_status,
            l.booking_cancelled_at AS lead_booking_cancelled_at,
            l.appointment_start_at AS lead_appointment_start_at,
            wr.status AS wr_status,
            wr.cancelled_at AS wr_cancelled_at,
            wr.webinar_start_utc AS wr_start_utc
     FROM whatsapp_outbound_jobs j
     LEFT JOIN downlines d ON d.id = j.downline_id
     LEFT JOIN LATERAL (
       SELECT status, notifications_enabled, opted_out
       FROM dl_telegram_accounts
       WHERE downline_id = j.downline_id AND status <> 'unbound'
       ORDER BY id DESC
       LIMIT 1
     ) ta ON TRUE
     LEFT JOIN leads l ON l.id = j.lead_id
     LEFT JOIN webinar_registrations wr ON wr.id = j.webinar_registration_id
     WHERE j.channel = 'telegram'
       AND j.status = 'blocked_provider_unavailable'
     ORDER BY j.id ASC
     LIMIT $1`,
    [limit]
  );

  const jobs: ClassifiedBlockedTelegramJob[] = res.rows.map((row) => {
    const payload = parseJobPayload(row.payload);
    const meta = payload.metadata || {};
    let classification: BlockedTelegramJobClassification = 'eligible_for_requeue';
    let reason = 'All booking, downline, and Telegram recipient checks pass for controlled requeue.';

    const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
    const eventStartMetaMs =
      typeof meta.eventStartUtc === 'string' ? Date.parse(meta.eventStartUtc) : NaN;
    const wrStartMs = row.wr_start_utc ? new Date(row.wr_start_utc).getTime() : NaN;
    const apptStartMs = row.lead_appointment_start_at
      ? new Date(row.lead_appointment_start_at).getTime()
      : NaN;

    if (
      (Number.isFinite(expiresMs) && expiresMs <= nowMs) ||
      (Number.isFinite(eventStartMetaMs) && eventStartMetaMs <= nowMs) ||
      (Number.isFinite(wrStartMs) && wrStartMs <= nowMs) ||
      (row.workflow === 'crestline_reminder_final_dl' &&
        Number.isFinite(apptStartMs) &&
        apptStartMs <= nowMs)
    ) {
      classification = 'expired_or_stale';
      reason = 'Job expiration or event start time has already passed.';
    } else if (
      row.webinar_registration_id &&
      (!row.wr_status || row.wr_status === 'cancelled' || row.wr_cancelled_at)
    ) {
      classification = 'cancelled_or_superseded';
      reason = 'Associated webinar registration is missing or cancelled.';
    } else if (
      row.workflow !== 'downline_lead_alert' &&
      row.workflow !== 'conversion_sponsor_discussion_dl' &&
      row.workflow !== 'conversion_ready_to_join_dl' &&
      !row.webinar_registration_id &&
      row.lead_id &&
      (row.lead_booking_cancelled_at || row.lead_booking_status === 'lead')
    ) {
      classification = 'cancelled_or_superseded';
      reason = 'Associated booking was cancelled or reverted to lead status.';
    } else if (!row.downline_id || row.dl_is_active !== true) {
      classification = 'inactive_downline';
      reason = 'Downline leader is missing or inactive.';
    } else if (!row.tg_status) {
      classification = 'unlinked_account';
      reason = 'Downline leader has not linked a verified private Telegram account.';
    } else if (row.tg_status === 'blocked') {
      classification = 'account_blocked';
      reason = 'Downline leader Telegram account is blocked.';
    } else if (row.tg_opted_out === true || row.tg_notifications_enabled !== true) {
      classification = 'opted_out';
      reason =
        row.tg_opted_out === true
          ? 'Downline leader has opted out of Telegram notifications.'
          : 'Downline leader has not enabled Telegram notifications.';
    }

    counts[classification] += 1;
    return {
      id: row.id,
      jobKey: row.job_key,
      workflow: row.workflow,
      downlineId: row.downline_id ?? null,
      leadId: row.lead_id,
      webinarRegistrationId: row.webinar_registration_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? null,
      lastErrorCode: row.last_error_code,
      classification,
      reason,
    };
  });

  return { total: jobs.length, counts, jobs };
}
