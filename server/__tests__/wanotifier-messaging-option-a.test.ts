import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  acquireWebhookDispatchFence,
  checkWhatsAppConsentAndSuppression,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  claimRecoverableWebhookEvent,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  markStaleDispatchedWebhookEventsUncertain,
  normalizePhoneKey,
  type QueryRunner,
  recordWhatsAppOptOut,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
  type WebhookEventStatus,
} from '../db.ts';
import {
  DOWNLINE_TELEGRAM_WORKFLOWS,
  getDownlineTelegramRequiredFieldCount,
  isDownlineTelegramWorkflowId,
} from '../dlTelegramWorkflows.ts';
import {
  getLeadWorkflowConfig,
  getRequiredFieldCount,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  TEMPLATE_LEAD_WHATSAPP_WORKFLOWS,
} from '../leadWhatsAppWorkflows.ts';
import { sendViaWaNotifier } from '../wanotifier.ts';
import { validateWaNotifierConfig } from '../wanotifierConfigValidator.ts';
import {
  evaluateServiceWindowEligibility,
  FIXED_ACCOUNT_TIMEZONE_SOURCE,
  formatFunnelLinkSessionReplyBody,
  FUNNEL_LINK_REPLY_PURPOSE,
  type InboundServiceWindowEvidence,
  parseInboundEventTimestamp,
  sendViaWaNotifierMessagingApi,
  SERVICE_WINDOW_DURATION_MS,
  WANOTIFIER_ACCOUNT_TIMEZONE,
  WANOTIFIER_MESSAGING_API_URL,
} from '../wanotifierMessaging.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
} from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';

const TEST_API_KEY = 'wn_option_a_secret_key_DO_NOT_LEAK_998877';
const TEST_WEBHOOK_SECRET = 'whsec_option_a_test_secret_123456';
const BASE_NOW_MS = Date.parse('2026-12-22T10:00:00.000Z');

function makeEvidence(overrides: Partial<InboundServiceWindowEvidence> = {}): InboundServiceWindowEvidence {
  return {
    isAuthenticatedInbound: true,
    sourceEventId: 'deliv-opt-a-1',
    sourceMessageId: 'wamid.opt.a.1',
    inboundTimestampIso: new Date(BASE_NOW_MS - 60_000).toISOString(),
    inboundTimestampSource: 'data.message.created_datetime',
    serviceWindowExpiresAtIso: new Date(BASE_NOW_MS - 60_000 + SERVICE_WINDOW_DURATION_MS).toISOString(),
    replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
    ...overrides,
  };
}

