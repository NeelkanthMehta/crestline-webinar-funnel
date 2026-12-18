# PostgreSQL WhatsApp Scheduling Migration & Rollback Runbook

**Architecture:** PostgreSQL + `GET /api/cron/run` own all reminder and follow-up schedules (`whatsapp_outbound_jobs`, `whatsapp_message_logs`, `leads`, `webinar_registrations`). Zero scheduled jobs live inside WANotifier or AiSensy.  
**Related Migration Script:** [`scripts/migrate-whatsapp-jobs.ts`](../scripts/migrate-whatsapp-jobs.ts) (`npm run db:migrate:jobs`)

---

## 1. Schema & Tracking Overview

1. **`whatsapp_outbound_jobs` (PostgreSQL Transactional Outbox)**
   - Enforces `UNIQUE(job_key)` per logical communication:
     - `downline_lead_alert:lead:<leadId>`
     - `booking_confirmed:lead:<leadId>:cal:<uid>` / `:webinar:<webinarId>`
     - `video_dropoff_nudge:lead:<leadId>`
     - `session_reminder:lead:<leadId>:24h` / `:1h`
     - `session_reminder:webinar:<registrationId>:24h` / `:1h`
   - Tracks `workflow`, `lead_id`, `webinar_registration_id`, `phone_key`, `destination_phone`, `provider`, `provider_message_id`, `attempts`, `max_attempts`, `next_attempt_at`, `locked_at`, `status`, `last_http_status`, `last_error_code`, `last_error_message`, `accepted_at`, and `reconciled_at`.
2. **Preserved Legacy Flags on `leads` & `webinar_registrations`**
   - `leads.dropoff_nudge_sent`, `leads.reminder_24h_sent`, `leads.reminder_1h_sent`, `webinar_registrations.reminder_24h_sent`, `webinar_registrations.reminder_1h_sent` continue to function identically and are atomically synced when outbox jobs reach `accepted`.
   - Before processing due schedules on each cron tick, `/api/cron/run`:
     1. Converts stale `processing` locks (`> 5 minutes`) into `uncertain_timeout` (`PROCESSING_INTERRUPTED`) so interrupted sends are reconciled instead of blindly resent.
     2. Reconciles any legacy sent flags that are still `FALSE` for already-`accepted` jobs (`reconcileAcceptedJobFlags()`).
     3. Retries due `failed_retryable` / `pending` jobs with bounded exponential backoff (`60s, 120s, 240s, 480s`, max 5 attempts) using the currently configured `WHATSAPP_PROVIDER`.
     4. Processes due 30-min drop-off nudges and 24h/1h Cal ID + Webinar.gg reminders.

---

## 2. Pre-Cutover Migration Procedure (AiSensy -> WANotifier)

Run these steps cleanly with **no production traffic cutover yet** until Step 5:

1. **Apply Additive PostgreSQL Migrations (While still on `WHATSAPP_PROVIDER=aisensy`):**
   ```bash
   npm run db:migrate:webhooks
   npm run db:migrate:consent
   npm run db:migrate:jobs
   ```
   *(Alternatively, `npm run db:init` executes all idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements.)*
2. **Verify Compliance & Consent Backfill:**
   - Run AiSensy verified opt-in / opt-out reconciliation if applicable (`npm run db:reconcile:consent -- --file=... --dry-run` first).
   - Confirm no legacy `NULL` consent leads were marked opted in.
3. **Configure WANotifier Environment Variables in Render (Keep `WHATSAPP_PROVIDER="aisensy"` during setup):**
   - Set `WANOTIFIER_PAYLOAD_MODE` (`custom` recommended), `WANOTIFIER_WEBHOOK_SECRET`, and the five `WANOTIFIER_*_WEBHOOK_URL` variables.
   - Run config validation cleanly:
     ```bash
     npm run config:validate:wanotifier
     ```
4. **Configure WANotifier Inbound Webhook:**
   - Point WANotifier webhook URL to `https://<your-domain>/api/webhooks/wanotifier` with `WANOTIFIER_WEBHOOK_SECRET` and events `message.received`, `contact.created`, `contact.updated`.
5. **Cut Over Outbound Provider:**
   - Wait for `/api/cron/run` advisory lock to finish if active, then update `WHATSAPP_PROVIDER="wanotifier"` in Render environment variables and restart/redeploy.
   - Keep `POST /api/webhooks/aisensy` intact until inbound traffic stabilization is confirmed.

---

## 3. Rollback Procedure (WANotifier -> AiSensy)

If WANotifier experiences an outage, template rejection, or webhook mismatch after cutover:

1. **Immediate Switch Back to AiSensy:**
   - Change `WHATSAPP_PROVIDER="aisensy"` in Render and redeploy/restart.
   - **Zero Duplicate Guarantees:** Any message already marked `status = 'accepted'` under `provider = 'wanotifier'` inside `whatsapp_outbound_jobs` retains its `UNIQUE(job_key)` lock and legacy sent flag (`dropoff_nudge_sent` / `reminder_24h_sent` / `reminder_1h_sent`). AiSensy **will not** resend already-accepted nudges, booking confirmations, alerts, or reminders.
   - Any `failed_retryable` jobs queued during a brief WANotifier outage will automatically retry using `aisensy` on the next `/api/cron/run`.
2. **Inspect & Reconcile Uncertain Timeouts:**
   - Query `GET /api/admin/whatsapp-jobs?status=uncertain_timeout` (with Admin Bearer token).
   - Check the WANotifier dashboard (`Analytics & Reports > Notifications`) for each flagged recipient:
     - If WANotifier actually sent it -> `POST /api/admin/whatsapp-jobs/:id/reconcile` with `{"action":"confirm_sent"}` (prevents AiSensy resend and syncs lead flags).
     - If WANotifier never received/sent it -> `POST /api/admin/whatsapp-jobs/:id/reconcile` with `{"action":"requeue_retry"}` so `/api/cron/run` retries safely under `aisensy`.
3. **Keep Consent & Opt-Outs Synced:**
   - Never drop `whatsapp_consents`, `whatsapp_opt_outs`, `webhook_events`, or `whatsapp_outbound_jobs` during rollback. All Phase 6 consent gates remain enforced under `aisensy`.
