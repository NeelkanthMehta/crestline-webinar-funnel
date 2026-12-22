import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WhatsAppMessageLogEntry } from '../db.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';
import { deriveWhatsAppDeliveryStages } from '../notificationJobs.ts';
import { createWhatsAppService } from '../whatsapp.ts';

const MOCK_WANOTIFIER_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  WANOTIFIER_API_KEY: 'wn_mock_api_key_123456',
  WANOTIFIER_PAYLOAD_MODE: 'custom',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-nudge-1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-nudge-2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-nudge-3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-booking-lead',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-rem-booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-rem-event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-rem-final',
};

function makeFreshServiceWindow(deliveryId = 'deliv-mock-1') {
  return {
    isAuthenticatedInbound: true,
    sourceEventId: deliveryId,
    inboundTimestampIso: new Date(Date.now() - 60_000).toISOString(),
    inboundTimestampSource: 'data.message.created_datetime',
    replyPurpose: 'requested_funnel_link_reply' as const,
  };
}

describe('WANotifier exclusive Lead WhatsApp outbound notifications', () => {
  it('mocks Messaging API session reply and template endpoints and verifies exact outbound JSON payloads', async () => {
    const capturedCalls: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];

    const svc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      fetchImpl: (async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        capturedCalls.push({ url, body });
        return new Response(
          JSON.stringify({
            error: false,
            message_id: `wamid.mock.${capturedCalls.length}`,
          }),
          { status: 201 }
        );
      }) as typeof fetch,
    });

    const res1 = await svc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '+91 9876543210',
      recipientName: 'Rahul Sharma',
      serviceWindow: makeFreshServiceWindow('deliv-1'),
      variables: {
        recipientName: 'Rahul Sharma',
        trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      },
    });
    assert.equal(res1.accepted, true);
    assert.equal(res1.deliveryConfirmed, false);
    assert.equal(res1.provider, 'wanotifier');
    assert.equal(res1.providerMessageId, 'wamid.mock.1');

    const res2 = await svc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '09876543210',
      recipientName: 'Priya Sharma',
      variables: {
        firstName: 'Priya',
        resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210',
      },
    });
    assert.equal(res2.accepted, true);

    const res3 = await svc.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      recipientName: 'Priya Sharma',
      variables: {
        leadName: 'Priya Sharma',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Personal 1-on-1 Call (Cal ID)',
        joinUrl: 'https://cal.id/rajivmehta/bizopp-meeting',
      },
    });
    assert.equal(res3.accepted, true);

    const res4 = await svc.sendNotification({
      workflow: 'crestline_reminder_final_lead',
      destinationPhone: '00919876543210',
      recipientName: 'Priya Sharma',
      variables: {
        leadName: 'Priya Sharma',
        eventDate: 'Sat, 19 Dec 2026',
        eventTime: '11:00 AM IST',
        joinUrl: 'https://webinar.gg/join/token123',
      },
    });
    assert.equal(res4.accepted, true);

    assert.equal(capturedCalls.length, 4);
    assert.deepEqual(
      capturedCalls.map((c) => c.url),
      [
        'https://app.wanotifier.com/api/v1/messages?key=wn_mock_api_key_123456',
        'https://app.wanotifier.com/webhooks/mock-nudge-1',
        'https://app.wanotifier.com/webhooks/mock-booking-lead',
        'https://app.wanotifier.com/webhooks/mock-rem-final',
      ]
    );
    assert.deepEqual(capturedCalls[0].body, {
      recipient: {
        whatsapp_number: '+919876543210',
      },
      message: {
        type: 'text',
        text: {
          body:
            'Hi Rahul Sharma, thank you for reaching out! Here is the link to view the introductory information and reserve your session seat:\n\n' +
            'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301\n\n' +
            'Thanks,\nRajiv Mehta',
          preview_url: false,
        },
      },
    });
  });

  it('rejects DL workflows, insecure http:// URLs in production, missing URLs, invalid phones, and missing vars without HTTP calls', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const configuredSvc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      fetchImpl: mockFetch,
    });

    // DL workflows must NEVER route through WhatsApp/WANotifier
    for (const dlWf of [
      'downline_lead_alert',
      'crestline_booking_confirmation_dl',
      'crestline_reminder_final_dl',
    ]) {
      const blocked = await configuredSvc.sendNotification({
        workflow: dlWf as LeadWhatsAppWorkflowId,
        destinationPhone: '9876543210',
        variables: {} as never,
      });
      assert.equal(blocked.accepted, false);
      assert.equal(blocked.state, 'rejected_permanent');
      assert.equal(blocked.errorCode, 'CHANNEL_MISMATCH');
    }

    // Insecure http:// URL rejected at runtime in production (for template workflows)
    const insecureSvc = createWhatsAppService({
      getEnv: () => ({
        NODE_ENV: 'production',
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
        WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'http://app.wanotifier.com/webhooks/insecure',
      }),
      fetchImpl: mockFetch,
    });
    const insecureRes = await insecureSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Prospect', resumeUrl: 'https://x.test' },
    });
    assert.equal(insecureRes.accepted, false);
    assert.equal(insecureRes.state, 'rejected_permanent');
    assert.equal(insecureRes.errorCode, 'INSECURE_WORKFLOW_WEBHOOK_URL');

    // Missing URL
    const noUrlSvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      fetchImpl: mockFetch,
    });
    const noUrlRes = await noUrlSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Aarav', resumeUrl: 'https://x.test' },
    });
    assert.equal(noUrlRes.errorCode, 'MISSING_WORKFLOW_WEBHOOK_URL');
    assert.equal(noUrlRes.state, 'rejected_permanent');

    // Invalid phone
    const badPhoneRes = await configuredSvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '12345',
      variables: { recipientName: 'Prospect', trackedUrl: 'https://x.test' },
    });
    assert.equal(badPhoneRes.errorCode, 'INVALID_RECIPIENT_PHONE');

    // Missing template variables
    const missingVarsRes = await configuredSvc.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      variables: {
        leadName: 'Aarav',
        eventDate: '   ',
        eventTime: '',
        venueOrMode: 'Call',
        joinUrl: 'https://cal.id/x',
      },
    });
    assert.equal(missingVarsRes.errorCode, 'MISSING_TEMPLATE_VARIABLES');
    assert.match(missingVarsRes.errorMessage || '', /eventDate, eventTime/);

    assert.equal(httpCalls, 0);
  });

  it('classifies HTTP 400, 401/403, template errors, 429, 500, and provider timeouts accurately', async () => {
    let count400 = 0;
    const svc400 = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      maxAttempts: 3,
      sleep: async () => {},
      fetchImpl: (async () => {
        count400 += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Invalid payload for +919876543210 at https://app.wanotifier.com/webhooks/mock-nudge-1',
            },
          }),
          { status: 400 }
        );
      }) as typeof fetch,
    });
    const res400 = await svc400.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(count400, 1);
    assert.equal(res400.errorCategory, 'invalid_request_error');
    assert.equal(res400.errorMessage?.includes('9876543210'), false);
    assert.equal(res400.errorMessage?.includes('mock-nudge-1'), false);

    for (const status of [401, 403]) {
      let authCalls = 0;
      const authSvc = createWhatsAppService({
        getEnv: () => MOCK_WANOTIFIER_ENV,
        maxAttempts: 3,
        sleep: async () => {},
        fetchImpl: (async () => {
          authCalls += 1;
          return new Response(JSON.stringify({ message: 'Forbidden' }), { status });
        }) as typeof fetch,
      });
      const authRes = await authSvc.sendNotification({
        workflow: 'crestline_nudge_02_interest',
        destinationPhone: '9876543210',
        variables: { firstName: 'Rahul', resumeUrl: 'https://x.test' },
      });
      assert.equal(authCalls, 1);
      assert.equal(authRes.errorCategory, 'authentication_error');
      assert.equal(authRes.retryable, false);
    }

    let tplCalls = 0;
    const tplSvc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      maxAttempts: 3,
      sleep: async () => {},
      fetchImpl: (async () => {
        tplCalls += 1;
        return new Response(
          JSON.stringify({ error: { code: 132000, message: 'Template parameter count mismatch' } }),
          { status: 400 }
        );
      }) as typeof fetch,
    });
    const tplRes = await tplSvc.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      variables: {
        leadName: 'Rahul',
        eventDate: 'Fri',
        eventTime: '7 PM IST',
        venueOrMode: 'Call',
        joinUrl: 'https://cal.id/x',
      },
    });
    assert.equal(tplCalls, 1);
    assert.equal(tplRes.errorCategory, 'template_error');

    let calls429 = 0;
    const svc429 = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls429 += 1;
        return new Response(JSON.stringify({ message: 'Too many requests' }), { status: 429 });
      }) as typeof fetch,
    });
    const res429 = await svc429.sendNotification({
      workflow: 'crestline_reminder_booking',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rahul', eventDate: 'Fri', eventTime: '7 PM IST', joinUrl: 'https://webinar.gg/x' },
    });
    assert.equal(calls429, 2);
    assert.equal(res429.errorCategory, 'rate_limit_error');
    assert.equal(res429.retryable, true);

    let calls500 = 0;
    const svc500 = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls500 += 1;
        if (calls500 === 1) return new Response('Internal server error', { status: 500 });
        return new Response(JSON.stringify({ ok: true, id: 'wanotifier-500-recovered' }), { status: 200 });
      }) as typeof fetch,
    });
    const res500 = await svc500.sendNotification({
      workflow: 'crestline_reminder_event_day',
      destinationPhone: '9876543210',
      variables: {
        leadName: 'Rahul',
        eventDate: 'Fri',
        eventTime: '7 PM IST',
        joinUrl: 'https://crestline-webinar-funnel.onrender.com/',
      },
    });
    assert.equal(calls500, 2);
    assert.equal(res500.accepted, true);
    assert.equal(res500.providerMessageId, 'wanotifier-500-recovered');

    let timeoutCalls = 0;
    const loggedTimeouts: WhatsAppMessageLogEntry[] = [];
    const timeoutSvc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      timeoutMs: 100,
      maxAttempts: 3,
      logAttempt: async (entry) => {
        loggedTimeouts.push(entry);
        return 1;
      },
      fetchImpl: (async (_input, init) => {
        timeoutCalls += 1;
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
      workflow: 'crestline_nudge_03_action',
      destinationPhone: '9876543210',
      leadId: 77,
      variables: { firstName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(timeoutCalls, 1);
    assert.equal(timeoutRes.state, 'uncertain_timeout');
    assert.equal(timeoutRes.reconciliationRequired, true);
    assert.equal(loggedTimeouts[0].leadId, 77);
  });

  it('fails safely before network calls on template parameter count mismatch', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const mismatchCountSvc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WANOTIFIER_ENV,
        WANOTIFIER_NUDGE_01_PARAM_COUNT: '1',
      }),
      fetchImpl: mockFetch,
    });
    const resCountMismatch = await mismatchCountSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rahul', resumeUrl: 'https://x.test' },
    });
    assert.equal(resCountMismatch.errorCode, 'TEMPLATE_PARAM_COUNT_MISMATCH');

    const mismatchKeysSvc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WANOTIFIER_ENV,
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_NUDGE_01_VAR_KEYS: 'body_1',
      }),
      fetchImpl: mockFetch,
    });
    const resKeysMismatch = await mismatchKeysSvc.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9876543210',
      variables: { firstName: 'Rahul', resumeUrl: 'https://x.test' },
    });
    assert.equal(resKeysMismatch.errorCode, 'TEMPLATE_PARAM_COUNT_MISMATCH');
    assert.equal(httpCalls, 0);
  });

  it('keeps delivery status stages honest across wanotifier, telegram, and historical_aisensy', () => {
    const acceptedStages = deriveWhatsAppDeliveryStages({
      status: 'accepted',
      provider: 'wanotifier',
      attempts: 1,
      accepted: true,
      accepted_at: '2026-12-18T10:00:00.000Z',
      reconciled_at: null,
    });
    assert.equal(acceptedStages.providerAccepted, true);
    assert.equal(acceptedStages.messageSent, null);
    assert.equal(acceptedStages.messageDelivered, null);
    assert.equal(acceptedStages.messageRead, null);
    assert.equal(acceptedStages.reconciliationSource, 'wanotifier_dashboard_logs');

    const telegramStages = deriveWhatsAppDeliveryStages({
      status: 'accepted',
      provider: 'telegram',
      attempts: 1,
      accepted: true,
      accepted_at: '2026-12-19T10:00:00.000Z',
    });
    assert.equal(telegramStages.reconciliationSource, 'telegram_bot_api');

    const historicalStages = deriveWhatsAppDeliveryStages({
      status: 'accepted',
      provider: 'aisensy',
      attempts: 1,
      accepted: true,
      accepted_at: '2026-12-10T10:00:00.000Z',
    });
    assert.equal(historicalStages.reconciliationSource, 'historical_aisensy');
  });
});
