import path from 'node:path';
import {
  P0D_ENV_FILE_NAME,
  parseP0dRunnerMode,
  redactP0dSecrets,
  runP0dReadOnlyInspection,
} from '../server/p0dIntegrationRunner.ts';

/**
 * Isolated P0-D.1 read-only database inspection CLI.
 *
 * Intentionally does NOT import `dotenv/config` or `server/db.ts`.
 * Explicitly reads ONLY `P0D_TEST_DATABASE_URL` from `.env.p0d.local`.
 */
async function main() {
  parseP0dRunnerMode(process.argv.slice(2));
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const report = await runP0dReadOnlyInspection({ envFilePath });

  console.log(JSON.stringify(report, null, 2));

  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const message = redactP0dSecrets(err instanceof Error ? err.message : String(err));
  console.error(`[P0-D.1 Inspector] FAILED: ${message}`);
  process.exitCode = 1;
});
