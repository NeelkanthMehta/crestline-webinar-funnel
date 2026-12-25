import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QueryResultRow } from 'pg';
import {
  AUTHORIZED_P0D_BRANCH,
  AUTHORIZED_P0D_DATABASE,
  AUTHORIZED_P0D_ENDPOINT_ID,
  AUTHORIZED_P0D_HOST,
  type P0dSafeIdentity,
} from './p0dIntegrationRunner.ts';
import { EXPECTED_APPLICATION_TABLE_NAMES } from './p0dSchemaExpectations.ts';

/**
 * Test-only Option C audit baseline verification mechanism for P0-D harnesses.
 *
 * - Strictly test-only: never imports `dotenv` or `server/db.ts`.
 * - Never deletes, truncates, or alters immutable audit records.
 * - Never disables triggers or constraints.
 * - Requires all 22 non-audit application tables to be completely empty.
 * - Recognizes ONLY the single explicitly verified initial synthetic audit record
 *   (id=1) and subsequent individually registered synthetic records in the local
 *   Git-ignored manifest (`.p0d-audit-baseline.local`).
 * - Stores ZERO credentials, ZERO personal information, and ZERO raw Telegram user/chat IDs
 *   in the manifest (cryptographic SHA-256 fingerprint over immutable fields only).
 * - Fails closed on unexpected DB identity, missing/corrupt manifest, unexpected rows,
 *   missing expected rows, altered fingerprints, or unexpected FK mutations.
 */

export const P0D_AUDIT_TABLE_NAME = 'dl_telegram_audit_events';
export const P0D_AUDIT_BASELINE_MANIFEST_NAME = '.p0d-audit-baseline.local';
export const P0D_AUDIT_BASELINE_SCHEMA_VERSION = 1;

export const P0D_NON_AUDIT_TABLE_NAMES: readonly string[] =
  EXPECTED_APPLICATION_TABLE_NAMES.filter((name) => name !== P0D_AUDIT_TABLE_NAME);

export interface AuditEventRow {
  id: number | string;
  downline_id: number | string | null;
  telegram_account_id: number | string | null;
  verification_token_id: number | string | null;
  telegram_user_id: number | string | null;
  telegram_chat_id: number | string | null;
  event_type: string;
  actor: string;
  reason_code: string | null;
  telegram_update_id: string | null;
  details: unknown;
  created_at: Date | string;
}

export interface AuditManifestIdentity {
  branch: string;
  endpointId: string;
  hostname: string;
  database: string;
}

export interface AuthorizedAuditRecordEntry {
  id: number;
  immutableFingerprint: string;
  eventType: string;
  actor: string;
  reasonCode: string | null;
  createdAt: string;
  fkState: {
    downlineId: 'null' | 'nullable_synthetic';
    telegramAccountId: 'null' | 'nullable_synthetic';
    verificationTokenId: 'null' | 'nullable_synthetic';
  };
  origin: {
    kind: 'proprietor_verified_initial' | 'synthetic_integration_run';
    runId: string;
    checkId: string;
    recordedAt: string;
  };
}

export interface AuditBaselineManifest {
  schemaVersion: number;
  identity: AuditManifestIdentity;
  authorizedAuditRows: AuthorizedAuditRecordEntry[];
  updatedAt: string;
}

export interface AuditQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

export interface BaselineVerificationReport {
  passed: boolean;
  phase: 'preflight' | 'postcleanup';
  auditTable: typeof P0D_AUDIT_TABLE_NAME;
  nonAuditTablesChecked: number;
  nonAuditEmptyTableCount: number;
  nonAuditNonEmptyTables: Array<{ table: string; rowCount: number }>;
  expectedAuditRowCount: number;
  actualAuditRowCount: number;
  verifiedAuditRowCount: number;
  unexpectedAuditRows: Array<{
    id: number;
    eventType: string;
    actor: string;
    reasonCode: string | null;
    createdAt: string;
    fingerprintPrefix: string;
  }>;
  missingAuditIds: number[];
  alteredAuditIds: Array<{ id: number; expectedPrefix: string; actualPrefix: string }>;
  fkMismatches: Array<{ id: number; column: string; expected: string; actual: string }>;
  errors: string[];
}

