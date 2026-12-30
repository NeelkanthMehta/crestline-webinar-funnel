import crypto from 'node:crypto';
import type { QueryRunner } from './db.ts';

/**
 * Secure Option C1 Cal.id Booking Intent & Correlation Module.
 *
 * Grounded in the verified HMAC-authenticated Cal.id diagnostic contract:
 * - Primary reference path:   $.payload.responses.cwf_booking_ref.value
 * - Secondary reference path: $.payload.userFieldsResponses.cwf_booking_ref.value
 * - Attendee phone path:      $.payload.responses.attendeePhoneNumber.value
 * - Booking UID:              $.payload.uid
 * - Numeric booking ID:       $.payload.bookingId
 * - Reschedule original UID:  $.payload.rescheduleUid
 * - Appointment start/end:    $.payload.startTime / $.payload.endTime
 *
 * Security invariants:
 * - Raw booking references (`cwf1_<32-hex>`, 128-bit entropy) contain zero PII
 *   and are NEVER persisted or logged in raw form — only their SHA-256 digest
 *   (`ref_hash`) and a non-bearer audit hint (`ref_hint`) are stored.
 * - Initial `BOOKING_CREATED` association requires a valid, unconsumed,
 *   unexpired, non-revoked server-issued reference bound to the authorised lead.
 * - No phone-only fallback is allowed for initial booking association.
 */

export const CAL_ID_BOOKING_REF_FIELD = 'cwf_booking_ref' as const;
export const CAL_ID_BOOKING_REF_PREFIX = 'cwf1_';
export const CAL_ID_BOOKING_REF_RE = /^cwf1_[0-9a-f]{32}$/;

// Default initial booking-intent lifetime: 2 hours.
// Long enough for prospects who unlock Step 3 to browse slots and pause briefly,
// short enough to bound stale/leaked reference exposure.
export const DEFAULT_CAL_ID_INTENT_TTL_MINUTES = 120;
export const MIN_CAL_ID_INTENT_TTL_MINUTES = 15;
export const MAX_CAL_ID_INTENT_TTL_MINUTES = 240;

// Conservative bounds for evaluating delayed webhook delivery against intent expiry
// using authenticated provider `$.createdAt` timestamps.
export const MAX_PROVIDER_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_PROVIDER_PRE_INTENT_SKEW_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_BOOKING_DELIVERY_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours

function parseStrictIsoMs(raw: string | Date | null | undefined): number | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const trimmed = String(raw).trim();
  if (!trimmed || !/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export interface IntentExpiryEvaluation {
  expired: boolean;
  reasonCode: 'EXPIRED_BOOKING_REF' | null;
  evaluatedBy: 'intent_status_expired' | 'provider_created_at' | 'receipt_time';
  providerTimestampRejectedReason:
    | 'missing_or_malformed'
    | 'implausible_future'
    | 'before_intent_issuance'
    | 'beyond_delivery_grace'
    | null;
}

/**
 * Evaluates whether a booking intent had expired when an HMAC-authenticated
 * `BOOKING_CREATED` webhook event occurred.
 *
 * Security invariants:
 * - Never trusts arbitrary client timestamps.
 * - Uses authenticated `$.createdAt` only when strictly ISO-8601 with explicit
 *   timezone, not in the future (> receipt + 5m), not before intent issuance
 *   (< created_at - 5m), and within the 24h delayed-delivery cap.
 * - Falls back conservatively to durable webhook `received_at` (never extending
 *   validity on missing, malformed, or implausible timestamps).
 */
export function evaluateIntentExpiryForWebhook(input: {
  intentStatus: CalIdBookingIntentRow['status'];
  intentCreatedAt: string | Date;
  intentExpiresAt: string | Date;
  providerCreatedAt: string | null | undefined;
  receivedAtIso: string | Date;
}): IntentExpiryEvaluation {
  if (input.intentStatus === 'expired') {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'intent_status_expired',
      providerTimestampRejectedReason: null,
    };
  }
  const expiresMs = parseStrictIsoMs(input.intentExpiresAt);
  const receiptMs = parseStrictIsoMs(input.receivedAtIso);
  if (expiresMs === null || receiptMs === null) {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: 'missing_or_malformed',
    };
  }
  // Common fast path: durable webhook arrived before expiry.
  if (receiptMs < expiresMs) {
    return {
      expired: false,
      reasonCode: null,
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: null,
    };
  }
  // Webhook arrived at/after expiry: only accept if authenticated provider `$.createdAt`
  // proves the booking was created strictly before expiry within conservative bounds.
  if (receiptMs - expiresMs > MAX_BOOKING_DELIVERY_GRACE_MS) {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: 'beyond_delivery_grace',
    };
  }
  const providerMs = parseStrictIsoMs(input.providerCreatedAt);
  if (providerMs === null) {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: 'missing_or_malformed',
    };
  }
  if (providerMs > receiptMs + MAX_PROVIDER_FUTURE_CLOCK_SKEW_MS) {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: 'implausible_future',
    };
  }
  const intentCreatedMs = parseStrictIsoMs(input.intentCreatedAt);
  if (intentCreatedMs !== null && providerMs < intentCreatedMs - MAX_PROVIDER_PRE_INTENT_SKEW_MS) {
    return {
      expired: true,
      reasonCode: 'EXPIRED_BOOKING_REF',
      evaluatedBy: 'receipt_time',
      providerTimestampRejectedReason: 'before_intent_issuance',
    };
  }
  if (providerMs < expiresMs) {
    return {
      expired: false,
      reasonCode: null,
      evaluatedBy: 'provider_created_at',
      providerTimestampRejectedReason: null,
    };
  }
  return {
    expired: true,
    reasonCode: 'EXPIRED_BOOKING_REF',
    evaluatedBy: 'provider_created_at',
    providerTimestampRejectedReason: null,
  };
}

