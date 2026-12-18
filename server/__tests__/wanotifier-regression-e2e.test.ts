import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  collectWebhookRecords,
  safeHttpUrl,
  webhookText,
} from '../aisensyWebhook.ts';
import {
  extractBearerToken,
  issueAdminToken,
  requireAdminAuth,
  verifyAdminPassword,
  verifyAdminToken,
} from '../auth.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import {
  type AssignmentMode,
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  type MatchedLeadBookingRow,
  normalizePhoneKey,
  type QueryRunner,
  recordLeadConsentAtCapture,
  resolveLeadBookingRouting,
  upsertWhatsAppReferral,
  claimDurableWebhookEvent,
  updateDurableWebhookEventStatus,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';
import {
  enqueueAndDispatchWhatsAppJob,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../whatsappJobs.ts';

interface RegLead extends MatchedLeadBookingRow {
  created_at: string;
  booking_status: 'lead' | 'booked';
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  webinar_id: string | null;
  booked_at: string | null;
  dropoff_nudge_sent: boolean;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  whatsapp_opt_out_at: string | null;
  whatsapp_suppressed: boolean;
}

interface RegWebinar {
  id: number;
  lead_id: number | null;
  session_id: string;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string;
  webinar_url: string;
  email: string;
  phone: string;
  full_name: string;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
}

function createRegressionDb(initialNowMs = Date.parse('2026-12-18T10:00:00.000Z')) {
  let nowMs = initialNowMs;
  let nextLeadId = 1;
  let nextWebinarId = 1;
  let nextJobId = 1;
  let nextEventId = 1;
  let nextLogId = 1;

  const downlines: DownlineRecord[] = [
    {
      id: 1,
      slot_number: 1,
      sponsor_code: 'DL01',
      member_id: '910000847301',
      member_name: 'Rajiv Sponsor',
      whatsapp_phone: '919900000001',
      city: 'Delhi',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: new Date(initialNowMs).toISOString(),
    },
    {
      id: 2,
      slot_number: 2,
      sponsor_code: 'DL02',
      member_id: '910000847302',
      member_name: 'Mumbai Partner',
      whatsapp_phone: '919900000002',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: new Date(initialNowMs).toISOString(),
    },
  ];
  const appMeta = new Map<string, string>([['assignment_mode', 'city_match']]);
  const referrals = new Map<string, string>();
  const consents = new Map<string, { opt_in_status: boolean | null; suppressed: boolean }>();
  const leads: RegLead[] = [];
  const webinarRegs: RegWebinar[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const webhookEvents: Array<{ id: number; provider: string; delivery_id: string; status: string }> = [];

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        referrals.set(String(params[0]), String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT ref_id FROM whatsapp_referrals/i.test(text)) {
        const refId = referrals.get(String(params[0]));
        return { rows: refId ? ([{ ref_id: refId }] as unknown as T[]) : [], rowCount: refId ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines[\s\S]*upper\(sponsor_code\) = \$1/i.test(text)) {
        const code = String(params[0]).toUpperCase();
        const match = downlines.find((d) => d.is_active && (d.sponsor_code.toUpperCase() === code || d.member_id.toUpperCase() === code));
        return { rows: match ? ([{ ...match }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const match = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: match ? ([{ ...match }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/SELECT \* FROM downlines WHERE is_active = TRUE ORDER BY slot_number ASC/i.test(text)) {
        return { rows: downlines.filter((d) => d.is_active) as unknown as T[], rowCount: 2 };
      }
      if (/SELECT value FROM app_meta WHERE key = 'assignment_mode'/i.test(text)) {
        return { rows: [{ value: appMeta.get('assignment_mode') || 'round_robin' }] as unknown as T[], rowCount: 1 };
      }
      if (/SELECT value FROM app_meta WHERE key = 'last_assigned_slot'/i.test(text)) {
        const val = appMeta.get('last_assigned_slot');
        return { rows: val ? ([{ value: val }] as unknown as T[]) : [], rowCount: val ? 1 : 0 };
      }
      if (/INSERT INTO app_meta/i.test(text)) {
        if (/last_assigned_slot/i.test(text)) appMeta.set('last_assigned_slot', String(params[0]));
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE downlines SET leads_assigned_count/i.test(text)) {
        const d = downlines.find((item) => item.id === Number(params[1]));
        if (d) d.leads_assigned_count += 1;
        return { rows: [], rowCount: d ? 1 : 0 };
      }

      if (/^SELECT[^]*?FROM whatsapp_consents\s+WHERE/i.test(text.trim())) {
        const row = consents.get(String(params[0]));
        return { rows: row ? ([{ ...row, opt_out_at: null }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }
      if (/^SELECT[^]*?FROM whatsapp_opt_outs\s+WHERE/i.test(text.trim())) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT whatsapp_opt_out_at[\s\S]*FROM leads/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        const phoneKey = String(params[0]);
        const isTrue = /VALUES \(\$1, \$2, TRUE/i.test(text);
        const isFalse = /VALUES \(\$1, \$2, FALSE/i.test(text);
        consents.set(phoneKey, {
          opt_in_status: isTrue ? true : isFalse ? false : null,
          suppressed: false,
        });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO funnel_sessions|INSERT INTO telemetry_events/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO leads/i.test(text)) {
        const id = nextLeadId++;
        const lead: RegLead = {
          id,
          session_id: String(params[0]),
          name: String(params[1]),
          age: Number(params[2]),
          sex: String(params[4]),
          location: String(params[5]),
          phone: String(params[7]),
          email: (params[8] as string | null) ?? null,
          ref_id: String(params[9]),
          sponsor_id: (params[10] as string | null) ?? null,
          referral_phone: (params[11] as string | null) ?? null,
          assigned_downline_id: (params[12] as number | null) ?? null,
          assignment_source: (params[14] as string | null) ?? null,
          downline_counted: 0,
          utm_source: String(params[15]),
          utm_campaign: String(params[16]),
          utm_content: String(params[17]),
          created_at: String(params[18]),
          booking_status: 'lead',
          cal_booking_uid: null,
          appointment_start_at: null,
          appointment_join_url: null,
          webinar_id: null,
          booked_at: null,
          dropoff_nudge_sent: false,
          reminder_24h_sent: false,
          reminder_1h_sent: false,
          whatsapp_opt_in: params[19] as boolean | null,
          whatsapp_opt_out: Boolean(params[24]),
          whatsapp_opt_out_at: params[25] as string | null,
          whatsapp_suppressed: Boolean(params[26]),
        };
        leads.push(lead);
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }
      if (/INSERT INTO webinar_registrations/i.test(text)) {
        const id = nextWebinarId++;
        webinarRegs.push({
          id,
          lead_id: params[0] as number | null,
          session_id: String(params[1] || ''),
          webinar_id: String(params[2]),
          webinar_title: String(params[3]),
          webinar_start_utc: String(params[4]),
          webinar_url: String(params[5]),
          email: String(params[6]),
          phone: String(params[7]),
          full_name: String(params[8]),
          reminder_24h_sent: false,
          reminder_1h_sent: false,
        });
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId] = params as [string, string];
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row = { id: nextEventId++, provider, delivery_id: deliveryId, status: 'processing' };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }
      if (/SELECT status FROM webhook_events/i.test(text)) {
        const found = webhookEvents.find(
          (e) => e.provider === String(params[0]) && e.delivery_id === String(params[1])
        );
        return { rows: found ? ([{ status: found.status }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE webhook_events/i.test(text)) {
        const row = webhookEvents.find((e) => e.id === Number(params[0]));
        if (row) row.status = String(params[1]);
        return { rows: [], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        const [jobKey, workflow, leadId, regId, phoneKey, destPhone, recName, payloadJson, maxAttempts] =
          params as [string, WhatsAppOutboundJobRow['workflow'], number | null, number | null, string, string, string, string, number];
        const existing = jobs.find((j) => j.job_key === jobKey);
        if (existing) return { rows: [], rowCount: 0 };
        const nowIso = new Date(nowMs).toISOString();
        const created: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          workflow,
          lead_id: leadId,
          webinar_registration_id: regId,
          phone_key: phoneKey,
          destination_phone: destPhone,
          recipient_name: recName,
          payload: JSON.parse(payloadJson),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: maxAttempts,
          next_attempt_at: nowIso,
          locked_at: nowIso,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        jobs.push(created);
        return { rows: [{ ...created }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*status = 'processing'[\s\S]*INTERVAL '5 minutes'/i.test(text) ||
          /SELECT id, payload\s+FROM whatsapp_outbound_jobs\s+WHERE status = 'accepted'/i.test(text) ||
          /FROM whatsapp_outbound_jobs\s+WHERE status IN \('pending', 'failed_retryable'\)/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
        const found = jobs.find((j) => j.id === Number(params[0]));
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*provider_message_id = \$3/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1]);
          job.provider_message_id = (params[2] as string | null) ?? null;
          job.accepted_at = String(params[4]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'[\s\S]*reconciled_at/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider_message_id = (params[1] as string | null) ?? job.provider_message_id;
          job.reconciled_at = String(params[2]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'failed_retryable'[\s\S]*reconciled_at/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'failed_retryable';
          job.reconciled_at = String(params[1]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) job.status = params[1] as WhatsAppOutboundJobRow['status'];
        return { rows: [], rowCount: 1 };
      }

      if (/FROM leads\s+WHERE booking_status = 'lead'/i.test(text)) {
        const thirtyMinAgo = nowMs - 30 * 60 * 1000;
        const rows = leads.filter(
          (l) =>
            l.booking_status === 'lead' &&
            !l.dropoff_nudge_sent &&
            new Date(l.created_at).getTime() <= thirtyMinAgo &&
            l.whatsapp_opt_in === true &&
            !l.whatsapp_opt_out &&
            !l.whatsapp_suppressed
        );
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (/FROM leads\s+WHERE booking_status = 'booked'/i.test(text)) {
        const rows = leads.filter(
          (l) =>
            l.booking_status === 'booked' &&
            l.appointment_start_at &&
            new Date(l.appointment_start_at).getTime() > nowMs &&
            (!l.reminder_24h_sent || !l.reminder_1h_sent) &&
            l.whatsapp_opt_in === true &&
            !l.whatsapp_opt_out &&
            !l.whatsapp_suppressed
        );
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }
      if (/FROM webinar_registrations wr/i.test(text)) {
        const rows = webinarRegs.filter((wr) => {
          if (new Date(wr.webinar_start_utc).getTime() <= nowMs) return false;
          if (wr.reminder_24h_sent && wr.reminder_1h_sent) return false;
          const lead = leads.find((l) => l.id === wr.lead_id);
          return Boolean(lead && lead.whatsapp_opt_in === true && !lead.whatsapp_opt_out);
        });
        return { rows: rows as unknown as T[], rowCount: rows.length };
      }

      if (/UPDATE leads SET dropoff_nudge_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.dropoff_nudge_sent);
        if (l) l.dropoff_nudge_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_24h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.reminder_24h_sent);
        if (l) l.reminder_24h_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads SET reminder_1h_sent = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]) && !item.reminder_1h_sent);
        if (l) l.reminder_1h_sent = true;
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_24h_sent = TRUE/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]) && !item.reminder_24h_sent);
        if (r) r.reminder_24h_sent = true;
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/UPDATE webinar_registrations SET reminder_1h_sent = TRUE/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]) && !item.reminder_1h_sent);
        if (r) r.reminder_1h_sent = true;
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/UPDATE whatsapp_message_logs/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in regression DB: ${text}`);
    },
  };

  return {
    runner,
    downlines,
    leads,
    webinarRegs,
    jobs,
    logs,
    referrals,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    nextLogId: () => nextLogId++,
  };
}

describe('WANotifier End-to-End Business & Admin Regression Suite', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  it('executes all 5 WANotifier business workflows across referral, Cal ID, Webinar.gg, drop-off nudge, and 24h/1h timing', async () => {
    const startMs = Date.parse('2026-12-18T10:00:00.000Z');
    const db = createRegressionDb(startMs);
    const webhookSecret = 'whsec_reg_e2e_123456';

    const wanotifierDispatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const whatsappSvc = createWhatsAppService({
      getEnv: () => ({
        WHATSAPP_PROVIDER: 'wanotifier',
        WANOTIFIER_PAYLOAD_MODE: 'custom',
        WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/funnel',
        WANOTIFIER_ALERT_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/alert',
        WANOTIFIER_BOOKING_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/booking',
        WANOTIFIER_NUDGE_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge',
        WANOTIFIER_REMINDER_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/reminder',
      }),
      maxAttempts: 1,
      checkConsent: async (phoneKey, requireExplicit) => {
        if (!requireExplicit) return { allowed: true, reasonCode: null, reasonMessage: null };
        const lead = db.leads.find((l) => normalizePhoneKey(l.phone) === phoneKey);
        if (!lead || lead.whatsapp_opt_in !== true || lead.whatsapp_opt_out || lead.whatsapp_suppressed) {
          return { allowed: false, reasonCode: 'MISSING_WHATSAPP_CONSENT', reasonMessage: 'Consent required' };
        }
        return { allowed: true, reasonCode: null, reasonMessage: null };
      },
      logAttempt: async (entry) => {
        const id = db.nextLogId();
        db.logs.push({ ...entry, id });
        return id;
      },
      fetchImpl: (async (input, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        wanotifierDispatches.push({ url: String(input), body });
        return new Response(JSON.stringify({ id: `wamid_e2e_${wanotifierDispatches.length}` }), {
          status: 200,
        });
      }) as typeof fetch,
    });

    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => webhookSecret,
          isProduction: () => false,
          getAppUrl: () => 'https://crestline-webinar-funnel.onrender.com',
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
          upsertWhatsAppReferral: (p, r) => upsertWhatsAppReferral(p, r, db.runner),
          findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
          sendWhatsAppNotification: (reqPayload) => whatsappSvc.sendNotification(reqPayload),
        })(req, res);
      }
    );
    app.use(express.json());
    app.post('/api/lead', (req, res) => {
      void createLeadCaptureHandler({
        findWhatsAppReferralByPhone: (p) => findWhatsAppReferralByPhone(p, db.runner),
        findMatchingSponsorDownline: (s, r) => findMatchingSponsorDownline(s, r, db.runner),
        recordConsent: (input, client) => recordLeadConsentAtCapture(input, client),
        withTransaction: async (fn) => fn(db.runner),
        dispatchJob: (input) =>
          enqueueAndDispatchWhatsAppJob(input, {
            runner: db.runner,
            sendWhatsAppNotification: (reqPayload) => whatsappSvc.sendNotification(reqPayload),
            getNowMs: db.getNowMs,
          }),
      })(req, res);
    });
    // Simulated Cal ID booking webhook route exercising server.ts logic with regression DB
    app.post('/api/webhooks/cal-id', async (req, res) => {
      const records = collectWebhookRecords(req.body);
      const phoneRaw = webhookText(records, ['phone', 'attendeePhone']);
      const lastTen = phoneRaw.replace(/\D/g, '').slice(-10);
      const matched = [...db.leads].reverse().find((l) => normalizePhoneKey(l.phone) === lastTen);
      assert.ok(matched);
      const startIso = webhookText(records, ['startTime']);
      const joinUrl = safeHttpUrl(webhookText(records, ['meetingUrl', 'joinUrl']), '');
      const bookingUid = webhookText(records, ['uid']);
      const nowIso = new Date(db.getNowMs()).toISOString();
      const routing = await resolveLeadBookingRouting(db.runner, matched, nowIso);
      matched.booking_status = 'booked';
      matched.cal_booking_uid = bookingUid;
      matched.appointment_start_at = startIso;
      matched.appointment_join_url = joinUrl;
      matched.assigned_downline_id = routing.finalDownlineId;
      matched.assignment_source = routing.finalSource;
      matched.booked_at = nowIso;

      if (matched.whatsapp_opt_in === true && !matched.whatsapp_opt_out && !matched.whatsapp_suppressed) {
        await enqueueAndDispatchWhatsAppJob(
          {
            jobKey: `booking_confirmed:lead:${matched.id}:cal:${bookingUid}`,
            workflow: 'booking_confirmed',
            destinationPhone: matched.phone,
            recipientName: matched.name,
            leadId: matched.id,
            variables: {
              recipientName: matched.name,
              sessionTimeLabel: '20 Dec 2026 at 7:00 PM IST',
              actionUrl: joinUrl,
            },
          },
          {
            runner: db.runner,
            sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
            getNowMs: db.getNowMs,
          }
        );
      }
      res.status(200).json({ ok: true });
    });

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert(addr && typeof addr === 'object');
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
    );
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Inbound WhatsApp message with referral code [Ref:910000847301]
    const inboundBody = JSON.stringify({
      event: 'message.received',
      data: {
        contact: { whatsapp_number: '+919800001111' },
        message: { message_id: 'wamid_e2e_ref', text: { body: 'Send link [Ref:910000847301]' } },
      },
    });
    const sig = crypto.createHmac('sha256', webhookSecret).update(inboundBody).digest('hex');
    const inboundRes = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'message.received',
        'X-Notifier-Delivery-Id': 'deliv-reg-1',
        'X-Notifier-Signature': sig,
      },
      body: inboundBody,
    });
    assert.equal(inboundRes.status, 200);
    assert.equal(wanotifierDispatches[0].body.workflow, 'funnel_link_reply');
    assert.equal(
      (wanotifierDispatches[0].body.variables as Record<string, string>).trackedUrl,
      'https://crestline-webinar-funnel.onrender.com/?phone=9800001111&ref=910000847301'
    );

    // 2. New lead + Downline Lead Alert via WANotifier (recovers referral even if form omits ref!)
    const sponsorLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_sponsor',
        full_name: 'Kiran Verma',
        age: 30,
        gender: 'Female',
        city: 'Delhi',
        whatsapp_phone: '9800001111',
        email: 'kiran@example.com',
        whatsapp_opt_in: true,
        ref: 'DIRECT',
      }),
    });
    assert.equal(sponsorLeadRes.status, 201);
    const sponsorLeadJson = (await sponsorLeadRes.json()) as Record<string, unknown>;
    assert.equal(sponsorLeadJson.ref, '910000847301');
    assert.equal(sponsorLeadJson.assignment_source, 'sponsor_lock');
    for (let i = 0; i < 40 && !wanotifierDispatches.some((d) => d.body.workflow === 'downline_lead_alert'); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(wanotifierDispatches.some((d) => d.body.workflow === 'downline_lead_alert'));
    const alertCall = wanotifierDispatches.find((d) => d.body.workflow === 'downline_lead_alert')!;
    assert.equal((alertCall.body.recipient as Record<string, string>).phone, '919900000001');

    // Direct lead without referral -> Mumbai city_match fallback upon booking, AND will also test drop-off nudge timing!
    const directLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_direct',
        full_name: 'Amit Nair',
        age: 32,
        gender: 'Male',
        city: 'Mumbai',
        whatsapp_phone: '9800002222',
        email: 'amit@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(directLeadRes.status, 201);
    db.leads[1].created_at = new Date(startMs).toISOString();

    // 3. Cal ID booking confirmation for Direct Mumbai lead (30h ahead -> outside 24h window initially)
    const calJoinUrl = 'https://cal.id/rajivmehta/bizopp-meeting?booking=cal_uid_reg_1';
    const calStartIso = new Date(startMs + 30 * 60 * 60 * 1000).toISOString();
    const calRes = await fetch(`${baseUrl}/api/webhooks/cal-id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uid: 'cal_uid_reg_1',
        attendeeName: 'Amit Nair',
        phone: '9800002222',
        startTime: calStartIso,
        meetingUrl: calJoinUrl,
      }),
    });
    assert.equal(calRes.status, 200);
    assert.equal(db.leads[1].booking_status, 'booked');
    assert.equal(db.leads[1].assigned_downline_id, 2); // Mumbai city_match fallback
    assert.equal(db.leads[1].assignment_source, 'city_match');
    const calConfirmCall = wanotifierDispatches.find((d) => d.body.workflow === 'booking_confirmed')!;
    assert.equal((calConfirmCall.body.variables as Record<string, string>).actionUrl, calJoinUrl);

    // 4. Webinar.gg registration persistence & confirmation via WANotifier
    const webinarJoinUrl = 'https://webinar.gg/join/reg-token-999';
    const webinarStartIso = new Date(startMs + 30 * 60 * 60 * 1000).toISOString();
    db.leads[0].booking_status = 'booked';
    db.leads[0].webinar_id = 'web_occ_999';
    await db.runner.query(
      `INSERT INTO webinar_registrations (
        lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url, email, phone, full_name
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [db.leads[0].id, db.leads[0].session_id, 'web_occ_999', 'Live Webinar', webinarStartIso, webinarJoinUrl, 'kiran@example.com', db.leads[0].phone, db.leads[0].name]
    );
    await enqueueAndDispatchWhatsAppJob(
      {
        jobKey: `booking_confirmed:lead:${db.leads[0].id}:webinar:web_occ_999`,
        workflow: 'booking_confirmed',
        destinationPhone: db.leads[0].phone,
        recipientName: db.leads[0].name,
        leadId: db.leads[0].id,
        variables: {
          recipientName: db.leads[0].name,
          sessionTimeLabel: '19 Dec 2026 at 4:00 PM IST',
          actionUrl: webinarJoinUrl,
        },
      },
      { runner: db.runner, sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p), getNowMs: db.getNowMs }
    );
    const webinarConfirmCall = wanotifierDispatches[wanotifierDispatches.length - 1];
    assert.equal(webinarConfirmCall.body.workflow, 'booking_confirmed');
    assert.equal((webinarConfirmCall.body.variables as Record<string, string>).actionUrl, webinarJoinUrl);

    // 5. Video drop-off nudge boundary timing: convert Lead 3 to unbooked lead created at T+0
    const nudgeLeadRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_reg_nudge',
        full_name: 'Nudge Prospect',
        age: 27,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9800003333',
        email: 'nudge@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(nudgeLeadRes.status, 201);
    db.leads[2].created_at = new Date(startMs).toISOString();

    // At T+20m (<30m) and sessions 29h40m ahead (>24h): ZERO nudges and ZERO reminders!
    db.setNowMs(startMs + 20 * 60 * 1000);
    const earlyCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(earlyCron.nudges, 0);
    assert.equal(earlyCron.reminders, 0);

    // At T+31m (>=30m): drop-off nudge fires; sessions still >24h -> 0 reminders
    db.setNowMs(startMs + 31 * 60 * 1000);
    const nudgeCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(nudgeCron.nudges, 1);
    assert.equal(nudgeCron.reminders, 0);
    assert.equal(db.leads[2].dropoff_nudge_sent, true);

    // 6. 24-hour reminder window (T+10h -> 20h ahead <= 24h) for BOTH Cal ID and Webinar.gg
    db.setNowMs(startMs + 10 * 60 * 60 * 1000);
    const rem24Cron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(rem24Cron.reminders, 2);
    assert.equal(db.leads[1].reminder_24h_sent, true);
    assert.equal(db.webinarRegs[0].reminder_24h_sent, true);
    const rem24Calls = wanotifierDispatches.slice(-2);
    assert.ok(rem24Calls.some((c) => (c.body.variables as Record<string, string>).joinUrl === calJoinUrl));
    assert.ok(rem24Calls.some((c) => (c.body.variables as Record<string, string>).joinUrl === webinarJoinUrl));

    // 7. 1-hour reminder window (T+29h15m -> 45m ahead <= 1h) for BOTH Cal ID and Webinar.gg
    db.setNowMs(startMs + 29 * 60 * 60 * 1000 + 15 * 60 * 1000);
    const rem1Cron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(rem1Cron.reminders, 2);
    assert.equal(db.leads[1].reminder_1h_sent, true);
    assert.equal(db.webinarRegs[0].reminder_1h_sent, true);

    // Past/expired session (T+31h -> -1h) triggers 0 reminders
    db.setNowMs(startMs + 31 * 60 * 60 * 1000);
    const expiredCron = await runWhatsAppCronCycle({
      runner: db.runner,
      sendWhatsAppNotification: (p) => whatsappSvc.sendNotification(p),
      getNowMs: db.getNowMs,
    });
    assert.equal(expiredCron.reminders, 0);
  });

  it('verifies existing admin auth tokens, requireAdminAuth middleware, and outbox reconciliation', async () => {
    const prevPass = process.env.ADMIN_PASSCODE;
    process.env.ADMIN_PASSCODE = 'crestline-admin-pass-2026';
    try {
      assert.equal(await verifyAdminPassword('wrong-pass'), false);
      assert.equal(await verifyAdminPassword('crestline-admin-pass-2026'), true);

      const token = issueAdminToken();
      assert.equal(verifyAdminToken(token), true);
      assert.equal(verifyAdminToken(`${token}tampered`), false);
      assert.equal(verifyAdminToken(undefined), false);

      const app = express();
      app.use(express.json());
      app.get('/api/admin/ping', requireAdminAuth, (req, res) => {
        res.json({ ok: true, hasToken: Boolean(extractBearerToken(req)) });
      });

      const srv = http.createServer(app);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address();
      assert(addr && typeof addr === 'object');
      serversToClose.push(
        () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
      );
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const unauth = await fetch(`${baseUrl}/api/admin/ping`);
      assert.equal(unauth.status, 401);

      const authed = await fetch(`${baseUrl}/api/admin/ping`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authed.status, 200);
      assert.deepEqual(await authed.json(), { ok: true, hasToken: true });

      // Admin outbox timeout reconciliation test
      const db = createRegressionDb();
      db.jobs.push({
        id: 77,
        job_key: 'video_dropoff_nudge:lead:77',
        workflow: 'video_dropoff_nudge',
        lead_id: 77,
        webinar_registration_id: null,
        phone_key: '9800007777',
        destination_phone: '9800007777',
        recipient_name: 'Timeout Lead',
        payload: { variables: { leadName: 'Timeout Lead' } },
        status: 'uncertain_timeout',
        provider: 'wanotifier',
        provider_message_id: null,
        attempts: 1,
        max_attempts: 5,
        next_attempt_at: new Date().toISOString(),
        locked_at: null,
        last_http_status: null,
        last_error_code: 'REQUEST_TIMEOUT',
        last_error_message: 'Timeout',
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const requeued = await reconcileOutboundWhatsAppJob(77, 'requeue_retry', {}, db.runner);
      assert.equal(requeued.found, true);
      assert.equal(requeued.status, 'failed_retryable');
    } finally {
      if (prevPass === undefined) delete process.env.ADMIN_PASSCODE;
      else process.env.ADMIN_PASSCODE = prevPass;
    }
  });
});
