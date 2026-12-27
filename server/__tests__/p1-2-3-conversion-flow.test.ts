import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import {
  buildOfficialForeverSignupUrl,
  CONVERSION_CONTEXT_EVENT_TYPE,
  CONVERSION_OUTCOME_EVENT_TYPE,
  CONVERSION_STORAGE_PROVIDER,
  detectExactConversionOption,
  formatJoinMenuMessage,
  handleInboundConversionMessage,
  isExactJoinKeyword,
  normalizeForeverFboId,
  resolveOfficialSponsorSignupLink,
  resolveProspectAndSponsorByPhone,
} from '../conversionFlow.ts';
import { evaluateWebhookEventRetention } from '../privacyRetention.ts';
import type { DownlineRecord, QueryRunner, WebhookEventRow, WebhookEventStatus } from '../db.ts';
import { DOWNLINE_TELEGRAM_WORKFLOWS, isDownlineTelegramWorkflowId } from '../dlTelegramWorkflows.ts';
import { isLeadWhatsAppWorkflowId, REQUIRED_LEAD_WHATSAPP_WORKFLOWS } from '../leadWhatsAppWorkflows.ts';
import type { TelegramSendRequest, WhatsAppOutboundJobRow } from '../notificationJobs.ts';
import { validateTransactionalJobEligibility } from '../notificationScheduler.ts';
import { formatDownlineTelegramMessage } from '../telegram.ts';
import { parseProprietorDownlineId } from '../telegramConfig.ts';
import { createWaNotifierWebhookHandler } from '../wanotifierWebhook.ts';
import type { WhatsAppSendRequest, WhatsAppSendResult } from '../whatsapp.ts';

interface MockLead {
  id: number;
  name: string;
  phone: string;
  assigned_downline_id: number | null;
  sponsor_id: string | null;
  referral_phone: string | null;
  ref_id: string | null;
  booking_status: string;
  nudge_cancelled_at: string | null;
  attended_at: string | null;
  closed_at: string | null;
}

