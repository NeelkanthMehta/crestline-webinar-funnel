import type { Request, Response } from 'express';
import type { sendAiSensyTemplate } from './aisensy.ts';
import { sendWhatsAppNotification } from './whatsapp.ts';
import {
  claimWebhookDedupKey,
  clearWhatsAppOptOut,
  findWhatsAppReferralByPhone,
  normalizePhoneKey,
  normalizeRefId,
  recordWhatsAppOptOut,
  upsertWhatsAppReferral,
} from './db.ts';

export const DEFAULT_APP_URL = 'https://crestline-webinar-funnel.onrender.com';

const REF_TAG_REGEX =
  /\[\s*ref\s*:\s*([^\]]+?)\s*\]|(?:^|[^A-Za-z0-9_])(?:ref\s*:\s*\[\s*([^\]]+?)\s*\]|ref\s*:\s*([^\s\[\]]+))/gi;

const MESSAGE_TEXT_KEYS = [
  'message_content',
  'message_body',
  'messageBody',
  'message_text',
  'messageText',
  'incoming_message',
  'incomingMessage',
  'user_message',
  'userMessage',
  'chat_message',
  'chatMessage',
  'last_message',
  'lastMessage',
  'msg_text',
  'msgText',
  'msg',
  'body',
  'text',
  'caption',
  'content',
  'button_text',
  'buttonText',
  'button',
  'interactive',
  'reply',
  'message',
] as const;

const PHONE_KEYS = [
  'from',
  'wa_id',
  'waId',
  'whatsapp_number',
  'whatsappNumber',
  'wa_number',
  'waNumber',
  'phone_number',
  'phoneNumber',
  'whatsapp_phone',
  'whatsappPhone',
  'user_phone',
  'userPhone',
  'sender_phone',
  'senderPhone',
  'customer_phone',
  'customerPhone',
  'mobile_number',
  'mobileNumber',
  'contact_number',
  'phone',
  'mobile',
  'sender',
  'contact',
  'user',
  'customer',
] as const;

const NON_SENDER_BRANCHES = new Set([
  'metadata',
  'statuses',
  'recipient',
  'to',
  'destination',
  'bot',
  'agent',
  'business',
  'account',
  'owner',
  'company',
  'downline',
  'previous_contact',
]);

const IGNORED_FALLBACK_TEXT_KEYS = new Set([
  'id',
  'wamid',
  'message_id',
  'messageid',
  'wa_message_id',
  'wamessageid',
  'msg_id',
  'msgid',
  'event',
  'eventtype',
  'event_type',
  'topic',
  'type',
  'webhooktype',
  'webhook_type',
  'webhook_event',
  'status',
  'messagestatus',
  'message_status',
  'direction',
  'messaging_product',
  'object',
  'field',
  'phone',
  'phone_number',
  'phonenumber',
  'display_phone_number',
  'phone_number_id',
  'account_id',
  'contact_id',
  'wa_id',
  'waid',
  'whatsapp_number',
  'whatsappnumber',
  'wa_number',
  'wanumber',
  'mobile',
  'mobile_number',
  'mobilenumber',
  'user_phone',
  'userphone',
  'whatsapp_phone',
  'whatsappphone',
  'contact_number',
  'from',
  'sender',
  'url',
  'link',
  'timestamp',
  'created_at',
  'updated_at',
  'created_datetime',
  'modified_time',
  'message_type',
  'messagetype',
  'subscription',
  'first_name',
  'last_name',
  'contact_id',
]);

export function safeHttpUrl(raw: string | undefined, fallback: string): string {
  const candidate = (raw || '').trim();
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
}

export function collectWebhookRecords(root: unknown): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const visited = new WeakSet<object>();

  while (queue.length > 0 && records.length < 200) {
    const current = queue.shift()!;
    if (!current.value || typeof current.value !== 'object' || current.depth > 12) continue;
    if (visited.has(current.value)) continue;
    visited.add(current.value);

    if (Array.isArray(current.value)) {
      for (const item of current.value) queue.push({ value: item, depth: current.depth + 1 });
      continue;
    }

    const record = current.value as Record<string, unknown>;
    records.push(record);
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') {
        queue.push({ value, depth: current.depth + 1 });
      }
    }
  }
  return records;
}

