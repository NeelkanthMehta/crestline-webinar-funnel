import crypto from 'crypto';
import { DEFAULT_CAL_ID_URL } from './physicalMeeting.ts';
import type { Request, Response } from 'express';
import type { PoolClient, QueryResultRow } from 'pg';
import {
  classifyDbErrorCode,
  computeCronRotationIndex,
  CRON_ADVISORY_LOCK_KEY,
  createCronExecutionBudget,
  isUncertainSessionError,
  type CronBudgetConfig,
  type CronExecutionBudget,
  type CronExecutionMeta,
} from './cronBudget.ts';
import {
  runWhatsAppCronCycle,
  type CronCycleSummary,
  type CronWebhookRecoverySummary,
} from './cronJobs.ts';
import {
  checkWhatsAppConsentAndSuppression,
  CRON_DB_IDLE_TX_TIMEOUT_MS,
  CRON_DB_LOCK_TIMEOUT_MS,
  CRON_DB_STATEMENT_TIMEOUT_MS,
  getCronPool,
  isWhatsAppPhoneOptedOut,
  logWhatsAppMessageAttempt,
  type QueryRunner,
  type WhatsAppMessageLogEntry,
} from './db.ts';
import {
  createTelegramBotClient,
  createTelegramNotificationService,
} from './telegram.ts';
import { recoverPendingBookingOperations } from './bookingReconciliation.ts';
import { recoverPendingWaNotifierWebhooks } from './wanotifierWebhook.ts';
import { createWhatsAppService } from './whatsapp.ts';

export interface CronPublicFunnelConfig {
  CAL_ID_URL: string;
  WEBINAR_GG_URL: string;
}

export interface CronEndpointDeps {
  getCronSecret?: () => string | undefined;
  connectCronClient?: () => Promise<PoolClient>;
  getPublicFunnelConfig?: (runner: QueryRunner) => Promise<CronPublicFunnelConfig>;
  formatReminderTime?: (start: Date | string) => string;
  runCronCycle?: typeof runWhatsAppCronCycle;
  recoverWebhooks?: typeof recoverPendingWaNotifierWebhooks;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  budgetConfig?: CronBudgetConfig;
  logger?: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  applySessionTimeouts?: boolean;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  idleTxTimeoutMs?: number;
}

function cronSecretsMatch(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return (
    expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  );
}

function defaultFormatReminderTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date);
  return `${formatted} IST`;
}

function isUnlockConfirmed(rows: Array<Record<string, unknown>> | undefined): boolean {
  const row = rows?.[0];
  if (!row || typeof row !== 'object') return false;
  if ('unlocked' in row) return row.unlocked === true;
  if ('pg_advisory_unlock' in row) return row.pg_advisory_unlock === true;
  return false;
}

interface CheckedOutSessionFailure {
  sqlState: string | null;
  errorCode: string;
  message: string;
  capturedAtMs: number;
}

