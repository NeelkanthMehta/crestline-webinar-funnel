import {
  ALL_WHATSAPP_WORKFLOWS,
  getWorkflowTemplateConfig,
  type WhatsAppWorkflowId,
} from './whatsappTemplates.ts';

export interface WaNotifierConfigValidationResult {
  valid: boolean;
  provider: string;
  payloadMode: string;
  checkedWorkflows: number;
  errors: string[];
  warnings: string[];
}

const EXPECTED_PARAM_COUNTS: Record<WhatsAppWorkflowId, number> = {
  funnel_link_reply: 2,
  downline_lead_alert: 3,
  booking_confirmed: 3,
  video_dropoff_nudge: 1,
  session_reminder: 3,
};

function looksLikePlaceholder(raw: string): boolean {
  return /(?:your[_-]|paste|placeholder|example\.com|<|>)/i.test(raw);
}

function summarizeHost(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

export function validateWaNotifierConfig(
  env: Record<string, string | undefined> = process.env
): WaNotifierConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const provider = (env.WHATSAPP_PROVIDER || 'aisensy').trim().toLowerCase() || 'aisensy';
  if (provider !== 'wanotifier') {
    warnings.push(
      `WHATSAPP_PROVIDER is currently "${provider}". Keep "aisensy" until cutover verification, then set WHATSAPP_PROVIDER=wanotifier.`
    );
  }

  const rawPayloadMode = (env.WANOTIFIER_PAYLOAD_MODE || 'custom').trim().toLowerCase();
  if (rawPayloadMode !== 'custom' && rawPayloadMode !== 'default') {
    errors.push(
      `WANOTIFIER_PAYLOAD_MODE "${rawPayloadMode}" is invalid; expected "custom" or "default".`
    );
  }

  const webhookSecret = (env.WANOTIFIER_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    errors.push('WANOTIFIER_WEBHOOK_SECRET is missing (required for HMAC-SHA256 webhook verification).');
  } else if (looksLikePlaceholder(webhookSecret) || webhookSecret.length < 16) {
    errors.push('WANOTIFIER_WEBHOOK_SECRET must be a real random signing secret (>= 16 chars).');
  }

  const seenUrls = new Map<string, WhatsAppWorkflowId>();
  for (const workflow of ALL_WHATSAPP_WORKFLOWS) {
    const cfg = getWorkflowTemplateConfig(workflow);
    const rawUrl = (env[cfg.wanotifierWebhookUrlEnvVar] || '').trim();
    if (!rawUrl) {
      errors.push(`${cfg.wanotifierWebhookUrlEnvVar} is not configured for workflow "${workflow}".`);
      continue;
    }

    if (looksLikePlaceholder(rawUrl)) {
      errors.push(`${cfg.wanotifierWebhookUrlEnvVar} still contains placeholder text.`);
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      errors.push(`${cfg.wanotifierWebhookUrlEnvVar} is not a valid URL.`);
      continue;
    }

    if (parsed.protocol !== 'https:') {
      errors.push(
        `${cfg.wanotifierWebhookUrlEnvVar} (${summarizeHost(parsed)}) must use https:// in WANotifier production.`
      );
    }

    const previousWorkflow = seenUrls.get(parsed.toString());
    if (previousWorkflow) {
      errors.push(
        `${cfg.wanotifierWebhookUrlEnvVar} duplicates ${getWorkflowTemplateConfig(previousWorkflow).wanotifierWebhookUrlEnvVar}; each WANotifier transactional notification has its own unique URL.`
      );
    } else {
      seenUrls.set(parsed.toString(), workflow);
    }

    if (rawPayloadMode === 'default') {
      const rawVarKeys = (env[cfg.wanotifierVarKeysEnvVar] || '').trim();
      const keys = rawVarKeys
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      const expected = EXPECTED_PARAM_COUNTS[workflow];
      if (keys.length !== expected) {
        errors.push(
          `${cfg.wanotifierVarKeysEnvVar} must define ${expected} comma-separated variable key(s) for workflow "${workflow}" when WANOTIFIER_PAYLOAD_MODE="default" (found ${keys.length}).`
        );
      }
    }
  }

  warnings.push(
    'video_dropoff_nudge reminder: confirm whether WANotifier template copy uses 1 variable ({{1}}) or 2 variables ({{1}}, {{2}}) and align before enabling nudge cron (see docs/wanotifier-template-migration.md).'
  );

  return {
    valid: errors.length === 0,
    provider,
    payloadMode: rawPayloadMode,
    checkedWorkflows: ALL_WHATSAPP_WORKFLOWS.length,
    errors,
    warnings,
  };
}
