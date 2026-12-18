import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  buildTrackedFunnelUrl,
  collectInboundRecords,
  collectWebhookRecords,
  detectInboundOptAction,
  extractAiSensyMessageId,
  extractAiSensyMessageTexts,
  extractAiSensyPhone,
  extractAiSensyReferral,
  isNonInboundAiSensyWebhook,
  webhookText,
} from './aisensyWebhook.ts';
import {
  claimDurableWebhookEvent,
  claimRecoverableWebhookEvent,
  clearWhatsAppOptOut,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  normalizePhoneKey,
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
} from './db.ts';
import { sendWhatsAppNotification, type WhatsAppSendResult } from './whatsapp.ts';
import { sanitizeErrorText } from './whatsappHttp.ts';
import { suppressPendingJobsForPhone } from './whatsappScheduler.ts';

const DEFAULT_OUTBOUND_WAIT_BUDGET_MS = 6_500;

interface InboundRecoveryPayload {
  phoneKey: string;
  rawPhone: string;
  recipientName?: string;
  parsedRefId: string;
  optAction: 'opt_out' | 'opt_in' | null;
  deliveryId?: string;
}

export interface WaNotifierWebhookDeps {
  getWebhookSecret?: () => string | undefined;
  isProduction?: () => boolean;
  getAppUrl?: () => string | undefined;
  outboundWaitBudgetMs?: number;
  claimEvent?: typeof claimDurableWebhookEvent;
  updateEventStatus?: typeof updateDurableWebhookEventStatus;
  findRecoverableEvents?: typeof findRecoverableWebhookEvents;
  claimRecoverableEvent?: typeof claimRecoverableWebhookEvent;
  upsertWhatsAppReferral?: (rawPhone: string, rawRefId: string) => Promise<boolean | void>;
  findWhatsAppReferralByPhone?: (rawPhone: string) => Promise<string | null>;
  recordOptOut?: (rawPhone: string, source?: string, reason?: string) => Promise<boolean | void>;
  clearOptOut?: (rawPhone: string) => Promise<boolean | void>;
  suppressPendingJobs?: (rawPhone: string, reason: string) => Promise<number | void>;
  syncContactSubscription?: typeof syncProviderContactSubscription;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
}

function firstHeaderValue(value: unknown): string {
  if (Array.isArray(value)) return String(value[0] || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

function extractRawBodyBuffer(req: Request): Buffer | null {
  if (Buffer.isBuffer(req.body)) return req.body;
  const rawCandidate = (req as { rawBody?: unknown }).rawBody;
  if (Buffer.isBuffer(rawCandidate)) return rawCandidate;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  return null;
}

export function verifyWaNotifierSignature(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string
): boolean {
  const cleanedSig = signatureHeader.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanedSig)) return false;

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(cleanedSig, 'utf8');
  return (
    expectedBuf.length === providedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, providedBuf)
  );
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractWaNotifierContactObject(
  payloadRecord: Record<string, unknown>
): Record<string, unknown> | null {
  const data = asObjectRecord(payloadRecord.data);
  // Strictly read current contact state (never previous_contact).
  return asObjectRecord(data?.contact) ?? asObjectRecord(payloadRecord.contact);
}

function extractWaNotifierMessageObject(
  payloadRecord: Record<string, unknown>
): Record<string, unknown> | null {
  const data = asObjectRecord(payloadRecord.data);
  return asObjectRecord(data?.message) ?? asObjectRecord(payloadRecord.message);
}

function normalizeSubscriptionString(raw: unknown): 'subscribed' | 'unsubscribed' | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'subscribed' || normalized === 'unsubscribed') {
    return normalized;
  }
  return null;
}

