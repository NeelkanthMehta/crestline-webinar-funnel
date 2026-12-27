import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  buildTrackedFunnelUrl,
  collectInboundRecords,
  collectWebhookRecords,
  detectInboundOptAction,
  extractInboundMessageId,
  extractInboundMessageTexts,
  extractInboundPhone,
  extractInboundReferral,
  isNonInboundWebhookEvent,
  webhookText,
} from './webhookUtils.ts';
import {
  isUncertainSessionError,
  type CronAttemptBudget,
  type CronExecutionBudget,
} from './cronBudget.ts';
import {
  checkWhatsAppConsentAndSuppression,
  acquireWebhookDispatchFence,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  claimRecoverableWebhookEvent,
  clearWhatsAppOptOut,
  findRecoverableWebhookEvents,
  findWhatsAppReferralByPhone,
  markStaleDispatchedWebhookEventsUncertain,
  normalizePhoneKey,
  type QueryRunner,
  recordWhatsAppOptOut,
  syncProviderContactSubscription,
  updateDurableWebhookEventStatus,
  upsertWhatsAppReferral,
  type WebhookEventRow,
} from './db.ts';
import {
  type ConversionFlowDeps,
  type ConversionHandleResult,
  detectExactConversionOption,
  handleInboundConversionMessage,
  isExactJoinKeyword,
} from './conversionFlow.ts';
import { sendWhatsAppNotification, type WhatsAppSendResult } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';
import { sanitizeErrorText } from './whatsappHttp.ts';
import {
  CONVERSION_REPLY_PURPOSE,
  evaluateServiceWindowEligibility,
  FUNNEL_LINK_REPLY_PURPOSE,
  type InboundServiceWindowEvidence,
  parseInboundEventTimestamp,
  type TimestampTimezoneSource,
} from './wanotifierMessaging.ts';
import { suppressPendingJobsForPhone } from './notificationScheduler.ts';
import {
  updateLatestLeadLastMeaningfulInteractionByPhone,
  type MeaningfulInteractionSource,
} from './privacyInteraction.ts';

const DEFAULT_OUTBOUND_WAIT_BUDGET_MS = 6_500;

export type WebhookDispatchState =
  | 'pending'
  | 'dispatch_started'
  | 'completed'
  | 'uncertain_manual_review';

interface InboundAuditEvidence {
  sourceEventId: string;
  sourceMessageId: string | null;
  inboundTimestampRaw: string | null;
  inboundTimestampIso: string | null;
  inboundTimestampSource: string | null;
  inboundTimestampTimezoneSource: TimestampTimezoneSource | null;
  serviceWindowExpiresAtIso: string | null;
  replyPurpose: typeof FUNNEL_LINK_REPLY_PURPOSE | typeof CONVERSION_REPLY_PURPOSE;
  recoverable: boolean;
  dispatchState?: WebhookDispatchState;
  dispatchStartedAtIso?: string | null;
  outcome?: string | null;
  providerAccepted?: boolean | null;
  deliveryConfirmed?: boolean;
}

interface InboundRecoveryPayload {
  phoneKey: string;
  rawPhone: string;
  recipientName?: string;
  parsedRefId: string;
  optAction: 'opt_out' | 'opt_in' | null;
  deliveryId?: string;
  recoverable?: boolean;
  conversionRetryable?: boolean;
  dispatchState?: WebhookDispatchState;
  dispatchOwner?: string | null;
  dispatchStartedAtIso?: string | null;
  serviceWindow?: InboundServiceWindowEvidence | null;
  audit?: InboundAuditEvidence;
}

export interface WaNotifierWebhookDeps {
  getWebhookSecret?: () => string | undefined;
  isProduction?: () => boolean;
  getAppUrl?: () => string | undefined;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  outboundWaitBudgetMs?: number;
  claimEvent?: typeof claimDurableWebhookEvent;
  claimLogicalMessageKey?: typeof claimLogicalInboundMessageKey;
  acquireDispatchFence?: typeof acquireWebhookDispatchFence;
  markStaleUncertainEvents?: typeof markStaleDispatchedWebhookEventsUncertain;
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
  recordMeaningfulInteractionByPhone?: (input: {
    phoneKey: string;
    eventAt: unknown;
    source: MeaningfulInteractionSource;
    nowMs?: number;
  }) => Promise<unknown>;
  checkConsent?: (
    rawPhone: string,
    requireExplicitConsent: boolean
  ) => Promise<{
    allowed: boolean;
    reasonCode: 'RECIPIENT_OPTED_OUT' | 'RECIPIENT_SUPPRESSED' | 'MISSING_WHATSAPP_CONSENT' | null;
    reasonMessage: string | null;
  }>;
  conversionDeps?: ConversionFlowDeps;
  handleConversionMessage?: typeof handleInboundConversionMessage;
  runner?: QueryRunner;
  budget?: CronExecutionBudget;
  sectionDeadlineMs?: number;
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
  if (!contactObj) return '';
  const first = typeof contactObj.first_name === 'string' ? contactObj.first_name.trim() : '';
  const last = typeof contactObj.last_name === 'string' ? contactObj.last_name.trim() : '';
  const full = [first, last].filter(Boolean).join(' ').trim();
  return full ? full.slice(0, 120) : '';
}

function extractWaNotifierInboundTimestamp(
  payloadRecord: Record<string, unknown>
): { raw: unknown; source: string } | null {
  const msgObj = extractWaNotifierMessageObject(payloadRecord);
  // Strictly use documented inbound message timestamps; never fall back to webhook arrival time.
  if (msgObj) {
    if (msgObj.created_datetime !== undefined && msgObj.created_datetime !== null && String(msgObj.created_datetime).trim() !== '') {
      return { raw: msgObj.created_datetime, source: 'data.message.created_datetime' };
    }
    if (msgObj.timestamp !== undefined && msgObj.timestamp !== null && String(msgObj.timestamp).trim() !== '') {
      return { raw: msgObj.timestamp, source: 'data.message.timestamp' };
    }
  }
  return null;
}

