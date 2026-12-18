# Crestline WhatsApp Messaging Architecture Specification — Phase 1

**Repository:** `NeelkanthMehta/crestline-webinar-funnel` (`feature/wanotifier-migration`)  
**Timezone Standard:** `Asia/Kolkata` (IST, UTC+05:30 fixed offset) for calendar-day calculations & display; UTC stored persistently in PostgreSQL (`TIMESTAMPTZ`).  
**Current Production Provider:** `WHATSAPP_PROVIDER="aisensy"` (preserved until live WANotifier account verification & owner sign-off complete).

> [!IMPORTANT]
> **Explicit Phase 1 Scope Exclusions:**
> - **No `REPLAY` keyword handling or replay templates** exist in Phase 1 and replay workflows have been removed from the active specification.
> - **No `JOIN` keyword handling or post-webinar automated keyword responses** exist in Phase 1. The `JOIN` keyword flow is planned for a **future, separate phase (Phase 2)** and no partial routes, keyword handlers, or speculative database changes are included in Phase 1.

---

## 1. Template & Workflow Inventory (11 Required + 3 Legacy Fallbacks)

Defined authoritatively in [`server/whatsappTemplates.ts`](../server/whatsappTemplates.ts).

| # | Workflow / Template ID | Category | Recipient Role | Explicit Consent Req. | Opt-Out / Suppression Check | Exact Variable Order (Index `{{1}}..{{N}}`) | WANotifier URL Env Var | AiSensy Campaign Env Var |
| :---: | :--- | :--- | :--- | :---: | :---: | :--- | :--- | :--- |
| 1 | `funnel_link_reply` | Utility | Inbound Contact | No (User-initiated chat) | Yes | 1. `recipientName`, 2. `trackedUrl` | `WANOTIFIER_FUNNEL_WEBHOOK_URL` | `AISENSY_FUNNEL_CAMPAIGN` |
| 2 | `downline_lead_alert` | Utility | Responsible DL | **Yes (Independent DL opt-in)** | Yes (DL phone) | 1. `leadName`, 2. `age`, 3. `location` | `WANOTIFIER_ALERT_WEBHOOK_URL` | `AISENSY_ALERT_CAMPAIGN` |
| 3 | `crestline_nudge_01_gentle` | **Marketing** | Lead (30 min) | **Yes (Lead opt-in)** | Yes | 1. `firstName`, 2. `resumeUrl` | `WANOTIFIER_NUDGE_01_WEBHOOK_URL` | `AISENSY_NUDGE_01_CAMPAIGN` |
| 4 | `crestline_nudge_02_interest` | **Marketing** | Lead (24 hours) | **Yes (Lead opt-in)** | Yes | 1. `firstName`, 2. `resumeUrl` | `WANOTIFIER_NUDGE_02_WEBHOOK_URL` | `AISENSY_NUDGE_02_CAMPAIGN` |
| 5 | `crestline_nudge_03_action` | **Marketing** | Lead (48 hours) | **Yes (Lead opt-in)** | Yes | 1. `firstName`, 2. `resumeUrl` | `WANOTIFIER_NUDGE_03_WEBHOOK_URL` | `AISENSY_NUDGE_03_CAMPAIGN` |
| 6 | `crestline_booking_confirmation_lead` | Utility | Booked Lead | **Yes (Lead opt-in)** | Yes | 1. `leadName`, 2. `eventDate`, 3. `eventTime`, 4. `venueOrMode`, 5. `joinUrl` | `WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL` | `AISENSY_BOOKING_LEAD_CAMPAIGN` |
| 7 | `crestline_booking_confirmation_dl` | Utility | Responsible DL | **Yes (Independent DL opt-in)** | Yes (DL phone) | 1. `participantName`, 2. `participantMobile`, 3. `participantEmail`, 4. `eventName`, 5. `eventDateTime`, 6. `bookingRef` | `WANOTIFIER_BOOKING_DL_WEBHOOK_URL` | `AISENSY_BOOKING_DL_CAMPAIGN` |
| 8 | `crestline_reminder_booking` | Utility | Booked Lead | **Yes (Lead opt-in)** | Yes | 1. `leadName`, 2. `eventDate`, 3. `eventTime`, 4. `joinUrl` | `WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL` | `AISENSY_REMINDER_BOOKING_CAMPAIGN` |
| 9 | `crestline_reminder_event_day` | Utility | Booked Lead | **Yes (Lead opt-in)** | Yes | 1. `leadName`, 2. `eventDate`, 3. `eventTime`, 4. `joinUrl` | `WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL` | `AISENSY_REMINDER_EVENT_DAY_CAMPAIGN` |
| 10 | `crestline_reminder_final_lead` | Utility | Booked Lead (T-60m) | **Yes (Lead opt-in)** | Yes | 1. `leadName`, 2. `eventDate`, 3. `eventTime`, 4. `joinUrl` | `WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL` | `AISENSY_REMINDER_FINAL_LEAD_CAMPAIGN` |
| 11 | `crestline_reminder_final_dl` | Utility | Responsible DL (T-60m) | **Yes (Independent DL opt-in)** | Yes (DL phone) | 1. `eventDate`, 2. `eventTime`, 3. `participantCount`, 4. `joinUrl` | `WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL` | `AISENSY_REMINDER_FINAL_DL_CAMPAIGN` |
| L1 | `booking_confirmed` *(Legacy rollback)* | Utility | Lead | **Yes (Lead opt-in)** | Yes | 1. `recipientName`, 2. `sessionTimeLabel`, 3. `actionUrl` | `WANOTIFIER_BOOKING_WEBHOOK_URL` | `AISENSY_BOOKING_CAMPAIGN` |
| L2 | `video_dropoff_nudge` *(Legacy — aligned to 2 params)* | **Marketing** | Lead | **Yes (Lead opt-in)** | Yes | 1. `leadName`, 2. `resumeUrl` | `WANOTIFIER_NUDGE_WEBHOOK_URL` | `AISENSY_NUDGE_CAMPAIGN` |
| L3 | `session_reminder` *(Legacy rollback)* | Utility | Lead | **Yes (Lead opt-in)** | Yes | 1. `recipientName`, 2. `sessionTimeLabel`, 3. `joinUrl` | `WANOTIFIER_REMINDER_WEBHOOK_URL` | `AISENSY_REMINDER_CAMPAIGN` |

