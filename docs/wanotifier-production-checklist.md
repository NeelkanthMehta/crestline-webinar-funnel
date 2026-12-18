# Production Readiness & Cutover Sign-Off Checklist

**Application:** `crestline-webinar-funnel` (Render + NeonDB PostgreSQL)  
**Target Provider:** WANotifier Advanced  
**Current Production Provider:** `WHATSAPP_PROVIDER="aisensy"` (Production has **NOT** been switched to WANotifier)  
**Date Updated:** 2026-12-18

> [!IMPORTANT]
> **Mocked automated tests passing does NOT make this migration production-ready.** Live cutover remains blocked until all Section C (Account-Side Evidence & Owner Setup) and Section D (Live WANotifier Account Verification) checks pass.

---

## A. Verified Against Official Public Documentation

- [x] **Notification API:** Each Transactional / Integration / API Notification has a unique webhook URL, must be saved before use, supports `Default` (`data` + `recipients`) and `Custom` ("Listen to incoming request") formats, and auto-creates/updates contacts.
- [x] **Webhooks:** `POST`, `application/json`, `X-Notifier-Event` (`message.received`, `contact.created`, `contact.updated`), `X-Notifier-Delivery-Id` (constant across retries/manual retries), `X-Notifier-Signature` (hex HMAC-SHA256 over raw body when secret configured), `2xx` success, `5xx`/`408`/`429`/timeout retryable up to 3 retries (`1m`, `5m`, `15m`), 10-second prompt acknowledgement target.
- [x] **Contacts API:** `GET/POST /api/v1/contacts`, `/contacts/{CONTACT_ID}`, `/contacts/lists`, `/contacts/tags`; `status` values `subscribed` / `unsubscribed`; `replace` boolean.
- [x] **Messaging API:** `POST /api/v1/messages` restricted to 24-hour customer-service window (not used for proactive Crestline templates).
- [x] **No Delivery Status Webhooks:** Only `message.received`, `contact.created`, and `contact.updated` exist; Sent / Delivered / Read reconciliation must use **WANotifier Dashboard -> Analytics & Reports -> Notifications**.

---

## B. Verified Through Automated Tests (Mocked Providers & In-Memory DB Harnesses)

- [x] 11 independent Phase 1 `WANOTIFIER_*_WEBHOOK_URL` routes (plus legacy fallbacks) + duplicate URL rejection (`wanotifierConfigValidator.ts`, `wanotifier.ts`)
- [x] Fail-safe template parameter count validation (`TEMPLATE_PARAM_COUNT_MISMATCH`) including `video_dropoff_nudge` aligned on `2` parameters
- [x] Raw-body HMAC-SHA256 signature verification (`401` invalid/missing, `503` missing prod secret)
- [x] Official `message.received`, `contact.created`, and `contact.updated` (ignoring `previous_contact`) payload parsing
- [x] Webhook idempotency on `X-Notifier-Delivery-Id` + `STOP` immediate cancellation of pending/retryable outbox jobs
- [x] Progressive 30m / 24h / 48h Nudge lifecycle (`crestline_nudge_01_gentle..03_action`), timestamp preservation, and booking cancellation
- [x] Separate Lead (`crestline_booking_confirmation_lead`) and individual DL (`crestline_booking_confirmation_dl`) confirmations + IST morning/alternate-day/event-day/60m reminders
- [x] PostgreSQL consent & opt-out enforcement (`STOP` audit preservation, unsubscribed suppression, non-reactivation on `subscribed` webhooks)
- [x] Honest delivery status separation (`Attempted` / `Provider Accepted` / `Sent` / `Delivered` / `Read` / `Failed`) in API & Admin UI
- [x] AiSensy adapter & `/api/webhooks/aisensy` preserved for rollback; no `REPLAY` or `JOIN` workflows present; `npm run lint`, `npm test`, and `npm run build` pass

---

## C. Still Awaiting Account-Side Evidence & Owner Setup (Pre-Cutover Blockers)

- [ ] **WABA & Phone Number Retention:** Confirm whether AiSensy's existing WABA ID & number migrate cleanly to WANotifier; confirm `FUNNEL_WHATSAPP_NUMBER`.
- [ ] **Create & Approve All 11 Phase 1 Meta Templates:** Create and verify Meta approval + exact Marketing/Utility categorization for all 11 Phase 1 templates (`crestline_nudge_01..03`, `crestline_booking_confirmation_lead/dl`, `crestline_reminder_booking/event_day/final_lead/final_dl`, `funnel_link_reply`, `downline_lead_alert`), plus optional legacy fallback templates.
- [ ] **Populate Render Environment Variables & Validate:** Set `WANOTIFIER_WEBHOOK_SECRET`, `WANOTIFIER_RECIPIENT_PHONE_KEY` (if `default` mode), and for all 11 required workflows set `WANOTIFIER_*_WEBHOOK_URL`, `WANOTIFIER_*_PARAM_COUNT`, and (in `default` mode) `WANOTIFIER_*_VAR_KEYS` (`sync: false`, never committed in Git).
- [ ] **Verify & Reconcile Independent DL Consent:** Confirm active Downline Leaders who should receive `downline_lead_alert`, `crestline_booking_confirmation_dl`, and `crestline_reminder_final_dl` have explicitly recorded DL consent (`whatsapp_opt_in = TRUE` via partner onboarding / `/admin` or inbound `START`); confirm unconsented DLs stay suppressed safely.
- [ ] **Live Inbound Webhook Captures:** Capture real `message.received` (text + any interactive/media types if used), `contact.created`, and `contact.updated` (`STOP` automation) payloads; verify whether `"unsubscribed"` blocks Transactional Notifications on WANotifier's side.
- [ ] **Export & Reconcile AiSensy Consents & Opt-Outs:** Run `npm run db:reconcile:consent -- --dry-run` then live reconcile.
- [ ] **Legal / Policy Sign-Off & DB Backup:** Complete [`docs/whatsapp-consent-policy-review.md`](./whatsapp-consent-policy-review.md) and take NeonDB snapshot before running `npm run db:migrate:phase1`.

---

## D. Verified Through Actual WANotifier Account Testing (Not Yet Started)

- [ ] Run `npm run config:validate:wanotifier` against Render/staging env -> confirm `valid: true` with 0 errors/warnings.
- [ ] Verify inbound `[Ref:...]` + `STOP` + `START` webhook deliveries from live WANotifier account (confirming `X-Notifier-Signature` and `X-Notifier-Delivery-Id`).
- [ ] Verify all 11 outbound Phase 1 workflows on controlled test recipients and reconcile Sent / Delivered / Read logs in **WANotifier Dashboard -> Analytics & Reports -> Notifications**.
- [ ] Verify `/api/cron/run` end-to-end against staging NeonDB.

---

## E. Cutover Decision

| Role | Status | Notes |
| :--- | :--- | :--- |
| **Engineering (Code & Mocked Tests)** | Complete on `feature/wanotifier-migration` | Production remains on `WHATSAPP_PROVIDER="aisensy"` |
| **Live Account Testing & Owner Sign-Off** | **Pending Section C & Section D** | Do **not** switch `WHATSAPP_PROVIDER="wanotifier"` until verified against live account |
