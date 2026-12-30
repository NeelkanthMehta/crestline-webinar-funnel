import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { createAdminAuthRateLimiter } from '../server/auth.ts';
import { createBookingReconciliationResolveHandler } from '../server/bookingAdmin.ts';
import {
  createCalIdBookingIntentHandler,
  createCalIdWebhookHandler,
} from '../server/bookingEndpoints.ts';
import { CAL_ID_PROVIDER } from '../server/bookingOperations.ts';
import { generateCalIdBookingRef } from '../server/calIdCorrelation.ts';
import {
  type QueryRunner,
  validateAndNormalizeIndianMobile,
  verifyCalIdCorrelationSchema,
} from '../server/db.ts';
import { createLeadCaptureHandler } from '../server/leadCapture.ts';
import {
  acquirePhoneLifecycleLock,
  prepareAndPersistPostBookingJobs,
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
} from '../server/p0dIntegrationRunner.ts';
import {
  executeControlledManualLeadErasure,
  scanResidualPiiForLead,
} from '../server/privacyManualErasure.ts';
import {
  evaluateCalIdBookingRetention,
  evaluateCalIdIntentRetention,
  MS_PER_UTC_DAY,
} from '../server/privacyRetention.ts';

/**
 * Isolated PostgreSQL Integration Test Suite — Option C1 + C2 (Cal.id Correlation)
 *
 * Strictly isolated & fail-closed:
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 * - Additive Option C1 DDL (`cal_id_booking_intents`, `cal_id_bookings` + indexes)
 *   runs ONLY when BOTH `--apply-schema` AND `ALLOW_P2_C1_SCHEMA_INIT=true` are set;
 *   otherwise the runner fails closed if the tables do not yet exist.
 * - Reads exclusively `P0D_TEST_DATABASE_URL` from `.env.p0d.local` (never dotenv,
 *   never `DATABASE_URL`, never `STAGING_DATABASE_URL`, never production/legacy).
 * - Blocks `globalThis.fetch` so zero real external HTTP calls can ever occur.
 * - Never writes permanent rows to `dl_telegram_audit_events` or `privacy_audit_events`
 *   (manual erasure verification executes strictly inside `BEGIN ... ROLLBACK`).
 * - Verifies preflight and postcleanup baseline integrity via `verifyP0dDatabaseBaseline`
 *   plus explicit empty checks on `cal_id_booking_intents` and `cal_id_bookings`.
 */

const APPLY_SCHEMA_FLAG = '--apply-schema';
const APPLY_SCHEMA_ENV = 'ALLOW_P2_C1_SCHEMA_INIT';

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = `9${String(100 + (crypto.randomBytes(2).readUInt16BE(0) % 850)).padStart(3, '0')}`;
let phoneSeq = 0;
let idSeq = 0;

function nextSynthPhone(): { phone: string; e164: string; phoneKey: string } {
  phoneSeq += 1;
  const v = validateAndNormalizeIndianMobile(
    `${RUN_NUM_PREFIX}${String(phoneSeq).padStart(6, '0')}`
  );
  if (!v.valid) throw new Error('Failed to generate valid synthetic Indian mobile number.');
  return { phone: v.canonicalDigits, e164: v.e164, phoneKey: v.phoneKey };
}

function nextId(tag: string): string {
  idSeq += 1;
  return `p2c1_${RUN_ID}_${tag}_${idSeq}`;
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P2-C1 safety guard: outbound fetch(${u}) is strictly prohibited.`);
}) as typeof fetch;

const SYNTH_SESSION_SECRET = `synth_p2c1_sess_${RUN_ID}_do_not_use_in_prod_0123456789`;
const SYNTH_WEBHOOK_SECRET = `synth_p2c1_cal_wh_${RUN_ID}_0123456789`;

const TEST_ENV: Record<string, string | undefined> = {
  NODE_ENV: 'test',
  SESSION_SECRET: SYNTH_SESSION_SECRET,
  CAL_ID_WEBHOOK_SECRET: SYNTH_WEBHOOK_SECRET,
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
  APP_URL: 'https://example.invalid',
};

// Mirrors `server/db.ts` and `schema.sql` additive Option C1 DDL verbatim.
const OPTION_C1_ADDITIVE_DDL_SQL = `
CREATE TABLE IF NOT EXISTS cal_id_booking_intents (
  id SERIAL PRIMARY KEY,
  ref_hash TEXT NOT NULL UNIQUE CHECK (ref_hash ~ '^[0-9a-f]{64}$'),
  ref_hint TEXT NOT NULL,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  phone_key TEXT NOT NULL,
  assigned_downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
  sponsor_id TEXT DEFAULT NULL,
  cal_event_link TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'consumed', 'revoked', 'expired')),
  consumed_booking_uid TEXT DEFAULT NULL,
  consumed_booking_id BIGINT DEFAULT NULL,
  consumed_at TIMESTAMPTZ DEFAULT NULL,
  revoked_at TIMESTAMPTZ DEFAULT NULL,
  revoke_reason TEXT DEFAULT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cal_id_bookings (
  id SERIAL PRIMARY KEY,
  booking_uid TEXT NOT NULL UNIQUE,
  cal_booking_id BIGINT DEFAULT NULL,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  intent_id INTEGER REFERENCES cal_id_booking_intents(id) ON DELETE SET NULL,
  ref_hash TEXT DEFAULT NULL CHECK (ref_hash IS NULL OR ref_hash ~ '^[0-9a-f]{64}$'),
  phone_key TEXT NOT NULL,
  assigned_downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
  sponsor_id TEXT DEFAULT NULL,
  cal_event_link TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'cancelled')),
  root_booking_uid TEXT NOT NULL,
  supersedes_booking_uid TEXT DEFAULT NULL,
  superseded_by_booking_uid TEXT DEFAULT NULL,
  appointment_start_at TIMESTAMPTZ DEFAULT NULL,
  appointment_end_at TIMESTAMPTZ DEFAULT NULL,
  cancelled_at TIMESTAMPTZ DEFAULT NULL,
  superseded_at TIMESTAMPTZ DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cal_id_intents_lead_status ON cal_id_booking_intents(lead_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_cal_id_intents_phone_key ON cal_id_booking_intents(phone_key);
CREATE INDEX IF NOT EXISTS idx_cal_id_intents_active_expires ON cal_id_booking_intents(expires_at) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_id_intents_consumed_uid ON cal_id_booking_intents(consumed_booking_uid) WHERE consumed_booking_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_lead_status ON cal_id_bookings(lead_id, status);
CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_root_uid ON cal_id_bookings(root_booking_uid);
CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_supersedes ON cal_id_bookings(supersedes_booking_uid) WHERE supersedes_booking_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_phone_key ON cal_id_bookings(phone_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_id_bookings_active_lead ON cal_id_bookings(lead_id) WHERE status = 'active';
`;

function invokeHandler(
  handler: (req: Request, res: Response) => Promise<void>,
  input: {
    headers?: Record<string, string>;
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    rawBody?: Buffer;
  }
): Promise<{ statusCode: number; body: Record<string, unknown>; headers: Record<string, string> }> {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const setHeaders: Record<string, string> = {};
  const req = {
    headers: input.headers ?? {},
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body ?? {},
    rawBody: input.rawBody,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
  const res = {
    setHeader(k: string, v: string) {
      setHeaders[k.toLowerCase()] = String(v);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = (payload || {}) as Record<string, unknown>;
      return this;
    },
  } as unknown as Response;
  return handler(req, res).then(() => ({ statusCode, body: jsonBody, headers: setHeaders }));
}

function makeSignedCalIdRequest(payloadObj: Record<string, unknown>, secret = SYNTH_WEBHOOK_SECRET) {
  const rawStr = JSON.stringify(payloadObj);
  const rawBody = Buffer.from(rawStr, 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return {
    headers: { 'x-cal-signature-256': sig },
    body: payloadObj,
    rawBody,
  };
}

async function checkTableExists(runner: QueryRunner, tableName: string): Promise<boolean> {
  const res = await runner.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name = $1
     ) AS exists`,
    [tableName]
  );
  return Boolean(res.rows[0]?.exists);
}

