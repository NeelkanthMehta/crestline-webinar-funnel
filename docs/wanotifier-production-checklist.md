# Production Readiness & Cutover Sign-Off Checklist

**Application:** `crestline-webinar-funnel` (Render + NeonDB PostgreSQL)  
**Target Provider:** WANotifier Advanced  
**Date Prepared:** 2026-12-18

---

## A. Codebase & Configuration Readiness (Verified)

- [x] Provider abstraction & `WHATSAPP_PROVIDER` router implemented (`server/whatsapp.ts`, `server/wanotifier.ts`, `server/whatsappTemplates.ts`)
- [x] Inbound webhook `POST /api/webhooks/wanotifier` mounted with raw-body HMAC-SHA256 `X-Notifier-Signature` verification & PostgreSQL `webhook_events` idempotency (`server.ts`, `server/wanotifierWebhook.ts`)
- [x] Legacy `POST /api/webhooks/aisensy` & `AISENSY_*` config retained for rollback (`server.ts`, `.env.example`, `render.yaml`)
- [x] Explicit opt-in consent UI (unchecked by default, optional, all 4 communication categories disclosed), DB audit tables (`whatsapp_consents`), non-reactivation guard, and `npm run db:reconcile:consent` script (`src/pages/ProspectFunnel.tsx`, `server/db.ts`, `server/consentReconciliation.ts`)
- [x] Durable PostgreSQL job queue (`whatsapp_outbound_jobs`), crash recovery, bounded transient retries, `uncertain_timeout` hold, and admin reconciliation endpoints (`server/whatsappJobs.ts`, `server/cronJobs.ts`, `server.ts`)
- [x] Zero real API keys, webhook trigger URLs, or signing secrets committed in Git (`.gitignore` & secret scan clean)
- [x] Full automated lint (`tsc --noEmit`), frontend production build (`vite build`), and backend test suite pass (see [`docs/wanotifier-test-report.md`](./wanotifier-test-report.md))

---

## B. Pre-Cutover Owner & Account Blockers (Must Complete Before Approval)

- [ ] **Confirm WABA & Phone Number Retention:** Verify whether AiSensy's existing WABA ID & phone number are retained cleanly or moved to a new WABA in WANotifier; confirm `FUNNEL_WHATSAPP_NUMBER`.
- [ ] **Resolve `video_dropoff_nudge` Template Parameter Count:** Align whether the approved Meta template uses 2 variables (`{{1}}`, `{{2}}` as submitted) or 1 variable (`{{1}}` as sent by current code) before cutover to prevent Meta error `132000`, and verify Meta category (`Utility` vs `Marketing`).
- [ ] **Confirm Approval of All 5 WANotifier Templates & Notifications:** Complete [`docs/wanotifier-template-migration.xlsx`](./wanotifier-template-migration.xlsx) with WANotifier approval status (`Approved`) and request JSON mapping (`Custom` recommended).
- [ ] **Export & Reconcile AiSensy Consents & Opt-Outs:** Export verified consents and opt-outs from AiSensy and run `npm run db:reconcile:consent -- --dry-run` then live reconcile.
- [ ] **Legal / Policy Sign-Off:** Review the 6 open compliance questions in [`docs/whatsapp-consent-policy-review.md`](./whatsapp-consent-policy-review.md).
- [ ] **Take PostgreSQL Backup:** Capture NeonDB snapshot or `pg_dump` immediately prior to production migrations/cutover.

---

## C. Cutover Execution Checklist (Live Day)

- [ ] Pause external `/api/cron/run` scheduler
- [ ] Run additive DB migrations (`db:migrate:webhooks`, `db:migrate:consent`, `db:migrate:jobs`)
- [ ] Deploy release build to Render (`WHATSAPP_PROVIDER="aisensy"` first) and verify `GET /api/health`
- [ ] Populate Render secrets (`WANOTIFIER_WEBHOOK_SECRET`, 5 × `WANOTIFIER_*_WEBHOOK_URL`, `WANOTIFIER_PAYLOAD_MODE`)
- [ ] Run `npm run config:validate:wanotifier` -> confirm `valid: true`
- [ ] Configure WANotifier webhook URL & Signing Secret (`message.received`, `contact.created`, `contact.updated`)
- [ ] Switch `WHATSAPP_PROVIDER="wanotifier"` in Render Environment
- [ ] Verify inbound `[Ref:...]` + `STOP` webhook tests on controlled test phones
- [ ] Verify all 5 outbound workflows on controlled test recipients
- [ ] Resume external cron scheduler & verify `GET /api/cron/run` returns `200`
- [ ] Inspect `GET /api/admin/whatsapp-jobs` & WANotifier delivery analytics over first 48 hours

---

## D. Sign-Off Decision

| Role | Decision | Date / Notes |
| :--- | :--- | :--- |
| **Engineering Readiness** | Code & tests complete; config/migration/rollback runbooks verified locally | 2026-12-18 |
| **Owner Approval (Templates, Consent Policy, WABA & Secrets)** | `[ ] Approved for Production Cutover` / `[ ] Hold` | Pending Section B items above |
