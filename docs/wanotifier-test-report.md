# Crestline WANotifier Migration Regression Test Report

**Branch:** `feature/wanotifier-migration`  
**Execution Date:** 2026-12-18  
**Commands Executed:**
- `npm run lint` (`tsc --noEmit`) — Exit Code **`0`**
- `npm run build` (`vite build`, 2266 modules transformed into `dist/`) — Exit Code **`0`**
- `npm test` (`node --test server/__tests__/*.test.ts`) — **59/59 tests passed across 19 suites** (`0` failed, `0` skipped, `0` cancelled)

> [!NOTE]
> **Test Environment Scope:** All HTTP provider calls to WANotifier, AiSensy, and external endpoints were executed against local HTTP test servers and deterministic `fetch` mocks (no production WhatsApp messages were sent). PostgreSQL queries in unit/integration tests executed against in-memory SQL `QueryRunner` harnesses enforcing constraints (`UNIQUE(job_key)`, `UNIQUE(provider, delivery_id)`). Live NeonDB migration scripts and live WANotifier endpoint delivery require execution against the target staging/production environment after owner configuration.

---

## 1. Business Workflows (All 5 Notifications Across 7 Journeys)

| # | Test Name | Expected Result | Actual Result | Pass/Fail | Evidence |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Inbound WhatsApp message with referral code | Extract `[Ref:...]`, save in `whatsapp_referrals`, preserve on follow-up, dispatch `funnel_link_reply` via WANotifier with `?phone=...&ref=...` | Returned `200`, saved ref `910000847301` & `9800001111`, sent `funnel_link_reply` | **PASS** | `wanotifier-webhook.test.ts`, `wanotifier-regression-e2e.test.ts` |
| 2 | New lead & downline notification | Save lead consent, recover referral when omitted, lock active sponsor downline, send `downline_lead_alert` via WANotifier | Returned `201`, locked `sponsor_lock`, dispatched `downline_lead_alert` to sponsor `919900000001` | **PASS** | `wanotifier-regression-e2e.test.ts`, `whatsapp-abstraction.test.ts` |
| 3 | Cal ID booking confirmation | Persist `booked` appointment, resolve fallback `city_match` routing, send `booking_confirmed` via WANotifier with exact Cal ID join URL | Updated lead to `booked` (`city_match`), sent `booking_confirmed` with exact `cal.id` URL | **PASS** | `wanotifier-regression-e2e.test.ts` |
| 4 | Webinar.gg booking confirmation | Persist `webinar_registrations`, send `booking_confirmed` via WANotifier with exact Webinar.gg join URL | Inserted registration, sent `booking_confirmed` with `https://webinar.gg/join/reg-token-999` | **PASS** | `wanotifier-regression-e2e.test.ts` |
| 5 | Video drop-off nudge | Respect 30-minute boundary (`<30m` skipped, `>=30m` queued & sent), sync `dropoff_nudge_sent = TRUE` | `0` nudges at `T+20m`; `1` nudge at `T+31m`, `dropoff_nudge_sent` set `true` | **PASS** | `wanotifier-regression-e2e.test.ts`, `durable-scheduling.test.ts` |
| 6 | 24-hour reminder | Skip `>24h`, send `session_reminder` once in `<=24h` window with Cal ID & Webinar join URLs, set `reminder_24h_sent = TRUE` | Sent 2 reminders at `T+10h` (`20h` ahead) with exact join URLs; skipped repeat runs | **PASS** | `wanotifier-regression-e2e.test.ts`, `durable-scheduling.test.ts` |
| 7 | 1-hour reminder | Send `session_reminder` in `<=1h` window for both Cal ID & Webinar registrations, skip expired (`<=0h`), set `reminder_1h_sent = TRUE` | Sent 2 reminders at `45m` ahead; `0` at `-1h` expired | **PASS** | `wanotifier-regression-e2e.test.ts`, `durable-scheduling.test.ts` |

---

## 2. Webhook Security Tests (`POST /api/webhooks/wanotifier`)

