# Wellness & Business Briefing — Interim MVP Privacy Operations Runbook

**Status:** **OWNER-APPROVED INTERIM RUNBOOK — LOCAL PUBLICATION READY (Not Legal Advice; Production Publication Pending)**
**Public-Facing Brand:** Wellness & Business Briefing  
**Business Structure:** Sole proprietorship  
**Responsible Operator / Proprietor:** Rajiv Arvind Mehta  
**Privacy Inbox & Request Management:** Managed directly by the proprietor (`rajivmehta.forever@gmail.com`)  
**Date Updated:** 23 December 2026 (Final Production Branding & Privacy Publication Readiness Update — Baseline `634083a90ffadb9f9d2ab0196c2fb4b82c0c30e4`)
**Production Database Endpoint:** `ep-cold-math-biqzbepv` *(promoted from historical staging branch)*

> [!IMPORTANT]
> **Purpose & Scope**
> - On **23 December 2026**, the owner formally approved this **interim Privacy Operations Runbook**, the **final revised Privacy Notice** (`src/pages/PrivacyNotice.tsx`, `PRIVACY_NOTICE_PUBLICATION_STATE = 'approved_for_production'`), all **8 interim privacy operational commitments**, all **11 Privacy Notice policy decisions**, and all **5 final publication approvals**.
> - **Local Publication Readiness vs. Actual Production Publication:** The Privacy Notice records **23 December 2026** as the **final owner approval date** and prepared **effective date** (`23 December 2026` — must be corrected before deployment if actual publication occurs on another date). **Actual production publication has NOT yet occurred**; no commit, push, merge, or deployment has been performed.
> - **Not Legal Certification:** Owner approval establishes operational policies and procedures only; it does **not** constitute legal advice, regulatory certification, or confirmation of complete external provider deletion.
> - **Target Retention Policy:** Complete deletion of eligible lead personal records after **90 days of inactivity**, **including historical consent and suppression records**, subject to applicable legal obligations, compliance holds, and verified replacement consent and external provider safeguards. **HMAC suppression is NOT approved and NOT required as a future implementation.**
> - **Do NOT treat complete deletion (including active suppression records) as operational today.** Interim `STOP` suppression safeguards remain mandatory (`SUPPRESSION_DELETION_GATE_LOCKED = true`) until separately approved replacement safeguards are verified.
> - **Do not treat database tables (`privacy_requests`, `privacy_holds`, `privacy_external_followups`, `privacy_audit_events`) as an operational privacy management console.** No `/api/admin/privacy/*` APIs or `/admin` Privacy tab exist today.
> - **Historical staging erasure rehearsal (prior to promotion to production):** Run ID **`d10f98601339`** (`ep-cold-math-biqzbepv`, when serving as the historical staging branch prior to promotion to production; PostgreSQL `18.7`, direct non-pooled, `16/16` scenarios passed, rolled back, `0` external calls). The rehearsal does **not** prove complete deletion across external providers and does **not** authorise erasing production records.

---

## Approved Operational Service Commitments

*Operational service commitments approved by the proprietor — **not** representations of statutory deadlines:*

| Commitment | Approved Target | Applies To |
| :--- | :--- | :--- |
| Request acknowledgement | Within **2 working days** | Procedure 1 (all privacy & grievance emails) |
| Verified consent withdrawal | **Immediately** | Procedure 3 (`STOP` / verified email withdrawal) |
| Routine privacy request resolution | Aim within **30 calendar days** (or sooner where legally required) | Procedures 4, 6, 10 |
| Retention eligibility review | **Monthly** | Procedure 5 (read-only review) |
| Unresolved external provider requests | **Weekly** | Procedure 8 (WANotifier, Webinar.gg, Cal ID, Telegram DL follow-ups) |

---

## Capability Legend

| Badge | Meaning |
| :--- | :--- |
| **`[EXISTING]`** | Supported directly by existing live app / Admin UI / webhook functionality today. |
| **`[TECH-OP]`** | Requires an **authorised technical operator** with approved NeonDB/Render access and owner sign-off (no self-service UI). |
| **`[CANNOT-SAFE]`** | **Cannot currently be performed safely** in the MVP without breaking opt-out protection, audit integrity, provider data, or backup safety. |

---

## Operational Summary Matrix

| # | Area | MVP Support Level | Primary Constraint / Deferral |
| :---: | :--- | :---: | :--- |
| 1 | Incoming privacy requests | `[EXISTING]` (email intake) + `[TECH-OP]` (DB log) | Inbox at `rajivmehta.forever@gmail.com`; no in-app request queue UI |
| 2 | Identity verification | `[EXISTING]` (manual email/phone check) | No automated OTP/identity-verification portal |
| 3 | Consent withdrawal & suppression | `[EXISTING]` (Indian WA `STOP`) + `[TECH-OP]` (manual/legacy non-Indian) | Lead registration restricted to Indian mobile numbers; legacy non-Indian rows require manual withdrawal handling |
| 4 | Access & correction requests | `[EXISTING]` (limited `/admin` read) + `[TECH-OP]` (full export/edit) | `GET /api/admin/leads` caps at 200 rows; no Lead edit endpoint |
| 5 | Retention review | `[TECH-OP]` | `server/privacyRetention.ts` is read-only library code only; no UI/API; no automated deletion scheduler |
| 6 | Permanent erasure (eligible Lead) | `[TECH-OP]` (strict quiescence preconditions) | Requires application quiescence/write pause; no shared advisory locks across cron/webhooks; no monthly rollup table yet |
| 6b | Erasing active `STOP` suppression record | `[CANNOT-SAFE]` (interim gate locked) | Target 90-day complete deletion includes suppression records, but remains **blocked** until fresh-consent & WANotifier provider safeguards are verified and separately approved |
| 7 | Compliance holds & exceptions | `[TECH-OP]` | `privacy_holds` table exists; no UI to place/release holds |
| 8 | External processor follow-up | `[TECH-OP]` (manual dashboard/support) | WANotifier contact deletion/resubscription unverified; no automated deletion APIs; delivered WA/TG messages non-recallable |
| 9 | Historical backups / snapshots | `[CANNOT-SAFE]` (uncontrolled restore) | Uncontrolled production restore strictly **prohibited**; isolated recovery + reconciliation + owner approval mandatory |
| 10 | Completion & audit records | `[TECH-OP]` | `privacy_audit_events` append-only table exists; no Admin UI viewer |

