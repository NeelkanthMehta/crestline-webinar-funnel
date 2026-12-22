# Production Readiness & Cutover Sign-Off Checklist

**Application:** `crestline-webinar-funnel` (Render + NeonDB PostgreSQL)  
**Target Architecture:** WANotifier Advanced (exclusive Lead WhatsApp) + Crestline Telegram Bot (exclusive DL channel, bot pending Phase 3)  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER`, no AiSensy adapter/webhook/rollback). *(Any currently live Render deployment on an older commit may still depend on AiSensy until separate cutover.)*  
**Date Updated:** 2026-12-22 (Approved Consent/Privacy Policy Decisions CP-01–CP-05 Recorded)

> [!IMPORTANT]
> **Mocked automated tests passing does NOT make this migration production-ready.** Live cutover remains blocked until **Phase 3 Telegram DL bot implementation**, Section C (Account-Side Evidence & Owner Setup), and Section D (Live Account Verification + real PostgreSQL staging tests) all pass. See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).

---

## A. Verified Against Official Public Documentation

- [x] **Notification API:** Each Transactional / Integration / API Notification has a unique webhook URL, must be saved before use, supports `Default` (`data` + `recipients`) and `Custom` ("Listen to incoming request") formats, and auto-creates/updates contacts.
- [x] **Webhooks:** `POST`, `application/json`, `X-Notifier-Event` (`message.received`, `contact.created`, `contact.updated`), `X-Notifier-Delivery-Id` (constant across retries/manual retries), `X-Notifier-Signature` (hex HMAC-SHA256 over raw body when secret configured), `2xx` success, `5xx`/`408`/`429`/timeout retryable up to 3 retries (`1m`, `5m`, `15m`), 10-second prompt acknowledgement target.
- [x] **Contacts API:** `GET/POST /api/v1/contacts`, `/contacts/{CONTACT_ID}`, `/contacts/lists`, `/contacts/tags`; `status` values `subscribed` / `unsubscribed`; `replace` boolean.
- [x] **Messaging API:** `POST /api/v1/messages` restricted to 24-hour customer-service window (not used for proactive Crestline templates).
- [x] **No Delivery Status Webhooks:** Only `message.received`, `contact.created`, and `contact.updated` exist; Sent / Delivered / Read reconciliation must use **WANotifier Dashboard -> Analytics & Reports -> Notifications**.

---

## B. Verified Through Automated Tests (Mocked Providers & In-Memory DB Harnesses)

- [x] 8 independent Lead/inbound `WANOTIFIER_*_WEBHOOK_URL` routes + duplicate URL rejection + DL env var deprecation warnings (`wanotifierConfigValidator.ts`, `wanotifier.ts`, `leadWhatsAppWorkflows.ts`)
- [x] Fail-safe template parameter count validation (`TEMPLATE_PARAM_COUNT_MISMATCH`) and `CHANNEL_MISMATCH` guard blocking DL workflows on WhatsApp
- [x] Raw-body HMAC-SHA256 signature verification (`401` invalid/missing, fails closed `503` whenever `WANOTIFIER_WEBHOOK_SECRET` is unset in all environments)
- [x] Official `message.received`, `contact.created`, and `contact.updated` (ignoring `previous_contact`) payload parsing
- [x] Webhook idempotency on `X-Notifier-Delivery-Id` + `STOP` immediate cancellation of Lead WhatsApp pending/retryable outbox jobs (isolated from DL/Telegram jobs)
- [x] Progressive 30m / 24h / 48h Nudge lifecycle (`crestline_nudge_01_gentle..03_action`), timestamp preservation, and booking cancellation
- [x] Separate Lead (WANotifier WhatsApp) and individual DL (Telegram channel) booking/reminder routing + IST morning/alternate-day/event-day/60m reminders
- [x] Cross-role consent isolation & fail-closed `checkOptOut` (`server/db.ts`, `server/whatsapp.ts`) + `downlineId` passed on `downline_lead_alert` (`server/leadCapture.ts`)
- [x] Honest delivery status separation (`Attempted` / `Provider Accepted` / `Sent` / `Delivered` / `Read` / `Failed`) in API & Admin UI across `wanotifier_dashboard_logs`, `telegram_bot_api`, and `historical_aisensy`
- [x] AiSensy adapter, `WHATSAPP_PROVIDER` selector, and unauthenticated `/api/webhooks/aisensy` permanently removed; no `REPLAY` or `JOIN` workflows present

---

## C. Still Awaiting Account-Side Evidence & Owner Setup (Pre-Cutover Blockers)

- [x] **Completed on `feature/wanotifier-migration` — Consent Isolation, Security Fixes & AiSensy Retirement:** Removed cross-role cascades, fixed fail-closed `checkOptOut`, passed `downlineId` in `leadCapture.ts`, enforced `https://` in `wanotifier.ts`, required `WANOTIFIER_WEBHOOK_SECRET` in all environments (`503`), removed `/api/webhooks/aisensy` & `WHATSAPP_PROVIDER`, added additive `channel`/`recipient_role`/`destination_ref` outbox columns, and renamed modules (`leadWhatsAppWorkflows.ts`, `notificationJobs.ts`, `notificationScheduler.ts`, `webhookUtils.ts`).
- [ ] **Phase 3 (Remaining) — Dedicated DL Telegram Bot:** Build `server/telegram.ts`, `server/telegramVerification.ts`, `server/telegramWebhook.ts`, additive DB tables (`dl_telegram_accounts`, `dl_telegram_verification_tokens`, `dl_telegram_audit_events`), Admin UI verification/rebind controls, Render `TELEGRAM_BOT_TOKEN` & `TELEGRAM_WEBHOOK_SECRET` (`sync: false`), webhook registration, and DL onboarding (**no WhatsApp fallback for DLs**).
- [ ] **WABA & Phone Number Retention (Leads Only):** Confirm whether AiSensy's existing WABA ID & number migrate cleanly to WANotifier; confirm `FUNNEL_WHATSAPP_NUMBER`.
- [ ] **Approve 7 Template-Based Lead Workflows & Configure Option A Session Reply (Do NOT create the 3 DL templates in WANotifier):** `crestline_nudge_01..03`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking/event_day/final_lead` (`2, 2, 2, 5, 4, 4, 4` params). Keep the externally approved `funnel_link_reply` **Marketing** template **inactive** — Option A sends `funnel_link_reply` exclusively via WANotifier Messaging API (`WANOTIFIER_API_KEY`) inside a verified 24h customer service window with zero template fallback. *(DL templates `downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl` are Telegram-only.)*
- [ ] **Populate Render Environment Variables & Validate:** Set `WANOTIFIER_API_KEY`, `WANOTIFIER_WEBHOOK_SECRET`, `WANOTIFIER_PAYLOAD_MODE="custom"`, and for the **7 template-based Lead workflows** set `WANOTIFIER_*_WEBHOOK_URL` and `WANOTIFIER_*_PARAM_COUNT` (`sync: false`, never committed in Git). Do **not** set `WANOTIFIER_FUNNEL_WEBHOOK_URL`, `WANOTIFIER_FUNNEL_VAR_KEYS`, or `WANOTIFIER_FUNNEL_PARAM_COUNT`.
- [ ] **Permanent Messaging Safety Hardening Prerequisites (Option B, 2026-12-22):**
  - **`WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` (fail-closed global kill switch):** Only exact `"true"` enables outbound Lead WhatsApp messaging across all 8 workflows (`funnel_link_reply`, `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`). **Deploying without setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"` disables all application-originated WhatsApp messaging.** Keep `"false"` in staging alongside `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`; enable in production only after separate owner approval and outbox backlog inspection. Inbound signature validation, `STOP`/opt-out recording, consent audit history, and `confirm_sent` delivery reconciliation remain active while disabled.
  - **`WEBINAR_GG_WEBHOOK_SECRET` (mandatory production webhook prerequisite):** Missing, empty, or whitespace-only values in `NODE_ENV=production` fail closed with HTTP `503` before any JSON parsing, database mutation, rescheduling, notification scheduling, or external API call. Configure a live signing secret on Render and Webinar.gg prior to production traffic.