*(Each of the 11 required workflows also has its corresponding `WANOTIFIER_*_VAR_KEYS` and `WANOTIFIER_*_PARAM_COUNT` environment variable documented in [`.env.example`](../.env.example), [`render.yaml`](../render.yaml), and [`docs/wanotifier-template-migration.md`](./wanotifier-template-migration.md).)*

---

## 2. Progressive Nudge Sequence (`crestline_nudge_01..03`)

Implemented in [`server/whatsappScheduler.ts`](../server/whatsappScheduler.ts), [`server/leadCapture.ts`](../server/leadCapture.ts), and [`server/cronJobs.ts`](../server/cronJobs.ts).

| Stage | Timing After Qualifying Event (`nudge_anchor_at`) | Expiry Cutoff | Purpose |
| :--- | :--- | :--- | :--- |
| Nudge 1 (`crestline_nudge_01_gentle`) | `+30 minutes` | `+24 hours` | Gentle reminder to finish watching & book |
| Nudge 2 (`crestline_nudge_02_interest`) | `+24 hours` | `+48 hours` | Build interest & highlight the value of the briefing |
| Nudge 3 (`crestline_nudge_03_action`) | `+48 hours` | `+72 hours` | Encourage booking action before window closes |

### Behaviour & Guarantees
- **Qualifying Timestamp Preservation:** `leads.nudge_anchor_at` is set on initial lead submission (`POST /api/lead` / `/api/leads`) or `video_start` / `form_submit` telemetry (`COALESCE(nudge_anchor_at, ...)`). Repeated lead submissions or webhook retries for the same unbooked phone within 72h preserve the earliest active `nudge_anchor_at` so the 30m/24h/48h sequence does not reset or duplicate.
- **Immediate Cancellation on Booking:** Confirming a Cal ID appointment or Webinar.gg registration immediately cancels all pending/`failed_retryable` Nudge jobs (`cancelPendingLeadNudges()`) and sets `leads.nudge_cancelled_at`.
- **Supersession & Staleness Protection:** If cron executes late (e.g., at `T + 25h` when Stage 1 never sent), Stage 1 is marked `cancelled` (`superseded_by_later_stage`) and only Stage 2 is dispatched. After `T + 72h` (`expires_at`), remaining Nudges expire cleanly (`nudge_sequence_expired`). At most one Nudge fires per Lead in a single cron pass, and if an earlier stage entered `suppressed` or `dead_letter`, later stages are cancelled safely.
- **`video_dropoff_nudge` Discrepancy Resolved:** Code, `WANOTIFIER_NUDGE_PARAM_COUNT`, `wanotifierConfigValidator.ts`, and tests are all aligned on **2 parameters** (`leadName`, `resumeUrl`).

