# WANotifier Template & Transactional Notification Migration Guide

**Companion Workbook:** [wanotifier-template-migration.xlsx](wanotifier-template-migration.xlsx)  
**Target Provider:** WANotifier Advanced (`https://wanotifier.com/`)  
**Codebase Reference:** [`server/leadWhatsAppWorkflows.ts`](../server/leadWhatsAppWorkflows.ts) (8 Lead WhatsApp workflows), [`server/dlTelegramWorkflows.ts`](../server/dlTelegramWorkflows.ts) (3 DL Telegram workflows), [`server/wanotifier.ts`](../server/wanotifier.ts), [`server/wanotifierMessaging.ts`](../server/wanotifierMessaging.ts), [`render.yaml`](../render.yaml)  
**Revision Date:** 2026-12-19 (AiSensy Permanently Retired; DL Workflows Split into `dlTelegramWorkflows.ts`; `.xlsx` Regenerated for 8 Lead Workflows)  
**Security Rule:** Never write real API keys, signing secrets, or unique WANotifier notification trigger URLs into this Markdown file, the companion `.xlsx` workbook, or any Git-tracked file. Store all live credentials only in Render environment variables or your owner password vault.

> **Final Scope (Option A — 2026-12-22):** Active Lead WhatsApp scope is **8 workflows**: **1 free-form session reply** (`funnel_link_reply` via WANotifier Messaging API using `WANOTIFIER_API_KEY`) + **7 template-based transactional notification workflows** (`2, 2, 2, 5, 4, 4, 4` parameters). The externally approved Funnel Link Reply **Marketing** template remains in WANotifier **inactive in application automation** (no automatic fallback; do not delete externally). The 3 Downline Leader (DL) workflows (`downline_lead_alert`, `crestline_booking_confirmation_dl`, `crestline_reminder_final_dl`) live separately in `server/dlTelegramWorkflows.ts` and route exclusively to Telegram.

---

## 1. WABA & WhatsApp Number Retention Check (Complete First)

Do **not** assume existing AiSensy templates automatically transfer to WANotifier. WhatsApp templates live under a specific Meta **WhatsApp Business Account (WABA)** ID inside Meta Business Manager.

1. **Will the existing WABA and phone number be retained?**
   - **Check AiSensy & Meta Business Manager first:** Record (in your private vault, not Git) the Meta Business Portfolio ID, existing WABA ID, and production WhatsApp phone number (`FUNNEL_WHATSAPP_NUMBER`).
   - **Case A — Existing WABA & number retained cleanly (same WABA ID connected to WANotifier):** Meta-approved templates attached to that WABA usually sync in WANotifier without full copy changes, though each template must still be linked to its own **Transactional / API Notification** in WANotifier.
   - **Case B — Phone migrated to a new WABA or new BSP container:** Existing templates on the AiSensy WABA do **not** transfer automatically. All five templates must be **resubmitted for Meta approval** under the WANotifier WABA before any live traffic cutover (Meta review can take minutes up to 48 hours).
2. **Pre-migration number safety checklist (before disconnecting AiSensy):**
   - Export all approved templates from AiSensy (exact template names, header/footer, interactive/URL buttons, media headers, language codes, categories).
   - Export AiSensy contact consent & opt-out lists so you can reconcile verified records with `npm run db:reconcile:consent`.
   - Disable **Two-Step Verification (2FA PIN)** on the WhatsApp Business number if switching BSPs, and confirm a valid payment method is attached in Meta Business Manager for template conversation billing.

---

## 2. Phase 1 Templates (Target WANotifier Scope: 8 Lead/Inbound + 3 Optional Legacy; 3 DL Templates Moving to Telegram)

See [`docs/whatsapp-messaging-specification.md`](./whatsapp-messaging-specification.md) for the complete revised variable mapping, Telegram DL architecture, scheduling rules, and consent requirements. **No `REPLAY` or `JOIN` templates exist in Phase 1 (`JOIN` is deferred to a separate future phase).**

