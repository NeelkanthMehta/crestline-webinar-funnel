export const WHATSAPP_CONSENT_VERSION = 'v3-2026-12';
export const WHATSAPP_CONSENT_SOURCE = 'web_lead_form';
export const WHATSAPP_CONSENT_TEXT =
  'Yes, send me WhatsApp messages with webinar-related information, my booking confirmation, session reminders (morning reminders ahead of the session and a final 60-minute reminder), and up to 3 follow-up messages if I have not booked yet. I understand I can reply STOP anytime to opt out.';

export const INDIAN_MOBILE_VALIDATION_ERROR =
  'Registration currently supports valid Indian mobile numbers only (10 digits starting with 6-9, with optional +91, 91, or leading 0).';

export interface IndianMobileValidationResult {
  valid: boolean;
  phoneKey: string;
  canonicalDigits: string;
  e164: string;
  error?: string;
}

/**
 * Mirrors server/db.ts validateAndNormalizeIndianMobile() for consistent
 * client-side validation of Indian mobile numbers.
 */
export function validateAndNormalizeIndianMobile(raw: string): IndianMobileValidationResult {
  const invalid = (): IndianMobileValidationResult => ({
    valid: false,
    phoneKey: '',
    canonicalDigits: '',
    e164: '',
    error: INDIAN_MOBILE_VALIDATION_ERROR,
  });

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return invalid();
  const hasParenPlus91 = /^\(\+91\)/.test(trimmed);
  const candidate = hasParenPlus91 ? `+91${trimmed.slice(5)}` : trimmed;
  if (!/^\+?[\d\s().-]+$/.test(candidate)) return invalid();

  const hasPlus = candidate.startsWith('+');
  const digits = candidate.replace(/\D/g, '');
  if (!digits) return invalid();

  let national = '';
  if (hasPlus) {
    if (digits.length === 12 && digits.startsWith('91')) {
      national = digits.slice(2);
    } else {
      return invalid();
    }
  } else if (digits.length === 10) {
    national = digits;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    national = digits.slice(1);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    national = digits.slice(2);
  } else if (digits.length === 13 && digits.startsWith('091')) {
    national = digits.slice(3);
  } else if (digits.length === 14 && digits.startsWith('0091')) {
    national = digits.slice(4);
  } else {
    return invalid();
  }

  if (!/^[6-9]\d{9}$/.test(national)) {
    return invalid();
  }

  const canonicalDigits = `91${national}`;
  return {
    valid: true,
    phoneKey: national,
    canonicalDigits,
    e164: `+${canonicalDigits}`,
  };
}

export interface PublicFunnelConfig {
  VIDEO_URL: string;
  CAL_ID_URL: string;
  PHYSICAL_MEETING_EVENT_NAME: string;
  PHYSICAL_MEETING_DURATION_MINUTES: number;
  PHYSICAL_MEETING_FORMAT: string;
  PHYSICAL_MEETING_TIMEZONE: string;
  PHYSICAL_MEETING_CONTACT_PHONE: string;
  PHYSICAL_MEETING_VENUE: string;
  PHYSICAL_MEETING_MAPS_URL: string;
  PHYSICAL_MEETING_CONFIG_VALID: boolean;
  WEBINAR_GG_URL: string;
  WEBINAR_GG_SERIES_ID: string;
  WEBINAR_GG_SLOT_1_ID: string;
  WEBINAR_GG_SLOT_1_LABEL: string;
  WEBINAR_GG_SLOT_2_ID: string;
  WEBINAR_GG_SLOT_2_LABEL: string;
  CAL_EMBED_MODE: 'inline' | 'new_tab';
  WHATSAPP_NUMBER: string;
  PREFILLED_MESSAGE: string;
  UNLOCK_AT_PERCENT: number;
}

export interface WebinarOptionItem {
  webinarId: string;
  dateTime: string | null;
  timezone: string;
  url: string | null;
  label?: string;
  slot?: 'slot_1' | 'slot_2';
}

