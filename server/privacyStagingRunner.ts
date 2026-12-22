import { Pool, type PoolConfig } from 'pg';
import { buildPoolConfig, type QueryRunner } from './db.ts';
import {
  applyPrivacyStage3AMigration,
  PRIVACY_STAGE3A_REQUIRED_INDEXES,
  PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS,
  PRIVACY_STAGE3A_REQUIRED_TRIGGER,
  PRIVACY_STAGE3A_TABLE_NAMES,
} from './privacyMigration.ts';
import {
  EXPECTED_STAGING_DB_NAME,
  extractNeonEndpointId,
  redactDatabaseSecrets,
  type StagingPoolClient,
  type StagingPoolLike,
} from './telegramStagingRunner.ts';

export type PrivacyStagingRunnerMode = 'inspect' | 'migrate' | 'verify';

export const PRIVACY_STAGE3A_MIGRATION_OPT_IN_ENV = 'ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION';
export const PRIVACY_STAGE3A_LOCK_TIMEOUT_MS = 5_000;
export const PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS = 30_000;

const NEON_HOST_PATTERN = /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/i;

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

export interface PrivacySchemaVerificationReport {
  verified: boolean;
  tables: string[];
  leadsColumns: Array<{ columnName: string; dataType: string }>;
  telemetryLeadFkDeleteAction: string | null;
  indexes: string[];
  triggers: string[];
  missing: string[];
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
 * Fail-closed target isolation validation for Stage 3A staging migration/verification.
 * - Requires explicit `STAGING_DATABASE_URL` (never falls back to `DATABASE_URL`).
 * - Requires direct (non-pooler) Neon endpoint for migration & integrity verification.
 * - Rejects exact match, hostname match, or same Neon endpoint ID (pooler-vs-direct) as `DATABASE_URL`.
 * - Fails closed when `DATABASE_URL` is unset so distinctness from production cannot be confirmed.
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

  const prodRaw = (env.DATABASE_URL || '').trim();
  if (!prodRaw) {
    throw new Error(
      'DATABASE_URL is not set; cannot reliably confirm STAGING_DATABASE_URL is distinct from production. Failing closed.'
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

export async function inspectPrivacyStage3ASchema(
  client: QueryRunner
): Promise<PrivacySchemaVerificationReport> {
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name ASC`,
    [[...PRIVACY_STAGE3A_TABLE_NAMES]]
  );

  const leadsColsRes = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'leads'
       AND column_name = ANY($1::text[])
     ORDER BY column_name ASC`,
    [[...PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS]]
  );

  const fkRes = await client.query<{ confdeltype: string }>(
    `SELECT c.confdeltype::text AS confdeltype
     FROM pg_constraint c
     JOIN pg_attribute a
       ON a.attrelid = c.conrelid
      AND a.attnum = ANY(c.conkey)
     WHERE c.conrelid = 'telemetry_events'::regclass
       AND c.confrelid = 'leads'::regclass
       AND c.contype = 'f'
       AND a.attname = 'lead_id'
     LIMIT 1`
  );

  const indexesRes = await client.query<{ indexname: string }>(
    `SELECT indexname
     FROM pg_indexes
     WHERE schemaname = 'public'
       AND indexname = ANY($1::text[])
     ORDER BY indexname ASC`,
    [[...PRIVACY_STAGE3A_REQUIRED_INDEXES]]
  );

  const triggersRes = await client.query<{ trigger_name: string }>(
    `SELECT tg.tgname AS trigger_name
     FROM pg_trigger tg
     JOIN pg_class t ON t.oid = tg.tgrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'privacy_audit_events'
       AND NOT tg.tgisinternal
     ORDER BY tg.tgname ASC`
  );

  const tables = tablesRes.rows.map((r) => r.table_name);
  const leadsColumns = leadsColsRes.rows.map((r) => ({
    columnName: r.column_name,
    dataType: r.data_type,
  }));
  const telemetryLeadFkDeleteAction = fkRes.rows[0]?.confdeltype ?? null;
  const indexes = indexesRes.rows.map((r) => r.indexname);
  const triggers = triggersRes.rows.map((r) => r.trigger_name);

  const missing: string[] = [];
  for (const t of PRIVACY_STAGE3A_TABLE_NAMES) {
    if (!tables.includes(t)) missing.push(`table:${t}`);
  }
  const interactionCol = leadsColumns.find(
    (c) => c.columnName === 'last_meaningful_interaction_at'
  );
  if (!interactionCol) {
    missing.push('column:leads.last_meaningful_interaction_at');
  } else if (interactionCol.dataType !== 'timestamp with time zone') {
    missing.push(
      `column_type:leads.last_meaningful_interaction_at=${interactionCol.dataType}`
    );
  }
  const relActiveCol = leadsColumns.find((c) => c.columnName === 'relationship_active');
  if (!relActiveCol) {
    missing.push('column:leads.relationship_active');
  } else if (relActiveCol.dataType !== 'boolean') {
    missing.push(`column_type:leads.relationship_active=${relActiveCol.dataType}`);
  }
  if (telemetryLeadFkDeleteAction !== 'n') {
    missing.push(
      `fk_delete_action:telemetry_events.lead_id=${telemetryLeadFkDeleteAction ?? 'missing'}`
    );
  }
  for (const idx of PRIVACY_STAGE3A_REQUIRED_INDEXES) {
    if (!indexes.includes(idx)) missing.push(`index:${idx}`);
  }
  if (!triggers.includes(PRIVACY_STAGE3A_REQUIRED_TRIGGER)) {
    missing.push(`trigger:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`);
  }

  return {
    verified: missing.length === 0,
    tables,
    leadsColumns,
    telemetryLeadFkDeleteAction,
    indexes,
    triggers,
    missing,
  };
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
