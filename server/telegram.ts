/**
 * Dedicated Telegram Bot API client and outbound Downline Leader (DL) notification service.
 *
 * Architecture & security invariants:
 * - Follows official Telegram Bot API v7+ HTTP contract (https://core.telegram.org/bots/api).
 * - Exclusive DL notification channel: private 1-to-1 numeric chat IDs only (never groups,
 *   usernames, phone numbers, or WhatsApp fallback).
 * - Bounded network timeouts via AbortController; never logs token-bearing URLs, bot tokens,
 *   webhook secrets, or sensitive message contents.
 * - Telegram Bot API `sendMessage` does NOT provide a provider-side idempotency key or
 *   exactly-once delivery guarantee. Timeouts are classified as `uncertain_timeout` so the
 *   outbox never blind-retries ambiguous deliveries.
 * - Never registers a webhook automatically on startup.
 */

import {
  type DownlineRecord,
  getPool,
  logWhatsAppMessageAttempt,
  type QueryRunner,
  type WhatsAppMessageLogEntry,
} from './db.ts';
import {
  type DownlineTelegramWorkflowId,
  type DownlineTelegramWorkflowVariablesMap,
  isDownlineTelegramWorkflowId,
  validateDownlineTelegramVariables,
} from './dlTelegramWorkflows.ts';
import type { TelegramSendRequest } from './notificationJobs.ts';
import {
  PHYSICAL_MEETING_EVENT_NAME,
  PHYSICAL_MEETING_FORMAT_LABEL,
  sanitizeGoogleMapsDirectionsUrl,
} from './physicalMeeting.ts';
import {
  getTelegramServerSecrets,
  redactTelegramSecrets,
  validateTelegramConfig,
} from './telegramConfig.ts';
import {
  type DlTelegramAccountRecord,
  parsePositiveTelegramId,
  recordDlTelegramAuditEvent,
} from './telegramVerification.ts';
import type { WhatsAppErrorCategory, WhatsAppSendResult } from './whatsapp.ts';

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
export const DEFAULT_TELEGRAM_TIMEOUT_MS = 8_000;
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
export const TELEGRAM_MAX_CALLBACK_TEXT_LENGTH = 200;

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramBotIdentity {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
  supports_inline_queries?: boolean;
}

export interface TelegramWebhookInfo {
  url: string;
  has_custom_certificate: boolean;
  pending_update_count: number;
  ip_address?: string;
  last_error_date?: number;
  last_error_message?: string;
  last_synchronization_error_date?: number;
  max_connections?: number;
  allowed_updates?: string[];
}

export interface TelegramMessageResult {
  message_id: number;
  date: number;
  chat: {
    id: number;
    type: string;
  };
}

export type TelegramApiFailureKind =
  | 'configuration_error'
  | 'rate_limit'
  | 'transient'
  | 'permanent'
  | 'bot_blocked'
  | 'uncertain_timeout';

export type TelegramApiResult<T> =
  | {
      ok: true;
      result: T;
      httpStatus: number;
    }
  | {
      ok: false;
      kind: TelegramApiFailureKind;
      retryable: boolean;
      reconciliationRequired: boolean;
      httpStatus: number | null;
      errorCode: string;
      errorMessage: string;
      errorCategory: WhatsAppErrorCategory;
      retryAfterSeconds: number | null;
      botBlocked: boolean;
    };

export interface TelegramClientDeps {
  getEnv?: () => Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiBaseUrl?: string;
}

export interface TelegramProviderAvailability {
  configured: boolean;
  valid: boolean;
  missingKeys: string[];
  errors: string[];
  warnings: string[];
  botUsername: string | null;
  verificationTtlMinutes: number;
  webhookRouteImplemented: true;
  webhookRegistered: false;
  webhookVerificationStatus: 'not_verified';
  outboundSenderImplemented: true;
  globalNotificationsEnabled: boolean;
  deliveryAvailable: boolean;
  liveVerified: false;
}

export function getTelegramProviderAvailability(
  env: Record<string, string | undefined> = process.env
): TelegramProviderAvailability {
  const cfg = validateTelegramConfig(env);
  const deliveryAvailable = cfg.valid && cfg.notificationsEnabled;
  return {
    configured: cfg.configured,
    valid: cfg.valid,
    missingKeys: cfg.missingKeys,
    errors: cfg.errors,
    warnings: cfg.warnings,
    botUsername: cfg.botUsername,
    verificationTtlMinutes: cfg.verificationTtlMinutes,
    webhookRouteImplemented: true,
    // Webhook route existence NEVER proves the live Telegram webhook is registered.
    webhookRegistered: false,
    webhookVerificationStatus: 'not_verified',
    outboundSenderImplemented: true,
    globalNotificationsEnabled: cfg.notificationsEnabled,
    deliveryAvailable,
    liveVerified: false,
  };
}

/**
 * Escapes dynamic values for Telegram `HTML` parse_mode to prevent markup injection.
 */
export function escapeTelegramHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeSafeHttpLink(raw: unknown): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Safely truncates Telegram message text to at most 4096 characters without splitting an HTML entity.
 */
