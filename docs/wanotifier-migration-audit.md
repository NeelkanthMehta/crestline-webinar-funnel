# Pre-Migration Technical Audit: AiSensy to WANotifier Advanced

**Repository:** `https://github.com/NeelkanthMehta/crestline-webinar-funnel` (`rajivs-forever-webinar-funnel`)  
**Audit Branch:** `feature/wanotifier-migration` (branched from `main` at `282bafb`)  
**Target Platform:** WANotifier Advanced (₹4,999/month)  
**Audit Date:** 2026-12-17  
**Scope:** Audit-only. No application code, configuration, database schema, or deployment settings were modified.

> [!NOTE]
> **Historical Pre-Migration Snapshot (Non-Operational):** This document records the repository state at `main @ 282bafb` prior to Phase 1 implementation, the **2026-12-19 Telegram DL revision**, and the **permanent retirement of AiSensy** on `feature/wanotifier-migration`. All `server/aisensy*.ts` files, `/api/webhooks/aisensy`, and `WHATSAPP_PROVIDER` have since been removed. For the authoritative current architecture, see [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md).

---

## 1. Executive Summary

The Crestline (*Rajiv's Forever*) webinar funnel is a TypeScript full-stack monolith (`server.ts` + `server/` + `src/`) backed by PostgreSQL (`pg` / NeonDB) and deployed as a single Node.js web service on Render (`render.yaml`).

AiSensy currently powers **five outbound WhatsApp template workflows** and **one inbound WhatsApp attribution webhook**:
1. **Inbound Funnel Link Reply** (`AISENSY_FUNNEL_CAMPAIGN`) — replies to inbound WhatsApp messages with a personalized tracked URL (`/?phone=...&ref=...`) and persists `[Ref:...]` tags in `whatsapp_referrals`.
2. **Downline Lead Alert** (`AISENSY_ALERT_CAMPAIGN`) — notifies an active sponsor-locked downline on WhatsApp when a prospect submits Step 1.
3. **Booking Confirmed** (`AISENSY_BOOKING_CAMPAIGN`) — confirms Cal ID 1-on-1 bookings and Webinar.gg registrations.
4. **30-Minute Video Drop-off Nudge** (`AISENSY_NUDGE_CAMPAIGN`) — cron-triggered nudge for leads who have not booked 30 minutes after Step 1 submission.
5. **24-Hour & 1-Hour Session Reminders** (`AISENSY_REMINDER_CAMPAIGN`) — cron-triggered reminders for upcoming Cal ID appointments and dynamic Webinar.gg sessions.

### Key Audit Findings
- **Baseline Test Suite Status (`main` @ `282bafb`):** Running `npm test` (`node --test server/__tests__/*.test.ts`) yields **13 passing and 4 failing tests**. Commit `282bafb` updated [`server/aisensyWebhook.ts`](../server/aisensyWebhook.ts#L688) to send 2 template parameters (`['Prospect', trackedUrl]`), whereas [`server/__tests__/aisensy-webhook.test.ts`](../server/__tests__/aisensy-webhook.test.ts#L295-L297) and [`server/__tests__/e2e-referral-journey.test.ts`](../server/__tests__/e2e-referral-journey.test.ts#L436-L440) still assert 1 parameter (`[trackedUrl]`).
- **No Native Opt-In or Opt-Out Enforcement:** Neither the database schema nor the Step 1 form captures explicit WhatsApp opt-in consent, and the inbound webhook does not process `STOP`/unsubscribe keywords.
- **Unauthenticated Inbound Webhook:** `POST /api/webhooks/aisensy` performs zero signature, token, or header verification (unlike `/api/webhooks/cal-id` and `/api/webinar-webhook`).
- **In-Memory Deduplication Only:** Webhook deduplication uses an in-memory `Map` (`recentDeliveries`), which resets on Render free-tier spin-downs or deploys.
- **India-Only Phone Normalization:** `normalizePhoneKey()` + `sendAiSensyTemplate()` strictly normalize 10-digit Indian numbers and prepend `91`, silently dropping non-Indian numbers.
- **Static Webinar Slots Have No Cron Reminders:** Webinar.gg static fallback slots (`slot_1` / `slot_2`) do not insert rows into `webinar_registrations`, so scheduled 24h/1h reminders only work for dynamic `WEBINAR_GG_SERIES_ID` sessions and Cal ID bookings with a timestamp.

---

## 2. Current AiSensy Integration Architecture

### 2.1 Outbound API Client, HTTP Contract & Authentication

All outbound WhatsApp messages pass through `sendAiSensyTemplate()` in [`server/aisensy.ts`](../server/aisensy.ts#L13-L62):

| Aspect | Verified Implementation | Citation |
| :--- | :--- | :--- |
| **API Endpoint** | `https://backend.aisensy.com/campaign/t1/api/v2` | [`server/aisensy.ts:10`](../server/aisensy.ts#L10) |
| **HTTP Method** | `POST` | [`server/aisensy.ts:36`](../server/aisensy.ts#L36) |
| **Request Headers** | `{ 'Content-Type': 'application/json' }` (no `Authorization` header) | [`server/aisensy.ts:37`](../server/aisensy.ts#L37) |
| **Authentication** | `process.env.AISENSY_API_KEY` sent in JSON request body field `apiKey` | [`server/aisensy.ts:19,39`](../server/aisensy.ts#L19) |
| **Payload Fields** | `{ apiKey, campaignName, destination, userName, templateParams }` | [`server/aisensy.ts:38-44`](../server/aisensy.ts#L38-L44) |
| **Destination Format** | `` `91${phoneKey}` `` where `phoneKey` is a 10-digit Indian national number from `normalizePhoneKey()` | [`server/aisensy.ts:23-26`](../server/aisensy.ts#L23-L26), [`server/db.ts:364-387`](../server/db.ts#L364-L387) |
| **User Name Fallback** | `userName?.trim() || 'Prospect'` | [`server/aisensy.ts:42`](../server/aisensy.ts#L42) |
| **Param Sanitization** | Each item trimmed; empty strings replaced with `'See details'` | [`server/aisensy.ts:27-30`](../server/aisensy.ts#L27-L30) |
| **Request Timeout** | `8_000` ms (`8s`) via `AbortController` | [`server/aisensy.ts:11,31-32,45,60`](../server/aisensy.ts#L11) |

**Phone Normalization Constraint ([`server/db.ts:364-387`](../server/db.ts#L364-L387)):** `normalizePhoneKey()` accepts only 10-digit numbers or Indian-prefixed numbers (`0`, `91`, `091`, `0091`) and returns `''` for anything else (including `0000000000` or international country codes). Meanwhile, Step 1 lead capture ([`server/leadCapture.ts:82`](../server/leadCapture.ts#L82)) accepts any 7–15 digit phone number, meaning non-Indian or malformed numbers stored in `leads.phone` silently fail (`return false`) when passed to `sendAiSensyTemplate()` ([`server/aisensy.ts:23-24`](../server/aisensy.ts#L23-L24)).

---

### 2.2 Campaign Names, Template Parameters & Outbound Triggers

Five environment variables map to five AiSensy API campaigns:

| Env Variable | Default Value | Trigger Route / Handler | Execution Mode | Recipient | `userName` | `templateParams` Order | Citations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `AISENSY_FUNNEL_CAMPAIGN` | `funnel_link_reply` | `POST /api/webhooks/aisensy` (`createAiSensyWebhookHandler`) | **Awaited** (`await sendTemplate(...)` before `200` response) | Inbound sender (`phoneKey`) | `'Prospect'` | `['Prospect', trackedUrl]` (2 params) | [`server.ts:373`](../server.ts#L373), [`server/aisensyWebhook.ts:586,684-689`](../server/aisensyWebhook.ts#L684-L689), [`.env.example:21`](../.env.example#L21), [`render.yaml:25-26`](../render.yaml#L25-L26) |
| `AISENSY_ALERT_CAMPAIGN` | `downline_lead_alert` | `POST /api/lead` & `POST /api/leads` (`createLeadCaptureHandler`) | **Fire-and-forget** (`void sendTemplate(...)`) | Matched active downline (`matchedSponsor.whatsapp_phone`) | `matchedSponsor.member_name` | `[name, String(age), location]` (3 params) | [`server.ts:370-371`](../server.ts#L370-L371), [`server/leadCapture.ts:41,188-195`](../server/leadCapture.ts#L188-L195), [`.env.example:20`](../.env.example#L20), [`render.yaml:27-28`](../render.yaml#L27-L28) |
| `AISENSY_BOOKING_CAMPAIGN` | `booking_confirmed` | **3 routes:**<br>1. `POST /api/webhooks/cal-id`<br>2. `POST /api/webinar-register` & `/api/webinar/register`<br>3. `POST /api/webinars/register` | **Fire-and-forget** (`void sendAiSensyTemplate(...)`) | `matchedLead.phone` | `matchedLead.name` | `[matchedLead.name, timeLabel, joinOrBookingUrl]` (3 params) | [`server.ts:550-555`](../server.ts#L550-L555), [`server.ts:1159-1170`](../server.ts#L1159-L1170), [`server/webinar.ts:652-657`](../server/webinar.ts#L652-L657), [`.env.example:22`](../.env.example#L22), [`render.yaml:31-32`](../render.yaml#L31-L32) |
| `AISENSY_NUDGE_CAMPAIGN` | `video_dropoff_nudge` | `GET /api/cron/run` | **Awaited sequentially**; DB flag set only if `delivered === true` | `lead.phone` | `lead.name` | `[lead.name]` (1 param) | [`server.ts:589-616`](../server.ts#L589-L616), [`.env.example:23`](../.env.example#L23), [`render.yaml:29-30`](../render.yaml#L29-L30) |
| `AISENSY_REMINDER_CAMPAIGN` | `session_reminder` | `GET /api/cron/run` | **Awaited sequentially**; DB flag set only if `delivered === true` | `booking.phone` | `booking.name` / `booking.full_name` | `[name, formatReminderTime(start), joinUrl]` (3 params) | [`server.ts:618-728`](../server.ts#L618-L728), [`.env.example:24`](../.env.example#L24), [`render.yaml:33-34`](../render.yaml#L33-L34) |

#### Detailed Outbound Trigger Notes
1. **Downline Lead Alert Scope Gap ([`server/leadCapture.ts:188-195`](../server/leadCapture.ts#L188-L195)):** The alert fires **only** during `POST /api/lead` when Priority 1 `sponsor_lock` matches an active downline with `whatsapp_phone`. Leads routed at booking time via Priority 2 fallback (`round_robin` or `city_match` inside `resolveLeadBookingRouting()`, [`server/db.ts:679-764`](../server/db.ts#L679-L764)) do **not** trigger a downline alert.
2. **Booking Confirmation (`AISENSY_BOOKING_CAMPAIGN`) Variants:**
   - Cal ID webhook ([`server.ts:545-555`](../server.ts#L545-L555)): `timeLabel` is IST-formatted `appointmentStart` (`formatReminderTime()`, [`server.ts:92-106`](../server.ts#L92-L106)) or `startRaw || 'Confirmed'`; URL is `joinUrl || config.CAL_ID_URL`.
   - Webinar.gg main registration ([`server.ts:1159-1170`](../server.ts#L1159-L1170)): fires only `if (matchedLead)`; `timeLabel` is `formatReminderTime(matchedDateTime)` (dynamic mode) or `slotLabel || 'Confirmed'` (static mode); URL is `joinUrl || config.WEBINAR_GG_URL`.
   - Webinar.gg Option A registration ([`server/webinar.ts:652-657`](../server/webinar.ts#L652-L657)): `timeLabel` is `webinarStartIst`; URL is `finalWebinarUrl`.
3. **`AISENSY_FUNNEL_CAMPAIGN` Param Drift:** Commit `282bafb` changed [`server/aisensyWebhook.ts:688`](../server/aisensyWebhook.ts#L688) from `[trackedUrl]` to `['Prospect', trackedUrl]`, breaking 4 assertions in [`server/__tests__/aisensy-webhook.test.ts`](../server/__tests__/aisensy-webhook.test.ts#L295-L297) and [`server/__tests__/e2e-referral-journey.test.ts`](../server/__tests__/e2e-referral-journey.test.ts#L436-L440).

---

### 2.3 Inbound Webhook Events, Payload Parsing & Security

The inbound endpoint is mounted at `POST /api/webhooks/aisensy` ([`server.ts:373`](../server.ts#L373)) using `createAiSensyWebhookHandler()` ([`server/aisensyWebhook.ts:581-705`](../server/aisensyWebhook.ts#L581-L705)).

- **Authentication:** **None.** Any caller able to reach `POST /api/webhooks/aisensy` can invoke it without a shared secret or HMAC signature (contrast with `CAL_ID_WEBHOOK_SECRET` at [`server.ts:382-426`](../server.ts#L382-L426) and `WEBINAR_GG_WEBHOOK_SECRET` at [`server/webinar.ts:672-719`](../server/webinar.ts#L672-L719)).
- **Accepted Body Formats:** JSON object or JSON string (`400` on invalid JSON or non-object, [`server/aisensyWebhook.ts:610-630`](../server/aisensyWebhook.ts#L610-L630)).
- **Supported Inbound Payload Structures:**
  - `collectWebhookRecords()` / `collectInboundRecords()` ([`server/aisensyWebhook.ts:143-196`](../server/aisensyWebhook.ts#L143-L196)) perform bounded BFS (max 200 objects, depth 12). `collectInboundRecords()` skips `NON_SENDER_BRANCHES` (`metadata`, `statuses`, `recipient`, `to`, `destination`, `bot`, `agent`, `business`, `account`, `owner`, `company`, `downline`, [`server/aisensyWebhook.ts:69-82`](../server/aisensyWebhook.ts#L69-L82)) so business/receiver numbers are not misidentified as the sender.
  - **Meta WhatsApp Cloud API nested format:** `entry[].changes[].value.{contacts[].wa_id, messages[].from, messages[].id, messages[].text.body | interactive.button_reply.title | image.caption}` ([`server/aisensyWebhook.ts:312-321,354-374,417-424`](../server/aisensyWebhook.ts#L312-L321), tested in [`server/__tests__/aisensy-webhook.test.ts:527-563,655-677`](../server/__tests__/aisensy-webhook.test.ts#L527-L563)).
  - **AiSensy wrapper format:** `{ topic: 'message.sender.user' | 'messages', data: { message: { id, sender: 'USER', phone_number, message_content: { text } } } }` or `{ payload: { messages: [...] } }` ([`server/aisensyWebhook.ts:323-329,376-380,455-477`](../server/aisensyWebhook.ts#L323-L329), tested in [`server/__tests__/aisensy-webhook.test.ts:268-278,624-645`](../server/__tests__/aisensy-webhook.test.ts#L268-L278)).
  - **Flat / custom connector payloads:** top-level `phone` + `message`, or `sender.whatsapp_phone` + `incoming_message` ([`server/aisensyWebhook.ts:15-67`](../server/aisensyWebhook.ts#L15-L67), tested in [`server/__tests__/aisensy-webhook.test.ts:329-332,687-692`](../server/__tests__/aisensy-webhook.test.ts#L687-L692)).
- **Missing/Invalid Phone Handling:** Logs warning with top-level keys and returns `200 { ok: true, warning: 'phone_not_found' }` ([`server/aisensyWebhook.ts:642-650`](../server/aisensyWebhook.ts#L642-L650)).

---

### 2.4 Referral Attribution Logic (WhatsApp -> Web Funnel -> Downline)

1. **Partner Link Generation ([`src/pages/PartnerGenerator.tsx:66-71`](../src/pages/PartnerGenerator.tsx#L66-L71)):**
   - Validates 12-digit numeric `memberId` via `GET /api/downlines/validate-member/:memberId` ([`server.ts:276-290`](../server.ts#L276-L290)).
   - Builds `https://wa.me/${cleanWaPhone}?text=${encodeURIComponent("${PREFILLED_MESSAGE} [Ref:${memberId}]")}` using `WHATSAPP_NUMBER` and `PREFILLED_MESSAGE` from `/api/config` (`app_meta` overrides `FUNNEL_WHATSAPP_NUMBER` / `FUNNEL_PREFILLED_MESSAGE`, [`server.ts:154-159`](../server.ts#L154-L159), [`server/db.ts:783-824`](../server/db.ts#L783-L824)).
   - Also provides a direct web link `${origin}/?ref=${memberId}` ([`src/pages/PartnerGenerator.tsx:72-74`](../src/pages/PartnerGenerator.tsx#L72-L74)).
2. **Inbound `[Ref:...]` Extraction ([`server/aisensyWebhook.ts:12-13,333-347,386-413`](../server/aisensyWebhook.ts#L333-L347)):**
   - `REF_TAG_REGEX` matches `[Ref:code]`, `Ref:[code]`, `Ref:code` case-insensitively (with optional spaces, and strips trailing sentence `.` on 12-digit IDs).
   - Validated via `normalizeRefId()` ([`server/db.ts:342-349`](../server/db.ts#L342-L349)): accepts 12-digit numeric IDs or `/^[A-Z0-9_-]{2,20}$/` excluding reserved tokens (`DIRECT`, `NULL`, `UNDEFINED`, `NONE`, `NAN`).
3. **Referral Persistence & Recovery ([`server/db.ts:530-575`](../server/db.ts#L530-L575), [`server/aisensyWebhook.ts:667-675`](../server/aisensyWebhook.ts#L667-L675)):**
   - If `parsedRefId !== 'DIRECT'`, `upsertWhatsAppReferral(rawPhone, effectiveRefId)` upserts `whatsapp_referrals` keyed by 10-digit `phone_key` (`schema.sql:119-125`). It never inserts or overwrites with `'DIRECT'`.
   - If a follow-up message omits a valid ref (`'DIRECT'`), `findWhatsAppReferralByPhone(phoneKey)` recovers the stored `ref_id`.
4. **Tracked Funnel Link Reply ([`server/aisensyWebhook.ts:555-565,677-689`](../server/aisensyWebhook.ts#L555-L565)):**
   - Constructs `${APP_URL}/?phone=${phoneKey}&ref=${effectiveRefId}` (default `APP_URL`: `https://crestline-webinar-funnel.onrender.com`, [`server/aisensyWebhook.ts:10`](../server/aisensyWebhook.ts#L10)) and sends it via `AISENSY_FUNNEL_CAMPAIGN`.
5. **Web Funnel Capture & Sponsor Lock ([`src/lib/funnel.ts:154-265`](../src/lib/funnel.ts#L154-L265), [`server/leadCapture.ts:91-116`](../server/leadCapture.ts#L91-L116)):**
   - `ProspectFunnel.tsx` reads `?phone=` and `?ref=` (persisted in `sessionStorage` with `try/catch` for in-app WebViews) and auto-fills the WhatsApp phone field ([`src/pages/ProspectFunnel.tsx:195,876-880`](../src/pages/ProspectFunnel.tsx#L876-L880)).
   - On `POST /api/lead`, if `sponsor_id`/`ref` is `'DIRECT'`, `createLeadCaptureHandler()` calls `findWhatsAppReferralByPhone(phone)` ([`server/leadCapture.ts:93-98`](../server/leadCapture.ts#L93-L98)) to recover the WhatsApp referral even if the prospect navigated to `/` without query parameters.
   - `findMatchingSponsorDownline(sponsorId, referralPhone)` ([`server/db.ts:491-524`](../server/db.ts#L491-L524)) matches active `downlines` by `sponsor_code`, 12-digit `member_id`, or `whatsapp_phone` and locks `assignment_source = 'sponsor_lock'`, surviving Priority 2 fallback routing (`resolveLeadBookingRouting()`, [`server/db.ts:679-764`](../server/db.ts#L679-L764)).

---

### 2.5 Reminder Scheduling & Database Flags

Automated nudges and reminders run inside `GET /api/cron/run` ([`server.ts:561-738`](../server.ts#L561-L738)):
- **Auth & Concurrency:** Requires `CRON_SECRET` in `x-cron-secret` header or `?secret=` query (`503` if unset, `401` on mismatch, [`server.ts:564-573`](../server.ts#L564-L573)). Acquires PostgreSQL session advisory lock `pg_try_advisory_lock(724190317::bigint)` (`409` if already running, [`server.ts:580-587,731-736`](../server.ts#L580-L587)).
- **Batch Limit:** `LIMIT 200` per query (nudges, `leads` appointments, `webinar_registrations`).
- **Database Columns & Flags ([`schema.sql:52-59,106-112`](../schema.sql#L52-L59)):**
  - `leads.dropoff_nudge_sent` (`BOOLEAN DEFAULT FALSE`): set `TRUE` after `AISENSY_NUDGE_CAMPAIGN` succeeds for rows with `booking_status = 'lead'` and `created_at::timestamptz <= NOW() - INTERVAL '30 minutes'` ([`server.ts:594-615`](../server.ts#L594-L615)).
  - `leads.appointment_start_at` (`TIMESTAMPTZ`), `leads.appointment_join_url` (`TEXT`), `leads.reminder_24h_sent` (`BOOLEAN DEFAULT FALSE`), `leads.reminder_1h_sent` (`BOOLEAN DEFAULT FALSE`): populated by `/api/webhooks/cal-id` ([`server.ts:520-542`](../server.ts#L520-L542)). Checked when `booking_status = 'booked'` and `appointment_start_at > NOW()` ([`server.ts:627-684`](../server.ts#L627-L684)).
  - `webinar_registrations.webinar_start_utc` (`TIMESTAMPTZ`), `webinar_url`, `reminder_24h_sent`, `reminder_1h_sent`: populated by dynamic `/api/webinar/register` ([`server.ts:1102-1128`](../server.ts#L1102-L1128)) and `/api/webinars/register` ([`server/webinar.ts:591-616`](../server/webinar.ts#L591-L616)). Checked when `webinar_start_utc > NOW()` ([`server.ts:695-728`](../server.ts#L695-L728)).
- **Window Logic Caveats ([`server.ts:660-683,705-727`](../server.ts#L660-L683)):**
  - Checks `if (remainingMs <= 1h && !reminder_1h_sent)` **else if** `remainingMs <= 24h && !reminder_24h_sent`. Bookings made `< 1h` before start only trigger the 1h reminder.
  - Because `appointment_start_at` is `NULL` for Webinar.gg registrations and `webinar_registrations` is skipped when `matchedDateTime` is `null` ([`server.ts:1102`](../server.ts#L1102)), **static Webinar.gg slots (`slot_1` / `slot_2`) never receive cron reminders**.

---

### 2.6 Retry & Error-Handling Behaviour

- **No Automatic Retries or Queueing:** `sendAiSensyTemplate()` ([`server/aisensy.ts:34-61`](../server/aisensy.ts#L34-L61)) makes a single HTTP `POST` with an `8s` timeout. Network failures, timeouts, and non-2xx responses log `console.warn` and return `false`.
- **Non-Blocking Behavior on Webhooks & Leads:**
  - `POST /api/lead`, `POST /api/webhooks/cal-id`, `POST /api/webinar/register`, and `POST /api/webinars/register` call `void sendAiSensyTemplate(...)` (fire-and-forget); upstream failures never fail the HTTP response.
  - `POST /api/webhooks/aisensy` awaits `sendTemplate(...)` and returns `200 { ok: true, ref, templateSent: false }` on failure ([`server/aisensyWebhook.ts:684-703`](../server/aisensyWebhook.ts#L684-L703), tested in [`server/__tests__/aisensy-webhook.test.ts:361-392`](../server/__tests__/aisensy-webhook.test.ts#L361-L392)).
  - `GET /api/cron/run` awaits each send sequentially and leaves `dropoff_nudge_sent` / `reminder_24h_sent` / `reminder_1h_sent` as `FALSE` when `sendAiSensyTemplate()` returns `false`, so the next 5-minute cron run automatically retries eligible rows ([`server.ts:609-615,654-657`](../server.ts#L609-L615)).

---

### 2.7 Duplicate Webhook Prevention

Implemented solely in-memory inside `createAiSensyWebhookHandler()` ([`server/aisensyWebhook.ts:587-607,653-665,691-697`](../server/aisensyWebhook.ts#L587-L607)):
- **Key Priority:**
  1. `msg:${messageId}` if `extractAiSensyMessageId()` finds `messages[].id`, `wamid`, `message_id`/`messageId`, `wa_message_id`, `msg_id`, or `message.id` ([`server/aisensyWebhook.ts:415-446`](../server/aisensyWebhook.ts#L415-L446)). TTL is `Math.max(dedupTtlMs, 600_000)` (10 minutes).
  2. Fallback: `content:${phoneKey}:${parsedRefId}:${messageText.trim().toLowerCase().slice(0, 200)}`. TTL is `dedupTtlMs` (`60_000` ms / 60 seconds).
- **Eviction:** Expired entries are pruned on read and swept when `recentDeliveries.size > 2000`.
- **Gap:** State is lost on Render free-tier sleep/restart or horizontal scaling, and only written *after* `sendTemplate()` completes (allowing concurrent duplicate bursts before the first request finishes).

---

### 2.8 Delivery / Read Status Handling

**Not stored or surfaced.** `isNonInboundAiSensyWebhook()` ([`server/aisensyWebhook.ts:480-553`](../server/aisensyWebhook.ts#L480-L553)) detects status/outbound callbacks via:
- Event hints matching `/(?:statuses|status|deliver|read|failed|ack|message-event|message\.sender\.api|outbound|sent|enqueued)/`
- Non-empty `statuses[]` without `messages[]`
- `direction === 'outbound' | 'outgoing'`
- `sender === 'API' | 'BOT' | 'SYSTEM'`
- `fromMe` / `isFromMe` / `is_from_me` truthy flags
- `status` / `messageStatus` in `['SENT', 'DELIVERED', 'READ', 'FAILED', 'ENQUEUED', 'SUBMITTED']`

All matching requests return `200 { ok: true, ignored: true }` ([`server/aisensyWebhook.ts:636-640`](../server/aisensyWebhook.ts#L636-L640)) without logging to PostgreSQL.

---

### 2.9 Existing Opt-In and Opt-Out Handling

**None implemented.**
- `schema.sql` and `server/db.ts` contain **no** consent columns (`opt_in`, `opt_in_at`, `opt_out`, `unsubscribed_at`) on `leads` or `whatsapp_referrals`.
- `src/pages/ProspectFunnel.tsx` has **no** WhatsApp opt-in checkbox. Step 1 displays helper text `"Include country code (e.g., 91 followed by your 10-digit number). Used only to share your webinar link."` ([`src/pages/ProspectFunnel.tsx:897-899`](../src/pages/ProspectFunnel.tsx#L897-L899)) and `"Your information stays private and is never sold."` ([`src/pages/ProspectFunnel.tsx:944`](../src/pages/ProspectFunnel.tsx#L944)); Step 3 mentions `"instant email & WhatsApp invite"` ([`src/pages/ProspectFunnel.tsx:1128`](../src/pages/ProspectFunnel.tsx#L1128)).
- `server/aisensyWebhook.ts` does **not** check inbound messages for `STOP` / `UNSUBSCRIBE` / opt-out keywords, and `/api/cron/run` sends nudges/reminders to all matching leads unconditionally.

---

### 2.10 Manual AiSensy Dashboard & External Operational Dependencies

Inferred from `README.md`, `.env.example`, `render.yaml`, and code:
1. **Connected WhatsApp Business API (WABA) Number:** Must match `FUNNEL_WHATSAPP_NUMBER` / `app_meta.funnel_whatsapp_number` ([`README.md:93,122`](../README.md#L93), [`.env.example:49-50`](../.env.example#L49-L50)).
2. **Five Pre-Approved Meta WhatsApp Templates + AiSensy API Campaigns:** Configured in AiSensy Dashboard under exact campaign names matching `AISENSY_FUNNEL_CAMPAIGN`, `AISENSY_ALERT_CAMPAIGN`, `AISENSY_BOOKING_CAMPAIGN`, `AISENSY_NUDGE_CAMPAIGN`, `AISENSY_REMINDER_CAMPAIGN` ([`README.md:83-88,122`](../README.md#L83-L88), [`render.yaml:25-34`](../render.yaml#L25-L34)).
3. **Inbound Webhook URL:** Configured in AiSensy Dashboard pointing to `https://<app-domain>/api/webhooks/aisensy` ([`README.md:131`](../README.md#L131)).
4. **External 5-Minute Cron Scheduler:** Invokes `GET /api/cron/run` with `x-cron-secret: <CRON_SECRET>` at least every 5 minutes ([`README.md:122,133`](../README.md#L122), [`AGENTS.md:15,46`](../AGENTS.md#L15)). Note that Render free-tier web services sleep after inactivity and take ~60s on cold start ([`README.md:122`](../README.md#L122)).

---

## 3. Dependency Inventory

| File / Module | Existing AiSensy Dependency | Business Workflow Affected | Proposed WANotifier Replacement | Required Change | Risk Level |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [`server/aisensy.ts`](../server/aisensy.ts) | `AISENSY_API_URL`, `AISENSY_API_KEY`, `sendAiSensyTemplate()` | All 5 outbound WhatsApp templates | New `server/wanotifier.ts` client (`sendWaNotifierNotification` / `sendWhatsAppTemplate`) | Replace endpoint, auth headers, and payload schema to match WANotifier API; retain non-blocking behavior and timeout | **High** |
| [`server/aisensyWebhook.ts`](../server/aisensyWebhook.ts) | `createAiSensyWebhookHandler`, `AISENSY_FUNNEL_CAMPAIGN`, unauthenticated payload parsing | Inbound WhatsApp `[Ref:...]` capture & tracked funnel URL reply | New/refactored `server/wanotifierWebhook.ts` supporting WANotifier inbound event format + auth | Verify WANotifier webhook secret/signature; adapt phone/message extraction; add `STOP` opt-out handling; keep `REF_TAG_REGEX` & `whatsapp_referrals` UPSERT | **High** |
| [`server.ts`](../server.ts#L25-L31,L373,L550-L728,L1159-L1170) | Imports `aisensy.ts` & `aisensyWebhook.ts`; mounts `POST /api/webhooks/aisensy`; triggers `AISENSY_BOOKING_CAMPAIGN`, `AISENSY_NUDGE_CAMPAIGN`, `AISENSY_REMINDER_CAMPAIGN` | Inbound webhook, Cal ID booking confirm, Webinar.gg confirm, Cron nudges & reminders | Import WANotifier client/webhook; mount `POST /api/webhooks/wanotifier` (optionally keep `/api/webhooks/aisensy` alias during cutover); swap campaign calls | Update imports, route mount, env var names, and opt-out filtering in `/api/cron/run` | **High** |
| [`server/leadCapture.ts`](../server/leadCapture.ts#L3,L24-L25,L39-L41,L188-L195) | `sendAiSensyTemplate` & `AISENSY_ALERT_CAMPAIGN` | Step 1 sponsor-locked downline WhatsApp lead alert | WANotifier outbound client & downline-alert notification config | Replace injected `sendAiSensyTemplate` / env var with WANotifier equivalent | **Medium** |
| [`server/webinar.ts`](../server/webinar.ts#L11,L652-L657) | `sendAiSensyTemplate` & `AISENSY_BOOKING_CAMPAIGN` | Option A `/api/webinars/register` booking confirmation | WANotifier outbound client & booking confirmation notification config | Replace `sendAiSensyTemplate` call with WANotifier equivalent | **Medium** |
| [`server/db.ts`](../server/db.ts) & [`schema.sql`](../schema.sql) | `whatsapp_referrals`, `leads` reminder flags, `webinar_registrations` reminder flags (no consent or dedup table) | Referral attribution, cron reminders, opt-in/opt-out & webhook dedup | Same PostgreSQL tables + recommended opt-in/opt-out columns & persistent message/dedup table | Add `whatsapp_opt_in`/`opt_out` state + persistent `webhook_dedup` / `whatsapp_logs` if required | **Medium** |
| [`.env.example`](../.env.example#L18-L24) & [`render.yaml`](../render.yaml#L23-L34) | `AISENSY_API_KEY` + 5 `AISENSY_*_CAMPAIGN` vars | Production & local server config | WANotifier API credentials, notification/template IDs, and webhook secret env vars | Replace AiSensy env vars in `.env.example` and `render.yaml` | **Low** |
| [`server/__tests__/aisensy-webhook.test.ts`](../server/__tests__/aisensy-webhook.test.ts) | Tests `createAiSensyWebhookHandler` & `backend.aisensy.com` payload (4 currently failing on `282bafb`) | Unit/HTTP test coverage for inbound webhook & outbound client | Updated webhook & outbound client test suite (plus WANotifier payload fixtures) | Update outbound payload assertions, add WANotifier webhook fixtures & auth tests | **Medium** |
| [`server/__tests__/e2e-referral-journey.test.ts`](../server/__tests__/e2e-referral-journey.test.ts) | Tests E2E flow via `/api/webhooks/aisensy` & `AISENSY_*` (failing at line 437 on `282bafb`) | Full referral -> lead -> sponsor-lock routing verification | Updated E2E suite using WANotifier webhook & client | Update mock fetch assertions, webhook path/payload, and env setup | **Medium** |
| [`src/pages/ProspectFunnel.tsx`](../src/pages/ProspectFunnel.tsx#L871-L900,L1128) | No AiSensy code; collects WhatsApp phone & displays `"instant email & WhatsApp invite"` | Lead capture & booking UI | Optional explicit WhatsApp opt-in checkbox if mandated by compliance | Add opt-in checkbox/disclosure only if required by Meta/WANotifier compliance | **Low** |
| [`src/pages/PartnerGenerator.tsx`](../src/pages/PartnerGenerator.tsx#L66-L71), [`src/pages/AdminDashboard.tsx`](../src/pages/AdminDashboard.tsx#L2548-L2583), [`src/lib/funnel.ts`](../src/lib/funnel.ts#L11,L48-L49) | Provider-agnostic `WHATSAPP_NUMBER` / `PREFILLED_MESSAGE` (`wa.me` links) | Downline link generation & Admin settings | Works unchanged if WABA phone number stays the same | Zero code change required (update `WHATSAPP_NUMBER` in `/admin` or env if phone number changes) | **Low** |
| [`README.md`](../README.md), [`AGENTS.md`](../AGENTS.md), [`.github/copilot-instructions.md`](../.github/copilot-instructions.md), [`.agents/skills/codebase-guide/SKILL.md`](../.agents/skills/codebase-guide/SKILL.md), [`.agents/skills/codebase-guide/references/api-and-schema.md`](../.agents/skills/codebase-guide/references/api-and-schema.md) | AiSensy references, file trees, env tables, and endpoint docs | Developer & agent onboarding | WANotifier docs & API/env references | Update documentation after implementation | **Low** |

---

## 4. Missing Information & Fact Classification

### A. What the Source Code Proves
1. Outbound WhatsApp delivery uses a single HTTP client (`sendAiSensyTemplate` in [`server/aisensy.ts`](../server/aisensy.ts)) calling `POST https://backend.aisensy.com/campaign/t1/api/v2` with `apiKey` in the JSON body and an `8s` timeout.
2. Exactly **5** distinct outbound campaign env vars exist: `AISENSY_FUNNEL_CAMPAIGN`, `AISENSY_ALERT_CAMPAIGN`, `AISENSY_BOOKING_CAMPAIGN`, `AISENSY_NUDGE_CAMPAIGN`, and `AISENSY_REMINDER_CAMPAIGN`.
3. `AISENSY_FUNNEL_CAMPAIGN` currently passes **2** template parameters (`['Prospect', trackedUrl]`, [`server/aisensyWebhook.ts:688`](../server/aisensyWebhook.ts#L688)); `AISENSY_NUDGE_CAMPAIGN` passes **1** (`[lead.name]`, [`server.ts:607`](../server.ts#L607)); and the other 3 campaigns pass **3** parameters each.
4. `normalizePhoneKey()` ([`server/db.ts:364-387`](../server/db.ts#L364-L387)) only accepts Indian 10-digit numbers (with optional `0`, `91`, `091`, `0091` prefixes), and `sendAiSensyTemplate()` prefixes `91`.
5. `POST /api/webhooks/aisensy` has no authentication, uses an in-memory `Map` for deduplication, ignores all delivery/read status callbacks, and has no `STOP`/opt-out handling.
6. `PartnerGenerator.tsx` and `AdminDashboard.tsx` do not call AiSensy APIs directly; they only store/render `WHATSAPP_NUMBER` and `PREFILLED_MESSAGE` to construct `https://wa.me/...` links containing `[Ref:<12-digit-ID>]`.
7. `npm test` currently fails 4 assertions due to the `['Prospect', trackedUrl]` change in commit `282bafb`.

### B. What Is Inferred
1. Based on `.env.example`, `render.yaml`, and `README.md`, AiSensy is currently configured with live Meta-approved templates named `funnel_link_reply`, `downline_lead_alert`, `booking_confirmed`, `video_dropoff_nudge`, and `session_reminder`, and an inbound webhook pointing to `https://<render-service>/api/webhooks/aisensy`.
2. Because `POST /api/webhooks/aisensy` accepts both Meta Cloud API nested payloads and AiSensy wrapper payloads, AiSensy's live webhook format in production was likely configured using one of those structures (though which exact shape is emitted by the live AiSensy account cannot be seen in the repo).
3. An external cron service (e.g., cron-job.org or GitHub Actions) is inferred to be calling `GET /api/cron/run` every 5 minutes in production, as instructed by `README.md:122,133`, because `render.yaml` defines only a `web` service and no `cron` service.

### C. What Requires Confirmation from the WANotifier Account or Documentation
*(Do not assume or invent WANotifier endpoints, payload shapes, headers, or plan limits.)*
1. **Transactional Notification / Template API Contract:** Exact REST API endpoint URL, HTTP method, authentication mechanism (header vs. query/body key), rate limits, and JSON payload schema for sending WhatsApp template notifications programmatically on WANotifier Advanced (₹4,999/month).
2. **Template Variable Mapping Syntax:** Whether WANotifier's API accepts an ordered array of positional parameters (like AiSensy's `templateParams: string[]`) or named/numbered key-value objects, and how `userName`/contact creation or upsert works during notification triggers.
3. **Contact Auto-Creation vs. Pre-Existing Contact Requirement:** Whether sending a transactional notification to a phone number automatically creates/updates the contact in WANotifier, or requires a separate Contacts API call first.
4. **Inbound Webhook Payload & Authentication:** Exact JSON payload structure emitted by WANotifier when a prospect sends an inbound WhatsApp message (including where sender phone, message text/button title, and `wamid`/message ID live), and whether WANotifier signs webhook requests (HMAC header or shared secret).
5. **Delivery / Read / Failure Status Webhooks:** Whether WANotifier emits separate status webhooks (and their schema) and whether failed template sends can be queried or retried.
6. **Built-In Opt-Out / Unsubscribe Handling & Automation Conflicts:** Whether WANotifier Advanced automatically suppresses outbound messages to contacts who reply `STOP`/opt out, and whether any WANotifier auto-reply/chatbot flows must be disabled or configured to avoid duplicate replies alongside our webhook handler.
7. **24-Hour Customer Service Window vs. Approved Templates:** Whether `funnel_link_reply` can/should remain a Meta Utility/Marketing template or use a session/text reply inside the 24-hour window in WANotifier.
8. **WABA / Phone Number Migration Eligibility:** Whether the existing WhatsApp Business phone number connected to AiSensy can be migrated via Embedded Signup (requiring disabling 2FA on the WABA in AiSensy/Meta) without downtime, or if a new number is being provisioned.

### D. What Requires Confirmation from the AiSensy Account
1. **Exact Live Template Definitions & Parameter Counts:** Confirm the actual approved Meta template text, category (Utility vs. Marketing), language, and `{{1}}..{{N}}` placeholders for all 5 campaigns — especially `funnel_link_reply` (1 parameter vs. 2 parameters after commit `282bafb`).
2. **Live Production Env Vars on Render:** Confirm current values of `AISENSY_API_KEY`, `AISENSY_*_CAMPAIGN`, `FUNNEL_WHATSAPP_NUMBER`, `APP_URL`, and `CRON_SECRET` in Render Dashboard (and whether `app_meta` in NeonDB overrides `FUNNEL_WHATSAPP_NUMBER` or `FUNNEL_PREFILLED_MESSAGE`).
3. **Active WABA Ownership & 2FA Status:** Confirm who holds Admin access to Meta Business Manager and AiSensy to disable 2FA and release/migrate the WABA phone number.
4. **Existing Contacts & Opt-In / Opt-Out List:** Export existing contacts, opt-out/blocked users, and active conversation history from AiSensy before disconnecting the WABA.
5. **Live Webhook Configuration & External Cron Provider:** Inspect the exact webhook URL and event subscriptions currently saved in AiSensy Dashboard, and identify which external cron service triggers `GET /api/cron/run`.

---

## 5. Summary & Recommended Implementation Sequence

### 5.1 Exact Number of Files Expected to Change
- **9 Core Code, Config & Test Files (minimum required for provider swap):**
  1. `server/aisensy.ts` *(replace with/rename to `server/wanotifier.ts`)*
  2. `server/aisensyWebhook.ts` *(replace with/rename to `server/wanotifierWebhook.ts`)*
  3. `server.ts`
  4. `server/leadCapture.ts`
  5. `server/webinar.ts`
  6. `.env.example`
  7. `render.yaml`
  8. `server/__tests__/aisensy-webhook.test.ts` *(update or rename for WANotifier)*
  9. `server/__tests__/e2e-referral-journey.test.ts`
- **+3 Recommended Compliance & Reliability Files (Schema + Step 1 Opt-In):**
  10. `server/db.ts`
  11. `schema.sql`
  12. `src/pages/ProspectFunnel.tsx`
- **+5 Documentation & Agent Reference Files:**
  13. `README.md`
  14. `AGENTS.md`
  15. `.github/copilot-instructions.md`
  16. `.agents/skills/codebase-guide/SKILL.md`
  17. `.agents/skills/codebase-guide/references/api-and-schema.md`
- **Total:** **17 files** (**9** core swap + **3** consent/persistence hardening + **5** docs).  
  *(Unchanged if WABA phone number is preserved: `src/pages/PartnerGenerator.tsx`, `src/pages/AdminDashboard.tsx`, `src/lib/funnel.ts`, `scripts/init-pg-schema.ts`, `package.json`.)*

### 5.2 Number of Templates / Notifications to Migrate
**5 templates / notifications** (mapping 1-to-1 to the 5 AiSensy campaign environment variables):
1. `funnel_link_reply` (Inbound WhatsApp reply with tracked URL — 2 params: `['Prospect', trackedUrl]` per current code, or 1 param `[trackedUrl]` pending AiSensy verification)
2. `downline_lead_alert` (New sponsor-locked lead alert to downline — 3 params: `[name, age, city]`)
3. `booking_confirmed` (Cal ID 1-on-1 & Webinar.gg confirmation — 3 params: `[name, dateTimeIST, joinOrBookingUrl]`)
4. `video_dropoff_nudge` (30-min drop-off nudge — 1 param: `[name]`)
5. `session_reminder` (24h & 1h reminder — 3 params: `[name, dateTimeIST, joinOrBookingUrl]`)

### 5.3 Critical Blockers
1. **Unverified WANotifier Advanced API & Webhook Schemas:** Implementation cannot safely write `server/wanotifier.ts` or `server/wanotifierWebhook.ts` until WANotifier's exact outbound notification endpoint, auth method, parameter format, and inbound webhook payload/signature spec are confirmed from official docs or the live WANotifier account.
2. **Baseline Test Failure on `main` (`282bafb`):** 4 of 17 tests in `npm test` currently fail due to `funnel_link_reply` changing from 1 to 2 parameters without updating tests. Must verify against the live AiSensy template before recreating it in WANotifier.
3. **Zero Opt-In / Opt-Out Tracking:** Migrating contacts and automating 30m/24h/1h outbound templates without recorded consent or `STOP` suppression risks Meta WABA quality degradation or account suspension.
4. **WABA Phone Number & Template Approval Lead Time:** Meta template review and WABA number migration (disabling 2FA in AiSensy/Meta Business Manager) must complete before cutover; otherwise all 5 outbound triggers fail.
5. **Unauthenticated Inbound Webhook & Ephemeral Dedup:** `POST /api/webhooks/aisensy` lacks secret/HMAC verification and relies on in-memory deduplication that resets on Render free-tier sleep.

### 5.4 Open Questions for WANotifier
1. What is the exact REST API endpoint, HTTP method, auth header/key format, and JSON payload schema for sending transactional template notifications on WANotifier Advanced (₹4,999/month)?
2. Does the notification trigger API accept positional `templateParams` arrays, or named/indexed variable maps, and does it auto-create contacts?
3. What is the exact JSON payload structure (and headers/signature mechanism) sent by WANotifier's inbound message webhook and delivery-status webhook?
4. Does WANotifier Advanced handle `STOP`/opt-out keywords automatically at the platform level and block future API-triggered notifications to opted-out numbers?
5. What are the per-second/per-minute API rate limits on WANotifier Advanced when `/api/cron/run` processes up to 200 sequential nudges/reminders?
6. Does WANotifier support migrating an existing WABA number from AiSensy via Embedded Signup without losing Meta template history, or must all 5 templates be newly submitted and approved under the WANotifier WABA?

### 5.5 Recommended Implementation Sequence
1. **Phase 1 — Discovery & Exports (Non-Code):** Inspect AiSensy live templates (confirm 1 vs. 2 params on `funnel_link_reply`), export AiSensy contacts & opt-outs, confirm WANotifier Advanced API/webhook specs, and record live Render env vars.
2. **Phase 2 — WANotifier Account & Meta Approvals:** Connect/migrate WABA phone number (or provision new number), submit and get Meta approval for all 5 templates in WANotifier, and obtain API credentials + webhook secret.
3. **Phase 3 — Database & Consent Foundation:** Add `whatsapp_opt_in` / `whatsapp_opt_out` state + persistent webhook deduplication/message log table to `server/db.ts` and `schema.sql`, and add Step 1 consent notice/checkbox in `ProspectFunnel.tsx` if required.
4. **Phase 4 — WANotifier Backend Integration:** Implement `server/wanotifier.ts` and `server/wanotifierWebhook.ts` (with webhook signature/secret auth, `STOP` keyword handling, and status logging); wire into `server.ts`, `server/leadCapture.ts`, and `server/webinar.ts` while temporarily keeping `/api/webhooks/aisensy` compatibility route if doing staged cutover.
5. **Phase 5 — Automated & Staging Tests:** Update `server/__tests__/aisensy-webhook.test.ts` and `server/__tests__/e2e-referral-journey.test.ts` (resolving the `282bafb` mismatch), run `npm run lint`, `npm test`, and `npm run build`, and test end-to-end against a staging Render service + test WhatsApp number.
6. **Phase 6 — Production Cutover & Cleanup:** Deploy WANotifier env vars to Render, switch WABA/webhook to WANotifier, verify live inbound `[Ref:...]` + all 5 outbound triggers + `/api/cron/run`, monitor 48 hours, then decommission legacy AiSensy routes/env vars and update repo docs.