### Phase 1 Notification Endpoints (`8` Target Lead/Inbound WANotifier URLs; `3` DL URLs Marked for Future Removal)
| # | Workflow | Webhook URL Env Var | Var Keys Env Var (`default` mode) | Param Count Env Var | Params (`{{1}}..{{N}}`) | Meta Category | Target WANotifier Scope |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `funnel_link_reply` | *(retired — use `WANOTIFIER_API_KEY`)* | *(retired)* | *(retired)* | Free-form text (`recipientName` optional, `trackedUrl`, sender `Rajiv Mehta`, `preview_url: false`) | **Session Reply** *(approved Marketing template retained inactive)* | **KEEP (Lead / Inbound — Messaging API)** |
| 2 | `downline_lead_alert` | `WANOTIFIER_ALERT_WEBHOOK_URL` | `WANOTIFIER_ALERT_VAR_KEYS` | `WANOTIFIER_ALERT_PARAM_COUNT` | `[leadName, age, location]` (3) | Utility | **REMOVE -> Telegram** |
| 3 | `crestline_nudge_01_gentle` | `WANOTIFIER_NUDGE_01_WEBHOOK_URL` | `WANOTIFIER_NUDGE_01_VAR_KEYS` | `WANOTIFIER_NUDGE_01_PARAM_COUNT` | `[firstName, resumeUrl]` (2) | **Marketing** | **KEEP (Lead)** |
| 4 | `crestline_nudge_02_interest` | `WANOTIFIER_NUDGE_02_WEBHOOK_URL` | `WANOTIFIER_NUDGE_02_VAR_KEYS` | `WANOTIFIER_NUDGE_02_PARAM_COUNT` | `[firstName, resumeUrl]` (2) | **Marketing** | **KEEP (Lead)** |
| 5 | `crestline_nudge_03_action` | `WANOTIFIER_NUDGE_03_WEBHOOK_URL` | `WANOTIFIER_NUDGE_03_VAR_KEYS` | `WANOTIFIER_NUDGE_03_PARAM_COUNT` | `[firstName, resumeUrl]` (2) | **Marketing** | **KEEP (Lead)** |
| 6 | `crestline_booking_confirmation_lead` | `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL` | `WANOTIFIER_BOOKING_LEAD_VAR_KEYS` | `WANOTIFIER_BOOKING_LEAD_PARAM_COUNT` | `[leadName, eventDate, eventTime, venueOrMode, joinUrl]` (5) | Utility | **KEEP (Lead)** |
| 7 | `crestline_booking_confirmation_dl` | `WANOTIFIER_BOOKING_DL_WEBHOOK_URL` | `WANOTIFIER_BOOKING_DL_VAR_KEYS` | `WANOTIFIER_BOOKING_DL_PARAM_COUNT` | `[participantName, participantMobile, participantEmail, eventName, eventDateTime, bookingRef]` (6) | Utility | **REMOVE -> Telegram** |
| 8 | `crestline_reminder_booking` | `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL` | `WANOTIFIER_REMINDER_BOOKING_VAR_KEYS` | `WANOTIFIER_REMINDER_BOOKING_PARAM_COUNT` | `[leadName, eventDate, eventTime, joinUrl]` (4) | Utility | **KEEP (Lead)** |
| 9 | `crestline_reminder_event_day` | `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL` | `WANOTIFIER_REMINDER_EVENT_DAY_VAR_KEYS` | `WANOTIFIER_REMINDER_EVENT_DAY_PARAM_COUNT` | `[leadName, eventDate, eventTime, joinUrl]` (4) | Utility | **KEEP (Lead)** |
| 10 | `crestline_reminder_final_lead` | `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL` | `WANOTIFIER_REMINDER_FINAL_LEAD_VAR_KEYS` | `WANOTIFIER_REMINDER_FINAL_LEAD_PARAM_COUNT` | `[leadName, eventDate, eventTime, joinUrl]` (4) | Utility | **KEEP (Lead)** |
| 11 | `crestline_reminder_final_dl` | `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL` | `WANOTIFIER_REMINDER_FINAL_DL_VAR_KEYS` | `WANOTIFIER_REMINDER_FINAL_DL_PARAM_COUNT` | `[eventDate, eventTime, participantCount, joinUrl]` (4) | Utility | **REMOVE -> Telegram** |

