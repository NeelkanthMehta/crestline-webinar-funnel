import {
  getRequiredFieldCount,
  getWorkflowTemplateConfig,
  LEGACY_WHATSAPP_WORKFLOWS,
  PHASE1_REQUIRED_WORKFLOWS,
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

function looksLikePlaceholder(raw: string): boolean {
  return /(?:your[_-]|paste|placeholder|example\.com|<|>)/i.test(raw);
}

function summarizeHost(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

function validateWorkflowConfigEntry(
  workflow: WhatsAppWorkflowId,
  required: boolean,
  rawPayloadMode: string,
  env: Record<string, string | undefined>,
  seenUrls: Map<string, WhatsAppWorkflowId>,
  errors: string[]
): boolean {
  const cfg = getWorkflowTemplateConfig(workflow);
  const rawUrl = (env[cfg.wanotifierWebhookUrlEnvVar] || '').trim();
  const rawParamCount = (env[cfg.wanotifierParamCountEnvVar] || '').trim();
  const rawVarKeys = (env[cfg.wanotifierVarKeysEnvVar] || '').trim();

  const isConfigured = Boolean(rawUrl || rawParamCount || rawVarKeys);
  if (!required && !isConfigured) {
    return false;
  }

  if (required || rawUrl) {
    if (!rawUrl) {
      errors.push(`${cfg.wanotifierWebhookUrlEnvVar} is not configured for workflow "${workflow}".`);
    } else if (looksLikePlaceholder(rawUrl)) {
      errors.push(`${cfg.wanotifierWebhookUrlEnvVar} still contains placeholder text.`);
    } else {
      let parsed: URL | null = null;
      try {
        parsed = new URL(rawUrl);
      } catch {
        errors.push(`${cfg.wanotifierWebhookUrlEnvVar} is not a valid URL.`);
      }

      if (parsed) {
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
      }
    }
  }

  const expected = getRequiredFieldCount(workflow);
  if (rawParamCount) {
    if (!/^\d+$/.test(rawParamCount)) {
      errors.push(
        `${cfg.wanotifierParamCountEnvVar} must be a non-negative integer for workflow "${workflow}".`
      );
    } else {
      const configuredCount = Number.parseInt(rawParamCount, 10);
      if (configuredCount !== expected) {
        errors.push(
          `TEMPLATE_PARAM_COUNT_MISMATCH: ${cfg.wanotifierParamCountEnvVar}=${configuredCount} does not match the ${expected} variable(s) supplied by code for workflow "${workflow}".`
        );
      }
    }
  }

  const keys = rawVarKeys
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length > 0 && new Set(keys).size !== keys.length) {
    errors.push(
      `${cfg.wanotifierVarKeysEnvVar} contains duplicate variable key names for workflow "${workflow}".`
    );
  }
  if (rawPayloadMode === 'default' && (required || rawUrl || rawVarKeys)) {
    if (keys.length !== expected) {
      errors.push(
        `${cfg.wanotifierVarKeysEnvVar} must define ${expected} comma-separated variable key(s) for workflow "${workflow}" when WANOTIFIER_PAYLOAD_MODE="default" (found ${keys.length}).`
      );
    }
  } else if (keys.length > 0 && keys.length !== expected) {
    errors.push(
      `TEMPLATE_PARAM_COUNT_MISMATCH: ${cfg.wanotifierVarKeysEnvVar} defines ${keys.length} key(s), which does not match the ${expected} variable(s) supplied by code for workflow "${workflow}".`
    );
  }

  return true;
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
  let checkedWorkflows = 0;

  for (const workflow of PHASE1_REQUIRED_WORKFLOWS) {
    if (validateWorkflowConfigEntry(workflow, true, rawPayloadMode, env, seenUrls, errors)) {
      checkedWorkflows += 1;
    }
  }

  for (const workflow of LEGACY_WHATSAPP_WORKFLOWS) {
    if (validateWorkflowConfigEntry(workflow, false, rawPayloadMode, env, seenUrls, errors)) {
      checkedWorkflows += 1;
    }
  }

  return {
    valid: errors.length === 0,
    provider,
    payloadMode: rawPayloadMode,
    checkedWorkflows,
    errors,
    warnings,
  };
}
