import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PoolConfig } from 'pg';
import {
  extractNeonEndpointId,
  parseStagingRunnerMode,
  redactDatabaseSecrets,
  runTelegramStagingValidation,
  type StagingPoolLike,
  validateStagingDatabaseEnv,
} from '../telegramStagingRunner.ts';

const PROD_SECRET = 'ProdSuperSecretPwd_999';
const STAGING_SECRET = 'StagingSuperSecretPwd_111';
const PROD_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const PROD_DIRECT_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-branch-01.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-staging-temp-02-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;

function makeMockPool(options: {
  databaseName?: string;
  throwOnQuery?: (sql: string) => Error | null;
  pgTriggerRows?: Array<{ trigger_name: string }>;
} = {}) {
  const executedSql: string[] = [];
  let released = false;
  let ended = false;
  let capturedConfig: PoolConfig | null = null;

  const createPool = (config: PoolConfig): StagingPoolLike => {
    capturedConfig = config;
    return {
      async connect() {
        return {
          async query(text) {
            const sql = text.replace(/\s+/g, ' ').trim();
            executedSql.push(sql);
            if (options.throwOnQuery) {
              const err = options.throwOnQuery(sql);
              if (err) throw err;
            }
            if (/SELECT current_database\(\)/i.test(sql)) {
              return {
                rows: [
                  {
                    database_name: options.databaseName ?? 'neondb',
                    pg_version: 'PostgreSQL 16.4 (mock)',
                  },
                ] as never[],
                rowCount: 1,
              };
            }
            if (/FROM information_schema\.tables/i.test(sql)) {
              return { rows: [{ table_name: 'dl_telegram_accounts' }] as never[], rowCount: 1 };
            }
            if (/FROM pg_indexes/i.test(sql)) {
              return {
                rows: [{ indexname: 'uq_dl_telegram_accounts_active_user' }] as never[],
                rowCount: 1,
              };
            }
            if (/FROM pg_constraint/i.test(sql)) {
              return {
                rows: [{ conname: 'chk_dl_telegram_accounts_private_chat' }] as never[],
                rowCount: 1,
              };
            }
            if (/FROM information_schema\.triggers/i.test(sql)) {
              // Simulate PostgreSQL returning one row per event manipulation (UPDATE + DELETE)
              return {
                rows: [
                  { trigger_name: 'trg_dl_telegram_audit_immutable' },
                  { trigger_name: 'trg_dl_telegram_audit_immutable' },
                ] as never[],
                rowCount: 2,
              };
            }
            if (/FROM pg_trigger/i.test(sql)) {
              const rows = options.pgTriggerRows ?? [{ trigger_name: 'trg_dl_telegram_audit_immutable' }];
              return {
                rows: rows as never[],
                rowCount: rows.length,
              };
            }
            return { rows: [] as never[], rowCount: 0 };
          },
          release() {
            released = true;
          },
        };
      },
      async end() {
        ended = true;
      },
    };
  };

  return {
    createPool,
    executedSql,
    get released() {
      return released;
    },
    get ended() {
      return ended;
    },
    get capturedConfig() {
      return capturedConfig;
    },
  };
}

