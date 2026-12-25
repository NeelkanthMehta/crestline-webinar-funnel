import { buildTrackedFunnelUrl } from './webhookUtils.ts';
import {
  type DownlineRecord,
  getPool,
  normalizePhoneKey,
  type QueryRunner,
} from './db.ts';
import { isDownlineTelegramAccountEligible } from './telegram.ts';
import { normalizeWhatsAppRecipient, sendWhatsAppNotification } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';
import {
  cancelOutboundJobById,
  enqueueAndDispatchWhatsAppJob,
  isTelegramUnavailableReason,
  type NotificationWorkflowId,
  recordBlockedOutboundJob,
  schedulePendingOutboundJob,
  type TelegramSendRequest,
} from './notificationJobs.ts';

export const BUSINESS_TIMEZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const MORNING_REMINDER_WINDOW_MS = 3 * ONE_HOUR_MS;
export const NUDGE_SEQUENCE_EXPIRY_MS = 72 * ONE_HOUR_MS;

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
    const job = whatsappEnabled
      ? await schedulePendingOutboundJob(jobInput, runner)
      : await recordBlockedOutboundJob(
          {
            ...jobInput,
            channel: 'whatsapp',
            recipientRole: 'lead',
            provider: 'wanotifier',
            reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
            reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
          },
          runner
        );
    if (job) scheduledCount += 1;
  }

  return scheduledCount;
}

