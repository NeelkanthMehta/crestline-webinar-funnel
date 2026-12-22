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
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from './notificationJobs.ts';
import {
  addDaysToIstDate,
  type BookingNotificationDeps,
  buildLeadResumeUrl,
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
  whatsappEnabled = true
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

  // Guard ALL DL Telegram workflows (lead alert, booking confirmation, T-60m reminder) before claiming.
  if (
    (candidate.channel === 'telegram' || isDownlineTelegramWorkflowId(candidate.workflow)) &&
    candidate.workflow !== 'crestline_reminder_final_dl'
  ) {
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
  }

  if (isNudgeWorkflow(candidate.workflow)) {
    if (!candidate.lead_id) {
      return { action: 'cancel', reason: 'missing_lead_id', status: 'cancelled' };
    }
    if (dispatchedNudgeLeadIds.has(candidate.lead_id)) {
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

    const regCheck = await runner.query<{ id: number }>(
      `SELECT id FROM webinar_registrations
       WHERE lead_id = $1 AND COALESCE(status, 'confirmed') IN ('confirmed', 'pending_schedule') AND cancelled_at IS NULL
       LIMIT 1`,
      [candidate.lead_id]
    );
    if ((regCheck.rowCount ?? regCheck.rows.length) > 0) {
      return { action: 'cancel', reason: 'lead_has_webinar_registration', status: 'cancelled' };
    }

    // Check if an earlier stage for this lead became suppressed/dead_letter
    const blockedPrior = await runner.query<{ id: number }>(
      `SELECT id FROM whatsapp_outbound_jobs
       WHERE lead_id = $1
         AND workflow = ANY($2::text[])
         AND status IN ('suppressed', 'dead_letter')
         AND id <> $3
       LIMIT 1`,
      [candidate.lead_id, [...NUDGE_WORKFLOWS], candidate.id]
    );
    if ((blockedPrior.rowCount ?? blockedPrior.rows.length) > 0) {
      return { action: 'cancel', reason: 'prior_nudge_ineligible', status: 'cancelled' };
    }

    const anchorRaw = lead.nudge_anchor_at || lead.created_at;
    const anchorMs = new Date(anchorRaw).getTime();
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
      const regRes = await runner.query<{
        status: string;
        cancelled_at: string | Date | null;
        webinar_start_utc: string | Date;
      }>(
        `SELECT COALESCE(status, 'confirmed') AS status, cancelled_at, webinar_start_utc
         FROM webinar_registrations WHERE id = $1 LIMIT 1`,
        [candidate.webinar_registration_id]
      );
      const reg = regRes.rows[0];
      if (!reg || reg.status === 'cancelled' || reg.cancelled_at) {
        return { action: 'cancel', reason: 'webinar_registration_cancelled', status: 'cancelled' };
      }
      if (new Date(reg.webinar_start_utc).getTime() <= nowMs) {
        return { action: 'cancel', reason: 'webinar_already_started', status: 'cancelled' };
      }
    } else if (candidate.lead_id) {
      const leadRes = await runner.query<{
        booking_status: string;
        booking_cancelled_at: string | Date | null;
        appointment_start_at: string | Date | null;
        whatsapp_opt_in: boolean | null;
        whatsapp_opt_out: boolean;
        whatsapp_suppressed: boolean;
      }>(
        `SELECT booking_status, booking_cancelled_at, appointment_start_at,
                whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
         FROM leads WHERE id = $1 LIMIT 1`,
        [candidate.lead_id]
      );
      const lead = leadRes.rows[0];
      if (!lead || lead.booking_status === 'lead' || lead.booking_cancelled_at) {
        return { action: 'cancel', reason: 'booking_cancelled_or_reverted', status: 'cancelled' };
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
          runner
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
  } = {}
): Promise<number> {
  const fetchMeta = deps.fetchWebinarOccurrenceMetadata ?? fetchWebinarOccurrenceMetadata;
  if (!deps.fetchWebinarOccurrenceMetadata && !getWebinarGgToken()) {
    return 0;
  }

  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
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

  if (pendingRes.rows.length === 0) return 0;

  const metaCache = new Map<string, Awaited<ReturnType<typeof fetchWebinarOccurrenceMetadata>>>();
  let resolvedCount = 0;

  for (const reg of pendingRes.rows) {
    let meta = metaCache.get(reg.webinar_id);
    if (meta === undefined && !metaCache.has(reg.webinar_id)) {
      meta = await fetchMeta(reg.webinar_id);
      metaCache.set(reg.webinar_id, meta);
    }
    if (!meta?.startUtc) continue;

    const startMs = Date.parse(meta.startUtc);
    if (!Number.isFinite(startMs)) continue;

    const updatedTitle = meta.title || reg.webinar_title || 'Live Training Webinar';
    const updatedUrl = reg.webinar_url || meta.url || '';

    const updateRes = await runner.query<{ id: number }>(
      `UPDATE webinar_registrations
       SET webinar_start_utc = $2::timestamptz,
           webinar_title = $3,
           webinar_url = CASE WHEN $4 <> '' THEN $4 ELSE webinar_url END,
           status = 'confirmed'
       WHERE id = $1
         AND webinar_start_utc IS NULL
         AND cancelled_at IS NULL
         AND status = 'pending_schedule'
       RETURNING id`,
      [reg.id, meta.startUtc, updatedTitle, updatedUrl]
    );
    if ((updateRes.rowCount ?? updateRes.rows.length) === 0) {
      continue;
    }

    resolvedCount += 1;
    // Never schedule reminders for an already-started or expired webinar.
    if (startMs <= nowMs) {
      continue;
    }

    if (reg.lead_id) {
      await runner.query(
        `UPDATE leads
         SET booking_event_name = COALESCE(NULLIF($2::text, ''), booking_event_name)
         WHERE id = $1`,
        [reg.lead_id, updatedTitle]
      );

      const dl = await loadActiveDownlineForNotification(reg.assigned_downline_id, runner);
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
          eventStartUtc: meta.startUtc,
          bookedAtUtc,
          leadJoinUrl: updatedUrl,
          dlJoinUrl: sanitizeDlWebinarJoinUrl(updatedUrl),
          webinarRegistrationId: reg.id,
          webinarId: reg.webinar_id,
        },
        runner,
        {
          checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
          getEnv: deps.getEnv,
        }
      );
    }
  }

  return resolvedCount;
}

