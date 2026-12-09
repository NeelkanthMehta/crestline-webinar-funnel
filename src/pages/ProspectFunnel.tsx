import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Download, ExternalLink, Loader2, Volume2 } from 'lucide-react';
import CalIdBooking from '../components/CalIdBooking';
import YouTubePlayer, { type YouTubePlayerHandle } from '../components/YouTubePlayer';
import {
  extractCalIdParams,
  getYouTubeVideoId,
  getOrCreateSessionId,
  type PublicFunnelConfig,
  sendTelemetryEvent,
  type UpcomingWebinarItem,
  type UrlContext,
} from '../lib/funnel';

interface ProspectFunnelProps {
  config: PublicFunnelConfig;
  urlContext: UrlContext;
}

interface SubmittedLead {
  leadId?: number;
  name: string;
  age: number;
  sex: string;
  location: string;
  phone: string;
  ref: string;
}

interface WebinarConfirmation {
  webinarTitle: string;
  slotLabel: string;
  email: string;
  joinUrl: string | null;
  dateTime?: string | null;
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

function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function formatIcsUtc(date: Date): string {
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

function downloadWebinarIcs(
  slotLabel: string,
  joinUrl: string | null,
  attendeeName: string,
  dateTimeIso?: string | null
): void {
  const parsedIso = dateTimeIso ? new Date(dateTimeIso) : null;
  const start =
    parsedIso && !Number.isNaN(parsedIso.getTime()) ? parsedIso : inferWebinarStartDate(slotLabel);
  const end = new Date(start.getTime() + 45 * 60 * 1000);
  const now = new Date();
  const uid = `webinar-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}@rajivs-forever`;

  const descParts = [
    `Reserved seat for ${attendeeName}`,
    `Session: ${slotLabel}`,
    joinUrl ? `Join link: ${joinUrl}` : '',
  ].filter(Boolean);

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Rajivs Forever Webinar Funnel//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${formatIcsUtc(now)}`,
    `DTSTART:${formatIcsUtc(start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(`Live Training Webinar (${slotLabel})`)}`,
    `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
    ...(joinUrl ? [`URL:${joinUrl}`, `LOCATION:${escapeIcsText(joinUrl)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  const blob = new Blob([`${lines.join('\r\n')}\r\n`], {
    type: 'text/calendar;charset=utf-8',
  });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = 'webinar-reservation.ics';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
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
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState('');
  const [age, setAge] = useState('');
  const [sex, setSex] = useState('');
  const [location, setLocation] = useState('');
  const [phone, setPhone] = useState(urlContext.phone);
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [submittedLead, setSubmittedLead] = useState<SubmittedLead | null>(null);
  const [maxWatchedPct, setMaxWatchedPct] = useState(0);
  const [showUnmuteBtn, setShowUnmuteBtn] = useState(false);
  const [videoLoadError, setVideoLoadError] = useState(false);

  const [bookingOption, setBookingOption] = useState<'one_on_one' | 'webinar'>('one_on_one');
  const [webinarOptions, setWebinarOptions] = useState<UpcomingWebinarItem[]>([]);
  const [webinarOptionsLoading, setWebinarOptionsLoading] = useState(false);
  const [webinarOptionsError, setWebinarOptionsError] = useState('');
  const [selectedWebinarId, setSelectedWebinarId] = useState('');
  const [showLiveRoomEmbed, setShowLiveRoomEmbed] = useState(false);
  const [webinarEmail, setWebinarEmail] = useState(urlContext.email);
  const [webinarSubmitting, setWebinarSubmitting] = useState(false);
  const [webinarError, setWebinarError] = useState('');
  const [webinarConfirmation, setWebinarConfirmation] = useState<WebinarConfirmation | null>(null);

  const videoPlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const step2Ref = useRef<HTMLElement | null>(null);
  const step3Ref = useRef<HTMLElement | null>(null);

  const sessionIdRef = useRef<string>(getOrCreateSessionId());
  const lpvSentRef = useRef(false);
  const videoStartSentRef = useRef(false);
  const videoStartEpochMsRef = useRef<number | null>(null);
  const sentMilestonesRef = useRef<Set<string>>(new Set());
  const unlockedRef = useRef(false);
  const bookingClickSentRef = useRef(false);

  const { calLink: calIdLink, publicUrl: calIdPublicUrl } = extractCalIdParams(config.CAL_ID_URL);
  const videoId = getYouTubeVideoId(config.VIDEO_URL);

  useEffect(() => {
    if (step >= 2 && !videoId) setVideoLoadError(true);
  }, [step, videoId]);

  // Sync prefilled phone & email if URL query changes
  useEffect(() => {
    if (urlContext.phone && !phone) {
      setPhone(urlContext.phone);
    }
    if (urlContext.email && !webinarEmail) {
      setWebinarEmail(urlContext.email);
    }
  }, [urlContext.phone, urlContext.email]);

  // Fetch next 2 upcoming Webinar.gg sessions when Step 3 unlocks
  const loadUpcomingWebinars = async () => {
    setWebinarOptionsLoading(true);
    setWebinarOptionsError('');
    try {
      const res = await fetch('/api/webinars/upcoming');
      const data = (await res.json()) as {
        webinars?: UpcomingWebinarItem[];
        error?: string;
      };
      if (!res.ok) {
        setWebinarOptionsError(data.error || 'Could not load upcoming webinar sessions.');
        return;
      }
      const sessions = Array.isArray(data.webinars) ? data.webinars.slice(0, 2) : [];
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
    if (step !== 3) return;
    let cancelled = false;

    const runFetch = async () => {
      setWebinarOptionsLoading(true);
      setWebinarOptionsError('');
      try {
        const res = await fetch('/api/webinars/upcoming');
        const data = (await res.json()) as {
          webinars?: UpcomingWebinarItem[];
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setWebinarOptionsError(data.error || 'Could not load upcoming webinar sessions.');
          return;
        }
        const sessions = Array.isArray(data.webinars) ? data.webinars.slice(0, 2) : [];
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
    if (submitting) return;
    setFormError('');

    const cleanName = name.trim();
    const ageNum = parseInt(age.trim(), 10);
    const cleanSex = sex.trim();
    const cleanLocation = location.trim();
    const cleanPhone = phone.trim();
    const digits = cleanPhone.replace(/\D/g, '');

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
    if (digits.length < 7 || digits.length > 15) {
      setFormError('Please enter a valid WhatsApp phone number (7 to 15 digits).');
      return;
    }

    setSubmitting(true);
    let createdLeadId: number | undefined;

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
          whatsapp_phone: cleanPhone,
          sponsor_id: urlContext.sponsor_id,
          ref: urlContext.ref,
          referral_phone: urlContext.referral_phone || null,
          utm_source: urlContext.utm_source,
          utm_campaign: urlContext.utm_campaign,
          utm_content: urlContext.utm_content,
        }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as { lead_id?: number };
        createdLeadId = data.lead_id;
      }
    } catch {
      // Proceed gracefully if network stalls
    } finally {
      setSubmitting(false);
    }

    setSubmittedLead({
      leadId: createdLeadId,
      name: cleanName,
      age: ageNum,
      sex: cleanSex,
      location: cleanLocation,
      phone: cleanPhone,
      ref: urlContext.ref,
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

  const buildCalIdUrl = () => {
    if (!submittedLead) return calIdPublicUrl;
    const notes = buildCalNotes();
    const sep = calIdPublicUrl.includes('?') ? '&' : '?';
    return `${calIdPublicUrl}${sep}name=${encodeURIComponent(submittedLead.name)}&notes=${encodeURIComponent(notes)}`;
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

    const cleanEmail = webinarEmail.trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setWebinarError('Please enter a valid email address to receive your webinar invite.');
      return;
    }

    const selectedSession = webinarOptions.find((s) => s.webinarId === selectedWebinarId);
    if (!selectedSession) {
      setWebinarError('Please choose one of the upcoming webinar sessions.');
      return;
    }

    setWebinarSubmitting(true);
    try {
      const res = await fetch('/api/webinars/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessionIdRef.current,
          leadId: submittedLead.leadId,
          webinarId: selectedSession.webinarId,
          email: cleanEmail,
          webinarTitle: selectedSession.title,
          webinarStartUtc: selectedSession.startUtc || selectedSession.dateTime,
          webinarUrl: selectedSession.url,
        }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        webinarTitle?: string;
        webinarStartUtc?: string;
        webinarStartIst?: string;
        webinarUrl?: string | null;
        joinUrl?: string | null;
        email?: string;
        error?: string;
      };
      if (!res.ok || !data.success) {
        setWebinarError(data.error || 'Could not reserve your webinar seat. Please try again.');
        return;
      }

      handleBookingClick();
      setShowLiveRoomEmbed(false);

      const resolvedDateTime =
        data.webinarStartUtc || selectedSession.startUtc || selectedSession.dateTime || null;
      const localizedLabel = resolvedDateTime
        ? formatIstWebinarDate(resolvedDateTime)
        : data.webinarStartIst || selectedSession.startIst || selectedSession.label;

      setWebinarConfirmation({
        webinarTitle: data.webinarTitle || selectedSession.title,
        slotLabel: localizedLabel,
        email: data.email || cleanEmail,
        joinUrl: data.joinUrl || data.webinarUrl || selectedSession.url || null,
        dateTime: resolvedDateTime,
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
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10 lg:py-14">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
        {/* Left Editorial Column */}
        <div className="lg:col-span-5 space-y-6 lg:sticky lg:top-8">
          <div className="space-y-3">
            <p className="text-xs sm:text-sm font-medium text-emerald-700 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>Free Live Training</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-slate-600">45 Minutes</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-slate-600">Online Session</span>
            </p>

            <h1 className="text-2xl sm:text-3xl lg:text-[2.25rem] font-bold tracking-tight text-slate-900 leading-[1.18] text-balance">
              Build a Predictable Weekly Income Stream From Your Phone
            </h1>

            <p className="text-[15px] sm:text-base text-slate-600 leading-relaxed">
              Join our step-by-step live briefing to learn the exact outreach, follow-up, and client onboarding framework used by independent partners across India.
            </p>
          </div>

          <div className="hidden lg:block pt-6 border-t border-slate-200/80 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">
              What you will learn in this session
            </h2>
            <ol className="space-y-3.5 text-sm text-slate-600 leading-relaxed">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">01.</span>
                <span>How to start part-time in 60–90 minutes a day without prior sales experience or paid ads.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">02.</span>
                <span>The structured WhatsApp inquiry system that converts warm conversations into booked calls.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">03.</span>
                <span>Live walkthrough of onboarding steps, mentorship support, and your first 30-day roadmap.</span>
              </li>
            </ol>

            <div className="pt-4 border-t border-slate-200/80 text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>Personal 1-on-1 meeting via Cal ID</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span>Zero registration fee</span>
            </div>
          </div>
        </div>

        {/* Right Interactive Funnel Column */}
        <div className="lg:col-span-7 space-y-5">
          {/* Subtle 3-Step Progress Indicator */}
          <div
            className="bg-white border border-slate-200/90 rounded-2xl p-4 sm:px-6 sm:py-4"
            aria-label="Registration progress"
          >
            <div className="flex items-center justify-between gap-2 text-xs sm:text-sm mb-2.5">
              <span className="font-medium text-slate-900">{stepHeaderCopy}</span>
              <span className="font-mono text-xs text-slate-500 tabular-nums">{step} / 3</span>
            </div>

            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-700 rounded-full transition-transform duration-300 ease-out origin-left"
                style={{ transform: `scaleX(${(step / 3).toFixed(4)})` }}
              />
            </div>

            <div className="grid grid-cols-3 gap-2 mt-2.5 text-[11px] sm:text-xs">
              <span className={step === 1 ? 'font-semibold text-emerald-700 truncate' : 'font-medium text-slate-900 truncate'}>
                1. Details
              </span>
              <span
                className={`text-center truncate ${
                  step === 2 ? 'font-semibold text-emerald-700' : step > 2 ? 'font-medium text-slate-900' : 'text-slate-400'
                }`}
              >
                2. Briefing Video
              </span>
              <span className={`text-right truncate ${step === 3 ? 'font-semibold text-emerald-700' : 'text-slate-400'}`}>
                3. Reserve Seat
              </span>
            </div>
          </div>

          {/* STEP 1: LEAD CAPTURE FORM */}
          {step === 1 && (
            <section
              className="bg-white border border-slate-200/90 rounded-2xl p-5 sm:p-8"
              aria-labelledby="step-1-heading"
            >
              <div className="mb-6 space-y-1.5">
                <h2 id="step-1-heading" className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
                  Register for the Free Briefing
                </h2>
                <p className="text-sm text-slate-600">
                  Complete the quick form below to watch the short orientation video and book your live webinar slot.
                </p>
              </div>

              {formError && (
                <div
                  role="alert"
                  className="mb-5 rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-sm text-red-800"
                >
                  {formError}
                </div>
              )}

              <form onSubmit={handleSubmit} noValidate className="space-y-4">
                <input type="hidden" name="ref" value={urlContext.ref} />

                <div>
                  <label htmlFor="lead-name" className="block text-sm font-medium text-slate-900 mb-1.5">
                    Full Name <span className="text-red-600" aria-hidden="true">*</span>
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
                    className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="lead-age" className="block text-sm font-medium text-slate-900 mb-1.5">
                      Age <span className="text-red-600" aria-hidden="true">*</span>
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
                      className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 tabular-nums focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                    />
                  </div>

                  <div>
                    <label htmlFor="lead-sex" className="block text-sm font-medium text-slate-900 mb-1.5">
                      Gender / Sex <span className="text-red-600" aria-hidden="true">*</span>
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
                      className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                    >
                      <option value="" disabled>Select gender</option>
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label htmlFor="lead-location" className="block text-sm font-medium text-slate-900 mb-1.5">
                    City / Location <span className="text-red-600" aria-hidden="true">*</span>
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
                    className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                  />
                </div>

                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-1.5">
                    <label htmlFor="lead-phone" className="block text-sm font-medium text-slate-900">
                      WhatsApp Phone Number <span className="text-red-600" aria-hidden="true">*</span>
                    </label>
                    {urlContext.phone && (
                      <span className="text-xs text-emerald-700 font-medium">Auto-filled from WhatsApp</span>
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
                    placeholder="e.g. 919876543210"
                    className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 tabular-nums focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                  />
                  <p className="mt-1.5 text-xs text-slate-500">
                    Include country code (e.g., 91 followed by your 10-digit number). Used only to share your webinar link.
                  </p>
                </div>

                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full min-h-[50px] px-6 py-3 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-[0.99] text-white font-semibold text-[15px] flex items-center justify-center gap-2.5 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-emerald-700 disabled:opacity-70 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {submitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
                    <span>{submitting ? 'Saving your details...' : 'Continue to Training Video'}</span>
                  </button>
                </div>

                <div className="pt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 border-t border-slate-100">
                  <span>Your information stays private and is never sold.</span>
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums">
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
              className="step-reveal bg-white border border-slate-200/90 rounded-2xl p-5 sm:p-8 space-y-5"
              aria-labelledby="step-2-heading"
            >
              <div className="space-y-1.5">
                <p className="text-xs sm:text-sm font-medium text-emerald-700">
                  Welcome, {submittedLead.name.split(/\s+/)[0]} · Step 2 of 3
                </p>
                <h2 id="step-2-heading" className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
                  Watch the Short Orientation Video
                </h2>
              </div>

              <div className="relative rounded-xl overflow-hidden bg-slate-950 aspect-video">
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
                  <div className="flex h-full items-center justify-center bg-black px-4 text-center text-sm text-white">
                    The configured video URL is not a valid YouTube link.
                  </div>
                )}

                {showUnmuteBtn && (
                  <button
                    type="button"
                    onClick={handleUnmute}
                    className="absolute top-3 right-3 min-h-[40px] px-3.5 py-2 rounded-lg bg-slate-950/85 hover:bg-slate-950 text-white text-xs font-medium backdrop-blur-sm border border-white/15 flex items-center gap-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white whitespace-nowrap"
                  >
                    <Volume2 className="w-4 h-4 shrink-0" />
                    <span>Tap to unmute</span>
                  </button>
                )}
              </div>

              {videoLoadError && (
                <div
                  role="alert"
                  className="rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-sm text-amber-900 space-y-2"
                >
                  <p>The video could not be loaded on your current connection. You can retry playback or continue directly.</p>
                  <button
                    type="button"
                    onClick={() => unlockStep3()}
                    className="text-xs font-semibold text-amber-950 underline underline-offset-2 min-h-[36px]"
                  >
                    Proceed to seat reservation
                  </button>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
                  <span>{step === 3 ? 'Seat reservation unlocked' : 'Playback progress'}</span>
                  <span className="font-mono tabular-nums font-medium text-slate-900">
                    {Math.round(maxWatchedPct)}% watched
                  </span>
                </div>
                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-700 rounded-full transition-transform duration-200 origin-left"
                    style={{ transform: `scaleX(${(maxWatchedPct / 100).toFixed(4)})` }}
                  />
                </div>
                <p className="text-sm text-slate-600 pt-1 leading-relaxed">
                  Watch the short training video above to unlock your webinar seat reservation.
                </p>
              </div>
            </section>
          )}

          {/* STEP 3: WEBINAR BOOKING UNLOCK */}
          {step === 3 && submittedLead && (
            <section
              ref={step3Ref}
              className="step-reveal bg-white border border-emerald-700/35 rounded-2xl p-5 sm:p-8 space-y-6"
              aria-labelledby="step-3-heading"
            >
              <div className="space-y-2">
                <p className="text-xs sm:text-sm font-semibold text-emerald-700 flex items-center gap-1.5">
                  <Check className="w-4 h-4 shrink-0" />
                  <span>Training completed · Booking calendars unlocked</span>
                </p>
                <h2 id="step-3-heading" className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight text-balance">
                  Reserve Your Next Session
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Choose the option that matches your location. Your registration details are attached automatically.
                </p>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 py-4 border-y border-slate-100 text-sm">
                <div>
                  <dt className="text-xs text-slate-500">Attendee</dt>
                  <dd className="font-medium text-slate-900 mt-0.5 truncate">{submittedLead.name}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">WhatsApp Number</dt>
                  <dd className="font-mono text-slate-900 mt-0.5 tabular-nums truncate">{submittedLead.phone}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Profile</dt>
                  <dd className="text-slate-900 mt-0.5 truncate">
                    {submittedLead.age} · {submittedLead.sex} · {submittedLead.location}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">12-Digit Reference ID</dt>
                  <dd className="font-mono text-slate-900 mt-0.5 tabular-nums truncate">{submittedLead.ref}</dd>
                </div>
              </dl>

              {/* CLEAN TWO-OPTION SELECTOR */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="tablist" aria-label="Session booking options">
                <button
                  type="button"
                  role="tab"
                  aria-selected={bookingOption === 'one_on_one'}
                  onClick={() => setBookingOption('one_on_one')}
                  className={`text-left rounded-xl border p-4 transition-all ${
                    bookingOption === 'one_on_one'
                      ? 'border-[#1463E8] bg-blue-50/50 ring-1 ring-[#1463E8]/25'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <p className="text-xs font-semibold text-[#1463E8] mb-1">
                    Option 1 · I am in Mumbai
                  </p>
                  <p className="text-sm sm:text-base font-semibold text-slate-900">
                    Book a Personal 1-on-1 Call
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Meet 1-on-1 with Rajiv Mehta via Cal ID.
                  </p>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={bookingOption === 'webinar'}
                  onClick={() => setBookingOption('webinar')}
                  className={`text-left rounded-xl border p-4 transition-all ${
                    bookingOption === 'webinar'
                      ? 'border-violet-700 bg-violet-50/60 ring-1 ring-violet-700/25'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <p className="text-xs font-semibold text-violet-700 mb-1">
                    Option 2 · I am out of Mumbai
                  </p>
                  <p className="text-sm sm:text-base font-semibold text-slate-900">
                    Reserve Your Seat for the Live Group Webinar
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Pick an upcoming Webinar.gg session with instant email &amp; WhatsApp invite.
                  </p>
                </button>
              </div>

              {/* OPTION 1: CAL ID 1-ON-1 */}
              {bookingOption === 'one_on_one' && (
                <div
                  id="cal-id-scheduler"
                  role="tabpanel"
                  className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-medium text-[#1463E8]">Option 1 · Cal ID</p>
                      <h3 className="text-base sm:text-lg font-semibold text-slate-900">
                        Book a Personal 1-on-1 Call
                      </h3>
                    </div>
                    <a
                      href={buildCalIdUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={handleBookingClick}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#1463E8] hover:text-[#1154C6] whitespace-nowrap"
                    >
                      <span>Open Cal ID link</span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    </a>
                  </div>

                  {config.CAL_EMBED_MODE === 'inline' ? (
                    <div className="space-y-2.5">
                      <div className="rounded-xl border border-slate-200 bg-white p-1 sm:p-2 overflow-hidden">
                        <CalIdBooking
                          key={calIdLink}
                          calLink={calIdLink}
                          height={640}
                          name={submittedLead.name}
                          notes={buildCalNotes()}
                          onInteraction={handleBookingClick}
                        />
                      </div>
                      <p className="text-xs text-slate-50 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-500">
                          Public link:{' '}
                          <a
                            href={calIdPublicUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={handleBookingClick}
                            className="font-mono text-[#1463E8] hover:underline break-all"
                          >
                            {calIdPublicUrl}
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
                        onClick={handleBookingClick}
                        className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-[#1463E8] hover:bg-[#1154C6] active:scale-[0.99] text-white font-semibold text-base flex items-center justify-center gap-2 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#1463E8] whitespace-nowrap"
                      >
                        <span>Book Personal 1-on-1 Meeting</span>
                        <ArrowRight className="w-4 h-4 shrink-0" />
                      </a>
                      <p className="text-xs text-center text-slate-500">
                        Opens the live Cal ID booking page ({calIdPublicUrl}) in a new tab.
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
                  className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4"
                >
                  <div>
                    <p className="text-xs font-medium text-violet-700 mb-1">
                      Option 2 · Live Group Webinar (Webinar.gg)
                    </p>
                    <h3 className="text-base sm:text-lg font-semibold text-slate-900">
                      Reserve Your Seat for the Live Group Webinar
                    </h3>
                    <p className="mt-1 text-xs text-slate-500">
                      Choose one of the next two upcoming sessions (shown in IST) and enter your email for your invite.
                    </p>
                  </div>

                  {webinarConfirmation ? (
                    <div
                      role="status"
                      className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 sm:p-5 space-y-4"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-8 h-8 rounded-full bg-emerald-700 text-white flex items-center justify-center shrink-0">
                          <Check className="w-4 h-4" />
                        </div>
                        <div className="space-y-1">
                          <p className="text-sm font-semibold text-emerald-950">
                            Webinar Seat Reserved
                          </p>
                          <p className="text-xs text-emerald-900">
                            Confirmed for{' '}
                            <span className="font-semibold">{webinarConfirmation.webinarTitle}</span>{' '}
                            ({webinarConfirmation.slotLabel}) · {submittedLead.name}
                          </p>
                          <p className="text-xs text-emerald-900/90">
                            Your invite has been sent to{' '}
                            <span className="font-semibold">{webinarConfirmation.email}</span> and your
                            WhatsApp (<span className="font-mono">{submittedLead.phone}</span>).
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-col sm:flex-row gap-2.5">
                        {webinarConfirmation.joinUrl && (
                          <a
                            href={webinarConfirmation.joinUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex-1 min-h-[46px] px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                          >
                            <span>Open Webinar Join Link</span>
                            <ExternalLink className="w-4 h-4 shrink-0" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            downloadWebinarIcs(
                              webinarConfirmation.slotLabel,
                              webinarConfirmation.joinUrl,
                              submittedLead.name,
                              webinarConfirmation.dateTime
                            )
                          }
                          className="flex-1 min-h-[46px] px-4 py-2.5 rounded-xl border border-emerald-700/30 bg-white hover:bg-emerald-50 text-emerald-950 text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                        >
                          <Download className="w-4 h-4 shrink-0" />
                          <span>Add to Calendar (.ics)</span>
                        </button>
                      </div>

                      {webinarConfirmation.joinUrl && config.CAL_EMBED_MODE === 'inline' && (
                        <div className="space-y-3">
                          <button
                            type="button"
                            onClick={() => setShowLiveRoomEmbed((prev) => !prev)}
                            className="text-xs font-semibold text-violet-700 hover:text-violet-800 underline underline-offset-2"
                          >
                            {showLiveRoomEmbed
                              ? 'Hide Embedded Live Room'
                              : 'Preview / Join Live Room Inline'}
                          </button>

                          {showLiveRoomEmbed && (
                            <div className="rounded-xl overflow-hidden border border-slate-200 bg-slate-950">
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
                        <legend className="text-xs font-medium text-slate-700 mb-1.5">
                          Select an Upcoming Webinar Session
                        </legend>
                        {webinarOptionsLoading && webinarOptions.length === 0 ? (
                          <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
                            <Loader2 className="w-4 h-4 animate-spin text-violet-700 shrink-0" />
                            <span>Loading upcoming webinar sessions (IST)...</span>
                          </div>
                        ) : webinarOptions.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {webinarOptions.map((session, idx) => {
                              const isSelected = selectedWebinarId === session.webinarId;
                              const formattedIst =
                                session.startUtc || session.dateTime
                                  ? formatIstWebinarDate(session.startUtc || session.dateTime)
                                  : session.startIst;
                              const badgeLabel =
                                session.label || (idx === 0 ? 'Next Webinar' : 'Following Webinar');
                              return (
                                <label
                                  key={session.webinarId}
                                  className={`relative flex items-start gap-3 rounded-xl border p-3.5 transition-colors cursor-pointer ${
                                    isSelected
                                      ? 'border-violet-700 bg-violet-50/60 ring-1 ring-violet-700/20'
                                      : 'border-slate-200 bg-white hover:border-slate-300'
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
                                        ? 'border-violet-700 bg-violet-700'
                                        : 'border-slate-300 bg-white'
                                    }`}
                                  >
                                    {isSelected && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-white" />
                                    )}
                                  </span>
                                  <span className="min-w-0 space-y-1">
                                    <span className="inline-block text-[11px] font-semibold uppercase tracking-wide text-violet-700">
                                      {badgeLabel}
                                    </span>
                                    <span className="block text-sm font-semibold text-slate-900 truncate">
                                      {session.title}
                                    </span>
                                    <span className="block text-xs text-slate-600">
                                      {formattedIst}
                                    </span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900 space-y-2">
                            <p>
                              {webinarOptionsError ||
                                'No upcoming webinar sessions are available right now.'}
                            </p>
                            <button
                              type="button"
                              onClick={() => void loadUpcomingWebinars()}
                              className="font-semibold text-amber-950 underline underline-offset-2"
                            >
                              Retry loading sessions
                            </button>
                          </div>
                        )}
                      </fieldset>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="webinar-email"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Email Address <span className="text-red-600" aria-hidden="true">*</span>
                        </label>
                        <input
                          id="webinar-email"
                          name="email"
                          type="email"
                          required
                          autoComplete="email"
                          value={webinarEmail}
                          onChange={(e) => {
                            setWebinarEmail(e.target.value);
                            setWebinarError('');
                          }}
                          placeholder="you@example.com"
                          className="w-full min-h-[46px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700/15 transition-colors"
                        />
                        <p className="text-xs text-slate-500">
                          Required — we will send your webinar join invite to your email and WhatsApp.
                        </p>
                      </div>

                      {webinarError && (
                        <div
                          role="alert"
                          className="rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-xs sm:text-sm text-red-800"
                        >
                          {webinarError}
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={webinarSubmitting || webinarOptions.length === 0}
                        className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-violet-700 hover:bg-violet-800 active:scale-[0.99] text-white font-semibold text-base flex items-center justify-center gap-2 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-violet-700 disabled:opacity-70 disabled:cursor-not-allowed whitespace-nowrap"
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
          <div className="lg:hidden pt-6 border-t border-slate-200/80 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">What you will learn in this session</h2>
            <ol className="space-y-3 text-sm text-slate-600 leading-relaxed">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">01.</span>
                <span>How to start part-time in 60–90 minutes a day without prior sales experience or paid ads.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">02.</span>
                <span>The structured WhatsApp inquiry system that converts warm conversations into booked calls.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">03.</span>
                <span>Live walkthrough of onboarding steps, mentorship support, and your first 30-day roadmap.</span>
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
