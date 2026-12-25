import fs from 'node:fs';
import path from 'node:path';
import { Client, type ClientConfig, type QueryResultRow } from 'pg';
import {
  EXPECTED_APPLICATION_TABLES,
  EXPECTED_APPLICATION_TABLE_NAMES,
  EXPECTED_CHECK_CONSTRAINTS,
  EXPECTED_FOREIGN_KEYS,
  EXPECTED_INDEXES,
  EXPECTED_SERIAL_SEQUENCES,
  EXPECTED_TRIGGERS,
  EXPECTED_UNIQUE_CONSTRAINTS,
  type ExpectedCheckSpec,
} from './p0dSchemaExpectations.ts';

/**
 * Isolated PostgreSQL integration test runner for P0-D.1.
 *
 * Strictly self-contained:
 * - Imports NO `dotenv` and NO application modules (never `server/db.ts`).
 * - Loads ONLY `P0D_TEST_DATABASE_URL` from the explicit dedicated file `.env.p0d.local`.
 * - Never reads or falls back to `DATABASE_URL`, `STAGING_DATABASE_URL`, or `process.env`.
 * - Allows ONLY the single approved non-pooled Neon endpoint and database.
 * - Explicitly prohibits production and legacy endpoints.
 * - Enforces SSL certificate verification (`sslmode=verify-full`, `rejectUnauthorized: true`, SNI).
 * - Uses bounded connection, lock, statement, idle-tx, and query timeouts.
 * - In read-only inspection mode, enforces both client-side SQL filtering and
 *   PostgreSQL `BEGIN READ ONLY` + `SET LOCAL transaction_read_only = on`.
 * - Always rolls back and closes the client on completion or failure.
 * - Never logs credentials, passwords, or connection URIs.
 */

export const P0D_ENV_FILE_NAME = '.env.p0d.local';
export const P0D_ENV_VAR_NAME = 'P0D_TEST_DATABASE_URL';

export const AUTHORIZED_P0D_BRANCH = 'p0-d-integration-test';
export const AUTHORIZED_P0D_ENDPOINT_ID = 'ep-floral-leaf-bi1vakj3';
export const AUTHORIZED_P0D_HOST = 'ep-floral-leaf-bi1vakj3.c-5.ap-southeast-1.aws.neon.tech';
export const AUTHORIZED_P0D_DATABASE = 'neondb';

export const PROHIBITED_P0D_ENDPOINTS: Readonly<Record<string, string>> = {
  'ep-cold-math-biqzbepv': 'production',
  'ep-long-breeze-bi2sbau4': 'legacy',
};

export const P0D_CONNECTION_TIMEOUT_MS = 10_000;
export const P0D_QUERY_TIMEOUT_MS = 15_000;
export const P0D_LOCK_TIMEOUT_MS = 5_000;
export const P0D_STATEMENT_TIMEOUT_MS = 10_000;
export const P0D_IDLE_TX_TIMEOUT_MS = 15_000;
export const P0D_TEARDOWN_TIMEOUT_MS = 3_000;

export const P0D_APPLICATION_NAME = 'crestline-p0d-integration-inspector';

