import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { createCronExecutionBudget } from '../server/cronBudget.ts';
import { runWhatsAppCronCycle } from '../server/cronJobs.ts';
import {
  clearWhatsAppOptOut,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  normalizePhoneKey,
  type QueryRunner,
  recordLeadConsentAtCapture,
  recordWhatsAppOptOut,
  resolveLeadBookingRouting,
  validateAndNormalizeIndianMobile,
  WHATSAPP_CONSENT_SOURCE,
  WHATSAPP_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION,
} from '../server/db.ts';
import { createLeadCaptureHandler } from '../server/leadCapture.ts';
import {
  enqueueAndDispatchWhatsAppJob,
  type TelegramSendRequest,
} from '../server/notificationJobs.ts';
import {
  buildActiveCalBookingSql,
  buildActiveWebinarRegistrationSql,
  buildNormalizedPhoneSql,
  cancelCalIdBookingAndReminders,
  cancelPendingLeadNudges,
  cancelWebinarRegistrationAndReminders,
  handlePostBookingNotifications,
  NUDGE_WORKFLOWS,
  scheduleLeadNudgeSequence,
} from '../server/notificationScheduler.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  createP0dAuthorizedClient,
  createP0dAuthorizedPool,
} from '../server/p0dIntegrationMode.ts';
import {
  loadP0dConnectionUrlFromFile,
  P0D_ENV_FILE_NAME,
  redactP0dSecrets,
  validateP0dDatabaseConfig,
} from '../server/p0dIntegrationRunner.ts';
import { EXPECTED_APPLICATION_TABLE_NAMES } from '../server/p0dSchemaExpectations.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.3 real PostgreSQL integration test harness for:
 * - Concurrent lead capture (sequential, 2x, 6x, different sessions, phone formats,
 *   missing session_id, different phones)
 * - Sponsor attribution integrity & cross-sponsor alert isolation
 * - Approved Option C journey lifecycle policies (24h/72h reuse, pending_schedule >7d,
 *   unscheduled Cal.id >7d, incomplete bookings, past/cancelled/reverted/terminal)
 * - Booking-vs-capture and dispatch concurrency (mid-cycle booking between select &
 *   final pre-dispatch check, no lock/tx held during provider call, status preservation)
 * - Consent & Meta 131049 safeguards (omitted, withdrawal, STOP, auditable reconsent,
 *   same/diff session, >72h unresolved 131049, utility confirmation unaffected)
 * - Advisory lock contention, 3000ms lock_timeout (55P03), rollback & recovery
 * - SQL query plans (EXPLAIN ANALYZE on real Neon PostgreSQL)
 *
 * Strictly isolated:
 * - NO `dotenv/config` import.
 * - NO `getPool()` / `getCronPool()` calls.
 * - NO external HTTP calls (blocks `globalThis.fetch` unconditionally).
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 */

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = (() => {
  const byteVal = crypto.randomBytes(2).readUInt16BE(0) % 900;
  return `9${String(100 + byteVal).padStart(3, '0')}`;
})();

let phoneCounter = 0;
function nextSynthPhone(label?: string): { phone: string; phoneKey: string; label: string } {
  phoneCounter += 1;
  const national = `${RUN_NUM_PREFIX}${String(phoneCounter).padStart(6, '0')}`;
  const checked = validateAndNormalizeIndianMobile(national);
  if (!checked.valid) {
    throw new Error(`Synthetic phone generation invalid: ${label ?? phoneCounter}`);
  }
  return {
    phone: checked.phoneKey,
    phoneKey: checked.phoneKey,
    label: label ?? `synth_phone_${phoneCounter}`,
  };
}

let sessionCounter = 0;
function nextSynthSession(tag: string): string {
  sessionCounter += 1;
  return `p0d3_${RUN_ID}_${tag}_${sessionCounter}`;
}

// Defense-in-depth: block all outbound fetch() calls unconditionally.
globalThis.fetch = (async () => {
  throw new Error('P0-D.3 safety guard: outbound HTTP fetch() is strictly prohibited.');
}) as typeof fetch;

interface CheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: Record<string, unknown>;
  error?: string;
}

interface MockHttpOutcome {
  statusCode: number;
  body: Record<string, unknown> | null;
}

function createMockReqRes(body: Record<string, unknown>): {
  req: Request;
  res: Response;
  getOutcome: () => MockHttpOutcome;
} {
  let statusCode = 200;
  let respBody: Record<string, unknown> | null = null;
  const req = {
    body,
    headers: { 'user-agent': 'Mozilla/5.0 P0D3-Integration-Test' },
  } as unknown as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      respBody = payload;
      return res;
    },
  } as unknown as Response;
  return { req, res, getOutcome: () => ({ statusCode, body: respBody }) };
}

function createBarrier(count: number): { wait: () => Promise<void> } {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    wait: async () => {
      arrived += 1;
      if (arrived >= count) {
        release();
      }
      await gate;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

async function runPoolTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error on broken connection
    }
    throw err;
  } finally {
    client.release();
  }
}

function makeAcceptedWhatsAppResult(workflow: string, providerMessageId: string): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider: 'wanotifier',
    workflow: workflow as WhatsAppSendResult['workflow'],
    recipientPhone: null,
    httpStatus: 200,
    providerMessageId,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

function makeAcceptedTelegramResult(workflow: string, providerMessageId: string): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider: 'telegram',
    workflow: workflow as WhatsAppSendResult['workflow'],
    recipientPhone: null,
    httpStatus: 200,
    providerMessageId,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

interface FixtureTracker {
  downlineIds: number[];
  leadIds: number[];
  sessionIds: string[];
  webinarRegIds: number[];
  jobIds: number[];
  jobKeys: string[];
  logIds: number[];
  phoneKeys: string[];
  appMetaCreatedLastAssigned: boolean;
}

function createFixtureTracker(): FixtureTracker {
  return {
    downlineIds: [],
    leadIds: [],
    sessionIds: [],
    webinarRegIds: [],
    jobIds: [],
    jobKeys: [],
    logIds: [],
    phoneKeys: [],
    appMetaCreatedLastAssigned: false,
  };
}

function trackPhone(tracker: FixtureTracker, phoneKey: string): void {
  if (phoneKey && !tracker.phoneKeys.includes(phoneKey)) {
    tracker.phoneKeys.push(phoneKey);
  }
}

function trackSession(tracker: FixtureTracker, sessionId: string): void {
  if (sessionId && !tracker.sessionIds.includes(sessionId)) {
    tracker.sessionIds.push(sessionId);
  }
}

function trackLead(tracker: FixtureTracker, leadId: number | null | undefined): void {
  if (typeof leadId === 'number' && leadId > 0 && !tracker.leadIds.includes(leadId)) {
    tracker.leadIds.push(leadId);
  }
}

function trackWebinarReg(tracker: FixtureTracker, id: number | null | undefined): void {
  if (typeof id === 'number' && id > 0 && !tracker.webinarRegIds.includes(id)) {
    tracker.webinarRegIds.push(id);
  }
}

function trackJob(tracker: FixtureTracker, id: number | null | undefined): void {
  if (typeof id === 'number' && id > 0 && !tracker.jobIds.includes(id)) {
    tracker.jobIds.push(id);
  }
}

function trackLog(tracker: FixtureTracker, id: number | null | undefined): void {
  if (typeof id === 'number' && id > 0 && !tracker.logIds.includes(id)) {
    tracker.logIds.push(id);
  }
}

function makeLeadBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    full_name: 'Synth Prospect',
    age: 30,
    gender: 'Male',
    city: 'Mumbai',
    whatsapp_opt_in: true,
    whatsapp_consent_source: WHATSAPP_CONSENT_SOURCE,
    whatsapp_consent_version: WHATSAPP_CONSENT_VERSION,
    whatsapp_consent_text: WHATSAPP_CONSENT_TEXT,
    utm_source: 'p0d3',
    utm_campaign: `run_${RUN_ID}`,
    utm_content: 'integration',
    ...overrides,
  };
}

function buildLeadHarness(
  pool: Pool,
  tracker: FixtureTracker,
  opts: {
    txWrapper?: <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T>;
    recordConsentOverride?: typeof recordLeadConsentAtCapture;
    onDlAlert?: (req: TelegramSendRequest) => void;
    beforeTxCommitBarrier?: () => Promise<void>;
    whatsappEnabled?: boolean;
    dlTelegramAllowed?: boolean;
  } = {}
) {
  const pendingBg: Array<Promise<unknown>> = [];
  const dlAlerts: Array<{ downlineId: number | null; leadId: number | null; jobKey: string | null }> = [];
  const waEnabled = opts.whatsappEnabled ?? true;
  const dlAllowed = opts.dlTelegramAllowed ?? true;

  const handler = createLeadCaptureHandler({
    runner: pool,
    findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, pool),
    findMatchingSponsorDownline: (sponsorId, referralPhone) =>
      findMatchingSponsorDownline(sponsorId, referralPhone, pool),
    recordConsent: opts.recordConsentOverride ?? recordLeadConsentAtCapture,
    withTransaction:
      opts.txWrapper ??
      (async (fn) => {
        if (opts.beforeTxCommitBarrier) {
          await opts.beforeTxCommitBarrier();
        }
        return runPoolTx(pool, (client) => fn(client));
      }),
    scheduleNudges: (lead) => {
      const p = scheduleLeadNudgeSequence(lead, {
        runner: pool,
        env: { WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: waEnabled ? 'true' : 'false' },
      });
      pendingBg.push(p);
      return p;
    },
    checkDownlineTelegramEligible: async () =>
      dlAllowed
        ? { allowed: true, reasonCode: null, reasonMessage: null }
        : {
            allowed: false,
            reasonCode: 'TELEGRAM_NOT_CONFIGURED',
            reasonMessage: 'Synthetic mock: Telegram unconfigured.',
          },
    dispatchJob: async (input, jobDeps) => {
      const p = enqueueAndDispatchWhatsAppJob(input, {
        runner: pool,
        sendTelegramNotification: async (req) => {
          dlAlerts.push({
            downlineId: req.downlineId,
            leadId: req.leadId ?? null,
            jobKey: req.jobKey ?? null,
          });
          opts.onDlAlert?.(req);
          return makeAcceptedTelegramResult(req.workflow, `tg_mock_${req.leadId}_${req.downlineId}`);
        },
        ...jobDeps,
      });
      pendingBg.push(p);
      return p;
    },
    sendTelegramNotification: async (req) => {
      dlAlerts.push({
        downlineId: req.downlineId,
        leadId: req.leadId ?? null,
        jobKey: req.jobKey ?? null,
      });
      return makeAcceptedTelegramResult(req.workflow, `tg_mock_${req.leadId}_${req.downlineId}`);
    },
  });

  const submit = async (payload: Record<string, unknown>) => {
    if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
      trackSession(tracker, payload.session_id.trim());
    }
    const { req, res, getOutcome } = createMockReqRes(payload);
    await handler(req, res);
    await Promise.allSettled(pendingBg);
    const out = getOutcome();
    const leadId = typeof out.body?.lead_id === 'number' ? out.body.lead_id : null;
    trackLead(tracker, leadId);
    return out;
  };

  const submitRaw = async (payload: Record<string, unknown>) => {
    if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
      trackSession(tracker, payload.session_id.trim());
    }
    const { req, res, getOutcome } = createMockReqRes(payload);
    await handler(req, res);
    const out = getOutcome();
    const leadId = typeof out.body?.lead_id === 'number' ? out.body.lead_id : null;
    trackLead(tracker, leadId);
    return out;
  };

  const flushBg = async () => {
    await Promise.allSettled(pendingBg);
  };

  return { handler, submit, submitRaw, flushBg, dlAlerts };
}