export const AUTHORIZED_P0D_AUDIT_IDENTITY: Readonly<AuditManifestIdentity> = Object.freeze({
  branch: AUTHORIZED_P0D_BRANCH,
  endpointId: AUTHORIZED_P0D_ENDPOINT_ID,
  hostname: AUTHORIZED_P0D_HOST,
  database: AUTHORIZED_P0D_DATABASE,
});

function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const sortedKeys = Object.keys(rec).sort();
  return `{${sortedKeys
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(rec[key])}`)
    .join(',')}}`;
}

function normalizeIsoTimestamp(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid audit event created_at timestamp: ${String(value)}`);
  }
  return d.toISOString();
}

function normalizeBigIntOrString(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return String(value).trim();
}

export function computeAuditRowImmutableFingerprint(row: AuditEventRow): string {
  const numericId = Number(row.id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error(`Invalid audit row id: ${String(row.id)}`);
  }
  const canonicalPayload = canonicalizeJson({
    id: numericId,
    event_type: String(row.event_type),
    actor: String(row.actor),
    reason_code: row.reason_code === null || row.reason_code === undefined ? null : String(row.reason_code),
    telegram_user_id: normalizeBigIntOrString(row.telegram_user_id),
    telegram_chat_id: normalizeBigIntOrString(row.telegram_chat_id),
    telegram_update_id:
      row.telegram_update_id === null || row.telegram_update_id === undefined
        ? null
        : String(row.telegram_update_id),
    details: row.details ?? {},
    created_at: normalizeIsoTimestamp(row.created_at),
  });
  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

/**
 * The single initial immutable synthetic audit record explicitly verified from
 * the isolated DB and approved by the proprietor under Option C.
 */
export const PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW: Readonly<AuditEventRow> = Object.freeze({
  id: 1,
  downline_id: null,
  telegram_account_id: null,
  verification_token_id: null,
  telegram_user_id: '8076101010',
  telegram_chat_id: '8076101010',
  event_type: 'bot_blocked',
  actor: 'system',
  reason_code: 'TELEGRAM_BOT_BLOCKED',
  telegram_update_id: null,
  details: Object.freeze({ workflow: 'downline_lead_alert', httpStatus: 403 }),
  created_at: '2026-12-25T14:04:31.276Z',
});

export function buildInitialAuditBaselineManifest(): AuditBaselineManifest {
  const row = PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW;
  return {
    schemaVersion: P0D_AUDIT_BASELINE_SCHEMA_VERSION,
    identity: { ...AUTHORIZED_P0D_AUDIT_IDENTITY },
    authorizedAuditRows: [
      {
        id: Number(row.id),
        immutableFingerprint: computeAuditRowImmutableFingerprint(row),
        eventType: row.event_type,
        actor: row.actor,
        reasonCode: row.reason_code,
        createdAt: normalizeIsoTimestamp(row.created_at),
        fkState: {
          downlineId: 'null',
          telegramAccountId: 'null',
          verificationTokenId: 'null',
        },
        origin: {
          kind: 'proprietor_verified_initial',
          runId: 'p0-d-4-initial-verified',
          checkId: 'T4_telegram_bot_blocked_updates_account_and_audits',
          recordedAt: '2026-12-25T14:22:00.000Z',
        },
      },
    ],
    updatedAt: '2026-12-25T14:22:00.000Z',
  };
}

export function resolveDefaultManifestPath(cwd = process.cwd()): string {
  return path.resolve(cwd, P0D_AUDIT_BASELINE_MANIFEST_NAME);
}

export function assertManifestIdentityMatches(
  identity: AuditManifestIdentity,
  expected: AuditManifestIdentity = AUTHORIZED_P0D_AUDIT_IDENTITY
): void {
  if (
    identity.branch !== expected.branch ||
    identity.endpointId !== expected.endpointId ||
    identity.hostname !== expected.hostname ||
    identity.database !== expected.database
  ) {
    throw new Error(
      `Audit baseline manifest identity mismatch (got branch=${identity.branch} endpoint=${identity.endpointId} db=${identity.database}). Failing closed.`
    );
  }
}

export function assertDbIdentityMatchesAuthorized(
  identity: Pick<P0dSafeIdentity, 'branch' | 'endpointId' | 'hostname' | 'database'>
): void {
  assertManifestIdentityMatches(identity, AUTHORIZED_P0D_AUDIT_IDENTITY);
}

export function validateAuditBaselineManifest(raw: unknown): AuditBaselineManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Audit baseline manifest must be a JSON object. Failing closed.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== P0D_AUDIT_BASELINE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported audit baseline manifest schemaVersion=${String(obj.schemaVersion)}. Failing closed.`
    );
  }
  const identity = obj.identity as AuditManifestIdentity | undefined;
  if (!identity || typeof identity !== 'object') {
    throw new Error('Audit baseline manifest is missing identity binding. Failing closed.');
  }
  assertManifestIdentityMatches(identity);

  if (!Array.isArray(obj.authorizedAuditRows)) {
    throw new Error('Audit baseline manifest authorizedAuditRows must be an array. Failing closed.');
  }

  const seenIds = new Set<number>();
  const rows: AuthorizedAuditRecordEntry[] = [];
  for (const item of obj.authorizedAuditRows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Audit baseline manifest contains invalid entry. Failing closed.');
    }
    const rec = item as Record<string, unknown>;
    const id = Number(rec.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`Audit baseline manifest contains invalid id=${String(rec.id)}. Failing closed.`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Audit baseline manifest contains duplicate id=${id}. Failing closed.`);
    }
    seenIds.add(id);

    const fp = typeof rec.immutableFingerprint === 'string' ? rec.immutableFingerprint : '';
    if (!/^[0-9a-f]{64}$/.test(fp)) {
      throw new Error(`Audit baseline manifest entry id=${id} has invalid SHA-256 fingerprint. Failing closed.`);
    }

    const fkState = rec.fkState as AuthorizedAuditRecordEntry['fkState'] | undefined;
    const validFkFlag = (v: unknown) => v === 'null' || v === 'nullable_synthetic';
    if (
      !fkState ||
      !validFkFlag(fkState.downlineId) ||
      !validFkFlag(fkState.telegramAccountId) ||
      !validFkFlag(fkState.verificationTokenId)
    ) {
      throw new Error(`Audit baseline manifest entry id=${id} has invalid fkState. Failing closed.`);
    }

    const origin = rec.origin as AuthorizedAuditRecordEntry['origin'] | undefined;
    if (
      !origin ||
      (origin.kind !== 'proprietor_verified_initial' && origin.kind !== 'synthetic_integration_run') ||
      typeof origin.runId !== 'string' ||
      !origin.runId.trim() ||
      typeof origin.checkId !== 'string' ||
      !origin.checkId.trim() ||
      typeof origin.recordedAt !== 'string'
    ) {
      throw new Error(`Audit baseline manifest entry id=${id} has invalid origin metadata. Failing closed.`);
    }

    if (typeof rec.eventType !== 'string' || !rec.eventType.trim()) {
      throw new Error(`Audit baseline manifest entry id=${id} missing eventType. Failing closed.`);
    }
    if (typeof rec.actor !== 'string' || !rec.actor.trim()) {
      throw new Error(`Audit baseline manifest entry id=${id} missing actor. Failing closed.`);
    }
    if (typeof rec.createdAt !== 'string' || Number.isNaN(Date.parse(rec.createdAt))) {
      throw new Error(`Audit baseline manifest entry id=${id} missing valid createdAt. Failing closed.`);
    }

    rows.push({
      id,
      immutableFingerprint: fp,
      eventType: rec.eventType,
      actor: rec.actor,
      reasonCode: rec.reasonCode === null || rec.reasonCode === undefined ? null : String(rec.reasonCode),
      createdAt: normalizeIsoTimestamp(rec.createdAt),
      fkState: {
        downlineId: fkState.downlineId,
        telegramAccountId: fkState.telegramAccountId,
        verificationTokenId: fkState.verificationTokenId,
      },
      origin: {
        kind: origin.kind,
        runId: origin.runId,
        checkId: origin.checkId,
        recordedAt: normalizeIsoTimestamp(origin.recordedAt),
      },
    });
  }

  return {
    schemaVersion: P0D_AUDIT_BASELINE_SCHEMA_VERSION,
    identity: {
      branch: identity.branch,
      endpointId: identity.endpointId,
      hostname: identity.hostname,
      database: identity.database,
    },
    authorizedAuditRows: rows.sort((a, b) => a.id - b.id),
    updatedAt:
      typeof obj.updatedAt === 'string' && !Number.isNaN(Date.parse(obj.updatedAt))
        ? normalizeIsoTimestamp(obj.updatedAt)
        : new Date(0).toISOString(),
  };
}

