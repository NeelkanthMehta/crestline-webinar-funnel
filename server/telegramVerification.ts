import crypto from 'crypto';
import { getPool, type QueryRunner, withTransaction as defaultWithTransaction } from './db.ts';
import {
  buildTelegramDeepLink,
  DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES,
  MAX_TELEGRAM_VERIFICATION_TTL_MINUTES,
  MIN_TELEGRAM_VERIFICATION_TTL_MINUTES,
  parseTelegramVerificationTtlMinutes,
  redactTelegramSecrets,
} from './telegramConfig.ts';

export const TELEGRAM_TOKEN_BYTES = 32; // 256 bits entropy -> 43 chars base64url (fits Telegram /start 64-char limit)
export const TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const TELEGRAM_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const PUBLIC_VERIFICATION_ERROR = 'Invalid or expired verification code.';
export const PUBLIC_PRIVATE_CHAT_ERROR = 'Verification must be completed in a private chat with the bot.';
export const PUBLIC_RATE_LIMIT_ERROR = 'Too many verification attempts. Please try again later.';

export type TelegramAccountStatus = 'active' | 'blocked' | 'unbound';
export type TelegramChatType = 'private' | 'group' | 'supergroup' | 'channel';
export type TelegramAuditActor = 'dl' | 'admin' | 'system';
export type TelegramAuditEventType =
  | 'token_issued'
  | 'token_revoked'
  | 'verification_succeeded'
  | 'verification_failed'
  | 'account_bound'
  | 'account_unlinked'
  | 'account_reactivated'
  | 'bot_blocked'
  | 'opt_out_stop'
  | 'admin_paused'
  | 'admin_resumed';

export interface DlTelegramAccountRecord {
  id: number;
  downline_id: number;
  telegram_user_id: string | number;
  telegram_chat_id: string | number;
  telegram_username: string | null;
  status: TelegramAccountStatus;
  notifications_enabled: boolean;
  opted_out: boolean;
  opted_out_at: string | Date | null;
  opt_out_reason: string | null;
  verified_at: string | Date;
  verification_token_id: number | null;
  reactivated_at: string | Date | null;
  unbound_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface DlTelegramTokenRecord {
  id: number;
  downline_id: number;
  token_hash: string;
  code_hint: string | null;
  created_by: string;
  delivery_channel: string | null;
  expires_at: string | Date;
  used_at: string | Date | null;
  consumed_by_telegram_user_id: string | number | null;
  revoked_at: string | Date | null;
  revoke_reason: string | null;
  metadata: Record<string, unknown>;
  created_at: string | Date;
}

export interface DlTelegramAuditEventRecord {
  id: number;
  downline_id: number | null;
  telegram_account_id: number | null;
  verification_token_id: number | null;
  telegram_user_id: string | number | null;
  telegram_chat_id: string | number | null;
  event_type: TelegramAuditEventType;
  actor: TelegramAuditActor;
  reason_code: string | null;
  telegram_update_id: string | null;
  details: Record<string, unknown>;
  created_at: string | Date;
}

/**
 * Telegram identity information sourced strictly from a verified Telegram Bot API update.
 * Never populate this from arbitrary client/browser request fields or username/phone lookups.
 */
export interface TrustedTelegramIdentityContext {
  source: 'telegram_update';
  telegramUserId: number | string;
  telegramChatId: number | string;
  chatType: TelegramChatType | string;
  isBot?: boolean;
  /** Mutable display metadata ONLY — never used as an identity key. */
  telegramUsername?: string | null;
  telegramUpdateId?: string | number | null;
}

export interface TelegramVerificationDeps {
  runner?: QueryRunner;
  withTransaction?: <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T>;
  getNow?: () => Date;
  env?: Record<string, string | undefined>;
  rateLimitMaxAttempts?: number;
  rateLimitWindowMs?: number;
}

export interface IssueTokenInput {
  downlineId: number;
  /**
   * In-process caller-intent guard ONLY — NOT an authentication mechanism.
   * Callers MUST verify real authentication/authorization (e.g. `requireAdminAuth`)
   * before passing `authorized: true`.
   */
  authorized: boolean;
  actor?: TelegramAuditActor;
  createdBy?: string;
  deliveryChannel?: string;
  ttlMinutes?: number;
  metadata?: Record<string, unknown>;
}

export type IssueTokenResult =
  | {
      ok: true;
      tokenId: number;
      downlineId: number;
      /** Plaintext one-time token returned ONCE for out-of-band delivery. Never persisted or logged. */
      token: string;
      codeHint: string;
      expiresAt: string;
      deepLink: string | null;
      revokedPreviousCount: number;
    }
  | {
      ok: false;
      code:
        | 'UNAUTHORIZED'
        | 'INVALID_DOWNLINE_ID'
        | 'DOWNLINE_NOT_FOUND'
        | 'DOWNLINE_INACTIVE'
        | 'DL_ALREADY_LINKED';
      error: string;
    };

export type ConsumeTokenFailureCode =
  | 'UNTRUSTED_CONTEXT'
  | 'NON_PRIVATE_CHAT'
  | 'BOT_ACCOUNT_REJECTED'
  | 'INVALID_IDENTITY'
  | 'RATE_LIMITED'
  | 'INVALID_TOKEN'
  | 'ACCOUNT_CONFLICT';

export type ConsumeTokenResult =
  | {
      ok: true;
      downlineId: number;
      account: {
        id: number;
        downlineId: number;
        telegramUserId: string;
        telegramChatId: string;
        telegramUsername: string | null;
        status: TelegramAccountStatus;
        notificationsEnabled: boolean;
        verifiedAt: string;
      };
    }
  | {
      ok: false;
      code: ConsumeTokenFailureCode;
      /** Safe public-facing error message (never reveals whether a DL or token exists). */
      error: string;
    };

export type AccountLifecycleResult =
  | {
      ok: true;
      accountId: number;
      downlineId: number;
      status: TelegramAccountStatus;
      notificationsEnabled?: boolean;
      optedOut?: boolean;
      preservedOptOut?: boolean;
    }
  | {
      ok: false;
      code: 'UNAUTHORIZED' | 'INVALID_DOWNLINE_ID' | 'ACCOUNT_NOT_FOUND' | 'INVALID_STATE';
      error: string;
    };

/**
 * Authoritative UI/API account state derived purely from persisted rows
 * (`downlines`, `dl_telegram_accounts`, `dl_telegram_verification_tokens`).
 * Never stored as a redundant database column.
 */
export type DerivedTelegramAccountState =
  | 'not_linked'
  | 'verification_pending'
  | 'linked_notifications_disabled'
  | 'linked_notifications_enabled'
  | 'unlinked_or_inactive';

export type DlPreferenceFailureCode =
  | 'UNTRUSTED_CONTEXT'
  | 'NON_PRIVATE_CHAT'
  | 'BOT_ACCOUNT_REJECTED'
  | 'INVALID_IDENTITY'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_MISMATCH'
  | 'ACCOUNT_BLOCKED'
  | 'INVALID_STATE';

export type DlPreferenceResult =
  | {
      ok: true;
      changed: boolean;
      account: {
        id: number;
        downlineId: number;
        telegramUserId: string;
        telegramChatId: string;
        telegramUsername: string | null;
        status: TelegramAccountStatus;
        notificationsEnabled: boolean;
        optedOut: boolean;
        optedOutAt: string | null;
        optOutReason: string | null;
        verifiedAt: string;
        reactivatedAt: string | null;
        unboundAt: string | null;
      };
    }
  | {
      ok: false;
      code: DlPreferenceFailureCode;
      error: string;
    };

const MAX_PG_BIGINT = 9223372036854775807n;
const SENSITIVE_AUDIT_KEY_PATTERN = /(token|secret|password|authorization|api[_-]?key|credential)/i;
const TOKEN_FORMAT_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Generates a cryptographically secure, high-entropy, URL/Telegram-start-safe one-time token.
 */
export function generateVerificationToken(): string {
  return crypto.randomBytes(TELEGRAM_TOKEN_BYTES).toString('base64url');
}

/**
 * Returns the lowercase hex SHA-256 hash of a verification token.
 * Plaintext tokens are never persisted in PostgreSQL.
 */
export function hashVerificationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

/**
 * Constant-time comparison of two SHA-256 hex digests.
 */
export function verifyTokenHashConstantTime(providedHex: string, storedHex: string): boolean {
  const a = providedHex.trim().toLowerCase();
  const b = storedHex.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidVerificationTokenFormat(rawToken: unknown): rawToken is string {
  return typeof rawToken === 'string' && TOKEN_FORMAT_PATTERN.test(rawToken.trim());
}

/**
 * Non-secret masked hint for admin reference (e.g. "Ab12...yZ90").
 * Exposes only 8 characters of a 43-character 256-bit token.
 */
export function buildTokenHint(rawToken: string): string {
  const clean = rawToken.trim();
  if (clean.length < 12) return '***';
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

export function sanitizeTelegramUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^@+/, '').slice(0, 64);
  if (!cleaned) return null;
  return /^[A-Za-z0-9_]+$/.test(cleaned) ? cleaned : null;
}

/**
 * Parses a positive Telegram numeric identifier strictly into a canonical base-10 string
 * fitting PostgreSQL BIGINT (> 0). Rejects floats, negatives, zero, and non-numeric strings.
 */
export function parsePositiveTelegramId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[1-9]\d{0,18}$/.test(trimmed)) return null;
    const big = BigInt(trimmed);
    if (big <= 0n || big > MAX_PG_BIGINT) return null;
    return big.toString();
  }
  return null;
}

