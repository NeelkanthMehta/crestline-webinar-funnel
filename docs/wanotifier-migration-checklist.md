# Migration Checklist: AiSensy to WANotifier Advanced

**Repository:** `https://github.com/NeelkanthMehta/crestline-webinar-funnel` (`rajivs-forever-webinar-funnel`)  
**Branch:** `feature/wanotifier-migration`  
**Target Plan:** WANotifier Advanced (₹4,999/month)  
**Reference Audit:** [`docs/wanotifier-migration-audit.md`](./wanotifier-migration-audit.md)

---

## 1. Pre-Migration Discovery & AiSensy Export

- [ ] **Inspect live Render environment variables** for `crestline-webinar-funnel`: record current `AISENSY_API_KEY`, `AISENSY_*_CAMPAIGN`, `FUNNEL_WHATSAPP_NUMBER`, `APP_URL`, and `CRON_SECRET`.
- [ ] **Check live PostgreSQL `app_meta` overrides** via `/admin` -> **Funnel & Schedulers** (`funnel_whatsapp_number`, `funnel_prefilled_message`, `webinar_gg_series_id`).
- [ ] **Audit all 5 live templates in AiSensy Dashboard** and export exact copy, language, category (`Utility` vs `Marketing`), header/buttons, and `{{1}}..{{N}}` variable definitions:
  - [ ] `funnel_link_reply` (confirm whether live AiSensy template expects 1 param `[trackedUrl]` or 2 params `['Prospect', trackedUrl]` per commit `282bafb`)
  - [ ] `downline_lead_alert` (`[name, age, location]`)
  - [ ] `booking_confirmed` (`[name, dateTimeIST, joinOrBookingUrl]`)
  - [ ] `video_dropoff_nudge` (`[name]`)
  - [ ] `session_reminder` (`[name, dateTimeIST, joinOrBookingUrl]`)
- [ ] **Export AiSensy contacts, tags, and opt-out/blocked list** (CSV/JSON) before touching WABA settings.
- [ ] **Identify external 5-minute cron provider** calling `GET /api/cron/run` (`x-cron-secret: <CRON_SECRET>`).
- [ ] **Verify Meta Business Manager Admin access** for WABA number release/2FA removal.

---

## 2. WANotifier Advanced Account Configuration & WABA Migration

- [ ] **Verify WANotifier Advanced (₹4,999/month) capabilities & API docs** before coding:
  - [ ] Transactional notification / template send REST endpoint, HTTP method, auth header/key format, and JSON body schema
  - [ ] Parameter passing format (positional array vs. named/numbered key-value map) and contact auto-upsert behavior
  - [ ] Inbound message webhook JSON schema and webhook signature/secret verification mechanism
  - [ ] Delivery/read/failed status webhook schema
  - [ ] API rate limits (requests/sec and bursts for `/api/cron/run` up to 200 leads/webinars)
  - [ ] Built-in `STOP` / unsubscribe suppression behavior and conflict checks with WANotifier chatbot/auto-reply rules
- [ ] **Plan WABA phone number transition:**
  - [ ] *If migrating existing WABA number:* Disable Two-Factor Authentication (2FA) on the number in AiSensy / Meta WhatsApp Manager, disconnect from AiSensy BSP only at scheduled cutover, and complete WANotifier Embedded Signup.
  - [ ] *If provisioning a new WhatsApp number:* Update `FUNNEL_WHATSAPP_NUMBER` in Render env and `funnel_whatsapp_number` in `/admin` Settings so `PartnerGenerator.tsx` generates `https://wa.me/<new-number>?text=...` links.
- [ ] **Generate WANotifier API credentials** and store securely in Render secrets (never commit to `.env` or repo).
- [ ] **Disable conflicting default WANotifier auto-replies** on inbound messages so prospects do not receive duplicate messages alongside the webhook reply.

---

## 3. Template / Notification Migration (5 Templates)

Create and obtain **Meta approval** in WANotifier for all 5 templates before cutover:

- [ ] **1. `funnel_link_reply` (Inbound Referral Reply)**
  - Trigger: Inbound WhatsApp webhook (`server/aisensyWebhook.ts` -> WANotifier webhook handler)
  - Params: `['Prospect', trackedUrl]` (2 params in current `282bafb` code; confirm against live template)
  - Verify link clickability inside WhatsApp (`https://<APP_URL>/?phone=<10-digits>&ref=<refId>`)
- [ ] **2. `downline_lead_alert` (Downline Sponsor Alert)**
  - Trigger: `POST /api/lead` when Priority 1 `sponsor_lock` matches active downline (`server/leadCapture.ts`)
  - Params: `[prospectName, ageString, city]` (3 params)
- [ ] **3. `booking_confirmed` (Cal ID & Webinar.gg Confirmation)**
  - Triggers: `POST /api/webhooks/cal-id`, `POST /api/webinar-register` / `/api/webinar/register`, `POST /api/webinars/register`
  - Params: `[leadName, istDateTimeOrSlotLabel, joinOrCalUrl]` (3 params)
- [ ] **4. `video_dropoff_nudge` (30-Minute Unbooked Nudge)**
  - Trigger: `GET /api/cron/run` (`booking_status = 'lead'`, age >= 30m, `dropoff_nudge_sent = FALSE`)
  - Params: `[leadName]` (1 param)
- [ ] **5. `session_reminder` (24h & 1h Reminders)**
  - Trigger: `GET /api/cron/run` (`leads.appointment_start_at` and `webinar_registrations.webinar_start_utc`)
  - Params: `[name, istDateTime, joinOrCalUrl]` (3 params)

---

## 4. Consent & Opt-In / Opt-Out Migration

- [ ] **Backfill & preserve historical opt-outs:** Import AiSensy opted-out/blocked phone numbers into WANotifier suppression list and PostgreSQL (if adding local opt-out table/column).
- [ ] **Add database consent & opt-out columns (`server/db.ts` & `schema.sql`):**
  - [ ] Track `whatsapp_opt_in` / `whatsapp_opt_in_at` on `leads` (if explicit consent is captured).
  - [ ] Track `whatsapp_opt_out` / `whatsapp_opt_out_at` (keyed by 10-digit `phone_key` or on `leads` & `whatsapp_referrals`) so `/api/cron/run` and booking confirmations skip opted-out users.
- [ ] **Update Step 1 Lead Form (`src/pages/ProspectFunnel.tsx`) if required:** Add explicit WhatsApp notification consent checkbox/disclosure for booking confirmations and reminders.
- [ ] **Implement `STOP` / `UNSUBSCRIBE` keyword handling** in the inbound WANotifier webhook handler before triggering `funnel_link_reply`.
- [ ] **Confirm whether Priority 2 fallback downlines (`round_robin` / `city_match`) should also receive `downline_lead_alert`** upon booking confirmation (currently only Priority 1 `sponsor_lock` triggers an alert at Step 1).

---

## 5. Repository Changes (When Ready to Implement)

*(Expected scope: **9** core swap files + **3** schema/consent files + **5** documentation files = **17 files total**.)*

- [ ] **Outbound Client (`server/aisensy.ts` -> `server/wanotifier.ts`):**
  - [ ] Implement WANotifier transactional notification API request, auth header/key, timeout (`8_000` ms or configured), and structured error logging.
  - [ ] Decide phone number formatting rules: keep India `91` normalization (`normalizePhoneKey`) or support international E.164 numbers for 7–15 digit leads.
  - [ ] Add retry/backoff or rate-limit awareness for `/api/cron/run` bursts without blocking lead/webhook HTTP responses.
- [ ] **Inbound Webhook Handler (`server/aisensyWebhook.ts` -> `server/wanotifierWebhook.ts`):**
  - [ ] Verify WANotifier webhook signature/secret header (fail closed in production like `CAL_ID_WEBHOOK_SECRET`).
  - [ ] Parse WANotifier inbound message structure (sender phone, message text / interactive reply, message ID).
  - [ ] Retain `REF_TAG_REGEX`, `normalizeRefId`, `upsertWhatsAppReferral`, `findWhatsAppReferralByPhone`, and `buildTrackedFunnelUrl`.
  - [ ] Replace or back in-memory `recentDeliveries` `Map` with PostgreSQL-backed deduplication (keyed by provider message ID) so deduplication survives Render restarts.
  - [ ] Log delivery/read/failed status callbacks (instead of silently discarding) if troubleshooting visibility is desired.