function extractContactSubscriptionStatus(
  payloadRecord: Record<string, unknown>,
  records: Array<Record<string, unknown>>
): 'subscribed' | 'unsubscribed' | null {
  const contactObj = extractWaNotifierContactObject(payloadRecord);
  if (contactObj) {
    const sub =
      normalizeSubscriptionString(contactObj.subscription) ??
      normalizeSubscriptionString(contactObj.status);
    if (sub) return sub;
  }

  for (const record of records) {
    if (record.previous_contact !== undefined && Object.keys(record).length === 1) continue;
    const sub =
      normalizeSubscriptionString(record.subscription) ??
      normalizeSubscriptionString(record.status);
    if (sub) return sub;
    const nestedContact = asObjectRecord(record.contact);
    if (nestedContact) {
      const nestedSub =
        normalizeSubscriptionString(nestedContact.subscription) ??
        normalizeSubscriptionString(nestedContact.status);
      if (nestedSub) return nestedSub;
    }
  }
  return null;
}

function extractWaNotifierContactName(payloadRecord: Record<string, unknown>): string {
  const contactObj = extractWaNotifierContactObject(payloadRecord);
  if (!contactObj) return 'Prospect';
  const first = typeof contactObj.first_name === 'string' ? contactObj.first_name.trim() : '';
  const last = typeof contactObj.last_name === 'string' ? contactObj.last_name.trim() : '';
  const full = [first, last].filter(Boolean).join(' ').trim();
  return full ? full.slice(0, 120) : 'Prospect';
}

function normalizePhoneFromRecord(
  record: Record<string, unknown> | null,
  keys: readonly string[]
): { phoneKey: string; rawPhone: string } | null {
  if (!record) return null;
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === 'string' || (typeof raw === 'number' && Number.isFinite(raw))) {
      const rawPhone = String(raw).trim();
      const phoneKey = normalizePhoneKey(rawPhone);
      if (phoneKey) return { phoneKey, rawPhone };
    }
  }
  return null;
}

function extractWaNotifierPhone(
  eventType: string,
  payloadRecord: Record<string, unknown>,
  inboundRecords: Array<Record<string, unknown>>
): { phoneKey: string; rawPhone: string } | null {
  const contactObj = extractWaNotifierContactObject(payloadRecord);
  const messageObj = extractWaNotifierMessageObject(payloadRecord);

  if (eventType === 'contact.created' || eventType === 'contact.updated') {
    const fromContact = normalizePhoneFromRecord(contactObj, [
      'whatsapp_number',
      'wa_number',
      'phone_number',
      'phone',
      'whatsapp_phone',
    ]);
    if (fromContact) return fromContact;
  }

  const fromMsg = normalizePhoneFromRecord(messageObj, ['from', 'wa_id', 'phone_number', 'phone']);
  if (fromMsg) return fromMsg;

  const fromContact = normalizePhoneFromRecord(contactObj, [
    'whatsapp_number',
    'wa_number',
    'phone_number',
    'phone',
    'whatsapp_phone',
  ]);
  if (fromContact) return fromContact;

  return extractAiSensyPhone(inboundRecords);
}

function extractWaNotifierMessageId(
  payloadRecord: Record<string, unknown>,
  inboundRecords: Array<Record<string, unknown>>
): string {
  const msgObj = extractWaNotifierMessageObject(payloadRecord);
  for (const candidate of [
    msgObj?.wa_message_id,
    msgObj?.message_id,
    msgObj?.id,
    payloadRecord.wa_message_id,
    payloadRecord.message_id,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 128);
    }
  }
  return extractAiSensyMessageId(inboundRecords);
}

function extractWaNotifierMessageTexts(
  payloadRecord: Record<string, unknown>,
  inboundRecords: Array<Record<string, unknown>>
): string[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  const addText = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        texts.push(trimmed);
      }
    }
  };

  const msgObj = extractWaNotifierMessageObject(payloadRecord);
  if (msgObj) {
    const nestedMsg = asObjectRecord(msgObj.message);
    const nestedText = asObjectRecord(msgObj.text);
    addText(nestedMsg?.body);
    addText(nestedText?.body);
    addText(msgObj.body);
    addText(msgObj.text);
  }

  for (const fallback of extractAiSensyMessageTexts(inboundRecords)) {
    addText(fallback);
  }
  return texts;
}

