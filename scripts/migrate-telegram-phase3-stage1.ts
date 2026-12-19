import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';
import { applyTelegramStage1Migration } from '../server/telegramMigration.ts';

/**
 * Phase 3, Stage 1 additive PostgreSQL migration for DL Telegram Bot foundation.
 * Shares DDL with `server/db.ts` and `scripts/validate-telegram-staging.ts` via
 * `server/telegramMigration.ts`.
 *
 * WARNING: Targets `DATABASE_URL` directly. For staging validation against
 * `STAGING_DATABASE_URL`, use `npm run db:telegram:staging:inspect` and
 * `npm run db:telegram:staging:migrate` instead.
 */
async function main() {
  console.log('Running Crestline Telegram Phase 3 Stage 1 additive schema migration...');
  await withTransaction(async (client) => {
    await applyTelegramStage1Migration(client);
  });
  console.log('Crestline Telegram Phase 3 Stage 1 additive schema migration completed.');
}

main()
  .catch((err) => {
    console.error('Crestline Telegram Phase 3 Stage 1 migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
