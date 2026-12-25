import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  getSavedFunnelSettings,
  type MatchedLeadBookingRow,
  parseBrowserEnv,
  query,
  type QueryRunner,
  resolveLeadBookingRouting,
  withTransaction,
} from './db.ts';
import {
  acquirePhoneLifecycleLock,
  applyCalIdRescheduleInTx,
  applyWebinarRescheduleInTx,
  type BookingNotificationDeps,
  cancelCalIdBookingAndReminders,
  cancelPendingLeadNudges,
  dispatchPersistedPostBookingJobs,
  formatIstEventDateTime,
  type PersistedPostBookingJobs,
  prepareAndPersistPostBookingJobs,
  sanitizeDlWebinarJoinUrl,
} from './notificationScheduler.ts';
import { updateLeadLastMeaningfulInteraction } from './privacyInteraction.ts';
import {
  collectWebhookRecords,
  safeHttpUrl,
  webhookText,
} from './webhookUtils.ts';
import {
  buildWebinarJoinUrl,
  createWebinarJoinToken,
  extractWebinarStartUtc,
  fetchSeriesFutureOccurrences,
  fetchWebinarOccurrenceMetadata,
  getWebinarGgToken,
  inviteWebinarAttendee,
  isValidWebinarOccurrenceId,
} from './webinarGg.ts';

export function secretsMatch(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return (
    expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  );
}

export function firstHeaderOrQueryValue(value: unknown): string {
  if (Array.isArray(value)) return String(value[0] || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

export function verifyCalIdSignature(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string
): boolean {
  const cleanedSignature = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!cleanedSignature) return false;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();
  return secretsMatch(expectedHex, cleanedSignature);
}

export function formatBookingReminderTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date);
  return `${formatted} IST`;
}

export function normalizeWebinarGgSlotId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'webinar.gg' && host !== 'www.webinar.gg') return null;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  }
  pathPart = pathPart.replace(/\/+$/, '');
  if (!pathPart.startsWith('/')) pathPart = `/${pathPart}`;
  if (
    pathPart === '/' ||
    pathPart.includes('..') ||
    !/^\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(pathPart)
  ) {
    return null;
  }
  return pathPart;
}

