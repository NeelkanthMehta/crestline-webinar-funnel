import { isLeadWhatsAppWorkflowId } from './leadWhatsAppWorkflows.ts';
import type { WhatsAppAdapterInput, WhatsAppSendResult } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';
import { postProviderJson } from './whatsappHttp.ts';

type WaNotifierPayloadMode = 'custom' | 'default';

function splitRecipientName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: 'Prospect', lastName: '' };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function buildPermanentConfigError(
  input: WhatsAppAdapterInput,
  errorCode: string,
  errorMessage: string,
  errorCategory: WhatsAppSendResult['errorCategory'] = 'configuration_error'
): Omit<WhatsAppSendResult, 'attempts'> {
  return {
    ok: false,
    accepted: false,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'rejected_permanent',
    retryable: false,
    provider: 'wanotifier',
    workflow: input.workflow,
    recipientPhone: input.recipient.digits,
    httpStatus: null,
    providerMessageId: null,
    providerResponse: null,
    errorCategory,
    errorCode,
    errorMessage,
  };
}

function buildWaNotifierRequestBody(
  input: WhatsAppAdapterInput,
  mode: WaNotifierPayloadMode
):
  | { ok: true; body: Record<string, unknown> }
  | {
      ok: false;
      errorCode: string;
      errorMessage: string;
      errorCategory: WhatsAppSendResult['errorCategory'];
    } {
  const paramCount = input.template.positionalParams.length;
  const varKeys = input.template.wanotifierDefaultVarKeys;

  if (input.template.wanotifierParamCountInvalid) {
    return {
      ok: false,
      errorCode: 'INVALID_WANOTIFIER_PARAM_COUNT',
      errorMessage: `${input.template.wanotifierParamCountEnvVar} must be a non-negative integer for workflow "${input.workflow}".`,
      errorCategory: 'configuration_error',
    };
  }

  if (
    input.template.wanotifierConfiguredParamCount !== null &&
    input.template.wanotifierConfiguredParamCount !== paramCount
  ) {
    return {
      ok: false,
      errorCode: 'TEMPLATE_PARAM_COUNT_MISMATCH',
      errorMessage: `${input.template.wanotifierParamCountEnvVar}=${input.template.wanotifierConfiguredParamCount} does not match the ${paramCount} template value(s) supplied for workflow "${input.workflow}".`,
      errorCategory: 'template_error',
    };
  }

  if (mode === 'custom') {
    if (varKeys && varKeys.length !== paramCount) {
      return {
        ok: false,
        errorCode: 'TEMPLATE_PARAM_COUNT_MISMATCH',
        errorMessage: `${input.template.wanotifierVarKeysEnvVar} defines ${varKeys.length} key(s), which does not match the ${paramCount} template value(s) supplied for workflow "${input.workflow}".`,
        errorCategory: 'template_error',
      };
    }

    return {
      ok: true,
      body: {
        workflow: input.workflow,
        recipient: {
          phone: input.recipient.digits,
          whatsapp_number: input.recipient.e164,
          name: input.recipientName,
        },
        variables: input.template.namedVariables,
        templateParams: input.template.positionalParams,
      },
    };
  }

  if (paramCount > 0 && (!varKeys || varKeys.length === 0)) {
    return {
      ok: false,
      errorCode: 'MISSING_WANOTIFIER_VAR_KEYS',
      errorMessage: `WANOTIFIER_PAYLOAD_MODE="default" requires ${input.template.wanotifierVarKeysEnvVar} with ${paramCount} comma-separated variable key(s) matching the WANotifier dashboard schema.`,
      errorCategory: 'configuration_error',
    };
  }

  if (varKeys && varKeys.length !== paramCount) {
    return {
      ok: false,
      errorCode: 'TEMPLATE_PARAM_COUNT_MISMATCH',
      errorMessage: `${input.template.wanotifierVarKeysEnvVar} defines ${varKeys.length} variable key(s), which does not match the ${paramCount} template value(s) supplied for workflow "${input.workflow}".`,
      errorCategory: 'template_error',
    };
  }

  const { firstName, lastName } = splitRecipientName(input.recipientName);
  const recipientPhoneKey = (input.env.WANOTIFIER_RECIPIENT_PHONE_KEY || 'whatsapp_number').trim();
  const recipients: Record<string, unknown> = {
    [recipientPhoneKey || 'whatsapp_number']: input.recipient.e164,
    first_name: firstName,
  };
  if (lastName) {
    recipients.last_name = lastName;
  }

  const body: Record<string, unknown> = { recipients };
  if (paramCount > 0 && varKeys) {
    const data: Record<string, string> = {};
    for (let i = 0; i < paramCount; i += 1) {
      data[varKeys[i]] = input.template.positionalParams[i];
    }
    body.data = data;
  }

  return { ok: true, body };
}

