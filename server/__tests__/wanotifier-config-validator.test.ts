import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateWaNotifierConfig } from '../wanotifierConfigValidator.ts';

const VALID_PHASE1_URLS = {
  WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n1',
  WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n2',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n3',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n4',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n5',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n6',
  WANOTIFIER_BOOKING_DL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n7',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n8',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n9',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n10',
  WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n11',
};

describe('validateWaNotifierConfig', () => {
  it('passes for complete, distinct HTTPS custom-mode notification URLs and signing secret', () => {
    const res = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'wanotifier',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
      ...VALID_PHASE1_URLS,
    });

    assert.equal(res.valid, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.checkedWorkflows, 11);
  });

  it('rejects missing URLs, duplicate URLs across workflows, http:// URLs, and missing secret without echoing secrets', () => {
    const res = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'aisensy',
      WANOTIFIER_PAYLOAD_MODE: 'default',
      WANOTIFIER_WEBHOOK_SECRET: 'short',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'http://app.wanotifier.com/webhooks/insecure',
      WANOTIFIER_NUDGE_01_WEBHOOK_URL: '',
      WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.com/placeholder',
      WANOTIFIER_FUNNEL_VAR_KEYS: 'body_1',
    });

    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_WEBHOOK_SECRET')));
    assert.ok(res.errors.some((e) => e.includes('duplicates')));
    assert.ok(res.errors.some((e) => e.includes('https://')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_NUDGE_01_WEBHOOK_URL is not configured')));
    assert.ok(res.errors.some((e) => e.includes('placeholder')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_FUNNEL_VAR_KEYS must define 2')));
    assert.ok(res.errors.every((e) => !e.includes('shared-secret-token') && !e.includes('short')));
    assert.ok(res.warnings.some((w) => w.includes('WHATSAPP_PROVIDER is currently "aisensy"')));
  });

  it('enforces 2-variable alignment on video_dropoff_nudge and rejects mismatches across Phase 1 templates', () => {
    const mismatchRes = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'wanotifier',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
      ...VALID_PHASE1_URLS,
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n-legacy',
      WANOTIFIER_NUDGE_PARAM_COUNT: '1',
    });
    assert.equal(mismatchRes.valid, false);
    assert.ok(mismatchRes.errors.some((e) => e.includes('TEMPLATE_PARAM_COUNT_MISMATCH')));

    const confirmedRes = validateWaNotifierConfig({
      WHATSAPP_PROVIDER: 'wanotifier',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
      ...VALID_PHASE1_URLS,
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n-legacy',
      WANOTIFIER_NUDGE_PARAM_COUNT: '2',
      WANOTIFIER_BOOKING_LEAD_PARAM_COUNT: '5',
      WANOTIFIER_BOOKING_DL_PARAM_COUNT: '6',
    });
    assert.equal(confirmedRes.valid, true);
    assert.equal(confirmedRes.errors.length, 0);
    assert.equal(confirmedRes.warnings.length, 0);
    assert.equal(confirmedRes.checkedWorkflows, 12);
  });
});
