import type { WhatsAppErrorCategory, WhatsAppSendResult } from './whatsapp.ts';
import type { LeadWhatsAppWorkflowId } from './leadWhatsAppWorkflows.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';

const TEMPLATE_META_ERROR_CODES = new Set(['131047', '132000', '132001']);
// Recipient-level marketing ecosystem frequency cap (Meta 131049): do not auto-retry,
// do not treat as permanent consent withdrawal, fail closed on subsequent marketing nudges
// until verified provider guidance establishes eligibility (never cleared automatically by
// the 72h nudge lifecycle, which is NOT a Meta-approved cooldown), and do not suppress
// unrelated utility confirmations/reminders or DL Telegram messages.
const MARKETING_RESTRICTION_META_ERROR_CODES = new Set(['131049']);
const INVALID_RECIPIENT_META_ERROR_CODES = new Set(['131026']);
const OPT_OUT_META_ERROR_CODES = new Set(['131050']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractProviderMessageId(payload: unknown): string | null {
  const root = asRecord(payload);
  if (!root) return null;

  const data = asRecord(root.data);
  const message = asRecord(root.message);
  const messagesArr = Array.isArray(root.messages) ? root.messages : null;
  const firstMsg = messagesArr && messagesArr[0] ? asRecord(messagesArr[0]) : null;

  const candidates = [
    root.wamid,
    root.message_id,
    root.messageId,
    root.id,
    data?.wamid,
    data?.message_id,
    data?.messageId,
    data?.id,
    message?.id,
    firstMsg?.id,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 128);
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate);
    }
  }
  return null;
}

export function sanitizeErrorText(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/([?&](?:key|token|secret|apiKey|api_key)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/(?:\+?\d[\d\s-]{6,14}\d)/g, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 8 ? `***${digits.slice(-4)}` : match;
    })
    .trim();
}

export function extractProviderErrorDetails(
  payload: unknown,
  rawText: string,
  httpStatus: number | null
): { errorCode: string | null; errorMessage: string } {
  const root = asRecord(payload);
  const errorObj = root ? asRecord(root.error) : null;
  const dataObj = root ? asRecord(root.data) : null;

  const rawCode =
    errorObj?.code ??
    root?.errorCode ??
    root?.error_code ??
    root?.code ??
    dataObj?.error_code ??
    null;

  const errorCode =
    typeof rawCode === 'string' && rawCode.trim()
      ? rawCode.trim()
      : typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? String(rawCode)
        : httpStatus !== null && httpStatus >= 400
          ? `HTTP_${httpStatus}`
          : null;

  const messageCandidates = [
    errorObj?.message,
    typeof root?.error === 'string' ? root.error : null,
    root?.message,
    root?.detail,
    dataObj?.message,
  ];

  for (const candidate of messageCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return { errorCode, errorMessage: sanitizeErrorText(candidate).slice(0, 300) };
    }
  }

  const trimmedRaw = sanitizeErrorText(rawText);
  if (trimmedRaw) {
    return { errorCode, errorMessage: trimmedRaw.slice(0, 300) };
  }

  return {
    errorCode,
    errorMessage:
      httpStatus !== null ? `Provider returned HTTP ${httpStatus}.` : 'Provider request failed.',
  };
}

function hasExplicitBodyFailure(payload: unknown): boolean {
  const root = asRecord(payload);
  if (!root) return false;
  if (root.success === false || root.ok === false) return true;
  if (typeof root.status === 'string') {
    const normalized = root.status.trim().toLowerCase();
    if (normalized === 'error' || normalized === 'failed' || normalized === 'rejected') {
      return true;
    }
  }
  if (root.error !== undefined && root.error !== null && root.error !== false && root.error !== '') {
    return true;
  }
  return false;
}

export function isPermanentProviderFailure(
  errorCode: string | null,
  httpStatus: number | null
): boolean {
  if (
    errorCode &&
    (TEMPLATE_META_ERROR_CODES.has(errorCode) ||
      MARKETING_RESTRICTION_META_ERROR_CODES.has(errorCode) ||
      INVALID_RECIPIENT_META_ERROR_CODES.has(errorCode) ||
      OPT_OUT_META_ERROR_CODES.has(errorCode))
  ) {
    return true;
  }
  if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) {
    return httpStatus !== 408 && httpStatus !== 429;
  }
  return false;
}

