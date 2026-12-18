import { sendViaAiSensy } from './aisensy.ts';
import {
  checkWhatsAppConsentAndSuppression,
  isWhatsAppPhoneOptedOut,
  logWhatsAppMessageAttempt,
  normalizePhoneKey,
  type WhatsAppMessageLogEntry,
} from './db.ts';
import { sendViaWaNotifier } from './wanotifier.ts';
import {
  getWorkflowTemplateConfig,
  isValidWhatsAppWorkflowId,
  type ResolvedWorkflowTemplate,
  resolveWorkflowTemplate,
  validateWorkflowVariables,
  type WhatsAppRecipientRole,
  type WhatsAppWorkflowId,
  type WhatsAppWorkflowVariablesMap,
} from './whatsappTemplates.ts';

export type WhatsAppProviderName = 'aisensy' | 'wanotifier';

export type WhatsAppDeliveryState =
  | 'accepted'
  | 'delivered'
  | 'rejected_permanent'
  | 'failed_transient'
  | 'uncertain_timeout'
  | 'suppressed_opt_out'
  | 'suppressed_no_consent';

export type WhatsAppErrorCategory =
  | 'authentication_error'
  | 'invalid_request_error'
  | 'template_error'
  | 'rate_limit_error'
  | 'network_timeout'
  | 'server_error'
  | 'configuration_error'
  | 'opt_out_suppressed'
  | 'missing_consent_suppressed'
  | 'network_error';

// Consent requirement is defined per workflow in WORKFLOW_TEMPLATE_REGISTRY:
// - Marketing nudges, Lead confirmations/reminders, and Downline Leader (DL) alerts/confirmations/reminders ALL require explicit consent for their own role + opt-out/suppression checks.
// - Lead and DL consent are evaluated independently by `recipientRole` (Lead consent never substitutes for DL consent).
// - Inbound `funnel_link_reply` replies enforce opt-out/suppression checks cleanly without requiring web form opt-in.

export interface NormalizedWhatsAppRecipient {
  phoneKey: string;
  digits: string;
  e164: string;
}

export type RecipientNormalizationResult =
  | { ok: true; recipient: NormalizedWhatsAppRecipient }
  | { ok: false; errorCode: 'INVALID_RECIPIENT_PHONE'; errorMessage: string };

export interface WhatsAppSendRequest<W extends WhatsAppWorkflowId = WhatsAppWorkflowId> {
  workflow: W;
  destinationPhone: string;
  recipientName?: string;
  variables: WhatsAppWorkflowVariablesMap[W];
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  downlineId?: number | null;
  sentIstDate?: string | null;
  jobId?: number | null;
  jobKey?: string | null;
  skipOptOutCheck?: boolean;
  campaignNameOverride?: string;
}

export interface WhatsAppSendResult {
  ok: boolean;
  accepted: boolean;
  deliveryConfirmed: boolean;
  reconciliationRequired: boolean;
  state: WhatsAppDeliveryState;
  retryable: boolean;
  provider: string;
  workflow: WhatsAppWorkflowId;
  recipientPhone: string | null;
  httpStatus: number | null;
  providerMessageId: string | null;
  providerResponse: unknown;
  errorCategory: WhatsAppErrorCategory | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
}

export interface WhatsAppAdapterInput {
  workflow: WhatsAppWorkflowId;
  recipient: NormalizedWhatsAppRecipient;
  recipientName: string;
  template: ResolvedWorkflowTemplate;
  campaignNameOverride?: string;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  env: Record<string, string | undefined>;
}

export interface WhatsAppProviderAdapter {
  readonly name: WhatsAppProviderName;
  send: (input: WhatsAppAdapterInput) => Promise<Omit<WhatsAppSendResult, 'attempts'>>;
}

export type ProviderResolutionResult =
  | { ok: true; provider: WhatsAppProviderName }
  | { ok: false; rawProvider: string; errorCode: 'UNSUPPORTED_PROVIDER'; errorMessage: string };

export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 250;

