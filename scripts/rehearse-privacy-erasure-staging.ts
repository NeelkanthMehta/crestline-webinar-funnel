import 'dotenv/config';
import { runPrivacyErasureStagingRehearsal } from '../server/privacyErasureRehearsal.ts';
import { redactDatabaseSecrets } from '../server/telegramStagingRunner.ts';

async function main() {
  const report = await runPrivacyErasureStagingRehearsal(process.env);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const message = redactDatabaseSecrets((err as Error)?.message || String(err), process.env);
  console.error(`[Privacy Erasure Rehearsal] FAILED: ${message}`);
  process.exitCode = 1;
});
