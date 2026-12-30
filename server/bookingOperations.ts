import crypto from 'node:crypto';
import type { QueryRunner } from './db.ts';
import { getPool, normalizePhoneKey } from './db.ts';
import { sanitizeErrorText } from './whatsappHttp.ts';

/**
 * Durable booking operation and Cal.id inbound event engine backed by the
 * existing `webhook_events` table under strictly isolated provider namespaces:
 *
 * - `provider = 'webinar_gg_op'` (`event_type = 'booking.webinar_gg.op'`)
 *   Outbound Webinar.gg registration operations.
 *   NOTE: Webinar.gg docs state POST endpoints are NOT idempotent and provide
 *   no client idempotency key or invitee lookup API. Therefore:
 *   - `uncertain_external` MUST NEVER be automatically retried externally.
 *   - `accepted_external` / `local_finalization_pending` are safely finalized
 *     locally WITHOUT repeating the external API call.
 *
 * - `provider = 'cal_id'` (`event_type = <normalized trigger event>`)
 *   Inbound Cal.id booking webhook events.
 *   Persisted durably BEFORE processing/acknowledgment. Deduplicated via
 *   deterministic event identity derived from documented Cal.id fields.
 *
 * Neither namespace collides with WANotifier (`provider = 'wanotifier'`).
 * Zero DDL / zero schema migrations required.
 */

export const WEBINAR_OP_PROVIDER = 'webinar_gg_op' as const;
export const WEBINAR_OP_EVENT_TYPE = 'booking.webinar_gg.op' as const;
export const CAL_ID_PROVIDER = 'cal_id' as const;
export const MAX_BOOKING_EVENT_ATTEMPTS = 5;
export const STALE_PROCESSING_THRESHOLD_SQL = `INTERVAL '2 minutes'`;

/**
 * Permanent Option C1 Cal.id validation / ownership failure codes that must
 * never be blindly requeued for automatic retry.
 */
export const PERMANENT_CAL_ID_FAILURE_CODES = new Set<string>([
  'MISSING_BOOKING_REF',
  'MALFORMED_BOOKING_REF',
  'CONFLICTING_BOOKING_REF',
  'UNKNOWN_BOOKING_REF',
  'EXPIRED_BOOKING_REF',
  'REVOKED_BOOKING_REF',
  'PHONE_INTENT_MISMATCH',
  'CONFLICTING_ATTENDEE_PHONE',
  'INVALID_ATTENDEE_PHONE',
  'MISSING_ATTENDEE_PHONE',
  'MISSING_EVENT_IDENTITY',
  'CONSUMED_REF_UID_CONFLICT',
  'BOOKING_UID_OWNERSHIP_CONFLICT',
  'ACTIVE_BOOKING_UID_CONFLICT',
  'MULTI_HOP_RESCHEDULE_REVIEW',
  'REF_OWNERSHIP_MISMATCH',
  'UID_PHONE_CONFLICT',
  'UID_OWNERSHIP_AMBIGUOUS',
  'EVENT_TYPE_MISMATCH',
]);

export type WebinarOpState =
  | 'prepared'
  | 'dispatching'
  | 'accepted_external'
  | 'uncertain_external'
  | 'local_finalization_pending'
  | 'completed'
  | 'failed_permanent'
  | 'manual_review'
  | 'erased';

export type CalIdEventState =
  | 'pending'
  | 'processing'
  | 'processed'
  | 'ignored'
  | 'unmatched'
  | 'ambiguous'
  | 'conflict'
  | 'failed_retryable'
  | 'manual_review'
  | 'erased';

export type VerificationSource = 'provider_verified' | 'admin_attested' | 'system';

export type AdminReconciliationCategory =
  | 'pending_recovery'
  | 'temporary_processing_failure'
  | 'ambiguous_lead_association'
  | 'external_outcome_uncertain'
  | 'external_accepted_local_pending'
  | 'completed_reconciliation'
  | 'closed_without_confirmation'
  | 'permanent_failure'
  | 'erased';

export interface AdminReconciliationAuditEntry {
  action: string;
  actorRef: string;
  verificationSource: VerificationSource;
  previousState: string;
  nextState: string;
  attestedExternalAcceptance?: boolean;
  externalBookingRef?: string | null;
  evidenceRef?: string | null;
  reasonCode: string;
  finalizedRegistrationId?: number | null;
  createdAtIso: string;
}

export interface WebinarOpPayload {
  kind: 'webinar_gg_op';
  routeMode: 'option_a' | 'legacy_dynamic' | 'legacy_static';
  opState: WebinarOpState;
  operationKey: string;
  leadId: number | null;
  sessionId: string | null;
  sponsorAttribution?: string | null;
  webinarId: string;
  webinarSlot: string;
  webinarTitle: string;
  webinarStartUtc: string | null;
  webinarUrl: string;
  email: string | null;
  emailHash: string;
  phoneKey: string | null;
  fullName: string | null;
  uaHeader: string | null;
  inviteAccepted: boolean | null;
  dispatchOwner: string | null;
  dispatchStartedAtIso: string | null;
  externalAcceptedAtIso: string | null;
  externalHttpStatus: number | null;
  externalBookingRef?: string | null;
  verificationSource?: VerificationSource | null;
  /**
   * Transient internal URL only retained while `opState` is
   * `accepted_external` / `local_finalization_pending`.
   * Cleared immediately upon `completed` / `failed_permanent` / `erased` and NEVER
   * returned by diagnostic or admin reconciliation endpoints.
   */
  pendingJoinUrl?: string | null;
  pendingJoinToken?: string | null;
  hasJoinToken?: boolean;
  registrationId?: number | null;
  manualReconciliation: boolean;
  reasonCode: string | null;
  evidenceRef?: string | null;
  adminAudit?: AdminReconciliationAuditEntry[];
  completedAtIso?: string | null;
  erasedAtIso?: string | null;
  updatedAtIso: string;
}

export interface CalIdEventPayload {
  kind: 'cal_id_event';
  eventState: CalIdEventState;
  normalizedEvent: string;
  bookingUid: string | null;
  calBookingId?: number | null;
  calEventTypeId?: number | null;
  rescheduleUid: string | null;
  eventTitle: string;
  appointmentStart: string | null;
  appointmentEnd?: string | null;
  startRaw: string | null;
  joinUrl: string | null;
  phoneKey: string | null;
  phoneConflict?: boolean;
  phoneInvalid?: boolean;
  identityReasonCode?: string | null;
  /** Option C1 reference metadata (SHA-256 digest & non-bearer hint only; NEVER raw ref). */
  refHash?: string | null;
  refHint?: string | null;
  refStatus?: 'valid' | 'missing' | 'malformed' | 'conflict';
  refBothLocationsPresent?: boolean;
  refReasonCode?: string | null;
  /** Durable receipt timestamp used for delayed-recovery expiry evaluation. */
  receivedAtIso?: string | null;
  /** Supporting label only for authorized admin review; NEVER used for matching. */
  attendeeNameHint: string | null;
  attendeeEmailHash: string | null;
  providerCreatedAt: string | null;
  providerEventId?: string | null;
  identityAmbiguous?: boolean;
  processingOwner?: string | null;
  matchedLeadId: number | null;
  candidateLeadIds?: number[];
  manualReconciliation: boolean;
  reasonCode: string | null;
  evidenceRef?: string | null;
  adminAudit?: AdminReconciliationAuditEntry[];
  updatedAtIso: string;
  completedAtIso?: string | null;
  erasedAtIso?: string | null;
}

export interface BookingWebhookEventRow {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: unknown;
  status: 'received' | 'processing' | 'processed' | 'ignored' | 'failed';
  error_details: string | null;
  attempts: number;
  received_at: string | Date;
  processed_at: string | Date | null;
}

export function sha256Hex(value: string, length = 32): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, length);
}

export function maskPhoneKey(phoneKey: string | null | undefined): string {
  if (!phoneKey) return '';
  const digits = phoneKey.replace(/\D/g, '');
  if (!digits) return '';
  return `***${digits.slice(-4)}`;
}

export function sanitizeJoinUrlForLog(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    parsed.searchParams.delete('token');
    parsed.searchParams.delete('joinToken');
    parsed.searchParams.delete('access_token');
    return parsed.toString();
  } catch {
    return null;
  }
}

const TRIVIAL_EVIDENCE_VALUES = new Set([
  'ok',
  'yes',
  'done',
  'test',
  'confirmed',
  'confirm',
  'verified',
  'check',
  'checked',
  'na',
  'n/a',
  'none',
  'true',
  'manual',
  'admin',
]);

