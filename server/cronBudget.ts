/**
 * Shared monotonic wall-clock execution budget and structured observability
 * helpers for bounded cron execution (P0-B).
 *
 * External constraints:
 * - Cron-job.org triggers GET /api/cron/run every 5 minutes with a 30s HTTP timeout.
 * - Target warm-request completion time: < 25s.
 * - Total monotonic wall-clock budget: 23s (7s below 30s external timeout, 2s below 25s target).
 * - Explicit cleanup reserve: 3s (for final DB state writes, session timeout RESET,
 *   advisory unlock, client release/disposal, and HTTP response serialization).
 * - Conservative processing budget: 20s (23s - 3s).
 */

export const CRON_ADVISORY_LOCK_KEY = '724190317';

export const CRON_TOTAL_BUDGET_MS = 23_000;
export const CRON_CLEANUP_RESERVE_MS = 3_000;
export const CRON_PROCESSING_BUDGET_MS = CRON_TOTAL_BUDGET_MS - CRON_CLEANUP_RESERVE_MS;

export const CRON_WHATSAPP_REQUEST_TIMEOUT_MS = 4_000;
export const CRON_WHATSAPP_MAX_ATTEMPTS = 2;
export const CRON_WHATSAPP_RETRY_DELAY_MS = 250;
export const CRON_TELEGRAM_REQUEST_TIMEOUT_MS = 4_000;
export const CRON_WEBINAR_META_TIMEOUT_MS = 3_000;

export const CRON_MIN_DB_OP_BUDGET_MS = 500;
export const CRON_MIN_FINALIZE_BUFFER_MS = 1_000;
export const CRON_MIN_PROVIDER_ATTEMPT_MS = 1_000;

export const CRON_SECTION_NAMES = [
  'outbox_due_jobs',
  'nudges',
  'cal_reminders',
  'pending_schedules',
  'webinar_reminders',
  'webhook_recovery',
] as const;

export type CronWorkSectionName = (typeof CRON_SECTION_NAMES)[number];
export type CronSectionName = 'stale_recovery' | 'accepted_flag_sync' | CronWorkSectionName;

export type CronSectionStatus = 'completed' | 'deferred' | 'failed';
export type CronBacklogCountType = 'exact_from_page' | 'at_least_page_limit' | 'unknown';

export interface CronSectionMetrics {
  status: CronSectionStatus;
  processedCount: number;
  deferredCount: number;
  backlogCountType: CronBacklogCountType;
  durationMs: number;
  errorCode?: string;
}

export interface CronBudgetConfig {
  totalBudgetMs?: number;
  cleanupReserveMs?: number;
  whatsappRequestTimeoutMs?: number;
  whatsappMaxAttempts?: number;
  whatsappRetryDelayMs?: number;
  telegramRequestTimeoutMs?: number;
  webinarMetaTimeoutMs?: number;
  minDbOpBudgetMs?: number;
  minFinalizeBufferMs?: number;
  minProviderAttemptMs?: number;
  nowMonotonicMs?: () => number;
}

export interface ResolvedCronBudgetConfig {
  totalBudgetMs: number;
  cleanupReserveMs: number;
  processingBudgetMs: number;
  whatsappRequestTimeoutMs: number;
  whatsappMaxAttempts: number;
  whatsappRetryDelayMs: number;
  telegramRequestTimeoutMs: number;
  webinarMetaTimeoutMs: number;
  minDbOpBudgetMs: number;
  minFinalizeBufferMs: number;
  minProviderAttemptMs: number;
}

export interface CronAttemptBudget {
  maxTimeoutMs: number;
  minAttemptMs: number;
  minFinalizeBufferMs: number;
  remainingProcessingMs: () => number;
}

export interface CronExecutionMeta {
  durationMs: number;
  totalBudgetMs: number;
  processingBudgetMs: number;
  cleanupReserveMs: number;
  budgetExhausted: boolean;
  partial: boolean;
  status: 'complete' | 'partial';
  rotationIndex: number;
  sections: Partial<Record<CronSectionName, CronSectionMetrics>>;
  remainingBacklog: {
    deferredSections: CronSectionName[];
    exactDeferredInFetchedPages: number;
    hasLowerBoundEstimate: boolean;
    note: string;
  };
}