### Core Reference Copy & Discrepancy Resolution

### 1) Funnel link reply (`funnel_link_reply`) — **Option A: Free-Form Session Reply (Approved Marketing Template Retained Inactive)**
> [!IMPORTANT]
> Leadership approved replacing the Funnel Link Reply **Marketing** template with a free-form session reply sent via `POST https://app.wanotifier.com/api/v1/messages?key=<WANOTIFIER_API_KEY>` strictly inside an active verified 24-hour customer service window. Do **not** delete the externally configured template or notification, and do **not** configure `WANOTIFIER_FUNNEL_WEBHOOK_URL` as a fallback.

| Field | Value / Owner Entry |
| :--- | :--- |
| **Dispatch Mechanism** | WANotifier Messaging API (`server/wanotifierMessaging.ts`) — `preview_url: false` |
| **Credential Env Var** | `WANOTIFIER_API_KEY` (server-side only; never commit or log) |
| **Retired Runtime Env Vars** | `WANOTIFIER_FUNNEL_WEBHOOK_URL`, `WANOTIFIER_FUNNEL_VAR_KEYS`, `WANOTIFIER_FUNNEL_PARAM_COUNT` (ignored; config validator warns if set) |
| **Approved External Template Status** | Meta-approved **Marketing** template retained externally in WANotifier dashboard; **inactive in application automation** (no fallback) |
| **Message Structure** | `Hi <recipientName or "there">, thank you for reaching out! Here is the link to view the introductory information and reserve your session seat:\n\n<trackedUrl>\n\nThanks,\nRajiv Mehta` |
| **Sender Identity** | Always `Rajiv Mehta` (never substituted for recipient name) |
| **Service Window Rule** | Verified authenticated inbound event timestamp only; `nowMs < inboundMs + 24h`. Offset-free WANotifier timestamps are permanently interpreted as fixed `Asia/Kolkata` (IST, UTC+05:30) and normalized to UTC (WANotifier **My Accounts** timezone must remain IST; not env-configurable) |
| **Consent & Suppression Rule** | Blocked for opted-out, suppressed, or explicitly declined-consent (`opt_in_status = FALSE`) contacts; unknown consent allowed once without setting general marketing opt-in |
| **Delivery Honesty & Retries** | `error: false` means provider accepted (not delivered); HTTP 429 retryable (window re-checked); 5xx/timeout/malformed/ambiguous outcomes mark `uncertain_timeout` with zero blind auto-retries |

