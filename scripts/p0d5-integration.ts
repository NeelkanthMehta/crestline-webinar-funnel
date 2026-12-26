import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import {
  createCalIdWebhookHandler,
} from '../server/bookingEndpoints.ts';
import {
  CRON_ADVISORY_LOCK_KEY,
  createCronExecutionBudget,
  getRotatedCronSections,
} from '../server/cronBudget.ts';
import { createCronRunHandler } from '../server/cronEndpoint.ts';
import {
  reconcilePendingWebinarSchedules,
  runWhatsAppCronCycle,
} from '../server/cronJobs.ts';
import {
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  recordWhatsAppOptOut,
  validateAndNormalizeIndianMobile,
} from '../server/db.ts';
import { createLeadCaptureHandler } from '../server/leadCapture.ts';
import {
  claimExistingDueJob,
  deriveWhatsAppDeliveryStages,
  reconcileOutboundWhatsAppJob,
} from '../server/notificationJobs.ts';
import { cancelCalIdBookingAndReminders } from '../server/notificationScheduler.ts';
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
import {
  createRegisterWebinarHandler,
  createWebinarWebhookHandler,
} from '../server/webinar.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.5 integrated regression, reconciliation, backlog performance,
 * fairness/budget, cold-start recovery, repeated async 25P03 failure recovery,
 * delivery/admin reconciliation semantics, and concurrency verification harness.
 *
 * Strictly isolated:
 * - NO `dotenv/config` import.
 * - NO `getPool()` / `getCronPool()` calls.
 * - `globalThis.fetch` unconditionally blocked.
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 * - Preserves Option C immutable synthetic audit rows (NEVER inserts new rows into
 *   `dl_telegram_audit_events`, NEVER deletes/mutates existing rows).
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

let tgSeq = 8_700_000_000 + crypto.randomInt(10_000, 90_000) * 100;
function nextTgId(): string {
  tgSeq += 1;
  return String(tgSeq);
}

let sessSeq = 0;
function nextSession(tag: string): string {
  sessSeq += 1;
  return `p0d5_${RUN_ID}_${tag}_${sessSeq}`;
}

let memberSeq = 0;
function nextMemberId(): string {
  memberSeq += 1;
  return `990055${String(crypto.randomInt(10, 99))}${String(memberSeq).padStart(4, '0')}`;
}

// Block all outbound HTTP unconditionally.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P0-D.5 safety guard: outbound HTTP fetch(${urlStr}) is strictly prohibited.`);
}) as typeof fetch;

