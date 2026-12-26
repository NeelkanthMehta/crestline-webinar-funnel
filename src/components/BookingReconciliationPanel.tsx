import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldCheck,
  X,
  ChevronLeft,
  ChevronRight,
  Info,
} from 'lucide-react';

export type PermittedAction =
  | 'finalize_local'
  | 'mark_confirmed_with_evidence'
  | 'requeue_recovery'
  | 'reevaluate';

export interface BookingReconciliationItem {
  id: number;
  provider: string;
  providerLabel: 'Webinar.gg' | 'Cal.id';
  deliveryId: string;
  eventType: string;
  category: string;
  summaryBucket: 'pending' | 'needs_attention' | 'resolved';
  statusLabel: string;
  state: string;
  maskedPhone: string;
  refId: string | null;
  attempts: number;
  leadId: number | null;
  webinarId: string | null;
  bookingUid: string | null;
  rescheduleUid: string | null;
  appointmentStart: string | null;
  attendeeNameHint: string | null;
  routeMode: string | null;
  hasAuthoritativeUrl: boolean;
  hasJoinToken: boolean;
  verificationSource: 'provider_verified' | 'admin_attested' | 'system' | null;
  externalBookingRef: string | null;
  manualReconciliation: boolean;
  canAutoRecover: boolean;
  requiresManualReview: boolean;
  permittedActions: PermittedAction[];
  confirmationBlockedReason: string | null;
  explanation: string;
  evidenceToCheck: string;
  escalationGuidance: string;
  reasonCode: string | null;
  evidenceRef: string | null;
  errorDetails: string | null;
  adminAuditCount: number;
  lastAdminAudit: {
    action: string;
    verificationSource: 'provider_verified' | 'admin_attested' | 'system';
    reasonCode: string;
    createdAtIso: string;
  } | null;
  updatedAtIso: string;
  receivedAt: string;
  processedAt: string | null;
}

interface ReconciliationListResponse {
  items: BookingReconciliationItem[];
  pageCount: number;
  totalMatching: number;
  limit: number;
  offset: number;
  providerFilter: string;
  statusFilter: string;
  totals: {
    pending: number;
    needsAttention: number;
    resolved: number;
    total: number;
  };
}

interface BookingReconciliationPanelProps {
  token: string;
  onUnauthorized?: () => void;
}

const PAGE_LIMIT = 25;

function formatIstDateTime(raw: string | null | undefined): string {
  if (!raw) return 'Not available';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Not available';
  return (
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(date) + ' IST'
  );
}

function getBucketBadge(item: BookingReconciliationItem): {
  label: string;
  className: string;
  icon: React.ReactNode;
} {
  if (item.summaryBucket === 'needs_attention') {
    return {
      label: 'Manual review required',
      className: 'border-amber-700 bg-amber-50 text-amber-900',
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />,
    };
  }
  if (item.summaryBucket === 'resolved') {
    return {
      label: 'Resolved',
      className: 'border-[var(--color-accent-teal)] bg-teal-50 text-[var(--color-accent-teal)]',
      icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />,
    };
  }
  return {
    label: 'Automatic recovery pending',
    className: 'border-[var(--color-border-strong)] bg-[var(--color-bg-subtle)] text-[var(--color-text-primary)]',
    icon: <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />,
  };
}

function isPlaceholderEvidence(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  return [
    'ok',
    'yes',
    'done',
    'test',
    'confirmed',
    'confirm',
    'verified',
    'check',
    'checked',
    'na',
    'n/a',
    'none',
    'true',
    'manual',
    'admin',
  ].includes(cleaned);
}