export function normalizeWhatsAppRecipient(rawPhone: unknown): RecipientNormalizationResult {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) {
    return {
      ok: false,
      errorCode: 'INVALID_RECIPIENT_PHONE',
      errorMessage: 'Recipient phone number must be a valid 10-digit Indian WhatsApp number.',
    };
  }
  const digits = `91${phoneKey}`;
  return {
    ok: true,
    recipient: {
      phoneKey,
      digits,
      e164: `+${digits}`,
    },
  };
}

export function resolveWhatsAppProvider(rawProvider?: string): ProviderResolutionResult {
  const normalized = (rawProvider ?? '').trim().toLowerCase();
  if (!normalized) {
    return { ok: true, provider: 'aisensy' };
  }
  if (normalized === 'aisensy' || normalized === 'wanotifier') {
    return { ok: true, provider: normalized };
  }
  return {
    ok: false,
    rawProvider: normalized,
    errorCode: 'UNSUPPORTED_PROVIDER',
    errorMessage: `Unsupported WHATSAPP_PROVIDER "${normalized}". Expected "aisensy" or "wanotifier".`,
  };
}

export interface WhatsAppServiceDeps {
  getEnv?: () => Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  checkOptOut?: (phoneKey: string) => Promise<boolean>;
  checkConsent?: (
    phoneKey: string,
    requireExplicitConsent: boolean,
    recipientRole?: WhatsAppRecipientRole
  ) => Promise<{
    allowed: boolean;
    reasonCode: 'RECIPIENT_OPTED_OUT' | 'RECIPIENT_SUPPRESSED' | 'MISSING_WHATSAPP_CONSENT' | null;
    reasonMessage: string | null;
  }>;
  logAttempt?: (entry: WhatsAppMessageLogEntry) => Promise<number | null>;
  adapters?: Partial<Record<WhatsAppProviderName, WhatsAppProviderAdapter>>;
}

