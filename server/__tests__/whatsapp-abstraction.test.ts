import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createAiSensyWebhookHandler } from '../aisensyWebhook.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import {
  createWhatsAppService,
  normalizeWhatsAppRecipient,
  resolveWhatsAppProvider,
} from '../whatsapp.ts';
import {
  ALL_WHATSAPP_WORKFLOWS,
  isValidWhatsAppWorkflowId,
  PHASE1_REQUIRED_WORKFLOWS,
  resolveWorkflowTemplate,
  type WhatsAppWorkflowId,
} from '../whatsappTemplates.ts';

describe('WhatsApp recipient normalization & provider selection', () => {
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

  it('resolves WHATSAPP_PROVIDER with aisensy default and rejects unknown providers', () => {
    assert.deepEqual(resolveWhatsAppProvider(undefined), { ok: true, provider: 'aisensy' });
    assert.deepEqual(resolveWhatsAppProvider('  '), { ok: true, provider: 'aisensy' });
    assert.deepEqual(resolveWhatsAppProvider('AiSensy'), { ok: true, provider: 'aisensy' });
    assert.deepEqual(resolveWhatsAppProvider('WANOTIFIER'), { ok: true, provider: 'wanotifier' });

    const unsupported = resolveWhatsAppProvider('twilio');
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) {
      assert.equal(unsupported.errorCode, 'UNSUPPORTED_PROVIDER');
    }
  });
});

describe('WhatsApp workflow selection & template-variable mapping', () => {
  it('validates all workflow identifiers', () => {
    assert.equal(PHASE1_REQUIRED_WORKFLOWS.length, 11);
    assert.equal(ALL_WHATSAPP_WORKFLOWS.length, 14);
    for (const wf of ALL_WHATSAPP_WORKFLOWS) {
      assert.equal(isValidWhatsAppWorkflowId(wf), true);
    }
    assert.equal(isValidWhatsAppWorkflowId('unknown_workflow'), false);
  });

  it('maps template variables and sanitizes empty placeholders across all 5 workflows', () => {
    const env = {
      AISENSY_FUNNEL_CAMPAIGN: 'funnel_link_reply',
      AISENSY_ALERT_CAMPAIGN: 'downline_lead_alert',
      AISENSY_BOOKING_CAMPAIGN: 'booking_confirmed',
      AISENSY_NUDGE_CAMPAIGN: 'video_dropoff_nudge',
      AISENSY_REMINDER_CAMPAIGN: 'session_reminder',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/t/funnel',
      WANOTIFIER_FUNNEL_VAR_KEYS: 'var1,var2',
    };

    const funnel = resolveWorkflowTemplate(
      'funnel_link_reply',
      { recipientName: '  ', trackedUrl: 'https://example.com/?ref=DL01' },
      env
    );
    assert.deepEqual(funnel.positionalParams, ['See details', 'https://example.com/?ref=DL01']);
    assert.deepEqual(funnel.namedVariables, {
      recipientName: 'See details',
      trackedUrl: 'https://example.com/?ref=DL01',
    });
    assert.deepEqual(funnel.wanotifierDefaultVarKeys, ['var1', 'var2']);

    const alert = resolveWorkflowTemplate(
      'downline_lead_alert',
      { leadName: 'Aarav', age: 29, location: 'Mumbai' },
      env
    );
    assert.deepEqual(alert.positionalParams, ['Aarav', '29', 'Mumbai']);

    const booking = resolveWorkflowTemplate(
      'booking_confirmed',
      { recipientName: 'Aarav', sessionTimeLabel: 'Fri, 18 Dec, 7:00 pm IST', actionUrl: 'https://cal.id/x' },
      env
    );
    assert.deepEqual(booking.positionalParams, ['Aarav', 'Fri, 18 Dec, 7:00 pm IST', 'https://cal.id/x']);

    const nudge = resolveWorkflowTemplate(
      'video_dropoff_nudge',
      { leadName: 'Aarav', resumeUrl: 'https://example.com/resume' },
      env
    );
    assert.deepEqual(nudge.positionalParams, ['Aarav', 'https://example.com/resume']);

    const reminder = resolveWorkflowTemplate(
      'session_reminder',
      { recipientName: 'Aarav', sessionTimeLabel: 'Fri, 18 Dec, 7:00 pm IST', joinUrl: 'https://webinar.gg/j' },
      env
    );
    assert.deepEqual(reminder.positionalParams, ['Aarav', 'Fri, 18 Dec, 7:00 pm IST', 'https://webinar.gg/j']);
  });
});

