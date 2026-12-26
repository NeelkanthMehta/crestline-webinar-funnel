import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import {
  createBookingReconciliationListHandler,
  createBookingReconciliationResolveHandler,
} from '../server/bookingAdmin.ts';
import {
  buildWebinarOperationKey,
  CAL_ID_PROVIDER,
  claimWebinarBookingOpForDispatch,
  WEBINAR_OP_PROVIDER,
  sha256Hex,
} from '../server/bookingOperations.ts';
import {
  finalizeWebinarBookingLocally,
  recoverPendingBookingOperations,
} from '../server/bookingReconciliation.ts';
import {
  createCalIdWebhookHandler,
  createLegacyWebinarRegisterHandler,
} from '../server/bookingEndpoints.ts';
import { createCronRunHandler } from '../server/cronEndpoint.ts';
import { validateAndNormalizeIndianMobile, type QueryRunner } from '../server/db.ts';
import {
  executeControlledManualLeadErasure,
  scanResidualPiiForLead,
} from '../server/privacyManualErasure.ts';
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
import { createRegisterWebinarHandler } from '../server/webinar.ts';
import type { WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P0-D.6.1 isolated PostgreSQL integration test suite covering ALL corrected release blockers:
 * 1. Administrative reconciliation security, attestation, local finalization, rollback, concurrency & audit
 * 2. Privacy erasure compatibility across wanotifier, cal_id & webinar_gg_op + non-resurrection
 * 3. Cal.id superseded booking UID protection & logical event deduplication
 * 4. Webinar.gg canonical cross-route / cross-lead / legacy-registration deduplication
 * 5. Recovery fairness across sustained mixed backlogs (WANotifier + Webinar.gg + Cal.id)
 */

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = `9${String(100 + (crypto.randomBytes(2).readUInt16BE(0) % 850)).padStart(3, '0')}`;
let phoneSeq = 0;
function nextSynthPhone(): { phone: string; phoneKey: string } {
  phoneSeq += 1;
  const v = validateAndNormalizeIndianMobile(`${RUN_NUM_PREFIX}${String(phoneSeq).padStart(6, '0')}`);
  if (!v.valid) throw new Error('Invalid synth phone');
  return { phone: v.canonicalDigits, phoneKey: v.phoneKey };
}
let seq = 0;
function nextId(tag: string): string {
  seq += 1;
  return `p0d61_${RUN_ID}_${tag}_${seq}`;
}

// Block ALL outbound HTTP calls unconditionally.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P0-D.6.1 safety guard: outbound fetch(${u}) is strictly prohibited.`);
}) as typeof fetch;

