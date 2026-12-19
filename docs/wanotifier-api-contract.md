# WANotifier API & Webhook Contract Reconciliation

**Target Provider & Plan:** WANotifier Advanced (₹4,999/month base tier) — https://wanotifier.com/  
**Application:** Crestline (*Rajiv's Forever*) Webinar Funnel (`feature/wanotifier-migration`)  
**Reconciliation Date:** 2026-12-18 (Channel-Scope Revision: **2026-12-19**)  
**Current Production Provider:** `WHATSAPP_PROVIDER="aisensy"` (unchanged; AiSensy preserved for rollback)

> [!IMPORTANT]
> **2026-12-19 Architecture Revision — WANotifier Is Lead-Only:**
> Downline Leader (DL) communications (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) are **migrating exclusively to a dedicated Crestline Telegram bot** (no WhatsApp fallback for DLs). See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md) for the authoritative target architecture.
>
> **Implementation Status:** Current code & validator on `1cc823a` still define all **11** Phase 1 workflows on WhatsApp. Removing the 3 DL workflows from `server/whatsappTemplates.ts`, `server/wanotifierConfigValidator.ts`, `.env.example`, and `render.yaml` is **required future work** — **target WANotifier scope = 8 Phase 1 Lead/inbound workflows** (+ up to 3 optional legacy Lead fallbacks).

---

## Verification Classification Legend

Every claim in this contract explicitly distinguishes between four verification levels:

1. **Verified against official public documentation** — directly confirmed in WANotifier's official Help Center articles:
   - Notification API (`notification-api-send-message-templates-using-rest-api-1dl21gn`)
   - Webhooks (`webhooks-receive-real-time-event-notifications-on-your-external-url-tappcv`)
   - Contacts API (`contacts-api-manage-your-contacts-using-rest-api-1xp06ly`)
   - Messaging API (`messaging-api-send-messages-during-active-conversation-window-1qcv1mf`)
2. **Verified through automated tests** — exercised against local Express/HTTP test servers, deterministic `fetch` stubs, and in-memory PostgreSQL `QueryRunner` harnesses (`npm test`).
3. **Verified through actual WANotifier account testing** — tested end-to-end against the live WANotifier Advanced account (**currently NONE — 0 live account tests run yet**).
4. **Still awaiting account-side evidence** — cannot be confirmed without logging into the owner's live WANotifier account or capturing live requests/responses.

---

## 1. Notification API (Target: 8 Lead Phase 1 Workflows + 3 Legacy Lead Fallbacks; Current Code: 11 Phase 1 Workflows)

### 1.1 Documented Notification API Rules

**Verified against official public documentation:**
- Each **Transactional / Integration / API Notification** has its **own unique generated webhook URL** in the WANotifier dashboard.
- The notification **must be saved** in WANotifier before its webhook URL can be used.
- Two payload format modes exist:
  - **`Default` format:** Dynamically generated, template-specific JSON structure containing `data` (template variables, omitted if the template has 0 variables) and `recipients` (contact fields). **Default-format structural keys must not be changed.**
  - **`Custom` format:** Requires sending a sample JSON `POST` through **Listen to incoming request** and manually mapping incoming fields to template variables and recipient fields per notification.
- Triggering a notification also **creates or updates the contact** in WANotifier.

**Verified through automated tests:**
- `server/whatsappTemplates.ts`, `server/wanotifier.ts`, and `server/wanotifierConfigValidator.ts` enforce **11 independent Phase 1 notification URLs** (and validate any configured optional legacy URLs) and reject duplicate URLs across workflows.
- `server/wanotifier.ts` and `server/wanotifierConfigValidator.ts` fail safely before any HTTP request (`TEMPLATE_PARAM_COUNT_MISMATCH`, `rejected_permanent`) if a workflow's configured template variable count (`WANOTIFIER_*_PARAM_COUNT` or `WANOTIFIER_*_VAR_KEYS`) does not match the values supplied by Crestline code.
- **No `REPLAY` or `JOIN` workflows exist in Phase 1** (`JOIN` is deferred to Phase 2).

**Still awaiting account-side evidence:**
- Exact generated `Default` JSON payload keys (and whether `recipients` is an object vs. array, or `wa_number` vs. `whatsapp_number`) for each template inside the live WANotifier UI.
- Exact `Custom` mapping screenshots ("Listen to incoming request") if `WANOTIFIER_PAYLOAD_MODE="custom"` is used.
- Exact synchronous HTTP response schema returned by a unique Transactional Notification URL (`200`/`201` body, whether `wamid`/`message_id` is returned synchronously, and `4xx` error body).
- Whether notification webhook URLs share the REST `/api/v1/*` 300 req/min limit or have a separate throttle.

