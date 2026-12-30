import { type QueryRunner, validateAndNormalizeIndianMobile } from './db.ts';
import {
  evaluateLeadRetention,
  type RetentionHoldSummary,
} from './privacyRetention.ts';

/**
 * Shared Controlled Manual Lead Erasure Procedure (Interim MVP).
 *
 * Used identically by authorised technical operators AND the staging-only
 * rollback-only erasure rehearsal (`server/privacyErasureRehearsal.ts`) so the
 * rehearsal validates the exact operational deletion and safety logic rather
 * than a separate synthetic script.
 *
 * Core safety invariants:
 * - SUPPRESSION_DELETION_GATE_LOCKED is permanently `true` in the MVP until
 *   fresh-consent, provider, and legal safeguards are verified and separately
 *   approved. Active STOP suppression records are NEVER deleted here.
 * - Fails closed on ambiguous identity, missing/legacy non-Indian phones,
 *   legacy last-10-digit phone collisions, active privacy holds (including
 *   consent_evidence and dispute_complaint), premature/manual-review retention
 *   eligibility, or in-flight/uncertain jobs & webhook dispatch fences.
 * - Never deletes shared phone-keyed records (`whatsapp_referrals`,
 *   `whatsapp_consents`, `whatsapp_opt_outs`, `webhook_events`) when another
 *   active Indian sibling `leads` row shares the same normalized `phone_key`.
 * - Never deletes or reinterprets legacy international numbers using
 *   last-10-digit matching alone.
 * - Writes non-PII completion audit rows to `privacy_audit_events` before
 *   deleting the leaf `leads` row.
 */

export const SUPPRESSION_DELETION_GATE_LOCKED = true as const;

export type ManualErasureBlockReason =
  | 'INVALID_INPUT'
  | 'SUPPRESSION_DELETION_GATE_LOCKED'
  | 'LEAD_NOT_FOUND'
  | 'LEGACY_NON_INDIAN_PHONE_MANUAL_REVIEW'
  | 'LEGACY_PHONE_COLLISION_DETECTED'
  | 'ACTIVE_PRIVACY_HOLD'
  | 'PREMATURE_DELETION_BLOCKED'
  | 'MANUAL_REVIEW_REQUIRED'
  | 'PROTECTED_EXCEPTION'
  | 'IN_FLIGHT_OR_UNCERTAIN_JOB'
  | 'ACTIVE_DISPATCH_FENCE'
  | 'ADVISORY_LOCK_BUSY';

export interface ManualLeadErasureRequest {
  leadId: number;
  privacyRequestId: number;
  actorRef: string;
  assessedAtMs: number;
  holds?: readonly RetentionHoldSummary[];
  /** Only `true` when explicitly requested; ALWAYS blocked while gate is locked. */
  deleteActiveSuppression?: boolean;
  /** When true, preserves non-suppressed consent evidence row (e.g. compliance proof). */
  preserveConsentEvidence?: boolean;
  /** When true, verifies identityVerified + allows early verified erasure requests. */
  basis?: 'retention_90d' | 'verified_erasure_request';
  identityVerified?: boolean;
}

export interface ManualLeadErasureResult {
  erased: boolean;
  blockedReason: ManualErasureBlockReason | null;
  detail: string;
  leadId: number;
  phoneKey: string | null;
  auditEventId: number | null;
  requiresApplicationQuiescence: true;
  sharedPhoneRecordsPreservedForSibling: boolean;
  sharedSessionPreservedForSibling: boolean;
  activeStopSuppressionPreserved: boolean;
  consentEvidencePreserved: boolean;
  counts: {
    cancelledPendingJobs: number;
    deletedMessageLogs: number;
    deletedTerminalJobs: number;
    deletedWebinarRegistrations: number;
    deletedCalIdBookings: number;
    deletedCalIdIntents: number;
    unlinkedTelemetryEvents: number;
    scrubbedFunnelSessions: number;
    deletedReferrals: number;
    scrubbedWebhooks: number;
    preservedDedupAnchors: number;
    deletedNonSuppressedConsents: number;
    deletedNonOptedOutRows: number;
  };
}

function emptyCounts(): ManualLeadErasureResult['counts'] {
  return {
    cancelledPendingJobs: 0,
    deletedMessageLogs: 0,
    deletedTerminalJobs: 0,
    deletedWebinarRegistrations: 0,
    deletedCalIdBookings: 0,
    deletedCalIdIntents: 0,
    unlinkedTelemetryEvents: 0,
    scrubbedFunnelSessions: 0,
    deletedReferrals: 0,
    scrubbedWebhooks: 0,
    preservedDedupAnchors: 0,
    deletedNonSuppressedConsents: 0,
    deletedNonOptedOutRows: 0,
  };
}