export interface UpcomingWebinarItem {
  id: string;
  webinarId: string;
  title: string;
  label: string;
  dateTime: string;
  startUtc: string;
  startIst: string;
  timezone: string;
  url: string;
  status?: string;
}

export const DEFAULT_FUNNEL_CONFIG: PublicFunnelConfig = {
  VIDEO_URL: 'https://youtu.be/0GB0EbShhc8?si=8kwzCzMvgnyk0vLz',
  CAL_ID_URL: 'https://cal.id/rajivmehta/bopp-meeting',
  PHYSICAL_MEETING_EVENT_NAME: 'Business Opportunity Briefing',
  PHYSICAL_MEETING_DURATION_MINUTES: 45,
  PHYSICAL_MEETING_FORMAT: 'In-person',
  PHYSICAL_MEETING_TIMEZONE: 'Asia/Kolkata',
  PHYSICAL_MEETING_CONTACT_PHONE: '+91 98190 84927',
  PHYSICAL_MEETING_VENUE: 'Unit 103, Ackruti Star, MIDC Central Road, Andheri East, Mumbai 400093',
  PHYSICAL_MEETING_MAPS_URL: 'https://maps.app.goo.gl/b7kVRnkPn9yf2oWq5',
  PHYSICAL_MEETING_CONFIG_VALID: true,
  WEBINAR_GG_URL: 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto',
  WEBINAR_GG_SERIES_ID: '',
  WEBINAR_GG_SLOT_1_ID: '',
  WEBINAR_GG_SLOT_1_LABEL: 'Today at 7:00 PM IST',
  WEBINAR_GG_SLOT_2_ID: '',
  WEBINAR_GG_SLOT_2_LABEL: 'Tomorrow at 11:00 AM IST',
  CAL_EMBED_MODE: 'inline',
  WHATSAPP_NUMBER: '919876543210',
  PREFILLED_MESSAGE: 'Hi! I want to register for the free live training webinar.',
  UNLOCK_AT_PERCENT: 90,
};

export function extractCalIdParams(calIdUrl: string): {
  origin: string;
  calLink: string;
  publicUrl: string;
} {
  const fallback = {
    origin: 'https://cal.id',
    calLink: 'rajivmehta/bopp-meeting',
    publicUrl: 'https://cal.id/rajivmehta/bopp-meeting',
  };
  try {
    const parsed = new URL(calIdUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host !== 'cal.id' && host !== 'www.cal.id') return fallback;
    const cleanedPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    if (!cleanedPath || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(cleanedPath)) {
      return fallback;
    }
    return {
      origin: 'https://cal.id',
      calLink: cleanedPath,
      publicUrl: `https://cal.id/${cleanedPath}`,
    };
  } catch {
    const cleaned = calIdUrl.trim().replace(/^\/+|\/+$/g, '');
    if (!cleaned || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(cleaned)) {
      return fallback;
    }
    return {
      origin: 'https://cal.id',
      calLink: cleaned,
      publicUrl: `https://cal.id/${cleaned}`,
    };
  }
}

export function isSafeGoogleMapsUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname || '/';
    if (host === 'maps.app.goo.gl') return path.length > 1 && !path.includes('..');
    if (host === 'goo.gl') return /^\/maps\/.+/.test(path) && !path.includes('..');
    if (host === 'maps.google.com' || host === 'maps.google.co.in') return true;
    if (['google.com', 'www.google.com', 'google.co.in', 'www.google.co.in'].includes(host)) {
      return path === '/maps' || path.startsWith('/maps/');
    }
    return false;
  } catch {
    return false;
  }
}

export const CAL_ID_BOOKING_REF_RE = /^cwf1_[0-9a-f]{32}$/;

export function isValidCalIdBookingRef(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && CAL_ID_BOOKING_REF_RE.test(raw.trim());
}