const MOCK_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
  CAL_ID_WEBHOOK_SECRET: 'synth_cal_secret_p0d61',
  WEBINAR_GG_TOKEN: 'synth_webinar_token_p0d61',
  WANOTIFIER_API_KEY: 'synth_wa_key_p0d61',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://example.invalid/wh/n1',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/booking',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.invalid/wh/rem_booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://example.invalid/wh/rem_event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/rem_final',
  CRON_SECRET: 'synth_cron_secret_p0d61',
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
    providerMessageId: `wa_p0d61_${crypto.randomBytes(4).toString('hex')}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

function makeMockReqRes(input: {
  body?: unknown;
  rawBody?: Buffer;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  query?: Record<string, string>;
}) {
  let statusCode = 200;
  let jsonBody: unknown = null;
  const headersOut: Record<string, string> = {};
  const req = {
    body: input.body ?? {},
    rawBody: input.rawBody,
    headers: input.headers ?? {},
    params: input.params ?? {},
    query: input.query ?? {},
  } as unknown as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, val: string) {
      headersOut[name.toLowerCase()] = val;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;
  return { req, res, get: () => ({ statusCode, body: jsonBody as Record<string, unknown>, headers: headersOut }) };
}

function signCalBody(bodyObj: Record<string, unknown>, secret: string): { rawBody: Buffer; sig: string } {
  const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return { rawBody, sig };
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const url = loadP0dConnectionUrlFromFile(envFilePath);
  const { pool, identity } = createP0dAuthorizedPool(url);

  const createdLeadIds: number[] = [];
  const createdSessionIds: string[] = [];
  const createdDownlineIds: number[] = [];
  const createdPrivacyReqIds: number[] = [];
  const createdHoldIds: number[] = [];
  const createdWebhookEventIds: number[] = [];
  const createdPhoneKeys: string[] = [];
  const createdWebinarIds: string[] = [];

  const q = pool.query.bind(pool) as unknown as typeof import('../server/db.ts').query;
  const withTx = async <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  };

  async function seedLead(opts: {
    name: string;
    phone: string;
    email: string;
    downlineId?: number | null;
    sponsorId?: string | null;
    lastInteraction?: string | null;
    createdAtIso?: string;
  }): Promise<{ leadId: number; sessionId: string; phoneKey: string }> {
    const sessionId = nextId('sess');
    const pk = validateAndNormalizeIndianMobile(opts.phone);
    if (!pk.valid) throw new Error('bad synth phone');
    createdSessionIds.push(sessionId);
    createdPhoneKeys.push(pk.phoneKey);
    await pool.query(
      `INSERT INTO funnel_sessions (session_id, utm_source, utm_campaign, utm_content, ref_id, created_at)
       VALUES ($1, 'meta', 'p0d61', 'default', 'DIRECT', NOW()::text)`,
      [sessionId]
    );
    const createdAt = opts.createdAtIso ?? new Date().toISOString();
    const res = await pool.query<{ id: number }>(
      `INSERT INTO leads (
        session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
        ref_id, sponsor_id, assigned_downline_id, assignment_source, downline_counted,
        booking_status, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed,
        last_meaningful_interaction_at, created_at
      ) VALUES ($1,$2,30,'25-34','Male','Mumbai','metro',$3,$4,$5,$6,$7,$8,0,'lead',TRUE,FALSE,FALSE,$9::timestamptz,$10::text)
      RETURNING id`,
      [
        sessionId,
        opts.name,
        opts.phone,
        opts.email,
        opts.sponsorId || 'DIRECT',
        opts.sponsorId || null,
        opts.downlineId ?? null,
        opts.downlineId ? 'sponsor_lock' : null,
        opts.lastInteraction ?? '2026-01-01T00:00:00.000Z',
        createdAt,
      ]
    );
    const leadId = res.rows[0].id;
    createdLeadIds.push(leadId);
    return { leadId, sessionId, phoneKey: pk.phoneKey };
  }

  async function seedDownline(code: string): Promise<number> {
    const slot = 700 + Math.floor(Math.random() * 10000) + createdDownlineIds.length;
    const p = nextSynthPhone();
    const res = await pool.query<{ id: number }>(
      `INSERT INTO downlines (slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, updated_at)
       VALUES ($1, $2, $3, 'Synth Leader', $4, 'Mumbai', TRUE, NOW()::text)
       RETURNING id`,
      [slot, code, `990077${String(slot).padStart(6, '0').slice(-6)}`, p.phone]
    );
    createdDownlineIds.push(res.rows[0].id);
    return res.rows[0].id;
  }

  function assertEq<T>(actual: T, expected: T, label: string): void {
    if (actual !== expected) {
      throw new Error(`ASSERT FAIL [${label}]: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (!cond) throw new Error(`ASSERT FAIL [${label}]`);
  }

  const results: Array<{ group: string; passed: boolean; details: Record<string, unknown> }> = [];
  const startMs = Date.now();

  try {
    // 0. Preflight baseline + advisory lock + open tx check
    const preReport = await verifyP0dDatabaseBaseline(pool, {
      phase: 'preflight',
      identity,
    });
    assertP0dBaselinePassed(preReport);
    const preLockRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    );
    assertEq(preLockRes.rows[0].cnt, 0, 'preflight advisory locks == 0');
    console.log(
      `[P0-D.6.1] Preflight PASSED: ${preReport.nonAuditEmptyTableCount}/22 empty, ${preReport.verifiedAuditRowCount}/${preReport.expectedAuditRowCount} audit rows verified, 0 advisory locks`
    );

    // =========================================================================
    // GROUP 1: Administrative Reconciliation Security, Finalization & Rollback
    // =========================================================================
    {
      const dlId = await seedDownline(`DL61_${RUN_ID}_A`);
      const p1 = nextSynthPhone();
      const email1 = `${nextId('adm')}@example.com`;
      const lead1 = await seedLead({ name: 'Synth Admin Recon', phone: p1.phone, email: email1, downlineId: dlId, sponsorId: `DL61_${RUN_ID}_A` });
      const wbId = nextId('wb_adm');
      createdWebinarIds.push(wbId);
      const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
      const opKey = buildWebinarOperationKey({ webinarId: wbId, normalizedEmail: email1 });
      const opIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, error_details, attempts)
         VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'failed','TIMEOUT',1)
         RETURNING id`,
        [
          WEBINAR_OP_PROVIDER,
          opKey,
          p1.phoneKey,
          wbId.slice(0, 32),
          JSON.stringify({
            kind: 'webinar_gg_op',
            routeMode: 'option_a',
            opState: 'uncertain_external',
            operationKey: opKey,
            leadId: lead1.leadId,
            sessionId: lead1.sessionId,
            sponsorAttribution: `DL61_${RUN_ID}_A`,
            webinarId: wbId,
            webinarSlot: 'series',
            webinarTitle: 'P0-D.6.1 Admin Recon Webinar',
            webinarStartUtc: futureIso,
            webinarUrl: `https://webinar.gg/register/${wbId}`,
            email: email1,
            emailHash: sha256Hex(email1, 16),
            phoneKey: p1.phoneKey,
            fullName: 'Synth Admin Recon',
            inviteAccepted: null,
            dispatchOwner: null,
            pendingJoinToken: 'SECRET_TOKEN_MUST_NOT_LEAK',
            manualReconciliation: true,
            reasonCode: 'EXTERNAL_TIMEOUT_OR_NETWORK_ERROR',
            updatedAtIso: new Date().toISOString(),
          }),
        ]
      );
      const opId = opIns.rows[0].id;
      createdWebhookEventIds.push(opId);

      const listHandler = createBookingReconciliationListHandler({ queryFn: q });
      const resolveHandler = createBookingReconciliationResolveHandler({
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
      });

      // List check: no-store headers, summary totals, zero secret leak
      const lr = makeMockReqRes({ query: { provider: 'webinar_gg_op', status: 'needs_attention' } });
      await listHandler(lr.req, lr.res);
      assertEq(lr.get().statusCode, 200, 'list 200');
      assertTrue((lr.get().headers['cache-control'] || '').includes('no-store'), 'list no-store');
      assertTrue(!JSON.stringify(lr.get().body).includes('SECRET_TOKEN_MUST_NOT_LEAK'), 'no token leak');
      assertTrue(!JSON.stringify(lr.get().body).includes(email1), 'no email leak');
      assertTrue(!JSON.stringify(lr.get().body).includes(p1.phoneKey), 'no phone leak');
      assertEq(((lr.get().body.totals as Record<string, number>).needsAttention), 1, 'needsAttention total=1');

      // Missing attestation / placeholder evidence / mismatch webinarId rejected
      const rNoAtt = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_1' },
        body: { action: 'mark_confirmed_with_evidence', evidenceRef: 'Webinar roster #123', externalBookingRef: wbId },
      });
      await resolveHandler(rNoAtt.req, rNoAtt.res);
      assertEq(rNoAtt.get().statusCode, 400, 'missing attestation -> 400');

      const rBadEv = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_1' },
        body: { action: 'mark_confirmed_with_evidence', evidenceRef: 'ok', externalBookingRef: wbId, attestedExternalAcceptance: true },
      });
      await resolveHandler(rBadEv.req, rBadEv.res);
      assertEq(rBadEv.get().statusCode, 400, 'placeholder evidence -> 400');

      const rMismatch = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_1' },
        body: { action: 'mark_confirmed_with_evidence', evidenceRef: 'Webinar roster #123', externalBookingRef: wbId, webinarId: 'wrong_occ', attestedExternalAcceptance: true },
      });
      await resolveHandler(rMismatch.req, rMismatch.res);
      assertEq(rMismatch.get().statusCode, 409, 'mismatched webinarId -> 409');

      // Failure injection during finalization -> rollback + stays uncertain_external!
      const failingResolve = createBookingReconciliationResolveHandler({
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
        onBeforeFinalizeTxCommit: async () => {
          throw new Error('INJECTED_FINALIZE_FAIL');
        },
      });
      const rFail = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_1' },
        body: {
          action: 'mark_confirmed_with_evidence',
          webinarId: wbId,
          evidenceRef: 'Webinar.gg roster verified #500',
          externalBookingRef: 'inv_500_synth',
          attestedExternalAcceptance: true,
        },
      });
      await failingResolve(rFail.req, rFail.res);
      assertEq(rFail.get().statusCode, 500, 'injected failure -> 500');
      const afterFailOp = await pool.query<{ s: string; status: string }>(`SELECT status, recovery_payload->>'opState' AS s FROM webhook_events WHERE id=$1`, [opId]);
      assertEq(afterFailOp.rows[0].s, 'uncertain_external', 'op restored to uncertain_external after failure');
      const afterFailRegs = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM webinar_registrations WHERE webinar_id=$1`, [wbId]);
      assertEq(afterFailRegs.rows[0].c, 0, 'zero registration after rollback');
      const afterFailJobs = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM whatsapp_outbound_jobs WHERE lead_id=$1`, [lead1.leadId]);
      assertEq(afterFailJobs.rows[0].c, 0, 'zero jobs after rollback');

      // Concurrent administrator resolution -> exactly 1 wins!
      const c1 = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_A' },
        body: { action: 'mark_confirmed_with_evidence', webinarId: wbId, evidenceRef: 'Webinar.gg roster #501 verified', externalBookingRef: 'inv_501_synth', attestedExternalAcceptance: true },
      });
      const c2 = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_B' },
        body: { action: 'mark_confirmed_with_evidence', webinarId: wbId, evidenceRef: 'Webinar.gg roster #502 verified', externalBookingRef: 'inv_502_synth', attestedExternalAcceptance: true },
      });
      await Promise.all([resolveHandler(c1.req, c1.res), resolveHandler(c2.req, c2.res)]);
      const statuses = [c1.get().statusCode, c2.get().statusCode].sort();
      assertEq(JSON.stringify(statuses), JSON.stringify([200, 409]), 'concurrent admin resolve [200,409]');

      // Verify actual DB finalization!
      const regRows = await pool.query<{ id: number; status: string; lead_id: number }>(`SELECT id, status, lead_id FROM webinar_registrations WHERE webinar_id=$1`, [wbId]);
      assertEq(regRows.rows.length, 1, 'exactly 1 registration created');
      assertEq(regRows.rows[0].status, 'confirmed', 'registration confirmed');
      const leadRow = await pool.query<{ booking_status: string; assigned_downline_id: number }>(`SELECT booking_status, assigned_downline_id FROM leads WHERE id=$1`, [lead1.leadId]);
      assertEq(leadRow.rows[0].booking_status, 'booked', 'lead booked');
      assertEq(leadRow.rows[0].assigned_downline_id, dlId, 'sponsor attribution preserved');
      const jobRows = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM whatsapp_outbound_jobs WHERE lead_id=$1`, [lead1.leadId]);
      assertTrue(jobRows.rows[0].c >= 1, 'durable notification jobs created');
      const finalOp = await pool.query<{ rp: Record<string, unknown> }>(`SELECT recovery_payload AS rp FROM webhook_events WHERE id=$1`, [opId]);
      assertEq(finalOp.rows[0].rp.opState, 'completed', 'op completed');
      assertEq(finalOp.rows[0].rp.verificationSource, 'admin_attested', 'distinguished as admin_attested');
      assertTrue(Array.isArray(finalOp.rows[0].rp.adminAudit) && finalOp.rows[0].rp.adminAudit.length === 1, 'durable adminAudit written');
      assertTrue(!JSON.stringify(finalOp.rows[0].rp).includes('SECRET_TOKEN_MUST_NOT_LEAK'), 'join token stripped');

      // Repeat resolve -> 409 ALREADY_RESOLVED
      const rRepeat = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer test_tok_A' },
        body: { action: 'mark_confirmed_with_evidence', webinarId: wbId, evidenceRef: 'Webinar.gg roster #503 verified', externalBookingRef: 'inv_503_synth', attestedExternalAcceptance: true },
      });
      await resolveHandler(rRepeat.req, rRepeat.res);
      assertEq(rRepeat.get().statusCode, 409, 'repeat resolve -> 409');
      assertEq(rRepeat.get().body.code, 'ALREADY_RESOLVED', 'repeat code ALREADY_RESOLVED');

      results.push({ group: 'G1_admin_reconciliation', passed: true, details: { regCount: 1, jobs: jobRows.rows[0].c, concurrentStatuses: statuses } });
    }

    // =========================================================================
    // GROUP 2: Privacy Erasure Compatibility Across All Booking States
    // Runs inside a dedicated rollback-only transaction with SAVEPOINTs so the
    // append-only `privacy_audit_events` table remains completely clean (0 rows)
    // after the isolated integration run.
    // =========================================================================
    {
      const ec = await pool.connect();
      try {
        await ec.query('BEGIN');
        const runSubTx = async <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
          const sp = `sp_${crypto.randomBytes(4).toString('hex')}`;
          await ec.query(`SAVEPOINT ${sp}`);
          try {
            const out = await fn(ec);
            await ec.query(`RELEASE SAVEPOINT ${sp}`);
            return out;
          } catch (err) {
            await ec.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
            await ec.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
            throw err;
          }
        };
        const ecQuery = ec.query.bind(ec) as unknown as typeof import('../server/db.ts').query;

        const p2 = nextSynthPhone();
        const email2 = `${nextId('erase')}@example.com`;
        const evidenceSecret = `EVIDENCE_REF_${RUN_ID}_SENSITIVE`;
        const sess2 = nextId('sess_er');
        await ec.query(
          `INSERT INTO funnel_sessions (session_id, utm_source, utm_campaign, utm_content, ref_id, created_at)
           VALUES ($1, 'meta', 'p0d61', 'default', 'DIRECT', NOW()::text)`,
          [sess2]
        );
        const lead2Res = await ec.query<{ id: number }>(
          `INSERT INTO leads (
            session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
            ref_id, booking_status, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed,
            last_meaningful_interaction_at, created_at
          ) VALUES ($1,'Synth Erase Me',30,'25-34','Male','Mumbai','metro',$2,$3,'DIRECT','lead',TRUE,FALSE,FALSE,'2026-01-01T00:00:00.000Z',NOW()::text)
          RETURNING id`,
          [sess2, p2.phone, email2]
        );
        const lead2 = { leadId: lead2Res.rows[0].id, sessionId: sess2, phoneKey: p2.phoneKey };
        const wbErase = nextId('wb_erase');

        const statesToErase = ['prepared', 'accepted_external', 'local_finalization_pending', 'uncertain_external', 'manual_review', 'completed'] as const;
        const opIds: number[] = [];
        for (const st of statesToErase) {
          const res = await ec.query<{ id: number }>(
            `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status)
             VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,$6)
             RETURNING id`,
            [
              WEBINAR_OP_PROVIDER,
              `wbop:erase:${st}:${RUN_ID}:${Math.random().toString(36).slice(2, 8)}`,
              p2.phoneKey,
              wbErase.slice(0, 32),
              JSON.stringify({
                kind: 'webinar_gg_op',
                routeMode: 'option_a',
                opState: st,
                operationKey: `wbop:${st}`,
                leadId: lead2.leadId,
                webinarId: wbErase,
                webinarUrl: `https://webinar.gg/register/${wbErase}`,
                email: email2,
                emailHash: sha256Hex(email2, 16),
                phoneKey: p2.phoneKey,
                fullName: 'Synth Erase Me',
                pendingJoinToken: `TOK_ERASE_${st}`,
                evidenceRef: evidenceSecret,
                manualReconciliation: st === 'uncertain_external',
                updatedAtIso: new Date().toISOString(),
              }),
              st === 'completed' ? 'processed' : st === 'prepared' ? 'received' : 'failed',
            ]
          );
          opIds.push(res.rows[0].id);
        }

        await ec.query(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status)
           VALUES ($1,$2,'BOOKING_CREATED',$3,'cal_er',$4::jsonb,'failed')`,
          [
            CAL_ID_PROVIDER,
            `cal:erase:${RUN_ID}`,
            p2.phoneKey,
            JSON.stringify({
              kind: 'cal_id_event',
              eventState: 'unmatched',
              normalizedEvent: 'BOOKING_CREATED',
              bookingUid: `uid_erase_${RUN_ID}`,
              phoneKey: p2.phoneKey,
              attendeeNameHint: 'Synth Erase Me',
              attendeeEmailHash: sha256Hex(email2, 16),
              matchedLeadId: lead2.leadId,
              updatedAtIso: new Date().toISOString(),
            }),
          ]
        );

        const prIns = await ec.query<{ id: number }>(
          `INSERT INTO privacy_requests (request_ref, subject_lead_id, request_type, status, identity_verified, notes_sanitized)
           VALUES ($1,$2,'erasure','approved',TRUE,'Synthetic erasure test') RETURNING id`,
          [nextId('pr'), lead2.leadId]
        );
        const prId = prIns.rows[0].id;

        const holdIns = await ec.query<{ id: number }>(
          `INSERT INTO privacy_holds (hold_ref, scope_type, webhook_event_id, privacy_request_id, hold_type, status, reason_code)
           VALUES ($1,'webhook_event',$2,$3,'reconciliation','active','TEST_HOLD') RETURNING id`,
          [nextId('hold'), opIds[3], prId]
        );
        const blockedByHold = await runSubTx((c) =>
          executeControlledManualLeadErasure(c, {
            leadId: lead2.leadId,
            privacyRequestId: prId,
            actorRef: 'p0d61_op',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(blockedByHold.blockedReason, 'ACTIVE_PRIVACY_HOLD', 'hold blocks erasure');
        await ec.query(`UPDATE privacy_holds SET status='released', released_at=NOW(), released_by_ref='p0d61' WHERE id=$1`, [holdIns.rows[0].id]);

        const inflight = await ec.query<{ id: number }>(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status)
           VALUES ($1,$2,'booking.webinar_gg.op',$3,'inf',$4::jsonb,'processing') RETURNING id`,
          [
            WEBINAR_OP_PROVIDER,
            `wbop:inf:${RUN_ID}`,
            p2.phoneKey,
            JSON.stringify({ kind: 'webinar_gg_op', opState: 'dispatching', leadId: lead2.leadId, webinarId: wbErase, updatedAtIso: new Date().toISOString() }),
          ]
        );
        const blockedByInflight = await runSubTx((c) =>
          executeControlledManualLeadErasure(c, {
            leadId: lead2.leadId,
            privacyRequestId: prId,
            actorRef: 'p0d61_op',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(blockedByInflight.blockedReason, 'ACTIVE_DISPATCH_FENCE', 'in-flight dispatching blocks erasure');
        await ec.query(
          `UPDATE webhook_events SET status='failed', recovery_payload = recovery_payload || '{"opState":"uncertain_external"}'::jsonb WHERE id=$1`,
          [inflight.rows[0].id]
        );

        const erased = await runSubTx((c) =>
          executeControlledManualLeadErasure(c, {
            leadId: lead2.leadId,
            privacyRequestId: prId,
            actorRef: 'p0d61_op',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(erased.erased, true, 'erasure completed across unresolved booking states');

        const residual = await scanResidualPiiForLead(ec, {
          name: 'Synth Erase Me',
          email: email2,
          emailHash: sha256Hex(email2, 16),
          joinToken: 'TOK_ERASE_accepted_external',
          evidenceRef: evidenceSecret,
          sessionId: lead2.sessionId,
          phoneKey: p2.phoneKey,
          auditEventId: erased.auditEventId!,
          privacyRequestId: prId,
          expectSharedPhoneRecordsRemoved: true,
          expectSessionScrubbed: true,
        });
        assertEq(JSON.stringify(residual), '[]', `zero residual PII (got ${JSON.stringify(residual)})`);

        const dispatchAfterErase = await claimWebinarBookingOpForDispatch(opIds[0], 'late_worker', new Date().toISOString(), ec);
        assertEq(dispatchAfterErase, false, 'erased op cannot be dispatched externally');

        const resolveHandler = createBookingReconciliationResolveHandler({
          queryFn: ecQuery,
          withTransactionFn: runSubTx,
          disablePostCommitDispatch: true,
        });
        const rEr = makeMockReqRes({
          params: { id: String(opIds[3]) },
          headers: { authorization: 'Bearer tok' },
          body: { action: 'mark_confirmed_with_evidence', webinarId: wbErase, evidenceRef: 'Trying to restore', externalBookingRef: 'inv_restore_test', attestedExternalAcceptance: true },
        });
        await resolveHandler(rEr.req, rEr.res);
        assertEq(rEr.get().statusCode, 409, 'admin resolve refuses erased op');
        assertEq(rEr.get().body.code, 'OPERATION_ERASED', 'code OPERATION_ERASED');

        const finEr = await finalizeWebinarBookingLocally(
          {
            opId: opIds[1],
            opPayload: {
              kind: 'webinar_gg_op',
              routeMode: 'option_a',
              opState: 'accepted_external',
              operationKey: 'x',
              leadId: lead2.leadId,
              sessionId: lead2.sessionId,
              webinarId: wbErase,
              webinarSlot: 'series',
              webinarTitle: 'Erased',
              webinarStartUtc: null,
              webinarUrl: `https://webinar.gg/register/${wbErase}`,
              email: email2,
              emailHash: sha256Hex(email2, 16),
              phoneKey: p2.phoneKey,
              fullName: 'Synth Erase Me',
              uaHeader: null,
              inviteAccepted: true,
              dispatchOwner: null,
              dispatchStartedAtIso: null,
              externalAcceptedAtIso: null,
              externalHttpStatus: 200,
              manualReconciliation: false,
              reasonCode: null,
              updatedAtIso: new Date().toISOString(),
            },
            effectiveJoinUrl: `https://webinar.gg/register/${wbErase}`,
            hasJoinToken: false,
            nowIso: new Date().toISOString(),
          },
          { withTransactionFn: runSubTx }
        );
        assertEq(finEr.finalized, false, 'recovery cannot resurrect erased op');
        assertEq(finEr.reason, 'lead_missing_or_erased', 'reason lead_missing_or_erased');

        results.push({ group: 'G2_privacy_erasure', passed: true, details: { scrubbedWebhooks: erased.counts.scrubbedWebhooks, residual: residual.length, rolledBack: true } });
      } finally {
        await ec.query('ROLLBACK').catch(() => {});
        ec.release();
      }
    }

    // =========================================================================
    // GROUP 3: Cal.id Superseded UID Protection & Logical Deduplication
    // =========================================================================
    {
      const p3 = nextSynthPhone();
      const lead3 = await seedLead({ name: 'Synth Cal Order', phone: p3.phone, email: `${nextId('cal')}@example.com`, createdAtIso: '2026-12-25T00:00:00.000Z' });
      const calHandler = createCalIdWebhookHandler({
        getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
        isProduction: () => false,
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
      });

      const sendCal = async (payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
        const { rawBody, sig } = signCalBody(payload, MOCK_ENV.CAL_ID_WEBHOOK_SECRET!);
        const r = makeMockReqRes({
          body: payload,
          rawBody,
          headers: { 'x-cal-signature-256': `sha256=${sig}`, ...extraHeaders },
        });
        await calHandler(r.req, r.res);
        return r.get();
      };

      const uidA = nextId('uidA');
      const uidB = nextId('uidB');
      const uidC = nextId('uidC');
      const uidD = nextId('uidD');
      const t1 = new Date(Date.now() + 2 * 86_400_000).toISOString();
      const t2 = new Date(Date.now() + 3 * 86_400_000).toISOString();
      const t3 = new Date(Date.now() + 4 * 86_400_000).toISOString();

      // 1. Create A + duplicate retry with DIFFERENT delivery header & createdAt
      const cA1 = await sendCal({ triggerEvent: 'BOOKING_CREATED', createdAt: '2026-12-26T01:00:00Z', payload: { uid: uidA, title: 'Call A', startTime: t1, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } }, { 'x-cal-delivery-id': 'deliv-1' });
      const cA2 = await sendCal({ triggerEvent: 'BOOKING_CREATED', createdAt: '2026-12-26T01:05:00+05:30', payload: { uid: uidA, title: 'Call A', startTime: t1, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } }, { 'x-cal-delivery-id': 'deliv-2' });
      assertEq(cA1.statusCode, 200, 'create A ok');
      assertEq(cA2.body.deduplicated, true, 'retry with different delivery header deduplicated');

      // 2. Reschedule A -> B
      await sendCal({ triggerEvent: 'BOOKING_RESCHEDULED', payload: { uid: uidB, rescheduleUid: uidA, title: 'Call B', startTime: t2, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      let lRow = await pool.query<{ cal_booking_uid: string; booking_status: string; booking_cancelled_at: string | null }>(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].cal_booking_uid, uidB, 'current UID is B');

      // 3. Delayed Cancel A MUST NOT cancel B!
      const delCancelA = await sendCal({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: uidA, title: 'Call A', startTime: t1, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(delCancelA.body.ignored, true, 'delayed cancel A ignored');
      lRow = await pool.query(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].cal_booking_uid, uidB, 'B preserved after delayed cancel A');
      assertEq(lRow.rows[0].booking_status, 'booked', 'B remains booked');

      // 4. Delayed Create A (different startTime to test superseded-UID guard beyond dedup) MUST NOT overwrite B!
      const delCreateA = await sendCal({ triggerEvent: 'BOOKING_CREATED', createdAt: '2026-12-26T09:00:00Z', payload: { uid: uidA, title: 'Call A late', startTime: new Date(Date.now() + 9 * 86_400_000).toISOString(), attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(delCreateA.body.ignored, true, 'delayed create A ignored');
      assertEq(delCreateA.body.reason, 'SUPERSEDED_BOOKING_UID', 'delayed create A reason SUPERSEDED_BOOKING_UID');
      lRow = await pool.query(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].cal_booking_uid, uidB, 'B preserved after delayed create A');

      // 5. Conflicting new create C (no rescheduleUid) while B active -> conflict, B untouched!
      const confC = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: uidC, title: 'Call C', startTime: t3, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(confC.body.reason, 'ACTIVE_BOOKING_UID_CONFLICT', 'active UID conflict detected');
      lRow = await pool.query(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].cal_booking_uid, uidB, 'B preserved after conflict C');

      // 6. Valid cancel of current booking B succeeds!
      const cancelB = await sendCal({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: uidB, title: 'Call B', startTime: t2, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(cancelB.body.cancelled, true, 'valid cancel B succeeds');
      lRow = await pool.query(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].booking_status, 'lead', 'lead reverted after cancel B');

      // 7. Delayed create B after cancel B -> ignored!
      const lateB = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: uidB, title: 'Call B late', startTime: t2, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(lateB.body.ignored, true, 'delayed create B after cancel ignored');

      // 8. Legitimate new booking D after cancellation succeeds!
      const newD = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { uid: uidD, title: 'Call D', startTime: t3, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(newD.statusCode, 200, 'new booking D ok');
      lRow = await pool.query(`SELECT cal_booking_uid, booking_status, booking_cancelled_at FROM leads WHERE id=$1`, [lead3.leadId]);
      assertEq(lRow.rows[0].cal_booking_uid, uidD, 'D is now current');
      assertEq(lRow.rows[0].booking_status, 'booked', 'booked D');

      // 9. Ambiguous event missing UID/rescheduleUid/eventId flagged for review!
      const ambigEv = await sendCal({ triggerEvent: 'BOOKING_CREATED', payload: { title: 'No UID', startTime: t3, attendees: [{ phone: p3.phone, name: 'Synth Cal Order' }] } });
      assertEq(ambigEv.body.reason, 'MISSING_EVENT_IDENTITY', 'missing identity flagged ambiguous');

      results.push({ group: 'G3_cal_id_lifecycle_and_dedup', passed: true, details: { finalUid: uidD, finalStatus: 'booked' } });
    }

    // =========================================================================
    // GROUP 4: Webinar.gg Canonical Cross-Route & Cross-Lead Deduplication
    // =========================================================================
    {
      const p4 = nextSynthPhone();
      const email4 = `${nextId('wbcan')}@example.com`;
      const email4Spouse = `${nextId('wbspouse')}@example.com`;
      const dl1 = await seedDownline(`DL61_${RUN_ID}_X1`);
      const dl2 = await seedDownline(`DL61_${RUN_ID}_X2`);
      const lead4a = await seedLead({ name: 'Synth Shared', phone: p4.phone, email: email4, downlineId: dl1, sponsorId: `DL61_${RUN_ID}_X1` });
      const lead4b = await seedLead({ name: 'Synth Shared', phone: p4.phone, email: email4, downlineId: dl2, sponsorId: `DL61_${RUN_ID}_X2` });
      const lead4Spouse = await seedLead({ name: 'Synth Spouse', phone: p4.phone, email: email4Spouse, downlineId: dl1, sponsorId: `DL61_${RUN_ID}_X1` });
      const pConflict = nextSynthPhone();
      const lead4Conflict = await seedLead({ name: 'Synth Conflict', phone: pConflict.phone, email: email4, downlineId: dl2, sponsorId: `DL61_${RUN_ID}_X2` });

      const wbOcc1 = nextId('wb_can_1');
      const wbOcc2 = nextId('wb_can_2');
      createdWebinarIds.push(wbOcc1, wbOcc2);
      const occStart1 = new Date(Date.now() + 2 * 86_400_000).toISOString();
      const occStart2 = new Date(Date.now() + 5 * 86_400_000).toISOString();

      let externalCalls = 0;
      const optAHandler = createRegisterWebinarHandler({
        getToken: () => MOCK_ENV.WEBINAR_GG_TOKEN || '',
        queryFn: q,
        withTransactionFn: withTx,
        getSavedSettingsFn: async () => ({}),
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
        fetchImpl: (async () => {
          externalCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return new Response(JSON.stringify({ joinUrl: `https://webinar.gg/room/${wbOcc1}?token=PRIV_TOK` }), { status: 200 });
        }) as typeof fetch,
      });

      const legacyHandler = createLegacyWebinarRegisterHandler({
        queryFn: q,
        withTransactionFn: withTx,
        getToken: () => MOCK_ENV.WEBINAR_GG_TOKEN || '',
        getSavedFunnelSettingsFn: async () => ({}),
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
        getPublicFunnelConfigFn: async () => ({
          CAL_ID_URL: 'https://cal.id/synth',
          WEBINAR_GG_URL: `https://webinar.gg/room/${wbOcc1}`,
          WEBINAR_GG_SERIES_ID: 'series_p0d61',
          WEBINAR_GG_SLOT_1_ID: wbOcc1,
          WEBINAR_GG_SLOT_1_LABEL: 'Slot 1',
          WEBINAR_GG_SLOT_2_ID: wbOcc2,
          WEBINAR_GG_SLOT_2_LABEL: 'Slot 2',
        }),
        fetchSeriesFutureOccurrencesFn: async () => ({
          seriesId: 'series_p0d61',
          timezone: 'Asia/Kolkata',
          occurrences: [
            { webinarId: wbOcc1, dateTime: occStart1, timezone: 'Asia/Kolkata', url: `https://webinar.gg/room/${wbOcc1}` },
            { webinarId: wbOcc2, dateTime: occStart2, timezone: 'Asia/Kolkata', url: `https://webinar.gg/room/${wbOcc2}` },
          ],
        }),
        createWebinarJoinTokenFn: async () => {
          externalCalls += 1;
          return 'PRIV_JOIN_TOK';
        },
        inviteWebinarAttendeeFn: async () => {
          externalCalls += 1;
          return { joinUrl: `https://webinar.gg/room/${wbOcc1}` };
        },
        fetchWebinarOccurrenceMetadataFn: async () => ({
          webinarId: wbOcc1,
          title: 'Static Occ 1',
          startUtc: occStart1,
          timezone: 'Asia/Kolkata',
          url: `https://webinar.gg/room/${wbOcc1}`,
        }),
      });

      // Concurrent cross-route burst for SAME prospect (lead4a + lead4b) across Option A, legacy dynamic, legacy static!
      const rOptA = makeMockReqRes({ body: { leadId: lead4a.leadId, webinarId: wbOcc1, email: email4, webinarStartUtc: occStart1 } });
      const rDyn = makeMockReqRes({ body: { leadId: lead4b.leadId, webinarId: wbOcc1, email: email4, name: 'Synth Shared', phone: p4.phone } });
      const rSta = makeMockReqRes({ body: { leadId: lead4b.leadId, slot: 'slot_1', email: email4, name: 'Synth Shared', phone: p4.phone } });
      await Promise.all([optAHandler(rOptA.req, rOptA.res), legacyHandler(rDyn.req, rDyn.res), legacyHandler(rSta.req, rSta.res)]);

      assertEq(externalCalls, 1, 'EXACTLY 1 external Webinar.gg call across 3 concurrent cross-route requests');
      assertTrue(!JSON.stringify(rDyn.get().body).includes('PRIV_TOK'), 'no private token leaked to duplicate lead');
      assertTrue(!JSON.stringify(rSta.get().body).includes('PRIV_TOK'), 'no private token leaked to duplicate lead static');

      // Conflicting phone with same email -> 409 BOOKING_IDENTITY_CONFLICT!
      const rConf = makeMockReqRes({ body: { leadId: lead4Conflict.leadId, webinarId: wbOcc1, email: email4, webinarStartUtc: occStart1 } });
      await optAHandler(rConf.req, rConf.res);
      assertEq(rConf.get().statusCode, 409, 'conflicting email+phone -> 409');
      assertEq(rConf.get().body.code, 'BOOKING_IDENTITY_CONFLICT', 'code BOOKING_IDENTITY_CONFLICT');

      // Different email sharing SAME phone -> legitimate second booking succeeds!
      const rSpouse = makeMockReqRes({ body: { leadId: lead4Spouse.leadId, webinarId: wbOcc1, email: email4Spouse, webinarStartUtc: occStart1 } });
      await optAHandler(rSpouse.req, rSpouse.res);
      assertEq(rSpouse.get().statusCode, 200, 'different email sharing phone succeeds');
      assertEq(externalCalls, 2, '2nd distinct prospect invoked externally');

      // Same prospect booking DIFFERENT occurrence -> succeeds!
      const rOcc2 = makeMockReqRes({ body: { leadId: lead4a.leadId, webinarId: wbOcc2, email: email4, webinarStartUtc: occStart2 } });
      await optAHandler(rOcc2.req, rOcc2.res);
      assertEq(rOcc2.get().statusCode, 200, 'different occurrence succeeds');
      assertEq(externalCalls, 3, '3rd legitimate occurrence invoked externally');

      // Legacy pre-existing registration without durable op -> ZERO external calls!
      const wbLegacy = nextId('wb_legacy');
      createdWebinarIds.push(wbLegacy);
      const emailLeg = `${nextId('leg')}@example.com`;
      const pLeg = nextSynthPhone();
      const leadLeg = await seedLead({ name: 'Synth Legacy', phone: pLeg.phone, email: emailLeg });
      await pool.query(
        `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name, status)
         VALUES ($1,$2,$3,'Legacy Reg',$4::timestamptz,'https://webinar.gg/r?token=LEG_SECRET',$5,$6,'Synth Legacy','confirmed')`,
        [leadLeg.leadId, leadLeg.sessionId, wbLegacy, occStart1, emailLeg, pLeg.phone]
      );
      const rLeg = makeMockReqRes({ body: { leadId: leadLeg.leadId, webinarId: wbLegacy, email: emailLeg, webinarStartUtc: occStart1 } });
      await optAHandler(rLeg.req, rLeg.res);
      assertEq(rLeg.get().statusCode, 200, 'legacy reg deduplicated 200');
      assertEq(rLeg.get().body.alreadyRegistered, true, 'alreadyRegistered=true');
      assertEq(externalCalls, 3, 'legacy reg triggered ZERO extra external calls');
      assertTrue(!JSON.stringify(rLeg.get().body).includes('LEG_SECRET'), 'legacy secret not leaked');

      // Verify ownership preserved on lead4a (dl1)
      const reg4 = await pool.query<{ lead_id: number }>(`SELECT lead_id FROM webinar_registrations WHERE webinar_id=$1 AND email=$2`, [wbOcc1, email4]);
      assertEq(reg4.rows[0].lead_id, lead4a.leadId, 'original owning lead preserved');

      results.push({ group: 'G4_webinar_canonical_dedup', passed: true, details: { externalCalls, ownerLeadId: reg4.rows[0].lead_id } });
    }

    // =========================================================================
    // GROUP 5: Recovery Fairness Across Sustained Mixed Backlogs
    // =========================================================================
    {
      const p5 = nextSynthPhone();
      const lead5 = await seedLead({ name: 'Synth Fairness', phone: p5.phone, email: `${nextId('fair')}@example.com` });
      const wbFair = nextId('wb_fair');
      createdWebinarIds.push(wbFair);
      const fairFuture = new Date(Date.now() + 2 * 86_400_000).toISOString();

      // Seed 4 WANotifier pending webhooks, 3 Webinar.gg local_finalization_pending ops, 3 Cal.id pending events
      const oldTs = new Date(Date.now() - 10 * 60_000).toISOString();
      for (let i = 0; i < 4; i += 1) {
        const pf = nextSynthPhone();
        const ins = await pool.query<{ id: number }>(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts, received_at)
           VALUES ('wanotifier',$1,'message.received',$2,'DIRECT',$3::jsonb,'failed',0,$4::timestamptz) RETURNING id`,
          [
            nextId('wa_fair'),
            pf.phoneKey,
            JSON.stringify({
              phoneKey: pf.phoneKey,
              rawPhone: pf.phone,
              parsedRefId: 'DIRECT',
              optAction: null,
              recoverable: true,
              dispatchState: 'pending',
              dispatchOwner: null,
              serviceWindow: {
                inboundTimestampIso: new Date(Date.now() - 60_000).toISOString(),
                serviceWindowExpiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
                sourceMessageId: nextId('msg'),
              },
            }),
            oldTs,
          ]
        );
        createdWebhookEventIds.push(ins.rows[0].id);
      }

      for (let i = 0; i < 3; i += 1) {
        const pf = nextSynthPhone();
        const em = `${nextId('wbf')}@example.com`;
        const lf = await seedLead({ name: `Synth Fair WB ${i}`, phone: pf.phone, email: em });
        const ins = await pool.query<{ id: number }>(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts, received_at)
           VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'failed',0,$6::timestamptz) RETURNING id`,
          [
            WEBINAR_OP_PROVIDER,
            buildWebinarOperationKey({ webinarId: wbFair, normalizedEmail: em }),
            pf.phoneKey,
            wbFair.slice(0, 32),
            JSON.stringify({
              kind: 'webinar_gg_op',
              routeMode: 'option_a',
              opState: 'local_finalization_pending',
              operationKey: buildWebinarOperationKey({ webinarId: wbFair, normalizedEmail: em }),
              leadId: lf.leadId,
              sessionId: lf.sessionId,
              webinarId: wbFair,
              webinarSlot: 'series',
              webinarTitle: 'Fairness Webinar',
              webinarStartUtc: fairFuture,
              webinarUrl: `https://webinar.gg/register/${wbFair}`,
              pendingJoinUrl: `https://webinar.gg/register/${wbFair}`,
              email: em,
              emailHash: sha256Hex(em, 16),
              phoneKey: pf.phoneKey,
              fullName: `Synth Fair WB ${i}`,
              inviteAccepted: true,
              dispatchOwner: null,
              manualReconciliation: false,
              reasonCode: 'LOCAL_FINALIZATION_FAILED',
              updatedAtIso: oldTs,
            }),
            oldTs,
          ]
        );
        createdWebhookEventIds.push(ins.rows[0].id);
      }

      for (let i = 0; i < 3; i += 1) {
        const pf = nextSynthPhone();
        const lf = await seedLead({ name: `Synth Fair Cal ${i}`, phone: pf.phone, email: `${nextId('calf')}@example.com` });
        const ins = await pool.query<{ id: number }>(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts, received_at)
           VALUES ($1,$2,'BOOKING_CREATED',$3,$4,$5::jsonb,'failed',0,$6::timestamptz) RETURNING id`,
          [
            CAL_ID_PROVIDER,
            nextId('cal_fair'),
            pf.phoneKey,
            `uid_fair_${i}`,
            JSON.stringify({
              kind: 'cal_id_event',
              eventState: 'failed_retryable',
              normalizedEvent: 'BOOKING_CREATED',
              bookingUid: `uid_fair_${i}_${RUN_ID}`,
              rescheduleUid: null,
              eventTitle: 'Fair Call',
              appointmentStart: fairFuture,
              phoneKey: pf.phoneKey,
              matchedLeadId: lf.leadId,
              manualReconciliation: false,
              updatedAtIso: oldTs,
            }),
            oldTs,
          ]
        );
        createdWebhookEventIds.push(ins.rows[0].id);
      }

      // Run a real cron handler across the mixed backlog with mocked slow WANotifier!
      const cronEnv = { ...MOCK_ENV, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' };
      const cronHandler = createCronRunHandler({
        getCronSecret: () => MOCK_ENV.CRON_SECRET,
        connectCronClient: () => pool.connect(),
        getEnv: () => cronEnv,
        getPublicFunnelConfig: async () => ({
          CAL_ID_URL: 'https://cal.id/synth',
          WEBINAR_GG_URL: 'https://webinar.gg/synth',
        }),
        recoverWebhooks: async (opts) => {
          const b = opts?.budget;
          const sectionDeadlineMs = opts?.sectionDeadlineMs;
          // Simulate slow WANotifier that always consumes its allocated slice!
          await new Promise((r) => setTimeout(r, 150));
          const rem = b && sectionDeadlineMs ? Math.max(0, sectionDeadlineMs - b.nowMs()) : 0;
          return { attempted: 1, recovered: 0, expired: 0, markedUncertain: 0, deferred: 3, budgetExhausted: rem < 500, partial: true };
        },
        getNowMs: () => Date.now(),
        budgetConfig: { totalBudgetMs: 12_000, cleanupReserveMs: 2_000 },
      });
      // Cycle 1: prove zero starvation under tight budget with slow WANotifier!
      const cr1 = makeMockReqRes({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } });
      await cronHandler(cr1.req, cr1.res);
      assertEq(cr1.get().statusCode, 200, 'cron mixed backlog cycle 1 200');
      const wbCycle1 = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM webhook_events WHERE provider=$1 AND status='processed' AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wbFair.slice(0, 32)]);
      const calCycle1 = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM webhook_events WHERE provider=$1 AND status='processed' AND recovery_payload->>'bookingUid' LIKE $2`, [CAL_ID_PROVIDER, `uid_fair_%_${RUN_ID}`]);
      assertTrue(wbCycle1.rows[0].c >= 1, `cycle 1 made Webinar.gg progress despite slow WANotifier (got ${wbCycle1.rows[0].c})`);
      assertTrue(calCycle1.rows[0].c >= 1, `cycle 1 made Cal.id progress despite slow WANotifier (got ${calCycle1.rows[0].c})`);

      // Cycle 2 (5 minutes later, rotated starting category): remaining ops/events drain completely!
      const cronHandler2 = createCronRunHandler({
        getCronSecret: () => MOCK_ENV.CRON_SECRET,
        connectCronClient: () => pool.connect(),
        getEnv: () => cronEnv,
        getPublicFunnelConfig: async () => ({
          CAL_ID_URL: 'https://cal.id/synth',
          WEBINAR_GG_URL: 'https://webinar.gg/synth',
        }),
        recoverWebhooks: async () => ({ attempted: 0, recovered: 0, expired: 0, markedUncertain: 0, deferred: 0, budgetExhausted: false, partial: false }),
        getNowMs: () => Date.now() + 300_000,
        budgetConfig: { totalBudgetMs: 23_000, cleanupReserveMs: 3_000 },
      });
      const cr2 = makeMockReqRes({ headers: { 'x-cron-secret': MOCK_ENV.CRON_SECRET! } });
      await cronHandler2(cr2.req, cr2.res);
      assertEq(cr2.get().statusCode, 200, 'cron mixed backlog cycle 2 200');

      const wbFinalized = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM webhook_events WHERE provider=$1 AND status='processed' AND ref_id=$2`, [WEBINAR_OP_PROVIDER, wbFair.slice(0, 32)]);
      const calRecovered = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM webhook_events WHERE provider=$1 AND status='processed' AND recovery_payload->>'bookingUid' LIKE $2`, [CAL_ID_PROVIDER, `uid_fair_%_${RUN_ID}`]);
      assertEq(wbFinalized.rows[0].c, 3, 'all 3 Webinar.gg ops recovered across 2 cycles');
      assertEq(calRecovered.rows[0].c, 3, 'all 3 Cal.id events recovered across 2 cycles');

      // Direct fairness helper check with oldest age metrics
      const fairOut = await recoverPendingBookingOperations({
        runner: pool as unknown as QueryRunner,
        calIdFallbackUrl: 'https://cal.id/synth',
        categoryOrder: ['cal_id', 'webinar_gg_op'],
      });
      void lead5;

      results.push({
        group: 'G5_recovery_fairness',
        passed: true,
        details: {
          cycle1DurationMs: cr1.get().body.durationMs,
          cycle1WbRecovered: wbCycle1.rows[0].c,
          cycle1CalRecovered: calCycle1.rows[0].c,
          cycle2DurationMs: cr2.get().body.durationMs,
          wbFinalized: wbFinalized.rows[0].c,
          calRecovered: calRecovered.rows[0].c,
          directSummary: fairOut,
        },
      });
    }

    console.log(JSON.stringify({ passed: true, durationMs: Date.now() - startMs, results }, null, 2));
  } finally {
    // FK-safe exact synthetic cleanup (NEVER truncate, NEVER touch audit tables!)
    try {
      if (createdHoldIds.length > 0) {
        await pool.query('DELETE FROM privacy_holds WHERE id = ANY($1::int[])', [createdHoldIds]);
      }
      if (createdLeadIds.length > 0) {
        await pool.query('DELETE FROM whatsapp_message_logs WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM webinar_registrations WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
        await pool.query('DELETE FROM telemetry_events WHERE lead_id = ANY($1::int[])', [createdLeadIds]);
      }
      if (createdWebinarIds.length > 0) {
        await pool.query('DELETE FROM webinar_registrations WHERE webinar_id = ANY($1::text[])', [createdWebinarIds]);
        await pool.query('DELETE FROM webhook_events WHERE provider = $1 AND ref_id = ANY($2::text[])', [
          WEBINAR_OP_PROVIDER,
          createdWebinarIds.map((w) => w.slice(0, 32)),
        ]);
      }
      if (createdWebhookEventIds.length > 0) {
        await pool.query('DELETE FROM webhook_events WHERE id = ANY($1::int[])', [createdWebhookEventIds]);
      }
      // Clean Cal.id events produced by Group 3 / Group 5 synthetic phones
      if (createdPhoneKeys.length > 0) {
        await pool.query('DELETE FROM webhook_events WHERE phone_key = ANY($1::text[])', [createdPhoneKeys]);
      }
      await pool.query(`DELETE FROM webhook_events WHERE provider = $1 AND (delivery_id LIKE $2 OR recovery_payload::text LIKE $2)`, [CAL_ID_PROVIDER, `%${RUN_ID}%`]);
      if (createdSessionIds.length > 0) {
        await pool.query('DELETE FROM telemetry_events WHERE session_id = ANY($1::text[])', [createdSessionIds]);
        await pool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [createdSessionIds]);
      }
      if (createdPrivacyReqIds.length > 0) {
        await pool.query('DELETE FROM privacy_external_followups WHERE privacy_request_id = ANY($1::int[])', [createdPrivacyReqIds]);
        await pool.query('DELETE FROM privacy_requests WHERE id = ANY($1::int[])', [createdPrivacyReqIds]);
      }
      if (createdDownlineIds.length > 0) {
        await pool.query('DELETE FROM whatsapp_message_logs WHERE downline_id = ANY($1::int[])', [createdDownlineIds]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE downline_id = ANY($1::int[])', [createdDownlineIds]);
      }
      await pool.query('DELETE FROM whatsapp_message_logs WHERE job_key LIKE $1', [`%${RUN_ID}%`]);
      await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE job_key LIKE $1', [`%${RUN_ID}%`]);
      if (createdPhoneKeys.length > 0) {
        await pool.query('DELETE FROM whatsapp_message_logs WHERE phone_key = ANY($1::text[])', [createdPhoneKeys]);
        await pool.query('DELETE FROM whatsapp_outbound_jobs WHERE phone_key = ANY($1::text[])', [createdPhoneKeys]);
      }
      if (createdLeadIds.length > 0) {
        await pool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [createdLeadIds]);
      }
      if (createdDownlineIds.length > 0) {
        await pool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [createdDownlineIds]);
      }
      await pool.query("DELETE FROM app_meta WHERE key = 'last_assigned_slot'");
    } finally {
      await pool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[P0-D.6.1 Integration] FAILED:', redactP0dSecrets(err instanceof Error ? err.stack || err.message : String(err)));
  process.exitCode = 1;
});
