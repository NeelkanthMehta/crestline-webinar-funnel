import {
  classifyProviderError,
  extractProviderErrorDetails,
  extractProviderMessageId,
  sanitizeErrorText,
} from './whatsappHttp.ts';
import type { NormalizedWhatsAppRecipient, WhatsAppSendResult } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';

/**
 * Authoritative WANotifier Messaging API endpoint for free-form session replies
 * within an active 24-hour customer service window.
 *
 * Official docs:
 * https://help.wanotifier.com/en/article/messaging-api-send-messages-during-active-conversation-window-1qcv1mf/
 *
 * Keep completely separate from Transactional Notification webhooks (`./wanotifier.ts`).
 */
export const WANOTIFIER_MESSAGING_API_URL = 'https://app.wanotifier.com/api/v1/messages';
export const WANOTIFIER_API_KEY_ENV_VAR = 'WANOTIFIER_API_KEY';

/**
 * Permanent project requirement: the WANotifier account timezone (My Accounts)
 * is permanently configured as Indian Standard Time (Asia/Kolkata, UTC+05:30, no DST).
 * Offset-free incoming webhook timestamps are interpreted strictly in this fixed
 * timezone and normalized to UTC. Do not make this configurable via env/admin.
 */
export const WANOTIFIER_ACCOUNT_TIMEZONE = 'Asia/Kolkata' as const;
export const WANOTIFIER_ACCOUNT_UTC_OFFSET_MINUTES = 330;
export const WANOTIFIER_ACCOUNT_UTC_OFFSET_MS = WANOTIFIER_ACCOUNT_UTC_OFFSET_MINUTES * 60 * 1000;

export const SERVICE_WINDOW_DURATION_MS = 24 * 60 * 60 * 1000;
export const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_PLAUSIBLE_EPOCH_MS = Date.parse('2020-01-01T00:00:00.000Z');

export const FUNNEL_LINK_REPLY_SENDER_NAME = 'Rajiv Mehta';
export const FUNNEL_LINK_REPLY_PURPOSE = 'requested_funnel_link_reply';
export const CONVERSION_REPLY_PURPOSE = 'requested_conversion_reply';

export type SessionReplyPurpose =
  | typeof FUNNEL_LINK_REPLY_PURPOSE
  | typeof CONVERSION_REPLY_PURPOSE;

export type TimestampTimezoneSource =
  | 'explicit_offset'
  | 'fixed_account_timezone:Asia/Kolkata'
  | 'unix_epoch_utc';

export const FIXED_ACCOUNT_TIMEZONE_SOURCE: TimestampTimezoneSource =
  `fixed_account_timezone:${WANOTIFIER_ACCOUNT_TIMEZONE}`;

export interface InboundServiceWindowEvidence {
  isAuthenticatedInbound: boolean;
  sourceEventId: string;
  sourceMessageId?: string | null;
  inboundTimestampRaw?: string | null;
  inboundTimestampIso: string;
  inboundTimestampSource: string;
  inboundTimestampTimezoneSource?: TimestampTimezoneSource | null;
  serviceWindowExpiresAtIso?: string | null;
  replyPurpose: SessionReplyPurpose;
}

export type TimestampParseResult =
  | {
      ok: true;
      timestampMs: number;
      timestampIso: string;
      expiresAtMs: number;
      expiresAtIso: string;
      rawValue: string;
      unit: 'iso8601_offset' | 'iso8601_local_ist' | 'unix_seconds' | 'unix_milliseconds';
      timezoneSource: TimestampTimezoneSource;
    }
  | {
      ok: false;
      errorCode:
        | 'INBOUND_TIMESTAMP_MISSING'
        | 'INBOUND_TIMESTAMP_INVALID_FORMAT'
        | 'INBOUND_TIMESTAMP_INVALID_UNIT'
        | 'INBOUND_TIMESTAMP_IMPLAUSIBLE'
        | 'INBOUND_TIMESTAMP_IN_FUTURE';
      errorMessage: string;
    };

