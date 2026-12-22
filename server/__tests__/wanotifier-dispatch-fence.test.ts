import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  acquireWebhookDispatchFence,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  claimRecoverableWebhookEvent,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  markStaleDispatchedWebhookEventsUncertain,
  type QueryRunner,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
  type WebhookEventStatus,
} from '../db.ts';
import {
  FUNNEL_LINK_REPLY_PURPOSE,
  SERVICE_WINDOW_DURATION_MS,
} from '../wanotifierMessaging.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
} from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';

const SECRET = 'whsec_dispatch_fence_test_123456';
const API_KEY = 'wn_fence_test_api_key_998877';
const BASE_NOW_MS = Date.parse('2026-12-22T10:00:00.000Z');

function sign(raw: string): string {
  return crypto.createHmac('sha256', SECRET).update(raw, 'utf8').digest('hex');
}

function createFenceMockDb(initialNowMs = BASE_NOW_MS) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const rows: WebhookEventRow[] = [];
  const referrals = new Map<string, string>();
  let failNextFenceWrite = false;

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      // Logical message ID dedup insert
      if (/INSERT INTO webhook_events[\s\S]*'message\.received\.dedup'/i.test(text)) {
        const [provider, deliveryId, recoveryJson] = params as [string, string, string];
        if (rows.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextId++,
          provider,
          delivery_id: deliveryId,
          event_type: 'message.received.dedup',
          phone_key: null,
          ref_id: null,
          recovery_payload: JSON.parse(recoveryJson),
          status: 'processed',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: new Date(nowMs).toISOString(),
        };
        rows.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT recovery_payload->>'winnerDeliveryId'/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        const winner =
          (existing?.recovery_payload as { winnerDeliveryId?: string | null } | null)
            ?.winnerDeliveryId ?? null;
        return { rows: existing ? ([{ winner }] as unknown as T[]) : [], rowCount: existing ? 1 : 0 };
      }

      // Atomic pre-dispatch fence UPDATE
      if (/UPDATE webhook_events\s+SET recovery_payload = \$2::jsonb/i.test(text)) {
        if (failNextFenceWrite) {
          failNextFenceWrite = false;
          throw new Error('Simulated ambiguous DB commit error');
        }
        const [id, recoveryJson, phoneKey, refId] = params as [
          number,
          string,
          string | null,
          string | null,
        ];
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const p = (row.recovery_payload || {}) as Record<string, unknown>;
        const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
        const eligible =
          row.status === 'processing' &&
          p.recoverable !== false &&
          !['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state) &&
          !p.dispatchOwner;
        if (!eligible) return { rows: [], rowCount: 0 };
        row.recovery_payload = JSON.parse(recoveryJson);
        if (phoneKey !== null) row.phone_key = phoneKey;
        if (refId !== null) row.ref_id = refId;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      // Stale dispatch_started / legacy processing -> uncertain_manual_review
      if (/LEGACY_PROCESSING_UNCERTAIN/i.test(text)) {
        const [provider, limit] = params as [string, number];
        const cutoff = nowMs - 2 * 60 * 1000;
        const matched = rows
          .filter((r) => {
            if (r.provider !== provider || r.event_type !== 'message.received') return false;
            if (r.status !== 'processing') return false;
            if (new Date(r.received_at).getTime() > cutoff) return false;
            const p = (r.recovery_payload || {}) as Record<string, unknown>;
            return (
              p.dispatchState === 'dispatch_started' ||
              Boolean(p.dispatchOwner) ||
              p.dispatchState === undefined ||
              p.dispatchState === null
            );
          })
          .slice(0, limit);
        for (const r of matched) {
          const p = (r.recovery_payload || {}) as Record<string, unknown>;
          const wasStarted = p.dispatchState === 'dispatch_started';
          r.status = 'failed';
          r.error_details = wasStarted
            ? 'DISPATCH_INTERRUPTED_UNCERTAIN: Process stopped after dispatch fence committed; manual review required (no auto-resend).'
            : 'LEGACY_PROCESSING_UNCERTAIN: Stale processing row lacks pre-dispatch fence metadata; manual review required (no auto-resend).';
          r.recovery_payload = {
            ...p,
            recoverable: false,
            dispatchState: 'uncertain_manual_review',
            dispatchOwner: null,
            uncertainMarkedAtIso: new Date(nowMs).toISOString(),
          };
        }
        return {
          rows: matched.map((r) => ({ id: r.id } as unknown as T)),
          rowCount: matched.length,
        };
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
        if (rows.some((r) => r.provider === provider && r.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: recoveryJson ? JSON.parse(recoveryJson) : null,
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        rows.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/SELECT status FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        return {
          rows: existing ? ([{ status: existing.status }] as unknown as T[]) : [],
          rowCount: existing ? 1 : 0,
        };
      }

      if (/SELECT id, status, received_at FROM webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        const existing = rows.find((r) => r.provider === provider && r.delivery_id === deliveryId);
        return {
          rows: existing
            ? ([{ id: existing.id, status: existing.status, received_at: existing.received_at }] as unknown as T[])
            : [],
          rowCount: existing ? 1 : 0,
        };
      }

      // Guarded status update (expectedDispatchOwner)
      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const [id, status, phoneKey, refId, errorDetails, isTerminal, payloadOrClear, expectedOwner] =
          params as [
            number,
            WebhookEventStatus,
            string | null,
            string | null,
            string | null,
            boolean,
            string | boolean | undefined,
            string | null | undefined,
          ];
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        if (expectedOwner) {
          const curOwner =
            (row.recovery_payload as { dispatchOwner?: string | null } | null)?.dispatchOwner ?? null;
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
        if (isTerminal) row.processed_at = new Date(nowMs).toISOString();
        return { rows: [], rowCount: 1 };
      }

      if (/FROM webhook_events\s+WHERE provider = \$1/i.test(text)) {
        const [provider, limit] = params as [string, number];
        const cutoff = nowMs - 2 * 60 * 1000;
        const matched = rows
          .filter((r) => {
            if (r.provider !== provider || r.event_type !== 'message.received') return false;
            if (!r.recovery_payload || r.attempts >= 5) return false;
            const p = r.recovery_payload as Record<string, unknown>;
            if (p.recoverable === false) return false;
            const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
            if (['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state)) {
              return false;
            }
            if (p.dispatchOwner) return false;
            if (r.status === 'received' || r.status === 'failed') return true;
            if (r.status === 'processing') {
              return new Date(r.received_at).getTime() <= cutoff && p.dispatchState === 'pending';
            }
            return false;
          })
          .slice(0, limit);
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const [id] = params as [number];
        const cutoff = nowMs - 2 * 60 * 1000;
        const row = rows.find((r) => r.id === id);
        if (!row) return { rows: [], rowCount: 0 };
        const p = (row.recovery_payload || {}) as Record<string, unknown>;
        if (p.recoverable === false) return { rows: [], rowCount: 0 };
        const state = typeof p.dispatchState === 'string' ? p.dispatchState : 'pending';
        if (['dispatch_started', 'completed', 'uncertain_manual_review'].includes(state)) {
          return { rows: [], rowCount: 0 };
        }
        if (p.dispatchOwner) return { rows: [], rowCount: 0 };
        const eligible =
          row.status === 'received' ||
          row.status === 'failed' ||
          (row.status === 'processing' &&
            new Date(row.received_at).getTime() <= cutoff &&
            p.dispatchState === 'pending');
        if (!eligible) return { rows: [], rowCount: 0 };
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

      throw new Error(`Unexpected SQL in fence mock DB: ${text}`);
    },
  };

  return {
    runner,
    rows,
    referrals,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    failNextFence: () => {
      failNextFenceWrite = true;
    },
  };
}

function makeInboundPayload(deliveryMsgId: string, createdIso: string) {
  return JSON.stringify({
    event: 'message.received',
    data: {
      message: {
        from: '+919876543210',
        wa_message_id: deliveryMsgId,
        created_datetime: createdIso,
        message: { body: 'Send info [Ref:910000847301]' },
      },
      contact: {
        first_name: 'Kiran',
        whatsapp_number: '+919876543210',
      },
    },
  });
}

describe('Atomic Pre-Dispatch Fence & Crash-Recovery Duplicate Prevention', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  async function startServer(
    db: ReturnType<typeof createFenceMockDb>,
    fetchImpl: typeof fetch
  ) {
    const waSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_API_KEY: API_KEY,
        WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/retired-never-call',
      }),
      getNowMs: db.getNowMs,
      maxAttempts: 1,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      fetchImpl,
    });

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => SECRET,
          getNowMs: db.getNowMs,
          getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, db.runner),
          acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
          updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
          upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
          sendWhatsAppNotification: (reqPayload) => waSvc.sendNotification(reqPayload),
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
    return { baseUrl: `http://127.0.0.1:${addr.port}`, waSvc };
  }

  it('1 & 12 & 15. dispatches normally once, preserves audit evidence, never marks delivered, and never calls Marketing template', async () => {
    const db = createFenceMockDb();
    let messagingCalls = 0;
    let templateCalls = 0;
    const { baseUrl } = await startServer(db, (async (url) => {
      if (String(url).includes('/webhooks/')) templateCalls += 1;
      else messagingCalls += 1;
      return new Response(JSON.stringify({ error: false, id: 'wn_ok_1' }), { status: 200 });
    }) as typeof fetch);

    const body = makeInboundPayload('wamid.fence.1', new Date(BASE_NOW_MS - 30_000).toISOString());
    const res = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-fence-1',
        'X-Notifier-Signature': sign(body),
      },
      body,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.sessionReplySent, true);
    assert.equal(json.providerAccepted, true);
    assert.equal(json.deliveryConfirmed, false);
    assert.equal(messagingCalls, 1);
    assert.equal(templateCalls, 0);

    const row = db.rows.find((r) => r.delivery_id === 'deliv-fence-1')!;
    const p = row.recovery_payload as {
      dispatchState: string;
      recoverable: boolean;
      audit: { replyPurpose: string; deliveryConfirmed: boolean; providerAccepted: boolean };
    };
    assert.equal(row.status, 'processed');
    assert.equal(p.dispatchState, 'completed');
    assert.equal(p.recoverable, false);
    assert.equal(p.audit.replyPurpose, FUNNEL_LINK_REPLY_PURPOSE);
    assert.equal(p.audit.providerAccepted, true);
    assert.equal(p.audit.deliveryConfirmed, false);
  });

  it('2. blocks concurrent workers AND distinct X-Notifier-Delivery-Id for the same wa_message_id', async () => {
    const db = createFenceMockDb();
    let messagingCalls = 0;
    const { baseUrl } = await startServer(db, (async () => {
      messagingCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ error: false, id: 'wn_once' }), { status: 200 });
    }) as typeof fetch);

    const body = makeInboundPayload('wamid.same.msg.99', new Date(BASE_NOW_MS - 30_000).toISOString());
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-A',
          'X-Notifier-Signature': sign(body),
        },
        body,
      }),
      fetch(`${baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-B',
          'X-Notifier-Signature': sign(body),
        },
        body,
      }),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(messagingCalls, 1);

    const j1 = (await r1.json()) as Record<string, unknown>;
    const j2 = (await r2.json()) as Record<string, unknown>;
    const dupCount = [j1, j2].filter((j) => j.duplicate === true).length;
    assert.equal(dupCount, 1);
  });

  it('3, 4, 5, 6 & 7. handles crashes before/after dispatch marker, stale recovery, and provider redelivery safely', async () => {
    const db = createFenceMockDb();
    let messagingCalls = 0;
    const { baseUrl, waSvc } = await startServer(db, (async () => {
      messagingCalls += 1;
      return new Response(JSON.stringify({ error: false, id: 'wn_rec' }), { status: 200 });
    }) as typeof fetch);

    const inboundIso = new Date(BASE_NOW_MS - 60_000).toISOString();

    // Case 3: Crash BEFORE dispatch marker committed (row remains pending, received >2m ago) -> recoverable!
    db.rows.push({
      id: 10,
      provider: 'wanotifier',
      delivery_id: 'deliv-crash-before-fence',
      event_type: 'message.received',
      phone_key: '9876543210',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876543210',
        rawPhone: '+919876543210',
        recipientName: 'Asha',
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: 'deliv-crash-before-fence',
        recoverable: true,
        dispatchState: 'pending',
        dispatchOwner: null,
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'deliv-crash-before-fence',
          inboundTimestampIso: inboundIso,
          inboundTimestampSource: 'data.message.created_datetime',
          serviceWindowExpiresAtIso: new Date(Date.parse(inboundIso) + SERVICE_WINDOW_DURATION_MS).toISOString(),
          replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
        },
      },
      status: 'processing',
      error_details: null,
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 5 * 60_000).toISOString(),
      processed_at: null,
    });

    // Cases 4 & 5: Crash AFTER dispatch_started marker committed (whether before or after HTTP call)
    db.rows.push({
      id: 11,
      provider: 'wanotifier',
      delivery_id: 'deliv-crash-after-fence',
      event_type: 'message.received',
      phone_key: '9876543211',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876543211',
        rawPhone: '+919876543211',
        recipientName: 'Rohan',
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: 'deliv-crash-after-fence',
        recoverable: false,
        dispatchState: 'dispatch_started',
        dispatchOwner: 'owner-crashed-uuid',
        dispatchStartedAtIso: new Date(BASE_NOW_MS - 5 * 60_000).toISOString(),
      },
      status: 'processing',
      error_details: null,
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 5 * 60_000).toISOString(),
      processed_at: null,
    });

    // Case 6: Run recovery — case 3 recovers (1 send); case 4/5 transitions to uncertain_manual_review (0 sends!)
    const recovery = await recoverPendingWaNotifierWebhooks({
      getNowMs: db.getNowMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      sendWhatsAppNotification: (reqPayload) => waSvc.sendNotification(reqPayload),
    });

    assert.equal(messagingCalls, 1);
    assert.deepEqual(recovery, { attempted: 1, recovered: 1, expired: 0, markedUncertain: 1 });
    assert.equal(db.rows.find((r) => r.id === 10)?.status, 'processed');

    const crashedRow = db.rows.find((r) => r.id === 11)!;
    assert.equal(crashedRow.status, 'failed');
    assert.equal((crashedRow.recovery_payload as { dispatchState: string }).dispatchState, 'uncertain_manual_review');
    assert.equal((crashedRow.recovery_payload as { recoverable: boolean }).recoverable, false);
    assert.match(crashedRow.error_details || '', /DISPATCH_INTERRUPTED_UNCERTAIN/);

    // Case 7: Provider webhook redelivery for the crashed-after-fence event MUST be deduplicated (0 sends)
    const redelivBody = makeInboundPayload('wamid.crashed.11', inboundIso);
    const redelivRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-crash-after-fence',
        'X-Notifier-Signature': sign(redelivBody),
      },
      body: redelivBody,
    });
    assert.equal(redelivRes.status, 200);
    assert.equal(((await redelivRes.json()) as { duplicate?: boolean }).duplicate, true);
    assert.equal(messagingCalls, 1);
  });

  it('8. does NOT send HTTP request when pre-dispatch fence DB write throws or is ambiguous', async () => {
    const db = createFenceMockDb();
    let messagingCalls = 0;
    const { baseUrl } = await startServer(db, (async () => {
      messagingCalls += 1;
      return new Response(JSON.stringify({ error: false }), { status: 200 });
    }) as typeof fetch);

    db.failNextFence();
    const body = makeInboundPayload('wamid.fence.err.8', new Date(BASE_NOW_MS - 30_000).toISOString());
    const res = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-fence-err-8',
        'X-Notifier-Signature': sign(body),
      },
      body,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.dispatchFenceBlocked, true);
    assert.equal(json.sessionReplySent, false);
    assert.equal(messagingCalls, 0);
  });

  it('9, 10 & 11. blocks retries on timeout/429 and requires fresh window + ownership on any permitted retry', async () => {
    let clockMs = BASE_NOW_MS;
    let attempts = 0;
    let fenceReacquireCalls = 0;

    // Timeout / HTTP 429 never auto-retry
    const noRetrySvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: API_KEY }),
      getNowMs: () => clockMs,
      maxAttempts: 3,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      fetchImpl: (async () => {
        attempts += 1;
        return new Response(JSON.stringify({ error: true, message: 'Rate limited' }), { status: 429 });
      }) as typeof fetch,
    });
    const res429 = await noRetrySvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: {
        isAuthenticatedInbound: true,
        sourceEventId: 'del-429',
        inboundTimestampIso: new Date(BASE_NOW_MS - 60_000).toISOString(),
        inboundTimestampSource: 'data.message.created_datetime',
        replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
      },
      variables: { trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });
    assert.equal(attempts, 1);
    assert.equal(res429.state, 'uncertain_timeout');
    assert.equal(res429.retryable, false);

    // Definitive pre-send rejection cannot retry when retry fence is denied
    let mockAttempts = 0;
    const deniedRetrySvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true', WANOTIFIER_API_KEY: API_KEY }),
      getNowMs: () => clockMs,
      maxAttempts: 2,
      retryDelayMs: 0,
      checkOptOut: async () => false,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      logAttempt: async () => 1,
      sendSessionAdapter: async () => {
        mockAttempts += 1;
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
          errorMessage: 'Not sent',
        };
      },
    });
    const deniedRes = await deniedRetrySvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      serviceWindow: {
        isAuthenticatedInbound: true,
        sourceEventId: 'del-retry-fence',
        inboundTimestampIso: new Date(BASE_NOW_MS - 60_000).toISOString(),
        inboundTimestampSource: 'data.message.created_datetime',
        replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
      },
      variables: { trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
      acquireRetryDispatchFence: async () => {
        fenceReacquireCalls += 1;
        return false;
      },
    });
    assert.equal(mockAttempts, 1);
    assert.equal(fenceReacquireCalls, 1);
    assert.equal(deniedRes.errorCode, 'DISPATCH_FENCE_NOT_ACQUIRED');
  });

  it('13. prevents a stale worker from overwriting a newer terminal or uncertain outcome', async () => {
    const db = createFenceMockDb();
    db.rows.push({
      id: 20,
      provider: 'wanotifier',
      delivery_id: 'deliv-stale-owner',
      event_type: 'message.received',
      phone_key: '9876543210',
      ref_id: 'DIRECT',
      recovery_payload: {
        recoverable: false,
        dispatchState: 'uncertain_manual_review',
        dispatchOwner: null,
      },
      status: 'failed',
      error_details: 'DISPATCH_INTERRUPTED_UNCERTAIN',
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 10 * 60_000).toISOString(),
      processed_at: null,
    });

    const updated = await updateDurableWebhookEventStatus(
      20,
      {
        status: 'processed',
        errorDetails: null,
        expectedDispatchOwner: 'stale-worker-uuid',
        replacementRecoveryPayload: { recoverable: false, dispatchState: 'completed' },
      },
      db.runner
    );
    assert.equal(updated, false);
    assert.equal(db.rows[0].status, 'failed');
    assert.equal(db.rows[0].error_details, 'DISPATCH_INTERRUPTED_UNCERTAIN');
  });

  it('14. conservatively moves legacy pending/processing events (without dispatchState) to manual review with zero sends', async () => {
    const db = createFenceMockDb();
    let messagingCalls = 0;
    const { waSvc } = await startServer(db, (async () => {
      messagingCalls += 1;
      return new Response(JSON.stringify({ error: false }), { status: 200 });
    }) as typeof fetch);

    // Legacy stale processing row (no dispatchState)
    db.rows.push({
      id: 30,
      provider: 'wanotifier',
      delivery_id: 'deliv-legacy-processing',
      event_type: 'message.received',
      phone_key: '9876543210',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876543210',
        rawPhone: '+919876543210',
        parsedRefId: 'DIRECT',
        optAction: null,
      },
      status: 'processing',
      error_details: null,
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 10 * 60_000).toISOString(),
      processed_at: null,
    });

    // Legacy failed/pending row (no dispatchState)
    db.rows.push({
      id: 31,
      provider: 'wanotifier',
      delivery_id: 'deliv-legacy-failed',
      event_type: 'message.received',
      phone_key: '9876543211',
      ref_id: 'DIRECT',
      recovery_payload: {
        phoneKey: '9876543211',
        rawPhone: '+919876543211',
        parsedRefId: 'DIRECT',
        optAction: null,
        recoverable: true,
      },
      status: 'failed',
      error_details: 'HTTP_503',
      attempts: 1,
      received_at: new Date(BASE_NOW_MS - 5 * 60_000).toISOString(),
      processed_at: null,
    });

    const res = await recoverPendingWaNotifierWebhooks({
      getNowMs: db.getNowMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, db.runner),
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, db.runner),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, db.runner),
      acquireDispatchFence: (id, input) => acquireWebhookDispatchFence(id, input, db.runner),
      updateEventStatus: (id, u) => updateDurableWebhookEventStatus(id, u, db.runner),
      upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
      findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
      sendWhatsAppNotification: (reqPayload) => waSvc.sendNotification(reqPayload),
    });

    assert.equal(messagingCalls, 0);
    assert.deepEqual(res, { attempted: 0, recovered: 0, expired: 0, markedUncertain: 2 });
    assert.match(db.rows[0].error_details || '', /LEGACY_PROCESSING_UNCERTAIN/);
    assert.match(db.rows[1].error_details || '', /LEGACY_PENDING_UNCERTAIN/);
    assert.equal((db.rows[0].recovery_payload as { recoverable: boolean }).recoverable, false);
    assert.equal((db.rows[1].recovery_payload as { recoverable: boolean }).recoverable, false);
  });
});
