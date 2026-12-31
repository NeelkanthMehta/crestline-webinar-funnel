import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  buildWebinarOperationKey,
  claimWebinarBookingOpForDispatch,
  claimWebinarOpForLocalFinalization,
  evaluateWebinarOpOwnership,
  findExistingWebinarRegistration,
  findLegacySyntheticWebinarRegistration,
  isPermanentWebinarHttpStatus,
  markWebinarBookingOpAccepted,
  markWebinarBookingOpLocalFinalizationPending,
  markWebinarBookingOpPermanentFailure,
  markWebinarBookingOpUncertain,
  prepareOrLoadWebinarBookingOp,
  sha256Hex,
  type WebinarOpPayload,
} from './bookingOperations.ts';
import { finalizeWebinarBookingLocally } from './bookingReconciliation.ts';
import {
  normalizePhoneKey,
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
  /** Set false only in isolated unit tests that do not mock `webhook_events`. */
  useDurableOps?: boolean;
  onBeforeExternalCall?: (opId: number) => Promise<void>;
  onAfterExternalAcceptBeforePersist?: (opId: number) => Promise<void>;
  onBeforeLocalFinalize?: (opId: number) => Promise<void>;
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

    const nowMs = (deps.getNowMs ?? Date.now)();
    const now = new Date(nowMs).toISOString();
    const effectiveSessionId = sessionIdInput || matchedLead.session_id || '';
    const uaHeader = String(req.headers['user-agent'] || '');
    const phoneKey = normalizePhoneKey(matchedLead.phone);
    const useDurableOps = deps.useDurableOps !== false;
    const opRunner = { query: queryFn };
    const operationKey = buildWebinarOperationKey({
      routeMode: 'option_a',
      leadId: matchedLead.id,
      sessionId: effectiveSessionId || null,
      phoneKey,
      webinarId: cleanWebinarId,
      normalizedEmail,
    });

    let opId: number | null = null;
    let opPayload: WebinarOpPayload | null = null;
    let skipExternalInvite = false;
    let existingCompletedRegId: number | null = null;

    if (useDurableOps) {
      const sponsorAttr = matchedLead.sponsor_id || (matchedLead.assigned_downline_id ? `dl:${matchedLead.assigned_downline_id}` : null);

      const legacySynReg = await findLegacySyntheticWebinarRegistration(
        cleanWebinarId,
        phoneKey,
        matchedLead.id,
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

      // Compatibility guard: respect previously confirmed local `webinar_registrations`
      // created before durable booking operations were introduced.
      const existingReg = await findExistingWebinarRegistration(cleanWebinarId, normalizedEmail, opRunner);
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
        if (existingReg.lead_id === null || existingReg.lead_id !== matchedLead.id) {
          res.status(409).json({
            error: 'A registration for this email and webinar session already exists and cannot be claimed automatically.',
            code: 'BOOKING_ALREADY_OWNED',
            deduplicated: true,
            alreadyRegistered: true,
            webinarId: cleanWebinarId,
            webinarUrl: null,
            joinUrl: null,
          });
          return;
        }
        res.json({
          success: true,
          deduplicated: true,
          alreadyRegistered: true,
          registrationId: existingReg.id,
          webinarId: cleanWebinarId,
          webinarTitle: existingReg.webinar_title || bodyTitle || 'Live Training Webinar',
          webinarStartUtc: existingReg.webinar_start_utc ? new Date(existingReg.webinar_start_utc).toISOString() : null,
          webinarStartIst: existingReg.webinar_start_utc
            ? formatIstDateTime(existingReg.webinar_start_utc)
            : null,
          webinarUrl: null,
          joinUrl: null,
          email: normalizedEmail,
        });
        return;
      }

      const initialOpPayload: WebinarOpPayload = {
        kind: 'webinar_gg_op',
        routeMode: 'option_a',
        opState: 'prepared',
        operationKey,
        leadId: matchedLead.id,
        sessionId: effectiveSessionId || null,
        sponsorAttribution: sponsorAttr,
        webinarId: cleanWebinarId,
        webinarSlot: 'series',
        webinarTitle: bodyTitle || 'Live Training Webinar',
        webinarStartUtc: bodyStartRaw || null,
        webinarUrl: bodyUrl || `https://webinar.gg/register/${cleanWebinarId}`,
        email: normalizedEmail,
        emailHash: sha256Hex(normalizedEmail, 16),
        phoneKey,
        fullName: matchedLead.name,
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
      };

      const opEntry = await prepareOrLoadWebinarBookingOp(
        {
          operationKey,
          phoneKey,
          webinarId: cleanWebinarId,
          payload: initialOpPayload,
        },
        opRunner
      );
      opId = opEntry.row.id;
      opPayload = opEntry.payload;

      const ownership = evaluateWebinarOpOwnership({
        existing: opPayload,
        incomingLeadId: matchedLead.id,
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
          webinarId: cleanWebinarId,
          joinUrl: null,
          webinarUrl: null,
          error: isOk
            ? undefined
            : isUnlinked
              ? 'An unlinked legacy booking operation exists for this email and occurrence and requires manual review.'
              : 'A webinar booking for this email and occurrence is already being handled.',
        });
        return;
      }

      if (opEntry.row.status === 'processed' || opPayload.opState === 'completed') {
        existingCompletedRegId = opPayload.registrationId ?? null;
        res.json({
          success: true,
          deduplicated: true,
          operationId: opId,
          registrationId: existingCompletedRegId,
          webinarId: cleanWebinarId,
          webinarTitle: opPayload.webinarTitle || bodyTitle || 'Live Training Webinar',
          webinarStartUtc: opPayload.webinarStartUtc || bodyStartRaw || null,
          webinarStartIst: opPayload.webinarStartUtc
            ? formatIstDateTime(opPayload.webinarStartUtc)
            : null,
          webinarUrl: null,
          joinUrl: null,
          email: normalizedEmail,
        });
        return;
      }

      if (
        opPayload.opState === 'accepted_external' ||
        opPayload.opState === 'local_finalization_pending'
      ) {
        // External acceptance is ALREADY durably established — NEVER repeat the external POST!
        skipExternalInvite = true;
      } else if (opPayload.opState === 'uncertain_external' || opPayload.opState === 'manual_review') {
        res.status(409).json({
          error:
            'Your previous booking attempt has an uncertain external status and is under review to avoid duplicate invitations.',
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
    }

    let webinarTitle = opPayload?.webinarTitle || bodyTitle || 'Live Training Webinar';
    let webinarStartUtc: string | null = opPayload?.webinarStartUtc || bodyStartRaw || null;
    let finalWebinarUrl =
      opPayload?.pendingJoinUrl ||
      opPayload?.webinarUrl ||
      bodyUrl ||
      `https://webinar.gg/register/${cleanWebinarId}`;
    let inviteAccepted = opPayload?.inviteAccepted ?? true;

    if (!skipExternalInvite) {
      let dispatchOwner: string | null = null;
      if (useDurableOps && opId !== null) {
        dispatchOwner = crypto.randomUUID();
        const claimed = await claimWebinarBookingOpForDispatch(opId, dispatchOwner, now, opRunner);
        if (!claimed) {
          res.status(409).json({
            error: 'Your webinar reservation is already being processed. Please wait a moment.',
            code: 'BOOKING_IN_PROGRESS',
            operationId: opId,
          });
          return;
        }
        if (deps.onBeforeExternalCall) {
          await deps.onBeforeExternalCall(opId);
        }
      }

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
      let inviteHttpStatus = 200;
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
        inviteHttpStatus = inviteRes.status;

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
          if (useDurableOps && opId !== null && dispatchOwner) {
            if (isPermanentWebinarHttpStatus(inviteRes.status)) {
              await markWebinarBookingOpPermanentFailure(
                opId,
                dispatchOwner,
                `HTTP_${inviteRes.status}`,
                rawText.slice(0, 200) || `Provider rejected invite with HTTP ${inviteRes.status}`,
                inviteRes.status,
                new Date((deps.getNowMs ?? Date.now)()).toISOString(),
                opRunner
              ).catch(() => {});
            } else {
              // 5xx or ambiguous upstream response: DO NOT auto-retry POST!
              await markWebinarBookingOpUncertain(
                opId,
                dispatchOwner,
                `HTTP_${inviteRes.status}_UNCERTAIN`,
                'Upstream returned ambiguous non-2xx status; manual reconciliation required before retry.',
                new Date((deps.getNowMs ?? Date.now)()).toISOString(),
                opRunner
              ).catch(() => {});
            }
          }
          res.status(502).json({
            error: 'Could not complete Webinar.gg registration. Please try again shortly.',
            ...(opId !== null ? { operationId: opId } : {}),
            ...(useDurableOps && !isPermanentWebinarHttpStatus(inviteRes.status)
              ? { code: 'BOOKING_OUTCOME_UNCERTAIN', manualReconciliation: true }
              : {}),
          });
          return;
        }
      } catch (err) {
        console.warn('[Webinar.gg Option A Invite] Request failed:', (err as Error).message);
        if (useDurableOps && opId !== null && dispatchOwner) {
          await markWebinarBookingOpUncertain(
            opId,
            dispatchOwner,
            'EXTERNAL_TIMEOUT_OR_NETWORK_ERROR',
            (err as Error).message || 'External invitation outcome unknown after request dispatch.',
            new Date((deps.getNowMs ?? Date.now)()).toISOString(),
            opRunner
          ).catch(() => {});
        }
        res.status(502).json({
          error:
            'We could not confirm your webinar reservation with the provider. Please do not retry immediately—our team will reconcile it.',
          code: 'BOOKING_OUTCOME_UNCERTAIN',
          ...(opId !== null ? { operationId: opId, manualReconciliation: true } : {}),
        });
        return;
      } finally {
        clearTimeout(timer);
      }

      const fallbackMeta =
        !bodyTitle || !bodyStartRaw || !bodyUrl
          ? await fetchWebinarMetadataById(cleanWebinarId, token)
          : null;

      const config = await getSavedSettingsFn();
      webinarTitle = bodyTitle || fallbackMeta?.title || 'Live Training Webinar';
      const inviteStartUtc = extractWebinarStartUtc(inviteResponsePayload);
      webinarStartUtc = bodyStartRaw || inviteStartUtc || fallbackMeta?.startUtc || null;
      const inviteJoinUrl = extractJoinUrlFromInviteResponse(inviteResponsePayload);
      finalWebinarUrl =
        inviteJoinUrl ||
        bodyUrl ||
        fallbackMeta?.url ||
        config.webinar_gg_url ||
        `https://webinar.gg/register/${cleanWebinarId}`;
      inviteAccepted = true;

      if (useDurableOps && opId !== null && dispatchOwner) {
        if (deps.onAfterExternalAcceptBeforePersist) {
          await deps.onAfterExternalAcceptBeforePersist(opId);
        }
        const acceptedIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
        const persistedAccept = await markWebinarBookingOpAccepted(
          opId,
          dispatchOwner,
          {
            nowIso: acceptedIso,
            httpStatus: inviteHttpStatus,
            inviteAccepted: true,
            webinarTitle,
            webinarStartUtc,
            webinarUrl: finalWebinarUrl,
            pendingJoinUrl: finalWebinarUrl,
            pendingJoinToken: null,
          },
          opRunner
        );
        if (!persistedAccept) {
          res.status(503).json({
            error:
              'Your webinar invitation was sent, but saving confirmation status was interrupted. Please contact support before retrying.',
            code: 'BOOKING_OUTCOME_PERSISTENCE_FAILED',
            operationId: opId,
          });
          return;
        }
        opPayload = {
          ...(opPayload as WebinarOpPayload),
          opState: 'accepted_external',
          webinarTitle,
          webinarStartUtc,
          webinarUrl: finalWebinarUrl,
          pendingJoinUrl: finalWebinarUrl,
          inviteAccepted: true,
          dispatchOwner: null,
          updatedAtIso: acceptedIso,
        };
      }
    } else if (useDurableOps && opId !== null) {
      const claimOwner = crypto.randomUUID();
      const claimIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
      // For retries of local_finalization_pending / accepted_external, claim cleanly;
      // if currently locked by another worker, return 503 retryable (no duplicate invite!).
      const claimedLocal = await claimWebinarOpForLocalFinalization(
        opId,
        claimOwner,
        claimIso,
        opRunner
      );
      if (!claimedLocal && opPayload?.opState === 'local_finalization_pending') {
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error: 'Your confirmed seat is being finalized. Please try again shortly.',
          code: 'BOOKING_FINALIZATION_PENDING',
          operationId: opId,
        });
        return;
      }
    }

    const webinarStartIst = webinarStartUtc ? formatIstDateTime(webinarStartUtc) : null;
    if (!webinarStartUtc) {
      console.warn(
        `[Webinar.gg Option A Register] No authoritative start time available for webinarId=${cleanWebinarId}; persisting pending_schedule registration and skipping reminder scheduling.`
      );
    }

    if (useDurableOps && opId !== null && opPayload) {
      if (deps.onBeforeLocalFinalize) {
        await deps.onBeforeLocalFinalize(opId);
      }
      let finResult;
      try {
        finResult = await finalizeWebinarBookingLocally(
          {
            opId,
            opPayload,
            effectiveJoinUrl: finalWebinarUrl,
            hasJoinToken: false,
            nowIso: new Date((deps.getNowMs ?? Date.now)()).toISOString(),
            fallbackTimeLabel: webinarStartIst ?? undefined,
            useLegacyPostCommitNotify,
            useLegacyReschedule,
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
        await markWebinarBookingOpLocalFinalizationPending(
          opId,
          isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
          (err as Error).message || 'Local booking finalization failed after external acceptance.',
          new Date((deps.getNowMs ?? Date.now)()).toISOString(),
          opRunner
        ).catch(() => {});
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error:
            'Your seat was accepted by Webinar.gg, and we are finishing confirmation. Please retry in a moment.',
          code: 'BOOKING_FINALIZATION_PENDING',
          operationId: opId,
        });
        return;
      }

      if (!finResult.finalized) {
        res.status(409).json({
          error: 'Could not finalize webinar registration because the lead or booking is no longer active.',
          code: finResult.reason || 'BOOKING_NOT_FINALIZED',
          operationId: opId,
        });
        return;
      }

      const leadWithEmail = finResult.leadForDispatch ?? { ...matchedLead, email: normalizedEmail };
      if (!deps.disablePostCommitDispatch) {
        if (finResult.persistedJobs) {
          void dispatchPostBookingJobsFn(finResult.persistedJobs, {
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
        } else if (finResult.startChanged && finResult.registrationId && webinarStartUtc && useLegacyReschedule) {
          void rescheduleWebinarFn({
            registrationId: finResult.registrationId,
            lead: leadWithEmail,
            downlineId: finResult.finalDownlineId,
            webinarId: cleanWebinarId,
            webinarTitle,
            newStartUtc: webinarStartUtc,
            newLeadJoinUrl: finalWebinarUrl,
            previousStartIso: finResult.previousStartIso,
            bookingRef: `WEB-${cleanWebinarId}-${finResult.registrationId}`,
          }).catch((err) => {
            console.warn('[Webinar] Reschedule reconciliation failed:', (err as Error).message);
          });
        } else if (useLegacyPostCommitNotify) {
          void postBookingNotifyFn({
            bookingType: 'webinar_gg',
            lead: leadWithEmail,
            downlineId: finResult.finalDownlineId,
            eventName: webinarTitle,
            eventStartUtc: webinarStartUtc,
            fallbackTimeLabel: webinarStartIst ?? undefined,
            leadJoinUrl: finalWebinarUrl,
            dlJoinUrl: sanitizeDlWebinarJoinUrl(finalWebinarUrl),
            bookingRef: `WEB-${cleanWebinarId}-${finResult.registrationId ?? matchedLead.id}`,
            bookingKeySuffix: `webinar:${cleanWebinarId}`,
            webinarRegistrationId: finResult.registrationId,
            webinarId: cleanWebinarId,
          }).catch((err) => {
            console.warn('[Webinar] Durable booking confirmation/reminder scheduling failed:', (err as Error).message);
          });
        }
      }

      res.json({
        success: true,
        operationId: opId,
        registrationId: finResult.registrationId,
        webinarId: cleanWebinarId,
        webinarTitle,
        webinarStartUtc,
        webinarStartIst,
        webinarUrl: finalWebinarUrl,
        joinUrl: finalWebinarUrl,
        email: normalizedEmail,
        inviteAccepted,
        ...(webinarStartUtc ? {} : { schedulePending: true }),
      });
      return;
    }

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

export const WEBINAR_WEBHOOK_PROVIDER = 'webinar_gg_webhook' as const;
const MAX_WEBINAR_WEBHOOK_ATTEMPTS = 5;
const MIN_PLAUSIBLE_EVENT_MS = Date.parse('2020-01-01T00:00:00.000Z');
const MAX_FUTURE_EVENT_SKEW_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const WEBINAR_EVENT_ID_KEYS = [
  'eventId',
  'event_id',
  'webhookEventId',
  'webhook_event_id',
  'deliveryId',
  'delivery_id',
] as const;

const WEBINAR_LIFECYCLE_TIME_KEYS = [
  'occurredAt',
  'occurred_at',
  'eventTime',
  'event_time',
  'eventTimestamp',
  'event_timestamp',
] as const;

const WEBINAR_UPDATE_TIME_KEYS = [
  'rescheduledAt',
  'rescheduled_at',
  'updatedAt',
  'updated_at',
  'modifiedAt',
  'modified_at',
] as const;

const WEBINAR_CANCEL_TIME_KEYS = [
  'cancelledAt',
  'cancelled_at',
  'canceledAt',
  'canceled_at',
  'deletedAt',
  'deleted_at',
  'updatedAt',
  'updated_at',
] as const;

const WEBINAR_GENERIC_TIME_KEYS = ['createdAt', 'created_at', 'timestamp'] as const;

function parsePlausibleTimestampMs(raw: unknown, nowMs: number): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (ms >= MIN_PLAUSIBLE_EVENT_MS && ms <= nowMs + MAX_FUTURE_EVENT_SKEW_MS) {
      return ms;
    }
    return null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    const numeric = /^\d{10,13}$/.test(trimmed) ? Number(trimmed) : NaN;
    if (Number.isFinite(numeric)) {
      const ms = numeric < 1e12 ? numeric * 1000 : numeric;
      if (ms >= MIN_PLAUSIBLE_EVENT_MS && ms <= nowMs + MAX_FUTURE_EVENT_SKEW_MS) {
        return ms;
      }
      return null;
    }
    const parsed = Date.parse(trimmed);
    if (
      Number.isFinite(parsed) &&
      parsed >= MIN_PLAUSIBLE_EVENT_MS &&
      parsed <= nowMs + MAX_FUTURE_EVENT_SKEW_MS
    ) {
      return parsed;
    }
  }
  return null;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  return `{${sortedKeys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

/**
 * Extracts an authenticated event timestamp ONLY from the HMAC-verified JSON payload.
 * Never reads `x-webinar-timestamp` or other HTTP headers (providers may regenerate them on retry).
 * Never reads webinar start time fields (`dateTime`/`startTime`/`scheduledAt`).
 */
export function extractAuthenticatedWebhookEventTime(
  payload: Record<string, unknown>,
  eventType: string,
  nowMs = Date.now()
): { eventAtIso: string | null; eventAtMs: number | null; source: string } {
  const dataObj =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : {};
  const nestedWebinar =
    dataObj.webinar && typeof dataObj.webinar === 'object' && !Array.isArray(dataObj.webinar)
      ? (dataObj.webinar as Record<string, unknown>)
      : payload.webinar && typeof payload.webinar === 'object' && !Array.isArray(payload.webinar)
        ? (payload.webinar as Record<string, unknown>)
        : {};

  const actionKeys =
    eventType === 'webinar.cancelled' || eventType === 'webinar.canceled'
      ? WEBINAR_CANCEL_TIME_KEYS
      : WEBINAR_UPDATE_TIME_KEYS;

  const searchGroups: Array<{ label: string; obj: Record<string, unknown>; keys: readonly string[] }> = [
    { label: 'payload', obj: payload, keys: WEBINAR_LIFECYCLE_TIME_KEYS },
    { label: 'data', obj: dataObj, keys: WEBINAR_LIFECYCLE_TIME_KEYS },
    { label: 'payload', obj: payload, keys: actionKeys },
    { label: 'data', obj: dataObj, keys: actionKeys },
    { label: 'webinar', obj: nestedWebinar, keys: actionKeys },
    { label: 'payload', obj: payload, keys: WEBINAR_GENERIC_TIME_KEYS },
  ];

  for (const group of searchGroups) {
    for (const key of group.keys) {
      const ms = parsePlausibleTimestampMs(group.obj[key], nowMs);
      if (ms !== null) {
        return {
          eventAtIso: new Date(ms).toISOString(),
          eventAtMs: ms,
          source: `${group.label}.${key}`,
        };
      }
    }
  }

  return { eventAtIso: null, eventAtMs: null, source: 'none' };
}

/**
 * Derives a deterministic event identity strictly from HMAC-verified payload content.
 * Never relies exclusively on unsigned delivery/event-id headers.
 */
export function deriveWebinarWebhookDeliveryId(input: {
  payload: Record<string, unknown>;
  eventType: string;
  webinarId: string;
}): {
  deliveryId: string;
  source: 'payload_event_id' | 'payload_semantic_hash';
} {
  const { payload, eventType, webinarId } = input;
  const dataObj =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : {};

  let payloadEventId = '';
  for (const sourceObj of [payload, dataObj]) {
    for (const key of WEBINAR_EVENT_ID_KEYS) {
      const val = sourceObj[key];
      if ((typeof val === 'string' || typeof val === 'number') && String(val).trim()) {
        payloadEventId = String(val).trim();
        break;
      }
    }
    if (payloadEventId) break;
  }

  if (!payloadEventId && (typeof payload.id === 'string' || typeof payload.id === 'number')) {
    const candidateId = String(payload.id).trim();
    const explicitWebinarId =
      getStringField(payload, ['webinarId']) || getStringField(dataObj, ['webinarId']);
    if (candidateId && explicitWebinarId && candidateId !== explicitWebinarId && candidateId !== webinarId) {
      payloadEventId = candidateId;
    }
  }

  const shortEvent = eventType.replace(/[^a-z0-9._-]/gi, '_').slice(0, 28) || 'event';
  const shortWebinar = webinarId.replace(/[^a-z0-9._-]/gi, '').slice(0, 28) || 'webinar';

  if (payloadEventId) {
    const digest = sha256Hex(`${eventType}|${webinarId}|${payloadEventId}`, 28);
    return {
      deliveryId: `wgg:${shortEvent}:${shortWebinar}:ev:${digest}`.slice(0, 128),
      source: 'payload_event_id',
    };
  }

  const canonical = stableStringify({
    event: eventType,
    webinarId,
    payload,
  });
  const digest = sha256Hex(canonical, 28);
  return {
    deliveryId: `wgg:${shortEvent}:${shortWebinar}:p:${digest}`.slice(0, 128),
    source: 'payload_semantic_hash',
  };
}

interface WebinarWebhookAuditPayload {
  kind: 'webinar_gg_webhook';
  eventType: string;
  webinarId: string;
  deliveryIdSource: 'payload_event_id' | 'payload_semantic_hash';
  payloadEventAt: string | null;
  payloadEventAtSource: string;
  headerDeliveryTimestamp: string | null;
  headerEventIdPresent: boolean;
  webinarStartUtc: string | null;
  receivedAtIso: string;
  claimedAtIso: string;
  restoreCutoffIso: string | null;
  inFlight: boolean;
  retryable: boolean;
  isolated: boolean;
  outcome: 'processing' | 'processed' | 'ignored' | 'isolated' | 'failed_retryable';
  reasonCode: string | null;
  reconciliationRequired: boolean;
  reconciliationPath: string | null;
  summary?: Record<string, number>;
}

async function claimWebinarWebhookEvent(
  input: {
    deliveryId: string;
    eventType: string;
    webinarId: string;
    auditPayload: WebinarWebhookAuditPayload;
  },
  queryFn: typeof query
): Promise<{ claimed: true; id: number; reclaimed: boolean } | { claimed: false; existingStatus: string; existingOutcome: string | null }> {
  const insertRes = await queryFn<{ id: number }>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts
    ) VALUES ($1, $2, $3, NULL, $4, $5::jsonb, 'processing', 1)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id`,
    [
      WEBINAR_WEBHOOK_PROVIDER,
      input.deliveryId.slice(0, 128),
      input.eventType.slice(0, 64),
      input.webinarId.slice(0, 32),
      JSON.stringify(input.auditPayload),
    ]
  );

  if (insertRes.rows[0]?.id !== undefined) {
    return { claimed: true, id: insertRes.rows[0].id, reclaimed: false };
  }

  const existingRes = await queryFn<{
    id: number;
    status: string;
    attempts: number;
    recovery_payload: unknown;
  }>(
    `SELECT id, status, attempts, recovery_payload
     FROM webhook_events
     WHERE provider = $1 AND delivery_id = $2
     LIMIT 1`,
    [WEBINAR_WEBHOOK_PROVIDER, input.deliveryId.slice(0, 128)]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    return { claimed: false, existingStatus: 'unknown', existingOutcome: null };
  }

  const existingMeta =
    existing.recovery_payload && typeof existing.recovery_payload === 'object'
      ? (existing.recovery_payload as Record<string, unknown>)
      : {};
  const existingOutcome =
    typeof existingMeta.outcome === 'string' ? existingMeta.outcome : null;

  const canRetryFailed =
    existing.status === 'failed' &&
    existingMeta.retryable === true &&
    Number(existing.attempts ?? 0) < MAX_WEBINAR_WEBHOOK_ATTEMPTS;

  const canReclaimStale =
    existing.status === 'processing' &&
    existingMeta.inFlight === true &&
    Number(existing.attempts ?? 0) < MAX_WEBINAR_WEBHOOK_ATTEMPTS;

  if (canRetryFailed || canReclaimStale) {
    const reclaimRes = await queryFn<{ id: number }>(
      `UPDATE webhook_events
       SET status = 'processing',
           attempts = attempts + 1,
           error_details = NULL,
           recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
             'inFlight', true,
             'outcome', 'processing',
             'claimedAtIso', $2::text
           )
       WHERE id = $1
         AND provider = $3
         AND attempts < $4
         AND (
           (status = 'failed' AND recovery_payload->>'retryable' = 'true')
           OR (
             status = 'processing'
             AND recovery_payload->>'inFlight' = 'true'
             AND COALESCE(
               NULLIF(recovery_payload->>'claimedAtIso', '')::timestamptz,
               received_at
             ) <= NOW() - INTERVAL '2 minutes'
           )
         )
       RETURNING id`,
      [
        existing.id,
        input.auditPayload.claimedAtIso,
        WEBINAR_WEBHOOK_PROVIDER,
        MAX_WEBINAR_WEBHOOK_ATTEMPTS,
      ]
    );
    if (reclaimRes.rows[0]?.id !== undefined) {
      return { claimed: true, id: reclaimRes.rows[0].id, reclaimed: true };
    }
  }

  return {
    claimed: false,
    existingStatus: existing.status,
    existingOutcome,
  };
}

