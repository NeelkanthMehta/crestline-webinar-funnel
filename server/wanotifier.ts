import type { WhatsAppAdapterInput, WhatsAppSendResult } from './whatsapp.ts';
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

function buildPermanentConfigError(
  input: WhatsAppAdapterInput,
  errorCode: string,
  errorMessage: string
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
    errorCategory: 'configuration_error',
    errorCode,
    errorMessage,
  };
}

function buildWaNotifierRequestBody(
  input: WhatsAppAdapterInput,
  mode: WaNotifierPayloadMode
):
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; errorCode: string; errorMessage: string } {
  if (mode === 'custom') {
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

  const varKeys = input.template.wanotifierDefaultVarKeys;
  const paramCount = input.template.positionalParams.length;
  if (paramCount > 0 && (!varKeys || varKeys.length !== paramCount)) {
    return {
      ok: false,
      errorCode: 'MISSING_WANOTIFIER_VAR_KEYS',
      errorMessage: `WANOTIFIER_PAYLOAD_MODE="default" requires ${input.template.wanotifierVarKeysEnvVar} with ${paramCount} comma-separated variable key(s) matching the WANotifier dashboard schema.`,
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
    if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
      return buildPermanentConfigError(
        input,
        'INVALID_WORKFLOW_WEBHOOK_URL',
        `${input.template.wanotifierWebhookUrlEnvVar} must use http:// or https://.`
      );
    }
  } catch {
    return buildPermanentConfigError(
      input,
      'INVALID_WORKFLOW_WEBHOOK_URL',
      `${input.template.wanotifierWebhookUrlEnvVar} is not a valid URL.`
    );
  }

  const apiKey = (input.env.WANOTIFIER_API_KEY || '').trim();
  if (
    input.env.WANOTIFIER_APPEND_API_KEY === 'true' &&
    apiKey &&
    !targetUrl.searchParams.has('key')
  ) {
    targetUrl.searchParams.set('key', apiKey);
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
    return buildPermanentConfigError(input, payloadResult.errorCode, payloadResult.errorMessage);
  }

  return postProviderJson({
    provider: 'wanotifier',
    workflow: input.workflow,
    recipientPhone: input.recipient.digits,
    url: targetUrl.toString(),
    body: payloadResult.body,
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
  });
}
