# Migration Checklist: AiSensy to WANotifier Advanced

**Repository:** `https://github.com/NeelkanthMehta/crestline-webinar-funnel` (`rajivs-forever-webinar-funnel`)  
**Branch:** `feature/wanotifier-migration`  
**Target Plan:** WANotifier Advanced (₹4,999/month)  
**Production Provider Status:** **AiSensy permanently retired on `feature/wanotifier-migration`** (WANotifier = exclusive Lead WhatsApp; Telegram = exclusive DL channel, bot pending Phase 3). *(Note: Any currently live Render deployment running an older commit may still depend on AiSensy until separate cutover.)*  
**Revision Date:** 2026-12-19 — **WANotifier Lead-Only + Telegram for DLs**  
**Reference Spec & Contract:** [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md), [`docs/wanotifier-api-contract.md`](./wanotifier-api-contract.md)

> [!IMPORTANT]
> **Architecture Revision (2026-12-19):** All Downline Leader (DL) communications move exclusively to a dedicated **Crestline Telegram bot** (no WhatsApp fallback). Items below distinguish existing mocked WhatsApp scaffolding from **unimplemented** target work (consent isolation, channel-independent router, Telegram bot, WANotifier DL scope reduction).

---

## 1. Completed & Verified in Codebase + Automated Tests (Mocked Harnesses)

> [!NOTE]
> Items below are **verified through automated tests** (`npm test`, `npm run lint`, `npm run build`) using local HTTP servers, mock `fetch` stubs, and in-memory PostgreSQL runners. **Zero live WANotifier account tests have been executed yet.**

- [x] **Exclusive WANotifier Provider & AiSensy Retirement (`server/whatsapp.ts`, `server/wanotifier.ts`, `server/leadWhatsAppWorkflows.ts`):**
  - AiSensy adapter, webhook route (`/api/webhooks/aisensy`), credentials, and `WHATSAPP_PROVIDER` selector are permanently removed.
  - Eight independent Lead/inbound notification URL env vars (`WANOTIFIER_*_WEBHOOK_URL`) wired; DL workflows (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) are structurally rejected with `CHANNEL_MISMATCH` on WhatsApp.
  - Runtime HTTPS enforcement in `server/wanotifier.ts` (`http://` allowed only for loopback in non-production).
  - Outbound HTTP timeouts mark jobs `uncertain_timeout` (`retryable: false`) without automatic blind retries.
- [x] **Template Variable Validation (`server/leadWhatsAppWorkflows.ts`, `server/wanotifierConfigValidator.ts`):**
  - Validates strictly the 8 required Lead/inbound WANotifier workflows and warns if deprecated DL `WANOTIFIER_*` env vars remain set.
  - Optional per-workflow `WANOTIFIER_*_PARAM_COUNT` and `WANOTIFIER_*_VAR_KEYS` count checks reject mismatches (`TEMPLATE_PARAM_COUNT_MISMATCH`) before any HTTP call.
- [x] **Inbound Webhook Security, Official Schemas & Retry Idempotency (`server.ts`, `server/wanotifierWebhook.ts`, `server/webhookUtils.ts`, `server/db.ts`):**
  - `POST /api/webhooks/wanotifier` mounted with `express.raw` before `express.json` for raw-body HMAC-SHA256 verification (`X-Notifier-Signature`, `401` on invalid/missing, fails closed `503` whenever `WANOTIFIER_WEBHOOK_SECRET` is unset).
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

- [x] **Consent Isolation & Security Hardening (Completed on `feature/wanotifier-migration`):**
  - Removed cross-role cascades in `recordWhatsAppOptOut()`, `clearWhatsAppOptOut()`, `recordDownlineConsent()` (deprecated), `checkWhatsAppConsentAndSuppression()`, and `suppressPendingJobsForPhone()`.
  - Made `checkOptOut` fail closed (`server/whatsapp.ts`), passed `downlineId: matchedSponsor.id` in `server/leadCapture.ts`, enforced `https://` in `server/wanotifier.ts`, required `WANOTIFIER_WEBHOOK_SECRET` in all environments (`503`), and deleted unauthenticated `/api/webhooks/aisensy`.
- [x] **Channel-Aware Outbox Schema & Routing (Completed on `feature/wanotifier-migration`):**
  - Extended `whatsapp_outbound_jobs` & `whatsapp_message_logs` additively (`channel`, `recipient_role`, `destination_ref`) in `server/db.ts`, `schema.sql`, and `server/notificationJobs.ts`.
  - Renamed `leadWhatsAppWorkflows.ts`, `notificationJobs.ts`, `notificationScheduler.ts`, and extracted `webhookUtils.ts`.
