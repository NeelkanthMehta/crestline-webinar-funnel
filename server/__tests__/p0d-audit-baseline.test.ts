import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  assertP0dBaselinePassed,
  AUTHORIZED_P0D_AUDIT_IDENTITY,
  buildInitialAuditBaselineManifest,
  computeAuditRowImmutableFingerprint,
  evaluateAuditRowsAgainstManifest,
  loadAuditBaselineManifest,
  P0D_NON_AUDIT_TABLE_NAMES,
  PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW,
  registerAuthorizedSyntheticAuditRows,
  verifyP0dDatabaseBaseline,
  writeAuditBaselineManifestAtomic,
  type AuditEventRow,
} from '../p0dAuditBaseline.ts';

const tempDirs: string[] = [];
function makeTempManifestPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0d-audit-baseline-'));
  tempDirs.push(dir);
  return path.join(dir, '.p0d-audit-baseline.local');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P0-D Option C audit baseline guard', () => {
  it('checks all 22 non-audit tables and excludes dl_telegram_audit_events', () => {
    assert.equal(P0D_NON_AUDIT_TABLE_NAMES.length, 22);
    assert.equal(P0D_NON_AUDIT_TABLE_NAMES.includes('dl_telegram_audit_events'), false);
  });

  it('produces deterministic SHA-256 fingerprint independent of details key order', () => {
    const rowA: AuditEventRow = {
      ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW,
      details: { workflow: 'downline_lead_alert', httpStatus: 403 },
    };
    const rowB: AuditEventRow = {
      ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW,
      details: { httpStatus: 403, workflow: 'downline_lead_alert' },
    };
    const fpA = computeAuditRowImmutableFingerprint(rowA);
    const fpB = computeAuditRowImmutableFingerprint(rowB);
    assert.match(fpA, /^[0-9a-f]{64}$/);
    assert.equal(fpA, fpB);
  });

  it('bootstraps manifest with ONLY the verified initial row and contains no raw Telegram IDs or secrets', () => {
    const manifestPath = makeTempManifestPath();
    const manifest = loadAuditBaselineManifest(manifestPath, { allowBootstrapInitialOnly: true });
    assert.equal(manifest.authorizedAuditRows.length, 1);
    assert.equal(manifest.authorizedAuditRows[0].id, 1);
    assert.deepEqual(manifest.identity, AUTHORIZED_P0D_AUDIT_IDENTITY);

    const raw = fs.readFileSync(manifestPath, 'utf8');
    assert.equal(raw.includes('8076101010'), false);
    assert.equal(raw.includes('postgres://'), false);
    assert.equal(raw.includes('password'), false);
  });

  it('fails closed when manifest is missing and bootstrap is disabled', () => {
    const manifestPath = makeTempManifestPath();
    assert.throws(
      () => loadAuditBaselineManifest(manifestPath, { allowBootstrapInitialOnly: false }),
      /missing.*Refusing to auto-adopt/i
    );
  });

  it('rejects manifest filenames that are not .local git-ignored', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0d-audit-badname-'));
    tempDirs.push(dir);
    assert.throws(
      () => loadAuditBaselineManifest(path.join(dir, 'baseline.json')),
      /must end in \.local/i
    );
  });

  it('fails closed on unexpected DB identity', async () => {
    const manifestPath = makeTempManifestPath();
    writeAuditBaselineManifestAtomic(buildInitialAuditBaselineManifest(), manifestPath);

    await assert.rejects(
      () =>
        verifyP0dDatabaseBaseline(
          { query: async () => ({ rows: [], rowCount: 0 }) },
          {
            phase: 'preflight',
            identity: {
              branch: 'production',
              endpointId: 'ep-cold-math-biqzbepv',
              hostname: 'ep-cold-math-biqzbepv.neon.tech',
              database: 'neondb',
            },
            manifestPath,
          }
        ),
      /identity mismatch/i
    );
  });

  it('fails closed on unexpected audit rows (no auto-adoption after interrupted runs)', () => {
    const manifest = buildInitialAuditBaselineManifest();
    const extraRow: AuditEventRow = {
      ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW,
      id: 2,
      created_at: '2026-12-25T15:00:00.000Z',
    };
    const res = evaluateAuditRowsAgainstManifest(
      [PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW, extraRow],
      manifest
    );
    assert.equal(res.expectedAuditRowCount, 1);
    assert.equal(res.actualAuditRowCount, 2);
    assert.equal(res.verifiedAuditRowCount, 1);
    assert.equal(res.unexpectedAuditRows.length, 1);
    assert.equal(res.unexpectedAuditRows[0].id, 2);
  });

  it('fails closed on missing expected rows, altered fingerprints, and unexpected FK changes', () => {
    const manifest = buildInitialAuditBaselineManifest();

    const missing = evaluateAuditRowsAgainstManifest([], manifest);
    assert.deepEqual(missing.missingAuditIds, [1]);

    const altered = evaluateAuditRowsAgainstManifest(
      [{ ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW, reason_code: 'TAMPERED' }],
      manifest
    );
    assert.equal(altered.alteredAuditIds.length, 1);
    assert.equal(altered.alteredAuditIds[0].id, 1);

    const fkBad = evaluateAuditRowsAgainstManifest(
      [{ ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW, downline_id: 999 }],
      manifest
    );
    assert.equal(fkBad.fkMismatches.length, 1);
    assert.equal(fkBad.fkMismatches[0].column, 'downline_id');
  });

  it('registers newly generated synthetic audit rows atomically and permits ON DELETE SET NULL', () => {
    const manifestPath = makeTempManifestPath();
    writeAuditBaselineManifestAtomic(buildInitialAuditBaselineManifest(), manifestPath);

    const newRow: AuditEventRow = {
      id: 2,
      downline_id: 55,
      telegram_account_id: 77,
      verification_token_id: null,
      telegram_user_id: '8999000111',
      telegram_chat_id: '8999000111',
      event_type: 'bot_blocked',
      actor: 'system',
      reason_code: 'TELEGRAM_BOT_BLOCKED',
      telegram_update_id: null,
      details: { workflow: 'downline_lead_alert', httpStatus: 403 },
      created_at: '2026-12-25T16:00:00.000Z',
    };

    const reg = registerAuthorizedSyntheticAuditRows([newRow], {
      identity: AUTHORIZED_P0D_AUDIT_IDENTITY,
      runId: 'test_run_1',
      checkId: 'T4_check',
      manifestPath,
    });
    assert.deepEqual(reg.newlyAuthorizedIds, [2]);

    // After cleanup deletes parent fixtures, FKs become NULL via ON DELETE SET NULL
    const cleanedRow: AuditEventRow = {
      ...newRow,
      downline_id: null,
      telegram_account_id: null,
    };
    const loaded = loadAuditBaselineManifest(manifestPath, { allowBootstrapInitialOnly: false });
    const evalRes = evaluateAuditRowsAgainstManifest(
      [PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW, cleanedRow],
      loaded
    );
    assert.equal(evalRes.expectedAuditRowCount, 2);
    assert.equal(evalRes.verifiedAuditRowCount, 2);
    assert.equal(evalRes.unexpectedAuditRows.length, 0);
    assert.equal(evalRes.missingAuditIds.length, 0);
    assert.equal(evalRes.alteredAuditIds.length, 0);
    assert.equal(evalRes.fkMismatches.length, 0);

    // Re-registering tampered row with same ID fails closed
    assert.throws(
      () =>
        registerAuthorizedSyntheticAuditRows([{ ...newRow, reason_code: 'DIFFERENT' }], {
          identity: AUTHORIZED_P0D_AUDIT_IDENTITY,
          runId: 'test_run_2',
          checkId: 'T4_check',
          manifestPath,
        }),
      /fingerprint mismatch/i
    );
  });

  it('verifyP0dDatabaseBaseline fails when any of the 22 non-audit tables is non-empty', async () => {
    const manifestPath = makeTempManifestPath();
    writeAuditBaselineManifestAtomic(buildInitialAuditBaselineManifest(), manifestPath);

    const report = await verifyP0dDatabaseBaseline(
      {
        query: (async (sql: string) => {
          if (sql.includes('"leads"')) {
            return { rows: [{ c: '1' }], rowCount: 1 };
          }
          if (sql.includes('dl_telegram_audit_events')) {
            return { rows: [{ ...PROPRIETOR_VERIFIED_INITIAL_AUDIT_ROW }], rowCount: 1 };
          }
          return { rows: [{ c: '0' }], rowCount: 1 };
        }) as unknown as import('../p0dAuditBaseline.ts').AuditQueryable['query'],
      },
      {
        phase: 'postcleanup',
        identity: AUTHORIZED_P0D_AUDIT_IDENTITY,
        manifestPath,
      }
    );

    assert.equal(report.passed, false);
    assert.equal(report.nonAuditNonEmptyTables.length, 1);
    assert.equal(report.nonAuditNonEmptyTables[0].table, 'leads');
    assert.throws(() => assertP0dBaselinePassed(report), /Non-audit tables not empty/i);
  });
});