| Test Name | Expected Result | Actual Result | Pass/Fail | Evidence |
| :--- | :--- | :--- | :--- | :--- |
| Valid HMAC-SHA256 signature | Lowercase/uppercase 64-char hex `X-Notifier-Signature` passes `timingSafeEqual` | Accepted with `200`, processed event cleanly | **PASS** | `wanotifier-webhook.test.ts` (`verifyWaNotifierSignature`) |
| Invalid signature | Return `401`, no DB insert, no outbound send | Returned `401`, `0` webhook rows, `0` outbound sends | **PASS** | `wanotifier-webhook.test.ts` |
| Missing signature & missing prod secret | Return `401` on missing header; `503` if `WANOTIFIER_WEBHOOK_SECRET` unset in production | Returned `401` and `503` respectively with zero side effects | **PASS** | `wanotifier-webhook.test.ts` |
| Duplicate delivery ID | Second delivery with same `X-Notifier-Delivery-Id` deduplicated by `UNIQUE(provider, delivery_id)` | Returned `200 { duplicate: true }`, outbound send called only once | **PASS** | `wanotifier-webhook.test.ts` |
| Malformed payload | Signed non-JSON body rejected with `400` without persistence or outbound send | Returned `400`, `0` rows persisted | **PASS** | `wanotifier-webhook.test.ts` |
| Unsupported event | Recorded as `ignored`, acknowledged `200`, no outbound reply | Status saved as `'ignored'`, `0` outbound sends | **PASS** | `wanotifier-webhook.test.ts` |
| Outbound echo event | `direction: 'outbound'` / `fromMe: true` ignored without reply | Status saved as `'ignored'`, `0` outbound sends | **PASS** | `wanotifier-webhook.test.ts` |
| Contact created / updated | Sync `unsubscribed` to opt-out/suppression; block `subscribed` from reactivating unsubscribed or auto-opting-in unknown contacts; never reply | Enforced suppression on `unsubscribed`; returned `reactivationBlocked: true` on `subscribed` | **PASS** | `wanotifier-webhook.test.ts`, `consent-compliance.test.ts` |
| Database failure | DB error during claim or referral write returns `500` (never `200`) | Returned `500`; failed processing recorded as `'failed'` when row claimed | **PASS** | `wanotifier-webhook.test.ts` |

---

## 3. Business Logic, Consent & Durable Scheduling Regression

| Test Name | Expected Result | Actual Result | Pass/Fail | Evidence |
| :--- | :--- | :--- | :--- | :--- |
| Referral code preservation & extraction | `[Ref:code]`, `Ref:[code]`, mixed case preserved; invalid codes rejected | Passed all 7 extraction & normalization cases | **PASS** | `aisensy-webhook.test.ts`, `e2e-referral-journey.test.ts` |
| Direct lead handling & fallback routing | Missing ref uses `DIRECT`; routes via `round_robin` / `city_match` / `post_webinar_hold`; `sponsor_lock` overrides fallback | `city_match` assigned Mumbai direct lead to `DL02`; `sponsor_lock` protected `DL01` | **PASS** | `e2e-referral-journey.test.ts`, `wanotifier-regression-e2e.test.ts` |
| Consent & opt-out safeguards | Checked opt-in allowed; unchecked/unknown blocked; `STOP` suppresses all workflows; AiSensy export reconciler preserves opt-outs | Blocked `MISSING_WHATSAPP_CONSENT` & `RECIPIENT_OPTED_OUT`; dry-run & backfill counts verified | **PASS** | `consent-compliance.test.ts`, `whatsapp-consent-db.test.ts` |
| Concurrent cron runs & duplicate processing | Concurrent ticks claim each `job_key` once; duplicate enqueues return `claimed: false` | Combined concurrent runs sent `1` nudge (`providerCalls = 1`) | **PASS** | `durable-scheduling.test.ts` |
| Accepted with lost flag sync & crash recovery | Interrupted flag sync repairs `leads.dropoff_nudge_sent = true` on next cron without resending; stale `processing` lock moves to `uncertain_timeout` | Synced flag safely without resend; stale lock moved to `uncertain_timeout` | **PASS** | `durable-scheduling.test.ts` |
| Transient retry vs. permanent dead-letter | Transient `502`/`503` retries with backoff after recovery; permanent `401` immediately dead-letters | Recovered transient after backoff advance; `401` stayed `dead_letter` | **PASS** | `durable-scheduling.test.ts` |
| Rollback safety (WANotifier -> AiSensy) | Switching back to `aisensy` never resends WANotifier-accepted jobs; retries queued `failed_retryable` jobs under `aisensy` | Re-synced accepted job without AiSensy resend; delivered queued retry under `aisensy` | **PASS** | `durable-scheduling.test.ts` |
| Admin auth & job reconciliation | Reject missing/tampered Bearer tokens (`401`); validate `ADMIN_PASSCODE`; reconcile timeout jobs (`confirm_sent` / `requeue_retry`) | Returned `401` unauthenticated, `200` with valid token; verified job requeue | **PASS** | `wanotifier-regression-e2e.test.ts`, `durable-scheduling.test.ts` |

