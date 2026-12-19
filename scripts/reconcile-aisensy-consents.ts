/**
 * HISTORICAL ONE-TIME UTILITY: Imports legacy pre-retirement AiSensy consent CSV/JSON exports
 * into PostgreSQL `whatsapp_consents` / `whatsapp_opt_outs` (Lead-only).
 * AiSensy has been permanently retired; retained solely for historical export reconciliation.
 */
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeJsonConsentRecords,
  parseAiSensyConsentCsv,
  reconcileAiSensyConsents,
} from '../server/consentReconciliation.ts';
import { closePool } from '../server/db.ts';

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const fileArg = args.find((arg) => arg.startsWith('--file='));
  const filePath = fileArg ? fileArg.slice('--file='.length).trim() : '';

  if (!filePath) {
    console.error(
      'Usage: npm run db:reconcile:consent -- --file=<path-to-export.csv|json> [--dry-run]'
    );
    process.exitCode = 1;
    return;
  }

  const resolvedPath = path.resolve(process.cwd(), filePath);
  const raw = await fs.readFile(resolvedPath, 'utf8');
  const records = resolvedPath.toLowerCase().endsWith('.json')
    ? normalizeJsonConsentRecords(JSON.parse(raw) as unknown[])
    : parseAiSensyConsentCsv(raw);

  const summary = await reconcileAiSensyConsents(records, { dryRun });
  console.log('[Consent Reconciliation] Completed:', JSON.stringify(summary));
}

main()
  .catch((err) => {
    console.error('[Consent Reconciliation] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