describe('WhatsApp service configuration, provider dispatch & reliability', () => {
  it('fails permanently without network calls when configuration or provider is missing/invalid', async () => {
    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    // Unsupported provider
    const badProviderSvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_PROVIDER: 'invalid_provider' }),
      fetchImpl: mockFetch,
    });
    const badProviderRes = await badProviderSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(badProviderRes.ok, false);
    assert.equal(badProviderRes.accepted, false);
    assert.equal(badProviderRes.state, 'rejected_permanent');
    assert.equal(badProviderRes.retryable, false);
    assert.equal(badProviderRes.errorCode, 'UNSUPPORTED_PROVIDER');
    assert.equal(badProviderRes.attempts, 0);

    // Missing AiSensy API key
    const noAiSensyKeySvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_PROVIDER: 'aisensy', AISENSY_NUDGE_CAMPAIGN: 'video_dropoff_nudge' }),
      fetchImpl: mockFetch,
    });
    const noKeyRes = await noAiSensyKeySvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(noKeyRes.state, 'rejected_permanent');
    assert.equal(noKeyRes.errorCode, 'MISSING_API_KEY');
    assert.equal(noKeyRes.attempts, 1);

    // Missing WANotifier workflow webhook URL
    const noWaNotifierUrlSvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_PROVIDER: 'wanotifier' }),
      fetchImpl: mockFetch,
    });
    const noUrlRes = await noWaNotifierUrlSvc.sendNotification({
      workflow: 'booking_confirmed',
      destinationPhone: '9876543210',
      variables: {
        recipientName: 'Rohan',
        sessionTimeLabel: '7:00 PM IST',
        actionUrl: 'https://cal.id/test',
      },
    });
    assert.equal(noUrlRes.state, 'rejected_permanent');
    assert.equal(noUrlRes.errorCode, 'MISSING_WORKFLOW_WEBHOOK_URL');
    assert.equal(noUrlRes.attempts, 1);

    // WANotifier default mode without explicit variable keys
    const missingVarKeysSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
      }),
      fetchImpl: mockFetch,
    });
    const noVarKeysRes = await missingVarKeysSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(noVarKeysRes.state, 'rejected_permanent');
    assert.equal(noVarKeysRes.errorCode, 'MISSING_WANOTIFIER_VAR_KEYS');

    assert.equal(fetchCalled, false);
  });

  it('routes to WANotifier in custom and default modes and distinguishes acceptance from delivery', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const svc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/alert-123',
      }),
      fetchImpl: (async (input, init) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ success: true, message_id: 'wamid.wanotifier.1' }),
          { status: 201 }
        );
      }) as typeof fetch,
    });

    const result = await svc.sendNotification({
      workflow: 'downline_lead_alert',
      destinationPhone: '+91 9876543210',
      recipientName: 'Rajiv Sponsor',
      variables: { leadName: 'Aarav', age: 28, location: 'Pune' },
    });

    assert.equal(result.ok, true);
    assert.equal(result.accepted, true);
    assert.equal(result.deliveryConfirmed, false);
    assert.equal(result.state, 'accepted');
    assert.equal(result.provider, 'wanotifier');
    assert.equal(result.httpStatus, 201);
    assert.equal(result.providerMessageId, 'wamid.wanotifier.1');
    assert.equal(result.attempts, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://app.wanotifier.com/webhooks/alert-123');
    assert.deepEqual(requests[0].body, {
      workflow: 'downline_lead_alert',
      recipient: {
        phone: '919876543210',
        whatsapp_number: '+919876543210',
        name: 'Rajiv Sponsor',
      },
      variables: {
        leadName: 'Aarav',
        age: '28',
        location: 'Pune',
      },
      templateParams: ['Aarav', '28', 'Pune'],
    });

    // Default mode with explicit variable keys
    const defaultRequests: Array<Record<string, unknown>> = [];
    const defaultSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/booking-456',
        WANOTIFIER_BOOKING_VAR_KEYS: 'var1,var2,var3',
      }),
      fetchImpl: (async (_input, init) => {
        defaultRequests.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    const defaultRes = await defaultSvc.sendNotification({
      workflow: 'booking_confirmed',
      destinationPhone: '9876543210',
      recipientName: 'Aarav Patel',
      variables: {
        recipientName: 'Aarav Patel',
        sessionTimeLabel: 'Fri, 18 Dec, 7:00 pm IST',
        actionUrl: 'https://cal.id/rajiv/1on1',
      },
    });
    assert.equal(defaultRes.accepted, true);
    assert.equal(defaultRes.providerMessageId, null);
    assert.deepEqual(defaultRequests[0], {
      recipients: {
        whatsapp_number: '+919876543210',
        first_name: 'Aarav',
        last_name: 'Patel',
      },
      data: {
        var1: 'Aarav Patel',
        var2: 'Fri, 18 Dec, 7:00 pm IST',
        var3: 'https://cal.id/rajiv/1on1',
      },
    });
  });

  it('does not retry permanent template/auth errors and retries transient failures cleanly', async () => {
    // 1. Permanent 401 auth error -> 1 attempt only
    let authAttempts = 0;
    const authFailSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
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
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(authAttempts, 1);
    assert.equal(authRes.ok, false);
    assert.equal(authRes.state, 'rejected_permanent');
    assert.equal(authRes.retryable, false);
    assert.equal(authRes.httpStatus, 401);
    assert.equal(authRes.errorCode, 'UNAUTHORIZED');
    assert.equal(authRes.errorMessage, 'Invalid key');

    // 2. Permanent Meta template mismatch code 132000 even on HTTP 200 -> 1 attempt only
    let templateErrAttempts = 0;
    const templateErrSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
      }),
      maxAttempts: 3,
      sleep: async () => {},
      fetchImpl: (async () => {
        templateErrAttempts += 1;
        return new Response(
          JSON.stringify({ success: false, error: { code: 132000, message: 'Param count mismatch' } }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    const templateErrRes = await templateErrSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(templateErrAttempts, 1);
    assert.equal(templateErrRes.state, 'rejected_permanent');
    assert.equal(templateErrRes.retryable, false);
    assert.equal(templateErrRes.errorCode, '132000');

    // 3. Transient 503 then 200 -> retries and succeeds on attempt 2
    let transientAttempts = 0;
    const transientRecoverSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-1',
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
      workflow: 'session_reminder',
      destinationPhone: '9876543210',
      variables: {
        recipientName: 'Rohan',
        sessionTimeLabel: '7:00 PM IST',
        joinUrl: 'https://webinar.gg/live',
      },
    });
    assert.equal(transientAttempts, 2);
    assert.equal(recoveredRes.accepted, true);
    assert.equal(recoveredRes.deliveryConfirmed, false);
    assert.equal(recoveredRes.attempts, 2);
    assert.equal(recoveredRes.providerMessageId, 'msg_recovered_2');

    // 4. Exhausted transient 429 -> stays failed_transient & retryable: true
    let rateLimitedAttempts = 0;
    const rateLimitedSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'aisensy',
        AISENSY_API_KEY: 'key',
        AISENSY_NUDGE_CAMPAIGN: 'video_dropoff_nudge',
      }),
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: (async () => {
        rateLimitedAttempts += 1;
        return new Response('Rate limit exceeded', { status: 429 });
      }) as typeof fetch,
    });
    const rateLimitedRes = await rateLimitedSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(rateLimitedAttempts, 2);
    assert.equal(rateLimitedRes.accepted, false);
    assert.equal(rateLimitedRes.state, 'failed_transient');
    assert.equal(rateLimitedRes.retryable, true);
    assert.equal(rateLimitedRes.httpStatus, 429);
    assert.equal(rateLimitedRes.errorMessage, 'Rate limit exceeded');
  });

  it('aborts hung provider requests after bounded timeout and marks them retryable', async () => {
    const svc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-timeout',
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
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rohan', resumeUrl: 'https://example.com/resume' },
    });
    assert.equal(res.accepted, false);
    assert.equal(res.state, 'uncertain_timeout');
    assert.equal(res.retryable, false);
    assert.equal(res.errorCode, 'REQUEST_TIMEOUT');
  });
});

