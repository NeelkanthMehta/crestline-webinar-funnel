import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  claimDurableWebhookEvent,
  claimRecoverableWebhookEvent,
  clearWhatsAppOptOut,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  normalizePhoneKey,
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  type QueryRunner,
  type WebhookEventRow,
  type WebhookEventStatus,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
} from '../db.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
  verifyWaNotifierSignature,
  type WaNotifierWebhookDeps,
} from '../wanotifierWebhook.ts';
import type { WhatsAppSendRequest, WhatsAppSendResult } from '../whatsapp.ts';

interface StoredReferralRow {
  phone_key: string;
  raw_phone: string;
  ref_id: string;
  created_at: string;
  updated_at: string;
}

interface StoredOptOutRow {
  phone_key: string;
  raw_phone: string;
  source: string;
  reason: string;
  opted_out_at: string;
  is_opted_out: boolean;
}

function createMockWebhookDb() {
  let nextWebhookId = 1;
  const webhookEvents: WebhookEventRow[] = [];
  const referrals = new Map<string, StoredReferralRow>();
  const optOuts = new Map<string, StoredOptOutRow>();

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId, eventType, phoneKey, refId, recoveryJson] = params as [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
        ];
        const existing = webhookEvents.find(
          (row) => row.provider === provider && row.delivery_id === deliveryId
        );
        if (existing) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextWebhookId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: recoveryJson ? JSON.parse(recoveryJson) : null,
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date().toISOString(),
          processed_at: null,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT status FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = webhookEvents.find(
          (row) => row.provider === provider && row.delivery_id === deliveryId
        );
        return {
          rows: existing ? ([{ status: existing.status }] as unknown as T[]) : [],
          rowCount: existing ? 1 : 0,
        };
      }

      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const [id, status, phoneKey, refId, errorDetails, isTerminal] = params as [
          number,
          WebhookEventStatus,
          string | null,
          string | null,
          string | null,
          boolean,
        ];
        const row = webhookEvents.find((item) => item.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = status;
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        row.error_details = errorDetails;
        if (isTerminal) row.processed_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }

      if (/FROM webhook_events\s+WHERE provider = \$1/i.test(text)) {
        const [provider, limit] = params as [string, number];
        const staleCutoff = Date.now() - 2 * 60 * 1000;
        const matched = webhookEvents
          .filter((row) => {
            if (row.provider !== provider) return false;
            if (row.event_type !== 'message.received') return false;
            if (row.attempts >= 5) return false;
            if (row.status === 'received' || row.status === 'failed') return true;
            if (row.status === 'processing') {
              return new Date(row.received_at).getTime() <= staleCutoff;
            }
            return false;
          })
          .slice(0, limit);
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const [id] = params as [number];
        const staleCutoff = Date.now() - 2 * 60 * 1000;
        const row = webhookEvents.find((item) => item.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const eligible =
          row.status === 'received' ||
          row.status === 'failed' ||
          (row.status === 'processing' && new Date(row.received_at).getTime() <= staleCutoff);
        if (!eligible) return { rows: [], rowCount: 0 };
        row.status = 'processing';
        row.attempts += 1;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        const [phoneKey, rawPhone, refId, now] = params as [string, string, string, string];
        const existing = referrals.get(phoneKey);
        if (existing) {
          existing.raw_phone = rawPhone;
          existing.ref_id = refId;
          existing.updated_at = now;
        } else {
          referrals.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone,
            ref_id: refId,
            created_at: now,
            updated_at: now,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT ref_id FROM whatsapp_referrals/i.test(text)) {
        const [phoneKey] = params as [string];
        const row = referrals.get(phoneKey);
        return {
          rows: row ? ([{ ref_id: row.ref_id }] as unknown as T[]) : [],
          rowCount: row ? 1 : 0,
        };
      }

      if (/INSERT INTO whatsapp_opt_outs/i.test(text)) {
        const [phoneKey, rawPhone, source, reason, optedOutAt] = params as [
          string,
          string,
          string,
          string,
          string,
        ];
        optOuts.set(phoneKey, {
          phone_key: phoneKey,
          raw_phone: rawPhone,
          source,
          reason,
          opted_out_at: optedOutAt,
          is_opted_out: true,
        });
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_opt_outs/i.test(text)) {
        const [, phoneKey] = params as [string, string];
        const existing = optOuts.get(phoneKey);
        if (existing) existing.is_opted_out = false;
        return { rows: [], rowCount: existing ? 1 : 0 };
      }

      if (/UPDATE leads/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT[\s\S]*FROM whatsapp_consents/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT is_opted_out[\s\S]*FROM whatsapp_opt_outs/i.test(text)) {
        const existing = optOuts.get(String(params[0]));
        return existing
          ? { rows: [{ is_opted_out: existing.is_opted_out } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      throw new Error(`Unexpected mock DB SQL: ${text}`);
    },
  };

  return { runner, webhookEvents, referrals, optOuts };
}

function buildSuccessSendResult(req: WhatsAppSendRequest): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider: 'wanotifier',
    workflow: req.workflow,
    recipientPhone: normalizePhoneKey(req.destinationPhone) || req.destinationPhone,
    httpStatus: 200,
    providerMessageId: null,
    providerResponse: { status: 'success', message: 'Notification triggered' },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

function buildFailedSendResult(
  req: WhatsAppSendRequest,
  errorCode = 'HTTP_503',
  errorMessage = 'WANotifier upstream temporary outage'
): WhatsAppSendResult {
  return {
    ok: false,
    accepted: false,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'failed_transient',
    retryable: true,
    provider: 'wanotifier',
    workflow: req.workflow,
    recipientPhone: normalizePhoneKey(req.destinationPhone) || req.destinationPhone,
    httpStatus: 503,
    providerMessageId: null,
    providerResponse: { status: 'error', message: errorMessage },
    errorCategory: 'server_error',
    errorCode,
    errorMessage,
    attempts: 1,
  };
}

function signPayload(rawBody: Buffer | string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function startWebhookTestServer(deps: WaNotifierWebhookDeps) {
  const app = express();
  app.post(
    '/api/webhooks/wanotifier',
    express.raw({ type: '*/*', limit: '1mb' }),
    (req: Request, res: Response) => {
      void createWaNotifierWebhookHandler(deps)(req, res);
    }
  );
  app.use(express.json());

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('verifyWaNotifierSignature', () => {
  it('accepts valid lowercase and uppercase hex HMAC-SHA256 signatures and rejects invalid ones', () => {
    const secret = 'whsec_crestline_test_123';
    const rawBody = Buffer.from('{"event":"message.received","id":"1"}', 'utf8');
    const validHex = signPayload(rawBody, secret);

    assert.equal(verifyWaNotifierSignature(rawBody, validHex, secret), true);
    assert.equal(verifyWaNotifierSignature(rawBody, validHex.toUpperCase(), secret), true);
    assert.equal(verifyWaNotifierSignature(rawBody, `${validHex.slice(0, -1)}f`, secret), false);
    assert.equal(verifyWaNotifierSignature(rawBody, 'not-hex', secret), false);
    assert.equal(
      verifyWaNotifierSignature(Buffer.from('{"event":"message.received","id":"2"}'), validHex, secret),
      false
    );
  });
});

describe('POST /api/webhooks/wanotifier', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  function createDeps(overrides: Partial<WaNotifierWebhookDeps> = {}) {
    const db = createMockWebhookDb();
    const sentRequests: WhatsAppSendRequest[] = [];
    const secret = 'wanotifier_webhook_secret_test';

    const deps: WaNotifierWebhookDeps = {
      getWebhookSecret: () => secret,
      isProduction: () => false,
      getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
      updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
      findRecoverableEvents: (provider, limit) =>
        findRecoverableWebhookEvents(provider, limit, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      upsertWhatsAppReferral: (rawPhone, rawRefId) => upsertWhatsAppReferral(rawPhone, rawRefId, db.runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, db.runner),
      recordOptOut: (rawPhone, source, reason) => recordWhatsAppOptOut(rawPhone, source, reason, db.runner),
      clearOptOut: (rawPhone) => clearWhatsAppOptOut(rawPhone, db.runner),
      syncContactSubscription: (rawPhone, subStatus, eventType) =>
        syncProviderContactSubscription(rawPhone, subStatus, eventType, db.runner),
      sendWhatsAppNotification: async (req) => {
        sentRequests.push(req);
        return buildSuccessSendResult(req);
      },
      ...overrides,
    };

    return { db, sentRequests, secret, deps };
  }

  it('handles valid inbound message with referral marker, no marker (DIRECT), and preserves existing referral', async () => {
    const { db, sentRequests, secret, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    // 1. Valid inbound message matching documented WANotifier data.contact.whatsapp_number + data.message shape
    const bodyWithRef = JSON.stringify({
      event: 'message.received',
      timestamp: 1734500000,
      data: {
        account_id: 'acc_crestline_1',
        contact: {
          contact_id: 'cnt_9876543210',
          first_name: 'Rahul',
          whatsapp_number: '+919876543210',
        },
        message: {
          message_id: 'wamid.inbound.1',
          type: 'text',
          text: { body: 'Hi, share the webinar link [Ref:910000847301]' },
          timestamp: 1734500000,
        },
      },
    });
    const res1 = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-ref-1',
        'X-Notifier-Signature': signPayload(bodyWithRef, secret),
      },
      body: bodyWithRef,
    });
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as Record<string, unknown>;
    assert.equal(json1.ok, true);
    assert.equal(json1.ref, '910000847301');
    assert.equal(json1.templateSent, true);
    assert.equal(db.referrals.get('9876543210')?.ref_id, '910000847301');

    // 2. Follow-up from same phone without marker preserves existing referral
    const bodyFollowUp = JSON.stringify({
      event: 'message.received',
      data: {
        id: 'wamid.inbound.2',
        from: '919876543210',
        text: 'Send that link again please',
      },
    });
    const res2 = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-ref-2',
        'X-Notifier-Signature': signPayload(bodyFollowUp, secret),
      },
      body: bodyFollowUp,
    });
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as Record<string, unknown>;
    assert.equal(json2.ref, '910000847301');
    assert.equal(json2.templateSent, true);

    // 3. New phone without referral marker falls back to DIRECT
    const bodyDirect = JSON.stringify({
      event: 'message.received',
      data: {
        id: 'wamid.inbound.3',
        from: '919988776655',
        body: 'Hello there',
      },
    });
    const res3 = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-direct-3',
        'X-Notifier-Signature': signPayload(bodyDirect, secret),
      },
      body: bodyDirect,
    });
    assert.equal(res3.status, 200);
    const json3 = (await res3.json()) as Record<string, unknown>;
    assert.equal(json3.ref, 'DIRECT');
    assert.equal(json3.templateSent, true);
    assert.equal(db.referrals.has('9988776655'), false);

    assert.equal(sentRequests.length, 3);
    assert.equal(sentRequests[0].workflow, 'funnel_link_reply');
    assert.equal(
      (sentRequests[0].variables as { trackedUrl?: string }).trackedUrl,
      'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301'
    );
    assert.equal(
      (sentRequests[1].variables as { trackedUrl?: string }).trackedUrl,
      (sentRequests[0].variables as { trackedUrl?: string }).trackedUrl
    );
    assert.equal(
      (sentRequests[2].variables as { trackedUrl?: string }).trackedUrl,
      'https://crestline-webinar-funnel.onrender.com/?phone=9988776655&ref=DIRECT'
    );
    assert.equal(db.webhookEvents.length, 3);
    assert.ok(db.webhookEvents.every((row) => row.status === 'processed'));
  });

  it('rejects invalid signatures, missing signatures, and missing production secret without side effects', async () => {
    const { db, sentRequests, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    const payload = JSON.stringify({
      event: 'message.received',
      message: { from: '919876543210', text: 'Hi [Ref:910000847301]' },
    });

    const invalidRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-bad-sig',
        'X-Notifier-Signature': '0'.repeat(64),
      },
      body: payload,
    });
    assert.equal(invalidRes.status, 401);

    const missingRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-missing-sig',
      },
      body: payload,
    });
    assert.equal(missingRes.status, 401);
    assert.equal(db.webhookEvents.length, 0);
    assert.equal(sentRequests.length, 0);

    // Production without secret fails closed with 503
    const prodNoSecret = createDeps({
      getWebhookSecret: () => '',
      isProduction: () => true,
    });
    const prodSrv = await startWebhookTestServer(prodNoSecret.deps);
    serversToClose.push(prodSrv.close);

    const prodRes = await fetch(`${prodSrv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(prodRes.status, 503);
    assert.equal(prodNoSecret.sentRequests.length, 0);
  });

  it('deduplicates repeated webhook deliveries by persistent provider + delivery_id constraint', async () => {
    const { db, sentRequests, secret, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    const payload = JSON.stringify({
      event: 'message.received',
      message: { id: 'wamid.dup.1', from: '919876543210', text: 'Send video [Ref:910000847301]' },
    });
    const headers = {
      'Content-Type': 'application/json',
      'X-Notifier-Event': 'message.received',
      'X-Notifier-Delivery-Id': 'deliv-unique-100',
      'X-Notifier-Signature': signPayload(payload, secret),
    };

    const first = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers,
      body: payload,
    });
    const second = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers,
      body: payload,
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const secondJson = (await second.json()) as Record<string, unknown>;
    assert.equal(secondJson.duplicate, true);
    assert.equal(secondJson.deliveryId, 'deliv-unique-100');
    assert.equal(secondJson.status, 'processed');
    assert.equal(sentRequests.length, 1);
    assert.equal(db.webhookEvents.length, 1);
  });

  it('handles contact.created and contact.updated without replying and syncs subscription status', async () => {
    const { db, sentRequests, secret, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    const contactCreatedBody = JSON.stringify({
      event: 'contact.created',
      timestamp: 1734500001,
      data: {
        contact: {
          contact_id: 'cnt_asha',
          whatsapp_number: '+919876500011',
          first_name: 'Asha',
          status: 'unsubscribed',
        },
      },
    });
    const resCreated = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'contact.created',
        'X-Notifier-Delivery-Id': 'deliv-contact-created',
        'X-Notifier-Signature': signPayload(contactCreatedBody, secret),
      },
      body: contactCreatedBody,
    });
    assert.equal(resCreated.status, 200);
    const jsonCreated = (await resCreated.json()) as Record<string, unknown>;
    assert.equal(jsonCreated.contactSynced, true);
    assert.equal(db.optOuts.get('9876500011')?.is_opted_out, true);
    assert.equal(sentRequests.length, 0);

    const contactUpdatedBody = JSON.stringify({
      event: 'contact.updated',
      contact: {
        phone: '919876500011',
        status: 'subscribed',
      },
    });
    const resUpdated = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'contact.updated',
        'X-Notifier-Delivery-Id': 'deliv-contact-updated',
        'X-Notifier-Signature': signPayload(contactUpdatedBody, secret),
      },
      body: contactUpdatedBody,
    });
    assert.equal(resUpdated.status, 200);
    const jsonUpdated = (await resUpdated.json()) as Record<string, unknown>;
    assert.equal(jsonUpdated.reactivationBlocked, true);
    assert.equal(db.optOuts.get('9876500011')?.is_opted_out, true);
    assert.equal(sentRequests.length, 0);
    assert.equal(db.webhookEvents.length, 2);
    assert.ok(db.webhookEvents.every((row) => row.status === 'processed'));
  });

  it('ignores unsupported events and outbound events without replying', async () => {
    const { db, sentRequests, secret, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    const unsupportedBody = JSON.stringify({
      event: 'template.status.updated',
      status: 'APPROVED',
      template: 'funnel_link_reply',
    });
    const unsupportedRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'template.status.updated',
        'X-Notifier-Delivery-Id': 'deliv-unsupported-1',
        'X-Notifier-Signature': signPayload(unsupportedBody, secret),
      },
      body: unsupportedBody,
    });
    assert.equal(unsupportedRes.status, 200);
    assert.equal(((await unsupportedRes.json()) as Record<string, unknown>).ignored, true);

    const outboundBody = JSON.stringify({
      event: 'message.received',
      message: {
        id: 'wamid.outbound.1',
        direction: 'outbound',
        fromMe: true,
        from: '919876543210',
        text: 'Bot automated echo',
      },
    });
    const outboundRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-outbound-1',
        'X-Notifier-Signature': signPayload(outboundBody, secret),
      },
      body: outboundBody,
    });
    assert.equal(outboundRes.status, 200);
    assert.equal(((await outboundRes.json()) as Record<string, unknown>).ignored, true);

    assert.equal(sentRequests.length, 0);
    assert.equal(db.webhookEvents.length, 2);
    assert.ok(db.webhookEvents.every((row) => row.status === 'ignored'));
  });

  it('rejects malformed signed JSON with 400 and does not acknowledge DB persistence failures', async () => {
    const { db, sentRequests, secret, deps } = createDeps();
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    const malformed = '{"event":"message.received", bad_json';
    const badJsonRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-malformed-1',
        'X-Notifier-Signature': signPayload(malformed, secret),
      },
      body: malformed,
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal(db.webhookEvents.length, 0);
    assert.equal(sentRequests.length, 0);

    // 1. DB claim failure -> 500
    const claimFailDeps = createDeps({
      claimEvent: async () => {
        throw new Error('PostgreSQL connection refused');
      },
    });
    const claimFailSrv = await startWebhookTestServer(claimFailDeps.deps);
    serversToClose.push(claimFailSrv.close);

    const validBody = JSON.stringify({
      event: 'message.received',
      message: { id: 'wamid.dbfail.1', from: '919876543210', text: 'Hi [Ref:910000847301]' },
    });
    const claimFailRes = await fetch(`${claimFailSrv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-dbfail-1',
        'X-Notifier-Signature': signPayload(validBody, claimFailDeps.secret),
      },
      body: validBody,
    });
    assert.equal(claimFailRes.status, 500);
    assert.equal(claimFailDeps.sentRequests.length, 0);

    // 2. DB error during referral write -> marks event failed & returns 500 (never 200)
    const writeFailDeps = createDeps({
      upsertWhatsAppReferral: async () => {
        throw new Error('Disk full on DB node');
      },
    });
    const writeFailSrv = await startWebhookTestServer(writeFailDeps.deps);
    serversToClose.push(writeFailSrv.close);

    const writeFailRes = await fetch(`${writeFailSrv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-dbfail-2',
        'X-Notifier-Signature': signPayload(validBody, writeFailDeps.secret),
      },
      body: validBody,
    });
    assert.equal(writeFailRes.status, 500);
    assert.equal(writeFailDeps.db.webhookEvents.length, 1);
    assert.equal(writeFailDeps.db.webhookEvents[0].status, 'failed');
    assert.match(writeFailDeps.db.webhookEvents[0].error_details || '', /Disk full on DB node/);
  });

  it('records STOP opt-out without sending funnel reply and recovers failed deliveries via durable replay', async () => {
    let shouldFailSend = true;
    const { db, sentRequests, secret, deps } = createDeps({
      sendWhatsAppNotification: async (req) => {
        sentRequests.push(req);
        if (shouldFailSend) {
          return buildFailedSendResult(req);
        }
        return buildSuccessSendResult(req);
      },
    });
    const srv = await startWebhookTestServer(deps);
    serversToClose.push(srv.close);

    // 1. Outbound send fails -> persisted as failed with queuedForRecovery for cron replay
    const body = JSON.stringify({
      event: 'message.received',
      message: { id: 'wamid.rec.1', from: '919876543210', text: 'Send link [Ref:910000847301]' },
    });
    const res = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-recover-1',
        'X-Notifier-Signature': signPayload(body, secret),
      },
      body,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.templateSent, false);
    assert.equal(json.queuedForRecovery, true);
    assert.equal(db.webhookEvents[0].status, 'failed');
    assert.equal(db.webhookEvents[0].attempts, 1);

    // 2. Provider recovers -> cron replay succeeds and transitions row to processed
    shouldFailSend = false;
    const recovery = await recoverPendingWaNotifierWebhooks(deps);
    assert.deepEqual(recovery, { attempted: 1, recovered: 1 });
    assert.equal(db.webhookEvents[0].status, 'processed');
    assert.equal(db.webhookEvents[0].attempts, 2);
    assert.equal(sentRequests.length, 2);

    // 3. STOP message opts out without calling outbound send
    const stopBody = JSON.stringify({
      event: 'message.received',
      message: { id: 'wamid.stop.1', from: '919876543210', text: 'STOP' },
    });
    const stopRes = await fetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-stop-1',
        'X-Notifier-Signature': signPayload(stopBody, secret),
      },
      body: stopBody,
    });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as Record<string, unknown>;
    assert.equal(stopJson.optedOut, true);
    assert.equal(stopJson.templateSent, false);
    assert.equal(db.optOuts.get('9876543210')?.is_opted_out, true);
    assert.equal(sentRequests.length, 2);
  });
});
