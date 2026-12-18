import { getPool, normalizePhoneKey, type QueryRunner } from './db.ts';
import { sendWhatsAppNotification, type WhatsAppSendResult } from './whatsapp.ts';
import {
  type WhatsAppWorkflowId,
  type WhatsAppWorkflowVariablesMap,
} from './whatsappTemplates.ts';

export type OutboundJobStatus =
  | 'pending'
  | 'processing'
  | 'accepted'
  | 'failed_retryable'
  | 'dead_letter'
  | 'uncertain_timeout'
  | 'suppressed';

export interface OutboundJobFlagSync {
  table: 'leads' | 'webinar_registrations';
  id: number;
  column: 'dropoff_nudge_sent' | 'reminder_24h_sent' | 'reminder_1h_sent';
}

export interface WhatsAppOutboundJobPayload {
  variables: Record<string, unknown>;
  campaignNameOverride?: string;
  flagSync?: OutboundJobFlagSync;
}

export interface WhatsAppOutboundJobRow {
  id: number;
  job_key: string;
  workflow: WhatsAppWorkflowId;
  lead_id: number | null;
  webinar_registration_id: number | null;
  phone_key: string;
  destination_phone: string;
  recipient_name: string;
  payload: WhatsAppOutboundJobPayload;
  status: OutboundJobStatus;
  provider: string | null;
  provider_message_id: string | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | Date;
  locked_at: string | Date | null;
  last_http_status: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  accepted_at: string | Date | null;
  reconciled_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface EnqueueWhatsAppJobInput<W extends WhatsAppWorkflowId = WhatsAppWorkflowId> {
  jobKey: string;
  workflow: W;
  destinationPhone: string;
  recipientName?: string;
  variables: WhatsAppWorkflowVariablesMap[W];
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  campaignNameOverride?: string;
  flagSync?: OutboundJobFlagSync;
  maxAttempts?: number;
}

export interface WhatsAppJobsDeps {
  runner?: QueryRunner;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  getNowMs?: () => number;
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
      };
    }
  }

  return { variables, campaignNameOverride, flagSync };
}

export async function syncLegacySentFlag(
  flagSync: OutboundJobFlagSync | undefined,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  if (!flagSync) return false;
  if (!VALID_FLAG_TABLES.has(flagSync.table) || !VALID_FLAG_COLUMNS.has(flagSync.column)) {
    return false;
  }

  if (flagSync.table === 'leads' && flagSync.column === 'dropoff_nudge_sent') {
    const res = await runner.query(
      'UPDATE leads SET dropoff_nudge_sent = TRUE WHERE id = $1 AND dropoff_nudge_sent = FALSE',
      [flagSync.id]
    );
    return (res.rowCount ?? 0) > 0;
  }
  if (flagSync.table === 'leads' && flagSync.column === 'reminder_24h_sent') {
    const res = await runner.query(
      'UPDATE leads SET reminder_24h_sent = TRUE WHERE id = $1 AND reminder_24h_sent = FALSE',
      [flagSync.id]
    );
    return (res.rowCount ?? 0) > 0;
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
    return (res.rowCount ?? 0) > 0;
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

export async function claimOrEnqueueOutboundJob<W extends WhatsAppWorkflowId>(
  input: EnqueueWhatsAppJobInput<W>,
  runner: QueryRunner = getPool()
): Promise<WhatsAppOutboundJobRow | null> {
  const cleanJobKey = input.jobKey.trim().slice(0, 128);
  const phoneKey = normalizePhoneKey(input.destinationPhone) || input.destinationPhone.trim().slice(0, 32);
  const destinationPhone = input.destinationPhone.trim().slice(0, 32);
  const recipientName = (input.recipientName || '').trim().slice(0, 120);
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? 5)));
  const payload: WhatsAppOutboundJobPayload = {
    variables: { ...(input.variables as Record<string, unknown>) },
    ...(input.campaignNameOverride ? { campaignNameOverride: input.campaignNameOverride } : {}),
    ...(input.flagSync ? { flagSync: input.flagSync } : {}),
  };

  const res = await runner.query<WhatsAppOutboundJobRow>(
    `INSERT INTO whatsapp_outbound_jobs (
      job_key, workflow, lead_id, webinar_registration_id, phone_key,
      destination_phone, recipient_name, payload, status, attempts, max_attempts,
      next_attempt_at, locked_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'processing', 1, $9, NOW(), NOW(), NOW())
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
      input.workflow,
      input.leadId ?? null,
      input.webinarRegistrationId ?? null,
      phoneKey,
      destinationPhone,
      recipientName,
      JSON.stringify(payload),
      maxAttempts,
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
    const parsedPayload = parseJobPayload(job.payload);
    const flagSynced = await syncLegacySentFlag(parsedPayload.flagSync, runner);
    return { finalStatus: 'accepted', flagSynced };
  }

  let nextStatus: OutboundJobStatus;
  let nextAttemptAtIso: string | null = null;

  if (result.state === 'suppressed_opt_out' || result.state === 'suppressed_no_consent') {
    nextStatus = 'suppressed';
  } else if (result.state === 'uncertain_timeout') {
    nextStatus = 'uncertain_timeout';
  } else if (result.retryable && job.attempts < job.max_attempts) {
    nextStatus = 'failed_retryable';
    const backoffSec = computeRetryDelaySeconds(job.attempts);
    nextAttemptAtIso = new Date(nowMs + backoffSec * 1000).toISOString();
  } else {
    nextStatus = 'dead_letter';
  }

  await runner.query(
    `UPDATE whatsapp_outbound_jobs
     SET status = $2,
         provider = $3,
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

  const result = await notify({
    workflow: job.workflow,
    destinationPhone: job.destination_phone,
    recipientName: job.recipient_name,
    variables: payload.variables as WhatsAppWorkflowVariablesMap[typeof job.workflow],
    leadId: job.lead_id,
    webinarRegistrationId: job.webinar_registration_id,
    jobId: job.id,
    jobKey: job.job_key,
    campaignNameOverride: payload.campaignNameOverride,
  });

  const finalized = await finalizeOutboundJobFromResult(job, result, runner, nowMs);
  return {
    finalStatus: finalized.finalStatus,
    flagSynced: finalized.flagSynced,
    result,
  };
}

