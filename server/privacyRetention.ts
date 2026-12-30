import { getPool, type QueryRunner } from './db.ts';
import { validateAuthoritativeTimestamp } from './privacyInteraction.ts';

/**
 * Read-only Privacy Retention Eligibility Services (Privacy Stage 3A).
 *
 * Strictly READ-ONLY:
 * - Never executes INSERT, UPDATE, or DELETE.
 * - Never triggers automatic deletion or modifies assessed records.
 * - Does not expose HTTP endpoints (destructive/review APIs belong to Stage 3C/3D
 *   after individual administrator authentication in Stage 3B).
 *
 * Approved Retention Periods & Exact UTC Boundary Rule:
 * - Inactive Lead information: 90 days after `last_meaningful_interaction_at`
 * - Webinar registration information: 90 days after event (`webinar_start_utc`)
 * - Messaging and delivery logs: 90 days after authoritative log timestamp
 * - Eligible terminal notification jobs: 90 days after terminal completion timestamp
 * - Resolved raw webhook payloads: 30 days after resolution (`processed_at`)
 *
 * Boundary formula (UTC epoch milliseconds):
 *   eligibleAtMs = authoritativeTimestampMs + retentionDays * 86_400_000
 *   Eligible when assessedAtMs >= eligibleAtMs (strictly at least N full 24h UTC days elapsed).
 *   At 89d 23h 59m 59.999s (or 29d 23h 59m 59.999s for webhooks), status is `not_yet_eligible`.
 *
 * Ambiguous or missing timestamps (including NULL legacy `last_meaningful_interaction_at`
 * or offset-free TEXT timestamps) ALWAYS return `manual_review_required` (OD-4).
 */

export const MS_PER_UTC_DAY = 24 * 60 * 60 * 1000;

export const RETENTION_DAYS = {
  inactive_lead: 90,
  webinar_registration: 90,
  message_log: 90,
  notification_job: 90,
  webhook_event: 30,
  cal_id_intent: 30,
  cal_id_booking: 90,
} as const;

export type RetentionCategory = keyof typeof RETENTION_DAYS;

export type RetentionEligibilityClassification =
  | 'eligible_for_admin_review'
  | 'not_yet_eligible'
  | 'protected_exception'
  | 'manual_review_required';

export type RetentionReasonCode =
  | 'RETENTION_PERIOD_ELAPSED'
  | 'RETENTION_PERIOD_NOT_ELAPSED'
  | 'ACTIVE_RELATIONSHIP'
  | 'ACTIVE_OR_UNRESOLVED_BOOKING'
  | 'ACTIVE_OR_PENDING_WEBINAR'
  | 'COMPLIANCE_HOLD_ACTIVE'
  | 'UNRESOLVED_DISPUTE_OR_COMPLAINT'
  | 'CONSENT_EVIDENCE_REQUIRED'
  | 'MINIMUM_SUPPRESSION_PROTECTED'
  | 'UNRESOLVED_WEBHOOK_PROCESSING'
  | 'UNRESOLVED_DISPATCH_FENCE'
  | 'DEDUP_ANCHOR_REQUIRED'
  | 'IN_FLIGHT_OR_UNRESOLVED_JOB'
  | 'UNCERTAIN_DISPATCH_RECONCILIATION'
  | 'UNRESOLVED_DELIVERY_RECONCILIATION'
  | 'HOLD_MANUAL_REVIEW'
  | 'MISSING_LAST_MEANINGFUL_INTERACTION'
  | 'MISSING_EVENT_TIMESTAMP'
  | 'MISSING_LOG_TIMESTAMP'
  | 'MISSING_JOB_TIMESTAMP'
  | 'MISSING_PROCESSED_AT'
  | 'MISSING_INTENT_EXPIRY_OR_REVOCATION'
  | 'MISSING_BOOKING_TERMINAL_TIMESTAMP'
  | 'AMBIGUOUS_TIMESTAMP'
  | 'MALFORMED_TIMESTAMP'
  | 'IMPLAUSIBLE_TIMESTAMP';

export interface RetentionHoldSummary {
  holdRef: string;
  scopeType:
    | 'lead'
    | 'webinar_registration'
    | 'whatsapp_job'
    | 'whatsapp_message_log'
    | 'webhook_event'
    | 'global';
  holdType:
    | 'legal_compliance'
    | 'dispute_complaint'
    | 'active_relationship'
    | 'reconciliation'
    | 'consent_evidence'
    | 'suppression_protection'
    | 'manual_review';
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  outboundJobId?: number | null;
  messageLogId?: number | null;
  webhookEventId?: number | null;
  reasonCode: string;
  expiresAt?: string | Date | null;
}

export interface RetentionRelevantDates {
  authoritativeTimestampIso: string | null;
  authoritativeTimestampField: string;
  eligibleAtIso: string | null;
  assessedAtIso: string;
  retentionDays: number;
  daysElapsed: number | null;
  timezone: 'UTC';
}

export interface RetentionEligibilityDecision {
  category: RetentionCategory;
  recordId: number;
  classification: RetentionEligibilityClassification;
  reasons: RetentionReasonCode[];
  holdingRefs: string[];
  relevantDates: RetentionRelevantDates;
  autoDeleteAuthorized: false;
}

const TERMINAL_JOB_STATUSES = new Set([
  'accepted',
  'dead_letter',
  'cancelled',
  'suppressed',
  'blocked_provider_unavailable',
]);

