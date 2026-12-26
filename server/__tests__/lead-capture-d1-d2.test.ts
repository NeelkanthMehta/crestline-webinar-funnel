import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import type { PoolClient } from 'pg';
import { createRegisterWebinarHandler } from '../webinar.ts';

function createMockReqRes(body: Record<string, unknown>) {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> | null = null;
  const headers: Record<string, string> = {};
  const req = {
    body,
    headers: { 'user-agent': 'Mozilla/5.0 UnitTest' },
  } as unknown as Request;
  const res = {
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = String(value);
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return { req, res, getResult: () => ({ statusCode, body: jsonBody, headers }) };
}

describe('P0-D.3.1 targeted D-1 & D-2 unit checks', () => {
  it('returns controlled retryable HTTP 503 with Retry-After and zero internal details on SQLSTATE 55P03', async () => {
    const handler = createLeadCaptureHandler({
      findWhatsAppReferralByPhone: async () => null,
      findMatchingSponsorDownline: async () => null,
      withTransaction: async () => {
        const err = Object.assign(
          new Error('canceling statement due to lock timeout on SELECT * FROM leads'),
          { code: '55P03' }
        );
        throw err;
      },
    });

    const { req, res, getResult } = createMockReqRes({
      session_id: 'sess_55p03_test',
      full_name: 'Synth User',
      age: 30,
      gender: 'Male',
      city: 'Mumbai',
      whatsapp_phone: '9876543210',
      email: 'synth@example.com',
      whatsapp_opt_in: true,
    });
    await handler(req, res);

    const out = getResult();
    assert.equal(out.statusCode, 503);
    assert.equal(out.headers['retry-after'], '2');
    assert.equal(out.body?.ok, false);
    assert.equal(out.body?.code, 'TEMPORARY_LOCK_CONTENTION');
    assert.equal(out.body?.retryable, true);
    assert.equal(/SELECT|leads|55P03|postgres|password/i.test(JSON.stringify(out.body)), false);
  });

  it('acquires phone advisory lock FIRST and cancels pending nudges INSIDE Option A webinar booking tx', async () => {
    const sqlOrder: string[] = [];
    let notifyCalledAfterCommit = false;
    let txCommitted = false;

    const handler = createRegisterWebinarHandler({
      getToken: () => 'mock-token',
      getSavedSettingsFn: async () => ({}),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ joinUrl: 'https://webinar.gg/room/occ1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
      queryFn: (async (text: string) => {
        if (/FROM webinar_registrations/i.test(text)) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              id: 42,
              session_id: 'sess_opt_a',
              name: 'Synth Prospect',
              age: 30,
              sex: 'Male',
              phone: '919876543210',
              email: 'opt-a@example.com',
              location: 'Mumbai',
              sponsor_id: null,
              referral_phone: null,
              assigned_downline_id: null,
              assignment_source: null,
              downline_counted: 0,
              utm_source: 'direct',
              utm_campaign: 'test',
              utm_content: 'default',
              ref_id: 'DIRECT',
              whatsapp_opt_in: true,
              whatsapp_opt_out: false,
              whatsapp_suppressed: false,
            },
          ],
          rowCount: 1,
        };
      }) as unknown as typeof import('../db.ts').query,
      withTransactionFn: async (fn) => {
        const mockClient = {
          query: async (text: string) => {
            if (/SET LOCAL lock_timeout/i.test(text)) sqlOrder.push('lock_timeout');
            else if (/pg_advisory_xact_lock/i.test(text)) sqlOrder.push('advisory_lock');
            else if (/UPDATE leads/i.test(text) && /booking_status/i.test(text)) sqlOrder.push('update_lead_booked');
            else if (/INSERT INTO webinar_registrations/i.test(text)) sqlOrder.push('upsert_wr');
            else if (/UPDATE whatsapp_outbound_jobs/i.test(text) && /cancelled/i.test(text)) sqlOrder.push('cancel_nudges');
            else if (/UPDATE leads/i.test(text) && /nudge_cancelled_at/i.test(text)) sqlOrder.push('mark_nudge_cancelled');
            else if (/SELECT value FROM app_meta/i.test(text)) return { rows: [{ value: 'post_webinar_hold' }], rowCount: 1 };
            else if (/SELECT id, webinar_start_utc/i.test(text)) return { rows: [], rowCount: 0 };
            return { rows: [{ id: 101 }], rowCount: 1 };
          },
        };
        const out = await fn(mockClient as unknown as PoolClient);
        txCommitted = true;
        return out;
      },
      postBookingNotifyFn: async () => {
        notifyCalledAfterCommit = txCommitted;
        return { nudgesCancelled: 0, leadConfirmed: true, dlConfirmed: false, remindersScheduled: 0 };
      },
    });

    const { req, res, getResult } = createMockReqRes({
      leadId: 42,
      sessionId: 'sess_opt_a',
      webinarId: 'occ12345',
      webinarTitle: 'Synth Webinar',
      webinarStartUtc: new Date(Date.now() + 86_400_000).toISOString(),
      email: 'opt-a@example.com',
    });

    await handler(req, res);
    await new Promise((r) => setTimeout(r, 20));

    const out = getResult();
    assert.equal(out.statusCode, 200);
    assert.equal(out.body?.success, true);
    assert.equal(sqlOrder[0], 'lock_timeout');
    assert.equal(sqlOrder[1], 'advisory_lock');
    assert.ok(sqlOrder.indexOf('advisory_lock') < sqlOrder.indexOf('update_lead_booked'));
    assert.ok(sqlOrder.indexOf('update_lead_booked') < sqlOrder.indexOf('upsert_wr'));
    assert.ok(sqlOrder.indexOf('upsert_wr') < sqlOrder.indexOf('cancel_nudges'));
    assert.equal(notifyCalledAfterCommit, true);
  });

  it('ProspectFunnel never advances to Step 2 on 503 or network error and preserves form state', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/ProspectFunnel.tsx'),
      'utf8'
    );
    const submitStart = src.indexOf('const handleSubmit = async');
    assert.ok(submitStart > 0);
    const submitBlock = src.slice(submitStart, submitStart + 6500);

    // Both 4xx and non-4xx !res.ok (including 503) must setFormError and return BEFORE setSubmittedLead/setStep(2)
    assert.ok(submitBlock.includes('if (!res.ok) {'));
    assert.ok(submitBlock.includes('res.status >= 400 && res.status < 500'));
    assert.ok(submitBlock.includes('res.status === 503'));
    const notOkIdx = submitBlock.indexOf('if (!res.ok) {');
    const status503Idx = submitBlock.indexOf('res.status === 503', notOkIdx);
    const notOkReturnIdx = submitBlock.indexOf('return;', status503Idx);
    const catchIdx = submitBlock.indexOf('} catch {', notOkReturnIdx);
    const catchReturnIdx = submitBlock.indexOf('return;', catchIdx);
    const advanceIdx = submitBlock.indexOf('setStep(2)');
    assert.ok(advanceIdx > 0);
    assert.ok(notOkReturnIdx > status503Idx && notOkReturnIdx < advanceIdx);
    assert.ok(catchReturnIdx > catchIdx && catchReturnIdx < advanceIdx);
    assert.equal(/for\s*\(|while\s*\(/i.test(submitBlock.slice(notOkIdx, advanceIdx)), false);
  });
});
