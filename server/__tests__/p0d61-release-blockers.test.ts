import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildWebinarOperationKey,
  canonicalizeCalIdEventType,
  classifyBookingReconciliationRow,
  deriveCalIdEventDeliveryId,
  evaluateWebinarOpOwnership,
  isCalIdEventIdentityAmbiguous,
  isMeaningfulEvidenceRef,
  isValidExternalBookingRef,
  sanitizeEvidenceRef,
  type BookingWebhookEventRow,
} from '../bookingOperations.ts';
import { evaluateWebhookEventRetention } from '../privacyRetention.ts';
import { isValidAnalyticsResponse } from '../../src/lib/funnel.ts';

describe('P0-D.6.1 release blocker unit safeguards', () => {
  it('builds one canonical Webinar.gg operation key across all routes and duplicate leads', () => {
    const optA = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 101,
      sessionId: 'sess_1',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_99',
      normalizedEmail: 'Prospect@Example.COM',
    });
    const ldyn = buildWebinarOperationKey({
      routeMode: 'legacy_dynamic',
      leadId: 202,
      sessionId: 'sess_2',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_99',
      normalizedEmail: 'prospect@example.com',
    });
    const lsta = buildWebinarOperationKey({
      routeMode: 'legacy_static',
      leadId: null,
      sessionId: null,
      phoneKey: null,
      webinarId: 'wb_occ_99',
      normalizedEmail: 'prospect@example.com ',
    });
    const diffOcc = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 101,
      sessionId: 'sess_1',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_100',
      normalizedEmail: 'prospect@example.com',
    });
    const samePhoneDiffEmail = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 101,
      sessionId: 'sess_1',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_99',
      normalizedEmail: 'spouse@example.com',
    });

    assert.equal(optA, ldyn);
    assert.equal(ldyn, lsta);
    assert.notEqual(optA, diffOcc);
    assert.notEqual(optA, samePhoneDiffEmail);
    assert.ok(optA.length <= 128);
  });

  it('enforces Webinar.gg ownership conflicts, duplicate journeys, and erased tombstones', () => {
    assert.equal(
      evaluateWebinarOpOwnership({
        existing: { opState: 'completed', leadId: 1, phoneKey: '9876543210', sponsorAttribution: 'DL01' },
        incomingLeadId: 2,
        incomingPhoneKey: '9876543210',
        incomingSponsorAttribution: 'DL02',
      }).kind,
      'duplicate_other_lead'
    );
    assert.equal(
      evaluateWebinarOpOwnership({
        existing: { opState: 'completed', leadId: 1, phoneKey: '9876543210', sponsorAttribution: 'DL01' },
        incomingLeadId: 2,
        incomingPhoneKey: '9999888877',
        incomingSponsorAttribution: 'DL01',
      }).kind,
      'conflict_identity'
    );
    assert.equal(
      evaluateWebinarOpOwnership({
        existing: { opState: 'erased', leadId: null, phoneKey: null, sponsorAttribution: null },
        incomingLeadId: 2,
        incomingPhoneKey: '9876543210',
        incomingSponsorAttribution: 'DL01',
      }).kind,
      'erased'
    );
    assert.equal(
      evaluateWebinarOpOwnership({
        existing: { opState: 'completed', leadId: 1, phoneKey: '9876543210', sponsorAttribution: 'DL01' },
        incomingLeadId: 1,
        incomingPhoneKey: '9876543210',
        incomingSponsorAttribution: 'DL01',
      }).kind,
      'allow_same_owner'
    );
  });

  it('deduplicates Cal.id logical events ignoring nonsemantic headers and createdAt changes', () => {
    assert.equal(canonicalizeCalIdEventType('booking.canceled'), 'BOOKING_CANCELLED');
    assert.equal(canonicalizeCalIdEventType('BOOKING_CANCELLED'), 'BOOKING_CANCELLED');

    const first = deriveCalIdEventDeliveryId({
      normalizedEvent: 'BOOKING_CREATED',
      bookingUid: 'cal_uid_123',
      rescheduleUid: null,
      appointmentStart: '2026-12-30T10:00:00.000Z',
      startRaw: '2026-12-30T15:30:00+05:30',
      providerCreatedAt: '2026-12-26T05:00:00Z',
      providerDeliveryHeader: 'delivery-attempt-1',
      statusRaw: 'ACCEPTED',
    });
    const retryWithDifferentHeaderAndCreatedAt = deriveCalIdEventDeliveryId({
      normalizedEvent: 'BOOKING_CREATED',
      bookingUid: 'cal_uid_123',
      rescheduleUid: null,
      appointmentStart: '2026-12-30T10:00:00.000Z',
      startRaw: '2026-12-30T10:00:00.000Z',
      providerCreatedAt: '2026-12-26T05:07:33.123Z',
      providerDeliveryHeader: 'delivery-attempt-2',
      statusRaw: 'accepted',
    });
    const cancelEvent = deriveCalIdEventDeliveryId({
      normalizedEvent: 'BOOKING_CANCELED',
      bookingUid: 'cal_uid_123',
      rescheduleUid: null,
      appointmentStart: '2026-12-30T10:00:00.000Z',
      startRaw: '2026-12-30T10:00:00.000Z',
      statusRaw: 'CANCELLED',
    });
    const reschedEvent = deriveCalIdEventDeliveryId({
      normalizedEvent: 'BOOKING_RESCHEDULED',
      bookingUid: 'cal_uid_456',
      rescheduleUid: 'cal_uid_123',
      appointmentStart: '2026-12-31T10:00:00.000Z',
      startRaw: '2026-12-31T10:00:00.000Z',
      statusRaw: 'ACCEPTED',
    });

    assert.equal(first, retryWithDifferentHeaderAndCreatedAt);
    assert.notEqual(first, cancelEvent);
    assert.notEqual(first, reschedEvent);
    assert.notEqual(cancelEvent, reschedEvent);

    assert.equal(
      isCalIdEventIdentityAmbiguous({ bookingUid: null, rescheduleUid: null, providerEventId: null }),
      true
    );
    assert.equal(
      isCalIdEventIdentityAmbiguous({ bookingUid: 'uid_1', rescheduleUid: null, providerEventId: null }),
      false
    );
  });

  it('rejects trivial placeholder evidence references and sanitizes URL secrets', () => {
    for (const bad of ['', 'ok', 'YES', 'done', 'confirmed', 'test', 'n/a', 'abc']) {
      assert.equal(isMeaningfulEvidenceRef(bad), false, `expected "${bad}" to be rejected`);
    }
    assert.equal(isMeaningfulEvidenceRef('Webinar.gg roster ticket #402 verified'), true);
    assert.equal(isValidExternalBookingRef('ok'), false);
    assert.equal(isValidExternalBookingRef('occ_abc123'), true);
    assert.equal(
      sanitizeEvidenceRef('https://webinar.gg/r?token=SECRET123&ok=1'),
      'https://webinar.gg/r?token=[REDACTED]&ok=1'
    );
  });

  it('exposes safe permittedActions, plain-English labels, and blocks confirmation when evidence missing', () => {
    const base = (
      provider: string,
      status: BookingWebhookEventRow['status'],
      payload: Record<string, unknown>
    ): BookingWebhookEventRow => ({
      id: 77,
      provider,
      delivery_id: 'd_77',
      event_type: provider === 'webinar_gg_op' ? 'booking.webinar_gg.op' : 'BOOKING_CREATED',
      phone_key: '9876543210',
      ref_id: 'occ_77',
      recovery_payload: { ...payload, pendingJoinToken: 'SUPER_SECRET' },
      status,
      error_details: null,
      attempts: 1,
      received_at: new Date().toISOString(),
      processed_at: null,
    });

    const uncertainEligible = classifyBookingReconciliationRow(
      base('webinar_gg_op', 'failed', {
        opState: 'uncertain_external',
        webinarId: 'occ_77',
        leadId: 10,
        email: 'a@example.com',
        webinarUrl: 'https://webinar.gg/register/occ_77',
      })
    );
    assert.equal(uncertainEligible.summaryBucket, 'needs_attention');
    assert.equal(uncertainEligible.statusLabel, 'External booking needs verification');
    assert.deepEqual(uncertainEligible.permittedActions, [
      'mark_confirmed_with_evidence',
    ]);
    assert.ok(!JSON.stringify(uncertainEligible).includes('SUPER_SECRET'));
    assert.ok(!JSON.stringify(uncertainEligible).includes('a@example.com'));

    const uncertainNoUrl = classifyBookingReconciliationRow(
      base('webinar_gg_op', 'failed', {
        opState: 'uncertain_external',
        webinarId: 'occ_77',
        leadId: 10,
        email: 'a@example.com',
        webinarUrl: '',
      })
    );
    assert.ok(!uncertainNoUrl.permittedActions.includes('mark_confirmed_with_evidence'));
    assert.ok(Boolean(uncertainNoUrl.confirmationBlockedReason));

    const calConflict = classifyBookingReconciliationRow(
      base('cal_id', 'failed', { eventState: 'conflict', bookingUid: 'uid_77' })
    );
    assert.deepEqual(calConflict.permittedActions, ['reevaluate']);

    const erased = classifyBookingReconciliationRow(
      base('webinar_gg_op', 'ignored', { opState: 'erased', redacted: true })
    );
    assert.equal(erased.category, 'erased');
    assert.equal(erased.maskedPhone, '');
    assert.deepEqual(erased.permittedActions, []);
  });

  it('recognizes webinar_gg_op and cal_id unresolved states in retention eligibility', () => {
    const nowMs = Date.parse('2026-12-26T00:00:00.000Z');
    const oldProcessed = '2026-01-01T00:00:00.000Z';

    const wbUncertain = evaluateWebhookEventRetention(
      {
        id: 1,
        eventType: 'booking.webinar_gg.op',
        status: 'failed',
        processedAt: oldProcessed,
        recoveryPayload: { opState: 'uncertain_external' },
      },
      { assessedAtMs: nowMs }
    );
    assert.equal(wbUncertain.classification, 'protected_exception');
    assert.ok(wbUncertain.reasons.includes('UNCERTAIN_DISPATCH_RECONCILIATION'));

    const calAmbig = evaluateWebhookEventRetention(
      {
        id: 2,
        eventType: 'BOOKING_CREATED',
        status: 'failed',
        processedAt: oldProcessed,
        recoveryPayload: { eventState: 'ambiguous' },
      },
      { assessedAtMs: nowMs }
    );
    assert.equal(calAmbig.classification, 'protected_exception');
    assert.ok(calAmbig.reasons.includes('UNCERTAIN_DISPATCH_RECONCILIATION'));

    const erased = evaluateWebhookEventRetention(
      {
        id: 3,
        eventType: 'booking.webinar_gg.op',
        status: 'ignored',
        processedAt: oldProcessed,
        recoveryPayload: { opState: 'erased', redacted: true },
      },
      { assessedAtMs: nowMs }
    );
    assert.equal(erased.classification, 'eligible_for_admin_review');
  });

  it('AdminDashboard includes Booking Reconciliation panel without leaking tokens or raw payloads', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/BookingReconciliationPanel.tsx'),
      'utf8'
    );
    assert.match(panelSrc, /Booking Reconciliation/);
    assert.match(panelSrc, /attestedExternalAcceptance: true/);
    assert.match(panelSrc, /submittingRef\.current/);
    assert.match(panelSrc, /STALE_STATE_CONFLICT/);
    assert.ok(!panelSrc.includes('localStorage'));
    assert.ok(!panelSrc.includes('sessionStorage'));
    assert.ok(!panelSrc.includes('resend_invite'));
    assert.ok(!/action:\s*['"]resend/i.test(panelSrc));
  });

  it('validates Admin Dashboard analytics payloads so incomplete responses cannot crash rendering', () => {
    // Rejects the outdated mock shape missing summary.conversion_rates (show_up_rate)
    assert.equal(
      isValidAnalyticsResponse({
        summary: {
          total_spend_inr: 15000,
          counts: { lpv: 420 },
          rates: { show_rate_pct: 57.1 },
          efficiency_inr: { cpl: 176.5 },
          watch_integrity: { scrubbed_count: 1 },
        },
        campaigns: [],
        filter_options: { utm_sources: [], utm_campaigns: [] },
      }),
      false
    );
    assert.equal(isValidAnalyticsResponse(null), false);
    assert.equal(isValidAnalyticsResponse({}), false);

    // Accepts the real server/analytics.ts AnalyticsResponse shape
    assert.equal(
      isValidAnalyticsResponse({
        generated_at: '2026-12-26T00:00:00.000Z',
        summary: {
          total_spend_inr: 15000,
          counts: { lpv: 10, form_submits: 2, video_starts: 2, cta_unlocks: 1, booking_clicks: 1, bookings: 1, attended: 1, closed: 0 },
          efficiency_inr: { cpl: 7500, cpu: 15000, cpbw: 15000, cpa: 15000 },
          conversion_rates: { form_submit_rate: 20, video_start_rate: 100, threshold_unlock_rate: 50, booking_conversion_rate: 100, e2e_conversion_rate: 10, show_up_rate: 100 },
          retention_curve: [],
          watch_integrity: { median_time_to_unlock_sec: 120, median_video_duration_sec: 130, flagged_scrubbers: 0, scrubber_rate: 0 },
        },
        campaigns: [],
        daily_spend: [],
        daily_spend_trend: [],
        asl_breakdown: { age_brackets: [], city_tiers: [], genders: [], top_cities: [] },
        browser_split: { groups: [], environments: [] },
        downline_outcomes: [],
        filter_options: { utm_sources: [], utm_campaigns: [] },
      }),
      true
    );
  });
});
