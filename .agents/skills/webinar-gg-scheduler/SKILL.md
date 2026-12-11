---
name: webinar-gg-scheduler
description: >-
  Integration guide, REST API v1 reference, and operational caveats for building
  a custom recurring Webinar.gg scheduler with a Node.js/Express backend proxy.
  Use when implementing, debugging, or migrating Webinar.gg recurring series
  discovery, dynamic 2-slot occurrence listing, one-time join-token generation,
  invite roster sync, or embedded live-room flows.
---

# Webinar.gg Custom Recurring Scheduler (REST API v1)

Architecture and operational playbook for letting leads pick between the next two upcoming occurrences of a recurring Webinar.gg series on a custom domain without exposing API credentials to the browser.

## Prerequisites & Security Constraints

1. **Plan & Token:** Requires a Webinar.gg **Premium** plan. Generate the API token (`wg_live_...`) in the Webinar.gg Dashboard under **Integrations** (shown only once on creation).
2. **Server-Side Only:** **Never** expose `WEBINAR_GG_TOKEN` (or any Webinar.gg bearer token) in frontend code or client bundles. All calls to `https://webinar-api.webinar.gg/api/v1` must execute on the Node.js/Express server.
3. **Environment Variables:**
   - `WEBINAR_GG_TOKEN=wg_live_...`
   - `WEBINAR_SERIES_ID=...` (discover via `GET /webinar/?page=1&limit=10` and inspect `seriesId` on a recurring occurrence).
4. **Required Request Headers:**
   - `Authorization: Bearer <WEBINAR_GG_TOKEN>`
   - `Content-Type: application/json`

## API Endpoints (`https://webinar-api.webinar.gg/api/v1`)

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/webinar/?page=1&limit=10` | List standalone/recurring webinars to discover `seriesId`. |
| `GET` | `/webinar-series/:seriesId` | Fetch series `timezone` and `data.occurrences` (`id`, UTC `dateTime`, public `url`). |
| `POST` | `/webinar/join-token` | Generate a one-time direct join token for `webinarId`; append `?token=<token>` to the occurrence `url`. |
| `POST` | `/webinar/:webinarId/invite` | Optional/alternative: add lead to Webinar.gg's official invited roster and send Webinar.gg's native email invite. Body **must** wrap attendees in `{ invitees: [{ email, firstName, lastName }] }`. |

## Core Implementation Flow

1. **Dynamic Next-2 Occurrences (`GET /api/webinar/options`):**
   - Server fetches `GET /webinar-series/${WEBINAR_SERIES_ID}`.
   - Filter `result.data.occurrences` where `new Date(occ.dateTime) > new Date()`, sort chronologically ascending, `.slice(0, 2)`, and return `{ webinarId: occ.id, dateTime: occ.dateTime, timezone: result.data.timezone, url: occ.url }`.
   - Filtering dynamically against `now` automatically rolls forward to the next two dates after a session passes.
2. **Visitor Timezone Localization (Frontend):**
   - Format UTC `dateTime` in the visitor's local browser timezone using `toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })`.
3. **Registration & Instant Join Link (`POST /api/webinar/register`):**
   - Validate `webinarId`, `firstName`, and `email` (optional `lastName`, `phone`).
   - Server calls `POST /webinar/join-token` with `{ webinarId, firstName, lastName: lastName || '', email, phone: phone || '', passcode: '' }`.
   - Return `result.data.token` to the client; render `<occurrence_url>?token=<token>` to bypass secondary registration forms.

## Critical Caveats & Edge Cases

- **Automated Email Reminders Are Off by Default:** Newly generated occurrences in a Webinar.gg recurring series have automated reminders disabled by default. Either enable reminders in the Webinar.gg series dashboard settings or send custom confirmation + reminder emails (with `.ics` attachment and `joinUrl`) from the backend.
- **`/join-token` vs. `/invite` Roster Behavior:** `POST /webinar/join-token` only produces a direct join URL; it does **not** add the lead to Webinar.gg's official invited roster or send Webinar.gg's native invite email. If roster tracking or native emails are required, also call `POST /webinar/:webinarId/invite` with `{ invitees: [{ email, firstName, lastName }] }` inside the registration handler (treat as best-effort if `join-token` already succeeded, returning `inviteAccepted` to the UI).
- **Full Interactive Live Room Embed:** Embed `<iframe src="<occurrence_url>?token=<token>">` using `postMessage` for parent-child communication (basic dashboard stream embeds exclude interactive chat).
- **Codebase Alignment Note:** In `rajivs-forever-webinar-funnel`, `server/webinarGg.ts` powers `/api/webinar/options` + `/api/webinar/register` (and `server/webinar.ts` provides Option A `/api/webinars/upcoming`, `/api/webinars/register`, `/api/webinar-webhook`, and reminder sweeps backed by `webinar_registrations`). Keep `AGENTS.md` invariants intact (ESM `.ts` relative server imports, PostgreSQL `withTransaction`, and `app_meta` / `AdminDashboard.tsx` sync).

See [Reference Implementation Patterns](./references/implementation-patterns.md) for backend, frontend, and webhook reference snippets.
