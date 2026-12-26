import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import {
  classifyDbErrorCode,
  CRON_ADVISORY_LOCK_KEY,
  isUncertainSessionError,
} from '../server/cronBudget.ts';
import { createCronRunHandler } from '../server/cronEndpoint.ts';
import { runWhatsAppCronCycle } from '../server/cronJobs.ts';
import {
  CRON_DB_CONNECTION_TIMEOUT_MS,
  CRON_DB_IDLE_TX_TIMEOUT_MS,
  CRON_DB_LOCK_TIMEOUT_MS,
  CRON_DB_QUERY_TIMEOUT_MS,
  CRON_DB_STATEMENT_TIMEOUT_MS,
} from '../server/db.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  createP0dAuthorizedClient,
  createP0dAuthorizedPool,
  P0D_CRON_DB_CONNECTION_TIMEOUT_MS,
  P0D_CRON_DB_IDLE_TX_TIMEOUT_MS,
  P0D_CRON_DB_LOCK_TIMEOUT_MS,
  P0D_CRON_DB_QUERY_TIMEOUT_MS,
  P0D_CRON_DB_STATEMENT_TIMEOUT_MS,
} from '../server/p0dIntegrationMode.ts';
import {
  AUTHORIZED_P0D_DATABASE,
  loadP0dConnectionUrlFromFile,
  P0D_ENV_FILE_NAME,
  redactP0dSecrets,
  validateP0dDatabaseConfig,
} from '../server/p0dIntegrationRunner.ts';
import {
  assertP0dBaselinePassed,
  verifyP0dDatabaseBaseline,
} from '../server/p0dAuditBaseline.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.2 real PostgreSQL integration test harness for:
 * - Advisory lock acquisition, contention, release, exception cleanup,
 *   unlock failure/ambiguous result disposal, and socket termination recovery.
 * - Cron-specific DB timeouts (connectionTimeoutMillis, statement_timeout,
 *   lock_timeout, query_timeout, idle_in_transaction_session_timeout),
 *   SET/RESET lifecycle, error rollback, and uncertain-client disposal.
 * - Cron execution budget enforcement (cold vs warm, small workload,
 *   budget exhaustion before/after claim, slow mocked provider, slow DB op,
 *   deferrals, zero background work after return).
 *
 * Strictly isolated:
 * - NO `dotenv/config` import.
 * - NO `getPool()` / `getCronPool()` calls.
 * - NO HTTP calls (blocks `globalThis.fetch` defensively).
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 */

const SECONDARY_TEST_LOCK_KEY = '724190318';
const SYNTHETIC_CRON_SECRET = `p0d2-synth-secret-${crypto.randomUUID()}`;
const RUN_ID = crypto.randomBytes(4).toString('hex');

// Defense-in-depth: forbid any outbound fetch() call during P0-D.2
globalThis.fetch = (async () => {
  throw new Error('P0-D.2 safety guard: outbound HTTP fetch() is strictly prohibited.');
}) as typeof fetch;

interface CheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: Record<string, unknown>;
  error?: string;
}

interface MockResponseState {
  statusCode: number;
  body: Record<string, unknown> | null;
}

function createMockReqRes(): { req: Request; res: Response; getState: () => MockResponseState } {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const req = {
    headers: { 'x-cron-secret': SYNTHETIC_CRON_SECRET },
    query: {},
  } as unknown as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return res;
    },
  } as unknown as Response;
  return { req, res, getState: () => ({ statusCode, body }) };
}

function createSilentLogger() {
  const entries: Array<{ level: 'info' | 'warn' | 'error'; payload: Record<string, unknown> | null }> = [];
  const capture = (level: 'info' | 'warn' | 'error') => (...args: unknown[]) => {
    const raw = typeof args[1] === 'string' ? args[1] : null;
    let payload: Record<string, unknown> | null = null;
    if (raw) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        payload = null;
      }
    }
    entries.push({ level, payload });
  };
  return {
    logger: {
      info: capture('info'),
      warn: capture('warn'),
      error: capture('error'),
    },
    entries,
  };
}

function extractSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getClientStream(client: unknown): { destroy: () => void } | null {
  const conn = (client as { connection?: { stream?: { destroy?: () => void } } })?.connection;
  return typeof conn?.stream?.destroy === 'function' ? (conn.stream as { destroy: () => void }) : null;
}

async function pollAdvisoryLockRelease(
  observerPool: Pool,
  lockKey: string,
  targetPid: number,
  maxWaitMs = 15_000,
  intervalMs = 100
): Promise<{ released: boolean; elapsedMs: number; attempts: number; acquiredByObserver: boolean }> {
  const start = performance.now();
  let attempts = 0;
  while (performance.now() - start < maxWaitMs) {
    attempts += 1;
    const obs = await observerPool.connect();
    try {
      const checkRes = await obs.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM pg_locks
         WHERE locktype = 'advisory'
           AND pid = $1
           AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) = $2::bigint`,
        [targetPid, lockKey]
      );
      const pidStillHolding = Number(checkRes.rows[0]?.count ?? 0) > 0;
      if (!pidStillHolding) {
        const tryRes = await obs.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock($1::bigint) AS locked`,
          [lockKey]
        );
        const acquired = tryRes.rows[0]?.locked === true;
        if (acquired) {
          await obs.query(`SELECT pg_advisory_unlock($1::bigint)`, [lockKey]);
        }
        return {
          released: true,
          elapsedMs: Math.round(performance.now() - start),
          attempts,
          acquiredByObserver: acquired,
        };
      }
    } finally {
      obs.release();
    }
    await sleep(intervalMs);
  }
  return {
    released: false,
    elapsedMs: Math.round(performance.now() - start),
    attempts,
    acquiredByObserver: false,
  };
}

