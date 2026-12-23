import 'dotenv/config';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import {
  type AssignmentMode,
  closePool,
  getPool,
  getAssignmentMode,
  getSavedFunnelSettings,
  initDb,
  isValidSponsorCode,
  isValidTwelveDigitId,
  type MatchedLeadBookingRow,
  normalizeRefId,
  parseBrowserEnv,
  query,
  resolveLeadBookingRouting,
  sanitizeUtm,
  saveFunnelSettings,
  setAssignmentMode,
  withTransaction,
} from './server/db.ts';
import { runWhatsAppCronCycle } from './server/cronJobs.ts';
import {
  deriveWhatsAppDeliveryStages,
  inspectBlockedTelegramJobs,
  reconcileOutboundWhatsAppJob,
} from './server/notificationJobs.ts';
import {
  cancelBookingRemindersForLead,
  cancelCalIdBookingAndReminders,
  cancelPendingLeadNudges,
  formatIstEventDateTime,
  handlePostBookingNotifications,
  rescheduleCalIdBookingAndReminders,
  rescheduleWebinarRegistrationAndReminders,
  sanitizeDlWebinarJoinUrl,
} from './server/notificationScheduler.ts';
import {
  collectWebhookRecords,
  safeHttpUrl,
  webhookText,
} from './server/webhookUtils.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
} from './server/wanotifierWebhook.ts';
import { createLeadCaptureHandler } from './server/leadCapture.ts';
import {
  isSubstantiveTelemetryEngagement,
  updateLeadLastMeaningfulInteraction,
} from './server/privacyInteraction.ts';
import { verifyPrivacyStage3AReadiness } from './server/privacySchemaCheck.ts';
import {
  getTelegramConfigSummary,
  logTelegramConfigStatus,
} from './server/telegramConfig.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  logWhatsAppOutboundConfigStatus,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
} from './server/whatsappConfig.ts';
import { getTelegramProviderAvailability } from './server/telegram.ts';
import { createTelegramWebhookHandler } from './server/telegramWebhook.ts';
import {
  deriveTelegramAccountState,
  isTelegramAccountEligibleForReactivation,
  issueVerificationToken,
  reactivateTelegramAccount,
  unlinkTelegramAccount,
} from './server/telegramVerification.ts';
import {
  adminLoginRateLimiter,
  adminSetupRateLimiter,
  extractBearerToken,
  getAdminAuthStatus,
  issueAdminToken,
  requireAdminAuth,
  resolveTrustedClientIp,
  revokeAdminToken,
  setupInitialAdminPassword,
  validateAdminAuthStartupConfig,
  verifyAdminPassword,
} from './server/auth.ts';
import { getCampaignAnalytics } from './server/analytics.ts';
import {
  buildWebinarJoinUrl,
  createWebinarJoinToken,
  extractWebinarStartUtc,
  fetchSeriesFutureOccurrences,
  fetchWebinarOccurrenceMetadata,
  getWebinarGgToken,
  inviteWebinarAttendee,
  isValidWebinarOccurrenceId,
  isValidWebinarSeriesId,
} from './server/webinarGg.ts';
import {
  handleGetUpcomingWebinars,
  handleRegisterWebinar,
  handleWebinarWebhook,
} from './server/webinar.ts';

const PORT = parseInt(process.env.PORT || '3000', 10);
const IS_PROD = process.env.NODE_ENV === 'production';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function secretsMatch(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return (
    expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  );
}

