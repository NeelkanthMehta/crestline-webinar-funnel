import {
  checkWhatsAppConsentAndSuppression,
  isWhatsAppPhoneOptedOut,
  logWhatsAppMessageAttempt,
  normalizePhoneKey,
  type WhatsAppMessageLogEntry,
} from './db.ts';
import {
  type DownlineTelegramWorkflowId,
  isDownlineTelegramWorkflowId,
} from './dlTelegramWorkflows.ts';
import {
  getLeadWorkflowConfig,
  isLeadWhatsAppWorkflowId,
  type LeadWhatsAppWorkflowId,
  type LeadWhatsAppWorkflowVariablesMap,
  type ResolvedLeadWorkflowTemplate,
  resolveLeadWorkflowTemplate,
  validateWorkflowVariables,
} from './leadWhatsAppWorkflows.ts';
import { sendViaWaNotifier } from './wanotifier.ts';
import {
  evaluateServiceWindowEligibility,
  type InboundServiceWindowEvidence,
  sendViaWaNotifierMessagingApi,
  type WaNotifierMessagingSendInput,
} from './wanotifierMessaging.ts';
import type { CronAttemptBudget } from './cronBudget.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';

export type WhatsAppDeliveryState =
  | 'accepted'
  | 'delivered'
  | 'rejected_permanent'
  | 'failed_transient'
  | 'uncertain_timeout'
  | 'suppressed_opt_out'
  | 'suppressed_no_consent'
  | 'provider_unavailable';

export type WhatsAppErrorCategory =
  | 'authentication_error'
  | 'invalid_request_error'
  | 'invalid_recipient'
  | 'template_error'
  | 'marketing_delivery_restricted'
  | 'rate_limit_error'
  | 'network_timeout'
  | 'server_error'
  | 'configuration_error'
  | 'opt_out_suppressed'
  | 'missing_consent_suppressed'
  | 'network_error';

export interface NormalizedWhatsAppRecipient {
  phoneKey: string;
  digits: string;
  e164: string;
}

export type RecipientNormalizationResult =
  | { ok: true; recipient: NormalizedWhatsAppRecipient }
  | { ok: false; errorCode: 'INVALID_RECIPIENT_PHONE'; errorMessage: string };

export interface WhatsAppSendRequest<W extends LeadWhatsAppWorkflowId = LeadWhatsAppWorkflowId> {
  workflow: W;
  destinationPhone: string;
  recipientName?: string;
  variables: LeadWhatsAppWorkflowVariablesMap[W];
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  sentIstDate?: string | null;
  jobId?: number | null;
  jobKey?: string | null;
  skipOptOutCheck?: boolean;
  serviceWindow?: InboundServiceWindowEvidence | null;
  /**
   * Optional ownership hook invoked immediately before any retry attempt (attempt > 1)
   * for session replies. Must return true to permit the retry; any false or error aborts.
   */
  acquireRetryDispatchFence?: () => Promise<boolean>;
  /**
   * Optional monotonic execution budget capping per-attempt HTTP timeouts and
   * preventing retry delays or follow-up attempts from overrunning a cron deadline.
   */
  attemptBudget?: CronAttemptBudget;
}

export interface WhatsAppSendResult {
  ok: boolean;
  accepted: boolean;
  deliveryConfirmed: boolean;
  reconciliationRequired: boolean;
  state: WhatsAppDeliveryState;
  retryable: boolean;
  provider: string;
  workflow: LeadWhatsAppWorkflowId | DownlineTelegramWorkflowId;
  recipientPhone: string | null;
  httpStatus: number | null;
  providerMessageId: string | null;
  providerResponse: unknown;
  errorCategory: WhatsAppErrorCategory | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  retryAfterSeconds?: number | null;
}

export interface WhatsAppAdapterInput {
  workflow: LeadWhatsAppWorkflowId;
  recipient: NormalizedWhatsAppRecipient;
  recipientName: string;
  template: ResolvedLeadWorkflowTemplate;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  env: Record<string, string | undefined>;
  serviceWindow?: InboundServiceWindowEvidence | null;
}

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

