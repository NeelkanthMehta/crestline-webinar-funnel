import crypto from 'node:crypto';
import { DEFAULT_CAL_ID_URL } from './physicalMeeting.ts';
import type { Request, Response } from 'express';
import {
  CAL_ID_PROVIDER,
  claimCalIdEventForAdminReeval,
  claimWebinarOpForAdminResolution,
  classifyBookingReconciliationRow,
  detectSensitiveEvidenceValue,
  isMeaningfulEvidenceRef,
  isValidExternalBookingRef,
  markWebinarBookingOpLocalFinalizationPending,
  parseCalIdEventPayload,
  parseWebinarOpPayload,
  PERMANENT_CAL_ID_FAILURE_CODES,
  releaseWebinarOpAdminClaim,
  sanitizeEvidenceRef,
  sha256Hex,
  updateCalIdEventOutcome,
  WEBINAR_OP_PROVIDER,
  type AdminReconciliationAuditEntry,
  type BookingWebhookEventRow,
  type WebinarOpState,
} from './bookingOperations.ts';
import {
  finalizeWebinarBookingLocally,
  processPersistedCalIdEvent,
} from './bookingReconciliation.ts';
import { query as defaultQuery, withTransaction as defaultWithTransaction } from './db.ts';
import {
  dispatchPersistedPostBookingJobs,
  isPgLockTimeoutError,
  type BookingNotificationDeps,
} from './notificationScheduler.ts';

export interface BookingAdminDeps {
  queryFn?: typeof defaultQuery;
  withTransactionFn?: typeof defaultWithTransaction;
  getCalIdFallbackUrl?: () => Promise<string>;
  dispatchPostBookingJobsFn?: typeof dispatchPersistedPostBookingJobs;
  checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
  sendWhatsAppNotification?: BookingNotificationDeps['sendWhatsAppNotification'];
  sendTelegramNotification?: BookingNotificationDeps['sendTelegramNotification'];
  disablePostCommitDispatch?: boolean;
  onBeforeFinalizeTxCommit?: () => Promise<void>;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
}

const VALID_STATUS_FILTERS = new Set(['active', 'pending', 'needs_attention', 'resolved', 'all']);

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Vary', 'Authorization');
}

function deriveSafeAdminActorRef(req: Request): string {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return 'admin_console';
  return `admin:${sha256Hex(token, 12)}`;
}

function parseStateBucketSql(colAlias: string): {
  pendingSql: string;
  needsAttentionSql: string;
  resolvedSql: string;
} {
  const stateExpr = `CASE WHEN ${colAlias}.provider = '${WEBINAR_OP_PROVIDER}' THEN COALESCE(${colAlias}.recovery_payload->>'opState', ${colAlias}.status) ELSE COALESCE(${colAlias}.recovery_payload->>'eventState', ${colAlias}.status) END`;
  const resolvedSql = `(${colAlias}.status IN ('processed', 'ignored') OR ${stateExpr} IN ('completed', 'processed', 'ignored', 'failed_permanent', 'erased'))`;
  const needsAttentionSql = `(NOT ${resolvedSql} AND ${stateExpr} IN ('uncertain_external', 'manual_review', 'ambiguous', 'conflict', 'unmatched'))`;
  const pendingSql = `(NOT ${resolvedSql} AND NOT ${needsAttentionSql})`;
  return { pendingSql, needsAttentionSql, resolvedSql };
}

