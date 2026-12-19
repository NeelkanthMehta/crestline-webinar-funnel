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
  | { ok: true; accountId: number; downlineId: number; status: TelegramAccountStatus }
  | {
      ok: false;
      code: 'UNAUTHORIZED' | 'INVALID_DOWNLINE_ID' | 'ACCOUNT_NOT_FOUND' | 'INVALID_STATE';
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
 * Reactivates a previously blocked/opted-out linked Telegram account.
 * Unbound accounts cannot be reactivated — they require fresh one-time token verification.
 * Keeps `notifications_enabled = FALSE` during Stage 1.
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

    const updRes = await client.query<DlTelegramAccountRecord>(
      `UPDATE dl_telegram_accounts
       SET status = 'active',
           opted_out = FALSE,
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
        reasonCode: input.reasonCode || 'EXPLICIT_REACTIVATION',
        details: {
          ...sanitizeAuditDetails(input.details, env),
          notificationsEnabled: false,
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
    };
  });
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