export async function sendViaWaNotifier(
  input: WhatsAppAdapterInput
): Promise<Omit<WhatsAppSendResult, 'attempts'>> {
  if (!isLeadWhatsAppWorkflowId(input.workflow)) {
    return buildPermanentConfigError(
      input,
      'CHANNEL_MISMATCH',
      `Workflow "${String(input.workflow)}" is not a Lead WhatsApp workflow and cannot be sent via WANotifier.`,
      'invalid_request_error'
    );
  }

  // Option A hard guard: funnel_link_reply is a free-form session reply via Messaging API.
  // Never permit transactional Marketing template fallback under any circumstances.
  if (input.workflow === 'funnel_link_reply' || input.template.messageKind === 'session_reply') {
    return buildPermanentConfigError(
      input,
      'SESSION_REPLY_TEMPLATE_DISABLED',
      `Workflow "${input.workflow}" uses the WANotifier Messaging API session reply client and cannot invoke a transactional template webhook.`,
      'configuration_error'
    );
  }

  // Global outbound WhatsApp kill switch (authoritative transport boundary guard).
  if (!isWhatsAppLeadNotificationsEnabled(input.env)) {
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'provider_unavailable',
      retryable: false,
      provider: 'wanotifier',
      workflow: input.workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: 'configuration_error',
      errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
      errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
    };
  }

  const rawWebhookUrl = input.template.wanotifierWebhookUrl;
  if (!rawWebhookUrl) {
    return buildPermanentConfigError(
      input,
      'MISSING_WORKFLOW_WEBHOOK_URL',
      `${input.template.wanotifierWebhookUrlEnvVar} is not configured for workflow "${input.workflow}".`
    );
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(rawWebhookUrl);
    if (targetUrl.protocol !== 'https:') {
      const allowLocalHttp =
        targetUrl.protocol === 'http:' &&
        input.env.NODE_ENV !== 'production' &&
        isLocalHostname(targetUrl.hostname);
      if (!allowLocalHttp) {
        return buildPermanentConfigError(
          input,
          'INSECURE_WORKFLOW_WEBHOOK_URL',
          `${input.template.wanotifierWebhookUrlEnvVar} must use https://.`
        );
      }
    }
  } catch {
    return buildPermanentConfigError(
      input,
      'INVALID_WORKFLOW_WEBHOOK_URL',
      `${input.template.wanotifierWebhookUrlEnvVar} is not a valid URL.`
    );
  }

  const rawMode = (input.env.WANOTIFIER_PAYLOAD_MODE || 'custom').trim().toLowerCase();
  if (rawMode !== 'custom' && rawMode !== 'default') {
    return buildPermanentConfigError(
      input,
      'INVALID_WANOTIFIER_PAYLOAD_MODE',
      `Unsupported WANOTIFIER_PAYLOAD_MODE "${rawMode}". Expected "custom" or "default".`
    );
  }

  const payloadResult = buildWaNotifierRequestBody(input, rawMode);
  if (!payloadResult.ok) {
    return buildPermanentConfigError(
      input,
      payloadResult.errorCode,
      payloadResult.errorMessage,
      payloadResult.errorCategory
    );
  }

  return postProviderJson({
    provider: 'wanotifier',
    workflow: input.workflow,
    recipientPhone: input.recipient.digits,
    url: targetUrl.toString(),
    body: payloadResult.body,
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
    env: input.env,
  });
}