async function loadReconciliationRow(
  eventId: number,
  queryFn: typeof defaultQuery
): Promise<BookingWebhookEventRow | null> {
  const res = await queryFn<BookingWebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE id = $1
       AND provider = ANY($2::text[])
     LIMIT 1`,
    [eventId, [WEBINAR_OP_PROVIDER, CAL_ID_PROVIDER]]
  );
  return res.rows[0] ?? null;
}

export function createBookingReconciliationListHandler(deps: BookingAdminDeps = {}) {
  const queryFn = deps.queryFn ?? defaultQuery;

  return async function handleListBookingReconciliation(req: Request, res: Response): Promise<void> {
    setNoStoreHeaders(res);

    const providerRaw = typeof req.query.provider === 'string' ? req.query.provider.trim() : '';
    let providers: string[];
    if (!providerRaw || providerRaw === 'all') {
      providers = [WEBINAR_OP_PROVIDER, CAL_ID_PROVIDER];
    } else if (providerRaw === WEBINAR_OP_PROVIDER || providerRaw === CAL_ID_PROVIDER) {
      providers = [providerRaw];
    } else {
      res.status(400).json({ error: 'Invalid provider filter.' });
      return;
    }

    const legacyIncludeCompleted = req.query.includeCompleted === 'true';
    const statusRaw =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim().toLowerCase()
        : legacyIncludeCompleted
          ? 'all'
          : 'active';
    if (!VALID_STATUS_FILTERS.has(statusRaw)) {
      res.status(400).json({ error: 'Invalid status filter.' });
      return;
    }

    const rawLimit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 25;
    const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 25;
    const rawOffset = typeof req.query.offset === 'string' ? parseInt(req.query.offset, 10) : 0;
    const offset = Number.isInteger(rawOffset) ? Math.max(0, rawOffset) : 0;

    const buckets = parseStateBucketSql('w');
    let filterSql = 'TRUE';
    if (statusRaw === 'active') filterSql = `NOT ${buckets.resolvedSql}`;
    else if (statusRaw === 'pending') filterSql = buckets.pendingSql;
    else if (statusRaw === 'needs_attention') filterSql = buckets.needsAttentionSql;
    else if (statusRaw === 'resolved') filterSql = buckets.resolvedSql;

    const totalsRes = await queryFn<{
      pending_count: number;
      needs_attention_count: number;
      resolved_count: number;
      total_count: number;
      matching_count: number;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE ${buckets.pendingSql})::int AS pending_count,
         COUNT(*) FILTER (WHERE ${buckets.needsAttentionSql})::int AS needs_attention_count,
         COUNT(*) FILTER (WHERE ${buckets.resolvedSql})::int AS resolved_count,
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE ${filterSql})::int AS matching_count
       FROM webhook_events w
       WHERE w.provider = ANY($1::text[])`,
      [providers]
    );
    const t = totalsRes.rows[0] ?? {
      pending_count: 0,
      needs_attention_count: 0,
      resolved_count: 0,
      total_count: 0,
      matching_count: 0,
    };

    const rowsRes = await queryFn<BookingWebhookEventRow>(
      `SELECT w.id, w.provider, w.delivery_id, w.event_type, w.phone_key, w.ref_id,
              w.recovery_payload, w.status, w.error_details, w.attempts, w.received_at, w.processed_at
       FROM webhook_events w
       WHERE w.provider = ANY($1::text[])
         AND (${filterSql})
       ORDER BY
         CASE WHEN ${buckets.needsAttentionSql} THEN 0 WHEN ${buckets.pendingSql} THEN 1 ELSE 2 END ASC,
         w.received_at DESC,
         w.id DESC
       LIMIT $2 OFFSET $3`,
      [providers, limit, offset]
    );

    const items = rowsRes.rows.map(classifyBookingReconciliationRow);
    res.json({
      items,
      count: items.length,
      pageCount: items.length,
      totalMatching: t.matching_count,
      limit,
      offset,
      providerFilter: providerRaw || 'all',
      statusFilter: statusRaw,
      totals: {
        pending: t.pending_count,
        needsAttention: t.needs_attention_count,
        resolved: t.resolved_count,
        total: t.total_count,
      },
    });
  };
}

