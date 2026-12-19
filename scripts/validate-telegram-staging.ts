import 'dotenv/config';
import {
  parseStagingRunnerMode,
  redactDatabaseSecrets,
  runTelegramStagingValidation,
} from '../server/telegramStagingRunner.ts';

async function main() {
  const mode = parseStagingRunnerMode(process.argv.slice(2));
  const result = await runTelegramStagingValidation(mode, process.env);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  const message = redactDatabaseSecrets((err as Error)?.message || String(err), process.env);
  console.error(`[Telegram Staging Runner] FAILED: ${message}`);
  process.exitCode = 1;
});