/**
 * Reads `$.payload.eventTypeId` strictly as a positive safe integer when present.
 * Note: diagnostic logs confirmed the key exists in Cal.id payloads, but its
 * value/mapping against `cal_event_link` remains PENDING LIVE verification.
 */
export function extractCalIdEventTypeId(root: unknown): number | null {
  const rootObj = asPlainObject(root);
  const payloadObj = asPlainObject(rootObj?.payload);
  const raw = payloadObj?.eventTypeId;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function resolveCalIdIntentTtlMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.CAL_ID_INTENT_TTL_MINUTES || '').trim();
  if (!raw) return DEFAULT_CAL_ID_INTENT_TTL_MINUTES * 60 * 1000;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_CAL_ID_INTENT_TTL_MINUTES * 60 * 1000;
  }
  const bounded = Math.max(
    MIN_CAL_ID_INTENT_TTL_MINUTES,
    Math.min(MAX_CAL_ID_INTENT_TTL_MINUTES, parsed)
  );
  return bounded * 60 * 1000;
}

export function generateCalIdBookingRef(): {
  rawRef: string;
  refHash: string;
  refHint: string;
} {
  const entropy = crypto.randomBytes(16).toString('hex');
  const rawRef = `${CAL_ID_BOOKING_REF_PREFIX}${entropy}`;
  return {
    rawRef,
    refHash: hashCalIdBookingRef(rawRef),
    refHint: formatCalIdRefHint(rawRef),
  };
}

export function hashCalIdBookingRef(rawRef: string): string {
  return crypto.createHash('sha256').update(rawRef.trim(), 'utf8').digest('hex');
}

export function formatCalIdRefHint(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (!CAL_ID_BOOKING_REF_RE.test(trimmed)) return 'invalid';
  return `${CAL_ID_BOOKING_REF_PREFIX}...${trimmed.slice(-4)}`;
}

export function isValidCalIdBookingRefFormat(raw: unknown): raw is string {
  return typeof raw === 'string' && CAL_ID_BOOKING_REF_RE.test(raw.trim());
}

export function timingSafeHashEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || !/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readCalFieldValue(container: Record<string, unknown> | null, key: string): {
  present: boolean;
  value: unknown;
} {
  if (!container || !Object.prototype.hasOwnProperty.call(container, key)) {
    return { present: false, value: undefined };
  }
  const entry = container[key];
  const entryObj = asPlainObject(entry);
  if (entryObj && Object.prototype.hasOwnProperty.call(entryObj, 'value')) {
    return { present: true, value: entryObj.value };
  }
  return { present: true, value: entry };
}

export interface CalIdBookingRefExtraction {
  status: 'valid' | 'missing' | 'malformed' | 'conflict';
  refHash: string | null;
  refHint: string | null;
  responsesPresent: boolean;
  userFieldsPresent: boolean;
  bothLocationsPresent: boolean;
  reasonCode:
    | 'MISSING_BOOKING_REF'
    | 'MALFORMED_BOOKING_REF'
    | 'CONFLICTING_BOOKING_REF'
    | null;
}

/**
 * Extracts and validates `cwf_booking_ref` strictly from the verified Cal.id
 * webhook paths established by authenticated diagnostics:
 * - Primary:   $.payload.responses.cwf_booking_ref.value
 * - Secondary: $.payload.userFieldsResponses.cwf_booking_ref.value
 *
 * Explicitly does NOT read `payload.metadata`, `notes`, or organizer fields.
 * Never returns the raw bearer reference value to callers so logs/recovery rows
 * cannot accidentally persist it.
 */
