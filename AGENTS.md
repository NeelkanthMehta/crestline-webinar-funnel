# AGENTS.md — Rajiv's Forever Webinar Funnel

Guidance for AI coding agents working in `rajivs-forever-webinar-funnel`.

## Architecture Overview

Full-stack TypeScript monolith serving a React 19 + Tailwind CSS v4 + Vite frontend from an Express 4 + PostgreSQL (`pg` / NeonDB) backend:

- `server.ts` — Express server, public funnel/telemetry/lead endpoints, WANotifier and Cal ID webhooks, secured cron reminders, admin APIs, Vite dev middleware (`NODE_ENV !== 'production'`), and `dist/` static SPA fallback (`NODE_ENV=production`).
- `server/db.ts` — PostgreSQL `pg.Pool` (`DATABASE_URL`, Neon SSL normalization), `withTransaction`, idempotent `initDb()` schema/migrations, domain validators/classifiers (`normalizeRefId`, `classifyAgeBracket`, `classifyCityTier`, `parseBrowserEnv`), and async downline routing (`findMatchingSponsorDownline`, `pickCampaignFallbackDownline`).
- `server/leadWhatsAppWorkflows.ts` — Lead/inbound WhatsApp workflow registry (8 required WANotifier workflows only).
- `server/dlTelegramWorkflows.ts` — Private Downline Leader (DL) Telegram workflow registry (3 workflows, exclusive Telegram channel; no WhatsApp fallback).
- `server/whatsapp.ts` & `server/wanotifier.ts` — Exclusive WANotifier Lead WhatsApp service and HTTPS-enforced webhook client; fail-closed opt-out checks, structural `CHANNEL_MISMATCH` guard against DL workflows. Keep credentials server-side and external failures non-blocking.
- `server/wanotifierWebhook.ts` & `server/webhookUtils.ts` — Signed WANotifier inbound webhook handler (fails closed `503` without `WANOTIFIER_WEBHOOK_SECRET`) and shared webhook parsing/URL/keyword helpers.
- `server/notificationJobs.ts` & `server/notificationScheduler.ts` — Channel-aware durable outbox queue (`channel`, `recipient_role`, `destination_ref`, `blocked_provider_unavailable` safe state when Telegram is unconfigured), IST reminder planner (`resolveBookingDateTimeLabels` avoiding duplicate fallback labels and never inventing timestamps), Lead nudge cancellation, idempotent Webinar.gg/Cal ID reschedule confirmations (`:resched:<startEpochSec>`), and DL Telegram routing hook.
- `server/wanotifierConfigValidator.ts` — Validates the 8 required Lead/inbound WANotifier workflow URLs and warns on deprecated DL env vars.
- `server/auth.ts` — Async admin passcode verification (`ADMIN_PASSCODE` env override or single-row `scryptSync` hash in `admin_auth`) and HMAC-SHA256 Bearer tokens (`12h` TTL).
- `server/analytics.ts` — Async `getCampaignAnalytics()` aggregating sessions, leads, `ad_spend_logs` (INR), retention curves, watch integrity, ASL demographics, browser splits, and downline outcomes.
- `server/webinarGg.ts` — Server-side Webinar.gg REST API v1 client (`fetchSeriesFutureOccurrences` with 60s cache, `extractWebinarStartUtc`, `fetchWebinarOccurrenceMetadata`, `createWebinarJoinToken`, `inviteWebinarAttendee` via `{ invitees: [...] }`, `buildWebinarJoinUrl`). Never expose `WEBINAR_GG_TOKEN`/`WEBINAR_GG_API_TOKEN` to the client.
- `server/webinar.ts` — Webinar.gg Option A registration (no fabricated timestamps when upstream omits start time) and attendance/cancel/reschedule webhook handlers (skipping unchanged start times; fresh idempotent confirmation on genuine reschedule); scheduled reminders are sent by `/api/cron/run` in `server.ts`.
- `schema.sql` — Reference PostgreSQL DDL and indexes (must stay in sync with `server/db.ts`).
- `scripts/init-pg-schema.ts` & `scripts/migrate-sqlite-to-pg.ts` — Schema init (`npm run db:init`) and SQLite-to-NeonDB migration (`npm run db:migrate`).
- `render.yaml` — Render free Node web service blueprint (`npm install && npm run build`, `npm start`, health check `/api/health`).
- `STYLE.md` — Forever Living India visual restyle spec (CSS tokens in `src/index.css`, sharp `0px` corners, flat elevation, `Playfair Display` + `Montserrat`, Forever Gold `#f7d117` footer, WCAG AA+ contrast).
- `src/App.tsx` — Lightweight `pushState`/`popstate` router (`/`, `/?mode=partner`, `/admin`) holding the admin Bearer token strictly in React memory.
- `src/lib/funnel.ts` — URL/UTM/sponsor context parser, session ID helper, telemetry client, INR/percentage formatters, and shared TypeScript interfaces matching `server/analytics.ts`.
- `src/components/YouTubePlayer.tsx` — YouTube IFrame API wrapper (`onPlay`, `onProgress` polling every 500ms, `onEnded`, muted autoplay + `unmute()`).
- `src/components/CalIdBooking.tsx` & `public/cal-id-embed.html` — Isolated same-origin iframe wrapper for the Cal ID personal 1-on-1 scheduler (`https://cal.id/embed.js`), communicating readiness, errors, and resize height via `postMessage`.
- `src/pages/ProspectFunnel.tsx` — 3-step prospect flow: Lead form -> YouTube video gate (`YouTubePlayer`) -> location-based Step 3 tablist (`one_on_one` vs `webinar`): Option 1 Cal ID ("I am in Mumbai", `CalIdBooking` or prefilled link) & Option 2 Webinar.gg ("I am out of Mumbai", dynamic next-2 recurring series or static 2-slot registration via `/api/webinar/options` & `/api/webinar/register`, IST formatting, Google Calendar export, `inviteAccepted`-aware confirmation, and optional inline room embed).
- `src/pages/PartnerGenerator.tsx` — 12-digit Member ID WhatsApp referral link generator (`/?mode=partner`).
- `src/pages/AdminDashboard.tsx` — 6-tab protected console (`overview`, `retention`, `audience`, `downlines`, `spend`, `settings`).

