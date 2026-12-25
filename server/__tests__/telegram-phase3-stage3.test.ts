import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { DownlineRecord, QueryRunner, WhatsAppMessageLogEntry } from '../db.ts';
import { DOWNLINE_TELEGRAM_WORKFLOWS } from '../dlTelegramWorkflows.ts';
import { REQUIRED_LEAD_WHATSAPP_WORKFLOWS } from '../leadWhatsAppWorkflows.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import {
  executeClaimedOutboundJob,
  finalizeOutboundJobFromResult,
  inspectBlockedTelegramJobs,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { isDownlineTelegramEligible } from '../notificationScheduler.ts';
import {
  createTelegramBotClient,
  createTelegramNotificationService,
  escapeTelegramHtml,
  formatDownlineTelegramMessage,
  getTelegramProviderAvailability,
  isDownlineTelegramAccountEligible,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from '../telegram.ts';
import {
  type DlTelegramAccountRecord,
  type DlTelegramAuditEventRecord,
  type DlTelegramTokenRecord,
  issueVerificationToken,
} from '../telegramVerification.ts';
import {
  createTelegramWebhookHandler,
  parseTelegramCallbackData,
  verifyTelegramWebhookSecret,
} from '../telegramWebhook.ts';

const TEST_ENV_DISABLED: Record<string, string> = {
  TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij',
  TELEGRAM_WEBHOOK_SECRET: 'Stage3WebhookSecret_0123456789_xyz',
  TELEGRAM_BOT_USERNAME: 'CrestlineStage3Bot',
  TELEGRAM_VERIFICATION_TTL_MINUTES: '1440',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

const TEST_ENV_ENABLED: Record<string, string> = {
  ...TEST_ENV_DISABLED,
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
};

function makeDownline(overrides: Partial<DownlineRecord> = {}): DownlineRecord {
  return {
    id: 1,
    slot_number: 1,
    sponsor_code: 'DL01',
    member_id: '910000000001',
    member_name: 'Leader One',
    whatsapp_phone: '919800000001',
    city: 'Mumbai',
    is_active: true,
    leads_assigned_count: 0,
    updated_at: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeMockRes() {
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    setHeader() {
      return this;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

function makeMockReq(params: {
  headers?: Record<string, string>;
  body?: unknown;
}): Request {
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }
  return {
    headers: normalizedHeaders,
    body: params.body,
  } as unknown as Request;
}

interface MockAttempt {
  rate_key: string;
  telegram_user_id: string | null;
  telegram_chat_id: string | null;
  success: boolean;
  attempted_at: string;
}

function createStage3MockDb(initialDownlines: DownlineRecord[]) {
  const downlines = initialDownlines.map((d) => ({ ...d }));
  const tokens: DlTelegramTokenRecord[] = [];
  const accounts: DlTelegramAccountRecord[] = [];
  const auditEvents: DlTelegramAuditEventRecord[] = [];
  const attempts: MockAttempt[] = [];
  const webhookEvents: Array<{
    id: number;
    provider: string;
    delivery_id: string;
    event_type: string;
    status: string;
    recovery_payload: unknown;
    error_details: string | null;
  }> = [];
  let nextTokenId = 1;
  let nextAccountId = 1;
  let nextAuditId = 1;
  let nextWebhookEventId = 1;

  const runner: QueryRunner = {
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (/^SELECT pg_advisory_xact_lock/i.test(sql)) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as T[], rowCount: 1 };
      }

      if (/^SELECT \* FROM downlines WHERE id = \$1/i.test(sql)) {
        const dl = downlines.find((d) => d.id === Number(params[0]));
        return { rows: (dl ? [{ ...dl }] : []) as T[], rowCount: dl ? 1 : 0 };
      }

      if (/^SELECT id, sponsor_code, is_active FROM downlines WHERE id = \$1/i.test(sql)) {
        const dl = downlines.find((d) => d.id === Number(params[0]));
        return { rows: (dl ? [{ id: dl.id, sponsor_code: dl.sponsor_code, is_active: dl.is_active }] : []) as T[], rowCount: dl ? 1 : 0 };
      }

      if (/^SELECT id, is_active FROM downlines WHERE id = \$1/i.test(sql)) {
        const dl = downlines.find((d) => d.id === Number(params[0]));
        return { rows: (dl ? [{ id: dl.id, is_active: dl.is_active }] : []) as T[], rowCount: dl ? 1 : 0 };
      }

      if (/^SELECT id, status FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = accounts.find((a) => a.downline_id === Number(params[0]) && a.status !== 'unbound');
        return { rows: (acct ? [{ id: acct.id, status: acct.status }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT id FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = accounts.find((a) => a.downline_id === Number(params[0]) && a.status !== 'unbound');
        return { rows: (acct ? [{ id: acct.id }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT id, downline_id FROM dl_telegram_accounts WHERE \(telegram_user_id = \$1 OR telegram_chat_id = \$2\)/i.test(sql)) {
        const acct = accounts.find(
          (a) =>
            a.status !== 'unbound' &&
            (String(a.telegram_user_id) === String(params[0]) || String(a.telegram_chat_id) === String(params[1]))
        );
        return { rows: (acct ? [{ id: acct.id, downline_id: acct.downline_id }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT \* FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = accounts.find((a) => a.downline_id === Number(params[0]) && a.status !== 'unbound');
        return { rows: (acct ? [{ ...acct }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT \* FROM dl_telegram_accounts WHERE telegram_user_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = accounts.find((a) => String(a.telegram_user_id) === String(params[0]) && a.status !== 'unbound');
        return { rows: (acct ? [{ ...acct }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^UPDATE dl_telegram_verification_tokens SET revoked_at/i.test(sql)) {
        const revoked: Array<{ id: number }> = [];
        for (const t of tokens) {
          if (t.downline_id === Number(params[0]) && !t.used_at && !t.revoked_at) {
            t.revoked_at = String(params[1]);
            t.revoke_reason = 'superseded';
            revoked.push({ id: t.id });
          }
        }
        return { rows: revoked as T[], rowCount: revoked.length };
      }

      if (/^INSERT INTO dl_telegram_verification_tokens/i.test(sql)) {
        const row: DlTelegramTokenRecord = {
          id: nextTokenId++,
          downline_id: Number(params[0]),
          token_hash: String(params[1]),
          code_hint: String(params[2]),
          created_by: String(params[3]),
          delivery_channel: String(params[4]),
          expires_at: String(params[5]),
          used_at: null,
          consumed_by_telegram_user_id: null,
          revoked_at: null,
          revoke_reason: null,
          metadata: JSON.parse(String(params[6])),
          created_at: String(params[7]),
        };
        tokens.push(row);
        return { rows: [{ id: row.id }] as T[], rowCount: 1 };
      }

      if (/^SELECT id, downline_id FROM dl_telegram_verification_tokens WHERE token_hash = \$1/i.test(sql)) {
        const t = tokens.find((x) => x.token_hash === String(params[0]));
        return { rows: (t ? [{ id: t.id, downline_id: t.downline_id }] : []) as T[], rowCount: t ? 1 : 0 };
      }

      if (/^SELECT \* FROM dl_telegram_verification_tokens WHERE id = \$1 AND token_hash = \$2/i.test(sql)) {
        const t = tokens.find((x) => x.id === Number(params[0]) && x.token_hash === String(params[1]));
        return { rows: (t ? [{ ...t }] : []) as T[], rowCount: t ? 1 : 0 };
      }

      if (/^UPDATE dl_telegram_verification_tokens SET used_at = \$2/i.test(sql)) {
        const t = tokens.find(
          (x) =>
            x.id === Number(params[0]) &&
            !x.used_at &&
            !x.revoked_at &&
            new Date(x.expires_at).getTime() > new Date(String(params[1])).getTime()
        );
        if (!t) return { rows: [] as T[], rowCount: 0 };
        t.used_at = String(params[1]);
        t.consumed_by_telegram_user_id = String(params[2]);
        return { rows: [{ id: t.id }] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_accounts/i.test(sql)) {
        const acct: DlTelegramAccountRecord = {
          id: nextAccountId++,
          downline_id: Number(params[0]),
          telegram_user_id: String(params[1]),
          telegram_chat_id: String(params[2]),
          telegram_username: (params[3] as string | null) ?? null,
          status: 'active',
          notifications_enabled: false,
          opted_out: false,
          opted_out_at: null,
          opt_out_reason: null,
          verified_at: String(params[4]),
          verification_token_id: Number(params[5]),
          reactivated_at: null,
          unbound_at: null,
          created_at: String(params[4]),
          updated_at: String(params[4]),
        };
        accounts.push(acct);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET telegram_username = \$2/i.test(sql)) {
        const acct = accounts.find((a) => String(a.telegram_user_id) === String(params[0]) && a.status !== 'unbound');
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.telegram_username = (params[1] as string | null) ?? null;
        return { rows: [{ id: acct.id }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET notifications_enabled = TRUE, opted_out = FALSE/i.test(sql)) {
        const acct = accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.notifications_enabled = true;
        acct.opted_out = false;
        acct.opted_out_at = null;
        acct.opt_out_reason = null;
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET notifications_enabled = FALSE, opted_out = TRUE/i.test(sql)) {
        const acct = accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.notifications_enabled = false;
        acct.opted_out = true;
        acct.opted_out_at = String(params[1]);
        acct.opt_out_reason = String(params[2]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET status = 'unbound'/i.test(sql)) {
        const acct = accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.status = 'unbound';
        acct.notifications_enabled = false;
        acct.unbound_at = String(params[1]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET status = 'active', notifications_enabled = FALSE, reactivated_at/i.test(sql)) {
        const acct = accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.status = 'active';
        acct.notifications_enabled = false;
        acct.reactivated_at = String(params[1]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET status = 'blocked', notifications_enabled = FALSE/i.test(sql)) {
        const acct = accounts.find((a) => a.id === Number(params[0]) && a.status === 'active');
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.status = 'blocked';
        acct.notifications_enabled = false;
        return { rows: [{ id: acct.id }] as T[], rowCount: 1 };
      }

      if (/^SELECT COUNT\(\*\)::text AS attempt_count FROM dl_telegram_verification_attempts/i.test(sql)) {
        const windowStartMs = new Date(String(params[1])).getTime();
        const cnt = attempts.filter(
          (a) =>
            a.rate_key === String(params[0]) &&
            !a.success &&
            new Date(a.attempted_at).getTime() >= windowStartMs
        ).length;
        return { rows: [{ attempt_count: String(cnt) }] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_verification_attempts/i.test(sql)) {
        attempts.push({
          rate_key: String(params[0]),
          telegram_user_id: String(params[1]),
          telegram_chat_id: String(params[2]),
          success: Boolean(params[3]),
          attempted_at: String(params[4]),
        });
        return { rows: [] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_audit_events/i.test(sql)) {
        auditEvents.push({
          id: nextAuditId++,
          downline_id: (params[0] as number | null) ?? null,
          telegram_account_id: (params[1] as number | null) ?? null,
          verification_token_id: (params[2] as number | null) ?? null,
          telegram_user_id: (params[3] as string | null) ?? null,
          telegram_chat_id: (params[4] as string | null) ?? null,
          event_type: String(params[5]) as DlTelegramAuditEventRecord['event_type'],
          actor: String(params[6]) as DlTelegramAuditEventRecord['actor'],
          reason_code: (params[7] as string | null) ?? null,
          telegram_update_id: (params[8] as string | null) ?? null,
          details: JSON.parse(String(params[9])),
          created_at: new Date().toISOString(),
        });
        return { rows: [] as T[], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in Stage 3 mock DB: ${sql}`);
    },
  };

  const withTransaction = async <T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> => fn(runner);

  const claimEvent = async (input: {
    provider: string;
    deliveryId: string;
    eventType: string;
    recoveryPayload?: unknown;
  }) => {
    const existing = webhookEvents.find(
      (e) => e.provider === input.provider && e.delivery_id === input.deliveryId
    );
    if (!existing) {
      const row = {
        id: nextWebhookEventId++,
        provider: input.provider,
        delivery_id: input.deliveryId,
        event_type: input.eventType,
        status: 'processing',
        recovery_payload: input.recoveryPayload ?? null,
        error_details: null,
      };
      webhookEvents.push(row);
      return { claimed: true as const, id: row.id };
    }
    if (existing.status === 'failed') {
      existing.status = 'processing';
      return { claimed: true as const, id: existing.id };
    }
    return { claimed: false as const, existingStatus: existing.status };
  };

  const updateEventStatus = async (
    id: number,
    updates: { status: string; errorDetails?: string | null; clearRecoveryPayload?: boolean }
  ) => {
    const row = webhookEvents.find((e) => e.id === id);
    if (!row) return;
    row.status = updates.status;
    row.error_details = updates.errorDetails ?? null;
    if (updates.clearRecoveryPayload) row.recovery_payload = null;
  };

  return {
    downlines,
    tokens,
    accounts,
    auditEvents,
    attempts,
    webhookEvents,
    runner,
    withTransaction,
    claimEvent,
    updateEventStatus,
  };
}

function createFakeTelegramClient() {
  const sentMessages: Array<{
    chatId: string | number;
    text: string;
    parseMode?: 'HTML';
    replyMarkup?: unknown;
  }> = [];
  const callbackAnswers: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];
  let nextSendError: null | {
    kind: 'transient' | 'permanent' | 'bot_blocked' | 'rate_limit' | 'uncertain_timeout';
    retryable: boolean;
    errorCode: string;
    errorMessage: string;
    retryAfterSeconds?: number | null;
    httpStatus?: number | null;
    botBlocked?: boolean;
  } = null;

  return {
    sentMessages,
    callbackAnswers,
    setNextSendError(err: typeof nextSendError) {
      nextSendError = err;
    },
    async sendMessage(input: {
      chatId: string | number;
      text: string;
      parseMode?: 'HTML';
      replyMarkup?: unknown;
      disableWebPagePreview?: boolean;
    }) {
      sentMessages.push({
        chatId: input.chatId,
        text: input.text,
        parseMode: input.parseMode,
        replyMarkup: input.replyMarkup,
      });
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = null;
        return {
          ok: false as const,
          kind: err.kind,
          retryable: err.retryable,
          reconciliationRequired: err.kind === 'uncertain_timeout',
          httpStatus: err.httpStatus ?? null,
          errorCode: err.errorCode,
          errorMessage: err.errorMessage,
          errorCategory: 'server_error' as const,
          retryAfterSeconds: err.retryAfterSeconds ?? null,
          botBlocked: Boolean(err.botBlocked),
        };
      }
      return {
        ok: true as const,
        httpStatus: 200,
        result: {
          message_id: 9000 + sentMessages.length,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(input.chatId), type: 'private' },
        },
      };
    },
    async answerCallbackQuery(input: {
      callbackQueryId: string;
      text?: string;
      showAlert?: boolean;
    }) {
      callbackAnswers.push(input);
      return { ok: true as const, httpStatus: 200, result: true };
    },
  };
}

describe('Telegram Phase 3 Stage 3: Bot Client & Error Classification', () => {
  it('redacts bot tokens from errors, handles HTTP 429 retry_after, bot-blocked 403, and timeouts safely', async () => {
    const token = TEST_ENV_DISABLED.TELEGRAM_BOT_TOKEN;

    // 1. 429 rate limit with retry_after
    const rateLimitedClient = createTelegramBotClient({
      getEnv: () => TEST_ENV_ENABLED,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: `Too Many Requests for ${token}`,
            parameters: { retry_after: 42 },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    const rlRes = await rateLimitedClient.sendMessage({ chatId: '123456', text: 'hello' });
    assert.equal(rlRes.ok, false);
    if (!rlRes.ok) {
      assert.equal(rlRes.kind, 'rate_limit');
      assert.equal(rlRes.retryable, true);
      assert.equal(rlRes.retryAfterSeconds, 42);
      assert.equal(rlRes.errorMessage.includes(token), false);
    }

    // 2. 403 bot blocked
    const blockedClient = createTelegramBotClient({
      getEnv: () => TEST_ENV_ENABLED,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    const blkRes = await blockedClient.sendMessage({ chatId: '123456', text: 'hello' });
    assert.equal(blkRes.ok, false);
    if (!blkRes.ok) {
      assert.equal(blkRes.kind, 'bot_blocked');
      assert.equal(blkRes.botBlocked, true);
      assert.equal(blkRes.retryable, false);
    }

    // 3. Timeout -> uncertain_timeout (never blind retry)
    const timeoutClient = createTelegramBotClient({
      getEnv: () => TEST_ENV_ENABLED,
      fetchImpl: async () => {
        const e = new Error(`request timed out to https://api.telegram.org/bot${token}/sendMessage`);
        e.name = 'AbortError';
        throw e;
      },
    });
    const toRes = await timeoutClient.sendMessage({ chatId: '123456', text: 'hello' });
    assert.equal(toRes.ok, false);
    if (!toRes.ok) {
      assert.equal(toRes.kind, 'uncertain_timeout');
      assert.equal(toRes.retryable, false);
      assert.equal(toRes.reconciliationRequired, true);
      assert.equal(toRes.errorMessage.includes(token), false);
    }

    // 4. setWebhook rejects non-HTTPS URLs
    const webhookRes = await rateLimitedClient.setWebhook({
      url: 'http://insecure.example.com/api/webhooks/telegram',
      secretToken: TEST_ENV_ENABLED.TELEGRAM_WEBHOOK_SECRET,
    });
    assert.equal(webhookRes.ok, false);
    if (!webhookRes.ok) {
      assert.equal(webhookRes.errorCode, 'TELEGRAM_INVALID_WEBHOOK_URL');
    }

    // 5. Rejects non-positive / group chat IDs
    const grpRes = await rateLimitedClient.sendMessage({ chatId: '-1001234567890', text: 'nope' });
    assert.equal(grpRes.ok, false);
    if (!grpRes.ok) {
      assert.equal(grpRes.errorCode, 'TELEGRAM_INVALID_CHAT_ID');
    }
  });

  it('formats all three DL workflows safely with HTML escaping and length clamping', () => {
    const leadAlert = formatDownlineTelegramMessage('downline_lead_alert', {
      leadName: '<script>alert("x")</script> Aarav',
      age: 29,
      location: 'Mumbai & Pune',
    });
    assert.equal(leadAlert.parseMode, 'HTML');
    assert.equal(leadAlert.text.includes('<script>'), false);
    assert.ok(leadAlert.text.includes(escapeTelegramHtml('<script>alert("x")</script>')));
    assert.ok(leadAlert.text.includes('Mumbai &amp; Pune'));

    const bookingMsg = formatDownlineTelegramMessage('crestline_booking_confirmation_dl', {
      participantName: 'Priya <b>Shah</b>',
      participantMobile: '+919876543210',
      participantEmail: 'priya@example.com',
      eventName: 'Personal 1-on-1 Call',
      eventDateTime: 'Sun, 20 Dec 2026, 7:00 PM IST',
      bookingRef: 'CAL-123',
    });
    assert.equal(bookingMsg.text.includes('<b>Shah</b>'), false);
    assert.ok(bookingMsg.text.includes('CAL-123'));
    assert.ok(bookingMsg.text.includes('+919876543210'));

    const reminderMsg = formatDownlineTelegramMessage('crestline_reminder_final_dl', {
      eventDate: 'Sun, 20 Dec 2026',
      eventTime: '7:00 PM IST',
      participantCount: 4,
      joinUrl: 'https://webinar.gg/room/abc123',
    });
    assert.ok(reminderMsg.text.includes('Confirmed Participants:</b> 4'));
    assert.ok(reminderMsg.replyMarkup);
    assert.equal(reminderMsg.replyMarkup!.inline_keyboard[0][0].url, 'https://webinar.gg/room/abc123');

    // Javascript URLs are stripped and never turned into buttons
    const badUrlReminder = formatDownlineTelegramMessage('crestline_reminder_final_dl', {
      eventDate: 'Sun, 20 Dec 2026',
      eventTime: '7:00 PM IST',
      participantCount: 1,
      joinUrl: 'javascript:alert(1)',
    });
    assert.equal(badUrlReminder.replyMarkup, undefined);

    // Oversized text clamped to Telegram 4096-character limit
    const huge = formatDownlineTelegramMessage('downline_lead_alert', {
      leadName: 'A'.repeat(6000),
      age: 30,
      location: 'Delhi',
    });
    assert.ok(huge.text.length <= TELEGRAM_MAX_MESSAGE_LENGTH);
  });
});

describe('Telegram Phase 3 Stage 3: Webhook Auth, Deduplication & Bot Commands', () => {
  it('fails closed when secret config missing/invalid, rejects wrong secret, and handles malformed updates', async () => {
    const db = createStage3MockDb([makeDownline()]);
    const client = createFakeTelegramClient();

    // Missing secret -> 503
    const unconfigured = createTelegramWebhookHandler({
      getEnv: () => ({}),
      client,
      runner: db.runner,
      claimEvent: db.claimEvent,
      updateEventStatus: db.updateEventStatus,
    });
    const r1 = makeMockRes();
    await unconfigured(makeMockReq({ body: { update_id: 1 } }), r1.res);
    assert.equal(r1.getStatus(), 503);

    // Configured handler
    const handler = createTelegramWebhookHandler({
      getEnv: () => TEST_ENV_DISABLED,
      client,
      runner: db.runner,
      verificationDeps: { runner: db.runner, withTransaction: db.withTransaction, env: TEST_ENV_DISABLED },
      claimEvent: db.claimEvent,
      updateEventStatus: db.updateEventStatus,
    });

    // Missing header -> 401
    const r2 = makeMockRes();
    await handler(makeMockReq({ body: { update_id: 1 } }), r2.res);
    assert.equal(r2.getStatus(), 401);

    // Wrong header -> 401
    const r3 = makeMockRes();
    await handler(
      makeMockReq({
        headers: { 'x-telegram-bot-api-secret-token': 'WrongSecret_1234567890_abcdef' },
        body: { update_id: 1 },
      }),
      r3.res
    );
    assert.equal(r3.getStatus(), 401);
    assert.equal(verifyTelegramWebhookSecret(TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET, 'nope'), false);

    // Malformed body -> 400
    const r4 = makeMockRes();
    await handler(
      makeMockReq({
        headers: { 'x-telegram-bot-api-secret-token': TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET },
        body: Buffer.from('{not-json'),
      }),
      r4.res
    );
    assert.equal(r4.getStatus(), 400);

    // Unsupported update type -> 200 ignored
    const r5 = makeMockRes();
    await handler(
      makeMockReq({
        headers: { 'x-telegram-bot-api-secret-token': TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET },
        body: { update_id: 100, edited_channel_post: { text: 'ignored' } },
      }),
      r5.res
    );
    assert.equal(r5.getStatus(), 200);
    assert.equal(r5.getBody().ignored, true);
  });

  it('rejects groups, supergroups, channels, bots, and mismatched IDs', async () => {
    const db = createStage3MockDb([makeDownline()]);
    const client = createFakeTelegramClient();
    const handler = createTelegramWebhookHandler({
      getEnv: () => TEST_ENV_DISABLED,
      client,
      runner: db.runner,
      verificationDeps: { runner: db.runner, withTransaction: db.withTransaction, env: TEST_ENV_DISABLED },
      claimEvent: db.claimEvent,
      updateEventStatus: db.updateEventStatus,
    });
    const authHeaders = { 'x-telegram-bot-api-secret-token': TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET };

    const invalidUpdates = [
      { update_id: 201, message: { from: { id: 111, is_bot: false }, chat: { id: -100111, type: 'supergroup' }, text: '/start' } },
      { update_id: 202, message: { from: { id: 111, is_bot: false }, chat: { id: -222, type: 'group' }, text: '/status' } },
      { update_id: 203, message: { from: { id: 111, is_bot: false }, chat: { id: -333, type: 'channel' }, text: '/help' } },
      { update_id: 204, message: { from: { id: 111, is_bot: true }, chat: { id: 111, type: 'private' }, text: '/start' } },
      { update_id: 205, message: { from: { id: 111, is_bot: false }, chat: { id: 222, type: 'private' }, text: '/start' } },
    ];

    for (const upd of invalidUpdates) {
      const r = makeMockRes();
      await handler(makeMockReq({ headers: authHeaders, body: upd }), r.res);
      assert.equal(r.getStatus(), 200);
      assert.equal(r.getBody().ignored, true);
    }
    assert.equal(client.sentMessages.length, 0);
  });

  it('completes full DL journey (/start token -> /enable -> /stop -> /unlink confirm -> /reactivate) even when outbound kill switch is false', async () => {
    const db = createStage3MockDb([makeDownline({ id: 1, sponsor_code: 'DL01' })]);
    const client = createFakeTelegramClient();
    const issued = await issueVerificationToken(
      { downlineId: 1, authorized: true, actor: 'admin' },
      { runner: db.runner, withTransaction: db.withTransaction, env: TEST_ENV_DISABLED }
    );
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    const handler = createTelegramWebhookHandler({
      getEnv: () => TEST_ENV_DISABLED, // kill switch is FALSE!
      client,
      runner: db.runner,
      verificationDeps: { runner: db.runner, withTransaction: db.withTransaction, env: TEST_ENV_DISABLED },
      claimEvent: db.claimEvent,
      updateEventStatus: db.updateEventStatus,
    });
    const headers = { 'x-telegram-bot-api-secret-token': TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET };

    // 1. /start <token> binds account and keeps notifications disabled by default
    const rStart = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 301,
          message: {
            from: { id: 777001, is_bot: false, username: 'leader_one' },
            chat: { id: 777001, type: 'private' },
            text: `/start ${issued.token}`,
          },
        },
      }),
      rStart.res
    );
    assert.equal(rStart.getStatus(), 200);
    assert.equal(db.accounts.length, 1);
    assert.equal(db.accounts[0].notifications_enabled, false);
    assert.equal(db.accounts[0].opted_out, false);
    // Raw verification token must never appear in webhook_events
    assert.equal(JSON.stringify(db.webhookEvents).includes(issued.token), false);
    assert.equal(db.webhookEvents[0].recovery_payload, null);
    assert.ok(client.sentMessages.at(-1)?.text.includes('disabled by default'));

    // 2. Duplicate delivery of update_id=301 returns 200 duplicate without re-running
    const msgCountBeforeDup = client.sentMessages.length;
    const rDup = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 301,
          message: {
            from: { id: 777001, is_bot: false },
            chat: { id: 777001, type: 'private' },
            text: `/start ${issued.token}`,
          },
        },
      }),
      rDup.res
    );
    assert.equal(rDup.getStatus(), 200);
    assert.equal(rDup.getBody().duplicate, true);
    assert.equal(client.sentMessages.length, msgCountBeforeDup);

    // 3. Reusing same token in a new update fails safely without leaking details
    const rReuse = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 302,
          message: {
            from: { id: 888002, is_bot: false },
            chat: { id: 888002, type: 'private' },
            text: `/start ${issued.token}`,
          },
        },
      }),
      rReuse.res
    );
    assert.equal(rReuse.getStatus(), 200);
    assert.equal(client.sentMessages.at(-1)?.text.includes('Invalid or expired'), true);
    assert.equal(client.sentMessages.at(-1)?.text.includes('DL01'), false);

    // 4. /enable activates notifications (preference saved even while global kill switch off)
    const rEnable = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 303,
          message: {
            from: { id: 777001, is_bot: false },
            chat: { id: 777001, type: 'private' },
            text: '/enable',
          },
        },
      }),
      rEnable.res
    );
    assert.equal(rEnable.getStatus(), 200);
    assert.equal(db.accounts[0].notifications_enabled, true);
    assert.equal(db.accounts[0].opted_out, false);

    // 5. /stop persists immediate opt-out
    const rStop = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 304,
          message: {
            from: { id: 777001, is_bot: false },
            chat: { id: 777001, type: 'private' },
            text: '/stop',
          },
        },
      }),
      rStop.res
    );
    assert.equal(rStop.getStatus(), 200);
    assert.equal(db.accounts[0].notifications_enabled, false);
    assert.equal(db.accounts[0].opted_out, true);

    // 6. Simulate account blocked, then /reactivate preserves opt-out and keeps notifications disabled
    db.accounts[0].status = 'blocked';
    const rReactivate = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 305,
          message: {
            from: { id: 777001, is_bot: false },
            chat: { id: 777001, type: 'private' },
            text: '/reactivate',
          },
        },
      }),
      rReactivate.res
    );
    assert.equal(rReactivate.getStatus(), 200);
    assert.equal(db.accounts[0].status, 'active');
    assert.equal(db.accounts[0].opted_out, true);
    assert.equal(db.accounts[0].notifications_enabled, false);

    // 7. /unlink asks confirmation and does NOT unlink yet
    const rUnlinkAsk = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 306,
          message: {
            from: { id: 777001, is_bot: false },
            chat: { id: 777001, type: 'private' },
            text: '/unlink',
          },
        },
      }),
      rUnlinkAsk.res
    );
    assert.equal(rUnlinkAsk.getStatus(), 200);
    assert.equal(db.accounts[0].status, 'active');

    // 8. Mismatched accountId callback rejected safely
    const rBadCb = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 307,
          callback_query: {
            id: 'cb_bad',
            from: { id: 777001, is_bot: false },
            message: { chat: { id: 777001, type: 'private' } },
            data: 'dl:unlink:confirm:999',
          },
        },
      }),
      rBadCb.res
    );
    assert.equal(rBadCb.getStatus(), 200);
    assert.equal(db.accounts[0].status, 'active');
    assert.equal(client.callbackAnswers.at(-1)?.callbackQueryId, 'cb_bad');

    // 9. Matching confirm callback unlinks account
    const rGoodCb = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 308,
          callback_query: {
            id: 'cb_good',
            from: { id: 777001, is_bot: false },
            message: { chat: { id: 777001, type: 'private' } },
            data: `dl:unlink:confirm:${db.accounts[0].id}`,
          },
        },
      }),
      rGoodCb.res
    );
    assert.equal(rGoodCb.getStatus(), 200);
    assert.equal(db.accounts[0].status, 'unbound');
    assert.equal(db.accounts[0].notifications_enabled, false);

    // 10. Verify callback parser allowlist rejects tampered data
    assert.equal(parseTelegramCallbackData('dl:admin:delete:1').kind, 'invalid');
    assert.equal(parseTelegramCallbackData('dl:unlink:confirm:abc').kind, 'invalid');
    assert.equal(parseTelegramCallbackData('dl:unlink:confirm:0').kind, 'invalid');
    assert.deepEqual(parseTelegramCallbackData('dl:unlink:confirm:12'), {
      kind: 'unlink_confirm',
      accountId: 12,
    });
  });

  it('returns 503 for concurrent in-flight duplicate update and 500 on transient reply failure', async () => {
    const db = createStage3MockDb([makeDownline()]);
    const client = createFakeTelegramClient();
    db.webhookEvents.push({
      id: 99,
      provider: 'telegram',
      delivery_id: '501',
      event_type: 'message',
      status: 'processing',
      recovery_payload: null,
      error_details: null,
    });

    const handler = createTelegramWebhookHandler({
      getEnv: () => TEST_ENV_DISABLED,
      client,
      runner: db.runner,
      claimEvent: db.claimEvent,
      updateEventStatus: db.updateEventStatus,
    });
    const headers = { 'x-telegram-bot-api-secret-token': TEST_ENV_DISABLED.TELEGRAM_WEBHOOK_SECRET };

    const rConcurrent = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 501,
          message: { from: { id: 100, is_bot: false }, chat: { id: 100, type: 'private' }, text: '/help' },
        },
      }),
      rConcurrent.res
    );
    assert.equal(rConcurrent.getStatus(), 503);

    client.setNextSendError({
      kind: 'transient',
      retryable: true,
      errorCode: 'TELEGRAM_HTTP_502',
      errorMessage: 'Bad gateway',
      httpStatus: 502,
    });
    const rTransient = makeMockRes();
    await handler(
      makeMockReq({
        headers,
        body: {
          update_id: 502,
          message: { from: { id: 100, is_bot: false }, chat: { id: 100, type: 'private' }, text: '/help' },
        },
      }),
      rTransient.res
    );
    assert.equal(rTransient.getStatus(), 500);
    const ev = db.webhookEvents.find((e) => e.delivery_id === '502');
    assert.equal(ev?.status, 'failed');
  });
});

