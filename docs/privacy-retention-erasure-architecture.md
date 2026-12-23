# Wellness & Business Briefing — Privacy, Data Retention, Permanent Erasure & Consent Architecture (Stage 2 Historical Record + 23 Dec 2026 Owner Addendum)

**Repository:** `NeelkanthMehta/crestline-webinar-funnel` (`feature/wanotifier-migration`)  
**Public-Facing Brand (Privacy Docs):** Wellness & Business Briefing  
**Business Structure:** Sole proprietorship  
**Responsible Operator / Proprietor:** Rajiv Arvind Mehta  
**Privacy & Grievance Contact:** `rajivmehta.forever@gmail.com`  
**Date:** 22 December 2026 (Owner Decision Addendum: **23 December 2026**)  
**Status:** **MVP PRIVACY FINALISATION & STAGING ERASURE REHEARSAL PREPARED (LOCAL)** *(no live DB connections, no rehearsal execution, no commits, no deployment, no final Privacy Notice publication)*

> [!IMPORTANT]
> **23 December 2026 Owner Decision Addendum (Supersedes Conflicting Earlier Stage 2 Items Below)**
> The following owner-approved decisions govern the MVP and supersede conflicting historical items in Sections 1, 8, 9, 12, and 17 below:
> - **Brand & Operator:** Public-facing brand in privacy material is **Wellness & Business Briefing**, structured as a **sole proprietorship** operated by **Rajiv Arvind Mehta**, who directly manages privacy requests and monitors `rajivmehta.forever@gmail.com`. *(Repo, infrastructure, Render services, messaging templates, and unrelated site elements are not renamed.)*
> - **Indian Mobile Restriction:** New lead registration is restricted to valid **Indian mobile numbers** only (`[6-9]\d{9}` with unambiguous optional `+91`, `91`, `0`, `091`, `0091`). Existing legacy records are untouched; unsupported numbers fail closed and cannot enter automated WhatsApp dispatch or bypass suppression.
> - **90-Day Complete Deletion Target (Supersedes Earlier `OD-2` Long-Term HMAC Suppression Architecture):** Target retention policy is **complete deletion** of eligible lead personal records after 90 days of inactivity — **including historical consent and suppression records** — subject to applicable legal obligations and verified fresh-consent and external provider safeguards. **HMAC-SHA256 suppression is NOT implemented.** Interim `STOP` suppression safeguards remain mandatory until verified replacement safeguards and owner approval exist.
> - **Inactivity Reset Rules:** Genuine lead reentry or meaningful interaction resets the 90-day inactivity period. Automated outbound messages, retries, administrative edits, and background processing must not extend lead retention. Reentry must **not** automatically reverse an existing opt-out.
> - **Reporting Scope:** Dashboard reporting is to be limited to **calendar-month** and **month-to-date** statistics only (no quarterly, annual, QTD, or YTD reporting required). Future aggregate rollup tables preserving genuinely non-identifying monthly stats independently of deleted lead profiles are deferred post-production.
> - **Single Administrator Authentication (Supersedes Earlier `OD-5` Named Admin Accounts for MVP):** Retain the single administrator authentication mechanism. Named administrator accounts, RBAC, and step-up authentication are not implemented.
> - **Backup & Recovery:** Uncontrolled production database restoration is **prohibited**. Isolated recovery, disabled outbound messaging, reconciliation of prior erasure/consent decisions, and explicit owner approval are mandatory.
> - **Staging Erasure Rehearsal:** Prepared locally as a rollback-only synthetic-data script (`scripts/rehearse-privacy-erasure-staging.ts`), **NOT yet executed**.
> - **WANotifier Limitation:** Contact deletion and post-unsubscribe resubscription behaviour remain unverified.
> - **Historical Stage 2 Context Below:** Original `OD-1` through `OD-6` text is preserved below solely for audit traceability.

> [!IMPORTANT]
> **Supersession & Governance Notice**
> - This revision supersedes all earlier Stage 2 architecture recommendations (specifically replacing in-place Lead anonymisation with **permanent hard deletion**, replacing `START`-only reactivation with **dual authorised reactivation**, documenting **Option B mandatory affirmative consent with its compliance gate**, adding **non-identifying aggregate reporting**, **individual named administrator accounts**, **coordinated dispatch/erasure concurrency**, and an **independent restoration ledger**).
> - **Privacy Stage 1 is accepted:** 148/148 automated tests (39 suites), TypeScript validation, production build, and all 8 staging browser acceptance checks passed.
> - **Manual-only enforcement:** Automatic scheduled deletion is **not** authorised. All deletions remain manually initiated by authorised named administrators via the future **Privacy & Data Management** Admin section (zero SQL, NeonDB console, terminal, or VS Code needed).
> - **AiSensy is permanently retired** and excluded from all further investigation, implementation, and migration scope (OD-6 closed).
> - **Not legal advice or compliance certification.** No statutory retention periods are invented. Separate legal counsel review remains the owner's responsibility where applicable.

---

## 1. Closed Owner Decisions (OD-1 through OD-6)

All six owner decisions are **closed** as of 22 December 2026 and are not reopened unless a verified technical or compliance blocker makes an approach infeasible.

| ID | Topic | Closed Decision | Status |
| :--- | :--- | :--- | :--- |
| **OD-1** | **Permanent Deletion** | Permanent **hard deletion** with dependency handling is the default erasure method for eligible Lead records (replacing earlier in-place anonymisation). Preserve active relationship exceptions, statutory/compliance holds, and unresolved disputes. Preserve non-identifying aggregate stats separately — do **not** retain individual Lead rows merely for reporting. | **CLOSED** |
| **OD-2** | **Suppression & Fresh Re-Entry** | Use **keyed HMAC-SHA256** for minimum suppression protection where necessary (technical design delegated). Permanently deleted Leads **must** be able to return as fresh Leads; prior `STOP` is **not** an irreversible lifetime exclusion. Authorised reactivation via explicit inbound keyword OR verified fresh affirmative consent. Deletion alone never reactivates messaging; passive visits never equal consent. No plaintext phone retained solely for suppression post-erasure. | **CLOSED** |
| **OD-3** | **Messaging Logs** | Permanently **delete** eligible messaging and delivery logs after **90 days** (subject to compliance, dispute, and unresolved reconciliation exceptions). Preserve non-personal replay protection and aggregate operational statistics separately. | **CLOSED** |
| **OD-4** | **Legacy Lead Records** | Existing Leads with missing or unreliable `last_meaningful_interaction_at` timestamps require **manual review**. Never invent historical timestamps or auto-classify ambiguous rows as eligible. | **CLOSED** |
| **OD-5** | **Administrator Security** | Implement **individual named administrator accounts** with **step-up authentication** before irreversible privacy operations. Shared passcodes and self-declared operator names are insufficient. | **CLOSED** |
| **OD-6** | **AiSensy** | Owner confirms **no** historical AiSensy exports or manually maintained Lead spreadsheets exist. Permanently retired; excluded from further investigation, implementation, and migration scope. | **CLOSED** |

---

## 2. Approved Data Retention Policy

| Category | Approved Retention Period | Notes & Constraints |
| :--- | :--- | :--- |
| **Inactive Lead information** | **90 days** after last meaningful interaction | Manual deletion trigger only. Routine outbound messages, delivery updates, retries, and admin record edits **never** reset inactivity. |
| **Webinar registration information** | **90 days** after event (`webinar_start_utc`) | Unless required for an active relationship or legitimate exception. Missing event timestamp → `manual_review`. |
| **Messaging & delivery logs** | **90 days** | Permanently deleted once past 90 days unless held for compliance, dispute, or unresolved reconciliation. |
| **Eligible terminal notification jobs** | **90 days** | Terminal jobs only (`accepted`, `dead_letter`, `cancelled`, `suppressed`, `blocked_provider_unavailable`); exclude non-terminal/uncertain jobs. |
| **Raw webhook payloads** | **30 days** after resolution (`processed_at`) | Subject to audit/reconciliation needs; unresolved/fenced rows excluded. Non-PII replay/fence metadata preserved separately. |
| **Consent evidence** | As necessary for compliance & proof | Retain only while needed to demonstrate valid consent or active withdrawal/dispute obligations. |
| **Minimum suppression information** | Only while necessary to honour withdrawal | Keyed HMAC-SHA256 (pseudonymous personal data — **not** anonymous). Not indefinitely retained without documented necessity. |
| **Statutory & compliance records** | As required by applicable law | No statutory durations invented; owner/counsel specifies hold length per obligation. |
| **Unresolved complaints & disputes** | Until resolution + expiry of applicable obligation | Protected by explicit `privacy_holds` record. |

---

## 3. Mandatory Affirmative WhatsApp Consent — Option B & Compliance Gate

