/**
 * Centralized physical meeting configuration & validation for Cal.id
 * Business Opportunity Briefing (in-person, Mumbai).
 *
 * Online Webinar.gg sessions remain completely separate and unaffected.
 * Environment-backed overrides are minimal (no database migration required):
 * - FUNNEL_CAL_ID_URL
 * - FUNNEL_PHYSICAL_MEETING_VENUE
 * - FUNNEL_PHYSICAL_MEETING_MAPS_URL
 */

export const DEFAULT_CAL_ID_LINK = 'rajivmehta/bopp-meeting';
export const DEFAULT_CAL_ID_URL = `https://cal.id/${DEFAULT_CAL_ID_LINK}`;

export const PHYSICAL_MEETING_EVENT_NAME = 'Business Opportunity Briefing';
export const PHYSICAL_MEETING_DURATION_MINUTES = 45;
export const PHYSICAL_MEETING_FORMAT_LABEL = 'In-person' as const;
export const PHYSICAL_MEETING_TIMEZONE = 'Asia/Kolkata' as const;
export const PHYSICAL_MEETING_CONTACT_PHONE = '+91 98190 84927';

export const DEFAULT_PHYSICAL_MEETING_VENUE =
  'Unit 103, Ackruti Star, MIDC Central Road, Andheri East, Mumbai 400093';
export const DEFAULT_PHYSICAL_MEETING_MAPS_URL = 'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5';

export const INVALID_PHYSICAL_MEETING_CONFIG_CODE = 'INVALID_PHYSICAL_MEETING_CONFIG';

const GOOGLE_MAPS_SHORT_HOSTS = new Set(['maps.app.goo.gl']);
const GOOGLE_MAPS_DEDICATED_HOSTS = new Set(['maps.google.com', 'maps.google.co.in']);
const GOOGLE_MAIN_HOSTS = new Set([
  'google.com',
  'www.google.com',
  'google.co.in',
  'www.google.co.in',
]);

/**
 * Returns true if `raw` is a known online video meeting URL (used to avoid
 * silently converting historical online Cal.id bookings into physical reminders).
 */
export function isOnlineVideoMeetingUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'meet.google.com' ||
      host === 'zoom.us' ||
      host.endsWith('.zoom.us') ||
      host === 'teams.microsoft.com' ||
      host.endsWith('.teams.microsoft.com') ||
      host === 'teams.live.com'
    );
  } catch {
    return false;
  }
}

/**
 * Validates that a URL is an HTTPS Google Maps directions link.
 * Explicitly rejects Cal.id, Zoom, Google Meet, Teams, Webinar.gg, HTTP,
 * credentialed URLs, and arbitrary external domains.
 */
export function isGoogleMapsDirectionsUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '/';

  if (GOOGLE_MAPS_SHORT_HOSTS.has(host)) {
    return path.length > 1 && !path.includes('..');
  }
  if (host === 'goo.gl') {
    return /^\/maps\/.+/.test(path) && !path.includes('..');
  }
  if (GOOGLE_MAPS_DEDICATED_HOSTS.has(host)) {
    return true;
  }
  if (GOOGLE_MAIN_HOSTS.has(host)) {
    return path === '/maps' || path.startsWith('/maps/');
  }
  return false;
}

/**
 * Returns a validated HTTPS Google Maps directions URL, or '' if invalid.
 */
export function sanitizeGoogleMapsDirectionsUrl(raw: string | null | undefined): string {
  if (!isGoogleMapsDirectionsUrl(raw)) return '';
  return String(raw).trim();
}

/**
 * Validates that a URL is a valid Cal.id booking page URL on cal.id / www.cal.id.
 */
export function isValidCalIdBookingUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const cleanedPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      (host === 'cal.id' || host === 'www.cal.id') &&
      Boolean(cleanedPath) &&
      /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(cleanedPath)
    );
  } catch {
    return false;
  }
}

/**
 * Validates a physical venue address string (non-empty plain address, not a URL).
 */
export function isValidPhysicalMeetingVenue(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 10 || trimmed.length > 300) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  return /[a-zA-Z0-9]{3,}/.test(trimmed);
}

