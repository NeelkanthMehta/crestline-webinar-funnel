# Migration Checklist: AiSensy to WANotifier Advanced

**Repository:** `https://github.com/NeelkanthMehta/crestline-webinar-funnel` (`rajivs-forever-webinar-funnel`)  
**Branch:** `feature/wanotifier-migration`  
**Target Plan:** WANotifier Advanced (₹4,999/month)  
**Production Provider Status:** Still **`WHATSAPP_PROVIDER="aisensy"`** (NOT switched to WANotifier)  
**Revision Date:** 2026-12-19 — **WANotifier Lead-Only + Telegram for DLs**  
**Reference Spec & Contract:** [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md), [`docs/wanotifier-api-contract.md`](./wanotifier-api-contract.md)

> [!IMPORTANT]
> **Architecture Revision (2026-12-19):** All Downline Leader (DL) communications move exclusively to a dedicated **Crestline Telegram bot** (no WhatsApp fallback). Items below distinguish existing mocked WhatsApp scaffolding from **unimplemented** target work (consent isolation, channel-independent router, Telegram bot, WANotifier DL scope reduction).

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

- [ ] **Phase 1 — Consent Isolation & Security Hardening (Not Yet Implemented):**
  - Remove cross-role cascades in `recordWhatsAppOptOut()`, `clearWhatsAppOptOut()`, `recordDownlineConsent()`, `checkWhatsAppConsentAndSuppression()`, and `suppressPendingJobsForPhone()`.
  - Fix `checkOptOut` fail-closed behavior (`server/whatsapp.ts`), pass `downlineId: matchedSponsor.id` in `server/leadCapture.ts`, enforce `https://` in `server/wanotifier.ts` production runtime, and review non-prod webhook secret enforcement.
- [ ] **Phase 2 — Channel-Independent Notification Layer (Not Yet Implemented):**
  - Introduce `server/notifications.ts` routing `'lead'`/`'inbound_contact'` -> WhatsApp and `'downline'` -> Telegram.
  - Extend `whatsapp_outbound_jobs` & `whatsapp_message_logs` additively (`channel`, `recipient_role`, `destination_ref`).
- [ ] **Phase 3 — DL Telegram Bot Integration (Not Yet Implemented):**
  - Add `dl_telegram_accounts`, `dl_telegram_verification_tokens`, `dl_telegram_audit_events`, and verification rate-limit tables.
  - Implement `server/telegram.ts`, `server/telegramVerification.ts`, `server/telegramWebhook.ts` (`POST /api/webhooks/telegram`), and Admin UI activation link/status/rebind controls.
  - Create dedicated BotFather bot, set `TELEGRAM_BOT_TOKEN` & `TELEGRAM_WEBHOOK_SECRET` as Render `sync: false` secrets, register webhook with `secret_token`.
- [ ] **WABA & WhatsApp Number Retention Check (Leads Only):** Confirm whether existing AiSensy WABA & number migrate to WANotifier or use a new number; update `FUNNEL_WHATSAPP_NUMBER` if changed.
- [ ] **Resolve `video_dropoff_nudge` Template Parameter Count:** Confirm whether the legacy Meta template uses 2 variables (`leadName`, `resumeUrl`) if retained for rollback.
- [ ] **Create & Save Target 8 Lead/Inbound Transactional Notifications in WANotifier (DO NOT create the 3 DL templates in WANotifier):**
  - `funnel_link_reply` -> `WANOTIFIER_FUNNEL_WEBHOOK_URL`
  - `crestline_nudge_01_gentle` -> `WANOTIFIER_NUDGE_01_WEBHOOK_URL`
  - `crestline_nudge_02_interest` -> `WANOTIFIER_NUDGE_02_WEBHOOK_URL`
  - `crestline_nudge_03_action` -> `WANOTIFIER_NUDGE_03_WEBHOOK_URL`
  - `crestline_booking_confirmation_lead` -> `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL`
  - `crestline_reminder_booking` -> `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL`
  - `crestline_reminder_event_day` -> `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL`
  - `crestline_reminder_final_lead` -> `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL`
  - *(Superseded — migrating to Telegram, remove from WANotifier in Phase 5: `downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`.)*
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

- [ ] **Live WANotifier Account Smoke Test — Leads Only (Controlled Test Phones):**
  - Inbound `[Ref:910000847301]` -> `whatsapp_referrals` row -> `funnel_link_reply` received on WhatsApp.
  - Cal ID & Webinar.gg booking -> `crestline_booking_confirmation_lead` received.
  - `/api/cron/run` -> `crestline_nudge_01..03` + `crestline_reminder_booking` / `event_day` / `final_lead` received and flags flipped only on `accepted`.
  - Inbound `STOP` -> Lead opt-out persisted and subsequent Lead WA sends suppressed (without affecting any DL Telegram binding).
  - Check **WANotifier Dashboard -> Analytics & Reports -> Notifications** to reconcile Sent / Delivered / Read outcomes.
- [ ] **Live Telegram Bot Smoke Test — DLs Only (Controlled Test DLs, After Phase 3):**
  - Activation via one-time link (`/start <token>`), duplicate/expired/reused token rejection, `/status`, `/stop`, `/start` non-override, `/reactivate`, unsupported message response.
  - Step 1 sponsor-locked lead -> `downline_lead_alert` received on Telegram; booking -> `crestline_booking_confirmation_dl`; T-60m -> `crestline_reminder_final_dl` (zero PII, token stripped).
  - Confirm **no WhatsApp fallback** fires if DL Telegram is unverified or blocked.
- [ ] **Cutover & 48-Hour Monitoring:** Cut over DL Telegram independently (Phase 4) and Lead `WHATSAPP_PROVIDER="wanotifier"` (Phase 5) only after owner sign-off; disable conflicting WANotifier auto-replies and secure/decommission legacy unauthenticated `/api/webhooks/aisensy`.

---

## 4. Rollback Plan (Preserved & Ready)

1. **Immediate Provider Rollback:** Set `WHATSAPP_PROVIDER="aisensy"` in Render Environment (no code deploy required if `AISENSY_API_KEY` and `AISENSY_*_CAMPAIGN` remain configured), or redeploy prior `main`.
2. **Inbound Webhook Rollback:** `/api/webhooks/aisensy` remains mounted and active in `server.ts`.
3. **Cron & Flag Safety:** `dropoff_nudge_sent`, `reminder_24h_sent`, and `reminder_1h_sent` only flip to `TRUE` upon provider acceptance (`2xx`). Failed WANotifier jobs stay recoverable in `whatsapp_outbound_jobs` (`failed_retryable`), while `uncertain_timeout` jobs stay held for manual reconciliation.