### 3.1 Proposed Registration Behaviour (Owner-Preferred Option B — **GATED, NOT IMPLEMENTED**)
- Checkbox remains **unchecked by default** (`false`).
- Lead must deliberately tick the checkbox before proceeding past Step 1.
- `Continue to Training Video` button remains **disabled** until affirmative consent is ticked and all mandatory fields are valid.
- Equivalent **server-side validation** in `POST /api/lead` / `POST /api/leads` rejecting submissions without affirmative consent on the applicable registration path (`400 Bad Request`) — preventing frontend bypass via direct API requests.
- Accessible `Privacy Notice` link stays immediately adjacent (outside `<label>`), opening `/privacy` in a new tab without losing form state or referral attribution.
- New consent version (proposed: `v4-2027-01`) identifying sender (`Rajiv Arvind Mehta` / `Crestline`), channel (WhatsApp), purposes (webinar info, confirmations, reminders, promotional follow-ups), and withdrawal (`STOP`).
- Immediate `STOP` handling and post-registration withdrawal preserved.
- Existing Leads are **never** retrospectively treated as having accepted revised terms; passive visits, referral attribution, or prior deletion never equal consent.

### 3.2 Compliance Assessment (Authoritative Sources Checked 22 December 2026)

| Authority / Standard | Verified Requirement | Assessment of Option B (Mandatory Bundled Consent) | Classification |
| :--- | :--- | :--- | :--- |
| **India DPDP Act, 2023 — Section 6(1)** *(notified DPDP Rules, 2025: Phase 1 Nov 2025, Phase 2 Consent Managers Nov 2026, **Phase 3 core Sections 3–5, 6(1)–(8)&(10), 7–17 effective 13 May 2027**)* | Consent must be **"free, specific, informed, unconditional, and unambiguous with a clear affirmative action."** Notice and consent must be granular per purpose; conditioning access to a core service on unrelated marketing/promotional consent violates "free" and "unconditional," and bundling utility + marketing violates "specific." | **HIGH COMPLIANCE RISK / BLOCKER (effective 13 May 2027):** Making promotional WhatsApp follow-up nudges mandatory to watch the briefing video or register for the webinar, and bundling utility confirmations/reminders with promotional marketing nudges in a single checkbox, conflicts with Section 6(1)'s *free*, *unconditional*, and *specific* standards. | Verified statutory text + staggered effective date; legal application to Crestline's exact business-opportunity funnel requires formal counsel confirmation. |
| **Meta WhatsApp Business Messaging Policy** | Business must hold explicit opt-in from the user clearly naming the business and complying with applicable local privacy laws (including DPDP Act). Policy recommends **separating consent categories** (utility vs marketing). Immediate honouring of `STOP`/opt-out is mandatory; resuming messaging after opt-out requires **explicit fresh opt-in / re-subscription**. Excess blocks/reports trigger quality rating penalties, temporary blocks, or offboarding. | **MODERATE–HIGH RISK:** Meta itself permits website opt-in if compliant with local law, *however* bundling mandatory promotional opt-in risks higher `Block / Report` rates, AND an unauthenticated web form **does not prove ownership of the submitted WhatsApp number** (risking third-party abuse and unsolicited messages). | Verified Meta policy; enforcement severity depends on user block/report rate. |

### 3.3 Implementation Gate Decision
> [!WARNING]
> **Option B MUST NOT be implemented yet.** Do **not** silently replace Option B with a different UX — this gate stays **OPEN** until the owner obtains legal counsel confirmation OR selects a compliant alternative.

