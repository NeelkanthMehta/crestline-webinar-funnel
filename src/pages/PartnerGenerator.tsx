import React, { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import {
  copyTextToClipboard,
  isValidTwelveDigitId,
  type PublicFunnelConfig,
  sanitizeDigitsOnly,
} from '../lib/funnel';

interface PartnerGeneratorProps {
  config: PublicFunnelConfig;
  initialRef?: string;
  onNavigate: (url: string) => void;
  embedded?: boolean;
}

export default function PartnerGenerator({
  config,
  initialRef,
  onNavigate,
  embedded = false,
}: PartnerGeneratorProps) {
  const [memberName, setMemberName] = useState('');
  const [memberId, setMemberId] = useState(
    initialRef && isValidTwelveDigitId(initialRef) ? initialRef : ''
  );
  const [memberStatus, setMemberStatus] = useState<'idle' | 'checking' | 'active' | 'inactive'>(
    'idle'
  );
  const [copiedLink, setCopiedLink] = useState<'whatsapp' | 'funnel' | null>(null);

  useEffect(() => {
    if (initialRef && isValidTwelveDigitId(initialRef)) {
      setMemberId(initialRef);
    }
  }, [initialRef]);

  useEffect(() => {
    if (!isValidTwelveDigitId(memberId)) {
      setMemberStatus('idle');
      return;
    }

    const controller = new AbortController();
    setMemberStatus('checking');
    fetch(`/api/downlines/validate-member/${encodeURIComponent(memberId)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const result = (await response.json()) as { is_active?: boolean };
        setMemberStatus(response.ok && result.is_active ? 'active' : 'inactive');
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return;
        setMemberStatus('inactive');
      });

    return () => controller.abort();
  }, [memberId]);

  const isCompleteId = isValidTwelveDigitId(memberId);
  const isActiveMember = memberStatus === 'active';
  const isReady = isCompleteId && isActiveMember;
  const digitCount = memberId.length;

  const cleanWaPhone = config.WHATSAPP_NUMBER.replace(/\D/g, '');
  const fullMessage = isReady ? `${config.PREFILLED_MESSAGE} [Ref:${memberId}]` : config.PREFILLED_MESSAGE;

  const whatsappBotUrl = isReady
    ? `https://wa.me/${cleanWaPhone}?text=${encodeURIComponent(fullMessage)}`
    : '';
  const directFunnelUrl = isReady
    ? `${window.location.origin}/?ref=${encodeURIComponent(memberId)}`
    : '';

  const handleCopy = async (url: string, linkType: 'whatsapp' | 'funnel') => {
    if (!url) return;
    const ok = await copyTextToClipboard(url);
    if (!ok) return;
    setCopiedLink(linkType);
    setTimeout(() => setCopiedLink(null), 2200);
  };

  return (
    <div className={embedded ? 'w-full' : 'max-w-[1200px] mx-auto px-4 sm:px-6 py-8 sm:py-12'}>
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-start">
        {/* Left Guidance Column */}
        <div className="lg:col-span-5 space-y-6">
          <div className="space-y-3">
            <p className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)] flex flex-wrap items-center gap-2">
              <span>Partner Tools</span>
              <span aria-hidden="true" className="text-[var(--color-border-input)]">·</span>
              <span>12-Digit Referral Attribution</span>
            </p>
            <h1 className="text-[clamp(2rem,3.2vw,2.75rem)] font-bold tracking-[-0.01em] text-[var(--color-text-primary)] leading-[1.15] text-balance">
              Downline WhatsApp Link Generator
            </h1>
            <p className="text-base text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
              Create your personal tracked WhatsApp link using your 12-digit Member ID. Every prospect who messages through your link is automatically attributed to your downline slot.
            </p>
          </div>

          <div className="pt-6 border-t border-[var(--color-border-hairline)] space-y-4 text-sm sm:text-base text-[var(--color-text-secondary)]">
            <h2
              className="text-[1.0625rem] font-bold leading-[1.35] text-[var(--color-text-primary)]"
              style={{ fontFamily: 'var(--font-sans)' }}
            >
              How to share your link
            </h2>
            <ol className="space-y-3 leading-[1.6] max-w-[65ch]">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">01.</span>
                <span>Enter your name and exact 12-digit numeric Member ID (e.g., 910000847301).</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">02.</span>
                <span>Copy your generated WhatsApp link and add it to your Instagram bio, WhatsApp status, or direct invites.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-bold text-[var(--color-accent-teal)] pt-1 tabular-nums shrink-0">03.</span>
                <span>Tap "Test on WhatsApp" to confirm your 12-digit tag appears in the prefilled message.</span>
              </li>
            </ol>
          </div>
        </div>

        {/* Right Generator Card */}
        <div className="lg:col-span-7">
          <section
            className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 sm:p-8 space-y-6"
            aria-labelledby="partner-card-heading"
          >
            <div className="space-y-2">
              <h2
                id="partner-card-heading"
                className="text-2xl font-bold text-[var(--color-text-primary)] leading-[1.25]"
              >
                Generate Your Referral Link
              </h2>
              <p className="text-sm text-[var(--color-text-secondary)] leading-[1.5] max-w-[65ch]">
                Your link unlocks automatically once all 12 digits are entered.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
              <div>
                <label htmlFor="partner-name" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                  Downline Member Name
                </label>
                <input
                  id="partner-name"
                  type="text"
                  autoComplete="name"
                  value={memberName}
                  onChange={(e) => setMemberName(e.target.value)}
                  placeholder="e.g. Rahul Sharma"
                  className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                />
              </div>

              <div>
                <div className="flex items-baseline justify-between gap-2 mb-1.5">
                  <label htmlFor="partner-id" className="block text-sm font-semibold text-[var(--color-text-primary)]">
                    12-Digit Member ID <span className="text-[var(--color-error)]" aria-hidden="true">*</span>
                  </label>
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isCompleteId ? 'text-[var(--color-accent-teal)] font-bold' : 'text-[var(--color-text-muted)]'
                    }`}
                  >
                    {digitCount} / 12 digits
                  </span>
                </div>
                <input
                  id="partner-id"
                  type="text"
                  required
                  inputMode="numeric"
                  pattern="\d{12}"
                  maxLength={12}
                  autoComplete="off"
                  spellCheck={false}
                  value={memberId}
                  onChange={(e) => setMemberId(sanitizeDigitsOnly(e.target.value, 12))}
                  placeholder="e.g. 910000847301"
                  className="w-full min-h-[48px] px-3.5 py-3 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-base text-[var(--color-text-primary)] font-mono tracking-wider tabular-nums placeholder:font-sans placeholder:tracking-normal placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                />
                <p className="mt-1.5 text-xs text-[var(--color-text-muted)]" aria-live="polite">
                  {memberStatus === 'checking'
                    ? 'Checking active downline...'
                    : memberStatus === 'active'
                      ? 'Active downline verified.'
                      : memberStatus === 'inactive'
                        ? 'No active downline matches this Member ID.'
                        : 'Enter an active downline Member ID (12 digits).'}
                </p>
              </div>
            </div>

            <div className="pt-6 border-t border-[var(--color-border-hairline)] space-y-4">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-bold text-[var(--color-text-primary)]">WhatsApp Bot Link</span>
                <span className="text-xs text-[var(--color-text-muted)] truncate max-w-[55%] font-mono tabular-nums">
                  {isReady
                    ? memberName.trim()
                      ? `${memberName.trim()} · ${memberId}`
                      : `ID: ${memberId}`
                    : isCompleteId
                      ? 'Active Member ID required'
                      : `${12 - digitCount} more digit${12 - digitCount === 1 ? '' : 's'} required`}
                </span>
              </div>

              <div className="rounded-none bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] p-4 space-y-2.5">
                <p
                  className={`font-mono text-xs sm:text-[13px] leading-relaxed break-all select-all ${
                    isReady ? 'text-[var(--color-text-primary)]' : 'text-[var(--color-text-muted)]'
                  }`}
                >
                  {isReady
                    ? whatsappBotUrl
                    : `https://wa.me/${cleanWaPhone}?text=… (enter your 12-digit Member ID above)`}
                </p>

                <div className="pt-2.5 border-t border-[var(--color-border-hairline)] text-xs text-[var(--color-text-secondary)]">
                  <span className="font-semibold text-[var(--color-text-primary)]">Prefilled message:</span>
                  <span className="ml-1">{fullMessage}</span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  disabled={!isReady}
                  onClick={() => void handleCopy(whatsappBotUrl, 'whatsapp')}
                  className="w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                >
                  {copiedLink === 'whatsapp' ? (
                    <Check className="w-4 h-4 shrink-0" />
                  ) : (
                    <Copy className="w-4 h-4 shrink-0" />
                  )}
                  <span>{copiedLink === 'whatsapp' ? 'Copied!' : 'Copy Link'}</span>
                </button>

                <a
                  href={isReady ? whatsappBotUrl : '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-disabled={!isReady}
                  onClick={(e) => {
                    if (!isReady) e.preventDefault();
                  }}
                  className={`w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 whitespace-nowrap ${
                    !isReady ? 'pointer-events-none opacity-45' : ''
                  }`}
                >
                  <span>Test on WhatsApp</span>
                  <ExternalLink className="w-4 h-4 shrink-0" />
                </a>
              </div>

              <div className="pt-4 border-t border-[var(--color-border-hairline)] space-y-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-sm font-bold text-[var(--color-text-primary)]">Direct Funnel Link</span>
                  <span className="text-xs text-[var(--color-text-muted)]">Opens the prospect form</span>
                </div>
                <div className="rounded-none bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] p-4">
                  <p className={`font-mono text-xs sm:text-[13px] leading-relaxed break-all select-all ${isReady ? 'text-[var(--color-text-primary)]' : 'text-[var(--color-text-muted)]'}`}>
                    {isReady ? directFunnelUrl : 'Available after an active Member ID is verified.'}
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    disabled={!isReady}
                    onClick={() => void handleCopy(directFunnelUrl, 'funnel')}
                    className="w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    {copiedLink === 'funnel' ? <Check className="w-4 h-4 shrink-0" /> : <Copy className="w-4 h-4 shrink-0" />}
                    <span>{copiedLink === 'funnel' ? 'Copied!' : 'Copy Link'}</span>
                  </button>
                  <a
                    href={isReady ? directFunnelUrl : '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-disabled={!isReady}
                    onClick={(event) => {
                      if (!isReady) event.preventDefault();
                    }}
                    className={`w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] flex items-center justify-center gap-2 transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 whitespace-nowrap ${!isReady ? 'pointer-events-none opacity-45' : ''}`}
                  >
                    <span>Open Funnel</span>
                    <ExternalLink className="w-4 h-4 shrink-0" />
                  </a>
                </div>
              </div>

              {isReady && (
                <div className="pt-2 text-xs text-[var(--color-text-secondary)] flex items-center justify-between gap-2">
                  <span>Want to test attribution with your Member ID?</span>
                  <button
                    type="button"
                    onClick={() => onNavigate(`/?ref=${encodeURIComponent(memberId)}`)}
                    className="font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)] hover:text-[var(--color-brand-black)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Preview Funnel
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
