import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DOWNLINE_TELEGRAM_WORKFLOWS } from '../dlTelegramWorkflows.ts';
import {
  DEPRECATED_FUNNEL_TEMPLATE_ENV_VARS,
  getLeadWorkflowConfig,
  getRequiredFieldCount,
  type LeadWhatsAppWorkflowId,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  TEMPLATE_LEAD_WHATSAPP_WORKFLOWS,
} from '../leadWhatsAppWorkflows.ts';
import { validateWaNotifierConfig } from '../wanotifierConfigValidator.ts';

function buildValidLeadEnv(
  mode: 'custom' | 'default' = 'custom'
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    WANOTIFIER_API_KEY: 'wn_api_key_test_1234567890',
    WANOTIFIER_PAYLOAD_MODE: mode,
    WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
  };

  for (let i = 0; i < TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.length; i += 1) {
    const wf = TEMPLATE_LEAD_WHATSAPP_WORKFLOWS[i];
    const cfg = getLeadWorkflowConfig(wf);
    const count = getRequiredFieldCount(wf);
    env[cfg.wanotifierWebhookUrlEnvVar] = `https://app.wanotifier.com/webhooks/wf-${i + 1}`;
    env[cfg.wanotifierParamCountEnvVar] = String(count);
    if (mode === 'default') {
      env[cfg.wanotifierVarKeysEnvVar] = Array.from(
        { length: count },
        (_, idx) => `var_${i + 1}_${idx + 1}`
      ).join(',');
    }
  }

  return env;
}

