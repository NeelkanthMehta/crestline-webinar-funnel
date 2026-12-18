# Crestline WANotifier Migration Test & Verification Report

**Branch:** `feature/wanotifier-migration`  
**Execution Date:** 2026-12-18  
**Current Production Provider:** `WHATSAPP_PROVIDER="aisensy"` (Production has **NOT** been switched to WANotifier)

---

## Verification Scope & Honesty Statement

This report separates results into four categories:

1. **Verified against official public documentation:** Notification API (`Default`/`Custom`, per-notification unique URLs, contact auto-upsert), Webhooks (`X-Notifier-Event`, `X-Notifier-Delivery-Id`, `X-Notifier-Signature`, `message.received` / `contact.created` / `contact.updated`, 3 retries at `1m`/`5m`/`15m`, 10s limit), Contacts API (`/api/v1/contacts*`), and Messaging API (`POST /api/v1/messages` 24-hour window).
2. **Verified through automated tests:** Executed locally against Express/HTTP test servers, deterministic `fetch` mocks, and in-memory PostgreSQL `QueryRunner` harnesses enforcing uniqueness constraints (`UNIQUE(job_key)`, `UNIQUE(provider, delivery_id)`).
3. **Verified through actual WANotifier account testing:** **0 tests executed against a live WANotifier account** (no account credentials, live notification URLs, or live WABA available in this environment).
4. **Still awaiting account-side evidence:** Listed in Section 4 below.

**Automated Commands & Test Instructions:**
- Typecheck: `npm run lint` (`tsc --noEmit`)
- Production UI build: `npm run build` (`vite build`)
- Config validator: `npm run config:validate:wanotifier`
- Full test suite (mocked harnesses): `npm test` (`node --test server/__tests__/*.test.ts`)
- Phase 1 architecture suite specifically: `node --test server/__tests__/whatsapp-phase1-architecture.test.ts`

---

## 1. Automated Test Coverage Matrix (Mocked / Local Harness)

| Category | Scenarios Covered | Suite Evidence | Status |
| :--- | :--- | :--- | :--- |
| **Phase 1 Nudge Sequence** | Nudge 1 (30m), Nudge 2 (24h), Nudge 3 (48h), booking cancellation, timestamp preservation on repeat submit, stale/superseded guards, `STOP` marketing suppression, `video_dropoff_nudge` 2-param alignment | `whatsapp-phase1-architecture.test.ts`, `durable-scheduling.test.ts` | **PASS (Mocked)** |
| **Phase 1 Booking & DL Isolation** | Lead (`crestline_booking_confirmation_lead`) vs individual DL (`crestline_booking_confirmation_dl`), missing/invalid DL safety, Cal ID vs Webinar.gg join URLs, token stripping on DL, independent Lead vs DL consent/`STOP` | `whatsapp-phase1-architecture.test.ts`, `wanotifier-regression-e2e.test.ts` | **PASS (Mocked)** |
| **Phase 1 IST Reminders & Reconciliation** | Next-day & alternate-day 09:00 AM IST (`D>2`), event-day 09:00 AM IST + preceding-day & same-day duplicate guards, after-9AM same-day skip, late-night/midnight IST crossing, T-60m Lead & DL (participant count, zero PII), reschedule & cancel | `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |
| **Official Webhook Payloads & Auth** | `message.received`, `contact.created`, `contact.updated`, raw-body HMAC-SHA256 verification, replay dedup on `X-Notifier-Delivery-Id`, `STOP`/`START` + outbound suppression | `wanotifier-webhook.test.ts`, `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |
| **Consent, Opt-Out & Compliance** | Marketing & transactional Lead consent vs DL opt-out checks, `STOP` suppression, non-reactivation on `subscribed` webhooks | `consent-compliance.test.ts`, `whatsapp-consent-db.test.ts` | **PASS (Mocked)** |
| **Notification API & Param Validation** | 11 independent Phase 1 notification URLs (+ 3 legacy fallbacks) in `custom`/`default` modes, duplicate URL & `TEMPLATE_PARAM_COUNT_MISMATCH` (`0` HTTP calls) | `wanotifier-outbound.test.ts`, `wanotifier-config-validator.test.ts`, `whatsapp-abstraction.test.ts` | **PASS (Mocked)** |
| **Reliability & Crash Recovery** | Concurrent cron runs, stale `processing` lock recovery, transient retry backoff, `AbortError` `uncertain_timeout` safety without auto-resend | `whatsapp-phase1-architecture.test.ts`, `durable-scheduling.test.ts` | **PASS (Mocked)** |
| **Phase 1 Scope Protection** | Verified zero `REPLAY` or `JOIN` workflows/templates exist and inbound `REPLAY`/`JOIN` keywords trigger zero replay/join sends | `whatsapp-phase1-architecture.test.ts` | **PASS (Mocked)** |

---

## 2. Verified Against Official Documentation vs. Still Awaiting Account Evidence

### Verified Against Official Public Docs
- Notification API uses unique per-notification webhook URLs (saved before use), `Default` (`data` + `recipients`, keys immutable) or `Custom` ("Listen to incoming request"), and creates/updates contacts on trigger.
- Webhooks use `POST`, `application/json`, `X-Notifier-Event`, `X-Notifier-Delivery-Id`, `X-Notifier-Signature` (optional hex HMAC-SHA256 over raw body), `2xx` success, up to 3 retries (`1m`, `5m`, `15m`) on `5xx`/`408`/`429`/timeouts/network errors, and only support `message.received`, `contact.created`, `contact.updated`.
- Contacts API endpoints (`GET/POST /api/v1/contacts`, `/contacts/{CONTACT_ID}`, `/contacts/lists`, `/contacts/tags`) and `subscribed`/`unsubscribed` status.
- Messaging API (`POST /api/v1/messages`) is limited to an active 24-hour customer-service window.

### Still Awaiting Account-Side Evidence (Not Testable Offline)
1. Exact `Default` JSON payload keys (or saved `Custom` mappings) for all **11 Phase 1 Crestline templates** in the live WANotifier dashboard.
2. Actual HTTP `200`/`201` and `4xx` response bodies returned by a saved Transactional Notification URL (and whether `wamid` / `message_id` is returned synchronously).
3. Confirmation of Meta approval & Marketing/Utility categorization for all 11 Phase 1 templates inside Meta Business Manager / WANotifier.
4. Live webhook captures for `message.received` (text + any interactive/media types), `contact.created`, and `contact.updated` (confirming `STOP` automation emits `contact.updated` with `subscription: "unsubscribed"`).
5. Confirmation of whether `"unsubscribed"` blocks Transactional Notifications on WANotifier's side.
6. Live NeonDB migration runs (`db:migrate:webhooks`, `db:migrate:consent`, `db:migrate:jobs`, `db:migrate:phase1`, `db:reconcile:consent`) and controlled end-to-end smoke testing against live WANotifier numbers.

---

## 3. Production Cutover Recommendation

**Recommendation: HOLD PRODUCTION CUTOVER (Code & Mocked Tests Verified; Live Account Evidence Required).**  
Do not switch `WHATSAPP_PROVIDER` from `"aisensy"` to `"wanotifier"` until all account-side prerequisites in [`docs/wanotifier-production-checklist.md`](./wanotifier-production-checklist.md) are completed and verified on controlled test phones.