const NON_TERMINAL_LOG_STATUSES = new Set([
  'pending',
  'processing',
  'failed_retryable',
  'uncertain_timeout',
]);

const RESOLVED_WEBHOOK_STATUSES = new Set(['processed', 'ignored']);

function mapHoldTypeToReason(holdType: RetentionHoldSummary['holdType']): RetentionReasonCode {
  switch (holdType) {
    case 'dispute_complaint':
      return 'UNRESOLVED_DISPUTE_OR_COMPLAINT';
    case 'legal_compliance':
      return 'COMPLIANCE_HOLD_ACTIVE';
    case 'active_relationship':
      return 'ACTIVE_RELATIONSHIP';
    case 'reconciliation':
      return 'UNRESOLVED_DELIVERY_RECONCILIATION';
    case 'consent_evidence':
      return 'CONSENT_EVIDENCE_REQUIRED';
    case 'suppression_protection':
      return 'MINIMUM_SUPPRESSION_PROTECTED';
    case 'manual_review':
      return 'HOLD_MANUAL_REVIEW';
  }
}

function isHoldActive(hold: RetentionHoldSummary, assessedAtMs: number): boolean {
  if (hold.expiresAt === null || hold.expiresAt === undefined) return true;
  const parsed =
    hold.expiresAt instanceof Date
      ? hold.expiresAt.getTime()
      : typeof hold.expiresAt === 'string'
        ? Date.parse(hold.expiresAt)
        : NaN;
  if (!Number.isFinite(parsed)) {
    // Fail closed if hold expiry timestamp cannot be parsed.
    return true;
  }
  return parsed > assessedAtMs;
}

function collectMatchingHolds(
  holds: readonly RetentionHoldSummary[] | undefined,
  assessedAtMs: number,
  matcher: (h: RetentionHoldSummary) => boolean
): { reasons: RetentionReasonCode[]; holdingRefs: string[]; hasManualReviewHold: boolean } {
  const reasons = new Set<RetentionReasonCode>();
  const holdingRefs: string[] = [];
  let hasManualReviewHold = false;

  if (!holds || holds.length === 0) {
    return { reasons: [], holdingRefs: [], hasManualReviewHold: false };
  }

  for (const hold of holds) {
    if (!isHoldActive(hold, assessedAtMs)) continue;
    if (hold.scopeType === 'global' || matcher(hold)) {
      const mapped = mapHoldTypeToReason(hold.holdType);
      reasons.add(mapped);
      holdingRefs.push(hold.holdRef);
      if (hold.holdType === 'manual_review') {
        hasManualReviewHold = true;
      }
    }
  }

  return { reasons: [...reasons], holdingRefs, hasManualReviewHold };
}

function parseTimestampForRetention(
  raw: unknown,
  missingReason: RetentionReasonCode,
  nowMs: number
):
  | { ok: true; iso: string; epochMs: number }
  | { ok: false; reason: RetentionReasonCode } {
  const check = validateAuthoritativeTimestamp(raw, nowMs);
  if (check.ok) {
    return check;
  }
  switch (check.reason) {
    case 'missing':
      return { ok: false, reason: missingReason };
    case 'ambiguous_timezone':
      return { ok: false, reason: 'AMBIGUOUS_TIMESTAMP' };
    case 'malformed':
      return { ok: false, reason: 'MALFORMED_TIMESTAMP' };
    case 'implausible_future':
    case 'implausible_past':
      return { ok: false, reason: 'IMPLAUSIBLE_TIMESTAMP' };
  }
}

function buildDecisionFromTimestamp(input: {
  category: RetentionCategory;
  recordId: number;
  authoritativeField: string;
  rawTimestamp: unknown;
  missingReason: RetentionReasonCode;
  assessedAtMs: number;
  protectionReasons: RetentionReasonCode[];
  holdingRefs: string[];
  manualReviewReasons?: RetentionReasonCode[];
}): RetentionEligibilityDecision {
  const retentionDays = RETENTION_DAYS[input.category];
  const retentionMs = retentionDays * MS_PER_UTC_DAY;
  const assessedAtIso = new Date(input.assessedAtMs).toISOString();

  const parsed = parseTimestampForRetention(
    input.rawTimestamp,
    input.missingReason,
    input.assessedAtMs
  );

  const relevantDates: RetentionRelevantDates = parsed.ok
    ? {
        authoritativeTimestampIso: parsed.iso,
        authoritativeTimestampField: input.authoritativeField,
        eligibleAtIso: new Date(parsed.epochMs + retentionMs).toISOString(),
        assessedAtIso,
        retentionDays,
        daysElapsed: Math.floor((input.assessedAtMs - parsed.epochMs) / MS_PER_UTC_DAY),
        timezone: 'UTC',
      }
    : {
        authoritativeTimestampIso: null,
        authoritativeTimestampField: input.authoritativeField,
        eligibleAtIso: null,
        assessedAtIso,
        retentionDays,
        daysElapsed: null,
        timezone: 'UTC',
      };

  // Explicit exceptions/holds always take precedence over eligibility.
  if (input.protectionReasons.length > 0) {
    const reasons = [...new Set(input.protectionReasons)];
    return {
      category: input.category,
      recordId: input.recordId,
      classification: 'protected_exception',
      reasons,
      holdingRefs: input.holdingRefs,
      relevantDates,
      autoDeleteAuthorized: false,
    };
  }

  // Missing, ambiguous, or malformed timestamps MUST route to manual review (never guess).
  const manualReasons = [...(input.manualReviewReasons ?? [])];
  if (!parsed.ok) {
    manualReasons.push(parsed.reason);
  }
  if (manualReasons.length > 0 || !parsed.ok) {
    return {
      category: input.category,
      recordId: input.recordId,
      classification: 'manual_review_required',
      reasons: [...new Set(manualReasons)],
      holdingRefs: input.holdingRefs,
      relevantDates,
      autoDeleteAuthorized: false,
    };
  }

  const eligibleAtMs = parsed.epochMs + retentionMs;
  if (input.assessedAtMs >= eligibleAtMs) {
    return {
      category: input.category,
      recordId: input.recordId,
      classification: 'eligible_for_admin_review',
      reasons: ['RETENTION_PERIOD_ELAPSED'],
      holdingRefs: input.holdingRefs,
      relevantDates,
      autoDeleteAuthorized: false,
    };
  }

  return {
    category: input.category,
    recordId: input.recordId,
    classification: 'not_yet_eligible',
    reasons: ['RETENTION_PERIOD_NOT_ELAPSED'],
    holdingRefs: input.holdingRefs,
    relevantDates,
    autoDeleteAuthorized: false,
  };
}

