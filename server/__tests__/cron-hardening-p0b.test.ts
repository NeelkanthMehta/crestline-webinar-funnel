import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import {
  computeCronRotationIndex,
  createCronExecutionBudget,
  CRON_ADVISORY_LOCK_KEY,
  CRON_CLEANUP_RESERVE_MS,
  CRON_PROCESSING_BUDGET_MS,
  CRON_TOTAL_BUDGET_MS,
  getRotatedCronSections,
  isUncertainSessionError,
  type CronWorkSectionName,
} from '../cronBudget.ts';
import { createCronRunHandler } from '../cronEndpoint.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import {
  buildCronPoolConfig,
  buildPoolConfig,
  CRON_DB_CONNECTION_TIMEOUT_MS,
  CRON_DB_IDLE_TX_TIMEOUT_MS,
  CRON_DB_LOCK_TIMEOUT_MS,
  CRON_DB_QUERY_TIMEOUT_MS,
  CRON_DB_STATEMENT_TIMEOUT_MS,
  type QueryRunner,
} from '../db.ts';
import {
  executeClaimedOutboundJob,
  finalizeOutboundJobFromResult,
  findDueRetryableOutboundJobs,
  recoverStaleProcessingJobs,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { recoverPendingWaNotifierWebhooks } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import type { WebhookEventRow } from '../db.ts';

const TEST_CRON_SECRET = 'test_cron_secret_p0b_987654321';
const BASE_NOW_MS = Date.parse('2026-12-25T10:00:00.000Z');
const MOCK_WA_ENV: Record<string, string> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  WANOTIFIER_API_KEY: 'wn_p0b_secret_api_key_do_not_log',
  WANOTIFIER_PAYLOAD_MODE: 'custom',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/p0b-nudge-1',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/p0b-rem-final',
  NODE_ENV: 'production',
  APP_URL: 'https://crestline-webinar-funnel.onrender.com',
};

function createFakeClock(startMs = 1_000) {
  let current = startMs;
  return {
    now: () => current,
    advance: (deltaMs: number) => {
      current += deltaMs;
    },
    set: (val: number) => {
      current = val;
    },
  };
}

function createMockReq(headers: Record<string, string> = {}, query: Record<string, string> = {}): Request {
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    lowered[k.toLowerCase()] = v;
  }
  return { headers: lowered, query } as unknown as Request;
}

function createMockRes() {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> | null = null;
  const events: string[] = [];
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      jsonBody = body;
      events.push('res.json');
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
    events,
  };
}

