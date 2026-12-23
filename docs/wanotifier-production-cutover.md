# Production Cutover Plan: AiSensy to WANotifier Advanced

**Service:** `crestline-webinar-funnel` (Render Web Service, `render.yaml`)  
**Database:** PostgreSQL / NeonDB (`DATABASE_URL` — promoted production endpoint `ep-cold-math-biqzbepv`)
**Target Architecture:** WANotifier (exclusive Lead WhatsApp) + Telegram Bot (exclusive DL channel, bot integration pending Phase 3)  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER` selector, no AiSensy adapter, no `/api/webhooks/aisensy`, no AiSensy rollback).  
**Source Branch:** `feature/wanotifier-migration`  
**Revision Date:** 2026-12-19  
**Security Rule:** Store all live tokens (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`), webhook trigger URLs, `WANOTIFIER_WEBHOOK_SECRET`, and `CRON_SECRET` only inside Render environment variables (`sync: false`). Never commit live secrets to Git.

> [!IMPORTANT]
> **Production Precaution:** Any currently live Render deployment running a pre-retirement commit may still depend on AiSensy. Do **not** deploy `feature/wanotifier-migration` until the **8 Lead/inbound WANotifier workflows**, `WANOTIFIER_WEBHOOK_SECRET`, NeonDB additive migrations, and (when ready) the **Phase 3 DL Telegram bot** are verified. Do **not** configure the 3 DL workflows (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) in WANotifier.

---

## Pre-Cutover Readiness Summary