export async function cancelPendingLeadNudges(
  leadId: number,
  reason: string,
  runner: QueryRunner = getPool(),
  phoneKey?: string | null
): Promise<number> {
  let cancelled = 0;
  const byLead = await runner.query<{ id: number }>(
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

  if (phoneKey) {
    const byPhone = await runner.query<{ id: number }>(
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
      [phoneKey, reason.slice(0, 200), [...NUDGE_WORKFLOWS]]
    );
    cancelled += byPhone.rowCount ?? byPhone.rows.length;
  }

  await runner.query(
    `UPDATE leads
     SET nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
     WHERE id = $1`,
    [leadId]
  );

  return cancelled;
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

export async function handlePostBookingNotifications(
  input: {
    bookingType: 'cal_id' | 'webinar_gg';
    lead: BookingNotificationLead;
    downlineId: number | null;
    eventName: string;
    eventStartUtc: string | null;
    fallbackDateLabel?: string;
    fallbackTimeLabel?: string;
    leadJoinUrl: string;
    dlJoinUrl?: string;
    bookingRef: string;
    bookingKeySuffix: string;
    webinarRegistrationId?: number | null;
    webinarId?: string | null;
    isReschedule?: boolean;
  },
  deps: BookingNotificationDeps = {}
): Promise<{
  nudgesCancelled: number;
  leadConfirmed: boolean;
  dlConfirmed: boolean;
  remindersScheduled: number;
}> {
  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const bookedAtIso = new Date(nowMs).toISOString();

  const leadPhoneCheck = normalizeWhatsAppRecipient(input.lead.phone);
  const leadPhoneKey = leadPhoneCheck.ok ? leadPhoneCheck.recipient.phoneKey : null;

  // 1. Immediately cancel any pending nudges for this lead (and phone)
  const nudgesCancelled = await cancelPendingLeadNudges(
    input.lead.id,
    'booking_confirmed',
    runner,
    leadPhoneKey
  );

  const { hasTimestamp, eventDate, eventTime, eventDateTime } = resolveBookingDateTimeLabels({
    eventStartUtc: input.eventStartUtc,
    fallbackDateLabel: input.fallbackDateLabel,
    fallbackTimeLabel: input.fallbackTimeLabel,
  });
  const venueOrMode =
    input.bookingType === 'cal_id'
      ? 'Personal 1-on-1 Call (Cal ID)'
      : 'Live Online Webinar (Webinar.gg)';

  let leadConfirmed = false;
  let dlConfirmed = false;

  // 2. Lead booking confirmation (independent Lead consent & phone validation)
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
      variables: {
        leadName: input.lead.name,
        eventDate,
        eventTime,
        venueOrMode,
        joinUrl: input.leadJoinUrl,
      },
      metadata: {
        bookingType: input.bookingType,
        bookingRef: input.bookingRef,
      },
    };
    if (!whatsappEnabled) {
      await recordBlockedOutboundJob(
        {
          ...leadConfirmInput,
          channel: 'whatsapp',
          recipientRole: 'lead',
          provider: 'wanotifier',
          reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
          reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
        },
        runner
      ).catch((err) => {
        console.warn(
          `[BookingConfirmation] Failed to record disabled WhatsApp confirmation job for lead=${input.lead.id}:`,
          (err as Error).message
        );
      });
      console.info(
        `[BookingConfirmation] Lead WhatsApp confirmation blocked for lead=${input.lead.id} (${WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE}).`
      );
    } else {
      const leadConfirmOutcome = await enqueueAndDispatchWhatsAppJob(
        leadConfirmInput,
        {
          runner,
          sendWhatsAppNotification: deps.sendWhatsAppNotification,
          getNowMs: deps.getNowMs,
          getEnv,
        }
      );
      leadConfirmed = leadConfirmOutcome.finalStatus === 'accepted';
    }
  }

  // 3. Responsible DL booking confirmation (EXCLUSIVE Telegram channel; NEVER WhatsApp/WANotifier)
  const dl = await loadActiveDownlineForNotification(input.downlineId, runner);
  const checkDlTelegram = deps.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
  if (!dl) {
    console.warn(
      `[BookingConfirmation] No active responsible DL resolved for lead=${input.lead.id} (downlineId=${input.downlineId ?? 'none'}, ${input.bookingKeySuffix}); skipping DL confirmation safely.`
    );
  } else {
    const dlEligibility = await checkDlTelegram(dl, runner);
    const cleanEmail = (input.lead.email || '').trim();
    const participantEmail =
      cleanEmail && !cleanEmail.endsWith('@crestline-lead.local') ? cleanEmail : 'Not provided';
    if (!dlEligibility.allowed) {
      if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
        await recordBlockedOutboundJob(
          {
            jobKey: `crestline_booking_confirmation_dl:dl:${dl.id}:lead:${input.lead.id}:${input.bookingKeySuffix}`,
            channel: 'telegram',
            recipientRole: 'downline',
            workflow: 'crestline_booking_confirmation_dl',
            destinationPhone: '',
            recipientName: dl.member_name || dl.sponsor_code || 'Partner',
            leadId: input.lead.id,
            webinarRegistrationId: input.webinarRegistrationId ?? null,
            downlineId: dl.id,
            variables: {
              participantName: input.lead.name,
              participantMobile: leadPhoneCheck.ok ? leadPhoneCheck.recipient.e164 : input.lead.phone,
              participantEmail,
              eventName: input.eventName,
              eventDateTime,
              bookingRef: input.bookingRef,
            },
            metadata: {
              bookingType: input.bookingType,
              bookingRef: input.bookingRef,
              downlineId: dl.id,
            },
            reasonCode: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
            reasonMessage:
              dlEligibility.reasonMessage ||
              'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
          },
          runner
        ).catch((err) => {
          console.warn(
            `[BookingConfirmation] Failed to record blocked Telegram job for DL id=${dl.id}:`,
            (err as Error).message
          );
        });
      }
      console.info(
        `[BookingConfirmation] Responsible DL id=${dl.id} (${dl.sponsor_code}) skipped (${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}); no WhatsApp fallback.`
      );
    } else {
      const dlConfirmOutcome = await enqueueAndDispatchWhatsAppJob(
        {
          jobKey: `crestline_booking_confirmation_dl:dl:${dl.id}:lead:${input.lead.id}:${input.bookingKeySuffix}`,
          channel: 'telegram',
          recipientRole: 'downline',
          workflow: 'crestline_booking_confirmation_dl',
          destinationPhone: '',
          recipientName: dl.member_name || dl.sponsor_code || 'Partner',
          leadId: input.lead.id,
          webinarRegistrationId: input.webinarRegistrationId ?? null,
          downlineId: dl.id,
          variables: {
            participantName: input.lead.name,
            participantMobile: leadPhoneCheck.ok ? leadPhoneCheck.recipient.e164 : input.lead.phone,
            participantEmail,
            eventName: input.eventName,
            eventDateTime,
            bookingRef: input.bookingRef,
          },
          metadata: {
            bookingType: input.bookingType,
            bookingRef: input.bookingRef,
            downlineId: dl.id,
          },
        },
        {
          runner,
          sendTelegramNotification: deps.sendTelegramNotification,
          getNowMs: deps.getNowMs,
        }
      );
      dlConfirmed = dlConfirmOutcome.finalStatus === 'accepted';
    }
  }

  // 4. Schedule next-day, alternate-day, event-day morning, and final 60-min reminders
  let remindersScheduled = 0;
  if (hasTimestamp) {
    remindersScheduled = await scheduleBookingReminders(
      {
        bookingType: input.bookingType,
        lead: input.lead,
        downline: dl,
        eventStartUtc: input.eventStartUtc!,
        bookedAtUtc: bookedAtIso,
        leadJoinUrl: input.leadJoinUrl,
        dlJoinUrl: input.dlJoinUrl || input.leadJoinUrl,
        webinarRegistrationId: input.webinarRegistrationId ?? null,
        webinarId: input.webinarId ?? null,
      },
      runner,
      {
        checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
        getEnv,
      }
    );
  }

  return {
    nudgesCancelled,
    leadConfirmed,
    dlConfirmed,
    remindersScheduled,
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
    input.bookingType === 'cal_id'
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
          joinUrl: input.leadJoinUrl,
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
          joinUrl: input.leadJoinUrl,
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
  const checkDlTelegram = options.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
  if (plan.final60m && input.downline && input.downline.is_active) {
    const dlEligibility = await checkDlTelegram(input.downline, runner);
    const dlJobKey =
      input.bookingType === 'cal_id'
        ? `crestline_reminder_final_dl:dl:${input.downline.id}:lead:${input.lead.id}:cal:${startEpochSec}`
        : `crestline_reminder_final_dl:dl:${input.downline.id}:webinar:${input.webinarId || 'occ'}:${startEpochSec}`;
    const dlJoinUrl =
      input.bookingType === 'webinar_gg'
        ? sanitizeDlWebinarJoinUrl(input.dlJoinUrl || input.leadJoinUrl)
        : input.dlJoinUrl || input.leadJoinUrl;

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
            leadId: input.bookingType === 'cal_id' ? input.lead.id : null,
            webinarRegistrationId:
              input.bookingType === 'webinar_gg' ? (input.webinarRegistrationId ?? null) : null,
            downlineId: input.downline.id,
            scheduledFor: plan.final60m.scheduledForUtc,
            expiresAt: plan.final60m.expiresAtUtc,
            variables: {
              eventDate,
              eventTime,
              participantCount: String(participantCount),
              joinUrl: dlJoinUrl,
            },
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
          leadId: input.bookingType === 'cal_id' ? input.lead.id : null,
          webinarRegistrationId:
            input.bookingType === 'webinar_gg' ? (input.webinarRegistrationId ?? null) : null,
          downlineId: input.downline.id,
          scheduledFor: plan.final60m.scheduledForUtc,
          expiresAt: plan.final60m.expiresAtUtc,
          variables: {
            eventDate,
            eventTime,
            participantCount: String(participantCount),
            joinUrl: dlJoinUrl,
          },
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
  await runner.query(
    `UPDATE leads
     SET booking_status = 'lead',
         booked_at = NULL,
         appointment_start_at = NULL,
         booking_cancelled_at = NOW(),
         nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
     WHERE id = $1`,
    [input.leadId]
  );

  const cancelledJobs = await cancelBookingRemindersForLead(input.leadId, reason, { runner });
  const cancelledNudges = await cancelPendingLeadNudges(input.leadId, reason, runner);
  return { cancelledJobs: cancelledJobs + cancelledNudges };
}

export async function cancelWebinarRegistrationAndReminders(
  input: {
    registrationId: number;
    reason?: string;
  },
  runner: QueryRunner = getPool()
): Promise<{ cancelledJobs: number }> {
  const reason = input.reason || 'webinar_registration_cancelled';
  const regRes = await runner.query<{
    id: number;
    lead_id: number | null;
    webinar_id: string;
  }>(
    `UPDATE webinar_registrations
     SET status = 'cancelled',
         cancelled_at = COALESCE(cancelled_at, NOW())
     WHERE id = $1
     RETURNING id, lead_id, webinar_id`,
    [input.registrationId]
  );
  const reg = regRes.rows[0];
  if (!reg) return { cancelledJobs: 0 };

  let downlineId: number | null = null;
  if (reg.lead_id) {
    const leadRes = await runner.query<{ assigned_downline_id: number | null }>(
      'SELECT assigned_downline_id FROM leads WHERE id = $1 LIMIT 1',
      [reg.lead_id]
    );
    downlineId = leadRes.rows[0]?.assigned_downline_id ?? null;

    await runner.query(
      `UPDATE leads
       SET booking_status = CASE WHEN webinar_id = $2 THEN 'lead' ELSE booking_status END,
           booking_cancelled_at = CASE WHEN webinar_id = $2 THEN NOW() ELSE booking_cancelled_at END,
           nudge_cancelled_at = COALESCE(nudge_cancelled_at, NOW())
       WHERE id = $1`,
      [reg.lead_id, reg.webinar_id]
    );
  }

  const cancelledJobs = await cancelBookingRemindersForLead(reg.lead_id ?? 0, reason, {
    runner,
    webinarRegistrationId: reg.id,
    webinarId: reg.webinar_id,
    downlineId,
  });

  return { cancelledJobs };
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
  const getEnv = deps.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const cancelledJobs = await cancelBookingRemindersForLead(input.lead.id, 'booking_rescheduled', {
    runner,
  });

  await runner.query(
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
      input.newJoinUrl,
      input.eventName || 'Personal 1-on-1 Call',
      input.lead.id,
    ]
  );

  const epochSec = Math.floor(Date.parse(input.newStartUtc) / 1000);
  const outcome = await handlePostBookingNotifications(
    {
      bookingType: 'cal_id',
      lead: input.lead,
      downlineId: input.downlineId,
      eventName: input.eventName || 'Personal 1-on-1 Call',
      eventStartUtc: input.newStartUtc,
      leadJoinUrl: input.newJoinUrl,
      dlJoinUrl: input.newJoinUrl,
      bookingRef: `CAL-${input.calBookingUid || input.lead.id}`,
      bookingKeySuffix: `cal:${input.calBookingUid || 'default'}:resched:${epochSec || nowIso}`,
      isReschedule: true,
    },
    deps
  );

  return {
    cancelledJobs,
    scheduledJobs: outcome.remindersScheduled,
  };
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
  },
  deps: BookingNotificationDeps = {}
): Promise<{
  skipped: boolean;
  cancelledJobs: number;
  scheduledJobs: number;
  leadConfirmed: boolean;
  dlConfirmed: boolean;
}> {
  const parsedNewStartMs = Date.parse(input.newStartUtc);
  if (!Number.isFinite(parsedNewStartMs)) {
    return {
      skipped: true,
      cancelledJobs: 0,
      scheduledJobs: 0,
      leadConfirmed: false,
      dlConfirmed: false,
    };
  }
  const normalizedNewStartUtc = new Date(parsedNewStartMs).toISOString();
  const newEpochSec = Math.floor(parsedNewStartMs / 1000);

  const runner = deps.runner ?? getPool();
  let previousStartIso: string | null = null;
  if (input.previousStartIso !== undefined) {
    const parsedPrevMs = input.previousStartIso ? Date.parse(input.previousStartIso) : NaN;
    previousStartIso = Number.isFinite(parsedPrevMs) ? new Date(parsedPrevMs).toISOString() : null;
  } else {
    const existingRegRes = await runner.query<{
      status: string;
      cancelled_at: string | Date | null;
      webinar_start_utc: string | Date | null;
    }>(
      `SELECT COALESCE(status, 'confirmed') AS status, cancelled_at, webinar_start_utc
       FROM webinar_registrations WHERE id = $1 LIMIT 1`,
      [input.registrationId]
    );
    const existingStart = existingRegRes.rows[0]?.webinar_start_utc;
    const parsedPrevMs = existingStart ? new Date(existingStart).getTime() : NaN;
    previousStartIso = Number.isFinite(parsedPrevMs) ? new Date(parsedPrevMs).toISOString() : null;
  }

  if (
    input.skipIfUnchanged !== false &&
    previousStartIso &&
    previousStartIso === normalizedNewStartUtc
  ) {
    return {
      skipped: true,
      cancelledJobs: 0,
      scheduledJobs: 0,
      leadConfirmed: false,
      dlConfirmed: false,
    };
  }

  const dl = await loadActiveDownlineForNotification(input.downlineId, runner);

  let cancelledJobs = await cancelBookingRemindersForLead(
    input.lead.id,
    'webinar_rescheduled',
    {
      runner,
      webinarRegistrationId: input.registrationId,
      webinarId: input.webinarId,
      downlineId: dl?.id ?? null,
    }
  );

  await runner.query(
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

  // If the DL had a T-60m reminder for the previous start time and zero confirmed
  // registrations remain at that old start time, cancel the superseded DL reminder.
  const prevEpochSec = previousStartIso ? Math.floor(Date.parse(previousStartIso) / 1000) : 0;
  if (dl && prevEpochSec > 0 && prevEpochSec !== newEpochSec) {
    const remainingAtOldStartRes = await runner.query<{ remaining_at_start: string | number }>(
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
      const oldDlRes = await runner.query<{ id: number }>(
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

  const outcome = await handlePostBookingNotifications(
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
    deps
  );

  return {
    skipped: false,
    cancelledJobs,
    scheduledJobs: outcome.remindersScheduled,
    leadConfirmed: outcome.leadConfirmed,
    dlConfirmed: outcome.dlConfirmed,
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
