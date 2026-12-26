import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildWebinarOperationKey,
  classifyBookingReconciliationRow,
  deriveCalIdEventDeliveryId,
  isPermanentWebinarHttpStatus,
  maskPhoneKey,
  sanitizeJoinUrlForLog,
  type BookingWebhookEventRow,
} from '../bookingOperations.ts';
import { matchCalIdLeadSafely } from '../bookingReconciliation.ts';
import type { MatchedLeadBookingRow } from '../db.ts';

function makeLeadRow(overrides: Partial<MatchedLeadBookingRow> = {}): MatchedLeadBookingRow {
  return {
    id: 1,
    session_id: 'sess_1',
    name: 'Identical Name',
    phone: '919876543210',
    email: 'lead1@example.com',
    location: 'Mumbai',
    sponsor_id: null,
    referral_phone: null,
    assigned_downline_id: 10,
    assignment_source: 'sponsor_lock',
    downline_counted: 1,
    utm_source: 'direct',
    utm_campaign: 'camp',
    utm_content: 'default',
    ref_id: 'SP1',
    cal_booking_uid: null,
    appointment_start_at: null,
    appointment_join_url: null,
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

describe('P0-D.5.1 booking operations & Cal.id event identity', () => {
  it('derives stable Cal.id delivery IDs for retries without conflating distinct transitions', () => {
    const base = {
      bookingUid: 'cal_uid_abc',
      rescheduleUid: null,
      appointmentStart: '2026-12-30T10:00:00.000Z',
      startRaw: '2026-12-30T10:00:00.000Z',
      providerCreatedAt: '2026-12-26T05:00:00.000Z',
      providerEventId: null,
      providerDeliveryHeader: null,
      statusRaw: 'ACCEPTED',
    };
    const create1 = deriveCalIdEventDeliveryId({ ...base, normalizedEvent: 'BOOKING_CREATED' });
    const createRetry = deriveCalIdEventDeliveryId({ ...base, normalizedEvent: 'BOOKING_CREATED' });
    const resched1 = deriveCalIdEventDeliveryId({
      ...base,
      normalizedEvent: 'BOOKING_RESCHEDULED',
      rescheduleUid: 'cal_uid_abc',
      bookingUid: 'cal_uid_new',
      appointmentStart: '2026-12-31T10:00:00.000Z',
    });
    const cancel1 = deriveCalIdEventDeliveryId({
      ...base,
      normalizedEvent: 'BOOKING_CANCELLED',
      statusRaw: 'CANCELLED',
    });

    assert.equal(create1, createRetry);
    assert.notEqual(create1, resched1);
    assert.notEqual(create1, cancel1);
    assert.notEqual(resched1, cancel1);
    assert.ok(create1.length <= 128);
  });

  it('builds deterministic Webinar.gg operation keys and strips private join tokens', () => {
    const k1 = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 42,
      sessionId: 'sess_abc',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_001',
      normalizedEmail: 'User@Example.COM',
    });
    const k2 = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 42,
      sessionId: 'sess_other',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_001',
      normalizedEmail: 'user@example.com',
    });
    const kDiffOcc = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: 42,
      sessionId: 'sess_abc',
      phoneKey: '9876543210',
      webinarId: 'wb_occ_002',
      normalizedEmail: 'user@example.com',
    });

    assert.equal(k1, k2);
    assert.notEqual(k1, kDiffOcc);
    assert.equal(
      sanitizeJoinUrlForLog('https://webinar.gg/live/123?token=secret123&foo=bar'),
      'https://webinar.gg/live/123?foo=bar'
    );
    assert.equal(maskPhoneKey('9876543210'), '***3210');
    assert.equal(isPermanentWebinarHttpStatus(400), true);
    assert.equal(isPermanentWebinarHttpStatus(422), true);
    assert.equal(isPermanentWebinarHttpStatus(500), false);
    assert.equal(isPermanentWebinarHttpStatus(503), false);
  });

  it('enforces safe Cal.id lead matching hierarchy with zero name-only fallback', async () => {
    const leadA = makeLeadRow({ id: 1, name: 'Rahul Sharma', phone: '919876543210', cal_booking_uid: 'uid_A' });
    const leadB = makeLeadRow({ id: 2, name: 'Rahul Sharma', phone: '919876543211', cal_booking_uid: null });
    const leadDup1 = makeLeadRow({ id: 3, name: 'Dup One', phone: '919999888877' });
    const leadDup2 = makeLeadRow({ id: 4, name: 'Dup Two', phone: '919999888877' });

    const mockQuery = async (sql: string, params?: unknown[]) => {
      if (/WHERE cal_booking_uid = \$1/i.test(sql)) {
        const uid = String(params?.[0] ?? '');
        const rows = [leadA, leadB, leadDup1, leadDup2].filter((l) => l.cal_booking_uid === uid);
        return { rows, rowCount: rows.length };
      }
      if (/right\(regexp_replace\(phone/i.test(sql)) {
        const pk = String(params?.[0] ?? '');
        const rows = [leadA, leadB, leadDup1, leadDup2].filter((l) => l.phone.endsWith(pk));
        return { rows, rowCount: rows.length };
      }
      throw new Error(`Unexpected SQL (must NOT match by name): ${sql}`);
    };

    // Unique verified UID match
    const rUid = await matchCalIdLeadSafely(
      { bookingUid: 'uid_A', rescheduleUid: null, phoneKey: '9876543210' },
      mockQuery as never
    );
    assert.equal(rUid.kind, 'matched');
    if (rUid.kind === 'matched') {
      assert.equal(rUid.lead.id, 1);
      assert.equal(rUid.matchSource, 'booking_uid');
    }

    // Conflicting UID and phone -> conflict
    const rConflict = await matchCalIdLeadSafely(
      { bookingUid: 'uid_A', rescheduleUid: null, phoneKey: '9876543211' },
      mockQuery as never
    );
    assert.equal(rConflict.kind, 'conflict');

    // Valid unambiguous phone match
    const rPhone = await matchCalIdLeadSafely(
      { bookingUid: 'uid_new', rescheduleUid: null, phoneKey: '9876543211' },
      mockQuery as never
    );
    assert.equal(rPhone.kind, 'matched');
    if (rPhone.kind === 'matched') {
      assert.equal(rPhone.lead.id, 2);
      assert.equal(rPhone.matchSource, 'phone');
    }

    // Multiple leads sharing a phone -> ambiguous (never picks first/newest)
    const rAmb = await matchCalIdLeadSafely(
      { bookingUid: null, rescheduleUid: null, phoneKey: '9999888877' },
      mockQuery as never
    );
    assert.equal(rAmb.kind, 'ambiguous');

    // Missing phone and UID -> unmatched (ZERO name-only matching)
    const rMiss = await matchCalIdLeadSafely(
      { bookingUid: null, rescheduleUid: null, phoneKey: null },
      mockQuery as never
    );
    assert.equal(rMiss.kind, 'unmatched');
  });

  it('classifies admin reconciliation rows cleanly without leaking join tokens or raw phones', () => {
    const baseRow = (
      provider: string,
      status: BookingWebhookEventRow['status'],
      payload: Record<string, unknown>
    ): BookingWebhookEventRow => ({
      id: 99,
      provider,
      delivery_id: 'deliv_1',
      event_type: 'test',
      phone_key: '9876543210',
      ref_id: 'ref_1',
      recovery_payload: {
        ...payload,
        pendingJoinToken: 'SECRET_JOIN_TOKEN',
        pendingJoinUrl: 'https://webinar.gg/live/1?token=SECRET_JOIN_TOKEN',
      },
      status,
      error_details: null,
      attempts: 1,
      received_at: new Date().toISOString(),
      processed_at: null,
    });

    const cases: Array<[BookingWebhookEventRow, string]> = [
      [baseRow('webinar_gg_op', 'failed', { opState: 'uncertain_external' }), 'external_outcome_uncertain'],
      [baseRow('webinar_gg_op', 'failed', { opState: 'local_finalization_pending' }), 'external_accepted_local_pending'],
      [baseRow('webinar_gg_op', 'failed', { opState: 'failed_permanent' }), 'permanent_failure'],
      [baseRow('webinar_gg_op', 'processed', { opState: 'completed' }), 'completed_reconciliation'],
      [baseRow('cal_id', 'failed', { eventState: 'conflict' }), 'ambiguous_lead_association'],
      [baseRow('cal_id', 'failed', { eventState: 'failed_retryable' }), 'temporary_processing_failure'],
      [baseRow('cal_id', 'received', { eventState: 'pending' }), 'pending_recovery'],
    ];

    for (const [row, expectedCategory] of cases) {
      const classified = classifyBookingReconciliationRow(row);
      assert.equal(classified.category, expectedCategory);
      assert.equal(classified.maskedPhone, '***3210');
      assert.ok(!JSON.stringify(classified).includes('SECRET_JOIN_TOKEN'));
      assert.ok(!JSON.stringify(classified).includes('9876543210'));
    }
  });

  it('ProspectFunnel.tsx validates positive integer lead_id and guards rapid clicks synchronously before advancing', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/ProspectFunnel.tsx'),
      'utf8'
    );
    assert.match(src, /typeof rawLeadId !== 'number' \|\| !Number\.isInteger\(rawLeadId\) \|\| rawLeadId <= 0/);
    assert.match(src, /submitInFlightRef\.current/);
  });
});
