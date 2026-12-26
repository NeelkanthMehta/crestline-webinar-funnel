import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { createBookingReconciliationResolveHandler } from '../server/bookingAdmin.ts';
import {
  buildWebinarOperationKey,
  CAL_ID_PROVIDER,
  claimCalIdEventForProcessing,
  markStaleCalIdEventsForManualReview,
  MAX_BOOKING_EVENT_ATTEMPTS,
  sha256Hex,
  updateCalIdEventOutcome,
  WEBINAR_OP_PROVIDER,
} from '../server/bookingOperations.ts';
import { processPersistedCalIdEvent } from '../server/bookingReconciliation.ts';
import {
  createCalIdWebhookHandler,
  createLegacyWebinarRegisterHandler,
} from '../server/bookingEndpoints.ts';
import { validateAndNormalizeIndianMobile, type QueryRunner } from '../server/db.ts';
import { executeControlledManualLeadErasure } from '../server/privacyManualErasure.ts';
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

/**
 * P0-D.6.3 focused isolated PostgreSQL regression suite covering all 13
 * targeted release blocker corrections.
 *
 * Uses exclusively `.env.p0d.local` (`P0D_TEST_DATABASE_URL`) and enforces
 * explicit write flags + exact preflight/postcleanup baseline checks.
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
  return `p0d63_${RUN_ID}_${tag}_${seq}`;
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P0-D.6.3 safety guard: outbound fetch(${u}) is strictly prohibited.`);
}) as typeof fetch;

const MOCK_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
  CAL_ID_WEBHOOK_SECRET: 'synth_cal_secret_p0d63',
  WEBINAR_GG_TOKEN: 'synth_webinar_token_p0d63',
  APP_URL: 'https://example.invalid',
};

function makeMockReqRes(input: {
  body?: unknown;
  rawBody?: Buffer;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  query?: Record<string, string>;
}) {
  let statusCode = 200;
  let jsonBody: unknown = null;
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
    setHeader() {
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;
  return { req, res, get: () => ({ statusCode, body: (jsonBody || {}) as Record<string, unknown> }) };
}

function assertEq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`ASSERT FAIL [${label}]: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  }
}
function assertTrue(cond: boolean, label: string): void {
  if (!cond) throw new Error(`ASSERT FAIL [${label}]`);
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const url = loadP0dConnectionUrlFromFile(envFilePath);
  const { pool, identity } = createP0dAuthorizedPool(url);

  const createdLeadIds: number[] = [];
  const createdSessionIds: string[] = [];
  const createdDownlineIds: number[] = [];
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
    createdAtIso?: string;
  }): Promise<{ leadId: number; sessionId: string; phoneKey: string }> {
    const sessionId = nextId('sess');
    const pk = validateAndNormalizeIndianMobile(opts.phone);
    if (!pk.valid) throw new Error('bad synth phone');
    createdSessionIds.push(sessionId);
    createdPhoneKeys.push(pk.phoneKey);
    await pool.query(
      `INSERT INTO funnel_sessions (session_id, utm_source, utm_campaign, utm_content, ref_id, created_at)
       VALUES ($1, 'meta', 'p0d63', 'default', 'DIRECT', NOW()::text)`,
      [sessionId]
    );
    const createdAt = opts.createdAtIso ?? new Date().toISOString();
    const res = await pool.query<{ id: number }>(
      `INSERT INTO leads (
        session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
        ref_id, sponsor_id, assigned_downline_id, assignment_source, downline_counted,
        booking_status, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed,
        last_meaningful_interaction_at, created_at
      ) VALUES ($1,$2,30,'25-34','Male','Mumbai','metro',$3,$4,$5,$6,$7,$8,0,'lead',TRUE,FALSE,FALSE,$9::timestamptz,$9::text)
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
        createdAt,
      ]
    );
    const leadId = res.rows[0].id;
    createdLeadIds.push(leadId);
    return { leadId, sessionId, phoneKey: pk.phoneKey };
  }

  async function seedDownline(code: string): Promise<number> {
    const slot = 900 + Math.floor(Math.random() * 10000) + createdDownlineIds.length;
    const p = nextSynthPhone();
    const res = await pool.query<{ id: number }>(
      `INSERT INTO downlines (slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, updated_at)
       VALUES ($1, $2, $3, 'Synth Leader 63', $4, 'Mumbai', TRUE, NOW()::text)
       RETURNING id`,
      [slot, code, `990063${String(slot).padStart(6, '0').slice(-6)}`, p.phone]
    );
    createdDownlineIds.push(res.rows[0].id);
    return res.rows[0].id;
  }

  const results: Array<{ group: string; passed: boolean; details: Record<string, unknown> }> = [];
  const startMs = Date.now();

  try {
    const preReport = await verifyP0dDatabaseBaseline(pool, { phase: 'preflight', identity });
    assertP0dBaselinePassed(preReport);

    const resolveHandler = createBookingReconciliationResolveHandler({
      queryFn: q,
      withTransactionFn: withTx,
      disablePostCommitDispatch: true,
      getEnv: () => MOCK_ENV,
    });

    // =========================================================================
    // C1: Retired administrative closure actions rejected without mutation
    // =========================================================================
    {
      const p = nextSynthPhone();
      const wbId = nextId('wb_retire');
      createdWebinarIds.push(wbId);
      const opIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'failed',1) RETURNING id`,
        [
          WEBINAR_OP_PROVIDER,
          buildWebinarOperationKey({ webinarId: wbId, normalizedEmail: `${nextId('r')}@example.com` }),
          p.phoneKey,
          wbId.slice(0, 32),
          JSON.stringify({ kind: 'webinar_gg_op', opState: 'uncertain_external', webinarId: wbId, updatedAtIso: new Date().toISOString() }),
        ]
      );
      const opId = opIns.rows[0].id;
      createdWebhookEventIds.push(opId);

      for (const retiredAction of ['close_without_confirmation', 'mark_permanent_failed']) {
        const rr = makeMockReqRes({
          params: { id: String(opId) },
          headers: { authorization: 'Bearer tok_retire' },
          body: { action: retiredAction, attestedOutcome: true, evidenceRef: 'Verified absent #901' },
        });
        await resolveHandler(rr.req, rr.res);
        assertEq(rr.get().statusCode, 400, `${retiredAction} -> 400`);
        assertEq(rr.get().body.code, 'ACTION_RETIRED', `${retiredAction} -> ACTION_RETIRED`);
      }

      const after = await pool.query<{ s: string; st: string }>(`SELECT status AS st, recovery_payload->>'opState' AS s FROM webhook_events WHERE id=$1`, [opId]);
      assertEq(after.rows[0].st, 'failed', 'status untouched');
      assertEq(after.rows[0].s, 'uncertain_external', 'opState untouched');
      results.push({ group: 'C1_retired_closure_rejected', passed: true, details: { opId } });
    }

    // =========================================================================
    // C2: Resolved Cal.id records cannot be overwritten & CAS rolls back stale workers
    // =========================================================================
    {
      const p = nextSynthPhone();
      const lead = await seedLead({ name: 'Synth Cas Lead', phone: p.phone, email: `${nextId('cas')}@example.com` });
      const uid = nextId('cal_cas');
      const t1 = '2026-12-26T08:00:00.000Z';
      const evIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'BOOKING_CREATED',$3,$4,$5::jsonb,'failed',1) RETURNING id`,
        [
          CAL_ID_PROVIDER,
          `cal:${uid}`,
          p.phoneKey,
          uid.slice(0, 32),
          JSON.stringify({
            kind: 'cal_id_event',
            eventState: 'unmatched',
            normalizedEvent: 'BOOKING_CREATED',
            bookingUid: uid,
            rescheduleUid: null,
            eventTitle: 'CAS Test',
            appointmentStart: new Date(Date.now() + 86_400_000).toISOString(),
            phoneKey: p.phoneKey,
            updatedAtIso: t1,
          }),
        ]
      );
      const evId = evIns.rows[0].id;
      createdWebhookEventIds.push(evId);

      // Concurrent stale admin requeue vs valid claim
      const claimed = await claimCalIdEventForProcessing(evId, '2026-12-26T08:01:00.000Z', pool, { processingOwner: 'worker_A' });
      assertTrue(claimed, 'worker_A claimed event');

      // Stale worker_B attempt must fail CAS without overwriting
      const staleWrite = await updateCalIdEventOutcome(
        evId,
        {
          status: 'failed',
          eventState: 'unmatched',
          nowIso: '2026-12-26T08:02:00.000Z',
          expectedStatuses: ['processing'],
          expectedStates: ['processing'],
          expectedProcessingOwner: 'worker_B',
        },
        pool
      );
      assertEq(staleWrite, false, 'stale worker_B CAS rejected');

      // Stale admin requeue during processing must return 409
      const rqStale = makeMockReqRes({
        params: { id: String(evId) },
        headers: { authorization: 'Bearer tok_adm_rq' },
        body: { action: 'requeue_recovery', expectedState: 'unmatched', expectedUpdatedAtIso: t1 },
      });
      await resolveHandler(rqStale.req, rqStale.res);
      assertEq(rqStale.get().statusCode, 409, 'stale admin requeue -> 409');

      // Stale worker_B calling processPersistedCalIdEvent must rollback without mutating lead!
      const staleProc = await processPersistedCalIdEvent(
        evId,
        {
          kind: 'cal_id_event',
          eventState: 'processing',
          normalizedEvent: 'BOOKING_CREATED',
          bookingUid: uid,
          rescheduleUid: null,
          eventTitle: 'CAS Test',
          appointmentStart: new Date(Date.now() + 86_400_000).toISOString(),
          startRaw: null,
          joinUrl: null,
          phoneKey: p.phoneKey,
          attendeeNameHint: null,
          attendeeEmailHash: null,
          providerCreatedAt: null,
          matchedLeadId: null,
          manualReconciliation: false,
          reasonCode: null,
          updatedAtIso: t1,
        },
        { queryFn: q, withTransactionFn: withTx, calIdFallbackUrl: 'https://cal.id/synth', processingOwner: 'worker_B' }
      );
      assertEq(staleProc.responseBody.reason, 'STALE_STATE_CONFLICT', 'stale worker_B process rolled back');
      const leadAfterStale = await pool.query<{ s: string }>(`SELECT booking_status AS s FROM leads WHERE id=$1`, [lead.leadId]);
      assertEq(leadAfterStale.rows[0].s, 'lead', 'lead NOT mutated by rolled-back stale worker');

      // Valid worker_A completes cleanly
      const validProc = await processPersistedCalIdEvent(
        evId,
        {
          kind: 'cal_id_event',
          eventState: 'processing',
          normalizedEvent: 'BOOKING_CREATED',
          bookingUid: uid,
          rescheduleUid: null,
          eventTitle: 'CAS Test',
          appointmentStart: new Date(Date.now() + 86_400_000).toISOString(),
          startRaw: null,
          joinUrl: null,
          phoneKey: p.phoneKey,
          attendeeNameHint: null,
          attendeeEmailHash: null,
          providerCreatedAt: null,
          matchedLeadId: null,
          manualReconciliation: false,
          reasonCode: null,
          updatedAtIso: t1,
        },
        { queryFn: q, withTransactionFn: withTx, calIdFallbackUrl: 'https://cal.id/synth', processingOwner: 'worker_A' }
      );
      assertEq(validProc.outcome, 'processed', 'valid worker_A processed');

      // Post-resolution overwrite must FAIL even without expectedProcessingOwner!
      const overwriteResolved = await updateCalIdEventOutcome(
        evId,
        { status: 'failed', eventState: 'manual_review', reasonCode: 'OVERWRITE', nowIso: new Date().toISOString() },
        pool
      );
      assertEq(overwriteResolved, false, 'resolved event cannot be overwritten');

      results.push({ group: 'C2_cal_id_cas_and_no_overwrite', passed: true, details: { evId } });
    }

    // =========================================================================
    // C3: Audit completeness & preservation across requeue + reevaluate + concurrent ops
    // =========================================================================
    {
      const p = nextSynthPhone();
      const uid = nextId('cal_aud');
      const evIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'BOOKING_CREATED',$3,$4,$5::jsonb,'failed',1) RETURNING id`,
        [
          CAL_ID_PROVIDER,
          `cal:${uid}`,
          p.phoneKey,
          uid.slice(0, 32),
          JSON.stringify({
            kind: 'cal_id_event',
            eventState: 'unmatched',
            normalizedEvent: 'BOOKING_CREATED',
            bookingUid: uid,
            rescheduleUid: null,
            eventTitle: 'Audit Test',
            phoneKey: p.phoneKey,
            updatedAtIso: '2026-12-26T08:10:00.000Z',
          }),
        ]
      );
      const evId = evIns.rows[0].id;
      createdWebhookEventIds.push(evId);

      // Step 1: requeue_recovery -> records audit entry #1
      const r1 = makeMockReqRes({
        params: { id: String(evId) },
        headers: { authorization: 'Bearer tok_aud_1' },
        body: { action: 'requeue_recovery', evidenceRef: 'Ticket #6301 requeued' },
      });
      await resolveHandler(r1.req, r1.res);
      assertEq(r1.get().statusCode, 200, 'cal requeue 200');

      // Step 2: create matching lead then reevaluate -> preserves #1 and appends #2
      await seedLead({ name: 'Synth Audit Match', phone: p.phone, email: `${nextId('aud')}@example.com` });
      const r2 = makeMockReqRes({
        params: { id: String(evId) },
        headers: { authorization: 'Bearer tok_aud_2' },
        body: { action: 'reevaluate', evidenceRef: 'Ticket #6302 rechecked' },
      });
      await resolveHandler(r2.req, r2.res);
      assertEq(r2.get().statusCode, 200, 'cal reevaluate 200');

      const rp = (await pool.query<{ rp: { adminAudit?: Array<{ action: string; nextState: string }> } }>(`SELECT recovery_payload AS rp FROM webhook_events WHERE id=$1`, [evId])).rows[0].rp;
      assertEq(rp.adminAudit?.length, 2, 'both admin audit entries preserved');
      assertEq(rp.adminAudit?.[0].action, 'requeue_recovery', 'audit[0] requeue_recovery');
      assertEq(rp.adminAudit?.[1].action, 'reevaluate', 'audit[1] reevaluate');
      assertEq(rp.adminAudit?.[1].nextState, 'processed', 'audit[1] nextState=processed');

      // Concurrent audit-preserving updates on a separate Webinar.gg op (requeue_recovery racing requeue_recovery)
      const pConc = nextSynthPhone();
      const wbConc = nextId('wb_aud_conc');
      createdWebinarIds.push(wbConc);
      const tConc = '2026-12-26T08:15:00.000Z';
      const concIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'failed',1) RETURNING id`,
        [
          WEBINAR_OP_PROVIDER,
          buildWebinarOperationKey({ webinarId: wbConc, normalizedEmail: `${nextId('ac')}@example.com` }),
          pConc.phoneKey,
          wbConc.slice(0, 32),
          JSON.stringify({ kind: 'webinar_gg_op', opState: 'accepted_external', webinarId: wbConc, updatedAtIso: tConc }),
        ]
      );
      const concOpId = concIns.rows[0].id;
      createdWebhookEventIds.push(concOpId);
      const crA = makeMockReqRes({
        params: { id: String(concOpId) },
        headers: { authorization: 'Bearer tok_conc_A' },
        body: { action: 'requeue_recovery', expectedState: 'accepted_external', expectedUpdatedAtIso: tConc, evidenceRef: 'Ticket #6303A requeue' },
      });
      const crB = makeMockReqRes({
        params: { id: String(concOpId) },
        headers: { authorization: 'Bearer tok_conc_B' },
        body: { action: 'requeue_recovery', expectedState: 'accepted_external', expectedUpdatedAtIso: tConc, evidenceRef: 'Ticket #6303B requeue' },
      });
      await Promise.all([resolveHandler(crA.req, crA.res), resolveHandler(crB.req, crB.res)]);
      const concStatuses = [crA.get().statusCode, crB.get().statusCode].sort();
      assertEq(JSON.stringify(concStatuses), JSON.stringify([200, 409]), 'concurrent requeue [200,409]');
      const concRp = (await pool.query<{ rp: { adminAudit?: Array<{ action: string }> } }>(`SELECT recovery_payload AS rp FROM webhook_events WHERE id=$1`, [concOpId])).rows[0].rp;
      assertEq(concRp.adminAudit?.length, 1, 'only winning concurrent requeue audited');

      results.push({ group: 'C3_admin_audit_completeness', passed: true, details: { auditCount: rp.adminAudit?.length, concurrentRequeueStatuses: concStatuses } });
    }

    // =========================================================================
    // C4: Stale Cal.id processing at max attempts no longer blocks erasure;
    //     active processing & privacy holds remain protected (rollback-only tx!)
    // =========================================================================
    {
      const ec = await pool.connect();
      try {
        await ec.query('BEGIN');
        const p = nextSynthPhone();
        const leadSess = nextId('er_sess');
        const leadRes = await ec.query<{ id: number }>(
          `INSERT INTO funnel_sessions (session_id, utm_source, utm_campaign, utm_content, ref_id, created_at)
           VALUES ($1,'meta','p0d63','default','DIRECT',NOW()::text);`,
          [leadSess]
        );
        void leadRes;
        const lIns = await ec.query<{ id: number }>(
          `INSERT INTO leads (session_id, name, age, age_bracket, sex, location, city_tier, phone, email, ref_id, booking_status, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed, last_meaningful_interaction_at, created_at)
           VALUES ($1,'Synth Stale Fence',30,'25-34','Male','Mumbai','metro',$2,$3,'DIRECT','lead',TRUE,FALSE,FALSE,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')
           RETURNING id`,
          [leadSess, p.phone, `${nextId('sf')}@example.com`]
        );
        const leadId = lIns.rows[0].id;
        const prIns = await ec.query<{ id: number }>(
          `INSERT INTO privacy_requests (request_ref, subject_lead_id, request_type, status, identity_verified, notes_sanitized)
           VALUES ($1,$2,'erasure','approved',TRUE,'synth') RETURNING id`,
          [`PR_${RUN_ID}_SF`, leadId]
        );
        const prId = prIns.rows[0].id;

        const runSub = async <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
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

        // Insert Cal.id row stuck in processing at attempts = MAX_BOOKING_EVENT_ATTEMPTS, ACTIVE (just updated)
        const evIns = await ec.query<{ id: number }>(
          `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
           VALUES ($1,$2,'BOOKING_CREATED',$3,'cal_sf',$4::jsonb,'processing',$5) RETURNING id`,
          [
            CAL_ID_PROVIDER,
            `cal_sf_${RUN_ID}`,
            p.phoneKey,
            JSON.stringify({ kind: 'cal_id_event', eventState: 'processing', processingOwner: 'stale_owner_63', matchedLeadId: leadId, updatedAtIso: new Date().toISOString() }),
            MAX_BOOKING_EVENT_ATTEMPTS,
          ]
        );
        const evId = evIns.rows[0].id;

        // Active processing must still block erasure
        const activeBlocked = await runSub((c) =>
          executeControlledManualLeadErasure(c, {
            leadId,
            privacyRequestId: prId,
            actorRef: 'p0d63_test',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(activeBlocked.erased, false, 'active processing blocks erasure');
        assertEq(activeBlocked.blockedReason, 'ACTIVE_DISPATCH_FENCE', 'blockedReason=ACTIVE_DISPATCH_FENCE');

        // Age processing timestamp past 2-minute threshold; sweep must clear fence even at max attempts!
        await ec.query(
          `UPDATE webhook_events SET recovery_payload = recovery_payload || jsonb_build_object('updatedAtIso', (NOW() - INTERVAL '5 minutes')::text) WHERE id=$1`,
          [evId]
        );
        const swept = await markStaleCalIdEventsForManualReview(50, ec);
        assertTrue(swept >= 1, 'stale cal_id at max attempts swept to manual_review');
        const sweptRow = await ec.query<{ st: string; s: string; owner: string | null }>(
          `SELECT status AS st, recovery_payload->>'eventState' AS s, recovery_payload->>'processingOwner' AS owner FROM webhook_events WHERE id=$1`,
          [evId]
        );
        assertEq(sweptRow.rows[0].s, 'manual_review', 'moved to manual_review');
        assertEq(sweptRow.rows[0].owner, null, 'processingOwner cleared');

        // Active privacy hold must still block erasure even after stale fence cleared
        const holdIns = await ec.query<{ id: number }>(
          `INSERT INTO privacy_holds (hold_ref, scope_type, hold_type, lead_id, status, reason_code, placed_by_ref)
           VALUES ($1,'lead','legal_compliance',$2,'active','SYNTH_HOLD','p0d63') RETURNING id`,
          [`HOLD_${RUN_ID}_SF`, leadId]
        );
        const holdBlocked = await runSub((c) =>
          executeControlledManualLeadErasure(c, {
            leadId,
            privacyRequestId: prId,
            actorRef: 'p0d63_test',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(holdBlocked.erased, false, 'privacy hold still blocks erasure');
        assertEq(holdBlocked.blockedReason, 'ACTIVE_PRIVACY_HOLD', 'blockedReason=ACTIVE_PRIVACY_HOLD');

        // Release hold -> erasure succeeds cleanly!
        await ec.query(`UPDATE privacy_holds SET status='released', released_at=NOW(), released_by_ref='p0d63' WHERE id=$1`, [holdIns.rows[0].id]);
        const erased = await runSub((c) =>
          executeControlledManualLeadErasure(c, {
            leadId,
            privacyRequestId: prId,
            actorRef: 'p0d63_test',
            assessedAtMs: Date.now(),
            basis: 'verified_erasure_request',
            identityVerified: true,
          })
        );
        assertEq(erased.erased, true, 'erasure proceeds after stale fence cleared and hold released');

        // Late stale worker must NOT restore erased record
        const restoreAttempt = await updateCalIdEventOutcome(
          evId,
          { status: 'processed', eventState: 'processed', matchedLeadId: leadId, nowIso: new Date().toISOString(), expectedProcessingOwner: 'stale_owner_63' },
          ec
        );
        assertEq(restoreAttempt, false, 'stale worker cannot restore erased event');
      } finally {
        await ec.query('ROLLBACK').catch(() => {});
        ec.release();
      }
      results.push({ group: 'C4_stale_erasure_fence_max_attempts', passed: true, details: { rolledBack: true } });
    }

    // =========================================================================
    // C5: Post-erasure replay partial safeguards (phone-only cancel/resched & pre-lead timestamp)
    // =========================================================================
    {
      const p = nextSynthPhone();
      const newLead = await seedLead({
        name: 'Synth New Journey',
        phone: p.phone,
        email: `${nextId('newj')}@example.com`,
        createdAtIso: '2026-12-26T05:00:00.000Z',
      });
      const calHandler = createCalIdWebhookHandler({
        getWebhookSecret: () => MOCK_ENV.CAL_ID_WEBHOOK_SECRET,
        isProduction: () => true,
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        getEnv: () => MOCK_ENV,
      });

      const oldCancelBody = {
        triggerEvent: 'BOOKING_CANCELLED',
        payload: { uid: nextId('old_cancel'), startTime: '2026-12-30T10:00:00.000Z', responses: { phone: { value: p.phone } } },
      };
      const rc = makeMockReqRes({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: oldCancelBody });
      await calHandler(rc.req, rc.res);
      assertEq(rc.get().body.reason, 'UNVERIFIED_UID_PHONE_ONLY_MATCH', 'phone-only cancel retained in manual_review');
      if (typeof rc.get().body.eventId === 'number') createdWebhookEventIds.push(rc.get().body.eventId as number);

      const oldCreateBody = {
        triggerEvent: 'BOOKING_CREATED',
        createdAt: '2026-12-25T10:00:00.000Z', // strictly before lead createdAt
        payload: { uid: nextId('old_create'), startTime: '2026-12-30T10:00:00.000Z', responses: { phone: { value: p.phone } } },
      };
      const rcr = makeMockReqRes({ headers: { 'x-webhook-secret': MOCK_ENV.CAL_ID_WEBHOOK_SECRET! }, body: oldCreateBody });
      await calHandler(rcr.req, rcr.res);
      assertEq(rcr.get().body.reason, 'PRE_LEAD_EVENT_TIMESTAMP', 'pre-lead timestamp phone-only create retained in manual_review');
      if (typeof rcr.get().body.eventId === 'number') createdWebhookEventIds.push(rcr.get().body.eventId as number);

      const leadRow = await pool.query<{ s: string; c: string | null; uid: string | null }>(`SELECT booking_status AS s, booking_cancelled_at AS c, cal_booking_uid AS uid FROM leads WHERE id=$1`, [newLead.leadId]);
      assertEq(leadRow.rows[0].s, 'lead', 'new lead status untouched');
      assertEq(leadRow.rows[0].c, null, 'new lead booking_cancelled_at untouched');
      assertEq(leadRow.rows[0].uid, null, 'new lead cal_booking_uid untouched');

      results.push({ group: 'C5_post_erasure_replay_partial_guards', passed: true, details: { cancelReason: rc.get().body.reason, createReason: rcr.get().body.reason } });
    }

    // =========================================================================
    // C6: Webinar legacy synthetic email block + cross-route canonical dedup + unlinked ownership
    // =========================================================================
    {
      const p = nextSynthPhone();
      const dlId = await seedDownline(`DL63_${RUN_ID}_W`);
      const lead = await seedLead({ name: 'Synth Web63', phone: p.phone, email: `${nextId('w63')}@example.com`, downlineId: dlId });
      const wbSyn = nextId('wb_syn');
      createdWebinarIds.push(wbSyn);
      await pool.query(
        `INSERT INTO webinar_registrations (lead_id, session_id, webinar_id, webinar_title, webinar_url, email, phone, full_name, status)
         VALUES ($1,$2,$3,'Legacy Syn','https://webinar.gg/legacy',$4,$5,'Synth Web63','confirmed')`,
        [lead.leadId, lead.sessionId, wbSyn, `${p.phoneKey}@crestline-lead.local`, p.phone]
      );

      let extCalls = 0;
      const optA = createRegisterWebinarHandler({
        getToken: () => MOCK_ENV.WEBINAR_GG_TOKEN!,
        queryFn: q,
        withTransactionFn: withTx,
        disablePostCommitDispatch: true,
        fetchImpl: (async () => {
          extCalls += 1;
          throw new Error('must not call external');
        }) as typeof fetch,
      });
      const rSyn = makeMockReqRes({
        body: { leadId: lead.leadId, webinarId: wbSyn, email: `${nextId('newemail')}@example.com` },
      });
      await optA(rSyn.req, rSyn.res);
      assertEq(rSyn.get().statusCode, 409, 'legacy synthetic email blocks new invite');
      assertEq(rSyn.get().body.code, 'LEGACY_SYNTHETIC_EMAIL_REVIEW', 'code=LEGACY_SYNTHETIC_EMAIL_REVIEW');
      assertEq(extCalls, 0, 'zero external calls');

      // Legacy registration route rejects missing email before external call
      const legacyReg = createLegacyWebinarRegisterHandler({
        getToken: () => MOCK_ENV.WEBINAR_GG_TOKEN!,
        getPublicFunnelConfigFn: async () => ({
          CAL_ID_URL: 'https://cal.id/synth',
          WEBINAR_GG_URL: 'https://webinar.gg/synth',
          WEBINAR_GG_SERIES_ID: '',
          WEBINAR_GG_SLOT_1_ID: wbSyn,
          WEBINAR_GG_SLOT_1_LABEL: 'Today 7 PM IST',
          WEBINAR_GG_SLOT_2_ID: '',
          WEBINAR_GG_SLOT_2_LABEL: '',
        }),
        queryFn: q,
        withTransactionFn: withTx,
        inviteWebinarAttendeeFn: async () => {
          extCalls += 1;
          return {};
        },
      });
      const rNoEmail = makeMockReqRes({ body: { slot: 'slot_1', name: 'No Email', phone: nextSynthPhone().phone } });
      await legacyReg(rNoEmail.req, rNoEmail.res);
      assertEq(rNoEmail.get().statusCode, 400, 'missing email -> 400');
      assertEq(rNoEmail.get().body.code, 'EMAIL_REQUIRED', 'code=EMAIL_REQUIRED');
      assertEq(extCalls, 0, 'zero external calls on missing email');

      // Anonymous legacy registration without a matching lead -> 404 LEAD_NOT_FOUND before external call
      const rAnon = makeMockReqRes({ body: { slot: 'slot_1', name: 'Anon Legacy', phone: nextSynthPhone().phone, email: `${nextId('anon')}@example.com` } });
      await legacyReg(rAnon.req, rAnon.res);
      assertEq(rAnon.get().statusCode, 404, 'anonymous legacy -> 404');
      assertEq(rAnon.get().body.code, 'LEAD_NOT_FOUND', 'code=LEAD_NOT_FOUND');
      assertEq(extCalls, 0, 'zero external calls on anonymous legacy');

      // Unlinked legacy op (leadId: null) must NOT confer ownership or credentials
      const wbUnlink = nextId('wb_unlink');
      createdWebinarIds.push(wbUnlink);
      const uEmail = `${nextId('unlink')}@example.com`;
      const uKey = buildWebinarOperationKey({ webinarId: wbUnlink, normalizedEmail: uEmail });
      const uIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'processed',1) RETURNING id`,
        [
          WEBINAR_OP_PROVIDER,
          uKey,
          p.phoneKey,
          wbUnlink.slice(0, 32),
          JSON.stringify({
            kind: 'webinar_gg_op',
            opState: 'completed',
            leadId: null,
            webinarId: wbUnlink,
            phoneKey: p.phoneKey,
            emailHash: sha256Hex(uEmail, 16),
            webinarUrl: 'https://webinar.gg/secret-room?token=SHOULD_NOT_LEAK',
            updatedAtIso: new Date().toISOString(),
          }),
        ]
      );
      createdWebhookEventIds.push(uIns.rows[0].id);

      const rUnlink = makeMockReqRes({
        body: { leadId: lead.leadId, webinarId: wbUnlink, email: uEmail },
      });
      await optA(rUnlink.req, rUnlink.res);
      assertEq(rUnlink.get().statusCode, 409, 'unlinked legacy op returns 409');
      assertEq(rUnlink.get().body.code, 'BOOKING_ALREADY_OWNED', 'code=BOOKING_ALREADY_OWNED');
      assertEq(rUnlink.get().body.joinUrl, null, 'no joinUrl exposed');
      assertTrue(!JSON.stringify(rUnlink.get().body).includes('SHOULD_NOT_LEAK'), 'zero secret leak');

      results.push({ group: 'C6_canonical_identity_and_unlinked_protection', passed: true, details: { extCalls } });
    }

    // =========================================================================
    // C7: Strong webinarId binding for administrator-attested confirmation
    // =========================================================================
    {
      const p = nextSynthPhone();
      const dlId = await seedDownline(`DL63_${RUN_ID}_A`);
      const email = `${nextId('att')}@example.com`;
      const lead = await seedLead({ name: 'Synth Attest63', phone: p.phone, email, downlineId: dlId });
      const wbId = nextId('wb_att');
      createdWebinarIds.push(wbId);
      const opIns = await pool.query<{ id: number }>(
        `INSERT INTO webhook_events (provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts)
         VALUES ($1,$2,'booking.webinar_gg.op',$3,$4,$5::jsonb,'failed',1) RETURNING id`,
        [
          WEBINAR_OP_PROVIDER,
          buildWebinarOperationKey({ webinarId: wbId, normalizedEmail: email }),
          p.phoneKey,
          wbId.slice(0, 32),
          JSON.stringify({
            kind: 'webinar_gg_op',
            routeMode: 'option_a',
            opState: 'uncertain_external',
            operationKey: buildWebinarOperationKey({ webinarId: wbId, normalizedEmail: email }),
            leadId: lead.leadId,
            sessionId: lead.sessionId,
            webinarId: wbId,
            webinarSlot: 'series',
            webinarTitle: 'P0-D.6.3 Attestation',
            webinarStartUtc: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            webinarUrl: `https://webinar.gg/register/${wbId}`,
            email,
            emailHash: sha256Hex(email, 16),
            phoneKey: p.phoneKey,
            fullName: 'Synth Attest63',
            manualReconciliation: true,
            updatedAtIso: new Date().toISOString(),
          }),
        ]
      );
      const opId = opIns.rows[0].id;
      createdWebhookEventIds.push(opId);

      // Missing webinarId -> 400 WEBINAR_ID_REQUIRED
      const rMissingWb = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer tok_att' },
        body: { action: 'mark_confirmed_with_evidence', evidenceRef: 'Webinar.gg roster #630', attestedExternalAcceptance: true },
      });
      await resolveHandler(rMissingWb.req, rMissingWb.res);
      assertEq(rMissingWb.get().statusCode, 400, 'missing webinarId -> 400');
      assertEq(rMissingWb.get().body.code, 'WEBINAR_ID_REQUIRED', 'code=WEBINAR_ID_REQUIRED');

      // Mismatched webinarId -> 409 EXTERNAL_IDENTIFIER_MISMATCH
      const rWrongWb = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer tok_att' },
        body: { action: 'mark_confirmed_with_evidence', webinarId: 'other_occurrence_999', evidenceRef: 'Webinar.gg roster #630', attestedExternalAcceptance: true },
      });
      await resolveHandler(rWrongWb.req, rWrongWb.res);
      assertEq(rWrongWb.get().statusCode, 409, 'wrong webinarId -> 409');
      assertEq(rWrongWb.get().body.code, 'EXTERNAL_IDENTIFIER_MISMATCH', 'code=EXTERNAL_IDENTIFIER_MISMATCH');

      // Valid webinarId WITHOUT optional externalBookingRef -> succeeds as admin_attested with prospectReferenceValidated=false!
      const rValid = makeMockReqRes({
        params: { id: String(opId) },
        headers: { authorization: 'Bearer tok_att' },
        body: { action: 'mark_confirmed_with_evidence', webinarId: wbId, evidenceRef: 'Webinar.gg roster ticket #631 verified', attestedExternalAcceptance: true },
      });
      await resolveHandler(rValid.req, rValid.res);
      assertEq(rValid.get().statusCode, 200, 'valid attestation -> 200');
      assertEq(rValid.get().body.verificationSource, 'admin_attested', 'verificationSource=admin_attested');
      assertEq(rValid.get().body.prospectReferenceValidated, false, 'prospectReferenceValidated=false');
      assertEq(rValid.get().body.externalBookingRef, null, 'did not substitute webinarId into externalBookingRef');

      results.push({ group: 'C7_attestation_binding', passed: true, details: { opId } });
    }

    console.log(JSON.stringify({ passed: true, durationMs: Date.now() - startMs, results }, null, 2));
  } finally {
    try {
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
      if (createdPhoneKeys.length > 0) {
        await pool.query('DELETE FROM webhook_events WHERE phone_key = ANY($1::text[])', [createdPhoneKeys]);
      }
      await pool.query(`DELETE FROM webhook_events WHERE provider = $1 AND (delivery_id LIKE $2 OR recovery_payload::text LIKE $2)`, [CAL_ID_PROVIDER, `%${RUN_ID}%`]);
      if (createdSessionIds.length > 0) {
        await pool.query('DELETE FROM telemetry_events WHERE session_id = ANY($1::text[])', [createdSessionIds]);
        await pool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [createdSessionIds]);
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
      const postReport = await verifyP0dDatabaseBaseline(pool, { phase: 'postcleanup', identity });
      assertP0dBaselinePassed(postReport);
      console.log(`[P0-D.6.3] Postcleanup PASSED: ${postReport.nonAuditEmptyTableCount}/22 empty, ${postReport.verifiedAuditRowCount}/${postReport.expectedAuditRowCount} audit rows verified`);
    } finally {
      await pool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[P0-D.6.3 Integration] FAILED:', redactP0dSecrets(err instanceof Error ? err.stack || err.message : String(err)));
  process.exitCode = 1;
});
