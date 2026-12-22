import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ClientConfig } from 'pg';
import {
  CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
  CANONICAL_PRIVACY_AUDIT_FUNCTION_SHA256,
  formatCanonicalEnumCheckDef,
  inspectPrivacyStage3ASchema,
  normalizeSqlPreservingSemantics,
  PRIVACY_READINESS_LOCK_TIMEOUT_MS,
  PRIVACY_READINESS_STATEMENT_TIMEOUT_MS,
  PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT,
  PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS,
  PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS,
  PRIVACY_STAGE3A_REQUIRED_FUNCTION,
  PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS,
  PRIVACY_STAGE3A_REQUIRED_TRIGGER,
  PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS,
  PRIVACY_STAGE3A_TABLE_NAMES,
  sha256Hex,
  verifyPrivacyStage3AReadiness,
} from '../privacySchemaCheck.ts';
import { PRIVACY_STAGE3A_MIGRATION_SQL } from '../privacyMigration.ts';
import {
  EXPECTED_STAGING_ENDPOINT_ID_ENV,
  normalizeNeonEndpointIdentifier,
  PRODUCTION_DATABASE_ENDPOINT_ID_ENV,
  validatePrivacyStagingDatabaseEnv,
} from '../privacyStagingRunner.ts';
import {
  EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT,
  PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV,
  runPrivacyStage3AStagingIntegritySuite,
} from '../privacyStagingIntegrity.ts';
import type { StagingClientLike } from '../telegramStagingIntegrity.ts';

// NOTE: All schema inspection tests below mock PostgreSQL catalog query responses.
// Actual PostgreSQL catalog output formatting (e.g. `pg_get_constraintdef`,
// `pg_get_expr`, `pg_get_indexdef`) must still be verified on staging via
// `npm run db:privacy:staging:inspect` / `verify`.

const PROD_SECRET = 'ProdSecretPass_999';
const STAGING_SECRET = 'StagingSecretPass_111';
const PROD_URL = `postgresql://neondb_owner:${PROD_SECRET}@ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_DIRECT_URL = `postgresql://neondb_owner:${STAGING_SECRET}@ep-staging-temp-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const STAGING_ENV = {
  DATABASE_URL: PROD_URL,
  STAGING_DATABASE_URL: STAGING_DIRECT_URL,
  [PRODUCTION_DATABASE_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
  [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-staging-temp-02',
};

function makeCanonicalIndexRows() {
  return PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS.map((spec) => ({
    index_name: spec.name,
    index_schema: 'public',
    table_schema: 'public',
    table_name: spec.table,
    access_method: spec.accessMethod,
    indisvalid: true,
    indisready: true,
    indislive: true,
    indisunique: spec.isUnique,
    indnatts: spec.keys.length,
    indnkeyatts: spec.keys.length,
    key_columns: [...spec.keys],
    predicate: spec.predicate,
  }));
}

function makeCanonicalForeignKeyRows() {
  return PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS.map((fk) => ({
    table_name: fk.table,
    source_columns: [fk.column],
    ref_table_name: fk.refTable,
    ref_columns: [fk.refColumn],
    confdeltype: fk.expectedDeleteAction as string,
    confupdtype: fk.expectedUpdateAction as string,
    condeferrable: fk.expectedDeferrable as boolean,
    convalidated: true,
  }));
}

function makeCanonicalUniqueRows() {
  return PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS.map((u, idx) => ({
    conname: `uq_canonical_${idx}`,
    table_name: u.table,
    columns: [...u.columns],
    convalidated: true,
    indisvalid: true,
    indisready: true,
    indislive: true,
  }));
}

function makeCanonicalCheckRows() {
  return PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS.map((spec) => ({
    conname: spec.name ?? `chk_${spec.id}`,
    table_name: spec.table,
    convalidated: true,
    condef: spec.canonicalEnumCheck
      ? formatCanonicalEnumCheckDef(spec.canonicalEnumCheck.column, spec.canonicalEnumCheck.values)
      : spec.canonicalExpr!,
  }));
}

function makeCompleteSchemaQueryHandler(overrides: {
  tables?: string[];
  leadsColumns?: Array<Record<string, unknown>>;
  foreignKeys?: Array<Record<string, unknown>>;
  uniqueConstraints?: Array<Record<string, unknown>>;
  indexes?: Array<Record<string, unknown>>;
  checkConstraints?: Array<Record<string, unknown>>;
  auditFunc?: Array<Record<string, unknown>>;
  triggers?: Array<Record<string, unknown>>;
} = {}) {
  return async (text: string) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (/FROM information_schema\.tables/i.test(sql)) {
      const names = overrides.tables ?? [...PRIVACY_STAGE3A_TABLE_NAMES];
      return { rows: names.map((table_name) => ({ table_name })) as never[], rowCount: names.length };
    }
    if (/FROM information_schema\.columns/i.test(sql)) {
      const rows = overrides.leadsColumns ?? [
        {
          column_name: 'last_meaningful_interaction_at',
          data_type: 'timestamp with time zone',
          is_nullable: 'YES',
          column_default: null,
        },
        {
          column_name: 'relationship_active',
          data_type: 'boolean',
          is_nullable: 'NO',
          column_default: 'false',
        },
      ];
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/c\.confdeltype::text/i.test(sql)) {
      const rows = overrides.foreignKeys ?? makeCanonicalForeignKeyRows();
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/FROM pg_index i/i.test(sql)) {
      const rows = overrides.indexes ?? makeCanonicalIndexRows();
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/c\.contype = 'u'/i.test(sql)) {
      const rows = overrides.uniqueConstraints ?? makeCanonicalUniqueRows();
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/pg_get_constraintdef/i.test(sql)) {
      const rows = overrides.checkConstraints ?? makeCanonicalCheckRows();
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/FROM pg_proc p/i.test(sql)) {
      const rows = overrides.auditFunc ?? [
        {
          proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
          pronargs: 0,
          result_type: 'trigger',
          lang_name: 'plpgsql',
          prosecdef: false,
          provolatile: 'v',
          prosrc: CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
        },
      ];
      return { rows: rows as never[], rowCount: rows.length };
    }
    if (/FROM pg_trigger/i.test(sql)) {
      const rows = overrides.triggers ?? [
        {
          trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
          tgtype: 27,
          tgenabled: 'O',
          tgnargs: 0,
          tgqual: null,
          tgdeferrable: false,
          func_name: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
          func_schema: 'public',
          func_nargs: 0,
        },
      ];
      return { rows: rows as never[], rowCount: rows.length };
    }
    return { rows: [] as never[], rowCount: 0 };
  };
}