function parseAnyTelegramNumericId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw === 0) return null;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^-?[1-9]\d{0,18}$/.test(trimmed)) return null;
    const big = BigInt(trimmed);
    if (big === 0n || big > MAX_PG_BIGINT || big < -9223372036854775808n) return null;
    return big.toString();
  }
  return null;
}

/**
 * Recursively strips secret-bearing keys and redacts Telegram secrets/tokens from audit metadata.
 */
export function sanitizeAuditDetails(
  details: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> = process.env,
  extraSecrets: readonly string[] = []
): Record<string, unknown> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};

  const cleanValue = (value: unknown, depth: number): unknown => {
    if (depth > 4) return '[TRUNCATED]';
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') {
      return redactTelegramSecrets(value, env, extraSecrets).slice(0, 300);
    }
    if (Array.isArray(value)) {
      return value.slice(0, 20).map((item) => cleanValue(item, depth + 1));
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_AUDIT_KEY_PATTERN.test(k)) continue;
        out[k.slice(0, 64)] = cleanValue(v, depth + 1);
      }
      return out;
    }
    return String(value).slice(0, 120);
  };

  const result = cleanValue(details, 0);
  return result && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

function getEffectiveRunner(deps: TelegramVerificationDeps): QueryRunner {
  return deps.runner ?? getPool();
}

