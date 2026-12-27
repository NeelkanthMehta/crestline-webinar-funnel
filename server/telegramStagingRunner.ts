import { Pool, type PoolConfig } from 'pg';
import { buildPoolConfig, type QueryRunner } from './db.ts';
import {
  applyTelegramStage1Migration,
  TELEGRAM_STAGE1_TABLE_NAMES,
} from './telegramMigration.ts';

export type StagingRunnerMode = 'inspect' | 'migrate';

export const EXPECTED_STAGING_DB_NAME = 'neondb';
export const STAGING_MIGRATION_OPT_IN_ENV = 'ALLOW_TELEGRAM_STAGING_MIGRATION';
export const EXPECTED_STAGING_ENDPOINT_ID_ENV = 'EXPECTED_STAGING_ENDPOINT_ID';
export const PRODUCTION_DATABASE_ENDPOINT_ID_ENV = 'PRODUCTION_DATABASE_ENDPOINT_ID';

/**
 * Hardcoded prohibited production/legacy Neon endpoint IDs rejected regardless
 * of `DATABASE_URL`, `PRODUCTION_DATABASE_ENDPOINT_ID`, or `EXPECTED_STAGING_ENDPOINT_ID`.
 * The isolated P0-D integration-test endpoint is intentionally NOT auto-authorized.
 */
export const PROHIBITED_TELEGRAM_STAGING_ENDPOINTS: Readonly<Record<string, string>> = {
  'ep-cold-math-biqzbepv': 'production',
  'ep-long-breeze-bi2sbau4': 'legacy production',
};

const NEON_HOST_PATTERN = /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/i;
const NEON_ENDPOINT_ID_PATTERN = /^ep-[a-z0-9-]+$/i;
const DISALLOWED_REDIRECT_PARAMS = new Set([
  'host',
  'hostaddr',
  'dbname',
  'database',
  'service',
  'passfile',
  'target_session_attrs',
  'options',
]);
const PG_URI_REDACT_PATTERN = /postgres(?:ql)?:\/\/[^\s"'`]+/gi;

export interface SafeStagingDbIdentity {
  hostname: string;
  endpointId: string;
  isPooler: boolean;
  database: string;
  mode: StagingRunnerMode;
}

export interface StagingPoolClient extends QueryRunner {
  release(): void;
}

export interface StagingPoolLike {
  connect(): Promise<StagingPoolClient>;
  end(): Promise<void>;
}

export interface StagingRunnerDeps {
  createPool?: (config: PoolConfig) => StagingPoolLike;
  logger?: Pick<typeof console, 'log' | 'error'>;
  applyMigration?: (client: QueryRunner) => Promise<void>;
}

export interface StagingInspectionResult {
  mode: 'inspect';
  identity: SafeStagingDbIdentity;
  databaseName: string;
  pgVersion: string;
  tables: string[];
  indexes: string[];
  constraints: string[];
  triggers: string[];
}

export interface StagingMigrationResult {
  mode: 'migrate';
  identity: SafeStagingDbIdentity;
  migrated: true;
  databaseName: string;
  pgVersion: string;
}

export type StagingValidationResult = StagingInspectionResult | StagingMigrationResult;

/**
 * Redacts connection strings and credentials from error messages before printing.
 */
export function redactDatabaseSecrets(
  rawText: string,
  env: Record<string, string | undefined> = process.env
): string {
  if (!rawText) return '';
  let out = rawText.replace(PG_URI_REDACT_PATTERN, '[REDACTED_DATABASE_URL]');
  for (const key of ['STAGING_DATABASE_URL', 'DATABASE_URL'] as const) {
    const raw = (env[key] || '').trim();
    if (!raw) continue;
    out = out.split(raw).join('[REDACTED_DATABASE_URL]');
    try {
      const parsed = new URL(raw);
      if (parsed.password && parsed.password.length >= 4) {
        out = out.split(parsed.password).join('[REDACTED]');
        const decoded = decodeURIComponent(parsed.password);
        if (decoded && decoded.length >= 4) {
          out = out.split(decoded).join('[REDACTED]');
        }
      }
    } catch {
      // ignore unparseable secret during redaction
    }
  }
  return out;
}

/**
 * Normalizes a Neon hostname (direct or pooler) to its canonical endpoint ID
 * so `ep-abc-123.region.aws.neon.tech` and `ep-abc-123-pooler.region.aws.neon.tech`
 * are recognized as the same branch.
 */
export function extractNeonEndpointId(hostname: string): {
  endpointId: string;
  isPooler: boolean;
} {
  const firstLabel = hostname.trim().toLowerCase().split('.')[0] || '';
  const isPooler = firstLabel.endsWith('-pooler');
  const endpointId = isPooler ? firstLabel.slice(0, -'-pooler'.length) : firstLabel;
  return { endpointId, isPooler };
}

function parsePostgresUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${label} must use postgres:// or postgresql:// protocol.`);
  }
  return parsed;
}

