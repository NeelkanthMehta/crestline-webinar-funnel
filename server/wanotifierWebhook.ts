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
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
} from './db.ts';
import { sendWhatsAppNotification } from './whatsapp.ts';
import { sanitizeErrorText } from './whatsappHttp.ts';

interface InboundRecoveryPayload {
  phoneKey: string;
  rawPhone: string;
  parsedRefId: string;
  optAction: 'opt_out' | 'opt_in' | null;
}

export interface WaNotifierWebhookDeps {
  getWebhookSecret?: () => string | undefined;
  isProduction?: () => boolean;
  getAppUrl?: () => string | undefined;
  claimEvent?: typeof claimDurableWebhookEvent;
  updateEventStatus?: typeof updateDurableWebhookEventStatus;
  findRecoverableEvents?: typeof findRecoverableWebhookEvents;
  claimRecoverableEvent?: typeof claimRecoverableWebhookEvent;
  upsertWhatsAppReferral?: (rawPhone: string, rawRefId: string) => Promise<boolean | void>;
  findWhatsAppReferralByPhone?: (rawPhone: string) => Promise<string | null>;
  recordOptOut?: (rawPhone: string, source?: string, reason?: string) => Promise<boolean | void>;
  clearOptOut?: (rawPhone: string) => Promise<boolean | void>;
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

function extractContactSubscriptionStatus(
  records: Array<Record<string, unknown>>
): 'subscribed' | 'unsubscribed' | null {
  for (const record of records) {
    const raw = record.status;
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      if (normalized === 'subscribed' || normalized === 'unsubscribed') {
        return normalized;
      }
    }
    const contact = record.contact;
    if (contact && typeof contact === 'object' && !Array.isArray(contact)) {
      const nested = (contact as Record<string, unknown>).status;
      if (typeof nested === 'string') {
        const normalized = nested.trim().toLowerCase();
        if (normalized === 'subscribed' || normalized === 'unsubscribed') {
          return normalized;
        }
      }
    }
  }
  return null;
}

