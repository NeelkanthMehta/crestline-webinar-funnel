import crypto from 'crypto';
import {
  type DownlineRecord,
  findMatchingSponsorDownline,
  getPool,
  normalizePhoneKey,
  type QueryRunner,
} from './db.ts';
import {
  dispatchPersistedOutboundJobById,
  recordBlockedOutboundJob,
  schedulePendingOutboundJob,
  type TelegramSendRequest,
} from './notificationJobs.ts';
import { isDownlineTelegramEligible, isPgPoolLike } from './notificationScheduler.ts';
import type { WhatsAppSendResult } from './whatsapp.ts';
import type { InboundServiceWindowEvidence } from './wanotifierMessaging.ts';

/**
 * Storage constants reusing the existing `webhook_events` table
 * (no new tables or migrations required).
 *
 * `provider = 'wanotifier_conversion'` intentionally isolates these records from
 * `findRecoverableWebhookEvents` and `markStaleDispatchedWebhookEventsUncertain`
 * (both strictly filter `event_type = 'message.received'`), while `phone_key`
 * keeps them aligned with existing privacy erasure and retention checks.
 */
export const CONVERSION_STORAGE_PROVIDER = 'wanotifier_conversion';
export const CONVERSION_CONTEXT_EVENT_TYPE = 'conversion.context';
export const CONVERSION_OUTCOME_EVENT_TYPE = 'conversion.outcome';
export const FOREVER_JOIN_BASE_URL = 'https://foreverliving.com/join';
export const FOREVER_JOIN_STORE = 'IND';
export const FOREVER_JOIN_LANGUAGE = 'en-US';
export const CONVERSION_CONTEXT_MAX_TTL_MS = 24 * 60 * 60 * 1000;

export type ConversionOptionNumber = 1 | 2 | 3;
export type ConversionOutcomeKind = 'speak_to_sponsor' | 'ready_to_join' | 'need_more_time';

export interface ActiveConversionContext {
  journeyId: string;
  phoneKey: string;
  rawPhone: string;
  leadId: number;
  leadName: string;
  downlineId: number;
  sponsorCode: string;
  sourceEventId: string;
  sourceMessageId: string | null;
  inboundTimestampIso: string;
  serviceWindowExpiresAtIso: string;
  journeyExpiresAtIso: string;
  status: 'active' | 'completed';
  selectedOption: ConversionOptionNumber | null;
  outcome: ConversionOutcomeKind | null;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface ProspectSponsorResolution {
  leadStatus: 'found' | 'missing';
  sponsorStatus: 'resolved' | 'missing' | 'ambiguous' | 'inactive';
  lead: {
    id: number;
    name: string;
    phone: string;
  } | null;
  sponsor: DownlineRecord | null;
}

export interface ConversionFlowDeps {
  runner?: QueryRunner;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  checkDownlineTelegramEligible?: typeof isDownlineTelegramEligible;
  sendTelegramNotification?: (req: TelegramSendRequest) => Promise<WhatsAppSendResult>;
}

export interface ConversionHandleResult {
  handled: boolean;
  action:
    | 'not_conversion'
    | 'join_menu_sent'
    | 'join_unknown_lead'
    | 'join_sponsor_unavailable'
    | 'option_1_speak_to_sponsor'
    | 'option_2_ready_to_join'
    | 'option_3_need_more_time'
    | 'duplicate_selection_ignored';
  replyBody: string | null;
  journeyId: string | null;
  leadId: number | null;
  downlineId: number | null;
  outcome: ConversionOutcomeKind | null;
  telegramJobId: number | null;
  telegramJobStatus: 'pending' | 'accepted' | 'blocked_provider_unavailable' | 'suppressed' | null;
  signupLinkFound: boolean;
}

/**
 * Recognizes `JOIN` strictly as an exact keyword, ignoring case and surrounding whitespace.
 * Does NOT match inside sentences, referral codes, or words like "rejoin" or "JOIN now".
 */
export function isExactJoinKeyword(messageTexts: string[]): boolean {
  for (const raw of messageTexts) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (/^JOIN$/i.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Recognizes exact numeric conversion replies `1`, `2`, or `3` only.
 * Callers MUST still verify an active unexpired JOIN conversion context
 * for the authenticated sender before taking any business action.
 */
export function detectExactConversionOption(messageTexts: string[]): ConversionOptionNumber | null {
  for (const raw of messageTexts) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '1') return 1;
    if (trimmed === '2') return 2;
    if (trimmed === '3') return 3;
  }
  return null;
}

export function formatJoinMenuMessage(): string {
  return [
    'Thank you for your interest in exploring this business opportunity!',
    '',
    'We would be happy to help you take the next step.',
    '',
    'Please reply with the number corresponding to your preference:',
    '',
    '1 — Speak to my sponsor',
    "2 — I'm ready to join",
    '3 — I need more time',
    '',
    'We look forward to supporting you on your journey.',
    '',
    'Regards,',
    'Rajiv Mehta',
  ].join('\n');
}

export function formatUnknownLeadReply(): string {
  return [
    'Thank you for your interest in exploring this business opportunity!',
    '',
    'We could not locate your registration details from this WhatsApp number. Please reply with your registered details or contact our team so we can assist you further.',
    '',
    'Regards,',
    'Rajiv Mehta',
  ].join('\n');
}

export function formatAmbiguousOrMissingSponsorReply(): string {
  return [
    'Thank you for your interest in exploring this business opportunity!',
    '',
    'We have received your message. Our team will verify your sponsor details before sharing the next step so you receive the right guidance.',
    '',
    'Regards,',
    'Rajiv Mehta',
  ].join('\n');
}

function formatApprovedSponsorContact(phone: string | null | undefined): string | null {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  if (digits.length === 10) return `+91 ${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2)}`;
  }
  return `+${digits}`;
}