function classifyOutboundOutcome(sendResult: WhatsAppSendResult): {
  templateSent: boolean;
  suppressed: boolean;
  reconciliationRequired: boolean;
  queuedForRecovery: boolean;
  eventStatus: 'processed' | 'failed';
  clearRecoveryPayload: boolean;
  errorDetails: string | null;
} {
  if (sendResult.accepted) {
    return {
      templateSent: true,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      errorDetails: null,
    };
  }

  if (sendResult.state === 'suppressed_opt_out' || sendResult.state === 'suppressed_no_consent') {
    return {
      templateSent: false,
      suppressed: true,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      errorDetails: sendResult.errorCode || sendResult.state,
    };
  }

  const errorDetails = sanitizeErrorText(
    `${sendResult.errorCode || 'OUTBOUND_FAILED'}: ${sendResult.errorMessage || 'Send rejected'}`
  ).slice(0, 300);

  if (sendResult.state === 'uncertain_timeout' || !sendResult.retryable) {
    return {
      templateSent: false,
      suppressed: false,
      reconciliationRequired: sendResult.reconciliationRequired,
      queuedForRecovery: false,
      eventStatus: 'failed',
      clearRecoveryPayload: true,
      errorDetails,
    };
  }

  return {
    templateSent: false,
    suppressed: false,
    reconciliationRequired: false,
    queuedForRecovery: true,
    eventStatus: 'failed',
    clearRecoveryPayload: false,
    errorDetails,
  };
}

async function prepareInboundMessageState(
  input: InboundRecoveryPayload,
  deps: {
    upsertReferral: (rawPhone: string, rawRefId: string) => Promise<boolean | void>;
    findReferral: (rawPhone: string) => Promise<string | null>;
    recordOptOut: (rawPhone: string, source?: string, reason?: string) => Promise<boolean | void>;
    clearOptOut: (rawPhone: string) => Promise<boolean | void>;
  }
): Promise<{
  optedOut: boolean;
  effectiveRefId: string;
}> {
  if (input.optAction === 'opt_out') {
    await deps.recordOptOut(input.rawPhone, 'inbound_keyword', 'STOP');
    return {
      optedOut: true,
      effectiveRefId: 'OPT_OUT',
    };
  }

  if (input.optAction === 'opt_in') {
    await deps.clearOptOut(input.rawPhone);
  }

  let effectiveRefId = input.parsedRefId;
  if (effectiveRefId !== 'DIRECT') {
    await deps.upsertReferral(input.rawPhone, effectiveRefId);
  } else {
    const existingRef = await deps.findReferral(input.phoneKey);
    if (existingRef) {
      effectiveRefId = existingRef;
    }
  }

  return {
    optedOut: false,
    effectiveRefId,
  };
}

async function dispatchInboundFunnelReply(
  input: InboundRecoveryPayload,
  effectiveRefId: string,
  deps: {
    notifyWhatsApp: typeof sendWhatsAppNotification;
    getAppUrl: () => string | undefined;
  }
): Promise<ReturnType<typeof classifyOutboundOutcome>> {
  const recipientName = (input.recipientName || '').trim() || 'Prospect';
  const trackedUrl = buildTrackedFunnelUrl(input.phoneKey, effectiveRefId, deps.getAppUrl());
  const sendResult = await deps.notifyWhatsApp({
    workflow: 'funnel_link_reply',
    destinationPhone: input.phoneKey,
    recipientName,
    jobKey: input.deliveryId ? `webhook:wanotifier:${input.deliveryId}` : undefined,
    variables: {
      recipientName,
      trackedUrl,
    },
  });

  return classifyOutboundOutcome(sendResult);
}

