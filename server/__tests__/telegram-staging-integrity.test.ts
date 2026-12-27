import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ClientConfig } from 'pg';
import { TELEGRAM_STAGE1_TABLE_NAMES } from '../telegramMigration.ts';
import {
  buildDirectStagingClientConfig,
  buildSyntheticDownlineFixture,
  formatIntegrityReport,
  RATE_LIMIT_KEY_PREFIX,
  redactIntegritySecrets,
  REQUIRED_AUDIT_FUNCTION_NAME,
  REQUIRED_AUDIT_TRIGGER_NAME,
  REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME,
  runTelegramStagingIntegritySuite,
  STAGING_INTEGRITY_OPT_IN_ENV,
  type StagingClientLike,
  validateAndNormalizeStagingTlsUrl,
  validateStagingIntegrityEnv,
} from '../telegramStagingIntegrity.ts';
import { deriveRateLimitAdvisoryLockKey } from '../telegramVerification.ts';

const PROD_SECRET = 'ProdSecretPass_XYZ999';
const STAGING_SECRET = 'StagingSecretPass_ABC111';
const BOT_TOKEN = '999999999:AAFakeTestBotTokenValueForRedaction';

const PROD_POOLED_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-main-01-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const PROD_DIRECT_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-main-01.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_POOLED_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_DIRECT_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;

const VALID_ENV: Record<string, string> = {
  DATABASE_URL: PROD_POOLED_URL,
  STAGING_DATABASE_URL: STAGING_DIRECT_URL,
  PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-prod-main-01',
  EXPECTED_STAGING_ENDPOINT_ID: 'ep-stg-branch-02',
  [STAGING_INTEGRITY_OPT_IN_ENV]: 'true',
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
};

interface MockDbBehavior {
  databaseName?: string;
  tables?: readonly string[];
  triggers?: Array<{
    trigger_name: string;
    enabled_state: string;
    tgtype_mask: number;
    function_schema: string;
    function_name: string;
  }>;
  auditFkRows?: Array<{ confdeltype: string; ref_table: string }>;
  privateChatConstraints?: Array<{ conname: string }>;
  attemptsColumns?: string[];
  hasAdvisoryLockFn?: boolean;
  downlinesColumns?: Array<{
    column_name: string;
    is_nullable: string;
    column_default: string | null;
    is_identity: string;
  }>;
  downlinesCheckConstraints?: Array<{ conname: string }>;
  downlinesTriggers?: Array<{ tgname: string }>;
  /** Override whether Test A lock probe returns 55P03 or succeeds erroneously */
  allowConcurrentLock?: boolean;
  /** Override whether B1 DELETE fails properly or succeeds erroneously */
  allowAuditDelete?: boolean;
  /** Fail connect() on client index (0 = A, 1 = B) */
  failConnectOnClientIndex?: number;
  /** Override B4 post-delete downline_id */
  postDeleteDownlineId?: number | null;
  /** Override C1 mismatch rejection */
  allowMismatchedPrivateChat?: boolean;
  /** Fail cleanup DELETE on specific client indices (0=A, 1=B, 2=fallback) */
  failCleanupOnClientIndices?: number[];
  /** Override current_database() on specific client index (e.g. 2=fallback identity mismatch) */
  databaseNameByClientIndex?: Record<number, string>;
  /** Hang client.end() on specific client index to test bounded teardown + destroy() */
  hangEndOnClientIndices?: number[];
  /** Hang a full ROLLBACK on specific client indices to test bounded rollback teardown. */
  hangRollbackOnClientIndices?: number[];
  /** Hang 5th synthetic attempt INSERT on clientA to verify no cleanup race */
  hangAttemptInsertNumber?: number;
}

interface RecordedClient {
  label: string;
  config: ClientConfig;
  connected: boolean;
  ended: boolean;
  destroyed: boolean;
  queries: Array<{ sql: string; params: unknown[] }>;
}

function makePgError(code: string, message: string, constraint?: string): Error & {
  code: string;
  constraint?: string;
} {
  const err = new Error(message) as Error & { code: string; constraint?: string };
  err.code = code;
  if (constraint) err.constraint = constraint;
  return err;
}

