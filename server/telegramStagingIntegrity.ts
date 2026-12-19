import crypto from 'node:crypto';
import { Client, type ClientConfig } from 'pg';
import type { QueryRunner } from './db.ts';
import { TELEGRAM_STAGE1_TABLE_NAMES } from './telegramMigration.ts';
import {
  EXPECTED_STAGING_DB_NAME,
  redactDatabaseSecrets,
  type SafeStagingDbIdentity,
  validateStagingDatabaseEnv,
} from './telegramStagingRunner.ts';
import {
  deriveRateLimitAdvisoryLockKey,
  TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS,
  TELEGRAM_RATE_LIMIT_WINDOW_MS,
} from './telegramVerification.ts';

export const STAGING_INTEGRITY_OPT_IN_ENV = 'ALLOW_TELEGRAM_STAGING_INTEGRITY_TESTS';
export const REQUIRED_AUDIT_TRIGGER_NAME = 'trg_dl_telegram_audit_immutable';
export const REQUIRED_AUDIT_FUNCTION_NAME = 'prevent_dl_telegram_audit_mutation';
export const REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME = 'chk_dl_telegram_accounts_private_chat';
export const RATE_LIMIT_KEY_PREFIX = 'tg_user:';

// PostgreSQL pg_trigger.tgtype bit flags: ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16) = 27
const PG_TGTYPE_BEFORE_ROW_UPDATE_OR_DELETE = 1 | 2 | 8 | 16;

const DEFAULT_LOCK_PROBE_TIMEOUT_MS = 300;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const DEFAULT_TEARDOWN_TIMEOUT_MS = 3_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 12_000;
const ALLOWED_SSL_MODES = new Set(['require', 'verify-full']);
const SYNTHETIC_DOWNLINE_COLUMNS = [
  'slot_number',
  'sponsor_code',
  'member_name',
  'is_active',
  'updated_at',
] as const;

const REQUIRED_ATTEMPTS_COLUMNS = [
  'rate_key',
  'telegram_user_id',
  'telegram_chat_id',
  'success',
  'attempted_at',
] as const;

export interface StagingClientLike extends QueryRunner {
  connect(): Promise<unknown>;
  end(): Promise<void>;
  /** Optional hook (or real pg.Client socket destroy fallback) for terminating hung sessions. */
  destroy?: () => void;
}

export interface IntegrityCheckResult {
  id: string;
  label: string;
  passed: boolean;
  sqlState?: string | null;
  detail?: string;
}

export interface StagingIntegrityReport {
  identity: SafeStagingDbIdentity;
  databaseName: string;
  pgVersion: string;
  preflightPassed: boolean;
  passed: boolean;
  checks: IntegrityCheckResult[];
}

export interface StagingIntegrityDeps {
  createClient?: (config: ClientConfig) => StagingClientLike;
  logger?: Pick<typeof console, 'log' | 'error'>;
  getNow?: () => Date;
  lockProbeTimeoutMs?: number;
  lockWaitTimeoutMs?: number;
  operationTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  teardownTimeoutMs?: number;
  /** Allows deterministic verification of cleanup / host validation in unit tests only. */
  syntheticRunId?: string;
}

export interface SyntheticDownlineFixture {
  slotNumber: number;
  sponsorCode: string;
  memberName: string;
  updatedAt: string;
}

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
}

/**
 * Redacts connection URIs, passwords, query parameters, and Telegram secrets from log output.
 */
