# PostgreSQL WhatsApp Scheduling Migration & Rollback Runbook

**Architecture:** PostgreSQL + `GET /api/cron/run` own all reminder and follow-up schedules (`whatsapp_outbound_jobs`, `whatsapp_message_logs`, `leads`, `webinar_registrations`). Zero scheduled jobs live inside WANotifier, AiSensy, or Telegram. All calendar-day logic evaluates in `Asia/Kolkata` (IST) and stores UTC `TIMESTAMPTZ`.  
**Revision Date:** 2026-12-19 — Target design extends the shared durable outbox with `channel` (`'whatsapp' | 'telegram'`), `recipient_role`, and `destination_ref` so Lead WhatsApp jobs (WANotifier) and DL Telegram jobs share retry, backoff, expiry, `uncertain_timeout`, and cancellation infrastructure **without** cross-role phone-keyed suppression. See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).  
**Related Migration Scripts:**
- [`scripts/migrate-whatsapp-jobs.ts`](../scripts/migrate-whatsapp-jobs.ts) (`npm run db:migrate:jobs`)
- [`scripts/migrate-whatsapp-phase1.ts`](../scripts/migrate-whatsapp-phase1.ts) (`npm run db:migrate:phase1`)
- *(Future — not yet created)* `scripts/migrate-telegram-and-channels.ts` (additive `dl_telegram_*` tables + outbox `channel`/`recipient_role`/`destination_ref` columns)

---

## 1. Schema & Tracking Overview

1. **`whatsapp_outbound_jobs` (PostgreSQL Transactional Outbox)**
   - Enforces `UNIQUE(job_key)` per logical communication:
     - `downline_lead_alert:lead:<leadId>`
     - `crestline_nudge_01_gentle:lead:<leadId>`, `crestline_nudge_02_interest:lead:<leadId>`, `crestline_nudge_03_action:lead:<leadId>`
     - `crestline_booking_confirmation_lead:lead:<leadId>:<bookingKeySuffix>`
     - `crestline_booking_confirmation_dl:dl:<dlId>:lead:<leadId>:<bookingKeySuffix>`
     - `crestline_reminder_booking:<scopePrefix>:<istDateKey>`
     - `crestline_reminder_event_day:<scopePrefix>:<istDateKey>`
     - `crestline_reminder_final_lead:<scopePrefix>`
     - `crestline_reminder_final_dl:dl:<dlId>:(lead:<leadId>:cal:<sec>|webinar:<webinarId>:<sec>)`
   - Phase 1 columns added safely (`ADD COLUMN IF NOT EXISTS`): `downline_id`, `scheduled_for`, `expires_at`, `cancelled_at`, `cancel_reason`.
   - Phase 1 status `'cancelled'` added alongside `pending`, `processing`, `accepted`, `failed_retryable`, `dead_letter`, `uncertain_timeout`, `suppressed`.
   - Phase 1 columns added to `downlines` (`whatsapp_opt_in`, `whatsapp_opt_in_at`, `whatsapp_consent_source`, `whatsapp_consent_version`, `whatsapp_opt_out`, `whatsapp_opt_out_at` — zero historical DLs marked opted-in automatically), `leads` (`booking_cancelled_at`, `booking_event_name`, `nudge_anchor_at`, `nudge_stage_sent`, `nudge_cancelled_at`, `last_morning_reminder_date`), `webinar_registrations` (`status`, `cancelled_at`, `last_morning_reminder_date`), and `whatsapp_message_logs` (`downline_id`, `sent_ist_date`), with indexes for scheduling, same-day morning deduplication, and cancellation queries.
2. **Preserved Legacy Flags on `leads` & `webinar_registrations`**
   - `leads.dropoff_nudge_sent`, `leads.nudge_stage_sent`, `leads.last_morning_reminder_date`, `leads.reminder_24h_sent`, `leads.reminder_1h_sent`, `webinar_registrations.reminder_24h_sent`, `webinar_registrations.reminder_1h_sent`, and `webinar_registrations.last_morning_reminder_date` remain synced when outbox jobs reach `accepted`.
   - Before processing due schedules on each cron tick, `/api/cron/run`:
     1. Converts stale `processing` locks (`> 5 minutes`) into `uncertain_timeout` (`PROCESSING_INTERRUPTED`) so interrupted sends are reconciled instead of blindly resent.
     2. Reconciles any legacy sent flags that are still `FALSE` for already-`accepted` jobs (`reconcileAcceptedJobFlags()`).
     3. Evaluates due pending/`failed_retryable` outbox jobs with live expiry, booking confirmation, same-day/preceding-day IST morning reminder suppression, and DL participant count refresh.
     4. Discovers eligible unbooked 3-stage nudge leads (`30m`, `24h`, `48h`) and Cal ID / Webinar.gg bookings cleanly.

