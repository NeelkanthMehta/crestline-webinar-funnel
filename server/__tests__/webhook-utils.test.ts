import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { normalizePhoneKey, normalizeRefId } from '../db.ts';
import {
  buildTrackedFunnelUrl,
  extractInboundPhone,
  extractInboundReferral,
  extractReferralFromText,
} from '../webhookUtils.ts';
import { createWhatsAppService } from '../whatsapp.ts';

describe('Shared webhookUtils helpers & AiSensy retirement guards', () => {
  it('extracts referral codes case-insensitively and handles bracketed/unbracketed syntax', () => {
    assert.equal(extractReferralFromText('Hi [Ref:910000847301]'), '910000847301');
    assert.equal(extractReferralFromText('ref:DL01 please share'), 'DL01');
    assert.equal(extractReferralFromText('Ref: [team_9]'), 'TEAM_9');
    assert.equal(extractReferralFromText('Please send me the link'), 'DIRECT');
    assert.equal(extractInboundReferral([{ message: 'Please send me the link' }]).refId, 'DIRECT');
    assert.equal(normalizeRefId('DIRECT'), 'DIRECT');
    assert.equal(normalizeRefId('NULL'), 'DIRECT');
    assert.equal(normalizePhoneKey('12345'), '');
    assert.equal(normalizePhoneKey('+91 98765-43210'), '9876543210');
    assert.equal(extractInboundPhone([{ phone: '12345' }]), null);
  });

  it('builds tracked landing page URL cleanly', () => {
    const url = buildTrackedFunnelUrl(
      '9876543210',
      '910000847301',
      'https://crestline-webinar-funnel.onrender.com'
    );
    assert.equal(
      url,
      'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301'
    );
  });

  it('fails closed in default checkOptOut when DB throws (no silent opt-out bypass)', async () => {
    const origDb = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/nonexistent';
    try {
      const svc = createWhatsAppService({
        getEnv: () => ({
          WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          WANOTIFIER_API_KEY: 'test_api_key_placeholder_free',
        }),
        fetchImpl: (async () => {
          throw new Error('HTTP must not be called when opt-out DB fails');
        }) as typeof fetch,
      });
      const res = await svc.sendNotification({
        workflow: 'funnel_link_reply',
        destinationPhone: '9876543210',
        serviceWindow: {
          isAuthenticatedInbound: true,
          sourceEventId: 'del-opt-fail-1',
          inboundTimestampIso: new Date(Date.now() - 60_000).toISOString(),
          inboundTimestampSource: 'data.message.created_datetime',
          replyPurpose: 'requested_funnel_link_reply',
        },
        variables: { recipientName: 'Rahul', trackedUrl: 'https://x.test' },
      });
      assert.equal(res.state, 'suppressed_opt_out');
      assert.equal(res.errorCode, 'RECIPIENT_OPTED_OUT');
    } finally {
      if (origDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = origDb;
    }
  });

  it('confirms server.ts no longer mounts /api/webhooks/aisensy or imports aisensy modules', async () => {
    const serverSrc = await fs.readFile(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.equal(/aisensy/i.test(serverSrc), false);
    assert.equal(serverSrc.includes('/api/webhooks/aisensy'), false);
    assert.equal(serverSrc.includes('/api/webhooks/wanotifier'), true);
  });
});