export function redactIntegritySecrets(
  rawText: string,
  env: Record<string, string | undefined> = process.env
): string {
  if (!rawText) return '';
  let out = redactDatabaseSecrets(rawText, env);
  for (const key of [
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_WEBHOOK_SECRET',
    'WANOTIFIER_WEBHOOK_SECRET',
    'ADMIN_PASSCODE',
    'CRON_SECRET',
  ] as const) {
    const secret = (env[key] || '').trim();
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/([?&](?:password|sslpassword|token|secret|api[_-]?key)=)[^&\s"'`]+/gi, '$1[REDACTED]');
  return out;
}

function getSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as PgErrorShape).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function getPgConstraint(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const constraint = (err as PgErrorShape).constraint;
  return typeof constraint === 'string' && constraint.trim() ? constraint.trim() : null;
}

function sanitizeErrorSummary(
  err: unknown,
  env: Record<string, string | undefined>
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactIntegritySecrets(raw, env).replace(/\s+/g, ' ').trim().slice(0, 220);
}

/**
 * Validates that a staging PostgreSQL connection URL does not disable TLS certificate
 * or hostname verification via query parameters, and returns a normalized `URL` with
 * `sslmode=verify-full` explicitly enforced.
 */
export function validateAndNormalizeStagingTlsUrl(rawConnectionString: string): URL {
  const trimmed = rawConnectionString.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('STAGING_DATABASE_URL is not a valid URL.');
  }

  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    const val = rawValue.trim().toLowerCase();

    if (key === 'sslmode') {
      if (!ALLOWED_SSL_MODES.has(val)) {
        throw new Error(
          `STAGING_DATABASE_URL uses insecure or unsupported sslmode="${val || '<empty>'}" (only "verify-full" or Neon "require" normalized to "verify-full" are permitted). Failing closed.`
        );
      }
    } else if (key === 'ssl') {
      if (val !== 'true' && val !== '1' && val !== 'verify-full') {
        throw new Error(
          `STAGING_DATABASE_URL uses disallowed ssl="${val || '<empty>'}" query parameter that may disable TLS verification. Failing closed.`
        );
      }
    } else if (key === 'uselibpqcompat') {
      if (val !== 'false' && val !== '0') {
        throw new Error(
          'STAGING_DATABASE_URL must not enable uselibpqcompat (it weakens sslmode=require verification semantics). Failing closed.'
        );
      }
    } else if (key === 'rejectunauthorized') {
      if (val !== 'true' && val !== '1') {
        throw new Error(
          'STAGING_DATABASE_URL must not disable rejectUnauthorized. Failing closed.'
        );
      }
    }
  }

  // Strip any weaker/redundant flags and explicitly lock sslmode=verify-full so pg-connection-string
  // cannot override the explicit TLS options below.
  for (const key of Array.from(parsed.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (lower === 'ssl' || lower === 'uselibpqcompat' || lower === 'rejectunauthorized') {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.set('sslmode', 'verify-full');
  return parsed;
}

/**
 * Performs fail-closed staging-only environment validation for live integrity tests:
 * - Reuses `validateStagingDatabaseEnv` (requires STAGING_DATABASE_URL & distinct DATABASE_URL,
 *   rejects identical URLs, matching hosts, same Neon endpoint ID including pooler/direct variants,
 *   non-Neon hosts, and wrong database name).
 * - Additionally rejects insecure TLS / sslmode parameters.
 * - Additionally requires exact `ALLOW_TELEGRAM_STAGING_INTEGRITY_TESTS=true`.
 * - Additionally rejects pooled Neon URLs (`isPooler === true`) because concurrency tests
 *   require independent direct PostgreSQL connections.
 */
export function validateStagingIntegrityEnv(
  env: Record<string, string | undefined>
): {
  stagingConnectionString: string;
  identity: SafeStagingDbIdentity;
} {
  const base = validateStagingDatabaseEnv(env, 'inspect');

  if (env[STAGING_INTEGRITY_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to execute live staging integrity tests without explicit opt-in: set ${STAGING_INTEGRITY_OPT_IN_ENV}=true.`
    );
  }

  if (base.identity.isPooler) {
    throw new Error(
      'STAGING_DATABASE_URL must be a direct (non-pooled) Neon connection for advisory-lock concurrency tests. Remove the "-pooler" host variant.'
    );
  }

  const normalizedUrl = validateAndNormalizeStagingTlsUrl(base.stagingConnectionString);

  return {
    stagingConnectionString: normalizedUrl.toString(),
    identity: base.identity,
  };
}

/**
 * Builds an isolated direct PostgreSQL `ClientConfig` with strict TLS certificate and hostname
 * verification (`sslmode=verify-full`, `rejectUnauthorized: true`, explicit `servername`)
 * and bounded connection/query/statement timeouts. Never accesses `process.env.DATABASE_URL`.
 */
export function buildDirectStagingClientConfig(connectionString: string): ClientConfig {
  const normalizedUrl = validateAndNormalizeStagingTlsUrl(connectionString);
  return {
    host: normalizedUrl.hostname,
    port: normalizedUrl.port ? Number(normalizedUrl.port) : undefined,
    user: decodeURIComponent(normalizedUrl.username),
    password: decodeURIComponent(normalizedUrl.password),
    database: decodeURIComponent(normalizedUrl.pathname.replace(/^\//, '')),
    ssl: {
      rejectUnauthorized: true,
      servername: normalizedUrl.hostname,
    },
    connectionTimeoutMillis: 10_000,
    query_timeout: DEFAULT_OPERATION_TIMEOUT_MS,
    statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
    application_name: 'crestline_tg_staging_integrity',
  };
}

/**
 * Generates an unmistakably synthetic, uniquely identifiable downline fixture using only
 * schema-derived fields (`slot_number`, `sponsor_code`, `member_name`, `is_active`, `updated_at`).
 */
export function buildSyntheticDownlineFixture(
  tag: string,
  now: Date = new Date()
): SyntheticDownlineFixture {
  const slotOffset = crypto.randomInt(0, 199_999_999);
  const randHex = crypto.randomBytes(4).toString('hex').toUpperCase();
  const safeTag = tag.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3) || 'X';
  return {
    slotNumber: 1_900_000_000 + slotOffset,
    sponsorCode: `TGSTG_${safeTag}_${randHex}`.slice(0, 20),
    memberName: '__SYNTHETIC_TG_INTEGRITY_TEST__',
    updatedAt: now.toISOString(),
  };
}

function generateSyntheticTelegramId(): string {
  // 18-digit positive ID well below PostgreSQL BIGINT max (9223372036854775807)
  // and far above real Telegram user IDs.
  const base = 9_000_000_000_000_000n;
  const offset = BigInt(crypto.randomInt(1, 999_999_999));
  return (base + offset).toString();
}

/**
 * Enforces a bounded JavaScript wait around an async operation.
 *
 * IMPORTANT: A JavaScript timeout does NOT cancel an underlying PostgreSQL query on the server.
 * Callers must pair this with server-side `statement_timeout` / `lock_timeout` and must NOT
 * issue concurrent cleanup writes on a client whose prior write timed out in JS.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const guarded = promise.catch((err: unknown) => {
    if (timedOut) {
      // Prevent unhandledRejection when the underlying operation rejects after JS timeout fired.
      return undefined as never;
    }
    throw err;
  });
  try {
    return await Promise.race([
      guarded,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && /^Timed out after \d+ms waiting for /i.test(err.message);
}

async function setLocalTimeouts(
  client: QueryRunner,
  statementTimeoutMs: number,
  lockTimeoutMs: number,
  jsTimeoutMs: number
): Promise<void> {
  const safeStmt = Math.max(1_000, Math.trunc(statementTimeoutMs));
  const safeLock = Math.max(50, Math.trunc(lockTimeoutMs));
  await withTimeout(
    client.query(`SET LOCAL statement_timeout = '${safeStmt}ms'`),
    jsTimeoutMs,
    'SET LOCAL statement_timeout'
  );
  await withTimeout(
    client.query(`SET LOCAL lock_timeout = '${safeLock}ms'`),
    jsTimeoutMs,
    'SET LOCAL lock_timeout'
  );
}

async function safeRollback(
  client: StagingClientLike,
  timeoutMs: number = DEFAULT_TEARDOWN_TIMEOUT_MS
): Promise<boolean> {
  try {
    await withTimeout(client.query('ROLLBACK'), timeoutMs, 'ROLLBACK');
    return true;
  } catch (err) {
    // ignore rollback errors if connection is already aborted/closed/timed out
    if (isTimeoutError(err)) forceDestroyClient(client);
    return false;
  }
}

function forceDestroyClient(client: StagingClientLike): void {
  try {
    if (typeof client.destroy === 'function') {
      client.destroy();
      return;
    }
    const maybePgClient = client as { connection?: { stream?: { destroy?: () => void } } };
    if (typeof maybePgClient.connection?.stream?.destroy === 'function') {
      maybePgClient.connection.stream.destroy();
    }
  } catch {
    // ignore errors while forcing socket termination
  }
}

async function safeClose(
  client: StagingClientLike | null,
  timeoutMs: number = DEFAULT_TEARDOWN_TIMEOUT_MS
): Promise<void> {
  if (!client) return;
  try {
    await withTimeout(client.end(), timeoutMs, 'client close');
  } catch {
    // If graceful close fails or hangs (e.g. outstanding query on dead socket), force-destroy
    // the underlying socket so PostgreSQL detects disconnect, rolls back uncommitted tx, and
    // releases any held pg_advisory_xact_lock.
    forceDestroyClient(client);
  }
}

async function insertSyntheticDownline(
  client: QueryRunner,
  fixture: SyntheticDownlineFixture
): Promise<number> {
  const res = await client.query<{ id: number }>(
    `INSERT INTO downlines (slot_number, sponsor_code, member_name, is_active, updated_at)
     VALUES ($1, $2, $3, TRUE, $4)
     RETURNING id`,
    [fixture.slotNumber, fixture.sponsorCode, fixture.memberName, fixture.updatedAt]
  );
  const id = res.rows[0]?.id;
  if (!Number.isInteger(id)) {
    throw new Error('Synthetic downline INSERT did not return an integer id.');
  }
  return id;
}

async function insertSyntheticAuditEvent(
  client: QueryRunner,
  downlineId: number,
  syntheticUserId: string,
  marker: string
): Promise<number> {
  const res = await client.query<{ id: number }>(
    `INSERT INTO dl_telegram_audit_events (
      downline_id, telegram_user_id, telegram_chat_id,
      event_type, actor, reason_code, details
    ) VALUES ($1, $2, $3, 'verification_failed', 'system', $4, $5::jsonb)
    RETURNING id`,
    [
      downlineId,
      syntheticUserId,
      syntheticUserId,
      `SYNTH_${marker}`.slice(0, 64),
      JSON.stringify({ synthetic: true, suite: 'tg_stage1_integrity', marker }),
    ]
  );
  const id = res.rows[0]?.id;
  if (!Number.isInteger(id)) {
    throw new Error('Synthetic audit event INSERT did not return an integer id.');
  }
  return id;
}

/**
 * Strictly read-only preflight check verifying staging database identity,
 * required Stage 1 tables, trigger uniqueness/definition, private-chat CHECK constraint,
 * ON DELETE SET NULL FK action, advisory-lock/rate-limit schema, and safe `downlines` fixture compatibility.
 */
export async function runStagingIntegrityPreflight(
  client: StagingClientLike,
  expectedIdentity: SafeStagingDbIdentity,
  operationTimeoutMs: number = DEFAULT_OPERATION_TIMEOUT_MS
): Promise<{ databaseName: string; pgVersion: string }> {
  await withTimeout(client.query('BEGIN READ ONLY'), operationTimeoutMs, 'preflight BEGIN READ ONLY');
  try {
    await setLocalTimeouts(
      client,
      DEFAULT_STATEMENT_TIMEOUT_MS,
      DEFAULT_LOCK_WAIT_TIMEOUT_MS,
      operationTimeoutMs
    );
    const metaRes = await client.query<{
      database_name: string;
      pg_version: string;
      server_addr: string | null;
    }>(
      'SELECT current_database() AS database_name, version() AS pg_version, inet_server_addr()::text AS server_addr'
    );
    const databaseName = metaRes.rows[0]?.database_name || '';
    const pgVersion = metaRes.rows[0]?.pg_version || '';

    if (databaseName !== EXPECTED_STAGING_DB_NAME) {
      throw new Error(
        `Connected database "${databaseName || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
      );
    }
    if (expectedIdentity.database !== EXPECTED_STAGING_DB_NAME || expectedIdentity.isPooler) {
      throw new Error('Staging identity check failed during preflight.');
    }

    // 1. All 4 Telegram Stage 1 tables must exist in public
    const tablesRes = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name ASC`,
      [[...TELEGRAM_STAGE1_TABLE_NAMES]]
    );
    const foundTables = new Set(tablesRes.rows.map((r) => r.table_name));
    const missingTables = TELEGRAM_STAGE1_TABLE_NAMES.filter((t) => !foundTables.has(t));
    if (missingTables.length > 0) {
      throw new Error(`Missing required Telegram tables: ${missingTables.join(', ')}`);
    }

    // 2. Exactly one enabled BEFORE DELETE OR UPDATE FOR EACH ROW audit trigger calling expected function
    const triggerRes = await client.query<{
      trigger_name: string;
      enabled_state: string;
      tgtype_mask: number;
      function_schema: string;
      function_name: string;
    }>(
      `SELECT
         tg.tgname AS trigger_name,
         tg.tgenabled AS enabled_state,
         tg.tgtype AS tgtype_mask,
         pns.nspname AS function_schema,
         p.proname AS function_name
       FROM pg_trigger tg
       JOIN pg_class cls ON cls.oid = tg.tgrelid
       JOIN pg_namespace ns ON ns.oid = cls.relnamespace
       JOIN pg_proc p ON p.oid = tg.tgfoid
       JOIN pg_namespace pns ON pns.oid = p.pronamespace
       WHERE ns.nspname = 'public'
         AND cls.relname = 'dl_telegram_audit_events'
         AND NOT tg.tgisinternal
       ORDER BY tg.tgname ASC`,
      []
    );
    if (triggerRes.rows.length !== 1) {
      throw new Error(
        `Expected exactly 1 non-internal trigger on public.dl_telegram_audit_events, found ${triggerRes.rows.length}.`
      );
    }
    const trig = triggerRes.rows[0];
    if (
      trig.trigger_name !== REQUIRED_AUDIT_TRIGGER_NAME ||
      trig.enabled_state !== 'O' ||
      Number(trig.tgtype_mask) !== PG_TGTYPE_BEFORE_ROW_UPDATE_OR_DELETE ||
      trig.function_schema !== 'public' ||
      trig.function_name !== REQUIRED_AUDIT_FUNCTION_NAME
    ) {
      throw new Error(
        'Audit immutability trigger on public.dl_telegram_audit_events does not match expected Stage 1.2 definition.'
      );
    }

    // 3. Audit FK downline_id -> downlines ON DELETE SET NULL ('n')
    const fkRes = await client.query<{ confdeltype: string; ref_table: string }>(
      `SELECT c.confdeltype::text AS confdeltype, rt.relname AS ref_table
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
       JOIN pg_class rt ON rt.oid = c.confrelid
       WHERE n.nspname = 'public'
         AND t.relname = 'dl_telegram_audit_events'
         AND c.contype = 'f'
         AND a.attname = 'downline_id'`,
      []
    );
    if (
      fkRes.rows.length !== 1 ||
      fkRes.rows[0].ref_table !== 'downlines' ||
      fkRes.rows[0].confdeltype !== 'n'
    ) {
      throw new Error(
        'Expected dl_telegram_audit_events.downline_id FK to reference downlines with ON DELETE SET NULL.'
      );
    }

    // 4. Private-chat CHECK constraint exists on dl_telegram_accounts
    const chkRes = await client.query<{ conname: string }>(
      `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public'
         AND t.relname = 'dl_telegram_accounts'
         AND c.contype = 'c'
         AND c.conname = $1`,
      [REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME]
    );
    if (chkRes.rows.length !== 1) {
      throw new Error(
        `Missing required CHECK constraint "${REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME}" on public.dl_telegram_accounts.`
      );
    }

    // 5. Rate-limit table columns and pg_advisory_xact_lock(bigint)
    const attemptsColRes = await client.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'dl_telegram_verification_attempts'`,
      []
    );
    const attemptCols = new Set(attemptsColRes.rows.map((r) => r.column_name));
    const missingAttemptCols = REQUIRED_ATTEMPTS_COLUMNS.filter((c) => !attemptCols.has(c));
    if (missingAttemptCols.length > 0) {
      throw new Error(
        `Missing required columns on dl_telegram_verification_attempts: ${missingAttemptCols.join(', ')}`
      );
    }

    const advLockRes = await client.query<{ proname: string }>(
      `SELECT p.proname
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'pg_catalog'
         AND p.proname = 'pg_advisory_xact_lock'
         AND pg_get_function_identity_arguments(p.oid) = 'bigint'`,
      []
    );
    if (advLockRes.rows.length < 1) {
      throw new Error('Required PostgreSQL function pg_catalog.pg_advisory_xact_lock(bigint) not found.');
    }

    // 6. Verify `downlines` schema supports the minimal synthetic fixture with zero unexpected constraints/triggers
    const dlColRes = await client.query<{
      column_name: string;
      is_nullable: string;
      column_default: string | null;
      is_identity: string;
    }>(
      `SELECT column_name, is_nullable, column_default, is_identity
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'downlines'`,
      []
    );
    if (dlColRes.rows.length === 0) {
      throw new Error('Required table public.downlines does not exist.');
    }
    const dlColNames = new Set(dlColRes.rows.map((r) => r.column_name));
    const missingDlCols = ['id', ...SYNTHETIC_DOWNLINE_COLUMNS].filter((c) => !dlColNames.has(c));
    if (missingDlCols.length > 0) {
      throw new Error(`Missing required columns on public.downlines: ${missingDlCols.join(', ')}`);
    }
    const supplied = new Set<string>(SYNTHETIC_DOWNLINE_COLUMNS);
    const unexpectedRequiredCols = dlColRes.rows
      .filter(
        (r) =>
          r.is_nullable === 'NO' &&
          r.column_default === null &&
          r.is_identity !== 'YES' &&
          !supplied.has(r.column_name)
      )
      .map((r) => r.column_name);
    if (unexpectedRequiredCols.length > 0) {
      throw new Error(
        `Table public.downlines has unexpected NOT NULL columns without defaults: ${unexpectedRequiredCols.join(', ')}`
      );
    }

    const dlExtraChkRes = await client.query<{ conname: string }>(
      `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public'
         AND t.relname = 'downlines'
         AND c.contype = 'c'`,
      []
    );
    if (dlExtraChkRes.rows.length > 0) {
      throw new Error(
        `Table public.downlines has unexpected CHECK constraints (${dlExtraChkRes.rows.map((r) => r.conname).join(', ')}); refusing to insert synthetic fixture.`
      );
    }

    const dlTriggerRes = await client.query<{ tgname: string }>(
      `SELECT tg.tgname
       FROM pg_trigger tg
       JOIN pg_class t ON t.oid = tg.tgrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public'
         AND t.relname = 'downlines'
         AND NOT tg.tgisinternal`,
      []
    );
    if (dlTriggerRes.rows.length > 0) {
      throw new Error(
        `Table public.downlines has unexpected non-internal triggers (${dlTriggerRes.rows.map((r) => r.tgname).join(', ')}); refusing to insert synthetic fixture.`
      );
    }

    return { databaseName, pgVersion };
  } finally {
    await safeRollback(client);
  }
}

