import 'dotenv/config';
import {
  parsePrivacyStagingRunnerMode,
  runPrivacyStage3AStagingValidation,
} from '../server/privacyStagingRunner.ts';
import { redactDatabaseSecrets } from '../server/telegramStagingRunner.ts';

async function main() {
  const mode = parsePrivacyStagingRunnerMode(process.argv.slice(2));
  const result = await runPrivacyStage3AStagingValidation(mode, process.env);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  const message = redactDatabaseSecrets((err as Error)?.message || String(err), process.env);
  console.error(`[Privacy Stage 3A Runner] FAILED: ${message}`);
  process.exitCode = 1;
});