## Commands

- Environment: Windows PowerShell 5.1, Node `v24.19.0`, `npm 11.17.0` (`bun.lock` is present, but `bun` is not installed locally; use `npm`).
- Install deps: `npm install`
- Dev server: `npm run dev` (`tsx server.ts`, default port `3000`)
- DB scripts: `npm run db:init` (PostgreSQL schema/migrations, no dummy downline seed), `npm run db:migrate` (optional `data/funnel.db` → PostgreSQL copy)
- Type-check: `npm run lint` (`tsc --noEmit` via local `typescript`; global `tsc` is not installed)
- Prod build & run: `npm run build` (`vite build`) then `NODE_ENV=production npm start` (`node server.ts`, requires Node `>=22.18.0`)

## Non-Negotiable Invariants

1. **ESM + `.ts` Server Imports + Erasable TS:** `package.json` uses `"type": "module"` and `"start": "node server.ts"` (Node `>=22.18.0` type stripping); `tsconfig.json` sets `allowImportingTsExtensions: true` and `erasableSyntaxOnly: true`. Keep `.ts` extensions on relative imports in `server.ts` and `server/*.ts` (e.g., `./server/db.ts`) and avoid non-erasable TS syntax (e.g., `enum`, parameter properties) in server files.
2. **PostgreSQL Migrations & Transactions:** Keep table/column creation idempotent in `server/db.ts` (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) and mirror changes in `schema.sql`. Wrap multi-step writes in `withTransaction(...)` and preserve `SERIAL` sequence safety. Never delete `data/funnel.db` without explicit user approval.
3. **Downlines & Two-Tier Routing:**
   - `downlines` supports an unlimited number of records; `slot_number` is an unbounded unique ordering key, and `is_active` controls routing. Never add a fixed-count query or dummy startup seed.
   - Priority 1 (`sponsor_lock`): `POST /api/lead` pre-links `assigned_downline_id` if `sponsor_id`/`ref` matches `sponsor_code` or 12-digit `member_id`, or if `referral_phone` matches `whatsapp_phone`.
   - Priority 2 (fallback on `POST /api/webhooks/cal-id` or `POST /api/webinar/register` via `resolveLeadBookingRouting()` when no active sponsor lock exists): executes `app_meta.assignment_mode` (`round_robin`, `city_match`, or `post_webinar_hold`).
   - Increment `downlines.leads_assigned_count` only once per lead (`downline_counted` guard).
4. **Alias & Webhook Compatibility:** Keep route aliases (`/api/lead` & `/api/leads`; `/api/webinar/register` & `/api/webinar-register`), alongside Option A endpoints (`/api/webinars/upcoming`, `/api/webinars/register`). Keep `POST /api/webinar-webhook` and `POST /api/webhooks/wanotifier` mounted with `express.raw()` **before** `express.json()` for HMAC signature verification; keep `/api/webhooks/cal-id` for Cal ID bookings and `/api/cron/run` protected by `CRON_SECRET`. Legacy `/api/webhooks/aisensy` is permanently retired and removed.
5. **Auth & Secrets:** Keep admin Bearer tokens in React memory only (never `localStorage`/`sessionStorage`). Keep `requireAdminAuth` on all `/api/admin/*` data/mutation routes. Never commit `.env` or `data/funnel.db*`.
6. **Runtime Settings & YouTube Gate:** `getPublicFunnelConfig()` resolves PostgreSQL `app_meta` values saved via `/admin` (including `CAL_ID_URL`, `WEBINAR_GG_URL`, `WEBINAR_GG_SERIES_ID`, `WEBINAR_GG_SLOT_1_ID`, `WEBINAR_GG_SLOT_1_LABEL`, `WEBINAR_GG_SLOT_2_ID`, `WEBINAR_GG_SLOT_2_LABEL`, `VIDEO_URL`, `CAL_EMBED_MODE`, `WHATSAPP_NUMBER`, `PREFILLED_MESSAGE`, `UNLOCK_AT_PERCENT`) ahead of `FUNNEL_*`/`WEBINAR_*` environment variables (falling back to `UNLOCK_AT_PERCENT = 90` when neither is set). Step 2 only plays YouTube URLs accepted by `getYouTubeVideoId()` (`youtu.be`, `youtube.com`, `m.youtube.com`, `music.youtube.com`, `youtube-nocookie.com`).
7. **Analytics & Threshold Sync:** Keep `AnalyticsResponse` in `src/lib/funnel.ts` synchronized with `getCampaignAnalytics()` in `server/analytics.ts`, and keep the `time_to_unlock_sec < 0.8 * threshold_seconds` anti-scrubbing rule aligned between `server.ts` and `src/pages/AdminDashboard.tsx`.
8. **Mobile, Visual System & In-App WebView UX:** Preserve `input, select, textarea { font-size: 16px; }` and `STYLE.md` design tokens (`--color-*`, `0px` sharp corners, flat `box-shadow: none`, WCAG AA+ contrast) in `src/index.css`, muted YouTube autoplay + unmute overlay button, and `try/catch` around `sessionStorage` in `src/lib/funnel.ts`.
9. **Vite Config Guards:** Do not remove `copy-unbundled-src-assets` or `DISABLE_HMR` handling in `vite.config.ts`.