const ALLOWED_SSL_MODES = new Set(['require', 'verify-full']);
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
const SENSITIVE_PARAM_PATTERN =
  /([?&](?:password|sslpassword|token|secret|api[_-]?key)=)[^&\s"'`]+/gi;
const SAFE_IDENT_PATTERN = /^[a-z_][a-z0-9_]*$/;

export type P0dRunnerMode = 'inspect';

export interface P0dSafeIdentity {
  branch: string;
  endpointId: string;
  hostname: string;
  database: string;
  isPooler: false;
  sslMode: 'verify-full';
  mode: P0dRunnerMode;
}

export interface P0dQueryResult<T extends QueryResultRow = QueryResultRow> {
  rows: T[];
  rowCount: number | null;
}

export interface P0dClientLike {
  connect(): Promise<unknown>;
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<P0dQueryResult<T>>;
  end(): Promise<void>;
  destroy?: () => void;
}

export interface P0dRunnerDeps {
  createClient?: (config: ClientConfig) => P0dClientLike;
  readEnvFile?: (filePath: string) => string;
  envFilePath?: string;
  logger?: Pick<typeof console, 'log' | 'error'>;
  teardownTimeoutMs?: number;
}

export interface P0dTableSummary {
  table: string;
  schema: string;
  rowCount: number;
  columnCount: number;
}

export interface P0dColumnDetail {
  table: string;
  column: string;
  dataType: string;
  isNullable: string;
  columnDefault: string | null;
  isIdentity: string;
  identityGeneration: string | null;
}

export interface P0dPrimaryKeyDetail {
  table: string;
  constraintName: string;
  columns: string[];
  validated: boolean;
}

export interface P0dForeignKeyDetail {
  table: string;
  constraintName: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  deleteAction: string;
  updateAction: string;
  deferrable: boolean;
  validated: boolean;
}

export interface P0dUniqueDetail {
  table: string;
  constraintName: string;
  columns: string[];
  validated: boolean;
  indexValid: boolean;
}

export interface P0dCheckDetail {
  table: string;
  constraintName: string;
  definition: string;
  validated: boolean;
}

export interface P0dIndexDetail {
  table: string;
  indexName: string;
  accessMethod: string;
  isUnique: boolean;
  isPrimary: boolean;
  isValid: boolean;
  isReady: boolean;
  isLive: boolean;
  isPartial: boolean;
  predicate: string | null;
  keys: string[];
}

export interface P0dTriggerDetail {
  table: string;
  triggerName: string;
  functionSchema: string;
  functionName: string;
  tgtype: number;
  enabled: string;
  deferrable: boolean;
  argCount: number;
  whenClause: string | null;
}

export interface P0dSequenceDetail {
  sequenceName: string;
  ownedTable: string | null;
  ownedColumn: string | null;
  dataType: string;
  lastValue: string | null;
  startValue: string | null;
  incrementBy: string | null;
}

export interface P0dSchemaCompatibilityReport {
  compatible: boolean;
  missingTables: string[];
  unexpectedTables: string[];
  missingColumns: string[];
  columnMismatches: string[];
  missingPrimaryKeys: string[];
  missingForeignKeys: string[];
  foreignKeyMismatches: string[];
  missingUniqueConstraints: string[];
  uniqueConstraintMismatches: string[];
  missingCheckConstraints: string[];
  checkConstraintMismatches: string[];
  missingIndexes: string[];
  invalidIndexes: string[];
  indexMismatches: string[];
  missingTriggers: string[];
  triggerMismatches: string[];
  missingSequences: string[];
}

export interface P0dFunctionDetail {
  schema: string;
  name: string;
  argCount: number;
  returnType: string;
  language: string;
  securityDefiner: boolean;
  volatility: string;
}

export interface P0dInspectionReport {
  passed: boolean;
  mode: 'inspect';
  identity: P0dSafeIdentity;
  server: {
    databaseName: string;
    pgVersion: string;
    currentRole: string;
    sessionUser: string;
    isSuperuser: string;
    transactionReadOnly: string;
    defaultTransactionReadOnly: string;
    nonSystemSchemas: string[];
    systemSchemasPresent: string[];
  };
  catalog: {
    applicationTables: P0dTableSummary[];
    unexpectedPublicTables: string[];
    columns: P0dColumnDetail[];
    primaryKeys: P0dPrimaryKeyDetail[];
    foreignKeys: P0dForeignKeyDetail[];
    uniqueConstraints: P0dUniqueDetail[];
    checkConstraints: P0dCheckDetail[];
    indexes: P0dIndexDetail[];
    triggers: P0dTriggerDetail[];
    functions: P0dFunctionDetail[];
    sequences: P0dSequenceDetail[];
  };
  schemaCompatibility: P0dSchemaCompatibilityReport;
  dataIsolation: {
    passed: boolean;
    applicationTablesChecked: number;
    emptyTableCount: number;
    nonEmptyTables: Array<{ table: string; rowCount: number }>;
  };
  cleanup: {
    transactionStarted: boolean;
    transactionRolledBack: boolean;
    clientEnded: boolean;
  };
}

/**
 * Redacts connection URIs, passwords (raw and decoded), and sensitive query params.
 */
export function redactP0dSecrets(rawText: string, knownSecretUrl?: string): string {
  if (!rawText) return '';
  let out = rawText.replace(PG_URI_REDACT_PATTERN, '[REDACTED_DATABASE_URL]');
  out = out.replace(SENSITIVE_PARAM_PATTERN, '$1[REDACTED]');
  if (knownSecretUrl) {
    const trimmed = knownSecretUrl.trim();
    if (trimmed) {
      out = out.split(trimmed).join('[REDACTED_DATABASE_URL]');
      try {
        const parsed = new URL(trimmed);
        if (parsed.password && parsed.password.length >= 3) {
          out = out.split(parsed.password).join('[REDACTED]');
          try {
            const decoded = decodeURIComponent(parsed.password);
            if (decoded && decoded.length >= 3) {
              out = out.split(decoded).join('[REDACTED]');
            }
          } catch {
            // ignore decode errors
          }
        }
      } catch {
        // ignore unparseable secret during redaction
      }
    }
  }
  return out;
}

/**
 * Parses a dedicated P0-D env file without loading or mutating `process.env`.
 * Rejects missing files, missing target key, duplicate keys, malformed lines,
 * and ANY unexpected/conflicting variable (such as `DATABASE_URL` or `STAGING_DATABASE_URL`).
 */
export function parseP0dDedicatedEnvContent(content: string, sourceLabel: string): string {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  let foundValue: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i].trim();
    if (!rawLine || rawLine.startsWith('#')) continue;

    const eqIdx = rawLine.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(
        `Malformed line ${lineNum} in ${sourceLabel}. Expected KEY=VALUE syntax. Failing closed.`
      );
    }

    const key = rawLine.slice(0, eqIdx).trim();
    let value = rawLine.slice(eqIdx + 1).trim();

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(
        `Malformed variable name on line ${lineNum} in ${sourceLabel}. Failing closed.`
      );
    }

    if (key !== P0D_ENV_VAR_NAME) {
      throw new Error(
        `Disallowed or conflicting variable "${key}" found in ${sourceLabel}. Only ${P0D_ENV_VAR_NAME} is permitted in the dedicated P0-D env file. Failing closed.`
      );
    }

    if (foundValue !== null) {
      throw new Error(
        `Duplicate ${P0D_ENV_VAR_NAME} definition found on line ${lineNum} in ${sourceLabel}. Failing closed.`
      );
    }

    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim();
    }

    if (!value) {
      throw new Error(
        `${P0D_ENV_VAR_NAME} in ${sourceLabel} is empty. Failing closed.`
      );
    }

    foundValue = value;
  }

  if (foundValue === null) {
    throw new Error(
      `${P0D_ENV_VAR_NAME} is missing from ${sourceLabel}. Never falling back to DATABASE_URL or STAGING_DATABASE_URL. Failing closed.`
    );
  }

  return foundValue;
}

