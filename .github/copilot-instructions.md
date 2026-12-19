# GitHub Copilot Instructions — Rajiv's Forever Webinar Funnel

## Project Summary

This is a TypeScript full-stack webinar lead-generation funnel (`server.ts` + `server/` + `src/`):
- **Backend:** Express 4 (`server.ts`), PostgreSQL via `pg` / NeonDB (`server/db.ts`), custom scrypt + HMAC Bearer auth (`server/auth.ts`), and KPI aggregation (`server/analytics.ts`).
- **Frontend:** React 19, TypeScript, Tailwind CSS v4, Vite (`src/App.tsx`, `src/lib/funnel.ts`, `src/pages/ProspectFunnel.tsx`, `src/pages/PartnerGenerator.tsx`, `src/pages/AdminDashboard.tsx`).

## Development & Verification

- `npm run db:init` — Initializes/migrates the NeonDB PostgreSQL schema; does not seed dummy downlines.
- `npm run db:migrate` — Copies existing `data/funnel.db` rows to NeonDB (optional).
- `npm run dev` — Starts Express + Vite dev middleware via `tsx server.ts`.
- `npm run lint` — Runs `tsc --noEmit` across server and client code.
- `npm run build` — Builds frontend assets to `dist/` via `vite build`.
- After editing code, run `npm run lint` (and `npm run build` when touching Vite/frontend config or imports).

## Key Conventions & Constraints

- **Module Imports:** ESM project (`"type": "module"`). Server files (`server.ts`, `server/*.ts`) use explicit `.ts` extensions in relative imports; client files (`src/`) omit extensions. Path alias `@/*` maps to repo root.
- **Database Changes:** Keep `server/db.ts` `initDb()` idempotent (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) and update `schema.sql` to match. Use `withTransaction(...)` for multi-query mutations and `$1, $2, ...` parameterized queries.
- **API & Webhook Contracts:**
  - Maintain both `/api/lead` + `/api/leads`; retain `/api/webhooks/cal-id` for Cal ID booking updates.
  - Keep the Webinar.gg webhook mounted with raw-body parsing before `express.json` for signature verification.
  - Keep WANotifier and Telegram credentials server-only; external API failures must not block lead or webhook responses. AiSensy is permanently retired (no provider selector or rollback).
  - Keep `POST /api/webhooks/wanotifier` mounted with `express.raw()` before `express.json()` and failing closed (`503`) if `WANOTIFIER_WEBHOOK_SECRET` is unset.
  - Keep Lead WhatsApp (WANotifier) and DL Telegram routing strictly separated; never route DL notifications through WhatsApp.
  - Protect `/api/cron/run` with `CRON_SECRET` and mark reminder flags only after successful delivery.
  - Keep `src/lib/funnel.ts` response types synchronized with `server/analytics.ts` (`getCampaignAnalytics`).
- **Funnel Routing & Telemetry:**
  - Preserve Priority 1 (`sponsor_lock`) over Priority 2 (`round_robin`, `city_match`, `post_webinar_hold`) and the `downline_counted` single-increment guard.
  - Telemetry (`POST /api/telemetry`) is deduplicated on `(session_id, event_type)` and must fail silently on the client so UX is never blocked.
  - Anti-scrubbing threshold (`time_to_unlock_sec < 0.8 * threshold_seconds`) must stay consistent between `server.ts` and `AdminDashboard.tsx`.
- **Security & State:**
  - Store admin Bearer tokens only in React state (`src/App.tsx`), never in `localStorage` or `sessionStorage`.
  - Protect all `/api/admin/*` endpoints (except `/api/admin/auth/*`) with `requireAdminAuth`.
  - Do not remove `copy-unbundled-src-assets` or `DISABLE_HMR` logic in `vite.config.ts`.
  - Preserve `font-size: 16px` on form inputs in `src/index.css` and `sessionStorage` error handling for Instagram/Facebook/WhatsApp in-app WebViews.
