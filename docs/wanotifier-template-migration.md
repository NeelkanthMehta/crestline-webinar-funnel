# WANotifier Template & Transactional Notification Migration Guide

**Companion Workbook:** [wanotifier-template-migration.xlsx](wanotifier-template-migration.xlsx)  
**Target Provider:** WANotifier Advanced (`https://wanotifier.com/`)  
**Codebase Reference:** [`server/whatsappTemplates.ts`](../server/whatsappTemplates.ts), [`server/wanotifier.ts`](../server/wanotifier.ts), [`.env.example`](../.env.example)  
**Security Rule:** Never write real API keys, signing secrets, or unique WANotifier notification trigger URLs into this Markdown file, the companion `.xlsx` workbook, or any Git-tracked file. Store all live credentials only in Render environment variables or your owner password vault.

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

## 2. Five Required Templates & Transactional Notifications

Exact template copy and sample values below reflect the Meta template definitions documented during migration onboarding alongside the exact parameter order currently implemented in [`server/whatsappTemplates.ts`](../server/whatsappTemplates.ts). **Do not rewrite or alter approved template copy without logging the change and flagging Meta reapproval.**

### 1) Funnel link reply (`funnel_link_reply`)
| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_FUNNEL_CAMPAIGN` -> `funnel_link_reply` *(confirm against AiSensy export)* |
| **Exact Template Name** | `funnel_link_reply` |
| **Template Text** | `Hi {{1}}, thank you for reaching out! Tap the link below to unlock your training video and reserve your session seat: {{2}}` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Utility` |
| **Header / Footer** | None confirmed in repository *(verify AiSensy export)* |
| **Buttons** | None confirmed *(URL embedded in body; verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | `{{1}}` = `recipientName` (default `'Prospect'`), `{{2}}` = `trackedUrl` |
| **Example Variable Values** | `{{1}}`: `Rahul`<br>`{{2}}`: `https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=123456789012` *(Owner sample used `cresdtline` typo; keep approved template body untouched)* |
| **WANotifier Template Name** | *Owner to fill after WABA sync / submission* |
| **WANotifier Approval Status** | *Pending (`Pending Sync` / `Submitted` / `Approved`)* |
| **Meta Reapproval Flag** | Required if new WABA is created; keep existing body intact if retained on same WABA. |
| **Transactional Notification Name** | `Crestline - Funnel Link Reply` |
| **Generated Notification URL (Env Var)** | Store only in Render: `WANOTIFIER_FUNNEL_WEBHOOK_URL` *(never commit actual URL)* |

### 2) Downline lead alert (`downline_lead_alert`)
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

### 4) Video drop-off nudge (`video_dropoff_nudge`) — FLAGGED FOR REAPPROVAL / CODE ALIGNMENT
> [!WARNING]
> **Critical Variable Count Mismatch Found in Repository:**
> - **Supplied Template Body** contains **2 variables** (`{{1}}` = name, `{{2}}` = funnel resume URL):  
>   `Hi {{1}}, you unlocked your training session earlier. Finish watching the remaining portion and book your 1-on-1 or webinar slot here: {{2}}`
> - **Current Application Code** ([`server/whatsappTemplates.ts:73,161-171`](../server/whatsappTemplates.ts) & [`server.ts:635`](../server.ts)) passes only **1 variable** (`leadName`).
> - If this 2-variable template is invoked by the current 1-variable payload, Meta rejects the request with error **`132000` (Template parameter count mismatch)**.
> - **Required Decision Before Go-Live:**
>   1. **Option A (Code Update):** Add `{{2}}` (tracked resume URL `/?phone=...&ref=...`) in `server/whatsappTemplates.ts` and `server.ts` `/api/cron/run` so it supplies `[leadName, trackedUrl]` matching the 2-variable template.
>   2. **Option B (Template Edit -> Meta Reapproval Required):** Remove `{{2}}` in the WANotifier template (`Hi {{1}}, ...`), which **requires Meta reapproval** and also risks Meta reclassifying promotional nudge wording as **`Marketing`** instead of `Utility`.

| Field | Value / Owner Entry |
| :--- | :--- |
| **Existing AiSensy Campaign Env / Default** | `AISENSY_NUDGE_CAMPAIGN` -> `video_dropoff_nudge` *(confirm AiSensy export!)* |
| **Exact Template Name** | `video_dropoff_nudge` |
| **Template Text** | `Hi {{1}}, you unlocked your training session earlier. Finish watching the remaining portion and book your 1-on-1 or webinar slot here: {{2}}` |
| **Language** | `English` (`en`) |
| **Meta Category** | `Utility` *(Flagged: Meta may reclassify nudge follow-ups as `Marketing`)* |
| **Header / Footer** | None confirmed *(verify AiSensy export)* |
| **Buttons** | None confirmed *(verify AiSensy export)* |
| **Media Requirements** | None (Text only) |
| **Variable Order (Code -> Meta)** | Template expects `{{1}}` = `leadName`, `{{2}}` = URL; Code currently sends `[leadName]` only |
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
If you keep WANotifier's dynamically generated `Default` JSON (`{ recipients, data }`), copy the exact key names under `data` from WANotifier's UI for each notification and set:
- `WANOTIFIER_FUNNEL_VAR_KEYS` (2 comma-separated keys)
- `WANOTIFIER_ALERT_VAR_KEYS` (3 comma-separated keys)
- `WANOTIFIER_BOOKING_VAR_KEYS` (3 comma-separated keys)
- `WANOTIFIER_NUDGE_VAR_KEYS` (1 key in current code; 2 if `video_dropoff_nudge` is updated)
- `WANOTIFIER_REMINDER_VAR_KEYS` (3 comma-separated keys)

---

## 4. Configuration Validation Command

After populating `.env` locally or verifying Render environment variables, run the validator script (safe to run locally — never exposes or commits secrets):

```bash
npm run config:validate:wanotifier
```

It checks that:
1. All 5 `WANOTIFIER_*_WEBHOOK_URL` variables are valid `https://` URLs and distinct across workflows (no accidental duplicate webhook URLs).
2. `WANOTIFIER_WEBHOOK_SECRET` is configured (with strong length check for HMAC-SHA256 verification).
3. If `WANOTIFIER_PAYLOAD_MODE="default"`, every `WANOTIFIER_*_VAR_KEYS` matches the expected variable count.
4. No secret URLs or tokens are printed to stdout/logs.
