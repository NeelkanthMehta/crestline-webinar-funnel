import { Pool, type PoolConfig } from 'pg';
import { buildPoolConfig, type QueryRunner } from './db.ts';
import { applyPrivacyStage3AMigration } from './privacyMigration.ts';
import {
  inspectPrivacyStage3ASchema,
  type PrivacySchemaVerificationReport,
} from './privacySchemaCheck.ts';
import { validateAndNormalizeStagingTlsUrl } from './telegramStagingIntegrity.ts';
import {
  EXPECTED_STAGING_DB_NAME,
  extractNeonEndpointId,
  redactDatabaseSecrets,
  type StagingPoolClient,
  type StagingPoolLike,
} from './telegramStagingRunner.ts';

export { inspectPrivacyStage3ASchema, type PrivacySchemaVerificationReport };

export type PrivacyStagingRunnerMode = 'inspect' | 'migrate' | 'verify';

export const PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV = 'ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION';
export const EXPECTED_STAGING_ENDPOINT_ID_ENV = 'EXPECTED_STAGING_ENDPOINT_ID';
export const PRODUCTION_DATABASE_ENDPOINT_ID_ENV = 'PRODUCTION_DATABASE_ENDPOINT_ID';

export const PRIVACY_STAGE3A_LOCK_TIMEOUT_MS = 5_000;
export const PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS = 30_000;

const NEON_HOST_PATTERN = /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/i;
const NEON_ENDPOINT_ID_PATTERN = /^ep-[a-z0-9-]+$/i;

export interface SafePrivacyStagingIdentity {
  hostname: string;
  endpointId: string;
  isPooler: boolean;
  database: string;
  mode: PrivacyStagingRunnerMode;
}

export interface PrivacyStagingRunnerDeps {
  createPool?: (config: PoolConfig) => StagingPoolLike;
  logger?: Pick<typeof console, 'log' | 'error'>;
  applyMigration?: (client: QueryRunner) => Promise<void>;
}

export interface PrivacyStagingInspectionResult {
  mode: 'inspect';
  identity: SafePrivacyStagingIdentity;
  databaseName: string;
  pgVersion: string;
  verification: PrivacySchemaVerificationReport;
  legacyNullInteractionLeadsCount: number | null;
}

export interface PrivacyStagingMigrationResult {
  mode: 'migrate';
  identity: SafePrivacyStagingIdentity;
  migrated: true;
  databaseName: string;
  pgVersion: string;
  verification: PrivacySchemaVerificationReport;
}

export interface PrivacyStagingVerifyResult {
  mode: 'verify';
  identity: SafePrivacyStagingIdentity;
  databaseName: string;
  pgVersion: string;
  verification: PrivacySchemaVerificationReport;
}

export type PrivacyStagingValidationResult =
  | PrivacyStagingInspectionResult
  | PrivacyStagingMigrationResult
  | PrivacyStagingVerifyResult;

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
 */
