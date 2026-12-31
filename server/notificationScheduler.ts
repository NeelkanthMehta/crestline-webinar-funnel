import { buildTrackedFunnelUrl } from './webhookUtils.ts';
import {
  type DownlineRecord,
  getPool,
  normalizePhoneKey,
  type QueryRunner,
} from './db.ts';
import {
  INVALID_PHYSICAL_MEETING_CONFIG_CODE,
  isGoogleMapsDirectionsUrl,
  PHYSICAL_MEETING_EVENT_NAME,
  resolvePhysicalEventDisplayName,
  resolvePhysicalMeetingConfig,
} from './physicalMeeting.ts';
import { isDownlineTelegramAccountEligible } from './telegram.ts';
import { parseProprietorDownlineId } from './telegramConfig.ts';
import { normalizeWhatsAppRecipient, sendWhatsAppNotification } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';
import {
  cancelOutboundJobById,
  dispatchPersistedOutboundJobById,
  isTelegramUnavailableReason,
  type NotificationWorkflowId,
  parseJobPayload,
  type PreClaimJobDecision,
  recordBlockedOutboundJob,
  schedulePendingOutboundJob,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from './notificationJobs.ts';

export const BUSINESS_TIMEZONE = 'Asia/Kolkata';
export const PHONE_LIFECYCLE_LOCK_NAMESPACE = 'lead_capture_phone';
export const PHONE_LIFECYCLE_LOCK_TIMEOUT_MS = 3_000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const MORNING_REMINDER_WINDOW_MS = 3 * ONE_HOUR_MS;
export const NUDGE_SEQUENCE_EXPIRY_MS = 72 * ONE_HOUR_MS;

export function isPgLockTimeoutError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === '55P03'
  );
}

export function isPgPoolLike(
  runner: QueryRunner
): runner is QueryRunner & { connect: () => Promise<QueryRunner & { release: () => void }> } {
  return (
    typeof (runner as { connect?: unknown }).connect === 'function' &&
    typeof (runner as { release?: unknown }).release !== 'function'
  );
}

export function isPgClientLike(runner: QueryRunner): boolean {
  return typeof (runner as { release?: unknown }).release === 'function';
}

/**
 * Acquires the established transaction-scoped normalized-phone advisory lock
 * with a bounded `lock_timeout`. Safe to call as the FIRST statement inside
 * a PostgreSQL transaction before any row reads/writes that participate in
 * phone-level lead/booking/nudge serialization.
 */
export async function acquirePhoneLifecycleLock(
  client: QueryRunner,
  rawPhoneOrKey: string | null | undefined,
  lockTimeoutMs = PHONE_LIFECYCLE_LOCK_TIMEOUT_MS
): Promise<string | null> {
  const phoneKey = normalizePhoneKey(rawPhoneOrKey);
  if (!phoneKey) return null;
  if (lockTimeoutMs > 0) {
    await client.query(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
  }
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    [PHONE_LIFECYCLE_LOCK_NAMESPACE, phoneKey]
  );
  return phoneKey;
}

/**
 * Runs `fn` under the phone-level transaction advisory lock without introducing
 * nested transactions or touching the global production pool when an explicit
 * pool/runner is supplied.
 * - If `lockAlreadyHeld` is true, reuses `runner` directly.
 * - If `withTransaction` is provided, acquires the lock first inside it.
 * - If `runner` is a real pg Pool, checks out a dedicated client from that Pool.
 * - Otherwise (unit-test mock QueryRunner), executes `fn(runner)` directly.
 */
/**
 * Acquires transaction-scoped normalized-phone advisory locks for one or more
 * phones in deterministic ascending order to eliminate AB-BA deadlocks across
 * multi-phone transitions (e.g., webinar_registrations.phone != leads.phone).
 */
export async function acquireOrderedPhoneLifecycleLocks(
  client: QueryRunner,
  rawPhonesOrKeys: Array<string | null | undefined>,
  lockTimeoutMs = PHONE_LIFECYCLE_LOCK_TIMEOUT_MS
): Promise<string[]> {
  const uniqueKeys = Array.from(
    new Set(
      rawPhonesOrKeys
        .map((p) => normalizePhoneKey(p))
        .filter((k): k is string => Boolean(k))
    )
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (uniqueKeys.length === 0) return [];
  if (lockTimeoutMs > 0) {
    await client.query(`SET LOCAL lock_timeout = '${Math.trunc(lockTimeoutMs)}ms'`);
  }
  for (const key of uniqueKeys) {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [PHONE_LIFECYCLE_LOCK_NAMESPACE, key]
    );
  }
  return uniqueKeys;
}

/**
 * Runs `fn` under deterministically sorted transaction-scoped phone advisory locks.
 */
