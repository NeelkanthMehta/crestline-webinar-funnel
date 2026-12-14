import 'dotenv/config';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import {
  type AssignmentMode,
  classifyAgeBracket,
  classifyCityTier,
  closePool,
  findMatchingSponsorDownline,
  getAssignmentMode,
  getSavedFunnelSettings,
  initDb,
  isValidSponsorCode,
  isValidTwelveDigitId,
  type MatchedLeadBookingRow,
  normalizeRefId,
  parseBrowserEnv,
  postToMakeWebhook,
  query,
  resolveLeadBookingRouting,
  sanitizeUtm,
  saveFunnelSettings,
  setAssignmentMode,
  withTransaction,
} from './server/db.ts';
import {
  getAdminAuthStatus,
  issueAdminToken,
  requireAdminAuth,
  setupInitialAdminPassword,
  verifyAdminPassword,
} from './server/auth.ts';
import { getCampaignAnalytics } from './server/analytics.ts';
import {
  buildWebinarJoinUrl,
  createWebinarJoinToken,
  fetchSeriesFutureOccurrences,
  getWebinarGgToken,
  inviteWebinarAttendee,
  isValidWebinarOccurrenceId,
  isValidWebinarSeriesId,
} from './server/webinarGg.ts';
import {
  handleGetUpcomingWebinars,
  handleRegisterWebinar,
  handleWebinarWebhook,
  startWebinarReminderScheduler,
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

function safeHttpUrl(raw: string | undefined, fallback: string): string {
  const candidate = (raw || '').trim();
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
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
    CAL_COM_URL: safeHttpUrl(
      saved.cal_com_url || process.env.FUNNEL_CAL_COM_URL,
      'https://cal.com/bopp-meeting'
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
  await initDb();

  const app = express();
  app.disable('x-powered-by');

  // Mount Webinar.gg webhook BEFORE global express.json() so raw body HMAC-SHA256 verification works
  app.post(
    '/api/webinar-webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    asyncHandler(handleWebinarWebhook)
  );

  // Parse JSON while retaining raw body for Cal.com HMAC verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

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

      const leadId =
        typeof body.lead_id === 'number' && Number.isInteger(body.lead_id) ? body.lead_id : null;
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

      res.json({ ok: true, is_scrubber: isScrubber === 1 });
    })
  );

  /**
   * Lead Capture Handler (mounted on both POST /api/lead and POST /api/leads)
   * Accepts full_name/name, age, gender/sex, city/location, whatsapp_phone/phone,
   * sponsor_id/ref, and referral_phone.
   * Pre-links leads.assigned_downline_id immediately if sponsor_id or referral_phone
   * matches a valid record in `downlines` (sponsor_code, member_id, or whatsapp_phone).
   */
  const handleLeadCapture = asyncHandler(async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const sessionId =
      typeof body.session_id === 'string' && body.session_id.trim().length > 0
        ? body.session_id.trim().slice(0, 80)
        : `sess_${crypto.randomBytes(8).toString('hex')}`;

    const fullNameRaw = body.full_name ?? body.name;
    const genderRaw = body.gender ?? body.sex;
    const cityRaw = body.city ?? body.location;
    const whatsappPhoneRaw = body.whatsapp_phone ?? body.phone;
    const emailRaw = body.email;
    const sponsorIdRaw = body.sponsor_id ?? body.ref;
    const referralPhoneRaw = body.referral_phone;

    const name = typeof fullNameRaw === 'string' ? fullNameRaw.trim().slice(0, 120) : '';
    const age =
      typeof body.age === 'number' ? Math.trunc(body.age) : parseInt(String(body.age || ''), 10);
    const sex = typeof genderRaw === 'string' ? genderRaw.trim() : '';
    const location = typeof cityRaw === 'string' ? cityRaw.trim().slice(0, 120) : '';
    const phone = typeof whatsappPhoneRaw === 'string' ? whatsappPhoneRaw.trim().slice(0, 32) : '';
    const phoneDigits = phone.replace(/\D/g, '');
    const email = typeof emailRaw === 'string' ? emailRaw.trim().slice(0, 180).toLowerCase() : '';

    if (name.length < 2) {
      res.status(400).json({ error: 'Please enter your full name.' });
      return;
    }
    if (!Number.isInteger(age) || age < 18 || age > 99) {
      res.status(400).json({ error: 'Age must be between 18 and 99.' });
      return;
    }
    if (!['Male', 'Female', 'Other'].includes(sex)) {
      res.status(400).json({ error: 'Please select a valid gender.' });
      return;
    }
    if (location.length < 2) {
      res.status(400).json({ error: 'Please enter your city or location.' });
      return;
    }
    if (phoneDigits.length < 7 || phoneDigits.length > 15) {
      res.status(400).json({ error: 'Please enter a valid WhatsApp phone number.' });
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const normalizedRef = normalizeRefId(sponsorIdRaw);
    const sponsorId = normalizedRef !== 'DIRECT' ? normalizedRef : null;
    const referralPhone =
      typeof referralPhoneRaw === 'string' && referralPhoneRaw.trim().length > 0
        ? referralPhoneRaw.trim().slice(0, 32)
        : null;

    const utmSource = sanitizeUtm(body.utm_source, 'direct');
    const utmCampaign = sanitizeUtm(body.utm_campaign, 'unassigned');
    const utmContent = sanitizeUtm(body.utm_content, 'default');
    const ageBracket = classifyAgeBracket(age);
    const cityTier = classifyCityTier(location);
    const now = new Date().toISOString();

    // Direct Downline Override: pre-link assigned_downline_id immediately if sponsor_id or referral_phone matches `downlines`
    const matchedSponsor = await findMatchingSponsorDownline(sponsorId, referralPhone);
    const assignedDownlineId = matchedSponsor ? matchedSponsor.id : null;
    const assignedDownlineSlot = matchedSponsor ? matchedSponsor.slot_number : null;
    const assignmentSource = matchedSponsor ? 'sponsor_lock' : null;

    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);

    const leadId = await withTransaction(async (client) => {
      await client.query(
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
          normalizedRef,
          browser_env,
          browser_group,
          uaHeader.slice(0, 400),
          now,
        ]
      );

      const insertRes = await client.query<{ id: number }>(
        `INSERT INTO leads (
          session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
          ref_id, sponsor_id, referral_phone, assigned_downline_id, downline_slot,
          assignment_source, downline_counted,
          utm_source, utm_campaign, utm_content, booking_status, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 0, $16, $17, $18, 'lead', $19)
        RETURNING id`,
        [
          sessionId,
          name,
          age,
          ageBracket,
          sex,
          location,
          cityTier,
          phone,
          email || null,
          normalizedRef,
          sponsorId,
          referralPhone,
          assignedDownlineId,
          assignedDownlineSlot,
          assignmentSource,
          utmSource,
          utmCampaign,
          utmContent,
          now,
        ]
      );

      const createdId = insertRes.rows[0].id;

      await client.query(
        `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
         VALUES ($1, $2, 'form_submit', $3)
         ON CONFLICT (session_id, event_type) DO NOTHING`,
        [sessionId, createdId, now]
      );

      return createdId;
    });

    // Forward to Make.com asynchronously (non-blocking)
    void postToMakeWebhook({
      lead_id: leadId,
      full_name: name,
      name,
      age,
      age_bracket: ageBracket,
      gender: sex,
      sex,
      city: location,
      location,
      city_tier: cityTier,
      whatsapp_phone: phone,
      phone,
      email: email || null,
      ref: normalizedRef,
      sponsor_id: sponsorId,
      referral_phone: referralPhone,
      assigned_downline_id: assignedDownlineId,
      assigned_sponsor_code: matchedSponsor?.sponsor_code ?? null,
      assignment_source: assignmentSource,
      utm_source: utmSource,
      utm_campaign: utmCampaign,
      utm_content: utmContent,
      submitted_at: now,
    });

    res.status(201).json({
      ok: true,
      lead_id: leadId,
      email: email || null,
      ref: normalizedRef,
      sponsor_id: sponsorId,
      referral_phone: referralPhone,
      assigned_downline_id: assignedDownlineId,
      assigned_sponsor_code: matchedSponsor?.sponsor_code ?? null,
      assignment_source: assignmentSource,
      submitted_at: now,
    });
  });

  app.post('/api/lead', handleLeadCapture);
  app.post('/api/leads', handleLeadCapture);

  /**
   * Cal.com Webhook Receiver (mounted on POST /api/cal-webhook and POST /api/webhooks/cal)
   * Priority 1 (Sponsor Lock): Keep pre-linked assigned_downline_id if active and increment leads_assigned_count.
   * Priority 2 (Campaign Traffic Fallback): Execute active assignment_mode (round_robin, city_match, post_webinar_hold).
   */
  const handleCalWebhook = asyncHandler(async (req, res) => {
    const secret = (process.env.CAL_WEBHOOK_SECRET || '').trim();
    if (secret) {
      const signature = String(req.headers['x-cal-signature-256'] || '');
      const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody || Buffer.from('');
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      const sigBuf = Buffer.from(signature, 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        res.status(401).json({ error: 'Invalid Cal.com webhook signature.' });
        return;
      }
    }

    const body = (req.body || {}) as {
      triggerEvent?: string;
      payload?: {
        uid?: string;
        additionalNotes?: string;
        responses?: {
          notes?: { value?: string };
          name?: { value?: string };
          phone?: { value?: string };
        };
      };
    };

    const trigger = String(body.triggerEvent || 'BOOKING_CREATED').toUpperCase();
    const payload = body.payload || {};
    const notes = String(payload.additionalNotes || payload.responses?.notes?.value || '');
    const attendeeName = String(payload.responses?.name?.value || '').trim();
    const uid = String(payload.uid || '').trim();

    // Extract phone from "Phone: 919876543210" inside notes or direct phone field
    const phoneMatch = notes.match(/Phone:\s*([+\d\s-]{7,20})/i);
    const extractedPhone = (phoneMatch?.[1] || payload.responses?.phone?.value || '').replace(/\D/g, '');

    interface MatchedLeadRow {
      id: number;
      location: string;
      sponsor_id: string | null;
      referral_phone: string | null;
      assigned_downline_id: number | null;
      assignment_source: string | null;
      downline_counted: number;
    }

    let matchedLead: MatchedLeadBookingRow | undefined;
    if (extractedPhone.length >= 7) {
      const lastTen = extractedPhone.slice(-10);
      const phoneRes = await query<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id
         FROM leads
         WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE $1
         ORDER BY id DESC LIMIT 1`,
        [`%${lastTen}`]
      );
      matchedLead = phoneRes.rows[0];
    }
    if (!matchedLead && attendeeName) {
      const nameRes = await query<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, phone, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id
         FROM leads
         WHERE lower(name) = lower($1)
         ORDER BY id DESC LIMIT 1`,
        [attendeeName]
      );
      matchedLead = nameRes.rows[0];
    }

    if (!matchedLead || trigger !== 'BOOKING_CREATED') {
      res.json({
        ok: true,
        matched_lead_id: matchedLead?.id ?? null,
        assigned_downline_id: matchedLead?.assigned_downline_id ?? null,
        routing_priority: null,
        assignment_source: matchedLead?.assignment_source ?? null,
      });
      return;
    }

    const routingResult = await withTransaction(async (client) => {
      const now = new Date().toISOString();
      const routing = await resolveLeadBookingRouting(client, matchedLead!, now);

      await client.query(
        `UPDATE leads
         SET booking_status = CASE WHEN booking_status = 'lead' THEN 'booked' ELSE booking_status END,
             cal_booking_uid = COALESCE(NULLIF($1::text, ''), cal_booking_uid),
             booked_at = COALESCE(booked_at, $2::text),
             assigned_downline_id = $3,
             downline_slot = $4,
             assignment_source = $5,
             downline_counted = CASE WHEN $6::boolean THEN 1 ELSE downline_counted END
         WHERE id = $7`,
        [
          uid,
          now,
          routing.finalDownlineId,
          routing.finalSlotNumber,
          routing.finalSource,
          routing.shouldIncrementCount,
          matchedLead!.id,
        ]
      );

      return routing;
    });

    res.json({
      ok: true,
      matched_lead_id: matchedLead.id,
      assigned_downline_id: routingResult.finalDownlineId,
      routing_priority: routingResult.routingPriority,
      assignment_source: routingResult.finalSource,
    });
  });

  app.post('/api/cal-webhook', handleCalWebhook);
  app.post('/api/webhooks/cal', handleCalWebhook);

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
                utm_source, utm_campaign, utm_content, ref_id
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
                utm_source, utm_campaign, utm_content, ref_id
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
                utm_source, utm_campaign, utm_content, ref_id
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
    let matchedDateTime: string | null = null;
    let matchedTimezone: string | null = null;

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
    }

    const now = new Date().toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead?.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);

    await withTransaction(async (client) => {
      if (matchedLead) {
        const routing = await resolveLeadBookingRouting(client, matchedLead, now);
        await client.query(
          `UPDATE leads
           SET booking_status = CASE WHEN booking_status = 'lead' THEN 'booked' ELSE booking_status END,
               booked_at = COALESCE(booked_at, $1::text),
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
          ]
        );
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
    });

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
      const body = (req.body || {}) as { passcode?: string };
      const result = await setupInitialAdminPassword(String(body.passcode || ''));
      if (!result.ok) {
        res.status(409).json({ error: result.error });
        return;
      }
      res.status(201).json({ ok: true, token: result.token });
    })
  );

  app.post(
    '/api/admin/auth/login',
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as { passcode?: string };
      const passcode = String(body.passcode || '');
      if (!(await verifyAdminPassword(passcode))) {
        res.status(401).json({ error: 'Invalid admin passcode.' });
        return;
      }
      res.json({ ok: true, token: issueAdminToken() });
    })
  );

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

  // Funnel & Cal.com Embed Settings (editable directly in /admin)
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
      const calUrlRaw = typeof body.CAL_COM_URL === 'string' ? body.CAL_COM_URL.trim() : '';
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

      if (calUrlRaw) {
        try {
          const parsed = new URL(calUrlRaw);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            res.status(400).json({ error: 'Cal.com URL must start with https:// or http://.' });
            return;
          }
        } catch {
          res.status(400).json({
            error: 'Please enter a valid Cal.com event URL (e.g., https://cal.com/your-name/webinar).',
          });
          return;
        }
      }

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
        cal_com_url: calUrlRaw || undefined,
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
                te.is_scrubber
         FROM leads l
         LEFT JOIN downlines d ON d.id = COALESCE(l.assigned_downline_id, l.downline_slot)
         LEFT JOIN funnel_sessions s ON s.session_id = l.session_id
         LEFT JOIN telemetry_events te ON te.session_id = l.session_id AND te.event_type = 'cta_unlock'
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

  // Downlines Roster (unlimited direct & indirect downlines with sponsor_code, 12-digit member_id, whatsapp_phone, city, active)
  app.get(
    '/api/admin/downline-slots',
    requireAdminAuth,
    asyncHandler(async (_req, res) => {
      const [slotsRes, assignmentMode] = await Promise.all([
        query(
          `SELECT id, slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at
           FROM downlines
           ORDER BY slot_number ASC`
        ),
        getAssignmentMode(),
      ]);
      res.json({ slots: slotsRes.rows, assignment_mode: assignmentMode });
    })
  );

  app.post(
    '/api/admin/downline-slots',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as {
        slot_number?: number;
        sponsor_code?: string;
        member_id?: string;
        member_name?: string;
        whatsapp_phone?: string;
        city?: string;
        active?: boolean;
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
        const insertRes = await query(
          `INSERT INTO downlines (
            slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
          RETURNING id, slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at`,
          [
            slotNumber,
            code,
            trimmedId,
            String(body.member_name || '').trim().slice(0, 100),
            String(body.whatsapp_phone || '').trim().slice(0, 32),
            String(body.city || '').trim().slice(0, 80),
            body.active === false ? 0 : 1,
            now,
          ]
        );
        res.status(201).json({ ok: true, slot: insertRes.rows[0] });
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
    '/api/admin/downline-slots',
    requireAdminAuth,
    asyncHandler(async (req, res) => {
      const body = (req.body || {}) as {
        slots?: Array<{
          slot_number: number;
          sponsor_code?: string;
          member_id: string;
          member_name: string;
          whatsapp_phone?: string;
          city?: string;
          active?: boolean;
        }>;
      };
      if (!Array.isArray(body.slots)) {
        res.status(400).json({ error: 'slots array is required.' });
        return;
      }

      const seenSlots = new Set<number>();
      const seenCodes = new Set<string>();
      for (const s of body.slots) {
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
          for (const s of body.slots!) {
            await client.query('UPDATE downlines SET sponsor_code = $1 WHERE slot_number = $2', [
              `__TMP_${s.slot_number}_${ts}`,
              s.slot_number,
            ]);
          }
          for (const s of body.slots!) {
            const code = String(s.sponsor_code || `DL${String(s.slot_number).padStart(2, '0')}`)
              .trim()
              .toUpperCase();
            await client.query(
              `INSERT INTO downlines (
                slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
              ON CONFLICT (slot_number) DO UPDATE SET
                sponsor_code = EXCLUDED.sponsor_code,
                member_id = EXCLUDED.member_id,
                member_name = EXCLUDED.member_name,
                whatsapp_phone = EXCLUDED.whatsapp_phone,
                city = EXCLUDED.city,
                active = EXCLUDED.active,
                updated_at = EXCLUDED.updated_at`,
              [
                s.slot_number,
                code,
                String(s.member_id || '').trim(),
                String(s.member_name || '').trim().slice(0, 100),
                String(s.whatsapp_phone || '').trim().slice(0, 32),
                String(s.city || '').trim().slice(0, 80),
                s.active === false ? 0 : 1,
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

      res.json({ ok: true });
    })
  );

  app.delete(
    '/api/admin/downline-slots/:id',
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

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[Server Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  const stopReminderScheduler = startWebinarReminderScheduler();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Rajiv's Forever Webinar Funnel server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async () => {
    stopReminderScheduler();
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