- [ ] **Onboard & Verify DLs on Telegram (Replaces DL WhatsApp Opt-In):** Ensure active DLs complete `/start <one-time-token>` verification in private Telegram chat; confirm unverified DLs remain suppressed safely with **no WhatsApp fallback**.
- [ ] **Live Inbound Webhook Captures:** Capture real `message.received` (text + any interactive/media types if used), `contact.created`, and `contact.updated` (`STOP` automation) payloads; verify whether `"unsubscribed"` blocks Transactional Notifications on WANotifier's side.
- [ ] **Export & Reconcile AiSensy Consents & Opt-Outs:** Run `npm run db:reconcile:consent -- --dry-run` then live reconcile.
- [x] **Operational Consent & Privacy Policy Approval (22 December 2026):** Owner approved CP-01 through CP-05 in [`docs/whatsapp-consent-policy-review.md`](./whatsapp-consent-policy-review.md) (CP-02, CP-03, CP-04 verified `PASS`; operational policy approval is distinct from legal compliance certification).
- [ ] **CP-01 Privacy Notice Production Approval, CP-03 Revised Reactivation, CP-05 Retention/Erasure & DB Backup:** **Stage 1 preserved; Stage 2 Final Architecture CLOSED; Stage 3A.1 draft-protection & Stage 3A.2 explicit-migration/startup-safety hardening implemented locally (22 December 2026):** Implicit Privacy Stage 3A DDL has been **removed from `initDb()`** (no env bypass); `server.ts` now runs fail-closed read-only `verifyPrivacyStage3AReadiness()` before `initDb()` and `app.listen()`, and `initDb()` enforces transaction-local `lock_timeout = '5000ms'` / `statement_timeout = '30000ms'`. Staging runner requires `STAGING_DATABASE_URL` (direct non-pooler, TLS-verified), `EXPECTED_STAGING_ENDPOINT_ID`, independent `PRODUCTION_DATABASE_ENDPOINT_ID`, and `DATABASE_URL` separation; full definition-level inspector (`server/privacySchemaCheck.ts`) and rollback-only behavioral integrity runner (`npm run db:privacy:staging:integrity`) are ready. Stage 3A.1 keeps `PRIVACY_NOTICE_PUBLICATION_STATE = 'draft_pending_approval'` with draft banner, non-final date label, `noindex, nofollow`, footer `Privacy Notice (Draft)` link, and standalone manual gate `npm run privacy:check-release` (not enforced automatically by `vite build` / Render auto-deploy). **CP-01 remains PARTIAL (final publication blocked), CP-03 remains incomplete, and CP-05 remains PARTIAL; retention enforcement and permanent erasure are NOT operational.** **Mandatory 10-step staging cutover sequence:** (1) verify target DB identity, (2) `npm run db:privacy:staging:inspect`, (3) owner migration approval, (4) `ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION=true` + `npm run db:privacy:staging:migrate`, (5) `npm run db:privacy:staging:verify`, (6) owner integrity test approval, (7) `ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS=true` + `npm run db:privacy:staging:integrity`, (8) deployment approval, (9) deploy & verify startup, (10) staging smoke tests. **Still pending:** executing the 10-step staging sequence, Stages 3B–3E (no automatic deletion authorised), Option B compliance gate (DPDP Act 2023 Sec 6(1), Phase 3 effective 13 May 2027 + Meta policy), written WANotifier confirmation on `STOP` re-subscription & transactional blocking, independent restoration ledger infra approval, Stage 4 synthetic verification, final owner approval to publish Privacy Notice (`approved_for_production` + passing `npm run privacy:check-release`), and NeonDB snapshot before running `npm run db:migrate:phase1`.