function buildInboundAuditRecord(
  base: {
    sourceEventId: string;
    sourceMessageId: string | null;
    inboundTimestampRaw: string | null;
    inboundTimestampIso: string | null;
    inboundTimestampSource: string | null;
    inboundTimestampTimezoneSource: TimestampTimezoneSource | null;
    serviceWindowExpiresAtIso: string | null;
  },
  overrides: {
    recoverable: boolean;
    dispatchState?: WebhookDispatchState;
    dispatchOwner?: string | null;
    dispatchStartedAtIso?: string | null;
    outcome: string;
    providerAccepted?: boolean | null;
    replyPurpose?: typeof FUNNEL_LINK_REPLY_PURPOSE | typeof CONVERSION_REPLY_PURPOSE;
  }
): {
  audit: InboundAuditEvidence;
  recoverable: boolean;
  dispatchState: WebhookDispatchState;
  dispatchOwner: string | null;
  dispatchStartedAtIso: string | null;
} {
  const dispatchState: WebhookDispatchState =
    overrides.dispatchState ?? (overrides.recoverable ? 'pending' : 'completed');
  return {
    recoverable: overrides.recoverable,
    dispatchState,
    dispatchOwner: overrides.dispatchOwner ?? null,
    dispatchStartedAtIso: overrides.dispatchStartedAtIso ?? null,
    audit: {
      sourceEventId: base.sourceEventId,
      sourceMessageId: base.sourceMessageId,
      inboundTimestampRaw: base.inboundTimestampRaw,
      inboundTimestampIso: base.inboundTimestampIso,
      inboundTimestampSource: base.inboundTimestampSource,
      inboundTimestampTimezoneSource: base.inboundTimestampTimezoneSource,
      serviceWindowExpiresAtIso: base.serviceWindowExpiresAtIso,
      replyPurpose: overrides.replyPurpose ?? FUNNEL_LINK_REPLY_PURPOSE,
      recoverable: overrides.recoverable,
      dispatchState,
      dispatchStartedAtIso: overrides.dispatchStartedAtIso ?? null,
      outcome: overrides.outcome,
      providerAccepted: overrides.providerAccepted ?? null,
      deliveryConfirmed: false,
    },
  };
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

  return extractInboundPhone(inboundRecords);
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
  return extractInboundMessageId(inboundRecords);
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

  for (const fallback of extractInboundMessageTexts(inboundRecords)) {
    addText(fallback);
  }
  return texts;
}

function classifyOutboundOutcome(sendResult: WhatsAppSendResult): {
  templateSent: boolean;
  sessionReplySent: boolean;
  providerAccepted: boolean;
  deliveryConfirmed: false;
  suppressed: boolean;
  reconciliationRequired: boolean;
  queuedForRecovery: boolean;
  eventStatus: 'processed' | 'failed';
  clearRecoveryPayload: boolean;
  outcomeLabel: string;
  errorDetails: string | null;
} {
  if (sendResult.accepted) {
    return {
      templateSent: true,
      sessionReplySent: true,
      providerAccepted: true,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      outcomeLabel: 'provider_accepted_delivery_unconfirmed',
      errorDetails: null,
    };
  }

  if (sendResult.state === 'provider_unavailable') {
    const isDisabled = sendResult.errorCode === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE;
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      outcomeLabel: isDisabled ? 'whatsapp_notifications_disabled' : 'provider_unavailable',
      errorDetails: sanitizeErrorText(
        `${sendResult.errorCode || 'PROVIDER_UNAVAILABLE'}: ${sendResult.errorMessage || 'Outbound messaging disabled'}`
      ).slice(0, 300),
    };
  }

  if (sendResult.state === 'suppressed_opt_out' || sendResult.state === 'suppressed_no_consent') {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: true,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      outcomeLabel: sendResult.state,
      errorDetails: sendResult.errorCode || sendResult.state,
    };
  }

  const errorDetails = sanitizeErrorText(
    `${sendResult.errorCode || 'OUTBOUND_FAILED'}: ${sendResult.errorMessage || 'Send rejected'}`
  ).slice(0, 300);

  if (sendResult.state === 'uncertain_timeout' || sendResult.reconciliationRequired) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: true,
      queuedForRecovery: false,
      eventStatus: 'failed',
      clearRecoveryPayload: true,
      outcomeLabel: 'uncertain_manual_review',
      errorDetails,
    };
  }

  if (!sendResult.retryable) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'failed',
      clearRecoveryPayload: true,
      outcomeLabel: 'rejected_terminal',
      errorDetails,
    };
  }

  return {
    templateSent: false,
    sessionReplySent: false,
    providerAccepted: false,
    deliveryConfirmed: false,
    suppressed: false,
    reconciliationRequired: false,
    queuedForRecovery: true,
    eventStatus: 'failed',
    clearRecoveryPayload: false,
    outcomeLabel: 'queued_for_recovery',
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

interface DispatchOutcome extends ReturnType<typeof classifyOutboundOutcome> {
  dispatchFenceBlocked: boolean;
  dispatchOwner: string | null;
  dispatchStartedAtIso: string | null;
}

async function dispatchFencedInboundFunnelReply(
  claimId: number,
  input: InboundRecoveryPayload,
  auditBase: {
    sourceEventId: string;
    sourceMessageId: string | null;
    inboundTimestampRaw: string | null;
    inboundTimestampIso: string | null;
    inboundTimestampSource: string | null;
    inboundTimestampTimezoneSource: TimestampTimezoneSource | null;
    serviceWindowExpiresAtIso: string | null;
  },
  effectiveRefId: string,
  deps: {
    notifyWhatsApp: typeof sendWhatsAppNotification;
    acquireDispatchFence: typeof acquireWebhookDispatchFence;
    getAppUrl: () => string | undefined;
    getNowMs: () => number;
    getEnv: () => Record<string, string | undefined>;
    attemptBudget?: CronAttemptBudget;
    budget?: CronExecutionBudget;
    sectionDeadlineMs?: number;
  }
): Promise<DispatchOutcome> {
  const windowCheck = evaluateServiceWindowEligibility(input.serviceWindow, deps.getNowMs());
  if (!windowCheck.eligible) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'failed',
      clearRecoveryPayload: true,
      outcomeLabel: 'service_window_blocked',
      errorDetails: `${windowCheck.errorCode}: ${windowCheck.errorMessage}`.slice(0, 300),
      dispatchFenceBlocked: false,
      dispatchOwner: null,
      dispatchStartedAtIso: null,
    };
  }

  // Global outbound WhatsApp kill switch check BEFORE acquiring dispatch_started fence.
  // Preserves original inbound timestamps/serviceWindow metadata unchanged and never
  // creates false dispatch_started, ambiguous-send, or retryable backlog records.
  if (!isWhatsAppLeadNotificationsEnabled(deps.getEnv())) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: false,
      eventStatus: 'processed',
      clearRecoveryPayload: true,
      outcomeLabel: 'whatsapp_notifications_disabled',
      errorDetails: `${WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE}: ${WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE}`.slice(
        0,
        300
      ),
      dispatchFenceBlocked: false,
      dispatchOwner: null,
      dispatchStartedAtIso: null,
    };
  }

  // Verify execution budget BEFORE acquiring dispatch_started fence so a deferred
  // recovery never leaves an ambiguous dispatch marker without sending.
  if (
    deps.budget &&
    !deps.budget.canStartProviderOp('whatsapp', deps.sectionDeadlineMs)
  ) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: false,
      queuedForRecovery: true,
      eventStatus: 'failed',
      clearRecoveryPayload: false,
      outcomeLabel: 'budget_deferred',
      errorDetails: 'BUDGET_DEFERRED: Insufficient remaining execution budget before dispatch fence.',
      dispatchFenceBlocked: false,
      dispatchOwner: null,
      dispatchStartedAtIso: null,
    };
  }

  // Atomically persist durable dispatch-started marker BEFORE initiating HTTP request.
  // No database transaction is held open across the external HTTP call.
  const dispatchOwner = crypto.randomUUID();
  const dispatchStartedAtIso = new Date(deps.getNowMs()).toISOString();
  const fencedPayload: InboundRecoveryPayload = {
    ...input,
    ...buildInboundAuditRecord(auditBase, {
      recoverable: false,
      dispatchState: 'dispatch_started',
      dispatchOwner,
      dispatchStartedAtIso,
      outcome: 'dispatch_started',
      providerAccepted: null,
    }),
  };

  let acquired = false;
  let fenceError: string | null = null;
  try {
    acquired = await deps.acquireDispatchFence(claimId, {
      phoneKey: input.phoneKey,
      refId: effectiveRefId,
      recoveryPayload: fencedPayload,
    });
  } catch (err) {
    fenceError = sanitizeErrorText((err as Error).message || 'Dispatch fence DB failure').slice(0, 240);
    acquired = false;
  }

  if (!acquired) {
    return {
      templateSent: false,
      sessionReplySent: false,
      providerAccepted: false,
      deliveryConfirmed: false,
      suppressed: false,
      reconciliationRequired: true,
      queuedForRecovery: false,
      eventStatus: 'failed',
      clearRecoveryPayload: false,
      outcomeLabel: 'dispatch_fence_blocked',
      errorDetails: fenceError
        ? `DISPATCH_FENCE_DB_ERROR: ${fenceError}`.slice(0, 300)
        : 'DISPATCH_FENCE_NOT_ACQUIRED: Event is already dispatched, owned by another worker, or ineligible.',
      dispatchFenceBlocked: true,
      dispatchOwner: null,
      dispatchStartedAtIso: null,
    };
  }

  const recipientName = (input.recipientName || '').trim();
  const trackedUrl = buildTrackedFunnelUrl(input.phoneKey, effectiveRefId, deps.getAppUrl());
  const sendResult = await deps.notifyWhatsApp({
    workflow: 'funnel_link_reply',
    destinationPhone: input.phoneKey,
    recipientName,
    jobKey: input.deliveryId ? `webhook:wanotifier:${input.deliveryId}` : undefined,
    serviceWindow: input.serviceWindow,
    variables: {
      recipientName,
      trackedUrl,
    },
    // Internal retries must never blindly proceed once dispatch_started is owned;
    // require explicit fresh ownership confirmation only if a caller supports it.
    acquireRetryDispatchFence: async () => false,
    ...(deps.attemptBudget ? { attemptBudget: deps.attemptBudget } : {}),
  });

  return {
    ...classifyOutboundOutcome(sendResult),
    dispatchFenceBlocked: false,
    dispatchOwner,
    dispatchStartedAtIso,
  };
}

