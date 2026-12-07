import React, { useState } from 'react';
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
}

export default function PartnerGenerator({
  config,
  initialRef,
  onNavigate,
}: PartnerGeneratorProps) {
  const [memberName, setMemberName] = useState('');
  const [memberId, setMemberId] = useState(
    initialRef && isValidTwelveDigitId(initialRef) ? initialRef : ''
  );
  const [copied, setCopied] = useState(false);

  const isCompleteId = isValidTwelveDigitId(memberId);
  const digitCount = memberId.length;

  const cleanWaPhone = config.WHATSAPP_NUMBER.replace(/\D/g, '');
  const fullMessage = isCompleteId
    ? `${config.PREFILLED_MESSAGE} [Ref:${memberId}]`
    : `${config.PREFILLED_MESSAGE} [Ref:910000847301]`;

  const generatedUrl = isCompleteId
    ? `https://wa.me/${cleanWaPhone}?text=${encodeURIComponent(fullMessage)}`
    : '';

  const handleCopy = async () => {
    if (!generatedUrl) return;
    const ok = await copyTextToClipboard(generatedUrl);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2200);
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10 lg:py-14">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
        {/* Left Guidance Column */}
        <div className="lg:col-span-5 space-y-5">
          <div className="space-y-2.5">
            <p className="text-xs sm:text-sm font-medium text-emerald-700 flex items-center gap-2">
              <span>Partner Tools</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-slate-600">12-Digit Referral Attribution</span>
            </p>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 leading-tight text-balance">
              Downline WhatsApp Link Generator
            </h1>
            <p className="text-[15px] text-slate-600 leading-relaxed">
              Create your personal tracked WhatsApp link using your 12-digit Member ID. Every prospect who messages through your link is automatically attributed to your downline slot.
            </p>
          </div>

          <div className="pt-5 border-t border-slate-200/80 space-y-3 text-sm text-slate-600">
            <h2 className="text-sm font-semibold text-slate-900">How to share your link</h2>
            <ol className="space-y-2.5 leading-relaxed">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">01.</span>
                <span>Enter your name and exact 12-digit numeric Member ID (e.g., 910000847301).</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">02.</span>
                <span>Copy your generated WhatsApp link and add it to your Instagram bio, WhatsApp status, or direct invites.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-medium text-emerald-700 pt-0.5 tabular-nums shrink-0">03.</span>
                <span>Tap "Test on WhatsApp" to confirm your 12-digit tag appears in the prefilled message.</span>
              </li>
            </ol>
          </div>
        </div>

        {/* Right Generator Card */}
        <div className="lg:col-span-7">
          <section
            className="bg-white border border-slate-200/90 rounded-2xl p-5 sm:p-8 space-y-6"
            aria-labelledby="partner-card-heading"
          >
            <div className="space-y-1">
              <h2 id="partner-card-heading" className="text-xl font-bold text-slate-900 tracking-tight">
                Generate Your Referral Link
              </h2>
              <p className="text-sm text-slate-600">
                Your link unlocks automatically once all 12 digits are entered.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="partner-name" className="block text-sm font-medium text-slate-900 mb-1.5">
                  Downline Member Name
                </label>
                <input
                  id="partner-name"
                  type="text"
                  autoComplete="name"
                  value={memberName}
                  onChange={(e) => setMemberName(e.target.value)}
                  placeholder="e.g. Rahul Sharma"
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                />
              </div>

              <div>
                <div className="flex items-baseline justify-between gap-2 mb-1.5">
                  <label htmlFor="partner-id" className="block text-sm font-medium text-slate-900">
                    12-Digit Member ID <span className="text-red-600" aria-hidden="true">*</span>
                  </label>
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isCompleteId ? 'text-emerald-700 font-medium' : 'text-slate-500'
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
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono tracking-wider tabular-nums placeholder:font-sans placeholder:tracking-normal placeholder:text-slate-400 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15 transition-colors duration-150"
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  Numeric digits only (exact 12-digit distributor/partner reference ID).
                </p>
              </div>
            </div>

            <div className="pt-6 border-t border-slate-200/80 space-y-4">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-semibold text-slate-900">Live WhatsApp Referral Link</span>
                <span className="text-xs text-slate-500 truncate max-w-[55%] font-mono tabular-nums">
                  {isCompleteId
                    ? memberName.trim()
                      ? `${memberName.trim()} · ${memberId}`
                      : `ID: ${memberId}`
                    : `${12 - digitCount} more digit${12 - digitCount === 1 ? '' : 's'} required`}
                </span>
              </div>

              <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 sm:p-4 space-y-2.5">
                <p
                  className={`font-mono text-xs sm:text-[13px] leading-relaxed break-all select-all ${
                    isCompleteId ? 'text-slate-900' : 'text-slate-400'
                  }`}
                >
                  {isCompleteId
                    ? generatedUrl
                    : `https://wa.me/${cleanWaPhone}?text=… (enter your 12-digit Member ID above)`}
                </p>

                <div className="pt-2.5 border-t border-slate-200/70 text-xs text-slate-600">
                  <span className="font-medium text-slate-900">Prefilled message:</span>
                  <span className="ml-1">{fullMessage}</span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  disabled={!isCompleteId}
                  onClick={handleCopy}
                  className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-[0.99] text-white font-semibold text-sm flex items-center justify-center gap-2 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-emerald-700 disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {copied ? (
                    <Check className="w-4 h-4 shrink-0" />
                  ) : (
                    <Copy className="w-4 h-4 shrink-0" />
                  )}
                  <span>{copied ? 'Copied!' : 'Copy Link'}</span>
                </button>

                <a
                  href={isCompleteId ? generatedUrl : '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-disabled={!isCompleteId}
                  onClick={(e) => {
                    if (!isCompleteId) e.preventDefault();
                  }}
                  className={`w-full min-h-[48px] px-5 py-3 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-900 font-semibold text-sm flex items-center justify-center gap-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-900 whitespace-nowrap ${
                    !isCompleteId ? 'pointer-events-none opacity-45' : ''
                  }`}
                >
                  <span>Test on WhatsApp</span>
                  <ExternalLink className="w-4 h-4 shrink-0" />
                </a>
              </div>

              {isCompleteId && (
                <div className="pt-2 text-xs text-slate-600 flex items-center justify-between gap-2">
                  <span>Want to test the prospect funnel with your 12-digit ID?</span>
                  <button
                    type="button"
                    onClick={() => onNavigate(`/?ref=${encodeURIComponent(memberId)}`)}
                    className="font-medium text-emerald-700 hover:text-emerald-800 underline underline-offset-2 whitespace-nowrap shrink-0"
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