export function enforceTelegramMessageLimit(
  text: string,
  maxLen = TELEGRAM_MAX_MESSAGE_LENGTH
): string {
  const limit = Math.max(100, Math.min(TELEGRAM_MAX_MESSAGE_LENGTH, Math.trunc(maxLen)));
  if (text.length <= limit) return text;
  const suffix = '\n…';
  let sliced = text.slice(0, limit - suffix.length);
  // Avoid cutting mid-HTML-tag or mid-HTML-entity.
  const lastLt = sliced.lastIndexOf('<');
  const lastGt = sliced.lastIndexOf('>');
  if (lastLt > lastGt) {
    sliced = sliced.slice(0, lastLt);
  }
  const lastAmp = sliced.lastIndexOf('&');
  const lastSemi = sliced.lastIndexOf(';');
  if (lastAmp > lastSemi && sliced.length - lastAmp <= 10) {
    sliced = sliced.slice(0, lastAmp);
  }
  return `${sliced.trimEnd()}${suffix}`;
}

function sanitizeTelegramApiErrorMessage(
  rawMessage: string,
  env: Record<string, string | undefined>,
  token: string
): string {
  const redacted = redactTelegramSecrets(rawMessage, env, [token])
    .replace(/https?:\/\/api\.telegram\.org\/bot[^\s"'<>]*/gi, '[REDACTED_TELEGRAM_API_URL]')
    .trim();
  return (redacted || 'Telegram API request failed.').slice(0, 300);
}

function detectBotBlockedError(httpStatus: number | null, description: string): boolean {
  if (httpStatus === 403) return true;
  return /bot was blocked by the user|user is deactivated|chat not found|bot can't initiate conversation|bot was kicked/i.test(
    description
  );
}

function parseRetryAfterSeconds(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const params = (payload as Record<string, unknown>).parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const raw = (params as Record<string, unknown>).retry_after;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(86_400, Math.ceil(raw));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return parsed > 0 ? Math.min(86_400, parsed) : null;
  }
  return null;
}

function parseTelegramApiFailure(
  httpStatus: number,
  parsedPayload: unknown,
  rawText: string,
  env: Record<string, string | undefined>,
  token: string
): Extract<TelegramApiResult<never>, { ok: false }> {
  const root =
    parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
      ? (parsedPayload as Record<string, unknown>)
      : null;

  const tgErrorCode =
    typeof root?.error_code === 'number' && Number.isFinite(root.error_code)
      ? root.error_code
      : httpStatus;
  const rawDescription =
    typeof root?.description === 'string' && root.description.trim()
      ? root.description
      : rawText || `Telegram API returned HTTP ${httpStatus}.`;
  const errorMessage = sanitizeTelegramApiErrorMessage(rawDescription, env, token);
  const retryAfterSeconds = parseRetryAfterSeconds(parsedPayload);
  const botBlocked = detectBotBlockedError(tgErrorCode, rawDescription);

  if (tgErrorCode === 429 || httpStatus === 429) {
    return {
      ok: false,
      kind: 'rate_limit',
      retryable: true,
      reconciliationRequired: false,
      httpStatus,
      errorCode: 'TELEGRAM_RATE_LIMITED',
      errorMessage,
      errorCategory: 'rate_limit_error',
      retryAfterSeconds: retryAfterSeconds ?? 30,
      botBlocked: false,
    };
  }

  if (tgErrorCode === 401 || httpStatus === 401) {
    return {
      ok: false,
      kind: 'permanent',
      retryable: false,
      reconciliationRequired: false,
      httpStatus,
      errorCode: 'TELEGRAM_UNAUTHORIZED',
      errorMessage,
      errorCategory: 'authentication_error',
      retryAfterSeconds: null,
      botBlocked: false,
    };
  }

  if (botBlocked) {
    return {
      ok: false,
      kind: 'bot_blocked',
      retryable: false,
      reconciliationRequired: false,
      httpStatus,
      errorCode: 'TELEGRAM_BOT_BLOCKED',
      errorMessage,
      errorCategory: 'authentication_error',
      retryAfterSeconds: null,
      botBlocked: true,
    };
  }

  if (tgErrorCode >= 500 || httpStatus >= 500) {
    return {
      ok: false,
      kind: 'transient',
      retryable: true,
      reconciliationRequired: false,
      httpStatus,
      errorCode: `TELEGRAM_HTTP_${tgErrorCode}`,
      errorMessage,
      errorCategory: 'server_error',
      retryAfterSeconds,
      botBlocked: false,
    };
  }

  return {
    ok: false,
    kind: 'permanent',
    retryable: false,
    reconciliationRequired: false,
    httpStatus,
    errorCode: `TELEGRAM_HTTP_${tgErrorCode}`,
    errorMessage,
    errorCategory: 'invalid_request_error',
    retryAfterSeconds: null,
    botBlocked: false,
  };
}

/**
 * Creates a reusable, token-redacting Telegram Bot API client.
 * Callers must validate chat type / private-chat identity before invoking `sendMessage`.
 */