const DEFAULT_ADAPTERS: Record<WhatsAppProviderName, WhatsAppProviderAdapter> = {
  aisensy: {
    name: 'aisensy',
    send: sendViaAiSensy,
  },
  wanotifier: {
    name: 'wanotifier',
    send: sendViaWaNotifier,
  },
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskPhone(phone: string | null): string {
  if (!phone) return 'unknown';
  return `***${phone.slice(-4)}`;
}

export function createWhatsAppService(deps: WhatsAppServiceDeps = {}) {
  const getEnv = deps.getEnv ?? (() => process.env);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, deps.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.trunc(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const retryDelayMs = Math.max(0, deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const sleep = deps.sleep ?? defaultSleep;
  const checkOptOut =
    deps.checkOptOut ??
    (async (phoneKey: string) => {
      if (!(process.env.DATABASE_URL || '').trim()) return false;
      try {
        return await isWhatsAppPhoneOptedOut(phoneKey);
      } catch {
        return false;
      }
    });
  const hasExplicitConsentChecker = Boolean(deps.checkConsent);
  const checkConsent =
    deps.checkConsent ??
    (async (
      phoneKey: string,
      requireExplicitConsent: boolean,
      recipientRole: WhatsAppRecipientRole = 'lead'
    ) => {
      if (!(process.env.DATABASE_URL || '').trim()) {
        return { allowed: true, reasonCode: null, reasonMessage: null };
      }
      try {
        return await checkWhatsAppConsentAndSuppression(
          phoneKey,
          requireExplicitConsent,
          undefined,
          recipientRole
        );
      } catch (err) {
        return {
          allowed: false,
          reasonCode: 'MISSING_WHATSAPP_CONSENT' as const,
          reasonMessage: `Consent verification failed (${(err as Error).message}); blocking automated send conservatively.`,
        };
      }
    });
  const logAttempt =
    deps.logAttempt ??
    (async (entry: WhatsAppMessageLogEntry) => {
      if (!(process.env.DATABASE_URL || '').trim()) return null;
      try {
        return await logWhatsAppMessageAttempt(entry);
      } catch {
        return null;
      }
    });
  const adapters: Record<WhatsAppProviderName, WhatsAppProviderAdapter> = {
    aisensy: deps.adapters?.aisensy ?? DEFAULT_ADAPTERS.aisensy,
    wanotifier: deps.adapters?.wanotifier ?? DEFAULT_ADAPTERS.wanotifier,
  };

  async function sendNotification<W extends WhatsAppWorkflowId>(
    request: WhatsAppSendRequest<W>
  ): Promise<WhatsAppSendResult> {
    const env = getEnv();
    const providerResolution = resolveWhatsAppProvider(env.WHATSAPP_PROVIDER);
    if (!providerResolution.ok) {
      console.error(`[WhatsApp] ${providerResolution.errorMessage}`);
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: providerResolution.rawProvider,
        workflow: request.workflow,
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'configuration_error',
        errorCode: providerResolution.errorCode,
        errorMessage: providerResolution.errorMessage,
        attempts: 0,
      };
    }

    const providerName = providerResolution.provider;
    if (!isValidWhatsAppWorkflowId(request.workflow)) {
      const errorMessage = `Unknown WhatsApp workflow "${String(request.workflow)}".`;
      console.error(`[WhatsApp:${providerName}] ${errorMessage}`);
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: providerName,
        workflow: request.workflow,
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'invalid_request_error',
        errorCode: 'UNKNOWN_WORKFLOW',
        errorMessage,
        attempts: 0,
      };
    }

    const recipientResult = normalizeWhatsAppRecipient(request.destinationPhone);
    if (!recipientResult.ok) {
      console.warn(
        `[WhatsApp:${providerName}] Rejected workflow="${request.workflow}": ${recipientResult.errorMessage}`
      );
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: providerName,
        workflow: request.workflow,
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'invalid_request_error',
        errorCode: recipientResult.errorCode,
        errorMessage: recipientResult.errorMessage,
        attempts: 0,
      };
    }

    const varValidation = validateWorkflowVariables(request.workflow, request.variables);
    if (!varValidation.ok) {
      const errorMessage = `Missing required template variable(s) for "${request.workflow}": ${varValidation.missingFields.join(', ')}.`;
      console.warn(
        `[WhatsApp:${providerName}] Rejected workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)}: ${errorMessage}`
      );
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: providerName,
        workflow: request.workflow,
        recipientPhone: recipientResult.recipient.digits,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'invalid_request_error',
        errorCode: 'MISSING_TEMPLATE_VARIABLES',
        errorMessage,
        attempts: 0,
      };
    }

    const workflowCfg = getWorkflowTemplateConfig(request.workflow);
    const requiresExplicitConsent = workflowCfg.requiresExplicitConsent;
    if (!request.skipOptOutCheck) {
      if (await checkOptOut(recipientResult.recipient.phoneKey)) {
        const suppressedResult: WhatsAppSendResult = {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'suppressed_opt_out',
          retryable: false,
          provider: providerName,
          workflow: request.workflow,
          recipientPhone: recipientResult.recipient.digits,
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'opt_out_suppressed',
          errorCode: 'RECIPIENT_OPTED_OUT',
          errorMessage: 'Recipient has opted out of WhatsApp notifications.',
          attempts: 0,
        };
        console.info(
          `[WhatsApp:${providerName}] Suppressed workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} (opted out)`
        );
        await logAttempt({
          jobId: request.jobId ?? null,
          jobKey: request.jobKey ?? null,
          workflow: request.workflow,
          provider: providerName,
          phoneKey: recipientResult.recipient.phoneKey,
          leadId: request.leadId ?? null,
          webinarRegistrationId: request.webinarRegistrationId ?? null,
          downlineId: request.downlineId ?? null,
          sentIstDate: request.sentIstDate ?? null,
          status: suppressedResult.state,
          accepted: false,
          deliveryConfirmed: false,
          retryable: false,
          errorCode: suppressedResult.errorCode,
          errorMessage: suppressedResult.errorMessage,
          attempts: 0,
        });
        return suppressedResult;
      }

      if (hasExplicitConsentChecker || (process.env.DATABASE_URL || '').trim()) {
        const consentCheck = await checkConsent(
          recipientResult.recipient.phoneKey,
          requiresExplicitConsent,
          workflowCfg.recipientRole
        );
        if (!consentCheck.allowed) {
          const isMissingConsent = consentCheck.reasonCode === 'MISSING_WHATSAPP_CONSENT';
          const blockedResult: WhatsAppSendResult = {
            ok: false,
            accepted: false,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: isMissingConsent ? 'suppressed_no_consent' : 'suppressed_opt_out',
            retryable: false,
            provider: providerName,
            workflow: request.workflow,
            recipientPhone: recipientResult.recipient.digits,
            httpStatus: null,
            providerMessageId: null,
            providerResponse: null,
            errorCategory: isMissingConsent ? 'missing_consent_suppressed' : 'opt_out_suppressed',
            errorCode: consentCheck.reasonCode || 'MISSING_WHATSAPP_CONSENT',
            errorMessage:
              consentCheck.reasonMessage || 'Recipient is not eligible for WhatsApp notifications.',
            attempts: 0,
          };
          console.info(
            `[WhatsApp:${providerName}] Suppressed workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} (${blockedResult.errorCode})`
          );
          await logAttempt({
            jobId: request.jobId ?? null,
            jobKey: request.jobKey ?? null,
            workflow: request.workflow,
            provider: providerName,
            phoneKey: recipientResult.recipient.phoneKey,
            leadId: request.leadId ?? null,
            webinarRegistrationId: request.webinarRegistrationId ?? null,
            downlineId: request.downlineId ?? null,
            sentIstDate: request.sentIstDate ?? null,
            status: blockedResult.state,
            accepted: false,
            deliveryConfirmed: false,
            retryable: false,
            errorCode: blockedResult.errorCode,
            errorMessage: blockedResult.errorMessage,
            attempts: 0,
          });
          return blockedResult;
        }
      }
    }

    const template = resolveWorkflowTemplate(request.workflow, request.variables, env);
    const recipientName = (request.recipientName || '').trim() || template.defaultRecipientName;
    const adapter = adapters[providerName];

    let lastResult: Omit<WhatsAppSendResult, 'attempts'> | null = null;
    let totalAttempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      totalAttempts = attempt;
      const current = await adapter.send({
        workflow: request.workflow,
        recipient: recipientResult.recipient,
        recipientName,
        template,
        campaignNameOverride: request.campaignNameOverride,
        timeoutMs,
        fetchImpl,
        env,
      });
      lastResult = current;

      if (current.accepted || !current.retryable) {
        break;
      }

      if (attempt < maxAttempts && retryDelayMs > 0) {
        await sleep(retryDelayMs * attempt);
      }
    }

    const finalResult: WhatsAppSendResult = {
      ...lastResult!,
      attempts: totalAttempts,
    };

    if (!finalResult.accepted) {
      const label =
        finalResult.state === 'uncertain_timeout'
          ? 'Uncertain timeout'
          : finalResult.retryable
            ? `Transient failure after ${totalAttempts} attempt(s)`
            : 'Permanent failure';
      console.warn(
        `[WhatsApp:${providerName}] ${label} workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} status=${finalResult.httpStatus ?? 'none'} code=${finalResult.errorCode ?? 'none'}: ${finalResult.errorMessage ?? 'Unknown error'}`
      );
    }

    await logAttempt({
      jobId: request.jobId ?? null,
      jobKey: request.jobKey ?? null,
      workflow: request.workflow,
      provider: providerName,
      phoneKey: recipientResult.recipient.phoneKey,
      leadId: request.leadId ?? null,
      webinarRegistrationId: request.webinarRegistrationId ?? null,
      downlineId: request.downlineId ?? null,
      sentIstDate: request.sentIstDate ?? null,
      status: finalResult.state,
      accepted: finalResult.accepted,
      deliveryConfirmed: finalResult.deliveryConfirmed,
      retryable: finalResult.retryable,
      httpStatus: finalResult.httpStatus,
      providerMessageId: finalResult.providerMessageId,
      errorCode: finalResult.errorCode,
      errorMessage: finalResult.errorMessage,
      attempts: finalResult.attempts,
    });

    return finalResult;
  }

  return {
    sendNotification,
  };
}

const defaultWhatsAppService = createWhatsAppService();

export async function sendWhatsAppNotification<W extends WhatsAppWorkflowId>(
  request: WhatsAppSendRequest<W>
): Promise<WhatsAppSendResult> {
  return defaultWhatsAppService.sendNotification(request);
}