export function formatOption1Reply(input: {
  sponsorName: string | null;
  sponsorContact: string | null;
  forwardedToSponsor: boolean;
}): string {
  if (!input.sponsorName) {
    return [
      'Thank you for your request to speak with a sponsor.',
      '',
      'We have recorded your request, and our team will review your details and assist you with a personal discussion shortly.',
    ].join('\n');
  }

  const lines = [
    'Certainly! Your sponsor will be happy to assist you.',
    '',
    `Your sponsor: ${input.sponsorName}`,
  ];
  if (input.sponsorContact) {
    lines.push(`Contact: ${input.sponsorContact}`);
  }
  lines.push('');
  if (input.forwardedToSponsor) {
    lines.push('We have forwarded your request to your sponsor for a personal discussion.');
  } else {
    lines.push(
      'We have recorded your request for follow-up, as instant notification to your sponsor is currently unavailable.'
    );
  }
  return lines.join('\n');
}

export function formatOption2Reply(input: {
  signupLink: string | null;
  notifiedSponsor: boolean;
}): string {
  if (input.signupLink) {
    return [
      'Wonderful! We are pleased that you are ready to take the next step.',
      '',
      'Please use the official Forever registration link below to proceed:',
      '',
      input.signupLink,
      '',
      input.notifiedSponsor
        ? 'Your sponsor will be available to guide you through the registration process.'
        : 'We have recorded your interest for follow-up, and your sponsor will be available to guide you through the registration process.',
    ].join('\n');
  }

  if (input.notifiedSponsor) {
    return [
      'Wonderful! We are pleased that you are ready to take the next step.',
      '',
      'Your official sponsor-specific registration link is not currently available here. We have notified your sponsor to share the official Forever registration link and guide you through the registration process.',
    ].join('\n');
  }

  return [
    'Wonderful! We are pleased that you are ready to take the next step.',
    '',
    'We have recorded your interest. Our team will verify your details, share the official Forever registration link, and guide you through the registration process shortly.',
  ].join('\n');
}

export function formatOption3Reply(): string {
  return [
    'Absolutely! We understand that making an informed decision takes time.',
    '',
    'Please feel free to contact us whenever you are ready or have any questions.',
    '',
    'We look forward to assisting you.',
  ].join('\n');
}

/**
 * Normalizes a Forever FBO ID strictly as a string:
 * removes hyphens and whitespace and requires exactly 12 ASCII digits.
 * Returns `null` for missing, non-string, or malformed values.
 */
export function normalizeForeverFboId(rawMemberId: unknown): string | null {
  if (typeof rawMemberId !== 'string') return null;
  const normalized = rawMemberId.replace(/[-\s]+/g, '');
  return /^\d{12}$/.test(normalized) ? normalized : null;
}

/**
 * Deterministically builds the approved official Forever India sponsor-specific
 * joining URL using strictly the assigned sponsor's normalized 12-digit `member_id`.
 *
 * Format: https://foreverliving.com/join?store=IND&language=en-US&fboId=<12-digit FBO ID>
 *
 * Never substitutes `downlines.id`, `sponsor_code`, phone number, the proprietor's
 * FBO ID, or another sponsor's FBO ID. Returns `null` when unavailable or invalid.
 */