// --- Pure Category Evaluators (Zero DB side effects) ---

export interface LeadRetentionInput {
  id: number;
  lastMeaningfulInteractionAt: string | Date | null | undefined;
  relationshipActive: boolean;
  bookingStatus?: string | null;
  appointmentStartAt?: string | Date | null;
  bookingCancelledAt?: string | Date | null;
  whatsappOptOut?: boolean;
  whatsappSuppressed?: boolean;
  hasActiveSuppressionRecord?: boolean;
  hasActiveWebinarRegistration?: boolean;
  hasNonTerminalOutboundJob?: boolean;
  hasUncertainReconciliation?: boolean;
  hasUnresolvedWebhook?: boolean;
}

export interface RetentionEvalContext {
  assessedAtMs?: number;
  holds?: readonly RetentionHoldSummary[];
}

export function evaluateLeadRetention(
  record: LeadRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  const manualReviewReasons: RetentionReasonCode[] = [];

  if (record.relationshipActive) {
    protectionReasons.push('ACTIVE_RELATIONSHIP');
  }

  const appointmentStartMs =
    record.appointmentStartAt instanceof Date
      ? record.appointmentStartAt.getTime()
      : record.appointmentStartAt !== null && record.appointmentStartAt !== undefined
        ? Date.parse(String(record.appointmentStartAt))
        : NaN;
  const hasActiveCalBooking =
    !record.bookingCancelledAt &&
    (record.bookingStatus === 'booked' ||
      (Number.isFinite(appointmentStartMs) && appointmentStartMs >= assessedAtMs));

  if (hasActiveCalBooking || record.hasActiveWebinarRegistration) {
    protectionReasons.push('ACTIVE_OR_UNRESOLVED_BOOKING');
  }

  if (record.whatsappOptOut || record.whatsappSuppressed || record.hasActiveSuppressionRecord) {
    protectionReasons.push('MINIMUM_SUPPRESSION_PROTECTED');
  }

  if (record.hasNonTerminalOutboundJob) {
    protectionReasons.push('IN_FLIGHT_OR_UNRESOLVED_JOB');
  }

  if (record.hasUncertainReconciliation) {
    protectionReasons.push('UNRESOLVED_DELIVERY_RECONCILIATION');
  }

  if (record.hasUnresolvedWebhook) {
    protectionReasons.push('UNRESOLVED_WEBHOOK_PROCESSING');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) => h.scopeType === 'lead' && h.leadId === record.id
  );
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') {
      manualReviewReasons.push(r);
    } else {
      protectionReasons.push(r);
    }
  }

  return buildDecisionFromTimestamp({
    category: 'inactive_lead',
    recordId: record.id,
    authoritativeField: 'leads.last_meaningful_interaction_at',
    rawTimestamp: record.lastMeaningfulInteractionAt,
    missingReason: 'MISSING_LAST_MEANINGFUL_INTERACTION',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

export interface WebinarRegistrationRetentionInput {
  id: number;
  leadId?: number | null;
  webinarStartUtc: string | Date | null | undefined;
  status: string | null | undefined;
  cancelledAt?: string | Date | null;
  leadRelationshipActive?: boolean;
  hasNonTerminalOutboundJob?: boolean;
  hasUncertainReconciliation?: boolean;
}

export function evaluateWebinarRegistrationRetention(
  record: WebinarRegistrationRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  const manualReviewReasons: RetentionReasonCode[] = [];

  if (record.leadRelationshipActive) {
    protectionReasons.push('ACTIVE_RELATIONSHIP');
  }

  const normalizedStatus = String(record.status || 'confirmed').trim().toLowerCase();
  const isNotCancelled = !record.cancelledAt && normalizedStatus !== 'cancelled';
  if (isNotCancelled && normalizedStatus === 'pending_schedule') {
    protectionReasons.push('ACTIVE_OR_PENDING_WEBINAR');
  } else if (isNotCancelled && record.webinarStartUtc) {
    const startMs =
      record.webinarStartUtc instanceof Date
        ? record.webinarStartUtc.getTime()
        : Date.parse(String(record.webinarStartUtc));
    if (Number.isFinite(startMs) && startMs >= assessedAtMs) {
      protectionReasons.push('ACTIVE_OR_PENDING_WEBINAR');
    }
  }

  if (record.hasNonTerminalOutboundJob) {
    protectionReasons.push('IN_FLIGHT_OR_UNRESOLVED_JOB');
  }

  if (record.hasUncertainReconciliation) {
    protectionReasons.push('UNRESOLVED_DELIVERY_RECONCILIATION');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) =>
      (h.scopeType === 'webinar_registration' && h.webinarRegistrationId === record.id) ||
      (record.leadId != null && h.scopeType === 'lead' && h.leadId === record.leadId)
  );
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') {
      manualReviewReasons.push(r);
    } else {
      protectionReasons.push(r);
    }
  }

  return buildDecisionFromTimestamp({
    category: 'webinar_registration',
    recordId: record.id,
    authoritativeField: 'webinar_registrations.webinar_start_utc',
    rawTimestamp: record.webinarStartUtc,
    missingReason: 'MISSING_EVENT_TIMESTAMP',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

export interface MessageLogRetentionInput {
  id: number;
  leadId?: number | null;
  status: string | null | undefined;
  reconciledAt?: string | Date | null;
  updatedAt?: string | Date | null;
  createdAt?: string | Date | null;
}

export function evaluateMessageLogRetention(
  record: MessageLogRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  const manualReviewReasons: RetentionReasonCode[] = [];

  const normalizedStatus = String(record.status || '').trim().toLowerCase();
  if (normalizedStatus === 'uncertain_timeout') {
    protectionReasons.push('UNRESOLVED_DELIVERY_RECONCILIATION');
  } else if (NON_TERMINAL_LOG_STATUSES.has(normalizedStatus)) {
    protectionReasons.push('IN_FLIGHT_OR_UNRESOLVED_JOB');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) =>
      (h.scopeType === 'whatsapp_message_log' && h.messageLogId === record.id) ||
      (record.leadId != null && h.scopeType === 'lead' && h.leadId === record.leadId)
  );
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') {
      manualReviewReasons.push(r);
    } else {
      protectionReasons.push(r);
    }
  }

  const authoritativeField = record.reconciledAt
    ? 'whatsapp_message_logs.reconciled_at'
    : record.updatedAt
      ? 'whatsapp_message_logs.updated_at'
      : 'whatsapp_message_logs.created_at';
  const rawTimestamp = record.reconciledAt ?? record.updatedAt ?? record.createdAt;

  return buildDecisionFromTimestamp({
    category: 'message_log',
    recordId: record.id,
    authoritativeField,
    rawTimestamp,
    missingReason: 'MISSING_LOG_TIMESTAMP',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

export interface NotificationJobRetentionInput {
  id: number;
  leadId?: number | null;
  status: string | null | undefined;
  reconciledAt?: string | Date | null;
  cancelledAt?: string | Date | null;
  acceptedAt?: string | Date | null;
  updatedAt?: string | Date | null;
  createdAt?: string | Date | null;
}

export function evaluateNotificationJobRetention(
  record: NotificationJobRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  const manualReviewReasons: RetentionReasonCode[] = [];

  const normalizedStatus = String(record.status || '').trim().toLowerCase();
  if (normalizedStatus === 'uncertain_timeout') {
    protectionReasons.push('UNCERTAIN_DISPATCH_RECONCILIATION');
  } else if (!TERMINAL_JOB_STATUSES.has(normalizedStatus)) {
    protectionReasons.push('IN_FLIGHT_OR_UNRESOLVED_JOB');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) =>
      (h.scopeType === 'whatsapp_job' && h.outboundJobId === record.id) ||
      (record.leadId != null && h.scopeType === 'lead' && h.leadId === record.leadId)
  );
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') {
      manualReviewReasons.push(r);
    } else {
      protectionReasons.push(r);
    }
  }

  const authoritativeField = record.reconciledAt
    ? 'whatsapp_outbound_jobs.reconciled_at'
    : record.cancelledAt
      ? 'whatsapp_outbound_jobs.cancelled_at'
      : record.acceptedAt
        ? 'whatsapp_outbound_jobs.accepted_at'
        : record.updatedAt
          ? 'whatsapp_outbound_jobs.updated_at'
          : 'whatsapp_outbound_jobs.created_at';
  const rawTimestamp =
    record.reconciledAt ??
    record.cancelledAt ??
    record.acceptedAt ??
    record.updatedAt ??
    record.createdAt;

  return buildDecisionFromTimestamp({
    category: 'notification_job',
    recordId: record.id,
    authoritativeField,
    rawTimestamp,
    missingReason: 'MISSING_JOB_TIMESTAMP',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

export interface WebhookEventRetentionInput {
  id: number;
  eventType: string | null | undefined;
  status: string | null | undefined;
  processedAt: string | Date | null | undefined;
  recoveryPayload?: unknown;
}

function readWebhookDispatchState(payload: unknown): {
  dispatchState: string | null;
  opState: string | null;
  eventState: string | null;
  recoverable: boolean | null;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { dispatchState: null, opState: null, eventState: null, recoverable: null };
  }
  const rec = payload as Record<string, unknown>;
  const dispatchState =
    typeof rec.dispatchState === 'string' ? rec.dispatchState.trim().toLowerCase() : null;
  const opState =
    typeof rec.opState === 'string' ? rec.opState.trim().toLowerCase() : null;
  const eventState =
    typeof rec.eventState === 'string' ? rec.eventState.trim().toLowerCase() : null;
  const recoverable = typeof rec.recoverable === 'boolean' ? rec.recoverable : null;
  return { dispatchState, opState, eventState, recoverable };
}

export function evaluateWebhookEventRetention(
  record: WebhookEventRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  const manualReviewReasons: RetentionReasonCode[] = [];

  const eventType = String(record.eventType || '').trim().toLowerCase();
  if (eventType === 'message.received.dedup') {
    protectionReasons.push('DEDUP_ANCHOR_REQUIRED');
  }

  const normalizedStatus = String(record.status || '').trim().toLowerCase();
  const { dispatchState, opState, eventState, recoverable } = readWebhookDispatchState(
    record.recoveryPayload
  );

  // Erased tombstones have already had PII removed and do not block retention review.
  const payloadRec =
    record.recoveryPayload && typeof record.recoveryPayload === 'object' && !Array.isArray(record.recoveryPayload)
      ? (record.recoveryPayload as Record<string, unknown>)
      : null;
  const conversionStatus =
    typeof payloadRec?.status === 'string' ? payloadRec.status.trim().toLowerCase() : null;
  const isErasedTombstone =
    opState === 'erased' ||
    eventState === 'erased' ||
    (conversionStatus === 'erased' && payloadRec?.redacted === true);
  if (!isErasedTombstone) {
    if (eventType === 'conversion.context' && conversionStatus === 'active') {
      const journeyExpiryMs =
        typeof payloadRec?.journeyExpiresAtIso === 'string'
          ? Date.parse(payloadRec.journeyExpiresAtIso)
          : NaN;
      const windowExpiryMs =
        typeof payloadRec?.serviceWindowExpiresAtIso === 'string'
          ? Date.parse(payloadRec.serviceWindowExpiresAtIso)
          : NaN;
      const isExpired =
        (Number.isFinite(journeyExpiryMs) && assessedAtMs >= journeyExpiryMs) ||
        (Number.isFinite(windowExpiryMs) && assessedAtMs >= windowExpiryMs);
      if (!isExpired) {
        protectionReasons.push('UNRESOLVED_WEBHOOK_PROCESSING');
      }
    }
    if (!RESOLVED_WEBHOOK_STATUSES.has(normalizedStatus)) {
      protectionReasons.push('UNRESOLVED_WEBHOOK_PROCESSING');
    }
    if (dispatchState === 'dispatch_started' || opState === 'dispatching') {
      protectionReasons.push('UNRESOLVED_DISPATCH_FENCE');
    } else if (
      dispatchState === 'uncertain_manual_review' ||
      opState === 'uncertain_external' ||
      opState === 'manual_review' ||
      eventState === 'manual_review' ||
      eventState === 'ambiguous' ||
      eventState === 'conflict'
    ) {
      protectionReasons.push('UNCERTAIN_DISPATCH_RECONCILIATION');
    } else if (
      opState === 'prepared' ||
      opState === 'accepted_external' ||
      opState === 'local_finalization_pending' ||
      eventState === 'pending' ||
      eventState === 'failed_retryable' ||
      eventState === 'unmatched' ||
      (recoverable === true && normalizedStatus !== 'processed')
    ) {
      protectionReasons.push('UNRESOLVED_WEBHOOK_PROCESSING');
    }
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) => h.scopeType === 'webhook_event' && h.webhookEventId === record.id
  );
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') {
      manualReviewReasons.push(r);
    } else {
      protectionReasons.push(r);
    }
  }

  return buildDecisionFromTimestamp({
    category: 'webhook_event',
    recordId: record.id,
    authoritativeField: 'webhook_events.processed_at',
    rawTimestamp: record.processedAt,
    missingReason: 'MISSING_PROCESSED_AT',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

// --- Read-Only PostgreSQL Query Services (SELECT only; zero mutations) ---

async function loadActivePrivacyHolds(
  runner: QueryRunner,
  assessedAtIso: string
): Promise<RetentionHoldSummary[]> {
  const res = await runner.query<{
    hold_ref: string;
    scope_type: RetentionHoldSummary['scopeType'];
    hold_type: RetentionHoldSummary['holdType'];
    lead_id: number | null;
    webinar_registration_id: number | null;
    outbound_job_id: number | null;
    message_log_id: number | null;
    webhook_event_id: number | null;
    reason_code: string;
    expires_at: string | Date | null;
  }>(
    `SELECT hold_ref, scope_type, hold_type, lead_id, webinar_registration_id,
            outbound_job_id, message_log_id, webhook_event_id, reason_code, expires_at
     FROM privacy_holds
     WHERE status = 'active'
       AND (expires_at IS NULL OR expires_at > $1::timestamptz)`,
    [assessedAtIso]
  );

  return res.rows.map((row) => ({
    holdRef: row.hold_ref,
    scopeType: row.scope_type,
    holdType: row.hold_type,
    leadId: row.lead_id,
    webinarRegistrationId: row.webinar_registration_id,
    outboundJobId: row.outbound_job_id,
    messageLogId: row.message_log_id,
    webhookEventId: row.webhook_event_id,
    reasonCode: row.reason_code,
    expiresAt: row.expires_at,
  }));
}

export interface RetentionQueryOptions {
  assessedAtMs?: number;
  limit?: number;
  offset?: number;
}

function clampPagination(options: RetentionQueryOptions): { limit: number; offset: number } {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  return { limit, offset };
}

export async function listRetentionEligibilityForLeads(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<RetentionEligibilityDecision[]> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const assessedAtIso = new Date(assessedAtMs).toISOString();
  const { limit, offset } = clampPagination(options);

  const [holds, leadsRes] = await Promise.all([
    loadActivePrivacyHolds(runner, assessedAtIso),
    runner.query<{
      id: number;
      last_meaningful_interaction_at: string | Date | null;
      relationship_active: boolean;
      booking_status: string | null;
      appointment_start_at: string | Date | null;
      booking_cancelled_at: string | Date | null;
      whatsapp_opt_out: boolean;
      whatsapp_suppressed: boolean;
      has_active_suppression: boolean;
      has_active_webinar: boolean;
      has_non_terminal_job: boolean;
      has_uncertain_reconciliation: boolean;
      has_unresolved_webhook: boolean;
    }>(
      `SELECT l.id,
              l.last_meaningful_interaction_at,
              COALESCE(l.relationship_active, FALSE) AS relationship_active,
              l.booking_status,
              l.appointment_start_at,
              l.booking_cancelled_at,
              COALESCE(l.whatsapp_opt_out, FALSE) AS whatsapp_opt_out,
              COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed,
              EXISTS (
                SELECT 1 FROM whatsapp_opt_outs oo
                WHERE oo.is_opted_out = TRUE
                  AND oo.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
              ) OR EXISTS (
                SELECT 1 FROM whatsapp_consents wc
                WHERE wc.suppressed = TRUE
                  AND wc.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
              ) AS has_active_suppression,
              EXISTS (
                SELECT 1 FROM webinar_registrations wr
                WHERE wr.lead_id = l.id
                  AND wr.cancelled_at IS NULL
                  AND COALESCE(wr.status, 'confirmed') <> 'cancelled'
                  AND (
                    COALESCE(wr.status, 'confirmed') = 'pending_schedule'
                    OR wr.webinar_start_utc IS NULL
                    OR wr.webinar_start_utc >= $1::timestamptz
                  )
              ) AS has_active_webinar,
              EXISTS (
                SELECT 1 FROM whatsapp_outbound_jobs j
                WHERE j.lead_id = l.id
                  AND j.status IN ('pending', 'processing', 'failed_retryable')
              ) AS has_non_terminal_job,
              EXISTS (
                SELECT 1 FROM whatsapp_outbound_jobs j
                WHERE j.lead_id = l.id
                  AND j.status = 'uncertain_timeout'
              ) OR EXISTS (
                SELECT 1 FROM whatsapp_message_logs ml
                WHERE ml.lead_id = l.id
                  AND ml.status = 'uncertain_timeout'
              ) AS has_uncertain_reconciliation,
              EXISTS (
                SELECT 1 FROM webhook_events we
                WHERE (
                  we.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
                  OR (we.provider = 'webinar_gg_op' AND we.recovery_payload->>'leadId' = l.id::text)
                  OR (we.provider = 'cal_id' AND we.recovery_payload->>'matchedLeadId' = l.id::text)
                )
                  AND COALESCE(we.recovery_payload->>'opState', '') <> 'erased'
                  AND COALESCE(we.recovery_payload->>'eventState', '') <> 'erased'
                  AND (
                    we.status NOT IN ('processed', 'ignored')
                    OR we.recovery_payload->>'dispatchState' IN ('dispatch_started', 'uncertain_manual_review')
                    OR we.recovery_payload->>'opState' IN ('prepared', 'dispatching', 'accepted_external', 'local_finalization_pending', 'uncertain_external', 'manual_review')
                    OR we.recovery_payload->>'eventState' IN ('pending', 'processing', 'failed_retryable', 'unmatched', 'ambiguous', 'conflict', 'manual_review')
                  )
              ) AS has_unresolved_webhook
       FROM leads l
       ORDER BY l.id ASC
       LIMIT $2 OFFSET $3`,
      [assessedAtIso, limit, offset]
    ),
  ]);

  return leadsRes.rows.map((row) =>
    evaluateLeadRetention(
      {
        id: row.id,
        lastMeaningfulInteractionAt: row.last_meaningful_interaction_at,
        relationshipActive: Boolean(row.relationship_active),
        bookingStatus: row.booking_status,
        appointmentStartAt: row.appointment_start_at,
        bookingCancelledAt: row.booking_cancelled_at,
        whatsappOptOut: Boolean(row.whatsapp_opt_out),
        whatsappSuppressed: Boolean(row.whatsapp_suppressed),
        hasActiveSuppressionRecord: Boolean(row.has_active_suppression),
        hasActiveWebinarRegistration: Boolean(row.has_active_webinar),
        hasNonTerminalOutboundJob: Boolean(row.has_non_terminal_job),
        hasUncertainReconciliation: Boolean(row.has_uncertain_reconciliation),
        hasUnresolvedWebhook: Boolean(row.has_unresolved_webhook),
      },
      { assessedAtMs, holds }
    )
  );
}

export async function listRetentionEligibilityForWebinarRegistrations(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<RetentionEligibilityDecision[]> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const assessedAtIso = new Date(assessedAtMs).toISOString();
  const { limit, offset } = clampPagination(options);

  const [holds, rowsRes] = await Promise.all([
    loadActivePrivacyHolds(runner, assessedAtIso),
    runner.query<{
      id: number;
      lead_id: number | null;
      webinar_start_utc: string | Date | null;
      status: string | null;
      cancelled_at: string | Date | null;
      lead_relationship_active: boolean | null;
      has_non_terminal_job: boolean;
      has_uncertain_reconciliation: boolean;
    }>(
      `SELECT wr.id,
              wr.lead_id,
              wr.webinar_start_utc,
              wr.status,
              wr.cancelled_at,
              COALESCE(l.relationship_active, FALSE) AS lead_relationship_active,
              EXISTS (
                SELECT 1 FROM whatsapp_outbound_jobs j
                WHERE j.webinar_registration_id = wr.id
                  AND j.status IN ('pending', 'processing', 'failed_retryable')
              ) AS has_non_terminal_job,
              EXISTS (
                SELECT 1 FROM whatsapp_outbound_jobs j
                WHERE j.webinar_registration_id = wr.id
                  AND j.status = 'uncertain_timeout'
              ) AS has_uncertain_reconciliation
       FROM webinar_registrations wr
       LEFT JOIN leads l ON l.id = wr.lead_id
       ORDER BY wr.id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);

  return rowsRes.rows.map((row) =>
    evaluateWebinarRegistrationRetention(
      {
        id: row.id,
        leadId: row.lead_id,
        webinarStartUtc: row.webinar_start_utc,
        status: row.status,
        cancelledAt: row.cancelled_at,
        leadRelationshipActive: Boolean(row.lead_relationship_active),
        hasNonTerminalOutboundJob: Boolean(row.has_non_terminal_job),
        hasUncertainReconciliation: Boolean(row.has_uncertain_reconciliation),
      },
      { assessedAtMs, holds }
    )
  );
}

export async function listRetentionEligibilityForMessageLogs(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<RetentionEligibilityDecision[]> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const assessedAtIso = new Date(assessedAtMs).toISOString();
  const { limit, offset } = clampPagination(options);

  const [holds, rowsRes] = await Promise.all([
    loadActivePrivacyHolds(runner, assessedAtIso),
    runner.query<{
      id: number;
      lead_id: number | null;
      status: string | null;
      reconciled_at: string | Date | null;
      updated_at: string | Date | null;
      created_at: string | Date | null;
    }>(
      `SELECT id, lead_id, status, reconciled_at, updated_at, created_at
       FROM whatsapp_message_logs
       ORDER BY id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);

  return rowsRes.rows.map((row) =>
    evaluateMessageLogRetention(
      {
        id: row.id,
        leadId: row.lead_id,
        status: row.status,
        reconciledAt: row.reconciled_at,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
      },
      { assessedAtMs, holds }
    )
  );
}

export async function listRetentionEligibilityForNotificationJobs(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<RetentionEligibilityDecision[]> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const assessedAtIso = new Date(assessedAtMs).toISOString();
  const { limit, offset } = clampPagination(options);

  const [holds, rowsRes] = await Promise.all([
    loadActivePrivacyHolds(runner, assessedAtIso),
    runner.query<{
      id: number;
      lead_id: number | null;
      status: string | null;
      reconciled_at: string | Date | null;
      cancelled_at: string | Date | null;
      accepted_at: string | Date | null;
      updated_at: string | Date | null;
      created_at: string | Date | null;
    }>(
      `SELECT id, lead_id, status, reconciled_at, cancelled_at, accepted_at, updated_at, created_at
       FROM whatsapp_outbound_jobs
       ORDER BY id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);

  return rowsRes.rows.map((row) =>
    evaluateNotificationJobRetention(
      {
        id: row.id,
        leadId: row.lead_id,
        status: row.status,
        reconciledAt: row.reconciled_at,
        cancelledAt: row.cancelled_at,
        acceptedAt: row.accepted_at,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
      },
      { assessedAtMs, holds }
    )
  );
}

export async function listRetentionEligibilityForWebhookEvents(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<RetentionEligibilityDecision[]> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const assessedAtIso = new Date(assessedAtMs).toISOString();
  const { limit, offset } = clampPagination(options);

  const [holds, rowsRes] = await Promise.all([
    loadActivePrivacyHolds(runner, assessedAtIso),
    runner.query<{
      id: number;
      event_type: string | null;
      status: string | null;
      processed_at: string | Date | null;
      recovery_payload: unknown;
    }>(
      `SELECT id, event_type, status, processed_at, recovery_payload
       FROM webhook_events
       ORDER BY id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);

  return rowsRes.rows.map((row) =>
    evaluateWebhookEventRetention(
      {
        id: row.id,
        eventType: row.event_type,
        status: row.status,
        processedAt: row.processed_at,
        recoveryPayload: row.recovery_payload,
      },
      { assessedAtMs, holds }
    )
  );
}

export interface RetentionCategoryCounts {
  eligible_for_admin_review: number;
  not_yet_eligible: number;
  protected_exception: number;
  manual_review_required: number;
  total_assessed: number;
}

export interface ReadOnlyRetentionSummary {
  assessedAtIso: string;
  timezone: 'UTC';
  autoDeleteAuthorized: false;
  categories: Record<
    Exclude<RetentionCategory, 'cal_id_intent' | 'cal_id_booking'>,
    RetentionCategoryCounts
  > & {
    cal_id_intent?: RetentionCategoryCounts;
    cal_id_booking?: RetentionCategoryCounts;
  };
}

function summarizeDecisions(decisions: readonly RetentionEligibilityDecision[]): RetentionCategoryCounts {
  const counts: RetentionCategoryCounts = {
    eligible_for_admin_review: 0,
    not_yet_eligible: 0,
    protected_exception: 0,
    manual_review_required: 0,
    total_assessed: decisions.length,
  };
  for (const d of decisions) {
    counts[d.classification] += 1;
  }
  return counts;
}

export async function buildReadOnlyRetentionSummary(
  options: RetentionQueryOptions = {},
  runner: QueryRunner = getPool()
): Promise<ReadOnlyRetentionSummary> {
  const assessedAtMs = options.assessedAtMs ?? Date.now();
  const sharedOptions = { ...options, assessedAtMs };

  const [leads, webinars, logs, jobs, webhooks] = await Promise.all([
    listRetentionEligibilityForLeads(sharedOptions, runner),
    listRetentionEligibilityForWebinarRegistrations(sharedOptions, runner),
    listRetentionEligibilityForMessageLogs(sharedOptions, runner),
    listRetentionEligibilityForNotificationJobs(sharedOptions, runner),
    listRetentionEligibilityForWebhookEvents(sharedOptions, runner),
  ]);

  return {
    assessedAtIso: new Date(assessedAtMs).toISOString(),
    timezone: 'UTC',
    autoDeleteAuthorized: false,
    categories: {
      inactive_lead: summarizeDecisions(leads),
      webinar_registration: summarizeDecisions(webinars),
      message_log: summarizeDecisions(logs),
      notification_job: summarizeDecisions(jobs),
      webhook_event: summarizeDecisions(webhooks),
    },
  };
}

// --- Option C1 Cal.id Correlation Retention Evaluators (Pure Read-Only) ---

export interface CalIdIntentRetentionInput {
  id: number;
  leadId: number;
  status: 'active' | 'consumed' | 'revoked' | 'expired';
  expiresAt: string | Date | null | undefined;
  revokedAt?: string | Date | null;
  hasActiveOrLineageBooking?: boolean;
}

/**
 * Evaluates retention eligibility for `cal_id_booking_intents` (read-only):
 * - `active` intents are always protected until expired or resolved.
 * - `consumed` intents remain protected while required for replay protection
 *   and booking ownership lineage.
 * - `expired` / `revoked` intents become eligible for admin review 30 days
 *   after expiry or revocation.
 */
export function evaluateCalIdIntentRetention(
  record: CalIdIntentRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  if (record.status === 'active') {
    protectionReasons.push('ACTIVE_OR_UNRESOLVED_BOOKING');
  } else if (record.status === 'consumed' || record.hasActiveOrLineageBooking) {
    protectionReasons.push('DEDUP_ANCHOR_REQUIRED');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) => h.scopeType === 'lead' && h.leadId === record.leadId
  );
  const manualReviewReasons: RetentionReasonCode[] = [];
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') manualReviewReasons.push(r);
    else protectionReasons.push(r);
  }

  const authoritativeField =
    record.status === 'revoked'
      ? 'cal_id_booking_intents.revoked_at'
      : 'cal_id_booking_intents.expires_at';
  const rawTimestamp = record.status === 'revoked' ? record.revokedAt : record.expiresAt;

  return buildDecisionFromTimestamp({
    category: 'cal_id_intent',
    recordId: record.id,
    authoritativeField,
    rawTimestamp,
    missingReason: 'MISSING_INTENT_EXPIRY_OR_REVOCATION',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}

export interface CalIdBookingRetentionInput {
  id: number;
  leadId: number;
  status: 'active' | 'superseded' | 'cancelled';
  cancelledAt?: string | Date | null;
  supersededAt?: string | Date | null;
  appointmentStartAt?: string | Date | null;
  chainHasActiveBooking?: boolean;
}

/**
 * Evaluates retention eligibility for `cal_id_bookings` (read-only):
 * - `active` rows and `superseded` rows belonging to a chain with an active
 *   booking remain protected for ownership/cancellation/reschedule safety.
 * - Terminal `cancelled` (or fully ended `superseded`) lineage rows become
 *   eligible for admin review 90 days after cancellation/supersession.
 */
export function evaluateCalIdBookingRetention(
  record: CalIdBookingRetentionInput,
  context: RetentionEvalContext = {}
): RetentionEligibilityDecision {
  const assessedAtMs = context.assessedAtMs ?? Date.now();
  const protectionReasons: RetentionReasonCode[] = [];
  if (record.status === 'active' || record.chainHasActiveBooking) {
    protectionReasons.push('ACTIVE_OR_UNRESOLVED_BOOKING');
  } else if (record.status === 'superseded') {
    protectionReasons.push('DEDUP_ANCHOR_REQUIRED');
  }

  const holdMatches = collectMatchingHolds(
    context.holds,
    assessedAtMs,
    (h) => h.scopeType === 'lead' && h.leadId === record.leadId
  );
  const manualReviewReasons: RetentionReasonCode[] = [];
  for (const r of holdMatches.reasons) {
    if (r === 'HOLD_MANUAL_REVIEW') manualReviewReasons.push(r);
    else protectionReasons.push(r);
  }

  const authoritativeField =
    record.status === 'cancelled'
      ? 'cal_id_bookings.cancelled_at'
      : 'cal_id_bookings.superseded_at';
  const rawTimestamp =
    record.status === 'cancelled'
      ? record.cancelledAt ?? record.appointmentStartAt
      : record.supersededAt ?? record.appointmentStartAt;

  return buildDecisionFromTimestamp({
    category: 'cal_id_booking',
    recordId: record.id,
    authoritativeField,
    rawTimestamp,
    missingReason: 'MISSING_BOOKING_TERMINAL_TIMESTAMP',
    assessedAtMs,
    protectionReasons,
    holdingRefs: holdMatches.holdingRefs,
    manualReviewReasons,
  });
}
