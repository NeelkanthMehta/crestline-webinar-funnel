import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import express from 'express';
import {
  ADMIN_TOKEN_TTL_MS,
  clearRevokedAdminTokensForTest,
  createAdminAuthRateLimiter,
  issueAdminToken,
  resolveTrustedClientIp,
  revokeAdminToken,
  setupInitialAdminPassword,
  validateAdminAuthStartupConfig,
  verifyAdminPassword,
  verifyAdminToken,
} from '../auth.ts';
import type { QueryRunner } from '../db.ts';
import {
  executeControlledManualLeadErasure,
  scanResidualPiiForLead,
  SUPPRESSION_DELETION_GATE_LOCKED,
} from '../privacyManualErasure.ts';
import {
  PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV,
  runPrivacyErasureStagingRehearsal,
} from '../privacyErasureRehearsal.ts';

const STRONG_SESSION_SECRET = 'S3cure_Sess!on_Key_For_Tests_2026_987654';
const STRONG_PASSCODE = 'StrongAdmin#2026!';
const serversToClose: Array<() => Promise<void>> = [];

afterEach(async () => {
  clearRevokedAdminTokensForTest();
  while (serversToClose.length > 0) {
    const close = serversToClose.pop();
    if (close) await close();
  }
});

describe('Single-administrator authentication hardening', () => {
  it('fails closed in production when SESSION_SECRET is missing, short, or weak, or ADMIN_PASSCODE < 12 chars', () => {
    assert.throws(
      () => validateAdminAuthStartupConfig({ NODE_ENV: 'production' }),
      /SESSION_SECRET is required/i
    );
    assert.throws(
      () => validateAdminAuthStartupConfig({ NODE_ENV: 'production', SESSION_SECRET: 'short' }),
      /at least 32/i
    );
    assert.throws(
      () =>
        validateAdminAuthStartupConfig({
          NODE_ENV: 'production',
          SESSION_SECRET: 'a'.repeat(40),
        }),
      /non-trivial/i
    );
    assert.throws(
      () =>
        validateAdminAuthStartupConfig({
          NODE_ENV: 'production',
          SESSION_SECRET: STRONG_SESSION_SECRET,
          ADMIN_PASSCODE: 'short123',
        }),
      /at least 12/i
    );
    assert.deepEqual(
      validateAdminAuthStartupConfig({
        NODE_ENV: 'production',
        SESSION_SECRET: STRONG_SESSION_SECRET,
        ADMIN_PASSCODE: STRONG_PASSCODE,
      }),
      { ok: true }
    );
  });

  it('refuses ephemeral signing fallback in production when SESSION_SECRET is missing', () => {
    assert.throws(
      () => issueAdminToken({ NODE_ENV: 'production' }),
      /SESSION_SECRET is missing/i
    );
    assert.equal(verifyAdminToken('abc.def', { NODE_ENV: 'production' }), false);
  });

  it('enforces 4-hour token TTL and immediate server-side logout revocation via jti', () => {
    const prodEnv = { NODE_ENV: 'production', SESSION_SECRET: STRONG_SESSION_SECRET };
    const t0 = Date.UTC(2026, 11, 23, 9, 0, 0);
    assert.equal(ADMIN_TOKEN_TTL_MS, 4 * 60 * 60 * 1000);

    const token = issueAdminToken(prodEnv, t0);
    assert.equal(verifyAdminToken(token, prodEnv, t0 + 3 * 60 * 60 * 1000 + 59_000), true);
    assert.equal(verifyAdminToken(token, prodEnv, t0 + 4 * 60 * 60 * 1000 + 1), false);

    assert.equal(revokeAdminToken(token, prodEnv, t0 + 1000), true);
    assert.equal(verifyAdminToken(token, prodEnv, t0 + 2000), false);
    // Revoking same token again returns false because it is already revoked
    assert.equal(revokeAdminToken(token, prodEnv, t0 + 3000), false);
  });

  it('enforces per-IP limit, global anti-rotation limit, and synchronous burst reservation', () => {
    let now = 1_000_000;
    const limiter = createAdminAuthRateLimiter({
      windowMs: 60_000,
      maxPerIp: 3,
      maxGlobal: 5,
      now: () => now,
    });

    // Synchronous burst from same IP blocks on 4th attempt before any async work finishes
    const r1 = limiter.reserve('10.0.0.1');
    const r2 = limiter.reserve('10.0.0.1');
    const r3 = limiter.reserve('10.0.0.1');
    const r4 = limiter.reserve('10.0.0.1');
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, true);
    assert.equal(r4.allowed, false);
    assert.equal(r4.scope, 'ip');
    assert.ok(r4.retryAfterSeconds >= 1);

    // Releasing one successful slot allows one retry while preserving failed slots
    r1.releaseOnSuccess();
    const r5 = limiter.reserve('10.0.0.1');
    assert.equal(r5.allowed, true);

    // Different IPs exhaust global bucket (3 held on .1 + 2 on .2/.3 = 5)
    assert.equal(limiter.reserve('10.0.0.2').allowed, true);
    assert.equal(limiter.reserve('10.0.0.3').allowed, true);
    const globalBlocked = limiter.reserve('10.0.0.4');
    assert.equal(globalBlocked.allowed, false);
    assert.equal(globalBlocked.scope, 'global');

    // Window expiry resets availability
    now += 61_000;
    assert.equal(limiter.reserve('10.0.0.4').allowed, true);
  });

  it('ignores spoofed leftmost X-Forwarded-For values when trust proxy is set to 1 hop', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.get('/ip', (req, res) => {
      res.json({ ip: resolveTrustedClientIp(req) });
    });
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
    );
    const addr = srv.address();
    assert(addr && typeof addr === 'object');

    const res1 = await fetch(`http://127.0.0.1:${addr.port}/ip`, {
      headers: { 'X-Forwarded-For': '1.2.3.4, 203.0.113.10' },
    });
    const res2 = await fetch(`http://127.0.0.1:${addr.port}/ip`, {
      headers: { 'X-Forwarded-For': '9.9.9.9, 203.0.113.10' },
    });
    const j1 = (await res1.json()) as { ip: string };
    const j2 = (await res2.json()) as { ip: string };
    // Rightmost Render-appended hop wins, defeating spoofed leftmost IP rotation
    assert.equal(j1.ip, '203.0.113.10');
    assert.equal(j2.ip, '203.0.113.10');
  });

  it('enforces strong passcode length in verifyAdminPassword and setup override protection', async () => {
    assert.equal(
      await verifyAdminPassword('short1', {
        NODE_ENV: 'production',
        ADMIN_PASSCODE: 'short1',
      }),
      false
    );
    assert.equal(
      await verifyAdminPassword(STRONG_PASSCODE, {
        NODE_ENV: 'production',
        ADMIN_PASSCODE: STRONG_PASSCODE,
      }),
      true
    );

    const prevPass = process.env.ADMIN_PASSCODE;
    process.env.ADMIN_PASSCODE = STRONG_PASSCODE;
    try {
      const setupRes = await setupInitialAdminPassword('AnotherStrong#2026!');
      assert.equal(setupRes.ok, false);
      assert.equal(setupRes.statusCode, 409);
    } finally {
      if (prevPass === undefined) delete process.env.ADMIN_PASSCODE;
      else process.env.ADMIN_PASSCODE = prevPass;
    }
  });
});

