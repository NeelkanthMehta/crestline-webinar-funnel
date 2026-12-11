---
name: codebase-guide
description: >-
  Architectural map, routing flows, telemetry/KPI rules, and verification
  procedures for rajivs-forever-webinar-funnel. Use when modifying API routes,
  PostgreSQL schema/analytics, downline routing, YouTube/Cal.com funnel steps,
  or admin dashboard behavior.
---

# Rajiv's Forever Webinar Funnel — Codebase Guide

Full-stack TypeScript monolith (`server.ts` + `server/` + `src/`) backed by PostgreSQL (`pg` / NeonDB) with a React 19 + Tailwind CSS v4 + Vite SPA.

## Core Flows

1. **Prospect Funnel (`/`)** — `src/pages/ProspectFunnel.tsx`
   - Parses URL context via `readUrlContext()` (`?sponsor=`, `?ref=`, `?phone=`, `?email=`, `?referral_phone=`, `?utm_source=`, `?utm_campaign=`, `?utm_content=`).
   - Session ID stored in `sessionStorage` (`rajivs_forever_funnel_sid`, fallback `crestline_funnel_sid`, wrapped in `try/catch` for restricted in-app WebViews).
   - **Step 1 (Lead Capture):** Validates name (`>=2`), age (`18–99`), gender (`Male`/`Female`/`Other`), location (`>=2`), phone (`7–15` digits); `POST /api/lead` (never blocks UX on network stall).
   - **Step 2 (Video Gate):** `src/components/YouTubePlayer.tsx` loads `https://www.youtube.com/iframe_api` only for URLs matched by `getYouTubeVideoId()`. Muted autoplay + unmute button; unlocks Step 3 at `config.UNLOCK_AT_PERCENT`.
   - **Step 3 (Location-Based Booking):** Renders a two-tab switcher (`role="tablist"`, `one_on_one` vs `webinar`) governed by `config.CAL_EMBED_MODE` (`inline` vs `new_tab`), both firing `booking_click` telemetry once per session:
     - **Option 1 · Cal ID ("I am in Mumbai"):** Uses `src/components/CalIdBooking.tsx` + `public/cal-id-embed.html` (`inline`) or a prefilled `https://cal.id/...` link (`new_tab`) with `name` and `notes` (`Ref: ... | Phone: ... | ASL: age/sex/location`).
     - **Option 2 · Webinar.gg ("I am out of Mumbai"):** Fetches `GET /api/webinar/options` (dynamic next-2 recurring occurrences from `WEBINAR_GG_SERIES_ID` formatted in IST `Asia/Kolkata`, or static `slot_1`/`slot_2` fallback), requires a valid email in the UI form, registers via `POST /api/webinar/register` (API also retains `<digits>@crestline-lead.local` fallback if email omitted), and shows `inviteAccepted`-aware confirmation, join URL, **Add to Google Calendar** link, and optional inline live room `<iframe>` (`CAL_EMBED_MODE === 'inline'`, listens for `webinar:ended` `postMessage`).

2. **Partner Link Generator (`/?mode=partner`)** — `src/pages/PartnerGenerator.tsx`
   - Requires exact 12-digit numeric Member ID (`isValidTwelveDigitId`), builds `https://wa.me/<WHATSAPP_NUMBER>?text=<PREFILLED_MESSAGE> [Ref:<12-digit-ID>]`, and offers a `/?ref=<ID>` funnel preview link.

3. **Admin Console (`/admin`)** — `src/pages/AdminDashboard.tsx`
   - Auth state via `/api/admin/auth/status` (`ADMIN_PASSCODE` env override or one-time `admin_auth` row `id = 1` using `crypto.scryptSync`).
   - Holds 12h HMAC-SHA256 Bearer token in React memory (`src/App.tsx`).
   - 6 tabs: `overview`, `retention`, `audience`, `downlines`, `spend`, `settings`.

## Key Subsystems & Reference Details

Read [API, Schema & Metrics Reference](./references/api-and-schema.md) when editing endpoints, SQL queries, analytics calculations, or downline routing.

- **Two-Tier Downline Routing (`server/db.ts` & `server.ts`):**
  - Priority 1 (`sponsor_lock`) runs during `POST /api/lead` via `findMatchingSponsorDownline(sponsorId, referralPhone)` matching `sponsor_code`, 12-digit `member_id`, or `whatsapp_phone` (full digits or trailing 10 digits).
  - Priority 2 (`round_robin`, `city_match`, `post_webinar_hold`) runs via `resolveLeadBookingRouting()` on `POST /api/cal-webhook` (`BOOKING_CREATED`) or `POST /api/webinar/register` when no active sponsor lock exists, via `pickCampaignFallbackDownline()`.
  - `round_robin` locks `app_meta` key `'last_assigned_slot'` with `SELECT ... FOR UPDATE` inside `withTransaction()`.
  - `PUT /api/admin/downline-slots` temporarily rewrites `sponsor_code` to `__TMP_<slot>_<ts>` inside a transaction before updating so slot swaps do not violate `UNIQUE(sponsor_code)`.

- **NeonDB TLS Pool (`server/db.ts`):**
  - `buildPoolConfig()` rewrites `?sslmode=require` on non-local hosts to `verify-full` to avoid `pg` v8 deprecation warnings.

- **Webinar Attendance Webhook & Reminder Scheduler (`server/webinar.ts`):**
  - `POST /api/webinar-webhook` (mounted before `express.json()`) handles `webinar.attendance.ready`, fetches `/webinar/:id/attendees`, updates `webinar_registrations.attended` / `watch_duration_seconds`, and promotes `leads.booking_status` to `'attended'`.
  - `startWebinarReminderScheduler()` sweeps `webinar_registrations` every 5 minutes to dispatch Make.com `webinar_reminder_24h` and `webinar_reminder_1h` webhooks.

- **Visual Design System (`STYLE.md` & `src/index.css`):**
  - Forever Living India palette (`#f4f4f4` canvas, `#111111` primary ink/CTAs, `#164e52` teal eyebrow, `#f7d117` Forever Gold footer), `0px` sharp corners, flat shadows, `Playfair Display` + `Montserrat`.

## Verification Checklist

1. After any TypeScript/React/server edit: run `npm run lint` (`tsc --noEmit`).
2. After Vite config, asset, or frontend bundle changes: run `npm run build` (`vite build`).
3. After `schema.sql` / `server/db.ts` schema changes (when `DATABASE_URL` is configured): verify `npm run db:init` succeeds and matches `schema.sql`.