export function loadP0dConnectionUrlFromFile(
  filePath: string,
  readFileImpl: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')
): string {
  const baseName = path.basename(filePath);
  if (baseName !== P0D_ENV_FILE_NAME) {
    throw new Error(
      `Refusing to load environment file "${baseName}". Only dedicated file "${P0D_ENV_FILE_NAME}" is authorized. Failing closed.`
    );
  }
  let content: string;
  try {
    content = readFileImpl(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unable to read dedicated environment file "${P0D_ENV_FILE_NAME}" (${msg}). Never falling back to other env files or variables. Failing closed.`
    );
  }
  return parseP0dDedicatedEnvContent(content, P0D_ENV_FILE_NAME);
}

/**
 * Extracts Neon endpoint ID and detects `-pooler` suffix from a hostname.
 */
export function extractNeonHostInfo(hostname: string): {
  endpointId: string;
  isPooler: boolean;
} {
  const lower = hostname.trim().toLowerCase();
  const firstLabel = lower.split('.')[0] || '';
  const isPooler = firstLabel.endsWith('-pooler') || lower.includes('-pooler.');
  const endpointId = firstLabel.endsWith('-pooler')
    ? firstLabel.slice(0, -'-pooler'.length)
    : firstLabel;
  return { endpointId, isPooler };
}

/**
 * Validates the P0-D test database URL against strict allowlist, denylist,
 * non-pooled, database name, and TLS certificate verification requirements.
 * Never returns the password in error messages.
 */
export function validateP0dDatabaseConfig(rawUrl: string): {
  clientConfig: ClientConfig;
  identity: P0dSafeIdentity;
} {
  if (typeof rawUrl !== 'string') {
    throw new Error(`${P0D_ENV_VAR_NAME} must be a non-empty string. Failing closed.`);
  }
  if (/[\r\n\0]/.test(rawUrl)) {
    throw new Error(`${P0D_ENV_VAR_NAME} contains invalid control characters. Failing closed.`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(
      `${P0D_ENV_VAR_NAME} is missing or empty. Refusing to connect (no fallback variables allowed).`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${P0D_ENV_VAR_NAME} is not a valid PostgreSQL URL. Failing closed.`);
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      `${P0D_ENV_VAR_NAME} must use postgres:// or postgresql:// protocol. Failing closed.`
    );
  }

  if (parsed.hash) {
    throw new Error(`${P0D_ENV_VAR_NAME} must not contain a URL fragment (#). Failing closed.`);
  }

  if (parsed.port && parsed.port !== '5432') {
    throw new Error(
      `${P0D_ENV_VAR_NAME} specifies unexpected port "${parsed.port}" (only default PostgreSQL port 5432 is authorized). Failing closed.`
    );
  }

  const rawHost = parsed.hostname;
  if (!rawHost) {
    throw new Error(`${P0D_ENV_VAR_NAME} is missing a hostname. Failing closed.`);
  }
  const hostname = rawHost.toLowerCase();
  if (hostname.endsWith('.')) {
    throw new Error(`${P0D_ENV_VAR_NAME} hostname must not have a trailing dot. Failing closed.`);
  }

  const { endpointId, isPooler } = extractNeonHostInfo(hostname);

  // Explicit prohibited endpoint checks (defense-in-depth ahead of allowlist)
  const prohibitedRole = PROHIBITED_P0D_ENDPOINTS[endpointId];
  if (prohibitedRole) {
    throw new Error(
      `PROHIBITED ENDPOINT: ${P0D_ENV_VAR_NAME} targets "${endpointId}" (${prohibitedRole} database). Connection strictly refused.`
    );
  }

  // Reject query parameters that can redirect host/db or alter connection pooling/routing
  let seenSslMode: string | null = null;
  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    const val = rawValue.trim().toLowerCase();

    if (DISALLOWED_REDIRECT_PARAMS.has(key)) {
      throw new Error(
        `${P0D_ENV_VAR_NAME} contains disallowed query parameter "${key}" that could override target identity or routing. Failing closed.`
      );
    }

    if (key === 'pgbouncer') {
      throw new Error(
        `${P0D_ENV_VAR_NAME} must not enable pgbouncer/pooled mode. Failing closed.`
      );
    }

    if (key === 'sslmode') {
      if (seenSslMode !== null && seenSslMode !== val) {
        throw new Error(
          `${P0D_ENV_VAR_NAME} contains conflicting sslmode query parameters. Failing closed.`
        );
      }
      seenSslMode = val;
      if (!ALLOWED_SSL_MODES.has(val)) {
        throw new Error(
          `${P0D_ENV_VAR_NAME} uses insecure or unsupported sslmode="${val || '<empty>'}" (only "require" or "verify-full" are accepted). Failing closed.`
        );
      }
    } else if (key === 'ssl') {
      if (val !== 'true' && val !== '1' && val !== 'verify-full') {
        throw new Error(
          `${P0D_ENV_VAR_NAME} uses disallowed ssl="${val || '<empty>'}" parameter that disables certificate verification. Failing closed.`
        );
      }
    } else if (key === 'uselibpqcompat') {
      if (val !== 'false' && val !== '0') {
        throw new Error(
          `${P0D_ENV_VAR_NAME} must not enable uselibpqcompat (weakens TLS verification semantics). Failing closed.`
        );
      }
    } else if (key === 'rejectunauthorized') {
      if (val !== 'true' && val !== '1') {
        throw new Error(
          `${P0D_ENV_VAR_NAME} must not disable rejectUnauthorized. Failing closed.`
        );
      }
    }
  }

  if (seenSslMode === null) {
    throw new Error(
      `${P0D_ENV_VAR_NAME} must explicitly specify sslmode=require or sslmode=verify-full. Failing closed.`
    );
  }

  // Reject pooled connections explicitly before host allowlist for crystal-clear diagnostics
  if (isPooler) {
    throw new Error(
      `Pooled Neon endpoint rejected for ${P0D_ENV_VAR_NAME} ("${hostname}"). Direct, non-pooled connection is required.`
    );
  }

  // Strict allowlist: exact endpoint ID and exact hostname
  if (endpointId !== AUTHORIZED_P0D_ENDPOINT_ID) {
    throw new Error(
      `Unapproved database endpoint "${endpointId || '<empty>'}". Only "${AUTHORIZED_P0D_ENDPOINT_ID}" (${AUTHORIZED_P0D_BRANCH}) is authorized. Failing closed.`
    );
  }
  if (hostname !== AUTHORIZED_P0D_HOST) {
    throw new Error(
      `Unapproved database hostname "${hostname}". Only exact host "${AUTHORIZED_P0D_HOST}" is authorized. Failing closed.`
    );
  }

  // Strict database name check (no leading/trailing extra path segments)
  const pathSegments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (pathSegments.length !== 1 || pathSegments[0] !== AUTHORIZED_P0D_DATABASE) {
    throw new Error(
      `Unapproved database name "${pathSegments.join('/') || '<empty>'}". Only exact database "${AUTHORIZED_P0D_DATABASE}" is authorized. Failing closed.`
    );
  }

  if (!parsed.username || !parsed.password) {
    throw new Error(
      `${P0D_ENV_VAR_NAME} must include valid database credentials (username and password). Failing closed.`
    );
  }

  // Normalize TLS parameters so pg-connection-string cannot downgrade verification
  for (const key of Array.from(parsed.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (lower === 'ssl' || lower === 'uselibpqcompat' || lower === 'rejectunauthorized') {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.set('sslmode', 'verify-full');

  const clientConfig: ClientConfig = {
    connectionString: parsed.toString(),
    ssl: {
      rejectUnauthorized: true,
      servername: AUTHORIZED_P0D_HOST,
    },
    connectionTimeoutMillis: P0D_CONNECTION_TIMEOUT_MS,
    query_timeout: P0D_QUERY_TIMEOUT_MS,
    statement_timeout: P0D_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: P0D_IDLE_TX_TIMEOUT_MS,
    application_name: P0D_APPLICATION_NAME,
  };

  return {
    clientConfig,
    identity: {
      branch: AUTHORIZED_P0D_BRANCH,
      endpointId: AUTHORIZED_P0D_ENDPOINT_ID,
      hostname: AUTHORIZED_P0D_HOST,
      database: AUTHORIZED_P0D_DATABASE,
      isPooler: false,
      sslMode: 'verify-full',
      mode: 'inspect',
    },
  };
}

/**
 * Parses CLI mode flags strictly (`--mode=inspect` only in P0-D.1).
 */
export function parseP0dRunnerMode(argv: readonly string[]): P0dRunnerMode {
  const modeArgs = argv.filter((arg) => arg.startsWith('--mode='));
  if (modeArgs.length === 1 && modeArgs[0] === '--mode=inspect') {
    return 'inspect';
  }
  throw new Error('Explicit mode required: only --mode=inspect (read-only) is enabled in P0-D.1.');
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart();
  while (s.startsWith('--') || s.startsWith('/*')) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1).trimStart();
    } else {
      const end = s.indexOf('*/');
      if (end === -1) return '';
      s = s.slice(end + 2).trimStart();
    }
  }
  return s;
}

