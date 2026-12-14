# API, Database Schema & Analytics Reference

## PostgreSQL Schema (`schema.sql` & `server/db.ts`)

| Table | Key Columns & Constraints | Notes |
| :--- | :--- | :--- |
| `downlines` | `id` (`SERIAL PK`), unbounded unique `slot_number`, `sponsor_code` (`UNIQUE`), `member_id`, `member_name`, `whatsapp_phone`, `city`, `is_active` (`BOOLEAN`), `leads_assigned_count` | No dummy seed rows or fixed roster limit |
| `funnel_sessions` | `session_id` (`PK`), `utm_source`, `utm_campaign`, `utm_content`, `ref_id`, `browser_env`, `browser_group` (`in_app`/`standard`), `user_agent`, `created_at` | `ON CONFLICT (session_id) DO NOTHING` |
| `leads` | `id` (`SERIAL PK`), `session_id`, `name`, `age`, `age_bracket`, `sex`, `location`, `city_tier`, `phone`, `ref_id`, `sponsor_id`, `referral_phone`, `assigned_downline_id` (`FK downlines`), `downline_slot`, `assignment_source`, `downline_counted`, `utm_*`, `booking_status` (`lead`/`booked`/`attended`/`closed`), `cal_booking_uid`, `appointment_start_at`, `appointment_join_url`, `dropoff_nudge_sent`, `reminder_24h_sent`, `reminder_1h_sent`, webinar fields, lifecycle timestamps | Assignment count guard and reminder flags prevent repeated work |
| `telemetry_events` | `id` (`SERIAL PK`), `session_id`, `lead_id` (`FK leads`), `event_type`, `video_duration_sec`, `time_to_unlock_sec`, `is_scrubber`, `created_at`, `UNIQUE(session_id, event_type)` | Deduplicated per session + event |
| `ad_spend_logs` | `id` (`SERIAL PK`), `spend_date` (`YYYY-MM-DD`), `utm_source`, `utm_campaign`, `utm_content`, `amount_inr` (`>= 0`), `notes`, `created_at` | Joined with sessions/leads on `(utm_source, utm_campaign, utm_content)` |
| `admin_auth` | `id` (`PK CHECK (id = 1)`), `password_hash`, `salt`, `updated_at` | Single-row `scryptSync` fallback when `ADMIN_PASSCODE` env is empty |
| `app_meta` | `key` (`PK`), `value` | Stores `assignment_mode`, `last_assigned_slot`, `funnel_video_url`, `funnel_cal_com_url`, `funnel_cal_id_url`, `funnel_webinar_gg_url`, `webinar_gg_series_id`, `webinar_gg_slot_1_id`, `webinar_gg_slot_1_label`, `webinar_gg_slot_2_id`, `webinar_gg_slot_2_label`, `funnel_cal_embed_mode`, `funnel_whatsapp_number`, `funnel_prefilled_message`, `funnel_unlock_at_percent` |
| `webinar_registrations` | `id` (`SERIAL PK`), `lead_id` (`FK leads`), `session_id`, `webinar_id`, `webinar_title`, `webinar_start_utc` (`TIMESTAMPTZ`), `webinar_url`, `email`, `phone`, `full_name`, `reminder_24h_sent`, `reminder_1h_sent`, `attended`, `watch_duration_seconds`, `created_at`, `UNIQUE(webinar_id, email)` | Used for attendance tracking and AiSensy reminders from `/api/cron/run` |

## Endpoints (`server.ts`)

