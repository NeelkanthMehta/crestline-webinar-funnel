import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ClientConfig } from 'pg';
import {
  assertReadOnlyInspectionSql,
  AUTHORIZED_P0D_BRANCH,
  AUTHORIZED_P0D_DATABASE,
  AUTHORIZED_P0D_ENDPOINT_ID,
  AUTHORIZED_P0D_HOST,
  loadP0dConnectionUrlFromFile,
  P0D_CONNECTION_TIMEOUT_MS,
  P0D_ENV_FILE_NAME,
  P0D_ENV_VAR_NAME,
  P0D_IDLE_TX_TIMEOUT_MS,
  P0D_QUERY_TIMEOUT_MS,
  P0D_STATEMENT_TIMEOUT_MS,
  parseP0dDedicatedEnvContent,
  parseP0dRunnerMode,
  type P0dClientLike,
  redactP0dSecrets,
  runP0dReadOnlyInspection,
  validateP0dDatabaseConfig,
} from '../p0dIntegrationRunner.ts';

const TEST_SECRET = 'FakeP0dTestPwd_XYZ123';
const AUTH_URL = `postgresql://neondb_owner:${TEST_SECRET}@${AUTHORIZED_P0D_HOST}/${AUTHORIZED_P0D_DATABASE}?sslmode=require`;

function makeMockClient(options: {
  databaseName?: string;
  txReadOnly?: string;
  publicTables?: string[];
  rowCounts?: Record<string, number>;
  throwOnQuery?: (sql: string) => Error | null;
} = {}) {
  const executedSql: string[] = [];
  let connected = false;
  let ended = false;
  let capturedConfig: ClientConfig | null = null;

  const createClient = (config: ClientConfig): P0dClientLike => {
    capturedConfig = config;
    return {
      async connect() {
        connected = true;
      },
      async query(text) {
        const sql = text.replace(/\s+/g, ' ').trim();
        executedSql.push(sql);
        if (options.throwOnQuery) {
          const err = options.throwOnQuery(sql);
          if (err) throw err;
        }
        if (/current_database\(\)/i.test(sql)) {
          return {
            rows: [
              {
                database_name: options.databaseName ?? AUTHORIZED_P0D_DATABASE,
                pg_version: 'PostgreSQL 16.4 (mock)',
                current_role_name: 'neondb_owner',
                session_user_name: 'neondb_owner',
                is_superuser: 'off',
                tx_read_only: options.txReadOnly ?? 'on',
                default_tx_read_only: 'off',
              },
            ] as never[],
            rowCount: 1,
          };
        }
        if (/FROM pg_namespace/i.test(sql)) {
          return {
            rows: [
              { schema_name: 'information_schema' },
              { schema_name: 'pg_catalog' },
              { schema_name: 'public' },
            ] as never[],
            rowCount: 3,
          };
        }
        if (/FROM information_schema\.tables/i.test(sql)) {
          const tables = options.publicTables ?? [];
          return {
            rows: tables.map((t) => ({ table_name: t })) as never[],
            rowCount: tables.length,
          };
        }
        const countMatch = /SELECT COUNT\(\*\)::bigint AS row_count FROM "public"\."([a-z0-9_]+)"/i.exec(sql);
        if (countMatch) {
          const table = countMatch[1];
          const count = options.rowCounts?.[table] ?? 0;
          return {
            rows: [{ row_count: String(count) }] as never[],
            rowCount: 1,
          };
        }
        return { rows: [] as never[], rowCount: 0 };
      },
      async end() {
        ended = true;
      },
    };
  };

  return {
    createClient,
    getState: () => ({ connected, ended, executedSql, capturedConfig }),
  };
}

