import {
  DEFAULT_CAL_ID_URL,
  INVALID_PHYSICAL_MEETING_CONFIG_CODE,
  isOnlineVideoMeetingUrl,
  resolvePhysicalMeetingConfig,
} from './physicalMeeting.ts';
import {
  computeCronRotationIndex,
  createCronExecutionBudget,
  getRotatedCronSections,
  isUncertainSessionError,
  type CronBacklogCountType,
  type CronExecutionBudget,
  type CronExecutionMeta,
  type CronWorkSectionName,
} from './cronBudget.ts';
import { getPool, normalizePhoneKey, type QueryRunner } from './db.ts';
import { isDownlineTelegramWorkflowId } from './dlTelegramWorkflows.ts';
import {
  fetchWebinarOccurrenceMetadata,
  getWebinarGgToken,
} from './webinarGg.ts';
import { normalizeWhatsAppRecipient, sendWhatsAppNotification } from './whatsapp.ts';
import {
  isWhatsAppLeadNotificationsEnabled,
  WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
  WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
} from './whatsappConfig.ts';
import {
  cancelOutboundJobById,
  claimExistingDueJob,
  claimOrEnqueueOutboundJob,
  enqueueAndDispatchWhatsAppJob,
  executeClaimedOutboundJob,
  findDueRetryableOutboundJobs,
  isTelegramUnavailableReason,
  markOutboundJobBlockedUnavailable,
  type OutboundJobStatus,
  parseJobPayload,
  reconcileAcceptedJobFlags,
  recordBlockedOutboundJob,
  recoverStaleProcessingJobs,
  releaseUnstartedClaimedJob,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from './notificationJobs.ts';
import {
  addDaysToIstDate,
  type BookingNotificationDeps,
  buildActiveCalBookingSql,
  buildActiveWebinarRegistrationSql,
  buildLeadResumeUrl,
  buildNormalizedPhoneSql,
  cancelPendingLeadNudges,
  computeBookingReminderPlan,
  countConfirmedWebinarParticipantsForDownline,
  evaluateDueNudgeStage,
  extractLeadFirstName,
  formatIstEventDate,
  formatIstEventTime,
  getIstDateParts,
  hasMorningReminderSentOnIstDate,
  isDownlineTelegramEligible,
  isMorningReminderWorkflow,
  isNudgeWorkflow,
  loadActiveDownlineForNotification,
  NUDGE_WORKFLOWS,
  sanitizeDlWebinarJoinUrl,
  scheduleBookingReminders,
  validateTransactionalJobEligibility,
  withPhoneLifecycleLock,
} from './notificationScheduler.ts';

export interface CronCycleSummary {
  nudges: number;
  reminders: number;
  nudgeBreakdown: {
    nudge1: number;
    nudge2: number;
    nudge3: number;
  };
  reminderBreakdown: {
    bookingMorning: number;
    eventDayMorning: number;
    finalLead: number;
    finalDl: number;
  };
  cancelledOrExpired: number;
  retriesRecovered: number;
  deadLettered: number;
  uncertainTimeouts: number;
  suppressed: number;
  blockedUnavailable: number;
  staleRecoveredToUncertain: number;
  acceptedFlagsSynced: number;
  pendingSchedulesResolved?: number;
  execution?: CronExecutionMeta;
}

export interface CronWebhookRecoverySummary {
  attempted: number;
  recovered: number;
  expired: number;
  markedUncertain: number;
  deferred?: number;
  budgetExhausted?: boolean;
  partial?: boolean;
  errorCode?: string;
}

export interface WhatsAppCronDeps {
  runner?: QueryRunner;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  sendTelegramNotification?: (req: TelegramSendRequest) => Promise<import('./whatsapp.ts').WhatsAppSendResult>;
  checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
  fetchWebinarOccurrenceMetadata?: typeof fetchWebinarOccurrenceMetadata;
  getNowMs?: () => number;
  getEnv?: () => Record<string, string | undefined>;
  getAppUrl?: () => string | undefined;
  getCalIdUrl?: () => string;
  getWebinarUrl?: () => string;
  formatReminderTime?: (start: Date | string) => string;
  budget?: CronExecutionBudget;
  rotationIndex?: number;
  runWebhookRecovery?: (options: {
    budget: CronExecutionBudget;
    sectionDeadlineMs?: number;
    runner: QueryRunner;
  }) => Promise<CronWebhookRecoverySummary>;
}

function tallyOutcome(
  summary: CronCycleSummary,
  finalStatus: OutboundJobStatus | undefined,
  workflow: string,
  isRetry = false
): void {
  if (finalStatus === 'accepted') {
    if (isRetry) summary.retriesRecovered += 1;
    if (workflow === 'crestline_nudge_01_gentle') {
      summary.nudges += 1;
      summary.nudgeBreakdown.nudge1 += 1;
    } else if (workflow === 'crestline_nudge_02_interest') {
      summary.nudges += 1;
      summary.nudgeBreakdown.nudge2 += 1;
    } else if (workflow === 'crestline_nudge_03_action') {
      summary.nudges += 1;
      summary.nudgeBreakdown.nudge3 += 1;
    } else if (workflow === 'video_dropoff_nudge') {
      summary.nudges += 1;
    } else if (workflow === 'crestline_reminder_booking') {
      summary.reminders += 1;
      summary.reminderBreakdown.bookingMorning += 1;
    } else if (workflow === 'crestline_reminder_event_day') {
      summary.reminders += 1;
      summary.reminderBreakdown.eventDayMorning += 1;
    } else if (workflow === 'crestline_reminder_final_lead') {
      summary.reminders += 1;
      summary.reminderBreakdown.finalLead += 1;
    } else if (workflow === 'crestline_reminder_final_dl') {
      summary.reminders += 1;
      summary.reminderBreakdown.finalDl += 1;
    } else if (workflow === 'session_reminder') {
      summary.reminders += 1;
    }
  } else if (finalStatus === 'dead_letter') {
    summary.deadLettered += 1;
  } else if (finalStatus === 'uncertain_timeout') {
    summary.uncertainTimeouts += 1;
  } else if (finalStatus === 'suppressed') {
    summary.suppressed += 1;
  } else if (finalStatus === 'blocked_provider_unavailable') {
    summary.blockedUnavailable += 1;
  }
}

function getPreviousIstDateKey(istDateKey: string): string {
  const [y, m, d] = istDateKey.split('-').map((v) => Number.parseInt(v, 10));
  return addDaysToIstDate(y, m, d, -1).dateKey;
}

async function checkCandidateBeforeDispatch(
  candidate: WhatsAppOutboundJobRow,
  nowMs: number,
  runner: QueryRunner,
  sentMorningPhonesToday: Set<string>,
  dispatchedNudgeLeadIds: Set<number>,
  checkDlTelegram: NonNullable<BookingNotificationDeps['checkDownlineTelegramEligible']> = isDownlineTelegramEligible,
  whatsappEnabled = true,
  dispatchedNudgePhoneKeys: Set<string> = new Set()
): Promise<
  | { action: 'dispatch' }
  | { action: 'cancel'; reason: string; status: 'cancelled' | 'suppressed' }
  | { action: 'block_unavailable'; reason: string; message: string; provider: 'telegram' | 'wanotifier' }
  | { action: 'defer' }
> {
  if (candidate.expires_at) {
    const expiresMs = new Date(candidate.expires_at).getTime();
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      return { action: 'cancel', reason: 'expired_before_dispatch', status: 'cancelled' };
    }
  }

  const payload = parseJobPayload(candidate.payload);
  const metadata = payload.metadata || {};

  // Guard transactional notification workflows (`downline_lead_alert`,
  // `crestline_booking_confirmation_lead`, `crestline_booking_confirmation_dl`)
  // using the exact same validator as immediate post-commit dispatch.
  if (
    candidate.workflow === 'downline_lead_alert' ||
    candidate.workflow === 'conversion_sponsor_discussion_dl' ||
    candidate.workflow === 'conversion_ready_to_join_dl' ||
    candidate.workflow === 'crestline_booking_confirmation_dl' ||
    candidate.workflow === 'crestline_booking_confirmation_lead'
  ) {
    return validateTransactionalJobEligibility(candidate, runner, {
      checkDownlineTelegramEligible: checkDlTelegram,
      whatsappEnabled,
      nowMs,
    });
  }

  if (isNudgeWorkflow(candidate.workflow)) {
    if (!candidate.lead_id) {
      return { action: 'cancel', reason: 'missing_lead_id', status: 'cancelled' };
    }
    const candidatePhoneKey = normalizePhoneKey(candidate.phone_key || candidate.destination_phone);
    if (
      dispatchedNudgeLeadIds.has(candidate.lead_id) ||
      (candidatePhoneKey && dispatchedNudgePhoneKeys.has(candidatePhoneKey))
    ) {
      return { action: 'defer' };
    }

    const leadRes = await runner.query<{
      id: number;
      booking_status: string;
      created_at: string;
      nudge_anchor_at: string | Date | null;
      nudge_stage_sent: number;
      nudge_cancelled_at: string | Date | null;
      booking_cancelled_at: string | Date | null;
      whatsapp_opt_in: boolean | null;
      whatsapp_opt_out: boolean;
      whatsapp_suppressed: boolean;
    }>(
      `SELECT id, booking_status, created_at, nudge_anchor_at,
              COALESCE(nudge_stage_sent, 0) AS nudge_stage_sent,
              nudge_cancelled_at, booking_cancelled_at,
              whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
       FROM leads
       WHERE id = $1
       LIMIT 1`,
      [candidate.lead_id]
    );
    const lead = leadRes.rows[0];
    if (!lead || lead.booking_status !== 'lead' || lead.nudge_cancelled_at || lead.booking_cancelled_at) {
      return { action: 'cancel', reason: 'lead_not_eligible_or_booked', status: 'cancelled' };
    }
    if (lead.whatsapp_opt_out || lead.whatsapp_suppressed || lead.whatsapp_opt_in !== true) {
      return { action: 'cancel', reason: 'lead_opted_out_or_no_consent', status: 'suppressed' };
    }

    const activeWrSqlForLead = buildActiveWebinarRegistrationSql('wr', 'l_wr');
    const regCheck = await runner.query<{ id: number }>(
      `SELECT wr.id
       FROM webinar_registrations wr
       LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
       WHERE wr.lead_id = $1
         AND ${activeWrSqlForLead}
       LIMIT 1`,
      [candidate.lead_id]
    );
    if ((regCheck.rowCount ?? regCheck.rows.length) > 0) {
      return { action: 'cancel', reason: 'lead_has_webinar_registration', status: 'cancelled' };
    }

    const anchorRaw = lead.nudge_anchor_at || lead.created_at;
    const anchorMs = new Date(anchorRaw).getTime();
    const candidateAnchorIso = Number.isFinite(anchorMs)
      ? new Date(anchorMs).toISOString()
      : new Date(nowMs).toISOString();
    const normJobPhoneSql = buildNormalizedPhoneSql("COALESCE(NULLIF(j.phone_key, ''), j.destination_phone)");
    const normLogPhoneSql = buildNormalizedPhoneSql('wml.phone_key');

    // 1. Check prior blocked/suppressed/uncertain nudge jobs on the same lead.
    const blockedPriorLead = await runner.query<{
      id: number;
      status?: string;
      last_error_code?: string | null;
    }>(
      `SELECT id, status, last_error_code FROM whatsapp_outbound_jobs
       WHERE lead_id = $1
         AND workflow = ANY($2::text[])
         AND status IN ('suppressed', 'dead_letter', 'uncertain_timeout')
         AND id <> $3
       LIMIT 1`,
      [candidate.lead_id, [...NUDGE_WORKFLOWS], candidate.id]
    );
    const priorLeadRow = blockedPriorLead.rows[0];
    if (priorLeadRow) {
      if (priorLeadRow.status === 'uncertain_timeout') {
        return { action: 'defer' };
      }
      if (priorLeadRow.status === 'suppressed') {
        return { action: 'cancel', reason: 'prior_nudge_suppressed', status: 'suppressed' };
      }
      if (priorLeadRow.status === 'dead_letter' && priorLeadRow.last_error_code === '131049') {
        return {
          action: 'cancel',
          reason: 'prior_nudge_marketing_restricted_131049',
          status: 'cancelled',
        };
      }
      return { action: 'cancel', reason: 'prior_nudge_ineligible', status: 'cancelled' };
    }

    // 2. Approved conservative fail-closed Meta 131049 policy (pending verified WANotifier/Meta
    // guidance): NEVER automatically clear an unresolved 131049 marketing restriction after the
    // 72h nudge lifecycle (the 72h lifecycle is NOT a Meta-approved cooldown). Check durable
    // job AND message-log evidence across the normalized recipient phone with no expiry window,
    // without modifying consent or blocking utility confirmations/reminders or DL Telegram.
    if (candidatePhoneKey) {
      const restrictedJob = await runner.query<{ id: number }>(
        `SELECT j.id FROM whatsapp_outbound_jobs j
         WHERE ${normJobPhoneSql} = $1
           AND j.workflow = ANY($2::text[])
           AND j.status = 'dead_letter'
           AND j.last_error_code = '131049'
           AND j.id <> $3
         LIMIT 1`,
        [candidatePhoneKey, [...NUDGE_WORKFLOWS], candidate.id]
      );
      if ((restrictedJob.rowCount ?? restrictedJob.rows.length) > 0) {
        return {
          action: 'cancel',
          reason: 'prior_nudge_marketing_restricted_131049',
          status: 'cancelled',
        };
      }

      const restrictedLog = await runner.query<{ id: number }>(
        `SELECT wml.id FROM whatsapp_message_logs wml
         WHERE ${normLogPhoneSql} = $1
           AND wml.workflow = ANY($2::text[])
           AND wml.error_code = '131049'
           AND wml.status IN ('dead_letter', 'rejected_permanent')
           AND wml.reconciled_at IS NULL
         LIMIT 1`,
        [candidatePhoneKey, [...NUDGE_WORKFLOWS]]
      );
      if ((restrictedLog.rowCount ?? restrictedLog.rows.length) > 0) {
        return {
          action: 'cancel',
          reason: 'prior_nudge_marketing_restricted_131049',
          status: 'cancelled',
        };
      }

      // 3. Durable cross-cycle, cross-lead nudge deduplication across separate cron cycles,
      // process restarts, and historical duplicate leads sharing the same normalized phone
      // within overlapping 72h journey anchor windows (never relies solely on in-memory Sets).
      // Legitimate later stages on the owning lead (j.lead_id = candidate.lead_id) are untouched;
      // subsequent journeys whose anchor is >= 72h apart remain eligible.
      const siblingPhoneJobs = await runner.query<{
        id: number;
        lead_id: number | null;
        status: string;
        last_error_code: string | null;
        other_anchor_at: string | Date | null;
        other_eligible: boolean | null;
      }>(
        `SELECT j.id,
                j.lead_id,
                j.status,
                j.last_error_code,
                COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) AS other_anchor_at,
                (
                  l_j.id IS NOT NULL
                  AND l_j.booking_status = 'lead'
                  AND l_j.nudge_cancelled_at IS NULL
                  AND l_j.booking_cancelled_at IS NULL
                  AND l_j.whatsapp_opt_in = TRUE
                  AND COALESCE(l_j.whatsapp_opt_out, FALSE) = FALSE
                  AND COALESCE(l_j.whatsapp_suppressed, FALSE) = FALSE
                ) AS other_eligible
         FROM whatsapp_outbound_jobs j
         LEFT JOIN leads l_j ON l_j.id = j.lead_id
         WHERE ${normJobPhoneSql} = $1
           AND j.workflow = ANY($2::text[])
           AND j.id <> $3
           AND (j.lead_id IS NULL OR j.lead_id <> $4)
           AND j.status IN ('accepted', 'processing', 'failed_retryable', 'uncertain_timeout', 'suppressed', 'dead_letter', 'pending')
           AND COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) >= $5::timestamptz - INTERVAL '72 hours'
           AND COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) <= $5::timestamptz + INTERVAL '72 hours'
         ORDER BY
           CASE j.status
             WHEN 'dead_letter' THEN 0
             WHEN 'suppressed' THEN 1
             WHEN 'accepted' THEN 2
             WHEN 'uncertain_timeout' THEN 3
             WHEN 'processing' THEN 4
             WHEN 'failed_retryable' THEN 5
             ELSE 6
           END ASC,
           COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) ASC,
           COALESCE(j.lead_id, 0) ASC,
           j.id ASC
         LIMIT 20`,
        [candidatePhoneKey, [...NUDGE_WORKFLOWS], candidate.id, candidate.lead_id, candidateAnchorIso]
      );
      const candidateAnchorMs = Date.parse(candidateAnchorIso);
      for (const sib of siblingPhoneJobs.rows) {
        if (sib.status === 'dead_letter' && sib.last_error_code === '131049') {
          return {
            action: 'cancel',
            reason: 'prior_nudge_marketing_restricted_131049',
            status: 'cancelled',
          };
        }
        if (sib.status === 'suppressed') {
          return { action: 'cancel', reason: 'prior_nudge_suppressed', status: 'suppressed' };
        }
        if (sib.status === 'dead_letter') {
          return { action: 'cancel', reason: 'prior_nudge_ineligible', status: 'cancelled' };
        }
        if (sib.status === 'accepted') {
          return {
            action: 'cancel',
            reason: 'duplicate_nudge_phone_journey_already_sent',
            status: 'cancelled',
          };
        }
        if (
          sib.status === 'processing' ||
          sib.status === 'failed_retryable' ||
          sib.status === 'uncertain_timeout'
        ) {
          return { action: 'defer' };
        }
        // Deterministic ownership when multiple overlapping leads only have pending jobs:
        // defer to the strictly earlier eligible (anchor_at, lead_id) owner.
        if (sib.status === 'pending' && sib.other_eligible === true && sib.lead_id !== null) {
          const sibAnchorMs = sib.other_anchor_at ? new Date(sib.other_anchor_at).getTime() : NaN;
          if (
            Number.isFinite(sibAnchorMs) &&
            (sibAnchorMs < candidateAnchorMs ||
              (sibAnchorMs === candidateAnchorMs && sib.lead_id < candidate.lead_id))
          ) {
            return { action: 'defer' };
          }
        }
      }

      // Check unreconciled uncertain_timeout logs for the same phone in an overlapping 72h anchor window
      const uncertainLog = await runner.query<{ id: number }>(
        `SELECT wml.id
         FROM whatsapp_message_logs wml
         LEFT JOIN leads l_u ON l_u.id = wml.lead_id
         WHERE ${normLogPhoneSql} = $1
           AND wml.workflow = ANY($2::text[])
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
           AND COALESCE(l_u.nudge_anchor_at, l_u.created_at::timestamptz, wml.created_at) >= $3::timestamptz - INTERVAL '72 hours'
           AND COALESCE(l_u.nudge_anchor_at, l_u.created_at::timestamptz, wml.created_at) <= $3::timestamptz + INTERVAL '72 hours'
         LIMIT 1`,
        [candidatePhoneKey, [...NUDGE_WORKFLOWS], candidateAnchorIso]
      );
      if ((uncertainLog.rowCount ?? uncertainLog.rows.length) > 0) {
        return { action: 'defer' };
      }

      // Also block nudges if the normalized phone already holds an active valid current booking
      // using shared Option C eligibility predicates (no 7-day threshold on pending_schedule
      // Webinar.gg or unscheduled confirmed Cal.id bookings).
      const activeCalSqlLb = buildActiveCalBookingSql('l_b');
      const normWrPhoneSql = buildNormalizedPhoneSql('wr.phone');
      const normLbPhoneSql = buildNormalizedPhoneSql('l_b.phone');
      const activePhoneBooking = await runner.query<{ id: number }>(
        `SELECT wr.id
         FROM webinar_registrations wr
         LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
         WHERE ${normWrPhoneSql} = $1
           AND ${activeWrSqlForLead}
         UNION ALL
         SELECT l_b.id
         FROM leads l_b
         WHERE ${normLbPhoneSql} = $1
           AND ${activeCalSqlLb}
         LIMIT 1`,
        [candidatePhoneKey]
      );
      if ((activePhoneBooking.rowCount ?? activePhoneBooking.rows.length) > 0) {
        return { action: 'cancel', reason: 'active_booking_exists_for_phone', status: 'cancelled' };
      }
    }

    const evalOutcome = evaluateDueNudgeStage(anchorMs, nowMs, lead.nudge_stage_sent);
    if (evalOutcome.kind === 'expired') {
      return { action: 'cancel', reason: 'nudge_sequence_expired', status: 'cancelled' };
    }
    if (evalOutcome.kind === 'due' && evalOutcome.stageDef.workflow !== candidate.workflow) {
      const candidateStage = typeof metadata.stage === 'number' ? metadata.stage : 0;
      if (candidateStage > 0 && candidateStage < evalOutcome.stageDef.stage) {
        return { action: 'cancel', reason: 'superseded_by_later_stage', status: 'cancelled' };
      }
      return { action: 'defer' };
    }
  }

  // Reminder workflows live verification
  if (
    candidate.workflow === 'crestline_reminder_booking' ||
    candidate.workflow === 'crestline_reminder_event_day' ||
    candidate.workflow === 'crestline_reminder_final_lead' ||
    candidate.workflow === 'crestline_reminder_final_dl' ||
    (candidate.workflow as string) === 'session_reminder'
  ) {
    const eventStartIso =
      typeof metadata.eventStartUtc === 'string' ? metadata.eventStartUtc : null;
    if (eventStartIso) {
      const eventStartMs = Date.parse(eventStartIso);
      if (Number.isFinite(eventStartMs) && eventStartMs <= nowMs) {
        return { action: 'cancel', reason: 'event_already_started', status: 'cancelled' };
      }
    }

    if (candidate.webinar_registration_id) {
      const isAggregatedDlWebinar =
        candidate.workflow === 'crestline_reminder_final_dl' &&
        metadata.bookingType === 'webinar_gg' &&
        typeof metadata.webinarId === 'string' &&
        metadata.webinarId.trim().length > 0;

      const regRes = await runner.query<{
        status: string;
        cancelled_at: string | Date | null;
        webinar_start_utc: string | Date | null;
        lead_id?: number | null;
        webinar_id?: string | null;
        linked_lead_id?: number | null;
        lead_booking_status?: string | null;
        lead_booking_cancelled_at?: string | Date | null;
        lead_webinar_id?: string | null;
        lead_whatsapp_opt_in?: boolean | null;
        lead_whatsapp_opt_out?: boolean | null;
        lead_whatsapp_suppressed?: boolean | null;
      }>(
        `SELECT COALESCE(wr.status, 'confirmed') AS status,
                wr.cancelled_at,
                wr.webinar_start_utc,
                wr.lead_id,
                wr.webinar_id,
                l.id AS linked_lead_id,
                l.booking_status AS lead_booking_status,
                l.booking_cancelled_at AS lead_booking_cancelled_at,
                l.webinar_id AS lead_webinar_id,
                l.whatsapp_opt_in AS lead_whatsapp_opt_in,
                COALESCE(l.whatsapp_opt_out, FALSE) AS lead_whatsapp_opt_out,
                COALESCE(l.whatsapp_suppressed, FALSE) AS lead_whatsapp_suppressed
         FROM webinar_registrations wr
         LEFT JOIN leads l ON l.id = wr.lead_id
         WHERE wr.id = $1
         LIMIT 1`,
        [candidate.webinar_registration_id]
      );
      const reg = regRes.rows[0];

      // Always reject explicit registration-to-lead identity mismatch when candidate specifies lead_id.
      if (
        candidate.lead_id !== null &&
        candidate.lead_id !== undefined &&
        reg &&
        'lead_id' in reg &&
        (reg.lead_id === null || reg.lead_id === undefined || Number(reg.lead_id) !== Number(candidate.lead_id))
      ) {
        return { action: 'cancel', reason: 'webinar_lead_identity_mismatch', status: 'cancelled' };
      }

      const regStartMs =
        reg?.webinar_start_utc ? new Date(reg.webinar_start_utc).getTime() : NaN;
      const regLeadMissing = Boolean(
        reg &&
          'linked_lead_id' in reg &&
          ((candidate.lead_id !== null && candidate.lead_id !== undefined) ||
            (reg.lead_id !== null && reg.lead_id !== undefined)) &&
          reg.linked_lead_id === null
      );
      const regLeadBookingCancelled = Boolean(
        reg &&
          (reg.lead_booking_cancelled_at ||
            (reg.lead_booking_status === 'lead' &&
              (!reg.lead_webinar_id || !reg.webinar_id || reg.lead_webinar_id === reg.webinar_id)))
      );
      const regCancelledOrInvalid =
        !reg ||
        reg.status === 'cancelled' ||
        Boolean(reg.cancelled_at) ||
        regLeadMissing ||
        regLeadBookingCancelled;

      if (isAggregatedDlWebinar) {
        if (reg && reg.webinar_id && reg.webinar_id !== metadata.webinarId) {
          return { action: 'cancel', reason: 'webinar_lead_identity_mismatch', status: 'cancelled' };
        }
        // An aggregated DL webinar reminder stays valid if another participant for the
        // same DL and webinar remains confirmed (checked below via countConfirmedWebinarParticipantsForDownline).
        if (!regCancelledOrInvalid && Number.isFinite(regStartMs) && regStartMs <= nowMs) {
          return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
        }
      } else {
        if (!reg || reg.status === 'cancelled' || reg.cancelled_at) {
          return { action: 'cancel', reason: 'webinar_registration_cancelled', status: 'cancelled' };
        }
        if (reg.status === 'pending_schedule') {
          return { action: 'cancel', reason: 'webinar_not_confirmed', status: 'cancelled' };
        }
        if (!Number.isFinite(regStartMs)) {
          return { action: 'cancel', reason: 'webinar_schedule_missing', status: 'cancelled' };
        }
        if (regStartMs <= nowMs) {
          return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
        }
        if (regLeadMissing) {
          return { action: 'cancel', reason: 'lead_missing_for_webinar_reminder', status: 'cancelled' };
        }
        if (regLeadBookingCancelled) {
          return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
        }

        // Enforce lead-level WhatsApp consent/suppression on Lead WhatsApp webinar reminders
        // (never skip just because webinar_registration_id is set; never apply to DL Telegram).
        if (candidate.workflow !== 'crestline_reminder_final_dl') {
          if ('lead_whatsapp_opt_in' in reg) {
            if (
              reg.lead_whatsapp_opt_out === true ||
              reg.lead_whatsapp_suppressed === true ||
              reg.lead_whatsapp_opt_in !== true
            ) {
              return { action: 'cancel', reason: 'lead_opted_out_or_no_consent', status: 'suppressed' };
            }
          } else if (candidate.lead_id) {
            const leadRes = await runner.query<{
              booking_status: string;
              booking_cancelled_at: string | Date | null;
              webinar_id?: string | null;
              whatsapp_opt_in: boolean | null;
              whatsapp_opt_out: boolean;
              whatsapp_suppressed: boolean;
            }>(
              `SELECT booking_status, booking_cancelled_at, webinar_id,
                      whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
               FROM leads WHERE id = $1 LIMIT 1`,
              [candidate.lead_id]
            );
            const lead = leadRes.rows[0];
            if (
              !lead ||
              lead.booking_cancelled_at ||
              (lead.booking_status === 'lead' &&
                (!lead.webinar_id || !reg.webinar_id || lead.webinar_id === reg.webinar_id))
            ) {
              return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
            }
            if (lead.whatsapp_opt_out || lead.whatsapp_suppressed || lead.whatsapp_opt_in !== true) {
              return { action: 'cancel', reason: 'lead_opted_out_or_no_consent', status: 'suppressed' };
            }
          }
        }
      }
    } else if (candidate.lead_id) {
      const leadRes = await runner.query<{
        booking_status: string;
        booking_cancelled_at: string | Date | null;
        appointment_start_at: string | Date | null;
        webinar_id?: string | null;
        whatsapp_opt_in: boolean | null;
        whatsapp_opt_out: boolean;
        whatsapp_suppressed: boolean;
      }>(
        `SELECT booking_status, booking_cancelled_at, appointment_start_at, webinar_id,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads WHERE id = $1 LIMIT 1`,
        [candidate.lead_id]
      );
      const lead = leadRes.rows[0];
      if (!lead || lead.booking_status === 'lead' || lead.booking_cancelled_at) {
        return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
      }
      if (metadata.bookingType === 'cal_id' && lead.webinar_id) {
        return { action: 'cancel', reason: 'cal_reminder_conflicts_with_webinar_booking', status: 'cancelled' };
      }
      if (
        lead.appointment_start_at &&
        new Date(lead.appointment_start_at).getTime() <= nowMs
      ) {
        return { action: 'cancel', reason: 'appointment_already_started', status: 'cancelled' };
      }
      if (candidate.workflow !== 'crestline_reminder_final_dl') {
        if (lead.whatsapp_opt_out || lead.whatsapp_suppressed || lead.whatsapp_opt_in !== true) {
          return { action: 'cancel', reason: 'lead_opted_out_or_no_consent', status: 'suppressed' };
        }
      }
    }

    if (candidate.workflow === 'crestline_reminder_final_dl') {
      if (!candidate.downline_id) {
        return { action: 'cancel', reason: 'missing_downline_id', status: 'cancelled' };
      }
      const dl = await loadActiveDownlineForNotification(candidate.downline_id, runner);
      if (!dl) {
        return { action: 'cancel', reason: 'downline_inactive_or_missing', status: 'cancelled' };
      }
      const dlEligibility = await checkDlTelegram(dl, runner);
      if (!dlEligibility.allowed) {
        if (isTelegramUnavailableReason(dlEligibility.reasonCode)) {
          return {
            action: 'block_unavailable',
            reason: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
            message:
              dlEligibility.reasonMessage ||
              'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
            provider: 'telegram',
          };
        }
        return {
          action: 'cancel',
          reason: dlEligibility.reasonCode || 'downline_telegram_not_eligible',
          status: 'suppressed',
        };
      }
      if (metadata.bookingType === 'webinar_gg' && typeof metadata.webinarId === 'string') {
        const count = await countConfirmedWebinarParticipantsForDownline(
          dl.id,
          metadata.webinarId,
          runner,
          eventStartIso
        );
        if (count <= 0) {
          return { action: 'cancel', reason: 'no_confirmed_participants_for_dl', status: 'cancelled' };
        }
        // Refresh participantCount in payload if it changed
        if (String(payload.variables.participantCount || '') !== String(count)) {
          payload.variables.participantCount = String(count);
          await runner.query(
            'UPDATE whatsapp_outbound_jobs SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
            [candidate.id, JSON.stringify(payload)]
          );
        }
      }
    }

    if (isMorningReminderWorkflow(candidate.workflow)) {
      const istDateKey =
        payload.sentIstDate ||
        (typeof metadata.istDateKey === 'string' ? metadata.istDateKey : '') ||
        getIstDateParts(nowMs).dateKey;
      const phoneKey = candidate.phone_key;
      const morningKey = `${phoneKey}:${istDateKey}`;

      if (
        sentMorningPhonesToday.has(morningKey) ||
        (await hasMorningReminderSentOnIstDate(phoneKey, istDateKey, runner))
      ) {
        return {
          action: 'cancel',
          reason: 'duplicate_morning_reminder_same_day',
          status: 'cancelled',
        };
      }

      if (candidate.workflow === 'crestline_reminder_event_day') {
        const prevDateKey = getPreviousIstDateKey(istDateKey);
        if (
          sentMorningPhonesToday.has(`${phoneKey}:${prevDateKey}`) ||
          (await hasMorningReminderSentOnIstDate(phoneKey, prevDateKey, runner))
        ) {
          return {
            action: 'cancel',
            reason: 'suppressed_by_preceding_day_morning_reminder',
            status: 'cancelled',
          };
        }
      }
    }
  }

  // Check global WhatsApp lead outbound kill switch AFTER expiry/cancel/opt-out checks
  // so stale/cancelled/opted-out rows still transition cleanly without affecting Telegram DL jobs.
  const isTelegramJob =
    candidate.channel === 'telegram' || isDownlineTelegramWorkflowId(candidate.workflow);
  if (!isTelegramJob && !whatsappEnabled) {
    return {
      action: 'block_unavailable',
      reason: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
      message: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
      provider: 'wanotifier',
    };
  }

  return { action: 'dispatch' };
}

