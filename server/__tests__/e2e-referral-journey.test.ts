import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import { readUrlContext } from '../../src/lib/funnel.ts';
import {
  type AssignmentMode,
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  type MatchedLeadBookingRow,
  type QueryRunner,
  resolveLeadBookingRouting,
  upsertWhatsAppReferral,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import type { TelegramSendRequest } from '../notificationJobs.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';

interface LeadTableRow extends MatchedLeadBookingRow {
  age_bracket: string;
  city_tier: string;
  downline_slot: number | null;
  booking_status: string;
  booked_at: string | null;
  created_at: string;
}

interface InMemoryDb {
  downlines: DownlineRecord[];
  whatsappReferrals: Map<
    string,
    { phone_key: string; raw_phone: string; ref_id: string; created_at: string; updated_at: string }
  >;
  funnelSessions: Map<string, { session_id: string; ref_id: string }>;
  leads: LeadTableRow[];
  telemetryEvents: Array<{ session_id: string; lead_id: number | null; event_type: string }>;
  appMeta: Map<string, string>;
  runner: QueryRunner;
}

function createInMemoryDb(initialDownlines: DownlineRecord[]): InMemoryDb {
  const downlines = initialDownlines.map((d) => ({ ...d }));
  const whatsappReferrals = new Map<
    string,
    { phone_key: string; raw_phone: string; ref_id: string; created_at: string; updated_at: string }
  >();
  const funnelSessions = new Map<string, { session_id: string; ref_id: string }>();
  const leads: LeadTableRow[] = [];
  const telemetryEvents: Array<{ session_id: string; lead_id: number | null; event_type: string }> =
    [];
  const appMeta = new Map<string, string>([['assignment_mode', 'round_robin']]);

  const runner: QueryRunner = {
    async query<T>(text: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
      if (/INSERT INTO whatsapp_referrals/i.test(text)) {
        const [phoneKey, rawPhone, refId, now] = params as [string, string, string, string];
        const existing = whatsappReferrals.get(phoneKey);
        if (existing) {
          whatsappReferrals.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone,
            ref_id: refId !== 'DIRECT' ? refId : existing.ref_id,
            created_at: existing.created_at,
            updated_at: now,
          });
        } else {
          whatsappReferrals.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone,
            ref_id: refId,
            created_at: now,
            updated_at: now,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT ref_id FROM whatsapp_referrals WHERE phone_key = \$1/i.test(text)) {
        const [phoneKey] = params as [string];
        const existing = whatsappReferrals.get(phoneKey);
        return existing
          ? { rows: [{ ref_id: existing.ref_id } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/SELECT \* FROM downlines[\s\S]*upper\(sponsor_code\) = \$1/i.test(text)) {
        const [code] = params as [string];
        const match = downlines.find(
          (d) =>
            d.is_active &&
            (d.sponsor_code.toUpperCase() === code ||
              (d.member_id !== '' && d.member_id.toUpperCase() === code))
        );
        return match
          ? { rows: [{ ...match } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/SELECT \* FROM downlines[\s\S]*whatsapp_phone <> ''/i.test(text)) {
        const [lastTen] = params as [string];
        const match = downlines.find(
          (d) =>
            d.is_active &&
            d.whatsapp_phone !== '' &&
            d.whatsapp_phone.replace(/\D/g, '').endsWith(lastTen)
        );
        return match
          ? { rows: [{ ...match } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const [id] = params as [number];
        const match = downlines.find((d) => d.id === id && d.is_active);
        return match
          ? { rows: [{ ...match } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/SELECT \* FROM downlines WHERE is_active = TRUE ORDER BY slot_number ASC/i.test(text)) {
        const active = downlines
          .filter((d) => d.is_active)
          .sort((a, b) => a.slot_number - b.slot_number)
          .map((d) => ({ ...d }) as unknown as T);
        return { rows: active, rowCount: active.length };
      }

      if (/SELECT value FROM app_meta WHERE key = 'assignment_mode'/i.test(text)) {
        const value = appMeta.get('assignment_mode');
        return value
          ? { rows: [{ value } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/SELECT value FROM app_meta WHERE key = 'last_assigned_slot'/i.test(text)) {
        const value = appMeta.get('last_assigned_slot');
        return value
          ? { rows: [{ value } as unknown as T], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO app_meta/i.test(text)) {
        if (/VALUES \('last_assigned_slot', \$1\)/i.test(text)) {
          appMeta.set('last_assigned_slot', String(params[0]));
        } else {
          appMeta.set(String(params[0]), String(params[1]));
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE downlines SET leads_assigned_count = leads_assigned_count \+ 1/i.test(text)) {
        const [now, id] = params as [string, number];
        const target = downlines.find((d) => d.id === id);
        if (target) {
          target.leads_assigned_count += 1;
          target.updated_at = now;
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (/INSERT INTO funnel_sessions/i.test(text)) {
        const [sessionId, , , , refId] = params as [string, string, string, string, string];
        const existing = funnelSessions.get(sessionId);
        if (!existing) {
          funnelSessions.set(sessionId, { session_id: sessionId, ref_id: refId });
        } else if (existing.ref_id === 'DIRECT' && refId !== 'DIRECT') {
          existing.ref_id = refId;
        }
        return { rows: [], rowCount: 1 };
      }

      if (/SET LOCAL lock_timeout|pg_advisory_xact_lock/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text) || /active_bookings/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO leads/i.test(text)) {
        const [
          sessionId,
          name,
          age,
          ageBracket,
          sex,
          location,
          cityTier,
          phone,
          email,
          refId,
          sponsorId,
          referralPhone,
          assignedDownlineId,
          downlineSlot,
          assignmentSource,
          utmSource,
          utmCampaign,
          utmContent,
          createdAt,
        ] = params as [
          string,
          string,
          number,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          string | null,
          string | null,
          number | null,
          number | null,
          string | null,
          string,
          string,
          string,
          string,
        ];
        const id = leads.length + 1;
        leads.push({
          id,
          session_id: sessionId,
          name,
          age,
          age_bracket: ageBracket,
          sex,
          location,
          city_tier: cityTier,
          phone,
          email,
          ref_id: refId,
          sponsor_id: sponsorId,
          referral_phone: referralPhone,
          assigned_downline_id: assignedDownlineId,
          downline_slot: downlineSlot,
          assignment_source: assignmentSource,
          downline_counted: 0,
          utm_source: utmSource,
          utm_campaign: utmCampaign,
          utm_content: utmContent,
          booking_status: 'lead',
          booked_at: null,
          created_at: createdAt,
        });
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO telemetry_events/i.test(text)) {
        const [sessionId, leadId] = params as [string, number | null];
        const exists = telemetryEvents.some(
          (e) => e.session_id === sessionId && e.event_type === 'form_submit'
        );
        if (!exists) {
          telemetryEvents.push({ session_id: sessionId, lead_id: leadId, event_type: 'form_submit' });
        }
        return { rows: [], rowCount: 1 };
      }

      if (
        /FROM whatsapp_consents/i.test(text) ||
        /FROM whatsapp_opt_outs/i.test(text) ||
        /SELECT whatsapp_opt_out_at[\s\S]*FROM leads/i.test(text) ||
        /INSERT INTO whatsapp_consents/i.test(text)
      ) {
        return { rows: [], rowCount: 0 };
      }

      throw new Error(`Unexpected SQL in in-memory DB: ${text}`);
    },
  };

  return {
    downlines,
    whatsappReferrals,
    funnelSessions,
    leads,
    telemetryEvents,
    appMeta,
    runner,
  };
}

async function startE2EServer(db: InMemoryDb, webhookSecret: string) {
  const app = express();

  const telegramCalls: TelegramSendRequest[] = [];
  const whatsappSvc = createWhatsAppService({
    getEnv: () => ({
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      WANOTIFIER_API_KEY: 'wn_e2e_ref_api_key',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
    }),
    checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
    checkOptOut: async () => false,
    logAttempt: async () => 1,
    maxAttempts: 1,
  });

  const webhookEvents = new Map<string, number>();
  const webhookHandler = createWaNotifierWebhookHandler({
    getWebhookSecret: () => webhookSecret,
    getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
    claimEvent: async (input) => {
      const key = `${input.provider}:${input.deliveryId}`;
      if (webhookEvents.has(key)) {
        return { claimed: false as const, existingStatus: 'completed' };
      }
      const id = webhookEvents.size + 1;
      webhookEvents.set(key, id);
      return { claimed: true as const, id };
    },
    claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'mock' }),
    acquireDispatchFence: async () => true,
    updateEventStatus: async () => true,
    upsertWhatsAppReferral: (rawPhone, rawRefId) =>
      upsertWhatsAppReferral(rawPhone, rawRefId, db.runner),
    findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, db.runner),
    sendWhatsAppNotification: (req) => whatsappSvc.sendNotification(req),
    getAppUrl: () => process.env.APP_URL,
  });

  const leadCaptureHandler = createLeadCaptureHandler({
    findWhatsAppReferralByPhone: (rawPhone) => findWhatsAppReferralByPhone(rawPhone, db.runner),
    findMatchingSponsorDownline: (sponsorId, referralPhone) =>
      findMatchingSponsorDownline(sponsorId, referralPhone, db.runner),
    withTransaction: async (fn) => fn(db.runner),
    dispatchJob: async (input) => {
      if (input.channel === 'telegram' || input.workflow === 'downline_lead_alert') {
        telegramCalls.push({
          workflow: input.workflow,
          downlineId: input.downlineId ?? null,
          recipientName: input.recipientName || '',
          variables: input.variables as Record<string, unknown>,
          leadId: input.leadId ?? null,
          jobKey: input.jobKey,
        });
        return {
          claimed: true,
          finalStatus: 'accepted',
          result: {
            ok: true,
            accepted: true,
            deliveryConfirmed: false,
            reconciliationRequired: false,
            state: 'accepted',
            retryable: false,
            provider: 'telegram',
            workflow: input.workflow,
            recipientPhone: null,
            httpStatus: 200,
            providerMessageId: 'tg_mock_1',
            providerResponse: null,
            errorCategory: null,
            errorCode: null,
            errorMessage: null,
            attempts: 1,
          },
        };
      }
      throw new Error(`Unexpected dispatch channel: ${String(input.channel)}`);
    },
  });

  app.post('/api/webhooks/wanotifier', express.raw({ type: '*/*', limit: '1mb' }), (req, res, next) => {
    Promise.resolve(webhookHandler(req, res)).catch(next);
  });
  app.use(express.json({ limit: '1mb' }));
  app.post(['/api/lead', '/api/leads'], (req, res, next) => {
    Promise.resolve(leadCaptureHandler(req, res)).catch(next);
  });
  app.use(
    (
      err: Error & { status?: number; type?: string },
      _req: Request,
      res: Response,
      _next: NextFunction
    ) => {
      if (err instanceof SyntaxError && (err.type === 'entity.parse.failed' || err.status === 400)) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
      res.status(500).json({ error: err.message });
    }
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === 'object');

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    telegramCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('End-to-end WANotifier referral journey, Telegram DL alert & sponsor-lock survival', () => {
  const originalFetch = globalThis.fetch;
  const originalAppUrl = process.env.APP_URL;

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  });

  it('simulates full steps 1-11 and proves sponsor_lock survives campaign fallback routing', async () => {
    const webhookSecret = 'whsec_e2e_referral_test_123';
    const db = createInMemoryDb([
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
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 2,
        slot_number: 2,
        sponsor_code: 'DL02',
        member_id: '910000847302',
        member_name: 'Mumbai Fallback',
        whatsapp_phone: '919900000002',
        city: 'Mumbai',
        is_active: true,
        leads_assigned_count: 0,
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const outboundWaNotifierCalls: Array<{
      url: string;
      workflow: string;
      phone: string;
      variables: Record<string, unknown>;
    }> = [];

    delete process.env.APP_URL;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}')) as {
        workflow?: string;
        recipient?: { whatsapp_number?: string; phone?: string };
        message?: { text?: { body?: string; preview_url?: boolean } };
        variables?: Record<string, unknown>;
      };
      outboundWaNotifierCalls.push({
        url: String(input),
        workflow: payload.workflow || 'funnel_link_reply',
        phone: payload.recipient?.whatsapp_number || payload.recipient?.phone || '',
        variables: payload.variables || {
          body: payload.message?.text?.body || '',
          previewUrl: payload.message?.text?.preview_url,
        },
      });
      return new Response(JSON.stringify({ error: false, id: `wamid_wn_${outboundWaNotifierCalls.length}` }), {
        status: 200,
      });
    }) as typeof fetch;

    const srv = await startE2EServer(db, webhookSecret);
    const signBody = (raw: string) =>
      crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex');

    try {
      // Step 1: Sponsor generates WhatsApp referral link (matching PartnerGenerator.tsx)
      const prefilledMessage = 'Hi! I want to register for the free live training webinar. [Ref:910000847301]';
      const waMeUrl = `https://wa.me/919999900000?text=${encodeURIComponent(prefilledMessage)}`;
      const decodedText = new URL(waMeUrl).searchParams.get('text') || '';
      assert.equal(decodedText, prefilledMessage);

      // Steps 2-8: Prospect sends WhatsApp message; WANotifier invokes signed /api/webhooks/wanotifier
      const firstBody = JSON.stringify({
        event: 'message.received',
        data: {
          contact: { whatsapp_number: '+91 9876543210' },
          message: {
            message_id: 'wamid.e2e.001',
            created_datetime: new Date(Date.now() - 60_000).toISOString(),
            text: { body: decodedText },
          },
        },
      });
      const webhookRes = await originalFetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-e2e-001',
          'X-Notifier-Signature': signBody(firstBody),
        },
        body: firstBody,
      });
      assert.equal(webhookRes.status, 200);
      const webhookBody = (await webhookRes.json()) as { ok: boolean; ref: string; templateSent: boolean };
      assert.equal(webhookBody.ok, true);
      assert.equal(webhookBody.ref, '910000847301');
      assert.equal(webhookBody.templateSent, true);

      // Step 6 check: PostgreSQL whatsapp_referrals persisted normalized key + raw phone + ref
      const storedMapping = db.whatsappReferrals.get('9876543210');
      assert.ok(storedMapping);
      assert.equal(storedMapping.phone_key, '9876543210');
      assert.equal(storedMapping.raw_phone, '+91 9876543210');
      assert.equal(storedMapping.ref_id, '910000847301');

      // Steps 7-8 check: Outbound WANotifier Messaging API session reply contains tracked landing page URL
      assert.equal(outboundWaNotifierCalls.length, 1);
      assert.equal(
        outboundWaNotifierCalls[0].url,
        'https://app.wanotifier.com/api/v1/messages?key=wn_e2e_ref_api_key'
      );
      assert.equal(outboundWaNotifierCalls[0].workflow, 'funnel_link_reply');
      assert.equal(outboundWaNotifierCalls[0].phone, '+919876543210');
      assert.equal(outboundWaNotifierCalls[0].variables.previewUrl, false);
      const replyBody = String(outboundWaNotifierCalls[0].variables.body || '');
      const trackedLandingUrl =
        'https://crestline-webinar-funnel.onrender.com/?phone=9876543210&ref=910000847301';
      assert.ok(replyBody.includes(trackedLandingUrl));
      assert.ok(replyBody.endsWith('Thanks,\nRajiv Mehta'));

      // Duplicate inbound message must NOT trigger another outbound template or corrupt DB
      const dupRes = await originalFetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-e2e-001',
          'X-Notifier-Signature': signBody(firstBody),
        },
        body: firstBody,
      });
      assert.equal(dupRes.status, 200);
      assert.equal(((await dupRes.json()) as { duplicate?: boolean }).duplicate, true);
      assert.equal(outboundWaNotifierCalls.length, 1);

      // Follow-up message with missing referral code preserves 910000847301
      const followUpBody = JSON.stringify({
        event: 'message.received',
        data: {
          contact: { whatsapp_number: '919876543210' },
          message: {
            message_id: 'wamid.e2e.002',
            created_datetime: new Date(Date.now() - 30_000).toISOString(),
            text: { body: 'Please send the link again' },
          },
        },
      });
      const missingRefFollowUp = await originalFetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-e2e-002',
          'X-Notifier-Signature': signBody(followUpBody),
        },
        body: followUpBody,
      });
      assert.equal(missingRefFollowUp.status, 200);
      assert.equal(((await missingRefFollowUp.json()) as { ref: string }).ref, '910000847301');
      assert.equal(db.whatsappReferrals.get('9876543210')?.ref_id, '910000847301');
      assert.equal(outboundWaNotifierCalls.length, 2);
      assert.ok(String(outboundWaNotifierCalls[1].variables.body || '').includes(trackedLandingUrl));

      // Step 9: Prospect opens tracked landing page URL; frontend readUrlContext parses phone & ref
      const urlCtx = readUrlContext(new URL(trackedLandingUrl).search);
      assert.equal(urlCtx.phone, '9876543210');
      assert.equal(urlCtx.ref, '910000847301');
      assert.equal(urlCtx.sponsor_id, '910000847301');

      // Step 10: Prospect completes lead registration form (Mumbai city matches DL02 in city_match!)
      const leadRes = await originalFetch(`${srv.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_e2e_001',
          full_name: 'Rohan Sharma',
          age: 29,
          gender: 'Male',
          city: 'Mumbai',
          whatsapp_phone: urlCtx.phone,
          email: 'rohan@example.com',
          sponsor_id: urlCtx.sponsor_id,
          ref: urlCtx.ref,
          utm_source: urlCtx.utm_source,
          utm_campaign: urlCtx.utm_campaign,
          utm_content: urlCtx.utm_content,
        }),
      });
      assert.equal(leadRes.status, 201);
      const leadBody = (await leadRes.json()) as {
        ok: boolean;
        lead_id: number;
        ref: string;
        sponsor_id: string | null;
        assigned_downline_id: number | null;
        assigned_sponsor_code: string | null;
        assignment_source: string | null;
      };
      assert.equal(leadBody.ok, true);
      assert.equal(leadBody.ref, '910000847301');
      assert.equal(leadBody.sponsor_id, '910000847301');
      assert.equal(leadBody.assigned_downline_id, 1);
      assert.equal(leadBody.assigned_sponsor_code, 'DL01');
      assert.equal(leadBody.assignment_source, 'sponsor_lock');

      // Verify DL alert was dispatched to Telegram with downlineId: 1 (not WhatsApp)
      for (let i = 0; i < 40 && srv.telegramCalls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(srv.telegramCalls.length, 1);
      assert.equal(srv.telegramCalls[0].workflow, 'downline_lead_alert');
      assert.equal(srv.telegramCalls[0].downlineId, 1);
      assert.equal(outboundWaNotifierCalls.some((c) => c.workflow === 'downline_lead_alert'), false);

      // Step 11: Verify persisted leads table row has sponsor attribution
      const savedLead = db.leads.find((l) => l.id === leadBody.lead_id);
      assert.ok(savedLead);
      assert.equal(savedLead.ref_id, '910000847301');
      assert.equal(savedLead.sponsor_id, '910000847301');
      assert.equal(savedLead.assigned_downline_id, 1);
      assert.equal(savedLead.downline_slot, 1);
      assert.equal(savedLead.assignment_source, 'sponsor_lock');

      // Verify sponsor_lock survives booking routing across ALL campaign fallback modes
      for (const mode of ['round_robin', 'city_match', 'post_webinar_hold'] as AssignmentMode[]) {
        db.appMeta.set('assignment_mode', mode);
        const routing = await resolveLeadBookingRouting(
          db.runner,
          savedLead,
          '2026-12-16T10:30:00.000Z'
        );
        assert.equal(routing.routingPriority, 'priority_1_sponsor_lock');
        assert.equal(routing.finalDownlineId, 1);
        assert.equal(routing.finalSlotNumber, 1);
        assert.equal(routing.finalSource, 'sponsor_lock');
      }
      // Mumbai fallback downline (id=2) must never steal the lead
      assert.equal(db.downlines[1].leads_assigned_count, 0);

      // Recovery path: Prospect opens '/' without ?ref= (or empty sponsor_id) and enters '+91 9876543210'
      const recoveredLeadRes = await originalFetch(`${srv.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_e2e_recovered',
          full_name: 'Rohan Sharma',
          age: 29,
          gender: 'Male',
          city: 'Mumbai',
          whatsapp_phone: '+91 9876543210',
          email: 'rohan.recovered@example.com',
          sponsor_id: '',
          ref: 'DIRECT',
        }),
      });
      assert.equal(recoveredLeadRes.status, 201);
      const recoveredBody = (await recoveredLeadRes.json()) as {
        ref: string;
        sponsor_id: string | null;
        assigned_downline_id: number | null;
        assignment_source: string | null;
      };
      assert.equal(recoveredBody.ref, '910000847301');
      assert.equal(recoveredBody.sponsor_id, '910000847301');
      assert.equal(recoveredBody.assigned_downline_id, 1);
      assert.equal(recoveredBody.assignment_source, 'sponsor_lock');

      // Empty sponsor_id with valid ref in body must NOT drop ref
      const refFallbackRes = await originalFetch(`${srv.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_e2e_empty_sponsor_id',
          full_name: 'Priya Nair',
          age: 27,
          gender: 'Female',
          city: 'Mumbai',
          whatsapp_phone: '9855555555',
          email: 'priya@example.com',
          sponsor_id: '',
          ref: '910000847301',
        }),
      });
      assert.equal(refFallbackRes.status, 201);
      const refFallbackBody = (await refFallbackRes.json()) as {
        ref: string;
        assigned_downline_id: number | null;
        assignment_source: string | null;
      };
      assert.equal(refFallbackBody.ref, '910000847301');
      assert.equal(refFallbackBody.assigned_downline_id, 1);
      assert.equal(refFallbackBody.assignment_source, 'sponsor_lock');

      // Brand-new prospect with missing referral code routes as DIRECT and falls back on booking
      const directWebhookBody = JSON.stringify({
        event: 'message.received',
        phone: '+91 9844444444',
        message: 'Hi, tell me about the webinar',
        message_id: 'wamid.e2e.direct',
      });
      const directWebhookRes = await originalFetch(`${srv.baseUrl}/api/webhooks/wanotifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Notifier-Event': 'message.received',
          'X-Notifier-Delivery-Id': 'deliv-e2e-direct',
          'X-Notifier-Signature': signBody(directWebhookBody),
        },
        body: directWebhookBody,
      });
      assert.equal(directWebhookRes.status, 200);
      assert.equal(((await directWebhookRes.json()) as { ref: string }).ref, 'DIRECT');
      assert.equal(db.whatsappReferrals.has('9844444444'), false);

      const directLeadRes = await originalFetch(`${srv.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_e2e_direct',
          full_name: 'Karan Mehta',
          age: 31,
          gender: 'Male',
          city: 'Mumbai',
          whatsapp_phone: '9844444444',
          email: 'karan@example.com',
          sponsor_id: null,
          ref: 'DIRECT',
        }),
      });
      assert.equal(directLeadRes.status, 201);
      const directLeadBody = (await directLeadRes.json()) as {
        lead_id: number;
        ref: string;
        assigned_downline_id: number | null;
        assignment_source: string | null;
      };
      assert.equal(directLeadBody.ref, 'DIRECT');
      assert.equal(directLeadBody.assigned_downline_id, null);
      assert.equal(directLeadBody.assignment_source, null);

      db.appMeta.set('assignment_mode', 'city_match');
      const directLeadRow = db.leads.find((l) => l.id === directLeadBody.lead_id)!;
      const directRouting = await resolveLeadBookingRouting(
        db.runner,
        directLeadRow,
        '2026-12-16T10:35:00.000Z'
      );
      assert.equal(directRouting.routingPriority, 'priority_2_campaign_fallback');
      assert.equal(directRouting.finalDownlineId, 2);
      assert.equal(directRouting.finalSource, 'city_match');
    } finally {
      await srv.close();
    }
  });
});
