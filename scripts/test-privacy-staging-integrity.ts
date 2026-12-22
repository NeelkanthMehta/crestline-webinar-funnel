import 'dotenv/config';
import {
  runPrivacyStage3AStagingIntegritySuite,
} from '../server/privacyStagingIntegrity.ts';
import { redactDatabaseSecrets } from '../server/telegramStagingRunner.ts';

async function main() {
  const report = await runPrivacyStage3AStagingIntegritySuite(process.env);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const message = redactDatabaseSecrets((err as Error)?.message || String(err), process.env);
  console.error(`[Privacy Stage 3A Integrity] FAILED: ${message}`);
  process.exitCode = 1;
});
