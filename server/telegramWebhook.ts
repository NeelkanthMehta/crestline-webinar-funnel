/**
 * Authenticated inbound Telegram Bot API webhook handler (`POST /api/webhooks/telegram`).
 *
 * Security & privacy invariants:
 * - Authenticates strictly via `X-Telegram-Bot-Api-Secret-Token` header using
 *   `crypto.timingSafeEqual`. Fails closed (`503`) if webhook configuration is missing/invalid.
 * - Accepts ONLY individual private 1-to-1 conversations with non-bot users where
 *   `from.id === chat.id` and both are positive numeric integers.
 * - Rejects group, supergroup, channel, and bot updates without leaking account data.
 * - Uses durable `webhook_events` deduplication (`provider = 'telegram'`, `delivery_id = update_id`)
 *   and NEVER persists raw verification tokens or unnecessary message contents.
 * - Account-management commands remain operational even when `TELEGRAM_DL_NOTIFICATIONS_ENABLED`
 *   is `"false"` so DLs can onboard, check status, opt out, unlink, or reactivate safely.
 * - No Lead-facing Telegram commands, no public self-registration, and no AI chat.
 */

import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  claimDurableWebhookEvent,
  getPool,
  type QueryRunner,
  updateDurableWebhookEventStatus,
} from './db.ts';
import {
  createTelegramBotClient,
  type TelegramBotClient,
  type TelegramInlineKeyboardMarkup,
} from './telegram.ts';
import {
  redactTelegramSecrets,
  validateTelegramConfig,
} from './telegramConfig.ts';
import {
  activateDlTelegramNotifications,
  consumeVerificationToken,
  type DlTelegramAccountRecord,
  findActiveTelegramAccountByUserId,
  optOutDlTelegramNotifications,
  parsePositiveTelegramId,
  PUBLIC_PRIVATE_CHAT_ERROR,
  PUBLIC_RATE_LIMIT_ERROR,
  PUBLIC_VERIFICATION_ERROR,
  reactivateDlTelegramAccountByIdentity,
  refreshTelegramUsernameMetadata,
  type TelegramVerificationDeps,
  type TrustedTelegramIdentityContext,
  unlinkDlTelegramAccountByIdentity,
  validateTrustedTelegramContext,
} from './telegramVerification.ts';

export interface TelegramUpdateUser {
  id?: unknown;
  is_bot?: unknown;
  first_name?: unknown;
  username?: unknown;
}

export interface TelegramUpdateChat {
  id?: unknown;
  type?: unknown;
}

export interface TelegramUpdateMessage {
  message_id?: unknown;
  from?: TelegramUpdateUser;
  chat?: TelegramUpdateChat;
  text?: unknown;
}

export interface TelegramUpdateCallbackQuery {
  id?: unknown;
  from?: TelegramUpdateUser;
  message?: TelegramUpdateMessage;
  data?: unknown;
}

export interface TelegramWebhookUpdate {
  update_id?: unknown;
  message?: TelegramUpdateMessage;
  callback_query?: TelegramUpdateCallbackQuery;
}

export interface TelegramWebhookDeps {
  getEnv?: () => Record<string, string | undefined>;
  client?: Pick<TelegramBotClient, 'sendMessage' | 'answerCallbackQuery'>;
  runner?: QueryRunner;
  verificationDeps?: TelegramVerificationDeps;
  claimEvent?: typeof claimDurableWebhookEvent;
  updateEventStatus?: (
    id: number,
    updates: Parameters<typeof updateDurableWebhookEventStatus>[1]
  ) => Promise<boolean | void>;
}

interface ParsedCommand {
  command: string;
  argument: string;
}

type ParsedCallbackAction =
  | { kind: 'enable'; accountId?: number }
  | { kind: 'stop'; accountId?: number }
  | { kind: 'status' }
  | { kind: 'unlink_ask'; accountId?: number }
  | { kind: 'unlink_confirm'; accountId: number }
  | { kind: 'unlink_cancel' }
  | { kind: 'reactivate'; accountId?: number }
  | { kind: 'invalid' };

const COMMAND_PATTERN = /^\/([a-z][a-z0-9_]{0,31})(?:@[A-Za-z0-9_]{3,32})?(?:\s+([\s\S]*))?$/i;

