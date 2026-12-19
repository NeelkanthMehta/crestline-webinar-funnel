# Crestline WANotifier Migration Test & Verification Report

**Branch:** `feature/wanotifier-migration`  
**Execution Date:** 2026-12-18  
**Current Production Config Default (`render.yaml` / `.env.example`):** `WHATSAPP_PROVIDER="aisensy"` (Production has **NOT** been switched to WANotifier)

---

## Verification Scope & Environment Breakdown

This report strictly separates test and verification results into four distinct categories:

1. **Mocked Automated Tests (`PASS` — Executed locally):**
   - Executed against Express/HTTP local loopback servers, deterministic `fetch` stubs, and in-memory PostgreSQL `QueryRunner` harnesses enforcing schema uniqueness (`UNIQUE(job_key)`, `UNIQUE(provider, delivery_id)`).
2. **Real PostgreSQL Integration Tests (`0 run` in this environment):**
   - Schema DDL (`schema.sql`), `initDb()`, and additive migrations (`scripts/migrate-whatsapp-phase1.ts` etc.) were type-checked via `tsc --noEmit`, but **no live NeonDB / PostgreSQL server queries or live migrations were executed** here.
3. **Actual WANotifier Account Tests (`0 run`):**
   - **0 tests executed against a live WANotifier Advanced account** (no live notification URLs, signing secret, or Meta template mappings present locally).
4. **Actual WhatsApp Delivery Tests (`0 run`):**
   - **0 real WhatsApp messages triggered** against AiSensy or WANotifier.

---

## Executed Commands & Exact Results

| Check | Exact Command | Exit Code | Result Summary |
| :--- | :--- | :---: | :--- |
| **TypeScript Typecheck** | `npm run lint` (`tsc --noEmit`) | `0` | Passed with `0` type errors across frontend, server, scripts, and tests |
| **Mocked Automated Suite** | `npm test` (`node --test server/__tests__/*.test.ts`) | `0` | **79 total tests** across **24 suites**: **79 passed, 0 failed, 0 skipped, 0 cancelled** (`13638.8436ms`) |
| **Production Frontend Build** | `npm run build` (`vite build`) | `0` | Built `2266` modules into `dist/` (`dist/index.html`, `dist/assets/index-BHZBOzXs.css`, `dist/assets/index-DJjN6avv.js`) in `2.68s` |
| **Backend ESM + Node Type-Stripping Check** | `node -e "Promise.all([import('./server/whatsappTemplates.ts'), import('./server/whatsapp.ts'), import('./server/whatsappJobs.ts'), import('./server/whatsappScheduler.ts'), import('./server/cronJobs.ts'), import('./server/wanotifierConfigValidator.ts'), import('./server/wanotifierWebhook.ts'), import('./server/leadCapture.ts'), import('./server/webinar.ts')]).then(() => console.log('BACKEND_ESM_CHECK=OK'))"` | `0` | `BACKEND_ESM_CHECK=OK` (all server modules load cleanly under Node native TS type-stripping) |
| **WANotifier Config Validator** | `npm run config:validate:wanotifier` (`tsx scripts/validate-wanotifier-config.ts`) | `1` *(expected locally without live secrets)* | Inspected all **11** Phase 1 workflows (`checkedWorkflows: 11`); reported **12 missing local env vars** (`WANOTIFIER_WEBHOOK_SECRET` + 11 webhook URLs) without failing unhandled or mutating `WHATSAPP_PROVIDER` |

### Test Files Included in `npm test` (All 11 Executed)
1. `server/__tests__/aisensy-webhook.test.ts`
2. `server/__tests__/consent-compliance.test.ts`
3. `server/__tests__/durable-scheduling.test.ts`
4. `server/__tests__/e2e-referral-journey.test.ts`
5. `server/__tests__/wanotifier-config-validator.test.ts`
6. `server/__tests__/wanotifier-outbound.test.ts`
7. `server/__tests__/wanotifier-regression-e2e.test.ts`
8. `server/__tests__/wanotifier-webhook.test.ts`
9. `server/__tests__/whatsapp-abstraction.test.ts`
10. `server/__tests__/whatsapp-consent-db.test.ts`
11. `server/__tests__/whatsapp-phase1-architecture.test.ts` *(confirmed discovered and executed via `node --test server/__tests__/*.test.ts`)*

---

## 1. Mocked Automated Test Coverage Matrix

