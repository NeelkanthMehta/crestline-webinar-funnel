# WhatsApp Consent, Opt-Out & Policy Review Notes

**Application:** Crestline (*Rajiv's Forever*) Webinar Funnel (`feature/wanotifier-migration`)  
**Consent Notice Version:** `v2-2026-12` (`web_lead_form`)  
**Date:** 2026-12-18

---

## 1. Implemented Technical Safeguards (Phase 6)

1. **Unchecked-by-Default Explicit Web Consent (`src/pages/ProspectFunnel.tsx`, `src/lib/funnel.ts`)**
   - The lead-registration checkbox (`whatsapp_opt_in`) defaults to **unchecked** (`false`) and is **optional** (not `required`) so prospects can submit the registration form, watch the training video, and book a session in their browser without being forced to consent to automated WhatsApp follow-ups.
   - Consent wording (`WHATSAPP_CONSENT_TEXT`, version `v2-2026-12`) explicitly discloses all four automated communication types sent by the platform:
     1. Webinar-related information (including access links)
     2. Booking confirmation
     3. Session reminders (24-hour and 1-hour reminders)
     4. Relevant webinar follow-ups (30-minute video completion nudge)
   - Also states opt-out instructions (`Reply STOP anytime to opt out`).

2. **Durable PostgreSQL Audit Trail (`schema.sql`, `server/db.ts`, `scripts/migrate-consent-compliance.ts`)**
   - Added `whatsapp_consents` keyed by normalized 10-digit `phone_key` storing `opt_in_status` (`TRUE` / `FALSE` / `NULL` for unknown), `consent_at`, `consent_source`, `consent_version`, `consent_text`, `opt_out_at`, `suppressed`, `suppression_reason`, and `suppressed_at`.
   - Extended `leads` with `whatsapp_consent_source`, `whatsapp_consent_version`, `whatsapp_consent_text`, and `whatsapp_suppressed`, synchronized alongside `whatsapp_opt_in`, `whatsapp_opt_in_at`, `whatsapp_opt_out`, `whatsapp_opt_out_at`, and `whatsapp_opt_outs`.

3. **Central & Route-Level Send Enforcement (`server/whatsapp.ts`, `server/whatsappScheduler.ts`, `server/cronJobs.ts`)**
   - **Marketing Workflows** (`crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, and legacy `video_dropoff_nudge`) **require explicit opt-in consent (`TRUE`)** and are **blocked** whenever opted out, suppressed, declined (`FALSE`), or unknown (`NULL`).
   - **Utility Prospect Booking & Reminder Workflows** (`crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`, and legacy `booking_confirmed`/`session_reminder`) also preserve the **explicit opt-in (`TRUE`) + opt-out/suppression** requirement cleanly (we never weaken consent checks for transactional messages).
   - **Downline Leader (DL) Notifications** (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) now **also set `requiresExplicitConsent: true` (`recipientRole = 'downline'`)** and evaluate consent strictly from `downlines.whatsapp_opt_in = TRUE` or non-lead verified `whatsapp_consents` records (`inbound_whatsapp_start`, `partner_onboarding`, `admin_verified_dl_opt_in`).
     - Being active in `downlines` (`is_active = TRUE`) **never** substitutes for WhatsApp opt-in.
     - Lead consent (`leads.whatsapp_opt_in` or `consent_source = 'web_lead_form'`) **never** substitutes for DL consent, and vice versa (`role`-isolated in `checkWhatsAppConsentAndSuppression()`).
     - Historical DLs remain `whatsapp_opt_in = NULL` (unconsented/suppressed) after Phase 1 migrations until explicit DL opt-in is recorded via partner onboarding (`/admin` Downlines tab `WA` verification toggle) or inbound `START`/`RESTART`.
   - **`funnel_link_reply`** enforces recipient-level opt-out and suppression checks without requiring prior web form opt-in (one-time utility reply inside a user-initiated chat).
   - Receiving a `STOP` webhook or `"unsubscribed"` event immediately sets opt-out/suppression and **cancels/suppresses all pending and retryable jobs** in `whatsapp_outbound_jobs` (`suppressPendingJobsForPhone()`).
   - No `REPLAY` or `JOIN` keyword workflows exist in Phase 1 (`JOIN` is deferred to Phase 2).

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

2. **Inbound Keyword Reply (`funnel_link_reply`) vs Prior Opt-In**
   - **Question:** When a prospect initiates a fresh WhatsApp chat with `[Ref:...]` (outside `STOP`), the app replies once with `funnel_link_reply` within the user-initiated 24-hour window even if they have not yet filled the web form. Should this inbound-initiated utility reply also record an audit entry in `whatsapp_consents`, and is Meta's implicit session rule acceptable without storing a checkbox proof for that single reply?
   - **Current behaviour:** Suppressed/opted-out numbers are blocked; non-suppressed inbound chatters receive the requested training link reply once.

3. **Unauthenticated Web Re-Registration After `STOP` (`suppressed = TRUE`)**
   - **Question:** Right now, if a phone previously opted out via WhatsApp (`STOP`), submitting a web lead form with the same phone preserves `STOP` suppression even if the box is checked (to prevent a third party entering someone else's number on a public form from bypassing a `STOP` request). Should the UI display a notice asking previously opted-out users to text `START` on WhatsApp, or implement WhatsApp/SMS OTP verification for web re-opt-in?

4. **Handling Legacy `NULL` Consent Leads From Pre-Phase-6 Campaigns**
   - **Question:** Historical leads registered before explicit checkbox logging (`whatsapp_opt_in IS NULL`) are now excluded from automated 30-minute nudges, booking confirmations, and 24h/1h cron reminders. For any active pipeline leads without verified AiSensy opt-in exports, how will the team obtain fresh opt-in (e.g., manual 1-to-1 email directing them back to re-opt-in, or permanent exclusion from WhatsApp automation)?

5. **`video_dropoff_nudge` Meta Template Categorization**
   - **Question:** Meta classifies promotional/re-engagement follow-ups more strictly under **Marketing** templates rather than **Utility**. Confirm that `video_dropoff_nudge` stays approved under Meta's intended category in WANotifier and matches the consented "relevant webinar follow-ups" disclosure.

6. **Consent Audit Log Retention Period & Deletion Requests**
   - **Question:** When a user requests data erasure (distinct from WhatsApp `STOP` suppression), how long should minimal suppression hashes/records (`phone_key`, `opt_out_at`) be retained in `whatsapp_opt_outs` and `whatsapp_consents` so the contact is not accidentally re-contacted after deletion?