### 1.2 Per-Workflow Matrix

| Workflow | Meta Category | Recipient Role | Notification URL Env Var | Code-Supplied Params (Order) | Param Count Env Var | Verification Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `funnel_link_reply` | Utility | Inbound Contact | `WANOTIFIER_FUNNEL_WEBHOOK_URL` | `[recipientName, trackedUrl]` (2) | `WANOTIFIER_FUNNEL_PARAM_COUNT` | Code & tests verified; live URL + mapping awaiting account evidence |
| `downline_lead_alert` *(MARKED FOR REMOVAL -> Telegram)* | Utility | Downline Leader (DL) | `WANOTIFIER_ALERT_WEBHOOK_URL` *(remove in Phase 5)* | `[leadName, age, location]` (3) | `WANOTIFIER_ALERT_PARAM_COUNT` *(remove in Phase 5)* | **Superseded by Telegram** — still present in code/validator until Phase 5 removal |
| `crestline_nudge_01_gentle` | Marketing | Unbooked Lead (30m) | `WANOTIFIER_NUDGE_01_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_01_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_nudge_02_interest` | Marketing | Unbooked Lead (24h) | `WANOTIFIER_NUDGE_02_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_02_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_nudge_03_action` | Marketing | Unbooked Lead (48h) | `WANOTIFIER_NUDGE_03_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_03_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_booking_confirmation_lead` | Utility | Booked Lead | `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL` | `[leadName, eventDate, eventTime, venueOrMode, joinUrl]` (5) | `WANOTIFIER_BOOKING_LEAD_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_booking_confirmation_dl` *(MARKED FOR REMOVAL -> Telegram)* | Utility | Responsible DL | `WANOTIFIER_BOOKING_DL_WEBHOOK_URL` *(remove in Phase 5)* | `[participantName, participantMobile, participantEmail, eventName, eventDateTime, bookingRef]` (6) | `WANOTIFIER_BOOKING_DL_PARAM_COUNT` *(remove in Phase 5)* | **Superseded by Telegram** — still present in code/validator until Phase 5 removal |
| `crestline_reminder_booking` | Utility | Booked Lead | `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_BOOKING_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_reminder_event_day` | Utility | Booked Lead | `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_EVENT_DAY_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_reminder_final_lead` | Utility | Booked Lead (T-60m) | `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_FINAL_LEAD_PARAM_COUNT` | Code & tests verified; live template + URL awaiting account setup |
| `crestline_reminder_final_dl` *(MARKED FOR REMOVAL -> Telegram)* | Utility | Responsible DL (T-60m) | `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL` *(remove in Phase 5)* | `[eventDate, eventTime, participantCount, joinUrl]` (4) | `WANOTIFIER_REMINDER_FINAL_DL_PARAM_COUNT` *(remove in Phase 5)* | **Superseded by Telegram** — still present in code/validator until Phase 5 removal |
| `booking_confirmed` *(legacy)* | Utility | Booked Lead | `WANOTIFIER_BOOKING_WEBHOOK_URL` | `[recipientName, sessionTimeLabel, actionUrl]` (3) | `WANOTIFIER_BOOKING_PARAM_COUNT` | Legacy fallback preserved |
| `video_dropoff_nudge` *(legacy)* | Marketing | Unbooked Lead | `WANOTIFIER_NUDGE_WEBHOOK_URL` | `[leadName, resumeUrl]` (2 — discrepancy resolved) | `WANOTIFIER_NUDGE_PARAM_COUNT` | Code/validator/tests aligned on 2 params |
| `session_reminder` *(legacy)* | Utility | Booked Lead | `WANOTIFIER_REMINDER_WEBHOOK_URL` | `[recipientName, sessionTimeLabel, joinUrl]` (3) | `WANOTIFIER_REMINDER_PARAM_COUNT` | Legacy fallback preserved |

---

## 2. Inbound Webhooks (`POST /api/webhooks/wanotifier`)

### 2.1 Official HTTP, Header & Signature Contract

