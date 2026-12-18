# Migration Checklist: AiSensy to WANotifier Advanced

**Repository:** `https://github.com/NeelkanthMehta/crestline-webinar-funnel` (`rajivs-forever-webinar-funnel`)  
**Branch:** `feature/wanotifier-migration`  
**Target Plan:** WANotifier Advanced (₹4,999/month)  
**Production Provider Status:** Still **`WHATSAPP_PROVIDER="aisensy"`** (NOT switched to WANotifier)  
**Reference Contract:** [`docs/wanotifier-api-contract.md`](./wanotifier-api-contract.md)

---

## 1. Completed & Verified in Codebase + Automated Tests (Mocked Harnesses)

> [!NOTE]
> Items below are **verified through automated tests** (`npm test`, `npm run lint`, `npm run build`) using local HTTP servers, mock `fetch` stubs, and in-memory PostgreSQL runners. **Zero live WANotifier account tests have been executed yet.**

- [x] **Provider Abstraction & Rollback Safety (`server/whatsapp.ts`, `server/aisensy.ts`, `server/wanotifier.ts`):**
  - `WHATSAPP_PROVIDER` defaults to `"aisensy"` and AiSensy routes/adapter remain intact for immediate rollback.
  - Five independent notification URL env vars (`WANOTIFIER_*_WEBHOOK_URL`) wired for all 5 workflows; general Messaging API (`/api/v1/messages`) is not used for templates.
  - Outbound HTTP timeouts mark jobs `uncertain_timeout` (`retryable: false`) without automatic blind retries.
- [x] **Template Variable Validation (`server/whatsappTemplates.ts`, `server/wanotifierConfigValidator.ts`):**
  - Optional per-workflow `WANOTIFIER_*_PARAM_COUNT` and `WANOTIFIER_*_VAR_KEYS` count checks reject mismatches (`TEMPLATE_PARAM_COUNT_MISMATCH`) before any HTTP call.
- [x] **Inbound Webhook Security, Official Schemas & Retry Idempotency (`server.ts`, `server/wanotifierWebhook.ts`, `server/db.ts`):**
  - `POST /api/webhooks/wanotifier` mounted with `express.raw` before `express.json` for raw-body HMAC-SHA256 verification (`X-Notifier-Signature`, `401` on invalid/missing).
  - Parses official `message.received` (`data.message.message.body`, `wa_message_id`, `from`, `direction`, `data.contact.subscription`), `contact.created`, and `contact.updated` (strictly ignoring `data.previous_contact`).
  - `webhook_events` (`UNIQUE(provider, delivery_id)`) deduplicates completed deliveries and safely re-claims `'failed'` deliveries on WANotifier retries (`1m`, `5m`, `15m`, manual).
  - Bounded outbound wait budget acknowledges valid webhooks within WANotifier's 10-second limit (`200` fast path / `202` async path) only after DB persistence succeeds.
- [x] **PostgreSQL Consent & Opt-Out Enforcement (`server/db.ts`, `server/consentReconciliation.ts`):**
  - Enforces opt-out and explicit consent in PostgreSQL before every send; syncs `subscription: "unsubscribed"` from WANotifier webhooks without allowing `subscribed` to reactivate opted-out or unknown contacts.
  - Preserves original `opted_out_at` and consent audit history across duplicate `STOP` deliveries.
- [x] **Honest Delivery Status Separation (`server/whatsappJobs.ts`, `server.ts`, `src/pages/AdminDashboard.tsx`):**
  - Backend API and Admin Settings UI separate Request Attempted, Provider Accepted, Message Sent, Message Delivered, Message Read, and Message Failed without fabricating `sent`/`delivered`/`read` from HTTP `2xx`.

---

## 2. Still Awaiting Account-Side Evidence & Owner Setup