---

## 3. Booking Confirmation Flows (Lead & Responsible DL)

Implemented in `handlePostBookingNotifications()` in [`server/whatsappScheduler.ts`](../server/whatsappScheduler.ts), invoked by `/api/webhooks/cal-id`, `/api/webinar/register` (`/api/webinar-register`), and `/api/webinars/register`.

- **Lead Confirmation (`crestline_booking_confirmation_lead`):**
  - Sent individually to the Lead's validated WhatsApp number when `whatsapp_opt_in === true` and not opted out / suppressed.
  - Distinct mode labels and join URLs:
    - **Cal ID:** `venueOrMode = "Personal 1-on-1 Call (Cal ID)"`, `joinUrl` = Cal ID booking/video link.
    - **Webinar.gg:** `venueOrMode = "Live Online Webinar (Webinar.gg)"`, `joinUrl` = participant's personalized one-time Webinar.gg room link.
- **Responsible DL Confirmation (`crestline_booking_confirmation_dl`):**
  - Resolved strictly via `leads.assigned_downline_id` (Tier 1 sponsor lock or Tier 2 fallback routing).
  - Requires active routing status (`downlines.is_active = TRUE`), valid 10-digit WhatsApp phone, **AND** explicit independent DL WhatsApp opt-in (`downlines.whatsapp_opt_in = TRUE` or non-lead verified consent in `whatsapp_consents` such as `'inbound_whatsapp_start'` / `'admin_verified_dl_opt_in'`). Being active in `downlines` NEVER grants WhatsApp consent automatically, and Lead consent NEVER substitutes for DL consent.
  - Never broadcasts to other DLs or groups. If no consented active valid DL exists, the scheduler skips DL notification conservatively (`MISSING_WHATSAPP_CONSENT` / `RECIPIENT_OPTED_OUT`) and proceeds safely with the Lead notification.
  - **DL Consent Capture & Reconciliation:** Explicit DL consent is captured either via (a) verified partner opt-in in `/admin` (`recordDownlineConsent()`, unchecked/NULL by default for all new and historical DLs), (b) inbound WhatsApp `START`/`RESTART` (`clearWhatsAppOptOut()`), or (c) verified consent import (`npm run db:reconcile:consent` -> non-`web_lead_form` `whatsapp_consents`). Historical DLs are never migrated to opted-in automatically. Any active `STOP` suppression is never overridden by admin toggles.
- **Duplicate Webhook Idempotency:** Outbox `job_key` scopes confirmations per booking (`crestline_booking_confirmation_lead:lead:<id>:<bookingKeySuffix>` and `crestline_booking_confirmation_dl:dl:<dlId>:lead:<id>:<bookingKeySuffix>`).

---

## 4. Reminder Scheduling Rules (`Asia/Kolkata` / IST)

Implemented in `computeBookingReminderPlan()` and `scheduleBookingReminders()` in [`server/whatsappScheduler.ts`](../server/whatsappScheduler.ts) and verified live before dispatch in [`server/cronJobs.ts`](../server/cronJobs.ts).

1. **Next-Day & Alternate-Day Booking Reminders (`crestline_reminder_booking`):**
   - Triggered when the booking's IST calendar date is **more than 2 calendar days** before the event's IST calendar date (`calendarDaysBefore > 2`).
   - Scheduled at **09:00 AM IST** on `bookingIstDate + 1`, `+ 3`, `+ 5`, ... strictly before `eventIstDate`.
   - Window expires at `min(eventStart, 09:00 AM IST + 3 hours)` so stale morning messages never go out late in the afternoon.