export function collectInboundRecords(root: unknown): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const visited = new WeakSet<object>();

  while (queue.length > 0 && records.length < 200) {
    const current = queue.shift()!;
    if (!current.value || typeof current.value !== 'object' || current.depth > 12) continue;
    if (visited.has(current.value)) continue;
    visited.add(current.value);

    if (Array.isArray(current.value)) {
      for (const item of current.value) queue.push({ value: item, depth: current.depth + 1 });
      continue;
    }

    const record = current.value as Record<string, unknown>;
    records.push(record);
    for (const [key, value] of Object.entries(record)) {
      if (NON_SENDER_BRANCHES.has(key.toLowerCase())) continue;
      if (value && typeof value === 'object') {
        queue.push({ value, depth: current.depth + 1 });
      }
    }
  }
  return records;
}

export function webhookScalar(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of [
    'phone_number',
    'phoneNumber',
    'phone',
    'wa_id',
    'waId',
    'mobile',
    'number',
    'value',
    'url',
    'link',
    'text',
    'body',
    'title',
    'name',
  ]) {
    const nested = record[key];
    if (typeof nested === 'string' || typeof nested === 'number') return String(nested).trim();
  }
  return '';
}

export function webhookText(records: Array<Record<string, unknown>>, keys: string[]): string {
  for (const record of records) {
    for (const key of keys) {
      const value = webhookScalar(record[key]);
      if (value) return value;
    }
  }
  return '';
}

function collectLeafStrings(
  value: unknown,
  depth = 0,
  out: string[] = [],
  seen = new Set<string>(),
  visited = new WeakSet<object>()
): string[] {
  if (depth > 8 || out.length >= 64) return out;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (visited.has(value)) return out;
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) collectLeafStrings(item, depth + 1, out, seen, visited);
    return out;
  }

  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    if (NON_SENDER_BRANCHES.has(lowerKey) || IGNORED_FALLBACK_TEXT_KEYS.has(lowerKey)) continue;
    collectLeafStrings(nested, depth + 1, out, seen, visited);
  }
  return out;
}

