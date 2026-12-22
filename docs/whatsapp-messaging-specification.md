# Crestline Messaging Architecture Specification — Revised (WANotifier for Leads, Telegram for DLs)

**Repository:** `NeelkanthMehta/crestline-webinar-funnel`  
**Branch:** `feature/wanotifier-migration` (post-`669ec45` refactor)  
**Revision Date:** 2026-12-21  
**Timezone Standard:** `Asia/Kolkata` (IST, UTC+05:30 fixed offset) is a permanent project requirement for calendar-day calculations, display, and interpreting offset-free WANotifier incoming webhook timestamps (WANotifier **My Accounts** timezone must remain permanently aligned with IST; not configurable via env/admin). UTC is stored persistently in PostgreSQL (`TIMESTAMPTZ` / ISO-8601 `Z`).  
**AiSensy Status:** **PERMANENTLY RETIRED** on `feature/wanotifier-migration` (no `WHATSAPP_PROVIDER` selector, no AiSensy adapter/webhook/rollback).  
**Status Classification:** **AiSensy retirement, consent isolation, security fixes, channel-aware outbox refactoring, Telegram Bot API staging verification, and booking/reminder/reschedule corrections are IMPLEMENTED on this branch.** Only live WANotifier incoming/outgoing support escalation and production cutover remain pending.

> [!IMPORTANT]
> **Status Legend Used Throughout This Specification**
> - **Implemented on Branch (`feature/wanotifier-migration`):** WANotifier-only Lead WhatsApp (8 active Meta-approved workflows in `server/leadWhatsAppWorkflows.ts`), separate DL Telegram workflow registry (`server/dlTelegramWorkflows.ts`, 3 workflows), `blocked_provider_unavailable` safe state for unconfigured Telegram jobs (never delivered or silently discarded, refused on `confirm_sent`), AiSensy retirement, consent isolation, fail-closed security fixes, regenerated `docs/wanotifier-template-migration.xlsx`, additive outbox columns (`channel`, `recipient_role`, `destination_ref`), current modules (`leadWhatsAppWorkflows.ts`, `dlTelegramWorkflows.ts`, `notificationJobs.ts`, `notificationScheduler.ts`, `webhookUtils.ts`, `telegram*.ts`), Telegram staging verification, static Webinar.gg authoritative timestamp resolution (with safe non-duplicated TBD fallbacks and no guessed reminder timestamps), and idempotent fresh Lead confirmation on genuine Webinar.gg reschedules.
> - **Historical Sections Note:** Lower sections of this document (Sections 3–13) contain the **2026-12-19 pre-Phase-3 planning snapshot** retained for migration history; where filenames or status differ from Sections 1–2, Sections 1–2 and the current codebase are authoritative.
> - **Production Precaution:** Any currently live Render deployment running a pre-retirement commit may still depend on AiSensy until separate cutover verification completes.

> [!WARNING]
> **Explicit Scope Exclusions**
> - **No Telegram bot for Leads.** Leads stay exclusively on WhatsApp via **WANotifier** (AiSensy is permanently retired — no rollback provider).
> - **No WhatsApp fallback for Downline Leaders (DLs).** Telegram is the **exclusive** DL communication channel (both outbound and inbound). Assume every DL will install Telegram and activate the Crestline bot.
> - **No shared DL groups or broadcast groups.** Every DL communicates with Crestline exclusively in a **private 1-to-1 bot conversation**.
> - **No `REPLAY` or `JOIN` workflows** exist in Phase 1 (`JOIN` remains deferred to a separate future phase).

---

## 1. Definitive Channel Ownership

| Audience | Definitive Channel | Provider / Integration | Direction | Fallback Channel | Current Production State |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Leads / Prospects** (`lead`, `inbound_contact`) | **WhatsApp** | **WANotifier Advanced** (exclusive) | Outbound templates + inbound `[Ref:...]` / `STOP` / `START` webhook | **None** (AiSensy permanently retired) | Implemented on `feature/wanotifier-migration` (8 Meta-approved templates; live delivery issue escalated to WANotifier support) |
| **Downline Leaders (DLs)** (`downline`) | **Telegram** | **Dedicated Crestline Telegram Bot** (Bot API, HTTPS webhook) | Outbound operational alerts + inbound commands/messages/replies + automated responses | **None** (no WhatsApp fallback) | Implemented on `feature/wanotifier-migration` (`channel = 'telegram'`, 3 workflows); staging verification complete |

---

## 2. Complete Inventory of Lead and DL Workflows

Current codebase modules: `server/leadWhatsAppWorkflows.ts`, `server/dlTelegramWorkflows.ts`, `server/leadCapture.ts`, `server/notificationScheduler.ts`, `server/notificationJobs.ts`, `server/cronJobs.ts`, `server/wanotifier.ts`, `server/wanotifierWebhook.ts`, `server/telegram.ts`, `server/telegramConfig.ts`, `server/telegramWebhook.ts`, `server/telegramVerification.ts`, `server/webinarGg.ts`, `server/webinar.ts`, `server.ts`, `server/db.ts`, `src/pages/PartnerGenerator.tsx`, and `src/pages/AdminDashboard.tsx`.

### 2.1 Lead-Facing & Inbound Prospect Workflows (**WANotifier WhatsApp** — 8 Active Workflows)

| # | Workflow / Template ID | Category | Trigger / Source | Timing / Rule | Required Variables (`{{1}}..{{N}}`) | Consent Rule | Status |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `funnel_link_reply` | **Session Reply** (`POST /api/v1/messages`, Messaging API) | Inbound WhatsApp (`POST /api/webhooks/wanotifier`) | Immediate reply strictly inside verified 24h customer service window (`nowMs < inboundMs + 24h`; no template fallback) | Free-form text (`recipientName` optional neutral greeting `there`, `trackedUrl`, sender `Rajiv Mehta`, `preview_url: false`) | Opt-out / suppression / explicit declined-consent (`opt_in_status = FALSE`) fail closed; unknown consent allowed for single requested reply (does not grant general marketing opt-in) | **Active — Option A (Messaging API; externally approved Marketing template retained inactive)** |
| 2 | `crestline_nudge_01_gentle` | Marketing | `scheduleLeadNudgeSequence()` / `GET /api/cron/run` | `nudge_anchor_at + 30m` (expires `+24h`) | `firstName`, `resumeUrl` (2) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 3 | `crestline_nudge_02_interest` | Marketing | `scheduleLeadNudgeSequence()` / `GET /api/cron/run` | `nudge_anchor_at + 24h` (expires `+48h`) | `firstName`, `resumeUrl` (2) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 4 | `crestline_nudge_03_action` | Marketing | `scheduleLeadNudgeSequence()` / `GET /api/cron/run` | `nudge_anchor_at + 48h` (expires `+72h`) | `firstName`, `resumeUrl` (2) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 5 | `crestline_booking_confirmation_lead` | Utility | `handlePostBookingNotifications()` (`/api/webhooks/cal-id`, `/api/webinar/register`, `/api/webinar-register`, `/api/webinars/register`, `/api/webinar-webhook` reschedule) | Immediate on booking and on genuine reschedule (idempotent per `resched:<startEpochSec>`) | `leadName`, `eventDate`, `eventTime`, `venueOrMode`, `joinUrl` (5) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 6 | `crestline_reminder_booking` | Utility | `scheduleBookingReminders()` / `GET /api/cron/run` | 09:00 AM IST on `D+1, D+3, D+5...` when `calendarDaysBefore > 2` (expires `min(eventStart, 12:00 IST)`) | `leadName`, `eventDate`, `eventTime`, `joinUrl` (4) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 7 | `crestline_reminder_event_day` | Utility | `scheduleBookingReminders()` / `GET /api/cron/run` | 09:00 AM IST on event date (booked before 09:00 IST; skipped if preceding-day morning sent) | `leadName`, `eventDate`, `eventTime`, `joinUrl` (4) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |
| 8 | `crestline_reminder_final_lead` | Utility | `scheduleBookingReminders()` / `GET /api/cron/run` | `eventStartUtc - 60m` (expires `eventStartUtc`) | `leadName`, `eventDate`, `eventTime`, `joinUrl` (4) | Explicit Lead WA opt-in + not opted out/suppressed | **Active (Meta-approved)** |

> *Historical Note:* Retired legacy campaign names (`booking_confirmed`, `video_dropoff_nudge`, `session_reminder`) and `POST /api/webhooks/aisensy` are permanently removed from the active WANotifier contract (no rollback provider).