export type ServiceWindowCheckResult =
  | {
      eligible: true;
      inboundTimestampMs: number;
      inboundTimestampIso: string;
      expiresAtMs: number;
      expiresAtIso: string;
    }
  | {
      eligible: false;
      errorCode:
        | 'SERVICE_WINDOW_EVIDENCE_MISSING'
        | 'SERVICE_WINDOW_NOT_AUTHENTICATED_INBOUND'
        | 'INBOUND_TIMESTAMP_MISSING'
        | 'INBOUND_TIMESTAMP_INVALID_FORMAT'
        | 'INBOUND_TIMESTAMP_INVALID_UNIT'
        | 'INBOUND_TIMESTAMP_IMPLAUSIBLE'
        | 'INBOUND_TIMESTAMP_IN_FUTURE'
        | 'SERVICE_WINDOW_EXPIRED';
      errorMessage: string;
    };

function looksLikePlaceholder(raw: string): boolean {
  return /(?:your[_-]|paste|placeholder|example\.com|<|>)/i.test(raw);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function redactSecret(text: string, secret: string): string {
  let cleaned = sanitizeErrorText(text);
  if (secret) {
    cleaned = cleaned.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      cleaned = cleaned.split(encoded).join('[redacted]');
    }
  }
  return cleaned;
}

function redactSecretDeep(value: unknown, secret: string, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return secret ? value.split(secret).join('[redacted]').split(encodeURIComponent(secret)).join('[redacted]') : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretDeep(item, secret, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretDeep(v, secret, depth + 1);
  }
  return out;
}

function parseCalendarDateTimeUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  fracRaw: string | undefined
): number | null {
  const ms = Number.parseInt((fracRaw || '0').slice(0, 3).padEnd(3, '0'), 10);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  // Validate real calendar date (rejects e.g. 2026-02-30 and non-leap 2026-02-29)
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return calendarCheck.getTime();
}

function parseIsoWithExplicitOffset(raw: string): number | null {
  // Require explicit timezone offset: Z or ±HH:MM / ±HHMM.
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})$/i.exec(
      raw
    );
  if (!match) return null;

  const baseUtcMs = parseCalendarDateTimeUtcMs(
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseInt(match[4], 10),
    Number.parseInt(match[5], 10),
    Number.parseInt(match[6], 10),
    match[7]
  );
  if (baseUtcMs === null) return null;

  const tz = match[8].toUpperCase();
  let offsetMinutes = 0;
  if (tz !== 'Z') {
    const sign = tz.startsWith('-') ? -1 : 1;
    const compact = tz.slice(1).replace(':', '');
    const offH = Number.parseInt(compact.slice(0, 2), 10);
    const offM = Number.parseInt(compact.slice(2, 4), 10);
    if (offH > 14 || offM > 59) return null;
    offsetMinutes = sign * (offH * 60 + offM);
  }

  return baseUtcMs - offsetMinutes * 60 * 1000;
}

function parseOffsetFreeIstTimestamp(raw: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(raw);
  if (!match) return null;

  const localAsUtcMs = parseCalendarDateTimeUtcMs(
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseInt(match[4], 10),
    Number.parseInt(match[5], 10),
    Number.parseInt(match[6], 10),
    match[7]
  );
  if (localAsUtcMs === null) return null;

  // Interpret strictly as fixed Asia/Kolkata (UTC+05:30) and normalize to UTC.
  return localAsUtcMs - WANOTIFIER_ACCOUNT_UTC_OFFSET_MS;
}

/**
 * Strictly parses a documented inbound message timestamp without falling back
 * to webhook arrival time, server time, or recovery time.
 *
 * - ISO-8601 strings with explicit offsets (Z, ±HH:MM, ±HHMM) use their declared offset.
 * - Valid Unix epoch integers (seconds or milliseconds) are interpreted as UTC.
 * - Valid offset-free WANotifier timestamps (e.g. "2026-12-22 15:30:00") are interpreted
 *   using the permanent fixed WANotifier account timezone Asia/Kolkata (UTC+05:30)
 *   and normalized to UTC (e.g. "2026-12-22T10:00:00.000Z").
 */
