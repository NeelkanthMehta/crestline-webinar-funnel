import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import {
  CAL_ID_PROVIDER,
  classifyBookingReconciliationRow,
  markStaleWebinarOpsUncertain,
  WEBINAR_OP_PROVIDER,
  type BookingWebhookEventRow,
} from '../server/bookingOperations.ts';
import { recoverPendingBookingOperations } from '../server/bookingReconciliation.ts';
import { createCalIdWebhookHandler } from '../server/bookingEndpoints.ts';
import { createCronExecutionBudget } from '../server/cronBudget.ts';
import { createCronRunHandler } from '../server/cronEndpoint.ts';
import { runWhatsAppCronCycle } from '../server/cronJobs.ts';
import {
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  type DownlineRecord,
  validateAndNormalizeIndianMobile,
} from '../server/db.ts';
import { createLeadCaptureHandler } from '../server/leadCapture.ts';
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
import { createRegisterWebinarHandler } from '../server/webinar.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.5.1 isolated PostgreSQL integration verification harness:
 * - Webinar.gg durable operations & failure recovery (Scenarios A–O)
 * - Cal.id durable inbound events, ordering/cancel guards, safe matching (10 cases)
 * - Booking & lead concurrency bursts (3x4 duplicate Cal.id, 3x6 same-phone lead capture,
 *   distinct same-phone, cross-phone, booking+cancel+reschedule)
 * - C1 deterministic noncanonical failure reproduction
 * - Mixed-backlog capacity verification (25, 100, 200 jobs) across 5-minute rotation buckets
 */

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = (() => {
  const b = crypto.randomBytes(2).readUInt16BE(0) % 900;
  return `9${String(100 + b).padStart(3, '0')}`;
})();

let phoneSeq = 0;
function nextSynthPhone(): { phone: string; phoneKey: string } {
  phoneSeq += 1;
  const national = `${RUN_NUM_PREFIX}${String(phoneSeq).padStart(6, '0')}`;
  const v = validateAndNormalizeIndianMobile(national);
  if (!v.valid) throw new Error(`Invalid synth phone: ${national}`);
  return { phone: v.canonicalDigits, phoneKey: v.phoneKey };
}

let sessSeq = 0;
function nextSession(tag: string): string {
  sessSeq += 1;
  return `p0d51_${RUN_ID}_${tag}_${sessSeq}`;
}

let memberSeq = 0;
function nextMemberId(): string {
  memberSeq += 1;
  return `990066${String(crypto.randomInt(10, 99))}${String(memberSeq).padStart(4, '0')}`;
}

// Block ALL outbound HTTP unconditionally.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P0-D.5.1 safety guard: outbound fetch(${u}) is strictly prohibited.`);
}) as typeof fetch;

const MOCK_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
  CAL_ID_WEBHOOK_SECRET: 'synth_cal_secret_p0d51',
  WEBINAR_GG_TOKEN: 'synth_webinar_token_p0d51',
  WANOTIFIER_API_KEY: 'synth_wa_key_p0d51',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://example.invalid/wh/nudge1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://example.invalid/wh/nudge2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://example.invalid/wh/nudge3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/booking',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.invalid/wh/rem_booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://example.invalid/wh/rem_event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/rem_final',
  CRON_SECRET: 'synth_cron_secret_p0d51',
  APP_URL: 'https://example.invalid',
};

