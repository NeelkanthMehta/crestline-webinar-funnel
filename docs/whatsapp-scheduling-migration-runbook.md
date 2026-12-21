# PostgreSQL WhatsApp Scheduling Migration & Rollback Runbook

**Architecture:** PostgreSQL + `GET /api/cron/run` own all reminder and follow-up schedules (`whatsapp_outbound_jobs`, `whatsapp_message_logs`, `leads`, `webinar_registrations`). Zero scheduled jobs live inside WANotifier or Telegram. All calendar-day logic evaluates in `Asia/Kolkata` (IST) and stores UTC `TIMESTAMPTZ`.  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER` selector, no AiSensy rollback).  
**Revision Date:** 2026-12-21 — The shared durable outbox includes additive `channel` (`'whatsapp' | 'telegram'`), `recipient_role`, and `destination_ref` columns so the 8 Lead WhatsApp workflows (WANotifier) and 3 DL Telegram workflows share retry, backoff, expiry, `uncertain_timeout`, and cancellation infrastructure **without** cross-role phone-keyed suppression. Telegram staging verification is complete. See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).  
**Related Migration Scripts:**
- [`scripts/migrate-whatsapp-jobs.ts`](../scripts/migrate-whatsapp-jobs.ts) (`npm run db:migrate:jobs`)
- [`scripts/migrate-whatsapp-phase1.ts`](../scripts/migrate-whatsapp-phase1.ts) (`npm run db:migrate:phase1`)
- [`scripts/migrate-telegram-phase3-stage1.ts`](../scripts/migrate-telegram-phase3-stage1.ts) (additive `dl_telegram_*` tables & outbox channel columns)

---

## 1. Schema & Tracking Overview

1. **`whatsapp_outbound_jobs` (PostgreSQL Transactional Outbox)**
   - Enforces `UNIQUE(job_key)` per logical communication:
     - `downline_lead_alert:lead:<leadId>`
     - `crestline_nudge_01_gentle:lead:<leadId>`, `crestline_nudge_02_interest:lead:<leadId>`, `crestline_nudge_03_action:lead:<leadId>`
     - `crestline_booking_confirmation_lead:lead:<leadId>:<bookingKeySuffix>` *(reschedules use `:resched:<startEpochSec>` for fresh idempotent confirmations)*
     - `crestline_booking_confirmation_dl:dl:<dlId>:lead:<leadId>:<bookingKeySuffix>` *(reschedules use `:resched:<startEpochSec>`)*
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
     4. Discovers eligible unbooked 3-stage nudge leads (`30m`, `24h`, `48h`) and Cal ID / Webinar.gg bookings with authoritative start timestamps (alternate-day 9:00 AM IST early reminders when booked >2 calendar days ahead, event-day 9:00 AM IST, and final 60-minute reminders).

---

## 2. Pre-Cutover Migration Procedure (WANotifier Leads + Pending Telegram DLs)

Run these steps in order before deploying `feature/wanotifier-migration` (AiSensy is permanently retired on this branch):

1. **Back Up PostgreSQL Snapshot** before running schema migrations.
2. **Apply Additive PostgreSQL Migrations in Order (Backward-Compatible & Idempotent):**
   ```bash
   npm run db:init
   npm run db:migrate:webhooks
   npm run db:migrate:consent
   npm run db:migrate:jobs
   npm run db:migrate:phase1
   ```
   All additive columns (`channel`, `recipient_role`, `destination_ref`, Phase 1 columns) use `ADD COLUMN IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`, preserve historical `provider = 'aisensy'` audit records and consent data, and are safe to re-run.
3. **Verify Compliance & Consent Backfill (One-Time Historical Import):**
   - Run historical AiSensy verified opt-in / opt-out reconciliation if applicable (`npm run db:reconcile:consent -- --file=... --dry-run` first).
   - Confirm no legacy `NULL` consent leads were marked opted in.
4. **Configure Environment Variables in Render:**
   - Remove deprecated `WHATSAPP_PROVIDER`, `AISENSY_*`, and DL `WANOTIFIER_*` env vars.
   - Set `WANOTIFIER_PAYLOAD_MODE` (`custom` recommended), `WANOTIFIER_WEBHOOK_SECRET`, and the **8 required Lead/inbound** `WANOTIFIER_*_WEBHOOK_URL` variables (+ `PARAM_COUNT` guards). Do **not** create DL templates in WANotifier.
   - For future Telegram DL notifications (Phase 3), reserve `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (`sync: false`), `TELEGRAM_BOT_USERNAME`, and `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`.
   - Run config validation cleanly:
     ```bash
     npm run config:validate:wanotifier
     ```
5. **Configure WANotifier Inbound Webhook:**
   - Point WANotifier webhook URL to `https://<your-domain>/api/webhooks/wanotifier` with `WANOTIFIER_WEBHOOK_SECRET` and events `message.received`, `contact.created`, `contact.updated`.
6. **Deploy & Resume Cron:**
   - Wait for any active `/api/cron/run` advisory lock to finish, deploy `feature/wanotifier-migration`, verify `GET /api/health` and live Lead webhook/outbound smoke tests, then resume cron.

---

## 3. Incident Recovery & Schema Safety

1. **No AiSensy Rollback / No DL WhatsApp Fallback:**
   - Pause `/api/cron/run` during WANotifier incidents; set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` to pause DL Telegram notifications without affecting Leads. See [`docs/wanotifier-rollback.md`](./wanotifier-rollback.md).
   - **Zero Duplicate Guarantees:** Any message already marked `status = 'accepted'` inside `whatsapp_outbound_jobs` retains its `UNIQUE(job_key)` lock and legacy sent flag.
2. **Database Schema Safety:**
   - All new columns are strictly additive (`NULL`/default-populated) and do not remove or alter historical columns.
   - Never drop `whatsapp_consents`, `whatsapp_opt_outs`, `webhook_events`, `whatsapp_outbound_jobs`, or `whatsapp_message_logs`.
3. **Inspect & Reconcile Uncertain Timeouts:**
   - Query `GET /api/admin/whatsapp-jobs?status=uncertain_timeout` (with Admin Bearer token) and reconcile via `POST /api/admin/whatsapp-jobs/:id/reconcile` (`confirm_sent` or `requeue_retry`).
