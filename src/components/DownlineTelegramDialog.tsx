import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Link2,
  RefreshCw,
  ShieldAlert,
  Unlink,
  X,
} from 'lucide-react';
import { copyTextToClipboard } from '../lib/funnel';

export type DerivedTelegramAccountState =
  | 'not_linked'
  | 'verification_pending'
  | 'linked_notifications_disabled'
  | 'linked_notifications_enabled'
  | 'unlinked_or_inactive';

interface TelegramAccountDetail {
  id: number;
  downline_id: number;
  telegram_user_id: string | number;
  telegram_chat_id: string | number;
  telegram_username: string | null;
  status: 'active' | 'blocked' | 'unbound';
  notifications_enabled: boolean;
  opted_out: boolean;
  opted_out_at: string | null;
  opt_out_reason: string | null;
  verified_at: string;
  reactivated_at: string | null;
  unbound_at: string | null;
  created_at: string;
  updated_at: string;
}

interface PendingTokenMeta {
  id: number;
  code_hint: string | null;
  delivery_channel: string | null;
  expires_at: string;
  created_at: string;
  created_by: string;
}

interface AuditEventRow {
  id: number;
  event_type: string;
  actor: string;
  reason_code: string | null;
  created_at: string;
}

interface TelegramConfigSummary {
  configured: boolean;
  valid: boolean;
  botUsername: string | null;
  missingKeys: string[];
  errors: string[];
  warnings: string[];
  verificationTtlMinutes: number;
  notificationsEnabled: boolean;
  globalNotificationsEnabled?: boolean;
  webhookRouteImplemented?: boolean;
  webhookRegistered?: boolean;
  outboundSenderImplemented?: boolean;
  outboundDeliveryActivated: boolean;
  liveVerified?: boolean;
}

interface DownlineTelegramResponse {
  downlineId: number;
  downline: {
    id: number;
    sponsorCode: string | null;
    memberName: string;
    isActive: boolean;
  };
  derivedState: DerivedTelegramAccountState;
  canGenerateLink: boolean;
  canUnlink: boolean;
  canReactivate: boolean;
  account: TelegramAccountDetail | null;
  pendingToken: PendingTokenMeta | null;
  hasHistoricalUnbound: boolean;
  lastUnboundAt: string | null;
  telegramConfig: TelegramConfigSummary;
  auditEvents: AuditEventRow[];
}

interface GeneratedLinkOnce {
  tokenId: number;
  deepLink: string;
  codeHint: string;
  expiresAt: string;
  revokedPreviousCount: number;
}

interface DownlineTelegramDialogProps {
  downlineId: number;
  sponsorCode: string;
  memberName: string;
  token: string;
  onClose: () => void;
  onChanged: () => void;
}

export function getTelegramStateMeta(state: DerivedTelegramAccountState | undefined): {
  label: string;
  compactLabel: string;
  badgeClass: string;
  compactClass: string;
} {
  switch (state) {
    case 'linked_notifications_enabled':
      return {
        label: 'Linked · Notifications Enabled',
        compactLabel: 'TG · On',
        badgeClass:
          'bg-[var(--color-accent-teal)] text-[var(--color-text-inverse)] border-[var(--color-accent-teal)]',
        compactClass:
          'bg-[var(--color-accent-teal)] text-[var(--color-text-inverse)] border-[var(--color-accent-teal)]',
      };
    case 'linked_notifications_disabled':
      return {
        label: 'Linked · Notifications Disabled',
        compactLabel: 'TG · Off',
        badgeClass:
          'bg-[var(--color-bg-surface)] text-[var(--color-accent-teal)] border-[var(--color-accent-teal)]',
        compactClass:
          'bg-[var(--color-bg-surface)] text-[var(--color-accent-teal)] border-[var(--color-accent-teal)]',
      };
    case 'verification_pending':
      return {
        label: 'Verification Pending',
        compactLabel: 'TG · Wait',
        badgeClass:
          'bg-[#fff8d6] text-[var(--color-text-primary)] border-[var(--color-brand-gold-hover)]',
        compactClass:
          'bg-[#fff8d6] text-[var(--color-text-primary)] border-[var(--color-brand-gold-hover)]',
      };
    case 'unlinked_or_inactive':
      return {
        label: 'Unlinked or Inactive',
        compactLabel: 'TG · Inact',
        badgeClass:
          'bg-[var(--color-bg-subtle)] text-[var(--color-text-secondary)] border-[var(--color-border-input)]',
        compactClass:
          'bg-[var(--color-bg-subtle)] text-[var(--color-text-muted)] border-[var(--color-border-input)]',
      };
    case 'not_linked':
    default:
      return {
        label: 'Not Linked',
        compactLabel: 'TG',
        badgeClass:
          'bg-[var(--color-bg-surface)] text-[var(--color-text-muted)] border-[var(--color-border-hairline)]',
        compactClass:
          'bg-[var(--color-bg-surface)] text-[var(--color-text-muted)] border-[var(--color-border-input)]',
      };
  }
}

