import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  getSavedFunnelSettings,
  type MatchedLeadBookingRow,
  parseBrowserEnv,
  query,
  resolveLeadBookingRouting,
  withTransaction,
} from './db.ts';
import {
  extractWebinarStartUtc,
  getWebinarGgToken,
  isValidWebinarOccurrenceId,
} from './webinarGg.ts';
import {
  acquireOrderedPhoneLifecycleLocks,
  acquirePhoneLifecycleLock,
  applyWebinarRescheduleInTx,
  type BookingNotificationDeps,
  cancelPendingLeadNudges,
  cancelWebinarRegistrationAndReminders,
  dispatchPersistedPostBookingJobs,
  handlePostBookingNotifications,
  type PersistedPostBookingJobs,
  prepareAndPersistPostBookingJobs,
  rescheduleWebinarRegistrationAndReminders,
  sanitizeDlWebinarJoinUrl,
} from './notificationScheduler.ts';
import {
  updateLeadLastMeaningfulInteraction,
  validateAuthoritativeTimestamp,
} from './privacyInteraction.ts';

const WEBINAR_API_BASE = (
  process.env.WEBINAR_GG_API_BASE || 'https://webinar-api.webinar.gg/api/v1'
).replace(/\/+$/, '');
const UPCOMING_CACHE_TTL_MS = 60_000;

export interface UpcomingWebinarSession {
  id: string;
  webinarId: string;
  title: string;
  label: 'Next Webinar' | 'Following Webinar';
  dateTime: string;
  startUtc: string;
  startIst: string;
  timezone: string;
  url: string;
  status: string;
}

interface RawWebinarItem {
  id?: unknown;
  webinarId?: unknown;
  seriesId?: unknown;
  title?: unknown;
  name?: unknown;
  status?: unknown;
  dateTime?: unknown;
  date?: unknown;
  startTime?: unknown;
  start_time?: unknown;
  scheduledAt?: unknown;
  scheduled_at?: unknown;
  timezone?: unknown;
  url?: unknown;
  joinUrl?: unknown;
  registrationUrl?: unknown;
}

const upcomingCache = new Map<string, { fetchedAt: number; sessions: UpcomingWebinarSession[] }>();

function buildHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export function normalizeWebinarResourceId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname;
    } catch {
      return trimmed;
    }
  }
  const stripped = pathPart
    .replace(/^\/+/, '')
    .replace(/^api\/v1\/webinars?\//i, '')
    .replace(/^webinars?\//i, '')
    .replace(/^register\//i, '')
    .replace(/\/+$/, '');
  return stripped.split('/').filter(Boolean).pop() || trimmed;
}

export function formatIstDateTime(input: string | Date): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return String(input);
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

function getStringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function isCancelledStatus(statusRaw: string): boolean {
  const normalized = statusRaw.trim().toLowerCase();
  return normalized === 'cancelled' || normalized === 'canceled' || normalized === 'deleted';
}

function normalizeRawWebinarCandidate(
  item: RawWebinarItem,
  fallbackTitle: string,
  fallbackTimezone: string
): Omit<UpcomingWebinarSession, 'label'> | null {
  const rec = item as Record<string, unknown>;
  const rawId = getStringField(rec, ['id', 'webinarId']);
  const webinarId = normalizeWebinarResourceId(rawId);
  if (!webinarId || !isValidWebinarOccurrenceId(webinarId)) return null;

  const status = getStringField(rec, ['status']) || 'scheduled';
  if (isCancelledStatus(status)) return null;

  const dateRaw = getStringField(rec, [
    'dateTime',
    'date',
    'startTime',
    'start_time',
    'scheduledAt',
    'scheduled_at',
  ]);
  const ts = Date.parse(dateRaw);
  if (!Number.isFinite(ts) || ts <= Date.now()) return null;

  const isoUtc = new Date(ts).toISOString();
  const title = getStringField(rec, ['title', 'name']) || fallbackTitle;
  const timezone = getStringField(rec, ['timezone']) || fallbackTimezone;
  const url =
    getStringField(rec, ['url', 'registrationUrl', 'joinUrl']) ||
    `https://webinar.gg/register/${webinarId}`;

  return {
    id: webinarId,
    webinarId,
    title,
    dateTime: isoUtc,
    startUtc: isoUtc,
    startIst: formatIstDateTime(isoUtc),
    timezone,
    url,
    status,
  };
}

function extractWebinarListFromPayload(payload: unknown): RawWebinarItem[] {
  if (!payload || typeof payload !== 'object') {
    return Array.isArray(payload) ? (payload as RawWebinarItem[]) : [];
  }
  const obj = payload as Record<string, unknown>;
  const data = obj.data;
  if (Array.isArray(data)) return data as RawWebinarItem[];
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    for (const key of ['webinars', 'items', 'occurrences', 'results']) {
      if (Array.isArray(dataObj[key])) {
        return dataObj[key] as RawWebinarItem[];
      }
    }
  }
  for (const key of ['webinars', 'items', 'occurrences', 'results']) {
    if (Array.isArray(obj[key])) {
      return obj[key] as RawWebinarItem[];
    }
  }
  return [];
}

async function resolveConfiguredSeriesId(): Promise<string> {
  const saved = await getSavedFunnelSettings();
  return (
    saved.webinar_gg_series_id ||
    process.env.WEBINAR_GG_SERIES_ID ||
    process.env.WEBINAR_SERIES_ID ||
    process.env.FUNNEL_WEBINAR_SERIES_ID ||
    ''
  ).trim();
}

export async function fetchUpcomingWebinars(options: {
  bypassCache?: boolean;
  seriesId?: string;
} = {}): Promise<UpcomingWebinarSession[]> {
  const token = getWebinarGgToken();
  if (!token) {
    throw new Error('WEBINAR_GG_TOKEN is not configured on the server.');
  }

  const seriesId = options.seriesId !== undefined ? options.seriesId.trim() : await resolveConfiguredSeriesId();
  const cacheKey = seriesId || '__all__';
  const nowMs = Date.now();
  const cached = upcomingCache.get(cacheKey);

  if (!options.bypassCache && cached && nowMs - cached.fetchedAt < UPCOMING_CACHE_TTL_MS) {
    return cached.sessions.filter((s) => Date.parse(s.startUtc) > nowMs);
  }

  let candidates: Array<Omit<UpcomingWebinarSession, 'label'>> = [];

  if (seriesId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(
        `${WEBINAR_API_BASE}/webinar-series/${encodeURIComponent(seriesId)}`,
        {
          headers: buildHeaders(token),
          signal: controller.signal,
        }
      );
      if (res.ok) {
        const payload = (await res.json()) as Record<string, unknown>;
        const dataObj =
          payload.data && typeof payload.data === 'object'
            ? (payload.data as Record<string, unknown>)
            : payload;
        const seriesTitle =
          getStringField(dataObj, ['title', 'name']) || 'Live Training Webinar';
        const seriesTimezone = getStringField(dataObj, ['timezone']) || 'UTC';
        const rawList = extractWebinarListFromPayload(payload);
        candidates = rawList
          .map((item) => normalizeRawWebinarCandidate(item, seriesTitle, seriesTimezone))
          .filter((item): item is Omit<UpcomingWebinarSession, 'label'> => item !== null);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (candidates.length === 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(`${WEBINAR_API_BASE}/webinar/?page=1&limit=50`, {
        headers: buildHeaders(token),
        signal: controller.signal,
      });
      const rawText = await res.text();
      let payload: unknown = null;
      try {
        payload = rawText ? JSON.parse(rawText) : null;
      } catch {
        payload = null;
      }

      if (!res.ok) {
        throw new Error(`Webinar.gg upcoming fetch failed (HTTP ${res.status}).`);
      }

      const rawList = extractWebinarListFromPayload(payload);
      const filteredList = seriesId
        ? rawList.filter((item) => {
            const itemSeriesId = getStringField(item as Record<string, unknown>, ['seriesId', 'series_id']);
            return itemSeriesId === seriesId;
          })
        : rawList;

      candidates = filteredList
        .map((item) => normalizeRawWebinarCandidate(item, 'Live Training Webinar', 'UTC'))
        .filter((item): item is Omit<UpcomingWebinarSession, 'label'> => item !== null);
    } finally {
      clearTimeout(timer);
    }
  }

  const nextTwo: UpcomingWebinarSession[] = candidates
    .sort((a, b) => Date.parse(a.startUtc) - Date.parse(b.startUtc))
    .slice(0, 2)
    .map((item, idx) => ({
      ...item,
      label: idx === 0 ? 'Next Webinar' : 'Following Webinar',
    }));

  upcomingCache.set(cacheKey, {
    fetchedAt: Date.now(),
    sessions: nextTwo,
  });

  return nextTwo;
}

async function fetchWebinarMetadataById(
  webinarId: string,
  token: string
): Promise<{ title: string; startUtc: string | null; url: string } | null> {
  // Check in-memory upcoming cache first
  for (const cached of upcomingCache.values()) {
    const hit = cached.sessions.find((s) => s.webinarId === webinarId);
    if (hit) {
      return { title: hit.title, startUtc: hit.startUtc, url: hit.url };
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const res = await fetch(`${WEBINAR_API_BASE}/webinar/${encodeURIComponent(webinarId)}`, {
      headers: buildHeaders(token),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as Record<string, unknown>;
    const dataObj =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : payload;
    const title = getStringField(dataObj, ['title', 'name']) || 'Live Training Webinar';
    const startUtc = extractWebinarStartUtc(payload);
    const url =
      getStringField(dataObj, ['url', 'registrationUrl', 'joinUrl']) ||
      `https://webinar.gg/register/${webinarId}`;
    return { title, startUtc, url };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractJoinUrlFromInviteResponse(payload: unknown): string | null {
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

export async function handleGetUpcomingWebinars(_req: Request, res: Response): Promise<void> {
  if (!getWebinarGgToken()) {
    res.status(503).json({
      error: 'Webinar schedule is temporarily unavailable (WEBINAR_GG_TOKEN is not configured).',
    });
    return;
  }

  try {
    const webinars = await fetchUpcomingWebinars();
    res.json({ ok: true, webinars });
  } catch (err) {
    console.warn('[Webinar.gg Upcoming] Fetch failed:', (err as Error).message);
    res.status(502).json({
      error: 'Could not load upcoming webinar sessions from Webinar.gg. Please try again.',
    });
  }
}

export interface RegisterWebinarDeps {
  getToken?: typeof getWebinarGgToken;
  queryFn?: typeof query;
  withTransactionFn?: typeof withTransaction;
  getSavedSettingsFn?: typeof getSavedFunnelSettings;
  fetchImpl?: typeof fetch;
  postBookingNotifyFn?: typeof handlePostBookingNotifications;
  rescheduleWebinarFn?: typeof rescheduleWebinarRegistrationAndReminders;
  persistPostBookingJobsFn?: typeof prepareAndPersistPostBookingJobs;
  applyWebinarRescheduleInTxFn?: typeof applyWebinarRescheduleInTx;
  dispatchPostBookingJobsFn?: typeof dispatchPersistedPostBookingJobs;
  notifyRunner?: import('./db.ts').QueryRunner;
  sendWhatsAppNotification?: BookingNotificationDeps['sendWhatsAppNotification'];
  sendTelegramNotification?: BookingNotificationDeps['sendTelegramNotification'];
  checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  disablePostCommitDispatch?: boolean;
  onBeforeTxCommit?: () => Promise<void>;
}

export function createRegisterWebinarHandler(deps: RegisterWebinarDeps = {}) {
  const getToken = deps.getToken ?? getWebinarGgToken;
  const queryFn = deps.queryFn ?? query;
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const getSavedSettingsFn = deps.getSavedSettingsFn ?? getSavedFunnelSettings;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const useLegacyPostCommitNotify = Boolean(deps.postBookingNotifyFn && !deps.persistPostBookingJobsFn);
  const useLegacyReschedule = Boolean(deps.rescheduleWebinarFn && !deps.applyWebinarRescheduleInTxFn);
  const persistPostBookingJobsFn = deps.persistPostBookingJobsFn ?? prepareAndPersistPostBookingJobs;
  const applyWebinarRescheduleInTxFn = deps.applyWebinarRescheduleInTxFn ?? applyWebinarRescheduleInTx;
  const dispatchPostBookingJobsFn = deps.dispatchPostBookingJobsFn ?? dispatchPersistedPostBookingJobs;
  const postBookingNotifyFn = deps.postBookingNotifyFn ?? handlePostBookingNotifications;
  const rescheduleWebinarFn = deps.rescheduleWebinarFn ?? rescheduleWebinarRegistrationAndReminders;

  return async function handleRegisterWebinarRequest(req: Request, res: Response): Promise<void> {
    const body = (req.body || {}) as Record<string, unknown>;
    const sessionIdInput =
      typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 80) : '';
    const rawLeadId =
      typeof body.leadId === 'number'
        ? body.leadId
        : typeof body.leadId === 'string'
          ? parseInt(body.leadId, 10)
          : NaN;
    const leadIdInput = Number.isInteger(rawLeadId) && rawLeadId > 0 ? rawLeadId : null;
    const rawWebinarId = typeof body.webinarId === 'string' ? body.webinarId.trim() : '';
    const rawEmail = typeof body.email === 'string' ? body.email.trim().slice(0, 180) : '';

    const cleanWebinarId = normalizeWebinarResourceId(rawWebinarId);
    if (!cleanWebinarId || !isValidWebinarOccurrenceId(cleanWebinarId)) {
      res.status(400).json({ error: 'A valid webinarId is required.' });
      return;
    }

    if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const token = getToken();
    if (!token) {
      res.status(503).json({
        error: 'Webinar registration is temporarily unavailable (WEBINAR_GG_TOKEN is not configured).',
      });
      return;
    }

    let matchedLead: MatchedLeadBookingRow | undefined;
    if (leadIdInput !== null) {
      const idRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, age, sex, phone, email, location, sponsor_id, referral_phone,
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

    if (!matchedLead && sessionIdInput) {
      const sessRes = await queryFn<MatchedLeadBookingRow>(
        `SELECT id, session_id, name, age, sex, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE session_id = $1
         ORDER BY id DESC
         LIMIT 1`,
        [sessionIdInput]
      );
      matchedLead = sessRes.rows[0];
    }

    if (!matchedLead) {
      res.status(404).json({ error: 'Lead record not found for the provided leadId or sessionId.' });
      return;
    }

    const effectiveEmail = rawEmail || (matchedLead.email || '').trim();
    if (!effectiveEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effectiveEmail)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    const normalizedEmail = effectiveEmail.toLowerCase();

    const nameParts = matchedLead.name.trim().split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] || 'Prospect';
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

    const invitePayloadBody = {
      invitees: [
        {
          email: normalizedEmail,
          firstName,
          lastName,
          customResponses: [
            { fieldId: 'phone', value: matchedLead.phone },
            { fieldId: 'city', value: matchedLead.location },
            { fieldId: 'age', value: String(matchedLead.age ?? '') },
            { fieldId: 'gender', value: matchedLead.sex || '' },
            {
              fieldId: 'sponsor_id',
              value: matchedLead.assigned_downline_id
                ? String(matchedLead.assigned_downline_id)
                : '',
            },
          ],
        },
      ],
    };

    let inviteResponsePayload: unknown = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const inviteRes = await fetchImpl(
        `${WEBINAR_API_BASE}/webinar/${encodeURIComponent(cleanWebinarId)}/invite`,
        {
          method: 'POST',
          headers: buildHeaders(token),
          body: JSON.stringify(invitePayloadBody),
          signal: controller.signal,
        }
      );

      const rawText = await inviteRes.text();
      try {
        inviteResponsePayload = rawText ? JSON.parse(rawText) : null;
      } catch {
        inviteResponsePayload = null;
      }

      if (!inviteRes.ok) {
        console.warn(
          `[Webinar.gg Option A Invite] HTTP ${inviteRes.status} for ${cleanWebinarId}:`,
          rawText.slice(0, 300)
        );
        res.status(502).json({
          error: 'Could not complete Webinar.gg registration. Please try again shortly.',
        });
        return;
      }
    } catch (err) {
      console.warn('[Webinar.gg Option A Invite] Request failed:', (err as Error).message);
      res.status(502).json({
        error: 'Could not reach Webinar.gg to reserve your seat. Please try again.',
      });
      return;
    } finally {
      clearTimeout(timer);
    }

    const bodyTitle =
      typeof body.webinarTitle === 'string' && body.webinarTitle.trim()
        ? body.webinarTitle.trim().slice(0, 200)
        : '';
    const bodyStartRaw =
      typeof body.webinarStartUtc === 'string' && Number.isFinite(Date.parse(body.webinarStartUtc))
        ? new Date(body.webinarStartUtc).toISOString()
        : '';
    const bodyUrl =
      typeof body.webinarUrl === 'string' && /^https?:\/\//i.test(body.webinarUrl.trim())
        ? body.webinarUrl.trim()
        : '';

    const fallbackMeta =
      !bodyTitle || !bodyStartRaw || !bodyUrl
        ? await fetchWebinarMetadataById(cleanWebinarId, token)
        : null;

    const config = await getSavedSettingsFn();
    const webinarTitle = bodyTitle || fallbackMeta?.title || 'Live Training Webinar';
    const inviteStartUtc = extractWebinarStartUtc(inviteResponsePayload);
    const webinarStartUtc = bodyStartRaw || inviteStartUtc || fallbackMeta?.startUtc || null;
    const inviteJoinUrl = extractJoinUrlFromInviteResponse(inviteResponsePayload);
    const finalWebinarUrl =
      inviteJoinUrl ||
      bodyUrl ||
      fallbackMeta?.url ||
      config.webinar_gg_url ||
      `https://webinar.gg/register/${cleanWebinarId}`;
    const webinarStartIst = webinarStartUtc ? formatIstDateTime(webinarStartUtc) : null;

    if (!webinarStartUtc) {
      console.warn(
        `[Webinar.gg Option A Register] No authoritative start time available for webinarId=${cleanWebinarId}; persisting pending_schedule registration and skipping reminder scheduling.`
      );
    }

    const now = new Date().toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);

    const txResult = await withTransactionFn(async (client) => {
      // D-1: acquire normalized-phone advisory lock FIRST inside the booking transaction
      // so booking confirmation, lead capture, nudge insertion, and nudge cancellation share
      // a single strict serialization order without holding locks across external HTTP calls.
      const leadPhoneKey = await acquirePhoneLifecycleLock(client, matchedLead!.phone);
      const routing = await resolveLeadBookingRouting(client, matchedLead!, now);

      await client.query(
        `UPDATE leads
         SET booking_status = CASE WHEN booking_status = 'lead' THEN 'booked' ELSE booking_status END,
             booked_at = COALESCE(booked_at, $1::text),
             booking_cancelled_at = NULL,
             booking_event_name = $8,
             webinar_slot = COALESCE(webinar_slot, 'series'),
             webinar_id = $2,
             assigned_downline_id = $3,
             downline_slot = $4,
             assignment_source = $5,
             downline_counted = CASE WHEN $6::boolean THEN 1 ELSE downline_counted END
         WHERE id = $7`,
        [
          now,
          cleanWebinarId,
          routing.finalDownlineId,
          routing.finalSlotNumber,
          routing.finalSource,
          routing.shouldIncrementCount,
          matchedLead!.id,
          webinarTitle,
        ]
      );

      await updateLeadLastMeaningfulInteraction(
        {
          leadId: matchedLead!.id,
          eventAt: now,
          source: 'webinar_registered',
        },
        client
      );

      const existingRegRes = await client.query<{
        id: number;
        webinar_start_utc: Date | string | null;
      }>(
        `SELECT id, webinar_start_utc FROM webinar_registrations
         WHERE webinar_id = $1 AND email = $2
         LIMIT 1`,
        [cleanWebinarId, normalizedEmail]
      );
      const previousStartIso = existingRegRes.rows[0]?.webinar_start_utc
        ? new Date(existingRegRes.rows[0].webinar_start_utc).toISOString()
        : null;

      const regStatus = webinarStartUtc ? 'confirmed' : 'pending_schedule';
      const regRes = await client.query<{ id: number }>(
        `INSERT INTO webinar_registrations (
          lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url,
          email, phone, full_name, status, cancelled_at
        ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, NULL)
        ON CONFLICT (webinar_id, email) DO UPDATE SET
          lead_id = COALESCE(EXCLUDED.lead_id, webinar_registrations.lead_id),
          session_id = COALESCE(NULLIF(EXCLUDED.session_id, ''), webinar_registrations.session_id),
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
          matchedLead!.id,
          effectiveSessionId,
          cleanWebinarId,
          webinarTitle,
          webinarStartUtc,
          finalWebinarUrl,
          normalizedEmail,
          matchedLead!.phone,
          matchedLead!.name,
          regStatus,
        ]
      );
      const registrationId: number | null = regRes.rows[0]?.id ?? null;

      if (effectiveSessionId) {
        await client.query(
          `INSERT INTO funnel_sessions (
            session_id, utm_source, utm_campaign, utm_content, ref_id,
            browser_env, browser_group, user_agent, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (session_id) DO NOTHING`,
          [
            effectiveSessionId,
            matchedLead!.utm_source || 'direct',
            matchedLead!.utm_campaign || 'unassigned',
            matchedLead!.utm_content || 'default',
            matchedLead!.ref_id || 'DIRECT',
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
          [effectiveSessionId, matchedLead!.id, now]
        );
      }

      const leadWithEmail = { ...matchedLead!, email: normalizedEmail };
      const startChangedInTx =
        Boolean(webinarStartUtc) &&
        Boolean(previousStartIso) &&
        previousStartIso !== new Date(webinarStartUtc!).toISOString();

      let persistedJobs: PersistedPostBookingJobs | null = null;
      if (startChangedInTx && registrationId && webinarStartUtc) {
        if (!useLegacyReschedule) {
          const reschedOut = await applyWebinarRescheduleInTxFn(
            {
              registrationId,
              lead: leadWithEmail,
              downlineId: routing.finalDownlineId,
              webinarId: cleanWebinarId,
              webinarTitle,
              newStartUtc: webinarStartUtc,
              newLeadJoinUrl: finalWebinarUrl,
              previousStartIso,
              bookingRef: `WEB-${cleanWebinarId}-${registrationId}`,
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
          await cancelPendingLeadNudges(
            matchedLead!.id,
            'booking_confirmed',
            client,
            leadPhoneKey,
            { lockAlreadyHeld: true }
          );
        }
      } else if (!useLegacyPostCommitNotify) {
        persistedJobs = await persistPostBookingJobsFn(
          {
            bookingType: 'webinar_gg',
            lead: leadWithEmail,
            downlineId: routing.finalDownlineId,
            eventName: webinarTitle,
            eventStartUtc: webinarStartUtc,
            fallbackTimeLabel: webinarStartIst ?? undefined,
            leadJoinUrl: finalWebinarUrl,
            dlJoinUrl: sanitizeDlWebinarJoinUrl(finalWebinarUrl),
            bookingRef: `WEB-${cleanWebinarId}-${registrationId ?? matchedLead!.id}`,
            bookingKeySuffix: `webinar:${cleanWebinarId}`,
            webinarRegistrationId: registrationId,
            webinarId: cleanWebinarId,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
            lockAlreadyHeld: true,
          }
        );
      } else {
        await cancelPendingLeadNudges(
          matchedLead!.id,
          'booking_confirmed',
          client,
          leadPhoneKey,
          { lockAlreadyHeld: true }
        );
      }

      if (deps.onBeforeTxCommit) {
        await deps.onBeforeTxCommit();
      }

      return {
        registrationId,
        routing,
        previousStartIso,
        persistedJobs,
        startChanged: startChangedInTx,
      };
    });

    const leadWithEmail = { ...matchedLead, email: normalizedEmail };
    if (!deps.disablePostCommitDispatch) {
      if (txResult.persistedJobs) {
        void dispatchPostBookingJobsFn(txResult.persistedJobs, {
          runner: deps.notifyRunner,
          sendWhatsAppNotification: deps.sendWhatsAppNotification,
          sendTelegramNotification: deps.sendTelegramNotification,
          checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
          getNowMs: deps.getNowMs,
          getEnv: deps.getEnv,
        }).catch((err) => {
          console.warn(
            '[Webinar] Post-commit booking notification dispatch failed (durable jobs retained for cron):',
            (err as Error).message
          );
        });
      } else if (txResult.startChanged && txResult.registrationId && webinarStartUtc && useLegacyReschedule) {
        void rescheduleWebinarFn({
          registrationId: txResult.registrationId,
          lead: leadWithEmail,
          downlineId: txResult.routing.finalDownlineId,
          webinarId: cleanWebinarId,
          webinarTitle,
          newStartUtc: webinarStartUtc,
          newLeadJoinUrl: finalWebinarUrl,
          previousStartIso: txResult.previousStartIso,
          bookingRef: `WEB-${cleanWebinarId}-${txResult.registrationId}`,
        }).catch((err) => {
          console.warn('[Webinar] Reschedule reconciliation failed:', (err as Error).message);
        });
      } else if (useLegacyPostCommitNotify) {
        void postBookingNotifyFn({
          bookingType: 'webinar_gg',
          lead: leadWithEmail,
          downlineId: txResult.routing.finalDownlineId,
          eventName: webinarTitle,
          eventStartUtc: webinarStartUtc,
          fallbackTimeLabel: webinarStartIst ?? undefined,
          leadJoinUrl: finalWebinarUrl,
          dlJoinUrl: sanitizeDlWebinarJoinUrl(finalWebinarUrl),
          bookingRef: `WEB-${cleanWebinarId}-${txResult.registrationId ?? matchedLead.id}`,
          bookingKeySuffix: `webinar:${cleanWebinarId}`,
          webinarRegistrationId: txResult.registrationId,
          webinarId: cleanWebinarId,
        }).catch((err) => {
          console.warn('[Webinar] Durable booking confirmation/reminder scheduling failed:', (err as Error).message);
        });
      }
    }

    res.json({
      success: true,
      registrationId: txResult.registrationId,
      webinarId: cleanWebinarId,
      webinarTitle,
      webinarStartUtc,
      webinarStartIst,
      webinarUrl: finalWebinarUrl,
      joinUrl: finalWebinarUrl,
      email: normalizedEmail,
      ...(webinarStartUtc ? {} : { schedulePending: true }),
    });
  };
}

export const handleRegisterWebinar = createRegisterWebinarHandler();

function verifyWebinarWebhookSignature(req: Request, rawBody: Buffer, secret: string): boolean {
  const sigHeader = String(
    req.headers['x-webinar-signature'] || req.headers['x-hub-signature-256'] || ''
  ).trim();
  if (!sigHeader) return false;

  const cleanSig = sigHeader.replace(/^sha256=/i, '').trim().toLowerCase();
  const sigBuf = Buffer.from(cleanSig, 'utf8');

  const expectedRaw = crypto.createHmac('sha256', secret).update(rawBody).digest('hex').toLowerCase();
  const expectedRawBuf = Buffer.from(expectedRaw, 'utf8');
  if (sigBuf.length === expectedRawBuf.length && crypto.timingSafeEqual(sigBuf, expectedRawBuf)) {
    return true;
  }

  const timestampHeader = String(req.headers['x-webinar-timestamp'] || '').trim();
  if (timestampHeader) {
    const signedPayload = `${timestampHeader}.${rawBody.toString('utf8')}`;
    const expectedTs = crypto
      .createHmac('sha256', secret)
      .update(signedPayload)
      .digest('hex')
      .toLowerCase();
    const expectedTsBuf = Buffer.from(expectedTs, 'utf8');
    if (sigBuf.length === expectedTsBuf.length && crypto.timingSafeEqual(sigBuf, expectedTsBuf)) {
      return true;
    }
  }

  return false;
}

export interface WebinarWebhookDeps {
  getWebhookSecret?: () => string | undefined;
  isProduction?: () => boolean;
  queryFn?: typeof query;
  withTransactionFn?: typeof withTransaction;
  cancelWebinar?: typeof cancelWebinarRegistrationAndReminders;
  rescheduleWebinar?: typeof rescheduleWebinarRegistrationAndReminders;
  fetchImpl?: typeof fetch;
  getToken?: typeof getWebinarGgToken;
}

export function createWebinarWebhookHandler(deps: WebinarWebhookDeps = {}) {
  const getWebhookSecret = deps.getWebhookSecret ?? (() => process.env.WEBINAR_GG_WEBHOOK_SECRET);
  const isProduction = deps.isProduction ?? (() => process.env.NODE_ENV === 'production');
  const queryFn = deps.queryFn ?? query;
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const cancelWebinar = deps.cancelWebinar ?? cancelWebinarRegistrationAndReminders;
  const rescheduleWebinar = deps.rescheduleWebinar ?? rescheduleWebinarRegistrationAndReminders;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const getToken = deps.getToken ?? getWebinarGgToken;

  return async function handleWebinarWebhookRequest(req: Request, res: Response): Promise<void> {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(
          typeof req.body === 'string'
            ? req.body
            : req.body && typeof req.body === 'object'
              ? JSON.stringify(req.body)
              : ''
        );

    const secret = (getWebhookSecret() || '').trim();
    if (!secret && isProduction()) {
      console.error(
        '[Webinar.gg Webhook] WEBINAR_GG_WEBHOOK_SECRET is not configured in production; failing closed.'
      );
      res.status(503).json({ error: 'WEBINAR_GG_WEBHOOK_SECRET is not configured.' });
      return;
    }

    if (secret) {
      const sigHeader = String(
        req.headers['x-webinar-signature'] || req.headers['x-hub-signature-256'] || ''
      ).trim();
      if (!sigHeader) {
        console.warn('[Webinar.gg Webhook] Rejected request with missing webhook signature.');
        res.status(401).json({ error: 'Missing Webinar.gg webhook signature.' });
        return;
      }
      if (!verifyWebinarWebhookSignature(req, rawBody, secret)) {
        console.warn('[Webinar.gg Webhook] Rejected request with invalid webhook signature.');
        res.status(401).json({ error: 'Invalid Webinar.gg webhook signature.' });
        return;
      }
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8') || '{}') as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: 'Invalid JSON payload.' });
      return;
    }

    const eventType = String(
      payload.event || payload.type || payload.triggerEvent || req.headers['x-webinar-event'] || ''
    )
      .trim()
      .toLowerCase();

    const isAttendance = eventType === 'webinar.attendance.ready';
    const isCancelled = eventType === 'webinar.cancelled' || eventType === 'webinar.canceled';
    const isRescheduled = eventType === 'webinar.rescheduled' || eventType === 'webinar.updated';

    if (!isAttendance && !isCancelled && !isRescheduled) {
      res.json({ ok: true, event: eventType || 'unknown', ignored: true });
      return;
    }

    const dataObj =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : {};
    const nestedWebinar =
      dataObj.webinar && typeof dataObj.webinar === 'object'
        ? (dataObj.webinar as Record<string, unknown>)
        : payload.webinar && typeof payload.webinar === 'object'
          ? (payload.webinar as Record<string, unknown>)
          : {};

    const rawWebinarId =
      getStringField(payload, ['webinarId']) ||
      getStringField(dataObj, ['webinarId', 'id']) ||
      getStringField(nestedWebinar, ['id', 'webinarId']);

    const cleanWebinarId = normalizeWebinarResourceId(rawWebinarId);
    if (!cleanWebinarId || !isValidWebinarOccurrenceId(cleanWebinarId)) {
      res.status(400).json({ error: 'Missing or invalid webinarId in webhook payload.' });
      return;
    }

    if (isCancelled) {
      const regs = await queryFn<{ id: number }>(
        `SELECT id FROM webinar_registrations
         WHERE webinar_id = $1 AND COALESCE(status, 'confirmed') IN ('confirmed', 'pending_schedule') AND cancelled_at IS NULL`,
        [cleanWebinarId]
      );
      let totalCancelledJobs = 0;
      for (const reg of regs.rows) {
        const outcome = await cancelWebinar({
          registrationId: reg.id,
          reason: eventType,
        });
        totalCancelledJobs += outcome.cancelledJobs;
      }
      res.json({
        ok: true,
        event: eventType,
        webinarId: cleanWebinarId,
        cancelledRegistrations: regs.rows.length,
        cancelledJobs: totalCancelledJobs,
      });
      return;
    }

    if (isRescheduled) {
      const newStartRaw =
        getStringField(nestedWebinar, ['dateTime', 'startTime', 'start_time', 'scheduledAt']) ||
        getStringField(dataObj, ['dateTime', 'startTime', 'start_time', 'scheduledAt']) ||
        getStringField(payload, ['dateTime', 'startTime', 'start_time', 'scheduledAt']);
      const parsedStart = newStartRaw ? Date.parse(newStartRaw) : NaN;
      if (!Number.isFinite(parsedStart)) {
        res.json({ ok: true, event: eventType, webinarId: cleanWebinarId, ignored: true });
        return;
      }
      const newStartUtc = new Date(parsedStart).toISOString();
      const regs = await queryFn<{
        id: number;
        lead_id: number | null;
        webinar_title: string;
        webinar_start_utc: string | Date | null;
        webinar_url: string;
        email: string;
        phone: string;
        full_name: string;
        assigned_downline_id: number | null;
        whatsapp_opt_in: boolean | null;
        whatsapp_opt_out: boolean | null;
        whatsapp_suppressed: boolean | null;
      }>(
        `SELECT wr.id, wr.lead_id, wr.webinar_title, wr.webinar_start_utc, wr.webinar_url,
                wr.email, wr.phone, wr.full_name,
                l.assigned_downline_id, l.whatsapp_opt_in, l.whatsapp_opt_out,
                COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM webinar_registrations wr
         LEFT JOIN leads l ON l.id = wr.lead_id
         WHERE wr.webinar_id = $1 AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule') AND wr.cancelled_at IS NULL`,
        [cleanWebinarId]
      );
      let reconciled = 0;
      let unchanged = 0;
      for (const reg of regs.rows) {
        if (!reg.lead_id) continue;
        const previousStartIso = reg.webinar_start_utc
          ? new Date(reg.webinar_start_utc).toISOString()
          : null;
        if (previousStartIso && previousStartIso === newStartUtc) {
          unchanged += 1;
          continue;
        }
        const outcome = await rescheduleWebinar({
          registrationId: reg.id,
          lead: {
            id: reg.lead_id,
            name: reg.full_name,
            phone: reg.phone,
            email: reg.email,
            whatsapp_opt_in: reg.whatsapp_opt_in,
            whatsapp_opt_out: Boolean(reg.whatsapp_opt_out),
            whatsapp_suppressed: Boolean(reg.whatsapp_suppressed),
          },
          downlineId: reg.assigned_downline_id,
          webinarId: cleanWebinarId,
          webinarTitle: reg.webinar_title,
          newStartUtc,
          newLeadJoinUrl: reg.webinar_url,
          previousStartIso,
          bookingRef: `WEB-${cleanWebinarId}-${reg.id}`,
        });
        if (outcome.skipped) {
          unchanged += 1;
        } else {
          reconciled += 1;
        }
      }
      res.json({
        ok: true,
        event: eventType,
        webinarId: cleanWebinarId,
        reconciledRegistrations: reconciled,
        unchangedRegistrations: unchanged,
      });
      return;
    }

    const token = getToken();
    if (!token) {
      res.status(503).json({ error: 'WEBINAR_GG_TOKEN is not configured on the server.' });
      return;
    }

    let attendeesPayload: unknown = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const attRes = await fetchImpl(
        `${WEBINAR_API_BASE}/webinar/${encodeURIComponent(cleanWebinarId)}/attendees`,
        {
          headers: buildHeaders(token),
          signal: controller.signal,
        }
      );
      const rawText = await attRes.text();
      try {
        attendeesPayload = rawText ? JSON.parse(rawText) : null;
      } catch {
        attendeesPayload = null;
      }
      if (!attRes.ok) {
        throw new Error(`Webinar.gg attendees fetch failed (HTTP ${attRes.status}).`);
      }
    } catch (err) {
      console.warn('[Webinar.gg Webhook] Attendees fetch failed:', (err as Error).message);
      res.status(502).json({ error: 'Could not retrieve webinar attendees from Webinar.gg.' });
      return;
    } finally {
      clearTimeout(timer);
    }

    const attendeesRaw = extractAttendeesList(attendeesPayload);
    const now = new Date().toISOString();

    // Collect distinct normalized phones for matching webinar registrations BEFORE
    // starting the transaction so we can acquire advisory locks in deterministic
    // sorted ascending order (zero AB-BA deadlocks across concurrent lifecycle writers).
    const attendeeEmails = Array.from(
      new Set(
        attendeesRaw
          .map((attendee) => {
            const rec = attendee as Record<string, unknown>;
            const nested =
              rec.attendee && typeof rec.attendee === 'object'
                ? (rec.attendee as Record<string, unknown>)
                : rec.user && typeof rec.user === 'object'
                  ? (rec.user as Record<string, unknown>)
                  : {};
            return (
              getStringField(rec, ['email']) || getStringField(nested, ['email'])
            ).toLowerCase();
          })
          .filter(Boolean)
      )
    );

    const phonesToLock: string[] = [];
    if (attendeeEmails.length > 0) {
      const phoneLookup = await queryFn<{ reg_phone: string | null; lead_phone: string | null }>(
        `SELECT wr.phone AS reg_phone, l.phone AS lead_phone
         FROM webinar_registrations wr
         LEFT JOIN leads l ON l.id = wr.lead_id
         WHERE wr.webinar_id = $1 AND lower(wr.email) = ANY($2::text[])`,
        [cleanWebinarId, attendeeEmails]
      );
      for (const row of phoneLookup.rows) {
        if (row.reg_phone) phonesToLock.push(row.reg_phone);
        if (row.lead_phone) phonesToLock.push(row.lead_phone);
      }
    }

    const updatedCount = await withTransactionFn(async (client) => {
      if (phonesToLock.length > 0) {
        await acquireOrderedPhoneLifecycleLocks(client, phonesToLock);
      }
      let count = 0;
      for (const attendee of attendeesRaw) {
        const rec = attendee as Record<string, unknown>;
        const nestedAttendee =
          rec.attendee && typeof rec.attendee === 'object'
            ? (rec.attendee as Record<string, unknown>)
            : rec.user && typeof rec.user === 'object'
              ? (rec.user as Record<string, unknown>)
              : {};
        const email = (
          getStringField(rec, ['email']) || getStringField(nestedAttendee, ['email'])
        ).toLowerCase();
        if (!email) continue;

        const rawDuration =
          rec.watchDurationSeconds ??
          rec.watch_duration_seconds ??
          rec.watchDuration ??
          rec.durationSeconds ??
          rec.duration ??
          rec.watchTimeSeconds ??
          0;
        const watchSeconds = Math.max(0, Math.round(Number(rawDuration) || 0));

        const updateRes = await client.query<{ lead_id: number | null }>(
          `UPDATE webinar_registrations
           SET attended = TRUE,
               watch_duration_seconds = GREATEST(COALESCE(watch_duration_seconds, 0), $1)
           WHERE webinar_id = $2 AND lower(email) = $3
           RETURNING lead_id`,
          [watchSeconds, cleanWebinarId, email]
        );

        const rawAttendanceTime =
          rec.attendedAt ??
          rec.attended_at ??
          rec.joinedAt ??
          rec.joined_at ??
          nestedAttendee.attendedAt ??
          nestedAttendee.joinedAt;
        const validatedAttendanceTime = validateAuthoritativeTimestamp(rawAttendanceTime);
        const attendanceInteractionIso = validatedAttendanceTime.ok
          ? validatedAttendanceTime.iso
          : now;

        for (const row of updateRes.rows) {
          count += 1;
          if (row.lead_id !== null) {
            await client.query(
              `UPDATE leads
               SET booking_status = CASE
                     WHEN booking_status IN ('lead', 'booked') THEN 'attended'
                     ELSE booking_status
                   END,
                   attended_at = COALESCE(attended_at, $1::text)
               WHERE id = $2`,
              [now, row.lead_id]
            );
            await updateLeadLastMeaningfulInteraction(
              {
                leadId: row.lead_id,
                eventAt: attendanceInteractionIso,
                source: 'webinar_attended',
              },
              client
            );
          }
        }
      }
      return count;
    });

    res.json({
      ok: true,
      event: eventType,
      webinarId: cleanWebinarId,
      attendeesProcessed: attendeesRaw.length,
      updatedRegistrations: updatedCount,
    });
  };
}

export const handleWebinarWebhook = createWebinarWebhookHandler();

function extractAttendeesList(payload: unknown): unknown[] {
  if (!payload || typeof payload !== 'object') {
    return Array.isArray(payload) ? payload : [];
  }
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.attendees)) return obj.attendees;
  const data = obj.data;
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    if (Array.isArray(dataObj.attendees)) return dataObj.attendees;
    if (Array.isArray(dataObj.items)) return dataObj.items;
    if (Array.isArray(dataObj.results)) return dataObj.results;
  }
  return [];
}

// Scheduled reminders are handled by /api/cron/run in server.ts.