export function createWaNotifierWebhookHandler(deps: WaNotifierWebhookDeps = {}) {
  const getWebhookSecret = deps.getWebhookSecret ?? (() => process.env.WANOTIFIER_WEBHOOK_SECRET);
  const isProduction = deps.isProduction ?? (() => process.env.NODE_ENV === 'production');
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);
  const outboundWaitBudgetMs = Math.max(
    50,
    Math.min(9_000, deps.outboundWaitBudgetMs ?? DEFAULT_OUTBOUND_WAIT_BUDGET_MS)
  );
  const claimEvent = deps.claimEvent ?? claimDurableWebhookEvent;
  const updateEventStatus = deps.updateEventStatus ?? updateDurableWebhookEventStatus;
  const upsertReferral = deps.upsertWhatsAppReferral ?? upsertWhatsAppReferral;
  const findReferral = deps.findWhatsAppReferralByPhone ?? findWhatsAppReferralByPhone;
  const recordOptOut = deps.recordOptOut ?? recordWhatsAppOptOut;
  const clearOptOut = deps.clearOptOut ?? clearWhatsAppOptOut;
  const suppressPendingJobs =
    deps.suppressPendingJobs ??
    (deps.recordOptOut
      ? async () => 0
      : async (rawPhone: string, reason: string) => {
          if (!(process.env.DATABASE_URL || '').trim()) return 0;
          return suppressPendingJobsForPhone(rawPhone, reason);
        });
  const syncContactSubscription = deps.syncContactSubscription ?? syncProviderContactSubscription;
  const notifyWhatsApp = deps.sendWhatsAppNotification ?? sendWhatsAppNotification;

  return async (req: Request, res: Response): Promise<void> => {
    const rawBody = extractRawBodyBuffer(req);
    const configuredSecret = (getWebhookSecret() || '').trim();

    if (!configuredSecret && isProduction()) {
      console.error('[WANotifier Webhook] WANOTIFIER_WEBHOOK_SECRET is missing in production.');
      res.status(503).json({ ok: false, error: 'WANOTIFIER_WEBHOOK_SECRET is not configured.' });
      return;
    }

    if (configuredSecret) {
      if (!rawBody) {
        res.status(400).json({ ok: false, error: 'Raw request body is required for verification.' });
        return;
      }
      const signatureHeader = firstHeaderValue(req.headers['x-notifier-signature']);
      if (!signatureHeader) {
        console.warn('[WANotifier Webhook] Rejected request with missing X-Notifier-Signature.');
        res.status(401).json({ ok: false, error: 'Missing webhook signature.' });
        return;
      }
      if (!verifyWaNotifierSignature(rawBody, signatureHeader, configuredSecret)) {
        console.warn('[WANotifier Webhook] Rejected request with invalid X-Notifier-Signature.');
        res.status(401).json({ ok: false, error: 'Invalid webhook signature.' });
        return;
      }
    }

    let payload: unknown = null;
    if (rawBody) {
      const rawText = rawBody.toString('utf8').trim();
      if (!rawText) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
      try {
        payload = JSON.parse(rawText);
      } catch {
        console.warn('[WANotifier Webhook] Rejected malformed JSON payload.');
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
    } else if (req.body && typeof req.body === 'object') {
      payload = req.body;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
      return;
    }

    const payloadRecord = payload as Record<string, unknown>;
    const headerEvent = firstHeaderValue(req.headers['x-notifier-event']).toLowerCase();
    const bodyEvent = webhookText([payloadRecord], ['event', 'type', 'event_type']).toLowerCase();
    const eventType = headerEvent || bodyEvent || 'unknown';

    const allRecords = collectWebhookRecords(payload);
    const inboundRecords = collectInboundRecords(payload);
    const messageId = extractWaNotifierMessageId(payloadRecord, inboundRecords);
    const headerDeliveryId = firstHeaderValue(req.headers['x-notifier-delivery-id']);
    const fallbackDigest = rawBody
      ? crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 32)
      : crypto
          .createHash('sha256')
          .update(JSON.stringify(payload))
          .digest('hex')
          .slice(0, 32);
    if (!headerDeliveryId) {
      console.warn(
        `[WANotifier Webhook] Missing X-Notifier-Delivery-Id header for event=${eventType}; using deterministic fallback key.`
      );
    }
    const deliveryId =
      headerDeliveryId || (messageId ? `msg:${messageId}` : `hash:${fallbackDigest}`);

    const phoneCandidate = extractWaNotifierPhone(eventType, payloadRecord, inboundRecords);
    const wanotifierTexts = extractWaNotifierMessageTexts(payloadRecord, inboundRecords);
    const { refId: fallbackRefId, messageText: fallbackMsgText } =
      extractAiSensyReferral(inboundRecords);
    let parsedRefId = fallbackRefId;
    if (parsedRefId === 'DIRECT') {
      const explicitExtracted = extractAiSensyReferral([{ message: wanotifierTexts }]);
      if (explicitExtracted.refId !== 'DIRECT') {
        parsedRefId = explicitExtracted.refId;
      }
    }
    const messageText = wanotifierTexts.join(' ') || fallbackMsgText;
    const inboundTexts = wanotifierTexts.length > 0 ? wanotifierTexts : extractAiSensyMessageTexts(inboundRecords);
    const optAction = detectInboundOptAction(inboundTexts);
    const isOutboundOrStatus = isNonInboundAiSensyWebhook(allRecords, parsedRefId, messageText);
    const isInboundMessageEvent = eventType === 'message.received' && !isOutboundOrStatus;
    const contactName = extractWaNotifierContactName(payloadRecord);
    const contactSubStatus = extractContactSubscriptionStatus(payloadRecord, allRecords);

    const recoveryPayload: InboundRecoveryPayload | null =
      isInboundMessageEvent && phoneCandidate
        ? {
            phoneKey: phoneCandidate.phoneKey,
            rawPhone: phoneCandidate.rawPhone,
            recipientName: contactName,
            parsedRefId,
            optAction,
            deliveryId,
          }
        : null;

    let claim: Awaited<ReturnType<typeof claimDurableWebhookEvent>>;
    try {
      claim = await claimEvent({
        provider: 'wanotifier',
        deliveryId,
        eventType,
        phoneKey: phoneCandidate?.phoneKey ?? null,
        refId: parsedRefId,
        recoveryPayload,
      });
    } catch (err) {
      console.error(
        `[WANotifier Webhook] Database persistence failed for delivery=${deliveryId}: ${sanitizeErrorText((err as Error).message)}`
      );
      res.status(500).json({ ok: false, error: 'Failed to persist webhook event.' });
      return;
    }

    if (!claim.claimed) {
      console.info(
        `[WANotifier Webhook] Deduplicated delivery=${deliveryId} event=${eventType} status=${claim.existingStatus}`
      );
      res.status(200).json({
        ok: true,
        duplicate: true,
        event: eventType,
        deliveryId,
        status: claim.existingStatus,
      });
      return;
    }

    try {
      if (eventType === 'contact.created' || eventType === 'contact.updated') {
        const subStatus = contactSubStatus;
        let reactivationBlocked = false;
        if (phoneCandidate && subStatus === 'unsubscribed') {
          await recordOptOut(
            phoneCandidate.rawPhone,
            `wanotifier_${eventType}`,
            'contact_status_unsubscribed'
          );
          await suppressPendingJobs(phoneCandidate.rawPhone, 'contact_status_unsubscribed');
        } else if (phoneCandidate && subStatus === 'subscribed') {
          const syncOutcome = await syncContactSubscription(
            phoneCandidate.rawPhone,
            'subscribed',
            eventType
          );
          reactivationBlocked = syncOutcome.reactivationBlocked;
        }
        await updateEventStatus(claim.id, {
          status: 'processed',
          phoneKey: phoneCandidate?.phoneKey ?? null,
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          contactSynced: Boolean(phoneCandidate),
          reactivationBlocked,
        });
        return;
      }

      if (!isInboundMessageEvent) {
        await updateEventStatus(claim.id, { status: 'ignored' });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          ignored: true,
        });
        return;
      }

      if (!phoneCandidate) {
        await updateEventStatus(claim.id, {
          status: 'ignored',
          errorDetails: 'phone_not_found',
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          warning: 'phone_not_found',
        });
        return;
      }

      const inboundInput: InboundRecoveryPayload = {
        phoneKey: phoneCandidate.phoneKey,
        rawPhone: phoneCandidate.rawPhone,
        recipientName: contactName,
        parsedRefId,
        optAction,
        deliveryId,
      };

      const stateOutcome = await prepareInboundMessageState(inboundInput, {
        upsertReferral,
        findReferral,
        recordOptOut,
        clearOptOut,
      });

      if (stateOutcome.optedOut) {
        await suppressPendingJobs(phoneCandidate.rawPhone, 'inbound_keyword_stop');
        await updateEventStatus(claim.id, {
          status: 'processed',
          phoneKey: phoneCandidate.phoneKey,
          refId: 'OPT_OUT',
          clearRecoveryPayload: true,
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          optedOut: true,
          templateSent: false,
        });
        return;
      }

      // Sync contact.subscription="unsubscribed" on inbound messages unless user explicitly sent START/RESTART
      if (contactSubStatus === 'unsubscribed' && optAction !== 'opt_in') {
        await recordOptOut(
          phoneCandidate.rawPhone,
          'wanotifier_message_received',
          'contact_status_unsubscribed'
        );
        await suppressPendingJobs(phoneCandidate.rawPhone, 'contact_status_unsubscribed');
        await updateEventStatus(claim.id, {
          status: 'processed',
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: 'RECIPIENT_OPTED_OUT',
          clearRecoveryPayload: true,
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          optedOut: true,
          templateSent: false,
          suppressed: true,
        });
        return;
      }

      const sendPromise = dispatchInboundFunnelReply(
        inboundInput,
        stateOutcome.effectiveRefId,
        { notifyWhatsApp, getAppUrl }
      ).then(async (outcome) => {
        await updateEventStatus(claim.id, {
          status: outcome.eventStatus,
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: outcome.errorDetails,
          clearRecoveryPayload: outcome.clearRecoveryPayload,
        }).catch(() => {});
        return outcome;
      });

      const budgetResult = await Promise.race([
        sendPromise.then((outcome) => ({ timedOut: false as const, outcome })),
        new Promise<{ timedOut: true }>((resolve) =>
          setTimeout(() => resolve({ timedOut: true }), outboundWaitBudgetMs)
        ),
      ]);

      if (budgetResult.timedOut) {
        // DB state & recovery_payload are safely persisted; acknowledge promptly within 10s limit.
        void sendPromise.catch((err) => {
          const errorDetails = sanitizeErrorText((err as Error).message || 'Async outbound failed').slice(0, 300);
          void updateEventStatus(claim.id, {
            status: 'failed',
            errorDetails,
          }).catch(() => {});
        });
        res.status(202).json({
          ok: true,
          accepted: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          processingAsync: true,
        });
        return;
      }

      const { outcome } = budgetResult;
      res.status(200).json({
        ok: true,
        event: eventType,
        deliveryId,
        ref: stateOutcome.effectiveRefId,
        templateSent: outcome.templateSent,
        ...(outcome.suppressed ? { suppressed: true } : {}),
        ...(outcome.reconciliationRequired ? { reconciliationRequired: true } : {}),
        ...(outcome.queuedForRecovery ? { queuedForRecovery: true } : {}),
      });
    } catch (err) {
      const errorDetails = sanitizeErrorText((err as Error).message || 'Processing failed').slice(0, 300);
      console.error(
        `[WANotifier Webhook] Processing failed for delivery=${deliveryId}: ${errorDetails}`
      );
      await updateEventStatus(claim.id, {
        status: 'failed',
        errorDetails,
      }).catch(() => {});
      res.status(500).json({ ok: false, error: 'Failed to process webhook event.' });
    }
  };
}