- [ ] **Route & Handler Wiring:**
  - [ ] Update `server.ts` (imports, mount `POST /api/webhooks/wanotifier`, optionally retain `POST /api/webhooks/aisensy` temporarily or return `410` after cutover, update Cal ID webhook & `/api/cron/run` & `/api/webinar/register`).
  - [ ] Update `server/leadCapture.ts` (replace `sendAiSensyTemplate` & `AISENSY_ALERT_CAMPAIGN`).
  - [ ] Update `server/webinar.ts` (replace `sendAiSensyTemplate` & `AISENSY_BOOKING_CAMPAIGN`).
- [ ] **Environment & Deployment Config:**
  - [ ] Update `.env.example` with WANotifier env vars (credentials, notification/template IDs, webhook secret).
  - [ ] Update `render.yaml` `envVars` to replace `AISENSY_*` keys with WANotifier keys.
- [ ] **Documentation & Agent Skills:**
  - [ ] Update `README.md`, `AGENTS.md`, `.github/copilot-instructions.md`, `.agents/skills/codebase-guide/SKILL.md`, and `.agents/skills/codebase-guide/references/api-and-schema.md`.

---

## 6. Webhook & Cron Configuration

- [ ] **Configure WANotifier Inbound Webhook URL:** `https://<your-domain>/api/webhooks/wanotifier` with the configured secret/signature header.
- [ ] **Verify Partner Generator (`/?mode=partner` & `/admin?tab=partner`):** Confirm `WHATSAPP_NUMBER` and `PREFILLED_MESSAGE` generate valid `https://wa.me/...` links whose prefilled `[Ref:<12-digit-ID>]` text arrives intact at `/api/webhooks/wanotifier`.
- [ ] **Verify `CAL_ID_WEBHOOK_SECRET` & `WEBINAR_GG_WEBHOOK_SECRET`:** Confirm existing Cal ID and Webinar.gg webhooks remain untouched and still trigger WANotifier `booking_confirmed` notifications.
- [ ] **Verify External 5-Minute Cron (`GET /api/cron/run`):** Ensure `x-cron-secret` continues running without overlap (`pg_try_advisory_lock(724190317)`), sending nudges/reminders and only flipping `dropoff_nudge_sent` / `reminder_24h_sent` / `reminder_1h_sent` when WANotifier returns success.

---

## 7. Automated & Staging Verification Tests

- [ ] **Fix baseline `282bafb` test drift and migrate test suites:**
  - [ ] Update `server/__tests__/aisensy-webhook.test.ts` (or rename to `wanotifier-webhook.test.ts`) for WANotifier outbound payload, inbound payload fixtures, webhook secret verification (`401` on invalid secret), dedup, opt-out (`STOP`), and status callbacks.
  - [ ] Update `server/__tests__/e2e-referral-journey.test.ts` for WANotifier client/webhook and verify Priority 1 `sponsor_lock` survival across `round_robin`, `city_match`, and `post_webinar_hold`.
- [ ] **Add unit tests for cron & booking triggers (recommended):** Verify `GET /api/cron/run`, `POST /api/webhooks/cal-id`, and `POST /api/webinar/register` invoke WANotifier with expected parameters and only set DB flags on delivery success.
- [ ] **Run local verification checks:**
  - [ ] `npm run lint` (`tsc --noEmit`, ensuring ESM `.ts` imports and `erasableSyntaxOnly` pass)
  - [ ] `npm test` (`node --test server/__tests__/*.test.ts` — 100% pass)
  - [ ] `npm run build` (`vite build`)
  - [ ] `npm run db:init` (if schema changes were added, against staging NeonDB)