function blocked(
  leadId: number,
  blockedReason: ManualErasureBlockReason,
  detail: string,
  phoneKey: string | null = null
): ManualLeadErasureResult {
  return {
    erased: false,
    blockedReason,
    detail,
    leadId,
    phoneKey,
    auditEventId: null,
    requiresApplicationQuiescence: true,
    sharedPhoneRecordsPreservedForSibling: false,
    sharedSessionPreservedForSibling: false,
    activeStopSuppressionPreserved: false,
    consentEvidencePreserved: false,
    counts: emptyCounts(),
  };
}

interface TargetLeadRow {
  id: number;
  session_id: string;
  phone: string;
  booking_status: string | null;
  appointment_start_at: string | Date | null;
  booking_cancelled_at: string | Date | null;
  last_meaningful_interaction_at: string | Date | null;
  relationship_active: boolean;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

/**
 * Executes one single-Lead controlled manual erasure inside the caller's
 * active PostgreSQL transaction (caller controls BEGIN / COMMIT / ROLLBACK).
 */
export async function executeControlledManualLeadErasure(
  client: QueryRunner,
  req: ManualLeadErasureRequest
): Promise<ManualLeadErasureResult> {
  if (
    !Number.isInteger(req.leadId) ||
    req.leadId < 1 ||
    !Number.isInteger(req.privacyRequestId) ||
    req.privacyRequestId < 1 ||
    !req.actorRef.trim()
  ) {
    return blocked(req.leadId, 'INVALID_INPUT', 'Invalid leadId, privacyRequestId, or actorRef.');
  }

  // Hard gate: active suppression records cannot be deleted in the MVP.
  if (req.deleteActiveSuppression === true && SUPPRESSION_DELETION_GATE_LOCKED) {
    return blocked(
      req.leadId,
      'SUPPRESSION_DELETION_GATE_LOCKED',
      'Active STOP suppression deletion is locked until fresh-consent, provider, and legal safeguards are verified and separately approved.'
    );
  }

  // 1. Load target Lead row.
  const leadRes = await client.query<TargetLeadRow>(
    `SELECT id, session_id, phone, booking_status, appointment_start_at, booking_cancelled_at,
            last_meaningful_interaction_at, COALESCE(relationship_active, FALSE) AS relationship_active,
            COALESCE(whatsapp_opt_out, FALSE) AS whatsapp_opt_out,
            COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
     FROM leads
     WHERE id = $1
     LIMIT 1`,
    [req.leadId]
  );
  const lead = leadRes.rows[0];
  if (!lead) {
    return blocked(req.leadId, 'LEAD_NOT_FOUND', `Lead id=${req.leadId} not found.`);
  }

  // 2. Fail closed on non-Indian / malformed / legacy international numbers.
  //    Never delete or reinterpret legacy international records via last-10-digit matching.
  const phoneValidation = validateAndNormalizeIndianMobile(lead.phone);
  if (!phoneValidation.valid) {
    return blocked(
      req.leadId,
      'LEGACY_NON_INDIAN_PHONE_MANUAL_REVIEW',
      'Target lead phone is not a valid Indian mobile number; refusing automated last-10-digit matching and routing to manual review.'
    );
  }
  const phoneKey = phoneValidation.phoneKey;

  // 3. Acquire subject advisory lock AND normalized-phone booking lifecycle lock
  //    (defense-in-depth serialization against concurrent booking recovery,
  //    finalization, Cal.id processing, and administrative reconciliation).
  const lockRes = await client.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked`,
    [`privacy_subj:${phoneKey}`]
  );
  if (lockRes.rows[0]?.locked !== true) {
    return blocked(
      req.leadId,
      'ADVISORY_LOCK_BUSY',
      'Subject advisory lock is held by another transaction.',
      phoneKey
    );
  }
  const phoneLifecycleLockRes = await client.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS locked`,
    ['phone_lifecycle', phoneKey]
  );
  if (phoneLifecycleLockRes.rows[0]?.locked !== true) {
    return blocked(
      req.leadId,
      'ADVISORY_LOCK_BUSY',
      'Phone booking lifecycle lock is held by another transaction.',
      phoneKey
    );
  }

