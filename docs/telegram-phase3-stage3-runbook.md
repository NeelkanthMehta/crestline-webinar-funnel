# Telegram Phase 3 — Stage 3 Operational Runbook

This runbook guides controlled staging validation and eventual activation of the dedicated Crestline Downline Leader (DL) Telegram bot.

## Architecture Summary

- **Leads:** Exclusively WANotifier WhatsApp (unchanged).
- **Downline Leaders (DLs):** Exclusively private 1:1 Telegram bot chats (`dl_telegram_accounts`).
- **No WhatsApp fallback** for DLs; **no shared Telegram groups**; **no AI chat**; **no Lead Telegram commands**.
- **AiSensy** remains permanently retired.
- **No automatic webhook registration** happens on server startup.
- **Telegram `sendMessage` delivery semantics:** Telegram does not provide a provider-side idempotency key or exactly-once guarantee. Network timeouts are persisted as `uncertain_timeout` and never blindly retried.

## 1. Create and Configure the Bot

1. Open **@BotFather** in Telegram and run `/newbot`.
2. Choose a display name (e.g. `Crestline Partner Alerts`) and a username ending in `bot` (e.g. `CrestlineAlertsStagingBot`).
3. Recommended privacy hardening in @BotFather:
   - `/setjoingroups` → **Disable** (prevents adding the bot to groups).
   - `/setprivacy` → **Enable**.
4. Copy the BotFather HTTP API token securely.

## 2. Generate a Webhook Secret & Configure Environment

Generate a high-entropy secret (`[A-Za-z0-9_-]`, 16–256 characters):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Configure the following variables on your **staging** environment first (never commit secrets):

- `TELEGRAM_BOT_TOKEN` — BotFather token (secret)
- `TELEGRAM_WEBHOOK_SECRET` — random secret generated above (secret)
- `TELEGRAM_BOT_USERNAME` — public bot handle without leading `@`
- `TELEGRAM_WEBHOOK_URL` — optional explicit `https://<staging-host>/api/webhooks/telegram`
- `TELEGRAM_VERIFICATION_TTL_MINUTES` — default `1440` (24 hours)
- `TELEGRAM_DL_NOTIFICATIONS_ENABLED` — **keep `"false"`** during bot identity, webhook, and onboarding tests

## 3. Verify Configured Bot Identity (Read-Only)

```bash
npm run telegram:bot:me
```

Confirm:
- `ok: true`
- `bot.is_bot: true`
- `usernameMatchesConfig: true`

## 4. Register and Inspect the Webhook (Explicit Invocation Only)

Mutating commands require `--confirm=yes` and refuse to run without it:

```bash
# Register HTTPS webhook with secret token and allowed_updates=['message', 'callback_query']
npx tsx scripts/telegram-bot-ops.ts --action=set-webhook --url=https://<staging-host>/api/webhooks/telegram --confirm=yes

# Inspect live webhook registration status
npm run telegram:webhook:info
```

Note: `GET /api/admin/telegram/status` reports `webhookRouteImplemented: true` and `webhookRegistered: false` (unverified) until you verify live status with `telegram:webhook:info`.

## 5. Test DL Onboarding While Keeping Outbound Alerts Disabled

Keep `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`. Onboarding and account-management commands (`/start`, `/enable`, `/stop`, `/status`, `/reactivate`, `/unlink`, `/help`) remain functional independently of the global outbound notification kill switch.

1. Open `/admin` → **Downlines** → click the **TG** button on a test DL row.
2. Click **Generate Verification Link** and copy the one-time deep link.
3. Open the link in Telegram as a private 1:1 chat with the bot.
4. Confirm:
   - Bot replies with **Verification Successful**.
   - Notifications remain **Disabled (Default)** until explicit action.
   - Tapping **Enable Notifications** (or sending `/enable`) saves preference as enabled while noting automated alerts are currently paused globally.
   - Sending `/status` displays only your own account state (no unrelated DL or Lead data).
   - Sending `/stop` persists opt-out immediately.
   - Sending `/unlink` asks for confirmation and does NOT unlink until **Confirm Unlink** is tapped.
   - Attempting to reuse the same verification link returns a safe generic error.

## 6. Controlled Outbound Delivery Test (Later Authorization)

1. Confirm webhook health via `npm run telegram:webhook:info`.
2. Inspect existing blocked jobs via `GET /api/admin/telegram/blocked-jobs` (read-only; classifies stale/expired, cancelled, inactive DL, unlinked, blocked, opted-out, and eligible jobs without auto-requeuing).
3. On staging only, set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="true"` and redeploy/restart.
4. Trigger a single test DL event (e.g., Step 1 lead submission using a test DL referral code) and verify:
   - Private Telegram message arrives with expected fields and escaped formatting.
   - Outbox row transitions to `accepted` with a numeric Telegram `provider_message_id`.
   - Zero WhatsApp fallback messages are dispatched for the DL.
5. Decide explicitly whether any `eligible_for_requeue` blocked jobs should be requeued; never requeue stale or cancelled reminders.

## 7. Emergency Disable & Webhook Removal (Rollback)

To pause all automated DL outbound alerts immediately while allowing DLs to manage opt-out:

1. Set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` and restart/redeploy.

To stop inbound Telegram webhook deliveries completely:

```bash
npx tsx scripts/telegram-bot-ops.ts --action=delete-webhook --confirm=yes
```

Verify removal with `npm run telegram:webhook:info` (`url: null`).