function getEffectiveTxRunner(
  deps: TelegramVerificationDeps
): <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T> {
  if (deps.withTransaction) return deps.withTransaction;
  return (fn) => defaultWithTransaction((client) => fn(client));
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

function toIsoString(val: string | Date): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export async function recordDlTelegramAuditEvent(
  input: {
    downlineId?: number | null;
    telegramAccountId?: number | null;
    verificationTokenId?: number | null;
    telegramUserId?: string | number | null;
    telegramChatId?: string | number | null;
    eventType: TelegramAuditEventType;
    actor: TelegramAuditActor;
    reasonCode?: string | null;
    telegramUpdateId?: string | number | null;
    details?: Record<string, unknown>;
    extraSecrets?: readonly string[];
  },
  runner: QueryRunner = getPool(),
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  const safeUserId = parseAnyTelegramNumericId(input.telegramUserId);
  const safeChatId = parseAnyTelegramNumericId(input.telegramChatId);
  const safeUpdateId =
    input.telegramUpdateId === undefined || input.telegramUpdateId === null
      ? null
      : String(input.telegramUpdateId).trim().slice(0, 128) || null;
  const sanitizedDetails = sanitizeAuditDetails(input.details, env, input.extraSecrets);

  await runner.query(
    `INSERT INTO dl_telegram_audit_events (
      downline_id, telegram_account_id, verification_token_id,
      telegram_user_id, telegram_chat_id, event_type, actor,
      reason_code, telegram_update_id, details
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      input.downlineId ?? null,
      input.telegramAccountId ?? null,
      input.verificationTokenId ?? null,
      safeUserId,
      safeChatId,
      input.eventType,
      input.actor,
      input.reasonCode ? input.reasonCode.slice(0, 64) : null,
      safeUpdateId,
      JSON.stringify(sanitizedDetails),
    ]
  );
}

/**
 * Validates that identity info originates from a trusted Telegram update context,
 * is sent by a human (non-bot) user, and comes strictly from a private 1:1 chat.
 */
export function validateTrustedTelegramContext(
  ctx: TrustedTelegramIdentityContext | null | undefined
):
  | {
      ok: true;
      telegramUserId: string;
      telegramChatId: string;
      telegramUsername: string | null;
      telegramUpdateId: string | null;
    }
  | {
      ok: false;
      code: 'UNTRUSTED_CONTEXT' | 'NON_PRIVATE_CHAT' | 'BOT_ACCOUNT_REJECTED' | 'INVALID_IDENTITY';
      reasonCode: string;
      publicError: string;
      auditUserId: string | null;
      auditChatId: string | null;
      auditUpdateId: string | null;
    } {
  const auditUserId = ctx ? parseAnyTelegramNumericId(ctx.telegramUserId) : null;
  const auditChatId = ctx ? parseAnyTelegramNumericId(ctx.telegramChatId) : null;
  const auditUpdateId =
    ctx?.telegramUpdateId !== undefined && ctx?.telegramUpdateId !== null
      ? String(ctx.telegramUpdateId).trim().slice(0, 128) || null
      : null;

  if (!ctx || ctx.source !== 'telegram_update') {
    return {
      ok: false,
      code: 'UNTRUSTED_CONTEXT',
      reasonCode: 'UNTRUSTED_CONTEXT',
      publicError: PUBLIC_VERIFICATION_ERROR,
      auditUserId,
      auditChatId,
      auditUpdateId,
    };
  }

  if (ctx.isBot === true) {
    return {
      ok: false,
      code: 'BOT_ACCOUNT_REJECTED',
      reasonCode: 'BOT_ACCOUNT_REJECTED',
      publicError: PUBLIC_VERIFICATION_ERROR,
      auditUserId,
      auditChatId,
      auditUpdateId,
    };
  }

  const chatType = typeof ctx.chatType === 'string' ? ctx.chatType.trim().toLowerCase() : '';
  if (chatType !== 'private') {
    return {
      ok: false,
      code: 'NON_PRIVATE_CHAT',
      reasonCode: chatType ? `CHAT_TYPE_${chatType.toUpperCase().slice(0, 24)}` : 'CHAT_TYPE_MISSING',
      publicError: PUBLIC_PRIVATE_CHAT_ERROR,
      auditUserId,
      auditChatId,
      auditUpdateId,
    };
  }

  const telegramUserId = parsePositiveTelegramId(ctx.telegramUserId);
  const telegramChatId = parsePositiveTelegramId(ctx.telegramChatId);
  if (!telegramUserId || !telegramChatId || telegramUserId !== telegramChatId) {
    return {
      ok: false,
      code: 'INVALID_IDENTITY',
      reasonCode:
        telegramUserId && telegramChatId && telegramUserId !== telegramChatId
          ? 'CHAT_USER_ID_MISMATCH'
          : 'INVALID_NUMERIC_ID',
      publicError: PUBLIC_VERIFICATION_ERROR,
      auditUserId,
      auditChatId,
      auditUpdateId,
    };
  }

  return {
    ok: true,
    telegramUserId,
    telegramChatId,
    telegramUsername: sanitizeTelegramUsername(ctx.telegramUsername),
    telegramUpdateId: auditUpdateId,
  };
}

/**
 * Derives a deterministic signed 64-bit PostgreSQL advisory lock key for serializing
 * verification rate-limit checks and attempt writes per Telegram user ID across all
 * application instances and database connections.
 */
export function deriveRateLimitAdvisoryLockKey(telegramUserId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`crestline:tg_verify_rate:${telegramUserId}`, 'utf8')
    .digest();
  return digest.readBigInt64BE(0).toString();
}

async function acquireRateLimitAdvisoryLock(
  telegramUserId: string,
  client: QueryRunner
): Promise<void> {
  const lockKey = deriveRateLimitAdvisoryLockKey(telegramUserId);
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
}

async function isRateLimited(
  telegramUserId: string,
  now: Date,
  maxAttempts: number,
  windowMs: number,
  runner: QueryRunner
): Promise<boolean> {
  const windowStartIso = new Date(now.getTime() - windowMs).toISOString();
  const rateKey = `tg_user:${telegramUserId}`;
  const res = await runner.query<{ attempt_count: string | number }>(
    `SELECT COUNT(*)::text AS attempt_count
     FROM dl_telegram_verification_attempts
     WHERE rate_key = $1
       AND success = FALSE
       AND attempted_at >= $2::timestamptz`,
    [rateKey, windowStartIso]
  );
  const rawCount = res.rows[0]?.attempt_count ?? 0;
  const count = typeof rawCount === 'number' ? rawCount : Number.parseInt(String(rawCount), 10) || 0;
  return count >= maxAttempts;
}

async function recordVerificationAttempt(
  telegramUserId: string,
  telegramChatId: string,
  success: boolean,
  now: Date,
  runner: QueryRunner
): Promise<void> {
  const rateKey = `tg_user:${telegramUserId}`;
  await runner.query(
    `INSERT INTO dl_telegram_verification_attempts (
      rate_key, telegram_user_id, telegram_chat_id, success, attempted_at
    ) VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [rateKey, telegramUserId, telegramChatId, success, now.toISOString()]
  );
}

/**
 * Issues a cryptographically random, single-use, expiring verification token for an existing
 * active Downline Leader record. Must only be called by an authorized admin/backend flow.
 */
export async function issueVerificationToken(
  input: IssueTokenInput,
  deps: TelegramVerificationDeps = {}
): Promise<IssueTokenResult> {
  if (input.authorized !== true) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Authorized administrative process required to issue verification tokens.',
    };
  }

  if (!Number.isInteger(input.downlineId) || input.downlineId < 1) {
    return { ok: false, code: 'INVALID_DOWNLINE_ID', error: 'Invalid downline ID.' };
  }

  const env = deps.env ?? process.env;
  const now = deps.getNow ? deps.getNow() : new Date();
  const configuredTtl = parseTelegramVerificationTtlMinutes(env.TELEGRAM_VERIFICATION_TTL_MINUTES).value;
  const requestedTtl =
    typeof input.ttlMinutes === 'number' && Number.isFinite(input.ttlMinutes)
      ? Math.trunc(input.ttlMinutes)
      : configuredTtl || DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES;
  const effectiveTtlMinutes = Math.max(
    MIN_TELEGRAM_VERIFICATION_TTL_MINUTES,
    Math.min(MAX_TELEGRAM_VERIFICATION_TTL_MINUTES, requestedTtl)
  );
  const expiresAtIso = new Date(now.getTime() + effectiveTtlMinutes * 60_000).toISOString();
  const actor: TelegramAuditActor = input.actor ?? 'admin';
  const createdBy = (input.createdBy || actor).trim().slice(0, 64) || 'admin';
  const deliveryChannel = input.deliveryChannel
    ? input.deliveryChannel.trim().slice(0, 64)
    : 'out_of_band';

  const plainToken = generateVerificationToken();
  const tokenHash = hashVerificationToken(plainToken);
  const codeHint = buildTokenHint(plainToken);
  const safeMetadata = sanitizeAuditDetails(input.metadata, env, [plainToken]);

  const txRunner = getEffectiveTxRunner(deps);
  return txRunner(async (client) => {
    const dlRes = await client.query<{ id: number; sponsor_code: string | null; is_active: boolean }>(
      'SELECT id, sponsor_code, is_active FROM downlines WHERE id = $1 FOR UPDATE',
      [input.downlineId]
    );
    const dl = dlRes.rows[0];
    if (!dl) {
      return { ok: false as const, code: 'DOWNLINE_NOT_FOUND' as const, error: 'Downline not found.' };
    }
    if (!dl.is_active) {
      return {
        ok: false as const,
        code: 'DOWNLINE_INACTIVE' as const,
        error: 'Cannot issue a Telegram verification token for an inactive downline.',
      };
    }

    const existingAcctRes = await client.query<{ id: number; status: TelegramAccountStatus }>(
      `SELECT id, status FROM dl_telegram_accounts
       WHERE downline_id = $1 AND status <> 'unbound'
       LIMIT 1`,
      [dl.id]
    );
    if (existingAcctRes.rows[0]) {
      return {
        ok: false as const,
        code: 'DL_ALREADY_LINKED' as const,
        error: 'Downline already has a linked Telegram account. Unlink it before issuing a new token.',
      };
    }

    // Invalidate any previously issued unused tokens for this DL so only the newest token is valid.
    const revokedRes = await client.query<{ id: number }>(
      `UPDATE dl_telegram_verification_tokens
       SET revoked_at = $2::timestamptz,
           revoke_reason = 'superseded'
       WHERE downline_id = $1
         AND used_at IS NULL
         AND revoked_at IS NULL
       RETURNING id`,
      [dl.id, now.toISOString()]
    );
    for (const revokedRow of revokedRes.rows) {
      await recordDlTelegramAuditEvent(
        {
          downlineId: dl.id,
          verificationTokenId: revokedRow.id,
          eventType: 'token_revoked',
          actor,
          reasonCode: 'SUPERSEDED',
          details: { createdBy },
          extraSecrets: [plainToken],
        },
        client,
        env
      );
    }

    const insertRes = await client.query<{ id: number }>(
      `INSERT INTO dl_telegram_verification_tokens (
        downline_id, token_hash, code_hint, created_by, delivery_channel,
        expires_at, metadata, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb, $8::timestamptz)
      RETURNING id`,
      [
        dl.id,
        tokenHash,
        codeHint,
        createdBy,
        deliveryChannel,
        expiresAtIso,
        JSON.stringify(safeMetadata),
        now.toISOString(),
      ]
    );
    const tokenId = insertRes.rows[0].id;

    await recordDlTelegramAuditEvent(
      {
        downlineId: dl.id,
        verificationTokenId: tokenId,
        eventType: 'token_issued',
        actor,
        details: {
          codeHint,
          deliveryChannel,
          expiresAt: expiresAtIso,
          revokedPreviousCount: revokedRes.rows.length,
        },
        extraSecrets: [plainToken],
      },
      client,
      env
    );

    return {
      ok: true as const,
      tokenId,
      downlineId: dl.id,
      token: plainToken,
      codeHint,
      expiresAt: expiresAtIso,
      deepLink: buildTelegramDeepLink(plainToken, env.TELEGRAM_BOT_USERNAME),
      revokedPreviousCount: revokedRes.rows.length,
    };
  });
}

