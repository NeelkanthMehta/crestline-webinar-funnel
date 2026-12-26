import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import type { Pool } from 'pg';
import {
  createCalIdWebhookHandler,
  createLegacyWebinarRegisterHandler,
} from '../server/bookingEndpoints.ts';
import { createCronExecutionBudget } from '../server/cronBudget.ts';
import {
  reconcilePendingWebinarSchedules,
  runWhatsAppCronCycle,
} from '../server/cronJobs.ts';
import {
  type DownlineRecord,
  recordWhatsAppOptOut,
  validateAndNormalizeIndianMobile,
} from '../server/db.ts';
import {
  createLeadCaptureHandler,
  type LeadCaptureTxMetrics,
} from '../server/leadCapture.ts';
import { dispatchPersistedOutboundJobById } from '../server/notificationJobs.ts';
import {
  acquirePhoneLifecycleLock,
  cancelBookingRemindersForLead,
  cancelCalIdBookingAndReminders,
  cancelPendingLeadNudges,
  cancelWebinarRegistrationAndReminders,
  NUDGE_WORKFLOWS,
  rescheduleCalIdBookingAndReminders,
  rescheduleWebinarRegistrationAndReminders,
  scheduleLeadNudgeSequence,
  validateTransactionalJobEligibility,
} from '../server/notificationScheduler.ts';
import {
  assertP0dBaselinePassed,
  verifyP0dDatabaseBaseline,
} from '../server/p0dAuditBaseline.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  createP0dAuthorizedPool,
} from '../server/p0dIntegrationMode.ts';
import {
  loadP0dConnectionUrlFromFile,
  P0D_ENV_FILE_NAME,
  redactP0dSecrets,
  validateP0dDatabaseConfig,
} from '../server/p0dIntegrationRunner.ts';
import { isDownlineTelegramAccountEligible } from '../server/telegram.ts';
import {
  createRegisterWebinarHandler,
  createWebinarWebhookHandler,
} from '../server/webinar.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.4.1 real isolated PostgreSQL integration verification harness:
 * 1. Transactional outbox regression matrix (A-N) for all 3 workflows:
 *    - crestline_booking_confirmation_lead
 *    - crestline_booking_confirmation_dl
 *    - downline_lead_alert
 *    across both Cal.id and Webinar.gg booking paths.
 * 2. Cal.id reminder `webinar_id IS NULL` filter matrix (6 cases).
 * 3. Complete phone-level lifecycle locking concurrency matrix.
 * 4. Real production booking handler & minimal isolated Express HTTP route tests.
 * 5. L3 6-submission burst performance benchmark (3 bursts non-sponsored + 3 bursts sponsored).
 * 6. Exact-ID FK-safe cleanup + shared Option C audit baseline verification.
 */

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = (() => {
  const byteVal = crypto.randomBytes(2).readUInt16BE(0) % 900;
  return `9${String(100 + byteVal).padStart(3, '0')}`;
})();

let phoneSeq = 0;
function nextSynthPhone(): { phone: string; phoneKey: string } {
  phoneSeq += 1;
  const national = `${RUN_NUM_PREFIX}${String(phoneSeq).padStart(6, '0')}`;
  const check = validateAndNormalizeIndianMobile(national);
  if (!check.valid) throw new Error(`Invalid synthetic phone: ${national}`);
  return { phone: check.canonicalDigits, phoneKey: check.phoneKey };
}

let tgSeq = 8_500_000_000 + crypto.randomInt(10_000, 90_000) * 100;
function nextTgId(): string {
  tgSeq += 1;
  return String(tgSeq);
}

let sessSeq = 0;
function nextSession(tag: string): string {
  sessSeq += 1;
  return `p0d41_${RUN_ID}_${tag}_${sessSeq}`;
}

// Block all external HTTP unconditionally (allow only loopback for isolated Express tests).
const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (/^http:\/\/127\.0\.0\.1:\d+\//.test(urlStr)) {
    return origFetch(input, init);
  }
  throw new Error(`P0-D.4.1 safety guard: outbound HTTP fetch(${urlStr}) is strictly prohibited.`);
}) as typeof fetch;

const MOCK_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_BOT_TOKEN: '123456789:SYNTHETIC_FAKE_TOKEN_FOR_P0D41_ONLY_0000000',
  TELEGRAM_BOT_USERNAME: 'synth_p0d41_bot',
  TELEGRAM_WEBHOOK_SECRET: 'synth_p0d41_webhook_secret_abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
  CAL_ID_WEBHOOK_SECRET: 'synth_cal_secret_p0d41',
  WANOTIFIER_API_KEY: 'synth_wa_api_key_p0d41',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://example.invalid/wh/nudge1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://example.invalid/wh/nudge2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://example.invalid/wh/nudge3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/booking',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.invalid/wh/rem_booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://example.invalid/wh/rem_event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/rem_final',
  APP_URL: 'https://example.invalid',
};

