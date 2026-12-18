import { getPool, type QueryRunner } from './db.ts';
import { sendWhatsAppNotification } from './whatsapp.ts';
import {
  claimExistingDueJob,
  enqueueAndDispatchWhatsAppJob,
  executeClaimedOutboundJob,
  findDueRetryableOutboundJobs,
  type OutboundJobStatus,
  reconcileAcceptedJobFlags,
  recoverStaleProcessingJobs,
} from './whatsappJobs.ts';

export interface CronCycleSummary {
  nudges: number;
  reminders: number;
  retriesRecovered: number;
  deadLettered: number;
  uncertainTimeouts: number;
  suppressed: number;
  staleRecoveredToUncertain: number;
  acceptedFlagsSynced: number;
}

export interface WhatsAppCronDeps {
  runner?: QueryRunner;
  sendWhatsAppNotification?: typeof sendWhatsAppNotification;
  getNowMs?: () => number;
  getCalIdUrl?: () => string;
  getWebinarUrl?: () => string;
  formatReminderTime?: (start: Date | string) => string;
}

function defaultFormatReminderTime(start: Date | string): string {
  const date = start instanceof Date ? start : new Date(start);
  if (Number.isNaN(date.getTime())) return String(start);
  return `${date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })} IST`;
}

function tallyOutcome(
  summary: CronCycleSummary,
  finalStatus: OutboundJobStatus | undefined,
  workflow: string,
  isRetry = false
): void {
  if (finalStatus === 'accepted') {
    if (isRetry) summary.retriesRecovered += 1;
    if (workflow === 'video_dropoff_nudge') summary.nudges += 1;
    if (workflow === 'session_reminder') summary.reminders += 1;
  } else if (finalStatus === 'dead_letter') {
    summary.deadLettered += 1;
  } else if (finalStatus === 'uncertain_timeout') {
    summary.uncertainTimeouts += 1;
  } else if (finalStatus === 'suppressed') {
    summary.suppressed += 1;
  }
}