### 2) Downline lead alert (`downline_lead_alert`) — **SUPERSEDED: Moving to Telegram (Remove from WANotifier in Phase 5)**
> [!NOTE]
> Retain only as historical reference for existing `AISENSY_ALERT_CAMPAIGN` code until the Telegram bot is implemented and cut over. Do **not** recreate this template in WANotifier.
| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_ALERT_CAMPAIGN` -> `downline_lead_alert` *(confirm against AiSensy export)* |
| **Exact Template Name** | `downline_lead_alert` |
| **Template Text** | `New Lead Notification: {{1}} (Age {{2}}, {{3}}) has just registered through your referral link. Please follow up once they complete the training video.` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Utility` |
| **Header / Footer** | None confirmed in repository *(verify AiSensy export)* |
| **Buttons** | None confirmed *(verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | `{{1}}` = `leadName`, `{{2}}` = `age`, `{{3}}` = `location` |
| **Example Variable Values** | `{{1}}`: `Priya Sharma`, `{{2}}`: `28`, `{{3}}`: `Mumbai` |
| **WANotifier Template Name** | *Owner to fill* |
| **WANotifier Approval Status** | *Pending* |
| **Meta Reapproval Flag** | Required if moving to a new WABA. |
| **Transactional Notification Name** | `Crestline - Downline Lead Alert` |
| **Generated Notification URL (Env Var)** | Store only in Render: `WANOTIFIER_ALERT_WEBHOOK_URL` |

### 3) Booking confirmation (`booking_confirmed`)
| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_BOOKING_CAMPAIGN` -> `booking_confirmed` *(confirm against AiSensy export)* |
| **Exact Template Name** | `booking_confirmed` |
| **Template Text** | `Seat Confirmed! Hi {{1}}, your session is scheduled for {{2}}. Use this link to join at the scheduled time: {{3}}` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Utility` |
| **Header / Footer** | None confirmed in repository *(verify AiSensy export)* |
| **Buttons** | None confirmed *(URL inline in body; verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | `{{1}}` = `recipientName`, `{{2}}` = `sessionTimeLabel` (IST), `{{3}}` = `actionUrl` |
| **Example Variable Values** | `{{1}}`: `Rahul`, `{{2}}`: `18 Dec 2026 at 7:00 PM IST`, `{{3}}`: `https://cal.id/crestline/session` |
| **WANotifier Template Name** | *Owner to fill* |
| **WANotifier Approval Status** | *Pending* |
| **Meta Reapproval Flag** | Required if moving to a new WABA. |
| **Transactional Notification Name** | `Crestline - Booking Confirmation` |
| **Generated Notification URL (Env Var)** | Store only in Render: `WANOTIFIER_BOOKING_WEBHOOK_URL` |

### 4) Video drop-off nudge (`video_dropoff_nudge` — legacy fallback; aligned to 2 parameters)
> [!NOTE]
> **Variable Count Discrepancy Resolved:**  
> Code ([`server/leadWhatsAppWorkflows.ts`](../server/leadWhatsAppWorkflows.ts) & [`server/cronJobs.ts`](../server/cronJobs.ts)) retired the 3 unused legacy templates (`booking_confirmed`, `video_dropoff_nudge`, `session_reminder`) from the active registry/validator while keeping string literals in historical SQL filters. Active Lead nudges use `crestline_nudge_01_gentle`, `crestline_nudge_02_interest`, and `crestline_nudge_03_action` (`[firstName, resumeUrl]`).

| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_NUDGE_CAMPAIGN` -> `video_dropoff_nudge` *(confirm AiSensy export!)* |
| **Exact Template Name** | `video_dropoff_nudge` |
| **Template Text** | `Hi {{1}}, you unlocked your training session earlier. Finish watching the remaining portion and book your 1-on-1 or webinar slot here: {{2}}` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Marketing` |
| **Header / Footer** | None confirmed *(verify AiSensy export)* |
| **Buttons** | None confirmed *(verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | `{{1}}` = `leadName`, `{{2}}` = `resumeUrl` (aligned) |
| **Example Variable Values** | `{{1}}`: `Rahul`, `{{2}}`: `https://crestline-webinar-funnel.onrender.com/?phone=919876543210` |
| **WANotifier Template Name** | *Owner to fill after resolving 1-var vs 2-var alignment* |
| **WANotifier Approval Status** | *Pending (`Requires Variable Count & Category Verification`)* |
| **Meta Reapproval Flag** | **YES** if template wording/variables change or new WABA is used; **category check (`Marketing` vs `Utility`) recommended**. |
| **Transactional Notification Name** | `Crestline - Video Drop-off Nudge` |
| **Generated Notification URL (Env Var)** | Store only in Render: `WANOTIFIER_NUDGE_WEBHOOK_URL` |

### 5) Session reminder (`session_reminder`)
| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_REMINDER_CAMPAIGN` -> `session_reminder` *(confirm against AiSensy export)* |
| **Exact Template Name** | `session_reminder` |
| **Template Text** | `Reminder: Hi {{1}}, your scheduled session starts {{2}}. Keep a pen and notebook ready and join using your link: {{3}}` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Utility` |
| **Header / Footer** | None confirmed *(verify AiSensy export)* |
| **Buttons** | None confirmed *(URL inline in body; verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | `{{1}}` = `recipientName`, `{{2}}` = `sessionTimeLabel`, `{{3}}` = `joinUrl` |
| **Example Variable Values** | `{{1}}`: `Rahul`, `{{2}}`: `in 1 hour (at 7:00 PM IST)`, `{{3}}`: `https://cal.id/crestline/session` |
| **WANotifier Template Name** | *Owner to fill* |
| **WANotifier Approval Status** | *Pending* |
| **Meta Reapproval Flag** | Required if moving to a new WABA. |
| **Transactional Notification Name** | `Crestline - Session Reminder` |
| **Generated Notification URL (Env Var)** | Store only in Render: `WANOTIFIER_REMINDER_WEBHOOK_URL` |

---

## 3. Generated Request JSON Structure (`Custom` vs `Default`)

[`server/wanotifier.ts`](../server/wanotifier.ts) supports two dashboard request formats:

### Recommended: `WANOTIFIER_PAYLOAD_MODE="custom"`
In each of the 5 WANotifier notifications, select **Webhook Request Data Format -> Custom**, click **"Listen for incoming request"**, and fire the exact schema generated by [`server/wanotifier.ts`](../server/wanotifier.ts#L47-L61):

```json
{
  "workflow": "booking_confirmed",
  "recipient": {
    "phone": "919876543210",
    "whatsapp_number": "+919876543210",
    "name": "Rahul"
  },
  "variables": {
    "recipientName": "Rahul",
    "sessionTimeLabel": "18 Dec 2026 at 7:00 PM IST",
    "actionUrl": "https://cal.id/crestline/session"
  },
  "templateParams": [
    "Rahul",
    "18 Dec 2026 at 7:00 PM IST",
    "https://cal.id/crestline/session"
  ]
}
```
Map `recipient.whatsapp_number` (or `recipient.phone`) to the WhatsApp recipient field and `templateParams.0`, `templateParams.1`, `templateParams.2` (or `variables.<key>`) to `{{1}}`, `{{2}}`, `{{3}}` inside the WANotifier UI, then **Save** the notification before sending test traffic.

### Alternative: `WANOTIFIER_PAYLOAD_MODE="default"`
If you keep WANotifier's dynamically generated `Default` JSON (`{ recipients, data }`), copy the exact key names under `data` from WANotifier's UI for each of the **8 target Lead/inbound Phase 1 notifications** and set the corresponding `WANOTIFIER_*_VAR_KEYS`:
- `WANOTIFIER_FUNNEL_VAR_KEYS` (2 keys)
- `WANOTIFIER_NUDGE_01_VAR_KEYS`, `WANOTIFIER_NUDGE_02_VAR_KEYS`, `WANOTIFIER_NUDGE_03_VAR_KEYS` (2 keys each)
- `WANOTIFIER_BOOKING_LEAD_VAR_KEYS` (5 keys)
- `WANOTIFIER_REMINDER_BOOKING_VAR_KEYS` (4 keys)
- `WANOTIFIER_REMINDER_EVENT_DAY_VAR_KEYS` (4 keys)
- `WANOTIFIER_REMINDER_FINAL_LEAD_VAR_KEYS` (4 keys)
- Plus any optional configured legacy Lead fallback (`WANOTIFIER_BOOKING_VAR_KEYS` (3), `WANOTIFIER_NUDGE_VAR_KEYS` (2), `WANOTIFIER_REMINDER_VAR_KEYS` (3)).
- *(Marked for removal -> Telegram; do **not** configure in WANotifier: `WANOTIFIER_ALERT_VAR_KEYS`, `WANOTIFIER_BOOKING_DL_VAR_KEYS`, `WANOTIFIER_REMINDER_FINAL_DL_VAR_KEYS`.)*

---

## 4. Configuration Validation Command

After populating `.env` locally or verifying Render environment variables, run the validator script (safe to run locally — never exposes or commits secrets):

```bash
npm run config:validate:wanotifier
```

It checks strictly the **8 Lead/inbound WhatsApp workflows** (`server/leadWhatsAppWorkflows.ts`):
1. All required Phase 1 `WANOTIFIER_*_WEBHOOK_URL` variables are valid `https://` URLs and distinct across workflows (plus validates any configured optional legacy URLs).
2. `WANOTIFIER_WEBHOOK_SECRET` is configured (with strong length check for HMAC-SHA256 verification).
3. If `WANOTIFIER_PAYLOAD_MODE="default"`, every `WANOTIFIER_*_VAR_KEYS` matches the expected variable count.
4. No secret URLs or tokens are printed to stdout/logs.
