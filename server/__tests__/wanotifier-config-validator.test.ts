import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateWaNotifierConfig } from '../wanotifierConfigValidator.ts';

describe('validateWaNotifierConfig', () => {
  it('passes for complete, distinct HTTPS custom-mode notification URLs and signing secret', () => {
    const res = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'wanotifier',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n1',
      WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n2',
      WANOTIFIER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n3',
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n4',
      WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n5',
    });

    assert.equal(res.valid, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.checkedWorkflows, 5);
  });

  it('rejects missing URLs, duplicate URLs across workflows, http:// URLs, and missing secret without echoing secrets', () => {
    const res = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'aisensy',
      WANOTIFIER_PAYLOAD_MODE: 'default',
      WANOTIFIER_WEBHOOK_SECRET: 'short',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_BOOKING_WEBHOOK_URL: 'http://app.wanotifier.com/webhooks/insecure',
      WANOTIFIER_NUDGE_WEBHOOK_URL: '',
      WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://example.com/placeholder',
      WANOTIFIER_FUNNEL_VAR_KEYS: 'body_1',
    });

    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_WEBHOOK_SECRET')));
    assert.ok(res.errors.some((e) => e.includes('duplicates')));
    assert.ok(res.errors.some((e) => e.includes('https://')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_NUDGE_WEBHOOK_URL is not configured')));
    assert.ok(res.errors.some((e) => e.includes('placeholder')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_FUNNEL_VAR_KEYS must define 2')));
    assert.ok(res.errors.every((e) => !e.includes('shared-secret-token') && !e.includes('short')));
    assert.ok(res.warnings.some((w) => w.includes('WHATSAPP_PROVIDER is currently "aisensy"')));
  });
});
