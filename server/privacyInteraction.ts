import { getPool, type QueryRunner } from './db.ts';

/**
 * Authoritative timestamp validation and monotonic `last_meaningful_interaction_at`
 * updates for verified substantive Lead engagement (Privacy Stage 3A).
 *
 * Strictly excluded from calling these helpers:
 * - Passive landing-page visits (`lpv`)
 * - Scrubbed video unlock attempts (`is_scrubber = 1`)
 * - Routine outbound WhatsApp / Telegram messages, nudges, reminders
 * - Provider delivery / read receipts & retries
 * - Provider contact metadata syncs (`contact.created`, `contact.updated`)
 * - Inbound STOP/opt-out keywords (opt-out is protected by suppression, not retention extension)
 * - Administrative edits or scheduler sweeps
 * - Host/provider-initiated webinar reschedules
 */

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000; // 5 minutes clock skew tolerance
export const MIN_PLAUSIBLE_INTERACTION_MS = Date.UTC(2020, 0, 1);

const ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i;

export type MeaningfulInteractionSource =
  | 'lead_registration'
  | 'video_start'
  | 'video_milestone'
  | 'cta_unlock'
  | 'booking_click'
  | 'booking_created'
  | 'booking_rescheduled'
  | 'webinar_registered'
  | 'webinar_attended'
  | 'inbound_whatsapp_enquiry'
  | 'inbound_whatsapp_reactivation';

export type TimestampValidationResult =
  | { ok: true; iso: string; epochMs: number }
  | {
      ok: false;
      reason: 'missing' | 'malformed' | 'ambiguous_timezone' | 'implausible_future' | 'implausible_past';
    };

/**
 * Strictly validates an authoritative UTC/timezone-aware timestamp.
 * Rejects missing, malformed, calendar-overflowed (e.g. 2026-02-31),
 * offset-free ambiguous strings, implausible past (< 2020-01-01Z),
 * and implausible future (> now + 5m) values.
 */
export function validateAuthoritativeTimestamp(
  raw: unknown,
  nowMs: number = Date.now()
): TimestampValidationResult {
  if (raw === null || raw === undefined) {
    return { ok: false, reason: 'missing' };
  }

  let epochMs: number;
  if (raw instanceof Date) {
    epochMs = raw.getTime();
    if (!Number.isFinite(epochMs)) {
      return { ok: false, reason: 'malformed' };
    }
  } else if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return { ok: false, reason: 'malformed' };
    }
    epochMs = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, reason: 'missing' };
    }
    if (trimmed.length > 64) {
      return { ok: false, reason: 'malformed' };
    }
    const match = trimmed.match(ISO_WITH_TZ_PATTERN);
    if (!match) {
      // Distinguish bare ISO-like strings missing a timezone offset vs truly malformed input.
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)) {
        return { ok: false, reason: 'ambiguous_timezone' };
      }
      return { ok: false, reason: 'malformed' };
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const tzPart = match[8].toUpperCase();

    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, reason: 'malformed' };
    }
    // Check calendar validity against UTC date rollover (e.g., reject 2026-02-30).
    const calendarCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      calendarCheck.getUTCFullYear() !== year ||
      calendarCheck.getUTCMonth() !== month - 1 ||
      calendarCheck.getUTCDate() !== day
    ) {
      return { ok: false, reason: 'malformed' };
    }

    if (tzPart !== 'Z') {
      const tzHour = Number(tzPart.slice(1, 3));
      const tzMin = Number(tzPart.slice(4, 6));
      if (tzHour > 14 || tzMin > 59 || (tzHour === 14 && tzMin > 0)) {
        return { ok: false, reason: 'malformed' };
      }
    }

    epochMs = Date.parse(trimmed);
    if (!Number.isFinite(epochMs)) {
      return { ok: false, reason: 'malformed' };
    }
  } else {
    return { ok: false, reason: 'malformed' };
  }

  if (epochMs < MIN_PLAUSIBLE_INTERACTION_MS) {
    return { ok: false, reason: 'implausible_past' };
  }
  if (epochMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return { ok: false, reason: 'implausible_future' };
  }

  return { ok: true, iso: new Date(epochMs).toISOString(), epochMs };
}

/**
 * Determines whether a telemetry event represents verified substantive Lead engagement
 * allowed to refresh `last_meaningful_interaction_at`.
 */
