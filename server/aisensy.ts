import { normalizePhoneKey } from './db.ts';
import type { WhatsAppAdapterInput, WhatsAppSendResult } from './whatsapp.ts';
import { postProviderJson } from './whatsappHttp.ts';
import { sanitizeTemplateValue } from './whatsappTemplates.ts';

export interface AiSensyTemplateRequest {
  campaignName: string;
  destinationPhone: string;
  userName?: string;
  templateParams: string[];
}

const AISENSY_API_URL = 'https://backend.aisensy.com/campaign/t1/api/v2';
const REQUEST_TIMEOUT_MS = 8_000;

export async function sendViaAiSensy(
  input: WhatsAppAdapterInput
): Promise<Omit<WhatsAppSendResult, 'attempts'>> {
  const apiKey = (input.env.AISENSY_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'rejected_permanent',
      retryable: false,
      provider: 'aisensy',
      workflow: input.workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: 'configuration_error',
      errorCode: 'MISSING_API_KEY',
      errorMessage: 'AISENSY_API_KEY is not configured.',
    };
  }

  const campaign = (input.campaignNameOverride ?? input.template.aisensyCampaignName).trim();
  if (!campaign) {
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'rejected_permanent',
      retryable: false,
      provider: 'aisensy',
      workflow: input.workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: 'configuration_error',
      errorCode: 'MISSING_CAMPAIGN_NAME',
      errorMessage: `${input.template.aisensyCampaignEnvVar} is not configured for workflow "${input.workflow}".`,
    };
  }

  return postProviderJson({
    provider: 'aisensy',
    workflow: input.workflow,
    recipientPhone: input.recipient.digits,
    url: AISENSY_API_URL,
    body: {
      apiKey,
      campaignName: campaign,
      destination: input.recipient.digits,
      userName: input.recipientName,
      templateParams: input.template.positionalParams,
    },
    timeoutMs: input.timeoutMs,
    fetchImpl: input.fetchImpl,
  });
}

/**
 * Legacy AiSensy boolean helper preserved for backwards compatibility with existing callers/tests.
 */
export async function sendAiSensyTemplate({
  campaignName,
  destinationPhone,
  userName,
  templateParams,
}: AiSensyTemplateRequest): Promise<boolean> {
  const apiKey = (process.env.AISENSY_API_KEY || '').trim();
  if (!apiKey || !campaignName || !destinationPhone) return false;

  const campaign = campaignName.trim();
  const phoneKey = normalizePhoneKey(destinationPhone);
  if (!campaign || !phoneKey) return false;

  const normalizedPhone = `91${phoneKey}`;
  const sanitizedParams = templateParams.map((param) => sanitizeTemplateValue(param));

  const result = await postProviderJson({
    provider: 'aisensy',
    workflow: 'funnel_link_reply',
    recipientPhone: normalizedPhone,
    url: AISENSY_API_URL,
    body: {
      apiKey,
      campaignName: campaign,
      destination: normalizedPhone,
      userName: userName?.trim() || 'Prospect',
      templateParams: sanitizedParams,
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetchImpl: globalThis.fetch,
  });

  if (!result.accepted) {
    console.warn(
      `[AiSensy] Campaign "${campaign}" failed (${result.errorCode || 'ERROR'}): ${result.errorMessage || 'Unknown error'}`
    );
    return false;
  }

  return true;
}
