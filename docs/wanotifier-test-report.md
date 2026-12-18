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

**Automated Commands Executed (after final edits):**
- `npm run lint` (`tsc --noEmit`) — Exit Code **`0`**
- `npm run build` (`vite build`, 2266 modules transformed into `dist/`) — Exit Code **`0`**
- `npm test` (`node --test server/__tests__/*.test.ts`) — **64/64 tests passed across 19 suites** (`0` failed, `0` skipped, `0` cancelled)

---

## 1. Automated Test Coverage Matrix (Mocked / Local Harness)

| Category | Scenarios Covered | Suite Evidence | Status |
| :--- | :--- | :--- | :--- |
| **Official Webhook Payloads** | `message.received` (`data.message.to/from/direction/wa_message_id/message.body/message_type/created_datetime` + `data.contact.first_name/last_name/whatsapp_number/subscription`); `contact.created` (`whatsapp_number`, `subscription`, `attributes`); `contact.updated` (`data.contact` + `data.previous_contact` ignored) | `wanotifier-webhook.test.ts` | **PASS (Mocked)** |
| **Webhook Auth & Raw Body** | Valid lowercase/uppercase hex `X-Notifier-Signature`, invalid `401`, missing `401`, missing prod secret `503`, malformed signed JSON `400`, unsupported events & outbound echoes `ignored` | `wanotifier-webhook.test.ts` | **PASS (Mocked)** |
| **Retry & Delivery ID Idempotency** | Duplicate `X-Notifier-Delivery-Id` (`200 { duplicate: true }`), retry with same ID after `500` DB failure re-claims & processes, missing `X-Notifier-Delivery-Id` deterministic fallback dedup, bounded `202` acknowledgement under slow outbound provider (`<10s` limit) | `wanotifier-webhook.test.ts` | **PASS (Mocked)** |
| **Consent, Opt-Out & Suppression** | `STOP`/`UNSUBSCRIBE` opt-out without outbound reply, duplicate `STOP` preserves original `opted_out_at`, unsubscribed `message.received` & `contact.updated` suppression, non-reactivation on `subscribed`, web consent checks | `wanotifier-webhook.test.ts`, `consent-compliance.test.ts`, `whatsapp-consent-db.test.ts` | **PASS (Mocked)** |
| **Notification API & Param Validation** | 5 independent notification URLs (`custom` and `default` modes), missing notification URL (`MISSING_WORKFLOW_WEBHOOK_URL`), `video_dropoff_nudge` `TEMPLATE_PARAM_COUNT_MISMATCH` (`WANOTIFIER_NUDGE_PARAM_COUNT=2` & mismatched `VAR_KEYS`) fails with `0` HTTP calls | `wanotifier-outbound.test.ts`, `wanotifier-config-validator.test.ts`, `whatsapp-abstraction.test.ts` | **PASS (Mocked)** |
| **Provider Failure Modes** | HTTP `400` (`132000` / `VALIDATION_ERROR`), `401`/`403` permanent auth error, `429` rate limit retry, `500` transient recovery, `AbortError` timeout (`uncertain_timeout`, no blind retry), URL/token redaction | `wanotifier-outbound.test.ts`, `whatsapp-abstraction.test.ts`, `whatsapp-consent-db.test.ts` | **PASS (Mocked)** |
| **Honest Delivery Status Separation** | `deriveWhatsAppDeliveryStages` separates Attempted, Provider Accepted, Message Sent (`null` unless manual confirm), Delivered (`null`), Read (`null`), and Failed | `wanotifier-outbound.test.ts` | **PASS (Unit)** |
| **End-to-End Business & Scheduling** | Inbound referral -> `leadCapture` (`sponsor_lock`) -> Cal ID / Webinar.gg `booking_confirmed` -> 30m nudge -> 24h & 1h reminders -> crash recovery -> AiSensy rollback safety | `wanotifier-regression-e2e.test.ts`, `durable-scheduling.test.ts`, `aisensy-webhook.test.ts`, `e2e-referral-journey.test.ts` | **PASS (Mocked)** |

---

## 2. Verified Against Official Documentation vs. Still Awaiting Account Evidence

### Verified Against Official Public Docs
- Notification API uses unique per-notification webhook URLs (saved before use), `Default` (`data` + `recipients`, keys immutable) or `Custom` ("Listen to incoming request"), and creates/updates contacts on trigger.
- Webhooks use `POST`, `application/json`, `X-Notifier-Event`, `X-Notifier-Delivery-Id`, `X-Notifier-Signature` (optional hex HMAC-SHA256 over raw body), `2xx` success, up to 3 retries (`1m`, `5m`, `15m`) on `5xx`/`408`/`429`/timeouts/network errors, and only support `message.received`, `contact.created`, `contact.updated`.
- Contacts API endpoints (`GET/POST /api/v1/contacts`, `/contacts/{CONTACT_ID}`, `/contacts/lists`, `/contacts/tags`) and `subscribed`/`unsubscribed` status.
- Messaging API (`POST /api/v1/messages`) is limited to an active 24-hour customer-service window.

### Still Awaiting Account-Side Evidence (Not Testable Offline)
1. Exact `Default` JSON payload keys (or saved `Custom` mappings) for all 5 Crestline templates in the live WANotifier dashboard.
2. Actual HTTP `200`/`201` and `4xx` response bodies returned by a saved Transactional Notification URL (and whether `wamid` / `message_id` is returned synchronously).
3. Confirmation of `video_dropoff_nudge` Meta-approved variable count (`1` vs `2`) and Meta category (`Utility` vs `Marketing`).
4. Live webhook captures for `message.received` (text + any interactive/media types), `contact.created`, and `contact.updated` (confirming `STOP` automation emits `contact.updated` with `subscription: "unsubscribed"`).
5. Confirmation of whether `"unsubscribed"` blocks Transactional Notifications on WANotifier's side.
6. Live NeonDB migration runs (`db:migrate:webhooks`, `db:migrate:consent`, `db:migrate:jobs`, `db:reconcile:consent`) and controlled end-to-end smoke testing against live WANotifier numbers.

---

## 3. Production Cutover Recommendation

**Recommendation: HOLD PRODUCTION CUTOVER (Code & Mocked Tests Verified; Live Account Evidence Required).**  
Do not switch `WHATSAPP_PROVIDER` from `"aisensy"` to `"wanotifier"` until all account-side prerequisites in [`docs/wanotifier-production-checklist.md`](./wanotifier-production-checklist.md) are completed and verified on controlled test phones.