export function loadAuditBaselineManifest(
  manifestPath = resolveDefaultManifestPath(),
  options: { allowBootstrapInitialOnly?: boolean } = {}
): AuditBaselineManifest {
  const baseName = path.basename(manifestPath);
  if (!baseName.endsWith('.local')) {
    throw new Error(
      `Refusing to use audit baseline manifest "${baseName}" (must end in .local so it stays git-ignored).`
    );
  }
  if (!fs.existsSync(manifestPath)) {
    if (options.allowBootstrapInitialOnly) {
      const initial = buildInitialAuditBaselineManifest();
      writeAuditBaselineManifestAtomic(initial, manifestPath);
      return initial;
    }
    throw new Error(
      `Audit baseline manifest "${baseName}" is missing. Refusing to auto-adopt existing audit rows. Failing closed.`
    );
  }
  const rawText = fs.readFileSync(manifestPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Audit baseline manifest "${baseName}" is corrupt JSON (${err instanceof Error ? err.message : String(err)}). Failing closed.`
    );
  }
  return validateAuditBaselineManifest(parsed);
}

export function writeAuditBaselineManifestAtomic(
  manifest: AuditBaselineManifest,
  manifestPath = resolveDefaultManifestPath()
): void {
  const validated = validateAuditBaselineManifest(manifest);
  const dir = path.dirname(manifestPath);
  const tmpPath = path.join(
    dir,
    `${path.basename(manifestPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, manifestPath);
}

/**
 * Registers newly generated synthetic audit rows produced by an explicitly
 * executing integration test check, persisting the updated manifest atomically
 * before subsequent tests or cleanup run.
 */
export function registerAuthorizedSyntheticAuditRows(
  rows: AuditEventRow[],
  meta: {
    identity: Pick<P0dSafeIdentity, 'branch' | 'endpointId' | 'hostname' | 'database'>;
    runId: string;
    checkId: string;
    manifestPath?: string;
    allowBootstrapInitialOnly?: boolean;
  }
): { newlyAuthorizedIds: number[]; manifest: AuditBaselineManifest } {
  assertDbIdentityMatchesAuthorized(meta.identity);
  const manifestPath = meta.manifestPath ?? resolveDefaultManifestPath();
  const manifest = loadAuditBaselineManifest(manifestPath, {
    allowBootstrapInitialOnly: meta.allowBootstrapInitialOnly ?? true,
  });

  const existingById = new Map(manifest.authorizedAuditRows.map((entry) => [entry.id, entry]));
  const newlyAuthorizedIds: number[] = [];
  const recordedAt = new Date().toISOString();

  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`Refusing to authorize invalid audit row id=${String(row.id)}.`);
    }
    const fingerprint = computeAuditRowImmutableFingerprint(row);
    const existing = existingById.get(id);
    if (existing) {
      if (existing.immutableFingerprint !== fingerprint) {
        throw new Error(
          `Audit row id=${id} fingerprint mismatch during registration (expected ${existing.immutableFingerprint.slice(0, 12)}, got ${fingerprint.slice(0, 12)}). Failing closed.`
        );
      }
      continue;
    }

    const entry: AuthorizedAuditRecordEntry = {
      id,
      immutableFingerprint: fingerprint,
      eventType: String(row.event_type),
      actor: String(row.actor),
      reasonCode:
        row.reason_code === null || row.reason_code === undefined ? null : String(row.reason_code),
      createdAt: normalizeIsoTimestamp(row.created_at),
      fkState: {
        downlineId: row.downline_id === null || row.downline_id === undefined ? 'null' : 'nullable_synthetic',
        telegramAccountId:
          row.telegram_account_id === null || row.telegram_account_id === undefined
            ? 'null'
            : 'nullable_synthetic',
        verificationTokenId:
          row.verification_token_id === null || row.verification_token_id === undefined
            ? 'null'
            : 'nullable_synthetic',
      },
      origin: {
        kind: 'synthetic_integration_run',
        runId: meta.runId,
        checkId: meta.checkId,
        recordedAt,
      },
    };
    manifest.authorizedAuditRows.push(entry);
    existingById.set(id, entry);
    newlyAuthorizedIds.push(id);
  }

  if (newlyAuthorizedIds.length > 0) {
    manifest.authorizedAuditRows.sort((a, b) => a.id - b.id);
    manifest.updatedAt = recordedAt;
    writeAuditBaselineManifestAtomic(manifest, manifestPath);
  }

  return { newlyAuthorizedIds, manifest };
}