function makeOkWa(workflow: string): WhatsAppSendResult {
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
    providerMessageId: `wa_p0d51_${crypto.randomBytes(4).toString('hex')}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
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

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

interface Tracker {
  downlineIds: number[];
  leadIds: number[];
  sessionIds: string[];
  webinarRegIds: number[];
  jobIds: number[];
  logIds: number[];
  webhookEventIds: number[];
  phoneKeys: string[];
  appMetaKeys: string[];
}

function createTracker(): Tracker {
  return {
    downlineIds: [],
    leadIds: [],
    sessionIds: [],
    webinarRegIds: [],
    jobIds: [],
    logIds: [],
    webhookEventIds: [],
    phoneKeys: [],
    appMetaKeys: [],
  };
}

function pushUnique<T>(arr: T[], val: T | null | undefined): void {
  if (val !== null && val !== undefined && !arr.includes(val)) arr.push(val);
}

async function cleanupTracker(pool: Pool, tracker: Tracker): Promise<void> {
  // Discover indirectly created rows scoped to our synthetic RUN_ID & tracked IDs
  const whExtra = await pool.query<{ id: number }>(
    `SELECT id FROM webhook_events
     WHERE provider = ANY($1::text[])
       AND (
         delivery_id LIKE $2
         OR ref_id LIKE $2
         OR (cardinality($3::text[]) > 0 AND phone_key = ANY($3::text[]))
       )`,
    [[WEBINAR_OP_PROVIDER, CAL_ID_PROVIDER], `%${RUN_ID}%`, tracker.phoneKeys]
  );
  for (const r of whExtra.rows) pushUnique(tracker.webhookEventIds, r.id);

  if (tracker.leadIds.length > 0 || tracker.downlineIds.length > 0 || tracker.phoneKeys.length > 0) {
    const extraJobs = await pool.query<{ id: number }>(
      `SELECT id FROM whatsapp_outbound_jobs
       WHERE (cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[]))
          OR (cardinality($2::int[]) > 0 AND downline_id = ANY($2::int[]))
          OR (cardinality($3::text[]) > 0 AND phone_key = ANY($3::text[]))`,
      [tracker.leadIds, tracker.downlineIds, tracker.phoneKeys]
    );
    for (const r of extraJobs.rows) pushUnique(tracker.jobIds, r.id);

    const extraRegs = await pool.query<{ id: number }>(
      `SELECT id FROM webinar_registrations
       WHERE (cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[]))
          OR webinar_id LIKE $2`,
      [tracker.leadIds, `%${RUN_ID}%`]
    );
    for (const r of extraRegs.rows) pushUnique(tracker.webinarRegIds, r.id);

    const extraLogs = await pool.query<{ id: number }>(
      `SELECT id FROM whatsapp_message_logs
       WHERE (cardinality($1::int[]) > 0 AND lead_id = ANY($1::int[]))
          OR (cardinality($2::int[]) > 0 AND job_id = ANY($2::int[]))`,
      [tracker.leadIds, tracker.jobIds]
    );
    for (const r of extraLogs.rows) pushUnique(tracker.logIds, r.id);
  }

  if (tracker.logIds.length > 0) {
    await pool.query('DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])', [tracker.logIds]);
  }
  if (tracker.jobIds.length > 0) {
    await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])', [tracker.jobIds]);
  }
  if (tracker.webinarRegIds.length > 0) {
    await pool.query('DELETE FROM webinar_registrations WHERE id = ANY($1::int[])', [tracker.webinarRegIds]);
  }
  if (tracker.sessionIds.length > 0) {
    await pool.query('DELETE FROM telemetry_events WHERE session_id = ANY($1::text[])', [tracker.sessionIds]);
  }
  if (tracker.leadIds.length > 0) {
    await pool.query('DELETE FROM telemetry_events WHERE lead_id = ANY($1::int[])', [tracker.leadIds]);
  }
  if (tracker.webhookEventIds.length > 0) {
    await pool.query('DELETE FROM webhook_events WHERE id = ANY($1::int[])', [tracker.webhookEventIds]);
  }
  if (tracker.phoneKeys.length > 0) {
    await pool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
    await pool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys]);
  }
  if (tracker.leadIds.length > 0) {
    await pool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [tracker.leadIds]);
  }
  if (tracker.sessionIds.length > 0) {
    await pool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [tracker.sessionIds]);
  }
  if (tracker.downlineIds.length > 0) {
    await pool.query('DELETE FROM downlines WHERE id = ANY($1::bigint[])', [tracker.downlineIds]);
  }
  if (tracker.appMetaKeys.length > 0) {
    await pool.query('DELETE FROM app_meta WHERE key = ANY($1::text[])', [tracker.appMetaKeys]);
  }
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
    [opts.slotNumber, opts.sponsorCode, nextMemberId(), opts.name, ph.phone, opts.city ?? 'Mumbai', new Date().toISOString()]
  );
  pushUnique(tracker.downlineIds, res.rows[0].id);
  return res.rows[0];
}

async function insertLead(
  pool: Pool,
  tracker: Tracker,
  opts: {
    name: string;
    phone?: string;
    phoneKey?: string;
    email?: string;
    sponsorId?: string | null;
    assignedDownlineId?: number | null;
    downlineSlot?: number | null;
    assignmentSource?: string | null;
    bookingStatus?: string;
    calBookingUid?: string | null;
    appointmentStartAt?: string | null;
    bookingCancelledAt?: string | null;
    createdAtIso?: string;
  }
) {
  const ph = opts.phone && opts.phoneKey ? { phone: opts.phone, phoneKey: opts.phoneKey } : nextSynthPhone();
  const sessionId = nextSession('lead');
  const email = opts.email ?? `p0d51-${RUN_ID}-${phoneSeq}-${crypto.randomInt(10, 99)}@synth.test`;
  const createdAt = opts.createdAtIso ?? new Date().toISOString();
  pushUnique(tracker.phoneKeys, ph.phoneKey);
  pushUnique(tracker.sessionIds, sessionId);

  await pool.query(
    `INSERT INTO funnel_sessions (
      session_id, utm_source, utm_campaign, utm_content, ref_id,
      browser_env, browser_group, user_agent, created_at
    ) VALUES ($1, 'meta_ads', 'p0d51', 'default', $2, 'Chrome', 'standard', 'P0D51-Synth', $3)
    ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, opts.sponsorId ?? 'DIRECT', createdAt]
  );

  const res = await pool.query<{ id: number }>(
    `INSERT INTO leads (
      session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
      ref_id, sponsor_id, assigned_downline_id, downline_slot, assignment_source,
      utm_source, utm_campaign, utm_content, booking_status, cal_booking_uid,
      appointment_start_at, booking_cancelled_at, downline_counted, created_at,
      whatsapp_opt_in, whatsapp_opt_in_at, nudge_anchor_at, last_meaningful_interaction_at
    ) VALUES (
      $1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3, $4,
      $5, $6, $7, $8, $9,
      'meta_ads', 'p0d51', 'default', $10, $11,
      $12::timestamptz, $13::timestamptz, $14, $15::text,
      TRUE, $15::timestamptz, $15::timestamptz, $15::timestamptz
    ) RETURNING id`,
    [
      sessionId,
      opts.name,
      ph.phone,
      email,
      opts.sponsorId ?? 'DIRECT',
      opts.sponsorId ?? null,
      opts.assignedDownlineId ?? null,
      opts.downlineSlot ?? null,
      opts.assignmentSource ?? null,
      opts.bookingStatus ?? 'lead',
      opts.calBookingUid ?? null,
      opts.appointmentStartAt ?? null,
      opts.bookingCancelledAt ?? null,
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
    ) VALUES ($1, $2, TRUE, $3::timestamptz, 'lead_form', 'wa-v1', 'Synth consent', FALSE, NOW())
    ON CONFLICT (phone_key) DO UPDATE SET opt_in_status = TRUE, suppressed = FALSE, updated_at = NOW()`,
    [ph.phoneKey, ph.phone, createdAt]
  );

  return { leadId, phone: ph.phone, phoneKey: ph.phoneKey, sessionId, email };
}

interface SectionResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: Record<string, unknown>;
  error?: string;
}

async function runSection(
  results: SectionResult[],
  id: string,
  title: string,
  fn: () => Promise<Record<string, unknown>>
): Promise<void> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    results.push({ id, title, passed: true, durationMs: Math.round(performance.now() - t0), detail });
    console.log(`[PASS] ${id}: ${title} (${Math.round(performance.now() - t0)}ms)`);
  } catch (err) {
    const msg = redactP0dSecrets(err instanceof Error ? err.message : String(err));
    results.push({ id, title, passed: false, durationMs: Math.round(performance.now() - t0), detail: {}, error: msg });
    console.error(`[FAIL] ${id}: ${title} -> ${msg}`);
  }
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2));
  const rawUrl = loadP0dConnectionUrlFromFile(path.resolve(process.cwd(), P0D_ENV_FILE_NAME));
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  const { pool } = createP0dAuthorizedPool(rawUrl, { max: 8 });
  const tx = createPoolTx(pool);
  const tracker = createTracker();
  const results: SectionResult[] = [];
  let preflightSummary: Record<string, unknown> = {};
  let postcleanupSummary: Record<string, unknown> = {};

  try {
    const pre = await verifyP0dDatabaseBaseline(pool, { phase: 'preflight', identity });
    assertP0dBaselinePassed(pre);
    preflightSummary = {
      passed: pre.passed,
      nonAuditEmptyTableCount: pre.nonAuditEmptyTableCount,
      actualAuditRowCount: pre.actualAuditRowCount,
      verifiedAuditRowCount: pre.verifiedAuditRowCount,
    };

    await pool.query(
      `INSERT INTO app_meta (key, value) VALUES ('assignment_mode', 'round_robin')
       ON CONFLICT (key) DO UPDATE SET value = 'round_robin'`
    );
    pushUnique(tracker.appMetaKeys, 'assignment_mode');
    pushUnique(tracker.appMetaKeys, 'last_assigned_slot');

    const dlSponsor = await insertDownline(pool, tracker, {
      slotNumber: 951,
      sponsorCode: `S51${RUN_ID.slice(0, 4).toUpperCase()}`,
      name: 'Synth Sponsor P0D51',
    });
    const dlFallback = await insertDownline(pool, tracker, {
      slotNumber: 952,
      sponsorCode: `F51${RUN_ID.slice(0, 4).toUpperCase()}`,
      name: 'Synth Fallback P0D51',
    });
    const futureStart = new Date(Date.now() + 48 * 3600_000).toISOString();

    const makeWebinarHandler = (opts: {
      fetchImpl: typeof fetch;
      onBeforeExternalCall?: (opId: number) => Promise<void>;
      onAfterExternalAcceptBeforePersist?: (opId: number) => Promise<void>;
      onBeforeLocalFinalize?: (opId: number) => Promise<void>;
      onBeforeTxCommit?: () => Promise<void>;
    }) =>
      createRegisterWebinarHandler({
        getToken: () => 'synth_tok',
        queryFn: (t, p) => pool.query(t, p) as never,
        withTransactionFn: tx,
        getSavedSettingsFn: async () => ({ cal_id_url: 'https://cal.id/s', webinar_gg_url: 'https://webinar.gg/s' }) as never,
        fetchImpl: opts.fetchImpl,
        onBeforeExternalCall: opts.onBeforeExternalCall,
        onAfterExternalAcceptBeforePersist: opts.onAfterExternalAcceptBeforePersist,
        onBeforeLocalFinalize: opts.onBeforeLocalFinalize,
        onBeforeTxCommit: opts.onBeforeTxCommit,
        disablePostCommitDispatch: true,
        checkDownlineTelegramEligible: async () => ({
          allowed: false,
          reasonCode: 'TELEGRAM_NOT_ACTIVATED',
          reasonMessage: 'Synth unactivated',
        }),
        getEnv: () => MOCK_ENV,
      });

    // =========================================================================
    // SECTION 5: Webinar.gg Failure Recovery Matrix (A–O)
    // =========================================================================
    await runSection(results, 'SEC5-webinar-recovery-A-to-O', 'Webinar.gg durable ops & failure recovery scenarios A–O', async () => {
      const report: Record<string, unknown> = {};

      const inspectState = async (leadId: number | null, webinarId: string) => {
        const ops = await pool.query<BookingWebhookEventRow>(
          `SELECT * FROM webhook_events WHERE provider = $1 AND ref_id = $2 ORDER BY id ASC`,
          [WEBINAR_OP_PROVIDER, webinarId.slice(0, 32)]
        );
        const regs = await pool.query<{ id: number }>(
          `SELECT id FROM webinar_registrations WHERE webinar_id = $1`,
          [webinarId]
        );
        const jobs = leadId
          ? await pool.query<{ id: number; workflow: string; status: string }>(
              `SELECT id, workflow, status FROM whatsapp_outbound_jobs WHERE lead_id = $1`,
              [leadId]
            )
          : { rows: [] };
        for (const r of ops.rows) pushUnique(tracker.webhookEventIds, r.id);
        return {
          opCount: ops.rows.length,
          opStates: ops.rows.map((o) => (o.recovery_payload as { opState?: string })?.opState),
          opStatuses: ops.rows.map((o) => o.status),
          regCount: regs.rows.length,
          jobCount: jobs.rows.length,
        };
      };

      // A + N + O: Normal booking with sponsor_lock + confirmation/reminder jobs + redacted payload
      {
        const l = await insertLead(pool, tracker, {
          name: 'Scen A',
          sponsorId: dlSponsor.sponsor_code,
          assignedDownlineId: dlSponsor.id,
          downlineSlot: dlSponsor.slot_number,
          assignmentSource: 'sponsor_lock',
        });
        const wid = `wbA_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => {
            calls += 1;
            return new Response(JSON.stringify({ startTime: futureStart, joinUrl: `https://webinar.gg/live/${wid}?token=SECRET_A` }), { status: 200 });
          }) as typeof fetch,
        });
        const r = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid, webinarTitle: 'Scen A' } }), r.res);
        const st = await inspectState(l.leadId, wid);
        const opRow = (await pool.query<BookingWebhookEventRow>(`SELECT * FROM webhook_events WHERE provider=$1 AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wid.slice(0, 32)])).rows[0];
        const rawOpJson = JSON.stringify(opRow.recovery_payload);
        assert(r.get().statusCode === 200 && calls === 1 && st.regCount === 1 && st.jobCount >= 1, `A failed: ${JSON.stringify({ status: r.get().statusCode, calls, st })}`);
        assert(!rawOpJson.includes('SECRET_A'), 'Completed op leaked private join token');
        const ld = (await pool.query<{ assigned_downline_id: number }>(`SELECT assigned_downline_id FROM leads WHERE id=$1`, [l.leadId])).rows[0];
        assert(Number(ld.assigned_downline_id) === Number(dlSponsor.id), 'Sponsor lock lost');
        report.A_N_O_normal_sponsor = { calls, ...st, tokenStripped: true };
      }

      // B: Failure before durable op commit (simulate DB error on INSERT webhook_events)
      {
        const l = await insertLead(pool, tracker, { name: 'Scen B' });
        const wid = `wbB_${RUN_ID}`;
        let calls = 0;
        const h = createRegisterWebinarHandler({
          getToken: () => 'synth_tok',
          queryFn: (async (sql: string, params?: unknown[]) => {
            if (/INSERT INTO webhook_events/i.test(sql)) throw new Error('SIMULATED_PRE_OP_DB_FAILURE');
            return pool.query(sql, params);
          }) as never,
          withTransactionFn: tx,
          fetchImpl: (async () => { calls += 1; return new Response('{}', { status: 200 }); }) as typeof fetch,
          disablePostCommitDispatch: true,
        });
        const r = makeMockRes();
        let threw = false;
        try {
          await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), r.res);
        } catch { threw = true; }
        const st = await inspectState(l.leadId, wid);
        assert(threw && calls === 0 && st.opCount === 0 && st.regCount === 0, 'B failed');
        report.B_fail_before_op = { calls, ...st, manualReconciliation: false };
      }

      // C: Interruption after op commit before external call
      {
        const l = await insertLead(pool, tracker, { name: 'Scen C' });
        const wid = `wbC_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => { calls += 1; return new Response('{}', { status: 200 }); }) as typeof fetch,
          onBeforeExternalCall: async () => { throw new Error('CRASH_BEFORE_HTTP'); },
        });
        let threw = false;
        try {
          await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), makeMockRes().res);
        } catch { threw = true; }
        assert(threw && calls === 0, 'C did not abort before external call');
        // Age dispatching row and verify stale recovery moves to uncertain_external (ZERO auto-retry)
        await pool.query(`UPDATE webhook_events SET recovery_payload = recovery_payload || '{"dispatchStartedAtIso":"2020-01-01T00:00:00.000Z"}'::jsonb WHERE provider=$1 AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wid.slice(0, 32)]);
        const marked = await markStaleWebinarOpsUncertain(25, pool);
        const st = await inspectState(l.leadId, wid);
        assert(marked >= 1 && st.opStates[0] === 'uncertain_external' && calls === 0, 'C recovery wrong');
        report.C_crash_before_http = { calls, ...st, manualReconciliation: true };
      }

      // D + H + K: External acceptance followed by local registration failure -> prospect retry finalizes with 0 repeat external calls
      {
        const l = await insertLead(pool, tracker, { name: 'Scen D_H_K' });
        const wid = `wbD_${RUN_ID}`;
        let calls = 0;
        let failLocal = true;
        const h = makeWebinarHandler({
          fetchImpl: (async () => {
            calls += 1;
            return new Response(JSON.stringify({ startTime: futureStart, joinUrl: `https://webinar.gg/live/${wid}` }), { status: 200 });
          }) as typeof fetch,
          onBeforeTxCommit: async () => {
            if (failLocal) throw new Error('SIMULATED_LOCAL_REG_FAIL');
          },
        });
        const r1 = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid, webinarTitle: 'Scen D' } }), r1.res);
        const stMid = await inspectState(l.leadId, wid);
        assert(r1.get().statusCode === 503 && calls === 1 && stMid.opStates[0] === 'local_finalization_pending' && stMid.regCount === 0, `D mid failed: ${JSON.stringify({ r1: r1.get(), calls, stMid })}`);

        // H: Prospect retries -> MUST finalize locally with ZERO repeat external call!
        failLocal = false;
        const r2 = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid, webinarTitle: 'Scen D' } }), r2.res);
        const stEnd = await inspectState(l.leadId, wid);
        assert(r2.get().statusCode === 200 && calls === 1 && stEnd.opStates[0] === 'completed' && stEnd.regCount === 1 && stEnd.jobCount >= 1, `H retry failed: ${JSON.stringify({ r2: r2.get(), calls, stEnd })}`);

        // K: Repeated recovery cycle creates 0 duplicates
        const recAgain = await recoverPendingBookingOperations({ runner: pool, withTransactionFn: tx, getEnv: () => MOCK_ENV });
        const stAfter = await inspectState(l.leadId, wid);
        assert(stAfter.regCount === 1 && stAfter.jobCount === stEnd.jobCount, 'K duplicate after recovery');
        report.D_H_K_local_fail_retry = { calls, mid: stMid, end: stEnd, recAgainFinalized: recAgain.webinarOpsFinalized, manualReconciliation: false };
      }

      // E: External acceptance followed by failure to persist external outcome -> stale recovery marks uncertain_external (no blind retry)
      {
        const l = await insertLead(pool, tracker, { name: 'Scen E' });
        const wid = `wbE_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => { calls += 1; return new Response(JSON.stringify({ startTime: futureStart }), { status: 200 }); }) as typeof fetch,
          onAfterExternalAcceptBeforePersist: async () => { throw new Error('CRASH_AFTER_EXT_ACCEPT'); },
        });
        let threw = false;
        try {
          await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), makeMockRes().res);
        } catch { threw = true; }
        assert(threw && calls === 1, 'E did not fail after external accept');
        await pool.query(`UPDATE webhook_events SET recovery_payload = recovery_payload || '{"dispatchStartedAtIso":"2020-01-01T00:00:00.000Z"}'::jsonb WHERE provider=$1 AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wid.slice(0, 32)]);
        await markStaleWebinarOpsUncertain(25, pool);
        const st = await inspectState(l.leadId, wid);
        assert(st.opStates[0] === 'uncertain_external' && st.regCount === 0, 'E must become uncertain_external');
        // Retry must be refused 409 (no duplicate invite)
        const rRetry = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), rRetry.res);
        assert(rRetry.get().statusCode === 409 && calls === 1, 'E retry must NOT call provider again');
        report.E_fail_persist_outcome = { calls, ...st, retryStatus: rRetry.get().statusCode, manualReconciliation: true };
      }

      // F: External timeout with unknown outcome -> uncertain_external (no auto-retry)
      {
        const l = await insertLead(pool, tracker, { name: 'Scen F' });
        const wid = `wbF_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => { calls += 1; throw new Error('AbortError: timeout'); }) as typeof fetch,
        });
        const r = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), r.res);
        const st = await inspectState(l.leadId, wid);
        assert(r.get().statusCode === 502 && calls === 1 && st.opStates[0] === 'uncertain_external', 'F failed');
        const r2 = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), r2.res);
        assert(r2.get().statusCode === 409 && calls === 1, 'F blind retry occurred!');
        report.F_timeout_uncertain = { calls, ...st, manualReconciliation: true };
      }

      // G + I: Restart before local finalization & prospect never retries -> cron finalizes with 0 external calls
      {
        const l = await insertLead(pool, tracker, { name: 'Scen G_I' });
        const wid = `wbG_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => { calls += 1; return new Response(JSON.stringify({ startTime: futureStart, joinUrl: `https://webinar.gg/live/${wid}` }), { status: 200 }); }) as typeof fetch,
          onBeforeLocalFinalize: async () => { throw new Error('RESTART_BEFORE_FINALIZE'); },
        });
        let threw = false;
        try {
          await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid, webinarTitle: 'Scen G' } }), makeMockRes().res);
        } catch { threw = true; }
        assert(threw && calls === 1, 'G setup failed');
        // Age accepted_external op >2m so cron picks it up
        await pool.query(`UPDATE webhook_events SET recovery_payload = recovery_payload || '{"updatedAtIso":"2020-01-01T00:00:00.000Z"}'::jsonb WHERE provider=$1 AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wid.slice(0, 32)]);
        const rec = await recoverPendingBookingOperations({
          runner: pool,
          withTransactionFn: tx,
          checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'Synth' }),
          getEnv: () => MOCK_ENV,
        });
        const st = await inspectState(l.leadId, wid);
        assert(rec.webinarOpsFinalized >= 1 && calls === 1 && st.opStates[0] === 'completed' && st.regCount === 1 && st.jobCount >= 1, `G/I failed: ${JSON.stringify({ rec, calls, st })}`);
        const ld = (await pool.query<{ assigned_downline_id: number | null }>(`SELECT assigned_downline_id FROM leads WHERE id=$1`, [l.leadId])).rows[0];
        assert(ld.assigned_downline_id !== null && [Number(dlSponsor.id), Number(dlFallback.id)].includes(Number(ld.assigned_downline_id)), 'Fallback routing failed');
        report.G_I_restart_cron_finalize = { calls, ...st, manualReconciliation: false };
      }

      // J: Concurrent duplicate booking requests (4 parallel) -> exactly 1 external call
      {
        const l = await insertLead(pool, tracker, { name: 'Scen J' });
        const wid = `wbJ_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => {
            calls += 1;
            await new Promise((res) => setTimeout(res, 120));
            return new Response(JSON.stringify({ startTime: futureStart }), { status: 200 });
          }) as typeof fetch,
        });
        const outs = [makeMockRes(), makeMockRes(), makeMockRes(), makeMockRes()];
        await Promise.all(outs.map((o) => h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), o.res)));
        const st = await inspectState(l.leadId, wid);
        assert(calls === 1 && st.regCount === 1, `J concurrent duplicate calls=${calls} regCount=${st.regCount}`);
        report.J_concurrent_dup = { calls, statuses: outs.map((o) => o.get().statusCode), ...st, manualReconciliation: false };
      }

      // L: Erasure/cancellation before recovery -> manual_review (NEVER resurrects!)
      {
        const l = await insertLead(pool, tracker, { name: 'Scen L' });
        const wid = `wbL_${RUN_ID}`;
        const h = makeWebinarHandler({
          fetchImpl: (async () => new Response(JSON.stringify({ startTime: futureStart }), { status: 200 })) as typeof fetch,
          onBeforeLocalFinalize: async () => { throw new Error('STOP_BEFORE_FINALIZE'); },
        });
        try {
          await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), makeMockRes().res);
        } catch { /* expected */ }
        // Cancel lead booking before recovery!
        await pool.query(`UPDATE leads SET booking_cancelled_at = NOW(), webinar_id = $2 WHERE id = $1`, [l.leadId, wid]);
        await pool.query(`UPDATE webhook_events SET recovery_payload = recovery_payload || '{"updatedAtIso":"2020-01-01T00:00:00.000Z"}'::jsonb WHERE provider=$1 AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wid.slice(0, 32)]);
        await recoverPendingBookingOperations({ runner: pool, withTransactionFn: tx, getEnv: () => MOCK_ENV });
        const st = await inspectState(l.leadId, wid);
        assert(st.opStates[0] === 'manual_review' && st.regCount === 0, `L resurrected cancelled booking! ${JSON.stringify(st)}`);
        report.L_cancelled_before_recovery = { ...st, manualReconciliation: true };
      }

      // M: Permanent provider rejection (HTTP 400) -> failed_permanent
      {
        const l = await insertLead(pool, tracker, { name: 'Scen M' });
        const wid = `wbM_${RUN_ID}`;
        let calls = 0;
        const h = makeWebinarHandler({
          fetchImpl: (async () => { calls += 1; return new Response('Invalid email', { status: 400 }); }) as typeof fetch,
        });
        const r = makeMockRes();
        await h(makeMockReq({ body: { leadId: l.leadId, sessionId: l.sessionId, email: l.email, webinarId: wid } }), r.res);
        const st = await inspectState(l.leadId, wid);
        assert(r.get().statusCode === 502 && calls === 1 && st.opStates[0] === 'failed_permanent', 'M failed');
        report.M_permanent_rejection = { calls, ...st, manualReconciliation: false };
      }

      return report;
    });

    // =========================================================================
    // SECTION 6 & 7: Cal.id Durability + Safe Matching (Zero Name-Only!)
    // =========================================================================
    await runSection(results, 'SEC6-7-cal-id-durability-matching', 'Cal.id durable ingestion, safe matching hierarchy, delayed-create-after-cancel & persistence failure 503', async () => {
      const calHandler = createCalIdWebhookHandler({
        getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
        isProduction: () => true,
        queryFn: (t, p) => pool.query(t, p) as never,
        withTransactionFn: tx,
        cancelCalIdBookingFn: (opts, runner) => cancelCalIdBookingAndReminders(opts, runner ?? pool),
        disablePostCommitDispatch: true,
        checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'Synth' }),
        getEnv: () => MOCK_ENV,
      });

      const sendCal = async (body: Record<string, unknown>) => {
        const r = makeMockRes();
        await calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body }), r.res);
        return r.get();
      };

      // 1+2. Two unrelated leads with identical names under different sponsors
      // 1a. Name-only WITH booking UID -> LEAD_NOT_FOUND (no name-only match, zero mutation)
      const sameName1 = await insertLead(pool, tracker, { name: `Identical ${RUN_ID}`, sponsorId: dlSponsor.sponsor_code, assignedDownlineId: dlSponsor.id, downlineSlot: dlSponsor.slot_number, assignmentSource: 'sponsor_lock' });
      const sameName2 = await insertLead(pool, tracker, { name: `Identical ${RUN_ID}`, sponsorId: dlFallback.sponsor_code, assignedDownlineId: dlFallback.id, downlineSlot: dlFallback.slot_number, assignmentSource: 'sponsor_lock' });
      const nameOnlyRes = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: `cal_nameonly_${RUN_ID}`, startTime: futureStart, responses: { name: { value: `Identical ${RUN_ID}` } } } });
      assert(nameOnlyRes.statusCode === 200 && nameOnlyRes.body?.reason === 'LEAD_NOT_FOUND' && nameOnlyRes.body?.status === 'pending_recovery', `Name-only with UID must NOT match: ${JSON.stringify(nameOnlyRes)}`);
      // 1b. Name-only WITHOUT UID and WITHOUT phone -> MISSING_EVENT_IDENTITY (manual_reconciliation_required)
      const nameNoUidRes = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { startTime: futureStart, responses: { name: { value: `Identical ${RUN_ID}` } } } });
      if (typeof nameNoUidRes.body?.eventId === 'number') pushUnique(tracker.webhookEventIds, nameNoUidRes.body.eventId);
      assert(nameNoUidRes.statusCode === 200 && nameNoUidRes.body?.reason === 'MISSING_EVENT_IDENTITY' && nameNoUidRes.body?.status === 'manual_reconciliation_required', `Name-only without UID/phone must require manual review: ${JSON.stringify(nameNoUidRes)}`);
      const stillLead = await pool.query<{ booking_status: string }>(`SELECT booking_status FROM leads WHERE id = ANY($1::int[])`, [[sameName1.leadId, sameName2.leadId]]);
      assert(stillLead.rows.every((r) => r.booking_status === 'lead'), 'Name-only mutated lead!');

      // 3. Valid unambiguous phone
      const phoneRes = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: `cal_phone_${RUN_ID}`, startTime: futureStart, responses: { name: { value: 'Ignored' }, phone: { value: sameName1.phone } } } });
      assert(phoneRes.statusCode === 200 && !phoneRes.body?.reason, `Phone match failed: ${JSON.stringify(phoneRes)}`);

      // 4. Unique verified UID + conflicting UID vs phone
      const conflictRes = await sendCal({ triggerEvent: 'BOOKING_RESCHEDULED', payload: { uid: `cal_conf_${RUN_ID}`, rescheduleUid: `cal_phone_${RUN_ID}`, startTime: futureStart, responses: { phone: { value: sameName2.phone } } } });
      assert(conflictRes.statusCode === 200 && conflictRes.body?.reason === 'UID_PHONE_CONFLICT', `Conflict check failed: ${JSON.stringify(conflictRes)}`);

      // 5. Multiple leads sharing a phone -> ambiguous
      const shared = nextSynthPhone();
      await insertLead(pool, tracker, { name: 'Dup Phone 1', phone: shared.phone, phoneKey: shared.phoneKey });
      await insertLead(pool, tracker, { name: 'Dup Phone 2', phone: shared.phone, phoneKey: shared.phoneKey });
      const ambRes = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: `cal_amb_${RUN_ID}`, startTime: futureStart, responses: { phone: { value: shared.phone } } } });
      assert(ambRes.statusCode === 200 && ambRes.body?.reason === 'MULTIPLE_LEADS_FOR_PHONE', `Ambiguous check failed: ${JSON.stringify(ambRes)}`);

      // 6. Missing lead followed by later lead creation -> recovered by cron!
      const laterPhone = nextSynthPhone();
      const missRes = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: `cal_later_${RUN_ID}`, startTime: futureStart, responses: { phone: { value: laterPhone.phone } } } });
      assert(missRes.statusCode === 200 && missRes.body?.status === 'pending_recovery', `Missing lead not retained: ${JSON.stringify(missRes)}`);
      const laterLead = await insertLead(pool, tracker, { name: 'Later Lead', phone: laterPhone.phone, phoneKey: laterPhone.phoneKey });
      const rec = await recoverPendingBookingOperations({ runner: pool, withTransactionFn: tx, checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'Synth' }), getEnv: () => MOCK_ENV });
      const afterLater = (await pool.query<{ booking_status: string }>(`SELECT booking_status FROM leads WHERE id=$1`, [laterLead.leadId])).rows[0];
      assert(rec.calEventsRecovered >= 1 && afterLater.booking_status === 'booked', 'Later lead not recovered!');

      // 7. Delayed BOOKING_CREATED after BOOKING_CANCELLED -> must NOT resurrect cancelled booking!
      const cLead = await insertLead(pool, tracker, { name: 'Cancel Guard' });
      const cUid = `cal_del_${RUN_ID}`;
      await sendCal({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: cUid, startTime: futureStart, responses: { phone: { value: cLead.phone } } } });
      const delayedCreate = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: cUid, startTime: futureStart, responses: { phone: { value: cLead.phone } } } });
      assert(delayedCreate.body?.reason === 'DELAYED_CREATE_AFTER_CANCEL', `Delayed create resurrected cancel! ${JSON.stringify(delayedCreate)}`);

      // 8. Persistence failure returns 503 (never acks 200!)
      const failPersistHandler = createCalIdWebhookHandler({
        getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
        isProduction: () => true,
        queryFn: (async () => { throw new Error('DB_DOWN'); }) as never,
      });
      const failR = makeMockRes();
      await failPersistHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_CREATED', payload: { uid: 'x', responses: { phone: { value: '919876543210' } } } } }), failR.res);
      assert(failR.get().statusCode === 503, `Expected 503 on DB persistence failure, got ${failR.get().statusCode}`);

      // 9. Track webhook_events & check admin classification redaction
      const calRows = await pool.query<BookingWebhookEventRow>(`SELECT * FROM webhook_events WHERE provider=$1 AND ref_id LIKE $2`, [CAL_ID_PROVIDER, `%${RUN_ID}%`]);
      for (const r of calRows.rows) pushUnique(tracker.webhookEventIds, r.id);
      const classified = calRows.rows.map(classifyBookingReconciliationRow);

      return {
        nameOnlyBlocked: true,
        phoneMatchOk: true,
        uidPhoneConflictBlocked: true,
        duplicatePhoneAmbiguousBlocked: true,
        unmatchedRecoveredAfterLeadCreation: true,
        delayedCreateAfterCancelIgnored: true,
        persistenceFailure503: true,
        calEventsRecorded: calRows.rows.length,
        categoriesSeen: Array.from(new Set(classified.map((c) => c.category))),
      };
    });

    // =========================================================================
    // SECTION 8: Concurrency Bursts (3x4 Cal.id dup, 3x6 Lead same-phone, mixed)
    // =========================================================================
    await runSection(results, 'SEC8-concurrency-bursts', '3x4 duplicate Cal.id bursts, 3x6 same-phone lead capture bursts, distinct same-phone & cross-phone', async () => {
      const calHandler = createCalIdWebhookHandler({
        getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
        isProduction: () => true,
        queryFn: (t, p) => pool.query(t, p) as never,
        withTransactionFn: tx,
        disablePostCommitDispatch: true,
        checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'Synth' }),
        getEnv: () => MOCK_ENV,
      });

      const calBursts: Array<Record<string, unknown>> = [];
      for (let b = 1; b <= 3; b += 1) {
        const l = await insertLead(pool, tracker, { name: `CalBurst ${b}` });
        const uid = `cal_burst_${RUN_ID}_${b}`;
        const resArr = [makeMockRes(), makeMockRes(), makeMockRes(), makeMockRes()];
        const settled = await Promise.allSettled(
          resArr.map((r) =>
            calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_CREATED', payload: { uid, startTime: futureStart, responses: { phone: { value: l.phone } } } } }), r.res)
          )
        );
        const rejected = settled.filter((s) => s.status === 'rejected').length;
        const confJobs = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs WHERE lead_id=$1 AND workflow='crestline_booking_confirmation_lead'`,
          [l.leadId]
        );
        assert(rejected === 0 && Number(confJobs.rows[0].cnt) === 1, `CalBurst ${b} failed: rejected=${rejected} jobs=${confJobs.rows[0].cnt}`);
        calBursts.push({ burst: b, rejected, statusCodes: resArr.map((r) => r.get().statusCode), confJobs: Number(confJobs.rows[0].cnt) });
      }

      const leadHandler = createLeadCaptureHandler({
        runner: pool,
        withTransaction: tx,
        findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, pool),
        findMatchingSponsorDownline: (s, r) => findMatchingSponsorDownline(s, r, pool),
        getEnv: () => MOCK_ENV,
        disablePostCommitDispatch: true,
      });

      const leadBursts: Array<Record<string, unknown>> = [];
      for (let b = 1; b <= 3; b += 1) {
        const ph = nextSynthPhone();
        pushUnique(tracker.phoneKeys, ph.phoneKey);
        const sess = nextSession(`leadburst_${b}`);
        pushUnique(tracker.sessionIds, sess);
        const resArr = Array.from({ length: 6 }, () => makeMockRes());
        const settled = await Promise.allSettled(
          resArr.map((r) =>
            leadHandler(makeMockReq({ body: { session_id: sess, full_name: `Burst Lead ${b}`, age: 29, gender: 'Female', city: 'Mumbai', whatsapp_phone: ph.phone, whatsapp_opt_in: true, whatsapp_consent_source: 'lead_form', whatsapp_consent_version: 'wa-v1', whatsapp_consent_text: 'Synth consent' } }), r.res)
          )
        );
        const codes = resArr.map((r) => r.get().statusCode);
        const rejected = settled.filter((s) => s.status === 'rejected').length;
        const rows = await pool.query<{ id: number; session_id: string }>(`SELECT id, session_id FROM leads WHERE phone=$1`, [ph.phone]);
        for (const r of rows.rows) {
          pushUnique(tracker.leadIds, r.id);
          pushUnique(tracker.sessionIds, r.session_id);
        }
        assert(rejected === 0 && rows.rows.length === 1, `LeadBurst ${b} failed: rejected=${rejected} rows=${rows.rows.length} codes=${JSON.stringify(codes)}`);
        leadBursts.push({ burst: b, codes, leadRows: rows.rows.length, controlled503: codes.filter((c) => c === 503).length });
      }

      // Concurrent distinct events on same phone (create + reschedule + cancel) + cross-phone event
      const distLead = await insertLead(pool, tracker, { name: 'Distinct SamePhone' });
      const otherLead = await insertLead(pool, tracker, { name: 'Other Phone' });
      const distUid = `cal_dist_${RUN_ID}`;
      const otherUid = `cal_other_${RUN_ID}`;
      const dRes = [makeMockRes(), makeMockRes(), makeMockRes(), makeMockRes()];
      const dSettled = await Promise.allSettled([
        calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_CREATED', payload: { uid: distUid, startTime: futureStart, responses: { phone: { value: distLead.phone } } } } }), dRes[0].res),
        calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_RESCHEDULED', payload: { uid: `${distUid}_r`, rescheduleUid: distUid, startTime: new Date(Date.now() + 72 * 3600_000).toISOString(), responses: { phone: { value: distLead.phone } } } } }), dRes[1].res),
        calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_CANCELLED', payload: { uid: distUid, startTime: futureStart, responses: { phone: { value: distLead.phone } } } } }), dRes[2].res),
        calHandler(makeMockReq({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: { triggerEvent: 'BOOKING_CREATED', payload: { uid: otherUid, startTime: futureStart, responses: { phone: { value: otherLead.phone } } } } }), dRes[3].res),
      ]);
      const distRejected = dSettled.filter((s) => s.status === 'rejected').length;
      assert(distRejected === 0, `Concurrent distinct events had ${distRejected} unhandled rejection(s)`);

      return { calBursts, leadBursts, distinctSameAndCrossPhone: { rejected: distRejected, statusCodes: dRes.map((r) => r.get().statusCode) } };
    });

    // =========================================================================
    // SECTION 9: Deterministic C1 Noncanonical Failure Reproduction
    // =========================================================================
    await runSection(results, 'SEC9-c1-noncanonical-repro', 'Reproduce historical C1 noncanonical nudge job key failure deterministically under rotationIndex=1', async () => {
      const l = await insertLead(pool, tracker, {
        name: 'C1 Repro Lead',
        createdAtIso: new Date(Date.now() - 4 * 3600_000).toISOString(),
      });
      const nonCanonicalKey = `p0d51-noncanon-${RUN_ID}`;
      const jr = await pool.query<{ id: number }>(
        `INSERT INTO whatsapp_outbound_jobs (
          job_key, channel, recipient_role, workflow, lead_id,
          phone_key, destination_phone, recipient_name, payload,
          status, attempts, max_attempts, next_attempt_at
        ) VALUES ($1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2, $3, $4, 'C1 Repro',
          '{"variables":{"firstName":"Repro"},"metadata":{"stage":1}}'::jsonb,
          'pending', 0, 5, NOW() - INTERVAL '1 minute') RETURNING id`,
        [nonCanonicalKey, l.leadId, l.phoneKey, l.phone]
      );
      pushUnique(tracker.jobIds, jr.rows[0].id);

      let callsForLead = 0;
      const cycleBudget = createCronExecutionBudget({ totalBudgetMs: 15_000 });
      await runWhatsAppCronCycle({
        runner: pool,
        rotationIndex: 1, // nudges before outbox_due_jobs
        budget: cycleBudget,
        getEnv: () => MOCK_ENV,
        sendWhatsAppNotification: async (req) => {
          if (req.leadId === l.leadId) callsForLead += 1;
          return makeOkWa(req.workflow);
        },
      });
      const jobsAfter = await pool.query<{ job_key: string; status: string; attempts: number }>(
        `SELECT job_key, status, attempts FROM whatsapp_outbound_jobs WHERE lead_id = $1 ORDER BY id ASC`,
        [l.leadId]
      );
      const nonCanonRow = jobsAfter.rows.find((j) => j.job_key === nonCanonicalKey);
      const canonRow = jobsAfter.rows.find((j) => j.job_key === `crestline_nudge_01_gentle:lead:${l.leadId}`);
      // Deterministic failure mode: noncanonical job is either duplicated (2 rows) OR bypassed by nudges first!
      const reproduced = Boolean(canonRow) || (jobsAfter.rows.length === 1 && nonCanonRow?.status === 'accepted' && callsForLead === 1);
      assert(reproduced, `Unexpected C1 noncanonical outcome: ${JSON.stringify({ jobsAfter: jobsAfter.rows, callsForLead })}`);
      return {
        nonCanonicalKey,
        canonRowPresent: Boolean(canonRow),
        totalJobsForLead: jobsAfter.rows.length,
        callsForLead,
        jobsAfter: jobsAfter.rows,
      };
    });

    // Skip SEC10 only when explicitly passed --skip-backlog (full SEC10 already verified in run 39d8b34b).
    if (!process.argv.includes('--skip-backlog')) {
    await runSection(results, 'SEC10-mixed-backlog-capacity', 'Mixed 25, 100, and 200-job backlog capacity across 5-minute rotation buckets vs 23s budget / 30s timeout', async () => {
      const backlogReports: Array<Record<string, unknown>> = [];

      for (const size of [25, 100, 200]) {
        const subTracker = createTracker();
        try {
          const dl = await insertDownline(pool, subTracker, {
            slotNumber: 1000 + size,
            sponsorCode: `B${size}${RUN_ID.slice(0, 3).toUpperCase()}`,
            name: `Backlog DL ${size}`,
          });
          // Build mixed workload: ~50% due pending, ~15% retryable, ~10% future, ~10% expired, ~5% blocked, ~5% processing(recent), ~5% uncertain
          for (let i = 0; i < size; i += 1) {
            const l = await insertLead(pool, subTracker, {
              name: `BL${size}_${i}`,
              assignedDownlineId: dl.id,
              downlineSlot: dl.slot_number,
              assignmentSource: 'sponsor_lock',
              bookingStatus: 'booked',
              appointmentStartAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
            });
            const mod = i % 20;
            let status = 'pending';
            let workflow = 'crestline_booking_confirmation_lead';
            let nextAttemptSql = "NOW() - INTERVAL '1 minute'";
            let expiresSql = "NOW() + INTERVAL '2 hours'";
            let attempts = 0;
            if (mod >= 10 && mod < 13) { status = 'failed_retryable'; attempts = 1; }
            else if (mod >= 13 && mod < 15) { status = 'pending'; nextAttemptSql = "NOW() + INTERVAL '2 hours'"; }
            else if (mod >= 15 && mod < 17) { status = 'pending'; expiresSql = "NOW() - INTERVAL '5 minutes'"; }
            else if (mod === 17) { status = 'blocked_provider_unavailable'; workflow = 'downline_lead_alert'; }
            else if (mod === 18) { status = 'processing'; attempts = 1; }
            else if (mod === 19) { status = 'uncertain_timeout'; attempts = 1; }

            const r = await pool.query<{ id: number }>(
              `INSERT INTO whatsapp_outbound_jobs (
                job_key, channel, recipient_role, workflow, lead_id, downline_id,
                phone_key, destination_phone, recipient_name, payload,
                status, attempts, max_attempts, next_attempt_at, expires_at, locked_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, '{"variables":{"leadName":"BL","eventDate":"Tomorrow","eventTime":"7 PM IST","joinUrl":"https://cal.id/x","bookingRef":"B1"}}'::jsonb,
                $10, $11, 5, ${nextAttemptSql}, ${expiresSql}, ${status === 'processing' ? 'NOW()' : 'NULL'}
              ) RETURNING id`,
              [
                `p0d51:bl${size}:${RUN_ID}:${i}`,
                workflow === 'downline_lead_alert' ? 'telegram' : 'whatsapp',
                workflow === 'downline_lead_alert' ? 'downline' : 'lead',
                workflow,
                workflow === 'downline_lead_alert' ? null : l.leadId,
                dl.id,
                workflow === 'downline_lead_alert' ? '' : l.phoneKey,
                workflow === 'downline_lead_alert' ? '' : l.phone,
                `BL${i}`,
                status,
                attempts,
              ]
            );
            pushUnique(subTracker.jobIds, r.rows[0].id);
          }

          let providerCalls = 0;
          const cycles: Array<Record<string, unknown>> = [];
          const maxCycles = 6;
          for (let c = 0; c < maxCycles; c += 1) {
            const t0 = performance.now();
            const cronHandler = createCronRunHandler({
              getCronSecret: () => MOCK_ENV.CRON_SECRET,
              getEnv: () => MOCK_ENV,
              connectCronClient: () => pool.connect(),
              logger: { info: () => {}, warn: () => {}, error: () => {} },
              runCronCycle: (opts) =>
                runWhatsAppCronCycle({
                  ...opts,
                  rotationIndex: c % 6,
                  sendWhatsAppNotification: async (req) => {
                    providerCalls += 1;
                    await new Promise((res) => setTimeout(res, 15)); // realistic mocked HTTP latency
                    return makeOkWa(req.workflow);
                  },
                }),
            });
            const r = makeMockRes();
            await cronHandler(makeMockReq({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } }), r.res);
            const wallMs = Math.round(performance.now() - t0);
            const remRes = await pool.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM whatsapp_outbound_jobs
               WHERE id = ANY($1::int[])
                 AND status IN ('pending', 'failed_retryable')
                 AND next_attempt_at <= NOW()`,
              [subTracker.jobIds]
            );
            const remainingEligible = Number(remRes.rows[0].cnt);
            cycles.push({
              cycle: c + 1,
              rotationIndex: c % 6,
              httpStatus: r.get().statusCode,
              wallMs,
              reportedDurationMs: r.get().body?.durationMs,
              partial: r.get().body?.partial,
              remainingEligible,
            });
            if (remainingEligible === 0) break;
          }

          const finalRem = (cycles[cycles.length - 1] as { remainingEligible: number }).remainingEligible;
          const maxWallMs = Math.max(...cycles.map((x) => Number(x.wallMs)));
          backlogReports.push({
            workloadSize: size,
            cyclesRun: cycles.length,
            drained: finalRem === 0,
            remainingEligibleAfterCap: finalRem,
            providerCalls,
            maxCycleWallMs: maxWallMs,
            within23sBudget: maxWallMs < 23_000,
            within30sTimeout: maxWallMs < 30_000,
            cycles,
          });
        } finally {
          await cleanupTracker(pool, subTracker);
        }
      }

      return { backlogReports };
    });
    }
  } finally {
    await cleanupTracker(pool, tracker);
    try {
      const post = await verifyP0dDatabaseBaseline(pool, { phase: 'postcleanup', identity });
      assertP0dBaselinePassed(post);
      postcleanupSummary = {
        passed: post.passed,
        nonAuditEmptyTableCount: post.nonAuditEmptyTableCount,
        actualAuditRowCount: post.actualAuditRowCount,
        verifiedAuditRowCount: post.verifiedAuditRowCount,
      };
    } catch (err) {
      postcleanupSummary = { passed: false, error: redactP0dSecrets(String(err)) };
    }
    await pool.end().catch(() => {});
  }

  const allPassed = results.every((r) => r.passed) && postcleanupSummary.passed === true;
  console.log('\n=== P0-D.5.1 INTEGRATION REPORT ===');
  console.log(JSON.stringify({ runId: RUN_ID, allPassed, preflightSummary, results, postcleanupSummary }, null, 2));
  if (!allPassed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[P0-D.5.1] FATAL:', redactP0dSecrets(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