- [ ] **Run staging end-to-end smoke test (real WANotifier sandbox/test number):**
  - [ ] Partner link (`https://wa.me/... [Ref:910000847301]`) -> inbound webhook -> `whatsapp_referrals` row -> `funnel_link_reply` received on WhatsApp
  - [ ] Open tracked link -> submit Step 1 -> `downline_lead_alert` received by test downline
  - [ ] Watch video past `UNLOCK_AT_PERCENT` -> book Cal ID & Webinar.gg -> `booking_confirmed` received
  - [ ] Trigger `/api/cron/run` -> verify `video_dropoff_nudge` (on `>30m` unbooked lead) and `session_reminder` (on 24h/1h booking)
  - [ ] Send `STOP` reply -> verify opt-out persisted and subsequent cron run skips lead

---

## 8. Cutover Plan

1. **Freeze Schema & Deploy Code:** Merge `feature/wanotifier-migration` after staging sign-off; deploy to Render with WANotifier env vars set (keeping `AISENSY_*` env vars temporarily if running dual-webhook fallback).
2. **Pre-Cutover Sanity Check:** Hit `GET /api/health` (`{ ok: true, database: "postgresql" }`) and `GET /api/config`.
3. **Switch WhatsApp Provider:**
   - Complete WABA number migration/connection in WANotifier (or update `WHATSAPP_NUMBER` in `/admin` Settings if using a new number).
   - Enable WANotifier inbound webhook pointing to `https://<prod-domain>/api/webhooks/wanotifier`.
   - Disable AiSensy inbound webhook and outbound API campaigns so prospects are never double-messaged.
4. **Live Smoke Verification (within 15 minutes of cutover):**
   - Send a test `[Ref:...]` message from a test phone -> confirm `funnel_link_reply` arrives and `whatsapp_referrals` updates.
   - Submit a test lead -> confirm `downline_lead_alert` arrives.
   - Monitor Render logs for `[WANotifier]` errors and confirm next 5-minute `/api/cron/run` returns `{ ok: true, nudges, reminders }` with no `4xx`/`5xx`.
5. **48-Hour Post-Cutover Audit:** Review WANotifier delivery/failure logs, NeonDB `leads` (`dropoff_nudge_sent`, `reminder_24h_sent`, `reminder_1h_sent`), and Render logs before removing legacy AiSensy code/routes/env vars.

---

## 9. Rollback Plan

If critical failures occur during or immediately after cutover (e.g., WANotifier API rejecting requests, webhook payload mismatch, or template delivery failures):

1. **Immediate Application Rollback:**
   - In Render Dashboard, redeploy the previous known-good `main` deployment (or revert the merge commit on `main`) so `server/aisensy.ts` and `/api/webhooks/aisensy` are active again.
2. **Cron & Outbound Protection:**
   - Note that `GET /api/cron/run` only sets `dropoff_nudge_sent`, `reminder_24h_sent`, and `reminder_1h_sent` to `TRUE` when delivery succeeds (`server.ts:609-615,654-657`). Failed WANotifier sends remain `FALSE` and will automatically be retried once rolled back (unless the appointment/webinar start time has passed).
3. **WhatsApp / WABA Fallback:**
   - *If using a new WhatsApp number for WANotifier:* Revert `WHATSAPP_NUMBER` in `/admin` Settings (or `FUNNEL_WHATSAPP_NUMBER`) to the AiSensy number and re-enable the AiSensy webhook. Zero WABA re-migration required.
   - *If WABA number was already migrated off AiSensy:* You cannot hot-switch the same WABA number back to AiSensy without repeating Meta Embedded Signup / 2FA re-verification; instead, pause `/api/cron/run` if needed to avoid dropping leads silently while hotfixing the WANotifier adapter on `server/wanotifier.ts`, or temporarily point `WHATSAPP_NUMBER` to a backup AiSensy WABA number if one is available.
4. **Database Safety:** Ensure any schema additions (opt-in/opt-out columns or dedup tables) are strictly additive (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`) with safe defaults so rolling back application code never breaks SQL queries.