export function createTelegramBotClient(deps: TelegramClientDeps = {}) {
  const getEnv = deps.getEnv ?? (() => process.env);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.min(30_000, deps.timeoutMs ?? DEFAULT_TELEGRAM_TIMEOUT_MS));
  const apiBaseUrl = (deps.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, '');

  async function callMethod<T>(
    method: string,
    payload?: Record<string, unknown>,
    options: { requireFullConfig?: boolean; timeoutMs?: number } = {}
  ): Promise<TelegramApiResult<T>> {
    const env = getEnv();
    const rawToken = (env.TELEGRAM_BOT_TOKEN || '').trim();
    const cfg = validateTelegramConfig(env);

    // Ops inspection (`getMe`, `getWebhookInfo`) can run with a valid token format even if
    // webhook secret / bot username aren't fully set yet; outbound send requires full valid config.
    const tokenUsable = options.requireFullConfig === false
      ? Boolean(rawToken && cfg.botTokenConfigured && !cfg.errors.some((e) => e.includes('TELEGRAM_BOT_TOKEN')))
      : Boolean(getTelegramServerSecrets(env).botToken);

    if (!tokenUsable || !rawToken) {
      return {
        ok: false,
        kind: 'configuration_error',
        retryable: false,
        reconciliationRequired: false,
        httpStatus: null,
        errorCode: 'TELEGRAM_NOT_CONFIGURED',
        errorMessage: 'Telegram bot configuration is missing or invalid.',
        errorCategory: 'configuration_error',
        retryAfterSeconds: null,
        botBlocked: false,
      };
    }

    const endpoint = `${apiBaseUrl}/bot${rawToken}/${method}`;
    const effectiveTimeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(100, Math.min(timeoutMs, Math.trunc(options.timeoutMs)))
        : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload ?? {}),
        signal: controller.signal,
      });

      const rawText = await response.text().catch(() => '');
      let parsed: unknown = null;
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      const root =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;

      if (response.ok && root?.ok === true) {
        return {
          ok: true,
          result: root.result as T,
          httpStatus: response.status,
        };
      }

      return parseTelegramApiFailure(response.status, parsed, rawText, env, rawToken);
    } catch (err) {
      const error = err as Error;
      const isTimeout =
        error.name === 'AbortError' ||
        error.name === 'TimeoutError' ||
        error.name === 'HeadersTimeoutError' ||
        error.name === 'BodyTimeoutError' ||
        /timeout|timed out/i.test(error.message || '');

      const safeErr = sanitizeTelegramApiErrorMessage(
        error.message || 'Telegram network request failed.',
        env,
        rawToken
      );

      if (isTimeout) {
        return {
          ok: false,
          kind: 'uncertain_timeout',
          retryable: false,
          reconciliationRequired: true,
          httpStatus: null,
          errorCode: 'TELEGRAM_REQUEST_TIMEOUT',
          errorMessage: `Telegram ${method} timed out after ${effectiveTimeoutMs}ms; delivery outcome is uncertain (no automatic retry).`,
          errorCategory: 'network_timeout',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }

      return {
        ok: false,
        kind: 'transient',
        retryable: true,
        reconciliationRequired: false,
        httpStatus: null,
        errorCode: 'TELEGRAM_NETWORK_ERROR',
        errorMessage: safeErr,
        errorCategory: 'network_error',
        retryAfterSeconds: null,
        botBlocked: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async sendMessage(input: {
      chatId: string | number;
      text: string;
      parseMode?: 'HTML';
      replyMarkup?: TelegramInlineKeyboardMarkup;
      disableWebPagePreview?: boolean;
      timeoutMs?: number;
    }): Promise<TelegramApiResult<TelegramMessageResult>> {
      const safeChatId = parsePositiveTelegramId(input.chatId);
      if (!safeChatId) {
        return {
          ok: false,
          kind: 'permanent',
          retryable: false,
          reconciliationRequired: false,
          httpStatus: null,
          errorCode: 'TELEGRAM_INVALID_CHAT_ID',
          errorMessage: 'Telegram destination must be a positive numeric private chat ID.',
          errorCategory: 'invalid_request_error',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }

      const body: Record<string, unknown> = {
        chat_id: safeChatId,
        text: enforceTelegramMessageLimit(input.text),
        link_preview_options: { is_disabled: input.disableWebPagePreview !== false },
      };
      if (input.parseMode) {
        body.parse_mode = input.parseMode;
      }
      if (input.replyMarkup) {
        body.reply_markup = input.replyMarkup;
      }

      return callMethod<TelegramMessageResult>('sendMessage', body, {
        timeoutMs: input.timeoutMs,
      });
    },

    async answerCallbackQuery(input: {
      callbackQueryId: string;
      text?: string;
      showAlert?: boolean;
    }): Promise<TelegramApiResult<boolean>> {
      const id = String(input.callbackQueryId || '').trim();
      if (!id) {
        return {
          ok: false,
          kind: 'permanent',
          retryable: false,
          reconciliationRequired: false,
          httpStatus: null,
          errorCode: 'TELEGRAM_INVALID_CALLBACK_ID',
          errorMessage: 'Callback query ID is required.',
          errorCategory: 'invalid_request_error',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }
      const body: Record<string, unknown> = {
        callback_query_id: id,
      };
      if (input.text) {
        body.text = input.text.trim().slice(0, TELEGRAM_MAX_CALLBACK_TEXT_LENGTH);
      }
      if (input.showAlert) {
        body.show_alert = true;
      }
      return callMethod<boolean>('answerCallbackQuery', body);
    },

    async getMe(): Promise<TelegramApiResult<TelegramBotIdentity>> {
      return callMethod<TelegramBotIdentity>('getMe', {}, { requireFullConfig: false });
    },

    async getWebhookInfo(): Promise<TelegramApiResult<TelegramWebhookInfo>> {
      return callMethod<TelegramWebhookInfo>('getWebhookInfo', {}, { requireFullConfig: false });
    },

    /**
     * Explicit operational method only — NEVER invoke during app startup.
     */
    async setWebhook(input: {
      url: string;
      secretToken: string;
      allowedUpdates?: string[];
      dropPendingUpdates?: boolean;
      maxConnections?: number;
    }): Promise<TelegramApiResult<boolean>> {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.url.trim());
      } catch {
        return {
          ok: false,
          kind: 'configuration_error',
          retryable: false,
          reconciliationRequired: false,
          httpStatus: null,
          errorCode: 'TELEGRAM_INVALID_WEBHOOK_URL',
          errorMessage: 'Webhook URL must be a valid HTTPS URL.',
          errorCategory: 'configuration_error',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }
      if (parsedUrl.protocol !== 'https:') {
        return {
          ok: false,
          kind: 'configuration_error',
          retryable: false,
          reconciliationRequired: false,
          httpStatus: null,
          errorCode: 'TELEGRAM_INVALID_WEBHOOK_URL',
          errorMessage: 'Telegram webhooks require HTTPS.',
          errorCategory: 'configuration_error',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }

      const secret = (input.secretToken || '').trim();
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
        return {
          ok: false,
          kind: 'configuration_error',
          retryable: false,
          reconciliationRequired: false,
          httpStatus: null,
          errorCode: 'TELEGRAM_INVALID_WEBHOOK_SECRET',
          errorMessage: 'Webhook secret must be 16-256 characters [A-Za-z0-9_-].',
          errorCategory: 'configuration_error',
          retryAfterSeconds: null,
          botBlocked: false,
        };
      }

      const body: Record<string, unknown> = {
        url: parsedUrl.toString(),
        secret_token: secret,
        allowed_updates: input.allowedUpdates ?? ['message', 'callback_query'],
        drop_pending_updates: Boolean(input.dropPendingUpdates),
      };
      if (
        typeof input.maxConnections === 'number' &&
        Number.isInteger(input.maxConnections) &&
        input.maxConnections >= 1 &&
        input.maxConnections <= 100
      ) {
        body.max_connections = input.maxConnections;
      }

      return callMethod<boolean>('setWebhook', body, { requireFullConfig: false });
    },

    /**
     * Explicit operational method only — NEVER invoke during app startup.
     */
    async deleteWebhook(input: {
      dropPendingUpdates?: boolean;
    } = {}): Promise<TelegramApiResult<boolean>> {
      return callMethod<boolean>(
        'deleteWebhook',
        { drop_pending_updates: Boolean(input.dropPendingUpdates) },
        { requireFullConfig: false }
      );
    },
  };
}

export type TelegramBotClient = ReturnType<typeof createTelegramBotClient>;

/**
 * Formats the three approved Downline Leader (DL) Telegram messages with HTML escaping
 * and strict Telegram length clamping.
 */
export function formatDownlineTelegramMessage<W extends DownlineTelegramWorkflowId>(
  workflow: W,
  variables: DownlineTelegramWorkflowVariablesMap[W]
): {
  text: string;
  parseMode: 'HTML';
  replyMarkup?: TelegramInlineKeyboardMarkup;
} {
  if (workflow === 'downline_lead_alert') {
    const v = variables as DownlineTelegramWorkflowVariablesMap['downline_lead_alert'];
    const text = [
      '<b>New Referral Lead Assigned</b>',
      '',
      `<b>Name:</b> ${escapeTelegramHtml(String(v.leadName).trim())}`,
      `<b>Age:</b> ${escapeTelegramHtml(String(v.age).trim())}`,
      `<b>City:</b> ${escapeTelegramHtml(String(v.location).trim())}`,
      '',
      'This prospect submitted Step 1 through your referral link. You will receive another alert if they book a session.',
    ].join('\n');
    return { text: enforceTelegramMessageLimit(text), parseMode: 'HTML' };
  }

  if (workflow === 'crestline_booking_confirmation_dl') {
    const v = variables as DownlineTelegramWorkflowVariablesMap['crestline_booking_confirmation_dl'];
    if (v.bookingType === 'cal_id') {
      const sponsorLabel = String(v.sponsorName || '').trim() || 'Unassigned';
      const dateLabel = String(v.eventDate || '').trim() || 'Date to be confirmed';
      const timeLabel = String(v.eventTime || '').trim() || 'Time to be confirmed';
      const formatLabel = String(v.meetingFormat || '').trim() || PHYSICAL_MEETING_FORMAT_LABEL;
      const venueLabel = String(v.venueAddress || '').trim();
      const safeMapsUrl = sanitizeGoogleMapsDirectionsUrl(v.directionsUrl);
      const isPhysical = Boolean(venueLabel || safeMapsUrl || /^in-person$/i.test(formatLabel));
      const eventLabel = String(v.eventName || '').trim() || PHYSICAL_MEETING_EVENT_NAME;

      if (isPhysical) {
        const lines = [
          '📅 <b>New One-to-One Meeting Scheduled</b>',
          '',
          `👤 <b>Prospect:</b> ${escapeTelegramHtml(String(v.participantName).trim())}`,
          `📱 <b>Contact:</b> ${escapeTelegramHtml(String(v.participantMobile).trim())}`,
          `🤝 <b>Sponsor:</b> ${escapeTelegramHtml(sponsorLabel)}`,
          `📆 <b>Date:</b> ${escapeTelegramHtml(dateLabel)}`,
          `🕒 <b>Time:</b> ${escapeTelegramHtml(timeLabel)}`,
          `📍 <b>Format:</b> ${escapeTelegramHtml(formatLabel)}`,
        ];
        if (venueLabel) {
          lines.push(`🏢 <b>Venue:</b> ${escapeTelegramHtml(venueLabel)}`);
        }
        if (safeMapsUrl) {
          lines.push(`🗺️ <b>Directions:</b> ${escapeTelegramHtml(safeMapsUrl)}`);
        }
        lines.push(
          '',
          `The prospect has successfully scheduled an in-person ${escapeTelegramHtml(eventLabel)}.`
        );
        return {
          text: enforceTelegramMessageLimit(lines.join('\n')),
          parseMode: 'HTML',
          ...(safeMapsUrl
            ? {
                replyMarkup: {
                  inline_keyboard: [[{ text: 'Open Google Maps', url: safeMapsUrl }]],
                },
              }
            : {}),
        };
      }

      const platformLabel = String(v.meetingPlatform || '').trim() || 'To be confirmed';
      const text = [
        '📅 <b>New One-to-One Meeting Scheduled</b>',
        '',
        `👤 <b>Prospect:</b> ${escapeTelegramHtml(String(v.participantName).trim())}`,
        `📱 <b>Contact:</b> ${escapeTelegramHtml(String(v.participantMobile).trim())}`,
        `🤝 <b>Sponsor:</b> ${escapeTelegramHtml(sponsorLabel)}`,
        `📆 <b>Date:</b> ${escapeTelegramHtml(dateLabel)}`,
        `🕒 <b>Time:</b> ${escapeTelegramHtml(timeLabel)}`,
        `📍 <b>Platform:</b> ${escapeTelegramHtml(platformLabel)}`,
        '',
        'The prospect has successfully scheduled a one-to-one business discussion.',
      ].join('\n');
      return { text: enforceTelegramMessageLimit(text), parseMode: 'HTML' };
    }
    const text = [
      '<b>Session Booking Confirmed</b>',
      '',
      `<b>Participant:</b> ${escapeTelegramHtml(String(v.participantName).trim())}`,
      `<b>Mobile:</b> ${escapeTelegramHtml(String(v.participantMobile).trim())}`,
      `<b>Email:</b> ${escapeTelegramHtml(String(v.participantEmail).trim())}`,
      `<b>Event:</b> ${escapeTelegramHtml(String(v.eventName).trim())}`,
      `<b>Date &amp; Time:</b> ${escapeTelegramHtml(String(v.eventDateTime).trim())}`,
      `<b>Reference:</b> <code>${escapeTelegramHtml(String(v.bookingRef).trim())}</code>`,
    ].join('\n');
    return { text: enforceTelegramMessageLimit(text), parseMode: 'HTML' };
  }

  if (workflow === 'conversion_sponsor_discussion_dl') {
    const v =
      variables as DownlineTelegramWorkflowVariablesMap['conversion_sponsor_discussion_dl'];
    const text = [
      '📞 <b>Sponsor Discussion Requested</b>',
      '',
      `<b>Prospect:</b> ${escapeTelegramHtml(String(v.prospectName).trim())}`,
      `<b>Contact:</b> ${escapeTelegramHtml(String(v.prospectContact).trim())}`,
      '',
      'The prospect has requested a personal discussion about the business opportunity.',
      '',
      'Please contact the prospect and assist them with their questions.',
    ].join('\n');
    return { text: enforceTelegramMessageLimit(text), parseMode: 'HTML' };
  }

  if (workflow === 'conversion_ready_to_join_dl') {
    const v = variables as DownlineTelegramWorkflowVariablesMap['conversion_ready_to_join_dl'];
    const text = [
      '🎯 <b>High-Intent Prospect — Ready to Join</b>',
      '',
      `<b>Prospect:</b> ${escapeTelegramHtml(String(v.prospectName).trim())}`,
      `<b>Contact:</b> ${escapeTelegramHtml(String(v.prospectContact).trim())}`,
      '',
      'The prospect has expressed readiness to join the business opportunity.',
      '',
      'Please assist the prospect with the official registration process.',
    ].join('\n');
    return { text: enforceTelegramMessageLimit(text), parseMode: 'HTML' };
  }

  const v = variables as DownlineTelegramWorkflowVariablesMap['crestline_reminder_final_dl'];
  const isPhysicalMeeting =
    v.bookingType === 'cal_id' ||
    /^in-person$/i.test(String(v.meetingFormat || '').trim()) ||
    Boolean(String(v.venueAddress || '').trim());

  if (isPhysicalMeeting) {
    const safeMapsUrl = sanitizeGoogleMapsDirectionsUrl(v.joinUrl);
    const formatLabel = String(v.meetingFormat || '').trim() || PHYSICAL_MEETING_FORMAT_LABEL;
    const venueLabel = String(v.venueAddress || '').trim();
    const lines = [
      '<b>Upcoming In-Person Meeting Reminder (T-60 Min)</b>',
      '',
      `<b>Date:</b> ${escapeTelegramHtml(String(v.eventDate).trim())}`,
      `<b>Time:</b> ${escapeTelegramHtml(String(v.eventTime).trim())}`,
      `<b>Format:</b> ${escapeTelegramHtml(formatLabel)}`,
    ];
    if (venueLabel) {
      lines.push(`<b>Venue:</b> ${escapeTelegramHtml(venueLabel)}`);
    }
    lines.push(`<b>Confirmed Participants:</b> ${escapeTelegramHtml(String(v.participantCount).trim())}`);
    if (safeMapsUrl) {
      lines.push(`<b>Directions:</b> ${escapeTelegramHtml(safeMapsUrl)}`);
    }
    lines.push('', 'Please be ready at the venue a few minutes early.');

    return {
      text: enforceTelegramMessageLimit(lines.join('\n')),
      parseMode: 'HTML',
      ...(safeMapsUrl
        ? {
            replyMarkup: {
              inline_keyboard: [[{ text: 'Open Google Maps', url: safeMapsUrl }]],
            },
          }
        : {}),
    };
  }

  const safeUrl = sanitizeSafeHttpLink(v.joinUrl);
  const lines = [
    '<b>Upcoming Session Reminder (T-60 Min)</b>',
    '',
    `<b>Date:</b> ${escapeTelegramHtml(String(v.eventDate).trim())}`,
    `<b>Time:</b> ${escapeTelegramHtml(String(v.eventTime).trim())}`,
    `<b>Confirmed Participants:</b> ${escapeTelegramHtml(String(v.participantCount).trim())}`,
  ];
  if (safeUrl) {
    lines.push(`<b>Session Link:</b> ${escapeTelegramHtml(safeUrl)}`);
  }
  lines.push('', 'Please be ready a few minutes early.');

  return {
    text: enforceTelegramMessageLimit(lines.join('\n')),
    parseMode: 'HTML',
    ...(safeUrl
      ? {
          replyMarkup: {
            inline_keyboard: [[{ text: 'Open Session Link', url: safeUrl }]],
          },
        }
      : {}),
  };
}

export interface DlTelegramEligibilityResult {
  allowed: boolean;
  reasonCode: string | null;
  reasonMessage: string | null;
  account?: DlTelegramAccountRecord | null;
}

/**
 * Authoritative dispatch-time eligibility check for automated DL Telegram notifications.
 * Checks configuration, global kill switch, active DL, active private binding,
 * enabled preference, and absence of opt-out.
 */
export async function isDownlineTelegramAccountEligible(
  dl: Pick<DownlineRecord, 'id' | 'is_active'> | null | undefined,
  runner: QueryRunner = getPool(),
  env: Record<string, string | undefined> = process.env
): Promise<DlTelegramEligibilityResult> {
  if (!dl || !dl.is_active) {
    return {
      allowed: false,
      reasonCode: 'MISSING_DOWNLINE',
      reasonMessage: 'Responsible downline is missing or inactive.',
    };
  }

  const cfg = validateTelegramConfig(env);
  if (!cfg.valid) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_NOT_CONFIGURED',
      reasonMessage: 'Telegram bot configuration is incomplete or invalid; DL notifications remain safely blocked.',
    };
  }

  if (!cfg.notificationsEnabled) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_NOT_ACTIVATED',
      reasonMessage: 'Global Telegram DL notification switch (TELEGRAM_DL_NOTIFICATIONS_ENABLED) is disabled.',
    };
  }

  const acctRes = await runner.query<DlTelegramAccountRecord>(
    `SELECT * FROM dl_telegram_accounts
     WHERE downline_id = $1 AND status <> 'unbound'
     ORDER BY id DESC
     LIMIT 1`,
    [dl.id]
  );
  const account = acctRes.rows[0];
  if (!account) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_NOT_LINKED',
      reasonMessage: 'Downline leader has not linked a verified private Telegram account.',
    };
  }

  if (account.status === 'blocked') {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_ACCOUNT_BLOCKED',
      reasonMessage: 'Downline leader Telegram account is marked blocked.',
      account,
    };
  }

  const userId = parsePositiveTelegramId(account.telegram_user_id);
  const chatId = parsePositiveTelegramId(account.telegram_chat_id);
  if (!userId || !chatId || userId !== chatId) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_INVALID_CHAT',
      reasonMessage: 'Bound Telegram chat does not satisfy the private 1:1 identity invariant.',
      account,
    };
  }

  if (account.opted_out) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_OPTED_OUT',
      reasonMessage: 'Downline leader has opted out of Telegram notifications.',
      account,
    };
  }

  if (!account.notifications_enabled) {
    return {
      allowed: false,
      reasonCode: 'TELEGRAM_NOTIFICATIONS_DISABLED',
      reasonMessage: 'Downline leader has not enabled Telegram notifications yet.',
      account,
    };
  }

  return { allowed: true, reasonCode: null, reasonMessage: null, account };
}