  // 4. Inspect sibling leads sharing the last 10 digits (detect BOTH active Indian siblings
  //    AND colliding legacy international numbers).
  const siblingRes = await client.query<{ id: number; phone: string }>(
    `SELECT id, phone
     FROM leads
     WHERE id <> $1
       AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $2`,
    [req.leadId, phoneKey]
  );
  let activeIndianSiblingCount = 0;
  for (const sib of siblingRes.rows) {
    const sibValidation = validateAndNormalizeIndianMobile(sib.phone);
    if (!sibValidation.valid) {
      return blocked(
        req.leadId,
        'LEGACY_PHONE_COLLISION_DETECTED',
        `Colliding legacy/non-Indian lead id=${sib.id} shares last 10 digits with phoneKey; failing closed for manual review.`,
        phoneKey
      );
    }
    if (sibValidation.phoneKey === phoneKey) {
      activeIndianSiblingCount += 1;
    }
  }
  const hasSiblingLead = activeIndianSiblingCount > 0;

  // Check if any other lead shares session_id
  const sessSibRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM leads WHERE session_id = $1 AND id <> $2`,
    [lead.session_id, req.leadId]
  );
  const hasSiblingSession = Number(sessSibRes.rows[0]?.cnt ?? 0) > 0;

  // 5. Check active privacy holds (including global, lead, and consent_evidence holds).
  const holds = req.holds ?? [];
  const activeHoldMatch = holds.find((h) => {
    if (h.expiresAt !== null && h.expiresAt !== undefined) {
      const expMs =
        h.expiresAt instanceof Date ? h.expiresAt.getTime() : Date.parse(String(h.expiresAt));
      if (!Number.isFinite(expMs) || expMs > req.assessedAtMs) {
        // active or unparseable expiry (fail closed)
      } else {
        return false;
      }
    }
    if (h.scopeType === 'global') return true;
    if (h.scopeType === 'lead' && h.leadId === req.leadId) return true;
    return false;
  });
  if (activeHoldMatch) {
    return blocked(
      req.leadId,
      'ACTIVE_PRIVACY_HOLD',
      `Blocked by active privacy hold ${activeHoldMatch.holdRef} (${activeHoldMatch.holdType}).`,
      phoneKey
    );
  }

  // 6. Check DB-side holds table directly as fail-closed guard even if caller passed empty array.
  const dbHoldRes = await client.query<{ hold_ref: string; hold_type: string }>(
    `SELECT hold_ref, hold_type
     FROM privacy_holds
     WHERE status = 'active'
       AND (expires_at IS NULL OR expires_at > $2::timestamptz)
       AND (
         scope_type = 'global'
         OR (scope_type = 'lead' AND lead_id = $1)
         OR (scope_type = 'webinar_registration' AND webinar_registration_id IN (
               SELECT id FROM webinar_registrations WHERE lead_id = $1
            ))
         OR (scope_type = 'whatsapp_job' AND outbound_job_id IN (
               SELECT id FROM whatsapp_outbound_jobs WHERE lead_id = $1
            ))
         OR (scope_type = 'whatsapp_message_log' AND message_log_id IN (
               SELECT id FROM whatsapp_message_logs WHERE lead_id = $1
            ))
         OR (scope_type = 'webhook_event' AND webhook_event_id IN (
               SELECT id FROM webhook_events WHERE phone_key = $3
            ))
       )
     LIMIT 1`,
    [req.leadId, new Date(req.assessedAtMs).toISOString(), phoneKey]
  );
  if (dbHoldRes.rows[0]) {
    return blocked(
      req.leadId,
      'ACTIVE_PRIVACY_HOLD',
      `Blocked by active database privacy hold ${dbHoldRes.rows[0].hold_ref} (${dbHoldRes.rows[0].hold_type}).`,
      phoneKey
    );
  }

  // 7. Check in-flight/uncertain notification jobs & active webhook dispatch fences.
  const jobCheckRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM whatsapp_outbound_jobs
     WHERE lead_id = $1
       AND status IN ('processing', 'uncertain_timeout')`,
    [req.leadId]
  );
  if (Number(jobCheckRes.rows[0]?.cnt ?? 0) > 0) {
    return blocked(
      req.leadId,
      'IN_FLIGHT_OR_UNCERTAIN_JOB',
      `Blocked because ${jobCheckRes.rows[0].cnt} job(s) are in processing or uncertain_timeout state.`,
      phoneKey
    );
  }

  // Block erasure ONLY while external dispatch or webhook processing is actively in flight
  // (or WANotifier requires uncertain_manual_review reconciliation).
  // Non-in-flight booking operations (`prepared`, `accepted_external`, `local_finalization_pending`,
  // `uncertain_external`, `manual_review`) and non-in-flight Cal.id events (`pending`, `unmatched`,
  // `ambiguous`, `conflict`, `failed_retryable`, `manual_review`) are deterministically erased
  // below so unresolved booking records never block legitimate erasure requests indefinitely.
  const whCheckRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM webhook_events
     WHERE (
       phone_key = $1
       OR (provider = 'webinar_gg_op' AND recovery_payload->>'leadId' = $2::text)
       OR (provider = 'cal_id' AND recovery_payload->>'matchedLeadId' = $2::text)
     )
       AND (
         (
           provider = 'wanotifier'
           AND (
             status IN ('received', 'processing')
             OR recovery_payload->>'dispatchState' IN ('dispatch_started', 'uncertain_manual_review')
           )
         )
         OR (
           provider = 'webinar_gg_op'
           AND status = 'processing'
           AND recovery_payload->>'opState' = 'dispatching'
         )
         OR (
           provider = 'cal_id'
           AND status = 'processing'
           AND recovery_payload->>'eventState' = 'processing'
         )
       )`,
    [phoneKey, String(req.leadId)]
  );
  if (Number(whCheckRes.rows[0]?.cnt ?? 0) > 0) {
    return blocked(
      req.leadId,
      'ACTIVE_DISPATCH_FENCE',
      `Blocked because ${whCheckRes.rows[0].cnt} webhook/booking event(s) are actively in flight or in WANotifier dispatch_started/uncertain_manual_review state.`,
      phoneKey
    );
  }

  // 8. Check retention eligibility unless explicitly executing a verified erasure request.
  const basis = req.basis ?? 'retention_90d';
  if (basis === 'retention_90d') {
    const decision = evaluateLeadRetention(
      {
        id: lead.id,
        lastMeaningfulInteractionAt: lead.last_meaningful_interaction_at,
        relationshipActive: Boolean(lead.relationship_active),
        bookingStatus: lead.booking_status,
        appointmentStartAt: lead.appointment_start_at,
        bookingCancelledAt: lead.booking_cancelled_at,
        // Note: active STOP suppression is preserved in the interim path (NOT deleted),
        // so we check holds/relationship/bookings/jobs strictly while handling suppression below.
        whatsappOptOut: false,
        whatsappSuppressed: false,
        hasActiveSuppressionRecord: false,
      },
      { assessedAtMs: req.assessedAtMs, holds }
    );
    if (decision.classification === 'not_yet_eligible') {
      return blocked(
        req.leadId,
        'PREMATURE_DELETION_BLOCKED',
        `Lead id=${req.leadId} is not yet eligible for 90-day retention deletion (${decision.reasons.join(', ')}).`,
        phoneKey
      );
    }
    if (decision.classification === 'manual_review_required') {
      return blocked(
        req.leadId,
        'MANUAL_REVIEW_REQUIRED',
        `Lead id=${req.leadId} requires manual review (${decision.reasons.join(', ')}).`,
        phoneKey
      );
    }
    if (decision.classification === 'protected_exception') {
      return blocked(
        req.leadId,
        'PROTECTED_EXCEPTION',
        `Lead id=${req.leadId} is protected (${decision.reasons.join(', ')}).`,
        phoneKey
      );
    }
  } else if (!req.identityVerified) {
    return blocked(
      req.leadId,
      'INVALID_INPUT',
      'Verified erasure request requires identityVerified=true.',
      phoneKey
    );
  }

  // 9. Determine suppression state (interim path always preserves active STOP suppression).
  const suppressionRes = await client.query<{ has_oo: boolean; has_wc: boolean }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM whatsapp_opt_outs WHERE phone_key = $1 AND is_opted_out = TRUE
       ) AS has_oo,
       EXISTS (
         SELECT 1 FROM whatsapp_consents WHERE phone_key = $1 AND (suppressed = TRUE OR opt_in_status = FALSE)
       ) AS has_wc`,
    [phoneKey]
  );
  const isSuppressed =
    Boolean(lead.whatsapp_opt_out) ||
    Boolean(lead.whatsapp_suppressed) ||
    Boolean(suppressionRes.rows[0]?.has_oo) ||
    Boolean(suppressionRes.rows[0]?.has_wc);

  const counts = emptyCounts();

  // 10. Dependency-ordered cleanup of lead-owned records.
  const cancelRes = await client.query(
    `UPDATE whatsapp_outbound_jobs
     SET status = 'cancelled',
         cancelled_at = NOW(),
         cancel_reason = 'privacy_manual_erasure',
         phone_key = '',
         destination_phone = '',
         recipient_name = '',
         payload = '{"redacted":true}'::jsonb
     WHERE lead_id = $1
       AND status IN ('pending', 'failed_retryable')`,
    [req.leadId]
  );
  counts.cancelledPendingJobs = cancelRes.rowCount ?? 0;

  const delLogsRes = await client.query(
    'DELETE FROM whatsapp_message_logs WHERE lead_id = $1',
    [req.leadId]
  );
  counts.deletedMessageLogs = delLogsRes.rowCount ?? 0;

  const delJobsRes = await client.query(
    `DELETE FROM whatsapp_outbound_jobs
     WHERE lead_id = $1
       AND status IN ('accepted', 'cancelled', 'dead_letter', 'suppressed', 'blocked_provider_unavailable')`,
    [req.leadId]
  );
  counts.deletedTerminalJobs = delJobsRes.rowCount ?? 0;

  const delRegsRes = await client.query(
    'DELETE FROM webinar_registrations WHERE lead_id = $1',
    [req.leadId]
  );
  counts.deletedWebinarRegistrations = delRegsRes.rowCount ?? 0;

  // Lead-owned Option C1 Cal.id booking lineage & intent digests (shared-phone siblings unaffected).
  const delCalBookingsRes = await client.query(
    'DELETE FROM cal_id_bookings WHERE lead_id = $1',
    [req.leadId]
  );
  counts.deletedCalIdBookings = delCalBookingsRes.rowCount ?? 0;

  const delCalIntentsRes = await client.query(
    'DELETE FROM cal_id_booking_intents WHERE lead_id = $1',
    [req.leadId]
  );
  counts.deletedCalIdIntents = delCalIntentsRes.rowCount ?? 0;

  const unlinkTelRes = await client.query(
    'UPDATE telemetry_events SET lead_id = NULL WHERE lead_id = $1',
    [req.leadId]
  );
  counts.unlinkedTelemetryEvents = unlinkTelRes.rowCount ?? 0;

  if (!hasSiblingSession) {
    const scrubSessRes = await client.query(
      `UPDATE funnel_sessions SET user_agent = '' WHERE session_id = $1`,
      [lead.session_id]
    );
    counts.scrubbedFunnelSessions = scrubSessRes.rowCount ?? 0;
  }

  // 10b. Lead-owned booking operations (`webinar_gg_op`) and Cal.id events (`cal_id`)
  //      must ALWAYS be scrubbed to non-PII erased tombstones even if a sibling lead
  //      shares the phone number, and even if the booking operation is pending,
  //      accepted_external, local_finalization_pending, uncertain_external, or manual_review.
  //      This prevents recovery or admin reconciliation from restoring erased PII or
  //      dispatching new external invitations after erasure.
  const erasedAtIso = new Date(req.assessedAtMs).toISOString();
  const scrubLeadWebinarOpsRes = await client.query(
    `UPDATE webhook_events
     SET phone_key = NULL,
         ref_id = NULL,
         error_details = NULL,
         delivery_id = ('erased:wbop:' || id::text),
         status = 'ignored',
         processed_at = COALESCE(processed_at, NOW()),
         recovery_payload = jsonb_build_object(
           'kind', 'webinar_gg_op',
           'opState', 'erased',
           'redacted', true,
           'manualReconciliation', false,
           'erasedAtIso', $2::text,
           'updatedAtIso', $2::text
         )
     WHERE provider = 'webinar_gg_op'
       AND recovery_payload->>'leadId' = $1::text
       AND COALESCE(recovery_payload->>'opState', '') <> 'dispatching'
       AND COALESCE(recovery_payload->>'opState', '') <> 'erased'`,
    [String(req.leadId), erasedAtIso]
  );
  counts.scrubbedWebhooks += scrubLeadWebinarOpsRes.rowCount ?? 0;

  const scrubLeadCalEventsRes = await client.query(
    `UPDATE webhook_events
     SET phone_key = NULL,
         ref_id = NULL,
         error_details = NULL,
         delivery_id = ('erased:cal:' || id::text),
         status = 'ignored',
         processed_at = COALESCE(processed_at, NOW()),
         recovery_payload = jsonb_build_object(
           'kind', 'cal_id_event',
           'eventState', 'erased',
           'redacted', true,
           'manualReconciliation', false,
           'erasedAtIso', $2::text,
           'updatedAtIso', $2::text
         )
     WHERE provider = 'cal_id'
       AND recovery_payload->>'matchedLeadId' = $1::text
       AND COALESCE(recovery_payload->>'eventState', '') <> 'processing'
       AND COALESCE(recovery_payload->>'eventState', '') <> 'erased'`,
    [String(req.leadId), erasedAtIso]
  );
  counts.scrubbedWebhooks += scrubLeadCalEventsRes.rowCount ?? 0;

  // 10c. Lead-owned P1.2/P1.3 conversion records (`wanotifier_conversion`) embed
  //      the 10-digit phoneKey inside `delivery_id` (`conv:ctx:<phoneKey>` /
  //      `conv:outcome:<phoneKey>:<journeyId>`). Always scrub lead-owned rows to
  //      non-PII tombstones even when a surviving sibling lead shares the phone,
  //      leaving sibling-owned conversion contexts/outcomes untouched.
  const scrubLeadConversionRes = await client.query(
    `UPDATE webhook_events
     SET phone_key = NULL,
         ref_id = NULL,
         error_details = NULL,
         delivery_id = ('erased:conv:' || id::text),
         status = 'ignored',
         processed_at = COALESCE(processed_at, NOW()),
         recovery_payload = jsonb_build_object(
           'kind', 'wanotifier_conversion',
           'status', 'erased',
           'redacted', true,
           'erasedAtIso', $2::text
         )
     WHERE provider = 'wanotifier_conversion'
       AND recovery_payload->>'leadId' = $1::text
       AND COALESCE(recovery_payload->>'status', '') <> 'erased'`,
    [String(req.leadId), erasedAtIso]
  );
  counts.scrubbedWebhooks += scrubLeadConversionRes.rowCount ?? 0;

  // 11. Shared phone-keyed tables: NEVER delete/scrub when an active Indian sibling lead exists!
  let activeStopSuppressionPreserved = false;
  let consentEvidencePreserved = false;

  if (!hasSiblingLead) {
    const delRefRes = await client.query(
      'DELETE FROM whatsapp_referrals WHERE phone_key = $1',
      [phoneKey]
    );
    counts.deletedReferrals = delRefRes.rowCount ?? 0;

    // Scrub remaining phone-keyed non-in-flight booking records (e.g. unmatched Cal.id or
    // Webinar.gg ops whose leadId was null).
    const scrubUnlinkedBookingRes = await client.query(
      `UPDATE webhook_events
       SET phone_key = NULL,
           ref_id = NULL,
           error_details = NULL,
           delivery_id = (
             CASE WHEN provider = 'webinar_gg_op' THEN 'erased:wbop:' ELSE 'erased:cal:' END || id::text
           ),
           status = 'ignored',
           processed_at = COALESCE(processed_at, NOW()),
           recovery_payload = jsonb_build_object(
             'kind', CASE WHEN provider = 'webinar_gg_op' THEN 'webinar_gg_op' ELSE 'cal_id_event' END,
             'opState', CASE WHEN provider = 'webinar_gg_op' THEN 'erased' ELSE NULL END,
             'eventState', CASE WHEN provider = 'cal_id' THEN 'erased' ELSE NULL END,
             'redacted', true,
             'manualReconciliation', false,
             'erasedAtIso', $2::text,
             'updatedAtIso', $2::text
           )
       WHERE phone_key = $1
         AND provider IN ('webinar_gg_op', 'cal_id')
         AND NOT (provider = 'webinar_gg_op' AND status = 'processing' AND recovery_payload->>'opState' = 'dispatching')
         AND NOT (provider = 'cal_id' AND status = 'processing' AND recovery_payload->>'eventState' = 'processing')`,
      [phoneKey, erasedAtIso]
    );
    counts.scrubbedWebhooks += scrubUnlinkedBookingRes.rowCount ?? 0;

    // Scrub any remaining phone-keyed conversion records (e.g. legacy rows lacking leadId)
    // when no surviving sibling lead shares the phone number.
    const scrubUnlinkedConversionRes = await client.query(
      `UPDATE webhook_events
       SET phone_key = NULL,
           ref_id = NULL,
           error_details = NULL,
           delivery_id = ('erased:conv:' || id::text),
           status = 'ignored',
           processed_at = COALESCE(processed_at, NOW()),
           recovery_payload = jsonb_build_object(
             'kind', 'wanotifier_conversion',
             'status', 'erased',
             'redacted', true,
             'erasedAtIso', $2::text
           )
       WHERE phone_key = $1
         AND provider = 'wanotifier_conversion'
         AND COALESCE(recovery_payload->>'status', '') <> 'erased'`,
      [phoneKey, erasedAtIso]
    );
    counts.scrubbedWebhooks += scrubUnlinkedConversionRes.rowCount ?? 0;

    // Scrub resolved WANotifier webhook payloads; preserve message.received.dedup anchors with PII removed.
    const scrubWhRes = await client.query(
      `UPDATE webhook_events
       SET phone_key = NULL,
           recovery_payload = '{"redacted":true}'::jsonb
       WHERE phone_key = $1
         AND provider NOT IN ('webinar_gg_op', 'cal_id', 'wanotifier_conversion')
         AND status IN ('processed', 'ignored')
         AND event_type <> 'message.received.dedup'`,
      [phoneKey]
    );
    counts.scrubbedWebhooks += scrubWhRes.rowCount ?? 0;

    const scrubDedupRes = await client.query(
      `UPDATE webhook_events
       SET phone_key = NULL,
           recovery_payload = '{"redacted":true}'::jsonb
       WHERE phone_key = $1
         AND event_type = 'message.received.dedup'`,
      [phoneKey]
    );
    counts.preservedDedupAnchors = scrubDedupRes.rowCount ?? 0;

    if (isSuppressed) {
      activeStopSuppressionPreserved = true;
      await client.query(
        `UPDATE whatsapp_opt_outs
         SET raw_phone = '', reason = 'redacted_opt_out'
         WHERE phone_key = $1 AND is_opted_out = TRUE`,
        [phoneKey]
      );
      await client.query(
        `UPDATE whatsapp_consents
         SET raw_phone = '',
             consent_text = NULL,
             suppression_reason = 'preserved_opt_out_erased'
         WHERE phone_key = $1 AND suppressed = TRUE`,
        [phoneKey]
      );
    } else if (req.preserveConsentEvidence) {
      consentEvidencePreserved = true;
    } else {
      const delConsentsRes = await client.query(
        'DELETE FROM whatsapp_consents WHERE phone_key = $1 AND suppressed = FALSE',
        [phoneKey]
      );
      counts.deletedNonSuppressedConsents = delConsentsRes.rowCount ?? 0;

      const delOoRes = await client.query(
        'DELETE FROM whatsapp_opt_outs WHERE phone_key = $1 AND is_opted_out = FALSE',
        [phoneKey]
      );
      counts.deletedNonOptedOutRows = delOoRes.rowCount ?? 0;
    }
  } else {
    activeStopSuppressionPreserved = isSuppressed;
    consentEvidencePreserved = Boolean(req.preserveConsentEvidence);
  }

  // 12. Append non-PII completion audit entry BEFORE deleting leaf leads row.
  const auditRes = await client.query<{ id: number }>(
    `INSERT INTO privacy_audit_events (
       privacy_request_id, subject_lead_id, event_type, actor_type, actor_ref, outcome, details
     ) VALUES ($1, $2, 'erasure_completed', 'admin', $3, 'local_erasure_completed', $4::jsonb)
     RETURNING id`,
    [
      req.privacyRequestId,
      req.leadId,
      req.actorRef.slice(0, 64),
      JSON.stringify({
        erasedLeads: 1,
        sharedPhoneRecordsPreservedForSibling: hasSiblingLead,
        sharedSessionPreservedForSibling: hasSiblingSession,
        activeStopSuppressionPreserved,
        consentEvidencePreserved,
        ...counts,
      }),
    ]
  );
  const auditEventId = auditRes.rows[0]?.id ?? null;

  // 13. Delete leaf `leads` row (FK ON DELETE SET NULL safely nulls audit/request/telemetry links).
  await client.query('DELETE FROM leads WHERE id = $1', [req.leadId]);

  return {
    erased: true,
    blockedReason: null,
    detail: `Erased lead id=${req.leadId} using controlled interim procedure.`,
    leadId: req.leadId,
    phoneKey,
    auditEventId,
    requiresApplicationQuiescence: true,
    sharedPhoneRecordsPreservedForSibling: hasSiblingLead,
    sharedSessionPreservedForSibling: hasSiblingSession,
    activeStopSuppressionPreserved,
    consentEvidencePreserved,
    counts,
  };
}