**Current Lead-facing booking, reminder, and rescheduling behavior:**
- `leads.nudge_anchor_at` preservation across duplicate submissions within 72h.
- Immediate cancellation of pending nudges on booking (`cancelPendingLeadNudges()`).
- Late-cron supersession (`superseded_by_later_stage`) & 72h expiry (`nudge_sequence_expired`).
- IST `Asia/Kolkata` calendar-day rules (`D > 2` alternate-day 09:00 AM IST, event-day 09:00 AM IST, max 1 morning reminder per Lead per IST day, final 60-min reminder).
- **Static Webinar.gg booking resolution (`POST /api/webinar/register` / `/api/webinar-register`):** Resolves authoritative `startUtc` from the Webinar.gg invite response or `GET /webinar/:id` (`fetchWebinarOccurrenceMetadata()` in `server/webinarGg.ts`). When resolved, formats `eventDate` and `eventTime` separately in IST, upserts `webinar_registrations`, and schedules the approved reminder cadence. When authoritative timestamp data is unavailable, never invents a timestamp, skips `webinar_registrations` upsert and reminder scheduling, and uses separate non-duplicated fallback/TBD labels (`resolveBookingDateTimeLabels()` in `server/notificationScheduler.ts`). Option A (`server/webinar.ts`) likewise never fabricates `new Date().toISOString()`.
- **Reschedule & cancellation reconciliation (Cal ID & Webinar.gg):** Genuine Webinar.gg start-time changes (via `POST /api/webinar-webhook` `webinar.rescheduled`/`webinar.updated`, `POST /api/webinar/register`, or `POST /api/webinars/register`) cancel outdated Lead reminders (and superseded DL T-60m reminders when 0 confirmed registrations remain at the old start time), update `webinar_registrations`, trigger a fresh booking confirmation for eligible opted-in Leads (idempotent via `:resched:<startEpochSec>`), and schedule replacement reminders. Duplicate webhooks or duplicate registrations with an unchanged `webinar_start_utc` are ignored without cancelling reminders or sending duplicate confirmations.

### 2.2 Downline Leader (DL) Workflows (Target Channel: **Dedicated Telegram Bot — Exclusive**)

All DL communication workflows discovered across the entire repository:

| # | Existing Workflow ID | Current Implementation (As-Is) | Trigger & Routing Scope | Current Payload Data | Known Code Issues / Gaps Discovered | Target Telegram Behavior |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| D1 | `downline_lead_alert` | WhatsApp via `server/leadCapture.ts:313-355` (`enqueueAndDispatchWhatsAppJob` / `notifyWhatsApp` / legacy `sendAiSensyTemplate`) | Fires **only** on Priority 1 `sponsor_lock` in `POST /api/lead` / `/api/leads` when `matchedSponsor.is_active && matchedSponsor.whatsapp_phone` | `leadName`, `age`, `location` | 1. **Gated on `whatsapp_phone`** — must switch to verified Telegram account.<br>2. **Omits `downlineId: matchedSponsor.id`** in `enqueueAndDispatchWhatsAppJob()` and `notifyWhatsApp()` (`server/leadCapture.ts:323-353`), leaving `downline_id = NULL` in jobs/logs.<br>3. Does not fire on Priority 2 fallback assignments (which occur at booking time and trigger D2). | Send private Telegram alert to verified DL (`telegram_chat_id`) when lead is sponsor-locked to that DL |
| D2 | `crestline_booking_confirmation_dl` | WhatsApp via `handlePostBookingNotifications()` (`server/whatsappScheduler.ts:668-721`) | Immediate on Cal ID webhook (`/api/webhooks/cal-id`), Webinar.gg registration (`/api/webinar/register`, `/api/webinar-register`, `/api/webinars/register`), and Cal ID reschedule (`rescheduleCalIdBookingAndReminders()`) | `participantName`, `participantMobile`, `participantEmail`, `eventName`, `eventDateTime`, `bookingRef` | Tightly coupled to `normalizeWhatsAppRecipient(dl.whatsapp_phone)` and `isDownlineConsentEligible()` (which reads phone-keyed `whatsapp_consents` / `whatsapp_opt_outs`). | Send private Telegram booking confirmation to verified responsible DL resolved from `leads.assigned_downline_id` |
| D3 | `crestline_reminder_final_dl` | WhatsApp via `scheduleBookingReminders()` (`server/whatsappScheduler.ts:877-939`) & `runWhatsAppCronCycle()` (`server/cronJobs.ts:278-312, 739-774, 967-1010`) | `eventStartUtc - 60m` for Cal ID (per lead) and Webinar.gg (batched per `(downline_id, webinar_id, startEpochSec)`, refreshing live confirmed participant count and stripping `?token=...` via `sanitizeDlWebinarJoinUrl()`) | `eventDate`, `eventTime`, `participantCount`, `joinUrl` (zero participant PII) | Coupled to `whatsapp_outbound_jobs`, `dl.whatsapp_phone`, and `isDownlineConsentEligible()`. Also cancelled when 0 confirmed Webinar.gg participants remain (`cancelBookingRemindersForLead()`). | Send private Telegram T-60m reminder to verified DL with live participant count and token-stripped URL |
| D4 | *(New — Inbound)* DL Bot Activation & Verification | **Does not exist yet** | DL opens official bot link and sends `/start` (or `/start <opaque_token>`) | Telegram `chat_id`, `from.id`, verification code/token | N/A (greenfield) | Initiate secure one-time identity verification; link Telegram account to `downlines.id` only after verification |
| D5 | *(New — Inbound)* DL Commands, Replies & Unsupported Messages | **Does not exist yet** | Inbound private Telegram message via `POST /api/webhooks/telegram` | Telegram update (`update_id`, `message.chat.id`, `message.from.id`, `message.text`) | N/A (greenfield) | Route supported commands (`/start`, `/stop`, `/status`, `/help`, `/reactivate`) to app logic; reply with clear help prompt for unsupported messages |
| D6 | *(Adjacent — Retained)* Partner Referral Link Generation | `src/pages/PartnerGenerator.tsx` + `GET /api/downlines/validate-member/:memberId` | DL visits `/?mode=partner`, enters 12-digit `member_id` | Generates **prospect-facing** `https://wa.me/<FUNNEL_WHATSAPP_NUMBER>?text=...[Ref:<memberId>]` and direct `/?ref=<memberId>` | **Not a DL notification.** Prospects still message Crestline's WhatsApp Business number. | **Keep unchanged** (prospect entry point stays WhatsApp) |
| D7 | *(Adjacent — Retained)* `downlines.whatsapp_phone` Matching | `findMatchingSponsorDownline()` (`server/db.ts:693-706`) | Matches prospect's Step 1 `referral_phone` to a DL | `downlines.whatsapp_phone` | Must **NOT** be removed when removing DL WhatsApp notifications! | **Keep column for attribution**; stop using it for DL messaging or identity auth |

**Confirmed:** Zero other DL outbound notification workflows exist in `server.ts`, `server/`, or `src/`. (`server/analytics.ts` and `AdminDashboard.tsx` only read `downlines` metadata/outcomes; `AdminDashboard.tsx:2262-2281` renders the existing `WA`/`STOP` toggle which will be replaced by Telegram activation status/controls in a future phase.)

---

## 3. Proposed Channel-Independent System Architecture

### 3.1 Layered Design (Target)

```mermaid
flowchart TD
    subgraph Triggers["Domain Triggers & Scheduler"]
        LeadCap["POST /api/lead(s)<br/>(server/leadCapture.ts)"]
        CalHook["POST /api/webhooks/cal-id<br/>(server.ts)"]
        WebReg["POST /api/webinar(s)/register<br/>(server.ts, server/webinar.ts)"]
        Cron["GET /api/cron/run<br/>(server/cronJobs.ts)"]
    end

    subgraph BizLogic["Channel-Independent Notification Logic"]
        Planner["Scheduling, Nudge, Reminder &<br/>Cancellation Rules<br/>(refactored scheduler)"]
        NotifSvc["Notification Service<br/>(channel router, eligibility,<br/>consent/activation guards, audit log)"]
    end

    subgraph Queue["Shared Durable Infrastructure (PostgreSQL)"]
        Outbox["Outbound Job Queue<br/>(UNIQUE job_key, retries, backoff,<br/>uncertain_timeout, cancellation)"]
        Audit["Message Attempts &<br/>Delivery Reconciliation Log"]
        WebhookLog["webhook_events<br/>(UNIQUE provider, delivery_id)"]
    end

    subgraph Adapters["Channel Adapters"]
        WA["WhatsApp Adapter<br/>(Leads Only)"]
        TG["Telegram Bot Adapter<br/>(DLs Only — Private 1:1)"]
    end

    subgraph Providers["External Messaging Providers"]
        WAN["WANotifier Advanced<br/>(target Lead WA)"]
        AIS["AiSensy<br/>(current prod & rollback)"]
        TGBot["Telegram Bot API<br/>(api.telegram.org)"]
    end

    subgraph Inbound["Provider-Specific Inbound Webhooks"]
        WANIn["POST /api/webhooks/wanotifier<br/>(X-Notifier-Signature HMAC)"]
        AISIn["POST /api/webhooks/aisensy<br/>(legacy rollback)"]
        TGIn["POST /api/webhooks/telegram<br/>(X-Telegram-Bot-Api-Secret-Token)"]
    end

    LeadCap --> Planner
    CalHook --> Planner
    WebReg --> Planner
    Cron --> Outbox
    Planner --> Outbox
    Outbox --> NotifSvc
    NotifSvc --> Audit
    NotifSvc -->|"recipient_role = lead / inbound_contact"| WA
    NotifSvc -->|"recipient_role = downline"| TG
    WA -->|"WHATSAPP_PROVIDER=wanotifier"| WAN
    WA -->|"WHATSAPP_PROVIDER=aisensy"| AIS
    TG --> TGBot
    WAN --> WANIn --> WebhookLog
    AIS --> AISIn --> WebhookLog
    TGBot --> TGIn --> WebhookLog
    WANIn -->|"Lead WA referral / STOP / START"| NotifSvc
    TGIn -->|"DL verify / commands / stop / reactivate"| NotifSvc
```