---

## Procedure 1 — Incoming Privacy Requests

**Support:** `[EXISTING]` (email intake) · `[TECH-OP]` (structured logging in `privacy_requests`)

1. **Intake channel:** Direct all requests (access, correction, withdrawal, erasure, grievance) to `rajivmehta.forever@gmail.com`. Do **not** process personal-data disclosures via Downline Leader Telegram chats or casual WhatsApp forwards.
2. **Assign a unique reference ID:** e.g., `PRIV-YYYYMMDD-001`.
3. **Record request metadata (no unnecessary PII copies):** Maintain a restricted private log (owner password-protected sheet/folder or, with `[TECH-OP]`, a row in `privacy_requests` using `request_ref`, `request_type`, `status = 'identity_pending'`, `source = 'email'`, `notes_sanitized` containing **zero** raw phone/email/name).
4. **Acknowledge receipt within 2 working days** by email (operational service commitment, not a statutory deadline), citing `request_ref` and confirming that identity verification is required before disclosing, correcting, or deleting personal data.
5. **Triage urgent `STOP` / verified withdrawal requests immediately** — execute Procedure 3 without delaying for full erasure review.
6. **Aim to resolve routine privacy requests within 30 calendar days** (or sooner where legally required). Never indefinitely postpone legitimate privacy requests; track every open request with a due date and named owner responsible until closed.

---

## Procedure 2 — Identity Verification Before Disclosing or Modifying Data

**Support:** `[EXISTING]` (manual verification) · `[TECH-OP]` (cross-check against DB records)

**Rule:** Never disclose, modify, or erase personal data solely based on an unverified email, a third-party message, or a Downline Leader's verbal request.

1. **Match two independent identifiers where available:**
   - Primary contact match: reply from the **exact email address** stored on the Lead/webinar registration record, **OR** send a short confirmation from the **exact WhatsApp mobile number** on record (confirming `request_ref`).
   - Secondary check: full name + approximate registration date/city or booking reference (`cal_booking_uid` / webinar session label).
2. **If a request comes from a different email/phone (third-party risk):**
   - Do **not** reveal whether a record exists.
   - Ask the requester to write from the registered email address or provide verifiable proof of authorisation.
3. **Record verification status:** Once verified, note the date, method used (e.g., `registered_email_reply`), and verifier (`Rajiv Arvind Mehta`) in the restricted log — **do not** store government ID scans unless strictly required by law and deleted immediately after verification.
4. **Update `privacy_requests` (`[TECH-OP]`):** Set `identity_verified = TRUE`, `identity_verified_at = NOW()`, `status = 'under_review'`.
5. **Special rule for unverified third-party erasure/opt-out:**
   - If someone reports *receiving unwanted WhatsApp messages* at a number they control, prefer recording suppression via inbound `STOP` from that number rather than disclosing another person's Lead profile.

---

## Procedure 3 — Consent Withdrawal and Suppression

**Support:** `[EXISTING]` (automated for Indian WA numbers via `STOP`) · `[TECH-OP]` (email requests, non-Indian numbers, manual verification)

### 3A. Automated WhatsApp `STOP` (`[EXISTING]`)
- Prospect replies `STOP`, `UNSUBSCRIBE`, `STOPALL`, `CANCEL`, `END`, or `QUIT` on WhatsApp.
- `POST /api/webhooks/wanotifier` (signature-verified) invokes `recordWhatsAppOptOut()` and `suppressPendingJobsForPhone()`.
- Sets `whatsapp_opt_outs.is_opted_out = TRUE`, `whatsapp_consents.opt_in_status = FALSE` / `suppressed = TRUE`, `leads.whatsapp_opt_out = TRUE` / `whatsapp_suppressed = TRUE`, and cancels pending/retryable **Lead WhatsApp** jobs only.
- **Isolation verified:** Does **not** affect Downline Leader Telegram accounts (`dl_telegram_accounts`).
- **Web re-registration protection:** Re-submitting the Step 1 form preserves the active suppression (`preservedPriorOptOut`).
- **Note on Option B reactivation:** Any web-form consent reactivation mechanism (Mechanism B) remains **disabled**. Only inbound WhatsApp `START` / `RESTART` / `UNSTOP` / `SUBSCRIBE` clears `STOP` today.