---

## 4. Provider Failure Cases (WANotifier Outbound)

| Failure Case | Expected Classification | Actual Result | Pass/Fail | Evidence |
| :--- | :--- | :--- | :--- | :--- |
| HTTP `400` (`VALIDATION_ERROR` / `132000`) | Permanent (`rejected_permanent` / `template_error` / `invalid_request_error`), `retryable: false`, 1 attempt, redacts phone/URL | Classified permanent, `1` HTTP attempt, phone/URL redacted | **PASS** | `wanotifier-outbound.test.ts`, `whatsapp-abstraction.test.ts` |
| HTTP `401` / `403` | Permanent (`authentication_error`), `retryable: false`, 1 attempt | Classified `authentication_error`, `1` HTTP attempt | **PASS** | `wanotifier-outbound.test.ts` |
| HTTP `429` | Transient (`rate_limit_error`), `retryable: true`, bounded retry | Retried per bounded attempt config, classified `rate_limit_error` | **PASS** | `wanotifier-outbound.test.ts` |
| HTTP `500` | Transient (`server_error`), `retryable: true`, recovers if next attempt returns `200` | Retried and recovered with `providerMessageId` | **PASS** | `wanotifier-outbound.test.ts` |
| Network timeout (`AbortError`) | `uncertain_timeout`, `reconciliationRequired: true`, `retryable: false` (no blind resend), logged | Aborted at timeout (`100ms`), `1` attempt only, logged `uncertain_timeout` | **PASS** | `wanotifier-outbound.test.ts`, `whatsapp-consent-db.test.ts` |
| Missing notification URL | `rejected_permanent` (`MISSING_WORKFLOW_WEBHOOK_URL`), `0` HTTP calls | Checked across all 5 workflows with `0` network calls | **PASS** | `wanotifier-outbound.test.ts`, `wanotifier-config-validator.test.ts` |
| Invalid recipient phone | `rejected_permanent` (`INVALID_RECIPIENT_PHONE`), `0` HTTP calls | Rejected invalid phone with `0` network calls | **PASS** | `wanotifier-outbound.test.ts` |
| Missing template variables | `rejected_permanent` (`MISSING_TEMPLATE_VARIABLES`), `0` HTTP calls | Rejected empty/missing fields with `0` network calls | **PASS** | `wanotifier-outbound.test.ts` |

---

## 5. Outstanding Defects & Open Blockers

1. **Template Variable Count Mismatch (`video_dropoff_nudge`) — Action Required Before Go-Live:**
   - **Finding:** Owner-supplied template text for `video_dropoff_nudge` contains 2 placeholders (`{{1}}` name, `{{2}}` resume URL), whereas `server/whatsappTemplates.ts` and `server/cronJobs.ts` pass 1 variable (`leadName`). Sending 1 variable against a 2-variable Meta template fails with Meta `132000`.
   - **Remediation:** Before flipping `WHATSAPP_PROVIDER=wanotifier`, either update `video_dropoff_nudge` copy in Meta/WANotifier to 1 variable OR wire the tracked URL as `{{2}}` in `whatsappTemplates.ts` + `cronJobs.ts`.
2. **External Environment & Account Prerequisites (Cannot Be Tested Offline in Sandbox):**
   - Live NeonDB execution of `db:migrate:webhooks`, `db:migrate:consent`, `db:migrate:jobs`, and `db:reconcile:consent`.
   - Live WANotifier dashboard notification URLs, signing secret, WABA/phone retention check, and Meta approval of all 5 templates.
   - Controlled end-to-end smoke test against live WANotifier staging/test phone numbers.

---

## 6. Production Readiness Recommendation

**Recommendation: CONDITIONAL GO (Approved for Human Review; Hold Live Cutover Until Account & Template Blockers Clear).**  
Code quality (`npm run lint`), production frontend bundle (`npm run build`), webhook security, consent enforcement, durable PostgreSQL job scheduling, rollback safety, and all **59 automated tests across 19 suites** pass with zero failures. Production cutover should proceed once the owner completes the pre-cutover blockers in [`docs/wanotifier-production-checklist.md`](./wanotifier-production-checklist.md) (specifically resolving `video_dropoff_nudge` 1-vs-2 variable alignment, confirming WABA retention & template approvals, backing up PostgreSQL, and populating Render secrets).