describe('Shared controlled manual erasure procedure & safety guards', () => {
  const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
  const oldIso = new Date(nowMs - 95 * 86_400_000).toISOString();

  function buildErasureMockRunner(config: {
    lead: {
      id: number;
      session_id: string;
      phone: string;
      last_meaningful_interaction_at: string | null;
      relationship_active?: boolean;
      booking_status?: string | null;
      whatsapp_opt_out?: boolean;
      whatsapp_suppressed?: boolean;
    };
    siblings?: Array<{ id: number; phone: string }>;
    sharedSessionCount?: number;
    dbHold?: { hold_ref: string; hold_type: string } | null;
    inFlightJobCount?: number;
    activeWebhookCount?: number;
    hasOptOut?: boolean;
    hasConsentSuppressed?: boolean;
  }) {
    const sqlLog: string[] = [];
    const runner: QueryRunner = {
      query: async (text) => {
        sqlLog.push(text.replace(/\s+/g, ' ').trim());
        if (/FROM leads\s+WHERE id = \$1/i.test(text)) {
          return {
            rows: [
              {
                booking_status: 'lead',
                appointment_start_at: null,
                booking_cancelled_at: null,
                relationship_active: false,
                whatsapp_opt_out: false,
                whatsapp_suppressed: false,
                ...config.lead,
              },
            ],
            rowCount: 1,
          } as never;
        }
        if (/pg_try_advisory_xact_lock/i.test(text)) {
          return { rows: [{ locked: true }], rowCount: 1 } as never;
        }
        if (/FROM leads\s+WHERE id <> \$1/i.test(text)) {
          return {
            rows: config.siblings ?? [],
            rowCount: (config.siblings ?? []).length,
          } as never;
        }
        if (/FROM leads WHERE session_id = \$1 AND id <> \$2/i.test(text)) {
          return {
            rows: [{ cnt: config.sharedSessionCount ?? 0 }],
            rowCount: 1,
          } as never;
        }
        if (/FROM privacy_holds/i.test(text)) {
          return {
            rows: config.dbHold ? [config.dbHold] : [],
            rowCount: config.dbHold ? 1 : 0,
          } as never;
        }
        if (/FROM whatsapp_outbound_jobs[\s\S]*status IN \('processing', 'uncertain_timeout'\)/i.test(text)) {
          return { rows: [{ cnt: config.inFlightJobCount ?? 0 }], rowCount: 1 } as never;
        }
        if (/FROM webhook_events[\s\S]*dispatch_started/i.test(text)) {
          return { rows: [{ cnt: config.activeWebhookCount ?? 0 }], rowCount: 1 } as never;
        }
        if (/has_oo/i.test(text)) {
          return {
            rows: [
              {
                has_oo: Boolean(config.hasOptOut),
                has_wc: Boolean(config.hasConsentSuppressed),
              },
            ],
            rowCount: 1,
          } as never;
        }
        if (/INSERT INTO privacy_audit_events/i.test(text)) {
          return { rows: [{ id: 501 }], rowCount: 1 } as never;
        }
        return { rows: [], rowCount: 1 } as never;
      },
    };
    return { runner, sqlLog };
  }

  it('keeps SUPPRESSION_DELETION_GATE_LOCKED enabled and refuses suppression deletion', async () => {
    assert.equal(SUPPRESSION_DELETION_GATE_LOCKED, true);
    const { runner, sqlLog } = buildErasureMockRunner({
      lead: {
        id: 1,
        session_id: 's1',
        phone: '919876543210',
        last_meaningful_interaction_at: oldIso,
        whatsapp_opt_out: true,
        whatsapp_suppressed: true,
      },
    });
    const res = await executeControlledManualLeadErasure(runner, {
      leadId: 1,
      privacyRequestId: 10,
      actorRef: 'operator',
      assessedAtMs: nowMs,
      deleteActiveSuppression: true,
    });
    assert.equal(res.erased, false);
    assert.equal(res.blockedReason, 'SUPPRESSION_DELETION_GATE_LOCKED');
    assert.equal(sqlLog.length, 0);
  });

  it('fails closed for legacy non-Indian phones and colliding last-10-digit legacy rows', async () => {
    const legacy = buildErasureMockRunner({
      lead: {
        id: 2,
        session_id: 's2',
        phone: '447700900123',
        last_meaningful_interaction_at: oldIso,
      },
    });
    const legacyRes = await executeControlledManualLeadErasure(legacy.runner, {
      leadId: 2,
      privacyRequestId: 10,
      actorRef: 'operator',
      assessedAtMs: nowMs,
    });
    assert.equal(legacyRes.erased, false);
    assert.equal(legacyRes.blockedReason, 'LEGACY_NON_INDIAN_PHONE_MANUAL_REVIEW');

    const colliding = buildErasureMockRunner({
      lead: {
        id: 3,
        session_id: 's3',
        phone: '919876543210',
        last_meaningful_interaction_at: oldIso,
      },
      siblings: [{ id: 99, phone: '449876543210' }],
    });
    const collidingRes = await executeControlledManualLeadErasure(colliding.runner, {
      leadId: 3,
      privacyRequestId: 10,
      actorRef: 'operator',
      assessedAtMs: nowMs,
    });
    assert.equal(collidingRes.erased, false);
    assert.equal(collidingRes.blockedReason, 'LEGACY_PHONE_COLLISION_DETECTED');
  });

  it('preserves shared phone-keyed tables and shared session when an active sibling lead exists', async () => {
    const { runner, sqlLog } = buildErasureMockRunner({
      lead: {
        id: 4,
        session_id: 'shared_sess',
        phone: '919876543210',
        last_meaningful_interaction_at: oldIso,
      },
      siblings: [{ id: 5, phone: '919876543210' }],
      sharedSessionCount: 1,
    });
    const res = await executeControlledManualLeadErasure(runner, {
      leadId: 4,
      privacyRequestId: 10,
      actorRef: 'operator',
      assessedAtMs: nowMs,
    });
    assert.equal(res.erased, true);
    assert.equal(res.sharedPhoneRecordsPreservedForSibling, true);
    assert.equal(res.sharedSessionPreservedForSibling, true);
    assert.equal(sqlLog.some((s) => /DELETE FROM whatsapp_referrals/i.test(s)), false);
    assert.equal(sqlLog.some((s) => /DELETE FROM whatsapp_consents/i.test(s)), false);
    assert.equal(sqlLog.some((s) => /UPDATE funnel_sessions/i.test(s)), false);
    // Shared non-booking (WANotifier) webhook events remain preserved for the sibling lead;
    // only lead-owned booking operations/events and lead-owned conversion records (`leadId` / `matchedLeadId`) are scrubbed.
    assert.equal(
      sqlLog.some(
        (s) =>
          /UPDATE webhook_events/i.test(s) &&
          !/provider = 'webinar_gg_op'/i.test(s) &&
          !/provider = 'cal_id'/i.test(s) &&
          !/provider = 'wanotifier_conversion'/i.test(s)
      ),
      false
    );
  });

  it('blocks holds (including consent_evidence / webhook_event), in-flight jobs, and dispatch fences', async () => {
    const holdCase = buildErasureMockRunner({
      lead: { id: 6, session_id: 's6', phone: '919876543210', last_meaningful_interaction_at: oldIso },
      dbHold: { hold_ref: 'HOLD_1', hold_type: 'consent_evidence' },
    });
    assert.equal(
      (
        await executeControlledManualLeadErasure(holdCase.runner, {
          leadId: 6,
          privacyRequestId: 10,
          actorRef: 'operator',
          assessedAtMs: nowMs,
        })
      ).blockedReason,
      'ACTIVE_PRIVACY_HOLD'
    );

    const jobCase = buildErasureMockRunner({
      lead: { id: 7, session_id: 's7', phone: '919876543210', last_meaningful_interaction_at: oldIso },
      inFlightJobCount: 1,
    });
    assert.equal(
      (
        await executeControlledManualLeadErasure(jobCase.runner, {
          leadId: 7,
          privacyRequestId: 10,
          actorRef: 'operator',
          assessedAtMs: nowMs,
        })
      ).blockedReason,
      'IN_FLIGHT_OR_UNCERTAIN_JOB'
    );

    const whCase = buildErasureMockRunner({
      lead: { id: 8, session_id: 's8', phone: '919876543210', last_meaningful_interaction_at: oldIso },
      activeWebhookCount: 1,
    });
    assert.equal(
      (
        await executeControlledManualLeadErasure(whCase.runner, {
          leadId: 8,
          privacyRequestId: 10,
          actorRef: 'operator',
          assessedAtMs: nowMs,
        })
      ).blockedReason,
      'ACTIVE_DISPATCH_FENCE'
    );
  });

  it('detects residual PII in JSON payloads, message logs, telemetry dangling FKs, and privacy requests', async () => {
    const runner: QueryRunner = {
      query: async (text) => {
        if (/FROM whatsapp_outbound_jobs/i.test(text)) return { rows: [{ cnt: 1 }], rowCount: 1 } as never;
        if (/FROM whatsapp_message_logs/i.test(text)) return { rows: [{ cnt: 2 }], rowCount: 1 } as never;
        if (/FROM telemetry_events/i.test(text)) return { rows: [{ cnt: 1 }], rowCount: 1 } as never;
        if (/FROM privacy_requests/i.test(text)) return { rows: [{ cnt: 1 }], rowCount: 1 } as never;
        return { rows: [{ cnt: 0 }], rowCount: 1 } as never;
      },
    };
    const findings = await scanResidualPiiForLead(runner, {
      name: 'Alice',
      email: 'alice@example.invalid',
      joinToken: 'tok_1',
      sessionId: 'sess_1',
      phoneKey: '9876543210',
      auditEventId: 1,
      privacyRequestId: 2,
      expectSharedPhoneRecordsRemoved: true,
      expectSessionScrubbed: true,
    });
    assert.deepEqual(findings, [
      'whatsapp_outbound_jobs:1',
      'whatsapp_message_logs:2',
      'privacy_requests:1',
      'telemetry_events_dangling_fk:1',
    ]);
  });

  it('refuses rehearsal execution before connecting when outbound kill switch is enabled', async () => {
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            [PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV]: 'true',
            STAGING_DATABASE_URL:
              'postgresql://user:pass@ep-staging-rehearsal.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
            DATABASE_URL:
              'postgresql://user:pass@ep-prod-primary.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
            EXPECTED_STAGING_ENDPOINT_ID: 'ep-staging-rehearsal',
            PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-prod-primary',
            WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
          },
          {
            createClient: () => {
              throw new Error('must not connect when outbound kill switch is enabled');
            },
          }
        ),
      /WHATSAPP_LEAD_NOTIFICATIONS_ENABLED/i
    );
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            [PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV]: 'true',
            STAGING_DATABASE_URL:
              'postgresql://user:pass@ep-staging-rehearsal.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
            DATABASE_URL:
              'postgresql://user:pass@ep-prod-primary.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
            EXPECTED_STAGING_ENDPOINT_ID: 'ep-staging-rehearsal',
            PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-prod-primary',
            TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
          },
          {
            createClient: () => {
              throw new Error('must not connect when outbound kill switch is enabled');
            },
          }
        ),
      /TELEGRAM_DL_NOTIFICATIONS_ENABLED/i
    );
  });
});