export async function withOrderedPhoneLifecycleLocks<T>(
  runner: QueryRunner,
  rawPhonesOrKeys: Array<string | null | undefined>,
  fn: (txRunner: QueryRunner, lockedPhoneKeys: string[]) => Promise<T>,
  options: {
    lockAlreadyHeld?: boolean;
    withTransaction?: <R>(txFn: (client: QueryRunner) => Promise<R>) => Promise<R>;
    lockTimeoutMs?: number;
  } = {}
): Promise<T> {
  const uniqueKeys = Array.from(
    new Set(
      rawPhonesOrKeys
        .map((p) => normalizePhoneKey(p))
        .filter((k): k is string => Boolean(k))
    )
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (uniqueKeys.length === 0 || options.lockAlreadyHeld) {
    return fn(runner, uniqueKeys);
  }
  if (options.withTransaction) {
    return options.withTransaction(async (client) => {
      const locked = await acquireOrderedPhoneLifecycleLocks(client, uniqueKeys, options.lockTimeoutMs);
      return fn(client, locked);
    });
  }
  if (isPgPoolLike(runner)) {
    const client = await runner.connect();
    try {
      await client.query('BEGIN');
      const locked = await acquireOrderedPhoneLifecycleLocks(client, uniqueKeys, options.lockTimeoutMs);
      const out = await fn(client, locked);
      await client.query('COMMIT');
      return out;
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
  return fn(runner, uniqueKeys);
}

export async function withPhoneLifecycleLock<T>(
  runner: QueryRunner,
  rawPhoneOrKey: string | null | undefined,
  fn: (txRunner: QueryRunner, phoneKey: string | null) => Promise<T>,
  options: {
    lockAlreadyHeld?: boolean;
    withTransaction?: <R>(txFn: (client: QueryRunner) => Promise<R>) => Promise<R>;
    lockTimeoutMs?: number;
  } = {}
): Promise<T> {
  const phoneKey = normalizePhoneKey(rawPhoneOrKey);
  if (!phoneKey || options.lockAlreadyHeld) {
    return fn(runner, phoneKey || null);
  }
  if (options.withTransaction) {
    return options.withTransaction(async (client) => {
      await acquirePhoneLifecycleLock(client, phoneKey, options.lockTimeoutMs);
      return fn(client, phoneKey);
    });
  }
  if (isPgPoolLike(runner)) {
    const client = await runner.connect();
    try {
      await client.query('BEGIN');
      await acquirePhoneLifecycleLock(client, phoneKey, options.lockTimeoutMs);
      const out = await fn(client, phoneKey);
      await client.query('COMMIT');
      return out;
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
  return fn(runner, phoneKey);
}

/**
 * Shared SQL helper normalizing phone strings to trailing 10 digits for
 * consistent cross-format matching without mutating stored rows.
 */
export function buildNormalizedPhoneSql(expr: string): string {
  const safeExpr = /^COALESCE\(/i.test(expr.trim()) ? expr : `COALESCE(${expr}, '')`;
  return `right(regexp_replace(${safeExpr}, '[^0-9]', '', 'g'), 10)`;
}

/**
 * Shared SQL predicate for a valid, non-cancelled Webinar.gg registration.
 * Approved Option C policy:
 * - No arbitrary 7-day threshold on pending_schedule registrations.
 * - Valid pending_schedule registrations stay active until schedule resolution,
 *   explicit cancellation, or approved booking lifecycle invalidation.
 * - Excludes cancelled, past confirmed, deleted/erased linked leads, and
 *   admin-reverted webinar bookings.
 */
export function buildActiveWebinarRegistrationSql(
  wrAlias = 'wr',
  leadAlias = 'l_wr'
): string {
  return `(
    COALESCE(${wrAlias}.status, 'confirmed') IN ('confirmed', 'pending_schedule')
    AND ${wrAlias}.cancelled_at IS NULL
    AND (
      ${wrAlias}.lead_id IS NULL
      OR (
        ${leadAlias}.id IS NOT NULL
        AND ${leadAlias}.booking_cancelled_at IS NULL
        AND NOT (
          ${leadAlias}.booking_status = 'lead'
          AND (${leadAlias}.webinar_id IS NULL OR ${leadAlias}.webinar_id = ${wrAlias}.webinar_id)
        )
      )
    )
    AND (
      (${wrAlias}.webinar_start_utc IS NOT NULL AND ${wrAlias}.webinar_start_utc > NOW())
      OR (
        ${wrAlias}.webinar_start_utc IS NULL
        AND COALESCE(${wrAlias}.status, 'confirmed') = 'pending_schedule'
      )
    )
  )`;
}

/**
 * Shared SQL predicate for a valid, non-cancelled confirmed Cal.id booking.
 * Approved Option C policy:
 * - No arbitrary 7-day threshold when appointment_start_at is temporarily NULL.
 * - Excludes arbitrary incomplete lead records lacking both cal_booking_uid and booked_at.
 * - Excludes cancelled bookings and webinar bookings (tracked via webinar_registrations).
 */
export function buildActiveCalBookingSql(leadAlias = 'l_b'): string {
  return `(
    ${leadAlias}.booking_status = 'booked'
    AND ${leadAlias}.booking_cancelled_at IS NULL
    AND ${leadAlias}.webinar_id IS NULL
    AND (
      (${leadAlias}.appointment_start_at IS NOT NULL AND ${leadAlias}.appointment_start_at > NOW())
      OR (
        ${leadAlias}.appointment_start_at IS NULL
        AND (
          NULLIF(BTRIM(COALESCE(${leadAlias}.cal_booking_uid, '')), '') IS NOT NULL
          OR NULLIF(BTRIM(COALESCE(${leadAlias}.booked_at, '')), '') IS NOT NULL
        )
      )
    )
  )`;
}

export const NUDGE_WORKFLOWS = [
  'crestline_nudge_01_gentle',
  'crestline_nudge_02_interest',
  'crestline_nudge_03_action',
  'video_dropoff_nudge',
] as const;

export const MORNING_REMINDER_WORKFLOWS = [
  'crestline_reminder_booking',
  'crestline_reminder_event_day',
] as const;

export const ALL_REMINDER_WORKFLOWS = [
  'crestline_reminder_booking',
  'crestline_reminder_event_day',
  'crestline_reminder_final_lead',
  'crestline_reminder_final_dl',
  'session_reminder',
] as const;

export interface NudgeStageDefinition {
  stage: 1 | 2 | 3;
  workflow:
    | 'crestline_nudge_01_gentle'
    | 'crestline_nudge_02_interest'
    | 'crestline_nudge_03_action';
  delayMs: number;
  expiresAfterAnchorMs: number;
}

export const NUDGE_STAGE_DEFS: readonly NudgeStageDefinition[] = [
  {
    stage: 1,
    workflow: 'crestline_nudge_01_gentle',
    delayMs: 30 * 60 * 1000,
    expiresAfterAnchorMs: 24 * ONE_HOUR_MS,
  },
  {
    stage: 2,
    workflow: 'crestline_nudge_02_interest',
    delayMs: 24 * ONE_HOUR_MS,
    expiresAfterAnchorMs: 48 * ONE_HOUR_MS,
  },
  {
    stage: 3,
    workflow: 'crestline_nudge_03_action',
    delayMs: 48 * ONE_HOUR_MS,
    expiresAfterAnchorMs: NUDGE_SEQUENCE_EXPIRY_MS,
  },
] as const;

export interface IstDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
}

const IST_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function getIstDateParts(input: Date | string | number): IstDateParts {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date supplied for IST conversion: ${String(input)}`);
  }
  const parts = IST_PARTS_FORMATTER.formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const year = Number.parseInt(map.get('year') || '0', 10);
  const month = Number.parseInt(map.get('month') || '0', 10);
  const day = Number.parseInt(map.get('day') || '0', 10);
  const hour = Number.parseInt(map.get('hour') || '0', 10);
  const minute = Number.parseInt(map.get('minute') || '0', 10);
  const second = Number.parseInt(map.get('second') || '0', 10);
  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, hour, minute, second, dateKey };
}

export function getIstDateKey(input: Date | string | number): string {
  return getIstDateParts(input).dateKey;
}

export function istDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
  second = 0
): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, 0) - IST_OFFSET_MS);
}

export function addDaysToIstDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number
): { year: number; month: number; day: number; dateKey: string } {
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays, 0, 0, 0, 0));
  const y = utc.getUTCFullYear();
  const m = utc.getUTCMonth() + 1;
  const d = utc.getUTCDate();
  return {
    year: y,
    month: m,
    day: d,
    dateKey: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
  };
}

export function calendarDaysBetweenIst(fromDateKey: string, toDateKey: string): number {
  const [fy, fm, fd] = fromDateKey.split('-').map((v) => Number.parseInt(v, 10));
  const [ty, tm, td] = toDateKey.split('-').map((v) => Number.parseInt(v, 10));
  const fromUtc = Date.UTC(fy, fm - 1, fd, 0, 0, 0, 0);
  const toUtc = Date.UTC(ty, tm - 1, td, 0, 0, 0, 0);
  return Math.round((toUtc - fromUtc) / ONE_DAY_MS);
}

export function formatIstEventDate(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: BUSINESS_TIMEZONE,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

export function formatIstEventTime(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
  const timeStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: BUSINESS_TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(date)
    .toUpperCase();
  return `${timeStr} IST`;
}

export function formatIstEventDateTime(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
  return `${formatIstEventDate(date)}, ${formatIstEventTime(date)}`;
}

export function extractLeadFirstName(fullName: string | null | undefined): string {
  const parts = String(fullName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return parts[0] || 'Prospect';
}

export function buildLeadResumeUrl(
  rawPhone: string,
  refId: string | null | undefined,
  appUrl?: string
): string {
  const phoneKey = normalizePhoneKey(rawPhone);
  const cleanRef = (refId || '').trim() || 'DIRECT';
  if (!phoneKey) {
    const base = (appUrl || process.env.APP_URL || 'https://crestline-webinar-funnel.onrender.com').trim();
    try {
      const parsed = new URL('/', base);
      if (cleanRef !== 'DIRECT') parsed.searchParams.set('ref', cleanRef);
      return parsed.toString();
    } catch {
      return 'https://crestline-webinar-funnel.onrender.com/';
    }
  }
  return buildTrackedFunnelUrl(phoneKey, cleanRef, appUrl);
}

export function sanitizeDlWebinarJoinUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    // Never leak a specific participant's one-time join token to the DL reminder.
    parsed.searchParams.delete('token');
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function evaluateDueNudgeStage(
  anchorMs: number,
  nowMs: number,
  highestStageSent: number
):
  | { kind: 'due'; stageDef: NudgeStageDefinition }
  | { kind: 'expired' }
  | { kind: 'wait' } {
  if (!Number.isFinite(anchorMs) || nowMs < anchorMs) {
    return { kind: 'wait' };
  }
  const elapsed = nowMs - anchorMs;
  if (elapsed >= NUDGE_SEQUENCE_EXPIRY_MS) {
    return { kind: 'expired' };
  }
  for (let i = NUDGE_STAGE_DEFS.length - 1; i >= 0; i -= 1) {
    const def = NUDGE_STAGE_DEFS[i];
    if (elapsed >= def.delayMs && elapsed < def.expiresAfterAnchorMs) {
      if (highestStageSent >= def.stage) {
        return { kind: 'wait' };
      }
      return { kind: 'due', stageDef: def };
    }
  }
  return { kind: 'wait' };
}

export interface PlannedMorningReminder {
  workflow: 'crestline_reminder_booking' | 'crestline_reminder_event_day';
  istDateKey: string;
  scheduledForUtc: Date;
  expiresAtUtc: Date;
}

export interface BookingReminderPlan {
  bookingDateKey: string;
  eventDateKey: string;
  calendarDaysBefore: number;
  morningReminders: PlannedMorningReminder[];
  final60m: {
    scheduledForUtc: Date;
    expiresAtUtc: Date;
  } | null;
}

export function computeBookingReminderPlan(params: {
  bookedAtUtc: Date | string | number;
  eventStartUtc: Date | string | number;
}): BookingReminderPlan {
  const bookedDate = params.bookedAtUtc instanceof Date ? params.bookedAtUtc : new Date(params.bookedAtUtc);
  const eventDate = params.eventStartUtc instanceof Date ? params.eventStartUtc : new Date(params.eventStartUtc);
  const bookedMs = bookedDate.getTime();
  const eventMs = eventDate.getTime();

  if (!Number.isFinite(bookedMs) || !Number.isFinite(eventMs) || eventMs <= bookedMs) {
    return {
      bookingDateKey: Number.isFinite(bookedMs) ? getIstDateKey(bookedMs) : '',
      eventDateKey: Number.isFinite(eventMs) ? getIstDateKey(eventMs) : '',
      calendarDaysBefore: 0,
      morningReminders: [],
      final60m: null,
    };
  }

  const bookingIst = getIstDateParts(bookedMs);
  const eventIst = getIstDateParts(eventMs);
  const calendarDaysBefore = calendarDaysBetweenIst(bookingIst.dateKey, eventIst.dateKey);
  const morningReminders: PlannedMorningReminder[] = [];

  let scheduledOnPrecedingDay = false;

  // Bookings made more than two calendar days before the event:
  // First reminder at 9:00 AM IST on next calendar day, then every alternate calendar day.
  if (calendarDaysBefore > 2) {
    for (let offset = 1; offset < calendarDaysBefore; offset += 2) {
      const targetIst = addDaysToIstDate(bookingIst.year, bookingIst.month, bookingIst.day, offset);
      const scheduledUtc = istDateTimeToUtc(targetIst.year, targetIst.month, targetIst.day, 9, 0, 0);
      const scheduledMs = scheduledUtc.getTime();
      if (scheduledMs <= bookedMs || scheduledMs >= eventMs) {
        continue;
      }
      const expiresMs = Math.min(eventMs, scheduledMs + MORNING_REMINDER_WINDOW_MS);
      morningReminders.push({
        workflow: 'crestline_reminder_booking',
        istDateKey: targetIst.dateKey,
        scheduledForUtc: scheduledUtc,
        expiresAtUtc: new Date(expiresMs),
      });
      if (offset === calendarDaysBefore - 1) {
        scheduledOnPrecedingDay = true;
      }
    }
  }

  // Event-day 9:00 AM IST reminder:
  // - Never send if event has already started or ended at 9 AM IST
  // - Never send if a morning reminder was scheduled on the preceding calendar day
  // - Never send retrospectively if booked after 9 AM IST on the event date
  const eventMorningUtc = istDateTimeToUtc(eventIst.year, eventIst.month, eventIst.day, 9, 0, 0);
  const eventMorningMs = eventMorningUtc.getTime();
  if (
    eventMorningMs < eventMs &&
    bookedMs < eventMorningMs &&
    !scheduledOnPrecedingDay
  ) {
    morningReminders.push({
      workflow: 'crestline_reminder_event_day',
      istDateKey: eventIst.dateKey,
      scheduledForUtc: eventMorningUtc,
      expiresAtUtc: new Date(Math.min(eventMs, eventMorningMs + MORNING_REMINDER_WINDOW_MS)),
    });
  }

  const finalMs = eventMs - ONE_HOUR_MS;
  const final60m = {
    scheduledForUtc: new Date(finalMs),
    expiresAtUtc: new Date(eventMs),
  };

  return {
    bookingDateKey: bookingIst.dateKey,
    eventDateKey: eventIst.dateKey,
    calendarDaysBefore,
    morningReminders,
    final60m,
  };
}

export async function scheduleLeadNudgeSequence(
  lead: {
    id: number;
    name: string;
    phone: string;
    refId?: string | null;
    anchorAt: Date | string;
    whatsappOptIn?: boolean | null;
    whatsappOptOut?: boolean;
    whatsappSuppressed?: boolean;
  },
  options: {
    runner?: QueryRunner;
    appUrl?: string;
    env?: Record<string, string | undefined>;
    lockAlreadyHeld?: boolean;
    useBatchInsert?: boolean;
    withTransaction?: <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T>;
  } = {}
): Promise<number> {
  const runner = options.runner ?? getPool();
  const env = options.env ?? process.env;
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(env);
  if (lead.whatsappOptIn !== true || lead.whatsappOptOut || lead.whatsappSuppressed) {
    return 0;
  }
  const recipientCheck = normalizeWhatsAppRecipient(lead.phone);
  if (!recipientCheck.ok) {
    return 0;
  }

  const anchorDate = lead.anchorAt instanceof Date ? lead.anchorAt : new Date(lead.anchorAt);
  const anchorMs = anchorDate.getTime();
  if (!Number.isFinite(anchorMs)) {
    return 0;
  }

  const firstName = extractLeadFirstName(lead.name);
  const resumeUrl = buildLeadResumeUrl(lead.phone, lead.refId, options.appUrl);
  const activeWrSql = buildActiveWebinarRegistrationSql('wr', 'l_wr');
  const activeCalSqlLb = buildActiveCalBookingSql('l_b');
  const normWrPhoneSql = buildNormalizedPhoneSql('wr.phone');
  const normLbPhoneSql = buildNormalizedPhoneSql('l_b.phone');

  return withPhoneLifecycleLock(
    runner,
    lead.phone,
    async (txRunner, lockedPhoneKey) => {
      const phoneKey = lockedPhoneKey || recipientCheck.recipient.phoneKey;

      // Real PostgreSQL fast path: insert all 3 nudge stages atomically in a single
      // round trip with eligibility & active-booking guards evaluated at the INSERT boundary.
      if (isPgClientLike(txRunner) || options.useBatchInsert === true) {
        const status = whatsappEnabled ? 'pending' : 'blocked_provider_unavailable';
        const provider = whatsappEnabled ? null : 'wanotifier';
        const lastErrorCode = whatsappEnabled ? null : WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE;
        const lastErrorMessage = whatsappEnabled ? null : WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE;

        const batchParams: unknown[] = [
          lead.id,
          phoneKey,
          lead.phone.slice(0, 32),
          lead.name.slice(0, 120),
          status,
          provider,
          lastErrorCode,
          lastErrorMessage,
        ];
        const valueTuples: string[] = [];
        for (const def of NUDGE_STAGE_DEFS) {
          const scheduledIso = new Date(anchorMs + def.delayMs).toISOString();
          const expiresIso = new Date(anchorMs + def.expiresAfterAnchorMs).toISOString();
          const payloadJson = JSON.stringify({
            variables: { firstName, resumeUrl },
            flagSync: {
              table: 'leads' as const,
              id: lead.id,
              column: 'dropoff_nudge_sent' as const,
              nudgeStage: def.stage,
            },
            metadata: {
              stage: def.stage,
              anchorIso: anchorDate.toISOString(),
            },
          });
          const base = batchParams.length;
          batchParams.push(
            `${def.workflow}:lead:${lead.id}`,
            def.workflow,
            payloadJson,
            scheduledIso,
            expiresIso
          );
          valueTuples.push(
            `($${base + 1}::text, $${base + 2}::text, $${base + 3}::jsonb, $${base + 4}::timestamptz, $${base + 5}::timestamptz)`
          );
        }

        const res = await txRunner.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, downline_id, phone_key,
            destination_phone, destination_ref, recipient_name, payload, status, provider, attempts, max_attempts,
            scheduled_for, expires_at, next_attempt_at, last_error_code, last_error_message, updated_at
          )
          SELECT
            v.job_key, 'whatsapp', 'lead', v.workflow, $1::int, NULL, NULL, $2::text,
            $3::text, NULL, $4::text, v.payload, $5::text, $6::text, 0, 5,
            v.scheduled_for, v.expires_at, v.scheduled_for, $7::text, $8::text, NOW()
          FROM (VALUES ${valueTuples.join(', ')}) AS v(job_key, workflow, payload, scheduled_for, expires_at)
          WHERE EXISTS (
            SELECT 1 FROM leads l_own
            WHERE l_own.id = $1::int
              AND l_own.booking_status = 'lead'
              AND l_own.nudge_cancelled_at IS NULL
              AND l_own.booking_cancelled_at IS NULL
              AND l_own.whatsapp_opt_in = TRUE
              AND COALESCE(l_own.whatsapp_opt_out, FALSE) = FALSE
              AND COALESCE(l_own.whatsapp_suppressed, FALSE) = FALSE
          )
          AND NOT EXISTS (
            SELECT 1 FROM webinar_registrations wr
            LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
            WHERE ${normWrPhoneSql} = $2::text
              AND ${activeWrSql}
          )
          AND NOT EXISTS (
            SELECT 1 FROM leads l_b
            WHERE ${normLbPhoneSql} = $2::text
              AND ${activeCalSqlLb}
          )
          ON CONFLICT (job_key) DO NOTHING
          RETURNING id`,
          batchParams
        );
        return res.rowCount ?? res.rows.length;
      }

      // Compatibility path for unit-test mock QueryRunners without pg Pool/Client semantics.
      let scheduledCount = 0;
      for (const def of NUDGE_STAGE_DEFS) {
        const scheduledFor = new Date(anchorMs + def.delayMs);
        const expiresAt = new Date(anchorMs + def.expiresAfterAnchorMs);
        const jobInput = {
          jobKey: `${def.workflow}:lead:${lead.id}`,
          workflow: def.workflow,
          destinationPhone: lead.phone,
          recipientName: lead.name,
          leadId: lead.id,
          scheduledFor,
          expiresAt,
          variables: {
            firstName,
            resumeUrl,
          },
          flagSync: {
            table: 'leads' as const,
            id: lead.id,
            column: 'dropoff_nudge_sent' as const,
            nudgeStage: def.stage,
          },
          metadata: {
            stage: def.stage,
            anchorIso: anchorDate.toISOString(),
          },
        };
        if (whatsappEnabled) {
          const job = await schedulePendingOutboundJob(jobInput, txRunner);
          if (job) scheduledCount += 1;
        } else {
          const job = await recordBlockedOutboundJob(
            {
              ...jobInput,
              channel: 'whatsapp',
              recipientRole: 'lead',
              provider: 'wanotifier',
              reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
              reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
            },
            txRunner
          );
          if (job) scheduledCount += 1;
        }
      }
      return scheduledCount;
    },
    {
      lockAlreadyHeld: options.lockAlreadyHeld,
      withTransaction: options.withTransaction,
    }
  );
}

export async function cancelPendingLeadNudges(
  leadId: number,
  reason: string,
  runner: QueryRunner = getPool(),
  phoneKey?: string | null,
  options: { lockAlreadyHeld?: boolean } = {}
): Promise<number> {
  const execCancel = async (txRunner: QueryRunner, resolvedPhoneKey: string | null): Promise<number> => {
    let cancelled = 0;
    const byLead = await txRunner.query<{ id: number }>(
      `UPDATE whatsapp_outbound_jobs
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, NOW()),
           cancel_reason = COALESCE(cancel_reason, $2),
           locked_at = NULL,
           updated_at = NOW()
       WHERE lead_id = $1
         AND workflow = ANY($3::text[])
         AND status IN ('pending', 'failed_retryable')
       RETURNING id`,
      [leadId, reason.slice(0, 200), [...NUDGE_WORKFLOWS]]
    );
    cancelled += byLead.rowCount ?? byLead.rows.length;

    const effectivePhoneKey = resolvedPhoneKey || phoneKey || null;
    if (effectivePhoneKey) {
      const byPhone = await txRunner.query<{ id: number }>(
        `UPDATE whatsapp_outbound_jobs
         SET status = 'cancelled',
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = COALESCE(cancel_reason, $2),
             locked_at = NULL,
             updated_at = NOW()
         WHERE phone_key = $1
           AND workflow = ANY($3::text[])
           AND status IN ('pending', 'failed_retryable')
         RETURNING id`,
        [effectivePhoneKey, reason.slice(0, 200), [...NUDGE_WORKFLOWS]]
      );
      cancelled += byPhone.rowCount ?? byPhone.rows.length;
    }

    await txRunner.query(
      `UPDATE leads
       SET nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
       WHERE id = $1`,
      [leadId]
    );

    return cancelled;
  };

  if (phoneKey && !options.lockAlreadyHeld && isPgPoolLike(runner)) {
    return withPhoneLifecycleLock(runner, phoneKey, execCancel);
  }
  return execCancel(runner, phoneKey ? normalizePhoneKey(phoneKey) || phoneKey : null);
}

export async function suppressPendingJobsForPhone(
  rawPhone: string,
  reason: string,
  runner: QueryRunner = getPool()
): Promise<number> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) return 0;

  // Strictly suppress Lead/inbound WhatsApp jobs only; NEVER suppress DL Telegram jobs sharing a phone.
  const res = await runner.query<{ id: number }>(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'suppressed',
         cancelled_at = COALESCE(cancelled_at, NOW()),
         cancel_reason = COALESCE(cancel_reason, $2),
         locked_at = NULL,
         updated_at = NOW()
     WHERE phone_key = $1
       AND channel = 'whatsapp'
       AND recipient_role IN ('lead', 'inbound_contact')
       AND status IN ('pending', 'failed_retryable')
     RETURNING id`,
    [phoneKey, reason.slice(0, 200)]
  );
  return res.rowCount ?? res.rows.length;
}

export interface BookingNotificationLead {
  id: number;
  name: string;
  phone: string;
  email?: string | null;
  whatsapp_opt_in?: boolean | null;
  whatsapp_opt_out?: boolean;
  whatsapp_suppressed?: boolean;
}

export interface BookingNotificationDeps {
  runner?: QueryRunner;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  sendTelegramNotification?: (req: TelegramSendRequest) => Promise<import('./whatsapp.ts').WhatsAppSendResult>;
  checkDownlineTelegramEligible?: (
    dl: DownlineRecord,
    runner: QueryRunner
  ) => Promise<{ allowed: boolean; reasonCode: string | null; reasonMessage: string | null }>;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
}

export async function loadActiveDownlineForNotification(
  downlineId: number | null | undefined,
  runner: QueryRunner = getPool()
): Promise<DownlineRecord | null> {
  if (!downlineId || !Number.isInteger(downlineId) || downlineId <= 0) {
    return null;
  }
  const res = await runner.query<DownlineRecord>(
    'SELECT * FROM downlines WHERE id = $1 AND is_active = TRUE LIMIT 1',
    [downlineId]
  );
  return res.rows[0] ?? null;
}

/**
 * Evaluates DL Telegram notification eligibility at planning or dispatch time.
 * Telegram is the EXCLUSIVE DL channel (no WhatsApp fallback, and Lead WhatsApp consent
 * NEVER substitutes for DL Telegram verification/activation).
 *
 * Delegates to `isDownlineTelegramAccountEligible()` which checks active DL,
 * valid Telegram config, global `TELEGRAM_DL_NOTIFICATIONS_ENABLED` kill switch,
 * active securely bound private Telegram account, enabled preference, and no opt-out.
 */
export async function isDownlineTelegramEligible(
  dl: DownlineRecord | null | undefined,
  runner: QueryRunner = getPool(),
  env: Record<string, string | undefined> = process.env
): Promise<{
  allowed: boolean;
  reasonCode: string | null;
  reasonMessage: string | null;
}> {
  const result = await isDownlineTelegramAccountEligible(dl, runner, env);
  return {
    allowed: result.allowed,
    reasonCode: result.reasonCode,
    reasonMessage: result.reasonMessage,
  };
}

export interface BookingDateTimeLabels {
  hasTimestamp: boolean;
  eventDate: string;
  eventTime: string;
  eventDateTime: string;
}

const GENERIC_TIME_LABELS = new Set([
  '',
  'confirmed',
  'upcoming session',
  'to be confirmed',
  'tbd',
  'see details',
  'date to be confirmed',
  'time to be confirmed',
  'date and time to be confirmed',
]);

function isGenericTimeLabel(value: string): boolean {
  return GENERIC_TIME_LABELS.has(value.trim().toLowerCase());
}

/**
 * Resolves separate IST date and time labels for booking notifications.
 * - Uses authoritative `eventStartUtc` formatted separately in IST whenever available.
 * - Never invents a timestamp and never duplicates a single fallback label into both fields.
 */
export function resolveBookingDateTimeLabels(input: {
  eventStartUtc: string | null | undefined;
  fallbackDateLabel?: string | null;
  fallbackTimeLabel?: string | null;
}): BookingDateTimeLabels {
  const rawStart = (input.eventStartUtc || '').trim();
  const hasTimestamp = Boolean(rawStart && Number.isFinite(Date.parse(rawStart)));
  if (hasTimestamp) {
    return {
      hasTimestamp: true,
      eventDate: formatIstEventDate(rawStart),
      eventTime: formatIstEventTime(rawStart),
      eventDateTime: formatIstEventDateTime(rawStart),
    };
  }

  const cleanDate = (input.fallbackDateLabel || '').trim();
  const cleanTime = (input.fallbackTimeLabel || '').trim();
  if (
    cleanDate &&
    cleanTime &&
    !isGenericTimeLabel(cleanDate) &&
    !isGenericTimeLabel(cleanTime) &&
    cleanDate.toLowerCase() !== cleanTime.toLowerCase()
  ) {
    return {
      hasTimestamp: false,
      eventDate: cleanDate,
      eventTime: cleanTime,
      eventDateTime: `${cleanDate}, ${cleanTime}`,
    };
  }

  if (!cleanTime || isGenericTimeLabel(cleanTime)) {
    return {
      hasTimestamp: false,
      eventDate: 'Date to be confirmed',
      eventTime: 'Time to be confirmed',
      eventDateTime: 'Date and time to be confirmed',
    };
  }

  const atMatch = cleanTime.match(/^(.+?)\s+at\s+(.+)$/i);
  if (atMatch) {
    const datePart = atMatch[1].trim();
    const timePart = atMatch[2].trim();
    if (
      datePart &&
      timePart &&
      !isGenericTimeLabel(datePart) &&
      !isGenericTimeLabel(timePart) &&
      datePart.toLowerCase() !== timePart.toLowerCase()
    ) {
      return {
        hasTimestamp: false,
        eventDate: datePart,
        eventTime: timePart,
        eventDateTime: `${datePart}, ${timePart}`,
      };
    }
  }

  const looksLikeTimeOnly =
    /\b(?:am|pm|ist|utc)\b/i.test(cleanTime) || /\b\d{1,2}:\d{2}\b/.test(cleanTime);
  if (looksLikeTimeOnly) {
    return {
      hasTimestamp: false,
      eventDate: 'Date to be confirmed',
      eventTime: cleanTime,
      eventDateTime: cleanTime,
    };
  }

  return {
    hasTimestamp: false,
    eventDate: cleanTime,
    eventTime: 'Time to be confirmed',
    eventDateTime: cleanTime,
  };
}

export interface PersistedDownlineLeadAlertInput {
  leadId: number;
  leadName: string;
  age: number;
  location: string;
  downline: DownlineRecord;
}

/**
 * Durably creates (or records blocked_provider_unavailable for) a DL Telegram
 * `downline_lead_alert` job strictly within the caller's database transaction client.
 * Performs ZERO external HTTP calls; throws on DB failure so the caller rolls back.
 */
export async function persistDownlineLeadAlertJob(
  input: PersistedDownlineLeadAlertInput,
  txRunner: QueryRunner,
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getEnv?: () => Record<string, string | undefined>;
  } = {}
): Promise<WhatsAppOutboundJobRow | null> {
  if (!input.downline?.is_active) {
    return null;
  }
  const dlJobInput = {
    jobKey: `downline_lead_alert:lead:${input.leadId}`,
    channel: 'telegram' as const,
    recipientRole: 'downline' as const,
    workflow: 'downline_lead_alert' as const,
    destinationPhone: '',
    recipientName: input.downline.member_name,
    leadId: input.leadId,
    downlineId: input.downline.id,
    variables: {
      leadName: input.leadName,
      age: input.age,
      location: input.location,
    },
    metadata: {
      downlineId: input.downline.id,
      requiresLead: true,
    },
  };

  const env = (options.getEnv ?? (() => process.env))();
  const checkDlTelegram =
    options.checkDownlineTelegramEligible ??
    ((dl, r) => isDownlineTelegramEligible(dl, r, env));
  const dlEligibility = await checkDlTelegram(input.downline, txRunner);

  if (!dlEligibility.allowed) {
    if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
      const blockedJob = await recordBlockedOutboundJob(
        {
          ...dlJobInput,
          reasonCode: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
          reasonMessage:
            dlEligibility.reasonMessage ||
            'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
        },
        txRunner
      );
      console.info(
        `[LeadCapture] Responsible DL id=${input.downline.id} (${input.downline.sponsor_code}) blocked (${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}); no WhatsApp fallback.`
      );
      return blockedJob;
    }
    return null;
  }

  return schedulePendingOutboundJob(dlJobInput, txRunner);
}

/**
 * Shared live eligibility validator for transactional notification jobs
 * (`downline_lead_alert`, `crestline_booking_confirmation_lead`,
 * `crestline_booking_confirmation_dl`), used by BOTH immediate post-commit
 * dispatch and cron recovery so eligibility, consent, STOP, erasure, and
 * DL Telegram identity rules cannot diverge.
 */
export async function validateTransactionalJobEligibility(
  candidate: WhatsAppOutboundJobRow,
  runner: QueryRunner,
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    whatsappEnabled?: boolean;
    nowMs?: number;
  } = {}
): Promise<PreClaimJobDecision> {
  const checkDlTelegram = options.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
  const whatsappEnabled = options.whatsappEnabled ?? true;
  const nowMs = options.nowMs ?? Date.now();
  const payloadMeta = parseJobPayload(candidate.payload).metadata || {};
  const isWebinarConfirmation =
    payloadMeta.bookingType === 'webinar_gg' ||
    Boolean(candidate.webinar_registration_id);
  const metaEventStartMs =
    typeof payloadMeta.eventStartUtc === 'string'
      ? Date.parse(payloadMeta.eventStartUtc)
      : NaN;

  if (candidate.workflow === 'downline_lead_alert') {
    if (!candidate.downline_id) {
      return { action: 'cancel', reason: 'missing_downline_id', status: 'cancelled' };
    }
    const dl = await loadActiveDownlineForNotification(candidate.downline_id, runner);
    if (!dl) {
      return { action: 'cancel', reason: 'downline_inactive_or_missing', status: 'cancelled' };
    }
    const dlEligibility = await checkDlTelegram(dl, runner);
    if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        return {
          action: 'block_unavailable',
          reason: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
          message:
            dlEligibility.reasonMessage ||
            'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          provider: 'telegram',
        };
      }
      return {
        action: 'cancel',
        reason: dlEligibility.reasonCode || 'downline_telegram_not_eligible',
        status: 'suppressed',
      };
    }
    const jobKeySuggestsLead = candidate.job_key.startsWith('downline_lead_alert:lead:');
    if (jobKeySuggestsLead && (candidate.lead_id === null || candidate.lead_id === undefined)) {
      return { action: 'cancel', reason: 'lead_missing_or_erased', status: 'cancelled' };
    }
    return { action: 'dispatch' };
  }

  if (
    candidate.workflow === 'conversion_sponsor_discussion_dl' ||
    candidate.workflow === 'conversion_ready_to_join_dl'
  ) {
    if (!candidate.downline_id) {
      return { action: 'cancel', reason: 'missing_downline_id', status: 'cancelled' };
    }
    const dl = await loadActiveDownlineForNotification(candidate.downline_id, runner);
    if (!dl) {
      return { action: 'cancel', reason: 'downline_inactive_or_missing', status: 'cancelled' };
    }
    const dlEligibility = await checkDlTelegram(dl, runner);
    if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        return {
          action: 'block_unavailable',
          reason: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
          message:
            dlEligibility.reasonMessage ||
            'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          provider: 'telegram',
        };
      }
      return {
        action: 'cancel',
        reason: dlEligibility.reasonCode || 'downline_telegram_not_eligible',
        status: 'suppressed',
      };
    }
    return { action: 'dispatch' };
  }

  if (candidate.workflow === 'crestline_booking_confirmation_dl') {
    if (!candidate.downline_id) {
      return { action: 'cancel', reason: 'missing_downline_id', status: 'cancelled' };
    }
    const dl = await loadActiveDownlineForNotification(candidate.downline_id, runner);
    if (!dl) {
      return { action: 'cancel', reason: 'downline_inactive_or_missing', status: 'cancelled' };
    }
    const dlEligibility = await checkDlTelegram(dl, runner);
    if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        return {
          action: 'block_unavailable',
          reason: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
          message:
            dlEligibility.reasonMessage ||
            'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          provider: 'telegram',
        };
      }
      return {
        action: 'cancel',
        reason: dlEligibility.reasonCode || 'downline_telegram_not_eligible',
        status: 'suppressed',
      };
    }
    if (
      isWebinarConfirmation &&
      Number.isFinite(metaEventStartMs) &&
      metaEventStartMs <= nowMs
    ) {
      return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
    }
    if (candidate.webinar_registration_id) {
      const regRes = await runner.query<{ status: string; cancelled_at: string | Date | null }>(
        `SELECT COALESCE(status, 'confirmed') AS status, cancelled_at
         FROM webinar_registrations WHERE id = $1 LIMIT 1`,
        [candidate.webinar_registration_id]
      );
      const reg = regRes.rows[0];
      if (!reg || reg.status === 'cancelled' || reg.cancelled_at) {
        return { action: 'cancel', reason: 'webinar_registration_cancelled', status: 'cancelled' };
      }
      if (!Number.isFinite(metaEventStartMs)) {
        const startRes = await runner.query<{ webinar_start_utc: string | Date | null }>(
          'SELECT webinar_start_utc FROM webinar_registrations WHERE id = $1 LIMIT 1',
          [candidate.webinar_registration_id]
        );
        const startRaw = startRes.rows[0]?.webinar_start_utc;
        const startMs = startRaw ? new Date(startRaw).getTime() : NaN;
        if (Number.isFinite(startMs) && startMs <= nowMs) {
          return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
        }
      }
    }
    const jobKeySuggestsLead = /:lead:\d+/.test(candidate.job_key);
    if (jobKeySuggestsLead && (candidate.lead_id === null || candidate.lead_id === undefined)) {
      return { action: 'cancel', reason: 'lead_missing_or_erased', status: 'cancelled' };
    }
    if (candidate.lead_id) {
      const leadRes = await runner.query<{
        booking_status: string;
        booking_cancelled_at: string | Date | null;
      }>(
        'SELECT booking_status, booking_cancelled_at FROM leads WHERE id = $1 LIMIT 1',
        [candidate.lead_id]
      );
      const lead = leadRes.rows[0];
      if (!lead || lead.booking_cancelled_at || lead.booking_status === 'lead') {
        return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
      }
    }
    return { action: 'dispatch' };
  }

  if (candidate.workflow === 'crestline_booking_confirmation_lead') {
    if (candidate.lead_id === null || candidate.lead_id === undefined) {
      return { action: 'cancel', reason: 'lead_missing_or_erased', status: 'cancelled' };
    }
    if (
      isWebinarConfirmation &&
      Number.isFinite(metaEventStartMs) &&
      metaEventStartMs <= nowMs
    ) {
      return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
    }
    if (candidate.webinar_registration_id) {
      const regRes = await runner.query<{ status: string; cancelled_at: string | Date | null }>(
        `SELECT COALESCE(status, 'confirmed') AS status, cancelled_at
         FROM webinar_registrations WHERE id = $1 LIMIT 1`,
        [candidate.webinar_registration_id]
      );
      const reg = regRes.rows[0];
      if (!reg || reg.status === 'cancelled' || reg.cancelled_at) {
        return { action: 'cancel', reason: 'webinar_registration_cancelled', status: 'cancelled' };
      }
      if (!Number.isFinite(metaEventStartMs)) {
        const startRes = await runner.query<{ webinar_start_utc: string | Date | null }>(
          'SELECT webinar_start_utc FROM webinar_registrations WHERE id = $1 LIMIT 1',
          [candidate.webinar_registration_id]
        );
        const startRaw = startRes.rows[0]?.webinar_start_utc;
        const startMs = startRaw ? new Date(startRaw).getTime() : NaN;
        if (Number.isFinite(startMs) && startMs <= nowMs) {
          return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
        }
      }
    }
    const leadRes = await runner.query<{
      booking_status: string;
      booking_cancelled_at: string | Date | null;
      whatsapp_opt_in: boolean | null;
      whatsapp_opt_out: boolean;
      whatsapp_suppressed: boolean;
      has_wa_opt_out?: boolean;
      has_wa_consent_block?: boolean;
    }>(
      `SELECT l.booking_status,
              l.booking_cancelled_at,
              l.whatsapp_opt_in,
              COALESCE(l.whatsapp_opt_out, FALSE) AS whatsapp_opt_out,
              COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed,
              EXISTS (
                SELECT 1 FROM whatsapp_opt_outs wo
                WHERE wo.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
                  AND wo.is_opted_out = TRUE
              ) AS has_wa_opt_out,
              EXISTS (
                SELECT 1 FROM whatsapp_consents wc
                WHERE wc.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
                  AND (wc.suppressed = TRUE OR wc.opt_in_status = FALSE)
              ) AS has_wa_consent_block
       FROM leads l
       WHERE l.id = $1
       LIMIT 1`,
      [candidate.lead_id]
    );
    const lead = leadRes.rows[0];
    if (!lead) {
      return { action: 'cancel', reason: 'lead_missing_or_erased', status: 'cancelled' };
    }
    if (lead.booking_cancelled_at || lead.booking_status === 'lead') {
      return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
    }
    if (
      lead.whatsapp_opt_out === true ||
      lead.whatsapp_suppressed === true ||
      lead.whatsapp_opt_in !== true ||
      lead.has_wa_opt_out === true ||
      lead.has_wa_consent_block === true
    ) {
      return { action: 'cancel', reason: 'lead_opted_out_or_no_consent', status: 'suppressed' };
    }
    if (!whatsappEnabled) {
      return {
        action: 'block_unavailable',
        reason: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
        message: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        provider: 'wanotifier',
      };
    }
    return { action: 'dispatch' };
  }

  return { action: 'dispatch' };
}

/**
 * Derives a safe, token-free display label for a Cal.id meeting location/platform.
 * Never exposes query strings, paths, fragments, or private meeting tokens.
 * Never classifies Google Maps as an online video meeting platform, and never
 * treats the Cal.id booking page as meeting venue directions.
 */
export function deriveCalIdMeetingPlatform(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return 'To be confirmed';
  if (isGoogleMapsDirectionsUrl(trimmed)) {
    return 'In-person (Google Maps directions)';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'To be confirmed';
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'meet.google.com') return 'Google Meet';
    if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'Zoom';
    if (host === 'teams.microsoft.com' || host.endsWith('.teams.microsoft.com') || host === 'teams.live.com') {
      return 'Microsoft Teams';
    }
    if (host === 'cal.id' || host.endsWith('.cal.id') || host === 'cal.com' || host.endsWith('.cal.com')) {
      return 'Cal.id Booking Link (Not Directions)';
    }
    return host ? `Online Video (${host})` : 'To be confirmed';
  } catch {
    return 'To be confirmed';
  }
}

export interface PostBookingNotificationInput {
  bookingType: 'cal_id' | 'webinar_gg';
  lead: BookingNotificationLead;
  downlineId: number | null;
  eventName: string;
  eventStartUtc: string | null;
  fallbackDateLabel?: string;
  fallbackTimeLabel?: string;
  leadJoinUrl: string;
  dlJoinUrl?: string;
  /** Optional effective Cal.id URL override (e.g., from app_meta) validated with physical config. */
  calIdUrl?: string;
  meetingPlatform?: string;
  bookingRef: string;
  bookingKeySuffix: string;
  webinarRegistrationId?: number | null;
  webinarId?: string | null;
  isReschedule?: boolean;
}

export interface PersistedPostBookingJobs {
  nudgesCancelled: number;
  leadConfirmJob: WhatsAppOutboundJobRow | null;
  dlConfirmJob: WhatsAppOutboundJobRow | null;
  proprietorConfirmJob?: WhatsAppOutboundJobRow | null;
  remindersScheduled: number;
}

/**
 * Pure transactional outbox helper for booking notifications.
 * - Cancels pending nudges, persists `crestline_booking_confirmation_lead`,
 *   persists `crestline_booking_confirmation_dl`, and schedules booking reminders
 *   using the caller's existing database transaction client (`txRunner`).
 * - Performs ZERO external HTTP requests inside the transaction.
 * - Throws on database insertion failure so the caller's transaction rolls back
 *   rather than silently committing a booking without its required durable jobs.
 */
export async function prepareAndPersistPostBookingJobs(
  input: PostBookingNotificationInput,
  txRunner: QueryRunner,
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
    lockAlreadyHeld?: boolean;
  } = {}
): Promise<PersistedPostBookingJobs> {
  const getEnv = options.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  const nowMs = options.getNowMs ? options.getNowMs() : Date.now();
  const bookedAtIso = new Date(nowMs).toISOString();

  const leadPhoneCheck = normalizeWhatsAppRecipient(input.lead.phone);
  const leadPhoneKey = leadPhoneCheck.ok ? leadPhoneCheck.recipient.phoneKey : null;

  // 1. Cancel any pending nudges for this lead (and phone) inside the transaction
  const nudgesCancelled = await cancelPendingLeadNudges(
    input.lead.id,
    'booking_confirmed',
    txRunner,
    leadPhoneKey,
    { lockAlreadyHeld: options.lockAlreadyHeld ?? true }
  );

  const env = getEnv();
  const isCalId = input.bookingType === 'cal_id';
  const physicalConfig = isCalId
    ? resolvePhysicalMeetingConfig(env, { calIdUrl: input.calIdUrl })
    : null;
  if (isCalId && physicalConfig && !physicalConfig.valid) {
    console.error(
      `[BookingConfirmation] ${INVALID_PHYSICAL_MEETING_CONFIG_CODE} for lead=${input.lead.id} (${input.bookingKeySuffix}): ${physicalConfig.errors.join(' | ')}`
    );
  }

  const { hasTimestamp, eventDate, eventTime, eventDateTime } = resolveBookingDateTimeLabels({
    eventStartUtc: input.eventStartUtc,
    fallbackDateLabel: input.fallbackDateLabel,
    fallbackTimeLabel: input.fallbackTimeLabel,
  });
  const effectiveEventName = isCalId
    ? resolvePhysicalEventDisplayName(input.eventName)
    : input.eventName;
  const venueOrMode = isCalId
    ? physicalConfig && physicalConfig.valid
      ? physicalConfig.venueOrMode
      : ''
    : 'Live Online Webinar (Webinar.gg)';
  const effectiveLeadJoinUrl = isCalId
    ? physicalConfig && physicalConfig.valid
      ? physicalConfig.mapsDirectionsUrl
      : ''
    : input.leadJoinUrl;
  const effectiveDlJoinUrl = isCalId
    ? physicalConfig && physicalConfig.valid
      ? physicalConfig.mapsDirectionsUrl
      : ''
    : input.dlJoinUrl || input.leadJoinUrl;

  let leadConfirmJob: WhatsAppOutboundJobRow | null = null;
  let dlConfirmJob: WhatsAppOutboundJobRow | null = null;
  let proprietorConfirmJob: WhatsAppOutboundJobRow | null = null;

  const webinarConfirmationExpiresAt =
    !isCalId && hasTimestamp ? new Date(input.eventStartUtc!) : null;
  const webinarEventStartMeta =
    !isCalId && hasTimestamp ? new Date(input.eventStartUtc!).toISOString() : undefined;

  // 2. Durably persist Lead booking confirmation (independent Lead consent & phone validation)
  if (!leadPhoneCheck.ok) {
    console.warn(
      `[BookingConfirmation] Invalid Lead WhatsApp number for lead=${input.lead.id} (${input.bookingKeySuffix}); skipping confirmation.`
    );
  } else if (
    input.lead.whatsapp_opt_in === true &&
    !input.lead.whatsapp_opt_out &&
    !input.lead.whatsapp_suppressed
  ) {
    const leadConfirmInput = {
      jobKey: `crestline_booking_confirmation_lead:lead:${input.lead.id}:${input.bookingKeySuffix}`,
      workflow: 'crestline_booking_confirmation_lead' as const,
      destinationPhone: input.lead.phone,
      recipientName: input.lead.name,
      leadId: input.lead.id,
      webinarRegistrationId: input.webinarRegistrationId ?? null,
      expiresAt: webinarConfirmationExpiresAt,
      variables: {
        leadName: input.lead.name,
        eventDate,
        eventTime,
        venueOrMode: venueOrMode || 'Invalid physical meeting configuration',
        joinUrl: effectiveLeadJoinUrl || 'Invalid physical meeting configuration',
      },
      metadata: {
        bookingType: input.bookingType,
        bookingRef: input.bookingRef,
        ...(webinarEventStartMeta ? { eventStartUtc: webinarEventStartMeta } : {}),
        ...(isCalId ? { meetingFormat: physicalConfig?.formatLabel || 'In-person' } : {}),
      },
    };
    if (isCalId && physicalConfig && !physicalConfig.valid) {
      leadConfirmJob = await recordBlockedOutboundJob(
        {
          ...leadConfirmInput,
          channel: 'whatsapp',
          recipientRole: 'lead',
          provider: 'wanotifier',
          reasonCode: INVALID_PHYSICAL_MEETING_CONFIG_CODE,
          reasonMessage: `Physical meeting configuration is invalid; notification blocked to prevent misleading details (${physicalConfig.errors.join('; ')}).`,
        },
        txRunner
      );
    } else if (!whatsappEnabled) {
      leadConfirmJob = await recordBlockedOutboundJob(
        {
          ...leadConfirmInput,
          channel: 'whatsapp',
          recipientRole: 'lead',
          provider: 'wanotifier',
          reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
          reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        },
        txRunner
      );
      console.info(
        `[BookingConfirmation] Lead WhatsApp confirmation blocked for lead=${input.lead.id} (${WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE}).`
      );
    } else {
      leadConfirmJob = await schedulePendingOutboundJob(leadConfirmInput, txRunner);
    }
  }

  // 3. Durably persist Telegram booking confirmation(s) (EXCLUSIVE Telegram channel)
  // For Cal.id 1-on-1 appointments, notify BOTH the assigned sponsor and the configured
  // proprietor (PROPRIETOR_DOWNLINE_ID) with identical content, deduplicated when they
  // are the same downline record. Webinar bookings keep single-sponsor behavior unchanged.
  const dl = await loadActiveDownlineForNotification(input.downlineId, txRunner);
  const checkDlTelegram =
    options.checkDownlineTelegramEligible ??
    ((d, r) => isDownlineTelegramEligible(d, r, getEnv()));
  const cleanEmail = (input.lead.email || '').trim();
  const participantEmail =
    cleanEmail && !cleanEmail.endsWith('@crestline-lead.local') ? cleanEmail : 'Not provided';

  const persistTelegramBookingJob = async (
    targetDl: DownlineRecord,
    recipientKind: 'sponsor' | 'proprietor',
    sharedVariables: {
      participantName: string;
      participantMobile: string;
      participantEmail: string;
      eventName: string;
      eventDateTime: string;
      bookingRef: string;
      bookingType?: 'cal_id' | 'webinar_gg';
      sponsorName?: string;
      eventDate?: string;
      eventTime?: string;
      meetingPlatform?: string;
      meetingFormat?: string;
      venueAddress?: string;
      directionsUrl?: string;
    }
  ): Promise<WhatsAppOutboundJobRow | null> => {
    const dlJobInput = {
      jobKey: `crestline_booking_confirmation_dl:dl:${targetDl.id}:lead:${input.lead.id}:${input.bookingKeySuffix}`,
      channel: 'telegram' as const,
      recipientRole: 'downline' as const,
      workflow: 'crestline_booking_confirmation_dl' as const,
      destinationPhone: '',
      recipientName: targetDl.member_name || targetDl.sponsor_code || 'Partner',
      leadId: input.lead.id,
      webinarRegistrationId: input.webinarRegistrationId ?? null,
      downlineId: targetDl.id,
      expiresAt: webinarConfirmationExpiresAt,
      variables: sharedVariables,
      metadata: {
        bookingType: input.bookingType,
        bookingRef: input.bookingRef,
        ...(webinarEventStartMeta ? { eventStartUtc: webinarEventStartMeta } : {}),
        downlineId: targetDl.id,
        recipientKind,
      },
    };
    if (isCalId && physicalConfig && !physicalConfig.valid) {
      return recordBlockedOutboundJob(
        {
          ...dlJobInput,
          reasonCode: INVALID_PHYSICAL_MEETING_CONFIG_CODE,
          reasonMessage: `Physical meeting configuration is invalid; notification blocked to prevent misleading details (${physicalConfig.errors.join('; ')}).`,
        },
        txRunner
      );
    }
    const dlEligibility = await checkDlTelegram(targetDl, txRunner);
    if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        const blocked = await recordBlockedOutboundJob(
          {
            ...dlJobInput,
            reasonCode: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
            reasonMessage:
              dlEligibility.reasonMessage ||
              'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          },
          txRunner
        );
        console.info(
          `[BookingConfirmation] ${recipientKind === 'proprietor' ? 'Proprietor' : 'Responsible DL'} id=${targetDl.id} (${targetDl.sponsor_code}) skipped (${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}); no WhatsApp fallback.`
        );
        return blocked;
      }
      console.info(
        `[BookingConfirmation] ${recipientKind === 'proprietor' ? 'Proprietor' : 'Responsible DL'} id=${targetDl.id} (${targetDl.sponsor_code}) skipped (${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}); no WhatsApp fallback.`
      );
      return null;
    }
    return schedulePendingOutboundJob(dlJobInput, txRunner);
  };

  let proprietorDl: DownlineRecord | null = null;
  if (input.bookingType === 'cal_id') {
    const propCfg = parseProprietorDownlineId(getEnv());
    if (propCfg.error) {
      console.warn(`[BookingConfirmation] ${propCfg.error}`);
    } else if (!propCfg.configured) {
      console.info(
        `[BookingConfirmation] PROPRIETOR_DOWNLINE_ID is not configured; skipping separate proprietor Telegram notification for lead=${input.lead.id} (${input.bookingKeySuffix}).`
      );
    } else if (propCfg.downlineId !== null) {
      if (dl && dl.id === propCfg.downlineId) {
        proprietorDl = dl;
      } else {
        proprietorDl = await loadActiveDownlineForNotification(propCfg.downlineId, txRunner);
        if (!proprietorDl) {
          console.warn(
            `[BookingConfirmation] Configured PROPRIETOR_DOWNLINE_ID=${propCfg.downlineId} was not found or is inactive; skipping proprietor notification safely.`
          );
        }
      }
    }
  }

  const sponsorName =
    dl ? dl.member_name?.trim() || dl.sponsor_code?.trim() || 'Assigned Partner' : 'Unassigned';
  const meetingPlatform = isCalId
    ? physicalConfig?.formatLabel || 'In-person'
    : input.meetingPlatform !== undefined
      ? (input.meetingPlatform.trim() || 'To be confirmed')
      : deriveCalIdMeetingPlatform(effectiveDlJoinUrl);

  const sharedDlVariables = {
    participantName: input.lead.name,
    participantMobile: leadPhoneCheck.ok ? leadPhoneCheck.recipient.e164 : input.lead.phone,
    participantEmail,
    eventName: effectiveEventName,
    eventDateTime,
    bookingRef: input.bookingRef,
    ...(isCalId
      ? {
          bookingType: 'cal_id' as const,
          sponsorName,
          eventDate,
          eventTime,
          meetingPlatform,
          meetingFormat: physicalConfig?.formatLabel || 'In-person',
          venueAddress: physicalConfig && physicalConfig.valid ? physicalConfig.venueAddress : '',
          directionsUrl:
            physicalConfig && physicalConfig.valid ? physicalConfig.mapsDirectionsUrl : '',
        }
      : {}),
  };

  if (!dl) {
    console.warn(
      `[BookingConfirmation] No active responsible DL resolved for lead=${input.lead.id} (downlineId=${input.downlineId ?? 'none'}, ${input.bookingKeySuffix}); skipping DL confirmation safely.`
    );
  } else {
    dlConfirmJob = await persistTelegramBookingJob(dl, 'sponsor', sharedDlVariables);
  }

  if (input.bookingType === 'cal_id' && proprietorDl && (!dl || proprietorDl.id !== dl.id)) {
    proprietorConfirmJob = await persistTelegramBookingJob(
      proprietorDl,
      'proprietor',
      sharedDlVariables
    );
  }

  // 4. Schedule next-day, alternate-day, event-day morning, and final 60-min reminders
  let remindersScheduled = 0;
  if (hasTimestamp && (!isCalId || physicalConfig?.valid)) {
    remindersScheduled = await scheduleBookingReminders(
      {
        bookingType: input.bookingType,
        lead: input.lead,
        downline: dl,
        eventStartUtc: input.eventStartUtc!,
        bookedAtUtc: bookedAtIso,
        leadJoinUrl: effectiveLeadJoinUrl,
        dlJoinUrl: effectiveDlJoinUrl,
        calIdUrl: input.calIdUrl,
        webinarRegistrationId: input.webinarRegistrationId ?? null,
        webinarId: input.webinarId ?? null,
      },
      txRunner,
      {
        checkDownlineTelegramEligible: options.checkDownlineTelegramEligible,
        getEnv,
      }
    );
  }

  return {
    nudgesCancelled,
    leadConfirmJob,
    dlConfirmJob,
    proprietorConfirmJob,
    remindersScheduled,
  };
}

/**
 * Attempts immediate post-commit dispatch for already-persisted booking
 * confirmation jobs using their DB job IDs and atomic claiming.
 * Revalidates live eligibility and kill switches before claiming.
 * Dispatches each recipient independently so failure for one does not block another.
 * Never creates duplicate jobs.
 */
export async function dispatchPersistedPostBookingJobs(
  persisted: PersistedPostBookingJobs,
  deps: BookingNotificationDeps & { skipEligibilityRevalidation?: boolean } = {}
): Promise<{
  leadConfirmed: boolean;
  dlConfirmed: boolean;
  proprietorConfirmed?: boolean;
}> {
  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const env = getEnv();
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(env);
  const checkDlTelegram =
    deps.checkDownlineTelegramEligible ??
    ((d, r) => isDownlineTelegramEligible(d, r, getEnv()));

  const beforeClaimCheck = deps.skipEligibilityRevalidation
    ? undefined
    : (job: WhatsAppOutboundJobRow, r: QueryRunner) =>
        validateTransactionalJobEligibility(job, r, {
          checkDownlineTelegramEligible: checkDlTelegram,
          whatsappEnabled,
          nowMs: deps.getNowMs ? deps.getNowMs() : Date.now(),
        });

  let leadConfirmed = false;
  if (persisted.leadConfirmJob && persisted.leadConfirmJob.status === 'pending') {
    const out = await dispatchPersistedOutboundJobById(persisted.leadConfirmJob.id, {
      runner,
      sendWhatsAppNotification: deps.sendWhatsAppNotification,
      getNowMs: deps.getNowMs,
      getEnv,
      beforeClaimCheck,
    });
    leadConfirmed = out.finalStatus === 'accepted';
  }

  let dlConfirmed = false;
  if (persisted.dlConfirmJob && persisted.dlConfirmJob.status === 'pending') {
    try {
      const out = await dispatchPersistedOutboundJobById(persisted.dlConfirmJob.id, {
        runner,
        sendTelegramNotification: deps.sendTelegramNotification,
        getNowMs: deps.getNowMs,
        getEnv,
        beforeClaimCheck,
      });
      dlConfirmed = out.finalStatus === 'accepted';
    } catch (err) {
      console.warn(
        `[BookingConfirmation] Sponsor Telegram dispatch threw for job=${persisted.dlConfirmJob.id} (retained in outbox):`,
        (err as Error).message
      );
    }
  }

  let proprietorConfirmed = false;
  if (
    persisted.proprietorConfirmJob &&
    persisted.proprietorConfirmJob.status === 'pending' &&
    persisted.proprietorConfirmJob.id !== persisted.dlConfirmJob?.id
  ) {
    try {
      const out = await dispatchPersistedOutboundJobById(persisted.proprietorConfirmJob.id, {
        runner,
        sendTelegramNotification: deps.sendTelegramNotification,
        getNowMs: deps.getNowMs,
        getEnv,
        beforeClaimCheck,
      });
      proprietorConfirmed = out.finalStatus === 'accepted';
    } catch (err) {
      console.warn(
        `[BookingConfirmation] Proprietor Telegram dispatch threw for job=${persisted.proprietorConfirmJob.id} (retained in outbox):`,
        (err as Error).message
      );
    }
  }

  return { leadConfirmed, dlConfirmed, proprietorConfirmed };
}

export async function handlePostBookingNotifications(
  input: PostBookingNotificationInput,
  deps: BookingNotificationDeps & { skipEligibilityRevalidation?: boolean } = {}
): Promise<{
  nudgesCancelled: number;
  leadConfirmed: boolean;
  dlConfirmed: boolean;
  proprietorConfirmed?: boolean;
  remindersScheduled: number;
}> {
  const runner = deps.runner ?? getPool();
  const persisted = await prepareAndPersistPostBookingJobs(input, runner, {
    checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
    getNowMs: deps.getNowMs,
    getEnv: deps.getEnv,
    lockAlreadyHeld: true,
  });

  const dispatched = await dispatchPersistedPostBookingJobs(persisted, {
    ...deps,
    runner,
  });

  return {
    nudgesCancelled: persisted.nudgesCancelled,
    leadConfirmed: dispatched.leadConfirmed,
    dlConfirmed: dispatched.dlConfirmed,
    proprietorConfirmed: dispatched.proprietorConfirmed,
    remindersScheduled: persisted.remindersScheduled,
  };
}

export async function scheduleBookingReminders(
  input: {
    bookingType: 'cal_id' | 'webinar_gg';
    lead: BookingNotificationLead;
    downline: DownlineRecord | null;
    eventStartUtc: string | Date;
    bookedAtUtc: string | Date;
    leadJoinUrl: string;
    dlJoinUrl?: string;
    calIdUrl?: string;
    webinarRegistrationId?: number | null;
    webinarId?: string | null;
  },
  runner: QueryRunner = getPool(),
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getEnv?: () => Record<string, string | undefined>;
  } = {}
): Promise<number> {
  const env = (options.getEnv ?? (() => process.env))();
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(env);
  const isCalId = input.bookingType === 'cal_id';
  const physicalConfig = isCalId
    ? resolvePhysicalMeetingConfig(env, { calIdUrl: input.calIdUrl })
    : null;
  if (isCalId && physicalConfig && !physicalConfig.valid) {
    console.error(
      `[ReminderSchedule] ${INVALID_PHYSICAL_MEETING_CONFIG_CODE} for lead=${input.lead.id}; skipping physical meeting reminder scheduling: ${physicalConfig.errors.join(' | ')}`
    );
    return 0;
  }
  const effectiveLeadJoinUrl = isCalId && physicalConfig ? physicalConfig.mapsDirectionsUrl : input.leadJoinUrl;
  const effectiveDlJoinUrl = isCalId && physicalConfig
    ? physicalConfig.mapsDirectionsUrl
    : input.dlJoinUrl || input.leadJoinUrl;

  const eventIso =
    input.eventStartUtc instanceof Date
      ? input.eventStartUtc.toISOString()
      : new Date(input.eventStartUtc).toISOString();
  const startEpochSec = Math.floor(Date.parse(eventIso) / 1000);
  if (!Number.isFinite(startEpochSec) || startEpochSec <= 0) {
    return 0;
  }

  const plan = computeBookingReminderPlan({
    bookedAtUtc: input.bookedAtUtc,
    eventStartUtc: eventIso,
  });

  const eventDate = formatIstEventDate(eventIso);
  const eventTime = formatIstEventTime(eventIso);
  const scopePrefix =
    isCalId
      ? `lead:${input.lead.id}:cal:${startEpochSec}`
      : `webinar:${input.webinarRegistrationId ?? input.lead.id}:${input.webinarId || 'occ'}:${startEpochSec}`;

  let scheduled = 0;
  const leadPhoneCheck = normalizeWhatsAppRecipient(input.lead.phone);
  const canScheduleLead =
    leadPhoneCheck.ok &&
    input.lead.whatsapp_opt_in === true &&
    !input.lead.whatsapp_opt_out &&
    !input.lead.whatsapp_suppressed;

  if (canScheduleLead) {
    for (const rem of plan.morningReminders) {
      const targetTable: 'leads' | 'webinar_registrations' =
        input.bookingType === 'webinar_gg' && input.webinarRegistrationId
          ? 'webinar_registrations'
          : 'leads';
      const targetId =
        targetTable === 'webinar_registrations' ? input.webinarRegistrationId! : input.lead.id;
      const morningInput = {
        jobKey: `${rem.workflow}:${scopePrefix}:${rem.istDateKey}`,
        workflow: rem.workflow,
        destinationPhone: input.lead.phone,
        recipientName: input.lead.name,
        leadId: input.lead.id,
        webinarRegistrationId: input.webinarRegistrationId ?? null,
        scheduledFor: rem.scheduledForUtc,
        expiresAt: rem.expiresAtUtc,
        sentIstDate: rem.istDateKey,
        variables: {
          leadName: input.lead.name,
          eventDate,
          eventTime,
          joinUrl: effectiveLeadJoinUrl,
        },
        flagSync: {
          table: targetTable,
          id: targetId,
          column: 'reminder_24h_sent' as const,
          morningIstDate: rem.istDateKey,
        },
        metadata: {
          bookingType: input.bookingType,
          webinarId: input.webinarId ?? null,
          eventStartUtc: eventIso,
          istDateKey: rem.istDateKey,
          ...(isCalId ? { meetingFormat: physicalConfig?.formatLabel || 'In-person' } : {}),
        },
      };
      const inserted = whatsappEnabled
        ? await schedulePendingOutboundJob(morningInput, runner)
        : await recordBlockedOutboundJob(
            {
              ...morningInput,
              channel: 'whatsapp',
              recipientRole: 'lead',
              provider: 'wanotifier',
              reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
              reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
            },
            runner
          );
      if (inserted) scheduled += 1;
    }

    if (plan.final60m) {
      const targetTable: 'leads' | 'webinar_registrations' =
        input.bookingType === 'webinar_gg' && input.webinarRegistrationId
          ? 'webinar_registrations'
          : 'leads';
      const targetId =
        targetTable === 'webinar_registrations' ? input.webinarRegistrationId! : input.lead.id;
      const finalInput = {
        jobKey: `crestline_reminder_final_lead:${scopePrefix}`,
        workflow: 'crestline_reminder_final_lead' as const,
        destinationPhone: input.lead.phone,
        recipientName: input.lead.name,
        leadId: input.lead.id,
        webinarRegistrationId: input.webinarRegistrationId ?? null,
        scheduledFor: plan.final60m.scheduledForUtc,
        expiresAt: plan.final60m.expiresAtUtc,
        variables: {
          leadName: input.lead.name,
          eventDate,
          eventTime,
          joinUrl: effectiveLeadJoinUrl,
        },
        flagSync: {
          table: targetTable,
          id: targetId,
          column: 'reminder_1h_sent' as const,
        },
        metadata: {
          bookingType: input.bookingType,
          webinarId: input.webinarId ?? null,
          eventStartUtc: eventIso,
          ...(isCalId ? { meetingFormat: physicalConfig?.formatLabel || 'In-person' } : {}),
        },
      };
      const inserted = whatsappEnabled
        ? await schedulePendingOutboundJob(finalInput, runner)
        : await recordBlockedOutboundJob(
            {
              ...finalInput,
              channel: 'whatsapp',
              recipientRole: 'lead',
              provider: 'wanotifier',
              reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
              reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
            },
            runner
          );
      if (inserted) scheduled += 1;
    }
  }

  // Schedule final 60-minute DL reminder strictly on Telegram (NO WhatsApp fallback)
  const checkDlTelegram =
    options.checkDownlineTelegramEligible ??
    ((dl: DownlineRecord, r: QueryRunner) => isDownlineTelegramEligible(dl, r, env));
  if (plan.final60m && input.downline && input.downline.is_active) {
    const dlEligibility = await checkDlTelegram(input.downline, runner);
    const dlJobKey =
      isCalId
        ? `crestline_reminder_final_dl:dl:${input.downline.id}:lead:${input.lead.id}:cal:${startEpochSec}`
        : `crestline_reminder_final_dl:dl:${input.downline.id}:webinar:${input.webinarId || 'occ'}:${startEpochSec}`;
    const dlJoinUrl =
      input.bookingType === 'webinar_gg'
        ? sanitizeDlWebinarJoinUrl(effectiveDlJoinUrl)
        : effectiveDlJoinUrl;
    const dlReminderVariables = {
      eventDate,
      eventTime,
      participantCount: String(1),
      joinUrl: dlJoinUrl,
      ...(isCalId && physicalConfig
        ? {
            bookingType: 'cal_id' as const,
            meetingFormat: physicalConfig.formatLabel,
            venueAddress: physicalConfig.venueAddress,
          }
        : {}),
    };

    let participantCount = 1;
    let shouldScheduleDl = true;
    if (input.bookingType === 'webinar_gg' && input.webinarId) {
      participantCount = await countConfirmedWebinarParticipantsForDownline(
        input.downline.id,
        input.webinarId,
        runner,
        eventIso
      );
      if (participantCount <= 0) {
        shouldScheduleDl = false;
      }
    }
    dlReminderVariables.participantCount = String(participantCount);

    if (!shouldScheduleDl) {
      console.info(
        `[ReminderSchedule] Skipping DL 60-min Telegram reminder for downline=${input.downline.id}: 0 eligible confirmed participants for webinar=${input.webinarId}.`
      );
    } else if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        await recordBlockedOutboundJob(
          {
            jobKey: dlJobKey,
            channel: 'telegram',
            recipientRole: 'downline',
            workflow: 'crestline_reminder_final_dl',
            destinationPhone: '',
            recipientName: input.downline.member_name || input.downline.sponsor_code || 'Partner',
            leadId: isCalId ? input.lead.id : null,
            webinarRegistrationId:
              input.bookingType === 'webinar_gg' ? (input.webinarRegistrationId ?? null) : null,
            downlineId: input.downline.id,
            scheduledFor: plan.final60m.scheduledForUtc,
            expiresAt: plan.final60m.expiresAtUtc,
            variables: dlReminderVariables,
            metadata: {
              bookingType: input.bookingType,
              webinarId: input.webinarId ?? null,
              eventStartUtc: eventIso,
              downlineId: input.downline.id,
            },
            reasonCode: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
            reasonMessage:
              dlEligibility.reasonMessage ||
              'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          },
          runner
        ).catch((err) => {
          console.warn(
            `[ReminderSchedule] Failed to record blocked Telegram reminder job for downline=${input.downline!.id}:`,
            (err as Error).message
          );
        });
      }
      console.info(
        `[ReminderSchedule] Skipping DL 60-min Telegram reminder for downline=${input.downline.id}: ${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}.`
      );
    } else {
      const insertedDl = await schedulePendingOutboundJob(
        {
          jobKey: dlJobKey,
          channel: 'telegram',
          recipientRole: 'downline',
          workflow: 'crestline_reminder_final_dl',
          destinationPhone: '',
          recipientName: input.downline.member_name || input.downline.sponsor_code || 'Partner',
          leadId: isCalId ? input.lead.id : null,
          webinarRegistrationId:
            input.bookingType === 'webinar_gg' ? (input.webinarRegistrationId ?? null) : null,
          downlineId: input.downline.id,
          scheduledFor: plan.final60m.scheduledForUtc,
          expiresAt: plan.final60m.expiresAtUtc,
          variables: dlReminderVariables,
          metadata: {
            bookingType: input.bookingType,
            webinarId: input.webinarId ?? null,
            eventStartUtc: eventIso,
            downlineId: input.downline.id,
          },
        },
        runner
      );
      if (insertedDl) scheduled += 1;
    }
  }

  return scheduled;
}

export async function countConfirmedWebinarParticipantsForDownline(
  downlineId: number,
  webinarId: string,
  runner: QueryRunner = getPool(),
  eventStartUtc?: string | Date | null
): Promise<number> {
  const parsedStartMs = eventStartUtc
    ? eventStartUtc instanceof Date
      ? eventStartUtc.getTime()
      : Date.parse(eventStartUtc)
    : NaN;
  const startIso = Number.isFinite(parsedStartMs) ? new Date(parsedStartMs).toISOString() : null;

  const res = startIso
    ? await runner.query<{ count: string | number }>(
        `SELECT COUNT(DISTINCT wr.id)::int AS count
         FROM webinar_registrations wr
         INNER JOIN leads l ON l.id = wr.lead_id
         WHERE wr.webinar_id = $1
           AND COALESCE(wr.status, 'confirmed') = 'confirmed'
           AND wr.cancelled_at IS NULL
           AND wr.webinar_start_utc = $3::timestamptz
           AND l.assigned_downline_id = $2
           AND l.booking_cancelled_at IS NULL
           AND NOT (l.booking_status = 'lead' AND (l.webinar_id IS NULL OR l.webinar_id = wr.webinar_id))`,
        [webinarId, downlineId, startIso]
      )
    : await runner.query<{ count: string | number }>(
        `SELECT COUNT(DISTINCT wr.id)::int AS count
         FROM webinar_registrations wr
         INNER JOIN leads l ON l.id = wr.lead_id
         WHERE wr.webinar_id = $1
           AND COALESCE(wr.status, 'confirmed') = 'confirmed'
           AND wr.cancelled_at IS NULL
           AND l.assigned_downline_id = $2
           AND l.booking_cancelled_at IS NULL
           AND NOT (l.booking_status = 'lead' AND (l.webinar_id IS NULL OR l.webinar_id = wr.webinar_id))`,
        [webinarId, downlineId]
      );
  const raw = res.rows[0]?.count ?? 0;
  return typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10) || 0;
}

export async function cancelBookingRemindersForLead(
  leadId: number,
  reason: string,
  options: {
    runner?: QueryRunner;
    webinarRegistrationId?: number | null;
    webinarId?: string | null;
    downlineId?: number | null;
  } = {}
): Promise<number> {
  const runner = options.runner ?? getPool();
  let cancelled = 0;

  if (options.webinarRegistrationId) {
    const res = await runner.query<{ id: number }>(
      `UPDATE whatsapp_outbound_jobs
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, NOW()),
           cancel_reason = COALESCE(cancel_reason, $2),
           locked_at = NULL,
           updated_at = NOW()
       WHERE webinar_registration_id = $1
         AND workflow = ANY($3::text[])
         AND status IN ('pending', 'failed_retryable', 'blocked_provider_unavailable')
         AND workflow <> 'crestline_reminder_final_dl'
       RETURNING id`,
      [options.webinarRegistrationId, reason.slice(0, 200), [...ALL_REMINDER_WORKFLOWS]]
    );
    cancelled += res.rowCount ?? res.rows.length;
  } else {
    const res = await runner.query<{ id: number }>(
      `UPDATE whatsapp_outbound_jobs
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, NOW()),
           cancel_reason = COALESCE(cancel_reason, $2),
           locked_at = NULL,
           updated_at = NOW()
       WHERE lead_id = $1
         AND workflow = ANY($3::text[])
         AND status IN ('pending', 'failed_retryable', 'blocked_provider_unavailable')
       RETURNING id`,
      [leadId, reason.slice(0, 200), [...ALL_REMINDER_WORKFLOWS]]
    );
    cancelled += res.rowCount ?? res.rows.length;
  }

  // For Webinar.gg DL final reminder, only cancel if 0 confirmed participants remain for that DL + webinar
  if (options.webinarId && options.downlineId) {
    const remaining = await countConfirmedWebinarParticipantsForDownline(
      options.downlineId,
      options.webinarId,
      runner
    );
    if (remaining <= 0) {
      const dlRes = await runner.query<{ id: number }>(
        `UPDATE whatsapp_outbound_jobs
         SET status = 'cancelled',
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = COALESCE(cancel_reason, $3),
             locked_at = NULL,
             updated_at = NOW()
         WHERE downline_id = $1
           AND workflow = 'crestline_reminder_final_dl'
           AND job_key LIKE $2
           AND status IN ('pending', 'failed_retryable', 'blocked_provider_unavailable')
         RETURNING id`,
        [
          options.downlineId,
          `crestline_reminder_final_dl:dl:${options.downlineId}:webinar:${options.webinarId}:%`,
          reason.slice(0, 200),
        ]
      );
      cancelled += dlRes.rowCount ?? dlRes.rows.length;
    }
  }

  return cancelled;
}

export async function cancelCalIdBookingAndReminders(
  input: {
    leadId: number;
    reason?: string;
  },
  runner: QueryRunner = getPool()
): Promise<{ cancelledJobs: number }> {
  const reason = input.reason || 'booking_cancelled';
  const execCancel = async (txRunner: QueryRunner, phoneKey: string | null) => {
    await txRunner.query(
      `UPDATE leads
       SET booking_status = 'lead',
           booked_at = NULL,
           appointment_start_at = NULL,
           booking_cancelled_at = NOW(),
           nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
       WHERE id = $1`,
      [input.leadId]
    );

    const cancelledJobs = await cancelBookingRemindersForLead(input.leadId, reason, {
      runner: txRunner,
    });
    const cancelledNudges = await cancelPendingLeadNudges(
      input.leadId,
      reason,
      txRunner,
      phoneKey,
      { lockAlreadyHeld: true }
    );
    return { cancelledJobs: cancelledJobs + cancelledNudges };
  };

  if (isPgPoolLike(runner)) {
    const phoneRes = await runner.query<{ phone: string | null }>(
      'SELECT phone FROM leads WHERE id = $1 LIMIT 1',
      [input.leadId]
    );
    const phone = phoneRes.rows[0]?.phone ?? null;
    if (phone) {
      return withPhoneLifecycleLock(runner, phone, execCancel);
    }
  }
  return execCancel(runner, null);
}

export async function cancelWebinarRegistrationAndReminders(
  input: {
    registrationId: number;
    reason?: string;
    expectedWebinarId?: string | null;
    expectedLeadId?: number | null;
  },
  runner: QueryRunner = getPool()
): Promise<{
  cancelledJobs: number;
  skipped?: boolean;
  reasonCode?: string;
}> {
  const reason = input.reason || 'webinar_registration_cancelled';
  const expectedWebinarId =
    typeof input.expectedWebinarId === 'string' && input.expectedWebinarId.trim()
      ? input.expectedWebinarId.trim()
      : null;
  const expectedLeadId =
    typeof input.expectedLeadId === 'number' && Number.isInteger(input.expectedLeadId)
      ? input.expectedLeadId
      : null;

  const execCancel = async (txRunner: QueryRunner) => {
    const regRes = await txRunner.query<{
      id: number;
      lead_id: number | null;
      webinar_id: string;
    }>(
      `UPDATE webinar_registrations
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, NOW())
       WHERE id = $1
         AND ($2::text IS NULL OR webinar_id = $2::text)
         AND ($3::int IS NULL OR lead_id = $3::int)
         AND COALESCE(attended, FALSE) = FALSE
         AND COALESCE(status, 'confirmed') IN ('confirmed', 'pending_schedule')
         AND cancelled_at IS NULL
         AND (
           lead_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM leads l_prot
             WHERE l_prot.id = webinar_registrations.lead_id
               AND (
                 l_prot.booking_status IN ('attended', 'closed')
                 OR l_prot.attended_at IS NOT NULL
                 OR l_prot.closed_at IS NOT NULL
               )
           )
         )
       RETURNING id, lead_id, webinar_id`,
      [input.registrationId, expectedWebinarId, expectedLeadId]
    );
    const reg = regRes.rows[0];
    if (!reg) return { cancelledJobs: 0, skipped: true };

    let downlineId: number | null = null;
    if (reg.lead_id) {
      const leadRes = await txRunner.query<{ assigned_downline_id: number | null }>(
        'SELECT assigned_downline_id FROM leads WHERE id = $1 LIMIT 1',
        [reg.lead_id]
      );
      downlineId = leadRes.rows[0]?.assigned_downline_id ?? null;

      await txRunner.query(
        `UPDATE leads
         SET booking_status = CASE
               WHEN webinar_id = $2
                AND booking_status = 'booked'
                AND attended_at IS NULL
                AND closed_at IS NULL
               THEN 'lead'
               ELSE booking_status
             END,
             booking_cancelled_at = CASE
               WHEN webinar_id = $2
                AND booking_status = 'booked'
                AND attended_at IS NULL
                AND closed_at IS NULL
               THEN NOW()
               ELSE booking_cancelled_at
             END,
             nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
         WHERE id = $1`,
        [reg.lead_id, reg.webinar_id]
      );
    }

    const cancelledJobs = await cancelBookingRemindersForLead(reg.lead_id ?? 0, reason, {
      runner: txRunner,
      webinarRegistrationId: reg.id,
      webinarId: reg.webinar_id,
      downlineId,
    });

    return { cancelledJobs, skipped: false };
  };

  if (isPgPoolLike(runner)) {
    const regPhoneRes = await runner.query<{ reg_phone: string | null; lead_phone: string | null }>(
      `SELECT wr.phone AS reg_phone, l.phone AS lead_phone
       FROM webinar_registrations wr
       LEFT JOIN leads l ON l.id = wr.lead_id
       WHERE wr.id = $1 LIMIT 1`,
      [input.registrationId]
    );
    const phones = [regPhoneRes.rows[0]?.reg_phone, regPhoneRes.rows[0]?.lead_phone];
    if (phones.some((p) => Boolean(p))) {
      return withOrderedPhoneLifecycleLocks(runner, phones, (tx) => execCancel(tx));
    }
  }
  return execCancel(runner);
}

/**
 * In-transaction Cal.id reschedule helper (caller MUST hold normalized-phone lock).
 * Cancels superseded reminders, updates lead booking metadata, cancels nudges,
 * and persists durable reschedule confirmation + reminder jobs in the same transaction.
 */
export async function applyCalIdRescheduleInTx(
  input: {
    lead: BookingNotificationLead;
    downlineId: number | null;
    calBookingUid: string | null;
    newStartUtc: string;
    newJoinUrl: string;
    calIdUrl?: string;
    meetingPlatform?: string;
    eventName?: string;
    skipLeadRowUpdate?: boolean;
  },
  txRunner: QueryRunner,
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
  } = {}
): Promise<{
  cancelledJobs: number;
  persisted: PersistedPostBookingJobs;
}> {
  const nowMs = options.getNowMs ? options.getNowMs() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const cancelledJobs = await cancelBookingRemindersForLead(input.lead.id, 'booking_rescheduled', {
    runner: txRunner,
  });

  const physicalConfig = resolvePhysicalMeetingConfig((options.getEnv ?? (() => process.env))(), {
    calIdUrl: input.calIdUrl,
  });
  const resolvedEventName = resolvePhysicalEventDisplayName(input.eventName);
  const resolvedJoinUrl = physicalConfig.valid ? physicalConfig.mapsDirectionsUrl : '';

  if (!input.skipLeadRowUpdate) {
    await txRunner.query(
      `UPDATE leads
       SET booking_status = 'booked',
           cal_booking_uid = COALESCE(NULLIF($1::text, ''), cal_booking_uid),
           appointment_start_at = $2::timestamptz,
           appointment_join_url = COALESCE(NULLIF($3::text, ''), appointment_join_url),
           booking_event_name = COALESCE(NULLIF($4::text, ''), booking_event_name),
           booking_cancelled_at = NULL,
           reminder_24h_sent = FALSE,
           reminder_1h_sent = FALSE
       WHERE id = $5`,
      [
        input.calBookingUid || '',
        input.newStartUtc,
        resolvedJoinUrl,
        resolvedEventName,
        input.lead.id,
      ]
    );
  }

  const epochSec = Math.floor(Date.parse(input.newStartUtc) / 1000);
  const persisted = await prepareAndPersistPostBookingJobs(
    {
      bookingType: 'cal_id',
      lead: input.lead,
      downlineId: input.downlineId,
      eventName: resolvedEventName || PHYSICAL_MEETING_EVENT_NAME,
      eventStartUtc: input.newStartUtc,
      leadJoinUrl: resolvedJoinUrl,
      dlJoinUrl: resolvedJoinUrl,
      calIdUrl: input.calIdUrl,
      meetingPlatform: physicalConfig.formatLabel,
      bookingRef: `CAL-${input.calBookingUid || input.lead.id}`,
      bookingKeySuffix: `cal:${input.calBookingUid || 'default'}:resched:${epochSec || nowIso}`,
      isReschedule: true,
    },
    txRunner,
    {
      checkDownlineTelegramEligible: options.checkDownlineTelegramEligible,
      getNowMs: options.getNowMs,
      getEnv: options.getEnv,
      lockAlreadyHeld: true,
    }
  );

  return { cancelledJobs, persisted };
}

export async function rescheduleCalIdBookingAndReminders(
  input: {
    lead: BookingNotificationLead;
    downlineId: number | null;
    calBookingUid: string | null;
    newStartUtc: string;
    newJoinUrl: string;
    eventName?: string;
  },
  deps: BookingNotificationDeps = {}
): Promise<{
  cancelledJobs: number;
  scheduledJobs: number;
}> {
  const runner = deps.runner ?? getPool();
  const txOut = await withPhoneLifecycleLock(runner, input.lead.phone, (txRunner) =>
    applyCalIdRescheduleInTx(input, txRunner, {
      checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
      getNowMs: deps.getNowMs,
      getEnv: deps.getEnv,
    })
  );

  await dispatchPersistedPostBookingJobs(txOut.persisted, {
    ...deps,
    runner,
  });

  return {
    cancelledJobs: txOut.cancelledJobs,
    scheduledJobs: txOut.persisted.remindersScheduled,
  };
}

/**
 * In-transaction Webinar.gg reschedule helper (caller MUST hold normalized-phone lock).
 * Cancels superseded reminders, updates webinar registration, cancels stale DL reminder
 * when zero registrations remain at the old time, and persists durable reschedule
 * confirmation + reminder jobs in the same transaction.
 */
export async function applyWebinarRescheduleInTx(
  input: {
    registrationId: number;
    lead: BookingNotificationLead;
    downlineId: number | null;
    webinarId: string;
    webinarTitle: string;
    newStartUtc: string;
    newLeadJoinUrl: string;
    previousStartIso?: string | null;
    bookingRef?: string;
    skipIfUnchanged?: boolean;
    expectedWebinarId?: string | null;
    eventOccurredAtIso?: string | null;
  },
  txRunner: QueryRunner,
  options: {
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
  } = {}
): Promise<{
  skipped: boolean;
  skipReason?: string;
  cancelledJobs: number;
  persisted: PersistedPostBookingJobs | null;
}> {
  const nowMs = options.getNowMs ? options.getNowMs() : Date.now();
  const parsedNewStartMs = Date.parse(input.newStartUtc);
  if (!Number.isFinite(parsedNewStartMs)) {
    return { skipped: true, skipReason: 'INVALID_START_TIME', cancelledJobs: 0, persisted: null };
  }
  // Never cancel valid reminders or emit fresh confirmations for an already-started/past webinar.
  if (parsedNewStartMs <= nowMs) {
    return {
      skipped: true,
      skipReason: 'HISTORICAL_WEBINAR_START_PAST',
      cancelledJobs: 0,
      persisted: null,
    };
  }
  const normalizedNewStartUtc = new Date(parsedNewStartMs).toISOString();
  const newEpochSec = Math.floor(parsedNewStartMs / 1000);
  const parsedEventAtMs = input.eventOccurredAtIso ? Date.parse(input.eventOccurredAtIso) : NaN;

  // Always establish registration eligibility, ownership, and chronology BEFORE cancelling any reminders.
  const lockedRegRes = await txRunner.query<{
    status?: string;
    cancelled_at?: string | Date | null;
    attended?: boolean | null;
    webinar_id?: string | null;
    lead_id?: number | null;
    webinar_start_utc?: string | Date | null;
    created_at?: string | Date | null;
  }>(
    `SELECT COALESCE(status, 'confirmed') AS status,
            cancelled_at,
            COALESCE(attended, FALSE) AS attended,
            webinar_id,
            lead_id,
            webinar_start_utc,
            created_at
     FROM webinar_registrations WHERE id = $1 LIMIT 1`,
    [input.registrationId]
  );
  const lockedReg = lockedRegRes.rows[0];
  if (lockedReg) {
    if (
      input.expectedWebinarId &&
      lockedReg.webinar_id &&
      lockedReg.webinar_id !== input.expectedWebinarId
    ) {
      return { skipped: true, skipReason: 'WEBINAR_OWNERSHIP_MISMATCH', cancelledJobs: 0, persisted: null };
    }
    if (
      lockedReg.lead_id !== null &&
      lockedReg.lead_id !== undefined &&
      Number(lockedReg.lead_id) !== Number(input.lead.id)
    ) {
      return { skipped: true, skipReason: 'LEAD_OWNERSHIP_MISMATCH', cancelledJobs: 0, persisted: null };
    }
    if (lockedReg.status === 'cancelled' || lockedReg.cancelled_at) {
      return { skipped: true, skipReason: 'REGISTRATION_CANCELLED', cancelledJobs: 0, persisted: null };
    }
    if (lockedReg.attended === true) {
      return { skipped: true, skipReason: 'REGISTRATION_ALREADY_ATTENDED', cancelledJobs: 0, persisted: null };
    }
    if (Number.isFinite(parsedEventAtMs) && lockedReg.created_at) {
      const regCreatedMs = new Date(lockedReg.created_at).getTime();
      if (Number.isFinite(regCreatedMs) && parsedEventAtMs < regCreatedMs) {
        return { skipped: true, skipReason: 'STALE_EVENT_BEFORE_REGISTRATION', cancelledJobs: 0, persisted: null };
      }
    }
  }

  let previousStartIso: string | null = null;
  if (lockedReg?.webinar_start_utc !== undefined) {
    const parsedLockedMs = lockedReg.webinar_start_utc
      ? new Date(lockedReg.webinar_start_utc).getTime()
      : NaN;
    previousStartIso = Number.isFinite(parsedLockedMs)
      ? new Date(parsedLockedMs).toISOString()
      : null;
  } else if (input.previousStartIso !== undefined) {
    const parsedPrevMs = input.previousStartIso ? Date.parse(input.previousStartIso) : NaN;
    previousStartIso = Number.isFinite(parsedPrevMs) ? new Date(parsedPrevMs).toISOString() : null;
  }

  if (
    input.skipIfUnchanged !== false &&
    previousStartIso &&
    previousStartIso === normalizedNewStartUtc
  ) {
    return { skipped: true, skipReason: 'UNCHANGED_START_TIME', cancelledJobs: 0, persisted: null };
  }

  // Never overwrite or re-confirm a lead who has already attended or closed.
  const leadGuardRes = await txRunner.query<{
    booking_status?: string | null;
    attended_at?: string | Date | null;
    closed_at?: string | Date | null;
  }>(
    `SELECT booking_status, attended_at, closed_at
     FROM leads WHERE id = $1 LIMIT 1`,
    [input.lead.id]
  );
  const leadGuard = leadGuardRes.rows[0];
  if (
    leadGuard &&
    (leadGuard.booking_status === 'attended' ||
      leadGuard.booking_status === 'closed' ||
      Boolean(leadGuard.attended_at) ||
      Boolean(leadGuard.closed_at))
  ) {
    return { skipped: true, skipReason: 'LEAD_ALREADY_ATTENDED_OR_CLOSED', cancelledJobs: 0, persisted: null };
  }

  const dl = await loadActiveDownlineForNotification(input.downlineId, txRunner);

  let cancelledJobs = await cancelBookingRemindersForLead(
    input.lead.id,
    'webinar_rescheduled',
    {
      runner: txRunner,
      webinarRegistrationId: input.registrationId,
      webinarId: input.webinarId,
      downlineId: dl?.id ?? null,
    }
  );

  await txRunner.query(
    `UPDATE webinar_registrations
     SET webinar_title = $2,
         webinar_start_utc = $3::timestamptz,
         webinar_url = $4,
         status = 'confirmed',
         cancelled_at = NULL,
         reminder_24h_sent = FALSE,
         reminder_1h_sent = FALSE
     WHERE id = $1`,
    [input.registrationId, input.webinarTitle, normalizedNewStartUtc, input.newLeadJoinUrl]
  );

  const prevEpochSec = previousStartIso ? Math.floor(Date.parse(previousStartIso) / 1000) : 0;
  if (dl && prevEpochSec > 0 && prevEpochSec !== newEpochSec) {
    const remainingAtOldStartRes = await txRunner.query<{ remaining_at_start: string | number }>(
      `SELECT COUNT(DISTINCT wr.id)::int AS remaining_at_start
       FROM webinar_registrations wr
       INNER JOIN leads l ON l.id = wr.lead_id
       WHERE wr.webinar_id = $1
         AND COALESCE(wr.status, 'confirmed') = 'confirmed'
         AND wr.cancelled_at IS NULL
         AND wr.webinar_start_utc = $3::timestamptz
         AND l.assigned_downline_id = $2
         AND l.booking_cancelled_at IS NULL`,
      [input.webinarId, dl.id, previousStartIso]
    );
    const remainingRow = remainingAtOldStartRes.rows[0];
    if (remainingRow !== undefined && Number(remainingRow.remaining_at_start) === 0) {
      const oldDlRes = await txRunner.query<{ id: number }>(
        `UPDATE whatsapp_outbound_jobs
         SET status = 'cancelled',
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = COALESCE(cancel_reason, 'webinar_rescheduled'),
             locked_at = NULL,
             updated_at = NOW()
         WHERE downline_id = $1
           AND workflow = 'crestline_reminder_final_dl'
           AND job_key = $2
           AND status IN ('pending', 'failed_retryable', 'blocked_provider_unavailable')
         RETURNING id`,
        [dl.id, `crestline_reminder_final_dl:dl:${dl.id}:webinar:${input.webinarId}:${prevEpochSec}`]
      );
      cancelledJobs += oldDlRes.rowCount ?? oldDlRes.rows.length;
    }
  }

  const persisted = await prepareAndPersistPostBookingJobs(
    {
      bookingType: 'webinar_gg',
      lead: input.lead,
      downlineId: input.downlineId,
      eventName: input.webinarTitle,
      eventStartUtc: normalizedNewStartUtc,
      leadJoinUrl: input.newLeadJoinUrl,
      dlJoinUrl: sanitizeDlWebinarJoinUrl(input.newLeadJoinUrl),
      bookingRef: input.bookingRef || `WEB-${input.webinarId}-${input.registrationId}`,
      bookingKeySuffix: `webinar:${input.webinarId}:resched:${newEpochSec}`,
      webinarRegistrationId: input.registrationId,
      webinarId: input.webinarId,
      isReschedule: true,
    },
    txRunner,
    {
      checkDownlineTelegramEligible: options.checkDownlineTelegramEligible,
      getNowMs: options.getNowMs,
      getEnv: options.getEnv,
      lockAlreadyHeld: true,
    }
  );

  return { skipped: false, cancelledJobs, persisted };
}

export async function rescheduleWebinarRegistrationAndReminders(
  input: {
    registrationId: number;
    lead: BookingNotificationLead;
    downlineId: number | null;
    webinarId: string;
    webinarTitle: string;
    newStartUtc: string;
    newLeadJoinUrl: string;
    previousStartIso?: string | null;
    bookingRef?: string;
    skipIfUnchanged?: boolean;
    expectedWebinarId?: string | null;
    eventOccurredAtIso?: string | null;
  },
  deps: BookingNotificationDeps = {}
): Promise<{
  skipped: boolean;
  skipReason?: string;
  cancelledJobs: number;
  scheduledJobs: number;
  leadConfirmed: boolean;
  dlConfirmed: boolean;
}> {
  const runner = deps.runner ?? getPool();
  const txOut = await withPhoneLifecycleLock(runner, input.lead.phone, (txRunner) =>
    applyWebinarRescheduleInTx(input, txRunner, {
      checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
      getNowMs: deps.getNowMs,
      getEnv: deps.getEnv,
    })
  );

  if (txOut.skipped || !txOut.persisted) {
    return {
      skipped: true,
      skipReason: txOut.skipReason,
      cancelledJobs: 0,
      scheduledJobs: 0,
      leadConfirmed: false,
      dlConfirmed: false,
    };
  }

  const dispatched = await dispatchPersistedPostBookingJobs(txOut.persisted, {
    ...deps,
    runner,
  });

  return {
    skipped: false,
    cancelledJobs: txOut.cancelledJobs,
    scheduledJobs: txOut.persisted.remindersScheduled,
    leadConfirmed: dispatched.leadConfirmed,
    dlConfirmed: dispatched.dlConfirmed,
  };
}

export async function hasMorningReminderSentOnIstDate(
  phoneKey: string,
  istDateKey: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  if (!phoneKey || !istDateKey) return false;
  const res = await runner.query<{ id: number }>(
    `SELECT id
     FROM whatsapp_outbound_jobs
     WHERE phone_key = $1
       AND workflow = ANY($2::text[])
       AND status IN ('accepted', 'processing', 'uncertain_timeout')
       AND (payload->>'sentIstDate' = $3 OR payload->'metadata'->>'istDateKey' = $3)
     LIMIT 1`,
    [phoneKey, [...MORNING_REMINDER_WORKFLOWS], istDateKey]
  );
  if ((res.rowCount ?? res.rows.length) > 0) {
    return true;
  }

  const logRes = await runner.query<{ id: number }>(
    `SELECT id
     FROM whatsapp_message_logs
     WHERE phone_key = $1
       AND workflow = ANY($2::text[])
       AND accepted = TRUE
       AND sent_ist_date = $3
     LIMIT 1`,
    [phoneKey, [...MORNING_REMINDER_WORKFLOWS], istDateKey]
  );
  return (logRes.rowCount ?? logRes.rows.length) > 0;
}

export async function cancelAllRemindersForWorkflowCheck(
  jobId: number,
  reason: string,
  runner: QueryRunner
): Promise<boolean> {
  return cancelOutboundJobById(jobId, reason, runner, 'cancelled');
}

export function isMorningReminderWorkflow(workflow: NotificationWorkflowId | string): boolean {
  return workflow === 'crestline_reminder_booking' || workflow === 'crestline_reminder_event_day';
}

export function isNudgeWorkflow(workflow: NotificationWorkflowId | string): boolean {
  return (NUDGE_WORKFLOWS as readonly string[]).includes(workflow);
}