function formatDateTime(raw: string | null | undefined): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function formatAuditEventLabel(eventType: string): string {
  return eventType.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export default function DownlineTelegramDialog({
  downlineId,
  sponsorCode,
  memberName,
  token,
  onClose,
  onChanged,
}: DownlineTelegramDialogProps) {
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<DownlineTelegramResponse | null>(null);
  const [error, setError] = useState('');
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [mutating, setMutating] = useState<'generate' | 'unlink' | 'reactivate' | null>(null);
  // Plaintext deep link lives strictly in local component memory and is cleared on close.
  const [generatedLink, setGeneratedLink] = useState<GeneratedLinkOnce | null>(null);
  const [copied, setCopied] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/admin/downlines/${downlineId}/telegram`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const json = (await res.json()) as DownlineTelegramResponse & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Could not load Telegram account status.');
      }
      setDetail(json);
    } catch (err) {
      setError((err as Error).message || 'Unable to load Telegram account status.');
    } finally {
      setLoading(false);
    }
  }, [downlineId, token]);

  useEffect(() => {
    setGeneratedLink(null);
    setCopied(false);
    setActionFeedback(null);
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setGeneratedLink(null);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleClose = () => {
    setGeneratedLink(null);
    setCopied(false);
    onClose();
  };

  const handleGenerateLink = async (isReplacement: boolean) => {
    if (
      isReplacement &&
      !window.confirm(
        'Generating a replacement link will immediately invalidate the previous unused verification link. Continue?'
      )
    ) {
      return;
    }

    setMutating('generate');
    setActionFeedback(null);
    setCopied(false);
    try {
      const res = await fetch(`/api/admin/downlines/${downlineId}/telegram/verification-token`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({ deliveryChannel: 'admin_copied' }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        tokenId?: number;
        deepLink?: string | null;
        codeHint?: string;
        expiresAt?: string;
        revokedPreviousCount?: number;
        error?: string;
      };
      if (!res.ok || !json.deepLink) {
        throw new Error(json.error || 'Could not generate Telegram verification link.');
      }
      setGeneratedLink({
        tokenId: json.tokenId ?? 0,
        deepLink: json.deepLink,
        codeHint: json.codeHint || '',
        expiresAt: json.expiresAt || '',
        revokedPreviousCount: json.revokedPreviousCount ?? 0,
      });
      setActionFeedback({
        type: 'success',
        message:
          (json.revokedPreviousCount ?? 0) > 0
            ? `Replacement verification link issued. Invalidated ${json.revokedPreviousCount} previous unused link(s).`
            : 'Single-use verification link generated. Copy and share it privately with this leader.',
      });
      await loadDetail();
      onChanged();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: (err as Error).message || 'Failed to generate verification link.',
      });
    } finally {
      setMutating(null);
    }
  };

  const handleCopyLink = async () => {
    if (!generatedLink?.deepLink) return;
    const ok = await copyTextToClipboard(generatedLink.deepLink);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } else {
      setActionFeedback({
        type: 'error',
        message: 'Could not copy automatically. Select the link text and copy manually.',
      });
    }
  };

  const handleUnlink = async () => {
    if (
      !window.confirm(
        `Unlink the Telegram account for ${sponsorCode}${memberName ? ` (${memberName})` : ''}? Re-linking later will require a fresh verification link.`
      )
    ) {
      return;
    }
    setMutating('unlink');
    setActionFeedback(null);
    try {
      const res = await fetch(`/api/admin/downlines/${downlineId}/telegram/unlink`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({ reasonCode: 'ADMIN_UNLINKED' }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Could not unlink Telegram account.');
      }
      setGeneratedLink(null);
      setActionFeedback({
        type: 'success',
        message: 'Telegram account unlinked. Historical audit logs are preserved.',
      });
      await loadDetail();
      onChanged();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: (err as Error).message || 'Failed to unlink Telegram account.',
      });
    } finally {
      setMutating(null);
    }
  };

  const handleReactivate = async () => {
    if (
      !window.confirm(
        `Reactivate the linked Telegram account for ${sponsorCode}? Notifications will remain disabled and any leader opt-out will be preserved until the leader opts in via Telegram.`
      )
    ) {
      return;
    }
    setMutating('reactivate');
    setActionFeedback(null);
    try {
      const res = await fetch(`/api/admin/downlines/${downlineId}/telegram/reactivate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        preservedOptOut?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Could not reactivate Telegram account.');
      }
      setActionFeedback({
        type: 'success',
        message: json.preservedOptOut
          ? 'Account reactivated. Leader opt-out remains preserved and notifications stay disabled.'
          : 'Account reactivated. Notifications remain disabled until the leader opts in via Telegram.',
      });
      await loadDetail();
      onChanged();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: (err as Error).message || 'Failed to reactivate Telegram account.',
      });
    } finally {
      setMutating(null);
    }
  };

  const stateMeta = getTelegramStateMeta(detail?.derivedState);
  const botUsernameReady = Boolean(detail?.telegramConfig.botUsername);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dl-tg-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto bg-[var(--color-bg-surface)] border-2 border-[var(--color-brand-black)] rounded-none shadow-none">
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3
                id="dl-tg-dialog-title"
                className="text-base font-bold text-[var(--color-text-primary)]"
              >
                Telegram Account · {sponsorCode}
              </h3>
              {detail && (
                <span
                  className={`inline-block border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.06em] rounded-none ${stateMeta.badgeClass}`}
                >
                  {stateMeta.label}
                </span>
              )}
            </div>
            <p className="text-xs text-[var(--color-text-muted)] mt-0.5 truncate">
              {memberName || 'Unnamed Downline Leader'} · Downline ID #{downlineId}
              {detail && !detail.downline.isActive ? ' · Downline Inactive' : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Telegram account dialog"
            className="p-1.5 border border-[var(--color-border-hairline)] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-subtle)] rounded-none cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* Stage 3 status notice */}
          <div className="border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] px-3.5 py-2.5 text-xs text-[var(--color-text-secondary)]">
            <strong className="text-[var(--color-text-primary)]">Telegram Status:</strong>{' '}
            {detail?.telegramConfig.outboundDeliveryActivated
              ? 'Bot configuration is valid and global DL notifications are enabled.'
              : 'Automated outbound DL notifications are currently paused until bot configuration, webhook verification, and TELEGRAM_DL_NOTIFICATIONS_ENABLED=true are completed.'}{' '}
            DL Telegram preferences are independent from Lead WhatsApp consent, and blocked jobs
            are never auto-requeued.
          </div>

          {actionFeedback && (
            <div
              role="status"
              className={`border px-3.5 py-2.5 text-xs font-medium rounded-none ${
                actionFeedback.type === 'success'
                  ? 'border-[var(--color-accent-teal)] bg-[#eef5f5] text-[var(--color-accent-teal)]'
                  : 'border-[var(--color-error)] bg-red-50 text-[var(--color-error)]'
              }`}
            >
              {actionFeedback.message}
            </div>
          )}

          {loading ? (
            <div className="py-10 text-center text-xs text-[var(--color-text-muted)]">
              Loading Telegram account details...
            </div>
          ) : error ? (
            <div className="border border-[var(--color-error)] bg-red-50 px-4 py-3 text-xs text-[var(--color-error)] flex items-center justify-between gap-3">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void loadDetail()}
                className="px-2.5 py-1 border border-[var(--color-error)] font-bold uppercase tracking-[0.06em] rounded-none cursor-pointer shrink-0"
              >
                Retry
              </button>
            </div>
          ) : detail ? (
            <>
              {/* Configuration warning if bot username missing */}
              {!botUsernameReady && (
                <div className="border border-[var(--color-error)] bg-red-50 px-3.5 py-3 text-xs text-[var(--color-error)] flex items-start gap-2.5">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold uppercase tracking-[0.05em]">
                      Telegram Bot Configuration Incomplete
                    </div>
                    <p className="mt-0.5">
                      Verification links cannot be generated until a valid{' '}
                      <code className="font-mono">TELEGRAM_BOT_USERNAME</code> is configured on the
                      server.
                      {detail.telegramConfig.missingKeys.length > 0
                        ? ` Missing: ${detail.telegramConfig.missingKeys.join(', ')}.`
                        : ''}
                    </p>
                  </div>
                </div>
              )}

              {/* Bound account panel */}
              {detail.account ? (
                <section className="border border-[var(--color-border-hairline)] p-4 space-y-3 rounded-none">
                  <h4 className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)]">
                    Bound Telegram Account
                  </h4>

                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Account Status</dt>
                      <dd className="font-semibold uppercase text-[var(--color-text-primary)] mt-0.5">
                        {detail.account.status}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Notification Preference</dt>
                      <dd className="font-semibold text-[var(--color-text-primary)] mt-0.5">
                        {detail.account.opted_out
                          ? 'Opted Out by Leader'
                          : detail.account.notifications_enabled
                            ? detail.telegramConfig.outboundDeliveryActivated
                              ? 'Enabled'
                              : 'Enabled (Global Delivery Paused)'
                            : 'Disabled (Default)'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Telegram User ID</dt>
                      <dd className="font-mono tabular-nums text-[var(--color-text-primary)] mt-0.5">
                        {String(detail.account.telegram_user_id)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Private Chat ID</dt>
                      <dd className="font-mono tabular-nums text-[var(--color-text-primary)] mt-0.5">
                        {String(detail.account.telegram_chat_id)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Username Snapshot</dt>
                      <dd className="text-[var(--color-text-primary)] mt-0.5">
                        {detail.account.telegram_username
                          ? `@${detail.account.telegram_username} (display only)`
                          : 'Not provided'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--color-text-muted)]">Verified At</dt>
                      <dd className="text-[var(--color-text-primary)] mt-0.5">
                        {formatDateTime(detail.account.verified_at)}
                      </dd>
                    </div>
                    {detail.account.opted_out && (
                      <div className="sm:col-span-2 border-t border-[var(--color-border-hairline)] pt-2">
                        <dt className="text-[var(--color-text-muted)]">Opt-out Record</dt>
                        <dd className="text-[var(--color-text-secondary)] mt-0.5">
                          Opted out {formatDateTime(detail.account.opted_out_at)}
                          {detail.account.opt_out_reason
                            ? ` · Reason: ${detail.account.opt_out_reason}`
                            : ''}
                          . Administrators cannot override a leader opt-out.
                        </dd>
                      </div>
                    )}
                    {detail.account.reactivated_at && (
                      <div>
                        <dt className="text-[var(--color-text-muted)]">Last Reactivated</dt>
                        <dd className="text-[var(--color-text-primary)] mt-0.5">
                          {formatDateTime(detail.account.reactivated_at)}
                        </dd>
                      </div>
                    )}
                  </dl>

                  {detail.account.status === 'active' && detail.account.opted_out && (
                    <div className="flex items-start gap-2 border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] px-3 py-2 text-[11px] text-[var(--color-text-secondary)]">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>
                        This leader has opted out of Telegram notifications. An administrator cannot
                        re-enable notifications; the leader must opt back in inside their private
                        Telegram bot conversation using <code className="font-mono">/enable</code>.
                      </span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    {detail.canReactivate && (
                      <button
                        type="button"
                        disabled={mutating !== null}
                        onClick={() => void handleReactivate()}
                        className="min-h-[38px] px-3.5 py-1.5 rounded-none border-2 border-[var(--color-accent-teal)] bg-[var(--color-accent-teal)] hover:opacity-90 text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.06em] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>
                          {mutating === 'reactivate' ? 'Reactivating...' : 'Reactivate Account'}
                        </span>
                      </button>
                    )}
                    {detail.canUnlink && (
                      <button
                        type="button"
                        disabled={mutating !== null}
                        onClick={() => void handleUnlink()}
                        className="min-h-[38px] px-3.5 py-1.5 rounded-none border border-[var(--color-error)] bg-[var(--color-bg-surface)] hover:bg-red-50 text-[var(--color-error)] text-xs font-bold uppercase tracking-[0.06em] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <Unlink className="w-3.5 h-3.5" />
                        <span>{mutating === 'unlink' ? 'Unlinking...' : 'Unlink Account'}</span>
                      </button>
                    )}
                  </div>
                </section>
              ) : (
                /* Verification link onboarding panel */
                <section className="border border-[var(--color-border-hairline)] p-4 space-y-3 rounded-none">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)]">
                      Onboarding Verification Link
                    </h4>
                    {detail.telegramConfig.botUsername && (
                      <span className="font-mono text-[11px] text-[var(--color-text-muted)]">
                        @{detail.telegramConfig.botUsername}
                      </span>
                    )}
                  </div>

                  {!detail.downline.isActive && (
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      This downline is currently inactive. Re-enable the downline before issuing a
                      Telegram verification link.
                    </p>
                  )}

                  {detail.hasHistoricalUnbound && (
                    <p className="text-xs text-[var(--color-text-secondary)] border-l-2 border-[var(--color-border-input)] pl-2.5">
                      Previously linked account was unlinked
                      {detail.lastUnboundAt ? ` on ${formatDateTime(detail.lastUnboundAt)}` : ''}.
                      Unbound accounts cannot be reactivated; generate a fresh single-use link to
                      re-verify ownership.
                    </p>
                  )}

                  {detail.pendingToken && (
                    <div className="border border-[var(--color-brand-gold-hover)] bg-[#fff8d6] px-3 py-2.5 text-xs text-[var(--color-text-primary)] space-y-0.5">
                      <div className="font-bold">Active Pending Verification Link</div>
                      <div>
                        Hint: <code className="font-mono">{detail.pendingToken.code_hint || '—'}</code>{' '}
                        · Expires: <strong>{formatDateTime(detail.pendingToken.expires_at)}</strong>
                      </div>
                      <div className="text-[11px] text-[var(--color-text-secondary)]">
                        Issued {formatDateTime(detail.pendingToken.created_at)}. Plaintext tokens are
                        never stored on the server.
                      </div>
                    </div>
                  )}

                  {generatedLink && (
                    <div className="border-2 border-[var(--color-brand-black)] bg-[var(--color-bg-canvas)] p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-[11px] font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">
                        <span>One-Time Link (Shown Once Only)</span>
                        <span className="font-mono font-normal">
                          Expires {formatDateTime(generatedLink.expiresAt)}
                        </span>
                      </div>
                      <div className="flex items-stretch gap-2">
                        <input
                          type="text"
                          readOnly
                          value={generatedLink.deepLink}
                          onFocus={(e) => e.currentTarget.select()}
                          aria-label="Telegram one-time verification link"
                          className="flex-1 min-w-0 px-2.5 py-2 border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] font-mono text-xs text-[var(--color-text-primary)] rounded-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleCopyLink()}
                          className="px-3 py-2 border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.06em] inline-flex items-center gap-1.5 rounded-none cursor-pointer shrink-0"
                        >
                          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{copied ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                      <p className="text-[11px] text-[var(--color-text-secondary)]">
                        Code hint: <code className="font-mono">{generatedLink.codeHint}</code>. This
                        link expires automatically and can only be redeemed once in a private chat
                        with the bot. It is cleared from browser memory when you close this dialog.
                      </p>
                    </div>
                  )}

                  {detail.canGenerateLink && (
                    <div className="flex flex-wrap items-center gap-2.5 pt-1">
                      <button
                        type="button"
                        disabled={mutating !== null || !botUsernameReady}
                        onClick={() => void handleGenerateLink(Boolean(detail.pendingToken))}
                        className="min-h-[40px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Link2 className="w-3.5 h-3.5" />
                        <span>
                          {mutating === 'generate'
                            ? 'Generating...'
                            : detail.pendingToken
                              ? 'Generate Replacement Link'
                              : 'Generate Verification Link'}
                        </span>
                      </button>
                      <span className="text-[11px] text-[var(--color-text-muted)]">
                        Valid for {detail.telegramConfig.verificationTtlMinutes} minutes
                      </span>
                    </div>
                  )}
                </section>
              )}

              {/* Recent Audit Events */}
              <section className="border border-[var(--color-border-hairline)] p-4 space-y-2.5 rounded-none">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)]">
                    Recent Telegram Audit Activity ({detail.auditEvents.length})
                  </h4>
                  <button
                    type="button"
                    onClick={() => void loadDetail()}
                    className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] cursor-pointer"
                  >
                    Refresh
                  </button>
                </div>
                {detail.auditEvents.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-muted)]">
                    No Telegram audit events recorded for this downline yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-[var(--color-border-hairline)] max-h-48 overflow-y-auto text-xs">
                    {detail.auditEvents.slice(0, 15).map((ev) => (
                      <li key={ev.id} className="py-1.5 flex items-baseline justify-between gap-3">
                        <div className="min-w-0">
                          <span className="font-semibold text-[var(--color-text-primary)]">
                            {formatAuditEventLabel(ev.event_type)}
                          </span>{' '}
                          <span className="text-[var(--color-text-muted)]">
                            ({ev.actor}
                            {ev.reason_code ? ` · ${ev.reason_code}` : ''})
                          </span>
                        </div>
                        <span className="text-[11px] text-[var(--color-text-muted)] tabular-nums shrink-0">
                          {formatDateTime(ev.created_at)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