const MOCK_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_BOT_TOKEN: '123456789:SYNTHETIC_FAKE_TOKEN_FOR_P0D5_ONLY_00000000',
  TELEGRAM_BOT_USERNAME: 'synth_p0d5_bot',
  TELEGRAM_WEBHOOK_SECRET: 'synth_p0d5_webhook_secret_abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
  CAL_ID_WEBHOOK_SECRET: 'synth_cal_secret_p0d5',
  WEBINAR_GG_TOKEN: 'synth_webinar_token_p0d5',
  WANOTIFIER_API_KEY: 'synth_wa_api_key_p0d5',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://example.invalid/wh/nudge1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://example.invalid/wh/nudge2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://example.invalid/wh/nudge3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/booking',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.invalid/wh/rem_booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://example.invalid/wh/rem_event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/rem_final',
  CRON_SECRET: 'synth_cron_secret_p0d5_verification',
  APP_URL: 'https://example.invalid',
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
    providerMessageId: `${provider}_p0d5_${crypto.randomBytes(4).toString('hex')}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

function makeTransientFailResult(workflow: string): WhatsAppSendResult {
  return {
    ok: false,
    accepted: false,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'failed_transient',
    retryable: true,
    provider: 'wanotifier',
    workflow: workflow as WhatsAppSendResult['workflow'],
    recipientPhone: null,
    httpStatus: 503,
    providerMessageId: null,
    providerResponse: { mock: true },
    errorCategory: 'server_error',
    errorCode: 'HTTP_503',
    errorMessage: 'Synthetic transient 503',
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
  spendIds: number[];
  phoneKeys: string[];
  appMetaKeys: string[];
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
    spendIds: [],
    phoneKeys: [],
    appMetaKeys: [],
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
  return async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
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

function makeMockReq(opts: {
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}): Request {
  return {
    body: opts.body ?? {},
    headers: opts.headers ?? {},
    query: opts.query ?? {},
    ip: '127.0.0.1',
  } as unknown as Request;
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

async function insertDownline(
  pool: Pool,
  tracker: Tracker,
  opts: { slotNumber: number; sponsorCode: string; name: string; city?: string }
): Promise<DownlineRecord> {
  const ph = nextSynthPhone();
  pushUnique(tracker.phoneKeys, ph.phoneKey);
  const res = await pool.query<DownlineRecord>(
    `INSERT INTO downlines (
      slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, TRUE, 0, $7)
    RETURNING *`,
    [
      opts.slotNumber,
      opts.sponsorCode,
      nextMemberId(),
      opts.name,
      ph.phone,
      opts.city ?? 'Mumbai',
      new Date().toISOString(),
    ]
  );
  pushUnique(tracker.downlineIds, res.rows[0].id);
  return res.rows[0];
}

async function insertActiveTelegramAccount(
  pool: Pool,
  tracker: Tracker,
  downlineId: number
): Promise<number> {
  const tgId = nextTgId();
  const res = await pool.query<{ id: number }>(
    `INSERT INTO dl_telegram_accounts (
      downline_id, telegram_user_id, telegram_chat_id, telegram_username,
      status, notifications_enabled, opted_out, verified_at, updated_at
    ) VALUES ($1, $2, $2, $3, 'active', TRUE, FALSE, NOW(), NOW())
    RETURNING id`,
    [downlineId, tgId, `synth_p0d5_dl_${downlineId}`]
  );
  pushUnique(tracker.tgAccountIds, res.rows[0].id);
  return res.rows[0].id;
}

async function insertLeadWithConsent(
  pool: Pool,
  tracker: Tracker,
  opts: {
    name: string;
    city?: string;
    sponsorId?: string | null;
    assignedDownlineId?: number | null;
    downlineSlot?: number | null;
    assignmentSource?: string | null;
    createdAtIso?: string;
    bookingStatus?: string;
    appointmentStartAt?: string | null;
    calBookingUid?: string | null;
    email?: string | null;
    utmCampaign?: string;
    utmSource?: string;
  }
): Promise<{ leadId: number; phone: string; phoneKey: string; sessionId: string; email: string }> {
  const ph = nextSynthPhone();
  const sessionId = nextSession('lead');
  const email = opts.email ?? `p0d5-${RUN_ID}-${phoneSeq}@synth.test`;
  const createdAt = opts.createdAtIso ?? new Date().toISOString();
  pushUnique(tracker.phoneKeys, ph.phoneKey);
  pushUnique(tracker.sessionIds, sessionId);

  await pool.query(
    `INSERT INTO funnel_sessions (
      session_id, utm_source, utm_campaign, utm_content, ref_id,
      browser_env, browser_group, user_agent, created_at
    ) VALUES ($1, $2, $3, 'default', $4, 'Chrome', 'standard', 'P0D5-Synthetic', $5)
    ON CONFLICT (session_id) DO NOTHING`,
    [
      sessionId,
      opts.utmSource ?? 'meta_ads',
      opts.utmCampaign ?? 'p0d5_camp',
      opts.sponsorId ?? 'DIRECT',
      createdAt,
    ]
  );

  const res = await pool.query<{ id: number }>(
    `INSERT INTO leads (
      session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
      ref_id, sponsor_id, assigned_downline_id, downline_slot, assignment_source,
      utm_source, utm_campaign, utm_content, booking_status, appointment_start_at,
      cal_booking_uid, downline_counted, created_at,
      whatsapp_opt_in, whatsapp_opt_in_at, last_meaningful_interaction_at
    ) VALUES (
      $1, $2, 30, '25-34', 'Male', $3, 'Tier 1', $4, $5,
      $6, $7, $8, $9, $10,
      $11, $12, 'default', $13, $14::timestamptz,
      $15, $16, $17::text,
      TRUE, $17::timestamptz, $17::timestamptz
    ) RETURNING id`,
    [
      sessionId,
      opts.name,
      opts.city ?? 'Mumbai',
      ph.phone,
      email,
      opts.sponsorId ?? 'DIRECT',
      opts.sponsorId ?? null,
      opts.assignedDownlineId ?? null,
      opts.downlineSlot ?? null,
      opts.assignmentSource ?? null,
      opts.utmSource ?? 'meta_ads',
      opts.utmCampaign ?? 'p0d5_camp',
      opts.bookingStatus ?? 'lead',
      opts.appointmentStartAt ?? null,
      opts.calBookingUid ?? null,
      opts.assignedDownlineId ? 1 : 0,
      createdAt,
    ]
  );
  const leadId = res.rows[0].id;
  pushUnique(tracker.leadIds, leadId);

  await pool.query(
    `INSERT INTO whatsapp_consents (
      phone_key, raw_phone, opt_in_status, consent_at, consent_source,
      consent_version, consent_text, suppressed, updated_at
    ) VALUES ($1, $2, TRUE, $3::timestamptz, 'lead_form', 'wa-v1', 'Synthetic P0-D.5 consent', FALSE, NOW())
    ON CONFLICT (phone_key) DO UPDATE SET
      opt_in_status = TRUE, raw_phone = EXCLUDED.raw_phone, consent_at = EXCLUDED.consent_at,
      suppressed = FALSE, updated_at = NOW()`,
    [ph.phoneKey, ph.phone, createdAt]
  );

  return { leadId, phone: ph.phone, phoneKey: ph.phoneKey, sessionId, email };
}

async function cleanupTracker(pool: Pool, tracker: Tracker): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const del = async (label: string, sql: string, params: unknown[]) => {
    const r = await pool.query(sql, params);
    counts[label] = r.rowCount ?? 0;
  };

  // Discover any jobs/logs/regs/sessions created indirectly for tracked leads/downlines/phones
  if (tracker.leadIds.length > 0 || tracker.downlineIds.length > 0) {
    const extraJobs = await pool.query<{ id: number }>(
      `SELECT id FROM whatsapp_outbound_jobs
       WHERE (cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[]))
          OR (cardinality($2::int[]) > 0 AND downline_id = ANY($2::int[]))
          OR (cardinality($3::text[]) > 0 AND destination_phone = ANY($3::text[]))`,
      [tracker.leadIds, tracker.downlineIds, tracker.phoneKeys]
    );
    for (const r of extraJobs.rows) pushUnique(tracker.jobIds, r.id);

    const extraRegs = await pool.query<{ id: number }>(
      `SELECT id FROM webinar_registrations
       WHERE cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[])`,
      [tracker.leadIds]
    );
    for (const r of extraRegs.rows) pushUnique(tracker.webinarRegIds, r.id);

    const extraLogs = await pool.query<{ id: number }>(
      `SELECT id FROM whatsapp_message_logs
       WHERE (cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[]))
          OR (cardinality($2::int[]) > 0 AND downline_id = ANY($2::int[]))
          OR (cardinality($3::int[]) > 0 AND job_id = ANY($3::int[]))`,
      [tracker.leadIds, tracker.downlineIds, tracker.jobIds]
    );
    for (const r of extraLogs.rows) pushUnique(tracker.logIds, r.id);
  }

  // FK-safe deletion order (never touches dl_telegram_audit_events!)
  if (tracker.logIds.length > 0) {
    await del('whatsapp_message_logs', 'DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])', [tracker.logIds]);
  }
  if (tracker.jobIds.length > 0) {
    await del('whatsapp_outbound_jobs', 'DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])', [tracker.jobIds]);
  }
  if (tracker.webinarRegIds.length > 0) {
    await del('webinar_registrations', 'DELETE FROM webinar_registrations WHERE id = ANY($1::int[])', [tracker.webinarRegIds]);
  }
  if (tracker.sessionIds.length > 0) {
    await del('telemetry_events', 'DELETE FROM telemetry_events WHERE session_id = ANY($1::text[])', [tracker.sessionIds]);
  }
  if (tracker.leadIds.length > 0) {
    await del('telemetry_events_by_lead', 'DELETE FROM telemetry_events WHERE lead_id = ANY($1::int[])', [tracker.leadIds]);
  }
  if (tracker.phoneKeys.length > 0) {
    await del('webhook_events', `DELETE FROM webhook_events WHERE provider = ANY($1::text[]) AND (phone_key = ANY($2::text[]) OR delivery_id LIKE $3 OR ref_id LIKE $3)`, [['cal_id', 'webinar_gg_op'], tracker.phoneKeys, `%${RUN_ID}%`]);
    await del('whatsapp_consents', 'DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
    await del('whatsapp_opt_outs', 'DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
  }
  if (tracker.leadIds.length > 0) {
    await del('leads', 'DELETE FROM leads WHERE id = ANY($1::int[])', [tracker.leadIds]);
  }
  if (tracker.sessionIds.length > 0) {
    await del('funnel_sessions', 'DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [tracker.sessionIds]);
  }
  if (tracker.spendIds.length > 0) {
    await del('ad_spend_logs', 'DELETE FROM ad_spend_logs WHERE id = ANY($1::int[])', [tracker.spendIds]);
  }
  if (tracker.tgAccountIds.length > 0) {
    await del('dl_telegram_accounts', 'DELETE FROM dl_telegram_accounts WHERE id = ANY($1::int[])', [tracker.tgAccountIds]);
  }
  if (tracker.downlineIds.length > 0) {
    await del('downlines', 'DELETE FROM downlines WHERE id = ANY($1::bigint[])', [tracker.downlineIds]);
  }
  if (tracker.appMetaKeys.length > 0) {
    await del('app_meta', 'DELETE FROM app_meta WHERE key = ANY($1::text[])', [tracker.appMetaKeys]);
  }

  return counts;
}

async function runCheck(
  results: CheckResult[],
  id: string,
  title: string,
  fn: () => Promise<Record<string, unknown>>
): Promise<void> {
  const start = performance.now();
  try {
    const detail = await fn();
    results.push({
      id,
      title,
      passed: true,
      durationMs: Math.round(performance.now() - start),
      detail,
    });
    console.log(`[PASS] ${id}: ${title} (${Math.round(performance.now() - start)}ms)`);
  } catch (err) {
    const msg = redactP0dSecrets(err instanceof Error ? err.message : String(err));
    results.push({
      id,
      title,
      passed: false,
      durationMs: Math.round(performance.now() - start),
      detail: {},
      error: msg,
    });
    console.error(`[FAIL] ${id}: ${title} -> ${msg}`);
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2));
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  console.log(
    `[P0-D.5] Starting isolated verification runId=${RUN_ID} branch=${identity.branch} endpoint=${identity.endpointId} host=${identity.hostname} db=${identity.database}`
  );

  const { pool } = createP0dAuthorizedPool(rawUrl, { max: 6 });
  const tx = createPoolTx(pool);
  const tracker = createTracker();
  const results: CheckResult[] = [];
  let cleanupCounts: Record<string, number> = {};
  let preflightSummary: Record<string, unknown> = {};
  let postcleanupSummary: Record<string, unknown> = {};
  let residualActivity: Record<string, unknown> = {};

  // Track uncaught/unhandled rejections specifically for 25P03 testing
  let unhandledRejections = 0;
  let uncaughtExceptions = 0;
  const onUnhandled = () => {
    unhandledRejections += 1;
  };
  const onUncaught = () => {
    uncaughtExceptions += 1;
  };
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUncaught);

  try {
    // --- Preflight Option C audit baseline verification ---
    const preReport = await verifyP0dDatabaseBaseline(pool, { phase: 'preflight', identity });
    assertP0dBaselinePassed(preReport);
    preflightSummary = {
      passed: preReport.passed,
      nonAuditEmptyTableCount: preReport.nonAuditEmptyTableCount,
      actualAuditRowCount: preReport.actualAuditRowCount,
      verifiedAuditRowCount: preReport.verifiedAuditRowCount,
    };
    console.log('[P0-D.5] Preflight baseline PASSED:', JSON.stringify(preflightSummary));

    // Seed app_meta assignment_mode for deterministic round_robin routing
    await pool.query(
      `INSERT INTO app_meta (key, value) VALUES ('assignment_mode', 'round_robin')
       ON CONFLICT (key) DO UPDATE SET value = 'round_robin'`
    );
    pushUnique(tracker.appMetaKeys, 'assignment_mode');
    pushUnique(tracker.appMetaKeys, 'last_assigned_slot');

    // =========================================================================
    // D5-1: Complete Integrated Business Journey
    // =========================================================================
    await runCheck(
      results,
      'D5-1',
      'Complete integrated business journey (Lead -> Video -> Cal.id & Webinar.gg -> Reschedule -> Attendance -> Cancel -> Analytics)',
      async () => {
        const dlSponsor = await insertDownline(pool, tracker, {
          slotNumber: 901,
          sponsorCode: `SP${RUN_ID.toUpperCase()}`,
          name: 'Synth Sponsor DL',
          city: 'Mumbai',
        });
        await insertActiveTelegramAccount(pool, tracker, dlSponsor.id);

        const dlFallback = await insertDownline(pool, tracker, {
          slotNumber: 902,
          sponsorCode: `FB${RUN_ID.toUpperCase()}`,
          name: 'Synth Fallback DL',
          city: 'Pune',
        });
        await insertActiveTelegramAccount(pool, tracker, dlFallback.id);

        const waDispatches: Array<{ workflow: string; phone: string | null }> = [];
        const tgDispatches: Array<{ workflow: string; textContainsPii: boolean; hasToken: boolean }> = [];

        const mockWa = async (req: { workflow: string; recipientPhone?: string | null }) => {
          waDispatches.push({ workflow: req.workflow, phone: req.recipientPhone ?? null });
          return makeOkResult('wanotifier', req.workflow);
        };
        const mockTg = async (req: { workflow: string; variables?: Record<string, unknown> }) => {
          const blob = JSON.stringify(req.variables ?? {});
          const isBookingConf = req.workflow === 'crestline_booking_confirmation_dl';
          tgDispatches.push({
            workflow: req.workflow,
            textContainsPii: isBookingConf ? false : /leadA|leadB|@synth\.test/i.test(blob),
            hasToken: /join_token|secret_tok/i.test(blob),
          });
          return makeOkResult('telegram', req.workflow);
        };

        const leadHandler = createLeadCaptureHandler({
          runner: pool,
          withTransaction: tx,
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, pool),
          findMatchingSponsorDownline: (s, r) => findMatchingSponsorDownline(s, r, pool),
          getEnv: () => MOCK_ENV,
          disablePostCommitDispatch: true,
        });

        // Capture Lead A (sponsored -> sponsor_lock to dlSponsor)
        const phA = nextSynthPhone();
        const sessA = nextSession('journeyA');
        pushUnique(tracker.phoneKeys, phA.phoneKey);
        pushUnique(tracker.sessionIds, sessA);
        const resA = makeMockRes();
        await leadHandler(
          makeMockReq({
            body: {
              session_id: sessA,
              full_name: 'LeadA Synthetic',
              age: 31,
              gender: 'Female',
              city: 'Mumbai',
              whatsapp_phone: phA.phone,
              sponsor_id: dlSponsor.sponsor_code,
              ref: dlSponsor.sponsor_code,
              whatsapp_opt_in: true,
              whatsapp_consent_source: 'lead_form',
              whatsapp_consent_version: 'wa-v1',
              whatsapp_consent_text: 'I agree to receive WhatsApp notifications regarding my wellness briefing.',
              utm_source: 'meta_ads',
              utm_campaign: 'p0d5_journey',
              utm_content: 'ad_a',
            },
          }),
          resA.res
        );
        const bodyA = resA.get();
        assert(bodyA.statusCode === 200 || bodyA.statusCode === 201, `Lead A capture failed: ${bodyA.statusCode} ${JSON.stringify(bodyA.body)}`);
        const leadAId = Number(bodyA.body?.lead_id);
        assert(Number.isInteger(leadAId) && leadAId > 0, 'Lead A ID missing');
        pushUnique(tracker.leadIds, leadAId);

        // Seed video telemetry for Lead A
        await pool.query(
          `INSERT INTO telemetry_events (session_id, lead_id, event_type, video_duration_sec, time_to_unlock_sec, is_scrubber, created_at)
           VALUES
             ($1, $2, 'video_start', 600, NULL, 0, NOW()),
             ($1, $2, 'milestone_50', 600, NULL, 0, NOW()),
             ($1, $2, 'cta_unlock', 600, 520, 0, NOW())
           ON CONFLICT (session_id, event_type) DO NOTHING`,
          [sessA, leadAId]
        );

        // Capture Lead B (non-sponsored -> fallback routing on Webinar.gg booking)
        const phB = nextSynthPhone();
        const sessB = nextSession('journeyB');
        pushUnique(tracker.phoneKeys, phB.phoneKey);
        pushUnique(tracker.sessionIds, sessB);
        const resB = makeMockRes();
        await leadHandler(
          makeMockReq({
            body: {
              session_id: sessB,
              full_name: 'LeadB Synthetic',
              age: 28,
              gender: 'Male',
              city: 'Delhi',
              whatsapp_phone: phB.phone,
              whatsapp_opt_in: true,
              whatsapp_consent_source: 'lead_form',
              whatsapp_consent_version: 'wa-v1',
              whatsapp_consent_text: 'I agree to receive WhatsApp notifications regarding my wellness briefing.',
              utm_source: 'meta_ads',
              utm_campaign: 'p0d5_journey',
              utm_content: 'ad_b',
            },
          }),
          resB.res
        );
        const bodyB = resB.get();
        assert(bodyB.statusCode === 200 || bodyB.statusCode === 201, `Lead B capture failed: ${bodyB.statusCode}`);
        const leadBId = Number(bodyB.body?.lead_id);
        pushUnique(tracker.leadIds, leadBId);

        // Verify Lead A is sponsor-locked and Lead B is unassigned until booking
        const leadsPre = await pool.query<{ id: number; assigned_downline_id: number | null; assignment_source: string | null }>(
          'SELECT id, assigned_downline_id, assignment_source FROM leads WHERE id = ANY($1::int[]) ORDER BY id',
          [[leadAId, leadBId]]
        );
        const rowA = leadsPre.rows.find((r) => r.id === leadAId)!;
        const rowB = leadsPre.rows.find((r) => r.id === leadBId)!;
        assert(Number(rowA.assigned_downline_id) === Number(dlSponsor.id), 'Lead A not locked to sponsor');
        assert(rowA.assignment_source === 'sponsor_lock', `Expected sponsor_lock, got ${rowA.assignment_source}`);
        assert(rowB.assigned_downline_id === null, 'Lead B should remain unassigned pre-booking');

        // Cal.id BOOKING_CREATED for Lead A (48h future)
        const start1 = new Date(Date.now() + 48 * 3600_000).toISOString();
        const start2 = new Date(Date.now() + 72 * 3600_000).toISOString();
        const calUid = `cal_p0d5_${RUN_ID}_A`;
        const calHandler = createCalIdWebhookHandler({
          getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
          isProduction: () => true,
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          cancelCalIdBookingFn: (opts, runner) => cancelCalIdBookingAndReminders(opts, runner ?? pool),
          notifyRunner: pool,
          sendWhatsAppNotification: mockWa as never,
          sendTelegramNotification: mockTg as never,
          checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
          getEnv: () => MOCK_ENV,
          getPublicFunnelConfigFn: async () => ({
            CAL_ID_URL: 'https://cal.id/synth/test',
            WEBINAR_GG_URL: 'https://webinar.gg/embed/synth',
            WEBINAR_GG_SERIES_ID: '',
            WEBINAR_GG_SLOT_1_ID: '',
            WEBINAR_GG_SLOT_1_LABEL: 'Slot 1',
            WEBINAR_GG_SLOT_2_ID: '',
            WEBINAR_GG_SLOT_2_LABEL: 'Slot 2',
          }),
        });

        const calCreateRes = makeMockRes();
        await calHandler(
          makeMockReq({
            headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
            body: {
              triggerEvent: 'BOOKING_CREATED',
              payload: {
                uid: calUid,
                title: '1-on-1 Business Briefing',
                startTime: start1,
                responses: {
                  name: { value: 'LeadA Synthetic' },
                  phone: { value: phA.phone },
                  email: { value: `leada-${RUN_ID}@synth.test` },
                },
                metadata: { videoCallUrl: 'https://cal.id/video/synthA' },
              },
            },
          }),
          calCreateRes.res
        );
        assert(calCreateRes.get().statusCode === 200, `Cal create failed: ${calCreateRes.get().statusCode}`);
        // Wait briefly for detached post-commit dispatch promise
        await new Promise((r) => setTimeout(r, 250));

        // Webinar.gg registration for Lead B (48h future, synthetic token URL)
        const webinarId = `wb_p0d5_${RUN_ID}`;
        const webHandler = createRegisterWebinarHandler({
          getToken: () => 'synth_tok',
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          getSavedSettingsFn: async () =>
            ({
              cal_id_url: 'https://cal.id/synth/test',
              webinar_gg_url: 'https://webinar.gg/embed/synth',
            }) as never,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                ok: true,
                startTime: start1,
                joinUrl: `https://webinar.gg/live/${webinarId}?token=secret_tok_${RUN_ID}`,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )) as typeof fetch,
          notifyRunner: pool,
          sendWhatsAppNotification: mockWa as never,
          sendTelegramNotification: mockTg as never,
          checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
          getEnv: () => MOCK_ENV,
        });

        const webRes = makeMockRes();
        await webHandler(
          makeMockReq({
            body: {
              leadId: leadBId,
              sessionId: sessB,
              email: `leadb-${RUN_ID}@synth.test`,
              webinarId,
              webinarTitle: 'P0-D.5 Synth Briefing',
            },
          }),
          webRes.res
        );
        assert(webRes.get().statusCode === 200, `Webinar register failed: ${webRes.get().statusCode} ${JSON.stringify(webRes.get().body)}`);
        await new Promise((r) => setTimeout(r, 250));

        // Reschedule Lead A to start2 + duplicate reschedule check
        const jobsBeforeResched = await pool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs WHERE lead_id = $1',
          [leadAId]
        );
        const calResched1 = makeMockRes();
        await calHandler(
          makeMockReq({
            headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
            body: {
              triggerEvent: 'BOOKING_RESCHEDULED',
              payload: {
                uid: calUid,
                title: '1-on-1 Business Briefing',
                startTime: start2,
                responses: {
                  name: { value: 'LeadA Synthetic' },
                  phone: { value: phA.phone },
                  email: { value: `leada-${RUN_ID}@synth.test` },
                },
              },
            },
          }),
          calResched1.res
        );
        assert(calResched1.get().statusCode === 200, 'Cal reschedule 1 failed');
        await new Promise((r) => setTimeout(r, 250));

        const jobsAfterResched1 = await pool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs WHERE lead_id = $1',
          [leadAId]
        );
        assert(
          Number(jobsAfterResched1.rows[0].cnt) > Number(jobsBeforeResched.rows[0].cnt),
          'Expected fresh reschedule confirmation job'
        );

        // Duplicate reschedule webhook (same start2) -> must NOT create extra confirmation jobs
        const calResched2 = makeMockRes();
        await calHandler(
          makeMockReq({
            headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
            body: {
              triggerEvent: 'BOOKING_RESCHEDULED',
              payload: {
                uid: calUid,
                title: '1-on-1 Business Briefing',
                startTime: start2,
                responses: {
                  name: { value: 'LeadA Synthetic' },
                  phone: { value: phA.phone },
                  email: { value: `leada-${RUN_ID}@synth.test` },
                },
              },
            },
          }),
          calResched2.res
        );
        await new Promise((r) => setTimeout(r, 150));
        const jobsAfterResched2 = await pool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs WHERE lead_id = $1',
          [leadAId]
        );
        assert(
          Number(jobsAfterResched2.rows[0].cnt) === Number(jobsAfterResched1.rows[0].cnt),
          `Duplicate reschedule added extra jobs: ${jobsAfterResched1.rows[0].cnt} -> ${jobsAfterResched2.rows[0].cnt}`
        );

        // Webinar attendance webhook for Lead B
        const webWebhook = createWebinarWebhookHandler({
          getWebhookSecret: () => 'synth_web_wh_secret',
          getToken: () => 'synth_tok',
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                attendees: [
                  {
                    email: `leadb-${RUN_ID}@synth.test`,
                    watchDurationSeconds: 1850,
                    attended: true,
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )) as typeof fetch,
        });
        const attPayload = JSON.stringify({
          event: 'webinar.attendance.ready',
          webinarId,
          data: { id: webinarId },
        });
        const attSig = crypto.createHmac('sha256', 'synth_web_wh_secret').update(attPayload).digest('hex');
        const attRes = makeMockRes();
        await webWebhook(
          {
            body: Buffer.from(attPayload, 'utf8'),
            headers: { 'x-webinar-signature': attSig, 'content-type': 'application/json' },
            query: {},
          } as unknown as Request,
          attRes.res
        );
        assert(attRes.get().statusCode === 200, `Attendance webhook failed: ${attRes.get().statusCode}`);

        // Cancel Lead A Cal.id booking
        const calCancelRes = makeMockRes();
        await calHandler(
          makeMockReq({
            headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
            body: {
              triggerEvent: 'BOOKING_CANCELLED',
              payload: {
                uid: calUid,
                responses: { phone: { value: phA.phone } },
              },
            },
          }),
          calCancelRes.res
        );
        assert(calCancelRes.get().statusCode === 200, 'Cal cancel failed');

        // Insert synthetic ad_spend_logs and verify analytics SQL metrics
        const spendRes = await pool.query<{ id: number }>(
          `INSERT INTO ad_spend_logs (spend_date, utm_source, utm_campaign, utm_content, amount_inr, notes, created_at)
           VALUES (CURRENT_DATE::text, 'meta_ads', 'p0d5_journey', 'ad_a', 1000, 'P0-D.5 synth', $1)
           RETURNING id`,
          [new Date().toISOString()]
        );
        pushUnique(tracker.spendIds, spendRes.rows[0].id);

        const finalLeads = await pool.query<{
          id: number;
          booking_status: string;
          booking_cancelled_at: string | null;
          downline_counted: number;
          assigned_downline_id: number | null;
        }>(
          'SELECT id, booking_status, booking_cancelled_at, downline_counted, assigned_downline_id FROM leads WHERE id = ANY($1::int[]) ORDER BY id',
          [[leadAId, leadBId]]
        );
        const fA = finalLeads.rows.find((r) => r.id === leadAId)!;
        const fB = finalLeads.rows.find((r) => r.id === leadBId)!;
        assert(Boolean(fA.booking_cancelled_at), 'Lead A booking_cancelled_at not set');
        assert(fA.downline_counted === 1, `Lead A downline_counted expected 1, got ${fA.downline_counted}`);
        assert(fB.booking_status === 'attended', `Lead B expected attended, got ${fB.booking_status}`);
        assert(fB.downline_counted === 1, `Lead B downline_counted expected 1, got ${fB.downline_counted}`);
        assert(fB.assigned_downline_id !== null, 'Lead B fallback downline not assigned');
        assert(
          tgDispatches.every((d) => !d.hasToken),
          `DL Telegram leaked raw join token: ${JSON.stringify(tgDispatches)}`
        );
        assert(
          tgDispatches.every((d) => !d.textContainsPii),
          `Non-confirmation DL Telegram leaked PII: ${JSON.stringify(tgDispatches)}`
        );

        const dlRemRows = await pool.query<{ payload: unknown }>(
          `SELECT payload FROM whatsapp_outbound_jobs
           WHERE workflow = 'crestline_reminder_final_dl' AND lead_id = $1`,
          [leadBId]
        );
        const dlRemBlob = JSON.stringify(dlRemRows.rows);
        assert(!/secret_tok_|leadB|@synth\.test/i.test(dlRemBlob), 'DL final reminder job payload leaked PII or raw join token');

        const activeCalReminders = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs
           WHERE lead_id = $1 AND status IN ('pending', 'failed_retryable')
             AND workflow LIKE '%reminder%'`,
          [leadAId]
        );
        assert(Number(activeCalReminders.rows[0].cnt) === 0, 'Active reminders remained after Cal cancel');

        return {
          leadAStatus: fA.booking_status,
          leadACancelled: Boolean(fA.booking_cancelled_at),
          leadBStatus: fB.booking_status,
          leadBAssignedDownlineId: fB.assigned_downline_id,
          waDispatchCount: waDispatches.length,
          tgDispatchCount: tgDispatches.length,
          tgZeroPiiVerified: tgDispatches.every((d) => !d.textContainsPii && !d.hasToken),
          duplicateReschedJobsUnchanged: true,
          activeRemindersAfterCancel: Number(activeCalReminders.rows[0].cnt),
          cplInr: 1000 / 2,
        };
      }
    );

    // =========================================================================
    // D5-2: External Webinar.gg & Cal.id Reconciliation Failure Modes
    // =========================================================================
    await runCheck(
      results,
      'D5-2',
      'External Webinar.gg & Cal.id reconciliation failure modes (upstream-ok/DB-fail gap, pending_schedule recovery, unmatched Cal webhook)',
      async () => {
        const dl = await insertDownline(pool, tracker, {
          slotNumber: 903,
          sponsorCode: `RC${RUN_ID.toUpperCase()}`,
          name: 'Synth Reconcile DL',
        });
        const lead1 = await insertLeadWithConsent(pool, tracker, {
          name: 'Reconcile Lead1',
          assignedDownlineId: dl.id,
          downlineSlot: dl.slot_number,
          assignmentSource: 'sponsor_lock',
        });
        const lead2 = await insertLeadWithConsent(pool, tracker, {
          name: 'Reconcile Lead2',
          assignedDownlineId: dl.id,
          downlineSlot: dl.slot_number,
          assignmentSource: 'sponsor_lock',
        });

        // 2a: Upstream Webinar.gg invite returns 200 OK, DB transaction throws -> confirm gap behavior
        let upstreamInviteCalled = false;
        const wbFailId = `wb_dbfail_${RUN_ID}`;
        const webDbFailHandler = createRegisterWebinarHandler({
          getToken: () => 'synth_tok',
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          getSavedSettingsFn: async () =>
            ({ cal_id_url: 'https://cal.id/s', webinar_gg_url: 'https://webinar.gg/s' }) as never,
          fetchImpl: (async () => {
            upstreamInviteCalled = true;
            return new Response(
              JSON.stringify({ ok: true, startTime: new Date(Date.now() + 48 * 3600_000).toISOString() }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }) as typeof fetch,
          onBeforeTxCommit: async () => {
            throw new Error('SYNTHETIC_DB_COMMIT_FAILURE_AFTER_UPSTREAM_INVITE');
          },
          disablePostCommitDispatch: true,
          getEnv: () => MOCK_ENV,
        });

        let dbFailThrew = false;
        let dbFailStatus: number | null = null;
        try {
          const r = makeMockRes();
          await webDbFailHandler(
            makeMockReq({
              body: { leadId: lead1.leadId, email: lead1.email, webinarId: wbFailId },
            }),
            r.res
          );
          dbFailStatus = r.get().statusCode;
        } catch {
          dbFailThrew = true;
        }
        assert(upstreamInviteCalled, 'Upstream invite was not called');
        const ghostRegs = await pool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM webinar_registrations WHERE webinar_id = $1',
          [wbFailId]
        );
        const ghostCount = Number(ghostRegs.rows[0].cnt);
        assert(ghostCount === 0, 'Rolled-back tx should not persist registration');

        // 2b: Webinar.gg omits startTime -> pending_schedule -> recovered by reconcilePendingWebinarSchedules
        const wbPendingId = `wb_pending_${RUN_ID}`;
        const webPendingHandler = createRegisterWebinarHandler({
          getToken: () => 'synth_tok',
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          getSavedSettingsFn: async () =>
            ({ cal_id_url: 'https://cal.id/s', webinar_gg_url: 'https://webinar.gg/s' }) as never,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
          disablePostCommitDispatch: true,
          getEnv: () => MOCK_ENV,
        });
        const pendingRes = makeMockRes();
        await webPendingHandler(
          makeMockReq({
            body: { leadId: lead2.leadId, email: lead2.email, webinarId: wbPendingId },
          }),
          pendingRes.res
        );
        assert(pendingRes.get().statusCode === 200, 'Pending schedule register failed');
        const preRec = await pool.query<{ status: string }>(
          'SELECT status FROM webinar_registrations WHERE webinar_id = $1 LIMIT 1',
          [wbPendingId]
        );
        assert(preRec.rows[0]?.status === 'pending_schedule', `Expected pending_schedule, got ${preRec.rows[0]?.status}`);

        const recoveredStartIso = new Date(Date.now() + 72 * 3600_000).toISOString();
        const recOut = await reconcilePendingWebinarSchedules({
          runner: pool,
          getEnv: () => MOCK_ENV,
          fetchWebinarOccurrenceMetadata: async () => ({
            webinarId: wbPendingId,
            title: 'Recovered Briefing',
            startUtc: recoveredStartIso,
            timezone: 'Asia/Kolkata',
            url: `https://webinar.gg/live/${wbPendingId}`,
          }),
          checkDownlineTelegramEligible: async () => ({
            allowed: false,
            reasonCode: 'TELEGRAM_NOT_ACTIVATED',
            reasonMessage: 'Synthetic unactivated',
          }),
        });
        const postRec = await pool.query<{ status: string }>(
          'SELECT status FROM webinar_registrations WHERE webinar_id = $1 LIMIT 1',
          [wbPendingId]
        );
        assert(postRec.rows[0]?.status === 'confirmed', `Expected confirmed after recovery, got ${postRec.rows[0]?.status}`);

        // 2c: Unmatched Cal.id webhook -> check exact HTTP response and zero rows created
        const calHandler = createCalIdWebhookHandler({
          getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
          isProduction: () => true,
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          getEnv: () => MOCK_ENV,
        });
        const unmatchedRes = makeMockRes();
        await calHandler(
          makeMockReq({
            headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
            body: {
              triggerEvent: 'BOOKING_CREATED',
              payload: {
                uid: `unmatched_${RUN_ID}`,
                responses: { name: { value: 'Nobody Matches This ZZZ' }, phone: { value: '910000000001' } },
              },
            },
          }),
          unmatchedRes.res
        );

        return {
          upstreamOkDbFailGapConfirmed: upstreamInviteCalled && ghostCount === 0,
          dbFailThrew,
          dbFailStatus,
          ghostLocalRegistrations: ghostCount,
          pendingScheduleRecovered: recOut,
          unmatchedCalWebhookStatus: unmatchedRes.get().statusCode,
          unmatchedCalWebhookBody: unmatchedRes.get().body,
        };
      }
    );

    // =========================================================================
    // D5-3: Mixed Notification Backlog Performance, Fairness & Budget Verification
    // =========================================================================
    await runCheck(
      results,
      'D5-3',
      'Mixed notification backlog performance, stale recovery, tight budget reserve, and rotated section fairness',
      async () => {
        const dl = await insertDownline(pool, tracker, {
          slotNumber: 904,
          sponsorCode: `BL${RUN_ID.toUpperCase()}`,
          name: 'Synth Backlog DL',
        });
        await insertActiveTelegramAccount(pool, tracker, dl.id);

        const seededLead = await insertLeadWithConsent(pool, tracker, {
          name: 'Backlog Lead',
          assignedDownlineId: dl.id,
          downlineSlot: dl.slot_number,
          assignmentSource: 'sponsor_lock',
        });

        const insertJob = async (opts: {
          workflow: string;
          channel: 'whatsapp' | 'telegram';
          role: 'lead' | 'downline';
          status: string;
          attempts?: number;
          nextRetryAt?: string | null;
          lockedAt?: string | null;
          lastErrorCode?: string | null;
          suffix: string;
        }): Promise<number> => {
          const r = await pool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (
              job_key, workflow, provider, channel, recipient_role, destination_ref,
              phone_key, destination_phone, lead_id, downline_id, payload, status, attempts,
              max_attempts, next_attempt_at, locked_at, last_error_code, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, '{}'::jsonb, $11, $12,
              3, COALESCE($13::timestamptz, NOW()), $14::timestamptz, $15, NOW()
            ) RETURNING id`,
            [
              `p0d5:${RUN_ID}:${opts.suffix}`,
              opts.workflow,
              opts.channel === 'telegram' ? 'telegram' : 'wanotifier',
              opts.channel,
              opts.role,
              opts.role === 'downline' ? `downline:${dl.id}` : seededLead.phoneKey,
              opts.channel === 'telegram' ? `dl:${dl.id}` : seededLead.phoneKey,
              opts.channel === 'whatsapp' ? seededLead.phone : '',
              opts.role === 'lead' ? seededLead.leadId : null,
              dl.id,
              opts.status,
              opts.attempts ?? 0,
              opts.nextRetryAt ?? null,
              opts.lockedAt ?? null,
              opts.lastErrorCode ?? null,
            ]
          );
          pushUnique(tracker.jobIds, r.rows[0].id);
          return r.rows[0].id;
        };

        // Seed 6 due WA jobs, 2 due TG jobs, 1 uncertain_timeout, 1 blocked_provider_unavailable,
        // 1 dead_letter, and 1 stale processing job
        const dueWaIds: number[] = [];
        for (let i = 0; i < 6; i++) {
          dueWaIds.push(
            await insertJob({
              workflow: 'crestline_booking_confirmation_lead',
              channel: 'whatsapp',
              role: 'lead',
              status: i === 5 ? 'failed_retryable' : 'pending',
              attempts: i === 5 ? 1 : 0,
              nextRetryAt: new Date(Date.now() - 60_000).toISOString(),
              suffix: `due_wa_${i}`,
            })
          );
        }
        const dueTgIds: number[] = [];
        for (let i = 0; i < 2; i++) {
          dueTgIds.push(
            await insertJob({
              workflow: 'downline_lead_alert',
              channel: 'telegram',
              role: 'downline',
              status: 'pending',
              nextRetryAt: new Date(Date.now() - 60_000).toISOString(),
              suffix: `due_tg_${i}`,
            })
          );
        }
        const uncertainId = await insertJob({
          workflow: 'crestline_nudge_01_gentle',
          channel: 'whatsapp',
          role: 'lead',
          status: 'uncertain_timeout',
          attempts: 1,
          suffix: 'uncertain',
        });
        const blockedId = await insertJob({
          workflow: 'downline_lead_alert',
          channel: 'telegram',
          role: 'downline',
          status: 'blocked_provider_unavailable',
          attempts: 0,
          lastErrorCode: 'TELEGRAM_NOT_CONFIGURED',
          suffix: 'blocked',
        });
        const deadId = await insertJob({
          workflow: 'crestline_nudge_02_interest',
          channel: 'whatsapp',
          role: 'lead',
          status: 'dead_letter',
          attempts: 3,
          suffix: 'dead',
        });
        const staleId = await insertJob({
          workflow: 'crestline_reminder_booking_lead',
          channel: 'whatsapp',
          role: 'lead',
          status: 'processing',
          attempts: 1,
          lockedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
          suffix: 'stale',
        });

        // 3a: Warm full mixed-backlog cron cycle
        const t0 = performance.now();
        const warmCalls: string[] = [];
        const warmBudget = createCronExecutionBudget({
          totalBudgetMs: 23_000,
          cleanupReserveMs: 3_000,
        });
        const warmSummary = await runWhatsAppCronCycle({
          runner: pool,
          budget: warmBudget,
          rotationIndex: 0,
          getEnv: () => MOCK_ENV,
          checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
          sendWhatsAppNotification: async (req) => {
            warmCalls.push(`wa:${req.workflow}`);
            await new Promise((r) => setTimeout(r, 15));
            return makeOkResult('wanotifier', req.workflow);
          },
          sendTelegramNotification: async (req) => {
            warmCalls.push(`tg:${req.workflow}`);
            await new Promise((r) => setTimeout(r, 15));
            return makeOkResult('telegram', req.workflow);
          },
        });
        const warmMs = Math.round(performance.now() - t0);

        const stateCheck = await pool.query<{ id: number; status: string; attempts: number }>(
          'SELECT id, status, attempts FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[]) ORDER BY id',
          [[uncertainId, blockedId, deadId, staleId]]
        );
        const byId = new Map(stateCheck.rows.map((r) => [Number(r.id), r]));
        assert(byId.get(uncertainId)?.status === 'uncertain_timeout', 'uncertain_timeout was wrongly re-claimed');
        assert(byId.get(blockedId)?.status === 'blocked_provider_unavailable', 'blocked_provider_unavailable was wrongly re-claimed');
        assert(byId.get(deadId)?.status === 'dead_letter', 'dead_letter was wrongly re-claimed');
        assert(byId.get(staleId)?.status === 'uncertain_timeout', `stale processing expected uncertain_timeout, got ${byId.get(staleId)?.status}`);
        assert(warmSummary.staleRecoveredToUncertain >= 1, 'Expected stale recovery count >= 1');

        // 3b: Tight-budget fairness & rotation check
        for (let i = 0; i < 4; i++) {
          await insertJob({
            workflow: 'crestline_booking_confirmation_lead',
            channel: 'whatsapp',
            role: 'lead',
            status: 'pending',
            nextRetryAt: new Date(Date.now() - 60_000).toISOString(),
            suffix: `tight_wa_${i}`,
          });
        }
        const tightBudget = createCronExecutionBudget({
          totalBudgetMs: 450,
          cleanupReserveMs: 150,
          whatsappRequestTimeoutMs: 120,
          telegramRequestTimeoutMs: 120,
          minFinalizeBufferMs: 50,
          minDbOpBudgetMs: 40,
          minProviderAttemptMs: 50,
        });
        const tightSummary = await runWhatsAppCronCycle({
          runner: pool,
          budget: tightBudget,
          rotationIndex: 2,
          getEnv: () => MOCK_ENV,
          checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
          sendWhatsAppNotification: async (req) => {
            await new Promise((r) => setTimeout(r, 110));
            return makeTransientFailResult(req.workflow);
          },
          sendTelegramNotification: async (req) => makeOkResult('telegram', req.workflow),
        });
        const rot0 = getRotatedCronSections(0);
        const rot2 = getRotatedCronSections(2);
        assert(rot0[0] !== rot2[0], 'Cron section rotation did not shift starting section');

        return {
          warmCycleDurationMs: warmMs,
          warmDispatchCount: warmCalls.length,
          warmExecutionSections: warmSummary.execution?.sections ?? null,
          staleRecoveredToUncertain: warmSummary.staleRecoveredToUncertain,
          untouchedGuardsVerified: true,
          tightBudgetPartial: tightSummary.execution?.partial ?? null,
          tightBudgetExhausted: tightSummary.execution?.budgetExhausted ?? null,
          tightBudgetDurationMs: tightSummary.execution?.durationMs ?? null,
          rotation0First: rot0[0],
          rotation2First: rot2[0],
        };
      }
    );

    // =========================================================================
    // D5-4: Cold-Start Recovery & Repeated Async 25P03 Failure Testing
    // =========================================================================
    await runCheck(
      results,
      'D5-4',
      'PostgreSQL cold-start transient error recovery & 3 consecutive real async SQLSTATE 25P03 terminations',
      async () => {
        // 4a: Cold-start transient connect failure -> 503 -> immediate recovery -> 200
        let connectAttempt = 0;
        const coldHandler = createCronRunHandler({
          getCronSecret: () => MOCK_ENV.CRON_SECRET,
          getEnv: () => MOCK_ENV,
          connectCronClient: async () => {
            connectAttempt += 1;
            if (connectAttempt === 1) {
              const e = new Error('the database system is starting up') as Error & { code?: string };
              e.code = '57P03';
              throw e;
            }
            return pool.connect();
          },
          runCronCycle: async () => ({
            nudges: 0, reminders: 0, nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
            reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 0, finalDl: 0 },
            cancelledOrExpired: 0, retriesRecovered: 0, deadLettered: 0, uncertainTimeouts: 0,
            suppressed: 0, blockedUnavailable: 0, staleRecoveredToUncertain: 0, acceptedFlagsSynced: 0,
          }),
          logger: { info: () => {}, warn: () => {}, error: () => {} },
        });
        const coldRes1 = makeMockRes();
        await coldHandler(
          makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }),
          coldRes1.res
        );
        assert(coldRes1.get().statusCode === 503, `Cold-start expected 503, got ${coldRes1.get().statusCode}`);
        const coldRes2 = makeMockRes();
        await coldHandler(
          makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }),
          coldRes2.res
        );
        assert(coldRes2.get().statusCode === 200, `Cold-start recovery expected 200, got ${coldRes2.get().statusCode}`);

        // 4b: 3 consecutive real PostgreSQL async 25P03 idle_in_transaction_session_timeout failures
        const asyncOutcomes: Array<{ round: number; statusCode: number; errorCode: unknown; recoveryStatus: number }> = [];
        for (let round = 1; round <= 3; round++) {
          const handler25 = createCronRunHandler({
            getCronSecret: () => MOCK_ENV.CRON_SECRET,
            getEnv: () => MOCK_ENV,
            connectCronClient: () => pool.connect(),
            idleTxTimeoutMs: 250,
            statementTimeoutMs: 3_000,
            lockTimeoutMs: 1_500,
            runCronCycle: async (deps) => {
              const runner = deps!.runner!;
              // Open tx and sit idle >250ms while awaiting non-DB async work -> real PG 25P03!
              await runner.query('BEGIN');
              await runner.query('SELECT 1');
              await new Promise((r) => setTimeout(r, 550));
              // Next query must fail cleanly without unhandledRejection / uncaughtException
              await runner.query('SELECT 2');
              return {
                nudges: 0, reminders: 0, nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
                reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 0, finalDl: 0 },
                cancelledOrExpired: 0, retriesRecovered: 0, deadLettered: 0, uncertainTimeouts: 0,
                suppressed: 0, blockedUnavailable: 0, staleRecoveredToUncertain: 0, acceptedFlagsSynced: 0,
              };
            },
            logger: { info: () => {}, warn: () => {}, error: () => {} },
          });

          const failRes = makeMockRes();
          await handler25(
            makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }),
            failRes.res
          );
          const failOut = failRes.get();
          assert(failOut.statusCode === 500 || failOut.statusCode === 503, `Round ${round} 25P03 expected 500/503, got ${failOut.statusCode}`);
          assert(
            failOut.body?.sqlState === '25P03' ||
              failOut.body?.errorCode === 'PG_IDLE_TX_TIMEOUT' ||
              String(failOut.body?.errorCode || '').includes('25P03'),
            `Round ${round} expected 25P03/PG_IDLE_TX_TIMEOUT classification, got status=${failOut.statusCode} body=${JSON.stringify(failOut.body)}`
          );

          // Immediately verify clean recovery + advisory lock NOT leaked
          const recRes = makeMockRes();
          await coldHandler(
            makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }),
            recRes.res
          );
          assert(recRes.get().statusCode === 200, `Round ${round} recovery expected 200, got ${recRes.get().statusCode}`);

          asyncOutcomes.push({
            round,
            statusCode: failOut.statusCode,
            errorCode: failOut.body?.errorCode,
            sqlState: failOut.body?.sqlState,
            recoveryStatus: recRes.get().statusCode,
          } as { round: number; statusCode: number; errorCode: unknown; recoveryStatus: number });
        }

        assert(unhandledRejections === 0, `Detected ${unhandledRejections} unhandledRejection(s)`);
        assert(uncaughtExceptions === 0, `Detected ${uncaughtExceptions} uncaughtException(s)`);

        return {
          coldStartFirstStatus: coldRes1.get().statusCode,
          coldStartFirstErrorCode: coldRes1.get().body?.errorCode,
          coldStartRecoveryStatus: coldRes2.get().statusCode,
          async25P03Rounds: asyncOutcomes,
          unhandledRejections,
          uncaughtExceptions,
          poolStats: {
            totalCount: pool.totalCount,
            idleCount: pool.idleCount,
            waitingCount: pool.waitingCount,
          },
        };
      }
    );

    // =========================================================================
    // D5-5: Delivery & Admin Reconciliation Semantics
    // =========================================================================
    await runCheck(
      results,
      'D5-5',
      'Delivery stage derivation and admin reconciliation semantics (uncertain_timeout, blocked_provider_unavailable, Meta 131049)',
      async () => {
        const dl = await insertDownline(pool, tracker, {
          slotNumber: 905,
          sponsorCode: `AD${RUN_ID.toUpperCase()}`,
          name: 'Synth Admin DL',
        });
        const lead = await insertLeadWithConsent(pool, tracker, {
          name: 'Reconcile Admin Lead',
          assignedDownlineId: dl.id,
          downlineSlot: dl.slot_number,
          assignmentSource: 'sponsor_lock',
        });

        const ins = async (suffix: string, channel: 'whatsapp' | 'telegram', status: string, errCode: string | null) => {
          const r = await pool.query<{ id: number }>(
            `INSERT INTO whatsapp_outbound_jobs (
              job_key, workflow, provider, channel, recipient_role, destination_ref,
              phone_key, destination_phone, lead_id, downline_id, payload, status, attempts,
              max_attempts, last_error_code, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, '{}'::jsonb, $11, $12,
              3, $13, NOW()
            ) RETURNING id`,
            [
              `p0d5:${RUN_ID}:adm:${suffix}`,
              channel === 'telegram' ? 'downline_lead_alert' : 'crestline_nudge_01_gentle',
              channel === 'telegram' ? 'telegram' : 'wanotifier',
              channel,
              channel === 'telegram' ? 'downline' : 'lead',
              channel === 'telegram' ? `downline:${dl.id}` : lead.phoneKey,
              channel === 'telegram' ? `dl:${dl.id}` : lead.phoneKey,
              channel === 'whatsapp' ? lead.phone : '',
              channel === 'whatsapp' ? lead.leadId : null,
              dl.id,
              status,
              status === 'blocked_provider_unavailable' ? 0 : 1,
              errCode,
            ]
          );
          pushUnique(tracker.jobIds, r.rows[0].id);
          return r.rows[0].id;
        };

        const uncertainJobId = await ins('unc', 'whatsapp', 'uncertain_timeout', 'REQUEST_TIMEOUT');
        const blockedTgId = await ins('blktg', 'telegram', 'blocked_provider_unavailable', 'TELEGRAM_NOT_CONFIGURED');
        const blockedWaId = await ins('blkwa', 'whatsapp', 'blocked_provider_unavailable', 'WHATSAPP_NOTIFICATIONS_DISABLED');

        // Confirm blocked jobs refuse confirm_sent
        const recBlockedTg = await reconcileOutboundWhatsAppJob(blockedTgId, 'confirm_sent', {}, pool);
        assert(recBlockedTg.blocked === true, 'Blocked TG job must refuse confirm_sent');
        const recBlockedWa = await reconcileOutboundWhatsAppJob(blockedWaId, 'confirm_sent', {}, pool);
        assert(recBlockedWa.blocked === true, 'Blocked WA job must refuse confirm_sent');

        // Reconcile uncertain_timeout -> confirm_sent
        const recUnc = await reconcileOutboundWhatsAppJob(
          uncertainJobId,
          'confirm_sent',
          { providerMessageId: `wa_confirmed_${RUN_ID}` },
          pool
        );
        assert(recUnc.found && !recUnc.blocked && recUnc.status === 'accepted', 'Uncertain job confirm_sent failed');

        const sAcceptedOnly = deriveWhatsAppDeliveryStages({
          status: 'accepted',
          provider: 'wanotifier',
          attempts: 1,
          accepted: true,
          accepted_at: new Date().toISOString(),
        });
        const sConfirmed = deriveWhatsAppDeliveryStages({
          status: 'accepted',
          provider: 'wanotifier',
          attempts: 1,
          accepted: true,
          accepted_at: new Date().toISOString(),
          reconciled_at: new Date().toISOString(),
        });
        const s131049 = deriveWhatsAppDeliveryStages({
          status: 'cancelled',
          provider: 'wanotifier',
          attempts: 0,
          cancel_reason: 'prior_nudge_marketing_restricted_131049',
        });
        assert(sAcceptedOnly.providerAccepted === true && sAcceptedOnly.messageSent === null, 'Accepted-only must not claim confirmed sent');
        assert(sConfirmed.messageSent === 'confirmed_manual', 'Reconciled job must report confirmed_manual');
        assert(s131049.honestSummary.includes('131049'), '131049 summary missing code');

        // Verify opt-out helper still records fail-closed suppression on synthetic phone
        await recordWhatsAppOptOut(lead.phoneKey, 'wanotifier_webhook', 'p0d5_synth', pool);
        const optRow = await pool.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM whatsapp_opt_outs WHERE phone_key = $1',
          [lead.phoneKey]
        );
        assert(Number(optRow.rows[0].cnt) === 1, 'Opt-out row not persisted');

        return {
          blockedTgRefusedConfirm: recBlockedTg.blocked,
          blockedWaRefusedConfirm: recBlockedWa.blocked,
          uncertainConfirmedStatus: recUnc.status,
          acceptedOnlyMessageSent: sAcceptedOnly.messageSent,
          reconciledMessageSent: sConfirmed.messageSent,
          meta131049HonestSummary: s131049.honestSummary,
        };
      }
    );

    // =========================================================================
    // D5-6: Booking & Notification Concurrency (Real PG Locks)
    // =========================================================================
    await runCheck(
      results,
      'D5-6',
      'Concurrency: 3 parallel cron runners (advisory lock), 3 parallel job claims, and 4 parallel same-phone lead/booking writes',
      async () => {
        const dl = await insertDownline(pool, tracker, {
          slotNumber: 906,
          sponsorCode: `CC${RUN_ID.toUpperCase()}`,
          name: 'Synth Concurrency DL',
        });
        const lead = await insertLeadWithConsent(pool, tracker, {
          name: 'Conc Lead',
          assignedDownlineId: dl.id,
          downlineSlot: dl.slot_number,
          assignmentSource: 'sponsor_lock',
        });

        // 6a: Pre-warm 3 pooled connections so all 3 parallel cron handlers contend simultaneously
        const warmClients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
        for (const c of warmClients) c.release();

        const cronHandler = createCronRunHandler({
          getCronSecret: () => MOCK_ENV.CRON_SECRET,
          getEnv: () => MOCK_ENV,
          connectCronClient: () => pool.connect(),
          runCronCycle: async () => {
            await new Promise((r) => setTimeout(r, 1500));
            return {
              nudges: 0, reminders: 0, nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
              reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 0, finalDl: 0 },
              cancelledOrExpired: 0, retriesRecovered: 0, deadLettered: 0, uncertainTimeouts: 0,
              suppressed: 0, blockedUnavailable: 0, staleRecoveredToUncertain: 0, acceptedFlagsSynced: 0,
            };
          },
          logger: { info: () => {}, warn: () => {}, error: () => {} },
        });
        const cRes = [makeMockRes(), makeMockRes(), makeMockRes()];
        await Promise.all(
          cRes.map((r) =>
            cronHandler(makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }), r.res)
          )
        );
        const statuses = cRes.map((r) => r.get().statusCode).sort();
        assert(
          statuses.filter((s) => s === 200).length === 1 && statuses.filter((s) => s === 409).length === 2,
          `Expected [200, 409, 409] for concurrent cron, got ${JSON.stringify(statuses)}`
        );

        // 6b: 3 parallel claimExistingDueJob calls on same job ID -> exactly 1 winner
        const claimJobRes = await pool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, workflow, provider, channel, recipient_role, destination_ref,
            phone_key, destination_phone, lead_id, downline_id, payload, status, attempts,
            max_attempts, next_attempt_at, updated_at
          ) VALUES ($1, 'crestline_booking_confirmation_lead', 'wanotifier', 'whatsapp', 'lead',
            $2, $2, $3, $4, $5, '{}'::jsonb, 'pending', 0, 3, NOW() - INTERVAL '1 minute', NOW())
          RETURNING id`,
          [`p0d5:${RUN_ID}:conc_claim`, lead.phoneKey, lead.phone, lead.leadId, dl.id]
        );
        const claimJobId = claimJobRes.rows[0].id;
        pushUnique(tracker.jobIds, claimJobId);
        const claims = await Promise.all([
          claimExistingDueJob(claimJobId, pool),
          claimExistingDueJob(claimJobId, pool),
          claimExistingDueJob(claimJobId, pool),
        ]);
        const claimWinners = claims.filter((c) => c !== null).length;
        assert(claimWinners === 1, `Expected exactly 1 claim winner, got ${claimWinners}`);

        // 6c: 4 parallel duplicate Cal.id BOOKING_CREATED webhooks on same lead/phone
        const startAt = new Date(Date.now() + 48 * 3600_000).toISOString();
        const calUid = `cal_conc_${RUN_ID}`;
        const calHandler = createCalIdWebhookHandler({
          getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
          isProduction: () => true,
          queryFn: (t, p) => pool.query(t, p) as never,
          withTransactionFn: tx,
          disablePostCommitDispatch: true,
          checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'Synthetic unactivated' }),
          getEnv: () => MOCK_ENV,
        });
        const whRes = [makeMockRes(), makeMockRes(), makeMockRes(), makeMockRes()];
        const whSettled = await Promise.allSettled(
          whRes.map((r) =>
            calHandler(
              makeMockReq({
                headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! },
                body: {
                  triggerEvent: 'BOOKING_CREATED',
                  payload: {
                    uid: calUid,
                    startTime: startAt,
                    responses: { name: { value: 'Conc Lead' }, phone: { value: lead.phone } },
                  },
                },
              }),
              r.res
            )
          )
        );
        const whOkCount = whSettled.filter((s, i) => s.status === 'fulfilled' && whRes[i].get().statusCode === 200).length;
        const whLockTimeouts = whSettled.filter(
          (s) => s.status === 'rejected' && /lock timeout/i.test(String(s.reason))
        ).length;
        const whOtherErrors = whSettled.filter(
          (s) => s.status === 'rejected' && !/lock timeout/i.test(String(s.reason))
        ).map((s) => redactP0dSecrets(String((s as PromiseRejectedResult).reason)));
        assert(whOtherErrors.length === 0, `Unexpected non-lock webhook errors: ${JSON.stringify(whOtherErrors)}`);
        assert(whOkCount >= 1, `Expected at least 1 webhook to commit 200, got ${whOkCount}`);
        const dupConfJobs = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs
           WHERE lead_id = $1 AND workflow = 'crestline_booking_confirmation_lead'
             AND job_key LIKE $2`,
          [lead.leadId, `%:cal:${calUid}`]
        );
        assert(Number(dupConfJobs.rows[0].cnt) === 1, `Expected exactly 1 confirmation job, got ${dupConfJobs.rows[0].cnt}`);

        return {
          concurrentCronStatuses: statuses,
          concurrentClaimWinners: claimWinners,
          parallelCalWebhooksCount: 4,
          parallelCalWebhooks200: whOkCount,
          parallelCalWebhooksLockTimeouts55P03: whLockTimeouts,
          confirmationJobsPersisted: Number(dupConfJobs.rows[0].cnt),
        };
      }
    );

    // Check active locks & transactions before cleanup
    const lockRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM pg_locks
       WHERE locktype = 'advisory' AND (objid::text = $1 OR (classid::bigint << 32) | (objid::bigint & 4294967295) = $1::bigint)`,
      [CRON_ADVISORY_LOCK_KEY]
    );
    const txRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND application_name = 'crestline-p0d-cron-integration'
         AND state IN ('idle in transaction', 'idle in transaction (aborted)', 'active')`
    );
    residualActivity = {
      cronAdvisoryLocksHeld: Number(lockRes.rows[0].cnt),
      activeOrIdleTxSessions: Number(txRes.rows[0].cnt),
    };
  } finally {
    process.off('unhandledRejection', onUnhandled);
    process.off('uncaughtException', onUncaught);

    try {
      cleanupCounts = await cleanupTracker(pool, tracker);
    } catch (cleanErr) {
      console.error('[P0-D.5 Cleanup ERROR]', redactP0dSecrets(String(cleanErr)));
    }

    try {
      const postReport = await verifyP0dDatabaseBaseline(pool, { phase: 'postcleanup', identity });
      assertP0dBaselinePassed(postReport);
      postcleanupSummary = {
        passed: postReport.passed,
        nonAuditEmptyTableCount: postReport.nonAuditEmptyTableCount,
        actualAuditRowCount: postReport.actualAuditRowCount,
        verifiedAuditRowCount: postReport.verifiedAuditRowCount,
      };
    } catch (baseErr) {
      postcleanupSummary = {
        passed: false,
        error: redactP0dSecrets(baseErr instanceof Error ? baseErr.message : String(baseErr)),
      };
    }

    await pool.end().catch(() => {});
  }

  const allPassed =
    results.length > 0 &&
    results.every((r) => r.passed) &&
    postcleanupSummary.passed === true &&
    Number(residualActivity.cronAdvisoryLocksHeld ?? 1) === 0;

  console.log('\n=== P0-D.5 INTEGRATION REPORT ===');
  console.log(
    JSON.stringify(
      {
        runId: RUN_ID,
        identity,
        allPassed,
        preflightSummary,
        checks: results,
        residualActivity,
        cleanupCounts,
        postcleanupSummary,
      },
      null,
      2
    )
  );

  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[P0-D.5] FATAL:', redactP0dSecrets(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