/**
 * Atomically verifies a one-time token and binds the DL to an immutable Telegram numeric user ID
 * and private chat ID.
 *
 * Security guarantees:
 * - Rejects untrusted contexts, bots, groups, supergroups, channels, and mismatched chat/user IDs.
 * - Enforces durable per-user/per-chat rate limiting.
 * - Never matches or authenticates by Telegram username or phone number.
 * - Locks the token row (`FOR UPDATE`) and executes a guarded single-use `UPDATE`.
 * - Rolls back token consumption if account binding fails or conflicts (including PG `23505`).
 * - Leaves `notifications_enabled = FALSE` during Stage 1 (no live outbound delivery).
 */
export async function consumeVerificationToken(
  input: {
    token: unknown;
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
  },
  deps: TelegramVerificationDeps = {}
): Promise<ConsumeTokenResult> {
  const env = deps.env ?? process.env;
  const now = deps.getNow ? deps.getNow() : new Date();
  const nowIso = now.toISOString();
  const runner = getEffectiveRunner(deps);
  const txRunner = getEffectiveTxRunner(deps);
  const maxAttempts = deps.rateLimitMaxAttempts ?? TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS;
  const windowMs = deps.rateLimitWindowMs ?? TELEGRAM_RATE_LIMIT_WINDOW_MS;
  const rawTokenStr = typeof input.token === 'string' ? input.token.trim() : '';
  const secretsToRedact = rawTokenStr.length >= 6 ? [rawTokenStr] : [];

  const ctxCheck = validateTrustedTelegramContext(input.telegramContext);
  if (!ctxCheck.ok) {
    await recordDlTelegramAuditEvent(
      {
        telegramUserId: ctxCheck.auditUserId,
        telegramChatId: ctxCheck.auditChatId,
        eventType: 'verification_failed',
        actor: 'dl',
        reasonCode: ctxCheck.reasonCode,
        telegramUpdateId: ctxCheck.auditUpdateId,
        details: {
          chatType:
            typeof input.telegramContext?.chatType === 'string'
              ? input.telegramContext.chatType.slice(0, 32)
              : null,
        },
        extraSecrets: secretsToRedact,
      },
      runner,
      env
    );
    return { ok: false, code: ctxCheck.code, error: ctxCheck.publicError };
  }

  const { telegramUserId, telegramChatId, telegramUsername, telegramUpdateId } = ctxCheck;

  const recordFailureInTx = async (
    client: QueryRunner,
    failure: {
      code: ConsumeTokenFailureCode;
      reasonCode: string;
      downlineId?: number | null;
      verificationTokenId?: number | null;
      details?: Record<string, unknown>;
      skipAttemptRow?: boolean;
      publicError?: string;
    }
  ): Promise<ConsumeTokenResult> => {
    if (!failure.skipAttemptRow) {
      await recordVerificationAttempt(telegramUserId, telegramChatId, false, now, client);
    }
    await recordDlTelegramAuditEvent(
      {
        downlineId: failure.downlineId ?? null,
        verificationTokenId: failure.verificationTokenId ?? null,
        telegramUserId,
        telegramChatId,
        eventType: 'verification_failed',
        actor: 'dl',
        reasonCode: failure.reasonCode,
        telegramUpdateId,
        details: failure.details,
        extraSecrets: secretsToRedact,
      },
      client,
      env
    );
    return {
      ok: false,
      code: failure.code,
      error: failure.publicError ?? PUBLIC_VERIFICATION_ERROR,
    };
  };

  try {
    return await txRunner(async (client): Promise<ConsumeTokenResult> => {
      // Canonical lock order across verification and issuance:
      // 1) per-user pg_advisory_xact_lock (atomic rate-limit serialization across connections/instances)
      // 2) downlines row FOR UPDATE
      // 3) dl_telegram_verification_tokens row FOR UPDATE
      // 4) dl_telegram_accounts conflict check / insert
      // Failed verification attempts and security audit rows commit inside this transaction so
      // rate limits and audit evidence are atomic; unexpected errors/23505 roll back and log externally.
      await acquireRateLimitAdvisoryLock(telegramUserId, client);

      const limited = await isRateLimited(telegramUserId, now, maxAttempts, windowMs, client);
      if (limited) {
        return recordFailureInTx(client, {
          code: 'RATE_LIMITED',
          reasonCode: 'RATE_LIMITED',
          details: { maxAttempts, windowMs },
          skipAttemptRow: true,
          publicError: PUBLIC_RATE_LIMIT_ERROR,
        });
      }

      if (!isValidVerificationTokenFormat(rawTokenStr)) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'INVALID_TOKEN_FORMAT',
        });
      }

      const candidateHash = hashVerificationToken(rawTokenStr);

      const lookupRes = await client.query<{ id: number; downline_id: number }>(
        `SELECT id, downline_id FROM dl_telegram_verification_tokens
         WHERE token_hash = $1
         LIMIT 1`,
        [candidateHash]
      );
      const tokenRef = lookupRes.rows[0];
      if (!tokenRef) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_NOT_FOUND',
        });
      }

      const dlRes = await client.query<{ id: number; is_active: boolean }>(
        'SELECT id, is_active FROM downlines WHERE id = $1 FOR UPDATE',
        [tokenRef.downline_id]
      );
      const dl = dlRes.rows[0];
      if (!dl || !dl.is_active) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'DOWNLINE_INACTIVE_OR_MISSING',
          downlineId: tokenRef.downline_id,
          verificationTokenId: tokenRef.id,
        });
      }

      const tokenRes = await client.query<DlTelegramTokenRecord>(
        `SELECT * FROM dl_telegram_verification_tokens
         WHERE id = $1 AND token_hash = $2
         FOR UPDATE`,
        [tokenRef.id, candidateHash]
      );
      const tokenRow = tokenRes.rows[0];
      if (!tokenRow || !verifyTokenHashConstantTime(candidateHash, tokenRow.token_hash)) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_NOT_FOUND',
        });
      }

      if (tokenRow.used_at !== null && tokenRow.used_at !== undefined) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_ALREADY_USED',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      if (tokenRow.revoked_at !== null && tokenRow.revoked_at !== undefined) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_REVOKED',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      const expiresAtMs = new Date(tokenRow.expires_at).getTime();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_EXPIRED',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      const existingDlAcct = await client.query<{ id: number }>(
        `SELECT id FROM dl_telegram_accounts
         WHERE downline_id = $1 AND status <> 'unbound'
         LIMIT 1`,
        [tokenRow.downline_id]
      );
      if (existingDlAcct.rows[0]) {
        return recordFailureInTx(client, {
          code: 'ACCOUNT_CONFLICT',
          reasonCode: 'DL_ALREADY_LINKED',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      const existingTgAcct = await client.query<{ id: number; downline_id: number }>(
        `SELECT id, downline_id FROM dl_telegram_accounts
         WHERE (telegram_user_id = $1 OR telegram_chat_id = $2)
           AND status <> 'unbound'
         LIMIT 1`,
        [telegramUserId, telegramChatId]
      );
      if (existingTgAcct.rows[0]) {
        return recordFailureInTx(client, {
          code: 'ACCOUNT_CONFLICT',
          reasonCode: 'TELEGRAM_USER_ALREADY_LINKED',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      const consumeRes = await client.query<{ id: number }>(
        `UPDATE dl_telegram_verification_tokens
         SET used_at = $2::timestamptz,
             consumed_by_telegram_user_id = $3
         WHERE id = $1
           AND used_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > $2::timestamptz
         RETURNING id`,
        [tokenRow.id, nowIso, telegramUserId]
      );
      if ((consumeRes.rowCount ?? consumeRes.rows.length) !== 1) {
        return recordFailureInTx(client, {
          code: 'INVALID_TOKEN',
          reasonCode: 'TOKEN_CONCURRENT_CONSUME',
          downlineId: tokenRow.downline_id,
          verificationTokenId: tokenRow.id,
        });
      }

      const insertAcctRes = await client.query<DlTelegramAccountRecord>(
        `INSERT INTO dl_telegram_accounts (
          downline_id, telegram_user_id, telegram_chat_id, telegram_username,
          status, notifications_enabled, opted_out, verified_at, verification_token_id,
          created_at, updated_at
        ) VALUES ($1, $2, $3, $4, 'active', FALSE, FALSE, $5::timestamptz, $6, $5::timestamptz, $5::timestamptz)
        RETURNING *`,
        [tokenRow.downline_id, telegramUserId, telegramChatId, telegramUsername, nowIso, tokenRow.id]
      );
      const acct = insertAcctRes.rows[0];

      await recordDlTelegramAuditEvent(
        {
          downlineId: tokenRow.downline_id,
          telegramAccountId: acct.id,
          verificationTokenId: tokenRow.id,
          telegramUserId,
          telegramChatId,
          eventType: 'verification_succeeded',
          actor: 'dl',
          telegramUpdateId,
          details: {
            codeHint: tokenRow.code_hint,
            usernameSnapshot: telegramUsername,
          },
          extraSecrets: secretsToRedact,
        },
        client,
        env
      );

      await recordDlTelegramAuditEvent(
        {
          downlineId: tokenRow.downline_id,
          telegramAccountId: acct.id,
          verificationTokenId: tokenRow.id,
          telegramUserId,
          telegramChatId,
          eventType: 'account_bound',
          actor: 'dl',
          telegramUpdateId,
          details: {
            notificationsEnabled: false,
            stage: 'phase_3_stage_1',
          },
          extraSecrets: secretsToRedact,
        },
        client,
        env
      );

      await recordVerificationAttempt(telegramUserId, telegramChatId, true, now, client);

      return {
        ok: true,
        downlineId: acct.downline_id,
        account: {
          id: acct.id,
          downlineId: acct.downline_id,
          telegramUserId: String(acct.telegram_user_id),
          telegramChatId: String(acct.telegram_chat_id),
          telegramUsername: acct.telegram_username,
          status: acct.status,
          notificationsEnabled: acct.notifications_enabled,
          verifiedAt: toIsoString(acct.verified_at),
        },
      };
    });
  } catch (err) {
    // Persist security audit evidence outside the rolled-back transaction.
    if (isPgUniqueViolation(err)) {
      await recordVerificationAttempt(telegramUserId, telegramChatId, false, now, runner).catch(() => {});
      await recordDlTelegramAuditEvent(
        {
          telegramUserId,
          telegramChatId,
          eventType: 'verification_failed',
          actor: 'dl',
          reasonCode: 'UNIQUE_CONSTRAINT_CONFLICT',
          telegramUpdateId,
          extraSecrets: secretsToRedact,
        },
        runner,
        env
      ).catch(() => {});
      return { ok: false, code: 'ACCOUNT_CONFLICT', error: PUBLIC_VERIFICATION_ERROR };
    }

    await recordDlTelegramAuditEvent(
      {
        telegramUserId,
        telegramChatId,
        eventType: 'verification_failed',
        actor: 'dl',
        reasonCode: 'TRANSACTION_ERROR',
        telegramUpdateId,
        extraSecrets: secretsToRedact,
      },
      runner,
      env
    ).catch(() => {});
    throw err;
  }
}

/**
 * Unlinks a DL's currently active/blocked Telegram account while preserving historical rows
 * and recording an append-only audit event.
 *
 * NOTE: `authorized: true` is an in-process caller-intent guard only, not authentication.
 */
export async function unlinkTelegramAccount(
  input: {
    downlineId: number;
    authorized: boolean;
    actor?: TelegramAuditActor;
    reasonCode?: string;
    details?: Record<string, unknown>;
  },
  deps: TelegramVerificationDeps = {}
): Promise<AccountLifecycleResult> {
  if (input.authorized !== true) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Authorized administrative process required to unlink Telegram accounts.',
    };
  }
  if (!Number.isInteger(input.downlineId) || input.downlineId < 1) {
    return { ok: false, code: 'INVALID_DOWNLINE_ID', error: 'Invalid downline ID.' };
  }

  const env = deps.env ?? process.env;
  const nowIso = (deps.getNow ? deps.getNow() : new Date()).toISOString();
  const actor: TelegramAuditActor = input.actor ?? 'admin';
  const txRunner = getEffectiveTxRunner(deps);

  return txRunner(async (client) => {
    const updRes = await client.query<DlTelegramAccountRecord>(
      `UPDATE dl_telegram_accounts
       SET status = 'unbound',
           notifications_enabled = FALSE,
           unbound_at = $2::timestamptz,
           updated_at = $2::timestamptz
       WHERE downline_id = $1
         AND status <> 'unbound'
       RETURNING *`,
      [input.downlineId, nowIso]
    );
    const updated = updRes.rows[0];
    if (!updated) {
      return {
        ok: false as const,
        code: 'ACCOUNT_NOT_FOUND' as const,
        error: 'No active or blocked Telegram account is bound to this downline.',
      };
    }

    await recordDlTelegramAuditEvent(
      {
        downlineId: updated.downline_id,
        telegramAccountId: updated.id,
        telegramUserId: updated.telegram_user_id,
        telegramChatId: updated.telegram_chat_id,
        eventType: 'account_unlinked',
        actor,
        reasonCode: input.reasonCode || 'ADMIN_UNLINKED',
        details: input.details,
      },
      client,
      env
    );

    return {
      ok: true as const,
      accountId: updated.id,
      downlineId: updated.downline_id,
      status: updated.status,
    };
  });
}