---

## D. Verified Through Actual WANotifier Account Testing (Not Yet Started)

- [ ] Run `npm run config:validate:wanotifier` against Render/staging env -> confirm `valid: true` with 0 errors/warnings.
- [ ] Verify inbound `[Ref:...]` + `STOP` + `START` webhook deliveries from live WANotifier account (confirming `X-Notifier-Signature` and `X-Notifier-Delivery-Id`).
- [ ] Verify all **8 Lead/inbound** outbound Phase 1 workflows on controlled test recipients in WANotifier and reconcile Sent / Delivered / Read logs in **WANotifier Dashboard -> Analytics & Reports -> Notifications**.
- [ ] Verify **Telegram bot** activation/verification, `/stop`, `/start` non-override, `/reactivate`, `/status`, unsupported message handling, and all **3 DL workflows** (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) with controlled test DLs.
- [ ] Verify `/api/cron/run` end-to-end against staging NeonDB (both Lead WA and DL Telegram jobs).

---

## E. Cutover Decision

| Role | Status | Notes |
| :--- | :--- | :--- |
| **Engineering (AiSensy Retirement, Consent Isolation & Refactored Channel Outbox)** | Complete on `feature/wanotifier-migration` (uncommitted pending review) | Phase 3 Telegram Bot API & live account verification NOT yet implemented. Live Render deployment should NOT be switched until staging tests pass. |
| **Live Account Testing & Owner Sign-Off** | **Pending Section C & Section D** | Do **not** deploy to production until verified against live WANotifier, real PostgreSQL, and (when ready) Telegram accounts |