export async function runWhatsAppCronCycle(
  deps: WhatsAppCronDeps = {}
): Promise<CronCycleSummary> {
  const runner = deps.runner ?? getPool();
  const getEnv = deps.getEnv ?? (() => process.env);
  const whatsappEnabled = isWhatsAppLeadNotificationsEnabled(getEnv());
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const appUrl = deps.getAppUrl ? deps.getAppUrl() : process.env.APP_URL;
  const calIdFallback = deps.getCalIdUrl
    ? deps.getCalIdUrl()
    : 'https://cal.id/rajivmehta/bizopp-meeting';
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

  // 1. Recover interrupted mid-flight processing jobs safely without blind resend
  summary.staleRecoveredToUncertain = await recoverStaleProcessingJobs(runner);

  // 2. Sync legacy flags on any already-accepted jobs (crash recovery)
  summary.acceptedFlagsSynced = await reconcileAcceptedJobFlags(runner);

  // 3. Process due scheduled/pending/retryable outbox jobs with live eligibility & staleness guards
  const checkDlTelegram = deps.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
  const dueJobs = await findDueRetryableOutboundJobs(200, runner);
  for (const candidate of dueJobs) {
    const decision = await checkCandidateBeforeDispatch(
      candidate,
      nowMs,
      runner,
      sentMorningPhonesToday,
      dispatchedNudgeLeadIds,
      checkDlTelegram,
      whatsappEnabled
    );
    if (decision.action === 'cancel') {
      const changed = await cancelOutboundJobById(
        candidate.id,
        decision.reason,
        runner,
        decision.status
      );
      if (changed) {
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
        summary.blockedUnavailable += 1;
      }
      continue;
    }
    if (decision.action === 'defer') {
      continue;
    }

    const claimed = await claimExistingDueJob(candidate.id, runner);
    if (!claimed) continue;

    const outcome = await executeClaimedOutboundJob(claimed, {
      runner,
      sendWhatsAppNotification: deps.sendWhatsAppNotification,
      sendTelegramNotification: deps.sendTelegramNotification,
      getNowMs: deps.getNowMs,
      getEnv,
    });
    tallyOutcome(summary, outcome.finalStatus, claimed.workflow, claimed.attempts > 1);

    if (outcome.finalStatus === 'accepted') {
      if (isNudgeWorkflow(claimed.workflow) && claimed.lead_id) {
        dispatchedNudgeLeadIds.add(claimed.lead_id);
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

  // 4. Progressive 3-Stage Nudges (30m, 24h, 48h) for eligible unbooked leads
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
         WHERE wr.lead_id = leads.id
           AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule')
           AND wr.cancelled_at IS NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_opt_outs wo
         WHERE wo.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
           AND wo.is_opted_out = TRUE
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_consents wc
         WHERE wc.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
           AND (wc.suppressed = TRUE OR wc.opt_in_status = FALSE)
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_outbound_jobs j
         WHERE j.lead_id = leads.id
           AND j.workflow = ANY($1::text[])
           AND (
             j.status = 'suppressed'
             OR (j.status = 'dead_letter' AND COALESCE(j.last_error_code, '') <> '131049')
             OR (j.status = 'blocked_provider_unavailable' AND COALESCE(j.last_error_code, '') = 'WHATSAPP_NOTIFICATIONS_DISABLED')
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_message_logs wml
         WHERE wml.lead_id = leads.id
           AND wml.workflow = ANY($1::text[])
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
       )
     ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC
     LIMIT 200`,
    [[...NUDGE_WORKFLOWS]]
  );

  for (const lead of nudgeRows.rows) {
    if (dispatchedNudgeLeadIds.has(lead.id)) continue;

    const recipientCheck = normalizeWhatsAppRecipient(lead.phone);
    if (!recipientCheck.ok) continue;

    const anchorRaw = lead.nudge_anchor_at || lead.created_at;
    const anchorMs = new Date(anchorRaw).getTime();
    const evalOutcome = evaluateDueNudgeStage(anchorMs, nowMs, lead.nudge_stage_sent);

    if (evalOutcome.kind === 'expired') {
      await cancelPendingLeadNudges(
        lead.id,
        'nudge_sequence_expired',
        runner,
        recipientCheck.recipient.phoneKey
      );
      summary.cancelledOrExpired += 1;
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
      if (blocked) summary.blockedUnavailable += 1;
      continue;
    }

    const outcome = await enqueueAndDispatchWhatsAppJob(
      nudgeInput,
      {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        getNowMs: deps.getNowMs,
        getEnv,
      }
    );

    if (outcome.claimed) {
      tallyOutcome(summary, outcome.finalStatus, def.workflow);
      if (outcome.finalStatus === 'accepted') {
        dispatchedNudgeLeadIds.add(lead.id);
      }
    }
  }

  // 5. Cal ID 1-on-1 Appointment Reminders (Next-day / Alternate-day / Event-day / Final 60-min)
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
  }>(
    `SELECT id, name, phone, assigned_downline_id, booked_at, created_at,
            appointment_start_at, appointment_join_url,
            reminder_24h_sent, reminder_1h_sent
     FROM leads
     WHERE booking_status = 'booked'
       AND booking_cancelled_at IS NULL
       AND appointment_start_at > NOW()
       AND COALESCE(whatsapp_opt_out, FALSE) = FALSE
       AND COALESCE(whatsapp_suppressed, FALSE) = FALSE
       AND whatsapp_opt_in = TRUE
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_opt_outs wo
         WHERE wo.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
           AND wo.is_opted_out = TRUE
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_consents wc
         WHERE wc.phone_key = right(regexp_replace(leads.phone, '[^0-9]', '', 'g'), 10)
           AND (wc.suppressed = TRUE OR wc.opt_in_status = FALSE)
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_message_logs wml
         WHERE wml.lead_id = leads.id
           AND wml.workflow IN ('session_reminder', 'crestline_reminder_booking', 'crestline_reminder_event_day', 'crestline_reminder_final_lead')
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
           AND wml.created_at >= NOW() - INTERVAL '6 hours'
       )
     ORDER BY appointment_start_at ASC
     LIMIT 200`
  );

  for (const booking of appointmentRows.rows) {
    const eventStartMs = new Date(booking.appointment_start_at).getTime();
    if (!Number.isFinite(eventStartMs) || eventStartMs <= nowMs) continue;

    const recipientCheck = normalizeWhatsAppRecipient(booking.phone);
    if (!recipientCheck.ok) continue;
    const phoneKey = recipientCheck.recipient.phoneKey;

    const bookedAtMs = Date.parse(booking.booked_at || booking.created_at || '');
    const effectiveBookedMs = Number.isFinite(bookedAtMs) ? bookedAtMs : nowMs - 1000;
    const plan = computeBookingReminderPlan({
      bookedAtUtc: effectiveBookedMs,
      eventStartUtc: eventStartMs,
    });

    const startEpochSec = Math.floor(eventStartMs / 1000);
    const eventDate = formatIstEventDate(eventStartMs);
    const eventTime = formatIstEventTime(eventStartMs);
    const joinUrl = booking.appointment_join_url || calIdFallback;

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
        if (blocked) summary.blockedUnavailable += 1;
        continue;
      }

      const outcome = await enqueueAndDispatchWhatsAppJob(
        calMorningInput,
        {
          runner,
          sendWhatsAppNotification: deps.sendWhatsAppNotification,
          getNowMs: deps.getNowMs,
          getEnv,
        }
      );

      if (outcome.claimed) {
        tallyOutcome(summary, outcome.finalStatus, rem.workflow);
        if (outcome.finalStatus === 'accepted') {
          sentMorningPhonesToday.add(morningKey);
        }
      }
    }

    if (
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
        if (blocked) summary.blockedUnavailable += 1;
      } else {
        const leadFinalOutcome = await enqueueAndDispatchWhatsAppJob(
          calFinalLeadInput,
          {
            runner,
            sendWhatsAppNotification: deps.sendWhatsAppNotification,
            getNowMs: deps.getNowMs,
            getEnv,
          }
        );
        if (leadFinalOutcome.claimed) {
          tallyOutcome(summary, leadFinalOutcome.finalStatus, 'crestline_reminder_final_lead');
        }
      }

      if (booking.assigned_downline_id) {
        const dl = await loadActiveDownlineForNotification(booking.assigned_downline_id, runner);
        if (dl && (await checkDlTelegram(dl, runner)).allowed) {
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
              variables: {
                eventDate,
                eventTime,
                participantCount: '1',
                joinUrl,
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
            }
          );
          if (dlFinalOutcome.claimed) {
            tallyOutcome(summary, dlFinalOutcome.finalStatus, 'crestline_reminder_final_dl');
          }
        }
      }
    }
  }

  // 5b. Reconcile any pending_schedule webinar registrations whose timestamp is now available
  if (deps.fetchWebinarOccurrenceMetadata || getWebinarGgToken()) {
    summary.pendingSchedulesResolved = await reconcilePendingWebinarSchedules({
      runner,
      fetchWebinarOccurrenceMetadata: deps.fetchWebinarOccurrenceMetadata,
      checkDownlineTelegramEligible: checkDlTelegram,
      getNowMs: deps.getNowMs,
      getEnv,
    });
  }

  // 6. Webinar.gg Registration Reminders (Next-day / Alternate-day / Event-day / Final 60-min Lead & DL)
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
  }>(
    `SELECT wr.id, wr.lead_id, wr.webinar_id, wr.webinar_start_utc, wr.webinar_url,
            wr.phone, wr.full_name, wr.created_at,
            wr.reminder_24h_sent, wr.reminder_1h_sent,
            l.assigned_downline_id
     FROM webinar_registrations wr
     LEFT JOIN leads l ON l.id = wr.lead_id
     WHERE wr.webinar_start_utc > NOW()
       AND COALESCE(wr.status, 'confirmed') = 'confirmed'
       AND wr.cancelled_at IS NULL
       AND COALESCE(l.booking_cancelled_at IS NULL, TRUE)
       AND COALESCE(l.whatsapp_opt_out, FALSE) = FALSE
       AND COALESCE(l.whatsapp_suppressed, FALSE) = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_opt_outs wo
         WHERE wo.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
           AND wo.is_opted_out = TRUE
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_consents wc_block
         WHERE wc_block.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
           AND (wc_block.suppressed = TRUE OR wc_block.opt_in_status = FALSE)
       )
       AND (
         l.whatsapp_opt_in = TRUE
         OR EXISTS (
           SELECT 1 FROM whatsapp_consents wc_allow
           WHERE wc_allow.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
             AND wc_allow.opt_in_status = TRUE
             AND wc_allow.suppressed = FALSE
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_message_logs wml
         WHERE wml.workflow IN ('session_reminder', 'crestline_reminder_booking', 'crestline_reminder_event_day', 'crestline_reminder_final_lead')
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
           AND wml.created_at >= NOW() - INTERVAL '6 hours'
           AND wml.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
       )
     ORDER BY wr.webinar_start_utc ASC
     LIMIT 200`
  );

  for (const booking of webinarRows.rows) {
    const eventStartMs = new Date(booking.webinar_start_utc).getTime();
    if (!Number.isFinite(eventStartMs) || eventStartMs <= nowMs) continue;

    const recipientCheck = normalizeWhatsAppRecipient(booking.phone);
    if (!recipientCheck.ok) continue;
    const phoneKey = recipientCheck.recipient.phoneKey;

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
        if (blocked) summary.blockedUnavailable += 1;
        continue;
      }

      const outcome = await enqueueAndDispatchWhatsAppJob(
        webMorningInput,
        {
          runner,
          sendWhatsAppNotification: deps.sendWhatsAppNotification,
          getNowMs: deps.getNowMs,
          getEnv,
        }
      );

      if (outcome.claimed) {
        tallyOutcome(summary, outcome.finalStatus, rem.workflow);
        if (outcome.finalStatus === 'accepted') {
          sentMorningPhonesToday.add(morningKey);
        }
      }
    }

    if (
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
        if (blocked) summary.blockedUnavailable += 1;
      } else {
        const leadFinalOutcome = await enqueueAndDispatchWhatsAppJob(
          webFinalLeadInput,
          {
            runner,
            sendWhatsAppNotification: deps.sendWhatsAppNotification,
            getNowMs: deps.getNowMs,
            getEnv,
          }
        );
        if (leadFinalOutcome.claimed) {
          tallyOutcome(summary, leadFinalOutcome.finalStatus, 'crestline_reminder_final_lead');
        }
      }

      if (booking.assigned_downline_id) {
        const dl = await loadActiveDownlineForNotification(booking.assigned_downline_id, runner);
        if (dl && (await checkDlTelegram(dl, runner)).allowed) {
          let count = await countConfirmedWebinarParticipantsForDownline(
            dl.id,
            webinarKeyId,
            runner
          );
          if (count < 1) count = 1;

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
            }
          );
          if (dlFinalOutcome.claimed) {
            tallyOutcome(summary, dlFinalOutcome.finalStatus, 'crestline_reminder_final_dl');
          }
        }
      }
    }
  }

  return summary;
}
