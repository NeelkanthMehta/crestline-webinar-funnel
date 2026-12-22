import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import {
  claimWebhookDedupKey,
  clearWhatsAppOptOut,
  isWhatsAppPhoneOptedOut,
  logWhatsAppMessageAttempt,
  type QueryRunner,
  recordWhatsAppOptOut,
  type WhatsAppMessageLogEntry,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { detectInboundOptAction } from '../webhookUtils.ts';
import { createWhatsAppService } from '../whatsapp.ts';

function createConsentMockRunner() {
  const optOuts = new Map<
    string,
    { phone_key: string; is_opted_out: boolean; source: string; opted_out_at: string; resubscribed_at: string | null }
  >();
  const leadsOptOutUpdates: Array<{ now: string; phoneKey: string; optedOut: boolean }> = [];
  const downlineUpdates: string[] = [];
  const dedup = new Map<string, { ref_id: string; expires_at: number }>();
  const messageLogs: Array<Record<string, unknown>> = [];

  const runner: QueryRunner = {
    async query<T>(text: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO whatsapp_opt_outs/i.test(text)) {
        const [phoneKey, , source, , now] = params as [string, string, string, string, string];
        optOuts.set(phoneKey, {
          phone_key: phoneKey,
          is_opted_out: true,
          source,
          opted_out_at: now,
          resubscribed_at: null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE leads[\s\S]*SET whatsapp_opt_out = TRUE/i.test(text)) {
        const [now, phoneKey] = params as [string, string];
        leadsOptOutUpdates.push({ now, phoneKey, optedOut: true });
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_opt_outs[\s\S]*is_opted_out = FALSE/i.test(text)) {
        const [now, phoneKey] = params as [string, string];
        const existing = optOuts.get(phoneKey);
        if (existing && existing.is_opted_out) {
          existing.is_opted_out = false;
          existing.resubscribed_at = now;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE leads[\s\S]*SET whatsapp_opt_out = FALSE/i.test(text)) {
        const [phoneKey] = params as [string];
        leadsOptOutUpdates.push({ now: new Date().toISOString(), phoneKey, optedOut: false });
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE downlines/i.test(text)) {
        downlineUpdates.push(text);
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT is_opted_out FROM whatsapp_opt_outs/i.test(text)) {
        const [phoneKey] = params as [string];
        const existing = optOuts.get(phoneKey);
        return existing
          ? { rows: [{ is_opted_out: existing.is_opted_out } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO whatsapp_webhook_dedup/i.test(text)) {
        const [dedupKey, , refId, expiresAtIso] = params as [string, string, string, string];
        const existing = dedup.get(dedupKey);
        if (!existing || existing.expires_at <= Date.now()) {
          dedup.set(dedupKey, { ref_id: refId, expires_at: Date.parse(expiresAtIso) });
          return { rows: [{ dedup_key: dedupKey } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT ref_id FROM whatsapp_webhook_dedup/i.test(text)) {
        const [dedupKey] = params as [string];
        const existing = dedup.get(dedupKey);
        return existing
          ? { rows: [{ ref_id: existing.ref_id } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO whatsapp_message_logs/i.test(text)) {
        messageLogs.push({ params });
        return { rows: [{ id: messageLogs.length } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in consent mock runner: ${text}`);
    },
  };

  return { optOuts, leadsOptOutUpdates, downlineUpdates, dedup, messageLogs, runner };
}

describe('DB consent, cross-role isolation, persistent dedup & message log helpers', () => {
  it('records and clears Lead WA opt-outs WITHOUT ever touching downlines table', async () => {
    const { optOuts, leadsOptOutUpdates, downlineUpdates, runner } = createConsentMockRunner();

    assert.equal(await isWhatsAppPhoneOptedOut('+91 9876543210', runner), false);
    assert.equal(await recordWhatsAppOptOut('+91 9876543210', 'inbound_keyword', 'STOP', runner), true);
    assert.equal(await isWhatsAppPhoneOptedOut('919876543210', runner), true);
    assert.equal(optOuts.get('9876543210')?.source, 'inbound_keyword');
    assert.equal(leadsOptOutUpdates.length, 1);
    assert.equal(leadsOptOutUpdates[0].optedOut, true);
    assert.equal(downlineUpdates.length, 0, 'Lead STOP must NEVER touch downlines');

    assert.equal(await clearWhatsAppOptOut('9876543210', runner), true);
    assert.equal(await isWhatsAppPhoneOptedOut('9876543210', runner), false);
    assert.equal(leadsOptOutUpdates[1].optedOut, false);
    assert.equal(downlineUpdates.length, 0, 'Lead START must NEVER touch downlines');
  });

  it('atomically claims webhook dedup keys and blocks duplicates until expiry', async () => {
    const { dedup, runner } = createConsentMockRunner();

    const first = await claimWebhookDedupKey('msg:wamid.1', 'wanotifier', 'DL01', 60_000, runner);
    assert.deepEqual(first, { claimed: true, existingRef: null });

    const second = await claimWebhookDedupKey('msg:wamid.1', 'wanotifier', 'DL01', 60_000, runner);
    assert.deepEqual(second, { claimed: false, existingRef: 'DL01' });

    dedup.set('msg:wamid.1', { ref_id: 'DL01', expires_at: Date.now() - 1000 });
    const third = await claimWebhookDedupKey('msg:wamid.1', 'wanotifier', 'DL02', 60_000, runner);
    assert.deepEqual(third, { claimed: true, existingRef: null });
  });

  it('logs message attempts into whatsapp_message_logs with channel & recipient_role', async () => {
    const { messageLogs, runner } = createConsentMockRunner();
    const id = await logWhatsAppMessageAttempt(
      {
        channel: 'whatsapp',
        recipientRole: 'lead',
        workflow: 'crestline_booking_confirmation_lead',
        provider: 'wanotifier',
        phoneKey: '9876543210',
        leadId: 12,
        status: 'uncertain_timeout',
        accepted: false,
        deliveryConfirmed: false,
        retryable: false,
        errorCode: 'REQUEST_TIMEOUT',
        errorMessage: 'Timed out',
        attempts: 1,
      },
      runner
    );
    assert.equal(id, 1);
    assert.equal(messageLogs.length, 1);
  });
});

describe('Opt-out suppression, fail-closed safety, timeout safety & secret redaction', () => {
  it('suppresses outbound sends for opted-out phones without calling WANotifier and logs attempt', async () => {
    let fetchCalled = false;
    const logged: WhatsAppMessageLogEntry[] = [];

    const svc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/secret-token',
      }),
      checkOptOut: async (phoneKey) => phoneKey === '9876543210',
      logAttempt: async (entry) => {
        logged.push(entry);
        return 1;
      },
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const res = await svc.sendNotification({
      workflow: 'crestline_reminder_final_lead',
      destinationPhone: '+91 9876543210',
      leadId: 99,
      variables: {
        leadName: 'Aarav',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        joinUrl: 'https://cal.id/x',
      },
    });

    assert.equal(fetchCalled, false);
    assert.equal(res.state, 'suppressed_opt_out');
    assert.equal(res.errorCode, 'RECIPIENT_OPTED_OUT');
    assert.equal(logged.length, 1);
    assert.equal(logged[0].leadId, 99);
  });

  it('does not auto-retry on timeout and redacts URLs/keys in error messages', async () => {
    let fetchCount = 0;
    const timeoutSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/secret-xyz?key=topsecret',
      }),
      timeoutMs: 100,
      maxAttempts: 3,
      fetchImpl: (async (_input, init) => {
        fetchCount += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as typeof fetch,
    });

    const timeoutRes = await timeoutSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rohan', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(fetchCount, 1);
    assert.equal(timeoutRes.state, 'uncertain_timeout');
    assert.equal(timeoutRes.retryable, false);

    const redactSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/secret-xyz',
      }),
      maxAttempts: 1,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'BAD_REQUEST',
              message: 'Failed calling https://app.wanotifier.com/webhooks/secret-xyz?key=mysecret123',
            },
          }),
          { status: 400 }
        )) as typeof fetch,
    });

    const redactRes = await redactSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rohan', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(redactRes.errorMessage?.includes('mysecret123'), false);
    assert.equal(redactRes.errorMessage?.includes('[redacted-url]'), true);
  });
});

describe('WANotifier inbound STOP/START keyword handling & lead consent persistence', () => {
  it('detects STOP/UNSUBSCRIBE and START/RESTART keywords accurately', () => {
    assert.equal(detectInboundOptAction(['STOP']), 'opt_out');
    assert.equal(detectInboundOptAction(['unsubscribe!']), 'opt_out');
    assert.equal(detectInboundOptAction(['START']), 'opt_in');
    assert.equal(detectInboundOptAction(['Hi, STOP sending?']), null);
  });

  it('records STOP opt-out on signed WANotifier webhook without sending funnel link and persists lead consent', async () => {
    const secret = 'test-webhook-secret-123456';
    const optOutCalls: Array<{ phone: string; source?: string }> = [];
    const clearCalls: string[] = [];
    let outboundCalls = 0;
    const insertedLeads: Array<unknown[]> = [];
    const seen = new Set<string>();

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      createWaNotifierWebhookHandler({
        getWebhookSecret: () => secret,
        getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        claimEvent: async ({ deliveryId }) => {
          if (seen.has(deliveryId)) return { claimed: false, existingStatus: 'processed' };
          seen.add(deliveryId);
          return { claimed: true, id: seen.size };
        },
        claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'mock' }),
        acquireDispatchFence: async () => true,
        updateEventStatus: async () => true,
        upsertWhatsAppReferral: async () => true,
        findWhatsAppReferralByPhone: async () => null,
        recordOptOut: async (rawPhone, source) => {
          optOutCalls.push({ phone: rawPhone, source });
          return true;
        },
        clearOptOut: async (rawPhone) => {
          clearCalls.push(rawPhone);
          return true;
        },
        suppressPendingJobs: async () => 0,
        sendWhatsAppNotification: (async () => {
          outboundCalls += 1;
          return {
            ok: true,
            accepted: true,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: 'accepted',
            retryable: false,
            provider: 'wanotifier',
            workflow: 'funnel_link_reply',
            recipientPhone: '919876543210',
            httpStatus: 200,
            providerMessageId: null,
            providerResponse: null,
            errorCategory: null,
            errorCode: null,
            errorMessage: null,
            attempts: 1,
          };
        }) as unknown as ReturnType<typeof createWhatsAppService>['sendNotification'],
      })
    );
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        withTransaction: async (fn) =>
          fn({
            query: async <T>(text: string, params: unknown[] = []) => {
              if (/INSERT INTO leads/i.test(text)) {
                insertedLeads.push(params);
                return { rows: [{ id: insertedLeads.length } as unknown as T], rowCount: 1 };
              }
              return { rows: [], rowCount: 1 };
            },
          }),
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const sign = (body: string) =>
      crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');

    try {
      const stopBodyStr = JSON.stringify({
        event: 'message.received',
        data: {
          message: { from: '+91 9876543210', direction: 'inbound', message: { body: 'STOP' } },
          contact: { whatsapp_number: '+919876543210', subscription: 'subscribed' },
        },
      });
      const stopRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'del-stop-1',
          'X-Notifier-Signature': sign(stopBodyStr),
        },
        body: stopBodyStr,
      });
      assert.equal(stopRes.status, 200);
      const stopBody = (await stopRes.json()) as { optedOut?: boolean; templateSent?: boolean };
      assert.equal(stopBody.optedOut, true);
      assert.equal(stopBody.templateSent, false);
      assert.equal(optOutCalls.length, 1);
      assert.equal(outboundCalls, 0);

      const startBodyStr = JSON.stringify({
        event: 'message.received',
        data: {
          message: {
            from: '+91 9876543210',
            direction: 'inbound',
            created_datetime: new Date(Date.now() - 60_000).toISOString(),
            message: { body: 'START' },
          },
          contact: { whatsapp_number: '+919876543210', subscription: 'unsubscribed' },
        },
      });
      const startRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'del-start-1',
          'X-Notifier-Signature': sign(startBodyStr),
        },
        body: startBodyStr,
      });
      assert.equal(startRes.status, 200);
      assert.equal(clearCalls.length, 1);
      assert.equal(outboundCalls, 1);

      const leadRes = await fetch(`${baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_consent_1',
          full_name: 'Aarav Mehta',
          age: 30,
          gender: 'Male',
          city: 'Mumbai',
          whatsapp_phone: '9876543210',
          email: 'aarav@example.com',
          whatsapp_opt_in: true,
        }),
      });
      assert.equal(leadRes.status, 201);
      const leadBody = (await leadRes.json()) as { whatsapp_opt_in: boolean | null };
      assert.equal(leadBody.whatsapp_opt_in, true);
      assert.equal(insertedLeads[0][19], true);
      assert.equal(typeof insertedLeads[0][20], 'string');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