describe('Telegram Phase 3 Stage 3: Dispatch Eligibility, Outbox Integration & Blocked-Job Safeguards', () => {
  it('enforces dispatch-time eligibility and marks account blocked on Telegram 403', async () => {
    const dl = makeDownline({ id: 1 });
    const db = createStage3MockDb([dl]);
    const logged: WhatsAppMessageLogEntry[] = [];
    const client = createFakeTelegramClient();

    // Unconfigured env -> TELEGRAM_NOT_CONFIGURED
    const unconf = await isDownlineTelegramEligible(dl, db.runner, {});
    assert.equal(unconf.allowed, false);
    assert.equal(unconf.reasonCode, 'TELEGRAM_NOT_CONFIGURED');

    // Valid config, kill switch off -> TELEGRAM_NOT_ACTIVATED
    const disabled = await isDownlineTelegramAccountEligible(dl, db.runner, TEST_ENV_DISABLED);
    assert.equal(disabled.allowed, false);
    assert.equal(disabled.reasonCode, 'TELEGRAM_NOT_ACTIVATED');

    // Kill switch on, unlinked -> TELEGRAM_NOT_LINKED
    const unlinked = await isDownlineTelegramAccountEligible(dl, db.runner, TEST_ENV_ENABLED);
    assert.equal(unlinked.allowed, false);
    assert.equal(unlinked.reasonCode, 'TELEGRAM_NOT_LINKED');

    // Add bound account with notifications disabled
    db.accounts.push({
      id: 1,
      downline_id: 1,
      telegram_user_id: '555001',
      telegram_chat_id: '555001',
      telegram_username: 'dl_one',
      status: 'active',
      notifications_enabled: false,
      opted_out: false,
      opted_out_at: null,
      opt_out_reason: null,
      verified_at: '2026-12-19T00:00:00.000Z',
      verification_token_id: null,
      reactivated_at: null,
      unbound_at: null,
      created_at: '2026-12-19T00:00:00.000Z',
      updated_at: '2026-12-19T00:00:00.000Z',
    });

    const notifOff = await isDownlineTelegramAccountEligible(dl, db.runner, TEST_ENV_ENABLED);
    assert.equal(notifOff.allowed, false);
    assert.equal(notifOff.reasonCode, 'TELEGRAM_NOTIFICATIONS_DISABLED');

    // Enable & verify delivery succeeds with numeric chat ID and message_id
    db.accounts[0].notifications_enabled = true;
    const svc = createTelegramNotificationService({
      getEnv: () => TEST_ENV_ENABLED,
      runner: db.runner,
      client,
      logAttempt: async (entry) => {
        logged.push(entry);
        return logged.length;
      },
    });
    const okRes = await svc({
      workflow: 'downline_lead_alert',
      downlineId: 1,
      recipientName: 'Leader One',
      variables: { leadName: 'Rohan', age: 27, location: 'Mumbai' },
      leadId: 42,
      jobId: 10,
      jobKey: 'downline_lead_alert:lead:42',
    });
    assert.equal(okRes.accepted, true);
    assert.equal(okRes.provider, 'telegram');
    assert.ok(okRes.providerMessageId);
    assert.equal(client.sentMessages[0].chatId, '555001');
    assert.equal(logged[0].destinationRef, '555001');

    // Opt-out immediately suppresses dispatch
    db.accounts[0].opted_out = true;
    const optOutRes = await svc({
      workflow: 'downline_lead_alert',
      downlineId: 1,
      recipientName: 'Leader One',
      variables: { leadName: 'Rohan', age: 27, location: 'Mumbai' },
    });
    assert.equal(optOutRes.accepted, false);
    assert.equal(optOutRes.state, 'suppressed_opt_out');
    assert.equal(optOutRes.errorCode, 'TELEGRAM_OPTED_OUT');

    // Bot blocked 403 marks account blocked and records bot_blocked audit event
    db.accounts[0].opted_out = false;
    client.setNextSendError({
      kind: 'bot_blocked',
      retryable: false,
      errorCode: 'TELEGRAM_BOT_BLOCKED',
      errorMessage: 'Forbidden: bot was blocked by the user',
      httpStatus: 403,
      botBlocked: true,
    });
    const blkRes = await svc({
      workflow: 'crestline_booking_confirmation_dl',
      downlineId: 1,
      recipientName: 'Leader One',
      variables: {
        participantName: 'Meera',
        participantMobile: '+919800000099',
        participantEmail: 'meera@example.com',
        eventName: 'Live Webinar',
        eventDateTime: 'Sun, 20 Dec 2026, 7:00 PM IST',
        bookingRef: 'WEB-1',
      },
    });
    assert.equal(blkRes.accepted, false);
    assert.equal(db.accounts[0].status, 'blocked');
    assert.equal(db.accounts[0].notifications_enabled, false);
    assert.ok(db.auditEvents.some((e) => e.event_type === 'bot_blocked'));

    // Rejects Lead WANotifier workflow structurally
    const mismatchRes = await svc({
      workflow: 'funnel_link_reply',
      downlineId: 1,
      recipientName: 'Nope',
      variables: {},
    });
    assert.equal(mismatchRes.errorCode, 'CHANNEL_MISMATCH');
  });

  it('honors Telegram retry_after in outbox backoff and refuses unconfigured blocked-job requeue', async () => {
    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const runner: QueryRunner = {
      async query<T>(text: string, params: unknown[] = []) {
        updates.push({ sql: text, params });
        return { rows: [] as T[], rowCount: 1 };
      },
    };
    const job: WhatsAppOutboundJobRow = {
      id: 88,
      job_key: 'downline_lead_alert:lead:88',
      channel: 'telegram',
      recipient_role: 'downline',
      workflow: 'downline_lead_alert',
      lead_id: 88,
      webinar_registration_id: null,
      downline_id: 1,
      phone_key: '',
      destination_phone: '',
      destination_ref: '555001',
      recipient_name: 'Leader One',
      payload: { variables: { leadName: 'Test', age: 25, location: 'Mumbai' } },
      status: 'processing',
      provider: 'telegram',
      provider_message_id: null,
      attempts: 1,
      max_attempts: 5,
      next_attempt_at: '2026-12-19T12:00:00.000Z',
      locked_at: '2026-12-19T12:00:00.000Z',
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: '2026-12-19T12:00:00.000Z',
      updated_at: '2026-12-19T12:00:00.000Z',
    };

    const nowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const finalized = await finalizeOutboundJobFromResult(
      job,
      {
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'failed_transient',
        retryable: true,
        provider: 'telegram',
        workflow: 'downline_lead_alert',
        recipientPhone: null,
        httpStatus: 429,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'rate_limit_error',
        errorCode: 'TELEGRAM_RATE_LIMITED',
        errorMessage: 'Too many requests',
        attempts: 1,
        retryAfterSeconds: 180,
      },
      runner,
      nowMs
    );
    assert.equal(finalized.finalStatus, 'failed_retryable');
    const nextAttemptIso = String(updates[0].params[6]);
    assert.equal(nextAttemptIso, new Date(nowMs + 180_000).toISOString());

    // Blocked job cannot be requeued while telegramOperational is false
    const refused = await reconcileOutboundWhatsAppJob(
      88,
      'requeue_retry',
      { telegramOperational: false },
      {
        async query<T>() {
          return { rows: [{ ...job, status: 'blocked_provider_unavailable' }] as T[], rowCount: 1 };
        },
      }
    );
    assert.equal(refused.blocked, true);

    // No WhatsApp fallback when Telegram is called via executeClaimedOutboundJob
    let waCalled = false;
    const out = await executeClaimedOutboundJob(job, {
      runner,
      sendWhatsAppNotification: async () => {
        waCalled = true;
        throw new Error('WhatsApp must never be called for DL Telegram job');
      },
      sendTelegramNotification: async () => ({
        ok: false,
        accepted: false,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'provider_unavailable',
        retryable: false,
        provider: 'telegram',
        workflow: 'downline_lead_alert',
        recipientPhone: null,
        httpStatus: null,
        providerMessageId: null,
        providerResponse: null,
        errorCategory: 'configuration_error',
        errorCode: 'TELEGRAM_NOT_ACTIVATED',
        errorMessage: 'Kill switch disabled',
        attempts: 0,
      }),
    });
    assert.equal(waCalled, false);
    assert.equal(out.finalStatus, 'blocked_provider_unavailable');
  });

  it('classifies blocked Telegram jobs accurately without mutating them', async () => {
    const nowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const mockRows = [
      { id: 1, job_key: 'k1', workflow: 'crestline_reminder_final_dl', downline_id: 1, lead_id: 1, webinar_registration_id: null, payload: { variables: {} }, expires_at: '2026-12-19T11:00:00.000Z', created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: true, tg_status: 'active', tg_notifications_enabled: true, tg_opted_out: false, lead_booking_status: 'booked', lead_booking_cancelled_at: null, lead_appointment_start_at: '2026-12-19T11:30:00.000Z', wr_status: null, wr_cancelled_at: null, wr_start_utc: null },
      { id: 2, job_key: 'k2', workflow: 'crestline_booking_confirmation_dl', downline_id: 1, lead_id: 2, webinar_registration_id: 9, payload: { variables: {} }, expires_at: null, created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: true, tg_status: 'active', tg_notifications_enabled: true, tg_opted_out: false, lead_booking_status: 'lead', lead_booking_cancelled_at: null, lead_appointment_start_at: null, wr_status: 'cancelled', wr_cancelled_at: '2026-12-19T01:00:00.000Z', wr_start_utc: '2026-12-20T12:00:00.000Z' },
      { id: 3, job_key: 'k3', workflow: 'downline_lead_alert', downline_id: 2, lead_id: 3, webinar_registration_id: null, payload: { variables: {} }, expires_at: null, created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: false, tg_status: 'active', tg_notifications_enabled: true, tg_opted_out: false, lead_booking_status: 'lead', lead_booking_cancelled_at: null, lead_appointment_start_at: null, wr_status: null, wr_cancelled_at: null, wr_start_utc: null },
      { id: 4, job_key: 'k4', workflow: 'downline_lead_alert', downline_id: 3, lead_id: 4, webinar_registration_id: null, payload: { variables: {} }, expires_at: null, created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: true, tg_status: null, tg_notifications_enabled: null, tg_opted_out: null, lead_booking_status: 'lead', lead_booking_cancelled_at: null, lead_appointment_start_at: null, wr_status: null, wr_cancelled_at: null, wr_start_utc: null },
      { id: 5, job_key: 'k5', workflow: 'downline_lead_alert', downline_id: 4, lead_id: 5, webinar_registration_id: null, payload: { variables: {} }, expires_at: null, created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: true, tg_status: 'active', tg_notifications_enabled: false, tg_opted_out: true, lead_booking_status: 'lead', lead_booking_cancelled_at: null, lead_appointment_start_at: null, wr_status: null, wr_cancelled_at: null, wr_start_utc: null },
      { id: 6, job_key: 'k6', workflow: 'downline_lead_alert', downline_id: 5, lead_id: 6, webinar_registration_id: null, payload: { variables: {} }, expires_at: null, created_at: '2026-12-19T00:00:00.000Z', last_error_code: 'TELEGRAM_NOT_IMPLEMENTED', dl_is_active: true, tg_status: 'active', tg_notifications_enabled: true, tg_opted_out: false, lead_booking_status: 'lead', lead_booking_cancelled_at: null, lead_appointment_start_at: null, wr_status: null, wr_cancelled_at: null, wr_start_utc: null },
    ];
    let ranMutation = false;
    const report = await inspectBlockedTelegramJobs({
      nowMs,
      runner: {
        async query<T>(text: string) {
          if (!/^SELECT/i.test(text.trim())) ranMutation = true;
          return { rows: mockRows as T[], rowCount: mockRows.length };
        },
      },
    });
    assert.equal(ranMutation, false);
    assert.equal(report.total, 6);
    assert.equal(report.counts.expired_or_stale, 1);
    assert.equal(report.counts.cancelled_or_superseded, 1);
    assert.equal(report.counts.inactive_downline, 1);
    assert.equal(report.counts.unlinked_account, 1);
    assert.equal(report.counts.opted_out, 1);
    assert.equal(report.counts.eligible_for_requeue, 1);
  });

  it('preserves exact workflow registries, honest provider status, and retired DL WA control', async () => {
    // 8 Lead WANotifier workflows & 3 DL Telegram workflows remain exact
    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    assert.deepEqual([...DOWNLINE_TELEGRAM_WORKFLOWS], [
      'downline_lead_alert',
      'crestline_booking_confirmation_dl',
      'crestline_reminder_final_dl',
    ]);

    const avail = getTelegramProviderAvailability(TEST_ENV_DISABLED);
    assert.equal(avail.valid, true);
    assert.equal(avail.webhookRouteImplemented, true);
    assert.equal(avail.webhookRegistered, false);
    assert.equal(avail.webhookVerificationStatus, 'not_verified');
    assert.equal(avail.outboundSenderImplemented, true);
    assert.equal(avail.globalNotificationsEnabled, false);
    assert.equal(avail.deliveryAvailable, false);
    assert.equal(avail.liveVerified, false);

    // Server never auto-registers Telegram webhook on startup & exposes protected blocked-jobs route
    const serverSrc = await fs.readFile(path.resolve('server.ts'), 'utf8');
    assert.equal(/setWebhook\s*\(/.test(serverSrc), false);
    assert.match(serverSrc, /\/api\/admin\/telegram\/blocked-jobs',\s*requireAdminAuth/);

    // Legacy DL WA/STOP checkbox removed from Configure Downline Roster UI
    const adminSrc = await fs.readFile(path.resolve('src/pages/AdminDashboard.tsx'), 'utf8');
    assert.equal(adminSrc.includes('DL opted out via WhatsApp STOP'), false);
    assert.equal(adminSrc.includes('Explicit DL WhatsApp opt-in verified'), false);
    assert.match(adminSrc, /DownlineTelegramDialog/);
    assert.equal(adminSrc.includes('pending Phase 3 Telegram Bot API setup'), false);
    assert.match(adminSrc, /Telegram outbound delivery is currently unavailable/);
  });

  it('blocks lead-capture DL alerts pre-dispatch without processing/API/logs when global kill switch is false, and sends when true', async () => {
    const dl = makeDownline({ id: 10, slot_number: 10, sponsor_code: '10', member_name: 'DL Ten' });

    function createLeadCaptureIntegrationDb() {
      let nextLeadId = 100;
      let nextJobId = 1;
      const leads: Array<Record<string, unknown>> = [];
      const jobs: Array<WhatsAppOutboundJobRow> = [];
      const jobStatusHistory: Array<{ jobKey: string; op: 'insert' | 'update'; status: string; attempts: number }> = [];
      const account: DlTelegramAccountRecord = {
        id: 4,
        downline_id: dl.id,
        telegram_user_id: '555010',
        telegram_chat_id: '555010',
        telegram_username: 'dl_ten',
        status: 'active',
        notifications_enabled: true,
        opted_out: false,
        opted_out_at: null,
        opt_out_reason: null,
        verified_at: '2026-12-20T10:00:00.000Z',
        verification_token_id: null,
        reactivated_at: null,
        unbound_at: null,
        created_at: '2026-12-20T10:00:00.000Z',
        updated_at: '2026-12-20T10:00:00.000Z',
      };

      const runner: QueryRunner = {
        async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
          const sql = text.replace(/\s+/g, ' ').trim();

          if (/^SELECT \* FROM downlines WHERE id = \$1/i.test(sql)) {
            return {
              rows: (Number(params[0]) === dl.id ? [{ ...dl }] : []) as T[],
              rowCount: Number(params[0]) === dl.id ? 1 : 0,
            };
          }

          if (/^SELECT \* FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
            return {
              rows: (Number(params[0]) === dl.id ? [{ ...account }] : []) as T[],
              rowCount: Number(params[0]) === dl.id ? 1 : 0,
            };
          }

          if (/SET LOCAL lock_timeout|pg_advisory_xact_lock/i.test(sql)) {
            return { rows: [] as T[], rowCount: 1 };
          }
          if (/SELECT l\.id, l\.email, l\.ref_id/i.test(sql) || /active_bookings/i.test(sql)) {
            return { rows: [] as T[], rowCount: 0 };
          }

          if (/^INSERT INTO funnel_sessions/i.test(sql) || /^INSERT INTO telemetry_events/i.test(sql)) {
            return { rows: [] as T[], rowCount: 1 };
          }

          if (/^INSERT INTO leads/i.test(sql)) {
            const id = nextLeadId++;
            leads.push({ id, name: params[1], assigned_downline_id: params[12] });
            return { rows: [{ id }] as T[], rowCount: 1 };
          }

          if (/^INSERT INTO whatsapp_outbound_jobs/i.test(sql) && sql.includes("'blocked_provider_unavailable'")) {
            const jobKey = String(params[0]);
            if (jobs.some((j) => j.job_key === jobKey)) {
              return { rows: [] as T[], rowCount: 0 };
            }
            const nowIso = new Date().toISOString();
            const row: WhatsAppOutboundJobRow = {
              id: nextJobId++,
              job_key: jobKey,
              channel: 'telegram',
              recipient_role: 'downline',
              workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
              lead_id: (params[2] as number | null) ?? null,
              webinar_registration_id: (params[3] as number | null) ?? null,
              downline_id: (params[4] as number | null) ?? null,
              phone_key: '',
              destination_phone: '',
              destination_ref: (params[5] as string | null) ?? null,
              recipient_name: String(params[6] || ''),
              payload: JSON.parse(String(params[7])),
              status: 'blocked_provider_unavailable',
              provider: 'telegram',
              provider_message_id: null,
              attempts: 0,
              max_attempts: Number(params[8] ?? 5),
              scheduled_for: String(params[9] || nowIso),
              expires_at: (params[10] as string | null) ?? null,
              next_attempt_at: String(params[9] || nowIso),
              locked_at: null,
              last_http_status: null,
              last_error_code: String(params[11] || ''),
              last_error_message: String(params[12] || ''),
              accepted_at: null,
              reconciled_at: null,
              created_at: nowIso,
              updated_at: nowIso,
            };
            jobs.push(row);
            jobStatusHistory.push({ jobKey, op: 'insert', status: row.status, attempts: row.attempts });
            return { rows: [{ ...row }] as T[], rowCount: 1 };
          }

          if (/^INSERT INTO whatsapp_outbound_jobs/i.test(sql) && sql.includes("'pending'") && !sql.includes("'processing'")) {
            const jobKey = String(params[0]);
            if (jobs.some((j) => j.job_key === jobKey)) {
              return { rows: [] as T[], rowCount: 0 };
            }
            const nowIso = new Date().toISOString();
            const row: WhatsAppOutboundJobRow = {
              id: nextJobId++,
              job_key: jobKey,
              channel: params[1] as WhatsAppOutboundJobRow['channel'],
              recipient_role: params[2] as WhatsAppOutboundJobRow['recipient_role'],
              workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
              lead_id: (params[4] as number | null) ?? null,
              webinar_registration_id: (params[5] as number | null) ?? null,
              downline_id: (params[6] as number | null) ?? null,
              phone_key: String(params[7] || ''),
              destination_phone: String(params[8] || ''),
              destination_ref: (params[9] as string | null) ?? null,
              recipient_name: String(params[10] || ''),
              payload: JSON.parse(String(params[11])),
              status: 'pending',
              provider: null,
              provider_message_id: null,
              attempts: 0,
              max_attempts: Number(params[12] ?? 5),
              scheduled_for: String(params[13] ?? nowIso),
              expires_at: (params[14] as string | null) ?? null,
              next_attempt_at: String(params[13] ?? nowIso),
              locked_at: null,
              last_http_status: null,
              last_error_code: null,
              last_error_message: null,
              accepted_at: null,
              reconciled_at: null,
              created_at: nowIso,
              updated_at: nowIso,
            };
            jobs.push(row);
            jobStatusHistory.push({ jobKey, op: 'insert', status: row.status, attempts: row.attempts });
            return { rows: [{ ...row }] as T[], rowCount: 1 };
          }

          if (/^SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1$/i.test(sql)) {
            const job = jobs.find((j) => j.id === Number(params[0]));
            return { rows: job ? ([{ ...job }] as T[]) : ([] as T[]), rowCount: job ? 1 : 0 };
          }

          if (/^SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE LIMIT 1$/i.test(sql)) {
            return { rows: [{ ...dl }] as T[], rowCount: 1 };
          }

          if (/^UPDATE whatsapp_outbound_jobs SET status = 'processing'/i.test(sql)) {
            const job = jobs.find(
              (j) =>
                j.id === Number(params[0]) &&
                (j.status === 'pending' || j.status === 'failed_retryable') &&
                j.attempts < j.max_attempts
            );
            if (!job) return { rows: [] as T[], rowCount: 0 };
            job.status = 'processing';
            job.attempts += 1;
            job.locked_at = new Date().toISOString();
            jobStatusHistory.push({ jobKey: job.job_key, op: 'update', status: job.status, attempts: job.attempts });
            return { rows: [{ ...job }] as T[], rowCount: 1 };
          }

          if (/^UPDATE whatsapp_outbound_jobs SET status = 'blocked_provider_unavailable'/i.test(sql)) {
            const job = jobs.find((j) => j.id === Number(params[0]));
            if (!job) return { rows: [] as T[], rowCount: 0 };
            job.status = 'blocked_provider_unavailable';
            job.provider = String(params[3] ?? 'telegram');
            job.last_error_code = String(params[1] ?? '');
            job.last_error_message = String(params[2] ?? '');
            job.locked_at = null;
            jobStatusHistory.push({ jobKey: job.job_key, op: 'update', status: job.status, attempts: job.attempts });
            return { rows: [{ id: job.id }] as T[], rowCount: 1 };
          }

          if (/^INSERT INTO whatsapp_outbound_jobs/i.test(sql) && sql.includes("'processing'")) {
            const jobKey = String(params[0]);
            if (jobs.some((j) => j.job_key === jobKey)) {
              return { rows: [] as T[], rowCount: 0 };
            }
            const nowIso = new Date().toISOString();
            const row: WhatsAppOutboundJobRow = {
              id: nextJobId++,
              job_key: jobKey,
              channel: params[1] as WhatsAppOutboundJobRow['channel'],
              recipient_role: params[2] as WhatsAppOutboundJobRow['recipient_role'],
              workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
              lead_id: (params[4] as number | null) ?? null,
              webinar_registration_id: (params[5] as number | null) ?? null,
              downline_id: (params[12] as number | null) ?? null,
              phone_key: String(params[6] || ''),
              destination_phone: String(params[7] || ''),
              destination_ref: (params[8] as string | null) ?? null,
              recipient_name: String(params[9] || ''),
              payload: JSON.parse(String(params[10])),
              status: 'processing',
              provider: null,
              provider_message_id: null,
              attempts: 1,
              max_attempts: Number(params[11] ?? 5),
              scheduled_for: (params[13] as string | null) ?? null,
              expires_at: (params[14] as string | null) ?? null,
              next_attempt_at: nowIso,
              locked_at: nowIso,
              last_http_status: null,
              last_error_code: null,
              last_error_message: null,
              accepted_at: null,
              reconciled_at: null,
              created_at: nowIso,
              updated_at: nowIso,
            };
            jobs.push(row);
            jobStatusHistory.push({ jobKey, op: 'insert', status: row.status, attempts: row.attempts });
            return { rows: [{ ...row }] as T[], rowCount: 1 };
          }

          if (/^UPDATE whatsapp_outbound_jobs SET status = 'accepted'/i.test(sql)) {
            const job = jobs.find((j) => j.id === Number(params[0]));
            if (!job) return { rows: [] as T[], rowCount: 0 };
            job.status = 'accepted';
            job.provider = String(params[1]);
            job.provider_message_id = (params[2] as string | null) ?? null;
            job.last_http_status = (params[3] as number | null) ?? null;
            job.last_error_code = null;
            job.last_error_message = null;
            job.accepted_at = String(params[4]);
            job.locked_at = null;
            jobStatusHistory.push({ jobKey: job.job_key, op: 'update', status: job.status, attempts: job.attempts });
            return { rows: [] as T[], rowCount: 1 };
          }

          if (/^UPDATE whatsapp_outbound_jobs SET status = \$2/i.test(sql)) {
            const job = jobs.find((j) => j.id === Number(params[0]));
            if (!job) return { rows: [] as T[], rowCount: 0 };
            job.status = params[1] as WhatsAppOutboundJobRow['status'];
            job.provider = String(params[2]);
            job.attempts = Boolean(params[7]) ? Math.max(0, job.attempts - 1) : job.attempts;
            job.last_http_status = (params[3] as number | null) ?? null;
            job.last_error_code = (params[4] as string | null) ?? null;
            job.last_error_message = (params[5] as string | null) ?? null;
            job.locked_at = null;
            jobStatusHistory.push({ jobKey: job.job_key, op: 'update', status: job.status, attempts: job.attempts });
            return { rows: [] as T[], rowCount: 1 };
          }

          throw new Error(`Unexpected SQL in lead capture kill-switch test: ${sql}`);
        },
      };

      return { runner, leads, jobs, jobStatusHistory };
    }

    async function waitFor<T>(predicate: () => T | undefined): Promise<T> {
      for (let i = 0; i < 40; i += 1) {
        const val = predicate();
        if (val !== undefined) return val;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('Timed out waiting for async lead capture notification job.');
    }

    const envKeys = [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_BOT_USERNAME',
      'TELEGRAM_VERIFICATION_TTL_MINUTES',
      'TELEGRAM_DL_NOTIFICATIONS_ENABLED',
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    const originalFetch = globalThis.fetch;
    let unexpectedFetchCalls = 0;
    globalThis.fetch = (async () => {
      unexpectedFetchCalls += 1;
      throw new Error('Unexpected live HTTP call (no WhatsApp/Telegram network fallback allowed).');
    }) as typeof fetch;

    try {
      // Case 1: Global kill switch OFF -> blocked directly, zero processing/attempts/API/logs
      for (const key of envKeys) {
        process.env[key] = TEST_ENV_DISABLED[key];
      }
      const disabledDb = createLeadCaptureIntegrationDb();
      const disabledClient = createFakeTelegramClient();
      const disabledLogs: WhatsAppMessageLogEntry[] = [];
      const disabledHandler = createLeadCaptureHandler({
        runner: disabledDb.runner,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => dl,
        recordConsent: async (input) => ({
          phoneKey: '9800000010',
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: null,
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          consentSource: input.consentSource ?? null,
          consentVersion: input.consentVersion ?? null,
          consentText: input.consentText ?? null,
          blockedByOptOut: false,
          preservedPriorOptOut: false,
        }),
        withTransaction: async (fn) => fn(disabledDb.runner),
        sendTelegramNotification: createTelegramNotificationService({
          runner: disabledDb.runner,
          client: disabledClient,
          logAttempt: async (entry) => {
            disabledLogs.push(entry);
            return disabledLogs.length;
          },
        }),
      });

      const disabledRes = makeMockRes();
      await disabledHandler(
        makeMockReq({
          body: {
            full_name: 'Kill Switch Disabled Test',
            age: 28,
            gender: 'Male',
            city: 'Mumbai',
            whatsapp_phone: '9800000010',
            sponsor_id: '10',
            whatsapp_opt_in: false,
          },
        }),
        disabledRes.res
      );

      assert.equal(disabledRes.getStatus(), 201);
      assert.equal(disabledRes.getBody().ok, true);
      assert.equal(disabledRes.getBody().assigned_downline_id, 10);

      const blockedJob = await waitFor(() => disabledDb.jobs[0]);
      assert.equal(disabledDb.jobs.length, 1);
      assert.equal(blockedJob.job_key, `downline_lead_alert:lead:${disabledRes.getBody().lead_id}`);
      assert.equal(blockedJob.channel, 'telegram');
      assert.equal(blockedJob.status, 'blocked_provider_unavailable');
      assert.equal(blockedJob.last_error_code, 'TELEGRAM_NOT_ACTIVATED');
      assert.equal(blockedJob.attempts, 0);
      assert.equal(disabledDb.jobStatusHistory.some((h) => h.status === 'processing'), false);
      assert.equal(disabledClient.sentMessages.length, 0);
      assert.equal(disabledLogs.length, 0);
      assert.equal(unexpectedFetchCalls, 0);

      // Case 2: Global kill switch ON -> existing dispatch path accepted once with message log
      process.env.TELEGRAM_DL_NOTIFICATIONS_ENABLED = 'true';
      const enabledDb = createLeadCaptureIntegrationDb();
      const enabledClient = createFakeTelegramClient();
      const enabledLogs: WhatsAppMessageLogEntry[] = [];
      const enabledHandler = createLeadCaptureHandler({
        runner: enabledDb.runner,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => dl,
        recordConsent: async (input) => ({
          phoneKey: '9800000011',
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: null,
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          consentSource: input.consentSource ?? null,
          consentVersion: input.consentVersion ?? null,
          consentText: input.consentText ?? null,
          blockedByOptOut: false,
          preservedPriorOptOut: false,
        }),
        withTransaction: async (fn) => fn(enabledDb.runner),
        sendTelegramNotification: createTelegramNotificationService({
          runner: enabledDb.runner,
          client: enabledClient,
          logAttempt: async (entry) => {
            enabledLogs.push(entry);
            return enabledLogs.length;
          },
        }),
      });

      const enabledRes = makeMockRes();
      await enabledHandler(
        makeMockReq({
          body: {
            full_name: 'Kill Switch Enabled Test',
            age: 29,
            gender: 'Female',
            city: 'Pune',
            whatsapp_phone: '9800000011',
            sponsor_id: '10',
            whatsapp_opt_in: false,
          },
        }),
        enabledRes.res
      );

      assert.equal(enabledRes.getStatus(), 201);
      assert.equal(enabledRes.getBody().ok, true);
      assert.equal(enabledRes.getBody().assigned_downline_id, 10);

      const acceptedJob = await waitFor(() => enabledDb.jobs.find((j) => j.status === 'accepted'));
      assert.equal(enabledDb.jobs.length, 1);
      assert.equal(acceptedJob.job_key, `downline_lead_alert:lead:${enabledRes.getBody().lead_id}`);
      assert.equal(acceptedJob.status, 'accepted');
      assert.equal(acceptedJob.attempts, 1);
      assert.ok(acceptedJob.provider_message_id);
      assert.equal(acceptedJob.last_error_code, null);
      assert.equal(enabledClient.sentMessages.length, 1);
      assert.equal(enabledClient.sentMessages[0].chatId, '555010');
      assert.equal(enabledLogs.length, 1);
      assert.equal(enabledLogs[0].channel, 'telegram');
      assert.equal(enabledLogs[0].accepted, true);
      assert.equal(unexpectedFetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });
});