/**
 * Reactivates a previously blocked linked Telegram account WITHOUT overriding the DL's
 * notification opt-out or enabling notifications.
 *
 * Security invariants:
 * - Unbound accounts cannot be reactivated — they require fresh one-time token verification.
 * - `notifications_enabled` always remains `FALSE` until the DL explicitly activates notifications
 *   through a verified private Telegram conversation.
 * - Existing `opted_out`, `opted_out_at`, and `opt_out_reason` values are strictly preserved so
 *   administrative reactivation can never silently override a DL opt-out.
 *
 * NOTE: `authorized: true` is an in-process caller-intent guard only, not authentication.
 */
export async function reactivateTelegramAccount(
  input: {
    downlineId: number;
    authorized: boolean;
    actor?: TelegramAuditActor;
    reasonCode?: string;
    details?: Record<string, unknown>;
  },
  deps: TelegramVerificationDeps = {}
): Promise<AccountLifecycleResult> {
  if (input.authorized !== true) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      error: 'Authorized administrative process required to reactivate Telegram accounts.',
    };
  }
  if (!Number.isInteger(input.downlineId) || input.downlineId < 1) {
    return { ok: false, code: 'INVALID_DOWNLINE_ID', error: 'Invalid downline ID.' };
  }

  const env = deps.env ?? process.env;
  const nowIso = (deps.getNow ? deps.getNow() : new Date()).toISOString();
  const actor: TelegramAuditActor = input.actor ?? 'admin';
  const txRunner = getEffectiveTxRunner(deps);

  return txRunner(async (client) => {
    const existingRes = await client.query<DlTelegramAccountRecord>(
      `SELECT * FROM dl_telegram_accounts
       WHERE downline_id = $1 AND status <> 'unbound'
       FOR UPDATE`,
      [input.downlineId]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return {
        ok: false as const,
        code: 'ACCOUNT_NOT_FOUND' as const,
        error: 'No linked Telegram account found for this downline.',
      };
    }

    if (existing.status === 'active' && !existing.opted_out) {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        error: 'Telegram account is already active.',
      };
    }

    const preservedOptOut = Boolean(existing.opted_out);
    const updRes = await client.query<DlTelegramAccountRecord>(
      `UPDATE dl_telegram_accounts
       SET status = 'active',
           notifications_enabled = FALSE,
           reactivated_at = $2::timestamptz,
           updated_at = $2::timestamptz
       WHERE id = $1
       RETURNING *`,
      [existing.id, nowIso]
    );
    const updated = updRes.rows[0];

    await recordDlTelegramAuditEvent(
      {
        downlineId: updated.downline_id,
        telegramAccountId: updated.id,
        telegramUserId: updated.telegram_user_id,
        telegramChatId: updated.telegram_chat_id,
        eventType: 'account_reactivated',
        actor,
        reasonCode:
          input.reasonCode ||
          (preservedOptOut ? 'ADMIN_REACTIVATED_OPT_OUT_PRESERVED' : 'EXPLICIT_REACTIVATION'),
        details: {
          ...sanitizeAuditDetails(input.details, env),
          notificationsEnabled: false,
          preservedOptOut,
          previousStatus: existing.status,
        },
      },
      client,
      env
    );

    return {
      ok: true as const,
      accountId: updated.id,
      downlineId: updated.downline_id,
      status: updated.status,
      notificationsEnabled: updated.notifications_enabled,
      optedOut: updated.opted_out,
      preservedOptOut,
    };
  });
}