async function executeTargetedAttemptCleanup(
  client: StagingClientLike,
  insertedIds: readonly number[],
  rateKey: string,
  syntheticUserId: string,
  cleanupTimeoutMs: number,
  teardownTimeoutMs: number
): Promise<void> {
  let txOpen = false;
  try {
    await withTimeout(client.query('BEGIN'), cleanupTimeoutMs, 'cleanup BEGIN');
    txOpen = true;
    await setLocalTimeouts(client, cleanupTimeoutMs, cleanupTimeoutMs, cleanupTimeoutMs);
    await withTimeout(
      client.query(
        `DELETE FROM dl_telegram_verification_attempts
         WHERE id = ANY($1::int[])
           AND rate_key = $2
           AND telegram_user_id = $3::bigint`,
        [insertedIds, rateKey, syntheticUserId]
      ),
      cleanupTimeoutMs,
      'cleanup DELETE'
    );
    await withTimeout(client.query('COMMIT'), cleanupTimeoutMs, 'cleanup COMMIT');
    txOpen = false;
  } finally {
    if (txOpen) {
      await safeRollback(client, teardownTimeoutMs);
    }
  }
}

async function verifyFallbackStagingDatabaseIdentity(
  client: StagingClientLike,
  expectedIdentity: SafeStagingDbIdentity,
  clientConfig: ClientConfig,
  cleanupTimeoutMs: number,
  teardownTimeoutMs: number
): Promise<void> {
  const configuredHost = String(clientConfig.host || '').trim().toLowerCase();
  const configuredDatabase = String(clientConfig.database || '').trim();
  if (
    expectedIdentity.isPooler ||
    expectedIdentity.database !== EXPECTED_STAGING_DB_NAME ||
    !configuredHost ||
    configuredHost !== expectedIdentity.hostname ||
    configuredDatabase !== EXPECTED_STAGING_DB_NAME
  ) {
    throw new Error('Fallback cleanup client configuration does not match expected staging identity.');
  }

  await withTimeout(client.query('BEGIN READ ONLY'), cleanupTimeoutMs, 'fallback identity BEGIN READ ONLY');
  try {
    await setLocalTimeouts(client, cleanupTimeoutMs, cleanupTimeoutMs, cleanupTimeoutMs);
    const metaRes = await withTimeout(
      client.query<{ database_name: string }>('SELECT current_database() AS database_name'),
      cleanupTimeoutMs,
      'fallback identity check'
    );
    const dbName = metaRes.rows[0]?.database_name || '';
    if (dbName !== EXPECTED_STAGING_DB_NAME) {
      throw new Error(
        `Fallback cleanup database "${dbName || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Refusing to run cleanup DELETE.`
      );
    }
  } finally {
    await safeRollback(client, teardownTimeoutMs);
  }
}

