import { Client, Pool, type ClientConfig, type PoolConfig } from 'pg';
import {
  AUTHORIZED_P0D_HOST,
  P0D_CONNECTION_TIMEOUT_MS,
  type P0dSafeIdentity,
  validateP0dDatabaseConfig,
} from './p0dIntegrationRunner.ts';

/**
 * Explicitly authorized P0-D integration-write mode helper.
 *
 * Strictly separate from the P0-D.1 read-only inspector:
 * - Requires `--mode=integration` CLI flag.
 * - Requires `ALLOW_P0D_INTEGRATION_WRITES=true` environment flag.
 * - Reuses ALL P0-D.1 URL, endpoint, denylist, non-pooled, DB name, and TLS guards.
 * - Never imports `dotenv` or `server/db.ts`.
 * - Never reads or falls back to `DATABASE_URL` or `STAGING_DATABASE_URL`.
 */

export const P0D_INTEGRATION_MODE_FLAG = '--mode=integration';
export const P0D_WRITE_OPT_IN_ENV = 'ALLOW_P0D_INTEGRATION_WRITES';

// Exact production cron pool constants mirrored from server/db.ts (without importing db.ts)
export const P0D_CRON_DB_CONNECTION_TIMEOUT_MS = 3_500;
export const P0D_CRON_DB_LOCK_TIMEOUT_MS = 1_500;
export const P0D_CRON_DB_STATEMENT_TIMEOUT_MS = 3_000;
export const P0D_CRON_DB_IDLE_TX_TIMEOUT_MS = 4_000;
export const P0D_CRON_DB_QUERY_TIMEOUT_MS = 4_500;
export const P0D_CRON_POOL_MAX = 2;
export const P0D_CRON_POOL_IDLE_TIMEOUT_MS = 15_000;

export function assertP0dIntegrationWriteAuthorized(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env
): void {
  const modeArgs = argv.filter((arg) => arg.startsWith('--mode='));
  if (modeArgs.length !== 1 || modeArgs[0] !== P0D_INTEGRATION_MODE_FLAG) {
    throw new Error(
      `Explicit mode required: pass ${P0D_INTEGRATION_MODE_FLAG} to run authorized P0-D integration tests. Failing closed.`
    );
  }
  if (env[P0D_WRITE_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to execute synthetic database writes without explicit authorization: set ${P0D_WRITE_OPT_IN_ENV}=true. Failing closed.`
    );
  }
}

export function buildP0dCronPoolConfig(
  rawUrl: string,
  overrides: Partial<Pick<PoolConfig, 'max' | 'connectionTimeoutMillis' | 'query_timeout' | 'idleTimeoutMillis'>> = {}
): { poolConfig: PoolConfig; identity: P0dSafeIdentity } {
  const { clientConfig, identity } = validateP0dDatabaseConfig(rawUrl);

  const poolConfig: PoolConfig = {
    connectionString: clientConfig.connectionString,
    ssl: {
      rejectUnauthorized: true,
      servername: AUTHORIZED_P0D_HOST,
    },
    max: overrides.max ?? P0D_CRON_POOL_MAX,
    idleTimeoutMillis: overrides.idleTimeoutMillis ?? P0D_CRON_POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis:
      overrides.connectionTimeoutMillis ?? P0D_CRON_DB_CONNECTION_TIMEOUT_MS,
    query_timeout: overrides.query_timeout ?? P0D_CRON_DB_QUERY_TIMEOUT_MS,
    application_name: 'crestline-p0d-cron-integration',
  };

  return {
    poolConfig,
    identity: {
      ...identity,
      mode: 'inspect',
    },
  };
}

export function buildP0dDirectClientConfig(
  rawUrl: string,
  overrides: Partial<
    Pick<
      ClientConfig,
      'connectionTimeoutMillis' | 'query_timeout' | 'statement_timeout' | 'idle_in_transaction_session_timeout'
    >
  > = {}
): { clientConfig: ClientConfig; identity: P0dSafeIdentity } {
  const { clientConfig: baseConfig, identity } = validateP0dDatabaseConfig(rawUrl);

  const clientConfig: ClientConfig = {
    connectionString: baseConfig.connectionString,
    ssl: {
      rejectUnauthorized: true,
      servername: AUTHORIZED_P0D_HOST,
    },
    connectionTimeoutMillis:
      overrides.connectionTimeoutMillis ?? P0D_CONNECTION_TIMEOUT_MS,
    query_timeout: overrides.query_timeout ?? P0D_CRON_DB_QUERY_TIMEOUT_MS,
    ...(overrides.statement_timeout !== undefined
      ? { statement_timeout: overrides.statement_timeout }
      : {}),
    ...(overrides.idle_in_transaction_session_timeout !== undefined
      ? { idle_in_transaction_session_timeout: overrides.idle_in_transaction_session_timeout }
      : {}),
    application_name: 'crestline-p0d-cron-integration',
  };

  return { clientConfig, identity };
}

export function createP0dAuthorizedPool(
  rawUrl: string,
  overrides: Partial<Pick<PoolConfig, 'max' | 'connectionTimeoutMillis' | 'query_timeout' | 'idleTimeoutMillis'>> = {}
): { pool: Pool; identity: P0dSafeIdentity } {
  const { poolConfig, identity } = buildP0dCronPoolConfig(rawUrl, overrides);
  const pool = new Pool(poolConfig);
  pool.on('error', () => {
    // Handled intentionally in P0-D.2 tests simulating broken/terminated connections
  });
  return { pool, identity };
}

export function createP0dAuthorizedClient(
  rawUrl: string,
  overrides: Partial<
    Pick<
      ClientConfig,
      'connectionTimeoutMillis' | 'query_timeout' | 'statement_timeout' | 'idle_in_transaction_session_timeout'
    >
  > = {}
): { client: Client; identity: P0dSafeIdentity } {
  const { clientConfig, identity } = buildP0dDirectClientConfig(rawUrl, overrides);
  const client = new Client(clientConfig);
  client.on('error', () => {
    // Handled intentionally in P0-D.2 tests simulating broken/terminated connections
  });
  return { client, identity };
}