export interface CronExecutionBudget {
  readonly config: ResolvedCronBudgetConfig;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly processingDeadlineMs: number;
  nowMs: () => number;
  elapsedMs: () => number;
  remainingMs: () => number;
  processingRemainingMs: () => number;
  isExhausted: () => boolean;
  hasExhaustedFlag: () => boolean;
  markExhausted: () => void;
  canStartDbOp: (sectionDeadlineMs?: number) => boolean;
  canStartProviderOp: (channel: 'whatsapp' | 'telegram', sectionDeadlineMs?: number) => boolean;
  canStartMetaFetch: (sectionDeadlineMs?: number) => boolean;
  providerAttemptTimeoutMs: (
    channel: 'whatsapp' | 'telegram',
    sectionDeadlineMs?: number
  ) => number | null;
  metaFetchTimeoutMs: (sectionDeadlineMs?: number) => number | null;
  createAttemptBudget: (
    channel: 'whatsapp' | 'telegram',
    sectionDeadlineMs?: number
  ) => CronAttemptBudget;
  recordSection: (name: CronSectionName, metrics: CronSectionMetrics) => void;
  getSection: (name: CronSectionName) => CronSectionMetrics | undefined;
  buildExecutionMeta: (rotationIndex: number) => CronExecutionMeta;
}

function defaultMonotonicMs(): number {
  return performance.now();
}

export function resolveCronBudgetConfig(input: CronBudgetConfig = {}): ResolvedCronBudgetConfig {
  const totalBudgetMs = Math.max(200, Math.trunc(input.totalBudgetMs ?? CRON_TOTAL_BUDGET_MS));
  const rawReserve = Math.max(0, Math.trunc(input.cleanupReserveMs ?? CRON_CLEANUP_RESERVE_MS));
  const cleanupReserveMs = Math.min(rawReserve, Math.floor(totalBudgetMs * 0.5));
  const processingBudgetMs = Math.max(100, totalBudgetMs - cleanupReserveMs);

  const whatsappRequestTimeoutMs = Math.max(
    100,
    Math.trunc(input.whatsappRequestTimeoutMs ?? CRON_WHATSAPP_REQUEST_TIMEOUT_MS)
  );
  const telegramRequestTimeoutMs = Math.max(
    100,
    Math.trunc(input.telegramRequestTimeoutMs ?? CRON_TELEGRAM_REQUEST_TIMEOUT_MS)
  );
  const webinarMetaTimeoutMs = Math.max(
    100,
    Math.trunc(input.webinarMetaTimeoutMs ?? CRON_WEBINAR_META_TIMEOUT_MS)
  );
  const whatsappMaxAttempts = Math.max(
    1,
    Math.min(2, Math.trunc(input.whatsappMaxAttempts ?? CRON_WHATSAPP_MAX_ATTEMPTS))
  );
  const whatsappRetryDelayMs = Math.max(
    0,
    Math.trunc(input.whatsappRetryDelayMs ?? CRON_WHATSAPP_RETRY_DELAY_MS)
  );
  const minDbOpBudgetMs = Math.max(
    0,
    Math.trunc(input.minDbOpBudgetMs ?? CRON_MIN_DB_OP_BUDGET_MS)
  );
  const minFinalizeBufferMs = Math.max(
    0,
    Math.trunc(input.minFinalizeBufferMs ?? CRON_MIN_FINALIZE_BUFFER_MS)
  );
  const minProviderAttemptMs = Math.max(
    50,
    Math.trunc(
      input.minProviderAttemptMs ??
        Math.min(
          CRON_MIN_PROVIDER_ATTEMPT_MS,
          whatsappRequestTimeoutMs,
          telegramRequestTimeoutMs
        )
    )
  );

  return {
    totalBudgetMs,
    cleanupReserveMs,
    processingBudgetMs,
    whatsappRequestTimeoutMs,
    whatsappMaxAttempts,
    whatsappRetryDelayMs,
    telegramRequestTimeoutMs,
    webinarMetaTimeoutMs,
    minDbOpBudgetMs,
    minFinalizeBufferMs,
    minProviderAttemptMs,
  };
}