### 3B. Manual Withdrawal via Email or Legacy Non-Indian Phone (`[TECH-OP]`)
New lead registrations are restricted to valid Indian mobile numbers (10 digits starting with 6–9, with optional `+91`, `91`, `0`, `091`, or `0091`). `checkWhatsAppConsentAndSuppression()` and `normalizeWhatsAppRecipient()` fail closed on invalid/non-Indian numbers so unsupported numbers cannot enter automated WhatsApp dispatch or bypass suppression checks. Legacy non-Indian rows already in the database are **not** modified or reinterpreted:
1. Verify requester owns the number or email (Procedure 2).
2. For an **Indian mobile number**, an authorised technical operator verifies/inserts suppression in `whatsapp_opt_outs` (`is_opted_out = TRUE`), `whatsapp_consents` (`opt_in_status = FALSE`, `suppressed = TRUE`, `suppression_reason = 'manual_email_withdrawal'`), updates matching `leads` rows (`whatsapp_opt_out = TRUE`, `whatsapp_suppressed = TRUE`), and cancels pending/retryable `whatsapp_outbound_jobs` for `channel = 'whatsapp'` and `recipient_role IN ('lead', 'inbound_contact')`.
3. For a **legacy non-Indian number**, mark `leads.whatsapp_opt_out = TRUE`, `leads.whatsapp_suppressed = TRUE`, cancel any matching `whatsapp_outbound_jobs` by exact digits, AND manually mark the contact **unsubscribed** in **WANotifier Dashboard**.
4. **Always mirror opt-out in WANotifier Dashboard:** Verify/set contact status to `unsubscribed` directly in WANotifier (until written confirmation clarifies whether `"unsubscribed"` blocks transactional API workflows as well as broadcasts).
5. **Confirm whether kill switches are off:** While `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` is not `"true"`, zero outbound Lead WhatsApp messages can leave the application; still record the suppression in DB immediately so it persists if/when outbound messaging is turned on.

### 3C. Downline Leader Telegram Withdrawal (`[EXISTING]`)
- DLs send `/stop` directly to the Crestline Telegram bot (`opted_out = TRUE`, `notifications_enabled = FALSE`); `/start` does **not** override `/stop` — `/reactivate` is required.

---

## Procedure 4 — Requests for Access and Correction

**Support:** `[EXISTING]` (partial read in `/admin` for latest 100–200 Leads) · `[TECH-OP]` (complete data extraction & correction)