async function queryCountByLeadIds(
  pool: Pool,
  table: 'whatsapp_outbound_jobs' | 'telemetry_events',
  leadIds: number[]
): Promise<number> {
  if (leadIds.length === 0) return 0;
  const res = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM ${table} WHERE lead_id = ANY($1::int[])`,
    [leadIds]
  );
  return Number(res.rows[0]?.c ?? 0);
}

async function getJobsForPhone(
  pool: Pool,
  phoneKey: string
): Promise<
  Array<{
    id: number;
    job_key: string;
    workflow: string;
    lead_id: number | null;
    downline_id: number | null;
    status: string;
    last_error_code: string | null;
    cancel_reason: string | null;
    attempts: number;
  }>
> {
  const res = await pool.query(
    `SELECT id, job_key, workflow, lead_id, downline_id, status, last_error_code, cancel_reason, attempts
     FROM whatsapp_outbound_jobs
     WHERE phone_key = $1
        OR lead_id IN (SELECT id FROM leads WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1)
     ORDER BY id ASC`,
    [phoneKey]
  );
  return res.rows;
}

async function insertSynthDownline(
  pool: Pool,
  tracker: FixtureTracker,
  spec: {
    slotNumber: number;
    sponsorCode: string;
    memberId: string;
    memberName: string;
    phone: string;
    city: string;
    isActive: boolean;
  }
): Promise<{
  id: number;
  slot_number: number;
  sponsor_code: string;
  member_id: string;
}> {
  const now = new Date().toISOString();
  const res = await pool.query<{
    id: number;
    slot_number: number;
    sponsor_code: string;
    member_id: string;
  }>(
    `INSERT INTO downlines (
      slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
    RETURNING id, slot_number, sponsor_code, member_id`,
    [
      spec.slotNumber,
      spec.sponsorCode,
      spec.memberId,
      spec.memberName,
      spec.phone,
      spec.city,
      spec.isActive,
      now,
    ]
  );
  const row = res.rows[0];
  tracker.downlineIds.push(row.id);
  return row;
}

async function runCronForTest(
  pool: Pool,
  opts: {
    nowMs?: number;
    whatsappEnabled?: boolean;
    totalBudgetMs?: number;
    onWhatsAppSend?: (req: Parameters<typeof import('../server/whatsapp.ts').sendWhatsAppNotification>[0]) => Promise<WhatsAppSendResult>;
    queryInterceptor?: <T extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: unknown[],
      exec?: () => Promise<QueryResult<T>>
    ) => Promise<QueryResult<T>>;
  } = {}
) {
  const waCalls: Array<{ workflow: string; leadId: number | null; jobId: number | null; jobKey: string | null }> = [];
  const wrappedRunner: QueryRunner = opts.queryInterceptor
    ? {
        query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) =>
          opts.queryInterceptor!<T>(text, values, () => pool.query<T>(text, values)),
      }
    : pool;

  const summary = await runWhatsAppCronCycle({
    runner: wrappedRunner,
    getNowMs: () => opts.nowMs ?? Date.now(),
    getEnv: () => ({
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: (opts.whatsappEnabled ?? true) ? 'true' : 'false',
    }),
    budget: createCronExecutionBudget({ totalBudgetMs: opts.totalBudgetMs ?? 45_000 }),
    sendWhatsAppNotification: async (req) => {
      waCalls.push({
        workflow: req.workflow,
        leadId: req.leadId ?? null,
        jobId: req.jobId ?? null,
        jobKey: req.jobKey ?? null,
      });
      if (opts.onWhatsAppSend) {
        return opts.onWhatsAppSend(req);
      }
      return makeAcceptedWhatsAppResult(req.workflow, `wa_mock_${Date.now()}_${waCalls.length}`);
    },
    sendTelegramNotification: async (req) =>
      makeAcceptedTelegramResult(req.workflow, `tg_mock_${Date.now()}`),
    checkDownlineTelegramEligible: async () => ({
      allowed: false,
      reasonCode: 'TELEGRAM_NOT_CONFIGURED',
      reasonMessage: 'Synthetic mock: Telegram unconfigured.',
    }),
  });

  return { summary, waCalls };
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);

  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  console.log(
    `[P0-D.3] Authorized target branch=${identity.branch} endpoint=${identity.endpointId} db=${identity.database} runId=${RUN_ID}`
  );

  // Separate real pools to guarantee independent PostgreSQL sessions for concurrency tests.
  const { pool: mainPool } = createP0dAuthorizedPool(rawUrl, {
    max: 10,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  const { pool: bookingPool } = createP0dAuthorizedPool(rawUrl, {
    max: 4,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  const { pool: observerPool } = createP0dAuthorizedPool(rawUrl, {
    max: 2,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  const tracker = createFixtureTracker();
  const results: CheckResult[] = [];
  let cleanupSummary: Record<string, unknown> = {};

  const recordCheck = async (
    id: string,
    title: string,
    fn: () => Promise<{ passed: boolean; detail: Record<string, unknown> }>
  ) => {
    const start = performance.now();
    try {
      const outcome = await fn();
      results.push({
        id,
        title,
        passed: outcome.passed,
        durationMs: Math.round(performance.now() - start),
        detail: outcome.detail,
      });
    } catch (err) {
      results.push({
        id,
        title,
        passed: false,
        durationMs: Math.round(performance.now() - start),
        detail: {},
        error: redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl),
      });
    }
  };

  try {
    // Check baseline: confirm all 23 tables start empty before inserting fixtures.
    const preNonEmpty: Array<{ table: string; rowCount: number }> = [];
    for (const table of EXPECTED_APPLICATION_TABLE_NAMES) {
      const cnt = await observerPool.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM "public"."${table}"`
      );
      const n = Number(cnt.rows[0]?.c ?? 0);
      if (n > 0) preNonEmpty.push({ table, rowCount: n });
    }
    if (preNonEmpty.length > 0) {
      throw new Error(
        `Pre-flight failed: database is not empty (${JSON.stringify(preNonEmpty)}). Refusing to run.`
      );
    }

    // Track whether app_meta.last_assigned_slot existed before test
    const preMeta = await observerPool.query(
      "SELECT 1 FROM app_meta WHERE key = 'last_assigned_slot' LIMIT 1"
    );
    tracker.appMetaCreatedLastAssigned = (preMeta.rowCount ?? 0) === 0;

    // Seed synthetic downlines (never real partner info)
    const dlAPhone = nextSynthPhone('dl_a');
    const dlBPhone = nextSynthPhone('dl_b');
    const dlCPhone = nextSynthPhone('dl_c_inactive');
    const dlA = await insertSynthDownline(mainPool, tracker, {
      slotNumber: 901,
      sponsorCode: `P0D3A${RUN_ID.toUpperCase()}`,
      memberId: `910000000901`,
      memberName: 'Synth Leader A',
      phone: dlAPhone.phone,
      city: 'Mumbai',
      isActive: true,
    });
    const dlB = await insertSynthDownline(mainPool, tracker, {
      slotNumber: 902,
      sponsorCode: `P0D3B${RUN_ID.toUpperCase()}`,
      memberId: `910000000902`,
      memberName: 'Synth Leader B',
      phone: dlBPhone.phone,
      city: 'Delhi',
      isActive: true,
    });
    const dlC = await insertSynthDownline(mainPool, tracker, {
      slotNumber: 903,
      sponsorCode: `P0D3C${RUN_ID.toUpperCase()}`,
      memberId: `910000000903`,
      memberName: 'Synth Leader C Inactive',
      phone: dlCPhone.phone,
      city: 'Pune',
      isActive: false,
    });

    // =========================================================================
    // GROUP 1: Concurrent Lead Capture (L1-L7)
    // =========================================================================

    await recordCheck(
      'L1_sequential_same_session_same_phone',
      'Sequential repeated submission (same session & phone) reuses lead, anchor, nudges & DL alert',
      async () => {
        const ph = nextSynthPhone('L1');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('L1');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code }));
        const r2 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code }));

        const leadsRes = await observerPool.query<{ id: number; nudge_anchor_at: Date }>(
          `SELECT id, nudge_anchor_at FROM leads WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1 ORDER BY id`,
          [ph.phoneKey]
        );
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));
        const dlAlertJobs = jobs.filter((j) => j.workflow === 'downline_lead_alert');

        return {
          passed:
            r1.statusCode === 201 &&
            r1.body?.deduplicated === false &&
            r2.statusCode === 200 &&
            r2.body?.deduplicated === true &&
            r1.body?.lead_id === r2.body?.lead_id &&
            leadsRes.rows.length === 1 &&
            nudgeJobs.length === 3 &&
            dlAlertJobs.length === 1 &&
            h.dlAlerts.length === 1,
          detail: {
            r1Status: r1.statusCode,
            r2Status: r2.statusCode,
            r1Dedup: r1.body?.deduplicated,
            r2Dedup: r2.body?.deduplicated,
            sameLeadId: r1.body?.lead_id === r2.body?.lead_id,
            leadRowCount: leadsRes.rows.length,
            nudgeJobCount: nudgeJobs.length,
            dlAlertJobCount: dlAlertJobs.length,
            dlAlertSendCalls: h.dlAlerts.length,
          },
        };
      }
    );

    await recordCheck(
      'L2_concurrent_two_same_session_same_phone',
      'Two simultaneous submissions (same session & phone) serialize cleanly to 1 lead & 1 nudge sequence',
      async () => {
        const ph = nextSynthPhone('L2');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('L2');
        const barrier = createBarrier(2);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const [r1, r2] = await Promise.all([
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code })),
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code })),
        ]);
        await h.flushBg();

        const leadsRes = await observerPool.query<{ id: number }>(
          `SELECT id FROM leads WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1`,
          [ph.phoneKey]
        );
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));
        const dlAlertJobs = jobs.filter((j) => j.workflow === 'downline_lead_alert');
        const createdCount = [r1, r2].filter((r) => r.statusCode === 201 && r.body?.deduplicated === false).length;
        const dedupCount = [r1, r2].filter((r) => r.statusCode === 200 && r.body?.deduplicated === true).length;

        return {
          passed:
            createdCount === 1 &&
            dedupCount === 1 &&
            r1.body?.lead_id === r2.body?.lead_id &&
            leadsRes.rows.length === 1 &&
            nudgeJobs.length === 3 &&
            dlAlertJobs.length === 1,
          detail: {
            createdCount,
            dedupCount,
            sameLeadId: r1.body?.lead_id === r2.body?.lead_id,
            leadRowCount: leadsRes.rows.length,
            nudgeJobCount: nudgeJobs.length,
            dlAlertJobCount: dlAlertJobs.length,
          },
        };
      }
    );

    await recordCheck(
      'L3_concurrent_six_same_session_same_phone',
      'Six concurrent submissions (same session & phone) produce 1 lead, 3 nudges & 1 DL alert',
      async () => {
        const ph = nextSynthPhone('L3');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('L3');
        const concurrency = 6;
        const barrier = createBarrier(concurrency);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const outcomes = await Promise.all(
          Array.from({ length: concurrency }, () => {
            const t0 = performance.now();
            return h
              .submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code }))
              .then(
                (r) => ({ ok: true as const, r, code: null as string | null, elapsedMs: Math.round(performance.now() - t0) }),
                (err) => ({ ok: false as const, r: null, code: extractSqlState(err), elapsedMs: Math.round(performance.now() - t0) })
              );
          })
        );
        await h.flushBg();

        const succeeded = outcomes.filter((o) => o.ok).map((o) => o.r!);
        const lockTimeouts = outcomes.filter((o) => !o.ok && o.code === '55P03').length;
        const otherErrors = outcomes.filter((o) => !o.ok && o.code !== '55P03').map((o) => o.code);
        const leadIds = new Set(succeeded.map((r) => r.body?.lead_id));
        const createdCount = succeeded.filter((r) => r.statusCode === 201 && r.body?.deduplicated === false).length;
        const dedupCount = succeeded.filter((r) => r.statusCode === 200 && r.body?.deduplicated === true).length;
        const leadsRes = await observerPool.query<{ id: number }>(
          `SELECT id FROM leads WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1`,
          [ph.phoneKey]
        );
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));
        const dlAlertJobs = jobs.filter((j) => j.workflow === 'downline_lead_alert');

        return {
          passed:
            createdCount === 1 &&
            dedupCount === concurrency - 1 &&
            lockTimeouts === 0 &&
            otherErrors.length === 0 &&
            leadIds.size === 1 &&
            leadsRes.rows.length === 1 &&
            nudgeJobs.length === 3 &&
            dlAlertJobs.length === 1,
          detail: {
            concurrency,
            createdCount,
            dedupCount,
            lockTimeout55p03Count: lockTimeouts,
            otherErrors,
            maxElapsedMs: Math.max(...outcomes.map((o) => o.elapsedMs)),
            minElapsedMs: Math.min(...outcomes.map((o) => o.elapsedMs)),
            uniqueReturnedLeadIds: leadIds.size,
            leadRowCount: leadsRes.rows.length,
            nudgeJobCount: nudgeJobs.length,
            dlAlertJobCount: dlAlertJobs.length,
            integrityPreservedDespiteTimeouts:
              otherErrors.length === 0 &&
              createdCount === 1 &&
              leadIds.size === 1 &&
              leadsRes.rows.length === 1 &&
              nudgeJobs.length === 3 &&
              dlAlertJobs.length === 1,
          },
        };
      }
    );

    await recordCheck(
      'L4_concurrent_different_sessions_same_phone',
      'Concurrent different-session submissions isolate leads, preserve anchor & allow only 1 active nudge sequence',
      async () => {
        const ph = nextSynthPhone('L4');
        trackPhone(tracker, ph.phoneKey);
        const barrier = createBarrier(3);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const sids = [nextSynthSession('L4a'), nextSynthSession('L4b'), nextSynthSession('L4c')];
        const outcomes = await Promise.all(
          sids.map((sid) => {
            const t0 = performance.now();
            return h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone })).then(
              (r) => ({ ok: true as const, r, code: null as string | null, elapsedMs: Math.round(performance.now() - t0) }),
              (err) => ({ ok: false as const, r: null, code: extractSqlState(err), elapsedMs: Math.round(performance.now() - t0) })
            );
          })
        );
        await h.flushBg();

        const succeeded = outcomes.filter((o) => o.ok).map((o) => o.r!);
        const lockTimeouts = outcomes.filter((o) => !o.ok && o.code === '55P03').length;
        const otherErrors = outcomes.filter((o) => !o.ok && o.code !== '55P03').map((o) => o.code);

        const leadsRes = await observerPool.query<{
          id: number;
          session_id: string;
          nudge_anchor_at: Date;
        }>(
          `SELECT id, session_id, nudge_anchor_at
           FROM leads
           WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
           ORDER BY id ASC`,
          [ph.phoneKey]
        );
        const anchors = new Set(leadsRes.rows.map((r) => new Date(r.nudge_anchor_at).toISOString()));
        const uniqueReturnedIds = new Set(succeeded.map((r) => r.body?.lead_id));
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));
        const nudgeOwnerLeadIds = new Set(nudgeJobs.map((j) => j.lead_id));

        // Verify cron also selects at most 1 owning lead when anchor is due (+35 min)
        await mainPool.query(
          `UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '35 minutes'
           WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1`,
          [ph.phoneKey]
        );
        const cronOut = await runCronForTest(mainPool);
        const sentForPhone = cronOut.waCalls.filter((c) => leadsRes.rows.some((l) => l.id === c.leadId));

        return {
          passed:
            lockTimeouts === 0 &&
            otherErrors.length === 0 &&
            leadsRes.rows.length === 3 &&
            uniqueReturnedIds.size === 3 &&
            anchors.size === 1 &&
            nudgeJobs.length === 3 &&
            nudgeOwnerLeadIds.size === 1 &&
            sentForPhone.length <= 1,
          detail: {
            lockTimeout55p03Count: lockTimeouts,
            otherErrors,
            maxElapsedMs: Math.max(...outcomes.map((o) => o.elapsedMs)),
            leadRowCount: leadsRes.rows.length,
            uniqueReturnedLeadIds: uniqueReturnedIds.size,
            distinctSessionIds: new Set(leadsRes.rows.map((r) => r.session_id)).size,
            distinctAnchors: anchors.size,
            nudgeJobCount: nudgeJobs.length,
            nudgeOwnerLeadIds: nudgeOwnerLeadIds.size,
            cronWaSendsForPhone: sentForPhone.length,
            integrityPreservedDespiteTimeouts:
              otherErrors.length === 0 &&
              leadsRes.rows.length === succeeded.length &&
              anchors.size === 1 &&
              nudgeJobs.length === 3 &&
              nudgeOwnerLeadIds.size === 1 &&
              sentForPhone.length <= 1,
          },
        };
      }
    );

    await recordCheck(
      'L5_concurrent_indian_phone_formats',
      'Concurrent submissions across supported Indian phone formats normalize to 1 phone key, 1 lead & 1 nudge sequence',
      async () => {
        const ph = nextSynthPhone('L5');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('L5');
        const formats = [
          ph.phoneKey,
          `+91 ${ph.phoneKey.slice(0, 5)} ${ph.phoneKey.slice(5)}`,
          `091-${ph.phoneKey.slice(0, 5)}-${ph.phoneKey.slice(5)}`,
          `0091 ${ph.phoneKey}`,
          `0${ph.phoneKey}`,
        ];
        const barrier = createBarrier(formats.length);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const outcomes = await Promise.all(
          formats.map((raw) => {
            const t0 = performance.now();
            return h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: raw })).then(
              (r) => ({ ok: true as const, r, code: null as string | null, elapsedMs: Math.round(performance.now() - t0) }),
              (err) => ({ ok: false as const, r: null, code: extractSqlState(err), elapsedMs: Math.round(performance.now() - t0) })
            );
          })
        );
        await h.flushBg();

        const succeeded = outcomes.filter((o) => o.ok).map((o) => o.r!);
        const lockTimeouts = outcomes.filter((o) => !o.ok && o.code === '55P03').length;
        const otherErrors = outcomes.filter((o) => !o.ok && o.code !== '55P03').map((o) => o.code);
        const leadIds = new Set(succeeded.map((r) => r.body?.lead_id));
        const leadsRes = await observerPool.query<{ id: number; phone: string }>(
          `SELECT id, phone FROM leads WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1`,
          [ph.phoneKey]
        );
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));

        return {
          passed:
            lockTimeouts === 0 &&
            otherErrors.length === 0 &&
            succeeded.every((r) => r.statusCode === 200 || r.statusCode === 201) &&
            leadIds.size === 1 &&
            leadsRes.rows.length === 1 &&
            leadsRes.rows[0]?.phone === `91${ph.phoneKey}` &&
            nudgeJobs.length === 3,
          detail: {
            formatsTested: formats.length,
            succeededCount: succeeded.length,
            lockTimeout55p03Count: lockTimeouts,
            otherErrors,
            maxElapsedMs: Math.max(...outcomes.map((o) => o.elapsedMs)),
            uniqueReturnedLeadIds: leadIds.size,
            leadRowCount: leadsRes.rows.length,
            canonicalStoredMatchesExpected: leadsRes.rows[0]?.phone === `91${ph.phoneKey}`,
            nudgeJobCount: nudgeJobs.length,
            integrityPreservedDespiteTimeouts:
              otherErrors.length === 0 &&
              leadIds.size === 1 &&
              leadsRes.rows.length === 1 &&
              leadsRes.rows[0]?.phone === `91${ph.phoneKey}` &&
              nudgeJobs.length === 3,
          },
        };
      }
    );

    await recordCheck(
      'L6_missing_session_id_submissions',
      'Concurrent submissions with missing session_id isolate rows and prevent overlapping nudge sequences',
      async () => {
        const ph = nextSynthPhone('L6');
        trackPhone(tracker, ph.phoneKey);
        const barrier = createBarrier(2);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const [r1, r2] = await Promise.all([
          h.submitRaw(makeLeadBody({ whatsapp_phone: ph.phone })),
          h.submitRaw(makeLeadBody({ whatsapp_phone: ph.phone })),
        ]);
        await h.flushBg();

        const leadsRes = await observerPool.query<{ id: number; session_id: string; nudge_anchor_at: Date }>(
          `SELECT id, session_id, nudge_anchor_at
           FROM leads
           WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
           ORDER BY id ASC`,
          [ph.phoneKey]
        );
        for (const r of leadsRes.rows) {
          trackSession(tracker, r.session_id);
          trackLead(tracker, r.id);
        }
        const anchors = new Set(leadsRes.rows.map((r) => new Date(r.nudge_anchor_at).toISOString()));
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const nudgeJobs = jobs.filter((j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow));

        return {
          passed:
            r1.statusCode === 201 &&
            r2.statusCode === 201 &&
            r1.body?.lead_id !== r2.body?.lead_id &&
            leadsRes.rows.length === 2 &&
            leadsRes.rows.every((r) => r.session_id.startsWith('sess_')) &&
            anchors.size === 1 &&
            nudgeJobs.length === 3,
          detail: {
            r1Status: r1.statusCode,
            r2Status: r2.statusCode,
            distinctLeadIds: r1.body?.lead_id !== r2.body?.lead_id,
            leadRowCount: leadsRes.rows.length,
            allGeneratedSessPrefix: leadsRes.rows.every((r) => r.session_id.startsWith('sess_')),
            distinctAnchors: anchors.size,
            nudgeJobCount: nudgeJobs.length,
          },
        };
      }
    );

    await recordCheck(
      'L7_concurrent_different_phones',
      'Concurrent submissions from distinct phones create independent leads, anchors & nudge sequences',
      async () => {
        const phA = nextSynthPhone('L7A');
        const phB = nextSynthPhone('L7B');
        trackPhone(tracker, phA.phoneKey);
        trackPhone(tracker, phB.phoneKey);
        const barrier = createBarrier(2);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const [rA, rB] = await Promise.all([
          h.submitRaw(makeLeadBody({ session_id: nextSynthSession('L7A'), whatsapp_phone: phA.phone })),
          h.submitRaw(makeLeadBody({ session_id: nextSynthSession('L7B'), whatsapp_phone: phB.phone })),
        ]);
        await h.flushBg();

        const jobsA = (await getJobsForPhone(observerPool, phA.phoneKey)).filter((j) =>
          (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow)
        );
        const jobsB = (await getJobsForPhone(observerPool, phB.phoneKey)).filter((j) =>
          (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow)
        );

        return {
          passed:
            rA.statusCode === 201 &&
            rB.statusCode === 201 &&
            rA.body?.lead_id !== rB.body?.lead_id &&
            jobsA.length === 3 &&
            jobsB.length === 3,
          detail: {
            rAStatus: rA.statusCode,
            rBStatus: rB.statusCode,
            distinctLeadIds: rA.body?.lead_id !== rB.body?.lead_id,
            phoneANudgeJobs: jobsA.length,
            phoneBNudgeJobs: jobsB.length,
          },
        };
      }
    );

    // =========================================================================
    // GROUP 2: Sponsor Attribution Integrity (S1-S4)
    // =========================================================================

    await recordCheck(
      'S1_repeated_conflicting_sponsor_code',
      'Repeated same-session submission with conflicting sponsor preserves original attribution & prevents leakage',
      async () => {
        const ph = nextSynthPhone('S1');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('S1');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code }));
        const r2 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlB.sponsor_code }));
        const r3 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, referral_phone: dlBPhone.phone }));

        const row = (
          await observerPool.query<{
            sponsor_id: string | null;
            ref_id: string;
            assigned_downline_id: number | null;
            assignment_source: string | null;
          }>(
            `SELECT sponsor_id, ref_id, assigned_downline_id, assignment_source FROM leads WHERE id = $1`,
            [r1.body?.lead_id]
          )
        ).rows[0];
        const jobs = await getJobsForPhone(observerPool, ph.phoneKey);
        const dlAlertJobs = jobs.filter((j) => j.workflow === 'downline_lead_alert');
        const leakedToB = dlAlertJobs.some((j) => j.downline_id === dlB.id);

        return {
          passed:
            r1.statusCode === 201 &&
            r2.body?.deduplicated === true &&
            r2.body?.sponsor_conflict === true &&
            r2.body?.assigned_downline_id === dlA.id &&
            r3.body?.deduplicated === true &&
            row?.sponsor_id === dlA.sponsor_code &&
            row?.ref_id === dlA.sponsor_code &&
            row?.assigned_downline_id === dlA.id &&
            row?.assignment_source === 'sponsor_lock' &&
            dlAlertJobs.length === 1 &&
            !leakedToB,
          detail: {
            r2SponsorConflict: r2.body?.sponsor_conflict,
            r2AssignedMatchesA: r2.body?.assigned_downline_id === dlA.id,
            dbPreservedSponsorA: row?.sponsor_id === dlA.sponsor_code,
            dbPreservedRefA: row?.ref_id === dlA.sponsor_code,
            dbPreservedSource: row?.assignment_source,
            dlAlertJobCount: dlAlertJobs.length,
            leakedToDlB: leakedToB,
          },
        };
      }
    );

    await recordCheck(
      'S2_concurrent_conflicting_sponsors_same_session',
      'Concurrent same-session submissions with conflicting sponsors keep winner lock & zero cross-sponsor alerts',
      async () => {
        const ph = nextSynthPhone('S2');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('S2');
        const barrier = createBarrier(4);
        const h = buildLeadHarness(mainPool, tracker, {
          beforeTxCommitBarrier: () => barrier.wait(),
        });

        const responses = await Promise.all([
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code })),
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlB.sponsor_code })),
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code })),
          h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlB.sponsor_code })),
        ]);
        await h.flushBg();

        const winner = responses.find((r) => r.statusCode === 201 && r.body?.deduplicated === false);
        const winnerDlId = winner?.body?.assigned_downline_id;
        const dbRow = (
          await observerPool.query<{ assigned_downline_id: number | null; sponsor_id: string | null }>(
            'SELECT assigned_downline_id, sponsor_id FROM leads WHERE id = $1',
            [winner?.body?.lead_id]
          )
        ).rows[0];
        const dlAlertJobs = (await getJobsForPhone(observerPool, ph.phoneKey)).filter(
          (j) => j.workflow === 'downline_lead_alert'
        );
        const conflictFlags = responses.filter((r) => r.body?.sponsor_conflict === true).length;

        return {
          passed:
            Boolean(winner) &&
            responses.every((r) => r.body?.lead_id === winner?.body?.lead_id) &&
            responses.every((r) => r.body?.assigned_downline_id === winnerDlId) &&
            dbRow?.assigned_downline_id === winnerDlId &&
            conflictFlags === 2 &&
            dlAlertJobs.length === 1 &&
            dlAlertJobs[0]?.downline_id === winnerDlId,
          detail: {
            winnerAssignedMatchesDb: dbRow?.assigned_downline_id === winnerDlId,
            conflictResponseCount: conflictFlags,
            dlAlertJobCount: dlAlertJobs.length,
            dlAlertMatchesWinner: dlAlertJobs[0]?.downline_id === winnerDlId,
          },
        };
      }
    );

    await recordCheck(
      'S3_adds_sponsor_to_direct_lead_conflict',
      'Repeat same-session submission adding sponsor to DIRECT lead flags conflict and preserves NULL sponsor',
      async () => {
        const ph = nextSynthPhone('S3');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('S3');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
        const r2 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, sponsor_id: dlB.sponsor_code }));

        const dbRow = (
          await observerPool.query<{ sponsor_id: string | null; assigned_downline_id: number | null; ref_id: string }>(
            'SELECT sponsor_id, assigned_downline_id, ref_id FROM leads WHERE id = $1',
            [r1.body?.lead_id]
          )
        ).rows[0];
        const dlAlertJobs = (await getJobsForPhone(observerPool, ph.phoneKey)).filter(
          (j) => j.workflow === 'downline_lead_alert'
        );

        return {
          passed:
            r1.statusCode === 201 &&
            r2.body?.deduplicated === true &&
            r2.body?.sponsor_conflict === true &&
            dbRow?.sponsor_id === null &&
            dbRow?.assigned_downline_id === null &&
            dbRow?.ref_id === 'DIRECT' &&
            dlAlertJobs.length === 0,
          detail: {
            r2SponsorConflict: r2.body?.sponsor_conflict,
            dbSponsorIsNull: dbRow?.sponsor_id === null,
            dbRefIsDirect: dbRow?.ref_id === 'DIRECT',
            dlAlertJobCount: dlAlertJobs.length,
          },
        };
      }
    );

    await recordCheck(
      'S4_new_legitimate_journey_sponsor_routing',
      'New journeys match active DL by sponsor_code, 12-digit member_id & referral_phone; inactive DL ignored',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const pCode = nextSynthPhone('S4_code');
        const pMem = nextSynthPhone('S4_mem');
        const pRefPh = nextSynthPhone('S4_refph');
        const pInactive = nextSynthPhone('S4_inact');
        [pCode, pMem, pRefPh, pInactive].forEach((p) => trackPhone(tracker, p.phoneKey));

        const rCode = await h.submit(makeLeadBody({ session_id: nextSynthSession('S4a'), whatsapp_phone: pCode.phone, sponsor_id: dlA.sponsor_code }));
        const rMem = await h.submit(makeLeadBody({ session_id: nextSynthSession('S4b'), whatsapp_phone: pMem.phone, sponsor_id: dlB.member_id }));
        const rRefPh = await h.submit(makeLeadBody({ session_id: nextSynthSession('S4c'), whatsapp_phone: pRefPh.phone, referral_phone: dlAPhone.phone }));
        const rInactive = await h.submit(makeLeadBody({ session_id: nextSynthSession('S4d'), whatsapp_phone: pInactive.phone, sponsor_id: dlC.sponsor_code }));

        return {
          passed:
            rCode.body?.assigned_downline_id === dlA.id &&
            rCode.body?.assignment_source === 'sponsor_lock' &&
            rMem.body?.assigned_downline_id === dlB.id &&
            rMem.body?.assignment_source === 'sponsor_lock' &&
            rRefPh.body?.assigned_downline_id === dlA.id &&
            rRefPh.body?.assignment_source === 'sponsor_lock' &&
            rInactive.body?.assigned_downline_id === null,
          detail: {
            byCodeMatchedA: rCode.body?.assigned_downline_id === dlA.id,
            byMemberIdMatchedB: rMem.body?.assigned_downline_id === dlB.id,
            byRefPhoneMatchedA: rRefPh.body?.assigned_downline_id === dlA.id,
            inactiveUnmatched: rInactive.body?.assigned_downline_id === null,
          },
        };
      }
    );

    // =========================================================================
    // GROUP 3: Approved Journey Lifecycle Policies (J1-J6)
    // =========================================================================

    await recordCheck(
      'J1_same_session_reuse_gt24h_lt72h_and_expiry_gte72h',
      'Same-session lead reused at 36h (no 24h cutoff) and permits new journey at 73h',
      async () => {
        const ph = nextSynthPhone('J1');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('J1');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
        const id1 = r1.body?.lead_id as number;

        // Age lead to 36h ago (beyond 24h, within 72h)
        await mainPool.query(
          `UPDATE leads SET created_at = $2, nudge_anchor_at = $3::timestamptz WHERE id = $1`,
          [id1, new Date(Date.now() - 36 * 3600_000).toISOString(), new Date(Date.now() - 36 * 3600_000).toISOString()]
        );
        const r36 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        // Age lead to 73h ago (past 72h lifecycle)
        await mainPool.query(
          `UPDATE leads SET created_at = $2, nudge_anchor_at = $3::timestamptz WHERE id = $1`,
          [id1, new Date(Date.now() - 73 * 3600_000).toISOString(), new Date(Date.now() - 73 * 3600_000).toISOString()]
        );
        const r73 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        return {
          passed:
            r36.body?.deduplicated === true &&
            r36.body?.lead_id === id1 &&
            r73.body?.deduplicated === false &&
            r73.statusCode === 201 &&
            r73.body?.lead_id !== id1,
          detail: {
            reusedAt36h: r36.body?.deduplicated === true && r36.body?.lead_id === id1,
            newJourneyAt73h: r73.body?.deduplicated === false && r73.body?.lead_id !== id1,
          },
        };
      }
    );

    await recordCheck(
      'J2_pending_webinar_schedule_preserved_gt7d',
      'Pending webinar schedule (>7d old) preserved across capture, cron select & final check; no reminders sent',
      async () => {
        const ph = nextSynthPhone('J2');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('J2');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, email: `j2_${RUN_ID}@synth.test` }));
        const id1 = r1.body?.lead_id as number;
        const oldIso = new Date(Date.now() - 14 * 86_400_000).toISOString();
        const webId = `p0d3_pend_${RUN_ID}`;

        await mainPool.query(
          `UPDATE leads
           SET booking_status = 'booked', booked_at = $2::text, webinar_id = $3,
               created_at = $2::text, nudge_anchor_at = $2::timestamptz
           WHERE id = $1`,
          [id1, oldIso, webId]
        );
        const wrRes = await mainPool.query<{ id: number }>(
          `INSERT INTO webinar_registrations (
            lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url,
            email, phone, full_name, status, created_at
          ) VALUES ($1, $2, $3, 'Synth Pending Webinar', NULL, 'https://example.invalid/w', $4, $5, 'Synth Prospect', 'pending_schedule', $6::timestamptz)
          RETURNING id`,
          [id1, sid, webId, `j2_${RUN_ID}@synth.test`, ph.phone, oldIso]
        );
        trackWebinarReg(tracker, wrRes.rows[0].id);

        // 1. Same-session lead capture must reuse and report active_booking_exists
        const rReuse = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        // 2. Sibling open lead (>30m) sharing phone must NOT be selected by cron nudges or sent reminders
        const sibRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, nudge_anchor_at
          ) VALUES ($1, 'Synth Sibling', 30, '26-35', 'Male', 'Mumbai', 'Metro', $2,
            'DIRECT', 'p0d3', 'test', 't', 'lead', $3::text, TRUE, FALSE, FALSE, $3::timestamptz)
          RETURNING id`,
          [nextSynthSession('J2_sib'), ph.phone, new Date(Date.now() - 45 * 60_000).toISOString()]
        );
        const sibId = sibRes.rows[0].id;
        trackLead(tracker, sibId);

        // Also seed a due pending nudge job targeting sibling to verify checkCandidateBeforeDispatch cancels it
        const dueJobRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, scheduled_for, expires_at, next_attempt_at
          ) VALUES ($1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2, $3, $4,
            'Synth Sibling', '{"variables":{"firstName":"Synth","resumeUrl":"https://example.invalid"}}'::jsonb,
            'pending', 0, 5, NOW() - INTERVAL '10 minutes', NOW() + INTERVAL '20 hours', NOW() - INTERVAL '10 minutes')
          RETURNING id`,
          [`p0d3_j2_nudge:${RUN_ID}:${sibId}`, sibId, ph.phoneKey, ph.phone]
        );
        trackJob(tracker, dueJobRes.rows[0].id);

        const cronOut = await runCronForTest(mainPool);
        const dueJobAfter = (
          await observerPool.query<{ status: string; cancel_reason: string | null }>(
            'SELECT status, cancel_reason FROM whatsapp_outbound_jobs WHERE id = $1',
            [dueJobRes.rows[0].id]
          )
        ).rows[0];
        const reminderSends = cronOut.waCalls.filter((c) => c.workflow.includes('reminder'));

        return {
          passed:
            rReuse.body?.deduplicated === true &&
            rReuse.body?.lead_id === id1 &&
            rReuse.body?.active_booking_exists === true &&
            dueJobAfter?.status === 'cancelled' &&
            dueJobAfter?.cancel_reason === 'active_booking_exists_for_phone' &&
            cronOut.waCalls.filter((c) => c.leadId === sibId).length === 0 &&
            reminderSends.length === 0,
          detail: {
            reusedAt14Days: rReuse.body?.deduplicated === true && rReuse.body?.lead_id === id1,
            activeBookingExistsFlag: rReuse.body?.active_booking_exists === true,
            finalCheckJobStatus: dueJobAfter?.status,
            finalCheckCancelReason: dueJobAfter?.cancel_reason,
            reminderSendsWithoutSchedule: reminderSends.length,
          },
        };
      }
    );

    await recordCheck(
      'J3_unscheduled_cal_id_preserved_gt7d',
      'Confirmed unscheduled Cal.id booking (>7d old) preserved across capture, cron select & final check',
      async () => {
        const ph = nextSynthPhone('J3');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('J3');
        const h = buildLeadHarness(mainPool, tracker);
        const oldIso = new Date(Date.now() - 14 * 86_400_000).toISOString();

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
        const id1 = r1.body?.lead_id as number;
        await mainPool.query(
          `UPDATE leads
           SET booking_status = 'booked', cal_booking_uid = $2, booked_at = $3::text,
               appointment_start_at = NULL, webinar_id = NULL, created_at = $3::text, nudge_anchor_at = $3::timestamptz
           WHERE id = $1`,
          [id1, `p0d3_cal_${RUN_ID}`, oldIso]
        );

        const rReuse = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        // Sibling open lead (>30m) + pending due nudge job must both be blocked
        const sibRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, nudge_anchor_at
          ) VALUES ($1, 'Synth Sibling J3', 30, '26-35', 'Male', 'Mumbai', 'Metro', $2,
            'DIRECT', 'p0d3', 'test', 't', 'lead', $3::text, TRUE, FALSE, FALSE, $3::timestamptz)
          RETURNING id`,
          [nextSynthSession('J3_sib'), ph.phone, new Date(Date.now() - 45 * 60_000).toISOString()]
        );
        const sibId = sibRes.rows[0].id;
        trackLead(tracker, sibId);

        const dueJobRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, scheduled_for, expires_at, next_attempt_at
          ) VALUES ($1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2, $3, $4,
            'Synth Sibling J3', '{"variables":{"firstName":"Synth","resumeUrl":"https://example.invalid"}}'::jsonb,
            'pending', 0, 5, NOW() - INTERVAL '10 minutes', NOW() + INTERVAL '20 hours', NOW() - INTERVAL '10 minutes')
          RETURNING id`,
          [`p0d3_j3_nudge:${RUN_ID}:${sibId}`, sibId, ph.phoneKey, ph.phone]
        );
        trackJob(tracker, dueJobRes.rows[0].id);

        const cronOut = await runCronForTest(mainPool);
        const dueJobAfter = (
          await observerPool.query<{ status: string; cancel_reason: string | null }>(
            'SELECT status, cancel_reason FROM whatsapp_outbound_jobs WHERE id = $1',
            [dueJobRes.rows[0].id]
          )
        ).rows[0];

        return {
          passed:
            rReuse.body?.deduplicated === true &&
            rReuse.body?.lead_id === id1 &&
            rReuse.body?.active_booking_exists === true &&
            dueJobAfter?.status === 'cancelled' &&
            dueJobAfter?.cancel_reason === 'active_booking_exists_for_phone' &&
            cronOut.waCalls.filter((c) => c.leadId === sibId).length === 0,
          detail: {
            reusedAt14Days: rReuse.body?.deduplicated === true && rReuse.body?.lead_id === id1,
            activeBookingExistsFlag: rReuse.body?.active_booking_exists === true,
            finalCheckJobStatus: dueJobAfter?.status,
            finalCheckCancelReason: dueJobAfter?.cancel_reason,
          },
        };
      }
    );

    await recordCheck(
      'J4_incomplete_abandoned_booking_not_confirmed',
      'Incomplete/abandoned Cal.id row (NULL start, UID & booked_at) is NOT treated as an active booking',
      async () => {
        const ph = nextSynthPhone('J4');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('J4');
        const h = buildLeadHarness(mainPool, tracker);

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
        const id1 = r1.body?.lead_id as number;
        await mainPool.query(
          `UPDATE leads
           SET booking_status = 'booked', appointment_start_at = NULL,
               cal_booking_uid = NULL, booked_at = NULL, webinar_id = NULL
           WHERE id = $1`,
          [id1]
        );

        const rNext = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        return {
          passed:
            rNext.body?.deduplicated === false &&
            rNext.body?.lead_id !== id1 &&
            !rNext.body?.active_booking_exists,
          detail: {
            treatedAsActiveBooking: Boolean(rNext.body?.active_booking_exists),
            createdFreshLead: rNext.body?.deduplicated === false && rNext.body?.lead_id !== id1,
          },
        };
      }
    );

    await recordCheck(
      'J5_past_cancelled_reverted_terminal_bookings',
      'Past, cancelled, reverted & terminal bookings are consistently treated as non-active across predicates',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const cases: Array<{ name: string; setup: (leadId: number, sid: string, phone: string) => Promise<void> }> = [
          {
            name: 'past_webinar',
            setup: async (leadId, sid, phone) => {
              const wid = `p0d3_pastw_${RUN_ID}`;
              await mainPool.query(`UPDATE leads SET booking_status='booked', webinar_id=$2, booked_at=NOW()::text WHERE id=$1`, [leadId, wid]);
              const wr = await mainPool.query<{ id: number }>(
                `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
                 VALUES ($1,$2,$3,'Past',NOW() - INTERVAL '2 days','https://example.invalid','pw@synth.test',$4,'Synth','confirmed') RETURNING id`,
                [leadId, sid, wid, phone]
              );
              trackWebinarReg(tracker, wr.rows[0].id);
            },
          },
          {
            name: 'cancelled_webinar',
            setup: async (leadId, sid, phone) => {
              const wid = `p0d3_cancw_${RUN_ID}`;
              await mainPool.query(`UPDATE leads SET booking_status='booked', webinar_id=$2, booked_at=NOW()::text WHERE id=$1`, [leadId, wid]);
              const wr = await mainPool.query<{ id: number }>(
                `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status, cancelled_at)
                 VALUES ($1,$2,$3,'Canc',NOW() + INTERVAL '2 days','https://example.invalid','cw@synth.test',$4,'Synth','cancelled',NOW()) RETURNING id`,
                [leadId, sid, wid, phone]
              );
              trackWebinarReg(tracker, wr.rows[0].id);
            },
          },
          {
            name: 'reverted_webinar_lead',
            setup: async (leadId, sid, phone) => {
              const wid = `p0d3_revw_${RUN_ID}`;
              // Lead reverted to 'lead' (with expired nudge anchor) while WR still marked confirmed
              await mainPool.query(
                `UPDATE leads SET booking_status='lead', webinar_id=$2, nudge_anchor_at=NOW() - INTERVAL '5 days', created_at=$3 WHERE id=$1`,
                [leadId, wid, new Date(Date.now() - 5 * 86_400_000).toISOString()]
              );
              const wr = await mainPool.query<{ id: number }>(
                `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
                 VALUES ($1,$2,$3,'Rev',NOW() + INTERVAL '2 days','https://example.invalid','rw@synth.test',$4,'Synth','confirmed') RETURNING id`,
                [leadId, sid, wid, phone]
              );
              trackWebinarReg(tracker, wr.rows[0].id);
            },
          },
          {
            name: 'past_cal',
            setup: async (leadId) => {
              await mainPool.query(
                `UPDATE leads SET booking_status='booked', cal_booking_uid=$2, booked_at=NOW()::text, appointment_start_at=NOW() - INTERVAL '2 days' WHERE id=$1`,
                [leadId, `p0d3_pastc_${RUN_ID}`]
              );
            },
          },
          {
            name: 'cancelled_cal',
            setup: async (leadId) => {
              await mainPool.query(
                `UPDATE leads SET booking_status='booked', cal_booking_uid=$2, booked_at=NOW()::text, appointment_start_at=NOW() + INTERVAL '2 days', booking_cancelled_at=NOW() WHERE id=$1`,
                [leadId, `p0d3_cancc_${RUN_ID}`]
              );
            },
          },
          {
            name: 'terminal_attended',
            setup: async (leadId) => {
              await mainPool.query(
                `UPDATE leads SET booking_status='attended', attended_at=NOW()::text, webinar_id=NULL, appointment_start_at=NOW() - INTERVAL '1 day' WHERE id=$1`,
                [leadId]
              );
            },
          },
        ];

        const outcomes: Record<string, { createdFreshLead: boolean; activeBookingFlag: boolean }> = {};
        let allPassed = true;
        for (const c of cases) {
          const ph = nextSynthPhone(`J5_${c.name}`);
          trackPhone(tracker, ph.phoneKey);
          const sid = nextSynthSession(`J5_${c.name}`);
          const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
          await c.setup(r1.body?.lead_id as number, sid, ph.phone);
          const r2 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
          const createdFreshLead = r2.body?.deduplicated === false && r2.body?.lead_id !== r1.body?.lead_id;
          const activeBookingFlag = Boolean(r2.body?.active_booking_exists);
          outcomes[c.name] = { createdFreshLead, activeBookingFlag };
          if (!createdFreshLead || activeBookingFlag) allPassed = false;
        }

        return { passed: allPassed, detail: outcomes };
      }
    );

    await recordCheck(
      'J6_future_confirmed_bookings_reused_same_session',
      'Future confirmed webinar and Cal.id bookings reuse same-session lead & set active_booking_exists',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const phW = nextSynthPhone('J6_web');
        const phC = nextSynthPhone('J6_cal');
        trackPhone(tracker, phW.phoneKey);
        trackPhone(tracker, phC.phoneKey);
        const sidW = nextSynthSession('J6_web');
        const sidC = nextSynthSession('J6_cal');

        const rW1 = await h.submit(makeLeadBody({ session_id: sidW, whatsapp_phone: phW.phone }));
        const wid = `p0d3_futw_${RUN_ID}`;
        await mainPool.query(`UPDATE leads SET booking_status='booked', webinar_id=$2, booked_at=NOW()::text WHERE id=$1`, [rW1.body?.lead_id, wid]);
        const wr = await mainPool.query<{ id: number }>(
          `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
           VALUES ($1,$2,$3,'Future',NOW() + INTERVAL '2 days','https://example.invalid','fw@synth.test',$4,'Synth','confirmed') RETURNING id`,
          [rW1.body?.lead_id, sidW, wid, phW.phone]
        );
        trackWebinarReg(tracker, wr.rows[0].id);
        const rW2 = await h.submit(makeLeadBody({ session_id: sidW, whatsapp_phone: phW.phone }));

        const rC1 = await h.submit(makeLeadBody({ session_id: sidC, whatsapp_phone: phC.phone }));
        await mainPool.query(
          `UPDATE leads SET booking_status='booked', cal_booking_uid=$2, booked_at=NOW()::text, appointment_start_at=NOW() + INTERVAL '2 days' WHERE id=$1`,
          [rC1.body?.lead_id, `p0d3_futc_${RUN_ID}`]
        );
        const rC2 = await h.submit(makeLeadBody({ session_id: sidC, whatsapp_phone: phC.phone }));

        return {
          passed:
            rW2.body?.deduplicated === true &&
            rW2.body?.lead_id === rW1.body?.lead_id &&
            rW2.body?.active_booking_exists === true &&
            rC2.body?.deduplicated === true &&
            rC2.body?.lead_id === rC1.body?.lead_id &&
            rC2.body?.active_booking_exists === true,
          detail: {
            futureWebinarReused: rW2.body?.deduplicated === true && rW2.body?.active_booking_exists === true,
            futureCalReused: rC2.body?.deduplicated === true && rC2.body?.active_booking_exists === true,
          },
        };
      }
    );

    // =========================================================================
    // GROUP 4: Booking-vs-Capture & Dispatch Concurrency (B1-B4)
    // =========================================================================

    await recordCheck(
      'B1_concurrent_lead_capture_vs_webinar_confirmation',
      'Concurrent lead capture and webinar confirmation avoid deadlocks and cancel pending nudges',
      async () => {
        const ph = nextSynthPhone('B1');
        trackPhone(tracker, ph.phoneKey);
        const sid1 = nextSynthSession('B1_1');
        const h = buildLeadHarness(mainPool, tracker);
        const r1 = await h.submit(makeLeadBody({ session_id: sid1, whatsapp_phone: ph.phone, sponsor_id: dlA.sponsor_code }));
        const leadId = r1.body?.lead_id as number;
        const wid = `p0d3_b1_${RUN_ID}`;
        const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();

        const leadRow = (
          await observerPool.query('SELECT * FROM leads WHERE id = $1', [leadId])
        ).rows[0];

        // Fire concurrent second-session lead capture + webinar confirmation on separate pool
        const [r2, bookingOutcome] = await Promise.all([
          h.submitRaw(makeLeadBody({ session_id: nextSynthSession('B1_2'), whatsapp_phone: ph.phone })),
          (async () => {
            const regId = await runPoolTx(bookingPool, async (client) => {
              const routing = await resolveLeadBookingRouting(client, leadRow, new Date().toISOString());
              await client.query(
                `UPDATE leads SET booking_status='booked', booked_at=NOW()::text, webinar_id=$2,
                 assigned_downline_id=$3, downline_slot=$4, assignment_source=$5,
                 downline_counted=CASE WHEN $6::boolean THEN 1 ELSE downline_counted END WHERE id=$1`,
                [leadId, wid, routing.finalDownlineId, routing.finalSlotNumber, routing.finalSource, routing.shouldIncrementCount]
              );
              const wr = await client.query<{ id: number }>(
                `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
                 VALUES ($1,$2,$3,'Synth B1',$4::timestamptz,'https://example.invalid','b1@synth.test',$5,'Synth','confirmed') RETURNING id`,
                [leadId, sid1, wid, futureIso, ph.phone]
              );
              return wr.rows[0].id;
            });
            trackWebinarReg(tracker, regId);
            const notif = await handlePostBookingNotifications(
              {
                bookingType: 'webinar_gg',
                lead: { id: leadId, name: 'Synth Prospect', phone: ph.phone, whatsapp_opt_in: true },
                downlineId: dlA.id,
                eventName: 'Synth B1',
                eventStartUtc: futureIso,
                leadJoinUrl: 'https://example.invalid/b1',
                bookingRef: `WEB-${wid}-${regId}`,
                bookingKeySuffix: `webinar:${wid}`,
                webinarRegistrationId: regId,
                webinarId: wid,
              },
              {
                runner: bookingPool,
                getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
                sendWhatsAppNotification: async (req) => makeAcceptedWhatsAppResult(req.workflow, `b1_wa_${req.leadId}`),
                checkDownlineTelegramEligible: async () => ({
                  allowed: false,
                  reasonCode: 'TELEGRAM_NOT_CONFIGURED',
                  reasonMessage: 'Mock',
                }),
              }
            );
            return { regId, notif };
          })(),
        ]);
        await h.flushBg();

        const jobsAfter = await getJobsForPhone(observerPool, ph.phoneKey);
        const pendingNudges = jobsAfter.filter(
          (j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow) && j.status === 'pending'
        );
        const counted = (
          await observerPool.query<{ downline_counted: number }>('SELECT downline_counted FROM leads WHERE id = $1', [leadId])
        ).rows[0]?.downline_counted;

        return {
          passed:
            r2.statusCode === 201 &&
            bookingOutcome.notif.leadConfirmed === true &&
            counted === 1 &&
            pendingNudges.length === 0,
          detail: {
            secondCaptureStatus: r2.statusCode,
            leadConfirmed: bookingOutcome.notif.leadConfirmed,
            nudgesCancelled: bookingOutcome.notif.nudgesCancelled,
            remainingPendingNudges: pendingNudges.length,
            downlineCounted: counted,
          },
        };
      }
    );

    await recordCheck(
      'B2_concurrent_lead_capture_vs_cal_confirmation',
      'Concurrent lead capture and Cal.id confirmation avoid deadlocks and preserve utility confirmation',
      async () => {
        const ph = nextSynthPhone('B2');
        trackPhone(tracker, ph.phoneKey);
        const sid1 = nextSynthSession('B2_1');
        const h = buildLeadHarness(mainPool, tracker);
        const r1 = await h.submit(makeLeadBody({ session_id: sid1, whatsapp_phone: ph.phone, sponsor_id: dlB.sponsor_code }));
        const leadId = r1.body?.lead_id as number;
        const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
        const leadRow = (await observerPool.query('SELECT * FROM leads WHERE id = $1', [leadId])).rows[0];

        const [r2, notif] = await Promise.all([
          h.submitRaw(makeLeadBody({ session_id: nextSynthSession('B2_2'), whatsapp_phone: ph.phone })),
          (async () => {
            await runPoolTx(bookingPool, async (client) => {
              const routing = await resolveLeadBookingRouting(client, leadRow, new Date().toISOString());
              await client.query(
                `UPDATE leads SET booking_status='booked', booked_at=NOW()::text, cal_booking_uid=$2,
                 appointment_start_at=$3::timestamptz, assigned_downline_id=$4, downline_slot=$5,
                 assignment_source=$6, downline_counted=CASE WHEN $7::boolean THEN 1 ELSE downline_counted END WHERE id=$1`,
                [leadId, `p0d3_b2_${RUN_ID}`, futureIso, routing.finalDownlineId, routing.finalSlotNumber, routing.finalSource, routing.shouldIncrementCount]
              );
            });
            return handlePostBookingNotifications(
              {
                bookingType: 'cal_id',
                lead: { id: leadId, name: 'Synth Prospect', phone: ph.phone, whatsapp_opt_in: true },
                downlineId: dlB.id,
                eventName: 'Synth Cal B2',
                eventStartUtc: futureIso,
                leadJoinUrl: 'https://example.invalid/cal',
                bookingRef: `CAL-B2-${leadId}`,
                bookingKeySuffix: `cal:p0d3_b2_${RUN_ID}`,
              },
              {
                runner: bookingPool,
                getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
                sendWhatsAppNotification: async (req) => makeAcceptedWhatsAppResult(req.workflow, `b2_wa_${req.leadId}`),
                checkDownlineTelegramEligible: async () => ({
                  allowed: false,
                  reasonCode: 'TELEGRAM_NOT_CONFIGURED',
                  reasonMessage: 'Mock',
                }),
              }
            );
          })(),
        ]);
        await h.flushBg();

        const pendingNudges = (await getJobsForPhone(observerPool, ph.phoneKey)).filter(
          (j) => (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow) && j.status === 'pending'
        );

        return {
          passed: r2.statusCode === 201 && notif.leadConfirmed === true && pendingNudges.length === 0,
          detail: {
            secondCaptureStatus: r2.statusCode,
            leadConfirmed: notif.leadConfirmed,
            remainingPendingNudges: pendingNudges.length,
          },
        };
      }
    );

    await recordCheck(
      'B3_booking_committed_after_cron_select_before_final_check',
      'Booking committed after cron SELECT & before final pre-dispatch check prevents nudge; no lock/tx during send',
      async () => {
        const ph = nextSynthPhone('B3');
        trackPhone(tracker, ph.phoneKey);
        const leadRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, nudge_anchor_at
          ) VALUES ($1,'Synth B3',30,'26-35','Male','Mumbai','Metro',$2,
            'DIRECT','p0d3','test','t','lead',$3::text,TRUE,FALSE,FALSE,$3::timestamptz)
          RETURNING id`,
          [nextSynthSession('B3'), ph.phone, new Date(Date.now() - 45 * 60_000).toISOString()]
        );
        const leadId = leadRes.rows[0].id;
        trackLead(tracker, leadId);

        let injectedBooking = false;
        const cronOut = await runCronForTest(mainPool, {
          queryInterceptor: async (text, _values, exec) => {
            const res = await exec!();
            if (
              !injectedBooking &&
              text.includes('FROM leads') &&
              text.includes('ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC') &&
              res.rows.some((r) => Number((r as { id?: unknown }).id) === leadId)
            ) {
              injectedBooking = true;
              // Commit a real booking on a SEPARATE PostgreSQL connection AFTER SELECT, BEFORE claim/final check!
              await bookingPool.query(
                `UPDATE leads
                 SET booking_status='booked', booked_at=NOW()::text, cal_booking_uid=$2,
                     appointment_start_at=NOW() + INTERVAL '2 days'
                 WHERE id=$1`,
                [leadId, `p0d3_b3_${RUN_ID}`]
              );
            }
            return res;
          },
        });

        const jobsForB3 = await getJobsForPhone(observerPool, ph.phoneKey);
        const cancelledNudge = jobsForB3.find((j) => j.workflow === 'crestline_nudge_01_gentle');

        // Also verify zero open transaction / advisory lock during an actual mocked provider HTTP callback
        const phSend = nextSynthPhone('B3_send');
        trackPhone(tracker, phSend.phoneKey);
        const sendLeadRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, nudge_anchor_at
          ) VALUES ($1,'Synth B3 Send',30,'26-35','Male','Mumbai','Metro',$2,
            'DIRECT','p0d3','test','t','lead',$3::text,TRUE,FALSE,FALSE,$3::timestamptz)
          RETURNING id`,
          [nextSynthSession('B3_send'), phSend.phone, new Date(Date.now() - 45 * 60_000).toISOString()]
        );
        const sendLeadId = sendLeadRes.rows[0].id;
        trackLead(tracker, sendLeadId);

        let openTxDuringSend = -1;
        let advisoryLocksDuringSend = -1;
        await runCronForTest(mainPool, {
          onWhatsAppSend: async (req) => {
            if (req.leadId === sendLeadId) {
              const txCheck = await observerPool.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM pg_stat_activity
                 WHERE datname = current_database() AND pid <> pg_backend_pid()
                   AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
              );
              const lockCheck = await observerPool.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM pg_locks
                 WHERE locktype = 'advisory' AND granted = TRUE`
              );
              openTxDuringSend = Number(txCheck.rows[0]?.c ?? -1);
              advisoryLocksDuringSend = Number(lockCheck.rows[0]?.c ?? -1);
            }
            return makeAcceptedWhatsAppResult(req.workflow, `b3_send_${req.leadId}`);
          },
        });

        return {
          passed:
            injectedBooking &&
            cronOut.waCalls.filter((c) => c.leadId === leadId).length === 0 &&
            cancelledNudge?.status === 'cancelled' &&
            cancelledNudge?.cancel_reason === 'lead_not_eligible_or_booked' &&
            openTxDuringSend === 0 &&
            advisoryLocksDuringSend === 0,
          detail: {
            bookingInjectedAfterSelect: injectedBooking,
            providerCallsForBookedLead: cronOut.waCalls.filter((c) => c.leadId === leadId).length,
            finalJobStatus: cancelledNudge?.status ?? null,
            finalCancelReason: cancelledNudge?.cancel_reason ?? null,
            totalJobsForB3: jobsForB3.length,
            openTransactionsDuringProviderSend: openTxDuringSend,
            advisoryLocksDuringProviderSend: advisoryLocksDuringSend,
          },
        };
      }
    );

    await recordCheck(
      'B4_cancel_nudges_preserves_inflight_and_terminal_history',
      'cancelPendingLeadNudges cancels only pending/failed_retryable and preserves accepted/processing/uncertain_timeout',
      async () => {
        const ph = nextSynthPhone('B4');
        trackPhone(tracker, ph.phoneKey);
        const leadRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed
          ) VALUES ($1,'Synth B4',30,'26-35','Male','Mumbai','Metro',$2,
            'DIRECT','p0d3','test','t','lead',NOW()::text,TRUE,FALSE,FALSE)
          RETURNING id`,
          [nextSynthSession('B4'), ph.phone]
        );
        const leadId = leadRes.rows[0].id;
        trackLead(tracker, leadId);

        const statuses = ['pending', 'failed_retryable', 'accepted', 'processing', 'uncertain_timeout'] as const;
        const jobIdsByStatus: Record<string, number> = {};
        for (let i = 0; i < statuses.length; i += 1) {
          const s = statuses[i];
          const jRes = await mainPool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (
              job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
              recipient_name, payload, status, attempts, max_attempts, next_attempt_at
            ) VALUES ($1,'whatsapp','lead','crestline_nudge_01_gentle',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,$5,1,5,NOW())
            RETURNING id`,
            [`p0d3_b4:${RUN_ID}:${s}`, leadId, ph.phoneKey, ph.phone, s]
          );
          jobIdsByStatus[s] = jRes.rows[0].id;
          trackJob(tracker, jRes.rows[0].id);
        }

        const cancelledCount = await cancelPendingLeadNudges(leadId, 'booking_confirmed', mainPool, ph.phoneKey);
        const afterRes = await observerPool.query<{ id: number; status: string }>(
          `SELECT id, status FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])`,
          [Object.values(jobIdsByStatus)]
        );
        const afterMap = new Map(afterRes.rows.map((r) => [r.id, r.status]));

        return {
          passed:
            cancelledCount >= 2 &&
            afterMap.get(jobIdsByStatus.pending) === 'cancelled' &&
            afterMap.get(jobIdsByStatus.failed_retryable) === 'cancelled' &&
            afterMap.get(jobIdsByStatus.accepted) === 'accepted' &&
            afterMap.get(jobIdsByStatus.processing) === 'processing' &&
            afterMap.get(jobIdsByStatus.uncertain_timeout) === 'uncertain_timeout',
          detail: {
            cancelledCount,
            pending: afterMap.get(jobIdsByStatus.pending),
            failed_retryable: afterMap.get(jobIdsByStatus.failed_retryable),
            accepted: afterMap.get(jobIdsByStatus.accepted),
            processing: afterMap.get(jobIdsByStatus.processing),
            uncertain_timeout: afterMap.get(jobIdsByStatus.uncertain_timeout),
          },
        };
      }
    );

    // =========================================================================
    // GROUP 5: Consent & Meta 131049 Safeguards (C1-C5)
    // =========================================================================

    await recordCheck(
      'C1_omitted_consent_and_explicit_withdrawal',
      'Omitted consent never restores opt-in; explicit withdrawal disables nudge eligibility',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const phNull = nextSynthPhone('C1_null');
        const phWithdraw = nextSynthPhone('C1_wd');
        trackPhone(tracker, phNull.phoneKey);
        trackPhone(tracker, phWithdraw.phoneKey);

        // Case A: omitted -> omitted stays null (0 nudges)
        const sidNull = nextSynthSession('C1_null');
        const n1 = await h.submit(makeLeadBody({ session_id: sidNull, whatsapp_phone: phNull.phone, whatsapp_opt_in: undefined }));
        const n2 = await h.submit(makeLeadBody({ session_id: sidNull, whatsapp_phone: phNull.phone, whatsapp_opt_in: undefined }));
        const nullNudgeJobs = (await getJobsForPhone(observerPool, phNull.phoneKey)).filter((j) =>
          (NUDGE_WORKFLOWS as readonly string[]).includes(j.workflow)
        );

        // Case B: opt_in true -> omitted preserves true -> explicit false withdraws & suppresses pending nudge
        const sidWd = nextSynthSession('C1_wd');
        const w1 = await h.submit(makeLeadBody({ session_id: sidWd, whatsapp_phone: phWithdraw.phone, whatsapp_opt_in: true }));
        const wOmit = await h.submit(makeLeadBody({ session_id: sidWd, whatsapp_phone: phWithdraw.phone, whatsapp_opt_in: undefined }));
        const wFalse = await h.submit(makeLeadBody({ session_id: sidWd, whatsapp_phone: phWithdraw.phone, whatsapp_opt_in: false }));

        await mainPool.query(`UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '45 minutes' WHERE id = $1`, [w1.body?.lead_id]);
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute'
           WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
          [w1.body?.lead_id]
        );
        const cronOut = await runCronForTest(mainPool);
        const stage1After = (await getJobsForPhone(observerPool, phWithdraw.phoneKey)).find(
          (j) => j.workflow === 'crestline_nudge_01_gentle'
        );

        return {
          passed:
            n1.body?.whatsapp_opt_in === null &&
            n2.body?.whatsapp_opt_in === null &&
            nullNudgeJobs.length === 0 &&
            w1.body?.whatsapp_opt_in === true &&
            wOmit.body?.whatsapp_opt_in === true &&
            wFalse.body?.whatsapp_opt_in === false &&
            cronOut.waCalls.filter((c) => c.leadId === w1.body?.lead_id).length === 0 &&
            stage1After?.status === 'suppressed',
          detail: {
            omittedStaysNull: n1.body?.whatsapp_opt_in === null && n2.body?.whatsapp_opt_in === null,
            omittedNudgeJobs: nullNudgeJobs.length,
            omittedAfterTruePreserved: wOmit.body?.whatsapp_opt_in === true,
            explicitWithdrawalOptIn: wFalse.body?.whatsapp_opt_in,
            cronWaCallsAfterWithdrawal: cronOut.waCalls.filter((c) => c.leadId === w1.body?.lead_id).length,
            pendingNudgeAfterWithdrawal: stage1After?.status,
          },
        };
      }
    );

    await recordCheck(
      'C2_phone_stop_opt_out_and_auditable_reconsent',
      'Phone-level STOP blocks web re-opt-in; auditable clearWhatsAppOptOut restores eligibility',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const ph = nextSynthPhone('C2');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('C2');

        await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        await recordWhatsAppOptOut(ph.phone, 'keyword_stop', 'STOP', mainPool);

        // Attempt web re-submission with whatsapp_opt_in: true — must stay suppressed!
        const blocked = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const blockedDiffSess = await h.submit(makeLeadBody({ session_id: nextSynthSession('C2_diff'), whatsapp_phone: ph.phone, whatsapp_opt_in: true }));

        // Auditable reconsent via approved mechanism
        await clearWhatsAppOptOut(ph.phone, mainPool);
        const consentAfter = (
          await observerPool.query<{ opt_in_status: boolean; suppressed: boolean; consent_source: string | null }>(
            'SELECT opt_in_status, suppressed, consent_source FROM whatsapp_consents WHERE phone_key = $1',
            [ph.phoneKey]
          )
        ).rows[0];

        // Fresh journey after expiry can now opt in
        const rPostReconsent = await h.submit(
          makeLeadBody({ session_id: nextSynthSession('C2_re'), whatsapp_phone: ph.phone, whatsapp_opt_in: true })
        );

        return {
          passed:
            blocked.body?.whatsapp_opt_in === false &&
            blocked.body?.whatsapp_opt_out === true &&
            blocked.body?.whatsapp_suppressed === true &&
            blockedDiffSess.body?.whatsapp_opt_in === false &&
            blockedDiffSess.body?.whatsapp_suppressed === true &&
            consentAfter?.opt_in_status === true &&
            consentAfter?.suppressed === false &&
            consentAfter?.consent_source === 'inbound_whatsapp_start' &&
            rPostReconsent.body?.whatsapp_opt_in === true &&
            rPostReconsent.body?.whatsapp_suppressed === false,
          detail: {
            blockedSameSession: blocked.body?.whatsapp_opt_out === true && blocked.body?.whatsapp_suppressed === true,
            blockedDiffSession: blockedDiffSess.body?.whatsapp_opt_out === true && blockedDiffSess.body?.whatsapp_suppressed === true,
            reconsentSource: consentAfter?.consent_source,
            postReconsentOptIn: rPostReconsent.body?.whatsapp_opt_in,
          },
        };
      }
    );

    await recordCheck(
      'C3_meta_131049_duplicate_and_different_session',
      'Duplicate & different-session submissions cannot bypass unresolved Meta 131049 restriction or trigger retry',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const ph = nextSynthPhone('C3');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('C3');

        const r1 = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const id1 = r1.body?.lead_id as number;

        // Mark stage 1 dead_letter with 131049 (simulating permanent Meta rejection)
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs
           SET status = 'dead_letter', last_error_code = '131049', last_error_message = 'Marketing frequency cap', attempts = 1
           WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
          [id1]
        );
        // Age other pending jobs due
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute'
           WHERE lead_id = $1 AND status = 'pending'`,
          [id1]
        );

        // Same-session duplicate and different-session new submission
        const rDup = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const rDiff = await h.submit(makeLeadBody({ session_id: nextSynthSession('C3_diff'), whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const idDiff = rDiff.body?.lead_id as number;

        await mainPool.query(`UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '45 minutes' WHERE id = ANY($1::int[])`, [[id1, idDiff]]);
        const cronOut = await runCronForTest(mainPool);

        const deadJobAfter = (
          await observerPool.query<{ status: string; attempts: number }>(
            `SELECT status, attempts FROM whatsapp_outbound_jobs WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
            [id1]
          )
        ).rows[0];

        return {
          passed:
            rDup.body?.deduplicated === true &&
            rDiff.body?.deduplicated === false &&
            deadJobAfter?.status === 'dead_letter' &&
            deadJobAfter?.attempts === 1 &&
            cronOut.waCalls.filter((c) => c.leadId === id1 || c.leadId === idDiff).length === 0,
          detail: {
            dupReusedLead: rDup.body?.deduplicated === true,
            deadLetterRetried: deadJobAfter?.attempts !== 1,
            cronWaCallsForRestrictedPhone: cronOut.waCalls.filter((c) => c.leadId === id1 || c.leadId === idDiff).length,
          },
        };
      }
    );

    await recordCheck(
      'C4_meta_131049_beyond_72h_no_invented_cooldown',
      'Returning journey >72h (30 days later) remains blocked by unresolved 131049 log & job evidence',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const ph = nextSynthPhone('C4');
        trackPhone(tracker, ph.phoneKey);
        const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();

        // Seed 30-day-old lead + unreconciled 131049 message log (no dead_letter job needed to prove log guard too!)
        const oldLeadRes = await mainPool.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone,
            ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
            whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, nudge_anchor_at
          ) VALUES ($1,'Synth C4 Old',30,'26-35','Male','Mumbai','Metro',$2,
            'DIRECT','p0d3','test','t','lead',$3::text,TRUE,FALSE,FALSE,$3::timestamptz)
          RETURNING id`,
          [nextSynthSession('C4_old'), ph.phone, oldIso]
        );
        const oldLeadId = oldLeadRes.rows[0].id;
        trackLead(tracker, oldLeadId);

        const logRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_message_logs (
            channel, recipient_role, workflow, provider, phone_key, lead_id,
            status, accepted, delivery_confirmed, retryable, error_code, error_message,
            attempts, reconciled_at, created_at, updated_at
          ) VALUES ('whatsapp','lead','crestline_nudge_01_gentle','wanotifier',$1,$2,
            'rejected_permanent',FALSE,FALSE,FALSE,'131049','Frequency cap',1,NULL,$3::timestamptz,$3::timestamptz)
          RETURNING id`,
          [ph.phoneKey, oldLeadId, oldIso]
        );
        trackLog(tracker, logRes.rows[0].id);

        // Fresh returning journey 30 days later
        const rNew = await h.submit(makeLeadBody({ session_id: nextSynthSession('C4_new'), whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const newLeadId = rNew.body?.lead_id as number;
        const preScheduledCount = (await getJobsForPhone(observerPool, ph.phoneKey)).filter((j) => j.lead_id === newLeadId).length;

        // Make new lead & its pre-scheduled stage 1 nudge due for cron check
        await mainPool.query(`UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '45 minutes' WHERE id = $1`, [newLeadId]);
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute'
           WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
          [newLeadId]
        );

        const cronOut = await runCronForTest(mainPool);
        const stage1After = (await getJobsForPhone(observerPool, ph.phoneKey)).find(
          (j) => j.lead_id === newLeadId && j.workflow === 'crestline_nudge_01_gentle'
        );

        return {
          passed:
            rNew.statusCode === 201 &&
            cronOut.waCalls.filter((c) => c.leadId === newLeadId).length === 0 &&
            stage1After?.status === 'cancelled' &&
            stage1After?.cancel_reason === 'prior_nudge_marketing_restricted_131049',
          detail: {
            returningLeadCreated: rNew.statusCode === 201,
            notePreScheduledByLeadCapture: preScheduledCount,
            cronWaCallsSent: cronOut.waCalls.filter((c) => c.leadId === newLeadId).length,
            stage1FinalStatus: stage1After?.status,
            stage1CancelReason: stage1After?.cancel_reason,
          },
        };
      }
    );

    await recordCheck(
      'C5_meta_131049_utility_confirmation_unaffected',
      'Transactional utility booking confirmation still sends on a phone with unresolved Meta 131049 marketing restriction',
      async () => {
        const h = buildLeadHarness(mainPool, tracker);
        const ph = nextSynthPhone('C5');
        trackPhone(tracker, ph.phoneKey);
        const r1 = await h.submit(makeLeadBody({ session_id: nextSynthSession('C5'), whatsapp_phone: ph.phone, whatsapp_opt_in: true }));
        const leadId = r1.body?.lead_id as number;

        // Add unresolved 131049 marketing rejection
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs SET status='dead_letter', last_error_code='131049'
           WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
          [leadId]
        );

        const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
        const notif = await handlePostBookingNotifications(
          {
            bookingType: 'cal_id',
            lead: { id: leadId, name: 'Synth C5', phone: ph.phone, whatsapp_opt_in: true },
            downlineId: null,
            eventName: 'Synth Utility Call',
            eventStartUtc: futureIso,
            leadJoinUrl: 'https://example.invalid/c5',
            bookingRef: `CAL-C5-${leadId}`,
            bookingKeySuffix: `cal:p0d3_c5_${RUN_ID}`,
          },
          {
            runner: bookingPool,
            getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
            sendWhatsAppNotification: async (req) => makeAcceptedWhatsAppResult(req.workflow, `c5_util_${leadId}`),
          }
        );

        return {
          passed: notif.leadConfirmed === true,
          detail: {
            utilityBookingConfirmationAccepted: notif.leadConfirmed,
            nudgesCancelled: notif.nudgesCancelled,
          },
        };
      }
    );

    // =========================================================================
    // GROUP 6: Advisory Locks, Timeout, Rollback & Query Plans (K1-K5)
    // =========================================================================

    await recordCheck(
      'K1_same_phone_serialization_different_phone_parallel',
      'Phone-level advisory lock serializes same phone and does NOT block different phone',
      async () => {
        const phA = nextSynthPhone('K1A');
        const phB = nextSynthPhone('K1B');
        trackPhone(tracker, phA.phoneKey);
        trackPhone(tracker, phB.phoneKey);
        const { client: holder } = createP0dAuthorizedClient(rawUrl);
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
            'lead_capture_phone',
            phA.phoneKey,
          ]);

          const h = buildLeadHarness(mainPool, tracker);

          // 1. Submit phoneB WHILE holder still holds phoneA lock — must succeed immediately without blocking.
          const startB = performance.now();
          const rB = await h.submit(makeLeadBody({ session_id: nextSynthSession('K1B'), whatsapp_phone: phB.phone }));
          const elapsedB = Math.round(performance.now() - startB);

          // 2. Start phoneA submission — must wait on holder's advisory lock until released.
          const startA = performance.now();
          let finishedA = false;
          const pA = h
            .submit(makeLeadBody({ session_id: nextSynthSession('K1A'), whatsapp_phone: phA.phone }))
            .then(
              (out) => {
                finishedA = true;
                return { ok: true as const, out, elapsedMs: Math.round(performance.now() - startA), error: null as string | null };
              },
              (err) => {
                finishedA = true;
                return {
                  ok: false as const,
                  out: null,
                  elapsedMs: Math.round(performance.now() - startA),
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            );

          // Poll briefly (<= 1.2s, well inside 3s lock_timeout) for a waiting advisory lock in pg_locks.
          let sawBlockedAdvisoryLock = false;
          for (let attempt = 0; attempt < 8; attempt += 1) {
            await sleep(120);
            const waitRes = await observerPool.query<{ c: string }>(
              `SELECT COUNT(*)::text AS c FROM pg_locks WHERE locktype = 'advisory' AND granted = FALSE`
            );
            if (Number(waitRes.rows[0]?.c ?? 0) > 0) {
              sawBlockedAdvisoryLock = true;
              break;
            }
          }
          const blockedBeforeRelease = !finishedA;

          // Release phoneA lock immediately and await pA.
          await holder.query('COMMIT');
          const resA = await pA;

          return {
            passed:
              rB.statusCode === 201 &&
              blockedBeforeRelease &&
              sawBlockedAdvisoryLock &&
              resA.ok &&
              resA.out.statusCode === 201,
            detail: {
              bCompletedWhileAHold: rB.statusCode === 201,
              phoneBElapsedMs: elapsedB,
              blockedBeforeRelease,
              sawBlockedAdvisoryLock,
              phoneAOk: resA.ok,
              phoneAStatus: resA.ok ? resA.out.statusCode : null,
              phoneAError: resA.error,
              phoneAElapsedMs: resA.elapsedMs,
            },
          };
        } finally {
          await holder.query('ROLLBACK').catch(() => {});
          await holder.end().catch(() => {});
        }
      }
    );

    await recordCheck(
      'K2_lock_timeout_3000ms_sqlstate_55p03_and_recovery',
      'Configured 3000ms lock_timeout raises SQLSTATE 55P03, rolls back cleanly & subsequent submission succeeds',
      async () => {
        const ph = nextSynthPhone('K2');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('K2');
        const { client: holder } = createP0dAuthorizedClient(rawUrl);
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
            'lead_capture_phone',
            ph.phoneKey,
          ]);

          const h = buildLeadHarness(mainPool, tracker);
          const start = performance.now();
          let caughtCode: string | null = null;
          let caughtMsg = '';
          try {
            await h.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
          } catch (err) {
            caughtCode = extractSqlState(err);
            caughtMsg = err instanceof Error ? err.message : String(err);
          }
          const elapsedMs = Math.round(performance.now() - start);

          // Verify zero partial rows after timeout rollback
          const leadsCnt = Number(
            (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM leads WHERE session_id = $1`, [sid])).rows[0].c
          );
          const sessCnt = Number(
            (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM funnel_sessions WHERE session_id = $1`, [sid])).rows[0].c
          );
          const telCnt = Number(
            (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM telemetry_events WHERE session_id = $1`, [sid])).rows[0].c
          );
          const consentCnt = Number(
            (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM whatsapp_consents WHERE phone_key = $1`, [ph.phoneKey])).rows[0].c
          );

          await holder.query('COMMIT');

          // Subsequent healthy submission succeeds
          const rHealthy = await h.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

          return {
            passed:
              caughtCode === '55P03' &&
              elapsedMs >= 2500 &&
              elapsedMs <= 6000 &&
              leadsCnt === 0 &&
              sessCnt === 0 &&
              telCnt === 0 &&
              consentCnt === 0 &&
              rHealthy.statusCode === 201,
            detail: {
              sqlState: caughtCode,
              elapsedMs,
              messageSample: caughtMsg.slice(0, 120),
              partialLeads: leadsCnt,
              partialSessions: sessCnt,
              partialTelemetry: telCnt,
              partialConsents: consentCnt,
              subsequentHealthyStatus: rHealthy.statusCode,
            },
          };
        } finally {
          await holder.query('ROLLBACK').catch(() => {});
          await holder.end().catch(() => {});
        }
      }
    );

    await recordCheck(
      'K3_mid_transaction_failure_full_rollback',
      'Mid-transaction failure rolls back lead, session, telemetry & consent; healthy retry succeeds',
      async () => {
        const ph = nextSynthPhone('K3');
        trackPhone(tracker, ph.phoneKey);
        const sid = nextSynthSession('K3');

        const failingHarness = buildLeadHarness(mainPool, tracker, {
          txWrapper: (fn) =>
            runPoolTx(mainPool, async (client) => {
              const wrappedClient: QueryRunner = {
                query: async <T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => {
                  if (text.includes('INSERT INTO telemetry_events')) {
                    throw new Error('SYNTHETIC_MID_TX_FAILURE');
                  }
                  return client.query<T>(text, values);
                },
              };
              return fn(wrappedClient);
            }),
        });

        let threw = false;
        try {
          await failingHarness.submitRaw(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));
        } catch (err) {
          threw = err instanceof Error && err.message.includes('SYNTHETIC_MID_TX_FAILURE');
        }

        const leadsCnt = Number(
          (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM leads WHERE session_id = $1`, [sid])).rows[0].c
        );
        const sessCnt = Number(
          (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM funnel_sessions WHERE session_id = $1`, [sid])).rows[0].c
        );
        const telCnt = Number(
          (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM telemetry_events WHERE session_id = $1`, [sid])).rows[0].c
        );
        const consentCnt = Number(
          (await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM whatsapp_consents WHERE phone_key = $1`, [ph.phoneKey])).rows[0].c
        );

        const healthyHarness = buildLeadHarness(mainPool, tracker);
        const rHealthy = await healthyHarness.submit(makeLeadBody({ session_id: sid, whatsapp_phone: ph.phone }));

        return {
          passed:
            threw &&
            leadsCnt === 0 &&
            sessCnt === 0 &&
            telCnt === 0 &&
            consentCnt === 0 &&
            rHealthy.statusCode === 201,
          detail: {
            midTxErrorThrown: threw,
            partialLeads: leadsCnt,
            partialSessions: sessCnt,
            partialTelemetry: telCnt,
            partialConsents: consentCnt,
            subsequentHealthyStatus: rHealthy.statusCode,
          },
        };
      }
    );

    await recordCheck(
      'K4_no_leaked_advisory_locks_or_open_tx',
      'Zero advisory locks or idle-in-transaction sessions remain after concurrency tests',
      async () => {
        const locksRes = await observerPool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_locks WHERE locktype = 'advisory'`
        );
        const openTxRes = await observerPool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
        );
        const lockCnt = Number(locksRes.rows[0]?.count ?? -1);
        const txCnt = Number(openTxRes.rows[0]?.count ?? -1);
        return {
          passed: lockCnt === 0 && txCnt === 0,
          detail: { remainingAdvisoryLocks: lockCnt, remainingOpenTransactions: txCnt },
        };
      }
    );

    await recordCheck(
      'K5_sql_query_plans_and_timestamp_audit',
      'EXPLAIN ANALYZE plans captured for active-journey, booking, anchor, cron nudge & 131049 queries',
      async () => {
        const activeCalSqlL = buildActiveCalBookingSql('l');
        const activeCalSqlLb = buildActiveCalBookingSql('l_b');
        const activeWrSql = buildActiveWebinarRegistrationSql('wr', 'l_wr');
        const normLeadPhoneSqlL = buildNormalizedPhoneSql('l.phone');
        const normWrPhoneSql = buildNormalizedPhoneSql('wr.phone');
        const normLbPhoneSql = buildNormalizedPhoneSql('l_b.phone');
        const normJobPhoneSql = buildNormalizedPhoneSql("COALESCE(NULLIF(j.phone_key, ''), j.destination_phone)");
        const normLogPhoneSql = buildNormalizedPhoneSql('wml.phone_key');
        const samplePhone = '9000000001';
        const sampleSid = 'p0d3_plan_sample';

        const collectPlan = async (label: string, sql: string, params: unknown[]) => {
          const res = await observerPool.query<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown>; 'Execution Time': number; 'Planning Time': number }> }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
            params
          );
          const top = res.rows[0]['QUERY PLAN'][0];
          const nodeTypes: string[] = [];
          const indexNames: string[] = [];
          const walk = (node: Record<string, unknown>) => {
            if (typeof node['Node Type'] === 'string') nodeTypes.push(node['Node Type']);
            if (typeof node['Index Name'] === 'string') indexNames.push(node['Index Name']);
            if (Array.isArray(node.Plans)) {
              for (const child of node.Plans) {
                if (child && typeof child === 'object') walk(child as Record<string, unknown>);
              }
            }
          };
          walk(top.Plan);
          return {
            label,
            planningTimeMs: top['Planning Time'],
            executionTimeMs: top['Execution Time'],
            nodeTypes: [...new Set(nodeTypes)],
            indexNames: [...new Set(indexNames)],
          };
        };

        const plans = [
          await collectPlan(
            'leadCapture_active_journey',
            `SELECT l.id FROM leads l LEFT JOIN downlines d ON d.id = l.assigned_downline_id
             WHERE l.session_id = $1 AND ${normLeadPhoneSqlL} = $2
               AND ((l.booking_status = 'lead' AND l.nudge_cancelled_at IS NULL AND l.booking_cancelled_at IS NULL
                 AND COALESCE(l.nudge_anchor_at, l.created_at::timestamptz) >= NOW() - INTERVAL '72 hours')
                 OR ${activeCalSqlL}
                 OR EXISTS (SELECT 1 FROM webinar_registrations wr LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                   WHERE wr.lead_id = l.id AND ${activeWrSql}))
             ORDER BY l.id DESC LIMIT 1`,
            [sampleSid, samplePhone]
          ),
          await collectPlan(
            'leadCapture_phone_wide_booking',
            `SELECT id FROM (
               SELECT wr.id FROM webinar_registrations wr LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
               WHERE ${normWrPhoneSql} = $1 AND ${activeWrSql}
               UNION ALL
               SELECT l_b.id FROM leads l_b WHERE ${normLbPhoneSql} = $1 AND ${activeCalSqlLb}
             ) active_bookings LIMIT 1`,
            [samplePhone]
          ),
          await collectPlan(
            'leadCapture_prior_nudge_anchor',
            `SELECT COALESCE(nudge_anchor_at, created_at::timestamptz) AS anchor_at
             FROM leads
             WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
               AND booking_status = 'lead' AND nudge_cancelled_at IS NULL AND booking_cancelled_at IS NULL
               AND COALESCE(nudge_anchor_at, created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
             ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC LIMIT 1`,
            [samplePhone]
          ),
          await collectPlan(
            'cron_131049_job_and_log_check',
            `SELECT j.id FROM whatsapp_outbound_jobs j
             WHERE ${normJobPhoneSql} = $1 AND j.workflow = ANY($2::text[])
               AND j.status = 'dead_letter' AND j.last_error_code = '131049' LIMIT 1`,
            [samplePhone, [...NUDGE_WORKFLOWS]]
          ),
          await collectPlan(
            'cron_131049_log_check',
            `SELECT wml.id FROM whatsapp_message_logs wml
             WHERE ${normLogPhoneSql} = $1 AND wml.workflow = ANY($2::text[])
               AND wml.error_code = '131049' AND wml.status IN ('dead_letter', 'rejected_permanent')
               AND wml.reconciled_at IS NULL LIMIT 1`,
            [samplePhone, [...NUDGE_WORKFLOWS]]
          ),
        ];

        // Also confirm leads.created_at is valid ISO timestamptz-castable across synthetic rows
        const castRes = await observerPool.query<{ total: string; non_null_cast: string }>(
          `SELECT COUNT(*)::text AS total, COUNT(created_at::timestamptz)::text AS non_null_cast FROM leads`
        );
        const tzRes = await observerPool.query<{ tz: string }>(`SHOW TimeZone`);

        return {
          passed: plans.length === 5 && castRes.rows[0].total === castRes.rows[0].non_null_cast,
          detail: {
            note: 'Small synthetic fixture plans only; do NOT extrapolate to production-scale cardinality without representative data.',
            serverTimeZone: tzRes.rows[0]?.tz,
            createdAtCastCheck: castRes.rows[0],
            plans,
          },
        };
      }
    );
  } finally {
    // =========================================================================
    // Exact synthetic fixture cleanup in foreign-key-safe order
    // (No TRUNCATE, no DDL, no trigger/constraint disabling)
    // =========================================================================
    const cleanupDetails: Record<string, unknown> = {
      deletedMessageLogs: 0,
      deletedJobs: 0,
      deletedWebinarRegistrations: 0,
      deletedTelemetryEvents: 0,
      deletedLeads: 0,
      deletedFunnelSessions: 0,
      deletedConsents: 0,
      deletedOptOuts: 0,
      deletedReferrals: 0,
      deletedDownlines: 0,
      deletedAppMeta: 0,
    };

    try {
      // Collect any extra job/log IDs created indirectly for tracked leads/phones/downlines
      if (tracker.phoneKeys.length > 0) {
        const extraLeads = await observerPool.query<{ id: number; session_id: string }>(
          `SELECT id, session_id FROM leads
           WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ANY($1::text[])`,
          [tracker.phoneKeys]
        );
        for (const r of extraLeads.rows) {
          trackLead(tracker, r.id);
          trackSession(tracker, r.session_id);
        }
      }
      if (tracker.leadIds.length > 0 || tracker.phoneKeys.length > 0 || tracker.downlineIds.length > 0) {
        const extraLogs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_message_logs
           WHERE ($1::int[] IS NOT NULL AND lead_id = ANY($1::int[]))
              OR ($2::text[] IS NOT NULL AND phone_key = ANY($2::text[]))
              OR ($3::int[] IS NOT NULL AND downline_id = ANY($3::int[]))`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds]
        );
        for (const r of extraLogs.rows) trackLog(tracker, r.id);

        const extraJobs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_outbound_jobs
           WHERE ($1::int[] IS NOT NULL AND lead_id = ANY($1::int[]))
              OR ($2::text[] IS NOT NULL AND phone_key = ANY($2::text[]))
              OR ($3::int[] IS NOT NULL AND downline_id = ANY($3::int[]))`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds]
        );
        for (const r of extraJobs.rows) trackJob(tracker, r.id);
      }

      if (tracker.logIds.length > 0) {
        const d = await observerPool.query('DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])', [tracker.logIds]);
        cleanupDetails.deletedMessageLogs = d.rowCount ?? 0;
      }
      if (tracker.jobIds.length > 0) {
        const d = await observerPool.query('DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])', [tracker.jobIds]);
        cleanupDetails.deletedJobs = d.rowCount ?? 0;
      }
      if (tracker.webinarRegIds.length > 0) {
        const d = await observerPool.query('DELETE FROM webinar_registrations WHERE id = ANY($1::int[])', [tracker.webinarRegIds]);
        cleanupDetails.deletedWebinarRegistrations = d.rowCount ?? 0;
      }
      if (tracker.leadIds.length > 0 || tracker.sessionIds.length > 0) {
        const d = await observerPool.query(
          `DELETE FROM telemetry_events WHERE lead_id = ANY($1::int[]) OR session_id = ANY($2::text[])`,
          [tracker.leadIds, tracker.sessionIds]
        );
        cleanupDetails.deletedTelemetryEvents = d.rowCount ?? 0;
      }
      if (tracker.leadIds.length > 0) {
        const d = await observerPool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [tracker.leadIds]);
        cleanupDetails.deletedLeads = d.rowCount ?? 0;
      }
      if (tracker.sessionIds.length > 0) {
        const d = await observerPool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [tracker.sessionIds]);
        cleanupDetails.deletedFunnelSessions = d.rowCount ?? 0;
      }
      if (tracker.phoneKeys.length > 0) {
        const dC = await observerPool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
        cleanupDetails.deletedConsents = dC.rowCount ?? 0;
        const dO = await observerPool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
        cleanupDetails.deletedOptOuts = dO.rowCount ?? 0;
        const dR = await observerPool.query('DELETE FROM whatsapp_referrals WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
        cleanupDetails.deletedReferrals = dR.rowCount ?? 0;
      }
      if (tracker.downlineIds.length > 0) {
        const d = await observerPool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [tracker.downlineIds]);
        cleanupDetails.deletedDownlines = d.rowCount ?? 0;
      }
      if (tracker.appMetaCreatedLastAssigned) {
        const d = await observerPool.query("DELETE FROM app_meta WHERE key = 'last_assigned_slot'");
        cleanupDetails.deletedAppMeta = d.rowCount ?? 0;
      }

      await mainPool.end().catch(() => {});
      await bookingPool.end().catch(() => {});

      const nonEmptyTables: Array<{ table: string; rowCount: number }> = [];
      for (const table of EXPECTED_APPLICATION_TABLE_NAMES) {
        const cnt = await observerPool.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM "public"."${table}"`
        );
        const n = Number(cnt.rows[0]?.c ?? 0);
        if (n > 0) nonEmptyTables.push({ table, rowCount: n });
      }

      const locksRes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_locks WHERE locktype = 'advisory'`
      );
      const openTxRes = await observerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
      );

      cleanupDetails.nonEmptyTablesAfterCleanup = nonEmptyTables;
      cleanupDetails.remainingAdvisoryLocks = Number(locksRes.rows[0]?.count ?? 0);
      cleanupDetails.remainingOpenTransactions = Number(openTxRes.rows[0]?.count ?? 0);
    } catch (cleanupErr) {
      cleanupDetails.cleanupError = redactP0dSecrets(
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        rawUrl
      );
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

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[P0-D.3] FAILED: ${redactP0dSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
});