export function createCronExecutionBudget(input: CronBudgetConfig = {}): CronExecutionBudget {
  const config = resolveCronBudgetConfig(input);
  const clock = input.nowMonotonicMs ?? defaultMonotonicMs;
  const startedAtMs = clock();
  const deadlineMs = startedAtMs + config.totalBudgetMs;
  const processingDeadlineMs = startedAtMs + config.processingBudgetMs;

  let exhaustedFlag = false;
  const sections: Partial<Record<CronSectionName, CronSectionMetrics>> = {};

  const nowMs = () => clock();
  const elapsedMs = () => Math.max(0, Math.round(clock() - startedAtMs));
  const remainingMs = () => Math.max(0, deadlineMs - clock());

  const processingRemainingMs = (sectionDeadlineMs?: number) => {
    const effectiveDeadline =
      sectionDeadlineMs !== undefined
        ? Math.min(processingDeadlineMs, sectionDeadlineMs)
        : processingDeadlineMs;
    return Math.max(0, effectiveDeadline - clock());
  };

  const markExhausted = () => {
    exhaustedFlag = true;
  };

  const isExhausted = () => {
    if (processingRemainingMs() <= 0) {
      exhaustedFlag = true;
    }
    return exhaustedFlag;
  };

  const canStartDbOp = (sectionDeadlineMs?: number) => {
    const rem = processingRemainingMs(sectionDeadlineMs);
    if (rem < config.minDbOpBudgetMs) {
      if (processingRemainingMs() < config.minDbOpBudgetMs) {
        exhaustedFlag = true;
      }
      return false;
    }
    return true;
  };

  const getChannelTimeout = (channel: 'whatsapp' | 'telegram') =>
    channel === 'telegram' ? config.telegramRequestTimeoutMs : config.whatsappRequestTimeoutMs;

  const canStartProviderOp = (
    channel: 'whatsapp' | 'telegram',
    sectionDeadlineMs?: number
  ) => {
    const requiredMs = getChannelTimeout(channel) + config.minFinalizeBufferMs;
    const rem = processingRemainingMs(sectionDeadlineMs);
    if (rem < requiredMs) {
      if (processingRemainingMs() < requiredMs) {
        exhaustedFlag = true;
      }
      return false;
    }
    return true;
  };

  const canStartMetaFetch = (sectionDeadlineMs?: number) => {
    const requiredMs = config.webinarMetaTimeoutMs + config.minFinalizeBufferMs;
    const rem = processingRemainingMs(sectionDeadlineMs);
    if (rem < requiredMs) {
      if (processingRemainingMs() < requiredMs) {
        exhaustedFlag = true;
      }
      return false;
    }
    return true;
  };

  const providerAttemptTimeoutMs = (
    channel: 'whatsapp' | 'telegram',
    sectionDeadlineMs?: number
  ): number | null => {
    const rem = processingRemainingMs(sectionDeadlineMs);
    const availableForHttp = Math.floor(rem - config.minFinalizeBufferMs);
    if (availableForHttp < config.minProviderAttemptMs) {
      return null;
    }
    return Math.min(getChannelTimeout(channel), availableForHttp);
  };

  const metaFetchTimeoutMs = (sectionDeadlineMs?: number): number | null => {
    const rem = processingRemainingMs(sectionDeadlineMs);
    const availableForHttp = Math.floor(rem - config.minFinalizeBufferMs);
    if (availableForHttp < Math.min(config.minProviderAttemptMs, config.webinarMetaTimeoutMs)) {
      return null;
    }
    return Math.min(config.webinarMetaTimeoutMs, availableForHttp);
  };

  const createAttemptBudget = (
    channel: 'whatsapp' | 'telegram',
    sectionDeadlineMs?: number
  ): CronAttemptBudget => ({
    maxTimeoutMs: getChannelTimeout(channel),
    minAttemptMs: config.minProviderAttemptMs,
    minFinalizeBufferMs: config.minFinalizeBufferMs,
    remainingProcessingMs: () => processingRemainingMs(sectionDeadlineMs),
  });

  const recordSection = (name: CronSectionName, metrics: CronSectionMetrics) => {
    const prev = sections[name];
    if (!prev) {
      sections[name] = { ...metrics };
      return;
    }
    sections[name] = {
      status: metrics.status,
      processedCount: prev.processedCount + metrics.processedCount,
      deferredCount: metrics.deferredCount,
      backlogCountType: metrics.backlogCountType,
      durationMs: prev.durationMs + metrics.durationMs,
      ...(metrics.errorCode ? { errorCode: metrics.errorCode } : prev.errorCode ? { errorCode: prev.errorCode } : {}),
    };
  };

  const getSection = (name: CronSectionName) => sections[name];

  const buildExecutionMeta = (rotationIndex: number): CronExecutionMeta => {
    const deferredSections: CronSectionName[] = [];
    let exactDeferredInFetchedPages = 0;
    let hasLowerBoundEstimate = false;
    let hasFailure = false;

    for (const [name, metric] of Object.entries(sections) as Array<
      [CronSectionName, CronSectionMetrics | undefined]
    >) {
      if (!metric) continue;
      if (metric.status === 'failed') {
        hasFailure = true;
      }
      if (metric.status === 'deferred') {
        deferredSections.push(name);
        exactDeferredInFetchedPages += metric.deferredCount;
        if (metric.backlogCountType !== 'exact_from_page') {
          hasLowerBoundEstimate = true;
        }
      } else if (metric.backlogCountType === 'at_least_page_limit') {
        hasLowerBoundEstimate = true;
      }
    }

    const partial = deferredSections.length > 0 || hasFailure || exhaustedFlag;
    let note = 'All fetched eligible work in this cycle completed.';
    if (deferredSections.length > 0 && hasLowerBoundEstimate) {
      note =
        'exactDeferredInFetchedPages counts only unfetched/unstarted rows inside already-fetched pages; one or more sections hit SQL page limits or were skipped before querying, so total remaining backlog may be larger.';
    } else if (deferredSections.length > 0) {
      note =
        'exactDeferredInFetchedPages reflects the exact count of unstarted rows deferred within the pages fetched during this cycle.';
    } else if (hasLowerBoundEstimate) {
      note =
        'All fetched rows were processed, but at least one section returned a full SQL page limit so additional rows may remain for the next cycle.';
    } else if (hasFailure) {
      note = 'One or more sections failed during this cycle; inspect section errorCode values.';
    }

    return {
      durationMs: elapsedMs(),
      totalBudgetMs: config.totalBudgetMs,
      processingBudgetMs: config.processingBudgetMs,
      cleanupReserveMs: config.cleanupReserveMs,
      budgetExhausted: exhaustedFlag,
      partial,
      status: partial ? 'partial' : 'complete',
      rotationIndex,
      sections: { ...sections },
      remainingBacklog: {
        deferredSections,
        exactDeferredInFetchedPages,
        hasLowerBoundEstimate,
        note,
      },
    };
  };

  return {
    config,
    startedAtMs,
    deadlineMs,
    processingDeadlineMs,
    nowMs,
    elapsedMs,
    remainingMs,
    processingRemainingMs: () => processingRemainingMs(),
    isExhausted,
    hasExhaustedFlag: () => exhaustedFlag,
    markExhausted,
    canStartDbOp,
    canStartProviderOp,
    canStartMetaFetch,
    providerAttemptTimeoutMs,
    metaFetchTimeoutMs,
    createAttemptBudget,
    recordSection,
    getSection,
    buildExecutionMeta,
  };
}

