import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import type { QueryRunner } from '../db.ts';
import type { WhatsAppOutboundJobRow } from '../notificationJobs.ts';
import { createWebinarWebhookHandler, WEBINAR_WEBHOOK_PROVIDER } from '../webinar.ts';

function createMockRes() {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const res = {
    setHeader() {
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      jsonBody = body;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
  };
}

function signRawBody(rawBody: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

interface MockWebhookEventRow {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: Record<string, unknown> | null;
  status: 'received' | 'processing' | 'processed' | 'ignored' | 'failed';
  error_details: string | null;
  attempts: number;
  received_at: string;
  processed_at: string | null;
}

interface MockLead {
  id: number;
  name: string;
  phone: string;
  email: string;
  booking_status: 'lead' | 'booked' | 'attended' | 'closed';
  webinar_id: string | null;
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  booked_at: string | null;
  booking_cancelled_at: string | null;
  attended_at: string | null;
  closed_at: string | null;
  last_meaningful_interaction_at: string | null;
}

interface MockReg {
  id: number;
  lead_id: number | null;
  webinar_id: string;
  webinar_start_utc: string | null;
  email: string;
  phone: string;
  status: 'confirmed' | 'pending_schedule' | 'cancelled';
  cancelled_at: string | null;
  attended: boolean;
  watch_duration_seconds: number;
  created_at: string;
}

interface MockCalIdBooking {
  id: number;
  booking_uid: string;
  lead_id: number;
  status: 'active' | 'superseded' | 'cancelled';
}

function createAttendanceSafetyMockDb(initialNowIso: string) {
  let nowMs = Date.parse(initialNowIso);
  let nextEventId = 1;

  const webhookEvents: MockWebhookEventRow[] = [];
  const leads: MockLead[] = [];
  const regs: MockReg[] = [];
  const calBookings: MockCalIdBooking[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const lockCalls: string[] = [];
  const forUpdateLeadIds: number[] = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const text = sql.trim();

      if (/SET LOCAL lock_timeout/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/pg_advisory_xact_lock/i.test(text)) {
        lockCalls.push(String(params[1] ?? ''));
        return { rows: [], rowCount: 0 };
      }

      // Durable webhook_events claims & finalization
      if (/INSERT INTO webhook_events/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: MockWebhookEventRow = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: String(params[2]),
          phone_key: null,
          ref_id: params[3] ? String(params[3]) : null,
          recovery_payload: JSON.parse(String(params[4] || '{}')),
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      if (/FROM webhook_events\s+WHERE provider = \$1 AND delivery_id = \$2/i.test(text)) {
        const row = webhookEvents.find(
          (e) => e.provider === String(params[0]) && e.delivery_id === String(params[1])
        );
        return { rows: row ? ([{ ...row }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }

      if (/UPDATE webhook_events\s+SET status = 'processing'/i.test(text)) {
        const id = Number(params[0]);
        const provider = String(params[2]);
        const maxAttempts = Number(params[3]);
        const row = webhookEvents.find((e) => e.id === id && e.provider === provider);
        if (!row || row.attempts >= maxAttempts) return { rows: [], rowCount: 0 };
        const meta = row.recovery_payload || {};
        if (!(row.status === 'failed' && meta.retryable === true)) return { rows: [], rowCount: 0 };
        row.status = 'processing';
        row.attempts += 1;
        row.error_details = null;
        row.recovery_payload = {
          ...meta,
          inFlight: true,
          outcome: 'processing',
          claimedAtIso: String(params[1]),
        };
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      if (/UPDATE webhook_events\s+SET status = \$2/i.test(text)) {
        const id = Number(params[0]);
        const row = webhookEvents.find((e) => e.id === id && e.provider === String(params[5]));
        if (!row) return { rows: [], rowCount: 0 };
        row.status = params[1] as MockWebhookEventRow['status'];
        row.error_details = (params[2] as string | null) ?? null;
        row.recovery_payload = JSON.parse(String(params[3] || '{}'));
        if (params[4] === true) {
          row.processed_at = new Date(nowMs).toISOString();
        }
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }

      // Pre-tx phone lookup for advisory locks
      if (/SELECT wr\.phone AS reg_phone, l\.phone AS lead_phone/i.test(text)) {
        const webinarId = String(params[0]);
        const emails = (params[1] as string[]) || [];
        const rows = regs
          .filter((r) => r.webinar_id === webinarId && emails.includes(r.email.toLowerCase()))
          .map((r) => ({
            reg_phone: r.phone,
            lead_phone: leads.find((l) => l.id === r.lead_id)?.phone ?? null,
          }));
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }

      // Attendance UPDATE webinar_registrations
      if (/UPDATE webinar_registrations\s+SET attended = TRUE/i.test(text)) {
        const watchSeconds = Number(params[0]);
        const webinarId = String(params[1]);
        const email = String(params[2]).toLowerCase();
        const matches = regs.filter(
          (r) => r.webinar_id === webinarId && r.email.toLowerCase() === email
        );
        for (const r of matches) {
          r.attended = true;
          r.watch_duration_seconds = Math.max(r.watch_duration_seconds, watchSeconds);
        }
        return {
          rows: matches.map((r) => ({ id: r.id, lead_id: r.lead_id, webinar_id: r.webinar_id })) as unknown as T[],
          rowCount: matches.length,
        };
      }

      // Lead row FOR UPDATE check
      if (/SELECT id, booking_status, webinar_id, closed_at, attended_at\s+FROM leads\s+WHERE id = \$1\s+FOR UPDATE/i.test(text)) {
        const leadId = Number(params[0]);
        forUpdateLeadIds.push(leadId);
        const lead = leads.find((l) => l.id === leadId);
        return {
          rows: lead
            ? ([
                {
                  id: lead.id,
                  booking_status: lead.booking_status,
                  webinar_id: lead.webinar_id,
                  closed_at: lead.closed_at,
                  attended_at: lead.attended_at,
                },
              ] as unknown as T[])
            : [],
          rowCount: lead ? 1 : 0,
        };
      }

      // Faithful simulation of the guarded PostgreSQL UPDATE leads l predicate
      if (/UPDATE leads l\s+SET booking_status = CASE/i.test(text)) {
        const attendanceIso = params[0] === null ? null : String(params[0]);
        const leadId = Number(params[1]);
        const regId = Number(params[2]);
        const webinarId = String(params[3]);
        const evalNowMs = Date.parse(String(params[4]));

        const lead = leads.find((l) => l.id === leadId);
        if (!lead) return { rows: [], rowCount: 0 };
        if (!['lead', 'booked', 'attended'].includes(lead.booking_status)) {
          return { rows: [], rowCount: 0 };
        }
        if (lead.closed_at !== null || lead.booking_cancelled_at !== null) {
          return { rows: [], rowCount: 0 };
        }

        const ownReg = regs.find(
          (r) =>
            r.id === regId &&
            r.webinar_id === webinarId &&
            r.lead_id === lead.id &&
            r.status !== 'cancelled' &&
            r.cancelled_at === null
        );
        if (!ownReg) return { rows: [], rowCount: 0 };

        const hasActiveCalRow = calBookings.some(
          (cb) => cb.lead_id === lead.id && cb.status === 'active'
        );
        if (hasActiveCalRow) return { rows: [], rowCount: 0 };

        const ownsCurrentWebinar =
          lead.webinar_id === webinarId && lead.appointment_start_at === null;
        const ownsUnbookedCleanLead =
          lead.webinar_id === null &&
          lead.booking_status === 'lead' &&
          lead.appointment_start_at === null &&
          !(lead.cal_booking_uid || '').trim() &&
          !(lead.booked_at || '').trim() &&
          !regs.some((wrOther) => {
            if (wrOther.lead_id !== lead.id) return false;
            if (wrOther.webinar_id === webinarId) return false;
            if (wrOther.status !== 'confirmed' && wrOther.status !== 'pending_schedule') return false;
            if (wrOther.cancelled_at !== null) return false;
            const otherStartFuture =
              wrOther.webinar_start_utc !== null &&
              Date.parse(wrOther.webinar_start_utc) > evalNowMs;
            const otherCreatedNewer =
              wrOther.id !== regId && Date.parse(wrOther.created_at) > Date.parse(ownReg.created_at);
            return otherStartFuture || otherCreatedNewer;
          });

        if (!ownsCurrentWebinar && !ownsUnbookedCleanLead) {
          return { rows: [], rowCount: 0 };
        }

        if (lead.booking_status === 'lead' || lead.booking_status === 'booked') {
          lead.booking_status = 'attended';
        }
        if (attendanceIso !== null && lead.attended_at === null) {
          lead.attended_at = attendanceIso;
        }
        return { rows: [{ id: lead.id }] as unknown as T[], rowCount: 1 };
      }

      // Faithful simulation of updateLeadLastMeaningfulInteraction
      if (/UPDATE leads\s+SET last_meaningful_interaction_at = GREATEST/i.test(text)) {
        const leadId = Number(params[0]);
        const eventIso = String(params[1]);
        const eventMs = Date.parse(eventIso);
        const lead = leads.find((l) => l.id === leadId);
        if (!lead) return { rows: [], rowCount: 0 };
        const existingMs = lead.last_meaningful_interaction_at
          ? Date.parse(lead.last_meaningful_interaction_at)
          : NaN;
        if (!Number.isFinite(existingMs) || eventMs > existingMs) {
          lead.last_meaningful_interaction_at = new Date(eventMs).toISOString();
          return {
            rows: [{ last_meaningful_interaction_at: lead.last_meaningful_interaction_at }] as unknown as T[],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT id FROM leads WHERE id = \$1 LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ id: lead.id }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return {
    runner,
    webhookEvents,
    leads,
    regs,
    calBookings,
    jobs,
    lockCalls,
    forUpdateLeadIds,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    withTransactionFn: async <T>(fn: (client: PoolClient) => Promise<T>) =>
      fn(runner as unknown as PoolClient),
  };
}

function makeLead(overrides: Partial<MockLead> & { id: number }): MockLead {
  return {
    name: `Lead ${overrides.id}`,
    phone: `98765432${String(overrides.id).padStart(2, '0')}`,
    email: `lead${overrides.id}@example.com`,
    booking_status: 'booked',
    webinar_id: 'occ-web-a',
    cal_booking_uid: null,
    appointment_start_at: null,
    booked_at: '2026-12-01T08:00:00.000Z',
    booking_cancelled_at: null,
    attended_at: null,
    closed_at: null,
    last_meaningful_interaction_at: null,
    ...overrides,
  };
}

function makeReg(overrides: Partial<MockReg> & { id: number; webinar_id: string }): MockReg {
  return {
    lead_id: 1,
    webinar_start_utc: '2026-12-10T13:30:00.000Z',
    email: 'lead1@example.com',
    phone: '9876543201',
    status: 'confirmed',
    cancelled_at: null,
    attended: false,
    watch_duration_seconds: 0,
    created_at: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<WhatsAppOutboundJobRow> & { id: number }): WhatsAppOutboundJobRow {
  return {
    job_key: `crestline_reminder_booking:job:${overrides.id}`,
    channel: 'whatsapp',
    recipient_role: 'lead',
    workflow: 'crestline_reminder_booking',
    lead_id: 1,
    webinar_registration_id: null,
    downline_id: null,
    phone_key: '9876543201',
    destination_phone: '9876543201',
    recipient_name: 'Lead 1',
    payload: { variables: {} },
    status: 'pending',
    provider: null,
    provider_message_id: null,
    attempts: 0,
    max_attempts: 5,
    next_attempt_at: '2027-01-05T03:30:00.000Z',
    locked_at: null,
    last_http_status: null,
    last_error_code: null,
    last_error_message: null,
    accepted_at: null,
    reconciled_at: null,
    created_at: '2026-12-20T08:00:00.000Z',
    updated_at: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

async function sendSignedWebhook(
  handler: ReturnType<typeof createWebinarWebhookHandler>,
  payload: Record<string, unknown>,
  secret: string,
  extraHeaders: Record<string, string> = {}
) {
  const body = Buffer.from(JSON.stringify(payload));
  const res = createMockRes();
  await handler(
    {
      body,
      headers: {
        'x-webinar-signature': signRawBody(body, secret),
        ...extraHeaders,
      },
    } as unknown as Request,
    res.res
  );
  return res;
}

describe('P2.4.4.5.2 — Targeted Webinar Attendance Safety Correction', () => {
  const SECRET = 'wgg_p24452_attendance_secret';
  const NOW_ISO = '2026-12-31T08:00:00.000Z';

  it('A & D: historical attendance for Webinar A records on its own registration without overwriting newer Webinar B booking', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      makeLead({
        id: 1,
        booking_status: 'booked',
        webinar_id: 'occ-web-b',
        attended_at: null,
        last_meaningful_interaction_at: '2026-12-22T10:00:00.000Z',
      })
    );
    db.regs.push(
      makeReg({
        id: 10,
        lead_id: 1,
        webinar_id: 'occ-web-a',
        webinar_start_utc: '2026-12-10T13:30:00.000Z',
        email: 'lead1@example.com',
        created_at: '2026-12-01T08:00:00.000Z',
      }),
      makeReg({
        id: 11,
        lead_id: 1,
        webinar_id: 'occ-web-b',
        webinar_start_utc: '2027-01-08T13:30:00.000Z',
        email: 'lead1@example.com',
        created_at: '2026-12-22T10:00:00.000Z',
      })
    );
    db.jobs.push(makeJob({ id: 100, lead_id: 1, webinar_registration_id: 11, status: 'pending' }));

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              {
                email: 'lead1@example.com',
                watchDurationSeconds: 1650,
                attendedAt: '2026-12-10T14:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-a-1' },
      SECRET
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().updatedRegistrations, 1);
    assert.equal(res.getBody().updatedLeads, 0);
    assert.equal(res.getBody().protectedOrHistoricalLeads, 1);
    // Webinar A registration records attendance faithfully
    assert.equal(db.regs[0].attended, true);
    assert.equal(db.regs[0].watch_duration_seconds, 1650);
    // Webinar B registration, lead booking ownership, timestamps, and reminders are untouched
    assert.equal(db.regs[1].attended, false);
    assert.equal(db.regs[1].watch_duration_seconds, 0);
    assert.equal(db.leads[0].booking_status, 'booked');
    assert.equal(db.leads[0].webinar_id, 'occ-web-b');
    assert.equal(db.leads[0].attended_at, null);
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-22T10:00:00.000Z');
    assert.equal(db.jobs[0].status, 'pending');
    assert.deepEqual(db.forUpdateLeadIds, [1]);
    assert.equal(db.webhookEvents[0].provider, WEBINAR_WEBHOOK_PROVIDER);
    assert.equal(db.webhookEvents[0].status, 'processed');
  });

  it('B: historical attendance cannot overwrite active Cal.id bookings (including webinar_id IS NULL and stale webinar_id)', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      // B1: Cal.id booking with webinar_id = NULL and active cal_id_bookings row
      makeLead({
        id: 21,
        email: 'cal1@example.com',
        phone: '9876543221',
        booking_status: 'booked',
        webinar_id: null,
        cal_booking_uid: 'cal-uid-21',
        appointment_start_at: '2027-01-10T10:00:00.000Z',
        last_meaningful_interaction_at: '2026-12-25T10:00:00.000Z',
      }),
      // B2: Legacy Cal.id booking with webinar_id = NULL and NO cal_id_bookings / NO appointment_start_at
      makeLead({
        id: 22,
        email: 'cal2@example.com',
        phone: '9876543222',
        booking_status: 'booked',
        webinar_id: null,
        cal_booking_uid: null,
        appointment_start_at: null,
        booked_at: '2026-12-26T10:00:00.000Z',
        last_meaningful_interaction_at: '2026-12-26T10:00:00.000Z',
      }),
      // B3: Lead booked Webinar A earlier, then booked Cal.id via C1 (webinar_id was NOT cleared!)
      makeLead({
        id: 23,
        email: 'cal3@example.com',
        phone: '9876543223',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        cal_booking_uid: 'cal-uid-23',
        appointment_start_at: '2027-01-12T10:00:00.000Z',
        last_meaningful_interaction_at: '2026-12-27T10:00:00.000Z',
      }),
      // B4: webinar_id = NULL, booking_status = 'lead', but newer active webinar B registration exists
      makeLead({
        id: 24,
        email: 'webb4@example.com',
        phone: '9876543224',
        booking_status: 'lead',
        webinar_id: null,
        cal_booking_uid: null,
        appointment_start_at: null,
        booked_at: null,
        last_meaningful_interaction_at: '2026-12-24T10:00:00.000Z',
      })
    );
    db.calBookings.push(
      { id: 1, booking_uid: 'cal-uid-21', lead_id: 21, status: 'active' },
      { id: 2, booking_uid: 'cal-uid-23', lead_id: 23, status: 'active' }
    );
    db.regs.push(
      makeReg({ id: 201, lead_id: 21, webinar_id: 'occ-web-a', email: 'cal1@example.com', phone: '9876543221' }),
      makeReg({ id: 202, lead_id: 22, webinar_id: 'occ-web-a', email: 'cal2@example.com', phone: '9876543222' }),
      makeReg({ id: 203, lead_id: 23, webinar_id: 'occ-web-a', email: 'cal3@example.com', phone: '9876543223' }),
      makeReg({
        id: 204,
        lead_id: 24,
        webinar_id: 'occ-web-a',
        email: 'webb4@example.com',
        phone: '9876543224',
        created_at: '2026-12-01T08:00:00.000Z',
      }),
      makeReg({
        id: 205,
        lead_id: 24,
        webinar_id: 'occ-web-b',
        email: 'webb4@example.com',
        phone: '9876543224',
        webinar_start_utc: '2027-01-15T13:30:00.000Z',
        created_at: '2026-12-24T10:00:00.000Z',
      })
    );

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'cal1@example.com', watchDurationSeconds: 900, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'cal2@example.com', watchDurationSeconds: 1000, attendedAt: '2026-12-10T14:05:00.000Z' },
              { email: 'cal3@example.com', watchDurationSeconds: 1100, attendedAt: '2026-12-10T14:10:00.000Z' },
              { email: 'webb4@example.com', watchDurationSeconds: 1200, attendedAt: '2026-12-10T14:15:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-b-1' },
      SECRET
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().updatedRegistrations, 4);
    assert.equal(res.getBody().updatedLeads, 0);
    assert.equal(res.getBody().protectedOrHistoricalLeads, 4);

    // Every historical Webinar A registration captured attendance
    assert.equal(db.regs[0].attended, true);
    assert.equal(db.regs[1].attended, true);
    assert.equal(db.regs[2].attended, true);
    assert.equal(db.regs[3].attended, true);
    // Webinar B registration untouched
    assert.equal(db.regs[4].attended, false);

    // None of the leads had booking_status or attended_at overwritten
    assert.equal(db.leads[0].booking_status, 'booked');
    assert.equal(db.leads[0].attended_at, null);
    assert.equal(db.leads[1].booking_status, 'booked');
    assert.equal(db.leads[1].attended_at, null);
    assert.equal(db.leads[2].booking_status, 'booked');
    assert.equal(db.leads[2].attended_at, null);
    assert.equal(db.leads[3].booking_status, 'lead');
    assert.equal(db.leads[3].attended_at, null);
  });

  it('C: historical attendance cannot downgrade a closed lead or overwrite its current booking-specific timestamps', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      makeLead({
        id: 31,
        email: 'closed1@example.com',
        phone: '9876543231',
        booking_status: 'closed',
        webinar_id: 'occ-web-a',
        attended_at: '2026-12-20T14:00:00.000Z',
        closed_at: '2026-12-23T11:00:00.000Z',
        last_meaningful_interaction_at: '2026-12-23T11:00:00.000Z',
      }),
      makeLead({
        id: 32,
        email: 'closed2@example.com',
        phone: '9876543232',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        attended_at: null,
        closed_at: '2026-12-24T09:00:00.000Z',
        last_meaningful_interaction_at: null,
      })
    );
    db.regs.push(
      makeReg({ id: 301, lead_id: 31, webinar_id: 'occ-web-a', email: 'closed1@example.com', phone: '9876543231' }),
      makeReg({ id: 302, lead_id: 32, webinar_id: 'occ-web-a', email: 'closed2@example.com', phone: '9876543232' })
    );

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'closed1@example.com', watchDurationSeconds: 2100, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'closed2@example.com', watchDurationSeconds: 1800, attendedAt: '2026-12-28T14:00:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-c-1' },
      SECRET
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().updatedRegistrations, 2);
    assert.equal(res.getBody().updatedLeads, 0);
    assert.equal(res.getBody().protectedOrHistoricalLeads, 2);
    assert.equal(db.regs[0].attended, true);
    assert.equal(db.regs[1].attended, true);
    // Closed leads remain completely untouched
    assert.equal(db.leads[0].booking_status, 'closed');
    assert.equal(db.leads[0].attended_at, '2026-12-20T14:00:00.000Z');
    assert.equal(db.leads[0].closed_at, '2026-12-23T11:00:00.000Z');
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-23T11:00:00.000Z');
    assert.equal(db.leads[1].booking_status, 'booked');
    assert.equal(db.leads[1].attended_at, null);
    assert.equal(db.leads[1].closed_at, '2026-12-24T09:00:00.000Z');
    assert.equal(db.leads[1].last_meaningful_interaction_at, null);
  });

  it('E: missing, invalid, or ambiguous attendance timestamps preserve verified attendance without fabricating dates or extending retention', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    const badInputs: Array<{ id: number; email: string; attendedAt?: unknown }> = [
      { id: 41, email: 'missing@example.com' },
      { id: 42, email: 'empty@example.com', attendedAt: '   ' },
      { id: 43, email: 'malformed@example.com', attendedAt: 'not-a-timestamp' },
      { id: 44, email: 'overflow@example.com', attendedAt: '2026-02-31T10:00:00.000Z' },
      { id: 45, email: 'ambiguous@example.com', attendedAt: '2026-12-10T14:00:00' },
      { id: 46, email: 'future@example.com', attendedAt: '2027-06-01T14:00:00.000Z' },
      { id: 47, email: 'past@example.com', attendedAt: '2018-01-01T00:00:00.000Z' },
    ];

    for (const item of badInputs) {
      db.leads.push(
        makeLead({
          id: item.id,
          email: item.email,
          phone: `98765432${item.id}`,
          booking_status: 'booked',
          webinar_id: 'occ-web-a',
          attended_at: null,
          last_meaningful_interaction_at: '2026-12-01T08:00:00.000Z',
        })
      );
      db.regs.push(
        makeReg({
          id: 400 + item.id,
          lead_id: item.id,
          webinar_id: 'occ-web-a',
          webinar_start_utc: '2026-12-10T13:30:00.000Z',
          email: item.email,
          phone: `98765432${item.id}`,
        })
      );
    }

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: badInputs.map((item) => ({
              email: item.email,
              watchDurationSeconds: 1500,
              ...(item.attendedAt !== undefined ? { attendedAt: item.attendedAt } : {}),
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      {
        event: 'webinar.attendance.ready',
        webinarId: 'occ-web-a',
        eventId: 'ev-e-1',
        occurredAt: NOW_ISO,
        dateTime: '2026-12-10T13:30:00.000Z',
      },
      SECRET,
      { 'x-webinar-timestamp': String(Math.floor(Date.parse(NOW_ISO) / 1000)) }
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().updatedRegistrations, badInputs.length);
    assert.equal(res.getBody().updatedLeads, badInputs.length);

    for (let i = 0; i < badInputs.length; i += 1) {
      assert.equal(db.regs[i].attended, true);
      assert.equal(db.regs[i].watch_duration_seconds, 1500);
      assert.equal(db.leads[i].booking_status, 'attended');
      // Never fabricated from now, receipt time, occurredAt, header timestamp, or webinar_start_utc!
      assert.equal(db.leads[i].attended_at, null);
      assert.equal(db.leads[i].last_meaningful_interaction_at, '2026-12-01T08:00:00.000Z');
    }
  });

  it('F: valid historical attendance timestamps (including IST offset) apply accurately and monotonically', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      // Advances from NULL to historical attendance time (NOT now)
      makeLead({
        id: 51,
        email: 'mono1@example.com',
        phone: '9876543251',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        attended_at: null,
        last_meaningful_interaction_at: null,
      }),
      // Older historical attendance does NOT move newer interaction backwards
      makeLead({
        id: 52,
        email: 'mono2@example.com',
        phone: '9876543252',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        attended_at: '2026-12-10T13:55:00.000Z',
        last_meaningful_interaction_at: '2026-12-20T10:00:00.000Z',
      }),
      // Advances from older interaction to IST-normalized UTC historical attendance time
      makeLead({
        id: 53,
        email: 'mono3@example.com',
        phone: '9876543253',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        attended_at: null,
        last_meaningful_interaction_at: '2026-12-05T10:00:00.000Z',
      })
    );
    db.regs.push(
      makeReg({ id: 501, lead_id: 51, webinar_id: 'occ-web-a', email: 'mono1@example.com', phone: '9876543251' }),
      makeReg({ id: 502, lead_id: 52, webinar_id: 'occ-web-a', email: 'mono2@example.com', phone: '9876543252' }),
      makeReg({ id: 503, lead_id: 53, webinar_id: 'occ-web-a', email: 'mono3@example.com', phone: '9876543253' })
    );

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'mono1@example.com', watchDurationSeconds: 1800, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'mono2@example.com', watchDurationSeconds: 1800, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'mono3@example.com', watchDurationSeconds: 1800, attended: true, attendee: { joined_at: '2026-12-10T19:30:00+05:30' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-f-1' },
      SECRET
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(db.leads[0].attended_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[1].attended_at, '2026-12-10T13:55:00.000Z');
    assert.equal(db.leads[1].last_meaningful_interaction_at, '2026-12-20T10:00:00.000Z');
    assert.equal(db.leads[2].attended_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[2].last_meaningful_interaction_at, '2026-12-10T14:00:00.000Z');
  });

  it('G: repeated or retried attendance processing (same and distinct event IDs) is idempotent and cannot extend retention', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      makeLead({
        id: 61,
        email: 'repeat@example.com',
        phone: '9876543261',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        attended_at: null,
        last_meaningful_interaction_at: '2026-12-01T08:00:00.000Z',
      })
    );
    db.regs.push(
      makeReg({ id: 601, lead_id: 61, webinar_id: 'occ-web-a', email: 'repeat@example.com', phone: '9876543261' })
    );

    let fetchCount = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () => {
        fetchCount += 1;
        // Second fetch returns lower duration & missing attendedAt to simulate noisy retry
        return new Response(
          JSON.stringify({
            attendees: [
              fetchCount === 1
                ? { email: 'repeat@example.com', watchDurationSeconds: 2400, attendedAt: '2026-12-10T14:00:00.000Z' }
                : { email: 'repeat@example.com', watchDurationSeconds: 600 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });

    // 1. Initial processing
    const r1 = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-g-1' },
      SECRET
    );
    assert.equal(r1.getStatus(), 200);
    assert.equal(db.regs[0].watch_duration_seconds, 2400);
    assert.equal(db.leads[0].attended_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-10T14:00:00.000Z');

    // 2. Exact duplicate delivery -> deduplicated at durable webhook_events boundary
    const r2 = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-g-1' },
      SECRET
    );
    assert.equal(r2.getStatus(), 200);
    assert.equal(r2.getBody().deduplicated, true);
    assert.equal(fetchCount, 1);

    // 3. Advance clock 5 days, send distinct eventId with missing timestamp & lower watchDuration
    db.setNowMs(Date.parse('2027-01-05T08:00:00.000Z'));
    const r3 = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-g-2' },
      SECRET
    );
    assert.equal(r3.getStatus(), 200);
    assert.equal(fetchCount, 2);
    assert.equal(db.regs[0].watch_duration_seconds, 2400);
    assert.equal(db.leads[0].attended_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-10T14:00:00.000Z');
  });

  it('H: legitimate attendance for the current webinar works, including after a previously cancelled Cal.id booking and clean lead row', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      // Lead cancelled an earlier Cal.id meeting, then booked & attended Webinar A
      makeLead({
        id: 71,
        email: 'curr1@example.com',
        phone: '9876543271',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        cal_booking_uid: 'old-cancelled-cal-71',
        appointment_start_at: null,
        booking_cancelled_at: null,
        attended_at: null,
        last_meaningful_interaction_at: '2026-12-08T10:00:00.000Z',
      }),
      // Clean unbooked lead row with webinar_id = NULL and zero other bookings
      makeLead({
        id: 72,
        email: 'curr2@example.com',
        phone: '9876543272',
        booking_status: 'lead',
        webinar_id: null,
        cal_booking_uid: null,
        appointment_start_at: null,
        booked_at: null,
        booking_cancelled_at: null,
        attended_at: null,
        last_meaningful_interaction_at: '2026-12-01T10:00:00.000Z',
      })
    );
    db.calBookings.push({ id: 7, booking_uid: 'old-cancelled-cal-71', lead_id: 71, status: 'cancelled' });
    db.regs.push(
      makeReg({ id: 701, lead_id: 71, webinar_id: 'occ-web-a', email: 'curr1@example.com', phone: '9876543271' }),
      makeReg({ id: 702, lead_id: 72, webinar_id: 'occ-web-a', email: 'curr2@example.com', phone: '9876543272' })
    );

    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'curr1@example.com', watchDurationSeconds: 2700, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'curr2@example.com', watchDurationSeconds: 2000, attendedAt: '2026-12-10T14:02:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    const res = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-h-1' },
      SECRET
    );

    assert.equal(res.getStatus(), 200);
    assert.equal(res.getBody().updatedRegistrations, 2);
    assert.equal(res.getBody().updatedLeads, 2);
    assert.equal(res.getBody().protectedOrHistoricalLeads, 0);
    assert.equal(db.leads[0].booking_status, 'attended');
    assert.equal(db.leads[0].attended_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[0].last_meaningful_interaction_at, '2026-12-10T14:00:00.000Z');
    assert.equal(db.leads[1].booking_status, 'attended');
    assert.equal(db.leads[1].attended_at, '2026-12-10T14:02:00.000Z');
    assert.equal(db.leads[1].last_meaningful_interaction_at, '2026-12-10T14:02:00.000Z');
  });

  it('I & J: HOLD_MODE=true isolates lifecycle events, sends zero notifications on attendance, and leaves unrelated leads/registrations untouched', async () => {
    const db = createAttendanceSafetyMockDb(NOW_ISO);
    db.leads.push(
      makeLead({
        id: 81,
        email: 'target@example.com',
        phone: '9876543281',
        booking_status: 'booked',
        webinar_id: 'occ-web-b',
      }),
      makeLead({
        id: 82,
        email: 'unrelated@example.com',
        phone: '9876543282',
        booking_status: 'booked',
        webinar_id: 'occ-web-a',
        last_meaningful_interaction_at: '2026-12-01T08:00:00.000Z',
      })
    );
    db.regs.push(
      makeReg({ id: 801, lead_id: 81, webinar_id: 'occ-web-a', email: 'target@example.com', phone: '9876543281' }),
      makeReg({ id: 802, lead_id: 82, webinar_id: 'occ-web-a', email: 'unrelated@example.com', phone: '9876543282' }),
      makeReg({ id: 803, lead_id: null, webinar_id: 'occ-web-a', email: 'guest@example.com', phone: '9876543283' }),
      makeReg({ id: 804, lead_id: 81, webinar_id: 'occ-web-b', email: 'target@example.com', phone: '9876543281' })
    );
    db.jobs.push(
      makeJob({ id: 850, lead_id: 81, webinar_registration_id: 804, status: 'pending' }),
      makeJob({ id: 851, lead_id: 82, webinar_registration_id: 802, status: 'pending' })
    );

    let cancelCalls = 0;
    let rescheduleCalls = 0;
    const handler = createWebinarWebhookHandler({
      getWebhookSecret: () => SECRET,
      isProduction: () => true,
      queryFn: db.runner.query.bind(db.runner) as never,
      withTransactionFn: db.withTransactionFn,
      getToken: () => 'wg_test_token',
      getNowMs: db.getNowMs,
      getEnv: () => ({ WEBINAR_GG_WEBHOOK_HOLD_MODE: 'true' }),
      cancelWebinar: async () => {
        cancelCalls += 1;
        return { cancelledJobs: 0, skipped: false };
      },
      rescheduleWebinar: async () => {
        rescheduleCalls += 1;
        return { skipped: false, cancelledJobs: 0, scheduledJobs: 0, leadConfirmed: false, dlConfirmed: false };
      },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            attendees: [
              { email: 'target@example.com', watchDurationSeconds: 1200, attendedAt: '2026-12-10T14:00:00.000Z' },
              { email: 'guest@example.com', watchDurationSeconds: 600, attendedAt: '2026-12-10T14:05:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });

    // Attendance runs safely in HOLD_MODE
    const attRes = await sendSignedWebhook(
      handler,
      { event: 'webinar.attendance.ready', webinarId: 'occ-web-a', eventId: 'ev-ij-att' },
      SECRET
    );
    assert.equal(attRes.getStatus(), 200);
    assert.equal(attRes.getBody().updatedRegistrations, 2);
    assert.equal(attRes.getBody().updatedLeads, 0);
    assert.equal(attRes.getBody().protectedOrHistoricalLeads, 1);

    // Matching regs recorded (including unlinked guest reg); unrelated reg & lead untouched
    assert.equal(db.regs[0].attended, true);
    assert.equal(db.regs[1].attended, false);
    assert.equal(db.regs[2].attended, true);
    assert.equal(db.regs[2].watch_duration_seconds, 600);
    assert.equal(db.regs[3].attended, false);
    assert.equal(db.leads[0].booking_status, 'booked');
    assert.equal(db.leads[0].webinar_id, 'occ-web-b');
    assert.equal(db.leads[1].booking_status, 'booked');
    assert.equal(db.leads[1].attended_at, null);
    assert.equal(db.leads[1].last_meaningful_interaction_at, '2026-12-01T08:00:00.000Z');
    // Zero outbound notifications created or cancelled
    assert.equal(db.jobs.length, 2);
    assert.equal(db.jobs[0].status, 'pending');
    assert.equal(db.jobs[1].status, 'pending');

    // Lifecycle events remain isolated during HOLD_MODE=true
    const cancelRes = await sendSignedWebhook(
      handler,
      { event: 'webinar.cancelled', webinarId: 'occ-web-b', eventId: 'ev-ij-cancel' },
      SECRET
    );
    assert.equal(cancelRes.getStatus(), 200);
    assert.equal(cancelRes.getBody().isolated, true);
    assert.equal(cancelRes.getBody().reasonCode, 'BACKLOG_HOLD_MODE_ACTIVE');

    const reschedRes = await sendSignedWebhook(
      handler,
      {
        event: 'webinar.rescheduled',
        webinarId: 'occ-web-b',
        eventId: 'ev-ij-resched',
        dateTime: '2027-01-20T13:30:00.000Z',
      },
      SECRET
    );
    assert.equal(reschedRes.getStatus(), 200);
    assert.equal(reschedRes.getBody().isolated, true);
    assert.equal(reschedRes.getBody().reasonCode, 'BACKLOG_HOLD_MODE_ACTIVE');
    assert.equal(cancelCalls, 0);
    assert.equal(rescheduleCalls, 0);
  });
});