function firstHeaderOrQueryValue(value: unknown): string {
  if (Array.isArray(value)) return String(value[0] || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

function verifyCalIdSignature(rawBody: Buffer, signatureHeader: string, secret: string): boolean {
  const cleanedSignature = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!cleanedSignature) return false;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();
  return secretsMatch(expectedHex, cleanedSignature);
}

function formatReminderTime(value: Date | string): string {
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

// Public funnel configuration (non-secret; DB admin settings override env defaults)
async function getPublicFunnelConfig() {
  const saved = await getSavedFunnelSettings();
  const unlockRaw =
    saved.unlock_at_percent ?? parseInt(process.env.FUNNEL_UNLOCK_AT_PERCENT || '90', 10);
  const unlockAtPercent = Number.isFinite(unlockRaw)
    ? Math.max(1, Math.min(100, unlockRaw))
    : 90;

  return {
    VIDEO_URL: safeHttpUrl(
      saved.video_url || process.env.FUNNEL_VIDEO_URL,
      'https://youtu.be/0GB0EbShhc8?si=8kwzCzMvgnyk0vLz'
    ),
    CAL_ID_URL: safeHttpUrl(
      saved.cal_id_url || process.env.FUNNEL_CAL_ID_URL,
      'https://cal.id/rajivmehta/bizopp-meeting'
    ),
    WEBINAR_GG_URL: safeHttpUrl(
      saved.webinar_gg_url || process.env.FUNNEL_WEBINAR_GG_URL,
      'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto'
    ),
    WEBINAR_GG_SERIES_ID: (
      saved.webinar_gg_series_id ||
      process.env.WEBINAR_GG_SERIES_ID ||
      process.env.WEBINAR_SERIES_ID ||
      process.env.FUNNEL_WEBINAR_SERIES_ID ||
      ''
    ).trim(),
    WEBINAR_GG_SLOT_1_ID: (
      saved.webinar_gg_slot_1_id ||
      process.env.WEBINAR_GG_SLOT_1_ID ||
      ''
    ).trim(),
    WEBINAR_GG_SLOT_1_LABEL:
      (saved.webinar_gg_slot_1_label || process.env.WEBINAR_GG_SLOT_1_LABEL || '').trim() ||
      'Today at 7:00 PM IST',
    WEBINAR_GG_SLOT_2_ID: (
      saved.webinar_gg_slot_2_id ||
      process.env.WEBINAR_GG_SLOT_2_ID ||
      ''
    ).trim(),
    WEBINAR_GG_SLOT_2_LABEL:
      (saved.webinar_gg_slot_2_label || process.env.WEBINAR_GG_SLOT_2_LABEL || '').trim() ||
      'Tomorrow at 11:00 AM IST',
    CAL_EMBED_MODE: (saved.cal_embed_mode || 'inline') as 'inline' | 'new_tab',
    WHATSAPP_NUMBER:
      (saved.whatsapp_number || process.env.FUNNEL_WHATSAPP_NUMBER || '').replace(/\D/g, '') ||
      '919876543210',
    PREFILLED_MESSAGE:
      (saved.prefilled_message || process.env.FUNNEL_PREFILLED_MESSAGE || '').trim() ||
      'Hi! I want to register for the free live training webinar.',
    UNLOCK_AT_PERCENT: unlockAtPercent,
  };
}

function normalizeWebinarGgSlotId(raw: string): string | null {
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
  const nestedData =
    obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
  const nestedAttendee =
    obj.attendee && typeof obj.attendee === 'object'
      ? (obj.attendee as Record<string, unknown>)
      : null;

  const candidates = [
    obj.joinUrl,
    obj.join_url,
    obj.url,
    obj.link,
    nestedData?.joinUrl,
    nestedData?.join_url,
    nestedData?.url,
    nestedData?.link,
    nestedAttendee?.joinUrl,
    nestedAttendee?.join_url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

const VALID_TELEMETRY_EVENTS = new Set([
  'lpv',
  'form_submit',
  'video_start',
  'milestone_10',
  'milestone_25',
  'milestone_50',
  'milestone_75',
  'milestone_90',
  'milestone_100',
  'cta_unlock',
  'booking_click',
]);

async function startServer() {
  // Fail closed BEFORE any schema mutations or accepting requests (no env bypass).
  validateAdminAuthStartupConfig();
  await verifyPrivacyStage3AReadiness();
  await initDb();
  logWhatsAppOutboundConfigStatus();
  logTelegramConfigStatus();

  const app = express();
  app.disable('x-powered-by');
  // Bounded trusted proxy hop count (Render terminates TLS with 1 reverse proxy hop).
  // Never set `trust proxy` to `true`, which blindly trusts spoofed X-Forwarded-For values.
  const trustProxyRaw = (process.env.TRUST_PROXY_HOPS || '').trim();
  const parsedHops = trustProxyRaw ? Number.parseInt(trustProxyRaw, 10) : IS_PROD ? 1 : 0;
  if (Number.isInteger(parsedHops) && parsedHops > 0) {
    app.set('trust proxy', parsedHops);
  } else {
    app.set('trust proxy', false);
  }

  // Mount Webinar.gg, WANotifier, and Telegram webhooks BEFORE global express.json()
  app.post(
    '/api/webinar-webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    asyncHandler(handleWebinarWebhook)
  );
  app.post(
    '/api/webhooks/wanotifier',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(createWaNotifierWebhookHandler())
  );
  app.post(
    '/api/webhooks/telegram',
    express.raw({ type: '*/*', limit: '1mb' }),
    asyncHandler(createTelegramWebhookHandler())
  );

  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // =========================================================================
  // PUBLIC FUNNEL & TELEMETRY ENDPOINTS
  // =========================================================================

  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      await query('SELECT 1');
      res.json({ ok: true, database: 'postgresql' });
    })
  );

  app.get(
    '/api/config',
    asyncHandler(async (_req, res) => {
      res.json(await getPublicFunnelConfig());
    })
  );

  app.get(
    '/api/downlines/validate-member/:memberId',
    asyncHandler(async (req, res) => {
      const memberId = String(req.params.memberId || '').trim();
      if (!isValidTwelveDigitId(memberId)) {
        res.status(400).json({ ok: false, is_active: false });
        return;
      }
      const result = await query(
        'SELECT 1 FROM downlines WHERE member_id = $1 AND is_active = TRUE LIMIT 1',
        [memberId]
      );
      res.json({ ok: true, is_active: result.rowCount !== 0 });
    })
  );

  app.post(
    '/api/telemetry',
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const sessionId =
        typeof body.session_id === 'string' ? body.session_id.trim().slice(0, 80) : '';
      const eventType = typeof body.event_type === 'string' ? body.event_type.trim() : '';

      if (!sessionId || !VALID_TELEMETRY_EVENTS.has(eventType)) {
        res.status(400).json({ error: 'Invalid session_id or event_type.' });
        return;
      }

      const utmSource = sanitizeUtm(body.utm_source, 'direct');
      const utmCampaign = sanitizeUtm(body.utm_campaign, 'unassigned');
      const utmContent = sanitizeUtm(body.utm_content, 'default');
      const refId = normalizeRefId(body.sponsor_id ?? body.ref);

      const uaHeader = String(req.headers['user-agent'] || '');
      const uaHint = typeof body.user_agent === 'string' ? body.user_agent.slice(0, 400) : uaHeader;
      const { browser_env, browser_group } = parseBrowserEnv(uaHint || uaHeader);

      const now = new Date().toISOString();

      await query(
        `INSERT INTO funnel_sessions (
          session_id, utm_source, utm_campaign, utm_content, ref_id,
          browser_env, browser_group, user_agent, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (session_id) DO NOTHING`,
        [
          sessionId,
          utmSource,
          utmCampaign,
          utmContent,
          refId,
          browser_env,
          browser_group,
          (uaHint || uaHeader).slice(0, 400),
          now,
        ]
      );

      let leadId =
        typeof body.lead_id === 'number' && Number.isInteger(body.lead_id) ? body.lead_id : null;
      if (leadId === null) {
        const linkedLeadRes = await query<{ id: number }>(
          'SELECT id FROM leads WHERE session_id = $1 ORDER BY id DESC LIMIT 1',
          [sessionId]
        );
        leadId = linkedLeadRes.rows[0]?.id ?? null;
      }
      const videoDuration =
        typeof body.video_duration_sec === 'number' && Number.isFinite(body.video_duration_sec)
          ? Math.max(0, body.video_duration_sec)
          : null;
      const timeToUnlock =
        typeof body.time_to_unlock_sec === 'number' && Number.isFinite(body.time_to_unlock_sec)
          ? Math.max(0, body.time_to_unlock_sec)
          : null;

      // Anti-scrubbing check: time_to_unlock_sec < 0.8 * threshold_seconds
      let isScrubber = 0;
      if (eventType === 'cta_unlock' && videoDuration && videoDuration > 0 && timeToUnlock !== null) {
        const unlockPct = (await getPublicFunnelConfig()).UNLOCK_AT_PERCENT;
        const thresholdSeconds = videoDuration * (unlockPct / 100);
        if (timeToUnlock < 0.8 * thresholdSeconds) {
          isScrubber = 1;
        }
      }

      await query(
        `INSERT INTO telemetry_events (
          session_id, lead_id, event_type, video_duration_sec, time_to_unlock_sec, is_scrubber, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (session_id, event_type) DO NOTHING`,
        [sessionId, leadId, eventType, videoDuration, timeToUnlock, isScrubber, now]
      );

      // Preserve the original qualifying event timestamp for the nudge sequence; never reset on repeat events
      if (leadId !== null && (eventType === 'video_start' || eventType === 'form_submit')) {
        await query(
          `UPDATE leads
           SET nudge_anchor_at = COALESCE(nudge_anchor_at, $1::timestamptz)
           WHERE id = $2`,
          [now, leadId]
        );
      }

      // Advance last_meaningful_interaction_at only for verified substantive non-scrubbed engagement.
      // Passive landing-page visits (`lpv`) and scrubbed unlocks NEVER extend retention.
      if (leadId !== null && isSubstantiveTelemetryEngagement(eventType, isScrubber)) {
        const interactionSource =
          eventType === 'video_start'
            ? 'video_start'
            : eventType === 'cta_unlock'
              ? 'cta_unlock'
              : eventType === 'booking_click'
                ? 'booking_click'
                : 'video_milestone';
        await updateLeadLastMeaningfulInteraction({
          leadId,
          eventAt: now,
          source: interactionSource,
        });
      }

      res.json({ ok: true, is_scrubber: isScrubber === 1 });
    })
  );

  const handleLeadCapture = asyncHandler(createLeadCaptureHandler());

  app.post('/api/lead', handleLeadCapture);
  app.post('/api/leads', handleLeadCapture);

  app.post(
    '/api/webhooks/cal-id',
    asyncHandler(async (req, res) => {
      const records = collectWebhookRecords(req.body);
      const event = webhookText(records.slice(0, 3), ['triggerEvent', 'event', 'type']);
      const normalizedEvent = event.toUpperCase().replace(/[\s.-]+/g, '_');

      const configuredSecret = (process.env.CAL_ID_WEBHOOK_SECRET || '').trim();
      if (!configuredSecret && IS_PROD) {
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
        const uidRes = await query<MatchedLeadBookingRow>(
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
        const phoneRes = await query<MatchedLeadBookingRow>(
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
        const nameRes = await query<MatchedLeadBookingRow>(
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
        await cancelCalIdBookingAndReminders({
          leadId: matchedLead.id,
          reason: normalizedEvent ? normalizedEvent.toLowerCase() : 'cal_id_booking_cancelled',
        });
        res.status(200).json({ ok: true, cancelled: true });
        return;
      }

      const bookingFallbackUrl =
        joinUrl || matchedLead.appointment_join_url || (await getPublicFunnelConfig()).CAL_ID_URL;
      const effectiveLeadForNotify = {
        ...matchedLead,
        email: attendeeEmail || matchedLead.email || null,
      };

      const now = new Date().toISOString();
      const routingResult = await withTransaction(async (client) => {
        const routing = await resolveLeadBookingRouting(client, matchedLead!, now);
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
               downline_counted = CASE WHEN $8::boolean THEN 1 ELSE downline_counted END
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
            matchedLead!.id,
            eventTitle,
          ]
        );
        await updateLeadLastMeaningfulInteraction(
          {
            leadId: matchedLead!.id,
            eventAt: now,
            source: isCalRescheduled ? 'booking_rescheduled' : 'booking_created',
          },
          client
        );
        return routing;
      });

      const previousStartIso = matchedLead.appointment_start_at
        ? new Date(matchedLead.appointment_start_at).toISOString()
        : null;
      const isScheduleChanged =
        isCalRescheduled &&
        Boolean(appointmentStart) &&
        previousStartIso !== appointmentStart;

      if (isScheduleChanged && appointmentStart) {
        void rescheduleCalIdBookingAndReminders({
          lead: effectiveLeadForNotify,
          downlineId: routingResult.finalDownlineId,
          calBookingUid: bookingUid || matchedLead.cal_booking_uid || null,
          newStartUtc: appointmentStart,
          newJoinUrl: bookingFallbackUrl,
          eventName: eventTitle,
        }).catch((err) => {
          console.warn('[CalID Webhook] Reschedule reconciliation failed:', (err as Error).message);
        });
      } else {
        const bookingTimeLabel = appointmentStart
          ? formatReminderTime(appointmentStart)
          : startRaw || 'Confirmed';
        void handlePostBookingNotifications({
          bookingType: 'cal_id',
          lead: effectiveLeadForNotify,
          downlineId: routingResult.finalDownlineId,
          eventName: eventTitle,
          eventStartUtc: appointmentStart,
          fallbackTimeLabel: bookingTimeLabel,
          leadJoinUrl: bookingFallbackUrl,
          dlJoinUrl: bookingFallbackUrl,
          bookingRef: `CAL-${bookingUid || matchedLead.id}`,
          bookingKeySuffix: `cal:${bookingUid || 'default'}`,
        }).catch((err) => {
          console.warn('[CalID Webhook] Booking notifications/reminders failed:', (err as Error).message);
        });
      }

      res.status(200).json({ ok: true });
    })
  );

  app.get(
    '/api/cron/run',
    asyncHandler(async (req, res) => {
      const expectedSecret = (process.env.CRON_SECRET || '').trim();
      if (!expectedSecret) {
        res.status(503).json({ error: 'CRON_SECRET is not configured.' });
        return;
      }
      const providedSecret = String(req.headers['x-cron-secret'] || req.query.secret || '');
      if (!secretsMatch(expectedSecret, providedSecret)) {
        res.status(401).json({ error: 'Invalid cron secret.' });
        return;
      }

      const lockClient = await getPool().connect();
      let lockAcquired = false;
      try {
        const lockResult = await lockClient.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock(724190317::bigint) AS locked'
        );
        lockAcquired = lockResult.rows[0]?.locked === true;
        if (!lockAcquired) {
          res.status(409).json({ ok: false, skipped: true });
          return;
        }

        const funnelConfig = await getPublicFunnelConfig();
        const cronSummary = await runWhatsAppCronCycle({
          getCalIdUrl: () => funnelConfig.CAL_ID_URL,
          getWebinarUrl: () => funnelConfig.WEBINAR_GG_URL,
          formatReminderTime,
        });

        const webhookRecovery = await recoverPendingWaNotifierWebhooks().catch((err) => {
          console.warn('[Cron] WANotifier webhook recovery failed:', (err as Error).message);
          return { attempted: 0, recovered: 0 };
        });

        res.status(200).json({
          ok: true,
          nudges: cronSummary.nudges,
          reminders: cronSummary.reminders,
          cronSummary,
          webhookRecovery,
        });
      } finally {
        if (lockAcquired) {
          await lockClient.query('SELECT pg_advisory_unlock(724190317::bigint)');
        }
        lockClient.release();
      }
    })
  );

  /**
   * Dynamic Webinar.gg Recurring Options (GET /api/webinar/options)
   * Fetches the next 2 upcoming occurrences for WEBINAR_GG_SERIES_ID when configured,
   * falling back to static Slot 1 / Slot 2 settings if no series ID is set.
   */
  const buildStaticWebinarOptions = (
    config: Awaited<ReturnType<typeof getPublicFunnelConfig>>
  ) => {
    const sessions: Array<{
      webinarId: string;
      dateTime: string | null;
      timezone: string;
      url: string | null;
      label: string;
      slot: 'slot_1' | 'slot_2';
    }> = [];
    if (config.WEBINAR_GG_SLOT_1_ID) {
      sessions.push({
        webinarId: config.WEBINAR_GG_SLOT_1_ID,
        dateTime: null,
        timezone: 'Asia/Kolkata',
        url: null,
        label: config.WEBINAR_GG_SLOT_1_LABEL,
        slot: 'slot_1',
      });
    }
    if (config.WEBINAR_GG_SLOT_2_ID) {
      sessions.push({
        webinarId: config.WEBINAR_GG_SLOT_2_ID,
        dateTime: null,
        timezone: 'Asia/Kolkata',
        url: null,
        label: config.WEBINAR_GG_SLOT_2_LABEL,
        slot: 'slot_2',
      });
    }
    return sessions;
  };

  app.get(
    '/api/webinar/options',
    asyncHandler(async (_req, res) => {
      const config = await getPublicFunnelConfig();
      const staticFallback = buildStaticWebinarOptions(config);

      if (!config.WEBINAR_GG_SERIES_ID) {
        res.json({ mode: 'static', sessions: staticFallback });
        return;
      }

      if (!getWebinarGgToken()) {
        if (staticFallback.length > 0) {
          console.warn(
            '[Webinar.gg Options] Missing WEBINAR_GG_TOKEN; falling back to static slots.'
          );
          res.json({ mode: 'static', sessions: staticFallback });
          return;
        }
        res.status(503).json({
          error: 'Webinar schedule is temporarily unavailable (missing API token).',
        });
        return;
      }

      try {
        const { occurrences } = await fetchSeriesFutureOccurrences(config.WEBINAR_GG_SERIES_ID);
        const nextTwoSessions = occurrences.slice(0, 2);
        if (nextTwoSessions.length === 0 && staticFallback.length > 0) {
          res.json({ mode: 'static', sessions: staticFallback });
          return;
        }
        res.json({ mode: 'series', sessions: nextTwoSessions });
      } catch (err) {
        console.warn('[Webinar.gg Options] Series fetch failed:', (err as Error).message);
        if (staticFallback.length > 0) {
          res.json({ mode: 'static', sessions: staticFallback });
          return;
        }
        res.status(502).json({
          error: 'Could not load upcoming webinar sessions. Please try again shortly.',
        });
      }
    })
  );

  /**
   * One-Click Webinar.gg Registration (POST /api/webinar-register & /api/webinar/register)
   * Supports dynamic recurring series (via /webinar/join-token + best-effort /invite roster sync)
   * as well as legacy static two-slot registration, while preserving Priority 1/2 lead routing.
   */
  const handleWebinarRegister = asyncHandler(async (req, res) => {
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

    const config = await getPublicFunnelConfig();
    const apiToken = getWebinarGgToken();
    if (!apiToken) {
      res.status(503).json({
        error: 'Webinar registration is temporarily unavailable (missing API token).',
      });
      return;
    }

    let matchedLead: MatchedLeadBookingRow | undefined;
    if (leadIdInput !== null) {
      const idRes = await query<MatchedLeadBookingRow>(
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
      const phoneRes = await query<MatchedLeadBookingRow>(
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
      const sessRes = await query<MatchedLeadBookingRow>(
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
        seriesData = await fetchSeriesFutureOccurrences(config.WEBINAR_GG_SERIES_ID);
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
          seriesData = await fetchSeriesFutureOccurrences(config.WEBINAR_GG_SERIES_ID, {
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
        joinToken = await createWebinarJoinToken({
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
        await inviteWebinarAttendee({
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
      const savedSettings = await getSavedFunnelSettings();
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
        invitePayload = await inviteWebinarAttendee({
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

      // Resolve authoritative start time from Webinar.gg (never invent a timestamp)
      const inviteStartUtc = extractWebinarStartUtc(invitePayload);
      const occMeta = inviteStartUtc ? null : await fetchWebinarOccurrenceMetadata(webinarId);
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

    const now = new Date().toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead?.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);

    const txBookingResult = await withTransaction(async (client) => {
      let finalDownlineId: number | null = matchedLead?.assigned_downline_id ?? null;
      let registrationId: number | null = null;
      let previousStartIso: string | null = null;

      if (matchedLead) {
        const routing = await resolveLeadBookingRouting(client, matchedLead, now);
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
            matchedLead.id,
            matchedTitle,
          ]
        );
        await updateLeadLastMeaningfulInteraction(
          {
            leadId: matchedLead.id,
            eventAt: now,
            source: 'webinar_registered',
          },
          client
        );
      }

      if (matchedLead && storedWebinarId) {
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
            matchedLead.id,
            effectiveSessionId || null,
            storedWebinarId,
            matchedTitle,
            matchedDateTime,
            joinUrl || '',
            resolvedEmail.toLowerCase(),
            phoneDigits || matchedLead.phone,
            effectiveName,
            regStatus,
          ]
        );
        registrationId = regRes.rows[0]?.id ?? null;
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

      return { finalDownlineId, registrationId, previousStartIso };
    });

    if (matchedLead) {
      const leadWithEmail = {
        ...matchedLead,
        email: effectiveEmail || matchedLead.email || null,
      };
      const effectiveJoinUrl = joinUrl || config.WEBINAR_GG_URL;
      const startChanged =
        Boolean(matchedDateTime) &&
        Boolean(txBookingResult.previousStartIso) &&
        txBookingResult.previousStartIso !== new Date(matchedDateTime!).toISOString();

      if (startChanged && txBookingResult.registrationId && matchedDateTime) {
        void rescheduleWebinarRegistrationAndReminders({
          registrationId: txBookingResult.registrationId,
          lead: leadWithEmail,
          downlineId: txBookingResult.finalDownlineId,
          webinarId: storedWebinarId,
          webinarTitle: matchedTitle,
          newStartUtc: matchedDateTime,
          newLeadJoinUrl: effectiveJoinUrl,
          previousStartIso: txBookingResult.previousStartIso,
          bookingRef: `WEB-${storedWebinarId || 'slot'}-${txBookingResult.registrationId}`,
        }).catch((err) => {
          console.warn('[WebinarRegister] Reschedule reconciliation failed:', (err as Error).message);
        });
      } else {
        void handlePostBookingNotifications({
          bookingType: 'webinar_gg',
          lead: leadWithEmail,
          downlineId: txBookingResult.finalDownlineId,
          eventName: matchedTitle,
          eventStartUtc: matchedDateTime,
          fallbackTimeLabel:
            matchedDateTime || hasConfiguredStaticLabel ? slotLabel : undefined,
          leadJoinUrl: effectiveJoinUrl,
          dlJoinUrl: sanitizeDlWebinarJoinUrl(effectiveJoinUrl),
          bookingRef: `WEB-${storedWebinarId || 'slot'}-${txBookingResult.registrationId || matchedLead.id}`,
          bookingKeySuffix: `webinar:${storedWebinarId || 'slot'}`,
          webinarRegistrationId: txBookingResult.registrationId,
          webinarId: storedWebinarId || null,
        }).catch((err) => {
          console.warn('[WebinarRegister] Durable booking confirmation/reminder failed:', (err as Error).message);
        });
      }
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
  });

  app.post('/api/webinar-register', handleWebinarRegister);
  app.post('/api/webinar/register', handleWebinarRegister);

  // Webinar.gg Upcoming Sessions & Option A Invite Registration
  app.get('/api/webinars/upcoming', asyncHandler(handleGetUpcomingWebinars));
  app.post('/api/webinars/register', asyncHandler(handleRegisterWebinar));

  // =========================================================================
  // ADMIN AUTH ENDPOINTS
  // =========================================================================

  app.get(
    '/api/admin/auth/status',
    asyncHandler(async (req, res) => {
      res.json(await getAdminAuthStatus(req));
    })
  );

  app.post(
    '/api/admin/auth/setup',
    asyncHandler(async (req, res) => {
      const clientIp = resolveTrustedClientIp(req);
      const reservation = adminSetupRateLimiter.reserve(clientIp);
      if (!reservation.allowed) {
        res.setHeader('Retry-After', String(reservation.retryAfterSeconds));
        res.status(429).json({
          error: 'Too many setup attempts. Please try again later.',
        });
        return;
      }
      const body = (req.body || {}) as { passcode?: string };
      const result = await setupInitialAdminPassword(String(body.passcode || ''));
      if (!result.ok) {
        res.status(result.statusCode ?? 409).json({ error: result.error });
        return;
      }
      reservation.releaseOnSuccess();
      res.status(201).json({ ok: true, token: result.token });
    })
  );

  app.post(
    '/api/admin/auth/login',
    asyncHandler(async (req, res) => {
      const clientIp = resolveTrustedClientIp(req);
      const reservation = adminLoginRateLimiter.reserve(clientIp);
      if (!reservation.allowed) {
        res.setHeader('Retry-After', String(reservation.retryAfterSeconds));
        res.status(429).json({
          error: 'Too many failed login attempts. Please try again later.',
        });
        return;
      }
      const body = (req.body || {}) as { passcode?: string };
      const passcode = String(body.passcode || '');
      if (!(await verifyAdminPassword(passcode))) {
        res.status(401).json({ error: 'Invalid admin passcode.' });
        return;
      }
      reservation.releaseOnSuccess();
      res.json({ ok: true, token: issueAdminToken() });
    })
  );

  app.post('/api/admin/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    revokeAdminToken(token);
    res.json({ ok: true });
  });

  // =========================================================================
  // PROTECTED ADMIN ANALYTICS, AD SPEND, LEADS, ROUTING & DOWNLINE ENDPOINTS
  // =========================================================================

  app.get(
    '/api/admin/analytics',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const startDate =
        typeof req.query.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate)
          ? req.query.startDate
          : undefined;
      const endDate =
        typeof req.query.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate)
          ? req.query.endDate
          : undefined;
      const utmSource =
        typeof req.query.utm_source === 'string' && req.query.utm_source.trim()
          ? req.query.utm_source.trim()
          : undefined;
      const utmCampaign =
        typeof req.query.utm_campaign === 'string' && req.query.utm_campaign.trim()
          ? req.query.utm_campaign.trim()
          : undefined;
      const utmContent =
        typeof req.query.utm_content === 'string' && req.query.utm_content.trim()
          ? req.query.utm_content.trim()
          : undefined;

      const data = await getCampaignAnalytics({
        startDate,
        endDate,
        utmSource,
        utmCampaign,
        utmContent,
      });
      res.json(data);
    })
  );

  // Priority 2 Fallback Routing Mode (round_robin | city_match | post_webinar_hold)
  app.get(
    '/api/admin/routing-mode',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      res.json({ assignment_mode: await getAssignmentMode() });
    })
  );

  app.put(
    '/api/admin/routing-mode',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as { assignment_mode?: string };
      const mode = body.assignment_mode;
      if (mode !== 'round_robin' && mode !== 'city_match' && mode !== 'post_webinar_hold') {
        res.status(400).json({
          error: 'assignment_mode must be round_robin, city_match, or post_webinar_hold.',
        });
        return;
      }
      await setAssignmentMode(mode as AssignmentMode);
      res.json({ ok: true, assignment_mode: mode });
    })
  );

  // Funnel & scheduler settings (editable directly in /admin)
  app.get(
    '/api/admin/settings',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      res.json({ settings: await getPublicFunnelConfig() });
    })
  );

  app.put(
    '/api/admin/settings',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const calIdUrlRaw = typeof body.CAL_ID_URL === 'string' ? body.CAL_ID_URL.trim() : '';
      const webinarGgUrlRaw =
        typeof body.WEBINAR_GG_URL === 'string' ? body.WEBINAR_GG_URL.trim() : '';
      const seriesIdProvided = typeof body.WEBINAR_GG_SERIES_ID === 'string';
      const seriesIdRaw = seriesIdProvided
        ? (body.WEBINAR_GG_SERIES_ID as string).trim()
        : '';
      const slot1IdProvided = typeof body.WEBINAR_GG_SLOT_1_ID === 'string';
      const slot1IdRaw = slot1IdProvided ? (body.WEBINAR_GG_SLOT_1_ID as string).trim() : '';
      const slot1LabelProvided = typeof body.WEBINAR_GG_SLOT_1_LABEL === 'string';
      const slot1LabelRaw = slot1LabelProvided
        ? (body.WEBINAR_GG_SLOT_1_LABEL as string).trim().slice(0, 120)
        : '';
      const slot2IdProvided = typeof body.WEBINAR_GG_SLOT_2_ID === 'string';
      const slot2IdRaw = slot2IdProvided ? (body.WEBINAR_GG_SLOT_2_ID as string).trim() : '';
      const slot2LabelProvided = typeof body.WEBINAR_GG_SLOT_2_LABEL === 'string';
      const slot2LabelRaw = slot2LabelProvided
        ? (body.WEBINAR_GG_SLOT_2_LABEL as string).trim().slice(0, 120)
        : '';
      const videoUrlRaw = typeof body.VIDEO_URL === 'string' ? body.VIDEO_URL.trim() : '';
      const embedModeRaw =
        typeof body.CAL_EMBED_MODE === 'string' ? body.CAL_EMBED_MODE.trim() : '';
      const waRaw =
        typeof body.WHATSAPP_NUMBER === 'string' ? body.WHATSAPP_NUMBER.replace(/\D/g, '') : '';
      const msgRaw =
        typeof body.PREFILLED_MESSAGE === 'string'
          ? body.PREFILLED_MESSAGE.trim().slice(0, 300)
          : '';
      const unlockRaw = Number(body.UNLOCK_AT_PERCENT);

      let normalizedCalIdUrl: string | undefined;
      if (calIdUrlRaw) {
        try {
          const parsed = new URL(calIdUrlRaw);
          const host = parsed.hostname.toLowerCase();
          const cleanedPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
          if (
            (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
            (host !== 'cal.id' && host !== 'www.cal.id') ||
            !cleanedPath ||
            !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(cleanedPath)
          ) {
            res.status(400).json({
              error:
                'Please enter a valid Cal ID event URL (e.g., https://cal.id/rajivmehta/bizopp-meeting).',
            });
            return;
          }
          normalizedCalIdUrl = `https://cal.id/${cleanedPath}`;
        } catch {
          res.status(400).json({
            error:
              'Please enter a valid Cal ID event URL (e.g., https://cal.id/rajivmehta/bizopp-meeting).',
          });
          return;
        }
      }

      if (webinarGgUrlRaw) {
        try {
          const parsed = new URL(webinarGgUrlRaw);
          const host = parsed.hostname.toLowerCase();
          if (
            (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
            (host !== 'webinar.gg' && host !== 'www.webinar.gg') ||
            !/^\/embed\/[^/]+\/?$/.test(parsed.pathname)
          ) {
            res.status(400).json({
              error: 'Please enter a valid webinar.gg public embed URL.',
            });
            return;
          }
        } catch {
          res.status(400).json({
            error: 'Please enter a valid webinar.gg public embed URL.',
          });
          return;
        }
      }

      if (videoUrlRaw) {
        try {
          const parsed = new URL(videoUrlRaw);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            res.status(400).json({ error: 'Video URL must start with https:// or http://.' });
            return;
          }
        } catch {
          res.status(400).json({ error: 'Please enter a valid MP4 video URL.' });
          return;
        }
      }

      if (embedModeRaw && embedModeRaw !== 'inline' && embedModeRaw !== 'new_tab') {
        res.status(400).json({ error: 'CAL_EMBED_MODE must be inline or new_tab.' });
        return;
      }

      if (waRaw && (waRaw.length < 7 || waRaw.length > 15)) {
        res
          .status(400)
          .json({ error: 'WhatsApp number must be 7 to 15 digits including country code.' });
        return;
      }

      const unlockPercent =
        Number.isFinite(unlockRaw) && unlockRaw >= 1 && unlockRaw <= 100
          ? Math.round(unlockRaw)
          : undefined;

      if (seriesIdProvided && seriesIdRaw && !isValidWebinarSeriesId(seriesIdRaw)) {
        res.status(400).json({
          error: 'Please enter a valid Webinar.gg Series ID (alphanumeric, hyphens, underscores).',
        });
        return;
      }

      let normalizedSlot1Id: string | undefined;
      if (slot1IdProvided) {
        const parsedSlot1 = normalizeWebinarGgSlotId(slot1IdRaw);
        if (parsedSlot1 === null) {
          res.status(400).json({
            error:
              'Please enter a valid Webinar.gg Slot 1 ID/path (e.g. /api/v1/webinars/your-id or webinar.gg URL).',
          });
          return;
        }
        normalizedSlot1Id = parsedSlot1;
      }

      let normalizedSlot2Id: string | undefined;
      if (slot2IdProvided) {
        const parsedSlot2 = normalizeWebinarGgSlotId(slot2IdRaw);
        if (parsedSlot2 === null) {
          res.status(400).json({
            error:
              'Please enter a valid Webinar.gg Slot 2 ID/path (e.g. /api/v1/webinars/your-id or webinar.gg URL).',
          });
          return;
        }
        normalizedSlot2Id = parsedSlot2;
      }

      await saveFunnelSettings({
        cal_id_url: normalizedCalIdUrl,
        webinar_gg_url: webinarGgUrlRaw || undefined,
        webinar_gg_series_id: seriesIdProvided ? seriesIdRaw : undefined,
        webinar_gg_slot_1_id: normalizedSlot1Id,
        webinar_gg_slot_1_label: slot1LabelProvided ? slot1LabelRaw : undefined,
        webinar_gg_slot_2_id: normalizedSlot2Id,
        webinar_gg_slot_2_label: slot2LabelProvided ? slot2LabelRaw : undefined,
        video_url: videoUrlRaw || undefined,
        cal_embed_mode:
          embedModeRaw === 'inline' || embedModeRaw === 'new_tab' ? embedModeRaw : undefined,
        whatsapp_number: waRaw || undefined,
        prefilled_message: msgRaw || undefined,
        unlock_at_percent: unlockPercent,
      });

      res.json({ ok: true, settings: await getPublicFunnelConfig() });
    })
  );

  // Ad Spend Logs (INR)
  app.get(
    '/api/admin/ad-spend',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      const result = await query(
        'SELECT * FROM ad_spend_logs ORDER BY spend_date DESC, id DESC LIMIT 250'
      );
      res.json({ logs: result.rows });
    })
  );

  app.post(
    '/api/admin/ad-spend',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const spendDate = typeof body.spend_date === 'string' ? body.spend_date.trim() : '';
      const utmSource = sanitizeUtm(body.utm_source, '');
      const utmCampaign = sanitizeUtm(body.utm_campaign, '');
      const utmContent = sanitizeUtm(body.utm_content, 'default');
      const amountInr = Number(body.amount_inr);
      const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 240) : '';

      if (!/^\d{4}-\d{2}-\d{2}$/.test(spendDate)) {
        res.status(400).json({ error: 'Spend date must be YYYY-MM-DD.' });
        return;
      }
      if (!utmSource || !utmCampaign) {
        res.status(400).json({ error: 'utm_source and utm_campaign are required.' });
        return;
      }
      if (!Number.isFinite(amountInr) || amountInr < 0) {
        res.status(400).json({ error: 'amount_inr must be a valid non-negative number.' });
        return;
      }

      const result = await query<{ id: number }>(
        `INSERT INTO ad_spend_logs (spend_date, utm_source, utm_campaign, utm_content, amount_inr, notes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          spendDate,
          utmSource,
          utmCampaign,
          utmContent,
          Number(amountInr.toFixed(2)),
          notes,
          new Date().toISOString(),
        ]
      );

      res.status(201).json({ ok: true, id: result.rows[0].id });
    })
  );

  app.delete(
    '/api/admin/ad-spend/:id',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid ad spend log ID.' });
        return;
      }
      await query('DELETE FROM ad_spend_logs WHERE id = $1', [id]);
      res.json({ ok: true });
    })
  );

  // Admin WhatsApp Outbox Jobs & Timeout Reconciliation
  app.get(
    '/api/admin/whatsapp-jobs',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const statusFilter =
        typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
      const channelFilterRaw =
        typeof req.query.channel === 'string' ? req.query.channel.trim().toLowerCase() : '';
      const channelFilter =
        channelFilterRaw === 'whatsapp' || channelFilterRaw === 'telegram'
          ? channelFilterRaw
          : '';
      const whereParts: string[] = [];
      const whereParams: unknown[] = [];
      if (statusFilter) {
        whereParams.push(statusFilter);
        whereParts.push(`status = $${whereParams.length}`);
      }
      if (channelFilter) {
        whereParams.push(channelFilter);
        whereParts.push(`channel = $${whereParams.length}`);
      }
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
      const jobsRes = await query<{
        id: number;
        job_key: string;
        channel: string;
        recipient_role: string;
        workflow: string;
        lead_id: number | null;
        webinar_registration_id: number | null;
        downline_id: number | null;
        masked_phone: string;
        destination_ref: string | null;
        provider: string | null;
        provider_message_id: string | null;
        status: string;
        attempts: number;
        max_attempts: number;
        last_http_status: number | null;
        last_error_code: string | null;
        last_error_message: string | null;
        next_attempt_at: string | Date;
        accepted_at: string | Date | null;
        reconciled_at: string | Date | null;
        created_at: string | Date;
        updated_at: string | Date;
      }>(
        `SELECT id, job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, downline_id,
                CASE WHEN phone_key <> '' THEN '***' || right(phone_key, 4) ELSE 'telegram' END AS masked_phone,
                destination_ref,
                provider, provider_message_id, status, attempts, max_attempts,
                last_http_status, last_error_code, last_error_message,
                next_attempt_at, accepted_at, reconciled_at, created_at, updated_at
         FROM whatsapp_outbound_jobs
         ${whereSql}
         ORDER BY updated_at DESC, id DESC
         LIMIT 150`,
        whereParams
      );

      const logsRes = await query<{
        id: number;
        job_id: number | null;
        job_key: string | null;
        channel: string;
        recipient_role: string;
        workflow: string;
        provider: string;
        masked_phone: string;
        destination_ref: string | null;
        lead_id: number | null;
        downline_id: number | null;
        status: string;
        accepted: boolean;
        delivery_confirmed: boolean;
        retryable: boolean;
        http_status: number | null;
        provider_message_id: string | null;
        error_code: string | null;
        error_message: string | null;
        attempts: number;
        reconciled_at: string | Date | null;
        created_at: string | Date;
      }>(
        `SELECT id, job_id, job_key, channel, recipient_role, workflow, provider,
                CASE WHEN phone_key <> '' THEN '***' || right(phone_key, 4) ELSE 'telegram' END AS masked_phone,
                destination_ref,
                lead_id, downline_id, status, accepted, delivery_confirmed, retryable,
                http_status, provider_message_id, error_code, error_message,
                attempts, reconciled_at, created_at
         FROM whatsapp_message_logs
         ORDER BY id DESC
         LIMIT 100`
      );

      const countsRes = await query<{
        channel: string;
        status: string;
        provider: string | null;
        last_error_code: string | null;
        count: string;
      }>(
        `SELECT channel, status, provider, last_error_code, COUNT(*)::text AS count
         FROM whatsapp_outbound_jobs
         GROUP BY channel, status, provider, last_error_code`
      );

      const blockedUnavailableCount = countsRes.rows
        .filter((r) => r.status === 'blocked_provider_unavailable')
        .reduce((sum, r) => sum + (Number.parseInt(r.count, 10) || 0), 0);
      const blockedWhatsAppDisabledCount = countsRes.rows
        .filter(
          (r) =>
            r.status === 'blocked_provider_unavailable' &&
            r.channel !== 'telegram' &&
            r.last_error_code === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE
        )
        .reduce((sum, r) => sum + (Number.parseInt(r.count, 10) || 0), 0);
      const blockedTelegramUnavailableCount = countsRes.rows
        .filter((r) => r.status === 'blocked_provider_unavailable' && r.channel === 'telegram')
        .reduce((sum, r) => sum + (Number.parseInt(r.count, 10) || 0), 0);

      const jobs = jobsRes.rows.map((row) => ({
        ...row,
        delivery_stages: deriveWhatsAppDeliveryStages({
          status: row.status,
          provider: row.provider,
          attempts: row.attempts,
          accepted_at: row.accepted_at,
          reconciled_at: row.reconciled_at,
          last_error_code: (row as { last_error_code?: string | null }).last_error_code ?? null,
        }),
      }));

      const logs = logsRes.rows.map((row) => ({
        ...row,
        delivery_stages: deriveWhatsAppDeliveryStages({
          status: row.status,
          provider: row.provider,
          attempts: row.attempts,
          accepted: row.accepted,
          reconciled_at: row.reconciled_at,
          last_error_code: (row as { error_code?: string | null }).error_code ?? null,
        }),
      }));

      const tgAvailability = getTelegramProviderAvailability();
      const telegramIntegrationStatus = tgAvailability.deliveryAvailable
        ? 'operational'
        : tgAvailability.valid
          ? 'configured_disabled'
          : 'unconfigured';

      const whatsappLeadNotificationsEnabled = isWhatsAppLeadNotificationsEnabled();

      res.json({
        jobs,
        logs,
        summary: countsRes.rows,
        blockedUnavailableCount,
        blockedWhatsAppDisabledCount,
        blockedTelegramUnavailableCount,
        reconciliationPolicy: {
          wanotifierDeliveryWebhooksSupported: false,
          reconciliationSource: 'WANotifier Dashboard -> Analytics & Reports -> Notifications',
          whatsappLeadNotificationsEnabled,
          telegramIntegrationStatus,
          telegramWebhookRouteImplemented: tgAvailability.webhookRouteImplemented,
          telegramWebhookRegistered: tgAvailability.webhookRegistered,
          telegramGlobalNotificationsEnabled: tgAvailability.globalNotificationsEnabled,
          telegramLiveVerified: tgAvailability.liveVerified,
        },
      });
    })
  );

  app.post(
    '/api/admin/whatsapp-jobs/:id/reconcile',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const jobId = parseInt(req.params.id, 10);
      if (!Number.isInteger(jobId) || jobId <= 0) {
        res.status(400).json({ error: 'Invalid WhatsApp job ID.' });
        return;
      }
      const body = (req.body || {}) as { action?: string; providerMessageId?: string };
      if (body.action !== 'confirm_sent' && body.action !== 'requeue_retry') {
        res.status(400).json({ error: 'action must be "confirm_sent" or "requeue_retry".' });
        return;
      }

      const result = await reconcileOutboundWhatsAppJob(jobId, body.action, {
        providerMessageId: body.providerMessageId,
        telegramOperational: getTelegramProviderAvailability().deliveryAvailable,
        whatsappOperational: isWhatsAppLeadNotificationsEnabled(),
      });
      if (!result.found) {
        res.status(404).json({ error: 'WhatsApp outbox job not found.' });
        return;
      }
      if (result.blocked) {
        res.status(409).json({
          error: result.error || 'Blocked unavailable job cannot be marked sent.',
          status: result.status,
        });
        return;
      }
      res.json({ ok: true, id: jobId, status: result.status, flagSynced: result.flagSynced });
    })
  );

  // Leads & Outcome Updates
  app.get(
    '/api/admin/leads',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '100'), 10) || 100));
      const result = await query(
        `SELECT l.*,
                d.sponsor_code AS assigned_sponsor_code,
                d.member_name AS assigned_member_name,
                s.browser_env,
                s.browser_group,
                te.time_to_unlock_sec,
                te.is_scrubber,
                wr_latest.status AS webinar_registration_status,
                wr_latest.webinar_start_utc AS webinar_registration_start_utc,
                COALESCE(wr_latest.status = 'pending_schedule' AND wr_latest.cancelled_at IS NULL, FALSE) AS webinar_schedule_pending
         FROM leads l
         LEFT JOIN downlines d ON d.id = COALESCE(l.assigned_downline_id, l.downline_slot)
         LEFT JOIN funnel_sessions s ON s.session_id = l.session_id
         LEFT JOIN telemetry_events te ON te.session_id = l.session_id AND te.event_type = 'cta_unlock'
         LEFT JOIN LATERAL (
           SELECT status, webinar_start_utc, cancelled_at
           FROM webinar_registrations wr
           WHERE wr.lead_id = l.id
           ORDER BY wr.id DESC
           LIMIT 1
         ) wr_latest ON TRUE
         ORDER BY l.id DESC
         LIMIT $1`,
        [limit]
      );
      res.json({ leads: result.rows });
    })
  );

  app.patch(
    '/api/admin/leads/:id/outcome',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid lead ID.' });
        return;
      }

      const body = (req.body || {}) as {
        booking_status?: string;
        downline_slot?: number | null;
        assigned_downline_id?: number | null;
      };
      const now = new Date().toISOString();

      if (body.booking_status !== undefined) {
        if (!['lead', 'booked', 'attended', 'closed'].includes(body.booking_status)) {
          res.status(400).json({ error: 'Status must be lead, booked, attended, or closed.' });
          return;
        }
      }

      const usingDownlineId = body.assigned_downline_id !== undefined;
      const slotRaw = usingDownlineId ? body.assigned_downline_id : body.downline_slot;
      let parsedTarget: { id: number; slot_number: number } | null | undefined;
      if (slotRaw !== undefined) {
        if (slotRaw === null || slotRaw === 0) {
          parsedTarget = null;
        } else {
          const parsedNum = parseInt(String(slotRaw), 10);
          if (!Number.isInteger(parsedNum) || parsedNum < 1) {
            res.status(400).json({
              error: 'assigned_downline_id must be a positive downline ID (or null).',
            });
            return;
          }
          const dlRes = await query<{ id: number; slot_number: number }>(
            usingDownlineId
              ? 'SELECT id, slot_number FROM downlines WHERE id = $1 LIMIT 1'
              : 'SELECT id, slot_number FROM downlines WHERE slot_number = $1 OR id = $1 ORDER BY (slot_number = $1) DESC LIMIT 1',
            [parsedNum]
          );
          if (!dlRes.rows[0]) {
            res.status(404).json({ error: 'Selected downline does not exist.' });
            return;
          }
          parsedTarget = dlRes.rows[0];
        }
      }

      await withTransaction(async (client) => {
        if (body.booking_status !== undefined) {
          const status = body.booking_status;
          await client.query(
            `UPDATE leads
             SET booking_status = $1,
                 booked_at = CASE WHEN $1::text IN ('booked', 'attended', 'closed') THEN COALESCE(booked_at, $2::text) ELSE NULL END,
                 attended_at = CASE WHEN $1::text IN ('attended', 'closed') THEN COALESCE(attended_at, $2::text) ELSE NULL END,
                 closed_at = CASE WHEN $1::text = 'closed' THEN COALESCE(closed_at, $2::text) ELSE NULL END
             WHERE id = $3`,
            [status, now, id]
          );
          if (status === 'lead') {
            await cancelBookingRemindersForLead(id, 'admin_reverted_to_lead', { runner: client });
          } else {
            await cancelPendingLeadNudges(id, `admin_status_${status}`, client);
          }
        }

        if (parsedTarget !== undefined) {
          if (parsedTarget === null) {
            await client.query(
              "UPDATE leads SET assigned_downline_id = NULL, downline_slot = NULL, assignment_source = 'post_webinar_hold' WHERE id = $1",
              [id]
            );
          } else {
            await client.query(
              "UPDATE leads SET assigned_downline_id = $1, downline_slot = $2, assignment_source = 'manual' WHERE id = $3",
              [parsedTarget.id, parsedTarget.slot_number, id]
            );
          }
        }
      });

      res.json({ ok: true });
    })
  );

  // Downline roster supports an unbounded number of records; slot_number is ordering only.
  app.get(
    ['/api/admin/downlines', '/api/admin/downline-slots'],
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      const [slotsRes, assignmentMode] = await Promise.all([
        query(
          `SELECT d.id, d.slot_number, d.sponsor_code, d.member_id, d.member_name, d.whatsapp_phone, d.city, d.is_active, d.leads_assigned_count,
                  d.whatsapp_opt_in, d.whatsapp_opt_in_at, d.whatsapp_consent_source, d.whatsapp_consent_version,
                  COALESCE(d.whatsapp_opt_out, FALSE) AS whatsapp_opt_out, d.whatsapp_opt_out_at,
                  d.updated_at,
                  ta.status AS tg_account_status,
                  ta.telegram_username AS tg_username,
                  COALESCE(ta.notifications_enabled, FALSE) AS tg_notifications_enabled,
                  COALESCE(ta.opted_out, FALSE) AS tg_opted_out,
                  ta.verified_at AS tg_verified_at,
                  pt.expires_at AS tg_pending_expires_at,
                  pt.code_hint AS tg_pending_code_hint,
                  EXISTS (
                    SELECT 1 FROM dl_telegram_accounts old_ta
                    WHERE old_ta.downline_id = d.id AND old_ta.status = 'unbound'
                  ) AS tg_has_historical_unbound
           FROM downlines d
           LEFT JOIN LATERAL (
             SELECT status, telegram_username, notifications_enabled, opted_out, verified_at
             FROM dl_telegram_accounts
             WHERE downline_id = d.id AND status <> 'unbound'
             ORDER BY id DESC
             LIMIT 1
           ) ta ON TRUE
           LEFT JOIN LATERAL (
             SELECT expires_at, code_hint
             FROM dl_telegram_verification_tokens
             WHERE downline_id = d.id
               AND used_at IS NULL
               AND revoked_at IS NULL
               AND expires_at > NOW()
             ORDER BY id DESC
             LIMIT 1
           ) pt ON TRUE
           ORDER BY d.slot_number ASC`
        ),
        getAssignmentMode(),
      ]);
      const now = new Date();
      const rows = slotsRes.rows.map((row) => {
        const r = row as Record<string, unknown>;
        const acctStatus =
          r.tg_account_status === 'active' || r.tg_account_status === 'blocked'
            ? (r.tg_account_status as 'active' | 'blocked')
            : null;
        const derivedState = deriveTelegramAccountState({
          downlineIsActive: Boolean(r.is_active),
          account: acctStatus
            ? {
                status: acctStatus,
                notifications_enabled: Boolean(r.tg_notifications_enabled),
                opted_out: Boolean(r.tg_opted_out),
              }
            : null,
          hasHistoricalUnbound: Boolean(r.tg_has_historical_unbound),
          pendingToken: r.tg_pending_expires_at
            ? {
                used_at: null,
                revoked_at: null,
                expires_at: r.tg_pending_expires_at as string | Date,
              }
            : null,
          now,
        });
        return {
          ...r,
          telegram_status: derivedState,
          telegram_account_status: acctStatus,
          telegram_username: r.tg_username ?? null,
          telegram_notifications_enabled: Boolean(r.tg_notifications_enabled),
          telegram_opted_out: Boolean(r.tg_opted_out),
          telegram_verified_at: r.tg_verified_at ?? null,
          telegram_pending_expires_at: r.tg_pending_expires_at ?? null,
          telegram_pending_code_hint: r.tg_pending_code_hint ?? null,
        };
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ downlines: rows, slots: rows, assignment_mode: assignmentMode });
    })
  );

  app.post(
    ['/api/admin/downlines', '/api/admin/downline-slots'],
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as {
        slot_number?: number;
        sponsor_code?: string;
        member_id?: string;
        member_name?: string;
        whatsapp_phone?: string;
        city?: string;
        is_active?: boolean;
        whatsapp_opt_in?: boolean | null;
        whatsapp_consent_source?: string;
      };

      const maxRes = await query<{ next_slot: number }>(
        'SELECT COALESCE(MAX(slot_number), 0) + 1 AS next_slot FROM downlines'
      );
      const slotNumber =
        body.slot_number !== undefined ? Number(body.slot_number) : maxRes.rows[0].next_slot;

      if (!Number.isInteger(slotNumber) || slotNumber < 1) {
        res.status(400).json({ error: 'slot_number must be an integer >= 1.' });
        return;
      }

      const code = String(body.sponsor_code || `DL${String(slotNumber).padStart(2, '0')}`)
        .trim()
        .toUpperCase();
      if (!isValidSponsorCode(code)) {
        res.status(400).json({
          error: `Slot ${slotNumber} sponsor_code must be alphanumeric (e.g. DL01).`,
        });
        return;
      }

      const trimmedId = String(body.member_id || '').trim();
      if (trimmedId !== '' && !isValidTwelveDigitId(trimmedId)) {
        res.status(400).json({
          error: `Slot ${slotNumber} Member ID must be exactly 12 digits (e.g. 910000847301) or blank.`,
        });
        return;
      }

      const now = new Date().toISOString();
      try {
        const insertRes = await query<{ id: number }>(
          `INSERT INTO downlines (
            slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
          RETURNING id, slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count,
                    whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
                    COALESCE(whatsapp_opt_out, FALSE) AS whatsapp_opt_out, whatsapp_opt_out_at, updated_at`,
          [
            slotNumber,
            code,
            trimmedId,
            String(body.member_name || '').trim().slice(0, 100),
            String(body.whatsapp_phone || '').trim().slice(0, 32),
            String(body.city || '').trim().slice(0, 80),
            body.is_active !== false,
            now,
          ]
        );
        const insertedRow = insertRes.rows[0];
        res.status(201).json({ ok: true, downline: insertedRow, slot: insertedRow });
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          res.status(409).json({
            error: `Slot #${slotNumber} or sponsor_code "${code}" already exists.`,
          });
          return;
        }
        throw err;
      }
    })
  );

  app.put(
    ['/api/admin/downlines', '/api/admin/downline-slots'],
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as {
        downlines?: Array<{
          slot_number: number;
          sponsor_code?: string;
          member_id: string;
          member_name: string;
          whatsapp_phone?: string;
          city?: string;
          is_active?: boolean;
          whatsapp_opt_in?: boolean | null;
        }>;
        slots?: Array<{
          slot_number: number;
          sponsor_code?: string;
          member_id: string;
          member_name: string;
          whatsapp_phone?: string;
          city?: string;
          is_active?: boolean;
          whatsapp_opt_in?: boolean | null;
        }>;
      };
      const roster = body.downlines ?? body.slots;
      if (!Array.isArray(roster)) {
        res.status(400).json({ error: 'downlines array is required.' });
        return;
      }

      const seenSlots = new Set<number>();
      const seenCodes = new Set<string>();
      for (const s of roster) {
        if (!Number.isInteger(s.slot_number) || s.slot_number < 1) {
          res.status(400).json({ error: 'Each slot_number must be an integer >= 1.' });
          return;
        }
        if (seenSlots.has(s.slot_number)) {
          res.status(400).json({ error: `Duplicate slot_number #${s.slot_number} in request.` });
          return;
        }
        seenSlots.add(s.slot_number);

        const code = String(s.sponsor_code || `DL${String(s.slot_number).padStart(2, '0')}`)
          .trim()
          .toUpperCase();
        if (!isValidSponsorCode(code)) {
          res.status(400).json({
            error: `Slot ${s.slot_number} sponsor_code must be alphanumeric (e.g. DL01).`,
          });
          return;
        }
        if (seenCodes.has(code)) {
          res.status(400).json({ error: `Duplicate sponsor_code "${code}" across downline slots.` });
          return;
        }
        seenCodes.add(code);

        const trimmedId = String(s.member_id || '').trim();
        if (trimmedId !== '' && !isValidTwelveDigitId(trimmedId)) {
          res.status(400).json({
            error: `Slot ${s.slot_number} Member ID must be exactly 12 digits (e.g. 910000847301) or blank.`,
          });
          return;
        }
      }

      const now = new Date().toISOString();

      try {
        await withTransaction(async (client) => {
          // Avoid transient UNIQUE constraint collision if two slots swap sponsor_codes
          const ts = Date.now();
          for (const s of roster) {
            await client.query('UPDATE downlines SET sponsor_code = $1 WHERE slot_number = $2', [
              `__TMP_${s.slot_number}_${ts}`,
              s.slot_number,
            ]);
          }
          for (const s of roster) {
            const code = String(s.sponsor_code || `DL${String(s.slot_number).padStart(2, '0')}`)
              .trim()
              .toUpperCase();
            await client.query(
              `INSERT INTO downlines (
                slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
              ON CONFLICT (slot_number) DO UPDATE SET
                sponsor_code = EXCLUDED.sponsor_code,
                member_id = EXCLUDED.member_id,
                member_name = EXCLUDED.member_name,
                whatsapp_phone = EXCLUDED.whatsapp_phone,
                city = EXCLUDED.city,
                is_active = EXCLUDED.is_active,
                updated_at = EXCLUDED.updated_at`,
              [
                s.slot_number,
                code,
                String(s.member_id || '').trim(),
                String(s.member_name || '').trim().slice(0, 100),
                String(s.whatsapp_phone || '').trim().slice(0, 32),
                String(s.city || '').trim().slice(0, 80),
                s.is_active !== false,
                now,
              ]
            );
          }
        });
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          res.status(409).json({
            error: 'A sponsor_code conflicts with an existing downline record.',
          });
          return;
        }
        throw err;
      }

      res.json({ ok: true, count: roster.length });
    })
  );

  const updateDownlineHandler = asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      res.status(400).json({ error: 'Invalid downline ID.' });
      return;
    }

    const body = (req.body || {}) as {
      sponsor_code?: string;
      member_id?: string;
      member_name?: string;
      whatsapp_phone?: string;
      city?: string;
      is_active?: boolean;
      whatsapp_opt_in?: boolean | null;
      whatsapp_consent_source?: string;
    };
    const code =
      body.sponsor_code === undefined ? null : String(body.sponsor_code).trim().toUpperCase();
    if (code !== null && !isValidSponsorCode(code)) {
      res.status(400).json({ error: 'sponsor_code must be alphanumeric, 2–20 characters.' });
      return;
    }

    const memberId = body.member_id === undefined ? null : String(body.member_id).trim();
    if (memberId !== null && memberId !== '' && !isValidTwelveDigitId(memberId)) {
      res.status(400).json({ error: 'member_id must be exactly 12 digits or blank.' });
      return;
    }

    try {
      const updated = await query<{ id: number; whatsapp_phone: string }>(
        `UPDATE downlines
         SET sponsor_code = COALESCE($2, sponsor_code),
             member_id = COALESCE($3, member_id),
             member_name = COALESCE($4, member_name),
             whatsapp_phone = COALESCE($5, whatsapp_phone),
             city = COALESCE($6, city),
             is_active = COALESCE($7, is_active),
             updated_at = $8
         WHERE id = $1
         RETURNING id, slot_number, sponsor_code, member_id, member_name,
                   whatsapp_phone, city, is_active, leads_assigned_count,
                   whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_consent_source, whatsapp_consent_version,
                   COALESCE(whatsapp_opt_out, FALSE) AS whatsapp_opt_out, whatsapp_opt_out_at, updated_at`,
        [
          id,
          code,
          memberId,
          body.member_name === undefined ? null : String(body.member_name).trim().slice(0, 100),
          body.whatsapp_phone === undefined
            ? null
            : String(body.whatsapp_phone).trim().slice(0, 32),
          body.city === undefined ? null : String(body.city).trim().slice(0, 80),
          typeof body.is_active === 'boolean' ? body.is_active : null,
          new Date().toISOString(),
        ]
      );
      if (!updated.rows[0]) {
        res.status(404).json({ error: 'Downline not found.' });
        return;
      }
      res.json({ ok: true, downline: updated.rows[0] });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        res.status(409).json({ error: 'sponsor_code is already assigned to another downline.' });
        return;
      }
      throw err;
    }
  });

  app.put(
    '/api/admin/downlines/:id',
    requireAdminAuth,
    updateDownlineHandler
  );
  app.patch(
    '/api/admin/downlines/:id',
    requireAdminAuth,
    updateDownlineHandler
  );

  app.delete(
    ['/api/admin/downlines/:id', '/api/admin/downline-slots/:id'],
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ error: 'Invalid downline ID.' });
        return;
      }

      const deleted = await withTransaction(async (client) => {
        await client.query(
          'UPDATE leads SET assigned_downline_id = NULL, downline_slot = NULL WHERE assigned_downline_id = $1',
          [id]
        );
        const delRes = await client.query<{ id: number }>(
          'DELETE FROM downlines WHERE id = $1 RETURNING id',
          [id]
        );
        return (delRes.rowCount ?? 0) > 0;
      });

      if (!deleted) {
        res.status(404).json({ error: 'Downline not found.' });
        return;
      }

      res.json({ ok: true });
    })
  );

  // Admin-only DL Telegram Bot Foundation endpoints (Phase 3 Stage 1)
  // Outbound delivery and live webhook registration remain intentionally disabled.
  const parseStrictPositiveId = (raw: string | undefined): number | null => {
    const trimmed = String(raw || '').trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  };
  const getAdminSessionRef = (req: Request): string => {
    const bearer = extractBearerToken(req);
    if (!bearer) return 'unknown';
    return crypto.createHash('sha256').update(bearer, 'utf8').digest('hex').slice(0, 12);
  };
  const normalizeAdminReasonCode = (raw: unknown, fallback: string): string => {
    if (typeof raw !== 'string') return fallback;
    const cleaned = raw
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    return cleaned.length >= 2 ? cleaned : fallback;
  };

  const setSensitiveTelegramHeaders = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  };

  app.get(
    '/api/admin/telegram/status',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      setSensitiveTelegramHeaders(res);
      const availability = getTelegramProviderAvailability();
      res.json({
        stage: 'phase_3_stage_3',
        configValid: availability.valid,
        webhookRouteImplemented: availability.webhookRouteImplemented,
        webhookRegistered: availability.webhookRegistered,
        webhookVerificationStatus: availability.webhookVerificationStatus,
        outboundSenderImplemented: availability.outboundSenderImplemented,
        globalNotificationsEnabled: availability.globalNotificationsEnabled,
        outboundDeliveryActivated: availability.deliveryAvailable,
        deliveryAvailable: availability.deliveryAvailable,
        liveVerified: availability.liveVerified,
        ...getTelegramConfigSummary(),
      });
    })
  );

  // Read-only classification of blocked Telegram outbox jobs (never auto-requeues).
  app.get(
    '/api/admin/telegram/blocked-jobs',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      setSensitiveTelegramHeaders(res);
      const report = await inspectBlockedTelegramJobs();
      const availability = getTelegramProviderAvailability();
      res.json({
        ...report,
        telegramDeliveryAvailable: availability.deliveryAvailable,
        autoRequeueEnabled: false,
      });
    })
  );

  app.get(
    '/api/admin/downlines/:id/telegram',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      setSensitiveTelegramHeaders(res);
      const id = parseStrictPositiveId(req.params.id);
      if (id === null) {
        res.status(400).json({ error: 'Invalid downline ID.' });
        return;
      }

      const [dlRes, accountRes, pendingTokenRes, unboundRes, auditRes] = await Promise.all([
        query<{ id: number; sponsor_code: string | null; member_name: string; is_active: boolean }>(
          'SELECT id, sponsor_code, member_name, is_active FROM downlines WHERE id = $1 LIMIT 1',
          [id]
        ),
        query<{
          id: number;
          downline_id: number;
          telegram_user_id: string | number;
          telegram_chat_id: string | number;
          telegram_username: string | null;
          status: 'active' | 'blocked' | 'unbound';
          notifications_enabled: boolean;
          opted_out: boolean;
          opted_out_at: string | Date | null;
          opt_out_reason: string | null;
          verified_at: string | Date;
          reactivated_at: string | Date | null;
          unbound_at: string | Date | null;
          created_at: string | Date;
          updated_at: string | Date;
        }>(
          `SELECT id, downline_id, telegram_user_id, telegram_chat_id, telegram_username,
                  status, notifications_enabled, opted_out, opted_out_at, opt_out_reason,
                  verified_at, reactivated_at, unbound_at, created_at, updated_at
           FROM dl_telegram_accounts
           WHERE downline_id = $1 AND status <> 'unbound'
           LIMIT 1`,
          [id]
        ),
        query<{
          id: number;
          code_hint: string | null;
          delivery_channel: string | null;
          expires_at: string | Date;
          created_at: string | Date;
          created_by: string;
        }>(
          `SELECT id, code_hint, delivery_channel, expires_at, created_at, created_by
           FROM dl_telegram_verification_tokens
           WHERE downline_id = $1
             AND used_at IS NULL
             AND revoked_at IS NULL
             AND expires_at > NOW()
           ORDER BY id DESC
           LIMIT 1`,
          [id]
        ),
        query<{ last_unbound_at: string | Date | null; cnt: string }>(
          `SELECT MAX(unbound_at) AS last_unbound_at, COUNT(*)::text AS cnt
           FROM dl_telegram_accounts
           WHERE downline_id = $1 AND status = 'unbound'`,
          [id]
        ),
        query(
          `SELECT id, downline_id, telegram_account_id, verification_token_id,
                  telegram_user_id, telegram_chat_id, event_type, actor,
                  reason_code, telegram_update_id, details, created_at
           FROM dl_telegram_audit_events
           WHERE downline_id = $1
           ORDER BY id DESC
           LIMIT 50`,
          [id]
        ),
      ]);

      const dl = dlRes.rows[0];
      if (!dl) {
        res.status(404).json({ error: 'Downline not found.' });
        return;
      }

      const account = accountRes.rows[0] ?? null;
      const pendingToken = pendingTokenRes.rows[0] ?? null;
      const hasHistoricalUnbound = Number.parseInt(unboundRes.rows[0]?.cnt || '0', 10) > 0;
      const lastUnboundAt = unboundRes.rows[0]?.last_unbound_at ?? null;
      const derivedState = deriveTelegramAccountState({
        downlineIsActive: Boolean(dl.is_active),
        account,
        hasHistoricalUnbound,
        pendingToken: pendingToken
          ? {
              used_at: null,
              revoked_at: null,
              expires_at: pendingToken.expires_at,
            }
          : null,
      });

      const tgAvailability = getTelegramProviderAvailability();
      res.json({
        downlineId: id,
        downline: {
          id: dl.id,
          sponsorCode: dl.sponsor_code,
          memberName: dl.member_name,
          isActive: Boolean(dl.is_active),
        },
        derivedState,
        canGenerateLink: Boolean(dl.is_active && !account),
        canUnlink: Boolean(account),
        canReactivate: isTelegramAccountEligibleForReactivation({
          downlineIsActive: Boolean(dl.is_active),
          account,
        }),
        account,
        pendingToken,
        hasHistoricalUnbound,
        lastUnboundAt,
        telegramConfig: {
          configured: tgAvailability.configured,
          valid: tgAvailability.valid,
          botUsername: tgAvailability.botUsername,
          missingKeys: tgAvailability.missingKeys,
          errors: tgAvailability.errors,
          warnings: tgAvailability.warnings,
          verificationTtlMinutes: tgAvailability.verificationTtlMinutes,
          notificationsEnabled: tgAvailability.globalNotificationsEnabled,
          globalNotificationsEnabled: tgAvailability.globalNotificationsEnabled,
          webhookRouteImplemented: tgAvailability.webhookRouteImplemented,
          webhookRegistered: tgAvailability.webhookRegistered,
          outboundSenderImplemented: tgAvailability.outboundSenderImplemented,
          outboundDeliveryActivated: tgAvailability.deliveryAvailable,
          liveVerified: tgAvailability.liveVerified,
        },
        auditEvents: auditRes.rows,
      });
    })
  );

  app.post(
    '/api/admin/downlines/:id/telegram/verification-token',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      setSensitiveTelegramHeaders(res);
      const id = parseStrictPositiveId(req.params.id);
      if (id === null) {
        res.status(400).json({ error: 'Invalid downline ID.' });
        return;
      }

      const tgConfig = getTelegramConfigSummary();
      if (!tgConfig.botUsername) {
        res.status(503).json({
          error:
            'Telegram bot username is not configured on the server. Set a valid TELEGRAM_BOT_USERNAME before generating verification links.',
          code: 'TELEGRAM_NOT_CONFIGURED',
          missingKeys: tgConfig.missingKeys,
        });
        return;
      }

      const body = (req.body || {}) as {
        ttlMinutes?: number;
        deliveryChannel?: string;
      };
      const adminSessionRef = getAdminSessionRef(req);
      const result = await issueVerificationToken({
        downlineId: id,
        // `requireAdminAuth` above is the real authentication boundary.
        authorized: true,
        actor: 'admin',
        createdBy: `admin:${adminSessionRef}`,
        deliveryChannel:
          typeof body.deliveryChannel === 'string' ? body.deliveryChannel : 'out_of_band',
        ttlMinutes: typeof body.ttlMinutes === 'number' ? body.ttlMinutes : undefined,
        metadata: { adminSessionRef },
      });

      if (!result.ok) {
        const status =
          result.code === 'DOWNLINE_NOT_FOUND'
            ? 404
            : result.code === 'DL_ALREADY_LINKED'
              ? 409
              : result.code === 'UNAUTHORIZED'
                ? 403
                : 400;
        res.status(status).json({ error: result.error, code: result.code });
        return;
      }

      if (!result.deepLink) {
        res.status(503).json({
          error: 'Could not construct Telegram verification deep link with the configured bot username.',
          code: 'TELEGRAM_NOT_CONFIGURED',
        });
        return;
      }

      res.status(201).json({
        ok: true,
        tokenId: result.tokenId,
        downlineId: result.downlineId,
        token: result.token,
        codeHint: result.codeHint,
        expiresAt: result.expiresAt,
        deepLink: result.deepLink,
        revokedPreviousCount: result.revokedPreviousCount,
      });
    })
  );

  app.post(
    '/api/admin/downlines/:id/telegram/unlink',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      setSensitiveTelegramHeaders(res);
      const id = parseStrictPositiveId(req.params.id);
      if (id === null) {
        res.status(400).json({ error: 'Invalid downline ID.' });
        return;
      }

      const body = (req.body || {}) as { reasonCode?: string };
      const adminSessionRef = getAdminSessionRef(req);
      const result = await unlinkTelegramAccount({
        downlineId: id,
        // `requireAdminAuth` above is the real authentication boundary.
        authorized: true,
        actor: 'admin',
        reasonCode: normalizeAdminReasonCode(body.reasonCode, 'ADMIN_UNLINKED'),
        details: { adminSessionRef },
      });

      if (!result.ok) {
        res.status(result.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400).json({
          error: result.error,
          code: result.code,
        });
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/admin/downlines/:id/telegram/reactivate',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      setSensitiveTelegramHeaders(res);
      const id = parseStrictPositiveId(req.params.id);
      if (id === null) {
        res.status(400).json({ error: 'Invalid downline ID.' });
        return;
      }

      const [dlCheck, acctCheck] = await Promise.all([
        query<{ is_active: boolean }>('SELECT is_active FROM downlines WHERE id = $1 LIMIT 1', [id]),
        query<{ status: 'active' | 'blocked'; opted_out: boolean }>(
          `SELECT status, opted_out FROM dl_telegram_accounts
           WHERE downline_id = $1 AND status <> 'unbound'
           LIMIT 1`,
          [id]
        ),
      ]);
      const dlRow = dlCheck.rows[0];
      if (!dlRow) {
        res.status(404).json({ error: 'Downline not found.', code: 'DOWNLINE_NOT_FOUND' });
        return;
      }
      if (!dlRow.is_active) {
        res.status(409).json({
          error: 'Cannot reactivate Telegram for an inactive downline. Re-enable the downline first.',
          code: 'DOWNLINE_INACTIVE',
        });
        return;
      }
      const currentAcct = acctCheck.rows[0];
      if (currentAcct && currentAcct.status === 'active' && currentAcct.opted_out) {
        res.status(409).json({
          error:
            'This Telegram account is already active and opted out by the leader. An administrator cannot override a leader opt-out.',
          code: 'OPT_OUT_PROTECTED',
        });
        return;
      }

      const adminSessionRef = getAdminSessionRef(req);
      const result = await reactivateTelegramAccount({
        downlineId: id,
        // `requireAdminAuth` above is the real authentication boundary.
        authorized: true,
        actor: 'admin',
        reasonCode: 'ADMIN_REACTIVATED',
        details: { adminSessionRef },
      });

      if (!result.ok) {
        const status =
          result.code === 'ACCOUNT_NOT_FOUND' ? 404 : result.code === 'INVALID_STATE' ? 409 : 400;
        res.status(status).json({ error: result.error, code: result.code });
        return;
      }
      res.json(result);
    })
  );

  // =========================================================================
  // FRONTEND SERVING (Vite dev middleware or production dist)
  // =========================================================================

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && (err.type === 'entity.parse.failed' || err.status === 400)) {
      console.warn('[Server] Malformed JSON request payload.');
      if (!res.headersSent) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
      }
      return;
    }
    console.error('[Server Error]', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Rajiv's Forever Webinar Funnel server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
