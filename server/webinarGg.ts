export interface WebinarSeriesOccurrence {
  webinarId: string;
  dateTime: string;
  timezone: string;
  url: string;
}

export interface WebinarOccurrenceMetadata {
  webinarId: string;
  title: string;
  startUtc: string | null;
  timezone: string | null;
  url: string | null;
}

const WEBINAR_DATE_FIELD_KEYS = [
  'dateTime',
  'date',
  'startTime',
  'start_time',
  'scheduledAt',
  'scheduled_at',
] as const;

function readNonEmptyStringField(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * Extracts an authoritative ISO UTC start timestamp from a Webinar.gg payload.
 * Returns null when no valid timestamp is present — never invents a fallback time.
 */
export function extractWebinarStartUtc(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const dataObj =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : null;
  const rootWebinar =
    root.webinar && typeof root.webinar === 'object' && !Array.isArray(root.webinar)
      ? (root.webinar as Record<string, unknown>)
      : null;
  const dataWebinar =
    dataObj?.webinar && typeof dataObj.webinar === 'object' && !Array.isArray(dataObj.webinar)
      ? (dataObj.webinar as Record<string, unknown>)
      : null;

  for (const source of [dataWebinar, rootWebinar, dataObj, root]) {
    if (!source) continue;
    const rawDate = readNonEmptyStringField(source, WEBINAR_DATE_FIELD_KEYS);
    if (!rawDate) continue;
    const parsedMs = Date.parse(rawDate);
    if (Number.isFinite(parsedMs)) {
      return new Date(parsedMs).toISOString();
    }
  }
  return null;
}

/**
 * Fetches authoritative metadata for a single Webinar.gg occurrence (`GET /webinar/:id`).
 * Never invents an event timestamp: `startUtc` is `null` if upstream omits or invalidates it.
 */
export async function fetchWebinarOccurrenceMetadata(
  webinarId: string,
  options: {
    fetchImpl?: typeof fetch;
    token?: string;
    apiBase?: string;
    timeoutMs?: number;
  } = {}
): Promise<WebinarOccurrenceMetadata | null> {
  const cleanId = webinarId.trim();
  if (!isValidWebinarOccurrenceId(cleanId)) return null;

  const token = (options.token ?? getWebinarGgToken()).trim();
  if (!token) return null;

  const apiBase = (
    options.apiBase ||
    process.env.WEBINAR_GG_API_BASE ||
    WEBINAR_API_BASE
  ).replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(100, Math.min(8_000, Math.trunc(options.timeoutMs)))
      : 8_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${apiBase}/webinar/${encodeURIComponent(cleanId)}`, {
      headers: buildHeaders(token),
      signal: controller.signal,
    });
    if (!res.ok) return null;

    const payload = (await res.json()) as Record<string, unknown>;
    const dataObj =
      payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : payload;
    const sourceObj = dataObj && typeof dataObj === 'object' ? dataObj : {};

    const title = readNonEmptyStringField(sourceObj, ['title', 'name']) || 'Live Training Webinar';
    const startUtc = extractWebinarStartUtc(payload);
    const timezone = readNonEmptyStringField(sourceObj, ['timezone']) || null;
    const rawUrl = readNonEmptyStringField(sourceObj, ['url', 'registrationUrl', 'joinUrl']);
    const url = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : null;

    return {
      webinarId: cleanId,
      title,
      startUtc,
      timezone,
      url,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
          invitees: [
            {
              email: params.email,
              firstName: params.firstName,
              lastName: params.lastName || '',
            },
          ],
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
