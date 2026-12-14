export interface PublicFunnelConfig {
  VIDEO_URL: string;
  CAL_COM_URL: string;
  CAL_ID_URL: string;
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
  CAL_COM_URL: 'https://cal.com/bopp-meeting',
  CAL_ID_URL: 'https://cal.id/rajivmehta/bizopp-meeting',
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
    calLink: 'rajivmehta/bizopp-meeting',
    publicUrl: 'https://cal.id/rajivmehta/bizopp-meeting',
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

export function isValidTwelveDigitId(value: string): boolean {
  return /^\d{12}$/.test(value.trim());
}

export function normalizeTwelveDigitRef(raw: string | null): string {
  if (!raw) return 'DIRECT';
  const trimmed = raw.trim().toUpperCase();
  if (/^\d{12}$/.test(trimmed)) return trimmed;
  if (/^DL\d{2}$/.test(trimmed) || /^[A-Z]{2,6}\d{1,6}$/.test(trimmed)) return trimmed;
  return 'DIRECT';
}

export function sanitizeDigitsOnly(raw: string, maxLen = 12): string {
  return raw.replace(/\D/g, '').slice(0, maxLen);
}

export function readUrlContext(search: string): UrlContext {
  const params = new URLSearchParams(search);
  const rawSponsor = (params.get('sponsor') || params.get('ref') || '').trim();
  const normalizedRef = normalizeTwelveDigitRef(rawSponsor);
  const phoneParam = (params.get('phone') || '').trim();
  const referralPhoneParam = (params.get('referral_phone') || phoneParam).trim();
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
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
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
      CAL_COM_URL: data.CAL_COM_URL || DEFAULT_FUNNEL_CONFIG.CAL_COM_URL,
      CAL_ID_URL: data.CAL_ID_URL || DEFAULT_FUNNEL_CONFIG.CAL_ID_URL,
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
