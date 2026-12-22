import crypto from 'node:crypto';
import { Client, type ClientConfig } from 'pg';
import { inspectPrivacyStage3ASchema } from './privacySchemaCheck.ts';
import {
  validatePrivacyStagingDatabaseEnv,
  type SafePrivacyStagingIdentity,
} from './privacyStagingRunner.ts';
import {
  EXPECTED_STAGING_DB_NAME,
  redactDatabaseSecrets,
} from './telegramStagingRunner.ts';
import type { StagingClientLike } from './telegramStagingIntegrity.ts';

export const PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV =
  'ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS';

export const EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT =
  'privacy_external_followups_privacy_request_id_fkey';
export const EXTERNAL_FOLLOWUP_RESTRICT_SQLSTATES: ReadonlySet<string> = new Set([
  '23001',
  '23503',
]);

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

export interface PrivacyIntegrityCheckResult {
  id: string;
  label: string;
  passed: boolean;
  sqlState?: string | null;
  detail?: string;
}

export interface PrivacyStagingIntegrityReport {
  identity: SafePrivacyStagingIdentity;
  databaseName: string;
  pgVersion: string;
  preflightPassed: boolean;
  rolledBack: boolean;
  passed: boolean;
  checks: PrivacyIntegrityCheckResult[];
}

export interface PrivacyStagingIntegrityDeps {
  createClient?: (config: ClientConfig) => StagingClientLike;
  logger?: Pick<typeof console, 'log' | 'error'>;
  syntheticRunId?: string;
  cleanupTimeoutMs?: number;
}

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
}

function getSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as PgErrorShape).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function getPgConstraint(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const constraint = (err as PgErrorShape).constraint;
  return typeof constraint === 'string' && constraint.trim() ? constraint.trim() : null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function sanitizeErrorSummary(
  err: unknown,
  env: Record<string, string | undefined>
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactDatabaseSecrets(raw, env).replace(/\s+/g, ' ').trim().slice(0, 220);
}

/**
 * Staging-only, explicitly authorised, ROLLBACK-only behavioral integrity suite
 * for Privacy Stage 3A schema constraints, foreign keys, and append-only audit trigger.
 *
 * Safety invariants:
 * - Requires `ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS=true` (exact match).
 * - Reuses `validatePrivacyStagingDatabaseEnv()` (direct non-pooler Neon endpoint,
 *   TLS verification, explicit `EXPECTED_STAGING_ENDPOINT_ID`, independent
 *   `PRODUCTION_DATABASE_ENDPOINT_ID` check, no fallback to `DATABASE_URL`).
 * - Uses isolated synthetic fixtures keyed by a unique random runId; never touches
 *   existing Lead records.
 * - Uses `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` around expected constraint errors.
 * - Unconditionally executes `ROLLBACK` in `finally` (destroying socket if teardown hangs).
 * - Non-transactional side effect: PostgreSQL `SERIAL` sequence advancement
 *   (`leads_id_seq`, `telemetry_events_id_seq`, `privacy_requests_id_seq`,
 *   `privacy_holds_id_seq`, `privacy_audit_events_id_seq`) is non-transactional
 *   and does not roll back. Synthetic rows are rolled back and existing rows
 *   remain untouched; harmless ID gaps may result. Sequences are NOT reset.
 */
export async function runPrivacyStage3AStagingIntegritySuite(
  env: Record<string, string | undefined> = process.env,
  deps: PrivacyStagingIntegrityDeps = {}
): Promise<PrivacyStagingIntegrityReport> {
  if (env[PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to run staging behavioral integrity tests without explicit opt-in: set ${PRIVACY_STAGE3A_INTEGRITY_OPT_IN_ENV}=true.`
    );
  }

  const logger = deps.logger ?? console;
  const { stagingConnectionString, identity } = validatePrivacyStagingDatabaseEnv(env, 'inspect');
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const runId = deps.syntheticRunId ?? crypto.randomBytes(6).toString('hex');
  const nowIso = new Date().toISOString();

  logger.log(
    `[Privacy Stage 3A Integrity] host=${identity.hostname} database=${identity.database} pooler=${identity.isPooler} runId=${runId}`
  );

  const clientConfig: ClientConfig = {
    connectionString: stagingConnectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000,
    query_timeout: 12_000,
  };
  const createClient =
    deps.createClient ??
    ((cfg: ClientConfig): StagingClientLike => {
      const pgClient = new Client(cfg);
      return {
        connect: () => pgClient.connect(),
        query: (text, params) => pgClient.query(text, params),
        end: () => pgClient.end(),
        destroy: () => {
          const stream = (pgClient as unknown as { connection?: { stream?: { destroy?: () => void } } })
            .connection?.stream;
          stream?.destroy?.();
        },
      };
    });
  const client: StagingClientLike = createClient(clientConfig);

  const checks: PrivacyIntegrityCheckResult[] = [];
  let databaseName = '';
  let pgVersion = '';
  let preflightPassed = false;
  let txOpen = false;
  let rolledBack = false;

  const expectErrorInSavepoint = async (
    savepointName: string,
    id: string,
    label: string,
    action: () => Promise<void>,
    validateErr: (err: unknown) => { ok: boolean; detail?: string }
  ): Promise<void> => {
    await client.query(`SAVEPOINT ${savepointName}`);
    try {
      await action();
      await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await client.query(`RELEASE SAVEPOINT ${savepointName}`);
      checks.push({
        id,
        label,
        passed: false,
        detail: 'Expected PostgreSQL error was not raised.',
      });
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await client.query(`RELEASE SAVEPOINT ${savepointName}`);
      const sqlState = getSqlState(err);
      const outcome = validateErr(err);
      checks.push({
        id,
        label,
        passed: outcome.ok,
        sqlState,
        detail: outcome.detail ?? (outcome.ok ? 'Rejected as expected.' : sanitizeErrorSummary(err, env)),
      });
    }
  };

  try {
    await client.connect();

    const metaRes = await client.query<{ database_name: string; pg_version: string }>(
      'SELECT current_database() AS database_name, version() AS pg_version'
    );
    databaseName = metaRes.rows[0]?.database_name || '';
    pgVersion = metaRes.rows[0]?.pg_version || '';

    if (databaseName !== EXPECTED_STAGING_DB_NAME) {
      throw new Error(
        `Connected database "${databaseName || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
      );
    }

    const schemaReport = await inspectPrivacyStage3ASchema(client);
    preflightPassed = schemaReport.verified;
    checks.push({
      id: 'preflight_schema',
      label: 'Read-only Privacy Stage 3A schema preflight passed',
      passed: schemaReport.verified,
      detail: schemaReport.verified
        ? `tables=${schemaReport.tables.length}, indexes=${schemaReport.indexes.length}, fks=${schemaReport.foreignKeys.length}`
        : `missing=${schemaReport.missing.join(', ')}`,
    });

    if (!schemaReport.verified) {
      return {
        identity,
        databaseName,
        pgVersion,
        preflightPassed: false,
        rolledBack: true,
        passed: false,
        checks,
      };
    }

    await client.query('BEGIN');
    txOpen = true;
    await client.query(`SET LOCAL lock_timeout = '${DEFAULT_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${DEFAULT_STATEMENT_TIMEOUT_MS}ms'`);

    // Create isolated synthetic fixtures only (rolled back unconditionally).
    const leadRes = await client.query<{ id: number }>(
      `INSERT INTO leads (
         session_id, name, age, age_bracket, sex, location, city_tier, phone,
         ref_id, utm_source, utm_campaign, utm_content, booking_status, created_at,
         last_meaningful_interaction_at, relationship_active
       ) VALUES ($1, $2, 30, '25-34', 'Other', 'Synthetic City', 'Tier 3 / Other', $3,
                 'DIRECT', 'integrity_test', 'stage3a2', 'synthetic', 'lead', $4, NULL, FALSE)
       RETURNING id`,
      [`__priv3a_int_${runId}`, 'Synthetic Privacy Test', '9000000000', nowIso]
    );
    const leadId = leadRes.rows[0].id;

    const telRes = await client.query<{ id: number }>(
      `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
       VALUES ($1, $2, 'lpv', $3)
       RETURNING id`,
      [`__priv3a_int_${runId}`, leadId, nowIso]
    );
    const telemetryId = telRes.rows[0].id;

    const reqRes = await client.query<{ id: number }>(
      `INSERT INTO privacy_requests (
         request_ref, subject_lead_id, request_type, status, source, created_by_ref
       ) VALUES ($1, $2, 'erasure', 'open', 'synthetic_integrity_test', 'integrity_runner')
       RETURNING id`,
      [`PRQ-INT-${runId}`, leadId]
    );
    const requestId = reqRes.rows[0].id;

    await client.query(
      `INSERT INTO privacy_external_followups (
         privacy_request_id, provider, status, notes_sanitized
       ) VALUES ($1, 'wanotifier', 'pending_local_erasure', 'synthetic')`,
      [requestId]
    );

    const holdRes = await client.query<{ id: number }>(
      `INSERT INTO privacy_holds (
         hold_ref, scope_type, lead_id, privacy_request_id, hold_type, status,
         reason_code, placed_by_ref, released_at
       ) VALUES ($1, 'lead', $2, $3, 'legal_compliance', 'active', 'SYNTHETIC_CHECK', 'integrity_runner', NULL)
       RETURNING id`,
      [`HOLD-INT-ACTIVE-${runId}`, leadId, requestId]
    );
    const activeHoldId = holdRes.rows[0].id;

    // Valid released hold succeeds
    await client.query(
      `INSERT INTO privacy_holds (
         hold_ref, scope_type, lead_id, privacy_request_id, hold_type, status,
         reason_code, placed_by_ref, released_at, released_by_ref
       ) VALUES ($1, 'lead', $2, $3, 'legal_compliance', 'released', 'SYNTHETIC_CHECK', 'integrity_runner', NOW(), 'integrity_runner')`,
      [`HOLD-INT-RELEASED-${runId}`, leadId, requestId]
    );
    checks.push({
      id: 'hold_allow_valid_states',
      label: 'Valid active and released privacy_holds rows accepted',
      passed: true,
    });

    const auditRes = await client.query<{ id: number }>(
      `INSERT INTO privacy_audit_events (
         privacy_request_id, privacy_hold_id, subject_lead_id,
         event_type, actor_type, actor_ref, outcome, details
       ) VALUES ($1, $2, $3, 'request_created', 'system', 'integrity_runner', 'ok', '{}'::jsonb)
       RETURNING id`,
      [requestId, activeHoldId, leadId]
    );
    const auditId = auditRes.rows[0].id;

    // 1. Hold constraint: active with released_at MUST fail (23514)
    await expectErrorInSavepoint(
      'sp_hold_active_released_at',
      'hold_reject_active_with_released_at',
      'chk_privacy_holds_release_state rejects active hold with released_at set',
      async () => {
        await client.query(
          `INSERT INTO privacy_holds (
             hold_ref, scope_type, hold_type, status, reason_code, placed_by_ref, released_at
           ) VALUES ($1, 'global', 'legal_compliance', 'active', 'BAD', 'integrity_runner', NOW())`,
          [`HOLD-INT-BAD1-${runId}`]
        );
      },
      (err) => ({
        ok:
          getSqlState(err) === '23514' &&
          getPgConstraint(err) === 'chk_privacy_holds_release_state',
      })
    );

    // 2. Hold constraint: released with NULL released_at MUST fail (23514)
    await expectErrorInSavepoint(
      'sp_hold_released_no_ts',
      'hold_reject_released_without_released_at',
      'chk_privacy_holds_release_state rejects released hold without released_at',
      async () => {
        await client.query(
          `INSERT INTO privacy_holds (
             hold_ref, scope_type, hold_type, status, reason_code, placed_by_ref, released_at
           ) VALUES ($1, 'global', 'legal_compliance', 'released', 'BAD', 'integrity_runner', NULL)`,
          [`HOLD-INT-BAD2-${runId}`]
        );
      },
      (err) => ({
        ok:
          getSqlState(err) === '23514' &&
          getPgConstraint(err) === 'chk_privacy_holds_release_state',
      })
    );

    // 3. Audit trigger: DELETE MUST fail (P0001)
    await expectErrorInSavepoint(
      'sp_audit_delete',
      'audit_reject_delete',
      'trg_privacy_audit_immutable rejects DELETE on privacy_audit_events',
      async () => {
        await client.query('DELETE FROM privacy_audit_events WHERE id = $1', [auditId]);
      },
      (err) => ({
        ok: getSqlState(err) === 'P0001' && /DELETE is forbidden/i.test(String(err)),
      })
    );

    // 4. Audit trigger: UPDATE of immutable column MUST fail (P0001)
    await expectErrorInSavepoint(
      'sp_audit_update_immutable',
      'audit_reject_immutable_update',
      'trg_privacy_audit_immutable rejects UPDATE of immutable columns',
      async () => {
        await client.query(
          "UPDATE privacy_audit_events SET outcome = 'tampered' WHERE id = $1",
          [auditId]
        );
      },
      (err) => ({
        ok: getSqlState(err) === 'P0001' && /immutable columns cannot be modified/i.test(String(err)),
      })
    );

    // 5. Audit trigger: NULLing subject_lead_id while parent lead still exists MUST fail (P0001)
    await expectErrorInSavepoint(
      'sp_audit_null_fk_parent_exists',
      'audit_reject_fk_null_while_parent_exists',
      'trg_privacy_audit_immutable rejects nullifying subject_lead_id while parent lead exists',
      async () => {
        await client.query(
          'UPDATE privacy_audit_events SET subject_lead_id = NULL WHERE id = $1',
          [auditId]
        );
      },
      (err) => ({
        ok: getSqlState(err) === 'P0001' && /cannot be modified while parent exists/i.test(String(err)),
      })
    );

    // 6. External followup ON DELETE RESTRICT MUST block deleting parent privacy_requests.
    //    PostgreSQL (including Neon PostgreSQL 18.7) raises SQLSTATE 23001
    //    (restrict_violation) for immediate ON DELETE RESTRICT violations.
    //    SQLSTATE 23503 (foreign_key_violation) is also accepted strictly when the error
    //    originates from the exact expected FK constraint; preflight_schema separately
    //    enforces confdeltype = 'r' (RESTRICT).
    await expectErrorInSavepoint(
      'sp_followup_restrict',
      'external_followup_restrict_delete',
      'privacy_external_followups ON DELETE RESTRICT blocks deleting privacy_requests',
      async () => {
        await client.query('DELETE FROM privacy_requests WHERE id = $1', [requestId]);
      },
      (err) => {
        const sqlState = getSqlState(err);
        const constraint = getPgConstraint(err);
        const isExpectedConstraint =
          constraint === EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT;
        const isExpectedSqlState =
          sqlState !== null && EXTERNAL_FOLLOWUP_RESTRICT_SQLSTATES.has(sqlState);
        if (isExpectedSqlState && isExpectedConstraint) {
          return {
            ok: true,
            detail: `Rejected as expected by constraint ${EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT} (SQLSTATE ${sqlState}).`,
          };
        }
        const safeConstraint = constraint
          ? redactDatabaseSecrets(constraint, env).replace(/\s+/g, ' ').trim().slice(0, 120)
          : 'none';
        return {
          ok: false,
          detail: `Expected SQLSTATE 23001/23503 on constraint ${EXTERNAL_FOLLOWUP_PRIVACY_REQUEST_FK_CONSTRAINT}, got SQLSTATE=${sqlState ?? 'none'} constraint=${safeConstraint}: ${sanitizeErrorSummary(err, env)}`,
        };
      }
    );

    // 7. Deleting synthetic parent lead preserves telemetry_events (lead_id = NULL)
    //    AND permits privacy_audit_events.subject_lead_id = NULL (ON DELETE SET NULL).
    await client.query('DELETE FROM leads WHERE id = $1', [leadId]);
    const telAfterRes = await client.query<{ lead_id: number | null }>(
      'SELECT lead_id FROM telemetry_events WHERE id = $1',
      [telemetryId]
    );
    const auditAfterRes = await client.query<{ subject_lead_id: number | null }>(
      'SELECT subject_lead_id FROM privacy_audit_events WHERE id = $1',
      [auditId]
    );
    const telPreserved =
      telAfterRes.rows.length === 1 && telAfterRes.rows[0].lead_id === null;
    const auditFkNullified =
      auditAfterRes.rows.length === 1 && auditAfterRes.rows[0].subject_lead_id === null;

    checks.push({
      id: 'telemetry_preserved_on_lead_delete',
      label: 'Deleting synthetic lead preserves telemetry_events with lead_id = NULL',
      passed: telPreserved,
      detail: telPreserved ? 'telemetry row preserved and unlinked.' : 'telemetry row missing or not nullified.',
    });
    checks.push({
      id: 'audit_fk_nullified_on_parent_delete',
      label: 'Deleting synthetic lead preserves privacy_audit_events with subject_lead_id = NULL',
      passed: auditFkNullified,
      detail: auditFkNullified ? 'audit row preserved and unlinked.' : 'audit row missing or not nullified.',
    });
  } catch (err) {
    checks.push({
      id: 'runner_execution',
      label: 'Integrity runner completed without unexpected errors',
      passed: false,
      sqlState: getSqlState(err),
      detail: sanitizeErrorSummary(err, env),
    });
  } finally {
    if (txOpen) {
      try {
        await withTimeout(client.query('ROLLBACK'), cleanupTimeoutMs, 'ROLLBACK');
        rolledBack = true;
      } catch (rollbackErr) {
        logger.error(
          `[Privacy Stage 3A Integrity] ROLLBACK failed/timed out: ${sanitizeErrorSummary(rollbackErr, env)}`
        );
        try {
          client.destroy?.();
        } catch {
          // ignore destroy error
        }
      }
    } else {
      rolledBack = true;
    }

    try {
      await withTimeout(client.end(), cleanupTimeoutMs, 'client.end()');
    } catch {
      try {
        client.destroy?.();
      } catch {
        // ignore destroy error
      }
    }
  }

  const passed = preflightPassed && rolledBack && checks.length > 0 && checks.every((c) => c.passed);
  return {
    identity,
    databaseName,
    pgVersion,
    preflightPassed,
    rolledBack,
    passed,
    checks,
  };
}
