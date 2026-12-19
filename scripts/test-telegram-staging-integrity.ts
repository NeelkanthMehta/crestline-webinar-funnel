import 'dotenv/config';
import {
  redactIntegritySecrets,
  runTelegramStagingIntegritySuite,
} from '../server/telegramStagingIntegrity.ts';

async function main() {
  const report = await runTelegramStagingIntegritySuite(process.env);
  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const message = redactIntegritySecrets((err as Error)?.message || String(err), process.env);
  console.error(`[Telegram Staging Integrity] FAILED: ${message}`);
  process.exitCode = 1;
});