export function parseInboundEventTimestamp(
  raw: unknown,
  nowMs: number = Date.now()
): TimestampParseResult {
  if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
    return {
      ok: false,
      errorCode: 'INBOUND_TIMESTAMP_MISSING',
      errorMessage: 'Inbound message timestamp is missing; refusing to fabricate a 24-hour service window.',
    };
  }

  let timestampMs: number | null = null;
  let unit: 'iso8601_offset' | 'iso8601_local_ist' | 'unix_seconds' | 'unix_milliseconds' | null = null;
  let timezoneSource: TimestampTimezoneSource | null = null;
  const rawValue = String(raw).trim();

  if (typeof raw === 'number' || /^\d+$/.test(rawValue)) {
    const numeric = typeof raw === 'number' ? raw : Number(rawValue);
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric <= 0) {
      return {
        ok: false,
        errorCode: 'INBOUND_TIMESTAMP_INVALID_UNIT',
        errorMessage: 'Inbound numeric timestamp must be a positive integer Unix epoch in seconds or milliseconds.',
      };
    }

    if (numeric >= 1_000_000_000 && numeric < 10_000_000_000) {
      timestampMs = numeric * 1000;
      unit = 'unix_seconds';
      timezoneSource = 'unix_epoch_utc';
    } else if (numeric >= 1_000_000_000_000 && numeric < 10_000_000_000_000) {
      timestampMs = numeric;
      unit = 'unix_milliseconds';
      timezoneSource = 'unix_epoch_utc';
    } else {
      return {
        ok: false,
        errorCode: 'INBOUND_TIMESTAMP_INVALID_UNIT',
        errorMessage: 'Inbound numeric timestamp has an ambiguous or unsupported epoch unit.',
      };
    }
  } else if (typeof raw === 'string') {
    const parsedIso = parseIsoWithExplicitOffset(rawValue);
    if (parsedIso !== null) {
      timestampMs = parsedIso;
      unit = 'iso8601_offset';
      timezoneSource = 'explicit_offset';
    } else {
      const parsedIst = parseOffsetFreeIstTimestamp(rawValue);
      if (parsedIst !== null) {
        timestampMs = parsedIst;
        unit = 'iso8601_local_ist';
        timezoneSource = FIXED_ACCOUNT_TIMEZONE_SOURCE;
      } else {
        return {
          ok: false,
          errorCode: 'INBOUND_TIMESTAMP_INVALID_FORMAT',
          errorMessage: 'Inbound message timestamp format is invalid or unsupported.',
        };
      }
    }
  } else {
    return {
      ok: false,
      errorCode: 'INBOUND_TIMESTAMP_INVALID_FORMAT',
      errorMessage:
        'Inbound message timestamp must be an ISO-8601 string (explicit offset or offset-free Asia/Kolkata) or a Unix epoch integer.',
    };
  }

  if (timestampMs === null || unit === null || timezoneSource === null || !Number.isFinite(timestampMs)) {
    return {
      ok: false,
      errorCode: 'INBOUND_TIMESTAMP_INVALID_FORMAT',
      errorMessage: 'Inbound message timestamp could not be parsed.',
    };
  }

  if (timestampMs < MIN_PLAUSIBLE_EPOCH_MS) {
    return {
      ok: false,
      errorCode: 'INBOUND_TIMESTAMP_IMPLAUSIBLE',
      errorMessage: 'Inbound message timestamp is earlier than plausible bounds (2020-01-01T00:00:00Z).',
    };
  }

  if (timestampMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
    return {
      ok: false,
      errorCode: 'INBOUND_TIMESTAMP_IN_FUTURE',
      errorMessage: 'Inbound message timestamp is unreasonably far in the future.',
    };
  }

  const expiresAtMs = timestampMs + SERVICE_WINDOW_DURATION_MS;
  return {
    ok: true,
    timestampMs,
    timestampIso: new Date(timestampMs).toISOString(),
    expiresAtMs,
    expiresAtIso: new Date(expiresAtMs).toISOString(),
    rawValue,
    unit,
    timezoneSource,
  };
}

/**
 * Evaluates whether verified inbound message evidence establishes an active
 * 24-hour customer service window at `nowMs`. Strictly fails closed at the
 * exact 24-hour expiry boundary (`nowMs >= expiresAtMs` is expired).
 */
