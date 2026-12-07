import React, { useEffect, useRef, useState } from 'react';
import Cal, { getCalApi } from '@calcom/embed-react';
import { ArrowRight, Check, ExternalLink, Loader2, Volume2 } from 'lucide-react';
import CalIdBooking from '../components/CalIdBooking';
import YouTubePlayer, { type YouTubePlayerHandle } from '../components/YouTubePlayer';
import {
  extractCalIdParams,
  getYouTubeVideoId,
  getOrCreateSessionId,
  type PublicFunnelConfig,
  sendTelemetryEvent,
  type UrlContext,
} from '../lib/funnel';

function extractCalEmbedParams(calUrl: string): { calLink: string; namespace: string } {
  const fallback = { calLink: 'bopp-meeting', namespace: 'bopp-meeting' };
  try {
    const parsed = new URL(calUrl);
    const cleanedPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    if (!cleanedPath) return fallback;
    const namespace = cleanedPath.replace(/[^a-zA-Z0-9_-]/g, '-') || 'bopp-meeting';
    return { calLink: cleanedPath, namespace };
  } catch {
    const cleaned = calUrl.replace(/^\/+|\/+$/g, '');
    if (!cleaned) return fallback;
    return {
      calLink: cleaned,
      namespace: cleaned.replace(/[^a-zA-Z0-9_-]/g, '-') || 'bopp-meeting',
    };
  }
}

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
  const [bookingConfirmed, setBookingConfirmed] = useState(false);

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

  const isPlaceholderCalUrl = config.CAL_COM_URL.includes('your-handle/free-webinar');
  const { calLink, namespace: calNamespace } = extractCalEmbedParams(config.CAL_COM_URL);
  const { calLink: calIdLink, publicUrl: calIdPublicUrl } = extractCalIdParams(config.CAL_ID_URL);
  const videoId = getYouTubeVideoId(config.VIDEO_URL);

  useEffect(() => {
    if (step >= 2 && !videoId) setVideoLoadError(true);
  }, [step, videoId]);

  // Sync prefilled phone if URL query changes
  useEffect(() => {
    if (urlContext.phone && !phone) {
      setPhone(urlContext.phone);
    }
  }, [urlContext.phone]);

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

  // Initialize official @calcom/embed-react API when Step 3 unlocks in inline mode
  useEffect(() => {
    if (step !== 3 || config.CAL_EMBED_MODE !== 'inline' || isPlaceholderCalUrl) return;
    let cancelled = false;

    (async () => {
      try {
        const cal = await getCalApi({ namespace: calNamespace });
        if (cancelled) return;
        cal('ui', { hideEventTypeDetails: false, layout: 'month_view' });
        cal('on', {
          action: 'bookingSuccessful',
          callback: () => {
            if (!cancelled) {
              setBookingConfirmed(true);
            }
          },
        });
      } catch {
        // Fallback new-tab link remains available if embed script is blocked
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [step, config.CAL_EMBED_MODE, isPlaceholderCalUrl, calNamespace]);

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

  const buildCalUrl = () => {
    if (!submittedLead) return config.CAL_COM_URL;
    const notes = buildCalNotes();
    const sep = config.CAL_COM_URL.includes('?') ? '&' : '?';
    return `${config.CAL_COM_URL}${sep}name=${encodeURIComponent(submittedLead.name)}&notes=${encodeURIComponent(notes)}`;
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
              <span>Group webinar via Cal.com · 1-on-1 via Cal ID</span>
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
                  Reserve Your Webinar Seat or 1-on-1 Call
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Book your preferred live group webinar slot on Cal.com, or schedule a personal one-to-one meeting on Cal ID. Your registration details are attached automatically.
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

              {bookingConfirmed && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3.5 text-sm text-emerald-900 flex items-start gap-2.5">
                  <Check className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Your free webinar seat is confirmed.</p>
                    <p className="text-xs text-emerald-800 mt-0.5">
                      Check your calendar invite and WhatsApp for the live joining link.
                    </p>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <a
                  href="#cal-com-scheduler"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 text-xs font-medium text-emerald-800 hover:bg-emerald-100/70 transition-colors"
                >
                  1. Group Webinar (Cal.com)
                </a>
                <a
                  href="#cal-id-scheduler"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50/70 text-xs font-medium text-[#1463E8] hover:bg-blue-100/70 transition-colors"
                >
                  2. Personal 1-on-1 Meeting (Cal ID)
                </a>
              </div>

              {/* OPTION 1: GROUP WEBINAR (CAL.COM) */}
              <div id="cal-com-scheduler" className="space-y-3 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm sm:text-base font-semibold text-slate-900">
                      Option 1 · Group Webinar Session (Cal.com)
                    </h3>
                    <p className="text-xs text-slate-500">
                      Reserve your seat for the scheduled 45-minute live group briefing.
                    </p>
                  </div>
                  {config.CAL_EMBED_MODE === 'inline' && !isPlaceholderCalUrl && (
                    <a
                      href={buildCalUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={handleBookingClick}
                      className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:text-emerald-800 whitespace-nowrap"
                    >
                      <span>Open in new tab</span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    </a>
                  )}
                </div>

                {config.CAL_EMBED_MODE === 'inline' ? (
                  <div className="space-y-4">
                    {isPlaceholderCalUrl ? (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 sm:p-5 space-y-2.5 text-sm text-amber-950">
                        <p className="font-semibold">Connect your live Cal.com event link</p>
                        <p className="text-xs text-amber-900 leading-relaxed">
                          The inline scheduler is currently pointing to the placeholder URL (<span className="font-mono">{config.CAL_COM_URL}</span>). Paste your real Cal.com event URL in <span className="font-medium">/admin → Funnel &amp; Schedulers</span> (or set <span className="font-mono">FUNNEL_CAL_COM_URL</span>) and your live calendar will render right here with every attendee’s details prefilled.
                        </p>
                      </div>
                    ) : (
                      <div
                        onPointerDown={handleBookingClick}
                        className="rounded-xl border border-slate-200 bg-white p-1 sm:p-2 overflow-visible"
                      >
                        <Cal
                          key={calLink}
                          namespace={calNamespace}
                          calLink={calLink}
                          style={{ width: '100%', minHeight: '640px', overflow: 'visible' }}
                          config={{
                            layout: 'month_view',
                            useSlotsViewOnSmallScreen: 'true',
                            name: submittedLead.name,
                            notes: buildCalNotes(),
                          }}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <a
                      href={buildCalUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={handleBookingClick}
                      className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-[0.99] text-white font-semibold text-base flex items-center justify-center gap-2 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-emerald-700 whitespace-nowrap"
                    >
                      <span>Reserve Your Free Webinar Seat</span>
                      <ArrowRight className="w-4 h-4 shrink-0" />
                    </a>
                    <p className="text-xs text-center text-slate-500">
                      Opens the live Cal.com scheduling page in a new tab with your details prefilled.
                    </p>
                  </div>
                )}
              </div>

              {/* OPTION 2: PERSONAL ONE-TO-ONE MEETING (CAL ID) */}
              <div id="cal-id-scheduler" className="space-y-3 pt-6 border-t border-slate-200/80">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm sm:text-base font-semibold text-slate-900">
                      Option 2 · Personal One-to-One Meeting (Cal ID)
                    </h3>
                    <p className="text-xs text-slate-500">
                      Prefer a personal 1-on-1 conversation? Pick a direct slot with Rajiv Mehta.
                    </p>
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
                    <p className="text-xs text-slate-500 flex flex-wrap items-center justify-between gap-2">
                      <span>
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