function parseRecoveryPayload(raw: unknown): InboundRecoveryPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.phoneKey !== 'string' || typeof rec.rawPhone !== 'string') return null;
  const parsedRefId = typeof rec.parsedRefId === 'string' && rec.parsedRefId ? rec.parsedRefId : 'DIRECT';
  const optAction =
    rec.optAction === 'opt_out' || rec.optAction === 'opt_in' ? rec.optAction : null;
  const recipientName =
    typeof rec.recipientName === 'string' && rec.recipientName.trim()
      ? rec.recipientName.trim()
      : 'Prospect';
  const deliveryId =
    typeof rec.deliveryId === 'string' && rec.deliveryId.trim() ? rec.deliveryId.trim() : undefined;
  return {
    phoneKey: rec.phoneKey,
    rawPhone: rec.rawPhone,
    recipientName,
    parsedRefId,
    optAction,
    deliveryId,
  };
}

export async function recoverPendingWaNotifierWebhooks(
  deps: WaNotifierWebhookDeps = {},
  limit = 50
): Promise<{ attempted: number; recovered: number }> {
  const findPending = deps.findRecoverableEvents ?? findRecoverableWebhookEvents;
  const claimPending = deps.claimRecoverableEvent ?? claimRecoverableWebhookEvent;
  const updateEventStatus = deps.updateEventStatus ?? updateDurableWebhookEventStatus;
  const upsertReferral = deps.upsertWhatsAppReferral ?? upsertWhatsAppReferral;
  const findReferral = deps.findWhatsAppReferralByPhone ?? findWhatsAppReferralByPhone;
  const recordOptOut = deps.recordOptOut ?? recordWhatsAppOptOut;
  const clearOptOut = deps.clearOptOut ?? clearWhatsAppOptOut;
  const notifyWhatsApp = deps.sendWhatsAppNotification ?? sendWhatsAppNotification;
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);

  const rows: WebhookEventRow[] = await findPending('wanotifier', limit);
  let attempted = 0;
  let recovered = 0;

  for (const row of rows) {
    const claimed = await claimPending(row.id);
    if (!claimed) continue;
    attempted += 1;

    const recoveryInput = parseRecoveryPayload(row.recovery_payload);
    if (!recoveryInput) {
      await updateEventStatus(row.id, {
        status: 'ignored',
        errorDetails: 'missing_recovery_payload',
      });
      continue;
    }

    try {
      const stateOutcome = await prepareInboundMessageState(
        {
          ...recoveryInput,
          deliveryId: recoveryInput.deliveryId || row.delivery_id,
        },
        {
          upsertReferral,
          findReferral,
          recordOptOut,
          clearOptOut,
        }
      );

      if (stateOutcome.optedOut) {
        await updateEventStatus(row.id, {
          status: 'processed',
          phoneKey: recoveryInput.phoneKey,
          refId: 'OPT_OUT',
          errorDetails: null,
          clearRecoveryPayload: true,
        });
        recovered += 1;
        continue;
      }

      const outcome = await dispatchInboundFunnelReply(
        {
          ...recoveryInput,
          deliveryId: recoveryInput.deliveryId || row.delivery_id,
        },
        stateOutcome.effectiveRefId,
        {
          notifyWhatsApp,
          getAppUrl,
        }
      );

      await updateEventStatus(row.id, {
        status: outcome.eventStatus,
        phoneKey: recoveryInput.phoneKey,
        refId: stateOutcome.effectiveRefId,
        errorDetails: outcome.errorDetails,
        clearRecoveryPayload: outcome.clearRecoveryPayload,
      });

      if (outcome.templateSent) {
        recovered += 1;
      }
    } catch (err) {
      await updateEventStatus(row.id, {
        status: 'failed',
        errorDetails: sanitizeErrorText((err as Error).message || 'Recovery failed').slice(0, 300),
      }).catch(() => {});
    }
  }

  return { attempted, recovered };
}
