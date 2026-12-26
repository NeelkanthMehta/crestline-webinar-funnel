import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  buildWebinarOperationKey,
  canonicalizeCalIdEventType,
  claimWebinarBookingOpForDispatch,
  claimWebinarOpForLocalFinalization,
  deriveCalIdEventDeliveryId,
  evaluateWebinarOpOwnership,
  findExistingWebinarRegistration,
  findLegacySyntheticWebinarRegistration,
  isCalIdEventIdentityAmbiguous,
  markWebinarBookingOpAccepted,
  markWebinarBookingOpLocalFinalizationPending,
  markWebinarBookingOpPermanentFailure,
  markWebinarBookingOpUncertain,
  persistOrLoadCalIdWebhookEvent,
  prepareOrLoadWebinarBookingOp,
  sha256Hex,
  type CalIdEventPayload,
  type WebinarOpPayload,
} from './bookingOperations.ts';
import {
  finalizeWebinarBookingLocally,
  processPersistedCalIdEvent,
} from './bookingReconciliation.ts';
import {
  getSavedFunnelSettings,
  type MatchedLeadBookingRow,
  normalizePhoneKey,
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
    const phoneKey = normalizePhoneKey(phoneRaw);
    const attendeeName = webhookText(records, [
      'attendeeName',
      'attendee_name',
      'fullName',
      'full_name',
      'name',
    ]);
    const firstName = webhookText(records, ['firstName', 'first_name']);
    const lastName = webhookText(records, ['lastName', 'last_name']);
    const attendeeNameHint = (attendeeName || [firstName, lastName].filter(Boolean).join(' ')).slice(0, 80) || null;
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
    ]) || null;
    const rescheduleUid = webhookText(records, [
      'rescheduleUid',
      'rescheduledFromUid',
      'reschedule_uid',
    ]) || null;
    const providerCreatedAt = webhookText(records.slice(0, 3), ['createdAt', 'created_at']) || null;
    // Only read documented event IDs (NEVER retry delivery headers like x-cal-delivery-id).
    const providerEventId =
      webhookText(records.slice(0, 3), ['eventId', 'event_id', 'webhookEventId']) ||
      firstHeaderOrQueryValue(req.headers['x-cal-event-id']) ||
      null;
    const statusRaw = webhookText(records.slice(0, 3), ['status']) || null;

    const nowIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
    const effectiveNormEvent = canonicalizeCalIdEventType(normalizedEvent);
    const identityAmbiguous = isCalIdEventIdentityAmbiguous({
      bookingUid,
      rescheduleUid,
      providerEventId,
    });
    const deliveryId = deriveCalIdEventDeliveryId({
      normalizedEvent: effectiveNormEvent,
      bookingUid,
      rescheduleUid,
      appointmentStart,
      startRaw: startRaw || null,
      providerCreatedAt,
      providerEventId,
      statusRaw,
    });

    const eventPayload: CalIdEventPayload = {
      kind: 'cal_id_event',
      eventState: identityAmbiguous ? 'ambiguous' : 'pending',
      normalizedEvent: effectiveNormEvent,
      bookingUid,
      rescheduleUid,
      eventTitle: eventTitle.slice(0, 200),
      appointmentStart,
      startRaw: startRaw ? startRaw.slice(0, 80) : null,
      joinUrl: joinUrl || null,
      phoneKey,
      attendeeNameHint,
      attendeeEmailHash: attendeeEmail ? sha256Hex(attendeeEmail, 16) : null,
      providerCreatedAt,
      providerEventId,
      identityAmbiguous,
      matchedLeadId: null,
      manualReconciliation: identityAmbiguous,
      reasonCode: identityAmbiguous ? 'MISSING_EVENT_IDENTITY' : null,
      updatedAtIso: nowIso,
    };

    // 1. Persist authenticated Cal.id event DURABLY before acknowledging receipt!
    // Never return 200 if persistence fails — return controlled 503.
    let persistedEvent: Awaited<ReturnType<typeof persistOrLoadCalIdWebhookEvent>>;
    try {
      persistedEvent = await persistOrLoadCalIdWebhookEvent(
        {
          deliveryId,
          normalizedEvent: effectiveNormEvent,
          phoneKey,
          bookingUid: rescheduleUid || bookingUid,
          payload: eventPayload,
        },
        { query: queryFn }
      );
    } catch (err) {
      console.error('[CalID Webhook] Failed to durably persist authenticated event:', (err as Error).message);
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        ok: false,
        error: 'Unable to durably record booking webhook event. Please retry.',
        code: 'WEBHOOK_PERSISTENCE_UNAVAILABLE',
      });
      return;
    }

    // 2. Deduplicate already-processed, ignored, in-progress, or manual-review deliveries.
    if (!persistedEvent.claimed) {
      const existingState = persistedEvent.payload.eventState || persistedEvent.row.status;
      if (persistedEvent.row.status === 'processed' || persistedEvent.row.status === 'ignored') {
        res.status(200).json({
          ok: true,
          deduplicated: true,
          eventId: persistedEvent.row.id,
        });
        return;
      }
      if (persistedEvent.row.status === 'processing') {
        res.status(200).json({
          ok: true,
          accepted: true,
          deduplicated: true,
          status: 'in_progress',
          eventId: persistedEvent.row.id,
        });
        return;
      }
      res.status(200).json({
        ok: true,
        accepted: true,
        deduplicated: true,
        status: existingState,
        eventId: persistedEvent.row.id,
      });
      return;
    }

    // 3. Process using authoritative matching hierarchy (ZERO name-only matching),
    // ordering/cancel guards, normalized-phone locking, and controlled 55P03 handling.
    const calIdFallbackUrl = (await getConfigFn()).CAL_ID_URL;
    const processOut = await processPersistedCalIdEvent(
      persistedEvent.row.id,
      persistedEvent.payload,
      {
        queryFn,
        withTransactionFn,
        cancelCalIdBookingFn,
        cancelRunner: deps.cancelRunner,
        persistPostBookingJobsFn,
        applyCalIdRescheduleInTxFn,
        checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
        calIdFallbackUrl,
        getNowMs: deps.getNowMs,
        getEnv: deps.getEnv,
        onBeforeTxCommit: deps.onBeforeTxCommit,
        attemptNumber: persistedEvent.row.attempts,
        processingOwner: persistedEvent.processingOwner,
      }
    );

    if (processOut.persistedJobs && !deps.disablePostCommitDispatch) {
      void dispatchPostBookingJobsFn(processOut.persistedJobs, {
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

    res.status(processOut.httpStatus).json(processOut.responseBody);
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
    if (!effectiveEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effectiveEmail)) {
      res.status(400).json({
        error: 'Please enter a valid email address.',
        code: 'EMAIL_REQUIRED',
      });
      return;
    }
    const resolvedEmail = effectiveEmail;

    // Block anonymous legacy webinar registrations lacking a matching lead record
    // (aligned with Option A /api/webinars/register; normal funnel always supplies leadId/sessionId).
    if (!matchedLead) {
      res.status(404).json({
        error: 'Lead record not found for the provided leadId, phone, or sessionId.',
        code: 'LEAD_NOT_FOUND',
      });
      return;
    }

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

    const now = new Date((deps.getNowMs ?? Date.now)()).toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead?.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const phoneKey = normalizePhoneKey(phoneDigits || matchedLead?.phone || '');
    const opRunner = { query: queryFn };
    let opId: number | null = null;
    let opPayload: WebinarOpPayload | null = null;
    let skipExternalCall = false;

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

      const normalizedLeadEmail = resolvedEmail.toLowerCase();
      const sponsorAttr = matchedLead?.sponsor_id || (matchedLead?.assigned_downline_id ? `dl:${matchedLead.assigned_downline_id}` : null);

      // Legacy synthetic-email safeguard: never silently dispatch another external invite
      // if a prior registration exists for this lead/phone with `@crestline-lead.local`.
      const legacySynReg = await findLegacySyntheticWebinarRegistration(
        storedWebinarId,
        phoneKey,
        matchedLead?.id ?? null,
        opRunner
      );
      if (legacySynReg) {
        res.status(409).json({
          error:
            'A legacy webinar registration without a verified email already exists for this session and requires review before sending another invitation.',
          code: 'LEGACY_SYNTHETIC_EMAIL_REVIEW',
          registrationId: legacySynReg.id,
        });
        return;
      }

      // Compatibility guard: honor previously confirmed local `webinar_registrations`
      // created before durable booking operations existed (ZERO duplicate external invite).
      const existingReg = await findExistingWebinarRegistration(storedWebinarId, normalizedLeadEmail, opRunner);
      if (existingReg) {
        if (existingReg.status === 'cancelled' || existingReg.cancelled_at) {
          res.status(409).json({
            error: 'A previous registration for this webinar session was cancelled. Please contact support before re-registering.',
            code: 'BOOKING_PREVIOUSLY_CANCELLED',
            registrationId: existingReg.id,
          });
          return;
        }
        const existingPhoneKey = normalizePhoneKey(existingReg.phone);
        if (existingPhoneKey && phoneKey && existingPhoneKey !== phoneKey) {
          res.status(409).json({
            error: 'This email is already registered for this webinar with conflicting prospect details and requires review.',
            code: 'BOOKING_IDENTITY_CONFLICT',
          });
          return;
        }
        if (
          existingReg.lead_id === null ||
          matchedLead?.id === undefined ||
          existingReg.lead_id !== matchedLead.id
        ) {
          res.status(409).json({
            error: 'A registration for this email and webinar session already exists and cannot be claimed automatically.',
            code: 'BOOKING_ALREADY_OWNED',
            deduplicated: true,
            alreadyRegistered: true,
            token: null,
            joinUrl: null,
            webinarId: storedWebinarId,
          });
          return;
        }
        res.json({
          success: true,
          deduplicated: true,
          alreadyRegistered: true,
          registrationId: existingReg.id,
          token: null,
          slotLabel,
          joinUrl: null,
          webinarId: storedWebinarId,
          dateTime: existingReg.webinar_start_utc ? new Date(existingReg.webinar_start_utc).toISOString() : matchedDateTime,
          timezone: matchedTimezone,
          inviteAccepted: true,
        });
        return;
      }

      const opKey = buildWebinarOperationKey({
        routeMode: 'legacy_dynamic',
        leadId: matchedLead?.id ?? null,
        sessionId: effectiveSessionId || null,
        phoneKey,
        webinarId: storedWebinarId,
        normalizedEmail: normalizedLeadEmail,
      });
      const opEntry = await prepareOrLoadWebinarBookingOp(
        {
          operationKey: opKey,
          phoneKey,
          webinarId: storedWebinarId,
          payload: {
            kind: 'webinar_gg_op',
            routeMode: 'legacy_dynamic',
            opState: 'prepared',
            operationKey: opKey,
            leadId: matchedLead?.id ?? null,
            sessionId: effectiveSessionId || null,
            sponsorAttribution: sponsorAttr,
            webinarId: storedWebinarId,
            webinarSlot: storedSlotValue,
            webinarTitle: matchedTitle,
            webinarStartUtc: matchedDateTime,
            webinarUrl: matchedOcc.url,
            email: normalizedLeadEmail,
            emailHash: sha256Hex(normalizedLeadEmail, 16),
            phoneKey,
            fullName: effectiveName,
            uaHeader: uaHeader.slice(0, 400),
            inviteAccepted: null,
            dispatchOwner: null,
            dispatchStartedAtIso: null,
            externalAcceptedAtIso: null,
            externalHttpStatus: null,
            pendingJoinUrl: null,
            pendingJoinToken: null,
            hasJoinToken: false,
            manualReconciliation: false,
            reasonCode: null,
            updatedAtIso: now,
          },
        },
        opRunner
      );
      opId = opEntry.row.id;
      opPayload = opEntry.payload;

      const ownership = evaluateWebinarOpOwnership({
        existing: opPayload,
        incomingLeadId: matchedLead?.id ?? null,
        incomingPhoneKey: phoneKey,
        incomingSponsorAttribution: sponsorAttr,
      });
      if (ownership.kind === 'erased') {
        res.status(409).json({
          error: 'This booking request cannot be replayed because the prior record was erased.',
          code: 'OPERATION_ERASED',
          operationId: opId,
        });
        return;
      }
      if (ownership.kind === 'conflict_identity') {
        res.status(409).json({
          error: 'This email already has a booking operation for this webinar with conflicting prospect details and requires review.',
          code: 'BOOKING_IDENTITY_CONFLICT',
          operationId: opId,
        });
        return;
      }
      if (ownership.kind === 'duplicate_other_lead') {
        const isUnlinked = ownership.reason === 'UNLINKED_LEGACY_OPERATION';
        const isOk = !isUnlinked && opPayload.opState === 'completed';
        res.status(isOk ? 200 : 409).json({
          success: isOk,
          deduplicated: true,
          alreadyRegistered: opPayload.opState === 'completed',
          code: 'BOOKING_ALREADY_OWNED',
          operationId: opId,
          token: null,
          joinUrl: null,
          webinarId: storedWebinarId,
          error: isOk
            ? undefined
            : isUnlinked
              ? 'An unlinked legacy booking operation exists for this email and occurrence and requires manual review.'
              : 'A webinar booking for this email and occurrence is already being handled.',
        });
        return;
      }

      if (opEntry.row.status === 'processed' || opPayload.opState === 'completed') {
        res.json({
          success: true,
          deduplicated: true,
          operationId: opId,
          token: null,
          slotLabel,
          joinUrl: null,
          webinarId: storedWebinarId,
          dateTime: opPayload.webinarStartUtc || matchedDateTime,
          timezone: matchedTimezone,
          inviteAccepted: opPayload.inviteAccepted === true,
        });
        return;
      }
      if (opPayload.opState === 'accepted_external' || opPayload.opState === 'local_finalization_pending') {
        skipExternalCall = true;
        joinUrl = opPayload.pendingJoinUrl || opPayload.webinarUrl || matchedOcc.url;
        joinToken = opPayload.pendingJoinToken || null;
        inviteAccepted = opPayload.inviteAccepted === true;
      } else if (opPayload.opState === 'uncertain_external' || opPayload.opState === 'manual_review') {
        res.status(409).json({
          error: 'Previous webinar registration attempt has an uncertain status and requires review to prevent duplicate invites.',
          code: 'BOOKING_OUTCOME_UNCERTAIN',
          operationId: opId,
          manualReconciliation: true,
        });
        return;
      } else if (opPayload.opState === 'dispatching') {
        res.status(409).json({
          error: 'Your webinar reservation is currently being processed. Please wait a moment.',
          code: 'BOOKING_IN_PROGRESS',
          operationId: opId,
        });
        return;
      } else if (opPayload.opState === 'failed_permanent') {
        res.status(409).json({
          error: 'The previous booking request was rejected by the webinar provider. Please contact support or try another session.',
          code: 'BOOKING_FAILED_PERMANENT',
          operationId: opId,
        });
        return;
      }

      if (!skipExternalCall) {
        const dispatchOwner = crypto.randomUUID();
        const claimed = await claimWebinarBookingOpForDispatch(opId, dispatchOwner, now, opRunner);
        if (!claimed) {
          res.status(409).json({
            error: 'Your webinar reservation is already being processed. Please wait a moment.',
            code: 'BOOKING_IN_PROGRESS',
            operationId: opId,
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
          await markWebinarBookingOpUncertain(
            opId,
            dispatchOwner,
            'JOIN_TOKEN_OUTCOME_UNCERTAIN',
            (err as Error).message || 'Join token request failed ambiguously.',
            new Date((deps.getNowMs ?? Date.now)()).toISOString(),
            opRunner
          ).catch(() => {});
          res.status(502).json({
            error: 'Could not confirm Webinar.gg registration. Please contact support before retrying.',
            code: 'BOOKING_OUTCOME_UNCERTAIN',
            operationId: opId,
            manualReconciliation: true,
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

        const acceptedIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
        const persistedAccept = await markWebinarBookingOpAccepted(
          opId,
          dispatchOwner,
          {
            nowIso: acceptedIso,
            httpStatus: 200,
            inviteAccepted,
            webinarTitle: matchedTitle,
            webinarStartUtc: matchedDateTime,
            webinarUrl: joinUrl || matchedOcc.url,
            pendingJoinUrl: joinUrl || matchedOcc.url,
            pendingJoinToken: joinToken,
            webinarSlot: storedSlotValue,
          },
          opRunner
        );
        if (!persistedAccept) {
          res.status(503).json({
            error: 'Your webinar seat was accepted, but saving confirmation status failed. Please contact support before retrying.',
            code: 'BOOKING_OUTCOME_PERSISTENCE_FAILED',
            operationId: opId,
          });
          return;
        }
        opPayload = {
          ...opPayload,
          opState: 'accepted_external',
          webinarTitle: matchedTitle,
          webinarStartUtc: matchedDateTime,
          webinarUrl: joinUrl || matchedOcc.url,
          pendingJoinUrl: joinUrl || matchedOcc.url,
          pendingJoinToken: joinToken,
          hasJoinToken: Boolean(joinToken),
          inviteAccepted,
          dispatchOwner: null,
          updatedAtIso: acceptedIso,
        };
      } else {
        await claimWebinarOpForLocalFinalization(opId, crypto.randomUUID(), now, opRunner);
      }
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

      storedWebinarId = webinarId;
      const normalizedLeadEmail = resolvedEmail.toLowerCase();
      const sponsorAttr = matchedLead?.sponsor_id || (matchedLead?.assigned_downline_id ? `dl:${matchedLead.assigned_downline_id}` : null);

      const legacySynReg = await findLegacySyntheticWebinarRegistration(
        webinarId,
        phoneKey,
        matchedLead?.id ?? null,
        opRunner
      );
      if (legacySynReg) {
        res.status(409).json({
          error:
            'A legacy webinar registration without a verified email already exists for this session and requires review before sending another invitation.',
          code: 'LEGACY_SYNTHETIC_EMAIL_REVIEW',
          registrationId: legacySynReg.id,
        });
        return;
      }

      const existingReg = await findExistingWebinarRegistration(webinarId, normalizedLeadEmail, opRunner);
      if (existingReg) {
        if (existingReg.status === 'cancelled' || existingReg.cancelled_at) {
          res.status(409).json({
            error: 'A previous registration for this webinar session was cancelled. Please contact support before re-registering.',
            code: 'BOOKING_PREVIOUSLY_CANCELLED',
            registrationId: existingReg.id,
          });
          return;
        }
        const existingPhoneKey = normalizePhoneKey(existingReg.phone);
        if (existingPhoneKey && phoneKey && existingPhoneKey !== phoneKey) {
          res.status(409).json({
            error: 'This email is already registered for this webinar with conflicting prospect details and requires review.',
            code: 'BOOKING_IDENTITY_CONFLICT',
          });
          return;
        }
        if (
          existingReg.lead_id === null ||
          matchedLead?.id === undefined ||
          existingReg.lead_id !== matchedLead.id
        ) {
          res.status(409).json({
            error: 'A registration for this email and webinar session already exists and cannot be claimed automatically.',
            code: 'BOOKING_ALREADY_OWNED',
            deduplicated: true,
            alreadyRegistered: true,
            token: null,
            joinUrl: null,
            webinarId,
          });
          return;
        }
        res.json({
          success: true,
          deduplicated: true,
          alreadyRegistered: true,
          registrationId: existingReg.id,
          token: null,
          slotLabel: existingReg.webinar_start_utc ? formatBookingReminderTime(existingReg.webinar_start_utc) : slotLabel,
          joinUrl: null,
          webinarId,
          dateTime: existingReg.webinar_start_utc ? new Date(existingReg.webinar_start_utc).toISOString() : null,
          timezone: existingReg.webinar_start_utc ? 'Asia/Kolkata' : null,
          inviteAccepted: true,
        });
        return;
      }

      const opKey = buildWebinarOperationKey({
        routeMode: 'legacy_static',
        leadId: matchedLead?.id ?? null,
        sessionId: effectiveSessionId || null,
        phoneKey,
        webinarId,
        normalizedEmail: normalizedLeadEmail,
      });
      const opEntry = await prepareOrLoadWebinarBookingOp(
        {
          operationKey: opKey,
          phoneKey,
          webinarId,
          payload: {
            kind: 'webinar_gg_op',
            routeMode: 'legacy_static',
            opState: 'prepared',
            operationKey: opKey,
            leadId: matchedLead?.id ?? null,
            sessionId: effectiveSessionId || null,
            sponsorAttribution: sponsorAttr,
            webinarId,
            webinarSlot: storedSlotValue,
            webinarTitle: matchedTitle,
            webinarStartUtc: null,
            webinarUrl: config.WEBINAR_GG_URL,
            email: normalizedLeadEmail,
            emailHash: sha256Hex(normalizedLeadEmail, 16),
            phoneKey,
            fullName: effectiveName,
            uaHeader: uaHeader.slice(0, 400),
            inviteAccepted: null,
            dispatchOwner: null,
            dispatchStartedAtIso: null,
            externalAcceptedAtIso: null,
            externalHttpStatus: null,
            pendingJoinUrl: null,
            pendingJoinToken: null,
            hasJoinToken: false,
            manualReconciliation: false,
            reasonCode: null,
            updatedAtIso: now,
          },
        },
        opRunner
      );
      opId = opEntry.row.id;
      opPayload = opEntry.payload;

      const ownership = evaluateWebinarOpOwnership({
        existing: opPayload,
        incomingLeadId: matchedLead?.id ?? null,
        incomingPhoneKey: phoneKey,
        incomingSponsorAttribution: sponsorAttr,
      });
      if (ownership.kind === 'erased') {
        res.status(409).json({
          error: 'This booking request cannot be replayed because the prior record was erased.',
          code: 'OPERATION_ERASED',
          operationId: opId,
        });
        return;
      }
      if (ownership.kind === 'conflict_identity') {
        res.status(409).json({
          error: 'This email already has a booking operation for this webinar with conflicting prospect details and requires review.',
          code: 'BOOKING_IDENTITY_CONFLICT',
          operationId: opId,
        });
        return;
      }
      if (ownership.kind === 'duplicate_other_lead') {
        const isUnlinked = ownership.reason === 'UNLINKED_LEGACY_OPERATION';
        const isOk = !isUnlinked && opPayload.opState === 'completed';
        res.status(isOk ? 200 : 409).json({
          success: isOk,
          deduplicated: true,
          alreadyRegistered: opPayload.opState === 'completed',
          code: 'BOOKING_ALREADY_OWNED',
          operationId: opId,
          token: null,
          joinUrl: null,
          webinarId,
          error: isOk
            ? undefined
            : isUnlinked
              ? 'An unlinked legacy booking operation exists for this email and occurrence and requires manual review.'
              : 'A webinar booking for this email and occurrence is already being handled.',
        });
        return;
      }

      if (opEntry.row.status === 'processed' || opPayload.opState === 'completed') {
        res.json({
          success: true,
          deduplicated: true,
          operationId: opId,
          token: null,
          slotLabel: opPayload.webinarStartUtc ? formatIstEventDateTime(opPayload.webinarStartUtc) : slotLabel,
          joinUrl: null,
          webinarId,
          dateTime: opPayload.webinarStartUtc,
          timezone: opPayload.webinarStartUtc ? 'Asia/Kolkata' : null,
          inviteAccepted: opPayload.inviteAccepted === true,
        });
        return;
      }
      if (opPayload.opState === 'accepted_external' || opPayload.opState === 'local_finalization_pending') {
        skipExternalCall = true;
        joinUrl = opPayload.pendingJoinUrl || opPayload.webinarUrl;
        matchedTitle = opPayload.webinarTitle;
        matchedDateTime = opPayload.webinarStartUtc;
        if (matchedDateTime) {
          matchedTimezone = 'Asia/Kolkata';
          slotLabel = formatIstEventDateTime(matchedDateTime);
        }
        inviteAccepted = opPayload.inviteAccepted === true;
      } else if (opPayload.opState === 'uncertain_external' || opPayload.opState === 'manual_review') {
        res.status(409).json({
          error: 'Previous webinar registration attempt has an uncertain status and requires review to prevent duplicate invites.',
          code: 'BOOKING_OUTCOME_UNCERTAIN',
          operationId: opId,
          manualReconciliation: true,
        });
        return;
      } else if (opPayload.opState === 'dispatching') {
        res.status(409).json({
          error: 'Your webinar reservation is currently being processed. Please wait a moment.',
          code: 'BOOKING_IN_PROGRESS',
          operationId: opId,
        });
        return;
      } else if (opPayload.opState === 'failed_permanent') {
        res.status(409).json({
          error: 'The previous booking request was rejected by the webinar provider. Please contact support or try another session.',
          code: 'BOOKING_FAILED_PERMANENT',
          operationId: opId,
        });
        return;
      }

      if (!skipExternalCall) {
        const dispatchOwner = crypto.randomUUID();
        const claimed = await claimWebinarBookingOpForDispatch(opId, dispatchOwner, now, opRunner);
        if (!claimed) {
          res.status(409).json({
            error: 'Your webinar reservation is already being processed. Please wait a moment.',
            code: 'BOOKING_IN_PROGRESS',
            operationId: opId,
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
          const msg = (err as Error).message || 'External invite failed.';
          const isPerm = /\bHTTP (?:400|401|403|404|409|422)\b/i.test(msg);
          if (isPerm) {
            await markWebinarBookingOpPermanentFailure(
              opId,
              dispatchOwner,
              'INVITE_REJECTED',
              msg,
              null,
              new Date((deps.getNowMs ?? Date.now)()).toISOString(),
              opRunner
            ).catch(() => {});
            res.status(502).json({
              error: 'Webinar provider rejected this registration. Please try another session.',
              operationId: opId,
            });
            return;
          }
          await markWebinarBookingOpUncertain(
            opId,
            dispatchOwner,
            'INVITE_OUTCOME_UNCERTAIN',
            msg,
            new Date((deps.getNowMs ?? Date.now)()).toISOString(),
            opRunner
          ).catch(() => {});
          res.status(502).json({
            error: 'Could not confirm Webinar.gg registration. Please contact support before retrying.',
            code: 'BOOKING_OUTCOME_UNCERTAIN',
            operationId: opId,
            manualReconciliation: true,
          });
          return;
        }

        joinUrl = extractWebinarGgJoinUrl(invitePayload);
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

        const acceptedIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
        const persistedAccept = await markWebinarBookingOpAccepted(
          opId,
          dispatchOwner,
          {
            nowIso: acceptedIso,
            httpStatus: 200,
            inviteAccepted: true,
            webinarTitle: matchedTitle,
            webinarStartUtc: matchedDateTime,
            webinarUrl: joinUrl || config.WEBINAR_GG_URL,
            pendingJoinUrl: joinUrl || config.WEBINAR_GG_URL,
            pendingJoinToken: null,
            webinarSlot: storedSlotValue,
          },
          opRunner
        );
        if (!persistedAccept) {
          res.status(503).json({
            error: 'Your webinar invitation was sent, but saving confirmation status failed. Please contact support before retrying.',
            code: 'BOOKING_OUTCOME_PERSISTENCE_FAILED',
            operationId: opId,
          });
          return;
        }
        opPayload = {
          ...opPayload,
          opState: 'accepted_external',
          webinarTitle: matchedTitle,
          webinarStartUtc: matchedDateTime,
          webinarUrl: joinUrl || config.WEBINAR_GG_URL,
          pendingJoinUrl: joinUrl || config.WEBINAR_GG_URL,
          inviteAccepted: true,
          dispatchOwner: null,
          updatedAtIso: acceptedIso,
        };
      } else {
        await claimWebinarOpForLocalFinalization(opId, crypto.randomUUID(), now, opRunner);
      }
    }

    const effectiveJoinUrl = joinUrl || config.WEBINAR_GG_URL;
    let finResult;
    try {
      finResult = await finalizeWebinarBookingLocally(
        {
          opId: opId!,
          opPayload: opPayload!,
          effectiveJoinUrl,
          hasJoinToken: Boolean(joinToken),
          nowIso: new Date((deps.getNowMs ?? Date.now)()).toISOString(),
          fallbackTimeLabel:
            matchedDateTime || hasConfiguredStaticLabel ? slotLabel : undefined,
          onBeforeTxCommit: deps.onBeforeTxCommit,
        },
        {
          withTransactionFn,
          persistPostBookingJobsFn,
          applyWebinarRescheduleInTxFn,
          checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
          getNowMs: deps.getNowMs,
          getEnv: deps.getEnv,
        }
      );
    } catch (err) {
      const isLock =
        Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '55P03');
      if (opId !== null) {
        await markWebinarBookingOpLocalFinalizationPending(
          opId,
          isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
          (err as Error).message || 'Local finalization failed after external acceptance.',
          new Date((deps.getNowMs ?? Date.now)()).toISOString(),
          opRunner
        ).catch(() => {});
      }
      throw err;
    }

    if (finResult.persistedJobs && !deps.disablePostCommitDispatch) {
      void dispatchPostBookingJobsFn(finResult.persistedJobs, {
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
      operationId: opId,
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