export function buildCalIdBookingUrl(
  baseUrl: string,
  params: {
    name?: string;
    email?: string;
    phone?: string;
    notes?: string;
    bookingRef?: string;
  }
): string {
  const { publicUrl } = extractCalIdParams(baseUrl);
  const qs = new URLSearchParams();
  if (params.name?.trim()) qs.set('name', params.name.trim());
  if (params.email?.trim()) qs.set('email', params.email.trim());
  if (params.phone?.trim()) {
    const checked = validateAndNormalizeIndianMobile(params.phone);
    if (checked.valid) {
      qs.set('phone', checked.e164);
    }
  }
  if (params.notes?.trim()) qs.set('notes', params.notes.trim());
  if (params.bookingRef && isValidCalIdBookingRef(params.bookingRef)) {
    qs.set('cwf_booking_ref', params.bookingRef.trim());
  }
  const queryStr = qs.toString();
  return queryStr ? `${publicUrl}?${queryStr}` : publicUrl;
}

export function getYouTubeVideoId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    let videoId: string | null = null;

    if (hostname === 'youtu.be') {
      videoId = url.pathname.split('/').filter(Boolean)[0] || null;
    } else if (
      ['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(hostname)
    ) {
      if (url.pathname === '/watch') {
        videoId = url.searchParams.get('v');
      } else {
        videoId = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1] || null;
      }
    }

    return videoId && /^[\w-]{11}$/.test(videoId) ? videoId : null;
  } catch {
    return null;
  }
}

export interface UrlContext {
  phone: string;
  email: string;
  referral_phone: string;
  ref: string;
  sponsor_id: string | null;
  rawRef: string;
  mode: string;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
}

const INVALID_REF_TOKENS = new Set(['DIRECT', 'NULL', 'UNDEFINED', 'NONE', 'NAN']);
const URL_CONTEXT_STORAGE_KEY = 'rajivs_forever_funnel_url_ctx';

export function isValidTwelveDigitId(value: string): boolean {
  return /^\d{12}$/.test(value.trim());
}

function unwrapSponsorTag(raw: string): string {
  const bracketMatch = raw.match(/\[Ref:\s*([A-Za-z0-9_-]{2,20})\s*\]/i);
  if (bracketMatch?.[1]) return bracketMatch[1];
  const prefixMatch = raw.match(/^Ref:\s*([A-Za-z0-9_-]{2,20})$/i);
  if (prefixMatch?.[1]) return prefixMatch[1];
  return raw;
}

export function normalizeTwelveDigitRef(raw: string | null): string {
  if (!raw) return 'DIRECT';
  const trimmed = unwrapSponsorTag(raw.trim()).trim().toUpperCase();
  if (!trimmed || INVALID_REF_TOKENS.has(trimmed)) return 'DIRECT';
  if (/^\d{12}$/.test(trimmed)) return trimmed;
  if (/^[A-Z0-9_-]{2,20}$/.test(trimmed)) return trimmed;
  return 'DIRECT';
}

export function sanitizeDigitsOnly(raw: string, maxLen = 12): string {
  return raw.replace(/\D/g, '').slice(0, maxLen);
}

export function readUrlContext(search: string): UrlContext {
  const params = new URLSearchParams(search);
  const directSponsorParam = (
    params.get('sponsor') ||
    params.get('sponsor_id') ||
    params.get('ref') ||
    params.get('ref_id') ||
    ''
  ).trim();
  const textParam = (params.get('text') || '').trim();
  const textRefMatch = textParam.match(/\[Ref:\s*([A-Za-z0-9_-]{2,20})\s*\]/i);

  let rawSponsor = directSponsorParam;
  let normalizedRef = normalizeTwelveDigitRef(rawSponsor);
  if (normalizedRef === 'DIRECT' && textRefMatch?.[1]) {
    rawSponsor = textRefMatch[1];
    normalizedRef = normalizeTwelveDigitRef(rawSponsor);
  }

  const phoneParam = (params.get('phone') || '').trim();
  const referralPhoneParam = (params.get('referral_phone') || '').trim();
  return {
    phone: phoneParam,
    email: (params.get('email') || '').trim(),
    referral_phone: referralPhoneParam,
    rawRef: rawSponsor,
    ref: normalizedRef,
    sponsor_id: normalizedRef !== 'DIRECT' ? normalizedRef : null,
    mode: (params.get('mode') || '').trim().toLowerCase(),
    utm_source: (params.get('utm_source') || '').trim() || 'direct',
    utm_campaign: (params.get('utm_campaign') || '').trim() || 'unassigned',
    utm_content: (params.get('utm_content') || '').trim() || 'default',
  };
}