### 4A. Access / Copy of Personal Data
1. Complete identity verification (Procedure 2).
2. **Basic lookup (`[EXISTING]`):** Authenticated `/admin` `GET /api/admin/leads?limit=200` covers recent Leads only (max 200 rows; no search filter endpoint).
3. **Complete MVP export (`[TECH-OP]`):** Inside a **read-only** query session, extract records matching the verified subject across:
   - `leads` (by verified `email`, exact digits, or `id`)
   - `webinar_registrations` (by `lead_id` or `email`)
   - `whatsapp_consents`, `whatsapp_opt_outs`, `whatsapp_referrals` (by `phone_key` / digits)
   - `whatsapp_outbound_jobs`, `whatsapp_message_logs` (summary of workflow, status, timestamps — redact internal provider secrets or raw tokens)
   - `funnel_sessions` / `telemetry_events` (by `session_id` / `lead_id`, if relevant)
   - `webhook_events` (metadata/timestamps only; do **not** leak internal signatures, other users' data, or secrets)
4. **Do NOT expose internal secrets, other Leads' data, or Downline Leader private Telegram chat IDs.**
5. **Deliver securely** via encrypted attachment or direct reply to the verified email address, then delete any temporary local export file from operator workstation.

### 4B. Correction / Update of Inaccurate Data
1. Complete identity verification (Procedure 2).
2. Note: `/admin` only supports updating `booking_status` and `assigned_downline_id` (`PATCH /api/admin/leads/:id/outcome`) — **there is no Lead profile edit UI/API** for `name`, `age`, `sex`, `location`, `phone`, or `email`.
3. **Database correction (`[TECH-OP]`):** Update inside a single transaction (`BEGIN ... COMMIT`) across `leads` (and `webinar_registrations` if matching email/name/phone requires correction). Do **not** alter `whatsapp_consent_text`, `whatsapp_consent_version`, historical `privacy_audit_events`, or `dl_telegram_audit_events`.
4. **External sync:** If `email`, `phone`, or `name` changed for an upcoming booking/webinar, update manually in **Webinar.gg**, **Cal ID**, and **WANotifier** (where applicable).
5. Notify requester of completion and log non-PII audit summary (Procedure 10).

---

## Procedure 5 — Retention Review

**Support:** `[TECH-OP]` (read-only assessment; manual execution only — **no automated deletion exists**)

**Target complete-deletion policy (manual review cadence: recommend monthly once live Leads exist; no automated deletion scheduler):**
- **Inactive Lead personal records:** **90 days** after `last_meaningful_interaction_at` — target scope includes the lead profile, registrations/bookings, referral attribution, funnel sessions, personal data in telemetry, message logs/notification payloads, webhook payloads, **historical consent records, and suppression records**, subject to applicable legal obligations and verified fresh-consent and external provider safeguards.
- **Inactivity reset rules:** Genuine lead reentry (fresh Step 1 submission) or meaningful interaction (non-scrubbed video engagement, booking, attendance, genuine inbound WhatsApp enquiry) resets the applicable 90-day inactivity period. Automated outbound messages, retries, administrative edits, `STOP` opt-outs, and background processing must **not** extend retention. Reentry must **not** automatically reverse an existing opt-out.
- **Note on duplicate rows on reentry:** Step 1 creates a fresh `leads` row with `last_meaningful_interaction_at = NOW()` while leaving older `leads` rows for the same phone untouched. During manual review, verify whether a newer active `leads` row shares the same phone before deleting shared `whatsapp_referrals`, `whatsapp_consents`, `whatsapp_opt_outs`, or `funnel_sessions` rows.
- **Webinar registrations:** **90 days** after `webinar_start_utc`.
- **Messaging/delivery logs & eligible terminal notification jobs:** **90 days**.
- **Resolved raw webhook payloads:** **30 days** after `processed_at`.
- **Earlier erasure requests & legal obligations:** The 90-day period does **not** override valid earlier erasure requests or mandatory legal retention exceptions.

**Fail-closed manual operator rules for all 5 known retention eligibility gaps:**
1. **Host-initiated booking reschedules (`POST /api/webhooks/cal-id`):** `server.ts` currently refreshes `last_meaningful_interaction_at` with `now` on `BOOKING_RESCHEDULED` before confirming `isScheduleChanged` or distinguishing host- vs attendee-initiated reschedules. **Operator rule:** verify Cal ID booking history manually; if the reschedule was host-initiated or a duplicate/no-op webhook, do **not** assume retention reset — or if ambiguous, route the Lead to `manual_review_required` and exclude from automatic deletion.
2. **Missing or malformed attendance timestamps (`server/webinar.ts`):** When Webinar.gg omits or sends an unparseable `attended_at`, the webhook falls back to `now` (webhook arrival time). **Operator rule:** cross-check the actual Webinar.gg session date (`webinar_start_utc`) before counting `attended_at` as a fresh interaction; if missing or unreliable, route to `manual_review_required`.
3. **Duplicate lead records & genuine reentry:** Step 1 creates a new `leads` row (`last_meaningful_interaction_at = NOW()`) while leaving older `leads` rows for the same phone with their earlier timestamp. **Operator rule:** enforced directly by `executeControlledManualLeadErasure()` in [`server/privacyManualErasure.ts`](../server/privacyManualErasure.ts) — whenever an active Indian sibling `leads` row shares the same `phone_key`, **shared phone-keyed tables (`whatsapp_referrals`, `whatsapp_consents`, `whatsapp_opt_outs`, `webhook_events`) are strictly preserved** and never deleted!
4. **Historical bookings incorrectly classified as active:** `listRetentionEligibilityForLeads()` treats `booking_status = 'booked'` as `ACTIVE_OR_UNRESOLVED_BOOKING` even if `appointment_start_at` is >90 days in the past. **Operator rule:** never silently erase or auto-reclassify these rows; verify directly in Cal ID/Webinar.gg whether the consultation actually occurred or was abandoned, update `booking_status` only on verified evidence, and route unresolved rows to `manual_review_required`.
5. **Legacy international-number last-10-digit collisions:** `listRetentionEligibilityForLeads()` joins phone-keyed tables using last-10-digit matching. **Operator rule:** enforced directly by `executeControlledManualLeadErasure()` — any target lead with a non-Indian/invalid phone returns `LEGACY_NON_INDIAN_PHONE_MANUAL_REVIEW`, and any Indian target sharing its last 10 digits with a colliding legacy non-Indian lead returns `LEGACY_PHONE_COLLISION_DETECTED`. **Refuse automated deletion** and never reinterpret legacy international records using last-10-digit matching alone.

**Steps (`[TECH-OP]`):**
1. Run read-only queries (or invoke the existing read-only helpers in `server/privacyRetention.ts`: `listRetentionEligibilityForLeads` / related evaluators in an approved read-only maintenance script — **zero mutations**).
2. **Respect classifications strictly:**
   - `eligible_for_admin_review`: past full UTC retention window AND no active relationship, booking, non-terminal job, uncertain reconciliation, active hold, or suppression exception.
   - `not_yet_eligible`: keep until window elapses.
   - `protected_exception`: keep while exception/hold/suppression applies.
   - `manual_review_required`: **always includes legacy Leads where `last_meaningful_interaction_at IS NULL`** or timestamps are malformed/ambiguous. **Never invent historical timestamps** and never auto-treat ambiguous rows as eligible.
3. Present non-PII summary counts and Lead IDs to the owner for written approval before running Procedure 6 on any eligible record.

---

## Procedure 6 — Requests for Permanent Erasure (Feasibility & Safe Interim Procedure)

**Support:** `[TECH-OP]` (feasible **with strict preconditions** for eligible records) · **`[CANNOT-SAFE]`** (for deleting an active `STOP` suppression record while complete-deletion approval gates remain unresolved)

> [!IMPORTANT]
> **Preferred Operational Implementation (No Ad Hoc Deletion Queries):**
> Use the shared controlled manual erasure procedure in [`server/privacyManualErasure.ts`](../server/privacyManualErasure.ts) (`executeControlledManualLeadErasure()` and `scanResidualPiiForLead()`) rather than writing ad hoc SQL deletion queries. It enforces `SUPPRESSION_DELETION_GATE_LOCKED = true`, advisory locking, hold checks across all scopes, sibling phone/session protection, legacy international collision blocking, in-flight job/webhook fence checks, interim `STOP` preservation, non-PII audit logging, and residual-PII scanning identically to the accepted staging rehearsal.

### 6A. Verified Database Dependency & Feasibility Assessment

Inspected against `schema.sql` and `server/privacyMigration.ts`:

| Table | Link to `leads` | Contains Lead PII? | Safe Interim Manual Action |
| :--- | :--- | :--- | :--- |
| `privacy_holds` | FK `lead_id ON DELETE SET NULL` | No (refs/sanitized notes) | **Check FIRST.** Abort if any active hold matches `lead_id`, linked child IDs, or `global`. |
| `whatsapp_outbound_jobs` | FK `lead_id ON DELETE SET NULL` | **Yes** (`phone_key`, `destination_phone`, `recipient_name`, `payload` JSONB for WA **and** DL Telegram!) | **Abort** if any row is `status IN ('processing','uncertain_timeout')`. Cancel `pending`/`failed_retryable`. Delete eligible terminal rows, or scrub PII fields (`phone_key=''`, `destination_phone=''`, `recipient_name=''`, `payload='{"redacted":true}'`) if `job_key` idempotency guard is still needed within 90d. |
| `whatsapp_message_logs` | FK `lead_id ON DELETE SET NULL` | **Yes** (`phone_key`, `destination_ref`, `error_message`) | Delete rows for erased Lead unless under active dispute/reconciliation hold (in which case scrub `phone_key=''` and redact `error_message`). |
| `whatsapp_referrals` | No FK (logical `phone_key`) | **Yes** (`phone_key`, `raw_phone`, `ref_id`) | Delete matching row **only if** no other retained Lead row shares the same phone. |
| `webinar_registrations` | FK `lead_id ON DELETE SET NULL` | **Yes** (`full_name`, `email`, `phone`, `webinar_url` may carry join token) | Delete eligible row(s) after cancelling dependent jobs above. (Clears `UNIQUE(webinar_id, email)`.) |
| `telemetry_events` | FK `lead_id ON DELETE SET NULL` (Stage 3A) | Pseudonymous (`session_id`, `lead_id`) | Explicitly set `lead_id = NULL` (or delete if session exclusively belongs to erased Lead and owner wants telemetry removed). |
| `funnel_sessions` | No FK (logical `session_id`) | Low (`user_agent` ≤400 chars) | Scrub `user_agent = ''` (or delete if no other Lead shares `session_id` and not retaining anonymous session stats). |
| `webhook_events` | No FK (logical `phone_key`) | **Yes** (`phone_key`, `recovery_payload` JSONB with `rawPhone`, `recipientName`, `phoneKey`) | **Never delete** `message.received.dedup` anchors or active `dispatch_started` / `uncertain_manual_review` fences! **Abort** if `dispatch_started`. For resolved non-active rows, scrub `phone_key = NULL` and remove `rawPhone`/`recipientName`/`phoneKey` from `recovery_payload`; delete resolved non-dedup rows only once replay TTL has passed. |
| `whatsapp_webhook_dedup` | No FK (`dedup_key` PK) | Possible embedded ref | Delete only rows where `expires_at <= NOW()`. |
| `whatsapp_opt_outs` | No FK (logical `phone_key`) | **Yes** (`phone_key`, `raw_phone`) | **If `is_opted_out = TRUE`: DO NOT DELETE!** Preserve `phone_key` + `is_opted_out = TRUE` + `opted_out_at` to keep `STOP` active; may blank `raw_phone = ''` and `reason = 'redacted_opt_out'`. If `is_opted_out = FALSE` and no hold/dispute: safe to delete. |
| `whatsapp_consents` | No FK (logical `phone_key`) | **Yes** (`phone_key`, `raw_phone`, `consent_text`) | **If `suppressed = TRUE` or `opt_out_at` active: DO NOT DELETE!** Keep `phone_key`, `opt_in_status = FALSE`, `suppressed = TRUE`, `opt_out_at`, `suppression_reason = 'preserved_opt_out_erased'`, `suppressed_at`; may set `raw_phone = ''` and `consent_text = NULL` (unless under consent-evidence hold). If not suppressed & no hold: safe to delete. |
| `privacy_requests` | FK `subject_lead_id ON DELETE SET NULL` | No (refs/sanitized notes) | Leave row; FK safely sets `subject_lead_id = NULL` on Lead delete. Update status to `completed` only after ledger/external status documented. |
| `privacy_audit_events` | FK `subject_lead_id ON DELETE SET NULL` (append-only trigger) | No (non-PII audit) | Trigger `prevent_privacy_audit_mutation()` forbids `DELETE`/`UPDATE`, **except** cascading `SET NULL` on `subject_lead_id` when parent `leads` row is deleted. Append completion entry with **zero Lead PII**. |
| `leads` | Leaf parent | **Yes** (primary PII) | Final step: `DELETE FROM leads WHERE id = <target_id>` inside the same transaction. |

### 6B. Impact on Referral Statistics & Dashboard Analytics (Honest MVP Limitation)
- `server/analytics.ts` aggregates live metrics directly from `SELECT * FROM leads` (`privacy_aggregate_rollups` does **not** exist yet).
- **Erasing a `leads` row will permanently reduce live dashboard Lead / Booking / Attendance / Closed counts by 1** for that record.
- `downlines.leads_assigned_count` is a monotonic counter on `downlines` and will **not** automatically decrement on manual deletion — causing a known divergence between `downlines.leads_assigned_count` and live `leads` rows until Stage 3C `privacy_aggregate_rollups` ships. Record erased-count deltas separately in the non-PII `privacy_audit_events.details` JSON (`{ "erasedLeads": 1, "hadBooking": ..., "downlineId": ... }`) if desired for manual reconciliation.
- **No silent row retention:** Do **not** refuse a valid erasure request merely to keep dashboard analytics numbers unchanged.

### 6C. Concurrency Precondition — Application Quiescence Required
Because production cron ticks, retry workers, inbound webhooks, and registration handlers do **not** yet share a cross-subsystem privacy advisory-lock protocol:
- **Disabling cron or picking a quiet period alone is NOT sufficient concurrency protection.** Inbound webhooks (`STOP`, `START`, `message.received`), Cal ID/Webinar.gg webhooks, or new `POST /api/lead` submissions can race with manual deletion and recreate PII or mutate consent/jobs mid-transaction.
- **Required enforceable prerequisite for live manual erasure:**
  1. Temporarily enter **application quiescence / write-traffic pause** (pause inbound webhooks, `/api/cron/run`, and public write endpoints / maintenance mode — or deploy zero-write maintenance gate) AND verify **zero** active connections running lead/webhook/job mutations.
  2. Verify **zero** in-flight `whatsapp_outbound_jobs` (`status IN ('processing', 'uncertain_timeout')`) and **zero** active `webhook_events` (`dispatchState IN ('dispatch_started', 'uncertain_manual_review')`) for the subject.
  3. Acquire an exclusive subject advisory lock inside the manual erasure transaction (`pg_try_advisory_xact_lock(hashtext('privacy_subj:' || key))`) as defence in depth.
  4. Verify the target Lead has **no** duplicate sibling `leads` rows sharing the same phone before deleting `whatsapp_referrals`, `whatsapp_consents`, `whatsapp_opt_outs`, or `funnel_sessions`.
  5. Re-enable normal traffic only after `COMMIT` and verification of residual-PII scan counts.

### 6D. Controlled Manual Erasure Execution Checklist (`[TECH-OP]`)
1. Confirm `identity_verified = TRUE` (Procedure 2) and written owner approval for the exact `request_ref` and `lead_id`.
2. Run pre-check `SELECT` queries confirming: exact rows per table, zero active `privacy_holds`, zero `processing`/`uncertain_timeout`/`dispatch_started` rows, active suppression state, and whether any sibling `leads` rows share the phone or `session_id`.
3. Confirm whether active `STOP` / suppression applies. **While complete-deletion approval gates (verified fresh-consent + WANotifier provider confirmation) remain unresolved, deleting an active suppression record is BLOCKED (`[CANNOT-SAFE]`).** Follow the interim suppression-preserving path (blank `raw_phone`, NULL `consent_text`, keep `is_opted_out = TRUE` / `suppressed = TRUE`) and inform the requester honestly.
4. Execute deletion strictly via `executeControlledManualLeadErasure()` inside **one single `BEGIN ... COMMIT` transaction** with `SET LOCAL lock_timeout = '5000ms'` and `SET LOCAL statement_timeout = '30000ms'` (rather than ad hoc SQL deletion queries), followed by `scanResidualPiiForLead()`. Re-verify zero unexpected row counts or residual-PII findings before `COMMIT` (otherwise `ROLLBACK`).
5. Append a non-PII `privacy_audit_events` row (`event_type = 'erasure_completed'`, `actor_type = 'admin'`, `actor_ref = '<verified_operator_ref>'`, `outcome = 'local_erasure_completed'`, `details` containing integer table counts only — **never** name, phone, email, or raw payload).
6. Proceed to **Procedure 8** (external provider follow-up) and **Procedure 10** (completion communication).

---

## Procedure 7 — Applicable Compliance Holds and Retention Exceptions

**Support:** `[TECH-OP]` (`privacy_holds` table exists; no Admin UI)

Before any deletion or retention cleanup, confirm whether any of the following apply:
1. **`active_relationship`:** Lead has `relationship_active = TRUE`, a confirmed future Cal ID booking, or an active/pending Webinar.gg registration.
2. **`dispute_complaint`:** Active grievance, complaint, refund/legal threat, or unresolved support ticket.
3. **`legal_compliance`:** Specific statutory, tax, regulatory, or law-enforcement preservation requirement (record the exact basis — do **not** invent generic statutory durations).
4. **`reconciliation`:** Any `whatsapp_outbound_jobs` row in `uncertain_timeout` or `webhook_events` row in `uncertain_manual_review` / `dispatch_started`.
5. **`consent_evidence`:** Minimum proof required to demonstrate valid consent or withdrawal history tied to a dispute or active obligation.
6. **`suppression_protection`:** Active `STOP` opt-out (`whatsapp_opt_outs.is_opted_out = TRUE` or `whatsapp_consents.suppressed = TRUE`).
7. **`manual_review`:** Legacy records with `last_meaningful_interaction_at IS NULL` or unparseable timestamps.

**Recording a hold (`[TECH-OP]`):** Insert into `privacy_holds` with a unique `hold_ref`, exact `scope_type` (`lead`, `webinar_registration`, `whatsapp_job`, `whatsapp_message_log`, `webhook_event`, or `global`), `hold_type`, `status = 'active'`, `released_at = NULL`, `reason_code`, sanitized `reason_summary` (no raw PII), and `placed_by_ref`. Releasing requires setting `status = 'released'`, `released_at = NOW()`, `released_by_ref`, and appending a `hold_released` row to `privacy_audit_events`.

If a hold blocks erasure, inform the requester honestly that deletion is deferred **only for the specific held data and reason** (never a blanket refusal for unrelated erasable data).

---

## Procedure 8 — External Processor Follow-Up

**Support:** `[TECH-OP]` (manual dashboard/support action — **no automated deletion APIs exist**)

Local database erasure **never** counts as deletion across external providers. After completing Procedure 6, track each applicable provider manually using `privacy_external_followups` status values:
`local_erasure_completed` → `external_deletion_requested` → `external_deletion_confirmed` | `external_deletion_unavailable_or_unverified`.

**Review cadence:** Review all unresolved external provider requests **weekly** (approved operational service commitment) until each provider is confirmed or documented as `external_deletion_unavailable_or_unverified`.

| Provider | What May Be Stored | Required Manual Follow-Up | Honest Limitation |
| :--- | :--- | :--- | :--- |
| **WANotifier** | Phone, name, booking vars, tracked URLs, inbound messages | Search contact in WANotifier dashboard; delete contact/history (or keep **unsubscribed** if active `STOP` must remain blocked on provider side!) | Verify via WANotifier support; document retention of message logs |
| **Meta / WhatsApp** | Phone, template variables, delivered messages | None available to merchant | Delivered messages **cannot** be recalled |
| **Telegram** | DL alerts (`downline_lead_alert`: name/age/city; `crestline_booking_confirmation_dl`: name/mobile/email/event/date/ref) | Only applicable if `TELEGRAM_DL_NOTIFICATIONS_ENABLED` was enabled and alert sent; notify assigned DL manually to delete chat copy/saved contact | Cannot recall or verify deletion on DL personal devices, forwards, or screenshots (`external_deletion_unavailable_or_unverified`) |
| **Webinar.gg** | Name, email, phone, join token, attendance | Remove attendee manually in Webinar.gg dashboard or request support deletion | No deletion API in repository |
| **Cal ID** | Name, email, phone (`notes`), ASL, Ref ID | Delete booking/contact in Cal ID dashboard; also check connected host calendar invites & email inbox | Automated deletion not implemented |
| **Render** | Runtime logs (masked phones/IDs, potential sanitized errors) | No per-Lead log deletion | Expires per Render plan retention (`external_deletion_unavailable_or_unverified`). *(Note: `render.yaml` specifies `region: singapore`, but live deployed region must be confirmed in Render Dashboard.)* |
| **NeonDB** | Backups, PITR, historical branches | Document expiry date per NeonDB plan | See Procedure 9 (`external_deletion_unavailable_or_unverified` until expiry) |

*(AiSensy is permanently retired and excluded from all follow-up scope.)*

---

## Procedure 9 — Backup Retention and Controlled Recovery Safeguards

**Support:** **`[CANNOT-SAFE]`** for uncontrolled restoration into production.

> [!CAUTION]
> **Mandatory Prohibition — Uncontrolled Production Restoration Forbidden**
> Historical NeonDB backups, PITR snapshots, and old branches **do not** automatically reflect subsequent live erasures or `STOP` withdrawals.
>
> **Uncontrolled restoration of historical NeonDB data directly into production is strictly PROHIBITED.** If safe reconciliation of prior erasures and consent decisions cannot be demonstrated, that recovery path is **prohibited**.

**Required controls for any emergency disaster recovery restore:**
1. **Isolated recovery environment:** Restore into a **separate, isolated NeonDB branch/environment** — never directly over live production traffic.
2. **Disable all outbound messaging & ingress:** Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"`, `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`, pause `/api/cron/run`, and keep inbound/public traffic disabled until reconciliation is verified.
3. **Reconcile prior erasure and consent decisions:** Reconciliation requires an **independent recovery record outside NeonDB** containing sufficient **securely protected** information to identify and reconcile affected records, withdrawals, and erasures following a historical restoration. **Non-identifying request references alone may be insufficient for this purpose.** Any future recovery record containing identifying information must be **encrypted, access-restricted, minimised, and subject to an approved retention policy**.
   - **Current status:** The independent recovery ledger has **not** been implemented or operationally verified.
   - **Fail-closed rule:** Until a reliable reconciliation mechanism is available and verified, historical data must **not** be promoted into production if prior erasures and consent withdrawals cannot be reliably reconciled.
4. **Explicit owner approval:** Written approval from **Rajiv Arvind Mehta** is mandatory before switching production traffic to reconciled data.
5. **Retire stale restore branches/exports:** Delete temporary NeonDB restore branches and local SQL dumps once recovery or verification finishes. Never copy production Lead PII to laptops, shared drives, WhatsApp, or Telegram.

**Future sanitized backup approach (deferred post-production):**
- Maintain sanitized backups covering **(a) PostgreSQL schema DDL**, **(b) non-sensitive application configuration**, and **(c) genuinely non-identifying calendar-month & month-to-date aggregate statistics** so operational recovery does not depend on restoring deleted Lead personal data. *(Do not modify NeonDB backup settings or implement automated backup pipelines in the MVP.)*

---

## Procedure 10 — Privacy Request Completion and Audit Records

**Support:** `[TECH-OP]` (`privacy_audit_events` append-only table + restricted owner log)

1. **Before closing a request, verify:**
   - Identity verification completed (Procedure 2).
   - Required database action completed (or documented exception/hold applied).
   - Suppression status verified (and mirrored in WANotifier if opted out).
   - Applicable external provider follow-ups logged with honest statuses (Procedure 8).
   - Zero Lead PII pasted into `privacy_audit_events.details` or `privacy_requests.notes_sanitized`.
2. **Independent recovery record limitation:** Maintain a restricted owner log outside NeonDB, recognising that non-identifying request references alone may be insufficient to reconcile historical backup restores (see Procedure 9). Any future recovery record holding identifying data must be encrypted, access-restricted, minimised, and governed by an approved retention policy; the independent recovery ledger is **not yet implemented or verified**.
3. **Send completion reply** to the verified requester email stating clearly:
   - What was completed (access copy sent, fields corrected, consent withdrawn, eligible live records erased).
   - What was retained and why (e.g., minimum active `STOP` suppression key, compliance hold, non-identifying audit record).
   - External provider & device limitations (cannot recall delivered WhatsApp/Telegram messages or automatically scrub third-party providers or historical backups).
   - That they may contact `rajivmehta.forever@gmail.com` with any further concern or escalation.
4. **Update `privacy_requests.status`** (`completed`, `hold_blocked`, or `rejected` with clear documented reason) and `resolved_at = NOW()`.

---

## Production Cutover Prerequisite — Privacy Notice Release Gate

`scripts/check-privacy-notice-release.ts` (`npm run privacy:check-release`) is a **mandatory manual standalone fail-closed gate** (not wired into `vite build` or Render auto-deploy). It must remain unchanged and fail-closed.

**Local Publication-Readiness Status (23 December 2026):**
- Owner granted all **5 final publication approvals** on **23 December 2026** (covering final revised Privacy Notice wording, runbook approval, `rajivmehta.forever@gmail.com` monitoring ownership, authorised technical operator availability, and outbound kill-switch launch posture).
- `PRIVACY_NOTICE_PUBLICATION_STATE` is set to `'approved_for_production'` in `src/pages/PrivacyNotice.tsx`, with policy approval date **23 December 2026** and prepared effective date **23 December 2026** *(if actual publication occurs on another date, update `EFFECTIVE_DATE` before deployment)*.
- **Distinction:** Local publication readiness is **complete** (`npm run privacy:check-release` exits `0`, `ready: true`), but **actual production publication has NOT yet occurred** (pending explicit authorisation to commit, push, merge, and deploy).

**Mandatory Manual Steps Before Actual Production Publication / Cutover:**
1. Confirm `npm run privacy:check-release` exits `0` (`ready: true`, `publicationState: approved_for_production`, zero errors).
2. Confirm `npm run lint`, `npm run build`, and focused browser verification of `/privacy` (draft banner removed, draft headings removed, draft `noindex, nofollow` directive removed, footer reads `Privacy Notice`, approval date `23 December 2026`, effective date `23 December 2026` or corrected to actual publication date).
3. Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED` at `"false"` until mandatory pre-activation WhatsApp backlog inspection, safe suppression verification, and separate owner activation approval are completed.
4. Confirm deployed Render region in Render Dashboard (general cross-border disclosure retained until verified), production secrets, and pre-migration NeonDB snapshot.

---

## Historical Staging Erasure Rehearsal Evidence (Completed — Rollback-Only)

The rollback-only synthetic-data erasure rehearsal ([`server/privacyErasureRehearsal.ts`](../server/privacyErasureRehearsal.ts) / [`scripts/rehearse-privacy-erasure-staging.ts`](../scripts/rehearse-privacy-erasure-staging.ts)), calling the shared operational procedure in [`server/privacyManualErasure.ts`](../server/privacyManualErasure.ts), was **executed and accepted on the historical staging branch** (`ep-cold-math-biqzbepv`, subsequently promoted to production):

| Evidence Field | Accepted Value |
| :--- | :--- |
| Run ID | `d10f98601339` |
| Database Endpoint (Historical Staging) | `ep-cold-math-biqzbepv` *(subsequently promoted to production)* |
| Connection Type | Direct, non-pooled historical staging connection |
| PostgreSQL Version | `18.7` |
| Preflight | Passed |
| Database Quiescence | Verified |
| Scenarios | **16 / 16 passed** |
| Transaction Outcome | **Rolled back successfully** |
| External Calls Made | **`0`** |
| Residual PII Findings | **None reported by the rehearsal** |
| Suppression Deletion Gate | Remained locked (`SUPPRESSION_DELETION_GATE_LOCKED = true`) |
| Render Staging Handling | Temporarily suspended during historical rehearsal, subsequently resumed |
| Production DB Impact | None at time of rehearsal (historical staging run prior to promotion of `ep-cold-math-biqzbepv` to production) |
| Non-Transactional Side Effect | PostgreSQL `SERIAL` sequence gaps may occur (sequences are non-transactional and are not reset) |

> [!WARNING]
> **Scope Boundary of Historical Rehearsal Evidence:** This accepted rehearsal verifies the local PostgreSQL dependency-cleanup, fail-closed safety guards, suppression preservation, and rollback behaviour **on the historical staging branch prior to production promotion**. It does **not** prove complete deletion across external providers (WANotifier, Meta, Telegram DL devices, Webinar.gg, Cal ID, Render logs, NeonDB backups) and does **not** authorise erasing any production records.

### Enforceable Quiescence Procedure (Reference for Any Future Rehearsal or Approved Live Erasure)

> [!CAUTION]
> **Why Env Flags Alone Are NOT Sufficient Quiescence**
> Setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"`, `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`, and omitting `CRON_SECRET` are **necessary** safeguards, but they do **NOT** stop inbound HTTP requests, `/api/lead`, `/api/webhooks/wanotifier`, `/api/webhooks/cal-id`, `/api/webinar-webhook`, or Render auto-wake on free-tier web services.

1. **Pause external schedulers/triggers (if any):** Ensure no external cron service pings `/api/cron/run`.
2. **Suspend the target Render web service:** In **Render Dashboard -> `<service>` -> Settings -> Suspend Service** (prevents inbound HTTP requests, webhooks, and free-tier auto-wake from hitting Node). Verify `/api/health` is unreachable.
3. **Verify zero in-flight webhooks/jobs & zero concurrent DB writers:** Confirm `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED !== "true"` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED !== "true"`, and verify zero active/idle-in-transaction `pg_stat_activity` sessions and zero `processing`/`uncertain_timeout`/`dispatch_started` rows.
4. **Execute strictly via `server/privacyManualErasure.ts`** (or `npm run db:privacy:staging:rehearse` for staging rollback-only rehearsal).
5. **Review JSON report:** Confirm `preflightPassed: true`, `quiescenceVerified: true`, `rolledBack: true` (for rehearsals), `externalCallsMade: 0`, `residualPiiFindings: []`, and `passed: true`.
6. **Resume Render web service** only after completion/rollback confirmation and unsetting any temporary approval flag.

## Deferred Post-Production Items

- **Complete-deletion suppression removal gate:** Deleting active `STOP` suppression records after 90 days of inactivity remains blocked (`SUPPRESSION_DELETION_GATE_LOCKED = true`) pending verified replacement consent and WANotifier provider safeguards. *(No HMAC suppression implementation is planned or required.)*
- **Independent recovery ledger:** Not yet implemented or operationally verified (see Procedure 9).
- **Monthly reporting & rollup tables:** Owner approved restricting dashboard reporting to **calendar-month** and **month-to-date** statistics only (no quarterly, annual, QTD, or YTD reporting). Preserving genuinely non-identifying monthly aggregate statistics independently of deleted lead profiles is deferred post-production.
- **Automated retention/privacy tooling:** Automated deletion scheduler, shared cross-subsystem advisory locks, `/api/admin/privacy/*` APIs, `/admin` Privacy UI, and sanitized backup automation remain deferred post-production.
- **Administrator authentication (hardened single-admin model):** Retained by owner decision (no named admin accounts, RBAC, or step-up authentication). Implemented hardening in `server/auth.ts` & `server.ts`: mandatory `SESSION_SECRET` (`>= 32` non-trivial chars; fail closed in production), `ADMIN_PASSCODE` (`>= 12` non-trivial chars), bounded `trust proxy = 1` on Render, per-IP + global concurrency-safe rate limiting on login & setup (`429` + `Retry-After`), `4h` token TTL, and `POST /api/admin/auth/logout` `jti` revocation. Further live rate-limiting testing is deferred by owner decision. *(Limitation without schema change: rate-limit and revocation maps live in single-instance process memory and reset on restart/redeploy.)*