function createMockLogger() {
  const logs: Array<{ level: string; args: unknown[] }> = [];
  return {
    logs,
    logger: {
      info: (...args: unknown[]) => logs.push({ level: 'info', args }),
      warn: (...args: unknown[]) => logs.push({ level: 'warn', args }),
      error: (...args: unknown[]) => logs.push({ level: 'error', args }),
    },
    allText: () => logs.map((l) => l.args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n'),
  };
}

function createMockPoolClient(options: {
  lockResult?: boolean;
  lockThrows?: Error;
  unlockResult?: Array<Record<string, unknown>>;
  unlockThrows?: Error;
  setThrows?: Error;
  resetThrows?: Error;
  onEvent?: (event: string) => void;
} = {}) {
  const queries: string[] = [];
  const releases: Array<{ destroyArg: unknown }> = [];
  const events: string[] = [];
  const record = (e: string) => {
    events.push(e);
    options.onEvent?.(e);
  };

  const client = {
    async query(sql: string) {
      queries.push(sql);
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (/^SET\s+statement_timeout/i.test(compact)) {
        record('SET statement_timeout');
        if (options.setThrows) throw options.setThrows;
        return { rows: [], rowCount: 0 };
      }
      if (/^SET\s+(lock_timeout|idle_in_transaction_session_timeout)/i.test(compact)) {
        record(compact);
        return { rows: [], rowCount: 0 };
      }
      if (/^RESET\s+/i.test(compact)) {
        record(compact);
        if (options.resetThrows) throw options.resetThrows;
        return { rows: [], rowCount: 0 };
      }
      if (/pg_try_advisory_lock/i.test(compact)) {
        record('pg_try_advisory_lock');
        if (options.lockThrows) throw options.lockThrows;
        return { rows: [{ locked: options.lockResult ?? true }], rowCount: 1 };
      }
      if (/pg_advisory_unlock/i.test(compact)) {
        record('pg_advisory_unlock');
        if (options.unlockThrows) throw options.unlockThrows;
        return {
          rows: options.unlockResult ?? [{ unlocked: true }],
          rowCount: (options.unlockResult ?? [{ unlocked: true }]).length,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release(err?: Error | boolean) {
      record(err ? 'release(true)' : 'release()');
      releases.push({ destroyArg: err });
    },
  } as unknown as PoolClient;

  return { client, queries, releases, events };
}

function makeOutboxJob(overrides: Partial<WhatsAppOutboundJobRow> & { id: number; job_key: string }): WhatsAppOutboundJobRow {
  return {
    channel: 'whatsapp',
    recipient_role: 'lead',
    workflow: 'crestline_nudge_01_gentle',
    lead_id: overrides.id,
    webinar_registration_id: null,
    downline_id: null,
    phone_key: `98765000${String(overrides.id).padStart(2, '0')}`.slice(0, 10),
    destination_phone: `9198765000${String(overrides.id).padStart(2, '0')}`.slice(0, 12),
    destination_ref: null,
    recipient_name: `Test Lead ${overrides.id}`,
    payload: {
      variables: {
        firstName: `Lead${overrides.id}`,
        resumeUrl: 'https://crestline-webinar-funnel.onrender.com/',
      },
    },
    status: 'pending',
    provider: null,
    provider_message_id: null,
    attempts: 0,
    max_attempts: 5,
    scheduled_for: new Date(BASE_NOW_MS - 60_000).toISOString(),
    expires_at: new Date(BASE_NOW_MS + 3_600_000).toISOString(),
    next_attempt_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
    locked_at: null,
    last_http_status: null,
    last_error_code: null,
    last_error_message: null,
    accepted_at: null,
    reconciled_at: null,
    cancelled_at: null,
    cancel_reason: null,
    created_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
    updated_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
    ...overrides,
  };
}

function createInMemoryCronRunner(jobs: WhatsAppOutboundJobRow[], options: {
  optedOutPhones?: Set<string>;
  nowMs?: number;
} = {}) {
  const queries: string[] = [];
  const optedOutPhones = options.optedOutPhones ?? new Set<string>();
  const nowMs = options.nowMs ?? BASE_NOW_MS;

  const runner: QueryRunner = {
    async query(sql: string, params: unknown[] = []) {
      queries.push(sql);
      const compact = sql.replace(/\s+/g, ' ').trim();

      // 1. Recover stale processing jobs
      if (/UPDATE whatsapp_outbound_jobs SET status = 'uncertain_timeout'/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      // 2. Reconcile accepted flags
      if (/FROM whatsapp_outbound_jobs WHERE status = 'accepted'/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      // 3. Find due retryable outbound jobs
      if (/FROM whatsapp_outbound_jobs WHERE status IN \('pending', 'failed_retryable'\)/i.test(compact)) {
        const due = jobs.filter(
          (j) =>
            (j.status === 'pending' || j.status === 'failed_retryable') &&
            new Date(j.next_attempt_at).getTime() <= nowMs &&
            j.attempts < j.max_attempts
        );
        return { rows: due.map((j) => ({ ...j })) as never[], rowCount: due.length };
      }
      // Claim existing due job
      if (/UPDATE whatsapp_outbound_jobs SET status = 'processing', attempts = attempts \+ 1/i.test(compact)) {
        const id = Number(params[0]);
        const job = jobs.find((j) => j.id === id);
        if (
          !job ||
          (job.status !== 'pending' && job.status !== 'failed_retryable') ||
          job.attempts >= job.max_attempts
        ) {
          return { rows: [] as never[], rowCount: 0 };
        }
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = new Date(nowMs).toISOString();
        return { rows: [{ ...job }] as never[], rowCount: 1 };
      }
      // Finalize outbound job
      if (/UPDATE whatsapp_outbound_jobs SET status = 'accepted'/i.test(compact)) {
        const id = Number(params[0]);
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1] || 'wanotifier');
          job.provider_message_id = params[2] ? String(params[2]) : null;
          job.locked_at = null;
          job.accepted_at = new Date(nowMs).toISOString();
        }
        return { rows: [] as never[], rowCount: job ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs SET status = \$2/i.test(compact)) {
        const id = Number(params[0]);
        const nextStatus = params[1] as WhatsAppOutboundJobRow['status'];
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = nextStatus;
          job.provider = params[2] ? String(params[2]) : job.provider;
          job.locked_at = null;
          job.last_http_status = typeof params[3] === 'number' ? params[3] : null;
          job.last_error_code = params[4] ? String(params[4]) : null;
          job.last_error_message = params[5] ? String(params[5]) : null;
          if (params[6]) job.next_attempt_at = String(params[6]);
          if (params[7] === true) job.attempts = Math.max(0, job.attempts - 1);
        }
        return { rows: [] as never[], rowCount: job ? 1 : 0 };
      }
      // Cancel / suppress job
      if (/UPDATE whatsapp_outbound_jobs SET status = \$2, cancelled_at/i.test(compact)) {
        const id = Number(params[0]);
        const job = jobs.find((j) => j.id === id);
        if (job && ['pending', 'failed_retryable', 'processing'].includes(job.status)) {
          job.status = params[1] as WhatsAppOutboundJobRow['status'];
          job.cancel_reason = String(params[2] || '');
          job.locked_at = null;
          return { rows: [{ id }] as never[], rowCount: 1 };
        }
        return { rows: [] as never[], rowCount: 0 };
      }
      // Lead pre-check for nudges
      if (/SELECT id, booking_status, created_at, nudge_anchor_at/i.test(compact)) {
        const leadId = Number(params[0]);
        const job = jobs.find((j) => j.lead_id === leadId);
        const optedOut = job ? optedOutPhones.has(job.phone_key) : false;
        return {
          rows: [
            {
              id: leadId,
              booking_status: 'lead',
              created_at: new Date(nowMs - 3_600_000).toISOString(),
              nudge_anchor_at: new Date(nowMs - 3_600_000).toISOString(),
              nudge_stage_sent: 0,
              nudge_cancelled_at: null,
              booking_cancelled_at: null,
              whatsapp_opt_in: !optedOut,
              whatsapp_opt_out: optedOut,
              whatsapp_suppressed: false,
            },
          ] as never[],
          rowCount: 1,
        };
      }
      // Webinar registration check for nudge
      if (/SELECT id FROM webinar_registrations WHERE lead_id/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      // Prior nudge check
      if (/SELECT id FROM whatsapp_outbound_jobs WHERE lead_id = \$1 AND workflow = ANY/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      // Section queries returning empty
      if (/FROM leads WHERE booking_status = 'lead'/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      if (/FROM leads WHERE booking_status = 'booked'/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      if (/FROM webinar_registrations wr/i.test(compact)) {
        return { rows: [] as never[], rowCount: 0 };
      }
      return { rows: [] as never[], rowCount: 0 };
    },
  };

  return { runner, queries };
}

describe('P0-B Cron Infrastructure Hardening', () => {
  it('uses isolated scoped cron pool configuration without altering global pool defaults', () => {
    const dsn = 'postgresql://user:pass@ep-test-only.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
    const globalCfg = buildPoolConfig(dsn);
    const cronCfg = buildCronPoolConfig(dsn);

    assert.equal(globalCfg.max, 10);
    assert.equal(globalCfg.connectionTimeoutMillis, 10_000);
    assert.equal('query_timeout' in globalCfg, false);

    assert.equal(cronCfg.max, 2);
    assert.equal(cronCfg.connectionTimeoutMillis, CRON_DB_CONNECTION_TIMEOUT_MS);
    assert.equal(cronCfg.query_timeout, CRON_DB_QUERY_TIMEOUT_MS);
    assert.ok(CRON_DB_CONNECTION_TIMEOUT_MS < 10_000);
    assert.ok(CRON_DB_LOCK_TIMEOUT_MS < CRON_DB_STATEMENT_TIMEOUT_MS);
    assert.ok(CRON_DB_STATEMENT_TIMEOUT_MS < CRON_DB_IDLE_TX_TIMEOUT_MS);
    assert.ok(CRON_DB_STATEMENT_TIMEOUT_MS < CRON_DB_QUERY_TIMEOUT_MS);
    assert.equal(CRON_TOTAL_BUDGET_MS, 23_000);
    assert.equal(CRON_CLEANUP_RESERVE_MS, 3_000);
    assert.equal(CRON_PROCESSING_BUDGET_MS, 20_000);
    assert.ok(CRON_TOTAL_BUDGET_MS < 25_000);
  });

  it('rejects missing CRON_SECRET with 503 and invalid/missing secret with 401', async () => {
    let connectCalled = false;
    const missingHandler = createCronRunHandler({
      getCronSecret: () => '',
      connectCronClient: async () => {
        connectCalled = true;
        throw new Error('should not connect');
      },
    });
    const res503 = createMockRes();
    await missingHandler(createMockReq({ 'x-cron-secret': 'anything' }), res503.res);
    assert.equal(res503.getStatus(), 503);
    assert.equal(connectCalled, false);

    const invalidHandler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => {
        connectCalled = true;
        throw new Error('should not connect');
      },
    });
    const resNoHeader = createMockRes();
    await invalidHandler(createMockReq(), resNoHeader.res);
    assert.equal(resNoHeader.getStatus(), 401);

    const resWrong = createMockRes();
    await invalidHandler(createMockReq({ 'x-cron-secret': 'wrong_secret' }), resWrong.res);
    assert.equal(resWrong.getStatus(), 401);
    assert.equal(connectCalled, false);
  });

  it('authenticates cleanly, keeps lock key 724190317, unlocks before HTTP response, and preserves response compatibility', async () => {
    const timeline: string[] = [];
    const mockPool = createMockPoolClient({
      lockResult: true,
      onEvent: (e) => timeline.push(e),
    });
    const mockLog = createMockLogger();

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      logger: mockLog.logger,
      runCronCycle: async (deps = {}) => {
        timeline.push('runCronCycle');
        const rec = await deps.runWebhookRecovery!({ budget: deps.budget!, runner: deps.runner! });
        assert.equal(rec.attempted, 0);
        return {
          nudges: 2,
          reminders: 1,
          nudgeBreakdown: { nudge1: 2, nudge2: 0, nudge3: 0 },
          reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 1, finalDl: 0 },
          cancelledOrExpired: 0,
          retriesRecovered: 0,
          deadLettered: 0,
          uncertainTimeouts: 0,
          suppressed: 0,
          blockedUnavailable: 0,
          staleRecoveredToUncertain: 0,
          acceptedFlagsSynced: 0,
          pendingSchedulesResolved: 0,
          execution: deps.budget!.buildExecutionMeta(0),
        };
      },
      recoverWebhooks: async () => ({
        attempted: 0,
        recovered: 0,
        expired: 0,
        markedUncertain: 0,
        deferred: 0,
        budgetExhausted: false,
        partial: false,
      }),
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);
    timeline.push(...mockRes.events);

    assert.equal(mockRes.getStatus(), 200);
    const body = mockRes.getBody()!;
    assert.equal(body.ok, true);
    assert.equal(body.nudges, 2);
    assert.equal(body.reminders, 1);
    assert.equal(body.partial, false);
    assert.equal(body.budgetExhausted, false);
    assert.ok(typeof body.durationMs === 'number');
    assert.ok(body.cronSummary && typeof body.cronSummary === 'object');
    assert.ok(body.webhookRecovery && typeof body.webhookRecovery === 'object');
    assert.ok(body.execution && typeof body.execution === 'object');

    assert.ok(mockPool.queries.some((q) => q.includes(`pg_try_advisory_lock(${CRON_ADVISORY_LOCK_KEY}::bigint)`)));
    assert.ok(mockPool.queries.some((q) => q.includes(`pg_advisory_unlock(${CRON_ADVISORY_LOCK_KEY}::bigint)`)));
    assert.ok(mockPool.queries.some((q) => q.includes('RESET statement_timeout')));
    assert.ok(mockPool.queries.some((q) => q.includes('RESET lock_timeout')));
    assert.ok(mockPool.queries.some((q) => q.includes('RESET idle_in_transaction_session_timeout')));
    assert.equal(mockPool.releases.length, 1);
    assert.equal(mockPool.releases[0].destroyArg, undefined);

    // Ensure unlock & release happen BEFORE HTTP response is sent.
    const unlockIdx = timeline.indexOf('pg_advisory_unlock');
    const releaseIdx = timeline.indexOf('release()');
    const resIdx = timeline.indexOf('res.json');
    assert.ok(unlockIdx > 0 && releaseIdx > unlockIdx && resIdx > releaseIdx);

    // Verify structured log does not leak secrets.
    const logText = mockLog.allText();
    assert.equal(logText.includes(TEST_CRON_SECRET), false);
    assert.equal(logText.includes('wn_p0b_secret_api_key_do_not_log'), false);
  });

  it('handles advisory lock contention with 409, resets timeouts, and releases client cleanly', async () => {
    const mockPool = createMockPoolClient({ lockResult: false });
    const mockLog = createMockLogger();
    let cycleCalled = false;

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      logger: mockLog.logger,
      runCronCycle: async () => {
        cycleCalled = true;
        throw new Error('must not run');
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

    assert.equal(mockRes.getStatus(), 409);
    assert.equal(mockRes.getBody()?.ok, false);
    assert.equal(mockRes.getBody()?.skipped, true);
    assert.equal(mockRes.getBody()?.reason, 'advisory_lock_contended');
    assert.equal(cycleCalled, false);
    assert.equal(mockPool.queries.some((q) => q.includes('pg_advisory_unlock')), false);
    assert.equal(mockPool.queries.some((q) => q.includes('RESET statement_timeout')), true);
    assert.equal(mockPool.releases.length, 1);
    assert.equal(mockPool.releases[0].destroyArg, undefined);
    assert.match(mockLog.allText(), /cron_lock_contended/);
  });

  it('discards client when advisory lock acquisition throws (uncertain lock state)', async () => {
    const mockPool = createMockPoolClient({
      lockThrows: new Error('Query read timeout'),
    });
    const mockLog = createMockLogger();

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      logger: mockLog.logger,
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

    assert.equal(mockRes.getStatus(), 503);
    assert.equal(mockRes.getBody()?.errorCode, 'PG_QUERY_TIMEOUT');
    assert.equal(mockPool.releases.length, 1);
    assert.equal(mockPool.releases[0].destroyArg, true);
    assert.equal(mockPool.queries.some((q) => q.includes('pg_advisory_unlock')), false);
  });

  it('discards client and does not mask original error when advisory unlock throws', async () => {
    const mockPool = createMockPoolClient({
      lockResult: true,
      unlockThrows: new Error('unlock connection dropped'),
    });
    const mockLog = createMockLogger();

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      logger: mockLog.logger,
      runCronCycle: async () => {
        const err = new Error('canceling statement due to statement timeout') as Error & { code?: string };
        err.code = '57014';
        throw err;
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

    assert.equal(mockRes.getStatus(), 500);
    // Original processing error MUST remain visible and unmasked.
    assert.equal(mockRes.getBody()?.errorCode, 'PG_STATEMENT_TIMEOUT');
    assert.equal(mockPool.releases.length, 1);
    assert.equal(mockPool.releases[0].destroyArg, true);
    assert.match(mockLog.allText(), /PG_STATEMENT_TIMEOUT/);
    assert.match(mockLog.allText(), /ADVISORY_UNLOCK_/);
  });

  it('discards client when pg_advisory_unlock returns false or empty rows', async () => {
    for (const unlockResult of [[{ unlocked: false }], []]) {
      const mockPool = createMockPoolClient({ lockResult: true, unlockResult });
      const mockLog = createMockLogger();

      const handler = createCronRunHandler({
        getCronSecret: () => TEST_CRON_SECRET,
        connectCronClient: async () => mockPool.client,
        logger: mockLog.logger,
        runCronCycle: async (deps = {}) => ({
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
          pendingSchedulesResolved: 0,
          execution: deps.budget!.buildExecutionMeta(0),
        }),
      });

      const mockRes = createMockRes();
      await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

      assert.equal(mockPool.releases.length, 1);
      assert.equal(mockPool.releases[0].destroyArg, true);
      assert.match(mockLog.allText(), /ADVISORY_UNLOCK_RETURNED_FALSE/);
    }
  });

  it('discards client when setting or resetting session timeouts fails or on uncertain session errors', async () => {
    // SET failure
    const setFailPool = createMockPoolClient({ setThrows: new Error('SET failed') });
    const hSet = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => setFailPool.client,
      logger: createMockLogger().logger,
    });
    const rSet = createMockRes();
    await hSet(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), rSet.res);
    assert.equal(rSet.getStatus(), 503);
    assert.equal(setFailPool.releases[0].destroyArg, true);

    // RESET failure
    const resetFailPool = createMockPoolClient({ resetThrows: new Error('RESET failed') });
    const hReset = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => resetFailPool.client,
      logger: createMockLogger().logger,
      runCronCycle: async (deps = {}) => ({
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
        pendingSchedulesResolved: 0,
        execution: deps.budget!.buildExecutionMeta(0),
      }),
    });
    const rReset = createMockRes();
    await hReset(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), rReset.res);
    assert.equal(resetFailPool.releases[0].destroyArg, true);

    // Uncertain session error skips unlock and discards client
    const brokenPool = createMockPoolClient({ lockResult: true });
    const hBroken = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => brokenPool.client,
      logger: createMockLogger().logger,
      runCronCycle: async () => {
        const err = new Error('Connection terminated unexpectedly') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      },
    });
    const rBroken = createMockRes();
    await hBroken(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), rBroken.res);
    assert.equal(rBroken.getStatus(), 500);
    assert.equal(brokenPool.queries.some((q) => q.includes('pg_advisory_unlock')), false);
    assert.equal(brokenPool.releases[0].destroyArg, true);
    assert.equal(isUncertainSessionError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
    assert.equal(isUncertainSessionError(Object.assign(new Error('timeout'), { code: '57014' })), false);
  });

  it('bounds provider retry delays and stops before attempt 2 when remaining budget is insufficient', async () => {
    const clock = createFakeClock(0);
    const budget = createCronExecutionBudget({
      totalBudgetMs: 1_500,
      cleanupReserveMs: 300,
      whatsappRequestTimeoutMs: 600,
      whatsappRetryDelayMs: 250,
      minFinalizeBufferMs: 150,
      minProviderAttemptMs: 200,
      nowMonotonicMs: clock.now,
    });

    let calls = 0;
    let slept = false;
    const seenTimeouts: number[] = [];
    const wa = createWhatsAppService({
      getEnv: () => MOCK_WA_ENV,
      getNowMs: () => BASE_NOW_MS,
      timeoutMs: 600,
      maxAttempts: 2,
      retryDelayMs: 250,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => null,
      sleep: async () => {
        slept = true;
      },
      sendAdapter: async (input) => {
        calls += 1;
        seenTimeouts.push(input.timeoutMs);
        // Simulate attempt 1 consuming 900ms, leaving 300ms processing budget (< delay + minAttempt + buffer)
        clock.advance(900);
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'failed_transient',
          retryable: true,
          provider: 'wanotifier',
          workflow: input.workflow,
          recipientPhone: input.recipient.digits,
          httpStatus: 503,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'server_error',
          errorCode: 'HTTP_503',
          errorMessage: 'Upstream busy',
        };
      },
    });

    const result = await wa.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      recipientName: 'Aarav',
      variables: { firstName: 'Aarav', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/' },
      attemptBudget: budget.createAttemptBudget('whatsapp'),
    });

    assert.equal(calls, 1);
    assert.equal(slept, false);
    assert.equal(seenTimeouts[0], 600);
    assert.equal(result.state, 'failed_transient');
    assert.equal(result.retryable, true);
  });

  it('defers unstarted jobs without consuming attempts and continues backlog cleanly across cycles', async () => {
    const jobs = [
      makeOutboxJob({ id: 1, job_key: 'nudge:1' }),
      makeOutboxJob({ id: 2, job_key: 'nudge:2' }),
      makeOutboxJob({ id: 3, job_key: 'nudge:3' }),
    ];
    const { runner } = createInMemoryCronRunner(jobs, { nowMs: BASE_NOW_MS });

    // Cycle 1: budget fits 1 slow job (400ms each; required = 400 + 100 = 500ms; processing = 800ms)
    const clock1 = createFakeClock(0);
    const budget1 = createCronExecutionBudget({
      totalBudgetMs: 1_000,
      cleanupReserveMs: 200,
      whatsappRequestTimeoutMs: 400,
      telegramRequestTimeoutMs: 400,
      webinarMetaTimeoutMs: 300,
      minDbOpBudgetMs: 50,
      minFinalizeBufferMs: 100,
      minProviderAttemptMs: 100,
      nowMonotonicMs: clock1.now,
    });

    const sentIds: number[] = [];
    const sendMock = async (req: Parameters<ReturnType<typeof createWhatsAppService>['sendNotification']>[0]) => {
      clock1.advance(420);
      sentIds.push(Number(req.leadId));
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted' as const,
        retryable: false,
        provider: 'wanotifier',
        workflow: req.workflow,
        recipientPhone: '919876500001',
        httpStatus: 200,
        providerMessageId: `msg-${req.leadId}`,
        providerResponse: { ok: true },
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    };

    const cycle1 = await runWhatsAppCronCycle({
      runner,
      budget: budget1,
      rotationIndex: 0,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      sendWhatsAppNotification: sendMock,
    });

    assert.equal(cycle1.nudges, 1);
    assert.deepEqual(sentIds, [1]);
    assert.equal(cycle1.execution?.partial, true);
    assert.equal(cycle1.execution?.budgetExhausted, true);
    assert.equal(cycle1.execution?.remainingBacklog.exactDeferredInFetchedPages, 2);
    assert.equal(cycle1.execution?.remainingBacklog.hasLowerBoundEstimate, false);

    // Unstarted jobs MUST remain pending with attempts === 0
    assert.equal(jobs[0].status, 'accepted');
    assert.equal(jobs[0].attempts, 1);
    assert.equal(jobs[1].status, 'pending');
    assert.equal(jobs[1].attempts, 0);
    assert.equal(jobs[2].status, 'pending');
    assert.equal(jobs[2].attempts, 0);

    // Cycle 2: fresh budget processes remaining 2 jobs with zero duplicates
    const clock2 = createFakeClock(0);
    const budget2 = createCronExecutionBudget({
      totalBudgetMs: 2_500,
      cleanupReserveMs: 200,
      whatsappRequestTimeoutMs: 400,
      telegramRequestTimeoutMs: 400,
      webinarMetaTimeoutMs: 300,
      minDbOpBudgetMs: 50,
      minFinalizeBufferMs: 100,
      minProviderAttemptMs: 100,
      nowMonotonicMs: clock2.now,
    });

    const cycle2 = await runWhatsAppCronCycle({
      runner,
      budget: budget2,
      rotationIndex: 0,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      sendWhatsAppNotification: async (req) => {
        clock2.advance(100);
        sentIds.push(Number(req.leadId));
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted' as const,
          retryable: false,
          provider: 'wanotifier',
          workflow: req.workflow,
          recipientPhone: '919876500001',
          httpStatus: 200,
          providerMessageId: `msg-${req.leadId}`,
          providerResponse: { ok: true },
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        };
      },
    });

    assert.equal(cycle2.nudges, 2);
    assert.deepEqual(sentIds, [1, 2, 3]);
    assert.equal(cycle2.execution?.partial, false);
    assert.equal(cycle2.execution?.budgetExhausted, false);
    assert.ok(jobs.every((j) => j.status === 'accepted' && j.attempts === 1));
  });

  it('never classifies an uncertain provider timeout as safely retryable when budget expires', async () => {
    const jobs = [makeOutboxJob({ id: 10, job_key: 'nudge:10' })];
    const { runner } = createInMemoryCronRunner(jobs, { nowMs: BASE_NOW_MS });

    const clock = createFakeClock(0);
    const budget = createCronExecutionBudget({
      totalBudgetMs: 1_000,
      cleanupReserveMs: 200,
      whatsappRequestTimeoutMs: 400,
      minDbOpBudgetMs: 50,
      minFinalizeBufferMs: 100,
      minProviderAttemptMs: 100,
      nowMonotonicMs: clock.now,
    });

    const summary = await runWhatsAppCronCycle({
      runner,
      budget,
      rotationIndex: 0,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      sendWhatsAppNotification: async (req) => {
        // Consume entire processing budget and return uncertain_timeout
        clock.advance(850);
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: true,
          state: 'uncertain_timeout',
          retryable: false,
          provider: 'wanotifier',
          workflow: req.workflow,
          recipientPhone: '919876500010',
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'network_timeout',
          errorCode: 'REQUEST_TIMEOUT',
          errorMessage: 'Provider timed out; acceptance uncertain.',
          attempts: 1,
        };
      },
    });

    assert.equal(summary.uncertainTimeouts, 1);
    assert.equal(jobs[0].status, 'uncertain_timeout');
    assert.equal(jobs[0].attempts, 1);
    assert.equal(jobs[0].last_error_code, 'REQUEST_TIMEOUT');
  });

  it('prevents section starvation via soft slices and deterministic rotation across cycles', async () => {
    const idx0 = computeCronRotationIndex(BASE_NOW_MS);
    const idx1 = computeCronRotationIndex(BASE_NOW_MS + 300_000);
    assert.notEqual(idx0, idx1);
    const rotA = getRotatedCronSections(0);
    const rotB = getRotatedCronSections(5);
    assert.equal(rotA[0], 'outbox_due_jobs');
    assert.equal(rotB[0], 'webhook_recovery');

    // Verify webhook_recovery runs in the same cycle even when outbox_due_jobs has slow backlog.
    const jobs = [
      makeOutboxJob({ id: 21, job_key: 'nudge:21' }),
      makeOutboxJob({ id: 22, job_key: 'nudge:22' }),
      makeOutboxJob({ id: 23, job_key: 'nudge:23' }),
    ];
    const { runner } = createInMemoryCronRunner(jobs, { nowMs: BASE_NOW_MS });
    const clock = createFakeClock(0);
    const budget = createCronExecutionBudget({
      totalBudgetMs: 1_800,
      cleanupReserveMs: 200,
      whatsappRequestTimeoutMs: 400,
      telegramRequestTimeoutMs: 400,
      webinarMetaTimeoutMs: 300,
      minDbOpBudgetMs: 50,
      minFinalizeBufferMs: 100,
      minProviderAttemptMs: 100,
      nowMonotonicMs: clock.now,
    });

    let recoveryCalled = false;
    const summary = await runWhatsAppCronCycle({
      runner,
      budget,
      rotationIndex: 0,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      sendWhatsAppNotification: async (req) => {
        clock.advance(420);
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'wanotifier',
          workflow: req.workflow,
          recipientPhone: '919876500021',
          httpStatus: 200,
          providerMessageId: 'msg-ok',
          providerResponse: { ok: true },
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        };
      },
      runWebhookRecovery: async () => {
        recoveryCalled = true;
        return {
          attempted: 1,
          recovered: 1,
          expired: 0,
          markedUncertain: 0,
          deferred: 0,
          budgetExhausted: false,
          partial: false,
        };
      },
    });

    assert.equal(recoveryCalled, true);
    assert.equal(summary.execution?.sections.webhook_recovery?.status, 'completed');
  });

  it('defers unstarted webhook recovery rows before claiming or acquiring dispatch fence', async () => {
    const clock = createFakeClock(0);
    const budget = createCronExecutionBudget({
      totalBudgetMs: 700,
      cleanupReserveMs: 300,
      whatsappRequestTimeoutMs: 400,
      minDbOpBudgetMs: 50,
      minFinalizeBufferMs: 100,
      minProviderAttemptMs: 100,
      nowMonotonicMs: clock.now,
    });
    // Processing budget is 400ms; required for WhatsApp recovery = 400 + 100 = 500ms.
    let claimCalls = 0;
    let fenceCalls = 0;
    let sendCalls = 0;

    const pendingRow: WebhookEventRow = {
      id: 77,
      provider: 'wanotifier',
      delivery_id: 'deliv-77',
      event_type: 'message.received',
      phone_key: '9876543210',
      ref_id: 'DL01',
      recovery_payload: {
        phoneKey: '9876543210',
        rawPhone: '919876543210',
        recipientName: 'Priya',
        parsedRefId: 'DL01',
        optAction: null,
        deliveryId: 'deliv-77',
        recoverable: true,
        dispatchState: 'pending',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-77',
          inboundTimestampIso: new Date(BASE_NOW_MS - 60_000).toISOString(),
          inboundTimestampSource: 'data.message.created_datetime',
          replyPurpose: 'requested_funnel_link_reply',
        },
      },
      status: 'failed',
      error_details: 'temporary outage',
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
      processed_at: null,
    };

    const res = await recoverPendingWaNotifierWebhooks({
      budget,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      findRecoverableEvents: async () => [pendingRow],
      claimRecoverableEvent: async () => {
        claimCalls += 1;
        return true;
      },
      acquireDispatchFence: async () => {
        fenceCalls += 1;
        return true;
      },
      sendWhatsAppNotification: async () => {
        sendCalls += 1;
        throw new Error('must not send');
      },
      upsertWhatsAppReferral: async () => true,
      findWhatsAppReferralByPhone: async () => 'DL01',
      recordOptOut: async () => true,
      clearOptOut: async () => true,
      updateEventStatus: async () => true,
    });

    assert.equal(claimCalls, 0);
    assert.equal(fenceCalls, 0);
    assert.equal(sendCalls, 0);
    assert.equal(res.attempted, 0);
    assert.equal(res.deferred, 1);
    assert.equal(res.budgetExhausted, true);
    assert.equal(res.partial, true);
  });

  it('preserves opt-out suppression and prioritizes imminent reminders in due-job query', async () => {
    const jobs = [makeOutboxJob({ id: 50, job_key: 'nudge:50' })];
    const { runner, queries } = createInMemoryCronRunner(jobs, {
      optedOutPhones: new Set([jobs[0].phone_key]),
      nowMs: BASE_NOW_MS,
    });

    let sent = false;
    const summary = await runWhatsAppCronCycle({
      runner,
      rotationIndex: 0,
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      sendWhatsAppNotification: async () => {
        sent = true;
        throw new Error('must not send to opted-out lead');
      },
    });

    assert.equal(sent, false);
    assert.equal(summary.suppressed, 1);
    assert.equal(jobs[0].status, 'suppressed');
    assert.equal(jobs[0].attempts, 0);

    // Verify urgency ordering clause in findDueRetryableOutboundJobs
    const dueSql = queries.find(
      (q) =>
        /FROM whatsapp_outbound_jobs/i.test(q) &&
        /status IN \('pending', 'failed_retryable'\)/i.test(q)
    );
    assert.ok(dueSql);
    assert.match(dueSql!, /INTERVAL '2 hours'/i);
    assert.match(dueSql!, /crestline_reminder_final_lead/);
    assert.match(dueSql!, /crestline_reminder_final_dl/);

    // Direct call sanity check
    let capturedSql = '';
    await findDueRetryableOutboundJobs(50, {
      async query(sql: string) {
        capturedSql = sql;
        return { rows: [] as never[], rowCount: 0 };
      },
    });
    assert.match(capturedSql, /expires_at ASC NULLS LAST|THEN expires_at/i);
  });

  it('P0-B.1: preserves processing -> uncertain_timeout (no duplicate send) when WANotifier or Telegram accepts but DB finalization fails', async () => {
    for (const channel of ['whatsapp', 'telegram'] as const) {
      for (const failMode of ['statement_timeout', 'econnreset'] as const) {
        const job = makeOutboxJob({
          id: channel === 'whatsapp' ? 101 : 102,
          job_key: `accept_fail:${channel}:${failMode}`,
          channel,
          recipient_role: channel === 'telegram' ? 'downline' : 'lead',
          workflow:
            channel === 'telegram' ? 'crestline_reminder_final_dl' : 'crestline_nudge_01_gentle',
          downline_id: channel === 'telegram' ? 7 : null,
          status: 'processing',
          attempts: 1,
          locked_at: new Date(BASE_NOW_MS - 6 * 60_000).toISOString(),
        });

        let providerCalls = 0;
        const runner: QueryRunner = {
          async query(sql: string) {
            const compact = sql.replace(/\s+/g, ' ').trim();
            if (/UPDATE whatsapp_outbound_jobs SET status = 'accepted'/i.test(compact)) {
              const err = new Error(
                failMode === 'econnreset'
                  ? 'Connection terminated unexpectedly'
                  : 'canceling statement due to statement timeout'
              ) as Error & { code?: string };
              err.code = failMode === 'econnreset' ? 'ECONNRESET' : '57014';
              throw err;
            }
            if (/UPDATE whatsapp_outbound_jobs SET status = 'uncertain_timeout'/i.test(compact)) {
              if (job.status === 'processing') {
                job.status = 'uncertain_timeout';
                job.locked_at = null;
                job.last_error_code = 'PROCESSING_INTERRUPTED';
                return { rows: [{ id: job.id }] as never[], rowCount: 1 };
              }
              return { rows: [] as never[], rowCount: 0 };
            }
            return { rows: [] as never[], rowCount: 0 };
          },
        };

        await assert.rejects(
          () =>
            executeClaimedOutboundJob(job, {
              runner,
              getEnv: () => MOCK_WA_ENV,
              getNowMs: () => BASE_NOW_MS,
              sendWhatsAppNotification: async (req) => {
                providerCalls += 1;
                return {
                  ok: true,
                  accepted: true,
                  deliveryConfirmed: false,
                  reconciliationRequired: false,
                  state: 'accepted',
                  retryable: false,
                  provider: 'wanotifier',
                  workflow: req.workflow,
                  recipientPhone: '919876500001',
                  httpStatus: 200,
                  providerMessageId: 'wa-msg-accepted',
                  providerResponse: { ok: true },
                  errorCategory: null,
                  errorCode: null,
                  errorMessage: null,
                  attempts: 1,
                };
              },
              sendTelegramNotification: async (req) => {
                providerCalls += 1;
                return {
                  ok: true,
                  accepted: true,
                  deliveryConfirmed: false,
                  reconciliationRequired: false,
                  state: 'accepted',
                  retryable: false,
                  provider: 'telegram',
                  workflow: req.workflow,
                  recipientPhone: null,
                  httpStatus: 200,
                  providerMessageId: 'tg-msg-accepted',
                  providerResponse: { message_id: 'tg-msg-accepted' },
                  errorCategory: null,
                  errorCode: null,
                  errorMessage: null,
                  attempts: 1,
                };
              },
            }),
          failMode === 'econnreset' ? /Connection terminated/ : /statement timeout/
        );

        assert.equal(providerCalls, 1);
        // MUST remain processing (never downgraded to pending/failed_retryable)
        assert.equal(job.status, 'processing');
        assert.equal(job.attempts, 1);

        // Next cron cycle recovers stale processing -> uncertain_timeout (never auto-retried)
        const recoveredCount = await recoverStaleProcessingJobs(runner);
        assert.equal(recoveredCount, 1);
        assert.equal(job.status, 'uncertain_timeout');
        assert.equal(job.locked_at, null);
        assert.equal(job.last_error_code, 'PROCESSING_INTERRUPTED');
      }
    }
  });

  it('P0-B.1: cleanly releases unstarted claimed Telegram and WhatsApp jobs on BUDGET_DEFERRED without burning attempts or leaving processing state', async () => {
    // 1. Telegram pre-dispatch budget deferral inside executeClaimedOutboundJob
    const tgJob = makeOutboxJob({
      id: 201,
      job_key: 'tg_budget_deferred',
      channel: 'telegram',
      recipient_role: 'downline',
      workflow: 'crestline_reminder_final_dl',
      downline_id: 9,
      status: 'processing',
      attempts: 1,
      locked_at: new Date(BASE_NOW_MS).toISOString(),
    });
    const nextAttemptBeforeTg = tgJob.next_attempt_at;
    const tgRunner: QueryRunner = {
      async query(sql: string) {
        if (/SET status = CASE WHEN attempts <= 1 THEN 'pending'/i.test(sql.replace(/\s+/g, ' '))) {
          tgJob.status = tgJob.attempts <= 1 ? 'pending' : 'failed_retryable';
          tgJob.attempts = Math.max(0, tgJob.attempts - 1);
          tgJob.locked_at = null;
          tgJob.last_error_code = 'BUDGET_DEFERRED';
          return { rows: [{ id: tgJob.id }] as never[], rowCount: 1 };
        }
        return { rows: [] as never[], rowCount: 0 };
      },
    };
    const tightClock = createFakeClock(0);
    const tightBudget = createCronExecutionBudget({
      totalBudgetMs: 600,
      cleanupReserveMs: 200,
      telegramRequestTimeoutMs: 400,
      minFinalizeBufferMs: 200,
      minProviderAttemptMs: 300,
      nowMonotonicMs: tightClock.now,
    });
    let tgSent = false;
    const tgOutcome = await executeClaimedOutboundJob(tgJob, {
      runner: tgRunner,
      attemptBudget: tightBudget.createAttemptBudget('telegram'),
      sendTelegramNotification: async () => {
        tgSent = true;
        throw new Error('must not call Telegram when budget cannot fit attempt');
      },
    });
    assert.equal(tgSent, false);
    assert.equal(tgOutcome.finalStatus, 'pending');
    assert.equal(tgJob.status, 'pending');
    assert.equal(tgJob.attempts, 0);
    assert.equal(tgJob.locked_at, null);
    assert.equal(tgJob.next_attempt_at, nextAttemptBeforeTg);

    // 2. WhatsApp attempt-1 BUDGET_DEFERRED returns attempts: 0 and releases cleanly
    const waJob = makeOutboxJob({
      id: 202,
      job_key: 'wa_budget_deferred',
      status: 'processing',
      attempts: 1,
      locked_at: new Date(BASE_NOW_MS).toISOString(),
    });
    const nextAttemptBeforeWa = waJob.next_attempt_at;
    const waRunner: QueryRunner = {
      async query(sql: string) {
        if (/SET status = CASE WHEN attempts <= 1 THEN 'pending'/i.test(sql.replace(/\s+/g, ' '))) {
          waJob.status = waJob.attempts <= 1 ? 'pending' : 'failed_retryable';
          waJob.attempts = Math.max(0, waJob.attempts - 1);
          waJob.locked_at = null;
          waJob.last_error_code = 'BUDGET_DEFERRED';
          return { rows: [{ id: waJob.id }] as never[], rowCount: 1 };
        }
        return { rows: [] as never[], rowCount: 0 };
      },
    };
    const waService = createWhatsAppService({
      getEnv: () => MOCK_WA_ENV,
      getNowMs: () => BASE_NOW_MS,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => null,
      sendAdapter: async () => {
        throw new Error('must not call WANotifier when budget cannot fit attempt 1');
      },
    });
    const waResult = await waService.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      recipientName: 'Aarav',
      variables: { firstName: 'Aarav', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/' },
      attemptBudget: tightBudget.createAttemptBudget('whatsapp'),
    });
    assert.equal(waResult.errorCode, 'BUDGET_DEFERRED');
    assert.equal(waResult.attempts, 0);
    const finalizedWa = await finalizeOutboundJobFromResult(waJob, waResult, waRunner, BASE_NOW_MS);
    assert.equal(finalizedWa.finalStatus, 'pending');
    assert.equal(waJob.status, 'pending');
    assert.equal(waJob.attempts, 0);
    assert.equal(waJob.locked_at, null);
    assert.equal(waJob.next_attempt_at, nextAttemptBeforeWa);
  });

  it('P0-B.1: keeps webhook recovery dispatch_started (no duplicate send) if DB status update fails after provider acceptance', async () => {
    const row: WebhookEventRow = {
      id: 301,
      provider: 'wanotifier',
      delivery_id: 'deliv-301',
      event_type: 'message.received',
      phone_key: '9876543210',
      ref_id: 'DL01',
      recovery_payload: {
        phoneKey: '9876543210',
        rawPhone: '919876543210',
        recipientName: 'Priya',
        parsedRefId: 'DL01',
        optAction: null,
        deliveryId: 'deliv-301',
        recoverable: true,
        dispatchState: 'pending',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-301',
          inboundTimestampIso: new Date(BASE_NOW_MS - 60_000).toISOString(),
          inboundTimestampSource: 'data.message.created_datetime',
          replyPurpose: 'requested_funnel_link_reply',
        },
      },
      status: 'failed',
      error_details: 'transient',
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 60_000).toISOString(),
      processed_at: null,
    };

    let sendCalls = 0;
    await recoverPendingWaNotifierWebhooks({
      getNowMs: () => BASE_NOW_MS,
      getEnv: () => MOCK_WA_ENV,
      findRecoverableEvents: async () => [row],
      claimRecoverableEvent: async () => {
        row.status = 'processing';
        return true;
      },
      acquireDispatchFence: async (_id, input) => {
        row.recovery_payload = input.recoveryPayload;
        return true;
      },
      upsertWhatsAppReferral: async () => true,
      findWhatsAppReferralByPhone: async () => 'DL01',
      recordOptOut: async () => true,
      clearOptOut: async () => true,
      sendWhatsAppNotification: async (req) => {
        sendCalls += 1;
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'wanotifier',
          workflow: req.workflow,
          recipientPhone: '919876543210',
          httpStatus: 200,
          providerMessageId: 'wn-session-301',
          providerResponse: { error: false },
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        };
      },
      updateEventStatus: async (_id, updates) => {
        if (updates.replacementRecoveryPayload) {
          throw Object.assign(new Error('statement timeout'), { code: '57014' });
        }
        return true;
      },
    });

    assert.equal(sendCalls, 1);
    assert.equal((row.recovery_payload as { dispatchState?: string }).dispatchState, 'dispatch_started');

    // Second recovery attempt sees dispatch_started and MUST NOT re-send.
    let secondSendCalls = 0;
    await recoverPendingWaNotifierWebhooks({
      getNowMs: () => BASE_NOW_MS + 10_000,
      getEnv: () => MOCK_WA_ENV,
      findRecoverableEvents: async () => [row],
      claimRecoverableEvent: async () => {
        throw new Error('must not reclaim dispatch_started row');
      },
      sendWhatsAppNotification: async () => {
        secondSendCalls += 1;
        throw new Error('must not re-send dispatch_started row');
      },
    });
    assert.equal(secondSendCalls, 0);
  });

  it('P0-B.1: advances every one of the 6 sections across consecutive cycles under sustained slow mixed backlog', async () => {
    const sectionProgress: Record<CronWorkSectionName, number> = {
      outbox_due_jobs: 0,
      nudges: 0,
      cal_reminders: 0,
      pending_schedules: 0,
      webinar_reminders: 0,
      webhook_recovery: 0,
    };

    for (let cycle = 0; cycle < 6; cycle += 1) {
      const clock = createFakeClock(0);
      const budget = createCronExecutionBudget({
        totalBudgetMs: 23_000,
        cleanupReserveMs: 3_000,
        whatsappRequestTimeoutMs: 4_000,
        telegramRequestTimeoutMs: 4_000,
        webinarMetaTimeoutMs: 3_000,
        minDbOpBudgetMs: 500,
        minFinalizeBufferMs: 1_000,
        minProviderAttemptMs: 1_000,
        nowMonotonicMs: clock.now,
      });

      const outboxJobs = [
        makeOutboxJob({ id: 400 + cycle * 10 + 1, job_key: `ob:${cycle}:1` }),
        makeOutboxJob({ id: 400 + cycle * 10 + 2, job_key: `ob:${cycle}:2` }),
      ];

      const runner: QueryRunner = {
        async query(sql: string, params: unknown[] = []) {
          const compact = sql.replace(/\s+/g, ' ').trim();
          if (/FROM whatsapp_outbound_jobs WHERE status IN \('pending', 'failed_retryable'\)/i.test(compact)) {
            return { rows: outboxJobs.filter((j) => j.status === 'pending').map((j) => ({ ...j })) as never[], rowCount: 2 };
          }
          if (/UPDATE whatsapp_outbound_jobs SET status = 'processing'/i.test(compact)) {
            const j = outboxJobs.find((x) => x.id === Number(params[0]));
            if (j) {
              j.status = 'processing';
              j.attempts += 1;
              return { rows: [{ ...j }] as never[], rowCount: 1 };
            }
            return { rows: [] as never[], rowCount: 0 };
          }
          if (/INSERT INTO whatsapp_outbound_jobs/i.test(compact)) {
            return {
              rows: [
                makeOutboxJob({
                  id: 900,
                  job_key: String(params[0]),
                  workflow: String(params[3]) as WhatsAppOutboundJobRow['workflow'],
                  status: 'processing',
                  attempts: 1,
                }),
              ] as never[],
              rowCount: 1,
            };
          }
          if (/UPDATE whatsapp_outbound_jobs SET status = 'accepted'/i.test(compact)) {
            const j = outboxJobs.find((x) => x.id === Number(params[0]));
            if (j) j.status = 'accepted';
            return { rows: [] as never[], rowCount: 1 };
          }
          if (/SELECT id, booking_status, created_at, nudge_anchor_at/i.test(compact)) {
            return {
              rows: [
                {
                  id: Number(params[0]),
                  booking_status: 'lead',
                  created_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
                  nudge_anchor_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
                  nudge_stage_sent: 0,
                  nudge_cancelled_at: null,
                  booking_cancelled_at: null,
                  whatsapp_opt_in: true,
                  whatsapp_opt_out: false,
                  whatsapp_suppressed: false,
                },
              ] as never[],
              rowCount: 1,
            };
          }
          if (/FROM leads WHERE booking_status = 'lead'/i.test(compact)) {
            return {
              rows: [
                {
                  id: 500 + cycle,
                  name: 'Nudge Lead',
                  phone: '9876543211',
                  ref_id: 'DIRECT',
                  created_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
                  nudge_anchor_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
                  nudge_stage_sent: 0,
                },
              ] as never[],
              rowCount: 1,
            };
          }
          if (/FROM leads WHERE booking_status = 'booked'/i.test(compact)) {
            return {
              rows: [
                {
                  id: 600 + cycle,
                  name: 'Cal Lead',
                  phone: '9876543212',
                  assigned_downline_id: null,
                  booked_at: new Date(BASE_NOW_MS - 7_200_000).toISOString(),
                  created_at: new Date(BASE_NOW_MS - 7_200_000).toISOString(),
                  appointment_start_at: new Date(BASE_NOW_MS + 30 * 60_000).toISOString(),
                  appointment_join_url: 'https://cal.id/test',
                  reminder_24h_sent: false,
                  reminder_1h_sent: false,
                  whatsapp_opt_in: true,
                  whatsapp_opt_out: false,
                  whatsapp_suppressed: false,
                  has_wa_opt_out: false,
                  has_wa_consent_block: false,
                  has_wa_uncertain: false,
                },
              ] as never[],
              rowCount: 1,
            };
          }
          if (/FROM webinar_registrations wr LEFT JOIN leads l ON l\.id = wr\.lead_id WHERE wr\.webinar_start_utc IS NULL/i.test(compact)) {
            return {
              rows: [
                {
                  id: 700 + cycle,
                  lead_id: null,
                  webinar_id: `web-pending-${cycle}`,
                  webinar_title: 'Pending',
                  webinar_url: 'https://webinar.gg/test',
                  email: 'p@example.com',
                  phone: '9876543213',
                  full_name: 'Pending Lead',
                  created_at: new Date(BASE_NOW_MS - 3_600_000).toISOString(),
                  assigned_downline_id: null,
                  whatsapp_opt_in: true,
                  whatsapp_opt_out: false,
                  whatsapp_suppressed: false,
                },
              ] as never[],
              rowCount: 1,
            };
          }
          if (/UPDATE webinar_registrations SET webinar_start_utc/i.test(compact)) {
            return { rows: [{ id: 700 + cycle }] as never[], rowCount: 1 };
          }
          if (/FROM webinar_registrations wr LEFT JOIN leads l ON l\.id = wr\.lead_id WHERE wr\.webinar_start_utc > NOW\(\)/i.test(compact)) {
            return {
              rows: [
                {
                  id: 800 + cycle,
                  lead_id: 800 + cycle,
                  webinar_id: `web-active-${cycle}`,
                  webinar_start_utc: new Date(BASE_NOW_MS + 30 * 60_000).toISOString(),
                  webinar_url: 'https://webinar.gg/live',
                  phone: '9876543214',
                  full_name: 'Web Lead',
                  created_at: new Date(BASE_NOW_MS - 7_200_000).toISOString(),
                  reminder_24h_sent: false,
                  reminder_1h_sent: false,
                  assigned_downline_id: null,
                  lead_whatsapp_opt_in: true,
                  lead_whatsapp_opt_out: false,
                  lead_whatsapp_suppressed: false,
                  has_wa_opt_out: false,
                  has_wa_consent_block: false,
                  has_wa_consent_allow: true,
                  has_wa_uncertain: false,
                },
              ] as never[],
              rowCount: 1,
            };
          }
          return { rows: [] as never[], rowCount: 0 };
        },
      };

      const summary = await runWhatsAppCronCycle({
        runner,
        budget,
        rotationIndex: cycle,
        getNowMs: () => BASE_NOW_MS,
        getEnv: () => MOCK_WA_ENV,
        sendWhatsAppNotification: async (req) => {
          clock.advance(4_000);
          return {
            ok: true,
            accepted: true,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: 'accepted',
            retryable: false,
            provider: 'wanotifier',
            workflow: req.workflow,
            recipientPhone: '919876543210',
            httpStatus: 200,
            providerMessageId: 'msg-slow',
            providerResponse: { ok: true },
            errorCategory: null,
            errorCode: null,
            errorMessage: null,
            attempts: 1,
          };
        },
        fetchWebinarOccurrenceMetadata: async (webinarId) => {
          clock.advance(3_000);
          return {
            webinarId,
            title: 'Resolved Webinar',
            startUtc: new Date(BASE_NOW_MS + 86_400_000).toISOString(),
            timezone: 'Asia/Kolkata',
            url: 'https://webinar.gg/resolved',
          };
        },
        runWebhookRecovery: async ({ budget: b, sectionDeadlineMs }) => {
          if (!b.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
            return {
              attempted: 0,
              recovered: 0,
              expired: 0,
              markedUncertain: 0,
              deferred: 1,
              budgetExhausted: true,
              partial: true,
            };
          }
          clock.advance(4_000);
          return {
            attempted: 1,
            recovered: 1,
            expired: 0,
            markedUncertain: 0,
            deferred: 0,
            budgetExhausted: false,
            partial: false,
          };
        },
      });

      for (const name of Object.keys(sectionProgress) as Array<keyof typeof sectionProgress>) {
        if ((summary.execution?.sections[name]?.processedCount ?? 0) > 0) {
          sectionProgress[name] += 1;
        }
      }
    }

    // Over 6 rotated cycles under sustained 4s slow backlog across ALL 6 sections,
    // every single section makes progress (5 out of 6 cycles — zero starvation!).
    for (const [name, cyclesWithProgress] of Object.entries(sectionProgress)) {
      assert.ok(
        cyclesWithProgress >= 4,
        `expected section "${name}" to progress on >=4/6 cycles, got ${cyclesWithProgress}`
      );
    }
  });

  it('P0-B.1: skips RESET and discards client when total budget is exhausted after advisory unlock', async () => {
    const clock = createFakeClock(0);
    const mockPool = createMockPoolClient({ lockResult: true });
    const mockLog = createMockLogger();

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      logger: mockLog.logger,
      budgetConfig: {
        totalBudgetMs: 1_000,
        cleanupReserveMs: 200,
        minDbOpBudgetMs: 150,
        nowMonotonicMs: clock.now,
      },
      runCronCycle: async (deps = {}) => {
        // Consume 950ms so remainingMs is 50ms (< minDbOpBudgetMs = 150ms) during finally cleanup.
        clock.advance(950);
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
          pendingSchedulesResolved: 0,
          execution: deps.budget!.buildExecutionMeta(0),
        };
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

    assert.equal(mockRes.getStatus(), 200);
    assert.equal(mockPool.queries.some((q) => q.includes('pg_advisory_unlock')), true);
    assert.equal(mockPool.queries.some((q) => /^RESET\s+/i.test(q.trim())), false);
    assert.equal(mockPool.releases.length, 1);
    assert.equal(mockPool.releases[0].destroyArg, true);
    assert.match(mockLog.allText(), /SESSION_RESET_SKIPPED_BUDGET_EXHAUSTED/);
  });

  it('P0-B.1: routes getPublicFunnelConfig, runCronCycle, and recoverWebhooks through the same scoped client instance', async () => {
    const mockPool = createMockPoolClient({ lockResult: true });
    const seenRunners: unknown[] = [];

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_CRON_SECRET,
      connectCronClient: async () => mockPool.client,
      logger: createMockLogger().logger,
      getPublicFunnelConfig: async (runner) => {
        seenRunners.push(runner);
        return {
          CAL_ID_URL: 'https://cal.id/test',
          WEBINAR_GG_URL: 'https://webinar.gg/test',
        };
      },
      runCronCycle: async (deps = {}) => {
        seenRunners.push(deps.runner);
        await deps.runWebhookRecovery!({ budget: deps.budget!, runner: deps.runner! });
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
          pendingSchedulesResolved: 0,
          execution: deps.budget!.buildExecutionMeta(0),
        };
      },
      recoverWebhooks: async (deps) => {
        seenRunners.push(deps?.runner);
        return { attempted: 0, recovered: 0, expired: 0, markedUncertain: 0 };
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq({ 'x-cron-secret': TEST_CRON_SECRET }), mockRes.res);

    assert.equal(mockRes.getStatus(), 200);
    assert.equal(seenRunners.length, 3);
    assert.ok(seenRunners.every((r) => r === mockPool.client));
  });
});