function extractWebinarGgJoinUrl(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const dataObj =
    obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
  const inviteesArr = Array.isArray(obj.invitees)
    ? obj.invitees
    : dataObj && Array.isArray(dataObj.invitees)
      ? dataObj.invitees
      : null;
  const firstInvitee =
    inviteesArr && inviteesArr[0] && typeof inviteesArr[0] === 'object'
      ? (inviteesArr[0] as Record<string, unknown>)
      : null;
  const candidates = [
    obj.joinUrl,
    obj.join_url,
    obj.url,
    dataObj?.joinUrl,
    dataObj?.join_url,
    dataObj?.url,
    firstInvitee?.joinUrl,
    firstInvitee?.join_url,
    firstInvitee?.url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

export interface FunnelConfigForBooking {
  CAL_ID_URL: string;
  WEBINAR_GG_URL: string;
  WEBINAR_GG_SERIES_ID: string;
  WEBINAR_GG_SLOT_1_ID: string;
  WEBINAR_GG_SLOT_1_LABEL: string;
  WEBINAR_GG_SLOT_2_ID: string;
  WEBINAR_GG_SLOT_2_LABEL: string;
}

export interface CalIdWebhookDeps {
  getWebhookSecret?: () => string | undefined;
  isProduction?: () => boolean;
  queryFn?: typeof query;
  withTransactionFn?: typeof withTransaction;
  getPublicFunnelConfigFn?: () => Promise<FunnelConfigForBooking>;
  cancelCalIdBookingFn?: typeof cancelCalIdBookingAndReminders;
  cancelRunner?: QueryRunner;
  notifyRunner?: QueryRunner;
  persistPostBookingJobsFn?: typeof prepareAndPersistPostBookingJobs;
  applyCalIdRescheduleInTxFn?: typeof applyCalIdRescheduleInTx;
  dispatchPostBookingJobsFn?: typeof dispatchPersistedPostBookingJobs;
  sendWhatsAppNotification?: BookingNotificationDeps['sendWhatsAppNotification'];
  sendTelegramNotification?: BookingNotificationDeps['sendTelegramNotification'];
  checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  disablePostCommitDispatch?: boolean;
  onBeforeTxCommit?: () => Promise<void>;
}

/**
 * Dependency-injectable Cal.id webhook handler (`POST /api/webhooks/cal-id`).
 * Persists booking confirmations and reminders atomically INSIDE the same
 * phone-locked transaction as the booking update, then dispatches persisted jobs
 * post-commit via their durable job IDs.
 */
export function createCalIdWebhookHandler(deps: CalIdWebhookDeps = {}) {
  const getWebhookSecret = deps.getWebhookSecret ?? (() => process.env.CAL_ID_WEBHOOK_SECRET);
  const isProduction = deps.isProduction ?? (() => process.env.NODE_ENV === 'production');
  const queryFn = deps.queryFn ?? query;
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const getConfigFn =
    deps.getPublicFunnelConfigFn ??
    (async () => ({
      CAL_ID_URL: 'https://cal.id/rajivmehta/bizopp-meeting',
      WEBINAR_GG_URL: 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto',
      WEBINAR_GG_SERIES_ID: '',
      WEBINAR_GG_SLOT_1_ID: '',
      WEBINAR_GG_SLOT_1_LABEL: 'Today at 7:00 PM IST',
      WEBINAR_GG_SLOT_2_ID: '',
      WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow at 11:00 AM IST',
    }));
  const cancelCalIdBookingFn = deps.cancelCalIdBookingFn ?? cancelCalIdBookingAndReminders;
  const persistPostBookingJobsFn = deps.persistPostBookingJobsFn ?? prepareAndPersistPostBookingJobs;
  const applyCalIdRescheduleInTxFn = deps.applyCalIdRescheduleInTxFn ?? applyCalIdRescheduleInTx;
  const dispatchPostBookingJobsFn = deps.dispatchPostBookingJobsFn ?? dispatchPersistedPostBookingJobs;

  return async function handleCalIdWebhook(req: Request, res: Response): Promise<void> {
    const records = collectWebhookRecords(req.body);
    const event = webhookText(records.slice(0, 3), ['triggerEvent', 'event', 'type']);
    const normalizedEvent = event.toUpperCase().replace(/[\s.-]+/g, '_');

    const configuredSecret = (getWebhookSecret() || '').trim();
    if (!configuredSecret && isProduction()) {
      res.status(503).json({ error: 'CAL_ID_WEBHOOK_SECRET is not configured.' });
      return;
    }
    if (configuredSecret) {
      const rawBodyCandidate = (req as { rawBody?: Buffer }).rawBody;
      const rawBody = Buffer.isBuffer(rawBodyCandidate)
        ? rawBodyCandidate
        : Buffer.from(
            typeof req.body === 'string'
              ? req.body
              : req.body && typeof req.body === 'object'
                ? JSON.stringify(req.body)
                : '',
            'utf8'
          );

      const signatureHeader = firstHeaderOrQueryValue(req.headers['x-cal-signature-256']);
      const directSecret =
        firstHeaderOrQueryValue(req.headers['x-webhook-secret']) ||
        firstHeaderOrQueryValue(req.headers['x-cal-id-secret']) ||
        firstHeaderOrQueryValue(req.query.secret);

      if (signatureHeader) {
        if (!verifyCalIdSignature(rawBody, signatureHeader, configuredSecret)) {
          res.status(401).json({ error: 'Invalid Cal ID webhook secret.' });
          return;
        }
      } else if (directSecret) {
        if (!secretsMatch(configuredSecret, directSecret)) {
          res.status(401).json({ error: 'Invalid Cal ID webhook secret.' });
          return;
        }
      } else if (normalizedEvent === 'PING') {
        console.info(
          '[Cal ID Webhook] Unsigned PING test event received without x-cal-signature-256; returning 200 ok.'
        );
        res.status(200).json({ ok: true });
        return;
      } else {
        res.status(401).json({ error: 'Invalid Cal ID webhook secret.' });
        return;
      }
    }

    const isCalCreated = !normalizedEvent || normalizedEvent.includes('BOOKING_CREATED');
    const isCalRescheduled =
      normalizedEvent.includes('BOOKING_RESCHEDULED') ||
      normalizedEvent.includes('BOOKING_UPDATED');
    const isCalCancelled =
      normalizedEvent.includes('BOOKING_CANCELLED') ||
      normalizedEvent.includes('BOOKING_CANCELED') ||
      normalizedEvent.includes('BOOKING_REJECTED');

    if (!isCalCreated && !isCalRescheduled && !isCalCancelled) {
      res.status(200).json({ ok: true });
      return;
    }

    const phoneRaw = webhookText(records, [
      'phone',
      'phoneNumber',
      'phone_number',
      'whatsappPhone',
      'whatsapp_phone',
      'waId',
      'attendeePhone',
      'attendee_phone',
    ]);
    const phoneDigits = phoneRaw.replace(/\D/g, '');
    const attendeeName = webhookText(records, [
      'attendeeName',
      'attendee_name',
      'fullName',
      'full_name',
      'name',
    ]);
    const firstName = webhookText(records, ['firstName', 'first_name']);
    const lastName = webhookText(records, ['lastName', 'last_name']);
    const name = attendeeName || [firstName, lastName].filter(Boolean).join(' ');
    const attendeeEmail = webhookText(records, ['email', 'attendeeEmail', 'attendee_email']).toLowerCase();
    const eventTitle =
      webhookText(records, ['title', 'eventTitle', 'event_title', 'eventType']) ||
      'Personal 1-on-1 Call';
    const startRaw = webhookText(records, [
      'startTime',
      'start_time',
      'startAt',
      'start_at',
      'scheduledStart',
      'scheduled_start',
      'dateTime',
      'datetime',
    ]);
    const parsedStart = startRaw ? new Date(startRaw) : null;
    const appointmentStart =
      parsedStart && Number.isFinite(parsedStart.getTime()) ? parsedStart.toISOString() : null;
    const joinCandidate = webhookText(records, [
      'meetingUrl',
      'meeting_url',
      'joinUrl',
      'join_url',
      'videoCallUrl',
      'video_call_url',
    ]);
    const joinUrl = safeHttpUrl(joinCandidate, '');
    const bookingUid = webhookText(records, [
      'uid',
      'bookingUid',
      'booking_uid',
      'bookingId',
      'booking_id',
    ]);
    const rescheduleUid = webhookText(records, [
      'rescheduleUid',
      'rescheduledFromUid',
      'reschedule_uid',
    ]);

    let matchedLead: MatchedLeadBookingRow | undefined;
    const lookupUid = rescheduleUid || bookingUid;
    if (lookupUid) {
      const uidRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                cal_booking_uid, appointment_start_at, appointment_join_url,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE cal_booking_uid = $1
         ORDER BY id DESC LIMIT 1`,
        [lookupUid]
      );
      matchedLead = uidRes.rows[0];
    }
    if (!matchedLead && phoneDigits.length >= 7) {
      const lastTen = phoneDigits.slice(-10);
      const phoneRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                cal_booking_uid, appointment_start_at, appointment_join_url,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), length($1)) = $1
         ORDER BY id DESC LIMIT 1`,
        [lastTen]
      );
      matchedLead = phoneRes.rows[0];
    }
    if (!matchedLead && name) {
      const nameRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                cal_booking_uid, appointment_start_at, appointment_join_url,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE lower(name) = lower($1)
         ORDER BY id DESC LIMIT 1`,
        [name]
      );
      matchedLead = nameRes.rows[0];
    }

    if (!matchedLead) {
      res.status(200).json({ ok: true });
      return;
    }

    if (isCalCancelled) {
      await cancelCalIdBookingFn(
        {
          leadId: matchedLead.id,
          reason: normalizedEvent ? normalizedEvent.toLowerCase() : 'cal_id_booking_cancelled',
        },
        deps.cancelRunner
      );
      res.status(200).json({ ok: true, cancelled: true });
      return;
    }

    const bookingFallbackUrl =
      joinUrl || matchedLead.appointment_join_url || (await getConfigFn()).CAL_ID_URL;
    const effectiveLeadForNotify = {
      ...matchedLead,
      email: attendeeEmail || matchedLead.email || null,
    };

    const now = new Date((deps.getNowMs ?? Date.now)()).toISOString();
    const txOut = await withTransactionFn(async (client) => {
      // Acquire normalized-phone advisory lock FIRST inside the Cal.id booking tx.
      const leadPhoneKey = await acquirePhoneLifecycleLock(client, matchedLead!.phone);

      // Re-read authoritative lead state under the phone lock so concurrent updates
      // (e.g., admin status change, cancellation, reschedule, consent withdrawal) are respected.
      const freshLeadRes = await client.query<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                cal_booking_uid, appointment_start_at, appointment_join_url,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE id = $1
         LIMIT 1`,
        [matchedLead!.id]
      );
      const authLead = freshLeadRes.rows[0] ?? matchedLead!;
      const routing = await resolveLeadBookingRouting(client, authLead, now);

      await client.query(
        `UPDATE leads
         SET booking_status = 'booked',
             cal_booking_uid = COALESCE(NULLIF($1::text, ''), cal_booking_uid),
             booked_at = COALESCE(booked_at, $2::text),
             appointment_start_at = COALESCE($3::timestamptz, appointment_start_at),
             appointment_join_url = COALESCE(NULLIF($4::text, ''), appointment_join_url),
             booking_cancelled_at = NULL,
             booking_event_name = COALESCE(NULLIF($10::text, ''), booking_event_name),
             assigned_downline_id = $5,
             downline_slot = $6,
             assignment_source = $7,
             downline_counted = CASE WHEN $8::boolean THEN 1 ELSE downline_counted END,
             reminder_24h_sent = CASE WHEN $11::boolean THEN FALSE ELSE reminder_24h_sent END,
             reminder_1h_sent = CASE WHEN $11::boolean THEN FALSE ELSE reminder_1h_sent END
         WHERE id = $9`,
        [
          bookingUid,
          now,
          appointmentStart,
          joinUrl,
          routing.finalDownlineId,
          routing.finalSlotNumber,
          routing.finalSource,
          routing.shouldIncrementCount,
          authLead.id,
          eventTitle,
          isCalRescheduled &&
            Boolean(appointmentStart) &&
            (authLead.appointment_start_at
              ? new Date(authLead.appointment_start_at).toISOString()
              : null) !== appointmentStart,
        ]
      );
      await updateLeadLastMeaningfulInteraction(
        {
          leadId: authLead.id,
          eventAt: now,
          source: isCalRescheduled ? 'booking_rescheduled' : 'booking_created',
        },
        client
      );

      const previousStartIso = authLead.appointment_start_at
        ? new Date(authLead.appointment_start_at).toISOString()
        : null;
      const isScheduleChanged =
        isCalRescheduled &&
        Boolean(appointmentStart) &&
        previousStartIso !== appointmentStart;

      const effectiveAuthLead = {
        ...authLead,
        email: attendeeEmail || authLead.email || effectiveLeadForNotify.email,
      };

      let persistedJobs: PersistedPostBookingJobs;
      if (isScheduleChanged && appointmentStart) {
        const reschedOut = await applyCalIdRescheduleInTxFn(
          {
            lead: effectiveAuthLead,
            downlineId: routing.finalDownlineId,
            calBookingUid: bookingUid || authLead.cal_booking_uid || null,
            newStartUtc: appointmentStart,
            newJoinUrl: bookingFallbackUrl,
            eventName: eventTitle,
            skipLeadRowUpdate: true,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
          }
        );
        persistedJobs = reschedOut.persisted;
      } else {
        await cancelPendingLeadNudges(
          authLead.id,
          'booking_confirmed',
          client,
          leadPhoneKey,
          { lockAlreadyHeld: true }
        );
        const bookingTimeLabel = appointmentStart
          ? formatBookingReminderTime(appointmentStart)
          : startRaw || 'Confirmed';
        persistedJobs = await persistPostBookingJobsFn(
          {
            bookingType: 'cal_id',
            lead: effectiveAuthLead,
            downlineId: routing.finalDownlineId,
            eventName: eventTitle,
            eventStartUtc: appointmentStart,
            fallbackTimeLabel: bookingTimeLabel,
            leadJoinUrl: bookingFallbackUrl,
            dlJoinUrl: bookingFallbackUrl,
            bookingRef: `CAL-${bookingUid || authLead.id}`,
            bookingKeySuffix: `cal:${bookingUid || 'default'}`,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
            lockAlreadyHeld: true,
          }
        );
      }

      if (deps.onBeforeTxCommit) {
        await deps.onBeforeTxCommit();
      }

      return { routing, persistedJobs };
    });

    if (!deps.disablePostCommitDispatch) {
      void dispatchPostBookingJobsFn(txOut.persistedJobs, {
        runner: deps.notifyRunner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        sendTelegramNotification: deps.sendTelegramNotification,
        checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
        getNowMs: deps.getNowMs,
        getEnv: deps.getEnv,
      }).catch((err) => {
        console.warn(
          '[CalID Webhook] Post-commit notification dispatch failed (durable jobs retained for cron):',
          (err as Error).message
        );
      });
    }

    res.status(200).json({ ok: true });
  };
}

