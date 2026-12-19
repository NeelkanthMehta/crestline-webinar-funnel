# Production Cutover Plan: AiSensy to WANotifier Advanced

**Service:** `crestline-webinar-funnel` (Render Web Service, `render.yaml`)  
**Database:** PostgreSQL / NeonDB (`DATABASE_URL`)  
**Target Provider:** WANotifier Advanced (`WHATSAPP_PROVIDER=wanotifier`)  
**Source Branch:** `feature/wanotifier-migration`  
**Revision Date:** 2026-12-19 (**WANotifier Lead-Only + Telegram for DLs**)  
**Security Rule:** Store all live tokens (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`), webhook trigger URLs, `WANOTIFIER_WEBHOOK_SECRET`, and `CRON_SECRET` only inside Render environment variables (`sync: false`). Never commit live secrets to Git.

> [!IMPORTANT]
> **2026-12-19 Architecture Revision:** Execute **Phase 1 (consent isolation & security fixes)**, **Phase 2 (channel-independent layer)**, and **Phases 3–4 (dedicated DL Telegram bot)** *before* reducing WANotifier to its **8 Lead/inbound Phase 1 workflows** and cutting over `WHATSAPP_PROVIDER="wanotifier"`. Keep `WHATSAPP_PROVIDER="aisensy"` unchanged until owner sign-off. See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md#12-phased-implementation--production-cutover-plan).
>
> *Steps 3, 7, and 9 below reflect the pre-revision 11-workflow WANotifier plan for reference until Phase 5 removes the 3 DL workflows (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`). Do **not** configure those 3 DL templates in WANotifier.*

---

## Pre-Cutover Readiness Summary

| Check | Status in Repository / Code | Reference |
| :--- | :--- | :--- |
| **HTTPS Endpoint Availability** | Terminated by Render on `APP_URL` (`https://crestline-webinar-funnel.onrender.com`) | `.env.example`, `render.yaml` |
| **Health Check** | `GET /api/health` executes `SELECT 1` and returns `{ ok: true, database: 'postgresql' }` | `server.ts` |
| **Webhook Signature Verification** | `POST /api/webhooks/wanotifier` mounted with `express.raw` verifies `X-Notifier-Signature` via `crypto.timingSafeEqual` and fails closed (`503`) if `WANOTIFIER_WEBHOOK_SECRET` is unset in production | `server.ts`, `server/wanotifierWebhook.ts` |
| **Schema Initialization & Migrations** | Idempotent additive migrations in `initDb()`, `npm run db:init`, `npm run db:migrate:webhooks`, `npm run db:migrate:consent`, `npm run db:migrate:jobs` | `schema.sql`, `server/db.ts`, `scripts/*.ts` |
| **Cron Authentication & Concurrency** | `GET /api/cron/run` requires `CRON_SECRET` (`503` unset / `401` mismatch) + PostgreSQL advisory lock (`pg_try_advisory_lock(724190317::bigint)`) + durable `whatsapp_outbound_jobs` queue | `server.ts`, `server/cronJobs.ts`, `server/whatsappJobs.ts` |
| **Outbound Notification Config** | `WANOTIFIER_*_WEBHOOK_URL` + `WANOTIFIER_PAYLOAD_MODE` validated safely by `npm run config:validate:wanotifier` without printing secrets | `server/wanotifier.ts`, `server/wanotifierConfigValidator.ts` |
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

### Step 2 — Export & Reconcile AiSensy Contacts and Opt-Out States
1. Export all contacts, tags, and opt-out/blocked lists (CSV/JSON) from the AiSensy dashboard.
2. Apply the database migrations against the production database **while still on `WHATSAPP_PROVIDER=aisensy`**:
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

