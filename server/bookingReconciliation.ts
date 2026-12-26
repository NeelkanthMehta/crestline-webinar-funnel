import crypto from 'node:crypto';
import type { MatchedLeadBookingRow, QueryRunner } from './db.ts';
import {
  getPool,
  normalizePhoneKey,
  parseBrowserEnv,
  resolveLeadBookingRouting,
  withTransaction,
} from './db.ts';
import {
  acquirePhoneLifecycleLock,
  applyCalIdRescheduleInTx,
  applyWebinarRescheduleInTx,
  type BookingNotificationDeps,
  cancelCalIdBookingAndReminders,
  cancelPendingLeadNudges,
  deriveCalIdMeetingPlatform,
  dispatchPersistedPostBookingJobs,
  formatIstEventDateTime,
  isPgLockTimeoutError,
  type PersistedPostBookingJobs,
  prepareAndPersistPostBookingJobs,
  sanitizeDlWebinarJoinUrl,
} from './notificationScheduler.ts';
import { updateLeadLastMeaningfulInteraction } from './privacyInteraction.ts';
import {
  CAL_ID_PROVIDER,
  claimCalIdEventForProcessing,
  claimWebinarOpForLocalFinalization,
  findPendingLocalFinalizationWebinarOps,
  findRecoverableCalIdEvents,
  markStaleCalIdEventsForManualReview,
  markStaleWebinarOpsUncertain,
  markWebinarBookingOpCompleted,
  markWebinarBookingOpLocalFinalizationPending,
  markWebinarBookingOpManualReview,
  MAX_BOOKING_EVENT_ATTEMPTS,
  parseCalIdEventPayload,
  parseWebinarOpPayload,
  updateCalIdEventOutcome,
  WEBINAR_OP_PROVIDER,
  type AdminReconciliationAuditEntry,
  type CalIdEventPayload,
  type VerificationSource,
  type WebinarOpPayload,
} from './bookingOperations.ts';
import type { CronExecutionBudget } from './cronBudget.ts';
import { isUncertainSessionError } from './cronBudget.ts';

type CalIdLeadRow = MatchedLeadBookingRow & { created_at?: string | Date | null };

export class CalIdCasConflictError extends Error {
  readonly code = 'STALE_STATE_CONFLICT' as const;
  constructor(message = 'Cal.id event ownership or state changed concurrently; transaction rolled back.') {
    super(message);
    this.name = 'CalIdCasConflictError';
  }
}

function hasExplicitTimezone(raw: string): boolean {
  return /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(raw.trim());
}