export function evaluateServiceWindowEligibility(
  evidence: InboundServiceWindowEvidence | null | undefined,
  nowMs: number = Date.now()
): ServiceWindowCheckResult {
  if (!evidence) {
    return {
      eligible: false,
      errorCode: 'SERVICE_WINDOW_EVIDENCE_MISSING',
      errorMessage:
        'Verified inbound message evidence is required before sending a free-form session reply.',
    };
  }

  if (!evidence.isAuthenticatedInbound || !evidence.sourceEventId?.trim()) {
    return {
      eligible: false,
      errorCode: 'SERVICE_WINDOW_NOT_AUTHENTICATED_INBOUND',
      errorMessage:
        'Session reply is only permitted for an authenticated, user-initiated inbound WhatsApp message.',
    };
  }

  // Evidence must carry the already-normalized UTC/offset timestamp so IST
  // conversion is never applied twice during dispatch or delayed recovery.
  const rawNormalized = typeof evidence.inboundTimestampIso === 'string'
    ? evidence.inboundTimestampIso.trim()
    : '';
  if (!rawNormalized) {
    return {
      eligible: false,
      errorCode: 'INBOUND_TIMESTAMP_MISSING',
      errorMessage: 'Inbound message timestamp is missing; refusing to fabricate a 24-hour service window.',
    };
  }

  const explicitMs = parseIsoWithExplicitOffset(rawNormalized);
  if (explicitMs === null) {
    return {
      eligible: false,
      errorCode: 'INBOUND_TIMESTAMP_INVALID_FORMAT',
      errorMessage:
        'Normalized inbound timestamp must be a valid ISO-8601 timestamp with an explicit offset.',
    };
  }

  const parsed = parseInboundEventTimestamp(rawNormalized, nowMs);
  if (!parsed.ok) {
    return {
      eligible: false,
      errorCode: parsed.errorCode,
      errorMessage: parsed.errorMessage,
    };
  }

  // Never allow stored metadata or retries to extend the original 24-hour window.
  let effectiveExpiresAtMs = parsed.expiresAtMs;
  if (evidence.serviceWindowExpiresAtIso) {
    const storedExpiry = parseIsoWithExplicitOffset(evidence.serviceWindowExpiresAtIso.trim());
    if (storedExpiry !== null && storedExpiry < effectiveExpiresAtMs) {
      effectiveExpiresAtMs = storedExpiry;
    }
  }

  if (nowMs >= effectiveExpiresAtMs) {
    return {
      eligible: false,
      errorCode: 'SERVICE_WINDOW_EXPIRED',
      errorMessage:
        'The 24-hour customer service window for this inbound message has expired; refusing free-form send with no template fallback.',
    };
  }

  return {
    eligible: true,
    inboundTimestampMs: parsed.timestampMs,
    inboundTimestampIso: parsed.timestampIso,
    expiresAtMs: effectiveExpiresAtMs,
    expiresAtIso: new Date(effectiveExpiresAtMs).toISOString(),
  };
}

const GENERIC_RECIPIENT_NAMES = new Set([
  '',
  'prospect',
  'see details',
  'unknown',
  'there',
  'guest',
  'user',
  'customer',
  'friend',
]);

/**
 * Formats the leadership-approved informational free-form reply.
 * Always begins and ends with fixed text and keeps sender identity as Rajiv Mehta.
 * Never substitutes the sender's name for an unavailable recipient name.
 */