function extractAuditFunctionBodyFromSql(sqlSource: string): string {
  const match = sqlSource.match(
    /CREATE OR REPLACE FUNCTION prevent_privacy_audit_mutation\(\)\s*RETURNS TRIGGER AS \$\$([\s\S]*?)\$\$ LANGUAGE plpgsql;/
  );
  assert.ok(match?.[1], 'Could not extract prevent_privacy_audit_mutation() body');
  return match[1];
}

describe('Privacy Stage 3A.2: startup safety & fail-closed readiness verification', () => {
  it('excludes Privacy Stage 3A DDL from initDb() and gates server startup before initDb() with no env bypass', async () => {
    const root = process.cwd();
    const [dbTs, serverTs, privacyCheckTs, schemaSql] = await Promise.all([
      fs.readFile(path.join(root, 'server/db.ts'), 'utf8'),
      fs.readFile(path.join(root, 'server.ts'), 'utf8'),
      fs.readFile(path.join(root, 'server/privacySchemaCheck.ts'), 'utf8'),
      fs.readFile(path.join(root, 'schema.sql'), 'utf8'),
    ]);

    assert.equal(dbTs.includes('PRIVACY_STAGE3A_'), false);
    assert.equal(dbTs.includes('privacyMigration.ts'), false);
    assert.equal(dbTs.includes('last_meaningful_interaction_at'), false);
    assert.equal(dbTs.includes('relationship_active'), false);
    assert.ok(dbTs.includes("SET LOCAL lock_timeout = '${INIT_DB_LOCK_TIMEOUT_MS}ms'"));
    assert.ok(dbTs.includes("SET LOCAL statement_timeout = '${INIT_DB_STATEMENT_TIMEOUT_MS}ms'"));

    // Runtime readiness check must NOT import staging runner or migration DDL
    assert.doesNotMatch(privacyCheckTs, /from\s+['"][^'"]*privacyStagingRunner/);
    assert.doesNotMatch(privacyCheckTs, /from\s+['"][^'"]*privacyMigration/);
    assert.doesNotMatch(
      privacyCheckTs,
      /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\s+(TABLE|INDEX|TRIGGER|FUNCTION|INTO|FROM)\b/i
    );

    // Exact audit function body parity with BOTH schema.sql and server/privacyMigration.ts
    const schemaBodyHash = sha256Hex(
      normalizeSqlPreservingSemantics(extractAuditFunctionBodyFromSql(schemaSql))
    );
    const migrationBodyHash = sha256Hex(
      normalizeSqlPreservingSemantics(extractAuditFunctionBodyFromSql(PRIVACY_STAGE3A_MIGRATION_SQL))
    );
    assert.equal(schemaBodyHash, CANONICAL_PRIVACY_AUDIT_FUNCTION_SHA256);
    assert.equal(migrationBodyHash, CANONICAL_PRIVACY_AUDIT_FUNCTION_SHA256);

    // Server startup calls readiness check BEFORE initDb() and app.listen()
    const readyIdx = serverTs.indexOf('await verifyPrivacyStage3AReadiness();');
    const initIdx = serverTs.indexOf('await initDb();');
    const listenIdx = serverTs.indexOf('app.listen(');
    assert.ok(readyIdx > -1 && initIdx > readyIdx && listenIdx > initIdx);
    assert.doesNotMatch(serverTs, /AUTO_APPLY_PRIVACY_STAGE3A_DDL|SKIP_PRIVACY_READINESS/);
  });

  it('allows startup only on a valid complete schema using READ ONLY tx and bounded timeouts', async () => {
    const executedSql: string[] = [];
    let released = false;
    const baseQuery = makeCompleteSchemaQueryHandler();

    const report = await verifyPrivacyStage3AReadiness({
      connect: async () => ({
        async query(text) {
          const sql = text.replace(/\s+/g, ' ').trim();
          executedSql.push(sql);
          return baseQuery(sql) as never;
        },
        release() {
          released = true;
        },
      }),
    });

    assert.equal(report.verified, true);
    assert.deepEqual(report.missing, []);
    assert.equal(released, true);
    assert.equal(executedSql[0], 'BEGIN READ ONLY');
    assert.ok(executedSql.includes(`SET LOCAL lock_timeout = '${PRIVACY_READINESS_LOCK_TIMEOUT_MS}ms'`));
    assert.ok(
      executedSql.includes(`SET LOCAL statement_timeout = '${PRIVACY_READINESS_STATEMENT_TIMEOUT_MS}ms'`)
    );
    assert.ok(executedSql.includes('COMMIT'));
    for (const sql of executedSql) {
      assert.doesNotMatch(sql, /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  it('blocks startup safely on missing/incompatible schema or connection failure and ignores bypass env vars', async () => {
    const prevBypass = process.env.AUTO_APPLY_PRIVACY_STAGE3A_DDL;
    const prevSkip = process.env.SKIP_PRIVACY_READINESS;
    process.env.AUTO_APPLY_PRIVACY_STAGE3A_DDL = 'true';
    process.env.SKIP_PRIVACY_READINESS = 'true';

    try {
      let released = false;
      const missingQuery = makeCompleteSchemaQueryHandler({ tables: ['privacy_requests'] });

      await assert.rejects(
        () =>
          verifyPrivacyStage3AReadiness({
            connect: async () => ({
              async query(text) {
                return missingQuery(text) as never;
              },
              release() {
                released = true;
              },
            }),
          }),
        /Privacy Stage 3A schema is missing or incompatible/
      );
      assert.equal(released, true);

      let rolledBack = false;
      let errReleased = false;
      await assert.rejects(
        () =>
          verifyPrivacyStage3AReadiness({
            connect: async () => ({
              async query(text) {
                if (/ROLLBACK/i.test(text)) {
                  rolledBack = true;
                  return { rows: [], rowCount: 0 } as never;
                }
                if (/information_schema\.tables/i.test(text)) {
                  throw new Error(`connect failed postgresql://owner:${PROD_SECRET}@ep-host/neondb`);
                }
                return { rows: [], rowCount: 0 } as never;
              },
              release() {
                errReleased = true;
              },
            }),
          }),
        (err: Error) => {
          assert.ok(err.message.includes('startup readiness check failed'));
          assert.ok(!err.message.includes(PROD_SECRET));
          assert.ok(err.message.includes('[REDACTED_DATABASE_URL]'));
          return true;
        }
      );
      assert.equal(rolledBack, true);
      assert.equal(errReleased, true);
    } finally {
      if (prevBypass === undefined) delete process.env.AUTO_APPLY_PRIVACY_STAGE3A_DDL;
      else process.env.AUTO_APPLY_PRIVACY_STAGE3A_DDL = prevBypass;
      if (prevSkip === undefined) delete process.env.SKIP_PRIVACY_READINESS;
      else process.env.SKIP_PRIVACY_READINESS = prevSkip;
    }
  });
});

describe('Privacy Stage 3A.2: strict structured schema verification (positive & negative cases)', () => {
  it('accepts the exact canonical Privacy Stage 3A schema catalog shape', async () => {
    const query = makeCompleteSchemaQueryHandler();
    const report = await inspectPrivacyStage3ASchema({ query: query as never });
    assert.equal(report.verified, true);
    assert.deepEqual(report.missing, []);
    assert.equal(report.auditFunctionVerified, true);
    assert.equal(report.auditTriggerVerified, true);
    assert.equal(report.uniqueConstraints.length, 3);
  });

  it('rejects invalid/unready/not-live/wrong-unique/extra-column/wrong-predicate indexes', async () => {
    const indexCases: Array<{
      name: string;
      mutate: (rows: ReturnType<typeof makeCanonicalIndexRows>) => void;
      expected: string;
    }> = [
      {
        name: 'indisvalid = false',
        mutate: (rows) => { rows[0].indisvalid = false; },
        expected: 'index_invalid:idx_leads_last_meaningful_interaction',
      },
      {
        name: 'indisready = false',
        mutate: (rows) => { rows[0].indisready = false; },
        expected: 'index_unready:idx_leads_last_meaningful_interaction',
      },
      {
        name: 'indislive = false',
        mutate: (rows) => { rows[0].indislive = false; },
        expected: 'index_not_live:idx_leads_last_meaningful_interaction',
      },
      {
        name: 'unexpected UNIQUE index',
        mutate: (rows) => { rows[0].indisunique = true; },
        expected: 'index_unique:idx_leads_last_meaningful_interaction=true',
      },
      {
        name: 'wrong access method (hash)',
        mutate: (rows) => { (rows[0] as { access_method: string }).access_method = 'hash'; },
        expected: 'index_method:idx_leads_last_meaningful_interaction=hash',
      },
      {
        name: 'extra INCLUDE column',
        mutate: (rows) => { rows[0].indnatts = 2; },
        expected: 'index_include_cols:idx_leads_last_meaningful_interaction',
      },
      {
        name: 'additional key column',
        mutate: (rows) => { rows[0].key_columns = ['last_meaningful_interaction_at', 'id']; },
        expected: 'index_keys:idx_leads_last_meaningful_interaction',
      },
      {
        name: 'wrong partial predicate (WHERE false)',
        mutate: (rows) => { rows[1].predicate = 'false'; },
        expected: 'index_predicate:idx_leads_relationship_active',
      },
      {
        name: 'OR instead of AND in partial predicate',
        mutate: (rows) => {
          const globalIdx = rows.find((r) => r.index_name === 'idx_privacy_holds_global_active')!;
          globalIdx.predicate = "((scope_type = 'global'::text) OR (status = 'active'::text))";
        },
        expected: 'index_predicate:idx_privacy_holds_global_active',
      },
      {
        name: 'unexpected partial predicate on non-partial index',
        mutate: (rows) => { rows[0].predicate = 'false'; },
        expected: 'index_predicate:idx_leads_last_meaningful_interaction',
      },
    ];

    for (const tc of indexCases) {
      const rows = makeCanonicalIndexRows();
      tc.mutate(rows);
      const report = await inspectPrivacyStage3ASchema({
        query: makeCompleteSchemaQueryHandler({ indexes: rows }) as never,
      });
      assert.equal(report.verified, false, `Expected index failure: ${tc.name}`);
      assert.ok(
        report.missing.some((m) => m.includes(tc.expected)),
        `Index case "${tc.name}" expected "${tc.expected}", got: ${report.missing.join(', ')}`
      );
    }
  });

  it('rejects unvalidated/composite/wrong-action FKs, missing UNIQUE, permissive OR true CHECK, and missing canonical CHECKs', async () => {
    // 1. Unvalidated FK
    const unvalFks = makeCanonicalForeignKeyRows();
    unvalFks[0].convalidated = false;
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ foreignKeys: unvalFks }) as never,
        })
      ).missing.includes('fk_unvalidated:telemetry_events.lead_id->leads.id')
    );

    // 2. Unexpected composite FK containing lead_id
    const compFks = makeCanonicalForeignKeyRows();
    compFks[0].source_columns = ['lead_id', 'session_id'];
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ foreignKeys: compFks }) as never,
        })
      ).missing.includes('fk:telemetry_events.lead_id->leads.id')
    );

    // 3. Wrong delete action on external followups
    const badDelFks = makeCanonicalForeignKeyRows();
    badDelFks[1].confdeltype = 'c';
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ foreignKeys: badDelFks }) as never,
        })
      ).missing.some((m) => m.startsWith('fk_delete_action:privacy_external_followups.privacy_request_id=c'))
    );

    // 4. Missing canonical UNIQUE constraint
    const missingUnique = makeCanonicalUniqueRows().slice(0, 2);
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ uniqueConstraints: missingUnique }) as never,
        })
      ).missing.includes('unique:privacy_external_followups(privacy_request_id,provider)')
    );

    // 5. Unvalidated UNIQUE constraint
    const unvalUnique = makeCanonicalUniqueRows();
    unvalUnique[0].convalidated = false;
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ uniqueConstraints: unvalUnique }) as never,
        })
      ).missing.includes('unique_unvalidated:privacy_requests(request_ref)')
    );

    // 6. Permissive CHECK containing OR true
    const permissiveChecks = makeCanonicalCheckRows();
    const holdCheck = permissiveChecks.find((c) => c.conname === PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT)!;
    holdCheck.condef =
      "CHECK (((((status = 'active'::text) AND (released_at IS NULL)) OR ((status = 'released'::text) AND (released_at IS NOT NULL))) OR true))";
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ checkConstraints: permissiveChecks }) as never,
        })
      ).missing.includes(`constraint_def:${PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT}`)
    );

    // 7. Unvalidated CHECK constraint
    const unvalChecks = makeCanonicalCheckRows();
    unvalChecks.find((c) => c.conname === PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT)!.convalidated = false;
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ checkConstraints: unvalChecks }) as never,
        })
      ).missing.includes(`constraint_unvalidated:privacy_holds.${PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT}`)
    );

    // 8. Missing canonical table CHECK (request_type) and string literal case sensitivity ('ACTIVE' vs 'active')
    const missingEnumChecks = makeCanonicalCheckRows().filter((c) => c.conname !== 'chk_privacy_requests.request_type');
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ checkConstraints: missingEnumChecks }) as never,
        })
      ).missing.includes('constraint:privacy_requests.request_type')
    );

    const caseMismatchChecks = makeCanonicalCheckRows();
    const statusCheck = caseMismatchChecks.find((c) => c.conname === 'chk_privacy_holds.status')!;
    statusCheck.condef = formatCanonicalEnumCheckDef('status', ['ACTIVE', 'released']);
    assert.ok(
      (
        await inspectPrivacyStage3ASchema({
          query: makeCompleteSchemaQueryHandler({ checkConstraints: caseMismatchChecks }) as never,
        })
      ).missing.includes('constraint:privacy_holds.status')
    );

    // 9. Bad column defaults and nullability
    const badLeadCols = await inspectPrivacyStage3ASchema({
      query: makeCompleteSchemaQueryHandler({
        leadsColumns: [
          {
            column_name: 'last_meaningful_interaction_at',
            data_type: 'timestamp with time zone',
            is_nullable: 'YES',
            column_default: 'now()',
          },
          {
            column_name: 'relationship_active',
            data_type: 'boolean',
            is_nullable: 'YES',
            column_default: 'false',
          },
        ],
      }) as never,
    });
    assert.ok(badLeadCols.missing.some((m) => m.includes('column_default:leads.last_meaningful_interaction_at')));
    assert.ok(badLeadCols.missing.some((m) => m.includes('column_nullable:leads.relationship_active')));
  });

  it('rejects no-op/commented-out audit functions, overloads, security definer, bad trigger bits, WHEN clauses, and wrong bindings', async () => {
    const cases: Array<{
      name: string;
      overrides: Parameters<typeof makeCompleteSchemaQueryHandler>[0];
      expected: string;
    }> = [
      {
        name: 'no-op audit function',
        overrides: {
          auditFunc: [
            {
              proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              pronargs: 0,
              result_type: 'trigger',
              lang_name: 'plpgsql',
              prosecdef: false,
              provolatile: 'v',
              prosrc: 'BEGIN RETURN NEW; END;',
            },
          ],
        },
        expected: 'function_def:prevent_privacy_audit_mutation(body)',
      },
      {
        name: 'commented-out enforcement inside audit function',
        overrides: {
          auditFunc: [
            {
              proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              pronargs: 0,
              result_type: 'trigger',
              lang_name: 'plpgsql',
              prosecdef: false,
              provolatile: 'v',
              prosrc: CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY.replace(
                "RAISE EXCEPTION 'privacy_audit_events is append-only; DELETE is forbidden';",
                "-- RAISE EXCEPTION 'privacy_audit_events is append-only; DELETE is forbidden';"
              ),
            },
          ],
        },
        expected: 'function_def:prevent_privacy_audit_mutation(body)',
      },
      {
        name: 'function overload present',
        overrides: {
          auditFunc: [
            {
              proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              pronargs: 0,
              result_type: 'trigger',
              lang_name: 'plpgsql',
              prosecdef: false,
              provolatile: 'v',
              prosrc: CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
            },
            {
              proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              pronargs: 1,
              result_type: 'trigger',
              lang_name: 'plpgsql',
              prosecdef: false,
              provolatile: 'v',
              prosrc: 'BEGIN RETURN NEW; END;',
            },
          ],
        },
        expected: 'function_overload:prevent_privacy_audit_mutation',
      },
      {
        name: 'unexpected SECURITY DEFINER or wrong language',
        overrides: {
          auditFunc: [
            {
              proname: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              pronargs: 0,
              result_type: 'trigger',
              lang_name: 'sql',
              prosecdef: true,
              provolatile: 's',
              prosrc: CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY,
            },
          ],
        },
        expected: 'function_def:prevent_privacy_audit_mutation(language,security_definer,volatility)',
      },
      {
        name: 'trigger with extra INSERT event bit (tgtype 31)',
        overrides: {
          triggers: [
            {
              trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
              tgtype: 31,
              tgenabled: 'O',
              tgnargs: 0,
              tgqual: null,
              tgdeferrable: false,
              func_name: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              func_schema: 'public',
              func_nargs: 0,
            },
          ],
        },
        expected: `trigger_def:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`,
      },
      {
        name: 'disabled trigger',
        overrides: {
          triggers: [
            {
              trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
              tgtype: 27,
              tgenabled: 'D',
              tgnargs: 0,
              tgqual: null,
              tgdeferrable: false,
              func_name: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              func_schema: 'public',
              func_nargs: 0,
            },
          ],
        },
        expected: `trigger_def:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`,
      },
      {
        name: 'trigger with unexpected WHEN clause',
        overrides: {
          triggers: [
            {
              trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
              tgtype: 27,
              tgenabled: 'O',
              tgnargs: 0,
              tgqual: '(false)',
              tgdeferrable: false,
              func_name: PRIVACY_STAGE3A_REQUIRED_FUNCTION,
              func_schema: 'public',
              func_nargs: 0,
            },
          ],
        },
        expected: `trigger_def:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`,
      },
      {
        name: 'trigger with unexpected bound function',
        overrides: {
          triggers: [
            {
              trigger_name: PRIVACY_STAGE3A_REQUIRED_TRIGGER,
              tgtype: 27,
              tgenabled: 'O',
              tgnargs: 0,
              tgqual: null,
              tgdeferrable: false,
              func_name: 'other_noop_func',
              func_schema: 'public',
              func_nargs: 0,
            },
          ],
        },
        expected: `trigger_def:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`,
      },
    ];

    for (const tc of cases) {
      const report = await inspectPrivacyStage3ASchema({
        query: makeCompleteSchemaQueryHandler(tc.overrides) as never,
      });
      assert.equal(report.verified, false, `Expected failure for: ${tc.name}`);
      assert.ok(
        report.missing.includes(tc.expected),
        `Case "${tc.name}" expected "${tc.expected}", got: ${report.missing.join(', ')}`
      );
    }
  });
});