async function main() {
  const argv = process.argv.slice(2);
  assertP0dIntegrationWriteAuthorized(argv, process.env);

  const shouldApplySchema = argv.includes(APPLY_SCHEMA_FLAG);
  if (shouldApplySchema && process.env[APPLY_SCHEMA_ENV] !== 'true') {
    throw new Error(
      `Refusing to apply additive Option C1 DDL without explicit authorization: set ${APPLY_SCHEMA_ENV}=true alongside ${APPLY_SCHEMA_FLAG}. Failing closed.`
    );
  }

  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { pool, identity } = createP0dAuthorizedPool(rawUrl, { max: 6 });

  const createdLeadIds: number[] = [];
  const createdSessionIds: string[] = [];
  const createdDownlineIds: number[] = [];
  const createdPhoneKeys = new Set<string>();
  const createdWebhookEventIds: number[] = [];
  const createdPrivacyReqIds: number[] = [];
  const dbConnectStartMs = Date.now();
  let effectiveTestEnv: Record<string, string | undefined> = { ...TEST_ENV };

  const q = pool.query.bind(pool) as unknown as typeof import('../server/db.ts').query;
  const withTx = async <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '3000ms'");
      await client.query("SET LOCAL statement_timeout = '10000ms'");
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

  async function seedDownline(code: string): Promise<number> {
    const slot = 700 + Math.floor(Math.random() * 10_000) + createdDownlineIds.length;
    const p = nextSynthPhone();
    const res = await pool.query<{ id: number }>(
      `INSERT INTO downlines (
         slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, updated_at
       ) VALUES ($1, $2, $3, 'Synth Leader C1', $4, 'Mumbai', TRUE, NOW()::text)
       RETURNING id`,
      [slot, code, `990071${String(slot).padStart(6, '0').slice(-6)}`, p.phone]
    );
    createdDownlineIds.push(res.rows[0].id);
    return res.rows[0].id;
  }

  async function seedDownlineWithTelegram(code: string, tgUserId: number): Promise<number> {
    const id = await seedDownline(code);
    await pool.query(
      `INSERT INTO dl_telegram_accounts (
         downline_id, telegram_user_id, telegram_chat_id, telegram_username,
         status, notifications_enabled, opted_out
       ) VALUES ($1, $2::bigint, $2::bigint, $3, 'active', TRUE, FALSE)`,
      [id, tgUserId, `synth_${RUN_ID}_${id}`]
    );
    return id;
  }

  let c1TablesPresent = false;
  const results: Array<{ suite: string; passed: boolean; details: Record<string, unknown> }> = [];
  const startMs = Date.now();
  const baseNowMs = Date.now();
  const futureStartIso = new Date(baseNowMs + 2 * 86_400_000).toISOString();
  const futureEndIso = new Date(baseNowMs + 2 * 86_400_000 + 45 * 60_000).toISOString();
  const reschedStartIso = new Date(baseNowMs + 3 * 86_400_000).toISOString();
  const reschedEndIso = new Date(baseNowMs + 3 * 86_400_000 + 45 * 60_000).toISOString();

  try {
    // 0. Preflight immutable audit baseline verification (22 existing non-audit tables + dl_telegram_audit_events).
    const preReport = await verifyP0dDatabaseBaseline(pool, { phase: 'preflight', identity });
    assertP0dBaselinePassed(preReport);

    let hasIntents = await checkTableExists(pool, 'cal_id_booking_intents');
    let hasBookings = await checkTableExists(pool, 'cal_id_bookings');

    if (!hasIntents || !hasBookings) {
      if (!shouldApplySchema) {
        throw new Error(
          `Option C1 tables missing on isolated endpoint (cal_id_booking_intents=${hasIntents}, cal_id_bookings=${hasBookings}). Pass ${APPLY_SCHEMA_FLAG} with ${APPLY_SCHEMA_ENV}=true after owner approval.`
        );
      }
      await withTx(async (client) => {
        await client.query(OPTION_C1_ADDITIVE_DDL_SQL);
      });
      hasIntents = await checkTableExists(pool, 'cal_id_booking_intents');
      hasBookings = await checkTableExists(pool, 'cal_id_bookings');
    }

    assert.equal(hasIntents, true, 'cal_id_booking_intents must exist');
    assert.equal(hasBookings, true, 'cal_id_bookings must exist');
    c1TablesPresent = true;

    const preIntentCnt = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents'
    );
    const preBookingCnt = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM cal_id_bookings'
    );
    assert.equal(preIntentCnt.rows[0].cnt, 0, 'cal_id_booking_intents must start empty');
    assert.equal(preBookingCnt.rows[0].cnt, 0, 'cal_id_bookings must start empty');

    const sponsorACode = `DL_C1_${RUN_ID}_A`;
    const proprietorCode = `DL_C1_${RUN_ID}_P`;
    const baseTgId = 8_000_000_000 + (crypto.randomBytes(2).readUInt16BE(0) * 100);
    const sponsorAId = await seedDownlineWithTelegram(sponsorACode, baseTgId + 1);
    const proprietorId = await seedDownlineWithTelegram(proprietorCode, baseTgId + 2);

    effectiveTestEnv = {
      ...TEST_ENV,
      TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: '123456789:SYNTH_TEST_TOKEN_DO_NOT_USE_0123456789abcd',
      TELEGRAM_WEBHOOK_SECRET: 'synth_wh_secret_0123456789abcdef',
      TELEGRAM_BOT_USERNAME: 'synth_test_bot',
      PROPRIETOR_DOWNLINE_ID: String(proprietorId),
    };

    const leadHandler = createLeadCaptureHandler({
      withTransaction: withTx,
      findWhatsAppReferralByPhone: async () => null,
      findMatchingSponsorDownline: async (sponsorId) => {
        if (!sponsorId) return null;
        const upper = sponsorId.toUpperCase();
        const matchId =
          upper === sponsorACode.toUpperCase()
            ? sponsorAId
            : upper === proprietorCode.toUpperCase()
              ? proprietorId
              : null;
        if (!matchId) return null;
        const r = await pool.query('SELECT * FROM downlines WHERE id = $1', [matchId]);
        return (r.rows[0] as unknown as import('../server/db.ts').DownlineRecord) ?? null;
      },
      disablePostCommitDispatch: true,
      getEnv: () => effectiveTestEnv,
    });

    const intentHandler = createCalIdBookingIntentHandler({
      withTransactionFn: withTx,
      getEnv: () => effectiveTestEnv,
      ipRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 100, maxGlobal: 200 }),
      leadRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 100, maxGlobal: 200 }),
    });

    const makeWebhookHandler = (opts: { nowMs?: number; env?: Record<string, string | undefined> } = {}) =>
      createCalIdWebhookHandler({
        getWebhookSecret: () => SYNTH_WEBHOOK_SECRET,
        isProduction: () => false,
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        getNowMs: () => opts.nowMs ?? Date.now(),
        getEnv: () => opts.env ?? effectiveTestEnv,
      });

    const resolveHandler = createBookingReconciliationResolveHandler({
      queryFn: q,
      withTransactionFn: withTx,
      disablePostCommitDispatch: true,
      getEnv: () => effectiveTestEnv,
    });

    // =========================================================================
    // Suite 1: Schema verification, idempotency, index/FK metadata & CHECKs
    // =========================================================================
    {
      // Verify additive Option C1 DDL is strictly idempotent when re-executed.
      await withTx(async (client) => {
        await client.query(OPTION_C1_ADDITIVE_DDL_SQL);
      });
      await verifyCalIdCorrelationSchema(pool);

      // Verify exact PG index validity, readiness, uniqueness, and predicates.
      const idxDetails = await pool.query<{
        indexname: string;
        indisunique: boolean;
        indisvalid: boolean;
        indisready: boolean;
        indexdef: string;
      }>(
        `SELECT c.relname AS indexname, i.indisunique, i.indisvalid, i.indisready,
                pg_get_indexdef(i.indexrelid) AS indexdef
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema()
           AND t.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [['cal_id_booking_intents', 'cal_id_bookings']]
      );
      const idxByName = new Map(idxDetails.rows.map((r) => [r.indexname, r]));
      const consumedUidIdx = idxByName.get('uq_cal_id_intents_consumed_uid');
      const activeLeadIdx = idxByName.get('uq_cal_id_bookings_active_lead');
      assert.ok(consumedUidIdx && consumedUidIdx.indisunique && consumedUidIdx.indisvalid && consumedUidIdx.indisready);
      assert.match(consumedUidIdx.indexdef, /WHERE \(consumed_booking_uid IS NOT NULL\)/i);
      assert.ok(activeLeadIdx && activeLeadIdx.indisunique && activeLeadIdx.indisvalid && activeLeadIdx.indisready);
      assert.match(activeLeadIdx.indexdef, /WHERE \(status = 'active'::text\)/i);

      // Verify FK delete actions (CASCADE for lead_id, SET NULL for downline/intent).
      const fkRes = await pool.query<{
        table_name: string;
        column_name: string;
        ref_table: string;
        delete_action: string;
      }>(
        `SELECT rel.relname AS table_name,
                att.attname AS column_name,
                ref_rel.relname AS ref_table,
                con.confdeltype::text AS delete_action
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_class ref_rel ON ref_rel.oid = con.confrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
         JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
         WHERE nsp.nspname = current_schema()
           AND con.contype = 'f'
           AND rel.relname = ANY($1::text[])`,
        [['cal_id_booking_intents', 'cal_id_bookings']]
      );
      const fkMap = new Map(fkRes.rows.map((r) => [`${r.table_name}.${r.column_name}`, `${r.ref_table}:${r.delete_action}`]));
      assert.equal(fkMap.get('cal_id_booking_intents.lead_id'), 'leads:c');
      assert.equal(fkMap.get('cal_id_booking_intents.assigned_downline_id'), 'downlines:n');
      assert.equal(fkMap.get('cal_id_bookings.lead_id'), 'leads:c');
      assert.equal(fkMap.get('cal_id_bookings.intent_id'), 'cal_id_booking_intents:n');
      assert.equal(fkMap.get('cal_id_bookings.assigned_downline_id'), 'downlines:n');

      const p = nextSynthPhone();
      const sess = nextId('sess_chk');
      createdSessionIds.push(sess);
      createdPhoneKeys.add(p.phoneKey);
      const leadRes = await invokeHandler(leadHandler, {
        body: {
          session_id: sess,
          full_name: 'Synth Schema Check',
          age: 29,
          gender: 'Female',
          city: 'Mumbai',
          phone: p.phone,
          sponsor_id: sponsorACode,
          whatsapp_opt_in: true,
        },
      });
      assert.equal(leadRes.statusCode, 201, 'seed lead for schema CHECK test');
      const leadId = Number(leadRes.body.lead_id);
      createdLeadIds.push(leadId);

      // DB must reject malformed ref_hash (non-64-hex)
      await assert.rejects(
        () =>
          pool.query(
            `INSERT INTO cal_id_booking_intents (
               ref_hash, ref_hint, lead_id, session_id, phone_key, cal_event_link, expires_at
             ) VALUES ('not_a_hash', 'invalid', $1, $2, $3, 'rajivmehta/bopp-meeting', NOW() + interval '1 hour')`,
            [leadId, sess, p.phoneKey]
          ),
        /check/i
      );

      // DB must reject invalid status enum
      const validHash = crypto.randomBytes(32).toString('hex');
      await assert.rejects(
        () =>
          pool.query(
            `INSERT INTO cal_id_booking_intents (
               ref_hash, ref_hint, lead_id, session_id, phone_key, cal_event_link, status, expires_at
             ) VALUES ($1, 'cwf1_...0000', $2, $3, $4, 'rajivmehta/bopp-meeting', 'bogus', NOW() + interval '1 hour')`,
            [validHash, leadId, sess, p.phoneKey]
          ),
        /check/i
      );

      results.push({ suite: 'S1_schema_and_checks', passed: true, details: { leadId } });
    }

    // =========================================================================
    // Suite 2: Intent issuance, Bearer-only auth, single-active cap, no raw ref stored
    // =========================================================================
    let mainLeadId = 0;
    let mainSessionId = '';
    let mainPhone = { phone: '', e164: '', phoneKey: '' };
    let activeBookingRef = '';
    let revokedBookingRef = '';
    {
      mainPhone = nextSynthPhone();
      mainSessionId = nextId('sess_main');
      createdSessionIds.push(mainSessionId);
      createdPhoneKeys.add(mainPhone.phoneKey);

      const leadRes = await invokeHandler(leadHandler, {
        body: {
          session_id: mainSessionId,
          full_name: 'Synth Main C1',
          age: 31,
          gender: 'Male',
          city: 'Mumbai',
          phone: mainPhone.phone,
          email: `${nextId('main')}@example.com`,
          sponsor_id: sponsorACode,
          whatsapp_opt_in: true,
        },
      });
      assert.equal(leadRes.statusCode, 201);
      mainLeadId = Number(leadRes.body.lead_id);
      createdLeadIds.push(mainLeadId);
      const token = String(leadRes.body.booking_auth_token || '');
      assert.ok(token.startsWith('cwl1.'), 'capability token must be issued');

      // Body-only token must be rejected (Bearer header required)
      const bodyOnlyRes = await invokeHandler(intentHandler, {
        body: { session_id: mainSessionId, lead_id: mainLeadId, booking_auth_token: token },
      });
      assert.equal(bodyOnlyRes.statusCode, 401);

      // Lead ID mismatch must return 403
      const mismatchRes = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${token}` },
        body: { session_id: mainSessionId, lead_id: mainLeadId + 999999 },
      });
      assert.equal(mismatchRes.statusCode, 403);

      // Issue 1st intent
      const r1 = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${token}` },
        body: { session_id: mainSessionId, lead_id: mainLeadId },
      });
      assert.equal(r1.statusCode, 201);
      revokedBookingRef = String(r1.body.booking_ref);
      assert.match(revokedBookingRef, /^cwf1_[0-9a-f]{32}$/);

      // Issue 2nd intent -> revokes 1st
      const r2 = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${token}` },
        body: { session_id: mainSessionId, lead_id: mainLeadId },
      });
      assert.equal(r2.statusCode, 201);
      activeBookingRef = String(r2.body.booking_ref);
      assert.notEqual(activeBookingRef, revokedBookingRef);

      const intentRows = await pool.query<{ status: string; revoke_reason: string | null; ref_hash: string; ref_hint: string }>(
        'SELECT status, revoke_reason, ref_hash, ref_hint FROM cal_id_booking_intents WHERE lead_id = $1 ORDER BY id ASC',
        [mainLeadId]
      );
      assert.equal(intentRows.rows.length, 2);
      assert.equal(intentRows.rows[0].status, 'revoked');
      assert.equal(intentRows.rows[0].revoke_reason, 'superseded_by_new_intent');
      assert.equal(intentRows.rows[1].status, 'active');

      // Verify raw bearer reference is NEVER persisted anywhere in cal_id_booking_intents
      const rawLeaks = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents
         WHERE ref_hash = $1 OR ref_hint = $1 OR ref_hash = $2 OR ref_hint = $2`,
        [activeBookingRef, revokedBookingRef]
      );
      assert.equal(rawLeaks.rows[0].cnt, 0);

      // Concurrent intent issuance (2 simultaneous calls for the same lead -> no deadlock, exactly 1 active)
      const [concI1, concI2] = await Promise.all([
        invokeHandler(intentHandler, {
          headers: { authorization: `Bearer ${token}` },
          body: { session_id: mainSessionId, lead_id: mainLeadId },
        }),
        invokeHandler(intentHandler, {
          headers: { authorization: `Bearer ${token}` },
          body: { session_id: mainSessionId, lead_id: mainLeadId },
        }),
      ]);
      assert.equal(concI1.statusCode, 201);
      assert.equal(concI2.statusCode, 201);
      const afterConcIntents = await pool.query<{ id: number; status: string; ref_hash: string }>(
        'SELECT id, status, ref_hash FROM cal_id_booking_intents WHERE lead_id = $1 ORDER BY id ASC',
        [mainLeadId]
      );
      const activeAfterConc = afterConcIntents.rows.filter((r) => r.status === 'active');
      assert.equal(activeAfterConc.length, 1, 'exactly 1 active intent must remain after concurrent issuance');
      const winningHash = activeAfterConc[0].ref_hash;
      const ref1 = String(concI1.body.booking_ref);
      const ref2 = String(concI2.body.booking_ref);
      activeBookingRef =
        crypto.createHash('sha256').update(ref1).digest('hex') === winningHash ? ref1 : ref2;

      results.push({ suite: 'S2_intent_issuance_and_cap', passed: true, details: { mainLeadId, totalIntentsIssued: afterConcIntents.rows.length } });
    }

    // =========================================================================
    // Suite 3: BOOKING_CREATED validations, delayed createdAt, & real PG race
    // =========================================================================
    const uidA = nextId('uid_A');
    const uidRaceB = nextId('uid_race_B');
    {
      const wh = makeWebhookHandler({ nowMs: baseNowMs });

      const preRejectJobs = await pool.query<{ id: number; workflow: string; channel: string }>(
        'SELECT id, workflow, channel FROM whatsapp_outbound_jobs WHERE lead_id = $1 ORDER BY id ASC',
        [mainLeadId]
      );
      const BOOKING_WORKFLOWS = new Set([
        'crestline_booking_confirmation_lead',
        'crestline_booking_confirmation_dl',
        'crestline_reminder_booking',
        'crestline_reminder_event_day',
        'crestline_reminder_final_lead',
        'crestline_reminder_final_dl',
      ]);
      const preRejectBookingJobs = preRejectJobs.rows.filter((j) =>
        BOOKING_WORKFLOWS.has(j.workflow)
      );
      assert.equal(preRejectBookingJobs.length, 0, 'no booking notification jobs may exist before booking');

      // 3a. Missing ref -> manual_review / MISSING_BOOKING_REF
      const missingRefEv = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(baseNowMs).toISOString(),
          payload: {
            uid: nextId('uid_noref'),
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: { attendeePhoneNumber: { value: mainPhone.e164 } },
          },
        })
      );
      assert.equal(missingRefEv.body.reason, 'MISSING_BOOKING_REF');
      const missingEventId = Number(missingRefEv.body.eventId);
      if (missingEventId) createdWebhookEventIds.push(missingEventId);

      // 3b. Admin requeue_recovery must reject permanent MISSING_BOOKING_REF with 409
      if (missingEventId) {
        const rqRes = await invokeHandler(resolveHandler, {
          params: { id: String(missingEventId) },
          body: { action: 'requeue_recovery', expectedState: 'manual_review' },
        });
        assert.equal(rqRes.statusCode, 409);
        assert.equal(rqRes.body.code, 'PERMANENT_VALIDATION_FAILURE');
      }

      // 3c. Optional eventTypeId mismatch -> EVENT_TYPE_MISMATCH
      const whStrictEvt = makeWebhookHandler({
        nowMs: baseNowMs,
        env: { ...effectiveTestEnv, CAL_ID_EXPECTED_EVENT_TYPE_ID: '777777' },
      });
      const wrongEvt = await invokeHandler(
        whStrictEvt,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(baseNowMs).toISOString(),
          payload: {
            uid: nextId('uid_badevt'),
            eventTypeId: 888888,
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(wrongEvt.body.reason, 'EVENT_TYPE_MISMATCH');

      // 3d. Wrong attendee phone -> PHONE_INTENT_MISMATCH
      const wrongPhone = nextSynthPhone();
      const wrongPhoneRes = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(baseNowMs).toISOString(),
          payload: {
            uid: nextId('uid_badphone'),
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: {
              attendeePhoneNumber: { value: wrongPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(wrongPhoneRes.body.reason, 'PHONE_INTENT_MISMATCH');

      // Zero new outbound notification jobs from rejected webhooks above
      // (legitimate lead-capture downline_lead_alert / nudge jobs from Suite 2 may pre-exist).
      const postRejectJobs = await pool.query<{ id: number; workflow: string; channel: string }>(
        'SELECT id, workflow, channel FROM whatsapp_outbound_jobs WHERE lead_id = $1 ORDER BY id ASC',
        [mainLeadId]
      );
      const newJobsFromRejected = postRejectJobs.rows.filter(
        (j) => !preRejectJobs.rows.some((p) => p.id === j.id)
      );
      assert.equal(
        newJobsFromRejected.length,
        0,
        `rejected webhooks must create zero new notification jobs; got=${JSON.stringify(newJobsFromRejected)}`
      );

      // 3d2. Advisory lock contention / bounded lock_timeout (55P03) verification
      const lockClientA = await pool.connect();
      const lockClientB = await pool.connect();
      let observedLockTimeoutSqlState: string | null = null;
      try {
        await lockClientA.query('BEGIN');
        await acquirePhoneLifecycleLock(lockClientA, mainPhone.phoneKey);
        await lockClientB.query('BEGIN');
        await lockClientB.query("SET LOCAL lock_timeout = '400ms'");
        try {
          await acquirePhoneLifecycleLock(lockClientB, mainPhone.phoneKey);
        } catch (err) {
          observedLockTimeoutSqlState = (err as { code?: string }).code ?? null;
        }
        assert.equal(observedLockTimeoutSqlState, '55P03', 'contended advisory lock must fail cleanly with 55P03');
      } finally {
        await lockClientB.query('ROLLBACK').catch(() => {});
        await lockClientA.query('ROLLBACK').catch(() => {});
        lockClientB.release();
        lockClientA.release();
      }

      // 3e. Real PostgreSQL concurrency race: 2 simultaneous BOOKING_CREATED events for the same ref
      const req1 = makeSignedCalIdRequest({
        triggerEvent: 'BOOKING_CREATED',
        createdAt: new Date(baseNowMs).toISOString(),
        payload: {
          uid: uidA,
          bookingId: 10001,
          startTime: futureStartIso,
          endTime: futureEndIso,
          responses: {
            attendeePhoneNumber: { value: mainPhone.e164 },
            cwf_booking_ref: { value: activeBookingRef },
          },
          userFieldsResponses: { cwf_booking_ref: { value: activeBookingRef } },
        },
      });
      const req2 = makeSignedCalIdRequest({
        triggerEvent: 'BOOKING_CREATED',
        createdAt: new Date(baseNowMs).toISOString(),
        payload: {
          uid: uidRaceB,
          bookingId: 10002,
          startTime: futureStartIso,
          endTime: futureEndIso,
          responses: {
            attendeePhoneNumber: { value: mainPhone.e164 },
            cwf_booking_ref: { value: activeBookingRef },
          },
          userFieldsResponses: { cwf_booking_ref: { value: activeBookingRef } },
        },
      });

      const [res1, res2] = await Promise.all([invokeHandler(wh, req1), invokeHandler(wh, req2)]);
      const outcomes = [res1, res2].map((r) => String(r.body.reason || (r.body.ok ? 'OK' : 'ERR')));
      const bookingRows = await pool.query<{ booking_uid: string; status: string; root_booking_uid: string; assigned_downline_id: number | null }>(
        'SELECT booking_uid, status, root_booking_uid, assigned_downline_id FROM cal_id_bookings WHERE lead_id = $1',
        [mainLeadId]
      );
      assert.equal(bookingRows.rows.length, 1, `exactly one concurrent create must win; outcomes=${JSON.stringify(outcomes)}`);
      const winnerUid = bookingRows.rows[0].booking_uid;
      assert.equal(bookingRows.rows[0].status, 'active');
      assert.equal(bookingRows.rows[0].root_booking_uid, winnerUid);
      assert.equal(bookingRows.rows[0].assigned_downline_id, sponsorAId);

      // Verify atomic notification jobs created inside booking tx:
      // 1 Lead WA + 1 Sponsor TG + 1 Proprietor TG (distinct since sponsorAId !== proprietorId).
      const mainJobs = await pool.query<{
        channel: string;
        recipient_role: string;
        workflow: string;
        downline_id: number | null;
        phone_key: string;
        job_key: string;
      }>(
        `SELECT channel, recipient_role, workflow, downline_id, phone_key, job_key
         FROM whatsapp_outbound_jobs
         WHERE lead_id = $1
           AND workflow IN ('crestline_booking_confirmation_lead', 'crestline_booking_confirmation_dl')
         ORDER BY channel, downline_id`,
        [mainLeadId]
      );
      const leadWaJobs = mainJobs.rows.filter((j) => j.channel === 'whatsapp' && j.recipient_role === 'lead');
      const tgDlJobs = mainJobs.rows.filter((j) => j.channel === 'telegram');
      assert.equal(leadWaJobs.length, 1, 'expected exactly 1 Lead WhatsApp confirmation job');
      assert.equal(leadWaJobs[0].phone_key, mainPhone.phoneKey);
      assert.equal(tgDlJobs.length, 2, 'expected 2 distinct Telegram jobs (sponsor + proprietor)');
      assert.deepEqual(
        tgDlJobs.map((j) => j.downline_id).sort((a, b) => (a ?? 0) - (b ?? 0)),
        [sponsorAId, proprietorId].sort((a, b) => a - b)
      );

      // Sponsor === Proprietor deduplication check (must create ONLY 1 Telegram job, never 2).
      const propLeadPhone = nextSynthPhone();
      const propLeadSess = nextId('sess_prop');
      createdSessionIds.push(propLeadSess);
      createdPhoneKeys.add(propLeadPhone.phoneKey);
      const pLeadRes = await invokeHandler(leadHandler, {
        body: {
          session_id: propLeadSess,
          full_name: 'Synth Prop Dedup',
          age: 33,
          gender: 'Male',
          city: 'Mumbai',
          phone: propLeadPhone.phone,
          sponsor_id: proprietorCode,
          whatsapp_opt_in: true,
        },
      });
      const propLeadId = Number(pLeadRes.body.lead_id);
      createdLeadIds.push(propLeadId);
      const pTok = String(pLeadRes.body.booking_auth_token);
      const pIntentRes = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${pTok}` },
        body: { session_id: propLeadSess, lead_id: propLeadId },
      });
      const pRef = String(pIntentRes.body.booking_ref);
      const pCreateRes = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(baseNowMs).toISOString(),
          payload: {
            uid: nextId('uid_prop_dedup'),
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: {
              attendeePhoneNumber: { value: propLeadPhone.e164 },
              cwf_booking_ref: { value: pRef },
            },
          },
        })
      );
      assert.equal(pCreateRes.body.ok, true);
      const propTgJobs = await pool.query<{ downline_id: number | null; channel: string }>(
        `SELECT downline_id, channel FROM whatsapp_outbound_jobs
         WHERE lead_id = $1 AND workflow = 'crestline_booking_confirmation_dl'`,
        [propLeadId]
      );
      assert.equal(propTgJobs.rows.length, 1, 'sponsor===proprietor must deduplicate to 1 Telegram job');
      assert.equal(propTgJobs.rows[0].downline_id, proprietorId);

      // Transactional rollback test: notification job created inside failed tx must vanish completely.
      const rbClient = await pool.connect();
      try {
        await rbClient.query('BEGIN');
        await prepareAndPersistPostBookingJobs(
          {
            bookingType: 'cal_id',
            bookingKeySuffix: `cal:rb_test:${RUN_ID}`,
            lead: {
              id: propLeadId,
              name: 'Synth Prop Dedup',
              phone: propLeadPhone.phone,
              email: null,
              whatsapp_opt_in: true,
              whatsapp_opt_out: false,
              whatsapp_suppressed: false,
            },
            downlineId: proprietorId,
            eventName: 'Business Opportunity Briefing',
            eventStartUtc: futureStartIso,
            leadJoinUrl: 'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5',
            bookingRef: `rb_${RUN_ID}`,
          },
          rbClient,
          { getEnv: () => effectiveTestEnv }
        );
        throw new Error('intentional_rollback_check');
      } catch (err) {
        assert.equal((err as Error).message, 'intentional_rollback_check');
        await rbClient.query('ROLLBACK');
      } finally {
        rbClient.release();
      }
      const rbJobs = await pool.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM whatsapp_outbound_jobs WHERE job_key LIKE $1',
        [`%cal:rb_test:${RUN_ID}%`]
      );
      assert.equal(rbJobs.rows[0].cnt, 0, 'rolled-back tx must persist zero notification jobs');

      // Delayed-delivery proof test (valid provider createdAt strictly before expiry)
      const delayedPhone = nextSynthPhone();
      const delayedSess = nextId('sess_delayed');
      createdSessionIds.push(delayedSess);
      createdPhoneKeys.add(delayedPhone.phoneKey);
      const dLeadRes = await invokeHandler(leadHandler, {
        body: {
          session_id: delayedSess,
          full_name: 'Synth Delayed C1',
          age: 27,
          gender: 'Female',
          city: 'Mumbai',
          phone: delayedPhone.phone,
          whatsapp_opt_in: true,
        },
      });
      const dLeadId = Number(dLeadRes.body.lead_id);
      createdLeadIds.push(dLeadId);
      const dTok = String(dLeadRes.body.booking_auth_token);
      const dIntent = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${dTok}` },
        body: { session_id: delayedSess, lead_id: dLeadId },
      });
      const dRef = String(dIntent.body.booking_ref);
      const dCreatedMs = Date.parse(String(dIntent.body.expires_at)) - 5 * 60_000;
      const dReceivedMs = Date.parse(String(dIntent.body.expires_at)) + 15 * 60_000;
      const whDelayed = makeWebhookHandler({ nowMs: dReceivedMs });
      const delayedRes = await invokeHandler(
        whDelayed,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(dCreatedMs).toISOString(),
          payload: {
            uid: nextId('uid_delayed'),
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: {
              attendeePhoneNumber: { value: delayedPhone.e164 },
              cwf_booking_ref: { value: dRef },
            },
          },
        })
      );
      assert.equal(delayedRes.body.ok, true);
      assert.notEqual(delayedRes.body.reason, 'EXPIRED_BOOKING_REF');

      results.push({
        suite: 'S3_create_validations_race_and_delay',
        passed: true,
        details: {
          winnerUid,
          outcomes,
          observedLockTimeoutSqlState,
          leadWaJobs: leadWaJobs.length,
          sponsorPlusPropTgJobs: tgDlJobs.length,
          propDedupTgJobs: propTgJobs.rows.length,
          rolledBackJobsPersisted: rbJobs.rows[0].cnt,
        },
      });
    }

    // =========================================================================
    // Suite 4: Reschedule A -> B, Multi-Hop B -> C guard, Pre-C1 guard, Cancel
    // =========================================================================
    {
      const activeRow = await pool.query<{ booking_uid: string }>(
        "SELECT booking_uid FROM cal_id_bookings WHERE lead_id = $1 AND status = 'active'",
        [mainLeadId]
      );
      const origUid = activeRow.rows[0].booking_uid;
      const hop1Uid = nextId('uid_hop1');
      const hop2Uid = nextId('uid_hop2');
      const wh = makeWebhookHandler({ nowMs: baseNowMs + 3 * 86_400_000 }); // intentionally past intent expiry

      // 4a. Valid 1-hop reschedule (does NOT fail on intent expiry!)
      const rHop1 = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_RESCHEDULED',
          createdAt: new Date(baseNowMs + 60_000).toISOString(),
          payload: {
            uid: hop1Uid,
            rescheduleUid: origUid,
            startTime: reschedStartIso,
            endTime: reschedEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rHop1.body.ok, true);

      const lineage = await pool.query<{ booking_uid: string; status: string; root_booking_uid: string; supersedes_booking_uid: string | null; superseded_by_booking_uid: string | null }>(
        'SELECT booking_uid, status, root_booking_uid, supersedes_booking_uid, superseded_by_booking_uid FROM cal_id_bookings WHERE lead_id = $1 ORDER BY id ASC',
        [mainLeadId]
      );
      assert.equal(lineage.rows.length, 2);
      assert.equal(lineage.rows[0].status, 'superseded');
      assert.equal(lineage.rows[0].superseded_by_booking_uid, hop1Uid);
      assert.equal(lineage.rows[1].booking_uid, hop1Uid);
      assert.equal(lineage.rows[1].status, 'active');
      assert.equal(lineage.rows[1].root_booking_uid, origUid);
      assert.equal(lineage.rows[1].supersedes_booking_uid, origUid);

      // 4b. Duplicate reschedule replay:
      // (i) Identical delivery deduplicates at webhook_events layer (ok=true, deduplicated=true).
      const rDupDelivery = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_RESCHEDULED',
          createdAt: new Date(baseNowMs + 65_000).toISOString(),
          payload: {
            uid: hop1Uid,
            rescheduleUid: origUid,
            startTime: reschedStartIso,
            endTime: reschedEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rDupDelivery.body.ok, true);
      assert.equal(rDupDelivery.body.deduplicated, true);

      // (ii) Distinct delivery ID for same superseded origUid -> hop1Uid hits DB-level DUPLICATE_RESCHEDULE guard.
      const rDupLineage = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_RESCHEDULED',
          createdAt: new Date(baseNowMs + 66_000).toISOString(),
          eventId: nextId('evt_dup_resched'),
          payload: {
            uid: hop1Uid,
            rescheduleUid: origUid,
            startTime: reschedStartIso,
            endTime: reschedEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rDupLineage.body.reason, 'DUPLICATE_RESCHEDULE');

      // 4c. Multi-hop B -> C -> manual_review (active row B untouched)
      const rHop2 = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_RESCHEDULED',
          createdAt: new Date(baseNowMs + 70_000).toISOString(),
          payload: {
            uid: hop2Uid,
            rescheduleUid: hop1Uid,
            startTime: reschedStartIso,
            endTime: reschedEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rHop2.body.reason, 'MULTI_HOP_RESCHEDULE_REVIEW');

      // 4d. Pre-C1 historical reschedule with injected ref -> REF_OWNERSHIP_MISMATCH
      const fakeRef = generateCalIdBookingRef();
      const rHist = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_RESCHEDULED',
          createdAt: new Date(baseNowMs + 75_000).toISOString(),
          payload: {
            uid: nextId('uid_hist_new'),
            rescheduleUid: nextId('uid_hist_old'),
            startTime: reschedStartIso,
            endTime: reschedEndIso,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: fakeRef.rawRef },
            },
          },
        })
      );
      assert.equal(rHist.body.reason, 'REF_OWNERSHIP_MISMATCH');

      // 4e. Cancel superseded UID -> ignored (CANCEL_SUPERSEDED_BOOKING_UID)
      const rCancelOld = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CANCELLED',
          createdAt: new Date(baseNowMs + 80_000).toISOString(),
          payload: {
            uid: origUid,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rCancelOld.body.reason, 'SUPERSEDED_BOOKING_UID');

      // 4f. Cancel active UID -> cancelled; repeat -> DUPLICATE_BOOKING_CANCELLED
      const rCancelActive = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CANCELLED',
          createdAt: new Date(baseNowMs + 85_000).toISOString(),
          payload: {
            uid: hop1Uid,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rCancelActive.body.ok, true);

      // (i) Identical delivery deduplicates at webhook_events layer (ok=true, deduplicated=true).
      const rCancelDupDelivery = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CANCELLED',
          createdAt: new Date(baseNowMs + 90_000).toISOString(),
          payload: {
            uid: hop1Uid,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rCancelDupDelivery.body.ok, true);
      assert.equal(rCancelDupDelivery.body.deduplicated, true);

      // (ii) Distinct delivery ID hits DB-level DUPLICATE_BOOKING_CANCELLED guard.
      const rCancelDupDb = await invokeHandler(
        wh,
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CANCELLED',
          createdAt: new Date(baseNowMs + 91_000).toISOString(),
          eventId: nextId('evt_dup_cancel'),
          payload: {
            uid: hop1Uid,
            responses: {
              attendeePhoneNumber: { value: mainPhone.e164 },
              cwf_booking_ref: { value: activeBookingRef },
            },
          },
        })
      );
      assert.equal(rCancelDupDb.body.reason, 'DUPLICATE_BOOKING_CANCELLED');

      // 4g. Concurrent reschedule vs cancel consistency on a fresh active booking
      const rcPhone = nextSynthPhone();
      const rcSess = nextId('sess_rc_race');
      createdSessionIds.push(rcSess);
      createdPhoneKeys.add(rcPhone.phoneKey);
      const rcLeadRes = await invokeHandler(leadHandler, {
        body: {
          session_id: rcSess,
          full_name: 'Synth ReschedCancel Race',
          age: 30,
          gender: 'Female',
          city: 'Mumbai',
          phone: rcPhone.phone,
          sponsor_id: sponsorACode,
          whatsapp_opt_in: true,
        },
      });
      const rcLeadId = Number(rcLeadRes.body.lead_id);
      createdLeadIds.push(rcLeadId);
      const rcTok = String(rcLeadRes.body.booking_auth_token);
      const rcIntent = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${rcTok}` },
        body: { session_id: rcSess, lead_id: rcLeadId },
      });
      const rcRef = String(rcIntent.body.booking_ref);
      const rcOrigUid = nextId('uid_rc_orig');
      const rcNewUid = nextId('uid_rc_new');
      const rcCreate = await invokeHandler(
        makeWebhookHandler({ nowMs: baseNowMs }),
        makeSignedCalIdRequest({
          triggerEvent: 'BOOKING_CREATED',
          createdAt: new Date(baseNowMs).toISOString(),
          payload: {
            uid: rcOrigUid,
            startTime: futureStartIso,
            endTime: futureEndIso,
            responses: {
              attendeePhoneNumber: { value: rcPhone.e164 },
              cwf_booking_ref: { value: rcRef },
            },
          },
        })
      );
      assert.equal(rcCreate.body.ok, true);

      const whRace = makeWebhookHandler({ nowMs: baseNowMs + 10_000 });
      const [rcResched, rcCancel] = await Promise.all([
        invokeHandler(
          whRace,
          makeSignedCalIdRequest({
            triggerEvent: 'BOOKING_RESCHEDULED',
            createdAt: new Date(baseNowMs + 95_000).toISOString(),
            payload: {
              uid: rcNewUid,
              rescheduleUid: rcOrigUid,
              startTime: reschedStartIso,
              endTime: reschedEndIso,
              responses: {
                attendeePhoneNumber: { value: rcPhone.e164 },
                cwf_booking_ref: { value: rcRef },
              },
            },
          })
        ),
        invokeHandler(
          whRace,
          makeSignedCalIdRequest({
            triggerEvent: 'BOOKING_CANCELLED',
            createdAt: new Date(baseNowMs + 95_000).toISOString(),
            payload: {
              uid: rcOrigUid,
              responses: {
                attendeePhoneNumber: { value: rcPhone.e164 },
                cwf_booking_ref: { value: rcRef },
              },
            },
          })
        ),
      ]);
      const rcRows = await pool.query<{ booking_uid: string; status: string }>(
        'SELECT booking_uid, status FROM cal_id_bookings WHERE lead_id = $1 ORDER BY id ASC',
        [rcLeadId]
      );
      const rcActiveRows = rcRows.rows.filter((r) => r.status === 'active');
      assert.ok(rcActiveRows.length <= 1, 'concurrent reschedule/cancel must never produce >1 active row');
      const rcOrigStatus = rcRows.rows.find((r) => r.booking_uid === rcOrigUid)?.status;
      assert.ok(
        (rcOrigStatus === 'superseded' && rcActiveRows.length === 1 && rcActiveRows[0].booking_uid === rcNewUid) ||
          (rcOrigStatus === 'cancelled' && rcActiveRows.length === 0),
        `unexpected concurrent reschedule/cancel state: ${JSON.stringify(rcRows.rows)}`
      );

      results.push({
        suite: 'S4_reschedule_multihop_and_cancel',
        passed: true,
        details: {
          origUid,
          hop1Uid,
          concurrentReschedCancel: {
            reschedOutcome: rcResched.body.reason || (rcResched.body.ok ? 'OK' : 'ERR'),
            cancelOutcome: rcCancel.body.reason || (rcCancel.body.ok ? 'OK' : 'ERR'),
            finalState: rcRows.rows,
          },
        },
      });
    }

    // =========================================================================
    // Suite 5: Privacy retention & ROLLBACK-only manual erasure verification
    // =========================================================================
    {
      // Create a sibling lead sharing mainPhone (must survive erasure of mainLeadId!)
      const sibSess = nextId('sess_sib');
      createdSessionIds.push(sibSess);
      const sibRes = await invokeHandler(leadHandler, {
        body: {
          session_id: sibSess,
          full_name: 'Synth Sibling C1',
          age: 34,
          gender: 'Male',
          city: 'Mumbai',
          phone: mainPhone.phone,
          whatsapp_opt_in: true,
        },
      });
      assert.equal(sibRes.statusCode, 201);
      const sibLeadId = Number(sibRes.body.lead_id);
      createdLeadIds.push(sibLeadId);
      const sibTok = String(sibRes.body.booking_auth_token);
      const sibIntentRes = await invokeHandler(intentHandler, {
        headers: { authorization: `Bearer ${sibTok}` },
        body: { session_id: sibSess, lead_id: sibLeadId },
      });
      assert.equal(sibIntentRes.statusCode, 201);

      // Verify retention evaluation against real PostgreSQL Date objects
      const realIntentRow = await pool.query<{ id: number; lead_id: number; status: 'active' | 'consumed' | 'revoked' | 'expired'; expires_at: Date; revoked_at: Date | null }>(
        'SELECT id, lead_id, status, expires_at, revoked_at FROM cal_id_booking_intents WHERE lead_id = $1 AND status = $2 LIMIT 1',
        [mainLeadId, 'revoked']
      );
      assert.equal(realIntentRow.rows.length, 1);
      assert.equal(
        evaluateCalIdIntentRetention(
          {
            id: realIntentRow.rows[0].id,
            leadId: realIntentRow.rows[0].lead_id,
            status: realIntentRow.rows[0].status,
            expiresAt: realIntentRow.rows[0].expires_at,
            revokedAt: realIntentRow.rows[0].revoked_at,
          },
          { assessedAtMs: Date.now() + 31 * MS_PER_UTC_DAY }
        ).classification,
        'eligible_for_admin_review'
      );

      const realBookingRow = await pool.query<{ id: number; lead_id: number; status: 'active' | 'superseded' | 'cancelled'; cancelled_at: Date | null }>(
        'SELECT id, lead_id, status, cancelled_at FROM cal_id_bookings WHERE lead_id = $1 AND status = $2 LIMIT 1',
        [mainLeadId, 'cancelled']
      );
      assert.equal(realBookingRow.rows.length, 1);
      const cancelledAtMs = realBookingRow.rows[0].cancelled_at!.getTime();
      assert.equal(
        evaluateCalIdBookingRetention(
          {
            id: realBookingRow.rows[0].id,
            leadId: realBookingRow.rows[0].lead_id,
            status: realBookingRow.rows[0].status,
            cancelledAt: realBookingRow.rows[0].cancelled_at,
          },
          { assessedAtMs: cancelledAtMs + 89 * MS_PER_UTC_DAY }
        ).classification,
        'not_yet_eligible'
      );
      assert.equal(
        evaluateCalIdBookingRetention(
          {
            id: realBookingRow.rows[0].id,
            leadId: realBookingRow.rows[0].lead_id,
            status: realBookingRow.rows[0].status,
            cancelledAt: realBookingRow.rows[0].cancelled_at,
          },
          { assessedAtMs: cancelledAtMs + 90 * MS_PER_UTC_DAY }
        ).classification,
        'eligible_for_admin_review'
      );

      // Run manual erasure STRICTLY inside BEGIN ... ROLLBACK so privacy_audit_events stays empty
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prRes = await client.query<{ id: number }>(
          `INSERT INTO privacy_requests (
             request_ref, subject_lead_id, request_type, status, requested_at, identity_verified, notes_sanitized
           ) VALUES ($1, $2, 'erasure', 'approved', NOW(), TRUE, 'Synth P2-C1 erasure check')
           RETURNING id`,
          [nextId('pr'), mainLeadId]
        );
        const prId = prRes.rows[0].id;
        const erasureRes = await executeControlledManualLeadErasure(client, {
          leadId: mainLeadId,
          privacyRequestId: prId,
          actorRef: 'p2c1_test_runner',
          basis: 'verified_erasure_request',
          assessedAtMs: Date.now(),
          identityVerified: true,
        });
        assert.equal(erasureRes.erased, true, `erasure failed: ${erasureRes.detail}`);
        assert.ok(erasureRes.counts.deletedCalIdBookings >= 2);
        assert.ok(erasureRes.counts.deletedCalIdIntents >= 2);
        assert.equal(erasureRes.sharedPhoneRecordsPreservedForSibling, true);

        const findings = await scanResidualPiiForLead(client as unknown as QueryRunner, {
          leadId: mainLeadId,
          name: 'Synth Main C1',
          email: `${nextId('none')}@example.com`,
          sessionId: mainSessionId,
          phoneKey: mainPhone.phoneKey,
          auditEventId: erasureRes.auditEventId ?? 0,
          privacyRequestId: prId,
          expectSharedPhoneRecordsRemoved: false,
          expectSessionScrubbed: true,
        });
        assert.equal(findings.length, 0, `unexpected residual PII: ${JSON.stringify(findings)}`);

        // Confirm sibling lead's intent survived intact!
        const sibStillThere = await client.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents WHERE lead_id = $1',
          [sibLeadId]
        );
        assert.equal(sibStillThere.rows[0].cnt, 1, 'sibling intent must survive erasure');
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }

      const paeCheck = await pool.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM privacy_audit_events'
      );
      assert.equal(paeCheck.rows[0].cnt, 0, 'ROLLBACK-only erasure must leave privacy_audit_events empty');

      results.push({ suite: 'S5_retention_and_rollback_erasure', passed: true, details: { mainLeadId, sibLeadId } });
    }

    console.log(
      JSON.stringify(
        {
          passed: true,
          runId: RUN_ID,
          durationMs: Date.now() - startMs,
          suites: results,
        },
        null,
        2
      )
    );
  } finally {
    try {
      // FK-safe cleanup of synthetic mutable rows only.
      if (createdLeadIds.length > 0) {
        await pool.query('DELETE FROM whatsapp_message_logs WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM webinar_registrations WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM telemetry_events WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        if (c1TablesPresent) {
          await pool.query('DELETE FROM cal_id_bookings WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
          await pool.query('DELETE FROM cal_id_booking_intents WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        }
      }
      if (createdWebhookEventIds.length > 0) {
        await pool.query('DELETE FROM webhook_events WHERE id = ANY($1::int[])', [createdWebhookEventIds]);
      }
      if (createdPhoneKeys.size > 0) {
        const phoneList = Array.from(createdPhoneKeys);
        await pool.query('DELETE FROM webhook_events WHERE provider = $1 AND phone_key = ANY($2::text[])', [
          CAL_ID_PROVIDER,
          phoneList,
        ]);
        await pool.query('DELETE FROM whatsapp_message_logs WHERE phone_key = ANY($1::text[])', [phoneList]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE phone_key = ANY($1::text[])', [phoneList]);
        await pool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [phoneList]);
        await pool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [phoneList]);
        await pool.query('DELETE FROM whatsapp_referrals WHERE phone_key = ANY($1::text[])', [phoneList]);
      }
      await pool.query(
        'DELETE FROM webhook_events WHERE provider = $1 AND (delivery_id LIKE $2 OR recovery_payload::text LIKE $2)',
        [CAL_ID_PROVIDER, `%${RUN_ID}%`]
      );
      if (createdSessionIds.length > 0) {
        await pool.query('DELETE FROM telemetry_events WHERE session_id = ANY($1::text[])', [createdSessionIds]);
        await pool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [createdSessionIds]);
      }
      if (createdPrivacyReqIds.length > 0) {
        await pool.query('DELETE FROM privacy_requests WHERE id = ANY($1::int[])', [createdPrivacyReqIds]);
      }
      if (createdLeadIds.length > 0) {
        await pool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [createdLeadIds]);
      }
      if (createdDownlineIds.length > 0) {
        await pool.query('DELETE FROM dl_telegram_accounts WHERE downline_id = ANY($1::int[])', [createdDownlineIds]);
        await pool.query('DELETE FROM whatsapp_message_logs WHERE downline_id = ANY($1::int[])', [createdDownlineIds]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE downline_id = ANY($1::int[])', [createdDownlineIds]);
        await pool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [createdDownlineIds]);
      }
      await pool.query("DELETE FROM app_meta WHERE key = 'last_assigned_slot'");

      if (c1TablesPresent) {
        const postIntentCnt = await pool.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents'
        );
        const postBookingCnt = await pool.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM cal_id_bookings'
        );
        assert.equal(postIntentCnt.rows[0].cnt, 0, 'cal_id_booking_intents must be empty postcleanup');
        assert.equal(postBookingCnt.rows[0].cnt, 0, 'cal_id_bookings must be empty postcleanup');
      }

      // Check for lingering open transactions or advisory/write locks in neondb.
      const activityRes = await pool.query<{ pid: number; state: string }>(
        `SELECT pid, COALESCE(state, 'unknown') AS state
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')`
      );
      const locksRes = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE a.datname = current_database()
           AND a.pid <> pg_backend_pid()
           AND (l.locktype = 'advisory' OR l.mode NOT IN ('AccessShareLock'))`
      );

      const postReport = await verifyP0dDatabaseBaseline(pool, { phase: 'postcleanup', identity });
      assertP0dBaselinePassed(postReport);
      console.log(
        JSON.stringify({
          postcleanup: 'PASSED',
          legacyNonAuditEmpty: `${postReport.nonAuditEmptyTableCount}/${postReport.nonAuditTablesChecked}`,
          calIdTablesEmpty: c1TablesPresent,
          auditRowsVerified: `${postReport.verifiedAuditRowCount}/${postReport.expectedAuditRowCount}`,
          otherOpenTransactions: activityRes.rows.length,
          otherAdvisoryOrWriteLocks: locksRes.rows[0]?.cnt ?? 0,
          totalConnectionDurationMs: Date.now() - dbConnectStartMs,
        })
      );
    } finally {
      await pool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(
    '[P2-C1 PG] FAILED:',
    redactP0dSecrets(err instanceof Error ? err.stack || err.message : String(err))
  );
  process.exitCode = 1;
});