describe('P0-D.1 isolation guards', () => {
  it('accepts only --mode=inspect CLI flag', () => {
    assert.equal(parseP0dRunnerMode(['--mode=inspect']), 'inspect');
    assert.throws(() => parseP0dRunnerMode([]));
    assert.throws(() => parseP0dRunnerMode(['--mode=migrate']));
    assert.throws(() => parseP0dRunnerMode(['--mode=write']));
    assert.throws(() => parseP0dRunnerMode(['--mode=inspect', '--mode=migrate']));
  });

  it('loads only P0D_TEST_DATABASE_URL from .env.p0d.local and rejects other files/keys', () => {
    assert.equal(
      parseP0dDedicatedEnvContent(`# comment\n\n${P0D_ENV_VAR_NAME}="${AUTH_URL}"\n`, P0D_ENV_FILE_NAME),
      AUTH_URL
    );

    assert.throws(
      () => loadP0dConnectionUrlFromFile('/tmp/.env', () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}`),
      /Only dedicated file "\.env\.p0d\.local"/
    );

    assert.throws(
      () => loadP0dConnectionUrlFromFile(`/tmp/${P0D_ENV_FILE_NAME}`, () => { throw new Error('ENOENT'); }),
      /Never falling back/
    );

    assert.throws(
      () => parseP0dDedicatedEnvContent(`# empty\n`, P0D_ENV_FILE_NAME),
      /missing from/
    );

    assert.throws(
      () => parseP0dDedicatedEnvContent(`DATABASE_URL=${AUTH_URL}\n${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`, P0D_ENV_FILE_NAME),
      /Disallowed or conflicting variable "DATABASE_URL"/
    );

    assert.throws(
      () => parseP0dDedicatedEnvContent(`STAGING_DATABASE_URL=${AUTH_URL}\n`, P0D_ENV_FILE_NAME),
      /Disallowed or conflicting variable "STAGING_DATABASE_URL"/
    );

    assert.throws(
      () => parseP0dDedicatedEnvContent(`${P0D_ENV_VAR_NAME}=${AUTH_URL}\n${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`, P0D_ENV_FILE_NAME),
      /Duplicate/
    );
  });

  it('never falls back to process.env DATABASE_URL or STAGING_DATABASE_URL', async () => {
    const prevDb = process.env.DATABASE_URL;
    const prevStaging = process.env.STAGING_DATABASE_URL;
    process.env.DATABASE_URL = AUTH_URL;
    process.env.STAGING_DATABASE_URL = AUTH_URL;
    let clientCreated = false;
    try {
      await assert.rejects(
        () =>
          runP0dReadOnlyInspection({
            envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
            readEnvFile: () => '# missing key\n',
            createClient: () => {
              clientCreated = true;
              throw new Error('must not create client');
            },
            logger: { log: () => {}, error: () => {} },
          }),
        /missing from/
      );
      assert.equal(clientCreated, false);
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      if (prevStaging === undefined) delete process.env.STAGING_DATABASE_URL;
      else process.env.STAGING_DATABASE_URL = prevStaging;
    }
  });

  it('rejects missing credentials and malformed URLs without connecting', () => {
    assert.throws(() => validateP0dDatabaseConfig(''), /missing or empty/);
    assert.throws(() => validateP0dDatabaseConfig('not-a-url'), /not a valid PostgreSQL URL/);
    assert.throws(() => validateP0dDatabaseConfig(`http://${AUTHORIZED_P0D_HOST}/neondb?sslmode=require`), /postgres:\/\/ or postgresql:\/\//);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://${AUTHORIZED_P0D_HOST}/neondb?sslmode=require`), /credentials/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://user@${AUTHORIZED_P0D_HOST}/neondb?sslmode=require`), /credentials/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://u:p@${AUTHORIZED_P0D_HOST}/neondb?sslmode=require#frag`), /fragment/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://u:p@${AUTHORIZED_P0D_HOST}:6432/neondb?sslmode=require`), /unexpected port/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://u:p@${AUTHORIZED_P0D_HOST}/neondb?sslmode=require&host=evil.neon.tech`), /disallowed query parameter "host"/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://u:p@${AUTHORIZED_P0D_HOST}/neondb?sslmode=require&dbname=other`), /disallowed query parameter "dbname"/);
    assert.throws(() => validateP0dDatabaseConfig(`postgresql://u:p@${AUTHORIZED_P0D_HOST}/neondb?sslmode=require\n`), /valid|control/);
  });

  it('explicitly prohibits production and legacy endpoints (direct and pooled)', () => {
    const prodDirect = `postgresql://u:${TEST_SECRET}@ep-cold-math-biqzbepv.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const prodPooler = `postgresql://u:${TEST_SECRET}@ep-cold-math-biqzbepv-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const legacyDirect = `postgresql://u:${TEST_SECRET}@ep-long-breeze-bi2sbau4.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const legacyPooler = `postgresql://u:${TEST_SECRET}@ep-long-breeze-bi2sbau4-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;

    assert.throws(() => validateP0dDatabaseConfig(prodDirect), /PROHIBITED ENDPOINT.*ep-cold-math-biqzbepv.*production/);
    assert.throws(() => validateP0dDatabaseConfig(prodPooler), /PROHIBITED ENDPOINT.*ep-cold-math-biqzbepv.*production/);
    assert.throws(() => validateP0dDatabaseConfig(legacyDirect), /PROHIBITED ENDPOINT.*ep-long-breeze-bi2sbau4.*legacy/);
    assert.throws(() => validateP0dDatabaseConfig(legacyPooler), /PROHIBITED ENDPOINT.*ep-long-breeze-bi2sbau4.*legacy/);
  });

  it('rejects pooled connections, unapproved hosts, and wrong database names', () => {
    const authPooler = `postgresql://u:${TEST_SECRET}@${AUTHORIZED_P0D_ENDPOINT_ID}-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const pgbouncerParam = `${AUTH_URL}&pgbouncer=true`;
    const unapprovedEndpoint = `postgresql://u:${TEST_SECRET}@ep-random-other-123456.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const wrongRegionHost = `postgresql://u:${TEST_SECRET}@${AUTHORIZED_P0D_ENDPOINT_ID}.us-east-1.aws.neon.tech/neondb?sslmode=require`;
    const localhostUrl = `postgresql://u:${TEST_SECRET}@localhost/neondb?sslmode=require`;
    const wrongDb = `postgresql://u:${TEST_SECRET}@${AUTHORIZED_P0D_HOST}/postgres?sslmode=require`;
    const trailingDotHost = `postgresql://u:${TEST_SECRET}@${AUTHORIZED_P0D_HOST}./neondb?sslmode=require`;

    assert.throws(() => validateP0dDatabaseConfig(authPooler), /Pooled Neon endpoint rejected/);
    assert.throws(() => validateP0dDatabaseConfig(pgbouncerParam), /pgbouncer/);
    assert.throws(() => validateP0dDatabaseConfig(unapprovedEndpoint), /Unapproved database endpoint/);
    assert.throws(() => validateP0dDatabaseConfig(wrongRegionHost), /Unapproved database hostname/);
    assert.throws(() => validateP0dDatabaseConfig(localhostUrl), /Unapproved database endpoint/);
    assert.throws(() => validateP0dDatabaseConfig(wrongDb), /Unapproved database name/);
    assert.throws(() => validateP0dDatabaseConfig(trailingDotHost), /trailing dot/);
  });

  it('enforces SSL certificate verification and rejects insecure TLS flags', () => {
    const base = `postgresql://u:${TEST_SECRET}@${AUTHORIZED_P0D_HOST}/neondb`;
    assert.throws(() => validateP0dDatabaseConfig(base), /must explicitly specify sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=disable`), /insecure or unsupported sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=allow`), /insecure or unsupported sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=prefer`), /insecure or unsupported sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=verify-ca`), /insecure or unsupported sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=no-verify`), /insecure or unsupported sslmode/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=require&uselibpqcompat=true`), /uselibpqcompat/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=require&ssl=false`), /disallowed ssl/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=require&rejectUnauthorized=false`), /rejectUnauthorized/);
    assert.throws(() => validateP0dDatabaseConfig(`${base}?sslmode=require&sslmode=verify-full`), /conflicting sslmode/);
  });

  it('normalizes authorized URL to verify-full with SNI and bounded timeouts', () => {
    const { clientConfig, identity } = validateP0dDatabaseConfig(AUTH_URL);
    assert.equal(identity.branch, AUTHORIZED_P0D_BRANCH);
    assert.equal(identity.endpointId, AUTHORIZED_P0D_ENDPOINT_ID);
    assert.equal(identity.hostname, AUTHORIZED_P0D_HOST);
    assert.equal(identity.database, AUTHORIZED_P0D_DATABASE);
    assert.equal(identity.isPooler, false);
    assert.equal(identity.sslMode, 'verify-full');
    assert.match(String(clientConfig.connectionString), /sslmode=verify-full/);
    assert.deepEqual(clientConfig.ssl, {
      rejectUnauthorized: true,
      servername: AUTHORIZED_P0D_HOST,
    });
    assert.equal(clientConfig.connectionTimeoutMillis, P0D_CONNECTION_TIMEOUT_MS);
    assert.equal(clientConfig.query_timeout, P0D_QUERY_TIMEOUT_MS);
    assert.equal(clientConfig.statement_timeout, P0D_STATEMENT_TIMEOUT_MS);
    assert.equal(clientConfig.idle_in_transaction_session_timeout, P0D_IDLE_TX_TIMEOUT_MS);
  });

  it('redacts URIs, passwords, and sensitive query parameters', () => {
    const encoded = encodeURIComponent(TEST_SECRET);
    const leaked = `connect failed for ${AUTH_URL} pwd=${TEST_SECRET} enc=${encoded}&token=abc999`;
    const redacted = redactP0dSecrets(leaked, AUTH_URL);
    assert.ok(!redacted.includes(TEST_SECRET));
    assert.ok(!redacted.includes('abc999'));
    assert.ok(redacted.includes('[REDACTED_DATABASE_URL]'));
    assert.ok(redacted.includes('[REDACTED]'));
  });

  it('blocks write, DDL, locking, and multi-statement SQL in inspection mode', () => {
    assert.doesNotThrow(() => assertReadOnlyInspectionSql('BEGIN READ ONLY'));
    assert.doesNotThrow(() => assertReadOnlyInspectionSql('ROLLBACK'));
    assert.doesNotThrow(() => assertReadOnlyInspectionSql("SET LOCAL lock_timeout = '5000ms'"));
    assert.doesNotThrow(() => assertReadOnlyInspectionSql('SELECT COUNT(*)::bigint AS row_count FROM "public"."leads"'));

    assert.throws(() => assertReadOnlyInspectionSql('INSERT INTO leads VALUES (1)'));
    assert.throws(() => assertReadOnlyInspectionSql('UPDATE leads SET name = \'x\''));
    assert.throws(() => assertReadOnlyInspectionSql('DELETE FROM leads'));
    assert.throws(() => assertReadOnlyInspectionSql('TRUNCATE TABLE leads'));
    assert.throws(() => assertReadOnlyInspectionSql('DROP TABLE leads'));
    assert.throws(() => assertReadOnlyInspectionSql('ALTER TABLE leads ADD COLUMN x TEXT'));
    assert.throws(() => assertReadOnlyInspectionSql('CREATE TABLE foo (id INT)'));
    assert.throws(() => assertReadOnlyInspectionSql('COMMIT'));
    assert.throws(() => assertReadOnlyInspectionSql('SELECT 1; DROP TABLE leads'));
    assert.throws(() => assertReadOnlyInspectionSql('WITH d AS (DELETE FROM leads RETURNING *) SELECT * FROM d'));
    assert.throws(() => assertReadOnlyInspectionSql('SELECT * FROM leads FOR UPDATE'));
  });

  it('runs read-only inspection lifecycle, rolls back, and closes mocked client', async () => {
    const mock = makeMockClient({ publicTables: [] });
    const report = await runP0dReadOnlyInspection({
      envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
      readEnvFile: () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`,
      createClient: mock.createClient,
      logger: { log: () => {}, error: () => {} },
    });
    const state = mock.getState();
    assert.equal(state.connected, true);
    assert.equal(state.ended, true);
    assert.equal(state.executedSql[0], 'BEGIN READ ONLY');
    assert.equal(state.executedSql[state.executedSql.length - 1], 'ROLLBACK');
    assert.equal(report.cleanup.transactionStarted, true);
    assert.equal(report.cleanup.transactionRolledBack, true);
    assert.equal(report.cleanup.clientEnded, true);
    // Missing all 23 expected tables -> fails closed on schema compatibility
    assert.equal(report.schemaCompatibility.compatible, false);
    assert.equal(report.schemaCompatibility.missingTables.length, 23);
    assert.equal(report.passed, false);
  });

  it('fails closed when server reports non-read-only transaction or wrong database', async () => {
    const nonRoMock = makeMockClient({ txReadOnly: 'off' });
    await assert.rejects(
      () =>
        runP0dReadOnlyInspection({
          envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
          readEnvFile: () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`,
          createClient: nonRoMock.createClient,
          logger: { log: () => {}, error: () => {} },
        }),
      /Transaction read-only status is "off"/
    );
    assert.equal(nonRoMock.getState().ended, true);

    const wrongDbMock = makeMockClient({ databaseName: 'wrong_db' });
    await assert.rejects(
      () =>
        runP0dReadOnlyInspection({
          envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
          readEnvFile: () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`,
          createClient: wrongDbMock.createClient,
          logger: { log: () => {}, error: () => {} },
        }),
      /does not match authorized/
    );
    assert.equal(wrongDbMock.getState().ended, true);
  });

  it('detects non-empty tables by name and row count only, without fetching PII', async () => {
    const mock = makeMockClient({
      publicTables: ['leads', 'downlines'],
      rowCounts: { leads: 42, downlines: 0 },
    });
    const report = await runP0dReadOnlyInspection({
      envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
      readEnvFile: () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`,
      createClient: mock.createClient,
      logger: { log: () => {}, error: () => {} },
    });
    assert.equal(report.dataIsolation.passed, false);
    assert.deepEqual(report.dataIsolation.nonEmptyTables, [{ table: 'leads', rowCount: 42 }]);
    assert.equal(report.passed, false);
    assert.equal(mock.getState().ended, true);
    // Confirm only COUNT(*) was executed against leads — never SELECT *
    const leadsQueries = mock.getState().executedSql.filter((s) => s.includes('"public"."leads"'));
    assert.deepEqual(leadsQueries, [
      'SELECT COUNT(*)::bigint AS row_count FROM "public"."leads"',
    ]);
  });

  it('redacts secrets in thrown errors and still closes client', async () => {
    const mock = makeMockClient({
      throwOnQuery: (sql) =>
        /current_database/i.test(sql)
          ? new Error(`server rejected ${AUTH_URL} password=${TEST_SECRET}`)
          : null,
    });
    await assert.rejects(
      () =>
        runP0dReadOnlyInspection({
          envFilePath: `/tmp/${P0D_ENV_FILE_NAME}`,
          readEnvFile: () => `${P0D_ENV_VAR_NAME}=${AUTH_URL}\n`,
          createClient: mock.createClient,
          logger: { log: () => {}, error: () => {} },
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(!msg.includes(TEST_SECRET));
        assert.ok(msg.includes('[REDACTED_DATABASE_URL]'));
        return true;
      }
    );
    assert.equal(mock.getState().ended, true);
  });

  it('keeps runner and script strictly isolated from dotenv and server/db.ts', async () => {
    const runnerSrc = await fs.readFile(path.resolve(process.cwd(), 'server/p0dIntegrationRunner.ts'), 'utf8');
    const schemaSrc = await fs.readFile(path.resolve(process.cwd(), 'server/p0dSchemaExpectations.ts'), 'utf8');
    const scriptSrc = await fs.readFile(path.resolve(process.cwd(), 'scripts/p0d-integration-inspect.ts'), 'utf8');

    for (const [name, src] of [
      ['server/p0dIntegrationRunner.ts', runnerSrc],
      ['server/p0dSchemaExpectations.ts', schemaSrc],
      ['scripts/p0d-integration-inspect.ts', scriptSrc],
    ] as const) {
      assert.ok(!/(?:^|\n)\s*import\b[^;\n]*['"]dotenv(?:\/config)?['"]/.test(src), `${name} must not import dotenv`);
      assert.ok(!/(?:^|\n)\s*import\b[^;\n]*['"][^'"]*db\.ts['"]/.test(src), `${name} must not import server/db.ts`);
      assert.ok(!src.includes('process.env.DATABASE_URL'), `${name} must not read process.env.DATABASE_URL`);
      assert.ok(!src.includes('process.env.STAGING_DATABASE_URL'), `${name} must not read process.env.STAGING_DATABASE_URL`);
    }
  });
});
