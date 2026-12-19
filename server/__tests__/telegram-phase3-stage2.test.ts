import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { QueryRunner } from '../db.ts';
import {
  isTelegramUnavailableReason,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { isDownlineTelegramEligible } from '../notificationScheduler.ts';
import {
  activateDlTelegramNotifications,
  consumeVerificationToken,
  deriveTelegramAccountState,
  type DlTelegramAccountRecord,
  type DlTelegramAuditEventRecord,
  type DlTelegramTokenRecord,
  isTelegramAccountEligibleForReactivation,
  issueVerificationToken,
  optOutDlTelegramNotifications,
  reactivateDlTelegramAccountByIdentity,
  reactivateTelegramAccount,
  setDlTelegramNotificationPreference,
  type TrustedTelegramIdentityContext,
  unlinkDlTelegramAccountByIdentity,
} from '../telegramVerification.ts';

const TEST_BOT_ENV: Record<string, string> = {
  TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij',
  TELEGRAM_WEBHOOK_SECRET: 'TestWebhookSecret_0123456789_abcdef',
  TELEGRAM_BOT_USERNAME: 'CrestlineTestBot',
  TELEGRAM_VERIFICATION_TTL_MINUTES: '1440',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

interface MockDownline {
  id: number;
  sponsor_code: string;
  is_active: boolean;
}

interface MockAttempt {
  rate_key: string;
  telegram_user_id: string | null;
  telegram_chat_id: string | null;
  success: boolean;
  attempted_at: string;
}

interface Stage2MockState {
  downlines: MockDownline[];
  tokens: DlTelegramTokenRecord[];
  accounts: DlTelegramAccountRecord[];
  auditEvents: DlTelegramAuditEventRecord[];
  attempts: MockAttempt[];
  nextTokenId: number;
  nextAccountId: number;
  nextAuditId: number;
}

function createStage2MockDb(initialDownlines: MockDownline[]) {
  const state: Stage2MockState = {
    downlines: initialDownlines.map((d) => ({ ...d })),
    tokens: [],
    accounts: [],
    auditEvents: [],
    attempts: [],
    nextTokenId: 1,
    nextAccountId: 1,
    nextAuditId: 1,
  };

  const allowedEventTypes = new Set([
    'token_issued',
    'token_revoked',
    'verification_succeeded',
    'verification_failed',
    'account_bound',
    'account_unlinked',
    'account_reactivated',
    'bot_blocked',
    'opt_out_stop',
    'admin_paused',
    'admin_resumed',
  ]);

  const runner: QueryRunner = {
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (/^SELECT pg_advisory_xact_lock/i.test(sql)) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as T[], rowCount: 1 };
      }

      if (/^SELECT id, sponsor_code, is_active FROM downlines WHERE id = \$1/i.test(sql)) {
        const dl = state.downlines.find((d) => d.id === Number(params[0]));
        return { rows: (dl ? [{ ...dl }] : []) as T[], rowCount: dl ? 1 : 0 };
      }

      if (/^SELECT id, is_active FROM downlines WHERE id = \$1/i.test(sql)) {
        const dl = state.downlines.find((d) => d.id === Number(params[0]));
        return { rows: (dl ? [{ id: dl.id, is_active: dl.is_active }] : []) as T[], rowCount: dl ? 1 : 0 };
      }

      if (/^SELECT id, status FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = state.accounts.find(
          (a) => a.downline_id === Number(params[0]) && a.status !== 'unbound'
        );
        return {
          rows: (acct ? [{ id: acct.id, status: acct.status }] : []) as T[],
          rowCount: acct ? 1 : 0,
        };
      }

      if (/^SELECT id FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = state.accounts.find(
          (a) => a.downline_id === Number(params[0]) && a.status !== 'unbound'
        );
        return { rows: (acct ? [{ id: acct.id }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT id, downline_id FROM dl_telegram_accounts WHERE \(telegram_user_id = \$1 OR telegram_chat_id = \$2\) AND status <> 'unbound'/i.test(sql)) {
        const acct = state.accounts.find(
          (a) =>
            a.status !== 'unbound' &&
            (String(a.telegram_user_id) === String(params[0]) ||
              String(a.telegram_chat_id) === String(params[1]))
        );
        return {
          rows: (acct ? [{ id: acct.id, downline_id: acct.downline_id }] : []) as T[],
          rowCount: acct ? 1 : 0,
        };
      }

      if (/^SELECT \* FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = state.accounts.find(
          (a) => a.downline_id === Number(params[0]) && a.status !== 'unbound'
        );
        return { rows: (acct ? [{ ...acct }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^SELECT \* FROM dl_telegram_accounts WHERE telegram_user_id = \$1 AND status <> 'unbound'/i.test(sql)) {
        const acct = state.accounts.find(
          (a) => String(a.telegram_user_id) === String(params[0]) && a.status !== 'unbound'
        );
        return { rows: (acct ? [{ ...acct }] : []) as T[], rowCount: acct ? 1 : 0 };
      }

      if (/^UPDATE dl_telegram_verification_tokens SET revoked_at =/i.test(sql)) {
        const dlId = Number(params[0]);
        const nowIso = String(params[1]);
        const revoked: Array<{ id: number }> = [];
        for (const t of state.tokens) {
          if (t.downline_id === dlId && t.used_at === null && t.revoked_at === null) {
            t.revoked_at = nowIso;
            t.revoke_reason = 'superseded';
            revoked.push({ id: t.id });
          }
        }
        return { rows: revoked as T[], rowCount: revoked.length };
      }

      if (/^INSERT INTO dl_telegram_verification_tokens/i.test(sql)) {
        const row: DlTelegramTokenRecord = {
          id: state.nextTokenId++,
          downline_id: Number(params[0]),
          token_hash: String(params[1]),
          code_hint: params[2] ? String(params[2]) : null,
          created_by: String(params[3]),
          delivery_channel: params[4] ? String(params[4]) : null,
          expires_at: String(params[5]),
          used_at: null,
          consumed_by_telegram_user_id: null,
          revoked_at: null,
          revoke_reason: null,
          metadata: JSON.parse(String(params[6] || '{}')),
          created_at: String(params[7]),
        };
        state.tokens.push(row);
        return { rows: [{ id: row.id }] as T[], rowCount: 1 };
      }

      if (/^SELECT id, downline_id FROM dl_telegram_verification_tokens WHERE token_hash = \$1/i.test(sql)) {
        const row = state.tokens.find((t) => t.token_hash === String(params[0]));
        return {
          rows: (row ? [{ id: row.id, downline_id: row.downline_id }] : []) as T[],
          rowCount: row ? 1 : 0,
        };
      }

      if (/^SELECT \* FROM dl_telegram_verification_tokens WHERE id = \$1 AND token_hash = \$2/i.test(sql)) {
        const row = state.tokens.find(
          (t) => t.id === Number(params[0]) && t.token_hash === String(params[1])
        );
        return { rows: (row ? [{ ...row }] : []) as T[], rowCount: row ? 1 : 0 };
      }

      if (/^UPDATE dl_telegram_verification_tokens SET used_at =/i.test(sql)) {
        const id = Number(params[0]);
        const nowIso = String(params[1]);
        const userId = String(params[2]);
        const row = state.tokens.find(
          (t) =>
            t.id === id &&
            t.used_at === null &&
            t.revoked_at === null &&
            new Date(t.expires_at).getTime() > new Date(nowIso).getTime()
        );
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.used_at = nowIso;
        row.consumed_by_telegram_user_id = userId;
        return { rows: [{ id: row.id }] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_accounts/i.test(sql)) {
        const nowIso = String(params[4]);
        const row: DlTelegramAccountRecord = {
          id: state.nextAccountId++,
          downline_id: Number(params[0]),
          telegram_user_id: String(params[1]),
          telegram_chat_id: String(params[2]),
          telegram_username: params[3] ? String(params[3]) : null,
          status: 'active',
          notifications_enabled: false,
          opted_out: false,
          opted_out_at: null,
          opt_out_reason: null,
          verified_at: nowIso,
          verification_token_id: Number(params[5]),
          reactivated_at: null,
          unbound_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        state.accounts.push(row);
        return { rows: [{ ...row }] as T[], rowCount: 1 };
      }

      // Admin/DL reactivation preserving opted_out strictly unless SQL explicitly sets opted_out = FALSE
      if (/^UPDATE dl_telegram_accounts SET status = 'active'/i.test(sql)) {
        const acct = state.accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        assert.equal(
          /opted_out\s*=\s*FALSE/i.test(sql),
          false,
          'Reactivation must NEVER silently clear opted_out in SQL'
        );
        acct.status = 'active';
        acct.notifications_enabled = false;
        acct.reactivated_at = String(params[1]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET notifications_enabled = TRUE, opted_out = FALSE/i.test(sql)) {
        const acct = state.accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.notifications_enabled = true;
        acct.opted_out = false;
        acct.opted_out_at = null;
        acct.opt_out_reason = null;
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET notifications_enabled = FALSE, opted_out = TRUE/i.test(sql)) {
        const acct = state.accounts.find((a) => a.id === Number(params[0]));
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.notifications_enabled = false;
        acct.opted_out = true;
        acct.opted_out_at = String(params[1]);
        acct.opt_out_reason = String(params[2]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^UPDATE dl_telegram_accounts SET status = 'unbound'/i.test(sql)) {
        const acct = state.accounts.find((a) => a.id === Number(params[0]) && a.status !== 'unbound');
        if (!acct) return { rows: [] as T[], rowCount: 0 };
        acct.status = 'unbound';
        acct.notifications_enabled = false;
        acct.unbound_at = String(params[1]);
        acct.updated_at = String(params[1]);
        return { rows: [{ ...acct }] as T[], rowCount: 1 };
      }

      if (/^SELECT COUNT\(\*\)::text AS attempt_count FROM dl_telegram_verification_attempts/i.test(sql)) {
        const rateKey = String(params[0]);
        const sinceMs = new Date(String(params[1])).getTime();
        const count = state.attempts.filter(
          (a) =>
            a.rate_key === rateKey && !a.success && new Date(a.attempted_at).getTime() >= sinceMs
        ).length;
        return { rows: [{ attempt_count: String(count) }] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_verification_attempts/i.test(sql)) {
        state.attempts.push({
          rate_key: String(params[0]),
          telegram_user_id: params[1] ? String(params[1]) : null,
          telegram_chat_id: params[2] ? String(params[2]) : null,
          success: Boolean(params[3]),
          attempted_at: String(params[4]),
        });
        return { rows: [] as T[], rowCount: 1 };
      }

      if (/^INSERT INTO dl_telegram_audit_events/i.test(sql)) {
        const eventType = String(params[5]) as DlTelegramAuditEventRecord['event_type'];
        assert.ok(
          allowedEventTypes.has(eventType),
          `Audit event_type "${eventType}" violates Stage 1 CHECK constraint`
        );
        const ev: DlTelegramAuditEventRecord = {
          id: state.nextAuditId++,
          downline_id: params[0] === null ? null : Number(params[0]),
          telegram_account_id: params[1] === null ? null : Number(params[1]),
          verification_token_id: params[2] === null ? null : Number(params[2]),
          telegram_user_id: params[3] === null ? null : String(params[3]),
          telegram_chat_id: params[4] === null ? null : String(params[4]),
          event_type: eventType,
          actor: String(params[6]) as DlTelegramAuditEventRecord['actor'],
          reason_code: params[7] === null ? null : String(params[7]),
          telegram_update_id: params[8] === null ? null : String(params[8]),
          details: JSON.parse(String(params[9] || '{}')),
          created_at: new Date().toISOString(),
        };
        state.auditEvents.push(ev);
        return { rows: [{ id: ev.id }] as T[], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in Stage 2 mock DB: ${sql}`);
    },
  };

  return {
    state,
    runner,
    deps(now: Date = new Date('2026-12-19T12:00:00.000Z')) {
      return {
        runner,
        withTransaction: async <T>(fn: (client: QueryRunner) => Promise<T>) => fn(runner),
        getNow: () => now,
        env: TEST_BOT_ENV,
      };
    },
  };
}

function makeTrustedCtx(
  userId: string,
  overrides: Partial<TrustedTelegramIdentityContext> = {}
): TrustedTelegramIdentityContext {
  return {
    source: 'telegram_update',
    telegramUserId: userId,
    telegramChatId: userId,
    chatType: 'private',
    isBot: false,
    telegramUsername: 'leader_test',
    telegramUpdateId: 'upd-100',
    ...overrides,
  };
}

describe('Telegram Phase 3 — Stage 2: DL account management & activation', () => {
  it('derives all 5 account states accurately from persisted data without redundant DB columns', () => {
    const now = new Date('2026-12-19T12:00:00.000Z');
    const futureIso = '2026-12-20T12:00:00.000Z';
    const pastIso = '2026-12-18T12:00:00.000Z';

    assert.equal(
      deriveTelegramAccountState({ downlineIsActive: true, account: null, now }),
      'not_linked'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: null,
        pendingToken: { used_at: null, revoked_at: null, expires_at: futureIso },
        now,
      }),
      'verification_pending'
    );
    // Expired or revoked token falls back cleanly to not_linked
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: null,
        pendingToken: { used_at: null, revoked_at: null, expires_at: pastIso },
        now,
      }),
      'not_linked'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: null,
        pendingToken: { used_at: null, revoked_at: pastIso, expires_at: futureIso },
        now,
      }),
      'not_linked'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: { status: 'active', notifications_enabled: false, opted_out: false },
        now,
      }),
      'linked_notifications_disabled'
    );
    // Active + notifications_enabled=true + opted_out=true must still report disabled safely
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: { status: 'active', notifications_enabled: true, opted_out: true },
        now,
      }),
      'linked_notifications_disabled'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: { status: 'active', notifications_enabled: true, opted_out: false },
        now,
      }),
      'linked_notifications_enabled'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: { status: 'blocked', notifications_enabled: false, opted_out: false },
        now,
      }),
      'unlinked_or_inactive'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: true,
        account: null,
        hasHistoricalUnbound: true,
        now,
      }),
      'unlinked_or_inactive'
    );
    assert.equal(
      deriveTelegramAccountState({
        downlineIsActive: false,
        account: { status: 'active', notifications_enabled: true, opted_out: false },
        now,
      }),
      'unlinked_or_inactive'
    );

    // Admin reactivation eligibility: strictly active downline + blocked account only
    assert.equal(
      isTelegramAccountEligibleForReactivation({
        downlineIsActive: true,
        account: { status: 'blocked', opted_out: false },
      }),
      true
    );
    assert.equal(
      isTelegramAccountEligibleForReactivation({
        downlineIsActive: true,
        account: { status: 'blocked', opted_out: true },
      }),
      true
    );
    assert.equal(
      isTelegramAccountEligibleForReactivation({
        downlineIsActive: true,
        account: { status: 'active', opted_out: true },
      }),
      false
    );
    assert.equal(
      isTelegramAccountEligibleForReactivation({
        downlineIsActive: false,
        account: { status: 'blocked', opted_out: false },
      }),
      false
    );
    assert.equal(
      isTelegramAccountEligibleForReactivation({ downlineIsActive: true, account: null }),
      false
    );
  });

  it('enforces admin authorization on token issuance, replaces previous unused tokens, and uses configured bot username', async () => {
    const db = createStage2MockDb([{ id: 10, sponsor_code: 'DL10', is_active: true }]);
    const denied = await issueVerificationToken(
      { downlineId: 10, authorized: false, deliveryChannel: 'admin_copied' },
      db.deps()
    );
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.code, 'UNAUTHORIZED');
    assert.equal(db.state.tokens.length, 0);

    const first = await issueVerificationToken(
      { downlineId: 10, authorized: true, deliveryChannel: 'admin_copied' },
      db.deps()
    );
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.match(first.deepLink || '', /^https:\/\/t\.me\/CrestlineTestBot\?start=[A-Za-z0-9_-]+$/);
    assert.equal(first.revokedPreviousCount, 0);

    const replacement = await issueVerificationToken(
      { downlineId: 10, authorized: true, deliveryChannel: 'admin_copied' },
      db.deps()
    );
    assert.equal(replacement.ok, true);
    if (!replacement.ok) return;
    assert.equal(replacement.revokedPreviousCount, 1);
    assert.notEqual(replacement.token, first.token);

    // Plaintext token never persisted or logged in audit details
    const serialized = JSON.stringify({ tokens: db.state.tokens, audit: db.state.auditEvents });
    assert.equal(serialized.includes(first.token), false);
    assert.equal(serialized.includes(replacement.token), false);

    // Old superseded link cannot be redeemed
    const oldRedeem = await consumeVerificationToken(
      { token: first.token, telegramContext: makeTrustedCtx('555111222') },
      db.deps()
    );
    assert.equal(oldRedeem.ok, false);

    // Replacement link binds cleanly with notifications_enabled = FALSE by default
    const okRedeem = await consumeVerificationToken(
      { token: replacement.token, telegramContext: makeTrustedCtx('555111222') },
      db.deps()
    );
    assert.equal(okRedeem.ok, true);
    if (!okRedeem.ok) return;
    assert.equal(okRedeem.account.notificationsEnabled, false);
  });

  it('supports DL-controlled notification activation, opt-out, idempotency, and re-opt-in with full audit trails', async () => {
    const db = createStage2MockDb([{ id: 20, sponsor_code: 'DL20', is_active: true }]);
    const issued = await issueVerificationToken({ downlineId: 20, authorized: true }, db.deps());
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    const bound = await consumeVerificationToken(
      { token: issued.token, telegramContext: makeTrustedCtx('777888999') },
      db.deps()
    );
    assert.equal(bound.ok, true);
    assert.equal(db.state.accounts[0].notifications_enabled, false);

    // Explicit activation by verified DL
    const activated = await activateDlTelegramNotifications(
      {
        telegramContext: makeTrustedCtx('777888999', { telegramUpdateId: 'upd-201' }),
        expectedDownlineId: 20,
      },
      db.deps(new Date('2026-12-19T12:05:00.000Z'))
    );
    assert.equal(activated.ok, true);
    if (!activated.ok) return;
    assert.equal(activated.changed, true);
    assert.equal(activated.account.notificationsEnabled, true);
    assert.equal(activated.account.optedOut, false);

    // Idempotent second activation emits no duplicate change
    const dupActivate = await activateDlTelegramNotifications(
      { telegramContext: makeTrustedCtx('777888999', { telegramUpdateId: 'upd-202' }) },
      db.deps(new Date('2026-12-19T12:06:00.000Z'))
    );
    assert.equal(dupActivate.ok, true);
    if (dupActivate.ok) assert.equal(dupActivate.changed, false);

    // Opt-out by verified DL
    const optOut = await optOutDlTelegramNotifications(
      {
        telegramContext: makeTrustedCtx('777888999', { telegramUpdateId: 'upd-203' }),
        reasonCode: 'DL_CMD_STOP',
      },
      db.deps(new Date('2026-12-19T12:10:00.000Z'))
    );
    assert.equal(optOut.ok, true);
    if (!optOut.ok) return;
    assert.equal(optOut.changed, true);
    assert.equal(optOut.account.notificationsEnabled, false);
    assert.equal(optOut.account.optedOut, true);
    assert.equal(optOut.account.optOutReason, 'DL_CMD_STOP');
    assert.ok(db.state.auditEvents.some((e) => e.event_type === 'opt_out_stop' && e.actor === 'dl'));

    // Explicit re-opt-in after earlier opt-out
    const reOptIn = await setDlTelegramNotificationPreference(
      {
        telegramContext: makeTrustedCtx('777888999', { telegramUpdateId: 'upd-204' }),
        enabled: true,
      },
      db.deps(new Date('2026-12-19T12:20:00.000Z'))
    );
    assert.equal(reOptIn.ok, true);
    if (!reOptIn.ok) return;
    assert.equal(reOptIn.changed, true);
    assert.equal(reOptIn.account.notificationsEnabled, true);
    assert.equal(reOptIn.account.optedOut, false);
    assert.equal(reOptIn.account.optedOutAt, null);
    assert.ok(
      db.state.auditEvents.some(
        (e) =>
          e.event_type === 'account_reactivated' &&
          e.actor === 'dl' &&
          e.reason_code === 'DL_OPT_IN_AFTER_OPT_OUT'
      )
    );
  });

  it('rejects untrusted, bot, non-private, and mismatched Telegram identities across DL preference and lifecycle actions', async () => {
    const db = createStage2MockDb([
      { id: 30, sponsor_code: 'DL30', is_active: true },
      { id: 31, sponsor_code: 'DL31', is_active: true },
    ]);
    const issued = await issueVerificationToken({ downlineId: 30, authorized: true }, db.deps());
    assert.equal(issued.ok, true);
    if (!issued.ok) return;
    await consumeVerificationToken(
      { token: issued.token, telegramContext: makeTrustedCtx('111222333') },
      db.deps()
    );

    const badContexts: Array<{ label: string; ctx: TrustedTelegramIdentityContext | null; expectedCode: string }> = [
      { label: 'null context', ctx: null, expectedCode: 'UNTRUSTED_CONTEXT' },
      {
        label: 'spoofed source',
        ctx: { ...makeTrustedCtx('111222333'), source: 'web_client' as 'telegram_update' },
        expectedCode: 'UNTRUSTED_CONTEXT',
      },
      {
        label: 'bot user',
        ctx: makeTrustedCtx('111222333', { isBot: true }),
        expectedCode: 'BOT_ACCOUNT_REJECTED',
      },
      {
        label: 'group chat',
        ctx: makeTrustedCtx('111222333', { chatType: 'group', telegramChatId: '-100123' }),
        expectedCode: 'NON_PRIVATE_CHAT',
      },
      {
        label: 'supergroup chat',
        ctx: makeTrustedCtx('111222333', { chatType: 'supergroup', telegramChatId: '-100456' }),
        expectedCode: 'NON_PRIVATE_CHAT',
      },
      {
        label: 'channel chat',
        ctx: makeTrustedCtx('111222333', { chatType: 'channel', telegramChatId: '-100789' }),
        expectedCode: 'NON_PRIVATE_CHAT',
      },
      {
        label: 'mismatched chat/user id',
        ctx: makeTrustedCtx('111222333', { telegramChatId: '999888777' }),
        expectedCode: 'INVALID_IDENTITY',
      },
      {
        label: 'unknown user id',
        ctx: makeTrustedCtx('444555666'),
        expectedCode: 'ACCOUNT_NOT_FOUND',
      },
    ];

    for (const tc of badContexts) {
      const res = await activateDlTelegramNotifications({ telegramContext: tc.ctx }, db.deps());
      assert.equal(res.ok, false, `Expected failure for ${tc.label}`);
      if (!res.ok) assert.equal(res.code, tc.expectedCode, `Wrong code for ${tc.label}`);
    }

    // Wrong downline expectation rejected
    const wrongDl = await optOutDlTelegramNotifications(
      { telegramContext: makeTrustedCtx('111222333'), expectedDownlineId: 31 },
      db.deps()
    );
    assert.equal(wrongDl.ok, false);
    if (!wrongDl.ok) assert.equal(wrongDl.code, 'ACCOUNT_MISMATCH');

    // Wrong account expectation on DL unlink rejected
    const wrongAcct = await unlinkDlTelegramAccountByIdentity(
      { telegramContext: makeTrustedCtx('111222333'), expectedAccountId: 999 },
      db.deps()
    );
    assert.equal(wrongAcct.ok, false);
    if (!wrongAcct.ok) assert.equal(wrongAcct.code, 'ACCOUNT_MISMATCH');

    // Account state must remain completely untouched
    assert.equal(db.state.accounts[0].status, 'active');
    assert.equal(db.state.accounts[0].notifications_enabled, false);
    assert.equal(db.state.accounts[0].opted_out, false);
  });

  it('prevents admin and DL reactivation from silently overriding notification opt-out or enabling notifications', async () => {
    const db = createStage2MockDb([{ id: 40, sponsor_code: 'DL40', is_active: true }]);
    const issued = await issueVerificationToken({ downlineId: 40, authorized: true }, db.deps());
    assert.equal(issued.ok, true);
    if (!issued.ok) return;
    await consumeVerificationToken(
      { token: issued.token, telegramContext: makeTrustedCtx('888777666') },
      db.deps()
    );

    // DL opts out, then Telegram blocks the bot
    await optOutDlTelegramNotifications(
      { telegramContext: makeTrustedCtx('888777666'), reasonCode: 'DL_STOP_CMD' },
      db.deps(new Date('2026-12-19T13:00:00.000Z'))
    );
    const optedOutAt = db.state.accounts[0].opted_out_at;
    db.state.accounts[0].status = 'blocked';

    // Admin reactivates the blocked account -> opt-out MUST remain preserved & notifications FALSE
    const adminReactivated = await reactivateTelegramAccount(
      { downlineId: 40, authorized: true, actor: 'admin', reasonCode: 'ADMIN_REACTIVATED' },
      db.deps(new Date('2026-12-19T13:10:00.000Z'))
    );
    assert.equal(adminReactivated.ok, true);
    if (!adminReactivated.ok) return;
    assert.equal(adminReactivated.status, 'active');
    assert.equal(adminReactivated.notificationsEnabled, false);
    assert.equal(adminReactivated.optedOut, true);
    assert.equal(adminReactivated.preservedOptOut, true);
    assert.equal(db.state.accounts[0].opted_out, true);
    assert.equal(db.state.accounts[0].opted_out_at, optedOutAt);
    assert.equal(db.state.accounts[0].opt_out_reason, 'DL_STOP_CMD');
    assert.equal(db.state.accounts[0].notifications_enabled, false);

    // Enabling notifications while status is blocked must fail
    db.state.accounts[0].status = 'blocked';
    const blockedEnable = await activateDlTelegramNotifications(
      { telegramContext: makeTrustedCtx('888777666') },
      db.deps()
    );
    assert.equal(blockedEnable.ok, false);
    if (!blockedEnable.ok) assert.equal(blockedEnable.code, 'ACCOUNT_BLOCKED');

    // DL self-reactivation from blocked keeps notifications disabled and preserves opt-out
    const dlReactivated = await reactivateDlTelegramAccountByIdentity(
      { telegramContext: makeTrustedCtx('888777666') },
      db.deps(new Date('2026-12-19T13:20:00.000Z'))
    );
    assert.equal(dlReactivated.ok, true);
    if (!dlReactivated.ok) return;
    assert.equal(dlReactivated.account.status, 'active');
    assert.equal(dlReactivated.account.notificationsEnabled, false);
    assert.equal(dlReactivated.account.optedOut, true);

    // DL self-unlink succeeds cleanly
    const dlUnlinked = await unlinkDlTelegramAccountByIdentity(
      { telegramContext: makeTrustedCtx('888777666') },
      db.deps(new Date('2026-12-19T13:30:00.000Z'))
    );
    assert.equal(dlUnlinked.ok, true);
    if (dlUnlinked.ok) {
      assert.equal(dlUnlinked.account.status, 'unbound');
      assert.equal(dlUnlinked.account.notificationsEnabled, false);
    }
  });

  it('preserves blocked_provider_unavailable safeguards, admin-only API boundaries, and zero browser token persistence', async () => {
    // 1. Even for an active verified DL, provider availability remains conservatively blocked in Stage 2
    const eligibility = await isDownlineTelegramEligible(
      {
        id: 1,
        slot_number: 1,
        sponsor_code: 'DL01',
        member_id: '910000000001',
        member_name: 'Test Leader',
        whatsapp_phone: '919800000001',
        city: 'Mumbai',
        is_active: true,
        leads_assigned_count: 0,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        updated_at: '2026-12-19T00:00:00.000Z',
      },
      { query: async () => ({ rows: [], rowCount: 0 }) }
    );
    assert.equal(eligibility.allowed, false);
    assert.ok(isTelegramUnavailableReason(eligibility.reasonCode));

    // 2. Requeue of blocked_provider_unavailable job remains refused unless telegramOperational=true
    const fakeJob: Partial<WhatsAppOutboundJobRow> = {
      id: 77,
      job_key: 'downline_lead_alert:lead:1',
      channel: 'telegram',
      recipient_role: 'downline',
      workflow: 'downline_lead_alert',
      status: 'blocked_provider_unavailable',
      lead_id: 1,
      payload: { variables: {} },
    };
    const reconcileRes = await reconcileOutboundWhatsAppJob(
      77,
      'requeue_retry',
      {},
      {
        async query<T>() {
          return { rows: [fakeJob] as T[], rowCount: 1 };
        },
      }
    );
    assert.equal(reconcileRes.found, true);
    assert.equal(reconcileRes.blocked, true);
    assert.equal(reconcileRes.status, 'blocked_provider_unavailable');

    // 3. Static boundary checks on server.ts and UI components
    const serverSrc = await fs.readFile(path.resolve('server.ts'), 'utf8');
    // Stage 3 mounts /api/webhooks/telegram; no unauthenticated DL preference HTTP route exists
    assert.match(serverSrc, /\/api\/webhooks\/telegram/);
    assert.equal(/telegram\/preferences/i.test(serverSrc), false);
    assert.match(serverSrc, /outboundDeliveryActivated:\s*availability\.deliveryAvailable/);
    assert.match(serverSrc, /webhookRegistered:\s*availability\.webhookRegistered/);
    assert.match(serverSrc, /TELEGRAM_NOT_CONFIGURED/);
    assert.match(serverSrc, /OPT_OUT_PROTECTED/);
    assert.match(serverSrc, /Cache-Control['"],\s*['"]no-store['"]/);

    const dialogSrc = await fs.readFile(
      path.resolve('src/components/DownlineTelegramDialog.tsx'),
      'utf8'
    );
    assert.equal(/localStorage|sessionStorage/.test(dialogSrc), false);
    assert.match(dialogSrc, /setGeneratedLink\(null\)/);
    assert.match(dialogSrc, /cache:\s*'no-store'/);

    const adminSrc = await fs.readFile(path.resolve('src/pages/AdminDashboard.tsx'), 'utf8');
    assert.match(adminSrc, /DownlineTelegramDialog/);
    assert.match(adminSrc, /getTelegramStateMeta/);
  });
});