export interface LegacyWebinarRegisterDeps {
  queryFn?: typeof query;
  withTransactionFn?: typeof withTransaction;
  getPublicFunnelConfigFn?: () => Promise<FunnelConfigForBooking>;
  getSavedFunnelSettingsFn?: typeof getSavedFunnelSettings;
  getToken?: typeof getWebinarGgToken;
  fetchSeriesFutureOccurrencesFn?: typeof fetchSeriesFutureOccurrences;
  createWebinarJoinTokenFn?: typeof createWebinarJoinToken;
  inviteWebinarAttendeeFn?: typeof inviteWebinarAttendee;
  fetchWebinarOccurrenceMetadataFn?: typeof fetchWebinarOccurrenceMetadata;
  notifyRunner?: QueryRunner;
  persistPostBookingJobsFn?: typeof prepareAndPersistPostBookingJobs;
  applyWebinarRescheduleInTxFn?: typeof applyWebinarRescheduleInTx;
  dispatchPostBookingJobsFn?: typeof dispatchPersistedPostBookingJobs;
  sendWhatsAppNotification?: BookingNotificationDeps['sendWhatsAppNotification'];
  sendTelegramNotification?: BookingNotificationDeps['sendTelegramNotification'];
  checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  disablePostCommitDispatch?: boolean;
  onBeforeTxCommit?: () => Promise<void>;
}