### 3.2 Key Architectural Boundaries

1. **Business logic & scheduling never call WANotifier or Telegram HTTP APIs directly.** Callers enqueue typed notification intents specifying `event/workflow`, `recipientRole` (`'lead' | 'inbound_contact' | 'downline'`), `recipientEntityId` (`leadId` or `downlineId`), and typed payload variables.
2. **Notification Service resolves the channel strictly from `recipientRole`:**
   - `'lead'` / `'inbound_contact'` -> WhatsApp channel adapter (which checks `WHATSAPP_PROVIDER`: `'aisensy' | 'wanotifier'`).
   - `'downline'` -> Telegram Bot adapter (exclusive; never falls back to WhatsApp).
3. **Shared Durable Job, Retry & Deduplication Infrastructure:**
   - One durable PostgreSQL outbox (`whatsapp_outbound_jobs` extended additively or migrated to a channel-agnostic schema — see Section 7) handles `UNIQUE(job_key)`, `scheduled_for`, `expires_at`, exponential retry backoff, stale `processing` lock recovery, `uncertain_timeout` safety (never auto-retry blindly on timeout), and cancellation on booking/reschedule/cancel.
   - `webhook_events` (`UNIQUE(provider, delivery_id)`) deduplicates inbound events for `'wanotifier'` and `'telegram'` (using `delivery_id = String(update.update_id)` for Telegram).
4. **Role-Isolated Consent/Eligibility Guards:**
   - Lead WhatsApp eligibility checks **only** Lead consent/opt-out tables.
   - DL Telegram eligibility checks **only** DL Telegram binding/activation/preference/opt-out state.
   - Neither path can read, overwrite, or suppress the other role's records, even when both share a phone number.

### 3.3 Files Expected to Change in Future Implementation

| File | Current Role | Future Required Change |
| :--- | :--- | :--- |
| `server/whatsappTemplates.ts` | 11 Phase 1 + 3 legacy WA workflows (incl. 3 DL workflows) | Remove `downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl` from WA registry (once Telegram ships); keep 8 Phase 1 + 3 legacy Lead workflows |
| `server/wanotifierConfigValidator.ts` | Validates all 11 Phase 1 WA workflows | Validate only the 8 Lead/inbound Phase 1 workflows (+ optional legacy Lead fallbacks) |
| `server/wanotifier.ts` | Outbound WANotifier client | Enforce `https://` in production runtime; remove DL template references if any |
| `server/wanotifierWebhook.ts` | Inbound WANotifier webhook | Scope `STOP`/`START`/unsubscribe handling strictly to Lead WA records; suppress only Lead WA pending jobs; fail-closed secret policy review |
| `server/aisensy.ts` & `server/aisensyWebhook.ts` | Current prod & rollback WA provider | Keep for Lead rollback; remove DL routing once Telegram cutover completes |
| `server/whatsapp.ts` | Single-channel WA send service | Refactor into channel adapter behind new channel-independent `server/notifications.ts` (and fix `checkOptOut` fail-open bug) |
| `server/notifications.ts` *(new)* | — | Channel-independent notification router (`recipientRole` -> WhatsApp adapter vs Telegram adapter), role-isolated eligibility guards, unified logging |
| `server/telegram.ts` *(new)* | — | Telegram Bot API outbound adapter (`sendMessage` to verified private `chat_id`, timeout/`uncertain_timeout` handling, retry classification for `429` `retry_after`, `403` bot blocked -> mark unreachable/suspended, HTML/Markdown escaping, redaction of bot token) |
| `server/telegramWebhook.ts` *(new)* | — | `POST /api/webhooks/telegram` handler: secret-token verification, `update_id` dedup, private-chat enforcement, identity verification, `/start`, `/stop`, `/reactivate`, `/status`, `/help` router, fallback reply for unsupported messages |
| `server/telegramVerification.ts` *(new)* | — | One-time verification token/code generation (CSPRNG + SHA-256 hash at rest), expiry, single-use consumption, duplicate binding prevention, rebinding flow |
| `server/whatsappJobs.ts` | WA-shaped durable outbox | Generalize to support `channel` (`'whatsapp' | 'telegram'`), nullable `phone_key` / `destination_phone` for Telegram jobs, and `destination_ref` (or `downline_id` resolution) |
| `server/whatsappScheduler.ts` | Coupled Lead+DL WA scheduler | Decouple DL calls from `normalizeWhatsAppRecipient`/`isDownlineConsentEligible`; route DL jobs via channel-independent dispatcher; scope `suppressPendingJobsForPhone()` strictly to `channel = 'whatsapp'` Lead workflows |
| `server/cronJobs.ts` | Cron loop processing due jobs + nudges + reminders | Route due jobs by `channel`; replace `isDownlineConsentEligible` with DL Telegram eligibility check; scope SQL `NOT EXISTS` consent/opt-out checks strictly to Lead WA |
| `server/leadCapture.ts` | Step 1 lead capture + `downline_lead_alert` | Remove `matchedSponsor.whatsapp_phone` gate; enqueue DL alert via channel-independent service with `downlineId: matchedSponsor.id` (fixing missing `downline_id` bug) |
| `server/webinar.ts` & `server.ts` | Routes, webhooks, admin APIs | Mount `POST /api/webhooks/telegram`; add admin DL Telegram verification-link generation, status, and unlink/rebind endpoints; update `/api/admin/whatsapp-jobs` (or add `/api/admin/notification-jobs`) for Telegram jobs; handle `DELETE /api/admin/downlines/:id` FK behavior |
| `server/db.ts` & `schema.sql` | Schema, migrations, consent helpers | Isolate `whatsapp_consents` / `whatsapp_opt_outs` to Lead WA only; add Telegram binding/verification/audit tables & outbox `channel` column (see Section 7) |
| `src/pages/AdminDashboard.tsx` | Downlines `WA`/`STOP` checkbox + WA outbox UI | Replace DL `WA` checkbox with Telegram status (`Unverified` / `Active` / `Paused (/stop)` / `Bot Blocked`), **Generate Verification Link/Code** button, and **Unlink/Rebind** action; show channel column in notification jobs reconciliation tab |
| `.env.example` & `render.yaml` | Env templates & Render blueprint | Add `TELEGRAM_*` vars (bot token & webhook secret as `sync: false`); remove DL `WANOTIFIER_*` vars after migration; keep `WHATSAPP_PROVIDER="aisensy"` until Lead cutover |
| `server/__tests__/*.test.ts` | 11 existing mocked test suites | Update DL-on-WhatsApp expectations and add Telegram/isolation/security suites (see Section 10) |

---

## 4. DL Telegram Activation & Secure Identity-Verification Flow

Because Telegram forbids a bot from initiating a private conversation until the user starts the bot, every DL must complete activation and identity verification before receiving any operational notification.

### 4.1 Step-by-Step Activation Flow

```mermaid
sequenceDiagram
    actor Admin as Crestline Admin (/admin)
    actor DL as Downline Leader
    participant API as Crestline Backend
    participant DB as PostgreSQL
    participant TG as Telegram Bot API

    Admin->>API: Generate activation link/code for downline_id
    API->>DB: Create hashed one-time token (TTL, downline_id, unused)
    API-->>Admin: One-time deep link t.me/<bot>?start=<opaque_code> & manual code
    Admin-->>DL: Share official bot link & one-time verification code privately
    DL->>TG: Opens bot & taps Start (/start <opaque_code>)
    TG->>API: POST /api/webhooks/telegram (update_id, chat.type=private, from.id, chat.id, text)
    API->>API: Verify X-Telegram-Bot-Api-Secret-Token (timingSafeEqual)
    API->>DB: Deduplicate webhook_events ('telegram', update_id)
    API->>DB: Verify token hash exists, unused, unexpired; lock row FOR UPDATE
    alt Token valid & Telegram user/chat not bound to another DL
        API->>DB: Atomic TX: mark token consumed, bind downline_id <-> telegram_user_id & telegram_chat_id, set activated_at, opt_out=FALSE (unless prior explicit opt-out requires confirmation), write audit event
        API->>TG: sendMessage ("Verified! You are linked as <DL Code>. Notifications are active. Send /stop anytime to pause.")
    else Token invalid, expired, used, or already bound elsewhere
        API->>DB: Log verification failure audit event (no PII/token leakage)
        API->>TG: sendMessage (generic safe error; instruct DL to request a new link from Admin)
    end
```

### 4.2 Security & Lifecycle Rules (Mandatory)