### Public & Webhooks
- `GET /api/health` — Runs `SELECT 1`, returns `{ ok: true, database: 'postgresql' }`.
- `GET /api/config` — Resolves `getPublicFunnelConfig()` (`VIDEO_URL`, `CAL_COM_URL`, `CAL_ID_URL`, `WEBINAR_GG_URL`, `WEBINAR_GG_SERIES_ID`, `WEBINAR_GG_SLOT_1_ID`, `WEBINAR_GG_SLOT_1_LABEL`, `WEBINAR_GG_SLOT_2_ID`, `WEBINAR_GG_SLOT_2_LABEL`, `CAL_EMBED_MODE`, `WHATSAPP_NUMBER`, `PREFILLED_MESSAGE`, `UNLOCK_AT_PERCENT`; `app_meta` overrides `FUNNEL_*`/`WEBINAR_*` env; `UNLOCK_AT_PERCENT` defaults to `90` if unset).
- `POST /api/telemetry` — Accepts `lpv`, `form_submit`, `video_start`, `milestone_10|25|50|75|90|100`, `cta_unlock`, `booking_click`. Sets `is_scrubber = 1` on `cta_unlock` when `time_to_unlock_sec < 0.8 * (video_duration_sec * (UNLOCK_AT_PERCENT / 100))`.
- `POST /api/lead` & `POST /api/leads` — Validates lead, classifies age/city, applies Priority 1 `sponsor_lock` against active downlines, inserts session + lead + `form_submit` telemetry, then asynchronously alerts the matched downline through AiSensy.
- `POST /api/cal-webhook` & `POST /api/webhooks/cal` — Optional `x-cal-signature-256` HMAC-SHA256 verification against `rawBody` (`CAL_WEBHOOK_SECRET`). On `BOOKING_CREATED`, matches latest lead by trailing 10 digits of phone (from `Phone: ...` in notes or `responses.phone`) or case-insensitive name; runs Priority 1 / Priority 2 routing and sets `booking_status = 'booked'`.
- `POST /api/webhooks/aisensy` — Extracts inbound sender and `[Ref:...]`, builds a tracked funnel URL, and responds `{ ok: true }`.
- `POST /api/webhooks/cal-id` — Matches a booking by phone or name, stores available scheduled start/join URL, and sends an AiSensy booking template.
- `GET /api/cron/run` — Requires `CRON_SECRET`; sends one-time lead nudges and scheduled 24h/1h AiSensy reminders for Cal ID and Webinar.gg bookings with known times.
- `GET /api/downlines/validate-member/:memberId` — Checks for an active 12-digit member ID without exposing the roster.
- `GET /api/webinar/options` — Returns `{ mode: 'series' | 'static', sessions }` using `fetchSeriesFutureOccurrences()` (60s cache, next 2 future occurrences) when `WEBINAR_GG_SERIES_ID` and `WEBINAR_GG_TOKEN`/`WEBINAR_GG_API_TOKEN` are set, falling back to configured `slot_1`/`slot_2`.
- `POST /api/webinar/register` & `POST /api/webinar-register` — In series mode (`webinarId`), generates one-time join token (`createWebinarJoinToken`, 502 on failure) + best-effort `inviteWebinarAttendee()` (sets `inviteAccepted: boolean`); in static mode (`slot`), runs best-effort `inviteWebinarAttendee()` and extracts `joinUrl` if returned. Runs `resolveLeadBookingRouting()` inside `withTransaction()`, updates `booking_status = 'booked'`, `webinar_slot`, `webinar_id`, and records `booking_click` telemetry.
- `GET /api/webinars/upcoming` & `POST /api/webinars/register` — Option A endpoints (`server/webinar.ts`): fetches upcoming sessions, invites via `/webinar/:id/invite`, upserts `webinar_registrations`, routes lead via `resolveLeadBookingRouting()`, and sends booking confirmation through AiSensy.
- `POST /api/webinar-webhook` — Mounted before `express.json()` with `express.raw()`. Verifies `x-webinar-signature` / `x-hub-signature-256` against `WEBINAR_GG_WEBHOOK_SECRET`; on `webinar.attendance.ready`, fetches `/webinar/:id/attendees`, marks `webinar_registrations.attended = TRUE` + `watch_duration_seconds`, and promotes `leads.booking_status` to `'attended'`.

### Admin (`server/auth.ts` + `server.ts`)
- Auth: `GET /api/admin/auth/status`, `POST /api/admin/auth/setup`, `POST /api/admin/auth/login`.
- Protected (`requireAdminAuth` Bearer token):
  - `GET /api/admin/analytics` (`startDate`, `endDate`, `utm_source`, `utm_campaign`, `utm_content`)
  - `GET|PUT /api/admin/routing-mode` (`round_robin` | `city_match` | `post_webinar_hold`)
  - `GET|PUT /api/admin/settings` (validates `CAL_ID_URL` on `cal.id`/`www.cal.id` and normalizes to `https://cal.id/<path>`, `WEBINAR_GG_URL` on `webinar.gg`/`www.webinar.gg` with `/embed/<id>` path, `WEBINAR_GG_SERIES_ID`, `WEBINAR_GG_SLOT_1_ID`/`_LABEL`, `WEBINAR_GG_SLOT_2_ID`/`_LABEL`, `CAL_COM_URL`/`VIDEO_URL` as `http(s)://`, `CAL_EMBED_MODE` in `inline|new_tab`, `WHATSAPP_NUMBER` 7–15 digits, `UNLOCK_AT_PERCENT` 1–100)
  - `GET|POST /api/admin/ad-spend`, `DELETE /api/admin/ad-spend/:id`
  - `GET /api/admin/leads` (`limit` 1..200, default 100), `PATCH /api/admin/leads/:id/outcome`
  - `GET|POST|PUT /api/admin/downlines`, `PUT|PATCH|DELETE /api/admin/downlines/:id` (legacy `/api/admin/downline-slots` aliases remain)

## Analytics & KPI Rules (`server/analytics.ts` ↔ `src/lib/funnel.ts`)

- **Date filtering:** `funnel_sessions` and `leads` filter on `LEFT(created_at, 10)` (`YYYY-MM-DD`); `ad_spend_logs` filters on `spend_date`.
- **Inclusive status rollups:** `booked` = `booked | attended | closed`; `attended` = `attended | closed`; `closed` = `closed`.
- **Efficiency (INR):** `CPL = spend / form_submits`, `CPU = spend / cta_unlocks`, `CPBW = spend / bookings`, `CPA = spend / attended`.
- **Browser split (`parseBrowserEnv`):** `in_app` (`Instagram`, `Facebook (FBAN/FBAV)`, `WhatsApp In-App`) vs `standard` (`Chrome`, `Safari`, `Other Browser`).