export function extractCalIdBookingRef(root: unknown): CalIdBookingRefExtraction {
  const rootObj = asPlainObject(root);
  const payloadObj = asPlainObject(rootObj?.payload) ?? rootObj;
  const responsesObj = asPlainObject(payloadObj?.responses);
  const userFieldsObj = asPlainObject(payloadObj?.userFieldsResponses);

  const primary = readCalFieldValue(responsesObj, CAL_ID_BOOKING_REF_FIELD);
  const secondary = readCalFieldValue(userFieldsObj, CAL_ID_BOOKING_REF_FIELD);

  const presentEntries = [primary, secondary].filter((e) => e.present);
  if (presentEntries.length === 0) {
    return {
      status: 'missing',
      refHash: null,
      refHint: null,
      responsesPresent: false,
      userFieldsPresent: false,
      bothLocationsPresent: false,
      reasonCode: 'MISSING_BOOKING_REF',
    };
  }

  const validHashes: string[] = [];
  const validHints: string[] = [];
  let sawMalformed = false;

  for (const entry of presentEntries) {
    if (typeof entry.value !== 'string') {
      sawMalformed = true;
      continue;
    }
    const trimmed = entry.value.trim();
    if (!trimmed) {
      sawMalformed = true;
      continue;
    }
    if (!isValidCalIdBookingRefFormat(trimmed)) {
      sawMalformed = true;
      continue;
    }
    validHashes.push(hashCalIdBookingRef(trimmed));
    validHints.push(formatCalIdRefHint(trimmed));
  }

  if (sawMalformed && validHashes.length > 0) {
    // One path had a valid format and the other was malformed/empty -> conflict.
    return {
      status: 'conflict',
      refHash: null,
      refHint: null,
      responsesPresent: primary.present,
      userFieldsPresent: secondary.present,
      bothLocationsPresent: primary.present && secondary.present,
      reasonCode: 'CONFLICTING_BOOKING_REF',
    };
  }

  if (sawMalformed || validHashes.length === 0) {
    return {
      status: 'malformed',
      refHash: null,
      refHint: null,
      responsesPresent: primary.present,
      userFieldsPresent: secondary.present,
      bothLocationsPresent: primary.present && secondary.present,
      reasonCode: 'MALFORMED_BOOKING_REF',
    };
  }

  const firstHash = validHashes[0];
  for (let i = 1; i < validHashes.length; i += 1) {
    if (!timingSafeHashEquals(firstHash, validHashes[i])) {
      return {
        status: 'conflict',
        refHash: null,
        refHint: null,
        responsesPresent: primary.present,
        userFieldsPresent: secondary.present,
        bothLocationsPresent: primary.present && secondary.present,
        reasonCode: 'CONFLICTING_BOOKING_REF',
      };
    }
  }

  return {
    status: 'valid',
    refHash: firstHash,
    refHint: validHints[0],
    responsesPresent: primary.present,
    userFieldsPresent: secondary.present,
    bothLocationsPresent: primary.present && secondary.present,
    reasonCode: null,
  };
}

/**
 * Extracts verified Cal.id lifecycle identifiers strictly from `$.payload`.
 */
export function extractCalIdVerifiedLifecycleFields(root: unknown): {
  bookingUid: string | null;
  calBookingId: number | null;
  rescheduleUid: string | null;
  startTimeIso: string | null;
  endTimeIso: string | null;
  startTimeRaw: string | null;
  endTimeRaw: string | null;
} {
  const rootObj = asPlainObject(root);
  const payloadObj = asPlainObject(rootObj?.payload);
  const source = payloadObj ?? rootObj;

  const uidRaw =
    source && typeof source.uid === 'string' && source.uid.trim()
      ? source.uid.trim().slice(0, 128)
      : null;

  let calBookingId: number | null = null;
  if (source && source.bookingId !== undefined && source.bookingId !== null) {
    const rawId = source.bookingId;
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
      calBookingId = rawId;
    } else if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) {
      const parsed = Number.parseInt(rawId.trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) calBookingId = parsed;
    }
  }

  const rescheduleUid =
    source && typeof source.rescheduleUid === 'string' && source.rescheduleUid.trim()
      ? source.rescheduleUid.trim().slice(0, 128)
      : null;

  const parseStrictIso = (raw: unknown): { raw: string | null; iso: string | null } => {
    if (typeof raw !== 'string' || !raw.trim()) return { raw: null, iso: null };
    const trimmed = raw.trim().slice(0, 80);
    if (!/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed)) return { raw: trimmed, iso: null };
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms)
      ? { raw: trimmed, iso: new Date(ms).toISOString() }
      : { raw: trimmed, iso: null };
  };

  const start = parseStrictIso(source?.startTime);
  const end = parseStrictIso(source?.endTime);

  return {
    bookingUid: uidRaw,
    calBookingId,
    rescheduleUid,
    startTimeIso: start.iso,
    endTimeIso: end.iso,
    startTimeRaw: start.raw,
    endTimeRaw: end.raw,
  };
}

