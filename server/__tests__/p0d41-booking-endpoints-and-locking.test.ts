import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import {
  createCalIdWebhookHandler,
  createLegacyWebinarRegisterHandler,
} from '../bookingEndpoints.ts';
import { generateCalIdBookingRef } from '../calIdCorrelation.ts';
import type { MatchedLeadBookingRow } from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWebinarWebhookHandler } from '../webinar.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import { createCronExecutionBudget } from '../cronBudget.ts';

function makeLead(overrides: Partial<MatchedLeadBookingRow> = {}): MatchedLeadBookingRow {
  return {
    id: 10,
    session_id: 'sess_p0d41',
    name: 'Synth Lead',
    phone: '919876543210',
    email: 'synth@example.com',
    location: 'Mumbai',
    sponsor_id: null,
    referral_phone: null,
    assigned_downline_id: 5,
    assignment_source: 'sponsor_lock',
    downline_counted: 1,
    utm_source: 'direct',
    utm_campaign: 'test',
    utm_content: 'default',
    ref_id: 'SPON123',
    cal_booking_uid: null,
    appointment_start_at: null,
    appointment_join_url: null,
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

async function startTestApp(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('P0-D.4.1 booking endpoint DI seams & HTTP middleware wiring', () => {
  it('POST /api/webhooks/cal-id verifies rawBody HMAC signature, PING, prod fail-closed 503, and invalid secret 401', async () => {
    const secret = 'cal_synth_secret_123456';
    const lead = makeLead();
    const calls: string[] = [];
    const genRef = generateCalIdBookingRef();
    const mockIntent = {
      id: 1,
      ref_hash: genRef.refHash,
      ref_hint: genRef.refHint,
      lead_id: lead.id,
      session_id: lead.session_id,
      phone_key: '9876543210',
      assigned_downline_id: null,
      sponsor_id: null,
      cal_event_link: 'rajivmehta/bopp-meeting',
      status: 'active',
      consumed_booking_uid: null,
      consumed_booking_id: null,
      consumed_at: null,
      revoked_at: null,
      revoke_reason: null,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const app = express();
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        },
      })
    );
    app.post(
      '/api/webhooks/cal-id',
      createCalIdWebhookHandler({
        getWebhookSecret: () => secret,
        isProduction: () => true,
        queryFn: (async (sql: string) => {
      if (/FROM webinar_registrations/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }
    if (/INSERT INTO webhook_events/i.test(sql)) {
            return {
              rows: [{
                id: 701,
                provider: 'cal_id',
                delivery_id: 'cal:test',
                event_type: 'BOOKING_CREATED',
                phone_key: '9876543210',
                ref_id: 'cal_uid_1',
                recovery_payload: {
                  kind: 'cal_id_event',
                  eventState: 'processing',
                  normalizedEvent: 'BOOKING_CREATED',
                  bookingUid: 'cal_uid_1',
                  rescheduleUid: null,
                  eventTitle: 'Personal 1-on-1 Call',
                  appointmentStart: new Date(Date.now() + 86_400_000).toISOString(),
                  startRaw: null,
                  joinUrl: 'https://cal.id/room/1',
                  phoneKey: '9876543210',
                  refHash: genRef.refHash,
                  refHint: genRef.refHint,
                  refStatus: 'valid',
                  refBothLocationsPresent: true,
                  refReasonCode: null,
                  attendeeNameHint: 'Synth Lead',
                  attendeeEmailHash: null,
                  providerCreatedAt: null,
                  matchedLeadId: null,
                  manualReconciliation: false,
                  reasonCode: null,
                  updatedAtIso: new Date().toISOString(),
                },
                status: 'processing',
                error_details: null,
                attempts: 1,
                received_at: new Date().toISOString(),
                processed_at: null,
              }],
              rowCount: 1,
            };
          }
          if (/SELECT id FROM webhook_events/i.test(sql)) {
            return { rows: [], rowCount: 0 };
          }
          if (/UPDATE webhook_events/i.test(sql)) {
            return { rows: [{ id: 701 }], rowCount: 1 };
          }
          if (/WHERE cal_booking_uid = \$1/i.test(sql)) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [lead], rowCount: 1 };
        }) as unknown as typeof import('../db.ts').query,
        withTransactionFn: async (fn) => {
          const mockClient = {
            query: async (sql: string) => {
              if (/SET LOCAL lock_timeout/i.test(sql)) calls.push('lock_timeout');
              else if (/pg_advisory_xact_lock/i.test(sql)) calls.push('advisory_lock');
              else if (/FROM cal_id_booking_intents/i.test(sql)) return { rows: [{ ...mockIntent }], rowCount: 1 };
              else if (/UPDATE cal_id_booking_intents/i.test(sql)) {
                mockIntent.status = 'consumed';
                return { rows: [{ id: 1 }], rowCount: 1 };
              }
              else if (/FROM cal_id_bookings/i.test(sql)) return { rows: [], rowCount: 0 };
              else if (/INSERT INTO cal_id_bookings/i.test(sql)) return { rows: [{ id: 1 }], rowCount: 1 };
              else if (/SELECT id, session_id/i.test(sql)) return { rows: [lead], rowCount: 1 };
              else if (/UPDATE leads/i.test(sql) && /booking_status/i.test(sql)) calls.push('update_lead_booked');
              else if (/UPDATE webhook_events/i.test(sql)) return { rows: [{ id: 701 }], rowCount: 1 };
              return { rows: [], rowCount: 0 };
            },
          } as unknown as PoolClient;
          return fn(mockClient);
        },
        persistPostBookingJobsFn: async () => {
          calls.push('persist_jobs_in_tx');
          return {
            nudgesCancelled: 1,
            leadConfirmJob: { id: 101, status: 'pending' } as never,
            dlConfirmJob: { id: 102, status: 'pending' } as never,
            remindersScheduled: 2,
          };
        },
        dispatchPostBookingJobsFn: async () => {
          calls.push('dispatch_after_commit');
          return { leadConfirmed: true, dlConfirmed: true };
        },
        getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      })
    );

    const server = await startTestApp(app);
    try {
      // Missing auth -> 401
      const noAuth = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: { phone: '919876543210' } }),
      });
      assert.equal(noAuth.status, 401);

      // Invalid signature -> 401
      const badSig = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cal-signature-256': 'sha256=' + '0'.repeat(64),
        },
        body: JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: { phone: '919876543210' } }),
      });
      assert.equal(badSig.status, 401);

      // Unsigned PING -> 200 ok
      const ping = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ triggerEvent: 'PING' }),
      });
      assert.equal(ping.status, 200);
      assert.deepEqual(await ping.json(), { ok: true });

      // Valid HMAC over exact rawBody -> 200 ok, jobs persisted inside tx before dispatch
      const payload = JSON.stringify({
        triggerEvent: 'BOOKING_CREATED',
        payload: {
          uid: 'cal_uid_1',
          bookingId: 5001,
          startTime: new Date(Date.now() + 86_400_000).toISOString(),
          responses: {
            attendeePhoneNumber: { value: '919876543210', isHidden: false },
            cwf_booking_ref: { value: genRef.rawRef, isHidden: true },
          },
          userFieldsResponses: {
            cwf_booking_ref: { value: genRef.rawRef, isHidden: true },
          },
          attendees: [{ name: 'Synth Lead', phone: '919876543210', email: 'synth@example.com' }],
          meetingUrl: 'https://cal.id/room/1',
        },
      });
      const sig = crypto.createHmac('sha256', secret).update(Buffer.from(payload, 'utf8')).digest('hex');
      const okRes = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': `sha256=${sig}` },
        body: payload,
      });
      assert.equal(okRes.status, 200);
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(calls[0], 'lock_timeout');
      assert.equal(calls[1], 'advisory_lock');
      assert.ok(calls.indexOf('persist_jobs_in_tx') > calls.indexOf('update_lead_booked'));
      assert.ok(calls.indexOf('dispatch_after_commit') > calls.indexOf('persist_jobs_in_tx'));
    } finally {
      await server.close();
    }
  });

  it('POST /api/webhooks/cal-id fails closed 503 in production when secret is missing', async () => {
    const app = express();
    app.use(express.json());
    app.post(
      '/api/webhooks/cal-id',
      createCalIdWebhookHandler({
        getWebhookSecret: () => '',
        isProduction: () => true,
      })
    );
    const server = await startTestApp(app);
    try {
      const res = await fetch(`${server.baseUrl}/api/webhooks/cal-id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ triggerEvent: 'BOOKING_CREATED' }),
      });
      assert.equal(res.status, 503);
    } finally {
      await server.close();
    }
  });

  it('Both legacy aliases (/api/webinar-register & /api/webinar/register) share identical handler & rollback on durable insert failure', async () => {
    const lead = makeLead();
    const persistedCalls: string[] = [];
    let shouldFailPersist = false;

    const handler = createLegacyWebinarRegisterHandler({
      getToken: () => 'synth-token',
      getPublicFunnelConfigFn: async () => ({
        CAL_ID_URL: 'https://cal.id/synth',
        WEBINAR_GG_URL: 'https://webinar.gg/synth',
        WEBINAR_GG_SERIES_ID: '',
        WEBINAR_GG_SLOT_1_ID: 'slotocc123',
        WEBINAR_GG_SLOT_1_LABEL: 'Today 7 PM IST',
        WEBINAR_GG_SLOT_2_ID: 'slotocc456',
        WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow 11 AM IST',
      }),
      getSavedFunnelSettingsFn: async () => ({}),
      inviteWebinarAttendeeFn: async () => ({ joinUrl: 'https://webinar.gg/room/slotocc123' }),
      fetchWebinarOccurrenceMetadataFn: async () => ({
        webinarId: 'slotocc123',
        title: 'Synth Live Webinar',
        startUtc: new Date(Date.now() + 86_400_000).toISOString(),
        timezone: 'Asia/Kolkata',
        url: 'https://webinar.gg/room/slotocc123',
      }),
      queryFn: (async (sql: string, params?: unknown[]) => {
    if (/FROM webinar_registrations/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }
    if (/INSERT INTO webhook_events/i.test(sql)) {
          const parsedPayload = typeof params?.[5] === 'string' ? JSON.parse(params[5]) : {};
          return {
            rows: [{
              id: 801,
              provider: 'webinar_gg_op',
              delivery_id: String(params?.[1] ?? 'wbop_test'),
              event_type: 'booking.webinar_gg.op',
              phone_key: '9876543210',
              ref_id: 'slotocc123',
              recovery_payload: parsedPayload,
              status: 'received',
              error_details: null,
              attempts: 0,
              received_at: new Date().toISOString(),
              processed_at: null,
            }],
            rowCount: 1,
          };
        }
        if (/UPDATE webhook_events/i.test(sql)) {
          return { rows: [{ id: 801 }], rowCount: 1 };
        }
        return { rows: [lead], rowCount: 1 };
      }) as unknown as typeof import('../db.ts').query,
      withTransactionFn: async (fn) => {
        const mockClient = {
          query: async (sql: string) => {
            if (/SELECT id, session_id/i.test(sql)) return { rows: [lead], rowCount: 1 };
            if (/INSERT INTO webinar_registrations/i.test(sql)) return { rows: [{ id: 88 }], rowCount: 1 };
            if (/UPDATE webhook_events/i.test(sql)) return { rows: [{ id: 801 }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
          },
        } as unknown as PoolClient;
        return fn(mockClient);
      },
      persistPostBookingJobsFn: async () => {
        if (shouldFailPersist) {
          throw new Error('INJECTED_OUTBOX_DB_FAILURE');
        }
        persistedCalls.push('persisted');
        return {
          nudgesCancelled: 0,
          leadConfirmJob: { id: 1, status: 'pending' } as never,
          dlConfirmJob: { id: 2, status: 'pending' } as never,
          remindersScheduled: 1,
        };
      },
      dispatchPostBookingJobsFn: async () => ({ leadConfirmed: true, dlConfirmed: true }),
    });

    const app = express();
    app.use(express.json());
    app.post('/api/webinar-register', (req, res, next) => Promise.resolve(handler(req, res)).catch(next));
    app.post('/api/webinar/register', (req, res, next) => Promise.resolve(handler(req, res)).catch(next));
    app.use((err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err.message });
    });

    const server = await startTestApp(app);
    try {
      for (const route of ['/api/webinar-register', '/api/webinar/register']) {
        const bad = await fetch(`${server.baseUrl}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slot: 'invalid' }),
        });
        assert.equal(bad.status, 400);

        const ok = await fetch(`${server.baseUrl}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slot: 'slot_1', leadId: lead.id }),
        });
        assert.equal(ok.status, 200);
        const body = (await ok.json()) as { success: boolean; webinarId: string };
        assert.equal(body.success, true);
        assert.equal(body.webinarId, 'slotocc123');
      }
      assert.equal(persistedCalls.length, 2);

      // Injected durable job insertion failure MUST propagate and NOT silently return 200
      shouldFailPersist = true;
      const failRes = await fetch(`${server.baseUrl}/api/webinar/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'slot_1', leadId: lead.id }),
      });
      assert.equal(failRes.status, 500);
      assert.match(((await failRes.json()) as { error: string }).error, /INJECTED_OUTBOX_DB_FAILURE/);
    } finally {
      await server.close();
    }
  });

  it('webinar.attendance.ready acquires phone advisory locks in deterministic sorted ascending order', async () => {
    const acquiredLocks: string[] = [];
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => '',
      isProduction: () => false,
      getToken: () => 'synth-token',
      useDurableWebhookEvents: false,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'b@example.com', watchDurationSeconds: 120 },
              { email: 'a@example.com', watchDurationSeconds: 240 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
      queryFn: (async () => ({
        rows: [
          { reg_phone: '919999999999', lead_phone: '918888888888' },
          { reg_phone: '917777777777', lead_phone: '919999999999' },
        ],
        rowCount: 2,
      })) as unknown as typeof import('../db.ts').query,
      withTransactionFn: async (fn) => {
        const mockClient = {
          query: async (sql: string, params?: unknown[]) => {
            if (/pg_advisory_xact_lock/i.test(sql)) {
              acquiredLocks.push(String(params?.[1] ?? ''));
            }
            if (/UPDATE webinar_registrations/i.test(sql)) {
              return { rows: [{ lead_id: 1 }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
        } as unknown as PoolClient;
        return fn(mockClient);
      },
    });

    let statusCode = 200;
    const req = {
      headers: { 'x-webinar-event': 'webinar.attendance.ready' },
      body: Buffer.from(JSON.stringify({ event: 'webinar.attendance.ready', webinarId: 'occ99999' })),
    } as unknown as Request;
    const res = {
      status(c: number) {
        statusCode = c;
        return res;
      },
      json() {
        return res;
      },
    } as unknown as Response;

    await handler(req, res);
    assert.equal(statusCode, 200);
    assert.deepEqual(acquiredLocks, ['7777777777', '8888888888', '9999999999']);
  });

  it('runCalRemindersSection SQL includes webinar_id IS NULL restriction', async () => {
    const capturedCalQueries: string[] = [];
    await runWhatsAppCronCycle({
      runner: {
        query: (async (sql: string) => {
          if (/FROM leads\s+WHERE booking_status = 'booked'/i.test(sql)) {
            capturedCalQueries.push(sql);
          }
          return { rows: [], rowCount: 0 };
        }) as unknown as import('../db.ts').QueryRunner['query'],
      },
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      budget: createCronExecutionBudget({ totalBudgetMs: 10_000 }),
    });
    assert.equal(capturedCalQueries.length, 1);
    assert.match(capturedCalQueries[0], /AND\s+webinar_id\s+IS\s+NULL/i);
  });

  it('leadCapture persists downline_lead_alert inside tx and skips detached dispatch when disablePostCommitDispatch is set', async () => {
    const order: string[] = [];
    let dispatchCount = 0;

    const handler = createLeadCaptureHandler({
      findWhatsAppReferralByPhone: async () => null,
      findMatchingSponsorDownline: async () => ({
        id: 77,
        slot_number: 1,
        sponsor_code: 'SP77',
        member_id: '910000000077',
        member_name: 'Sponsor 77',
        whatsapp_phone: '919111111111',
        city: 'Mumbai',
        is_active: true,
        leads_assigned_count: 0,
        whatsapp_opt_in: null,
        whatsapp_opt_in_at: null,
        whatsapp_consent_source: null,
        whatsapp_consent_version: null,
        whatsapp_opt_out: false,
        whatsapp_opt_out_at: null,
        updated_at: new Date().toISOString(),
      }),
      withTransaction: async (fn) => {
        const mockClient = {
          query: (async (sql: string) => {
            if (/INSERT INTO leads/i.test(sql)) return { rows: [{ id: 501 }], rowCount: 1 };
            return { rows: [], rowCount: 0 };
          }) as unknown as import('../db.ts').QueryRunner['query'],
        };
        const out = await fn(mockClient);
        order.push('tx_committed');
        return out;
      },
      persistDlAlertJob: async () => {
        order.push('dl_alert_persisted_in_tx');
        return { id: 901, status: 'pending' } as never;
      },
      dispatchPersistedJob: async () => {
        dispatchCount += 1;
        return { claimed: true, finalStatus: 'accepted' };
      },
      disablePostCommitDispatch: true,
    });

    let statusCode = 0;
    const req = {
      headers: { 'user-agent': 'UnitTest' },
      body: {
        session_id: 'sess_dl_crash',
        full_name: 'Synth Lead',
        age: 29,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9876543210',
        sponsor_id: 'SP77',
        whatsapp_opt_in: false,
      },
    } as unknown as Request;
    const res = {
      setHeader() { return res; },
      status(c: number) { statusCode = c; return res; },
      json() { return res; },
    } as unknown as Response;

    await handler(req, res);
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(statusCode, 201);
    assert.deepEqual(order, ['dl_alert_persisted_in_tx', 'tx_committed']);
    assert.equal(dispatchCount, 0);
  });
});