let cachedUrlContext: Omit<UrlContext, 'mode'> | null = null;

function readStoredUrlContext(): Omit<UrlContext, 'mode'> | null {
  if (cachedUrlContext) return cachedUrlContext;
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(URL_CONTEXT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Partial<UrlContext>;
    const ref = normalizeTwelveDigitRef(typeof rec.ref === 'string' ? rec.ref : null);
    const restored: Omit<UrlContext, 'mode'> = {
      phone: typeof rec.phone === 'string' ? rec.phone : '',
      email: typeof rec.email === 'string' ? rec.email : '',
      referral_phone: typeof rec.referral_phone === 'string' ? rec.referral_phone : '',
      rawRef: typeof rec.rawRef === 'string' ? rec.rawRef : '',
      ref,
      sponsor_id: ref !== 'DIRECT' ? ref : null,
      utm_source: typeof rec.utm_source === 'string' && rec.utm_source ? rec.utm_source : 'direct',
      utm_campaign:
        typeof rec.utm_campaign === 'string' && rec.utm_campaign ? rec.utm_campaign : 'unassigned',
      utm_content:
        typeof rec.utm_content === 'string' && rec.utm_content ? rec.utm_content : 'default',
    };
    cachedUrlContext = restored;
    return restored;
  } catch {
    return null;
  }
}

export function resolvePersistedUrlContext(search: string): UrlContext {
  const current = readUrlContext(search);
  const stored = readStoredUrlContext();
  const hasSponsor = current.ref !== 'DIRECT';

  const merged: UrlContext = {
    phone: current.phone || stored?.phone || '',
    email: current.email || stored?.email || '',
    referral_phone: current.referral_phone || stored?.referral_phone || '',
    rawRef: hasSponsor ? current.rawRef : stored?.rawRef || current.rawRef,
    ref: hasSponsor ? current.ref : stored?.ref || 'DIRECT',
    sponsor_id: hasSponsor ? current.sponsor_id : stored?.sponsor_id || null,
    mode: current.mode,
    utm_source:
      current.utm_source !== 'direct' ? current.utm_source : stored?.utm_source || 'direct',
    utm_campaign:
      current.utm_campaign !== 'unassigned'
        ? current.utm_campaign
        : stored?.utm_campaign || 'unassigned',
    utm_content:
      current.utm_content !== 'default' ? current.utm_content : stored?.utm_content || 'default',
  };

  const toPersist: Omit<UrlContext, 'mode'> = {
    phone: merged.phone,
    email: merged.email,
    referral_phone: merged.referral_phone,
    rawRef: merged.rawRef,
    ref: merged.ref,
    sponsor_id: merged.sponsor_id,
    utm_source: merged.utm_source,
    utm_campaign: merged.utm_campaign,
    utm_content: merged.utm_content,
  };
  cachedUrlContext = toPersist;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(URL_CONTEXT_STORAGE_KEY, JSON.stringify(toPersist));
    } catch {
      // sessionStorage unavailable in restricted WebViews
    }
  }

  return merged;
}

let cachedSessionId: string | null = null;

