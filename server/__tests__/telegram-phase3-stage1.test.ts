import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { QueryRunner } from '../db.ts';
import {
  buildTelegramDeepLink,
  getTelegramConfigSummary,
  getTelegramServerSecrets,
  isTelegramConfigured,
  logTelegramConfigStatus,
  redactTelegramSecrets,
  validateTelegramConfig,
} from '../telegramConfig.ts';
import {
  consumeVerificationToken,
  deriveRateLimitAdvisoryLockKey,
  type DlTelegramAccountRecord,
  type DlTelegramAuditEventRecord,
  type DlTelegramTokenRecord,
  findActiveTelegramAccountByUserId,
  hashVerificationToken,
  issueVerificationToken,
  PUBLIC_PRIVATE_CHAT_ERROR,
  PUBLIC_RATE_LIMIT_ERROR,
  PUBLIC_VERIFICATION_ERROR,
  reactivateTelegramAccount,
  refreshTelegramUsernameMetadata,
  sanitizeAuditDetails,
  unlinkTelegramAccount,
  verifyTokenHashConstantTime,
} from '../telegramVerification.ts';

interface MockDownline {
  id: number;
  sponsor_code: string;
  is_active: boolean;
}

interface MockAttempt {
  id: number;
  rate_key: string;
  telegram_user_id: string | null;
  telegram_chat_id: string | null;
  success: boolean;
  attempted_at: string;
}

interface MockState {
  downlines: MockDownline[];
  tokens: DlTelegramTokenRecord[];
  accounts: DlTelegramAccountRecord[];
  auditEvents: DlTelegramAuditEventRecord[];
  attempts: MockAttempt[];
  nextTokenId: number;
  nextAccountId: number;
  nextAuditId: number;
  nextAttemptId: number;
}

function cloneState(s: MockState): MockState {
  return {
    downlines: s.downlines.map((d) => ({ ...d })),
    tokens: s.tokens.map((t) => ({ ...t, metadata: { ...t.metadata } })),
    accounts: s.accounts.map((a) => ({ ...a })),
    auditEvents: s.auditEvents.map((e) => ({ ...e, details: { ...e.details } })),
    attempts: s.attempts.map((a) => ({ ...a })),
    nextTokenId: s.nextTokenId,
    nextAccountId: s.nextAccountId,
    nextAuditId: s.nextAuditId,
    nextAttemptId: s.nextAttemptId,
  };
}