describe('validateWaNotifierConfig (Option A: 1 session reply + 7 templates)', () => {
  it('passes for WANOTIFIER_API_KEY + all 7 template workflows in both custom and default modes', () => {
    for (const mode of ['custom', 'default'] as const) {
      const res = validateWaNotifierConfig(buildValidLeadEnv(mode));
      assert.equal(res.valid, true, `Expected valid=true in ${mode} mode: ${res.errors.join('; ')}`);
      assert.equal(res.provider, 'wanotifier');
      assert.equal(res.errors.length, 0);
      assert.equal(res.checkedWorkflows, 8);
      assert.equal(res.sessionReplyWorkflows, 1);
      assert.equal(res.templateWorkflows, 7);
      assert.equal(res.warnings.length, 0);
    }
    assert.deepEqual(
      TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.map((wf) => getRequiredFieldCount(wf)),
      [2, 2, 2, 5, 4, 4, 4]
    );
  });

  it('requires WANOTIFIER_API_KEY without echoing it and warns on retired Funnel template vars', () => {
    const missingKeyEnv = buildValidLeadEnv('custom');
    delete missingKeyEnv.WANOTIFIER_API_KEY;
    const missingKeyRes = validateWaNotifierConfig(missingKeyEnv);
    assert.equal(missingKeyRes.valid, false);
    assert.ok(missingKeyRes.errors.some((e) => e.includes('WANOTIFIER_API_KEY')));

    const placeholderKeyEnv = buildValidLeadEnv('custom');
    placeholderKeyEnv.WANOTIFIER_API_KEY = 'paste_your_api_key_here';
    const placeholderRes = validateWaNotifierConfig(placeholderKeyEnv);
    assert.equal(placeholderRes.valid, false);
    assert.ok(placeholderRes.errors.every((e) => !e.includes('paste_your_api_key_here')));

    const withDeprecatedFunnel: Record<string, string | undefined> = {
      ...buildValidLeadEnv('custom'),
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/retired-funnel',
      WANOTIFIER_FUNNEL_VAR_KEYS: 'v1,v2',
      WANOTIFIER_FUNNEL_PARAM_COUNT: '2',
    };
    const depRes = validateWaNotifierConfig(withDeprecatedFunnel);
    assert.equal(depRes.valid, true);
    assert.equal(depRes.warnings.length, 1);
    for (const v of DEPRECATED_FUNNEL_TEMPLATE_ENV_VARS) {
      assert.ok(depRes.warnings[0].includes(v));
    }
    assert.ok(!depRes.warnings[0].includes('retired-funnel'));
  });

  it('excludes DL Telegram workflows from WANotifier validation and warns on deprecated DL env vars', () => {
    assert.equal(DOWNLINE_TELEGRAM_WORKFLOWS.length, 3);
    assert.ok(!REQUIRED_LEAD_WHATSAPP_WORKFLOWS.includes('downline_lead_alert' as LeadWhatsAppWorkflowId));
    assert.ok(
      !REQUIRED_LEAD_WHATSAPP_WORKFLOWS.includes('crestline_booking_confirmation_dl' as LeadWhatsAppWorkflowId)
    );
    assert.ok(
      !REQUIRED_LEAD_WHATSAPP_WORKFLOWS.includes('crestline_reminder_final_dl' as LeadWhatsAppWorkflowId)
    );

    const envWithLegacyDl: Record<string, string | undefined> = {
      ...buildValidLeadEnv('custom'),
      WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/deprecated-alert',
      WANOTIFIER_BOOKING_DL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/deprecated-dl-book',
    };
    const res = validateWaNotifierConfig(envWithLegacyDl);
    assert.equal(res.valid, true);
    assert.equal(res.checkedWorkflows, 8);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /Deprecated DL WANotifier env var/);
    assert.match(res.warnings[0], /Telegram/);
  });

  it('checks every one of the 7 template Lead workflows for missing URLs, invalid/wrong param counts, and mismatched var keys', () => {
    for (const wf of TEMPLATE_LEAD_WHATSAPP_WORKFLOWS) {
      const cfg = getLeadWorkflowConfig(wf);
      const expectedCount = getRequiredFieldCount(wf);

      const missingUrlEnv = buildValidLeadEnv('custom');
      delete missingUrlEnv[cfg.wanotifierWebhookUrlEnvVar];
      const missingRes = validateWaNotifierConfig(missingUrlEnv);
      assert.equal(missingRes.valid, false);
      assert.ok(
        missingRes.errors.some(
          (e) => e.includes(cfg.wanotifierWebhookUrlEnvVar) && e.includes(`"${wf}"`)
        )
      );

      const badIntEnv = buildValidLeadEnv('custom');
      badIntEnv[cfg.wanotifierParamCountEnvVar] = 'two';
      const badIntRes = validateWaNotifierConfig(badIntEnv);
      assert.equal(badIntRes.valid, false);
      assert.ok(
        badIntRes.errors.some(
          (e) => e.includes(cfg.wanotifierParamCountEnvVar) && e.includes(`"${wf}"`)
        )
      );

      const wrongCountEnv = buildValidLeadEnv('custom');
      wrongCountEnv[cfg.wanotifierParamCountEnvVar] = String(expectedCount + 1);
      const wrongCountRes = validateWaNotifierConfig(wrongCountEnv);
      assert.equal(wrongCountRes.valid, false);
      assert.ok(
        wrongCountRes.errors.some(
          (e) =>
            e.includes('TEMPLATE_PARAM_COUNT_MISMATCH') &&
            e.includes(cfg.wanotifierParamCountEnvVar)
        )
      );

      const badVarKeysEnv = buildValidLeadEnv('default');
      badVarKeysEnv[cfg.wanotifierVarKeysEnvVar] = 'only_one_key';
      const badVarKeysRes = validateWaNotifierConfig(badVarKeysEnv);
      assert.equal(badVarKeysRes.valid, false);
      assert.ok(
        badVarKeysRes.errors.some(
          (e) => e.includes(cfg.wanotifierVarKeysEnvVar) && e.includes(`"${wf}"`)
        )
      );

      const dupKeyEnv = buildValidLeadEnv('default');
      dupKeyEnv[cfg.wanotifierVarKeysEnvVar] = Array.from(
        { length: expectedCount },
        () => 'same_key'
      ).join(',');
      const dupKeyRes = validateWaNotifierConfig(dupKeyEnv);
      assert.equal(dupKeyRes.valid, false);
      assert.ok(
        dupKeyRes.errors.some(
          (e) => e.includes(cfg.wanotifierVarKeysEnvVar) && e.includes('duplicate')
        )
      );
    }
  });

  it('rejects duplicate URLs, http:// URLs, placeholders, and weak/missing secrets without echoing secrets', () => {
    const res = validateWaNotifierConfig({
      WANOTIFIER_PAYLOAD_MODE: 'default',
      WANOTIFIER_WEBHOOK_SECRET: 'short',
      WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/shared-secret-token',
      WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'http://app.wanotifier.com/webhooks/insecure',
      WANOTIFIER_NUDGE_01_WEBHOOK_URL: '',
      WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.com/placeholder',
      WANOTIFIER_NUDGE_01_VAR_KEYS: 'body_1',
    });

    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_API_KEY')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_WEBHOOK_SECRET')));
    assert.ok(res.errors.some((e) => e.includes('duplicates')));
    assert.ok(res.errors.some((e) => e.includes('https://')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_NUDGE_01_WEBHOOK_URL is not configured')));
    assert.ok(res.errors.some((e) => e.includes('placeholder')));
    assert.ok(res.errors.some((e) => e.includes('WANOTIFIER_NUDGE_01_VAR_KEYS must define 2')));
    assert.ok(res.errors.every((e) => !e.includes('shared-secret-token') && !e.includes('short')));
  });
});