function extractPhoneCandidate(
  value: unknown,
  depth = 0
): { phoneKey: string; rawPhone: string } | null {
  if (depth > 4) return null;
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
    const rawPhone = String(value).trim();
    const phoneKey = normalizePhoneKey(rawPhone);
    return phoneKey ? { phoneKey, rawPhone } : null;
  }
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractPhoneCandidate(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of [
    'from',
    'wa_id',
    'waId',
    'whatsapp_number',
    'whatsappNumber',
    'wa_number',
    'waNumber',
    'phone_number',
    'phoneNumber',
    'whatsapp_phone',
    'whatsappPhone',
    'phone',
    'mobile',
    'number',
    'value',
    'user',
    'id',
  ]) {
    if (record[key] === undefined) continue;
    const found = extractPhoneCandidate(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

export function extractAiSensyPhone(
  records: Array<Record<string, unknown>>
): { phoneKey: string; rawPhone: string } | null {
  // Prefer explicit Meta Cloud API / AiSensy message & contact records first
  for (const record of records) {
    if (Array.isArray(record.messages)) {
      const fromMsg = extractPhoneCandidate(record.messages);
      if (fromMsg) return fromMsg;
    }
    if (Array.isArray(record.contacts)) {
      const fromContact = extractPhoneCandidate(record.contacts);
      if (fromContact) return fromContact;
    }
  }

  for (const record of records) {
    for (const key of PHONE_KEYS) {
      if (record[key] === undefined) continue;
      const candidate = extractPhoneCandidate(record[key]);
      if (candidate) return candidate;
    }
  }
  return null;
}

export function extractReferralFromText(text: string): string {
  if (!text) return 'DIRECT';
  REF_TAG_REGEX.lastIndex = 0;
  for (const match of text.matchAll(REF_TAG_REGEX)) {
    const rawToken = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!rawToken) continue;
    // Strip a trailing period only when it terminates a 12-digit numeric ID at sentence end.
    const cleanedToken = /^\d{12}\.$/.test(rawToken) ? rawToken.slice(0, -1) : rawToken;
    const normalized = normalizeRefId(cleanedToken);
    if (normalized !== 'DIRECT') {
      return normalized;
    }
  }
  return 'DIRECT';
}

export function extractAiSensyMessageTexts(records: Array<Record<string, unknown>>): string[] {
  const messageStrings: string[] = [];
  const seen = new Set<string>();

  for (const record of records) {
    if (Array.isArray(record.messages)) {
      for (const msgItem of record.messages) {
        if (!msgItem || typeof msgItem !== 'object') continue;
        const msgRec = msgItem as Record<string, unknown>;
        for (const key of [
          'text',
          'body',
          'caption',
          'content',
          'button',
          'interactive',
          'referral',
          'message_content',
          'message',
        ]) {
          if (msgRec[key] !== undefined) {
            collectLeafStrings(msgRec[key], 0, messageStrings, seen);
          }
        }
      }
    }

    for (const key of MESSAGE_TEXT_KEYS) {
      if (record[key] !== undefined) {
        collectLeafStrings(record[key], 0, messageStrings, seen);
      }
    }
  }

  return messageStrings;
}

export function extractAiSensyReferral(records: Array<Record<string, unknown>>): {
  refId: string;
  messageText: string;
} {
  const messageStrings = extractAiSensyMessageTexts(records);
  const joinedMessageText = messageStrings.join(' ');

  for (const text of messageStrings) {
    const refId = extractReferralFromText(text);
    if (refId !== 'DIRECT') {
      return { refId, messageText: joinedMessageText };
    }
  }

  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (IGNORED_FALLBACK_TEXT_KEYS.has(key.toLowerCase())) continue;
      if (typeof value === 'string') {
        const refId = extractReferralFromText(value);
        if (refId !== 'DIRECT') {
          return { refId, messageText: joinedMessageText || value.trim() };
        }
      }
    }
  }

  return { refId: 'DIRECT', messageText: joinedMessageText };
}

export function extractAiSensyMessageId(records: Array<Record<string, unknown>>): string {
  for (const record of records) {
    if (Array.isArray(record.messages)) {
      for (const item of record.messages) {
        if (item && typeof item === 'object') {
          const msgId = (item as Record<string, unknown>).id;
          if (typeof msgId === 'string' && msgId.trim()) return msgId.trim().slice(0, 128);
        }
      }
    }

    for (const key of [
      'wamid',
      'message_id',
      'messageId',
      'wa_message_id',
      'waMessageId',
      'msg_id',
      'msgId',
    ]) {
      const val = record[key];
      if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 128);
    }

    const msgObj = record.message;
    if (msgObj && typeof msgObj === 'object' && !Array.isArray(msgObj)) {
      const nestedId = (msgObj as Record<string, unknown>).id;
      if (typeof nestedId === 'string' && nestedId.trim()) return nestedId.trim().slice(0, 128);
    }
  }
  return '';
}

function hasInboundAiSensyMessage(
  records: Array<Record<string, unknown>>,
  parsedRefId: string,
  messageText: string
): boolean {
  if (parsedRefId !== 'DIRECT' || messageText.trim().length > 0) return true;

  for (const record of records) {
    if (Array.isArray(record.messages) && record.messages.length > 0) return true;
    const sender = record.sender;
    if (typeof sender === 'string' && sender.trim().toUpperCase() === 'USER') return true;
    if (sender && typeof sender === 'object' && !Array.isArray(sender)) {
      if ((sender as Record<string, unknown>).user !== undefined) return true;
    }
  }

  const topicText = webhookText(records, [
    'topic',
    'event',
    'eventType',
    'event_type',
    'webhook_event',
  ]).toLowerCase();
  return (
    topicText === 'messages' ||
    topicText.includes('message.sender.user') ||
    topicText.includes('message_received') ||
    topicText.includes('incoming_message') ||
    topicText.includes('inbound')
  );
}