1. **No weak identity matching:** Never identify or link a DL solely by Telegram `@username`, display name, or phone number (usernames are mutable, display names can be spoofed, and contact sharing alone is not proof of authorized DL roster membership).
2. **One-time token/code generation & storage:**
   - Generate with `crypto.randomBytes(24)` (URL-safe base64url, >=192 bits entropy for deep links) or a CSPRNG short alphanumeric manual fallback code (high-entropy, rate-limited per `chat_id`).
   - Store **only a SHA-256 hash** (`token_hash`) in PostgreSQL — never store plaintext verification tokens in DB or logs.
   - Deep link format: `https://t.me/<TELEGRAM_BOT_USERNAME>?start=<token>` (note Telegram limits `/start` payloads to **64 characters**, charset `[A-Za-z0-9_-]`).
   - If DL opens `/start` without a payload, the bot prompts them to either use the personal activation link from Crestline Admin or enter their one-time code (rate-limited, e.g., max 5 failed attempts per `chat_id` per hour before temporary cooldown).
3. **Verification expiry:** Default TTL = **24 hours** (configurable via `TELEGRAM_VERIFICATION_TTL_MINUTES`, bounded e.g. `15..10080`). Generating a new token for a DL **revokes** all previous unused tokens for that `downline_id`.
4. **One-time consumption:** Consume tokens inside a PostgreSQL transaction using `SELECT ... FOR UPDATE` and set `consumed_at = NOW()` and `consumed_by_telegram_user_id`. A second attempt with the same token fails cleanly with a generic error.
5. **Chat ID & user ID mapping:**
   - Store both `telegram_user_id` (`BIGINT`) and `telegram_chat_id` (`BIGINT`) — for private 1:1 chats they match today, while storing both protects against future API semantics and enforces exact sender checks.
   - Store `telegram_username` (optional display metadata only — never used for auth or lookup).
6. **Duplicate account binding prevention:**
   - Enforce DB-level `UNIQUE` constraints on **active** bindings:
     - One active Telegram account per `downline_id` (`UNIQUE (downline_id)` on active row).
     - One active `downline_id` per `telegram_user_id` (`UNIQUE (telegram_user_id)` on active row).
     - One active `downline_id` per `telegram_chat_id` (`UNIQUE (telegram_chat_id)` on active row).
   - If a Telegram user tries to verify a second DL account while already bound to DL A, reject the binding (`ALREADY_BOUND`) and require Admin unlink/rebind.
7. **Account changes & rebinding:**
   - **Admin-initiated unlink/rebind:** Revokes the existing binding (setting `unbound_at`, `status = 'unbound'`, preserving audit history), cancels or pauses pending Telegram jobs for the old `chat_id` so no lead PII leaks to the old device/account, and issues a fresh one-time token for the new Telegram account.
   - **Inactive/deleted DL:** Setting `downlines.is_active = FALSE` blocks operational notifications immediately (routing stops too). Deleting a DL must revoke/cascade bindings and cancel pending Telegram jobs.
