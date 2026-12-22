import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { PoolConfig } from 'pg';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import type { QueryRunner } from '../db.ts';
import {
  isSubstantiveTelemetryEngagement,
  updateLatestLeadLastMeaningfulInteractionByPhone,
  updateLeadLastMeaningfulInteraction,
  validateAuthoritativeTimestamp,
} from '../privacyInteraction.ts';
import {
  CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
  PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT,
  PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS,
  PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS,
  PRIVACY_STAGE3A_REQUIRED_FUNCTION,
  PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS,
  PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS,
  PRIVACY_STAGE3A_REQUIRED_TRIGGER,
  PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS,
  PRIVACY_STAGE3A_TABLE_NAMES,
  formatCanonicalEnumCheckDef,
} from '../privacySchemaCheck.ts';
import { PRIVACY_STAGE3A_MIGRATION_SQL } from '../privacyMigration.ts';
import {
  buildReadOnlyRetentionSummary,
  evaluateLeadRetention,
  evaluateMessageLogRetention,
  evaluateNotificationJobRetention,
  evaluateWebhookEventRetention,
  evaluateWebinarRegistrationRetention,
  listRetentionEligibilityForLeads,
  listRetentionEligibilityForMessageLogs,
  listRetentionEligibilityForNotificationJobs,
  listRetentionEligibilityForWebhookEvents,
  listRetentionEligibilityForWebinarRegistrations,
  MS_PER_UTC_DAY,
  type RetentionHoldSummary,
} from '../privacyRetention.ts';
import {
  EXPECTED_STAGING_ENDPOINT_ID_ENV,
  parsePrivacyStagingRunnerMode,
  PRIVACY_STAGE3A_LOCK_TIMEOUT_MS,
  PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV,
  PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS,
  PRODUCTION_DATABASE_ENDPOINT_ID_ENV,
  runPrivacyStage3AStagingValidation,
  validatePrivacyStagingDatabaseEnv,
} from '../privacyStagingRunner.ts';
import type { StagingPoolLike } from '../telegramStagingRunner.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';

const NOW_ISO = '2026-12-22T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

const PROD_SECRET = 'ProdPrivacySecret_999';
const STAGING_SECRET = 'StagingPrivacySecret_111';
const PROD_POOLER_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const PROD_DIRECT_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-branch-01.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_POOLER_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-staging-temp-02-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_DIRECT_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-staging-temp-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const BASE_STAGING_ENV = {
  DATABASE_URL: PROD_POOLER_URL,
  STAGING_DATABASE_URL: STAGING_DIRECT_URL,
  [PRODUCTION_DATABASE_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
  [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-staging-temp-02',
};

function makeMockRes() {
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body as Record<string, unknown>;
    },
  };
}

function makeSignedWaRequest(payload: Record<string, unknown>, secret: string, headers: Record<string, string> = {}) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return {
    body: rawBody,
    headers: {
      'x-notifier-signature': signature,
      ...headers,
    },
  } as unknown as Request;
}

