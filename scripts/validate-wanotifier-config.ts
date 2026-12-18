import 'dotenv/config';
import { validateWaNotifierConfig } from '../server/wanotifierConfigValidator.ts';

function main() {
  const result = validateWaNotifierConfig(process.env);
  console.log(
    JSON.stringify(
      {
        valid: result.valid,
        provider: result.provider,
        payloadMode: result.payloadMode,
        checkedWorkflows: result.checkedWorkflows,
        errors: result.errors,
        warnings: result.warnings,
      },
      null,
      2
    )
  );
  if (!result.valid) {
    process.exitCode = 1;
  }
}

main();