function parseStrictUtcTimestampMs(raw: string | Date | null | undefined): number | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const trimmed = String(raw).trim();
  if (!trimmed || !hasExplicitTimezone(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export type CalIdLeadMatchResult =
  | { kind: 'matched'; lead: CalIdLeadRow; matchSource: 'booking_uid' | 'phone' }
  | { kind: 'unmatched'; reasonCode: 'MISSING_IDENTIFIERS' | 'LEAD_NOT_FOUND' }
  | { kind: 'ambiguous'; reasonCode: 'MULTIPLE_LEADS_FOR_PHONE'; candidateLeadIds: number[] }
  | { kind: 'conflict'; reasonCode: 'UID_PHONE_CONFLICT'; candidateLeadIds: number[] };

/**
 * Authoritative Cal.id lead matching hierarchy (ZERO name-only matching).
 *
 * 1. Verified `cal_booking_uid` (`rescheduleUid || bookingUid`).
 * 2. Unambiguous normalized 10-digit phone match (must match EXACTLY 1 lead).
 * 3. If both UID and valid phone are supplied and disagree -> `conflict`.
 * 4. If multiple leads share the phone -> `ambiguous` (never pick newest/first).
 * 5. If neither UID nor valid phone matches -> `unmatched`.
 */
export async function matchCalIdLeadSafely(
  input: {
    bookingUid: string | null;
    rescheduleUid: string | null;
    phoneKey: string | null;
  },
  queryFn: QueryRunner['query']
): Promise<CalIdLeadMatchResult> {
  const lookupUid = (input.rescheduleUid || input.bookingUid || '').trim() || null;
  const phoneKey = input.phoneKey ? normalizePhoneKey(input.phoneKey) : null;

  if (!lookupUid && !phoneKey) {
    return { kind: 'unmatched', reasonCode: 'MISSING_IDENTIFIERS' };
  }

  let uidMatches: CalIdLeadRow[] = [];
  if (lookupUid) {
    const uidRes = await queryFn<CalIdLeadRow>(
      `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
              assigned_downline_id, assignment_source, downline_counted,
              utm_source, utm_campaign, utm_content, ref_id,
              cal_booking_uid, appointment_start_at, appointment_join_url,
              booking_cancelled_at, booking_status, created_at,
              whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
       FROM leads
       WHERE cal_booking_uid = $1
       ORDER BY id ASC
       LIMIT 5`,
      [lookupUid]
    );
    uidMatches = uidRes.rows;
  }

  let phoneMatches: CalIdLeadRow[] = [];
  if (phoneKey) {
    const phoneRes = await queryFn<CalIdLeadRow>(
      `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
              assigned_downline_id, assignment_source, downline_counted,
              utm_source, utm_campaign, utm_content, ref_id,
              cal_booking_uid, appointment_start_at, appointment_join_url,
              booking_cancelled_at, booking_status, created_at,
              whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
       FROM leads
       WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), length($1)) = $1
       ORDER BY id ASC
       LIMIT 5`,
      [phoneKey]
    );
    phoneMatches = phoneRes.rows;
  }

  if (uidMatches.length > 1) {
    return {
      kind: 'ambiguous',
      reasonCode: 'MULTIPLE_LEADS_FOR_PHONE',
      candidateLeadIds: uidMatches.map((r) => r.id),
    };
  }

  if (uidMatches.length === 1) {
    const uidLead = uidMatches[0];
    const uidLeadPhoneKey = normalizePhoneKey(uidLead.phone);
    if (phoneKey && uidLeadPhoneKey && uidLeadPhoneKey !== phoneKey) {
      const candidateIds = Array.from(
        new Set([uidLead.id, ...phoneMatches.map((r) => r.id)])
      );
      return {
        kind: 'conflict',
        reasonCode: 'UID_PHONE_CONFLICT',
        candidateLeadIds: candidateIds,
      };
    }
    return { kind: 'matched', lead: uidLead, matchSource: 'booking_uid' };
  }

  if (phoneKey) {
    if (phoneMatches.length > 1) {
      return {
        kind: 'ambiguous',
        reasonCode: 'MULTIPLE_LEADS_FOR_PHONE',
        candidateLeadIds: phoneMatches.map((r) => r.id),
      };
    }
    if (phoneMatches.length === 1) {
      return { kind: 'matched', lead: phoneMatches[0], matchSource: 'phone' };
    }
  }

  return { kind: 'unmatched', reasonCode: 'LEAD_NOT_FOUND' };
}

export async function hasProcessedCancellationForCalUid(
  bookingUid: string | null,
  runner: QueryRunner
): Promise<boolean> {
  if (!bookingUid) return false;
  // Matches both processed cancellations and unverified/manual_review cancellations
  // for the EXACT same booking UID so an out-of-order cancel-before-create still
  // prevents resurrection without cancelling an unrelated lead journey.
  const res = await runner.query<{ id: number }>(
    `SELECT id FROM webhook_events
     WHERE provider = $1
       AND event_type IN ('BOOKING_CANCELLED', 'BOOKING_CANCELED', 'BOOKING_REJECTED')
       AND (
         status = 'processed'
         OR COALESCE(recovery_payload->>'eventState', '') = 'manual_review'
       )
       AND (
         recovery_payload->>'bookingUid' = $2
         OR ref_id = $3
       )
     LIMIT 1`,
    [CAL_ID_PROVIDER, bookingUid, bookingUid.slice(0, 32)]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

/**
 * Checks durable Cal.id event history to determine whether `candidateUid` has
 * already been superseded by a newer booking UID (`rescheduleUid = candidateUid`
 * transitioning to a different `bookingUid`).
 *
 * Returns the successor `bookingUid` if superseded, otherwise `null`.
 */
export async function findSupersedingCalBookingUid(
  candidateUid: string | null,
  runner: QueryRunner
): Promise<string | null> {
  const clean = (candidateUid || '').trim();
  if (!clean) return null;
  const res = await runner.query<{ successor_uid: string | null }>(
    `SELECT recovery_payload->>'bookingUid' AS successor_uid
     FROM webhook_events
     WHERE provider = $1
       AND status = 'processed'
       AND recovery_payload->>'rescheduleUid' = $2
       AND recovery_payload->>'bookingUid' IS NOT NULL
       AND recovery_payload->>'bookingUid' <> ''
       AND recovery_payload->>'bookingUid' <> $2
     ORDER BY processed_at DESC NULLS LAST, id DESC
     LIMIT 1`,
    [CAL_ID_PROVIDER, clean]
  );
  const successor = res.rows[0]?.successor_uid;
  return typeof successor === 'string' && successor.trim() ? successor.trim() : null;
}

export async function isCalIdBookingUidSuperseded(
  candidateUid: string | null,
  runner: QueryRunner
): Promise<boolean> {
  const successor = await findSupersedingCalBookingUid(candidateUid, runner);
  return successor !== null;
}

export interface FinalizeWebinarOpResult {
  finalized: boolean;
  reason?: 'lead_missing_or_erased' | 'booking_cancelled' | 'lock_timeout' | 'db_error';
  registrationId: number | null;
  finalDownlineId: number | null;
  persistedJobs: PersistedPostBookingJobs | null;
  startChanged: boolean;
  previousStartIso: string | null;
  leadForDispatch: MatchedLeadBookingRow | null;
}

/**
 * Atomically finalizes an already-externally-accepted Webinar.gg operation
 * inside a single phone-locked PostgreSQL transaction:
 * - Revalidates authoritative lead exists (never resurrects erased/cancelled bookings).
 * - Updates `leads`, upserts `webinar_registrations`, logs session/telemetry.
 * - Persists transactional confirmation & reminder jobs.
 * - Marks the durable op `completed` and strips private join tokens.
 */
export async function finalizeWebinarBookingLocally(
  input: {
    opId: number;
    opPayload: WebinarOpPayload;
    effectiveJoinUrl: string;
    hasJoinToken: boolean;
    nowIso: string;
    fallbackTimeLabel?: string;
    useLegacyPostCommitNotify?: boolean;
    useLegacyReschedule?: boolean;
    onBeforeTxCommit?: () => Promise<void>;
    evidenceRef?: string | null;
    verificationSource?: VerificationSource;
    externalBookingRef?: string | null;
    reasonCode?: string | null;
    adminAuditEntry?: AdminReconciliationAuditEntry | null;
    /** Optional authoritative owner guard for CAS verification inside the final tx. */
    expectedDispatchOwner?: string | null;
  },
  deps: {
    withTransactionFn?: typeof withTransaction;
    persistPostBookingJobsFn?: typeof prepareAndPersistPostBookingJobs;
    applyWebinarRescheduleInTxFn?: typeof applyWebinarRescheduleInTx;
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
  } = {}
): Promise<FinalizeWebinarOpResult> {
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const persistPostBookingJobsFn = deps.persistPostBookingJobsFn ?? prepareAndPersistPostBookingJobs;
  const applyWebinarRescheduleInTxFn = deps.applyWebinarRescheduleInTxFn ?? applyWebinarRescheduleInTx;
  const op = input.opPayload;

  return withTransactionFn(async (client) => {
    let leadPhoneKey: string | null = null;
    if (op.phoneKey) {
      leadPhoneKey = await acquirePhoneLifecycleLock(client, op.phoneKey);
    }

    // Re-verify durable op has not been erased concurrently before mutating any lead/registration rows.
    const opStateCheck = await client.query<{ op_state: string | null; owner: string | null }>(
      `SELECT recovery_payload->>'opState' AS op_state,
              recovery_payload->>'dispatchOwner' AS owner
       FROM webhook_events
       WHERE id = $1 AND provider = $2
       FOR UPDATE`,
      [input.opId, WEBINAR_OP_PROVIDER]
    );
    const liveOpRow = opStateCheck.rows[0];
    if (liveOpRow && liveOpRow.op_state === 'erased') {
      return {
        finalized: false,
        reason: 'lead_missing_or_erased',
        registrationId: null,
        finalDownlineId: null,
        persistedJobs: null,
        startChanged: false,
        previousStartIso: null,
        leadForDispatch: null,
      };
    }
    if (
      liveOpRow &&
      input.expectedDispatchOwner &&
      liveOpRow.owner !== input.expectedDispatchOwner
    ) {
      return {
        finalized: false,
        reason: 'lock_timeout',
        registrationId: null,
        finalDownlineId: null,
        persistedJobs: null,
        startChanged: false,
        previousStartIso: null,
        leadForDispatch: null,
      };
    }

    let authLead: MatchedLeadBookingRow | undefined;
    if (op.leadId !== null) {
      const freshLeadRes = await client.query<MatchedLeadBookingRow & { booking_cancelled_at?: string | Date | null }>(
        `SELECT id, session_id, name, age, sex, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                booking_cancelled_at, booking_status, webinar_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE id = $1
         LIMIT 1`,
        [op.leadId]
      );
      authLead = freshLeadRes.rows[0];
      if (!authLead) {
        await markWebinarBookingOpManualReview(
          input.opId,
          'LEAD_MISSING_OR_ERASED',
          'Lead no longer exists before local booking finalization; refusing to resurrect.',
          input.nowIso,
          client
        );
        return {
          finalized: false,
          reason: 'lead_missing_or_erased',
          registrationId: null,
          finalDownlineId: null,
          persistedJobs: null,
          startChanged: false,
          previousStartIso: null,
          leadForDispatch: null,
        };
      }
      // If a phone lock wasn't acquired yet because op lacked phoneKey, lock now.
      if (!leadPhoneKey) {
        leadPhoneKey = await acquirePhoneLifecycleLock(client, authLead.phone);
      }
    }

    // Revalidate no existing cancelled registration for this webinar+email before finalizing
    const normalizedEmail = (op.email || authLead?.email || '').trim().toLowerCase();
    if (normalizedEmail) {
      const existingCheck = await client.query<{
        id: number;
        status: string | null;
        cancelled_at: string | Date | null;
        webinar_start_utc: Date | string | null;
      }>(
        `SELECT id, status, cancelled_at, webinar_start_utc
         FROM webinar_registrations
         WHERE webinar_id = $1 AND email = $2
         LIMIT 1`,
        [op.webinarId, normalizedEmail]
      );
      const ex = existingCheck.rows[0];
      if (ex && (ex.status === 'cancelled' || ex.cancelled_at)) {
        await markWebinarBookingOpManualReview(
          input.opId,
          'BOOKING_ALREADY_CANCELLED',
          'Webinar registration was cancelled before local finalization; refusing to resurrect.',
          input.nowIso,
          client
        );
        return {
          finalized: false,
          reason: 'booking_cancelled',
          registrationId: ex.id,
          finalDownlineId: authLead?.assigned_downline_id ?? null,
          persistedJobs: null,
          startChanged: false,
          previousStartIso: null,
          leadForDispatch: null,
        };
      }
    }

    // Also guard against lead-level cancellation when this webinar matches lead.webinar_id
    if (
      authLead &&
      (authLead as { booking_cancelled_at?: string | Date | null; webinar_id?: string | null }).booking_cancelled_at &&
      ((authLead as { webinar_id?: string | null }).webinar_id === op.webinarId ||
        !(authLead as { webinar_id?: string | null }).webinar_id)
    ) {
      await markWebinarBookingOpManualReview(
        input.opId,
        'LEAD_BOOKING_CANCELLED',
        'Lead booking was cancelled before local finalization; refusing to resurrect.',
        input.nowIso,
        client
      );
      return {
        finalized: false,
        reason: 'booking_cancelled',
        registrationId: null,
        finalDownlineId: authLead.assigned_downline_id ?? null,
        persistedJobs: null,
        startChanged: false,
        previousStartIso: null,
        leadForDispatch: null,
      };
    }

    const effectiveSessionId = op.sessionId || authLead?.session_id || '';
    const uaHeader = op.uaHeader || '';
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);
    const webinarStartUtc = op.webinarStartUtc;
    const effectiveJoinUrl = input.effectiveJoinUrl || op.webinarUrl;
    const effectiveName = op.fullName || authLead?.name || 'Prospect';
    const effectivePhone = authLead?.phone || op.phoneKey || '';

    let finalDownlineId: number | null = authLead?.assigned_downline_id ?? null;
    let registrationId: number | null = null;
    let previousStartIso: string | null = null;
    let persistedJobs: PersistedPostBookingJobs | null = null;
    let startChanged = false;

    if (authLead) {
      const routing = await resolveLeadBookingRouting(client, authLead, input.nowIso);
      finalDownlineId = routing.finalDownlineId;

      await client.query(
        `UPDATE leads
         SET booking_status = CASE WHEN booking_status = 'lead' THEN 'booked' ELSE booking_status END,
             booked_at = COALESCE(booked_at, $1::text),
             booking_cancelled_at = NULL,
             booking_event_name = $9,
             webinar_slot = $2,
             webinar_id = $3,
             assigned_downline_id = $4,
             downline_slot = $5,
             assignment_source = $6,
             downline_counted = CASE WHEN $7::boolean THEN 1 ELSE downline_counted END
         WHERE id = $8`,
        [
          input.nowIso,
          op.webinarSlot || 'series',
          op.webinarId,
          routing.finalDownlineId,
          routing.finalSlotNumber,
          routing.finalSource,
          routing.shouldIncrementCount,
          authLead.id,
          op.webinarTitle,
        ]
      );

      await updateLeadLastMeaningfulInteraction(
        {
          leadId: authLead.id,
          eventAt: input.nowIso,
          source: 'webinar_registered',
        },
        client
      );

      if (op.webinarId && normalizedEmail) {
        const existingRegRes = await client.query<{
          id: number;
          webinar_start_utc: Date | string | null;
        }>(
          `SELECT id, webinar_start_utc FROM webinar_registrations
           WHERE webinar_id = $1 AND email = $2
           LIMIT 1`,
          [op.webinarId, normalizedEmail]
        );
        if (existingRegRes.rows[0]?.webinar_start_utc) {
          previousStartIso = new Date(existingRegRes.rows[0].webinar_start_utc).toISOString();
        }

        const regStatus = webinarStartUtc ? 'confirmed' : 'pending_schedule';
        const regRes = await client.query<{ id: number }>(
          `INSERT INTO webinar_registrations (
            lead_id, session_id, webinar_id, webinar_title, webinar_start_utc,
            webinar_url, email, phone, full_name, status, cancelled_at
          ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, NULL)
          ON CONFLICT (webinar_id, email) DO UPDATE SET
            lead_id = COALESCE(EXCLUDED.lead_id, webinar_registrations.lead_id),
            session_id = COALESCE(NULLIF(EXCLUDED.session_id, ''), webinar_registrations.session_id),
            webinar_title = EXCLUDED.webinar_title,
            webinar_start_utc = COALESCE(EXCLUDED.webinar_start_utc, webinar_registrations.webinar_start_utc),
            webinar_url = CASE WHEN EXCLUDED.webinar_url <> '' THEN EXCLUDED.webinar_url ELSE webinar_registrations.webinar_url END,
            phone = EXCLUDED.phone,
            full_name = EXCLUDED.full_name,
            status = CASE
              WHEN COALESCE(EXCLUDED.webinar_start_utc, webinar_registrations.webinar_start_utc) IS NOT NULL THEN 'confirmed'
              ELSE 'pending_schedule'
            END,
            cancelled_at = NULL
          RETURNING id`,
          [
            authLead.id,
            effectiveSessionId || null,
            op.webinarId,
            op.webinarTitle,
            webinarStartUtc,
            effectiveJoinUrl,
            normalizedEmail,
            effectivePhone,
            effectiveName,
            regStatus,
          ]
        );
        registrationId = regRes.rows[0]?.id ?? null;
      }

      const leadWithEmail = {
        ...authLead,
        email: normalizedEmail || authLead.email || null,
      };
      startChanged =
        Boolean(webinarStartUtc) &&
        Boolean(previousStartIso) &&
        previousStartIso !== new Date(webinarStartUtc!).toISOString();

      if (startChanged && registrationId && webinarStartUtc) {
        if (!input.useLegacyReschedule) {
          const reschedOut = await applyWebinarRescheduleInTxFn(
            {
              registrationId,
              lead: leadWithEmail,
              downlineId: finalDownlineId,
              webinarId: op.webinarId,
              webinarTitle: op.webinarTitle,
              newStartUtc: webinarStartUtc,
              newLeadJoinUrl: effectiveJoinUrl,
              previousStartIso,
              bookingRef: `WEB-${op.webinarId}-${registrationId}`,
              skipIfUnchanged: false,
            },
            client,
            {
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs: deps.getNowMs,
              getEnv: deps.getEnv,
            }
          );
          persistedJobs = reschedOut.persisted;
        } else {
          await cancelPendingLeadNudges(
            authLead.id,
            'booking_confirmed',
            client,
            leadPhoneKey,
            { lockAlreadyHeld: true }
          );
        }
      } else if (!input.useLegacyPostCommitNotify) {
        persistedJobs = await persistPostBookingJobsFn(
          {
            bookingType: 'webinar_gg',
            lead: leadWithEmail,
            downlineId: finalDownlineId,
            eventName: op.webinarTitle,
            eventStartUtc: webinarStartUtc,
            fallbackTimeLabel:
              input.fallbackTimeLabel ??
              (webinarStartUtc ? formatIstEventDateTime(webinarStartUtc) : undefined),
            leadJoinUrl: effectiveJoinUrl,
            dlJoinUrl: sanitizeDlWebinarJoinUrl(effectiveJoinUrl),
            bookingRef: `WEB-${op.webinarId}-${registrationId ?? authLead.id}`,
            bookingKeySuffix: `webinar:${op.webinarId}`,
            webinarRegistrationId: registrationId,
            webinarId: op.webinarId,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
            lockAlreadyHeld: true,
          }
        );
      } else {
        await cancelPendingLeadNudges(
          authLead.id,
          'booking_confirmed',
          client,
          leadPhoneKey,
          { lockAlreadyHeld: true }
        );
      }
    }

    if (effectiveSessionId) {
      await client.query(
        `INSERT INTO funnel_sessions (
          session_id, utm_source, utm_campaign, utm_content, ref_id,
          browser_env, browser_group, user_agent, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (session_id) DO NOTHING`,
        [
          effectiveSessionId,
          authLead?.utm_source || 'direct',
          authLead?.utm_campaign || 'unassigned',
          authLead?.utm_content || 'default',
          authLead?.ref_id || 'DIRECT',
          browser_env,
          browser_group,
          uaHeader.slice(0, 400),
          input.nowIso,
        ]
      );

      await client.query(
        `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
         VALUES ($1, $2, 'booking_click', $3)
         ON CONFLICT (session_id, event_type) DO NOTHING`,
        [effectiveSessionId, authLead?.id ?? null, input.nowIso]
      );
    }

    if (input.onBeforeTxCommit) {
      await input.onBeforeTxCommit();
    }

    const finalizedMarked = await markWebinarBookingOpCompleted(
      input.opId,
      {
        nowIso: input.nowIso,
        routeMode: op.routeMode,
        operationKey: op.operationKey,
        leadId: op.leadId,
        webinarId: op.webinarId,
        registrationId,
        webinarStartUtc,
        webinarUrl: effectiveJoinUrl,
        inviteAccepted: op.inviteAccepted,
        hasJoinToken: input.hasJoinToken,
        phoneKey: op.phoneKey,
        verificationSource: input.verificationSource ?? 'provider_verified',
        externalBookingRef: input.externalBookingRef ?? null,
        reasonCode: input.reasonCode ?? null,
        evidenceRef: input.evidenceRef ?? null,
        adminAuditEntry: input.adminAuditEntry ?? null,
      },
      client
    );
    if (!finalizedMarked) {
      throw new Error('BOOKING_OP_STATE_CHANGED_DURING_FINALIZATION');
    }

    return {
      finalized: true,
      registrationId,
      finalDownlineId,
      persistedJobs,
      startChanged,
      previousStartIso,
      leadForDispatch: authLead
        ? { ...authLead, email: normalizedEmail || authLead.email || null }
        : null,
    };
  });
}

export interface CalIdEventProcessResult {
  httpStatus: number;
  responseBody: Record<string, unknown>;
  outcome:
    | 'processed'
    | 'ignored'
    | 'unmatched'
    | 'ambiguous'
    | 'conflict'
    | 'failed_retryable'
    | 'deduplicated';
  persistedJobs: PersistedPostBookingJobs | null;
}

/**
 * Processes an already-persisted durable Cal.id webhook event using the
 * authoritative matching hierarchy (zero name-only matching), ordering/cancel
 * guards, normalized-phone locking, and controlled 55P03 contention handling.
 */
export async function processPersistedCalIdEvent(
  eventId: number,
  eventPayload: CalIdEventPayload,
  deps: {
    queryFn?: QueryRunner['query'];
    withTransactionFn?: typeof withTransaction;
    cancelCalIdBookingFn?: typeof cancelCalIdBookingAndReminders;
    cancelRunner?: QueryRunner;
    persistPostBookingJobsFn?: typeof prepareAndPersistPostBookingJobs;
    applyCalIdRescheduleInTxFn?: typeof applyCalIdRescheduleInTx;
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    calIdFallbackUrl: string;
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
    onBeforeTxCommit?: () => Promise<void>;
    attemptNumber?: number;
    processingOwner?: string | null;
    adminReevalAudit?: {
      actorRef: string;
      previousState: string;
      evidenceRef: string | null;
      reasonCode: string;
      createdAtIso: string;
    } | null;
  }
): Promise<CalIdEventProcessResult> {
  const queryFn = deps.queryFn ?? getPool().query.bind(getPool());
  const withTransactionFn = deps.withTransactionFn ?? withTransaction;
  const cancelCalIdBookingFn = deps.cancelCalIdBookingFn ?? cancelCalIdBookingAndReminders;
  const persistPostBookingJobsFn = deps.persistPostBookingJobsFn ?? prepareAndPersistPostBookingJobs;
  const applyCalIdRescheduleInTxFn = deps.applyCalIdRescheduleInTxFn ?? applyCalIdRescheduleInTx;
  const nowIso = new Date((deps.getNowMs ?? Date.now)()).toISOString();
  const normEvent = eventPayload.normalizedEvent;

  const isCalCreated = !normEvent || normEvent.includes('BOOKING_CREATED');
  const isCalRescheduled =
    normEvent.includes('BOOKING_RESCHEDULED') || normEvent.includes('BOOKING_UPDATED');
  const isCalCancelled =
    normEvent.includes('BOOKING_CANCELLED') ||
    normEvent.includes('BOOKING_CANCELED') ||
    normEvent.includes('BOOKING_REJECTED');

  const runnerLike: QueryRunner = { query: queryFn };
  const casGuard = {
    expectedStatuses: ['processing'] as const,
    expectedStates: ['processing'] as const,
    ...(deps.processingOwner ? { expectedProcessingOwner: deps.processingOwner } : {}),
  };
  const makeAuditEntry = (
    nextState: string,
    outcomeReason: string | null | undefined
  ): AdminReconciliationAuditEntry | null => {
    if (!deps.adminReevalAudit) return null;
    return {
      action: 'reevaluate',
      actorRef: deps.adminReevalAudit.actorRef,
      verificationSource: 'system',
      previousState: deps.adminReevalAudit.previousState,
      nextState,
      evidenceRef: deps.adminReevalAudit.evidenceRef,
      reasonCode:
        deps.adminReevalAudit.reasonCode === 'ADMIN_RESOLVED' && outcomeReason
          ? outcomeReason
          : deps.adminReevalAudit.reasonCode,
      createdAtIso: deps.adminReevalAudit.createdAtIso,
    };
  };
  const staleConflictResult = (): CalIdEventProcessResult => ({
    httpStatus: 200,
    responseBody: {
      ok: true,
      deduplicated: true,
      conflict: true,
      reason: 'STALE_STATE_CONFLICT',
      eventId,
    },
    outcome: 'conflict',
    persistedJobs: null,
  });

  // Flag genuinely ambiguous event identities (missing bookingUid, rescheduleUid, AND providerEventId)
  // for review instead of silently discarding or collapsing unrelated bookings.
  if (eventPayload.identityAmbiguous) {
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: 'ambiguous',
        reasonCode: 'MISSING_EVENT_IDENTITY',
        errorDetails: 'MISSING_EVENT_IDENTITY: Event lacks bookingUid, rescheduleUid, and providerEventId; retained for review.',
        manualReconciliation: true,
        adminAuditEntry: makeAuditEntry('ambiguous', 'MISSING_EVENT_IDENTITY'),
        nowIso,
        ...casGuard,
      },
      runnerLike
    );
    if (!updated) return staleConflictResult();
    return {
      httpStatus: 200,
      responseBody: {
        ok: true,
        accepted: true,
        status: 'manual_reconciliation_required',
        reason: 'MISSING_EVENT_IDENTITY',
        eventId,
      },
      outcome: 'ambiguous',
      persistedJobs: null,
    };
  }

  // Superseded booking UID protection BEFORE phone-based matching fallback!
  // An obsolete UID MUST NEVER fall back to phone matching to cancel or overwrite a newer booking.
  if (eventPayload.bookingUid && !eventPayload.rescheduleUid) {
    const successor = await findSupersedingCalBookingUid(eventPayload.bookingUid, runnerLike);
    if (successor) {
      const updated = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'ignored',
          eventState: 'ignored',
          reasonCode: 'SUPERSEDED_BOOKING_UID',
          errorDetails: null,
          redactOnTerminal: true,
          adminAuditEntry: makeAuditEntry('ignored', 'SUPERSEDED_BOOKING_UID'),
          nowIso,
          ...casGuard,
        },
        runnerLike
      );
      if (!updated) return staleConflictResult();
      return {
        httpStatus: 200,
        responseBody: {
          ok: true,
          ignored: true,
          reason: 'SUPERSEDED_BOOKING_UID',
          eventId,
        },
        outcome: 'ignored',
        persistedJobs: null,
      };
    }
  }
  if (eventPayload.rescheduleUid) {
    const reschedFromSuccessor = await findSupersedingCalBookingUid(
      eventPayload.rescheduleUid,
      runnerLike
    );
    if (reschedFromSuccessor && reschedFromSuccessor !== eventPayload.bookingUid) {
      const updated = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'ignored',
          eventState: 'ignored',
          reasonCode: 'SUPERSEDED_BOOKING_UID',
          errorDetails: null,
          redactOnTerminal: true,
          adminAuditEntry: makeAuditEntry('ignored', 'SUPERSEDED_BOOKING_UID'),
          nowIso,
          ...casGuard,
        },
        runnerLike
      );
      if (!updated) return staleConflictResult();
      return {
        httpStatus: 200,
        responseBody: {
          ok: true,
          ignored: true,
          reason: 'SUPERSEDED_BOOKING_UID',
          eventId,
        },
        outcome: 'ignored',
        persistedJobs: null,
      };
    }
    if (eventPayload.bookingUid) {
      const targetSuccessor = await findSupersedingCalBookingUid(
        eventPayload.bookingUid,
        runnerLike
      );
      if (targetSuccessor) {
        const updated = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'ignored',
            eventState: 'ignored',
            reasonCode: 'SUPERSEDED_BOOKING_UID',
            errorDetails: null,
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('ignored', 'SUPERSEDED_BOOKING_UID'),
            nowIso,
            ...casGuard,
          },
          runnerLike
        );
        if (!updated) return staleConflictResult();
        return {
          httpStatus: 200,
          responseBody: {
            ok: true,
            ignored: true,
            reason: 'SUPERSEDED_BOOKING_UID',
            eventId,
          },
          outcome: 'ignored',
          persistedJobs: null,
        };
      }
    }
  }

  const match = await matchCalIdLeadSafely(
    {
      bookingUid: eventPayload.bookingUid,
      rescheduleUid: eventPayload.rescheduleUid,
      phoneKey: eventPayload.phoneKey,
    },
    queryFn
  );

  if (match.kind === 'conflict' || match.kind === 'ambiguous') {
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: match.kind,
        reasonCode: match.reasonCode,
        errorDetails: `${match.reasonCode}: Manual reconciliation required before mutating booking or notifying.`,
        candidateLeadIds: match.candidateLeadIds,
        manualReconciliation: true,
        adminAuditEntry: makeAuditEntry(match.kind, match.reasonCode),
        nowIso,
        ...casGuard,
      },
      runnerLike
    );
    if (!updated) return staleConflictResult();
    return {
      httpStatus: 200,
      responseBody: {
        ok: true,
        accepted: true,
        status: 'manual_reconciliation_required',
        reason: match.reasonCode,
        eventId,
      },
      outcome: match.kind,
      persistedJobs: null,
    };
  }

  if (match.kind === 'unmatched') {
    const attemptNum = deps.attemptNumber ?? 1;
    const isTerminalManual =
      match.reasonCode === 'MISSING_IDENTIFIERS' || attemptNum >= MAX_BOOKING_EVENT_ATTEMPTS;
    const nextState = isTerminalManual ? 'manual_review' : 'unmatched';
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: nextState,
        reasonCode: match.reasonCode,
        errorDetails: `${match.reasonCode}: Event persisted durably; ${isTerminalManual ? 'manual reconciliation required.' : 'retained for bounded recovery.'}`,
        manualReconciliation: isTerminalManual,
        adminAuditEntry: makeAuditEntry(nextState, match.reasonCode),
        nowIso,
        ...casGuard,
      },
      runnerLike
    );
    if (!updated) return staleConflictResult();
    return {
      httpStatus: 200,
      responseBody: {
        ok: true,
        accepted: true,
        status: isTerminalManual ? 'manual_reconciliation_required' : 'pending_recovery',
        reason: match.reasonCode,
        eventId,
      },
      outcome: 'unmatched',
      persistedJobs: null,
    };
  }

  const matchedLead = match.lead;

  // Prevent delayed BOOKING_CREATED from resurrecting a cancelled booking.
  if (isCalCreated && !isCalRescheduled && !isCalCancelled) {
    const priorCancelEvent = await hasProcessedCancellationForCalUid(
      eventPayload.bookingUid,
      runnerLike
    );
    const leadCancelledSameUid =
      Boolean((matchedLead as { booking_cancelled_at?: string | Date | null }).booking_cancelled_at) &&
      Boolean(eventPayload.bookingUid) &&
      matchedLead.cal_booking_uid === eventPayload.bookingUid;

    if (priorCancelEvent || leadCancelledSameUid) {
      const updated = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'ignored',
          eventState: 'ignored',
          matchedLeadId: matchedLead.id,
          reasonCode: 'DELAYED_CREATE_AFTER_CANCEL',
          errorDetails: null,
          redactOnTerminal: true,
          adminAuditEntry: makeAuditEntry('ignored', 'DELAYED_CREATE_AFTER_CANCEL'),
          nowIso,
          ...casGuard,
        },
        runnerLike
      );
      if (!updated) return staleConflictResult();
      return {
        httpStatus: 200,
        responseBody: { ok: true, ignored: true, reason: 'DELAYED_CREATE_AFTER_CANCEL', eventId },
        outcome: 'ignored',
        persistedJobs: null,
      };
    }
  }

  try {
    if (isCalCancelled) {
      // Perform cancellation check & mutation inside the normalized-phone lifecycle lock (3000ms timeout)
      // so a delayed/obsolete UID cancellation can NEVER cancel a newer current appointment.
      const cancelOut = await withTransactionFn(async (client) => {
        await acquirePhoneLifecycleLock(client, matchedLead.phone);
        const freshRes = await client.query<{
          id: number;
          cal_booking_uid: string | null;
          booking_cancelled_at: string | Date | null;
        }>(
          `SELECT id, cal_booking_uid, booking_cancelled_at
           FROM leads
           WHERE id = $1
           LIMIT 1`,
          [matchedLead.id]
        );
        const authLead = freshRes.rows[0];
        if (!authLead) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'ignored',
              eventState: 'ignored',
              matchedLeadId: null,
              reasonCode: 'LEAD_MISSING_OR_ERASED',
              redactOnTerminal: true,
              adminAuditEntry: makeAuditEntry('ignored', 'LEAD_MISSING_OR_ERASED'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'ignored' as const, reason: 'LEAD_MISSING_OR_ERASED' };
        }

        if (eventPayload.bookingUid) {
          const successor = await findSupersedingCalBookingUid(eventPayload.bookingUid, client);
          if (successor) {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'ignored',
                eventState: 'ignored',
                matchedLeadId: authLead.id,
                reasonCode: 'SUPERSEDED_BOOKING_UID',
                redactOnTerminal: true,
                adminAuditEntry: makeAuditEntry('ignored', 'SUPERSEDED_BOOKING_UID'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'ignored' as const, reason: 'SUPERSEDED_BOOKING_UID' };
          }

          if (
            authLead.cal_booking_uid &&
            authLead.cal_booking_uid !== eventPayload.bookingUid
          ) {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'ignored',
                eventState: 'ignored',
                matchedLeadId: authLead.id,
                reasonCode: 'CANCEL_UID_MISMATCH_SUPERSEDED',
                redactOnTerminal: true,
                adminAuditEntry: makeAuditEntry('ignored', 'CANCEL_UID_MISMATCH_SUPERSEDED'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'ignored' as const, reason: 'CANCEL_UID_MISMATCH_SUPERSEDED' };
          }

          // Post-erasure replay safeguard: phone-only cancellation must NEVER mutate
          // a lead that does not already carry this exact booking UID.
          if (match.matchSource === 'phone' && !authLead.cal_booking_uid) {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'failed',
                eventState: 'manual_review',
                matchedLeadId: authLead.id,
                reasonCode: 'UNVERIFIED_UID_PHONE_ONLY_MATCH',
                errorDetails:
                  'UNVERIFIED_UID_PHONE_ONLY_MATCH: Cancellation matched by phone only on a lead without matching booking UID; retained without mutation.',
                manualReconciliation: true,
                adminAuditEntry: makeAuditEntry('manual_review', 'UNVERIFIED_UID_PHONE_ONLY_MATCH'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'manual_review' as const, reason: 'UNVERIFIED_UID_PHONE_ONLY_MATCH' };
          }
        }

        // Always pass the already-locked transaction `client` so cancellation executes
        // atomically inside this phone-locked transaction and never deadlocks on a
        // second pool connection from `deps.cancelRunner`.
        await cancelCalIdBookingFn(
          {
            leadId: authLead.id,
            reason: normEvent ? normEvent.toLowerCase() : 'cal_id_booking_cancelled',
          },
          client
        );
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'processed',
            eventState: 'processed',
            matchedLeadId: authLead.id,
            reasonCode: 'CANCELLED',
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('processed', 'CANCELLED'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();
        return { outcome: 'processed' as const, reason: 'CANCELLED' };
      });

      if (cancelOut.outcome === 'ignored') {
        return {
          httpStatus: 200,
          responseBody: { ok: true, ignored: true, reason: cancelOut.reason, eventId },
          outcome: 'ignored',
          persistedJobs: null,
        };
      }
      if (cancelOut.outcome === 'manual_review') {
        return {
          httpStatus: 200,
          responseBody: {
            ok: true,
            accepted: true,
            status: 'manual_reconciliation_required',
            reason: cancelOut.reason,
            eventId,
          },
          outcome: 'conflict',
          persistedJobs: null,
        };
      }
      return {
        httpStatus: 200,
        responseBody: { ok: true, cancelled: true, eventId },
        outcome: 'processed',
        persistedJobs: null,
      };
    }

    const bookingFallbackUrl =
      eventPayload.joinUrl || matchedLead.appointment_join_url || deps.calIdFallbackUrl;

    const txOut = await withTransactionFn(async (client) => {
      const leadPhoneKey = await acquirePhoneLifecycleLock(client, matchedLead.phone);
      const freshLeadRes = await client.query<
        CalIdLeadRow & { booking_cancelled_at?: string | Date | null; booking_status?: string | null }
      >(
        `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                assigned_downline_id, assignment_source, downline_counted,
                utm_source, utm_campaign, utm_content, ref_id,
                cal_booking_uid, appointment_start_at, appointment_join_url,
                booking_cancelled_at, booking_status, created_at,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads
         WHERE id = $1
         LIMIT 1`,
        [matchedLead.id]
      );
      const authLead = freshLeadRes.rows[0];
      if (!authLead) {
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'ignored',
            eventState: 'ignored',
            matchedLeadId: null,
            reasonCode: 'LEAD_MISSING_OR_ERASED',
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('ignored', 'LEAD_MISSING_OR_ERASED'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();
        return { ignored: true as const, conflict: false as const, reason: 'LEAD_MISSING_OR_ERASED', persistedJobs: null };
      }

      // Re-check superseded UID history under the phone lock!
      if (eventPayload.bookingUid) {
        const successor = await findSupersedingCalBookingUid(eventPayload.bookingUid, client);
        if (successor) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'ignored',
              eventState: 'ignored',
              matchedLeadId: authLead.id,
              reasonCode: 'SUPERSEDED_BOOKING_UID',
              redactOnTerminal: true,
              adminAuditEntry: makeAuditEntry('ignored', 'SUPERSEDED_BOOKING_UID'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { ignored: true as const, conflict: false as const, reason: 'SUPERSEDED_BOOKING_UID', persistedJobs: null };
        }
      }

      // Re-check delayed BOOKING_CREATED after cancel under the phone lock!
      if (
        isCalCreated &&
        !isCalRescheduled &&
        ((authLead as { booking_cancelled_at?: string | Date | null }).booking_cancelled_at &&
          eventPayload.bookingUid &&
          authLead.cal_booking_uid === eventPayload.bookingUid)
      ) {
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'ignored',
            eventState: 'ignored',
            matchedLeadId: authLead.id,
            reasonCode: 'DELAYED_CREATE_AFTER_CANCEL',
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('ignored', 'DELAYED_CREATE_AFTER_CANCEL'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();
        return { ignored: true as const, conflict: false as const, reason: 'DELAYED_CREATE_AFTER_CANCEL', persistedJobs: null };
      }

      // Post-erasure replay safeguard (partial, zero new retention):
      // 1) A phone-only reschedule on a lead without a matching booking UID cannot
      //    establish ownership safely -> retain in non-mutating manual review.
      if (isCalRescheduled && match.matchSource === 'phone' && !authLead.cal_booking_uid) {
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'failed',
            eventState: 'manual_review',
            matchedLeadId: authLead.id,
            candidateLeadIds: [authLead.id],
            reasonCode: 'UNVERIFIED_UID_PHONE_ONLY_MATCH',
            errorDetails:
              'UNVERIFIED_UID_PHONE_ONLY_MATCH: Reschedule matched by phone only on a lead without a matching booking UID; retained without mutation.',
            manualReconciliation: true,
            adminAuditEntry: makeAuditEntry('manual_review', 'UNVERIFIED_UID_PHONE_ONLY_MATCH'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();
        return { ignored: false as const, conflict: true as const, reason: 'UNVERIFIED_UID_PHONE_ONLY_MATCH', persistedJobs: null };
      }

      // 2) If a phone-only BOOKING_CREATED carries a strict timezone-aware provider
      //    creation timestamp earlier than the lead's creation timestamp, refuse to
      //    attach the old event to the newer lead journey.
      if (isCalCreated && !isCalRescheduled && match.matchSource === 'phone') {
        const evCreatedMs = parseStrictUtcTimestampMs(eventPayload.providerCreatedAt);
        const leadCreatedMs = parseStrictUtcTimestampMs(authLead.created_at);
        if (evCreatedMs !== null && leadCreatedMs !== null && evCreatedMs < leadCreatedMs) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'manual_review',
              matchedLeadId: authLead.id,
              candidateLeadIds: [authLead.id],
              reasonCode: 'PRE_LEAD_EVENT_TIMESTAMP',
              errorDetails:
                'PRE_LEAD_EVENT_TIMESTAMP: Phone-only booking event timestamp precedes lead creation; retained for review without mutating lead.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('manual_review', 'PRE_LEAD_EVENT_TIMESTAMP'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { ignored: false as const, conflict: true as const, reason: 'PRE_LEAD_EVENT_TIMESTAMP', persistedJobs: null };
        }
      }

      // Active booking UID conflict guard:
      // - A delayed/conflicting BOOKING_CREATED for a different UID (without rescheduleUid)
      //   MUST NOT silently overwrite an active non-cancelled booking.
      // - A reschedule referencing an obsolete rescheduleUid that doesn't match the current
      //   active UID MUST NOT overwrite the current appointment.
      const hasActiveCalBooking =
        Boolean(authLead.cal_booking_uid) &&
        !(authLead as { booking_cancelled_at?: string | Date | null }).booking_cancelled_at &&
        authLead.booking_status !== 'lead';

      if (isCalCreated && !isCalRescheduled && hasActiveCalBooking && eventPayload.bookingUid && !eventPayload.rescheduleUid) {
        if (authLead.cal_booking_uid !== eventPayload.bookingUid) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'conflict',
              matchedLeadId: authLead.id,
              candidateLeadIds: [authLead.id],
              reasonCode: 'ACTIVE_BOOKING_UID_CONFLICT',
              errorDetails: 'ACTIVE_BOOKING_UID_CONFLICT: Lead already has a different active Cal.id booking UID; refusing to overwrite automatically.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('conflict', 'ACTIVE_BOOKING_UID_CONFLICT'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { ignored: false as const, conflict: true as const, reason: 'ACTIVE_BOOKING_UID_CONFLICT', persistedJobs: null };
        }
      }

      if (isCalRescheduled && hasActiveCalBooking) {
        const matchesCurrentFrom =
          Boolean(eventPayload.rescheduleUid) &&
          eventPayload.rescheduleUid === authLead.cal_booking_uid;
        const matchesCurrentSame =
          Boolean(eventPayload.bookingUid) &&
          eventPayload.bookingUid === authLead.cal_booking_uid;
        if (!matchesCurrentFrom && !matchesCurrentSame) {
          if (eventPayload.rescheduleUid) {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'ignored',
                eventState: 'ignored',
                matchedLeadId: authLead.id,
                reasonCode: 'RESCHEDULE_UID_MISMATCH_SUPERSEDED',
                redactOnTerminal: true,
                adminAuditEntry: makeAuditEntry('ignored', 'RESCHEDULE_UID_MISMATCH_SUPERSEDED'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { ignored: true as const, conflict: false as const, reason: 'RESCHEDULE_UID_MISMATCH_SUPERSEDED', persistedJobs: null };
          }
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'conflict',
              matchedLeadId: authLead.id,
              candidateLeadIds: [authLead.id],
              reasonCode: 'RESCHEDULE_UID_CONFLICT',
              errorDetails: 'RESCHEDULE_UID_CONFLICT: Reschedule event does not match current active booking UID; retained for review.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('conflict', 'RESCHEDULE_UID_CONFLICT'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { ignored: false as const, conflict: true as const, reason: 'RESCHEDULE_UID_CONFLICT', persistedJobs: null };
        }
      }

      const routing = await resolveLeadBookingRouting(client, authLead, nowIso);
      const appointmentStart = eventPayload.appointmentStart;
      const previousStartIso = authLead.appointment_start_at
        ? new Date(authLead.appointment_start_at).toISOString()
        : null;
      const isScheduleChanged =
        isCalRescheduled &&
        Boolean(appointmentStart) &&
        previousStartIso !== appointmentStart;

      await client.query(
        `UPDATE leads
         SET booking_status = 'booked',
             cal_booking_uid = COALESCE(NULLIF($1::text, ''), cal_booking_uid),
             booked_at = COALESCE(booked_at, $2::text),
             appointment_start_at = COALESCE($3::timestamptz, appointment_start_at),
             appointment_join_url = COALESCE(NULLIF($4::text, ''), appointment_join_url),
             booking_cancelled_at = NULL,
             booking_event_name = COALESCE(NULLIF($10::text, ''), booking_event_name),
             assigned_downline_id = $5,
             downline_slot = $6,
             assignment_source = $7,
             downline_counted = CASE WHEN $8::boolean THEN 1 ELSE downline_counted END,
             reminder_24h_sent = CASE WHEN $11::boolean THEN FALSE ELSE reminder_24h_sent END,
             reminder_1h_sent = CASE WHEN $11::boolean THEN FALSE ELSE reminder_1h_sent END
         WHERE id = $9`,
        [
          eventPayload.bookingUid || '',
          nowIso,
          appointmentStart,
          eventPayload.joinUrl || '',
          routing.finalDownlineId,
          routing.finalSlotNumber,
          routing.finalSource,
          routing.shouldIncrementCount,
          authLead.id,
          eventPayload.eventTitle,
          isScheduleChanged,
        ]
      );
      await updateLeadLastMeaningfulInteraction(
        {
          leadId: authLead.id,
          eventAt: nowIso,
          source: isCalRescheduled ? 'booking_rescheduled' : 'booking_created',
        },
        client
      );

      let persistedJobs: PersistedPostBookingJobs;
      const meetingPlatform = deriveCalIdMeetingPlatform(
        eventPayload.joinUrl || authLead.appointment_join_url
      );
      if (isScheduleChanged && appointmentStart) {
        const reschedOut = await applyCalIdRescheduleInTxFn(
          {
            lead: authLead,
            downlineId: routing.finalDownlineId,
            calBookingUid: eventPayload.bookingUid || authLead.cal_booking_uid || null,
            newStartUtc: appointmentStart,
            newJoinUrl: bookingFallbackUrl,
            meetingPlatform,
            eventName: eventPayload.eventTitle,
            skipLeadRowUpdate: true,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
          }
        );
        persistedJobs = reschedOut.persisted;
      } else {
        await cancelPendingLeadNudges(
          authLead.id,
          'booking_confirmed',
          client,
          leadPhoneKey,
          { lockAlreadyHeld: true }
        );
        const bookingTimeLabel = appointmentStart
          ? formatIstEventDateTime(appointmentStart)
          : eventPayload.startRaw || 'Confirmed';
        persistedJobs = await persistPostBookingJobsFn(
          {
            bookingType: 'cal_id',
            lead: authLead,
            downlineId: routing.finalDownlineId,
            eventName: eventPayload.eventTitle,
            eventStartUtc: appointmentStart,
            fallbackTimeLabel: bookingTimeLabel,
            leadJoinUrl: bookingFallbackUrl,
            dlJoinUrl: bookingFallbackUrl,
            meetingPlatform,
            bookingRef: `CAL-${eventPayload.bookingUid || authLead.id}`,
            bookingKeySuffix: `cal:${eventPayload.bookingUid || 'default'}`,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
            lockAlreadyHeld: true,
          }
        );
      }

      if (deps.onBeforeTxCommit) {
        await deps.onBeforeTxCommit();
      }

      const matchReason = match.matchSource === 'booking_uid' ? 'MATCHED_BY_UID' : 'MATCHED_BY_PHONE';
      const ok = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'processed',
          eventState: 'processed',
          matchedLeadId: authLead.id,
          reasonCode: matchReason,
          redactOnTerminal: true,
          adminAuditEntry: makeAuditEntry('processed', matchReason),
          nowIso,
          ...casGuard,
        },
        client
      );
      if (!ok) throw new CalIdCasConflictError();

      return { ignored: false as const, conflict: false as const, reason: null, persistedJobs };
    });

    if (txOut.ignored) {
      return {
        httpStatus: 200,
        responseBody: { ok: true, ignored: true, reason: txOut.reason || 'DELAYED_CREATE_AFTER_CANCEL', eventId },
        outcome: 'ignored',
        persistedJobs: null,
      };
    }

    if (txOut.conflict) {
      return {
        httpStatus: 200,
        responseBody: {
          ok: true,
          accepted: true,
          status: 'manual_reconciliation_required',
          reason: txOut.reason,
          eventId,
        },
        outcome: 'conflict',
        persistedJobs: null,
      };
    }

    return {
      httpStatus: 200,
      responseBody: { ok: true, eventId },
      outcome: 'processed',
      persistedJobs: txOut.persistedJobs,
    };
  } catch (err) {
    if (err instanceof CalIdCasConflictError) {
      return staleConflictResult();
    }
    if (isUncertainSessionError(err)) {
      throw err;
    }
    const isLock = isPgLockTimeoutError(err);
    const reason = isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'PROCESSING_ERROR';
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: 'failed_retryable',
        reasonCode: reason,
        errorDetails: isLock
          ? 'TEMPORARY_LOCK_CONTENTION: Retained durably for bounded recovery.'
          : (err as Error).message || 'Cal.id event processing failed.',
        manualReconciliation: false,
        adminAuditEntry: makeAuditEntry('failed_retryable', reason),
        nowIso,
        ...casGuard,
      },
      runnerLike
    ).catch(() => false);
    if (!updated) return staleConflictResult();
    return {
      httpStatus: 200,
      responseBody: {
        ok: true,
        accepted: true,
        status: 'pending_recovery',
        retryable: true,
        reason,
        eventId,
      },
      outcome: 'failed_retryable',
      persistedJobs: null,
    };
  }
}