2. **Event-Day Morning Reminder (`crestline_reminder_event_day`):**
   - Scheduled at **09:00 AM IST on `eventIstDate`** ONLY when all conditions hold:
     1. Booking is confirmed and event has not started/ended (`09:00 AM IST < eventStartUtc`).
     2. Lead booked **before** `09:00 AM IST` on `eventIstDate` (never sent retrospectively if booked at or after 09:00 AM IST on event day).
     3. **No morning reminder was scheduled or sent on the preceding IST calendar day (`eventIstDate - 1`)** (e.g., for `D = 4`, `D + 3` falls on `eventIstDate - 1`, so `crestline_reminder_event_day` is suppressed).
     4. Maximum **1 morning reminder per Lead per IST calendar day** across all bookings (`hasMorningReminderSentOnIstDate()` checks both `whatsapp_outbound_jobs` and `whatsapp_message_logs`).
3. **Final 60-Minute Reminders (`crestline_reminder_final_lead` & `crestline_reminder_final_dl`):**
   - Scheduled independently at `eventStartUtc - 60 minutes` (preserving the 60-min reminder even when the Lead booked after 09:00 AM IST on event day).
   - **Lead (`crestline_reminder_final_lead`):** `[leadName, eventDate, eventTime, joinUrl]`.
   - **DL (`crestline_reminder_final_dl`):** `[eventDate, eventTime, participantCount, joinUrl]`:
     - Contains **zero participant PII** (no participant phone, email, or name list).
     - For Webinar.gg occurrences, batches per `(downline_id, webinar_id, startEpochSec)`, refreshes `participantCount` dynamically from confirmed non-cancelled registrations assigned to that DL before dispatch, and strips `?token=...` via `sanitizeDlWebinarJoinUrl()` so no participant's one-time token leaks.
4. **Rescheduling & Cancellation Reconciliation:**
   - Rescheduling cancels old pending/`failed_retryable` reminder jobs (`cancelBookingRemindersForLead()`) and creates fresh schedules for the updated UTC timestamp.
   - Cancellation marks pending reminders `cancelled`, reverts Cal ID status or cancels `webinar_registrations.status = 'cancelled'`, and cancels a DL's shared Webinar.gg 60-min reminder only when 0 confirmed participants remain for that DL + webinar.

### Ambiguous Edge Cases — Documented Proposed Defaults
1. **Bookings made `< 60 minutes` before event start:** `crestline_reminder_final_lead` and `crestline_reminder_final_dl` still remain eligible if `now < eventStartUtc` (since confirmation just ran or cron ticks before event start), with `expires_at = eventStartUtc`, so attendees who book 30–45 minutes before start still do not receive stale reminders after start, and bookings with `D = 0` after 09:00 AM IST skip the morning reminder cleanly. *(If immediate-before-start leads already received booking confirmation with the join URL within < 60m and you prefer suppressing the 60m reminder when `eventStart - bookedAt < 75m`, add a 75m cutoff before production Phase 2.)*
2. **Cal ID reschedules via webhook (`BOOKING_RESCHEDULED`) vs same-slot repeat webhooks:** `BOOKING_CREATED` with the same `calBookingUid` deduplicates via `bookingKeySuffix`, whereas `BOOKING_RESCHEDULED` / `BOOKING_UPDATED` invokes `rescheduleCalIdBookingAndReminders()` and issues a fresh reschedule confirmation only once per new timestamp (`:resched:<epochSec>`).
3. **Events starting right after IST midnight (e.g. `00:30 IST`):** `calendarDaysBetweenIst` uses `Asia/Kolkata` calendar dates (`YYYY-MM-DD`). An event at `00:30 IST` on Dec 21 has `eventMorningMs = 09:00 IST Dec 21 > eventStartMs`, so `crestline_reminder_event_day` is automatically omitted while D+1/alternate-day reminders strictly prior to Dec 21 and the `23:30 IST` Dec 20 final 60-min reminder run normally.

---

## 5. Planned Phase 2 (Out of Scope Now)

- **Future Phase 2 — `JOIN` Keyword Workflow:** Live event check-in / joining-link delivery triggered when a registered participant sends `JOIN` on WhatsApp will be designed, implemented, and tested separately in Phase 2 after Phase 1 templates and WANotifier cutover are verified.
