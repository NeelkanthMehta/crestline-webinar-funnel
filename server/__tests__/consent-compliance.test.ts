import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  normalizeJsonConsentRecords,
  parseAiSensyConsentCsv,
  reconcileAiSensyConsents,
} from '../consentReconciliation.ts';
import {
  checkWhatsAppConsentAndSuppression,
  clearWhatsAppOptOut,
  normalizePhoneKey,
  type QueryRunner,
  recordLeadConsentAtCapture,
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  WHATSAPP_CONSENT_SOURCE,
  WHATSAPP_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION,
  type WebhookEventRow,
  claimDurableWebhookEvent,
  updateDurableWebhookEventStatus,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import { createWhatsAppService } from '../whatsapp.ts';

interface StoredConsent {
  phone_key: string;
  raw_phone: string;
  opt_in_status: boolean | null;
  consent_at: string | null;
  consent_source: string | null;
  consent_version: string | null;
  consent_text: string | null;
  opt_out_at: string | null;
  suppressed: boolean;
  suppression_reason: string | null;
  suppressed_at: string | null;
}

interface StoredLead {
  id: number;
  session_id: string;
  name: string;
  phone: string;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_in_at: string | null;
  whatsapp_consent_source: string | null;
  whatsapp_consent_version: string | null;
  whatsapp_consent_text: string | null;
  whatsapp_opt_out: boolean;
  whatsapp_opt_out_at: string | null;
  whatsapp_suppressed: boolean;
}

function createPhase6Db() {
  const consents = new Map<string, StoredConsent>();
  const optOuts = new Map<string, { is_opted_out: boolean; opted_out_at: string; resubscribed_at: string | null }>();
  const leads: StoredLead[] = [];
  const messageLogs: Array<Record<string, unknown>> = [];
  const webhookEvents: WebhookEventRow[] = [];
  let nextWebhookId = 1;

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      if (/SELECT phone_key, raw_phone, opt_in_status[\s\S]*FROM whatsapp_consents/i.test(text)) {
        const row = consents.get(String(params[0]));
        return { rows: row ? ([{ ...row }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }

      if (/SELECT opt_in_status, suppressed, opt_out_at[\s\S]*FROM whatsapp_consents/i.test(text) ||
          /SELECT opt_in_status, suppressed FROM whatsapp_consents/i.test(text) ||
          /SELECT suppressed, opt_in_status, opt_out_at[\s\S]*FROM whatsapp_consents/i.test(text)) {
        const row = consents.get(String(params[0]));
        return { rows: row ? ([{ ...row }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
      }

      if (/SELECT is_opted_out(?:, opted_out_at)?\s+FROM whatsapp_opt_outs/i.test(text)) {
        const row = optOuts.get(String(params[0]));
        if (!row) return { rows: [], rowCount: 0 };
        if (/AND is_opted_out = TRUE/i.test(text) && !row.is_opted_out) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ ...row }] as unknown as T[], rowCount: 1 };
      }

      if (/SELECT whatsapp_opt_out_at[\s\S]*FROM leads/i.test(text)) {
        const phoneKey = String(params[0]);
        const match = [...leads]
          .reverse()
          .find(
            (l) =>
              normalizePhoneKey(l.phone) === phoneKey &&
              (l.whatsapp_opt_out || l.whatsapp_suppressed)
          );
        return {
          rows: match ? ([{ whatsapp_opt_out_at: match.whatsapp_opt_out_at }] as unknown as T[]) : [],
          rowCount: match ? 1 : 0,
        };
      }

      if (/SELECT id\s+FROM leads[\s\S]*whatsapp_opt_out = TRUE/i.test(text)) {
        const phoneKey = String(params[0]);
        const match = leads.find(
          (l) =>
            normalizePhoneKey(l.phone) === phoneKey &&
            (l.whatsapp_opt_out || l.whatsapp_suppressed)
        );
        return { rows: match ? ([{ id: match.id }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }

      if (/SELECT whatsapp_opt_in, whatsapp_opt_out/i.test(text)) {
        const phoneKey = String(params[0]);
        const match = [...leads].reverse().find((l) => normalizePhoneKey(l.phone) === phoneKey);
        return {
          rows: match
            ? ([
                {
                  whatsapp_opt_in: match.whatsapp_opt_in,
                  whatsapp_opt_out: match.whatsapp_opt_out,
                  whatsapp_suppressed: match.whatsapp_suppressed,
                },
              ] as unknown as T[])
            : [],
          rowCount: match ? 1 : 0,
        };
      }

      if (/INSERT INTO whatsapp_opt_outs/i.test(text)) {
        const [phoneKey, , , , now] = params as [string, string, string, string, string];
        optOuts.set(phoneKey, { is_opted_out: true, opted_out_at: now, resubscribed_at: null });
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE whatsapp_opt_outs/i.test(text)) {
        const [now, phoneKey] = params as [string, string];
        const row = optOuts.get(phoneKey);
        if (row && row.is_opted_out) {
          row.is_opted_out = false;
          row.resubscribed_at = now;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO whatsapp_consents/i.test(text)) {
        const phoneKey = String(params[0]);
        const rawPhone = String(params[1] || phoneKey);
        const existing = consents.get(phoneKey);

        if (/VALUES \(\$1, \$2, FALSE, \$3::timestamptz, TRUE, \$4/i.test(text)) {
          const [, , now, reason] = params as [string, string, string, string];
          consents.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone || existing?.raw_phone || phoneKey,
            opt_in_status: false,
            consent_at: existing?.consent_at ?? null,
            consent_source: existing?.consent_source ?? null,
            consent_version: existing?.consent_version ?? null,
            consent_text: existing?.consent_text ?? null,
            opt_out_at: existing?.opt_out_at ?? now,
            suppressed: true,
            suppression_reason: reason,
            suppressed_at: existing?.suppressed_at ?? now,
          });
        } else if (/VALUES \(\$1, \$2, TRUE, \$3::timestamptz, 'inbound_whatsapp_start'/i.test(text)) {
          const now = String(params[2]);
          consents.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: existing?.raw_phone || rawPhone,
            opt_in_status: true,
            consent_at: now,
            consent_source: 'inbound_whatsapp_start',
            consent_version: 'whatsapp-keyword-start-v1',
            consent_text: 'Inbound WhatsApp START/RESTART keyword opt-in',
            opt_out_at: existing?.opt_out_at ?? null,
            suppressed: false,
            suppression_reason: null,
            suppressed_at: null,
          });
        } else if (/preserved_prior_opt_out/i.test(text)) {
          const priorOptOutAt = String(params[2]);
          consents.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone || existing?.raw_phone || phoneKey,
            opt_in_status: false,
            consent_at: existing?.consent_at ?? null,
            consent_source: existing?.consent_source ?? null,
            consent_version: existing?.consent_version ?? null,
            consent_text: existing?.consent_text ?? null,
            opt_out_at: existing?.opt_out_at ?? priorOptOutAt,
            suppressed: true,
            suppression_reason: existing?.suppression_reason ?? 'preserved_prior_opt_out',
            suppressed_at: existing?.suppressed_at ?? priorOptOutAt,
          });
        } else if (/VALUES \(\$1, \$2, TRUE, \$3::timestamptz, \$4, \$5, \$6, FALSE\)/i.test(text)) {
          const [, , now, source, version, consentText] = params as [
            string,
            string,
            string,
            string,
            string,
            string,
          ];
          const isPreserve = /COALESCE\(whatsapp_consents\.consent_at/i.test(text);
          consents.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone || existing?.raw_phone || phoneKey,
            opt_in_status: true,
            consent_at: isPreserve ? (existing?.consent_at ?? now) : now,
            consent_source: isPreserve ? (existing?.consent_source ?? source) : source,
            consent_version: isPreserve ? (existing?.consent_version ?? version) : version,
            consent_text: isPreserve ? (existing?.consent_text ?? consentText) : consentText,
            opt_out_at: existing?.opt_out_at ?? null,
            suppressed: false,
            suppression_reason: null,
            suppressed_at: null,
          });
        } else if (/VALUES \(\$1, \$2, FALSE, NULL, \$3, \$4, \$5, FALSE\)/i.test(text)) {
          const [, , source, version, consentText] = params as [
            string,
            string,
            string,
            string,
            string,
          ];
          consents.set(phoneKey, {
            phone_key: phoneKey,
            raw_phone: rawPhone || existing?.raw_phone || phoneKey,
            opt_in_status: false,
            consent_at: existing?.consent_at ?? null,
            consent_source: source,
            consent_version: version,
            consent_text: consentText,
            opt_out_at: existing?.opt_out_at ?? null,
            suppressed: false,
            suppression_reason: existing?.suppression_reason ?? null,
            suppressed_at: existing?.suppressed_at ?? null,
          });
        } else if (/VALUES \(\$1, \$2, NULL, \$3, FALSE\)/i.test(text)) {
          const source = String(params[2]);
          if (!existing) {
            consents.set(phoneKey, {
              phone_key: phoneKey,
              raw_phone: rawPhone,
              opt_in_status: null,
              consent_at: null,
              consent_source: source,
              consent_version: null,
              consent_text: null,
              opt_out_at: null,
              suppressed: false,
              suppression_reason: null,
              suppressed_at: null,
            });
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (/SET LOCAL lock_timeout|pg_advisory_xact_lock/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/active_bookings/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO funnel_sessions/i.test(text) || /INSERT INTO telemetry_events/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      if (/INSERT INTO leads/i.test(text)) {
        const id = leads.length + 1;
        leads.push({
          id,
          session_id: String(params[0]),
          name: String(params[1]),
          phone: String(params[7]),
          whatsapp_opt_in: params[19] as boolean | null,
          whatsapp_opt_in_at: params[20] as string | null,
          whatsapp_consent_source: params[21] as string | null,
          whatsapp_consent_version: params[22] as string | null,
          whatsapp_consent_text: params[23] as string | null,
          whatsapp_opt_out: Boolean(params[24]),
          whatsapp_opt_out_at: params[25] as string | null,
          whatsapp_suppressed: Boolean(params[26]),
        });
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }

      if (/UPDATE leads[\s\S]*SET whatsapp_opt_out = TRUE/i.test(text)) {
        const [now, phoneKey] = params as [string, string];
        for (const lead of leads) {
          if (normalizePhoneKey(lead.phone) === phoneKey) {
            lead.whatsapp_opt_out = true;
            lead.whatsapp_opt_out_at = lead.whatsapp_opt_out_at || now;
            lead.whatsapp_suppressed = true;
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE leads[\s\S]*SET whatsapp_opt_out = FALSE/i.test(text)) {
        const [phoneKey, now] = params as [string, string];
        for (const lead of leads) {
          if (normalizePhoneKey(lead.phone) === phoneKey && (lead.whatsapp_opt_out || lead.whatsapp_suppressed)) {
            lead.whatsapp_opt_out = false;
            lead.whatsapp_suppressed = false;
            lead.whatsapp_opt_in = true;
            lead.whatsapp_opt_in_at = lead.whatsapp_opt_in_at || now;
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE leads[\s\S]*SET whatsapp_opt_in = TRUE/i.test(text)) {
        const [phoneKey, consentAt, source, version, consentText] = params as [
          string,
          string,
          string,
          string,
          string,
        ];
        for (const lead of leads) {
          if (
            normalizePhoneKey(lead.phone) === phoneKey &&
            lead.whatsapp_opt_in === null &&
            !lead.whatsapp_opt_out &&
            !lead.whatsapp_suppressed
          ) {
            lead.whatsapp_opt_in = true;
            lead.whatsapp_opt_in_at = lead.whatsapp_opt_in_at || consentAt;
            lead.whatsapp_consent_source = lead.whatsapp_consent_source || source;
            lead.whatsapp_consent_version = lead.whatsapp_consent_version || version;
            lead.whatsapp_consent_text = lead.whatsapp_consent_text || consentText;
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (/UPDATE downlines/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/SELECT whatsapp_opt_in, COALESCE\(whatsapp_opt_out, FALSE\) AS whatsapp_opt_out\s+FROM downlines/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      if (/INSERT INTO whatsapp_message_logs/i.test(text)) {
        messageLogs.push({ params });
        return { rows: [{ id: messageLogs.length } as unknown as T], rowCount: 1 };
      }

      if (/INSERT INTO webhook_events/i.test(text)) {
        const [provider, deliveryId, eventType, phoneKey, refId] = params as [
          string,
          string,
          string,
          string | null,
          string | null,
        ];
        if (webhookEvents.some((w) => w.provider === provider && w.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const row: WebhookEventRow = {
          id: nextWebhookId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: null,
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date().toISOString(),
          processed_at: null,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      if (/UPDATE webhook_events/i.test(text)) {
        const [id, status] = params as [number, WebhookEventRow['status']];
        const row = webhookEvents.find((w) => w.id === id);
        if (row) row.status = status;
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected SQL in Phase 6 DB mock: ${text}`);
    },
  };

  return { consents, optOuts, leads, messageLogs, webhookEvents, runner };
}

function createProviderTestService(db: ReturnType<typeof createPhase6Db>) {
  const networkCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const service = createWhatsAppService({
    getEnv: () => ({
      WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
      WANOTIFIER_PAYLOAD_MODE: 'custom',
      WANOTIFIER_FUNNEL_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/funnel',
      WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/nudge-1',
      WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/booking-lead',
      WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://app.wanotifier.com/webhooks/rem-final',
    }),
    checkOptOut: async (phoneKey) => {
      const eligibility = await checkWhatsAppConsentAndSuppression(phoneKey, false, db.runner);
      return !eligibility.allowed && eligibility.reasonCode === 'RECIPIENT_OPTED_OUT';
    },
    checkConsent: async (phoneKey, requireExplicitConsent) =>
      checkWhatsAppConsentAndSuppression(phoneKey, requireExplicitConsent, db.runner, 'lead'),
    logAttempt: async (entry) => {
      db.messageLogs.push({ ...entry });
      return db.messageLogs.length;
    },
    fetchImpl: (async (input, init) => {
      networkCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ status: 'success', message_id: 'wamid.test.1' }), {
        status: 200,
      });
    }) as typeof fetch,
  });

  return { service, networkCalls };
}

function sign(raw: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

describe('Phase 6: WhatsApp consent & opt-out compliance', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    while (serversToClose.length > 0) {
      const close = serversToClose.pop();
      if (close) await close();
    }
  });

  async function startApp(db: ReturnType<typeof createPhase6Db>, webhookSecret = 'sec_phase6') {
    const app = express();
    app.post(
      '/api/webhooks/wanotifier',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req: Request, res: Response) => {
        void createWaNotifierWebhookHandler({
          getWebhookSecret: () => webhookSecret,
          isProduction: () => false,
          claimEvent: (input) => claimDurableWebhookEvent(input, db.runner),
          claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'mock' }),
          acquireDispatchFence: async () => true,
          updateEventStatus: (id, updates) => updateDurableWebhookEventStatus(id, updates, db.runner),
          recordOptOut: (rawPhone, source, reason) =>
            recordWhatsAppOptOut(rawPhone, source, reason, db.runner),
          clearOptOut: (rawPhone) => clearWhatsAppOptOut(rawPhone, db.runner),
          syncContactSubscription: (rawPhone, subStatus, eventType) =>
            syncProviderContactSubscription(rawPhone, subStatus, eventType, db.runner),
        })(req, res);
      }
    );
    app.use(express.json());
    app.post('/api/lead', (req, res) => {
      void createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        recordConsent: (input, client) => recordLeadConsentAtCapture(input, client),
        withTransaction: async (fn) => fn(db.runner),
      })(req, res);
    });

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert(addr && typeof addr === 'object');
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())))
    );
    return `http://127.0.0.1:${addr.port}`;
  }

  it('1 & 2. persists checked consent with metadata and allows unchecked leads without sending WhatsApp', async () => {
    const db = createPhase6Db();
    const baseUrl = await startApp(db);
    const { service, networkCalls } = createProviderTestService(db);

    // Checked consent
    const checkedRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_checked_1',
        full_name: 'Priya Nair',
        age: 29,
        gender: 'Female',
        city: 'Mumbai',
        whatsapp_phone: '9876543210',
        email: 'priya@example.com',
        whatsapp_opt_in: true,
        whatsapp_consent_source: WHATSAPP_CONSENT_SOURCE,
        whatsapp_consent_version: WHATSAPP_CONSENT_VERSION,
        whatsapp_consent_text: WHATSAPP_CONSENT_TEXT,
      }),
    });
    assert.equal(checkedRes.status, 201);
    const checkedJson = (await checkedRes.json()) as Record<string, unknown>;
    assert.equal(checkedJson.whatsapp_opt_in, true);
    assert.equal(checkedJson.whatsapp_suppressed, false);
    assert.equal(checkedJson.whatsapp_consent_version, WHATSAPP_CONSENT_VERSION);

    const consentRow = db.consents.get('9876543210');
    assert.ok(consentRow);
    assert.equal(consentRow.opt_in_status, true);
    assert.ok(consentRow.consent_at);
    assert.equal(consentRow.consent_source, WHATSAPP_CONSENT_SOURCE);
    assert.equal(consentRow.consent_version, WHATSAPP_CONSENT_VERSION);
    assert.equal(consentRow.consent_text, WHATSAPP_CONSENT_TEXT);
    assert.equal(consentRow.suppressed, false);

    // Unchecked consent -> form STILL succeeds (not mandatory), but automated sends are blocked!
    const uncheckedRes = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_unchecked_1',
        full_name: 'Rohan Desai',
        age: 31,
        gender: 'Male',
        city: 'Pune',
        whatsapp_phone: '9811112222',
        email: 'rohan@example.com',
        whatsapp_opt_in: false,
      }),
    });
    assert.equal(uncheckedRes.status, 201);
    const uncheckedJson = (await uncheckedRes.json()) as Record<string, unknown>;
    assert.equal(uncheckedJson.whatsapp_opt_in, false);
    assert.equal(uncheckedJson.whatsapp_opt_out, false);
    assert.equal(uncheckedJson.whatsapp_suppressed, false);

    // Consented user can receive automated booking confirmation / nudge / reminder
    const allowedBooking = await service.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9876543210',
      recipientName: 'Priya Nair',
      variables: {
        leadName: 'Priya Nair',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Personal 1-on-1 Call (Cal ID)',
        joinUrl: 'https://cal.id/rajiv/session',
      },
    });
    assert.equal(allowedBooking.accepted, true);
    assert.equal(networkCalls.length, 1);

    // Unchecked user is blocked from booking confirmation, dropoff nudge & session reminder
    const blockedRequests = [
      {
        workflow: 'crestline_booking_confirmation_lead' as const,
        destinationPhone: '9811112222',
        recipientName: 'Rohan Desai',
        variables: {
          leadName: 'Rohan Desai',
          eventDate: 'Fri, 18 Dec 2026',
          eventTime: '7:00 PM IST',
          venueOrMode: 'Personal 1-on-1 Call (Cal ID)',
          joinUrl: 'https://cal.id/rajiv/session',
        },
      },
      {
        workflow: 'crestline_nudge_01_gentle' as const,
        destinationPhone: '9811112222',
        recipientName: 'Rohan Desai',
        variables: {
          firstName: 'Rohan',
          resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9811112222',
        },
      },
      {
        workflow: 'crestline_reminder_final_lead' as const,
        destinationPhone: '9811112222',
        recipientName: 'Rohan Desai',
        variables: {
          leadName: 'Rohan Desai',
          eventDate: 'Fri, 18 Dec 2026',
          eventTime: '7:00 PM IST',
          joinUrl: 'https://cal.id/rajiv/session',
        },
      },
    ];
    for (const req of blockedRequests) {
      const blocked = await service.sendNotification(req as never);
      assert.equal(blocked.accepted, false);
      assert.equal(blocked.state, 'suppressed_no_consent');
      assert.equal(blocked.errorCode, 'MISSING_WHATSAPP_CONSENT');
    }
    assert.equal(networkCalls.length, 1);
  });

  it('3 & 4. allows existing contact with consent and blocks unknown consent across all automated sends', async () => {
    const db = createPhase6Db();
    // Legacy contact with unknown consent (NULL) in leads, no verified whatsapp_consents row
    db.leads.push({
      id: 1,
      session_id: 'legacy_1',
      name: 'Legacy Unknown',
      phone: '9822223333',
      whatsapp_opt_in: null,
      whatsapp_opt_in_at: null,
      whatsapp_consent_source: null,
      whatsapp_consent_version: null,
      whatsapp_consent_text: null,
      whatsapp_opt_out: false,
      whatsapp_opt_out_at: null,
      whatsapp_suppressed: false,
    });
    // Existing verified contact with consent
    db.consents.set('9833334444', {
      phone_key: '9833334444',
      raw_phone: '9833334444',
      opt_in_status: true,
      consent_at: '2026-12-01T10:00:00.000Z',
      consent_source: 'aisensy_reconciliation',
      consent_version: 'v1-verified',
      consent_text: 'Verified opt-in',
      opt_out_at: null,
      suppressed: false,
      suppression_reason: null,
      suppressed_at: null,
    });

    const { service, networkCalls } = createProviderTestService(db);

    const unknownResult = await service.sendNotification({
      workflow: 'crestline_nudge_01_gentle',
      destinationPhone: '9822223333',
      variables: {
        firstName: 'Legacy',
        resumeUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9822223333',
      },
    });
    assert.equal(unknownResult.accepted, false);
    assert.equal(unknownResult.state, 'suppressed_no_consent');
    assert.equal(unknownResult.errorCode, 'MISSING_WHATSAPP_CONSENT');

    const unknownPhoneResult = await service.sendNotification({
      workflow: 'crestline_reminder_final_lead',
      destinationPhone: '9844445555',
      variables: {
        leadName: 'Never Seen',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        joinUrl: 'https://cal.id/rajiv/session',
      },
    });
    assert.equal(unknownPhoneResult.accepted, false);
    assert.equal(unknownPhoneResult.state, 'suppressed_no_consent');

    const existingConsentedResult = await service.sendNotification({
      workflow: 'crestline_reminder_final_lead',
      destinationPhone: '9833334444',
      variables: {
        leadName: 'Verified Contact',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        joinUrl: 'https://cal.id/rajiv/session',
      },
    });
    assert.equal(existingConsentedResult.accepted, true);
    assert.equal(networkCalls.length, 1);
  });

  it('5, 6 & 7. enforces explicit opt-out, duplicate leads, and contact re-registration safely', async () => {
    const db = createPhase6Db();
    const baseUrl = await startApp(db);
    const { service, networkCalls } = createProviderTestService(db);

    // Part A: Declined initially -> re-registers with consent checked -> upgrades to opted_in
    await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_rereg_1',
        full_name: 'Neha Kulkarni',
        age: 26,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9855556666',
        email: 'neha@example.com',
        whatsapp_opt_in: false,
      }),
    });
    assert.equal(db.consents.get('9855556666')?.opt_in_status, false);

    // Duplicate/re-registration with consent checked
    const reregChecked = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_rereg_2',
        full_name: 'Neha Kulkarni',
        age: 26,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9855556666',
        email: 'neha@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(reregChecked.status, 201);
    assert.equal(db.consents.get('9855556666')?.opt_in_status, true);

    // Duplicate lead omitting whatsapp_opt_in preserves existing verified consent
    const dupOmitted = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_dup_omitted',
        full_name: 'Neha Kulkarni',
        age: 26,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9855556666',
        email: 'neha@example.com',
      }),
    });
    assert.equal(dupOmitted.status, 201);
    const dupJson = (await dupOmitted.json()) as Record<string, unknown>;
    assert.equal(dupJson.whatsapp_opt_in, true);

    // Explicit opt-out blocks ALL notifications including funnel_link_reply
    await recordWhatsAppOptOut('9855556666', 'inbound_keyword', 'STOP', db.runner);
    assert.equal(db.consents.get('9855556666')?.suppressed, true);
    assert.ok(db.consents.get('9855556666')?.opt_out_at);

    const suppressedReply = await service.sendNotification({
      workflow: 'funnel_link_reply',
      destinationPhone: '9855556666',
      variables: {
        recipientName: 'Neha',
        trackedUrl: 'https://crestline-webinar-funnel.onrender.com/?phone=9855556666&ref=DIRECT',
      },
    });
    assert.equal(suppressedReply.accepted, false);
    assert.equal(suppressedReply.state, 'suppressed_opt_out');

    // Web re-registration CANNOT lift a WhatsApp STOP opt-out/suppression
    const reRegAfterStop = await fetch(`${baseUrl}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_after_stop',
        full_name: 'Neha Kulkarni',
        age: 26,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '9855556666',
        email: 'neha@example.com',
        whatsapp_opt_in: true,
      }),
    });
    assert.equal(reRegAfterStop.status, 201);
    const reRegAfterStopJson = (await reRegAfterStop.json()) as Record<string, unknown>;
    assert.equal(reRegAfterStopJson.whatsapp_opt_out, true);
    assert.equal(reRegAfterStopJson.whatsapp_suppressed, true);
    assert.equal(reRegAfterStopJson.whatsapp_opt_in, false);

    const stillBlocked = await service.sendNotification({
      workflow: 'crestline_booking_confirmation_lead',
      destinationPhone: '9855556666',
      variables: {
        leadName: 'Neha Kulkarni',
        eventDate: 'Fri, 18 Dec 2026',
        eventTime: '7:00 PM IST',
        venueOrMode: 'Personal 1-on-1 Call (Cal ID)',
        joinUrl: 'https://cal.id/rajiv/session',
      },
    });
    assert.equal(stillBlocked.accepted, false);
    assert.equal(stillBlocked.state, 'suppressed_opt_out');
    assert.equal(networkCalls.length, 0);
  });

  it('8. blocks provider contact.updated subscribed from silently reactivating unsubscribed or unknown contacts', async () => {
    const db = createPhase6Db();
    const secret = 'sec_phase6';
    const baseUrl = await startApp(db, secret);

    // Pre-existing opted-out user
    await recordWhatsAppOptOut('9866667777', 'inbound_keyword', 'STOP', db.runner);

    // Routine WANotifier contact.updated with status="subscribed" must NOT reactivate
    const reactivateAttempt = JSON.stringify({
      event: 'contact.updated',
      data: {
        contact: {
          whatsapp_number: '+919866667777',
          status: 'subscribed',
        },
      },
    });
    const resReactivate = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'contact.updated',
        'X-Notifier-Delivery-Id': 'deliv-no-reactivate',
        'X-Notifier-Signature': sign(reactivateAttempt, secret),
      },
      body: reactivateAttempt,
    });
    assert.equal(resReactivate.status, 200);
    const jsonReactivate = (await resReactivate.json()) as Record<string, unknown>;
    assert.equal(jsonReactivate.reactivationBlocked, true);
    assert.equal(db.optOuts.get('9866667777')?.is_opted_out, true);
    assert.equal(db.consents.get('9866667777')?.suppressed, true);
    assert.equal(db.consents.get('9866667777')?.opt_in_status, false);

    // Brand-new contact.created with status="subscribed" must remain unknown (NULL), not auto-opted-in
    const unknownCreated = JSON.stringify({
      event: 'contact.created',
      data: {
        contact: {
          whatsapp_number: '+919877778888',
          status: 'subscribed',
        },
      },
    });
    const resCreated = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'contact.created',
        'X-Notifier-Delivery-Id': 'deliv-unknown-contact',
        'X-Notifier-Signature': sign(unknownCreated, secret),
      },
      body: unknownCreated,
    });
    assert.equal(resCreated.status, 200);
    assert.equal(db.consents.get('9877778888')?.opt_in_status, null);

    // contact.updated with status="unsubscribed" suppresses immediately
    const unsubBody = JSON.stringify({
      event: 'contact.updated',
      data: {
        contact: {
          whatsapp_number: '+919877778888',
          status: 'unsubscribed',
        },
      },
    });
    const resUnsub = await fetch(`${baseUrl}/api/webhooks/wanotifier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Notifier-Event': 'contact.updated',
        'X-Notifier-Delivery-Id': 'deliv-unsub-now',
        'X-Notifier-Signature': sign(unsubBody, secret),
      },
      body: unsubBody,
    });
    assert.equal(resUnsub.status, 200);
    assert.equal(db.consents.get('9877778888')?.suppressed, true);
    assert.equal(db.optOuts.get('9877778888')?.is_opted_out, true);
  });

  it('9. reconciles verified AiSensy exports without auto-opting unknown contacts and preserves known opt-outs', async () => {
    const db = createPhase6Db();
    // Pre-existing opt-out in Crestline DB MUST never be overwritten even if CSV says opted_in
    await recordWhatsAppOptOut('9899990001', 'inbound_keyword', 'STOP', db.runner);
    // Legacy unknown-consent lead in DB
    db.leads.push({
      id: 10,
      session_id: 'legacy_recon_1',
      name: 'Verified Legacy',
      phone: '9899990002',
      whatsapp_opt_in: null,
      whatsapp_opt_in_at: null,
      whatsapp_consent_source: null,
      whatsapp_consent_version: null,
      whatsapp_consent_text: null,
      whatsapp_opt_out: false,
      whatsapp_opt_out_at: null,
      whatsapp_suppressed: false,
    });

    const csv = [
      'phone,status,consent_at,consent_source,consent_version,reason',
      '+919899990001,opted_in,2026-12-10T10:00:00Z,aisensy_form,v1,',
      '9899990002,opted_in,2026-12-11T10:00:00Z,aisensy_form,v1,',
      '9899990003,unknown,,aisensy_legacy,,',
      '9899990004,unsubscribed,,aisensy_export,,user_stopped',
      '123,opted_in,,,,',
    ].join('\n');

    const parsed = parseAiSensyConsentCsv(csv);
    assert.equal(parsed.length, 5);

    const dryRunSummary = await reconcileAiSensyConsents(parsed, { dryRun: true }, db.runner);
    assert.deepEqual(dryRunSummary, {
      totalRows: 5,
      importedOptIn: 1,
      recordedOptOuts: 1,
      preservedOptOuts: 1,
      skippedUnknown: 1,
      invalidPhones: 1,
      dryRun: true,
    });
    assert.equal(db.consents.has('9899990002'), false);

    const appliedSummary = await reconcileAiSensyConsents(parsed, { dryRun: false }, db.runner);
    assert.equal(appliedSummary.dryRun, false);
    assert.equal(appliedSummary.importedOptIn, 1);
    assert.equal(appliedSummary.preservedOptOuts, 1);
    assert.equal(appliedSummary.recordedOptOuts, 1);
    assert.equal(appliedSummary.skippedUnknown, 1);
    assert.equal(appliedSummary.invalidPhones, 1);

    // Known opt-out preserved!
    assert.equal(db.consents.get('9899990001')?.suppressed, true);
    assert.equal(db.consents.get('9899990001')?.opt_in_status, false);

    // Verified opt-in imported & backfilled onto legacy NULL lead
    assert.equal(db.consents.get('9899990002')?.opt_in_status, true);
    assert.equal(db.leads[0].whatsapp_opt_in, true);
    assert.equal(db.leads[0].whatsapp_consent_source, 'aisensy_form');

    // Unknown row NOT auto-opted-in
    assert.equal(db.consents.has('9899990003'), false);

    // Unsubscribed row recorded as suppressed opt-out
    assert.equal(db.consents.get('9899990004')?.suppressed, true);
    assert.equal(db.optOuts.get('9899990004')?.is_opted_out, true);

    // JSON normalizer check
    const jsonNormalized = normalizeJsonConsentRecords([
      { whatsapp_number: '9899990005', status: 'subscribed' },
    ]);
    // Ambiguous provider "subscribed" status must map safely to unknown, never verified opt-in
    assert.equal(jsonNormalized[0].consentState, 'unknown');
  });
});
