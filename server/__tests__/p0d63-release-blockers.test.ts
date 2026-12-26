import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import { createBookingReconciliationResolveHandler } from '../bookingAdmin.ts';
import {
  classifyBookingReconciliationRow,
  detectSensitiveEvidenceValue,
  evaluateWebinarOpOwnership,
  type BookingWebhookEventRow,
} from '../bookingOperations.ts';
import { createLegacyWebinarRegisterHandler } from '../bookingEndpoints.ts';

function mockReqRes(body: Record<string, unknown>, id = '1') {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const req = {
    params: { id },
    headers: { authorization: 'Bearer unit_test_token' },
    body,
    query: {},
  } as unknown as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader() {
      return this;
    },
    json(payload: Record<string, unknown>) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;
  return { req, res, get: () => ({ statusCode, body: jsonBody }) };
}

describe('P0-D.6.3 targeted release blocker unit checks', () => {
  it('retires close_without_confirmation and mark_permanent_failed without querying or mutating DB', async () => {
    let queryCalls = 0;
    const handler = createBookingReconciliationResolveHandler({
      queryFn: (async () => {
        queryCalls += 1;
        throw new Error('should not query DB');
      }) as never,
    });

    for (const action of ['close_without_confirmation', 'mark_permanent_failed']) {
      const rr = mockReqRes({
        action,
        attestedOutcome: true,
        evidenceRef: 'Checked Webinar.gg roster #999',
      });
      await handler(rr.req, rr.res);
      assert.equal(rr.get().statusCode, 400);
      assert.equal(rr.get().body.code, 'ACTION_RETIRED');
    }
    assert.equal(queryCalls, 0);
  });

  it('never exposes close_without_confirmation in permittedActions for any record state', () => {
    const cases: Array<{ provider: string; status: BookingWebhookEventRow['status']; payload: Record<string, unknown> }> = [
      {
        provider: 'webinar_gg_op',
        status: 'failed',
        payload: { opState: 'uncertain_external', webinarId: 'wb_1', leadId: 1, email: 'a@example.com', webinarUrl: 'https://webinar.gg/r/1' },
      },
      {
        provider: 'webinar_gg_op',
        status: 'failed',
        payload: { opState: 'manual_review', webinarId: 'wb_1', leadId: 1, email: 'a@example.com', webinarUrl: '' },
      },
      {
        provider: 'cal_id',
        status: 'failed',
        payload: { eventState: 'unmatched', bookingUid: 'cal_1' },
      },
      {
        provider: 'cal_id',
        status: 'failed',
        payload: { eventState: 'manual_review', bookingUid: 'cal_2' },
      },
    ];
    for (const c of cases) {
      const classified = classifyBookingReconciliationRow({
        id: 1,
        provider: c.provider,
        delivery_id: 'd_1',
        event_type: 'TEST',
        phone_key: '9876543210',
        ref_id: 'r_1',
        recovery_payload: c.payload,
        status: c.status,
        error_details: null,
        attempts: 1,
        received_at: new Date().toISOString(),
        processed_at: null,
      });
      assert.ok(!(classified.permittedActions as string[]).includes('close_without_confirmation'));
    }
  });

  it('detects recognizable sensitive values in evidence inputs without flagging normal references', () => {
    assert.equal(detectSensitiveEvidenceValue('Checked ticket for user@example.com'), 'email_address');
    assert.equal(detectSensitiveEvidenceValue('Called +91 98765 43210 to confirm'), 'phone_number');
    assert.equal(detectSensitiveEvidenceValue('Roster https://webinar.gg/room?token=abc'), 'credential_or_token');
    assert.equal(detectSensitiveEvidenceValue('Bearer secret_tok_12345'), 'credential_or_token');
    assert.equal(detectSensitiveEvidenceValue('Webinar.gg roster 2026-12-26 ticket #402'), null);
    assert.equal(detectSensitiveEvidenceValue('inv_abc123_def456'), null);
  });

  it('rejects sensitive evidenceRef and externalBookingRef values before DB mutation', async () => {
    let queryCalls = 0;
    const handler = createBookingReconciliationResolveHandler({
      queryFn: (async () => {
        queryCalls += 1;
        throw new Error('should not query DB');
      }) as never,
    });
    const r1 = mockReqRes({
      action: 'mark_confirmed_with_evidence',
      webinarId: 'wb_1',
      evidenceRef: 'Verified prospect@example.com on roster',
      attestedExternalAcceptance: true,
    });
    await handler(r1.req, r1.res);
    assert.equal(r1.get().statusCode, 400);
    assert.equal(r1.get().body.code, 'SENSITIVE_EVIDENCE_VALUE');

    const r2 = mockReqRes({
      action: 'mark_confirmed_with_evidence',
      webinarId: 'wb_1',
      externalBookingRef: '9876543210',
      evidenceRef: 'Webinar.gg roster ticket #12',
      attestedExternalAcceptance: true,
    });
    await handler(r2.req, r2.res);
    assert.equal(r2.get().statusCode, 400);
    assert.equal(r2.get().body.code, 'SENSITIVE_EVIDENCE_VALUE');
    assert.equal(queryCalls, 0);
  });

  it('does not allow unlinked legacy webinar ops to confer ownership or anonymous requests to claim owned ops', () => {
    const unlinkedToLead = evaluateWebinarOpOwnership({
      existing: { opState: 'completed', leadId: null, phoneKey: '9876543210', sponsorAttribution: null },
      incomingLeadId: 55,
      incomingPhoneKey: '9876543210',
      incomingSponsorAttribution: null,
    });
    assert.equal(unlinkedToLead.kind, 'duplicate_other_lead');
    assert.equal(unlinkedToLead.reason, 'UNLINKED_LEGACY_OPERATION');

    const ownedToAnon = evaluateWebinarOpOwnership({
      existing: { opState: 'completed', leadId: 55, phoneKey: '9876543210', sponsorAttribution: null },
      incomingLeadId: null,
      incomingPhoneKey: '9876543210',
      incomingSponsorAttribution: null,
    });
    assert.equal(ownedToAnon.kind, 'duplicate_other_lead');
    assert.equal(ownedToAnon.reason, 'EXISTING_OWNING_LEAD');
  });

  it('removes synthetic email fallback on legacy webinar registration routes before external call', async () => {
    let externalCalls = 0;
    const handler = createLegacyWebinarRegisterHandler({
      getToken: () => 'synth_tok',
      getPublicFunnelConfigFn: async () => ({
        CAL_ID_URL: 'https://cal.id/synth',
        WEBINAR_GG_URL: 'https://webinar.gg/synth',
        WEBINAR_GG_SERIES_ID: '',
        WEBINAR_GG_SLOT_1_ID: 'occ12345',
        WEBINAR_GG_SLOT_1_LABEL: 'Today 7 PM IST',
        WEBINAR_GG_SLOT_2_ID: 'occ67890',
        WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow 11 AM IST',
      }),
      queryFn: (async () => ({ rows: [], rowCount: 0 })) as never,
      inviteWebinarAttendeeFn: async () => {
        externalCalls += 1;
        return {};
      },
      createWebinarJoinTokenFn: async () => {
        externalCalls += 1;
        return 'tok';
      },
    });

    const rr = mockReqRes({
      slot: 'slot_1',
      name: 'No Email Prospect',
      phone: '9876543210',
    });
    await handler(rr.req, rr.res);
    assert.equal(rr.get().statusCode, 400);
    assert.equal(rr.get().body.code, 'EMAIL_REQUIRED');
    assert.equal(externalCalls, 0);
  });

  it('blocks anonymous legacy webinar registration requests without a matching lead before external call', async () => {
    let externalCalls = 0;
    const handler = createLegacyWebinarRegisterHandler({
      getToken: () => 'synth_tok',
      getPublicFunnelConfigFn: async () => ({
        CAL_ID_URL: 'https://cal.id/synth',
        WEBINAR_GG_URL: 'https://webinar.gg/synth',
        WEBINAR_GG_SERIES_ID: '',
        WEBINAR_GG_SLOT_1_ID: 'occ12345',
        WEBINAR_GG_SLOT_1_LABEL: 'Today 7 PM IST',
        WEBINAR_GG_SLOT_2_ID: 'occ67890',
        WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow 11 AM IST',
      }),
      queryFn: (async () => ({ rows: [], rowCount: 0 })) as never,
      inviteWebinarAttendeeFn: async () => {
        externalCalls += 1;
        return {};
      },
      createWebinarJoinTokenFn: async () => {
        externalCalls += 1;
        return 'tok';
      },
    });

    const rr = mockReqRes({
      slot: 'slot_1',
      name: 'Anonymous Prospect',
      phone: '9876543210',
      email: 'anon@example.com',
    });
    await handler(rr.req, rr.res);
    assert.equal(rr.get().statusCode, 404);
    assert.equal(rr.get().body.code, 'LEAD_NOT_FOUND');
    assert.equal(externalCalls, 0);
  });

  it('BookingReconciliationPanel removes unsafe closure UI and separates occurrence ID from optional external ref', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/BookingReconciliationPanel.tsx'),
      'utf8'
    );
    assert.ok(!src.includes('close_without_confirmation'));
    assert.ok(!src.includes('mark_permanent_failed'));
    assert.ok(!src.includes('setExternalBookingRef(item.externalBookingRef || item.webinarId'));
    assert.match(src, /webinarId: selectedItem\.webinarId/);
    assert.match(src, /administrator-attested/i);
    assert.match(src, /application-level records/i);
    assert.match(src, /Do not include prospect names, phone numbers, email addresses/i);
  });
});