**Verified against official public documentation:**
- **Method & Content-Type:** `POST`, `application/json`.
- **Headers:**
  - `X-Notifier-Event`: `message.received`, `contact.created`, or `contact.updated`.
  - `X-Notifier-Delivery-Id`: Unique delivery identifier that **remains constant across automatic and manual retries**.
  - `X-Notifier-Signature`: Hexadecimal HMAC-SHA256 digest computed over the **raw HTTP request body** using the configured Signing Secret (**only present when a Signing Secret is configured**).
- **Signature Verification:** Must use constant-time comparison (`crypto.timingSafeEqual`) over raw bytes and reject invalid/missing signatures with HTTP `401`.
- **Supported Event Names:** Only `message.received`, `contact.created`, and `contact.updated` are documented. **No delivery-status events (`message.sent`, `message.delivered`, `message.read`, `message.failed`) are documented.**

**Verified through automated tests (`server.ts`, `server/wanotifierWebhook.ts`):**
- `POST /api/webhooks/wanotifier` is mounted with `express.raw({ type: '*/*', limit: '1mb' })` **before** `express.json()`, preserving exact raw bytes for HMAC-SHA256 verification.
- Missing or invalid `X-Notifier-Signature` returns HTTP `401` with zero DB writes and zero outbound calls; missing `WANOTIFIER_WEBHOOK_SECRET` in production fails closed with HTTP `503`.
- Unsupported event names and outbound echoes are safely recorded as `ignored` (`200`) with zero replies.

