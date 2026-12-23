# Crestline Webinar Funnel — Interim MVP Privacy Operations Runbook

**Status:** **DRAFT FOR OWNER REVIEW (Interim MVP Procedure — Not Legal Advice)**  
**Baseline Commit Reviewed:** `9c510860285928674743551e4fdc04cdffd8473a`  
**Responsible Operator:** Rajiv Arvind Mehta  
**Privacy & Grievance Contact:** `rajivmehta.forever@gmail.com`  
**Date:** 23 December 2026  

> [!IMPORTANT]
> **Purpose & Scope**
> - This runbook defines practical interim procedures for launching and operating the **production MVP** responsibly while advanced Privacy Stages **3B–3E** (automated retention UI, keyed HMAC-SHA256 suppression, named admin accounts, step-up auth, coordinated hard-deletion APIs, aggregate rollups, and independent restoration ledger) remain **deferred post-production**.
> - **Do not treat database tables (`privacy_requests`, `privacy_holds`, `privacy_external_followups`, `privacy_audit_events`) as an operational privacy management console.** No `/api/admin/privacy/*` APIs or `/admin` Privacy tab exist today.
> - **Do not execute any SQL deletion queries from this document during staging closure.** SQL actions listed here describe **reference procedures for an authorised technical operator** handling verified real requests after production launch.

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
| 3 | Consent withdrawal & suppression | `[EXISTING]` (Indian WA `STOP`) + `[TECH-OP]` (manual/international) | Plaintext `phone_key`; `normalizePhoneKey()` drops non-Indian 7–15d phones |
| 4 | Access & correction requests | `[EXISTING]` (limited `/admin` read) + `[TECH-OP]` (full export/edit) | `GET /api/admin/leads` caps at 200 rows; no Lead edit endpoint |
| 5 | Retention review | `[TECH-OP]` | `server/privacyRetention.ts` is read-only library code only; no UI/API |
| 6 | Permanent erasure (eligible Lead) | `[TECH-OP]` (with strict preconditions) | No advisory locks, no `privacy_aggregate_rollups`, no one-click UI |
| 6b | Erasing active `STOP` suppression key | `[CANNOT-SAFE]` | Deleting `phone_key` before Stage 3B HMAC destroys opt-out blocking |
| 7 | Compliance holds & exceptions | `[TECH-OP]` | `privacy_holds` table exists; no UI to place/release holds |
| 8 | External processor follow-up | `[TECH-OP]` (manual dashboard/support) | No automated deletion APIs; delivered WA/TG messages non-recallable |
| 9 | Historical backups / snapshots | `[CANNOT-SAFE]` (uncontrolled restore) | No independent restoration ledger; uncontrolled restores prohibited |
| 10 | Completion & audit records | `[TECH-OP]` | `privacy_audit_events` append-only table exists; no Admin UI viewer |

---

## Procedure 1 — Incoming Privacy Requests

**Support:** `[EXISTING]` (email intake) · `[TECH-OP]` (structured logging in `privacy_requests`)

1. **Intake channel:** Direct all requests (access, correction, withdrawal, erasure, grievance) to `rajivmehta.forever@gmail.com`. Do **not** process personal-data disclosures via Downline Leader Telegram chats or casual WhatsApp forwards.
2. **Assign a unique reference ID:** e.g., `PRIV-YYYYMMDD-001`.
3. **Record request metadata (no unnecessary PII copies):** Maintain a restricted private log (owner password-protected sheet/folder or, with `[TECH-OP]`, a row in `privacy_requests` using `request_ref`, `request_type`, `status = 'identity_pending'`, `source = 'email'`, `notes_sanitized` containing **zero** raw phone/email/name).
4. **Acknowledge receipt promptly** by email, citing `request_ref` and confirming that identity verification is required before disclosing, correcting, or deleting personal data. *(Owner must confirm target acknowledgement/resolution SLA in policy decisions.)*
5. **Triage urgent `STOP` / withdrawal requests immediately** — execute Procedure 3 without delaying for full erasure review.
6. **Never indefinitely postpone legitimate privacy requests.** Track every open request with a due date and named owner responsible until closed.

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

### 3B. Manual Withdrawal via Email or Non-Indian Phone (`[TECH-OP]`)
Because `normalizePhoneKey()` currently accepts **Indian 10-digit/prefixed formats only** (returning `''` for non-Indian 7–15 digit numbers accepted by Step 1):
1. Verify requester owns the number or email (Procedure 2).
2. For an **Indian number**, an authorised technical operator verifies/inserts suppression in `whatsapp_opt_outs` (`is_opted_out = TRUE`), `whatsapp_consents` (`opt_in_status = FALSE`, `suppressed = TRUE`, `suppression_reason = 'manual_email_withdrawal'`), updates matching `leads` rows (`whatsapp_opt_out = TRUE`, `whatsapp_suppressed = TRUE`), and cancels pending/retryable `whatsapp_outbound_jobs` for `channel = 'whatsapp'` and `recipient_role IN ('lead', 'inbound_contact')`.
3. For a **non-Indian number**, mark `leads.whatsapp_opt_out = TRUE`, `leads.whatsapp_suppressed = TRUE`, cancel any matching `whatsapp_outbound_jobs` by exact digits, AND manually mark the contact **unsubscribed** in **WANotifier Dashboard**. *(Note clearly in completion log that automatic `normalizePhoneKey()` lookup does not cover non-Indian formats until Stage 3B.)*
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