/**
 * Dependency-injectable legacy Webinar.gg registration handler mounted on BOTH
 * `POST /api/webinar-register` and `POST /api/webinar/register`.
 * Persists booking confirmations and reminders INSIDE the same phone-locked
 * transaction as the lead and registration writes, then dispatches persisted jobs
 * post-commit via their durable job IDs.
 */
export function createLegacyWebinarRegisterHandler(deps: LegacyWebinarRegisterDeps = {}) {
  const queryFn = deps.queryFn ?? query;
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const getConfigFn =
    deps.getPublicFunnelConfigFn ??
    (async () => ({
      CAL_ID_URL: 'https://cal.id/rajivmehta/bizopp-meeting',
      WEBINAR_GG_URL: 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto',
      WEBINAR_GG_SERIES_ID: '',
      WEBINAR_GG_SLOT_1_ID: '',
      WEBINAR_GG_SLOT_1_LABEL: 'Today at 7:00 PM IST',
      WEBINAR_GG_SLOT_2_ID: '',
      WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow at 11:00 AM IST',
    }));
  const getSavedSettingsFn = deps.getSavedFunnelSettingsFn ?? getSavedFunnelSettings;
  const getToken = deps.getToken ?? getWebinarGgToken;
  const fetchSeriesFn = deps.fetchSeriesFutureOccurrencesFn ?? fetchSeriesFutureOccurrences;
  const createJoinTokenFn = deps.createWebinarJoinTokenFn ?? createWebinarJoinToken;
  const inviteAttendeeFn = deps.inviteWebinarAttendeeFn ?? inviteWebinarAttendee;
  const fetchOccMetaFn = deps.fetchWebinarOccurrenceMetadataFn ?? fetchWebinarOccurrenceMetadata;
  const persistPostBookingJobsFn = deps.persistPostBookingJobsFn ?? prepareAndPersistPostBookingJobs;
  const applyWebinarRescheduleInTxFn = deps.applyWebinarRescheduleInTxFn ?? applyWebinarRescheduleInTx;
  const dispatchPostBookingJobsFn = deps.dispatchPostBookingJobsFn ?? dispatchPersistedPostBookingJobs;

  return async function handleLegacyWebinarRegister(req: Request, res: Response): Promise<void> {
    const body = (req.body || {}) as Record<string, unknown>;
    const rawWebinarIdParam =
      typeof body.webinarId === 'string' ? body.webinarId.trim() : '';
    const slot = typeof body.slot === 'string' ? body.slot.trim() : '';
    const isDynamicMode = Boolean(rawWebinarIdParam);

    if (!isDynamicMode && slot !== 'slot_1' && slot !== 'slot_2') {
      res.status(400).json({ error: 'webinarId or slot (slot_1/slot_2) is required.' });
      return;
    }

    if (isDynamicMode && !isValidWebinarOccurrenceId(rawWebinarIdParam)) {
      res.status(400).json({ error: 'Invalid webinarId format.' });
      return;
    }

    const rawLeadId =
      typeof body.leadId === 'number'
        ? body.leadId
        : typeof body.leadId === 'string'
          ? parseInt(body.leadId, 10)
          : NaN;
    const leadIdInput = Number.isInteger(rawLeadId) && rawLeadId > 0 ? rawLeadId : null;
    const sessionIdInput =
      typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 80) : '';
    const rawName = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
    const rawFirstName =
      typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 80) : '';
    const rawLastName =
      typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 80) : '';
    const rawPhone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 32) : '';
    const rawEmail = typeof body.email === 'string' ? body.email.trim().slice(0, 180) : '';

    if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const config = await getConfigFn();
    const apiToken = getToken();
    if (!apiToken) {
      res.status(503).json({
        error: 'Webinar registration is temporarily unavailable (missing API token).',
      });
      return;
    }

    let matchedLead: MatchedLeadBookingRow | undefined;
    if (leadIdInput !== null) {
      const idRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE id = $1
         LIMIT 1`,
        [leadIdInput]
      );
      matchedLead = idRes.rows[0];
    }

    const inputPhoneDigits = rawPhone.replace(/\D/g, '');
    if (!matchedLead && inputPhoneDigits.length >= 7) {
      const lastTen = inputPhoneDigits.slice(-10);
      const phoneRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE $1
         ORDER BY id DESC LIMIT 1`,
        [`%${lastTen}`]
      );
      matchedLead = phoneRes.rows[0];
    }

    if (!matchedLead && sessionIdInput) {
      const sessRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE session_id = $1
         ORDER BY id DESC LIMIT 1`,
        [sessionIdInput]
      );
      matchedLead = sessRes.rows[0];
    }

    const combinedBodyName = [rawFirstName, rawLastName].filter(Boolean).join(' ');
    const effectiveName = rawName || combinedBodyName || matchedLead?.name || '';
    if (!effectiveName) {
      res.status(400).json({ error: 'Prospect name is required to reserve a webinar seat.' });
      return;
    }

    const nameParts = effectiveName.split(/\s+/).filter(Boolean);
    const firstName = rawFirstName || nameParts[0];
    const lastName =
      rawLastName || (nameParts.length > 1 ? nameParts.slice(1).join(' ') : 'Attendee');

    const phoneDigits = inputPhoneDigits || (matchedLead?.phone || '').replace(/\D/g, '');
    const effectiveEmail = rawEmail || (matchedLead?.email || '').trim();
    const resolvedEmail = effectiveEmail || `${phoneDigits || 'prospect'}@crestline-lead.local`;

    let joinToken: string | null = null;
    let joinUrl: string | null = null;
    let inviteAccepted = false;
    let slotLabel = '';
    let storedSlotValue = slot || 'series';
    let storedWebinarId = '';
    let matchedTitle = 'Live Training Webinar';
    let matchedDateTime: string | null = null;
    let matchedTimezone: string | null = null;
    let hasConfiguredStaticLabel = false;

    if (isDynamicMode) {
      if (!config.WEBINAR_GG_SERIES_ID) {
        res.status(400).json({
          error: 'Webinar recurring series is not configured yet. Please contact support.',
        });
        return;
      }

      let seriesData: Awaited<ReturnType<typeof fetchSeriesFutureOccurrences>>;
      try {
        seriesData = await fetchSeriesFn(config.WEBINAR_GG_SERIES_ID);
      } catch (err) {
        console.warn('[Webinar.gg Series] Fetch failed:', (err as Error).message);
        res.status(502).json({
          error: 'Could not reach Webinar.gg to verify your selected session. Please try again.',
        });
        return;
      }

      let matchedOcc = seriesData.occurrences.find((occ) => occ.webinarId === rawWebinarIdParam);
      if (!matchedOcc) {
        try {
          seriesData = await fetchSeriesFn(config.WEBINAR_GG_SERIES_ID, {
            bypassCache: true,
          });
          matchedOcc = seriesData.occurrences.find((occ) => occ.webinarId === rawWebinarIdParam);
        } catch {
          matchedOcc = undefined;
        }
      }

      if (!matchedOcc) {
        res.status(400).json({
          error: 'That webinar session is no longer upcoming. Please refresh and pick another time.',
        });
        return;
      }

      try {
        joinToken = await createJoinTokenFn({
          webinarId: matchedOcc.webinarId,
          firstName,
          lastName,
          email: resolvedEmail,
          phone: phoneDigits,
        });
        joinUrl = buildWebinarJoinUrl(matchedOcc.url, joinToken);
      } catch (err) {
        console.warn('[Webinar.gg Join Token] Request failed:', (err as Error).message);
        res.status(502).json({
          error: 'Could not complete Webinar.gg registration. Please try again shortly.',
        });
        return;
      }

      try {
        await inviteAttendeeFn({
          webinarId: matchedOcc.webinarId,
          firstName,
          lastName,
          email: resolvedEmail,
        });
        inviteAccepted = true;
      } catch (err) {
        console.warn(`[Webinar.gg Invite] Request failed for ${matchedOcc.webinarId}:`, (err as Error).message);
      }

      storedWebinarId = matchedOcc.webinarId;
      storedSlotValue =
        seriesData.occurrences[0]?.webinarId === matchedOcc.webinarId
          ? 'slot_1'
          : seriesData.occurrences[1]?.webinarId === matchedOcc.webinarId
            ? 'slot_2'
            : 'series';
      matchedDateTime = matchedOcc.dateTime;
      matchedTimezone = matchedOcc.timezone;
      slotLabel = new Date(matchedOcc.dateTime).toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: matchedOcc.timezone || 'UTC',
        timeZoneName: 'short',
      });
    } else {
      const rawWebinarId =
        slot === 'slot_1' ? config.WEBINAR_GG_SLOT_1_ID : config.WEBINAR_GG_SLOT_2_ID;
      slotLabel =
        slot === 'slot_1' ? config.WEBINAR_GG_SLOT_1_LABEL : config.WEBINAR_GG_SLOT_2_LABEL;
      const savedSettings = await getSavedSettingsFn();
      hasConfiguredStaticLabel = Boolean(
        slot === 'slot_1'
          ? (savedSettings.webinar_gg_slot_1_label || process.env.WEBINAR_GG_SLOT_1_LABEL || '').trim()
          : (savedSettings.webinar_gg_slot_2_label || process.env.WEBINAR_GG_SLOT_2_LABEL || '').trim()
      );

      const webinarPath = normalizeWebinarGgSlotId(rawWebinarId);
      if (!webinarPath) {
        res.status(400).json({
          error: 'This webinar time slot is not configured yet. Please try another option.',
        });
        return;
      }

      const webinarId = webinarPath.split('/').filter(Boolean).pop() || '';
      if (!isValidWebinarOccurrenceId(webinarId)) {
        res.status(400).json({
          error: 'This webinar time slot has an invalid Webinar.gg ID. Please try another option.',
        });
        return;
      }

      let invitePayload: unknown = null;
      try {
        invitePayload = await inviteAttendeeFn({
          webinarId,
          firstName,
          lastName,
          email: resolvedEmail,
        });
        inviteAccepted = true;
      } catch (err) {
        console.warn(`[Webinar.gg Invite] Request failed for ${webinarId}:`, (err as Error).message);
      }

      joinUrl = extractWebinarGgJoinUrl(invitePayload);
      storedWebinarId = webinarId;

      const inviteStartUtc = extractWebinarStartUtc(invitePayload);
      const occMeta = inviteStartUtc ? null : await fetchOccMetaFn(webinarId);
      const resolvedStartUtc = inviteStartUtc || occMeta?.startUtc || null;

      if (occMeta?.title) {
        matchedTitle = occMeta.title;
      }
      if (!joinUrl && occMeta?.url) {
        joinUrl = occMeta.url;
      }

      if (resolvedStartUtc) {
        matchedDateTime = resolvedStartUtc;
        matchedTimezone = occMeta?.timezone || 'Asia/Kolkata';
        slotLabel = formatIstEventDateTime(resolvedStartUtc);
      } else {
        console.warn(
          `[WebinarRegister] No authoritative start time available for static webinarId=${webinarId}; skipping reminder scheduling.`
        );
      }
    }

    const now = new Date((deps.getNowMs ?? Date.now)()).toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead?.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);

    const txBookingResult = await withTransactionFn(async (client) => {
      let finalDownlineId: number | null = matchedLead?.assigned_downline_id ?? null;
      let leadPhoneKey: string | null = null;
      let registrationId: number | null = null;
      let previousStartIso: string | null = null;
      let persistedJobs: PersistedPostBookingJobs | null = null;

      if (matchedLead) {
        leadPhoneKey = await acquirePhoneLifecycleLock(client, matchedLead.phone);
        const freshLeadRes = await client.query<MatchedLeadBookingRow>(
          `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                  assigned_downline_id, assignment_source, downline_counted,
                  utm_source, utm_campaign, utm_content, ref_id,
                  whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
           FROM leads
           WHERE id = $1
           LIMIT 1`,
          [matchedLead.id]
        );
        const authLead = freshLeadRes.rows[0] ?? matchedLead;
        const routing = await resolveLeadBookingRouting(client, authLead, now);
        finalDownlineId = routing.finalDownlineId;

        await client.query(
          `UPDATE leads
           SET booking_status = CASE WHEN booking_status = 'lead' THEN 'booked' ELSE booking_status END,
               booked_at = COALESCE(booked_at, $1::text),
               booking_cancelled_at = NULL,
               booking_event_name = $9,
               webinar_slot = $2,
               webinar_id = $3,
               assigned_downline_id = $4,
               downline_slot = $5,
               assignment_source = $6,
               downline_counted = CASE WHEN $7::boolean THEN 1 ELSE downline_counted END
           WHERE id = $8`,
          [
            now,
            storedSlotValue,
            storedWebinarId,
            routing.finalDownlineId,
            routing.finalSlotNumber,
            routing.finalSource,
            routing.shouldIncrementCount,
            authLead.id,
            matchedTitle,
          ]
        );
        await updateLeadLastMeaningfulInteraction(
          {
            leadId: authLead.id,
            eventAt: now,
            source: 'webinar_registered',
          },
          client
        );

        if (storedWebinarId) {
          const existingRegRes = await client.query<{
            id: number;
            webinar_start_utc: Date | string | null;
          }>(
            `SELECT id, webinar_start_utc FROM webinar_registrations
             WHERE webinar_id = $1 AND email = $2
             LIMIT 1`,
            [storedWebinarId, resolvedEmail.toLowerCase()]
          );
          if (existingRegRes.rows[0]?.webinar_start_utc) {
            previousStartIso = new Date(existingRegRes.rows[0].webinar_start_utc).toISOString();
          }

          const regStatus = matchedDateTime ? 'confirmed' : 'pending_schedule';
          const regRes = await client.query<{ id: number }>(
            `INSERT INTO webinar_registrations (
              lead_id, session_id, webinar_id, webinar_title, webinar_start_utc,
              webinar_url, email, phone, full_name, status, cancelled_at
            ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, NULL)
            ON CONFLICT (webinar_id, email) DO UPDATE SET
              lead_id = EXCLUDED.lead_id,
              session_id = EXCLUDED.session_id,
              webinar_title = EXCLUDED.webinar_title,
              webinar_start_utc = COALESCE(EXCLUDED.webinar_start_utc, webinar_registrations.webinar_start_utc),
              webinar_url = CASE WHEN EXCLUDED.webinar_url <> '' THEN EXCLUDED.webinar_url ELSE webinar_registrations.webinar_url END,
              phone = EXCLUDED.phone,
              full_name = EXCLUDED.full_name,
              status = CASE
                WHEN COALESCE(EXCLUDED.webinar_start_utc, webinar_registrations.webinar_start_utc) IS NOT NULL THEN 'confirmed'
                ELSE 'pending_schedule'
              END,
              cancelled_at = NULL
            RETURNING id`,
            [
              authLead.id,
              effectiveSessionId || null,
              storedWebinarId,
              matchedTitle,
              matchedDateTime,
              joinUrl || '',
              resolvedEmail.toLowerCase(),
              phoneDigits || authLead.phone,
              effectiveName,
              regStatus,
            ]
          );
          registrationId = regRes.rows[0]?.id ?? null;
        }

        const leadWithEmail = {
          ...authLead,
          email: effectiveEmail || authLead.email || null,
        };
        const effectiveJoinUrl = joinUrl || config.WEBINAR_GG_URL;
        const startChanged =
          Boolean(matchedDateTime) &&
          Boolean(previousStartIso) &&
          previousStartIso !== new Date(matchedDateTime!).toISOString();

        if (startChanged && registrationId && matchedDateTime) {
          const reschedOut = await applyWebinarRescheduleInTxFn(
            {
              registrationId,
              lead: leadWithEmail,
              downlineId: finalDownlineId,
              webinarId: storedWebinarId,
              webinarTitle: matchedTitle,
              newStartUtc: matchedDateTime,
              newLeadJoinUrl: effectiveJoinUrl,
              previousStartIso,
              bookingRef: `WEB-${storedWebinarId || 'slot'}-${registrationId}`,
              skipIfUnchanged: false,
            },
            client,
            {
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs: deps.getNowMs,
              getEnv: deps.getEnv,
            }
          );
          persistedJobs = reschedOut.persisted;
        } else {
          persistedJobs = await persistPostBookingJobsFn(
            {
              bookingType: 'webinar_gg',
              lead: leadWithEmail,
              downlineId: finalDownlineId,
              eventName: matchedTitle,
              eventStartUtc: matchedDateTime,
              fallbackTimeLabel:
                matchedDateTime || hasConfiguredStaticLabel ? slotLabel : undefined,
              leadJoinUrl: effectiveJoinUrl,
              dlJoinUrl: sanitizeDlWebinarJoinUrl(effectiveJoinUrl),
              bookingRef: `WEB-${storedWebinarId || 'slot'}-${registrationId || authLead.id}`,
              bookingKeySuffix: `webinar:${storedWebinarId || 'slot'}`,
              webinarRegistrationId: registrationId,
              webinarId: storedWebinarId || null,
            },
            client,
            {
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs: deps.getNowMs,
              getEnv: deps.getEnv,
              lockAlreadyHeld: true,
            }
          );
        }
      }

      if (effectiveSessionId) {
        await client.query(
          `INSERT INTO funnel_sessions (
            session_id, utm_source, utm_campaign, utm_content, ref_id,
            browser_env, browser_group, user_agent, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (session_id) DO NOTHING`,
          [
            effectiveSessionId,
            matchedLead?.utm_source || 'direct',
            matchedLead?.utm_campaign || 'unassigned',
            matchedLead?.utm_content || 'default',
            matchedLead?.ref_id || 'DIRECT',
            browser_env,
            browser_group,
            uaHeader.slice(0, 400),
            now,
          ]
        );

        await client.query(
          `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
           VALUES ($1, $2, 'booking_click', $3)
           ON CONFLICT (session_id, event_type) DO NOTHING`,
          [effectiveSessionId, matchedLead?.id ?? null, now]
        );
      }

      if (deps.onBeforeTxCommit) {
        await deps.onBeforeTxCommit();
      }

      return { finalDownlineId, registrationId, previousStartIso, persistedJobs, leadPhoneKey };
    });

    if (txBookingResult.persistedJobs && !deps.disablePostCommitDispatch) {
      void dispatchPostBookingJobsFn(txBookingResult.persistedJobs, {
        runner: deps.notifyRunner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        sendTelegramNotification: deps.sendTelegramNotification,
        checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
        getNowMs: deps.getNowMs,
        getEnv: deps.getEnv,
      }).catch((err) => {
        console.warn(
          '[WebinarRegister] Post-commit booking notification dispatch failed (durable jobs retained for cron):',
          (err as Error).message
        );
      });
    }

    res.json({
      success: true,
      token: joinToken,
      slotLabel,
      joinUrl,
      webinarId: storedWebinarId,
      dateTime: matchedDateTime,
      timezone: matchedTimezone,
      inviteAccepted,
    });
  };
}
