import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import {
  DOWNLINE_TELEGRAM_WORKFLOWS,
  isDownlineTelegramWorkflowId,
} from '../dlTelegramWorkflows.ts';
import {
  isLeadWhatsAppWorkflowId,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  resolveLeadWorkflowTemplate,
} from '../leadWhatsAppWorkflows.ts';
import {
  ALL_NOTIFICATION_WORKFLOWS,
  getNotificationChannelForWorkflow,
  type TelegramSendRequest,
} from '../notificationJobs.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import {
  createWhatsAppService,
  normalizeWhatsAppRecipient,
  type WhatsAppSendResult,
} from '../whatsapp.ts';

describe('WhatsApp recipient normalization & channel separation', () => {
  it('normalizes valid Indian phone variants to phoneKey, digits, and E.164', () => {
    const cases = ['9876543210', '+91 98765-43210', '09876543210', '00919876543210', '919876543210'];
    for (const raw of cases) {
      const res = normalizeWhatsAppRecipient(raw);
      assert.equal(res.ok, true, `Expected "${raw}" to normalize`);
      if (res.ok) {
        assert.deepEqual(res.recipient, {
          phoneKey: '9876543210',
          digits: '919876543210',
          e164: '+919876543210',
        });
      }
    }
  });

  it('rejects invalid, all-zero, or non-Indian recipient phone numbers', () => {
    for (const raw of ['', '12345', '0000000000', '14155552671', 'not-a-phone']) {
      const res = normalizeWhatsAppRecipient(raw);
      assert.equal(res.ok, false, `Expected "${raw}" to fail`);
      if (!res.ok) {
        assert.equal(res.errorCode, 'INVALID_RECIPIENT_PHONE');
      }
    }
  });

  it('separates Lead WhatsApp workflows (8 core) from DL Telegram workflows (3 core) strictly', () => {
    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    assert.equal(DOWNLINE_TELEGRAM_WORKFLOWS.length, 3);
    // 8 core Lead WA + 1 conversion WA + 3 core DL TG + 2 conversion DL TG = 14
    assert.equal(ALL_NOTIFICATION_WORKFLOWS.length, 14);

    for (const wf of REQUIRED_LEAD_WHATSAPP_WORKFLOWS) {
      assert.equal(isLeadWhatsAppWorkflowId(wf), true);
      assert.equal(isDownlineTelegramWorkflowId(wf), false);
      assert.equal(getNotificationChannelForWorkflow(wf), 'whatsapp');
    }
    for (const wf of DOWNLINE_TELEGRAM_WORKFLOWS) {
      assert.equal(isDownlineTelegramWorkflowId(wf), true);
      assert.equal(isLeadWhatsAppWorkflowId(wf), false);
      assert.equal(getNotificationChannelForWorkflow(wf), 'telegram');
    }
    assert.equal(isLeadWhatsAppWorkflowId('unknown_workflow'), false);
  });

  it('maps template variables and marks funnel_link_reply as a session reply ignoring retired template vars', () => {
    const env = {
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/t/retired-funnel',
      WANOTIFIER_FUNNEL_VAR_KEYS: 'var1,var2',
      WANOTIFIER_FUNNEL_PARAM_COUNT: '2',
      WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/t/nudge-1',
      WANOTIFIER_NUDGE_01_VAR_KEYS: 'n1,n2',
    };

    const funnel = resolveLeadWorkflowTemplate(
      'funnel_link_reply',
      { recipientName: '  ', trackedUrl: 'https://example.com/?ref=DL01' },
      env
    );
    assert.equal(funnel.messageKind, 'session_reply');
    assert.equal(funnel.category, 'session');
    assert.equal(funnel.requiresActiveServiceWindow, true);
    assert.equal(funnel.wanotifierWebhookUrl, '');
    assert.equal(funnel.wanotifierDefaultVarKeys, null);
    assert.equal(funnel.wanotifierConfiguredParamCount, null);

    const nudge = resolveLeadWorkflowTemplate(
      'crestline_nudge_01_gentle',
      { firstName: '  ', resumeUrl: 'https://example.com/resume' },
      env
    );
    assert.equal(nudge.messageKind, 'template');
    assert.deepEqual(nudge.positionalParams, ['See details', 'https://example.com/resume']);
    assert.deepEqual(nudge.wanotifierDefaultVarKeys, ['n1', 'n2']);
  });
});