export function buildOfficialForeverSignupUrl(
  sponsor: Pick<DownlineRecord, 'member_id'> | null | undefined
): string | null {
  if (!sponsor) return null;
  const fboId = normalizeForeverFboId(sponsor.member_id);
  if (!fboId) return null;

  const url = new URL(FOREVER_JOIN_BASE_URL);
  url.searchParams.set('store', FOREVER_JOIN_STORE);
  url.searchParams.set('language', FOREVER_JOIN_LANGUAGE);
  url.searchParams.set('fboId', fboId);
  return url.toString();
}

export function resolveOfficialSponsorSignupLink(
  sponsor: Pick<DownlineRecord, 'member_id'> | null | undefined
): string | null {
  return buildOfficialForeverSignupUrl(sponsor);
}

interface LeadAttributionRow {
  id: number;
  name: string;
  phone: string;
  assigned_downline_id: number | null;
  sponsor_id: string | null;
  referral_phone: string | null;
  ref_id: string | null;
}

/**
 * Authoritatively resolves the prospect and assigned sponsor solely from the
 * authenticated sender's normalized phone key and existing database attribution.
 *
 * Safety rules:
 * - Never matches by name or untrusted inbound message text.
 * - Never picks an arbitrary latest lead when conflicting sponsors exist.
 * - Never falls back to round-robin or another sponsor.
 */
export async function resolveProspectAndSponsorByPhone(
  phoneKey: string,
  runner: QueryRunner = getPool()
): Promise<ProspectSponsorResolution> {
  const cleanKey = normalizePhoneKey(phoneKey);
  if (!cleanKey) {
    return { leadStatus: 'missing', sponsorStatus: 'missing', lead: null, sponsor: null };
  }

  const leadRes = await runner.query<LeadAttributionRow>(
    `SELECT id, name, phone, assigned_downline_id, sponsor_id, referral_phone, ref_id
     FROM leads
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
     ORDER BY id DESC`,
    [cleanKey]
  );
  const rows = leadRes.rows;
  if (rows.length === 0) {
    return { leadStatus: 'missing', sponsorStatus: 'missing', lead: null, sponsor: null };
  }

  const distinctAssignedIds = Array.from(
    new Set(
      rows
        .map((r) => r.assigned_downline_id)
        .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0)
    )
  );

  if (distinctAssignedIds.length > 1) {
    return {
      leadStatus: 'found',
      sponsorStatus: 'ambiguous',
      lead: { id: rows[0].id, name: rows[0].name, phone: rows[0].phone },
      sponsor: null,
    };
  }

  if (distinctAssignedIds.length === 1) {
    const downlineId = distinctAssignedIds[0];
    const matchingLead = rows.find((r) => r.assigned_downline_id === downlineId) ?? rows[0];
    const dlRes = await runner.query<DownlineRecord>(
      'SELECT * FROM downlines WHERE id = $1 LIMIT 1',
      [downlineId]
    );
    const dl = dlRes.rows[0] ?? null;
    if (!dl || !dl.is_active) {
      return {
        leadStatus: 'found',
        sponsorStatus: 'inactive',
        lead: { id: matchingLead.id, name: matchingLead.name, phone: matchingLead.phone },
        sponsor: null,
      };
    }
    return {
      leadStatus: 'found',
      sponsorStatus: 'resolved',
      lead: { id: matchingLead.id, name: matchingLead.name, phone: matchingLead.phone },
      sponsor: dl,
    };
  }

  // No assigned_downline_id yet on any lead row — check whether there is a single
  // unambiguous authoritative sponsor_id / ref_id / referral_phone attribution.
  const distinctSponsorHints = Array.from(
    new Set(
      rows
        .map((r) => {
          const code = (r.sponsor_id || r.ref_id || '').trim().toUpperCase();
          return code && code !== 'DIRECT' ? code : '';
        })
        .filter(Boolean)
    )
  );
  const distinctRefPhones = Array.from(
    new Set(
      rows
        .map((r) => normalizePhoneKey(r.referral_phone))
        .filter((k): k is string => Boolean(k))
    )
  );

  if (distinctSponsorHints.length > 1 || distinctRefPhones.length > 1) {
    return {
      leadStatus: 'found',
      sponsorStatus: 'ambiguous',
      lead: { id: rows[0].id, name: rows[0].name, phone: rows[0].phone },
      sponsor: null,
    };
  }

  const singleSponsorHint = distinctSponsorHints[0] ?? null;
  const singleRefPhone = distinctRefPhones[0] ?? null;
  if (!singleSponsorHint && !singleRefPhone) {
    return {
      leadStatus: 'found',
      sponsorStatus: 'missing',
      lead: { id: rows[0].id, name: rows[0].name, phone: rows[0].phone },
      sponsor: null,
    };
  }

  const matchedDl = await findMatchingSponsorDownline(singleSponsorHint, singleRefPhone, runner);
  if (!matchedDl || !matchedDl.is_active) {
    return {
      leadStatus: 'found',
      sponsorStatus: 'missing',
      lead: { id: rows[0].id, name: rows[0].name, phone: rows[0].phone },
      sponsor: null,
    };
  }

  const matchingLead = rows[0];
  return {
    leadStatus: 'found',
    sponsorStatus: 'resolved',
    lead: { id: matchingLead.id, name: matchingLead.name, phone: matchingLead.phone },
    sponsor: matchedDl,
  };
}