const ALLOWED_LOCAL_SETTINGS = new Set([
  'transaction_read_only',
  'lock_timeout',
  'statement_timeout',
  'idle_in_transaction_session_timeout',
]);

/**
 * Client-side defense-in-depth guard rejecting any SQL that is not strictly
 * read-only transaction control or a single `SELECT` / `SHOW` statement.
 */
export function assertReadOnlyInspectionSql(sql: string): void {
  const cleaned = stripLeadingSqlComments(sql).trim();
  if (!cleaned) {
    throw new Error('Read-only guard rejected empty SQL statement.');
  }

  // Reject multi-statement strings (allow at most one trailing semicolon)
  const withoutTrailingSemi = cleaned.endsWith(';') ? cleaned.slice(0, -1).trim() : cleaned;
  if (withoutTrailingSemi.includes(';')) {
    throw new Error('Read-only guard rejected multi-statement SQL string.');
  }

  const upper = withoutTrailingSemi.toUpperCase();
  if (upper === 'BEGIN READ ONLY' || upper === 'ROLLBACK') {
    return;
  }

  const setLocalMatch = /^SET\s+LOCAL\s+([a-z_]+)\s*=\s*(?:'[^']*'|on|off)$/i.exec(
    withoutTrailingSemi
  );
  if (setLocalMatch && ALLOWED_LOCAL_SETTINGS.has(setLocalMatch[1].toLowerCase())) {
    return;
  }

  if (/^(?:SELECT|SHOW)\b/i.test(withoutTrailingSemi)) {
    const scrubbed = withoutTrailingSemi
      .replace(/'[^']*'/g, "''")
      .replace(/"[^"]*"/g, '""');
    // Defense-in-depth: disallow data-modifying CTEs or locking clauses in inspection queries
    if (/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|VACUUM|ANALYZE|REINDEX|CLUSTER|CALL|DO|EXECUTE|PREPARE|COMMIT|BEGIN)\b/i.test(scrubbed)) {
      throw new Error('Read-only guard rejected disallowed keyword inside inspection query.');
    }
    if (/\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(scrubbed)) {
      throw new Error('Read-only guard rejected row-locking FOR UPDATE/SHARE clause.');
    }
    return;
  }

  throw new Error('Read-only guard rejected non-read-only SQL statement.');
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeSqlToken(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
    .toLowerCase();
}

function formatCanonicalEnumCheck(column: string, values: readonly string[]): string {
  const vals = values.map((v) => `'${v}'::text`).join(', ');
  return `CHECK ((${column} = ANY (ARRAY[${vals}])))`;
}

function checkMatchesSpec(actualDef: string, spec: ExpectedCheckSpec): boolean {
  const actualNorm = normalizeSqlToken(actualDef);
  if (spec.canonicalEnum) {
    return (
      actualNorm ===
      normalizeSqlToken(formatCanonicalEnumCheck(spec.canonicalEnum.column, spec.canonicalEnum.values))
    );
  }
  if (spec.canonicalExpr) {
    return actualNorm === normalizeSqlToken(spec.canonicalExpr);
  }
  if (spec.columnHint) {
    return actualNorm.includes(spec.columnHint.toLowerCase());
  }
  return false;
}