describe('WANotifier exclusive Lead WhatsApp service reliability', () => {
  it('fails permanently without network calls when URL/var keys are missing or DL workflow is passed', async () => {
    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const noUrlSvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      fetchImpl: mockFetch,
    });
    const noUrlRes = await noUrlSvc.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      variables: {
        leadName: 'Rohan',
        eventDate: 'Fri, 18 Dec',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Call',
        joinUrl: 'https://cal.id/test',
      },
    });
    assert.equal(noUrlRes.state, 'rejected_permanent');
    assert.equal(noUrlRes.errorCode, 'MISSING_WORKFLOW_WEBHOOK_URL');

    const missingVarKeysSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
      }),
      fetchImpl: mockFetch,
    });
    const noVarKeysRes = await missingVarKeysSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(noVarKeysRes.state, 'rejected_permanent');
    assert.equal(noVarKeysRes.errorCode, 'MISSING_WANOTIFIER_VAR_KEYS');

    // Structural rejection of DL workflow
    const dlBlocked = await missingVarKeysSvc.sendNotification({
      workflow: 'downline_lead_alert' as never,
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', age: 29, location: 'Mumbai' } as never,
    });
    assert.equal(dlBlocked.state, 'rejected_permanent');
    assert.equal(dlBlocked.errorCode, 'CHANNEL_MISMATCH');
    assert.equal(fetchCalled, false);
  });

  it('routes Lead notifications exclusively to WANotifier in custom and default modes', async () => {
    const defaultRequests: Array<Record<string, unknown>> = [];
    const defaultSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/booking-lead',
        WANOTIFIER_BOOKING_LEAD_VAR_KEYS: 'v1,v2,v3,v4,v5',
      }),
      fetchImpl: (async (_input, init) => {
        defaultRequests.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    const defaultRes = await defaultSvc.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      recipientName: 'Aarav Patel',
      variables: {
        leadName: 'Aarav Patel',
        eventDate: 'Fri, 18 Dec',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Call',
        joinUrl: 'https://cal.id/rajiv/1on1',
      },
    });
    assert.equal(defaultRes.accepted, true);
    assert.equal(defaultRes.provider, 'wanotifier');
    assert.deepEqual(defaultRequests[0], {
      recipients: {
        whatsapp_number: '+919876543210',
        first_name: 'Aarav',
        last_name: 'Patel',
      },
      data: {
        v1: 'Aarav Patel',
        v2: 'Fri, 18 Dec',
        v3: '7:00 PM IST',
        v4: 'Call',
        v5: 'https://cal.id/rajiv/1on1',
      },
    });
  });

  it('does not retry permanent template/auth errors and retries transient failures cleanly', async () => {
    let authAttempts = 0;
    const authFailSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
      }),
      maxAttempts: 3,
      sleep: async () => {},
      fetchImpl: (async () => {
        authAttempts += 1;
        return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid key' } }), {
          status: 401,
        });
      }) as typeof fetch,
    });
    const authRes = await authFailSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(authAttempts, 1);
    assert.equal(authRes.errorCode, 'UNAUTHORIZED');

    let transientAttempts = 0;
    const transientRecoverSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-1',
      }),
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: (async () => {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          return new Response(JSON.stringify({ message: 'Temporarily unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ id: 'msg_recovered_2' }), { status: 200 });
      }) as typeof fetch,
    });
    const recoveredRes = await transientRecoverSvc.sendNotification({
      workflow: 'crestline_reminder_final_lead',
      destinationPhone: '9876543210',
      variables: {
        leadName: 'Rohan',
        eventDate: 'Fri',
        eventTime: '7:00 PM IST',
        joinUrl: 'https://webinar.gg/live',
      },
    });
    assert.equal(transientAttempts, 2);
    assert.equal(recoveredRes.accepted, true);
  });

  it('aborts hung provider requests after bounded timeout and marks uncertain_timeout', async () => {
    const svc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-timeout',
      }),
      timeoutMs: 100,
      maxAttempts: 1,
      fetchImpl: (async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })) as typeof fetch,
    });

    const res = await svc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(res.state, 'uncertain_timeout');
    assert.equal(res.retryable, false);
  });
});