/**
 * Enqueues a durable outbox job and attempts immediate delivery once claimed.
 * Safe across restarts and concurrent triggers via UNIQUE(job_key).
 */
export async function enqueueAndDispatchWhatsAppJob<W extends WhatsAppWorkflowId>(
  input: EnqueueWhatsAppJobInput<W>,
  deps: WhatsAppJobsDeps = {}
): Promise<{
  claimed: boolean;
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
         (lead_id IS NOT NULL AND workflow = 'video_dropoff_nudge')
         OR workflow = 'session_reminder'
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
  const res = await runner.query<WhatsAppOutboundJobRow>(
    `SELECT *
     FROM whatsapp_outbound_jobs
     WHERE status IN ('pending', 'failed_retryable')
       AND next_attempt_at <= NOW()
       AND attempts < max_attempts
     ORDER BY next_attempt_at ASC, id ASC
     LIMIT $1`,
    [limit]
  );
  return res.rows;
}

export async function reconcileOutboundWhatsAppJob(
  jobId: number,
  action: 'confirm_sent' | 'requeue_retry',
  options: { providerMessageId?: string | null } = {},
  runner: QueryRunner = getPool()
): Promise<{
  found: boolean;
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

  const nowIso = new Date().toISOString();
  if (action === 'confirm_sent') {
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
  reconciliationRequired: boolean;
  reconciliationSource: 'wanotifier_dashboard_logs' | 'aisensy_dashboard' | null;
  honestSummary: string;
}

export function deriveWhatsAppDeliveryStages(input: {
  status: string;
  provider?: string | null;
  attempts?: number | null;
  accepted?: boolean | null;
  accepted_at?: string | Date | null;
  reconciled_at?: string | Date | null;
}): HonestDeliveryStages {
  const status = String(input.status || '').trim().toLowerCase();
  const provider = String(input.provider || '').trim().toLowerCase();
  const attempts = Number(input.attempts ?? 0);
  const isSuppressed =
    status === 'suppressed' || status === 'suppressed_opt_out' || status === 'suppressed_no_consent';
  const requestAttempted = !isSuppressed && attempts > 0;

  const isAccepted =
    status === 'accepted' || input.accepted === true || Boolean(input.accepted_at);
  const isFailed =
    status === 'dead_letter' ||
    status === 'rejected_permanent' ||
    status === 'failed_transient' ||
    status === 'failed_retryable';
  const isUncertain = status === 'uncertain_timeout';

  const providerAccepted: boolean | null = isAccepted ? true : isFailed ? false : null;
  const messageSent: 'confirmed_manual' | null =
    isAccepted && Boolean(input.reconciled_at) ? 'confirmed_manual' : null;
  const reconciliationSource =
    provider === 'wanotifier'
      ? 'wanotifier_dashboard_logs'
      : provider === 'aisensy'
        ? 'aisensy_dashboard'
        : null;

  let honestSummary = 'Pending attempt';
  if (isSuppressed) {
    honestSummary = 'Suppressed before provider request (PostgreSQL opt-out/consent guard)';
  } else if (isUncertain) {
    honestSummary =
      'Request attempted; outcome uncertain after timeout — verify in provider dashboard logs before retrying';
  } else if (messageSent === 'confirmed_manual') {
    honestSummary =
      'Provider accepted; operator confirmed sent via dashboard logs (delivered/read unverified)';
  } else if (isAccepted) {
    honestSummary =
      'Provider accepted HTTP request; WhatsApp sent/delivered/read status requires WANotifier dashboard check';
  } else if (isFailed) {
    honestSummary = 'Request failed at provider or validation';
  }

  return {
    requestAttempted,
    providerAccepted,
    messageSent,
    messageDelivered: null,
    messageRead: null,
    messageFailed: isFailed,
    reconciliationRequired: isUncertain,
    reconciliationSource,
    honestSummary,
  };
}
