import crypto from 'crypto';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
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

export function createCronRunHandler(deps: CronEndpointDeps = {}) {
  const getCronSecret = deps.getCronSecret ?? (() => process.env.CRON_SECRET);
  const connectCronClient = deps.connectCronClient ?? (() => getCronPool().connect());
  const getPublicFunnelConfig =
    deps.getPublicFunnelConfig ??
    (async () => ({
      CAL_ID_URL: 'https://cal.id/rajivmehta/bizopp-meeting',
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

        if (applySessionTimeouts) {
          try {
            await lockClient.query(`SET statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`);
            await lockClient.query(`SET lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
            await lockClient.query(
              `SET idle_in_transaction_session_timeout = '${Math.trunc(idleTxTimeoutMs)}ms'`
            );
            sessionTimeoutsApplied = true;
          } catch (setErr) {
            discardClient = true;
            primaryError = setErr;
            primaryErrorCode = classifyDbErrorCode(setErr);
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
            primaryErrorCode = classifyDbErrorCode(lockErr);
            httpStatus = 503;
            responseBody = {
              ok: false,
              error: 'Failed to acquire cron advisory lock.',
              errorCode: primaryErrorCode,
              durationMs: budget.elapsedMs(),
            };
            throw lockErr;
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
                try {
                  return await isWhatsAppPhoneOptedOut(phoneKey, activeClient);
                } catch (err) {
                  if (isUncertainSessionError(err)) throw err;
                  return true;
                }
              },
              checkConsent: async (phoneKey: string, requireExplicitConsent: boolean) => {
                try {
                  return await checkWhatsAppConsentAndSuppression(
                    phoneKey,
                    requireExplicitConsent,
                    activeClient
                  );
                } catch (err) {
                  if (isUncertainSessionError(err)) throw err;
                  return {
                    allowed: false,
                    reasonCode: 'MISSING_WHATSAPP_CONSENT' as const,
                    reasonMessage:
                      'Consent verification failed; blocking automated send conservatively.',
                  };
                }
              },
              logAttempt: async (entry: WhatsAppMessageLogEntry) => {
                try {
                  return await logWhatsAppMessageAttempt(entry, activeClient);
                } catch (err) {
                  if (isUncertainSessionError(err)) throw err;
                  return null;
                }
              },
            });

            const scopedTelegramClient = createTelegramBotClient({
              getEnv,
              timeoutMs: budget.config.telegramRequestTimeoutMs,
            });
            const scopedTelegram = createTelegramNotificationService({
              getEnv,
              runner: activeClient,
              client: scopedTelegramClient,
              logAttempt: async (entry: WhatsAppMessageLogEntry) => {
                try {
                  return await logWhatsAppMessageAttempt(entry, activeClient);
                } catch (err) {
                  if (isUncertainSessionError(err)) throw err;
                  return null;
                }
              },
            });

            cronSummary = await runCronCycle({
              runner: activeClient,
              sendWhatsAppNotification: scopedWhatsApp.sendNotification,
              sendTelegramNotification: scopedTelegram,
              getCalIdUrl: () => funnelConfig.CAL_ID_URL,
              getWebinarUrl: () => funnelConfig.WEBINAR_GG_URL,
              formatReminderTime,
              getNowMs,
              getEnv,
              budget,
              rotationIndex,
              runWebhookRecovery: async ({ budget: b, sectionDeadlineMs, runner: r }) => {
                try {
                  const resRecovery = await recoverWebhooks({
                    runner: r,
                    sendWhatsAppNotification: scopedWhatsApp.sendNotification,
                    getNowMs,
                    getEnv,
                    budget: b,
                    sectionDeadlineMs,
                  });
                  webhookRecovery = resRecovery;
                  return resRecovery;
                } catch (err) {
                  if (isUncertainSessionError(err)) {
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
      if (!primaryErrorCode) {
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
          durationMs: budget.elapsedMs(),
        };
      }
    } finally {
      if (lockClient) {
        if (lockAcquired && !discardClient) {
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
            cleanupErrorCode = `ADVISORY_UNLOCK_${classifyDbErrorCode(unlockErr)}`;
          }
        } else if (lockAcquired && discardClient) {
          // Discarding closes the TCP session so PostgreSQL releases the session advisory lock.
          cleanupErrorCode = cleanupErrorCode ?? 'ADVISORY_LOCK_CLIENT_DISCARDED';
        }

        if (sessionTimeoutsApplied && !discardClient) {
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
              cleanupErrorCode =
                cleanupErrorCode ?? `SESSION_TIMEOUT_RESET_${classifyDbErrorCode(resetErr)}`;
            }
          }
        }

        try {
          lockClient.release(discardClient ? true : undefined);
          clientReleased = true;
        } catch (releaseErr) {
          cleanupErrorCode =
            cleanupErrorCode ?? `CLIENT_RELEASE_${classifyDbErrorCode(releaseErr)}`;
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