export function createBookingReconciliationResolveHandler(deps: BookingAdminDeps = {}) {
  const queryFn = deps.queryFn ?? defaultQuery;
  const withTransactionFn = deps.withTransactionFn ?? defaultWithTransaction;
  const getCalIdFallbackUrl =
    deps.getCalIdFallbackUrl ?? (async () => DEFAULT_CAL_ID_URL);
  const dispatchPostBookingJobsFn = deps.dispatchPostBookingJobsFn ?? dispatchPersistedPostBookingJobs;
  const getNowMs = deps.getNowMs ?? Date.now;

  return async function handleResolveBookingReconciliation(
    req: Request,
    res: Response
  ): Promise<void> {
    setNoStoreHeaders(res);

    const eventId = parseInt(req.params.id, 10);
    if (!Number.isInteger(eventId) || eventId <= 0 || String(eventId) !== String(req.params.id).trim()) {
      res.status(400).json({ error: 'Invalid booking reconciliation ID.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    // Retired administrative closure actions must always be rejected safely without mutation.
    if (action === 'close_without_confirmation' || action === 'mark_permanent_failed') {
      res.status(400).json({
        error:
          'This administrative closure action has been retired and is no longer permitted. Uncertain or ambiguous records must remain open for review.',
        code: 'ACTION_RETIRED',
      });
      return;
    }

    const rawEvidenceRef = typeof body.evidenceRef === 'string' ? body.evidenceRef : '';
    const sensitiveEvidenceKind = detectSensitiveEvidenceValue(rawEvidenceRef);
    if (sensitiveEvidenceKind) {
      res.status(400).json({
        error:
          'Evidence reference appears to contain sensitive data (email, phone number, private join link, or credential). Remove personal/secret values before saving.',
        code: 'SENSITIVE_EVIDENCE_VALUE',
        field: 'evidenceRef',
      });
      return;
    }
    const evidenceRef = sanitizeEvidenceRef(rawEvidenceRef);
    const rawExtRef = typeof body.externalBookingRef === 'string' ? body.externalBookingRef : '';
    const sensitiveExtRefKind = detectSensitiveEvidenceValue(rawExtRef);
    if (sensitiveExtRefKind) {
      res.status(400).json({
        error:
          'External booking reference appears to contain sensitive data (email, phone number, private join link, or credential). Supply only a non-sensitive provider reference.',
        code: 'SENSITIVE_EVIDENCE_VALUE',
        field: 'externalBookingRef',
      });
      return;
    }
    const externalBookingRef = sanitizeEvidenceRef(rawExtRef);
    const expectedState = typeof body.expectedState === 'string' ? body.expectedState.trim() : '';
    const expectedUpdatedAtIso =
      typeof body.expectedUpdatedAtIso === 'string' ? body.expectedUpdatedAtIso.trim() : '';
    const expectedWebinarId =
      typeof body.webinarId === 'string' ? body.webinarId.trim() : '';
    const providerParam =
      typeof body.provider === 'string' ? body.provider.trim() : '';
    const attestedExternalAcceptance = body.attestedExternalAcceptance === true;
    const reasonCode =
      typeof body.reasonCode === 'string' && body.reasonCode.trim()
        ? body.reasonCode
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9_]/g, '_')
            .slice(0, 64)
        : 'ADMIN_RESOLVED';

    if (
      providerParam &&
      providerParam !== WEBINAR_OP_PROVIDER &&
      providerParam !== CAL_ID_PROVIDER
    ) {
      res.status(400).json({ error: 'Invalid provider.' });
      return;
    }

    const row = await loadReconciliationRow(eventId, queryFn);
    if (!row) {
      res.status(404).json({ error: 'Booking reconciliation record not found.' });
      return;
    }

    if (providerParam && providerParam !== row.provider) {
      res.status(409).json({
        error: 'Provider does not match the stored booking record.',
        code: 'PROVIDER_MISMATCH',
        item: classifyBookingReconciliationRow(row),
      });
      return;
    }

    const classifiedBefore = classifyBookingReconciliationRow(row);
    const currentState = classifiedBefore.state;
    const nowIso = new Date(getNowMs()).toISOString();
    const actorRef = deriveSafeAdminActorRef(req);

    // Reject erased or already-resolved records immediately with explicit status.
    if (currentState === 'erased') {
      res.status(409).json({
        error: 'This record was erased under an authorized privacy request and cannot be modified or restored.',
        code: 'OPERATION_ERASED',
        item: classifiedBefore,
      });
      return;
    }
    if (
      row.status === 'processed' ||
      row.status === 'ignored' ||
      currentState === 'completed' ||
      currentState === 'processed' ||
      currentState === 'ignored' ||
      currentState === 'failed_permanent'
    ) {
      res.status(409).json({
        error: 'This booking record has already been resolved. Refresh the list to view the latest status.',
        code: 'ALREADY_RESOLVED',
        state: currentState,
        item: classifiedBefore,
      });
      return;
    }

    // Optimistic concurrency / stale-dashboard detection
    if (expectedState && expectedState !== currentState) {
      res.status(409).json({
        error: 'This record has changed since you opened it. Refresh to view the latest status before acting.',
        code: 'STALE_STATE_CONFLICT',
        state: currentState,
        item: classifiedBefore,
      });
      return;
    }
    if (expectedUpdatedAtIso && expectedUpdatedAtIso !== classifiedBefore.updatedAtIso) {
      res.status(409).json({
        error: 'This record was updated in the background. Refresh to review the latest status before acting.',
        code: 'STALE_STATE_CONFLICT',
        state: currentState,
        item: classifiedBefore,
      });
      return;
    }

    // =========================================================================
    // Webinar.gg Operation Resolution
    // =========================================================================
    if (row.provider === WEBINAR_OP_PROVIDER) {
      const op = parseWebinarOpPayload(row.recovery_payload);
      if (!op) {
        res.status(409).json({ error: 'Unparseable Webinar.gg operation record.' });
        return;
      }

      if (action === 'finalize_local') {
        if (op.opState !== 'accepted_external' && op.opState !== 'local_finalization_pending') {
          res.status(409).json({
            error: 'Only operations with established external acceptance can be finalized locally.',
            code: 'INVALID_STATE_TRANSITION',
            state: op.opState,
          });
          return;
        }
        const adminOwner = `admin:${crypto.randomUUID()}`;
        const claimed = await claimWebinarOpForAdminResolution(
          row.id,
          op.opState,
          adminOwner,
          nowIso,
          { query: queryFn }
        );
        if (!claimed) {
          const latest = await loadReconciliationRow(row.id, queryFn);
          res.status(409).json({
            error: 'This booking is currently being processed by another action or automatic recovery. Refresh and check status.',
            code: 'STALE_STATE_CONFLICT',
            ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
          });
          return;
        }

        const auditEntry: AdminReconciliationAuditEntry = {
          action: 'finalize_local',
          actorRef,
          verificationSource: 'provider_verified',
          previousState: op.opState,
          nextState: 'completed',
          evidenceRef: evidenceRef || null,
          reasonCode: reasonCode === 'ADMIN_RESOLVED' ? 'ADMIN_LOCAL_FINALIZE' : reasonCode,
          createdAtIso: nowIso,
        };

        try {
          const fin = await finalizeWebinarBookingLocally(
            {
              opId: row.id,
              opPayload: op,
              effectiveJoinUrl: op.pendingJoinUrl || op.webinarUrl,
              hasJoinToken: Boolean(op.hasJoinToken || op.pendingJoinToken),
              nowIso,
              evidenceRef: evidenceRef || 'admin_local_finalize',
              verificationSource: 'provider_verified',
              reasonCode: auditEntry.reasonCode,
              adminAuditEntry: auditEntry,
              expectedDispatchOwner: adminOwner,
              onBeforeTxCommit: deps.onBeforeFinalizeTxCommit,
            },
            {
              withTransactionFn,
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs,
              getEnv: deps.getEnv,
            }
          );

          if (!fin.finalized) {
            const latest = await loadReconciliationRow(row.id, queryFn);
            res.status(409).json({
              ok: false,
              finalized: false,
              code: fin.reason || 'NOT_FINALIZED',
              error:
                fin.reason === 'lead_missing_or_erased'
                  ? 'The prospect lead no longer exists or was erased. Refusing to recreate booking.'
                  : fin.reason === 'booking_cancelled'
                    ? 'The booking was already cancelled. Refusing to resurrect.'
                    : 'Local finalization could not complete right now. Please refresh and try again.',
              ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
            });
            return;
          }

          if (fin.persistedJobs && !deps.disablePostCommitDispatch) {
            void dispatchPostBookingJobsFn(fin.persistedJobs, {
              sendWhatsAppNotification: deps.sendWhatsAppNotification,
              sendTelegramNotification: deps.sendTelegramNotification,
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs,
              getEnv: deps.getEnv,
            }).catch(() => {});
          }

          const latest = await loadReconciliationRow(row.id, queryFn);
          res.json({
            ok: true,
            finalized: true,
            id: row.id,
            state: 'completed',
            verificationSource: 'provider_verified',
            registrationId: fin.registrationId,
            item: latest ? classifyBookingReconciliationRow(latest) : undefined,
          });
          return;
        } catch (err) {
          const isLock = isPgLockTimeoutError(err);
          await releaseWebinarOpAdminClaim(
            row.id,
            adminOwner,
            {
              status: 'failed',
              opState: op.opState,
              errorDetails: isLock
                ? 'TEMPORARY_LOCK_CONTENTION: Local finalization deferred; operation remains recoverable.'
                : (err as Error).message || 'Local finalization failed; operation remains recoverable.',
              reasonCode: isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
              nowIso: new Date(getNowMs()).toISOString(),
            },
            { query: queryFn }
          ).catch(() => {});
          const latest = await loadReconciliationRow(row.id, queryFn);
          res.status(isLock ? 503 : 500).json({
            ok: false,
            finalized: false,
            code: isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
            error: 'Local booking finalization failed. The operation has NOT been marked completed and remains recoverable.',
            ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
          });
          return;
        }
      }

      if (action === 'mark_confirmed_with_evidence') {
        if (op.opState !== 'uncertain_external' && op.opState !== 'manual_review') {
          res.status(409).json({
            error: 'Only uncertain or manual-review Webinar.gg operations can be confirmed with evidence.',
            code: 'INVALID_STATE_TRANSITION',
            state: op.opState,
          });
          return;
        }
        if (!attestedExternalAcceptance) {
          res.status(400).json({
            error: 'You must explicitly confirm that you independently checked Webinar.gg and verified external acceptance.',
            code: 'ATTESTATION_REQUIRED',
          });
          return;
        }
        if (!isMeaningfulEvidenceRef(evidenceRef)) {
          res.status(400).json({
            error: 'A meaningful evidence reference (at least 6 characters, not a generic placeholder) is required.',
            code: 'INVALID_EVIDENCE_REF',
          });
          return;
        }
        // Always bind confirmation strictly to the durable operation's webinar occurrence ID.
        if (!expectedWebinarId) {
          res.status(400).json({
            error: 'The webinar occurrence ID (webinarId) being reviewed is required to bind this confirmation.',
            code: 'WEBINAR_ID_REQUIRED',
          });
          return;
        }
        if (expectedWebinarId !== op.webinarId) {
          res.status(409).json({
            error: 'The supplied webinar occurrence ID does not match this operation.',
            code: 'EXTERNAL_IDENTIFIER_MISMATCH',
          });
          return;
        }
        // Prospect-specific invitee/booking ref is optional because Webinar.gg does not
        // expose a guaranteed lookup API for invitee IDs. Never substitute op.webinarId here.
        if (externalBookingRef && !isValidExternalBookingRef(externalBookingRef)) {
          res.status(400).json({
            error: 'If provided, the external booking or invitee reference must be a valid non-placeholder reference (at least 4 characters).',
            code: 'INVALID_EXTERNAL_BOOKING_REF',
          });
          return;
        }
        const storedExtRef = externalBookingRef || null;
        const effectiveUrl = op.pendingJoinUrl || op.webinarUrl || '';
        if (
          !op.webinarId ||
          !op.leadId ||
          !op.email ||
          !/^https:\/\//i.test(effectiveUrl) ||
          op.reasonCode === 'LEAD_MISSING_OR_ERASED' ||
          op.reasonCode === 'BOOKING_ALREADY_CANCELLED' ||
          op.reasonCode === 'LEAD_BOOKING_CANCELLED'
        ) {
          res.status(409).json({
            error: 'Authoritative booking details (lead, email, occurrence, or HTTPS Webinar.gg URL) cannot be safely established. Retain for technical review.',
            code: 'INSUFFICIENT_AUTHORITATIVE_DATA',
          });
          return;
        }

        const adminOwner = `admin:${crypto.randomUUID()}`;
        const claimed = await claimWebinarOpForAdminResolution(
          row.id,
          op.opState,
          adminOwner,
          nowIso,
          { query: queryFn }
        );
        if (!claimed) {
          const latest = await loadReconciliationRow(row.id, queryFn);
          res.status(409).json({
            error: 'This record is already being updated by another request. Refresh to view the latest status.',
            code: 'STALE_STATE_CONFLICT',
            ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
          });
          return;
        }

        const auditEntry: AdminReconciliationAuditEntry = {
          action: 'mark_confirmed_with_evidence',
          actorRef,
          verificationSource: 'admin_attested',
          previousState: op.opState,
          nextState: 'completed',
          attestedExternalAcceptance: true,
          externalBookingRef: storedExtRef,
          evidenceRef,
          reasonCode:
            reasonCode === 'ADMIN_RESOLVED' ? 'ADMIN_ATTESTED_EXTERNAL_ACCEPTANCE' : reasonCode,
          createdAtIso: nowIso,
        };

        try {
          const fin = await finalizeWebinarBookingLocally(
            {
              opId: row.id,
              opPayload: op,
              effectiveJoinUrl: effectiveUrl,
              hasJoinToken: Boolean(op.hasJoinToken || op.pendingJoinToken),
              nowIso,
              evidenceRef,
              externalBookingRef: storedExtRef,
              verificationSource: 'admin_attested',
              reasonCode: auditEntry.reasonCode,
              adminAuditEntry: auditEntry,
              expectedDispatchOwner: adminOwner,
              onBeforeTxCommit: deps.onBeforeFinalizeTxCommit,
            },
            {
              withTransactionFn,
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs,
              getEnv: deps.getEnv,
            }
          );

          if (!fin.finalized) {
            const latest = await loadReconciliationRow(row.id, queryFn);
            res.status(409).json({
              ok: false,
              finalized: false,
              code: fin.reason || 'NOT_FINALIZED',
              error:
                fin.reason === 'lead_missing_or_erased'
                  ? 'The prospect lead no longer exists or was erased. Refusing to restore booking.'
                  : fin.reason === 'booking_cancelled'
                    ? 'The booking was already cancelled. Refusing to resurrect.'
                    : 'Local finalization could not complete. Please refresh and review.',
              ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
            });
            return;
          }

          if (fin.persistedJobs && !deps.disablePostCommitDispatch) {
            void dispatchPostBookingJobsFn(fin.persistedJobs, {
              sendWhatsAppNotification: deps.sendWhatsAppNotification,
              sendTelegramNotification: deps.sendTelegramNotification,
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs,
              getEnv: deps.getEnv,
            }).catch(() => {});
          }

          const latest = await loadReconciliationRow(row.id, queryFn);
          res.json({
            ok: true,
            finalized: true,
            id: row.id,
            state: 'completed',
            verificationSource: 'admin_attested',
            prospectReferenceValidated: false,
            webinarId: op.webinarId,
            registrationId: fin.registrationId,
            evidenceRef,
            externalBookingRef: storedExtRef,
            notificationsQueued: Boolean(
              fin.persistedJobs &&
                (fin.persistedJobs.leadConfirmJob ||
                  fin.persistedJobs.dlConfirmJob ||
                  fin.persistedJobs.remindersScheduled > 0)
            ),
            item: latest ? classifyBookingReconciliationRow(latest) : undefined,
          });
          return;
        } catch (err) {
          const isLock = isPgLockTimeoutError(err);
          await releaseWebinarOpAdminClaim(
            row.id,
            adminOwner,
            {
              status: 'failed',
              opState: op.opState as WebinarOpState,
              errorDetails: isLock
                ? 'TEMPORARY_LOCK_CONTENTION: Confirmation rolled back; operation remains recoverable.'
                : (err as Error).message || 'Local finalization failed; operation remains recoverable.',
              reasonCode: op.reasonCode || 'LOCAL_FINALIZATION_FAILED',
              nowIso: new Date(getNowMs()).toISOString(),
            },
            { query: queryFn }
          ).catch(() => {});
          const latest = await loadReconciliationRow(row.id, queryFn);
          res.status(isLock ? 503 : 500).json({
            ok: false,
            finalized: false,
            code: isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
            error: 'Local booking finalization failed and was rolled back. The operation remains open for review and was NOT marked completed.',
            ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
          });
          return;
        }
      }

      if (action === 'requeue_recovery') {
        if (op.opState !== 'local_finalization_pending' && op.opState !== 'accepted_external') {
          res.status(409).json({
            error: 'Refusing to requeue uncertain or dispatched Webinar.gg operations for external retry.',
            code: 'INVALID_STATE_TRANSITION',
            state: op.opState,
          });
          return;
        }
        const auditEntry: AdminReconciliationAuditEntry = {
          action: 'requeue_recovery',
          actorRef,
          verificationSource: 'system',
          previousState: op.opState,
          nextState: 'local_finalization_pending',
          evidenceRef: evidenceRef || null,
          reasonCode:
            reasonCode === 'ADMIN_RESOLVED' ? 'ADMIN_REQUEUED_LOCAL_FINALIZE' : reasonCode,
          createdAtIso: nowIso,
        };
        const updated = await markWebinarBookingOpLocalFinalizationPending(
          row.id,
          auditEntry.reasonCode,
          'Requeued for automatic local finalization only (zero external retry).',
          nowIso,
          { query: queryFn },
          {
            expectedStates: [op.opState],
            expectedUpdatedAtIso: expectedUpdatedAtIso || classifiedBefore.updatedAtIso,
            adminAuditEntry: auditEntry,
            requireUnclaimed: true,
          }
        );
        if (!updated) {
          const latest = await loadReconciliationRow(row.id, queryFn);
          res.status(409).json({
            error: 'This booking record changed while you were reviewing it. Refresh to view the latest status.',
            code: 'STALE_STATE_CONFLICT',
            ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
          });
          return;
        }
        const latest = await loadReconciliationRow(row.id, queryFn);
        res.json({
          ok: true,
          id: row.id,
          state: 'local_finalization_pending',
          item: latest ? classifyBookingReconciliationRow(latest) : undefined,
        });
        return;
      }

      res.status(400).json({ error: 'Unsupported reconciliation action for Webinar.gg operation.', code: 'UNSUPPORTED_ACTION' });
      return;
    }

    // =========================================================================
    // Cal.id Event Resolution
    // =========================================================================
    const ev = parseCalIdEventPayload(row.recovery_payload);
    if (!ev) {
      res.status(409).json({ error: 'Unparseable Cal.id event record.' });
      return;
    }

    if (action === 'reevaluate') {
      const allowedStates = [
        'pending',
        'failed_retryable',
        'unmatched',
        'ambiguous',
        'conflict',
        'manual_review',
      ] as const;
      if (!allowedStates.includes(ev.eventState as (typeof allowedStates)[number])) {
        res.status(409).json({
          error: 'This Cal.id event cannot be re-evaluated from its current state.',
          code: 'INVALID_STATE_TRANSITION',
          state: ev.eventState,
        });
        return;
      }
      const processingOwner = `admin:${crypto.randomUUID()}`;
      const claimed = await claimCalIdEventForAdminReeval(
        row.id,
        allowedStates,
        nowIso,
        { query: queryFn },
        {
          processingOwner,
          expectedUpdatedAtIso: expectedUpdatedAtIso || classifiedBefore.updatedAtIso,
        }
      );
      if (!claimed) {
        const latest = await loadReconciliationRow(row.id, queryFn);
        res.status(409).json({
          error: 'This event is already being processed or changed in the background. Refresh to check the latest status.',
          code: 'STALE_STATE_CONFLICT',
          ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
        });
        return;
      }

      const calIdFallbackUrl = await getCalIdFallbackUrl();
      const result = await processPersistedCalIdEvent(row.id, ev, {
        queryFn,
        withTransactionFn,
        calIdFallbackUrl,
        checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
        getNowMs,
        getEnv: deps.getEnv,
        attemptNumber: row.attempts + 1,
        processingOwner,
        adminReevalAudit: {
          actorRef,
          previousState: ev.eventState,
          evidenceRef: evidenceRef || null,
          reasonCode,
          createdAtIso: nowIso,
        },
      });

      if (result.responseBody.reason === 'STALE_STATE_CONFLICT') {
        const latest = await loadReconciliationRow(row.id, queryFn);
        res.status(409).json({
          ok: false,
          code: 'STALE_STATE_CONFLICT',
          error: 'This event changed concurrently while being re-evaluated. Refresh to review the latest status.',
          ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
        });
        return;
      }

      if (result.persistedJobs && !deps.disablePostCommitDispatch) {
        void dispatchPostBookingJobsFn(result.persistedJobs, {
          sendWhatsAppNotification: deps.sendWhatsAppNotification,
          sendTelegramNotification: deps.sendTelegramNotification,
          checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
          getNowMs,
          getEnv: deps.getEnv,
        }).catch(() => {});
      }

      const latest = await loadReconciliationRow(row.id, queryFn);
      res.json({
        ok: result.outcome === 'processed' || result.outcome === 'ignored',
        outcome: result.outcome,
        id: row.id,
        item: latest ? classifyBookingReconciliationRow(latest) : undefined,
      });
      return;
    }

    if (action === 'requeue_recovery') {
      const requeueAllowedStates = [
        'pending',
        'failed_retryable',
        'unmatched',
        'manual_review',
      ] as const;
      if (ev.eventState === 'conflict' || ev.eventState === 'ambiguous') {
        res.status(409).json({
          error: 'Ambiguous or conflicting Cal.id events cannot be blindly requeued. Use Re-check Identifiers after resolving the underlying conflict.',
          code: 'INVALID_STATE_TRANSITION',
          state: ev.eventState,
        });
        return;
      }
      if (!requeueAllowedStates.includes(ev.eventState as (typeof requeueAllowedStates)[number])) {
        res.status(409).json({
          error: 'This Cal.id event cannot be requeued from its current state.',
          code: 'INVALID_STATE_TRANSITION',
          state: ev.eventState,
        });
        return;
      }
      if (
        ev.eventState === 'manual_review' &&
        ev.reasonCode &&
        PERMANENT_CAL_ID_FAILURE_CODES.has(ev.reasonCode)
      ) {
        res.status(409).json({
          error:
            'This Cal.id event failed a permanent validation or correlation check and cannot be blindly requeued for automatic retry.',
          code: 'PERMANENT_VALIDATION_FAILURE',
          reasonCode: ev.reasonCode,
        });
        return;
      }
      const auditEntry: AdminReconciliationAuditEntry = {
        action: 'requeue_recovery',
        actorRef,
        verificationSource: 'system',
        previousState: ev.eventState,
        nextState: 'failed_retryable',
        evidenceRef: evidenceRef || null,
        reasonCode: reasonCode === 'ADMIN_RESOLVED' ? 'ADMIN_REQUEUED' : reasonCode,
        createdAtIso: nowIso,
      };
      const updated = await updateCalIdEventOutcome(
        row.id,
        {
          status: 'failed',
          eventState: 'failed_retryable',
          reasonCode: auditEntry.reasonCode,
          manualReconciliation: false,
          adminAuditEntry: auditEntry,
          nowIso,
          expectedStatuses: ['received', 'failed'],
          expectedStates: [ev.eventState],
          expectedUpdatedAtIso: expectedUpdatedAtIso || classifiedBefore.updatedAtIso,
        },
        { query: queryFn }
      );
      if (!updated) {
        const latest = await loadReconciliationRow(row.id, queryFn);
        res.status(409).json({
          error: 'This event changed while you were reviewing it. Refresh to view the latest status.',
          code: 'STALE_STATE_CONFLICT',
          ...(latest ? { item: classifyBookingReconciliationRow(latest) } : {}),
        });
        return;
      }
      const latest = await loadReconciliationRow(row.id, queryFn);
      res.json({
        ok: true,
        id: row.id,
        state: 'failed_retryable',
        item: latest ? classifyBookingReconciliationRow(latest) : undefined,
      });
      return;
    }

    res.status(400).json({
      error: 'Unsupported reconciliation action for Cal.id event. Blind confirmation and arbitrary lead reassignment are not permitted.',
      code: 'UNSUPPORTED_ACTION',
    });
  };
}