| Category | Scenarios Covered | Suite Evidence | Status |
| :--- | :--- | :--- | :--- |
| **Phase 1 Nudge Sequence** | Nudge 1 (30m), Nudge 2 (24h), Nudge 3 (48h), booking cancellation, timestamp preservation on repeat submit, stale/superseded guards, `STOP` marketing suppression, `video_dropoff_nudge` 2-param alignment | `whatsapp-phase1-architecture.test.ts`, `durable-scheduling.test.ts` | **PASS (Mocked)** |
| **Phase 1 Booking & DL Consent Isolation** | Lead (`crestline_booking_confirmation_lead`) vs individual DL (`crestline_booking_confirmation_dl`), missing/invalid DL safety, Cal ID vs Webinar.gg join URLs, token stripping on DL, **active DL without DL opt-in stays suppressed & never borrows Lead `web_lead_form` consent**, Lead `STOP` vs DL `STOP` isolation, `recordDownlineConsent` preserving `STOP` | `whatsapp-phase1-architecture.test.ts`, `wanotifier-regression-e2e.test.ts` | **PASS (Mocked)** |
| **Phase 1 IST Reminders & Reconciliation** | Next-day & alternate-day 09:00 AM IST (`D>2`), event-day 09:00 AM IST + preceding-day & same-day duplicate guards, after-9AM same-day skip, late-night/midnight IST crossing, T-60m Lead & DL (participant count, zero PII), reschedule & cancel | `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |
| **Official Webhook Payloads & Auth** | `message.received`, `contact.created`, `contact.updated`, raw-body HMAC-SHA256 verification, replay dedup on `X-Notifier-Delivery-Id`, `STOP`/`START` + outbound suppression | `wanotifier-webhook.test.ts`, `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |
| **Consent, Opt-Out & Suppression** | Marketing, transactional Lead, and independent DL opt-in/opt-out checks, `STOP` suppression, non-reactivation on `subscribed` webhooks | `consent-compliance.test.ts`, `whatsapp-consent-db.test.ts` | **PASS (Mocked)** |
| **Notification API & Config Validator** | Per-workflow validation across all **11** Phase 1 workflows (missing URL, duplicate URL, invalid/mismatched `PARAM_COUNT`, mismatched/duplicate `VAR_KEYS`, read-only provider check), `custom`/`default` JSON formatting, `TEMPLATE_PARAM_COUNT_MISMATCH` (`0` HTTP calls) | `wanotifier-config-validator.test.ts`, `wanotifier-outbound.test.ts`, `whatsapp-abstraction.test.ts` | **PASS (Mocked)** |
| **Reliability & Crash Recovery** | Concurrent cron runs, stale `processing` lock recovery, transient retry backoff, `AbortError` `uncertain_timeout` safety without auto-resend | `whatsapp-phase1-architecture.test.ts`, `durable-scheduling.test.ts` | **PASS (Mocked)** |
| **Phase 1 Scope Protection** | Verified zero `REPLAY` or `JOIN` workflows/templates exist and inbound `REPLAY`/`JOIN` keywords trigger zero replay/join sends | `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |

---

## 2. Verified Against Official Documentation vs. Still Awaiting Live Evidence

### Verified Against Official Public Docs
- Notification API uses unique per-notification webhook URLs (saved before use), `Default` (`data` + `recipients`, keys immutable) or `Custom` ("Listen to incoming request"), and creates/updates contacts on trigger.
- Webhooks use `POST`, `application/json`, `X-Notifier-Event`, `X-Notifier-Delivery-Id`, `X-Notifier-Signature` (optional hex HMAC-SHA256 over raw body), `2xx` success, up to 3 retries (`1m`, `5m`, `15m`) on `5xx`/`408`/`429`/timeouts/network errors, and only support `message.received`, `contact.created`, `contact.updated`.
- Contacts API endpoints (`GET/POST /api/v1/contacts`, `/contacts/{CONTACT_ID}`, `/contacts/lists`, `/contacts/tags`) and `subscribed`/`unsubscribed` status.
- Messaging API (`POST /api/v1/messages`) is limited to an active 24-hour customer-service window.

### Still Awaiting Live / Account-Side Verification (Not Executed)
1. Live NeonDB migration run (`npm run db:init`, `npm run db:migrate:webhooks`, `npm run db:migrate:consent`, `npm run db:migrate:jobs`, `npm run db:migrate:phase1`) and real PostgreSQL integration testing.
2. Exact `Default` JSON payload keys (or saved `Custom` mappings) and `PARAM_COUNT` confirmations for all **11 Phase 1 Crestline templates** in the live WANotifier dashboard.
3. Actual HTTP `200`/`201` and `4xx` response bodies returned by a saved Transactional Notification URL.
4. Meta approval & Marketing/Utility categorization for all 11 Phase 1 templates.
5. Explicit DL WhatsApp consent recording/reconciliation (`whatsapp_opt_in = TRUE`) for authorized DLs before DL notifications can go out.
6. Live webhook captures for `message.received`, `contact.created`, and `contact.updated`, and controlled end-to-end WhatsApp delivery verification on test phones.

---

## 3. Production Cutover Recommendation

**Recommendation: HOLD PRODUCTION CUTOVER (Code & Mocked Tests Verified; Live Account & DB Verification Required).**  
Keep `WHATSAPP_PROVIDER="aisensy"` until real NeonDB migrations, DL consent capture, WANotifier environment variables (`npm run config:validate:wanotifier`), and controlled live delivery verification complete in staging ([`docs/wanotifier-production-checklist.md`](./wanotifier-production-checklist.md)).

---

## 4. Architecture Revision Addendum (2026-12-19 — WANotifier Lead-Only + Telegram for DLs)

- **Fresh mocked test run executed on unmodified `feature/wanotifier-migration` (`1cc823a`):** `npm test` (`node --test server/__tests__/*.test.ts`) -> **79 passed, 0 failed, 0 skipped** across **24 suites** (`17921.5883ms`).
- **Why passing tests do NOT imply readiness for the revised architecture:**
  1. All 11 test files still verify the **superseded** DL-on-WhatsApp design (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`, `checkedWorkflows === 11`, `recordDownlineConsent()`).
  2. **0** Telegram tests exist because Telegram bot integration is **not implemented yet**.
  3. **0** live PostgreSQL, WANotifier account, or Telegram Bot API tests have been executed.
  4. Code review on 2026-12-19 identified concrete gaps requiring fixes in Phase 1 implementation: shared `phone_key` cross-role consent/opt-out cascades (`server/db.ts`), cross-role `suppressPendingJobsForPhone()` (`server/whatsappScheduler.ts`), `checkOptOut` fail-open on DB errors (`server/whatsapp.ts`), missing `downlineId` on `downline_lead_alert` (`server/leadCapture.ts`), non-prod webhook signature skip (`server/wanotifierWebhook.ts`), runtime `http://` allowance (`server/wanotifier.ts`), and unauthenticated legacy `POST /api/webhooks/aisensy`.
- See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md#10-testing-requirements) for the full list of existing test files to update and new test suites required.
