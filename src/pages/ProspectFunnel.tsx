import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, CalendarPlus, Check, Clock, ExternalLink, Loader2, MapPin, Phone, Volume2 } from 'lucide-react';
import CalIdBooking from '../components/CalIdBooking';
import YouTubePlayer, { type YouTubePlayerHandle } from '../components/YouTubePlayer';
import {
  WHATSAPP_CONSENT_SOURCE,
  WHATSAPP_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION,
  buildCalIdBookingUrl,
  extractCalIdParams,
  getYouTubeVideoId,
  getOrCreateSessionId,
  isSafeGoogleMapsUrl,
  type PublicFunnelConfig,
  sendTelemetryEvent,
  validateAndNormalizeIndianMobile,
  type WebinarOptionItem,
  type UrlContext,
} from '../lib/funnel';

interface ProspectFunnelProps {
  config: PublicFunnelConfig;
  urlContext: UrlContext;
}

interface SubmittedLead {
  leadId?: number;
  bookingAuthToken?: string;
  name: string;
  age: number;
  sex: string;
  location: string;
  phone: string;
  email: string;
  ref: string;
}

interface CalBookingIntentState {
  leadId: number;
  bookingRef: string;
  expiresAt: string;
  calIdLink: string;
  calIdUrl: string;
}

interface LeadContact {
  name: string;
  email: string;
}

interface WebinarConfirmation {
  webinarTitle: string;
  slotLabel: string;
  email: string;
  joinUrl: string | null;
  dateTime?: string | null;
  inviteAccepted: boolean;
}

const LEAD_CONTACT_STORAGE_KEY = 'rajivs_forever_funnel_lead_contact';

function readPersistedLeadContact(): LeadContact {
  const emptyContact = { name: '', email: '' };
  if (typeof window === 'undefined') return emptyContact;

  try {
    const stored = window.sessionStorage.getItem(LEAD_CONTACT_STORAGE_KEY);
    if (!stored) return emptyContact;

    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== 'object' || parsed === null) return emptyContact;

    const contact = parsed as Partial<LeadContact>;
    return {
      name: typeof contact.name === 'string' ? contact.name : '',
      email: typeof contact.email === 'string' ? contact.email : '',
    };
  } catch {
    return emptyContact;
  }
}

function persistLeadContact(contact: LeadContact): void {
  if (typeof window === 'undefined') return;

  try {
    window.sessionStorage.setItem(LEAD_CONTACT_STORAGE_KEY, JSON.stringify(contact));
  } catch {
    // Continue if sessionStorage is unavailable in a restricted browser context.
  }
}

function formatIstWebinarDate(dateTimeIso: string): string {
  const parsed = new Date(dateTimeIso);
  if (Number.isNaN(parsed.getTime())) return dateTimeIso;
  const formatted = parsed.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  return `${formatted} IST`;
}

function formatGoogleCalendarUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

function inferWebinarStartDate(slotLabel: string): Date {
  const now = new Date();
  const isTomorrow = /\btomorrow\b/i.test(slotLabel);
  const isIst = /\bist\b/i.test(slotLabel);
  const timeMatch = slotLabel.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);

  if (timeMatch) {
    let hour = parseInt(timeMatch[1], 10) % 12;
    const minute = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
    if (timeMatch[3].toLowerCase() === 'pm') hour += 12;

    if (isIst) {
      // Compute target date in IST (UTC+05:30) and convert back to UTC epoch
      const istOffsetMs = 330 * 60 * 1000;
      const istNow = new Date(now.getTime() + istOffsetMs);
      const targetUtcMs =
        Date.UTC(
          istNow.getUTCFullYear(),
          istNow.getUTCMonth(),
          istNow.getUTCDate() + (isTomorrow ? 1 : 0),
          hour,
          minute,
          0
        ) - istOffsetMs;
      return new Date(targetUtcMs);
    }

    const localTarget = new Date(now);
    if (isTomorrow) localTarget.setDate(localTarget.getDate() + 1);
    localTarget.setHours(hour, minute, 0, 0);
    return localTarget;
  }

  const fallback = new Date(now.getTime() + (isTomorrow ? 24 : 1) * 60 * 60 * 1000);
  fallback.setMinutes(0, 0, 0);
  return fallback;
}

function openGoogleCalendar(
  slotLabel: string,
  joinUrl: string | null,
  attendeeName: string,
  dateTimeIso?: string | null
): void {
  const parsedIso = dateTimeIso ? new Date(dateTimeIso) : null;
  const start =
    parsedIso && !Number.isNaN(parsedIso.getTime()) ? parsedIso : inferWebinarStartDate(slotLabel);
  const end = new Date(start.getTime() + 45 * 60 * 1000);
  const details = [
    `Reserved seat for ${attendeeName}`,
    `Session: ${slotLabel}`,
    joinUrl ? `Join link: ${joinUrl}` : '',
  ].filter(Boolean).join('\n');

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `Live Training Webinar (${slotLabel})`,
    dates: `${formatGoogleCalendarUtc(start)}/${formatGoogleCalendarUtc(end)}`,
    details,
  });
  if (joinUrl) params.set('location', joinUrl);

  window.open(`https://calendar.google.com/calendar/render?${params.toString()}`, '_blank', 'noopener,noreferrer');
}

const WATCH_MILESTONES: Array<{
  pct: number;
  event:
    | 'milestone_10'
    | 'milestone_25'
    | 'milestone_50'
    | 'milestone_75'
    | 'milestone_90'
    | 'milestone_100';
}> = [
  { pct: 10, event: 'milestone_10' },
  { pct: 25, event: 'milestone_25' },
  { pct: 50, event: 'milestone_50' },
  { pct: 75, event: 'milestone_75' },
  { pct: 90, event: 'milestone_90' },
  { pct: 100, event: 'milestone_100' },
];

