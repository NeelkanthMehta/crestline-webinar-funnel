# Incident Recovery & Rollback Procedure: WANotifier (Leads) & Telegram (DLs)

> [!CAUTION]
> **AiSensy Permanently Retired (2026-12-19):**
> AiSensy has been **permanently removed** from the active application on `feature/wanotifier-migration`. There is **no** `WHATSAPP_PROVIDER` selector, **no** AiSensy adapter, **no** `/api/webhooks/aisensy` route, and **no** AiSensy rollback path.
> - **Leads (WhatsApp):** Exclusively **WANotifier**.
> - **Downline Leaders (DLs):** Exclusively **Crestline Telegram bot** (no WhatsApp fallback).
> - *Production precaution:* If an older live Render deployment is still running a pre-retirement commit, do **not** deploy this branch until the 8 Lead WANotifier workflows, `WANOTIFIER_WEBHOOK_SECRET`, and (when ready) Telegram DL bot are verified.

**Trigger Conditions:**  
Execute incident containment immediately if any of the following occur and cannot be resolved within 10–15 minutes:
- WANotifier outbound requests return sustained `401`/`403` authentication failures or Meta `132000`/`131047` template errors blocking Lead journeys.
- Inbound webhook (`POST /api/webhooks/wanotifier`) fails signature verification, returns `503` (missing `WANOTIFIER_WEBHOOK_SECRET`), or drops attribution.
- Scheduled `/api/cron/run` produces rising `dead_letter` or `uncertain_timeout` jobs.
- *(Post-Phase 3)* Telegram Bot API calls for DLs fail or emit rising `dead_letter` / `uncertain_timeout` jobs.

---

## Recovery Guarantees

- **Zero Duplicate Messages on Accepted Jobs:** Every accepted send is recorded in `whatsapp_outbound_jobs` (`UNIQUE(job_key)`, `status = 'accepted'`) alongside synced legacy flags (`dropoff_nudge_sent`, `reminder_24h_sent`, `reminder_1h_sent`). Already-accepted jobs are **never** resent on retry or redeployment.
- **Automatic Recovery of Queued Transient Failures:** Any job marked `failed_retryable` during a temporary WANotifier or network outage retains its payload in PostgreSQL and is retried automatically once service recovers.
- **Fail-Closed Consent & Role Isolation:** Lead WhatsApp opt-outs/suppressions remain enforced in `whatsapp_opt_outs`, `whatsapp_consents`, and `leads` (DB errors fail closed on `checkOptOut`), strictly isolated from DL Telegram preferences.

---

## Step-by-Step Incident Containment & Recovery Procedure

### Step 1 — Pause Outbound Messaging (Global Kill Switch & External Cron)
1. **Immediate WhatsApp Lead outbound pause:** Set `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"` (or remove/unset it) in Render and restart/redeploy.
   - **Warning:** Only exact `"true"` enables outbound Lead WhatsApp messaging across all 8 workflows (`funnel_link_reply`, `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`). Deploying without `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=true` disables all application-originated WhatsApp messaging.
   - **In-flight request behavior:** Requests that already transmitted an HTTP call to WANotifier before the restart/flip may still be accepted by WANotifier and must be reconciled via **WANotifier Dashboard -> Analytics & Reports -> Notifications** (`confirm_sent` remains enabled on `uncertain_timeout` jobs even while disabled). Retry attempt 2 halts immediately if the switch flips off mid-flight, and post-fence blocks finish cleanly without recording a false HTTP attempt or `uncertain_manual_review`.
   - **Inbound consent stays active:** Webhook signature verification, `STOP`/opt-out recording, consent audit history, and authorized reactivation continue running normally while outbound messaging is disabled.
2. Pause the external scheduler calling `GET /api/cron/run` so no new scheduled jobs fire while diagnosing, and wait 30–60 seconds for any active advisory lock in `/api/cron/run` to release.
3. *(Post-Phase 3, DL-only pause)* To halt faulty outbound DL Telegram notifications without affecting Leads, set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` in Render. **Never** fall back to WhatsApp for DLs.

### Step 2 — Verify WANotifier Configuration & Secrets
1. Run `npm run config:validate:wanotifier` against the service environment to verify `WANOTIFIER_API_KEY` (Option A session reply), all **7 required template-based** `WANOTIFIER_*_WEBHOOK_URL` values, `WANOTIFIER_PAYLOAD_MODE="custom"`, and `WANOTIFIER_WEBHOOK_SECRET`.
2. Confirm no deprecated `WANOTIFIER_FUNNEL_*` template env vars or DL `WANOTIFIER_*` env vars remain set and all URLs use `https://`.
3. **No automatic Marketing template fallback:** On Option A session reply (`funnel_link_reply`) failures, expired 24-hour service windows, missing `WANOTIFIER_API_KEY`, or retry exhaustion, do **not** enable or fall back to the externally retained Funnel Link Reply Marketing template without explicit leadership sign-off.
4. If an application-level regression was introduced by a recent deploy, roll back to the previous **WANotifier-based** Render release (do **not** retain AiSensy as a rollback provider).