export interface ResidualPiiScanTarget {
  leadId?: number;
  name: string;
  email: string;
  emailHash?: string;
  joinToken?: string;
  evidenceRef?: string;
  sessionId: string;
  phoneKey: string;
  auditEventId: number;
  privacyRequestId: number;
  expectSharedPhoneRecordsRemoved: boolean;
  expectSessionScrubbed: boolean;
}

/**
 * Post-erasure residual-PII scan across nullable FK rows, JSONB payloads,
 * message logs, telemetry, funnel sessions, privacy tables, and non-FK rows.
 */
export async function scanResidualPiiForLead(
  client: QueryRunner,
  target: ResidualPiiScanTarget
): Promise<string[]> {
  const findings: string[] = [];
  const checks: Array<{ source: string; sql: string; params: unknown[] }> = [
    {
      source: 'leads',
      sql: 'SELECT COUNT(*)::int AS cnt FROM leads WHERE name = $1 OR email = $2',
      params: [target.name, target.email],
    },
    {
      source: 'webinar_registrations',
      sql: target.joinToken
        ? 'SELECT COUNT(*)::int AS cnt FROM webinar_registrations WHERE full_name = $1 OR email = $2 OR webinar_url ILIKE $3'
        : 'SELECT COUNT(*)::int AS cnt FROM webinar_registrations WHERE full_name = $1 OR email = $2',
      params: target.joinToken
        ? [target.name, target.email, `%${target.joinToken}%`]
        : [target.name, target.email],
    },
    {
      source: 'whatsapp_outbound_jobs',
      sql: 'SELECT COUNT(*)::int AS cnt FROM whatsapp_outbound_jobs WHERE recipient_name = $1 OR payload::text ILIKE $2',
      params: [target.name, `%${target.name}%`],
    },
    {
      source: 'whatsapp_message_logs',
      sql: 'SELECT COUNT(*)::int AS cnt FROM whatsapp_message_logs WHERE error_message ILIKE $1',
      params: [`%${target.name}%`],
    },
    {
      source: 'privacy_audit_events',
      sql: 'SELECT COUNT(*)::int AS cnt FROM privacy_audit_events WHERE id = $1 AND details::text ILIKE $2',
      params: [target.auditEventId, `%${target.name}%`],
    },
    {
      source: 'privacy_requests',
      sql: 'SELECT COUNT(*)::int AS cnt FROM privacy_requests WHERE id = $1 AND (notes_sanitized ILIKE $2 OR notes_sanitized ILIKE $3)',
      params: [target.privacyRequestId, `%${target.name}%`, `%${target.email}%`],
    },
    {
      source: 'telemetry_events_dangling_fk',
      sql: 'SELECT COUNT(*)::int AS cnt FROM telemetry_events WHERE session_id = $1 AND lead_id IS NOT NULL',
      params: [target.sessionId],
    },
    {
      source: 'cal_id_booking_intents_session',
      sql: 'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents WHERE session_id = $1 AND phone_key = $2',
      params: [target.sessionId, target.phoneKey],
    },
  ];

  if (typeof target.leadId === 'number' && Number.isInteger(target.leadId) && target.leadId > 0) {
    checks.push(
      {
        source: 'cal_id_bookings_lead',
        sql: 'SELECT COUNT(*)::int AS cnt FROM cal_id_bookings WHERE lead_id = $1',
        params: [target.leadId],
      },
      {
        source: 'cal_id_booking_intents_lead',
        sql: 'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents WHERE lead_id = $1',
        params: [target.leadId],
      }
    );
  }

  if (target.expectSharedPhoneRecordsRemoved) {
    checks.push(
      {
        source: 'cal_id_bookings_phone',
        sql: 'SELECT COUNT(*)::int AS cnt FROM cal_id_bookings WHERE phone_key = $1',
        params: [target.phoneKey],
      },
      {
        source: 'cal_id_booking_intents_phone',
        sql: 'SELECT COUNT(*)::int AS cnt FROM cal_id_booking_intents WHERE phone_key = $1',
        params: [target.phoneKey],
      }
    );
  }

  if (target.expectSessionScrubbed) {
    checks.push({
      source: 'funnel_sessions',
      sql: 'SELECT COUNT(*)::int AS cnt FROM funnel_sessions WHERE user_agent ILIKE $1',
      params: [`%${target.name}%`],
    });
  }

  if (target.expectSharedPhoneRecordsRemoved) {
    checks.push(
      {
        source: 'webhook_events',
        sql: 'SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE phone_key = $1 OR recovery_payload::text ILIKE $2 OR recovery_payload::text ILIKE $3',
        params: [target.phoneKey, `%${target.name}%`, `%${target.email}%`],
      },
      {
        source: 'webhook_events_conversion_delivery_id',
        sql: `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = 'wanotifier_conversion' AND delivery_id ILIKE $1`,
        params: [`%${target.phoneKey}%`],
      },
      {
        source: 'whatsapp_referrals',
        sql: 'SELECT COUNT(*)::int AS cnt FROM whatsapp_referrals WHERE phone_key = $1',
        params: [target.phoneKey],
      },
      {
        source: 'whatsapp_consents',
        sql: 'SELECT COUNT(*)::int AS cnt FROM whatsapp_consents WHERE consent_text ILIKE $1',
        params: [`%${target.name}%`],
      }
    );
    if (target.joinToken) {
      checks.push({
        source: 'webhook_events_join_token',
        sql: 'SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE recovery_payload::text ILIKE $1',
        params: [`%${target.joinToken}%`],
      });
    }
    if (target.emailHash) {
      checks.push({
        source: 'webhook_events_email_hash',
        sql: 'SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE recovery_payload::text ILIKE $1 OR delivery_id ILIKE $1',
        params: [`%${target.emailHash}%`],
      });
    }
    if (target.evidenceRef) {
      checks.push({
        source: 'webhook_events_evidence_ref',
        sql: 'SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE recovery_payload::text ILIKE $1',
        params: [`%${target.evidenceRef}%`],
      });
    }
  }

  for (const check of checks) {
    const res = await client.query<{ cnt: number }>(check.sql, check.params);
    const cnt = Number(res.rows[0]?.cnt ?? 0);
    if (cnt > 0) {
      findings.push(`${check.source}:${cnt}`);
    }
  }

  return findings;
}
