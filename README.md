# Rajiv's Forever Webinar Funnel

Mobile-first webinar lead-generation funnel, WhatsApp downline referral link generator, and campaign KPI analytics console for **Rajiv's Forever**.

## Overview

The application is a full-stack TypeScript + React + Express + PostgreSQL (NeonDB) monolith (`server.ts` + Vite) with three user-facing modes:

1. **Prospect Funnel (`/`)** — A 3-step conversion flow ([`src/pages/ProspectFunnel.tsx`](src/pages/ProspectFunnel.tsx)):
   - **Step 1 (Lead Capture):** Collects Name, Age (18–99), Gender (`Male` / `Female` / `Other`), City/Location, and WhatsApp phone number (auto-prefilled from `?phone=`). Captures UTM parameters (`utm_source`, `utm_campaign`, `utm_content`) and referral attribution (`?sponsor=`, `?ref=`, `?referral_phone=`).
   - **Step 2 (Video Gate):** Embeds the orientation video from a YouTube URL (`VIDEO_URL`) with muted autoplay and an unmute control, tracking `video_start` and watch milestones (`10%`, `25%`, `50%`, `75%`, `90%`, `100%`) plus anti-scrubbing time-to-unlock telemetry.
   - **Step 3 (Seat Reservation & 1-on-1):** Unlocks at `UNLOCK_AT_PERCENT` (default `75%`) and offers Webinar.gg group webinar registration alongside a Cal ID personal 1-on-1 scheduler (`src/components/CalIdBooking.tsx` via `public/cal-id-embed.html`).
2. **Partner Link Generator (`/?mode=partner`)** — Allows downline partners to generate a tracked `https://wa.me/...` link tagged with `[Ref:<12-digit-ID>]` ([`src/pages/PartnerGenerator.tsx`](src/pages/PartnerGenerator.tsx)).
3. **Admin Analytics & Operations Console (`/admin`)** — Passcode-protected dashboard ([`src/pages/AdminDashboard.tsx`](src/pages/AdminDashboard.tsx)) with 6 tabs:
   - **Overview & Acquisition:** INR spend efficiency (`CPL`, `CPU`, `CPBW`, `CPA`), micro-funnel conversion benchmarks, and campaign breakdown matrix.
   - **Retention & Integrity:** Video retention curve (`10%`–`100%`) and flagged scrubber detection (`time_to_unlock_sec < 0.8 * threshold_seconds`).
   - **ASL & Browsers:** In-app WebView (Instagram, Facebook `FBAN`/`FBAV`, WhatsApp) vs. standard browser split, plus Age Bracket, City Tier, Gender, and Top Cities breakdowns.
   - **Downlines & Leads:** Manage an unlimited roster of active downlines, switch Priority 2 fallback routing (`round_robin`, `city_match`, `post_webinar_hold`), and reconcile lead lifecycle statuses (`lead` → `booked` → `attended` → `closed`).
   - **Ad Spend Ledger (INR):** Log and delete daily INR ad spend entries joined against UTMs.
   - **Funnel & Scheduler Settings:** Live runtime configuration of video URL, unlock threshold, Cal ID URL, Webinar.gg scheduling, embed mode, WhatsApp number, and prefilled message (persisted in PostgreSQL `app_meta`, overriding env defaults).

## Tech Stack

- **Frontend:** React 19, TypeScript, Tailwind CSS v4 (`@tailwindcss/vite`), Vite, `recharts`, `lucide-react`
- **Backend:** Express 4 (`server.ts`), `tsx` (dev runner), Node.js
- **Database:** PostgreSQL via `pg` (`DATABASE_URL`, NeonDB TLS-ready connection pool; reference DDL in [`schema.sql`](schema.sql))

## Project Structure