function createMockTelegramDb(
  initialDownlines: MockDownline[],
  options: {
    failOnQuery?: (sql: string, params: unknown[]) => Error | null;
    simulateConcurrentDelayMs?: number;
  } = {}
) {
  let state: MockState = {
    downlines: initialDownlines.map((d) => ({ ...d })),
    tokens: [],
    accounts: [],
    auditEvents: [],
    attempts: [],
    nextTokenId: 1,
    nextAccountId: 1,
    nextAuditId: 1,
    nextAttemptId: 1,
  };

  let txQueue = Promise.resolve();
  const advisoryLockLog: string[] = [];

  function enforceAuditTrigger(
    op: 'UPDATE' | 'DELETE',
    targetState: MockState,
    oldRow: DlTelegramAuditEventRecord,
    newRow?: DlTelegramAuditEventRecord
  ): void {
    if (op === 'DELETE') {
      throw new Error('dl_telegram_audit_events is append-only; DELETE is forbidden');
    }
    if (!newRow) return;
    if (
      oldRow.id !== newRow.id ||
      oldRow.event_type !== newRow.event_type ||
      oldRow.actor !== newRow.actor ||
      oldRow.reason_code !== newRow.reason_code ||
      String(oldRow.telegram_user_id) !== String(newRow.telegram_user_id) ||
      String(oldRow.telegram_chat_id) !== String(newRow.telegram_chat_id) ||
      oldRow.telegram_update_id !== newRow.telegram_update_id ||
      JSON.stringify(oldRow.details) !== JSON.stringify(newRow.details) ||
      String(oldRow.created_at) !== String(newRow.created_at)
    ) {
      throw new Error('dl_telegram_audit_events is append-only; immutable columns cannot be modified');
    }
    if (newRow.downline_id !== oldRow.downline_id) {
      if (
        newRow.downline_id !== null ||
        targetState.downlines.some((d) => d.id === oldRow.downline_id)
      ) {
        throw new Error(
          'dl_telegram_audit_events is append-only; downline_id cannot be modified while parent exists'
        );
      }
    }
    if (newRow.telegram_account_id !== oldRow.telegram_account_id) {
      if (
        newRow.telegram_account_id !== null ||
        targetState.accounts.some((a) => a.id === oldRow.telegram_account_id)
      ) {
        throw new Error(
          'dl_telegram_audit_events is append-only; telegram_account_id cannot be modified while parent exists'
        );
      }
    }
    if (newRow.verification_token_id !== oldRow.verification_token_id) {
      if (
        newRow.verification_token_id !== null ||
        targetState.tokens.some((t) => t.id === oldRow.verification_token_id)
      ) {
        throw new Error(
          'dl_telegram_audit_events is append-only; verification_token_id cannot be modified while parent exists'
        );
      }
    }
  }

  function makeRunner(getState: () => MockState): QueryRunner {
    return {
      async query(text, params = []) {
        const targetState = getState();
        const sql = text.replace(/\s+/g, ' ').trim();
        if (options.failOnQuery) {
          const injected = options.failOnQuery(sql, params);
          if (injected) throw injected;
        }

        if (/^SELECT pg_advisory_xact_lock\(\$1::bigint\)/i.test(sql)) {
          advisoryLockLog.push(String(params[0]));
          return { rows: [{ pg_advisory_xact_lock: '' }] as never[], rowCount: 1 };
        }

        if (/^DELETE FROM downlines WHERE id = \$1/i.test(sql)) {
          const dlId = Number(params[0]);
          const idx = targetState.downlines.findIndex((d) => d.id === dlId);
          if (idx < 0) return { rows: [], rowCount: 0 };
          targetState.downlines.splice(idx, 1);
          // Simulate PostgreSQL ON DELETE CASCADE + ON DELETE SET NULL housekeeping
          const deletedTokenIds = new Set(
            targetState.tokens.filter((t) => t.downline_id === dlId).map((t) => t.id)
          );
          targetState.tokens = targetState.tokens.filter((t) => t.downline_id !== dlId);
          const deletedAcctIds = new Set(
            targetState.accounts.filter((a) => a.downline_id === dlId).map((a) => a.id)
          );
          targetState.accounts = targetState.accounts.filter((a) => a.downline_id !== dlId);
          for (const evt of targetState.auditEvents) {
            if (evt.downline_id === dlId) {
              const next = { ...evt, downline_id: null };
              enforceAuditTrigger('UPDATE', targetState, evt, next);
              evt.downline_id = null;
            }
            if (evt.telegram_account_id !== null && deletedAcctIds.has(evt.telegram_account_id)) {
              const next = { ...evt, telegram_account_id: null };
              enforceAuditTrigger('UPDATE', targetState, evt, next);
              evt.telegram_account_id = null;
            }
            if (
              evt.verification_token_id !== null &&
              deletedTokenIds.has(evt.verification_token_id)
            ) {
              const next = { ...evt, verification_token_id: null };
              enforceAuditTrigger('UPDATE', targetState, evt, next);
              evt.verification_token_id = null;
            }
          }
          return { rows: [{ id: dlId }] as never[], rowCount: 1 };
        }

        if (/^DELETE FROM dl_telegram_audit_events WHERE id = \$1/i.test(sql)) {
          const evt = targetState.auditEvents.find((e) => e.id === Number(params[0]));
          if (!evt) return { rows: [], rowCount: 0 };
          enforceAuditTrigger('DELETE', targetState, evt);
          return { rows: [], rowCount: 0 };
        }

        if (/^UPDATE dl_telegram_audit_events SET/i.test(sql)) {
          const evt = targetState.auditEvents.find((e) => e.id === Number(params[0]));
          if (!evt) return { rows: [], rowCount: 0 };
          const next: DlTelegramAuditEventRecord = { ...evt };
          if (/SET downline_id = NULL/i.test(sql)) next.downline_id = null;
          if (/SET telegram_account_id = NULL/i.test(sql)) next.telegram_account_id = null;
          if (/SET verification_token_id = NULL/i.test(sql)) next.verification_token_id = null;
          if (/SET reason_code =/i.test(sql)) next.reason_code = String(params[1]);
          enforceAuditTrigger('UPDATE', targetState, evt, next);
          Object.assign(evt, next);
          return { rows: [{ ...evt }] as never[], rowCount: 1 };
        }

        if (/^SELECT id, sponsor_code, is_active FROM downlines WHERE id = \$1/i.test(sql) ||
            /^SELECT id, is_active FROM downlines WHERE id = \$1/i.test(sql)) {
          const found = targetState.downlines.find((d) => d.id === Number(params[0]));
          return { rows: (found ? [{ ...found }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^SELECT id, status FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql) ||
            /^SELECT id FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql) ||
            /^SELECT \* FROM dl_telegram_accounts WHERE downline_id = \$1 AND status <> 'unbound'/i.test(sql)) {
          const found = targetState.accounts.find(
            (a) => a.downline_id === Number(params[0]) && a.status !== 'unbound'
          );
          return { rows: (found ? [{ ...found }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^SELECT id, downline_id FROM dl_telegram_accounts WHERE \(telegram_user_id = \$1 OR telegram_chat_id = \$2\) AND status <> 'unbound'/i.test(sql)) {
          const uid = String(params[0]);
          const cid = String(params[1]);
          const found = targetState.accounts.find(
            (a) =>
              a.status !== 'unbound' &&
              (String(a.telegram_user_id) === uid || String(a.telegram_chat_id) === cid)
          );
          return { rows: (found ? [{ id: found.id, downline_id: found.downline_id }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^SELECT \* FROM dl_telegram_accounts WHERE telegram_user_id = \$1 AND status <> 'unbound'/i.test(sql)) {
          const uid = String(params[0]);
          const found = targetState.accounts.find(
            (a) => a.status !== 'unbound' && String(a.telegram_user_id) === uid
          );
          return { rows: (found ? [{ ...found }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^UPDATE dl_telegram_verification_tokens SET revoked_at = \$2/i.test(sql)) {
          const dlId = Number(params[0]);
          const revokedAt = String(params[1]);
          const revoked: Array<{ id: number }> = [];
          for (const tok of targetState.tokens) {
            if (tok.downline_id === dlId && tok.used_at === null && tok.revoked_at === null) {
              tok.revoked_at = revokedAt;
              tok.revoke_reason = 'superseded';
              revoked.push({ id: tok.id });
            }
          }
          return { rows: revoked as never[], rowCount: revoked.length };
        }

        if (/^INSERT INTO dl_telegram_verification_tokens/i.test(sql)) {
          const tokenHash = String(params[1]);
          if (targetState.tokens.some((t) => t.token_hash === tokenHash)) {
            const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
            err.code = '23505';
            throw err;
          }
          const id = targetState.nextTokenId++;
          const row: DlTelegramTokenRecord = {
            id,
            downline_id: Number(params[0]),
            token_hash: tokenHash,
            code_hint: params[2] ? String(params[2]) : null,
            created_by: String(params[3]),
            delivery_channel: params[4] ? String(params[4]) : null,
            expires_at: String(params[5]),
            used_at: null,
            consumed_by_telegram_user_id: null,
            revoked_at: null,
            revoke_reason: null,
            metadata: JSON.parse(String(params[6] || '{}')) as Record<string, unknown>,
            created_at: String(params[7]),
          };
          targetState.tokens.push(row);
          return { rows: [{ id }] as never[], rowCount: 1 };
        }

        if (/^SELECT id, downline_id FROM dl_telegram_verification_tokens WHERE token_hash = \$1/i.test(sql)) {
          const hash = String(params[0]);
          const found = targetState.tokens.find((t) => t.token_hash === hash);
          return {
            rows: (found ? [{ id: found.id, downline_id: found.downline_id }] : []) as never[],
            rowCount: found ? 1 : 0,
          };
        }

        if (/^SELECT \* FROM dl_telegram_verification_tokens WHERE id = \$1 AND token_hash = \$2/i.test(sql)) {
          const id = Number(params[0]);
          const hash = String(params[1]);
          const found = targetState.tokens.find((t) => t.id === id && t.token_hash === hash);
          return { rows: (found ? [{ ...found }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^SELECT \* FROM dl_telegram_verification_tokens WHERE token_hash = \$1/i.test(sql)) {
          const hash = String(params[0]);
          const found = targetState.tokens.find((t) => t.token_hash === hash);
          return { rows: (found ? [{ ...found }] : []) as never[], rowCount: found ? 1 : 0 };
        }

        if (/^UPDATE dl_telegram_verification_tokens SET used_at = \$2/i.test(sql)) {
          const tokId = Number(params[0]);
          const nowIso = String(params[1]);
          const nowMs = Date.parse(nowIso);
          const userId = String(params[2]);
          const tok = targetState.tokens.find((t) => t.id === tokId);
          if (
            tok &&
            tok.used_at === null &&
            tok.revoked_at === null &&
            Date.parse(String(tok.expires_at)) > nowMs
          ) {
            tok.used_at = nowIso;
            tok.consumed_by_telegram_user_id = userId;
            return { rows: [{ id: tok.id }] as never[], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }

        if (/^INSERT INTO dl_telegram_accounts/i.test(sql)) {
          const dlId = Number(params[0]);
          const uid = String(params[1]);
          const cid = String(params[2]);
          const status: DlTelegramAccountRecord['status'] =
            params[6] === 'unbound' ? 'unbound' : params[6] === 'blocked' ? 'blocked' : 'active';
          if (status !== 'unbound' && uid !== cid) {
            const err = new Error(
              'new row for relation "dl_telegram_accounts" violates check constraint "chk_dl_telegram_accounts_private_chat"'
            ) as Error & { code: string };
            err.code = '23514';
            throw err;
          }
          const conflict =
            status !== 'unbound' &&
            targetState.accounts.some(
              (a) =>
                a.status !== 'unbound' &&
                (a.downline_id === dlId ||
                  String(a.telegram_user_id) === uid ||
                  String(a.telegram_chat_id) === cid)
            );
          if (conflict) {
            const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
            err.code = '23505';
            throw err;
          }
          const id = targetState.nextAccountId++;
          const nowIso = String(params[4]);
          const row: DlTelegramAccountRecord = {
            id,
            downline_id: dlId,
            telegram_user_id: uid,
            telegram_chat_id: cid,
            telegram_username: params[3] ? String(params[3]) : null,
            status,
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
          targetState.accounts.push(row);
          return { rows: [{ ...row }] as never[], rowCount: 1 };
        }

        if (/^UPDATE dl_telegram_accounts SET status = 'unbound'/i.test(sql)) {
          const dlId = Number(params[0]);
          const nowIso = String(params[1]);
          const acct = targetState.accounts.find((a) => a.downline_id === dlId && a.status !== 'unbound');
          if (!acct) return { rows: [], rowCount: 0 };
          acct.status = 'unbound';
          acct.notifications_enabled = false;
          acct.unbound_at = nowIso;
          acct.updated_at = nowIso;
          return { rows: [{ ...acct }] as never[], rowCount: 1 };
        }

        if (/^UPDATE dl_telegram_accounts SET status = 'active'/i.test(sql)) {
          const acctId = Number(params[0]);
          const nowIso = String(params[1]);
          const acct = targetState.accounts.find((a) => a.id === acctId);
          if (!acct) return { rows: [], rowCount: 0 };
          acct.status = 'active';
          acct.opted_out = false;
          acct.notifications_enabled = false;
          acct.reactivated_at = nowIso;
          acct.updated_at = nowIso;
          return { rows: [{ ...acct }] as never[], rowCount: 1 };
        }

        if (/^UPDATE dl_telegram_accounts SET telegram_username = \$2/i.test(sql)) {
          const uid = String(params[0]);
          const acct = targetState.accounts.find(
            (a) => a.status !== 'unbound' && String(a.telegram_user_id) === uid
          );
          if (!acct) return { rows: [], rowCount: 0 };
          acct.telegram_username = params[1] ? String(params[1]) : null;
          acct.updated_at = new Date().toISOString();
          return { rows: [{ id: acct.id }] as never[], rowCount: 1 };
        }

        if (/^INSERT INTO dl_telegram_audit_events/i.test(sql)) {
          const id = targetState.nextAuditId++;
          const evt: DlTelegramAuditEventRecord = {
            id,
            downline_id: params[0] === null ? null : Number(params[0]),
            telegram_account_id: params[1] === null ? null : Number(params[1]),
            verification_token_id: params[2] === null ? null : Number(params[2]),
            telegram_user_id: params[3] === null ? null : String(params[3]),
            telegram_chat_id: params[4] === null ? null : String(params[4]),
            event_type: String(params[5]) as DlTelegramAuditEventRecord['event_type'],
            actor: String(params[6]) as DlTelegramAuditEventRecord['actor'],
            reason_code: params[7] === null ? null : String(params[7]),
            telegram_update_id: params[8] === null ? null : String(params[8]),
            details: JSON.parse(String(params[9] || '{}')) as Record<string, unknown>,
            created_at: new Date().toISOString(),
          };
          targetState.auditEvents.push(evt);
          return { rows: [{ id }] as never[], rowCount: 1 };
        }

        if (/^SELECT COUNT\(\*\)::text AS attempt_count FROM dl_telegram_verification_attempts/i.test(sql)) {
          const isArrayMatch = /rate_key = ANY/i.test(sql);
          const keys = isArrayMatch
            ? new Set((params[0] as string[]) || [])
            : new Set([String(params[0])]);
          const startMs = Date.parse(String(params[1]));
          const count = targetState.attempts.filter(
            (a) => !a.success && keys.has(a.rate_key) && Date.parse(a.attempted_at) >= startMs
          ).length;
          return { rows: [{ attempt_count: String(count) }] as never[], rowCount: 1 };
        }

        if (/^INSERT INTO dl_telegram_verification_attempts/i.test(sql)) {
          const id = targetState.nextAttemptId++;
          targetState.attempts.push({
            id,
            rate_key: String(params[0]),
            telegram_user_id: params[1] === null ? null : String(params[1]),
            telegram_chat_id: params[2] === null ? null : String(params[2]),
            success: Boolean(params[3]),
            attempted_at: String(params[4]),
          });
          return { rows: [{ id }] as never[], rowCount: 1 };
        }

        throw new Error(`Unexpected SQL in Telegram mock DB: ${sql}`);
      },
    };
  }

  return {
    get state() {
      return state;
    },
    get advisoryLockLog() {
      return advisoryLockLog;
    },
    runner: makeRunner(() => state),
    get runnerLive(): QueryRunner {
      return makeRunner(() => state);
    },
    createConnection(): {
      runner: QueryRunner;
      withTransaction<T>(fn: (client: QueryRunner) => Promise<T>): Promise<T>;
    } {
      // Independent connection handle sharing committed state + serialized tx/advisory lock queue
      return {
        runner: makeRunner(() => state),
        withTransaction: <T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> => {
          const run = txQueue.then(async () => {
            if (options.simulateConcurrentDelayMs) {
              await new Promise((r) => setTimeout(r, options.simulateConcurrentDelayMs));
            }
            const working = cloneState(state);
            const result = await fn(makeRunner(() => working));
            state = working;
            return result;
          });
          txQueue = run.then(
            () => undefined,
            () => undefined
          );
          return run;
        },
      };
    },
    withTransaction<T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> {
      // Serialize transactions like PostgreSQL SELECT ... FOR UPDATE with full snapshot rollback on throw.
      const run = txQueue.then(async () => {
        if (options.simulateConcurrentDelayMs) {
          await new Promise((r) => setTimeout(r, options.simulateConcurrentDelayMs));
        }
        const working = cloneState(state);
        const result = await fn(makeRunner(() => working));
        state = working;
        return result;
      });
      txQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

const VALID_TEST_ENV = {
  TELEGRAM_BOT_TOKEN: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_test',
  TELEGRAM_WEBHOOK_SECRET: 'tg_whsec_random_secret_token_9876543210',
  TELEGRAM_BOT_USERNAME: 'CrestlineTestBot',
  TELEGRAM_VERIFICATION_TTL_MINUTES: '60',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

describe('Telegram Phase 3 Stage 1: Configuration & Secret Safety', () => {
  it('validates complete config safely without exposing secrets in summary or logs', () => {
    const summary = getTelegramConfigSummary(VALID_TEST_ENV);
    assert.equal(summary.configured, true);
    assert.equal(summary.valid, true);
    assert.equal(summary.botTokenConfigured, true);
    assert.equal(summary.webhookSecretConfigured, true);
    assert.equal(summary.botUsername, 'CrestlineTestBot');
    assert.equal(summary.verificationTtlMinutes, 60);
    assert.equal(summary.notificationsEnabled, false);
    assert.equal(isTelegramConfigured(VALID_TEST_ENV), true);

    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes(VALID_TEST_ENV.TELEGRAM_BOT_TOKEN), false);
    assert.equal(serialized.includes(VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET), false);

    const logs: string[] = [];
    logTelegramConfigStatus(VALID_TEST_ENV, {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].includes(VALID_TEST_ENV.TELEGRAM_BOT_TOKEN), false);
    assert.equal(logs[0].includes(VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET), false);
    assert.match(logs[0], /outboundDelivery=disabled_stage_1/);

    const secrets = getTelegramServerSecrets(VALID_TEST_ENV);
    assert.equal(secrets.botToken, VALID_TEST_ENV.TELEGRAM_BOT_TOKEN);
    assert.equal(secrets.webhookSecret, VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET);
  });

  it('11. handles missing and malformed Telegram configuration gracefully without throwing or leaking values', () => {
    const missing = validateTelegramConfig({});
    assert.equal(missing.configured, false);
    assert.equal(missing.valid, false);
    assert.deepEqual(missing.missingKeys, [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_WEBHOOK_SECRET',
      'TELEGRAM_BOT_USERNAME',
    ]);
    assert.equal(isTelegramConfigured({}), false);
    assert.match(missing.warnings[0], /Lead WANotifier WhatsApp messaging is unaffected/);
    assert.equal(getTelegramServerSecrets({}).botToken, null);
    assert.equal(getTelegramServerSecrets({}).webhookSecret, null);

    const badEnv = {
      TELEGRAM_BOT_TOKEN: 'bad_secret_value_should_not_echo',
      TELEGRAM_WEBHOOK_SECRET: 'short!bad',
      TELEGRAM_BOT_USERNAME: 'x',
      TELEGRAM_VERIFICATION_TTL_MINUTES: '1',
    };
    const bad = validateTelegramConfig(badEnv);
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.length >= 4);
    const joined = bad.errors.join(' ');
    assert.equal(joined.includes(badEnv.TELEGRAM_BOT_TOKEN), false);
    assert.equal(joined.includes(badEnv.TELEGRAM_WEBHOOK_SECRET), false);

    const redacted = redactTelegramSecrets(
      `Failed calling https://api.telegram.org/bot${VALID_TEST_ENV.TELEGRAM_BOT_TOKEN}/sendMessage secret=${VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET}`,
      VALID_TEST_ENV
    );
    assert.equal(redacted.includes(VALID_TEST_ENV.TELEGRAM_BOT_TOKEN), false);
    assert.equal(redacted.includes(VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET), false);

    assert.equal(
      buildTelegramDeepLink('valid_token_abcdefghijklmnopqrstuvwxyz12345', '@CrestlineTestBot'),
      'https://t.me/CrestlineTestBot?start=valid_token_abcdefghijklmnopqrstuvwxyz12345'
    );
    assert.equal(buildTelegramDeepLink('valid_token', ''), null);
  });
});

describe('Telegram Phase 3 Stage 1: Verification Service & Security Rules', () => {
  it('1, 10 & 14. succeeds in private chat, hashes tokens, disables outbound delivery, and writes clean audit events', async () => {
    const db = createMockTelegramDb([{ id: 10, sponsor_code: 'DL10', is_active: true }]);
    let now = new Date('2026-12-19T12:00:00.000Z');
    const deps = {
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      getNow: () => now,
      env: VALID_TEST_ENV,
    };

    // Unauthorized issuance must fail
    const unauth = await issueVerificationToken({ downlineId: 10, authorized: false }, deps);
    assert.equal(unauth.ok, false);
    if (!unauth.ok) assert.equal(unauth.code, 'UNAUTHORIZED');

    const issued = await issueVerificationToken({ downlineId: 10, authorized: true }, deps);
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    assert.ok(issued.token.length >= 40);
    assert.ok(issued.deepLink?.startsWith('https://t.me/CrestlineTestBot?start='));
    const storedToken = db.state.tokens[0];
    assert.equal(storedToken.token_hash, hashVerificationToken(issued.token));
    assert.equal(JSON.stringify(storedToken).includes(issued.token), false);
    assert.equal(verifyTokenHashConstantTime(storedToken.token_hash, hashVerificationToken(issued.token)), true);
    assert.equal(verifyTokenHashConstantTime('0'.repeat(64), storedToken.token_hash), false);

    // Advance 5 minutes and redeem from private Telegram chat
    now = new Date('2026-12-19T12:05:00.000Z');
    const verified = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 900100200,
          telegramChatId: 900100200,
          chatType: 'private',
          isBot: false,
          telegramUsername: '@dl_initial_handle',
          telegramUpdateId: 'upd-1',
        },
      },
      { ...deps, runner: db.runnerLive }
    );

    assert.equal(verified.ok, true);
    if (!verified.ok) return;
    assert.equal(verified.downlineId, 10);
    assert.equal(verified.account.telegramUserId, '900100200');
    assert.equal(verified.account.telegramChatId, '900100200');
    assert.equal(verified.account.telegramUsername, 'dl_initial_handle');
    assert.equal(verified.account.status, 'active');
    assert.equal(verified.account.notificationsEnabled, false);
    assert.ok(db.state.tokens[0].used_at !== null);

    // Check audit events & confirm zero plaintext tokens or secrets leaked
    const eventTypes = db.state.auditEvents.map((e) => e.event_type);
    assert.deepEqual(eventTypes, ['token_issued', 'verification_succeeded', 'account_bound']);
    const auditJson = JSON.stringify(db.state.auditEvents);
    assert.equal(auditJson.includes(issued.token), false);
    assert.equal(auditJson.includes(VALID_TEST_ENV.TELEGRAM_BOT_TOKEN), false);
    assert.equal(auditJson.includes(VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET), false);
    assert.equal(auditJson.includes(storedToken.token_hash), false);
  });

  it('2, 3 & 4. rejects invalid, expired, superseded, and reused tokens with generic public errors', async () => {
    const db = createMockTelegramDb([{ id: 1, sponsor_code: 'DL01', is_active: true }]);
    let now = new Date('2026-12-19T12:00:00.000Z');
    const getDeps = () => ({
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      getNow: () => now,
      env: VALID_TEST_ENV,
      rateLimitMaxAttempts: 20,
    });
    const ctx = {
      source: 'telegram_update' as const,
      telegramUserId: 111222333,
      telegramChatId: 111222333,
      chatType: 'private' as const,
    };

    // Invalid format & unknown token
    const badFmt = await consumeVerificationToken({ token: 'short', telegramContext: ctx }, getDeps());
    assert.equal(badFmt.ok, false);
    if (!badFmt.ok) {
      assert.equal(badFmt.code, 'INVALID_TOKEN');
      assert.equal(badFmt.error, PUBLIC_VERIFICATION_ERROR);
    }

    const unknown = await consumeVerificationToken(
      { token: 'a'.repeat(43), telegramContext: ctx },
      getDeps()
    );
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.error, PUBLIC_VERIFICATION_ERROR);

    // Issue token 1, then supersede with token 2 (ttl=10m)
    const tok1 = await issueVerificationToken({ downlineId: 1, authorized: true, ttlMinutes: 10 }, getDeps());
    const tok2 = await issueVerificationToken({ downlineId: 1, authorized: true, ttlMinutes: 10 }, getDeps());
    assert.ok(tok1.ok && tok2.ok);
    if (!tok1.ok || !tok2.ok) return;
    assert.equal(tok2.revokedPreviousCount, 1);

    const revokedUse = await consumeVerificationToken({ token: tok1.token, telegramContext: ctx }, getDeps());
    assert.equal(revokedUse.ok, false);
    if (!revokedUse.ok) assert.equal(revokedUse.error, PUBLIC_VERIFICATION_ERROR);
    assert.ok(db.state.auditEvents.some((e) => e.reason_code === 'TOKEN_REVOKED'));

    // Expire token 2
    now = new Date('2026-12-19T12:11:00.000Z');
    const expiredUse = await consumeVerificationToken({ token: tok2.token, telegramContext: ctx }, getDeps());
    assert.equal(expiredUse.ok, false);
    if (!expiredUse.ok) assert.equal(expiredUse.error, PUBLIC_VERIFICATION_ERROR);
    assert.ok(db.state.auditEvents.some((e) => e.reason_code === 'TOKEN_EXPIRED'));

    // Issue fresh token 3, redeem once, then attempt reuse
    const tok3 = await issueVerificationToken({ downlineId: 1, authorized: true, ttlMinutes: 60 }, getDeps());
    assert.ok(tok3.ok);
    if (!tok3.ok) return;
    const first = await consumeVerificationToken({ token: tok3.token, telegramContext: ctx }, getDeps());
    assert.equal(first.ok, true);

    const reuse = await consumeVerificationToken({ token: tok3.token, telegramContext: ctx }, getDeps());
    assert.equal(reuse.ok, false);
    if (!reuse.ok) assert.equal(reuse.error, PUBLIC_VERIFICATION_ERROR);
    assert.ok(db.state.auditEvents.some((e) => e.reason_code === 'TOKEN_ALREADY_USED'));
  });

  it('5. prevents concurrent token redemption from binding twice', async () => {
    const db = createMockTelegramDb([{ id: 2, sponsor_code: 'DL02', is_active: true }], {
      simulateConcurrentDelayMs: 10,
    });
    const issued = await issueVerificationToken(
      { downlineId: 2, authorized: true },
      { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
    );
    assert.ok(issued.ok);
    if (!issued.ok) return;

    const [r1, r2] = await Promise.all([
      consumeVerificationToken(
        {
          token: issued.token,
          telegramContext: {
            source: 'telegram_update',
            telegramUserId: 500001,
            telegramChatId: 500001,
            chatType: 'private',
          },
        },
        { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
      ),
      consumeVerificationToken(
        {
          token: issued.token,
          telegramContext: {
            source: 'telegram_update',
            telegramUserId: 500002,
            telegramChatId: 500002,
            chatType: 'private',
          },
        },
        { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
      ),
    ]);

    const successes = [r1, r2].filter((r) => r.ok);
    const failures = [r1, r2].filter((r) => !r.ok);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(db.state.accounts.length, 1);
  });

  it('6. handles Telegram username changes safely using immutable numeric user ID only', async () => {
    const db = createMockTelegramDb([{ id: 3, sponsor_code: 'DL03', is_active: true }]);
    const deps = {
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      env: VALID_TEST_ENV,
    };
    const issued = await issueVerificationToken({ downlineId: 3, authorized: true }, deps);
    assert.ok(issued.ok);
    if (!issued.ok) return;

    await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 777888999,
          telegramChatId: 777888999,
          chatType: 'private',
          telegramUsername: 'old_handle',
        },
      },
      { ...deps, runner: db.runnerLive }
    );

    const updated = await refreshTelegramUsernameMetadata(777888999, 'brand_new_handle', db.runnerLive);
    assert.equal(updated, true);

    const byId = await findActiveTelegramAccountByUserId(777888999, db.runnerLive);
    assert.ok(byId);
    assert.equal(byId.downline_id, 3);
    assert.equal(byId.telegram_username, 'brand_new_handle');

    // Non-numeric username string cannot be used for identity lookup
    const byUsername = await findActiveTelegramAccountByUserId('brand_new_handle', db.runnerLive);
    assert.equal(byUsername, null);
  });

  it('7 & 8. rejects duplicate Telegram user ID and already-linked DL conflicts without consuming tokens', async () => {
    const db = createMockTelegramDb([
      { id: 1, sponsor_code: 'DL01', is_active: true },
      { id: 2, sponsor_code: 'DL02', is_active: true },
    ]);
    const getDeps = () => ({
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      env: VALID_TEST_ENV,
    });

    const tokA = await issueVerificationToken({ downlineId: 1, authorized: true }, getDeps());
    const tokB = await issueVerificationToken({ downlineId: 2, authorized: true }, getDeps());
    assert.ok(tokA.ok && tokB.ok);
    if (!tokA.ok || !tokB.ok) return;

    // Bind DL 1 to Telegram user 424242
    const bind1 = await consumeVerificationToken(
      {
        token: tokA.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 424242,
          telegramChatId: 424242,
          chatType: 'private',
        },
      },
      getDeps()
    );
    assert.equal(bind1.ok, true);

    // Attempting to issue a new token for already-linked DL 1 must be refused
    const duplicateIssue = await issueVerificationToken({ downlineId: 1, authorized: true }, getDeps());
    assert.equal(duplicateIssue.ok, false);
    if (!duplicateIssue.ok) assert.equal(duplicateIssue.code, 'DL_ALREADY_LINKED');

    // Attempting to bind DL 2 to the SAME Telegram user 424242 must fail and leave tokB unused
    const dupTg = await consumeVerificationToken(
      {
        token: tokB.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 424242,
          telegramChatId: 424242,
          chatType: 'private',
        },
      },
      getDeps()
    );
    assert.equal(dupTg.ok, false);
    if (!dupTg.ok) {
      assert.equal(dupTg.code, 'ACCOUNT_CONFLICT');
      assert.equal(dupTg.error, PUBLIC_VERIFICATION_ERROR);
    }
    const storedTokB = db.state.tokens.find((t) => t.id === tokB.tokenId);
    assert.equal(storedTokB?.used_at, null);

    // Now bind DL 2 cleanly to a different Telegram user, then unlink & verify re-bind lifecycle
    const bind2 = await consumeVerificationToken(
      {
        token: tokB.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 424243,
          telegramChatId: 424243,
          chatType: 'private',
        },
      },
      getDeps()
    );
    assert.equal(bind2.ok, true);

    const unlinkRes = await unlinkTelegramAccount({ downlineId: 1, authorized: true }, getDeps());
    assert.equal(unlinkRes.ok, true);
    assert.ok(db.state.auditEvents.some((e) => e.event_type === 'account_unlinked'));

    // Unbound account cannot be reactivated without fresh verification
    const badReactivate = await reactivateTelegramAccount({ downlineId: 1, authorized: true }, getDeps());
    assert.equal(badReactivate.ok, false);

    // Mark DL 2 account as blocked/opted-out, then reactivate (outbound remains disabled in Stage 1)
    db.state.accounts.find((a) => a.downline_id === 2)!.opted_out = true;
    const reactivated = await reactivateTelegramAccount({ downlineId: 2, authorized: true }, getDeps());
    assert.equal(reactivated.ok, true);
    assert.equal(db.state.accounts.find((a) => a.downline_id === 2)!.notifications_enabled, false);
    assert.ok(db.state.auditEvents.some((e) => e.event_type === 'account_reactivated'));
  });

  it('9. rejects group, supergroup, channel, bot, untrusted, and mismatched chat contexts', async () => {
    const db = createMockTelegramDb([{ id: 5, sponsor_code: 'DL05', is_active: true }]);
    const issued = await issueVerificationToken(
      { downlineId: 5, authorized: true },
      { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
    );
    assert.ok(issued.ok);
    if (!issued.ok) return;

    const getDeps = () => ({
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      env: VALID_TEST_ENV,
      rateLimitMaxAttempts: 20,
    });

    for (const chatType of ['group', 'supergroup', 'channel'] as const) {
      const res = await consumeVerificationToken(
        {
          token: issued.token,
          telegramContext: {
            source: 'telegram_update',
            telegramUserId: 12345,
            telegramChatId: -100999888,
            chatType,
          },
        },
        getDeps()
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, 'NON_PRIVATE_CHAT');
        assert.equal(res.error, PUBLIC_PRIVATE_CHAT_ERROR);
      }
    }

    const botRes = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 12345,
          telegramChatId: 12345,
          chatType: 'private',
          isBot: true,
        },
      },
      getDeps()
    );
    assert.equal(botRes.ok, false);
    if (!botRes.ok) assert.equal(botRes.code, 'BOT_ACCOUNT_REJECTED');

    const untrustedRes = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'client_body' as 'telegram_update',
          telegramUserId: 12345,
          telegramChatId: 12345,
          chatType: 'private',
        },
      },
      getDeps()
    );
    assert.equal(untrustedRes.ok, false);
    if (!untrustedRes.ok) assert.equal(untrustedRes.code, 'UNTRUSTED_CONTEXT');

    const mismatchRes = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 12345,
          telegramChatId: 67890,
          chatType: 'private',
        },
      },
      getDeps()
    );
    assert.equal(mismatchRes.ok, false);
    if (!mismatchRes.ok) assert.equal(mismatchRes.code, 'INVALID_IDENTITY');

    // Token must remain untouched after all rejected attempts
    assert.equal(db.state.tokens[0].used_at, null);
    assert.equal(db.state.accounts.length, 0);
  });

  it('12. rolls back token consumption if account binding or audit insert fails inside transaction', async () => {
    let shouldFail = true;
    const db = createMockTelegramDb([{ id: 6, sponsor_code: 'DL06', is_active: true }], {
      failOnQuery: (sql) => {
        if (shouldFail && /^INSERT INTO dl_telegram_accounts/i.test(sql)) {
          return new Error('Simulated DB write failure');
        }
        return null;
      },
    });
    const issued = await issueVerificationToken(
      { downlineId: 6, authorized: true },
      { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
    );
    assert.ok(issued.ok);
    if (!issued.ok) return;

    await assert.rejects(
      () =>
        consumeVerificationToken(
          {
            token: issued.token,
            telegramContext: {
              source: 'telegram_update',
              telegramUserId: 600001,
              telegramChatId: 600001,
              chatType: 'private',
            },
          },
          { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
        ),
      /Simulated DB write failure/
    );

    assert.equal(db.state.tokens[0].used_at, null);
    assert.equal(db.state.accounts.length, 0);
    // Required security audit event must survive rollback via external write
    assert.ok(db.state.auditEvents.some((e) => e.reason_code === 'TRANSACTION_ERROR'));

    // Retry after DB recovers succeeds atomically
    shouldFail = false;
    const retry = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 600001,
          telegramChatId: 600001,
          chatType: 'private',
        },
      },
      { runner: db.runnerLive, withTransaction: db.withTransaction.bind(db), env: VALID_TEST_ENV }
    );
    assert.equal(retry.ok, true);
    assert.ok(db.state.tokens[0].used_at !== null);
  });

  it('13. enforces durable verification rate limiting across sliding window', async () => {
    const db = createMockTelegramDb([{ id: 7, sponsor_code: 'DL07', is_active: true }]);
    let now = new Date('2026-12-19T12:00:00.000Z');
    const getDeps = () => ({
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      getNow: () => now,
      env: VALID_TEST_ENV,
      rateLimitMaxAttempts: 3,
      rateLimitWindowMs: 15 * 60 * 1000,
    });
    const ctx = {
      source: 'telegram_update' as const,
      telegramUserId: 7770001,
      telegramChatId: 7770001,
      chatType: 'private' as const,
    };

    for (let i = 0; i < 3; i += 1) {
      const r = await consumeVerificationToken({ token: 'b'.repeat(43), telegramContext: ctx }, getDeps());
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, 'INVALID_TOKEN');
    }

    const blocked = await consumeVerificationToken({ token: 'b'.repeat(43), telegramContext: ctx }, getDeps());
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, 'RATE_LIMITED');
      assert.equal(blocked.error, PUBLIC_RATE_LIMIT_ERROR);
    }
    assert.ok(db.state.auditEvents.some((e) => e.reason_code === 'RATE_LIMITED'));

    // After sliding window expires, verification attempts are allowed again
    now = new Date('2026-12-19T12:16:00.000Z');
    const issued = await issueVerificationToken({ downlineId: 7, authorized: true }, getDeps());
    assert.ok(issued.ok);
    if (!issued.ok) return;
    const afterWindow = await consumeVerificationToken({ token: issued.token, telegramContext: ctx }, getDeps());
    assert.equal(afterWindow.ok, true);
  });

  it('sanitizes secret-like audit fields and verifies schema/migration parity', async () => {
    const cleaned = sanitizeAuditDetails(
      {
        safeKey: 'ok',
        token: 'never-store',
        botToken: VALID_TEST_ENV.TELEGRAM_BOT_TOKEN,
        webhook_secret: VALID_TEST_ENV.TELEGRAM_WEBHOOK_SECRET,
        nested: { note: `leaked ${VALID_TEST_ENV.TELEGRAM_BOT_TOKEN}` },
      },
      VALID_TEST_ENV
    );
    assert.equal(cleaned.safeKey, 'ok');
    assert.equal('token' in cleaned, false);
    assert.equal('botToken' in cleaned, false);
    assert.equal('webhook_secret' in cleaned, false);
    assert.equal(JSON.stringify(cleaned).includes(VALID_TEST_ENV.TELEGRAM_BOT_TOKEN), false);

    const [schemaSql, dbTs, migTs, sharedMigTs, serverTs] = await Promise.all([
      fs.readFile(path.resolve('schema.sql'), 'utf8'),
      fs.readFile(path.resolve('server/db.ts'), 'utf8'),
      fs.readFile(path.resolve('scripts/migrate-telegram-phase3-stage1.ts'), 'utf8'),
      fs.readFile(path.resolve('server/telegramMigration.ts'), 'utf8'),
      fs.readFile(path.resolve('server.ts'), 'utf8'),
    ]);

    // Both server/db.ts and migrate-telegram-phase3-stage1.ts reuse shared server/telegramMigration.ts
    assert.ok(dbTs.includes('./telegramMigration.ts'));
    assert.ok(migTs.includes('../server/telegramMigration.ts'));
    assert.ok(migTs.includes('applyTelegramStage1Migration('));

    for (const identifier of [
      'dl_telegram_verification_tokens',
      'dl_telegram_accounts',
      'dl_telegram_audit_events',
      'dl_telegram_verification_attempts',
      'uq_dl_telegram_accounts_active_downline',
      'uq_dl_telegram_accounts_active_user',
      'uq_dl_telegram_accounts_active_chat',
      'prevent_dl_telegram_audit_mutation',
      'trg_dl_telegram_audit_immutable',
    ]) {
      assert.ok(schemaSql.includes(identifier), `schema.sql missing ${identifier}`);
      assert.ok(sharedMigTs.includes(identifier), `server/telegramMigration.ts missing ${identifier}`);
    }

    // Stage 3 mounts /api/webhooks/telegram with express.raw() before global express.json()
    assert.match(serverTs, /app\.post\(\s*'\/api\/webhooks\/telegram'/);
    // Ensure all 5 admin Telegram endpoints are strictly protected by requireAdminAuth
    for (const routePattern of [
      /\/api\/admin\/telegram\/status',\s*requireAdminAuth/,
      /\/api\/admin\/downlines\/:id\/telegram',\s*requireAdminAuth/,
      /\/api\/admin\/downlines\/:id\/telegram\/verification-token',\s*requireAdminAuth/,
      /\/api\/admin\/downlines\/:id\/telegram\/unlink',\s*requireAdminAuth/,
      /\/api\/admin\/downlines\/:id\/telegram\/reactivate',\s*requireAdminAuth/,
    ]) {
      assert.match(serverTs, routePattern);
    }

    // Ensure canonical lock ordering in consumeVerificationToken (advisory lock -> downlines -> token)
    const verificationSrc = await fs.readFile(path.resolve('server/telegramVerification.ts'), 'utf8');
    const consumeBody = verificationSrc.slice(verificationSrc.indexOf('export async function consumeVerificationToken'));
    const advisoryLockIdx = consumeBody.indexOf('acquireRateLimitAdvisoryLock(');
    const dlLockIdx = consumeBody.indexOf('SELECT id, is_active FROM downlines WHERE id = $1 FOR UPDATE');
    const tokenLockIdx = consumeBody.indexOf('WHERE id = $1 AND token_hash = $2');
    assert.ok(advisoryLockIdx > 0 && dlLockIdx > advisoryLockIdx && tokenLockIdx > dlLockIdx);

    // Verify private-chat CHECK constraint and tightened FK-nulling trigger parity across schema.sql & shared migration
    for (const identifier of [
      'chk_dl_telegram_accounts_private_chat',
      "status = 'unbound' OR telegram_user_id = telegram_chat_id",
      'EXISTS (SELECT 1 FROM downlines WHERE id = OLD.downline_id)',
      'EXISTS (SELECT 1 FROM dl_telegram_accounts WHERE id = OLD.telegram_account_id)',
      'EXISTS (SELECT 1 FROM dl_telegram_verification_tokens WHERE id = OLD.verification_token_id)',
    ]) {
      assert.ok(schemaSql.includes(identifier), `schema.sql missing ${identifier}`);
      assert.ok(sharedMigTs.includes(identifier), `server/telegramMigration.ts missing ${identifier}`);
    }
  });
});

