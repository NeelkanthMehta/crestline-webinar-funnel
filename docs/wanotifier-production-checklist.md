# Production Readiness & Cutover Sign-Off Checklist

**Application:** `crestline-webinar-funnel` (Render + NeonDB PostgreSQL — promoted production endpoint `ep-cold-math-biqzbepv`)
**Public-Facing Brand:** Wellness & Business Briefing
**Target Architecture:** WANotifier Advanced (exclusive Lead WhatsApp) + Wellness & Business Briefing Partner Alerts Bot on Telegram (exclusive DL channel, bot pending Phase 3)
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER`, no AiSensy adapter/webhook/rollback). *(Any currently live Render deployment on an older commit may still depend on AiSensy until separate cutover.)*
**Date Updated:** 2026-12-23 (Final Production Branding & Privacy Publication Readiness Update — Baseline `634083a90ffadb9f9d2ab0196c2fb4b82c0c30e4`)

> [!IMPORTANT]
> **Mocked automated tests passing does NOT make this migration production-ready.** Distinguish carefully between **Mandatory MVP Production Requirements**, **Interim MVP Safeguards**, **Deferred Post-Production Enhancements (Stages 3B–3E)**, and **Remaining Production Blockers** in Section F below. Live outbound messaging kill switches (`WHATSAPP_LEAD_NOTIFICATIONS_ENABLED`, `TELEGRAM_DL_NOTIFICATIONS_ENABLED`) stay `"false"` until separate owner approval. See [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md) and [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).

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
- [ ] **CP-01 Privacy Notice Production Publication, CP-03 Revised Reactivation, CP-05 Retention/Erasure & DB Backup:** **Stage 1 preserved; Stage 2 Architecture CLOSED; Stage 3A schema (42/42), behavioral integrity tests (10/10), and staging erasure rehearsal (`16/16`, Run ID `d10f98601339`) accepted on staging; Milestone 2 Privacy Notice publication-readiness finalised locally (23 December 2026).** Owner formally approved the **runbook**, **final revised Privacy Notice**, **8 operational commitments**, **11 policy decisions**, and all **5 final publication approvals** on **23 December 2026**. `PRIVACY_NOTICE_PUBLICATION_STATE` is now **`'approved_for_production'`** (approval date **23 December 2026**; effective date **pending actual production publication**), and standalone manual gate `npm run privacy:check-release` exits **`0`** (`ready: true`). **Local publication readiness ≠ actual production publication** (no commit/push/deploy performed yet). Proposed **Option B** consent/reactivation remains **disabled** pending separate compliance clearance, and active `STOP` suppression deletion remains locked (`SUPPRESSION_DELETION_GATE_LOCKED = true`). See **Section F** below and [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md).
  - *Mandatory 10-step staging sequence note:* Completed through staging verification at commit `9c510860285928674743551e4fdc04cdffd8473a` (no re-run requested during MVP documentation closure). NeonDB snapshot required before any production migration (`npm run db:migrate:privacy3a` / `npm run db:migrate:phase1`).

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

---

## F. MVP Privacy Closure Classification (23 December 2026)

**Goal:** Enable a responsible accelerated production MVP launch while preserving mandatory security, consent, and privacy safeguards and deferring nonessential automation until post-production.

### F.1 Mandatory MVP Requirements (Must Be True Before Production Launch)

- [x] **Unchecked-by-default voluntary WhatsApp consent** (`v3-2026-12`, `src/pages/ProspectFunnel.tsx`, `src/lib/funnel.ts`) with adjacent `Privacy Notice` link outside `<label>`.
- [x] **Indian mobile-number registration restriction** (`validateAndNormalizeIndianMobile()` in `server/db.ts` and `src/lib/funnel.ts`, enforced in `src/pages/ProspectFunnel.tsx` and `server/leadCapture.ts`, with fail-closed `checkWhatsAppConsentAndSuppression()` on unsupported numbers).
- [x] **Immediate `STOP` suppression & non-reactivation on web re-registration** (`server/wanotifierWebhook.ts`, `server/db.ts`, `server/notificationScheduler.ts`), isolated strictly from Downline Leader Telegram accounts.
- [x] **Fail-closed security & webhook verification:** `WANOTIFIER_WEBHOOK_SECRET` (`503` when unset), `WEBINAR_GG_WEBHOOK_SECRET` (`503` in production when unset), `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET`, and `requireAdminAuth` on all `/api/admin/*` routes.
- [x] **Fail-closed global outbound kill switches:** `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` (exact `"true"` required) and `TELEGRAM_DL_NOTIFICATIONS_ENABLED` (`"false"` by default until separately approved).
- [x] **Stage 3A schema readiness check active:** `verifyPrivacyStage3AReadiness()` runs read-only before `initDb()` and `app.listen()`. *(Staging verified 42/42 schema, 10/10 behavioral integrity.)*
- [x] **Standalone release gate intact:** `scripts/check-privacy-notice-release.ts` (`npm run privacy:check-release`) remains fail-closed and unchanged (manual cutover gate; not bypassed or weakened).
- [x] **Single-admin authentication hardened (`server/auth.ts`, `server.ts`, `src/pages/AdminDashboard.tsx`):** Mandatory `SESSION_SECRET` (`>= 32` non-trivial chars, fail-closed in production with no ephemeral fallback), `ADMIN_PASSCODE` / setup (`>= 12` non-trivial chars), bounded `trust proxy = 1` in production on Render, concurrency-safe per-IP + global rate limiting on `/api/admin/auth/login` and `/api/admin/auth/setup` (`429` + `Retry-After`), `4h` token TTL, and `POST /api/admin/auth/logout` `jti` revocation. *(Single-instance in-memory limitation documented; no schema change.)*
- [x] **Shared manual erasure procedure & rollback-only historical staging rehearsal ACCEPTED (`server/privacyManualErasure.ts`, `server/privacyErasureRehearsal.ts`):** Run ID **`d10f98601339`**, historical staging endpoint `ep-cold-math-biqzbepv` *(subsequently promoted to production)*, direct non-pooled PostgreSQL `18.7`, preflight passed, DB quiescence verified, **`16/16` scenarios passed**, rolled back successfully, `0` external calls, zero residual PII findings reported, `SUPPRESSION_DELETION_GATE_LOCKED = true`, Render staging temporarily suspended and resumed, zero production DB changes at time of rehearsal. *(Does not prove external provider deletion or authorise production erasure.)*
- [x] **Owner final approval & local Privacy Notice publication readiness (23 December 2026):** All **5 final publication approvals**, **11 policy decisions**, **8 operational commitments**, the **interim Privacy Operations Runbook**, and the **final revised Privacy Notice wording** (`src/pages/PrivacyNotice.tsx`) are owner-approved. `PRIVACY_NOTICE_PUBLICATION_STATE = 'approved_for_production'`, policy approval date is **23 December 2026**, prepared effective date is **23 December 2026** *(correct before deployment if published on another date)*, and manual gate `npm run privacy:check-release` exits `0` (`ready: true`). *(Not a legal compliance certification; actual production publication has not yet occurred.)*
- [ ] **Production `SESSION_SECRET` (`>= 32` non-trivial chars) & strong `ADMIN_PASSCODE` (`>= 12` non-trivial chars) verified** on Render (startup fails closed in production if missing or weak).
- [ ] **Production DB backup/snapshot** taken prior to running production migrations (`db:migrate:privacy3a` / `db:migrate:phase1`).
- [ ] **Active monitoring of `rajivmehta.forever@gmail.com`** by proprietor (**Rajiv Arvind Mehta**) and named availability of an authorised technical operator for interim manual privacy requests.

### F.1a Separate Accepted Verification Evidence (Distinct Activities — Do Not Conflate)

| Verification Activity | Accepted Result | Notes |
| :--- | :---: | :--- |
| Privacy schema verification (historical staging) | **42 / 42 accepted** | Stage 3A schema catalog checks |
| Historical staging database integrity verification | **10 / 10 accepted** | Rollback-only FK, constraint & audit trigger checks |
| Controlled historical staging erasure rehearsal | **16 / 16 accepted** | Run `d10f98601339`, `ep-cold-math-biqzbepv` *(subsequently promoted to production)*, PG `18.7`, rolled back |
| Focused security & privacy automated tests | **82 / 82 passed** | 10-suite local combined run on final revision |
| Administrator browser authentication | **6 / 6 accepted** | Separate browser acceptance check |
| Indian mobile-number browser validation | **8 / 8 accepted** | No lead registrations submitted |
| Admin rate limiting | **Retained by owner** | Further live rate-limiting testing **deferred** by owner decision |
| Interim privacy operational commitments | **8 / 8 approved** | Owner final approval granted 23 December 2026 |
| Privacy Notice policy decisions | **11 / 11 approved** | Owner final approval granted 23 December 2026 |
| Final publication approvals | **5 / 5 approved** | Owner final approval granted 23 December 2026 (local publication ready; production publication pending) |
| Interim Privacy Operations Runbook & revised Privacy Notice | **Approved** | Approval date 23 December 2026; effective date prepared as 23 December 2026 (correct if published on another date) |

### F.2 Interim MVP Safeguards (Approved Operating Controls While Stages 3B–3E Are Deferred)

- [x] **Interim Privacy Operations Runbook approved:** [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md) — owner-approved 23 December 2026; records all 8 operational commitments, 5 response timelines (2 working days ack, immediate verified withdrawal, aim 30 calendar days routine resolution, monthly retention review, weekly external provider review), accepted rehearsal `d10f98601339`, shared `server/privacyManualErasure.ts` implementation, and clarified backup recovery safeguards.
- [x] **Prohibition on uncontrolled backup restores & independent recovery record requirement:** Historical data must **not** be promoted into production if prior erasures and consent withdrawals cannot be reliably reconciled; non-identifying request references alone may be insufficient, and the independent recovery ledger is **not yet implemented or operationally verified**.
- [x] **Manual monthly retention review** committed using read-only eligibility logic (`server/privacyRetention.ts`), keeping `last_meaningful_interaction_at IS NULL` legacy rows in `manual_review_required`.
- [ ] **Manual external-provider mirroring for opt-outs & weekly unresolved provider reviews:** Mirror `STOP`/withdrawals to `unsubscribed` in WANotifier dashboard (including any legacy non-Indian records), and review unresolved external provider requests **weekly**. WANotifier contact deletion and resubscription behaviour remain unverified.

### F.3 Deferred Post-Production Enhancements (NOT Implemented in MVP)

- **Complete-Deletion Target Policy Automation (Supersedes Earlier HMAC Suppression Proposal):**
  - Target 90-day complete deletion of eligible lead personal records (including historical consent and suppression records), subject to applicable legal obligations and verified fresh-consent and WANotifier provider safeguards. **HMAC-SHA256 suppression is NOT approved and NOT implemented.**
  - Dual-reactivation / fresh-consent verification after complete deletion and WANotifier `STOP`/resubscription confirmation remain unresolved prerequisites.
  - **Bundled/mandatory consent** remains **disabled** pending separate DPDP Act 2023 Sec 6(1) + Meta WhatsApp policy review (note: current optional `v3-2026-12` wording bundles utility + marketing in one checkbox).
- **Calendar-Month & Month-to-Date Reporting Scope:**
  - Owner approved restricting dashboard reporting to **calendar-month** and **month-to-date** statistics only (no quarterly, annual, QTD, or YTD reporting required).
  - Non-identifying monthly aggregate rollup tables independent of deleted lead profiles are deferred post-production.
- **Single Admin Auth Decision & Deferred Hardening:**
  - Single administrator authentication mechanism retained (no named admin accounts, RBAC, or step-up authentication). Existing rate limiting retained by owner decision; further live rate-limiting testing deferred by owner decision.
- **Other Deferred Automation:**
  - Automated retention deletion scheduler, cross-subsystem privacy advisory locks, `/api/admin/privacy/*` APIs, `/admin` Privacy UI, sanitized backup automation (schema + non-sensitive config + non-identifying monthly stats), and independent encrypted recovery ledger (not yet implemented or operationally verified).

### F.4 Remaining Production Prerequisites (Not Yet Live / Published)

1. **Actual production publication pending (local readiness complete)** — Privacy Notice is `approved_for_production` locally (approval date **23 December 2026**, prepared effective date **23 December 2026**, `npm run privacy:check-release` exits `0`), **not** yet committed, pushed, merged, or deployed. If actual publication occurs on a date other than **23 December 2026**, update `EFFECTIVE_DATE` in `src/pages/PrivacyNotice.tsx` before deployment. Mandatory manual standalone privacy release gate remains required before production cutover.
2. **Pre-activation WhatsApp backlog inspection & safe suppression gate** — Mandatory before enabling `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="true"`. Keep both outbound switches `"false"` until separate approval.
3. **Production secrets, Render region confirmation & DB verification** — Verify `SESSION_SECRET` (`>= 32` chars), `ADMIN_PASSCODE` (`>= 12` chars), `CRON_SECRET`, `WEBINAR_GG_WEBHOOK_SECRET`, `WANOTIFIER_WEBHOOK_SECRET`, and `TELEGRAM_WEBHOOK_SECRET` on Render; confirm actual deployed Render region in Render Dashboard (`render.yaml` specifies `region: singapore`, not independently verified live — general cross-border disclosure retained); verify Stage 3A schema readiness & snapshot on production DB prior to cutover.
4. **WANotifier written provider confirmation** — Contact deletion, `STOP`/transactional blocking, and post-unsubscribe resubscription behaviour remain outstanding.
5. **Active `STOP` suppression deletion remains locked** (`SUPPRESSION_DELETION_GATE_LOCKED = true`) until replacement consent and provider safeguards are verified and separately approved. Website re-registration cannot reverse existing opt-outs. No HMAC suppression implementation is planned or required.
6. **Independent recovery ledger not implemented or verified** — Historical backup promotion into production remains prohibited wherever prior erasures and withdrawals cannot be reliably reconciled.
7. **Live browser verification & legal/external boundaries** — Verify approved `/privacy` rendering on staging/production if not verified locally; no claims of legal certification or complete external deletion. Existing admin rate limiting retained (further live testing deferred; in-memory restart limitations documented).

### F.5 Privacy Notice Publication-Readiness Status (Completed Locally 23 December 2026)

All local prerequisites for `PRIVACY_NOTICE_PUBLICATION_STATE = 'approved_for_production'` are now complete:
- [x] Written owner approval of final revised wording in `src/pages/PrivacyNotice.tsx` (with both final wording corrections applied and zero placeholder/invented claims).
- [x] Final owner approval date recorded as **23 December 2026**; effective date prepared as **23 December 2026** *(correct before deployment if actual publication occurs on another date)*.
- [x] Written owner approval of [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md), all 8 operational commitments, 11 policy decisions, and 5 final publication approvals.
- [x] Standalone manual gate `npm run privacy:check-release` exits `0` (`ready: true`, `publicationState: approved_for_production`, zero validation errors).
- [ ] **Remaining before live production publication:** Explicit owner authorisation to commit, push, merge, and deploy; set effective date upon actual production publication; complete pre-cutover verification items in **F.4**.