export interface WhatsAppServiceDeps {
  getEnv?: () => Record<string, string | undefined>;
  getNowMs?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  checkOptOut?: (phoneKey: string) => Promise<boolean>;
  checkConsent?: (
    phoneKey: string,
    requireExplicitConsent: boolean
  ) => Promise<{
    allowed: boolean;
    reasonCode: 'RECIPIENT_OPTED_OUT' | 'RECIPIENT_SUPPRESSED' | 'MISSING_WHATSAPP_CONSENT' | null;
    reasonMessage: string | null;
  }>;
  logAttempt?: (entry: WhatsAppMessageLogEntry) => Promise<number | null>;
  sendAdapter?: (input: WhatsAppAdapterInput) => Promise<Omit<WhatsAppSendResult, 'attempts'>>;
  sendSessionAdapter?: (
    input: WaNotifierMessagingSendInput
  ) => Promise<Omit<WhatsAppSendResult, 'attempts'>>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskPhone(phone: string | null): string {
  if (!phone) return 'unknown';
  return `***${phone.slice(-4)}`;
}

/**
 * Lead WhatsApp notification service — backed exclusively by WANotifier.
 * Rejects Downline Leader (DL) workflows structurally; DLs use Telegram exclusively.
 */
export function createWhatsAppService(deps: WhatsAppServiceDeps = {}) {
  const getEnv = deps.getEnv ?? (() => process.env);
  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, deps.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.trunc(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const retryDelayMs = Math.max(0, deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const sleep = deps.sleep ?? defaultSleep;
  const sendAdapter = deps.sendAdapter ?? sendViaWaNotifier;
  const sendSessionAdapter = deps.sendSessionAdapter ?? sendViaWaNotifierMessagingApi;

  // Fail closed on DB errors so opted-out Leads are never messaged during transient DB issues.
  const checkOptOut =
    deps.checkOptOut ??
    (async (phoneKey: string) => {
      if (!(process.env.DATABASE_URL || '').trim()) return false;
      try {
        return await isWhatsAppPhoneOptedOut(phoneKey);
      } catch (err) {
        console.error(
          `[WhatsApp:wanotifier] Opt-out check failed (${(err as Error).message}); blocking send conservatively.`
        );
        return true;
      }
    });

  const hasExplicitConsentChecker = Boolean(deps.checkConsent);
  const checkConsent =
    deps.checkConsent ??
    (async (phoneKey: string, requireExplicitConsent: boolean) => {
      if (!(process.env.DATABASE_URL || '').trim()) {
        return { allowed: true, reasonCode: null, reasonMessage: null };
      }
      try {
        return await checkWhatsAppConsentAndSuppression(phoneKey, requireExplicitConsent);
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

  async function sendNotification<W extends LeadWhatsAppWorkflowId>(
    request: WhatsAppSendRequest<W>
  ): Promise<WhatsAppSendResult> {
    const env = getEnv();

    if (isDownlineTelegramWorkflowId(request.workflow)) {
      const errorMessage = `Downline workflow "${request.workflow}" cannot be sent over WhatsApp; Telegram is the exclusive DL channel.`;
      console.error(`[WhatsApp:wanotifier] ${errorMessage}`);
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: 'wanotifier',
        workflow: request.workflow,
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'invalid_request_error',
        errorCode: 'CHANNEL_MISMATCH',
        errorMessage,
        attempts: 0,
      };
    }

    if (!isLeadWhatsAppWorkflowId(request.workflow)) {
      const errorMessage = `Unknown Lead WhatsApp workflow "${String(request.workflow)}".`;
      console.error(`[WhatsApp:wanotifier] ${errorMessage}`);
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: 'wanotifier',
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
        `[WhatsApp:wanotifier] Rejected workflow="${request.workflow}": ${recipientResult.errorMessage}`
      );
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: 'wanotifier',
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

    const varValidation = validateWorkflowVariables(
      request.workflow,
      request.variables as LeadWhatsAppWorkflowVariablesMap[W]
    );
    if (!varValidation.ok) {
      const errorMessage = `Missing required template variable(s) for "${request.workflow}": ${varValidation.missingFields.join(', ')}.`;
      console.warn(
        `[WhatsApp:wanotifier] Rejected workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)}: ${errorMessage}`
      );
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: 'wanotifier',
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

    const workflowCfg = getLeadWorkflowConfig(request.workflow);
    const requiresExplicitConsent = workflowCfg.requiresExplicitConsent;

    // Global outbound WhatsApp kill switch (service-layer guard before opt-out/consent/dispatch).
    // Disabled sends never consume an HTTP attempt, never look like provider failures, and never retry.
    if (!isWhatsAppLeadNotificationsEnabled(env)) {
      const disabledResult: WhatsAppSendResult = {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'provider_unavailable',
        retryable: false,
        provider: 'wanotifier',
        workflow: request.workflow,
        recipientPhone: recipientResult.recipient.digits,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'configuration_error',
        errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
        errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        attempts: 0,
      };
      console.info(
        `[WhatsApp:wanotifier] Blocked workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} (${WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE})`
      );
      await logAttempt({
        jobId: request.jobId ?? null,
        jobKey: request.jobKey ?? null,
        channel: 'whatsapp',
        recipientRole: workflowCfg.recipientRole,
        workflow: request.workflow,
        provider: 'wanotifier',
        phoneKey: recipientResult.recipient.phoneKey,
        leadId: request.leadId ?? null,
        webinarRegistrationId: request.webinarRegistrationId ?? null,
        downlineId: null,
        sentIstDate: request.sentIstDate ?? null,
        status: disabledResult.state,
        accepted: false,
        deliveryConfirmed: false,
        retryable: false,
        errorCode: disabledResult.errorCode,
        errorMessage: disabledResult.errorMessage,
        attempts: 0,
      });
      return disabledResult;
    }

    if (!request.skipOptOutCheck) {
      if (await checkOptOut(recipientResult.recipient.phoneKey)) {
        const suppressedResult: WhatsAppSendResult = {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'suppressed_opt_out',
          retryable: false,
          provider: 'wanotifier',
          workflow: request.workflow,
          recipientPhone: recipientResult.recipient.digits,
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'opt_out_suppressed',
          errorCode: 'RECIPIENT_OPTED_OUT',
          errorMessage: 'Recipient has opted out of WhatsApp notifications (or opt-out check failed closed).',
          attempts: 0,
        };
        console.info(
          `[WhatsApp:wanotifier] Suppressed workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} (opted out)`
        );
        await logAttempt({
          jobId: request.jobId ?? null,
          jobKey: request.jobKey ?? null,
          channel: 'whatsapp',
          recipientRole: workflowCfg.recipientRole,
          workflow: request.workflow,
          provider: 'wanotifier',
          phoneKey: recipientResult.recipient.phoneKey,
          leadId: request.leadId ?? null,
          webinarRegistrationId: request.webinarRegistrationId ?? null,
          downlineId: null,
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
          requiresExplicitConsent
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
            provider: 'wanotifier',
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
            `[WhatsApp:wanotifier] Suppressed workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} (${blockedResult.errorCode})`
          );
          await logAttempt({
            jobId: request.jobId ?? null,
            jobKey: request.jobKey ?? null,
            channel: 'whatsapp',
            recipientRole: workflowCfg.recipientRole,
            workflow: request.workflow,
            provider: 'wanotifier',
            phoneKey: recipientResult.recipient.phoneKey,
            leadId: request.leadId ?? null,
            webinarRegistrationId: request.webinarRegistrationId ?? null,
            downlineId: null,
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

    const template = resolveLeadWorkflowTemplate(request.workflow, request.variables, env);
    const isSessionReply = workflowCfg.messageKind === 'session_reply';
    const rawRecipientName = (request.recipientName || '').trim();
    const recipientName = isSessionReply
      ? rawRecipientName
      : rawRecipientName || template.defaultRecipientName;

    let lastResult: Omit<WhatsAppSendResult, 'attempts'> | null = null;
    let totalAttempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Re-evaluate global kill switch immediately before EVERY attempt (including retries).
      const attemptEnv = attempt === 1 ? env : getEnv();
      if (!isWhatsAppLeadNotificationsEnabled(attemptEnv)) {
        lastResult = {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'provider_unavailable',
          retryable: false,
          provider: 'wanotifier',
          workflow: request.workflow,
          recipientPhone: recipientResult.recipient.digits,
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'configuration_error',
          errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
          errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        };
        break;
      }

      // Re-check 24-hour customer service window immediately before EVERY dispatch attempt
      // so retries or delays can never extend the original inbound event window.
      if (workflowCfg.requiresActiveServiceWindow) {
        const windowCheck = evaluateServiceWindowEligibility(request.serviceWindow, getNowMs());
        if (!windowCheck.eligible) {
          lastResult = {
            ok: false,
            accepted: false,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: 'rejected_permanent',
            retryable: false,
            provider: 'wanotifier',
            workflow: request.workflow,
            recipientPhone: recipientResult.recipient.digits,
            httpStatus: null,
            providerMessageId: null,
            providerResponse: null,
            errorCategory: 'invalid_request_error',
            errorCode: windowCheck.errorCode,
            errorMessage: windowCheck.errorMessage,
          };
          break;
        }

        // Before ANY retry attempt (attempt > 1), re-verify consent/suppression AND
        // re-acquire exclusive dispatch ownership.
        if (attempt > 1) {
          if (!request.skipOptOutCheck) {
            if (await checkOptOut(recipientResult.recipient.phoneKey)) {
              lastResult = {
                ok: false,
                accepted: false,
                deliveryConfirmed: false,
                reconciliationRequired: false,
                state: 'suppressed_opt_out',
                retryable: false,
                provider: 'wanotifier',
                workflow: request.workflow,
                recipientPhone: recipientResult.recipient.digits,
                httpStatus: null,
                providerMessageId: null,
                providerResponse: null,
                errorCategory: 'opt_out_suppressed',
                errorCode: 'RECIPIENT_OPTED_OUT',
                errorMessage: 'Recipient opted out before retry attempt; aborting session reply.',
              };
              break;
            }
            if (hasExplicitConsentChecker || (process.env.DATABASE_URL || '').trim()) {
              const retryConsent = await checkConsent(
                recipientResult.recipient.phoneKey,
                requiresExplicitConsent
              );
              if (!retryConsent.allowed) {
                const isMissingConsent = retryConsent.reasonCode === 'MISSING_WHATSAPP_CONSENT';
                lastResult = {
                  ok: false,
                  accepted: false,
                  deliveryConfirmed: false,
                  reconciliationRequired: false,
                  state: isMissingConsent ? 'suppressed_no_consent' : 'suppressed_opt_out',
                  retryable: false,
                  provider: 'wanotifier',
                  workflow: request.workflow,
                  recipientPhone: recipientResult.recipient.digits,
                  httpStatus: null,
                  providerMessageId: null,
                  providerResponse: null,
                  errorCategory: isMissingConsent
                    ? 'missing_consent_suppressed'
                    : 'opt_out_suppressed',
                  errorCode: retryConsent.reasonCode || 'MISSING_WHATSAPP_CONSENT',
                  errorMessage:
                    retryConsent.reasonMessage || 'Recipient not eligible before retry attempt.',
                };
                break;
              }
            }
          }

          if (request.acquireRetryDispatchFence) {
            let reacquired = false;
            try {
              reacquired = await request.acquireRetryDispatchFence();
            } catch {
              reacquired = false;
            }
            if (!reacquired) {
              lastResult = {
                ok: false,
                accepted: false,
                deliveryConfirmed: false,
                reconciliationRequired: true,
                state: 'uncertain_timeout',
                retryable: false,
                provider: 'wanotifier',
                workflow: request.workflow,
                recipientPhone: recipientResult.recipient.digits,
                httpStatus: null,
                providerMessageId: null,
                providerResponse: null,
                errorCategory: 'configuration_error',
                errorCode: 'DISPATCH_FENCE_NOT_ACQUIRED',
                errorMessage:
                  'Could not re-acquire exclusive dispatch ownership before retry; aborting session reply.',
              };
              break;
            }
          }
        }
      }

      let attemptTimeoutMs = timeoutMs;
      if (request.attemptBudget) {
        const budget = request.attemptBudget;
        if (attempt > 1) {
          const delayMs = retryDelayMs * (attempt - 1);
          const remAfterDelay = Math.floor(
            budget.remainingProcessingMs() - delayMs - budget.minFinalizeBufferMs
          );
          if (remAfterDelay < budget.minAttemptMs) {
            // Do not sleep or start a retry attempt that cannot safely finish in budget;
            // keep attempt 1's retryable failure so the outbox defers it cleanly.
            break;
          }
          if (delayMs > 0) {
            await sleep(delayMs);
          }
          const postDelayAvail = Math.floor(
            budget.remainingProcessingMs() - budget.minFinalizeBufferMs
          );
          if (postDelayAvail < budget.minAttemptMs) {
            break;
          }
          attemptTimeoutMs = Math.min(timeoutMs, budget.maxTimeoutMs, postDelayAvail);
        } else {
          const avail = Math.floor(budget.remainingProcessingMs() - budget.minFinalizeBufferMs);
          if (avail < budget.minAttemptMs) {
            totalAttempts = Math.max(0, attempt - 1);
            lastResult = {
              ok: false,
              accepted: false,
              deliveryConfirmed: false,
              reconciliationRequired: false,
              state: 'failed_transient',
              retryable: true,
              provider: 'wanotifier',
              workflow: request.workflow,
              recipientPhone: recipientResult.recipient.digits,
              httpStatus: null,
              providerMessageId: null,
              providerResponse: null,
              errorCategory: 'network_timeout',
              errorCode: 'BUDGET_DEFERRED',
              errorMessage:
                'Insufficient remaining execution budget before starting outbound HTTP attempt; deferred safely.',
            };
            break;
          }
          attemptTimeoutMs = Math.min(timeoutMs, budget.maxTimeoutMs, avail);
        }
      }

      totalAttempts = attempt;
      const current = isSessionReply
        ? await sendSessionAdapter({
            workflow:
              request.workflow === 'conversion_reply'
                ? 'conversion_reply'
                : 'funnel_link_reply',
            recipient: recipientResult.recipient,
            recipientName,
            trackedUrl: String(
              (request.variables as { trackedUrl?: unknown }).trackedUrl ?? ''
            ),
            messageBody:
              request.workflow === 'conversion_reply'
                ? String((request.variables as { messageBody?: unknown }).messageBody ?? '')
                : undefined,
            serviceWindow: request.serviceWindow,
            timeoutMs: attemptTimeoutMs,
            fetchImpl,
            env: attemptEnv,
            nowMs: getNowMs(),
          })
        : await sendAdapter({
            workflow: request.workflow,
            recipient: recipientResult.recipient,
            recipientName,
            template,
            timeoutMs: attemptTimeoutMs,
            fetchImpl,
            env: attemptEnv,
            serviceWindow: request.serviceWindow,
          });
      if (
        current.state === 'provider_unavailable' &&
        current.errorCode === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE
      ) {
        totalAttempts = Math.max(0, attempt - 1);
      }
      lastResult = current;

      if (current.accepted || !current.retryable || current.reconciliationRequired) {
        break;
      }

      if (!request.attemptBudget && attempt < maxAttempts && retryDelayMs > 0) {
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
        `[WhatsApp:wanotifier] ${label} workflow="${request.workflow}" recipient=${maskPhone(recipientResult.recipient.phoneKey)} status=${finalResult.httpStatus ?? 'none'} code=${finalResult.errorCode ?? 'none'}: ${finalResult.errorMessage ?? 'Unknown error'}`
      );
    }

    await logAttempt({
      jobId: request.jobId ?? null,
      jobKey: request.jobKey ?? null,
      channel: 'whatsapp',
      recipientRole: workflowCfg.recipientRole,
      workflow: request.workflow,
      provider: 'wanotifier',
      phoneKey: recipientResult.recipient.phoneKey,
      leadId: request.leadId ?? null,
      webinarRegistrationId: request.webinarRegistrationId ?? null,
      downlineId: null,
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

export async function sendWhatsAppNotification<W extends LeadWhatsAppWorkflowId>(
  request: WhatsAppSendRequest<W>
): Promise<WhatsAppSendResult> {
  return defaultWhatsAppService.sendNotification(request);
}