/**
 * Derives the authoritative DL Telegram onboarding/notification state from persisted rows
 * without introducing redundant database status columns.
 */
export function deriveTelegramAccountState(input: {
  downlineIsActive: boolean;
  account?: Pick<DlTelegramAccountRecord, 'status' | 'notifications_enabled' | 'opted_out'> | null;
  hasHistoricalUnbound?: boolean;
  pendingToken?: Pick<DlTelegramTokenRecord, 'used_at' | 'revoked_at' | 'expires_at'> | null;
  now?: Date;
}): DerivedTelegramAccountState {
  const now = input.now ?? new Date();
  const account = input.account ?? null;

  if (account && account.status !== 'unbound') {
    if (!input.downlineIsActive || account.status === 'blocked') {
      return 'unlinked_or_inactive';
    }
    if (account.notifications_enabled && !account.opted_out) {
      return 'linked_notifications_enabled';
    }
    return 'linked_notifications_disabled';
  }

  if (!input.downlineIsActive) {
    return 'unlinked_or_inactive';
  }

  const token = input.pendingToken ?? null;
  if (token && token.used_at == null && token.revoked_at == null) {
    const expiresAtMs = new Date(token.expires_at).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime()) {
      return 'verification_pending';
    }
  }

  if (input.hasHistoricalUnbound || account?.status === 'unbound') {
    return 'unlinked_or_inactive';
  }

  return 'not_linked';
}

/**
 * Returns true strictly when an administrator can reactivate a linked Telegram account.
 * - Unbound accounts require fresh one-time token verification.
 * - Active accounts with DL opt-out cannot be reactivated by admin to override opt-out.
 * - Inactive downlines cannot be reactivated until the downline itself is active.
 */
export function isTelegramAccountEligibleForReactivation(input: {
  downlineIsActive: boolean;
  account: Pick<DlTelegramAccountRecord, 'status' | 'opted_out'> | null;
}): boolean {
  return Boolean(input.downlineIsActive && input.account && input.account.status === 'blocked');
}

function serializeDlAccount(acct: DlTelegramAccountRecord) {
  return {
    id: acct.id,
    downlineId: acct.downline_id,
    telegramUserId: String(acct.telegram_user_id),
    telegramChatId: String(acct.telegram_chat_id),
    telegramUsername: acct.telegram_username,
    status: acct.status,
    notificationsEnabled: acct.notifications_enabled,
    optedOut: acct.opted_out,
    optedOutAt: acct.opted_out_at ? toIsoString(acct.opted_out_at) : null,
    optOutReason: acct.opt_out_reason ?? null,
    verifiedAt: toIsoString(acct.verified_at),
    reactivatedAt: acct.reactivated_at ? toIsoString(acct.reactivated_at) : null,
    unboundAt: acct.unbound_at ? toIsoString(acct.unbound_at) : null,
  };
}

function sanitizeReasonCode(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned.length >= 2 ? cleaned : fallback;
}

/**
 * Shared Stage 3-ready guard for DL-initiated account & preference mutations.
 * Always validates `TrustedTelegramIdentityContext`, rejects bots/groups/channels/mismatched
 * chat IDs, and locks the bound account strictly by immutable numeric `telegram_user_id`.
 */
