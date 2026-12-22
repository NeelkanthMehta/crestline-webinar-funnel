# WhatsApp Consent, Opt-Out & Policy Review Notes

**Application:** Crestline (*Rajiv's Forever*) Webinar Funnel (`feature/wanotifier-migration`)  
**Consent Notice Version:** `v3-2026-12` (`web_lead_form`)  
**Date:** 2026-12-18 (Revised: **2026-12-21** — Actual Cadence, `131049` Handling & Telegram Verification Complete)

> [!IMPORTANT]
> **AiSensy Retirement & Consent Isolation Update:** Downline Leader (DL) operational communications are routed exclusively to the **Telegram channel** (3 workflows; staging verification complete; no WhatsApp fallback). On `feature/wanotifier-migration`, cross-role phone-keyed WhatsApp cascades in `recordWhatsAppOptOut()`, `clearWhatsAppOptOut()`, `recordDownlineConsent()` (deprecated), `checkWhatsAppConsentAndSuppression()`, and `suppressPendingJobsForPhone()` have been removed, and `checkOptOut` fails closed on DB errors. See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).

---

## 1. Implemented Technical Safeguards (Phase 6)

1. **Unchecked-by-Default Explicit Web Consent (`src/pages/ProspectFunnel.tsx`, `src/lib/funnel.ts`)**
   - The lead-registration checkbox (`whatsapp_opt_in`) defaults to **unchecked** (`false`) and is **optional** (not `required`) so prospects can submit the registration form, watch the training video, and book a session in their browser without being forced to consent to automated WhatsApp follow-ups.
   - Consent wording (`WHATSAPP_CONSENT_TEXT`, version `v3-2026-12`) explicitly discloses the actual automated communication types and cadence sent by the platform:
     1. Webinar-related information (including access links)
     2. Booking confirmation (and fresh confirmation on genuine reschedule)
     3. Session reminders (alternate-day 9:00 AM IST morning reminders when booked >2 calendar days ahead, event-day 9:00 AM IST reminder when eligible, and a final 60-minute reminder)
     4. Up to 3 follow-up messages if not yet booked (30 minutes, 24 hours, and 48 hours after qualifying activity; expires at 72 hours and cancels immediately upon booking)
   - Also states opt-out instructions (`Reply STOP anytime to opt out`).

2. **Durable PostgreSQL Audit Trail (`schema.sql`, `server/db.ts`, `scripts/migrate-consent-compliance.ts`)**
   - Added `whatsapp_consents` keyed by normalized 10-digit `phone_key` storing `opt_in_status` (`TRUE` / `FALSE` / `NULL` for unknown), `consent_at`, `consent_source`, `consent_version`, `consent_text`, `opt_out_at`, `suppressed`, `suppression_reason`, and `suppressed_at`.
   - Extended `leads` with `whatsapp_consent_source`, `whatsapp_consent_version`, `whatsapp_consent_text`, and `whatsapp_suppressed`, synchronized alongside `whatsapp_opt_in`, `whatsapp_opt_in_at`, `whatsapp_opt_out`, `whatsapp_opt_out_at`, and `whatsapp_opt_outs`.