describe('Telegram Phase 3 Stage 1.2: Atomic Rate Limiting, Trigger & Private-Chat Invariants (Mocked)', () => {
  it('1, 2 & 3. serializes simultaneous rate-limit boundary attempts across independent connections via advisory lock', async () => {
    const db = createMockTelegramDb([{ id: 1, sponsor_code: 'DL01', is_active: true }], {
      simulateConcurrentDelayMs: 10,
    });
    const connA = db.createConnection();
    const connB = db.createConnection();
    const now = new Date('2026-12-19T12:00:00.000Z');
    const userId = 888999000;
    const expectedLockKey = deriveRateLimitAdvisoryLockKey(String(userId));

    // Deterministic signed 64-bit BIGINT advisory lock key
    assert.match(expectedLockKey, /^-?\d+$/);
    assert.equal(expectedLockKey, deriveRateLimitAdvisoryLockKey(String(userId)));
    assert.notEqual(expectedLockKey, deriveRateLimitAdvisoryLockKey('888999001'));

    const issued = await issueVerificationToken(
      { downlineId: 1, authorized: true },
      { runner: connA.runner, withTransaction: connA.withTransaction, getNow: () => now, env: VALID_TEST_ENV }
    );
    assert.ok(issued.ok);
    if (!issued.ok) return;

    const ctx = {
      source: 'telegram_update' as const,
      telegramUserId: userId,
      telegramChatId: userId,
      chatType: 'private' as const,
    };

    // Prime 4 failed attempts (one below default maxAttempts=5 boundary) across alternating connections
    for (let i = 0; i < 4; i += 1) {
      const conn = i % 2 === 0 ? connA : connB;
      const r = await consumeVerificationToken(
        { token: 'z'.repeat(43), telegramContext: ctx },
        { runner: conn.runner, withTransaction: conn.withTransaction, getNow: () => now, env: VALID_TEST_ENV }
      );
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, 'INVALID_TOKEN');
    }

    // Fire TWO simultaneous attempts right at the boundary across independent connections:
    // one invalid token and one valid token — advisory lock must serialize them so the
    // second attempt sees count === 5 and is blocked with RATE_LIMITED.
    const [r1, r2] = await Promise.all([
      consumeVerificationToken(
        { token: 'x'.repeat(43), telegramContext: ctx },
        { runner: connA.runner, withTransaction: connA.withTransaction, getNow: () => now, env: VALID_TEST_ENV }
      ),
      consumeVerificationToken(
        { token: issued.token, telegramContext: ctx },
        { runner: connB.runner, withTransaction: connB.withTransaction, getNow: () => now, env: VALID_TEST_ENV }
      ),
    ]);

    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    if (!r1.ok && !r2.ok) {
      assert.equal(r1.code, 'INVALID_TOKEN');
      assert.equal(r2.code, 'RATE_LIMITED');
      assert.equal(r2.error, PUBLIC_RATE_LIMIT_ERROR);
    }
    // Exactly 5 failed attempts persisted (blocked attempt #6 did not spam attempts table)
    assert.equal(db.state.attempts.filter((a) => !a.success).length, 5);
    // Advisory lock acquired for every verification call (4 priming + 2 concurrent)
    assert.equal(db.advisoryLockLog.length, 6);
    assert.ok(db.advisoryLockLog.every((k) => k === expectedLockKey));
    // Valid token remained unconsumed because rate limit tripped atomically
    assert.equal(db.state.tokens[0].used_at, null);
    assert.equal(db.state.accounts.length, 0);
  });

  it('4, 5 & 6. enforces audit immutability while permitting legitimate ON DELETE SET NULL housekeeping', async () => {
    const db = createMockTelegramDb([{ id: 1, sponsor_code: 'DL01', is_active: true }]);
    const deps = {
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      env: VALID_TEST_ENV,
    };

    const issued = await issueVerificationToken({ downlineId: 1, authorized: true }, deps);
    assert.ok(issued.ok);
    if (!issued.ok) return;

    const bound = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 333444555,
          telegramChatId: 333444555,
          chatType: 'private',
        },
      },
      deps
    );
    assert.equal(bound.ok, true);

    const boundEvent = db.state.auditEvents.find((e) => e.event_type === 'account_bound')!;
    assert.ok(boundEvent);
    assert.equal(boundEvent.downline_id, 1);
    assert.ok(boundEvent.telegram_account_id !== null);
    assert.ok(boundEvent.verification_token_id !== null);

    // Reject direct DELETE on audit event
    await assert.rejects(
      () => db.runnerLive.query('DELETE FROM dl_telegram_audit_events WHERE id = $1', [boundEvent.id]),
      /DELETE is forbidden/
    );

    // Reject immutable column UPDATE
    await assert.rejects(
      () =>
        db.runnerLive.query(
          'UPDATE dl_telegram_audit_events SET reason_code = $2 WHERE id = $1',
          [boundEvent.id, 'TAMPERED']
        ),
      /immutable columns cannot be modified/
    );

    // Reject direct FK nulling while parent rows still exist
    await assert.rejects(
      () =>
        db.runnerLive.query(
          'UPDATE dl_telegram_audit_events SET downline_id = NULL WHERE id = $1',
          [boundEvent.id]
        ),
      /downline_id cannot be modified while parent exists/
    );
    await assert.rejects(
      () =>
        db.runnerLive.query(
          'UPDATE dl_telegram_audit_events SET telegram_account_id = NULL WHERE id = $1',
          [boundEvent.id]
        ),
      /telegram_account_id cannot be modified while parent exists/
    );
    await assert.rejects(
      () =>
        db.runnerLive.query(
          'UPDATE dl_telegram_audit_events SET verification_token_id = NULL WHERE id = $1',
          [boundEvent.id]
        ),
      /verification_token_id cannot be modified while parent exists/
    );

    // Legitimate parent deletion triggers ON DELETE SET NULL housekeeping while keeping audit row intact
    await db.runnerLive.query('DELETE FROM downlines WHERE id = $1', [1]);
    const preserved = db.state.auditEvents.find((e) => e.id === boundEvent.id);
    assert.ok(preserved);
    assert.equal(preserved.downline_id, null);
    assert.equal(preserved.telegram_account_id, null);
    assert.equal(preserved.verification_token_id, null);
    assert.equal(preserved.event_type, 'account_bound');
  });

  it('7, 8 & 9. enforces private-chat CHECK invariant for bound rows while preserving unbound history', async () => {
    const db = createMockTelegramDb([{ id: 1, sponsor_code: 'DL01', is_active: true }]);
    const nowIso = '2026-12-19T12:00:00.000Z';

    // Direct DB insert of mismatched user_id/chat_id for a bound account must fail CHECK constraint
    await assert.rejects(
      () =>
        db.runnerLive.query(
          `INSERT INTO dl_telegram_accounts (
            downline_id, telegram_user_id, telegram_chat_id, telegram_username,
            verified_at, verification_token_id, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [1, '111222', '999888', null, nowIso, 1, 'active']
        ),
      /chk_dl_telegram_accounts_private_chat/
    );

    // Historical unbound row with mismatched user_id/chat_id remains compatible
    await db.runnerLive.query(
      `INSERT INTO dl_telegram_accounts (
        downline_id, telegram_user_id, telegram_chat_id, telegram_username,
        verified_at, verification_token_id, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [1, '111222', '999888', 'legacy_user', nowIso, 1, 'unbound']
    );

    // Valid private-chat binding succeeds (user_id === chat_id) and unlink/reactivate lifecycle remains intact
    const deps = {
      runner: db.runnerLive,
      withTransaction: db.withTransaction.bind(db),
      env: VALID_TEST_ENV,
    };
    const issued = await issueVerificationToken({ downlineId: 1, authorized: true }, deps);
    assert.ok(issued.ok);
    if (!issued.ok) return;

    const bound = await consumeVerificationToken(
      {
        token: issued.token,
        telegramContext: {
          source: 'telegram_update',
          telegramUserId: 111222,
          telegramChatId: 111222,
          chatType: 'private',
        },
      },
      deps
    );
    assert.equal(bound.ok, true);

    db.state.accounts.find((a) => a.status === 'active')!.opted_out = true;
    const reactivated = await reactivateTelegramAccount({ downlineId: 1, authorized: true }, deps);
    assert.equal(reactivated.ok, true);

    const unlinked = await unlinkTelegramAccount({ downlineId: 1, authorized: true }, deps);
    assert.equal(unlinked.ok, true);
    assert.equal(db.state.accounts.filter((a) => a.status === 'unbound').length, 2);
  });
});