export function normalizeNeonEndpointIdentifier(raw: string, label: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error(`${label} is missing or empty. Failing closed.`);
  }
  if (trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://')) {
    const parsed = parsePostgresUrl(trimmed, label);
    const { endpointId } = extractNeonEndpointId(parsed.hostname);
    if (!NEON_ENDPOINT_ID_PATTERN.test(endpointId)) {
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
 * Fail-closed target isolation validation for Stage 3A staging migration/verification.
 * - Requires explicit `STAGING_DATABASE_URL` (never falls back to `DATABASE_URL`).
 * - Enforces TLS verification (rejects `sslmode=disable` / `no-verify`).
 * - Requires direct (non-pooler) Neon endpoint for migration & integrity verification.
 * - Requires explicit `EXPECTED_STAGING_ENDPOINT_ID` matching the target endpoint
 *   (no temporary staging endpoint is hardcoded in source).
 * - Rejects `PRODUCTION_DATABASE_ENDPOINT_ID` independently of whether local
 *   `DATABASE_URL` is correctly configured!
 * - Also requires `DATABASE_URL` and rejects exact URL, hostname, or Neon endpoint ID
 *   matches (pooler-vs-direct) against `DATABASE_URL`.
 * - Requires exact `ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION=true` for `--mode=migrate`.
 */
export function validatePrivacyStagingDatabaseEnv(
  env: Record<string, string | undefined>,
  mode: PrivacyStagingRunnerMode
): {
  stagingConnectionString: string;
  identity: SafePrivacyStagingIdentity;
} {
  const stagingRaw = (env.STAGING_DATABASE_URL || '').trim();
  if (!stagingRaw) {
    throw new Error(
      'STAGING_DATABASE_URL is missing. Refusing to connect (DATABASE_URL is never used as a fallback).'
    );
  }

  const stagingUrl = parsePostgresUrl(stagingRaw, 'STAGING_DATABASE_URL');
  const normalizedTlsUrl = validateAndNormalizeStagingTlsUrl(stagingRaw);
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
  if (stagingEndpoint.isPooler) {
    throw new Error(
      'STAGING_DATABASE_URL must use a direct (non-pooler) Neon connection endpoint for Stage 3A migration and integrity verification.'
    );
  }

  // Independent known production endpoint rejection (works even if local DATABASE_URL is misconfigured!).
  const pinnedProdRaw = (env[PRODUCTION_DATABASE_ENDPOINT_ID_ENV] || '').trim();
  if (pinnedProdRaw) {
    const pinnedProdEndpointId = normalizeNeonEndpointIdentifier(
      pinnedProdRaw,
      PRODUCTION_DATABASE_ENDPOINT_ID_ENV
    );
    if (stagingEndpoint.endpointId === pinnedProdEndpointId) {
      throw new Error(
        `STAGING_DATABASE_URL resolves to the pinned production Neon endpoint ID ("${pinnedProdEndpointId}") configured in ${PRODUCTION_DATABASE_ENDPOINT_ID_ENV}. Refusing to target production.`
      );
    }
  } else {
    throw new Error(
      `${PRODUCTION_DATABASE_ENDPOINT_ID_ENV} is required to independently guard against targeting production even when local DATABASE_URL is misconfigured. Failing closed.`
    );
  }

  // Explicit staging target identification (never hardcoded in source).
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
  const pinnedProdEndpointId = normalizeNeonEndpointIdentifier(
    pinnedProdRaw,
    PRODUCTION_DATABASE_ENDPOINT_ID_ENV
  );
  if (expectedStagingEndpointId === pinnedProdEndpointId) {
    throw new Error(
      `${EXPECTED_STAGING_ENDPOINT_ID_ENV} matches ${PRODUCTION_DATABASE_ENDPOINT_ID_ENV} ("${pinnedProdEndpointId}"). Refusing to proceed.`
    );
  }
  if (stagingEndpoint.endpointId !== expectedStagingEndpointId) {
    throw new Error(
      `STAGING_DATABASE_URL endpoint ID ("${stagingEndpoint.endpointId}") does not match ${EXPECTED_STAGING_ENDPOINT_ID_ENV} ("${expectedStagingEndpointId}"). Failing closed.`
    );
  }

  // Secondary check against local DATABASE_URL (still fail-closed when unset or matching).
  const prodRaw = (env.DATABASE_URL || '').trim();
  if (!prodRaw) {
    throw new Error(
      'DATABASE_URL is not set; cannot confirm STAGING_DATABASE_URL is distinct from local DATABASE_URL. Failing closed.'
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

  if (mode === 'migrate' && env[PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to execute DDL without explicit opt-in: set ${PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV}=true to run migration mode against staging.`
    );
  }

  return {
    stagingConnectionString: normalizedTlsUrl.toString(),
    identity: {
      hostname: stagingHost,
      endpointId: stagingEndpoint.endpointId,
      isPooler: stagingEndpoint.isPooler,
      database,
      mode,
    },
  };
}

export function parsePrivacyStagingRunnerMode(
  argv: readonly string[]
): PrivacyStagingRunnerMode {
  for (const arg of argv) {
    if (arg === '--mode=inspect') return 'inspect';
    if (arg === '--mode=migrate') return 'migrate';
    if (arg === '--mode=verify') return 'verify';
  }
  throw new Error(
    `Explicit mode required: pass --mode=inspect (read-only preflight), --mode=migrate (requires ${PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV}=true), or --mode=verify (read-only post-migration verification).`
  );
}

export async function runPrivacyStage3AStagingValidation(
  mode: PrivacyStagingRunnerMode,
  env: Record<string, string | undefined> = process.env,
  deps: PrivacyStagingRunnerDeps = {}
): Promise<PrivacyStagingValidationResult> {
  const logger = deps.logger ?? console;
  const { stagingConnectionString, identity } = validatePrivacyStagingDatabaseEnv(env, mode);

  logger.log(
    `[Privacy Stage 3A Runner] mode=${identity.mode} host=${identity.hostname} database=${identity.database} pooler=${identity.isPooler}`
  );

  const poolConfig = buildPoolConfig(stagingConnectionString);
  const createPool = deps.createPool ?? ((cfg: PoolConfig) => new Pool(cfg));
  const pool = createPool(poolConfig);
  const applyMigration = deps.applyMigration ?? applyPrivacyStage3AMigration;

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
      const verification = await inspectPrivacyStage3ASchema(client);
      let legacyNullInteractionLeadsCount: number | null = null;
      const hasInteractionCol = verification.leadsColumns.some(
        (c) => c.columnName === 'last_meaningful_interaction_at'
      );
      if (hasInteractionCol) {
        const countRes = await client.query<{ null_count: string | number }>(
          'SELECT COUNT(*)::int AS null_count FROM leads WHERE last_meaningful_interaction_at IS NULL'
        );
        legacyNullInteractionLeadsCount = Number(countRes.rows[0]?.null_count ?? 0);
      }
      return {
        mode: 'inspect',
        identity,
        databaseName,
        pgVersion,
        verification,
        legacyNullInteractionLeadsCount,
      };
    }

    if (mode === 'verify') {
      const verification = await inspectPrivacyStage3ASchema(client);
      if (!verification.verified) {
        throw new Error(
          `Post-migration schema verification failed. Missing/invalid: ${verification.missing.join(', ')}`
        );
      }
      return {
        mode: 'verify',
        identity,
        databaseName,
        pgVersion,
        verification,
      };
    }

    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = '${PRIVACY_STAGE3A_LOCK_TIMEOUT_MS}ms'`);
      await client.query(
        `SET LOCAL statement_timeout = '${PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS}ms'`
      );
      await applyMigration(client);
      const verification = await inspectPrivacyStage3ASchema(client);
      if (!verification.verified) {
        throw new Error(
          `Migration completed inside transaction but verification failed. Missing/invalid: ${verification.missing.join(', ')}`
        );
      }
      await client.query('COMMIT');
      return {
        mode: 'migrate',
        identity,
        migrated: true,
        databaseName,
        pgVersion,
        verification,
      };
    } catch (migrationErr) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors if connection dropped
      }
      throw migrationErr;
    }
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