/**
 * Test A: Verifies real PostgreSQL advisory-lock serialization (`pg_advisory_xact_lock`)
 * across two independent direct connections and the exact 5-attempt / 15-minute rate-limit
 * boundary query semantics from `server/telegramVerification.ts`.
 *
 * NOTE: An abrupt process/machine termination (`SIGKILL`, power loss) cannot guarantee
 * application-level cleanup; all synthetic rows remain uniquely identifiable via the
 * dedicated `9_000_000_000_000_000+` synthetic Telegram user ID and `tg_user:` rate key.
 */
export async function runTestAAdvisoryLockAndRateLimit(
  clientA: StagingClientLike,
  clientB: StagingClientLike,
  options: {
    now: Date;
    env: Record<string, string | undefined>;
    lockProbeTimeoutMs: number;
    lockWaitTimeoutMs: number;
    operationTimeoutMs: number;
    cleanupTimeoutMs?: number;
    teardownTimeoutMs?: number;
    syntheticUserId?: string;
    expectedIdentity?: SafeStagingDbIdentity;
    fallbackClientConfig?: ClientConfig;
    createFallbackClient?: (config: ClientConfig) => StagingClientLike;
  }
): Promise<IntegrityCheckResult[]> {
  const syntheticUserId = options.syntheticUserId ?? generateSyntheticTelegramId();
  const rateKey = `${RATE_LIMIT_KEY_PREFIX}${syntheticUserId}`;
  const lockKey = deriveRateLimitAdvisoryLockKey(syntheticUserId);
  const windowStartIso = new Date(
    options.now.getTime() - TELEGRAM_RATE_LIMIT_WINDOW_MS
  ).toISOString();
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const teardownTimeoutMs = options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS;
  const insertedIds: number[] = [];

  let lockSerializationPassed = false;
  let lockSerializationDetail = '';
  let lockSerializationSqlState: string | null = null;
  let rateLimitPassed = false;
  let rateLimitDetail = '';
  let rateLimitSqlState: string | null = null;
  let clientAUnresolvedWrite = false;
  let clientBUnresolvedQuery = false;

  const insertAttempt = async (client: QueryRunner, offsetMs: number): Promise<number> => {
    const attemptIso = new Date(options.now.getTime() - offsetMs).toISOString();
    let res: { rows: Array<{ id: number }>; rowCount: number | null };
    try {
      res = await withTimeout(
        client.query<{ id: number }>(
          `INSERT INTO dl_telegram_verification_attempts (
            rate_key, telegram_user_id, telegram_chat_id, success, attempted_at
          ) VALUES ($1, $2, $3, FALSE, $4::timestamptz)
          RETURNING id`,
          [rateKey, syntheticUserId, syntheticUserId, attemptIso]
        ),
        options.operationTimeoutMs,
        'synthetic attempt INSERT'
      );
    } catch (err) {
      if (isTimeoutError(err)) {
        clientAUnresolvedWrite = true;
      }
      throw err;
    }
    const id = res.rows[0]?.id;
    if (!Number.isInteger(id)) {
      throw new Error('Synthetic verification attempt INSERT did not return an integer id.');
    }
    insertedIds.push(id);
    return id;
  };

  let txAActive = false;
  let txBActive = false;

  try {
    // Seed 4 prior failed attempts inside the 15-minute window on Connection A (committed setup)
    await withTimeout(
      clientA.query('BEGIN ISOLATION LEVEL READ COMMITTED'),
      options.operationTimeoutMs,
      'Test A seed BEGIN'
    );
    txAActive = true;
    await setLocalTimeouts(
      clientA,
      options.operationTimeoutMs,
      options.lockWaitTimeoutMs,
      options.operationTimeoutMs
    );
    for (let i = 4; i >= 1; i -= 1) {
      await insertAttempt(clientA, i * 60_000);
    }
    try {
      await withTimeout(clientA.query('COMMIT'), options.operationTimeoutMs, 'Test A seed COMMIT');
    } catch (err) {
      if (isTimeoutError(err)) clientAUnresolvedWrite = true;
      throw err;
    }
    txAActive = false;

    // 1. Connection A begins a transaction and acquires the app advisory transaction lock.
    await withTimeout(
      clientA.query('BEGIN ISOLATION LEVEL READ COMMITTED'),
      options.operationTimeoutMs,
      'Test A lock BEGIN'
    );
    txAActive = true;
    await setLocalTimeouts(
      clientA,
      options.operationTimeoutMs,
      options.lockWaitTimeoutMs,
      options.operationTimeoutMs
    );
    await withTimeout(
      clientA.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]),
      options.operationTimeoutMs,
      'Connection A advisory lock acquisition'
    );

    // 2. A inserts the 5th failed attempt while holding the lock (uncommitted).
    await insertAttempt(clientA, 1_000);

    // 3. Connection B begins a separate transaction and probes the same advisory lock with a bounded lock_timeout.
    await withTimeout(
      clientB.query('BEGIN ISOLATION LEVEL READ COMMITTED'),
      options.operationTimeoutMs,
      'Connection B BEGIN'
    );
    txBActive = true;
    await setLocalTimeouts(
      clientB,
      options.operationTimeoutMs,
      options.lockWaitTimeoutMs,
      options.operationTimeoutMs
    );
    await withTimeout(
      clientB.query('SAVEPOINT sp_lock_probe'),
      options.operationTimeoutMs,
      'Connection B SAVEPOINT'
    );
    await withTimeout(
      clientB.query(`SET LOCAL lock_timeout = '${Math.max(50, options.lockProbeTimeoutMs)}ms'`),
      options.operationTimeoutMs,
      'Connection B probe lock_timeout'
    );

    let probeBlockedWith55P03 = false;
    try {
      await withTimeout(
        clientB.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]),
        options.operationTimeoutMs,
        'Connection B advisory lock probe'
      );
    } catch (probeErr) {
      if (isTimeoutError(probeErr)) {
        clientBUnresolvedQuery = true;
      }
      const code = getSqlState(probeErr);
      lockSerializationSqlState = code;
      if (code === '55P03') {
        probeBlockedWith55P03 = true;
      } else {
        throw probeErr;
      }
    }

    await withTimeout(
      clientB.query('ROLLBACK TO SAVEPOINT sp_lock_probe'),
      options.operationTimeoutMs,
      'Connection B ROLLBACK TO SAVEPOINT'
    );
    if (!probeBlockedWith55P03) {
      lockSerializationDetail = 'Connection B unexpectedly acquired the advisory lock while A held it.';
      throw new Error(lockSerializationDetail);
    }

    // 4. Start B waiting on the lock with a bounded timeout, verify it does not finish before A commits, then commit A.
    await withTimeout(
      clientB.query(`SET LOCAL lock_timeout = '${Math.max(500, options.lockWaitTimeoutMs)}ms'`),
      options.operationTimeoutMs,
      'Connection B wait lock_timeout'
    );
    let bAcquired = false;
    let bWaitError: unknown = null;
    const bWaitPromise = clientB
      .query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey])
      .then(
        () => {
          bAcquired = true;
        },
        (err: unknown) => {
          bWaitError = err;
        }
      );

    await new Promise((resolve) => setTimeout(resolve, 100));
    if (bWaitError) {
      throw bWaitError;
    }
    if (bAcquired) {
      try {
        await withTimeout(clientA.query('COMMIT'), options.operationTimeoutMs, 'Test A early COMMIT');
      } catch (err) {
        if (isTimeoutError(err)) clientAUnresolvedWrite = true;
      }
      txAActive = false;
      lockSerializationDetail = 'Connection B completed lock acquisition before Connection A committed.';
      throw new Error(lockSerializationDetail);
    }

    try {
      await withTimeout(clientA.query('COMMIT'), options.operationTimeoutMs, 'Test A lock COMMIT');
    } catch (err) {
      if (isTimeoutError(err)) clientAUnresolvedWrite = true;
      throw err;
    }
    txAActive = false;

    try {
      await withTimeout(
        bWaitPromise,
        options.operationTimeoutMs,
        'Connection B advisory lock acquisition after A commit'
      );
    } catch (waitTimeoutErr) {
      if (isTimeoutError(waitTimeoutErr)) {
        clientBUnresolvedQuery = true;
      }
      throw waitTimeoutErr;
    }
    if (bWaitError) {
      throw bWaitError;
    }
    if (!bAcquired) {
      lockSerializationDetail = 'Connection B did not acquire advisory lock after Connection A committed.';
      throw new Error(lockSerializationDetail);
    }
    lockSerializationPassed = true;
    lockSerializationSqlState = '55P03';
    lockSerializationDetail = 'Connection B blocked (SQLSTATE 55P03) while A held lock and acquired immediately after A committed.';

    // 5. Connection B executes the exact rate-limit count query from `server/telegramVerification.ts`.
    const countRes = await withTimeout(
      clientB.query<{ attempt_count: string | number }>(
        `SELECT COUNT(*)::text AS attempt_count
         FROM dl_telegram_verification_attempts
         WHERE rate_key = $1
           AND success = FALSE
           AND attempted_at >= $2::timestamptz`,
        [rateKey, windowStartIso]
      ),
      options.operationTimeoutMs,
      'Connection B rate-limit count query'
    );
    const rawCount = countRes.rows[0]?.attempt_count ?? 0;
    const count =
      typeof rawCount === 'number' ? rawCount : Number.parseInt(String(rawCount), 10) || 0;
    if (count === TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS && count >= TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS) {
      rateLimitPassed = true;
      rateLimitDetail = `Observed ${count}/${TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS} failed attempts in the 15-minute window after lock handoff.`;
    } else {
      rateLimitDetail = `Expected ${TELEGRAM_RATE_LIMIT_MAX_ATTEMPTS} failed attempts, observed ${count}.`;
    }

    await safeRollback(clientB, teardownTimeoutMs);
    txBActive = false;
  } catch (err) {
    const code = getSqlState(err);
    const summary = sanitizeErrorSummary(err, options.env);
    if (!lockSerializationPassed) {
      lockSerializationSqlState = lockSerializationSqlState ?? code;
      lockSerializationDetail = lockSerializationDetail || summary;
    } else if (!rateLimitPassed) {
      rateLimitSqlState = code;
      rateLimitDetail = rateLimitDetail || summary;
    }
  } finally {
    if (txBActive && !clientBUnresolvedQuery) {
      await safeRollback(clientB, teardownTimeoutMs);
    } else if (txBActive && clientBUnresolvedQuery) {
      // Do not queue queries behind an unresolved timed-out wait; destroy/close session to release lock.
      forceDestroyClient(clientB);
    }
    if (txAActive && !clientAUnresolvedWrite) {
      await safeRollback(clientA, teardownTimeoutMs);
    } else if (txAActive && clientAUnresolvedWrite) {
      forceDestroyClient(clientA);
    }

    // Resilient narrow cleanup of ONLY the exact synthetic IDs returned by our own INSERTs.
    // Never race cleanup while an earlier INSERT or COMMIT on clientA may still be unresolved.
    if (insertedIds.length > 0) {
      if (clientAUnresolvedWrite) {
        rateLimitPassed = false;
        rateLimitDetail =
          'Cleanup deferred: an earlier INSERT or COMMIT on clientA timed out in JS and may still be unresolved. Session termination requested; verify synthetic attempts manually.';
      } else {
        const cleanupErrors: string[] = [];
        let cleaned = false;

        // Tier 1: clientA
        try {
          await executeTargetedAttemptCleanup(
            clientA,
            insertedIds,
            rateKey,
            syntheticUserId,
            cleanupTimeoutMs,
            teardownTimeoutMs
          );
          cleaned = true;
        } catch (errA) {
          cleanupErrors.push(`clientA: ${sanitizeErrorSummary(errA, options.env)}`);
        }

        // Tier 2: clientB (only if clientB has no unresolved in-flight query)
        if (!cleaned && !clientBUnresolvedQuery) {
          try {
            await executeTargetedAttemptCleanup(
              clientB,
              insertedIds,
              rateKey,
              syntheticUserId,
              cleanupTimeoutMs,
              teardownTimeoutMs
            );
            cleaned = true;
          } catch (errB) {
            cleanupErrors.push(`clientB: ${sanitizeErrorSummary(errB, options.env)}`);
          }
        } else if (!cleaned && clientBUnresolvedQuery) {
          cleanupErrors.push('clientB: skipped due to unresolved timed-out query');
        }

        // Tier 3: One fresh direct staging client using the already validated STAGING_DATABASE_URL config
        if (
          !cleaned &&
          options.createFallbackClient &&
          options.fallbackClientConfig &&
          options.expectedIdentity
        ) {
          let fallbackClient: StagingClientLike | null = null;
          try {
            fallbackClient = options.createFallbackClient(options.fallbackClientConfig);
            await withTimeout(
              fallbackClient.connect(),
              cleanupTimeoutMs,
              'fallback cleanup direct connection'
            );
            await verifyFallbackStagingDatabaseIdentity(
              fallbackClient,
              options.expectedIdentity,
              options.fallbackClientConfig,
              cleanupTimeoutMs,
              teardownTimeoutMs
            );
            await executeTargetedAttemptCleanup(
              fallbackClient,
              insertedIds,
              rateKey,
              syntheticUserId,
              cleanupTimeoutMs,
              teardownTimeoutMs
            );
            cleaned = true;
          } catch (errFallback) {
            cleanupErrors.push(`fallback: ${sanitizeErrorSummary(errFallback, options.env)}`);
          } finally {
            await safeClose(fallbackClient, teardownTimeoutMs);
          }
        }

        if (!cleaned) {
          rateLimitPassed = false;
          rateLimitDetail = `Test cleanup failed across all attempts (${cleanupErrors.join('; ')})`;
        }
      }
    }
  }

  return [
    {
      id: 'A1',
      label: 'Advisory lock serialization',
      passed: lockSerializationPassed,
      sqlState: lockSerializationSqlState,
      detail: lockSerializationDetail,
    },
    {
      id: 'A2',
      label: 'Rate-limit threshold',
      passed: rateLimitPassed,
      sqlState: rateLimitSqlState,
      detail: rateLimitDetail,
    },
  ];
}