export interface CalIdBookingIntentRow {
  id: number;
  ref_hash: string;
  ref_hint: string;
  lead_id: number;
  session_id: string;
  phone_key: string;
  assigned_downline_id: number | null;
  sponsor_id: string | null;
  cal_event_link: string;
  status: 'active' | 'consumed' | 'revoked' | 'expired';
  consumed_booking_uid: string | null;
  consumed_booking_id: string | number | null;
  consumed_at: string | Date | null;
  revoked_at: string | Date | null;
  revoke_reason: string | null;
  expires_at: string | Date;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface CalIdBookingRow {
  id: number;
  booking_uid: string;
  cal_booking_id: string | number | null;
  lead_id: number;
  intent_id: number | null;
  ref_hash: string | null;
  phone_key: string;
  assigned_downline_id: number | null;
  sponsor_id: string | null;
  cal_event_link: string | null;
  status: 'active' | 'superseded' | 'cancelled';
  root_booking_uid: string;
  supersedes_booking_uid: string | null;
  superseded_by_booking_uid: string | null;
  appointment_start_at: string | Date | null;
  appointment_end_at: string | Date | null;
  cancelled_at: string | Date | null;
  superseded_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/**
 * Normalizes a Cal.id event link path (e.g. `rajivmehta/bopp-meeting`) for
 * strict intent-to-event binding.
 */
export function normalizeCalEventLink(raw: string | null | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'cal.id' && host !== 'www.cal.id') return '';
    const cleaned = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    return /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(cleaned) ? cleaned : '';
  } catch {
    const cleaned = trimmed.replace(/^\/+|\/+$/g, '').toLowerCase();
    return /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(cleaned) ? cleaned : '';
  }
}

export async function revokeActiveIntentsForLead(
  leadId: number,
  reason: string,
  nowIso: string,
  runner: QueryRunner
): Promise<number> {
  const res = await runner.query<{ id: number }>(
    `UPDATE cal_id_booking_intents
     SET status = 'revoked',
         revoked_at = $2::timestamptz,
         revoke_reason = $3,
         updated_at = $2::timestamptz
     WHERE lead_id = $1
       AND status = 'active'
     RETURNING id`,
    [leadId, nowIso, reason.slice(0, 64)]
  );
  return res.rowCount ?? res.rows.length;
}

export async function findCalIdBookingIntentByRefHash(
  refHash: string,
  runner: QueryRunner,
  forUpdate = false
): Promise<CalIdBookingIntentRow | null> {
  if (!/^[0-9a-f]{64}$/.test(refHash)) return null;
  const res = await runner.query<CalIdBookingIntentRow>(
    `SELECT id, ref_hash, ref_hint, lead_id, session_id, phone_key,
            assigned_downline_id, sponsor_id, cal_event_link, status,
            consumed_booking_uid, consumed_booking_id, consumed_at,
            revoked_at, revoke_reason, expires_at, created_at, updated_at
     FROM cal_id_booking_intents
     WHERE ref_hash = $1
     LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [refHash]
  );
  return res.rows[0] ?? null;
}

export async function findCalIdBookingByUid(
  bookingUid: string,
  runner: QueryRunner,
  forUpdate = false
): Promise<CalIdBookingRow | null> {
  const clean = bookingUid.trim();
  if (!clean) return null;
  const res = await runner.query<CalIdBookingRow>(
    `SELECT id, booking_uid, cal_booking_id, lead_id, intent_id, ref_hash,
            phone_key, assigned_downline_id, sponsor_id, cal_event_link, status,
            root_booking_uid, supersedes_booking_uid, superseded_by_booking_uid,
            appointment_start_at, appointment_end_at, cancelled_at, superseded_at,
            created_at, updated_at
     FROM cal_id_bookings
     WHERE booking_uid = $1
     LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [clean]
  );
  return res.rows[0] ?? null;
}

export async function findActiveCalIdBookingForLead(
  leadId: number,
  runner: QueryRunner,
  forUpdate = false
): Promise<CalIdBookingRow | null> {
  const res = await runner.query<CalIdBookingRow>(
    `SELECT id, booking_uid, cal_booking_id, lead_id, intent_id, ref_hash,
            phone_key, assigned_downline_id, sponsor_id, cal_event_link, status,
            root_booking_uid, supersedes_booking_uid, superseded_by_booking_uid,
            appointment_start_at, appointment_end_at, cancelled_at, superseded_at,
            created_at, updated_at
     FROM cal_id_bookings
     WHERE lead_id = $1 AND status = 'active'
     LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [leadId]
  );
  return res.rows[0] ?? null;
}