/**
 * Normalizes a Neon endpoint identifier supplied as either an endpoint ID (`ep-...`),
 * a Neon hostname (`ep-....neon.tech`), or a PostgreSQL URL.
 * Rejects empty, malformed, non-Neon, or ambiguous identifiers.
 */
export function normalizeNeonEndpointIdentifier(raw: string, label: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error(`${label} is missing or empty. Failing closed.`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} contains invalid control characters. Failing closed.`);
  }
  if (trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://')) {
    const parsed = parsePostgresUrl(trimmed, label);
    const { endpointId } = extractNeonEndpointId(parsed.hostname);
    if (!NEON_HOST_PATTERN.test(parsed.hostname.trim().toLowerCase()) || !NEON_ENDPOINT_ID_PATTERN.test(endpointId)) {
      throw new Error(`${label} does not resolve to a valid Neon endpoint ID. Failing closed.`);
    }
    return endpointId;
  }
  if (NEON_HOST_PATTERN.test(trimmed)) {
    const { endpointId } = extractNeonEndpointId(trimmed);
    if (!NEON_ENDPOINT_ID_PATTERN.test(endpointId)) {
      throw new Error(`${label} does not resolve to a valid Neon endpoint ID. Failing closed.`);
    }
    return endpointId;
  }
  const normalized = trimmed.endsWith('-pooler')
    ? trimmed.slice(0, -'-pooler'.length)
    : trimmed;
  if (!NEON_ENDPOINT_ID_PATTERN.test(normalized)) {
    throw new Error(
      `${label} must be a valid Neon endpoint ID (ep-...) or *.neon.tech hostname. Failing closed.`
    );
  }
  return normalized;
}

/**
 * Performs fail-closed safety validation for `STAGING_DATABASE_URL` before any connection.
 * Aligned with `server/privacyStagingRunner.ts`:
 * - Requires explicit `STAGING_DATABASE_URL` (never falls back to `DATABASE_URL`).
 * - Requires a direct (non-pooled) Neon endpoint targeting exact database `neondb`.
 * - Rejects redirect/override/pgbouncer query params, fragments, trailing dots, and unexpected ports.
 * - Unconditionally rejects known current and legacy production endpoints regardless of `DATABASE_URL`.
 * - Requires independently configured `PRODUCTION_DATABASE_ENDPOINT_ID` and `EXPECTED_STAGING_ENDPOINT_ID`.
 * - Rejects missing, malformed, contradictory, or mismatched endpoint configurations.
 * - Requires `DATABASE_URL` and rejects exact URL, hostname, or Neon endpoint ID collisions.
 * - Does not auto-authorize any staging or integration-test endpoint.
 * - Requires exact `ALLOW_TELEGRAM_STAGING_MIGRATION=true` for `--mode=migrate`.
 */
export function validateStagingDatabaseEnv(
  env: Record<string, string | undefined>,
  mode: StagingRunnerMode
): {
  stagingConnectionString: string;
  identity: SafeStagingDbIdentity;
} {
  const stagingRaw = (env.STAGING_DATABASE_URL || '').trim();
  if (!stagingRaw) {
    throw new Error(
      'STAGING_DATABASE_URL is missing. Refusing to connect (DATABASE_URL is never used as a fallback).'
    );
  }
  if (/[\r\n\0]/.test(stagingRaw)) {
    throw new Error('STAGING_DATABASE_URL contains invalid control characters. Failing closed.');
  }

  const stagingUrl = parsePostgresUrl(stagingRaw, 'STAGING_DATABASE_URL');
  if (stagingUrl.hash) {
    throw new Error('STAGING_DATABASE_URL must not contain a URL fragment (#). Failing closed.');
  }
  if (stagingUrl.port && stagingUrl.port !== '5432') {
    throw new Error(
      `STAGING_DATABASE_URL specifies unexpected port "${stagingUrl.port}" (only default PostgreSQL port 5432 is permitted). Failing closed.`
    );
  }

  const rawStagingHost = stagingUrl.hostname.trim().toLowerCase();
  if (rawStagingHost.endsWith('.')) {
    throw new Error('STAGING_DATABASE_URL hostname must not have a trailing dot. Failing closed.');
  }
  if (!NEON_HOST_PATTERN.test(rawStagingHost)) {
    throw new Error(
      `STAGING_DATABASE_URL hostname "${rawStagingHost || '<empty>'}" is not a valid Neon endpoint (*.neon.tech). Failing closed.`
    );
  }
  const stagingHost = rawStagingHost;

  for (const [rawKey] of stagingUrl.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    if (DISALLOWED_REDIRECT_PARAMS.has(key)) {
      throw new Error(
        `STAGING_DATABASE_URL contains disallowed query parameter "${key}" that could override target identity or routing. Failing closed.`
      );
    }
    if (key === 'pgbouncer') {
      throw new Error(
        'STAGING_DATABASE_URL must not enable pgbouncer/pooled mode. Failing closed.'
      );
    }
  }

  const pathSegments = stagingUrl.pathname.split('/').filter((s) => s.length > 0);
  if (pathSegments.length !== 1 || pathSegments[0] !== EXPECTED_STAGING_DB_NAME) {
    const shownDb = pathSegments.join('/');
    throw new Error(
      `STAGING_DATABASE_URL database name "${shownDb || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
    );
  }
  const database = pathSegments[0];

  const stagingEndpoint = extractNeonEndpointId(stagingHost);
  if (stagingEndpoint.isPooler) {
    throw new Error(
      'STAGING_DATABASE_URL must be a direct (non-pooled) Neon connection endpoint. Remove the "-pooler" host variant.'
    );
  }

  // Independent hardcoded denylist for known current and legacy production endpoints
  // (works even when DATABASE_URL or PRODUCTION_DATABASE_ENDPOINT_ID points elsewhere).
  const prohibitedRole = PROHIBITED_TELEGRAM_STAGING_ENDPOINTS[stagingEndpoint.endpointId];
  if (prohibitedRole) {
    throw new Error(
      `PROHIBITED ENDPOINT: STAGING_DATABASE_URL targets "${stagingEndpoint.endpointId}" (${prohibitedRole} database). Connection strictly refused.`
    );
  }

  // Independent pinned production endpoint rejection.
  const pinnedProdRaw = (env[PRODUCTION_DATABASE_ENDPOINT_ID_ENV] || '').trim();
  if (!pinnedProdRaw) {
    throw new Error(
      `${PRODUCTION_DATABASE_ENDPOINT_ID_ENV} is required to independently guard against targeting production even when local DATABASE_URL is misconfigured. Failing closed.`
    );
  }
  const pinnedProdEndpointId = normalizeNeonEndpointIdentifier(
    pinnedProdRaw,
    PRODUCTION_DATABASE_ENDPOINT_ID_ENV
  );
  if (stagingEndpoint.endpointId === pinnedProdEndpointId) {
    throw new Error(
      `STAGING_DATABASE_URL resolves to the pinned production Neon endpoint ID ("${pinnedProdEndpointId}") configured in ${PRODUCTION_DATABASE_ENDPOINT_ID_ENV}. Refusing to target production.`
    );
  }

  // Explicit authorized staging target identification (never hardcoded or auto-authorized).
  const expectedStagingRaw = (env[EXPECTED_STAGING_ENDPOINT_ID_ENV] || '').trim();
  if (!expectedStagingRaw) {
    throw new Error(
      `${EXPECTED_STAGING_ENDPOINT_ID_ENV} is required to explicitly identify the approved staging Neon endpoint. Failing closed.`
    );
  }
  const expectedStagingEndpointId = normalizeNeonEndpointIdentifier(
    expectedStagingRaw,
    EXPECTED_STAGING_ENDPOINT_ID_ENV
  );
  const expectedProhibitedRole = PROHIBITED_TELEGRAM_STAGING_ENDPOINTS[expectedStagingEndpointId];
  if (expectedProhibitedRole) {
    throw new Error(
      `PROHIBITED ENDPOINT: ${EXPECTED_STAGING_ENDPOINT_ID_ENV} targets "${expectedStagingEndpointId}" (${expectedProhibitedRole} database). Refusing to proceed.`
    );
  }
  if (expectedStagingEndpointId === pinnedProdEndpointId) {
    throw new Error(
      `${EXPECTED_STAGING_ENDPOINT_ID_ENV} matches ${PRODUCTION_DATABASE_ENDPOINT_ID_ENV} ("${pinnedProdEndpointId}"). Refusing to proceed.`
    );
  }
  // Secondary check against local DATABASE_URL (still fail-closed when unset or matching).
  const prodRaw = (env.DATABASE_URL || '').trim();
  if (!prodRaw) {
    throw new Error(
      'DATABASE_URL is not set; cannot reliably confirm STAGING_DATABASE_URL is distinct from production. Failing closed — verify endpoints manually.'
    );
  }

  const prodUrl = parsePostgresUrl(prodRaw, 'DATABASE_URL');
  const prodHost = prodUrl.hostname.trim().toLowerCase();
  const prodEndpoint = extractNeonEndpointId(prodHost);

  if (stagingRaw === prodRaw) {
    throw new Error(
      'STAGING_DATABASE_URL is identical to DATABASE_URL. Refusing to target production.'
    );
  }

  if (stagingHost === prodHost) {
    throw new Error(
      `STAGING_DATABASE_URL hostname matches DATABASE_URL hostname ("${stagingHost}"). Refusing to target production.`
    );
  }

  if (stagingEndpoint.endpointId && stagingEndpoint.endpointId === prodEndpoint.endpointId) {
    throw new Error(
      `STAGING_DATABASE_URL resolves to the same Neon endpoint ID ("${stagingEndpoint.endpointId}") as DATABASE_URL (e.g. pooler vs direct on the same branch). Refusing to proceed.`
    );
  }

  if (expectedStagingEndpointId === prodEndpoint.endpointId) {
    throw new Error(
      `${EXPECTED_STAGING_ENDPOINT_ID_ENV} matches DATABASE_URL endpoint ID ("${prodEndpoint.endpointId}"). Contradictory configuration; refusing to proceed.`
    );
  }

  if (stagingEndpoint.endpointId !== expectedStagingEndpointId) {
    throw new Error(
      `STAGING_DATABASE_URL endpoint ID ("${stagingEndpoint.endpointId}") does not match ${EXPECTED_STAGING_ENDPOINT_ID_ENV} ("${expectedStagingEndpointId}"). Failing closed.`
    );
  }

  if (mode === 'migrate' && env[STAGING_MIGRATION_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to execute DDL without explicit opt-in: set ${STAGING_MIGRATION_OPT_IN_ENV}=true to run migration mode against staging.`
    );
  }

  return {
    stagingConnectionString: stagingRaw,
    identity: {
      hostname: stagingHost,
      endpointId: stagingEndpoint.endpointId,
      isPooler: stagingEndpoint.isPooler,
      database,
      mode,
    },
  };
}

/**
 * Parses CLI mode flags strictly (`--mode=inspect` or `--mode=migrate`).
 * Fails closed on missing or unknown flags.
 */
export function parseStagingRunnerMode(argv: readonly string[]): StagingRunnerMode {
  for (const arg of argv) {
    if (arg === '--mode=inspect') return 'inspect';
    if (arg === '--mode=migrate') return 'migrate';
  }
  throw new Error(
    'Explicit mode required: pass --mode=inspect (read-only) or --mode=migrate (requires ALLOW_TELEGRAM_STAGING_MIGRATION=true).'
  );
}

/**
 * Executes either read-only inspection or explicit opt-in migration against an isolated
 * staging-only PostgreSQL Pool. Never modifies `process.env.DATABASE_URL` and never calls
 * production `getPool()`.
 */
export async function runTelegramStagingValidation(
  mode: StagingRunnerMode,
  env: Record<string, string | undefined> = process.env,
  deps: StagingRunnerDeps = {}
): Promise<StagingValidationResult> {
  const logger = deps.logger ?? console;
  const { stagingConnectionString, identity } = validateStagingDatabaseEnv(env, mode);

  logger.log(
    `[Telegram Staging Runner] mode=${identity.mode} host=${identity.hostname} database=${identity.database} pooler=${identity.isPooler}`
  );

  const poolConfig = buildPoolConfig(stagingConnectionString);
  const createPool = deps.createPool ?? ((cfg: PoolConfig) => new Pool(cfg));
  const pool = createPool(poolConfig);
  const applyMigration = deps.applyMigration ?? applyTelegramStage1Migration;

  let client: StagingPoolClient | null = null;
  try {
    client = await pool.connect();

    const metaRes = await client.query<{ database_name: string; pg_version: string }>(
      'SELECT current_database() AS database_name, version() AS pg_version'
    );
    const databaseName = metaRes.rows[0]?.database_name || '';
    const pgVersion = metaRes.rows[0]?.pg_version || '';

    if (databaseName !== EXPECTED_STAGING_DB_NAME) {
      throw new Error(
        `Connected database "${databaseName || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
      );
    }

    if (mode === 'inspect') {
      const tablesRes = await client.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])
         ORDER BY table_name ASC`,
        [[...TELEGRAM_STAGE1_TABLE_NAMES]]
      );
      const indexesRes = await client.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = ANY($1::text[])
         ORDER BY indexname ASC`,
        [[...TELEGRAM_STAGE1_TABLE_NAMES]]
      );
      const constraintsRes = await client.query<{ conname: string }>(
        `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relname = ANY($1::text[])
         ORDER BY c.conname ASC`,
        [[...TELEGRAM_STAGE1_TABLE_NAMES]]
      );
      const triggersRes = await client.query<{ trigger_name: string }>(
        `SELECT tg.tgname AS trigger_name
         FROM pg_trigger tg
         JOIN pg_class t ON t.oid = tg.tgrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relname = ANY($1::text[])
           AND NOT tg.tgisinternal
         ORDER BY tg.tgname ASC`,
        [[...TELEGRAM_STAGE1_TABLE_NAMES]]
      );

      return {
        mode: 'inspect',
        identity,
        databaseName,
        pgVersion,
        tables: tablesRes.rows.map((r) => r.table_name),
        indexes: indexesRes.rows.map((r) => r.indexname),
        constraints: constraintsRes.rows.map((r) => r.conname),
        triggers: triggersRes.rows.map((r) => r.trigger_name),
      };
    }

    await client.query('BEGIN');
    try {
      await applyMigration(client);
      await client.query('COMMIT');
    } catch (migrationErr) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors if connection dropped
      }
      throw migrationErr;
    }

    return {
      mode: 'migrate',
      identity,
      migrated: true,
      databaseName,
      pgVersion,
    };
  } catch (err) {
    const safeMsg = redactDatabaseSecrets((err as Error)?.message || String(err), env);
    throw new Error(safeMsg);
  } finally {
    if (client) {
      client.release();
    }
    await pool.end();
  }
}