/**
 * Test B: Verifies audit immutability trigger protections (B1 DELETE, B2 immutable UPDATE,
 * B3 direct FK-null while parent exists) and legitimate PostgreSQL ON DELETE SET NULL
 * housekeeping (B4) inside rolled-back transactions.
 */
export async function runTestBAuditImmutability(
  client: StagingClientLike,
  options: { now: Date; env: Record<string, string | undefined>; operationTimeoutMs: number }
): Promise<IntegrityCheckResult[]> {
  const results: IntegrityCheckResult[] = [];
  const syntheticUserId = generateSyntheticTelegramId();

  // B1 - B3 in one transaction, each rejection isolated with a SAVEPOINT
  try {
    await client.query('BEGIN');
    await setLocalTimeouts(client, options.operationTimeoutMs, DEFAULT_LOCK_WAIT_TIMEOUT_MS, options.operationTimeoutMs);
    const fixture = buildSyntheticDownlineFixture('B1', options.now);
    const downlineId = await insertSyntheticDownline(client, fixture);
    const auditId = await insertSyntheticAuditEvent(client, downlineId, syntheticUserId, 'B123');

    // B1 — DELETE protection
    await client.query('SAVEPOINT sp_b1_delete');
    try {
      await client.query('DELETE FROM dl_telegram_audit_events WHERE id = $1', [auditId]);
      results.push({
        id: 'B1',
        label: 'Audit DELETE protection',
        passed: false,
        detail: 'DELETE unexpectedly succeeded; immutability trigger did not reject it.',
      });
    } catch (err) {
      const sqlState = getSqlState(err);
      const msg = sanitizeErrorSummary(err, options.env);
      const ok = sqlState === 'P0001' && /append-only; DELETE is forbidden/i.test(msg);
      results.push({
        id: 'B1',
        label: 'Audit DELETE protection',
        passed: ok,
        sqlState,
        detail: ok ? 'Rejected by immutability trigger as expected.' : `Unexpected error: ${msg}`,
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_b1_delete');
    }

    // B2 — Immutable UPDATE protection
    await client.query('SAVEPOINT sp_b2_update');
    try {
      await client.query(
        'UPDATE dl_telegram_audit_events SET reason_code = $2, details = $3::jsonb WHERE id = $1',
        [auditId, 'TAMPERED', JSON.stringify({ tampered: true })]
      );
      results.push({
        id: 'B2',
        label: 'Audit immutable UPDATE protection',
        passed: false,
        detail: 'UPDATE unexpectedly succeeded; immutability trigger did not reject it.',
      });
    } catch (err) {
      const sqlState = getSqlState(err);
      const msg = sanitizeErrorSummary(err, options.env);
      const ok =
        sqlState === 'P0001' && /append-only; immutable columns cannot be modified/i.test(msg);
      results.push({
        id: 'B2',
        label: 'Audit immutable UPDATE protection',
        passed: ok,
        sqlState,
        detail: ok ? 'Rejected by immutability trigger as expected.' : `Unexpected error: ${msg}`,
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_b2_update');
    }

    // B3 — Direct FK-null protection while parent downline still exists
    await client.query('SAVEPOINT sp_b3_fk_null');
    try {
      await client.query('UPDATE dl_telegram_audit_events SET downline_id = NULL WHERE id = $1', [
        auditId,
      ]);
      results.push({
        id: 'B3',
        label: 'Audit direct FK-null protection',
        passed: false,
        detail: 'Setting downline_id = NULL while parent exists unexpectedly succeeded.',
      });
    } catch (err) {
      const sqlState = getSqlState(err);
      const msg = sanitizeErrorSummary(err, options.env);
      const ok =
        sqlState === 'P0001' &&
        /downline_id cannot be modified while parent exists/i.test(msg);
      results.push({
        id: 'B3',
        label: 'Audit direct FK-null protection',
        passed: ok,
        sqlState,
        detail: ok ? 'Rejected by immutability trigger as expected.' : `Unexpected error: ${msg}`,
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_b3_fk_null');
    }
  } catch (err) {
    const sqlState = getSqlState(err);
    const msg = sanitizeErrorSummary(err, options.env);
    for (const [id, label] of [
      ['B1', 'Audit DELETE protection'],
      ['B2', 'Audit immutable UPDATE protection'],
      ['B3', 'Audit direct FK-null protection'],
    ] as const) {
      if (!results.some((r) => r.id === id)) {
        results.push({ id, label, passed: false, sqlState, detail: msg });
      }
    }
  } finally {
    await safeRollback(client);
  }

  // B4 — Legitimate ON DELETE SET NULL housekeeping in a separate rolled-back transaction
  try {
    await client.query('BEGIN');
    await setLocalTimeouts(client, options.operationTimeoutMs, DEFAULT_LOCK_WAIT_TIMEOUT_MS, options.operationTimeoutMs);
    const fixture = buildSyntheticDownlineFixture('B4', options.now);
    const downlineId = await insertSyntheticDownline(client, fixture);
    const auditId = await insertSyntheticAuditEvent(client, downlineId, syntheticUserId, 'B4');

    await client.query('DELETE FROM downlines WHERE id = $1', [downlineId]);
    const checkRes = await client.query<{ id: number; downline_id: number | null }>(
      'SELECT id, downline_id FROM dl_telegram_audit_events WHERE id = $1',
      [auditId]
    );
    const row = checkRes.rows[0];
    if (row && row.downline_id === null) {
      results.push({
        id: 'B4',
        label: 'Legitimate ON DELETE SET NULL',
        passed: true,
        detail: 'Parent downline deletion succeeded and audit downline_id was set to NULL.',
      });
    } else {
      results.push({
        id: 'B4',
        label: 'Legitimate ON DELETE SET NULL',
        passed: false,
        detail: row
          ? `Expected audit downline_id = NULL, observed ${String(row.downline_id)}.`
          : 'Audit row disappeared unexpectedly after parent downline deletion.',
      });
    }
  } catch (err) {
    results.push({
      id: 'B4',
      label: 'Legitimate ON DELETE SET NULL',
      passed: false,
      sqlState: getSqlState(err),
      detail: sanitizeErrorSummary(err, options.env),
    });
  } finally {
    await safeRollback(client);
  }

  return results;
}

/**
 * Test C: Verifies `chk_dl_telegram_accounts_private_chat` constraint semantics
 * inside a single rolled-back transaction using savepoints.
 */
export async function runTestCPrivateChatConstraint(
  client: StagingClientLike,
  options: { now: Date; env: Record<string, string | undefined>; operationTimeoutMs: number }
): Promise<IntegrityCheckResult[]> {
  const results: IntegrityCheckResult[] = [];
  const userIdA = generateSyntheticTelegramId();
  const mismatchedChatId = (BigInt(userIdA) + 1n).toString();
  const unboundUserId = (BigInt(userIdA) + 2n).toString();
  const unboundChatId = (BigInt(userIdA) + 3n).toString();

  try {
    await client.query('BEGIN');
    await setLocalTimeouts(client, options.operationTimeoutMs, DEFAULT_LOCK_WAIT_TIMEOUT_MS, options.operationTimeoutMs);
    const fixture = buildSyntheticDownlineFixture('C1', options.now);
    const downlineId = await insertSyntheticDownline(client, fixture);

    // C1 — Mismatched bound account must fail with SQLSTATE 23514
    await client.query('SAVEPOINT sp_c1_mismatch');
    try {
      await client.query(
        `INSERT INTO dl_telegram_accounts (
          downline_id, telegram_user_id, telegram_chat_id,
          status, notifications_enabled, opted_out
        ) VALUES ($1, $2, $3, 'active', FALSE, FALSE)`,
        [downlineId, userIdA, mismatchedChatId]
      );
      results.push({
        id: 'C1',
        label: 'Private-chat mismatch rejection',
        passed: false,
        detail: 'Bound account with mismatched user/chat IDs unexpectedly succeeded.',
      });
    } catch (err) {
      const sqlState = getSqlState(err);
      const constraint = getPgConstraint(err);
      const msg = sanitizeErrorSummary(err, options.env);
      const matchesConstraint =
        constraint === REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME ||
        msg.includes(REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME);
      const ok = sqlState === '23514' && matchesConstraint;
      results.push({
        id: 'C1',
        label: 'Private-chat mismatch rejection',
        passed: ok,
        sqlState,
        detail: ok
          ? `Rejected by ${REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME} (SQLSTATE 23514).`
          : `Unexpected error: ${msg}`,
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_c1_mismatch');
    }

    // C2 — Valid bound account with equal positive user and chat IDs must succeed
    await client.query('SAVEPOINT sp_c2_valid');
    try {
      const ins = await client.query<{ id: number }>(
        `INSERT INTO dl_telegram_accounts (
          downline_id, telegram_user_id, telegram_chat_id,
          status, notifications_enabled, opted_out
        ) VALUES ($1, $2, $2, 'active', FALSE, FALSE)
        RETURNING id`,
        [downlineId, userIdA]
      );
      const ok = Number.isInteger(ins.rows[0]?.id);
      results.push({
        id: 'C2',
        label: 'Valid private-chat binding',
        passed: ok,
        detail: ok
          ? 'Bound account with matching positive user/chat IDs accepted.'
          : 'INSERT did not return an account id.',
      });
    } catch (err) {
      results.push({
        id: 'C2',
        label: 'Valid private-chat binding',
        passed: false,
        sqlState: getSqlState(err),
        detail: sanitizeErrorSummary(err, options.env),
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_c2_valid');
    }

    // C3 — Unbound account must be accepted even when historical IDs differ
    await client.query('SAVEPOINT sp_c3_unbound');
    try {
      const ins = await client.query<{ id: number }>(
        `INSERT INTO dl_telegram_accounts (
          downline_id, telegram_user_id, telegram_chat_id,
          status, notifications_enabled, opted_out
        ) VALUES ($1, $2, $3, 'unbound', FALSE, FALSE)
        RETURNING id`,
        [downlineId, unboundUserId, unboundChatId]
      );
      const ok = Number.isInteger(ins.rows[0]?.id);
      results.push({
        id: 'C3',
        label: 'Unbound account acceptance',
        passed: ok,
        detail: ok
          ? 'Unbound account with differing historical IDs accepted.'
          : 'INSERT did not return an account id.',
      });
    } catch (err) {
      results.push({
        id: 'C3',
        label: 'Unbound account acceptance',
        passed: false,
        sqlState: getSqlState(err),
        detail: sanitizeErrorSummary(err, options.env),
      });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT sp_c3_unbound');
    }
  } catch (err) {
    const sqlState = getSqlState(err);
    const msg = sanitizeErrorSummary(err, options.env);
    for (const [id, label] of [
      ['C1', 'Private-chat mismatch rejection'],
      ['C2', 'Valid private-chat binding'],
      ['C3', 'Unbound account acceptance'],
    ] as const) {
      if (!results.some((r) => r.id === id)) {
        results.push({ id, label, passed: false, sqlState, detail: msg });
      }
    }
  } finally {
    await safeRollback(client);
  }

  return results;
}

export function formatIntegrityReport(report: StagingIntegrityReport): string[] {
  const lines = [
    `[Telegram Staging Integrity] host=${report.identity.hostname} database=${report.databaseName} pooler=${report.identity.isPooler}`,
    `PostgreSQL staging preflight: ${report.preflightPassed ? 'PASS' : 'FAIL'}`,
  ];
  for (const check of report.checks) {
    const status = check.passed ? 'PASS' : 'FAIL';
    const sqlPart = !check.passed && check.sqlState ? ` (SQLSTATE ${check.sqlState})` : '';
    const detailPart = !check.passed && check.detail ? ` - ${check.detail}` : '';
    lines.push(`${check.label}: ${status}${sqlPart}${detailPart}`);
  }
  return lines;
}

/**
 * Orchestrates staging-only validation, read-only preflight, and Tests A, B, and C using
 * dedicated direct `pg.Client` connections (never `getPool()`, `query()`, or `initDb()`).
 */
export async function runTelegramStagingIntegritySuite(
  env: Record<string, string | undefined> = process.env,
  deps: StagingIntegrityDeps = {}
): Promise<StagingIntegrityReport> {
  const logger = deps.logger ?? console;
  const now = deps.getNow ? deps.getNow() : new Date();
  const lockProbeTimeoutMs = deps.lockProbeTimeoutMs ?? DEFAULT_LOCK_PROBE_TIMEOUT_MS;
  const lockWaitTimeoutMs = deps.lockWaitTimeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS;
  const operationTimeoutMs = deps.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;

  const { stagingConnectionString, identity } = validateStagingIntegrityEnv(env);
  const clientConfig = buildDirectStagingClientConfig(stagingConnectionString);
  const createClient = deps.createClient ?? ((cfg: ClientConfig) => new Client(cfg));

  let clientA: StagingClientLike | null = null;
  let clientB: StagingClientLike | null = null;

  try {
    const activeA = createClient(clientConfig);
    clientA = activeA;
    await withTimeout(activeA.connect(), operationTimeoutMs, 'staging direct connection A');

    const { databaseName, pgVersion } = await runStagingIntegrityPreflight(
      activeA,
      identity,
      operationTimeoutMs
    );

    const activeB = createClient(clientConfig);
    clientB = activeB;
    await withTimeout(activeB.connect(), operationTimeoutMs, 'staging direct connection B');

    const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    const teardownTimeoutMs = deps.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS;

    const checks: IntegrityCheckResult[] = [];
    checks.push(
      ...(await runTestAAdvisoryLockAndRateLimit(activeA, activeB, {
        now,
        env,
        lockProbeTimeoutMs,
        lockWaitTimeoutMs,
        operationTimeoutMs,
        cleanupTimeoutMs,
        teardownTimeoutMs,
        expectedIdentity: identity,
        fallbackClientConfig: clientConfig,
        createFallbackClient: createClient,
      }))
    );
    checks.push(
      ...(await runTestBAuditImmutability(activeA, {
        now,
        env,
        operationTimeoutMs,
      }))
    );
    checks.push(
      ...(await runTestCPrivateChatConstraint(activeA, {
        now,
        env,
        operationTimeoutMs,
      }))
    );

    const passed = checks.every((c) => c.passed);
    const report: StagingIntegrityReport = {
      identity,
      databaseName,
      pgVersion,
      preflightPassed: true,
      passed,
      checks,
    };

    for (const line of formatIntegrityReport(report)) {
      logger.log(line);
    }

    return report;
  } catch (err) {
    const safeMsg = sanitizeErrorSummary(err, env);
    throw new Error(safeMsg);
  } finally {
    const teardownTimeoutMs = deps.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS;
    await safeClose(clientB, teardownTimeoutMs);
    await safeClose(clientA, teardownTimeoutMs);
  }
}