- [x] **Permanent Messaging Safety Hardening (Option B, 2026-12-22):**
  - Added authoritative global kill switch `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` (`server/whatsappConfig.ts`), fail-closed (only exact `"true"` enables sending across all 8 Lead WhatsApp workflows). Enforced across `whatsappHttp.ts`, `wanotifier.ts`, `wanotifierMessaging.ts`, `whatsapp.ts`, `notificationJobs.ts`, `notificationScheduler.ts`, `cronJobs.ts`, and `wanotifierWebhook.ts` (pre-fence + post-fence).
  - Reuses `blocked_provider_unavailable` (`attempts=0`, `last_error_code='WHATSAPP_NOTIFICATIONS_DISABLED'`) and `webhook_events` terminal `outcome='whatsapp_notifications_disabled'` (`recoverable=false`, `dispatchState='completed'`) so disabled items never enter retry loops, never look like provider failures or `uncertain_timeout`, and never auto-release on re-enablement. Preserves inbound `STOP`/consent/dedup, `confirm_sent` reconciliation on `uncertain_timeout`, and Telegram DL channel isolation.
  - Hardened `POST /api/webinar-webhook` (`server/webinar.ts`) to fail closed with HTTP `503` in `NODE_ENV=production` when `WEBINAR_GG_WEBHOOK_SECRET` is missing, empty, or whitespace-only, and reject missing/invalid signatures with `401` before any DB/API side effects.
  - **Staging config:** Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`. **Warning:** deploying without setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"` disables all application-originated WhatsApp messaging.
- [ ] **Phase 3 — DL Telegram Bot Integration (Not Yet Implemented):**
  - Add `dl_telegram_accounts`, `dl_telegram_verification_tokens`, `dl_telegram_audit_events`, and verification rate-limit tables.
  - Implement `server/telegram.ts`, `server/telegramVerification.ts`, `server/telegramWebhook.ts` (`POST /api/webhooks/telegram`), and Admin UI activation link/status/rebind controls.
  - Create dedicated BotFather bot, set `TELEGRAM_BOT_TOKEN` & `TELEGRAM_WEBHOOK_SECRET` as Render `sync: false` secrets, register webhook with `secret_token`.
- [ ] **WABA & WhatsApp Number Retention Check (Leads Only):** Confirm whether existing AiSensy WABA & number migrate to WANotifier or use a new number; update `FUNNEL_WHATSAPP_NUMBER` if changed.
- [ ] **Resolve `video_dropoff_nudge` Template Parameter Count:** Confirm whether the legacy Meta template uses 2 variables (`leadName`, `resumeUrl`) if retained for rollback.
- [ ] **Configure Option A Session Reply + Save 7 Template-Based Transactional Notifications in WANotifier (DO NOT create the 3 DL templates in WANotifier):**
  - `funnel_link_reply` -> **Messaging API session reply** (`WANOTIFIER_API_KEY`, `preview_url: false`; `WANOTIFIER_FUNNEL_WEBHOOK_URL` retired/inactive, approved Marketing template retained externally)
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
  - Inbound `[Ref:910000847301]` (with verified timestamp inside 24h window) -> `whatsapp_referrals` row -> free-form `funnel_link_reply` received via Messaging API (`preview_url: false`, sender `Rajiv Mehta`).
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

## 4. Incident Recovery Plan (No AiSensy Rollback)

1. **Lead WhatsApp Incidents:** Pause `/api/cron/run`, inspect `GET /api/admin/whatsapp-jobs?status=uncertain_timeout`, reconcile via WANotifier Dashboard logs, and resolve before resuming. AiSensy is permanently retired and is **not** a rollback target.
2. **DL Telegram Incidents (Post-Phase 3):** Set `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` to pause DL outbound notifications without affecting Leads or falling back to WhatsApp.
3. **Cron & Flag Safety:** `dropoff_nudge_sent`, `reminder_24h_sent`, and `reminder_1h_sent` only flip to `TRUE` upon provider acceptance (`2xx`). Failed WANotifier jobs stay recoverable in `whatsapp_outbound_jobs` (`failed_retryable`), while `uncertain_timeout` jobs stay held for manual reconciliation. See [`docs/wanotifier-rollback.md`](./wanotifier-rollback.md).