export function formatFunnelLinkSessionReplyBody(input: {
  recipientName?: string | null;
  trackedUrl: string;
}): { ok: true; body: string } | { ok: false; errorCode: string; errorMessage: string } {
  const cleanUrl = (input.trackedUrl || '').trim();
  if (!cleanUrl) {
    return {
      ok: false,
      errorCode: 'INVALID_TRACKED_URL',
      errorMessage: 'Tracked funnel URL is required for funnel_link_reply.',
    };
  }

  try {
    const parsedUrl = new URL(cleanUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return {
        ok: false,
        errorCode: 'INVALID_TRACKED_URL',
        errorMessage: 'Tracked funnel URL must use https:// or http://.',
      };
    }
  } catch {
    return {
      ok: false,
      errorCode: 'INVALID_TRACKED_URL',
      errorMessage: 'Tracked funnel URL is not a valid URL.',
    };
  }

  const normalizedName = (input.recipientName || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  const lowerName = normalizedName.toLowerCase();
  const isNeutral =
    GENERIC_RECIPIENT_NAMES.has(lowerName) ||
    lowerName === FUNNEL_LINK_REPLY_SENDER_NAME.toLowerCase();

  const greetingName = isNeutral ? 'there' : normalizedName;

  const body =
    `Hi ${greetingName}, thank you for reaching out! Here is the link to view the introductory information and reserve your session seat:\n\n` +
    `${cleanUrl}\n\n` +
    `Thanks,\n` +
    `${FUNNEL_LINK_REPLY_SENDER_NAME}`;

  return { ok: true, body };
}

/**
 * Builds the exact Messaging API JSON payload verified against live Postman tests.
 */
export function buildWaNotifierSessionTextPayload(
  recipient: NormalizedWhatsAppRecipient,
  body: string
): Record<string, unknown> {
  return {
    recipient: {
      whatsapp_number: recipient.e164,
    },
    message: {
      type: 'text',
      text: {
        body,
        preview_url: false,
      },
    },
  };
}

function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : null;
  }
  return null;
}

export interface WaNotifierMessagingSendInput {
  workflow?: 'funnel_link_reply' | 'conversion_reply';
  recipient: NormalizedWhatsAppRecipient;
  recipientName?: string | null;
  trackedUrl: string;
  messageBody?: string | null;
  serviceWindow: InboundServiceWindowEvidence | null | undefined;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  env: Record<string, string | undefined>;
  nowMs?: number;
}

function buildBlockedResult(
  recipient: NormalizedWhatsAppRecipient,
  errorCode: string,
  errorMessage: string,
  errorCategory: WhatsAppSendResult['errorCategory'],
  workflow: 'funnel_link_reply' | 'conversion_reply' = 'funnel_link_reply'
): Omit<WhatsAppSendResult, 'attempts'> {
  return {
    ok: false,
    accepted: false,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'rejected_permanent',
    retryable: false,
    provider: 'wanotifier',
    workflow,
    recipientPhone: recipient.digits,
    httpStatus: null,
    providerMessageId: null,
    providerResponse: null,
    errorCategory,
    errorCode,
    errorMessage,
  };
}

/**
 * Sends a free-form session reply (`funnel_link_reply` or `conversion_reply`)
 * via WANotifier Messaging API inside an active 24-hour customer service window.
 * - Never falls back to any transactional template webhook URL.
 * - Never exposes `WANOTIFIER_API_KEY` in logs, errors, exceptions, or responses.
 * - Treats provider acceptance (`error: false`) as distinct from confirmed delivery.
 * - Fails closed on ambiguous sending outcomes (no blind retries that duplicate messages).
 */
