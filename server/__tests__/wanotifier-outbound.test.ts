import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WhatsAppMessageLogEntry } from '../db.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import { deriveWhatsAppDeliveryStages } from '../whatsappJobs.ts';
import type { WhatsAppWorkflowId } from '../whatsappTemplates.ts';

const MOCK_WANOTIFIER_ENV: Record<string, string> = {
  WHATSAPP_PROVIDER: 'wanotifier',
  WANOTIFIER_PAYLOAD_MODE: 'custom',
  WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-funnel',
  WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-alert',
  WANOTIFIER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-booking',
  WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-nudge',
  WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/mock-reminder',
};

describe('WANotifier Advanced outbound notifications (all 5 workflows)', () => {
  it('mocks all five notification endpoints and verifies exact outbound JSON for each', async () => {
    const capturedCalls: Array<{
      url: string;
      method: string | undefined;
      headers: HeadersInit | undefined;
      body: Record<string, unknown>;
    }> = [];

    const svc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      fetchImpl: (async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        capturedCalls.push({ url, method: init?.method, headers: init?.headers, body });
        return new Response(
          JSON.stringify({
            success: true,
            message_id: `wamid.mock.${capturedCalls.length}`,
          }),
          { status: 201 }
        );
      }) as typeof fetch,
    });

    // 1. Funnel link reply
    const res1 = await svc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '+91 9876543210',
      recipientName: 'Prospect',
      variables: {
        recipientName: 'Prospect',
        trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      },
    });
    assert.equal(res1.accepted, true);
    assert.equal(res1.deliveryConfirmed, false);
    assert.equal(res1.httpStatus, 201);
    assert.equal(res1.providerMessageId, 'wamid.mock.1');

    // 2. Downline lead alert
    const res2 = await svc.sendNotification({
      workflow: 'downline_lead_alert',
      destinationPhone: '919900000001',
      recipientName: 'Rajiv Sponsor',
      variables: {
        leadName: 'Priya Sharma',
        age: 28,
        location: 'Mumbai',
      },
    });
    assert.equal(res2.accepted, true);
    assert.equal(res2.providerMessageId, 'wamid.mock.2');

    // 3. Booking confirmation
    const res3 = await svc.sendNotification({
      workflow: 'booking_confirmed',
      destinationPhone: '9876543210',
      recipientName: 'Priya Sharma',
      variables: {
        recipientName: 'Priya Sharma',
        sessionTimeLabel: 'Fri, 18 Dec, 2026, 7:00 pm IST',
        actionUrl: 'https://cal.id/rajivmehta/bizopp-meeting',
      },
    });
    assert.equal(res3.accepted, true);
    assert.equal(res3.providerMessageId, 'wamid.mock.3');

    // 4. Video drop-off nudge (aligned to 2 variables: leadName, resumeUrl)
    const res4 = await svc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '09876543210',
      recipientName: 'Priya Sharma',
      variables: {
        leadName: 'Priya Sharma',
        resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210',
      },
    });
    assert.equal(res4.accepted, true);
    assert.equal(res4.providerMessageId, 'wamid.mock.4');

    // 5. Session reminder
    const res5 = await svc.sendNotification({
      workflow: 'session_reminder',
      destinationPhone: '00919876543210',
      recipientName: 'Priya Sharma',
      variables: {
        recipientName: 'Priya Sharma',
        sessionTimeLabel: 'Sat, 19 Dec, 2026, 11:00 am IST',
        joinUrl: 'https://webinar.gg/join/token123',
      },
    });
    assert.equal(res5.accepted, true);
    assert.equal(res5.providerMessageId, 'wamid.mock.5');

    assert.equal(capturedCalls.length, 5);
    assert.deepEqual(
      capturedCalls.map((c) => c.url),
      [
        'https://app.wanotifier.com/webhooks/mock-funnel',
        'https://app.wanotifier.com/webhooks/mock-alert',
        'https://app.wanotifier.com/webhooks/mock-booking',
        'https://app.wanotifier.com/webhooks/mock-nudge',
        'https://app.wanotifier.com/webhooks/mock-reminder',
      ]
    );

    assert.deepEqual(capturedCalls[0].body, {
      workflow: 'funnel_link_reply',
      recipient: {
        phone: '919876543210',
        whatsapp_number: '+919876543210',
        name: 'Prospect',
      },
      variables: {
        recipientName: 'Prospect',
        trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      },
      templateParams: [
        'Prospect',
        'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      ],
    });

    assert.deepEqual(capturedCalls[1].body, {
      workflow: 'downline_lead_alert',
      recipient: {
        phone: '919900000001',
        whatsapp_number: '+919900000001',
        name: 'Rajiv Sponsor',
      },
      variables: {
        leadName: 'Priya Sharma',
        age: '28',
        location: 'Mumbai',
      },
      templateParams: ['Priya Sharma', '28', 'Mumbai'],
    });

    assert.deepEqual(capturedCalls[2].body, {
      workflow: 'booking_confirmed',
      recipient: {
        phone: '919876543210',
        whatsapp_number: '+919876543210',
        name: 'Priya Sharma',
      },
      variables: {
        recipientName: 'Priya Sharma',
        sessionTimeLabel: 'Fri, 18 Dec, 2026, 7:00 pm IST',
        actionUrl: 'https://cal.id/rajivmehta/bizopp-meeting',
      },
      templateParams: [
        'Priya Sharma',
        'Fri, 18 Dec, 2026, 7:00 pm IST',
        'https://cal.id/rajivmehta/bizopp-meeting',
      ],
    });

    assert.deepEqual(capturedCalls[3].body, {
      workflow: 'video_dropoff_nudge',
      recipient: {
        phone: '919876543210',
        whatsapp_number: '+919876543210',
        name: 'Priya Sharma',
      },
      variables: {
        leadName: 'Priya Sharma',
        resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210',
      },
      templateParams: [
        'Priya Sharma',
        'https://crestline-webinar-funnel.onrender.com/?phone=9876543210',
      ],
    });

    assert.deepEqual(capturedCalls[4].body, {
      workflow: 'session_reminder',
      recipient: {
        phone: '919876543210',
        whatsapp_number: '+919876543210',
        name: 'Priya Sharma',
      },
      variables: {
        recipientName: 'Priya Sharma',
        sessionTimeLabel: 'Sat, 19 Dec, 2026, 11:00 am IST',
        joinUrl: 'https://webinar.gg/join/token123',
      },
      templateParams: [
        'Priya Sharma',
        'Sat, 19 Dec, 2026, 11:00 am IST',
        'https://webinar.gg/join/token123',
      ],
    });
  });

  it('rejects missing notification URL, invalid phone, and missing template variables without HTTP calls', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    // Missing notification URL across each workflow
    const workflows: Array<{ wf: WhatsAppWorkflowId; vars: Record<string, unknown> }> = [
      { wf: 'funnel_link_reply', vars: { recipientName: 'Prospect', trackedUrl: 'https://x.test' } },
      { wf: 'downline_lead_alert', vars: { leadName: 'Aarav', age: 25, location: 'Pune' } },
      {
        wf: 'booking_confirmed',
        vars: { recipientName: 'Aarav', sessionTimeLabel: '7 PM IST', actionUrl: 'https://cal.id/x' },
      },
      {
        wf: 'video_dropoff_nudge',
        vars: { leadName: 'Aarav', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
      },
      {
        wf: 'session_reminder',
        vars: { recipientName: 'Aarav', sessionTimeLabel: '7 PM IST', joinUrl: 'https://webinar.gg/x' },
      },
    ];

    const noUrlSvc = createWhatsAppService({
      getEnv: () => ({ WHATSAPP_PROVIDER: 'wanotifier' }),
      fetchImpl: mockFetch,
    });
    for (const item of workflows) {
      const res = await noUrlSvc.sendNotification({
        workflow: item.wf,
        destinationPhone: '9876543210',
        variables: item.vars as never,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.state, 'rejected_permanent');
      assert.equal(res.errorCategory, 'configuration_error');
      assert.equal(res.errorCode, 'MISSING_WORKFLOW_WEBHOOK_URL');
      assert.equal(res.retryable, false);
    }

    // Invalid phone
    const configuredSvc = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      fetchImpl: mockFetch,
    });
    const badPhoneRes = await configuredSvc.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '12345',
      variables: { recipientName: 'Prospect', trackedUrl: 'https://x.test' },
    });
    assert.equal(badPhoneRes.accepted, false);
    assert.equal(badPhoneRes.state, 'rejected_permanent');
    assert.equal(badPhoneRes.errorCategory, 'invalid_request_error');
    assert.equal(badPhoneRes.errorCode, 'INVALID_RECIPIENT_PHONE');

    // Missing template variables
    const missingVarsRes = await configuredSvc.sendNotification({
      workflow: 'booking_confirmed',
      destinationPhone: '9876543210',
      variables: { recipientName: 'Aarav', sessionTimeLabel: '   ', actionUrl: '' },
    });
    assert.equal(missingVarsRes.accepted, false);
    assert.equal(missingVarsRes.state, 'rejected_permanent');
    assert.equal(missingVarsRes.errorCategory, 'invalid_request_error');
    assert.equal(missingVarsRes.errorCode, 'MISSING_TEMPLATE_VARIABLES');
    assert.match(missingVarsRes.errorMessage || '', /sessionTimeLabel, actionUrl/);

    assert.equal(httpCalls, 0);
  });

  it('classifies HTTP 400, 401/403, template errors, 429, 500, and provider timeouts accurately', async () => {
    // 1. HTTP 400 Invalid request -> invalid_request_error, no retry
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
              message: 'Invalid payload for +919876543210 at https://app.wanotifier.com/webhooks/mock-nudge',
            },
          }),
          { status: 400 }
        );
      }) as typeof fetch,
    });
    const res400 = await svc400.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(count400, 1);
    assert.equal(res400.httpStatus, 400);
    assert.equal(res400.state, 'rejected_permanent');
    assert.equal(res400.errorCategory, 'invalid_request_error');
    assert.equal(res400.retryable, false);
    assert.equal(res400.errorMessage?.includes('9876543210'), false);
    assert.equal(res400.errorMessage?.includes('mock-nudge'), false);

    // 2. HTTP 401 and 403 -> authentication_error, no retry
    for (const status of [401, 403]) {
      let authCalls = 0;
      const authSvc = createWhatsAppService({
        getEnv: () => MOCK_WANOTIFIER_ENV,
        maxAttempts: 3,
        sleep: async () => {},
        fetchImpl: (async () => {
          authCalls += 1;
          return new Response(JSON.stringify({ message: 'Forbidden or invalid token' }), { status });
        }) as typeof fetch,
      });
      const authRes = await authSvc.sendNotification({
        workflow: 'downline_lead_alert',
        destinationPhone: '9876543210',
        variables: { leadName: 'Rahul', age: 29, location: 'Mumbai' },
      });
      assert.equal(authCalls, 1);
      assert.equal(authRes.httpStatus, status);
      assert.equal(authRes.errorCategory, 'authentication_error');
      assert.equal(authRes.state, 'rejected_permanent');
      assert.equal(authRes.retryable, false);
    }

    // 3. Meta template error (132000) -> template_error, no retry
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
      workflow: 'booking_confirmed',
      destinationPhone: '9876543210',
      variables: { recipientName: 'Rahul', sessionTimeLabel: '7 PM IST', actionUrl: 'https://cal.id/x' },
    });
    assert.equal(tplCalls, 1);
    assert.equal(tplRes.errorCategory, 'template_error');
    assert.equal(tplRes.state, 'rejected_permanent');
    assert.equal(tplRes.retryable, false);

    // 4. HTTP 429 -> rate_limit_error, transient & retried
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
      workflow: 'session_reminder',
      destinationPhone: '9876543210',
      variables: { recipientName: 'Rahul', sessionTimeLabel: '7 PM IST', joinUrl: 'https://webinar.gg/x' },
    });
    assert.equal(calls429, 2);
    assert.equal(res429.httpStatus, 429);
    assert.equal(res429.errorCategory, 'rate_limit_error');
    assert.equal(res429.state, 'failed_transient');
    assert.equal(res429.retryable, true);

    // 5. HTTP 500 -> server_error, transient & retried (with recovery on retry)
    let calls500 = 0;
    const svc500 = createWhatsAppService({
      getEnv: () => MOCK_WANOTIFIER_ENV,
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls500 += 1;
        if (calls500 === 1) {
          return new Response('Internal server error', { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true, id: 'wanotifier-500-recovered' }), { status: 200 });
      }) as typeof fetch,
    });
    const res500 = await svc500.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9876543210',
      variables: { recipientName: 'Prospect', trackedUrl: 'https://crestline-webinar-funnel.onrender.com/' },
    });
    assert.equal(calls500, 2);
    assert.equal(res500.accepted, true);
    assert.equal(res500.attempts, 2);
    assert.equal(res500.providerMessageId, 'wanotifier-500-recovered');

    // 6. Provider timeout -> uncertain_timeout, reconciliationRequired, NO blind retry, logged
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
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      leadId: 77,
      variables: { leadName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(timeoutCalls, 1);
    assert.equal(timeoutRes.accepted, false);
    assert.equal(timeoutRes.state, 'uncertain_timeout');
    assert.equal(timeoutRes.reconciliationRequired, true);
    assert.equal(timeoutRes.retryable, false);
    assert.equal(timeoutRes.errorCategory, 'network_timeout');
    assert.equal(loggedTimeouts.length, 1);
    assert.equal(loggedTimeouts[0].status, 'uncertain_timeout');
    assert.equal(loggedTimeouts[0].leadId, 77);
  });

  it('fails safely before network calls when configured template parameter count mismatches supplied values', async () => {
    let httpCalls = 0;
    const mockFetch = (async () => {
      httpCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    // 1. video_dropoff_nudge configured with 1 variable in WANotifier while code supplies 2
    const mismatchCountSvc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WANOTIFIER_ENV,
        WANOTIFIER_NUDGE_PARAM_COUNT: '1',
      }),
      fetchImpl: mockFetch,
    });
    const resCountMismatch = await mismatchCountSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(resCountMismatch.accepted, false);
    assert.equal(resCountMismatch.state, 'rejected_permanent');
    assert.equal(resCountMismatch.errorCategory, 'template_error');
    assert.equal(resCountMismatch.errorCode, 'TEMPLATE_PARAM_COUNT_MISMATCH');
    assert.equal(resCountMismatch.retryable, false);

    // 2. Default mode with mismatched WANOTIFIER_NUDGE_VAR_KEYS count
    const mismatchKeysSvc = createWhatsAppService({
      getEnv: () => ({
        ...MOCK_WANOTIFIER_ENV,
        WANOTIFIER_PAYLOAD_MODE: 'default',
        WANOTIFIER_NUDGE_VAR_KEYS: 'body_1',
      }),
      fetchImpl: mockFetch,
    });
    const resKeysMismatch = await mismatchKeysSvc.sendNotification({
      workflow: 'video_dropoff_nudge',
      destinationPhone: '9876543210',
      variables: { leadName: 'Rahul', resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9876543210' },
    });
    assert.equal(resKeysMismatch.accepted, false);
    assert.equal(resKeysMismatch.state, 'rejected_permanent');
    assert.equal(resKeysMismatch.errorCategory, 'template_error');
    assert.equal(resKeysMismatch.errorCode, 'TEMPLATE_PARAM_COUNT_MISMATCH');

    assert.equal(httpCalls, 0);
  });

  it('keeps delivery status stages honest and never infers sent/delivered/read from HTTP 2xx acceptance', () => {
    const acceptedStages = deriveWhatsAppDeliveryStages({
      status: 'accepted',
      provider: 'wanotifier',
      attempts: 1,
      accepted: true,
      accepted_at: '2026-12-18T10:00:00.000Z',
      reconciled_at: null,
    });
    assert.equal(acceptedStages.requestAttempted, true);
    assert.equal(acceptedStages.providerAccepted, true);
    assert.equal(acceptedStages.messageSent, null);
    assert.equal(acceptedStages.messageDelivered, null);
    assert.equal(acceptedStages.messageRead, null);
    assert.equal(acceptedStages.messageFailed, false);
    assert.equal(acceptedStages.reconciliationSource, 'wanotifier_dashboard_logs');

    const manuallyConfirmedStages = deriveWhatsAppDeliveryStages({
      status: 'accepted',
      provider: 'wanotifier',
      attempts: 1,
      accepted: true,
      accepted_at: '2026-12-18T10:00:00.000Z',
      reconciled_at: '2026-12-18T10:05:00.000Z',
    });
    assert.equal(manuallyConfirmedStages.messageSent, 'confirmed_manual');
    assert.equal(manuallyConfirmedStages.messageDelivered, null);
    assert.equal(manuallyConfirmedStages.messageRead, null);

    const timeoutStages = deriveWhatsAppDeliveryStages({
      status: 'uncertain_timeout',
      provider: 'wanotifier',
      attempts: 1,
      accepted: false,
      reconciled_at: null,
    });
    assert.equal(timeoutStages.requestAttempted, true);
    assert.equal(timeoutStages.providerAccepted, null);
    assert.equal(timeoutStages.reconciliationRequired, true);
    assert.equal(timeoutStages.messageFailed, false);

    const suppressedStages = deriveWhatsAppDeliveryStages({
      status: 'suppressed_opt_out',
      provider: 'wanotifier',
      attempts: 0,
      accepted: false,
    });
    assert.equal(suppressedStages.requestAttempted, false);
    assert.equal(suppressedStages.providerAccepted, null);
    assert.equal(suppressedStages.messageFailed, false);
  });
});
