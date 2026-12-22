import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';
import {
  applyPrivacyStage3AMigration,
} from '../server/privacyMigration.ts';
import {
  PRIVACY_STAGE3A_LOCK_TIMEOUT_MS,
  PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS,
} from '../server/privacyStagingRunner.ts';
import { inspectPrivacyStage3ASchema } from '../server/privacySchemaCheck.ts';

/**
 * Explicit Privacy Stage 3A additive PostgreSQL migration.
 * Shares DDL with `scripts/validate-privacy-staging.ts` via `server/privacyMigration.ts`.
 * `server/db.ts` (`initDb()`) does NOT execute this DDL automatically on startup.
 *
 * WARNING: Targets `DATABASE_URL` directly. Do NOT use for staging.
 * For staging validation against `STAGING_DATABASE_URL`, use:
 *   npm run db:privacy:staging:inspect
 *   npm run db:privacy:staging:migrate   (requires ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION=true)
 *   npm run db:privacy:staging:verify
 *   npm run db:privacy:staging:integrity (requires ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS=true)
 */
async function main() {
  console.log('Running Crestline Privacy Stage 3A additive schema migration...');
  const verification = await withTransaction(async (client) => {
    await client.query(`SET LOCAL lock_timeout = '${PRIVACY_STAGE3A_LOCK_TIMEOUT_MS}ms'`);
    await client.query(
      `SET LOCAL statement_timeout = '${PRIVACY_STAGE3A_STATEMENT_TIMEOUT_MS}ms'`
    );
    await applyPrivacyStage3AMigration(client);
    const report = await inspectPrivacyStage3ASchema(client);
    if (!report.verified) {
      throw new Error(
        `Stage 3A migration verification failed. Missing/invalid: ${report.missing.join(', ')}`
      );
    }
    return report;
  });
  console.log(
    `Crestline Privacy Stage 3A additive schema migration completed and verified (tables=${verification.tables.length}, indexes=${verification.indexes.length}).`
  );
}

main()
  .catch((err) => {
    console.error('Crestline Privacy Stage 3A migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
