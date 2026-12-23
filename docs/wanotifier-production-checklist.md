# Production Readiness & Cutover Sign-Off Checklist

**Application:** `crestline-webinar-funnel` (Render + NeonDB PostgreSQL)  
**Target Architecture:** WANotifier Advanced (exclusive Lead WhatsApp) + Crestline Telegram Bot (exclusive DL channel, bot pending Phase 3)  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER`, no AiSensy adapter/webhook/rollback). *(Any currently live Render deployment on an older commit may still depend on AiSensy until separate cutover.)*  
**Date Updated:** 2026-12-23 (MVP Privacy Finalisation & Staging Erasure Rehearsal Preparation — Wellness & Business Briefing)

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
- [ ] **CP-01 Privacy Notice Production Approval, CP-03 Revised Reactivation, CP-05 Retention/Erasure & DB Backup:** **Stage 1 preserved; Stage 2 Architecture CLOSED; Stage 3A schema (42/42) and behavioral integrity tests (10/10) accepted on staging; MVP Privacy Closure prepared (23 December 2026).** See **Section F** below and [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md) for the exact split between mandatory MVP requirements, interim safeguards, deferred Stages 3B–3E, and remaining production blockers. `PRIVACY_NOTICE_PUBLICATION_STATE` **remains `'draft_pending_approval'`**, standalone gate `npm run privacy:check-release` remains fail-closed (exit `1`), and proposed **Option B** consent/reactivation remains **disabled** pending separate compliance clearance.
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
- [x] **Shared manual erasure procedure & rollback-only staging rehearsal prepared (`server/privacyManualErasure.ts`, `server/privacyErasureRehearsal.ts`, `scripts/rehearse-privacy-erasure-staging.ts`):** Rehearsal exercises the exact operational procedure, enforces live `pg_stat_activity` + env quiescence checks, protects active sibling phone-keyed records, blocks colliding legacy international numbers, and keeps `SUPPRESSION_DELETION_GATE_LOCKED = true`. *(NOT executed.)*
- [ ] **Owner approval & publication of final MVP Privacy Notice:** Review updated `src/pages/PrivacyNotice.tsx` (**Wellness & Business Briefing**, sole proprietorship, **Rajiv Arvind Mehta**), resolve remaining legal/provider questions, then flip `PRIVACY_NOTICE_PUBLICATION_STATE` to `'approved_for_production'` and confirm `npm run privacy:check-release` exits `0`.
- [ ] **Production `SESSION_SECRET` (`>= 32` non-trivial chars) & strong `ADMIN_PASSCODE` (`>= 12` non-trivial chars) verified** on Render (startup now fails closed in production if missing or weak).
- [ ] **Production DB backup/snapshot** taken prior to running production migrations (`db:migrate:privacy3a` / `db:migrate:phase1`).
- [ ] **Active monitoring of `rajivmehta.forever@gmail.com`** by proprietor (**Rajiv Arvind Mehta**) and named availability of an authorised technical operator for interim manual privacy requests.

### F.2 Interim MVP Safeguards (Approved Operating Controls While Stages 3B–3E Are Deferred)

- [x] **Interim Privacy Operations Runbook drafted:** [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md) covering intake, identity verification, withdrawal/suppression, access/correction, retention review, controlled manual erasure (with dependency & suppression preservation), compliance holds, external processor follow-up, restricted backups, and audit records.
- [ ] **Owner sign-off on interim runbook** (pending review).
- [ ] **Prohibition on uncontrolled backup restores:** Do **not** restore historical NeonDB snapshots/branches into the live production application without pausing outbound messaging/cron and manually re-applying post-snapshot `STOP` withdrawals and erasures from an external encrypted log (until Stage 3E independent restoration ledger ships).
- [ ] **Manual monthly retention review** (recommended) using read-only eligibility logic (`server/privacyRetention.ts`), keeping `last_meaningful_interaction_at IS NULL` legacy rows in `manual_review_required`.
- [ ] **Manual external-provider mirroring for opt-outs & erasures:** Mirror `STOP`/withdrawals to `unsubscribed` in WANotifier dashboard (including any legacy non-Indian records), and track manual follow-ups honestly for WANotifier, Webinar.gg, Cal ID, Render logs, NeonDB backups, and DL Telegram devices. WANotifier contact deletion and resubscription behaviour remain unverified.
- [ ] **Independent minimal privacy log outside NeonDB:** Maintain an encrypted owner record of completed `request_ref`, type, date, and non-PII outcome to support emergency disaster recovery reconciliation.

### F.3 Deferred Post-Production Enhancements (NOT Implemented in MVP)

- **Complete-Deletion Target Policy Automation (Supersedes Earlier HMAC Suppression Proposal):**
  - Target 90-day complete deletion of eligible lead personal records (including historical consent and suppression records), subject to applicable legal obligations and verified fresh-consent and WANotifier provider safeguards. **HMAC-SHA256 suppression is NOT approved and NOT implemented.**
  - Dual-reactivation / fresh-consent verification after complete deletion and WANotifier `STOP`/resubscription confirmation remain unresolved prerequisites.
  - **Bundled/mandatory consent** remains **disabled** pending separate DPDP Act 2023 Sec 6(1) + Meta WhatsApp policy review (note: current optional `v3-2026-12` wording bundles utility + marketing in one checkbox).
- **Calendar-Month & Month-to-Date Reporting Scope:**
  - Owner approved restricting dashboard reporting to **calendar-month** and **month-to-date** statistics only (no quarterly, annual, QTD, or YTD reporting required).
  - Non-identifying monthly aggregate rollup tables independent of deleted lead profiles are deferred post-production.
- **Single Admin Auth Decision & Deferred Hardening:**
  - Retain single administrator authentication mechanism (no named admin accounts, RBAC, or step-up authentication).
  - Consider adding login rate limiting/lockout and mandatory `SESSION_SECRET` startup fail-closed check before production launch (see F.4).
- **Other Deferred Automation:**
  - Automated retention deletion scheduler, cross-subsystem privacy advisory locks, `/api/admin/privacy/*` APIs, `/admin` Privacy UI, sanitized backup automation (schema + non-sensitive config + non-identifying monthly stats), and independent restoration ledger.

### F.4 Remaining Production Blockers (Release Gate)

1. **Privacy Notice still in draft (`draft_pending_approval`)** — `npm run privacy:check-release` exits `1`. Requires owner content sign-off (brand **Wellness & Business Briefing**, sole proprietorship, **Rajiv Arvind Mehta**), legal review for DPDP readiness, and explicit acceptance of interim manual MVP limitations (including Meta guidance review of bundled utility+marketing consent wording).
2. **Owner sign-off on [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md)** (including availability of an authorised technical operator, application quiescence prerequisite for manual erasure, backup-restore prohibition, and live analytics count decrement on manual erasure).
3. **Production secrets & DB verification** — Verify `SESSION_SECRET` (`>= 32` chars), `ADMIN_PASSCODE` (`>= 12` chars), `CRON_SECRET`, `WEBINAR_GG_WEBHOOK_SECRET`, `WANOTIFIER_WEBHOOK_SECRET`, and `TELEGRAM_WEBHOOK_SECRET` are configured on Render; verify Stage 3A schema readiness on production DB prior to cutover.
4. **Staging erasure rehearsal execution** — Prepared locally (`npm run db:privacy:staging:rehearse`), **NOT yet executed**. Requires separate owner approval **and suspending the Render staging web service** before running rollback-only against staging.
5. **Outbound messaging launch decision (separate from web MVP launch):** Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"` until live provider verification (Section D) and WANotifier written confirmation on `STOP`/transactional blocking, deletion, and resubscription are accepted.
6. **Conditional limitation to accept explicitly before launch:** Complete deletion of **active `STOP` suppression records** remains **blocked** until fresh-consent and external provider safeguards are verified and separately approved. Legacy non-Indian database rows (if any exist) remain untouched and require manual withdrawal handling.

### F.5 Minimum Prerequisites Before Changing `PRIVACY_NOTICE_PUBLICATION_STATE`

Do **not** change `PRIVACY_NOTICE_PUBLICATION_STATE` to `'approved_for_production'` until **all** of the following are recorded:
1. Written owner approval of the final wording in `src/pages/PrivacyNotice.tsx` (with zero placeholder/invented claims).
2. Written owner decision on open legal/factual questions (including updated final policy effective/approval date).
3. Written owner approval of [`docs/mvp-privacy-operations-runbook.md`](./mvp-privacy-operations-runbook.md) and confirmation of `rajivmehta.forever@gmail.com` monitoring + authorised technical operator availability.
4. Confirmation that `npm run privacy:check-release` exits `0` (`ready: true`).
5. Clean `npm run lint`, `npm run build`, and focused `/privacy` browser check after removing draft mode.
