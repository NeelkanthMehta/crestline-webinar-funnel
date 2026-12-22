import {
  DEPRECATED_FUNNEL_TEMPLATE_ENV_VARS,
  getLeadWorkflowConfig,
  getRequiredFieldCount,
  type LeadWhatsAppWorkflowId,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  TEMPLATE_LEAD_WHATSAPP_WORKFLOWS,
} from './leadWhatsAppWorkflows.ts';
import { WANOTIFIER_API_KEY_ENV_VAR } from './wanotifierMessaging.ts';

export interface WaNotifierConfigValidationResult {
  valid: boolean;
  provider: 'wanotifier';
  payloadMode: string;
  checkedWorkflows: number;
  sessionReplyWorkflows: number;
  templateWorkflows: number;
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
  workflow: LeadWhatsAppWorkflowId,
  rawPayloadMode: string,
  env: Record<string, string | undefined>,
  seenUrls: Map<string, LeadWhatsAppWorkflowId>,
  errors: string[]
): void {
  const cfg = getLeadWorkflowConfig(workflow);
  const rawUrl = (env[cfg.wanotifierWebhookUrlEnvVar] || '').trim();
  const rawParamCount = (env[cfg.wanotifierParamCountEnvVar] || '').trim();
  const rawVarKeys = (env[cfg.wanotifierVarKeysEnvVar] || '').trim();

  if (!rawUrl) {
    errors.push(`${cfg.wanotifierWebhookUrlEnvVar} is not configured for Lead workflow "${workflow}".`);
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
          `${cfg.wanotifierWebhookUrlEnvVar} duplicates ${getLeadWorkflowConfig(previousWorkflow).wanotifierWebhookUrlEnvVar}; each WANotifier transactional notification has its own unique URL.`
        );
      } else {
        seenUrls.set(parsed.toString(), workflow);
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
  if (rawPayloadMode === 'default') {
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
}

/**
 * Validates WANotifier configuration strictly for the 8 required Lead/inbound
 * WhatsApp workflows:
 * - 1 free-form session reply (`funnel_link_reply`) via Messaging API (`WANOTIFIER_API_KEY`)
 * - 7 template-based transactional workflows via dedicated HTTPS webhook URLs
 *
 * Downline Leader (DL) notifications belong exclusively to Telegram.
 */
export function validateWaNotifierConfig(
  env: Record<string, string | undefined> = process.env
): WaNotifierConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawPayloadMode = (env.WANOTIFIER_PAYLOAD_MODE || 'custom').trim().toLowerCase();
  if (rawPayloadMode !== 'custom' && rawPayloadMode !== 'default') {
    errors.push(
      `WANOTIFIER_PAYLOAD_MODE "${rawPayloadMode}" is invalid; expected "custom" or "default".`
    );
  }

  const apiKey = (env[WANOTIFIER_API_KEY_ENV_VAR] || '').trim();
  if (!apiKey) {
    errors.push(
      `${WANOTIFIER_API_KEY_ENV_VAR} is missing (required for free-form Messaging API session reply "funnel_link_reply"; no template fallback is permitted).`
    );
  } else if (looksLikePlaceholder(apiKey)) {
    errors.push(`${WANOTIFIER_API_KEY_ENV_VAR} still contains placeholder text.`);
  }

  const webhookSecret = (env.WANOTIFIER_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    errors.push('WANOTIFIER_WEBHOOK_SECRET is missing (required for HMAC-SHA256 webhook verification).');
  } else if (looksLikePlaceholder(webhookSecret) || webhookSecret.length < 16) {
    errors.push('WANOTIFIER_WEBHOOK_SECRET must be a real random signing secret (>= 16 chars).');
  }

  const deprecatedFunnelVars = DEPRECATED_FUNNEL_TEMPLATE_ENV_VARS.filter((name) =>
    Boolean((env[name] || '').trim())
  );
  if (deprecatedFunnelVars.length > 0) {
    warnings.push(
      `Deprecated Funnel Link Reply template env var(s) detected (${deprecatedFunnelVars.join(', ')}). funnel_link_reply uses the free-form Messaging API (${WANOTIFIER_API_KEY_ENV_VAR}) exclusively; these variables are ignored and cannot be used as a fallback.`
    );
  }

  const deprecatedDlVars = [
    'WANOTIFIER_ALERT_WEBHOOK_URL',
    'WANOTIFIER_BOOKING_DL_WEBHOOK_URL',
    'WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL',
  ].filter((name) => Boolean((env[name] || '').trim()));
  if (deprecatedDlVars.length > 0) {
    warnings.push(
      `Deprecated DL WANotifier env var(s) detected (${deprecatedDlVars.join(', ')}). Downline Leader notifications use Telegram exclusively and these variables are ignored.`
    );
  }

  const seenUrls = new Map<string, LeadWhatsAppWorkflowId>();
  for (const workflow of TEMPLATE_LEAD_WHATSAPP_WORKFLOWS) {
    validateWorkflowConfigEntry(workflow, rawPayloadMode, env, seenUrls, errors);
  }

  return {
    valid: errors.length === 0,
    provider: 'wanotifier',
    payloadMode: rawPayloadMode,
    checkedWorkflows: REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length,
    sessionReplyWorkflows: 1,
    templateWorkflows: TEMPLATE_LEAD_WHATSAPP_WORKFLOWS.length,
    errors,
    warnings,
  };
}