async function processInboundMessagePayload(
  input: InboundRecoveryPayload,
  deps: {
    upsertReferral: (rawPhone: string, rawRefId: string) => Promise<boolean | void>;
    findReferral: (rawPhone: string) => Promise<string | null>;
    recordOptOut: (rawPhone: string, source?: string, reason?: string) => Promise<boolean | void>;
    clearOptOut: (rawPhone: string) => Promise<boolean | void>;
    notifyWhatsApp: typeof sendWhatsAppNotification;
    getAppUrl: () => string | undefined;
  }
): Promise<{
  optedOut: boolean;
  effectiveRefId: string;
  templateSent: boolean;
  errorDetails: string | null;
}> {
  if (input.optAction === 'opt_out') {
    await deps.recordOptOut(input.rawPhone, 'inbound_keyword', 'STOP');
    return {
      optedOut: true,
      effectiveRefId: 'OPT_OUT',
      templateSent: false,
      errorDetails: null,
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

  const trackedUrl = buildTrackedFunnelUrl(input.phoneKey, effectiveRefId, deps.getAppUrl());
  const sendResult = await deps.notifyWhatsApp({
    workflow: 'funnel_link_reply',
    destinationPhone: input.phoneKey,
    recipientName: 'Prospect',
    variables: {
      recipientName: 'Prospect',
      trackedUrl,
    },
  });

  return {
    optedOut: false,
    effectiveRefId,
    templateSent: sendResult.accepted,
    errorDetails: sendResult.accepted
      ? null
      : sanitizeErrorText(
          `${sendResult.errorCode || 'OUTBOUND_FAILED'}: ${sendResult.errorMessage || 'Send rejected'}`
        ).slice(0, 300),
  };
}

export function createWaNotifierWebhookHandler(deps: WaNotifierWebhookDeps = {}) {
  const getWebhookSecret = deps.getWebhookSecret ?? (() => process.env.WANOTIFIER_WEBHOOK_SECRET);
  const isProduction = deps.isProduction ?? (() => process.env.NODE_ENV === 'production');
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);
  const claimEvent = deps.claimEvent ?? claimDurableWebhookEvent;
  const updateEventStatus = deps.updateEventStatus ?? updateDurableWebhookEventStatus;
  const upsertReferral = deps.upsertWhatsAppReferral ?? upsertWhatsAppReferral;
  const findReferral = deps.findWhatsAppReferralByPhone ?? findWhatsAppReferralByPhone;
  const recordOptOut = deps.recordOptOut ?? recordWhatsAppOptOut;
  const clearOptOut = deps.clearOptOut ?? clearWhatsAppOptOut;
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
    const messageId = extractAiSensyMessageId(inboundRecords);
    const headerDeliveryId = firstHeaderValue(req.headers['x-notifier-delivery-id']);
    const fallbackDigest = rawBody
      ? crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 32)
      : crypto
          .createHash('sha256')
          .update(JSON.stringify(payload))
          .digest('hex')
          .slice(0, 32);
    const deliveryId =
      headerDeliveryId || (messageId ? `msg:${messageId}` : `hash:${fallbackDigest}`);

    const phoneCandidate = extractAiSensyPhone(inboundRecords);
    const { refId: parsedRefId, messageText } = extractAiSensyReferral(inboundRecords);
    const inboundTexts = extractAiSensyMessageTexts(inboundRecords);
    const optAction = detectInboundOptAction(inboundTexts);
    const isOutboundOrStatus = isNonInboundAiSensyWebhook(allRecords, parsedRefId, messageText);
    const isInboundMessageEvent = eventType === 'message.received' && !isOutboundOrStatus;

    const recoveryPayload: InboundRecoveryPayload | null =
      isInboundMessageEvent && phoneCandidate
        ? {
            phoneKey: phoneCandidate.phoneKey,
            rawPhone: phoneCandidate.rawPhone,
            parsedRefId,
            optAction,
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
        const subStatus = extractContactSubscriptionStatus(allRecords);
        let reactivationBlocked = false;
        if (phoneCandidate && subStatus === 'unsubscribed') {
          await recordOptOut(
            phoneCandidate.rawPhone,
            `wanotifier_${eventType}`,
            'contact_status_unsubscribed'
          );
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

      const outcome = await processInboundMessagePayload(
        {
          phoneKey: phoneCandidate.phoneKey,
          rawPhone: phoneCandidate.rawPhone,
          parsedRefId,
          optAction,
        },
        {
          upsertReferral,
          findReferral,
          recordOptOut,
          clearOptOut,
          notifyWhatsApp,
          getAppUrl,
        }
      );

      if (outcome.optedOut) {
        await updateEventStatus(claim.id, {
          status: 'processed',
          phoneKey: phoneCandidate.phoneKey,
          refId: 'OPT_OUT',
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

      await updateEventStatus(claim.id, {
        status: outcome.templateSent ? 'processed' : 'failed',
        phoneKey: phoneCandidate.phoneKey,
        refId: outcome.effectiveRefId,
        errorDetails: outcome.errorDetails,
      });

      res.status(200).json({
        ok: true,
        event: eventType,
        deliveryId,
        ref: outcome.effectiveRefId,
        templateSent: outcome.templateSent,
        ...(outcome.templateSent ? {} : { queuedForRecovery: true }),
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
  return {
    phoneKey: rec.phoneKey,
    rawPhone: rec.rawPhone,
    parsedRefId,
    optAction,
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
  const syncContactSubscription = deps.syncContactSubscription ?? syncProviderContactSubscription;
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
      const outcome = await processInboundMessagePayload(recoveryInput, {
        upsertReferral,
        findReferral,
        recordOptOut,
        clearOptOut,
        notifyWhatsApp,
        getAppUrl,
      });

      if (outcome.optedOut || outcome.templateSent) {
        await updateEventStatus(row.id, {
          status: 'processed',
          phoneKey: recoveryInput.phoneKey,
          refId: outcome.effectiveRefId,
          errorDetails: null,
        });
        recovered += 1;
      } else {
        await updateEventStatus(row.id, {
          status: 'failed',
          phoneKey: recoveryInput.phoneKey,
          refId: outcome.effectiveRefId,
          errorDetails: outcome.errorDetails,
        });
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