function contextDeliveryId(phoneKey: string): string {
  return `conv:ctx:${phoneKey}`.slice(0, 128);
}

function outcomeDeliveryId(phoneKey: string, journeyId: string): string {
  return `conv:outcome:${phoneKey}:${journeyId}`.slice(0, 128);
}

function parseConversionContext(raw: unknown, expectedPhoneKey: string): ActiveConversionContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.journeyId !== 'string' || !r.journeyId.trim()) return null;
  if (r.phoneKey !== expectedPhoneKey) return null;
  if (typeof r.leadId !== 'number' || !Number.isInteger(r.leadId) || r.leadId < 1) return null;
  if (typeof r.downlineId !== 'number' || !Number.isInteger(r.downlineId) || r.downlineId < 1) return null;
  if (typeof r.serviceWindowExpiresAtIso !== 'string' || typeof r.journeyExpiresAtIso !== 'string') {
    return null;
  }
  const status = r.status === 'active' || r.status === 'completed' ? r.status : null;
  if (!status) return null;

  return {
    journeyId: r.journeyId.trim(),
    phoneKey: expectedPhoneKey,
    rawPhone: typeof r.rawPhone === 'string' ? r.rawPhone : expectedPhoneKey,
    leadId: r.leadId,
    leadName: typeof r.leadName === 'string' ? r.leadName : 'Prospect',
    downlineId: r.downlineId,
    sponsorCode: typeof r.sponsorCode === 'string' ? r.sponsorCode : '',
    sourceEventId: typeof r.sourceEventId === 'string' ? r.sourceEventId : '',
    sourceMessageId: typeof r.sourceMessageId === 'string' ? r.sourceMessageId : null,
    inboundTimestampIso: typeof r.inboundTimestampIso === 'string' ? r.inboundTimestampIso : '',
    serviceWindowExpiresAtIso: r.serviceWindowExpiresAtIso,
    journeyExpiresAtIso: r.journeyExpiresAtIso,
    status,
    selectedOption:
      r.selectedOption === 1 || r.selectedOption === 2 || r.selectedOption === 3
        ? r.selectedOption
        : null,
    outcome:
      r.outcome === 'speak_to_sponsor' ||
      r.outcome === 'ready_to_join' ||
      r.outcome === 'need_more_time'
        ? r.outcome
        : null,
    createdAtIso: typeof r.createdAtIso === 'string' ? r.createdAtIso : '',
    updatedAtIso: typeof r.updatedAtIso === 'string' ? r.updatedAtIso : '',
  };
}