async function withVerifiedDlAccount(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    expectedAccountId?: number;
    expectedDownlineId?: number;
    auditActionLabel: string;
  },
  deps: TelegramVerificationDeps,
  handler: (params: {
    client: QueryRunner;
    account: DlTelegramAccountRecord;
    telegramUserId: string;
    telegramChatId: string;
    telegramUpdateId: string | null;
    nowIso: string;
    env: Record<string, string | undefined>;
  }) => Promise<DlPreferenceResult>
): Promise<DlPreferenceResult> {
  const env = deps.env ?? process.env;
  const nowIso = (deps.getNow ? deps.getNow() : new Date()).toISOString();
  const runner = getEffectiveRunner(deps);
  const txRunner = getEffectiveTxRunner(deps);

  const ctxCheck = validateTrustedTelegramContext(input.telegramContext);
  if (!ctxCheck.ok) {
    await recordDlTelegramAuditEvent(
      {
        telegramUserId: ctxCheck.auditUserId,
        telegramChatId: ctxCheck.auditChatId,
        eventType: 'verification_failed',
        actor: 'dl',
        reasonCode: ctxCheck.reasonCode,
        telegramUpdateId: ctxCheck.auditUpdateId,
        details: {
          action: input.auditActionLabel,
          chatType:
            typeof input.telegramContext?.chatType === 'string'
              ? input.telegramContext.chatType.slice(0, 32)
              : null,
        },
      },
      runner,
      env
    );
    return { ok: false, code: ctxCheck.code, error: ctxCheck.publicError };
  }

  const { telegramUserId, telegramChatId, telegramUpdateId } = ctxCheck;

  return txRunner(async (client): Promise<DlPreferenceResult> => {
    const res = await client.query<DlTelegramAccountRecord>(
      `SELECT * FROM dl_telegram_accounts
       WHERE telegram_user_id = $1 AND status <> 'unbound'
       FOR UPDATE`,
      [telegramUserId]
    );
    const existing = res.rows[0];
    if (!existing) {
      await recordDlTelegramAuditEvent(
        {
          telegramUserId,
          telegramChatId,
          eventType: 'verification_failed',
          actor: 'dl',
          reasonCode: 'ACCOUNT_NOT_FOUND',
          telegramUpdateId,
          details: { action: input.auditActionLabel },
        },
        client,
        env
      );
      return {
        ok: false,
        code: 'ACCOUNT_NOT_FOUND',
        error: 'No linked Telegram account found for this Telegram user.',
      };
    }

    if (String(existing.telegram_chat_id) !== telegramChatId) {
      await recordDlTelegramAuditEvent(
        {
          downlineId: existing.downline_id,
          telegramAccountId: existing.id,
          telegramUserId,
          telegramChatId,
          eventType: 'verification_failed',
          actor: 'dl',
          reasonCode: 'ACCOUNT_CHAT_MISMATCH',
          telegramUpdateId,
          details: { action: input.auditActionLabel },
        },
        client,
        env
      );
      return {
        ok: false,
        code: 'ACCOUNT_MISMATCH',
        error: 'Telegram conversation does not match the bound private chat.',
      };
    }

    if (
      input.expectedDownlineId !== undefined &&
      existing.downline_id !== input.expectedDownlineId
    ) {
      await recordDlTelegramAuditEvent(
        {
          downlineId: existing.downline_id,
          telegramAccountId: existing.id,
          telegramUserId,
          telegramChatId,
          eventType: 'verification_failed',
          actor: 'dl',
          reasonCode: 'ACCOUNT_DOWNLINE_MISMATCH',
          telegramUpdateId,
          details: { action: input.auditActionLabel },
        },
        client,
        env
      );
      return {
        ok: false,
        code: 'ACCOUNT_MISMATCH',
        error: 'Telegram identity does not match the requested downline account.',
      };
    }

    if (input.expectedAccountId !== undefined && existing.id !== input.expectedAccountId) {
      await recordDlTelegramAuditEvent(
        {
          downlineId: existing.downline_id,
          telegramAccountId: existing.id,
          telegramUserId,
          telegramChatId,
          eventType: 'verification_failed',
          actor: 'dl',
          reasonCode: 'ACCOUNT_ID_MISMATCH',
          telegramUpdateId,
          details: { action: input.auditActionLabel },
        },
        client,
        env
      );
      return {
        ok: false,
        code: 'ACCOUNT_MISMATCH',
        error: 'Telegram identity does not match the requested account record.',
      };
    }

    return handler({
      client,
      account: existing,
      telegramUserId,
      telegramChatId,
      telegramUpdateId,
      nowIso,
      env,
    });
  });
}

/**
 * Stage 3-ready service for DL-controlled Telegram notification opt-in and opt-out.
 *
 * Security & consent invariants:
 * - Never accepts arbitrary client-supplied Telegram user/chat IDs; requires a verified
 *   `TrustedTelegramIdentityContext` from a private 1:1 bot update.
 * - Supports explicit initial activation, opt-out, and explicit re-opt-in after opt-out.
 * - Refuses enabling notifications on a `blocked` account until reactivated.
 * - Keeps Lead WhatsApp consent strictly separate from DL Telegram preferences.
 * - Uses existing Stage 1 `dl_telegram_audit_events` event types (`opt_out_stop` for opt-out,
 *   `account_reactivated` with `actor='dl'` for activation/opt-in) so no schema change is needed.
 */
export async function setDlTelegramNotificationPreference(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    enabled: boolean;
    reasonCode?: string;
    details?: Record<string, unknown>;
    expectedAccountId?: number;
    expectedDownlineId?: number;
  },
  deps: TelegramVerificationDeps = {}
): Promise<DlPreferenceResult> {
  return withVerifiedDlAccount(
    {
      telegramContext: input.telegramContext,
      expectedAccountId: input.expectedAccountId,
      expectedDownlineId: input.expectedDownlineId,
      auditActionLabel: input.enabled ? 'dl_notifications_enable' : 'dl_notifications_opt_out',
    },
    deps,
    async ({ client, account, telegramUserId, telegramChatId, telegramUpdateId, nowIso, env }) => {
      if (input.enabled) {
        if (account.status === 'blocked') {
          return {
            ok: false,
            code: 'ACCOUNT_BLOCKED',
            error: 'Account is currently blocked. Reactivate the account before enabling notifications.',
          };
        }
        if (account.notifications_enabled && !account.opted_out) {
          return { ok: true, changed: false, account: serializeDlAccount(account) };
        }

        const wasOptedOut = Boolean(account.opted_out);
        const updRes = await client.query<DlTelegramAccountRecord>(
          `UPDATE dl_telegram_accounts
           SET notifications_enabled = TRUE,
               opted_out = FALSE,
               opted_out_at = NULL,
               opt_out_reason = NULL,
               updated_at = $2::timestamptz
           WHERE id = $1
           RETURNING *`,
          [account.id, nowIso]
        );
        const updated = updRes.rows[0];
        const reasonCode = sanitizeReasonCode(
          input.reasonCode,
          wasOptedOut ? 'DL_OPT_IN_AFTER_OPT_OUT' : 'DL_NOTIFICATIONS_ACTIVATED'
        );

        await recordDlTelegramAuditEvent(
          {
            downlineId: updated.downline_id,
            telegramAccountId: updated.id,
            telegramUserId,
            telegramChatId,
            eventType: 'account_reactivated',
            actor: 'dl',
            reasonCode,
            telegramUpdateId,
            details: {
              ...sanitizeAuditDetails(input.details, env),
              notificationsEnabled: true,
              previousNotificationsEnabled: account.notifications_enabled,
              previousOptedOut: wasOptedOut,
            },
          },
          client,
          env
        );

        return { ok: true, changed: true, account: serializeDlAccount(updated) };
      }

      // Opt-out path (`enabled === false`)
      if (!account.notifications_enabled && account.opted_out) {
        return { ok: true, changed: false, account: serializeDlAccount(account) };
      }

      const reasonCode = sanitizeReasonCode(input.reasonCode, 'DL_OPT_OUT');
      const updRes = await client.query<DlTelegramAccountRecord>(
        `UPDATE dl_telegram_accounts
         SET notifications_enabled = FALSE,
             opted_out = TRUE,
             opted_out_at = $2::timestamptz,
             opt_out_reason = $3,
             updated_at = $2::timestamptz
         WHERE id = $1
         RETURNING *`,
        [account.id, nowIso, reasonCode]
      );
      const updated = updRes.rows[0];

      await recordDlTelegramAuditEvent(
        {
          downlineId: updated.downline_id,
          telegramAccountId: updated.id,
          telegramUserId,
          telegramChatId,
          eventType: 'opt_out_stop',
          actor: 'dl',
          reasonCode,
          telegramUpdateId,
          details: {
            ...sanitizeAuditDetails(input.details, env),
            notificationsEnabled: false,
            optedOut: true,
            previousNotificationsEnabled: account.notifications_enabled,
          },
        },
        client,
        env
      );

      return { ok: true, changed: true, account: serializeDlAccount(updated) };
    }
  );
}