**Target standard policy (manual review cadence: recommend monthly once live Leads exist):**
- Inactive Leads: **90 days** after `last_meaningful_interaction_at`
- Webinar registrations: **90 days** after `webinar_start_utc`
- Messaging/delivery logs & eligible terminal notification jobs: **90 days**
- Resolved raw webhook payloads: **30 days** after `processed_at`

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

**Support:** `[TECH-OP]` (feasible **with strict preconditions** for eligible records) · **`[CANNOT-SAFE]`** (for deleting an active `STOP` suppression key prior to Stage 3B HMAC)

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

### 6C. Concurrency Precondition (No Shared Advisory Locks Yet)
Because Stage 3C's shared advisory-lock protocol does not exist yet:
1. Verify **zero** in-flight `whatsapp_outbound_jobs` (`status = 'processing'`) and **zero** active `webhook_events` (`dispatchState = 'dispatch_started'`) for the subject.
2. If outbound messaging kill switches are enabled in production, execute the manual transaction during a brief low-traffic window (or pause `/api/cron/run` briefly while running the transaction) so a cron tick cannot claim a job mid-erasure.
3. Verify the target Lead has **no** duplicate sibling `leads` rows sharing the same phone before deleting `whatsapp_referrals` / `whatsapp_consents` / `whatsapp_opt_outs` / `funnel_sessions`.

### 6D. Controlled Manual Erasure Execution Checklist (`[TECH-OP]`)
1. Confirm `identity_verified = TRUE` (Procedure 2) and written owner approval for the exact `request_ref` and `lead_id`.
2. Run pre-check `SELECT` queries confirming: exact rows per table, zero active `privacy_holds`, zero `processing`/`uncertain_timeout`/`dispatch_started` rows, active suppression state, and whether any sibling `leads` rows share the phone or `session_id`.
3. Confirm whether active `STOP` / suppression applies. **If requester also demands deleting the suppression identifier itself**, stop and treat as `[CANNOT-SAFE]` (explain to requester & owner that deleting plaintext `phone_key` prior to Stage 3B HMAC removes opt-out protection and risks unwanted future WhatsApp messages).
4. Execute the table cleanup steps in Section 6A order inside **one single `BEGIN ... COMMIT` transaction** with `SET LOCAL lock_timeout = '5000ms'` and `SET LOCAL statement_timeout = '30000ms'`. Re-verify zero unexpected row counts before `COMMIT` (otherwise `ROLLBACK`).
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

| Provider | What May Be Stored | Required Manual Follow-Up | Honest Limitation |
| :--- | :--- | :--- | :--- |
| **WANotifier** | Phone, name, booking vars, tracked URLs, inbound messages | Search contact in WANotifier dashboard; delete contact/history (or keep **unsubscribed** if active `STOP` must remain blocked on provider side!) | Verify via WANotifier support; document retention of message logs |
| **Meta / WhatsApp** | Phone, template variables, delivered messages | None available to merchant | Delivered messages **cannot** be recalled |
| **Telegram** | DL alerts (`downline_lead_alert`: name/age/city; `crestline_booking_confirmation_dl`: name/mobile/email/event/date/ref) | Only applicable if `TELEGRAM_DL_NOTIFICATIONS_ENABLED` was enabled and alert sent; notify assigned DL manually to delete chat copy/saved contact | Cannot recall or verify deletion on DL personal devices, forwards, or screenshots (`external_deletion_unavailable_or_unverified`) |
| **Webinar.gg** | Name, email, phone, join token, attendance | Remove attendee manually in Webinar.gg dashboard or request support deletion | No deletion API in repository |
| **Cal ID** | Name, email, phone (`notes`), ASL, Ref ID | Delete booking/contact in Cal ID dashboard; also check connected host calendar invites & email inbox | Automated deletion not implemented |
| **Render** | Runtime logs (masked phones/IDs, potential sanitized errors) | No per-Lead log deletion | Expires per Render plan retention (`external_deletion_unavailable_or_unverified`) |
| **NeonDB** | Backups, PITR, historical branches | Document expiry date per NeonDB plan | See Procedure 9 (`external_deletion_unavailable_or_unverified` until expiry) |

*(AiSensy is permanently retired and excluded from all follow-up scope.)*

---

## Procedure 9 — Restricted Handling of Backups

**Support:** **`[CANNOT-SAFE]`** for uncontrolled restores into the live application.

> [!CAUTION]
> **Mandatory Prohibition — Uncontrolled Backup Restoration Forbidden**
> Historical NeonDB backups, PITR snapshots, and old branches **do not** automatically reflect subsequent live erasures or `STOP` withdrawals, and this MVP has **no** independent restoration ledger (`privacy_ledger_outbox`).
>
> **Uncontrolled restoration of any historical backup/snapshot/branch into the live production application is strictly PROHIBITED until Stage 3E's independent restoration ledger and replay safeguards exist.**