function evaluateSchemaCompatibility(catalog: {
  tables: string[];
  columns: P0dColumnDetail[];
  primaryKeys: P0dPrimaryKeyDetail[];
  foreignKeys: P0dForeignKeyDetail[];
  uniqueConstraints: P0dUniqueDetail[];
  checkConstraints: P0dCheckDetail[];
  indexes: P0dIndexDetail[];
  triggers: P0dTriggerDetail[];
  sequences: P0dSequenceDetail[];
}): P0dSchemaCompatibilityReport {
  const tableSet = new Set(catalog.tables);
  const expectedTableSet = new Set(EXPECTED_APPLICATION_TABLE_NAMES);

  const missingTables: string[] = [];
  const unexpectedTables = catalog.tables.filter((t) => !expectedTableSet.has(t));
  const missingColumns: string[] = [];
  const columnMismatches: string[] = [];
  const missingPrimaryKeys: string[] = [];
  const missingForeignKeys: string[] = [];
  const foreignKeyMismatches: string[] = [];
  const missingUniqueConstraints: string[] = [];
  const uniqueConstraintMismatches: string[] = [];
  const missingCheckConstraints: string[] = [];
  const checkConstraintMismatches: string[] = [];
  const missingIndexes: string[] = [];
  const invalidIndexes: string[] = [];
  const indexMismatches: string[] = [];
  const missingTriggers: string[] = [];
  const triggerMismatches: string[] = [];
  const missingSequences: string[] = [];

  for (const tSpec of EXPECTED_APPLICATION_TABLES) {
    if (!tableSet.has(tSpec.name)) {
      missingTables.push(tSpec.name);
      continue;
    }

    const pk = catalog.primaryKeys.find((p) => p.table === tSpec.name);
    if (!pk) {
      missingPrimaryKeys.push(`${tSpec.name}(${tSpec.primaryKeyColumns.join(',')})`);
    } else if (
      pk.columns.length !== tSpec.primaryKeyColumns.length ||
      pk.columns.some((col, idx) => col !== tSpec.primaryKeyColumns[idx]) ||
      !pk.validated
    ) {
      columnMismatches.push(
        `pk:${tSpec.name} actual=(${pk.columns.join(',')}) validated=${pk.validated} expected=(${tSpec.primaryKeyColumns.join(',')})`
      );
    }

    for (const cSpec of tSpec.requiredColumns) {
      const actual = catalog.columns.find(
        (c) => c.table === tSpec.name && c.column === cSpec.name
      );
      if (!actual) {
        missingColumns.push(`${tSpec.name}.${cSpec.name}`);
        continue;
      }
      if (!cSpec.dataTypes.includes(actual.dataType)) {
        columnMismatches.push(
          `${tSpec.name}.${cSpec.name} type=${actual.dataType} (expected ${cSpec.dataTypes.join('|')})`
        );
      }
      if (actual.isNullable !== cSpec.isNullable) {
        columnMismatches.push(
          `${tSpec.name}.${cSpec.name} nullable=${actual.isNullable} (expected ${cSpec.isNullable})`
        );
      }
      if (cSpec.hasDefault && !actual.columnDefault && actual.isIdentity !== 'YES') {
        columnMismatches.push(`${tSpec.name}.${cSpec.name} missing default/identity`);
      }
    }
  }

  for (const fkSpec of EXPECTED_FOREIGN_KEYS) {
    if (!tableSet.has(fkSpec.table)) continue;
    const match = catalog.foreignKeys.find(
      (fk) =>
        fk.table === fkSpec.table &&
        fk.columns.length === 1 &&
        fk.columns[0] === fkSpec.column &&
        fk.refTable === fkSpec.refTable &&
        fk.refColumns.length === 1 &&
        fk.refColumns[0] === fkSpec.refColumn
    );
    if (!match) {
      missingForeignKeys.push(fkSpec.id);
      continue;
    }
    if (!match.validated) {
      foreignKeyMismatches.push(`${fkSpec.id} unvalidated`);
    }
    if (match.deleteAction !== fkSpec.deleteAction) {
      foreignKeyMismatches.push(
        `${fkSpec.id} deleteAction=${match.deleteAction} (expected ${fkSpec.deleteAction})`
      );
    }
    if (match.updateAction !== fkSpec.updateAction) {
      foreignKeyMismatches.push(
        `${fkSpec.id} updateAction=${match.updateAction} (expected ${fkSpec.updateAction})`
      );
    }
    if (match.deferrable) {
      foreignKeyMismatches.push(`${fkSpec.id} unexpectedly deferrable`);
    }
  }

  for (const uSpec of EXPECTED_UNIQUE_CONSTRAINTS) {
    if (!tableSet.has(uSpec.table)) continue;
    const match = catalog.uniqueConstraints.find(
      (u) =>
        u.table === uSpec.table &&
        u.columns.length === uSpec.columns.length &&
        u.columns.every((c, idx) => c === uSpec.columns[idx])
    );
    if (!match) {
      missingUniqueConstraints.push(uSpec.id);
      continue;
    }
    if (!match.validated || !match.indexValid) {
      uniqueConstraintMismatches.push(
        `${uSpec.id} validated=${match.validated} indexValid=${match.indexValid}`
      );
    }
  }

  for (const chkSpec of EXPECTED_CHECK_CONSTRAINTS) {
    if (!tableSet.has(chkSpec.table)) continue;
    const candidates = catalog.checkConstraints.filter(
      (c) => c.table === chkSpec.table && (chkSpec.name ? c.constraintName === chkSpec.name : true)
    );
    const matched = candidates.find((c) => checkMatchesSpec(c.definition, chkSpec));
    if (!matched) {
      if (chkSpec.name && candidates.length > 0) {
        checkConstraintMismatches.push(`${chkSpec.id} definition mismatch`);
      } else {
        missingCheckConstraints.push(chkSpec.id);
      }
      continue;
    }
    if (!matched.validated) {
      checkConstraintMismatches.push(`${chkSpec.id} unvalidated`);
    }
  }

  for (const idx of catalog.indexes) {
    if (!idx.isValid || !idx.isReady || !idx.isLive) {
      invalidIndexes.push(
        `${idx.indexName} (valid=${idx.isValid}, ready=${idx.isReady}, live=${idx.isLive})`
      );
    }
  }

  for (const iSpec of EXPECTED_INDEXES) {
    if (!tableSet.has(iSpec.table)) continue;
    const found = catalog.indexes.find((i) => i.indexName === iSpec.name);
    if (!found) {
      missingIndexes.push(iSpec.name);
      continue;
    }
    if (found.table !== iSpec.table) {
      indexMismatches.push(`${iSpec.name} table=${found.table} (expected ${iSpec.table})`);
    }
    if (found.isUnique !== iSpec.isUnique) {
      indexMismatches.push(`${iSpec.name} unique=${found.isUnique} (expected ${iSpec.isUnique})`);
    }
    if (found.isPartial !== iSpec.isPartial) {
      indexMismatches.push(`${iSpec.name} partial=${found.isPartial} (expected ${iSpec.isPartial})`);
    }
  }

  for (const tSpec of EXPECTED_TRIGGERS) {
    if (!tableSet.has(tSpec.table)) continue;
    const found = catalog.triggers.find(
      (tr) => tr.table === tSpec.table && tr.triggerName === tSpec.name
    );
    if (!found) {
      missingTriggers.push(`${tSpec.table}.${tSpec.name}`);
      continue;
    }
    if (found.functionName !== tSpec.functionName || found.functionSchema !== 'public') {
      triggerMismatches.push(
        `${tSpec.name} function=${found.functionSchema}.${found.functionName} (expected public.${tSpec.functionName})`
      );
    }
    if (found.tgtype !== tSpec.tgtype) {
      triggerMismatches.push(`${tSpec.name} tgtype=${found.tgtype} (expected ${tSpec.tgtype})`);
    }
    if (found.enabled !== 'O' && found.enabled !== 'A') {
      triggerMismatches.push(`${tSpec.name} enabled=${found.enabled}`);
    }
    if (found.deferrable || found.argCount !== 0 || found.whenClause !== null) {
      triggerMismatches.push(`${tSpec.name} unexpected trigger flags/WHEN/args`);
    }
  }

  for (const sSpec of EXPECTED_SERIAL_SEQUENCES) {
    if (!tableSet.has(sSpec.table)) continue;
    const found = catalog.sequences.find(
      (seq) => seq.ownedTable === sSpec.table && seq.ownedColumn === sSpec.column
    );
    const col = catalog.columns.find(
      (c) => c.table === sSpec.table && c.column === sSpec.column
    );
    if (!found && col?.isIdentity !== 'YES') {
      missingSequences.push(`${sSpec.table}.${sSpec.column}`);
    }
  }

  const compatible =
    missingTables.length === 0 &&
    unexpectedTables.length === 0 &&
    missingColumns.length === 0 &&
    columnMismatches.length === 0 &&
    missingPrimaryKeys.length === 0 &&
    missingForeignKeys.length === 0 &&
    foreignKeyMismatches.length === 0 &&
    missingUniqueConstraints.length === 0 &&
    uniqueConstraintMismatches.length === 0 &&
    missingCheckConstraints.length === 0 &&
    checkConstraintMismatches.length === 0 &&
    missingIndexes.length === 0 &&
    invalidIndexes.length === 0 &&
    indexMismatches.length === 0 &&
    missingTriggers.length === 0 &&
    triggerMismatches.length === 0 &&
    missingSequences.length === 0;

  return {
    compatible,
    missingTables,
    unexpectedTables,
    missingColumns,
    columnMismatches,
    missingPrimaryKeys,
    missingForeignKeys,
    foreignKeyMismatches,
    missingUniqueConstraints,
    uniqueConstraintMismatches,
    missingCheckConstraints,
    checkConstraintMismatches,
    missingIndexes,
    invalidIndexes,
    indexMismatches,
    missingTriggers,
    triggerMismatches,
    missingSequences,
  };
}