**Known code gaps identified during 2026-12-19 review (to fix before live cutover):**
- `server/wanotifierWebhook.ts:418-424` skips HMAC verification when `!isProduction()` and `WANOTIFIER_WEBHOOK_SECRET` is unset (should require secret in staging too).
- `server/wanotifier.ts:159` permits `http://` at runtime even though `wanotifierConfigValidator.ts` enforces `https://`.
- `server/whatsapp.ts:207-209` causes `checkOptOut` to **fail open** (`return false`) on DB errors, unlike `checkConsent` (which fails closed).
- `recordWhatsAppOptOut()`, `clearWhatsAppOptOut()`, and `suppressPendingJobsForPhone()` currently cascade across Lead and DL records sharing a phone number — must be isolated strictly to Lead WhatsApp (see [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md#62-remediation-of-existing-shared-phone-keyed-consent-bugs)).
- `POST /api/webhooks/wanotifier` should continue handling **Lead-facing** `message.received`, `contact.created`, and `contact.updated` events only; DL inbound handling moves exclusively to `POST /api/webhooks/telegram`.

### 2.2 Documented Retry Semantics & Idempotency

**Verified against official public documentation:**
- Any `2xx` response indicates success and stops retries.
- `5xx`, `408`, `429`, timeouts, and network failures are retried; other `4xx` responses are not retried.
- Up to **3 retries** after the initial attempt at delays of **1 minute, 5 minutes, and 15 minutes**.
- Webhook endpoint should respond promptly within the **10-second** request limit.
- `X-Notifier-Delivery-Id` stays constant across retries, including manual dashboard retries.

**Verified through automated tests (`server/wanotifierWebhook.ts`, `server/db.ts`):**
- `webhook_events` enforces `UNIQUE(provider, delivery_id)`.
- Repeated deliveries after `processed` or `ignored` return `200 { duplicate: true }` without duplicating referrals, re-running `STOP`/`START` commands, generating downline alerts, or sending duplicate replies.
- Failed deliveries (`status = 'failed'` after a `500` DB error) are **re-claimed** when WANotifier retries with the same `X-Notifier-Delivery-Id` instead of being silently dropped.
- Missing `X-Notifier-Delivery-Id` falls back deterministically to `msg:<wa_message_id>` or `hash:<sha256(rawBody)>` so replay deduplication still works without crashing.
- DB mutations (`claimDurableWebhookEvent`, `upsertWhatsAppReferral`, `recordWhatsAppOptOut`, `clearWhatsAppOptOut`) are persisted **before** returning `2xx`; outbound reply dispatch uses a bounded wait budget (`6.5s`) and returns `202 Accepted` (`processingAsync: true`) if the outbound provider is slow so WANotifier does not time out at `10s`.

### 2.3 Official Payload Parsing

**Verified against official public documentation:**
- `message.received`: `data.message.to`, `data.message.from`, `data.message.direction`, `data.message.wa_message_id`, `data.message.message.body`, `data.message.message_type`, `data.message.created_datetime`, `data.contact.first_name`, `data.contact.last_name`, `data.contact.whatsapp_number`, `data.contact.subscription`.
- `contact.created`: `data.contact.whatsapp_number`, `data.contact.subscription`, `data.contact.attributes`.
- `contact.updated`: `data.contact`, `data.previous_contact`.

**Verified through automated tests:**
- Parser reads `data.message.message.body`, `data.message.wa_message_id`, `data.message.from`, `data.message.direction`, `data.contact.first_name` / `last_name`, `data.contact.whatsapp_number`, and `data.contact.subscription` (plus `status` fallback for compatibility).
- `data.previous_contact` is explicitly excluded from current contact/sender extraction so old numbers or prior subscription states never override `data.contact`.

**Still awaiting account-side evidence:**
- Live webhook captures for `message.received` (text, interactive replies, media captions), `contact.created`, and `contact.updated` (including `STOP` via WANotifier Basic Automations). Interactive/media nested schemas are **not** assumed until captured from a live account.

---

## 3. Contacts API & Consent Synchronization

**Verified against official public documentation:**
- Endpoints:
  - `GET /api/v1/contacts`
  - `GET /api/v1/contacts/{CONTACT_ID}`
  - `POST /api/v1/contacts`
  - `GET /api/v1/contacts/lists`
  - `GET /api/v1/contacts/tags`
- `POST /api/v1/contacts` upsert supports: `whatsapp_number`, `first_name`, `last_name`, `attributes`, `list_ids` or `lists`, `tag_ids` or `tags`, `status` (`subscribed` | `unsubscribed`), `replace`.

**Verified through automated tests (`server/whatsapp.ts`, `server/db.ts`, `server/wanotifierWebhook.ts`):**
- Crestline enforces opt-out and explicit consent checks in **its own PostgreSQL database** (`whatsapp_opt_outs`, `whatsapp_consents`, `leads`) before every outbound notification; it never relies solely on WANotifier subscription state.
- `contact.created` / `contact.updated` with `subscription: "unsubscribed"` (or `message.received` with `subscription: "unsubscribed"` unless `START` was sent) immediately records opt-out and suppression in PostgreSQL while preserving prior consent audit timestamps (`consent_at`, `consent_source`, `consent_version`, `consent_text`).
- `contact.created` / `contact.updated` with `subscription: "subscribed"` **never** reactivates an opted-out/suppressed contact and **never** upgrades unknown consent (`NULL`) to `opted_in`.
- Duplicate `STOP` events preserve the original `opted_out_at` timestamp.

**Still awaiting account-side evidence:**
- Whether WANotifier's `status: "unsubscribed"` blocks **Transactional / Integration / API Notifications** on WANotifier's side (not just Bulk Broadcasts), and whether Basic Automations `STOP` triggers `contact.updated` reliably.

---

## 4. Honest Delivery Status Tracking

**Verified against official public documentation:**
- Only `message.received`, `contact.created`, and `contact.updated` webhook events exist.
- No `message.sent`, `message.delivered`, `message.read`, or `message.failed` webhooks and no message-status REST lookup endpoint are documented.
- Delivery/read/failure status is viewed in **WANotifier Dashboard -> Analytics & Reports -> Notifications**.

**Verified through automated tests (`server/whatsappJobs.ts`, `server.ts`, `src/pages/AdminDashboard.tsx`):**
- Logs and Admin UI (`GET /api/admin/whatsapp-jobs` and Settings -> *WhatsApp Outbox & Delivery Status Reconciliation*) strictly separate:
  1. **Request attempted** (`requestAttempted`)
  2. **Provider accepted request** (`providerAccepted` — HTTP 2xx only)
  3. **Message sent** (`messageSent` — `null` unless manually confirmed after dashboard review via `confirm_sent`)
  4. **Message delivered** (`messageDelivered` — always `null` on WANotifier)
  5. **Message read** (`messageRead` — always `null` on WANotifier)
  6. **Message failed** (`messageFailed`)
- **Delivery reconciliation for WANotifier must currently be performed manually using WANotifier's dashboard logs (`Analytics & Reports > Notifications`).**

---

## 5. Messaging API Review

**Verified against official public documentation:**
- `POST https://app.wanotifier.com/api/v1/messages?key=YOUR_API_KEY` is strictly limited to an **active 24-hour customer-service window**.

**Verified through codebase inspection:**
- Crestline does **not** call `/api/v1/messages` anywhere in the codebase. All proactive/template Lead workflows use dedicated Transactional Notification webhook URLs, and Messaging API response schemas are never conflated with the Notification API.