export interface TelegramNotificationServiceDeps {
  getEnv?: () => Record<string, string | undefined>;
  runner?: QueryRunner;
  client?: Pick<TelegramBotClient, 'sendMessage'>;
  logAttempt?: (entry: WhatsAppMessageLogEntry) => Promise<number | null>;
}

function buildTelegramFailureResult(params: {
  workflow: DownlineTelegramWorkflowId;
  state: WhatsAppSendResult['state'];
  retryable: boolean;
  reconciliationRequired?: boolean;
  httpStatus?: number | null;
  errorCategory: WhatsAppErrorCategory;
  errorCode: string;
  errorMessage: string;
  attempts?: number;
  retryAfterSeconds?: number | null;
}): WhatsAppSendResult {
  return {
    ok: false,
    accepted: false,
    deliveryConfirmed: false,
    reconciliationRequired: Boolean(params.reconciliationRequired),
    state: params.state,
    retryable: params.retryable,
    provider: 'telegram',
    workflow: params.workflow,
    recipientPhone: null,
    httpStatus: params.httpStatus ?? null,
    providerMessageId: null,
    providerResponse: null,
    errorCategory: params.errorCategory,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    attempts: params.attempts ?? 0,
    ...(params.retryAfterSeconds !== undefined ? { retryAfterSeconds: params.retryAfterSeconds } : {}),
  };
}