function firstHeaderValue(raw: unknown): string {
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

export function verifyTelegramWebhookSecret(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    // Compare dummy equal-length buffers so timing doesn't leak length trivially.
    crypto.timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function parseTelegramUpdateBody(req: Request): { ok: true; update: TelegramWebhookUpdate } | { ok: false } {
  let parsed: unknown = req.body;
  if (Buffer.isBuffer(req.body)) {
    const rawStr = req.body.toString('utf8').trim();
    if (!rawStr) return { ok: false };
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return { ok: false };
    }
  } else if (typeof req.body === 'string') {
    const rawStr = req.body.trim();
    if (!rawStr) return { ok: false };
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return { ok: false };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false };
  }
  return { ok: true, update: parsed as TelegramWebhookUpdate };
}

function parseUpdateId(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return String(raw);
  }
  if (typeof raw === 'string' && /^(?:0|[1-9]\d{0,18})$/.test(raw.trim())) {
    return raw.trim();
  }
  return null;
}

function parseCommand(rawText: unknown): ParsedCommand | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(COMMAND_PATTERN);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    argument: (match[2] || '').trim(),
  };
}

function parseOptionalAccountId(raw: string | undefined): number | null {
  if (!raw || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * Treats callback_data strictly as untrusted input using an explicit allowlist.
 */
export function parseTelegramCallbackData(raw: unknown): ParsedCallbackAction {
  if (typeof raw !== 'string') return { kind: 'invalid' };
  const clean = raw.trim();
  if (!clean || clean.length > 64) return { kind: 'invalid' };

  if (clean === 'dl:status') return { kind: 'status' };
  if (clean === 'dl:enable') return { kind: 'enable' };
  if (clean === 'dl:stop') return { kind: 'stop' };
  if (clean === 'dl:unlink:ask') return { kind: 'unlink_ask' };
  if (clean === 'dl:unlink:cancel') return { kind: 'unlink_cancel' };
  if (clean === 'dl:reactivate') return { kind: 'reactivate' };

  const enableMatch = clean.match(/^dl:enable:([1-9]\d{0,9})$/);
  if (enableMatch) {
    const id = parseOptionalAccountId(enableMatch[1]);
    return id ? { kind: 'enable', accountId: id } : { kind: 'invalid' };
  }

  const stopMatch = clean.match(/^dl:stop:([1-9]\d{0,9})$/);
  if (stopMatch) {
    const id = parseOptionalAccountId(stopMatch[1]);
    return id ? { kind: 'stop', accountId: id } : { kind: 'invalid' };
  }

  const unlinkAskMatch = clean.match(/^dl:unlink:ask:([1-9]\d{0,9})$/);
  if (unlinkAskMatch) {
    const id = parseOptionalAccountId(unlinkAskMatch[1]);
    return id ? { kind: 'unlink_ask', accountId: id } : { kind: 'invalid' };
  }

  const unlinkConfirmMatch = clean.match(/^dl:unlink:confirm:([1-9]\d{0,9})$/);
  if (unlinkConfirmMatch) {
    const id = parseOptionalAccountId(unlinkConfirmMatch[1]);
    return id ? { kind: 'unlink_confirm', accountId: id } : { kind: 'invalid' };
  }

  const reactivateMatch = clean.match(/^dl:reactivate:([1-9]\d{0,9})$/);
  if (reactivateMatch) {
    const id = parseOptionalAccountId(reactivateMatch[1]);
    return id ? { kind: 'reactivate', accountId: id } : { kind: 'invalid' };
  }

  return { kind: 'invalid' };
}

function buildIdentityContextFromMessage(
  msg: TelegramUpdateMessage,
  updateId: string
): TrustedTelegramIdentityContext | null {
  if (!msg.from || !msg.chat) return null;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  if (userId === undefined || chatId === undefined) return null;
  return {
    source: 'telegram_update',
    telegramUserId: userId as number | string,
    telegramChatId: chatId as number | string,
    chatType: typeof msg.chat.type === 'string' ? msg.chat.type : '',
    isBot: msg.from.is_bot === true,
    telegramUsername: typeof msg.from.username === 'string' ? msg.from.username : null,
    telegramUpdateId: updateId,
  };
}

function buildIdentityContextFromCallback(
  cb: TelegramUpdateCallbackQuery,
  updateId: string
): TrustedTelegramIdentityContext | null {
  if (!cb.from || !cb.message || !cb.message.chat) return null;
  const userId = cb.from.id;
  const chatId = cb.message.chat.id;
  if (userId === undefined || chatId === undefined) return null;
  return {
    source: 'telegram_update',
    telegramUserId: userId as number | string,
    telegramChatId: chatId as number | string,
    chatType: typeof cb.message.chat.type === 'string' ? cb.message.chat.type : '',
    isBot: cb.from.is_bot === true,
    telegramUsername: typeof cb.from.username === 'string' ? cb.from.username : null,
    telegramUpdateId: updateId,
  };
}

function buildAccountActionsKeyboard(account: {
  id: number;
  status: 'active' | 'blocked' | 'unbound';
  notifications_enabled: boolean;
  opted_out: boolean;
}): TelegramInlineKeyboardMarkup {
  const rows: TelegramInlineKeyboardMarkup['inline_keyboard'] = [];

  if (account.status === 'blocked') {
    rows.push([{ text: 'Reactivate Account', callback_data: `dl:reactivate:${account.id}` }]);
    rows.push([
      { text: 'Check Status', callback_data: 'dl:status' },
      { text: 'Unlink Account', callback_data: `dl:unlink:ask:${account.id}` },
    ]);
    return { inline_keyboard: rows };
  }

  if (account.status === 'active') {
    if (account.notifications_enabled && !account.opted_out) {
      rows.push([{ text: 'Stop Notifications', callback_data: `dl:stop:${account.id}` }]);
    } else {
      rows.push([{ text: 'Enable Notifications', callback_data: `dl:enable:${account.id}` }]);
    }
    rows.push([
      { text: 'Check Status', callback_data: 'dl:status' },
      { text: 'Unlink Account', callback_data: `dl:unlink:ask:${account.id}` },
    ]);
  }

  return { inline_keyboard: rows };
}

function buildUnlinkConfirmKeyboard(accountId: number): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: 'Confirm Unlink', callback_data: `dl:unlink:confirm:${accountId}` },
        { text: 'Cancel', callback_data: 'dl:unlink:cancel' },
      ],
    ],
  };
}