```text
├── server.ts                       # Express API, WANotifier/Cal ID webhooks, cron, Vite dev middleware & prod static serving
├── server/
│   ├── db.ts                       # pg.Pool connection, async initDb() migrations, classifiers, downline routing
│   ├── leadWhatsAppWorkflows.ts    # Lead WhatsApp workflow registry (8 WANotifier workflows)
│   ├── dlTelegramWorkflows.ts      # Private DL Telegram workflow registry (3 workflows)
│   ├── whatsapp.ts                 # Exclusive WANotifier Lead WhatsApp service (fail-closed opt-out)
│   ├── wanotifier.ts               # WANotifier HTTPS webhook client for Lead workflows
│   ├── wanotifierWebhook.ts        # HMAC-verified WANotifier inbound webhook handler
│   ├── webhookUtils.ts             # Shared webhook parsing, URL & opt-out keyword utilities
│   ├── notificationJobs.ts         # Channel-aware durable outbound job queue (whatsapp | telegram)
│   ├── notificationScheduler.ts    # IST reminder scheduling, nudge sequence, reschedule & DL Telegram routing
│   ├── cronJobs.ts                 # Scheduled nudge, reminder & retry processor
│   ├── telegram*.ts                # Dedicated DL Telegram Bot API client, config, verification & webhook
│   ├── webinarGg.ts                # Webinar.gg REST API v1 client (series occurrences, metadata, join token, invite)
│   ├── webinar.ts                  # Option A Webinar.gg routes & attendance/cancel/reschedule webhook handler
│   ├── wanotifierConfigValidator.ts# Lead-only WANotifier env validator
│   ├── auth.ts                     # Admin passcode setup/login (scrypt) & HMAC-SHA256 Bearer token middleware
│   └── analytics.ts                # Campaign KPI aggregation, retention curve, ASL demographics, downline outcomes
├── scripts/
│   ├── init-pg-schema.ts       # Initialize PostgreSQL schema (`npm run db:init`)
│   └── migrate-sqlite-to-pg.ts # Copy existing rows from data/funnel.db into NeonDB (`npm run db:migrate`)
├── src/
│   ├── main.tsx                # React root mount
│   ├── App.tsx                 # Top-level client-side router (/, /?mode=partner, /admin) & in-memory auth token
│   ├── index.css               # Tailwind v4 theme tokens & base styles
│   ├── lib/
│   │   └── funnel.ts           # URL/UTM parsing, session ID, telemetry client, formatting & shared API types
│   └── pages/
│       ├── ProspectFunnel.tsx  # 3-step prospect registration, video gate, Cal ID & Webinar.gg booking
│       ├── PartnerGenerator.tsx# 12-digit downline WhatsApp referral link generator
│       └── AdminDashboard.tsx  # Authenticated analytics, downline roster, ad spend & funnel settings UI
├── render.yaml                 # Render deployment blueprint & canonical environment variable contract
├── schema.sql                  # Reference PostgreSQL DDL & indexes
├── vite.config.ts              # Vite + Tailwind v4 + unbundled src/assets copy plugin + DISABLE_HMR support
└── tsconfig.json               # TypeScript configuration (@/* path alias to repo root)
```

## Getting Started

### Prerequisites

- Node.js (v20+ recommended) and npm (or Bun; `bun.lock` is included)

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Create a local `.env` (git-ignored) using the environment variable definitions in [`render.yaml`](./render.yaml) and [`docs/wanotifier-api-contract.md`](./docs/wanotifier-api-contract.md):