export interface BookingRecoverySummary {
  webinarOpsMarkedUncertain: number;
  webinarOpsAttempted: number;
  webinarOpsFinalized: number;
  webinarOpsDeferred: number;
  webinarOpsOldestAgeMs: number | null;
  calEventsAttempted: number;
  calEventsRecovered: number;
  calEventsDeferred: number;
  calEventsOldestAgeMs: number | null;
  deferred: number;
  budgetExhausted: boolean;
}

/**
 * Bounded recovery for Webinar.gg durable booking operations (local finalization
 * ONLY — never repeats external POST calls) and pending/retryable Cal.id events.
 * Supports fair rotation order and dynamic sub-budget slicing with unused-budget
 * redistribution across categories inside the existing cron `webhook_recovery` section.
 */
export async function recoverPendingBookingOperations(
  deps: {
    runner?: QueryRunner;
    withTransactionFn?: typeof withTransaction;
    budget?: CronExecutionBudget;
    sectionDeadlineMs?: number;
    calIdFallbackUrl?: string;
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    sendWhatsAppNotification?: BookingNotificationDeps['sendWhatsAppNotification'];
    sendTelegramNotification?: BookingNotificationDeps['sendTelegramNotification'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
    limit?: number;
    categoryOrder?: ReadonlyArray<'webinar_gg_op' | 'cal_id'>;
    /** Optional per-category sub-deadlines (epoch/monotonic ms matching budget clock). */
    subDeadlines?: {
      webinar_gg_op?: number;
      cal_id?: number;
    };
  } = {}
): Promise<BookingRecoverySummary> {
  const runner = deps.runner ?? getPool();
  const limit = Math.max(1, Math.min(50, Math.trunc(deps.limit ?? 25)));
  const getNowMs = deps.getNowMs ?? Date.now;
  const budget = deps.budget;
  const sectionDeadlineMs = deps.sectionDeadlineMs;
  const order: ReadonlyArray<'webinar_gg_op' | 'cal_id'> =
    deps.categoryOrder && deps.categoryOrder.length > 0
      ? deps.categoryOrder
      : ['webinar_gg_op', 'cal_id'];

  const summary: BookingRecoverySummary = {
    webinarOpsMarkedUncertain: 0,
    webinarOpsAttempted: 0,
    webinarOpsFinalized: 0,
    webinarOpsDeferred: 0,
    webinarOpsOldestAgeMs: null,
    calEventsAttempted: 0,
    calEventsRecovered: 0,
    calEventsDeferred: 0,
    calEventsOldestAgeMs: null,
    deferred: 0,
    budgetExhausted: false,
  };

  if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
    summary.budgetExhausted = true;
    return summary;
  }

  // Note: when running inside a real cron PoolClient (locked session), run tx inside
  // the same runner if no explicit withTransactionFn is supplied.
  const runTx: typeof withTransaction =
    deps.withTransactionFn ??
    ((fn) => {
      if (typeof (runner as { release?: unknown }).release === 'function') {
        return (async () => {
          await runner.query('BEGIN');
          try {
            const out = await fn(runner as never);
            await runner.query('COMMIT');
            return out;
          } catch (err) {
            await runner.query('ROLLBACK').catch(() => {});
            throw err;
          }
        })();
      }
      return withTransaction(fn);
    });

  const computeEffectiveDeadline = (cat: 'webinar_gg_op' | 'cal_id', remainingCats: number): number | undefined => {
    const explicit = deps.subDeadlines?.[cat];
    if (!budget) return explicit ?? sectionDeadlineMs;
    const baseDeadline =
      sectionDeadlineMs !== undefined
        ? Math.min(budget.processingDeadlineMs, sectionDeadlineMs)
        : budget.processingDeadlineMs;
    if (explicit !== undefined) return Math.min(baseDeadline, explicit);
    const rem = Math.max(0, baseDeadline - budget.nowMs());
    if (remainingCats <= 1) return baseDeadline;
    const fairSlice = Math.max(budget.config.minDbOpBudgetMs, Math.floor(rem / remainingCats));
    return Math.min(baseDeadline, budget.nowMs() + fairSlice);
  };

  // Always sweep stale dispatching Webinar.gg ops to `uncertain_external` and
  // stale Cal.id processing rows at max attempts to `manual_review` for the
  // requested category slice(s) (fast UPDATEs, zero external retries, clears
  // indefinite privacy erasure fences).
  if (order.includes('webinar_gg_op')) {
    summary.webinarOpsMarkedUncertain = await markStaleWebinarOpsUncertain(limit, runner);
  }
  if (order.includes('cal_id')) {
    await markStaleCalIdEventsForManualReview(limit, runner);
  }

  const ageOf = (receivedAt: string | Date): number | null => {
    const ts = receivedAt instanceof Date ? receivedAt.getTime() : Date.parse(String(receivedAt));
    if (!Number.isFinite(ts)) return null;
    return Math.max(0, getNowMs() - ts);
  };

  for (let idx = 0; idx < order.length; idx += 1) {
    const cat = order[idx];
    const remainingCats = order.length - idx;
    const catDeadline = computeEffectiveDeadline(cat, remainingCats);

    if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
      summary.budgetExhausted = true;
      break;
    }

    if (cat === 'webinar_gg_op') {
      const pendingOps = await findPendingLocalFinalizationWebinarOps(limit, runner);
      if (pendingOps.length > 0) {
        summary.webinarOpsOldestAgeMs = ageOf(pendingOps[0].received_at);
      }
      for (let i = 0; i < pendingOps.length; i += 1) {
        if (budget && !budget.canStartDbOp(catDeadline)) {
          const left = pendingOps.length - i;
          summary.webinarOpsDeferred += left;
          summary.deferred += left;
          if (!budget.canStartDbOp(sectionDeadlineMs)) {
            summary.budgetExhausted = true;
          }
          break;
        }
        const row = pendingOps[i];
        const opPayload = parseWebinarOpPayload(row.recovery_payload);
        if (!opPayload) continue;
        const owner = crypto.randomUUID();
        const nowIso = new Date(getNowMs()).toISOString();
        const claimed = await claimWebinarOpForLocalFinalization(row.id, owner, nowIso, runner);
        if (!claimed) continue;
        summary.webinarOpsAttempted += 1;
        try {
          const fin = await finalizeWebinarBookingLocally(
            {
              opId: row.id,
              opPayload,
              effectiveJoinUrl: opPayload.pendingJoinUrl || opPayload.webinarUrl,
              hasJoinToken: Boolean(opPayload.hasJoinToken || opPayload.pendingJoinToken),
              nowIso,
              expectedDispatchOwner: owner,
            },
            {
              withTransactionFn: runTx,
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getNowMs,
              getEnv: deps.getEnv,
            }
          );
          if (fin.finalized) {
            summary.webinarOpsFinalized += 1;
          }
        } catch (err) {
          if (isUncertainSessionError(err)) throw err;
          await markWebinarBookingOpLocalFinalizationPending(
            row.id,
            isPgLockTimeoutError(err) ? 'TEMPORARY_LOCK_CONTENTION' : 'LOCAL_FINALIZATION_FAILED',
            (err as Error).message || 'Local finalization failed during cron recovery.',
            new Date(getNowMs()).toISOString(),
            runner
          ).catch(() => {});
        }
      }
    } else {
      const calEvents = await findRecoverableCalIdEvents(limit, runner);
      if (calEvents.length > 0) {
        summary.calEventsOldestAgeMs = ageOf(calEvents[0].received_at);
      }
      for (let i = 0; i < calEvents.length; i += 1) {
        if (budget && !budget.canStartDbOp(catDeadline)) {
          const left = calEvents.length - i;
          summary.calEventsDeferred += left;
          summary.deferred += left;
          if (!budget.canStartDbOp(sectionDeadlineMs)) {
            summary.budgetExhausted = true;
          }
          break;
        }
        const row = calEvents[i];
        const evPayload = parseCalIdEventPayload(row.recovery_payload);
        if (!evPayload) continue;
        const nowIso = new Date(getNowMs()).toISOString();
        const processingOwner = crypto.randomUUID();
        const claimed = await claimCalIdEventForProcessing(row.id, nowIso, runner, {
          processingOwner,
        });
        if (!claimed) continue;
        summary.calEventsAttempted += 1;
        const result = await processPersistedCalIdEvent(row.id, evPayload, {
          queryFn: runner.query.bind(runner),
          withTransactionFn: runTx,
          cancelRunner: runner,
          calIdFallbackUrl: deps.calIdFallbackUrl || 'https://cal.id/rajivmehta/bizopp-meeting',
          checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
          getNowMs,
          getEnv: deps.getEnv,
          attemptNumber: row.attempts + 1,
          processingOwner,
        });
        if (result.outcome === 'processed' || result.outcome === 'ignored') {
          summary.calEventsRecovered += 1;
        }
        if (result.persistedJobs) {
          // Do not spawn detached work inside cron; leave durable outbox jobs for outbox section.
          void dispatchPersistedPostBookingJobs;
        }
      }
    }
  }

  return summary;
}
