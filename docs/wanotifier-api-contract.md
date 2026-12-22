# WANotifier API & Webhook Contract Reconciliation

**Target Provider & Plan:** WANotifier Advanced (₹4,999/month base tier) — https://wanotifier.com/  
**Application:** Crestline (*Rajiv's Forever*) Webinar Funnel (`feature/wanotifier-migration`)  
**Reconciliation Date:** 2026-12-18 (AiSensy Retirement: **2026-12-19**; **Option A Free-Form Session Reply: 2026-12-22**)  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER`, no AiSensy adapter/webhook/rollback)

> [!IMPORTANT]
> **Option A Update (2026-12-22) — Funnel Link Reply Uses Messaging API Session Reply:**
> Leadership approved replacing the `funnel_link_reply` transactional **Marketing** template with a **free-form session reply** sent via `POST https://app.wanotifier.com/api/v1/messages?key=<WANOTIFIER_API_KEY>` within an active 24-hour customer service window.
> - **8 active Lead/inbound WhatsApp workflows:** **1 session reply** (`funnel_link_reply`) + **7 template-based transactional notifications** (param counts: `2, 2, 2, 5, 4, 4, 4`).
> - **3 unchanged DL Telegram workflows** (`server/dlTelegramWorkflows.ts`, exclusive Telegram channel; no WhatsApp fallback).
> - The externally approved Funnel Link Reply **Marketing** template and notification remain in WANotifier dashboard **inactive in application automation** — never deleted externally and **never invoked as a fallback** by application code.
> - Actual WANotifier Advanced plan commercial terms and asynchronous delivery-status webhook availability remain subject to provider confirmation.

---

## Verification Classification Legend

Every claim in this contract explicitly distinguishes between four verification levels:

1. **Verified against official public documentation** — directly confirmed in WANotifier's official Help Center articles:
   - Notification API (`notification-api-send-message-templates-using-rest-api-1dl21gn`)
   - Webhooks (`webhooks-receive-real-time-event-notifications-on-your-external-url-tappcv`)
   - Contacts API (`contacts-api-manage-your-contacts-using-rest-api-1xp06ly`)
   - Messaging API (`messaging-api-send-messages-during-active-conversation-window-1qcv1mf`)
2. **Verified through automated tests** — exercised against local Express/HTTP test servers, deterministic `fetch` stubs, and in-memory PostgreSQL `QueryRunner` harnesses (`npm test`).
3. **Verified through live Postman testing (2026-12-22):**
   - Automated Utility and Marketing template delivery passed live Postman verification.
   - Free-form Messaging API (`POST /api/v1/messages?key=<WANOTIFIER_API_KEY>`) passed all 5 live Postman verification checks (response includes `error: false`).
4. **Still awaiting provider / account-side evidence:**
   - Actual Advanced plan commercial terms and whether asynchronous delivery-status webhooks (`delivered` / `read` / `failed` / Meta `131049`) are supported.
   - *(Resolved 2026-12-22 — Confirmed by WANotifier support & owner: offset-free incoming webhook timestamps follow the timezone configured in **My Accounts**. Indian Standard Time (`Asia/Kolkata`, UTC+05:30) is a permanent project requirement, and the WANotifier account timezone must remain permanently aligned to IST.)*

---

## 1. Notification API (7 Active Template-Based Lead Workflows + 1 Retired Template)

### 1.1 Documented Notification API Rules

**Verified against official public documentation:**
- Each **Transactional / Integration / API Notification** has its **own unique generated webhook URL** in the WANotifier dashboard.
- The notification **must be saved** in WANotifier before its webhook URL can be used.
- Two payload format modes exist:
  - **`Default` format:** Dynamically generated, template-specific JSON structure containing `data` (template variables, omitted if the template has 0 variables) and `recipients` (contact fields). **Default-format structural keys must not be changed.**
  - **`Custom` format:** Requires sending a sample JSON `POST` through **Listen to incoming request** and manually mapping incoming fields to template variables and recipient fields per notification. (`WANOTIFIER_PAYLOAD_MODE=custom` is used for the 7 template-based notifications.)
- Triggering a notification also **creates or updates the contact** in WANotifier.

**Verified through automated tests:**
- `server/leadWhatsAppWorkflows.ts`, `server/wanotifier.ts`, `server/wanotifierMessaging.ts`, and `server/wanotifierConfigValidator.ts` enforce strictly **8 Lead/inbound workflows**:
  - **1 session reply** (`funnel_link_reply`) via `server/wanotifierMessaging.ts` (`POST /api/v1/messages?key=<WANOTIFIER_API_KEY>`).
  - **7 template-based transactional notifications** (`crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`), param counts `2, 2, 2, 5, 4, 4, 4`.
- `server/wanotifier.ts` structurally blocks `funnel_link_reply` (`SESSION_REPLY_TEMPLATE_DISABLED`) and DL workflows (`CHANNEL_MISMATCH`) so no template fallback can ever occur.
- `server/wanotifierConfigValidator.ts` requires `WANOTIFIER_API_KEY` + `WANOTIFIER_WEBHOOK_SECRET` + all 7 unique HTTPS template URLs, and warns if deprecated `WANOTIFIER_FUNNEL_WEBHOOK_URL`, `WANOTIFIER_FUNNEL_VAR_KEYS`, `WANOTIFIER_FUNNEL_PARAM_COUNT`, or deprecated DL vars are present.
- **No `REPLAY` or `JOIN` workflows exist in Phase 1** (`JOIN` is deferred to Phase 2).

**Still awaiting provider / account-side evidence:**
- Exact synchronous HTTP response schema returned by a unique Transactional Notification URL (`200`/`201` body, whether `wamid`/`message_id` is returned synchronously, and `4xx` error body).
- Whether notification webhook URLs share the REST `/api/v1/*` rate limit or have a separate throttle.

### 1.2 Per-Workflow Matrix

| Workflow | Dispatch Mechanism / Meta Category | Recipient Role | Credential / URL Env Var | Code-Supplied Params (Order) | Param Count Env Var | Verification Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `funnel_link_reply` | **Free-form Session Reply** (`POST /api/v1/messages`, Messaging API) — *externally approved Marketing template retained inactive* | Inbound Contact | `WANOTIFIER_API_KEY` (`WANOTIFIER_FUNNEL_WEBHOOK_URL` retired/ignored) | Free-form text (`recipientName` optional neutral greeting, `trackedUrl`, sender `Rajiv Mehta`, `preview_url: false`) | *(retired — `WANOTIFIER_FUNNEL_PARAM_COUNT` ignored)* | Messaging API verified in Postman (5/5) + Option A automated tests; offset-free timestamps interpreted as fixed IST (`Asia/Kolkata`) |
| `downline_lead_alert` *(EXCLUDED -> Telegram)* | Telegram Bot API | Downline Leader (DL) | *(none — moved to `server/dlTelegramWorkflows.ts`)* | `[leadName, age, location]` (3) | *(none)* | **Telegram-only** (unchanged) |
| `crestline_nudge_01_gentle` | Template / Marketing | Unbooked Lead (30m) | `WANOTIFIER_NUDGE_01_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_01_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_nudge_02_interest` | Template / Marketing | Unbooked Lead (24h) | `WANOTIFIER_NUDGE_02_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_02_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_nudge_03_action` | Template / Marketing | Unbooked Lead (48h) | `WANOTIFIER_NUDGE_03_WEBHOOK_URL` | `[firstName, resumeUrl]` (2) | `WANOTIFIER_NUDGE_03_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_booking_confirmation_lead` | Template / Utility | Booked Lead | `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL` | `[leadName, eventDate, eventTime, venueOrMode, joinUrl]` (5) | `WANOTIFIER_BOOKING_LEAD_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_booking_confirmation_dl` *(EXCLUDED -> Telegram)* | Telegram Bot API | Responsible DL | *(none — moved to `server/dlTelegramWorkflows.ts`)* | `[participantName, participantMobile, participantEmail, eventName, eventDateTime, bookingRef]` (6) | *(none)* | **Telegram-only** (unchanged) |
| `crestline_reminder_booking` | Template / Utility | Booked Lead | `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_BOOKING_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_reminder_event_day` | Template / Utility | Booked Lead | `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_EVENT_DAY_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_reminder_final_lead` | Template / Utility | Booked Lead (T-60m) | `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL` | `[leadName, eventDate, eventTime, joinUrl]` (4) | `WANOTIFIER_REMINDER_FINAL_LEAD_PARAM_COUNT` | Template approved; live delivery verified |
| `crestline_reminder_final_dl` *(EXCLUDED -> Telegram)* | Telegram Bot API | Responsible DL (T-60m) | *(none — moved to `server/dlTelegramWorkflows.ts`)* | `[eventDate, eventTime, participantCount, joinUrl]` (4) | *(none)* | **Telegram-only** (unchanged) |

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

**Resolved on `feature/wanotifier-migration` (2026-12-19):**
- `server/wanotifierWebhook.ts` now fails closed with `503` whenever `WANOTIFIER_WEBHOOK_SECRET` is unset (removed `!isProduction()` bypass).
- `server/wanotifier.ts` enforces `https://` at runtime (`http://` allowed only for loopback in non-production).
- `server/whatsapp.ts` `checkOptOut` now **fails closed** (`return true`) on DB errors.
- Cross-role consent cascades and `suppressPendingJobsForPhone()` have been isolated strictly to Lead WhatsApp; `POST /api/webhooks/aisensy` is permanently removed.
- `POST /api/webhooks/wanotifier` handles **Lead-facing** `message.received`, `contact.created`, and `contact.updated` events only; DL inbound handling will use `POST /api/webhooks/telegram` (Phase 3).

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

**Verified through automated tests (`server/notificationJobs.ts`, `server.ts`, `src/pages/AdminDashboard.tsx`):**
- Logs and Admin UI (`GET /api/admin/whatsapp-jobs` and Settings -> *WhatsApp Outbox & Delivery Status Reconciliation*) strictly separate:
  1. **Request attempted** (`requestAttempted`)
  2. **Provider accepted request** (`providerAccepted` — HTTP 2xx only)
  3. **Message sent** (`messageSent` — `null` unless manually confirmed after dashboard review via `confirm_sent`)
  4. **Message delivered** (`messageDelivered` — always `null` on WANotifier)
  5. **Message read** (`messageRead` — always `null` on WANotifier)
  6. **Message failed** (`messageFailed`)
- **Delivery reconciliation for WANotifier must currently be performed manually using WANotifier's dashboard logs (`Analytics & Reports > Notifications`).**

---

## 5. Messaging API (Option A — Active for `funnel_link_reply`)

**Verified against official public documentation & live Postman testing (5/5 passed):**
- **Method & Endpoint:** `POST https://app.wanotifier.com/api/v1/messages`
- **Authentication:** `key` query parameter supplied from server-side `WANOTIFIER_API_KEY` (never exposed in logs, exceptions, frontend bundles, admin responses, or validation output).
- **Content-Type:** `application/json`.
- **Request Payload:**
  ```json
  {
    "recipient": { "whatsapp_number": "+919876543210" },
    "message": {
      "type": "text",
      "text": {
        "body": "Hi <name|there>, thank you for reaching out! Here is the link to view the introductory information and reserve your session seat:\n\n<trackedUrl>\n\nThanks,\nRajiv Mehta",
        "preview_url": false
      }
    }
  }
  ```
- **Tested Success Response:** HTTP 2xx JSON containing `"error": false`. Treated strictly as **provider acceptance**, never as confirmed delivery.
- **Error & Ambiguity Policy:**
  - HTTP `400`, `401`, `403`, `404`, `422`, or explicit `error: true` are permanent non-retryable rejections.
  - HTTP `408`, `429`, `5xx`, timeouts, network errors, malformed JSON, or HTTP 2xx missing `error: false` are classified as `uncertain_timeout` (`reconciliationRequired: true`, `retryable: false`, `dispatchState: 'uncertain_manual_review'`) — **no automatic retries** that could duplicate free-form messages. (WANotifier Messaging API docs do not guarantee definitive non-acceptance for every HTTP 429 response.)
  - **No template fallback:** Never invokes the externally approved Funnel Link Reply Marketing template or `WANOTIFIER_FUNNEL_WEBHOOK_URL` on expiry, error, missing credentials, or retry exhaustion.
- **Atomic Pre-Dispatch Fence & Crash-Recovery Trade-Off (`server/db.ts`, `server/wanotifierWebhook.ts`):**
  - Immediately before sending `POST /api/v1/messages`, `acquireWebhookDispatchFence()` atomically sets `recovery_payload.dispatchState = 'dispatch_started'`, `recovery_payload.dispatchOwner = <uuid>`, and `recovery_payload.recoverable = false` via a single conditional `UPDATE` (no DB transaction held open across HTTP).
  - If the DB fence fails, affects 0 rows, or has an ambiguous commit outcome, **no HTTP request is sent**.
  - Outcome updates are guarded by `expectedDispatchOwner` so stale workers cannot overwrite newer terminal or uncertain outcomes.
  - Distinct `X-Notifier-Delivery-Id` deliveries sharing the same documented `wa_message_id` are atomically deduplicated using `msg:<wa_message_id>` (`UNIQUE(provider, delivery_id)`).
  - A process crash after the fence commits leaves the event non-recoverable for auto-resend; `markStaleDispatchedWebhookEventsUncertain()` transitions stale `dispatch_started` and ambiguous historical (pre-fence) `processing` rows to `failed` / `uncertain_manual_review` after 2 minutes.
  - **Reliability trade-off:** Favors **at-most-once** dispatch (preventing duplicate free-form messages) over automatic retry whenever provider acceptance is uncertain. Exactly-once delivery is not claimed because WANotifier exposes no documented idempotency key for `/api/v1/messages`.
- **24-Hour Customer Service Window Enforcement (`server/wanotifierMessaging.ts`):**
  - Strictly requires an authenticated user-initiated `message.received` event with a valid, plausible timestamp (`data.message.created_datetime` or `data.message.timestamp`).
  - **Permanent Fixed IST Requirement:** WANotifier support confirmed that offset-free incoming webhook timestamps follow the timezone configured in the account's **My Accounts** section. The project permanently requires **`Asia/Kolkata` (IST, UTC+05:30, no DST)**, defined as a fixed code constant (`WANOTIFIER_ACCOUNT_TIMEZONE`) with no configurable environment variable, selector, or admin setting. The WANotifier account timezone must remain permanently aligned with IST.
  - Valid offset-free timestamps (e.g., `2026-12-22 15:30:00`) are interpreted in `Asia/Kolkata` and normalized to UTC (`2026-12-22T10:00:00.000Z`, service-window expiry `2026-12-23T10:00:00.000Z`). ISO-8601 timestamps with explicit offsets and valid Unix epoch integers are preserved without applying IST conversion twice. Strict calendar validation, plausibility checks, and fail-closed handling of missing/malformed timestamps remain enforced.
  - Window expires strictly at `inboundTimestampMs + 24h` (`nowMs >= expiresAtMs` is expired). `evaluateServiceWindowEligibility()` requires an already-normalized explicit-offset timestamp so dispatch and delayed recovery never double-convert or extend the window using webhook arrival, recovery, or retry time.
  - No documented programmatic service-window lookup endpoint exists; WANotifier's final acceptance/rejection remains authoritative.
- **Scoped Inbound Audit Evidence:** Stored in `webhook_events.recovery_payload.audit` (`sourceEventId`, `sourceMessageId`, `inboundTimestampRaw`, `inboundTimestampIso`, `inboundTimestampSource`, `inboundTimestampTimezoneSource`, `serviceWindowExpiresAtIso`, `replyPurpose: 'requested_funnel_link_reply'`, `recoverable`, `outcome`, `providerAccepted`, `deliveryConfirmed: false`).
- **Unresolved Provider Contract Limitations:**
  - Actual Advanced plan commercial terms and pricing commitments.
  - Availability and schema of asynchronous delivery-status webhooks (`sent`/`delivered`/`read`/`failed`/Meta `131049`).