export function sanitizeEvidenceRef(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/([?&](?:token|joinToken|access_token|secret|key|password)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[a-zA-Z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Best-effort detector for recognizable sensitive values in administrator
 * evidence inputs (emails, phone numbers, private join URLs, credentials).
 * Does NOT guarantee detection of arbitrary free-text PII such as person names.
 */
export function detectSensitiveEvidenceValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(trimmed)) {
    return 'email_address';
  }
  if (/(?:[?&](?:token|joinToken|access_token|api[_-]?key|secret|password)=|Bearer\s+\S+)/i.test(trimmed)) {
    return 'credential_or_token';
  }
  if (/https?:\/\/[^\s]*webinar\.gg[^\s]*(?:\?|&)/i.test(trimmed)) {
    return 'private_join_link';
  }
  // Strip ISO-8601 date/time strings before checking for phone-number digit runs.
  const withoutIsoDates = trimmed.replace(
    /\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/gi,
    ' '
  );
  if (/(?:^|[^\w])(?:\+?91[\s.-]?)?[6-9]\d{4}[\s.-]?\d{5}(?:$|[^\w])/.test(withoutIsoDates)) {
    return 'phone_number';
  }
  if (/(?:^|[^\w])\d{10,15}(?:$|[^\w])/.test(withoutIsoDates)) {
    return 'phone_number';
  }
  if (/(?:^|[^\w])\+\d{1,3}[\s.-]\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{2,4})?(?:$|[^\w])/.test(withoutIsoDates)) {
    return 'phone_number';
  }
  return null;
}

export function isMeaningfulEvidenceRef(raw: string): boolean {
  const cleaned = sanitizeEvidenceRef(raw);
  if (cleaned.length < 6) return false;
  if (!/[a-zA-Z0-9]{3,}/.test(cleaned)) return false;
  if (TRIVIAL_EVIDENCE_VALUES.has(cleaned.toLowerCase())) return false;
  return true;
}

export function isValidExternalBookingRef(raw: string): boolean {
  const cleaned = sanitizeEvidenceRef(raw);
  if (cleaned.length < 4) return false;
  if (TRIVIAL_EVIDENCE_VALUES.has(cleaned.toLowerCase())) return false;
  return /^[a-zA-Z0-9._:/#-]{4,120}$/.test(cleaned);
}

/**
 * Canonical cross-route, cross-lead Webinar.gg booking operation identity.
 * Aligned strictly with Webinar.gg's documented per-occurrence invitee identity
 * (`webinar_id` + normalized `email`), matching `UNIQUE(webinar_id, email)` on
 * `webinar_registrations`. Never includes route mode, internal lead ID, or
 * session ID so alternative routes and duplicate lead journeys share one
 * durable operation and cannot independently dispatch duplicate invitations.
 */
export function buildWebinarOperationKey(input: {
  routeMode?: 'option_a' | 'legacy_dynamic' | 'legacy_static';
  leadId?: number | null;
  sessionId?: string | null;
  phoneKey?: string | null;
  webinarId: string;
  normalizedEmail: string;
}): string {
  const cleanWebinarId = input.webinarId.trim().replace(/[^a-zA-Z0-9._-]/g, '');
  const occPart =
    cleanWebinarId.length > 0 && cleanWebinarId.length <= 64
      ? cleanWebinarId
      : `h${sha256Hex(input.webinarId.trim(), 24)}`;
  const emailHash = sha256Hex(input.normalizedEmail.trim().toLowerCase(), 24);
  return `wbop:${occPart}:${emailHash}`.slice(0, 128);
}

export function canonicalizeCalIdEventType(rawEvent: string | null | undefined): string {
  const cleaned = (rawEvent || 'BOOKING_CREATED')
    .toUpperCase()
    .replace(/[\s.-]+/g, '_')
    .replace(/[^A-Z0-9_]/g, '');
  if (!cleaned) return 'BOOKING_CREATED';
  if (cleaned === 'BOOKING_CANCELED') return 'BOOKING_CANCELLED';
  return cleaned;
}

export function isCalIdEventIdentityAmbiguous(input: {
  bookingUid: string | null;
  rescheduleUid: string | null;
  providerEventId?: string | null;
}): boolean {
  const hasUid = Boolean(input.bookingUid && input.bookingUid.trim());
  const hasReschedule = Boolean(input.rescheduleUid && input.rescheduleUid.trim());
  const hasEventId = Boolean(input.providerEventId && input.providerEventId.trim());
  return !hasUid && !hasReschedule && !hasEventId;
}

/**
 * Derives a deterministic Cal.id logical event identity from stable semantic
 * transition attributes ONLY.
 *
 * - Uses documented `providerEventId` when present (NEVER retry delivery headers
 *   like `x-cal-delivery-id`, which can differ across redeliveries).
 * - Excludes non-semantic fields such as `createdAt` formatting/regeneration timestamps
 *   and delivery headers so retries of the same logical event deduplicate cleanly.
 * - Preserves distinct creation, rescheduling, and cancellation transitions even on
 *   the same booking UID.
 */
export function deriveCalIdEventDeliveryId(input: {
  normalizedEvent: string;
  bookingUid: string | null;
  rescheduleUid: string | null;
  appointmentStart: string | null;
  startRaw: string | null;
  providerCreatedAt?: string | null;
  providerEventId?: string | null;
  providerDeliveryHeader?: string | null;
  statusRaw?: string | null;
}): string {
  const canonicalEvent = canonicalizeCalIdEventType(input.normalizedEvent);
  const eventPart = canonicalEvent.slice(0, 24) || 'BOOKING';
  const cleanUid = (input.bookingUid || '').trim();
  const cleanReschedUid = (input.rescheduleUid || '').trim();
  const cleanEventId = (input.providerEventId || '').trim();
  const uidPart = (cleanUid || cleanReschedUid || 'nouid')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24);

  if (cleanEventId) {
    const evDigest = sha256Hex(
      JSON.stringify({ e: canonicalEvent, u: cleanUid, r: cleanReschedUid, id: cleanEventId }),
      28
    );
    return `cal:${eventPart}:${uidPart}:ev:${evDigest}`.slice(0, 128);
  }

  let canonicalStart = '';
  if (input.appointmentStart && Number.isFinite(Date.parse(input.appointmentStart))) {
    canonicalStart = new Date(input.appointmentStart).toISOString();
  } else if (input.startRaw && Number.isFinite(Date.parse(input.startRaw))) {
    canonicalStart = new Date(input.startRaw).toISOString();
  } else if (input.startRaw) {
    canonicalStart = input.startRaw.trim().toLowerCase();
  }

  const canonicalStatus = (input.statusRaw || '').trim().toUpperCase();
  const canonical = JSON.stringify({
    e: canonicalEvent,
    u: cleanUid,
    r: cleanReschedUid,
    s: canonicalStart,
    st: canonicalStatus,
  });
  const digest = sha256Hex(canonical, 28);
  return `cal:${eventPart}:${uidPart}:${digest}`.slice(0, 128);
}

export function isPermanentWebinarHttpStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 422;
}

export function parseWebinarOpPayload(raw: unknown): WebinarOpPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== 'webinar_gg_op') return null;
  if (typeof r.webinarId !== 'string' || !r.webinarId) return null;
  if (typeof r.opState !== 'string') return null;
  return r as unknown as WebinarOpPayload;
}

export function parseCalIdEventPayload(raw: unknown): CalIdEventPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== 'cal_id_event') return null;
  if (typeof r.eventState !== 'string') return null;
  return r as unknown as CalIdEventPayload;
}

export async function prepareOrLoadWebinarBookingOp(
  input: {
    operationKey: string;
    phoneKey: string | null;
    webinarId: string;
    payload: WebinarOpPayload;
  },
  runner: QueryRunner = getPool()
): Promise<{ created: boolean; row: BookingWebhookEventRow; payload: WebinarOpPayload }> {
  const shortRef = input.webinarId.slice(0, 32);
  const insertRes = await runner.query<BookingWebhookEventRow>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'received', 0)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id, provider, delivery_id, event_type, phone_key, ref_id,
              recovery_payload, status, error_details, attempts, received_at, processed_at`,
    [
      WEBINAR_OP_PROVIDER,
      input.operationKey.slice(0, 128),
      WEBINAR_OP_EVENT_TYPE,
      input.phoneKey ? input.phoneKey.slice(0, 32) : null,
      shortRef,
      JSON.stringify(input.payload),
    ]
  );

  if (insertRes.rows[0]) {
    const row = insertRes.rows[0];
    return {
      created: true,
      row,
      payload: parseWebinarOpPayload(row.recovery_payload) ?? input.payload,
    };
  }

  const existingRes = await runner.query<BookingWebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE provider = $1 AND delivery_id = $2
     LIMIT 1`,
    [WEBINAR_OP_PROVIDER, input.operationKey.slice(0, 128)]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new Error('Failed to insert or reload durable Webinar.gg booking operation.');
  }
  return {
    created: false,
    row: existing,
    payload: parseWebinarOpPayload(existing.recovery_payload) ?? input.payload,
  };
}