8. **Cross-DL authorization & isolation:**
   - Every inbound Telegram command or reply resolves `downline_id` **strictly** from the verified active `(telegram_user_id, telegram_chat_id)` DB mapping — never from command arguments (e.g., `/status DL02` must NOT expose DL02's data to DL01).
   - Return generic authorization error for unbound/unverified chats without revealing whether a given `sponsor_code` or lead exists.

---

## 5. Inbound and Outbound Telegram Message Flows

### 5.1 Outbound Flows (Crestline -> Individual DL)

- **Destination:** Private 1:1 chat (`chat_id = activeBinding.telegram_chat_id`). Reject sending if `chat_id` is negative (Telegram group/supergroup/channel IDs are negative integers) or if `downline_id` has no active, verified, non-opted-out binding.
- **Eligibility gate (all required before calling Telegram API):**
  1. `downlines.is_active === true`
  2. Active verified Telegram binding exists (`verified_at IS NOT NULL`, `status = 'active'`)
  3. `notifications_enabled === true` AND `opted_out === false`
  4. Job has not expired or been cancelled (`expires_at`, lead/booking still valid)
- **Message formatting & PII hygiene:**
  - Escape dynamic values when using Telegram `parse_mode: 'HTML'` (or send plain text where rich formatting isn't needed).
  - Never include bot tokens, webhook secrets, or another participant's one-time Webinar.gg `?token=...` in DL messages.
  - Respect Telegram `4096`-character message limit.
- **Error classification:**
  - `200 { ok: true, result.message_id }` -> `accepted` (store `provider_message_id = String(result.message_id)`). *(Note: Telegram Bot API confirms server acceptance/chat delivery into the user's cloud chat, not read receipts.)*
  - `429` with `parameters.retry_after` -> `failed_retryable`, respect `retry_after` seconds.
  - `403 Forbidden` (bot blocked by user / user deactivated) -> `rejected_permanent`, update binding status to `'blocked'` (or `notifications_enabled = false`), write audit event, stop future sends until DL re-activates.
  - `400 Bad Request` -> `rejected_permanent` (log sanitized error; never log request URL containing bot token).
  - `5xx` / network error -> `failed_transient` (exponential backoff).
  - Request timeout (`AbortError` / `TimeoutError`) -> `uncertain_timeout`, **no automatic blind retry** (reconcile via Admin UI).

### 5.2 Inbound Flows (DL -> Crestline -> Automated Response)

- **Endpoint:** `POST /api/webhooks/telegram` (mounted cleanly with `express.json` or `express.raw` + secret header check).
- **Private chat enforcement:** Ignore or politely reject non-private updates (`message.chat.type !== 'private'`, `channel_post`, `my_chat_member` group adds — optionally leave group or log ignored).
- **Supported commands & automated responses:**

| Command / Input | Allowed State | Behavior | Response |
| :--- | :--- | :--- | :--- |
| `/start <token>` | Unbound / Rebinding | Validate one-time SHA-256 token hash, expiry, single-use, uniqueness; bind DL account | Confirmation with DL `sponsor_code` + command list, OR generic invalid/expired error |
| `/start` (no token) | Unbound | Prompt for activation link or one-time code | Instructions to tap personal link from Admin or reply with code |
| `/start` (no token) | Bound & **active** | Idempotent greeting | Status summary + available commands |
| `/start` (no token) | Bound & **opted out (`/stop`)** | **DO NOT silently re-enable notifications!** | Inform DL that notifications are paused due to prior `/stop`, and instruct them to send `/reactivate` (or tap confirmation button) to explicitly opt back in |
| `/stop` | Bound | Suspend DL Telegram notifications (`opted_out = TRUE`, `notifications_enabled = FALSE`), record audit event, suppress pending DL Telegram jobs **only** (never affect any Lead WA record) | Confirm notifications are paused and explain `/reactivate` to resume |
| `/reactivate` *(or explicit inline confirm callback)* | Bound & opted out | Clear DL Telegram opt-out (`opted_out = FALSE`, `notifications_enabled = TRUE`), write audit event (`reactivated_by_dl`), reset/resume eligibility for **future** notifications only (never resend cancelled historical alerts) | Confirm DL Telegram notifications are active again |
| `/status` | Bound & verified | Read-only status for **this DL only** (using resolved `downline_id`) | Display DL `sponsor_code`, active/paused status, notification preference |
| `/help` | Any private chat | Safe help text (does not leak internal details to unbound users) | List of supported commands |
| One-time code text (no `/start`) | Unbound & not rate-limited | Attempt verification against active unexpired unused token hash | Same as `/start <token>` |
| **Any unsupported command or free-text message** | Bound or Unbound | Never fail silently; write minimal audit log without storing unnecessary sensitive text | Concise automated response stating message isn't supported yet + list of supported commands (`/status`, `/stop`, `/reactivate`, `/help`) |

- **Webhook ACK contract:** Telegram expects HTTP `2xx` promptly (retries failing deliveries with backoff). Persist the inbound `webhook_events` row and state change first; dispatch the automated reply via Telegram API cleanly (bounded timeout, non-crashing error handling).

---

## 6. Consent, Opt-Out, and Reactivation Rules

### 6.1 Completely Independent State Matrix

| State Dimension | Role | Channel | Authoritative Store (Target) | Can Affect Other Role? |
| :--- | :--- | :--- | :--- | :---: |
| **Lead WhatsApp Consent** | Lead | WhatsApp | `whatsapp_consents` (Lead-only!) + `leads.whatsapp_opt_in*` | **NO** |
| **Lead WhatsApp Opt-Out** | Lead | WhatsApp | `whatsapp_opt_outs` (Lead-only!) + `leads.whatsapp_opt_out*` / `whatsapp_suppressed` | **NO** |
| **DL Telegram Activation** | DL | Telegram | `dl_telegram_accounts` (`verified_at`, `telegram_user_id`, `telegram_chat_id`, `status`) | **NO** |
| **DL Telegram Notification Preference** | DL | Telegram | `dl_telegram_accounts.notifications_enabled` | **NO** |
| **DL Telegram Opt-Out** | DL | Telegram | `dl_telegram_accounts.opted_out`, `opted_out_at`, `opt_out_reason` + audit table | **NO** |

**Hard Isolation Rules:**
1. Completing Telegram activation **never** creates or modifies `whatsapp_consents`, `whatsapp_opt_outs`, or `leads.whatsapp_opt_in`.
2. Granting or revoking Lead WhatsApp consent **never** activates, pauses, or opts out a DL's Telegram account.
3. Sending `STOP` on WhatsApp (Lead channel) **never** pauses DL Telegram notifications and **never** cancels pending DL Telegram jobs.
4. Sending `/stop` on Telegram (DL channel) **never** sets `whatsapp_opt_outs`, `whatsapp_consents`, or `leads.whatsapp_opt_out`, and **never** cancels pending Lead WhatsApp jobs.
5. Sending `/start` on Telegram after `/stop` **never** silently overrides an explicit opt-out — the DL must send `/reactivate` (or confirm via an explicit inline confirmation button) to re-enable notifications.
6. Every activation, opt-out, reactivation, bot-block, unlink, and admin pause writes an **append-only audit record** (`dl_telegram_audit_events`).

### 6.2 Remediation of Existing Shared Phone-Keyed Consent Bugs

Inspection of the current codebase (`feature/wanotifier-migration` @ `1cc823a`) uncovered **seven concrete cross-role pollution risks** that **must** be fixed during implementation:

1. **`recordWhatsAppOptOut()` (`server/db.ts:765-833`):** Cascades any phone-keyed opt-out into **both** `leads` AND `downlines`. *Fix:* Stop cascading to `downlines` (Lead WA opt-out is Lead-only).
2. **`clearWhatsAppOptOut()` (`server/db.ts:838-897`):** On inbound WhatsApp `START`/`RESTART`, sets `whatsapp_consents.opt_in_status = TRUE` with `consent_source = 'inbound_whatsapp_start'` and updates **both** `leads` AND `downlines` (`OR whatsapp_opt_in IS DISTINCT FROM TRUE` — silently opting in previously unconsented DLs!). *Fix:* Remove `downlines` update completely; require explicit role-scoped reactivation.
3. **`recordDownlineConsent()` (`server/db.ts:951-969`):** Writes `consent_source = 'admin_verified_dl_opt_in'` into the shared `phone_key` primary-key row of `whatsapp_consents`, **overwriting** an existing Lead's `web_lead_form` consent row (which then fails the Lead check `!DL_ONLY_CONSENT_SOURCES.has(source)`!). *Fix:* Retire DL WhatsApp consent writes into `whatsapp_consents`; DL preferences live solely in `dl_telegram_accounts`.
4. **`recordLeadConsentAtCapture()` (`server/db.ts:1070-1195`):** Reads/writes the shared `whatsapp_consents` row keyed only by `phone_key` — an unconsented Lead submission (`optInRequested = false`) overwrites `opt_in_status = FALSE`, and an opted-in Lead overwrites `consent_source = 'web_lead_form'`. *Fix:* Once DL leaves `whatsapp_consents`, that table becomes cleanly 100% Lead-only.
5. **`checkWhatsAppConsentAndSuppression()` (`server/db.ts:1271-1414`):** `'inbound_whatsapp_start'` is in **neither** `LEAD_ONLY_CONSENT_SOURCES` nor `DL_ONLY_CONSENT_SOURCES`, so it passes **both** role checks! *Fix:* Remove the `downline` branch once DL moves to Telegram (and explicitly allowlist Lead sources).
6. **`suppressPendingJobsForPhone()` (`server/whatsappScheduler.ts:474-495`):** Suppresses **all** pending/retryable rows in `whatsapp_outbound_jobs` matching `phone_key = $1` with no `channel` or `workflow` filter. *Fix:* Filter strictly by `channel = 'whatsapp'` (and Lead/inbound workflows only) so a Lead `STOP` never suppresses a DL job even if phones match.
7. **`server/db.ts` `syncProviderContactSubscription()` (lines 1220-1269) & `server/consentReconciliation.ts` (lines 166-292):** Both invoke `recordWhatsAppOptOut()`, which currently cascades to `downlines`. Automatically resolved once #1 is fixed.

---

## 7. Database Changes Required (Additive — NOT Applied Yet)

All future changes must be implemented idempotently (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) in **both** `server/db.ts` (`initDb()`) and `schema.sql`, plus a dedicated additive migration script (e.g., `scripts/migrate-telegram-and-channels.ts`). Do **not** drop legacy DL WhatsApp columns until post-cutover cleanup.

### 7.1 New Tables

1. **`dl_telegram_accounts`** — Exclusive authoritative mapping & consent/preference state for DL Telegram communication:
   - `id SERIAL PRIMARY KEY`
   - `downline_id INTEGER NOT NULL REFERENCES downlines(id) ON DELETE CASCADE`
   - `telegram_user_id BIGINT NOT NULL`
   - `telegram_chat_id BIGINT NOT NULL`
   - `telegram_username TEXT DEFAULT NULL` *(display metadata only, never used for auth)*
   - `status TEXT NOT NULL DEFAULT 'active'` *(CHECK: `'active' | 'blocked' | 'unbound'`)*
   - `notifications_enabled BOOLEAN NOT NULL DEFAULT TRUE`
   - `opted_out BOOLEAN NOT NULL DEFAULT FALSE`
   - `opted_out_at TIMESTAMPTZ DEFAULT NULL`
   - `opt_out_reason TEXT DEFAULT NULL`
   - `verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - `verification_token_id INTEGER DEFAULT NULL`
   - `reactivated_at TIMESTAMPTZ DEFAULT NULL`
   - `unbound_at TIMESTAMPTZ DEFAULT NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Partial unique indexes** (duplicate binding prevention on active/blocked rows, allowing history on `'unbound'`):
     - `CREATE UNIQUE INDEX ... ON dl_telegram_accounts(downline_id) WHERE status <> 'unbound'`
     - `CREATE UNIQUE INDEX ... ON dl_telegram_accounts(telegram_user_id) WHERE status <> 'unbound'`
     - `CREATE UNIQUE INDEX ... ON dl_telegram_accounts(telegram_chat_id) WHERE status <> 'unbound'`

2. **`dl_telegram_verification_tokens`** — One-time activation codes/links:
   - `id SERIAL PRIMARY KEY`
   - `downline_id INTEGER NOT NULL REFERENCES downlines(id) ON DELETE CASCADE`
   - `token_hash TEXT NOT NULL UNIQUE` *(SHA-256 hex of opaque token/code; plaintext never stored)*
   - `code_hint TEXT DEFAULT NULL` *(optional masked display prefix/suffix for admin reference)*
   - `created_by TEXT DEFAULT 'admin'`
   - `expires_at TIMESTAMPTZ NOT NULL`
   - `consumed_at TIMESTAMPTZ DEFAULT NULL`
   - `consumed_by_telegram_user_id BIGINT DEFAULT NULL`
   - `revoked_at TIMESTAMPTZ DEFAULT NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - Index on `(downline_id, expires_at)` where `consumed_at IS NULL AND revoked_at IS NULL`.

3. **`dl_telegram_audit_events`** — Append-only compliance & security audit trail:
   - `id SERIAL PRIMARY KEY`
   - `downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL`
   - `telegram_account_id INTEGER REFERENCES dl_telegram_accounts(id) ON DELETE SET NULL`
   - `telegram_user_id BIGINT DEFAULT NULL`
   - `telegram_chat_id BIGINT DEFAULT NULL`
   - `event_type TEXT NOT NULL` *(e.g. `'token_created'`, `'token_revoked'`, `'verification_succeeded'`, `'verification_failed'`, `'opt_out_stop'`, `'reactivation_requested'`, `'reactivated'`, `'bot_blocked'`, `'admin_paused'`, `'admin_resumed'`, `'admin_unbound'`, `'unsupported_message'`)*
   - `actor TEXT NOT NULL` *(`'dl' | 'admin' | 'system'`)*
   - `telegram_update_id TEXT DEFAULT NULL`
   - `details JSONB NOT NULL DEFAULT '{}'::jsonb` *(sanitized — never tokens or secrets)*
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

4. **Optional (Recommended) Rate-Limit State:**
   - Either reuse a small `dl_telegram_verification_attempts` table (`telegram_chat_id`, `attempted_at`, `success`) so brute-force limits survive Render restarts/sleep, rather than in-memory `Map`.

### 7.2 Additive Changes to Existing Tables

1. **`whatsapp_outbound_jobs`** (shared durable outbox — or future rename view):
   - Add `channel TEXT NOT NULL DEFAULT 'whatsapp'` (`'whatsapp' | 'telegram'`).
   - Add `recipient_role TEXT NOT NULL DEFAULT 'lead'` (`'lead' | 'inbound_contact' | 'downline'`).
   - Add `destination_ref TEXT DEFAULT NULL` *(stores `telegram_chat_id` as string for Telegram jobs; `phone_key` / `destination_phone` become empty string `''` or nullable for Telegram jobs so phone masking never breaks).*
   - Backfill existing DL workflow rows (`workflow IN ('downline_lead_alert', 'crestline_booking_confirmation_dl', 'crestline_reminder_final_dl')`) as historical `channel = 'whatsapp'`, `recipient_role = 'downline'` — never resend them on Telegram.
   - Add index `(channel, status, next_attempt_at)`.
2. **`whatsapp_message_logs`** (shared attempt audit log):
   - Add `channel TEXT NOT NULL DEFAULT 'whatsapp'`, `recipient_role TEXT NOT NULL DEFAULT 'lead'`, `destination_ref TEXT DEFAULT NULL`.
3. **`webhook_events`:**
   - No structural change required! Already supports `UNIQUE(provider, delivery_id)` — Telegram uses `provider = 'telegram'`, `delivery_id = String(update.update_id)`.
4. **`downlines`:**
   - **Retain `whatsapp_phone`** strictly for `referral_phone` sponsor matching in `findMatchingSponsorDownline()` (`server/db.ts:693-706`).
   - Legacy columns (`whatsapp_opt_in`, `whatsapp_opt_in_at`, `whatsapp_consent_source`, `whatsapp_consent_version`, `whatsapp_opt_out`, `whatsapp_opt_out_at`) become **deprecated** once Telegram cutover finishes; do not drop them prematurely.
5. **`whatsapp_consents` & `whatsapp_opt_outs`:**
   - Scope strictly to **Lead WhatsApp** records only after consent-isolation fix. Existing DL rows in `whatsapp_consents` with `consent_source IN ('admin_verified_dl_opt_in', 'partner_onboarding', 'dl_opt_in_form')` should be audited before cleanup.
6. **`DELETE /api/admin/downlines/:id` (`server.ts:2240-2269`):**
   - `ON DELETE CASCADE` on `dl_telegram_accounts` & `dl_telegram_verification_tokens` ensures deleted DLs lose active bindings/tokens immediately; `ON DELETE SET NULL` on `dl_telegram_audit_events` preserves compliance history. Before deleting, cancel pending Telegram jobs for `downline_id`.

---

## 8. Environment Variables Required

Follows existing uppercase `PREFIX_PURPOSE` convention (matching `WANOTIFIER_*`, `AISENSY_*`, `WEBINAR_GG_*`, `CAL_ID_*`).

### 8.1 Future Telegram Variables (NOT Yet Added to `.env.example` or `render.yaml`)

| Variable Name | Secret? | Render Blueprint | Required? | Purpose |
| :--- | :---: | :---: | :---: | :--- |
| `TELEGRAM_BOT_TOKEN` | **YES — Secret** | `sync: false` | Required for Telegram | BotFather HTTP API token (`api.telegram.org/bot<token>/...`). Never commit, never log, never expose to client/Vite bundle. |
| `TELEGRAM_WEBHOOK_SECRET` | **YES — Secret** | `sync: false` | Required in production | Random secret (`>= 16`–`32` chars, `[A-Za-z0-9_-]`) registered via `setWebhook(secret_token)` and verified against `X-Telegram-Bot-Api-Secret-Token` with `crypto.timingSafeEqual`. |
| `TELEGRAM_BOT_USERNAME` | No | `sync: false` (or value) | Required for link gen | Bot handle without `@` (e.g., `CrestlineAlertsBot`), used by `/admin` to build `https://t.me/<username>?start=<token>`. |
| `TELEGRAM_VERIFICATION_TTL_MINUTES` | No | optional (`value: "1440"`) | Optional (default `1440`) | Lifetime of one-time DL activation tokens/codes (e.g., `1440` = 24 hours). |
| `TELEGRAM_API_BASE_URL` | No | optional | Optional (default `https://api.telegram.org`) | Override only for local/CI mock server testing (enforce `https://` in production). |
| `TELEGRAM_DL_NOTIFICATIONS_ENABLED` | No | optional (`value: "false"`) | Optional feature flag | Safe staging/cutover kill switch to pause outbound DL Telegram sends without touching Lead WhatsApp. |

### 8.2 Existing Production & Lead WhatsApp Variables

- **`WHATSAPP_LEAD_NOTIFICATIONS_ENABLED` (default `"false"`, fail-closed):** Permanent global outbound kill switch for all 8 Lead WhatsApp workflows (`funnel_link_reply`, `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, `crestline_nudge_03_action`, `crestline_booking_confirmation_lead`, `crestline_reminder_booking`, `crestline_reminder_event_day`, `crestline_reminder_final_lead`). Only exact `"true"` enables outbound sending; absent, empty, false, whitespace-padded, malformed, or unrecognised values disable sending. **Warning:** deploying without setting `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=true` disables all application-originated WhatsApp messaging. Keep `"false"` in staging; enable in production only after separate owner approval. Inbound consent/`STOP` processing, webhook signature checks, `confirm_sent` reconciliation, and Telegram DL notifications remain unaffected.
- **`WEBINAR_GG_WEBHOOK_SECRET` (mandatory in `NODE_ENV=production`):** Raw-body HMAC-SHA256 signing secret for `POST /api/webinar-webhook`. Missing, empty, or whitespace-only values fail closed with HTTP `503` in production before any JSON parsing, DB mutation, booking change, notification scheduling, or external API call. When configured in any environment, missing or invalid signatures are rejected with HTTP `401`.
- **`WHATSAPP_PROVIDER="aisensy"`** — **PERMANENTLY RETIRED** (removed from runtime).
- **WANotifier Lead-only variables (retained target scope — 8 Phase 1 + optional 3 legacy):**
  - `WANOTIFIER_PAYLOAD_MODE`, `WANOTIFIER_RECIPIENT_PHONE_KEY`, `WANOTIFIER_WEBHOOK_SECRET`
  - `WANOTIFIER_FUNNEL_*`, `WANOTIFIER_NUDGE_01_*`, `WANOTIFIER_NUDGE_02_*`, `WANOTIFIER_NUDGE_03_*`, `WANOTIFIER_BOOKING_LEAD_*`, `WANOTIFIER_REMINDER_BOOKING_*`, `WANOTIFIER_REMINDER_EVENT_DAY_*`, `WANOTIFIER_REMINDER_FINAL_LEAD_*` (`_WEBHOOK_URL`, `_VAR_KEYS`, `_PARAM_COUNT`)
  - Optional legacy Lead fallbacks: `WANOTIFIER_BOOKING_*`, `WANOTIFIER_NUDGE_*`, `WANOTIFIER_REMINDER_*`
- **WANotifier DL variables marked for future removal (9 vars in `.env.example` & `render.yaml`):**
  - `WANOTIFIER_ALERT_WEBHOOK_URL`, `WANOTIFIER_ALERT_VAR_KEYS`, `WANOTIFIER_ALERT_PARAM_COUNT`
  - `WANOTIFIER_BOOKING_DL_WEBHOOK_URL`, `WANOTIFIER_BOOKING_DL_VAR_KEYS`, `WANOTIFIER_BOOKING_DL_PARAM_COUNT`
  - `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL`, `WANOTIFIER_REMINDER_FINAL_DL_VAR_KEYS`, `WANOTIFIER_REMINDER_FINAL_DL_PARAM_COUNT`
- **AiSensy variables (`AISENSY_API_KEY`, `AISENSY_*_CAMPAIGN`):** Retain all currently active Lead variables until WANotifier cutover accepted; `AISENSY_ALERT_CAMPAIGN`, `AISENSY_BOOKING_DL_CAMPAIGN`, and `AISENSY_REMINDER_FINAL_DL_CAMPAIGN` remain only until Telegram DL cutover completes (no WhatsApp fallback for DLs after cutover).

---

## 9. Webhook & Messaging Security Assessment

| Surface | Auth / Verification | Deduplication / Idempotency | Known Gap / Required Fix |
| :--- | :--- | :--- | :--- |
| **`POST /api/webhooks/wanotifier`** | `X-Notifier-Signature` hex HMAC-SHA256 over raw bytes (`express.raw`) via `crypto.timingSafeEqual`; `503` if secret unset in production | Durable `webhook_events` (`UNIQUE(provider, delivery_id)`); re-claims `'failed'`; fallback digest if header omitted | 1. **Non-prod bypass (`server/wanotifierWebhook.ts:418-424`):** skips signature check when `!isProduction()` and secret unset — keep explicit secret required in staging too.<br>2. **Fallback hash:** if `X-Notifier-Delivery-Id` missing and JSON key ordering differs across retry, digest changes.<br>3. **Cross-role consent cascade** (Section 6.2). |
| **`POST /api/webhooks/telegram`** *(Proposed)* | `X-Telegram-Bot-Api-Secret-Token` verified via `crypto.timingSafeEqual`; **fail closed `503`** if `TELEGRAM_WEBHOOK_SECRET` unset in prod/staging; `401` on missing/mismatch | Durable `webhook_events` (`provider = 'telegram'`, `delivery_id = String(update.update_id)`) | 1. Reject non-private chats (`chat.type !== 'private'`).<br>2. Never trust `@username` / display name / client-supplied `sponsor_code`.<br>3. Rate-limit failed verification code attempts per `chat_id` in PostgreSQL.<br>4. Sanitize logs so `TELEGRAM_BOT_TOKEN` in request URLs can never leak (`sanitizeErrorText()` already redacts URLs, must verify). |
| **`POST /api/webhooks/aisensy`** *(Legacy Rollback)* | **NONE (unauthenticated!)** | `whatsapp_webhook_dedup` TTL table with **in-memory `Map` fallback** (`server/aisensyWebhook.ts:656-677`) | Pre-existing security gap! Any caller reaching this URL can forge inbound `[Ref:...]` or `STOP`/`START` updates. Restrict/decommission after WANotifier cutover or add shared-secret/IP defense if kept long-term. |
| **Outbound `server/wanotifier.ts`** | Secret webhook URL per notification | Durable `whatsapp_outbound_jobs` (`UNIQUE(job_key)`) | Line 159 permits `http://` at runtime even though validator enforces `https://` — reject `http://` in production. |
| **Outbound `server/whatsapp.ts`** | `checkOptOut` + `checkConsent` | `whatsapp_message_logs` | Line 207-209: `checkOptOut` catches DB errors and **fails open (`return false`)**, whereas `checkConsent` fails closed (`allowed: false`)! Fix `checkOptOut` to **fail closed** (block send on DB error) so opted-out contacts cannot be messaged during DB blips. |
| **Outbound `server/leadCapture.ts`** | Async fire-and-forget | `UNIQUE(job_key)` | Line 323-353 omits `downlineId: matchedSponsor.id` when dispatching `downline_lead_alert`! Fix so DL jobs/logs record `downline_id`. |
| **Outbound `server/wanotifierWebhook.ts` (`funnel_link_reply`)** | Called via `notifyWhatsApp` directly | `webhook_events.recovery_payload` (retried by cron) | Bypasses `whatsapp_outbound_jobs` queue for initial send; consider aligning with outbox or documenting recovery behavior clearly. |
| **`POST /api/webhooks/cal-id` & `POST /api/webinar-webhook`** | `cal-id`: HMAC-SHA256 / shared secret (`503` if unset in prod). `webinar-webhook`: HMAC-SHA256 over raw body (`x-webinar-signature` / `x-hub-signature-256`, optional `x-webinar-timestamp`), **fails closed `503` in `NODE_ENV=production` when `WEBINAR_GG_WEBHOOK_SECRET` is missing, empty, or whitespace-only**; `401` on missing/invalid signature when configured. | Job key idempotency per booking | Hardened (2026-12-22): `webinar-webhook` auth executes strictly before JSON parse, DB mutation, notification scheduling, or external API calls. |

---

## 10. Testing Requirements

### 10.1 Existing Automated Test Suite Status (Executed 2026-12-19)

`npm test` (`node --test server/__tests__/*.test.ts`) was executed against unmodified branch `1cc823a`:
- **Result:** **79 passed, 0 failed, 0 skipped** across **24 suites** (`17921.5883ms`, mocked HTTP + in-memory PostgreSQL runners).
- **Important:** Passing mocked tests do **NOT** prove production readiness — **0** real NeonDB integration tests, **0** live WANotifier account tests, **0** Telegram tests (unimplemented), and the tests currently **enforce** the superseded DL-on-WhatsApp design.

### 10.2 Existing Test Files Requiring Modification in Future Implementation

| Test File | Reason Modification Needed |
| :--- | :--- |
| `server/__tests__/wanotifier-config-validator.test.ts` | Asserts `checkedWorkflows === 11` (and `12` with legacy) and includes `WANOTIFIER_ALERT_WEBHOOK_URL` — update to **8** Lead/inbound Phase 1 workflows once DL is removed |
| `server/__tests__/wanotifier-outbound.test.ts` | Uses `downline_lead_alert` in 4 outbound WANotifier test cases — switch to Lead workflows (e.g. `crestline_booking_confirmation_lead` / `funnel_link_reply`) |
| `server/__tests__/wanotifier-regression-e2e.test.ts` | Asserts WANotifier dispatches for `downline_lead_alert`, `crestline_booking_confirmation_dl`, and `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL` — split assertions (Lead WA -> WANotifier, DL -> Telegram) |
| `server/__tests__/whatsapp-phase1-architecture.test.ts` | Section B & C test DL WhatsApp confirmations, DL T-60m reminders, and `recordDownlineConsent()` — migrate DL assertions to Telegram adapter & independent `dl_telegram_accounts` state |
| `server/__tests__/durable-scheduling.test.ts` | Includes `AISENSY_*_DL` / `WANOTIFIER_*_DL` env vars and fixtures — update for channel-independent outbox |
| `server/__tests__/consent-compliance.test.ts` | Includes `WANOTIFIER_ALERT_WEBHOOK_URL` fixture — add cross-role isolation tests (shared phone number between Lead & DL) |
| `server/__tests__/whatsapp-abstraction.test.ts` | Includes `AISENSY_ALERT_CAMPAIGN` — update for Lead-only WA + channel router |
| `server/__tests__/e2e-referral-journey.test.ts` | Uses `AISENSY_ALERT_CAMPAIGN` / `downline_lead_alert` on Step 1 — verify DL alert routes to Telegram adapter while Lead WA stays on WA |
| `server/__tests__/whatsapp-consent-db.test.ts` | Verify `clearWhatsAppOptOut` and `recordWhatsAppOptOut` never touch `downlines` |
| `server/__tests__/aisensy-webhook.test.ts` & `server/__tests__/wanotifier-webhook.test.ts` | Verify `STOP`/`START` only mutate Lead WA state and never suppress/enable DL Telegram jobs |

### 10.3 New Test Suites Required (Future)

1. **Channel router & adapter isolation:** Verify `recipientRole === 'downline'` always dispatches to Telegram (never WA/WANotifier/AiSensy even if Telegram fails), and `lead`/`inbound_contact` always dispatches to WA (never Telegram).
2. **Telegram activation & identity verification:** Valid deep-link `/start <token>`, manual code entry, expired token, reused token, revoked token after regeneration, duplicate binding rejection (same TG user -> 2nd DL; same DL -> 2nd TG user), rebind/unlink invalidating old `chat_id`, rate limiting on invalid codes, ignoring `@username`/display name spoofing, cross-DL authorization isolation (`/status`).
3. **Telegram webhook security & idempotency:** Missing/invalid `X-Telegram-Bot-Api-Secret-Token` -> `401`, missing secret in prod -> `503`, duplicate `update_id` -> `200 { duplicate: true }` with zero double replies, non-private chat ignored, unsupported message returns helpful reply.
4. **Cross-role consent isolation (shared phone number):** Lead `STOP` leaves DL Telegram active; Lead `START` leaves DL Telegram `/stop` untouched; DL `/stop` leaves Lead WA opted-in; DL `/start` after `/stop` does **not** re-enable without `/reactivate`; DL `403` bot-blocked marks binding `'blocked'` and halts retries without touching Lead WA.
5. **Telegram outbound error handling:** `429` with `retry_after`, `403` blocked, `400` permanent error, `5xx` retryable, timeout -> `uncertain_timeout` without blind retry, token URL redaction in logs/DB.
6. **Real PostgreSQL integration tests (staging):** Verify partial unique indexes, `SELECT ... FOR UPDATE` token consumption race safety, migrations idempotency, and `DELETE /api/admin/downlines/:id` cascade/set-null behavior.
7. **Live staging smoke tests:** Real Telegram test bot + real WANotifier test Lead workflows + `/api/cron/run` end-to-end.

---

## 11. Render Deployment Implications

- **Same single Render web service (`render.yaml`):** No separate worker or microservice is required. Both `/api/webhooks/wanotifier` and `/api/webhooks/telegram` terminate HTTPS at Render (`APP_URL`).
- **Secrets management:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` **must** use `sync: false` in `render.yaml` (stored strictly in Render Environment Secrets). Never commit tokens, never prefix with `VITE_`, and never log Telegram API URLs (since BotFather tokens appear in the URL path `/bot<token>/sendMessage`).
- **Webhook registration (manual operational step during Telegram rollout):** Call Telegram `setWebhook` with `url=https://<APP_URL>/api/webhooks/telegram`, `secret_token=<TELEGRAM_WEBHOOK_SECRET>`, and `allowed_updates=["message","callback_query"]` (or `["message"]` if no inline buttons are used). Telegram does **not** auto-register webhooks on deploy.
- **Render free-tier spin-down:** Cold starts (~30–60s) can cause Telegram webhook timeouts during quiet periods; Telegram retries failed deliveries automatically, so `update_id` deduplication in PostgreSQL `webhook_events` is mandatory.
- **External cron:** Continue invoking `GET /api/cron/run` every 5 minutes with `x-cron-secret`. Single cron tick processes both due Lead WhatsApp jobs and due DL Telegram jobs via the shared durable outbox.
- **Production provider unchanged:** `WHATSAPP_PROVIDER` stays `"aisensy"` in `render.yaml` until Lead WANotifier cutover sign-off.

---

## 12. Phased Implementation & Production Cutover Plan

1. **Phase 0 — Prerequisites & Owner Decisions (No Code):** Resolve open questions (Section 13), confirm WABA status for Lead WhatsApp, take NeonDB snapshot before any future migrations.
2. **Phase 1 — Consent Isolation & Security Hardening (Code + Tests):**
   - Decouple `recordWhatsAppOptOut()`, `clearWhatsAppOptOut()`, `recordLeadConsentAtCapture()`, `suppressPendingJobsForPhone()`, and `checkWhatsAppConsentAndSuppression()` so Lead WA and DL state never collide.
   - Fix `checkOptOut` fail-closed behavior (`server/whatsapp.ts`), add `downlineId: matchedSponsor.id` in `server/leadCapture.ts`, enforce `https://` in production runtime (`server/wanotifier.ts`), and tighten non-prod webhook secret behavior.
3. **Phase 2 — Channel-Independent Notification Layer:**
   - Introduce `server/notifications.ts` and extend `whatsapp_outbound_jobs` / `whatsapp_message_logs` additively with `channel`, `recipient_role`, and `destination_ref` (`schema.sql` + `server/db.ts` + migration script).
   - Keep `WHATSAPP_PROVIDER="aisensy"` and preserve all existing Lead functionality.
4. **Phase 3 — DL Telegram Bot Database, Verification & Webhook/Adapter:**
   - Add `dl_telegram_accounts`, `dl_telegram_verification_tokens`, `dl_telegram_audit_events`, and optional verification-attempt rate-limit table.
   - Implement `server/telegram.ts`, `server/telegramVerification.ts`, `server/telegramWebhook.ts`, and mount `POST /api/webhooks/telegram`.
   - Update `AdminDashboard.tsx` Downlines tab (verification link/code generator, status badges, pause/unlink/rebind) and notification jobs tab.
   - Add full mocked + real PostgreSQL test suites for Telegram and cross-role isolation.
5. **Phase 4 — DL Onboarding & Telegram Staging/Cutover:**
   - Owner creates dedicated Crestline Telegram bot via `@BotFather`, stores secrets in Render (`sync: false`), registers webhook.
   - Pilot activation & verification with internal/test DLs; verify D1 (`downline_lead_alert`), D2 (`crestline_booking_confirmation_dl`), D3 (`crestline_reminder_final_dl`), `/stop`, `/start` non-override, `/reactivate`, `/status`, unsupported message handling, and bot-blocked handling.
   - Onboard active DLs via one-time activation links and confirm `TELEGRAM_DL_NOTIFICATIONS_ENABLED=true`.
   - Cut over DL notifications exclusively to Telegram (no WhatsApp fallback).
6. **Phase 5 — WANotifier Lead-Only Scope Reduction & Lead Cutover:**
   - Remove the 3 DL workflows from `server/whatsappTemplates.ts`, `server/wanotifierConfigValidator.ts`, `.env.example`, `render.yaml`, and regenerate `docs/wanotifier-template-migration.xlsx`.
   - Complete WANotifier account setup for the **8 Phase 1 Lead/inbound workflows** (+ optional legacy Lead fallbacks), validate with `npm run config:validate:wanotifier`, run Lead-only live smoke tests, and cut `WHATSAPP_PROVIDER` from `"aisensy"` to `"wanotifier"` after owner sign-off.
7. **Phase 6 — Post-Cutover Cleanup (After 48h+ Stability):**
   - Monitor delivery/error logs across both channels.
   - Decommission/secure legacy unauthenticated `POST /api/webhooks/aisensy`, deprecate old DL WhatsApp columns/env vars safely.

---

## 13. Risks, Dependencies & Unresolved Decisions

### Risks & Dependencies
- **DL activation coverage:** Because Telegram is exclusive (no WhatsApp fallback), unverified DLs will **not** receive lead alerts, booking confirmations, or T-60m reminders until they complete `/start` + one-time verification. Admin UI should highlight active-but-unverified DLs clearly.
- **Shared phone numbers during transition:** Until Phase 1 consent-isolation fixes land, Lead `STOP`/`START` or Admin DL WA toggles can still pollute the opposite role's consent state on `1cc823a`.
- **AiSensy legacy webhook exposure:** `POST /api/webhooks/aisensy` remains unauthenticated and has an in-memory dedup fallback.
- **No delivery/read receipts on WANotifier (Lead side):** Manual reconciliation via WANotifier Dashboard remains required.
- **No read receipts on Telegram Bot API (DL side):** HTTP `200` confirms Telegram accepted delivery into the private chat, not that the DL read it.
- **Binary migration workbook drift:** `docs/wanotifier-template-migration.xlsx` was not edited during this Markdown revision and still reflects the pre-revision template list until regenerated in Phase 5.

### Decisions Requiring Owner Clarification Before Implementation
1. **Priority 2 fallback `downline_lead_alert`:** Currently `downline_lead_alert` fires only on Priority 1 `sponsor_lock` at Step 1 (`POST /api/lead`). Should Priority 2 fallback leads (assigned at booking time) keep receiving only booking confirmation (`crestline_booking_confirmation_dl`), or also receive a lead alert on Telegram?
2. **DL `/reactivate` UX:** Should reactivation after `/stop` require typing `/reactivate`, tapping an inline Telegram confirmation button (`callback_query`), or accept both?
3. **DL inbound command scope for v1:** Beyond `/start`, `/stop`, `/reactivate`, `/status`, and `/help`, are any other DL commands needed in v1 (e.g., `/leads`, `/today`, `/link`)?
4. **Verification code format:** Is a deep link (`t.me/<bot>?start=<opaque_token>`) generated in `/admin` sufficient, or do you also want a short human-typeable manual fallback code?
5. **DL `downline_lead_alert` / booking PII on Telegram:** Confirm that sharing `participantName`, `participantMobile`, and `participantEmail` with the verified responsible DL in a private Telegram chat complies with your Privacy Notice and applicable legal obligations (reminder `crestline_reminder_final_dl` remains zero-PII). *(Note: Lead WhatsApp operational policies CP-01–CP-05 were approved on 2026-12-22; see [`docs/whatsapp-consent-policy-review.md`](./whatsapp-consent-policy-review.md). CP-01 Privacy Notice implementation and separate legal compliance review remain open.)*
6. **Legacy `video_dropoff_nudge` / `booking_confirmed` / `session_reminder`:** Should the 3 legacy Lead fallback workflows remain configured on WANotifier for rollback, or be removed once the 8 Phase 1 Lead workflows are live?
7. **Unverified DL alert handling:** When a lead is assigned to an active DL who has **not yet verified Telegram**, should Crestline silently skip the DL alert (logging `suppressed_unverified_telegram`), or also surface an alert badge in `/admin`?
8. **Static Webinar.gg slots (`slot_1` / `slot_2`):** *(Resolved 2026-12-21)* Static registrations now resolve authoritative Webinar.gg `startUtc` metadata (`GET /webinar/:id`) whenever available to format IST date/time separately and schedule approved reminders; when unavailable, no timestamp is invented and no reminders are scheduled.
9. **Database schema naming:** Prefer extending `whatsapp_outbound_jobs` & `whatsapp_message_logs` in place with a `channel` column (lowest migration risk) or creating new `notification_outbound_jobs` / `notification_message_logs` tables?
10. **Non-prod WANotifier/Telegram webhook secret policy:** Confirm staging should also fail closed (`503`) if webhook secrets are unset, matching production.

---

## 14. Stage 2 Privacy, Retention, Erasure & Reactivation Alignment Note (22 December 2026)

*(Historical Phase 1–6 sections above are preserved untouched for audit traceability. See [`docs/privacy-retention-erasure-architecture.md`](./privacy-retention-erasure-architecture.md) for the authoritative closed Stage 2 architecture.)*

- **Closed Owner Decisions (OD-1–OD-6):** Permanent hard deletion (90d inactive Leads / webinars post-event / messaging logs / terminal jobs; 30d resolved raw webhook payloads), keyed HMAC-SHA256 suppression (pseudonymous, no plaintext phone post-erasure), fresh Lead re-entry after erasure, `manual_review` for missing legacy timestamps, individual named admin accounts + step-up auth, and AiSensy permanently retired (zero exports/spreadsheets exist).
- **Revised CP-03 Reactivation (Stage 3B — pending):** Authorises reactivation via **(A)** explicit inbound keywords (`START`/`RESTART`/`UNSTOP`/`SUBSCRIBE`) **or (B)** verified fresh affirmative web consent with phone-control verification, monotonic `consent_decision_at` (`STOP` wins ties), and fail-closed WANotifier provider subscription reconciliation.
- **Option B Mandatory Consent Gate:** Owner-preferred mandatory affirmative consent is **not** implemented and remains gated on formal compliance review (India DPDP Act 2023 Sec 6(1), Phase 3 effective 13 May 2027 + Meta WhatsApp Business Messaging Policy).
- **Unchanged Messaging Architecture:** Lead WA exclusively via WANotifier (Option A Messaging API `funnel_link_reply` + 7 template workflows), 3 private Telegram DL workflows (no WA fallback), fixed `Asia/Kolkata` timezone, Option A dispatch fences, and logical inbound message deduplication.
- **Coordinated Concurrency (Stage 3C):** Schedulers, retry workers, Option A dispatch, inbound/booking webhooks, and erasure will share one subject-keyed advisory lock hierarchy so erased PII cannot be dispatched or silently recreated by stale events.