describe('Existing webhook & lead capture workflows route through provider-independent interface', () => {
  it('routes inbound referral reply and lead alert through sendWhatsAppNotification without provider coupling', async () => {
    const dispatched: Array<{ workflow: WhatsAppWorkflowId; phone: string; vars: unknown }> = [];

    const mockNotify = (async (req: {
      workflow: WhatsAppWorkflowId;
      destinationPhone: string;
      variables: unknown;
    }) => {
      dispatched.push({
        workflow: req.workflow,
        phone: req.destinationPhone,
        vars: req.variables,
      });
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        state: 'accepted' as const,
        retryable: false,
        provider: 'wanotifier',
        workflow: req.workflow,
        recipientPhone: req.destinationPhone,
        httpStatus: 200,
        providerMessageId: 'mock-id',
        providerResponse: { ok: true },
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    }) as unknown as ReturnType<typeof createWhatsAppService>['sendNotification'];

    const app = express();
    app.use(express.json());
    app.post(
      '/api/webhooks/aisensy',
      createAiSensyWebhookHandler({
        upsertWhatsAppReferral: async () => true,
        findWhatsAppReferralByPhone: async () => null,
        sendWhatsAppNotification: mockNotify,
        getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      })
    );
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => '910000847301',
        findMatchingSponsorDownline: async () => ({
          id: 1,
          slot_number: 1,
          sponsor_code: 'DL01',
          member_id: '910000847301',
          member_name: 'Rajiv Sponsor',
          whatsapp_phone: '919900000001',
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
        sendWhatsAppNotification: mockNotify,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const whRes = await fetch(`${baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '+91 9876543210',
          message: 'Interested [Ref:910000847301]',
        }),
      });
      assert.equal(whRes.status, 200);
      const whBody = (await whRes.json()) as { ok: boolean; ref: string; templateSent: boolean };
      assert.equal(whBody.ok, true);
      assert.equal(whBody.ref, '910000847301');
      assert.equal(whBody.templateSent, true);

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

      assert.equal(dispatched.length, 2);
      assert.deepEqual(dispatched[0], {
        workflow: 'funnel_link_reply',
        phone: '9876543210',
        vars: {
          recipientName: 'Prospect',
          trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
        },
      });
      assert.deepEqual(dispatched[1], {
        workflow: 'downline_lead_alert',
        phone: '919900000001',
        vars: {
          leadName: 'Neha Verma',
          age: 26,
          location: 'Delhi',
        },
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