### Step 3 — Inspect & Reconcile Any `uncertain_timeout` Jobs Before Resuming Cron
1. Query protected admin endpoint with Admin Bearer token:
   ```text
   GET /api/admin/whatsapp-jobs?status=uncertain_timeout
   ```
2. Check **WANotifier Dashboard -> Analytics & Reports -> Notifications** for each Lead WhatsApp job (`channel = 'whatsapp'`, `masked_phone`, `workflow`, `created_at`):
   - **If WANotifier already sent/delivered it:** Mark confirmed to prevent resend:
     ```json
     POST /api/admin/whatsapp-jobs/<id>/reconcile
     {"action":"confirm_sent","providerMessageId":"<optional-wamid>"}
     ```
   - **If WANotifier has zero record of sending it:** Safely requeue so WANotifier retries cleanly on resume:
     ```json
     POST /api/admin/whatsapp-jobs/<id>/reconcile
     {"action":"requeue_retry"}
     ```
3. Check `status=dead_letter` entries from config/template failures; fix the underlying template or URL mapping before requeuing.

### Step 4 — Verify Inbound Webhook Delivery
1. Confirm `POST /api/webhooks/wanotifier` responds `200`/`202` with valid `X-Notifier-Signature` (`503` indicates `WANOTIFIER_WEBHOOK_SECRET` is unset — restore secret immediately).
2. In WANotifier, manually retry any failed webhook deliveries once healthy; `webhook_events` (`UNIQUE(provider, delivery_id)`) deduplicates safely.
3. For expired pending `funnel_link_reply` session replies (`SERVICE_WINDOW_EXPIRED` or `INBOUND_TIMESTAMP_*`), verify audit metadata in `webhook_events.recovery_payload.audit`. They are transitioned to terminal non-recoverable state (`recoverable: false`) and must **not** be retried indefinitely or redirected to the Marketing template.
4. For `DISPATCH_INTERRUPTED_UNCERTAIN`, `LEGACY_PROCESSING_UNCERTAIN`, or `LEGACY_PENDING_UNCERTAIN` webhook events (`dispatchState = 'uncertain_manual_review'`, `recoverable = false`), inspect **WANotifier Dashboard -> Analytics & Reports -> Notifications** before taking any manual action. Do **not** blindly resend — the pre-dispatch fence intentionally trades automatic retry for at-most-once protection against duplicate free-form session replies.

### Step 5 — Safe Re-Enablement, Backlog Inspection & Resuming Cron
1. **Disabled-state & backlog semantics:**
   - Outbox jobs created or discovered while `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` is disabled are recorded in `blocked_provider_unavailable` (`provider='wanotifier'`, `attempts=0`, `last_error_code='WHATSAPP_NOTIFICATIONS_DISABLED'`) and **cannot** auto-dispatch when re-enabled or be marked `confirm_sent`.
   - Pre-existing due `pending`/`failed_retryable` WhatsApp jobs seen by `/api/cron/run` while disabled transition to `blocked_provider_unavailable` (`WHATSAPP_NOTIFICATIONS_DISABLED`) without consuming attempts.
   - Pre-existing `pending` inbound `funnel_link_reply` webhook events transition to `status='processed'`, `recoverable=false`, `dispatchState='completed'`, `outcome='whatsapp_notifications_disabled'` without entering `dispatch_started` or extending the original 24-hour window.
   - **Important residual limitation:** Because the database schema has no persistent pause-epoch column, if `pending` or `failed_retryable` WhatsApp jobs existed *before* disabling and `/api/cron/run` did **not** run while disabled (or their `next_attempt_at` is still in the future), inspect them before re-enabling:
     ```sql
     SELECT id, workflow, status, scheduled_for, expires_at, next_attempt_at, last_error_code
     FROM whatsapp_outbound_jobs
     WHERE channel = 'whatsapp' AND status IN ('pending', 'failed_retryable')
     ORDER BY next_attempt_at ASC;
     ```
     Verify relevance/consent/expiry so stale or unwanted pre-pause jobs are cancelled before setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"`.
2. Re-enable `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"` only after separate owner approval, then re-enable the external cron scheduler calling `GET /api/cron/run`.
3. Confirm HTTP `200` and monitor `retriesRecovered`, `deadLettered`, `uncertainTimeouts`, `blockedUnavailable`, and `acceptedFlagsSynced`.
4. **Never** truncate or drop `whatsapp_outbound_jobs`, `whatsapp_message_logs`, `webhook_events`, `whatsapp_consents`, `whatsapp_opt_outs`, or historical `provider = 'aisensy'` audit rows.