/**
 * Reconciles `pending_schedule` webinar registrations (created when upstream Webinar.gg
 * omitted an authoritative start time). Never invents timestamps, skips already-expired
 * events without sending notifications, and idempotently schedules reminders via UNIQUE(job_key)
 * without sending duplicate confirmations.
 */
export async function reconcilePendingWebinarSchedules(
  deps: {
    runner?: QueryRunner;
    fetchWebinarOccurrenceMetadata?: typeof fetchWebinarOccurrenceMetadata;
    checkDownlineTelegramEligible?: BookingNotificationDeps['checkDownlineTelegramEligible'];
    getNowMs?: () => number;
    getEnv?: () => Record<string, string | undefined>;
    limit?: number;
    budget?: CronExecutionBudget;
    sectionDeadlineMs?: number;
    onProgress?: (stats: {
      processed: number;
      deferred: number;
      backlogCountType: CronBacklogCountType;
      exhausted: boolean;
    }) => void;
  } = {}
): Promise<number> {
  const fetchMeta = deps.fetchWebinarOccurrenceMetadata ?? fetchWebinarOccurrenceMetadata;
  if (!deps.fetchWebinarOccurrenceMetadata && !getWebinarGgToken()) {
    deps.onProgress?.({
      processed: 0,
      deferred: 0,
      backlogCountType: 'exact_from_page',
      exhausted: false,
    });
    return 0;
  }

  const budget = deps.budget;
  const sectionDeadlineMs = deps.sectionDeadlineMs;
  if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
    deps.onProgress?.({
      processed: 0,
      deferred: 0,
      backlogCountType: 'unknown',
      exhausted: true,
    });
    return 0;
  }

  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const limit = Math.max(1, Math.min(200, Math.trunc(deps.limit ?? 50)));

  const pendingRes = await runner.query<{
    id: number;
    lead_id: number | null;
    webinar_id: string;
    webinar_title: string;
    webinar_url: string;
    email: string;
    phone: string;
    full_name: string;
    created_at: Date | string | null;
    assigned_downline_id: number | null;
    whatsapp_opt_in: boolean | null;
    whatsapp_opt_out: boolean | null;
    whatsapp_suppressed: boolean | null;
  }>(
    `SELECT wr.id, wr.lead_id, wr.webinar_id, wr.webinar_title, wr.webinar_url,
            wr.email, wr.phone, wr.full_name, wr.created_at,
            l.assigned_downline_id, l.whatsapp_opt_in, l.whatsapp_opt_out,
            COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed
     FROM webinar_registrations wr
     LEFT JOIN leads l ON l.id = wr.lead_id
     WHERE wr.webinar_start_utc IS NULL
       AND wr.status = 'pending_schedule'
       AND wr.cancelled_at IS NULL
       AND COALESCE(l.booking_cancelled_at IS NULL, TRUE)
     ORDER BY wr.id ASC
     LIMIT $1`,
    [limit]
  );

  if (pendingRes.rows.length === 0) {
    deps.onProgress?.({
      processed: 0,
      deferred: 0,
      backlogCountType: 'exact_from_page',
      exhausted: false,
    });
    return 0;
  }

  const hitPageLimit = pendingRes.rows.length >= limit;
  const metaCache = new Map<string, Awaited<ReturnType<typeof fetchWebinarOccurrenceMetadata>>>();
  let resolvedCount = 0;
  let deferredCount = 0;
  let exhausted = false;

  for (let i = 0; i < pendingRes.rows.length; i += 1) {
    const reg = pendingRes.rows[i];
    let meta = metaCache.get(reg.webinar_id);
    if (meta === undefined && !metaCache.has(reg.webinar_id)) {
      if (budget && !budget.canStartMetaFetch(sectionDeadlineMs)) {
        deferredCount = pendingRes.rows.length - i;
        exhausted = true;
        break;
      }
      const timeoutMs = budget?.metaFetchTimeoutMs(sectionDeadlineMs) ?? undefined;
      meta =
        timeoutMs !== undefined && !deps.fetchWebinarOccurrenceMetadata
          ? await fetchMeta(reg.webinar_id, { timeoutMs })
          : await fetchMeta(reg.webinar_id);
      metaCache.set(reg.webinar_id, meta);
    } else if (budget && !budget.canStartDbOp(sectionDeadlineMs)) {
      deferredCount = pendingRes.rows.length - i;
      exhausted = true;
      break;
    }
    if (!meta?.startUtc) continue;

    const startMs = Date.parse(meta.startUtc);
    if (!Number.isFinite(startMs)) continue;

    const updatedTitle = meta.title || reg.webinar_title || 'Live Training Webinar';
    const updatedUrl = reg.webinar_url || meta.url || '';

    const metaStartUtc = meta.startUtc;
    // Acquire normalized-phone advisory lock AFTER external fetchMeta finishes so no
    // database lock is ever held across HTTP requests. Re-read authoritative registration
    // and lead state under lock before confirming schedule or scheduling reminders.
    const reconciledInTx = await withPhoneLifecycleLock(
      runner,
      reg.phone,
      async (txRunner) => {
        const updateRes = await txRunner.query<{ id: number }>(
          `UPDATE webinar_registrations
           SET webinar_start_utc = $2::timestamptz,
               webinar_title = $3,
               webinar_url = CASE WHEN $4 <> '' THEN $4 ELSE webinar_url END,
               status = 'confirmed'
           WHERE id = $1
             AND webinar_start_utc IS NULL
             AND cancelled_at IS NULL
             AND status = 'pending_schedule'
             AND (
               lead_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM leads l
                 WHERE l.id = webinar_registrations.lead_id
                   AND l.booking_cancelled_at IS NULL
                   AND NOT (l.booking_status = 'lead' AND (l.webinar_id IS NULL OR l.webinar_id = webinar_registrations.webinar_id))
               )
             )
           RETURNING id`,
          [reg.id, metaStartUtc, updatedTitle, updatedUrl]
        );
        if ((updateRes.rowCount ?? updateRes.rows.length) === 0) {
          return false;
        }

        // Never schedule reminders for an already-started or expired webinar.
        if (startMs <= nowMs) {
          return true;
        }

        if (reg.lead_id) {
          await txRunner.query(
            `UPDATE leads
             SET booking_event_name = COALESCE(NULLIF($2::text, ''), booking_event_name)
             WHERE id = $1`,
            [reg.lead_id, updatedTitle]
          );

          const dl = await loadActiveDownlineForNotification(reg.assigned_downline_id, txRunner);
          const bookedAtUtc = reg.created_at ? new Date(reg.created_at) : new Date(nowMs);
          await scheduleBookingReminders(
            {
              bookingType: 'webinar_gg',
              lead: {
                id: reg.lead_id,
                name: reg.full_name,
                phone: reg.phone,
                email: reg.email,
                whatsapp_opt_in: reg.whatsapp_opt_in,
                whatsapp_opt_out: Boolean(reg.whatsapp_opt_out),
                whatsapp_suppressed: Boolean(reg.whatsapp_suppressed),
              },
              downline: dl,
              eventStartUtc: metaStartUtc,
              bookedAtUtc,
              leadJoinUrl: updatedUrl,
              dlJoinUrl: sanitizeDlWebinarJoinUrl(updatedUrl),
              webinarRegistrationId: reg.id,
              webinarId: reg.webinar_id,
            },
            txRunner,
            {
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getEnv: deps.getEnv,
            }
          );
        }
        return true;
      }
    );
    if (reconciledInTx) {
      resolvedCount += 1;
    }
  }

  deps.onProgress?.({
    processed: resolvedCount,
    deferred: deferredCount,
    backlogCountType: hitPageLimit ? 'at_least_page_limit' : 'exact_from_page',
    exhausted,
  });

  return resolvedCount;
}