export function getOrCreateSessionId(): string {
  if (cachedSessionId) return cachedSessionId;
  try {
    const existing =
      window.sessionStorage.getItem('rajivs_forever_funnel_sid') ||
      window.sessionStorage.getItem('crestline_funnel_sid');
    if (existing && existing.length >= 8) {
      cachedSessionId = existing;
      window.sessionStorage.setItem('rajivs_forever_funnel_sid', existing);
      return existing;
    }
  } catch {
    // sessionStorage unavailable in restricted WebViews
  }
  let randomPart: string;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    randomPart = crypto.randomUUID().replace(/-/g, '');
  } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    randomPart = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    randomPart = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
  const sid = `fs_${randomPart}`;
  cachedSessionId = sid;
  try {
    window.sessionStorage.setItem('rajivs_forever_funnel_sid', sid);
  } catch {
    // ignore storage errors
  }
  return sid;
}

export async function fetchPublicConfig(): Promise<PublicFunnelConfig> {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return DEFAULT_FUNNEL_CONFIG;
    const data = (await res.json()) as Partial<PublicFunnelConfig>;
    return {
      VIDEO_URL: data.VIDEO_URL || DEFAULT_FUNNEL_CONFIG.VIDEO_URL,
      CAL_ID_URL:
        typeof data.CAL_ID_URL === 'string'
          ? data.CAL_ID_URL
          : DEFAULT_FUNNEL_CONFIG.CAL_ID_URL,
      PHYSICAL_MEETING_EVENT_NAME:
        typeof data.PHYSICAL_MEETING_EVENT_NAME === 'string' && data.PHYSICAL_MEETING_EVENT_NAME
          ? data.PHYSICAL_MEETING_EVENT_NAME
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_EVENT_NAME,
      PHYSICAL_MEETING_DURATION_MINUTES:
        typeof data.PHYSICAL_MEETING_DURATION_MINUTES === 'number' &&
        Number.isFinite(data.PHYSICAL_MEETING_DURATION_MINUTES)
          ? data.PHYSICAL_MEETING_DURATION_MINUTES
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_DURATION_MINUTES,
      PHYSICAL_MEETING_FORMAT:
        typeof data.PHYSICAL_MEETING_FORMAT === 'string' && data.PHYSICAL_MEETING_FORMAT
          ? data.PHYSICAL_MEETING_FORMAT
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_FORMAT,
      PHYSICAL_MEETING_TIMEZONE:
        typeof data.PHYSICAL_MEETING_TIMEZONE === 'string' && data.PHYSICAL_MEETING_TIMEZONE
          ? data.PHYSICAL_MEETING_TIMEZONE
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_TIMEZONE,
      PHYSICAL_MEETING_CONTACT_PHONE:
        typeof data.PHYSICAL_MEETING_CONTACT_PHONE === 'string' &&
        data.PHYSICAL_MEETING_CONTACT_PHONE
          ? data.PHYSICAL_MEETING_CONTACT_PHONE
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_CONTACT_PHONE,
      PHYSICAL_MEETING_VENUE:
        typeof data.PHYSICAL_MEETING_VENUE === 'string'
          ? data.PHYSICAL_MEETING_VENUE
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_VENUE,
      PHYSICAL_MEETING_MAPS_URL:
        typeof data.PHYSICAL_MEETING_MAPS_URL === 'string'
          ? data.PHYSICAL_MEETING_MAPS_URL
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_MAPS_URL,
      PHYSICAL_MEETING_CONFIG_VALID:
        typeof data.PHYSICAL_MEETING_CONFIG_VALID === 'boolean'
          ? data.PHYSICAL_MEETING_CONFIG_VALID
          : DEFAULT_FUNNEL_CONFIG.PHYSICAL_MEETING_CONFIG_VALID,
      WEBINAR_GG_URL: data.WEBINAR_GG_URL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL,
      WEBINAR_GG_SERIES_ID:
        typeof data.WEBINAR_GG_SERIES_ID === 'string'
          ? data.WEBINAR_GG_SERIES_ID
          : DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SERIES_ID,
      WEBINAR_GG_SLOT_1_ID:
        typeof data.WEBINAR_GG_SLOT_1_ID === 'string'
          ? data.WEBINAR_GG_SLOT_1_ID
          : DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_ID,
      WEBINAR_GG_SLOT_1_LABEL:
        data.WEBINAR_GG_SLOT_1_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL,
      WEBINAR_GG_SLOT_2_ID:
        typeof data.WEBINAR_GG_SLOT_2_ID === 'string'
          ? data.WEBINAR_GG_SLOT_2_ID
          : DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_ID,
      WEBINAR_GG_SLOT_2_LABEL:
        data.WEBINAR_GG_SLOT_2_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL,
      CAL_EMBED_MODE:
        data.CAL_EMBED_MODE === 'new_tab' || data.CAL_EMBED_MODE === 'inline'
          ? data.CAL_EMBED_MODE
          : DEFAULT_FUNNEL_CONFIG.CAL_EMBED_MODE,
      WHATSAPP_NUMBER: data.WHATSAPP_NUMBER || DEFAULT_FUNNEL_CONFIG.WHATSAPP_NUMBER,
      PREFILLED_MESSAGE: data.PREFILLED_MESSAGE || DEFAULT_FUNNEL_CONFIG.PREFILLED_MESSAGE,
      UNLOCK_AT_PERCENT:
        typeof data.UNLOCK_AT_PERCENT === 'number'
          ? data.UNLOCK_AT_PERCENT
          : DEFAULT_FUNNEL_CONFIG.UNLOCK_AT_PERCENT,
    };
  } catch {
    return DEFAULT_FUNNEL_CONFIG;
  }
}

