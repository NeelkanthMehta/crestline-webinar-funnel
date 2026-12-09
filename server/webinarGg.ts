export interface WebinarSeriesOccurrence {
  webinarId: string;
  dateTime: string;
  timezone: string;
  url: string;
}

interface RawSeriesResponse {
  success?: boolean;
  error?: unknown;
  data?: {
    timezone?: string;
    occurrences?: Array<{
      id?: string;
      dateTime?: string;
      url?: string;
    }>;
  };
}

interface RawJoinTokenResponse {
  success?: boolean;
  error?: unknown;
  data?: {
    token?: string;
  };
}

const WEBINAR_API_BASE = 'https://webinar-api.webinar.gg/api/v1';
const SERIES_CACHE_TTL_MS = 60_000;

const seriesCache = new Map<
  string,
  { fetchedAt: number; timezone: string; futureOccurrences: WebinarSeriesOccurrence[] }
>();

export function getWebinarGgToken(): string {
  return (process.env.WEBINAR_GG_TOKEN || process.env.WEBINAR_GG_API_TOKEN || '').trim();
}

export function isValidWebinarSeriesId(raw: unknown): boolean {
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{3,128}$/.test(raw.trim());
}

export function isValidWebinarOccurrenceId(raw: unknown): boolean {
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{3,128}$/.test(raw.trim());
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

export function buildWebinarJoinUrl(occurrenceUrl: string, token: string): string {
  const parsed = new URL(occurrenceUrl);
  parsed.searchParams.set('token', token);
  return parsed.toString();
}

function formatApiError(rawError: unknown, fallback: string): string {
  if (typeof rawError === 'string' && rawError.trim()) return rawError.trim();
  if (rawError && typeof rawError === 'object' && 'message' in rawError) {
    const msg = (rawError as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  return fallback;
}

/**
 * Fetches future occurrences for a Webinar.gg recurring series sorted chronologically.
 * Uses a short 60s in-memory cache to reduce redundant upstream API requests.
 */
export async function fetchSeriesFutureOccurrences(
  seriesId: string,
  options: { bypassCache?: boolean } = {}
): Promise<{ timezone: string; occurrences: WebinarSeriesOccurrence[] }> {
  const cleanSeriesId = seriesId.trim();
  if (!isValidWebinarSeriesId(cleanSeriesId)) {
    throw new Error('Invalid Webinar.gg series ID format.');
  }

  const token = getWebinarGgToken();
  if (!token) {
    throw new Error('WEBINAR_GG_TOKEN is not configured on the server.');
  }

  const nowMs = Date.now();
  const cached = seriesCache.get(cleanSeriesId);
  if (!options.bypassCache && cached && nowMs - cached.fetchedAt < SERIES_CACHE_TTL_MS) {
    const stillFuture = cached.futureOccurrences.filter(
      (occ) => Date.parse(occ.dateTime) > nowMs
    );
    return { timezone: cached.timezone, occurrences: stillFuture };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(
      `${WEBINAR_API_BASE}/webinar-series/${encodeURIComponent(cleanSeriesId)}`,
      {
        headers: buildHeaders(token),
        signal: controller.signal,
      }
    );

    const payload = (await res.json()) as RawSeriesResponse;
    if (!res.ok || !payload?.success || !payload.data) {
      throw new Error(
        formatApiError(payload?.error, `Webinar.gg series fetch failed (HTTP ${res.status}).`)
      );
    }

    const timezone =
      typeof payload.data.timezone === 'string' && payload.data.timezone.trim()
        ? payload.data.timezone.trim()
        : 'UTC';

    const rawOccurrences = Array.isArray(payload.data.occurrences)
      ? payload.data.occurrences
      : [];

    const now = Date.now();
    const futureOccurrences = rawOccurrences
      .filter((occ) => {
        if (!occ || typeof occ.id !== 'string' || typeof occ.dateTime !== 'string' || typeof occ.url !== 'string') {
          return false;
        }
        const ts = Date.parse(occ.dateTime);
        return Number.isFinite(ts) && ts > now;
      })
      .sort((a, b) => Date.parse(a.dateTime!) - Date.parse(b.dateTime!))
      .map((occ) => ({
        webinarId: occ.id!.trim(),
        dateTime: occ.dateTime!,
        timezone,
        url: occ.url!.trim(),
      }));

    seriesCache.set(cleanSeriesId, {
      fetchedAt: Date.now(),
      timezone,
      futureOccurrences,
    });

    return { timezone, occurrences: futureOccurrences };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generates a one-time direct join token for a specific Webinar.gg occurrence.
 */
export async function createWebinarJoinToken(params: {
  webinarId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}): Promise<string> {
  const token = getWebinarGgToken();
  if (!token) {
    throw new Error('WEBINAR_GG_TOKEN is not configured on the server.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${WEBINAR_API_BASE}/webinar/join-token`, {
      method: 'POST',
      headers: buildHeaders(token),
      body: JSON.stringify({
        webinarId: params.webinarId,
        firstName: params.firstName,
        lastName: params.lastName || '',
        email: params.email,
        phone: params.phone || '',
        passcode: '',
      }),
      signal: controller.signal,
    });

    const payload = (await res.json()) as RawJoinTokenResponse;
    if (!res.ok || !payload?.success || !payload.data?.token) {
      throw new Error(
        formatApiError(payload?.error, `Webinar.gg join-token failed (HTTP ${res.status}).`)
      );
    }

    return payload.data.token;
  } finally {
    clearTimeout(timer);
  }
}

export async function inviteWebinarAttendee(params: {
  webinarId: string;
  firstName: string;
  lastName: string;
  email: string;
}): Promise<unknown> {
  const token = getWebinarGgToken();
  if (!token) {
    throw new Error('WEBINAR_GG_TOKEN is not configured on the server.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(
      `${WEBINAR_API_BASE}/webinar/${encodeURIComponent(params.webinarId)}/invite`,
      {
        method: 'POST',
        headers: buildHeaders(token),
        body: JSON.stringify({
          firstName: params.firstName,
          lastName: params.lastName || '',
          email: params.email,
        }),
        signal: controller.signal,
      }
    );

    const rawBody = await res.text();
    let payload: unknown = null;
    try {
      payload = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      payload = null;
    }

    if (!res.ok) {
      const error =
        payload && typeof payload === 'object' && 'error' in payload
          ? (payload as { error?: unknown }).error
          : null;
      throw new Error(formatApiError(error, `Webinar.gg invite failed (HTTP ${res.status}).`));
    }

    return payload;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort sync to Webinar.gg's official invited roster (/webinar/:webinarId/invite).
 * Non-fatal so one-click join-token links remain available if roster sync rejects duplicates.
 */
export async function syncWebinarInviteRoster(params: {
  webinarId: string;
  firstName: string;
  lastName: string;
  email: string;
}): Promise<void> {
  try {
    await inviteWebinarAttendee(params);
  } catch (err) {
    console.warn('[Webinar.gg Roster Sync] Skipped gracefully:', (err as Error).message);
  }
}
