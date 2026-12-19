/**
 * Explicit operational CLI utility for Telegram Bot identity verification and webhook management.
 *
 * Usage (explicit invocation only — never run automatically on startup):
 *   npm run telegram:bot:me
 *   npm run telegram:webhook:info
 *   tsx scripts/telegram-bot-ops.ts --action=set-webhook --url=https://<host>/api/webhooks/telegram --confirm=yes
 *   tsx scripts/telegram-bot-ops.ts --action=delete-webhook --confirm=yes
 *
 * Safety invariants:
 * - Validates required configuration before contacting Telegram.
 * - Requires explicit `--confirm=yes` for mutating actions (`set-webhook`, `delete-webhook`).
 * - Redacts TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from all output.
 * - Never touches PostgreSQL or modifies environment variables.
 */

import 'dotenv/config';
import { createTelegramBotClient } from '../server/telegram.ts';
import { redactTelegramSecrets, validateTelegramConfig } from '../server/telegramConfig.ts';

type OpsAction = 'me' | 'webhook-info' | 'set-webhook' | 'delete-webhook';

function parseArgs(argv: string[]): {
  action: OpsAction | null;
  url: string | null;
  confirm: boolean;
  dropPending: boolean;
} {
  let action: OpsAction | null = null;
  let url: string | null = null;
  let confirm = false;
  let dropPending = false;

  for (const arg of argv) {
    if (arg.startsWith('--action=')) {
      const value = arg.slice('--action='.length).trim() as OpsAction;
      if (['me', 'webhook-info', 'set-webhook', 'delete-webhook'].includes(value)) {
        action = value;
      }
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length).trim();
    } else if (arg === '--confirm=yes') {
      confirm = true;
    } else if (arg === '--drop-pending=true') {
      dropPending = true;
    }
  }

  return { action, url, confirm, dropPending };
}

function fail(message: string): never {
  console.error(`[telegram-bot-ops] ERROR: ${redactTelegramSecrets(message)}`);
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.action) {
    fail(
      'Missing or invalid --action. Use one of: me, webhook-info, set-webhook, delete-webhook.'
    );
  }

  const cfg = validateTelegramConfig(process.env);
  if (!cfg.botTokenConfigured || cfg.errors.some((e) => e.includes('TELEGRAM_BOT_TOKEN'))) {
    fail('TELEGRAM_BOT_TOKEN is missing or invalid.');
  }

  const client = createTelegramBotClient({ getEnv: () => process.env });

  if (args.action === 'me') {
    const res = await client.getMe();
    if (!res.ok) {
      fail(`getMe failed (${res.errorCode}): ${res.errorMessage}`);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'me',
          bot: {
            id: res.result.id,
            username: res.result.username ?? null,
            first_name: res.result.first_name,
            is_bot: res.result.is_bot,
            can_join_groups: res.result.can_join_groups ?? null,
          },
          configuredUsername: cfg.botUsername,
          usernameMatchesConfig:
            Boolean(cfg.botUsername && res.result.username) &&
            cfg.botUsername!.toLowerCase() === res.result.username!.toLowerCase(),
        },
        null,
        2
      )
    );
    return;
  }

  if (args.action === 'webhook-info') {
    const res = await client.getWebhookInfo();
    if (!res.ok) {
      fail(`getWebhookInfo failed (${res.errorCode}): ${res.errorMessage}`);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'webhook-info',
          webhook: {
            url: res.result.url || null,
            has_custom_certificate: res.result.has_custom_certificate,
            pending_update_count: res.result.pending_update_count,
            max_connections: res.result.max_connections ?? null,
            allowed_updates: res.result.allowed_updates ?? null,
            last_error_date: res.result.last_error_date ?? null,
            last_error_message: res.result.last_error_message
              ? redactTelegramSecrets(res.result.last_error_message)
              : null,
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (args.action === 'set-webhook') {
    if (!args.confirm) {
      fail(
        'Mutating operation refused without --confirm=yes. Verify target environment and webhook URL first.'
      );
    }
    if (!cfg.valid) {
      fail(
        `Full Telegram configuration must be valid before registering webhook. Missing: ${cfg.missingKeys.join(', ')}. Errors: ${cfg.errors.join(' | ')}`
      );
    }

    const baseAppUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
    const targetUrl =
      args.url ||
      (process.env.TELEGRAM_WEBHOOK_URL || '').trim() ||
      (baseAppUrl ? `${baseAppUrl}/api/webhooks/telegram` : '');
    if (!targetUrl) {
      fail('Provide --url=https://<host>/api/webhooks/telegram or set TELEGRAM_WEBHOOK_URL/APP_URL.');
    }

    const secretToken = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    const res = await client.setWebhook({
      url: targetUrl,
      secretToken,
      allowedUpdates: ['message', 'callback_query'],
      dropPendingUpdates: args.dropPending,
    });
    if (!res.ok) {
      fail(`setWebhook failed (${res.errorCode}): ${res.errorMessage}`);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'set-webhook',
          registeredUrl: targetUrl,
          allowedUpdates: ['message', 'callback_query'],
          dropPendingUpdates: args.dropPending,
          secretTokenConfigured: true,
        },
        null,
        2
      )
    );
    return;
  }

  if (args.action === 'delete-webhook') {
    if (!args.confirm) {
      fail(
        'Mutating operation refused without --confirm=yes. Verify target environment before removing webhook.'
      );
    }
    const res = await client.deleteWebhook({ dropPendingUpdates: args.dropPending });
    if (!res.ok) {
      fail(`deleteWebhook failed (${res.errorCode}): ${res.errorMessage}`);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'delete-webhook',
          deleted: true,
          dropPendingUpdates: args.dropPending,
        },
        null,
        2
      )
    );
  }
}

main().catch((err) => {
  fail((err as Error).message || 'Unexpected error.');
});