async function finalizeWebinarWebhookEvent(
  id: number,
  updates: {
    status: 'processed' | 'ignored' | 'failed';
    errorDetails?: string | null;
    auditPayload: WebinarWebhookAuditPayload;
  },
  queryFn: typeof query
): Promise<void> {
  const isTerminal = updates.status === 'processed' || updates.status === 'ignored';
  await queryFn(
    `UPDATE webhook_events
     SET status = $2,
         error_details = $3,
         recovery_payload = $4::jsonb,
         processed_at = CASE WHEN $5::boolean THEN NOW() ELSE processed_at END
     WHERE id = $1 AND provider = $6`,
    [
      id,
      updates.status,
      updates.errorDetails ? updates.errorDetails.slice(0, 300) : null,
      JSON.stringify(updates.auditPayload),
      isTerminal,
      WEBINAR_WEBHOOK_PROVIDER,
    ]
  );
}

async function getLatestAppliedWebinarEventAtMs(
  webinarId: string,
  excludeEventId: number | null,
  queryFn: typeof query
): Promise<number | null> {
  const res = await queryFn<{ id: number; recovery_payload: unknown }>(
    `SELECT id, recovery_payload
     FROM webhook_events
     WHERE provider = $1
       AND ref_id = $2
       AND status = 'processed'
       AND event_type IN ('webinar.rescheduled', 'webinar.updated', 'webinar.cancelled', 'webinar.canceled')
       AND ($3::int IS NULL OR id <> $3::int)
     ORDER BY processed_at DESC NULLS LAST, id DESC
     LIMIT 20`,
    [WEBINAR_WEBHOOK_PROVIDER, webinarId.slice(0, 32), excludeEventId]
  );

  let latestMs: number | null = null;
  for (const row of res.rows) {
    const meta =
      row.recovery_payload && typeof row.recovery_payload === 'object'
        ? (row.recovery_payload as Record<string, unknown>)
        : null;
    if (!meta || meta.webinarId !== webinarId || meta.outcome !== 'processed') continue;
    const rawEventAt = typeof meta.payloadEventAt === 'string' ? meta.payloadEventAt : '';
    const parsed = rawEventAt ? Date.parse(rawEventAt) : NaN;
    if (Number.isFinite(parsed) && (latestMs === null || parsed > latestMs)) {
      latestMs = parsed;
    }
  }
  return latestMs;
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
  getEnv?: () => Record<string, string | undefined>;
  getNowMs?: () => number;
  /** Set false only in isolated unit tests whose mock `queryFn` ignores SQL statements. */
  useDurableWebhookEvents?: boolean;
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
  const getEnv = deps.getEnv ?? (() => process.env);
  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const useDurableWebhookEvents = deps.useDurableWebhookEvents !== false;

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

    const nowMs = getNowMs();
    const receivedAtIso = new Date(nowMs).toISOString();
    const env = getEnv();

    const holdMode = (env.WEBINAR_GG_WEBHOOK_HOLD_MODE || '').trim().toLowerCase() === 'true';
    const isolateAmbiguous =
      (env.WEBINAR_GG_WEBHOOK_ISOLATE_AMBIGUOUS || '').trim().toLowerCase() === 'true';
    const rawCutoff = (env.WEBINAR_GG_WEBHOOK_MIN_EVENT_AT || '').trim();
    let restoreCutoffMs: number | null = null;
    let restoreCutoffIso: string | null = null;
    if (rawCutoff) {
      const parsedCutoff = Date.parse(rawCutoff);
      if (!Number.isFinite(parsedCutoff)) {
        console.error(
          '[Webinar.gg Webhook] WEBINAR_GG_WEBHOOK_MIN_EVENT_AT is invalid ISO-8601; failing closed.'
        );
        res.status(503).json({
          error: 'WEBINAR_GG_WEBHOOK_MIN_EVENT_AT configuration is invalid.',
          code: 'INVALID_RESTORE_CUTOFF_CONFIG',
        });
        return;
      }
      restoreCutoffMs = parsedCutoff;
      restoreCutoffIso = new Date(parsedCutoff).toISOString();
    }

    // Strictly distinguish:
    // 1. event occurrence time (authenticated JSON body only)
    // 2. delivery timestamp (x-webinar-timestamp header + receivedAtIso — NEVER event creation time)
    // 3. scheduled webinar start time (dateTime/startTime/scheduledAt inside JSON body)
    const eventChronology = extractAuthenticatedWebhookEventTime(payload, eventType, nowMs);
    const headerDeliveryTimestamp =
      String(req.headers['x-webinar-timestamp'] || '').trim().slice(0, 80) || null;
    const headerEventIdPresent = Boolean(
      String(
        req.headers['x-webinar-event-id'] ||
          req.headers['x-webhook-id'] ||
          req.headers['x-delivery-id'] ||
          ''
      ).trim()
    );

    const newStartRaw =
      getStringField(nestedWebinar, ['dateTime', 'startTime', 'start_time', 'scheduledAt']) ||
      getStringField(dataObj, ['dateTime', 'startTime', 'start_time', 'scheduledAt']) ||
      getStringField(payload, ['dateTime', 'startTime', 'start_time', 'scheduledAt']);
    const parsedStart = newStartRaw ? Date.parse(newStartRaw) : NaN;
    const payloadWebinarStartUtc = Number.isFinite(parsedStart)
      ? new Date(parsedStart).toISOString()
      : null;

    const identity = deriveWebinarWebhookDeliveryId({
      payload,
      eventType,
      webinarId: cleanWebinarId,
    });

    const baseAuditPayload: WebinarWebhookAuditPayload = {
      kind: 'webinar_gg_webhook',
      eventType,
      webinarId: cleanWebinarId,
      deliveryIdSource: identity.source,
      payloadEventAt: eventChronology.eventAtIso,
      payloadEventAtSource: eventChronology.source,
      headerDeliveryTimestamp,
      headerEventIdPresent,
      webinarStartUtc: payloadWebinarStartUtc,
      receivedAtIso,
      claimedAtIso: receivedAtIso,
      restoreCutoffIso,
      inFlight: true,
      retryable: false,
      isolated: false,
      outcome: 'processing',
      reasonCode: null,
      reconciliationRequired: false,
      reconciliationPath: null,
    };

    let eventRowId: number | null = null;
    if (useDurableWebhookEvents) {
      const claim = await claimWebinarWebhookEvent(
        {
          deliveryId: identity.deliveryId,
          eventType,
          webinarId: cleanWebinarId,
          auditPayload: baseAuditPayload,
        },
        queryFn
      );
      if (!claim.claimed) {
        res.json({
          ok: true,
          event: eventType,
          webinarId: cleanWebinarId,
          deduplicated: true,
          existingStatus: claim.existingStatus,
          ...(claim.existingOutcome ? { existingOutcome: claim.existingOutcome } : {}),
        });
        return;
      }
      eventRowId = claim.id;
    }

    const isolateEvent = async (
      reasonCode: string,
      detail: string,
      reconciliationPath: string,
      summary?: Record<string, number>
    ): Promise<void> => {
      if (eventRowId !== null) {
        await finalizeWebinarWebhookEvent(
          eventRowId,
          {
            status: 'ignored',
            errorDetails: `${reasonCode}: ${detail}`,
            auditPayload: {
              ...baseAuditPayload,
              inFlight: false,
              retryable: false,
              isolated: true,
              outcome: 'isolated',
              reasonCode,
              reconciliationRequired: true,
              reconciliationPath,
              ...(summary ? { summary } : {}),
            },
          },
          queryFn
        );
      }
      res.json({
        ok: true,
        event: eventType,
        webinarId: cleanWebinarId,
        isolated: true,
        reasonCode,
        reconciliationRequired: true,
        ...(summary ? summary : {}),
      });
    };

    const failRetryable = async (
      httpStatus: number,
      reasonCode: string,
      detail: string,
      clientError: string
    ): Promise<void> => {
      if (eventRowId !== null) {
        await finalizeWebinarWebhookEvent(
          eventRowId,
          {
            status: 'failed',
            errorDetails: `${reasonCode}: ${detail}`,
            auditPayload: {
              ...baseAuditPayload,
              inFlight: false,
              retryable: true,
              isolated: false,
              outcome: 'failed_retryable',
              reasonCode,
              reconciliationRequired: false,
              reconciliationPath: 'provider_retry',
            },
          },
          queryFn
        ).catch(() => {});
      }
      res.status(httpStatus).json({ error: clientError, code: reasonCode });
    };

    try {
      // Historical backlog protection applies to actionable lifecycle events.
      // Attendance (`webinar.attendance.ready`) is monotonic and retains its existing workflow.
      if (isCancelled || isRescheduled) {
        if (holdMode) {
          await isolateEvent(
            'BACKLOG_HOLD_MODE_ACTIVE',
            'Lifecycle event quarantined while WEBINAR_GG_WEBHOOK_HOLD_MODE=true; no booking mutation or notification performed.',
            'Inspect webhook_events (provider=webinar_gg_webhook) and verify current state via GET /webinar/:id before manual reconciliation.'
          );
          return;
        }

        if (restoreCutoffMs !== null) {
          if (eventChronology.eventAtMs === null) {
            await isolateEvent(
              'AMBIGUOUS_MISSING_EVENT_TIMESTAMP',
              'Authenticated payload lacks reliable event occurrence time while WEBINAR_GG_WEBHOOK_MIN_EVENT_AT cutoff is active; header delivery time cannot prove chronology.',
              'Inspect webhook_events and verify occurrence status/start time via Webinar.gg GET /webinar/:id before manually applying.'
            );
            return;
          }
          if (eventChronology.eventAtMs < restoreCutoffMs) {
            await isolateEvent(
              'HISTORICAL_EVENT_BEFORE_CUTOFF',
              `Authenticated event timestamp (${eventChronology.eventAtIso}) precedes restoration cutoff (${restoreCutoffIso}).`,
              'Historical backlog event quarantined for audit; do not replay unless verified current.'
            );
            return;
          }
        } else if (isolateAmbiguous && eventChronology.eventAtMs === null) {
          await isolateEvent(
            'AMBIGUOUS_MISSING_EVENT_TIMESTAMP',
            'Authenticated payload lacks reliable event occurrence time while WEBINAR_GG_WEBHOOK_ISOLATE_AMBIGUOUS=true.',
            'Verify occurrence status/start time via Webinar.gg GET /webinar/:id before manually applying.'
          );
          return;
        }

        if (eventChronology.eventAtMs !== null && useDurableWebhookEvents) {
          const latestAppliedMs = await getLatestAppliedWebinarEventAtMs(
            cleanWebinarId,
            eventRowId,
            queryFn
          );
          if (latestAppliedMs !== null && eventChronology.eventAtMs < latestAppliedMs) {
            await isolateEvent(
              'STALE_EVENT_OUT_OF_ORDER',
              `Authenticated event timestamp (${eventChronology.eventAtIso}) is older than a previously applied event (${new Date(latestAppliedMs).toISOString()}).`,
              'Out-of-order stale lifecycle event quarantined to protect newer booking state.'
            );
            return;
          }
        }
      }

      if (isCancelled) {
        const regs = await queryFn<{
          id: number;
          lead_id?: number | null;
          webinar_id?: string | null;
          webinar_start_utc?: string | Date | null;
          status?: string | null;
          cancelled_at?: string | Date | null;
          attended?: boolean | null;
          created_at?: string | Date | null;
          lead_booking_status?: string | null;
          lead_webinar_id?: string | null;
          lead_attended_at?: string | Date | null;
          lead_closed_at?: string | Date | null;
        }>(
          `SELECT wr.id, wr.lead_id, wr.webinar_id, wr.webinar_start_utc, wr.status, wr.cancelled_at,
                  COALESCE(wr.attended, FALSE) AS attended, wr.created_at,
                  l.booking_status AS lead_booking_status,
                  l.webinar_id AS lead_webinar_id,
                  l.attended_at AS lead_attended_at,
                  l.closed_at AS lead_closed_at
           FROM webinar_registrations wr
           LEFT JOIN leads l ON l.id = wr.lead_id
           WHERE wr.webinar_id = $1`,
          [cleanWebinarId]
        );

        let cancelledRegistrations = 0;
        let totalCancelledJobs = 0;
        let alreadyCancelled = 0;
        let protectedAttendedOrClosed = 0;
        let isolatedPast = 0;
        let isolatedStale = 0;

        for (const reg of regs.rows) {
          if (reg.status === 'cancelled' || reg.cancelled_at) {
            alreadyCancelled += 1;
            continue;
          }
          if (
            reg.attended === true ||
            reg.lead_booking_status === 'attended' ||
            reg.lead_booking_status === 'closed' ||
            Boolean(reg.lead_attended_at) ||
            Boolean(reg.lead_closed_at)
          ) {
            protectedAttendedOrClosed += 1;
            continue;
          }
          if (reg.webinar_start_utc) {
            const regStartMs = new Date(reg.webinar_start_utc).getTime();
            if (Number.isFinite(regStartMs) && regStartMs <= nowMs) {
              isolatedPast += 1;
              continue;
            }
          }
          if (eventChronology.eventAtMs !== null && reg.created_at) {
            const regCreatedMs = new Date(reg.created_at).getTime();
            if (Number.isFinite(regCreatedMs) && eventChronology.eventAtMs < regCreatedMs) {
              isolatedStale += 1;
              continue;
            }
          }

          const outcome = await cancelWebinar({
            registrationId: reg.id,
            expectedWebinarId: cleanWebinarId,
            expectedLeadId: reg.lead_id ?? null,
            reason: eventType,
          });
          if (outcome.skipped) {
            protectedAttendedOrClosed += 1;
          } else {
            cancelledRegistrations += 1;
            totalCancelledJobs += outcome.cancelledJobs;
          }
        }

        const cancelSummary = {
          cancelledRegistrations,
          cancelledJobs: totalCancelledJobs,
          alreadyCancelled,
          protectedAttendedOrClosed,
          isolatedPast,
          isolatedStale,
        };

        if (
          cancelledRegistrations === 0 &&
          (isolatedPast > 0 || isolatedStale > 0 || protectedAttendedOrClosed > 0)
        ) {
          const reasonCode =
            isolatedStale > 0
              ? 'STALE_EVENT_BEFORE_REGISTRATION'
              : isolatedPast > 0
                ? 'HISTORICAL_WEBINAR_START_PAST'
                : 'LEAD_OR_REG_ALREADY_ATTENDED_OR_CLOSED';
          await isolateEvent(
            reasonCode,
            'Cancellation event did not mutate attended/closed/past/newer registrations.',
            'Audit registration state in webinar_registrations and leads before manual cancellation.',
            cancelSummary
          );
          return;
        }

        if (eventRowId !== null) {
          await finalizeWebinarWebhookEvent(
            eventRowId,
            {
              status: 'processed',
              auditPayload: {
                ...baseAuditPayload,
                inFlight: false,
                retryable: false,
                isolated: isolatedPast > 0 || isolatedStale > 0,
                outcome: 'processed',
                reasonCode:
                  isolatedPast > 0 || isolatedStale > 0
                    ? 'PARTIALLY_ISOLATED_CANCELLATION'
                    : null,
                reconciliationRequired: isolatedPast > 0 || isolatedStale > 0,
                reconciliationPath:
                  isolatedPast > 0 || isolatedStale > 0
                    ? 'Review isolatedPast/isolatedStale counts in webhook_events for this webinarId.'
                    : null,
                summary: cancelSummary,
              },
            },
            queryFn
          );
        }

        res.json({
          ok: true,
          event: eventType,
          webinarId: cleanWebinarId,
          ...cancelSummary,
        });
        return;
      }

      if (isRescheduled) {
        if (!payloadWebinarStartUtc || !Number.isFinite(parsedStart)) {
          if (eventRowId !== null) {
            await finalizeWebinarWebhookEvent(
              eventRowId,
              {
                status: 'ignored',
                errorDetails: 'MISSING_OR_INVALID_START_TIME: Payload lacked a valid scheduled webinar start time.',
                auditPayload: {
                  ...baseAuditPayload,
                  inFlight: false,
                  retryable: false,
                  isolated: false,
                  outcome: 'ignored',
                  reasonCode: 'MISSING_OR_INVALID_START_TIME',
                  reconciliationRequired: false,
                  reconciliationPath: null,
                },
              },
              queryFn
            );
          }
          res.json({ ok: true, event: eventType, webinarId: cleanWebinarId, ignored: true });
          return;
        }

        // Never overwrite bookings, cancel reminders, or emit confirmations for a past/started webinar.
        if (parsedStart <= nowMs) {
          await isolateEvent(
            'HISTORICAL_WEBINAR_START_PAST',
            `Scheduled webinar start time (${payloadWebinarStartUtc}) is not in the future relative to receipt time (${receivedAtIso}).`,
            'Historical reschedule/update quarantined; existing reminders and bookings untouched.'
          );
          return;
        }

        const regs = await queryFn<{
          id: number;
          lead_id: number | null;
          webinar_title: string;
          webinar_start_utc: string | Date | null;
          webinar_url: string;
          email: string;
          phone: string;
          full_name: string;
          status?: string | null;
          attended?: boolean | null;
          created_at?: string | Date | null;
          assigned_downline_id: number | null;
          lead_booking_status?: string | null;
          lead_attended_at?: string | Date | null;
          lead_closed_at?: string | Date | null;
          whatsapp_opt_in: boolean | null;
          whatsapp_opt_out: boolean | null;
          whatsapp_suppressed: boolean | null;
        }>(
          `SELECT wr.id, wr.lead_id, wr.webinar_title, wr.webinar_start_utc, wr.webinar_url,
                  wr.email, wr.phone, wr.full_name, wr.status,
                  COALESCE(wr.attended, FALSE) AS attended, wr.created_at,
                  l.assigned_downline_id, l.booking_status AS lead_booking_status,
                  l.attended_at AS lead_attended_at, l.closed_at AS lead_closed_at,
                  l.whatsapp_opt_in, l.whatsapp_opt_out,
                  COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed
           FROM webinar_registrations wr
           LEFT JOIN leads l ON l.id = wr.lead_id
           WHERE wr.webinar_id = $1 AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule') AND wr.cancelled_at IS NULL`,
          [cleanWebinarId]
        );

        let reconciled = 0;
        let unchanged = 0;
        let protectedAttendedOrClosed = 0;
        let isolatedStale = 0;
        let isolatedAmbiguous = 0;

        for (const reg of regs.rows) {
          if (!reg.lead_id) continue;
          if (
            reg.attended === true ||
            reg.lead_booking_status === 'attended' ||
            reg.lead_booking_status === 'closed' ||
            Boolean(reg.lead_attended_at) ||
            Boolean(reg.lead_closed_at)
          ) {
            protectedAttendedOrClosed += 1;
            continue;
          }

          const previousStartIso = reg.webinar_start_utc
            ? new Date(reg.webinar_start_utc).toISOString()
            : null;
          if (previousStartIso && previousStartIso === payloadWebinarStartUtc) {
            unchanged += 1;
            continue;
          }

          if (eventChronology.eventAtMs !== null && reg.created_at) {
            const regCreatedMs = new Date(reg.created_at).getTime();
            if (Number.isFinite(regCreatedMs) && eventChronology.eventAtMs < regCreatedMs) {
              isolatedStale += 1;
              continue;
            }
          }

          // Never let an undated `webinar.updated` overwrite an already-confirmed future booking schedule.
          const existingStartMs = previousStartIso ? Date.parse(previousStartIso) : NaN;
          if (
            eventType === 'webinar.updated' &&
            eventChronology.eventAtMs === null &&
            Number.isFinite(existingStartMs) &&
            existingStartMs > nowMs
          ) {
            isolatedAmbiguous += 1;
            continue;
          }

          const outcome = await rescheduleWebinar({
            registrationId: reg.id,
            expectedWebinarId: cleanWebinarId,
            eventOccurredAtIso: eventChronology.eventAtIso,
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
            newStartUtc: payloadWebinarStartUtc,
            newLeadJoinUrl: reg.webinar_url,
            previousStartIso,
            bookingRef: `WEB-${cleanWebinarId}-${reg.id}`,
          });
          if (outcome.skipped) {
            if (
              outcome.skipReason === 'STALE_EVENT_BEFORE_REGISTRATION' ||
              outcome.skipReason === 'HISTORICAL_WEBINAR_START_PAST'
            ) {
              isolatedStale += 1;
            } else if (
              outcome.skipReason === 'LEAD_ALREADY_ATTENDED_OR_CLOSED' ||
              outcome.skipReason === 'REGISTRATION_ALREADY_ATTENDED'
            ) {
              protectedAttendedOrClosed += 1;
            } else {
              unchanged += 1;
            }
          } else {
            reconciled += 1;
          }
        }

        const reschedSummary = {
          reconciledRegistrations: reconciled,
          unchangedRegistrations: unchanged,
          protectedAttendedOrClosed,
          isolatedStale,
          isolatedAmbiguous,
        };

        if (
          reconciled === 0 &&
          unchanged === 0 &&
          (isolatedAmbiguous > 0 || isolatedStale > 0 || protectedAttendedOrClosed > 0)
        ) {
          const reasonCode =
            isolatedAmbiguous > 0
              ? 'AMBIGUOUS_UPDATE_WITHOUT_CHRONOLOGY'
              : isolatedStale > 0
                ? 'STALE_EVENT_BEFORE_REGISTRATION'
                : 'LEAD_OR_REG_ALREADY_ATTENDED_OR_CLOSED';
          await isolateEvent(
            reasonCode,
            'Update/reschedule event was quarantined to prevent overwriting newer or attended/closed bookings.',
            'Verify authoritative occurrence start time via GET /webinar/:id before manually updating.',
            reschedSummary
          );
          return;
        }

        if (eventRowId !== null) {
          await finalizeWebinarWebhookEvent(
            eventRowId,
            {
              status: 'processed',
              auditPayload: {
                ...baseAuditPayload,
                inFlight: false,
                retryable: false,
                isolated: isolatedAmbiguous > 0 || isolatedStale > 0,
                outcome: 'processed',
                reasonCode:
                  isolatedAmbiguous > 0
                    ? 'PARTIALLY_ISOLATED_AMBIGUOUS_UPDATE'
                    : isolatedStale > 0
                      ? 'PARTIALLY_ISOLATED_STALE_UPDATE'
                      : null,
                reconciliationRequired: isolatedAmbiguous > 0 || isolatedStale > 0,
                reconciliationPath:
                  isolatedAmbiguous > 0 || isolatedStale > 0
                    ? 'Review isolatedAmbiguous/isolatedStale counts in webhook_events for this webinarId.'
                    : null,
                summary: reschedSummary,
              },
            },
            queryFn
          );
        }

        res.json({
          ok: true,
          event: eventType,
          webinarId: cleanWebinarId,
          ...reschedSummary,
        });
        return;
      }

      const token = getToken();
      if (!token) {
        await failRetryable(
          503,
          'WEBINAR_TOKEN_UNAVAILABLE',
          'WEBINAR_GG_TOKEN is not configured on the server.',
          'WEBINAR_GG_TOKEN is not configured on the server.'
        );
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
        await failRetryable(
          502,
          'ATTENDEES_FETCH_FAILED',
          (err as Error).message || 'Could not retrieve webinar attendees.',
          'Could not retrieve webinar attendees from Webinar.gg.'
        );
        return;
      } finally {
        clearTimeout(timer);
      }

      const attendeesRaw = extractAttendeesList(attendeesPayload);
      const now = new Date(nowMs).toISOString();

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

      const attendanceResult = await withTransactionFn(async (client) => {
        if (phonesToLock.length > 0) {
          await acquireOrderedPhoneLifecycleLocks(client, phonesToLock);
        }
        let updatedRegistrations = 0;
        let updatedLeads = 0;
        let protectedOrHistoricalLeads = 0;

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

          const updateRes = await client.query<{
            id: number;
            lead_id: number | null;
            webinar_id?: string;
          }>(
            `UPDATE webinar_registrations
             SET attended = TRUE,
                 watch_duration_seconds = GREATEST(COALESCE(watch_duration_seconds, 0), $1)
             WHERE webinar_id = $2 AND lower(email) = $3
             RETURNING id, lead_id, webinar_id`,
            [watchSeconds, cleanWebinarId, email]
          );

          const rawAttendanceTime =
            rec.attendedAt ??
            rec.attended_at ??
            rec.joinedAt ??
            rec.joined_at ??
            nestedAttendee.attendedAt ??
            nestedAttendee.attended_at ??
            nestedAttendee.joinedAt ??
            nestedAttendee.joined_at;
          const validatedAttendanceTime = validateAuthoritativeTimestamp(rawAttendanceTime, nowMs);
          const authoritativeAttendanceIso = validatedAttendanceTime.ok
            ? validatedAttendanceTime.iso
            : null;

          for (const row of updateRes.rows) {
            if (row.webinar_id !== undefined && row.webinar_id !== cleanWebinarId) {
              continue;
            }
            updatedRegistrations += 1;
            if (row.lead_id === null) continue;

            // Lock and verify the lead's current state inside the transaction before
            // deciding whether this webinar attendance owns the lead's booking journey.
            const leadLockRes = await client.query<{
              id: number;
              booking_status: string;
              webinar_id: string | null;
              closed_at: string | Date | null;
              attended_at: string | null;
            }>(
              `SELECT id, booking_status, webinar_id, closed_at, attended_at
               FROM leads
               WHERE id = $1
               FOR UPDATE`,
              [row.lead_id]
            );
            const leadRow = leadLockRes.rows[0];
            if (!leadRow) continue;

            // Never downgrade or modify a closed lead from historical attendance.
            if (leadRow.booking_status === 'closed' || Boolean(leadRow.closed_at)) {
              protectedOrHistoricalLeads += 1;
              continue;
            }

            const leadUpdateRes = await client.query<{ id: number }>(
              `UPDATE leads l
               SET booking_status = CASE
                     WHEN l.booking_status IN ('lead', 'booked') THEN 'attended'
                     ELSE l.booking_status
                   END,
                   attended_at = CASE
                     WHEN $1::text IS NOT NULL AND l.attended_at IS NULL THEN $1::text
                     ELSE l.attended_at
                   END
               WHERE l.id = $2
                 AND l.booking_status IN ('lead', 'booked', 'attended')
                 AND l.closed_at IS NULL
                 AND l.booking_cancelled_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM webinar_registrations wr_own
                   WHERE wr_own.id = $3
                     AND wr_own.webinar_id = $4
                     AND wr_own.lead_id = l.id
                     AND COALESCE(wr_own.status, 'confirmed') <> 'cancelled'
                     AND wr_own.cancelled_at IS NULL
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM cal_id_bookings cb
                   WHERE cb.lead_id = l.id
                     AND cb.status = 'active'
                 )
                 AND (
                   (l.webinar_id = $4 AND l.appointment_start_at IS NULL)
                   OR (
                     l.webinar_id IS NULL
                     AND l.booking_status = 'lead'
                     AND l.appointment_start_at IS NULL
                     AND NULLIF(BTRIM(COALESCE(l.cal_booking_uid, '')), '') IS NULL
                     AND NULLIF(BTRIM(COALESCE(l.booked_at, '')), '') IS NULL
                     AND NOT EXISTS (
                       SELECT 1 FROM webinar_registrations wr_other
                       WHERE wr_other.lead_id = l.id
                         AND wr_other.webinar_id <> $4
                         AND COALESCE(wr_other.status, 'confirmed') IN ('confirmed', 'pending_schedule')
                         AND wr_other.cancelled_at IS NULL
                         AND (
                           (wr_other.webinar_start_utc IS NOT NULL AND wr_other.webinar_start_utc > $5::timestamptz)
                           OR (
                             wr_other.id <> $3
                             AND wr_other.created_at > (
                               SELECT wr_cur.created_at FROM webinar_registrations wr_cur WHERE wr_cur.id = $3
                             )
                           )
                         )
                     )
                   )
                 )
               RETURNING l.id`,
              [authoritativeAttendanceIso, row.lead_id, row.id, cleanWebinarId, now]
            );

            if ((leadUpdateRes.rowCount ?? leadUpdateRes.rows.length) > 0) {
              updatedLeads += 1;
            } else {
              protectedOrHistoricalLeads += 1;
            }

            // Only advance last_meaningful_interaction_at when the provider supplies a
            // trustworthy attendance occurrence timestamp; never fabricate from receipt/now.
            if (authoritativeAttendanceIso !== null) {
              await updateLeadLastMeaningfulInteraction(
                {
                  leadId: row.lead_id,
                  eventAt: authoritativeAttendanceIso,
                  source: 'webinar_attended',
                  nowMs,
                },
                client
              );
            }
          }
        }
        return {
          updatedRegistrations,
          updatedLeads,
          protectedOrHistoricalLeads,
        };
      });

      if (eventRowId !== null) {
        await finalizeWebinarWebhookEvent(
          eventRowId,
          {
            status: 'processed',
            auditPayload: {
              ...baseAuditPayload,
              inFlight: false,
              retryable: false,
              isolated: false,
              outcome: 'processed',
              summary: {
                attendeesProcessed: attendeesRaw.length,
                updatedRegistrations: attendanceResult.updatedRegistrations,
                updatedLeads: attendanceResult.updatedLeads,
                protectedOrHistoricalLeads: attendanceResult.protectedOrHistoricalLeads,
              },
            },
          },
          queryFn
        );
      }

      res.json({
        ok: true,
        event: eventType,
        webinarId: cleanWebinarId,
        attendeesProcessed: attendeesRaw.length,
        updatedRegistrations: attendanceResult.updatedRegistrations,
        updatedLeads: attendanceResult.updatedLeads,
        protectedOrHistoricalLeads: attendanceResult.protectedOrHistoricalLeads,
      });
    } catch (err) {
      console.error('[Webinar.gg Webhook] Processing failed:', (err as Error).message);
      await failRetryable(
        500,
        'WEBHOOK_PROCESSING_ERROR',
        (err as Error).message || 'Unexpected webhook processing error.',
        'Webhook processing failed; safe to retry.'
      );
    }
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