3. **Central & Route-Level Send Enforcement (`server/whatsapp.ts`, `server/notificationScheduler.ts`, `server/cronJobs.ts`)**
   - **Marketing Workflows** (`crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`) **require explicit opt-in consent (`TRUE`)** and are **blocked** whenever opted out, suppressed, declined (`FALSE`), or unknown (`NULL`).
   - **Utility Prospect Booking & Reminder Workflows** (`crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`) also preserve the **explicit opt-in (`TRUE`) + opt-out/suppression** requirement cleanly.
   - **Downline Leader (DL) Notifications (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`):** Structurally blocked on WhatsApp (`CHANNEL_MISMATCH`) and routed exclusively to `channel = 'telegram'` (`dl_telegram_accounts`; staging verification complete). The deprecated `recordDownlineConsent()` no longer reads or writes WhatsApp consent/opt-out tables.
   - **`funnel_link_reply` (Option A — Free-Form Session Reply):** Uses the WANotifier Messaging API (`POST /api/v1/messages?key=<WANOTIFIER_API_KEY>`) strictly inside a verified 24-hour customer service window opened by an authenticated user-initiated inbound message. Offset-free WANotifier webhook timestamps are interpreted strictly using the permanent fixed `Asia/Kolkata` (IST, UTC+05:30) account timezone and normalized to UTC (the WANotifier **My Accounts** timezone must remain aligned with IST). Enforces opt-out, suppression, and **explicit declined-consent (`opt_in_status = FALSE` / `leads.whatsapp_opt_in = FALSE`)** under a conservative fail-closed policy pending final owner approval. Unknown consent (`NULL` / no prior record) remains allowed for this single requested informational reply, and receiving an inbound message **never** sets general marketing opt-in to `TRUE` or overwrites existing consent history. Scoped audit evidence (`sourceEventId`, `sourceMessageId`, `inboundTimestampRaw`, `inboundTimestampIso`, `inboundTimestampSource`, `inboundTimestampTimezoneSource`, `serviceWindowExpiresAtIso`, `replyPurpose: 'requested_funnel_link_reply'`) is retained in `webhook_events.recovery_payload`. The externally approved Funnel Link Reply **Marketing** template remains inactive in WANotifier dashboard and is **never** invoked as a fallback.
   - Receiving a `STOP` / `UNSUBSCRIBE` (or `STOPALL`, `CANCEL`, `END`, `QUIT`) webhook keyword or `"unsubscribed"` event immediately sets opt-out/suppression and **cancels/suppresses all pending and retryable Lead/inbound WhatsApp jobs** in `whatsapp_outbound_jobs` (`suppressPendingJobsForPhone()`).
   - **Provider delivery vs. API acceptance (`server/whatsappHttp.ts`, `server/notificationJobs.ts`):** HTTP `2xx` acceptance records `providerAccepted = true` while keeping `messageDelivered = null` until verified. Meta error **`131049`** (recipient-level marketing ecosystem restriction) is classified as `marketing_delivery_restricted` (`retryable: false`) so it does **not** trigger immediate repeated retries, does **not** withdraw Lead consent, and does **not** suppress unrelated eligible messages (including later eligible marketing nudges or utility confirmations/reminders). Live delivery-status webhook parsing for `131049` is **deferred** until WANotifier confirms the exact documented webhook schema.
   - No `REPLAY` or `JOIN` keyword workflows exist.

4. **Anti-Reactivation & Legacy Preservation (`server/wanotifierWebhook.ts`, `server/leadCapture.ts`, `server/consentReconciliation.ts`)**
   - WANotifier `contact.created` and `contact.updated` webhooks with `status: "unsubscribed"` record immediate opt-out & suppression; webhooks with `status: "subscribed"` **never** silently clear a known opt-out/suppression and **never** upgrade `unknown` contacts to opted in.
   - Public web-form re-registration **preserves prior WhatsApp `STOP` / unsubscribe suppressions** (an unauthenticated web form cannot clear a phone-level WhatsApp opt-out; users who previously sent `STOP` must explicitly message `START` / `RESTART` on WhatsApp or complete verified support re-opt-in).
   - Existing AiSensy contacts with unknown consent are **never** auto-marked as opted in. Only records with verified opt-in evidence (and zero prior opt-outs) can be reconciled via `npm run db:reconcile:consent` (`scripts/reconcile-aisensy-consents.ts`), supporting `--dry-run`.

---

## 2. Legal & Policy Questions Requiring Owner / Counsel Review

Before cutting production traffic over to WANotifier, the business owner should review and sign off on the following policy decisions:

1. **DPDP Act (India) Notice Language & Standalone Privacy Policy Link**
   - **Question:** Should the lead form checkbox link directly to a dedicated Privacy Notice / Terms URL detailing data controller identity (*Crestline / Rajiv's Forever*), retention period, grievance officer email, and Meta/WANotifier data processors under India's Digital Personal Data Protection Act, 2023?
   - **Current behaviour:** Plain concise disclosure above submit without external Privacy Policy link.

2. **Inbound Keyword Reply (`funnel_link_reply` — Option A Session Reply) vs Prior Opt-In**
   - **Question:** When a prospect initiates a fresh WhatsApp chat with `[Ref:...]` (outside `STOP`/suppression/explicit decline), the app replies once with a free-form session reply via Messaging API strictly within the verified 24-hour customer service window (`preview_url: false`, sender `Rajiv Mehta`). Confirm whether explicit declined-consent records (`opt_in_status = FALSE`) should remain blocked (current conservative fail-closed policy) or be permitted for a user-initiated link request.
   - **Current behaviour:** Opted-out, suppressed, and explicitly declined-consent numbers are blocked; unknown-consent inbound chatters within an active verified 24h window receive the single scoped reply without setting general marketing opt-in to `TRUE`, with scoped audit evidence saved in `webhook_events.recovery_payload`. The externally approved Marketing template is retained inactive and never used as a fallback.

3. **Unauthenticated Web Re-Registration After `STOP` (`suppressed = TRUE`)**
   - **Question:** Right now, if a phone previously opted out via WhatsApp (`STOP`), submitting a web lead form with the same phone preserves `STOP` suppression even if the box is checked (to prevent a third party entering someone else's number on a public form from bypassing a `STOP` request). Should the UI display a notice asking previously opted-out users to text `START` on WhatsApp, or implement WhatsApp/SMS OTP verification for web re-opt-in?

4. **Handling Legacy `NULL` Consent Leads From Pre-Phase-6 Campaigns**
   - **Question:** Historical leads registered before explicit checkbox logging (`whatsapp_opt_in IS NULL`) are excluded from automated nudges (`30m`/`24h`/`48h`), booking confirmations, and morning/60-min cron reminders. For any active pipeline leads without verified opt-in exports, how will the team obtain fresh opt-in (e.g., manual 1-to-1 email directing them back to re-opt-in, or permanent exclusion from WhatsApp automation)?

5. **Marketing Nudge Template Categorization & Meta `131049` Delivery Cap**
   - **Status:** All 8 Lead WhatsApp templates (including `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`) are Meta-approved. Confirm WANotifier's documented delivery-status webhook payload before wiring automated async `131049` / `delivered` / `failed` status ingestion (live incoming/outgoing issues are currently escalated to WANotifier support).

6. **Consent Audit Log Retention Period & Deletion Requests**
   - **Question:** When a user requests data erasure (distinct from WhatsApp `STOP` suppression), how long should minimal suppression hashes/records (`phone_key`, `opt_out_at`) be retained in `whatsapp_opt_outs` and `whatsapp_consents` so the contact is not accidentally re-contacted after deletion?

---

## 3. Shared Phone-Keyed Consent Bugs — Remediated on `feature/wanotifier-migration` (2026-12-19)

The cross-role contamination bugs discovered in the 2026-12-19 audit have been **fixed in code** on `feature/wanotifier-migration` (items 1–7 below; historical note retained for audit traceability):

1. **`recordWhatsAppOptOut()` (`server/db.ts`):** Removed `UPDATE downlines` cascade — Lead `STOP` now affects Lead WhatsApp only.
2. **`clearWhatsAppOptOut()` (`server/db.ts`):** Removed `UPDATE downlines` cascade — Lead `START`/`RESTART` never opts in DLs.
3. **`recordDownlineConsent()` (`server/db.ts`):** Deprecated; no longer reads or writes `whatsapp_consents` or `whatsapp_opt_outs`.
4. **`recordLeadConsentAtCapture()` (`server/db.ts`):** Scoped strictly to Lead WhatsApp capture.
5. **`checkWhatsAppConsentAndSuppression()` (`server/db.ts`):** Immediately rejects `recipientRole === 'downline'` with `{ allowed: false, reasonCode: 'MISSING_WHATSAPP_CONSENT' }`.
6. **`suppressPendingJobsForPhone()` (`server/notificationScheduler.ts`):** Scoped strictly to `channel = 'whatsapp' AND recipient_role IN ('lead', 'inbound_contact')`.
7. **`checkOptOut` fail-closed (`server/whatsapp.ts`):** DB errors now return `true` (suppressed) instead of `false`.

### Target `/stop` and `/start` Rules (Post-Revision)
- **Lead WhatsApp (`WANotifier`):** `STOP` opts out Lead WA only and suppresses only Lead WA jobs; `START`/`RESTART` updates Lead WA only.
- **DL Telegram:** `/stop` sets `dl_telegram_accounts.opted_out = TRUE` & `notifications_enabled = FALSE`, suppresses only DL Telegram jobs, and preserves audit history. A subsequent `/start` **MUST NOT** silently override `/stop`; the DL must explicitly send `/reactivate` (or confirm via inline button). Telegram activation **never** grants Lead WA consent, and Lead WA consent **never** activates Telegram.