describe('Privacy Stage 3A.2: independent production endpoint & staging identity guards', () => {
  it('rejects pinned production endpoint even when local DATABASE_URL is misconfigured to another endpoint', () => {
    assert.equal(
      normalizeNeonEndpointIdentifier('ep-prod-branch-01-pooler.ap-southeast-1.aws.neon.tech', 'TEST'),
      'ep-prod-branch-01'
    );

    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            DATABASE_URL: 'postgresql://owner:pass@ep-unrelated-99.aws.neon.tech/neondb?sslmode=require',
            STAGING_DATABASE_URL:
              'postgresql://owner:pass@ep-prod-branch-01.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
            [PRODUCTION_DATABASE_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
            [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-staging-temp-02',
          },
          'inspect'
        ),
      /pinned production Neon endpoint ID/
    );

    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            DATABASE_URL: PROD_URL,
            STAGING_DATABASE_URL: STAGING_DIRECT_URL,
            [EXPECTED_STAGING_ENDPOINT_ID_ENV]: 'ep-staging-temp-02',
          },
          'inspect'
        ),
      new RegExp(PRODUCTION_DATABASE_ENDPOINT_ID_ENV)
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            DATABASE_URL: PROD_URL,
            STAGING_DATABASE_URL: STAGING_DIRECT_URL,
            [PRODUCTION_DATABASE_ENDPOINT_ID_ENV]: 'ep-prod-branch-01',
          },
          'inspect'
        ),
      new RegExp(EXPECTED_STAGING_ENDPOINT_ID_ENV)
    );
    assert.throws(
      () =>
        validatePrivacyStagingDatabaseEnv(
          {
            ...STAGING_ENV,
            STAGING_DATABASE_URL:
              'postgresql://owner:pass@ep-staging-temp-02.ap-southeast-1.aws.neon.tech/neondb?sslmode=disable',
          },
          'inspect'
        ),
      /sslmode|TLS/i
    );
  });
});