/**
 * Convenience wrapper for Stage 3 Telegram command handlers (e.g. `/notifications on`, `/resume`).
 */
export async function activateDlTelegramNotifications(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    reasonCode?: string;
    details?: Record<string, unknown>;
    expectedAccountId?: number;
    expectedDownlineId?: number;
  },
  deps: TelegramVerificationDeps = {}
): Promise<DlPreferenceResult> {
  return setDlTelegramNotificationPreference({ ...input, enabled: true }, deps);
}

/**
 * Convenience wrapper for Stage 3 Telegram command handlers (e.g. `/stop`, `/notifications off`).
 */
export async function optOutDlTelegramNotifications(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    reasonCode?: string;
    details?: Record<string, unknown>;
    expectedAccountId?: number;
    expectedDownlineId?: number;
  },
  deps: TelegramVerificationDeps = {}
): Promise<DlPreferenceResult> {
  return setDlTelegramNotificationPreference({ ...input, enabled: false }, deps);
}

/**
 * Stage 3-ready service allowing a verified DL to unlink their own Telegram account
 * from inside their private bot conversation.
 */
export async function unlinkDlTelegramAccountByIdentity(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    reasonCode?: string;
    details?: Record<string, unknown>;
    expectedAccountId?: number;
    expectedDownlineId?: number;
  },
  deps: TelegramVerificationDeps = {}
): Promise<DlPreferenceResult> {
  return withVerifiedDlAccount(
    {
      telegramContext: input.telegramContext,
      expectedAccountId: input.expectedAccountId,
      expectedDownlineId: input.expectedDownlineId,
      auditActionLabel: 'dl_account_unlink',
    },
    deps,
    async ({ client, account, telegramUserId, telegramChatId, telegramUpdateId, nowIso, env }) => {
      const reasonCode = sanitizeReasonCode(input.reasonCode, 'DL_UNLINKED');
      const updRes = await client.query<DlTelegramAccountRecord>(
        `UPDATE dl_telegram_accounts
         SET status = 'unbound',
             notifications_enabled = FALSE,
             unbound_at = $2::timestamptz,
             updated_at = $2::timestamptz
         WHERE id = $1
         RETURNING *`,
        [account.id, nowIso]
      );
      const updated = updRes.rows[0];

      await recordDlTelegramAuditEvent(
        {
          downlineId: updated.downline_id,
          telegramAccountId: updated.id,
          telegramUserId,
          telegramChatId,
          eventType: 'account_unlinked',
          actor: 'dl',
          reasonCode,
          telegramUpdateId,
          details: sanitizeAuditDetails(input.details, env),
        },
        client,
        env
      );

      return { ok: true, changed: true, account: serializeDlAccount(updated) };
    }
  );
}

/**
 * Stage 3-ready service allowing a verified DL to reactivate their own `blocked` Telegram
 * account from inside a private bot conversation.
 * Notifications remain disabled (`notifications_enabled = FALSE`) and any prior opt-out
 * flag is preserved until the DL explicitly calls `activateDlTelegramNotifications`.
 */
export async function reactivateDlTelegramAccountByIdentity(
  input: {
    telegramContext: TrustedTelegramIdentityContext | null | undefined;
    reasonCode?: string;
    details?: Record<string, unknown>;
    expectedAccountId?: number;
    expectedDownlineId?: number;
  },
  deps: TelegramVerificationDeps = {}
): Promise<DlPreferenceResult> {
  return withVerifiedDlAccount(
    {
      telegramContext: input.telegramContext,
      expectedAccountId: input.expectedAccountId,
      expectedDownlineId: input.expectedDownlineId,
      auditActionLabel: 'dl_account_reactivate',
    },
    deps,
    async ({ client, account, telegramUserId, telegramChatId, telegramUpdateId, nowIso, env }) => {
      if (account.status !== 'blocked') {
        return {
          ok: false,
          code: 'INVALID_STATE',
          error: 'Only blocked Telegram accounts can be reactivated.',
        };
      }

      const reasonCode = sanitizeReasonCode(input.reasonCode, 'DL_ACCOUNT_REACTIVATED');
      const updRes = await client.query<DlTelegramAccountRecord>(
        `UPDATE dl_telegram_accounts
         SET status = 'active',
             notifications_enabled = FALSE,
             reactivated_at = $2::timestamptz,
             updated_at = $2::timestamptz
         WHERE id = $1
         RETURNING *`,
        [account.id, nowIso]
      );
      const updated = updRes.rows[0];

      await recordDlTelegramAuditEvent(
        {
          downlineId: updated.downline_id,
          telegramAccountId: updated.id,
          telegramUserId,
          telegramChatId,
          eventType: 'account_reactivated',
          actor: 'dl',
          reasonCode,
          telegramUpdateId,
          details: {
            ...sanitizeAuditDetails(input.details, env),
            notificationsEnabled: false,
            preservedOptOut: Boolean(account.opted_out),
          },
        },
        client,
        env
      );

      return { ok: true, changed: true, account: serializeDlAccount(updated) };
    }
  );
}

/**
 * Looks up a DL's active/blocked Telegram binding strictly by immutable numeric Telegram user ID.
 * Never looks up by mutable Telegram username.
 */
export async function findActiveTelegramAccountByUserId(
  telegramUserId: number | string,
  runner: QueryRunner = getPool()
): Promise<DlTelegramAccountRecord | null> {
  const safeId = parsePositiveTelegramId(telegramUserId);
  if (!safeId) return null;
  const res = await runner.query<DlTelegramAccountRecord>(
    `SELECT * FROM dl_telegram_accounts
     WHERE telegram_user_id = $1 AND status <> 'unbound'
     LIMIT 1`,
    [safeId]
  );
  return res.rows[0] ?? null;
}

/**
 * Refreshes the optional mutable display username snapshot for an already-bound numeric user ID.
 * Does not affect identity matching or activation state.
 */
export async function refreshTelegramUsernameMetadata(
  telegramUserId: number | string,
  telegramUsername: string | null | undefined,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const safeId = parsePositiveTelegramId(telegramUserId);
  if (!safeId) return false;
  const cleanUsername = sanitizeTelegramUsername(telegramUsername);
  const res = await runner.query<{ id: number }>(
    `UPDATE dl_telegram_accounts
     SET telegram_username = $2,
         updated_at = NOW()
     WHERE telegram_user_id = $1 AND status <> 'unbound'
     RETURNING id`,
    [safeId, cleanUsername]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}