export default function ProspectFunnel({ config, urlContext }: ProspectFunnelProps) {
  const [persistedContact] = useState(readPersistedLeadContact);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState(persistedContact.name);
  const [age, setAge] = useState('');
  const [sex, setSex] = useState('');
  const [location, setLocation] = useState('');
  const [phone, setPhone] = useState(urlContext.phone);
  const [email, setEmail] = useState(urlContext.email || persistedContact.email);
  const [whatsappOptIn, setWhatsappOptIn] = useState(false);
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [submittedLead, setSubmittedLead] = useState<SubmittedLead | null>(null);
  const [maxWatchedPct, setMaxWatchedPct] = useState(0);
  const [showUnmuteBtn, setShowUnmuteBtn] = useState(false);
  const [videoLoadError, setVideoLoadError] = useState(false);

  const [bookingOption, setBookingOption] = useState<'one_on_one' | 'webinar'>('one_on_one');
  const [calBookingIntent, setCalBookingIntent] = useState<CalBookingIntentState | null>(null);
  const [calIntentLoading, setCalIntentLoading] = useState(false);
  const [calIntentError, setCalIntentError] = useState('');
  const [calIntentRetrySeq, setCalIntentRetrySeq] = useState(0);
  const [webinarOptions, setWebinarOptions] = useState<WebinarOptionItem[]>([]);
  const [webinarOptionsLoading, setWebinarOptionsLoading] = useState(false);
  const [webinarOptionsError, setWebinarOptionsError] = useState('');
  const [selectedWebinarId, setSelectedWebinarId] = useState('');
  const [showLiveRoomEmbed, setShowLiveRoomEmbed] = useState(false);
  const [webinarSubmitting, setWebinarSubmitting] = useState(false);
  const [webinarError, setWebinarError] = useState('');
  const [webinarConfirmation, setWebinarConfirmation] = useState<WebinarConfirmation | null>(null);

  const videoPlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const step2Ref = useRef<HTMLElement | null>(null);
  const step3Ref = useRef<HTMLElement | null>(null);

  const sessionIdRef = useRef<string>(getOrCreateSessionId());
  const submitInFlightRef = useRef(false);
  const lpvSentRef = useRef(false);
  const videoStartSentRef = useRef(false);
  const videoStartEpochMsRef = useRef<number | null>(null);
  const sentMilestonesRef = useRef<Set<string>>(new Set());
  const unlockedRef = useRef(false);
  const bookingClickSentRef = useRef(false);

  const { calLink: calIdLink, publicUrl: calIdPublicUrl } = extractCalIdParams(config.CAL_ID_URL);
  const hasValidPhysicalCalConfig =
    config.PHYSICAL_MEETING_CONFIG_VALID !== false && Boolean(config.CAL_ID_URL.trim());
  const videoId = getYouTubeVideoId(config.VIDEO_URL);

  useEffect(() => {
    if (step >= 2 && !videoId) setVideoLoadError(true);
  }, [step, videoId]);

  // Sync prefilled phone & email if URL query changes
  useEffect(() => {
    if (urlContext.phone && !phone) {
      setPhone(urlContext.phone);
    }
    if (urlContext.email) {
      setEmail(urlContext.email);
    }
  }, [urlContext.phone, urlContext.email]);

  // Fetch next 2 upcoming Webinar.gg sessions when Step 3 unlocks
  const loadUpcomingWebinars = async () => {
    setWebinarOptionsLoading(true);
    setWebinarOptionsError('');
    try {
      const res = await fetch('/api/webinar/options');
      const data = (await res.json()) as {
        sessions?: WebinarOptionItem[];
        error?: string;
      };
      if (!res.ok) {
        setWebinarOptionsError(data.error || 'Could not load upcoming webinar sessions.');
        return;
      }
      const sessions = Array.isArray(data.sessions) ? data.sessions.slice(0, 2) : [];
      setWebinarOptions(sessions);
      if (sessions.length > 0) {
        setSelectedWebinarId((prev) =>
          sessions.some((s) => s.webinarId === prev) ? prev : sessions[0].webinarId
        );
      }
    } catch {
      setWebinarOptionsError('Unable to load live webinar times right now.');
    } finally {
      setWebinarOptionsLoading(false);
    }
  };

  useEffect(() => {
    if (step !== 3 || bookingOption !== 'one_on_one' || !hasValidPhysicalCalConfig || !submittedLead) {
      return;
    }
    const leadId = submittedLead.leadId;
    const bookingAuthToken = submittedLead.bookingAuthToken;
    if (!leadId || !bookingAuthToken) {
      setCalBookingIntent(null);
      setCalIntentError('Unable to verify your registration session for secure booking. Please refresh and submit Step 1 again.');
      return;
    }

    // Reuse valid in-memory intent for the exact same lead (prevents churn on tab switches).
    if (
      calBookingIntent &&
      calBookingIntent.leadId === leadId &&
      Date.parse(calBookingIntent.expiresAt) > Date.now() + 60_000
    ) {
      return;
    }

    let cancelled = false;
    const prepareIntent = async () => {
      setCalIntentLoading(true);
      setCalIntentError('');
      try {
        const res = await fetch('/api/cal-id/booking-intent', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bookingAuthToken}`,
          },
          body: JSON.stringify({
            session_id: sessionIdRef.current,
            lead_id: leadId,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          booking_ref?: string;
          expires_at?: string;
          cal_id_link?: string;
          cal_id_url?: string;
          error?: string;
        };
        if (cancelled) return;
        if (
          !res.ok ||
          !data.ok ||
          typeof data.booking_ref !== 'string' ||
          !/^cwf1_[0-9a-f]{32}$/.test(data.booking_ref) ||
          typeof data.expires_at !== 'string'
        ) {
          setCalBookingIntent(null);
          setCalIntentError(
            data.error || 'Could not securely prepare your in-person booking scheduler. Please retry.'
          );
          return;
        }
        setCalBookingIntent({
          leadId,
          bookingRef: data.booking_ref,
          expiresAt: data.expires_at,
          calIdLink: data.cal_id_link || calIdLink,
          calIdUrl: data.cal_id_url || calIdPublicUrl,
        });
      } catch {
        if (!cancelled) {
          setCalBookingIntent(null);
          setCalIntentError(
            'Network error while securely preparing your booking link. Please check your connection and retry.'
          );
        }
      } finally {
        if (!cancelled) {
          setCalIntentLoading(false);
        }
      }
    };

    void prepareIntent();
    return () => {
      cancelled = true;
    };
  }, [
    step,
    bookingOption,
    hasValidPhysicalCalConfig,
    submittedLead?.leadId,
    submittedLead?.bookingAuthToken,
    calIntentRetrySeq,
  ]);

  // Warn and clear an expired in-memory booking reference if Step 3 stays open past TTL
  // (never silently rotates refs mid-checkout).
  useEffect(() => {
    if (!calBookingIntent || step !== 3 || bookingOption !== 'one_on_one') return;
    const expiresMs = Date.parse(calBookingIntent.expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const delayMs = expiresMs - 60_000 - Date.now();
    if (delayMs <= 0) {
      setCalBookingIntent(null);
      setCalIntentError(
        'Your secure booking session expired. Please click Retry Secure Booking to generate a fresh link before confirming a slot.'
      );
      return;
    }
    const clampedMs = Math.min(delayMs, 2_147_483_647);
    const timer = window.setTimeout(() => {
      setCalBookingIntent(null);
      setCalIntentError(
        'Your secure booking session expired. Please click Retry Secure Booking to generate a fresh link before confirming a slot.'
      );
    }, clampedMs);
    return () => window.clearTimeout(timer);
  }, [calBookingIntent, step, bookingOption]);

  useEffect(() => {
    if (step !== 3) return;
    let cancelled = false;

    const runFetch = async () => {
      setWebinarOptionsLoading(true);
      setWebinarOptionsError('');
      try {
        const res = await fetch('/api/webinar/options');
        const data = (await res.json()) as {
          sessions?: WebinarOptionItem[];
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setWebinarOptionsError(data.error || 'Could not load upcoming webinar sessions.');
          return;
        }
        const sessions = Array.isArray(data.sessions) ? data.sessions.slice(0, 2) : [];
        setWebinarOptions(sessions);
        if (sessions.length > 0) {
          setSelectedWebinarId((prev) =>
            sessions.some((s) => s.webinarId === prev) ? prev : sessions[0].webinarId
          );
        }
      } catch {
        if (!cancelled) {
          setWebinarOptionsError('Unable to load live webinar times right now.');
        }
      } finally {
        if (!cancelled) {
          setWebinarOptionsLoading(false);
        }
      }
    };

    void runFetch();
    return () => {
      cancelled = true;
    };
  }, [step]);

  // Listen to parent-child postMessage events when the Webinar.gg live room iframe is open
  useEffect(() => {
    if (!showLiveRoomEmbed || !webinarConfirmation?.joinUrl) return;
    const handleMessage = (event: MessageEvent) => {
      if (!event.origin.endsWith('webinar.gg')) return;
      if (
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { type?: string }).type === 'webinar:ended'
      ) {
        setShowLiveRoomEmbed(false);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [showLiveRoomEmbed, webinarConfirmation?.joinUrl]);

  // Fire LPV (Landing Page View) telemetry once on load
  useEffect(() => {
    if (lpvSentRef.current) return;
    lpvSentRef.current = true;
    sendTelemetryEvent({
      session_id: sessionIdRef.current,
      event_type: 'lpv',
      utm_source: urlContext.utm_source,
      utm_campaign: urlContext.utm_campaign,
      utm_content: urlContext.utm_content,
      ref: urlContext.ref,
    });
  }, [urlContext]);

  const unlockStep3 = (durationSec?: number) => {
    if (unlockedRef.current) return;
    unlockedRef.current = true;

    const nowMs = Date.now();
    const elapsedSec =
      videoStartEpochMsRef.current !== null
        ? Number(((nowMs - videoStartEpochMsRef.current) / 1000).toFixed(2))
        : 0;

    sendTelemetryEvent({
      session_id: sessionIdRef.current,
      event_type: 'cta_unlock',
      utm_source: urlContext.utm_source,
      utm_campaign: urlContext.utm_campaign,
      utm_content: urlContext.utm_content,
      ref: urlContext.ref,
      lead_id: submittedLead?.leadId,
      video_duration_sec:
        durationSec && Number.isFinite(durationSec) ? Number(durationSec.toFixed(2)) : undefined,
      time_to_unlock_sec: elapsedSec,
    });

    setStep(3);
    requestAnimationFrame(() => {
      step3Ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || submitInFlightRef.current) return;
    setFormError('');

    const cleanName = name.trim();
    const ageNum = parseInt(age.trim(), 10);
    const cleanSex = sex.trim();
    const cleanLocation = location.trim();
    const cleanPhone = phone.trim();
    const phoneCheck = validateAndNormalizeIndianMobile(cleanPhone);
    const cleanEmail = email.trim();

    if (cleanName.length < 2) {
      setFormError('Please enter your full name.');
      return;
    }
    if (!Number.isInteger(ageNum) || ageNum < 18 || ageNum > 99) {
      setFormError('Please enter a valid age between 18 and 99.');
      return;
    }
    if (!['Male', 'Female', 'Other'].includes(cleanSex)) {
      setFormError('Please select your gender.');
      return;
    }
    if (cleanLocation.length < 2) {
      setFormError('Please enter your city or location.');
      return;
    }
    if (!phoneCheck.valid) {
      setFormError(
        phoneCheck.error ||
          'Registration currently supports valid Indian mobile numbers only.'
      );
      return;
    }
    const normalizedPhone = phoneCheck.canonicalDigits;
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setFormError('Please enter a valid email address.');
      return;
    }

    persistLeadContact({ name: cleanName, email: cleanEmail });
    submitInFlightRef.current = true;
    setSubmitting(true);
    let createdLeadId: number | undefined;
    let bookingAuthToken: string | undefined;
    let resolvedRef = urlContext.ref;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch('/api/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          session_id: sessionIdRef.current,
          full_name: cleanName,
          age: ageNum,
          gender: cleanSex,
          city: cleanLocation,
          whatsapp_phone: normalizedPhone,
          email: cleanEmail,
          whatsapp_opt_in: whatsappOptIn,
          whatsapp_consent_source: WHATSAPP_CONSENT_SOURCE,
          whatsapp_consent_version: WHATSAPP_CONSENT_VERSION,
          whatsapp_consent_text: WHATSAPP_CONSENT_TEXT,
          sponsor_id: urlContext.sponsor_id,
          ref: urlContext.ref,
          referral_phone: urlContext.referral_phone || null,
          utm_source: urlContext.utm_source,
          utm_campaign: urlContext.utm_campaign,
          utm_content: urlContext.utm_content,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500) {
          let serverError = 'Please review your registration details and try again.';
          try {
            const errBody = (await res.json()) as { error?: string };
            if (typeof errBody.error === 'string' && errBody.error.trim()) {
              serverError = errBody.error.trim();
            }
          } catch {
            // Keep default validation error copy
          }
          setFormError(serverError);
          return;
        }
        let serverError =
          res.status === 503
            ? 'Registration is momentarily busy. Your details are still here—please submit again in a moment.'
            : 'Unable to complete registration right now. Your details are still here—please try again.';
        try {
          const errBody = (await res.json()) as { error?: string };
          if (typeof errBody.error === 'string' && errBody.error.trim()) {
            serverError = errBody.error.trim();
          }
        } catch {
          // Keep default error copy
        }
        setFormError(serverError);
        return;
      } else {
        let data: { lead_id?: unknown; booking_auth_token?: unknown; ref?: unknown };
        try {
          data = (await res.json()) as {
            lead_id?: unknown;
            booking_auth_token?: unknown;
            ref?: unknown;
          };
        } catch {
          setFormError(
            'Received an unexpected response while saving your registration. Your details are still here—please try again.'
          );
          return;
        }
        const rawLeadId = data?.lead_id;
        if (typeof rawLeadId !== 'number' || !Number.isInteger(rawLeadId) || rawLeadId <= 0) {
          setFormError(
            'Could not verify your registration confirmation. Your details are still here—please try again.'
          );
          return;
        }
        createdLeadId = rawLeadId;
        if (typeof data.booking_auth_token === 'string' && data.booking_auth_token.trim()) {
          bookingAuthToken = data.booking_auth_token.trim();
        }
        if (typeof data.ref === 'string' && data.ref.trim()) {
          resolvedRef = data.ref.trim();
        }
      }
    } catch {
      setFormError(
        'Could not reach the server to save your registration. Your details are still here—please try again.'
      );
      return;
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }

    // Clear any stale booking intent before switching to the newly submitted lead.
    setCalBookingIntent(null);
    setCalIntentError('');
    setSubmittedLead({
      leadId: createdLeadId,
      bookingAuthToken,
      name: cleanName,
      age: ageNum,
      sex: cleanSex,
      location: cleanLocation,
      phone: normalizedPhone,
      email: cleanEmail,
      ref: resolvedRef,
    });

    setStep(2);
    requestAnimationFrame(() => {
      step2Ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleVideoPlay = () => {
    if (!videoStartSentRef.current) {
      videoStartSentRef.current = true;
      videoStartEpochMsRef.current = Date.now();
      sendTelemetryEvent({
        session_id: sessionIdRef.current,
        event_type: 'video_start',
        utm_source: urlContext.utm_source,
        utm_campaign: urlContext.utm_campaign,
        utm_content: urlContext.utm_content,
        ref: urlContext.ref,
        lead_id: submittedLead?.leadId,
      });
    }
  };

  const handleVideoTimeUpdate = (currentTime: number, duration: number) => {
    if (!Number.isFinite(duration) || duration <= 0) return;

    const currentPct = Math.min(100, (currentTime / duration) * 100);
    setMaxWatchedPct((prev) => Math.max(prev, currentPct));

    // Fire deduplicated watch retention milestones (10, 25, 50, 75, 90, 100%)
    for (const m of WATCH_MILESTONES) {
      if (currentPct >= m.pct && !sentMilestonesRef.current.has(m.event)) {
        sentMilestonesRef.current.add(m.event);
        sendTelemetryEvent({
          session_id: sessionIdRef.current,
          event_type: m.event,
          utm_source: urlContext.utm_source,
          utm_campaign: urlContext.utm_campaign,
          utm_content: urlContext.utm_content,
          ref: urlContext.ref,
          lead_id: submittedLead?.leadId,
          video_duration_sec: Number(duration.toFixed(2)),
        });
      }
    }

    if (currentPct >= config.UNLOCK_AT_PERCENT && !unlockedRef.current) {
      unlockStep3(duration);
    }
  };

  const handleVideoEnded = (duration: number) => {
    setMaxWatchedPct(100);
    if (!sentMilestonesRef.current.has('milestone_100')) {
      sentMilestonesRef.current.add('milestone_100');
      sendTelemetryEvent({
        session_id: sessionIdRef.current,
        event_type: 'milestone_100',
        utm_source: urlContext.utm_source,
        utm_campaign: urlContext.utm_campaign,
        utm_content: urlContext.utm_content,
        ref: urlContext.ref,
        lead_id: submittedLead?.leadId,
        video_duration_sec: duration > 0 ? Number(duration.toFixed(2)) : undefined,
      });
    }
    unlockStep3(duration);
  };

  const handleUnmute = () => {
    videoPlayerRef.current?.unmute();
    setShowUnmuteBtn(false);
  };

  const buildCalNotes = () => {
    if (!submittedLead) return '';
    return `Ref: ${submittedLead.ref} | Phone: ${submittedLead.phone} | ASL: ${submittedLead.age}/${submittedLead.sex}/${submittedLead.location}`;
  };

  const normalizedCalPhone = submittedLead
    ? validateAndNormalizeIndianMobile(submittedLead.phone).e164
    : '';
  const hasValidMapsUrl = isSafeGoogleMapsUrl(config.PHYSICAL_MEETING_MAPS_URL);
  const physicalContactTel = config.PHYSICAL_MEETING_CONTACT_PHONE.replace(/[^\d+]/g, '');

  const activeCalBookingRef =
    submittedLead &&
    calBookingIntent &&
    calBookingIntent.leadId === submittedLead.leadId
      ? calBookingIntent.bookingRef
      : '';
  const activeCalIdLink =
    activeCalBookingRef && calBookingIntent ? calBookingIntent.calIdLink : calIdLink;
  const activeCalIdPublicUrl =
    activeCalBookingRef && calBookingIntent ? calBookingIntent.calIdUrl : calIdPublicUrl;

  const buildCalIdUrl = () => {
    if (!submittedLead || !activeCalBookingRef) return '';
    return buildCalIdBookingUrl(activeCalIdPublicUrl, {
      name: submittedLead.name,
      email: submittedLead.email,
      phone: submittedLead.phone,
      notes: buildCalNotes(),
      bookingRef: activeCalBookingRef,
    });
  };

  const handleBookingClick = () => {
    if (bookingClickSentRef.current) return;
    bookingClickSentRef.current = true;
    sendTelemetryEvent({
      session_id: sessionIdRef.current,
      event_type: 'booking_click',
      utm_source: urlContext.utm_source,
      utm_campaign: urlContext.utm_campaign,
      utm_content: urlContext.utm_content,
      ref: urlContext.ref,
      lead_id: submittedLead?.leadId,
    });
  };

  const handleWebinarRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submittedLead || webinarSubmitting) return;
    setWebinarError('');

    const cleanEmail = submittedLead.email.trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setWebinarError('A valid email address from Step 1 is required to receive your webinar invite.');
      return;
    }

    const selectedSession = webinarOptions.find((s) => s.webinarId === selectedWebinarId);
    if (!selectedSession) {
      setWebinarError('Please choose one of the upcoming webinar sessions.');
      return;
    }

    setWebinarSubmitting(true);
    try {
      const registration: Record<string, unknown> = {
        sessionId: sessionIdRef.current,
        leadId: submittedLead.leadId,
        name: submittedLead.name,
        phone: submittedLead.phone,
        email: cleanEmail,
      };
      if (selectedSession.slot) {
        registration.slot = selectedSession.slot;
      } else {
        registration.webinarId = selectedSession.webinarId;
      }

      const res = await fetch('/api/webinar/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(registration),
      });
      const data = (await res.json()) as {
        success?: boolean;
        slotLabel?: string;
        joinUrl?: string | null;
        dateTime?: string | null;
        inviteAccepted?: boolean;
        error?: string;
      };
      if (!res.ok || !data.success) {
        setWebinarError(data.error || 'Could not reserve your webinar seat. Please try again.');
        return;
      }

      handleBookingClick();
      setShowLiveRoomEmbed(false);

      const resolvedDateTime =
        data.dateTime || selectedSession.dateTime || null;
      const localizedLabel = resolvedDateTime
        ? formatIstWebinarDate(resolvedDateTime)
        : data.slotLabel || selectedSession.label || 'Upcoming session';

      setWebinarConfirmation({
        webinarTitle: 'Live Group Webinar',
        slotLabel: localizedLabel,
        email: cleanEmail,
        joinUrl: data.joinUrl || null,
        dateTime: resolvedDateTime,
        inviteAccepted: data.inviteAccepted === true,
      });
    } catch {
      setWebinarError('Network error while reserving your webinar seat. Please try again.');
    } finally {
      setWebinarSubmitting(false);
    }
  };

  const stepHeaderCopy =
    step === 1
      ? 'Step 1 of 3 · Enter Your Details'
      : step === 2
        ? 'Step 2 of 3 · Watch Briefing Video'
        : 'Step 3 of 3 · Reserve Your Seat';

  return (
    <div className="max-w-[1200px] mx-auto px-4 sm:px-6 py-8 sm:py-12">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-start">
        {/* Left Editorial Column */}
        <div className="lg:col-span-5 space-y-6 lg:sticky lg:top-20">
          <div className="space-y-3">
            <p className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)] flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>Free Live Training</span>
              <span aria-hidden="true" className="text-[var(--color-border-input)]">·</span>
              <span>45 Minutes</span>
              <span aria-hidden="true" className="text-[var(--color-border-input)]">·</span>
              <span>Online Session</span>
            </p>

            <h1 className="text-[clamp(2rem,3.2vw,2.75rem)] font-bold tracking-[-0.01em] text-[var(--color-text-primary)] leading-[1.15] text-balance">
              Build a predictable income stream from your phone
            </h1>

            <p className="text-base text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
              Join our step-by-step live briefing to learn the exact outreach, follow-up, and client onboarding framework used by independent partners across India.
            </p>
          </div>

          <div className="hidden lg:block pt-6 border-t border-[var(--color-border-hairline)] space-y-4">
            <h2
              className="text-[1.0625rem] font-bold leading-[1.35] text-[var(--color-text-primary)]"
              style={{ fontFamily: 'var(--font-sans)' }}
            >
              What you will learn in this session
            </h2>
            <ol className="space-y-3.5 text-sm sm:text-base text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">01.</span>
                <span>How to start part-time in 60–90 minutes a day without prior sales experience or paid ads.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">02.</span>
                <span>The structured WhatsApp inquiry system that converts warm conversations into booked calls.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">03.</span>
                <span>Live walkthrough of onboarding steps, mentorship support, and your first 30-day roadmap.</span>
              </li>
            </ol>

            <div className="pt-4 border-t border-[var(--color-border-hairline)] text-sm text-[var(--color-text-muted)] flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>In-person {config.PHYSICAL_MEETING_EVENT_NAME} (Mumbai)</span>
              <span aria-hidden="true" className="text-[var(--color-border-input)]">·</span>
              <span>Zero registration fee</span>
            </div>
          </div>
        </div>

        {/* Right Interactive Funnel Column */}
        <div className="lg:col-span-7 space-y-5">
          {/* 3-Step Progress Card */}
          <div
            className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:px-8 sm:py-6"
            aria-label="Registration progress"
          >
            <div className="flex items-center justify-between gap-2 text-xs sm:text-sm mb-3">
              <span className="font-semibold text-[var(--color-text-primary)]">{stepHeaderCopy}</span>
              <span className="font-mono text-xs text-[var(--color-text-muted)] tabular-nums">{step} / 3</span>
            </div>

            <div className="w-full h-[6px] bg-[var(--color-bg-subtle)] rounded-none overflow-hidden">
              <div
                className="h-full bg-[var(--color-brand-black)] rounded-none transition-transform duration-300 ease-out origin-left"
                style={{ transform: `scaleX(${(step / 3).toFixed(4)})` }}
              />
            </div>

            <div className="grid grid-cols-3 gap-2 mt-3 text-xs uppercase tracking-[0.06em]">
              <span
                className={`truncate ${
                  step === 1
                    ? 'font-bold text-[var(--color-text-primary)]'
                    : 'font-semibold text-[var(--color-text-secondary)]'
                }`}
              >
                1. Details
              </span>
              <span
                className={`text-center truncate ${
                  step === 2
                    ? 'font-bold text-[var(--color-text-primary)]'
                    : step > 2
                      ? 'font-semibold text-[var(--color-text-secondary)]'
                      : 'text-[var(--color-text-muted)]'
                }`}
              >
                2. Briefing Video
              </span>
              <span
                className={`text-right truncate ${
                  step === 3
                    ? 'font-bold text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-muted)]'
                }`}
              >
                3. Reserve Seat
              </span>
            </div>
          </div>

          {/* STEP 1: LEAD CAPTURE FORM */}
          {step === 1 && (
            <section
              className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 sm:p-8"
              aria-labelledby="step-1-heading"
            >
              <div className="mb-6 space-y-2">
                <h2
                  id="step-1-heading"
                  className="text-2xl font-bold text-[var(--color-text-primary)] leading-[1.25]"
                >
                  Register for the Free Briefing
                </h2>
                <p className="text-sm text-[var(--color-text-secondary)] leading-[1.5] max-w-[65ch]">
                  Complete the quick form below to watch the short orientation video and book your live webinar slot.
                </p>
              </div>

              {formError && (
                <div
                  role="alert"
                  className="mb-5 rounded-none border border-[var(--color-error)] bg-red-50 px-4 py-3 text-sm text-[var(--color-error)]"
                >
                  {formError}
                </div>
              )}

              <form onSubmit={handleSubmit} noValidate className="space-y-5">
                <input type="hidden" name="ref" value={urlContext.ref} />

                <div>
                  <label htmlFor="lead-name" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                    Full Name <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="lead-name"
                    name="name"
                    type="text"
                    required
                    autoComplete="name"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      setFormError('');
                    }}
                    placeholder="Enter your full name"
                    className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                  <div>
                    <label htmlFor="lead-age" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                      Age <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                    </label>
                    <input
                      id="lead-age"
                      name="age"
                      type="number"
                      min={18}
                      max={99}
                      required
                      inputMode="numeric"
                      value={age}
                      onChange={(e) => {
                        setAge(e.target.value);
                        setFormError('');
                      }}
                      placeholder="18 – 99"
                      className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] tabular-nums focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                    />
                  </div>

                  <div>
                    <label htmlFor="lead-sex" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                      Gender / Sex <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                    </label>
                    <select
                      id="lead-sex"
                      name="sex"
                      required
                      value={sex}
                      onChange={(e) => {
                        setSex(e.target.value);
                        setFormError('');
                      }}
                      className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                    >
                      <option value="" disabled>Select gender</option>
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label htmlFor="lead-location" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                    City / Location <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="lead-location"
                    name="location"
                    type="text"
                    required
                    autoComplete="address-level2"
                    value={location}
                    onChange={(e) => {
                      setLocation(e.target.value);
                      setFormError('');
                    }}
                    placeholder="e.g. Pune, Bengaluru, Jaipur"
                    className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                  />
                </div>

                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-1.5">
                    <label htmlFor="lead-phone" className="block text-sm font-semibold text-[var(--color-text-primary)]">
                      WhatsApp Phone Number <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                    </label>
                    {urlContext.phone && (
                      <span className="text-xs text-[var(--color-accent-teal)] font-bold uppercase tracking-[0.06em]">
                        Auto-filled from WhatsApp
                      </span>
                    )}
                  </div>
                  <input
                    id="lead-phone"
                    name="phone"
                    type="tel"
                    required
                    inputMode="tel"
                    autoComplete="tel"
                    value={phone}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      setFormError('');
                    }}
                    placeholder="e.g. +91 98765 43210 or 9876543210"
                    className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] tabular-nums focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                  />
                  <p className="mt-1.5 text-xs text-[var(--color-text-muted)]">
                    Indian mobile numbers only (10 digits starting with 6–9, with optional +91, 91, or leading 0). Used only to share your webinar link.
                  </p>
                </div>

                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-1.5">
                    <label htmlFor="lead-email" className="block text-sm font-semibold text-[var(--color-text-primary)]">
                      Email Address <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                    </label>
                    {urlContext.email && (
                      <span className="text-xs text-[var(--color-accent-teal)] font-bold uppercase tracking-[0.06em]">
                        Auto-filled
                      </span>
                    )}
                  </div>
                  <input
                    id="lead-email"
                    name="email"
                    type="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setFormError('');
                    }}
                    placeholder="you@example.com"
                    className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                  />
                  <p className="mt-1.5 text-xs text-[var(--color-text-muted)]">
                    Used to send your session confirmation and webinar invite automatically.
                  </p>
                </div>

                <div className="border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] rounded-none p-3.5 space-y-2">
                  <label
                    htmlFor="lead-whatsapp-opt-in"
                    className="flex items-start gap-3 cursor-pointer select-none"
                  >
                    <input
                      id="lead-whatsapp-opt-in"
                      name="whatsapp_opt_in"
                      type="checkbox"
                      checked={whatsappOptIn}
                      onChange={(e) => {
                        setWhatsappOptIn(e.target.checked);
                        setFormError('');
                      }}
                      className="mt-0.5 w-4 h-4 shrink-0 rounded-none accent-[#111111] focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2"
                    />
                    <span className="text-xs sm:text-sm text-[var(--color-text-secondary)] leading-[1.5]">
                      {WHATSAPP_CONSENT_TEXT}{' '}
                      <span className="text-[var(--color-text-muted)]">(Optional)</span>
                    </span>
                  </label>
                  <div className="pl-7 text-xs sm:text-sm">
                    <a
                      href="/privacy"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-semibold text-[var(--color-accent-teal)] hover:text-[var(--color-text-primary)] underline underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 transition-colors duration-150"
                    >
                      <span>Privacy Notice</span>
                      <span className="sr-only"> (opens in a new tab)</span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    </a>
                  </div>
                </div>

                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[52px] px-6 py-[0.9375rem] rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2.5 transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    {submitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
                    <span>{submitting ? 'Saving your details...' : 'Continue to Training Video'}</span>
                  </button>
                </div>

                <div className="pt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)] border-t border-[var(--color-border-hairline)]">
                  <span>Your information stays private and is never sold.</span>
                  <span className="font-mono text-xs text-[var(--color-text-muted)] tabular-nums">
                    Ref: {urlContext.ref}
                  </span>
                </div>
              </form>
            </section>
          )}

          {/* STEP 2: VIDEO GATE */}
          {step >= 2 && submittedLead && (
            <section
              ref={step2Ref}
              className="step-reveal bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 sm:p-8 space-y-5"
              aria-labelledby="step-2-heading"
            >
              <div className="space-y-1.5">
                <p className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)]">
                  Welcome, {submittedLead.name.split(/\s+/)[0]} · Step 2 of 3
                </p>
                <h2
                  id="step-2-heading"
                  className="text-2xl font-bold text-[var(--color-text-primary)] leading-[1.25]"
                >
                  Watch the Short Orientation Video
                </h2>
              </div>

              <div className="relative rounded-none overflow-hidden bg-[var(--color-brand-black)] border border-[var(--color-border-hairline)] aspect-video">
                {videoId ? (
                  <YouTubePlayer
                    ref={videoPlayerRef}
                    videoId={videoId}
                    title="Watch the Short Orientation Video"
                    onPlay={handleVideoPlay}
                    onProgress={handleVideoTimeUpdate}
                    onEnded={handleVideoEnded}
                    onMutedChange={setShowUnmuteBtn}
                    onError={() => setVideoLoadError(true)}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center bg-[var(--color-brand-black)] px-4 text-center text-sm text-[var(--color-text-inverse)]">
                    The configured video URL is not a valid YouTube link.
                  </div>
                )}

                {showUnmuteBtn && (
                  <button
                    type="button"
                    onClick={handleUnmute}
                    className="absolute top-3 right-3 min-h-[40px] px-3.5 py-2 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] text-[var(--color-text-inverse)] hover:text-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] border border-white/25 hover:border-[var(--color-brand-gold)] flex items-center gap-2 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-white focus-visible:outline-offset-2 cursor-pointer whitespace-nowrap"
                  >
                    <Volume2 className="w-4 h-4 shrink-0" />
                    <span>Tap to unmute</span>
                  </button>
                )}
              </div>

              {videoLoadError && (
                <div
                  role="alert"
                  className="rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-canvas)] px-4 py-3 text-sm text-[var(--color-text-primary)] space-y-2"
                >
                  <p>The video could not be loaded on your current connection. You can retry playback or continue directly.</p>
                  <button
                    type="button"
                    onClick={() => unlockStep3()}
                    className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] underline underline-offset-4 min-h-[36px] hover:text-[var(--color-accent-teal)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer"
                  >
                    Proceed to seat reservation
                  </button>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-text-secondary)]">
                  <span>{step === 3 ? 'Seat reservation unlocked' : 'Playback progress'}</span>
                  <span className="font-mono tabular-nums font-bold text-[var(--color-text-primary)]">
                    {Math.round(maxWatchedPct)}% watched
                  </span>
                </div>
                <div className="w-full h-[6px] bg-[var(--color-bg-subtle)] rounded-none overflow-hidden">
                  <div
                    className="h-full bg-[var(--color-brand-black)] rounded-none transition-transform duration-200 origin-left"
                    style={{ transform: `scaleX(${(maxWatchedPct / 100).toFixed(4)})` }}
                  />
                </div>
                <p className="text-sm text-[var(--color-text-secondary)] pt-1 leading-[1.6] max-w-[65ch]">
                  Watch the short training video above to unlock your webinar seat reservation.
                </p>
              </div>
            </section>
          )}

          {/* STEP 3: WEBINAR BOOKING UNLOCK */}
          {step === 3 && submittedLead && (
            <section
              ref={step3Ref}
              className="step-reveal bg-[var(--color-bg-surface)] border-2 border-[var(--color-brand-black)] rounded-none shadow-none p-6 sm:p-8 space-y-6"
              aria-labelledby="step-3-heading"
            >
              <div className="space-y-2">
                <p className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)] flex items-center gap-1.5">
                  <Check className="w-4 h-4 shrink-0" />
                  <span>Training completed · Booking calendars unlocked</span>
                </p>
                <h2
                  id="step-3-heading"
                  className="text-2xl font-bold text-[var(--color-text-primary)] leading-[1.25] text-balance"
                >
                  Reserve Your Next Session
                </h2>
                <p className="text-sm text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
                  Choose the option that matches your location. Your registration details are attached automatically.
                </p>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 py-4 border-y border-[var(--color-border-hairline)] text-sm">
                <div>
                  <dt className="text-xs uppercase tracking-[0.06em] text-[var(--color-text-muted)]">Attendee</dt>
                  <dd className="font-semibold text-[var(--color-text-primary)] mt-0.5 truncate">{submittedLead.name}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-[0.06em] text-[var(--color-text-muted)]">WhatsApp Number</dt>
                  <dd className="font-mono text-[var(--color-text-primary)] mt-0.5 tabular-nums truncate">{submittedLead.phone}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-[0.06em] text-[var(--color-text-muted)]">Email Address</dt>
                  <dd className="text-[var(--color-text-primary)] mt-0.5 truncate">{submittedLead.email}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-[0.06em] text-[var(--color-text-muted)]">Profile</dt>
                  <dd className="text-[var(--color-text-primary)] mt-0.5 truncate">
                    {submittedLead.age} · {submittedLead.sex} · {submittedLead.location}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-xs uppercase tracking-[0.06em] text-[var(--color-text-muted)]">12-Digit Reference ID</dt>
                  <dd className="font-mono text-[var(--color-text-primary)] mt-0.5 tabular-nums truncate">{submittedLead.ref}</dd>
                </div>
              </dl>

              {/* CLEAN TWO-OPTION SELECTOR */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="tablist" aria-label="Session booking options">
                <button
                  type="button"
                  role="tab"
                  aria-selected={bookingOption === 'one_on_one'}
                  onClick={() => setBookingOption('one_on_one')}
                  className={`text-left rounded-none border p-4 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer ${
                    bookingOption === 'one_on_one'
                      ? 'border-2 border-[var(--color-brand-black)] border-t-4 border-t-[var(--color-brand-gold)] bg-[var(--color-bg-canvas)]'
                      : 'border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] hover:border-[var(--color-brand-black)]'
                  }`}
                >
                  <p className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)] mb-1">
                    Option 1 · I am in Mumbai
                  </p>
                  <p className="text-sm sm:text-base font-bold text-[var(--color-text-primary)]">
                    Book an In-Person {config.PHYSICAL_MEETING_EVENT_NAME}
                  </p>
                  <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
                    {config.PHYSICAL_MEETING_FORMAT} · {config.PHYSICAL_MEETING_DURATION_MINUTES} min discussion with Rajiv Mehta in Andheri East, Mumbai.
                  </p>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={bookingOption === 'webinar'}
                  onClick={() => setBookingOption('webinar')}
                  className={`text-left rounded-none border p-4 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer ${
                    bookingOption === 'webinar'
                      ? 'border-2 border-[var(--color-brand-black)] border-t-4 border-t-[var(--color-brand-gold)] bg-[var(--color-bg-canvas)]'
                      : 'border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] hover:border-[var(--color-brand-black)]'
                  }`}
                >
                  <p className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)] mb-1">
                    Option 2 · I am out of Mumbai
                  </p>
                  <p className="text-sm sm:text-base font-bold text-[var(--color-text-primary)]">
                    Reserve Your Seat for the Live Group Webinar
                  </p>
                  <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
                    Pick an upcoming Webinar.gg session with instant email &amp; WhatsApp invite.
                  </p>
                </button>
              </div>

              {/* OPTION 1: CAL ID 1-ON-1 */}
              {bookingOption === 'one_on_one' && (
                <div
                  id="cal-id-scheduler"
                  role="tabpanel"
                  className="rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] p-4 sm:p-6 space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)]">
                        Option 1 · {config.PHYSICAL_MEETING_FORMAT} · Cal ID
                      </p>
                      <h3 className="text-base sm:text-lg font-bold text-[var(--color-text-primary)]">
                        {config.PHYSICAL_MEETING_EVENT_NAME}
                      </h3>
                    </div>
                    {hasValidPhysicalCalConfig && activeCalBookingRef && (
                      <a
                        href={buildCalIdUrl()}
                        target="_blank"
                        rel="noopener noreferrer"
                        referrerPolicy="no-referrer"
                        onClick={handleBookingClick}
                        className="inline-flex items-center gap-1 text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 whitespace-nowrap"
                      >
                        <span>Open Cal ID link</span>
                        <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      </a>
                    )}
                  </div>

                  {/* In-person venue & directions details */}
                  <div className="rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] p-3.5 sm:p-4 space-y-2.5 text-xs text-[var(--color-text-secondary)]">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[var(--color-text-primary)] font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        <MapPin className="w-3.5 h-3.5 text-[var(--color-accent-teal)] shrink-0" />
                        <span>{config.PHYSICAL_MEETING_FORMAT} business discussion</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-[var(--color-accent-teal)] shrink-0" />
                        <span>
                          {config.PHYSICAL_MEETING_DURATION_MINUTES} minutes · {config.PHYSICAL_MEETING_TIMEZONE} (IST)
                        </span>
                      </span>
                    </div>
                    {config.PHYSICAL_MEETING_VENUE && (
                      <p className="leading-relaxed">
                        <span className="font-semibold text-[var(--color-text-primary)]">Venue:</span>{' '}
                        {config.PHYSICAL_MEETING_VENUE}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-0.5">
                      {hasValidMapsUrl && (
                        <a
                          href={config.PHYSICAL_MEETING_MAPS_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                          referrerPolicy="no-referrer"
                          className="inline-flex items-center gap-1.5 font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)] hover:text-[var(--color-brand-black)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2"
                        >
                          <MapPin className="w-3.5 h-3.5 shrink-0" />
                          <span>Open Google Maps Directions</span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                      )}
                      {config.PHYSICAL_MEETING_CONTACT_PHONE && physicalContactTel && (
                        <a
                          href={`tel:${physicalContactTel}`}
                          className="inline-flex items-center gap-1.5 font-semibold text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2"
                        >
                          <Phone className="w-3.5 h-3.5 text-[var(--color-accent-teal)] shrink-0" />
                          <span>Assistance: {config.PHYSICAL_MEETING_CONTACT_PHONE}</span>
                        </a>
                      )}
                    </div>
                  </div>

                  {!hasValidPhysicalCalConfig ? (
                    <div className="rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-canvas)] p-4 text-xs text-[var(--color-text-secondary)] space-y-1.5">
                      <p className="font-semibold text-[var(--color-text-primary)]">
                        In-person booking scheduler is temporarily unavailable
                      </p>
                      <p>
                        Please call {config.PHYSICAL_MEETING_CONTACT_PHONE || 'our office'} for
                        assistance scheduling your briefing at the venue.
                      </p>
                    </div>
                  ) : calIntentLoading ? (
                    <div
                      className="rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] p-6 flex items-center justify-center gap-2.5 text-xs text-[var(--color-text-secondary)]"
                      aria-live="polite"
                    >
                      <Loader2 className="w-4 h-4 animate-spin text-[var(--color-brand-black)] shrink-0" />
                      <span>Preparing your secure in-person booking link…</span>
                    </div>
                  ) : calIntentError || !activeCalBookingRef ? (
                    <div
                      role="alert"
                      className="rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-canvas)] p-4 text-xs text-[var(--color-text-secondary)] space-y-3"
                    >
                      <div className="space-y-1">
                        <p className="font-semibold text-[var(--color-text-primary)]">
                          Could not prepare your secure booking scheduler
                        </p>
                        <p>
                          {calIntentError ||
                            'Secure booking verification is required before loading the calendar. Please try again.'}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-4">
                        <button
                          type="button"
                          onClick={() => setCalIntentRetrySeq((n) => n + 1)}
                          className="min-h-[38px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer"
                        >
                          Retry Secure Booking
                        </button>
                        {config.PHYSICAL_MEETING_CONTACT_PHONE && (
                          <span>
                            Or call {config.PHYSICAL_MEETING_CONTACT_PHONE} for assistance.
                          </span>
                        )}
                      </div>
                    </div>
                  ) : config.CAL_EMBED_MODE === 'inline' ? (
                    <div className="space-y-2.5">
                      <div className="rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] p-1 sm:p-2 overflow-hidden">
                        <CalIdBooking
                          key={`${activeCalIdLink}:${activeCalBookingRef}`}
                          calLink={activeCalIdLink}
                          height={640}
                          theme="light"
                          brandColor="#111111"
                          name={submittedLead.name}
                          email={submittedLead.email}
                          phone={normalizedCalPhone || undefined}
                          notes={buildCalNotes()}
                          bookingRef={activeCalBookingRef}
                          onInteraction={handleBookingClick}
                        />
                      </div>
                      <p className="text-xs text-[var(--color-text-muted)] flex flex-wrap items-center justify-between gap-2">
                        <span>
                          Public link:{' '}
                          <a
                            href={buildCalIdUrl()}
                            target="_blank"
                            rel="noopener noreferrer"
                            referrerPolicy="no-referrer"
                            onClick={handleBookingClick}
                            className="font-mono text-[var(--color-accent-teal)] hover:underline break-all"
                          >
                            {activeCalIdPublicUrl}
                          </a>
                        </span>
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <a
                        href={buildCalIdUrl()}
                        target="_blank"
                        rel="noopener noreferrer"
                        referrerPolicy="no-referrer"
                        onClick={handleBookingClick}
                        className="w-full min-h-[52px] px-6 py-[0.9375rem] rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 whitespace-nowrap"
                      >
                        <span>Book In-Person Briefing</span>
                        <ArrowRight className="w-4 h-4 shrink-0" />
                      </a>
                      <p className="text-xs text-center text-[var(--color-text-muted)]">
                        Opens the Cal ID in-person booking page ({activeCalIdPublicUrl}) in a new tab.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* OPTION 2: WEBINAR.GG · LIVE GROUP WEBINAR */}
              {bookingOption === 'webinar' && (
                <div
                  id="webinar-gg-scheduler"
                  role="tabpanel"
                  className="rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] p-4 sm:p-6 space-y-4"
                >
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)] mb-1">
                      Option 2 · Live Group Webinar (Webinar.gg)
                    </p>
                    <h3 className="text-base sm:text-lg font-bold text-[var(--color-text-primary)]">
                      Reserve Your Seat for the Live Group Webinar
                    </h3>
                    <p className="mt-1 text-xs text-[var(--color-text-secondary)] max-w-[65ch]">
                      Choose one of the next two upcoming sessions (shown in IST). Your name and email ({submittedLead.email}) are auto-filled from Step 1.
                    </p>
                  </div>

                  {webinarConfirmation ? (
                    <div
                      role="status"
                      className="rounded-none border border-[var(--color-accent-teal)] bg-[var(--color-bg-canvas)] p-4 sm:p-5 space-y-4"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-8 h-8 rounded-none bg-[var(--color-accent-teal)] text-[var(--color-text-inverse)] flex items-center justify-center shrink-0">
                          <Check className="w-4 h-4" />
                        </div>
                        <div className="space-y-1">
                          <p className="text-sm font-bold text-[var(--color-text-primary)]">
                            Webinar Seat Reserved
                          </p>
                          <p className="text-xs text-[var(--color-text-secondary)]">
                            Confirmed for{' '}
                            <span className="font-semibold text-[var(--color-text-primary)]">
                              {webinarConfirmation.webinarTitle}
                            </span>{' '}
                            ({webinarConfirmation.slotLabel}) · {submittedLead.name}
                          </p>
                          <p className="text-xs text-[var(--color-text-secondary)]">
                            {webinarConfirmation.inviteAccepted
                              ? 'Webinar.gg has accepted the invite request for'
                              : 'The webinar seat is reserved for'}{' '}
                            <span className="font-semibold text-[var(--color-text-primary)]">
                              {webinarConfirmation.email}
                            </span>
                            {webinarConfirmation.inviteAccepted
                              ? '. If it is not in your inbox, check Spam or Promotions.'
                              : '. Use the join link and add this session to Google Calendar.'}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-col sm:flex-row gap-2.5">
                        {webinarConfirmation.joinUrl && (
                          <a
                            href={webinarConfirmation.joinUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="w-full sm:flex-1 min-w-0 min-h-[48px] px-3 sm:px-4 py-2.5 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs sm:text-sm font-bold uppercase tracking-[0.05em] sm:tracking-[0.1em] flex items-center justify-center gap-2 text-center break-words transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2"
                          >
                            <span>Open Webinar Join Link</span>
                            <ExternalLink className="w-4 h-4 shrink-0" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            openGoogleCalendar(
                              webinarConfirmation.slotLabel,
                              webinarConfirmation.joinUrl,
                              submittedLead.name,
                              webinarConfirmation.dateTime
                            )
                          }
                          className="w-full sm:flex-1 min-w-0 min-h-[48px] px-3 sm:px-4 py-2.5 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] text-xs sm:text-sm font-bold uppercase tracking-[0.05em] sm:tracking-[0.1em] flex items-center justify-center gap-2 text-center break-words transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer"
                        >
                          <CalendarPlus className="w-4 h-4 shrink-0" />
                          <span>Add to Google Calendar</span>
                        </button>
                      </div>

                      {webinarConfirmation.joinUrl && config.CAL_EMBED_MODE === 'inline' && (
                        <div className="space-y-3">
                          <button
                            type="button"
                            onClick={() => setShowLiveRoomEmbed((prev) => !prev)}
                            className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)] hover:text-[var(--color-brand-black)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer"
                          >
                            {showLiveRoomEmbed
                              ? 'Hide Embedded Live Room'
                              : 'Preview / Join Live Room Inline'}
                          </button>

                          {showLiveRoomEmbed && (
                            <div className="rounded-none overflow-hidden border border-[var(--color-border-hairline)] bg-[var(--color-brand-black)]">
                              <iframe
                                title="Webinar.gg Live Room"
                                src={webinarConfirmation.joinUrl}
                                className="w-full h-[460px] border-0"
                                allow="camera; microphone; fullscreen; autoplay; clipboard-write"
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <form onSubmit={handleWebinarRegister} noValidate className="space-y-4">
                      <fieldset className="space-y-2.5">
                        <legend className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] mb-1.5">
                          Select an Upcoming Webinar Session
                        </legend>
                        {webinarOptionsLoading && webinarOptions.length === 0 ? (
                          <div className="flex items-center gap-2 rounded-none border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] px-4 py-3 text-xs text-[var(--color-text-secondary)]">
                            <Loader2 className="w-4 h-4 animate-spin text-[var(--color-brand-black)] shrink-0" />
                            <span>Loading upcoming webinar sessions (IST)...</span>
                          </div>
                        ) : webinarOptions.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {webinarOptions.map((session, idx) => {
                              const isSelected = selectedWebinarId === session.webinarId;
                              const formattedIst = session.dateTime
                                ? formatIstWebinarDate(session.dateTime)
                                : session.label || 'Upcoming session';
                              const badgeLabel =
                                session.slot
                                  ? `Option ${session.slot === 'slot_1' ? '1' : '2'}`
                                  : idx === 0
                                    ? 'Next Webinar'
                                    : 'Following Webinar';
                              return (
                                <label
                                  key={session.webinarId}
                                  className={`relative flex items-start gap-3 rounded-none border p-3.5 transition-colors duration-150 cursor-pointer ${
                                    isSelected
                                      ? 'border-2 border-[var(--color-brand-black)] bg-[var(--color-bg-canvas)]'
                                      : 'border-[var(--color-border-input)] bg-[var(--color-bg-surface)] hover:border-[var(--color-brand-black)]'
                                  }`}
                                >
                                  <input
                                    type="radio"
                                    name="webinar-slot"
                                    value={session.webinarId}
                                    checked={isSelected}
                                    onChange={() => {
                                      setSelectedWebinarId(session.webinarId);
                                      setWebinarError('');
                                    }}
                                    className="sr-only"
                                  />
                                  <span
                                    aria-hidden="true"
                                    className={`mt-0.5 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                                      isSelected
                                        ? 'border-[var(--color-brand-black)] bg-[var(--color-brand-black)]'
                                        : 'border-[var(--color-border-input)] bg-[var(--color-bg-surface)]'
                                    }`}
                                  >
                                    {isSelected && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-brand-gold)]" />
                                    )}
                                  </span>
                                  <span className="min-w-0 space-y-1">
                                    <span className="inline-block text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)]">
                                      {badgeLabel}
                                    </span>
                                    <span className="block text-sm font-bold text-[var(--color-text-primary)] truncate">
                                      Live Group Webinar
                                    </span>
                                    <span className="block text-xs text-[var(--color-text-secondary)]">
                                      {formattedIst}
                                    </span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-canvas)] px-4 py-3 text-xs text-[var(--color-text-primary)] space-y-2">
                            <p>
                              {webinarOptionsError ||
                                'No upcoming webinar sessions are available right now.'}
                            </p>
                            <button
                              type="button"
                              onClick={() => void loadUpcomingWebinars()}
                              className="font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 cursor-pointer"
                            >
                              Retry loading sessions
                            </button>
                          </div>
                        )}
                      </fieldset>

                      {webinarError && (
                        <div
                          role="alert"
                          className="rounded-none border border-[var(--color-error)] bg-red-50 px-4 py-3 text-xs sm:text-sm text-[var(--color-error)]"
                        >
                          {webinarError}
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={webinarSubmitting || webinarOptions.length === 0}
                        className="w-full min-h-[52px] px-6 py-[0.9375rem] rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                      >
                        {webinarSubmitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
                        <span>
                          {webinarSubmitting ? 'Reserving Your Seat...' : 'Reserve My Webinar Seat'}
                        </span>
                        {!webinarSubmitting && <ArrowRight className="w-4 h-4 shrink-0" />}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Mobile Training Agenda */}
          <div className="lg:hidden pt-6 border-t border-[var(--color-border-hairline)] space-y-4">
            <h2
              className="text-[1.0625rem] font-bold leading-[1.35] text-[var(--color-text-primary)]"
              style={{ fontFamily: 'var(--font-sans)' }}
            >
              What you will learn in this session
            </h2>
            <ol className="space-y-3 text-sm sm:text-base text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">01.</span>
                <span>How to start part-time in 60–90 minutes a day without prior sales experience or paid ads.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">02.</span>
                <span>The structured WhatsApp inquiry system that converts warm conversations into booked calls.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">03.</span>
                <span>Live walkthrough of onboarding steps, mentorship support, and your first 30-day roadmap.</span>
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