### Step 3 — Confirm WANotifier Templates & All 11 Phase 1 Transactional Notifications Are Approved
1. Complete [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md) & confirm WABA/number status.
2. Confirm all 11 Phase 1 Meta templates have status **Approved** in WANotifier (`funnel_link_reply`, `downline_lead_alert`, `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_booking_confirmation_dl`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`, `crestline_reminder_final_dl`), with `video_dropoff_nudge` aligned on 2 variables if retained.
3. Run PostgreSQL migrations before deploying (`npm run db:migrate:webhooks`, `npm run db:migrate:consent`, `npm run db:migrate:jobs`, `npm run db:migrate:phase1`).
4. Confirm each of the 11 Transactional Notifications in WANotifier is saved cleanly (with **Custom** format schema mapped via "Listen for incoming request", OR **Default** `data` keys recorded for `WANOTIFIER_*_VAR_KEYS`).
5. Disable any conflicting default WANotifier auto-reply bots (and confirm zero `REPLAY` or `JOIN` bots are active; `JOIN` belongs to Phase 2).

### Step 4 — Confirm Inbound Webhook Configuration
1. In WANotifier **Integrations > Webhooks > Manage**:
   - Endpoint URL: `https://<APP_URL_HOST>/api/webhooks/wanotifier`
   - Generate and copy a strong random **Signing Secret** (`>= 16` chars).
   - Enable events: `message.received`, `contact.created`, `contact.updated`.
2. Keep AiSensy's webhook route (`POST /api/webhooks/aisensy`) active in the codebase until post-cutover acceptance.

### Step 5 — Pause External Cron
1. Pause the external scheduler that invokes `GET /api/cron/run` (`5`-minute schedule).
2. Confirm no active cron invocation is running (wait 1–2 minutes or confirm latest cron HTTP call returned `200`).

### Step 6 — Deploy the New Version (Keeping `WHATSAPP_PROVIDER=aisensy` Initially)
1. Merge `feature/wanotifier-migration` after human approval and test review.
2. Deploy to Render (`npm install && npm run build`, `npm start`) with `WHATSAPP_PROVIDER="aisensy"` temporarily kept so live traffic remains stable while WANotifier environment variables are staged.
3. Verify `GET /api/health` returns `200 {"ok":true,"database":"postgresql"}`.

### Step 7 — Configure WANotifier Environment Variables in Render
1. In Render **Environment**, set (never commit to Git; keep `sync: false` in `render.yaml`):
   - `WANOTIFIER_PAYLOAD_MODE="custom"` *(or `"default"` + `WANOTIFIER_RECIPIENT_PHONE_KEY` and all 11 `WANOTIFIER_*_VAR_KEYS`)*
   - `WANOTIFIER_WEBHOOK_SECRET="<signing secret from Step 4>"`
   - All 11 required Phase 1 `WANOTIFIER_*_WEBHOOK_URL` keys (`WANOTIFIER_FUNNEL_WEBHOOK_URL`, `WANOTIFIER_ALERT_WEBHOOK_URL`, `WANOTIFIER_NUDGE_01_WEBHOOK_URL`, `WANOTIFIER_NUDGE_02_WEBHOOK_URL`, `WANOTIFIER_NUDGE_03_WEBHOOK_URL`, `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL`, `WANOTIFIER_BOOKING_DL_WEBHOOK_URL`, `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL`, `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL`, `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL`, `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL`)
   - All 11 corresponding `WANOTIFIER_*_PARAM_COUNT` guards (and `WANOTIFIER_*_VAR_KEYS` if `WANOTIFIER_PAYLOAD_MODE="default"`)
   - Verify `FUNNEL_WHATSAPP_NUMBER` and `/admin` Settings -> WhatsApp number match the retained WABA number (no `+`).
   - Confirm historical DLs remain unconsented (`whatsapp_opt_in = NULL`) until explicit partner consent is recorded via `/admin` (`WA`) or inbound WhatsApp `START`.
2. Validate config without echoing secrets:
   ```bash
   npm run config:validate:wanotifier
   ```
3. Flip `WHATSAPP_PROVIDER="wanotifier"` in Render Environment and save (triggers service restart).

### Step 8 — Test Inbound Webhook
1. Send a controlled WhatsApp message from a developer/test phone to Crestline's WhatsApp number containing `[Ref:<valid-member-id>]`.
2. Confirm:
   - `POST /api/webhooks/wanotifier` returned `200` (check Render logs — no `401`/`503`/`500`).
   - A `message.received` row was created in `webhook_events` (`status = 'processed'`).
   - `funnel_link_reply` arrived on the test phone with `https://<APP_URL>/?phone=<10-digits>&ref=<member-id>`.
   - Send `STOP` from a second test phone and confirm `whatsapp_opt_outs` + `whatsapp_consents` block follow-ups (`templateSent: false`).

### Step 9 — Test Outbound Phase 1 Notifications With Controlled Recipients
With **cron still paused**, test with internal/team phone numbers only:
1. `funnel_link_reply`: Verified in Step 8.
2. `downline_lead_alert`: Submit `/` with a test referral belonging to a test downline (with WhatsApp consent box checked) -> sponsor test phone receives alert.
3. `crestline_booking_confirmation_lead` & `crestline_booking_confirmation_dl` (Cal ID & Webinar.gg): Trigger controlled test bookings -> Lead & responsible DL test phones each receive their separate confirmation with exact mode/join URL & no cross-DL broadcast.
4. `crestline_nudge_01_gentle`..`03_action`: Verify test lead job rows in `whatsapp_outbound_jobs` or trigger controlled cron runs at T+30m/24h/48h; confirm booking cancels pending nudges.
5. `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`, `crestline_reminder_final_dl`: Verify IST `09:00 AM` morning & T-60 min Lead/DL reminders cleanly with zero PII on DL.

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

### Step 13 — Retain AiSensy Configuration Until Cutover Acceptance
- Keep `AISENSY_API_KEY`, all `AISENSY_*_CAMPAIGN` env vars, and `POST /api/webhooks/aisensy` intact until all Phase 1 workflows, cron cycles, and WABA inbound messages pass 48+ hours of healthy production monitoring.
- Do **not** delete AiSensy account exports or opt-out archives.
