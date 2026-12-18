import assert from 'node:assert/strict';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import { sendAiSensyTemplate } from '../aisensy.ts';
import {
  buildTrackedFunnelUrl,
  collectWebhookRecords,
  createAiSensyWebhookHandler,
  extractAiSensyPhone,
  extractAiSensyReferral,
  extractReferralFromText,
  type AiSensyWebhookDeps,
} from '../aisensyWebhook.ts';
import {
  findWhatsAppReferralByPhone,
  normalizePhoneKey,
  normalizeRefId,
  type QueryRunner,
  upsertWhatsAppReferral,
} from '../db.ts';

interface StoredReferralRow {
  phone_key: string;
  raw_phone: string;
  ref_id: string;
  created_at: string;
  updated_at: string;
}

function createMockPgRunner() {
  const rows = new Map<string, StoredReferralRow>();
  const executedQueries: Array<{ text: string; params: unknown[] }> = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      executedQueries.push({ text, params });

      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        const [phoneKey, rawPhone, refId, now] = params as [string, string, string, string];
        const existing = rows.get(phoneKey);
        if (existing) {
          rows.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone,
            ref_id: refId !== 'DIRECT' ? refId : existing.ref_id,
            created_at: existing.created_at,
            updated_at: now,
          });
        } else {
          rows.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone,
            ref_id: refId,
            created_at: now,
            updated_at: now,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT ref_id FROM whatsapp_referrals WHERE phone_key = \$1/i.test(text)) {
        const [phoneKey] = params as [string];
        const existing = rows.get(phoneKey);
        if (!existing) return { rows: [], rowCount: 0 };
        return { rows: [{ ref_id: existing.ref_id } as unknown as T], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in mock runner: ${text}`);
    },
  };

  return { rows, executedQueries, runner };
}

async function startTestApp(deps: AiSensyWebhookDeps) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const webhookHandler = createAiSensyWebhookHandler(deps);
  app.post('/api/webhooks/aisensy', (req, res, next) => {
    Promise.resolve(webhookHandler(req, res)).catch(next);
  });
  app.use(
    (
      err: Error & { status?: number; type?: string },
      _req: Request,
      res: Response,
      _next: NextFunction
    ) => {
      if (err instanceof SyntaxError && (err.type === 'entity.parse.failed' || err.status === 400)) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
      res.status(500).json({ error: 'Internal server error.' });
    }
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('AiSensy referral extraction & phone normalization', () => {
  it('1. extracts bracketed referral codes case-insensitively', () => {
    assert.equal(extractReferralFromText('Hi! Want details [Ref:910000847301]'), '910000847301');
    assert.equal(extractReferralFromText('hello [ref:910000847301]'), '910000847301');
    assert.equal(extractReferralFromText('Hi [Ref:DL01]'), 'DL01');
  });

  it('2. extracts unbracketed referral codes case-insensitively', () => {
    assert.equal(extractReferralFromText('Ref: 910000847301'), '910000847301');
    assert.equal(extractReferralFromText('Hi, ref: 910000847301 please share link'), '910000847301');
    assert.equal(extractReferralFromText('Ref:910000847301.'), '910000847301');
    assert.equal(extractReferralFromText('Check href: https://example.com'), 'DIRECT');
  });

  it('3. extracts referral codes with spaces and Ref: [code] syntax', () => {
    assert.equal(extractReferralFromText('Ref: [910000847301]'), '910000847301');
    assert.equal(extractReferralFromText('ref:  [ 910000847301 ]'), '910000847301');
    assert.equal(extractReferralFromText('[ Ref :  910000847301  ]'), '910000847301');
    assert.equal(extractReferralFromText('Ref:   910000847301  '), '910000847301');
    assert.equal(normalizeRefId('Ref: [910000847301]'), '910000847301');
  });

  it('4. returns DIRECT when referral code is missing', () => {
    assert.equal(extractReferralFromText('Hi! I want to join the webinar.'), 'DIRECT');
    const extracted = extractAiSensyReferral([{ message: 'Please send me the link' }]);
    assert.equal(extracted.refId, 'DIRECT');
  });

  it('5. rejects invalid or reserved referral codes via normalizeRefId', () => {
    assert.equal(extractReferralFromText('Ref: DIRECT'), 'DIRECT');
    assert.equal(extractReferralFromText('[Ref: NULL]'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: [NONE]'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: UNDEFINED'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: A'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: bad@code'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: [bad!code]'), 'DIRECT');
    assert.equal(extractReferralFromText('Ref: 123456789012345678901'), 'DIRECT');
  });

  it('6. rejects invalid or insufficient phone numbers', () => {
    assert.equal(normalizePhoneKey('12345'), '');
    assert.equal(normalizePhoneKey('987654321'), '');
    assert.equal(normalizePhoneKey('0000000000'), '');
    assert.equal(normalizePhoneKey('123456789012'), '');
    assert.equal(normalizePhoneKey('not-a-phone'), '');
    assert.equal(extractAiSensyPhone([{ phone: '12345' }]), null);
  });

  it('7. normalizes Indian WhatsApp phone numbers consistently to 10 digits', () => {
    assert.equal(normalizePhoneKey('+91 9876543210'), '9876543210');
    assert.equal(normalizePhoneKey('919876543210'), '9876543210');
    assert.equal(normalizePhoneKey('9876543210'), '9876543210');
    assert.equal(normalizePhoneKey('09876543210'), '9876543210');
    assert.equal(normalizePhoneKey('00919876543210'), '9876543210');
    assert.equal(normalizePhoneKey('+91-98765-43210'), '9876543210');

    const extracted = extractAiSensyPhone(
      collectWebhookRecords({ data: { contact: { phone_number: '+91 9876543210' } } })
    );
    assert.deepEqual(extracted, { phoneKey: '9876543210', rawPhone: '+91 9876543210' });
  });
});

describe('PostgreSQL whatsapp_referrals UPSERT & tracked URL', () => {
  it('9. performs parameterized PostgreSQL UPSERT and preserves created_at', async () => {
    const { rows, executedQueries, runner } = createMockPgRunner();

    const firstOk = await upsertWhatsAppReferral('+91 9876543210', '910000847301', runner);
    assert.equal(firstOk, true);
    assert.equal(executedQueries.length, 1);
    assert.match(executedQueries[0].text, /INSERT INTO whatsapp_referrals/i);
    assert.match(executedQueries[0].text, /ON CONFLICT \(phone_key\) DO UPDATE/i);
    assert.equal(executedQueries[0].params[0], '9876543210');
    assert.equal(executedQueries[0].params[1], '+91 9876543210');
    assert.equal(executedQueries[0].params[2], '910000847301');

    const createdAt = rows.get('9876543210')?.created_at;
    assert.ok(createdAt);

    // Attempting to upsert DIRECT or invalid phone is a no-op
    const directBlocked = await upsertWhatsAppReferral('+91 9876543210', 'DIRECT', runner);
    assert.equal(directBlocked, false);
    const badPhoneBlocked = await upsertWhatsAppReferral('12345', '910000847301', runner);
    assert.equal(badPhoneBlocked, false);
    assert.equal(executedQueries.length, 1);

    // Subsequent valid upsert updates raw_phone and preserves created_at
    await new Promise((r) => setTimeout(r, 5));
    const secondOk = await upsertWhatsAppReferral('919876543210', '910000847301', runner);
    assert.equal(secondOk, true);
    const updatedRow = rows.get('9876543210');
    assert.equal(updatedRow?.created_at, createdAt);
    assert.equal(updatedRow?.raw_phone, '919876543210');

    const lookedUp = await findWhatsAppReferralByPhone('+91 9876543210', runner);
    assert.equal(lookedUp, '910000847301');
  });

  it('builds tracked landing page URL via URL/URLSearchParams with production fallback', () => {
    assert.equal(
      buildTrackedFunnelUrl('9876543210', '910000847301', ''),
      'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301'
    );
    assert.equal(
      buildTrackedFunnelUrl('9876543210', '910000847301', 'https://custom.example.com/'),
      'https://custom.example.com/?phone=9876543210&ref=910000847301'
    );
  });
});

describe('AiSensy webhook HTTP integration & outbound campaign client', () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.AISENSY_API_KEY;

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) {
      delete process.env.AISENSY_API_KEY;
    } else {
      process.env.AISENSY_API_KEY = originalApiKey;
    }
  });

  it('8 & 10. preserves existing referral on follow-up without ref and sends outbound AiSensy payload', async () => {
    const { rows, runner } = createMockPgRunner();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    process.env.AISENSY_API_KEY = 'test-secret-key';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate,
      getAppUrl: () => undefined,
      getCampaignName: () => 'funnel_link_reply',
    });

    try {
      // Initial message with Ref: [910000847301]
      const res1 = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'message.sender.user',
          data: {
            message: {
              id: 'wamid.1',
              sender: 'USER',
              phone_number: '+91 9876543210',
              message_content: { text: 'Hi! Ref: [910000847301]' },
            },
          },
        }),
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { ok: boolean; ref: string; templateSent: boolean };
      assert.equal(body1.ok, true);
      assert.equal(body1.ref, '910000847301');
      assert.equal(body1.templateSent, true);
      assert.equal(rows.get('9876543210')?.ref_id, '910000847301');
      assert.equal(rows.get('9876543210')?.raw_phone, '+91 9876543210');

      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, 'https://backend.aisensy.com/campaign/t1/api/v2');
      assert.deepEqual(fetchCalls[0].body, {
        apiKey: 'test-secret-key',
        campaignName: 'funnel_link_reply',
        destination: '919876543210',
        userName: 'Prospect',
        templateParams: [
          'Prospect',
          'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
        ],
      });

      // Follow-up message WITHOUT ref or with invalid ref must preserve 910000847301
      const res2 = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'message.sender.user',
          data: {
            message: {
              id: 'wamid.2',
              sender: 'USER',
              phone_number: '919876543210',
              message_content: { text: 'Please resend link. Ref: NULL' },
            },
          },
        }),
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as { ok: boolean; ref: string };
      assert.equal(body2.ref, '910000847301');
      assert.equal(rows.get('9876543210')?.ref_id, '910000847301');
      assert.equal(fetchCalls.length, 2);
      assert.deepEqual(fetchCalls[1].body.templateParams, [
        'Prospect',
        'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
      ]);

      // Message with missing ref for a brand-new phone uses DIRECT without inserting into DB
      const res3 = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '9988776655',
          message: 'Hi! Tell me more about the webinar.',
        }),
      });
      assert.equal(res3.status, 200);
      const body3 = (await res3.json()) as { ok: boolean; ref: string };
      assert.equal(body3.ref, 'DIRECT');
      assert.equal(rows.has('9988776655'), false);
      assert.equal(fetchCalls.length, 3);
      assert.deepEqual(fetchCalls[2].body.templateParams, [
        'Prospect',
        'https://crestline-webinar-funnel.onrender.com/?phone=9988776655&ref=DIRECT',
      ]);

      // Invalid/insufficient sender phone is rejected without DB write or outbound template
      const res4 = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '12345',
          message: 'Ref: 910000847301',
        }),
      });
      assert.equal(res4.status, 200);
      const body4 = (await res4.json()) as { ok: boolean; warning?: string };
      assert.equal(body4.warning, 'phone_not_found');
      assert.equal(fetchCalls.length, 3);
    } finally {
      await srv.close();
    }
  });

  it('10b. handles outbound AiSensy API failure gracefully without failing webhook', async () => {
    const { runner } = createMockPgRunner();
    process.env.AISENSY_API_KEY = 'test-secret-key';
    globalThis.fetch = (async () => new Response('Upstream error', { status: 500 })) as typeof fetch;

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate,
      getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      getCampaignName: () => 'funnel_link_reply',
    });

    try {
      const res = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '9876543210',
          message: 'Ref: 910000847301',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; ref: string; templateSent: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.ref, '910000847301');
      assert.equal(body.templateSent, false);
    } finally {
      await srv.close();
    }
  });

  it('11. rejects malformed JSON webhook payloads safely with 400', async () => {
    const { runner } = createMockPgRunner();
    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate: async () => true,
    });

    try {
      const res = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"phone": "+91 9876543210", invalid',
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Invalid JSON payload.');
    } finally {
      await srv.close();
    }
  });

  it('12. deduplicates duplicate inbound webhook messages and ignores status callbacks', async () => {
    const { runner } = createMockPgRunner();
    let templateCalls = 0;

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate: async () => {
        templateCalls += 1;
        return true;
      },
      getCampaignName: () => 'funnel_link_reply',
    });

    try {
      const duplicatePayload = {
        phone: '+91 9876543210',
        message: 'Hi! [Ref:910000847301]',
      };

      const first = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(duplicatePayload),
      });
      assert.equal(first.status, 200);
      const firstBody = (await first.json()) as { ok: boolean; ref: string; duplicate?: boolean };
      assert.equal(firstBody.ok, true);
      assert.equal(firstBody.ref, '910000847301');
      assert.equal(firstBody.duplicate, undefined);

      const second = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(duplicatePayload),
      });
      assert.equal(second.status, 200);
      const secondBody = (await second.json()) as { ok: boolean; ref: string; duplicate?: boolean };
      assert.equal(secondBody.ok, true);
      assert.equal(secondBody.duplicate, true);
      assert.equal(secondBody.ref, '910000847301');
      assert.equal(templateCalls, 1);

      // Duplicate with explicit wamid is also deduplicated
      const wamidPayload = {
        phone: '+91 9876543210',
        wamid: 'wamid.dedup.999',
        message: 'Hi! [Ref:910000847301]',
      };
      const wamidFirst = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wamidPayload),
      });
      assert.equal(wamidFirst.status, 200);
      assert.equal(((await wamidFirst.json()) as { duplicate?: boolean }).duplicate, undefined);
      assert.equal(templateCalls, 2);

      const wamidSecond = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wamidPayload),
      });
      assert.equal(wamidSecond.status, 200);
      assert.equal(((await wamidSecond.json()) as { duplicate?: boolean }).duplicate, true);
      assert.equal(templateCalls, 2);

      // Delivery status callback with Ref text inside outbound echo is ignored
      const statusCallback = await originalFetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'message.sender.api',
          status: 'DELIVERED',
          phone_number: '919876543210',
          message: 'Ref: 910000847301',
        }),
      });
      assert.equal(statusCallback.status, 200);
      const statusBody = (await statusCallback.json()) as { ok: boolean; ignored?: boolean };
      assert.equal(statusBody.ignored, true);
      assert.equal(templateCalls, 2);
    } finally {
      await srv.close();
    }
  });
});

describe('Realistic AiSensy & WhatsApp Cloud API webhook fixtures', () => {
  it('13. parses official Meta WhatsApp Cloud API nested text message & deduplicates wamid without picking metadata phone', async () => {
    const { rows, runner } = createMockPgRunner();
    const sentTemplates: Array<{ destinationPhone: string; templateParams: string[] }> = [];

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate: async (req) => {
        sentTemplates.push({
          destinationPhone: req.destinationPhone,
          templateParams: req.templateParams,
        });
        return true;
      },
      getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      getCampaignName: () => 'funnel_link_reply',
    });

    const metaCloudFixture = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '919999900000',
                  phone_number_id: '106540352242922',
                },
                contacts: [
                  {
                    profile: { name: 'Aarav Patel' },
                    wa_id: '919876543210',
                  },
                ],
                messages: [
                  {
                    from: '919876543210',
                    id: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSRjQ1NkEwQ0Y2RUI0NkFBMEEA',
                    timestamp: '1749416383',
                    type: 'text',
                    text: {
                      body: 'Hello, I want to join. Ref: 910000847301',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    try {
      const res1 = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metaCloudFixture),
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { ok: boolean; ref: string; templateSent: boolean };
      assert.equal(body1.ok, true);
      assert.equal(body1.ref, '910000847301');
      assert.equal(body1.templateSent, true);
      assert.equal(rows.get('9876543210')?.ref_id, '910000847301');
      assert.equal(rows.has('9999900000'), false);
      assert.deepEqual(sentTemplates, [
        {
          destinationPhone: '9876543210',
          templateParams: [
            'Prospect',
            'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301',
          ],
        },
      ]);

      // Retry with same Meta wamid is deduplicated
      const res2 = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metaCloudFixture),
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as { ok: boolean; duplicate?: boolean; ref: string };
      assert.equal(body2.duplicate, true);
      assert.equal(body2.ref, '910000847301');
      assert.equal(sentTemplates.length, 1);
    } finally {
      await srv.close();
    }
  });

  it('14. parses interactive button/list replies, media captions, and varied non-`message` body keys', async () => {
    const { rows, runner } = createMockPgRunner();
    const sentUrls: string[] = [];

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate: async (req) => {
        sentUrls.push(req.templateParams[1]);
        return true;
      },
      getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
      getCampaignName: () => 'funnel_link_reply',
    });

    try {
      // Interactive button reply under payload.messages[] (AiSensy wrapper)
      const interactiveRes = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'messages',
          event: 'incoming_message',
          payload: {
            messaging_product: 'whatsapp',
            contacts: [{ wa_id: '919811111111' }],
            messages: [
              {
                from: '919811111111',
                id: 'wamid.interactive.1',
                type: 'interactive',
                interactive: {
                  type: 'button_reply',
                  button_reply: {
                    id: 'btn_register',
                    title: 'Register Now [Ref:910000847301]',
                  },
                },
              },
            ],
          },
        }),
      });
      assert.equal(interactiveRes.status, 200);
      assert.equal(((await interactiveRes.json()) as { ref: string }).ref, '910000847301');
      assert.equal(rows.get('9811111111')?.ref_id, '910000847301');

      // Media message with caption (no text.body and no message field)
      const mediaRes = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [
            {
              changes: [
                {
                  value: {
                    messages: [
                      {
                        from: '919822222222',
                        id: 'wamid.image.1',
                        type: 'image',
                        image: {
                          id: 'media_999',
                          caption: 'Screenshot Ref: [910000847302]',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      });
      assert.equal(mediaRes.status, 200);
      assert.equal(((await mediaRes.json()) as { ref: string }).ref, '910000847302');
      assert.equal(rows.get('9822222222')?.ref_id, '910000847302');

      // Custom connector payload using incoming_message + sender.whatsapp_phone while ignoring recipient.phone
      const customRes = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'message_received',
          recipient: { phone: '+91 9000000000' },
          sender: { whatsapp_phone: '+91 9833333333' },
          incoming_message: 'Interested! Ref: DL01',
        }),
      });
      assert.equal(customRes.status, 200);
      assert.equal(((await customRes.json()) as { ref: string }).ref, 'DL01');
      assert.equal(rows.get('9833333333')?.ref_id, 'DL01');
      assert.equal(rows.has('9000000000'), false);

      assert.deepEqual(sentUrls, [
        'https://crestline-webinar-funnel.onrender.com/?phone=9811111111&ref=910000847301',
        'https://crestline-webinar-funnel.onrender.com/?phone=9822222222&ref=910000847302',
        'https://crestline-webinar-funnel.onrender.com/?phone=9833333333&ref=DL01',
      ]);
    } finally {
      await srv.close();
    }
  });

  it('15. ignores deeply nested Meta Cloud API statuses[] and mixed topic/event status callbacks', async () => {
    const { runner } = createMockPgRunner();
    let outboundCalls = 0;

    const srv = await startTestApp({
      upsertWhatsAppReferral: (rawPhone, rawRefId) =>
        upsertWhatsAppReferral(rawPhone, rawRefId, runner),
      findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, runner),
      sendAiSensyTemplate: async () => {
        outboundCalls += 1;
        return true;
      },
      getCampaignName: () => 'funnel_link_reply',
    });

    try {
      // Deeply nested Meta statuses[] callback (beyond slice(0, 4))
      const metaStatusRes = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          object: 'whatsapp_business_account',
          entry: [
            {
              id: '102290129340398',
              changes: [
                {
                  field: 'messages',
                  value: {
                    messaging_product: 'whatsapp',
                    metadata: {
                      display_phone_number: '919999900000',
                      phone_number_id: '106540352242922',
                    },
                    contacts: [{ wa_id: '919876543210' }],
                    statuses: [
                      {
                        id: 'wamid.HBg.status1',
                        status: 'delivered',
                        timestamp: '1749416400',
                        recipient_id: '919876543210',
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      });
      assert.equal(metaStatusRes.status, 200);
      assert.equal(((await metaStatusRes.json()) as { ignored?: boolean }).ignored, true);

      // Wrapper where topic is "messages" but event is "message_status"
      const mixedStatusRes = await fetch(`${srv.baseUrl}/api/webhooks/aisensy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'messages',
          event: 'message_status',
          status: 'READ',
          phone_number: '919876543210',
        }),
      });
      assert.equal(mixedStatusRes.status, 200);
      assert.equal(((await mixedStatusRes.json()) as { ignored?: boolean }).ignored, true);
      assert.equal(outboundCalls, 0);
    } finally {
      await srv.close();
    }
  });
});