export async function sendViaWaNotifierMessagingApi(
  input: WaNotifierMessagingSendInput
): Promise<Omit<WhatsAppSendResult, 'attempts'>> {
  const workflow: 'funnel_link_reply' | 'conversion_reply' =
    input.workflow === 'conversion_reply' ? 'conversion_reply' : 'funnel_link_reply';

  // Global outbound WhatsApp kill switch (authoritative Messaging API transport boundary guard).
  if (!isWhatsAppLeadNotificationsEnabled(input.env)) {
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'provider_unavailable',
      retryable: false,
      provider: 'wanotifier',
      workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: 'configuration_error',
      errorCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
      errorMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
    };
  }

  const nowMs = input.nowMs ?? Date.now();
  const apiKey = (input.env[WANOTIFIER_API_KEY_ENV_VAR] || '').trim();

  if (!apiKey) {
    return buildBlockedResult(
      input.recipient,
      'MISSING_WANOTIFIER_API_KEY',
      `${WANOTIFIER_API_KEY_ENV_VAR} is not configured; refusing free-form session reply with no template fallback.`,
      'configuration_error',
      workflow
    );
  }

  if (looksLikePlaceholder(apiKey)) {
    return buildBlockedResult(
      input.recipient,
      'INVALID_WANOTIFIER_API_KEY',
      `${WANOTIFIER_API_KEY_ENV_VAR} appears to contain placeholder text.`,
      'configuration_error',
      workflow
    );
  }

  // Enforce active 24-hour customer service window immediately before dispatch.
  const windowCheck = evaluateServiceWindowEligibility(input.serviceWindow, nowMs);
  if (!windowCheck.eligible) {
    return buildBlockedResult(
      input.recipient,
      windowCheck.errorCode,
      windowCheck.errorMessage,
      'invalid_request_error',
      workflow
    );
  }

  const bodyResult: { ok: true; body: string } | { ok: false; errorCode: string; errorMessage: string } =
    workflow === 'conversion_reply'
      ? typeof input.messageBody === 'string' && input.messageBody.trim().length > 0
        ? { ok: true, body: input.messageBody.trim() }
        : {
            ok: false,
            errorCode: 'INVALID_CONVERSION_REPLY_BODY',
            errorMessage: 'Message body is required for conversion_reply.',
          }
      : formatFunnelLinkSessionReplyBody({
          recipientName: input.recipientName,
          trackedUrl: input.trackedUrl,
        });
  if (!bodyResult.ok) {
    return buildBlockedResult(
      input.recipient,
      bodyResult.errorCode,
      bodyResult.errorMessage,
      'invalid_request_error',
      workflow
    );
  }

  const targetUrl = new URL(WANOTIFIER_MESSAGING_API_URL);
  targetUrl.searchParams.set('key', apiKey);
  const requestBody = buildWaNotifierSessionTextPayload(input.recipient, bodyResult.body);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  try {
    const response = await input.fetchImpl(targetUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const rawText = await response.text().catch(() => '');
    let parsedPayload: unknown = null;
    let jsonParseFailed = false;
    if (rawText.trim()) {
      try {
        parsedPayload = JSON.parse(rawText);
      } catch {
        jsonParseFailed = true;
        parsedPayload = redactSecret(rawText, apiKey).slice(0, 500);
      }
    }

    const safePayload = redactSecretDeep(parsedPayload, apiKey);

    if (response.ok) {
      if (jsonParseFailed || !rawText.trim()) {
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: true,
          state: 'uncertain_timeout',
          retryable: false,
          provider: 'wanotifier',
          workflow,
          recipientPhone: input.recipient.digits,
          httpStatus: response.status,
          providerMessageId: null,
          providerResponse: safePayload,
          errorCategory: 'server_error',
          errorCode: 'MALFORMED_PROVIDER_RESPONSE',
          errorMessage:
            'WANotifier Messaging API returned HTTP 2xx with an empty or malformed JSON response; acceptance is uncertain (no automatic retry).',
        };
      }

      const root = asRecord(parsedPayload);
      if (!root) {
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: true,
          state: 'uncertain_timeout',
          retryable: false,
          provider: 'wanotifier',
          workflow,
          recipientPhone: input.recipient.digits,
          httpStatus: response.status,
          providerMessageId: null,
          providerResponse: safePayload,
          errorCategory: 'server_error',
          errorCode: 'MALFORMED_PROVIDER_RESPONSE',
          errorMessage:
            'WANotifier Messaging API returned a non-object JSON response; acceptance is uncertain (no automatic retry).',
        };
      }

      // Tested successful Messaging API response includes `error: false`.
      if (root.error === false) {
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'wanotifier',
          workflow,
          recipientPhone: input.recipient.digits,
          httpStatus: response.status,
          providerMessageId: extractProviderMessageId(parsedPayload),
          providerResponse: safePayload,
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
        };
      }

      const explicitFailure =
        root.error === true ||
        root.success === false ||
        root.ok === false ||
        (typeof root.error === 'string' && root.error.trim().length > 0) ||
        (root.error !== undefined && root.error !== null && root.error !== false && root.error !== '');

      if (explicitFailure) {
        const extracted = extractProviderErrorDetails(parsedPayload, rawText, response.status);
        const safeMessage = redactSecret(extracted.errorMessage, apiKey).slice(0, 300);
        const errorCode = extracted.errorCode || 'PROVIDER_REJECTED';
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'rejected_permanent',
          retryable: false,
          provider: 'wanotifier',
          workflow,
          recipientPhone: input.recipient.digits,
          httpStatus: response.status,
          providerMessageId: extractProviderMessageId(parsedPayload),
          providerResponse: safePayload,
          errorCategory: classifyProviderError(errorCode, safeMessage, response.status),
          errorCode,
          errorMessage: safeMessage,
        };
      }

      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: true,
        state: 'uncertain_timeout',
        retryable: false,
        provider: 'wanotifier',
        workflow,
        recipientPhone: input.recipient.digits,
        httpStatus: response.status,
        providerMessageId: extractProviderMessageId(parsedPayload),
        providerResponse: safePayload,
        errorCategory: 'server_error',
        errorCode: 'AMBIGUOUS_PROVIDER_RESPONSE',
        errorMessage:
          'WANotifier Messaging API returned HTTP 2xx without documented error:false confirmation; acceptance is uncertain (no automatic retry).',
      };
    }

    const extracted = extractProviderErrorDetails(parsedPayload, rawText, response.status);
    const safeMessage = redactSecret(extracted.errorMessage, apiKey).slice(0, 300);
    const errorCategory = classifyProviderError(extracted.errorCode, safeMessage, response.status);

    // WANotifier Messaging API docs do not establish definitive non-acceptance guarantees
    // for every HTTP 429 response. Treat conservatively as non-retryable / manual review
    // to prevent duplicate free-form session replies.
    if (response.status === 429) {
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: true,
        state: 'uncertain_timeout',
        retryable: false,
        provider: 'wanotifier',
        workflow,
        recipientPhone: input.recipient.digits,
        httpStatus: response.status,
        providerMessageId: null,
        providerResponse: safePayload,
        errorCategory: 'rate_limit_error',
        errorCode: extracted.errorCode || 'HTTP_429',
        errorMessage:
          `${safeMessage} (No automatic retry on HTTP 429 without documented definitive non-acceptance guarantee.)`.slice(
            0,
            300
          ),
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get('retry-after')),
      };
    }

    // Timeout (408) and 5xx responses are ambiguous for non-idempotent free-form sends.
    if (response.status === 408 || response.status >= 500) {
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: true,
        state: 'uncertain_timeout',
        retryable: false,
        provider: 'wanotifier',
        workflow,
        recipientPhone: input.recipient.digits,
        httpStatus: response.status,
        providerMessageId: extractProviderMessageId(parsedPayload),
        providerResponse: safePayload,
        errorCategory: response.status === 408 ? 'network_timeout' : 'server_error',
        errorCode: extracted.errorCode || `HTTP_${response.status}`,
        errorMessage:
          `${safeMessage} (Outcome uncertain for free-form session reply; no automatic retry.)`.slice(
            0,
            300
          ),
      };
    }

    // All other 4xx responses (400, 401, 403, 404, 422, etc.) are non-retryable rejections.
    return {
      ok: false,
      accepted: false,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'rejected_permanent',
      retryable: false,
      provider: 'wanotifier',
      workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: response.status,
      providerMessageId: extractProviderMessageId(parsedPayload),
      providerResponse: safePayload,
      errorCategory,
      errorCode: extracted.errorCode || `HTTP_${response.status}`,
      errorMessage: safeMessage,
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
      reconciliationRequired: true,
      // Both timeout and mid-flight network errors leave free-form send outcome uncertain.
      state: 'uncertain_timeout',
      retryable: false,
      provider: 'wanotifier',
      workflow,
      recipientPhone: input.recipient.digits,
      httpStatus: null,
      providerMessageId: null,
      providerResponse: null,
      errorCategory: isTimeout ? 'network_timeout' : 'network_error',
      errorCode: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: isTimeout
        ? `WANotifier Messaging API timed out after ${input.timeoutMs}ms; acceptance uncertain (reconciliation required, no automatic retry).`
        : `${redactSecret(error.message || 'Network request failed.', apiKey)} (Outcome uncertain; no automatic retry.)`.slice(
            0,
            300
          ),
    };
  } finally {
    clearTimeout(timer);
  }
}