export function isNonInboundAiSensyWebhook(
  records: Array<Record<string, unknown>>,
  parsedRefId = 'DIRECT',
  messageText = ''
): boolean {
  const eventHintParts: string[] = [];
  for (const record of records) {
    for (const key of [
      'topic',
      'event',
      'eventType',
      'event_type',
      'webhookType',
      'webhook_type',
      'webhook_event',
    ]) {
      const val = record[key];
      if (typeof val === 'string' && val.trim()) {
        eventHintParts.push(val.trim().toLowerCase());
      }
    }
  }
  const rootType = webhookText(records.slice(0, 2), ['type']).toLowerCase();
  if (rootType) eventHintParts.push(rootType);
  const combinedEventHint = eventHintParts.join(' ');

  if (
    combinedEventHint &&
    /(?:statuses|status|deliver|read|failed|ack|message-event|message\.sender\.api|outbound|sent|enqueued)/.test(
      combinedEventHint
    )
  ) {
    return true;
  }

  let hasStatusesArray = false;
  let hasMessagesArray = false;
  for (const record of records) {
    if (Array.isArray(record.statuses) && record.statuses.length > 0) hasStatusesArray = true;
    if (Array.isArray(record.messages) && record.messages.length > 0) hasMessagesArray = true;

    const direction =
      typeof record.direction === 'string' ? record.direction.trim().toLowerCase() : '';
    if (direction === 'outbound' || direction === 'outgoing') return true;

    if (typeof record.sender === 'string') {
      const senderUpper = record.sender.trim().toUpperCase();
      if (senderUpper === 'API' || senderUpper === 'BOT' || senderUpper === 'SYSTEM') {
        return true;
      }
    }

    for (const key of ['fromMe', 'isFromMe', 'is_from_me']) {
      if (record[key] === true || String(record[key]).toLowerCase() === 'true') {
        return true;
      }
    }
  }

  if (hasStatusesArray && !hasMessagesArray) {
    return true;
  }

  if (hasInboundAiSensyMessage(records, parsedRefId, messageText)) {
    return false;
  }

  const msgStatus = webhookText(records, [
    'status',
    'messageStatus',
    'message_status',
  ]).toUpperCase();
  return ['SENT', 'DELIVERED', 'READ', 'FAILED', 'ENQUEUED', 'SUBMITTED'].includes(msgStatus);
}

export function buildTrackedFunnelUrl(
  phoneKey: string,
  refId: string,
  appUrl?: string
): string {
  const appBase = safeHttpUrl(appUrl ?? process.env.APP_URL, DEFAULT_APP_URL);
  const funnelUrl = new URL('/', appBase);
  funnelUrl.searchParams.set('phone', phoneKey);
  funnelUrl.searchParams.set('ref', refId);
  return funnelUrl.toString();
}

const OPT_OUT_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const OPT_IN_KEYWORDS = new Set(['START', 'RESTART', 'UNSTOP', 'SUBSCRIBE']);

export function detectInboundOptAction(messageTexts: string[]): 'opt_out' | 'opt_in' | null {
  for (const rawText of messageTexts) {
    const normalized = rawText
      .trim()
      .toUpperCase()
      .replace(/[!.,?]+$/g, '')
      .trim();
    if (!normalized) continue;
    if (OPT_OUT_KEYWORDS.has(normalized)) return 'opt_out';
    if (OPT_IN_KEYWORDS.has(normalized)) return 'opt_in';
  }
  return null;
}