export function createWaNotifierWebhookHandler(deps: WaNotifierWebhookDeps = {}) {
  const getWebhookSecret = deps.getWebhookSecret ?? (() => process.env.WANOTIFIER_WEBHOOK_SECRET);
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);
  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const getEnv = deps.getEnv ?? (() => process.env);
  const outboundWaitBudgetMs = Math.max(
    50,
    Math.min(9_000, deps.outboundWaitBudgetMs ?? DEFAULT_OUTBOUND_WAIT_BUDGET_MS)
  );
  const claimEvent = deps.claimEvent ?? claimDurableWebhookEvent;
  const claimLogicalMessageKey = deps.claimLogicalMessageKey ?? claimLogicalInboundMessageKey;
  const acquireDispatchFence = deps.acquireDispatchFence ?? acquireWebhookDispatchFence;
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
  const recordMeaningfulInteractionByPhone =
    deps.recordMeaningfulInteractionByPhone ??
    ((process.env.DATABASE_URL || '').trim() && !deps.recordOptOut
      ? (input: {
          phoneKey: string;
          eventAt: unknown;
          source: MeaningfulInteractionSource;
          nowMs?: number;
        }) => updateLatestLeadLastMeaningfulInteractionByPhone(input)
      : null);
  const checkConsentForConversion =
    deps.checkConsent ??
    ((rawPhone: string, requireExplicitConsent: boolean) => {
      if (deps.conversionDeps?.runner) {
        return checkWhatsAppConsentAndSuppression(
          rawPhone,
          requireExplicitConsent,
          deps.conversionDeps.runner
        );
      }
      if ((process.env.DATABASE_URL || '').trim() && !deps.recordOptOut) {
        return checkWhatsAppConsentAndSuppression(rawPhone, requireExplicitConsent);
      }
      return Promise.resolve({ allowed: true, reasonCode: null, reasonMessage: null });
    });
  const runConversionMessage = deps.handleConversionMessage ?? handleInboundConversionMessage;

  return async (req: Request, res: Response): Promise<void> => {
    const rawBody = extractRawBodyBuffer(req);
    const configuredSecret = (getWebhookSecret() || '').trim();

    if (!configuredSecret) {
      console.error('[WANotifier Webhook] WANOTIFIER_WEBHOOK_SECRET is missing; failing closed.');
      res.status(503).json({ ok: false, error: 'WANOTIFIER_WEBHOOK_SECRET is not configured.' });
      return;
    }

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
      extractInboundReferral(inboundRecords);
    let parsedRefId = fallbackRefId;
    if (parsedRefId === 'DIRECT') {
      const explicitExtracted = extractInboundReferral([{ message: wanotifierTexts }]);
      if (explicitExtracted.refId !== 'DIRECT') {
        parsedRefId = explicitExtracted.refId;
      }
    }
    const messageText = wanotifierTexts.join(' ') || fallbackMsgText;
    const inboundTexts = wanotifierTexts.length > 0 ? wanotifierTexts : extractInboundMessageTexts(inboundRecords);
    const optAction = detectInboundOptAction(inboundTexts);
    const isOutboundOrStatus = isNonInboundWebhookEvent(allRecords, parsedRefId, messageText);
    const isInboundMessageEvent = eventType === 'message.received' && !isOutboundOrStatus;
    const contactName = extractWaNotifierContactName(payloadRecord);
    const contactSubStatus = extractContactSubscriptionStatus(payloadRecord, allRecords);
    const rawTimestampInfo = isInboundMessageEvent
      ? extractWaNotifierInboundTimestamp(payloadRecord)
      : null;
    const nowMs = getNowMs();
    const parsedTimestamp = isInboundMessageEvent
      ? parseInboundEventTimestamp(rawTimestampInfo?.raw, nowMs)
      : null;

    const inboundTimestampRaw =
      rawTimestampInfo?.raw !== undefined && rawTimestampInfo?.raw !== null
        ? String(rawTimestampInfo.raw).slice(0, 64)
        : null;

    const serviceWindowEvidence: InboundServiceWindowEvidence | null =
      isInboundMessageEvent && parsedTimestamp?.ok
        ? {
            isAuthenticatedInbound: true,
            sourceEventId: deliveryId,
            sourceMessageId: messageId || null,
            inboundTimestampRaw,
            inboundTimestampIso: parsedTimestamp.timestampIso,
            inboundTimestampSource: rawTimestampInfo?.source || 'unknown',
            inboundTimestampTimezoneSource: parsedTimestamp.timezoneSource,
            serviceWindowExpiresAtIso: parsedTimestamp.expiresAtIso,
            replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
          }
        : null;

    const auditBase = {
      sourceEventId: deliveryId,
      sourceMessageId: messageId || null,
      inboundTimestampRaw,
      inboundTimestampIso: parsedTimestamp?.ok ? parsedTimestamp.timestampIso : null,
      inboundTimestampSource: rawTimestampInfo?.source ?? null,
      inboundTimestampTimezoneSource: parsedTimestamp?.ok ? parsedTimestamp.timezoneSource : null,
      serviceWindowExpiresAtIso: parsedTimestamp?.ok ? parsedTimestamp.expiresAtIso : null,
    };

    const recoveryPayload: InboundRecoveryPayload | null =
      isInboundMessageEvent && phoneCandidate
        ? {
            phoneKey: phoneCandidate.phoneKey,
            rawPhone: phoneCandidate.rawPhone,
            recipientName: contactName,
            parsedRefId,
            optAction,
            deliveryId,
            serviceWindow: serviceWindowEvidence,
            ...buildInboundAuditRecord(auditBase, {
              recoverable: Boolean(serviceWindowEvidence),
              dispatchState: 'pending',
              outcome: serviceWindowEvidence ? 'claimed_pending_dispatch' : 'timestamp_unavailable_or_unverified',
            }),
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

      // Logical inbound message deduplication across distinct X-Notifier-Delivery-Id values.
      if (messageId && deliveryId !== `msg:${messageId}`) {
        const logicalClaim = await claimLogicalMessageKey('wanotifier', messageId, deliveryId);
        if (!logicalClaim.claimed) {
          await updateEventStatus(claim.id, {
            status: 'ignored',
            phoneKey: phoneCandidate.phoneKey,
            refId: parsedRefId,
            errorDetails: `duplicate_wa_message_id:${logicalClaim.winnerDeliveryId || 'unknown'}`.slice(0, 300),
            replacementRecoveryPayload: {
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: 'completed',
                outcome: 'duplicate_wa_message_id',
                providerAccepted: false,
              }),
            },
          });
          res.status(200).json({
            ok: true,
            duplicate: true,
            duplicateReason: 'wa_message_id',
            event: eventType,
            deliveryId,
            status: 'ignored',
          });
          return;
        }
      }

      const inboundInput: InboundRecoveryPayload = {
        phoneKey: phoneCandidate.phoneKey,
        rawPhone: phoneCandidate.rawPhone,
        recipientName: contactName,
        parsedRefId,
        optAction,
        deliveryId,
        serviceWindow: serviceWindowEvidence,
        ...buildInboundAuditRecord(auditBase, {
          recoverable: Boolean(serviceWindowEvidence),
          dispatchState: 'pending',
          outcome: 'processing',
        }),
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
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              outcome: 'opted_out_stop',
              providerAccepted: false,
            }),
          },
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          optedOut: true,
          templateSent: false,
          sessionReplySent: false,
          deliveryConfirmed: false,
        });
        return;
      }

      // Record meaningful interaction only for verified, non-duplicate, non-opt-out inbound messages
      // using the authoritative inbound timestamp (never webhook arrival time).
      if (
        recordMeaningfulInteractionByPhone &&
        parsedTimestamp?.ok &&
        contactSubStatus !== 'unsubscribed'
      ) {
        await recordMeaningfulInteractionByPhone({
          phoneKey: phoneCandidate.phoneKey,
          eventAt: parsedTimestamp.timestampIso,
          source:
            optAction === 'opt_in' ? 'inbound_whatsapp_reactivation' : 'inbound_whatsapp_enquiry',
          nowMs,
        }).catch((err) => {
          console.warn(
            `[WANotifier Webhook] Meaningful interaction timestamp update failed (non-blocking): ${sanitizeErrorText((err as Error).message)}`
          );
        });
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
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              outcome: 'suppressed_opt_out',
              providerAccepted: false,
            }),
          },
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          optedOut: true,
          templateSent: false,
          sessionReplySent: false,
          deliveryConfirmed: false,
          suppressed: true,
        });
        return;
      }

      // Enforce verified 24-hour customer service window before any outbound session reply.
      const windowCheck = evaluateServiceWindowEligibility(serviceWindowEvidence, getNowMs());
      if (!windowCheck.eligible) {
        await updateEventStatus(claim.id, {
          status: 'failed',
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: `${windowCheck.errorCode}: ${windowCheck.errorMessage}`.slice(0, 300),
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              outcome: 'service_window_blocked',
              providerAccepted: false,
            }),
          },
        });
        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          templateSent: false,
          sessionReplySent: false,
          deliveryConfirmed: false,
          serviceWindowEligible: false,
          reasonCode: windowCheck.errorCode,
        });
        return;
      }

      // P1.2 + P1.3: Exact JOIN keyword and contextual numbered replies (1 / 2 / 3).
      // Only evaluated when opt-out/opt-in and referral keyword handling do not apply.
      const isJoinKeyword =
        optAction === null && parsedRefId === 'DIRECT' && isExactJoinKeyword(inboundTexts);
      const numericConversionOption =
        optAction === null && parsedRefId === 'DIRECT' && !isJoinKeyword
          ? detectExactConversionOption(inboundTexts)
          : null;

      if (isJoinKeyword || numericConversionOption !== null) {
        if (!isWhatsAppLeadNotificationsEnabled(getEnv())) {
          await updateEventStatus(claim.id, {
            status: 'processed',
            phoneKey: phoneCandidate.phoneKey,
            refId: stateOutcome.effectiveRefId,
            errorDetails: `${WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE}: ${WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE}`.slice(
              0,
              300
            ),
            replacementRecoveryPayload: {
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: 'completed',
                outcome: 'whatsapp_notifications_disabled',
                providerAccepted: false,
              }),
            },
          });
          res.status(200).json({
            ok: true,
            event: eventType,
            deliveryId,
            ref: stateOutcome.effectiveRefId,
            templateSent: false,
            sessionReplySent: false,
            providerAccepted: false,
            deliveryConfirmed: false,
            serviceWindowEligible: true,
            notificationsDisabled: true,
            reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
          });
          return;
        }

        const consentCheck = await checkConsentForConversion(phoneCandidate.phoneKey, false);
        if (!consentCheck.allowed) {
          const reasonCode = consentCheck.reasonCode || 'MISSING_WHATSAPP_CONSENT';
          await updateEventStatus(claim.id, {
            status: 'processed',
            phoneKey: phoneCandidate.phoneKey,
            refId: stateOutcome.effectiveRefId,
            errorDetails: reasonCode,
            replacementRecoveryPayload: {
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: 'completed',
                outcome:
                  reasonCode === 'MISSING_WHATSAPP_CONSENT'
                    ? 'suppressed_no_consent'
                    : 'suppressed_opt_out',
                providerAccepted: false,
              }),
            },
          });
          res.status(200).json({
            ok: true,
            event: eventType,
            deliveryId,
            ref: stateOutcome.effectiveRefId,
            templateSent: false,
            sessionReplySent: false,
            providerAccepted: false,
            deliveryConfirmed: false,
            serviceWindowEligible: true,
            suppressed: true,
            reasonCode,
          });
          return;
        }

        const conversionServiceWindow: InboundServiceWindowEvidence = {
          ...serviceWindowEvidence!,
          replyPurpose: CONVERSION_REPLY_PURPOSE,
        };

        let conversionResult: ConversionHandleResult;
        try {
          conversionResult = await runConversionMessage(
            {
              phoneKey: phoneCandidate.phoneKey,
              rawPhone: phoneCandidate.rawPhone,
              inboundTexts,
              parsedRefId,
              optAction,
              deliveryId,
              messageId: messageId || null,
              serviceWindow: conversionServiceWindow,
              nowMs: getNowMs(),
            },
            {
              runner: deps.conversionDeps?.runner ?? deps.runner,
              getNowMs,
              getEnv,
              checkDownlineTelegramEligible: deps.conversionDeps?.checkDownlineTelegramEligible,
              sendTelegramNotification: deps.conversionDeps?.sendTelegramNotification,
            }
          );
        } catch (err) {
          const errorDetails = sanitizeErrorText(
            (err as Error).message || 'Conversion flow failed'
          ).slice(0, 300);
          // Mark pre-dispatch conversion failures explicitly non-recoverable for
          // funnel-link cron recovery while allowing bounded same-deliveryId retries.
          await updateEventStatus(claim.id, {
            status: 'failed',
            phoneKey: phoneCandidate.phoneKey,
            refId: stateOutcome.effectiveRefId,
            errorDetails,
            replacementRecoveryPayload: {
              ...inboundInput,
              serviceWindow: conversionServiceWindow,
              conversionRetryable: true,
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: 'pending',
                dispatchOwner: null,
                dispatchStartedAtIso: null,
                outcome: 'conversion_tx_failed_retryable',
                providerAccepted: false,
                replyPurpose: CONVERSION_REPLY_PURPOSE,
              }),
            },
          }).catch(() => {});
          res.status(500).json({ ok: false, error: 'Failed to process conversion reply.' });
          return;
        }

        // Numeric replies outside an active JOIN journey (or duplicate completed selections)
        // MUST NOT trigger conversion actions or stray funnel-link replies.
        if (!conversionResult.handled || !conversionResult.replyBody) {
          const reasonOutcome =
            conversionResult.action === 'duplicate_selection_ignored'
              ? 'duplicate_conversion_selection_ignored'
              : 'numeric_reply_no_active_conversion_journey';
          await updateEventStatus(claim.id, {
            status: 'ignored',
            phoneKey: phoneCandidate.phoneKey,
            refId: stateOutcome.effectiveRefId,
            errorDetails: reasonOutcome,
            replacementRecoveryPayload: {
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: 'completed',
                outcome: reasonOutcome,
                providerAccepted: false,
              }),
            },
          });
          res.status(200).json({
            ok: true,
            event: eventType,
            deliveryId,
            ignored: true,
            conversionAction: conversionResult.action,
            templateSent: false,
            sessionReplySent: false,
            deliveryConfirmed: false,
          });
          return;
        }

        const dispatchOwner = crypto.randomUUID();
        const dispatchStartedAtIso = new Date(getNowMs()).toISOString();
        const fencedPayload: InboundRecoveryPayload = {
          ...inboundInput,
          ...buildInboundAuditRecord(auditBase, {
            recoverable: false,
            dispatchState: 'dispatch_started',
            dispatchOwner,
            dispatchStartedAtIso,
            outcome: `conversion_dispatch_started:${conversionResult.action}`,
            providerAccepted: null,
          }),
        };
        const acquired = await acquireDispatchFence(claim.id, {
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          recoveryPayload: fencedPayload,
        }).catch(() => false);

        if (!acquired) {
          res.status(200).json({
            ok: true,
            event: eventType,
            deliveryId,
            dispatchFenceBlocked: true,
            conversionAction: conversionResult.action,
            templateSent: false,
            sessionReplySent: false,
            deliveryConfirmed: false,
          });
          return;
        }

        const sendResult = await notifyWhatsApp({
          workflow: 'conversion_reply',
          destinationPhone: phoneCandidate.phoneKey,
          recipientName: contactName,
          jobKey: `webhook:wanotifier:${deliveryId}`,
          serviceWindow: conversionServiceWindow,
          variables: {
            messageBody: conversionResult.replyBody,
          },
          acquireRetryDispatchFence: async () => false,
        });
        const outcome = classifyOutboundOutcome(sendResult);
        const finalDispatchState: WebhookDispatchState = outcome.queuedForRecovery
          ? 'pending'
          : outcome.reconciliationRequired
            ? 'uncertain_manual_review'
            : 'completed';
        await updateEventStatus(claim.id, {
          status: outcome.eventStatus,
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: outcome.errorDetails,
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              dispatchState: finalDispatchState,
              dispatchOwner: null,
              dispatchStartedAtIso,
              outcome: `${conversionResult.action}:${outcome.outcomeLabel}`,
              providerAccepted: outcome.providerAccepted,
            }),
          },
          expectedDispatchOwner: dispatchOwner,
        }).catch(() => {});

        res.status(200).json({
          ok: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          conversionAction: conversionResult.action,
          conversionJourneyId: conversionResult.journeyId,
          conversionOutcome: conversionResult.outcome,
          signupLinkFound: conversionResult.signupLinkFound,
          telegramJobId: conversionResult.telegramJobId,
          telegramJobStatus: conversionResult.telegramJobStatus,
          templateSent: outcome.templateSent,
          sessionReplySent: outcome.sessionReplySent,
          providerAccepted: outcome.providerAccepted,
          deliveryConfirmed: false,
          serviceWindowEligible: true,
          ...(outcome.outcomeLabel === 'whatsapp_notifications_disabled'
            ? { notificationsDisabled: true, reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE }
            : {}),
          ...(outcome.suppressed ? { suppressed: true } : {}),
          ...(outcome.reconciliationRequired ? { reconciliationRequired: true } : {}),
        });
        return;
      }

      const sendPromise = dispatchFencedInboundFunnelReply(
        claim.id,
        inboundInput,
        auditBase,
        stateOutcome.effectiveRefId,
        { notifyWhatsApp, acquireDispatchFence, getAppUrl, getNowMs, getEnv }
      ).then(async (outcome) => {
        // If we never acquired the dispatch fence (another worker owns it or DB commit
        // was ambiguous), NEVER overwrite the row in webhook_events.
        if (outcome.dispatchFenceBlocked) {
          return outcome;
        }
        const finalDispatchState: WebhookDispatchState = outcome.queuedForRecovery
          ? 'pending'
          : outcome.reconciliationRequired
            ? 'uncertain_manual_review'
            : 'completed';
        const nextPayload = outcome.queuedForRecovery
          ? {
              ...inboundInput,
              ...buildInboundAuditRecord(auditBase, {
                recoverable: true,
                dispatchState: 'pending',
                dispatchOwner: null,
                dispatchStartedAtIso: null,
                outcome: outcome.outcomeLabel,
                providerAccepted: false,
              }),
            }
          : {
              ...buildInboundAuditRecord(auditBase, {
                recoverable: false,
                dispatchState: finalDispatchState,
                dispatchOwner: null,
                dispatchStartedAtIso: outcome.dispatchStartedAtIso,
                outcome: outcome.outcomeLabel,
                providerAccepted: outcome.providerAccepted,
              }),
            };
        await updateEventStatus(claim.id, {
          status: outcome.eventStatus,
          phoneKey: phoneCandidate.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: outcome.errorDetails,
          replacementRecoveryPayload: nextPayload,
          expectedDispatchOwner: outcome.dispatchOwner,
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
        // DB state & dispatch fence are safely persisted; acknowledge promptly within 10s limit.
        void sendPromise.catch(() => {
          // Do not blindly overwrite a newer outcome when dispatch ownership is uncertain.
        });
        res.status(202).json({
          ok: true,
          accepted: true,
          event: eventType,
          deliveryId,
          ref: stateOutcome.effectiveRefId,
          processingAsync: true,
          deliveryConfirmed: false,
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
        sessionReplySent: outcome.sessionReplySent,
        providerAccepted: outcome.providerAccepted,
        deliveryConfirmed: false,
        serviceWindowEligible: true,
        ...(outcome.dispatchFenceBlocked ? { dispatchFenceBlocked: true } : {}),
        ...(outcome.outcomeLabel === 'whatsapp_notifications_disabled'
          ? { notificationsDisabled: true, reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE }
          : {}),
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
  if (rec.recoverable === false) return null;
  if (rec.conversionRetryable === true) return null;
  const recServiceWindow =
    rec.serviceWindow && typeof rec.serviceWindow === 'object' && !Array.isArray(rec.serviceWindow)
      ? (rec.serviceWindow as Record<string, unknown>)
      : null;
  const recAudit =
    rec.audit && typeof rec.audit === 'object' && !Array.isArray(rec.audit)
      ? (rec.audit as Record<string, unknown>)
      : null;
  if (
    recServiceWindow?.replyPurpose === CONVERSION_REPLY_PURPOSE ||
    recAudit?.replyPurpose === CONVERSION_REPLY_PURPOSE
  ) {
    return null;
  }
  if (typeof rec.phoneKey !== 'string' || typeof rec.rawPhone !== 'string') return null;
  const parsedRefId = typeof rec.parsedRefId === 'string' && rec.parsedRefId ? rec.parsedRefId : 'DIRECT';
  const optAction =
    rec.optAction === 'opt_out' || rec.optAction === 'opt_in' ? rec.optAction : null;
  const recipientName =
    typeof rec.recipientName === 'string' ? rec.recipientName.trim() : '';
  const deliveryId =
    typeof rec.deliveryId === 'string' && rec.deliveryId.trim() ? rec.deliveryId.trim() : undefined;

  let serviceWindow: InboundServiceWindowEvidence | null = null;
  if (rec.serviceWindow && typeof rec.serviceWindow === 'object' && !Array.isArray(rec.serviceWindow)) {
    const sw = rec.serviceWindow as Record<string, unknown>;
    if (
      sw.isAuthenticatedInbound === true &&
      typeof sw.sourceEventId === 'string' &&
      sw.sourceEventId.trim() &&
      typeof sw.inboundTimestampIso === 'string' &&
      sw.inboundTimestampIso.trim()
    ) {
      const tzSource =
        sw.inboundTimestampTimezoneSource === 'explicit_offset' ||
        sw.inboundTimestampTimezoneSource === 'fixed_account_timezone:Asia/Kolkata' ||
        sw.inboundTimestampTimezoneSource === 'unix_epoch_utc'
          ? sw.inboundTimestampTimezoneSource
          : null;
      serviceWindow = {
        isAuthenticatedInbound: true,
        sourceEventId: sw.sourceEventId.trim(),
        sourceMessageId: typeof sw.sourceMessageId === 'string' ? sw.sourceMessageId : null,
        inboundTimestampRaw:
          typeof sw.inboundTimestampRaw === 'string' ? sw.inboundTimestampRaw : null,
        inboundTimestampIso: sw.inboundTimestampIso.trim(),
        inboundTimestampSource:
          typeof sw.inboundTimestampSource === 'string' ? sw.inboundTimestampSource : 'unknown',
        inboundTimestampTimezoneSource: tzSource,
        serviceWindowExpiresAtIso:
          typeof sw.serviceWindowExpiresAtIso === 'string' ? sw.serviceWindowExpiresAtIso : null,
        replyPurpose: FUNNEL_LINK_REPLY_PURPOSE,
      };
    }
  }

  const audit =
    rec.audit && typeof rec.audit === 'object' && !Array.isArray(rec.audit)
      ? (rec.audit as InboundAuditEvidence)
      : undefined;

  const dispatchState =
    rec.dispatchState === 'pending' ||
    rec.dispatchState === 'dispatch_started' ||
    rec.dispatchState === 'completed' ||
    rec.dispatchState === 'uncertain_manual_review'
      ? rec.dispatchState
      : undefined;
  const dispatchOwner =
    typeof rec.dispatchOwner === 'string' && rec.dispatchOwner.trim() ? rec.dispatchOwner.trim() : null;
  const dispatchStartedAtIso =
    typeof rec.dispatchStartedAtIso === 'string' && rec.dispatchStartedAtIso.trim()
      ? rec.dispatchStartedAtIso.trim()
      : null;

  return {
    phoneKey: rec.phoneKey,
    rawPhone: rec.rawPhone,
    recipientName,
    parsedRefId,
    optAction,
    deliveryId,
    recoverable: rec.recoverable !== false,
    dispatchState,
    dispatchOwner,
    dispatchStartedAtIso,
    serviceWindow,
    audit,
  };
}

export async function recoverPendingWaNotifierWebhooks(
  deps: WaNotifierWebhookDeps = {},
  limit = 50
): Promise<{
  attempted: number;
  recovered: number;
  expired: number;
  markedUncertain: number;
  deferred?: number;
  budgetExhausted?: boolean;
  partial?: boolean;
}> {
  const runner = deps.runner;
  const budget = deps.budget;
  const sectionDeadlineMs = deps.sectionDeadlineMs;
  const findPending =
    deps.findRecoverableEvents ??
    ((provider: string, lim = 50) => findRecoverableWebhookEvents(provider, lim, runner));
  const claimPending =
    deps.claimRecoverableEvent ??
    ((id: number) => claimRecoverableWebhookEvent(id, runner));
  const acquireDispatchFence =
    deps.acquireDispatchFence ??
    ((
      id: number,
      input: { phoneKey?: string | null; refId?: string | null; recoveryPayload: unknown }
    ) => acquireWebhookDispatchFence(id, input, runner));
  const markStaleUncertain =
    deps.markStaleUncertainEvents ??
    (deps.findRecoverableEvents
      ? async () => 0
      : (provider: string, lim = 50) =>
          markStaleDispatchedWebhookEventsUncertain(provider, lim, runner));
  const updateEventStatus =
    deps.updateEventStatus ??
    ((id: number, updates: Parameters<typeof updateDurableWebhookEventStatus>[1]) =>
      updateDurableWebhookEventStatus(id, updates, runner));
  const upsertReferral =
    deps.upsertWhatsAppReferral ??
    ((rawPhone: string, rawRefId: string) => upsertWhatsAppReferral(rawPhone, rawRefId, runner));
  const findReferral =
    deps.findWhatsAppReferralByPhone ??
    ((rawPhone: string) => findWhatsAppReferralByPhone(rawPhone, runner));
  const recordOptOut =
    deps.recordOptOut ??
    ((rawPhone: string, source?: string, reason?: string) =>
      recordWhatsAppOptOut(rawPhone, source, reason, runner));
  const clearOptOut =
    deps.clearOptOut ??
    ((rawPhone: string) => clearWhatsAppOptOut(rawPhone, runner));
  const suppressPendingJobs =
    deps.suppressPendingJobs ??
    (deps.recordOptOut
      ? async () => 0
      : async (rawPhone: string, reason: string) => {
          if (!runner && !(process.env.DATABASE_URL || '').trim()) return 0;
          return suppressPendingJobsForPhone(rawPhone, reason, runner);
        });
  const notifyWhatsApp = deps.sendWhatsAppNotification ?? sendWhatsAppNotification;
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);
  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const getEnv = deps.getEnv ?? (() => process.env);

  if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
    return {
      attempted: 0,
      recovered: 0,
      expired: 0,
      markedUncertain: 0,
      deferred: 0,
      budgetExhausted: true,
      partial: true,
    };
  }

  // 1. First transition stale dispatch_started & ambiguous legacy processing rows to manual review.
  const markedUncertain = await markStaleUncertain('wanotifier', limit);

  if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
    return {
      attempted: 0,
      recovered: 0,
      expired: 0,
      markedUncertain,
      deferred: 0,
      budgetExhausted: true,
      partial: true,
    };
  }

  // 2. Only inspect explicitly pre-dispatch recoverable rows.
  const rows: WebhookEventRow[] = await findPending('wanotifier', limit);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  let attempted = 0;
  let recovered = 0;
  let expired = 0;
  let legacyUncertain = 0;
  let deferred = 0;
  let budgetExhausted = false;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const recoveryInput = parseRecoveryPayload(row.recovery_payload);
    if (!recoveryInput) {
      continue;
    }

    // Never auto-resend rows that already started dispatch or have a dispatch owner.
    if (
      recoveryInput.dispatchState === 'dispatch_started' ||
      recoveryInput.dispatchState === 'completed' ||
      recoveryInput.dispatchState === 'uncertain_manual_review' ||
      recoveryInput.dispatchOwner
    ) {
      continue;
    }

    // Check budget BEFORE claiming so unstarted recovery events keep attempts untouched.
    if (budget) {
      const canProceed =
        recoveryInput.dispatchState !== 'pending' || !whatsappEnabled || recoveryInput.optAction === 'opt_out'
          ? budget.canStartDbOp(sectionDeadlineMs)
          : budget.canStartProviderOp('whatsapp', sectionDeadlineMs);
      if (!canProceed) {
        deferred = rows.length - i;
        budgetExhausted = true;
        break;
      }
    }

    const auditBase = {
      sourceEventId: recoveryInput.audit?.sourceEventId || recoveryInput.deliveryId || row.delivery_id,
      sourceMessageId: recoveryInput.audit?.sourceMessageId ?? recoveryInput.serviceWindow?.sourceMessageId ?? null,
      inboundTimestampRaw:
        recoveryInput.audit?.inboundTimestampRaw ?? recoveryInput.serviceWindow?.inboundTimestampRaw ?? null,
      inboundTimestampIso:
        recoveryInput.audit?.inboundTimestampIso ?? recoveryInput.serviceWindow?.inboundTimestampIso ?? null,
      inboundTimestampSource:
        recoveryInput.audit?.inboundTimestampSource ?? recoveryInput.serviceWindow?.inboundTimestampSource ?? null,
      inboundTimestampTimezoneSource:
        recoveryInput.audit?.inboundTimestampTimezoneSource ??
        recoveryInput.serviceWindow?.inboundTimestampTimezoneSource ??
        null,
      serviceWindowExpiresAtIso:
        recoveryInput.audit?.serviceWindowExpiresAtIso ??
        recoveryInput.serviceWindow?.serviceWindowExpiresAtIso ??
        null,
    };

    // Conservatively treat legacy pending rows (created before dispatchState fence existed)
    // as manual-review rather than automatically resending.
    if (recoveryInput.dispatchState !== 'pending') {
      await updateEventStatus(row.id, {
        status: 'failed',
        phoneKey: recoveryInput.phoneKey,
        refId: recoveryInput.parsedRefId,
        errorDetails:
          'LEGACY_PENDING_UNCERTAIN: Pre-fence pending webhook event moved to manual review (no auto-resend).',
        replacementRecoveryPayload: {
          ...buildInboundAuditRecord(auditBase, {
            recoverable: false,
            dispatchState: 'uncertain_manual_review',
            outcome: 'legacy_pending_manual_review',
            providerAccepted: false,
          }),
        },
      });
      legacyUncertain += 1;
      continue;
    }

    const claimed = await claimPending(row.id);
    if (!claimed) continue;
    attempted += 1;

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
        await suppressPendingJobs(recoveryInput.rawPhone, 'inbound_keyword_stop');
        await updateEventStatus(row.id, {
          status: 'processed',
          phoneKey: recoveryInput.phoneKey,
          refId: 'OPT_OUT',
          errorDetails: null,
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              dispatchState: 'completed',
              outcome: 'opted_out_stop',
              providerAccepted: false,
            }),
          },
        });
        recovered += 1;
        continue;
      }

      // Check original 24-hour service window before EVERY recovery attempt.
      // Never extend the original window using recovery execution time.
      const windowCheck = evaluateServiceWindowEligibility(recoveryInput.serviceWindow, getNowMs());
      if (!windowCheck.eligible) {
        await updateEventStatus(row.id, {
          status: 'failed',
          phoneKey: recoveryInput.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: `${windowCheck.errorCode}: ${windowCheck.errorMessage}`.slice(0, 300),
          replacementRecoveryPayload: {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              dispatchState: 'completed',
              outcome: 'service_window_expired_terminal',
              providerAccepted: false,
            }),
          },
        });
        expired += 1;
        continue;
      }

      const outcome = await dispatchFencedInboundFunnelReply(
        row.id,
        {
          ...recoveryInput,
          deliveryId: recoveryInput.deliveryId || row.delivery_id,
        },
        auditBase,
        stateOutcome.effectiveRefId,
        {
          notifyWhatsApp,
          acquireDispatchFence,
          getAppUrl,
          getNowMs,
          getEnv,
          attemptBudget: budget?.createAttemptBudget('whatsapp', sectionDeadlineMs),
          budget,
          sectionDeadlineMs,
        }
      );

      if (outcome.dispatchFenceBlocked) {
        continue;
      }

      if (outcome.outcomeLabel === 'budget_deferred') {
        await updateEventStatus(row.id, {
          status: 'failed',
          phoneKey: recoveryInput.phoneKey,
          refId: stateOutcome.effectiveRefId,
          errorDetails: outcome.errorDetails,
          replacementRecoveryPayload: {
            ...recoveryInput,
            ...buildInboundAuditRecord(auditBase, {
              recoverable: true,
              dispatchState: 'pending',
              dispatchOwner: null,
              dispatchStartedAtIso: null,
              outcome: 'budget_deferred',
              providerAccepted: false,
            }),
          },
        }).catch(() => {});
        deferred = Math.max(1, rows.length - i);
        budgetExhausted = true;
        break;
      }

      const finalDispatchState: WebhookDispatchState = outcome.queuedForRecovery
        ? 'pending'
        : outcome.reconciliationRequired
          ? 'uncertain_manual_review'
          : 'completed';

      const nextPayload = outcome.queuedForRecovery
        ? {
            ...recoveryInput,
            ...buildInboundAuditRecord(auditBase, {
              recoverable: true,
              dispatchState: 'pending',
              dispatchOwner: null,
              dispatchStartedAtIso: null,
              outcome: outcome.outcomeLabel,
              providerAccepted: false,
            }),
          }
        : {
            ...buildInboundAuditRecord(auditBase, {
              recoverable: false,
              dispatchState: finalDispatchState,
              dispatchOwner: null,
              dispatchStartedAtIso: outcome.dispatchStartedAtIso,
              outcome: outcome.outcomeLabel,
              providerAccepted: outcome.providerAccepted,
            }),
          };

      await updateEventStatus(row.id, {
        status: outcome.eventStatus,
        phoneKey: recoveryInput.phoneKey,
        refId: stateOutcome.effectiveRefId,
        errorDetails: outcome.errorDetails,
        replacementRecoveryPayload: nextPayload,
        expectedDispatchOwner: outcome.dispatchOwner,
      });

      if (outcome.sessionReplySent) {
        recovered += 1;
      }
    } catch (err) {
      if (isUncertainSessionError(err)) {
        throw err;
      }
      await updateEventStatus(row.id, {
        status: 'failed',
        errorDetails: sanitizeErrorText((err as Error).message || 'Recovery failed').slice(0, 300),
      }).catch(() => {});
    }
  }

  return {
    attempted,
    recovered,
    expired,
    markedUncertain: markedUncertain + legacyUncertain,
    ...(budget !== undefined
      ? {
          deferred,
          budgetExhausted,
          partial: budgetExhausted || deferred > 0,
        }
      : {}),
  };
}