describe('Privacy Stage 3A: meaningful interaction timestamp validation & hooks', () => {
  it('accepts valid UTC/offset timestamps and rejects missing, malformed, ambiguous, past, and future values', () => {
    const validZ = validateAuthoritativeTimestamp('2026-12-22T11:55:00.000Z', NOW_MS);
    assert.equal(validZ.ok, true);
    if (validZ.ok) {
      assert.equal(validZ.iso, '2026-12-22T11:55:00.000Z');
    }

    const validOffset = validateAuthoritativeTimestamp('2026-12-22T17:25:00+05:30', NOW_MS);
    assert.equal(validOffset.ok, true);
    if (validOffset.ok) {
      assert.equal(validOffset.iso, '2026-12-22T11:55:00.000Z');
    }

    assert.deepEqual(validateAuthoritativeTimestamp(null, NOW_MS), { ok: false, reason: 'missing' });
    assert.deepEqual(validateAuthoritativeTimestamp('   ', NOW_MS), { ok: false, reason: 'missing' });
    assert.deepEqual(validateAuthoritativeTimestamp('not-a-date', NOW_MS), { ok: false, reason: 'malformed' });
    assert.deepEqual(validateAuthoritativeTimestamp('2026-02-30T10:00:00Z', NOW_MS), { ok: false, reason: 'malformed' });
    assert.deepEqual(validateAuthoritativeTimestamp('2026-12-22T10:00:00+15:00', NOW_MS), { ok: false, reason: 'malformed' });
    assert.deepEqual(validateAuthoritativeTimestamp('2026-12-22 10:00:00', NOW_MS), { ok: false, reason: 'ambiguous_timezone' });
    assert.deepEqual(validateAuthoritativeTimestamp('2026-12-22T10:00:00', NOW_MS), { ok: false, reason: 'ambiguous_timezone' });
    assert.deepEqual(validateAuthoritativeTimestamp('2019-12-31T23:59:59Z', NOW_MS), { ok: false, reason: 'implausible_past' });
    assert.deepEqual(validateAuthoritativeTimestamp('2026-12-22T12:06:00.000Z', NOW_MS), { ok: false, reason: 'implausible_future' });
    assert.deepEqual(validateAuthoritativeTimestamp(-1000, NOW_MS), { ok: false, reason: 'malformed' });
  });

  it('classifies only verified non-scrubbed substantive telemetry as meaningful engagement', () => {
    assert.equal(isSubstantiveTelemetryEngagement('lpv', 0), false);
    assert.equal(isSubstantiveTelemetryEngagement('milestone_10', 0), false);
    assert.equal(isSubstantiveTelemetryEngagement('cta_unlock', 1), false);
    assert.equal(isSubstantiveTelemetryEngagement('video_start', true), false);
    assert.equal(isSubstantiveTelemetryEngagement('video_start', 0), true);
    assert.equal(isSubstantiveTelemetryEngagement('milestone_25', 0), true);
    assert.equal(isSubstantiveTelemetryEngagement('milestone_75', 0), true);
    assert.equal(isSubstantiveTelemetryEngagement('cta_unlock', 0), true);
    assert.equal(isSubstantiveTelemetryEngagement('booking_click', 0), true);
  });

  it('prevents delayed or replayed events from moving last_meaningful_interaction_at backwards', async () => {
    const store = new Map<number, { phone: string; lastMeaningful: string | null }>();
    store.set(42, { phone: '9876543210', lastMeaningful: '2026-12-10T10:00:00.000Z' });
    store.set(43, { phone: '9811112222', lastMeaningful: null });

    const runner: QueryRunner = {
      async query(text, params = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (/^UPDATE leads SET last_meaningful_interaction_at = GREATEST/i.test(sql)) {
          const id = Number(params[0]);
          const nextIso = String(params[1]);
          const row = store.get(id);
          if (!row) return { rows: [], rowCount: 0 };
          if (row.lastMeaningful && Date.parse(row.lastMeaningful) >= Date.parse(nextIso)) {
            return { rows: [], rowCount: 0 };
          }
          row.lastMeaningful = nextIso;
          return { rows: [{ last_meaningful_interaction_at: nextIso }] as never[], rowCount: 1 };
        }
        if (/^SELECT id FROM leads WHERE id = \$1/i.test(sql)) {
          const id = Number(params[0]);
          return store.has(id)
            ? { rows: [{ id }] as never[], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (/^SELECT id FROM leads WHERE right/i.test(sql)) {
          const phoneKey = String(params[0]);
          for (const [id, row] of [...store.entries()].reverse()) {
            if (row.phone.slice(-10) === phoneKey) {
              return { rows: [{ id }] as never[], rowCount: 1 };
            }
          }
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    // Delayed event (earlier than existing) MUST NOT move timestamp backwards
    const delayed = await updateLeadLastMeaningfulInteraction(
      { leadId: 42, eventAt: '2026-12-01T10:00:00.000Z', source: 'video_start', nowMs: NOW_MS },
      runner
    );
    assert.equal(delayed.updated, false);
    assert.equal(delayed.reason, 'not_newer_than_existing');
    assert.equal(store.get(42)?.lastMeaningful, '2026-12-10T10:00:00.000Z');

    // Equal (replayed) event MUST be a no-op
    const replayed = await updateLeadLastMeaningfulInteraction(
      { leadId: 42, eventAt: '2026-12-10T10:00:00.000Z', source: 'booking_created', nowMs: NOW_MS },
      runner
    );
    assert.equal(replayed.updated, false);
    assert.equal(replayed.reason, 'not_newer_than_existing');

    // Future event MUST be rejected
    const future = await updateLeadLastMeaningfulInteraction(
      { leadId: 42, eventAt: '2026-12-25T10:00:00.000Z', source: 'booking_created', nowMs: NOW_MS },
      runner
    );
    assert.equal(future.updated, false);
    assert.equal(future.reason, 'implausible_future');
    assert.equal(store.get(42)?.lastMeaningful, '2026-12-10T10:00:00.000Z');

    // Newer substantive event moves forward cleanly
    const newer = await updateLeadLastMeaningfulInteraction(
      { leadId: 42, eventAt: '2026-12-15T10:00:00.000Z', source: 'webinar_attended', nowMs: NOW_MS },
      runner
    );
    assert.equal(newer.updated, true);
    assert.equal(store.get(42)?.lastMeaningful, '2026-12-15T10:00:00.000Z');

    // Legacy NULL lead receiving a genuine historical inbound timestamp stores THAT timestamp (never NOW)
    const legacyInbound = await updateLatestLeadLastMeaningfulInteractionByPhone(
      { phoneKey: '9811112222', eventAt: '2026-11-01T08:00:00.000Z', source: 'inbound_whatsapp_enquiry', nowMs: NOW_MS },
      runner
    );
    assert.equal(legacyInbound.updated, true);
    assert.equal(legacyInbound.leadId, 43);
    assert.equal(store.get(43)?.lastMeaningful, '2026-11-01T08:00:00.000Z');
  });

  it('sets last_meaningful_interaction_at on fresh lead registration without shifting existing param indexes', async () => {
    let insertedSql = '';
    let insertedParams: unknown[] = [];

    const mockRunner: QueryRunner = {
      async query(text, params = []) {
        if (/INSERT INTO leads/i.test(text)) {
          insertedSql = text;
          insertedParams = params;
          return { rows: [{ id: 101 }] as never[], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const handler = createLeadCaptureHandler({
      runner: mockRunner,
      findWhatsAppReferralByPhone: async () => null,
      findMatchingSponsorDownline: async () => null,
      recordConsent: async () => ({
        phoneKey: '9876543210',
        effectiveOptIn: true,
        effectiveOptInAt: NOW_ISO,
        consentSource: 'web_lead_form',
        consentVersion: 'v3-2026-12',
        consentText: 'consent',
        effectiveOptOut: false,
        effectiveOptOutAt: null,
        suppressed: false,
        preservedPriorOptOut: false,
      }),
      withTransaction: async (fn) => fn(mockRunner),
      lookupExistingNudgeAnchor: async () => null,
    });

    const req = {
      body: {
        name: 'Test Lead',
        age: 30,
        sex: 'Male',
        location: 'Mumbai',
        phone: '9876543210',
        whatsapp_opt_in: true,
      },
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/120' },
    } as unknown as Request;
    const res = makeMockRes();

    await handler(req, res.res);
    assert.equal(res.statusCode, 201);
    assert.match(insertedSql, /last_meaningful_interaction_at/);
    assert.match(insertedSql, /\$29::timestamptz/);
    assert.equal(insertedParams.length, 29);
    // submitted_at === params[18] === params[28] (last_meaningful_interaction_at)
    assert.equal(insertedParams[28], insertedParams[18]);
    assert.equal(insertedParams[28], res.body.submitted_at);
  });

  it('records meaningful interaction on genuine inbound WA enquiry only (never STOP, contact.updated, or missing timestamp)', async () => {
    const recorded: Array<{ phoneKey: string; eventAt: unknown; source: string }> = [];
    const seenDeliveries = new Set<string>();
    const secret = 'wa_test_secret_12345';

    const handler = createWaNotifierWebhookHandler({
      getWebhookSecret: () => secret,
      getNowMs: () => NOW_MS,
      claimEvent: async ({ deliveryId }) => {
        if (seenDeliveries.has(deliveryId)) return { claimed: false, existingStatus: 'processed' };
        seenDeliveries.add(deliveryId);
        return { claimed: true, id: seenDeliveries.size };
      },
      claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'd1' }),
      acquireDispatchFence: async () => true,
      updateEventStatus: async () => true,
      upsertWhatsAppReferral: async () => true,
      findWhatsAppReferralByPhone: async () => null,
      recordOptOut: async () => true,
      clearOptOut: async () => true,
      suppressPendingJobs: async () => 0,
      syncContactSubscription: async () => ({
        phoneKey: '9876543210',
        optedOutRecorded: false,
        reactivationBlocked: false,
      }),
      sendWhatsAppNotification: async (req) => ({
        ok: true,
        accepted: true,
        providerAccepted: true,
        messageDelivered: null,
        deliveryConfirmed: false,
        provider: 'wanotifier' as const,
        workflow: req.workflow,
        recipientPhone: req.destinationPhone,
        providerResponse: null,
        errorCategory: null,
        state: 'accepted' as const,
        retryable: false,
        reconciliationRequired: false,
        errorCode: null,
        errorMessage: null,
        httpStatus: 200,
        providerMessageId: 'wm_1',
        attempts: 1,
      }),
      recordMeaningfulInteractionByPhone: async (input) => {
        recorded.push({ phoneKey: input.phoneKey, eventAt: input.eventAt, source: input.source });
      },
    });

    // 1. contact.updated MUST NOT record meaningful interaction
    const contactRes = makeMockRes();
    await handler(
      makeSignedWaRequest(
        {
          event: 'contact.updated',
          data: { contact: { whatsapp_number: '919876543210', status: 'subscribed' } },
        },
        secret,
        { 'x-notifier-event': 'contact.updated', 'x-notifier-delivery-id': 'del-contact-1' }
      ),
      contactRes.res
    );
    assert.equal(recorded.length, 0);

    // 2. Inbound STOP MUST NOT extend retention
    const stopRes = makeMockRes();
    await handler(
      makeSignedWaRequest(
        {
          event: 'message.received',
          data: {
            contact: { whatsapp_number: '919876543210' },
            message: { id: 'm-stop', body: 'STOP', created_datetime: '2026-12-22T11:50:00Z' },
          },
        },
        secret,
        { 'x-notifier-event': 'message.received', 'x-notifier-delivery-id': 'del-stop-1' }
      ),
      stopRes.res
    );
    assert.equal(recorded.length, 0);

    // 3. Inbound enquiry WITHOUT authoritative timestamp MUST NOT extend retention
    const noTsRes = makeMockRes();
    await handler(
      makeSignedWaRequest(
        {
          event: 'message.received',
          data: {
            contact: { whatsapp_number: '919876543210' },
            message: { id: 'm-nots', body: 'Hi [Ref:DL01]' },
          },
        },
        secret,
        { 'x-notifier-event': 'message.received', 'x-notifier-delivery-id': 'del-nots-1' }
      ),
      noTsRes.res
    );
    assert.equal(recorded.length, 0);

    // 4. Genuine inbound enquiry WITH authoritative timestamp records exact timestamp
    const enquiryReq = makeSignedWaRequest(
      {
        event: 'message.received',
        data: {
          contact: { whatsapp_number: '919876543210' },
          message: { id: 'm-ok', body: 'Info please [Ref:DL01]', created_datetime: '2026-12-22T11:40:00Z' },
        },
      },
      secret,
      { 'x-notifier-event': 'message.received', 'x-notifier-delivery-id': 'del-ok-1' }
    );
    const enquiryRes = makeMockRes();
    await handler(enquiryReq, enquiryRes.res);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0], {
      phoneKey: '9876543210',
      eventAt: '2026-12-22T11:40:00.000Z',
      source: 'inbound_whatsapp_enquiry',
    });

    // 5. Replayed webhook delivery is deduplicated and does NOT record again
    const replayRes = makeMockRes();
    await handler(enquiryReq, replayRes.res);
    assert.equal(replayRes.body.duplicate, true);
    assert.equal(recorded.length, 1);
  });
});

describe('Privacy Stage 3A: read-only retention eligibility boundaries & exceptions', () => {
  it('enforces exact 90-day boundary for inactive Leads, webinars, logs, and terminal jobs', () => {
    const exact90dAgo = new Date(NOW_MS - 90 * MS_PER_UTC_DAY).toISOString();
    const justUnder90dAgo = new Date(NOW_MS - 90 * MS_PER_UTC_DAY + 1).toISOString();

    // Inactive Lead
    const leadUnder = evaluateLeadRetention(
      { id: 1, lastMeaningfulInteractionAt: justUnder90dAgo, relationshipActive: false },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(leadUnder.classification, 'not_yet_eligible');
    assert.deepEqual(leadUnder.reasons, ['RETENTION_PERIOD_NOT_ELAPSED']);
    assert.equal(leadUnder.autoDeleteAuthorized, false);

    const leadExact = evaluateLeadRetention(
      { id: 1, lastMeaningfulInteractionAt: exact90dAgo, relationshipActive: false },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(leadExact.classification, 'eligible_for_admin_review');
    assert.deepEqual(leadExact.reasons, ['RETENTION_PERIOD_ELAPSED']);
    assert.equal(leadExact.relevantDates.daysElapsed, 90);
    assert.equal(leadExact.relevantDates.eligibleAtIso, NOW_ISO);

    // Webinar Registration
    assert.equal(
      evaluateWebinarRegistrationRetention(
        { id: 2, webinarStartUtc: justUnder90dAgo, status: 'confirmed' },
        { assessedAtMs: NOW_MS }
      ).classification,
      'not_yet_eligible'
    );
    assert.equal(
      evaluateWebinarRegistrationRetention(
        { id: 2, webinarStartUtc: exact90dAgo, status: 'confirmed' },
        { assessedAtMs: NOW_MS }
      ).classification,
      'eligible_for_admin_review'
    );

    // Message Log
    assert.equal(
      evaluateMessageLogRetention(
        { id: 3, status: 'accepted', updatedAt: justUnder90dAgo, createdAt: exact90dAgo },
        { assessedAtMs: NOW_MS }
      ).classification,
      'not_yet_eligible'
    );
    assert.equal(
      evaluateMessageLogRetention(
        { id: 3, status: 'accepted', reconciledAt: exact90dAgo, createdAt: exact90dAgo },
        { assessedAtMs: NOW_MS }
      ).classification,
      'eligible_for_admin_review'
    );

    // Terminal Notification Job
    for (const status of ['accepted', 'dead_letter', 'cancelled', 'suppressed', 'blocked_provider_unavailable']) {
      assert.equal(
        evaluateNotificationJobRetention(
          { id: 4, status, updatedAt: justUnder90dAgo },
          { assessedAtMs: NOW_MS }
        ).classification,
        'not_yet_eligible'
      );
      assert.equal(
        evaluateNotificationJobRetention(
          { id: 4, status, updatedAt: exact90dAgo },
          { assessedAtMs: NOW_MS }
        ).classification,
        'eligible_for_admin_review'
      );
    }
  });

  it('enforces exact 30-day boundary for resolved raw webhook payloads and excludes unresolved/dedup rows', () => {
    const exact30dAgo = new Date(NOW_MS - 30 * MS_PER_UTC_DAY).toISOString();
    const justUnder30dAgo = new Date(NOW_MS - 30 * MS_PER_UTC_DAY + 1).toISOString();

    assert.equal(
      evaluateWebhookEventRetention(
        { id: 10, eventType: 'message.received', status: 'processed', processedAt: justUnder30dAgo },
        { assessedAtMs: NOW_MS }
      ).classification,
      'not_yet_eligible'
    );
    assert.equal(
      evaluateWebhookEventRetention(
        { id: 10, eventType: 'message.received', status: 'processed', processedAt: exact30dAgo },
        { assessedAtMs: NOW_MS }
      ).classification,
      'eligible_for_admin_review'
    );

    // Non-PII dedup anchor MUST be protected
    const dedup = evaluateWebhookEventRetention(
      { id: 11, eventType: 'message.received.dedup', status: 'processed', processedAt: exact30dAgo },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(dedup.classification, 'protected_exception');
    assert.ok(dedup.reasons.includes('DEDUP_ANCHOR_REQUIRED'));

    // Unresolved status & dispatch fences MUST be protected
    const failed = evaluateWebhookEventRetention(
      { id: 12, eventType: 'message.received', status: 'failed', processedAt: exact30dAgo },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(failed.classification, 'protected_exception');
    assert.ok(failed.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'));

    const fenced = evaluateWebhookEventRetention(
      {
        id: 13,
        eventType: 'message.received',
        status: 'processed',
        processedAt: exact30dAgo,
        recoveryPayload: { dispatchState: 'dispatch_started' },
      },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(fenced.classification, 'protected_exception');
    assert.ok(fenced.reasons.includes('UNRESOLVED_DISPATCH_FENCE'));

    const uncertain = evaluateWebhookEventRetention(
      {
        id: 14,
        eventType: 'message.received',
        status: 'processed',
        processedAt: exact30dAgo,
        recoveryPayload: { dispatchState: 'uncertain_manual_review' },
      },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(uncertain.classification, 'protected_exception');
    assert.ok(uncertain.reasons.includes('UNCERTAIN_DISPATCH_RECONCILIATION'));
  });

  it('routes missing, ambiguous, and malformed timestamps to manual_review_required', () => {
    const legacyLead = evaluateLeadRetention(
      { id: 20, lastMeaningfulInteractionAt: null, relationshipActive: false },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(legacyLead.classification, 'manual_review_required');
    assert.ok(legacyLead.reasons.includes('MISSING_LAST_MEANINGFUL_INTERACTION'));

    const ambiguousWebhook = evaluateWebhookEventRetention(
      { id: 21, eventType: 'contact.updated', status: 'processed', processedAt: '2026-01-01 10:00:00' },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(ambiguousWebhook.classification, 'manual_review_required');
    assert.ok(ambiguousWebhook.reasons.includes('AMBIGUOUS_TIMESTAMP'));

    const missingWebinarStart = evaluateWebinarRegistrationRetention(
      { id: 22, webinarStartUtc: null, status: 'cancelled', cancelledAt: '2026-01-01T00:00:00Z' },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(missingWebinarStart.classification, 'manual_review_required');
    assert.ok(missingWebinarStart.reasons.includes('MISSING_EVENT_TIMESTAMP'));
  });

  it('protects active relationships, active bookings, holds, disputes, suppression, and non-terminal jobs', () => {
    const oldIso = new Date(NOW_MS - 120 * MS_PER_UTC_DAY).toISOString();

    const activeRel = evaluateLeadRetention(
      { id: 30, lastMeaningfulInteractionAt: oldIso, relationshipActive: true },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(activeRel.classification, 'protected_exception');
    assert.ok(activeRel.reasons.includes('ACTIVE_RELATIONSHIP'));

    const activeBooking = evaluateLeadRetention(
      { id: 31, lastMeaningfulInteractionAt: oldIso, relationshipActive: false, bookingStatus: 'booked' },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(activeBooking.classification, 'protected_exception');
    assert.ok(activeBooking.reasons.includes('ACTIVE_OR_UNRESOLVED_BOOKING'));

    const suppressed = evaluateLeadRetention(
      { id: 32, lastMeaningfulInteractionAt: oldIso, relationshipActive: false, hasActiveSuppressionRecord: true },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(suppressed.classification, 'protected_exception');
    assert.ok(suppressed.reasons.includes('MINIMUM_SUPPRESSION_PROTECTED'));

    const holds: RetentionHoldSummary[] = [
      {
        holdRef: 'HOLD-1',
        scopeType: 'lead',
        holdType: 'legal_compliance',
        leadId: 33,
        reasonCode: 'STATUTORY_HOLD',
        expiresAt: null,
      },
      {
        holdRef: 'HOLD-2',
        scopeType: 'lead',
        holdType: 'dispute_complaint',
        leadId: 34,
        reasonCode: 'GRIEVANCE_OPEN',
        expiresAt: new Date(NOW_MS + MS_PER_UTC_DAY).toISOString(),
      },
      {
        holdRef: 'HOLD-EXPIRED',
        scopeType: 'lead',
        holdType: 'legal_compliance',
        leadId: 35,
        reasonCode: 'EXPIRED_HOLD',
        expiresAt: new Date(NOW_MS - 1000).toISOString(),
      },
      {
        holdRef: 'HOLD-CONSENT',
        scopeType: 'lead',
        holdType: 'consent_evidence',
        leadId: 36,
        reasonCode: 'CONSENT_PROOF',
        expiresAt: null,
      },
    ];

    const held = evaluateLeadRetention(
      { id: 33, lastMeaningfulInteractionAt: oldIso, relationshipActive: false },
      { assessedAtMs: NOW_MS, holds }
    );
    assert.equal(held.classification, 'protected_exception');
    assert.ok(held.reasons.includes('COMPLIANCE_HOLD_ACTIVE'));
    assert.deepEqual(held.holdingRefs, ['HOLD-1']);

    const dispute = evaluateLeadRetention(
      { id: 34, lastMeaningfulInteractionAt: oldIso, relationshipActive: false },
      { assessedAtMs: NOW_MS, holds }
    );
    assert.equal(dispute.classification, 'protected_exception');
    assert.ok(dispute.reasons.includes('UNRESOLVED_DISPUTE_OR_COMPLAINT'));

    const expiredHoldLead = evaluateLeadRetention(
      { id: 35, lastMeaningfulInteractionAt: oldIso, relationshipActive: false },
      { assessedAtMs: NOW_MS, holds }
    );
    assert.equal(expiredHoldLead.classification, 'eligible_for_admin_review');

    const consentHoldLead = evaluateLeadRetention(
      { id: 36, lastMeaningfulInteractionAt: oldIso, relationshipActive: false },
      { assessedAtMs: NOW_MS, holds }
    );
    assert.equal(consentHoldLead.classification, 'protected_exception');
    assert.ok(consentHoldLead.reasons.includes('CONSENT_EVIDENCE_REQUIRED'));

    for (const status of ['pending', 'processing', 'failed_retryable', 'uncertain_timeout']) {
      const nonTerminal = evaluateNotificationJobRetention(
        { id: 37, status, updatedAt: oldIso },
        { assessedAtMs: NOW_MS }
      );
      assert.equal(nonTerminal.classification, 'protected_exception');
    }

    const pendingWebinar = evaluateWebinarRegistrationRetention(
      { id: 38, webinarStartUtc: oldIso, status: 'pending_schedule' },
      { assessedAtMs: NOW_MS }
    );
    assert.equal(pendingWebinar.classification, 'protected_exception');
    assert.ok(pendingWebinar.reasons.includes('ACTIVE_OR_PENDING_WEBINAR'));
  });

  it('executes strictly read-only SELECT queries across all retention list and summary services', async () => {
    const executedSql: string[] = [];
    const oldIso = new Date(NOW_MS - 100 * MS_PER_UTC_DAY).toISOString();

    const runner: QueryRunner = {
      async query(text) {
        const sql = text.replace(/\s+/g, ' ').trim();
        executedSql.push(sql);
        assert.match(sql, /^SELECT /i, `Non-SELECT SQL forbidden in read-only service: ${sql}`);
        assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);

        if (/FROM privacy_holds/i.test(sql)) return { rows: [], rowCount: 0 };
        if (/FROM leads l/i.test(sql)) {
          return {
            rows: [
              {
                id: 1,
                last_meaningful_interaction_at: null,
                relationship_active: false,
                booking_status: 'lead',
                appointment_start_at: null,
                booking_cancelled_at: null,
                whatsapp_opt_out: false,
                whatsapp_suppressed: false,
                has_active_suppression: false,
                has_active_webinar: false,
                has_non_terminal_job: false,
                has_uncertain_reconciliation: false,
                has_unresolved_webhook: false,
              },
              {
                id: 2,
                last_meaningful_interaction_at: oldIso,
                relationship_active: false,
                booking_status: 'lead',
                appointment_start_at: null,
                booking_cancelled_at: null,
                whatsapp_opt_out: false,
                whatsapp_suppressed: false,
                has_active_suppression: false,
                has_active_webinar: false,
                has_non_terminal_job: false,
                has_uncertain_reconciliation: false,
                has_unresolved_webhook: false,
              },
            ] as never[],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const [leads, webinars, logs, jobs, webhooks, summary] = await Promise.all([
      listRetentionEligibilityForLeads({ assessedAtMs: NOW_MS }, runner),
      listRetentionEligibilityForWebinarRegistrations({ assessedAtMs: NOW_MS }, runner),
      listRetentionEligibilityForMessageLogs({ assessedAtMs: NOW_MS }, runner),
      listRetentionEligibilityForNotificationJobs({ assessedAtMs: NOW_MS }, runner),
      listRetentionEligibilityForWebhookEvents({ assessedAtMs: NOW_MS }, runner),
      buildReadOnlyRetentionSummary({ assessedAtMs: NOW_MS }, runner),
    ]);

    assert.equal(leads.length, 2);
    assert.equal(leads[0].classification, 'manual_review_required');
    assert.equal(leads[1].classification, 'eligible_for_admin_review');
    assert.equal(webinars.length, 0);
    assert.equal(logs.length, 0);
    assert.equal(jobs.length, 0);
    assert.equal(webhooks.length, 0);
    assert.equal(summary.autoDeleteAuthorized, false);
    assert.equal(summary.categories.inactive_lead.manual_review_required, 1);
    assert.equal(summary.categories.inactive_lead.eligible_for_admin_review, 1);
    assert.ok(executedSql.length > 0);
  });
});

describe('Privacy Stage 3A: migration isolation, timeouts, verification & idempotency', () => {
  function makeMockPool(options: {
    databaseName?: string;
    verified?: boolean;
    throwOnApply?: boolean;
  } = {}) {
    const executedSql: string[] = [];
    let ended = false;
    let released = false;
    let migrated = false;

    const createPool = (_config: PoolConfig): StagingPoolLike => ({
      async connect() {
        return {
          async query(text) {
            const sql = text.replace(/\s+/g, ' ').trim();
            executedSql.push(sql);
            if (/SELECT current_database\(\)/i.test(sql)) {
              return {
                rows: [{ database_name: options.databaseName ?? 'neondb', pg_version: 'PostgreSQL 16 (mock)' }] as never[],
                rowCount: 1,
              };
            }
            if (/FROM information_schema\.tables/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? PRIVACY_STAGE3A_TABLE_NAMES.map((t) => ({ table_name: t }))
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/FROM information_schema\.columns/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? [
                      {
                        column_name: 'last_meaningful_interaction_at',
                        data_type: 'timestamp with time zone',
                        is_nullable: 'YES',
                        column_default: null,
                      },
                      {
                        column_name: 'relationship_active',
                        data_type: 'boolean',
                        is_nullable: 'NO',
                        column_default: 'false',
                      },
                    ]
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/c\.confdeltype::text/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS.map((fk) => ({
                      table_name: fk.table,
                      source_columns: [fk.column],
                      ref_table_name: fk.refTable,
                      ref_columns: [fk.refColumn],
                      confdeltype: fk.expectedDeleteAction,
                      confupdtype: fk.expectedUpdateAction,
                      condeferrable: fk.expectedDeferrable,
                      convalidated: true,
                    }))
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/FROM pg_index i/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS.map((spec) => ({
                      index_name: spec.name,
                      index_schema: 'public',
                      table_schema: 'public',
                      table_name: spec.table,
                      access_method: spec.accessMethod,
                      indisvalid: true,
                      indisready: true,
                      indislive: true,
                      indisunique: spec.isUnique,
                      indnatts: spec.keys.length,
                      indnkeyatts: spec.keys.length,
                      key_columns: [...spec.keys],
                      predicate: spec.predicate,
                    }))
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/c\.contype = 'u'/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS.map((u, idx) => ({
                      conname: `uq_${idx}`,
                      table_name: u.table,
                      columns: [...u.columns],
                      convalidated: true,
                      indisvalid: true,
                      indisready: true,
                      indislive: true,
                    }))
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/pg_get_constraintdef/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS.map((spec) => ({
                      conname: spec.name ?? `chk_${spec.id}`,
                      table_name: spec.table,
                      convalidated: true,
                      condef: spec.canonicalEnumCheck
                        ? formatCanonicalEnumCheckDef(
                            spec.canonicalEnumCheck.column,
                            spec.canonicalEnumCheck.values
                          )
                        : spec.canonicalExpr!,
                    }))
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/FROM pg_proc p/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? [
                      {
                        proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
                        pronargs: 0,
                        result_type: 'trigger',
                        lang_name: 'plpgsql',
                        prosecdef: false,
                        provolatile: 'v',
                        prosrc: CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
                      },
                    ]
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/FROM pg_trigger/i.test(sql)) {
              const rows =
                options.verified || migrated
                  ? [
                      {
                        trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
                        tgtype: 27,
                        tgenabled: 'O',
                        tgnargs: 0,
                        tgqual: null,
                        tgdeferrable: false,
                        func_name: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
                        func_schema: 'public',
                        func_nargs: 0,
                      },
                    ]
                  : [];
              return { rows: rows as never[], rowCount: rows.length };
            }
            if (/COUNT\(\*\)::int AS null_count/i.test(sql)) {
              return { rows: [{ null_count: 7 }] as never[], rowCount: 1 };
            }
            if (/APPLY_MARKER/i.test(sql)) {
              if (options.throwOnApply) throw new Error(`Failure leaking ${STAGING_SECRET}`);
              migrated = true;
            }
            return { rows: [], rowCount: 0 };
          },
          release() {
            released = true;
          },
        };
      },
      async end() {
        ended = true;
      },
    });

    return {
      createPool,
      executedSql,
      get ended() {
        return ended;
      },
      get released() {
        return released;
      },
    };
  }

  it('enforces direct staging endpoint, no DATABASE_URL fallback, distinctness from prod, and explicit opt-in', () => {
    assert.throws(
      () => validatePrivacyStagingDatabaseEnv({ DATABASE_URL: PROD_POOLER_URL }, 'inspect'),
      /STAGING_DATABASE_URL is missing/
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            STAGING_DATABASE_URL: STAGING_DIRECT_URL,
            [PRODUCTION_DATABASE_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
            [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-staging-temp-02',
          },
          'inspect'
        ),
      /DATABASE_URL is not set/
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            ...BASE_STAGING_ENV,
            STAGING_DATABASE_URL: STAGING_POOLER_URL,
          },
          'inspect'
        ),
      /direct \(non-pooler\)/
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            ...BASE_STAGING_ENV,
            STAGING_DATABASE_URL: PROD_DIRECT_URL,
            [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
          },
          'inspect'
        ),
      /pinned production Neon endpoint ID/
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            ...BASE_STAGING_ENV,
            DATABASE_URL: PROD_DIRECT_URL,
            STAGING_DATABASE_URL: PROD_DIRECT_URL,
          },
          'inspect'
        ),
      /pinned production Neon endpoint ID|identical to DATABASE_URL/
    );
    assert.throws(
      () => validatePrivacyStagingDatabaseEnv(BASE_STAGING_ENV, 'migrate'),
      new RegExp(PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV)
    );
    assert.equal(parsePrivacyStagingRunnerMode(['--mode=inspect']), 'inspect');
    assert.equal(parsePrivacyStagingRunnerMode(['--mode=migrate']), 'migrate');
    assert.equal(parsePrivacyStagingRunnerMode(['--mode=verify']), 'verify');
    assert.throws(() => parsePrivacyStagingRunnerMode([]), /Explicit mode required/);
  });

  it('runs inspect, transactional migrate with lock/statement timeouts, rollback+redaction on failure, and verify', async () => {
    const inspectPool = makeMockPool({ verified: false });
    const inspectRes = await runPrivacyStage3AStagingValidation(
      'inspect',
      BASE_STAGING_ENV,
      { createPool: inspectPool.createPool, logger: { log: () => {}, error: () => {} } }
    );
    assert.equal(inspectRes.mode, 'inspect');
    assert.equal(inspectRes.verification.verified, false);
    assert.equal(inspectPool.released, true);
    assert.equal(inspectPool.ended, true);

    const migratePool = makeMockPool({ verified: false });
    const migrateRes = await runPrivacyStage3AStagingValidation(
      'migrate',
      {
        ...BASE_STAGING_ENV,
        [PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV]: 'true',
      },
      {
        createPool: migratePool.createPool,
        logger: { log: () => {}, error: () => {} },
        applyMigration: async (client) => {
          await client.query('SELECT 1 /* APPLY_MARKER */');
        },
      }
    );
    assert.equal(migrateRes.mode, 'migrate');
    assert.equal(migrateRes.migrated, true);
    assert.equal(migrateRes.verification.verified, true);
    assert.ok(migratePool.executedSql.includes('BEGIN'));
    assert.ok(
      migratePool.executedSql.includes(`SET LOCAL lock_timeout = '${PRIVACY_STAGE3A_LOCK_TIMEOUT_MS}ms'`)
    );
    assert.ok(
      migratePool.executedSql.includes(
        `SET LOCAL statement_timeout = '${PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS}ms'`
      )
    );
    assert.ok(migratePool.executedSql.includes('COMMIT'));

    const failPool = makeMockPool({ verified: false, throwOnApply: true });
    await assert.rejects(
      () =>
        runPrivacyStage3AStagingValidation(
          'migrate',
          {
            ...BASE_STAGING_ENV,
            [PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV]: 'true',
          },
          {
            createPool: failPool.createPool,
            logger: { log: () => {}, error: () => {} },
            applyMigration: async (client) => {
              await client.query('SELECT 1 /* APPLY_MARKER */');
            },
          }
        ),
      (err: Error) => {
        assert.ok(!err.message.includes(STAGING_SECRET), 'Secret leaked in error message');
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      }
    );
    assert.ok(failPool.executedSql.includes('ROLLBACK'));
    assert.equal(failPool.ended, true);

    const verifyPool = makeMockPool({ verified: true });
    const verifyRes = await runPrivacyStage3AStagingValidation(
      'verify',
      BASE_STAGING_ENV,
      { createPool: verifyPool.createPool, logger: { log: () => {}, error: () => {} } }
    );
    assert.equal(verifyRes.mode, 'verify');
    assert.equal(verifyRes.verification.verified, true);
  });

  it('keeps DDL idempotent, append-only audit protected, zero PII duplication, and parity with schema.sql / initDb()', async () => {
    const rootDir = path.resolve(process.cwd());
    const [schemaSql, dbTs, serverTs] = await Promise.all([
      fs.readFile(path.join(rootDir, 'schema.sql'), 'utf8'),
      fs.readFile(path.join(rootDir, 'server/db.ts'), 'utf8'),
      fs.readFile(path.join(rootDir, 'server.ts'), 'utf8'),
    ]);

    // Idempotency guards & no legacy backfill / destructive cascade
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /ADD COLUMN IF NOT EXISTS last_meaningful_interaction_at TIMESTAMPTZ DEFAULT NULL/i);
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /ADD COLUMN IF NOT EXISTS relationship_active BOOLEAN NOT NULL DEFAULT FALSE/i);
    assert.doesNotMatch(PRIVACY_STAGE3A_MIGRATION_SQL, /UPDATE\s+leads\s+SET\s+last_meaningful_interaction_at/i);
    assert.doesNotMatch(PRIVACY_STAGE3A_MIGRATION_SQL, /ON DELETE CASCADE/i);
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /REFERENCES leads\(id\) ON DELETE SET NULL/i);

    // Append-only audit protection & privacy_external_followups FK RESTRICT
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /prevent_privacy_audit_mutation\(\)/);
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /DELETE is forbidden/);
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /immutable columns cannot be modified/);
    assert.match(PRIVACY_STAGE3A_MIGRATION_SQL, /privacy_request_id INTEGER NOT NULL REFERENCES privacy_requests\(id\) ON DELETE RESTRICT/);

    // No duplicated Lead PII columns in privacy foundation tables
    for (const forbiddenCol of ['phone ', 'email ', 'full_name ', 'location ', 'age ']) {
      assert.ok(
        !PRIVACY_STAGE3A_MIGRATION_SQL.includes(`  ${forbiddenCol}`),
        `Unexpected PII column "${forbiddenCol.trim()}" in Stage 3A DDL`
      );
    }

    // Verify schema.sql remains canonical complete schema AND initDb() EXCLUDES Stage 3A DDL (Stage 3A.2)
    for (const col of PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS) {
      assert.ok(schemaSql.includes(col), `schema.sql missing ${col}`);
      assert.equal(dbTs.includes(col), false, `server/db.ts must NOT include implicit Stage 3A column ${col}`);
    }
    for (const tbl of PRIVACY_STAGE3A_TABLE_NAMES) {
      assert.ok(schemaSql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `schema.sql missing ${tbl}`);
    }
    assert.equal(dbTs.includes('PRIVACY_STAGE3A_TABLES_SQL'), false);
    assert.equal(dbTs.includes('PRIVACY_STAGE3A_ALTER_SQL'), false);
    assert.equal(dbTs.includes('PRIVACY_STAGE3A_INDEXES_AND_TRIGGER_SQL'), false);
    assert.equal(dbTs.includes('privacyMigration.ts'), false);
    assert.ok(dbTs.includes('INIT_DB_LOCK_TIMEOUT_MS'));
    assert.ok(dbTs.includes('INIT_DB_STATEMENT_TIMEOUT_MS'));
    assert.ok(schemaSql.includes(PRIVACY_STAGE3A_REQUIRED_TRIGGER));

    // Confirm server.ts runs fail-closed readiness BEFORE initDb() with no env bypass
    const readyCallIdx = serverTs.indexOf('await verifyPrivacyStage3AReadiness();');
    const initCallIdx = serverTs.indexOf('await initDb();');
    assert.ok(readyCallIdx > -1 && initCallIdx > -1 && readyCallIdx < initCallIdx);
    assert.doesNotMatch(serverTs, /AUTO_APPLY_PRIVACY_STAGE3A_DDL|SKIP_PRIVACY_READINESS/);

    // Confirm no new destructive or privacy APIs are mounted via shared admin auth in Stage 3A
    assert.doesNotMatch(serverTs, /\/api\/admin\/privacy/);
  });
});