/**
 * Creates the outbound DL Telegram notification service plugged into the shared
 * durable outbox queue. Always rechecks eligibility at dispatch time.
 */
export function createTelegramNotificationService(deps: TelegramNotificationServiceDeps = {}) {
  const getEnv = deps.getEnv ?? (() => process.env);
  const client = deps.client ?? createTelegramBotClient({ getEnv });
  const logAttempt = deps.logAttempt ?? logWhatsAppMessageAttempt;

  return async function sendDownlineTelegramNotification(
    req: TelegramSendRequest
  ): Promise<WhatsAppSendResult> {
    const env = getEnv();

    if (!isDownlineTelegramWorkflowId(req.workflow)) {
      return {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'rejected_permanent',
        retryable: false,
        provider: 'telegram',
        workflow: req.workflow,
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'configuration_error',
        errorCode: 'CHANNEL_MISMATCH',
        errorMessage: `Workflow "${req.workflow}" is not a Downline Telegram workflow.`,
        attempts: 0,
      };
    }

    const workflow = req.workflow;
    const cfg = validateTelegramConfig(env);
    if (!cfg.valid) {
      return buildTelegramFailureResult({
        workflow,
        state: 'provider_unavailable',
        retryable: false,
        errorCategory: 'configuration_error',
        errorCode: 'TELEGRAM_NOT_CONFIGURED',
        errorMessage:
          'Telegram bot configuration is incomplete or invalid; DL notifications never fall back to WhatsApp.',
      });
    }
    if (!cfg.notificationsEnabled) {
      return buildTelegramFailureResult({
        workflow,
        state: 'provider_unavailable',
        retryable: false,
        errorCategory: 'configuration_error',
        errorCode: 'TELEGRAM_NOT_ACTIVATED',
        errorMessage:
          'Global Telegram DL notification switch (TELEGRAM_DL_NOTIFICATIONS_ENABLED) is disabled.',
      });
    }

    const varCheck = validateDownlineTelegramVariables(
      workflow,
      req.variables as DownlineTelegramWorkflowVariablesMap[typeof workflow]
    );
    if (!varCheck.ok) {
      return buildTelegramFailureResult({
        workflow,
        state: 'rejected_permanent',
        retryable: false,
        errorCategory: 'invalid_request_error',
        errorCode: 'MISSING_WORKFLOW_VARIABLES',
        errorMessage: `Missing required DL Telegram variables: ${varCheck.missingFields.join(', ')}.`,
      });
    }

    if (!req.downlineId || !Number.isInteger(req.downlineId) || req.downlineId < 1) {
      return buildTelegramFailureResult({
        workflow,
        state: 'rejected_permanent',
        retryable: false,
        errorCategory: 'invalid_request_error',
        errorCode: 'MISSING_DOWNLINE_ID',
        errorMessage: 'A valid downlineId is required for DL Telegram delivery.',
      });
    }

    const runner = deps.runner ?? getPool();
    const dlRes = await runner.query<DownlineRecord>(
      'SELECT * FROM downlines WHERE id = $1 LIMIT 1',
      [req.downlineId]
    );
    const dl = dlRes.rows[0] ?? null;

    const eligibility = await isDownlineTelegramAccountEligible(dl, runner, env);
    if (!eligibility.allowed || !eligibility.account) {
      const code = eligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED';
      const msg = eligibility.reasonMessage || 'Telegram recipient is not eligible.';
      if (
        code === 'TELEGRAM_NOT_CONFIGURED' ||
        code === 'TELEGRAM_NOT_ACTIVATED'
      ) {
        return buildTelegramFailureResult({
          workflow,
          state: 'provider_unavailable',
          retryable: false,
          errorCategory: 'configuration_error',
          errorCode: code,
          errorMessage: msg,
        });
      }

      const isSuppressed =
        code === 'TELEGRAM_OPTED_OUT' ||
        code === 'TELEGRAM_NOTIFICATIONS_DISABLED' ||
        code === 'TELEGRAM_NOT_LINKED' ||
        code === 'TELEGRAM_ACCOUNT_BLOCKED';

      return buildTelegramFailureResult({
        workflow,
        state: isSuppressed ? 'suppressed_opt_out' : 'rejected_permanent',
        retryable: false,
        errorCategory: isSuppressed ? 'opt_out_suppressed' : 'invalid_request_error',
        errorCode: code,
        errorMessage: msg,
      });
    }

    const chatId = parsePositiveTelegramId(eligibility.account.telegram_chat_id);
    if (!chatId) {
      return buildTelegramFailureResult({
        workflow,
        state: 'rejected_permanent',
        retryable: false,
        errorCategory: 'invalid_request_error',
        errorCode: 'TELEGRAM_INVALID_CHAT',
        errorMessage: 'Bound Telegram chat ID is invalid.',
      });
    }

    const formatted = formatDownlineTelegramMessage(
      workflow,
      req.variables as DownlineTelegramWorkflowVariablesMap[typeof workflow]
    );

    const effectiveTimeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs)
        ? Math.max(100, Math.trunc(req.timeoutMs))
        : undefined;
    const apiRes = await client.sendMessage({
      chatId,
      text: formatted.text,
      parseMode: formatted.parseMode,
      replyMarkup: formatted.replyMarkup,
      disableWebPagePreview: true,
      timeoutMs: effectiveTimeoutMs,
    });

    let result: WhatsAppSendResult;
    if (apiRes.ok) {
      const messageId =
        typeof apiRes.result?.message_id === 'number' && Number.isFinite(apiRes.result.message_id)
          ? String(apiRes.result.message_id)
          : null;
      result = {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted',
        retryable: false,
        provider: 'telegram',
        workflow,
        recipientPhone: null,
        httpStatus: apiRes.httpStatus,
        providerMessageId: messageId,
        providerResponse: { message_id: messageId },
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    } else {
      if (apiRes.botBlocked) {
        // Mark the bound account blocked without altering opt-out preference, and append audit evidence.
        await runner.query(
          `UPDATE dl_telegram_accounts
           SET status = 'blocked',
               notifications_enabled = FALSE,
               updated_at = NOW()
           WHERE id = $1 AND status = 'active'`,
          [eligibility.account.id]
        ).catch(() => {});
        await recordDlTelegramAuditEvent(
          {
            downlineId: eligibility.account.downline_id,
            telegramAccountId: eligibility.account.id,
            telegramUserId: eligibility.account.telegram_user_id,
            telegramChatId: eligibility.account.telegram_chat_id,
            eventType: 'bot_blocked',
            actor: 'system',
            reasonCode: apiRes.errorCode,
            details: { workflow, httpStatus: apiRes.httpStatus },
          },
          runner,
          env
        ).catch(() => {});
      }

      const state: WhatsAppSendResult['state'] =
        apiRes.kind === 'uncertain_timeout'
          ? 'uncertain_timeout'
          : apiRes.kind === 'configuration_error'
            ? 'provider_unavailable'
            : apiRes.retryable
              ? 'failed_transient'
              : 'rejected_permanent';

      result = buildTelegramFailureResult({
        workflow,
        state,
        retryable: apiRes.retryable,
        reconciliationRequired: apiRes.reconciliationRequired,
        httpStatus: apiRes.httpStatus,
        errorCategory: apiRes.errorCategory,
        errorCode: apiRes.errorCode,
        errorMessage: apiRes.errorMessage,
        attempts: 1,
        retryAfterSeconds: apiRes.retryAfterSeconds,
      });
    }

    await logAttempt({
      jobId: req.jobId ?? null,
      jobKey: req.jobKey ?? null,
      channel: 'telegram',
      recipientRole: 'downline',
      workflow,
      provider: 'telegram',
      phoneKey: '',
      destinationRef: chatId,
      leadId: req.leadId ?? null,
      webinarRegistrationId: req.webinarRegistrationId ?? null,
      downlineId: req.downlineId,
      status: result.state,
      accepted: result.accepted,
      deliveryConfirmed: false,
      retryable: result.retryable,
      httpStatus: result.httpStatus,
      providerMessageId: result.providerMessageId,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      attempts: result.attempts,
    }).catch(() => {});

    return result;
  };
}

export const sendDownlineTelegramNotification = createTelegramNotificationService();