/**
 * Atomically claims a `prepared` Webinar.gg booking operation for external dispatch.
 * Also safely re-claims a `failed_permanent` op only when explicitly allowed by caller?
 * NO — never re-dispatch `uncertain_external`, `dispatching`, `accepted_external`,
 * `local_finalization_pending`, `completed`, or `manual_review`.
 */
export async function claimWebinarBookingOpForDispatch(
  opId: number,
  dispatchOwner: string,
  nowIso: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         attempts = attempts + 1,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', 'dispatching',
           'dispatchOwner', $2::text,
           'dispatchStartedAtIso', $3::text,
           'updatedAtIso', $3::text
         )
     WHERE id = $1
       AND provider = $4
       AND event_type = $5
       AND status = 'received'
       AND recovery_payload->>'opState' = 'prepared'
       AND recovery_payload->>'dispatchOwner' IS NULL
     RETURNING id`,
    [opId, dispatchOwner, nowIso, WEBINAR_OP_PROVIDER, WEBINAR_OP_EVENT_TYPE]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Re-claims a `prepared` op that failed BEFORE dispatch completed (e.g., process crashed
 * after commit before claiming) or explicitly prepared for recovery.
 * Never touches `dispatching` or `uncertain_external`.
 */
export async function markWebinarBookingOpAccepted(
  opId: number,
  dispatchOwner: string,
  updates: {
    nowIso: string;
    httpStatus: number;
    inviteAccepted: boolean;
    webinarTitle: string;
    webinarStartUtc: string | null;
    webinarUrl: string;
    pendingJoinUrl: string | null;
    pendingJoinToken: string | null;
    webinarSlot?: string;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         error_details = NULL,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', 'accepted_external',
           'externalAcceptedAtIso', $3::text,
           'externalHttpStatus', $4::int,
           'inviteAccepted', $5::boolean,
           'webinarTitle', $6::text,
           'webinarStartUtc', to_jsonb($7::text),
           'webinarUrl', $8::text,
           'pendingJoinUrl', to_jsonb($9::text),
           'pendingJoinToken', to_jsonb($10::text),
           'hasJoinToken', $11::boolean,
           'webinarSlot', COALESCE(to_jsonb($12::text), recovery_payload->'webinarSlot'),
           'manualReconciliation', false,
           'reasonCode', NULL,
           'updatedAtIso', $3::text
         )
     WHERE id = $1
       AND provider = $13
       AND recovery_payload->>'dispatchOwner' = $2::text
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'
     RETURNING id`,
    [
      opId,
      dispatchOwner,
      updates.nowIso,
      updates.httpStatus,
      updates.inviteAccepted,
      updates.webinarTitle.slice(0, 200),
      updates.webinarStartUtc,
      updates.webinarUrl.slice(0, 500),
      updates.pendingJoinUrl,
      updates.pendingJoinToken,
      Boolean(updates.pendingJoinToken),
      updates.webinarSlot ?? null,
      WEBINAR_OP_PROVIDER,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function markWebinarBookingOpUncertain(
  opId: number,
  dispatchOwner: string | null,
  reasonCode: string,
  detail: string,
  nowIso: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const safeDetail = sanitizeErrorText(`${reasonCode}: ${detail}`).slice(0, 300);
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = $4,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', 'uncertain_external',
           'dispatchOwner', NULL,
           'pendingJoinToken', NULL,
           'manualReconciliation', true,
           'reasonCode', $3::text,
           'updatedAtIso', $5::text
         )
     WHERE id = $1
       AND provider = $6
       AND ($2::text IS NULL OR recovery_payload->>'dispatchOwner' = $2::text)
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'
     RETURNING id`,
    [opId, dispatchOwner, reasonCode.slice(0, 64), safeDetail, nowIso, WEBINAR_OP_PROVIDER]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function markWebinarBookingOpPermanentFailure(
  opId: number,
  dispatchOwner: string | null,
  reasonCode: string,
  detail: string,
  httpStatus: number | null,
  nowIso: string,
  runner: QueryRunner = getPool(),
  options?: {
    evidenceRef?: string | null;
    adminAuditEntry?: AdminReconciliationAuditEntry | null;
  }
): Promise<boolean> {
  const safeDetail = sanitizeErrorText(`${reasonCode}: ${detail}`).slice(0, 300);
  const safeEvidence = options?.evidenceRef ? sanitizeEvidenceRef(options.evidenceRef) : null;
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = $4,
         processed_at = COALESCE(processed_at, NOW()),
         recovery_payload = (
           COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
             'opState', 'failed_permanent',
             'dispatchOwner', NULL,
             'pendingJoinToken', NULL,
             'pendingJoinUrl', NULL,
             'externalHttpStatus', to_jsonb($5::int),
             'manualReconciliation', false,
             'reasonCode', $3::text,
             'evidenceRef', COALESCE(to_jsonb($8::text), recovery_payload->'evidenceRef'),
             'updatedAtIso', $6::text
           )
         ) || CASE
           WHEN $9::jsonb IS NOT NULL THEN jsonb_build_object(
             'adminAudit',
             COALESCE(recovery_payload->'adminAudit', '[]'::jsonb) || jsonb_build_array($9::jsonb)
           )
           ELSE '{}'::jsonb
         END
     WHERE id = $1
       AND provider = $7
       AND ($2::text IS NULL OR recovery_payload->>'dispatchOwner' = $2::text)
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'
     RETURNING id`,
    [
      opId,
      dispatchOwner,
      reasonCode.slice(0, 64),
      safeDetail,
      httpStatus,
      nowIso,
      WEBINAR_OP_PROVIDER,
      safeEvidence,
      options?.adminAuditEntry ? JSON.stringify(options.adminAuditEntry) : null,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function markWebinarBookingOpLocalFinalizationPending(
  opId: number,
  reasonCode: string,
  detail: string,
  nowIso: string,
  runner: QueryRunner = getPool(),
  options?: {
    expectedStates?: readonly WebinarOpState[];
    expectedUpdatedAtIso?: string | null;
    adminAuditEntry?: AdminReconciliationAuditEntry | null;
    requireUnclaimed?: boolean;
  }
): Promise<boolean> {
  const safeDetail = sanitizeErrorText(`${reasonCode}: ${detail}`).slice(0, 300);
  const allowedStates = options?.expectedStates ?? ['accepted_external', 'local_finalization_pending'];
  const expectedUpdatedAtIso = options?.expectedUpdatedAtIso ?? null;
  const requireUnclaimed = options?.requireUnclaimed === true;
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = $3,
         recovery_payload = (
           COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
             'opState', 'local_finalization_pending',
             'dispatchOwner', NULL,
             'adminClaimedAtIso', NULL,
             'manualReconciliation', false,
             'reasonCode', $2::text,
             'updatedAtIso', $4::text
           )
         ) || CASE
           WHEN $8::jsonb IS NOT NULL THEN jsonb_build_object(
             'adminAudit',
             COALESCE(recovery_payload->'adminAudit', '[]'::jsonb) || jsonb_build_array($8::jsonb)
           )
           ELSE '{}'::jsonb
         END
     WHERE id = $1
       AND provider = $5
       AND status NOT IN ('processed', 'ignored')
       AND recovery_payload->>'opState' = ANY($6::text[])
       AND recovery_payload->>'opState' NOT IN ('completed', 'failed_permanent', 'erased', 'dispatching')
       AND ($7::text IS NULL OR recovery_payload->>'updatedAtIso' = $7::text)
       AND (
         NOT $9::boolean
         OR recovery_payload->>'dispatchOwner' IS NULL
         OR COALESCE(
           NULLIF(recovery_payload->>'adminClaimedAtIso', '')::timestamptz,
           NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
           received_at
         ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
       )
     RETURNING id`,
    [
      opId,
      reasonCode.slice(0, 64),
      safeDetail,
      nowIso,
      WEBINAR_OP_PROVIDER,
      [...allowedStates],
      expectedUpdatedAtIso,
      options?.adminAuditEntry ? JSON.stringify(options.adminAuditEntry) : null,
      requireUnclaimed,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Atomically marks a Webinar.gg booking operation completed inside the SAME
 * transaction as local registration/notification persistence, and immediately
 * strips private join tokens, raw email, full name, and UA headers.
 */
export async function markWebinarBookingOpCompleted(
  opId: number,
  summary: {
    nowIso: string;
    routeMode: WebinarOpPayload['routeMode'];
    operationKey: string;
    leadId: number | null;
    webinarId: string;
    registrationId: number | null;
    webinarStartUtc: string | null;
    webinarUrl?: string | null;
    inviteAccepted: boolean | null;
    hasJoinToken: boolean;
    phoneKey: string | null;
    verificationSource?: VerificationSource | null;
    externalBookingRef?: string | null;
    reasonCode?: string | null;
    evidenceRef?: string | null;
    adminAuditEntry?: AdminReconciliationAuditEntry | null;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const safeEvidence = summary.evidenceRef ? sanitizeEvidenceRef(summary.evidenceRef) : null;
  const safeExtRef = summary.externalBookingRef ? sanitizeEvidenceRef(summary.externalBookingRef) : null;
  const safePublicUrl = sanitizeJoinUrlForLog(summary.webinarUrl);
  const redactedPayload = {
    kind: 'webinar_gg_op',
    routeMode: summary.routeMode,
    opState: 'completed' as WebinarOpState,
    operationKey: summary.operationKey,
    leadId: summary.leadId,
    webinarId: summary.webinarId,
    registrationId: summary.registrationId,
    webinarStartUtc: summary.webinarStartUtc,
    webinarUrl: safePublicUrl,
    inviteAccepted: summary.inviteAccepted,
    hasJoinToken: summary.hasJoinToken,
    phoneKey: summary.phoneKey,
    verificationSource: summary.verificationSource ?? 'provider_verified',
    externalBookingRef: safeExtRef,
    dispatchOwner: null,
    pendingJoinToken: null,
    pendingJoinUrl: null,
    email: null,
    fullName: null,
    uaHeader: null,
    manualReconciliation: false,
    reasonCode: summary.reasonCode ?? null,
    evidenceRef: safeEvidence,
    completedAtIso: summary.nowIso,
    updatedAtIso: summary.nowIso,
  };
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processed',
         error_details = NULL,
         recovery_payload = CASE
           WHEN $4::jsonb IS NOT NULL THEN
             $2::jsonb || jsonb_build_object(
               'adminAudit',
               COALESCE(recovery_payload->'adminAudit', '[]'::jsonb) || jsonb_build_array($4::jsonb)
             )
           WHEN recovery_payload ? 'adminAudit' THEN
             $2::jsonb || jsonb_build_object('adminAudit', recovery_payload->'adminAudit')
           ELSE $2::jsonb
         END,
         processed_at = NOW()
     WHERE id = $1
       AND provider = $3
       AND status NOT IN ('processed', 'ignored')
       AND COALESCE(recovery_payload->>'opState', '') NOT IN ('completed', 'failed_permanent', 'erased')
     RETURNING id`,
    [
      opId,
      JSON.stringify(redactedPayload),
      WEBINAR_OP_PROVIDER,
      summary.adminAuditEntry ? JSON.stringify(summary.adminAuditEntry) : null,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function markWebinarBookingOpManualReview(
  opId: number,
  reasonCode: string,
  detail: string,
  nowIso: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const safeDetail = sanitizeErrorText(`${reasonCode}: ${detail}`).slice(0, 300);
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = $3,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', 'manual_review',
           'dispatchOwner', NULL,
           'pendingJoinToken', NULL,
           'pendingJoinUrl', NULL,
           'manualReconciliation', true,
           'reasonCode', $2::text,
           'updatedAtIso', $4::text
         )
     WHERE id = $1
       AND provider = $5
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'
     RETURNING id`,
    [opId, reasonCode.slice(0, 64), safeDetail, nowIso, WEBINAR_OP_PROVIDER]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Atomically claims an eligible Webinar.gg operation for administrative
 * resolution (compare-and-set). Prevents concurrent administrator clicks and
 * concurrent cron recovery from finalizing or closing the same operation twice.
 */
export async function claimWebinarOpForAdminResolution(
  opId: number,
  expectedState: WebinarOpState,
  adminOwner: string,
  nowIso: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'dispatchOwner', $3::text,
           'adminClaimedAtIso', $4::text,
           'updatedAtIso', $4::text
         )
     WHERE id = $1
       AND provider = $5
       AND event_type = $6
       AND recovery_payload->>'opState' = $2::text
       AND recovery_payload->>'opState' NOT IN ('completed', 'failed_permanent', 'erased', 'dispatching')
       AND (
         recovery_payload->>'dispatchOwner' IS NULL
         OR COALESCE(
           NULLIF(recovery_payload->>'adminClaimedAtIso', '')::timestamptz,
           NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
           received_at
         ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
       )
     RETURNING id`,
    [opId, expectedState, adminOwner, nowIso, WEBINAR_OP_PROVIDER, WEBINAR_OP_EVENT_TYPE]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Releases an administrative claim back to the previous recoverable state when
 * validation or local finalization fails, ensuring the operation is never stuck
 * or falsely marked completed.
 */
export async function releaseWebinarOpAdminClaim(
  opId: number,
  adminOwner: string,
  restore: {
    status: 'received' | 'failed';
    opState: WebinarOpState;
    errorDetails: string | null;
    reasonCode?: string | null;
    nowIso: string;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const safeErr = restore.errorDetails ? sanitizeErrorText(restore.errorDetails).slice(0, 300) : null;
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = $3,
         error_details = $4,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', $5::text,
           'dispatchOwner', NULL,
           'adminClaimedAtIso', NULL,
           'reasonCode', COALESCE(to_jsonb($6::text), recovery_payload->'reasonCode'),
           'updatedAtIso', $7::text
         )
     WHERE id = $1
       AND provider = $8
       AND recovery_payload->>'dispatchOwner' = $2::text
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'
     RETURNING id`,
    [
      opId,
      adminOwner,
      restore.status,
      safeErr,
      restore.opState,
      restore.reasonCode ?? null,
      restore.nowIso,
      WEBINAR_OP_PROVIDER,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Transitions stale in-flight `dispatching` Webinar.gg operations (where the
 * process stopped after committing the dispatch claim but before persisting the
 * external outcome) directly to `uncertain_external` for manual review.
 * NEVER auto-retries the external POST call.
 */
export async function markStaleWebinarOpsUncertain(
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<number> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = 'EXTERNAL_OUTCOME_UNCERTAIN: Process interrupted during Webinar.gg dispatch; manual reconciliation required (no auto-retry).',
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'opState', 'uncertain_external',
           'dispatchOwner', NULL,
           'pendingJoinToken', NULL,
           'manualReconciliation', true,
           'reasonCode', 'DISPATCH_INTERRUPTED_UNCERTAIN',
           'updatedAtIso', NOW()::text
         )
     WHERE id IN (
       SELECT id
       FROM webhook_events
       WHERE provider = $1
         AND event_type = $2
         AND status = 'processing'
         AND recovery_payload->>'opState' = 'dispatching'
         AND COALESCE(
           NULLIF(recovery_payload->>'dispatchStartedAtIso', '')::timestamptz,
           received_at
         ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
       ORDER BY received_at ASC
       LIMIT $3
     )
     RETURNING id`,
    [WEBINAR_OP_PROVIDER, WEBINAR_OP_EVENT_TYPE, limit]
  );
  return res.rowCount ?? res.rows.length;
}

/**
 * Finds Webinar.gg booking operations that ALREADY have established external
 * acceptance (`accepted_external` or `local_finalization_pending`) and only
 * require safe local database finalization (zero external HTTP calls).
 */
export async function findPendingLocalFinalizationWebinarOps(
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<BookingWebhookEventRow[]> {
  const res = await runner.query<BookingWebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE provider = $1
       AND event_type = $2
       AND recovery_payload->>'opState' IN ('accepted_external', 'local_finalization_pending')
       AND attempts < $3
       AND (
         status = 'failed'
         OR (
           status = 'processing'
           AND COALESCE(
             NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
             received_at
           ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
         )
       )
     ORDER BY received_at ASC
     LIMIT $4`,
    [WEBINAR_OP_PROVIDER, WEBINAR_OP_EVENT_TYPE, MAX_BOOKING_EVENT_ATTEMPTS + 5, limit]
  );
  return res.rows;
}

export async function claimWebinarOpForLocalFinalization(
  opId: number,
  owner: string,
  nowIso: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         attempts = attempts + 1,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'dispatchOwner', $2::text,
           'updatedAtIso', $3::text
         )
     WHERE id = $1
       AND provider = $4
       AND event_type = $5
       AND recovery_payload->>'opState' IN ('accepted_external', 'local_finalization_pending')
       AND (
         status = 'failed'
         OR (
           status = 'processing'
           AND COALESCE(
             NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
             received_at
           ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
         )
       )
     RETURNING id`,
    [opId, owner, nowIso, WEBINAR_OP_PROVIDER, WEBINAR_OP_EVENT_TYPE]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

// ============================================================================
// Cal.id Durable Inbound Event Persistence & Recovery
// ============================================================================

export async function persistOrLoadCalIdWebhookEvent(
  input: {
    deliveryId: string;
    normalizedEvent: string;
    phoneKey: string | null;
    bookingUid: string | null;
    payload: CalIdEventPayload;
    processingOwner?: string | null;
  },
  runner: QueryRunner = getPool()
): Promise<{
  created: boolean;
  claimed: boolean;
  row: BookingWebhookEventRow;
  payload: CalIdEventPayload;
  processingOwner: string | null;
}> {
  const eventType = (input.normalizedEvent || 'BOOKING_CREATED').slice(0, 64);
  const shortRef = input.bookingUid ? input.bookingUid.slice(0, 32) : null;
  const owner = input.processingOwner ?? crypto.randomUUID();

  const insertRes = await runner.query<BookingWebhookEventRow>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'processing', 1)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id, provider, delivery_id, event_type, phone_key, ref_id,
              recovery_payload, status, error_details, attempts, received_at, processed_at`,
    [
      CAL_ID_PROVIDER,
      input.deliveryId.slice(0, 128),
      eventType,
      input.phoneKey ? input.phoneKey.slice(0, 32) : null,
      shortRef,
      JSON.stringify({ ...input.payload, eventState: 'processing', processingOwner: owner }),
    ]
  );

  if (insertRes.rows[0]) {
    const row = insertRes.rows[0];
    return {
      created: true,
      claimed: true,
      row,
      payload: parseCalIdEventPayload(row.recovery_payload) ?? { ...input.payload, processingOwner: owner },
      processingOwner: owner,
    };
  }

  const existingRes = await runner.query<BookingWebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE provider = $1 AND delivery_id = $2
     LIMIT 1`,
    [CAL_ID_PROVIDER, input.deliveryId.slice(0, 128)]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new Error('Failed to persist or reload durable Cal.id webhook event.');
  }

  // Re-claim only if safely retryable (never re-process processed/ignored/manual_review/ambiguous/conflict/erased).
  const existingPayload = parseCalIdEventPayload(existing.recovery_payload) ?? input.payload;
  let claimed = false;
  let activeOwner: string | null = null;
  if (
    existing.status === 'failed' &&
    existing.attempts < MAX_BOOKING_EVENT_ATTEMPTS &&
    (existingPayload.eventState === 'failed_retryable' ||
      existingPayload.eventState === 'unmatched' ||
      existingPayload.eventState === 'pending')
  ) {
    claimed = await claimCalIdEventForProcessing(
      existing.id,
      input.payload.updatedAtIso,
      runner,
      { processingOwner: owner }
    );
    if (claimed) {
      activeOwner = owner;
      const reloadedRes = await runner.query<BookingWebhookEventRow>(
        `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
                recovery_payload, status, error_details, attempts, received_at, processed_at
         FROM webhook_events
         WHERE id = $1 AND provider = $2
         LIMIT 1`,
        [existing.id, CAL_ID_PROVIDER]
      );
      if (reloadedRes.rows[0]) {
        const reloaded = reloadedRes.rows[0];
        return {
          created: false,
          claimed: true,
          row: reloaded,
          payload: parseCalIdEventPayload(reloaded.recovery_payload) ?? existingPayload,
          processingOwner: activeOwner,
        };
      }
    }
  }
  return {
    created: false,
    claimed,
    row: existing,
    payload: existingPayload,
    processingOwner: activeOwner,
  };
}

/**
 * Atomically claims a Cal.id event for safe administrator-triggered
 * re-evaluation using authoritative identifiers only (no reassignment).
 */
export async function claimCalIdEventForAdminReeval(
  eventId: number,
  expectedStates: readonly CalIdEventState[],
  nowIso: string,
  runner: QueryRunner = getPool(),
  options?: {
    processingOwner?: string | null;
    expectedUpdatedAtIso?: string | null;
  }
): Promise<boolean> {
  const owner = options?.processingOwner ?? null;
  const expectedUpdatedAtIso = options?.expectedUpdatedAtIso ?? null;
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         attempts = attempts + 1,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'eventState', 'processing',
           'processingOwner', to_jsonb($5::text),
           'updatedAtIso', $2::text
         )
     WHERE id = $1
       AND provider = $3
       AND status NOT IN ('processed', 'ignored')
       AND COALESCE(recovery_payload->>'eventState', 'pending') = ANY($4::text[])
       AND COALESCE(recovery_payload->>'eventState', '') NOT IN ('processed', 'ignored', 'erased', 'processing')
       AND ($6::text IS NULL OR recovery_payload->>'updatedAtIso' = $6::text)
     RETURNING id`,
    [eventId, nowIso, CAL_ID_PROVIDER, [...expectedStates], owner, expectedUpdatedAtIso]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function claimCalIdEventForProcessing(
  eventId: number,
  nowIso: string,
  runner: QueryRunner = getPool(),
  options?: {
    processingOwner?: string | null;
  }
): Promise<boolean> {
  const owner = options?.processingOwner ?? null;
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         attempts = attempts + 1,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'eventState', 'processing',
           'processingOwner', to_jsonb($5::text),
           'updatedAtIso', $2::text
         )
     WHERE id = $1
       AND provider = $3
       AND status NOT IN ('processed', 'ignored')
       AND COALESCE(recovery_payload->>'eventState', '') NOT IN ('processed', 'ignored', 'erased')
       AND attempts < $4
       AND (
         (
           status IN ('received', 'failed')
           AND COALESCE(recovery_payload->>'eventState', 'pending') IN ('pending', 'failed_retryable', 'unmatched')
         )
         OR (
           status = 'processing'
           AND COALESCE(
             NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
             received_at
           ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
         )
       )
     RETURNING id`,
    [eventId, nowIso, CAL_ID_PROVIDER, MAX_BOOKING_EVENT_ATTEMPTS, owner]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Transitions abandoned Cal.id `processing` events that have reached
 * `MAX_BOOKING_EVENT_ATTEMPTS` safely into `manual_review` (independent of
 * retry eligibility) so stale processing never indefinitely fences privacy
 * erasure and stale workers cannot overwrite the row afterward.
 *
 * Uses the established `STALE_PROCESSING_THRESHOLD_SQL` (2 minutes), which is
 * well above the 3s phone lifecycle lock timeout and normal handler latency.
 */
export async function markStaleCalIdEventsForManualReview(
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<number> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = 'STALE_PROCESSING_MAX_ATTEMPTS: Abandoned processing reached retry limit; moved to manual review without external retry.',
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'eventState', 'manual_review',
           'processingOwner', NULL,
           'manualReconciliation', true,
           'reasonCode', 'STALE_PROCESSING_MAX_ATTEMPTS',
           'updatedAtIso', NOW()::text
         )
     WHERE id IN (
       SELECT id
       FROM webhook_events
       WHERE provider = $1
         AND status = 'processing'
         AND COALESCE(recovery_payload->>'eventState', 'processing') = 'processing'
         AND attempts >= $2
         AND COALESCE(
           NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
           received_at
         ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
       ORDER BY received_at ASC
       LIMIT $3
     )
     RETURNING id`,
    [CAL_ID_PROVIDER, MAX_BOOKING_EVENT_ATTEMPTS, limit]
  );
  return res.rowCount ?? res.rows.length;
}

export async function updateCalIdEventOutcome(
  eventId: number,
  updates: {
    status: 'processed' | 'ignored' | 'failed';
    eventState: CalIdEventState;
    reasonCode?: string | null;
    errorDetails?: string | null;
    matchedLeadId?: number | null;
    candidateLeadIds?: number[];
    manualReconciliation?: boolean;
    evidenceRef?: string | null;
    redactOnTerminal?: boolean;
    adminAuditEntry?: AdminReconciliationAuditEntry | null;
    nowIso: string;
    expectedStatuses?: readonly BookingWebhookEventRow['status'][];
    expectedStates?: readonly CalIdEventState[];
    expectedUpdatedAtIso?: string | null;
    expectedProcessingOwner?: string | null;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const isTerminal = updates.status === 'processed' || updates.status === 'ignored';
  const safeErr = updates.errorDetails ? sanitizeErrorText(updates.errorDetails).slice(0, 300) : null;
  const safeEvidence = updates.evidenceRef ? sanitizeEvidenceRef(updates.evidenceRef) : null;
  const expectedStatuses = updates.expectedStatuses ? [...updates.expectedStatuses] : null;
  const expectedStates = updates.expectedStates ? [...updates.expectedStates] : null;
  const expectedUpdatedAtIso = updates.expectedUpdatedAtIso ?? null;
  const expectedProcessingOwner = updates.expectedProcessingOwner ?? null;

  if (isTerminal && updates.redactOnTerminal !== false) {
    // Strip unnecessary PII/hints/join URLs on terminal completion while preserving minimal audit keys
    // (including bookingUid and rescheduleUid needed for superseded-UID protection).
    const res = await runner.query<{ id: number }>(
      `UPDATE webhook_events
       SET status = $2,
           error_details = $3,
           processed_at = NOW(),
           recovery_payload = (
             jsonb_build_object(
               'kind', 'cal_id_event',
               'eventState', $4::text,
               'normalizedEvent', COALESCE(recovery_payload->>'normalizedEvent', event_type),
               'bookingUid', recovery_payload->'bookingUid',
               'calBookingId', recovery_payload->'calBookingId',
               'calEventTypeId', recovery_payload->'calEventTypeId',
               'rescheduleUid', recovery_payload->'rescheduleUid',
               'refHash', recovery_payload->'refHash',
               'refHint', recovery_payload->'refHint',
               'receivedAtIso', recovery_payload->'receivedAtIso',
               'appointmentStart', recovery_payload->'appointmentStart',
               'appointmentEnd', recovery_payload->'appointmentEnd',
               'matchedLeadId', to_jsonb($5::int),
               'processingOwner', NULL,
               'manualReconciliation', false,
               'reasonCode', to_jsonb($6::text),
               'evidenceRef', to_jsonb($7::text),
               'completedAtIso', $8::text,
               'updatedAtIso', $8::text
             )
           ) || CASE
             WHEN $10::jsonb IS NOT NULL THEN jsonb_build_object(
               'adminAudit',
               COALESCE(recovery_payload->'adminAudit', '[]'::jsonb) || jsonb_build_array($10::jsonb)
             )
             WHEN recovery_payload ? 'adminAudit' THEN
               jsonb_build_object('adminAudit', recovery_payload->'adminAudit')
             ELSE '{}'::jsonb
           END
       WHERE id = $1
         AND provider = $9
         AND status NOT IN ('processed', 'ignored')
         AND COALESCE(recovery_payload->>'eventState', '') NOT IN ('processed', 'ignored', 'erased')
         AND ($11::text[] IS NULL OR status = ANY($11::text[]))
         AND ($12::text[] IS NULL OR COALESCE(recovery_payload->>'eventState', 'pending') = ANY($12::text[]))
         AND ($13::text IS NULL OR recovery_payload->>'updatedAtIso' = $13::text)
         AND ($14::text IS NULL OR recovery_payload->>'processingOwner' = $14::text)
       RETURNING id`,
      [
        eventId,
        updates.status,
        safeErr,
        updates.eventState,
        updates.matchedLeadId ?? null,
        updates.reasonCode ?? null,
        safeEvidence,
        updates.nowIso,
        CAL_ID_PROVIDER,
        updates.adminAuditEntry ? JSON.stringify(updates.adminAuditEntry) : null,
        expectedStatuses,
        expectedStates,
        expectedUpdatedAtIso,
        expectedProcessingOwner,
      ]
    );
    return (res.rowCount ?? res.rows.length) === 1;
  }

  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = $2,
         error_details = $3,
         recovery_payload = (
           COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
             'eventState', $4::text,
             'processingOwner', NULL,
             'matchedLeadId', COALESCE(to_jsonb($5::int), recovery_payload->'matchedLeadId'),
             'candidateLeadIds', COALESCE(to_jsonb($6::int[]), recovery_payload->'candidateLeadIds'),
             'manualReconciliation', $7::boolean,
             'reasonCode', to_jsonb($8::text),
             'evidenceRef', COALESCE(to_jsonb($9::text), recovery_payload->'evidenceRef'),
             'updatedAtIso', $10::text
           )
         ) || CASE
           WHEN $12::jsonb IS NOT NULL THEN jsonb_build_object(
             'adminAudit',
             COALESCE(recovery_payload->'adminAudit', '[]'::jsonb) || jsonb_build_array($12::jsonb)
           )
           ELSE '{}'::jsonb
         END
     WHERE id = $1
       AND provider = $11
       AND status NOT IN ('processed', 'ignored')
       AND COALESCE(recovery_payload->>'eventState', '') NOT IN ('processed', 'ignored', 'erased')
       AND ($13::text[] IS NULL OR status = ANY($13::text[]))
       AND ($14::text[] IS NULL OR COALESCE(recovery_payload->>'eventState', 'pending') = ANY($14::text[]))
       AND ($15::text IS NULL OR recovery_payload->>'updatedAtIso' = $15::text)
       AND ($16::text IS NULL OR recovery_payload->>'processingOwner' = $16::text)
     RETURNING id`,
    [
      eventId,
      updates.status,
      safeErr,
      updates.eventState,
      updates.matchedLeadId ?? null,
      updates.candidateLeadIds ?? null,
      updates.manualReconciliation === true,
      updates.reasonCode ?? null,
      safeEvidence,
      updates.nowIso,
      CAL_ID_PROVIDER,
      updates.adminAuditEntry ? JSON.stringify(updates.adminAuditEntry) : null,
      expectedStatuses,
      expectedStates,
      expectedUpdatedAtIso,
      expectedProcessingOwner,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

export async function findRecoverableCalIdEvents(
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<BookingWebhookEventRow[]> {
  const res = await runner.query<BookingWebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE provider = $1
       AND attempts < $2
       AND (
         (
           status IN ('received', 'failed')
           AND COALESCE(recovery_payload->>'eventState', 'pending') IN ('pending', 'failed_retryable', 'unmatched')
         )
         OR (
           status = 'processing'
           AND COALESCE(
             NULLIF(recovery_payload->>'updatedAtIso', '')::timestamptz,
             received_at
           ) <= NOW() - ${STALE_PROCESSING_THRESHOLD_SQL}
         )
       )
     ORDER BY received_at ASC
     LIMIT $3`,
    [CAL_ID_PROVIDER, MAX_BOOKING_EVENT_ATTEMPTS, limit]
  );
  return res.rows;
}

export type PermittedReconciliationAction =
  | 'finalize_local'
  | 'mark_confirmed_with_evidence'
  | 'requeue_recovery'
  | 'reevaluate';

export interface ClassifiedReconciliationRow {
  id: number;
  provider: string;
  providerLabel: 'Webinar.gg' | 'Cal.id';
  deliveryId: string;
  eventType: string;
  category: AdminReconciliationCategory;
  summaryBucket: 'pending' | 'needs_attention' | 'resolved';
  statusLabel: string;
  state: string;
  maskedPhone: string;
  refId: string | null;
  attempts: number;
  leadId: number | null;
  webinarId: string | null;
  bookingUid: string | null;
  rescheduleUid: string | null;
  appointmentStart: string | null;
  attendeeNameHint: string | null;
  routeMode: string | null;
  hasAuthoritativeUrl: boolean;
  hasJoinToken: boolean;
  verificationSource: VerificationSource | null;
  externalBookingRef: string | null;
  manualReconciliation: boolean;
  canAutoRecover: boolean;
  requiresManualReview: boolean;
  permittedActions: PermittedReconciliationAction[];
  confirmationBlockedReason: string | null;
  explanation: string;
  evidenceToCheck: string;
  escalationGuidance: string;
  reasonCode: string | null;
  evidenceRef: string | null;
  errorDetails: string | null;
  adminAuditCount: number;
  lastAdminAudit: {
    action: string;
    verificationSource: VerificationSource;
    reasonCode: string;
    createdAtIso: string;
  } | null;
  updatedAtIso: string;
  receivedAt: string | Date;
  processedAt: string | Date | null;
}

/**
 * Classifies a durable booking operation or Cal.id event row into the
 * proprietor-approved administrative reconciliation taxonomy without exposing
 * raw payloads, join tokens, full phone numbers, or emails.
 */
export function classifyBookingReconciliationRow(
  row: BookingWebhookEventRow
): ClassifiedReconciliationRow {
  const raw = (row.recovery_payload && typeof row.recovery_payload === 'object'
    ? row.recovery_payload
    : {}) as Record<string, unknown>;
  const isWebinarOp = row.provider === WEBINAR_OP_PROVIDER;
  const providerLabel: 'Webinar.gg' | 'Cal.id' = isWebinarOp ? 'Webinar.gg' : 'Cal.id';
  const state = String(
    isWebinarOp ? raw.opState || row.status : raw.eventState || row.status
  );

  const webinarId = typeof raw.webinarId === 'string' ? raw.webinarId : null;
  const leadId =
    typeof raw.leadId === 'number'
      ? raw.leadId
      : typeof raw.matchedLeadId === 'number'
        ? raw.matchedLeadId
        : null;
  const rawUrl =
    typeof raw.pendingJoinUrl === 'string' && raw.pendingJoinUrl
      ? raw.pendingJoinUrl
      : typeof raw.webinarUrl === 'string' && raw.webinarUrl
        ? raw.webinarUrl
        : '';
  const hasAuthoritativeUrl = /^https:\/\//i.test(rawUrl);
  const hasEmail = typeof raw.email === 'string' && raw.email.includes('@');
  const routeMode = typeof raw.routeMode === 'string' ? raw.routeMode : null;
  const hasJoinToken = raw.hasJoinToken === true;

  let category: AdminReconciliationCategory = 'pending_recovery';
  let summaryBucket: 'pending' | 'needs_attention' | 'resolved' = 'pending';
  let statusLabel = 'Booking confirmation pending';
  let canAutoRecover = false;
  let requiresManualReview = false;
  let permittedActions: PermittedReconciliationAction[] = [];
  let confirmationBlockedReason: string | null = null;
  let explanation = 'This booking is being processed automatically.';
  let evidenceToCheck = 'No manual check is needed while automatic recovery is running.';
  let escalationGuidance = 'Contact technical support if this remains pending after several 5-minute cycles.';

  if (state === 'erased') {
    category = 'erased';
    summaryBucket = 'resolved';
    statusLabel = 'Erased per privacy request';
    explanation = 'Personal information for this record was removed under an authorized privacy erasure request.';
    evidenceToCheck = 'None. Do not attempt to restore erased records.';
    escalationGuidance = 'Contact the privacy administrator if you have questions about this erasure record.';
  } else if (
    row.status === 'processed' ||
    row.status === 'ignored' ||
    state === 'completed' ||
    state === 'processed' ||
    state === 'ignored'
  ) {
    if (row.status === 'ignored' || state === 'ignored') {
      category = 'closed_without_confirmation';
      summaryBucket = 'resolved';
      statusLabel = 'Closed without confirmation';
      explanation = 'This record was safely ignored or closed without modifying an active booking.';
    } else {
      category = 'completed_reconciliation';
      summaryBucket = 'resolved';
      statusLabel = 'Successfully reconciled';
      explanation =
        raw.verificationSource === 'admin_attested'
          ? 'Booking was finalized locally after administrator verification of Webinar.gg evidence.'
          : 'Booking was confirmed and processed successfully.';
    }
    evidenceToCheck = 'No further action required.';
    escalationGuidance = 'Contact technical support if a prospect reports an unexpected mismatch.';
  } else if (state === 'uncertain_external') {
    category = 'external_outcome_uncertain';
    summaryBucket = 'needs_attention';
    statusLabel = 'External booking needs verification';
    requiresManualReview = true;
    explanation =
      'The request was sent to Webinar.gg, but the response was interrupted or unclear. The prospect may already be registered. To prevent duplicate invitations, the system will never automatically resend this invite.';
    evidenceToCheck =
      'Check the Webinar.gg dashboard for this webinar occurrence and verify whether the prospect email/name appears on the registered or invited roster.';
    escalationGuidance =
      'If the prospect cannot be found in Webinar.gg or the evidence is unclear, keep this item open for review or contact Webinar.gg / technical support. Do not confirm without proof.';
    permittedActions = [];
    if (!webinarId) {
      confirmationBlockedReason = 'Webinar occurrence ID is missing from this record.';
    } else if (!leadId) {
      confirmationBlockedReason = 'No linked prospect lead record exists for safe local finalization.';
    } else if (!hasEmail) {
      confirmationBlockedReason = 'Prospect email is unavailable on this operation; retain for technical review.';
    } else if (!hasAuthoritativeUrl) {
      confirmationBlockedReason = 'An authoritative HTTPS Webinar.gg URL could not be established; do not fabricate a join link.';
    } else {
      permittedActions = ['mark_confirmed_with_evidence'];
    }
  } else if (state === 'accepted_external' || state === 'local_finalization_pending') {
    category = 'external_accepted_local_pending';
    summaryBucket = 'pending';
    statusLabel = 'Booking confirmation pending';
    canAutoRecover = true;
    permittedActions = ['finalize_local', 'requeue_recovery'];
    explanation =
      'Webinar.gg already accepted this booking. Only the local database update and notification scheduling remain pending. No duplicate external invite will be sent.';
    evidenceToCheck = 'Automatic recovery will retry local finalization. You may trigger local completion now if needed.';
    escalationGuidance = 'If local finalization keeps failing, contact technical support.';
  } else if (
    state === 'ambiguous' ||
    state === 'conflict' ||
    state === 'unmatched' ||
    state === 'manual_review'
  ) {
    category = 'ambiguous_lead_association';
    summaryBucket = 'needs_attention';
    statusLabel =
      state === 'manual_review' && isWebinarOp
        ? 'Further assistance required'
        : 'Prospect association unclear';
    requiresManualReview = true;
    if (isWebinarOp) {
      explanation =
        'This Webinar.gg operation could not be completed automatically (for example, missing lead record, cancelled booking, or identity conflict) and requires manual review. No automatic retry will run.';
      evidenceToCheck = 'Verify the prospect status and Webinar.gg roster before taking any action.';
      escalationGuidance = 'Do not force-confirm erased or cancelled leads. Contact technical support if the cause is unclear.';
      permittedActions = [];
      if (webinarId && leadId && hasEmail && hasAuthoritativeUrl && raw.reasonCode !== 'LEAD_MISSING_OR_ERASED' && raw.reasonCode !== 'BOOKING_ALREADY_CANCELLED' && raw.reasonCode !== 'LEAD_BOOKING_CANCELLED') {
        permittedActions = ['mark_confirmed_with_evidence'];
      } else {
        confirmationBlockedReason =
          'This operation cannot be finalized locally because authoritative lead, cancellation, email, or URL requirements are not satisfied.';
      }
    } else {
      explanation =
        'This Cal.id booking event could not be safely matched to a single prospect using authoritative booking UID or phone number. Name-only matching and arbitrary lead reassignment are disabled.';
      evidenceToCheck =
        'Confirm the prospect booking UID and phone number in Cal.id. If a duplicate or conflicting lead record was corrected, use Re-check Identifiers.';
      escalationGuidance =
        'If multiple leads share a phone number or booking UID conflicts with phone, contact technical support. Do not dismiss unresolved appointments.';
      permittedActions =
        state === 'conflict' || state === 'ambiguous'
          ? ['reevaluate']
          : ['reevaluate', 'requeue_recovery'];
    }
  } else if (state === 'failed_permanent') {
    category = 'permanent_failure';
    summaryBucket = 'resolved';
    statusLabel =
      raw.reasonCode === 'CLOSED_WITHOUT_CONFIRMATION'
        ? 'Closed without confirmation (legacy)'
        : 'Permanently rejected by provider';
    explanation =
      raw.reasonCode === 'CLOSED_WITHOUT_CONFIRMATION'
        ? 'Legacy record previously closed without confirmation. Administrative closure has since been retired.'
        : 'This operation was permanently rejected by the provider (definitive failure).';
    evidenceToCheck = 'No further automatic action will run.';
    escalationGuidance = 'Ask technical support to investigate if the prospect still expects a booking.';
  } else if (state === 'failed_retryable') {
    category = 'temporary_processing_failure';
    summaryBucket = 'pending';
    statusLabel = 'Temporary processing failure';
    canAutoRecover = true;
    permittedActions = isWebinarOp ? [] : ['reevaluate', 'requeue_recovery'];
    explanation = 'Processing hit a temporary issue (such as a brief database lock). The system will retry automatically.';
    evidenceToCheck = 'No action is needed unless retries continue failing.';
    escalationGuidance = 'Contact technical support if this remains stuck after 5 automatic attempts.';
  } else {
    category = 'pending_recovery';
    summaryBucket = 'pending';
    statusLabel = 'Booking confirmation pending';
    canAutoRecover = state !== 'dispatching';
    explanation =
      state === 'dispatching'
        ? 'This booking request is currently in progress. Wait briefly before checking again.'
        : 'This event is queued for automatic processing.';
    evidenceToCheck = 'Refresh in a few minutes to verify completion.';
    escalationGuidance = 'Contact technical support if this remains pending beyond 15 minutes.';
  }

  const auditArr = Array.isArray(raw.adminAudit)
    ? (raw.adminAudit as AdminReconciliationAuditEntry[])
    : [];
  const lastAuditRaw = auditArr.length > 0 ? auditArr[auditArr.length - 1] : null;
  const lastAdminAudit =
    lastAuditRaw &&
    typeof lastAuditRaw.action === 'string' &&
    typeof lastAuditRaw.createdAtIso === 'string'
      ? {
          action: lastAuditRaw.action,
          verificationSource: (lastAuditRaw.verificationSource === 'admin_attested' ||
          lastAuditRaw.verificationSource === 'provider_verified'
            ? lastAuditRaw.verificationSource
            : 'system') as VerificationSource,
          reasonCode: typeof lastAuditRaw.reasonCode === 'string' ? lastAuditRaw.reasonCode : 'ADMIN_ACTION',
          createdAtIso: lastAuditRaw.createdAtIso,
        }
      : null;

  const verificationSource: VerificationSource | null =
    raw.verificationSource === 'admin_attested' ||
    raw.verificationSource === 'provider_verified' ||
    raw.verificationSource === 'system'
      ? raw.verificationSource
      : null;

  const updatedAtIso =
    typeof raw.updatedAtIso === 'string' && Number.isFinite(Date.parse(raw.updatedAtIso))
      ? raw.updatedAtIso
      : row.received_at instanceof Date
        ? row.received_at.toISOString()
        : String(row.received_at);

  return {
    id: row.id,
    provider: row.provider,
    providerLabel,
    deliveryId: row.delivery_id,
    eventType: row.event_type,
    category,
    summaryBucket,
    statusLabel,
    state,
    maskedPhone: state === 'erased' ? '' : maskPhoneKey(row.phone_key),
    refId: state === 'erased' ? null : row.ref_id,
    attempts: row.attempts,
    leadId: state === 'erased' ? null : leadId,
    webinarId: state === 'erased' ? null : webinarId,
    bookingUid: state === 'erased' ? null : typeof raw.bookingUid === 'string' ? raw.bookingUid : null,
    rescheduleUid: state === 'erased' ? null : typeof raw.rescheduleUid === 'string' ? raw.rescheduleUid : null,
    appointmentStart:
      state === 'erased'
        ? null
        : typeof raw.appointmentStart === 'string'
          ? raw.appointmentStart
          : typeof raw.webinarStartUtc === 'string'
            ? raw.webinarStartUtc
            : null,
    attendeeNameHint:
      state === 'erased'
        ? null
        : typeof raw.attendeeNameHint === 'string'
          ? raw.attendeeNameHint
          : null,
    routeMode,
    hasAuthoritativeUrl,
    hasJoinToken,
    verificationSource,
    externalBookingRef:
      state === 'erased'
        ? null
        : typeof raw.externalBookingRef === 'string'
          ? raw.externalBookingRef
          : null,
    manualReconciliation: raw.manualReconciliation === true,
    canAutoRecover,
    requiresManualReview,
    permittedActions,
    confirmationBlockedReason,
    explanation,
    evidenceToCheck,
    escalationGuidance,
    reasonCode: typeof raw.reasonCode === 'string' ? raw.reasonCode : null,
    evidenceRef:
      state === 'erased'
        ? null
        : typeof raw.evidenceRef === 'string'
          ? sanitizeEvidenceRef(raw.evidenceRef)
          : null,
    errorDetails:
      state === 'erased'
        ? null
        : row.error_details
          ? sanitizeErrorText(row.error_details).slice(0, 240)
          : null,
    adminAuditCount: auditArr.length,
    lastAdminAudit,
    updatedAtIso,
    receivedAt: row.received_at,
    processedAt: row.processed_at,
  };
}

export interface ExistingWebinarRegistrationSummary {
  id: number;
  lead_id: number | null;
  status: string | null;
  cancelled_at: string | Date | null;
  webinar_title: string;
  webinar_start_utc: string | Date | null;
  webinar_url: string;
  phone: string;
}

/**
 * Checks whether an existing local `webinar_registrations` row already exists
 * for the canonical `(webinar_id, email)` identity (including legacy rows
 * created before durable booking operations were introduced).
 */
export async function findExistingWebinarRegistration(
  webinarId: string,
  normalizedEmail: string,
  runner: QueryRunner = getPool()
): Promise<ExistingWebinarRegistrationSummary | null> {
  const res = await runner.query<ExistingWebinarRegistrationSummary>(
    `SELECT id, lead_id, status, cancelled_at, webinar_title, webinar_start_utc, webinar_url, phone
     FROM webinar_registrations
     WHERE webinar_id = $1 AND email = $2
     LIMIT 1`,
    [webinarId, normalizedEmail.trim().toLowerCase()]
  );
  return res.rows[0] ?? null;
}

/**
 * Detects legacy `webinar_registrations` rows created with the retired
 * synthetic `@crestline-lead.local` email fallback so repeat requests cannot
 * silently bypass canonical duplicate protection and send another invite.
 */
export async function findLegacySyntheticWebinarRegistration(
  webinarId: string,
  phoneKey: string | null,
  leadId: number | null,
  runner: QueryRunner = getPool()
): Promise<(ExistingWebinarRegistrationSummary & { email: string }) | null> {
  if (!phoneKey && leadId === null) return null;
  const res = await runner.query<ExistingWebinarRegistrationSummary & { email: string }>(
    `SELECT id, lead_id, status, cancelled_at, webinar_title, webinar_start_utc, webinar_url, phone, email
     FROM webinar_registrations
     WHERE webinar_id = $1
       AND LOWER(email) LIKE '%@crestline-lead.local'
       AND (
         ($2::int IS NOT NULL AND lead_id = $2::int)
         OR ($3::text IS NOT NULL AND $3::text <> '' AND right(regexp_replace(phone, '[^0-9]', '', 'g'), length($3::text)) = $3::text)
       )
     ORDER BY id DESC
     LIMIT 1`,
    [webinarId, leadId, phoneKey || null]
  );
  return res.rows[0] ?? null;
}

export interface WebinarOpOwnershipEvaluation {
  kind: 'allow_same_owner' | 'duplicate_same_owner' | 'duplicate_other_lead' | 'conflict_identity' | 'erased';
  reason?: string;
}

/**
 * Enforces canonical cross-route / cross-lead ownership semantics:
 * - Never merges unrelated prospects when phone conflicts with the existing op.
 * - Never transfers sponsor attribution or exposes private join credentials
 *   to a different lead journey or sponsor.
 * - Unlinked legacy operations (`leadId === null`) do not automatically confer
 *   ownership or access to private join credentials.
 * - Refuses to reuse erased operation tombstones.
 */
export function evaluateWebinarOpOwnership(input: {
  existing: Pick<WebinarOpPayload, 'opState' | 'leadId' | 'phoneKey' | 'sponsorAttribution'>;
  incomingLeadId: number | null;
  incomingPhoneKey: string | null;
  incomingSponsorAttribution?: string | null;
}): WebinarOpOwnershipEvaluation {
  if (input.existing.opState === 'erased') {
    return { kind: 'erased', reason: 'OPERATION_ERASED' };
  }
  if (
    input.existing.phoneKey &&
    input.incomingPhoneKey &&
    input.existing.phoneKey !== input.incomingPhoneKey
  ) {
    return { kind: 'conflict_identity', reason: 'EMAIL_PHONE_CONFLICT' };
  }
  if (input.existing.leadId === null && input.incomingLeadId !== null) {
    return { kind: 'duplicate_other_lead', reason: 'UNLINKED_LEGACY_OPERATION' };
  }
  if (input.existing.leadId !== null && input.incomingLeadId === null) {
    return { kind: 'duplicate_other_lead', reason: 'EXISTING_OWNING_LEAD' };
  }
  if (
    input.existing.leadId !== null &&
    input.incomingLeadId !== null &&
    input.existing.leadId !== input.incomingLeadId
  ) {
    return { kind: 'duplicate_other_lead', reason: 'EXISTING_OWNING_LEAD' };
  }
  if (
    input.existing.sponsorAttribution &&
    input.incomingSponsorAttribution &&
    input.existing.sponsorAttribution !== input.incomingSponsorAttribution
  ) {
    return { kind: 'duplicate_other_lead', reason: 'SPONSOR_ATTRIBUTION_PRESERVED' };
  }
  return { kind: 'allow_same_owner' };
}

export function normalizePhoneKeyForBooking(raw: string | null | undefined): string | null {
  return normalizePhoneKey(raw);
}