describe('Privacy Stage 3A.2: rollback-only staging behavioral integrity runner (mocked)', () => {
  function makeMockIntegrityClient(options: {
    throwOnInsert?: boolean;
    failRollback?: boolean;
    followupDeleteBehavior?:
      | { mode: 'throw'; code: string; constraint?: string; message?: string }
      | { mode: 'succeed' };
  } = {}) {
    const executedSql: string[] = [];
    let ended = false;
    let destroyed = false;
    const baseQuery = makeCompleteSchemaQueryHandler();

    const createClient = (_config: ClientConfig): StagingClientLike => ({
      async connect() {
        return undefined;
      },
      async query(text) {
        const sql = text.replace(/\s+/g, ' ').trim();
        executedSql.push(sql);

        if (/SELECT current_database\(\)/i.test(sql)) {
          return { rows: [{ database_name: 'neondb', pg_version: 'PostgreSQL 16 (mock)' }] as never[], rowCount: 1 };
        }
        if (/ROLLBACK$/i.test(sql) && options.failRollback) {
          throw new Error(`rollback failed ${STAGING_SECRET}`);
        }
        if (options.throwOnInsert && /^INSERT INTO leads/i.test(sql)) {
          throw new Error(`unexpected insert error ${STAGING_SECRET}`);
        }
        if (/^INSERT INTO leads/i.test(sql)) return { rows: [{ id: 10 }] as never[], rowCount: 1 };
        if (/^INSERT INTO telemetry_events/i.test(sql)) return { rows: [{ id: 20 }] as never[], rowCount: 1 };
        if (/^INSERT INTO privacy_requests/i.test(sql)) return { rows: [{ id: 30 }] as never[], rowCount: 1 };
        if (/^INSERT INTO privacy_holds/i.test(sql)) {
          if (/'BAD'/i.test(sql)) {
            const err = new Error('check constraint violated') as Error & { code: string; constraint: string };
            err.code = '23514';
            err.constraint = 'chk_privacy_holds_release_state';
            throw err;
          }
          return { rows: [{ id: 40 }] as never[], rowCount: 1 };
        }
        if (/^INSERT INTO privacy_audit_events/i.test(sql)) return { rows: [{ id: 50 }] as never[], rowCount: 1 };
        if (/^DELETE FROM privacy_audit_events/i.test(sql)) {
          const err = new Error('privacy_audit_events is append-only; DELETE is forbidden') as Error & { code: string };
          err.code = 'P0001';
          throw err;
        }
        if (/^UPDATE privacy_audit_events SET outcome/i.test(sql)) {
          const err = new Error('privacy_audit_events is append-only; immutable columns cannot be modified') as Error & { code: string };
          err.code = 'P0001';
          throw err;
        }
        if (/^UPDATE privacy_audit_events SET subject_lead_id = NULL/i.test(sql)) {
          const err = new Error('privacy_audit_events is append-only; subject_lead_id cannot be modified while parent exists') as Error & { code: string };
          err.code = 'P0001';
          throw err;
        }
        if (/^DELETE FROM privacy_requests/i.test(sql)) {
          const behavior = options.followupDeleteBehavior ?? {
            mode: 'throw',
            code: '23001',
            constraint: EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT,
            message:
              'update or delete on table "privacy_requests" violates RESTRICT setting of foreign key constraint "privacy_external_followups_privacy_request_id_fkey" on table "privacy_external_followups"',
          };
          if (behavior.mode === 'succeed') {
            return { rows: [] as never[], rowCount: 1 };
          }
          const err = new Error(
            behavior.message ?? 'violates foreign key constraint'
          ) as Error & { code: string; constraint?: string };
          err.code = behavior.code;
          if (behavior.constraint !== undefined) {
            err.constraint = behavior.constraint;
          }
          throw err;
        }
        if (/^SELECT lead_id FROM telemetry_events/i.test(sql)) {
          return { rows: [{ lead_id: null }] as never[], rowCount: 1 };
        }
        if (/^SELECT subject_lead_id FROM privacy_audit_events/i.test(sql)) {
          return { rows: [{ subject_lead_id: null }] as never[], rowCount: 1 };
        }
        return baseQuery(sql) as never;
      },
      async end() {
        ended = true;
      },
      destroy() {
        destroyed = true;
      },
    });

    return {
      createClient,
      executedSql,
      get ended() {
        return ended;
      },
      get destroyed() {
        return destroyed;
      },
    };
  }

  it('requires explicit integrity opt-in, executes all checks in savepoints, and always rolls back', async () => {
    await assert.rejects(
      () => runPrivacyStage3AStagingIntegritySuite(STAGING_ENV),
      new RegExp(PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV)
    );

    const mock = makeMockIntegrityClient();
    const report = await runPrivacyStage3AStagingIntegritySuite(
      { ...STAGING_ENV, [PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV]: 'true' },
      { createClient: mock.createClient, logger: { log: () => {}, error: () => {} }, syntheticRunId: 'abc123' }
    );

    assert.equal(report.passed, true);
    assert.equal(report.preflightPassed, true);
    assert.equal(report.rolledBack, true);
    assert.equal(report.checks.length, 10);
    assert.ok(mock.executedSql.includes('BEGIN'));
    assert.ok(mock.executedSql.includes('ROLLBACK'));
    assert.equal(mock.executedSql.includes('COMMIT'), false);
    assert.equal(mock.ended, true);
    assert.equal(mock.destroyed, false);

    const failMock = makeMockIntegrityClient({ throwOnInsert: true, failRollback: true });
    const logs: string[] = [];
    const failReport = await runPrivacyStage3AStagingIntegritySuite(
      { ...STAGING_ENV, [PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV]: 'true' },
      {
        createClient: failMock.createClient,
        logger: { log: () => {}, error: (m) => logs.push(String(m)) },
        syntheticRunId: 'fail99',
      }
    );
    assert.equal(failReport.passed, false);
    assert.equal(failReport.rolledBack, false);
    assert.equal(failMock.destroyed, true);
    assert.equal(failMock.ended, true);
    assert.ok(logs.every((l) => !l.includes(STAGING_SECRET)));
    assert.ok(failReport.checks.every((c) => !String(c.detail || '').includes(STAGING_SECRET)));
  });

  it('validates external_followup_restrict_delete SQLSTATE (23001/23503) and exact FK constraint name', async () => {
    const runWithBehavior = async (
      followupDeleteBehavior:
        | { mode: 'throw'; code: string; constraint?: string; message?: string }
        | { mode: 'succeed' }
    ) => {
      const mock = makeMockIntegrityClient({ followupDeleteBehavior });
      const report = await runPrivacyStage3AStagingIntegritySuite(
        { ...STAGING_ENV, [PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV]: 'true' },
        {
          createClient: mock.createClient,
          logger: { log: () => {}, error: () => {} },
          syntheticRunId: 'fkchk1',
        }
      );
      const check = report.checks.find((c) => c.id === 'external_followup_restrict_delete');
      assert.ok(check, 'Expected external_followup_restrict_delete check result');
      assert.equal(report.rolledBack, true);
      assert.equal(mock.executedSql.includes('ROLLBACK'), true);
      assert.equal(mock.executedSql.includes('COMMIT'), false);
      assert.equal(mock.ended, true);
      return { report, check };
    };

    // 1. Expected PostgreSQL ON DELETE RESTRICT violation: 23001 + exact constraint
    const restrict23001 = await runWithBehavior({
      mode: 'throw',
      code: '23001',
      constraint: EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT,
      message:
        'update or delete on table "privacy_requests" violates RESTRICT setting of foreign key constraint "privacy_external_followups_privacy_request_id_fkey" on table "privacy_external_followups"',
    });
    assert.equal(restrict23001.check.passed, true);
    assert.equal(restrict23001.check.sqlState, '23001');
    assert.equal(restrict23001.report.passed, true);

    // 2. Compatible PostgreSQL FK violation: 23503 + exact constraint
    const fk23503 = await runWithBehavior({
      mode: 'throw',
      code: '23503',
      constraint: EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT,
    });
    assert.equal(fk23503.check.passed, true);
    assert.equal(fk23503.check.sqlState, '23503');
    assert.equal(fk23503.report.passed, true);

    // 3. Unexpected SQLSTATE even with matching constraint MUST fail
    for (const unexpectedCode of ['23514', '42P01', 'XX000']) {
      const unexpectedState = await runWithBehavior({
        mode: 'throw',
        code: unexpectedCode,
        constraint: EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT,
      });
      assert.equal(unexpectedState.check.passed, false);
      assert.equal(unexpectedState.check.sqlState, unexpectedCode);
      assert.equal(unexpectedState.report.passed, false);
      assert.match(String(unexpectedState.check.detail), /Expected SQLSTATE 23001\/23503/);
    }

    // 4. Incorrect or missing constraint name MUST fail for both 23001 and 23503
    for (const badCase of [
      { code: '23001', constraint: 'unrelated_other_fk' },
      { code: '23503', constraint: 'unrelated_other_fk' },
      { code: '23001', constraint: undefined },
    ]) {
      const wrongConstraint = await runWithBehavior({
        mode: 'throw',
        code: badCase.code,
        constraint: badCase.constraint,
      });
      assert.equal(wrongConstraint.check.passed, false);
      assert.equal(wrongConstraint.check.sqlState, badCase.code);
      assert.equal(wrongConstraint.report.passed, false);
      assert.match(
        String(wrongConstraint.check.detail),
        badCase.constraint ? /constraint=unrelated_other_fk/ : /constraint=none/
      );
    }

    // 5. Unexpectedly successful DELETE MUST fail
    const allowedDelete = await runWithBehavior({ mode: 'succeed' });
    assert.equal(allowedDelete.check.passed, false);
    assert.equal(allowedDelete.report.passed, false);
    assert.equal(allowedDelete.check.detail, 'Expected PostgreSQL error was not raised.');
  });
});