export default function BookingReconciliationPanel({
  token,
  onUnauthorized,
}: BookingReconciliationPanelProps) {
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('active');
  const [offset, setOffset] = useState<number>(0);

  const [items, setItems] = useState<BookingReconciliationItem[]>([]);
  const [totals, setTotals] = useState({ pending: 0, needsAttention: 0, resolved: 0, total: 0 });
  const [totalMatching, setTotalMatching] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [listError, setListError] = useState<string>('');
  const [bannerFeedback, setBannerFeedback] = useState<{
    kind: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  // Selected review item state
  const [selectedItem, setSelectedItem] = useState<BookingReconciliationItem | null>(null);
  const [externalBookingRef, setExternalBookingRef] = useState<string>('');
  const [evidenceRef, setEvidenceRef] = useState<string>('');
  const [attestedAccept, setAttestedAccept] = useState<boolean>(false);
  const [confirmStep, setConfirmStep] = useState<'edit' | 'confirm_accept'>('edit');

  const [actionBusy, setActionBusy] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string>('');
  const [staleConflict, setStaleConflict] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const loadList = useCallback(
    async (opts?: { nextOffset?: number; nextProvider?: string; nextStatus?: string }) => {
      const targetOffset = opts?.nextOffset ?? offset;
      const targetProvider = opts?.nextProvider ?? providerFilter;
      const targetStatus = opts?.nextStatus ?? statusFilter;
      setLoading(true);
      setListError('');
      try {
        const params = new URLSearchParams({
          provider: targetProvider,
          status: targetStatus,
          limit: String(PAGE_LIMIT),
          offset: String(targetOffset),
        });
        const res = await fetch(`/api/admin/booking-reconciliation?${params.toString()}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          cache: 'no-store',
        });
        if (res.status === 401) {
          onUnauthorized?.();
          throw new Error('Your administrator session has expired. Please sign in again.');
        }
        const data = (await res.json().catch(() => ({}))) as Partial<ReconciliationListResponse> & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || 'Could not load booking reconciliation records.');
        }
        setItems(Array.isArray(data.items) ? data.items : []);
        setTotalMatching(typeof data.totalMatching === 'number' ? data.totalMatching : 0);
        if (data.totals) {
          setTotals(data.totals);
        }
      } catch (err) {
        setListError((err as Error).message || 'Could not load booking reconciliation records.');
      } finally {
        setLoading(false);
      }
    },
    [token, offset, providerFilter, statusFilter, onUnauthorized]
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedItem) return;
    closeButtonRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        setSelectedItem(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedItem]);

  const openReview = (item: BookingReconciliationItem) => {
    setSelectedItem(item);
    // Do NOT pre-fill externalBookingRef with webinarId (an occurrence ID is not a prospect-specific booking ID).
    setExternalBookingRef(item.externalBookingRef || '');
    setEvidenceRef('');
    setAttestedAccept(false);
    setConfirmStep('edit');
    setActionError('');
    setStaleConflict(false);
  };

  const closeReview = () => {
    if (submittingRef.current) return;
    setSelectedItem(null);
    setActionError('');
    setStaleConflict(false);
  };

  const submitResolution = async (payload: Record<string, unknown>, successMessage: string) => {
    if (!selectedItem || submittingRef.current) return;
    submittingRef.current = true;
    setActionBusy(true);
    setActionError('');
    setStaleConflict(false);
    setBannerFeedback(null);

    try {
      const res = await fetch(`/api/admin/booking-reconciliation/${selectedItem.id}/resolve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({
          ...payload,
          provider: selectedItem.provider,
          expectedState: selectedItem.state,
          expectedUpdatedAtIso: selectedItem.updatedAtIso,
        }),
      });

      if (res.status === 401) {
        onUnauthorized?.();
        setActionError('Your administrator session has expired. Please sign in again.');
        return;
      }

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        outcome?: string;
        item?: BookingReconciliationItem;
      };

      if (res.status === 409 && (data.code === 'STALE_STATE_CONFLICT' || data.code === 'ALREADY_RESOLVED')) {
        setStaleConflict(true);
        setActionError(
          data.error ||
            'This record changed in the background. Please refresh to view the latest status.'
        );
        if (data.item) {
          setSelectedItem(data.item);
        }
        await loadList();
        return;
      }

      if (!res.ok) {
        // Preserve form fields on recoverable error; never show false success.
        setActionError(data.error || 'Resolution failed. The record was not marked completed.');
        setConfirmStep('edit');
        if (data.item) {
          setSelectedItem(data.item);
        }
        return;
      }

      if (payload.action === 'reevaluate' && !data.ok) {
        setActionError(
          data.outcome === 'conflict' || data.outcome === 'ambiguous'
            ? 'Identifiers are still unclear or conflicting. Escalate to technical support; no booking was overwritten.'
            : 'No matching prospect was found yet using authoritative booking ID or phone number.'
        );
        if (data.item) {
          setSelectedItem(data.item);
        }
        await loadList();
        return;
      }

      if (!data.ok) {
        setActionError(data.error || 'The backend did not confirm completion.');
        setConfirmStep('edit');
        return;
      }

      setBannerFeedback({ kind: 'success', text: successMessage });
      if (data.item) {
        setSelectedItem(data.item);
      } else {
        setSelectedItem(null);
      }
      setConfirmStep('edit');
      await loadList();
    } catch {
      setActionError('Network error while contacting the server. No completion has been confirmed.');
      setConfirmStep('edit');
    } finally {
      submittingRef.current = false;
      setActionBusy(false);
    }
  };

  const trimmedExtRef = externalBookingRef.trim();
  const trimmedEvidence = evidenceRef.trim();
  const extRefValid = trimmedExtRef.length === 0 || trimmedExtRef.length >= 4;
  const acceptEvidenceValid =
    Boolean(selectedItem?.webinarId) &&
    extRefValid &&
    trimmedEvidence.length >= 6 &&
    !isPlaceholderEvidence(trimmedEvidence) &&
    attestedAccept;

  const acceptDisabledReason = !selectedItem
    ? ''
    : selectedItem.confirmationBlockedReason
      ? selectedItem.confirmationBlockedReason
      : !selectedItem.webinarId
        ? 'Webinar occurrence ID is missing from this record; local confirmation is blocked.'
        : !extRefValid
          ? 'If supplied, the external booking or invitee reference must be at least 4 characters.'
          : trimmedEvidence.length < 6 || isPlaceholderEvidence(trimmedEvidence)
            ? 'Enter a meaningful evidence reference (at least 6 characters, not a placeholder such as "ok" or "confirmed").'
            : !attestedAccept
              ? 'Check the box confirming you independently verified this prospect in Webinar.gg.'
              : '';

  const currentPage = Math.floor(offset / PAGE_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(totalMatching / PAGE_LIMIT));

  return (
    <div className="space-y-6">
      {/* Header */}
      <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="space-y-1">
            <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)]">
              Operations &amp; Safeguards
            </p>
            <h2 className="text-2xl font-bold text-[var(--color-text-primary)]">
              Booking Reconciliation
            </h2>
            <p className="text-sm text-[var(--color-text-secondary)] max-w-2xl">
              Review pending or unclear Webinar.gg and Cal.id bookings safely. Uncertain external
              bookings are never automatically resent, and no booking is marked confirmed without
              verified evidence.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadList()}
            disabled={loading}
            className="min-h-[40px] px-4 py-2 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] hover:bg-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] hover:text-[var(--color-text-inverse)] inline-flex items-center gap-2 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </section>

      {/* Summary Indicators (explicitly distinguish totals from current page) */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4" aria-label="Booking reconciliation summary">
        <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
          <p className="text-xs font-semibold text-[var(--color-text-muted)]">
            Pending automatic recovery
          </p>
          <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
            {totals.pending}
          </p>
          <p className="text-xs text-[var(--color-text-muted)]">
            Total across selected provider filter
          </p>
        </div>
        <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
          <p className="text-xs font-semibold text-[var(--color-text-muted)]">Needs attention</p>
          <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
            {totals.needsAttention}
          </p>
          <p className="text-xs text-[var(--color-text-muted)]">
            Manual verification required (no auto-retry)
          </p>
        </div>
        <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
          <p className="text-xs font-semibold text-[var(--color-text-muted)]">Resolved</p>
          <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
            {totals.resolved}
          </p>
          <p className="text-xs text-[var(--color-text-muted)]">
            Reconciled, closed, or erased records
          </p>
        </div>
      </section>

      {bannerFeedback && (
        <div
          role={bannerFeedback.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={`rounded-none border px-4 py-3 text-sm ${
            bannerFeedback.kind === 'success'
              ? 'border-[var(--color-accent-teal)] bg-teal-50 text-[var(--color-accent-teal)]'
              : bannerFeedback.kind === 'warning'
                ? 'border-amber-700 bg-amber-50 text-amber-900'
                : 'border-[var(--color-error)] bg-red-50 text-[var(--color-error)]'
          }`}
        >
          {bannerFeedback.text}
        </div>
      )}

      {/* Filters & Pagination Header */}
      <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
        <div className="p-4 border-b border-[var(--color-border-hairline)] flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-xs font-semibold text-[var(--color-text-secondary)] flex items-center gap-2">
              <span>Provider</span>
              <select
                aria-label="Filter by booking provider"
                value={providerFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  setProviderFilter(next);
                  setOffset(0);
                  void loadList({ nextProvider: next, nextOffset: 0 });
                }}
                className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)]"
              >
                <option value="all">All providers</option>
                <option value="webinar_gg_op">Webinar.gg</option>
                <option value="cal_id">Cal.id</option>
              </select>
            </label>

            <label className="text-xs font-semibold text-[var(--color-text-secondary)] flex items-center gap-2">
              <span>Status</span>
              <select
                aria-label="Filter by booking status"
                value={statusFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  setStatusFilter(next);
                  setOffset(0);
                  void loadList({ nextStatus: next, nextOffset: 0 });
                }}
                className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)]"
              >
                <option value="active">Needs attention &amp; pending</option>
                <option value="needs_attention">Needs attention</option>
                <option value="pending">Pending automatic recovery</option>
                <option value="resolved">Resolved</option>
                <option value="all">All records</option>
              </select>
            </label>
          </div>

          <p className="text-xs text-[var(--color-text-muted)] tabular-nums" aria-live="polite">
            Showing {items.length} on this page · {totalMatching} matching of {totals.total} total
          </p>
        </div>

        {/* Error State */}
        {listError && (
          <div role="alert" className="p-4 border-b border-[var(--color-border-hairline)] bg-red-50 text-sm text-[var(--color-error)]">
            {listError}
          </div>
        )}

        {/* Loading State */}
        {loading && items.length === 0 ? (
          <div className="p-8 text-center text-sm text-[var(--color-text-muted)]" role="status">
            Loading booking reconciliation records...
          </div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <ShieldCheck className="w-7 h-7 mx-auto text-[var(--color-accent-teal)]" aria-hidden="true" />
            <p className="text-sm font-semibold text-[var(--color-text-primary)]">
              No records match the current filter
            </p>
            <p className="text-xs text-[var(--color-text-muted)]">
              Switch the status filter to inspect resolved records or click Refresh to check again.
            </p>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                    <th className="py-2.5 px-4 font-bold">Provider</th>
                    <th className="py-2.5 px-3 font-bold">Reference</th>
                    <th className="py-2.5 px-3 font-bold">Session / Appointment</th>
                    <th className="py-2.5 px-3 font-bold">Prospect</th>
                    <th className="py-2.5 px-3 font-bold">Status</th>
                    <th className="py-2.5 px-3 font-bold">Handling</th>
                    <th className="py-2.5 px-3 font-bold">Last Update</th>
                    <th className="py-2.5 px-4 font-bold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--color-border-hairline)]">
                  {items.map((item) => {
                    const badge = getBucketBadge(item);
                    return (
                      <tr key={item.id} className="hover:bg-[var(--color-bg-canvas)]">
                        <td className="py-3 px-4 font-semibold text-[var(--color-text-primary)]">
                          {item.providerLabel}
                        </td>
                        <td className="py-3 px-3 font-mono text-[var(--color-text-primary)]">
                          #{item.id}
                          {item.refId ? (
                            <span className="block text-[11px] text-[var(--color-text-muted)] truncate max-w-[140px]">
                              {item.refId}
                            </span>
                          ) : null}
                        </td>
                        <td className="py-3 px-3 text-[var(--color-text-secondary)] tabular-nums">
                          {formatIstDateTime(item.appointmentStart)}
                        </td>
                        <td className="py-3 px-3 text-[var(--color-text-secondary)]">
                          <span className="font-mono">{item.maskedPhone || 'Hidden'}</span>
                          {item.attendeeNameHint ? (
                            <span className="block text-[11px] text-[var(--color-text-muted)]">
                              Hint: {item.attendeeNameHint}
                            </span>
                          ) : null}
                        </td>
                        <td className="py-3 px-3 font-semibold text-[var(--color-text-primary)]">
                          {item.statusLabel}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2 py-1 border rounded-none text-[11px] font-semibold ${badge.className}`}
                          >
                            {badge.icon}
                            <span>{badge.label}</span>
                          </span>
                        </td>
                        <td className="py-3 px-3 text-[var(--color-text-muted)] tabular-nums">
                          {formatIstDateTime(item.updatedAtIso)}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => openReview(item)}
                            className="min-h-[34px] px-3 py-1 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] hover:bg-[var(--color-brand-black)] text-[11px] font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] hover:text-[var(--color-text-inverse)] transition-colors cursor-pointer"
                          >
                            Review
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="md:hidden divide-y divide-[var(--color-border-hairline)]">
              {items.map((item) => {
                const badge = getBucketBadge(item);
                return (
                  <article key={item.id} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)]">
                          {item.providerLabel} · #{item.id}
                        </p>
                        <p className="text-sm font-bold text-[var(--color-text-primary)] mt-0.5">
                          {item.statusLabel}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => openReview(item)}
                        className="min-h-[36px] px-3 py-1 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] cursor-pointer shrink-0"
                      >
                        Review
                      </button>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-1 border rounded-none text-[11px] font-semibold ${badge.className}`}
                    >
                      {badge.icon}
                      <span>{badge.label}</span>
                    </span>
                    <dl className="grid grid-cols-2 gap-2 text-xs text-[var(--color-text-secondary)]">
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-muted)]">Reference</dt>
                        <dd className="font-mono break-all">{item.refId || `#${item.id}`}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-muted)]">Prospect</dt>
                        <dd className="font-mono">{item.maskedPhone || 'Hidden'}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-muted)]">Session Date</dt>
                        <dd className="tabular-nums">{formatIstDateTime(item.appointmentStart)}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-muted)]">Updated</dt>
                        <dd className="tabular-nums">{formatIstDateTime(item.updatedAtIso)}</dd>
                      </div>
                    </dl>
                  </article>
                );
              })}
            </div>
          </>
        )}

        {/* Bounded Pagination */}
        <div className="p-3.5 border-t border-[var(--color-border-hairline)] flex items-center justify-between gap-2 text-xs">
          <span className="text-[var(--color-text-muted)] tabular-nums">
            Page {currentPage} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading || offset === 0}
              onClick={() => {
                const next = Math.max(0, offset - PAGE_LIMIT);
                setOffset(next);
                void loadList({ nextOffset: next });
              }}
              className="min-h-[34px] px-2.5 rounded-none border border-[var(--color-border-input)] hover:border-[var(--color-border-strong)] disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Previous</span>
            </button>
            <button
              type="button"
              disabled={loading || offset + PAGE_LIMIT >= totalMatching}
              onClick={() => {
                const next = offset + PAGE_LIMIT;
                setOffset(next);
                void loadList({ nextOffset: next });
              }}
              className="min-h-[34px] px-2.5 rounded-none border border-[var(--color-border-input)] hover:border-[var(--color-border-strong)] disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Next</span>
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* Review Modal / Drawer */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="recon-dialog-title"
        >
          <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-strong)] rounded-none shadow-none w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="p-5 border-b border-[var(--color-border-hairline)] flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)]">
                  {selectedItem.providerLabel} · Record #{selectedItem.id}
                </p>
                <h3 id="recon-dialog-title" className="text-xl font-bold text-[var(--color-text-primary)] mt-0.5">
                  {selectedItem.statusLabel}
                </h3>
              </div>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={closeReview}
                disabled={actionBusy}
                aria-label="Close booking review"
                className="p-2 border border-[var(--color-border-hairline)] hover:border-[var(--color-border-strong)] rounded-none cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <div className="p-5 space-y-5 text-sm">
              {/* Summary Grid (privacy-safe minimal fields only) */}
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] p-4 text-xs">
                <div>
                  <dt className="font-semibold text-[var(--color-text-muted)]">Booking Reference</dt>
                  <dd className="font-mono text-[var(--color-text-primary)] break-all mt-0.5">
                    {selectedItem.webinarId || selectedItem.bookingUid || selectedItem.refId || `#${selectedItem.id}`}
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold text-[var(--color-text-muted)]">Prospect Identifier</dt>
                  <dd className="font-mono text-[var(--color-text-primary)] mt-0.5">
                    {selectedItem.maskedPhone || 'Hidden'}
                    {selectedItem.attendeeNameHint ? ` (${selectedItem.attendeeNameHint})` : ''}
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold text-[var(--color-text-muted)]">Session / Appointment Date</dt>
                  <dd className="text-[var(--color-text-primary)] tabular-nums mt-0.5">
                    {formatIstDateTime(selectedItem.appointmentStart)}
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold text-[var(--color-text-muted)]">Automatic Recovery</dt>
                  <dd className="text-[var(--color-text-primary)] mt-0.5">
                    {selectedItem.canAutoRecover
                      ? 'Yes — system will retry automatically.'
                      : 'No — manual review or resolved.'}
                  </dd>
                </div>
                {selectedItem.verificationSource && (
                  <div>
                    <dt className="font-semibold text-[var(--color-text-muted)]">Verification Source</dt>
                    <dd className="text-[var(--color-text-primary)] mt-0.5">
                      {selectedItem.verificationSource === 'admin_attested'
                        ? 'Administrator attested (external check)'
                        : selectedItem.verificationSource === 'provider_verified'
                          ? 'Provider verified (API response)'
                          : 'System'}
                    </dd>
                  </div>
                )}
                {selectedItem.evidenceRef && (
                  <div>
                    <dt className="font-semibold text-[var(--color-text-muted)]">Recorded Evidence Ref</dt>
                    <dd className="font-mono text-[var(--color-text-primary)] break-all mt-0.5">
                      {selectedItem.evidenceRef}
                    </dd>
                  </div>
                )}
              </dl>

              {/* Plain-English Guidance */}
              <div className="space-y-3 text-xs sm:text-sm text-[var(--color-text-secondary)]">
                <div className="flex gap-2.5">
                  <Info className="w-4 h-4 shrink-0 mt-0.5 text-[var(--color-accent-teal)]" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="font-bold text-[var(--color-text-primary)]">What happened</p>
                    <p>{selectedItem.explanation}</p>
                  </div>
                </div>
                <div className="border-t border-[var(--color-border-hairline)] pt-3 space-y-1">
                  <p className="font-bold text-[var(--color-text-primary)]">What evidence to check</p>
                  <p>{selectedItem.evidenceToCheck}</p>
                </div>
                <div className="border-t border-[var(--color-border-hairline)] pt-3 space-y-1">
                  <p className="font-bold text-[var(--color-text-primary)]">When to escalate</p>
                  <p>{selectedItem.escalationGuidance}</p>
                </div>
              </div>

              {actionError && (
                <div
                  role="alert"
                  className={`border rounded-none p-3 text-xs sm:text-sm ${
                    staleConflict
                      ? 'border-amber-700 bg-amber-50 text-amber-900'
                      : 'border-[var(--color-error)] bg-red-50 text-[var(--color-error)]'
                  }`}
                >
                  <p className="font-semibold">{actionError}</p>
                  {staleConflict && (
                    <button
                      type="button"
                      onClick={() => {
                        setStaleConflict(false);
                        setActionError('');
                        void loadList();
                      }}
                      className="mt-2 underline font-bold cursor-pointer"
                    >
                      Refresh list now
                    </button>
                  )}
                </div>
              )}

              {/* Actions for accepted_external / local_finalization_pending */}
              {(selectedItem.permittedActions.includes('finalize_local') ||
                selectedItem.permittedActions.includes('requeue_recovery')) &&
                selectedItem.provider === 'webinar_gg_op' && (
                  <div className="border border-[var(--color-border-hairline)] p-4 space-y-3 bg-[var(--color-bg-canvas)]">
                    <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">
                      Safe Actions (No Duplicate External Invite)
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {selectedItem.permittedActions.includes('finalize_local') && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void submitResolution(
                              { action: 'finalize_local' },
                              `Record #${selectedItem.id} finalized locally without resending an external invite.`
                            )
                          }
                          className="min-h-[40px] px-4 py-2 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50 cursor-pointer"
                        >
                          {actionBusy ? 'Processing...' : 'Complete Local Finalization'}
                        </button>
                      )}
                      {selectedItem.permittedActions.includes('requeue_recovery') && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void submitResolution(
                              { action: 'requeue_recovery' },
                              `Record #${selectedItem.id} queued for automatic local finalization.`
                            )
                          }
                          className="min-h-[40px] px-4 py-2 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50 cursor-pointer"
                        >
                          Retry Automatically Later
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* Actions for Cal.id events (NO arbitrary lead reassignment!) */}
              {selectedItem.provider === 'cal_id' &&
                selectedItem.permittedActions.some((a) => a === 'reevaluate' || a === 'requeue_recovery') && (
                  <div className="border border-[var(--color-border-hairline)] p-4 space-y-3 bg-[var(--color-bg-canvas)]">
                    <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">
                      Safe Actions (Authoritative Identifiers Only)
                    </p>
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      Re-checking uses only the verified Cal.id booking UID and phone number. Lead
                      reassignment and name-only matching are not permitted.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {selectedItem.permittedActions.includes('reevaluate') && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void submitResolution(
                              { action: 'reevaluate' },
                              `Cal.id event #${selectedItem.id} was re-evaluated and resolved.`
                            )
                          }
                          className="min-h-[40px] px-4 py-2 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50 cursor-pointer"
                        >
                          {actionBusy ? 'Checking...' : 'Re-check Identifiers'}
                        </button>
                      )}
                      {selectedItem.permittedActions.includes('requeue_recovery') && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void submitResolution(
                              { action: 'requeue_recovery' },
                              `Cal.id event #${selectedItem.id} queued for automatic recovery.`
                            )
                          }
                          className="min-h-[40px] px-4 py-2 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50 cursor-pointer"
                        >
                          Retry Automatically Later
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* Evidence-based confirmation blocked explanation */}
              {selectedItem.provider === 'webinar_gg_op' &&
                selectedItem.summaryBucket === 'needs_attention' &&
                selectedItem.confirmationBlockedReason && (
                  <div className="border border-amber-700 bg-amber-50 p-4 text-xs sm:text-sm text-amber-900">
                    <p className="font-bold">Local confirmation is disabled for safety</p>
                    <p className="mt-1">{selectedItem.confirmationBlockedReason}</p>
                  </div>
                )}

              {/* Guarded Evidence-Based Confirmation Form (Webinar.gg uncertain / manual_review) */}
              {selectedItem.provider === 'webinar_gg_op' &&
                selectedItem.permittedActions.includes('mark_confirmed_with_evidence') && (
                  <div className="border border-[var(--color-border-strong)] p-4 space-y-4">
                    <div className="space-y-1">
                      <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">
                        Confirm After Checking Webinar.gg (Administrator-Attested)
                      </p>
                      <p className="text-xs text-[var(--color-text-secondary)]">
                        Warning: Finalizing creates the local booking record and may schedule
                        eligible prospect or leader notifications. It does NOT resend the
                        Webinar.gg invitation. Because Webinar.gg does not provide a lookup API to
                        independently validate a prospect-specific booking ID, this record will be
                        marked strictly as <strong>administrator-attested</strong>, not
                        provider-verified.
                      </p>
                    </div>

                    <div className="space-y-3">
                      <div className="bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] p-3">
                        <p className="text-[11px] font-bold uppercase tracking-[0.05em] text-[var(--color-text-muted)]">
                          Webinar Occurrence Under Review (Bound on Backend)
                        </p>
                        <p className="font-mono text-xs text-[var(--color-text-primary)] break-all mt-0.5">
                          {selectedItem.webinarId || 'Missing'}
                        </p>
                      </div>

                      <div>
                        <label
                          htmlFor="recon-ext-ref"
                          className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1"
                        >
                          External booking / invitee reference (optional)
                        </label>
                        <input
                          id="recon-ext-ref"
                          type="text"
                          value={externalBookingRef}
                          disabled={actionBusy || confirmStep === 'confirm_accept'}
                          onChange={(e) => setExternalBookingRef(e.target.value)}
                          placeholder="Leave blank if Webinar.gg does not show a prospect-specific ID"
                          className="w-full min-h-[40px] px-3 py-2 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-sm text-[var(--color-text-primary)] font-mono focus:outline-none focus:border-[var(--color-border-strong)] disabled:bg-[var(--color-bg-subtle)]"
                        />
                        <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                          Distinct from the webinar occurrence ID above. Supply only if you see a
                          prospect-specific reference in Webinar.gg.
                        </p>
                      </div>

                      <div>
                        <label
                          htmlFor="recon-evidence-ref"
                          className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1"
                        >
                          Evidence reference *
                        </label>
                        <input
                          id="recon-evidence-ref"
                          type="text"
                          value={evidenceRef}
                          disabled={actionBusy || confirmStep === 'confirm_accept'}
                          onChange={(e) => setEvidenceRef(e.target.value)}
                          placeholder="e.g. Webinar.gg roster checked 26-Dec-2026 ticket #104"
                          className="w-full min-h-[40px] px-3 py-2 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-sm text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] disabled:bg-[var(--color-bg-subtle)]"
                        />
                        <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                          Do not include prospect names, phone numbers, email addresses, private
                          join links, or credentials. Audit entries are application-level records
                          stored with the booking operation, not database-enforced immutable logs
                          or individually attributable human authentication.
                        </p>
                      </div>

                      <label className="flex items-start gap-2.5 text-xs text-[var(--color-text-primary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={attestedAccept}
                          disabled={actionBusy || confirmStep === 'confirm_accept'}
                          onChange={(e) => setAttestedAccept(e.target.checked)}
                          className="mt-0.5 w-4 h-4 rounded-none accent-[#111111]"
                        />
                        <span>
                          I have independently checked Webinar.gg for occurrence{' '}
                          <span className="font-mono">{selectedItem.webinarId}</span> and verified
                          this prospect&apos;s registration. I understand Webinar.gg does not expose
                          a prospect-specific lookup API and that this confirmation is recorded
                          strictly as administrator-attested.
                        </span>
                      </label>
                    </div>

                    {!acceptEvidenceValid && (
                      <p className="text-xs text-[var(--color-text-muted)]">
                        {acceptDisabledReason}
                      </p>
                    )}

                    {confirmStep !== 'confirm_accept' ? (
                      <button
                        type="button"
                        disabled={!acceptEvidenceValid || actionBusy}
                        onClick={() => setConfirmStep('confirm_accept')}
                        className="min-h-[40px] px-4 py-2 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        Review &amp; Continue
                      </button>
                    ) : (
                      <div className="border-t border-[var(--color-border-hairline)] pt-3 space-y-3 bg-amber-50 p-3">
                        <p className="text-xs font-semibold text-amber-900">
                          Final confirmation (administrator-attested): finalize local booking #
                          {selectedItem.id} for occurrence{' '}
                          <span className="font-mono">{selectedItem.webinarId}</span>
                          {trimmedExtRef ? (
                            <>
                              {' '}
                              with external reference{' '}
                              <span className="font-mono">{trimmedExtRef}</span>
                            </>
                          ) : null}{' '}
                          and evidence <span className="font-mono">{trimmedEvidence}</span>?
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() =>
                              void submitResolution(
                                {
                                  action: 'mark_confirmed_with_evidence',
                                  webinarId: selectedItem.webinarId,
                                  ...(trimmedExtRef ? { externalBookingRef: trimmedExtRef } : {}),
                                  evidenceRef: trimmedEvidence,
                                  attestedExternalAcceptance: true,
                                },
                                `Record #${selectedItem.id} finalized locally (administrator-attested).`
                              )
                            }
                            className="min-h-[40px] px-4 py-2 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50 cursor-pointer"
                          >
                            {actionBusy ? 'Finalizing...' : 'Confirm & Finalize Local Booking'}
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => setConfirmStep('edit')}
                            className="min-h-[40px] px-4 py-2 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] text-xs font-bold uppercase tracking-[0.08em] cursor-pointer"
                          >
                            Back
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

              {selectedItem.summaryBucket === 'needs_attention' && (
                <div className="border-t border-[var(--color-border-hairline)] pt-3 text-xs text-[var(--color-text-muted)]">
                  Uncertain or ambiguous bookings cannot be dismissed from this dashboard and remain
                  open for review until verified or escalated to technical support.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