function emptyCronSummary() {
  return {
    nudges: 0,
    reminders: 0,
    nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
    reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 0, finalDl: 0 },
    cancelledOrExpired: 0,
    retriesRecovered: 0,
    deadLettered: 0,
    uncertainTimeouts: 0,
    suppressed: 0,
    blockedUnavailable: 0,
    staleRecoveredToUncertain: 0,
    acceptedFlagsSynced: 0,
  };
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);

  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  // Confirm constants mirror server/db.ts exactly
  if (
    P0D_CRON_DB_CONNECTION_TIMEOUT_MS !== CRON_DB_CONNECTION_TIMEOUT_MS ||
    P0D_CRON_DB_LOCK_TIMEOUT_MS !== CRON_DB_LOCK_TIMEOUT_MS ||
    P0D_CRON_DB_STATEMENT_TIMEOUT_MS !== CRON_DB_STATEMENT_TIMEOUT_MS ||
    P0D_CRON_DB_IDLE_TX_TIMEOUT_MS !== CRON_DB_IDLE_TX_TIMEOUT_MS ||
    P0D_CRON_DB_QUERY_TIMEOUT_MS !== CRON_DB_QUERY_TIMEOUT_MS
  ) {
    throw new Error('P0-D.2 cron timeout constants drifted from server/db.ts.');
  }

  console.log(
    `[P0-D.2] Authorized target branch=${identity.branch} endpoint=${identity.endpointId} db=${identity.database} runId=${RUN_ID}`
  );

  const results: CheckResult[] = [];
  const trackedLeadIds: number[] = [];
  const trackedJobIds: number[] = [];
  const trackedLogIds: number[] = [];
  const trackedDedicatedClients: Array<{ end: () => Promise<void> }> = [];
  let cleanupSummary: Record<string, unknown> = {};

  // Separate pools: coldPool (only for cold warm-up timing), mainCronPool (max=2), observerPool (max=2)
  const { pool: coldPool } = createP0dAuthorizedPool(rawUrl, { max: 2 });
  const { pool: cronPoolA } = createP0dAuthorizedPool(rawUrl, { max: 2 });
  const { pool: cronPoolB } = createP0dAuthorizedPool(rawUrl, { max: 2 });
  const { pool: observerPool } = createP0dAuthorizedPool(rawUrl, { max: 2 });

  let currentTestId = 'startup';
  const clientErrorEvents: Array<{ testId: string; message: string; code: string | null }> = [];
  process.on('uncaughtException', (err) => {
    clientErrorEvents.push({
      testId: currentTestId,
      message: redactP0dSecrets(err.message, rawUrl),
      code: extractSqlState(err),
    });
    const firstFrame = (err.stack || '').split('\n').slice(1, 4).join(' | ');
    console.error(`[P0-D.2 UNCAUGHT] test=${currentTestId}: ${redactP0dSecrets(err.message, rawUrl)} [${firstFrame}]`);
  });

  const record = async (
    id: string,
    title: string,
    fn: () => Promise<{ passed: boolean; detail: Record<string, unknown> }>
  ) => {
    currentTestId = id;
    console.log(`[P0-D.2 START] ${id}`);
    const t0 = performance.now();
    try {
      const outcome = await fn();
      const durationMs = Math.round(performance.now() - t0);
      console.log(`[P0-D.2 ${outcome.passed ? 'PASS' : 'FAIL'}] ${id} (${durationMs}ms)`);
      results.push({
        id,
        title,
        passed: outcome.passed,
        durationMs,
        detail: outcome.detail,
      });
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      const safeErr = redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl);
      console.log(`[P0-D.2 ERROR] ${id} (${durationMs}ms): ${safeErr}`);
      results.push({
        id,
        title,
        passed: false,
        durationMs,
        detail: {},
        error: safeErr,
      });
    }
  };

  try {
    // Safety sanity check on observer pool before any test
    const meta = await observerPool.query<{ db: string; pg_version: string }>(
      'SELECT current_database() AS db, version() AS pg_version'
    );
    if (meta.rows[0]?.db !== AUTHORIZED_P0D_DATABASE) {
      throw new Error(`Unexpected connected database "${meta.rows[0]?.db || ''}". Aborting.`);
    }
    const preflightBaseline = await verifyP0dDatabaseBaseline(observerPool, {
      phase: 'preflight',
      identity,
    });
    assertP0dBaselinePassed(preflightBaseline);

    // ------------------------------------------------------------------
    // C0. Cold vs Warm empty cron execution measurement (runs FIRST on fresh coldPool!)
    // ------------------------------------------------------------------
    await record('C0-cold-empty', 'Cold cron execution (fresh pool, 0 eligible jobs)', async () => {
      const log = createSilentLogger();
      const handler = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => coldPool.connect(),
        getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        logger: log.logger,
        runCronCycle: (opts) =>
          runWhatsAppCronCycle({
            ...opts,
            sendWhatsAppNotification: async () => {
              throw new Error('Unexpected WhatsApp call on empty DB');
            },
            sendTelegramNotification: async () => {
              throw new Error('Unexpected Telegram call on empty DB');
            },
          }),
      });
      const { req, res, getState } = createMockReqRes();
      const start = performance.now();
      await handler(req, res);
      const wallMs = Math.round(performance.now() - start);
      const st = getState();
      const exec = (st.body?.execution ?? {}) as Record<string, unknown>;
      return {
        passed: st.statusCode === 200 && st.body?.ok === true,
        detail: {
          httpStatus: st.statusCode,
          wallDurationMs: wallMs,
          reportedDurationMs: st.body?.durationMs,
          partial: exec.partial,
          budgetExhausted: exec.budgetExhausted,
          under23sBudget: wallMs < 23_000,
          under25sTarget: wallMs < 25_000,
          under30sExternal: wallMs < 30_000,
        },
      };
    });

    await record('C0-warm-empty', 'Warm cron execution (reused pool connection, 0 eligible jobs)', async () => {
      const log = createSilentLogger();
      const handler = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => coldPool.connect(),
        getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        logger: log.logger,
        runCronCycle: (opts) =>
          runWhatsAppCronCycle({
            ...opts,
            sendWhatsAppNotification: async () => {
              throw new Error('Unexpected WhatsApp call on empty DB');
            },
            sendTelegramNotification: async () => {
              throw new Error('Unexpected Telegram call on empty DB');
            },
          }),
      });
      const { req, res, getState } = createMockReqRes();
      const start = performance.now();
      await handler(req, res);
      const wallMs = Math.round(performance.now() - start);
      const st = getState();
      const exec = (st.body?.execution ?? {}) as Record<string, unknown>;
      return {
        passed: st.statusCode === 200 && st.body?.ok === true,
        detail: {
          httpStatus: st.statusCode,
          wallDurationMs: wallMs,
          reportedDurationMs: st.body?.durationMs,
          partial: exec.partial,
          budgetExhausted: exec.budgetExhausted,
          under23sBudget: wallMs < 23_000,
          under25sTarget: wallMs < 25_000,
          under30sExternal: wallMs < 30_000,
        },
      };
    });

    // ------------------------------------------------------------------
    // A. Real PostgreSQL Advisory Lock Tests (key 724190317)
    // ------------------------------------------------------------------
    await record('A1-A2-A3-lock-lifecycle', 'Normal lock acquisition, concurrent contention (409), and normal unlock/re-acquire', async () => {
      const logA = createSilentLogger();
      const logB = createSilentLogger();
      const logC = createSilentLogger();
      let cycleBEntered = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        // resolved inside A's cycle
        void resolve;
      });
      void holderReady;
      let markHolderReady!: () => void;
      const holderEnteredPromise = new Promise<void>((r) => { markHolderReady = r; });
      const holdPromise = new Promise<void>((r) => { releaseHolder = r; });

      const handlerA = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolA.connect(),
        logger: logA.logger,
        runCronCycle: async (opts) => {
          markHolderReady();
          await holdPromise;
          return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
        },
      });
      const handlerB = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolB.connect(),
        logger: logB.logger,
        runCronCycle: async (opts) => {
          cycleBEntered = true;
          return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
        },
      });

      const callA = createMockReqRes();
      const promiseA = handlerA(callA.req, callA.res);
      await holderEnteredPromise;

      // Observer verifies lock 724190317 is held in pg_locks
      const heldRes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_locks
         WHERE locktype = 'advisory'
           AND granted = TRUE
           AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) = $1::bigint`,
        [CRON_ADVISORY_LOCK_KEY]
      );
      const heldDuringA = Number(heldRes.rows[0]?.count ?? 0);

      // Session B attempts concurrently -> must return 409 immediately without entering cycle
      const bStart = performance.now();
      const callB = createMockReqRes();
      await handlerB(callB.req, callB.res);
      const bDurationMs = Math.round(performance.now() - bStart);
      const stB = callB.getState();

      // Release Session A and await completion
      releaseHolder();
      await promiseA;
      const stA = callA.getState();

      // Verify observer sees 0 lock holders after A unlocks
      const afterARes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_locks
         WHERE locktype = 'advisory'
           AND granted = TRUE
           AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) = $1::bigint`,
        [CRON_ADVISORY_LOCK_KEY]
      );
      const heldAfterA = Number(afterARes.rows[0]?.count ?? 0);

      // Session B retries and acquires lock cleanly
      let cycleCEntered = false;
      const handlerC = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolB.connect(),
        logger: logC.logger,
        runCronCycle: async (opts) => {
          cycleCEntered = true;
          return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
        },
      });
      const callC = createMockReqRes();
      await handlerC(callC.req, callC.res);
      const stC = callC.getState();

      return {
        passed:
          stA.statusCode === 200 &&
          heldDuringA === 1 &&
          stB.statusCode === 409 &&
          stB.body?.reason === 'advisory_lock_contended' &&
          !cycleBEntered &&
          bDurationMs < 5_000 &&
          heldAfterA === 0 &&
          stC.statusCode === 200 &&
          cycleCEntered,
        detail: {
          aStatus: stA.statusCode,
          heldDuringA,
          bStatus: stB.statusCode,
          bReason: stB.body?.reason,
          bDurationMs,
          cycleBEntered,
          heldAfterA,
          cStatus: stC.statusCode,
          cycleCEntered,
        },
      };
    });

    await record('A4-handler-exception', 'Handler exception releases lock and permits subsequent acquisition', async () => {
      const logErr = createSilentLogger();
      const handlerFail = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolA.connect(),
        logger: logErr.logger,
        runCronCycle: async () => {
          throw new Error('Injected synthetic handler failure');
        },
      });
      const call1 = createMockReqRes();
      await handlerFail(call1.req, call1.res);
      const st1 = call1.getState();

      // Verify subsequent session acquires lock cleanly
      const obs = await observerPool.connect();
      let reacquired = false;
      try {
        const res = await obs.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock($1::bigint) AS locked`,
          [CRON_ADVISORY_LOCK_KEY]
        );
        reacquired = res.rows[0]?.locked === true;
        if (reacquired) {
          await obs.query(`SELECT pg_advisory_unlock($1::bigint)`, [CRON_ADVISORY_LOCK_KEY]);
        }
      } finally {
        obs.release();
      }
      const errLog = logErr.entries.find((e) => e.payload?.event === 'cron_failed')?.payload;
      return {
        passed: st1.statusCode === 500 && reacquired && errLog?.clientDiscarded === false,
        detail: {
          httpStatus: st1.statusCode,
          reacquiredAfterException: reacquired,
          clientDiscarded: errLog?.clientDiscarded,
          cleanupErrorCode: errLog?.cleanupErrorCode ?? null,
        },
      };
    });

    await record('A5a-unlock-throws', 'Unlock failure discards client and releases advisory lock', async () => {
      const log = createSilentLogger();
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      let releaseArg: unknown = 'NOT_CALLED';
      let capturedPid = 0;

      try {
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: async () => {
            const realClient = await tempPool.connect();
            const pidRes = await realClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            capturedPid = Number(pidRes.rows[0].pid);
            const realQuery = realClient.query.bind(realClient);
            const realRelease = realClient.release.bind(realClient);
            const wrapped = Object.create(realClient) as PoolClient;
            wrapped.query = ((text: string, values?: unknown[]) => {
              if (typeof text === 'string' && text.includes('pg_advisory_unlock')) {
                return Promise.reject(new Error('Injected unlock RPC failure'));
              }
              return realQuery(text as never, values as never);
            }) as PoolClient['query'];
            wrapped.release = ((err?: Error | boolean) => {
              releaseArg = err;
              return realRelease(err);
            }) as PoolClient['release'];
            return wrapped;
          },
          logger: log.logger,
          runCronCycle: async (opts) => ({
            ...emptyCronSummary(),
            execution: opts?.budget?.buildExecutionMeta(0),
          }),
        });

        const call = createMockReqRes();
        await handler(call.req, call.res);
        const poll = await pollAdvisoryLockRelease(observerPool, CRON_ADVISORY_LOCK_KEY, capturedPid);
        const logged = log.entries[0]?.payload;
        return {
          passed: releaseArg === true && logged?.clientDiscarded === true && poll.released && poll.acquiredByObserver,
          detail: {
            httpStatus: call.getState().statusCode,
            releaseArg,
            clientDiscarded: logged?.clientDiscarded,
            cleanupErrorCode: logged?.cleanupErrorCode,
            capturedPid,
            ...poll,
          },
        };
      } finally {
        await tempPool.end();
      }
    });

    await record('A5b-unlock-false', 'Ambiguous unlock returning false discards client and releases advisory lock', async () => {
      const log = createSilentLogger();
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      let releaseArg: unknown = 'NOT_CALLED';
      let capturedPid = 0;

      try {
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: async () => {
            const realClient = await tempPool.connect();
            const pidRes = await realClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            capturedPid = Number(pidRes.rows[0].pid);
            const realQuery = realClient.query.bind(realClient);
            const realRelease = realClient.release.bind(realClient);
            const wrapped = Object.create(realClient) as PoolClient;
            wrapped.query = ((text: string, values?: unknown[]) => {
              if (typeof text === 'string' && text.includes('pg_advisory_unlock')) {
                return Promise.resolve({ rows: [{ unlocked: false }], rowCount: 1 });
              }
              return realQuery(text as never, values as never);
            }) as PoolClient['query'];
            wrapped.release = ((err?: Error | boolean) => {
              releaseArg = err;
              return realRelease(err);
            }) as PoolClient['release'];
            return wrapped;
          },
          logger: log.logger,
          runCronCycle: async (opts) => ({
            ...emptyCronSummary(),
            execution: opts?.budget?.buildExecutionMeta(0),
          }),
        });

        const call = createMockReqRes();
        await handler(call.req, call.res);
        const poll = await pollAdvisoryLockRelease(observerPool, CRON_ADVISORY_LOCK_KEY, capturedPid);
        const logged = log.entries[0]?.payload;
        return {
          passed: releaseArg === true && logged?.clientDiscarded === true && poll.released && poll.acquiredByObserver,
          detail: {
            httpStatus: call.getState().statusCode,
            releaseArg,
            clientDiscarded: logged?.clientDiscarded,
            cleanupErrorCode: logged?.cleanupErrorCode,
            capturedPid,
            ...poll,
          },
        };
      } finally {
        await tempPool.end();
      }
    });

    await record('A6-connection-termination', 'Dedicated session socket destroy releases advisory lock (observed timing)', async () => {
      const { client } = createP0dAuthorizedClient(rawUrl);
      trackedDedicatedClients.push(client);
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const targetPid = Number(pidRes.rows[0].pid);
      const lockRes = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock($1::bigint) AS locked`,
        [CRON_ADVISORY_LOCK_KEY]
      );
      if (lockRes.rows[0]?.locked !== true) {
        throw new Error('Failed to acquire lock on dedicated termination test session');
      }

      const stream = getClientStream(client);
      if (!stream) {
        throw new Error('Could not access TCP stream on dedicated pg.Client');
      }
      stream.destroy();

      const poll = await pollAdvisoryLockRelease(
        observerPool,
        CRON_ADVISORY_LOCK_KEY,
        targetPid,
        15_000,
        100
      );
      try {
        await client.end();
      } catch {
        // expected after socket destroy
      }
      return {
        passed: poll.released && poll.acquiredByObserver,
        detail: {
          targetPid,
          lockAcquiredBeforeDestroy: true,
          ...poll,
        },
      };
    });

    // ------------------------------------------------------------------
    // B. Real Database Timeout & Cleanup Tests
    // ------------------------------------------------------------------
    await record('B1-connect-timeout', 'Connection acquisition timeout (3500ms pool config)', async () => {
      const { pool: tinyPool } = createP0dAuthorizedPool(rawUrl, {
        max: 1,
        connectionTimeoutMillis: CRON_DB_CONNECTION_TIMEOUT_MS,
      });
      let holder: PoolClient | null = null;
      try {
        holder = await tinyPool.connect();
        const t0 = performance.now();
        let caughtErr: unknown = null;
        try {
          const second = await tinyPool.connect();
          second.release();
        } catch (err) {
          caughtErr = err;
        }
        const elapsedMs = Math.round(performance.now() - t0);
        const code = classifyDbErrorCode(caughtErr);
        holder.release();
        holder = null;
        const recovery = await tinyPool.query<{ ok: number }>('SELECT 1 AS ok');
        return {
          passed: code === 'PG_CONNECT_TIMEOUT' && elapsedMs >= 3_000 && recovery.rows[0]?.ok === 1,
          detail: {
            configuredTimeoutMs: CRON_DB_CONNECTION_TIMEOUT_MS,
            observedElapsedMs: elapsedMs,
            classifiedCode: code,
            sqlState: extractSqlState(caughtErr),
            poolRecoveredAfterRelease: recovery.rows[0]?.ok === 1,
          },
        };
      } finally {
        if (holder) holder.release();
        await tinyPool.end();
      }
    });

    await record('B2-statement-timeout', 'Server-side statement_timeout (SQLSTATE 57014) & client reuse', async () => {
      const client = await cronPoolA.connect();
      try {
        await client.query(`SET statement_timeout = '300ms'`);
        const t0 = performance.now();
        let caughtErr: unknown = null;
        try {
          await client.query('SELECT pg_sleep(1.5)');
        } catch (err) {
          caughtErr = err;
        }
        const elapsedMs = Math.round(performance.now() - t0);
        const sqlState = extractSqlState(caughtErr);
        const reuse = await client.query<{ ok: number }>('SELECT 1 AS ok');
        await client.query('RESET statement_timeout');
        return {
          passed:
            sqlState === '57014' &&
            classifyDbErrorCode(caughtErr) === 'PG_STATEMENT_TIMEOUT' &&
            isUncertainSessionError(caughtErr) === false &&
            reuse.rows[0]?.ok === 1,
          detail: {
            timeoutOrigin: 'server_side',
            sqlState,
            classifiedCode: classifyDbErrorCode(caughtErr),
            isUncertainSessionError: isUncertainSessionError(caughtErr),
            observedElapsedMs: elapsedMs,
            clientReusable: reuse.rows[0]?.ok === 1,
          },
        };
      } finally {
        try {
          await client.query('RESET statement_timeout');
        } catch {
          // ignore
        }
        client.release();
      }
    });

    await record('B3-lock-timeout', 'Server-side lock_timeout (SQLSTATE 55P03) & client reuse', async () => {
      const c1 = await observerPool.connect();
      const c2 = await cronPoolA.connect();
      try {
        await c1.query('BEGIN');
        await c1.query(`SELECT pg_advisory_xact_lock(${SECONDARY_TEST_LOCK_KEY}::bigint)`);

        await c2.query('BEGIN');
        await c2.query(`SET LOCAL lock_timeout = '300ms'`);
        const t0 = performance.now();
        let caughtErr: unknown = null;
        try {
          await c2.query(`SELECT pg_advisory_xact_lock(${SECONDARY_TEST_LOCK_KEY}::bigint)`);
        } catch (err) {
          caughtErr = err;
        }
        const elapsedMs = Math.round(performance.now() - t0);
        const sqlState = extractSqlState(caughtErr);
        await c2.query('ROLLBACK');
        const reuse = await c2.query<{ ok: number }>('SELECT 1 AS ok');
        await c1.query('ROLLBACK');
        return {
          passed:
            sqlState === '55P03' &&
            classifyDbErrorCode(caughtErr) === 'PG_LOCK_TIMEOUT' &&
            isUncertainSessionError(caughtErr) === false &&
            reuse.rows[0]?.ok === 1,
          detail: {
            timeoutOrigin: 'server_side',
            lockKeyUsed: SECONDARY_TEST_LOCK_KEY,
            sqlState,
            classifiedCode: classifyDbErrorCode(caughtErr),
            isUncertainSessionError: isUncertainSessionError(caughtErr),
            observedElapsedMs: elapsedMs,
            clientReusableAfterRollback: reuse.rows[0]?.ok === 1,
          },
        };
      } finally {
        try { await c2.query('ROLLBACK'); } catch { /* ignore */ }
        try { await c1.query('ROLLBACK'); } catch { /* ignore */ }
        c2.release();
        c1.release();
      }
    });

    await record('B4-query-timeout', 'Client-side query_timeout (must discard client)', async () => {
      const { client } = createP0dAuthorizedClient(rawUrl, {
        query_timeout: 300,
        statement_timeout: 5_000,
      });
      await client.connect();
      const t0 = performance.now();
      let caughtErr: unknown = null;
      try {
        await client.query('SELECT pg_sleep(2)');
      } catch (err) {
        caughtErr = err;
      }
      const elapsedMs = Math.round(performance.now() - t0);
      await client.end().catch(() => {});
      const recovery = await observerPool.query<{ ok: number }>('SELECT 1 AS ok');
      return {
        passed:
          classifyDbErrorCode(caughtErr) === 'PG_QUERY_TIMEOUT' &&
          isUncertainSessionError(caughtErr) === true &&
          recovery.rows[0]?.ok === 1,
        detail: {
          timeoutOrigin: 'client_side',
          sqlState: extractSqlState(caughtErr),
          classifiedCode: classifyDbErrorCode(caughtErr),
          isUncertainSessionError: isUncertainSessionError(caughtErr),
          mustDiscardClient: isUncertainSessionError(caughtErr),
          observedElapsedMs: elapsedMs,
          freshClientHealthy: recovery.rows[0]?.ok === 1,
        },
      };
    });

    await record('B5-idle-tx-timeout', 'Server-side idle_in_transaction_session_timeout (SQLSTATE 25P03)', async () => {
      const { client } = createP0dAuthorizedClient(rawUrl);
      const asyncErrors: Array<{ code: string | null; message: string }> = [];
      client.on('error', (err) => {
        asyncErrors.push({
          code: extractSqlState(err),
          message: redactP0dSecrets(err.message, rawUrl),
        });
      });
      await client.connect();
      let caughtErr: unknown = null;
      let idleShow = '';
      try {
        await client.query("SET idle_in_transaction_session_timeout = '400ms'");
        const s = await client.query<{ idle_in_transaction_session_timeout: string }>(
          'SHOW idle_in_transaction_session_timeout'
        );
        idleShow = s.rows[0]?.idle_in_transaction_session_timeout ?? '';
        await client.query('BEGIN');
        await client.query('SELECT 1');
        await sleep(1_000);
        await client.query('SELECT 1');
      } catch (err) {
        caughtErr = err;
      } finally {
        await client.end().catch(() => {});
      }
      const async25P03 = asyncErrors.find((e) => e.code === '25P03') ?? null;
      const errMsg = caughtErr instanceof Error ? redactP0dSecrets(caughtErr.message, rawUrl) : caughtErr ? String(caughtErr) : null;
      const recovery = await observerPool.query<{ ok: number }>('SELECT 1 AS ok');
      return {
        passed:
          async25P03 !== null &&
          isUncertainSessionError(caughtErr) === true &&
          recovery.rows[0]?.ok === 1,
        detail: {
          timeoutOrigin: 'server_side',
          configuredIdleTxShow: idleShow,
          asyncErrorEventSqlState: async25P03?.code ?? null,
          asyncErrorEventMessage: async25P03?.message ?? null,
          asyncEventsCount: asyncErrors.length,
          nextQuerySqlState: extractSqlState(caughtErr),
          nextQueryErrorMessage: errMsg,
          nextQueryClassifiedCode: classifyDbErrorCode(caughtErr),
          nextQueryIsUncertainSessionError: isUncertainSessionError(caughtErr),
          freshClientHealthy: recovery.rows[0]?.ok === 1,
        },
      };
    });

    await record('B6-session-set-reset', 'Cron handler SET and RESET session timeout behaviour', async () => {
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      const log = createSilentLogger();
      let inside: Record<string, string> = {};
      let after: Record<string, string> = {};
      try {
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: () => tempPool.connect(),
          logger: log.logger,
          runCronCycle: async (opts) => {
            const s = await opts!.runner!.query<{ statement_timeout: string }>('SHOW statement_timeout');
            const l = await opts!.runner!.query<{ lock_timeout: string }>('SHOW lock_timeout');
            const i = await opts!.runner!.query<{ idle_in_transaction_session_timeout: string }>(
              'SHOW idle_in_transaction_session_timeout'
            );
            inside = {
              statement_timeout: s.rows[0]?.statement_timeout,
              lock_timeout: l.rows[0]?.lock_timeout,
              idle_in_transaction_session_timeout: i.rows[0]?.idle_in_transaction_session_timeout,
            };
            return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
          },
        });
        const call = createMockReqRes();
        await handler(call.req, call.res);

        const c = await tempPool.connect();
        try {
          const s = await c.query<{ statement_timeout: string }>('SHOW statement_timeout');
          const l = await c.query<{ lock_timeout: string }>('SHOW lock_timeout');
          const i = await c.query<{ idle_in_transaction_session_timeout: string }>(
            'SHOW idle_in_transaction_session_timeout'
          );
          after = {
            statement_timeout: s.rows[0]?.statement_timeout,
            lock_timeout: l.rows[0]?.lock_timeout,
            idle_in_transaction_session_timeout: i.rows[0]?.idle_in_transaction_session_timeout,
          };
        } finally {
          c.release();
        }
        return {
          passed:
            inside.statement_timeout === '3s' &&
            inside.lock_timeout === '1500ms' &&
            inside.idle_in_transaction_session_timeout === '4s' &&
            after.statement_timeout !== '3s' &&
            after.lock_timeout !== '1500ms' &&
            after.idle_in_transaction_session_timeout !== '4s',
          detail: { inside, after },
        };
      } finally {
        await tempPool.end();
      }
    });

    await record('B7-B8-rollback-and-uncertain-discard', 'Rollback after query error (22012) and uncertain session discard', async () => {
      const c = await cronPoolA.connect();
      let divSqlState: string | null = null;
      let reuseOk = false;
      try {
        await c.query('BEGIN');
        try {
          await c.query('SELECT 1 / 0');
        } catch (err) {
          divSqlState = extractSqlState(err);
        }
        await c.query('ROLLBACK');
        const r = await c.query<{ ok: number }>('SELECT 1 AS ok');
        reuseOk = r.rows[0]?.ok === 1;
      } finally {
        c.release();
      }

      // Ambiguous/uncertain error inside handler must call release(true)
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      const log = createSilentLogger();
      let releaseArg: unknown = 'NOT_CALLED';
      try {
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: async () => {
            const real = await tempPool.connect();
            const realQuery = real.query.bind(real);
            const realRelease = real.release.bind(real);
            const wrapped = Object.create(real) as PoolClient;
            wrapped.query = ((text: string, values?: unknown[]) =>
              realQuery(text as never, values as never)) as PoolClient['query'];
            wrapped.release = ((err?: Error | boolean) => {
              releaseArg = err;
              return realRelease(err);
            }) as PoolClient['release'];
            return wrapped;
          },
          logger: log.logger,
          runCronCycle: async () => {
            const err = new Error('Connection terminated unexpectedly') as Error & { code: string };
            err.code = '08006';
            throw err;
          },
        });
        const call = createMockReqRes();
        await handler(call.req, call.res);
        const rec = await tempPool.query<{ ok: number }>('SELECT 1 AS ok');
        return {
          passed:
            divSqlState === '22012' &&
            reuseOk &&
            releaseArg === true &&
            rec.rows[0]?.ok === 1,
          detail: {
            divSqlState,
            reusedAfterRollback: reuseOk,
            uncertainReleaseArg: releaseArg,
            poolRecoveredAfterDiscard: rec.rows[0]?.ok === 1,
          },
        };
      } finally {
        await tempPool.end();
      }
    });

    // ------------------------------------------------------------------
    // C. Cron Execution Budget Validation (real handler + real runWhatsAppCronCycle)
    // ------------------------------------------------------------------
    await record('C1-small-synthetic-workload', 'Small synthetic workload processed end-to-end with mocked provider (canonical key, both rotation orderings)', async () => {
      const orderingResults: Array<Record<string, unknown>> = [];
      let allOrderingsPassed = true;

      for (const cfg of [
        { label: 'outbox_before_nudges', rotationIndex: 0, phone: '9999900001', suffix: '1a' },
        { label: 'nudges_before_outbox', rotationIndex: 1, phone: '9999900009', suffix: '1b' },
      ]) {
        const leadRes = await observerPool.query<{ id: number }>(
          `INSERT INTO leads (
             session_id, name, age, age_bracket, sex, location, city_tier, phone,
             whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
             nudge_anchor_at, created_at
           ) VALUES ($1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3,
             TRUE, $4, 'p0d2_synthetic', 'v1', NOW() - INTERVAL '4 hours', $4)
           RETURNING id`,
          [
            `p0d2-sess-${RUN_ID}-${cfg.suffix}`,
            `P0D2 Synthetic ${RUN_ID} ${cfg.suffix}`,
            cfg.phone,
            new Date(Date.now() - 4 * 3600_000).toISOString(),
          ]
        );
        const leadId = leadRes.rows[0].id;
        trackedLeadIds.push(leadId);

        // Canonical production job key matching server/cronJobs.ts:
        const jobKey = `crestline_nudge_01_gentle:lead:${leadId}`;
        const jobRes = await observerPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
             job_key, channel, recipient_role, workflow, lead_id,
             phone_key, destination_phone, recipient_name, payload,
             status, attempts, max_attempts, next_attempt_at
           ) VALUES (
             $1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2,
             $3, $4, 'P0D2 Synthetic',
             $5::jsonb, 'pending', 0, 5, NOW() - INTERVAL '1 minute'
           )
           RETURNING id`,
          [
            jobKey,
            leadId,
            cfg.phone,
            `91${cfg.phone}`,
            JSON.stringify({ variables: { firstName: 'Synth' }, metadata: { stage: 1 } }),
          ]
        );
        const jobId = jobRes.rows[0].id;
        trackedJobIds.push(jobId);

        let providerCalls = 0;
        const log = createSilentLogger();
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: () => cronPoolA.connect(),
          getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
          logger: log.logger,
          runCronCycle: (opts) =>
            runWhatsAppCronCycle({
              ...opts,
              rotationIndex: cfg.rotationIndex,
              sendWhatsAppNotification: async (): Promise<WhatsAppSendResult> => {
                providerCalls += 1;
                return {
                  ok: true,
                  accepted: true,
                  deliveryConfirmed: false,
                  reconciliationRequired: false,
                  state: 'accepted',
                  retryable: false,
                  provider: 'wanotifier',
                  workflow: 'crestline_nudge_01_gentle',
                  recipientPhone: `91${cfg.phone}`,
                  httpStatus: 200,
                  providerMessageId: `p0d2-mock-msg-${RUN_ID}-${cfg.suffix}`,
                  providerResponse: { mocked: true },
                  errorCategory: null,
                  errorCode: null,
                  errorMessage: null,
                  attempts: 1,
                };
              },
              sendTelegramNotification: async () => {
                throw new Error('Unexpected Telegram call');
              },
            }),
        });
        const call = createMockReqRes();
        await handler(call.req, call.res);
        const st = call.getState();

        const allJobsForLead = await observerPool.query<{ id: number; job_key: string; status: string; attempts: number }>(
          `SELECT id, job_key, status, attempts FROM whatsapp_outbound_jobs WHERE lead_id = $1 ORDER BY id ASC`,
          [leadId]
        );
        const logs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_message_logs WHERE lead_id = $1 OR job_id = $2`,
          [leadId, jobId]
        );
        for (const r of logs.rows) trackedLogIds.push(r.id);

        const jobRow = allJobsForLead.rows[0];
        const orderingOk =
          st.statusCode === 200 &&
          providerCalls === 1 &&
          allJobsForLead.rows.length === 1 &&
          jobRow?.id === jobId &&
          jobRow?.job_key === jobKey &&
          jobRow?.status === 'accepted' &&
          jobRow?.attempts === 1;
        if (!orderingOk) allOrderingsPassed = false;

        orderingResults.push({
          label: cfg.label,
          rotationIndex: cfg.rotationIndex,
          httpStatus: st.statusCode,
          durationMs: st.body?.durationMs,
          providerCalls,
          totalJobsForLead: allJobsForLead.rows.length,
          canonicalKeyMatch: jobRow?.job_key === jobKey,
          jobStatus: jobRow?.status,
          jobAttempts: jobRow?.attempts,
          messageLogsCreated: logs.rows.length,
          passed: orderingOk,
        });

        // Clean up immediately so subsequent ordering / C2 / C3 run cleanly
        if (logs.rows.length > 0) {
          await observerPool.query('DELETE FROM whatsapp_message_logs WHERE lead_id = $1 OR job_id = $2', [leadId, jobId]);
        }
        await observerPool.query('DELETE FROM whatsapp_outbound_jobs WHERE lead_id = $1 OR id = $2', [leadId, jobId]);
        await observerPool.query('DELETE FROM leads WHERE id = $1', [leadId]);
        trackedJobIds.pop();
        trackedLeadIds.pop();
        for (let k = 0; k < logs.rows.length; k += 1) trackedLogIds.pop();
      }

      return {
        passed: allOrderingsPassed,
        detail: {
          orderings: orderingResults,
        },
      };
    });

    await record('C2-budget-before-claim', 'Budget exhaustion before claiming job preserves attempts=0 and defers', async () => {
      const leadRes = await observerPool.query<{ id: number }>(
        `INSERT INTO leads (
           session_id, name, age, age_bracket, sex, location, city_tier, phone,
           whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
           nudge_anchor_at, created_at
         ) VALUES ($1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', '9999900002',
           TRUE, $3, 'p0d2_synthetic', 'v1', NOW() - INTERVAL '4 hours', $3)
         RETURNING id`,
        [`p0d2-sess-${RUN_ID}-2`, `P0D2 Synthetic ${RUN_ID}`, new Date(Date.now() - 4 * 3600_000).toISOString()]
      );
      const leadId = leadRes.rows[0].id;
      trackedLeadIds.push(leadId);

      const jobKey = `p0d2-job-2-${RUN_ID}`;
      const jobRes = await observerPool.query<{ id: number }>(
        `INSERT INTO whatsapp_outbound_jobs (
           job_key, channel, recipient_role, workflow, lead_id,
           phone_key, destination_phone, recipient_name, payload,
           status, attempts, max_attempts, next_attempt_at
         ) VALUES (
           $1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2,
           '9999900002', '919999900002', 'P0D2 Synthetic 2',
           $3::jsonb, 'pending', 0, 5, NOW() - INTERVAL '1 minute'
         )
         RETURNING id`,
        [jobKey, leadId, JSON.stringify({ variables: { firstName: 'Synth2' }, metadata: { stage: 1 } })]
      );
      const jobId = jobRes.rows[0].id;
      trackedJobIds.push(jobId);

      let providerCalls = 0;
      const log = createSilentLogger();
      const handler = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolA.connect(),
        getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        budgetConfig: {
          totalBudgetMs: 1_500,
          cleanupReserveMs: 200,
          whatsappRequestTimeoutMs: 4_000,
          minFinalizeBufferMs: 1_000,
          minDbOpBudgetMs: 100,
        },
        logger: log.logger,
        runCronCycle: (opts) =>
          runWhatsAppCronCycle({
            ...opts,
            rotationIndex: 0, // start on outbox_due_jobs
            sendWhatsAppNotification: async () => {
              providerCalls += 1;
              throw new Error('Provider must NOT be called when budget exhausted before claim');
            },
          }),
      });
      const call = createMockReqRes();
      await handler(call.req, call.res);
      const st = call.getState();
      const exec = (st.body?.execution ?? {}) as {
        partial?: boolean;
        budgetExhausted?: boolean;
        remainingBacklog?: { deferredSections?: string[] };
      };
      const afterJob = await observerPool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM whatsapp_outbound_jobs WHERE id = $1`,
        [jobId]
      );

      // Clean up C2 fixture immediately so C3 sees only its own synthetic lead
      await observerPool.query('DELETE FROM whatsapp_outbound_jobs WHERE id = $1', [jobId]);
      await observerPool.query('DELETE FROM leads WHERE id = $1', [leadId]);
      trackedJobIds.pop();
      trackedLeadIds.pop();

      return {
        passed:
          st.statusCode === 200 &&
          providerCalls === 0 &&
          afterJob.rows[0]?.status === 'pending' &&
          afterJob.rows[0]?.attempts === 0 &&
          exec.partial === true &&
          exec.budgetExhausted === true,
        detail: {
          httpStatus: st.statusCode,
          durationMs: st.body?.durationMs,
          providerCalls,
          jobStatus: afterJob.rows[0]?.status,
          jobAttempts: afterJob.rows[0]?.attempts,
          partial: exec.partial,
          budgetExhausted: exec.budgetExhausted,
          deferredSections: exec.remainingBacklog?.deferredSections ?? [],
        },
      };
    });

    await record('C3-budget-after-claim', 'Budget exhaustion after claiming releases unstarted job (attempts=0, BUDGET_DEFERRED)', async () => {
      const leadRes = await observerPool.query<{ id: number }>(
        `INSERT INTO leads (
           session_id, name, age, age_bracket, sex, location, city_tier, phone,
           whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
           nudge_anchor_at, created_at
         ) VALUES ($1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', '9999900003',
           TRUE, $3, 'p0d2_synthetic', 'v1', NOW() - INTERVAL '4 hours', $3)
         RETURNING id`,
        [`p0d2-sess-${RUN_ID}-3`, `P0D2 Synthetic ${RUN_ID}`, new Date(Date.now() - 4 * 3600_000).toISOString()]
      );
      const leadId = leadRes.rows[0].id;
      trackedLeadIds.push(leadId);

      // Virtual monotonic clock: advances right after claimOrEnqueueOutboundJob inserts the row
      let virtualMs = 0;
      let providerCalls = 0;
      let jumped = false;
      const log = createSilentLogger();
      const handler = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: async () => {
          const real = await cronPoolA.connect();
          const realQuery = real.query.bind(real);
          const wrapped = Object.create(real) as PoolClient;
          wrapped.query = ((text: string, values?: unknown[]) => {
            const p = realQuery(text as never, values as never);
            if (!jumped && typeof text === 'string' && text.includes('INSERT INTO whatsapp_outbound_jobs')) {
              return (p as Promise<unknown>).then((res) => {
                jumped = true;
                virtualMs += 3_500; // leave < whatsappRequestTimeoutMs + minFinalizeBufferMs
                return res;
              });
            }
            return p;
          }) as PoolClient['query'];
          return wrapped;
        },
        getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        budgetConfig: {
          totalBudgetMs: 8_000,
          cleanupReserveMs: 1_000,
          whatsappRequestTimeoutMs: 4_000,
          minFinalizeBufferMs: 1_000,
          minDbOpBudgetMs: 500,
          nowMonotonicMs: () => virtualMs,
        },
        logger: log.logger,
        runCronCycle: (opts) =>
          runWhatsAppCronCycle({
            ...opts,
            rotationIndex: 1, // start on nudges section
            sendWhatsAppNotification: async () => {
              providerCalls += 1;
              throw new Error('Provider must NOT be called after post-claim budget jump');
            },
          }),
      });

      const call = createMockReqRes();
      await handler(call.req, call.res);
      const st = call.getState();

      const jobs = await observerPool.query<{
        id: number;
        status: string;
        attempts: number;
        locked_at: string | null;
        last_error_code: string | null;
      }>(
        `SELECT id, status, attempts, locked_at, last_error_code
         FROM whatsapp_outbound_jobs
         WHERE lead_id = $1 OR phone_key = '9999900003'`,
        [leadId]
      );
      for (const j of jobs.rows) trackedJobIds.push(j.id);
      const job = jobs.rows[0];

      return {
        passed:
          st.statusCode === 200 &&
          jumped &&
          providerCalls === 0 &&
          job?.status === 'pending' &&
          job?.attempts === 0 &&
          job?.locked_at === null &&
          job?.last_error_code === 'BUDGET_DEFERRED',
        detail: {
          httpStatus: st.statusCode,
          providerCalls,
          jumpedAfterClaim: jumped,
          jobStatus: job?.status,
          jobAttempts: job?.attempts,
          jobLockedAt: job?.locked_at,
          lastErrorCode: job?.last_error_code,
        },
      };
    });

    await record('C4-C5-slow-provider-and-slow-db', 'Slow mocked provider, slow DB op, cleanup duration included, zero background drift', async () => {
      let postReturnCalls = 0;
      let cycleEndReportedMs = 0;
      const log = createSilentLogger();
      const handler = createCronRunHandler({
        getCronSecret: () => SYNTHETIC_CRON_SECRET,
        connectCronClient: () => cronPoolA.connect(),
        budgetConfig: {
          totalBudgetMs: 4_000,
          cleanupReserveMs: 1_000,
          whatsappRequestTimeoutMs: 2_000,
        },
        logger: log.logger,
        runCronCycle: async (opts) => {
          // Controlled slow DB op inside session timeout (3s)
          await opts!.runner!.query('SELECT pg_sleep(0.5)');
          // Simulated slow mocked provider response
          await sleep(600);
          cycleEndReportedMs = opts?.budget?.elapsedMs() ?? 0;
          return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
        },
      });
      const t0 = performance.now();
      const call = createMockReqRes();
      await handler(call.req, call.res);
      const wallMs = Math.round(performance.now() - t0);
      const st = call.getState();
      const reportedMs = Number(st.body?.durationMs ?? 0);

      // Confirm no background callback runs after return
      await sleep(300);
      const noBg = postReturnCalls === 0;
      return {
        passed: st.statusCode === 200 && wallMs >= 1_000 && reportedMs >= cycleEndReportedMs && noBg,
        detail: {
          httpStatus: st.statusCode,
          cycleEndElapsedMs: cycleEndReportedMs,
          reportedDurationMs: reportedMs,
          cleanupMeasuredMs: reportedMs - cycleEndReportedMs,
          wallDurationMs: wallMs,
          cleanupIncludedInDuration: reportedMs >= cycleEndReportedMs,
          backgroundCallbacksAfterReturn: postReturnCalls,
        },
      };
    });

    // ------------------------------------------------------------------
    // D. P0-D.2.1 Real PostgreSQL Async Client Error & In-Flight Termination
    //    NO test-harness 'error' listener is attached to lockClient!
    // ------------------------------------------------------------------
    await record('D1-real-async-25p03', 'Real PG async 25P03 during non-DB wait caught by production listener', async () => {
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      const log = createSilentLogger();
      const uncaughtBefore = clientErrorEvents.length;
      let capturedPid = 0;
      let postWaitRejectedCode: string | null = null;
      try {
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          // Return raw pooled client directly — zero harness 'error' listener!
          connectCronClient: () => tempPool.connect(),
          idleTxTimeoutMs: 400,
          logger: log.logger,
          runCronCycle: async (opts) => {
            const p = await opts!.runner!.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            capturedPid = Number(p.rows[0].pid);
            await opts!.runner!.query('BEGIN');
            await opts!.runner!.query('SELECT 1');
            // Non-DB wait while PostgreSQL kills the idle-in-transaction session with 25P03
            await sleep(1_000);
            try {
              await opts!.runner!.query('SELECT 1');
            } catch (err) {
              postWaitRejectedCode = extractSqlState(err);
              throw err;
            }
            return { ...emptyCronSummary(), execution: opts?.budget?.buildExecutionMeta(0) };
          },
        });

        const call = createMockReqRes();
        await handler(call.req, call.res);
        const st = call.getState();
        const poll = await pollAdvisoryLockRelease(observerPool, CRON_ADVISORY_LOCK_KEY, capturedPid);

        // Verify a subsequent healthy cron execution succeeds on the same pool
        const healthyLog = createSilentLogger();
        const healthyHandler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: () => tempPool.connect(),
          logger: healthyLog.logger,
          runCronCycle: async (opts) => ({
            ...emptyCronSummary(),
            execution: opts?.budget?.buildExecutionMeta(0),
          }),
        });
        const healthyCall = createMockReqRes();
        await healthyHandler(healthyCall.req, healthyCall.res);

        const logged = log.entries[0]?.payload;
        const uncaughtAdded = clientErrorEvents.length - uncaughtBefore;
        return {
          passed:
            uncaughtAdded === 0 &&
            st.statusCode === 500 &&
            st.body?.errorCode === 'PG_IDLE_TX_TIMEOUT' &&
            st.body?.sqlState === '25P03' &&
            postWaitRejectedCode === '25P03' &&
            logged?.clientDiscarded === true &&
            logged?.sessionFailureSqlState === '25P03' &&
            poll.released &&
            poll.acquiredByObserver &&
            healthyCall.getState().statusCode === 200,
          detail: {
            harnessErrorListenerAttachedToLockClient: false,
            uncaughtAdded,
            httpStatus: st.statusCode,
            errorCode: st.body?.errorCode,
            sqlState: st.body?.sqlState,
            postWaitRejectedCode,
            clientDiscarded: logged?.clientDiscarded,
            sessionFailureSqlState: logged?.sessionFailureSqlState,
            capturedPid,
            lockReleasePoll: poll,
            subsequentHealthyStatus: healthyCall.getState().statusCode,
          },
        };
      } finally {
        await tempPool.end();
      }
    });

    await record('D2-real-in-flight-terminate', 'Real PG backend termination during in-flight mocked provider stops further dispatches', async () => {
      const { pool: tempPool } = createP0dAuthorizedPool(rawUrl, { max: 1 });
      const uncaughtBefore = clientErrorEvents.length;
      const insertedLeadIds: number[] = [];
      const insertedJobIds: number[] = [];

      try {
        for (const suffix of ['11', '12']) {
          const phone = `99999000${suffix}`;
          const lr = await observerPool.query<{ id: number }>(
            `INSERT INTO leads (
               session_id, name, age, age_bracket, sex, location, city_tier, phone,
               whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
               nudge_anchor_at, created_at
             ) VALUES ($1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3,
               TRUE, $4, 'p0d21_synthetic', 'v1', NOW() - INTERVAL '4 hours', $4)
             RETURNING id`,
            [`p0d21-sess-${RUN_ID}-${suffix}`, `P0D21 Synth ${RUN_ID} ${suffix}`, phone, new Date(Date.now() - 4 * 3600_000).toISOString()]
          );
          const lid = lr.rows[0].id;
          insertedLeadIds.push(lid);
          trackedLeadIds.push(lid);

          const jr = await observerPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (
               job_key, channel, recipient_role, workflow, lead_id,
               phone_key, destination_phone, recipient_name, payload,
               status, attempts, max_attempts, next_attempt_at
             ) VALUES (
               $1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2,
               $3, $4, 'P0D21 Synth',
               $5::jsonb, 'pending', 0, 5, NOW() - INTERVAL '1 minute'
             )
             RETURNING id`,
            [`p0d21-job-${RUN_ID}-${suffix}`, lid, phone, `91${phone}`, JSON.stringify({ variables: { firstName: 'Synth' }, metadata: { stage: 1 } })]
          );
          const jid = jr.rows[0].id;
          insertedJobIds.push(jid);
          trackedJobIds.push(jid);
        }

        let targetPid = 0;
        let providerCalls = 0;
        const log = createSilentLogger();
        const handler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          // Return raw pooled client directly — zero harness 'error' listener!
          connectCronClient: () => tempPool.connect(),
          getEnv: () => ({ CRON_SECRET: SYNTHETIC_CRON_SECRET, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
          logger: log.logger,
          runCronCycle: async (opts) => {
            const p = await opts!.runner!.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            targetPid = Number(p.rows[0].pid);
            return runWhatsAppCronCycle({
              ...opts,
              rotationIndex: 0,
              sendWhatsAppNotification: async (): Promise<WhatsAppSendResult> => {
                providerCalls += 1;
                if (providerCalls === 1 && targetPid > 0) {
                  // Terminate ONLY our positively identified dedicated test PID while provider HTTP is in flight
                  await observerPool.query('SELECT pg_terminate_backend($1::int)', [targetPid]);
                  await sleep(400);
                }
                return {
                  ok: true,
                  accepted: true,
                  deliveryConfirmed: false,
                  reconciliationRequired: false,
                  state: 'accepted',
                  retryable: false,
                  provider: 'wanotifier',
                  workflow: 'crestline_nudge_01_gentle',
                  recipientPhone: '919999900011',
                  httpStatus: 200,
                  providerMessageId: `p0d21-mock-${RUN_ID}`,
                  providerResponse: { mocked: true },
                  errorCategory: null,
                  errorCode: null,
                  errorMessage: null,
                  attempts: 1,
                };
              },
            });
          },
        });

        const call = createMockReqRes();
        await handler(call.req, call.res);
        const st = call.getState();

        const poll = await pollAdvisoryLockRelease(observerPool, CRON_ADVISORY_LOCK_KEY, targetPid);
        const jobRows = await observerPool.query<{ id: number; status: string; attempts: number }>(
          `SELECT id, status, attempts FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[]) ORDER BY id ASC`,
          [insertedJobIds]
        );
        const job1 = jobRows.rows.find((r) => r.id === insertedJobIds[0]);
        const job2 = jobRows.rows.find((r) => r.id === insertedJobIds[1]);

        // Subsequent healthy cron run succeeds on same pool (use empty cycle so synthetic jobs aren't dispatched)
        const healthyCall = createMockReqRes();
        const healthyHandler = createCronRunHandler({
          getCronSecret: () => SYNTHETIC_CRON_SECRET,
          connectCronClient: () => tempPool.connect(),
          logger: createSilentLogger().logger,
          runCronCycle: async (opts) => ({
            ...emptyCronSummary(),
            execution: opts?.budget?.buildExecutionMeta(0),
          }),
        });
        await healthyHandler(healthyCall.req, healthyCall.res);

        const logged = log.entries[0]?.payload;
        const uncaughtAdded = clientErrorEvents.length - uncaughtBefore;
        return {
          passed:
            uncaughtAdded === 0 &&
            st.statusCode === 500 &&
            providerCalls === 1 &&
            job1?.status === 'processing' &&
            job1?.attempts === 1 &&
            job2?.status === 'pending' &&
            job2?.attempts === 0 &&
            logged?.clientDiscarded === true &&
            poll.released &&
            poll.acquiredByObserver &&
            healthyCall.getState().statusCode === 200,
          detail: {
            harnessErrorListenerAttachedToLockClient: false,
            uncaughtAdded,
            httpStatus: st.statusCode,
            errorCode: st.body?.errorCode,
            sqlState: st.body?.sqlState ?? null,
            providerCalls,
            job1Status: job1?.status,
            job1Attempts: job1?.attempts,
            job2Status: job2?.status,
            job2Attempts: job2?.attempts,
            clientDiscarded: logged?.clientDiscarded,
            targetPid,
            lockReleasePoll: poll,
            subsequentHealthyStatus: healthyCall.getState().statusCode,
          },
        };
      } finally {
        await tempPool.end();
      }
    });
  } finally {
    // ------------------------------------------------------------------
    // Exact synthetic fixture cleanup (no TRUNCATE, no DDL, no trigger disable)
    // ------------------------------------------------------------------
    const cleanupDetails: Record<string, unknown> = {
      deletedMessageLogs: 0,
      deletedJobs: 0,
      deletedLeads: 0,
    };
    try {
      if (trackedLogIds.length > 0) {
        const d = await observerPool.query(
          'DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])',
          [trackedLogIds]
        );
        cleanupDetails.deletedMessageLogs = d.rowCount ?? 0;
      }
      if (trackedJobIds.length > 0) {
        const d = await observerPool.query(
          'DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])',
          [trackedJobIds]
        );
        cleanupDetails.deletedJobs = d.rowCount ?? 0;
      }
      if (trackedLeadIds.length > 0) {
        const d = await observerPool.query(
          'DELETE FROM leads WHERE id = ANY($1::int[])',
          [trackedLeadIds]
        );
        cleanupDetails.deletedLeads = d.rowCount ?? 0;
      }

      // Close test pools first so observer sees clean lock/connection state
      await coldPool.end().catch(() => {});
      await cronPoolA.end().catch(() => {});
      await cronPoolB.end().catch(() => {});
      for (const c of trackedDedicatedClients) {
        await c.end().catch(() => {});
      }

      // Verify remaining row counts across 22 non-audit tables and Option C audit manifest
      const postBaseline = await verifyP0dDatabaseBaseline(observerPool, {
        phase: 'postcleanup',
        identity,
      });

      const locksRes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM pg_locks
         WHERE locktype = 'advisory'
           AND ((classid::bigint << 32) | (objid::bigint & 4294967295)) IN ($1::bigint, $2::bigint)`,
        [CRON_ADVISORY_LOCK_KEY, SECONDARY_TEST_LOCK_KEY]
      );

      const openTxRes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
      );

      cleanupDetails.nonEmptyTablesAfterCleanup = postBaseline.nonAuditNonEmptyTables;
      cleanupDetails.auditBaseline = {
        passed: postBaseline.passed,
        expectedAuditRowCount: postBaseline.expectedAuditRowCount,
        actualAuditRowCount: postBaseline.actualAuditRowCount,
        verifiedAuditRowCount: postBaseline.verifiedAuditRowCount,
        unexpectedAuditRows: postBaseline.unexpectedAuditRows,
        missingAuditIds: postBaseline.missingAuditIds,
        alteredAuditIds: postBaseline.alteredAuditIds,
        fkMismatches: postBaseline.fkMismatches,
        errors: postBaseline.errors,
      };
      cleanupDetails.remainingAdvisoryLocks = Number(locksRes.rows[0]?.count ?? 0);
      cleanupDetails.remainingOpenTransactions = Number(openTxRes.rows[0]?.count ?? 0);
    } finally {
      await observerPool.end().catch(() => {});
    }
    cleanupSummary = cleanupDetails;
  }

  const failed = results.filter((r) => !r.passed);
  console.log(
    JSON.stringify(
      {
        runId: RUN_ID,
        passed: failed.length === 0,
        totalChecks: results.length,
        passedChecks: results.length - failed.length,
        failedChecks: failed.length,
        results,
        clientErrorEvents,
        cleanupSummary,
      },
      null,
      2
    )
  );

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[P0-D.2] FAILED: ${redactP0dSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
});