/**
 * Compares live DB audit rows against the authorized manifest (pure verification helper).
 */
export function evaluateAuditRowsAgainstManifest(
  actualRows: AuditEventRow[],
  manifest: AuditBaselineManifest
): Pick<
  BaselineVerificationReport,
  | 'expectedAuditRowCount'
  | 'actualAuditRowCount'
  | 'verifiedAuditRowCount'
  | 'unexpectedAuditRows'
  | 'missingAuditIds'
  | 'alteredAuditIds'
  | 'fkMismatches'
> {
  const expectedById = new Map(manifest.authorizedAuditRows.map((entry) => [entry.id, entry]));
  const seenIds = new Set<number>();

  let verifiedAuditRowCount = 0;
  const unexpectedAuditRows: BaselineVerificationReport['unexpectedAuditRows'] = [];
  const alteredAuditIds: BaselineVerificationReport['alteredAuditIds'] = [];
  const fkMismatches: BaselineVerificationReport['fkMismatches'] = [];

  for (const row of actualRows) {
    const id = Number(row.id);
    seenIds.add(id);
    const actualFp = computeAuditRowImmutableFingerprint(row);
    const expected = expectedById.get(id);

    if (!expected) {
      unexpectedAuditRows.push({
        id,
        eventType: String(row.event_type),
        actor: String(row.actor),
        reasonCode:
          row.reason_code === null || row.reason_code === undefined ? null : String(row.reason_code),
        createdAt: normalizeIsoTimestamp(row.created_at),
        fingerprintPrefix: actualFp.slice(0, 12),
      });
      continue;
    }

    if (expected.immutableFingerprint !== actualFp) {
      alteredAuditIds.push({
        id,
        expectedPrefix: expected.immutableFingerprint.slice(0, 12),
        actualPrefix: actualFp.slice(0, 12),
      });
      continue;
    }

    const fkPairs: Array<{ col: string; mode: 'null' | 'nullable_synthetic'; actual: unknown }> = [
      { col: 'downline_id', mode: expected.fkState.downlineId, actual: row.downline_id },
      { col: 'telegram_account_id', mode: expected.fkState.telegramAccountId, actual: row.telegram_account_id },
      { col: 'verification_token_id', mode: expected.fkState.verificationTokenId, actual: row.verification_token_id },
    ];
    let fkOk = true;
    for (const pair of fkPairs) {
      const isNull = pair.actual === null || pair.actual === undefined;
      if (pair.mode === 'null' && !isNull) {
        fkOk = false;
        fkMismatches.push({ id, column: pair.col, expected: 'NULL', actual: 'NON_NULL' });
      }
    }

    if (fkOk) {
      verifiedAuditRowCount += 1;
    }
  }

  const missingAuditIds = manifest.authorizedAuditRows
    .map((entry) => entry.id)
    .filter((id) => !seenIds.has(id));

  return {
    expectedAuditRowCount: manifest.authorizedAuditRows.length,
    actualAuditRowCount: actualRows.length,
    verifiedAuditRowCount,
    unexpectedAuditRows,
    missingAuditIds,
    alteredAuditIds,
    fkMismatches,
  };
}