export function classifyProviderError(
  errorCode: string | null,
  errorMessage: string,
  httpStatus: number | null
): WhatsAppErrorCategory {
  if (httpStatus === 401 || httpStatus === 403) {
    return 'authentication_error';
  }
  if (errorCode && /^(UNAUTHORIZED|FORBIDDEN|INVALID_API_KEY|AUTH)/i.test(errorCode)) {
    return 'authentication_error';
  }
  if (errorCode && MARKETING_RESTRICTION_META_ERROR_CODES.has(errorCode)) {
    return 'marketing_delivery_restricted';
  }
  if (errorCode && INVALID_RECIPIENT_META_ERROR_CODES.has(errorCode)) {
    return 'invalid_recipient';
  }
  if (errorCode && OPT_OUT_META_ERROR_CODES.has(errorCode)) {
    return 'opt_out_suppressed';
  }
  if (
    (errorCode && TEMPLATE_META_ERROR_CODES.has(errorCode)) ||
    /template|placeholder|param(?:eter)?\s*(?:count|mismatch)|13200[01]|131047/i.test(errorMessage)
  ) {
    return 'template_error';
  }
  if (httpStatus === 429 || errorCode === 'HTTP_429') {
    return 'rate_limit_error';
  }
  if (httpStatus === 408 || errorCode === 'REQUEST_TIMEOUT') {
    return 'network_timeout';
  }
  if (httpStatus !== null && httpStatus >= 500) {
    return 'server_error';
  }
  if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) {
    return 'invalid_request_error';
  }
  return 'server_error';
}

export async function postProviderJson(input: {
  provider: string;
  workflow: LeadWhatsAppWorkflowId;
  recipientPhone: string;
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  env?: Record<string, string | undefined>;
}): Promise<Omit<WhatsAppSendResult, 'attempts'>> {
  if (
    input.provider === 'wanotifier' &&
    !isWhatsAppLeadNotificationsEnabled(input.env ?? process.env)
  ) {
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'provider_unavailable',
      retryable: false,
      provider: input.provider,
      workflow: input.workflow,
      recipientPhone: input.recipientPhone,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: 'configuration_error',
      errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
      errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  try {
    const response = await input.fetchImpl(input.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...input.headers,
      },
      body: JSON.stringify(input.body),
      signal: controller.signal,
    });

    const rawText = await response.text().catch(() => '');
    let parsedPayload: unknown = null;
    if (rawText.trim()) {
      try {
        parsedPayload = JSON.parse(rawText);
      } catch {
        parsedPayload = rawText.slice(0, 500);
      }
    }

    const bodyFailed = hasExplicitBodyFailure(parsedPayload);

    if (response.ok && !bodyFailed) {
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted',
        retryable: false,
        provider: input.provider,
        workflow: input.workflow,
        recipientPhone: input.recipientPhone,
        httpStatus: response.status,
        providerMessageId: extractProviderMessageId(parsedPayload),
        providerResponse: parsedPayload,
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
      };
    }

    const { errorCode, errorMessage } = extractProviderErrorDetails(
      parsedPayload,
      rawText,
      response.status
    );
    const permanent = isPermanentProviderFailure(errorCode, response.status);
    const errorCategory = classifyProviderError(errorCode, errorMessage, response.status);

    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: permanent ? 'rejected_permanent' : 'failed_transient',
      retryable: !permanent,
      provider: input.provider,
      workflow: input.workflow,
      recipientPhone: input.recipientPhone,
      httpStatus: response.status,
      providerMessageId: extractProviderMessageId(parsedPayload),
      providerResponse: parsedPayload,
      errorCategory,
      errorCode,
      errorMessage,
    };
  } catch (err) {
    const error = err as Error;
    const isTimeout =
      error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      error.name === 'HeadersTimeoutError' ||
      error.name === 'BodyTimeoutError' ||
      /timeout|timed out/i.test(error.message || '');
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: isTimeout,
      // A timeout leaves server-side acceptance uncertain: never auto-retry blindly.
      state: isTimeout ? 'uncertain_timeout' : 'failed_transient',
      retryable: !isTimeout,
      provider: input.provider,
      workflow: input.workflow,
      recipientPhone: input.recipientPhone,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: isTimeout ? 'network_timeout' : 'network_error',
      errorCode: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: isTimeout
        ? `Provider request timed out after ${input.timeoutMs}ms; acceptance uncertain (reconciliation required).`
        : sanitizeErrorText(error.message || 'Network request failed.').slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}
