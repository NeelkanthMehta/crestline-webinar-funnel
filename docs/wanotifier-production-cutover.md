# Production Cutover Plan: AiSensy to WANotifier Advanced

**Service:** `crestline-webinar-funnel` (Render Web Service, `render.yaml`)  
**Database:** PostgreSQL / NeonDB (`DATABASE_URL`)  
**Target Provider:** WANotifier Advanced (`WHATSAPP_PROVIDER=wanotifier`)  
**Source Branch:** `feature/wanotifier-migration`  
**Security Rule:** Store all live tokens, webhook trigger URLs, `WANOTIFIER_WEBHOOK_SECRET`, and `CRON_SECRET` only inside Render environment variables. Never commit live secrets to Git.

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

### Step 3 — Confirm WANotifier Templates & 5 Transactional Notifications Are Approved
1. Complete [wanotifier-template-migration.xlsx](./wanotifier-template-migration.xlsx) & confirm WABA/number status.
2. Confirm all 5 Meta templates have status **Approved** in WANotifier (`funnel_link_reply`, `downline_lead_alert`, `booking_confirmed`, `video_dropoff_nudge`, `session_reminder`).
3. Confirm **`video_dropoff_nudge` parameter count alignment** (1 variable vs 2 variables) matches what the deployed code expects so Meta error `132000` cannot fire.
4. Confirm each of the 5 Transactional Notifications in WANotifier is saved cleanly (with **Custom** format schema mapped via "Listen for incoming request", OR **Default** `data` keys recorded for `WANOTIFIER_*_VAR_KEYS`).
5. Disable any conflicting default WANotifier auto-reply bots so inbound referral messages do not get two replies.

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
1. In Render **Environment**, set (never commit to Git):
   - `WANOTIFIER_PAYLOAD_MODE="custom"` *(or `"default"` + the 5 `WANOTIFIER_*_VAR_KEYS`)*
   - `WANOTIFIER_WEBHOOK_SECRET="<signing secret from Step 4>"`
   - `WANOTIFIER_FUNNEL_WEBHOOK_URL="https://..."`
   - `WANOTIFIER_ALERT_WEBHOOK_URL="https://..."`
   - `WANOTIFIER_BOOKING_WEBHOOK_URL="https://..."`
   - `WANOTIFIER_NUDGE_WEBHOOK_URL="https://..."`
   - `WANOTIFIER_REMINDER_WEBHOOK_URL="https://..."`
   - Verify `FUNNEL_WHATSAPP_NUMBER` and `/admin` Settings -> WhatsApp number match the retained WABA number (no `+`).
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

### Step 9 — Test All Five Outbound Notifications With Controlled Recipients
With **cron still paused**, test with internal/team phone numbers only:
1. `funnel_link_reply`: Verified in Step 8.
2. `downline_lead_alert`: Submit `/` with a test referral belonging to a test downline (with WhatsApp consent box checked) -> sponsor test phone receives alert.
3. `booking_confirmed` (Cal ID & Webinar.gg): Trigger a controlled test booking -> test phone receives confirmation with exact join URL.
4. `video_dropoff_nudge`: Verify test lead job row in `whatsapp_outbound_jobs` or trigger one cron pass with controlled test data; confirm delivery & `1`-variable/`2`-variable parameter match.
5. `session_reminder`: Trigger a controlled reminder for a test booking -> confirm IST time formatting and exact join URL.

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
- Keep `AISENSY_API_KEY`, `AISENSY_*_CAMPAIGN`, and `POST /api/webhooks/aisensy` intact until all 5 workflows, cron cycles, and WABA inbound messages pass 48+ hours of healthy production monitoring.
- Do **not** delete AiSensy account exports or opt-out archives.