export async function runWhatsAppCronCycle(
  deps: WhatsAppCronDeps = {}
): Promise<CronCycleSummary> {
  const runner = deps.runner ?? getPool();
  const nowMs = deps.getNowMs ? deps.getNowMs() : Date.now();
  const fmtTime = deps.formatReminderTime ?? defaultFormatReminderTime;
  const calIdFallback = deps.getCalIdUrl ? deps.getCalIdUrl() : 'https://cal.id/rajivmehta/bizopp-meeting';
  const webinarFallback = deps.getWebinarUrl
    ? deps.getWebinarUrl()
    : 'https://webinar.gg/embed/cmxehyzgn00svs60yw3xnlrto';

  const summary: CronCycleSummary = {
    nudges: 0,
    reminders: 0,
    retriesRecovered: 0,
    deadLettered: 0,
    uncertainTimeouts: 0,
    suppressed: 0,
    staleRecoveredToUncertain: 0,
    acceptedFlagsSynced: 0,
  };

  // 1. Recover interrupted mid-flight processing jobs safely without blind resend
  summary.staleRecoveredToUncertain = await recoverStaleProcessingJobs(runner);

  // 2. Sync legacy flags on any already-accepted jobs (crash recovery)
  summary.acceptedFlagsSynced = await reconcileAcceptedJobFlags(runner);

  // 3. Process due retryable/pending outbox jobs cleanly under active WHATSAPP_PROVIDER
  const dueJobs = await findDueRetryableOutboundJobs(100, runner);
  for (const candidate of dueJobs) {
    const claimed = await claimExistingDueJob(candidate.id, runner);
    if (!claimed) continue;
    const outcome = await executeClaimedOutboundJob(claimed, {
      runner,
      sendWhatsAppNotification: deps.sendWhatsAppNotification,
      getNowMs: deps.getNowMs,
    });
    tallyOutcome(summary, outcome.finalStatus, claimed.workflow, true);
  }

  // 4. 30-minute Video Drop-off Nudges (PostgreSQL-owned schedule)
  const nudgeRows = await runner.query<{
    id: number;
    name: string;
    phone: string;
  }>(
    `SELECT id, name, phone
     FROM leads
     WHERE booking_status = 'lead'
       AND created_at::timestamptz <= NOW() - INTERVAL '30 minutes'
       AND dropoff_nudge_sent = FALSE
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
         SELECT 1 FROM whatsapp_outbound_jobs j
         WHERE j.job_key = 'video_dropoff_nudge:lead:' || leads.id
           AND j.status IN ('accepted', 'processing', 'uncertain_timeout', 'suppressed', 'dead_letter')
       )
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_message_logs wml
         WHERE wml.lead_id = leads.id
           AND wml.workflow = 'video_dropoff_nudge'
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
       )
     ORDER BY created_at ASC
     LIMIT 200`
  );

  for (const lead of nudgeRows.rows) {
    const outcome = await enqueueAndDispatchWhatsAppJob(
      {
        jobKey: `video_dropoff_nudge:lead:${lead.id}`,
        workflow: 'video_dropoff_nudge',
        destinationPhone: lead.phone,
        recipientName: lead.name,
        leadId: lead.id,
        variables: { leadName: lead.name },
        flagSync: { table: 'leads', id: lead.id, column: 'dropoff_nudge_sent' },
      },
      {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        getNowMs: deps.getNowMs,
      }
    );
    if (outcome.claimed) {
      tallyOutcome(summary, outcome.finalStatus, 'video_dropoff_nudge');
    }
  }

  // 5. 24h & 1h Cal ID 1-on-1 Appointment Reminders (PostgreSQL-owned schedule)
  const appointmentRows = await runner.query<{
    id: number;
    name: string;
    phone: string;
    appointment_start_at: Date | string;
    appointment_join_url: string | null;
    reminder_24h_sent: boolean;
    reminder_1h_sent: boolean;
  }>(
    `SELECT id, name, phone, appointment_start_at, appointment_join_url,
            reminder_24h_sent, reminder_1h_sent
     FROM leads
     WHERE booking_status = 'booked'
       AND appointment_start_at > NOW()
       AND (reminder_24h_sent = FALSE OR reminder_1h_sent = FALSE)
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
           AND wml.workflow = 'session_reminder'
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
           AND wml.created_at >= NOW() - INTERVAL '6 hours'
       )
     ORDER BY appointment_start_at ASC
     LIMIT 200`
  );

  const oneHourMs = 60 * 60 * 1000;
  const twentyFourHoursMs = 24 * oneHourMs;

  for (const booking of appointmentRows.rows) {
    const remainingMs = new Date(booking.appointment_start_at).getTime() - nowMs;
    if (remainingMs <= 0) continue;

    const windowTag: '1h' | '24h' | null =
      remainingMs <= oneHourMs && !booking.reminder_1h_sent
        ? '1h'
        : remainingMs <= twentyFourHoursMs && !booking.reminder_24h_sent
          ? '24h'
          : null;
    if (!windowTag) continue;

    const column = windowTag === '1h' ? 'reminder_1h_sent' : 'reminder_24h_sent';
    const outcome = await enqueueAndDispatchWhatsAppJob(
      {
        jobKey: `session_reminder:lead:${booking.id}:${windowTag}`,
        workflow: 'session_reminder',
        destinationPhone: booking.phone,
        recipientName: booking.name,
        leadId: booking.id,
        variables: {
          recipientName: booking.name,
          sessionTimeLabel: fmtTime(booking.appointment_start_at),
          joinUrl: booking.appointment_join_url || calIdFallback,
        },
        flagSync: { table: 'leads', id: booking.id, column },
      },
      {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        getNowMs: deps.getNowMs,
      }
    );
    if (outcome.claimed) {
      tallyOutcome(summary, outcome.finalStatus, 'session_reminder');
    }
  }

  // 6. 24h & 1h Webinar Registration Reminders (PostgreSQL-owned schedule)
  const webinarRows = await runner.query<{
    id: number;
    lead_id: number | null;
    webinar_start_utc: Date | string;
    webinar_url: string;
    phone: string;
    full_name: string;
    reminder_24h_sent: boolean;
    reminder_1h_sent: boolean;
  }>(
    `SELECT wr.id, wr.lead_id, wr.webinar_start_utc, wr.webinar_url, wr.phone, wr.full_name,
            wr.reminder_24h_sent, wr.reminder_1h_sent
     FROM webinar_registrations wr
     LEFT JOIN leads l ON l.id = wr.lead_id
     WHERE wr.webinar_start_utc > NOW()
       AND (COALESCE(wr.reminder_24h_sent, FALSE) = FALSE
         OR COALESCE(wr.reminder_1h_sent, FALSE) = FALSE)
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
         WHERE wml.workflow = 'session_reminder'
           AND wml.status = 'uncertain_timeout'
           AND wml.reconciled_at IS NULL
           AND wml.created_at >= NOW() - INTERVAL '6 hours'
           AND wml.phone_key = right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10)
       )
     ORDER BY wr.webinar_start_utc ASC
     LIMIT 200`
  );

  for (const booking of webinarRows.rows) {
    const remainingMs = new Date(booking.webinar_start_utc).getTime() - nowMs;
    if (remainingMs <= 0) continue;

    const windowTag: '1h' | '24h' | null =
      remainingMs <= oneHourMs && !booking.reminder_1h_sent
        ? '1h'
        : remainingMs <= twentyFourHoursMs && !booking.reminder_24h_sent
          ? '24h'
          : null;
    if (!windowTag) continue;

    const column = windowTag === '1h' ? 'reminder_1h_sent' : 'reminder_24h_sent';
    const outcome = await enqueueAndDispatchWhatsAppJob(
      {
        jobKey: `session_reminder:webinar:${booking.id}:${windowTag}`,
        workflow: 'session_reminder',
        destinationPhone: booking.phone,
        recipientName: booking.full_name,
        leadId: booking.lead_id,
        webinarRegistrationId: booking.id,
        variables: {
          recipientName: booking.full_name,
          sessionTimeLabel: fmtTime(booking.webinar_start_utc),
          joinUrl: booking.webinar_url || webinarFallback,
        },
        flagSync: { table: 'webinar_registrations', id: booking.id, column },
      },
      {
        runner,
        sendWhatsAppNotification: deps.sendWhatsAppNotification,
        getNowMs: deps.getNowMs,
      }
    );
    if (outcome.claimed) {
      tallyOutcome(summary, outcome.finalStatus, 'session_reminder');
    }
  }

  return summary;
}