function formatAccountStatusText(
  account: Pick<
    DlTelegramAccountRecord,
    'status' | 'notifications_enabled' | 'opted_out'
  >,
  globalNotificationsEnabled: boolean
): string {
  const lines = [
    '<b>Account Status</b>',
    '',
    `<b>Binding:</b> ${account.status === 'active' ? 'Linked (Active)' : 'Linked (Blocked)'}`,
  ];

  if (account.status === 'blocked') {
    lines.push('<b>Notifications:</b> Disabled (account blocked)');
    if (account.opted_out) {
      lines.push('<b>Opt-out Preference:</b> Opted out');
    }
    lines.push(
      '',
      'Use /reactivate or the button below to restore your account binding. Notifications remain off until you explicitly enable them.'
    );
    return lines.join('\n');
  }

  if (account.opted_out) {
    lines.push('<b>Notifications:</b> Opted out');
    lines.push('', 'Use /enable when you want to receive operational alerts again.');
  } else if (account.notifications_enabled) {
    lines.push('<b>Notifications:</b> Enabled');
    if (!globalNotificationsEnabled) {
      lines.push(
        '<i>Note: Automated outbound alerts are currently paused by the administrator.</i>'
      );
    }
  } else {
    lines.push('<b>Notifications:</b> Disabled');
    lines.push('', 'Tap <b>Enable Notifications</b> or send /enable to opt in.');
  }

  return lines.join('\n');
}

function getHelpText(): string {
  return [
    '<b>Wellness &amp; Business Briefing Partner Alerts Bot</b>',
    '',
    'This private chat is strictly for authorized Downline Leaders.',
    '',
    '<b>Available Commands</b>',
    '/start — Check account or verify a one-time link',
    '/enable — Enable or re-enable operational alerts',
    '/stop — Immediately stop operational alerts',
    '/status — View your current account &amp; alert status',
    '/reactivate — Reactivate a blocked account (keeps alerts off)',
    '/unlink — Unlink this Telegram account (asks confirmation)',
    '/help — Show this message',
  ].join('\n');
}