| Variable | Purpose | Default / Notes |
| --- | --- | --- |
| `DATABASE_URL` | **Required.** Hosted PostgreSQL (NeonDB) connection URI | e.g., `postgresql://...?sslmode=require` |
| `PORT` | HTTP server port | `3000` |
| `NODE_ENV` | Set to `production` to serve `dist/` | Development uses Vite middleware |
| `ADMIN_PASSCODE` | Passcode for `/admin` and `/api/admin/*` | If unset, `/admin` offers a one-time first-run passcode setup stored in `admin_auth` |
| `SESSION_SECRET` | HMAC secret for admin Bearer tokens | Ephemeral random key if unset (tokens reset on restart) |
| `WANOTIFIER_*` | Lead WhatsApp (Option A): `WANOTIFIER_API_KEY` (Messaging API session reply `funnel_link_reply`), `WANOTIFIER_WEBHOOK_SECRET`, `WANOTIFIER_PAYLOAD_MODE=custom`, and 7 template webhook URLs + param counts (`2, 2, 2, 5, 4, 4, 4`). Deprecated `WANOTIFIER_FUNNEL_*` vars are retired and ignored. | Server-only; AiSensy is permanently retired on this branch |
| `TELEGRAM_*` | DL Telegram bot credentials (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_DL_NOTIFICATIONS_ENABLED`) | Exclusive DL channel (3 workflows; staging verification complete) |
| `CRON_SECRET` | Required shared secret for `GET /api/cron/run` | Send in `x-cron-secret` or `?secret=` |
| `CAL_ID_WEBHOOK_SECRET` | Optional shared secret checked on `/api/webhooks/cal-id` | `x-cal-id-secret` or `x-webhook-secret` header |
| `FUNNEL_VIDEO_URL` | Default Step 2 YouTube video URL | Overridden by `/admin` Settings |
| `FUNNEL_CAL_ID_URL` | Default Step 3 Cal ID personal 1-on-1 event URL | Overridden by `/admin` Settings |
| `FUNNEL_WHATSAPP_NUMBER` | Default WhatsApp Business digits (no `+`) | Overridden by `/admin` Settings |
| `FUNNEL_PREFILLED_MESSAGE` | Default template for Partner Links | Overridden by `/admin` Settings |
| `FUNNEL_UNLOCK_AT_PERCENT` | Watch percentage (`1`–`100`) to unlock Step 3 | `75` (overridden by `/admin` Settings) |
| `GEMINI_API_KEY` | Reserved for Gemini API integrations | Not currently wired into runtime routes |
| `APP_URL` | Public website URL used when building tracked funnel links | `https://crestline-webinar-funnel.onrender.com` |
| `DISABLE_HMR` | Set `true` to disable Vite HMR & file watching | Used in automated environments |

### 3. Initialize NeonDB & run in development

```bash
npm run db:init           # Verify connection & initialize schema/migrations
npm run db:migrate:phase1 # Additive Phase 1 WhatsApp scheduling columns & indexes
npm run db:migrate        # Optional: copy existing rows from data/funnel.db into NeonDB
npm run dev               # Starts tsx server.ts on http://localhost:3000
```

Starts `tsx server.ts` on `http://localhost:3000` (with Vite HMR middleware). `db:init` creates/migrates the schema without seeding dummy downlines.

### 4. Tests, Type-check & production build

```bash
npm run lint                       # tsc --noEmit
npm test                           # node --test server/__tests__/*.test.ts
npm run config:validate:wanotifier # Validate WANotifier env completeness safely
npm run build                      # vite build -> dist/
NODE_ENV=production npm start
```

### 5. Deploy on Render

The root `render.yaml` defines a free Node web service that builds the frontend and runs the Express server, so the site and `/api/*` routes share one origin. In Render, create a **Blueprint** from this repository and provide `DATABASE_URL` (your Neon connection string) and `ADMIN_PASSCODE` when prompted. Render generates `SESSION_SECRET` and sets `FUNNEL_UNLOCK_AT_PERCENT` to `75`.

After the first deploy, verify `https://<your-service>.onrender.com/api/health` returns JSON. Configure the 8 Lead `WANOTIFIER_*` workflow webhook URLs, `WANOTIFIER_WEBHOOK_SECRET`, and `CRON_SECRET` in the service environment (AiSensy is permanently retired on this branch; note that any currently live deployment on an older commit may still depend on AiSensy until cutover). Configure `TELEGRAM_*` secrets once the Phase 3 DL Telegram bot is implemented. Set an external scheduler to request `/api/cron/run` at least every five minutes with `x-cron-secret: <CRON_SECRET>`. The free web service spins down after inactivity, so its first request after a quiet period can take about a minute. A threshold saved in `/admin` overrides the environment default; set **Funnel & Scheduler** to `75` if the deployed config still reports `90`.

## API & Webhook Reference

### Public Endpoints

- `GET /api/config` — Returns effective public funnel settings (SQLite `app_meta` overrides env defaults).
- `POST /api/telemetry` — Records `funnel_sessions` and idempotent `telemetry_events` (`lpv`, `form_submit`, `video_start`, `milestone_10`–`milestone_100`, `cta_unlock`, `booking_click`). Computes `is_scrubber`.
- `POST /api/lead` (alias `POST /api/leads`) — Validates and saves the lead, resolves Priority 1 sponsor lock, and queues a DL alert (`downline_lead_alert`) exclusively on the Telegram channel (never routed over WhatsApp).
- `POST /api/webhooks/wanotifier` — Signed (`WANOTIFIER_WEBHOOK_SECRET`, fails closed `503` when unset) inbound WhatsApp handler that parses `[Ref:...]` / `STOP` / `START` and replies with a tracked funnel link through WANotifier. (Legacy `POST /api/webhooks/aisensy` is permanently removed.)
- `POST /api/webhooks/cal-id` — Matches a Cal ID booking to a lead, stores any supplied appointment start/join URL, and sends Lead WANotifier + DL Telegram confirmations (fresh idempotent confirmation on reschedule).
- `POST /api/webinar-webhook` — Raw-body HMAC-verified Webinar.gg webhook handling `webinar.attendance.ready`, `webinar.cancelled`/`webinar.canceled`, and `webinar.rescheduled`/`webinar.updated` (skips unchanged start times; on genuine reschedule, replaces reminders and triggers a fresh idempotent confirmation).
- `GET /api/cron/run` — Secured by `CRON_SECRET`; runs the 3-stage Lead nudge sequence (`30m`, `24h`, `48h`) and scheduled booking reminders (alternate-day 9:00 AM IST early reminders when booked >2 calendar days before the event, event-day 9:00 AM IST reminder, and final 60-minute Lead + DL Telegram reminders). Invoke every five minutes. Dynamic and static Webinar.gg bookings schedule reminders only when an authoritative start timestamp is resolved.
- `GET /api/downlines/validate-member/:memberId` — Checks whether a 12-digit member ID belongs to an active downline without returning roster details.

### Protected Admin Endpoints (`Authorization: Bearer <token>`)

- Auth: `GET /api/admin/auth/status`, `POST /api/admin/auth/setup`, `POST /api/admin/auth/login`
- Analytics: `GET /api/admin/analytics` (supports `startDate`, `endDate`, `utm_source`, `utm_campaign`, `utm_content`)
- Leads & Routing: `GET /api/admin/leads`, `PATCH /api/admin/leads/:id/outcome`, `GET|PUT /api/admin/routing-mode`, `GET|POST|PUT /api/admin/downlines`, `PUT|PATCH|DELETE /api/admin/downlines/:id` (legacy `/api/admin/downline-slots` aliases retained)
- Ad Spend & Settings: `GET|POST /api/admin/ad-spend`, `DELETE /api/admin/ad-spend/:id`, `GET|PUT /api/admin/settings`