function createMockStagingCluster(behavior: MockDbBehavior = {}) {
  const clients: RecordedClient[] = [];
  let lockHolder: string | null = null;
  const lockWaiters: Array<{ key: string; resolve: () => void }> = [];
  let nextDownlineId = 500;
  let nextAuditId = 800;
  let nextAccountId = 900;
  let nextAttemptId = 1000;
  let attemptInsertCount = 0;
  const returnedAttemptIds: number[] = [];

  // Committed state + per-client staged counts/deletes for realistic READ COMMITTED semantics
  const committedAttempts = new Map<string, { id: number; rateKey: string; userId: string; attemptedAtMs: number }>();
  const downlineExistsByTx = new WeakMap<RecordedClient, Set<number>>();
  const auditRowsByTx = new WeakMap<RecordedClient, Map<number, { downline_id: number | null }>>();

  const createClient = (config: ClientConfig): StagingClientLike => {
    const idx = clients.length;
    const rec: RecordedClient = {
      label: idx === 0 ? 'A' : idx === 1 ? 'B' : `FB${idx}`,
      config,
      connected: false,
      ended: false,
      destroyed: false,
      queries: [],
    };
    clients.push(rec);

    let inTx = false;
    let lockTimeoutMs = 5_000;
    let heldLockKey: string | null = null;
    let stagedAttempts: Array<{ id: number; rateKey: string; userId: string; attemptedAtMs: number }> = [];
    const savepointStack: Array<{ name: string; lockTimeoutMs: number }> = [];

    const releaseHeldLock = () => {
      if (!heldLockKey) return;
      if (lockHolder === `${rec.label}:${heldLockKey}`) {
        lockHolder = null;
        const waiters = lockWaiters.splice(0, lockWaiters.length);
        for (const w of waiters) {
          w.resolve();
        }
      }
      heldLockKey = null;
    };

    return {
      async connect() {
        if (behavior.failConnectOnClientIndex === idx) {
          throw new Error(`connect failed for ${STAGING_DIRECT_URL} pwd=${STAGING_SECRET}`);
        }
        rec.connected = true;
      },
      async end() {
        if (behavior.hangEndOnClientIndices?.includes(idx)) {
          await new Promise<void>(() => {
            // intentionally never resolves to test bounded teardown
          });
        }
        rec.ended = true;
        releaseHeldLock();
      },
      destroy() {
        rec.destroyed = true;
        rec.ended = true;
        releaseHeldLock();
      },
      async query(text, params = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        rec.queries.push({ sql, params });

        if (/^BEGIN/i.test(sql)) {
          inTx = true;
          stagedAttempts = [];
          downlineExistsByTx.set(rec, new Set());
          auditRowsByTx.set(rec, new Map());
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^COMMIT/i.test(sql)) {
          inTx = false;
          for (const a of stagedAttempts) {
            committedAttempts.set(String(a.id), a);
          }
          stagedAttempts = [];
          savepointStack.length = 0;
          releaseHeldLock();
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^ROLLBACK TO SAVEPOINT (\w+)/i.test(sql)) {
          const spName = sql.match(/^ROLLBACK TO SAVEPOINT (\w+)/i)?.[1] || '';
          while (savepointStack.length > 0) {
            const top = savepointStack.pop()!;
            lockTimeoutMs = top.lockTimeoutMs;
            if (top.name === spName) break;
          }
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(sql) && behavior.hangRollbackOnClientIndices?.includes(idx)) {
          await new Promise<void>(() => {
            // intentionally hang to test bounded rollback teardown
          });
        }
        if (/^SAVEPOINT (\w+)/i.test(sql)) {
          const spName = sql.match(/^SAVEPOINT (\w+)/i)?.[1] || '';
          savepointStack.push({ name: spName, lockTimeoutMs });
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^ROLLBACK/i.test(sql)) {
          inTx = false;
          stagedAttempts = [];
          savepointStack.length = 0;
          releaseHeldLock();
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^SET LOCAL lock_timeout = '(\d+)ms'/i.test(sql)) {
          lockTimeoutMs = Number(sql.match(/(\d+)ms/i)?.[1] || 5000);
          return { rows: [] as never[], rowCount: 0 };
        }
        if (/^SET LOCAL statement_timeout/i.test(sql)) {
          return { rows: [] as never[], rowCount: 0 };
        }

        // Preflight queries
        if (/SELECT current_database\(\)/i.test(sql)) {
          const overrideDb = behavior.databaseNameByClientIndex?.[idx];
          return {
            rows: [
              {
                database_name: overrideDb ?? behavior.databaseName ?? 'neondb',
                pg_version: 'PostgreSQL 18.7 (mock)',
                server_addr: null,
              },
            ] as never[],
            rowCount: 1,
          };
        }
        if (/FROM information_schema\.tables/i.test(sql)) {
          const names = behavior.tables ?? TELEGRAM_STAGE1_TABLE_NAMES;
          return {
            rows: names.map((table_name) => ({ table_name })) as never[],
            rowCount: names.length,
          };
        }
        if (/FROM pg_trigger tg/i.test(sql) && /dl_telegram_audit_events/i.test(sql)) {
          const rows = behavior.triggers ?? [
            {
              trigger_name: REQUIRED_AUDIT_TRIGGER_NAME,
              enabled_state: 'O',
              tgtype_mask: 27,
              function_schema: 'public',
              function_name: REQUIRED_AUDIT_FUNCTION_NAME,
            },
          ];
          return { rows: rows as never[], rowCount: rows.length };
        }
        if (/c\.confdeltype::text AS confdeltype/i.test(sql)) {
          const rows = behavior.auditFkRows ?? [{ confdeltype: 'n', ref_table: 'downlines' }];
          return { rows: rows as never[], rowCount: rows.length };
        }
        if (/t\.relname = 'dl_telegram_accounts'/i.test(sql) && /c\.contype = 'c'/i.test(sql)) {
          const rows = behavior.privateChatConstraints ?? [
            { conname: REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME },
          ];
          return { rows: rows as never[], rowCount: rows.length };
        }
        if (/table_name = 'dl_telegram_verification_attempts'/i.test(sql)) {
          const cols = behavior.attemptsColumns ?? [
            'id',
            'rate_key',
            'telegram_user_id',
            'telegram_chat_id',
            'success',
            'attempted_at',
          ];
          return {
            rows: cols.map((column_name) => ({ column_name })) as never[],
            rowCount: cols.length,
          };
        }
        if (/p\.proname = 'pg_advisory_xact_lock'/i.test(sql)) {
          const found = behavior.hasAdvisoryLockFn ?? true;
          return {
            rows: (found ? [{ proname: 'pg_advisory_xact_lock' }] : []) as never[],
            rowCount: found ? 1 : 0,
          };
        }
        if (/table_name = 'downlines'/i.test(sql) && /FROM information_schema\.columns/i.test(sql)) {
          const rows = behavior.downlinesColumns ?? [
            {
              column_name: 'id',
              is_nullable: 'NO',
              column_default: "nextval('downlines_id_seq'::regclass)",
              is_identity: 'NO',
            },
            { column_name: 'slot_number', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
            { column_name: 'sponsor_code', is_nullable: 'YES', column_default: null, is_identity: 'NO' },
            { column_name: 'member_name', is_nullable: 'NO', column_default: "''::text", is_identity: 'NO' },
            { column_name: 'is_active', is_nullable: 'NO', column_default: 'true', is_identity: 'NO' },
            { column_name: 'updated_at', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
          ];
          return { rows: rows as never[], rowCount: rows.length };
        }
        if (/t\.relname = 'downlines'/i.test(sql) && /c\.contype = 'c'/i.test(sql)) {
          const rows = behavior.downlinesCheckConstraints ?? [];
          return { rows: rows as never[], rowCount: rows.length };
        }
        if (/t\.relname = 'downlines'/i.test(sql) && /FROM pg_trigger tg/i.test(sql)) {
          const rows = behavior.downlinesTriggers ?? [];
          return { rows: rows as never[], rowCount: rows.length };
        }

        // Test A advisory lock & verification attempts
        if (/^SELECT pg_advisory_xact_lock\(\$1::bigint\)/i.test(sql)) {
          const key = String(params[0]);
          if (
            !behavior.allowConcurrentLock &&
            lockHolder &&
            lockHolder !== `${rec.label}:${key}` &&
            lockHolder.endsWith(`:${key}`)
          ) {
            if (lockTimeoutMs <= 500) {
              throw makePgError('55P03', 'canceling statement due to lock timeout');
            }
            await new Promise<void>((resolve) => {
              lockWaiters.push({ key, resolve });
            });
          }
          if (inTx) {
            lockHolder = `${rec.label}:${key}`;
            heldLockKey = key;
          }
          return { rows: [{ pg_advisory_xact_lock: '' }] as never[], rowCount: 1 };
        }
        if (/^INSERT INTO dl_telegram_verification_attempts/i.test(sql)) {
          attemptInsertCount += 1;
          if (behavior.hangAttemptInsertNumber === attemptInsertCount) {
            await new Promise<void>(() => {
              // intentionally hang to simulate unresolved write timing out in JS
            });
          }
          const id = nextAttemptId++;
          returnedAttemptIds.push(id);
          const row = {
            id,
            rateKey: String(params[0]),
            userId: String(params[1]),
            attemptedAtMs: Date.parse(String(params[3])),
          };
          if (inTx) stagedAttempts.push(row);
          else committedAttempts.set(String(id), row);
          return { rows: [{ id }] as never[], rowCount: 1 };
        }
        if (/^SELECT COUNT\(\*\)::text AS attempt_count FROM dl_telegram_verification_attempts/i.test(sql)) {
          const rateKey = String(params[0]);
          const windowStartMs = Date.parse(String(params[1]));
          let count = 0;
          for (const a of committedAttempts.values()) {
            if (a.rateKey === rateKey && a.attemptedAtMs >= windowStartMs) count += 1;
          }
          for (const a of stagedAttempts) {
            if (a.rateKey === rateKey && a.attemptedAtMs >= windowStartMs) count += 1;
          }
          return { rows: [{ attempt_count: String(count) }] as never[], rowCount: 1 };
        }
        if (/^DELETE FROM dl_telegram_verification_attempts WHERE id = ANY/i.test(sql)) {
          if (behavior.failCleanupOnClientIndices?.includes(idx)) {
            throw makePgError('57P01', `simulated cleanup failure on client ${rec.label}`);
          }
          const ids = new Set((params[0] as number[]).map(String));
          const rateKey = String(params[1]);
          const userId = String(params[2]);
          let deleted = 0;
          for (const [k, v] of committedAttempts.entries()) {
            if (ids.has(k) && v.rateKey === rateKey && v.userId === userId) {
              committedAttempts.delete(k);
              deleted += 1;
            }
          }
          return { rows: [] as never[], rowCount: deleted };
        }

        // Test B downlines + audit immutability
        if (/^INSERT INTO downlines/i.test(sql)) {
          const id = nextDownlineId++;
          downlineExistsByTx.get(rec)?.add(id);
          return { rows: [{ id }] as never[], rowCount: 1 };
        }
        if (/^INSERT INTO dl_telegram_audit_events/i.test(sql)) {
          const id = nextAuditId++;
          auditRowsByTx.get(rec)?.set(id, { downline_id: Number(params[0]) });
          return { rows: [{ id }] as never[], rowCount: 1 };
        }
        if (/^DELETE FROM dl_telegram_audit_events WHERE id = \$1/i.test(sql)) {
          if (behavior.allowAuditDelete) return { rows: [] as never[], rowCount: 1 };
          throw makePgError('P0001', 'dl_telegram_audit_events is append-only; DELETE is forbidden');
        }
        if (/^UPDATE dl_telegram_audit_events SET reason_code/i.test(sql)) {
          throw makePgError(
            'P0001',
            'dl_telegram_audit_events is append-only; immutable columns cannot be modified'
          );
        }
        if (/^UPDATE dl_telegram_audit_events SET downline_id = NULL/i.test(sql)) {
          throw makePgError(
            'P0001',
            'dl_telegram_audit_events is append-only; downline_id cannot be modified while parent exists'
          );
        }
        if (/^DELETE FROM downlines WHERE id = \$1/i.test(sql)) {
          const dlId = Number(params[0]);
          downlineExistsByTx.get(rec)?.delete(dlId);
          const audits = auditRowsByTx.get(rec);
          if (audits) {
            for (const row of audits.values()) {
              if (row.downline_id === dlId) {
                row.downline_id =
                  behavior.postDeleteDownlineId !== undefined ? behavior.postDeleteDownlineId : null;
              }
            }
          }
          return { rows: [] as never[], rowCount: 1 };
        }
        if (/^SELECT id, downline_id FROM dl_telegram_audit_events WHERE id = \$1/i.test(sql)) {
          const id = Number(params[0]);
          const row = auditRowsByTx.get(rec)?.get(id);
          return {
            rows: (row ? [{ id, downline_id: row.downline_id }] : []) as never[],
            rowCount: row ? 1 : 0,
          };
        }

        // Test C private-chat CHECK constraint
        if (/^INSERT INTO dl_telegram_accounts/i.test(sql)) {
          const uid = String(params[1]);
          const cid = /VALUES\s*\(\$1,\s*\$2,\s*\$2/i.test(sql) ? uid : String(params[2]);
          const isUnbound = /'unbound'/i.test(sql);
          if (!isUnbound && uid !== cid && !behavior.allowMismatchedPrivateChat) {
            throw makePgError(
              '23514',
              `new row for relation "dl_telegram_accounts" violates check constraint "${REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME}"`,
              REQUIRED_PRIVATE_CHAT_CONSTRAINT_NAME
            );
          }
          const id = nextAccountId++;
          return { rows: [{ id }] as never[], rowCount: 1 };
        }

        throw new Error(`Unexpected SQL in integrity runner mock: ${sql}`);
      },
    };
  };

  return { createClient, clients, committedAttempts, returnedAttemptIds };
}

function assertNarrowCleanupQueries(cluster: ReturnType<typeof createMockStagingCluster>) {
  const cleanupQueries = cluster.clients.flatMap((client) =>
    client.queries.filter((query) => /^DELETE FROM dl_telegram_verification_attempts/i.test(query.sql))
  );
  assert.ok(cleanupQueries.length > 0, 'Expected cleanup to be attempted');
  for (const query of cleanupQueries) {
    assert.match(
      query.sql,
      /^DELETE FROM dl_telegram_verification_attempts WHERE id = ANY\(\$1::int\[\]\) AND rate_key = \$2 AND telegram_user_id = \$3::bigint$/i
    );
    assert.deepEqual(query.params[0], cluster.returnedAttemptIds);
    assert.equal(query.params[1], `${RATE_LIMIT_KEY_PREFIX}${String(query.params[2])}`);
  }
}

describe('Telegram staging integrity test runner (mocked, no live DB)', () => {
  it('fails closed on missing STAGING_DATABASE_URL, missing/invalid opt-in, collisions, pooled URLs, and wrong DB name', () => {
    assert.throws(
      () => validateStagingIntegrityEnv({ ...VALID_ENV, STAGING_DATABASE_URL: undefined }),
      /STAGING_DATABASE_URL is missing/
    );
    assert.throws(
      () => validateStagingIntegrityEnv({ ...VALID_ENV, DATABASE_URL: undefined }),
      /DATABASE_URL is not set/
    );

    for (const badApproval of [undefined, '', 'false', '1', 'yes', 'TRUE', ' true ']) {
      assert.throws(
        () =>
          validateStagingIntegrityEnv({
            ...VALID_ENV,
            [STAGING_INTEGRITY_OPT_IN_ENV]: badApproval,
          }),
        /ALLOW_TELEGRAM_STAGING_INTEGRITY_TESTS=true/
      );
    }

    assert.throws(
      () =>
        validateStagingIntegrityEnv({
          ...VALID_ENV,
          PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-other-pinned-99',
          EXPECTED_STAGING_ENDPOINT_ID: 'ep-prod-main-01',
          DATABASE_URL: PROD_DIRECT_URL,
          STAGING_DATABASE_URL: PROD_DIRECT_URL,
        }),
      /identical to DATABASE_URL/
    );

    // Same Neon endpoint across pooled vs direct host variants must be rejected
    assert.throws(
      () =>
        validateStagingIntegrityEnv({
          ...VALID_ENV,
          PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-other-pinned-99',
          EXPECTED_STAGING_ENDPOINT_ID: 'ep-prod-main-01',
          DATABASE_URL: PROD_POOLED_URL,
          STAGING_DATABASE_URL: PROD_DIRECT_URL,
        }),
      /same Neon endpoint ID/
    );

    // Pinned production endpoint rejects staging even when DATABASE_URL points elsewhere
    assert.throws(
      () =>
        validateStagingIntegrityEnv({
          ...VALID_ENV,
          DATABASE_URL: `postgresql://neondb_owner:${PROD_SECRET}@ep-other-pinned-99.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`,
          STAGING_DATABASE_URL: PROD_DIRECT_URL,
        }),
      /pinned production Neon endpoint ID/
    );

    // Pooled staging URL must be rejected for concurrency tests
    assert.throws(
      () =>
        validateStagingIntegrityEnv({
          ...VALID_ENV,
          STAGING_DATABASE_URL: STAGING_POOLED_URL,
        }),
      /direct \(non-pooled\) Neon connection/
    );

    // Wrong database name rejected
    const wrongDbUrl = `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/otherdb?sslmode=require`;
    assert.throws(
      () =>
        validateStagingIntegrityEnv({
          ...VALID_ENV,
          STAGING_DATABASE_URL: wrongDbUrl,
        }),
      /does not match expected "neondb"/
    );

    const ok = validateStagingIntegrityEnv(VALID_ENV);
    assert.equal(ok.identity.isPooler, false);
    assert.equal(ok.identity.database, 'neondb');

    const cfg = buildDirectStagingClientConfig(ok.stagingConnectionString);
    assert.equal(cfg.host, 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech');
    assert.equal(cfg.database, 'neondb');
    assert.equal(cfg.connectionString, undefined);
    assert.deepEqual(cfg.ssl, {
      rejectUnauthorized: true,
      servername: 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech',
    });
    assert.ok((cfg.connectionTimeoutMillis ?? 0) > 0);
  });

  it('rejects wrong connected database identity and missing/invalid schema objects during preflight, always closing clients', async () => {
    const cases: Array<{ name: string; behavior: MockDbBehavior; expected: RegExp }> = [
      {
        name: 'wrong current_database()',
        behavior: { databaseName: 'postgres' },
        expected: /does not match expected "neondb"/,
      },
      {
        name: 'missing Telegram table',
        behavior: { tables: ['dl_telegram_accounts', 'dl_telegram_audit_events'] },
        expected: /Missing required Telegram tables/,
      },
      {
        name: 'duplicate audit trigger',
        behavior: {
          triggers: [
            {
              trigger_name: REQUIRED_AUDIT_TRIGGER_NAME,
              enabled_state: 'O',
              tgtype_mask: 27,
              function_schema: 'public',
              function_name: REQUIRED_AUDIT_FUNCTION_NAME,
            },
            {
              trigger_name: REQUIRED_AUDIT_TRIGGER_NAME,
              enabled_state: 'O',
              tgtype_mask: 27,
              function_schema: 'public',
              function_name: REQUIRED_AUDIT_FUNCTION_NAME,
            },
          ],
        },
        expected: /Expected exactly 1 non-internal trigger/,
      },
      {
        name: 'wrong trigger definition',
        behavior: {
          triggers: [
            {
              trigger_name: REQUIRED_AUDIT_TRIGGER_NAME,
              enabled_state: 'D',
              tgtype_mask: 27,
              function_schema: 'public',
              function_name: REQUIRED_AUDIT_FUNCTION_NAME,
            },
          ],
        },
        expected: /does not match expected Stage 1\.2 definition/,
      },
      {
        name: 'missing private-chat check constraint',
        behavior: { privateChatConstraints: [] },
        expected: /chk_dl_telegram_accounts_private_chat/,
      },
      {
        name: 'missing ON DELETE SET NULL FK',
        behavior: { auditFkRows: [{ confdeltype: 'c', ref_table: 'downlines' }] },
        expected: /ON DELETE SET NULL/,
      },
      {
        name: 'missing verification attempts column',
        behavior: { attemptsColumns: ['id', 'rate_key'] },
        expected: /Missing required columns on dl_telegram_verification_attempts/,
      },
      {
        name: 'missing pg_advisory_xact_lock function',
        behavior: { hasAdvisoryLockFn: false },
        expected: /pg_advisory_xact_lock/,
      },
      {
        name: 'unexpected NOT NULL column on downlines',
        behavior: {
          downlinesColumns: [
            {
              column_name: 'id',
              is_nullable: 'NO',
              column_default: "nextval('downlines_id_seq'::regclass)",
              is_identity: 'NO',
            },
            { column_name: 'slot_number', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
            { column_name: 'sponsor_code', is_nullable: 'YES', column_default: null, is_identity: 'NO' },
            { column_name: 'member_name', is_nullable: 'NO', column_default: "''::text", is_identity: 'NO' },
            { column_name: 'is_active', is_nullable: 'NO', column_default: 'true', is_identity: 'NO' },
            { column_name: 'updated_at', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
            { column_name: 'mystery_required_col', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
          ],
        },
        expected: /mystery_required_col/,
      },
      {
        name: 'unexpected CHECK constraint on downlines',
        behavior: { downlinesCheckConstraints: [{ conname: 'downlines_slot_pos_chk' }] },
        expected: /unexpected CHECK constraints/,
      },
      {
        name: 'unexpected trigger on downlines',
        behavior: { downlinesTriggers: [{ tgname: 'trg_downlines_side_effect' }] },
        expected: /unexpected non-internal triggers/,
      },
    ];

    for (const tc of cases) {
      const cluster = createMockStagingCluster(tc.behavior);
      await assert.rejects(
        () =>
          runTelegramStagingIntegritySuite(VALID_ENV, {
            createClient: cluster.createClient,
            logger: { log: () => {}, error: () => {} },
            lockProbeTimeoutMs: 50,
            lockWaitTimeoutMs: 1000,
            operationTimeoutMs: 2000,
          }),
        tc.expected,
        `Preflight case failed: ${tc.name}`
      );
      assert.ok(cluster.clients.length >= 1);
      assert.ok(
        cluster.clients.every((c) => c.ended),
        `Expected all clients closed for case: ${tc.name}`
      );
      assert.ok(
        cluster.clients[0].queries.some((q) => /^BEGIN READ ONLY/i.test(q.sql)),
        'Preflight must use BEGIN READ ONLY'
      );
      assert.ok(
        cluster.clients[0].queries.some((q) => /^ROLLBACK/i.test(q.sql)),
        'Preflight must roll back read-only transaction'
      );
    }
  });

  it('runs all 9 integrity checks (plus preflight) using two direct staging clients, real advisory lock key derivation, rollbacks, and targeted cleanup', async () => {
    const prevProdUrl = process.env.DATABASE_URL;
    const cluster = createMockStagingCluster();
    const logs: string[] = [];

    const report = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: cluster.createClient,
      logger: {
        log: (msg) => logs.push(String(msg)),
        error: (msg) => logs.push(String(msg)),
      },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 2000,
      operationTimeoutMs: 3000,
    });

    assert.equal(process.env.DATABASE_URL, prevProdUrl);
    assert.equal(report.preflightPassed, true);
    assert.equal(report.passed, true, JSON.stringify(report.checks));
    assert.equal(report.checks.length, 9);
    assert.ok(report.checks.every((c) => c.passed));

    // Must open exactly 2 independent direct clients pointing at staging only
    assert.equal(cluster.clients.length, 2);
    assert.ok(cluster.clients.every((c) => c.connected && c.ended));
    assert.ok(
      cluster.clients.every((c) => c.config.host === 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech')
    );
    assert.ok(cluster.clients.every((c) => c.config.host !== 'ep-prod-main-01.ap-southeast-1.aws.neon.tech'));

    // Must use exact application advisory lock key derived from synthetic user ID
    const insertAttemptQuery = cluster.clients[0].queries.find((q) =>
      /^INSERT INTO dl_telegram_verification_attempts/i.test(q.sql)
    );
    assert.ok(insertAttemptQuery);
    const rateKey = String(insertAttemptQuery.params[0]);
    const syntheticUserId = String(insertAttemptQuery.params[1]);
    assert.equal(rateKey, `${RATE_LIMIT_KEY_PREFIX}${syntheticUserId}`);
    const expectedLockKey = deriveRateLimitAdvisoryLockKey(syntheticUserId);
    const lockQueriesA = cluster.clients[0].queries.filter((q) =>
      /pg_advisory_xact_lock\(\$1::bigint\)/i.test(q.sql)
    );
    const lockQueriesB = cluster.clients[1].queries.filter((q) =>
      /pg_advisory_xact_lock\(\$1::bigint\)/i.test(q.sql)
    );
    assert.ok(lockQueriesA.length >= 1 && lockQueriesA[0].params[0] === expectedLockKey);
    assert.ok(lockQueriesB.length >= 2 && lockQueriesB[0].params[0] === expectedLockKey);

    // Synthetic attempts must be cleaned up with targeted ID + rate_key + user_id DELETE only
    assert.equal(cluster.committedAttempts.size, 0);
    const cleanupDeletes = cluster.clients[0].queries.filter((q) =>
      /^DELETE FROM dl_telegram_verification_attempts/i.test(q.sql)
    );
    assert.equal(cleanupDeletes.length, 1);
    assert.match(cleanupDeletes[0].sql, /WHERE id = ANY\(\$1::int\[\]\)/i);
    assertNarrowCleanupQueries(cluster);

    // Zero DDL, TRUNCATE, CASCADE, or secret leakage anywhere
    const allSql = cluster.clients.flatMap((c) => c.queries.map((q) => q.sql)).join('\n');
    assert.equal(/\b(CREATE|ALTER|DROP|TRUNCATE|CASCADE)\b/i.test(allSql), false);

    const combinedOutput = JSON.stringify({ report, logs });
    assert.equal(combinedOutput.includes(PROD_SECRET), false);
    assert.equal(combinedOutput.includes(STAGING_SECRET), false);
    assert.equal(combinedOutput.includes(BOT_TOKEN), false);
    assert.equal(combinedOutput.includes(STAGING_DIRECT_URL), false);
    assert.equal(combinedOutput.includes(PROD_POOLED_URL), false);

    // Check expected report formatting
    const formatted = formatIntegrityReport(report);
    assert.ok(formatted.includes('PostgreSQL staging preflight: PASS'));
    assert.ok(formatted.includes('Advisory lock serialization: PASS'));
    assert.ok(formatted.includes('Rate-limit threshold: PASS'));
    assert.ok(formatted.includes('Audit DELETE protection: PASS'));
    assert.ok(formatted.includes('Audit immutable UPDATE protection: PASS'));
    assert.ok(formatted.includes('Audit direct FK-null protection: PASS'));
    assert.ok(formatted.includes('Legitimate ON DELETE SET NULL: PASS'));
    assert.ok(formatted.includes('Private-chat mismatch rejection: PASS'));
    assert.ok(formatted.includes('Valid private-chat binding: PASS'));
    assert.ok(formatted.includes('Unbound account acceptance: PASS'));
  });

  it('closes clients, rolls back transactions, and redacts credentials when connections or checks fail', async () => {
    // Connection B failure closes A and redacts URL/password
    const connFailCluster = createMockStagingCluster({ failConnectOnClientIndex: 1 });
    await assert.rejects(
      () =>
        runTelegramStagingIntegritySuite(VALID_ENV, {
          createClient: connFailCluster.createClient,
          logger: { log: () => {}, error: () => {} },
        }),
      (err: Error) => {
        assert.equal(err.message.includes(STAGING_SECRET), false);
        assert.equal(err.message.includes(STAGING_DIRECT_URL), false);
        assert.match(err.message, /REDACTED/);
        return true;
      }
    );
    assert.ok(connFailCluster.clients.every((c) => c.ended));

    // Check failure reports FAIL cleanly and still rolls back and cleans up
    const checkFailCluster = createMockStagingCluster({
      allowAuditDelete: true,
      allowMismatchedPrivateChat: true,
      postDeleteDownlineId: 999,
    });
    const failReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: checkFailCluster.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 2000,
      operationTimeoutMs: 3000,
    });
    assert.equal(failReport.passed, false);
    assert.equal(failReport.checks.find((c) => c.id === 'B1')?.passed, false);
    assert.equal(failReport.checks.find((c) => c.id === 'B4')?.passed, false);
    assert.equal(failReport.checks.find((c) => c.id === 'C1')?.passed, false);
    assert.ok(checkFailCluster.clients.every((c) => c.ended));
    assert.equal(checkFailCluster.committedAttempts.size, 0);
    assert.ok(
      checkFailCluster.clients[0].queries.some((q) => /^ROLLBACK$/i.test(q.sql)),
      'Must roll back transactions after failures'
    );
    assert.ok(
      checkFailCluster.clients[1].queries.some((q) => /^ROLLBACK$/i.test(q.sql)),
      'Connection B must roll back its transaction'
    );

    // Helper checks
    const fixture = buildSyntheticDownlineFixture('B1', new Date('2026-12-19T12:00:00.000Z'));
    assert.match(fixture.sponsorCode, /^TGSTG_B1_[0-9A-F]{8}$/);
    assert.ok(fixture.slotNumber >= 1_900_000_000);
    assert.equal(
      redactIntegritySecrets(`url=${STAGING_DIRECT_URL}&token=${BOT_TOKEN}`, VALID_ENV).includes(
        BOT_TOKEN
      ),
      false
    );

    // Confirm package.json registers the dedicated script and does not alter existing scripts
    const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    assert.equal(
      pkg.scripts['db:telegram:staging:integrity'],
      'tsx scripts/test-telegram-staging-integrity.ts'
    );
    assert.equal(
      pkg.scripts['db:telegram:staging:inspect'],
      'tsx scripts/validate-telegram-staging.ts --mode=inspect'
    );
    assert.equal(
      pkg.scripts['db:telegram:staging:migrate'],
      'tsx scripts/validate-telegram-staging.ts --mode=migrate'
    );

    // Static guard: runner and script must never import getPool/query/initDb
    const runnerSrc = await fs.readFile(path.resolve('server/telegramStagingIntegrity.ts'), 'utf8');
    const cliSrc = await fs.readFile(path.resolve('scripts/test-telegram-staging-integrity.ts'), 'utf8');
    assert.equal(/\b(getPool|initDb)\b/.test(runnerSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), false);
    assert.equal(/\b(getPool|initDb)\b/.test(cliSrc), false);
  });

  it('rejects insecure SSL/TLS query parameters and enforces verify-full with explicit servername', () => {
    const insecureUrls = [
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=disable`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=no-verify`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=allow`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=prefer`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-ca`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?ssl=false`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?ssl=0`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?ssl=no-verify`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=require`,
      `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&rejectUnauthorized=false`,
    ];

    for (const badUrl of insecureUrls) {
      assert.throws(
        () => validateStagingIntegrityEnv({ ...VALID_ENV, STAGING_DATABASE_URL: badUrl }),
        /(sslmode|ssl=|uselibpqcompat|rejectUnauthorized)/i,
        `Expected insecure URL to be rejected: ${badUrl.replace(STAGING_SECRET, '[REDACTED]')}`
      );
      assert.throws(
        () => buildDirectStagingClientConfig(badUrl),
        /(sslmode|ssl=|uselibpqcompat|rejectUnauthorized)/i
      );
    }

    // Accepted secure variants are normalized to sslmode=verify-full + explicit servername
    const noParamUrl = `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb`;
    const normalizedNoParam = validateAndNormalizeStagingTlsUrl(noParamUrl);
    assert.equal(normalizedNoParam.searchParams.get('sslmode'), 'verify-full');

    const verifyFullUrl = `postgresql://neondb_owner:${STAGING_SECRET}@ep-stg-branch-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full`;
    const secureCfg = buildDirectStagingClientConfig(verifyFullUrl);
    assert.equal(secureCfg.host, 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech');
    assert.equal(secureCfg.database, 'neondb');
    assert.equal(secureCfg.connectionString, undefined);
    assert.deepEqual(secureCfg.ssl, {
      rejectUnauthorized: true,
      servername: 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech',
    });

    // URL SSL flags are normalized before constructing config; no connection string reaches pg.
    const withSslTrue = buildDirectStagingClientConfig(`${verifyFullUrl}&ssl=true`);
    assert.equal(withSslTrue.connectionString, undefined);
    assert.deepEqual(withSslTrue.ssl, secureCfg.ssl);
  });

  it('falls back cleanly from clientA -> clientB -> fresh validated staging client for synthetic cleanup', async () => {
    // Case 1: clientA cleanup fails -> clientB succeeds with exact narrow predicate
    const bFallback = createMockStagingCluster({ failCleanupOnClientIndices: [0] });
    const bReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: bFallback.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 2000,
      cleanupTimeoutMs: 1000,
      teardownTimeoutMs: 1000,
    });
    assert.equal(bReport.passed, true);
    assert.equal(bFallback.clients.length, 2);
    assert.equal(bFallback.committedAttempts.size, 0);
    assertNarrowCleanupQueries(bFallback);
    const delOnB = bFallback.clients[1].queries.filter((q) =>
      /^DELETE FROM dl_telegram_verification_attempts/i.test(q.sql)
    );
    assert.equal(delOnB.length, 1);
    assert.match(delOnB[0].sql, /WHERE id = ANY\(\$1::int\[\]\) AND rate_key = \$2 AND telegram_user_id = \$3::bigint/i);

    // Case 2: Both A and B cleanup fail -> fresh direct staging client revalidates identity and cleans up
    const freshFallback = createMockStagingCluster({ failCleanupOnClientIndices: [0, 1] });
    const fbReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: freshFallback.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 2000,
      cleanupTimeoutMs: 1000,
      teardownTimeoutMs: 1000,
    });
    assert.equal(fbReport.passed, true);
    assert.equal(freshFallback.clients.length, 3);
    assert.equal(freshFallback.committedAttempts.size, 0);
    assertNarrowCleanupQueries(freshFallback);
    assert.ok(freshFallback.clients[2].ended);
    assert.ok(
      freshFallback.clients[2].config.host === 'ep-stg-branch-02.ap-southeast-1.aws.neon.tech'
    );
    const fbQueries = freshFallback.clients[2].queries.map((q) => q.sql);
    const idCheckIdx = fbQueries.findIndex((s) => /SELECT current_database\(\)/i.test(s));
    const fbDeleteIdx = fbQueries.findIndex((s) => /^DELETE FROM dl_telegram_verification_attempts/i.test(s));
    assert.ok(idCheckIdx >= 0 && fbDeleteIdx > idCheckIdx, 'Fallback must revalidate DB identity before DELETE');
    assert.match(
      fbQueries[fbDeleteIdx],
      /WHERE id = ANY\(\$1::int\[\]\) AND rate_key = \$2 AND telegram_user_id = \$3::bigint/i
    );

    // Case 3: Fresh fallback client refuses DB identity mismatch and forces non-zero outcome
    const mismatchFallback = createMockStagingCluster({
      failCleanupOnClientIndices: [0, 1],
      databaseNameByClientIndex: { 2: 'postgres' },
    });
    const mmReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: mismatchFallback.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 2000,
      cleanupTimeoutMs: 1000,
      teardownTimeoutMs: 1000,
    });
    assert.equal(mmReport.passed, false);
    assert.equal(mmReport.checks.find((c) => c.id === 'A2')?.passed, false);
    assertNarrowCleanupQueries(mismatchFallback);
    assert.match(mmReport.checks.find((c) => c.id === 'A2')?.detail || '', /Refusing to run cleanup DELETE/i);
    assert.equal(
      mismatchFallback.clients[2].queries.some((q) =>
        /^DELETE FROM dl_telegram_verification_attempts/i.test(q.sql)
      ),
      false,
      'Must never issue cleanup DELETE on mismatched database'
    );
    assert.ok(mismatchFallback.clients[2].ended);

    // Case 4: All cleanup attempts fail -> passed=false (CLI exits non-zero)
    const allFail = createMockStagingCluster({ failCleanupOnClientIndices: [0, 1, 2] });
    const failReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: allFail.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 2000,
      cleanupTimeoutMs: 1000,
      teardownTimeoutMs: 1000,
    });
    assert.equal(failReport.passed, false);
    assert.match(failReport.checks.find((c) => c.id === 'A2')?.detail || '', /cleanup failed/i);
    assertNarrowCleanupQueries(allFail);
    assert.ok(allFail.clients.every((c) => c.ended));
  });

  it('bounds hung teardown with destroy() and never races cleanup during an unresolved INSERT timeout', async () => {
    // Hung client.end() triggers destroy() within teardownTimeoutMs
    const hungEnd = createMockStagingCluster({ hangEndOnClientIndices: [0, 1] });
    const report = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: hungEnd.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 2000,
      cleanupTimeoutMs: 1000,
      teardownTimeoutMs: 80,
    });
    assert.equal(report.passed, true);
    assert.ok(hungEnd.clients.every((c) => c.destroyed));

    // A rollback timeout must terminate its session instead of leaving a queued ROLLBACK behind.
    const hungRollback = createMockStagingCluster({ hangRollbackOnClientIndices: [1] });
    const rollbackReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: hungRollback.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 1000,
      operationTimeoutMs: 1000,
      cleanupTimeoutMs: 500,
      teardownTimeoutMs: 60,
    });
    assert.equal(rollbackReport.passed, true, JSON.stringify(rollbackReport.checks));
    assert.ok(hungRollback.clients[1].destroyed);
    assert.equal(hungRollback.committedAttempts.size, 0);

    // Unresolved 5th INSERT timeout on clientA defers cleanup (no concurrent DELETE race) and fails loudly
    const hungInsert = createMockStagingCluster({ hangAttemptInsertNumber: 5 });
    const timeoutReport = await runTelegramStagingIntegritySuite(VALID_ENV, {
      createClient: hungInsert.createClient,
      logger: { log: () => {}, error: () => {} },
      lockProbeTimeoutMs: 50,
      lockWaitTimeoutMs: 500,
      operationTimeoutMs: 120,
      cleanupTimeoutMs: 300,
      teardownTimeoutMs: 100,
    });
    assert.equal(timeoutReport.passed, false);
    assert.match(timeoutReport.checks.find((c) => c.id === 'A2')?.detail || '', /Cleanup deferred/i);
    assert.equal(
      hungInsert.clients.some((c) =>
        c.queries.some((q) => /^DELETE FROM dl_telegram_verification_attempts/i.test(q.sql))
      ),
      false,
      'Must not race cleanup DELETE while an earlier INSERT on clientA may still be unresolved'
    );
    assert.ok(hungInsert.clients[0].destroyed);
    assert.ok(hungInsert.clients[1].ended);
  });
});