**Smallest Compliant Alternative (Presented for Owner Choice Only — Not Substituted):**
1. **Unbundled Step 1 choices:** Separate **(a) Operational/Utility session delivery** (webinar link, booking confirmation, reminders — clearly linked to the user's requested registration, with email remaining available) from **(b) Promotional WhatsApp follow-up nudges** (genuinely optional, unchecked, never blocking registration).
2. **Double opt-in / ownership check on WhatsApp** (e.g., user sends a short pre-filled WhatsApp confirmation or verifies OTP) for any **re-subscription after `STOP`** or disputed number, preventing third-party abuse.

*(Stage 3A database foundation and retention eligibility work does **not** depend on Option B and may proceed once approved.)*

---

## 4. Revised CP-03 Policy — Dual Authorised Reactivation

Previous architecture restricted reactivation after `STOP` solely to inbound `START` keywords. **CP-03 is now revised** to support two authorised mechanisms (implementation pending Stage 3B):

### Mechanism A — Explicit Inbound Reactivation
- Authenticated inbound WANotifier `message.received` webhook containing `START`, `RESTART`, `UNSTOP`, or `SUBSCRIBE`.
- Preserves existing identity verification (sender phone from Meta/WANotifier webhook), consent timestamp/version/source (`inbound_whatsapp_start`), and clears local suppression **only** when event timestamp is **newer** than any recorded `STOP` timestamp (`event_ts > last_opt_out_at`).

### Mechanism B — Verified Fresh Affirmative Web Consent
- Permitted **only** when a user explicitly grants valid fresh affirmative consent via the Lead registration form **and** satisfies verification that they control / are authorised to use the submitted WhatsApp number:
  - **Verification requirement (anti-third-party abuse):** An unauthenticated form POST alone **cannot** lift an active `STOP` suppression for someone else's phone number. Required proof options (owner selects in Stage 3B): **(i)** one-time verification code sent via alternate channel / verified inbound WhatsApp confirmation tap, **or (ii)** user-initiated WhatsApp message containing a short server-issued reactivation token bound to the fresh registration session.
- Records fresh `consent_at`, `consent_source`, `consent_version`, `consent_text`, prior suppression state reference (`prior_opt_out_at`), and provider subscription reconciliation result (`provider_resubscribe_status`).
- **Stale / concurrent event protection:** Every consent transition stores an authoritative monotonic `consent_decision_at` timestamp + sequence/version. Concurrent `STOP` always **wins ties** (`opt_out` breaks ties over `opt_in` at equal timestamps). Older/replayed webhooks (`event_ts <= last_consent_decision_at`) **cannot** override a newer decision.

### Strict Non-Reactivation Rules (Always Blocked)
Suppression is **never** cleared by:
- Visiting the landing page or opening a referral link.
- Recreating a Lead row or submitting a form **without** valid affirmative consent + ownership verification.
- Receiving a provider delivery/read event or replaying an old webhook.
- Deleting historical Lead records.
- `contact.created` / `contact.updated` webhook claiming `"subscribed"` without matching fresh user-initiated consent evidence.

*(Genuine inbound enquiry + 24-hour service window rules for `funnel_link_reply` remain intact, subject to suppression & declined-consent guards per CP-02.)*

---

## 5. Fresh Lead Lifecycle After Permanent Erasure

When an individual whose prior eligible records were permanently deleted returns:
1. **Brand-new lifecycle:** `POST /api/lead` creates a new `leads` row (`new id`, `new session_id`), fresh referral attribution (`ref_id`/`sponsor_id`/`referral_phone`), new `last_meaningful_interaction_at`, new consent evidence, new eligible notification jobs, and new personalised tracking/resume URLs.
2. **Zero resurrection of erased history:** Never recovers deleted PII, never recreates historical bookings, never restarts cancelled/deleted jobs, never reuses historical personalised URLs, and never bypasses active `webhook_events` dispatch fences or `message.received.dedup` anchors.
3. **Aggregate integrity:** New Lead increments historical aggregates **as a new Lead** (`+1`) without double-counting the prior erased Lead (whose count was frozen at erasure time — see Section 8).
4. **Suppression & provider reconciliation check:** On capture, compute `HMAC(canonicalPhone)` and check active suppression ledger (`whatsapp_opt_outs` / `whatsapp_consents`).
   - If suppressed + **no** verified Mechanism A/B reactivation → stay **suppressed** (`opt_in = FALSE`, no nudges).
   - If suppressed + **verified** fresh affirmative consent (Mechanism B) → attempt authorised provider-side re-subscription check/sync; **if provider permission cannot be confirmed, fail closed (`pending_provider_review`) and flag for admin review** — never assume local clearance restores provider permission.

---

## 6. WANotifier & Meta Re-Subscription Requirements

- **Verified from public WANotifier docs (`help.wanotifier.com`):**
  - Contacts have `status` values `"subscribed"` / `"unsubscribed"`.
  - Managed via manual dashboard updates, keyword automations (`STOP` / `RESTART`), and Contacts REST API (`https://app.wanotifier.com/api/v1/contacts`, with `replace` boolean controlling merge vs overwrite).
  - Unsubscribed contacts are automatically skipped in **Bulk Broadcast** notifications.
- **Unverified — MUST confirm with WANotifier support before implementing Mechanism B:**
  1. Does `api/v1/contacts` (`status: "subscribed"`) actually re-subscribe a contact previously marked `"unsubscribed"` via `STOP` keyword or dashboard action?
  2. Does `"unsubscribed"` also block **Transactional / API Notification** webhooks (Crestline's 7 template workflows), or only Bulk Broadcasts?
  3. Does Meta apply any cooldown, rate cap, or `131049` restriction when re-subscribing a previously opted-out/blocked user?
  4. Is there a documented API response field or webhook event confirming provider-side re-subscription succeeded?
  5. What is WANotifier's exact procedure/SLA for permanent contact & message-log deletion?
- **Preserved unchanged architecture:** WANotifier Lead WA exclusively (Option A Messaging API for `funnel_link_reply` + 7 template workflows), 3 private Telegram DL workflows (no WA fallback), fixed `Asia/Kolkata` timezone, Option A dispatch fences, and logical inbound message dedup.

---

## 7. Verified Personal Information Inventory

Verified against [schema.sql](../schema.sql), [server/db.ts](../server/db.ts), [server/leadCapture.ts](../server/leadCapture.ts), [server/notificationJobs.ts](../server/notificationJobs.ts), [server/wanotifierWebhook.ts](../server/wanotifierWebhook.ts), [server/telegram.ts](../server/telegram.ts), [src/lib/funnel.ts](../src/lib/funnel.ts), and 51 audited `console.*` call sites.

| Location | Verified? | Key Columns / Duplicated Lead PII |
| :--- | :--- | :--- |
| `leads` | Verified | `name`, `age`, `age_bracket`, `sex`, `location`, `city_tier`, `phone`, `email`, `referral_phone`, `sponsor_id`, `ref_id`, Cal ID fields (`cal_booking_uid`, `appointment_start_at`, `appointment_join_url`, `booking_event_name`, `booked_at`, `booking_cancelled_at`), `webinar_slot`, `webinar_id`, `attended_at`, `closed_at`, `nudge_anchor_at`, `whatsapp_opt_in*`, `whatsapp_consent_*`, `whatsapp_opt_out*`, `whatsapp_suppressed`. *(No `updated_at` or `last_meaningful_interaction_at`; mixed `TEXT`/`TIMESTAMPTZ`.)* |
| `whatsapp_referrals` | Verified | `phone_key`, `raw_phone`, `ref_id`, `created_at`, `updated_at`. |
| `whatsapp_consents` | Verified | `phone_key`, `raw_phone`, `opt_in_status`, `consent_at`, `consent_source`, `consent_version`, `consent_text`, `opt_out_at`, `suppressed`, `suppression_reason`, `suppressed_at`, `created_at`, `updated_at`. |
| `whatsapp_opt_outs` | Verified | `phone_key`, `raw_phone`, `source`, `reason`, `opted_out_at`, `resubscribed_at`, `is_opted_out`. |
| `whatsapp_outbound_jobs` | Verified | `phone_key`, `destination_phone`, `destination_ref` (DL chat ID), `recipient_name`, `payload` JSONB (**both WA and Telegram DL jobs embed Lead name/age/city/mobile/email/URLs/join tokens!**), `last_error_message`. |
| `whatsapp_message_logs` | Verified | `phone_key`, `destination_ref`, `lead_id`, `webinar_registration_id`, `downline_id`, `provider`, `provider_message_id`, `status`, `error_code`, `error_message`, `sent_ist_date`, `created_at`, `updated_at`. |
| `webhook_events` | Verified | `phone_key`, `ref_id`, `event_type`, `status`, `error_details`, `recovery_payload` JSONB (`phoneKey`, `rawPhone`, `recipientName`, `parsedRefId`, `optAction`, `serviceWindow`, `audit`, `dispatchState`, `dispatchOwner`, `winnerDeliveryId`). Also holds `message.received.dedup` anchors (`delivery_id='msg:<id>'`). |
| `whatsapp_webhook_dedup` | Verified | `dedup_key` (may embed delivery/phone ref), `provider`, `ref_id`, `expires_at`, `created_at`. |
| `webinar_registrations` | Verified | `lead_id`, `session_id`, `webinar_id`, `webinar_title`, `webinar_start_utc`, `webinar_url` (may include join token), `email`, `phone`, `full_name`, `attended`, `watch_duration_seconds`, `status`, `cancelled_at`. |
| `funnel_sessions` | Verified | `session_id`, `utm_*`, `ref_id`, `browser_env`, `browser_group`, `user_agent` (≤400 chars), `created_at`. |
| `telemetry_events` | Verified | `session_id`, `lead_id` (`NO ACTION` FK!), `event_type`, `video_duration_sec`, `time_to_unlock_sec`, `is_scrubber`, `created_at`. |
| `dl_telegram_*` & `downlines` | Verified | Downline Leader data only (**no Lead PII by design**). `dl_telegram_audit_events` protected by append-only trigger `trg_dl_telegram_audit_immutable`. |
| `ad_spend_logs`, `admin_auth`, `app_meta` | Verified | No Lead PII. |
| Browser `sessionStorage` | Verified | `rajivs_forever_funnel_sid`, `rajivs_forever_funnel_url_ctx`, `rajivs_forever_funnel_lead_contact` (`name`, `email`). Cleared on tab close; client-only. |
| Server `console.*` logs | Verified (51 sites) | Masked phones (`***XXXX`), IDs, delivery IDs, sanitized errors; no intentional raw name/email/phone logging. External Render retention applies. |
| NeonDB backups / branches / PITR | External | Full historical snapshots outside live branch SQL control. |
| External SaaS providers | External | See Section 13 (WANotifier, Meta/WhatsApp, Telegram, Webinar.gg, Cal ID, Render, NeonDB, YouTube, Google Fonts, Google Calendar). |

---

## 8. Dependency-Aware Permanent Deletion Plan & Historical Reporting

### 8.1 Table-by-Table Permanent Deletion & Retention Matrix

| Order | Table | Action on Eligible Lead Erasure | Dependencies & Safety Notes |
| :---: | :--- | :--- | :--- |
| 1 | `privacy_aggregate_rollups` *(new)* | **Upsert idempotent aggregate deltas** (guarded by unique erasure ledger key `lead:<id>`!) | Snapshot non-identifying counters *before* deleting rows; guarantees repeated requests never double-count. |
| 2 | `whatsapp_outbound_jobs` | **Cancel** pending/retryable WA & DL Telegram jobs; **block (`409`)** if any `status='processing'`. **Delete** eligible terminal rows >90d; for non-expired terminal rows needed strictly as `job_key` idempotency guard, **scrub** `phone_key=''`, `destination_phone=''`, `recipient_name=''`, `payload='{"redacted":true}'` (then delete after 90d). | Never rely on `ON DELETE SET NULL` — leaves PII orphaned and active jobs runnable! |
| 3 | `whatsapp_message_logs` | **Delete** rows >90d (OD-3). For logs <90d belonging to an erased Lead subject to erasure request: delete unless held for active dispute/reconciliation (in which case scrub `phone_key=''` & `error_message` while hold persists). | FK `job_id` / `lead_id` / `webinar_registration_id` use `ON DELETE SET NULL`. |
| 4 | `whatsapp_referrals` | **Permanent `DELETE`** matching `phone_key` / `phone_hmac`. | No FK constraints. |
| 5 | `webinar_registrations` | **Permanent `DELETE`** eligible rows (`webinar_start_utc` >90d post-event or subject erasure with no hold/active booking). | `UNIQUE(webinar_id, email)` naturally cleared by deletion; unlink/cancel dependent jobs in Step 2 first. |
| 6 | `telemetry_events` | **`UPDATE` `lead_id = NULL`** (or delete if session expired). Keep non-PII milestone counts if `funnel_sessions` retained. | **Fixes `NO ACTION` FK blocker (`23503`)** on `leads(id)`. Stage 3A migration also alters FK to `ON DELETE SET NULL`. |
| 7 | `funnel_sessions` | **Scrub** `user_agent = ''` (or delete if no active Leads/sessions remain and aggregate stats captured). | Logical join on `session_id`; no FK. |
| 8 | `webhook_events` | **Never delete** active fences (`dispatch_started`), `uncertain_manual_review`, or `message.received.dedup` anchors. **Scrub PII** (`phone_key = NULL`, strip `rawPhone`/`recipientName`/`phoneKey` from `recovery_payload`) on resolved rows; **permanently delete** resolved non-dedup raw payloads past retention window once replay TTL expires (separate lightweight non-PII fence tombstone table optional in Stage 3C: `webhook_dedup_tombstones(provider, delivery_id, event_type, expires_at)`). | `UNIQUE(provider, delivery_id)` protects Option A & dedup! |
| 9 | `whatsapp_webhook_dedup` | **Permanent `DELETE`** where `expires_at <= NOW()` (or matching erased phone key once TTL expires). | Primary key `dedup_key`. |
| 10 | `whatsapp_opt_outs` & `whatsapp_consents` | If **actively suppressed**: convert to **HMAC-only minimal suppression** (`phone_hmac`, `hmac_key_version`, `suppressed=TRUE`, `opt_out_at`, `suppression_reason`, **NULL** `raw_phone`, `phone_key`, `consent_text`). If **not suppressed** & no compliance hold/dispute: **permanent `DELETE`**. | Preserves CP-03/CP-05 opt-out protection without plaintext phone retention (OD-2). |
| 11 | `leads` | **Permanent `DELETE`** inside transaction after Steps 1–10 succeed. | Final leaf step after all child PII & `NO ACTION` FK references are resolved! |
| 12 | `privacy_audit_events` *(new)* | **Append** non-PII completion entry (`request_ref`, `admin_user_id`, `action_category`, counts per table, `exceptions`, `outcome`, `external_followups`). | Append-only trigger (no Lead PII). |

### 8.2 Non-Identifying Historical Aggregate Reporting Architecture (OD-1)

To preserve business performance figures **without retaining individual Lead rows**:
- **New table `privacy_aggregate_rollups`:** Keyed by coarse reporting bucket — e.g. `(period_month, utm_source, utm_campaign, utm_content, downline_id, age_bracket, city_tier, sex)` — storing **integer counters only**:
  - `erased_leads_count`, `erased_bookings_count`, `erased_attended_count`, `erased_closed_count`, `erased_webinar_registrations_count`, `erased_webinar_attended_count`.
- **Idempotency guard:** Separate minimal `privacy_rollup_markers(marker_key PRIMARY KEY)` storing e.g. `sha256` or opaque `lead_erasure:<lead_id>` **only inside the rollup transaction** (no name, phone, email, exact age, free-text city, or precise timestamp!) so re-running an erasure request or concurrent retry **never** double-counts. *(No reverse link to PII once `leads` row is deleted.)*
- **Dashboard calculation:** `analytics.ts` (future Stage 3C update — **not** modified in Stage 2) sums **live retained Lead counts + `privacy_aggregate_rollups`**, clearly distinguishing `Historical Total` vs `Currently Retained Records`.
- **Small-cohort re-identification control:** Drop exact `age` and free-text `location` (`top_cities` reflects **retained** Leads only, or buckets with count `< 5` grouped as `'Other'`).
- **Fresh Lead re-entry:** A newly submitted Lead creates a fresh live row and counts as `+1` live; it is never merged with rolled-up counts.
- **`downlines.leads_assigned_count`:** Stays consistent with `live_assigned_leads + erased_leads_count`.

---

## 9. Final Keyed HMAC-SHA256 Suppression Architecture (OD-2)

- **Classification:** Treat HMAC suppression identifiers as **pseudonymous personal information** (NOT anonymous data). Retain only while necessary to honour withdrawal instructions; retire/delete when necessity ends or upon authorised reactivation.
- **Canonical international phone normalisation (fixing `normalizePhoneKey()` gap):**
  - Existing `normalizePhoneKey()` ([server/db.ts:573-596](../server/db.ts#L573-L596)) accepts Indian 10-digit formats only and returns `''` for non-Indian `7–15` digit phones accepted by Step 1 validation.
  - New Stage 3B helper `normalizeCanonicalPhoneE164Digits(raw)` normalizes Indian formats (`10d`, `0+10d`, `91+10d`, `091+10d`, `0091+10d` → `91XXXXXXXXXX`) **and** valid international E.164 digit strings (`7–15` digits, stripping leading `00` / `+` / formatting). Unparseable numbers fail closed (`manual_review`).
- **HMAC construction:** `HMAC-SHA256(key_vN, "crestline:wa-suppression:v1:" + canonical_e164_digits)` encoded lowercase hex, stored alongside `hmac_key_version` (e.g., `'v1'`).
  - **Unsalted hashing (plain SHA-256) is prohibited.**
- **Compatibility & migration (zero loss of `STOP` protection):**
  1. Add nullable `phone_hmac`, `hmac_key_version`, `consent_decision_at`, `prior_opt_out_at` columns to `whatsapp_opt_outs` and `whatsapp_consents`.
  2. Backfill `phone_hmac` for all existing active suppression rows from `phone_key` (with legacy Indian `91+10d` normalization).
  3. Dual-write / dual-match during transition; validate 100% parity before clearing `raw_phone` / plaintext `phone_key` on **erased** suppression rows.
- **Key generation, storage, backup & rotation:**
  - Generate 256-bit cryptographically random key (`crypto.randomBytes(32)`) **in Stage 3B** (NOT in Stage 2 — no env vars or real keys created now).
  - Store in Render secret env (`SUPPRESSION_HMAC_KEY_V1` + `SUPPRESSION_HMAC_ACTIVE_VERSION`, never in Git or DB).
  - Maintain **independent encrypted backup** of every active/historical key version in owner's password manager / secret vault **outside NeonDB**.
  - **Rotation:** Add `V2`, set active write version to `V2`, keep `V1` **read-only for matching** against erased suppression rows that have no plaintext to re-key.
  - **Fail-closed:** If the active or referenced `hmac_key_version` secret is missing or invalid, **block outbound sends** and halt erasure/reactivation until restored — never bypass suppression!
- **Deletion of plaintext:** Once an erased Lead's suppression row carries a verified `phone_hmac` + `hmac_key_version`, set `raw_phone = NULL` and replace/null plaintext `phone_key` (PK refactored to `suppression_id` UUID/SERIAL or `phone_hmac` unique key so plaintext `phone_key` is never required).
- **Authorised reactivation & retirement:** On valid Mechanism A/B reactivation (with newer `consent_decision_at`), mark `is_opted_out = FALSE` / `suppressed = FALSE`, record minimal reactivation decision metadata, and schedule suppression identifier cleanup per policy when no longer needed.

---

## 10. Retention Eligibility Architecture

### 10.1 Missing `last_meaningful_interaction_at` (Stage 3A Fix)
- Add `leads.last_meaningful_interaction_at TIMESTAMPTZ DEFAULT NULL` and `leads.relationship_active BOOLEAN NOT NULL DEFAULT FALSE`.
- **May update `last_meaningful_interaction_at`:** fresh Step 1 submission (`POST /api/lead`), video start / unlock (`video_start`, `cta_unlock`), booking creation/reschedule (Cal ID / Webinar.gg), confirmed webinar attendance (`attended = true`), authenticated user-initiated inbound WhatsApp enquiry / keyword (`message.received`).
- **MUST NEVER update it:** outbound nudges, morning/final reminders, retries, provider delivery/status updates, `contact.updated` metadata syncs, admin views/edits.
- **Legacy Leads (`last_meaningful_interaction_at IS NULL` or unparseable `TEXT` timestamps):** Routed strictly to **`manual_review`** (OD-4). Never fabricate historical dates.

### 10.2 Eligibility Calculation Summary
- `Inactive Leads`: `last_meaningful_interaction_at < NOW() - INTERVAL '90 days'` AND `relationship_active = FALSE` AND no active/future booking AND no active `privacy_holds` AND no non-terminal `whatsapp_outbound_jobs`.
- `Webinar Registrations`: `webinar_start_utc < NOW() - INTERVAL '90 days'` AND no active relationship/hold/unresolved job (`webinar_start_utc IS NULL` → `manual_review`).
- `Messaging Logs & Terminal Jobs`: `COALESCE(reconciled_at, updated_at, created_at) < NOW() - INTERVAL '90 days'` AND terminal status AND no hold/dispute.
- `Raw Webhook Payloads`: `processed_at < NOW() - INTERVAL '30 days'` AND `status IN ('processed')` AND `dispatchState NOT IN ('dispatch_started','uncertain_manual_review')` AND no hold.
- `Consent Evidence & Minimum Suppression`: Retained only while compliance proof or active withdrawal exists; reviewed manually (no auto-expiry).

---

## 11. Coordinated Dispatch & Erasure Concurrency Protocol

An advisory lock held *only* by the erasure handler is insufficient because cron, retry workers, and webhooks run independently. **All writers must share one lock hierarchy and state-check protocol.**

### 11.1 Shared Lock Key & Deadlock-Free Ordering
Derive a deterministic 64-bit PostgreSQL transaction lock key from `canonical_subject_key` (`pg_advisory_xact_lock(hashtext('privacy_subj:' || key))`).
**Strict lock order across ALL code paths (prevents deadlocks):**
1. Subject advisory lock(s) sorted lexicographically by `key`
2. `leads` row (`FOR UPDATE`)
3. `webinar_registrations` row(s) (`FOR UPDATE`)
4. `whatsapp_outbound_jobs` row(s) (`ORDER BY id ASC FOR UPDATE`)
5. `webhook_events` row(s) (`ORDER BY id ASC FOR UPDATE`)
6. `whatsapp_opt_outs` / `whatsapp_consents` (`FOR UPDATE`)
7. `privacy_aggregate_rollups` / `privacy_audit_events`

### 11.2 Protocol Participation by Subsystem

| Subsystem | Required Check / Coordination |
| :--- | :--- |
| **Phase A — Read-Only Preview** | Generates server-signed preview token (`5–10 min` TTL) binding `admin_user_id`, `request_ref`, exact row IDs, row `updated_at`/`xmax`/state hash, holds, and planned external follow-ups. |
| **Phase B — Confirmed Erasure** | Checks step-up auth + `admin_user_id` match + preview token validity + no active holds + acquires shared locks in order. Aborts **`409 Conflict`** if ANY job is `processing`, ANY `webhook_events` row is `dispatch_started`, OR row hash changed (stale preview). Executes deletion order (Section 8.1), writes audit + independent ledger outbox record, commits. |
| **WA & DL Telegram Schedulers / Retry Workers (`cronJobs`, `notificationJobs`)** | Immediately before promoting a job from `pending`/`failed_retryable` → `processing`, acquire subject advisory lock briefly (`TRY` or short lock), re-verify target `lead_id` still exists, not erased/held, and current suppression/consent allows send. Release DB lock **before** making external HTTP call! |
| **Option A Session Reply Dispatch (`wanotifierWebhook`, `wanotifierMessaging`)** | Under subject lock before setting `dispatchState='dispatch_started'`, verify suppression + active service window + no active erasure lock. Once HTTP request begins, erasure sees `dispatch_started` and **fails closed (`409`)**. |
| **Inbound Webhooks (`STOP`, `START`, `message.received`, `contact.updated`)** | Acquire subject lock; enforce monotonic `consent_decision_at` (`STOP` wins ties!). Stale/replayed events (`event_ts <= last_consent_decision_at`) or events matching `message.received.dedup` **cannot** recreate erased Lead PII or flip newer consent. |
| **Booking / Attendance Webhooks (`cal-id`, `webinar-webhook`)** | If matching Lead no longer exists (permanently erased), **do not** auto-recreate Lead from stale webhook payload! Log non-PII `orphan_post_erasure` count and return `200 ok`. |
| **Concurrent Registration (`POST /api/lead`)** | Acquires subject lock during insert + consent resolution; sees latest HMAC suppression state atomically (no race with concurrent `STOP` or erasure). |
| **In-flight HTTP Calls** | Already-dispatched upstream messages **cannot be recalled**. Erasure blocks only while local state is `processing`/`dispatch_started`. |

---

## 12. Individual Named Administrator Authentication Architecture (OD-5)

### 12.1 Gaps in Existing `server/auth.ts`
- Single shared `ADMIN_PASSCODE` / single `admin_auth` row (`id=1`) — no individual accountability.
- Ephemeral `crypto.randomBytes(32)` signing-key fallback when `SESSION_SECRET` is unset.
- `12h` Bearer token TTL with no server-side revocation, no rate limiting, no step-up verification for destructive privacy operations.

### 12.2 Target Individual Admin Design (Stage 3B — Not Implemented Now)
- **New table `admin_users`:** `id`, `email` UNIQUE, `display_name`, `password_hash` (`scryptSync` per-user salt), `role` (`'owner'` | `'privacy_operator'` | `'viewer'`), `is_active`, `must_change_password`, `failed_login_count`, `locked_until`, `created_at`, `deactivated_at`.
- **New table `admin_sessions`:** `id` (token jti), `admin_user_id` FK, `expires_at` (shorter TTL, e.g., `2–4h` idle / `8h` absolute), `revoked_at`, `last_seen_at`, `created_at` — enables instant **session revocation** and **account deactivation**.
- **Mandatory `SESSION_SECRET`:** Fail closed at startup in production (no ephemeral random fallback).
- **Initial owner provisioning:** One-time CLI/bootstrap flow or setup route requiring a server-supplied bootstrap token — **zero default or hardcoded passwords**.
- **Rate limiting / lockout:** Per-account + per-IP throttling on login and step-up checks (exponential backoff + temporary lockout).
- **Step-up authentication for irreversible erasure:** Dedicated re-verification of **that authenticated admin's own password** (+ optional TOTP MFA in future) issuing a single-use `5–10 min` privacy action token bound to `(admin_user_id, preview_token_hash, request_ref)`.
- **Audit attribution:** Always derived from `req.adminUser.id` / `email` — **never** from a self-declared form field!
- **Safe migration path:** Keep existing `ADMIN_PASSCODE` read-only login ONLY for legacy dashboard access during transition if desired, while **explicitly forbidding** shared credentials on `/api/admin/privacy/*` destructive endpoints. Retire shared login once named accounts are provisioned.

---

## 13. Admin Privacy & Data Management Interface (Non-Technical UI)

New protected `/admin` tab (`privacy`) using `STYLE.md` (`0px` corners, flat elevation, WCAG AA+ contrast), **six views**:
- **A. Retention Review:** Paginated queue by category (`Inactive Leads 90d+`, `Past Webinars 90d+`, `Logs 90d+`, `Resolved Webhooks 30d+`, `Manual Review — Missing/Ambiguous Timestamp`). Shows eligibility reason, authoritative date, active exceptions/holds, and individual `Review` button (**no bulk delete**).
- **B. Privacy Requests:** Search by mobile/email/request ref; create/update request type, `identity_verified` gate, request status, and linked holds.
- **C. Erasure Preview:** Plain-English 6-box breakdown — permanently deleted rows, scrubbed payloads, retained minimums (suppression/dedup/holds), pending WA & DL Telegram jobs to cancel, aggregate stats preserved, and external provider follow-ups.
- **D. Manual Confirmation:** High-contrast irreversible warning, explicit typed phrase (`DELETE LEAD <ID>`), authenticated admin step-up password input, bound short-lived preview token; disabled on holds or in-flight dispatch.
- **E. Privacy Audit History:** Request ref, authenticated admin identity, IST date/time, action category, table counts, outcome, exceptions, external follow-up status (**zero Lead PII copied**).
- **F. Fresh Lead Re-Entry & Consent Status:** Shows clearly in operational views (without revealing erased historical PII): `Current Consent State`, `Active Suppression`, `Authorised Reactivation`, `Provider Subscription Status` (`synced` / `pending_provider_review` / `unsubscribed`), and `Fresh Lifecycle` indicator (no reference to deleted identity).

---

## 14. External Service Providers & Manual Follow-Up Tracking

| Provider | Lead Info Transmitted | Crestline Control? | Verified Deletion API? | Required Manual Action / Critical Limitation |
| :--- | :--- | :--- | :--- | :--- |
| **WANotifier** | Phone, name, booking/event data, tracked URLs, inbound messages | External SaaS | **None in repo** | Manual dashboard contact deletion/suppression & log review (or WANotifier support). Confirm `status` behavior (Section 6). |
| **Meta / WhatsApp** | Phone, template vars, message content, metadata | External platform | None | Delivered WhatsApp messages **cannot** be recalled; governed by Meta terms & user device history. |
| **Telegram** | **DL alerts:** name, age, city (`downline_lead_alert`); name, mobile, email, event, date/time, ref (`crestline_booking_confirmation_dl`). *(Reminder `crestline_reminder_final_dl`: no Lead PII.)* | External + **DL personal devices** | **None in repo** | **Critical limitation:** Messages already delivered to Downline Leaders (and any forwards, screenshots, or saved contacts on personal devices) **cannot** be recalled automatically. Trigger manual DL follow-up notice. |
| **Webinar.gg** | Name, email, phone, webinar ID, join token, attendance | External SaaS | **None in repo** | Manual attendee removal in Webinar.gg dashboard / support. |
| **Cal ID** | Name, email, phone (**in `notes`!**), `ASL`, `Ref` ID | External SaaS | **None in repo** | Manual booking/contact deletion in Cal ID **and** check connected host calendar invites & email notifications. |
| **Render** | Runtime stdout/stderr logs (masked phones/IDs, potential `err.message`) | Partial (plan-managed) | No per-Lead delete | Expires per Render plan log retention; maintain PII-free logging. |
| **NeonDB** | Full relational DB + PITR/snapshots/branches | Live branch only | SQL on live branch only | Historical backups/branches retain erased data until expiry/manual branch deletion. |
| **YouTube / Google Fonts / Google Calendar** | Browser/IP headers (YouTube/Fonts); event details + name + join URL on user click (Calendar) | External | None | Governed by Google policies / user's own calendar. |

**External Follow-Up Status Model (`privacy_external_followups`):** Strictly distinguishes:
`local_erasure_completed` → `external_deletion_requested` → `external_deletion_confirmed` | `external_deletion_unavailable_or_unverified`.
*(Local erasure is **never** presented as confirmed deletion across external providers or personal devices.)*

---

## 15. Independent Restoration Ledger Recommendation (Stage 3E)

Because restoring a NeonDB snapshot/branch rolls back `leads`, `whatsapp_opt_outs`, `whatsapp_consents`, and `privacy_audit_events`, an **independent append-only ledger** outside the primary NeonDB database is required.

- **Simplest secure practical recommendation (no infrastructure provisioned now):** **Dedicated separate encrypted cloud storage/database instance (e.g., separate small NeonDB project in an isolated database/credential scope OR encrypted append-only object file in private object storage)** — **strictly independent** from the primary NeonDB restore target — paired with periodic offline encrypted export to the owner's secure vault.
- **Minimum ledger entry fields (no plaintext PII):** `event_seq` (monotonic), `ledger_event_id` (UUID), `event_type` (`erasure_completed` | `suppression_set` | `reactivation_authorised` | `consent_withdrawn`), `subject_hmac` + `hmac_key_version` (or `erased_lead_id` for permanent deletion replay), `effective_at` (authoritative timestamp), `request_ref`, `admin_user_id`.
- **Consistency & partial-failure handling (Transactional Outbox Pattern):** Write `privacy_ledger_outbox` inside the primary DB transaction → immediately push idempotently to the independent ledger (`event_id` dedup). Alert loudly in Admin if outbox remains unsynced; block closing a privacy request until ledger confirms receipt (`2xx`/durable ACK).
- **Restore replay invariants:**
  1. Keep outbound traffic, webhooks, and `/api/cron/run` **paused** after restore.
  2. Verify all needed historical `SUPPRESSION_HMAC_KEY_Vx` versions are loaded.
  3. Replay ledger events chronologically (`effective_at` ASC, `event_seq` ASC) **idempotently**:
     - Newer `reactivation_authorised` beats older `suppression_set` (does **not** reinstate stale `STOP`!).
     - Newer `suppression_set` / `consent_withdrawn` beats older consent (does **not** reinstate withdrawn consent!).
     - All `erasure_completed` entries permanently delete matching restored rows (`leads` / dependent PII) so erased records never re-enter operational use!
  4. Verify zero pending jobs target erased/suppressed subjects → resume traffic & cron only after signed checklist verification.
- **Infrastructure decision needing owner approval before Stage 3E:** Choose between **(a)** separate isolated NeonDB project vs **(b)** private encrypted S3-compatible bucket / object store (plus alert channel for unsynced outbox items).

---

## 16. Proposed Revised Privacy Notice & Consent Wording (Draft — NOT Published)

> **Status:** Draft for owner & legal review only. Live [PrivacyNotice.tsx](../src/pages/PrivacyNotice.tsx) and [ProspectFunnel.tsx](../src/pages/ProspectFunnel.tsx) are **not** modified in Stage 2.

### 16.1 Key Revisions Required to `/privacy` (Once Stage 3 & Compliance Gate Complete)
- **Section 4 (WhatsApp communications):** Reflect final approved consent design (unbundled vs compliance-cleared Option B), explain both withdrawal (`STOP`) and authorised reactivation (explicit inbound keyword OR verified fresh affirmative consent after returning/re-registering), and state that passive visits/deletion never count as consent.
- **Section 5 (Information sharing & service providers):** Add clear limitation that local erasure cannot automatically delete copies held by external messaging/scheduling/webinar providers or messages already delivered to referral partners' devices.
- **Section 6 (Data retention):** Update to state **permanent deletion** of eligible inactive Lead records (90 days post-last meaningful interaction), webinar registrations (90 days post-event), messaging/delivery logs and eligible terminal jobs (90 days), and raw webhook payloads (30 days post-resolution) — triggered manually by authorised administrators (no automatic deletion claimed), alongside minimum keyed-HMAC suppression retention only while necessary to honour withdrawals, and non-identifying aggregate statistics.
- **Section 7 (Your privacy choices and rights):** Clarify fresh Lead re-entry after permanent deletion and note minimum pseudonymous suppression retention where an opt-out remains active.

### 16.2 Draft Revised Consent Text (Version `v4-2027-01` — Subject to Compliance Gate)
- **If Option B is legally cleared:**
  > *"I consent to Rajiv Arvind Mehta (Crestline) sending me WhatsApp messages at the number I provided with webinar access details, booking confirmations, session reminders (morning reminders ahead of the session and a final 60-minute reminder), and up to 3 promotional follow-up messages if I have not booked yet. I understand I can withdraw this consent anytime by replying STOP, and that returning or re-submitting later requires fresh affirmative consent and verification."*
- **Recommended Compliant Alternative (Unbundled — zero DPDP Sec 6(1) / Meta bundling conflict):**
  - *Checkbox 1 (Operational/Requested Session Updates):* *"Send my requested webinar access link, booking confirmation, and session reminders to this WhatsApp number. I can reply STOP anytime."*
  - *Checkbox 2 (Optional Promotional Follow-Ups — unchecked, never blocking registration):* *"Yes, also send me up to 3 optional WhatsApp follow-up messages about this business opportunity if I have not booked yet. I can reply STOP anytime."*

---

## 17. Repository-Wide Future Change Inventory

### 17.1 Active Source Code & Tests Requiring Future Updates (Not Modified in Stage 2)

| File | Current Conflicting Assumption | Required Future Change (Stage) |
| :--- | :--- | :--- |
| [src/pages/ProspectFunnel.tsx](../src/pages/ProspectFunnel.tsx) | Optional checkbox (`(Optional)`); `Continue` enabled when unchecked. | Option B (gated) or unbundled choices + link retained (3B, **gated**). |
| [src/lib/funnel.ts](../src/lib/funnel.ts) | `WHATSAPP_CONSENT_VERSION = 'v3-2026-12'`, single wording. | Update consent constants post-compliance gate (3B). |
| [src/pages/PrivacyNotice.tsx](../src/pages/PrivacyNotice.tsx) | Current Stage 1 wording (no permanent deletion/dual reactivation/external limits). | Apply owner-approved revised wording (3D/post-gate). |
| [src/pages/AdminDashboard.tsx](../src/pages/AdminDashboard.tsx) | Shared passcode login; no `privacy` tab. | Named admin login + step-up UI + `Privacy & Data Management` tab (3B/3D). |
| [src/App.tsx](../src/App.tsx) | Single `adminToken` string. | Support named admin user state & revocation handling (3B). |
| [schema.sql](../schema.sql) & [server/db.ts](../server/db.ts) | No `last_meaningful_interaction_at`; `telemetry_events.lead_id` `NO ACTION`; plaintext `phone_key` PK on suppression tables; Indian-only `normalizePhoneKey()`; `recordLeadConsentAtCapture()` unconditionally preserves prior opt-out on web submit (`preservedPriorOptOut`); `clearWhatsAppOptOut()` called only by inbound keyword. | Additive schema (`leads`, `privacy_*`, `admin_users`, `admin_sessions`, `privacy_aggregate_rollups`, `privacy_ledger_outbox`), FK `ON DELETE SET NULL`, canonical international phone normalization, HMAC suppression, Mechanism B verified reactivation, monotonic `consent_decision_at` (3A/3B/3C). |
| [server/auth.ts](../server/auth.ts) | Shared `ADMIN_PASSCODE` / `admin_auth` row `id=1`; ephemeral signing fallback. | Named accounts, `admin_sessions`, revocation, rate limiting, step-up auth, mandatory `SESSION_SECRET` (3B). |
| [server/leadCapture.ts](../server/leadCapture.ts) | Allows omitted/false `whatsapp_opt_in`; skips nudges when suppressed; no `last_meaningful_interaction_at`; no Mechanism B ownership verification. | Set `last_meaningful_interaction_at` (3A); enforce consent gate (3B, **gated**); coordinated subject lock & Mechanism B reconciliation (3B/3C). |
| [server/wanotifierWebhook.ts](../server/wanotifierWebhook.ts) | `START` calls `clearWhatsAppOptOut()` without monotonic tie-break; no subject lock. | Update `last_meaningful_interaction_at` on genuine inbound (3A); monotonic `consent_decision_at` + shared subject lock (3B/3C). |
| [server/notificationJobs.ts](../server/notificationJobs.ts), [server/cronJobs.ts](../server/cronJobs.ts), [server/notificationScheduler.ts](../server/notificationScheduler.ts) | No shared privacy subject lock before claim/dispatch. | Shared lock + existence/suppression re-check before claiming jobs (3C). |
| [server/webinar.ts](../server/webinar.ts) & [server.ts](../server.ts) | No `last_meaningful_interaction_at`; stale booking webhook may expect Lead row; no `/api/admin/privacy/*`. | Meaningful interaction updates (3A); orphan-post-erasure guard (3C); mount `/api/admin/privacy/*` (3C). |
| [server/analytics.ts](../server/analytics.ts) | Sums live `leads` only; `lead.location.trim()` non-null assumption. | Sum live + `privacy_aggregate_rollups`; null-safe `location` (3C). |
| [server/__tests__/privacy-notice-ui.test.ts](../server/__tests__/privacy-notice-ui.test.ts) | Asserts Stage 1 wording & optional checkbox. | Update after compliance gate & wording approval (3B/4). |
| [server/__tests__/consent-compliance.test.ts](../server/__tests__/consent-compliance.test.ts) | Tests `allows unchecked leads` (line 485), `preservedPriorOptOut` (line 677), AiSensy reconciliation (line 871). | Update consent & Mechanism B expectations (3B/4); exclude AiSensy test expansion. |
| [server/__tests__/whatsapp-consent-db.test.ts](../server/__tests__/whatsapp-consent-db.test.ts) | Plaintext `phone_key` / `START`-only assumptions. | Add HMAC + international normalization + dual-reactivation tests (3B/4). |
| [server/__tests__/wanotifier-webhook.test.ts](../server/__tests__/wanotifier-webhook.test.ts) & [server/__tests__/wanotifier-regression-e2e.test.ts](../server/__tests__/wanotifier-regression-e2e.test.ts) | Old CP-03 / no erasure concurrency tests. | Add monotonic `STOP`/reactivation, replay-after-deletion & dispatch-race tests (3C/4). |

### 17.2 Documentation (Active vs Historical)
- **Active docs updated in Stage 2:** [privacy-retention-erasure-architecture.md](./privacy-retention-erasure-architecture.md), [whatsapp-consent-policy-review.md](./whatsapp-consent-policy-review.md), [wanotifier-production-checklist.md](./wanotifier-production-checklist.md), [whatsapp-messaging-specification.md](./whatsapp-messaging-specification.md).
- **Historical docs (preserve as audit records; do NOT rewrite past decisions):** `docs/wanotifier-migration-audit.md`, `docs/wanotifier-rollback.md`, `docs/wanotifier-test-report.md`, `docs/wanotifier-template-migration.md`, `docs/telegram-phase3-stage3-runbook.md`. *(Update only active runbooks when Stage 3E completes.)*

---

## 18. Sequential Stage 3 Implementation Plan

- **Stage 3A — Database Foundation & Retention Eligibility (*IMPLEMENTED LOCALLY — AWAITING STAGING MIGRATION APPROVAL*):**
  - **Shared DDL single source of truth:** [`server/privacyMigration.ts`](../server/privacyMigration.ts), mirrored in [`schema.sql`](../schema.sql) (canonical complete schema). **Stage 3A.2 removes ALL implicit Privacy Stage 3A DDL from `server/db.ts` (`initDb()`)** — `initDb()` now sets transaction-local `lock_timeout = '5000ms'` and `statement_timeout = '30000ms'` for base/messaging/Telegram initialization only (no global DB config change; bounds lock waits and statement runtime on unrelated startup initialization).
  - **Fail-closed startup readiness check ([`server/privacySchemaCheck.ts`](../server/privacySchemaCheck.ts)):** `server.ts` calls `await verifyPrivacyStage3AReadiness()` **before** `initDb()` and `app.listen()`. Runs inside `BEGIN READ ONLY` with `lock_timeout = '3000ms'` and `statement_timeout = '5000ms'`, verifies all 4 privacy tables, both `leads` columns (type, nullability, default), all 15 index definitions, 6 FK delete actions (`telemetry_events.lead_id` `ON DELETE SET NULL`, `privacy_external_followups.privacy_request_id` `ON DELETE RESTRICT`, etc.), `chk_privacy_holds_release_state` definition, `prevent_privacy_audit_mutation()` definition, and enabled `trg_privacy_audit_immutable` trigger (`tgtype` + bound function). Zero env-var bypass; halts startup safely without running DDL if missing/incompatible.
  - **Fresh database initialization procedure:** Either load the full canonical schema explicitly (`psql "$DATABASE_URL" -f schema.sql`), **OR** run `npm run db:init` (base tables) followed by explicit `npm run db:migrate:privacy3a` (approved non-staging DB) or the staging runner below, before starting the server.
  - **Isolated staging migration & integrity runners ([`server/privacyStagingRunner.ts`](../server/privacyStagingRunner.ts), [`server/privacyStagingIntegrity.ts`](../server/privacyStagingIntegrity.ts), [`scripts/validate-privacy-staging.ts`](../scripts/validate-privacy-staging.ts), [`scripts/test-privacy-staging-integrity.ts`](../scripts/test-privacy-staging-integrity.ts)):**
    - Explicit `STAGING_DATABASE_URL` required (no fallback to `DATABASE_URL`), TLS verification enforced (`sslmode=disable`/`no-verify` rejected), and direct non-pooler Neon endpoint required.
    - Explicit staging target identification via `EXPECTED_STAGING_ENDPOINT_ID` (no temporary staging endpoint hardcoded in source).
    - Independent production endpoint rejection via `PRODUCTION_DATABASE_ENDPOINT_ID` (rejects known production endpoint even if local `DATABASE_URL` is misconfigured), plus secondary exact URL / hostname / endpoint ID checks against `DATABASE_URL`.
    - `--mode=migrate` requires exact `ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION=true`, runs in `BEGIN ... COMMIT` with `SET LOCAL lock_timeout = '5000ms'` and `SET LOCAL statement_timeout = '30000ms'`, verifies schema inside the tx before `COMMIT`, and rolls back atomically on failure.
    - Rollback-only behavioral integrity runner (`npm run db:privacy:staging:integrity`) requires exact `ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS=true`, uses isolated synthetic fixtures and `SAVEPOINT`s, tests audit `DELETE`/`UPDATE`/FK-null-while-parent-exists rejections, `telemetry_events` preservation + `audit` FK nullification on parent lead delete, `privacy_external_followups` `ON DELETE RESTRICT`, and `chk_privacy_holds_release_state`, and executes unconditional final `ROLLBACK`.
    - **Observed PostgreSQL `RESTRICT` SQLSTATE correction (`external_followup_restrict_delete`):** On the first live staging run against Neon PostgreSQL 18.7, 9/10 checks passed and the transaction rolled back cleanly; the sole failure was a runner expectation mismatch where PostgreSQL correctly blocked the prohibited `DELETE FROM privacy_requests` with SQLSTATE `23001` (`restrict_violation`) on `privacy_external_followups_privacy_request_id_fkey`, while the runner previously checked only `23503` (`foreign_key_violation`). The runner now accepts `23001` or `23503` **only** when `err.constraint === 'privacy_external_followups_privacy_request_id_fkey'`; arbitrary errors, other/missing constraints, and unexpectedly successful deletes still fail, and `preflight_schema` continues to enforce `confdeltype = 'r'` (`RESTRICT`).
    - **Safe recovery & sequence note:** Any migration or integrity failure rolls back atomically with zero partial schema or fixture state persisted. For the rollback-only integrity suite, synthetic test records are rolled back and existing records remain untouched; however, PostgreSQL `SERIAL` sequence advancement (`leads_id_seq`, `telemetry_events_id_seq`, `privacy_requests_id_seq`, `privacy_holds_id_seq`, `privacy_audit_events_id_seq`) is non-transactional and may leave harmless gaps in generated IDs. Sequences are intentionally never reset.
  - **Mandatory 10-step staging migration & deployment sequence (NOT executed yet):**
    1. Verify target database identity (set `STAGING_DATABASE_URL` [direct non-pooler], `EXPECTED_STAGING_ENDPOINT_ID`, `PRODUCTION_DATABASE_ENDPOINT_ID`, and `DATABASE_URL`).
    2. Execute read-only preflight inspection: `npm run db:privacy:staging:inspect`.
    3. Obtain explicit owner migration approval after reviewing preflight output.
    4. Execute the controlled migration: `$env:ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION="true"; npm run db:privacy:staging:migrate; Remove-Item Env:ALLOW_PRIVACY_STAGE3A_STAGING_MIGRATION`.
    5. Verify the migrated schema: `npm run db:privacy:staging:verify`.
    6. Obtain explicit owner approval for rollback-only behavioral integrity testing.
    7. Execute and review integrity tests: `$env:ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS="true"; npm run db:privacy:staging:integrity; Remove-Item Env:ALLOW_PRIVACY_STAGE3A_STAGING_INTEGRITY_TESTS`.
    8. Obtain deployment approval.
    9. Deploy and verify clean application startup (`verifyPrivacyStage3AReadiness()` passes before `initDb()` and `app.listen()`).
    10. Perform controlled staging smoke tests (`/api/health`, `/`, `/privacy` draft banner + `noindex, nofollow` + footer link, synthetic Lead + `lpv` check).
  - **Additive `leads` columns (no backfill):** `last_meaningful_interaction_at TIMESTAMPTZ DEFAULT NULL` and `relationship_active BOOLEAN NOT NULL DEFAULT FALSE`. Existing legacy rows stay `NULL` and route strictly to `manual_review_required` (OD-4).
  - **Dependency preparation:** `telemetry_events.lead_id` FK altered idempotently to `ON DELETE SET NULL` (no cascading row deletion; preserves referential integrity). Remaining Stage 3C dependency handling (`whatsapp_outbound_jobs`, `whatsapp_message_logs`, `whatsapp_referrals`, `webinar_registrations`, `webhook_events`, `funnel_sessions`, `whatsapp_opt_outs`/`whatsapp_consents`, `privacy_aggregate_rollups` + markers) remains unimplemented.
  - **Privacy foundation tables (zero duplicated Lead PII):** `privacy_requests` (`subject_lead_id` `ON DELETE SET NULL`), `privacy_holds` (`chk_privacy_holds_release_state`, scoped to `lead`, `webinar_registration`, `whatsapp_job`, `whatsapp_message_log`, `webhook_event`, or `global`), `privacy_external_followups` (`privacy_request_id` `ON DELETE RESTRICT`), and append-only `privacy_audit_events` (protected by `prevent_privacy_audit_mutation()` / `trg_privacy_audit_immutable`).
  - **Meaningful interaction hooks ([`server/privacyInteraction.ts`](../server/privacyInteraction.ts)):**
    - Validates authoritative timezone-aware timestamps (rejects missing, malformed, calendar-overflowed, offset-free ambiguous, pre-2020, and `> now + 5m` future timestamps).
    - Monotonic forward-only SQL (`GREATEST`, `WHERE last_meaningful_interaction_at IS NULL OR last_meaningful_interaction_at < $2::timestamptz`) so delayed/replayed events never move timestamps backwards.
    - Wired strictly on: fresh registration ([`server/leadCapture.ts`](../server/leadCapture.ts)), verified non-scrubbed substantive telemetry (`video_start`, `milestone_25..100`, `cta_unlock`, `booking_click` — never `lpv`, `milestone_10`, or `is_scrubber = 1`) and Cal ID booking created/rescheduled/updated ([`server.ts`](../server.ts)), Webinar.gg registration (`server.ts` & [`server/webinar.ts`](../server/webinar.ts)), Webinar.gg confirmed attendance (`server/webinar.ts`), and genuine non-opt-out inbound WhatsApp enquiries with verified authoritative timestamp ([`server/wanotifierWebhook.ts`](../server/wanotifierWebhook.ts)).
    - Never updated by: routine outbound messages, nudges, reminders, retries, delivery receipts, `contact.created`/`contact.updated`, inbound `STOP`, admin edits, scheduler sweeps, or host-initiated webinar reschedules.
  - **Read-only retention eligibility services ([`server/privacyRetention.ts`](../server/privacyRetention.ts)):**
    - Exact UTC deadline rule: `eligible_at = authoritative_timestamp + (retention_days * 86,400,000 ms)`; eligible when `assessed_at >= eligible_at`.
    - Categories: `inactive_lead` (90d), `webinar_registration` (90d post-event), `message_log` (90d), terminal `notification_job` (90d), resolved `webhook_event` (30d post-`processed_at`).
    - Classifications: `eligible_for_admin_review`, `not_yet_eligible`, `protected_exception`, `manual_review_required`. Always sets `autoDeleteAuthorized: false`.
    - Protects active relationships, active/future/pending bookings, active `privacy_holds` (including global & unparseable-expiry fail-closed), disputes, consent evidence holds, minimum suppression protection, non-terminal/uncertain jobs, unresolved webhooks/dispatch fences, and `message.received.dedup` anchors.
    - Zero HTTP endpoints mounted under `/api/admin/privacy/*` (awaits Stage 3B individual named admin auth).
  - **Proposed future historical backfill rules (NOT executed in Stage 3A):** Only backfill `last_meaningful_interaction_at` via separate owner-approved script where authoritative UTC/TIMESTAMPTZ evidence exists (e.g., verified `webinar_registrations.webinar_start_utc` for attended events, valid parsed `booked_at` with explicit timezone, or audited `webhook_events.processed_at` for genuine inbound enquiries); leave all records with only offset-free/ambiguous text or absent proof as `NULL` (`manual_review_required`).
  - **Required staging verification before closing Stage 3A:** Confirm direct-connection preflight, zero legacy `last_meaningful_interaction_at` backfill (`NULL` preserved), full definition-level verification (`npm run db:privacy:staging:verify`), rollback-only behavioral integrity suite (`npm run db:privacy:staging:integrity`), and clean idempotent re-run.
- **Stage 3B — Suppression, Consent & Administrator Security:** Canonical international phone normalization, keyed HMAC-SHA256 suppression preservation + key versioning/fail-closed checks, dual-reactivation CP-03 (Mechanism A + verified Mechanism B + monotonic `consent_decision_at`), WANotifier re-subscription reconciliation, individual named admin accounts (`admin_users`, `admin_sessions`, rate limiting, step-up auth, mandatory `SESSION_SECRET`). **Option B mandatory consent strictly gated on compliance clearance.**
- **Stage 3C — Safe Hard-Deletion Backend & Protected APIs:** Dependency-aware hard-deletion service (handling remaining dependent tables beyond `telemetry_events.lead_id`), `privacy_aggregate_rollups` + idempotent markers, two-phase preview + confirmed execution, shared advisory-lock concurrency protocol across schedulers/workers/webhooks, orphan post-erasure guards, `/api/admin/privacy/*`.
- **Stage 3D — Admin Privacy & Data Management Interface:** All 6 sub-views (A–F) in `/admin` + updated `Privacy Notice` wording (once approved).
- **Stage 3E — External Provider & Restoration Safeguards:** Provider manual follow-up SOP, independent suppression/erasure ledger + transactional outbox, backup restore replay runbook & drill.

> **Hard Gate:** Retention enforcement and permanent erasure are **NOT** operational. No destructive privacy operation may be enabled for operational use until **Stages 3A–3E** are complete and **Stage 4** staging verification is accepted.

---

## 19. Stage 4 Staging Acceptance Test Matrix (Synthetic Records Only — Not Executed)

| Area | Required Synthetic Verification Scenarios |
| :--- | :--- |
| **Retention & Erasure (12)** | 89d vs 90d boundary (Leads/webinars/logs) & 29d vs 30d (resolved webhooks); meaningful interaction vs routine outbound messages; missing/malformed legacy timestamps → `manual_review`; active booking & `relationship_active` exclusions; active compliance hold blocks erasure; accurate preview counts/IDs; permanent hard deletion of Lead & eligible dependents; JSON payload deletion/scrubbing (WA + DL Telegram); mid-transaction rollback leaves zero partial state; duplicate erasure request returns idempotent `alreadyErased`; historical aggregate reporting intact post-deletion; zero double-counting on re-entry/repeat erase. |
| **Consent & Fresh Lead Re-Entry (14)** | Checkbox unchecked by default; Option B mandatory gate (if compliance-approved) OR unbundled compliant alternative; server-side API rejects consent bypass; existing Lead consent versions preserved untouched; returning erased Lead visits silently (no consent/no send); registers without affirmative consent; returns with verified fresh affirmative consent (Mechanism B); returns via explicit `START` (Mechanism A); third-party submits another person's number (blocked from lifting `STOP`!); previously suppressed contact without fresh consent stays suppressed; provider-side `"unsubscribed"` blocks send (fail closed); successful authorised provider re-subscription syncs state; fresh registration creates zero historical jobs/URLs; concurrent `STOP` vs reactivation (`STOP` wins ties, stale events rejected). |
| **Messaging & Concurrency (9)** | Pending WA job cancellation; pending DL Telegram job cancellation; concurrent dispatch vs erasure (`409` on `processing`/`dispatch_started`); in-flight provider request handling (no false recall claim); Option A dispatch fence preservation; logical `message.received.dedup` preservation; historical webhook replay after deletion does not re-execute; stale booking/attendance webhook does not recreate erased Lead; retry & webhook recovery safety. |
| **Administrator Security (9)** | Unauthorised `401` rejection; individual named admin identity recorded in audit (never self-declared); role-based restrictions (`viewer` blocked); step-up password verification required; stale preview token rejected (`409`); session expiry & instant revocation; deactivated account blocked immediately; login/step-up rate limiting & lockout; append-only privacy audit integrity (trigger blocks `UPDATE`/`DELETE`, zero Lead PII). |
| **Suppression & Restoration (10)** | HMAC suppression match (no plaintext needed post-erasure); existing Indian `phone_key` backfill parity; international `7–15` digit normalization; missing/invalid HMAC key fails closed (blocks sends); key rotation v1→v2 matches retained v1 erased rows; suppression preserved after permanent Lead deletion; authorised reactivation clears suppression cleanly; backup restore keeps latest valid consent (newer reactivation beats old `STOP`, newer `STOP` beats old consent); replay of post-snapshot erasures removes restored PII; outbound messaging/cron stay blocked until restoration verification completes. |
| **External Providers (4)** | External follow-up tasks auto-created per applicable provider; UI distinguishes local erasure vs external deletion status; manual confirmation marks provider task complete; unavailable/unverified provider deletion (e.g., Telegram/DL device) stays honestly marked `unavailable_or_unverified`. |

---

## 20. Remaining Blockers & Risk Register

### 20.1 Active Blockers (Outside Stage 3A)
1. **Compliance Blocker (gates Option B in Stage 3B):** Formal legal/counsel clearance required before making promotional WhatsApp consent mandatory/bundled (DPDP Act 2023 Sec 6(1) effective 13 May 2027 + Meta policy). Unbundled alternative is ready if owner elects it.
2. **Provider Blocker (gates Mechanism B provider sync in Stage 3B):** Written confirmation from WANotifier support on the 5 re-subscription/transactional-blocking/Meta-cooldown/deletion questions in Section 6.
3. **Infrastructure Decision (gates Stage 3E):** Owner approval of independent restoration ledger target (isolated NeonDB project vs private encrypted object store) + alert channel + vault backup procedure for `SUPPRESSION_HMAC_KEY_Vx`.

### 20.2 Risk Register

| Severity | Risk | Mitigation |
| :--- | :--- | :--- |
| **Critical** | **Backup/Neon branch restore reintroduces erased PII & old `STOP`/withdrawn consent drift** | Independent append-only restoration ledger + paused-cron chronological replay SOP (Section 15). |
| **Critical** | **Option B mandatory bundled consent violates DPDP Sec 6(1) / triggers Meta blocks** | Compliance gate blocks implementation until legal clearance or unbundled consent selected (Section 3). |
| **Critical** | **Deleting suppression or `webhook_events` dedup/fences enables unwanted messages or duplicate replies** | HMAC suppression preservation (Section 9) + non-PII fence/dedup retention (Section 8.1). |
| **High** | **Third-party web registration lifts someone else's `STOP` suppression** | Mechanism B requires phone-control verification + fail-closed provider reconciliation (Section 4). |
| **High** | **WANotifier re-subscription behavior after `STOP` is unverified** | Support confirmation gate before live Mechanism B enablement (Section 6). |
| **High** | **Shared admin passcode & ephemeral signing key weaken erasure accountability** | Named accounts, `admin_sessions`, step-up auth, mandatory `SESSION_SECRET` (Section 12). |
| **High** | **Erasure vs. dispatch/webhook concurrency race** | Shared subject advisory lock hierarchy across all subsystems (Section 11). |
| **High** | **Non-recallable Telegram/DL device copies & external SaaS records lacking deletion APIs** | Honest status model + manual follow-up checklist + DL notice SOP (Section 14). |
| **High** | **Lost HMAC key breaks suppression matching** | Separate encrypted vault backup of every version + fail-closed send block (Section 9). |
| **Medium** | **`telemetry_events.lead_id` `NO ACTION` FK blocks hard deletion** | Stage 3A alters FK to `ON DELETE SET NULL` + explicit unlink in deletion order. |
| **Medium** | **Missing `last_meaningful_interaction_at` + mixed `TEXT`/`TIMESTAMPTZ` columns** | Stage 3A column + `manual_review` for ambiguous legacy rows (Section 10). |
| **Medium** | **Non-Indian phone numbers dropped by `normalizePhoneKey()`** | Stage 3B canonical E.164 digit normalizer (Section 9). |
| **Medium** | **Ledger/DB partial failure during erasure** | Transactional `privacy_ledger_outbox` + idempotent push + block request closure until ACKed. |
| **Low** | **Small-cohort indirect re-identification in aggregate rollups** | Coarse buckets, drop exact age/free-text city, optional `<5` suppression threshold. |
| **Low** | **Browser `sessionStorage` on Lead device / rare `err.message` log fragments** | Client tab-scoped; maintain sanitized logging. |