export async function saveActiveConversionContext(
  ctx: ActiveConversionContext,
  runner: QueryRunner = getPool()
): Promise<void> {
  await runner.query(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts, processed_at
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'processed', 1, NOW())
    ON CONFLICT (provider, delivery_id) DO UPDATE
    SET recovery_payload = EXCLUDED.recovery_payload,
        ref_id = EXCLUDED.ref_id,
        status = 'processed',
        processed_at = NOW()`,
    [
      CONVERSION_STORAGE_PROVIDER,
      contextDeliveryId(ctx.phoneKey),
      CONVERSION_CONTEXT_EVENT_TYPE,
      ctx.phoneKey,
      (ctx.sponsorCode || 'DIRECT').slice(0, 32),
      JSON.stringify(ctx),
    ]
  );
}

export async function loadActiveConversionContext(
  phoneKey: string,
  nowMs: number,
  runner: QueryRunner = getPool()
): Promise<ActiveConversionContext | null> {
  const cleanKey = normalizePhoneKey(phoneKey);
  if (!cleanKey) return null;

  const res = await runner.query<{ recovery_payload: unknown }>(
    `SELECT recovery_payload
     FROM webhook_events
     WHERE provider = $1
       AND delivery_id = $2
       AND event_type = $3
     LIMIT 1`,
    [CONVERSION_STORAGE_PROVIDER, contextDeliveryId(cleanKey), CONVERSION_CONTEXT_EVENT_TYPE]
  );
  const ctx = parseConversionContext(res.rows[0]?.recovery_payload, cleanKey);
  if (!ctx || ctx.status !== 'active') return null;

  const journeyExpiryMs = Date.parse(ctx.journeyExpiresAtIso);
  const windowExpiryMs = Date.parse(ctx.serviceWindowExpiresAtIso);
  if (
    !Number.isFinite(journeyExpiryMs) ||
    !Number.isFinite(windowExpiryMs) ||
    nowMs >= journeyExpiryMs ||
    nowMs >= windowExpiryMs
  ) {
    return null;
  }

  return ctx;
}

async function claimAndCompleteConversionContext(
  ctx: ActiveConversionContext,
  option: ConversionOptionNumber,
  outcome: ConversionOutcomeKind,
  nowIso: string,
  runner: QueryRunner
): Promise<boolean> {
  const completed: ActiveConversionContext = {
    ...ctx,
    status: 'completed',
    selectedOption: option,
    outcome,
    updatedAtIso: nowIso,
  };
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET recovery_payload = $4::jsonb,
         processed_at = NOW()
     WHERE provider = $1
       AND delivery_id = $2
       AND event_type = $3
       AND recovery_payload->>'journeyId' = $5
       AND recovery_payload->>'status' = 'active'
     RETURNING id`,
    [
      CONVERSION_STORAGE_PROVIDER,
      contextDeliveryId(ctx.phoneKey),
      CONVERSION_CONTEXT_EVENT_TYPE,
      JSON.stringify(completed),
      ctx.journeyId,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function recordConversionOutcome(
  input: {
    journeyId: string;
    phoneKey: string;
    leadId: number | null;
    downlineId: number | null;
    sponsorCode: string | null;
    selectedOption: ConversionOptionNumber;
    outcome: ConversionOutcomeKind;
    sourceEventId: string;
    sourceMessageId: string | null;
    recordedAtIso: string;
    signupLinkProvided: boolean;
    telegramJobId: number | null;
    telegramJobStatus: string | null;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts, processed_at
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'processed', 1, NOW())
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id`,
    [
      CONVERSION_STORAGE_PROVIDER,
      outcomeDeliveryId(input.phoneKey, input.journeyId),
      CONVERSION_OUTCOME_EVENT_TYPE,
      input.phoneKey,
      (input.sponsorCode || 'DIRECT').slice(0, 32),
      JSON.stringify(input),
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Persists a pending/blocked sponsor conversion Telegram job using the supplied
 * transaction runner (NO external provider calls inside the transaction).
 */
async function persistSponsorConversionTelegramJob(input: {
  workflow: 'conversion_sponsor_discussion_dl' | 'conversion_ready_to_join_dl';
  journeyId: string;
  leadId: number;
  prospectName: string;
  prospectContact: string;
  sponsor: DownlineRecord;
  txRunner: QueryRunner;
  env: Record<string, string | undefined>;
  checkDlTelegram: typeof isDownlineTelegramEligible;
}): Promise<{
  jobId: number | null;
  jobStatus: 'pending' | 'blocked_provider_unavailable';
  shouldDispatch: boolean;
}> {
  const jobKey = `${input.workflow}:conv:${input.journeyId}`;
  const eligibility = await input.checkDlTelegram(input.sponsor, input.txRunner, input.env);
  if (!eligibility.allowed) {
    const blockedRow = await recordBlockedOutboundJob(
      {
        jobKey,
        channel: 'telegram',
        recipientRole: 'downline',
        workflow: input.workflow,
        downlineId: input.sponsor.id,
        leadId: input.leadId,
        recipientName: input.sponsor.member_name || '',
        variables: {
          prospectName: input.prospectName,
          prospectContact: input.prospectContact,
        },
        provider: 'telegram',
        reasonCode: eligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
        reasonMessage:
          eligibility.reasonMessage ||
          'Sponsor Telegram notification is unavailable; no WhatsApp fallback.',
        metadata: {
          journeyId: input.journeyId,
          source: 'p1_3_conversion',
        },
      },
      input.txRunner
    );
    return {
      jobId: blockedRow?.id ?? null,
      jobStatus: 'blocked_provider_unavailable',
      shouldDispatch: false,
    };
  }

  const jobRow = await schedulePendingOutboundJob(
    {
      jobKey,
      channel: 'telegram',
      recipientRole: 'downline',
      workflow: input.workflow,
      downlineId: input.sponsor.id,
      leadId: input.leadId,
      recipientName: input.sponsor.member_name || '',
      variables: {
        prospectName: input.prospectName,
        prospectContact: input.prospectContact,
      },
      metadata: {
        journeyId: input.journeyId,
        source: 'p1_3_conversion',
      },
    },
    input.txRunner
  );

  return {
    jobId: jobRow?.id ?? null,
    jobStatus: 'pending',
    shouldDispatch: Boolean(jobRow),
  };
}

/**
 * Dispatches a previously committed sponsor Telegram job strictly outside any DB transaction.
 */
async function dispatchCommittedSponsorConversionTelegram(input: {
  jobId: number | null;
  deps: ConversionFlowDeps;
  runner: QueryRunner;
}): Promise<{
  jobStatus: 'pending' | 'accepted' | 'blocked_provider_unavailable' | 'suppressed';
  forwarded: boolean;
}> {
  if (!input.jobId) {
    return { jobStatus: 'pending', forwarded: true };
  }
  try {
    const dispatchRes = await dispatchPersistedOutboundJobById(input.jobId, {
      runner: input.runner,
      getNowMs: input.deps.getNowMs,
      getEnv: input.deps.getEnv,
      ...(input.deps.sendTelegramNotification
        ? { sendTelegramNotification: input.deps.sendTelegramNotification }
        : {}),
      beforeClaimCheck: async () => ({ action: 'dispatch' }),
    });
    const finalStatus = dispatchRes.finalStatus;
    if (finalStatus === 'accepted') {
      return { jobStatus: 'accepted', forwarded: true };
    }
    if (finalStatus === 'blocked_provider_unavailable') {
      return { jobStatus: 'blocked_provider_unavailable', forwarded: false };
    }
    if (finalStatus === 'suppressed') {
      return { jobStatus: 'suppressed', forwarded: false };
    }
    // Still durably queued for retry by the cron scheduler.
    return { jobStatus: 'pending', forwarded: true };
  } catch {
    return { jobStatus: 'pending', forwarded: true };
  }
}

async function runInOptionalTransaction<T>(
  runner: QueryRunner,
  fn: (txRunner: QueryRunner) => Promise<T>
): Promise<T> {
  if (isPgPoolLike(runner)) {
    const client = await runner.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error on broken connection
      }
      throw err;
    } finally {
      client.release();
    }
  }
  return fn(runner);
}

export async function handleInboundConversionMessage(
  input: {
    phoneKey: string;
    rawPhone: string;
    inboundTexts: string[];
    parsedRefId: string;
    optAction: 'opt_out' | 'opt_in' | null;
    deliveryId: string;
    messageId: string | null;
    serviceWindow: InboundServiceWindowEvidence;
    nowMs: number;
  },
  deps: ConversionFlowDeps = {}
): Promise<ConversionHandleResult> {
  const noMatch: ConversionHandleResult = {
    handled: false,
    action: 'not_conversion',
    replyBody: null,
    journeyId: null,
    leadId: null,
    downlineId: null,
    outcome: null,
    telegramJobId: null,
    telegramJobStatus: null,
    signupLinkFound: false,
  };

  // Preserve referral keyword handling and prioritize opt-out/opt-in commands.
  if (input.optAction !== null || input.parsedRefId !== 'DIRECT') {
    return noMatch;
  }

  const runner = deps.runner ?? getPool();
  const isJoin = isExactJoinKeyword(input.inboundTexts);

  if (isJoin) {
    const resolution = await resolveProspectAndSponsorByPhone(input.phoneKey, runner);
    if (resolution.leadStatus === 'missing' || !resolution.lead) {
      return {
        ...noMatch,
        handled: true,
        action: 'join_unknown_lead',
        replyBody: formatUnknownLeadReply(),
      };
    }

    if (resolution.sponsorStatus !== 'resolved' || !resolution.sponsor) {
      return {
        ...noMatch,
        handled: true,
        action: 'join_sponsor_unavailable',
        replyBody: formatAmbiguousOrMissingSponsorReply(),
        leadId: resolution.lead.id,
      };
    }

    const inboundMs = Date.parse(input.serviceWindow.inboundTimestampIso);
    const windowExpiryMs = input.serviceWindow.serviceWindowExpiresAtIso
      ? Date.parse(input.serviceWindow.serviceWindowExpiresAtIso)
      : inboundMs + CONVERSION_CONTEXT_MAX_TTL_MS;
    const journeyExpiryMs = Math.min(
      Number.isFinite(windowExpiryMs) ? windowExpiryMs : input.nowMs + CONVERSION_CONTEXT_MAX_TTL_MS,
      (Number.isFinite(inboundMs) ? inboundMs : input.nowMs) + CONVERSION_CONTEXT_MAX_TTL_MS
    );

    const journeyId = crypto.randomUUID();
    const nowIso = new Date(input.nowMs).toISOString();
    const ctx: ActiveConversionContext = {
      journeyId,
      phoneKey: input.phoneKey,
      rawPhone: input.rawPhone,
      leadId: resolution.lead.id,
      leadName: resolution.lead.name || 'Prospect',
      downlineId: resolution.sponsor.id,
      sponsorCode: resolution.sponsor.sponsor_code || '',
      sourceEventId: input.deliveryId,
      sourceMessageId: input.messageId,
      inboundTimestampIso: input.serviceWindow.inboundTimestampIso,
      serviceWindowExpiresAtIso: new Date(windowExpiryMs).toISOString(),
      journeyExpiresAtIso: new Date(journeyExpiryMs).toISOString(),
      status: 'active',
      selectedOption: null,
      outcome: null,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    await saveActiveConversionContext(ctx, runner);

    return {
      handled: true,
      action: 'join_menu_sent',
      replyBody: formatJoinMenuMessage(),
      journeyId,
      leadId: ctx.leadId,
      downlineId: ctx.downlineId,
      outcome: null,
      telegramJobId: null,
      telegramJobStatus: null,
      signupLinkFound: false,
    };
  }

  // Exact replies 1, 2, 3 are ONLY recognized inside an active unexpired JOIN journey.
  const option = detectExactConversionOption(input.inboundTexts);
  if (option === null) {
    return noMatch;
  }

  const activeCtx = await loadActiveConversionContext(input.phoneKey, input.nowMs, runner);
  if (!activeCtx) {
    return noMatch;
  }

  const outcome: ConversionOutcomeKind =
    option === 1 ? 'speak_to_sponsor' : option === 2 ? 'ready_to_join' : 'need_more_time';
  const nowIso = new Date(input.nowMs).toISOString();
  const env = (deps.getEnv ?? (() => process.env))();
  const checkDlTelegram = deps.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
  const prospectContact =
    formatApprovedSponsorContact(activeCtx.rawPhone || activeCtx.phoneKey) ?? activeCtx.phoneKey;

  // Atomically execute context completion, sponsor revalidation, durable Telegram
  // job persistence, and outcome recording inside ONE short database transaction.
  // External provider HTTP calls occur strictly AFTER COMMIT.
  const txResult = await runInOptionalTransaction(runner, async (txRunner) => {
    const claimed = await claimAndCompleteConversionContext(
      activeCtx,
      option,
      outcome,
      nowIso,
      txRunner
    );
    if (!claimed) {
      return {
        claimed: false as const,
        sponsor: null as DownlineRecord | null,
        signupLink: null as string | null,
        telegramJobId: null as number | null,
        telegramJobStatus: null as 'pending' | 'blocked_provider_unavailable' | null,
        shouldDispatchTelegram: false,
      };
    }

    if (option === 3) {
      await recordConversionOutcome(
        {
          journeyId: activeCtx.journeyId,
          phoneKey: activeCtx.phoneKey,
          leadId: activeCtx.leadId,
          downlineId: activeCtx.downlineId,
          sponsorCode: activeCtx.sponsorCode,
          selectedOption: 3,
          outcome: 'need_more_time',
          sourceEventId: input.deliveryId,
          sourceMessageId: input.messageId,
          recordedAtIso: nowIso,
          signupLinkProvided: false,
          telegramJobId: null,
          telegramJobStatus: null,
        },
        txRunner
      );
      return {
        claimed: true as const,
        sponsor: null as DownlineRecord | null,
        signupLink: null as string | null,
        telegramJobId: null as number | null,
        telegramJobStatus: null as 'pending' | 'blocked_provider_unavailable' | null,
        shouldDispatchTelegram: false,
      };
    }

    // Re-verify the assigned downline from authoritative DB state inside the transaction.
    const dlRes = await txRunner.query<DownlineRecord>(
      'SELECT * FROM downlines WHERE id = $1 AND is_active = TRUE LIMIT 1',
      [activeCtx.downlineId]
    );
    const sponsor = dlRes.rows[0] ?? null;
    const signupLink =
      option === 2 && sponsor ? buildOfficialForeverSignupUrl(sponsor) : null;
    const workflow =
      option === 1 ? 'conversion_sponsor_discussion_dl' : 'conversion_ready_to_join_dl';

    let telegramJobId: number | null = null;
    let telegramJobStatus: 'pending' | 'blocked_provider_unavailable' | null = null;
    let shouldDispatchTelegram = false;

    if (sponsor) {
      const persisted = await persistSponsorConversionTelegramJob({
        workflow,
        journeyId: activeCtx.journeyId,
        leadId: activeCtx.leadId,
        prospectName: activeCtx.leadName,
        prospectContact,
        sponsor,
        txRunner,
        env,
        checkDlTelegram,
      });
      telegramJobId = persisted.jobId;
      telegramJobStatus = persisted.jobStatus;
      shouldDispatchTelegram = persisted.shouldDispatch;
    }

    await recordConversionOutcome(
      {
        journeyId: activeCtx.journeyId,
        phoneKey: activeCtx.phoneKey,
        leadId: activeCtx.leadId,
        downlineId: sponsor?.id ?? activeCtx.downlineId,
        sponsorCode: sponsor?.sponsor_code ?? activeCtx.sponsorCode,
        selectedOption: option,
        outcome,
        sourceEventId: input.deliveryId,
        sourceMessageId: input.messageId,
        recordedAtIso: nowIso,
        signupLinkProvided: Boolean(signupLink),
        telegramJobId,
        telegramJobStatus,
      },
      txRunner
    );

    return {
      claimed: true as const,
      sponsor,
      signupLink,
      telegramJobId,
      telegramJobStatus,
      shouldDispatchTelegram,
    };
  });

  if (!txResult.claimed) {
    return {
      ...noMatch,
      handled: true,
      action: 'duplicate_selection_ignored',
      journeyId: activeCtx.journeyId,
      leadId: activeCtx.leadId,
      downlineId: activeCtx.downlineId,
      outcome,
    };
  }

  if (option === 3) {
    return {
      handled: true,
      action: 'option_3_need_more_time',
      replyBody: formatOption3Reply(),
      journeyId: activeCtx.journeyId,
      leadId: activeCtx.leadId,
      downlineId: activeCtx.downlineId,
      outcome: 'need_more_time',
      telegramJobId: null,
      telegramJobStatus: null,
      signupLinkFound: false,
    };
  }

  let finalJobStatus: ConversionHandleResult['telegramJobStatus'] = txResult.telegramJobStatus;
  let forwarded = false;
  if (txResult.shouldDispatchTelegram && txResult.telegramJobId) {
    const dispatched = await dispatchCommittedSponsorConversionTelegram({
      jobId: txResult.telegramJobId,
      deps,
      runner,
    });
    finalJobStatus = dispatched.jobStatus;
    forwarded = dispatched.forwarded;
  } else if (txResult.telegramJobStatus === 'pending') {
    forwarded = true;
  }

  if (option === 1) {
    const sponsorName = txResult.sponsor?.member_name?.trim() || null;
    const sponsorContact = formatApprovedSponsorContact(txResult.sponsor?.whatsapp_phone);

    return {
      handled: true,
      action: 'option_1_speak_to_sponsor',
      replyBody: formatOption1Reply({
        sponsorName,
        sponsorContact,
        forwardedToSponsor: forwarded,
      }),
      journeyId: activeCtx.journeyId,
      leadId: activeCtx.leadId,
      downlineId: txResult.sponsor?.id ?? activeCtx.downlineId,
      outcome: 'speak_to_sponsor',
      telegramJobId: txResult.telegramJobId,
      telegramJobStatus: finalJobStatus,
      signupLinkFound: false,
    };
  }

  return {
    handled: true,
    action: 'option_2_ready_to_join',
    replyBody: formatOption2Reply({
      signupLink: txResult.signupLink,
      notifiedSponsor: forwarded,
    }),
    journeyId: activeCtx.journeyId,
    leadId: activeCtx.leadId,
    downlineId: txResult.sponsor?.id ?? activeCtx.downlineId,
    outcome: 'ready_to_join',
    telegramJobId: txResult.telegramJobId,
    telegramJobStatus: finalJobStatus,
    signupLinkFound: Boolean(txResult.signupLink),
  };
}