describe('Telegram staging-only database runner (mocked, no live DB)', () => {
  it('fails closed on missing, invalid, non-Neon, or unparseable database URLs without fallback', () => {
    assert.throws(
      () => validateStagingDatabaseEnv({ DATABASE_URL: PROD_URL }, 'inspect'),
      /STAGING_DATABASE_URL is missing/
    );
    assert.throws(
      () => validateStagingDatabaseEnv({ DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: 'not-a-url' }, 'inspect'),
      /not a valid URL/
    );
    assert.throws(
      () =>
        validateStagingDatabaseEnv(
          { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: 'https://ep-staging-temp-02.aws.neon.tech/neondb' },
          'inspect'
        ),
      /postgres:\/\/ or postgresql:\/\//
    );
    assert.throws(
      () =>
        validateStagingDatabaseEnv(
          { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: 'postgresql://user:pass@localhost:5432/neondb' },
          'inspect'
        ),
      /not a valid Neon endpoint/
    );
    assert.throws(
      () =>
        validateStagingDatabaseEnv(
          {
            DATABASE_URL: PROD_URL,
            STAGING_DATABASE_URL: 'postgresql://user:pass@ep-fake.aws.neon.tech.evil.com/neondb',
          },
          'inspect'
        ),
      /not a valid Neon endpoint/
    );
    assert.throws(
      () => validateStagingDatabaseEnv({ STAGING_DATABASE_URL: STAGING_URL }, 'inspect'),
      /DATABASE_URL is not set/
    );
  });

  it('rejects identical URLs, matching hostnames, pooler-vs-direct same Neon endpoint, and wrong database names', () => {
    assert.throws(
      () => validateStagingDatabaseEnv({ DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: PROD_URL }, 'inspect'),
      /identical to DATABASE_URL/
    );

    const sameHostDiffCreds = `postgresql://other:pass@ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    assert.throws(
      () =>
        validateStagingDatabaseEnv(
          { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: sameHostDiffCreds },
          'inspect'
        ),
      /hostname matches DATABASE_URL hostname/
    );

    // Same Neon branch via direct vs pooler endpoint must be rejected
    assert.deepEqual(extractNeonEndpointId('ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech'), {
      endpointId: 'ep-prod-branch-01',
      isPooler: true,
    });
    assert.deepEqual(extractNeonEndpointId('ep-prod-branch-01.ap-southeast-1.aws.neon.tech'), {
      endpointId: 'ep-prod-branch-01',
      isPooler: false,
    });
    assert.throws(
      () =>
        validateStagingDatabaseEnv(
          { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: PROD_DIRECT_URL },
          'inspect'
        ),
      /same Neon endpoint ID/
    );

    const wrongDb = `postgresql://neondb_owner:${STAGING_SECRET}@ep-staging-temp-02-pooler.ap-southeast-1.aws.neon.tech/otherdb?sslmode=require`;
    assert.throws(
      () => validateStagingDatabaseEnv({ DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: wrongDb }, 'inspect'),
      /does not match expected "neondb"/
    );
  });

  it('requires exact ALLOW_TELEGRAM_STAGING_MIGRATION=true opt-in for migrate mode only', () => {
    for (const val of [undefined, '', 'false', '1', 'yes', 'TRUE', ' true ']) {
      assert.throws(
        () =>
          validateStagingDatabaseEnv(
            {
              DATABASE_URL: PROD_URL,
              STAGING_DATABASE_URL: STAGING_URL,
              ALLOW_TELEGRAM_STAGING_MIGRATION: val,
            },
            'migrate'
          ),
        /ALLOW_TELEGRAM_STAGING_MIGRATION=true/
      );
    }

    const okInspect = validateStagingDatabaseEnv(
      { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: STAGING_URL },
      'inspect'
    );
    assert.equal(okInspect.identity.database, 'neondb');
    assert.equal(okInspect.identity.endpointId, 'ep-staging-temp-02');

    const okMigrate = validateStagingDatabaseEnv(
      {
        DATABASE_URL: PROD_URL,
        STAGING_DATABASE_URL: STAGING_URL,
        ALLOW_TELEGRAM_STAGING_MIGRATION: 'true',
      },
      'migrate'
    );
    assert.equal(okMigrate.identity.mode, 'migrate');
  });

  it('runs inspect mode read-only with dedicated staging TLS pool and leaves DATABASE_URL untouched', async () => {
    const prevDbUrl = process.env.DATABASE_URL;
    const mock = makeMockPool();
    const logs: string[] = [];
    const env = { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: STAGING_URL };

    const result = await runTelegramStagingValidation('inspect', env, {
      createPool: mock.createPool,
      logger: {
        log: (msg) => logs.push(String(msg)),
        error: (msg) => logs.push(String(msg)),
      },
      applyMigration: async () => {
        throw new Error('Migration must NEVER run in inspect mode');
      },
    });

    assert.equal(process.env.DATABASE_URL, prevDbUrl);
    assert.equal(result.mode, 'inspect');
    assert.equal(result.databaseName, 'neondb');
    assert.ok(mock.released);
    assert.ok(mock.ended);
    assert.ok(mock.capturedConfig);
    assert.ok(String(mock.capturedConfig.connectionString).includes('ep-staging-temp-02-pooler'));
    assert.ok(String(mock.capturedConfig.connectionString).includes('sslmode=verify-full'));
    assert.deepEqual(mock.capturedConfig.ssl, { rejectUnauthorized: true });

    // Confirm zero DDL or write statements were issued
    assert.ok(
      mock.executedSql.every((s) => !/\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|BEGIN|COMMIT)\b/i.test(s))
    );

    // Confirm zero credentials in logs or result
    const combined = JSON.stringify({ result, logs });
    assert.equal(combined.includes(PROD_SECRET), false);
    assert.equal(combined.includes(STAGING_SECRET), false);
    assert.equal(combined.includes(PROD_URL), false);
    assert.equal(combined.includes(STAGING_URL), false);
  });

  it('runs migrate mode transactionally on staging pool only, rolls back on failure, and redacts credentials', async () => {
    const mock = makeMockPool();
    const logs: string[] = [];
    let migrationCalls = 0;

    const ok = await runTelegramStagingValidation(
      'migrate',
      {
        DATABASE_URL: PROD_URL,
        STAGING_DATABASE_URL: STAGING_URL,
        ALLOW_TELEGRAM_STAGING_MIGRATION: 'true',
      },
      {
        createPool: mock.createPool,
        logger: {
          log: (msg) => logs.push(String(msg)),
          error: (msg) => logs.push(String(msg)),
        },
        applyMigration: async (client) => {
          migrationCalls += 1;
          await client.query('SELECT 1 /* shared migration placeholder */');
        },
      }
    );

    assert.equal(ok.mode, 'migrate');
    assert.equal(migrationCalls, 1);
    assert.ok(mock.executedSql.includes('BEGIN'));
    assert.ok(mock.executedSql.includes('COMMIT'));
    assert.ok(mock.released && mock.ended);
    assert.ok(String(mock.capturedConfig?.connectionString).includes('ep-staging-temp-02-pooler'));
    assert.equal(JSON.stringify({ ok, logs }).includes(STAGING_SECRET), false);

    // Failure inside migration triggers ROLLBACK and redacts leaked URL/password in error message
    const failMock = makeMockPool();
    await assert.rejects(
      () =>
        runTelegramStagingValidation(
          'migrate',
          {
            DATABASE_URL: PROD_URL,
            STAGING_DATABASE_URL: STAGING_URL,
            ALLOW_TELEGRAM_STAGING_MIGRATION: 'true',
          },
          {
            createPool: failMock.createPool,
            logger: { log: () => {}, error: () => {} },
            applyMigration: async () => {
              throw new Error(`boom connecting to ${STAGING_URL} with pwd ${STAGING_SECRET}`);
            },
          }
        ),
      (err: Error) => {
        assert.equal(err.message.includes(STAGING_SECRET), false);
        assert.equal(err.message.includes(STAGING_URL), false);
        assert.match(err.message, /REDACTED/);
        return true;
      }
    );
    assert.ok(failMock.executedSql.includes('ROLLBACK'));
    assert.ok(failMock.released && failMock.ended);

    // Also verifies CLI mode parsing and redaction helper directly
    assert.equal(parseStagingRunnerMode(['--mode=inspect']), 'inspect');
    assert.equal(parseStagingRunnerMode(['--mode=migrate']), 'migrate');
    assert.throws(() => parseStagingRunnerMode([]), /Explicit mode required/);
    assert.throws(() => parseStagingRunnerMode(['--mode=prod']), /Explicit mode required/);
    assert.equal(
      redactDatabaseSecrets(`err=${PROD_URL}`, { DATABASE_URL: PROD_URL }).includes(PROD_SECRET),
      false
    );

    // Verify package.json preserves db:migrate:telegram and adds staging commands
    const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    assert.equal(pkg.scripts['db:migrate:telegram'], 'tsx scripts/migrate-telegram-phase3-stage1.ts');
    assert.equal(
      pkg.scripts['db:telegram:staging:inspect'],
      'tsx scripts/validate-telegram-staging.ts --mode=inspect'
    );
    assert.equal(pkg.scripts['db:telegram:staging:migrate'], 'tsx scripts/validate-telegram-staging.ts --mode=migrate');
  });

  it('queries pg_trigger (excluding internal triggers) instead of information_schema.triggers to avoid duplicating multi-event triggers', async () => {
    const singleTriggerMock = makeMockPool();
    const env = { DATABASE_URL: PROD_URL, STAGING_DATABASE_URL: STAGING_URL };

    const singleResult = await runTelegramStagingValidation('inspect', env, {
      createPool: singleTriggerMock.createPool,
      logger: { log: () => {}, error: () => {} },
    });

    assert.equal(singleResult.mode, 'inspect');
    assert.deepEqual(singleResult.triggers, ['trg_dl_telegram_audit_immutable']);

    const triggerQuery = singleTriggerMock.executedSql.find((s) => /FROM pg_trigger/i.test(s));
    assert.ok(triggerQuery, 'Expected inspect mode to query pg_trigger');
    assert.match(triggerQuery, /NOT tg\.tgisinternal/i);
    assert.match(triggerQuery, /JOIN pg_class/i);
    assert.match(triggerQuery, /JOIN pg_namespace/i);
    assert.equal(
      singleTriggerMock.executedSql.some((s) => /information_schema\.triggers/i.test(s)),
      false,
      'Must not query information_schema.triggers (emits one row per UPDATE/DELETE event)'
    );

    // Confirm genuine duplicate pg_trigger rows are still surfaced rather than masked by DISTINCT
    const dupTriggerMock = makeMockPool({
      pgTriggerRows: [
        { trigger_name: 'trg_dl_telegram_audit_immutable' },
        { trigger_name: 'trg_dl_telegram_audit_immutable' },
      ],
    });
    const dupResult = await runTelegramStagingValidation('inspect', env, {
      createPool: dupTriggerMock.createPool,
      logger: { log: () => {}, error: () => {} },
    });
    assert.equal(dupResult.mode, 'inspect');
    assert.deepEqual(dupResult.triggers, [
      'trg_dl_telegram_audit_immutable',
      'trg_dl_telegram_audit_immutable',
    ]);
  });
});