function createOptionAMockDb() {
  let nextEventId = 1;
  const webhookEvents: WebhookEventRow[] = [];
  const referrals = new Map<string, string>();
  const optOuts = new Map<string, boolean>();
  const consents = new Map<
    string,
    {
      opt_in_status: boolean | null;
      suppressed: boolean;
      opt_out_at: string | null;
      consent_source: string | null;
    }
  >();
  const leads = new Map<
    string,
    {
      whatsapp_opt_in: boolean | null;
      whatsapp_opt_out: boolean;
      whatsapp_suppressed: boolean;
    }
  >();
  const consentWrites: string[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/LEGACY_PROCESSING_UNCERTAIN/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO webhook_events[\s\S]*'message\.received\.dedup'/i.test(text)) {
        const [provider, deliveryId, recoveryJson] = params as [string, string, string];
        if (webhookEvents.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: 'message.received.dedup',
          phone_key: null,
          ref_id: null,
          recovery_payload: JSON.parse(recoveryJson),
          status: 'processed',
          error_details: null,
          attempts: 1,
          received_at: new Date(BASE_NOW_MS).toISOString(),
          processed_at: new Date(BASE_NOW_MS).toISOString(),
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT recovery_payload->>'winnerDeliveryId'/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId
        );
        const winner =
          (existing?.recovery_payload as { winnerDeliveryId?: string | null } | null)
            ?.winnerDeliveryId ?? null;
        return { rows: existing ? ([{ winner }] as unknown as T[]) : [], rowCount: existing ? 1 : 0 };
      }

      if (/UPDATE webhook_events\s+SET recovery_payload = \$2::jsonb/i.test(text)) {
        const [id, recoveryJson, phoneKey, refId] = params as [number, string, string | null, string | null];
        const row = webhookEvents.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const p = (row.recovery_payload || {}) as Record<string, unknown>;
        const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
        if (
          row.status !== 'processing' ||
          p.recoverable === false ||
          ['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state) ||
          Boolean(p.dispatchOwner)
        ) {
          return { rows: [], rowCount: 0 };
        }
        row.recovery_payload = JSON.parse(recoveryJson);
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId, eventType, phoneKey, refId, recoveryJson] = params as [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
        ];
        if (webhookEvents.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: recoveryJson ? JSON.parse(recoveryJson) : null,
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(BASE_NOW_MS).toISOString(),
          processed_at: null,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT status FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId
        );
        return {
          rows: existing ? ([{ status: existing.status }] as unknown as T[]) : [],
          rowCount: existing ? 1 : 0,
        };
      }

      if (/SELECT id, status, received_at FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId
        );
        return {
          rows: existing
            ? ([
                {
                  id: existing.id,
                  status: existing.status,
                  received_at: existing.received_at,
                },
              ] as unknown as T[])
            : [],
          rowCount: existing ? 1 : 0,
        };
      }

      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const [id, status, phoneKey, refId, errorDetails, isTerminal, payloadOrClear, expectedOwner] = params as [
          number,
          WebhookEventStatus,
          string | null,
          string | null,
          string | null,
          boolean,
          string | boolean | undefined,
          string | null | undefined,
        ];
        const row = webhookEvents.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        if (expectedOwner) {
          const curOwner = (row.recovery_payload as { dispatchOwner?: string | null } | null)?.dispatchOwner ?? null;
          if (curOwner !== expectedOwner) return { rows: [], rowCount: 0 };
        }
        row.status = status;
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        row.error_details = errorDetails;
        if (typeof payloadOrClear === 'string') {
          row.recovery_payload = JSON.parse(payloadOrClear);
        } else if (payloadOrClear === true) {
          row.recovery_payload = null;
        }
        if (isTerminal) row.processed_at = new Date(BASE_NOW_MS).toISOString();
        return { rows: [], rowCount: 1 };
      }

      if (/FROM webhook_events\s+WHERE provider = \$1/i.test(text)) {
        const [provider, limit] = params as [string, number];
        const matched = webhookEvents
          .filter((r) => {
            if (r.provider !== provider || r.event_type !== 'message.received') return false;
            if (!r.recovery_payload || r.attempts >= 5) return false;
            const rec = r.recovery_payload as Record<string, unknown>;
            if (rec.recoverable === false) return false;
            const state = typeof rec.dispatchState === 'string' ? rec.dispatchState : 'pending';
            if (['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state)) return false;
            if (rec.dispatchOwner) return false;
            return r.status === 'received' || r.status === 'failed';
          })
          .slice(0, limit);
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const [id] = params as [number];
        const row = webhookEvents.find((r) => r.id === id);
        if (!row || (row.status !== 'received' && row.status !== 'failed')) {
          return { rows: [], rowCount: 0 };
        }
        row.status = 'processing';
        row.attempts += 1;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        referrals.set(String(params[0]), String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT ref_id FROM whatsapp_referrals/i.test(text)) {
        const ref = referrals.get(String(params[0]));
        return { rows: ref ? ([{ ref_id: ref }] as unknown as T[]) : [], rowCount: ref ? 1 : 0 };
      }

      if (/SELECT is_opted_out FROM whatsapp_opt_outs/i.test(text)) {
        const optedOut = optOuts.get(String(params[0]));
        return {
          rows: optedOut !== undefined ? ([{ is_opted_out: optedOut }] as unknown as T[]) : [],
          rowCount: optedOut !== undefined ? 1 : 0,
        };
      }
      if (/INSERT INTO whatsapp_opt_outs/i.test(text)) {
        optOuts.set(String(params[0]), true);
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT opt_in_status, suppressed, opt_out_at/i.test(text)) {
        const c = consents.get(String(params[0]));
        return { rows: c ? ([c] as unknown as T[]) : [], rowCount: c ? 1 : 0 };
      }
      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        consentWrites.push(text);
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT whatsapp_opt_in, whatsapp_opt_out/i.test(text)) {
        const l = leads.get(String(params[0]));
        return { rows: l ? ([l] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      throw new Error(`Unexpected SQL in Option A mock DB: ${text}`);
    },
  };

  return { runner, webhookEvents, referrals, optOuts, consents, leads, consentWrites };
}

function sign(raw: string, secret = TEST_WEBHOOK_SECRET): string {
  return crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
}

describe('Option A: WANotifier Messaging API Free-Form Session Reply', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  it('sends exact authenticated payload with preview_url=false, normalized E.164 recipient, and Rajiv Mehta sender', async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

    const result = await sendViaWaNotifierMessagingApi({
      recipient: { phoneKey: '9876543210', digits: '919876543210', e164: '+919876543210' },
      recipientName: 'Ananya Verma',
      trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      serviceWindow: makeEvidence(),
      timeoutMs: 2_000,
      nowMs: BASE_NOW_MS,
      env: { WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: TEST_API_KEY },
      fetchImpl: (async (input, init) => {
        captured.push({
          url: String(input),
          method: String(init?.method),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ error: false, message: 'Message queued', data: { id: 'wn_msg_101' } }),
          { status: 200 }
        );
      }) as typeof fetch,
    });

    assert.equal(result.ok, true);
    assert.equal(result.accepted, true);
    assert.equal(result.deliveryConfirmed, false);
    assert.equal(result.state, 'accepted');
    assert.equal(result.providerMessageId, 'wn_msg_101');
    assert.equal(captured.length, 1);

    const parsedUrl = new URL(captured[0].url);
    assert.equal(`${parsedUrl.origin}${parsedUrl.pathname}`, WANOTIFIER_MESSAGING_API_URL);
    assert.equal(parsedUrl.searchParams.get('key'), TEST_API_KEY);
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].headers['content-type'], 'application/json');

    assert.deepEqual(captured[0].body, {
      recipient: { whatsapp_number: '+919876543210' },
      message: {
        type: 'text',
        text: {
          body:
            'Hi Ananya Verma, thank you for reaching out! Here is the link to view the introductory information and reserve your session seat:\n\n' +
            'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301\n\n' +
            'Thanks,\nRajiv Mehta',
          preview_url: false,
        },
      },
    });
  });

  it('uses a neutral greeting when recipient name is missing, generic, or matches sender identity', () => {
    const trackedUrl = 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=DIRECT';
    for (const candidate of ['', '   ', null, undefined, 'Prospect', 'See details', 'Rajiv Mehta']) {
      const formatted = formatFunnelLinkSessionReplyBody({
        recipientName: candidate,
        trackedUrl,
      });
      assert.equal(formatted.ok, true);
      if (formatted.ok) {
        assert.ok(formatted.body.startsWith('Hi there, thank you for reaching out!'));
        assert.ok(formatted.body.includes(trackedUrl));
        assert.ok(formatted.body.endsWith('\n\nThanks,\nRajiv Mehta'));
        assert.equal(formatted.body.includes('Hi Rajiv Mehta'), false);
        assert.equal(formatted.body.includes('['), false);
      }
    }
  });

  it('enforces the exact 24-hour expiry boundary and rejects missing, malformed, or implausible timestamps', () => {
    const inboundIso = '2026-12-21T10:00:00.000Z';
    const inboundMs = Date.parse(inboundIso);
    const exactExpiryMs = inboundMs + SERVICE_WINDOW_DURATION_MS;

    // 1 ms before exact 24-hour expiry -> eligible
    const justBefore = evaluateServiceWindowEligibility(
      makeEvidence({ inboundTimestampIso: inboundIso, serviceWindowExpiresAtIso: new Date(exactExpiryMs).toISOString() }),
      exactExpiryMs - 1
    );
    assert.equal(justBefore.eligible, true);

    // Exact 24-hour expiry boundary -> expired (fail closed)
    const exactBoundary = evaluateServiceWindowEligibility(
      makeEvidence({ inboundTimestampIso: inboundIso, serviceWindowExpiresAtIso: new Date(exactExpiryMs).toISOString() }),
      exactExpiryMs
    );
    assert.equal(exactBoundary.eligible, false);
    if (!exactBoundary.eligible) assert.equal(exactBoundary.errorCode, 'SERVICE_WINDOW_EXPIRED');

    // Unix seconds accepted
    const unixSec = parseInboundEventTimestamp(Math.floor((BASE_NOW_MS - 30_000) / 1000), BASE_NOW_MS);
    assert.equal(unixSec.ok, true);
    if (unixSec.ok) assert.equal(unixSec.timezoneSource, 'unix_epoch_utc');

    // Explicit timezone offset accepted without IST re-conversion
    const istOffset = parseInboundEventTimestamp('2026-12-22T15:25:00+05:30', BASE_NOW_MS);
    assert.equal(istOffset.ok, true);
    if (istOffset.ok) {
      assert.equal(istOffset.timestampIso, '2026-12-22T09:55:00.000Z');
      assert.equal(istOffset.timezoneSource, 'explicit_offset');
    }

    // Missing / malformed / ambiguous unit / future / pre-2020 -> fail closed
    assert.equal(parseInboundEventTimestamp('', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('   ', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp(null, BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp(undefined, BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('not-a-date', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('2026-02-30T10:00:00Z', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('2026-02-30 15:30:00', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('2026-02-29 15:30:00', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('2026-12-22 24:00:00', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp('2026-12-22 12:60:00', BASE_NOW_MS).ok, false);
    assert.equal(parseInboundEventTimestamp(12345, BASE_NOW_MS).ok, false);

    const pre2020 = parseInboundEventTimestamp('2019-12-31T23:59:59Z', BASE_NOW_MS);
    assert.equal(pre2020.ok, false);
    if (!pre2020.ok) assert.equal(pre2020.errorCode, 'INBOUND_TIMESTAMP_IMPLAUSIBLE');

    const pre2020Ist = parseInboundEventTimestamp('2020-01-01 05:29:59', BASE_NOW_MS);
    assert.equal(pre2020Ist.ok, false);
    if (!pre2020Ist.ok) assert.equal(pre2020Ist.errorCode, 'INBOUND_TIMESTAMP_IMPLAUSIBLE');

    const exact2020Ist = parseInboundEventTimestamp('2020-01-01 05:30:00', BASE_NOW_MS);
    assert.equal(exact2020Ist.ok, true);
    if (exact2020Ist.ok) {
      assert.equal(exact2020Ist.timestampIso, '2020-01-01T00:00:00.000Z');
      assert.equal(exact2020Ist.timezoneSource, FIXED_ACCOUNT_TIMEZONE_SOURCE);
    }

    const future = parseInboundEventTimestamp(new Date(BASE_NOW_MS + 10 * 60_000).toISOString(), BASE_NOW_MS);
    assert.equal(future.ok, false);
    if (!future.ok) assert.equal(future.errorCode, 'INBOUND_TIMESTAMP_IN_FUTURE');

    const futureIst = parseInboundEventTimestamp('2026-12-22 15:36:00', BASE_NOW_MS);
    assert.equal(futureIst.ok, false);
    if (!futureIst.ok) assert.equal(futureIst.errorCode, 'INBOUND_TIMESTAMP_IN_FUTURE');
  });

  it('interprets offset-free WANotifier timestamps strictly in fixed Asia/Kolkata (UTC+05:30), handles rollover, and never double-converts', () => {
    assert.equal(WANOTIFIER_ACCOUNT_TIMEZONE, 'Asia/Kolkata');
    assert.equal(FIXED_ACCOUNT_TIMEZONE_SOURCE, 'fixed_account_timezone:Asia/Kolkata');

    // Illustrative case from owner specification
    const illustrative = parseInboundEventTimestamp('2026-12-22 15:30:00', BASE_NOW_MS);
    assert.equal(illustrative.ok, true);
    if (illustrative.ok) {
      assert.equal(illustrative.rawValue, '2026-12-22 15:30:00');
      assert.equal(illustrative.unit, 'iso8601_local_ist');
      assert.equal(illustrative.timezoneSource, 'fixed_account_timezone:Asia/Kolkata');
      assert.equal(illustrative.timestampIso, '2026-12-22T10:00:00.000Z');
      assert.equal(illustrative.expiresAtIso, '2026-12-23T10:00:00.000Z');
    }

    // Re-parsing normalized UTC output must NOT apply IST conversion twice
    if (illustrative.ok) {
      const reparsed = parseInboundEventTimestamp(illustrative.timestampIso, BASE_NOW_MS);
      assert.equal(reparsed.ok, true);
      if (reparsed.ok) {
        assert.equal(reparsed.unit, 'iso8601_offset');
        assert.equal(reparsed.timezoneSource, 'explicit_offset');
        assert.equal(reparsed.timestampIso, '2026-12-22T10:00:00.000Z');
        assert.equal(reparsed.expiresAtIso, '2026-12-23T10:00:00.000Z');
      }
    }

    // T-separator and fractional seconds
    const withTAndFrac = parseInboundEventTimestamp('2026-12-22T15:30:00.25', BASE_NOW_MS);
    assert.equal(withTAndFrac.ok, true);
    if (withTAndFrac.ok) {
      assert.equal(withTAndFrac.timestampIso, '2026-12-22T10:00:00.250Z');
      assert.equal(withTAndFrac.expiresAtIso, '2026-12-23T10:00:00.250Z');
    }

    // Day rollover: early morning IST -> previous UTC calendar date
    const dayRollover = parseInboundEventTimestamp('2026-12-22 02:15:00', BASE_NOW_MS);
    assert.equal(dayRollover.ok, true);
    if (dayRollover.ok) {
      assert.equal(dayRollover.timestampIso, '2026-12-21T20:45:00.000Z');
      assert.equal(dayRollover.expiresAtIso, '2026-12-22T20:45:00.000Z');
    }

    // Year rollover: 2027-01-01 00:30:00 IST -> 2026-12-31T19:00:00.000Z
    const yearNowMs = Date.parse('2026-12-31T19:05:00.000Z');
    const yearRollover = parseInboundEventTimestamp('2027-01-01 00:30:00', yearNowMs);
    assert.equal(yearRollover.ok, true);
    if (yearRollover.ok) {
      assert.equal(yearRollover.timestampIso, '2026-12-31T19:00:00.000Z');
      assert.equal(yearRollover.expiresAtIso, '2027-01-01T19:00:00.000Z');
    }

    // Leap day rollover: 2028-02-29 01:00:00 IST -> 2028-02-28T19:30:00.000Z
    const leapNowMs = Date.parse('2028-02-28T19:35:00.000Z');
    const leapRollover = parseInboundEventTimestamp('2028-02-29 01:00:00', leapNowMs);
    assert.equal(leapRollover.ok, true);
    if (leapRollover.ok) {
      assert.equal(leapRollover.timestampIso, '2028-02-28T19:30:00.000Z');
      assert.equal(leapRollover.expiresAtIso, '2028-02-29T19:30:00.000Z');
    }

    // Explicit offsets (-05:00, Z, +0530) preserve their declared offsets
    const utcZ = parseInboundEventTimestamp('2026-12-22T10:00:00Z', BASE_NOW_MS);
    const est = parseInboundEventTimestamp('2026-12-22T05:00:00-05:00', BASE_NOW_MS);
    const compactIst = parseInboundEventTimestamp('2026-12-22T15:30:00+0530', BASE_NOW_MS);
    for (const res of [utcZ, est, compactIst]) {
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.unit, 'iso8601_offset');
        assert.equal(res.timezoneSource, 'explicit_offset');
        assert.equal(res.timestampIso, '2026-12-22T10:00:00.000Z');
        assert.equal(res.expiresAtIso, '2026-12-23T10:00:00.000Z');
      }
    }

    // Unix milliseconds (integer and numeric string)
    const unixMs = parseInboundEventTimestamp(BASE_NOW_MS, BASE_NOW_MS);
    const unixMsStr = parseInboundEventTimestamp(String(BASE_NOW_MS), BASE_NOW_MS);
    for (const res of [unixMs, unixMsStr]) {
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.unit, 'unix_milliseconds');
        assert.equal(res.timezoneSource, 'unix_epoch_utc');
        assert.equal(res.timestampIso, '2026-12-22T10:00:00.000Z');
        assert.equal(res.expiresAtIso, '2026-12-23T10:00:00.000Z');
      }
    }

    // evaluateServiceWindowEligibility requires already-normalized offset timestamp
    const unnormalizedCheck = evaluateServiceWindowEligibility(
      makeEvidence({ inboundTimestampIso: '2026-12-22 15:30:00' }),
      BASE_NOW_MS
    );
    assert.equal(unnormalizedCheck.eligible, false);
    if (!unnormalizedCheck.eligible) {
      assert.equal(unnormalizedCheck.errorCode, 'INBOUND_TIMESTAMP_INVALID_FORMAT');
    }

    // Exact 24h boundary from illustrative normalized timestamp
    const normalizedEvidence = makeEvidence({
      inboundTimestampRaw: '2026-12-22 15:30:00',
      inboundTimestampIso: '2026-12-22T10:00:00.000Z',
      inboundTimestampTimezoneSource: 'fixed_account_timezone:Asia/Kolkata',
      serviceWindowExpiresAtIso: '2026-12-23T10:00:00.000Z',
    });
    assert.equal(
      evaluateServiceWindowEligibility(normalizedEvidence, Date.parse('2026-12-23T09:59:59.999Z')).eligible,
      true
    );
    const atExpiry = evaluateServiceWindowEligibility(
      normalizedEvidence,
      Date.parse('2026-12-23T10:00:00.000Z')
    );
    assert.equal(atExpiry.eligible, false);
    if (!atExpiry.eligible) assert.equal(atExpiry.errorCode, 'SERVICE_WINDOW_EXPIRED');

    // Ignores any external WANOTIFIER_ACCOUNT_TIMEZONE env variable if accidentally set
    const prevEnv = process.env.WANOTIFIER_ACCOUNT_TIMEZONE;
    try {
      process.env.WANOTIFIER_ACCOUNT_TIMEZONE = 'UTC';
      const ignoredEnvRes = parseInboundEventTimestamp('2026-12-22 15:30:00', BASE_NOW_MS);
      assert.equal(ignoredEnvRes.ok, true);
      if (ignoredEnvRes.ok) {
        assert.equal(ignoredEnvRes.timestampIso, '2026-12-22T10:00:00.000Z');
        assert.equal(ignoredEnvRes.timezoneSource, 'fixed_account_timezone:Asia/Kolkata');
      }
    } finally {
      if (prevEnv === undefined) {
        delete process.env.WANOTIFIER_ACCOUNT_TIMEZONE;
      } else {
        process.env.WANOTIFIER_ACCOUNT_TIMEZONE = prevEnv;
      }
    }
  });

  it('persists IST timezone audit evidence on delayed webhook arrival and uses original normalized timestamp during recovery', async () => {
    const db = createOptionAMockDb();
    let clockMs = Date.parse('2026-12-22T12:00:00.000Z'); // Arrived 2 hours late
    let sendCalls = 0;

    const svc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: TEST_API_KEY }),
      getNowMs: () => clockMs,
      maxAttempts: 1,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      fetchImpl: (async () => {
        sendCalls += 1;
        return new Response(JSON.stringify({ error: false, id: `wn_ist_${sendCalls}` }), { status: 200 });
      }) as typeof fetch,
    });

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => TEST_WEBHOOK_SECRET,
          getNowMs: () => clockMs,
          getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, db.runner),
          acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
          updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
          upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
          sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
        })(req, res);
      }
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert(addr && typeof addr === 'object');
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
    );

    const payload = JSON.stringify({
      event: 'message.received',
      data: {
        message: {
          from: '+919876543299',
          wa_message_id: 'wamid.ist.audit.1',
          created_datetime: '2026-12-22 15:30:00',
          message: { body: 'Send link [Ref:910000847301]' },
        },
        contact: { whatsapp_number: '+919876543299' },
      },
    });
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-ist-audit-1',
        'X-Notifier-Signature': sign(payload),
      },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.equal(sendCalls, 1);

    const audit = (db.webhookEvents[0].recovery_payload as { audit?: Record<string, unknown> }).audit;
    assert.ok(audit);
    assert.equal(audit.inboundTimestampRaw, '2026-12-22 15:30:00');
    assert.equal(audit.inboundTimestampIso, '2026-12-22T10:00:00.000Z');
    assert.equal(audit.inboundTimestampSource, 'data.message.created_datetime');
    assert.equal(audit.inboundTimestampTimezoneSource, 'fixed_account_timezone:Asia/Kolkata');
    assert.equal(audit.serviceWindowExpiresAtIso, '2026-12-23T10:00:00.000Z');

    // Delayed recovery 1 ms before expiry (still before 2026-12-23T10:00:00.000Z) -> succeeds
    db.webhookEvents.push({
      id: 201,
      provider: 'wanotifier',
      delivery_id: 'deliv-ist-rec-ok',
      event_type: 'message.received',
      phone_key: '9876500201',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876500201',
        rawPhone: '+919876500201',
        recipientName: '',
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: 'deliv-ist-rec-ok',
        recoverable: true,
        dispatchState: 'pending',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-ist-rec-ok',
          inboundTimestampRaw: '2026-12-22 15:30:00',
          inboundTimestampIso: '2026-12-22T10:00:00.000Z',
          inboundTimestampSource: 'data.message.created_datetime',
          inboundTimestampTimezoneSource: 'fixed_account_timezone:Asia/Kolkata',
          serviceWindowExpiresAtIso: '2026-12-23T10:00:00.000Z',
          replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
        },
        audit: {
          sourceEventId: 'deliv-ist-rec-ok',
          sourceMessageId: null,
          inboundTimestampRaw: '2026-12-22 15:30:00',
          inboundTimestampIso: '2026-12-22T10:00:00.000Z',
          inboundTimestampSource: 'data.message.created_datetime',
          inboundTimestampTimezoneSource: 'fixed_account_timezone:Asia/Kolkata',
          serviceWindowExpiresAtIso: '2026-12-23T10:00:00.000Z',
          replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
          recoverable: true,
        },
      },
      status: 'failed',
      error_details: 'PRE_DISPATCH_CRASH',
      attempts: 1,
      received_at: '2026-12-22T12:00:00.000Z', // 2h late arrival must NOT extend expiry
      processed_at: null,
    });

    clockMs = Date.parse('2026-12-23T09:59:59.999Z');
    const okRecovery = await recoverPendingWaNotifierWebhooks({
      getNowMs: () => clockMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
    });
    assert.deepEqual(okRecovery, { attempted: 1, recovered: 1, expired: 0, markedUncertain: 0 });
    assert.equal(sendCalls, 2);

    const recOkAudit = (db.webhookEvents.find((r) => r.id === 201)!.recovery_payload as { audit?: Record<string, unknown> }).audit;
    assert.equal(recOkAudit?.inboundTimestampRaw, '2026-12-22 15:30:00');
    assert.equal(recOkAudit?.inboundTimestampIso, '2026-12-22T10:00:00.000Z');
    assert.equal(recOkAudit?.inboundTimestampTimezoneSource, 'fixed_account_timezone:Asia/Kolkata');
    assert.equal(recOkAudit?.serviceWindowExpiresAtIso, '2026-12-23T10:00:00.000Z');

    // Delayed recovery at exact expiry (2026-12-23T10:00:00.000Z, even though webhook arrived at 12:00Z!) -> expired
    db.webhookEvents.push({
      id: 202,
      provider: 'wanotifier',
      delivery_id: 'deliv-ist-rec-exp',
      event_type: 'message.received',
      phone_key: '9876500202',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876500202',
        rawPhone: '+919876500202',
        recipientName: '',
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: 'deliv-ist-rec-exp',
        recoverable: true,
        dispatchState: 'pending',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-ist-rec-exp',
          inboundTimestampRaw: '2026-12-22 15:30:00',
          inboundTimestampIso: '2026-12-22T10:00:00.000Z',
          inboundTimestampSource: 'data.message.created_datetime',
          inboundTimestampTimezoneSource: 'fixed_account_timezone:Asia/Kolkata',
          serviceWindowExpiresAtIso: '2026-12-23T10:00:00.000Z',
          replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
        },
      },
      status: 'failed',
      error_details: 'PRE_DISPATCH_CRASH',
      attempts: 1,
      received_at: '2026-12-22T12:00:00.000Z',
      processed_at: null,
    });

    clockMs = Date.parse('2026-12-23T10:00:00.000Z');
    const expRecovery = await recoverPendingWaNotifierWebhooks({
      getNowMs: () => clockMs,
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
    });
    assert.deepEqual(expRecovery, { attempted: 1, recovered: 0, expired: 1, markedUncertain: 0 });
    assert.equal(sendCalls, 2);

    const recExpRow = db.webhookEvents.find((r) => r.id === 202)!;
    assert.match(recExpRow.error_details || '', /SERVICE_WINDOW_EXPIRED/);
    const recExpAudit = (recExpRow.recovery_payload as { audit?: Record<string, unknown> }).audit;
    assert.equal(recExpAudit?.inboundTimestampRaw, '2026-12-22 15:30:00');
    assert.equal(recExpAudit?.inboundTimestampIso, '2026-12-22T10:00:00.000Z');
    assert.equal(recExpAudit?.inboundTimestampTimezoneSource, 'fixed_account_timezone:Asia/Kolkata');
    assert.equal(recExpAudit?.serviceWindowExpiresAtIso, '2026-12-23T10:00:00.000Z');
    assert.equal(recExpAudit?.recoverable, false);
  });

  it('never falls back to Marketing template webhook on missing credentials, expiry, or API failure', async () => {
    let templateWebhookCalls = 0;
    const mockFetch = (async (input) => {
      if (String(input).includes('/webhooks/')) {
        templateWebhookCalls += 1;
      }
      return new Response(JSON.stringify({ error: true, message: 'Provider rejected window' }), {
        status: 400,
      });
    }) as typeof fetch;

    const envWithDeprecatedTemplate = {
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/retired-marketing-template',
      WANOTIFIER_FUNNEL_PARAM_COUNT: '2',
    };

    // 1. Missing WANOTIFIER_API_KEY
    const noKeySvc = createWhatsAppService({
      getEnv: () => envWithDeprecatedTemplate,
      getNowMs: () => BASE_NOW_MS,
      fetchImpl: mockFetch,
    });
    const noKeyRes = await noKeySvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: makeEvidence(),
      variables: { recipientName: 'Rahul', trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });
    assert.equal(noKeyRes.accepted, false);
    assert.equal(noKeyRes.errorCode, 'MISSING_WANOTIFIER_API_KEY');

    // 2. Expired window
    const withKeySvc = createWhatsAppService({
      getEnv: () => ({ ...envWithDeprecatedTemplate, WANOTIFIER_API_KEY: TEST_API_KEY }),
      getNowMs: () => BASE_NOW_MS,
      fetchImpl: mockFetch,
    });
    const expiredRes = await withKeySvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: makeEvidence({
        inboundTimestampIso: new Date(BASE_NOW_MS - SERVICE_WINDOW_DURATION_MS).toISOString(),
        serviceWindowExpiresAtIso: new Date(BASE_NOW_MS).toISOString(),
      }),
      variables: { recipientName: '', trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });
    assert.equal(expiredRes.accepted, false);
    assert.equal(expiredRes.errorCode, 'SERVICE_WINDOW_EXPIRED');

    // 3. Direct call to template adapter is structurally blocked
    const directTemplateAttempt = await sendViaWaNotifier({
      workflow: 'funnel_link_reply',
      recipient: { phoneKey: '9876543210', digits: '919876543210', e164: '+919876543210' },
      recipientName: 'Rahul',
      template: {
        workflow: 'funnel_link_reply',
        channel: 'whatsapp',
        messageKind: 'session_reply',
        category: 'session',
        recipientRole: 'inbound_contact',
        requiresExplicitConsent: false,
        requiresActiveServiceWindow: true,
        wanotifierWebhookUrlEnvVar: '',
        wanotifierWebhookUrl: 'https://app.wanotifier.com/webhooks/retired-marketing-template',
        wanotifierVarKeysEnvVar: '',
        wanotifierDefaultVarKeys: null,
        wanotifierParamCountEnvVar: '',
        wanotifierConfiguredParamCount: null,
        wanotifierParamCountInvalid: false,
        defaultRecipientName: 'there',
        positionalParams: [],
        namedVariables: {},
      },
      timeoutMs: 1_000,
      fetchImpl: mockFetch,
      env: { ...envWithDeprecatedTemplate, WANOTIFIER_API_KEY: TEST_API_KEY },
    });
    assert.equal(directTemplateAttempt.errorCode, 'SESSION_REPLY_TEMPLATE_DISABLED');

    // 4. API failure (HTTP 400 error:true) -> no template fallback
    const failRes = await withKeySvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: makeEvidence(),
      variables: { trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });
    assert.equal(failRes.accepted, false);
    assert.equal(failRes.retryable, false);
    assert.equal(templateWebhookCalls, 0);
  });

  it('handles timeout, 5xx, malformed JSON, ambiguous 2xx, and 429 safely without leaking API key', async () => {
    const scenarios: Array<{
      name: string;
      fetchImpl: typeof fetch;
      expectedState: string;
      expectedRetryable: boolean;
      expectedCode: string;
    }> = [
      {
        name: 'provider error:true on 200',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: true, message: `Bad key ${TEST_API_KEY}` }), { status: 200 })) as typeof fetch,
        expectedState: 'rejected_permanent',
        expectedRetryable: false,
        expectedCode: 'PROVIDER_REJECTED',
      },
      {
        name: 'malformed 200 JSON',
        fetchImpl: (async () => new Response('<html>oops</html>', { status: 200 })) as typeof fetch,
        expectedState: 'uncertain_timeout',
        expectedRetryable: false,
        expectedCode: 'MALFORMED_PROVIDER_RESPONSE',
      },
      {
        name: 'ambiguous 200 missing error boolean',
        fetchImpl: (async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as typeof fetch,
        expectedState: 'uncertain_timeout',
        expectedRetryable: false,
        expectedCode: 'AMBIGUOUS_PROVIDER_RESPONSE',
      },
      {
        name: '500 server error (ambiguous non-idempotent send)',
        fetchImpl: (async () => new Response(`Err ${TEST_API_KEY}`, { status: 500 })) as typeof fetch,
        expectedState: 'uncertain_timeout',
        expectedRetryable: false,
        expectedCode: 'HTTP_500',
      },
      {
        name: '429 rate limited (conservatively non-retryable without definitive non-acceptance contract)',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: true, message: 'Too many requests' }), {
            status: 429,
            headers: { 'Retry-After': '15' },
          })) as typeof fetch,
        expectedState: 'uncertain_timeout',
        expectedRetryable: false,
        expectedCode: 'HTTP_429',
      },
      {
        name: 'request timeout',
        fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) =>
          new Promise<globalThis.Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => {
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              rej(e);
            });
          })) as typeof fetch,
        expectedState: 'uncertain_timeout',
        expectedRetryable: false,
        expectedCode: 'REQUEST_TIMEOUT',
      },
    ];

    for (const s of scenarios) {
      const res = await sendViaWaNotifierMessagingApi({
        recipient: { phoneKey: '9876543210', digits: '919876543210', e164: '+919876543210' },
        recipientName: 'Priya',
        trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=DIRECT',
        serviceWindow: makeEvidence(),
        timeoutMs: 100,
        nowMs: BASE_NOW_MS,
        env: { WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: TEST_API_KEY },
        fetchImpl: s.fetchImpl,
      });
      assert.equal(res.state, s.expectedState, s.name);
      assert.equal(res.retryable, s.expectedRetryable, s.name);
      assert.equal(res.errorCode, s.expectedCode, s.name);
      assert.equal(res.deliveryConfirmed, false, s.name);
      assert.equal(JSON.stringify(res).includes(TEST_API_KEY), false, `${s.name} leaked API key!`);
    }
  });

  it('re-checks service window before retry attempts on definitive non-acceptance so retries never extend the window', async () => {
    let clockMs = BASE_NOW_MS;
    let calls = 0;

    const svc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: TEST_API_KEY }),
      getNowMs: () => clockMs,
      maxAttempts: 2,
      retryDelayMs: 10,
      sleep: async () => {
        // Advance clock past the exact 24-hour boundary before retry attempt 2.
        clockMs = BASE_NOW_MS + SERVICE_WINDOW_DURATION_MS;
      },
      sendSessionAdapter: async () => {
        calls += 1;
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'failed_transient',
          retryable: true,
          provider: 'wanotifier',
          workflow: 'funnel_link_reply',
          recipientPhone: '919876543210',
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'network_error',
          errorCode: 'DEFINITIVE_NOT_SENT',
          errorMessage: 'Simulated definitive pre-send rejection',
        };
      },
    });

    const res = await svc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: makeEvidence({
        inboundTimestampIso: new Date(BASE_NOW_MS).toISOString(),
        serviceWindowExpiresAtIso: new Date(BASE_NOW_MS + SERVICE_WINDOW_DURATION_MS).toISOString(),
      }),
      variables: { recipientName: 'Priya', trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });

    assert.equal(calls, 1);
    assert.equal(res.accepted, false);
    assert.equal(res.errorCode, 'SERVICE_WINDOW_EXPIRED');
  });

  it('blocks opted-out, suppressed, and explicitly declined-consent contacts while keeping unknown consent non-marketing', async () => {
    const db = createOptionAMockDb();

    // Opted-out contact
    await recordWhatsAppOptOut('9800000001', 'inbound_keyword', 'STOP', db.runner);
    const optOutCheck = await checkWhatsAppConsentAndSuppression('9800000001', false, db.runner, 'lead');
    assert.equal(optOutCheck.allowed, false);
    assert.equal(optOutCheck.reasonCode, 'RECIPIENT_OPTED_OUT');

    // Suppressed contact
    db.consents.set('9800000002', {
      opt_in_status: null,
      suppressed: true,
      opt_out_at: null,
      consent_source: 'manual',
    });
    const suppressedCheck = await checkWhatsAppConsentAndSuppression('9800000002', false, db.runner, 'lead');
    assert.equal(suppressedCheck.allowed, false);
    assert.equal(suppressedCheck.reasonCode, 'RECIPIENT_SUPPRESSED');

    // Explicitly declined consent (whatsapp_consents.opt_in_status = FALSE)
    db.consents.set('9800000003', {
      opt_in_status: false,
      suppressed: false,
      opt_out_at: null,
      consent_source: 'web_lead_form',
    });
    const declinedCheck = await checkWhatsAppConsentAndSuppression('9800000003', false, db.runner, 'lead');
    assert.equal(declinedCheck.allowed, false);
    assert.equal(declinedCheck.reasonCode, 'MISSING_WHATSAPP_CONSENT');

    // Explicitly declined consent on latest lead record (no whatsapp_consents row)
    db.leads.set('9800000004', {
      whatsapp_opt_in: false,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    });
    const declinedLeadCheck = await checkWhatsAppConsentAndSuppression('9800000004', false, db.runner, 'lead');
    assert.equal(declinedLeadCheck.allowed, false);
    assert.equal(declinedLeadCheck.reasonCode, 'MISSING_WHATSAPP_CONSENT');

    // Unknown brand-new inbound contact allowed for scoped session reply ONLY
    const unknownSessionCheck = await checkWhatsAppConsentAndSuppression('9800000005', false, db.runner, 'lead');
    assert.equal(unknownSessionCheck.allowed, true);
    // Still blocked for the 7 template workflows requiring explicit consent!
    const unknownTemplateCheck = await checkWhatsAppConsentAndSuppression('9800000005', true, db.runner, 'lead');
    assert.equal(unknownTemplateCheck.allowed, false);
  });

  it('deduplicates concurrent webhook deliveries, preserves audit evidence, never grants marketing opt-in, and terminates expired recovery', async () => {
    const db = createOptionAMockDb();
    let clockMs = BASE_NOW_MS;
    let sendCalls = 0;

    const svc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: TEST_API_KEY }),
      getNowMs: () => clockMs,
      maxAttempts: 1,
      checkOptOut: async (pk) => db.optOuts.get(pk) === true,
      checkConsent: async (pk, req) => checkWhatsAppConsentAndSuppression(pk, req, db.runner, 'lead'),
      logAttempt: async () => 1,
      fetchImpl: (async () => {
        sendCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ error: false, id: `wn_${sendCalls}` }), { status: 200 });
      }) as typeof fetch,
    });

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => TEST_WEBHOOK_SECRET,
          getNowMs: () => clockMs,
          getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, db.runner),
          acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
          updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
          upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
          recordOptOut: (p, s, r) => recordWhatsAppOptOut(p, s, r, db.runner),
          sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
        })(req, res);
      }
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert(addr && typeof addr === 'object');
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
    );
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Concurrent identical deliveries -> exactly 1 send, audit retained, zero consent write
    const payload = JSON.stringify({
      event: 'message.received',
      data: {
        message: {
          from: '+919876543210',
          wa_message_id: 'wamid.concurrent.1',
          created_datetime: new Date(BASE_NOW_MS - 30_000).toISOString(),
          message: { body: 'Send link [Ref:910000847301]' },
        },
        contact: { whatsapp_number: '+919876543210' },
      },
    });
    const headers = {
      'Content-Type': 'application/json',
      'X-Notifier-Event': 'message.received',
      'X-Notifier-Delivery-Id': 'deliv-conc-1',
      'X-Notifier-Signature': sign(payload),
    };
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/webhooks/wanotifier`, { method: 'POST', headers, body: payload }),
      fetch(`${baseUrl}/api/webhooks/wanotifier`, { method: 'POST', headers, body: payload }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(sendCalls, 1);
    assert.equal(db.consentWrites.length, 0);

    const audit = (db.webhookEvents[0].recovery_payload as { audit?: Record<string, unknown> }).audit;
    assert.ok(audit);
    assert.equal(audit.sourceEventId, 'deliv-conc-1');
    assert.equal(audit.replyPurpose, FUNNEL_LINK_REPLY_PURPOSE);
    assert.equal(audit.deliveryConfirmed, false);
    assert.equal(audit.recoverable, false);

    // 2. Invalid signature rejected with 401 and no side effects
    const badSigRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: { ...headers, 'X-Notifier-Delivery-Id': 'deliv-bad', 'X-Notifier-Signature': 'f'.repeat(64) },
      body: payload,
    });
    assert.equal(badSigRes.status, 401);
    assert.equal(sendCalls, 1);

    // 3. Delayed recovery past 24h expiry -> terminal non-recoverable, 0 sends
    const inboundMs = BASE_NOW_MS - 23 * 60 * 60 * 1000;
    db.webhookEvents.push({
      id: 99,
      provider: 'wanotifier',
      delivery_id: 'deliv-expired-rec',
      event_type: 'message.received',
      phone_key: '9876500099',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876500099',
        rawPhone: '+919876500099',
        recipientName: '',
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: 'deliv-expired-rec',
        recoverable: true,
        dispatchState: 'pending',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-expired-rec',
          inboundTimestampIso: new Date(inboundMs).toISOString(),
          inboundTimestampSource: 'data.message.created_datetime',
          serviceWindowExpiresAtIso: new Date(inboundMs + SERVICE_WINDOW_DURATION_MS).toISOString(),
          replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
        },
      },
      status: 'failed',
      error_details: 'HTTP_429',
      attempts: 1,
      received_at: new Date(inboundMs).toISOString(),
      processed_at: null,
    });

    clockMs = inboundMs + SERVICE_WINDOW_DURATION_MS;
    const recovery = await recoverPendingWaNotifierWebhooks({
      getNowMs: () => clockMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
    });
    assert.deepEqual(recovery, { attempted: 1, recovered: 0, expired: 1, markedUncertain: 0 });
    assert.equal(sendCalls, 1);
    const expiredRow = db.webhookEvents.find((r) => r.id === 99)!;
    assert.equal((expiredRow.recovery_payload as { recoverable?: boolean }).recoverable, false);
    assert.match(expiredRow.error_details || '', /SERVICE_WINDOW_EXPIRED/);

    // Subsequent recovery pass ignores the terminal row
    const recovery2 = await recoverPendingWaNotifierWebhooks({
      getNowMs: () => clockMs,
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      sendWhatsAppNotification: (reqPayload) => svc.sendNotification(reqPayload),
    });
    assert.deepEqual(recovery2, { attempted: 0, recovered: 0, expired: 0, markedUncertain: 0 });
  });

  it('preserves all 7 remaining WhatsApp template contracts, config validation, and 3 DL Telegram contracts', () => {
    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    assert.equal(TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.length, 7);
    assert.deepEqual(
      TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.map((wf) => getRequiredFieldCount(wf)),
      [2, 2, 2, 5, 4, 4, 4]
    );
    for (const wf of TEMPLATE_LEAD_WHATSAPP_WORKFLOWS) {
      const cfg = getLeadWorkflowConfig(wf);
      assert.equal(cfg.messageKind, 'template');
      assert.equal(cfg.requiresExplicitConsent, true);
      assert.equal(cfg.requiresActiveServiceWindow, false);
    }

    assert.equal(DOWNLINE_TELEGRAM_WORKFLOWS.length, 3);
    assert.deepEqual(
      DOWNLINE_TELEGRAM_WORKFLOWS.map((wf) => getDownlineTelegramRequiredFieldCount(wf)),
      [3, 6, 4]
    );
    for (const dlWf of DOWNLINE_TELEGRAM_WORKFLOWS) {
      assert.equal(isDownlineTelegramWorkflowId(dlWf), true);
    }

    const validEnv: Record<string, string> = {
      WANOTIFIER_API_KEY: TEST_API_KEY,
      WANOTIFIER_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      WANOTIFIER_PAYLOAD_MODE: 'custom',
    };
    TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.forEach((wf, idx) => {
      const cfg = getLeadWorkflowConfig(wf);
      validEnv[cfg.wanotifierWebhookUrlEnvVar] = `https://app.wanotifier.com/webhooks/tpl-${idx + 1}`;
      validEnv[cfg.wanotifierParamCountEnvVar] = String(getRequiredFieldCount(wf));
    });
    const validation = validateWaNotifierConfig(validEnv);
    assert.equal(validation.valid, true);
    assert.equal(validation.sessionReplyWorkflows, 1);
    assert.equal(validation.templateWorkflows, 7);
    assert.equal(normalizePhoneKey('+91 98765-43210'), '9876543210');
  });
});
