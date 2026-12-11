import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';

export interface CalIdBookingProps {
  calLink?: string;
  height?: number;
  theme?: 'system' | 'light' | 'dark';
  brandColor?: string;
  name?: string;
  email?: string;
  notes?: string;
  title?: string;
  onInteraction?: () => void;
}

/**
 * Renders the Cal ID scheduler inside an isolated same-origin embed document so
 * its `window.Cal` global never collides with `@calcom/embed-react`.
 */
export default function CalIdBooking({
  calLink = 'rajivmehta/bizopp-meeting',
  height = 640,
  theme = 'light',
  brandColor = '#111111',
  name,
  email,
  notes,
  title = 'Personal 1-on-1 Meeting Scheduler (Cal ID)',
  onInteraction,
}: CalIdBookingProps) {
  const embedId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onInteractionRef = useRef(onInteraction);
  const [frameHeight, setFrameHeight] = useState(height);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    onInteractionRef.current = onInteraction;
  }, [onInteraction]);

  const cleanCalLink = calLink.trim().replace(/^\/+|\/+$/g, '') || 'rajivmehta/bizopp-meeting';
  const publicUrl = useMemo(() => {
    const base = `https://cal.id/${cleanCalLink}`;
    const qs = new URLSearchParams();
    if (name?.trim()) qs.set('name', name.trim());
    if (email?.trim()) qs.set('email', email.trim());
    if (notes?.trim()) qs.set('notes', notes.trim());
    const queryStr = qs.toString();
    return queryStr ? `${base}?${queryStr}` : base;
  }, [cleanCalLink, name, email, notes]);

  const iframeSrc = useMemo(() => {
    const qs = new URLSearchParams({
      embedId,
      calLink: cleanCalLink,
      height: String(height),
      brandColor,
      theme,
    });
    if (name?.trim()) qs.set('name', name.trim());
    if (email?.trim()) qs.set('email', email.trim());
    if (notes?.trim()) qs.set('notes', notes.trim());
    return `/cal-id-embed.html?${qs.toString()}`;
  }, [embedId, cleanCalLink, height, brandColor, theme, name, email, notes]);

  useEffect(() => {
    setFrameHeight(height);
    setReady(false);
    setLoadError(false);
  }, [iframeSrc, height]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as
        | { type?: string; embedId?: string; height?: number }
        | null
        | undefined;
      if (!data || data.embedId !== embedId) return;

      if (data.type === 'cal_id_ready') {
        setReady(true);
      } else if (data.type === 'cal_id_error') {
        setLoadError(true);
        setReady(true);
      } else if (
        data.type === 'cal_id_resize' &&
        typeof data.height === 'number' &&
        Number.isFinite(data.height)
      ) {
        setFrameHeight(Math.max(height, Math.min(1600, Math.round(data.height))));
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [embedId, height]);

  // Detect clicks inside the cross-origin nested Cal ID iframe via window focus transfer
  useEffect(() => {
    const handleWindowBlur = () => {
      if (document.activeElement === iframeRef.current) {
        onInteractionRef.current?.();
      }
    };
    window.addEventListener('blur', handleWindowBlur);
    return () => window.removeEventListener('blur', handleWindowBlur);
  }, []);

  if (loadError) {
    return (
      <div className="rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-canvas)] p-4 sm:p-5 space-y-3 text-sm text-[var(--color-text-primary)] shadow-none">
        <p className="font-semibold">Open the Personal 1-on-1 Scheduler</p>
        <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
          The embedded Cal ID calendar could not be loaded on your current connection. You can book
          your personal one-to-one meeting directly using the link below.
        </p>
        <a
          href={publicUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={onInteraction}
          className="inline-flex items-center gap-2 min-h-[42px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.1em] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 whitespace-nowrap"
        >
          <span>Open Cal ID Scheduler</span>
          <ExternalLink className="w-3.5 h-3.5 shrink-0" />
        </a>
      </div>
    );
  }

  return (
    <div className="relative w-full" onPointerDown={onInteraction}>
      {!ready && (
        <div
          className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[var(--color-bg-surface)]/95 text-xs text-[var(--color-text-muted)] rounded-none"
          aria-live="polite"
        >
          <Loader2 className="w-5 h-5 animate-spin text-[var(--color-brand-black)]" />
          <span>Loading personal 1-on-1 calendar…</span>
        </div>
      )}
      <iframe
        ref={iframeRef}
        src={iframeSrc}
        title={title}
        style={{ width: '100%', height: `${frameHeight}px`, minHeight: `${height}px`, border: 0 }}
        className="w-full rounded-none bg-[var(--color-bg-surface)]"
        allow="clipboard-write"
      />
    </div>
  );
}