| Check | Status in Repository / Code | Reference |
| :--- | :--- | :--- |
| **HTTPS Endpoint Availability** | Terminated by Render on `APP_URL` (`https://crestline-webinar-funnel.onrender.com`) | `render.yaml`, `docs/wanotifier-api-contract.md` |
| **Health Check** | `GET /api/health` executes `SELECT 1` and returns `{ ok: true, database: 'postgresql' }` | `server.ts` |
| **Webhook Signature Verification** | `POST /api/webhooks/wanotifier` mounted with `express.raw` verifies `X-Notifier-Signature` via `crypto.timingSafeEqual` and fails closed (`503`) whenever `WANOTIFIER_WEBHOOK_SECRET` is unset (all environments). `POST /api/webinar-webhook` fails closed (`503`) in `NODE_ENV=production` whenever `WEBINAR_GG_WEBHOOK_SECRET` is missing, empty, or whitespace-only (before any DB or API call). | `server.ts`, `server/wanotifierWebhook.ts`, `server/webinar.ts` |
| **Global WhatsApp Outbound Kill Switch** | `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` defaults fail-closed (only exact `"true"` enables outbound sending across all 8 Lead WhatsApp workflows). **Warning:** deploying without setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=true` disables all application-originated WhatsApp messaging. | `server/whatsappConfig.ts`, `server/whatsapp.ts`, `server/wanotifier.ts`, `server/wanotifierMessaging.ts`, `server/whatsappHttp.ts` |
| **Schema Initialization & Migrations** | Idempotent additive migrations in `initDb()`, `npm run db:init`, `npm run db:migrate:webhooks`, `npm run db:migrate:consent`, `npm run db:migrate:jobs` | `schema.sql`, `server/db.ts`, `scripts/*.ts` |
| **Cron Authentication & Concurrency** | `GET /api/cron/run` requires `CRON_SECRET` (`503` unset / `401` mismatch) + PostgreSQL advisory lock (`pg_try_advisory_lock(724190317::bigint)`) + durable `whatsapp_outbound_jobs` queue | `server.ts`, `server/cronJobs.ts`, `server/notificationJobs.ts` |
| **Outbound Notification Config** | `WANOTIFIER_API_KEY` (for `funnel_link_reply` Messaging API session reply) + 7 template `WANOTIFIER_*_WEBHOOK_URL` + `WANOTIFIER_PAYLOAD_MODE=custom` validated safely by `npm run config:validate:wanotifier` without printing secrets (warns on deprecated Funnel template & DL vars) | `server/wanotifier.ts`, `server/wanotifierMessaging.ts`, `server/wanotifierConfigValidator.ts` |
| **Logging & Error Redaction** | `sanitizeErrorText()` strips URLs, query secrets/keys, and masks phone numbers (`***1234`) before logging or DB error storage | `server/whatsappHttp.ts`, `server/whatsapp.ts` |
| **Database Backup** | Manual NeonDB snapshot / `pg_dump` required by owner before Step 6 deploy (no destructive DDL runs automatically) | Owner step below |

---

## Step-by-Step Cutover Procedure (13 Steps)

### Step 1 — Back Up PostgreSQL (Owner / DevOps)
1. Create a named snapshot/branch backup in NeonDB Console (e.g., `pre-wanotifier-cutover-YYYYMMDD`) or run:
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --file="crestline-pre-wanotifier.dump"
   ```
2. Record the backup ID/timestamp privately before making any changes.

### Step 2 — Export & Reconcile Historical AiSensy Contacts and Opt-Out States *(One-Time Pre-Cutover)*
1. Export historical contacts, tags, and opt-out/blocked lists (CSV/JSON) from the retiring AiSensy account.
2. Apply additive database migrations against the production database:
   ```bash
   npm run db:migrate:webhooks
   npm run db:migrate:consent
   npm run db:migrate:jobs
   ```
3. Run a dry-run consent reconciliation first, inspect the summary counts, then apply:
   ```bash
   npm run db:reconcile:consent -- --file=path/to/aisensy-export.csv --dry-run
   npm run db:reconcile:consent -- --file=path/to/aisensy-export.csv
   ```
   - Verify legacy contacts with unknown consent remain `NULL` (not auto-marked opted in) and all known `STOP` / unsubscribed numbers stay `suppressed = TRUE`.

### Step 3 — Confirm WANotifier Templates & All 8 Lead/Inbound Transactional Notifications Are Approved
1. Complete [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md) & confirm WABA/number status.
2. Confirm all **7 template-based** Lead transactional notifications are saved and Meta-approved (`crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`). Keep the approved Funnel Link Reply **Marketing** template in WANotifier dashboard **inactive in application automation** (Option A sends `funnel_link_reply` via Messaging API using `WANOTIFIER_API_KEY` with zero template fallback). Do **not** submit DL templates in WANotifier — they belong exclusively to Telegram.
3. Run PostgreSQL migrations before deploying (`npm run db:init`, `npm run db:migrate:webhooks`, `npm run db:migrate:consent`, `npm run db:migrate:jobs`, `npm run db:migrate:phase1`). *(Option A requires zero additional database migrations.)*
4. Confirm each of the 7 Transactional Notifications in WANotifier is saved cleanly (with **Custom** format schema mapped via "Listen for incoming request", matching `WANOTIFIER_PAYLOAD_MODE="custom"`).
5. Disable any conflicting default WANotifier auto-reply bots (and confirm zero `REPLAY` or `JOIN` bots are active).

### Step 4 — Confirm Inbound Webhook Configuration
1. In WANotifier **Integrations > Webhooks > Manage**:
   - Endpoint URL: `https://<APP_URL_HOST>/api/webhooks/wanotifier`
   - Generate and copy a strong random **Signing Secret** (`>= 16` chars).
   - Enable events: `message.received`, `contact.created`, `contact.updated`.
2. Legacy `POST /api/webhooks/aisensy` has been **permanently removed** from `server.ts`. Do not send traffic to it.

### Step 5 — Pause External Cron
1. Pause the external scheduler that invokes `GET /api/cron/run` (`5`-minute schedule).
2. Confirm no active cron invocation is running (wait 1–2 minutes or confirm latest cron HTTP call returned `200`).

### Step 6 — Stage Environment Variables & Deploy After Verification
1. Merge `feature/wanotifier-migration` after human approval, real PostgreSQL verification, and live WANotifier staging checks.
2. Deploy to Render (`npm install && npm run build`, `npm start`) with all **8 Lead `WANOTIFIER_*_WEBHOOK_URL`** values and `WANOTIFIER_WEBHOOK_SECRET` configured (AiSensy is permanently retired on this branch).
3. Verify `GET /api/health` returns `200 {"ok":true,"database":"postgresql"}`.

### Step 7 — Confirm Render Environment Variables (No `WHATSAPP_PROVIDER` Selector)
1. In Render **Environment**, confirm (never commit to Git; keep `sync: false` in `render.yaml`):
   - **Staging default:** Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`.
   - **Production cutover:** Explicitly set `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"` **only after separate owner approval** and inspecting `whatsapp_outbound_jobs` for any pre-existing `pending`/`failed_retryable` rows created before a pause (deploying without exact `"true"` disables all application-originated WhatsApp messaging).
   - `WEBINAR_GG_WEBHOOK_SECRET="<signing secret matching Webinar.gg>"` *(mandatory in `NODE_ENV=production`; missing/empty/whitespace fails closed with HTTP `503`)*
   - `WANOTIFIER_API_KEY="<WANotifier REST API key for Option A session reply>"`
   - `WANOTIFIER_PAYLOAD_MODE="custom"` *(for the 7 template-based notifications)*
   - `WANOTIFIER_WEBHOOK_SECRET="<signing secret from Step 4>"`
   - All **7 required template-based** `WANOTIFIER_*_WEBHOOK_URL` keys (`WANOTIFIER_NUDGE_01_WEBHOOK_URL`, `WANOTIFIER_NUDGE_02_WEBHOOK_URL`, `WANOTIFIER_NUDGE_03_WEBHOOK_URL`, `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL`, `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL`, `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL`, `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL`)
   - All 7 corresponding `WANOTIFIER_*_PARAM_COUNT` guards (`2, 2, 2, 5, 4, 4, 4`)
   - Remove deprecated `WANOTIFIER_FUNNEL_WEBHOOK_URL`, `WANOTIFIER_FUNNEL_VAR_KEYS`, `WANOTIFIER_FUNNEL_PARAM_COUNT`, plus any `AISENSY_*`, `WHATSAPP_PROVIDER`, or DL `WANOTIFIER_*` env vars.
   - Verify `FUNNEL_WHATSAPP_NUMBER` and `/admin` Settings -> WhatsApp number match the retained WABA number (no `+`).
2. Validate config without echoing secrets:
   ```bash
   npm run config:validate:wanotifier
   ```
   Confirm `checkedWorkflows: 8`, `sessionReplyWorkflows: 1`, `templateWorkflows: 7`, and `valid: true`.

### Step 8 — Test Inbound Webhook
1. Send a controlled WhatsApp message from a developer/test phone to Crestline's WhatsApp number containing `[Ref:<valid-member-id>]`.
2. Confirm:
   - `POST /api/webhooks/wanotifier` returned `200` (check Render logs — no `401`/`503`/`500`).
   - A `message.received` row was created in `webhook_events` (`status = 'processed'`).
   - `funnel_link_reply` arrived on the test phone with `https://<APP_URL>/?phone=<10-digits>&ref=<member-id>`.
   - Send `STOP` from a second test phone and confirm `whatsapp_opt_outs` + `whatsapp_consents` block follow-ups (`templateSent: false`).

### Step 9 — Test Outbound Lead Notifications With Controlled Recipients
With **cron still paused**, test with internal/team phone numbers only:
1. `funnel_link_reply`: Verified in Step 8.
2. `crestline_booking_confirmation_lead` (Cal ID & Webinar.gg): Trigger controlled test bookings -> Lead test phone receives confirmation with exact mode/join URL.
3. `crestline_nudge_01_gentle`..`03_action`: Verify test lead job rows in `whatsapp_outbound_jobs` or trigger controlled cron runs at T+30m/24h/48h; confirm booking cancels pending nudges.
4. `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`: Verify IST `09:00 AM` morning & T-60 min Lead reminders cleanly.
5. **DL Notifications (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`):** Verify they queue exclusively on `channel = 'telegram'` (retained safely as `blocked_provider_unavailable` with `attempts = 0` and `TELEGRAM_NOT_IMPLEMENTED` / `TELEGRAM_NOT_CONFIGURED` until the Phase 3 Telegram bot is implemented — never marked delivered and zero WhatsApp fallback).

### Step 10 — Resume External Cron
1. Re-enable the external cron scheduler calling `GET /api/cron/run` with `x-cron-secret`.
2. Observe the first cron JSON response (`nudges`, `reminders`, `cronSummary`, `webhookRecovery`).

### Step 11 — Validate Pending Reminders
1. Query `GET /api/admin/whatsapp-jobs` (Admin Bearer auth) to confirm:
   - Due jobs progress to `accepted` with `provider = 'wanotifier'`.
   - Previously `accepted` AiSensy jobs were **not** re-sent.
   - `whatsapp_outbound_jobs` summary shows `0` unexpected `dead_letter` auth/template errors and `0` uninvestigated `uncertain_timeout` entries.

### Step 12 — Monitor Errors and Message Delivery
Monitor closely for the first **24–48 hours**:
- Render HTTP logs (`[WhatsApp:wanotifier]`, `[WANotifier Webhook]`, `[Cron]`).
- WANotifier **Analytics & Reports > Notifications** dashboard (Sent / Delivered / Read / Failed & Meta error codes such as `132000` / `131047`).
- PostgreSQL `whatsapp_outbound_jobs`, `whatsapp_message_logs`, and `webhook_events` tables.

### Step 13 — Archive Historical AiSensy Exports (No Active AiSensy Fallback)
- AiSensy is **permanently retired** on `feature/wanotifier-migration` — there is no `WHATSAPP_PROVIDER` selector, no AiSensy runtime code, and no `/api/webhooks/aisensy` route.
- Keep offline AiSensy account exports, consent reconciliation CSVs, and historical `provider = 'aisensy'` audit rows in PostgreSQL archived for compliance; remove any obsolete `AISENSY_*` / `WHATSAPP_PROVIDER` env vars from Render once cutover completes.