---

## 2. Pre-Cutover Migration Procedure (AiSensy -> WANotifier)

Run these steps in order with **no production provider cutover yet** (`WHATSAPP_PROVIDER` stays `"aisensy"`):

1. **Back Up PostgreSQL Snapshot** before running schema migrations.
2. **Apply Additive PostgreSQL Migrations in Order (Backward-Compatible & Idempotent):**
   ```bash
   npm run db:init
   npm run db:migrate:webhooks
   npm run db:migrate:consent
   npm run db:migrate:jobs
   npm run db:migrate:phase1
   ```
   All Phase 1 migrations use `ADD COLUMN IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`, preserve existing AiSensy history and consent data, and are safe to re-run.
3. **Verify Compliance & Consent Backfill:**
   - Run AiSensy verified opt-in / opt-out reconciliation if applicable (`npm run db:reconcile:consent -- --file=... --dry-run` first).
   - Confirm no legacy `NULL` consent leads were marked opted in.
4. **Configure Environment Variables in Render (Keep `WHATSAPP_PROVIDER="aisensy"` during setup):**
   - Set `AISENSY_NUDGE_01_CAMPAIGN`..`AISENSY_REMINDER_FINAL_DL_CAMPAIGN` if Phase 1 templates are active on AiSensy.
   - Set `WANOTIFIER_PAYLOAD_MODE` (`custom` recommended), `WANOTIFIER_WEBHOOK_SECRET`, and the **8 target Lead/inbound** Phase 1 `WANOTIFIER_*_WEBHOOK_URL` variables (+ `PARAM_COUNT` guards). *(Current `1cc823a` validator still checks 11 until Phase 5 removes the 3 DL workflows; do **not** create DL templates in WANotifier.)*
   - For future Telegram DL notifications (Phases 3–4), set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (`sync: false`), `TELEGRAM_BOT_USERNAME`, and `TELEGRAM_DL_NOTIFICATIONS_ENABLED`.
   - Run config validation cleanly:
     ```bash
     npm run config:validate:wanotifier
     ```
5. **Configure WANotifier Inbound Webhook:**
   - Point WANotifier webhook URL to `https://<your-domain>/api/webhooks/wanotifier` with `WANOTIFIER_WEBHOOK_SECRET` and events `message.received`, `contact.created`, `contact.updated`.
6. **Cut Over Outbound Provider (Only After Live Verification):**
   - Wait for `/api/cron/run` advisory lock to finish if active, then update `WHATSAPP_PROVIDER="wanotifier"` in Render environment variables and restart/redeploy.
   - Keep `POST /api/webhooks/aisensy` and AiSensy credentials intact until inbound & outbound traffic stabilization is confirmed.

---

## 3. Rollback Considerations (Schema & Provider)

1. **Immediate Provider Rollback (`WANOTIFIER` -> `AISENSY`):**
   - Change `WHATSAPP_PROVIDER="aisensy"` in Render and redeploy/restart.
   - **Zero Duplicate Guarantees:** Any message already marked `status = 'accepted'` under `provider = 'wanotifier'` inside `whatsapp_outbound_jobs` retains its `UNIQUE(job_key)` lock and legacy sent flag (`dropoff_nudge_sent` / `nudge_stage_sent` / `last_morning_reminder_date` / `reminder_24h_sent` / `reminder_1h_sent`). AiSensy **will not** resend already-accepted messages.
2. **Database Schema Rollback Considerations:**
   - Phase 1 columns are strictly additive (`NULL`/default-populated) and do not remove or alter existing columns; prior application code ignores them safely, so no destructive `DROP COLUMN` is required during an emergency rollback.
   - Never drop `whatsapp_consents`, `whatsapp_opt_outs`, `webhook_events`, `whatsapp_outbound_jobs`, or `whatsapp_message_logs` during rollback.
3. **Inspect & Reconcile Uncertain Timeouts:**
   - Query `GET /api/admin/whatsapp-jobs?status=uncertain_timeout` (with Admin Bearer token) and reconcile via `POST /api/admin/whatsapp-jobs/:id/reconcile` (`confirm_sent` or `requeue_retry`).