function makeDownline(
  id: number,
  name: string,
  sponsorCode: string,
  phone: string,
  isActive = true
): DownlineRecord {
  return {
    id,
    slot_number: id,
    sponsor_code: sponsorCode,
    member_id: `91000000000${id}`.slice(0, 12),
    member_name: name,
    whatsapp_phone: phone,
    city: 'Mumbai',
    is_active: isActive,
    leads_assigned_count: 1,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function createMockDb(initialNowIso = '2026-12-27T06:00:00.000Z') {
  let nextWebhookId = 1;
  let nextJobId = 1;
  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const webhookEvents: WebhookEventRow[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const appMeta = new Map<string, string>();
  const referrals = new Map<string, string>();
  const optOuts = new Set<string>();
  const declinedPhones = new Set<string>();
  const nowIso = initialNowIso;

  const normalize10 = (raw: unknown): string => String(raw || '').replace(/\D/g, '').slice(-10);

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      const compact = text.replace(/\s+/g, ' ').trim();

      if (/^SELECT id, name, phone, assigned_downline_id, sponsor_id, referral_phone, ref_id FROM leads/i.test(compact)) {
        const key = String(params[0]);
        const matched = leads
          .filter((l) => normalize10(l.phone) === key)
          .sort((a, b) => b.id - a.id);
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      if (/^SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE LIMIT 1$/i.test(compact)) {
        const id = Number(params[0]);
        const found = downlines.find((d) => d.id === id && d.is_active);
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (/^SELECT \* FROM downlines WHERE id = \$1 LIMIT 1$/i.test(compact)) {
        const id = Number(params[0]);
        const found = downlines.find((d) => d.id === id);
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (/SELECT \* FROM downlines WHERE is_active = TRUE AND \(upper\(sponsor_code\) = \$1/i.test(compact)) {
        const code = String(params[0] || '').toUpperCase();
        const found = downlines.find(
          (d) =>
            d.is_active &&
            (d.sponsor_code.toUpperCase() === code ||
              (d.member_id !== '' && d.member_id.toUpperCase() === code))
        );
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (/SELECT \* FROM downlines WHERE is_active = TRUE AND whatsapp_phone <> ''/i.test(compact)) {
        const lastTen = String(params[0] || '');
        const found = downlines.find(
          (d) => d.is_active && d.whatsapp_phone && normalize10(d.whatsapp_phone) === lastTen
        );
        return { rows: found ? [found as unknown as T] : [], rowCount: found ? 1 : 0 };
      }

      if (/^SELECT value FROM app_meta WHERE key = \$1 LIMIT 1$/i.test(compact)) {
        const key = String(params[0]);
        const val = appMeta.get(key);
        return { rows: val !== undefined ? ([{ value: val }] as unknown as T[]) : [], rowCount: val !== undefined ? 1 : 0 };
      }

      // Conversion context upsert
      if (/INSERT INTO webhook_events[\s\S]*ON CONFLICT \(provider, delivery_id\) DO UPDATE/i.test(compact)) {
        const [provider, deliveryId, eventType, phoneKey, refId, payloadJson] = params as [
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const parsed = JSON.parse(payloadJson);
        const existing = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId
        );
        if (existing) {
          existing.recovery_payload = parsed;
          existing.ref_id = refId;
          existing.status = 'processed';
          existing.processed_at = nowIso;
          return { rows: [{ id: existing.id } as unknown as T], rowCount: 1 };
        }
        const row: WebhookEventRow = {
          id: nextWebhookId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: parsed,
          status: 'processed',
          error_details: null,
          attempts: 1,
          received_at: nowIso,
          processed_at: nowIso,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      // Conversion outcome insert (append-only, ON CONFLICT DO NOTHING)
      if (/INSERT INTO webhook_events[\s\S]*ON CONFLICT \(provider, delivery_id\) DO NOTHING/i.test(compact)) {
        const [provider, deliveryId, eventType, phoneKey, refId, payloadJson] = params as [
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const exists = webhookEvents.some(
          (r) => r.provider === provider && r.delivery_id === deliveryId
        );
        if (exists) return { rows: [], rowCount: 0 };
        const row: WebhookEventRow = {
          id: nextWebhookId++,
          provider,
          delivery_id: deliveryId,
          event_type: eventType,
          phone_key: phoneKey,
          ref_id: refId,
          recovery_payload: JSON.parse(payloadJson),
          status: 'processed',
          error_details: null,
          attempts: 1,
          received_at: nowIso,
          processed_at: nowIso,
        };
        webhookEvents.push(row);
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      // Load conversion context
      if (/SELECT recovery_payload FROM webhook_events WHERE provider = \$1 AND delivery_id = \$2 AND event_type = \$3/i.test(compact)) {
        const [provider, deliveryId, eventType] = params as [string, string, string];
        const row = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId && r.event_type === eventType
        );
        return {
          rows: row ? ([{ recovery_payload: row.recovery_payload }] as unknown as T[]) : [],
          rowCount: row ? 1 : 0,
        };
      }

      // Atomic claim & complete active conversion context
      if (/UPDATE webhook_events SET recovery_payload = \$4::jsonb[\s\S]*recovery_payload->>'journeyId' = \$5/i.test(compact)) {
        const [provider, deliveryId, eventType, payloadJson, expectedJourneyId] = params as [
          string,
          string,
          string,
          string,
          string,
        ];
        const row = webhookEvents.find(
          (r) => r.provider === provider && r.delivery_id === deliveryId && r.event_type === eventType
        );
        if (!row) return { rows: [], rowCount: 0 };
        const current = (row.recovery_payload || {}) as Record<string, unknown>;
        if (current.journeyId !== expectedJourneyId || current.status !== 'active') {
          return { rows: [], rowCount: 0 };
        }
        row.recovery_payload = JSON.parse(payloadJson);
        row.processed_at = nowIso;
        return { rows: [{ id: row.id } as unknown as T], rowCount: 1 };
      }

      // schedulePendingOutboundJob
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'pending'/i.test(compact)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[1] as 'whatsapp' | 'telegram',
          recipient_role: params[2] as 'lead' | 'inbound_contact' | 'downline',
          workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
          lead_id: (params[4] as number | null) ?? null,
          webinar_registration_id: (params[5] as number | null) ?? null,
          downline_id: (params[6] as number | null) ?? null,
          phone_key: String(params[7] ?? ''),
          destination_phone: String(params[8] ?? ''),
          destination_ref: (params[9] as string | null) ?? null,
          recipient_name: String(params[10] ?? ''),
          payload: JSON.parse(String(params[11])),
          status: 'pending',
          provider: null,
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[12] ?? 5),
          scheduled_for: (params[13] as string | null) ?? nowIso,
          expires_at: (params[14] as string | null) ?? null,
          next_attempt_at: nowIso,
          locked_at: null,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        jobs.push(job);
        return { rows: [job as unknown as T], rowCount: 1 };
      }

      // recordBlockedOutboundJob
      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'blocked_provider_unavailable'/i.test(compact)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[13] as 'whatsapp' | 'telegram',
          recipient_role: params[14] as 'lead' | 'inbound_contact' | 'downline',
          workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
          lead_id: (params[2] as number | null) ?? null,
          webinar_registration_id: (params[3] as number | null) ?? null,
          downline_id: (params[4] as number | null) ?? null,
          phone_key: String(params[15] ?? ''),
          destination_phone: String(params[16] ?? ''),
          destination_ref: (params[5] as string | null) ?? null,
          recipient_name: String(params[6] ?? ''),
          payload: JSON.parse(String(params[7])),
          status: 'blocked_provider_unavailable',
          provider: String(params[17] ?? 'telegram'),
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[8] ?? 5),
          scheduled_for: (params[9] as string | null) ?? nowIso,
          expires_at: (params[10] as string | null) ?? null,
          next_attempt_at: nowIso,
          locked_at: null,
          last_http_status: null,
          last_error_code: String(params[11] ?? ''),
          last_error_message: String(params[12] ?? ''),
          accepted_at: null,
          reconciled_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        jobs.push(job);
        return { rows: [job as unknown as T], rowCount: 1 };
      }

      // SELECT job by id
      if (/^SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1$/i.test(compact)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? [job as unknown as T] : [], rowCount: job ? 1 : 0 };
      }

      // claimExistingDueJob
      if (/UPDATE whatsapp_outbound_jobs SET status = 'processing'/i.test(compact)) {
        const job = jobs.find(
          (j) =>
            j.id === Number(params[0]) &&
            (j.status === 'pending' || j.status === 'failed_retryable') &&
            j.attempts < j.max_attempts
        );
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'processing';
        job.attempts += 1;
        job.locked_at = nowIso;
        return { rows: [job as unknown as T], rowCount: 1 };
      }

      // finalizeOutboundJobFromResult (accepted)
      if (/UPDATE whatsapp_outbound_jobs SET status = 'accepted'/i.test(compact)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'accepted';
        job.provider = String(params[1] ?? '');
        job.provider_message_id = (params[2] as string | null) ?? null;
        job.last_http_status = (params[3] as number | null) ?? null;
        job.accepted_at = String(params[4] ?? nowIso);
        job.locked_at = null;
        return { rows: [{ id: job.id } as unknown as T], rowCount: 1 };
      }

      // finalizeOutboundJobFromResult (other)
      if (/UPDATE whatsapp_outbound_jobs SET status = \$2/i.test(compact)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (!job) return { rows: [], rowCount: 0 };
        job.status = params[1] as WhatsAppOutboundJobRow['status'];
        job.provider = String(params[2] ?? '');
        job.last_http_status = (params[3] as number | null) ?? null;
        job.last_error_code = (params[4] as string | null) ?? null;
        job.last_error_message = (params[5] as string | null) ?? null;
        job.locked_at = null;
        return { rows: [{ id: job.id } as unknown as T], rowCount: 1 };
      }

      throw new Error(`Unhandled mock SQL query: ${compact}`);
    },
  };

  return {
    runner,
    leads,
    downlines,
    webhookEvents,
    jobs,
    appMeta,
    referrals,
    optOuts,
    declinedPhones,
    getOutcomes() {
      return webhookEvents.filter(
        (e) =>
          e.provider === CONVERSION_STORAGE_PROVIDER &&
          e.event_type === CONVERSION_OUTCOME_EVENT_TYPE
      );
    },
    getContext(phoneKey: string) {
      return webhookEvents.find(
        (e) =>
          e.provider === CONVERSION_STORAGE_PROVIDER &&
          e.event_type === CONVERSION_CONTEXT_EVENT_TYPE &&
          e.delivery_id === `conv:ctx:${phoneKey}`
      );
    },
  };
}

function makeHarness(
  db: ReturnType<typeof createMockDb>,
  options: {
    nowMs?: () => number;
    env?: Record<string, string | undefined>;
    telegramEligibleByDownline?: Map<number, { allowed: boolean; reasonCode?: string; reasonMessage?: string }>;
  } = {}
) {
  const secret = 'test-webhook-secret-value-123456';
  const defaultEnv: Record<string, string | undefined> = {
    WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
    TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
    WANOTIFIER_API_KEY: 'valid-api-key-test',
    ...options.env,
  };
  const nowFn = options.nowMs ?? (() => Date.parse('2026-12-27T06:00:00.000Z'));

  const sentWhatsApp: WhatsAppSendRequest[] = [];
  const sentTelegram: TelegramSendRequest[] = [];
  const seenDeliveries = new Map<string, { id: number; status: WebhookEventStatus; payload: unknown }>();
  const seenMessageIds = new Map<string, string>();
  let nextDeliveryRowId = 1000;

  const handler = createWaNotifierWebhookHandler({
    getWebhookSecret: () => secret,
    getAppUrl: () => 'https://example.test',
    getNowMs: nowFn,
    getEnv: () => defaultEnv,
    claimEvent: async (input) => {
      const key = `${input.provider}:${input.deliveryId}`;
      const existing = seenDeliveries.get(key);
      if (existing) {
        return { claimed: false, existingStatus: existing.status };
      }
      const id = nextDeliveryRowId++;
      seenDeliveries.set(key, { id, status: 'processing', payload: input.recoveryPayload });
      return { claimed: true, id };
    },
    claimLogicalMessageKey: async (_provider, messageId, winnerDeliveryId) => {
      const existing = seenMessageIds.get(messageId);
      if (existing) {
        return { claimed: false, winnerDeliveryId: existing };
      }
      seenMessageIds.set(messageId, winnerDeliveryId);
      return { claimed: true, winnerDeliveryId };
    },
    acquireDispatchFence: async (id, input) => {
      for (const entry of seenDeliveries.values()) {
        if (entry.id === id) {
          entry.payload = input.recoveryPayload;
          return true;
        }
      }
      return false;
    },
    updateEventStatus: async (id, updates) => {
      for (const entry of seenDeliveries.values()) {
        if (entry.id === id) {
          entry.status = updates.status;
          if (updates.replacementRecoveryPayload !== undefined) {
            entry.payload = updates.replacementRecoveryPayload;
          }
          return true;
        }
      }
      return false;
    },
    upsertWhatsAppReferral: async (rawPhone, refId) => {
      const key = rawPhone.replace(/\D/g, '').slice(-10);
      if (key && refId !== 'DIRECT') db.referrals.set(key, refId);
      return true;
    },
    findWhatsAppReferralByPhone: async (rawPhone) => {
      const key = rawPhone.replace(/\D/g, '').slice(-10);
      return db.referrals.get(key) ?? null;
    },
    recordOptOut: async (rawPhone) => {
      db.optOuts.add(rawPhone.replace(/\D/g, '').slice(-10));
      return true;
    },
    clearOptOut: async (rawPhone) => {
      db.optOuts.delete(rawPhone.replace(/\D/g, '').slice(-10));
      return true;
    },
    suppressPendingJobs: async () => 0,
    checkConsent: async (rawPhone) => {
      const key = rawPhone.replace(/\D/g, '').slice(-10);
      if (db.optOuts.has(key)) {
        return { allowed: false, reasonCode: 'RECIPIENT_OPTED_OUT', reasonMessage: 'Opted out' };
      }
      if (db.declinedPhones.has(key)) {
        return {
          allowed: false,
          reasonCode: 'MISSING_WHATSAPP_CONSENT',
          reasonMessage: 'Explicitly declined',
        };
      }
      return { allowed: true, reasonCode: null, reasonMessage: null };
    },
    sendWhatsAppNotification: async (req): Promise<WhatsAppSendResult> => {
      sentWhatsApp.push(req);
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted',
        retryable: false,
        provider: 'wanotifier',
        workflow: req.workflow,
        recipientPhone: req.destinationPhone,
        httpStatus: 200,
        providerMessageId: `wa-msg-${sentWhatsApp.length}`,
        providerResponse: { error: false },
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    },
    conversionDeps: {
      runner: db.runner,
      getNowMs: nowFn,
      getEnv: () => defaultEnv,
      checkDownlineTelegramEligible: async (dl) => {
        const override = dl ? options.telegramEligibleByDownline?.get(dl.id) : undefined;
        if (override) {
          return {
            allowed: override.allowed,
            reasonCode: override.reasonCode ?? null,
            reasonMessage: override.reasonMessage ?? null,
          };
        }
        if (defaultEnv.TELEGRAM_DL_NOTIFICATIONS_ENABLED !== 'true') {
          return {
            allowed: false,
            reasonCode: 'TELEGRAM_NOT_ACTIVATED',
            reasonMessage: 'Global Telegram kill switch disabled',
          };
        }
        return { allowed: true, reasonCode: null, reasonMessage: null };
      },
      sendTelegramNotification: async (req): Promise<WhatsAppSendResult> => {
        sentTelegram.push(req);
        return {
          ok: true,
          accepted: true,
          deliveryConfirmed: false,
          reconciliationRequired: false,
          state: 'accepted',
          retryable: false,
          provider: 'telegram',
          workflow: req.workflow as WhatsAppSendResult['workflow'],
          recipientPhone: null,
          httpStatus: 200,
          providerMessageId: `tg-${sentTelegram.length}`,
          providerResponse: { ok: true },
          errorCategory: null,
          errorCode: null,
          errorMessage: null,
          attempts: 1,
        };
      },
    },
  });

  async function sendInbound(input: {
    phone: string;
    text: string;
    deliveryId: string;
    messageId: string;
    createdDatetime?: string;
    name?: string;
  }) {
    const bodyObj = {
      event: 'message.received',
      data: {
        contact: {
          whatsapp_number: input.phone,
          first_name: input.name ?? 'Asha',
          last_name: 'Patel',
          subscription: 'subscribed',
        },
        message: {
          wa_message_id: input.messageId,
          created_datetime: input.createdDatetime ?? new Date(nowFn() - 60_000).toISOString(),
          type: 'text',
          text: { body: input.text },
        },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const signature = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    let statusCode = 200;
    let jsonBody: Record<string, unknown> = {};
    const req = {
      headers: {
        'x-notifier-signature': signature,
        'x-notifier-event': 'message.received',
        'x-notifier-delivery-id': input.deliveryId,
      },
      body: rawBody,
    } as unknown as Request;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        jsonBody = payload;
        return this;
      },
    } as unknown as Response;

    await handler(req, res);
    return { statusCode, jsonBody };
  }

  return { sendInbound, sentWhatsApp, sentTelegram };
}

describe('P1.2 + P1.3 Inbound JOIN and Post-Webinar Conversion Automation', () => {
  it('1. recognizes exact JOIN, Join, join (and whitespace) and ignores substrings/sentences/referral codes', async () => {
    assert.equal(isExactJoinKeyword(['JOIN']), true);
    assert.equal(isExactJoinKeyword(['Join']), true);
    assert.equal(isExactJoinKeyword(['  join  ']), true);
    assert.equal(isExactJoinKeyword(['I want to join']), false);
    assert.equal(isExactJoinKeyword(['[Ref:JOIN01]']), false);
    assert.equal(isExactJoinKeyword(['JOIN now']), false);
    assert.equal(isExactJoinKeyword(['rejoin']), false);
    assert.equal(detectExactConversionOption(['1']), 1);
    assert.equal(detectExactConversionOption([' 2 ']), 2);
    assert.equal(detectExactConversionOption(['3']), 3);
    assert.equal(detectExactConversionOption(['12']), null);
    assert.equal(detectExactConversionOption(['option 1']), null);

    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: '2026-12-26T10:00:00.000Z',
      attended_at: null,
      closed_at: null,
    });
    const h = makeHarness(db);

    for (const [idx, variant] of ['JOIN', 'Join', '  join  '].entries()) {
      const res = await h.sendInbound({
        phone: '+919876543210',
        text: variant,
        deliveryId: `del-join-${idx}`,
        messageId: `wamid-join-${idx}`,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.jsonBody.conversionAction, 'join_menu_sent');
      const sent = h.sentWhatsApp.at(-1)!;
      assert.equal(sent.workflow, 'conversion_reply');
      assert.equal((sent.variables as { messageBody: string }).messageBody, formatJoinMenuMessage());
    }

    // JOIN must NOT mark attendance, enrolment, or send Telegram alerts
    assert.equal(db.leads[0].attended_at, null);
    assert.equal(db.leads[0].closed_at, null);
    assert.equal(db.leads[0].booking_status, 'booked');
    assert.equal(h.sentTelegram.length, 0);

    // Sentence containing "join" routes to normal funnel_link_reply, NOT conversion menu
    const nonJoin = await h.sendInbound({
      phone: '+919876543210',
      text: 'I want to join the webinar please',
      deliveryId: 'del-sentence',
      messageId: 'wamid-sentence',
    });
    assert.equal(nonJoin.statusCode, 200);
    assert.equal(nonJoin.jsonBody.conversionAction, undefined);
    assert.equal(h.sentWhatsApp.at(-1)!.workflow, 'funnel_link_reply');
  });

  it('2. preserves existing referral keyword handling and prioritizes STOP opt-out', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'lead',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    const h = makeHarness(db);

    const refRes = await h.sendInbound({
      phone: '+919876543210',
      text: 'Hi! [Ref:DL10] send details',
      deliveryId: 'del-ref',
      messageId: 'wamid-ref',
    });
    assert.equal(refRes.statusCode, 200);
    assert.equal(db.referrals.get('9876543210'), 'DL10');
    assert.equal(h.sentWhatsApp.at(-1)!.workflow, 'funnel_link_reply');

    const stopRes = await h.sendInbound({
      phone: '+919876543210',
      text: 'STOP',
      deliveryId: 'del-stop',
      messageId: 'wamid-stop',
    });
    assert.equal(stopRes.statusCode, 200);
    assert.equal(stopRes.jsonBody.optedOut, true);
    assert.equal(db.optOuts.has('9876543210'), true);

    // Subsequent JOIN after STOP must be blocked
    const joinAfterStop = await h.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'del-join-after-stop',
      messageId: 'wamid-join-after-stop',
    });
    assert.equal(joinAfterStop.statusCode, 200);
    assert.equal(joinAfterStop.jsonBody.suppressed, true);
    assert.equal(joinAfterStop.jsonBody.sessionReplySent, false);
    assert.equal(h.sentWhatsApp.length, 1);
  });

  it('3. handles Option 1 (Speak to my sponsor) with verified sponsor details & private sponsor Telegram alert', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.downlines.push(makeDownline(99, 'Rajiv Mehta', 'RAJIV', '919800000001'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    const h = makeHarness(db);

    await h.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'del-opt1-join',
      messageId: 'wamid-opt1-join',
    });
    const res = await h.sendInbound({
      phone: '+919876543210',
      text: '1',
      deliveryId: 'del-opt1-sel',
      messageId: 'wamid-opt1-sel',
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.conversionAction, 'option_1_speak_to_sponsor');
    assert.equal(res.jsonBody.conversionOutcome, 'speak_to_sponsor');

    const body = (h.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody;
    assert.match(body, /Your sponsor: Priya Sharma/);
    assert.match(body, /Contact: \+91 9811112222/);
    assert.match(body, /We have forwarded your request to your sponsor/);

    // Only assigned sponsor (id=10) notified — NO proprietor fan-out (id=99)
    assert.equal(h.sentTelegram.length, 1);
    assert.equal(h.sentTelegram[0].workflow, 'conversion_sponsor_discussion_dl');
    assert.equal(h.sentTelegram[0].downlineId, 10);
    assert.equal(db.getOutcomes().length, 1);
    assert.equal(
      (db.getOutcomes()[0].recovery_payload as { outcome: string }).outcome,
      'speak_to_sponsor'
    );

    // When sponsor Telegram is unavailable, MUST NOT falsely claim forwarded
    const db2 = createMockDb();
    db2.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db2.leads.push({ ...db.leads[0] });
    const h2 = makeHarness(db2, {
      telegramEligibleByDownline: new Map([
        [10, { allowed: false, reasonCode: 'TELEGRAM_NOT_LINKED', reasonMessage: 'Unlinked' }],
      ]),
    });
    await h2.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'j2', messageId: 'm2' });
    await h2.sendInbound({ phone: '+919876543210', text: '1', deliveryId: 's2', messageId: 'ms2' });
    const body2 = (h2.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody;
    assert.doesNotMatch(body2, /We have forwarded your request/);
    assert.match(body2, /instant notification to your sponsor is currently unavailable/);
    assert.equal(h2.sentTelegram.length, 0);
    assert.equal(db2.jobs[0].status, 'blocked_provider_unavailable');
  });

  it('4. handles Option 2 (Ready to join) with deterministic Forever India FBO URL generation, normalization, invalid/missing safety, and no auto-enrolment', async () => {
    // Direct URL builder verification (including hyphenated and proprietor FBO IDs)
    assert.equal(normalizeForeverFboId('910-000-838-202'), '910000838202');
    assert.equal(normalizeForeverFboId(' 910 000 838 202 '), '910000838202');
    assert.equal(normalizeForeverFboId(''), null);
    assert.equal(normalizeForeverFboId('12345'), null);
    assert.equal(normalizeForeverFboId('91000083820A'), null);
    assert.equal(normalizeForeverFboId(910000838202), null);

    // Exact proprietor URL
    assert.equal(
      buildOfficialForeverSignupUrl({ member_id: '910-000-838-202' }),
      'https://foreverliving.com/join?store=IND&language=en-US&fboId=910000838202'
    );
    // Two distinct valid sponsor FBO IDs produce their own respective URLs
    const sponsor1 = makeDownline(10, 'Priya Sharma', 'DL10', '919811112222');
    sponsor1.member_id = '910-000-111-222';
    const sponsor2 = makeDownline(11, 'Arjun Verma', 'DL11', '919833334444');
    sponsor2.member_id = '910000333444';
    assert.equal(
      buildOfficialForeverSignupUrl(sponsor1),
      'https://foreverliving.com/join?store=IND&language=en-US&fboId=910000111222'
    );
    assert.equal(
      buildOfficialForeverSignupUrl(sponsor2),
      'https://foreverliving.com/join?store=IND&language=en-US&fboId=910000333444'
    );
    assert.equal(resolveOfficialSponsorSignupLink({ member_id: '' }), null);
    assert.equal(resolveOfficialSponsorSignupLink({ member_id: 'invalid-id' }), null);

    // End-to-end Option 2 with missing/invalid FBO ID on assigned sponsor (must NOT substitute proprietor or another sponsor)
    const dbMissing = createMockDb();
    const dlMissingFbo = makeDownline(10, 'No FBO Sponsor', 'DL10', '919811112222');
    dlMissingFbo.member_id = '';
    const dlProprietor = makeDownline(99, 'Rajiv Mehta', 'RAJIV', '919800000001');
    dlProprietor.member_id = '910000838202';
    dbMissing.downlines.push(dlMissingFbo, dlProprietor);
    dbMissing.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    const hMissing = makeHarness(dbMissing);
    await hMissing.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'j-miss', messageId: 'mj-miss' });
    const missRes = await hMissing.sendInbound({
      phone: '+919876543210',
      text: '2',
      deliveryId: 's-miss',
      messageId: 'ms-miss',
    });
    assert.equal(missRes.jsonBody.conversionAction, 'option_2_ready_to_join');
    assert.equal(missRes.jsonBody.signupLinkFound, false);
    const missBody = (hMissing.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody;
    assert.doesNotMatch(missBody, /foreverliving\.com|910000838202|DL10|9811112222/);
    assert.match(missBody, /not currently available here/);
    assert.equal(hMissing.sentTelegram.length, 1);
    assert.equal(hMissing.sentTelegram[0].workflow, 'conversion_ready_to_join_dl');
    assert.equal(hMissing.sentTelegram[0].downlineId, 10);
    // Must NEVER mark lead enrolled/closed
    assert.equal(dbMissing.leads[0].booking_status, 'booked');
    assert.equal(dbMissing.leads[0].closed_at, null);

    // End-to-end Option 2 with valid hyphenated sponsor FBO ID
    const dbValid = createMockDb();
    dbValid.downlines.push(sponsor1, sponsor2, dlProprietor);
    dbValid.leads.push({ ...dbMissing.leads[0] });
    const hValid = makeHarness(dbValid);
    await hValid.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'j-ok', messageId: 'mj-ok' });
    const okRes = await hValid.sendInbound({
      phone: '+919876543210',
      text: '2',
      deliveryId: 's-ok',
      messageId: 'ms-ok',
    });
    assert.equal(okRes.jsonBody.signupLinkFound, true);
    const okBody = (hValid.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody;
    assert.ok(okBody.includes('https://foreverliving.com/join?store=IND&language=en-US&fboId=910000111222'));
    assert.doesNotMatch(okBody, /910000333444|910000838202/);
    assert.equal(dbValid.leads[0].closed_at, null);
    assert.equal(hValid.sentTelegram.length, 1);
    assert.equal(hValid.sentTelegram[0].downlineId, 10);
  });

  it('5. handles Option 3 (Need more time) without Telegram alerts or unsolicited campaigns', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: '2026-12-26T08:00:00.000Z',
      attended_at: null,
      closed_at: null,
    });
    const h = makeHarness(db);

    await h.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'j3', messageId: 'mj3' });
    const res = await h.sendInbound({ phone: '+919876543210', text: '3', deliveryId: 's3', messageId: 'ms3' });

    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.conversionAction, 'option_3_need_more_time');
    assert.equal(res.jsonBody.conversionOutcome, 'need_more_time');
    const body = (h.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody;
    assert.match(body, /making an informed decision takes time/);
    assert.equal(h.sentTelegram.length, 0);
    assert.equal(db.jobs.length, 0);
    assert.equal(db.leads[0].nudge_cancelled_at, '2026-12-26T08:00:00.000Z');
  });

  it('6. ignores numeric replies 1, 2, 3 outside an active or unexpired conversion journey', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    let currentNow = Date.parse('2026-12-27T06:00:00.000Z');
    const h = makeHarness(db, { nowMs: () => currentNow });

    for (const num of ['1', '2', '3']) {
      const res = await h.sendInbound({
        phone: '+919876543210',
        text: num,
        deliveryId: `del-cold-${num}`,
        messageId: `wamid-cold-${num}`,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.jsonBody.ignored, true);
      assert.equal(res.jsonBody.sessionReplySent, false);
    }
    assert.equal(h.sentWhatsApp.length, 0);
    assert.equal(h.sentTelegram.length, 0);
    assert.equal(db.getOutcomes().length, 0);

    // Start JOIN then advance clock past 24h expiry
    await h.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'del-exp-join',
      messageId: 'wamid-exp-join',
      createdDatetime: new Date(currentNow - 60_000).toISOString(),
    });
    currentNow += 25 * 60 * 60 * 1000;
    const expiredSel = await h.sendInbound({
      phone: '+919876543210',
      text: '1',
      deliveryId: 'del-exp-sel',
      messageId: 'wamid-exp-sel',
      createdDatetime: new Date(currentNow - 60_000).toISOString(),
    });
    assert.equal(expiredSel.jsonBody.ignored, true);
    assert.equal(h.sentTelegram.length, 0);
    assert.equal(db.getOutcomes().length, 0);
  });

  it('7. deduplicates repeated deliveries and prevents double actions while preserving history on fresh JOIN', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    const h = makeHarness(db);

    await h.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'dj-1', messageId: 'mj-1' });
    // Duplicate delivery ID and duplicate wa_message_id
    const dupDel = await h.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'dj-1', messageId: 'mj-1' });
    assert.equal(dupDel.jsonBody.duplicate, true);
    const dupMsg = await h.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'dj-2', messageId: 'mj-1' });
    assert.equal(dupMsg.jsonBody.duplicate, true);
    assert.equal(h.sentWhatsApp.length, 1);

    // Select 1 once, then send another distinct 1 — second must NOT send another Telegram alert
    await h.sendInbound({ phone: '+919876543210', text: '1', deliveryId: 'ds-1', messageId: 'ms-1' });
    const dupSel = await h.sendInbound({ phone: '+919876543210', text: '1', deliveryId: 'ds-2', messageId: 'ms-2' });
    assert.equal(dupSel.jsonBody.ignored, true);
    assert.equal(h.sentTelegram.length, 1);
    assert.equal(db.getOutcomes().length, 1);

    // Intentional fresh JOIN allows a new journey without corrupting prior outcome
    await h.sendInbound({ phone: '+919876543210', text: 'JOIN', deliveryId: 'dj-fresh', messageId: 'mj-fresh' });
    await h.sendInbound({ phone: '+919876543210', text: '3', deliveryId: 'ds-fresh', messageId: 'ms-fresh' });
    assert.equal(db.getOutcomes().length, 2);
    const outcomes = db.getOutcomes().map((o) => (o.recovery_payload as { outcome: string }).outcome);
    assert.deepEqual(outcomes, ['speak_to_sponsor', 'need_more_time']);
  });

  it('8. safely handles unknown prospects, ambiguous sponsors, and inactive sponsors', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222', true));
    db.downlines.push(makeDownline(11, 'Arjun Verma', 'DL11', '919833334444', true));
    db.downlines.push(makeDownline(12, 'Inactive DL', 'DL12', '919855556666', false));
    // Ambiguous sender with two conflicting assigned sponsors
    db.leads.push(
      {
        id: 1,
        name: 'Conflict User',
        phone: '9800001111',
        assigned_downline_id: 10,
        sponsor_id: 'DL10',
        referral_phone: null,
        ref_id: 'DL10',
        booking_status: 'lead',
        nudge_cancelled_at: null,
        attended_at: null,
        closed_at: null,
      },
      {
        id: 2,
        name: 'Conflict User',
        phone: '9800001111',
        assigned_downline_id: 11,
        sponsor_id: 'DL11',
        referral_phone: null,
        ref_id: 'DL11',
        booking_status: 'lead',
        nudge_cancelled_at: null,
        attended_at: null,
        closed_at: null,
      },
      {
        id: 3,
        name: 'Inactive User',
        phone: '9800002222',
        assigned_downline_id: 12,
        sponsor_id: 'DL12',
        referral_phone: null,
        ref_id: 'DL12',
        booking_status: 'lead',
        nudge_cancelled_at: null,
        attended_at: null,
        closed_at: null,
      }
    );

    const ambigRes = await resolveProspectAndSponsorByPhone('9800001111', db.runner);
    assert.equal(ambigRes.sponsorStatus, 'ambiguous');
    assert.equal(ambigRes.sponsor, null);

    const inactiveRes = await resolveProspectAndSponsorByPhone('9800002222', db.runner);
    assert.equal(inactiveRes.sponsorStatus, 'inactive');
    assert.equal(inactiveRes.sponsor, null);

    const h = makeHarness(db);
    const unk = await h.sendInbound({ phone: '+919999990000', text: 'JOIN', deliveryId: 'du1', messageId: 'mu1' });
    assert.equal(unk.jsonBody.conversionAction, 'join_unknown_lead');
    assert.doesNotMatch((h.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody, /Priya|Arjun/);

    const amb = await h.sendInbound({ phone: '+919800001111', text: 'JOIN', deliveryId: 'da1', messageId: 'ma1' });
    assert.equal(amb.jsonBody.conversionAction, 'join_sponsor_unavailable');
    assert.doesNotMatch((h.sentWhatsApp.at(-1)!.variables as { messageBody: string }).messageBody, /Priya|Arjun/);
    assert.equal(h.sentTelegram.length, 0);
  });

  it('9. enforces declined consent, expired service window, and outbound kill switches', async () => {
    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    db.leads.push({
      id: 1,
      name: 'Asha Patel',
      phone: '9876543210',
      assigned_downline_id: 10,
      sponsor_id: 'DL10',
      referral_phone: null,
      ref_id: 'DL10',
      booking_status: 'booked',
      nudge_cancelled_at: null,
      attended_at: null,
      closed_at: null,
    });
    db.declinedPhones.add('9876543210');

    const hDeclined = makeHarness(db);
    const decRes = await hDeclined.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'dd1',
      messageId: 'md1',
    });
    assert.equal(decRes.jsonBody.suppressed, true);
    assert.equal(hDeclined.sentWhatsApp.length, 0);

    // Expired service window
    db.declinedPhones.clear();
    const hWin = makeHarness(db);
    const expRes = await hWin.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'de1',
      messageId: 'me1',
      createdDatetime: '2026-12-25T00:00:00.000Z',
    });
    assert.equal(expRes.jsonBody.serviceWindowEligible, false);
    assert.equal(hWin.sentWhatsApp.length, 0);

    // WhatsApp global kill switch disabled
    const hOff = makeHarness(db, {
      env: { WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false', TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false' },
    });
    const offRes = await hOff.sendInbound({
      phone: '+919876543210',
      text: 'JOIN',
      deliveryId: 'do1',
      messageId: 'mo1',
    });
    assert.equal(offRes.jsonBody.notificationsDisabled, true);
    assert.equal(hOff.sentWhatsApp.length, 0);
    assert.equal(db.getContext('9876543210'), undefined);
  });

  it('10. keeps P1.1 Cal.id alerts, registries, Telegram formatting, and eligibility validator intact', async () => {
    assert.equal(REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length, 8);
    assert.equal(DOWNLINE_TELEGRAM_WORKFLOWS.length, 3);
    assert.equal(isLeadWhatsAppWorkflowId('conversion_reply'), true);
    assert.equal(isDownlineTelegramWorkflowId('conversion_sponsor_discussion_dl'), true);
    assert.equal(isDownlineTelegramWorkflowId('conversion_ready_to_join_dl'), true);

    assert.deepEqual(parseProprietorDownlineId({ PROPRIETOR_DOWNLINE_ID: '42' }), {
      downlineId: 42,
      configured: true,
      error: null,
    });

    const calIdMsg = formatDownlineTelegramMessage('crestline_booking_confirmation_dl', {
      bookingType: 'cal_id',
      participantName: 'Asha',
      participantMobile: '+91 9876543210',
      participantEmail: 'asha@example.com',
      eventName: '1-on-1',
      eventDateTime: '28 Dec, 4:00 PM',
      bookingRef: 'CAL123',
      sponsorName: 'Priya',
      eventDate: '28 Dec',
      eventTime: '4:00 PM',
      meetingPlatform: 'Google Meet',
    });
    assert.match(calIdMsg.text, /New One-to-One Meeting Scheduled/);

    const opt1Tg = formatDownlineTelegramMessage('conversion_sponsor_discussion_dl', {
      prospectName: '<Asha & Co>',
      prospectContact: '+91 9876543210',
    });
    assert.match(opt1Tg.text, /Sponsor Discussion Requested/);
    assert.match(opt1Tg.text, /&lt;Asha &amp; Co&gt;/);

    const opt2Tg = formatDownlineTelegramMessage('conversion_ready_to_join_dl', {
      prospectName: 'Asha Patel',
      prospectContact: '+91 9876543210',
    });
    assert.match(opt2Tg.text, /High-Intent Prospect — Ready to Join/);

    const db = createMockDb();
    db.downlines.push(makeDownline(10, 'Priya Sharma', 'DL10', '919811112222'));
    const job: WhatsAppOutboundJobRow = {
      id: 77,
      job_key: 'conversion_ready_to_join_dl:conv:j1',
      channel: 'telegram',
      recipient_role: 'downline',
      workflow: 'conversion_ready_to_join_dl',
      lead_id: 1,
      webinar_registration_id: null,
      downline_id: 10,
      phone_key: '',
      destination_phone: '',
      recipient_name: 'Priya Sharma',
      payload: { variables: { prospectName: 'Asha', prospectContact: '+91 9876543210' } },
      status: 'pending',
      provider: 'telegram',
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: '2026-12-27T06:00:00.000Z',
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: '2026-12-27T06:00:00.000Z',
      updated_at: '2026-12-27T06:00:00.000Z',
    };
    const decision = await validateTransactionalJobEligibility(job, db.runner, {
      checkDownlineTelegramEligible: async () => ({
        allowed: true,
        reasonCode: null,
        reasonMessage: null,
      }),
    });
    assert.deepEqual(decision, { action: 'dispatch' });
  });

  it('11. protects active conversion contexts in retention review and rolls back atomically on DB failure', async () => {
    const nowIso = '2026-12-27T06:00:00.000Z';
    const activeDecision = evaluateWebhookEventRetention(
      {
        id: 1,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: { status: 'active' },
      },
      { assessedAtMs: Date.parse(nowIso) }
    );
    assert.ok(activeDecision.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'));

    // Active context with valid future expiry remains protected; once expired it MUST NOT remain unresolved.
    const activeWithExpiry = {
      status: 'active',
      journeyExpiresAtIso: '2026-12-28T06:00:00.000Z',
      serviceWindowExpiresAtIso: '2026-12-28T06:00:00.000Z',
    };
    const stillActive = evaluateWebhookEventRetention(
      {
        id: 10,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: activeWithExpiry,
      },
      { assessedAtMs: Date.parse('2026-12-27T12:00:00.000Z') }
    );
    assert.ok(stillActive.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'));

    const expired25h = evaluateWebhookEventRetention(
      {
        id: 11,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: activeWithExpiry,
      },
      { assessedAtMs: Date.parse('2026-12-28T07:00:00.000Z') }
    );
    assert.ok(!expired25h.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'));
    assert.equal(expired25h.classification, 'not_yet_eligible');

    const expired31d = evaluateWebhookEventRetention(
      {
        id: 12,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: activeWithExpiry,
      },
      { assessedAtMs: Date.parse(nowIso) + 31 * 24 * 60 * 60 * 1000 }
    );
    assert.equal(expired31d.classification, 'eligible_for_admin_review');

    const erasedDecision = evaluateWebhookEventRetention(
      {
        id: 2,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'ignored',
        processedAt: nowIso,
        recoveryPayload: { kind: 'wanotifier_conversion', status: 'erased', redacted: true },
      },
      { assessedAtMs: Date.parse(nowIso) }
    );
    assert.ok(!erasedDecision.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'));

    // Verify BEGIN / ROLLBACK behavior when job insert fails inside a pool-like runner
    const txEvents: string[] = [];
    let contextStatus: 'active' | 'completed' = 'active';
    const txClient: QueryRunner & { release: () => void } = {
      release: () => txEvents.push('RELEASE'),
      async query<T extends Record<string, unknown>>(text: string): Promise<{ rows: T[]; rowCount: number }> {
        const c = text.trim();
        if (c === 'BEGIN' || c === 'COMMIT' || c === 'ROLLBACK') {
          txEvents.push(c);
          if (c === 'ROLLBACK') contextStatus = 'active';
          return { rows: [], rowCount: 0 };
        }
        if (/SELECT recovery_payload/i.test(c)) {
          return {
            rows: [
              {
                recovery_payload: {
                  journeyId: 'j-tx-1',
                  phoneKey: '9876543210',
                  rawPhone: '+919876543210',
                  leadId: 1,
                  leadName: 'Asha',
                  downlineId: 10,
                  sponsorCode: 'DL10',
                  sourceEventId: 'del-1',
                  sourceMessageId: 'msg-1',
                  inboundTimestampIso: nowIso,
                  serviceWindowExpiresAtIso: '2026-12-28T06:00:00.000Z',
                  journeyExpiresAtIso: '2026-12-28T06:00:00.000Z',
                  status: contextStatus,
                  selectedOption: null,
                  outcome: null,
                  createdAtIso: nowIso,
                  updatedAtIso: nowIso,
                },
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (/UPDATE webhook_events/i.test(c)) {
          contextStatus = 'completed';
          return { rows: [{ id: 1 } as unknown as T], rowCount: 1 };
        }
        if (/SELECT \* FROM downlines/i.test(c)) {
          return { rows: [makeDownline(10, 'Priya', 'DL10', '919811112222') as unknown as T], rowCount: 1 };
        }
        if (/INSERT INTO whatsapp_outbound_jobs/i.test(c)) {
          throw new Error('SIMULATED_JOB_FAILURE');
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const poolLike = {
      connect: async () => txClient,
      query: txClient.query.bind(txClient),
    } as unknown as QueryRunner;

    await assert.rejects(
      handleInboundConversionMessage(
        {
          phoneKey: '9876543210',
          rawPhone: '+919876543210',
          inboundTexts: ['1'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: 'del-tx-1',
          messageId: 'msg-tx-1',
          serviceWindow: {
            isAuthenticatedInbound: true,
            sourceEventId: 'del-tx-1',
            sourceMessageId: 'msg-tx-1',
            inboundTimestampIso: nowIso,
            inboundTimestampSource: 'data.message.created_datetime',
            serviceWindowExpiresAtIso: '2026-12-28T06:00:00.000Z',
            replyPurpose: 'requested_conversion_reply',
          },
          nowMs: Date.parse(nowIso),
        },
        {
          runner: poolLike,
          getNowMs: () => Date.parse(nowIso),
          checkDownlineTelegramEligible: async () => ({
            allowed: true,
            reasonCode: null,
            reasonMessage: null,
          }),
        }
      ),
      /SIMULATED_JOB_FAILURE/
    );
    assert.ok(txEvents.includes('BEGIN'));
    assert.ok(txEvents.includes('ROLLBACK'));
    assert.ok(!txEvents.includes('COMMIT'));
    assert.equal(contextStatus, 'active');
  });

  it('12. marks failed conversion webhook non-recoverable for funnel-link cron while preserving retry metadata', async () => {
    const secret = 'test-webhook-secret-value-123456';
    const nowMs = Date.parse('2026-12-27T06:00:00.000Z');
    const savedUpdates: Array<{ status: WebhookEventStatus; replacementRecoveryPayload?: unknown }> = [];

    const handler = createWaNotifierWebhookHandler({
      getWebhookSecret: () => secret,
      getNowMs: () => nowMs,
      getEnv: () => ({ WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true' }),
      claimEvent: async () => ({ claimed: true, id: 701 }),
      claimLogicalMessageKey: async () => ({ claimed: true, winnerDeliveryId: 'del-conv-fail' }),
      acquireDispatchFence: async () => true,
      updateEventStatus: async (_id, upd) => {
        savedUpdates.push({
          status: upd.status,
          replacementRecoveryPayload: upd.replacementRecoveryPayload,
        });
        return true;
      },
      upsertWhatsAppReferral: async () => true,
      findWhatsAppReferralByPhone: async () => null,
      recordOptOut: async () => true,
      clearOptOut: async () => true,
      suppressPendingJobs: async () => 0,
      checkConsent: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      handleConversionMessage: async () => {
        throw new Error('INJECTED_CONVERSION_TX_ERROR');
      },
    });

    const rawBody = Buffer.from(
      JSON.stringify({
        event: 'message.received',
        data: {
          contact: { whatsapp_number: '+919876543210', subscription: 'subscribed' },
          message: {
            wa_message_id: 'wamid-conv-fail',
            created_datetime: new Date(nowMs - 60_000).toISOString(),
            type: 'text',
            text: { body: '1' },
          },
        },
      }),
      'utf8'
    );
    const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    let statusCode = 200;
    let body: Record<string, unknown> = {};
    await handler(
      {
        headers: {
          'x-notifier-signature': sig,
          'x-notifier-event': 'message.received',
          'x-notifier-delivery-id': 'del-conv-fail',
        },
        body: rawBody,
      } as unknown as Request,
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: Record<string, unknown>) {
          body = payload;
          return this;
        },
      } as unknown as Response
    );

    assert.equal(statusCode, 500);
    assert.equal(body.ok, false);
    assert.equal(savedUpdates.length, 1);
    assert.equal(savedUpdates[0].status, 'failed');
    const payload = savedUpdates[0].replacementRecoveryPayload as Record<string, unknown>;
    assert.equal(payload.recoverable, false);
    assert.equal(payload.conversionRetryable, true);
    assert.equal(payload.dispatchState, 'pending');
    assert.equal(payload.dispatchOwner, null);
    assert.equal((payload.serviceWindow as Record<string, unknown>).replyPurpose, 'requested_conversion_reply');
    assert.equal((payload.audit as Record<string, unknown>).replyPurpose, 'requested_conversion_reply');
  });
});
