import { Pool, type PoolConfig } from 'pg';
import { buildPoolConfig, type QueryRunner } from './db.ts';
import {
  applyTelegramStage1Migration,
  TELEGRAM_STAGE1_TABLE_NAMES,
} from './telegramMigration.ts';

export type StagingRunnerMode = 'inspect' | 'migrate';

export const EXPECTED_STAGING_DB_NAME = 'neondb';
export const STAGING_MIGRATION_OPT_IN_ENV = 'ALLOW_TELEGRAM_STAGING_MIGRATION';

const NEON_HOST_PATTERN = /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/i;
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
 * Performs fail-closed safety validation for `STAGING_DATABASE_URL` before any connection.
 * Never falls back to `DATABASE_URL` and never returns credentials or full connection strings.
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

  const stagingUrl = parsePostgresUrl(stagingRaw, 'STAGING_DATABASE_URL');
  const stagingHost = stagingUrl.hostname.trim().toLowerCase();
  if (!NEON_HOST_PATTERN.test(stagingHost)) {
    throw new Error(
      `STAGING_DATABASE_URL hostname "${stagingHost || '<empty>'}" is not a valid Neon endpoint (*.neon.tech). Failing closed.`
    );
  }

  const database = stagingUrl.pathname.replace(/^\/+/, '').trim();
  if (database !== EXPECTED_STAGING_DB_NAME) {
    throw new Error(
      `STAGING_DATABASE_URL database name "${database || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
    );
  }

  const stagingEndpoint = extractNeonEndpointId(stagingHost);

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