export function isSubstantiveTelemetryEngagement(
  eventType: string,
  isScrubber: number | boolean
): boolean {
  if (isScrubber === 1 || isScrubber === true) return false;
  switch (eventType) {
    case 'video_start':
    case 'milestone_25':
    case 'milestone_50':
    case 'milestone_75':
    case 'milestone_90':
    case 'milestone_100':
    case 'cta_unlock':
    case 'booking_click':
      return true;
    // Passive landing page visits (`lpv`), minimal `milestone_10`, and unknown events NEVER qualify.
    default:
      return false;
  }
}

export interface MeaningfulInteractionUpdateResult {
  updated: boolean;
  timestampIso: string | null;
  reason:
    | 'updated'
    | 'not_newer_than_existing'
    | 'lead_not_found'
    | 'invalid_lead_id'
    | 'invalid_phone_key'
    | 'missing'
    | 'malformed'
    | 'ambiguous_timezone'
    | 'implausible_future'
    | 'implausible_past';
}

/**
 * Monotonically advances `leads.last_meaningful_interaction_at` using GREATEST semantics.
 * Delayed or replayed events with older or equal timestamps NEVER move the value backwards.
 */
export async function updateLeadLastMeaningfulInteraction(
  input: {
    leadId: number;
    eventAt: unknown;
    source: MeaningfulInteractionSource;
    nowMs?: number;
  },
  runner: QueryRunner = getPool()
): Promise<MeaningfulInteractionUpdateResult> {
  if (!Number.isInteger(input.leadId) || input.leadId < 1) {
    return { updated: false, timestampIso: null, reason: 'invalid_lead_id' };
  }

  const check = validateAuthoritativeTimestamp(input.eventAt, input.nowMs);
  if (!check.ok) {
    return { updated: false, timestampIso: null, reason: check.reason };
  }

  const res = await runner.query<{ last_meaningful_interaction_at: string | Date }>(
    `UPDATE leads
     SET last_meaningful_interaction_at = GREATEST(
           COALESCE(last_meaningful_interaction_at, $2::timestamptz),
           $2::timestamptz
         )
     WHERE id = $1
       AND (
         last_meaningful_interaction_at IS NULL
         OR last_meaningful_interaction_at < $2::timestamptz
       )
     RETURNING last_meaningful_interaction_at`,
    [input.leadId, check.iso]
  );

  if ((res.rowCount ?? res.rows.length) > 0) {
    return { updated: true, timestampIso: check.iso, reason: 'updated' };
  }

  const existsRes = await runner.query<{ id: number }>(
    'SELECT id FROM leads WHERE id = $1 LIMIT 1',
    [input.leadId]
  );
  if ((existsRes.rowCount ?? existsRes.rows.length) === 0) {
    return { updated: false, timestampIso: null, reason: 'lead_not_found' };
  }

  return { updated: false, timestampIso: check.iso, reason: 'not_newer_than_existing' };
}

/**
 * Monotonically advances `last_meaningful_interaction_at` for the latest matching Lead
 * row for a normalized 10-digit Indian phone key (used for authenticated inbound WA messages).
 */
export async function updateLatestLeadLastMeaningfulInteractionByPhone(
  input: {
    phoneKey: string;
    eventAt: unknown;
    source: MeaningfulInteractionSource;
    nowMs?: number;
  },
  runner: QueryRunner = getPool()
): Promise<MeaningfulInteractionUpdateResult & { leadId: number | null }> {
  const cleanPhoneKey = typeof input.phoneKey === 'string' ? input.phoneKey.replace(/\D/g, '') : '';
  if (!/^\d{10}$/.test(cleanPhoneKey)) {
    return { updated: false, leadId: null, timestampIso: null, reason: 'invalid_phone_key' };
  }

  const check = validateAuthoritativeTimestamp(input.eventAt, input.nowMs);
  if (!check.ok) {
    return { updated: false, leadId: null, timestampIso: null, reason: check.reason };
  }

  const leadRes = await runner.query<{ id: number }>(
    `SELECT id
     FROM leads
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
     ORDER BY id DESC
     LIMIT 1`,
    [cleanPhoneKey]
  );
  const leadId = leadRes.rows[0]?.id ?? null;
  if (!leadId) {
    return { updated: false, leadId: null, timestampIso: null, reason: 'lead_not_found' };
  }

  const outcome = await updateLeadLastMeaningfulInteraction(
    {
      leadId,
      eventAt: check.iso,
      source: input.source,
      nowMs: input.nowMs,
    },
    runner
  );
  return { ...outcome, leadId };
}