export function sendTelemetryEvent(payload: {
  session_id: string;
  event_type:
    | 'lpv'
    | 'form_submit'
    | 'video_start'
    | 'milestone_10'
    | 'milestone_25'
    | 'milestone_50'
    | 'milestone_75'
    | 'milestone_90'
    | 'milestone_100'
    | 'cta_unlock'
    | 'booking_click';
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  ref: string;
  lead_id?: number;
  video_duration_sec?: number;
  time_to_unlock_sec?: number;
}): void {
  try {
    void fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        user_agent: navigator.userAgent,
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never disrupt funnel UX
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

export function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: amount >= 1000 ? 0 : 2,
  }).format(amount);
}

export function formatPct(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val.toFixed(1)}%`;
}

// --- Shared Analytics API Types ---

export interface RetentionPoint {
  milestone: string;
  count: number;
  retention_rate: number | null;
  dropoff_pct: number | null;
}

export interface AslBreakdown {
  age_brackets: Array<{ bracket: string; leads: number; bookings: number; booking_rate: number | null }>;
  city_tiers: Array<{ tier: string; leads: number; bookings: number; booking_rate: number | null }>;
  genders: Array<{ gender: string; leads: number; bookings: number; booking_rate: number | null }>;
  top_cities: Array<{ city: string; tier: string; leads: number; bookings: number }>;
}

export interface CampaignRowMetrics {
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  spend_inr: number;
  counts: {
    lpv: number;
    form_submits: number;
    video_starts: number;
    cta_unlocks: number;
    booking_clicks: number;
    bookings: number;
    attended: number;
    closed: number;
  };
  efficiency_inr: {
    cpl: number | null;
    cpu: number | null;
    cpbw: number | null;
    cpa: number | null;
  };
  conversion_rates: {
    form_submit_rate: number | null;
    video_start_rate: number | null;
    threshold_unlock_rate: number | null;
    booking_conversion_rate: number | null;
    e2e_conversion_rate: number | null;
    show_up_rate: number | null;
  };
  retention_curve: RetentionPoint[];
  watch_integrity: {
    median_time_to_unlock_sec: number | null;
    median_video_duration_sec: number | null;
    flagged_scrubbers: number;
    scrubber_rate: number | null;
  };
  asl_breakdown: AslBreakdown;
}

export interface AnalyticsResponse {
  generated_at: string;
  summary: {
    total_spend_inr: number;
    counts: CampaignRowMetrics['counts'];
    efficiency_inr: CampaignRowMetrics['efficiency_inr'];
    conversion_rates: CampaignRowMetrics['conversion_rates'];
    retention_curve: RetentionPoint[];
    watch_integrity: CampaignRowMetrics['watch_integrity'];
  };
  campaigns: CampaignRowMetrics[];
  daily_spend: Array<{
    spend_date: string;
    utm_source: string;
    utm_campaign: string;
    amount_inr: number;
  }>;
  daily_spend_trend: Array<{
    spend_date: string;
    daily_inr: number;
    cumulative_inr: number;
  }>;
  asl_breakdown: AslBreakdown;
  browser_split: {
    groups: Array<{
      group: string;
      label: string;
      lpv: number;
      form_submits: number;
      cta_unlocks: number;
      bookings: number;
      form_submit_rate: number | null;
      e2e_conversion_rate: number | null;
    }>;
    environments: Array<{
      browser_env: string;
      browser_group: string;
      lpv: number;
      form_submits: number;
      cta_unlocks: number;
      bookings: number;
      form_submit_rate: number | null;
      e2e_conversion_rate: number | null;
    }>;
  };
  downline_outcomes: Array<{
    id: number;
    slot_number: number;
    sponsor_code: string;
    member_id: string;
    member_name: string;
    whatsapp_phone: string;
    city: string;
    active: boolean;
    leads_assigned_count: number;
    sponsor_locked_leads: number;
    assigned_leads: number;
    bookings: number;
    attended: number;
    attendance_rate: number | null;
    closed_count: number;
    close_rate: number | null;
    campaign_breakdown: Array<{
      utm_campaign: string;
      leads: number;
      bookings: number;
      attended: number;
      closed: number;
      attendance_rate: number | null;
    }>;
  }>;
  filter_options: {
    utm_sources: string[];
    utm_campaigns: string[];
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Runtime contract guard for GET /api/admin/analytics responses so missing or
 * incomplete analytics payloads never crash the Admin Dashboard (or hide
 * unrelated tabs such as Booking Reconciliation) and are never silently coerced
 * into fake zero values.
 */
export function isValidAnalyticsResponse(raw: unknown): raw is AnalyticsResponse {
  if (!isPlainRecord(raw)) return false;
  const summary = raw.summary;
  if (!isPlainRecord(summary)) return false;
  if (
    !isPlainRecord(summary.counts) ||
    !isPlainRecord(summary.efficiency_inr) ||
    !isPlainRecord(summary.conversion_rates) ||
    !isPlainRecord(summary.watch_integrity) ||
    !Array.isArray(summary.retention_curve)
  ) {
    return false;
  }
  const asl = raw.asl_breakdown;
  if (
    !isPlainRecord(asl) ||
    !Array.isArray(asl.age_brackets) ||
    !Array.isArray(asl.city_tiers) ||
    !Array.isArray(asl.genders) ||
    !Array.isArray(asl.top_cities)
  ) {
    return false;
  }
  const browsers = raw.browser_split;
  if (
    !isPlainRecord(browsers) ||
    !Array.isArray(browsers.groups) ||
    !Array.isArray(browsers.environments)
  ) {
    return false;
  }
  const filterOptions = raw.filter_options;
  if (
    !isPlainRecord(filterOptions) ||
    !Array.isArray(filterOptions.utm_sources) ||
    !Array.isArray(filterOptions.utm_campaigns)
  ) {
    return false;
  }
  return (
    Array.isArray(raw.campaigns) &&
    Array.isArray(raw.daily_spend) &&
    Array.isArray(raw.daily_spend_trend) &&
    Array.isArray(raw.downline_outcomes)
  );
}