function getUnlinkedHelpText(): string {
  return [
    'Your Telegram account is not currently linked to a Wellness &amp; Business Briefing Downline Leader record.',
    '',
    'Please request a private one-time verification link from your Wellness &amp; Business Briefing administrator.',
  ].join('\n');
}

export function createTelegramWebhookHandler(deps: TelegramWebhookDeps = {}) {
  const getEnv = deps.getEnv ?? (() => process.env);
  const claimEvent = deps.claimEvent ?? claimDurableWebhookEvent;
  const updateEventStatus = deps.updateEventStatus ?? updateDurableWebhookEventStatus;
  const client = deps.client ?? createTelegramBotClient({ getEnv });

  async function sendSafeReply(params: {
    chatId: string;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup;
  }): Promise<{ ok: boolean; transient: boolean }> {
    const res = await client.sendMessage({
      chatId: params.chatId,
      text: params.text,
      parseMode: 'HTML',
      replyMarkup: params.replyMarkup,
      disableWebPagePreview: true,
    });
    if (res.ok) return { ok: true, transient: false };
    // Never fail webhook indefinitely for permanent client errors (e.g., user blocked bot).
    return { ok: false, transient: res.retryable && res.kind !== 'uncertain_timeout' };
  }

  async function handleEnableAction(params: {
    identity: TrustedTelegramIdentityContext;
    chatId: string;
    expectedAccountId?: number;
    globalNotificationsEnabled: boolean;
    verificationDeps: TelegramVerificationDeps;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const res = await activateDlTelegramNotifications(
      {
        telegramContext: params.identity,
        expectedAccountId: params.expectedAccountId,
        reasonCode: 'DL_BOT_ENABLE',
      },
      params.verificationDeps
    );
    if (!res.ok) {
      const msg =
        res.code === 'ACCOUNT_NOT_FOUND'
          ? getUnlinkedHelpText()
          : res.code === 'ACCOUNT_BLOCKED'
            ? 'Your account is currently blocked. Send /reactivate first, then /enable to opt in.'
            : 'Unable to update notification preference for this action.';
      const sent = await sendSafeReply({ chatId: params.chatId, text: msg });
      return {
        transient: sent.transient,
        callbackText:
          res.code === 'ACCOUNT_BLOCKED'
            ? 'Reactivate account first.'
            : 'Action could not be completed.',
      };
    }

    const replyText = res.changed
      ? params.globalNotificationsEnabled
        ? '<b>Notifications Enabled</b>\n\nYou will receive private operational alerts here. Send /stop anytime to opt out.'
        : '<b>Notifications Enabled</b>\n\nYour preference is saved. <i>Automated outbound alerts are currently paused by the administrator.</i> Send /stop anytime to opt out.'
      : 'Notifications are already enabled for your account.';

    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: replyText,
      replyMarkup: buildAccountActionsKeyboard({
        id: res.account.id,
        status: res.account.status,
        notifications_enabled: res.account.notificationsEnabled,
        opted_out: res.account.optedOut,
      }),
    });
    return {
      transient: sent.transient,
      callbackText: res.changed ? 'Notifications enabled.' : 'Already enabled.',
    };
  }

  async function handleStopAction(params: {
    identity: TrustedTelegramIdentityContext;
    chatId: string;
    expectedAccountId?: number;
    verificationDeps: TelegramVerificationDeps;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const res = await optOutDlTelegramNotifications(
      {
        telegramContext: params.identity,
        expectedAccountId: params.expectedAccountId,
        reasonCode: 'DL_BOT_STOP',
      },
      params.verificationDeps
    );
    if (!res.ok) {
      const msg =
        res.code === 'ACCOUNT_NOT_FOUND'
          ? getUnlinkedHelpText()
          : 'Unable to update opt-out preference for this action.';
      const sent = await sendSafeReply({ chatId: params.chatId, text: msg });
      return { transient: sent.transient, callbackText: 'Action could not be completed.' };
    }

    const replyText = res.changed
      ? '<b>Notifications Stopped</b>\n\nYou have been opted out immediately and will not receive operational alerts. Send /enable anytime to opt back in.'
      : 'Notifications are already stopped for your account.';

    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: replyText,
      replyMarkup: buildAccountActionsKeyboard({
        id: res.account.id,
        status: res.account.status,
        notifications_enabled: res.account.notificationsEnabled,
        opted_out: res.account.optedOut,
      }),
    });
    return {
      transient: sent.transient,
      callbackText: res.changed ? 'Notifications stopped.' : 'Already stopped.',
    };
  }

  async function handleStatusAction(params: {
    telegramUserId: string;
    chatId: string;
    globalNotificationsEnabled: boolean;
    runner: QueryRunner;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const account = await findActiveTelegramAccountByUserId(params.telegramUserId, params.runner);
    if (!account || String(account.telegram_chat_id) !== params.chatId) {
      const sent = await sendSafeReply({ chatId: params.chatId, text: getUnlinkedHelpText() });
      return { transient: sent.transient, callbackText: 'Account not linked.' };
    }
    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: formatAccountStatusText(account, params.globalNotificationsEnabled),
      replyMarkup: buildAccountActionsKeyboard(account),
    });
    return { transient: sent.transient, callbackText: 'Status updated.' };
  }

  async function handleUnlinkAskAction(params: {
    telegramUserId: string;
    chatId: string;
    expectedAccountId?: number;
    runner: QueryRunner;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const account = await findActiveTelegramAccountByUserId(params.telegramUserId, params.runner);
    if (!account || String(account.telegram_chat_id) !== params.chatId) {
      const sent = await sendSafeReply({ chatId: params.chatId, text: getUnlinkedHelpText() });
      return { transient: sent.transient, callbackText: 'Account not linked.' };
    }
    if (params.expectedAccountId !== undefined && account.id !== params.expectedAccountId) {
      const sent = await sendSafeReply({
        chatId: params.chatId,
        text: 'That unlink request is no longer valid. Send /status to view current options.',
      });
      return { transient: sent.transient, callbackText: 'Stale action rejected.' };
    }
    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: [
        '<b>Confirm Account Unlink</b>',
        '',
        'Are you sure you want to unlink this Telegram account from your Downline Leader profile?',
        'Re-linking later will require a new verification link from the administrator.',
      ].join('\n'),
      replyMarkup: buildUnlinkConfirmKeyboard(account.id),
    });
    return { transient: sent.transient, callbackText: 'Please confirm unlink.' };
  }

  async function handleUnlinkConfirmAction(params: {
    identity: TrustedTelegramIdentityContext;
    chatId: string;
    accountId: number;
    verificationDeps: TelegramVerificationDeps;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const res = await unlinkDlTelegramAccountByIdentity(
      {
        telegramContext: params.identity,
        expectedAccountId: params.accountId,
        reasonCode: 'DL_BOT_UNLINK_CONFIRMED',
      },
      params.verificationDeps
    );
    if (!res.ok) {
      const sent = await sendSafeReply({
        chatId: params.chatId,
        text:
          res.code === 'ACCOUNT_NOT_FOUND'
            ? getUnlinkedHelpText()
            : 'That unlink request is invalid or expired. Send /status to view current options.',
      });
      return { transient: sent.transient, callbackText: 'Unlink rejected.' };
    }
    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: '<b>Account Unlinked</b>\n\nThis Telegram account has been unlinked and notifications are disabled. Contact your administrator if you need a fresh verification link later.',
    });
    return { transient: sent.transient, callbackText: 'Account unlinked.' };
  }

  async function handleReactivateAction(params: {
    identity: TrustedTelegramIdentityContext;
    chatId: string;
    expectedAccountId?: number;
    verificationDeps: TelegramVerificationDeps;
  }): Promise<{ transient: boolean; callbackText: string }> {
    const res = await reactivateDlTelegramAccountByIdentity(
      {
        telegramContext: params.identity,
        expectedAccountId: params.expectedAccountId,
        reasonCode: 'DL_BOT_REACTIVATE',
      },
      params.verificationDeps
    );
    if (!res.ok) {
      const msg =
        res.code === 'ACCOUNT_NOT_FOUND'
          ? getUnlinkedHelpText()
          : res.code === 'INVALID_STATE'
            ? 'Your account is already active. Send /status to view your notification preference.'
            : 'Unable to reactivate this account. Send /status to check current state.';
      const sent = await sendSafeReply({ chatId: params.chatId, text: msg });
      return { transient: sent.transient, callbackText: 'Cannot reactivate.' };
    }

    const optOutNote = res.account.optedOut
      ? ' Your previous opt-out preference has been preserved.'
      : '';
    const sent = await sendSafeReply({
      chatId: params.chatId,
      text: `<b>Account Reactivated</b>\n\nYour account binding is active again.${optOutNote} Notifications remain <b>disabled</b> until you explicitly tap <b>Enable Notifications</b> or send /enable.`,
      replyMarkup: buildAccountActionsKeyboard({
        id: res.account.id,
        status: res.account.status,
        notifications_enabled: res.account.notificationsEnabled,
        opted_out: res.account.optedOut,
      }),
    });
    return { transient: sent.transient, callbackText: 'Account reactivated.' };
  }

  return async (req: Request, res: Response): Promise<void> => {
    const env = getEnv();
    const cfg = validateTelegramConfig(env);
    const configuredSecret = (env.TELEGRAM_WEBHOOK_SECRET || '').trim();

    // Fail closed if webhook secret configuration is missing or invalid.
    if (
      !configuredSecret ||
      !cfg.webhookSecretConfigured ||
      cfg.errors.some((e) => e.includes('TELEGRAM_WEBHOOK_SECRET'))
    ) {
      res.status(503).json({
        ok: false,
        error: 'Telegram webhook authentication is not configured.',
      });
      return;
    }

    const providedSecret = firstHeaderValue(req.headers['x-telegram-bot-api-secret-token']);
    if (!verifyTelegramWebhookSecret(configuredSecret, providedSecret)) {
      res.status(401).json({
        ok: false,
        error: 'Unauthorized Telegram webhook request.',
      });
      return;
    }

    const parsedBody = parseTelegramUpdateBody(req);
    if (!parsedBody.ok) {
      res.status(400).json({ ok: false, error: 'Malformed Telegram update payload.' });
      return;
    }

    const update = parsedBody.update;
    const updateId = parseUpdateId(update.update_id);
    if (!updateId) {
      res.status(400).json({ ok: false, error: 'Missing or invalid update_id.' });
      return;
    }

    const eventType = update.callback_query
      ? 'callback_query'
      : update.message
        ? 'message'
        : 'unsupported';

    const runner = deps.runner ?? getPool();
    // Never persist raw verification tokens or message contents in webhook_events.
    const claim = await claimEvent(
      {
        provider: 'telegram',
        deliveryId: updateId,
        eventType,
        recoveryPayload: undefined,
      },
      runner
    );

    if (!claim.claimed) {
      if (claim.existingStatus === 'processing') {
        // Concurrent/in-flight processing: return 503 so Telegram retries if first attempt dies.
        res.status(503).json({
          ok: false,
          duplicate: true,
          status: 'processing',
          error: 'Update is currently being processed.',
        });
        return;
      }
      res.status(200).json({
        ok: true,
        duplicate: true,
        status: claim.existingStatus,
      });
      return;
    }

    const verificationDeps: TelegramVerificationDeps = {
      runner,
      env,
      ...deps.verificationDeps,
    };

    try {
      if (eventType === 'unsupported') {
        await updateEventStatus(
          claim.id,
          { status: 'ignored', errorDetails: 'unsupported_update_type', clearRecoveryPayload: true },
          runner
        );
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      if (eventType === 'message' && update.message) {
        const msg = update.message;
        const identity = buildIdentityContextFromMessage(msg, updateId);
        const ctxCheck = validateTrustedTelegramContext(identity);
        if (!ctxCheck.ok || !identity) {
          await updateEventStatus(
            claim.id,
            {
              status: 'ignored',
              errorDetails: ctxCheck.ok ? 'missing_identity' : ctxCheck.reasonCode,
              clearRecoveryPayload: true,
            },
            runner
          );
          res.status(200).json({ ok: true, ignored: true });
          return;
        }

        const { telegramUserId, telegramChatId, telegramUsername } = ctxCheck;
        await refreshTelegramUsernameMetadata(telegramUserId, telegramUsername, runner).catch(() => {});

        const parsedCmd = parseCommand(msg.text);
        let outcome: { transient: boolean } = { transient: false };

        if (!parsedCmd) {
          const account = await findActiveTelegramAccountByUserId(telegramUserId, runner);
          outcome = await sendSafeReply({
            chatId: telegramChatId,
            text: account ? getHelpText() : getUnlinkedHelpText(),
            replyMarkup:
              account && String(account.telegram_chat_id) === telegramChatId
                ? buildAccountActionsKeyboard(account)
                : undefined,
          });
        } else if (parsedCmd.command === 'start') {
          if (parsedCmd.argument) {
            const verifyRes = await consumeVerificationToken(
              { token: parsedCmd.argument, telegramContext: identity },
              verificationDeps
            );
            if (verifyRes.ok) {
              outcome = await sendSafeReply({
                chatId: telegramChatId,
                text: [
                  '<b>Verification Successful</b>',
                  '',
                  'Your private Telegram chat is now linked to your Wellness &amp; Business Briefing Downline Leader account.',
                  '',
                  'For your privacy and control, notifications are <b>disabled by default</b>.',
                  'Tap <b>Enable Notifications</b> below (or send /enable) to opt in.',
                ].join('\n'),
                replyMarkup: buildAccountActionsKeyboard({
                  id: verifyRes.account.id,
                  status: verifyRes.account.status,
                  notifications_enabled: false,
                  opted_out: false,
                }),
              });
            } else {
              const safeMsg =
                verifyRes.code === 'RATE_LIMITED'
                  ? PUBLIC_RATE_LIMIT_ERROR
                  : verifyRes.code === 'NON_PRIVATE_CHAT'
                    ? PUBLIC_PRIVATE_CHAT_ERROR
                    : PUBLIC_VERIFICATION_ERROR;
              outcome = await sendSafeReply({
                chatId: telegramChatId,
                text: `${safeMsg} Please request a new link from your administrator if needed.`,
              });
            }
          } else {
            const existingAcct = await findActiveTelegramAccountByUserId(telegramUserId, runner);
            if (existingAcct && String(existingAcct.telegram_chat_id) === telegramChatId) {
              outcome = await sendSafeReply({
                chatId: telegramChatId,
                text: formatAccountStatusText(existingAcct, cfg.notificationsEnabled),
                replyMarkup: buildAccountActionsKeyboard(existingAcct),
              });
            } else {
              outcome = await sendSafeReply({
                chatId: telegramChatId,
                text: getUnlinkedHelpText(),
              });
            }
          }
        } else if (parsedCmd.command === 'enable') {
          outcome = await handleEnableAction({
            identity,
            chatId: telegramChatId,
            globalNotificationsEnabled: cfg.notificationsEnabled,
            verificationDeps,
          });
        } else if (parsedCmd.command === 'stop') {
          outcome = await handleStopAction({
            identity,
            chatId: telegramChatId,
            verificationDeps,
          });
        } else if (parsedCmd.command === 'status') {
          outcome = await handleStatusAction({
            telegramUserId,
            chatId: telegramChatId,
            globalNotificationsEnabled: cfg.notificationsEnabled,
            runner,
          });
        } else if (parsedCmd.command === 'unlink') {
          outcome = await handleUnlinkAskAction({
            telegramUserId,
            chatId: telegramChatId,
            runner,
          });
        } else if (parsedCmd.command === 'reactivate') {
          outcome = await handleReactivateAction({
            identity,
            chatId: telegramChatId,
            verificationDeps,
          });
        } else {
          const existingAcct = await findActiveTelegramAccountByUserId(telegramUserId, runner);
          outcome = await sendSafeReply({
            chatId: telegramChatId,
            text: getHelpText(),
            replyMarkup:
              existingAcct && String(existingAcct.telegram_chat_id) === telegramChatId
                ? buildAccountActionsKeyboard(existingAcct)
                : undefined,
          });
        }

        if (outcome.transient) {
          await updateEventStatus(
            claim.id,
            { status: 'failed', errorDetails: 'transient_reply_failure', clearRecoveryPayload: true },
            runner
          );
          res.status(500).json({ ok: false, error: 'Transient error sending bot response.' });
          return;
        }

        await updateEventStatus(
          claim.id,
          { status: 'processed', clearRecoveryPayload: true },
          runner
        );
        res.status(200).json({ ok: true });
        return;
      }

      if (eventType === 'callback_query' && update.callback_query) {
        const cb = update.callback_query;
        const cbId = typeof cb.id === 'string' ? cb.id.trim() : '';
        const identity = buildIdentityContextFromCallback(cb, updateId);
        const ctxCheck = validateTrustedTelegramContext(identity);
        if (!ctxCheck.ok || !identity) {
          if (cbId) {
            await client
              .answerCallbackQuery({
                callbackQueryId: cbId,
                text: 'This action is only available in a private chat.',
                showAlert: true,
              })
              .catch(() => {});
          }
          await updateEventStatus(
            claim.id,
            {
              status: 'ignored',
              errorDetails: ctxCheck.ok ? 'missing_identity' : ctxCheck.reasonCode,
              clearRecoveryPayload: true,
            },
            runner
          );
          res.status(200).json({ ok: true, ignored: true });
          return;
        }

        const { telegramUserId, telegramChatId, telegramUsername } = ctxCheck;
        await refreshTelegramUsernameMetadata(telegramUserId, telegramUsername, runner).catch(() => {});

        const action = parseTelegramCallbackData(cb.data);
        let outcome: { transient: boolean; callbackText: string };

        switch (action.kind) {
          case 'enable':
            outcome = await handleEnableAction({
              identity,
              chatId: telegramChatId,
              expectedAccountId: action.accountId,
              globalNotificationsEnabled: cfg.notificationsEnabled,
              verificationDeps,
            });
            break;
          case 'stop':
            outcome = await handleStopAction({
              identity,
              chatId: telegramChatId,
              expectedAccountId: action.accountId,
              verificationDeps,
            });
            break;
          case 'status':
            outcome = await handleStatusAction({
              telegramUserId,
              chatId: telegramChatId,
              globalNotificationsEnabled: cfg.notificationsEnabled,
              runner,
            });
            break;
          case 'unlink_ask':
            outcome = await handleUnlinkAskAction({
              telegramUserId,
              chatId: telegramChatId,
              expectedAccountId: action.accountId,
              runner,
            });
            break;
          case 'unlink_confirm':
            outcome = await handleUnlinkConfirmAction({
              identity,
              chatId: telegramChatId,
              accountId: action.accountId,
              verificationDeps,
            });
            break;
          case 'unlink_cancel': {
            const sent = await sendSafeReply({
              chatId: telegramChatId,
              text: 'Unlink cancelled. No changes were made to your account.',
            });
            outcome = { transient: sent.transient, callbackText: 'Unlink cancelled.' };
            break;
          }
          case 'reactivate':
            outcome = await handleReactivateAction({
              identity,
              chatId: telegramChatId,
              expectedAccountId: action.accountId,
              verificationDeps,
            });
            break;
          case 'invalid':
          default:
            outcome = { transient: false, callbackText: 'Unsupported or expired action.' };
            break;
        }

        if (cbId) {
          await client
            .answerCallbackQuery({
              callbackQueryId: cbId,
              text: outcome.callbackText,
            })
            .catch(() => {});
        }

        if (outcome.transient) {
          await updateEventStatus(
            claim.id,
            { status: 'failed', errorDetails: 'transient_reply_failure', clearRecoveryPayload: true },
            runner
          );
          res.status(500).json({ ok: false, error: 'Transient error sending callback response.' });
          return;
        }

        await updateEventStatus(
          claim.id,
          { status: 'processed', clearRecoveryPayload: true },
          runner
        );
        res.status(200).json({ ok: true });
        return;
      }

      await updateEventStatus(
        claim.id,
        { status: 'ignored', errorDetails: 'unhandled_update', clearRecoveryPayload: true },
        runner
      );
      res.status(200).json({ ok: true, ignored: true });
    } catch (err) {
      const safeErr = redactTelegramSecrets((err as Error).message || 'telegram_webhook_error', env);
      console.error('[Telegram Webhook] Processing failed:', safeErr);
      await updateEventStatus(
        claim.id,
        { status: 'failed', errorDetails: safeErr, clearRecoveryPayload: true },
        runner
      ).catch(() => {});
      res.status(500).json({ ok: false, error: 'Failed to process Telegram update.' });
    }
  };
}