- [ ] **WABA & WhatsApp Number Retention Check:** Confirm whether existing AiSensy WABA & number migrate to WANotifier or use a new number; update `FUNNEL_WHATSAPP_NUMBER` if changed.
- [ ] **Resolve `video_dropoff_nudge` Template Parameter Count:** Confirm whether the Meta-approved template in WANotifier uses 1 variable (`{{1}}`) or 2 variables (`{{1}}`, `{{2}}`), align code/template if 2, and set `WANOTIFIER_NUDGE_PARAM_COUNT` in Render.
- [ ] **Create & Save All 5 Transactional Notifications in WANotifier:**
  - `funnel_link_reply` -> `WANOTIFIER_FUNNEL_WEBHOOK_URL`
  - `downline_lead_alert` -> `WANOTIFIER_ALERT_WEBHOOK_URL`
  - `booking_confirmed` -> `WANOTIFIER_BOOKING_WEBHOOK_URL`
  - `video_dropoff_nudge` -> `WANOTIFIER_NUDGE_WEBHOOK_URL`
  - `session_reminder` -> `WANOTIFIER_REMINDER_WEBHOOK_URL`
- [ ] **Capture Account-Side Payload & Response Evidence:**
  - Screenshot/export `Default` JSON formats or `Custom` ("Listen to incoming request") field mappings for all 5 notifications.
  - Record real `200`/`201` and `4xx` response bodies from one saved notification webhook URL.
  - Capture live `message.received` (text, interactive button, media caption), `contact.created`, and `contact.updated` payloads via webhook test endpoint.
  - Confirm whether `status: "unsubscribed"` blocks Transactional Notifications in WANotifier and whether Basic Automations `STOP` emits `contact.updated`.
- [ ] **Export & Reconcile AiSensy Consents/Opt-Outs:** Run `npm run db:reconcile:consent -- --dry-run` then live reconcile against NeonDB.
- [ ] **Run Additive NeonDB Migrations:** `npm run db:migrate:webhooks`, `db:migrate:consent`, `db:migrate:jobs` (after taking a NeonDB backup).
- [ ] **Populate Render Secrets & Run `npm run config:validate:wanotifier`:** Confirm `valid: true` with zero errors/warnings before switching `WHATSAPP_PROVIDER="wanotifier"`.

---

## 3. Live Staging Verification & Cutover (Not Yet Executed)

- [ ] **Live WANotifier Account Smoke Test (Controlled Test Phones):**
  - Inbound `[Ref:910000847301]` -> `whatsapp_referrals` row -> `funnel_link_reply` received on WhatsApp.
  - Step 1 lead submission -> `downline_lead_alert` received by test downline.
  - Cal ID & Webinar.gg booking -> `booking_confirmed` received.
  - `/api/cron/run` -> `video_dropoff_nudge` + `session_reminder` received and flags flipped only on `accepted`.
  - Inbound `STOP` -> opt-out persisted and subsequent cron/outbound send suppressed.
  - Check **WANotifier Dashboard -> Analytics & Reports -> Notifications** to reconcile Sent / Delivered / Read outcomes.
- [ ] **Cutover & 48-Hour Monitoring:** Switch `WHATSAPP_PROVIDER="wanotifier"` in Render only after all Section 2 & live smoke checks pass; disable conflicting WANotifier auto-replies and AiSensy inbound webhook.

---

## 4. Rollback Plan (Preserved & Ready)

1. **Immediate Provider Rollback:** Set `WHATSAPP_PROVIDER="aisensy"` in Render Environment (no code deploy required if `AISENSY_API_KEY` and `AISENSY_*_CAMPAIGN` remain configured), or redeploy prior `main`.
2. **Inbound Webhook Rollback:** `/api/webhooks/aisensy` remains mounted and active in `server.ts`.
3. **Cron & Flag Safety:** `dropoff_nudge_sent`, `reminder_24h_sent`, and `reminder_1h_sent` only flip to `TRUE` upon provider acceptance (`2xx`). Failed WANotifier jobs stay recoverable in `whatsapp_outbound_jobs` (`failed_retryable`), while `uncertain_timeout` jobs stay held for manual reconciliation.