const PG_URI_REDACT_PATTERN = /postgres(?:ql)?:\/\/[^\s"'`]+/gi;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:password|sslpassword|token|secret|api[_-]?key)=)[^&\s"'`]+/gi;

function extractSafePgSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function sanitizeClientErrorMessage(err: unknown): string {
  try {
    const raw =
      err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown client error';
    return raw
      .replace(PG_URI_REDACT_PATTERN, '[REDACTED_DATABASE_URL]')
      .replace(SENSITIVE_QUERY_PARAM_PATTERN, '$1[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  } catch {
    return 'Unknown client error';
  }
}

function createSessionBrokenError(
  failure: CheckedOutSessionFailure
): Error & { code?: string; cronSessionBroken: true; cronSessionErrorCode: string } {
  const suffix = failure.sqlState ? ` (SQLSTATE ${failure.sqlState})` : '';
  const err = new Error(
    `Cron database session failed asynchronously${suffix}; refusing further operations on this session.`
  ) as Error & { code?: string; cronSessionBroken: true; cronSessionErrorCode: string };
  if (failure.sqlState) {
    err.code = failure.sqlState;
  }
  err.cronSessionBroken = true;
  err.cronSessionErrorCode = failure.errorCode;
  return err;
}

export function createCronRunHandler(deps: CronEndpointDeps = {}) {
  const getCronSecret = deps.getCronSecret ?? (() => process.env.CRON_SECRET);
  const connectCronClient = deps.connectCronClient ?? (() => getCronPool().connect());
  const getPublicFunnelConfig =
    deps.getPublicFunnelConfig ??
    (async () => ({
      CAL_ID_URL: DEFAULT_CAL_ID_URL,
      WEBINAR_GG_URL: 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto',
    }));
  const formatReminderTime = deps.formatReminderTime ?? defaultFormatReminderTime;
  const runCronCycle = deps.runCronCycle ?? runWhatsAppCronCycle;
  const recoverWebhooks = deps.recoverWebhooks ?? recoverPendingWaNotifierWebhooks;
  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const getEnv = deps.getEnv ?? (() => process.env);
  const logger = deps.logger ?? console;
  const applySessionTimeouts = deps.applySessionTimeouts !== false;
  const statementTimeoutMs = deps.statementTimeoutMs ?? CRON_DB_STATEMENT_TIMEOUT_MS;
  const lockTimeoutMs = deps.lockTimeoutMs ?? CRON_DB_LOCK_TIMEOUT_MS;
  const idleTxTimeoutMs = deps.idleTxTimeoutMs ?? CRON_DB_IDLE_TX_TIMEOUT_MS;

  return async (req: Request, res: Response): Promise<void> => {
    const expectedSecret = (getCronSecret() || '').trim();
    if (!expectedSecret) {
      res.status(503).json({ error: 'CRON_SECRET is not configured.' });
      return;
    }
    const providedSecret = String(req.headers['x-cron-secret'] || req.query.secret || '');
    if (!cronSecretsMatch(expectedSecret, providedSecret)) {
      res.status(401).json({ error: 'Invalid cron secret.' });
      return;
    }

    const budget: CronExecutionBudget = createCronExecutionBudget(deps.budgetConfig);
    const wallStartMs = getNowMs();
    const rotationIndex = computeCronRotationIndex(wallStartMs);

    let lockClient: PoolClient | null = null;
    let lockAcquired = false;
    let sessionTimeoutsApplied = false;
    let discardClient = false;
    let clientReleased = false;
    let releaseAttempted = false;
    const sessionState: { failure: CheckedOutSessionFailure | null } = { failure: null };
    const getSessionFailure = (): CheckedOutSessionFailure | null => sessionState.failure;
    let onClientError: ((err: unknown) => void) | null = null;
    let originalClientQuery: PoolClient['query'] | null = null;
    let hadOwnQueryProp = false;
    let originalOwnQueryDescriptor: PropertyDescriptor | undefined;
    let primaryError: unknown = null;
    let primaryErrorCode: string | null = null;
    let cleanupErrorCode: string | null = null;
    let lockContended = false;
    let httpStatus = 200;
    let responseBody: Record<string, unknown> = { ok: false };
    let executionMeta: CronExecutionMeta | null = null;
    let cronSummary: CronCycleSummary | null = null;
    let webhookRecovery: CronWebhookRecoverySummary = {
      attempted: 0,
      recovered: 0,
      expired: 0,
      markedUncertain: 0,
    };

    try {
      if (!budget.canStartDbOp()) {
        httpStatus = 503;
        primaryErrorCode = 'BUDGET_EXHAUSTED_BEFORE_CONNECT';
        responseBody = {
          ok: false,
          error: 'Cron execution budget exhausted before database acquisition.',
          errorCode: primaryErrorCode,
          partial: true,
          budgetExhausted: true,
          durationMs: budget.elapsedMs(),
        };
      } else {
        try {
          lockClient = await connectCronClient();
        } catch (connectErr) {
          primaryError = connectErr;
          primaryErrorCode = classifyDbErrorCode(connectErr);
          httpStatus = 503;
          responseBody = {
            ok: false,
            error: 'Cron database connection unavailable.',
            errorCode: primaryErrorCode,
            durationMs: budget.elapsedMs(),
          };
          throw connectErr;
        }

        // Attach a scoped error listener IMMEDIATELY after checkout and before any
        // SET / advisory lock queries so async PoolClient errors (e.g. SQLSTATE 25P03
        // while awaiting non-DB work) cannot surface as uncaught exceptions and always
        // preserve the original SQLSTATE classification. Never throws or runs async DB work.
        onClientError = (err: unknown): void => {
          try {
            if (!sessionState.failure) {
              sessionState.failure = {
                sqlState: extractSafePgSqlState(err),
                errorCode: classifyDbErrorCode(err),
                message: sanitizeClientErrorMessage(err),
                capturedAtMs: getNowMs(),
              };
            }
            discardClient = true;
            budget.markExhausted();
          } catch {
            discardClient = true;
          }
        };
        if (typeof lockClient.on === 'function') {
          lockClient.on('error', onClientError);
        }

        const checkedOutClient = lockClient;
        originalClientQuery = checkedOutClient.query;
        hadOwnQueryProp = Object.prototype.hasOwnProperty.call(checkedOutClient, 'query');
        originalOwnQueryDescriptor = hadOwnQueryProp
          ? Object.getOwnPropertyDescriptor(checkedOutClient, 'query')
          : undefined;
        const boundOriginalQuery = originalClientQuery.bind(checkedOutClient);
        checkedOutClient.query = ((...args: unknown[]) => {
          const failure = getSessionFailure();
          if (failure) {
            return Promise.reject(createSessionBrokenError(failure));
          }
          return boundOriginalQuery(...(args as Parameters<PoolClient['query']>));
        }) as PoolClient['query'];

        if (applySessionTimeouts) {
          try {
            const f0 = getSessionFailure();
            if (f0) throw createSessionBrokenError(f0);
            await lockClient.query(`SET statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`);
            const f1 = getSessionFailure();
            if (f1) throw createSessionBrokenError(f1);
            await lockClient.query(`SET lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
            const f2 = getSessionFailure();
            if (f2) throw createSessionBrokenError(f2);
            await lockClient.query(
              `SET idle_in_transaction_session_timeout = '${Math.trunc(idleTxTimeoutMs)}ms'`
            );
            sessionTimeoutsApplied = true;
          } catch (setErr) {
            discardClient = true;
            primaryError = setErr;
            const failure = getSessionFailure();
            primaryErrorCode = failure ? failure.errorCode : classifyDbErrorCode(setErr);
            httpStatus = 503;
            responseBody = {
              ok: false,
              error: 'Failed to apply cron database session timeouts.',
              errorCode: primaryErrorCode,
              durationMs: budget.elapsedMs(),
            };
            throw setErr;
          }
        }

        {
          const failure = getSessionFailure();
          if (failure) throw createSessionBrokenError(failure);
        }

        if (!budget.canStartDbOp()) {
          httpStatus = 503;
          primaryErrorCode = 'BUDGET_EXHAUSTED_BEFORE_LOCK';
          responseBody = {
            ok: false,
            error: 'Cron execution budget exhausted before advisory lock acquisition.',
            errorCode: primaryErrorCode,
            partial: true,
            budgetExhausted: true,
            durationMs: budget.elapsedMs(),
          };
        } else {
          try {
            const lockResult = await lockClient.query<{ locked: boolean }>(
              `SELECT pg_try_advisory_lock(${CRON_ADVISORY_LOCK_KEY}::bigint) AS locked`
            );
            lockAcquired = lockResult.rows?.[0]?.locked === true;
          } catch (lockErr) {
            // Lock query failed (e.g. read timeout); PG may still hold the lock server-side.
            discardClient = true;
            primaryError = lockErr;
            const failure = getSessionFailure();
            primaryErrorCode = failure ? failure.errorCode : classifyDbErrorCode(lockErr);
            httpStatus = 503;
            responseBody = {
              ok: false,
              error: 'Failed to acquire cron advisory lock.',
              errorCode: primaryErrorCode,
              durationMs: budget.elapsedMs(),
            };
            throw lockErr;
          }

          {
            const failure = getSessionFailure();
            if (failure) throw createSessionBrokenError(failure);
          }

          if (!lockAcquired) {
            lockContended = true;
            httpStatus = 409;
            responseBody = {
              ok: false,
              skipped: true,
              reason: 'advisory_lock_contended',
              durationMs: budget.elapsedMs(),
            };
          } else {
            const activeClient = lockClient;
            const funnelConfig = await getPublicFunnelConfig(activeClient);

            const scopedWhatsApp = createWhatsAppService({
              getEnv,
              getNowMs,
              timeoutMs: budget.config.whatsappRequestTimeoutMs,
              maxAttempts: budget.config.whatsappMaxAttempts,
              retryDelayMs: budget.config.whatsappRetryDelayMs,
              checkOptOut: async (phoneKey: string) => {
                const failure = getSessionFailure();
                if (failure) throw createSessionBrokenError(failure);
                try {
                  return await isWhatsAppPhoneOptedOut(phoneKey, activeClient);
                } catch (err) {
                  if (getSessionFailure() || isUncertainSessionError(err)) throw err;
                  return true;
                }
              },
              checkConsent: async (phoneKey: string, requireExplicitConsent: boolean) => {
                const failure = getSessionFailure();
                if (failure) throw createSessionBrokenError(failure);
                try {
                  return await checkWhatsAppConsentAndSuppression(
                    phoneKey,
                    requireExplicitConsent,
                    activeClient
                  );
                } catch (err) {
                  if (getSessionFailure() || isUncertainSessionError(err)) throw err;
                  return {
                    allowed: false,
                    reasonCode: 'MISSING_WHATSAPP_CONSENT' as const,
                    reasonMessage:
                      'Consent verification failed; blocking automated send conservatively.',
                  };
                }
              },
              logAttempt: async (entry: WhatsAppMessageLogEntry) => {
                const failure = getSessionFailure();
                if (failure) throw createSessionBrokenError(failure);
                try {
                  return await logWhatsAppMessageAttempt(entry, activeClient);
                } catch (err) {
                  if (getSessionFailure() || isUncertainSessionError(err)) throw err;
                  return null;
                }
              },
            });

            const guardedSendWhatsApp: typeof scopedWhatsApp.sendNotification = async (reqArgs) => {
              const failure = getSessionFailure();
              if (failure) {
                throw createSessionBrokenError(failure);
              }
              return scopedWhatsApp.sendNotification(reqArgs);
            };

            const scopedTelegramClient = createTelegramBotClient({
              getEnv,
              timeoutMs: budget.config.telegramRequestTimeoutMs,
            });
            const scopedTelegram = createTelegramNotificationService({
              getEnv,
              runner: activeClient,
              client: scopedTelegramClient,
              logAttempt: async (entry: WhatsAppMessageLogEntry) => {
                const failure = getSessionFailure();
                if (failure) throw createSessionBrokenError(failure);
                try {
                  return await logWhatsAppMessageAttempt(entry, activeClient);
                } catch (err) {
                  if (getSessionFailure() || isUncertainSessionError(err)) throw err;
                  return null;
                }
              },
            });

            const guardedSendTelegram: typeof scopedTelegram = async (reqArgs) => {
              const failure = getSessionFailure();
              if (failure) {
                throw createSessionBrokenError(failure);
              }
              return scopedTelegram(reqArgs);
            };

            cronSummary = await runCronCycle({
              runner: activeClient,
              sendWhatsAppNotification: guardedSendWhatsApp,
              sendTelegramNotification: guardedSendTelegram,
              getCalIdUrl: () => funnelConfig.CAL_ID_URL,
              getWebinarUrl: () => funnelConfig.WEBINAR_GG_URL,
              formatReminderTime,
              getNowMs,
              getEnv,
              budget,
              rotationIndex,
              runWebhookRecovery: async ({ budget: b, sectionDeadlineMs, runner: r }) => {
                const failure = getSessionFailure();
                if (failure) {
                  throw createSessionBrokenError(failure);
                }
                try {
                  // Fair rotation across the 3 isolated recovery categories so sustained
                  // WANotifier webhook backlogs can never indefinitely starve Webinar.gg
                  // or Cal.id recovery, while preserving unused-budget redistribution.
                  const recoveryOrderBase = ['wanotifier', 'webinar_gg_op', 'cal_id'] as const;
                  const shift = Math.abs(rotationIndex) % recoveryOrderBase.length;
                  const rotatedCategories = [
                    ...recoveryOrderBase.slice(shift),
                    ...recoveryOrderBase.slice(0, shift),
                  ] as Array<'wanotifier' | 'webinar_gg_op' | 'cal_id'>;

                  const effectiveSectionDeadline =
                    sectionDeadlineMs !== undefined
                      ? Math.min(b.processingDeadlineMs, sectionDeadlineMs)
                      : b.processingDeadlineMs;

                  let resRecovery: CronWebhookRecoverySummary = {
                    attempted: 0,
                    recovered: 0,
                    expired: 0,
                    markedUncertain: 0,
                    deferred: 0,
                    budgetExhausted: false,
                    partial: false,
                  };
                  let bookingRecovery = {
                    webinarOpsMarkedUncertain: 0,
                    webinarOpsAttempted: 0,
                    webinarOpsFinalized: 0,
                    webinarOpsDeferred: 0,
                    webinarOpsOldestAgeMs: null as number | null,
                    calEventsAttempted: 0,
                    calEventsRecovered: 0,
                    calEventsDeferred: 0,
                    calEventsOldestAgeMs: null as number | null,
                    deferred: 0,
                    budgetExhausted: false,
                  };

                  for (let catIdx = 0; catIdx < rotatedCategories.length; catIdx += 1) {
                    if (getSessionFailure()) {
                      throw createSessionBrokenError(getSessionFailure()!);
                    }
                    if (!b.canStartDbOp(effectiveSectionDeadline)) {
                      break;
                    }
                    const cat = rotatedCategories[catIdx];
                    const remainingCats = rotatedCategories.length - catIdx;
                    const remMs = Math.max(0, effectiveSectionDeadline - b.nowMs());
                    const catSliceMs =
                      remainingCats <= 1
                        ? remMs
                        : Math.max(b.config.minDbOpBudgetMs, Math.floor(remMs / remainingCats));
                    const catDeadlineMs = Math.min(effectiveSectionDeadline, b.nowMs() + catSliceMs);

                    if (cat === 'wanotifier') {
                      resRecovery = await recoverWebhooks({
                        runner: r,
                        sendWhatsAppNotification: guardedSendWhatsApp,
                        getNowMs,
                        getEnv,
                        budget: b,
                        sectionDeadlineMs: catDeadlineMs,
                      });
                    } else if (cat === 'webinar_gg_op') {
                      const wbOut = await recoverPendingBookingOperations({
                        runner: r,
                        budget: b,
                        sectionDeadlineMs: catDeadlineMs,
                        calIdFallbackUrl: funnelConfig.CAL_ID_URL,
                        getNowMs,
                        getEnv,
                        categoryOrder: ['webinar_gg_op'],
                        subDeadlines: { webinar_gg_op: catDeadlineMs },
                      });
                      bookingRecovery.webinarOpsMarkedUncertain += wbOut.webinarOpsMarkedUncertain;
                      bookingRecovery.webinarOpsAttempted += wbOut.webinarOpsAttempted;
                      bookingRecovery.webinarOpsFinalized += wbOut.webinarOpsFinalized;
                      bookingRecovery.webinarOpsDeferred += wbOut.webinarOpsDeferred;
                      bookingRecovery.webinarOpsOldestAgeMs = wbOut.webinarOpsOldestAgeMs;
                      bookingRecovery.deferred += wbOut.deferred;
                      bookingRecovery.budgetExhausted =
                        bookingRecovery.budgetExhausted || wbOut.budgetExhausted;
                    } else {
                      const calOut = await recoverPendingBookingOperations({
                        runner: r,
                        budget: b,
                        sectionDeadlineMs: catDeadlineMs,
                        calIdFallbackUrl: funnelConfig.CAL_ID_URL,
                        getNowMs,
                        getEnv,
                        categoryOrder: ['cal_id'],
                        subDeadlines: { cal_id: catDeadlineMs },
                      });
                      bookingRecovery.calEventsAttempted += calOut.calEventsAttempted;
                      bookingRecovery.calEventsRecovered += calOut.calEventsRecovered;
                      bookingRecovery.calEventsDeferred += calOut.calEventsDeferred;
                      bookingRecovery.calEventsOldestAgeMs = calOut.calEventsOldestAgeMs;
                      bookingRecovery.deferred += calOut.deferred;
                      bookingRecovery.budgetExhausted =
                        bookingRecovery.budgetExhausted || calOut.budgetExhausted;
                    }
                  }

                  const anyDeferred = (resRecovery.deferred ?? 0) + bookingRecovery.deferred;
                  const globalBudgetExhausted = !b.canStartDbOp(effectiveSectionDeadline);
                  const combinedRecovery: CronWebhookRecoverySummary = {
                    attempted:
                      resRecovery.attempted +
                      bookingRecovery.webinarOpsAttempted +
                      bookingRecovery.calEventsAttempted,
                    recovered:
                      resRecovery.recovered +
                      bookingRecovery.webinarOpsFinalized +
                      bookingRecovery.calEventsRecovered,
                    expired: resRecovery.expired,
                    markedUncertain:
                      resRecovery.markedUncertain + bookingRecovery.webinarOpsMarkedUncertain,
                    deferred: anyDeferred,
                    budgetExhausted:
                      globalBudgetExhausted ||
                      (Boolean(resRecovery.budgetExhausted) && anyDeferred > 0),
                    partial:
                      Boolean(resRecovery.partial) ||
                      anyDeferred > 0 ||
                      bookingRecovery.budgetExhausted,
                  };
                  webhookRecovery = combinedRecovery;
                  return combinedRecovery;
                } catch (err) {
                  if (getSessionFailure() || isUncertainSessionError(err)) {
                    throw err;
                  }
                  const errCode = classifyDbErrorCode(err);
                  logger.warn('[Cron] WANotifier webhook recovery failed:', errCode);
                  webhookRecovery = {
                    attempted: 0,
                    recovered: 0,
                    expired: 0,
                    markedUncertain: 0,
                    partial: true,
                    errorCode: errCode,
                  };
                  return webhookRecovery;
                }
              },
            });

            {
              const failure = getSessionFailure();
              if (failure) throw createSessionBrokenError(failure);
            }

            executionMeta = cronSummary.execution ?? budget.buildExecutionMeta(rotationIndex);
            httpStatus = 200;
            responseBody = {
              ok: true,
              nudges: cronSummary.nudges,
              reminders: cronSummary.reminders,
              partial: executionMeta.partial,
              budgetExhausted: executionMeta.budgetExhausted,
              durationMs: executionMeta.durationMs,
              cronSummary,
              webhookRecovery,
              execution: executionMeta,
            };
          }
        }
      }
    } catch (err) {
      if (!primaryError) {
        primaryError = err;
      }
      const failure = getSessionFailure();
      if (failure) {
        // Preserve original asynchronous SQLSTATE classification rather than overwriting
        // it with a follow-on generic "client is not queryable" error.
        primaryErrorCode = failure.errorCode;
        discardClient = true;
      } else if (!primaryErrorCode) {
        primaryErrorCode = classifyDbErrorCode(err);
      }
      if (isUncertainSessionError(err)) {
        discardClient = true;
      }
      if (httpStatus === 200) {
        httpStatus = primaryErrorCode === 'PG_CONNECT_TIMEOUT' ? 503 : 500;
        responseBody = {
          ok: false,
          error: 'Cron execution failed.',
          errorCode: primaryErrorCode,
          ...(failure?.sqlState ? { sqlState: failure.sqlState } : {}),
          durationMs: budget.elapsedMs(),
        };
      }
    } finally {
      if (lockClient) {
        if (lockAcquired && !discardClient && !getSessionFailure()) {
          try {
            const unlockRes = await lockClient.query<Record<string, unknown>>(
              `SELECT pg_advisory_unlock(${CRON_ADVISORY_LOCK_KEY}::bigint) AS unlocked`
            );
            if (!isUnlockConfirmed(unlockRes.rows)) {
              discardClient = true;
              cleanupErrorCode = 'ADVISORY_UNLOCK_RETURNED_FALSE';
            }
          } catch (unlockErr) {
            discardClient = true;
            const failure = getSessionFailure();
            cleanupErrorCode = `ADVISORY_UNLOCK_${failure ? failure.errorCode : classifyDbErrorCode(unlockErr)}`;
          }
        } else if (lockAcquired && (discardClient || getSessionFailure())) {
          // Discarding closes the TCP session so PostgreSQL releases the session advisory lock.
          cleanupErrorCode = cleanupErrorCode ?? 'ADVISORY_LOCK_CLIENT_DISCARDED';
        }

        if (sessionTimeoutsApplied && !discardClient && !getSessionFailure()) {
          if (budget.remainingMs() < budget.config.minDbOpBudgetMs) {
            discardClient = true;
            cleanupErrorCode =
              cleanupErrorCode ?? 'SESSION_RESET_SKIPPED_BUDGET_EXHAUSTED';
          } else {
            try {
              await lockClient.query('RESET statement_timeout');
              await lockClient.query('RESET lock_timeout');
              await lockClient.query('RESET idle_in_transaction_session_timeout');
            } catch (resetErr) {
              discardClient = true;
              const failure = getSessionFailure();
              cleanupErrorCode =
                cleanupErrorCode ??
                `SESSION_TIMEOUT_RESET_${failure ? failure.errorCode : classifyDbErrorCode(resetErr)}`;
            }
          }
        }

        // Restore original query method before returning a healthy client to the pool.
        if (originalClientQuery) {
          try {
            if (hadOwnQueryProp && originalOwnQueryDescriptor) {
              Object.defineProperty(lockClient, 'query', originalOwnQueryDescriptor);
            } else {
              delete (lockClient as unknown as { query?: unknown }).query;
            }
          } catch {
            discardClient = true;
          }
        }

        if (!releaseAttempted) {
          releaseAttempted = true;
          try {
            lockClient.release(discardClient ? true : undefined);
            clientReleased = true;
          } catch (releaseErr) {
            discardClient = true;
            cleanupErrorCode =
              cleanupErrorCode ?? `CLIENT_RELEASE_${classifyDbErrorCode(releaseErr)}`;
          } finally {
            // Detach scoped listener strictly AFTER pg-pool's release() synchronously re-attaches
            // idleListener on healthy handoff so there is zero unhandled-error window.
            // Keep listener attached on discarded/failed clients while teardown completes.
            if (
              onClientError &&
              !discardClient &&
              clientReleased &&
              typeof lockClient.removeListener === 'function'
            ) {
              try {
                lockClient.removeListener('error', onClientError);
              } catch {
                // ignore listener removal errors
              }
            }
          }
        }
      }
    }

    const totalDurationMs = budget.elapsedMs();
    if (responseBody && typeof responseBody === 'object') {
      responseBody.durationMs = totalDurationMs;
      if (executionMeta) {
        executionMeta.durationMs = totalDurationMs;
      }
    }

    // Structured, PII-free observability log (no phones, names, message bodies, tokens, or DSNs).
    const logPayload = {
      event: lockContended
        ? 'cron_lock_contended'
        : primaryError
          ? 'cron_failed'
          : executionMeta?.partial
            ? 'cron_partial'
            : 'cron_complete',
      httpStatus,
      durationMs: totalDurationMs,
      totalBudgetMs: budget.config.totalBudgetMs,
      processingBudgetMs: budget.config.processingBudgetMs,
      cleanupReserveMs: budget.config.cleanupReserveMs,
      budgetExhausted: executionMeta?.budgetExhausted ?? budget.hasExhaustedFlag(),
      partial: executionMeta?.partial ?? Boolean(primaryError),
      lockAcquired,
      lockContended,
      clientDiscarded: discardClient,
      clientReleased,
      rotationIndex,
      ...(primaryErrorCode ? { primaryErrorCode } : {}),
      ...(cleanupErrorCode ? { cleanupErrorCode } : {}),
      ...(sessionState.failure
        ? {
            sessionFailureErrorCode: sessionState.failure.errorCode,
            ...(sessionState.failure.sqlState ? { sessionFailureSqlState: sessionState.failure.sqlState } : {}),
            sessionFailureMessage: sessionState.failure.message,
          }
        : {}),
      ...(cronSummary
        ? {
            nudges: cronSummary.nudges,
            reminders: cronSummary.reminders,
            cancelledOrExpired: cronSummary.cancelledOrExpired,
            retriesRecovered: cronSummary.retriesRecovered,
            deadLettered: cronSummary.deadLettered,
            uncertainTimeouts: cronSummary.uncertainTimeouts,
            suppressed: cronSummary.suppressed,
            blockedUnavailable: cronSummary.blockedUnavailable,
            staleRecoveredToUncertain: cronSummary.staleRecoveredToUncertain,
            acceptedFlagsSynced: cronSummary.acceptedFlagsSynced,
            pendingSchedulesResolved: cronSummary.pendingSchedulesResolved ?? 0,
            webhookAttempted: webhookRecovery.attempted,
            webhookRecovered: webhookRecovery.recovered,
            webhookExpired: webhookRecovery.expired,
            webhookDeferred: webhookRecovery.deferred ?? 0,
          }
        : {}),
      ...(executionMeta
        ? {
            deferredSections: executionMeta.remainingBacklog.deferredSections,
            exactDeferredInFetchedPages: executionMeta.remainingBacklog.exactDeferredInFetchedPages,
            hasLowerBoundEstimate: executionMeta.remainingBacklog.hasLowerBoundEstimate,
          }
        : {}),
    };

    if (primaryError || cleanupErrorCode) {
      logger.error('[Cron]', JSON.stringify(logPayload));
    } else if (lockContended || executionMeta?.partial) {
      logger.warn('[Cron]', JSON.stringify(logPayload));
    } else {
      logger.info('[Cron]', JSON.stringify(logPayload));
    }

    res.status(httpStatus).json(responseBody);
  };
}
