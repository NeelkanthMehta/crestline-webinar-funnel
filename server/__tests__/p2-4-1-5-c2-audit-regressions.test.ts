/**
 * P2.4.1.5.C.2 — Targeted Option C1 Security & Correctness Audit Regression Tests
 *
 * Uses strictly isolated in-memory mocks and synthetic fixtures.
 * Zero production DB calls, zero live provider calls.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import { createBookingReconciliationResolveHandler } from '../bookingAdmin.ts';
import { createCalIdWebhookHandler } from '../bookingEndpoints.ts';
import { PERMANENT_CAL_ID_FAILURE_CODES } from '../bookingOperations.ts';
import {
  evaluateIntentExpiryForWebhook,
  extractCalIdEventTypeId,
  generateCalIdBookingRef,
} from '../calIdCorrelation.ts';
import { verifyCalIdCorrelationSchema, type QueryRunner } from '../db.ts';
import { extractLeadBookingAuthToken, issueLeadBookingAuthToken } from '../leadAuth.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { scanResidualPiiForLead } from '../privacyManualErasure.ts';
import {
  evaluateCalIdBookingRetention,
  evaluateCalIdIntentRetention,
  MS_PER_UTC_DAY,
} from '../privacyRetention.ts';

const TEST_SESSION_SECRET = 'test_session_secret_for_c2_audit_regressions_2026';
const TEST_WEBHOOK_SECRET = 'test_webhook_secret_for_c2_audit_regressions';
const TEST_ENV: Record<string, string | undefined> = {
  NODE_ENV: 'test',
  SESSION_SECRET: TEST_SESSION_SECRET,
  CAL_ID_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

function invokeHandler(
  handler: (req: Request, res: Response) => Promise<void>,
  opts: {
    headers?: Record<string, string>;
    params?: Record<string, string>;
    body?: unknown;
    rawBody?: Buffer;
  }
) {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const setHeaders: Record<string, string> = {};
  const req = {
    headers: opts.headers ?? {},
    query: {},
    params: opts.params ?? {},
    body: opts.body ?? {},
    rawBody: opts.rawBody,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
  const res = {
    setHeader(k: string, v: string) {
      setHeaders[k.toLowerCase()] = v;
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
  return handler(req, res).then(() => ({ status: statusCode, json: jsonBody, headers: setHeaders }));
}

describe('P2.4.1.5.C.2 Section 1: Lead authorisation trust boundary', () => {
  it('accepts booking_auth_token strictly from Authorization Bearer header (rejects body fallback)', () => {
    const tok = issueLeadBookingAuthToken(
      { leadId: 10, sessionId: 'fs_valid_sess_10' },
      { env: TEST_ENV }
    );
    const fromBodyOnly = {
      headers: {},
      body: { booking_auth_token: tok },
    } as unknown as Request;
    assert.equal(extractLeadBookingAuthToken(fromBodyOnly), null);

    const fromHeader = {
      headers: { authorization: `Bearer ${tok}` },
      body: {},
    } as unknown as Request;
    assert.equal(extractLeadBookingAuthToken(fromHeader), tok);
  });

  it('refuses to re-mint booking_auth_token on sponsor conflict, mismatched sid cookie, or active booking', async () => {
    const existingLead = {
      id: 77,
      email: 'lead@example.com',
      ref_id: 'RAJIV',
      sponsor_id: 'RAJIV',
      referral_phone: null,
      assigned_downline_id: 1,
      assignment_source: 'sponsor_lock',
      assigned_sponsor_code: 'RAJIV',
      booking_status: 'lead',
      created_at: new Date().toISOString(),
      nudge_anchor_at: new Date().toISOString(),
      nudge_cancelled_at: null,
      booking_cancelled_at: null,
      whatsapp_opt_in: true,
      whatsapp_opt_in_at: new Date().toISOString(),
      whatsapp_consent_source: 'form',
      whatsapp_consent_version: 'v1',
      whatsapp_consent_text: 'text',
      whatsapp_opt_out: false,
      whatsapp_opt_out_at: null,
      whatsapp_suppressed: false,
      has_active_booking: false,
    };

    const handler = createLeadCaptureHandler({
      findWhatsAppReferralByPhone: async () => null,
      findMatchingSponsorDownline: async () => null,
      getEnv: () => TEST_ENV,
      recordConsent: async () => ({
        phoneKey: '9876543210',
        effectiveOptIn: true,
        effectiveOptInAt: new Date().toISOString(),
        consentSource: 'form',
        consentVersion: 'v1',
        consentText: 'text',
        effectiveOptOut: false,
        effectiveOptOutAt: null,
        suppressed: false,
        preservedPriorOptOut: false,
      }),
      withTransaction: async (fn) => {
        const client: QueryRunner = {
          async query<T extends Record<string, unknown>>(sql: string) {
            if (/FROM leads l/i.test(sql) && /WHERE l\.session_id/i.test(sql)) {
              return { rows: [existingLead] as unknown as T[], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
        };
        return fn(client);
      },
    });

    // 1. Conflicting sponsor attribution on reused session+phone -> NO token re-minted
    const rConflict = await invokeHandler(handler, {
      body: {
        session_id: 'fs_victim_sess_77',
        full_name: 'Test Prospect',
        age: 28,
        gender: 'Male',
        city: 'Mumbai',
        phone: '9876543210',
        sponsor_id: 'OTHERDL',
        whatsapp_opt_in: true,
      },
    });
    assert.equal(rConflict.status, 200);
    assert.equal(rConflict.json.deduplicated, true);
    assert.equal(rConflict.json.sponsor_conflict, true);
    assert.equal(rConflict.json.booking_auth_token, undefined);

    // 2. Mismatched cwf_lead_sid cookie -> NO token re-minted
    const otherSidHash = crypto
      .createHash('sha256')
      .update('fs_attacker_other_sess', 'utf8')
      .digest('hex')
      .slice(0, 32);
    const rCookie = await invokeHandler(handler, {
      headers: { cookie: `cwf_lead_sid=${otherSidHash}` },
      body: {
        session_id: 'fs_victim_sess_77',
        full_name: 'Test Prospect',
        age: 28,
        gender: 'Male',
        city: 'Mumbai',
        phone: '9876543210',
        whatsapp_opt_in: true,
      },
    });
    assert.equal(rCookie.status, 200);
    assert.equal(rCookie.json.deduplicated, true);
    assert.equal(rCookie.json.booking_auth_token, undefined);

    // 3. Active booking already exists -> NO token re-minted
    existingLead.has_active_booking = true;
    const rActive = await invokeHandler(handler, {
      body: {
        session_id: 'fs_victim_sess_77',
        full_name: 'Test Prospect',
        age: 28,
        gender: 'Male',
        city: 'Mumbai',
        phone: '9876543210',
        whatsapp_opt_in: true,
      },
    });
    assert.equal(rActive.status, 200);
    assert.equal(rActive.json.active_booking_exists, true);
    assert.equal(rActive.json.booking_auth_token, undefined);

    // 4. Documented residual boundary: matching session_id + phone without cookie or conflict
    //    reuses the journey and returns a capability token (no OTP in architecture).
    existingLead.has_active_booking = false;
    const rLegit = await invokeHandler(handler, {
      body: {
        session_id: 'fs_victim_sess_77',
        full_name: 'Test Prospect',
        age: 28,
        gender: 'Male',
        city: 'Mumbai',
        phone: '9876543210',
        whatsapp_opt_in: true,
      },
    });
    assert.equal(rLegit.status, 200);
    assert.equal(typeof rLegit.json.booking_auth_token, 'string');
  });
});

describe('P2.4.1.5.C.2 Section 2 & 3: Expiry timing & eventTypeId checks', () => {
  const created = '2026-12-30T10:00:00.000Z';
  const expires = '2026-12-30T12:00:00.000Z';

  it('handles delayed webhooks conservatively using authenticated provider createdAt', () => {
    // Valid creation before expiry, webhook delivered 15m after expiry
    const delayedValid = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T11:55:00.000Z',
      receivedAtIso: '2026-12-30T12:15:00.000Z',
    });
    assert.equal(delayedValid.expired, false);
    assert.equal(delayedValid.evaluatedBy, 'provider_created_at');

    // Booking created after expiry -> rejected
    const afterExpiry = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T12:05:00.000Z',
      receivedAtIso: '2026-12-30T12:15:00.000Z',
    });
    assert.equal(afterExpiry.expired, true);

    // Missing/malformed/no-timezone timestamp after expiry -> rejected conservatively
    const malformed = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T11:55:00',
      receivedAtIso: '2026-12-30T12:15:00.000Z',
    });
    assert.equal(malformed.expired, true);
    assert.equal(malformed.providerTimestampRejectedReason, 'missing_or_malformed');

    // Future clock skew (> 5m past receipt) -> rejected
    const futureSkew = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T12:30:00.000Z',
      receivedAtIso: '2026-12-30T12:15:00.000Z',
    });
    assert.equal(futureSkew.expired, true);
    assert.equal(futureSkew.providerTimestampRejectedReason, 'implausible_future');

    // Pre-intent issuance timestamp -> rejected
    const preIntent = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T09:00:00.000Z',
      receivedAtIso: '2026-12-30T12:15:00.000Z',
    });
    assert.equal(preIntent.expired, true);
    assert.equal(preIntent.providerTimestampRejectedReason, 'before_intent_issuance');

    // Delivery beyond 24h cap -> rejected
    const tooLate = evaluateIntentExpiryForWebhook({
      intentStatus: 'active',
      intentCreatedAt: created,
      intentExpiresAt: expires,
      providerCreatedAt: '2026-12-30T11:55:00.000Z',
      receivedAtIso: '2026-12-31T13:00:00.000Z',
    });
    assert.equal(tooLate.expired, true);
    assert.equal(tooLate.providerTimestampRejectedReason, 'beyond_delivery_grace');
  });

  it('extracts eventTypeId safely and enforces optional CAL_ID_EXPECTED_EVENT_TYPE_ID', async () => {
    assert.equal(extractCalIdEventTypeId({ payload: { eventTypeId: 42 } }), 42);
    assert.equal(extractCalIdEventTypeId({ payload: { eventTypeId: '99' } }), 99);
    assert.equal(extractCalIdEventTypeId({ payload: { eventTypeId: 'abc' } }), null);
    assert.equal(extractCalIdEventTypeId({ payload: { eventTypeId: -1 } }), null);
    assert.equal(extractCalIdEventTypeId({ payload: {} }), null);

    const ref = generateCalIdBookingRef();
    const webhookEvents: Array<Record<string, unknown>> = [];
    const runner: QueryRunner = {
      async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
        if (/pg_try_advisory_xact_lock/i.test(sql)) {
          return { rows: [{ locked: true }] as unknown as T[], rowCount: 1 };
        }
        if (/INSERT INTO webhook_events/i.test(sql)) {
          const rec = {
            id: 1,
            provider: 'cal_id',
            delivery_id: String(params[1]),
            event_type: String(params[2]),
            phone_key: params[3],
            ref_id: params[4],
            recovery_payload: JSON.parse(String(params[5])),
            status: 'processing',
            error_details: null,
            attempts: 1,
            received_at: created,
            processed_at: null,
          };
          webhookEvents.push(rec);
          return { rows: [rec] as unknown as T[], rowCount: 1 };
        }
        if (/UPDATE webhook_events/i.test(sql)) {
          return { rows: [{ id: 1 }] as unknown as T[], rowCount: 1 };
        }
        if (/FROM cal_id_booking_intents[\s\S]*WHERE ref_hash = \$1/i.test(sql)) {
          return {
            rows: [
              {
                id: 10,
                ref_hash: ref.refHash,
                ref_hint: ref.refHint,
                lead_id: 101,
                session_id: 'fs_sess_101',
                phone_key: '9876543210',
                assigned_downline_id: 1,
                sponsor_id: 'RAJIV',
                cal_event_link: 'rajivmehta/bopp-meeting',
                status: 'active',
                consumed_booking_uid: null,
                consumed_booking_id: null,
                consumed_at: null,
                revoked_at: null,
                revoke_reason: null,
                expires_at: expires,
                created_at: created,
                updated_at: created,
              },
            ] as unknown as T[],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: runner.query as never,
      withTransactionFn: (async (fn: (c: QueryRunner) => Promise<unknown>) => fn(runner)) as never,
      getNowMs: () => Date.parse('2026-12-30T10:10:00.000Z'),
      getEnv: () => ({ ...TEST_ENV, CAL_ID_EXPECTED_EVENT_TYPE_ID: '12345' }),
    });

    const body = JSON.stringify({
      triggerEvent: 'BOOKING_CREATED',
      createdAt: '2026-12-30T10:09:00.000Z',
      payload: {
        uid: 'wrong_evt_uid',
        bookingId: 500,
        eventTypeId: 99999,
        startTime: '2026-12-31T04:30:00.000Z',
        endTime: '2026-12-31T04:45:00.000Z',
        responses: {
          attendeePhoneNumber: { label: 'Phone', value: '+919876543210', isHidden: false },
          cwf_booking_ref: { label: 'cwf_booking_ref', value: ref.rawRef, isHidden: true },
        },
        userFieldsResponses: {
          cwf_booking_ref: { label: 'cwf_booking_ref', value: ref.rawRef, isHidden: true },
        },
      },
    });
    const rawBody = Buffer.from(body, 'utf8');
    const sig = crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex');

    const res = await invokeHandler(handler, {
      headers: { 'x-cal-signature-256': sig },
      body: JSON.parse(body),
      rawBody,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.reason, 'EVENT_TYPE_MISMATCH');
  });
});

describe('P2.4.1.5.C.2 Section 4, 6, 7 & 9: Admin guard, historical bypass, retention, erasure & schema check', () => {
  it('blocks historical pre-C1 reschedule when a cwf_booking_ref is injected', async () => {
    const ref = generateCalIdBookingRef();
    const runner: QueryRunner = {
      async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
        if (/INSERT INTO webhook_events/i.test(sql)) {
          return {
            rows: [
              {
                id: 2,
                provider: 'cal_id',
                delivery_id: String(params[1]),
                event_type: String(params[2]),
                phone_key: params[3],
                ref_id: params[4],
                recovery_payload: JSON.parse(String(params[5])),
                status: 'processing',
                error_details: null,
                attempts: 1,
                received_at: '2026-12-30T10:10:00.000Z',
                processed_at: null,
              },
            ] as unknown as T[],
            rowCount: 1,
          };
        }
        if (/UPDATE webhook_events/i.test(sql)) return { rows: [{ id: 2 }] as unknown as T[], rowCount: 1 };
        // No cal_id_bookings row (pre-C1 historical)
        return { rows: [], rowCount: 0 };
      },
    };
    const handler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: runner.query as never,
      withTransactionFn: (async (fn: (c: QueryRunner) => Promise<unknown>) => fn(runner)) as never,
      getNowMs: () => Date.parse('2026-12-30T10:10:00.000Z'),
      getEnv: () => TEST_ENV,
    });

    const body = JSON.stringify({
      triggerEvent: 'BOOKING_RESCHEDULED',
      createdAt: '2026-12-30T10:10:00.000Z',
      payload: {
        uid: 'hist_new_uid',
        rescheduleUid: 'hist_old_uid',
        startTime: '2026-12-31T05:00:00.000Z',
        endTime: '2026-12-31T05:15:00.000Z',
        responses: {
          attendeePhoneNumber: { label: 'Phone', value: '+919876543210', isHidden: false },
          cwf_booking_ref: { label: 'cwf_booking_ref', value: ref.rawRef, isHidden: true },
        },
        userFieldsResponses: {
          cwf_booking_ref: { label: 'cwf_booking_ref', value: ref.rawRef, isHidden: true },
        },
      },
    });
    const rawBody = Buffer.from(body, 'utf8');
    const sig = crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex');

    const res = await invokeHandler(handler, {
      headers: { 'x-cal-signature-256': sig },
      body: JSON.parse(body),
      rawBody,
    });
    assert.equal(res.json.reason, 'REF_OWNERSHIP_MISMATCH');
  });

  it('refuses blind requeue_recovery for permanent Option C1 validation failures in admin console', async () => {
    assert.equal(PERMANENT_CAL_ID_FAILURE_CODES.has('MISSING_BOOKING_REF'), true);
    assert.equal(PERMANENT_CAL_ID_FAILURE_CODES.has('MULTI_HOP_RESCHEDULE_REVIEW'), true);

    const handler = createBookingReconciliationResolveHandler({
      queryFn: (async () => ({
        rows: [
          {
            id: 55,
            provider: 'cal_id',
            delivery_id: 'cal:BOOKING_CREATED:u1:abc',
            event_type: 'BOOKING_CREATED',
            phone_key: '9876543210',
            ref_id: 'u1',
            status: 'failed',
            error_details: 'MISSING_BOOKING_REF',
            attempts: 1,
            received_at: '2026-12-30T10:00:00.000Z',
            processed_at: null,
            recovery_payload: {
              kind: 'cal_id_event',
              eventState: 'manual_review',
              reasonCode: 'MISSING_BOOKING_REF',
              updatedAtIso: '2026-12-30T10:00:00.000Z',
            },
          },
        ],
        rowCount: 1,
      })) as never,
    });

    const res = await invokeHandler(handler, {
      params: { id: '55' },
      body: { action: 'requeue_recovery', expectedState: 'manual_review' },
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'PERMANENT_VALIDATION_FAILURE');
  });

  it('enforces Option C1 retention windows for intents and booking lineage', () => {
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const baseIso = new Date(baseMs).toISOString();

    assert.equal(
      evaluateCalIdIntentRetention(
        { id: 1, leadId: 10, status: 'active', expiresAt: baseIso },
        { assessedAtMs: baseMs + 60 * MS_PER_UTC_DAY }
      ).classification,
      'protected_exception'
    );
    assert.equal(
      evaluateCalIdIntentRetention(
        { id: 2, leadId: 10, status: 'consumed', expiresAt: baseIso },
        { assessedAtMs: baseMs + 60 * MS_PER_UTC_DAY }
      ).classification,
      'protected_exception'
    );
    assert.equal(
      evaluateCalIdIntentRetention(
        { id: 3, leadId: 10, status: 'expired', expiresAt: baseIso },
        { assessedAtMs: baseMs + 30 * MS_PER_UTC_DAY - 1 }
      ).classification,
      'not_yet_eligible'
    );
    assert.equal(
      evaluateCalIdIntentRetention(
        { id: 4, leadId: 10, status: 'expired', expiresAt: baseIso },
        { assessedAtMs: baseMs + 30 * MS_PER_UTC_DAY }
      ).classification,
      'eligible_for_admin_review'
    );

    assert.equal(
      evaluateCalIdBookingRetention(
        { id: 1, leadId: 10, status: 'superseded', supersededAt: baseIso, chainHasActiveBooking: true },
        { assessedAtMs: baseMs + 120 * MS_PER_UTC_DAY }
      ).classification,
      'protected_exception'
    );
    assert.equal(
      evaluateCalIdBookingRetention(
        { id: 2, leadId: 10, status: 'cancelled', cancelledAt: baseIso },
        { assessedAtMs: baseMs + 89 * MS_PER_UTC_DAY }
      ).classification,
      'not_yet_eligible'
    );
    assert.equal(
      evaluateCalIdBookingRetention(
        { id: 3, leadId: 10, status: 'cancelled', cancelledAt: baseIso },
        { assessedAtMs: baseMs + 90 * MS_PER_UTC_DAY }
      ).classification,
      'eligible_for_admin_review'
    );
  });

  it('detects residual cal_id_bookings and intents by leadId and phoneKey in scanResidualPiiForLead', async () => {
    const mockRunner: QueryRunner = {
      async query<T extends Record<string, unknown>>(sql: string) {
        if (/FROM cal_id_bookings WHERE lead_id = \$1/i.test(sql)) {
          return { rows: [{ cnt: 1 }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [{ cnt: 0 }] as unknown as T[], rowCount: 1 };
      },
    };
    const findings = await scanResidualPiiForLead(mockRunner, {
      leadId: 101,
      name: 'Alice',
      email: 'alice@example.com',
      sessionId: 'fs_sess_101',
      phoneKey: '9876543210',
      auditEventId: 1,
      privacyRequestId: 1,
      expectSharedPhoneRecordsRemoved: true,
      expectSessionScrubbed: true,
    });
    assert.equal(findings.includes('cal_id_bookings_lead:1'), true);
  });

  it('verifyCalIdCorrelationSchema rejects missing columns, invalid indexes, and missing CHECKs', async () => {
    const makeSchemaRunner = (opts: { missingCol?: string; invalidIdx?: boolean; missingCheck?: boolean }): QueryRunner => ({
      async query<T extends Record<string, unknown>>(sql: string) {
        if (/information_schema\.columns/i.test(sql)) {
          const cols = [
            ['cal_id_booking_intents', 'ref_hash'],
            ['cal_id_booking_intents', 'ref_hint'],
            ['cal_id_booking_intents', 'lead_id'],
            ['cal_id_booking_intents', 'session_id'],
            ['cal_id_booking_intents', 'phone_key'],
            ['cal_id_booking_intents', 'cal_event_link'],
            ['cal_id_booking_intents', 'status'],
            ['cal_id_booking_intents', 'consumed_booking_uid'],
            ['cal_id_booking_intents', 'expires_at'],
            ['cal_id_bookings', 'booking_uid'],
            ['cal_id_bookings', 'cal_booking_id'],
            ['cal_id_bookings', 'lead_id'],
            ['cal_id_bookings', 'intent_id'],
            ['cal_id_bookings', 'ref_hash'],
            ['cal_id_bookings', 'phone_key'],
            ['cal_id_bookings', 'status'],
            ['cal_id_bookings', 'root_booking_uid'],
            ['cal_id_bookings', 'supersedes_booking_uid'],
            ['cal_id_bookings', 'superseded_by_booking_uid'],
            ['cal_id_bookings', 'appointment_start_at'],
            ['cal_id_bookings', 'appointment_end_at'],
            ['cal_id_bookings', 'cancelled_at'],
          ]
            .filter(([t, c]) => `${t}.${c}` !== opts.missingCol)
            .map(([table_name, column_name]) => ({ table_name, column_name }));
          return { rows: cols as unknown as T[], rowCount: cols.length };
        }
        if (/pg_index/i.test(sql)) {
          return {
            rows: [
              { indexname: 'uq_cal_id_intents_consumed_uid', indisvalid: true },
              { indexname: 'uq_cal_id_bookings_active_lead', indisvalid: !opts.invalidIdx },
            ] as unknown as T[],
            rowCount: 2,
          };
        }
        if (/pg_constraint/i.test(sql)) {
          if (opts.missingCheck) return { rows: [], rowCount: 0 };
          return {
            rows: [
              { table_name: 'cal_id_booking_intents', def: "CHECK (ref_hash ~ '^[0-9a-f]{64}$')" },
              { table_name: 'cal_id_booking_intents', def: "CHECK (status IN ('active','consumed','revoked','expired'))" },
              { table_name: 'cal_id_bookings', def: "CHECK (ref_hash IS NULL OR ref_hash ~ '^[0-9a-f]{64}$')" },
              { table_name: 'cal_id_bookings', def: "CHECK (status IN ('active','superseded','cancelled'))" },
            ] as unknown as T[],
            rowCount: 4,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    });

    await assert.doesNotReject(() => verifyCalIdCorrelationSchema(makeSchemaRunner({})));
    await assert.rejects(
      () => verifyCalIdCorrelationSchema(makeSchemaRunner({ missingCol: 'cal_id_bookings.root_booking_uid' })),
      /missing required column cal_id_bookings\.root_booking_uid/i
    );
    await assert.rejects(
      () => verifyCalIdCorrelationSchema(makeSchemaRunner({ invalidIdx: true })),
      /uq_cal_id_bookings_active_lead is INVALID/i
    );
    await assert.rejects(
      () => verifyCalIdCorrelationSchema(makeSchemaRunner({ missingCheck: true })),
      /missing ref_hash CHECK/i
    );
  });
});