/**
 * Executes a strictly read-only inspection against the authorized P0-D Neon branch.
 * - Fails closed before creating any client if isolation validation fails.
 * - Wraps every query with `assertReadOnlyInspectionSql`.
 * - Runs inside `BEGIN READ ONLY` + `SET LOCAL transaction_read_only = on`.
 * - Always rolls back and closes the client on completion or failure.
 */
export async function runP0dReadOnlyInspection(
  deps: P0dRunnerDeps = {}
): Promise<P0dInspectionReport> {
  const logger = deps.logger ?? console;
  const envFilePath = deps.envFilePath ?? path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const teardownTimeoutMs = deps.teardownTimeoutMs ?? P0D_TEARDOWN_TIMEOUT_MS;

  // 1. Explicit file-only env loading (never touches process.env or other env files)
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath, deps.readEnvFile);

  // 2. Strict isolation validation (must pass before any client is created)
  const { clientConfig, identity } = validateP0dDatabaseConfig(rawUrl);

  logger.log(
    `[P0-D.1 Inspector] mode=${identity.mode} branch=${identity.branch} endpoint=${identity.endpointId} host=${identity.hostname} db=${identity.database} pooler=${identity.isPooler} ssl=${identity.sslMode}`
  );

  const createClient =
    deps.createClient ??
    ((cfg: ClientConfig): P0dClientLike => {
      const pgClient = new Client(cfg);
      return {
        connect: () => pgClient.connect(),
        query: <T extends QueryResultRow = QueryResultRow>(
          text: string,
          params?: unknown[]
        ) => pgClient.query<T>(text, params),
        end: () => pgClient.end(),
        destroy: () => {
          const stream = (pgClient as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream;
          stream?.destroy?.();
        },
      };
    });
  const client: P0dClientLike = createClient(clientConfig);

  const safeQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<P0dQueryResult<T>> => {
    assertReadOnlyInspectionSql(text);
    return client.query<T>(text, params);
  };

  let transactionStarted = false;
  let transactionRolledBack = false;
  let clientEnded = false;
  let report: P0dInspectionReport | null = null;

  try {
    await runWithTimeout(client.connect(), P0D_CONNECTION_TIMEOUT_MS + 1_000, 'DB connect');

    await safeQuery('BEGIN READ ONLY');
    transactionStarted = true;
    await safeQuery("SET LOCAL transaction_read_only = on");
    await safeQuery(`SET LOCAL lock_timeout = '${P0D_LOCK_TIMEOUT_MS}ms'`);
    await safeQuery(`SET LOCAL statement_timeout = '${P0D_STATEMENT_TIMEOUT_MS}ms'`);
    await safeQuery(`SET LOCAL idle_in_transaction_session_timeout = '${P0D_IDLE_TX_TIMEOUT_MS}ms'`);

    // 3. Verify server identity and read-only transaction status
    const identityRes = await safeQuery<{
      database_name: string;
      pg_version: string;
      current_role_name: string;
      session_user_name: string;
      is_superuser: string;
      tx_read_only: string;
      default_tx_read_only: string;
    }>(`
      SELECT
        current_database() AS database_name,
        version() AS pg_version,
        current_user AS current_role_name,
        session_user AS session_user_name,
        current_setting('is_superuser') AS is_superuser,
        current_setting('transaction_read_only') AS tx_read_only,
        current_setting('default_transaction_read_only') AS default_tx_read_only
    `);

    const serverMeta = identityRes.rows[0];
    if (!serverMeta) {
      throw new Error('Server identity query returned no rows. Failing closed.');
    }
    if (serverMeta.database_name !== AUTHORIZED_P0D_DATABASE) {
      throw new Error(
        `Connected database "${serverMeta.database_name}" does not match authorized "${AUTHORIZED_P0D_DATABASE}". Failing closed.`
      );
    }
    if (serverMeta.tx_read_only !== 'on') {
      throw new Error(
        `Transaction read-only status is "${serverMeta.tx_read_only}" (expected "on"). Failing closed.`
      );
    }

    // 4. Schemas (distinguish user/application schemas vs PostgreSQL system metadata)
    const schemasRes = await safeQuery<{ schema_name: string }>(`
      SELECT nspname AS schema_name
      FROM pg_namespace
      ORDER BY nspname ASC
    `);
    const allSchemas = schemasRes.rows.map((r) => r.schema_name);
    const systemSchemasPresent = allSchemas.filter(
      (s) => s === 'pg_catalog' || s === 'information_schema' || s.startsWith('pg_toast') || s.startsWith('pg_temp')
    );
    const nonSystemSchemas = allSchemas.filter(
      (s) => !systemSchemasPresent.includes(s)
    );

    // 5. All base tables in `public`
    const tablesRes = await safeQuery<{ table_name: string }>(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
      ORDER BY table_name ASC
    `);
    const publicTables = tablesRes.rows.map((r) => r.table_name);
    const expectedTableSet = new Set(EXPECTED_APPLICATION_TABLE_NAMES);
    const unexpectedPublicTables = publicTables.filter((t) => !expectedTableSet.has(t));

    // 6. Columns & defaults
    const columnsRes = await safeQuery<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
      is_identity: string;
      identity_generation: string | null;
    }>(`
      SELECT
        table_name,
        column_name,
        data_type,
        is_nullable,
        column_default,
        is_identity,
        identity_generation
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name ASC, ordinal_position ASC
    `);
    const columns: P0dColumnDetail[] = columnsRes.rows.map((r) => ({
      table: r.table_name,
      column: r.column_name,
      dataType: r.data_type,
      isNullable: r.is_nullable,
      columnDefault: r.column_default,
      isIdentity: r.is_identity,
      identityGeneration: r.identity_generation,
    }));

    // 7. Primary keys
    const pkRes = await safeQuery<{
      table_name: string;
      constraint_name: string;
      columns: string[];
      convalidated: boolean;
    }>(`
      SELECT
        t.relname AS table_name,
        c.conname AS constraint_name,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
          ORDER BY u.ord
        ) AS columns,
        c.convalidated AS convalidated
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND c.contype = 'p'
      ORDER BY t.relname ASC, c.conname ASC
    `);
    const primaryKeys: P0dPrimaryKeyDetail[] = pkRes.rows.map((r) => ({
      table: r.table_name,
      constraintName: r.constraint_name,
      columns: Array.isArray(r.columns) ? r.columns : [],
      validated: Boolean(r.convalidated),
    }));

    // 8. Foreign keys
    const fkRes = await safeQuery<{
      table_name: string;
      constraint_name: string;
      source_columns: string[];
      ref_table_name: string;
      ref_columns: string[];
      confdeltype: string;
      confupdtype: string;
      condeferrable: boolean;
      convalidated: boolean;
    }>(`
      SELECT
        t.relname AS table_name,
        c.conname AS constraint_name,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
          ORDER BY u.ord
        ) AS source_columns,
        rt.relname AS ref_table_name,
        ARRAY(
          SELECT ra.attname::text
          FROM unnest(c.confkey) WITH ORDINALITY AS ru(attnum, ord)
          JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = ru.attnum
          ORDER BY ru.ord
        ) AS ref_columns,
        c.confdeltype::text AS confdeltype,
        c.confupdtype::text AS confupdtype,
        c.condeferrable AS condeferrable,
        c.convalidated AS convalidated
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_class rt ON rt.oid = c.confrelid
      WHERE tn.nspname = 'public'
        AND c.contype = 'f'
      ORDER BY t.relname ASC, c.conname ASC
    `);
    const foreignKeys: P0dForeignKeyDetail[] = fkRes.rows.map((r) => ({
      table: r.table_name,
      constraintName: r.constraint_name,
      columns: Array.isArray(r.source_columns) ? r.source_columns : [],
      refTable: r.ref_table_name,
      refColumns: Array.isArray(r.ref_columns) ? r.ref_columns : [],
      deleteAction: r.confdeltype,
      updateAction: r.confupdtype,
      deferrable: Boolean(r.condeferrable),
      validated: Boolean(r.convalidated),
    }));

    // 9. Unique constraints
    const uqRes = await safeQuery<{
      table_name: string;
      constraint_name: string;
      columns: string[];
      convalidated: boolean;
      indisvalid: boolean;
    }>(`
      SELECT
        t.relname AS table_name,
        c.conname AS constraint_name,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
          ORDER BY u.ord
        ) AS columns,
        c.convalidated AS convalidated,
        COALESCE(i.indisvalid, FALSE) AS indisvalid
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      LEFT JOIN pg_index i ON i.indexrelid = c.conindid
      WHERE n.nspname = 'public'
        AND c.contype = 'u'
      ORDER BY t.relname ASC, c.conname ASC
    `);
    const uniqueConstraints: P0dUniqueDetail[] = uqRes.rows.map((r) => ({
      table: r.table_name,
      constraintName: r.constraint_name,
      columns: Array.isArray(r.columns) ? r.columns : [],
      validated: Boolean(r.convalidated),
      indexValid: Boolean(r.indisvalid),
    }));

    // 10. Check constraints
    const chkRes = await safeQuery<{
      table_name: string;
      constraint_name: string;
      condef: string;
      convalidated: boolean;
    }>(`
      SELECT
        t.relname AS table_name,
        c.conname AS constraint_name,
        pg_get_constraintdef(c.oid) AS condef,
        c.convalidated AS convalidated
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND c.contype = 'c'
      ORDER BY t.relname ASC, c.conname ASC
    `);
    const checkConstraints: P0dCheckDetail[] = chkRes.rows.map((r) => ({
      table: r.table_name,
      constraintName: r.constraint_name,
      definition: r.condef,
      validated: Boolean(r.convalidated),
    }));

    // 11. Indexes and validity
    const idxRes = await safeQuery<{
      table_name: string;
      index_name: string;
      access_method: string;
      indisunique: boolean;
      indisprimary: boolean;
      indisvalid: boolean;
      indisready: boolean;
      indislive: boolean;
      predicate: string | null;
      key_columns: string[];
    }>(`
      SELECT
        t.relname AS table_name,
        ic.relname AS index_name,
        am.amname AS access_method,
        i.indisunique AS indisunique,
        i.indisprimary AS indisprimary,
        i.indisvalid AS indisvalid,
        i.indisready AS indisready,
        i.indislive AS indislive,
        pg_get_expr(i.indpred, i.indrelid) AS predicate,
        ARRAY(
          SELECT pg_get_indexdef(i.indexrelid, k, false)
                 || CASE WHEN (i.indoption[k - 1] & 1) = 1 THEN ' DESC' ELSE '' END
          FROM generate_series(1, i.indnkeyatts) AS k
          ORDER BY k
        ) AS key_columns
      FROM pg_index i
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_namespace ins ON ins.oid = ic.relnamespace
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_am am ON am.oid = ic.relam
      WHERE ins.nspname = 'public'
      ORDER BY t.relname ASC, ic.relname ASC
    `);
    const indexes: P0dIndexDetail[] = idxRes.rows.map((r) => ({
      table: r.table_name,
      indexName: r.index_name,
      accessMethod: r.access_method,
      isUnique: Boolean(r.indisunique),
      isPrimary: Boolean(r.indisprimary),
      isValid: Boolean(r.indisvalid),
      isReady: Boolean(r.indisready),
      isLive: Boolean(r.indislive),
      isPartial: r.predicate !== null && r.predicate !== undefined,
      predicate: r.predicate ?? null,
      keys: Array.isArray(r.key_columns) ? r.key_columns : [],
    }));

    // 12. Triggers
    const trgRes = await safeQuery<{
      table_name: string;
      trigger_name: string;
      func_schema: string;
      func_name: string;
      tgtype: number;
      tgenabled: string;
      tgdeferrable: boolean;
      tgnargs: number;
      tgqual: string | null;
    }>(`
      SELECT
        t.relname AS table_name,
        tg.tgname AS trigger_name,
        pn.nspname AS func_schema,
        p.proname AS func_name,
        tg.tgtype::int AS tgtype,
        tg.tgenabled::text AS tgenabled,
        tg.tgdeferrable AS tgdeferrable,
        tg.tgnargs::int AS tgnargs,
        pg_get_expr(tg.tgqual, tg.tgrelid) AS tgqual
      FROM pg_trigger tg
      JOIN pg_class t ON t.oid = tg.tgrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_proc p ON p.oid = tg.tgfoid
      JOIN pg_namespace pn ON pn.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT tg.tgisinternal
      ORDER BY t.relname ASC, tg.tgname ASC
    `);
    const triggers: P0dTriggerDetail[] = trgRes.rows.map((r) => ({
      table: r.table_name,
      triggerName: r.trigger_name,
      functionSchema: r.func_schema,
      functionName: r.func_name,
      tgtype: Number(r.tgtype),
      enabled: r.tgenabled,
      deferrable: Boolean(r.tgdeferrable),
      argCount: Number(r.tgnargs),
      whenClause: r.tgqual ?? null,
    }));

    // 12b. Application trigger functions
    const funcRes = await safeQuery<{
      func_schema: string;
      func_name: string;
      arg_count: number;
      result_type: string;
      lang_name: string;
      prosecdef: boolean;
      provolatile: string;
    }>(`
      SELECT
        n.nspname AS func_schema,
        p.proname AS func_name,
        p.pronargs::int AS arg_count,
        pg_get_function_result(p.oid) AS result_type,
        l.lanname AS lang_name,
        p.prosecdef AS prosecdef,
        p.provolatile::text AS provolatile
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'public'
        AND p.proname = ANY($1::text[])
      ORDER BY p.proname ASC
    `, [['prevent_dl_telegram_audit_mutation', 'prevent_privacy_audit_mutation']]);
    const functions: P0dFunctionDetail[] = funcRes.rows.map((r) => ({
      schema: r.func_schema,
      name: r.func_name,
      argCount: Number(r.arg_count),
      returnType: r.result_type,
      language: r.lang_name,
      securityDefiner: Boolean(r.prosecdef),
      volatility: r.provolatile,
    }));

    // 13. Sequences & ownership
    const seqRes = await safeQuery<{
      sequence_name: string;
      owned_table: string | null;
      owned_column: string | null;
      data_type: string;
      last_value: string | null;
      start_value: string | null;
      increment_by: string | null;
    }>(`
      SELECT
        sc.relname AS sequence_name,
        tc.relname AS owned_table,
        a.attname AS owned_column,
        pg_catalog.format_type(s.seqtypid, NULL) AS data_type,
        ps.last_value::text AS last_value,
        ps.start_value::text AS start_value,
        ps.increment_by::text AS increment_by
      FROM pg_sequence s
      JOIN pg_class sc ON sc.oid = s.seqrelid
      JOIN pg_namespace sn ON sn.oid = sc.relnamespace
      LEFT JOIN pg_depend d
        ON d.objid = s.seqrelid
       AND d.classid = 'pg_class'::regclass
       AND d.refclassid = 'pg_class'::regclass
       AND d.deptype IN ('a', 'i')
      LEFT JOIN pg_class tc ON tc.oid = d.refobjid
      LEFT JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = d.refobjsubid
      LEFT JOIN pg_sequences ps ON ps.schemaname = sn.nspname AND ps.sequencename = sc.relname
      WHERE sn.nspname = 'public'
      ORDER BY sc.relname ASC
    `);
    const sequences: P0dSequenceDetail[] = seqRes.rows.map((r) => ({
      sequenceName: r.sequence_name,
      ownedTable: r.owned_table ?? null,
      ownedColumn: r.owned_column ?? null,
      dataType: r.data_type,
      lastValue: r.last_value ?? null,
      startValue: r.start_value ?? null,
      incrementBy: r.increment_by ?? null,
    }));

    // 14. Data isolation: exact COUNT(*) ONLY for every table in `public` (NEVER fetch rows/PII!)
    const applicationTables: P0dTableSummary[] = [];
    const nonEmptyTables: Array<{ table: string; rowCount: number }> = [];
    for (const tableName of publicTables) {
      if (!SAFE_IDENT_PATTERN.test(tableName)) {
        throw new Error(`Unexpected non-standard table identifier in public schema. Failing closed.`);
      }
      const countRes = await safeQuery<{ row_count: string | number }>(
        `SELECT COUNT(*)::bigint AS row_count FROM "public"."${tableName}"`
      );
      const rowCount = Number(countRes.rows[0]?.row_count ?? 0);
      const columnCount = columns.filter((c) => c.table === tableName).length;
      applicationTables.push({
        table: tableName,
        schema: 'public',
        rowCount,
        columnCount,
      });
      if (rowCount > 0) {
        nonEmptyTables.push({ table: tableName, rowCount });
      }
    }

    const schemaCompatibility = evaluateSchemaCompatibility({
      tables: publicTables,
      columns,
      primaryKeys,
      foreignKeys,
      uniqueConstraints,
      checkConstraints,
      indexes,
      triggers,
      sequences,
    });

    const dataIsolationPassed = nonEmptyTables.length === 0;
    const passed = schemaCompatibility.compatible && dataIsolationPassed;

    report = {
      passed,
      mode: 'inspect',
      identity,
      server: {
        databaseName: serverMeta.database_name,
        pgVersion: serverMeta.pg_version,
        currentRole: serverMeta.current_role_name,
        sessionUser: serverMeta.session_user_name,
        isSuperuser: serverMeta.is_superuser,
        transactionReadOnly: serverMeta.tx_read_only,
        defaultTransactionReadOnly: serverMeta.default_tx_read_only,
        nonSystemSchemas,
        systemSchemasPresent,
      },
      catalog: {
        applicationTables,
        unexpectedPublicTables,
        columns,
        primaryKeys,
        foreignKeys,
        uniqueConstraints,
        checkConstraints,
        indexes,
        triggers,
        functions,
        sequences,
      },
      schemaCompatibility,
      dataIsolation: {
        passed: dataIsolationPassed,
        applicationTablesChecked: applicationTables.length,
        emptyTableCount: applicationTables.length - nonEmptyTables.length,
        nonEmptyTables,
      },
      cleanup: {
        transactionStarted,
        transactionRolledBack: false,
        clientEnded: false,
      },
    };
  } catch (err) {
    const safeMsg = redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl);
    throw new Error(safeMsg);
  } finally {
    if (transactionStarted) {
      try {
        await runWithTimeout(client.query('ROLLBACK'), teardownTimeoutMs, 'ROLLBACK');
        transactionRolledBack = true;
      } catch {
        // ignore rollback error when socket is already broken
      }
    }
    try {
      await runWithTimeout(client.end(), teardownTimeoutMs, 'client.end()');
      clientEnded = true;
    } catch {
      if (typeof client.destroy === 'function') {
        try {
          client.destroy();
        } catch {
          // ignore destroy errors
        }
      }
    }
    if (report) {
      report.cleanup.transactionStarted = transactionStarted;
      report.cleanup.transactionRolledBack = transactionRolledBack;
      report.cleanup.clientEnded = clientEnded;
    }
    logger.log(
      `[P0-D.1 Cleanup] txStarted=${transactionStarted} txRolledBack=${transactionRolledBack} clientEnded=${clientEnded}`
    );
  }

  return report;
}