export interface AiSensyWebhookDeps {
  upsertWhatsAppReferral?: (rawPhone: string, rawRefId: string) => Promise<boolean | void>;
  findWhatsAppReferralByPhone?: (rawPhone: string) => Promise<string | null>;
  recordOptOut?: (rawPhone: string, source?: string, reason?: string) => Promise<boolean | void>;
  clearOptOut?: (rawPhone: string) => Promise<boolean | void>;
  claimDedupKey?: (
    dedupKey: string,
    provider: string,
    refId: string,
    ttlMs: number
  ) => Promise<{ claimed: boolean; existingRef: string | null }>;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  sendAiSensyTemplate?: typeof sendAiSensyTemplate;
  getAppUrl?: () => string | undefined;
  getCampaignName?: () => string;
  dedupTtlMs?: number;
}

interface DedupEntry {
  expiresAt: number;
  ref: string;
}

export function createAiSensyWebhookHandler(deps: AiSensyWebhookDeps = {}) {
  const upsertReferral = deps.upsertWhatsAppReferral ?? upsertWhatsAppReferral;
  const findReferral = deps.findWhatsAppReferralByPhone ?? findWhatsAppReferralByPhone;
  const recordOptOut =
    deps.recordOptOut ??
    (async (rawPhone: string, source?: string, reason?: string) => {
      if (!(process.env.DATABASE_URL || '').trim()) return false;
      return recordWhatsAppOptOut(rawPhone, source, reason);
    });
  const clearOptOut =
    deps.clearOptOut ??
    (async (rawPhone: string) => {
      if (!(process.env.DATABASE_URL || '').trim()) return false;
      return clearWhatsAppOptOut(rawPhone);
    });
  const notifyWhatsApp = deps.sendWhatsAppNotification ?? sendWhatsAppNotification;
  const legacySendTemplate = deps.sendAiSensyTemplate;
  const getAppUrl = deps.getAppUrl ?? (() => process.env.APP_URL);
  const getCampaignName = deps.getCampaignName;
  const dedupTtlMs = deps.dedupTtlMs ?? 60_000;
  const recentDeliveries = new Map<string, DedupEntry>();

  const claimDedup =
    deps.claimDedupKey ??
    (async (dedupKey: string, provider: string, refId: string, ttlMs: number) => {
      if ((process.env.DATABASE_URL || '').trim()) {
        try {
          return await claimWebhookDedupKey(dedupKey, provider, refId, ttlMs);
        } catch (err) {
          console.warn('[Webhook Dedup] Falling back to memory dedup:', (err as Error).message);
        }
      }
      const existing = pruneAndReadDuplicate(dedupKey);
      if (existing) {
        return { claimed: false, existingRef: existing.ref };
      }
      if (ttlMs > 0) {
        recentDeliveries.set(dedupKey, {
          expiresAt: Date.now() + ttlMs,
          ref: refId,
        });
      }
      return { claimed: true, existingRef: null };
    });

  function pruneAndReadDuplicate(key: string): DedupEntry | null {
    const now = Date.now();
    const existing = recentDeliveries.get(key);
    if (existing && existing.expiresAt > now) {
      return existing;
    }
    if (existing) {
      recentDeliveries.delete(key);
    }
    if (recentDeliveries.size > 2000) {
      for (const [entryKey, entry] of recentDeliveries.entries()) {
        if (entry.expiresAt <= now) {
          recentDeliveries.delete(entryKey);
        }
      }
    }
    return null;
  }

  return async (req: Request, res: Response): Promise<void> => {
    let payload: unknown = req.body;
    if (typeof payload === 'string') {
      const trimmed = payload.trim();
      if (!trimmed) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
      try {
        payload = JSON.parse(trimmed);
      } catch {
        console.warn('[AiSensy Webhook] Rejected malformed JSON string payload.');
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
    }

    if (!payload || typeof payload !== 'object') {
      console.warn('[AiSensy Webhook] Rejected non-object webhook payload.');
      res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
      return;
    }

    const allRecords = collectWebhookRecords(payload);
    const inboundRecords = collectInboundRecords(payload);
    const { refId: parsedRefId, messageText } = extractAiSensyReferral(inboundRecords);

    if (isNonInboundAiSensyWebhook(allRecords, parsedRefId, messageText)) {
      console.info('[AiSensy Webhook] Ignored non-inbound webhook event.');
      res.status(200).json({ ok: true, ignored: true });
      return;
    }

    const phoneCandidate = extractAiSensyPhone(inboundRecords);
    if (!phoneCandidate) {
      const topKeys = Object.keys(payload as Record<string, unknown>);
      console.warn(
        `[AiSensy Webhook] Missing or invalid phone in payload (keys: ${topKeys.join(', ') || 'none'}, parsedRef: ${parsedRefId}).`
      );
      res.status(200).json({ ok: true, warning: 'phone_not_found' });
      return;
    }

    const { phoneKey, rawPhone } = phoneCandidate;
    const inboundTexts = extractAiSensyMessageTexts(inboundRecords);
    const optAction = detectInboundOptAction(inboundTexts);
    const messageId = extractAiSensyMessageId(inboundRecords);
    const dedupKey = messageId
      ? `msg:${messageId}`
      : `content:${phoneKey}:${parsedRefId}:${messageText.trim().toLowerCase().slice(0, 200)}`;
    const ttl = messageId ? Math.max(dedupTtlMs, 10 * 60_000) : dedupTtlMs;

    if (optAction === 'opt_out') {
      const claim = await claimDedup(dedupKey, 'aisensy', 'OPT_OUT', ttl);
      if (!claim.claimed) {
        res.status(200).json({ ok: true, duplicate: true, optedOut: true });
        return;
      }
      await recordOptOut(rawPhone, 'inbound_keyword', messageText.slice(0, 200));
      console.info(`[WhatsApp Webhook] Recorded opt-out for phone=***${phoneKey.slice(-4)}`);
      res.status(200).json({ ok: true, optedOut: true, templateSent: false });
      return;
    }

    let effectiveRefId = parsedRefId;
    if (effectiveRefId === 'DIRECT') {
      const existingRef = await findReferral(phoneKey);
      if (existingRef) {
        effectiveRefId = existingRef;
      }
    }

    const claim = await claimDedup(dedupKey, 'aisensy', effectiveRefId, ttl);
    if (!claim.claimed) {
      const dupRef = claim.existingRef ?? effectiveRefId;
      console.info(
        `[AiSensy Webhook] Deduplicated inbound phone=***${phoneKey.slice(-4)} ref=${dupRef}`
      );
      res.status(200).json({ ok: true, duplicate: true, ref: dupRef });
      return;
    }

    if (optAction === 'opt_in') {
      await clearOptOut(rawPhone);
    }

    if (parsedRefId !== 'DIRECT') {
      await upsertReferral(rawPhone, parsedRefId);
    }

    const trackedUrl = buildTrackedFunnelUrl(phoneKey, effectiveRefId, getAppUrl());
    const campaignOverride = getCampaignName ? getCampaignName().trim() : undefined;

    console.info(
      `[AiSensy Webhook] Inbound phone=***${phoneKey.slice(-4)} parsedRef=${parsedRefId} effectiveRef=${effectiveRefId} campaign=${campaignOverride || process.env.AISENSY_FUNNEL_CAMPAIGN || 'DEFAULT'}`
    );

    let templateSent = false;
    if (legacySendTemplate) {
      templateSent = await legacySendTemplate({
        campaignName: campaignOverride ?? (process.env.AISENSY_FUNNEL_CAMPAIGN || '').trim(),
        destinationPhone: phoneKey,
        userName: 'Prospect',
        templateParams: ['Prospect', trackedUrl],
      });
    } else {
      const sendResult = await notifyWhatsApp({
        workflow: 'funnel_link_reply',
        destinationPhone: phoneKey,
        recipientName: 'Prospect',
        variables: {
          recipientName: 'Prospect',
          trackedUrl,
        },
        campaignNameOverride: campaignOverride,
      });
      templateSent = sendResult.accepted;
    }

    res.status(200).json({
      ok: true,
      ref: effectiveRefId,
      templateSent,
    });
  };
}
