import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateWaNotifierConfig } from '../wanotifierConfigValidator.ts';
import {
  getRequiredFieldCount,
  getWorkflowTemplateConfig,
  PHASE1_REQUIRED_WORKFLOWS,
} from '../whatsappTemplates.ts';

function buildValidPhase1Env(
  mode: 'custom' | 'default' = 'custom'
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    WHATSAPP_PROVIDER: 'wanotifier',
    WANOTIFIER_PAYLOAD_MODE: mode,
    WANOTIFIER_WEBHOOK_SECRET: 'whsec_prod_secret_1234567890',
  };

  for (let i = 0; i < PHASE1_REQUIRED_WORKFLOWS.length; i += 1) {
    const wf = PHASE1_REQUIRED_WORKFLOWS[i];
    const cfg = getWorkflowTemplateConfig(wf);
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

describe('validateWaNotifierConfig', () => {
  it('passes for all 11 required Phase 1 workflows in both custom and default modes', () => {
    for (const mode of ['custom', 'default'] as const) {
      const res = validateWaNotifierConfig(buildValidPhase1Env(mode));
      assert.equal(res.valid, true, `Expected valid=true in ${mode} mode: ${res.errors.join('; ')}`);
      assert.equal(res.errors.length, 0);
      assert.equal(res.checkedWorkflows, 11);
      assert.equal(res.warnings.length, 0);
    }
  });

  it('checks every one of the 11 Phase 1 workflows for missing URLs, invalid/wrong param counts, and mismatched var keys', () => {
    for (const wf of PHASE1_REQUIRED_WORKFLOWS) {
      const cfg = getWorkflowTemplateConfig(wf);
      const expectedCount = getRequiredFieldCount(wf);

      // 1. Missing webhook URL
      const missingUrlEnv = buildValidPhase1Env('custom');
      delete missingUrlEnv[cfg.wanotifierWebhookUrlEnvVar];
      const missingRes = validateWaNotifierConfig(missingUrlEnv);
      assert.equal(missingRes.valid, false);
      assert.ok(
        missingRes.errors.some(
          (e) => e.includes(cfg.wanotifierWebhookUrlEnvVar) && e.includes(`"${wf}"`)
        ),
        `Expected missing URL error for ${wf}`
      );

      // 2. Non-integer param count
      const badIntEnv = buildValidPhase1Env('custom');
      badIntEnv[cfg.wanotifierParamCountEnvVar] = 'two';
      const badIntRes = validateWaNotifierConfig(badIntEnv);
      assert.equal(badIntRes.valid, false);
      assert.ok(
        badIntRes.errors.some(
          (e) => e.includes(cfg.wanotifierParamCountEnvVar) && e.includes(`"${wf}"`)
        )
      );

      // 3. Mismatched param count
      const wrongCountEnv = buildValidPhase1Env('custom');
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

      // 4. Missing/mismatched VAR_KEYS in default mode
      const badVarKeysEnv = buildValidPhase1Env('default');
      badVarKeysEnv[cfg.wanotifierVarKeysEnvVar] = 'only_one_key';
      const badVarKeysRes = validateWaNotifierConfig(badVarKeysEnv);
      assert.equal(badVarKeysRes.valid, false);
      assert.ok(
        badVarKeysRes.errors.some(
          (e) => e.includes(cfg.wanotifierVarKeysEnvVar) && e.includes(`"${wf}"`)
        )
      );

      // 5. Duplicate VAR_KEYS within a single workflow
      const dupKeyEnv = buildValidPhase1Env('default');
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

  it('rejects duplicate URLs across workflows, http:// URLs, placeholders, and missing secret without echoing secrets', () => {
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

  it('enforces 2-variable alignment on video_dropoff_nudge and preserves WHATSAPP_PROVIDER read-only behavior', () => {
    const envBefore: Record<string, string | undefined> = {
      ...buildValidPhase1Env('custom'),
      WHATSAPP_PROVIDER: 'aisensy',
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n-legacy',
      WANOTIFIER_NUDGE_PARAM_COUNT: '1',
    };
    const mismatchRes = validateWaNotifierConfig(envBefore);
    assert.equal(mismatchRes.valid, false);
    assert.equal(envBefore.WHATSAPP_PROVIDER, 'aisensy');
    assert.ok(mismatchRes.errors.some((e) => e.includes('TEMPLATE_PARAM_COUNT_MISMATCH')));

    const confirmedRes = validateWaNotifierConfig({
      ...buildValidPhase1Env('custom'),
      WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/n-legacy',
      WANOTIFIER_NUDGE_PARAM_COUNT: '2',
    });
    assert.equal(confirmedRes.valid, true);
    assert.equal(confirmedRes.errors.length, 0);
    assert.equal(confirmedRes.warnings.length, 0);
    assert.equal(confirmedRes.checkedWorkflows, 12);
  });
});