export interface PhysicalMeetingConfig {
  valid: boolean;
  errors: string[];
  eventName: string;
  durationMinutes: number;
  formatLabel: typeof PHYSICAL_MEETING_FORMAT_LABEL;
  timezone: typeof PHYSICAL_MEETING_TIMEZONE;
  contactPhone: string;
  calIdUrl: string;
  venueAddress: string;
  mapsDirectionsUrl: string;
  venueOrMode: string;
}

/**
 * Resolves physical meeting configuration from environment variables with strict
 * fail-closed validation:
 * - When an env var is `undefined`, the proprietor-approved default is used.
 * - When an env var is explicitly set (including empty string `""` or invalid value),
 *   it MUST pass validation or `valid` becomes `false` (preventing misleading
 *   outbound WhatsApp / Telegram notifications).
 */
export function resolvePhysicalMeetingConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: { calIdUrl?: string } = {}
): PhysicalMeetingConfig {
  const errors: string[] = [];

  // Cal.id booking URL (separate from directions URL)
  const rawCalUrl =
    overrides.calIdUrl !== undefined ? overrides.calIdUrl : env.FUNNEL_CAL_ID_URL;
  let calIdUrl = '';
  if (rawCalUrl === undefined) {
    calIdUrl = DEFAULT_CAL_ID_URL;
  } else if (isValidCalIdBookingUrl(rawCalUrl)) {
    const parsed = new URL(rawCalUrl.trim());
    const cleanedPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    calIdUrl = `https://cal.id/${cleanedPath}`;
  } else {
    errors.push('INVALID_CAL_ID_URL: FUNNEL_CAL_ID_URL must be a valid https://cal.id/<path> URL.');
  }

  // Physical venue address
  const rawVenue = env.FUNNEL_PHYSICAL_MEETING_VENUE;
  let venueAddress = '';
  if (rawVenue === undefined) {
    venueAddress = DEFAULT_PHYSICAL_MEETING_VENUE;
  } else if (isValidPhysicalMeetingVenue(rawVenue)) {
    venueAddress = rawVenue.trim();
  } else {
    errors.push(
      'INVALID_PHYSICAL_VENUE: FUNNEL_PHYSICAL_MEETING_VENUE must be a non-empty street address (10-300 chars).'
    );
  }

  // Google Maps directions URL (never substitute Cal.id booking page or video link)
  const rawMaps = env.FUNNEL_PHYSICAL_MEETING_MAPS_URL;
  let mapsDirectionsUrl = '';
  if (rawMaps === undefined) {
    mapsDirectionsUrl = DEFAULT_PHYSICAL_MEETING_MAPS_URL;
  } else if (isGoogleMapsDirectionsUrl(rawMaps)) {
    mapsDirectionsUrl = rawMaps.trim();
  } else {
    errors.push(
      'INVALID_PHYSICAL_MAPS_URL: FUNNEL_PHYSICAL_MEETING_MAPS_URL must be a valid HTTPS Google Maps directions URL.'
    );
  }

  const valid = errors.length === 0;
  const venueOrMode =
    valid && venueAddress ? `${PHYSICAL_MEETING_FORMAT_LABEL} — ${venueAddress}` : '';

  return {
    valid,
    errors,
    eventName: PHYSICAL_MEETING_EVENT_NAME,
    durationMinutes: PHYSICAL_MEETING_DURATION_MINUTES,
    formatLabel: PHYSICAL_MEETING_FORMAT_LABEL,
    timezone: PHYSICAL_MEETING_TIMEZONE,
    contactPhone: PHYSICAL_MEETING_CONTACT_PHONE,
    calIdUrl,
    venueAddress,
    mapsDirectionsUrl,
    venueOrMode,
  };
}

/**
 * Returns the canonical event name for physical Cal.id meetings, replacing
 * obsolete online labels while preserving specific non-generic titles.
 */
export function resolvePhysicalEventDisplayName(rawTitle: string | null | undefined): string {
  const trimmed = (rawTitle || '').trim();
  if (
    !trimmed ||
    /^(?:personal\s+1-on-1\s+call|1-on-1\s+call|one-to-one\s+call|bizopp-meeting|bopp-meeting)$/i.test(
      trimmed
    )
  ) {
    return PHYSICAL_MEETING_EVENT_NAME;
  }
  return trimmed.slice(0, 200);
}