/**
 * Computes a deterministic 5-minute rotation index so consecutive cron cycles
 * start on different work sections, preventing permanent starvation under
 * sustained slow backlogs without needing extra DB state.
 */
export function computeCronRotationIndex(wallClockNowMs: number): number {
  if (!Number.isFinite(wallClockNowMs) || wallClockNowMs < 0) return 0;
  return Math.floor(wallClockNowMs / 300_000) % CRON_SECTION_NAMES.length;
}

export function getRotatedCronSections(
  rotationIndex: number
): CronWorkSectionName[] {
  const len = CRON_SECTION_NAMES.length;
  const start = ((Math.trunc(rotationIndex) % len) + len) % len;
  const ordered: CronWorkSectionName[] = [];
  for (let i = 0; i < len; i += 1) {
    ordered.push(CRON_SECTION_NAMES[(start + i) % len]);
  }
  return ordered;
}

const UNCERTAIN_PG_ERROR_CODES = new Set([
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '08006', // connection_failure
  '08007', // transaction_resolution_unknown
  '08P01', // protocol_violation
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  'XX000', // internal_error
]);

/**
 * Classifies database errors into safe, non-PII diagnostic codes.
 */
export function classifyDbErrorCode(err: unknown): string {
  const rec = err && typeof err === 'object' ? (err as { code?: unknown; message?: unknown }) : null;
  const code = typeof rec?.code === 'string' ? rec.code.trim() : '';
  const msg = typeof rec?.message === 'string' ? rec.message : '';

  if (code === '57014') return 'PG_STATEMENT_TIMEOUT';
  if (code === '55P03') return 'PG_LOCK_TIMEOUT';
  if (code === '25P03') return 'PG_IDLE_TX_TIMEOUT';
  if (/query read timeout|query_timeout/i.test(msg)) return 'PG_QUERY_TIMEOUT';
  if (/timeout exceeded when trying to connect|connection timeout/i.test(msg)) {
    return 'PG_CONNECT_TIMEOUT';
  }
  if (code && /^[A-Z0-9_]{2,20}$/.test(code)) return `PG_${code}`;
  return 'DB_ERROR';
}

/**
 * Returns true when a database error leaves the PostgreSQL client/session
 * (and therefore any session-level advisory lock) in an uncertain or broken state.
 * Such clients MUST be discarded (`release(true)`) rather than returned to the pool.
 */
export function isUncertainSessionError(err: unknown): boolean {
  const rec =
    err && typeof err === 'object'
      ? (err as { code?: unknown; message?: unknown; cronSessionBroken?: unknown })
      : null;
  if (rec?.cronSessionBroken === true) return true;
  const code = typeof rec?.code === 'string' ? rec.code.trim() : '';
  const msg = typeof rec?.message === 'string' ? rec.message : '';

  if (code && UNCERTAIN_PG_ERROR_CODES.has(code)) return true;
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'ENOTFOUND') {
    return true;
  }
  if (
    /query read timeout|connection terminated|client has encountered a connection error|socket hang up|cannot use a pool after calling end|connection closed|broken pipe|read econnreset/i.test(
      msg
    )
  ) {
    return true;
  }
  return false;
}