**If an emergency disaster recovery restore is unavoidable before Stage 3E:**
1. **Pause everything first:** Keep `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED="false"`, `TELEGRAM_DL_NOTIFICATIONS_ENABLED="false"`, and pause `/api/cron/run` and inbound webhooks (or place app in maintenance mode).
2. **Restrict access:** Limit access to the restored database strictly to the owner and authorised technical operator.
3. **Manual reconciliation before reopening traffic:** Using the retained non-PII `privacy_audit_events` log and restricted external privacy request log (kept **outside** the primary NeonDB instance!), re-apply every post-snapshot `STOP`/withdrawal suppression and every post-snapshot completed erasure before re-enabling traffic or outbound messaging.
4. **Retire stale manual branches/exports:** Delete temporary NeonDB staging/restore branches and local SQL dumps once no longer required for recovery or verification.
5. **Never copy production Lead PII to laptops, shared drives, WhatsApp, or Telegram** for "backup."

---

## Procedure 10 — Privacy Request Completion and Audit Records

**Support:** `[TECH-OP]` (`privacy_audit_events` append-only table + restricted owner log)

1. **Before closing a request, verify:**
   - Identity verification completed (Procedure 2).
   - Required database action completed (or documented exception/hold applied).
   - Suppression status verified (and mirrored in WANotifier if opted out).
   - Applicable external provider follow-ups logged with honest statuses (Procedure 8).
   - Zero Lead PII pasted into `privacy_audit_events.details` or `privacy_requests.notes_sanitized`.
2. **Keep an independent minimal offline/external log outside NeonDB** (e.g., encrypted owner vault record of `request_ref`, request type, completion date, and non-identifying action taken) so post-snapshot emergency recovery (Procedure 9) has an audit reference outside NeonDB.
3. **Send completion reply** to the verified requester email stating clearly:
   - What was completed (access copy sent, fields corrected, consent withdrawn, eligible live records erased).
   - What was retained and why (e.g., minimum active `STOP` suppression key, compliance hold, non-identifying audit record).
   - External provider & device limitations (cannot recall delivered WhatsApp/Telegram messages or automatically scrub third-party providers or historical backups).
   - That they may contact `rajivmehta.forever@gmail.com` with any further concern or escalation.
4. **Update `privacy_requests.status`** (`completed`, `hold_blocked`, or `rejected` with clear documented reason) and `resolved_at = NOW()`.

---

## Production Cutover Prerequisite — Privacy Notice Release Gate

`scripts/check-privacy-notice-release.ts` (`npm run privacy:check-release`) is a **manual standalone fail-closed gate** (not wired into `vite build` or Render auto-deploy). It must remain unchanged and fail-closed.

Before changing `PRIVACY_NOTICE_PUBLICATION_STATE` from `'draft_pending_approval'` to `'approved_for_production'` in `src/pages/PrivacyNotice.tsx`:
1. Owner reviews and formally approves the final wording in `src/pages/PrivacyNotice.tsx` (including resolving all open factual/legal questions listed in the completion report and checklist).
2. Owner confirms `rajivmehta.forever@gmail.com` inbox is actively monitored and assigns response ownership + SLA.
3. Owner confirms an authorised technical operator is available to execute `[TECH-OP]` procedures (Procedures 3B, 4, 5, 6, 7, 8, 10) within committed SLAs.
4. Owner formally approves this interim runbook (`docs/mvp-privacy-operations-runbook.md`), including the prohibition on uncontrolled backup restores.
5. Owner confirms whether `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` and `TELEGRAM_DL_NOTIFICATIONS_ENABLED` remain `"false"` at initial launch (or completes separate outbound messaging readiness checks first).
6. Run `npm run privacy:check-release` and confirm exit code `0` (`ready: true`).
7. Re-run `npm run lint`, `npm run build`, and focused browser verification of `/privacy` (banner removed, `noindex` removed, footer reads `Privacy Notice`).

---

## Post-MVP Deferrals (Stages 3B–3E)

All items below remain **deferred post-production** (not implemented in MVP):
- **Stage 3B:** Canonical international `7–15` digit phone normalization, keyed **HMAC-SHA256** suppression migration + key vault rotation, dual-reactivation Mechanism B (with WANotifier support confirmation), monotonic `consent_decision_at` tie-break, individual named admin accounts (`admin_users`, `admin_sessions`, rate limiting, lockout, step-up auth, mandatory `SESSION_SECRET`), and **Option B consent gate** (disabled until separate DPDP Act 2023 Sec 6(1) + Meta clearance).
- **Stage 3C:** Dependency-aware hard-deletion service, `privacy_aggregate_rollups` + `privacy_rollup_markers`, two-phase preview/confirmation, shared subject advisory-lock protocol, orphan-post-erasure webhook guards, and `/api/admin/privacy/*` APIs.
- **Stage 3D:** `/admin` `Privacy & Data Management` 6-view UI.
- **Stage 3E:** Independent restoration ledger + `privacy_ledger_outbox` + restore replay drill.