const OUTBOX_PAGE_LIMIT = 200;
const NUDGE_PAGE_LIMIT = 200;
const CAL_REMINDER_PAGE_LIMIT = 200;
const WEBINAR_REMINDER_PAGE_LIMIT = 200;

export async function runWhatsAppCronCycle(
  deps: WhatsAppCronDeps = {}
): Promise<CronCycleSummary> {
  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const budget = deps.budget ?? createCronExecutionBudget();
  const rotationIndex =
    deps.rotationIndex !== undefined ? deps.rotationIndex : computeCronRotationIndex(nowMs);
  const appUrl = deps.getAppUrl ? deps.getAppUrl() : process.env.APP_URL;
  const calIdFallback = deps.getCalIdUrl
    ? deps.getCalIdUrl()
    : DEFAULT_CAL_ID_URL;
  const webinarFallback = deps.getWebinarUrl
    ? deps.getWebinarUrl()
    : 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto';

  const summary: CronCycleSummary = {
    nudges: 0,
    reminders: 0,
    nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
    reminderBreakdown: {
      bookingMorning: 0,
      eventDayMorning: 0,
      finalLead: 0,
      finalDl: 0,
    },
    cancelledOrExpired: 0,
    retriesRecovered: 0,
    deadLettered: 0,
    uncertainTimeouts: 0,
    suppressed: 0,
    blockedUnavailable: 0,
    staleRecoveredToUncertain: 0,
    acceptedFlagsSynced: 0,
    pendingSchedulesResolved: 0,
  };

  const sentMorningPhonesToday = new Set<string>();
  const dispatchedNudgeLeadIds = new Set<number>();
  const dispatchedNudgePhoneKeys = new Set<string>();
  const attemptedNudgeLeadIds = new Set<number>();
  const attemptedNudgePhoneKeys = new Set<string>();
  const attemptedCalLeadIds = new Set<number>();
  const attemptedWebinarRegIds = new Set<number>();
  const checkDlTelegram = deps.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;

  // 1. Recover interrupted mid-flight processing jobs safely without blind resend
  {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp()) {
      budget.recordSection('stale_recovery', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
    } else {
      summary.staleRecoveredToUncertain = await recoverStaleProcessingJobs(runner);
      budget.recordSection('stale_recovery', {
        status: 'completed',
        processedCount: summary.staleRecoveredToUncertain,
        deferredCount: 0,
        backlogCountType: 'exact_from_page',
        durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
      });
    }
  }

  // 2. Sync legacy flags on any already-accepted jobs (crash recovery)
  {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp()) {
      budget.recordSection('accepted_flag_sync', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
    } else {
      summary.acceptedFlagsSynced = await reconcileAcceptedJobFlags(runner);
      budget.recordSection('accepted_flag_sync', {
        status: 'completed',
        processedCount: summary.acceptedFlagsSynced,
        deferredCount: 0,
        backlogCountType: 'exact_from_page',
        durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
      });
    }
  }

  const runOutboxSection = async (sectionDeadlineMs?: number) => {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp(sectionDeadlineMs)) {
      budget.recordSection('outbox_due_jobs', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
      return { processed: 0, deferred: true };
    }

    const dueJobs = await findDueRetryableOutboundJobs(OUTBOX_PAGE_LIMIT, runner);
    const hitPageLimit = dueJobs.length >= OUTBOX_PAGE_LIMIT;
    let processed = 0;
    let deferredCount = 0;
    let stoppedEarly = false;

    for (let i = 0; i < dueJobs.length; i += 1) {
      const candidate = dueJobs[i];
      if (!budget.canStartDbOp(sectionDeadlineMs)) {
        deferredCount = dueJobs.length - i;
        stoppedEarly = true;
        break;
      }

      const decision = await checkCandidateBeforeDispatch(
        candidate,
        nowMs,
        runner,
        sentMorningPhonesToday,
        dispatchedNudgeLeadIds,
        checkDlTelegram,
        whatsappEnabled,
        dispatchedNudgePhoneKeys
      );
      if (decision.action === 'cancel') {
        const changed = await cancelOutboundJobById(
          candidate.id,
          decision.reason,
          runner,
          decision.status
        );
        if (changed) {
          processed += 1;
          if (decision.status === 'suppressed') summary.suppressed += 1;
          else summary.cancelledOrExpired += 1;
        }
        continue;
      }
      if (decision.action === 'block_unavailable') {
        const changed = await markOutboundJobBlockedUnavailable(
          candidate.id,
          decision.reason,
          decision.message,
          runner,
          decision.provider
        );
        if (changed) {
          processed += 1;
          summary.blockedUnavailable += 1;
        }
        continue;
      }
      if (decision.action === 'defer') {
        continue;
      }

      const channel: 'whatsapp' | 'telegram' =
        candidate.channel === 'telegram' || isDownlineTelegramWorkflowId(candidate.workflow)
          ? 'telegram'
          : 'whatsapp';

      // Never claim an outbox job unless sufficient execution budget remains to send & finalize.
      if (!budget.canStartProviderOp(channel, sectionDeadlineMs)) {
        deferredCount = dueJobs.length - i;
        stoppedEarly = true;
        break;
      }

      const claimed = await claimExistingDueJob(candidate.id, runner);
      if (!claimed) continue;

      const outcome = await executeClaimedOutboundJob(claimed, {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        sendTelegramNotification: deps.sendTelegramNotification,
        getNowMs: deps.getNowMs,
        getEnv,
        attemptBudget: budget.createAttemptBudget(channel, sectionDeadlineMs),
      });
      processed += 1;
      tallyOutcome(summary, outcome.finalStatus, claimed.workflow, claimed.attempts > 1);

      if (outcome.finalStatus === 'accepted') {
        if (isNudgeWorkflow(claimed.workflow) && claimed.lead_id) {
          dispatchedNudgeLeadIds.add(claimed.lead_id);
          const pk = normalizePhoneKey(claimed.phone_key || claimed.destination_phone);
          if (pk) dispatchedNudgePhoneKeys.add(pk);
        }
        if (isMorningReminderWorkflow(claimed.workflow)) {
          const p = parseJobPayload(claimed.payload);
          const istDate =
            p.sentIstDate ||
            (typeof p.metadata?.istDateKey === 'string' ? p.metadata.istDateKey : '') ||
            getIstDateParts(nowMs).dateKey;
          sentMorningPhonesToday.add(`${claimed.phone_key}:${istDate}`);
        }
      }
    }

    budget.recordSection('outbox_due_jobs', {
      status: stoppedEarly ? 'deferred' : 'completed',
      processedCount: processed,
      deferredCount,
      backlogCountType: hitPageLimit ? 'at_least_page_limit' : 'exact_from_page',
      durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
    });
    return { processed, deferred: stoppedEarly };
  };

  const runNudgesSection = async (sectionDeadlineMs?: number) => {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp(sectionDeadlineMs)) {
      budget.recordSection('nudges', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
      return { processed: 0, deferred: true };
    }

    const activeWrSql = buildActiveWebinarRegistrationSql('wr', 'l_wr');
    const activeCalSqlLb = buildActiveCalBookingSql('l_b');
    const normLeadPhoneSql = buildNormalizedPhoneSql('leads.phone');
    const normWrPhoneSql = buildNormalizedPhoneSql('wr.phone');
    const normLbPhoneSql = buildNormalizedPhoneSql('l_b.phone');
    const normJobPhoneSql = buildNormalizedPhoneSql("COALESCE(NULLIF(j.phone_key, ''), j.destination_phone)");
    const normLogPhoneSql = buildNormalizedPhoneSql('wml.phone_key');
    const normOtherLeadPhoneSql = buildNormalizedPhoneSql('l_w.phone');
    const nudgeRows = await runner.query<{
      id: number;
      name: string;
      phone: string;
      ref_id: string | null;
      created_at: string;
      nudge_anchor_at: string | Date | null;
      nudge_stage_sent: number;
    }>(
      `SELECT id, name, phone, ref_id, created_at, nudge_anchor_at,
              COALESCE(nudge_stage_sent, 0) AS nudge_stage_sent
       FROM leads
       WHERE booking_status = 'lead'
         AND nudge_cancelled_at IS NULL
         AND booking_cancelled_at IS NULL
         AND COALESCE(nudge_stage_sent, 0) < 3
         AND COALESCE(nudge_anchor_at, created_at::timestamptz) <= NOW() - INTERVAL '30 minutes'
         AND COALESCE(whatsapp_opt_out, FALSE) = FALSE
         AND COALESCE(whatsapp_suppressed, FALSE) = FALSE
         AND whatsapp_opt_in = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM webinar_registrations wr
           LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
           WHERE (
             wr.lead_id = leads.id
             OR ${normWrPhoneSql} = ${normLeadPhoneSql}
           )
             AND ${activeWrSql}
         )
         AND NOT EXISTS (
           SELECT 1 FROM leads l_b
           WHERE l_b.id <> leads.id
             AND ${normLbPhoneSql} = ${normLeadPhoneSql}
             AND ${activeCalSqlLb}
         )
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_opt_outs wo
           WHERE wo.phone_key = ${normLeadPhoneSql}
             AND wo.is_opted_out = TRUE
         )
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_consents wc
           WHERE wc.phone_key = ${normLeadPhoneSql}
             AND (wc.suppressed = TRUE OR wc.opt_in_status = FALSE)
         )
         -- Unresolved Meta 131049 marketing restriction (NO 72h expiry window; 72h is NOT a Meta cooldown)
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_outbound_jobs j
           WHERE ${normJobPhoneSql} = ${normLeadPhoneSql}
             AND j.workflow = ANY($1::text[])
             AND j.status = 'dead_letter'
             AND j.last_error_code = '131049'
         )
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_message_logs wml
           WHERE ${normLogPhoneSql} = ${normLeadPhoneSql}
             AND wml.workflow = ANY($1::text[])
             AND wml.error_code = '131049'
             AND wml.status IN ('dead_letter', 'rejected_permanent')
             AND wml.reconciled_at IS NULL
         )
         -- Prior blocked/suppressed/dead_letter on same lead or overlapping 72h anchor window,
         -- and durable cross-cycle dedup against sibling leads with accepted/in-flight/retryable/uncertain jobs.
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_outbound_jobs j
           LEFT JOIN leads l_j ON l_j.id = j.lead_id
           WHERE (
             (
               j.lead_id = leads.id
               AND j.status IN ('suppressed', 'dead_letter', 'uncertain_timeout')
             )
             OR (
               j.lead_id = leads.id
               AND j.status = 'blocked_provider_unavailable'
               AND COALESCE(j.last_error_code, '') = 'WHATSAPP_NOTIFICATIONS_DISABLED'
             )
             OR (
               (j.lead_id IS NULL OR j.lead_id <> leads.id)
               AND ${normJobPhoneSql} = ${normLeadPhoneSql}
               AND COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) >= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz) - INTERVAL '72 hours'
               AND COALESCE(l_j.nudge_anchor_at, l_j.created_at::timestamptz, j.created_at) <= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz) + INTERVAL '72 hours'
               AND (
                 j.status IN ('accepted', 'processing', 'failed_retryable', 'uncertain_timeout', 'suppressed', 'dead_letter')
                 OR (j.status = 'blocked_provider_unavailable' AND COALESCE(j.last_error_code, '') = 'WHATSAPP_NOTIFICATIONS_DISABLED')
               )
             )
           )
             AND j.workflow = ANY($1::text[])
         )
         -- Deterministic owner selection across overlapping eligible open leads sharing the same phone
         AND NOT EXISTS (
           SELECT 1 FROM leads l_w
           WHERE l_w.id <> leads.id
             AND ${normOtherLeadPhoneSql} = ${normLeadPhoneSql}
             AND l_w.booking_status = 'lead'
             AND l_w.nudge_cancelled_at IS NULL
             AND l_w.booking_cancelled_at IS NULL
             AND COALESCE(l_w.whatsapp_opt_out, FALSE) = FALSE
             AND COALESCE(l_w.whatsapp_suppressed, FALSE) = FALSE
             AND l_w.whatsapp_opt_in = TRUE
             AND COALESCE(l_w.nudge_anchor_at, l_w.created_at::timestamptz) >= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz) - INTERVAL '72 hours'
             AND COALESCE(l_w.nudge_anchor_at, l_w.created_at::timestamptz) <= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz)
             AND (
               COALESCE(l_w.nudge_anchor_at, l_w.created_at::timestamptz) < COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz)
               OR (
                 COALESCE(l_w.nudge_anchor_at, l_w.created_at::timestamptz) = COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz)
                 AND l_w.id < leads.id
               )
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_message_logs wml
           LEFT JOIN leads l_u ON l_u.id = wml.lead_id
           WHERE (
             wml.lead_id = leads.id
             OR (
               ${normLogPhoneSql} = ${normLeadPhoneSql}
               AND COALESCE(l_u.nudge_anchor_at, l_u.created_at::timestamptz, wml.created_at) >= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz) - INTERVAL '72 hours'
               AND COALESCE(l_u.nudge_anchor_at, l_u.created_at::timestamptz, wml.created_at) <= COALESCE(leads.nudge_anchor_at, leads.created_at::timestamptz) + INTERVAL '72 hours'
             )
           )
             AND wml.workflow = ANY($1::text[])
             AND wml.status = 'uncertain_timeout'
             AND wml.reconciled_at IS NULL
         )
       ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC, id ASC
       LIMIT 200`,
      [[...NUDGE_WORKFLOWS]]
    );

    const hitPageLimit = nudgeRows.rows.length >= NUDGE_PAGE_LIMIT;
    let processed = 0;
    let deferredCount = 0;
    let stoppedEarly = false;

    for (let i = 0; i < nudgeRows.rows.length; i += 1) {
      const lead = nudgeRows.rows[i];
      const recipientCheck = normalizeWhatsAppRecipient(lead.phone);
      if (!recipientCheck.ok) continue;
      const leadPhoneKey = recipientCheck.recipient.phoneKey;
      if (
        dispatchedNudgeLeadIds.has(lead.id) ||
        attemptedNudgeLeadIds.has(lead.id) ||
        dispatchedNudgePhoneKeys.has(leadPhoneKey) ||
        attemptedNudgePhoneKeys.has(leadPhoneKey)
      ) {
        continue;
      }

      const anchorRaw = lead.nudge_anchor_at || lead.created_at;
      const anchorMs = new Date(anchorRaw).getTime();
      const evalOutcome = evaluateDueNudgeStage(anchorMs, nowMs, lead.nudge_stage_sent);

      if (evalOutcome.kind === 'expired') {
        if (!budget.canStartDbOp(sectionDeadlineMs)) {
          deferredCount = nudgeRows.rows.length - i;
          stoppedEarly = true;
          break;
        }
        await cancelPendingLeadNudges(
          lead.id,
          'nudge_sequence_expired',
          runner,
          recipientCheck.recipient.phoneKey
        );
        summary.cancelledOrExpired += 1;
        processed += 1;
        continue;
      }
      if (evalOutcome.kind !== 'due') {
        continue;
      }

      const def = evalOutcome.stageDef;
      const scheduledFor = new Date(anchorMs + def.delayMs);
      const expiresAt = new Date(anchorMs + def.expiresAfterAnchorMs);
      const nudgeInput = {
        jobKey: `${def.workflow}:lead:${lead.id}`,
        workflow: def.workflow,
        destinationPhone: lead.phone,
        recipientName: lead.name,
        leadId: lead.id,
        scheduledFor,
        expiresAt,
        variables: {
          firstName: extractLeadFirstName(lead.name),
          resumeUrl: buildLeadResumeUrl(lead.phone, lead.ref_id, appUrl),
        },
        flagSync: {
          table: 'leads' as const,
          id: lead.id,
          column: 'dropoff_nudge_sent' as const,
          nudgeStage: def.stage,
        },
        metadata: {
          stage: def.stage,
          anchorIso: new Date(anchorMs).toISOString(),
        },
      };

      if (!whatsappEnabled) {
        if (!budget.canStartDbOp(sectionDeadlineMs)) {
          deferredCount = nudgeRows.rows.length - i;
          stoppedEarly = true;
          break;
        }
        const blocked = await recordBlockedOutboundJob(
          {
            ...nudgeInput,
            channel: 'whatsapp',
            recipientRole: 'lead',
            provider: 'wanotifier',
            reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
            reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
          },
          runner
        );
        if (blocked) {
          summary.blockedUnavailable += 1;
          processed += 1;
        }
        attemptedNudgeLeadIds.add(lead.id);
        attemptedNudgePhoneKeys.add(leadPhoneKey);
        continue;
      }

      if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
        deferredCount = nudgeRows.rows.length - i;
        stoppedEarly = true;
        break;
      }

      // Claim durably first (using the real job row id so id <> candidate.id never self-blocks),
      // then re-validate live booking/cancellation/consent/dedup/131049/expiry eligibility via
      // the shared checkCandidateBeforeDispatch() immediately before provider transmission.
      // No DB transaction or row lock is held across the external HTTP request, so an irreducible
      // window remains between this final check and provider acceptance.
      const claimedJob = await claimOrEnqueueOutboundJob(nudgeInput, runner);
      if (!claimedJob) {
        continue;
      }

      if (!budget.canStartDbOp(sectionDeadlineMs)) {
        await releaseUnstartedClaimedJob(
          claimedJob.id,
          'Insufficient remaining execution budget before final eligibility check; deferred safely.',
          runner
        );
        deferredCount = nudgeRows.rows.length - i;
        stoppedEarly = true;
        break;
      }

      const preDecision = await checkCandidateBeforeDispatch(
        claimedJob,
        nowMs,
        runner,
        sentMorningPhonesToday,
        dispatchedNudgeLeadIds,
        checkDlTelegram,
        whatsappEnabled,
        dispatchedNudgePhoneKeys
      );

      if (preDecision.action === 'cancel') {
        const changed = await cancelOutboundJobById(
          claimedJob.id,
          preDecision.reason,
          runner,
          preDecision.status
        );
        if (changed) {
          processed += 1;
          if (preDecision.status === 'suppressed') summary.suppressed += 1;
          else summary.cancelledOrExpired += 1;
        }
        attemptedNudgeLeadIds.add(lead.id);
        attemptedNudgePhoneKeys.add(leadPhoneKey);
        continue;
      }
      if (preDecision.action === 'block_unavailable') {
        const changed = await markOutboundJobBlockedUnavailable(
          claimedJob.id,
          preDecision.reason,
          preDecision.message,
          runner,
          preDecision.provider
        );
        if (changed) {
          processed += 1;
          summary.blockedUnavailable += 1;
        }
        attemptedNudgeLeadIds.add(lead.id);
        attemptedNudgePhoneKeys.add(leadPhoneKey);
        continue;
      }
      if (preDecision.action === 'defer') {
        await releaseUnstartedClaimedJob(
          claimedJob.id,
          'Deferred by final pre-dispatch eligibility check; no provider request started.',
          runner
        );
        continue;
      }

      if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
        await releaseUnstartedClaimedJob(
          claimedJob.id,
          'Insufficient remaining execution budget after final eligibility check; deferred safely.',
          runner
        );
        deferredCount = nudgeRows.rows.length - i;
        stoppedEarly = true;
        break;
      }

      attemptedNudgeLeadIds.add(lead.id);
      attemptedNudgePhoneKeys.add(leadPhoneKey);
      const executed = await executeClaimedOutboundJob(claimedJob, {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        getNowMs: deps.getNowMs,
        getEnv,
        attemptBudget: budget.createAttemptBudget('whatsapp', sectionDeadlineMs),
      });

      processed += 1;
      tallyOutcome(summary, executed.finalStatus, def.workflow, claimedJob.attempts > 1);
      if (executed.finalStatus === 'accepted') {
        dispatchedNudgeLeadIds.add(lead.id);
        dispatchedNudgePhoneKeys.add(leadPhoneKey);
      }
    }

    budget.recordSection('nudges', {
      status: stoppedEarly ? 'deferred' : 'completed',
      processedCount: processed,
      deferredCount,
      backlogCountType: hitPageLimit ? 'at_least_page_limit' : 'exact_from_page',
      durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
    });
    return { processed, deferred: stoppedEarly };
  };

  const runCalRemindersSection = async (sectionDeadlineMs?: number) => {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp(sectionDeadlineMs)) {
      budget.recordSection('cal_reminders', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
      return { processed: 0, deferred: true };
    }

    const appointmentRows = await runner.query<{
      id: number;
      name: string;
      phone: string;
      assigned_downline_id: number | null;
      booked_at: string | null;
      created_at: string;
      appointment_start_at: Date | string;
      appointment_join_url: string | null;
      reminder_24h_sent: boolean;
      reminder_1h_sent: boolean;
      whatsapp_opt_in?: boolean | null;
      whatsapp_opt_out?: boolean;
      whatsapp_suppressed?: boolean;
      has_wa_opt_out?: boolean;
      has_wa_consent_block?: boolean;
      has_wa_uncertain?: boolean;
    }>(
      `SELECT leads.id, leads.name, leads.phone, leads.assigned_downline_id, leads.booked_at, leads.created_at,
              leads.appointment_start_at, leads.appointment_join_url,
              leads.reminder_24h_sent, leads.reminder_1h_sent,
              leads.whatsapp_opt_in,
              COALESCE(leads.whatsapp_opt_out, FALSE) AS whatsapp_opt_out,
              COALESCE(leads.whatsapp_suppressed, FALSE) AS whatsapp_suppressed,
              EXISTS (
                SELECT 1 FROM whatsapp_opt_outs wo
                WHERE wo.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
                  AND wo.is_opted_out = TRUE
              ) AS has_wa_opt_out,
              EXISTS (
                SELECT 1 FROM whatsapp_consents wc
                WHERE wc.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
                  AND (wc.suppressed = TRUE OR wc.opt_in_status = FALSE)
              ) AS has_wa_consent_block,
              EXISTS (
                SELECT 1 FROM whatsapp_message_logs wml
                WHERE wml.lead_id = leads.id
                  AND wml.workflow IN ('session_reminder', 'crestline_reminder_booking', 'crestline_reminder_event_day', 'crestline_reminder_final_lead')
                  AND wml.status = 'uncertain_timeout'
                  AND wml.reconciled_at IS NULL
                  AND wml.created_at >= NOW() - INTERVAL '6 hours'
              ) AS has_wa_uncertain
       FROM leads
       WHERE booking_status = 'booked'
         AND booking_cancelled_at IS NULL
         AND webinar_id IS NULL
         AND appointment_start_at > NOW()
       ORDER BY appointment_start_at ASC
       LIMIT 200`
    );

    const hitPageLimit = appointmentRows.rows.length >= CAL_REMINDER_PAGE_LIMIT;
    let processed = 0;
    let deferredCount = 0;
    let stoppedEarly = false;

    for (let i = 0; i < appointmentRows.rows.length; i += 1) {
      const booking = appointmentRows.rows[i];
      if (attemptedCalLeadIds.has(booking.id)) continue;

      const eventStartMs = new Date(booking.appointment_start_at).getTime();
      if (!Number.isFinite(eventStartMs) || eventStartMs <= nowMs) continue;

      const recipientCheck = normalizeWhatsAppRecipient(booking.phone);
      const phoneKey = recipientCheck.ok ? recipientCheck.recipient.phoneKey : '';
      const leadWaEligible =
        recipientCheck.ok &&
        booking.whatsapp_opt_in === true &&
        !booking.whatsapp_opt_out &&
        !booking.whatsapp_suppressed &&
        !booking.has_wa_opt_out &&
        !booking.has_wa_consent_block &&
        !booking.has_wa_uncertain;

      const bookedAtMs = Date.parse(booking.booked_at || booking.created_at || '');
      const effectiveBookedMs = Number.isFinite(bookedAtMs) ? bookedAtMs : nowMs - 1000;
      const plan = computeBookingReminderPlan({
        bookedAtUtc: effectiveBookedMs,
        eventStartUtc: eventStartMs,
      });

      const startEpochSec = Math.floor(eventStartMs / 1000);
      const eventDate = formatIstEventDate(eventStartMs);
      const eventTime = formatIstEventTime(eventStartMs);
      const isHistoricalOnlineBooking = isOnlineVideoMeetingUrl(booking.appointment_join_url);
      let joinUrl = '';
      let physicalConfig: ReturnType<typeof resolvePhysicalMeetingConfig> | null = null;
      if (isHistoricalOnlineBooking) {
        // Preserve pre-cutover online Cal.id bookings without rewriting DB records
        // or silently converting them into in-person Ackruti Star venue reminders.
        joinUrl = String(booking.appointment_join_url || '').trim();
        console.info(
          `[CronCalReminders] Preserving historical online Cal.id booking url for lead=${booking.id}; not converting to physical venue reminder.`
        );
      } else {
        physicalConfig = resolvePhysicalMeetingConfig(getEnv(), {
          calIdUrl: calIdFallback,
        });
        if (!physicalConfig.valid) {
          console.error(
            `[CronCalReminders] ${INVALID_PHYSICAL_MEETING_CONFIG_CODE} for lead=${booking.id}; skipping physical meeting reminder to avoid misleading details: ${physicalConfig.errors.join(' | ')}`
          );
          summary.blockedUnavailable += 1;
          continue;
        }
        joinUrl = physicalConfig.mapsDirectionsUrl;
      }
      let waBudgetDeferred = false;

      if (leadWaEligible) {
        for (const rem of plan.morningReminders) {
          const schedMs = rem.scheduledForUtc.getTime();
          const expMs = rem.expiresAtUtc.getTime();
          if (nowMs < schedMs || nowMs >= expMs) continue;

          const morningKey = `${phoneKey}:${rem.istDateKey}`;
          if (
            sentMorningPhonesToday.has(morningKey) ||
            (await hasMorningReminderSentOnIstDate(phoneKey, rem.istDateKey, runner))
          ) {
            continue;
          }

          if (rem.workflow === 'crestline_reminder_event_day') {
            const prevDateKey = getPreviousIstDateKey(rem.istDateKey);
            if (
              sentMorningPhonesToday.has(`${phoneKey}:${prevDateKey}`) ||
              (await hasMorningReminderSentOnIstDate(phoneKey, prevDateKey, runner))
            ) {
              continue;
            }
          }

          const calMorningInput = {
            jobKey: `${rem.workflow}:lead:${booking.id}:cal:${startEpochSec}:${rem.istDateKey}`,
            workflow: rem.workflow,
            destinationPhone: booking.phone,
            recipientName: booking.name,
            leadId: booking.id,
            scheduledFor: rem.scheduledForUtc,
            expiresAt: rem.expiresAtUtc,
            sentIstDate: rem.istDateKey,
            variables: {
              leadName: booking.name,
              eventDate,
              eventTime,
              joinUrl,
            },
            flagSync: {
              table: 'leads' as const,
              id: booking.id,
              column: 'reminder_24h_sent' as const,
              morningIstDate: rem.istDateKey,
            },
            metadata: {
              bookingType: 'cal_id',
              eventStartUtc: new Date(eventStartMs).toISOString(),
              istDateKey: rem.istDateKey,
            },
          };

          if (!whatsappEnabled) {
            if (!budget.canStartDbOp(sectionDeadlineMs)) {
              waBudgetDeferred = true;
              break;
            }
            const blocked = await recordBlockedOutboundJob(
              {
                ...calMorningInput,
                channel: 'whatsapp',
                recipientRole: 'lead',
                provider: 'wanotifier',
                reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
                reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
              },
              runner
            );
            if (blocked) {
              summary.blockedUnavailable += 1;
              processed += 1;
            }
            continue;
          }

          if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
            waBudgetDeferred = true;
            break;
          }

          const outcome = await enqueueAndDispatchWhatsAppJob(calMorningInput, {
            runner,
            sendWhatsAppNotification: deps.sendWhatsAppNotification,
            getNowMs: deps.getNowMs,
            getEnv,
            attemptBudget: budget.createAttemptBudget('whatsapp', sectionDeadlineMs),
          });

          if (outcome.claimed) {
            processed += 1;
            tallyOutcome(summary, outcome.finalStatus, rem.workflow, (outcome.attempts ?? 1) > 1);
            if (outcome.finalStatus === 'accepted') {
              sentMorningPhonesToday.add(morningKey);
            }
          }
        }

        if (
          !waBudgetDeferred &&
          plan.final60m &&
          nowMs >= plan.final60m.scheduledForUtc.getTime() &&
          nowMs < plan.final60m.expiresAtUtc.getTime() &&
          !booking.reminder_1h_sent
        ) {
          const calFinalLeadInput = {
            jobKey: `crestline_reminder_final_lead:lead:${booking.id}:cal:${startEpochSec}`,
            workflow: 'crestline_reminder_final_lead' as const,
            destinationPhone: booking.phone,
            recipientName: booking.name,
            leadId: booking.id,
            scheduledFor: plan.final60m.scheduledForUtc,
            expiresAt: plan.final60m.expiresAtUtc,
            variables: {
              leadName: booking.name,
              eventDate,
              eventTime,
              joinUrl,
            },
            flagSync: {
              table: 'leads' as const,
              id: booking.id,
              column: 'reminder_1h_sent' as const,
            },
            metadata: {
              bookingType: 'cal_id',
              eventStartUtc: new Date(eventStartMs).toISOString(),
            },
          };
          if (!whatsappEnabled) {
            if (!budget.canStartDbOp(sectionDeadlineMs)) {
              waBudgetDeferred = true;
            } else {
              const blocked = await recordBlockedOutboundJob(
                {
                  ...calFinalLeadInput,
                  channel: 'whatsapp',
                  recipientRole: 'lead',
                  provider: 'wanotifier',
                  reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
                  reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
                },
                runner
              );
              if (blocked) {
                summary.blockedUnavailable += 1;
                processed += 1;
              }
            }
          } else if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
            waBudgetDeferred = true;
          } else {
            const leadFinalOutcome = await enqueueAndDispatchWhatsAppJob(calFinalLeadInput, {
              runner,
              sendWhatsAppNotification: deps.sendWhatsAppNotification,
              getNowMs: deps.getNowMs,
              getEnv,
              attemptBudget: budget.createAttemptBudget('whatsapp', sectionDeadlineMs),
            });
            if (leadFinalOutcome.claimed) {
              processed += 1;
              tallyOutcome(
                summary,
                leadFinalOutcome.finalStatus,
                'crestline_reminder_final_lead',
                (leadFinalOutcome.attempts ?? 1) > 1
              );
            }
          }
        }
      }

      // Independent DL Telegram final reminder path (never coupled to Lead WhatsApp eligibility,
      // phone validity, reminder_1h_sent, lead delivery outcome, or WhatsApp kill switch).
      let tgBudgetDeferred = false;
      if (
        plan.final60m &&
        nowMs >= plan.final60m.scheduledForUtc.getTime() &&
        nowMs < plan.final60m.expiresAtUtc.getTime() &&
        booking.assigned_downline_id
      ) {
        if (!budget.canStartDbOp(sectionDeadlineMs)) {
          tgBudgetDeferred = true;
        } else {
          const dl = await loadActiveDownlineForNotification(booking.assigned_downline_id, runner);
          if (dl && (await checkDlTelegram(dl, runner)).allowed) {
            if (!budget.canStartProviderOp('telegram', sectionDeadlineMs)) {
              tgBudgetDeferred = true;
            } else {
              const dlFinalOutcome = await enqueueAndDispatchWhatsAppJob(
                {
                  jobKey: `crestline_reminder_final_dl:dl:${dl.id}:lead:${booking.id}:cal:${startEpochSec}`,
                  channel: 'telegram',
                  recipientRole: 'downline',
                  workflow: 'crestline_reminder_final_dl',
                  destinationPhone: '',
                  recipientName: dl.member_name || dl.sponsor_code || 'Partner',
                  leadId: booking.id,
                  downlineId: dl.id,
                  scheduledFor: plan.final60m.scheduledForUtc,
                  expiresAt: plan.final60m.expiresAtUtc,
                  variables: isHistoricalOnlineBooking
                    ? {
                        eventDate,
                        eventTime,
                        participantCount: '1',
                        joinUrl,
                      }
                    : {
                        eventDate,
                        eventTime,
                        participantCount: '1',
                        joinUrl,
                        bookingType: 'cal_id' as const,
                        meetingFormat: physicalConfig!.formatLabel,
                        venueAddress: physicalConfig!.venueAddress,
                      },
                  metadata: {
                    bookingType: 'cal_id',
                    downlineId: dl.id,
                    eventStartUtc: new Date(eventStartMs).toISOString(),
                  },
                },
                {
                  runner,
                  sendTelegramNotification: deps.sendTelegramNotification,
                  getNowMs: deps.getNowMs,
                  attemptBudget: budget.createAttemptBudget('telegram', sectionDeadlineMs),
                }
              );
              if (dlFinalOutcome.claimed) {
                processed += 1;
                tallyOutcome(
                  summary,
                  dlFinalOutcome.finalStatus,
                  'crestline_reminder_final_dl',
                  (dlFinalOutcome.attempts ?? 1) > 1
                );
              }
            }
          }
        }
      }

      if (waBudgetDeferred || tgBudgetDeferred) {
        stoppedEarly = true;
        deferredCount = appointmentRows.rows.length - i;
        break;
      }

      attemptedCalLeadIds.add(booking.id);
    }

    budget.recordSection('cal_reminders', {
      status: stoppedEarly ? 'deferred' : 'completed',
      processedCount: processed,
      deferredCount,
      backlogCountType: hitPageLimit ? 'at_least_page_limit' : 'exact_from_page',
      durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
    });
    return { processed, deferred: stoppedEarly };
  };

  const runPendingSchedulesSection = async (sectionDeadlineMs?: number) => {
    const startMs = budget.nowMs();
    if (!deps.fetchWebinarOccurrenceMetadata && !getWebinarGgToken()) {
      budget.recordSection('pending_schedules', {
        status: 'completed',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'exact_from_page',
        durationMs: 0,
      });
      return { processed: 0, deferred: false };
    }

    let progressStats: {
      processed: number;
      deferred: number;
      backlogCountType: CronBacklogCountType;
      exhausted: boolean;
    } = {
      processed: 0,
      deferred: 0,
      backlogCountType: 'exact_from_page',
      exhausted: false,
    };
    const resolved = await reconcilePendingWebinarSchedules({
      runner,
      fetchWebinarOccurrenceMetadata: deps.fetchWebinarOccurrenceMetadata,
      checkDownlineTelegramEligible: checkDlTelegram,
      getNowMs: deps.getNowMs,
      getEnv,
      budget,
      sectionDeadlineMs,
      onProgress: (stats) => {
        progressStats = stats;
      },
    });
    summary.pendingSchedulesResolved = (summary.pendingSchedulesResolved ?? 0) + resolved;
    budget.recordSection('pending_schedules', {
      status: progressStats.exhausted ? 'deferred' : 'completed',
      processedCount: progressStats.processed,
      deferredCount: progressStats.deferred,
      backlogCountType: progressStats.backlogCountType,
      durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
    });
    return { processed: progressStats.processed, deferred: progressStats.exhausted };
  };

  const runWebinarRemindersSection = async (sectionDeadlineMs?: number) => {
    const startMs = budget.nowMs();
    if (!budget.canStartDbOp(sectionDeadlineMs)) {
      budget.recordSection('webinar_reminders', {
        status: 'deferred',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: 0,
      });
      return { processed: 0, deferred: true };
    }

    const webinarRows = await runner.query<{
      id: number;
      lead_id: number | null;
      webinar_id: string;
      webinar_start_utc: Date | string;
      webinar_url: string;
      phone: string;
      full_name: string;
      created_at: Date | string | null;
      reminder_24h_sent: boolean;
      reminder_1h_sent: boolean;
      assigned_downline_id: number | null;
      lead_whatsapp_opt_in?: boolean | null;
      lead_whatsapp_opt_out?: boolean;
      lead_whatsapp_suppressed?: boolean;
      has_wa_opt_out?: boolean;
      has_wa_consent_block?: boolean;
      has_wa_consent_allow?: boolean;
      has_wa_uncertain?: boolean;
    }>(
      `SELECT wr.id, wr.lead_id, wr.webinar_id, wr.webinar_start_utc, wr.webinar_url,
              wr.phone, wr.full_name, wr.created_at,
              wr.reminder_24h_sent, wr.reminder_1h_sent,
              l.assigned_downline_id,
              l.whatsapp_opt_in AS lead_whatsapp_opt_in,
              COALESCE(l.whatsapp_opt_out, FALSE) AS lead_whatsapp_opt_out,
              COALESCE(l.whatsapp_suppressed, FALSE) AS lead_whatsapp_suppressed,
              EXISTS (
                SELECT 1 FROM whatsapp_opt_outs wo
                WHERE wo.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
                  AND wo.is_opted_out = TRUE
              ) AS has_wa_opt_out,
              EXISTS (
                SELECT 1 FROM whatsapp_consents wc_block
                WHERE wc_block.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
                  AND (wc_block.suppressed = TRUE OR wc_block.opt_in_status = FALSE)
              ) AS has_wa_consent_block,
              EXISTS (
                SELECT 1 FROM whatsapp_consents wc_allow
                WHERE wc_allow.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
                  AND wc_allow.opt_in_status = TRUE
                  AND wc_allow.suppressed = FALSE
              ) AS has_wa_consent_allow,
              EXISTS (
                SELECT 1 FROM whatsapp_message_logs wml
                WHERE wml.workflow IN ('session_reminder', 'crestline_reminder_booking', 'crestline_reminder_event_day', 'crestline_reminder_final_lead')
                  AND wml.status = 'uncertain_timeout'
                  AND wml.reconciled_at IS NULL
                  AND wml.created_at >= NOW() - INTERVAL '6 hours'
                  AND wml.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
              ) AS has_wa_uncertain
       FROM webinar_registrations wr
       LEFT JOIN leads l ON l.id = wr.lead_id
       WHERE wr.webinar_start_utc > NOW()
         AND COALESCE(wr.status, 'confirmed') = 'confirmed'
         AND wr.cancelled_at IS NULL
         AND COALESCE(l.booking_cancelled_at IS NULL, TRUE)
         AND (
           wr.lead_id IS NULL
           OR (
             l.id IS NOT NULL
             AND NOT (
               l.booking_status = 'lead'
               AND (l.webinar_id IS NULL OR l.webinar_id = wr.webinar_id)
             )
           )
         )
       ORDER BY wr.webinar_start_utc ASC
       LIMIT 200`
    );

    const hitPageLimit = webinarRows.rows.length >= WEBINAR_REMINDER_PAGE_LIMIT;
    let processed = 0;
    let deferredCount = 0;
    let stoppedEarly = false;

    for (let i = 0; i < webinarRows.rows.length; i += 1) {
      const booking = webinarRows.rows[i];
      if (attemptedWebinarRegIds.has(booking.id)) continue;

      const eventStartMs = new Date(booking.webinar_start_utc).getTime();
      if (!Number.isFinite(eventStartMs) || eventStartMs <= nowMs) continue;

      const recipientCheck = normalizeWhatsAppRecipient(booking.phone);
      const phoneKey = recipientCheck.ok ? recipientCheck.recipient.phoneKey : '';
      const hasLeadConsent =
        booking.lead_whatsapp_opt_in === true || booking.has_wa_consent_allow === true;
      const leadWaEligible =
        recipientCheck.ok &&
        hasLeadConsent &&
        !booking.lead_whatsapp_opt_out &&
        !booking.lead_whatsapp_suppressed &&
        !booking.has_wa_opt_out &&
        !booking.has_wa_consent_block &&
        !booking.has_wa_uncertain;

      const bookedAtMs = booking.created_at ? new Date(booking.created_at).getTime() : NaN;
      const effectiveBookedMs = Number.isFinite(bookedAtMs) ? bookedAtMs : nowMs - 1000;
      const plan = computeBookingReminderPlan({
        bookedAtUtc: effectiveBookedMs,
        eventStartUtc: eventStartMs,
      });

      const startEpochSec = Math.floor(eventStartMs / 1000);
      const eventDate = formatIstEventDate(eventStartMs);
      const eventTime = formatIstEventTime(eventStartMs);
      const joinUrl = booking.webinar_url || webinarFallback;
      const webinarKeyId = booking.webinar_id || 'occ';
      let waBudgetDeferred = false;

      if (leadWaEligible) {
        for (const rem of plan.morningReminders) {
          const schedMs = rem.scheduledForUtc.getTime();
          const expMs = rem.expiresAtUtc.getTime();
          if (nowMs < schedMs || nowMs >= expMs) continue;

          const morningKey = `${phoneKey}:${rem.istDateKey}`;
          if (
            sentMorningPhonesToday.has(morningKey) ||
            (await hasMorningReminderSentOnIstDate(phoneKey, rem.istDateKey, runner))
          ) {
            continue;
          }

          if (rem.workflow === 'crestline_reminder_event_day') {
            const prevDateKey = getPreviousIstDateKey(rem.istDateKey);
            if (
              sentMorningPhonesToday.has(`${phoneKey}:${prevDateKey}`) ||
              (await hasMorningReminderSentOnIstDate(phoneKey, prevDateKey, runner))
            ) {
              continue;
            }
          }

          const webMorningInput = {
            jobKey: `${rem.workflow}:webinar:${booking.id}:${webinarKeyId}:${startEpochSec}:${rem.istDateKey}`,
            workflow: rem.workflow,
            destinationPhone: booking.phone,
            recipientName: booking.full_name,
            leadId: booking.lead_id,
            webinarRegistrationId: booking.id,
            scheduledFor: rem.scheduledForUtc,
            expiresAt: rem.expiresAtUtc,
            sentIstDate: rem.istDateKey,
            variables: {
              leadName: booking.full_name,
              eventDate,
              eventTime,
              joinUrl,
            },
            flagSync: {
              table: 'webinar_registrations' as const,
              id: booking.id,
              column: 'reminder_24h_sent' as const,
              morningIstDate: rem.istDateKey,
            },
            metadata: {
              bookingType: 'webinar_gg',
              webinarId: booking.webinar_id,
              eventStartUtc: new Date(eventStartMs).toISOString(),
              istDateKey: rem.istDateKey,
            },
          };

          if (!whatsappEnabled) {
            if (!budget.canStartDbOp(sectionDeadlineMs)) {
              waBudgetDeferred = true;
              break;
            }
            const blocked = await recordBlockedOutboundJob(
              {
                ...webMorningInput,
                channel: 'whatsapp',
                recipientRole: 'lead',
                provider: 'wanotifier',
                reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
                reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
              },
              runner
            );
            if (blocked) {
              summary.blockedUnavailable += 1;
              processed += 1;
            }
            continue;
          }

          if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
            waBudgetDeferred = true;
            break;
          }

          const outcome = await enqueueAndDispatchWhatsAppJob(webMorningInput, {
            runner,
            sendWhatsAppNotification: deps.sendWhatsAppNotification,
            getNowMs: deps.getNowMs,
            getEnv,
            attemptBudget: budget.createAttemptBudget('whatsapp', sectionDeadlineMs),
          });

          if (outcome.claimed) {
            processed += 1;
            tallyOutcome(summary, outcome.finalStatus, rem.workflow, (outcome.attempts ?? 1) > 1);
            if (outcome.finalStatus === 'accepted') {
              sentMorningPhonesToday.add(morningKey);
            }
          }
        }

        if (
          !waBudgetDeferred &&
          plan.final60m &&
          nowMs >= plan.final60m.scheduledForUtc.getTime() &&
          nowMs < plan.final60m.expiresAtUtc.getTime() &&
          !booking.reminder_1h_sent
        ) {
          const webFinalLeadInput = {
            jobKey: `crestline_reminder_final_lead:webinar:${booking.id}:${webinarKeyId}:${startEpochSec}`,
            workflow: 'crestline_reminder_final_lead' as const,
            destinationPhone: booking.phone,
            recipientName: booking.full_name,
            leadId: booking.lead_id,
            webinarRegistrationId: booking.id,
            scheduledFor: plan.final60m.scheduledForUtc,
            expiresAt: plan.final60m.expiresAtUtc,
            variables: {
              leadName: booking.full_name,
              eventDate,
              eventTime,
              joinUrl,
            },
            flagSync: {
              table: 'webinar_registrations' as const,
              id: booking.id,
              column: 'reminder_1h_sent' as const,
            },
            metadata: {
              bookingType: 'webinar_gg',
              webinarId: booking.webinar_id,
              eventStartUtc: new Date(eventStartMs).toISOString(),
            },
          };
          if (!whatsappEnabled) {
            if (!budget.canStartDbOp(sectionDeadlineMs)) {
              waBudgetDeferred = true;
            } else {
              const blocked = await recordBlockedOutboundJob(
                {
                  ...webFinalLeadInput,
                  channel: 'whatsapp',
                  recipientRole: 'lead',
                  provider: 'wanotifier',
                  reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
                  reasonMessage: WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE,
                },
                runner
              );
              if (blocked) {
                summary.blockedUnavailable += 1;
                processed += 1;
              }
            }
          } else if (!budget.canStartProviderOp('whatsapp', sectionDeadlineMs)) {
            waBudgetDeferred = true;
          } else {
            const leadFinalOutcome = await enqueueAndDispatchWhatsAppJob(webFinalLeadInput, {
              runner,
              sendWhatsAppNotification: deps.sendWhatsAppNotification,
              getNowMs: deps.getNowMs,
              getEnv,
              attemptBudget: budget.createAttemptBudget('whatsapp', sectionDeadlineMs),
            });
            if (leadFinalOutcome.claimed) {
              processed += 1;
              tallyOutcome(
                summary,
                leadFinalOutcome.finalStatus,
                'crestline_reminder_final_lead',
                (leadFinalOutcome.attempts ?? 1) > 1
              );
            }
          }
        }
      }

      // Independent DL Telegram final reminder path (never coupled to Lead WhatsApp eligibility,
      // phone validity, reminder_1h_sent, lead delivery outcome, or WhatsApp kill switch).
      let tgBudgetDeferred = false;
      if (
        plan.final60m &&
        nowMs >= plan.final60m.scheduledForUtc.getTime() &&
        nowMs < plan.final60m.expiresAtUtc.getTime() &&
        booking.assigned_downline_id
      ) {
        if (!budget.canStartDbOp(sectionDeadlineMs)) {
          tgBudgetDeferred = true;
        } else {
          const dl = await loadActiveDownlineForNotification(booking.assigned_downline_id, runner);
          if (dl && (await checkDlTelegram(dl, runner)).allowed) {
            if (!budget.canStartProviderOp('telegram', sectionDeadlineMs)) {
              tgBudgetDeferred = true;
            } else {
              const count = await countConfirmedWebinarParticipantsForDownline(
                dl.id,
                webinarKeyId,
                runner,
                new Date(eventStartMs).toISOString()
              );
              if (count > 0) {
                const dlFinalOutcome = await enqueueAndDispatchWhatsAppJob(
                  {
                    jobKey: `crestline_reminder_final_dl:dl:${dl.id}:webinar:${webinarKeyId}:${startEpochSec}`,
                    channel: 'telegram',
                    recipientRole: 'downline',
                    workflow: 'crestline_reminder_final_dl',
                    destinationPhone: '',
                    recipientName: dl.member_name || dl.sponsor_code || 'Partner',
                    webinarRegistrationId: booking.id,
                    downlineId: dl.id,
                    scheduledFor: plan.final60m.scheduledForUtc,
                    expiresAt: plan.final60m.expiresAtUtc,
                    variables: {
                      eventDate,
                      eventTime,
                      participantCount: String(count),
                      joinUrl: sanitizeDlWebinarJoinUrl(joinUrl),
                    },
                    metadata: {
                      bookingType: 'webinar_gg',
                      webinarId: webinarKeyId,
                      downlineId: dl.id,
                      eventStartUtc: new Date(eventStartMs).toISOString(),
                    },
                  },
                  {
                    runner,
                    sendTelegramNotification: deps.sendTelegramNotification,
                    getNowMs: deps.getNowMs,
                    attemptBudget: budget.createAttemptBudget('telegram', sectionDeadlineMs),
                  }
                );
                if (dlFinalOutcome.claimed) {
                  processed += 1;
                  tallyOutcome(
                    summary,
                    dlFinalOutcome.finalStatus,
                    'crestline_reminder_final_dl',
                    (dlFinalOutcome.attempts ?? 1) > 1
                  );
                }
              }
            }
          }
        }
      }

      if (waBudgetDeferred || tgBudgetDeferred) {
        stoppedEarly = true;
        deferredCount = webinarRows.rows.length - i;
        break;
      }

      attemptedWebinarRegIds.add(booking.id);
    }

    budget.recordSection('webinar_reminders', {
      status: stoppedEarly ? 'deferred' : 'completed',
      processedCount: processed,
      deferredCount,
      backlogCountType: hitPageLimit ? 'at_least_page_limit' : 'exact_from_page',
      durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
    });
    return { processed, deferred: stoppedEarly };
  };

  const runWebhookRecoverySection = async (sectionDeadlineMs?: number) => {
    if (!deps.runWebhookRecovery) {
      return { processed: 0, deferred: false };
    }
    const startMs = budget.nowMs();
    try {
      const recovery = await deps.runWebhookRecovery({
        budget,
        sectionDeadlineMs,
        runner,
      });
      const deferredCount = recovery.deferred ?? 0;
      const isPartial = Boolean(recovery.budgetExhausted || recovery.partial || deferredCount > 0);
      budget.recordSection('webhook_recovery', {
        status: recovery.errorCode ? 'failed' : isPartial ? 'deferred' : 'completed',
        processedCount: recovery.attempted + recovery.markedUncertain,
        deferredCount,
        backlogCountType: recovery.budgetExhausted && deferredCount === 0 ? 'unknown' : 'exact_from_page',
        durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
        ...(recovery.errorCode ? { errorCode: recovery.errorCode } : {}),
      });
      return { processed: recovery.attempted + recovery.markedUncertain, deferred: isPartial };
    } catch (err) {
      if (isUncertainSessionError(err)) {
        throw err;
      }
      budget.recordSection('webhook_recovery', {
        status: 'failed',
        processedCount: 0,
        deferredCount: 0,
        backlogCountType: 'unknown',
        durationMs: Math.max(0, Math.round(budget.nowMs() - startMs)),
        errorCode: 'WEBHOOK_RECOVERY_ERROR',
      });
      return { processed: 0, deferred: false };
    }
  };

  const sectionRunners: Record<
    CronWorkSectionName,
    (sectionDeadlineMs?: number) => Promise<{ processed: number; deferred: boolean }>
  > = {
    outbox_due_jobs: runOutboxSection,
    nudges: runNudgesSection,
    cal_reminders: runCalRemindersSection,
    pending_schedules: runPendingSchedulesSection,
    webinar_reminders: runWebinarRemindersSection,
    webhook_recovery: runWebhookRecoverySection,
  };

  const minBudgetForSection = (section: CronWorkSectionName): number => {
    if (section === 'pending_schedules') {
      return budget.config.webinarMetaTimeoutMs + budget.config.minFinalizeBufferMs;
    }
    if (section === 'webhook_recovery') {
      return whatsappEnabled
        ? budget.config.whatsappRequestTimeoutMs + budget.config.minFinalizeBufferMs
        : budget.config.minDbOpBudgetMs;
    }
    if (section === 'nudges' || section === 'cal_reminders' || section === 'webinar_reminders') {
      return whatsappEnabled
        ? budget.config.whatsappRequestTimeoutMs + budget.config.minFinalizeBufferMs
        : budget.config.minDbOpBudgetMs;
    }
    return (
      Math.max(budget.config.whatsappRequestTimeoutMs, budget.config.telegramRequestTimeoutMs) +
      budget.config.minFinalizeBufferMs
    );
  };

  const orderedSections = getRotatedCronSections(rotationIndex).filter(
    (name) => name !== 'webhook_recovery' || Boolean(deps.runWebhookRecovery)
  );

  // Pass 1: Fair soft-sliced pass across all sections in rotated order so no
  // single section can monopolize the budget or starve downstream sections.
  const catchUpCandidates: CronWorkSectionName[] = [];
  for (let idx = 0; idx < orderedSections.length; idx += 1) {
    const section = orderedSections[idx];
    const remainingSections = orderedSections.length - idx;
    const globalRem = budget.processingRemainingMs();
    const minOneOp = minBudgetForSection(section);
    const fairShareMs = Math.floor(globalRem / Math.max(1, remainingSections));
    const softCapMs =
      remainingSections > 1
        ? Math.min(globalRem, Math.max(minOneOp, fairShareMs))
        : globalRem;
    const sectionDeadlineMs = budget.nowMs() + softCapMs;

    const outcome = await sectionRunners[section](sectionDeadlineMs);
    if (outcome.deferred) {
      catchUpCandidates.push(section);
    }
  }

  // Pass 2: Work-conserving catch-up if any section was deferred while
  // global processing budget can still accommodate that section's minimum admission.
  for (const section of catchUpCandidates) {
    const minOneOp = minBudgetForSection(section);
    if (budget.processingRemainingMs() < minOneOp) {
      continue;
    }
    await sectionRunners[section](budget.processingDeadlineMs);
  }

  summary.execution = budget.buildExecutionMeta(rotationIndex);
  return summary;
}