describe('Inbound WANotifier webhook & Lead capture channel routing', () => {
  it('routes Lead funnel reply through WANotifier and DL alert through Telegram with downlineId set', async () => {
    const waDispatched: Array<{ workflow: string; phone: string }> = [];
    const tgDispatched: Array<{ workflow: string; downlineId: number | null; channel?: string }> = [];
    const secret = 'whsec_test_abstraction_1234';

    const mockWaNotify = (async (req: { workflow: string; destinationPhone: string }) => {
      waDispatched.push({ workflow: req.workflow, phone: req.destinationPhone });
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted',
        retryable: false,
        provider: 'wanotifier',
        workflow: req.workflow,
        recipientPhone: req.destinationPhone,
        httpStatus: 200,
        providerMessageId: 'mock-id',
        providerResponse: { ok: true },
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      } as WhatsAppSendResult;
    }) as unknown as ReturnType<typeof createWhatsAppService>['sendNotification'];

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      createWaNotifierWebhookHandler({
        getWebhookSecret: () => secret,
        getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
        claimEvent: async () => ({ claimed: true, id: 1 }),
        claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'del-abs-1' }),
        acquireDispatchFence: async () => true,
        updateEventStatus: async () => true,
        upsertWhatsAppReferral: async () => true,
        findWhatsAppReferralByPhone: async () => null,
        sendWhatsAppNotification: mockWaNotify,
        getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      })
    );
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => '910000847301',
        findMatchingSponsorDownline: async () => ({
          id: 7,
          slot_number: 1,
          sponsor_code: 'DL01',
          member_id: '910000847301',
          member_name: 'Rajiv Sponsor',
          whatsapp_phone: '', // Even without whatsapp_phone, DL alert targets Telegram!
          city: 'Delhi',
          is_active: true,
          leads_assigned_count: 0,
          updated_at: '2026-01-01T00:00:00.000Z',
        }),
        withTransaction: async (fn) =>
          fn({
            query: async <T>(text: string) => {
              if (/INSERT INTO leads/i.test(text)) {
                return { rows: [{ id: 42 } as unknown as T], rowCount: 1 };
              }
              return { rows: [], rowCount: 1 };
            },
          }),
        dispatchJob: (async (input: {
          workflow: string;
          downlineId?: number | null;
          channel?: string;
        }) => {
          tgDispatched.push({
            workflow: input.workflow,
            downlineId: input.downlineId ?? null,
            channel: input.channel,
          });
          return { claimed: true, finalStatus: 'accepted' as const };
        }) as unknown as typeof import('../notificationJobs.ts').enqueueAndDispatchWhatsAppJob,
        sendTelegramNotification: async (req: TelegramSendRequest) => ({
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'telegram',
          workflow: req.workflow,
          recipientPhone: null,
          httpStatus: 200,
          providerMessageId: 'tg-1',
          providerResponse: null,
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        }),
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const payload = JSON.stringify({
        event: 'message.received',
        data: {
          message: {
            from: '+91 9876543210',
            direction: 'inbound',
            created_datetime: new Date(Date.now() - 60_000).toISOString(),
            message: { body: 'Interested [Ref:910000847301]' },
          },
          contact: { whatsapp_number: '+919876543210', subscription: 'subscribed' },
        },
      });
      const sig = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
      const whRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'del-abs-1',
          'X-Notifier-Signature': sig,
        },
        body: payload,
      });
      assert.equal(whRes.status, 200);

      const leadRes = await fetch(`${baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_abstraction_1',
          full_name: 'Neha Verma',
          age: 26,
          gender: 'Female',
          city: 'Delhi',
          whatsapp_phone: '9876543210',
          email: 'neha@example.com',
        }),
      });
      assert.equal(leadRes.status, 201);
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(waDispatched, [{ workflow: 'funnel_link_reply', phone: '9876543210' }]);
      assert.deepEqual(tgDispatched, [
        { workflow: 'downline_lead_alert', downlineId: 7, channel: 'telegram' },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