/**
 * Verifies the complete isolated DB baseline:
 * - All 22 non-audit application tables have 0 rows.
 * - `dl_telegram_audit_events` matches the exact authorized manifest (no unexpected,
 *   missing, altered, or FK-mismatched rows).
 * - Checks exact authorized database identity first.
 */
export async function verifyP0dDatabaseBaseline(
  runner: AuditQueryable,
  options: {
    phase: 'preflight' | 'postcleanup';
    identity: Pick<P0dSafeIdentity, 'branch' | 'endpointId' | 'hostname' | 'database'>;
    manifestPath?: string;
    allowBootstrapInitialOnly?: boolean;
  }
): Promise<BaselineVerificationReport> {
  assertDbIdentityMatchesAuthorized(options.identity);
  const manifestPath = options.manifestPath ?? resolveDefaultManifestPath();
  const manifest = loadAuditBaselineManifest(manifestPath, {
    allowBootstrapInitialOnly: options.allowBootstrapInitialOnly ?? true,
  });

  const nonAuditNonEmptyTables: Array<{ table: string; rowCount: number }> = [];
  for (const table of P0D_NON_AUDIT_TABLE_NAMES) {
    const cnt = await runner.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM "public"."${table}"`
    );
    const n = Number(cnt.rows[0]?.c ?? 0);
    if (n > 0) {
      nonAuditNonEmptyTables.push({ table, rowCount: n });
    }
  }

  const auditRes = await runner.query<AuditEventRow>(
    `SELECT id, downline_id, telegram_account_id, verification_token_id,
            telegram_user_id, telegram_chat_id, event_type, actor,
            reason_code, telegram_update_id, details, created_at
     FROM "public"."${P0D_AUDIT_TABLE_NAME}"
     ORDER BY id ASC`
  );

  const auditCheck = evaluateAuditRowsAgainstManifest(auditRes.rows, manifest);
  const errors: string[] = [];

  if (nonAuditNonEmptyTables.length > 0) {
    errors.push(
      `Non-audit tables not empty: ${JSON.stringify(nonAuditNonEmptyTables)}`
    );
  }
  if (auditCheck.unexpectedAuditRows.length > 0) {
    errors.push(
      `Unexpected audit rows (refusing auto-adoption; review required): ${JSON.stringify(auditCheck.unexpectedAuditRows)}`
    );
  }
  if (auditCheck.missingAuditIds.length > 0) {
    errors.push(
      `Missing expected authorized audit row IDs: ${JSON.stringify(auditCheck.missingAuditIds)}`
    );
  }
  if (auditCheck.alteredAuditIds.length > 0) {
    errors.push(
      `Altered immutable audit fingerprints: ${JSON.stringify(auditCheck.alteredAuditIds)}`
    );
  }
  if (auditCheck.fkMismatches.length > 0) {
    errors.push(
      `Unexpected audit FK state mismatches: ${JSON.stringify(auditCheck.fkMismatches)}`
    );
  }

  return {
    passed: errors.length === 0,
    phase: options.phase,
    auditTable: P0D_AUDIT_TABLE_NAME,
    nonAuditTablesChecked: P0D_NON_AUDIT_TABLE_NAMES.length,
    nonAuditEmptyTableCount: P0D_NON_AUDIT_TABLE_NAMES.length - nonAuditNonEmptyTables.length,
    nonAuditNonEmptyTables,
    ...auditCheck,
    errors,
  };
}

export function assertP0dBaselinePassed(report: BaselineVerificationReport): void {
  if (!report.passed) {
    throw new Error(
      `P0-D ${report.phase} baseline verification FAILED: ${report.errors.join(' | ')}`
    );
  }
}