const MOCK_ENV_WA_OFF: Record<string, string | undefined> = {
  ...MOCK_ENV,
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
};
const MOCK_ENV_TG_OFF: Record<string, string | undefined> = {
  ...MOCK_ENV,
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

function makeOkResult(provider: 'wanotifier' | 'telegram', workflow: string): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider,
    workflow: workflow as WhatsAppSendResult['workflow'],
    recipientPhone: null,
    httpStatus: 200,
    providerMessageId: `${provider}_mock_${crypto.randomBytes(4).toString('hex')}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

interface Tracker {
  downlineIds: number[];
  tgAccountIds: number[];
  leadIds: number[];
  sessionIds: string[];
  webinarRegIds: number[];
  jobIds: number[];
  logIds: number[];
  phoneKeys: string[];
}

function createTracker(): Tracker {
  return {
    downlineIds: [],
    tgAccountIds: [],
    leadIds: [],
    sessionIds: [],
    webinarRegIds: [],
    jobIds: [],
    logIds: [],
    phoneKeys: [],
  };
}

function pushUnique<T>(arr: T[], val: T | null | undefined): void {
  if (val !== null && val !== undefined && !arr.includes(val)) arr.push(val);
}

interface CheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: Record<string, unknown>;
  error?: string;
}

function createPoolTx(pool: Pool) {
  return async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };
}

function makeMockRes() {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, val: unknown) {
      headers[name.toLowerCase()] = String(val);
      return res;
    },
    status(c: number) {
      statusCode = c;
      return res;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, get: () => ({ statusCode, body, headers }) };
}

async function startLocalApp(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid local server address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((r, rej) => {
        server.closeAllConnections?.();
        server.close((e) => (e ? rej(e) : r()));
      }),
  };
}

async function insertDownline(
  pool: Pool,
  tracker: Tracker,
  opts: { slotNumber: number; sponsorCode: string; name: string }
): Promise<DownlineRecord> {
  const ph = nextSynthPhone();
  pushUnique(tracker.phoneKeys, ph.phoneKey);
  const res = await pool.query<DownlineRecord>(
    `INSERT INTO downlines (
      slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
    ) VALUES ($1, $2, $3, $4, $5, 'Mumbai', TRUE, 0, $6)
    RETURNING *`,
    [
      opts.slotNumber,
      opts.sponsorCode,
      `9200000${String(opts.slotNumber).padStart(5, '0')}`,
      opts.name,
      ph.phone,
      new Date().toISOString(),
    ]
  );
  pushUnique(tracker.downlineIds, res.rows[0].id);
  return res.rows[0];
}

async function insertTgAccount(
  pool: Pool,
  tracker: Tracker,
  opts: { downlineId: number; status?: 'active' | 'blocked' | 'unbound'; notificationsEnabled?: boolean; optedOut?: boolean }
) {
  const uid = nextTgId();
  const res = await pool.query<{ id: number }>(
    `INSERT INTO dl_telegram_accounts (
      downline_id, telegram_user_id, telegram_chat_id, telegram_username,
      status, notifications_enabled, opted_out, verified_at, updated_at
    ) VALUES ($1, $2, $2, $3, $4, $5, $6, NOW(), NOW())
    RETURNING id`,
    [opts.downlineId, uid, `synth_${opts.downlineId}`, opts.status ?? 'active', opts.notificationsEnabled ?? true, opts.optedOut ?? false]
  );
  pushUnique(tracker.tgAccountIds, res.rows[0].id);
  return { id: res.rows[0].id, uid };
}

async function insertLead(
  pool: Pool,
  tracker: Tracker,
  opts: {
    phone: string;
    name?: string;
    sessionId?: string;
    downlineId?: number | null;
    email?: string | null;
    bookingStatus?: string;
    bookedAt?: string | null;
    calBookingUid?: string | null;
    appointmentStartAt?: string | null;
    appointmentJoinUrl?: string | null;
    webinarId?: string | null;
    bookingCancelledAt?: string | null;
    whatsappOptIn?: boolean | null;
    whatsappOptOut?: boolean;
    whatsappSuppressed?: boolean;
  }
) {
  const sid = opts.sessionId ?? nextSession('lead');
  const pk = validateAndNormalizeIndianMobile(opts.phone).phoneKey;
  pushUnique(tracker.sessionIds, sid);
  pushUnique(tracker.phoneKeys, pk);
  const now = new Date().toISOString();
  const res = await pool.query<{ id: number }>(
    `INSERT INTO leads (
      session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
      ref_id, assigned_downline_id, utm_source, utm_campaign, utm_content,
      booking_status, booked_at, cal_booking_uid, appointment_start_at, appointment_join_url,
      webinar_id, booking_cancelled_at, created_at, nudge_anchor_at,
      whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed
    ) VALUES (
      $1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3, $4,
      'DIRECT', $5, 'p0d41', $6, 'integ',
      $7, $8, $9, $10::timestamptz, $11,
      $12, $13::timestamptz, $14::text, $14::timestamptz,
      $15, $16, $17
    ) RETURNING id`,
    [
      sid,
      opts.name ?? 'Synth Prospect',
      opts.phone,
      opts.email ?? 'synth@example.com',
      opts.downlineId ?? null,
      `run_${RUN_ID}`,
      opts.bookingStatus ?? 'lead',
      opts.bookedAt ?? null,
      opts.calBookingUid ?? null,
      opts.appointmentStartAt ?? null,
      opts.appointmentJoinUrl ?? null,
      opts.webinarId ?? null,
      opts.bookingCancelledAt ?? null,
      now,
      opts.whatsappOptIn === undefined ? true : opts.whatsappOptIn,
      opts.whatsappOptOut ?? false,
      opts.whatsappSuppressed ?? false,
    ]
  );
  pushUnique(tracker.leadIds, res.rows[0].id);
  return { id: res.rows[0].id, sessionId: sid, phoneKey: pk };
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  const { pool: mainPool } = createP0dAuthorizedPool(rawUrl, { max: 8, connectionTimeoutMillis: 10_000, query_timeout: 15_000 });
  const { pool: workerPool } = createP0dAuthorizedPool(rawUrl, { max: 6, connectionTimeoutMillis: 10_000, query_timeout: 15_000 });
  const { pool: observerPool } = createP0dAuthorizedPool(rawUrl, { max: 2, connectionTimeoutMillis: 10_000, query_timeout: 15_000 });

  const mainTx = createPoolTx(mainPool);
  const workerTx = createPoolTx(workerPool);
  const tracker = createTracker();
  const results: CheckResult[] = [];
  let cleanupSummary: Record<string, unknown> = {};

  const record = async (
    id: string,
    title: string,
    fn: () => Promise<{ passed: boolean; detail: Record<string, unknown> }>
  ) => {
    const t0 = performance.now();
    try {
      const outcome = await fn();
      const durationMs = Math.round(performance.now() - t0);
      process.stderr.write(`[P0-D.4.1] ${outcome.passed ? 'PASS' : 'FAIL'} ${id} (${durationMs}ms)\n`);
      results.push({ id, title, passed: outcome.passed, durationMs, detail: outcome.detail });
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      const errMsg = redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl);
      process.stderr.write(`[P0-D.4.1] ERROR ${id} (${durationMs}ms): ${errMsg}\n`);
      results.push({ id, title, passed: false, durationMs, detail: {}, error: errMsg });
    }
  };

  try {
    const preBaseline = await verifyP0dDatabaseBaseline(observerPool, {
      phase: 'preflight',
      identity,
    });
    assertP0dBaselinePassed(preBaseline);

    const dlA = await insertDownline(mainPool, tracker, { slotNumber: 961, sponsorCode: `P41A${RUN_ID.toUpperCase()}`, name: 'Synth DL A' });
    await insertTgAccount(mainPool, tracker, { downlineId: dlA.id });
    const dlB = await insertDownline(mainPool, tracker, { slotNumber: 962, sponsorCode: `P41B${RUN_ID.toUpperCase()}`, name: 'Synth DL B' });
    await insertTgAccount(mainPool, tracker, { downlineId: dlB.id });

    // =========================================================================
    // 1. OUTBOX A-E: downline_lead_alert transactional durability, crash, cron, race
    // =========================================================================
    await record(
      'OUTBOX_DL_ALERT_A_TO_E',
      'downline_lead_alert: tx creation, crash-after-commit recovery, cron dedup, immediate-vs-cron race',
      async () => {
        const ph = nextSynthPhone();
        pushUnique(tracker.phoneKeys, ph.phoneKey);
        const sid = nextSession('dl_alert');
        pushUnique(tracker.sessionIds, sid);

        // A & B: Lead capture with disablePostCommitDispatch simulates crash immediately after COMMIT
        const leadHandler = createLeadCaptureHandler({
          runner: mainPool,
          withTransaction: mainTx,
          findWhatsAppReferralByPhone: async () => null,
          findMatchingSponsorDownline: async () => dlA,
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
          getEnv: () => MOCK_ENV,
          disablePostCommitDispatch: true,
        });
        const mockRes = makeMockRes();
        await leadHandler(
          {
            headers: { 'user-agent': 'P0D41' },
            body: {
              session_id: sid,
              full_name: 'Outbox Lead',
              age: 29,
              gender: 'Male',
              city: 'Mumbai',
              whatsapp_phone: ph.phone,
              sponsor_id: dlA.sponsor_code,
              whatsapp_opt_in: false,
            },
          } as unknown as Request,
          mockRes.res
        );
        const leadId = Number(mockRes.get().body?.lead_id);
        pushUnique(tracker.leadIds, leadId);

        const jobRowsAfterCrash = await observerPool.query<{ id: number; status: string; attempts: number; workflow: string; downline_id: number }>(
          `SELECT id, status, attempts, workflow, downline_id FROM whatsapp_outbound_jobs
           WHERE lead_id = $1 AND workflow = 'downline_lead_alert'`,
          [leadId]
        );
        if (jobRowsAfterCrash.rows[0]) pushUnique(tracker.jobIds, jobRowsAfterCrash.rows[0].id);

        // E: Race immediate dispatch against cron on the SAME persisted job row
        let tgCalls = 0;
        const jobId = jobRowsAfterCrash.rows[0]?.id;
        const [immOut, cronOut] = await Promise.all([
          dispatchPersistedOutboundJobById(jobId, {
            runner: mainPool,
            getEnv: () => MOCK_ENV,
            beforeClaimCheck: (job, r) =>
              validateTransactionalJobEligibility(job, r, {
                checkDownlineTelegramEligible: (dl, rr) => isDownlineTelegramAccountEligible(dl, rr, MOCK_ENV),
              }),
            sendTelegramNotification: async (req) => {
              tgCalls += 1;
              return makeOkResult('telegram', req.workflow);
            },
          }),
          runWhatsAppCronCycle({
            runner: workerPool,
            getEnv: () => MOCK_ENV,
            budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
            checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
            sendTelegramNotification: async (req) => {
              tgCalls += 1;
              return makeOkResult('telegram', req.workflow);
            },
          }),
        ]);

        // D: Repeated cron does not create or dispatch duplicates
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
          sendTelegramNotification: async (req) => {
            tgCalls += 1;
            return makeOkResult('telegram', req.workflow);
          },
        });

        // H: Duplicate lead submission creates 0 duplicate jobs
        const dupRes = makeMockRes();
        await leadHandler(
          {
            headers: { 'user-agent': 'P0D41' },
            body: {
              session_id: sid,
              full_name: 'Outbox Lead',
              age: 29,
              gender: 'Male',
              city: 'Mumbai',
              whatsapp_phone: ph.phone,
              sponsor_id: dlA.sponsor_code,
              whatsapp_opt_in: false,
            },
          } as unknown as Request,
          dupRes.res
        );
        const finalJobCount = await observerPool.query<{ c: string; status: string }>(
          `SELECT COUNT(*)::text AS c, MAX(status) AS status FROM whatsapp_outbound_jobs
           WHERE lead_id = $1 AND workflow = 'downline_lead_alert'`,
          [leadId]
        );

        // C: Fresh worker/cron recovery alone (no immediate dispatch at all)
        const ph2 = nextSynthPhone();
        pushUnique(tracker.phoneKeys, ph2.phoneKey);
        const sid2 = nextSession('dl_cron_only');
        pushUnique(tracker.sessionIds, sid2);
        const res2 = makeMockRes();
        await leadHandler(
          {
            headers: { 'user-agent': 'P0D41' },
            body: {
              session_id: sid2,
              full_name: 'Cron Only Lead',
              age: 31,
              gender: 'Female',
              city: 'Delhi',
              whatsapp_phone: ph2.phone,
              sponsor_id: dlA.sponsor_code,
              whatsapp_opt_in: false,
            },
          } as unknown as Request,
          res2.res
        );
        const lead2Id = Number(res2.get().body?.lead_id);
        pushUnique(tracker.leadIds, lead2Id);
        let cronOnlyTgCalls = 0;
        await runWhatsAppCronCycle({
          runner: workerPool,
          getEnv: () => MOCK_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
          sendTelegramNotification: async (req) => {
            if (req.leadId === lead2Id && req.workflow === 'downline_lead_alert') cronOnlyTgCalls += 1;
            return makeOkResult('telegram', req.workflow);
          },
        });

        return {
          passed:
            mockRes.get().statusCode === 201 &&
            jobRowsAfterCrash.rows.length === 1 &&
            jobRowsAfterCrash.rows[0].status === 'pending' &&
            jobRowsAfterCrash.rows[0].attempts === 0 &&
            jobRowsAfterCrash.rows[0].downline_id === dlA.id &&
            tgCalls === 1 &&
            Number(finalJobCount.rows[0].c) === 1 &&
            finalJobCount.rows[0].status === 'accepted' &&
            dupRes.get().body?.deduplicated === true &&
            cronOnlyTgCalls === 1,
          detail: {
            createdPendingBeforeDispatch: jobRowsAfterCrash.rows[0]?.status,
            raceTotalTgCalls: tgCalls,
            immClaimed: immOut.claimed,
            cronRan: Boolean(cronOut),
            dupDeduplicated: dupRes.get().body?.deduplicated,
            cronOnlyRecovered: cronOnlyTgCalls === 1,
          },
        };
      }
    );

    // =========================================================================
    // 2. OUTBOX F & G: Transaction rollback & injected durable insert failure
    // =========================================================================
    await record(
      'OUTBOX_ROLLBACK_AND_INJECTED_FAILURE_FG',
      'Rollback and injected outbox insert failure leave ZERO orphan leads, bookings, or jobs',
      async () => {
        const ph = nextSynthPhone();
        pushUnique(tracker.phoneKeys, ph.phoneKey);
        const sid = nextSession('rb_lead');
        pushUnique(tracker.sessionIds, sid);

        // G1: Lead capture injected durable job insert failure
        const failLeadHandler = createLeadCaptureHandler({
          runner: mainPool,
          withTransaction: mainTx,
          findWhatsAppReferralByPhone: async () => null,
          findMatchingSponsorDownline: async () => dlA,
          getEnv: () => MOCK_ENV,
          persistDlAlertJob: async () => {
            throw new Error('INJECTED_DL_JOB_FAILURE');
          },
        });
        let leadErr: string | null = null;
        try {
          await failLeadHandler(
            {
              headers: { 'user-agent': 'P0D41' },
              body: {
                session_id: sid,
                full_name: 'Rollback Lead',
                age: 28,
                gender: 'Male',
                city: 'Mumbai',
                whatsapp_phone: ph.phone,
                sponsor_id: dlA.sponsor_code,
                whatsapp_opt_in: true,
              },
            } as unknown as Request,
            makeMockRes().res
          );
        } catch (err) {
          leadErr = (err as Error).message;
        }
        const leadCount = await observerPool.query<{ c: string }>(
          'SELECT COUNT(*)::text AS c FROM leads WHERE session_id = $1',
          [sid]
        );
        const jobCount = await observerPool.query<{ c: string }>(
          'SELECT COUNT(*)::text AS c FROM whatsapp_outbound_jobs WHERE phone_key = $1',
          [ph.phoneKey]
        );

        // G2: Cal.id webhook injected outbox insert failure rolls back booking update
        const calPh = nextSynthPhone();
        const calLead = await insertLead(mainPool, tracker, { phone: calPh.phone, downlineId: dlA.id, bookingStatus: 'lead' });
        const failCalHandler = createCalIdWebhookHandler({
          getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
          isProduction: () => true,
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          persistPostBookingJobsFn: async () => {
            throw new Error('INJECTED_CAL_OUTBOX_FAILURE');
          },
        });
        let calErr: string | null = null;
        const calMockRes = makeMockRes();
        try {
          await failCalHandler(
            {
              headers: { 'x-cal-id-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET },
              query: {},
              body: {
                triggerEvent: 'BOOKING_CREATED',
                payload: {
                  uid: `cal_rb_${RUN_ID}`,
                  startTime: new Date(Date.now() + 86_400_000).toISOString(),
                  attendees: [{ name: 'Synth', phone: calPh.phone }],
                },
              },
            } as unknown as Request,
            calMockRes.res
          );
        } catch (err) {
          calErr = (err as Error).message;
        }
        const calOutcome = calMockRes.get();
        const calLeadAfter = (await observerPool.query<{ booking_status: string; cal_booking_uid: string | null }>('SELECT booking_status, cal_booking_uid FROM leads WHERE id = $1', [calLead.id])).rows[0];

        // G3: Webinar registration injected outbox failure after external invite succeeded (reports reconciliation contract)
        const webPh = nextSynthPhone();
        const webLead = await insertLead(mainPool, tracker, { phone: webPh.phone, downlineId: dlA.id, email: `wrb_${RUN_ID}@example.com` });
        let externalInviteCalls = 0;
        const failWebHandler = createLegacyWebinarRegisterHandler({
          getToken: () => 'synth-token',
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          getPublicFunnelConfigFn: async () => ({
            CAL_ID_URL: 'https://cal.id/s',
            WEBINAR_GG_URL: 'https://webinar.gg/s',
            WEBINAR_GG_SERIES_ID: '',
            WEBINAR_GG_SLOT_1_ID: `wrb${RUN_ID}`,
            WEBINAR_GG_SLOT_1_LABEL: 'Today',
            WEBINAR_GG_SLOT_2_ID: '',
            WEBINAR_GG_SLOT_2_LABEL: '',
          }),
          getSavedFunnelSettingsFn: async () => ({}),
          inviteWebinarAttendeeFn: async () => {
            externalInviteCalls += 1;
            return { joinUrl: `https://webinar.gg/room/wrb${RUN_ID}` };
          },
          fetchWebinarOccurrenceMetadataFn: async () => ({
            webinarId: `wrb${RUN_ID}`,
            title: 'Rollback Web',
            startUtc: new Date(Date.now() + 86_400_000).toISOString(),
            timezone: 'Asia/Kolkata',
            url: `https://webinar.gg/room/wrb${RUN_ID}`,
          }),
          persistPostBookingJobsFn: async () => {
            throw new Error('INJECTED_WEB_OUTBOX_FAILURE');
          },
        });
        let webErr: string | null = null;
        try {
          await failWebHandler(
            {
              headers: { 'user-agent': 'P0D41' },
              body: { slot: 'slot_1', leadId: webLead.id },
            } as unknown as Request,
            makeMockRes().res
          );
        } catch (err) {
          webErr = (err as Error).message;
        }
        const wrAfter = await observerPool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM webinar_registrations WHERE lead_id = $1', [webLead.id]);
        const webLeadAfter = (await observerPool.query<{ booking_status: string }>('SELECT booking_status FROM leads WHERE id = $1', [webLead.id])).rows[0];

        return {
          passed:
            leadErr === 'INJECTED_DL_JOB_FAILURE' &&
            Number(leadCount.rows[0].c) === 0 &&
            Number(jobCount.rows[0].c) === 0 &&
            // P0-D.5.1: Cal.id event is durably persisted as failed_retryable (pending_recovery)
            // while the booking transaction still rolls back completely (zero partial mutation).
            calErr === null &&
            calOutcome.statusCode === 200 &&
            calOutcome.body?.status === 'pending_recovery' &&
            calOutcome.body?.retryable === true &&
            calLeadAfter.booking_status === 'lead' &&
            calLeadAfter.cal_booking_uid === null &&
            webErr === 'INJECTED_WEB_OUTBOX_FAILURE' &&
            externalInviteCalls === 1 &&
            Number(wrAfter.rows[0].c) === 0 &&
            webLeadAfter.booking_status === 'lead',
          detail: {
            leadRolledBack: Number(leadCount.rows[0].c) === 0 && Number(jobCount.rows[0].c) === 0,
            calRolledBack: calLeadAfter.booking_status === 'lead',
            calPersistedForRecovery: calOutcome.body?.status === 'pending_recovery',
            webRolledBack: Number(wrAfter.rows[0].c) === 0 && webLeadAfter.booking_status === 'lead',
            externalInviteSucceededBeforeLocalFailure: externalInviteCalls === 1,
            externalReconciliationNote:
              'P0-D.5.1 durable op records local_finalization_pending; Cal.id records failed_retryable (pending_recovery) while rolling back booking writes.',
          },
        };
      }
    );

    // =========================================================================
    // 3. OUTBOX Cal.id & Webinar.gg confirmation + HTTP route coverage + crash recovery + I/J/K/L/M
    // =========================================================================
    await record(
      'HTTP_AND_OUTBOX_BOOKING_PATHS',
      'Real isolated Express HTTP tests for /api/webhooks/cal-id, /api/webinar-register, /api/webinar/register & Option A',
      async () => {
        const calPh = nextSynthPhone();
        const calLead = await insertLead(mainPool, tracker, { phone: calPh.phone, downlineId: dlA.id, email: `cal_${RUN_ID}@example.com` });
        const webPh = nextSynthPhone();
        const webLead = await insertLead(mainPool, tracker, { phone: webPh.phone, downlineId: dlB.id, email: `web_${RUN_ID}@example.com` });

        const calHandler = createCalIdWebhookHandler({
          getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
          isProduction: () => true,
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          cancelRunner: mainPool,
          notifyRunner: mainPool,
          disablePostCommitDispatch: true,
          getEnv: () => MOCK_ENV,
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
        });
        const legacyStartIso = new Date(Date.now() + 36 * 3600_000).toISOString();
        const legacyWebHandler = createLegacyWebinarRegisterHandler({
          getToken: () => 'synth-token',
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          notifyRunner: mainPool,
          disablePostCommitDispatch: true,
          getEnv: () => MOCK_ENV,
          getPublicFunnelConfigFn: async () => ({
            CAL_ID_URL: 'https://cal.id/s',
            WEBINAR_GG_URL: 'https://webinar.gg/s',
            WEBINAR_GG_SERIES_ID: '',
            WEBINAR_GG_SLOT_1_ID: `wleg${RUN_ID}`,
            WEBINAR_GG_SLOT_1_LABEL: 'Today',
            WEBINAR_GG_SLOT_2_ID: '',
            WEBINAR_GG_SLOT_2_LABEL: '',
          }),
          getSavedFunnelSettingsFn: async () => ({}),
          inviteWebinarAttendeeFn: async () => ({ joinUrl: `https://webinar.gg/room/wleg${RUN_ID}` }),
          fetchWebinarOccurrenceMetadataFn: async () => ({
            webinarId: `wleg${RUN_ID}`,
            title: 'HTTP Legacy Web',
            startUtc: legacyStartIso,
            timezone: 'Asia/Kolkata',
            url: `https://webinar.gg/room/wleg${RUN_ID}`,
          }),
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
        });
        const optAHandler = createRegisterWebinarHandler({
          getToken: () => 'synth-token',
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          notifyRunner: mainPool,
          disablePostCommitDispatch: true,
          getEnv: () => MOCK_ENV,
          getSavedSettingsFn: async () => ({}),
          fetchImpl: (async () =>
            new Response(JSON.stringify({ joinUrl: `https://webinar.gg/room/wopta${RUN_ID}` }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
        });

        const app = express();
        app.use(express.json({ verify: (req, _res, buf) => { (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf); } }));
        app.post('/api/webhooks/cal-id', (req, res, next) => Promise.resolve(calHandler(req, res)).catch(next));
        app.post('/api/webinar-register', (req, res, next) => Promise.resolve(legacyWebHandler(req, res)).catch(next));
        app.post('/api/webinar/register', (req, res, next) => Promise.resolve(legacyWebHandler(req, res)).catch(next));
        app.post('/api/webinars/register', (req, res, next) => Promise.resolve(optAHandler(req, res)).catch(next));

        const server = await startLocalApp(app);
        try {
          // Cal.id invalid auth
          const badCal = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-cal-id-secret': 'wrong' },
            body: JSON.stringify({ triggerEvent: 'BOOKING_CREATED' }),
          });
          // Cal.id valid HMAC
          const calBody = JSON.stringify({
            triggerEvent: 'BOOKING_CREATED',
            payload: {
              uid: `cal_http_${RUN_ID}`,
              startTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
              attendees: [{ name: 'Cal HTTP', phone: calPh.phone, email: `cal_${RUN_ID}@example.com` }],
              meetingUrl: 'https://cal.id/room/http',
            },
          });
          const calSig = crypto.createHmac('sha256', MOCK_ENV.CAL_ID_WEBHOOK_SECRET!).update(Buffer.from(calBody)).digest('hex');
          const okCal = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': `sha256=${calSig}` },
            body: calBody,
          });
          // Both legacy webinar aliases
          const okWeb1 = await fetch(`${server.baseUrl}/api/webinar-register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot: 'slot_1', leadId: webLead.id }),
          });
          const okWeb2 = await fetch(`${server.baseUrl}/api/webinar/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot: 'slot_1', leadId: webLead.id }),
          });
          // Option A webinar
          const okOptA = await fetch(`${server.baseUrl}/api/webinars/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              leadId: webLead.id,
              webinarId: `wopta${RUN_ID}`,
              webinarTitle: 'Option A HTTP',
              webinarStartUtc: new Date(Date.now() + 72 * 3600_000).toISOString(),
              email: `web_${RUN_ID}@example.com`,
            }),
          });

          // Verify all 3 workflows persisted as 'pending' before any dispatch (crash-after-commit recovery)
          const calJobs = await observerPool.query<{ id: number; workflow: string; status: string; downline_id: number | null }>(
            `SELECT id, workflow, status, downline_id FROM whatsapp_outbound_jobs
             WHERE lead_id = $1 AND workflow IN ('crestline_booking_confirmation_lead', 'crestline_booking_confirmation_dl')`,
            [calLead.id]
          );
          const webJobs = await observerPool.query<{ id: number; workflow: string; status: string; downline_id: number | null }>(
            `SELECT id, workflow, status, downline_id FROM whatsapp_outbound_jobs
             WHERE lead_id = $1 AND workflow IN ('crestline_booking_confirmation_lead', 'crestline_booking_confirmation_dl')`,
            [webLead.id]
          );
          const wrIds = await observerPool.query<{ id: number }>('SELECT id FROM webinar_registrations WHERE lead_id = $1', [webLead.id]);
          for (const r of wrIds.rows) pushUnique(tracker.webinarRegIds, r.id);

          // M: Verify recipient routing (calLead -> dlA, webLead -> dlB) + cron recovers all pending confirmations
          const waCalls: Array<{ leadId: number | null; wf: string }> = [];
          const tgCalls: Array<{ dlId: number | null; leadId: number | null; wf: string }> = [];
          await runWhatsAppCronCycle({
            runner: workerPool,
            getEnv: () => MOCK_ENV,
            budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
            checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
            sendWhatsAppNotification: async (req) => {
              waCalls.push({ leadId: req.leadId ?? null, wf: req.workflow });
              return makeOkResult('wanotifier', req.workflow);
            },
            sendTelegramNotification: async (req) => {
              tgCalls.push({ dlId: req.downlineId ?? null, leadId: req.leadId ?? null, wf: req.workflow });
              return makeOkResult('telegram', req.workflow);
            },
          });

          const calDlOk = tgCalls.some((c) => c.leadId === calLead.id && c.dlId === dlA.id && c.wf === 'crestline_booking_confirmation_dl');
          const webDlOk = tgCalls.some((c) => c.leadId === webLead.id && c.dlId === dlB.id && c.wf === 'crestline_booking_confirmation_dl');
          const calWaOk = waCalls.some((c) => c.leadId === calLead.id && c.wf === 'crestline_booking_confirmation_lead');
          const webWaOk = waCalls.some((c) => c.leadId === webLead.id && c.wf === 'crestline_booking_confirmation_lead');

          // Reschedule via Cal.id HTTP endpoint
          const reschedBody = JSON.stringify({
            triggerEvent: 'BOOKING_RESCHEDULED',
            payload: {
              uid: `cal_http_${RUN_ID}`,
              startTime: new Date(Date.now() + 96 * 3600_000).toISOString(),
              attendees: [{ name: 'Cal HTTP', phone: calPh.phone }],
              meetingUrl: 'https://cal.id/room/http-v2',
            },
          });
          const reschedSig = crypto.createHmac('sha256', MOCK_ENV.CAL_ID_WEBHOOK_SECRET!).update(Buffer.from(reschedBody)).digest('hex');
          const okResched = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': `sha256=${reschedSig}` },
            body: reschedBody,
          });
          const reschedJobs = await observerPool.query<{ job_key: string; status: string }>(
            `SELECT job_key, status FROM whatsapp_outbound_jobs
             WHERE lead_id = $1 AND job_key LIKE '%:resched:%'`,
            [calLead.id]
          );

          // Cancel via Cal.id HTTP endpoint
          const cancelBody = JSON.stringify({
            triggerEvent: 'BOOKING_CANCELLED',
            payload: { uid: `cal_http_${RUN_ID}`, attendees: [{ phone: calPh.phone }] },
          });
          const cancelSig = crypto.createHmac('sha256', MOCK_ENV.CAL_ID_WEBHOOK_SECRET!).update(Buffer.from(cancelBody)).digest('hex');
          const okCancel = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': `sha256=${cancelSig}` },
            body: cancelBody,
          });
          const calCancelledLead = (await observerPool.query<{ booking_status: string; booking_cancelled_at: string | null }>('SELECT booking_status, booking_cancelled_at FROM leads WHERE id = $1', [calLead.id])).rows[0];

          return {
            passed:
              badCal.status === 401 &&
              okCal.status === 200 &&
              okWeb1.status === 200 &&
              okWeb2.status === 200 &&
              okOptA.status === 200 &&
              okResched.status === 200 &&
              okCancel.status === 200 &&
              calJobs.rows.length === 2 &&
              calJobs.rows.every((j) => j.status === 'pending') &&
              webJobs.rows.length === 4 && // 2 workflows x 2 distinct webinars (legacy + optA)
              webJobs.rows.every((j) => j.status === 'pending') &&
              calDlOk &&
              webDlOk &&
              calWaOk &&
              webWaOk &&
              reschedJobs.rows.length >= 2 &&
              calCancelledLead.booking_status === 'lead' &&
              Boolean(calCancelledLead.booking_cancelled_at),
            detail: {
              badCalStatus: badCal.status,
              okCalStatus: okCal.status,
              okWeb1Status: okWeb1.status,
              okWeb2Status: okWeb2.status,
              okOptAStatus: okOptA.status,
              calJobsCount: calJobs.rows.length,
              webJobsCount: webJobs.rows.length,
              routingVerified: { calDlOk, webDlOk, calWaOk, webWaOk },
              reschedJobsCount: reschedJobs.rows.length,
              cancelledStatus: calCancelledLead.booking_status,
            },
          };
        } finally {
          await server.close();
        }
      }
    );

    // =========================================================================
    // 4. OUTBOX J & K: Post-commit STOP / DL invalidation / kill switches / DB fail after accept
    // =========================================================================
    await record(
      'OUTBOX_STOP_KILLSWITCH_AND_FINALIZE_FAIL_JKL',
      'STOP, DL invalidation, kill switches block dispatch; accept-then-DB-fail stays processing (no auto-retry)',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, {
          phone: ph.phone,
          downlineId: dlA.id,
          bookingStatus: 'booked',
          bookedAt: new Date().toISOString(),
          calBookingUid: `jk_${RUN_ID}`,
          appointmentStartAt: new Date(Date.now() + 3600_000).toISOString(),
          whatsappOptIn: true,
        });

        // Create pending confirmation jobs
        const waJob = (
          await mainPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
             VALUES ($1,'whatsapp','lead','crestline_booking_confirmation_lead',$2,$3,$4,'Synth','{"variables":{"leadName":"S","eventDate":"D","eventTime":"T","venueOrMode":"V","joinUrl":"https://example.invalid"}}'::jsonb,'pending',0,3,NOW()) RETURNING id`,
            [`p41_jk_wa:${RUN_ID}`, lead.id, ph.phoneKey, ph.phone]
          )
        ).rows[0].id;
        pushUnique(tracker.jobIds, waJob);

        // STOP after commit prevents dispatch
        await recordWhatsAppOptOut(ph.phone, 'keyword_stop', 'STOP', mainPool);
        let waCalls = 0;
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.jobId === waJob) waCalls += 1;
            return makeOkResult('wanotifier', req.workflow);
          },
        });
        const waAfterStop = (await observerPool.query<{ status: string }>('SELECT status FROM whatsapp_outbound_jobs WHERE id = $1', [waJob])).rows[0].status;

        // Kill switch prevents immediate dispatch on pending job
        const phK = nextSynthPhone();
        const leadK = await insertLead(mainPool, tracker, {
          phone: phK.phone,
          downlineId: dlA.id,
          bookingStatus: 'booked',
          bookedAt: new Date().toISOString(),
          appointmentStartAt: new Date(Date.now() + 3600_000).toISOString(),
          whatsappOptIn: true,
        });
        const waKillJob = (
          await mainPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
             VALUES ($1,'whatsapp','lead','crestline_booking_confirmation_lead',$2,$3,$4,'Synth','{"variables":{"leadName":"S","eventDate":"D","eventTime":"T","venueOrMode":"V","joinUrl":"https://example.invalid"}}'::jsonb,'pending',0,3,NOW()) RETURNING id`,
            [`p41_jk_kill:${RUN_ID}`, leadK.id, phK.phoneKey, phK.phone]
          )
        ).rows[0].id;
        pushUnique(tracker.jobIds, waKillJob);

        const killRes = await dispatchPersistedOutboundJobById(waKillJob, {
          runner: mainPool,
          getEnv: () => MOCK_ENV_WA_OFF,
          beforeClaimCheck: (j, r) => validateTransactionalJobEligibility(j, r, { whatsappEnabled: false }),
          sendWhatsAppNotification: async () => {
            throw new Error('Must NOT invoke provider when WA kill switch is off');
          },
        });

        // TG kill switch blocks DL job
        const dlKillJob = (
          await mainPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, downline_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
             VALUES ($1,'telegram','downline','downline_lead_alert',$2,$3,'','','DL','{"variables":{"leadName":"S","age":30,"location":"M"}}'::jsonb,'pending',0,3,NOW()) RETURNING id`,
            [`p41_jk_tgkill:${RUN_ID}`, leadK.id, dlA.id]
          )
        ).rows[0].id;
        pushUnique(tracker.jobIds, dlKillJob);
        const tgKillRes = await dispatchPersistedOutboundJobById(dlKillJob, {
          runner: mainPool,
          getEnv: () => MOCK_ENV_TG_OFF,
          beforeClaimCheck: (j, r) =>
            validateTransactionalJobEligibility(j, r, {
              checkDownlineTelegramEligible: (dl, rr) => isDownlineTelegramAccountEligible(dl, rr, MOCK_ENV_TG_OFF),
            }),
          sendTelegramNotification: async () => {
            throw new Error('Must NOT invoke Telegram when TG kill switch is off');
          },
        });

        // L: Provider acceptance followed by DB finalization failure leaves job in processing (no duplicate auto-retry)
        const acceptFailJob = (
          await mainPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
             VALUES ($1,'whatsapp','lead','crestline_booking_confirmation_lead',$2,$3,$4,'Synth','{"variables":{"leadName":"S","eventDate":"D","eventTime":"T","venueOrMode":"V","joinUrl":"https://example.invalid"}}'::jsonb,'pending',0,3,NOW()) RETURNING id`,
            [`p41_jk_l:${RUN_ID}`, leadK.id, phK.phoneKey, phK.phone]
          )
        ).rows[0].id;
        pushUnique(tracker.jobIds, acceptFailJob);

        let acceptFailProviderCalls = 0;
        const wrappedRunner = {
          query: async (sql: string, params?: unknown[]) => {
            if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'accepted'/i.test(sql)) {
              throw new Error('SIMULATED_DB_FAIL_AFTER_ACCEPT');
            }
            return mainPool.query(sql, params);
          },
        };
        let finalizeErr: string | null = null;
        try {
          await dispatchPersistedOutboundJobById(acceptFailJob, {
            runner: wrappedRunner as never,
            getEnv: () => MOCK_ENV,
            sendWhatsAppNotification: async (req) => {
              acceptFailProviderCalls += 1;
              return makeOkResult('wanotifier', req.workflow);
            },
          });
        } catch (err) {
          finalizeErr = (err as Error).message;
        }
        // Subsequent cron must NOT re-send a job stuck in 'processing'
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.jobId === acceptFailJob) acceptFailProviderCalls += 1;
            return makeOkResult('wanotifier', req.workflow);
          },
        });
        const lAfter = (await observerPool.query<{ status: string }>('SELECT status FROM whatsapp_outbound_jobs WHERE id = $1', [acceptFailJob])).rows[0].status;

        return {
          passed:
            waCalls === 0 &&
            waAfterStop === 'suppressed' &&
            killRes.finalStatus === 'blocked_provider_unavailable' &&
            tgKillRes.finalStatus === 'blocked_provider_unavailable' &&
            finalizeErr === 'SIMULATED_DB_FAIL_AFTER_ACCEPT' &&
            acceptFailProviderCalls === 1 &&
            lAfter === 'processing',
          detail: {
            waAfterStop,
            waKillStatus: killRes.finalStatus,
            tgKillStatus: tgKillRes.finalStatus,
            acceptFailProviderCalls,
            statusAfterFinalizeFail: lAfter,
          },
        };
      }
    );

    // =========================================================================
    // 5. CAL.ID REMINDER QUERY FILTER MATRIX (6 cases)
    // =========================================================================
    await record(
      'CAL_REMINDER_FILTER_MATRIX',
      'Cal.id reminders exclude webinar_id IS NOT NULL, cancelled, past, and unscheduled rows while keeping valid Cal.id',
      async () => {
        const soonIso = new Date(Date.now() + 30 * 60_000).toISOString();
        const pastIso = new Date(Date.now() - 3600_000).toISOString();
        const bookedAtIso = new Date(Date.now() - 2 * 3600_000).toISOString();

        const validCal = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          calBookingUid: `cal_ok_${RUN_ID}`,
          appointmentStartAt: soonIso,
          webinarId: null,
        });
        const validWebinar = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          webinarId: `web_only_${RUN_ID}`,
          appointmentStartAt: null,
        });
        const inconsistentBoth = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          webinarId: `web_inc_${RUN_ID}`,
          appointmentStartAt: soonIso,
        });
        const cancelledCal = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          appointmentStartAt: soonIso,
          bookingCancelledAt: new Date().toISOString(),
        });
        const pastCal = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          appointmentStartAt: pastIso,
        });
        const unscheduledCal = await insertLead(mainPool, tracker, {
          phone: nextSynthPhone().phone,
          bookingStatus: 'booked',
          bookedAt: bookedAtIso,
          calBookingUid: `cal_unsched_${RUN_ID}`,
          appointmentStartAt: null,
          webinarId: null,
        });

        const calSentIds: number[] = [];
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 30_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.workflow === 'crestline_reminder_final_lead' && req.leadId) {
              calSentIds.push(req.leadId);
            }
            return makeOkResult('wanotifier', req.workflow);
          },
        });

        return {
          passed:
            calSentIds.includes(validCal.id) &&
            !calSentIds.includes(validWebinar.id) &&
            !calSentIds.includes(inconsistentBoth.id) &&
            !calSentIds.includes(cancelledCal.id) &&
            !calSentIds.includes(pastCal.id) &&
            !calSentIds.includes(unscheduledCal.id),
          detail: {
            calSentIds,
            validCalSent: calSentIds.includes(validCal.id),
            inconsistentBothExcluded: !calSentIds.includes(inconsistentBoth.id),
            webinarExcluded: !calSentIds.includes(validWebinar.id),
            cancelledExcluded: !calSentIds.includes(cancelledCal.id),
            pastExcluded: !calSentIds.includes(pastCal.id),
            unscheduledNoInventedReminder: !calSentIds.includes(unscheduledCal.id),
          },
        };
      }
    );

    // =========================================================================
    // 6. PHONE-LEVEL LIFECYCLE LOCKING CONCURRENCY MATRIX
    // =========================================================================
    await record(
      'LIFECYCLE_LOCK_CONCURRENCY_MATRIX',
      'Concurrent booking, reschedule, cancel, nudge, reconciliation & attendance respect phone lock cleanly',
      async () => {
        // 6a: Booking cancellation vs nudge scheduling
        const phC = nextSynthPhone();
        const leadC = await insertLead(mainPool, tracker, {
          phone: phC.phone,
          bookingStatus: 'booked',
          bookedAt: new Date().toISOString(),
          calBookingUid: `lock_c_${RUN_ID}`,
          appointmentStartAt: new Date(Date.now() + 86_400_000).toISOString(),
        });
        await Promise.all([
          cancelCalIdBookingAndReminders({ leadId: leadC.id, reason: 'concurrent_cancel' }, mainPool),
          scheduleLeadNudgeSequence(
            { id: leadC.id, name: 'Lock', phone: phC.phone, anchorAt: new Date(), whatsappOptIn: true },
            { runner: workerPool, env: MOCK_ENV }
          ),
        ]);
        const activeNudgesAfterCancel = await observerPool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM whatsapp_outbound_jobs
           WHERE phone_key = $1 AND workflow = ANY($2::text[]) AND status IN ('pending', 'failed_retryable')`,
          [phC.phoneKey, [...NUDGE_WORKFLOWS]]
        );

        // 6b: Pending webinar schedule reconciliation under phone lock (no lock held during fetchMeta)
        const phP = nextSynthPhone();
        const leadP = await insertLead(mainPool, tracker, {
          phone: phP.phone,
          downlineId: dlA.id,
          bookingStatus: 'booked',
          bookedAt: new Date().toISOString(),
          webinarId: `pend_${RUN_ID}`,
        });
        const wrP = (
          await mainPool.query<{ id: number }>(
            `INSERT INTO webinar_registrations (lead_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
             VALUES ($1, $2, 'Pending', NULL, 'https://webinar.gg/p', $3, $4, 'Pend', 'pending_schedule') RETURNING id`,
            [leadP.id, `pend_${RUN_ID}`, `pend_${RUN_ID}@example.com`, phP.phone]
          )
        ).rows[0].id;
        pushUnique(tracker.webinarRegIds, wrP);
        let lockHeldDuringFetch = false;
        const resolved = await reconcilePendingWebinarSchedules({
          runner: mainPool,
          getEnv: () => MOCK_ENV,
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
          fetchWebinarOccurrenceMetadata: async () => {
            const locks = await observerPool.query<{ c: string }>(
              `SELECT COUNT(*)::text AS c FROM pg_locks WHERE locktype = 'advisory' AND objid = hashtext($1)`,
              [phP.phoneKey]
            );
            lockHeldDuringFetch = Number(locks.rows[0]?.c ?? 0) > 0;
            return {
              webinarId: `pend_${RUN_ID}`,
              title: 'Resolved Pending',
              startUtc: new Date(Date.now() + 36 * 3600_000).toISOString(),
              timezone: 'Asia/Kolkata',
              url: 'https://webinar.gg/p',
            };
          },
        });

        // 6c: Concurrent lead capture vs Cal.id reschedule
        const phR = nextSynthPhone();
        const leadR = await insertLead(mainPool, tracker, {
          phone: phR.phone,
          downlineId: dlA.id,
          bookingStatus: 'booked',
          bookedAt: new Date().toISOString(),
          calBookingUid: `resched_lock_${RUN_ID}`,
          appointmentStartAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        });
        const capHandler = createLeadCaptureHandler({
          runner: workerPool,
          withTransaction: workerTx,
          findWhatsAppReferralByPhone: async () => null,
          findMatchingSponsorDownline: async () => null,
          getEnv: () => MOCK_ENV,
          disablePostCommitDispatch: true,
        });
        const capRes = makeMockRes();
        const reschedSid = nextSession('vs_resched');
        pushUnique(tracker.sessionIds, reschedSid);
        await Promise.all([
          rescheduleCalIdBookingAndReminders(
            {
              lead: { id: leadR.id, name: 'R', phone: phR.phone, whatsapp_opt_in: true },
              downlineId: dlA.id,
              calBookingUid: `resched_lock_${RUN_ID}`,
              newStartUtc: new Date(Date.now() + 72 * 3600_000).toISOString(),
              newJoinUrl: 'https://cal.id/r2',
            },
            {
              runner: mainPool,
              getEnv: () => MOCK_ENV,
              checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
              sendWhatsAppNotification: async (req) => makeOkResult('wanotifier', req.workflow),
              sendTelegramNotification: async (req) => makeOkResult('telegram', req.workflow),
            }
          ),
          capHandler(
            {
              headers: { 'user-agent': 'P0D41' },
              body: {
                session_id: reschedSid,
                full_name: 'R',
                age: 30,
                gender: 'Male',
                city: 'Mumbai',
                whatsapp_phone: phR.phone,
                whatsapp_opt_in: true,
              },
            } as unknown as Request,
            capRes.res
          ),
        ]);
        const nudgesAfterResched = await observerPool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM whatsapp_outbound_jobs
           WHERE phone_key = $1 AND workflow = ANY($2::text[]) AND status IN ('pending', 'failed_retryable')`,
          [phR.phoneKey, [...NUDGE_WORKFLOWS]]
        );

        // 6d: Webinar attendance webhook acquires deterministic lock and promotes status
        const attHandler = createWebinarWebhookHandler({
          getWebhookSecret: () => '',
          isProduction: () => false,
          getToken: () => 'synth-token',
          queryFn: (t, p) => mainPool.query(t, p) as never,
          withTransactionFn: mainTx as never,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({ attendees: [{ email: `pend_${RUN_ID}@example.com`, watchDurationSeconds: 600 }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )) as typeof fetch,
        });
        const attRes = makeMockRes();
        await attHandler(
          {
            headers: { 'x-webinar-event': 'webinar.attendance.ready' },
            body: Buffer.from(JSON.stringify({ event: 'webinar.attendance.ready', webinarId: `pend_${RUN_ID}` })),
          } as unknown as Request,
          attRes.res
        );
        const leadPAfterAtt = (await observerPool.query<{ booking_status: string }>('SELECT booking_status FROM leads WHERE id = $1', [leadP.id])).rows[0].booking_status;

        // 6e: Concurrent admin status change ('booked') vs lead capture (manual lock test)
        const phA = nextSynthPhone();
        const leadA = await insertLead(mainPool, tracker, { phone: phA.phone, bookingStatus: 'lead' });
        const adminCapRes = makeMockRes();
        const adminSid = nextSession('vs_admin');
        pushUnique(tracker.sessionIds, adminSid);
        await Promise.all([
          mainTx(async (c) => {
            const pk = await acquirePhoneLifecycleLock(c, phA.phone);
            await c.query(`UPDATE leads SET booking_status = 'booked', booked_at = NOW()::text WHERE id = $1`, [leadA.id]);
            await cancelPendingLeadNudges(leadA.id, 'admin_status_booked', c, pk, { lockAlreadyHeld: true });
          }),
          capHandler(
            {
              headers: { 'user-agent': 'P0D41' },
              body: {
                session_id: adminSid,
                full_name: 'AdminRace',
                age: 30,
                gender: 'Male',
                city: 'Mumbai',
                whatsapp_phone: phA.phone,
                whatsapp_opt_in: true,
              },
            } as unknown as Request,
            adminCapRes.res
          ),
        ]);
        const nudgesAfterAdmin = await observerPool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM whatsapp_outbound_jobs
           WHERE phone_key = $1 AND workflow = ANY($2::text[]) AND status IN ('pending', 'failed_retryable')`,
          [phA.phoneKey, [...NUDGE_WORKFLOWS]]
        );

        return {
          passed:
            Number(activeNudgesAfterCancel.rows[0].c) === 0 &&
            resolved === 1 &&
            lockHeldDuringFetch === false &&
            Number(nudgesAfterResched.rows[0].c) === 0 &&
            leadPAfterAtt === 'attended' &&
            Number(nudgesAfterAdmin.rows[0].c) === 0,
          detail: {
            activeNudgesAfterCancel: Number(activeNudgesAfterCancel.rows[0].c),
            pendingScheduleResolved: resolved,
            lockHeldDuringFetch,
            nudgesAfterResched: Number(nudgesAfterResched.rows[0].c),
            leadPAfterAtt,
            nudgesAfterAdmin: Number(nudgesAfterAdmin.rows[0].c),
          },
        };
      }
    );

    // =========================================================================
    // 7. L3 6-SUBMISSION BURST PERFORMANCE BENCHMARK (3 independent bursts)
    // =========================================================================
    await record(
      'L3_PERFORMANCE_BENCHMARK_3_BURSTS',
      '3x six-submission bursts (with sponsor DL durable job in tx) retain 0 duplicates and healthy latency',
      async () => {
        const bursts: Array<{
          burst: number;
          sponsored: boolean;
          initialSuccess: number;
          deduplicated: number;
          retryable503: number;
          retrySuccess: number;
          leadCount: number;
          dlAlertJobCount: number;
          avgTxMs: number;
          maxTxMs: number;
          avgLockHoldMs: number;
          avgQueriesInTx: number;
        }> = [];

        for (let b = 1; b <= 3; b += 1) {
          const ph = nextSynthPhone();
          pushUnique(tracker.phoneKeys, ph.phoneKey);
          const sid = nextSession(`perf_b${b}`);
          pushUnique(tracker.sessionIds, sid);
          const metrics: LeadCaptureTxMetrics[] = [];

          const handler = createLeadCaptureHandler({
            runner: mainPool,
            withTransaction: mainTx,
            findWhatsAppReferralByPhone: async () => null,
            findMatchingSponsorDownline: async () => dlA,
            checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_ENV),
            getEnv: () => MOCK_ENV,
            disablePostCommitDispatch: true,
            onMetrics: (m) => metrics.push(m),
          });

          const sendOne = async () => {
            const mr = makeMockRes();
            await handler(
              {
                headers: { 'user-agent': 'P0D41Perf' },
                body: {
                  session_id: sid,
                  full_name: `Perf Burst ${b}`,
                  age: 30,
                  gender: 'Male',
                  city: 'Mumbai',
                  whatsapp_phone: ph.phone,
                  sponsor_id: dlA.sponsor_code,
                  whatsapp_opt_in: true,
                },
              } as unknown as Request,
              mr.res
            );
            return mr.get();
          };

          const outcomes = await Promise.all(Array.from({ length: 6 }, () => sendOne()));
          const initialSuccess = outcomes.filter((o) => o.statusCode === 200 || o.statusCode === 201).length;
          const deduplicated = outcomes.filter((o) => o.body?.deduplicated === true).length;
          const retryable503 = outcomes.filter((o) => o.statusCode === 503).length;
          let retrySuccess = 0;
          for (let r = 0; r < retryable503; r += 1) {
            const ro = await sendOne();
            if (ro.statusCode === 200 || ro.statusCode === 201) retrySuccess += 1;
          }

          const leadRows = await observerPool.query<{ id: number }>('SELECT id FROM leads WHERE session_id = $1', [sid]);
          for (const lr of leadRows.rows) pushUnique(tracker.leadIds, lr.id);
          const dlJobs = await observerPool.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM whatsapp_outbound_jobs WHERE lead_id = ANY($1::int[]) AND workflow = 'downline_lead_alert'`,
            [leadRows.rows.map((r) => r.id)]
          );

          const avg = (arr: number[]) => (arr.length ? Math.round(arr.reduce((a, c) => a + c, 0) / arr.length) : 0);
          bursts.push({
            burst: b,
            sponsored: true,
            initialSuccess,
            deduplicated,
            retryable503,
            retrySuccess,
            leadCount: leadRows.rows.length,
            dlAlertJobCount: Number(dlJobs.rows[0].c),
            avgTxMs: avg(metrics.map((m) => m.txDurationMs)),
            maxTxMs: Math.max(0, ...metrics.map((m) => m.txDurationMs)),
            avgLockHoldMs: avg(metrics.map((m) => m.lockHoldMs)),
            avgQueriesInTx: Number((metrics.reduce((a, m) => a + m.queriesInTx, 0) / Math.max(1, metrics.length)).toFixed(2)),
          });
        }

        const allClean = bursts.every(
          (b) =>
            b.initialSuccess + b.retrySuccess === 6 &&
            b.leadCount === 1 &&
            b.dlAlertJobCount === 1
        );

        return {
          passed: allClean,
          detail: { bursts },
        };
      }
    );
  } finally {
    const cleanupDetails: Record<string, unknown> = {};
    try {
      // Collect all synthetic rows by exact tracker IDs/phoneKeys/sessionIds
      if (tracker.phoneKeys.length > 0 || tracker.leadIds.length > 0 || tracker.downlineIds.length > 0) {
        const extraLeads = await observerPool.query<{ id: number }>(
          `SELECT id FROM leads WHERE session_id = ANY($1::text[]) OR right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ANY($2::text[])`,
          [tracker.sessionIds, tracker.phoneKeys]
        );
        for (const r of extraLeads.rows) pushUnique(tracker.leadIds, r.id);

        const extraRegs = await observerPool.query<{ id: number }>(
          `SELECT id FROM webinar_registrations WHERE lead_id = ANY($1::int[]) OR right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ANY($2::text[])`,
          [tracker.leadIds, tracker.phoneKeys]
        );
        for (const r of extraRegs.rows) pushUnique(tracker.webinarRegIds, r.id);

        const extraLogs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_message_logs WHERE lead_id = ANY($1::int[]) OR phone_key = ANY($2::text[]) OR downline_id = ANY($3::int[])`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds]
        );
        for (const r of extraLogs.rows) pushUnique(tracker.logIds, r.id);

        const extraJobs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_outbound_jobs WHERE lead_id = ANY($1::int[]) OR phone_key = ANY($2::text[]) OR downline_id = ANY($3::int[]) OR webinar_registration_id = ANY($4::int[])`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds, tracker.webinarRegIds]
        );
        for (const r of extraJobs.rows) pushUnique(tracker.jobIds, r.id);
      }

      if (tracker.logIds.length > 0) cleanupDetails.deletedMessageLogs = (await observerPool.query('DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])', [tracker.logIds])).rowCount ?? 0;
      if (tracker.jobIds.length > 0) cleanupDetails.deletedJobs = (await observerPool.query('DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])', [tracker.jobIds])).rowCount ?? 0;
      if (tracker.webinarRegIds.length > 0) cleanupDetails.deletedWebinarRegs = (await observerPool.query('DELETE FROM webinar_registrations WHERE id = ANY($1::int[])', [tracker.webinarRegIds])).rowCount ?? 0;
      if (tracker.sessionIds.length > 0 || tracker.leadIds.length > 0) {
        cleanupDetails.deletedTelemetry = (await observerPool.query('DELETE FROM telemetry_events WHERE session_id = ANY($1::text[]) OR lead_id = ANY($2::int[])', [tracker.sessionIds, tracker.leadIds])).rowCount ?? 0;
      }
      if (tracker.leadIds.length > 0) cleanupDetails.deletedLeads = (await observerPool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [tracker.leadIds])).rowCount ?? 0;
      if (tracker.sessionIds.length > 0) cleanupDetails.deletedSessions = (await observerPool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [tracker.sessionIds])).rowCount ?? 0;
      if (tracker.phoneKeys.length > 0) {
        cleanupDetails.deletedWebhookEvents = (await observerPool.query(`DELETE FROM webhook_events WHERE provider = ANY($1::text[]) AND (phone_key = ANY($2::text[]) OR delivery_id LIKE $3 OR ref_id LIKE $3)`, [['cal_id', 'webinar_gg_op'], tracker.phoneKeys, `%${RUN_ID}%`])).rowCount ?? 0;
        cleanupDetails.deletedConsents = (await observerPool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys])).rowCount ?? 0;
        cleanupDetails.deletedOptOuts = (await observerPool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys])).rowCount ?? 0;
      }
      if (tracker.tgAccountIds.length > 0) cleanupDetails.deletedTgAccounts = (await observerPool.query('DELETE FROM dl_telegram_accounts WHERE id = ANY($1::int[])', [tracker.tgAccountIds])).rowCount ?? 0;
      if (tracker.downlineIds.length > 0) cleanupDetails.deletedDownlines = (await observerPool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [tracker.downlineIds])).rowCount ?? 0;

      await mainPool.end().catch(() => {});
      await workerPool.end().catch(() => {});

      const postBaseline = await verifyP0dDatabaseBaseline(observerPool, {
        phase: 'postcleanup',
        identity,
      });
      const locksRes = await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM pg_locks WHERE locktype = 'advisory'`);
      const txRes = await observerPool.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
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
      cleanupDetails.remainingAdvisoryLocks = Number(locksRes.rows[0]?.c ?? 0);
      cleanupDetails.remainingOpenTransactions = Number(txRes.rows[0]?.c ?? 0);
    } catch (err) {
      cleanupDetails.cleanupError = redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl);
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
        cleanupSummary,
      },
      null,
      2
    )
  );
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[P0-D.4.1] FAILED: ${redactP0dSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
});
