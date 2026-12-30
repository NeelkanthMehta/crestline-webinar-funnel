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
  evaluateIntentExpiryForWebhook,
  findActiveCalIdBookingForLead,
  findCalIdBookingByUid,
  findCalIdBookingIntentByRefHash,
  timingSafeHashEquals,
  type CalIdBookingRow,
} from './calIdCorrelation.ts';
import {
  DEFAULT_CAL_ID_URL,
  resolvePhysicalEventDisplayName,
  resolvePhysicalMeetingConfig,
} from './physicalMeeting.ts';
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

  // Fail closed when attendee phone fields conflict or contain a malformed/unsupported value.
  // Never mutate a booking, reassign a lead, or dispatch notifications while identity is unresolved.
  if (eventPayload.phoneConflict || eventPayload.phoneInvalid) {
    const reasonCode =
      eventPayload.identityReasonCode ||
      (eventPayload.phoneConflict ? 'CONFLICTING_ATTENDEE_PHONE' : 'INVALID_ATTENDEE_PHONE');
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: 'conflict',
        reasonCode,
        errorDetails: `${reasonCode}: Attendee phone identity could not be safely verified; manual reconciliation required before mutating booking or notifying.`,
        manualReconciliation: true,
        adminAuditEntry: makeAuditEntry('conflict', reasonCode),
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
        reason: reasonCode,
        eventId,
      },
      outcome: 'conflict',
      persistedJobs: null,
    };
  }

  // Fail closed when cwf_booking_ref fields conflict or are malformed across any lifecycle event.
  if (eventPayload.refStatus === 'conflict' || eventPayload.refStatus === 'malformed') {
    const reasonCode =
      eventPayload.refReasonCode ||
      (eventPayload.refStatus === 'conflict' ? 'CONFLICTING_BOOKING_REF' : 'MALFORMED_BOOKING_REF');
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: 'conflict',
        reasonCode,
        errorDetails: `${reasonCode}: Booking correlation reference could not be safely validated; manual reconciliation required without mutation or notifications.`,
        manualReconciliation: true,
        adminAuditEntry: makeAuditEntry('conflict', reasonCode),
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
        reason: reasonCode,
        eventId,
      },
      outcome: 'conflict',
      persistedJobs: null,
    };
  }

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

  // =========================================================================
  // Option C1 Enforced Cal.id Correlation (no phone-only initial fallback)
  // =========================================================================
  const failManual = async (
    nextState: 'conflict' | 'manual_review' | 'unmatched',
    reasonCode: string,
    detail: string,
    extra: { matchedLeadId?: number | null; candidateLeadIds?: number[] } = {}
  ): Promise<CalIdEventProcessResult> => {
    const updated = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'failed',
        eventState: nextState,
        reasonCode,
        errorDetails: `${reasonCode}: ${detail}`,
        matchedLeadId: extra.matchedLeadId ?? null,
        candidateLeadIds: extra.candidateLeadIds,
        manualReconciliation: true,
        adminAuditEntry: makeAuditEntry(nextState, reasonCode),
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
        reason: reasonCode,
        eventId,
      },
      outcome: nextState === 'unmatched' ? 'unmatched' : 'conflict',
      persistedJobs: null,
    };
  };

  const ignoreEvent = async (
    reasonCode: string,
    matchedLeadId: number | null,
    runner: QueryRunner = runnerLike
  ): Promise<CalIdEventProcessResult> => {
    const ok = await updateCalIdEventOutcome(
      eventId,
      {
        status: 'ignored',
        eventState: 'ignored',
        matchedLeadId,
        reasonCode,
        errorDetails: null,
        redactOnTerminal: true,
        adminAuditEntry: makeAuditEntry('ignored', reasonCode),
        nowIso,
        ...casGuard,
      },
      runner
    );
    if (!ok) return staleConflictResult();
    return {
      httpStatus: 200,
      responseBody: { ok: true, ignored: true, reason: reasonCode, eventId },
      outcome: 'ignored',
      persistedJobs: null,
    };
  };

  const env = (deps.getEnv ?? (() => process.env))();
  const physicalConfig = resolvePhysicalMeetingConfig(env, {
    calIdUrl: deps.calIdFallbackUrl,
  });
  const physicalDirectionsUrl = physicalConfig.valid ? physicalConfig.mapsDirectionsUrl : '';
  const resolvedEventName = resolvePhysicalEventDisplayName(eventPayload.eventTitle);

  // -------------------------------------------------------------------------
  // Case A: Initial BOOKING_CREATED (strict server-issued reference required)
  // -------------------------------------------------------------------------
  if (isCalCreated && !isCalRescheduled && !isCalCancelled) {
    if (eventPayload.refStatus !== 'valid' || !eventPayload.refHash) {
      return failManual(
        'manual_review',
        eventPayload.refReasonCode || 'MISSING_BOOKING_REF',
        'Initial booking is missing a valid server-issued cwf_booking_ref; phone-only initial association is disabled.'
      );
    }
    if (!eventPayload.bookingUid) {
      return failManual(
        'manual_review',
        'MISSING_EVENT_IDENTITY',
        'Initial booking is missing payload.uid.'
      );
    }
    if (!eventPayload.phoneKey) {
      return failManual(
        'manual_review',
        'MISSING_ATTENDEE_PHONE',
        'Initial booking is missing a verified attendee phone number.'
      );
    }

    const intentHash = eventPayload.refHash;
    const incomingUid = eventPayload.bookingUid;
    const incomingPhoneKey = eventPayload.phoneKey;
    const incomingBookingId = eventPayload.calBookingId ?? null;

    try {
      const txOut = await withTransactionFn(async (client) => {
        const failInTx = async (
          nextState: 'conflict' | 'manual_review',
          reasonCode: string,
          detail: string,
          matchedLeadId: number | null = null
        ) => {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: nextState,
              reasonCode,
              errorDetails: `${reasonCode}: ${detail}`,
              matchedLeadId,
              candidateLeadIds: matchedLeadId ? [matchedLeadId] : undefined,
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry(nextState, reasonCode),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: reasonCode, persistedJobs: null };
        };

        const ignoreInTx = async (reasonCode: string, matchedLeadId: number | null) => {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'ignored',
              eventState: 'ignored',
              matchedLeadId,
              reasonCode,
              errorDetails: null,
              redactOnTerminal: true,
              adminAuditEntry: makeAuditEntry('ignored', reasonCode),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'ignored' as const, reason: reasonCode, persistedJobs: null };
        };

        // Read lock key non-lockingly first so global lock order matches
        // booking-intent issuance & privacy erasure (phone_lifecycle -> row locks),
        // preventing AB-BA deadlocks in PostgreSQL.
        const intentPreview = await findCalIdBookingIntentByRefHash(intentHash, client, false);
        if (!intentPreview) {
          return failInTx(
            'manual_review',
            'UNKNOWN_BOOKING_REF',
            'No server-issued booking intent matches the provided cwf_booking_ref.'
          );
        }

        // Serialize all lifecycle operations on the intent's authorised phone identity FIRST.
        const leadPhoneKey = await acquirePhoneLifecycleLock(client, intentPreview.phone_key);

        const intent = await findCalIdBookingIntentByRefHash(intentHash, client, true);
        if (!intent) {
          return failInTx(
            'manual_review',
            'UNKNOWN_BOOKING_REF',
            'No server-issued booking intent matches the provided cwf_booking_ref.'
          );
        }

        if (intent.status === 'revoked') {
          return failInTx(
            'manual_review',
            'REVOKED_BOOKING_REF',
            'Booking intent was revoked before booking creation.',
            intent.lead_id
          );
        }
        if (intent.status === 'consumed') {
          if (intent.consumed_booking_uid === incomingUid) {
            return ignoreInTx('DUPLICATE_BOOKING_CREATED', intent.lead_id);
          }
          // Handle delayed BOOKING_CREATED for a replacement UID belonging to THIS same intent lineage.
          const sameLineageUidRow = await findCalIdBookingByUid(incomingUid, client, true);
          if (
            sameLineageUidRow &&
            sameLineageUidRow.intent_id === intent.id &&
            sameLineageUidRow.lead_id === intent.lead_id
          ) {
            if (sameLineageUidRow.status === 'cancelled') {
              return ignoreInTx('DELAYED_CREATE_AFTER_CANCEL', intent.lead_id);
            }
            if (sameLineageUidRow.status === 'superseded') {
              return ignoreInTx('SUPERSEDED_BOOKING_UID', intent.lead_id);
            }
            return ignoreInTx('DUPLICATE_BOOKING_CREATED', intent.lead_id);
          }
          return failInTx(
            'conflict',
            'CONSUMED_REF_UID_CONFLICT',
            'Booking reference was already consumed by a different booking UID.',
            intent.lead_id
          );
        }

        // Evaluate expiry conservatively using durable receipt time and (only when
        // delivered late) validated HMAC-authenticated provider `$.createdAt`.
        const effectiveReceiptIso = eventPayload.receivedAtIso || nowIso;
        const expiryEval = evaluateIntentExpiryForWebhook({
          intentStatus: intent.status,
          intentCreatedAt: intent.created_at,
          intentExpiresAt: intent.expires_at,
          providerCreatedAt: eventPayload.providerCreatedAt,
          receivedAtIso: effectiveReceiptIso,
        });
        if (expiryEval.expired) {
          if (intent.status === 'active') {
            await client.query(
              `UPDATE cal_id_booking_intents
               SET status = 'expired', updated_at = $2::timestamptz
               WHERE id = $1 AND status = 'active'`,
              [intent.id, nowIso]
            );
          }
          return failInTx(
            'manual_review',
            'EXPIRED_BOOKING_REF',
            `Initial booking intent expired before booking creation (evaluated_by=${expiryEval.evaluatedBy}${expiryEval.providerTimestampRejectedReason ? `, provider_ts=${expiryEval.providerTimestampRejectedReason}` : ''}).`,
            intent.lead_id
          );
        }

        // Optional fail-closed event type enforcement when operator configures the
        // live-verified numeric Cal.id eventTypeId (PENDING LIVE mapping verification).
        const expectedEventTypeIdRaw = (env.CAL_ID_EXPECTED_EVENT_TYPE_ID || '').trim();
        if (expectedEventTypeIdRaw && /^\d+$/.test(expectedEventTypeIdRaw)) {
          const expectedEventTypeId = Number.parseInt(expectedEventTypeIdRaw, 10);
          if (
            eventPayload.calEventTypeId === undefined ||
            eventPayload.calEventTypeId === null ||
            eventPayload.calEventTypeId !== expectedEventTypeId
          ) {
            return failInTx(
              'conflict',
              'EVENT_TYPE_MISMATCH',
              'Webhook eventTypeId is missing or does not match the configured physical meeting event type.',
              intent.lead_id
            );
          }
        }

        // Validate attendee phone matches the authorised intent's canonical phone identity.
        if (incomingPhoneKey !== intent.phone_key) {
          return failInTx(
            'conflict',
            'PHONE_INTENT_MISMATCH',
            'Attendee phone in webhook does not match the authorised lead bound to this booking reference.',
            intent.lead_id
          );
        }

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
          [intent.lead_id]
        );
        const authLead = freshLeadRes.rows[0];
        if (!authLead) {
          return ignoreInTx('LEAD_MISSING_OR_ERASED', null);
        }
        const authLeadPhoneKey = normalizePhoneKey(authLead.phone);
        if (!authLeadPhoneKey || authLeadPhoneKey !== intent.phone_key) {
          return failInTx(
            'conflict',
            'PHONE_INTENT_MISMATCH',
            'Authorised lead phone identity no longer matches the booking intent.',
            authLead.id
          );
        }

        // Check existing durable UID ownership across all leads.
        const existingUidRow = await findCalIdBookingByUid(incomingUid, client, true);
        if (existingUidRow) {
          if (existingUidRow.lead_id !== authLead.id) {
            return failInTx(
              'conflict',
              'BOOKING_UID_OWNERSHIP_CONFLICT',
              'Booking UID is already owned by a different lead.',
              authLead.id
            );
          }
          if (existingUidRow.status === 'active') {
            return ignoreInTx('DUPLICATE_BOOKING_CREATED', authLead.id);
          }
          if (existingUidRow.status === 'superseded') {
            return ignoreInTx('SUPERSEDED_BOOKING_UID', authLead.id);
          }
          return ignoreInTx('DELAYED_CREATE_AFTER_CANCEL', authLead.id);
        }

        // Also guard against out-of-order cancel-before-create in durable event history.
        if (await hasProcessedCancellationForCalUid(incomingUid, client)) {
          return ignoreInTx('DELAYED_CREATE_AFTER_CANCEL', authLead.id);
        }

        // Guard against an existing different active booking on this lead.
        const existingActiveForLead = await findActiveCalIdBookingForLead(authLead.id, client, true);
        const hasLegacyActiveCal =
          Boolean(authLead.cal_booking_uid) &&
          !authLead.booking_cancelled_at &&
          authLead.booking_status !== 'lead' &&
          authLead.cal_booking_uid !== incomingUid;
        if ((existingActiveForLead && existingActiveForLead.booking_uid !== incomingUid) || hasLegacyActiveCal) {
          return failInTx(
            'conflict',
            'ACTIVE_BOOKING_UID_CONFLICT',
            'Lead already has a different active Cal.id booking UID; refusing to overwrite automatically.',
            authLead.id
          );
        }

        // Atomically consume intent (single-use enforcement).
        // When `expiryEval.evaluatedBy === 'provider_created_at'`, the webhook was
        // validly created before expiry and delivered late within conservative bounds.
        // When `expiryEval.evaluatedBy === 'receipt_time'`, guard against durable
        // `effectiveReceiptIso` rather than retry-time `nowIso` so valid delayed recovery
        // succeeds without extending expired intents.
        const consumeRes =
          expiryEval.evaluatedBy === 'provider_created_at'
            ? await client.query<{ id: number }>(
                `UPDATE cal_id_booking_intents
                 SET status = 'consumed',
                     consumed_booking_uid = $2::text,
                     consumed_booking_id = $3::bigint,
                     consumed_at = $4::timestamptz,
                     updated_at = $4::timestamptz
                 WHERE id = $1
                   AND status = 'active'
                 RETURNING id`,
                [intent.id, incomingUid, incomingBookingId, nowIso]
              )
            : await client.query<{ id: number }>(
                `UPDATE cal_id_booking_intents
                 SET status = 'consumed',
                     consumed_booking_uid = $2::text,
                     consumed_booking_id = $3::bigint,
                     consumed_at = $4::timestamptz,
                     updated_at = $4::timestamptz
                 WHERE id = $1
                   AND status = 'active'
                   AND expires_at > $5::timestamptz
                 RETURNING id`,
                [intent.id, incomingUid, incomingBookingId, nowIso, effectiveReceiptIso]
              );
        if ((consumeRes.rowCount ?? consumeRes.rows.length) !== 1) {
          throw new CalIdCasConflictError('Booking intent could not be atomically consumed.');
        }

        // Preserve original authorised sponsor attribution from intent/lead.
        const leadForRouting: CalIdLeadRow =
          authLead.assigned_downline_id === null && intent.assigned_downline_id !== null
            ? {
                ...authLead,
                assigned_downline_id: intent.assigned_downline_id,
                sponsor_id: authLead.sponsor_id ?? intent.sponsor_id,
                assignment_source: authLead.assignment_source ?? 'sponsor_lock',
              }
            : authLead;
        const routing = await resolveLeadBookingRouting(client, leadForRouting, nowIso);

        // Insert durable authoritative booking ownership record.
        await client.query(
          `INSERT INTO cal_id_bookings (
            booking_uid, cal_booking_id, lead_id, intent_id, ref_hash,
            phone_key, assigned_downline_id, sponsor_id, cal_event_link,
            status, root_booking_uid, appointment_start_at, appointment_end_at,
            created_at, updated_at
          ) VALUES (
            $1, $2::bigint, $3, $4, $5,
            $6, $7, $8, $9,
            'active', $1, $10::timestamptz, $11::timestamptz,
            $12::timestamptz, $12::timestamptz
          )`,
          [
            incomingUid,
            incomingBookingId,
            authLead.id,
            intent.id,
            intentHash,
            intent.phone_key,
            routing.finalDownlineId,
            leadForRouting.sponsor_id ?? intent.sponsor_id ?? null,
            intent.cal_event_link,
            eventPayload.appointmentStart,
            eventPayload.appointmentEnd ?? null,
            nowIso,
          ]
        );

        await client.query(
          `UPDATE leads
           SET booking_status = 'booked',
               cal_booking_uid = $1::text,
               booked_at = COALESCE(booked_at, $2::text),
               appointment_start_at = COALESCE($3::timestamptz, appointment_start_at),
               appointment_join_url = COALESCE(NULLIF($4::text, ''), appointment_join_url),
               booking_cancelled_at = NULL,
               booking_event_name = COALESCE(NULLIF($10::text, ''), booking_event_name),
               assigned_downline_id = $5,
               downline_slot = $6,
               assignment_source = $7,
               downline_counted = CASE WHEN $8::boolean THEN 1 ELSE downline_counted END,
               reminder_24h_sent = FALSE,
               reminder_1h_sent = FALSE
           WHERE id = $9`,
          [
            incomingUid,
            nowIso,
            eventPayload.appointmentStart,
            physicalDirectionsUrl,
            routing.finalDownlineId,
            routing.finalSlotNumber,
            routing.finalSource,
            routing.shouldIncrementCount,
            authLead.id,
            resolvedEventName,
          ]
        );

        await updateLeadLastMeaningfulInteraction(
          {
            leadId: authLead.id,
            eventAt: nowIso,
            source: 'booking_created',
          },
          client
        );

        await cancelPendingLeadNudges(
          authLead.id,
          'booking_confirmed',
          client,
          leadPhoneKey,
          { lockAlreadyHeld: true }
        );

        const bookingTimeLabel = eventPayload.appointmentStart
          ? formatIstEventDateTime(eventPayload.appointmentStart)
          : eventPayload.startRaw || 'Confirmed';
        const persistedJobs = await persistPostBookingJobsFn(
          {
            bookingType: 'cal_id',
            lead: leadForRouting,
            downlineId: routing.finalDownlineId,
            eventName: resolvedEventName,
            eventStartUtc: eventPayload.appointmentStart,
            fallbackTimeLabel: bookingTimeLabel,
            leadJoinUrl: physicalDirectionsUrl,
            dlJoinUrl: physicalDirectionsUrl,
            calIdUrl: deps.calIdFallbackUrl,
            meetingPlatform: physicalConfig.formatLabel,
            bookingRef: `CAL-${incomingUid}`,
            bookingKeySuffix: `cal:${incomingUid}`,
          },
          client,
          {
            checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
            getNowMs: deps.getNowMs,
            getEnv: deps.getEnv,
            lockAlreadyHeld: true,
          }
        );

        if (deps.onBeforeTxCommit) {
          await deps.onBeforeTxCommit();
        }

        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'processed',
            eventState: 'processed',
            matchedLeadId: authLead.id,
            reasonCode: 'MATCHED_BY_VERIFIED_REF',
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('processed', 'MATCHED_BY_VERIFIED_REF'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();

        return { outcome: 'processed' as const, reason: 'MATCHED_BY_VERIFIED_REF', persistedJobs };
      });

      if (txOut.outcome === 'ignored') {
        return {
          httpStatus: 200,
          responseBody: { ok: true, ignored: true, reason: txOut.reason, eventId },
          outcome: 'ignored',
          persistedJobs: null,
        };
      }
      if (txOut.outcome === 'conflict') {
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
      if (isUncertainSessionError(err)) throw err;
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
            : (err as Error).message || 'Cal.id booking creation failed.',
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

  // -------------------------------------------------------------------------
  // Case B: BOOKING_RESCHEDULED (established UID lineage; survives intent expiry)
  // -------------------------------------------------------------------------
  if (isCalRescheduled && !isCalCancelled) {
    const lookupUid = eventPayload.rescheduleUid || eventPayload.bookingUid;
    if (!lookupUid) {
      return failManual(
        'manual_review',
        'MISSING_EVENT_IDENTITY',
        'Reschedule event is missing payload.rescheduleUid and payload.uid.'
      );
    }

    try {
      const txOut = await withTransactionFn(async (client) => {
        const failInTx = async (
          nextState: 'conflict' | 'manual_review',
          reasonCode: string,
          detail: string,
          matchedLeadId: number | null = null
        ) => {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: nextState,
              reasonCode,
              errorDetails: `${reasonCode}: ${detail}`,
              matchedLeadId,
              candidateLeadIds: matchedLeadId ? [matchedLeadId] : undefined,
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry(nextState, reasonCode),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: reasonCode, persistedJobs: null };
        };

        const ignoreInTx = async (reasonCode: string, matchedLeadId: number | null) => {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'ignored',
              eventState: 'ignored',
              matchedLeadId,
              reasonCode,
              errorDetails: null,
              redactOnTerminal: true,
              adminAuditEntry: makeAuditEntry('ignored', reasonCode),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'ignored' as const, reason: reasonCode, persistedJobs: null };
        };

        // Acquire phone_lifecycle advisory lock BEFORE row FOR UPDATE lock
        // to match global lock ordering and eliminate AB-BA deadlocks.
        const origPreview: CalIdBookingRow | null = await findCalIdBookingByUid(lookupUid, client, false);
        if (origPreview) {
          await acquirePhoneLifecycleLock(client, origPreview.phone_key);
        }
        const origBooking: CalIdBookingRow | null = await findCalIdBookingByUid(lookupUid, client, true);
        if (origBooking) {
          if (!origPreview || origPreview.phone_key !== origBooking.phone_key) {
            await acquirePhoneLifecycleLock(client, origBooking.phone_key);
          }

          // Reference ownership check (for Option C1 bookings carrying ref_hash; never checks intent expiry!).
          if (origBooking.ref_hash !== null) {
            if (
              eventPayload.refStatus !== 'valid' ||
              !timingSafeHashEquals(eventPayload.refHash, origBooking.ref_hash)
            ) {
              return failInTx(
                'conflict',
                'REF_OWNERSHIP_MISMATCH',
                'Reschedule booking reference is missing or does not match the established booking reference.',
                origBooking.lead_id
              );
            }
          }

          if (eventPayload.phoneKey && eventPayload.phoneKey !== origBooking.phone_key) {
            return failInTx(
              'conflict',
              'UID_PHONE_CONFLICT',
              'Attendee phone in reschedule webhook conflicts with the established booking owner.',
              origBooking.lead_id
            );
          }

          if (origBooking.status === 'cancelled') {
            return ignoreInTx('RESCHEDULE_AFTER_CANCEL', origBooking.lead_id);
          }
          if (origBooking.status === 'superseded') {
            if (
              eventPayload.bookingUid &&
              origBooking.superseded_by_booking_uid === eventPayload.bookingUid
            ) {
              return ignoreInTx('DUPLICATE_RESCHEDULE', origBooking.lead_id);
            }
            return failInTx(
              'manual_review',
              'SUPERSEDED_BOOKING_UID',
              'Reschedule references an already-superseded booking UID that does not match the known replacement.',
              origBooking.lead_id
            );
          }

          const newUid = eventPayload.bookingUid || origBooking.booking_uid;
          // Conservative multi-hop safeguard: genuine diagnostics verified 1-hop (A -> B).
          // Route 2nd+ reschedule hops to durable manual review without incorrect mutations.
          if (
            origBooking.supersedes_booking_uid !== null &&
            newUid !== origBooking.booking_uid
          ) {
            return failInTx(
              'manual_review',
              'MULTI_HOP_RESCHEDULE_REVIEW',
              'Consecutive multi-hop reschedule detected; routed to manual review because multi-hop provider semantics are unverified.',
              origBooking.lead_id
            );
          }

          // Check replacement UID ownership conflict.
          if (newUid !== origBooking.booking_uid) {
            const existingRepl = await findCalIdBookingByUid(newUid, client, true);
            if (existingRepl) {
              if (existingRepl.lead_id !== origBooking.lead_id) {
                return failInTx(
                  'conflict',
                  'BOOKING_UID_OWNERSHIP_CONFLICT',
                  'Replacement booking UID is already owned by a different lead.',
                  origBooking.lead_id
                );
              }
              if (existingRepl.status === 'active') {
                return ignoreInTx('DUPLICATE_RESCHEDULE', origBooking.lead_id);
              }
              return ignoreInTx('SUPERSEDED_BOOKING_UID', origBooking.lead_id);
            }
          }

          const freshLeadRes = await client.query<CalIdLeadRow>(
            `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                    assigned_downline_id, assignment_source, downline_counted,
                    utm_source, utm_campaign, utm_content, ref_id,
                    cal_booking_uid, appointment_start_at, appointment_join_url,
                    booking_cancelled_at, booking_status, created_at,
                    whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
             FROM leads
             WHERE id = $1
             LIMIT 1`,
            [origBooking.lead_id]
          );
          const authLead = freshLeadRes.rows[0];
          if (!authLead) {
            return ignoreInTx('LEAD_MISSING_OR_ERASED', null);
          }

          if (newUid !== origBooking.booking_uid) {
            await client.query(
              `UPDATE cal_id_bookings
               SET status = 'superseded',
                   superseded_by_booking_uid = $2::text,
                   superseded_at = $3::timestamptz,
                   updated_at = $3::timestamptz
               WHERE id = $1`,
              [origBooking.id, newUid, nowIso]
            );
            await client.query(
              `INSERT INTO cal_id_bookings (
                booking_uid, cal_booking_id, lead_id, intent_id, ref_hash,
                phone_key, assigned_downline_id, sponsor_id, cal_event_link,
                status, root_booking_uid, supersedes_booking_uid,
                appointment_start_at, appointment_end_at, created_at, updated_at
              ) VALUES (
                $1, $2::bigint, $3, $4, $5,
                $6, $7, $8, $9,
                'active', $10, $11,
                $12::timestamptz, $13::timestamptz, $14::timestamptz, $14::timestamptz
              )`,
              [
                newUid,
                eventPayload.calBookingId ?? null,
                origBooking.lead_id,
                origBooking.intent_id,
                origBooking.ref_hash,
                origBooking.phone_key,
                origBooking.assigned_downline_id,
                origBooking.sponsor_id,
                origBooking.cal_event_link,
                origBooking.root_booking_uid,
                origBooking.booking_uid,
                eventPayload.appointmentStart,
                eventPayload.appointmentEnd ?? null,
                nowIso,
              ]
            );
          } else {
            await client.query(
              `UPDATE cal_id_bookings
               SET appointment_start_at = COALESCE($2::timestamptz, appointment_start_at),
                   appointment_end_at = COALESCE($3::timestamptz, appointment_end_at),
                   updated_at = $4::timestamptz
               WHERE id = $1`,
              [origBooking.id, eventPayload.appointmentStart, eventPayload.appointmentEnd ?? null, nowIso]
            );
          }

          const previousStartIso = origBooking.appointment_start_at
            ? new Date(origBooking.appointment_start_at).toISOString()
            : authLead.appointment_start_at
              ? new Date(authLead.appointment_start_at).toISOString()
              : null;
          const isScheduleChanged =
            Boolean(eventPayload.appointmentStart) &&
            previousStartIso !== eventPayload.appointmentStart;

          // Preserve original authorised sponsor attribution; never transfer ownership.
          await client.query(
            `UPDATE leads
             SET booking_status = 'booked',
                 cal_booking_uid = $1::text,
                 appointment_start_at = COALESCE($2::timestamptz, appointment_start_at),
                 appointment_join_url = COALESCE(NULLIF($3::text, ''), appointment_join_url),
                 booking_cancelled_at = NULL,
                 booking_event_name = COALESCE(NULLIF($5::text, ''), booking_event_name),
                 reminder_24h_sent = CASE WHEN $6::boolean THEN FALSE ELSE reminder_24h_sent END,
                 reminder_1h_sent = CASE WHEN $6::boolean THEN FALSE ELSE reminder_1h_sent END
             WHERE id = $4`,
            [
              newUid,
              eventPayload.appointmentStart,
              physicalDirectionsUrl,
              authLead.id,
              resolvedEventName,
              isScheduleChanged,
            ]
          );

          await updateLeadLastMeaningfulInteraction(
            { leadId: authLead.id, eventAt: nowIso, source: 'booking_rescheduled' },
            client
          );

          let persistedJobs: PersistedPostBookingJobs | null = null;
          if (isScheduleChanged && eventPayload.appointmentStart) {
            const reschedOut = await applyCalIdRescheduleInTxFn(
              {
                lead: authLead,
                downlineId: origBooking.assigned_downline_id ?? authLead.assigned_downline_id,
                calBookingUid: newUid,
                newStartUtc: eventPayload.appointmentStart,
                newJoinUrl: physicalDirectionsUrl,
                calIdUrl: deps.calIdFallbackUrl,
                meetingPlatform: physicalConfig.formatLabel,
                eventName: resolvedEventName,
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
          }

          if (deps.onBeforeTxCommit) await deps.onBeforeTxCommit();

          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'processed',
              eventState: 'processed',
              matchedLeadId: authLead.id,
              reasonCode: 'MATCHED_BY_VERIFIED_LINEAGE',
              redactOnTerminal: true,
              adminAuditEntry: makeAuditEntry('processed', 'MATCHED_BY_VERIFIED_LINEAGE'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();

          return { outcome: 'processed' as const, reason: 'MATCHED_BY_VERIFIED_LINEAGE', persistedJobs };
        }

        // Historical pre-C1 booking compatibility (strictly UID-matched, NEVER phone-only).
        // Reject if an Option C1 booking reference is unexpectedly attached to a pre-C1 row
        // so one lead's reference can never steer a historical booking.
        if (eventPayload.refStatus === 'valid') {
          return failInTx(
            'conflict',
            'REF_OWNERSHIP_MISMATCH',
            'A cwf_booking_ref was supplied for a historical booking with no Option C1 lineage record; routed to manual review.'
          );
        }
        const histRes = await client.query<
          CalIdLeadRow & { booking_cancelled_at?: string | Date | null }
        >(
          `SELECT id, session_id, name, phone, email, location, sponsor_id, referral_phone,
                  assigned_downline_id, assignment_source, downline_counted,
                  utm_source, utm_campaign, utm_content, ref_id,
                  cal_booking_uid, appointment_start_at, appointment_join_url,
                  booking_cancelled_at, booking_status, created_at,
                  whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
           FROM leads
           WHERE cal_booking_uid = $1
           LIMIT 2`,
          [lookupUid]
        );
        if (histRes.rows.length > 1) {
          return failInTx('conflict', 'UID_OWNERSHIP_AMBIGUOUS', 'Multiple historical leads match this booking UID.');
        }
        const histLead = histRes.rows[0];
        if (!histLead) {
          return failInTx(
            'manual_review',
            'UNKNOWN_ORIGINAL_BOOKING_UID',
            'No established booking matches this reschedule UID; phone-only matching is disabled.'
          );
        }
        await acquirePhoneLifecycleLock(client, histLead.phone);
        const histPhoneKey = normalizePhoneKey(histLead.phone);
        if (eventPayload.phoneKey && histPhoneKey && eventPayload.phoneKey !== histPhoneKey) {
          return failInTx(
            'conflict',
            'UID_PHONE_CONFLICT',
            'Attendee phone conflicts with historical booking owner.',
            histLead.id
          );
        }
        if (histLead.booking_cancelled_at) {
          return ignoreInTx('RESCHEDULE_AFTER_CANCEL', histLead.id);
        }

        const newUid = eventPayload.bookingUid || histLead.cal_booking_uid || lookupUid;
        const previousStartIso = histLead.appointment_start_at
          ? new Date(histLead.appointment_start_at).toISOString()
          : null;
        const isScheduleChanged =
          Boolean(eventPayload.appointmentStart) &&
          previousStartIso !== eventPayload.appointmentStart;

        await client.query(
          `UPDATE leads
           SET booking_status = 'booked',
               cal_booking_uid = $1::text,
               appointment_start_at = COALESCE($2::timestamptz, appointment_start_at),
               appointment_join_url = COALESCE(NULLIF($3::text, ''), appointment_join_url),
               booking_cancelled_at = NULL,
               booking_event_name = COALESCE(NULLIF($5::text, ''), booking_event_name),
               reminder_24h_sent = CASE WHEN $6::boolean THEN FALSE ELSE reminder_24h_sent END,
               reminder_1h_sent = CASE WHEN $6::boolean THEN FALSE ELSE reminder_1h_sent END
           WHERE id = $4`,
          [
            newUid,
            eventPayload.appointmentStart,
            physicalDirectionsUrl,
            histLead.id,
            resolvedEventName,
            isScheduleChanged,
          ]
        );
        await updateLeadLastMeaningfulInteraction(
          { leadId: histLead.id, eventAt: nowIso, source: 'booking_rescheduled' },
          client
        );

        let persistedJobs: PersistedPostBookingJobs | null = null;
        if (isScheduleChanged && eventPayload.appointmentStart) {
          const reschedOut = await applyCalIdRescheduleInTxFn(
            {
              lead: histLead,
              downlineId: histLead.assigned_downline_id,
              calBookingUid: newUid,
              newStartUtc: eventPayload.appointmentStart,
              newJoinUrl: physicalDirectionsUrl,
              calIdUrl: deps.calIdFallbackUrl,
              meetingPlatform: physicalConfig.formatLabel,
              eventName: resolvedEventName,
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
        }
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'processed',
            eventState: 'processed',
            matchedLeadId: histLead.id,
            reasonCode: 'MATCHED_BY_HISTORICAL_UID',
            redactOnTerminal: true,
            adminAuditEntry: makeAuditEntry('processed', 'MATCHED_BY_HISTORICAL_UID'),
            nowIso,
            ...casGuard,
          },
          client
        );
        if (!ok) throw new CalIdCasConflictError();
        return { outcome: 'processed' as const, reason: 'MATCHED_BY_HISTORICAL_UID', persistedJobs };
      });

      if (txOut.outcome === 'ignored') {
        return {
          httpStatus: 200,
          responseBody: { ok: true, ignored: true, reason: txOut.reason, eventId },
          outcome: 'ignored',
          persistedJobs: null,
        };
      }
      if (txOut.outcome === 'conflict') {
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
      if (err instanceof CalIdCasConflictError) return staleConflictResult();
      if (isUncertainSessionError(err)) throw err;
      const isLock = isPgLockTimeoutError(err);
      const reason = isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'PROCESSING_ERROR';
      const updated = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'failed',
          eventState: 'failed_retryable',
          reasonCode: reason,
          errorDetails: (err as Error).message || 'Cal.id reschedule processing failed.',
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

  // -------------------------------------------------------------------------
  // Case C: BOOKING_CANCELLED (established UID ownership; protects replacement)
  // -------------------------------------------------------------------------
  if (isCalCancelled) {
    if (!eventPayload.bookingUid) {
      return failManual(
        'manual_review',
        'MISSING_EVENT_IDENTITY',
        'Cancellation event is missing payload.uid.'
      );
    }
    const targetUid = eventPayload.bookingUid;

    try {
      const cancelOut = await withTransactionFn(async (client) => {
        const targetPreview = await findCalIdBookingByUid(targetUid, client, false);
        if (targetPreview) {
          await acquirePhoneLifecycleLock(client, targetPreview.phone_key);
        }
        const targetBooking = await findCalIdBookingByUid(targetUid, client, true);
        if (targetBooking) {
          if (!targetPreview || targetPreview.phone_key !== targetBooking.phone_key) {
            await acquirePhoneLifecycleLock(client, targetBooking.phone_key);
          }

          if (targetBooking.ref_hash !== null) {
            if (
              eventPayload.refStatus !== 'valid' ||
              !timingSafeHashEquals(eventPayload.refHash, targetBooking.ref_hash)
            ) {
              const ok = await updateCalIdEventOutcome(
                eventId,
                {
                  status: 'failed',
                  eventState: 'conflict',
                  matchedLeadId: targetBooking.lead_id,
                  reasonCode: 'REF_OWNERSHIP_MISMATCH',
                  errorDetails:
                    'REF_OWNERSHIP_MISMATCH: Cancellation booking reference is missing or does not match the established booking.',
                  manualReconciliation: true,
                  adminAuditEntry: makeAuditEntry('conflict', 'REF_OWNERSHIP_MISMATCH'),
                  nowIso,
                  ...casGuard,
                },
                client
              );
              if (!ok) throw new CalIdCasConflictError();
              return { outcome: 'conflict' as const, reason: 'REF_OWNERSHIP_MISMATCH' };
            }
          }

          if (eventPayload.phoneKey && eventPayload.phoneKey !== targetBooking.phone_key) {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'failed',
                eventState: 'conflict',
                matchedLeadId: targetBooking.lead_id,
                reasonCode: 'UID_PHONE_CONFLICT',
                errorDetails:
                  'UID_PHONE_CONFLICT: Cancellation attendee phone conflicts with established booking owner.',
                manualReconciliation: true,
                adminAuditEntry: makeAuditEntry('conflict', 'UID_PHONE_CONFLICT'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'conflict' as const, reason: 'UID_PHONE_CONFLICT' };
          }

          if (targetBooking.status === 'superseded') {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'ignored',
                eventState: 'ignored',
                matchedLeadId: targetBooking.lead_id,
                reasonCode: 'CANCEL_SUPERSEDED_BOOKING_UID',
                redactOnTerminal: true,
                adminAuditEntry: makeAuditEntry('ignored', 'CANCEL_SUPERSEDED_BOOKING_UID'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'ignored' as const, reason: 'CANCEL_SUPERSEDED_BOOKING_UID' };
          }

          if (targetBooking.status === 'cancelled') {
            const ok = await updateCalIdEventOutcome(
              eventId,
              {
                status: 'ignored',
                eventState: 'ignored',
                matchedLeadId: targetBooking.lead_id,
                reasonCode: 'DUPLICATE_BOOKING_CANCELLED',
                redactOnTerminal: true,
                adminAuditEntry: makeAuditEntry('ignored', 'DUPLICATE_BOOKING_CANCELLED'),
                nowIso,
                ...casGuard,
              },
              client
            );
            if (!ok) throw new CalIdCasConflictError();
            return { outcome: 'ignored' as const, reason: 'DUPLICATE_BOOKING_CANCELLED' };
          }

          await client.query(
            `UPDATE cal_id_bookings
             SET status = 'cancelled',
                 cancelled_at = $2::timestamptz,
                 updated_at = $2::timestamptz
             WHERE id = $1`,
            [targetBooking.id, nowIso]
          );

          await cancelCalIdBookingFn(
            {
              leadId: targetBooking.lead_id,
              reason: normEvent ? normEvent.toLowerCase() : 'cal_id_booking_cancelled',
            },
            client
          );

          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'processed',
              eventState: 'processed',
              matchedLeadId: targetBooking.lead_id,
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
        }

        // Historical pre-C1 cancellation compatibility (strictly UID-matched, NEVER phone-only).
        if (eventPayload.refStatus === 'valid') {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'conflict',
              reasonCode: 'REF_OWNERSHIP_MISMATCH',
              errorDetails:
                'REF_OWNERSHIP_MISMATCH: A cwf_booking_ref was supplied for a historical booking with no Option C1 lineage record.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('conflict', 'REF_OWNERSHIP_MISMATCH'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: 'REF_OWNERSHIP_MISMATCH' };
        }
        const histRes = await client.query<{ id: number; phone: string; cal_booking_uid: string | null }>(
          `SELECT id, phone, cal_booking_uid FROM leads WHERE cal_booking_uid = $1 LIMIT 2`,
          [targetUid]
        );
        if (histRes.rows.length > 1) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'conflict',
              reasonCode: 'UID_OWNERSHIP_AMBIGUOUS',
              errorDetails: 'UID_OWNERSHIP_AMBIGUOUS: Multiple historical leads match cancellation UID.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('conflict', 'UID_OWNERSHIP_AMBIGUOUS'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: 'UID_OWNERSHIP_AMBIGUOUS' };
        }
        const histLead = histRes.rows[0];
        if (!histLead) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'manual_review',
              reasonCode: 'UNKNOWN_BOOKING_UID',
              errorDetails:
                'UNKNOWN_BOOKING_UID: No established booking matches cancellation UID; phone-only matching is disabled.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('manual_review', 'UNKNOWN_BOOKING_UID'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: 'UNKNOWN_BOOKING_UID' };
        }
        await acquirePhoneLifecycleLock(client, histLead.phone);
        const histPhoneKey = normalizePhoneKey(histLead.phone);
        if (eventPayload.phoneKey && histPhoneKey && eventPayload.phoneKey !== histPhoneKey) {
          const ok = await updateCalIdEventOutcome(
            eventId,
            {
              status: 'failed',
              eventState: 'conflict',
              matchedLeadId: histLead.id,
              reasonCode: 'UID_PHONE_CONFLICT',
              errorDetails: 'UID_PHONE_CONFLICT: Cancellation attendee phone conflicts with historical booking owner.',
              manualReconciliation: true,
              adminAuditEntry: makeAuditEntry('conflict', 'UID_PHONE_CONFLICT'),
              nowIso,
              ...casGuard,
            },
            client
          );
          if (!ok) throw new CalIdCasConflictError();
          return { outcome: 'conflict' as const, reason: 'UID_PHONE_CONFLICT' };
        }

        await cancelCalIdBookingFn(
          {
            leadId: histLead.id,
            reason: normEvent ? normEvent.toLowerCase() : 'cal_id_booking_cancelled',
          },
          client
        );
        const ok = await updateCalIdEventOutcome(
          eventId,
          {
            status: 'processed',
            eventState: 'processed',
            matchedLeadId: histLead.id,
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
      if (cancelOut.outcome === 'conflict') {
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
    } catch (err) {
      if (err instanceof CalIdCasConflictError) return staleConflictResult();
      if (isUncertainSessionError(err)) throw err;
      const isLock = isPgLockTimeoutError(err);
      const reason = isLock ? 'TEMPORARY_LOCK_CONTENTION' : 'PROCESSING_ERROR';
      const updated = await updateCalIdEventOutcome(
        eventId,
        {
          status: 'failed',
          eventState: 'failed_retryable',
          reasonCode: reason,
          errorDetails: (err as Error).message || 'Cal.id cancellation processing failed.',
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

  return ignoreEvent('UNSUPPORTED_EVENT_TYPE', null);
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
        const evWithReceipt: CalIdEventPayload = evPayload.receivedAtIso
          ? evPayload
          : {
              ...evPayload,
              receivedAtIso:
                row.received_at instanceof Date
                  ? row.received_at.toISOString()
                  : typeof row.received_at === 'string' && row.received_at.trim()
                    ? row.received_at.trim()
                    : null,
            };
        const result = await processPersistedCalIdEvent(row.id, evWithReceipt, {
          queryFn: runner.query.bind(runner),
          withTransactionFn: runTx,
          cancelRunner: runner,
          calIdFallbackUrl: deps.calIdFallbackUrl || DEFAULT_CAL_ID_URL,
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
