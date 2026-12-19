# Emergency Rollback Procedure: WANotifier to AiSensy

**Trigger Conditions:**  
Execute rollback immediately if any of the following occur after cutover and cannot be resolved within 10–15 minutes:
- WANotifier outbound requests return sustained `401`/`403` authentication failures or Meta `132000`/`131047` template errors blocking user journeys.
- Inbound webhook (`POST /api/webhooks/wanotifier`) fails delivery or drops attribution.
- Scheduled `/api/cron/run` produces rising `dead_letter` or `uncertain_timeout` jobs.

> [!NOTE]
> **2026-12-19 Dual-Channel Rollback Scope (Target Architecture):**
> - **Leads (WhatsApp):** Roll back between `WHATSAPP_PROVIDER="wanotifier"` and `WHATSAPP_PROVIDER="aisensy"` cleanly as documented below.
> - **Downline Leaders (Telegram):** There is **NO WhatsApp fallback** for DLs after Telegram cutover. To halt faulty outbound DL Telegram notifications safely without affecting Leads, set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` (planned Phase 3 kill switch) while investigating — pending jobs remain preserved in the outbox and `dl_telegram_accounts` / `dl_telegram_audit_events` tables are **never** dropped.
> - Note: Legacy `POST /api/webhooks/aisensy` is currently **unauthenticated** — secure or disable it once Lead WANotifier cutover stabilizes.

---

## Rollback Guarantees Verified in Automated Tests

- **Zero Duplicate Messages on Accepted Jobs:** Every message accepted by WANotifier before rollback is recorded in `whatsapp_outbound_jobs` (`UNIQUE(job_key)`, `status = 'accepted'`) alongside synced legacy flags (`dropoff_nudge_sent`, `reminder_24h_sent`, `reminder_1h_sent`). AiSensy will **never** resend a job already accepted by WANotifier.
- **Automatic Recovery of Queued Transient Failures:** Any job marked `failed_retryable` during a WANotifier outage retains its template variables in PostgreSQL and is retried seamlessly under `aisensy` on the next `/api/cron/run`.
- **Consent & Opt-Out Preservation:** Opt-outs and unsubscribes recorded via WANotifier `STOP` or `contact.updated` remain enforced in `whatsapp_opt_outs`, `whatsapp_consents`, and `leads` under AiSensy.

---

## Step-by-Step Rollback Procedure

### Step 1 — Pause External Cron
1. Pause the external scheduler calling `GET /api/cron/run` so no new jobs fire mid-switch.
2. Wait 30–60 seconds for any active advisory lock in `/api/cron/run` to release.

### Step 2 — Restore AiSensy Provider Selection in Render
1. Open Render -> `crestline-webinar-funnel` -> **Environment**.
2. Confirm retained AiSensy variables are still populated:
   - `AISENSY_API_KEY`
   - All `AISENSY_*_CAMPAIGN` variables (both Phase 1 `AISENSY_NUDGE_01_CAMPAIGN`..`AISENSY_REMINDER_FINAL_DL_CAMPAIGN` and legacy rollback campaigns `AISENSY_FUNNEL_CAMPAIGN`, `AISENSY_ALERT_CAMPAIGN`, `AISENSY_BOOKING_CAMPAIGN`, `AISENSY_NUDGE_CAMPAIGN`, `AISENSY_REMINDER_CAMPAIGN`)
3. Change:
   ```env
   WHATSAPP_PROVIDER="aisensy"
   ```
4. Save to trigger Render restart and confirm `GET /api/health` returns `200 {"ok":true}`.

### Step 3 — Restore Inbound Webhook Routing (If WABA Remained / Supported on AiSensy)
1. If inbound WhatsApp traffic is still routed through AiSensy or switching back on WABA, point AiSensy's inbound webhook to:
   `https://<APP_URL_HOST>/api/webhooks/aisensy` *(route remains mounted and active in `server.ts`)*.
2. Do **not** delete `POST /api/webhooks/wanotifier` or `webhook_events` records so audit history stays intact.

### Step 4 — Inspect & Reconcile Any `uncertain_timeout` Jobs Before Resuming Cron
1. Query protected admin endpoint with Admin Bearer token:
   ```bash
   GET /api/admin/whatsapp-jobs?status=uncertain_timeout
   ```
2. Check WANotifier **Analytics & Reports > Notifications** for each listed recipient (`masked_phone`, `workflow`, `created_at`):
   - **If WANotifier already sent/delivered it:** Mark confirmed to prevent AiSensy resend:
     ```bash
     POST /api/admin/whatsapp-jobs/<id>/reconcile
     {"action":"confirm_sent","providerMessageId":"<optional-wamid>"}
     ```
   - **If WANotifier has zero record of sending it:** Safely requeue so AiSensy delivers it cleanly on resume:
     ```bash
     POST /api/admin/whatsapp-jobs/<id>/reconcile
     {"action":"requeue_retry"}
     ```
3. Check `status=dead_letter` entries from WANotifier config/template failures; if those prospects still need delivery under AiSensy, update after fixing root cause or requeue explicitly.

### Step 5 — Resume Cron Safely & Verify Logs
1. Re-enable the external cron scheduler calling `GET /api/cron/run`.
2. Confirm HTTP `200` response and inspect `cronSummary` (`retriesRecovered`, `nudges`, `reminders`).
3. Verify new `whatsapp_message_logs` rows show `provider = 'aisensy'` and `accepted = true`, while prior `provider = 'wanotifier'` `accepted` rows remain untouched.

### Step 6 — Preserve History
- Do **not** truncate or drop `whatsapp_outbound_jobs`, `whatsapp_message_logs`, `webhook_events`, `whatsapp_consents`, or `whatsapp_opt_outs`. All delivery, timeout, and consent records remain queryable across providers.
