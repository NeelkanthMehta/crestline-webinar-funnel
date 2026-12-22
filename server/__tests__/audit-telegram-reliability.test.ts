import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import {
  checkWhatsAppConsentAndSuppression,
  type DownlineRecord,
  type QueryRunner,
  recordDownlineConsent,
} from '../db.ts';
import {
  DOWNLINE_TELEGRAM_WORKFLOWS,
  getDownlineTelegramRequiredFieldCount,
  getDownlineTelegramWorkflowConfig,
  isDownlineTelegramWorkflowId,
  validateDownlineTelegramVariables,
} from '../dlTelegramWorkflows.ts';
import {
  isLeadWhatsAppWorkflowId,
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
} from '../leadWhatsAppWorkflows.ts';
import {
  deriveWhatsAppDeliveryStages,
  executeClaimedOutboundJob,
  findDueRetryableOutboundJobs,
  reconcileOutboundWhatsAppJob,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import {
  cancelBookingRemindersForLead,
  handlePostBookingNotifications,
} from '../notificationScheduler.ts';
import { sendViaWaNotifier } from '../wanotifier.ts';

describe('Audit: strict module separation between Lead WhatsApp & DL Telegram registries', () => {
  it('keeps zero DL workflow definitions in leadWhatsAppWorkflows.ts and zero Lead workflows in dlTelegramWorkflows.ts', async () => {
    const leadSrc = await fs.readFile(path.resolve('server/leadWhatsAppWorkflows.ts'), 'utf8');
    const dlSrc = await fs.readFile(path.resolve('server/dlTelegramWorkflows.ts'), 'utf8');

    for (const dlWf of DOWNLINE_TELEGRAM_WORKFLOWS) {
      assert.equal(leadSrc.includes(dlWf), false, `leadWhatsAppWorkflows.ts must not contain ${dlWf}`);
      assert.equal(isLeadWhatsAppWorkflowId(dlWf), false);
      assert.equal(isDownlineTelegramWorkflowId(dlWf), true);
      assert.equal(getDownlineTelegramWorkflowConfig(dlWf).channel, 'telegram');
      assert.equal(getDownlineTelegramWorkflowConfig(dlWf).recipientRole, 'downline');
      assert.ok(getDownlineTelegramRequiredFieldCount(dlWf) > 0);
    }

    for (const leadWf of REQUIRED_LEAD_WHATSAPP_WORKFLOWS) {
      assert.equal(dlSrc.includes(leadWf), false, `dlTelegramWorkflows.ts must not contain ${leadWf}`);
      assert.equal(isDownlineTelegramWorkflowId(leadWf), false);
      assert.equal(isLeadWhatsAppWorkflowId(leadWf), true);
    }
  });

  it('validates DL Telegram workflow variables and blocks every DL workflow in WANotifier adapter', async () => {
    const missing = validateDownlineTelegramVariables('downline_lead_alert', {
      leadName: 'Aarav',
      age: '',
      location: 'Mumbai',
    });
    assert.deepEqual(missing, { ok: false, missingFields: ['age'] });

    const valid = validateDownlineTelegramVariables('downline_lead_alert', {
      leadName: 'Aarav',
      age: 28,
      location: 'Mumbai',
    });
    assert.deepEqual(valid, { ok: true });

    let fetchCalled = false;
    for (const dlWf of DOWNLINE_TELEGRAM_WORKFLOWS) {
      const res = await sendViaWaNotifier({
        workflow: dlWf as never,
        recipient: { phoneKey: '9876543210', digits: '919876543210', e164: '+919876543210' },
        recipientName: 'Partner',
        template: {
          workflow: dlWf as never,
          channel: 'whatsapp',
          messageKind: 'template',
          category: 'utility',
          recipientRole: 'lead',
          requiresExplicitConsent: true,
          requiresActiveServiceWindow: false,
          wanotifierWebhookUrlEnvVar: 'WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL',
          wanotifierWebhookUrl: 'https://app.wanotifier.com/webhooks/should-never-fire',
          wanotifierVarKeysEnvVar: 'WANOTIFIER_BOOKING_LEAD_VAR_KEYS',
          wanotifierDefaultVarKeys: null,
          wanotifierParamCountEnvVar: 'WANOTIFIER_BOOKING_LEAD_PARAM_COUNT',
          wanotifierConfiguredParamCount: null,
          wanotifierParamCountInvalid: false,
          defaultRecipientName: 'Partner',
          positionalParams: [],
          namedVariables: {},
        },
        timeoutMs: 1000,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called for DL workflows');
        },
        env: { WANOTIFIER_PAYLOAD_MODE: 'custom' },
      });
      assert.equal(res.accepted, false);
      assert.equal(res.errorCode, 'CHANNEL_MISMATCH');
      assert.equal(res.state, 'rejected_permanent');
    }
    assert.equal(fetchCalled, false);
  });
});

describe('Audit: unavailable Telegram notification reliability & blocked-state visibility', () => {
  it('marks unimplemented Telegram jobs blocked_provider_unavailable with 0 attempts and blocks confirm_sent', async () => {
    const jobs: WhatsAppOutboundJobRow[] = [
      {
        id: 1,
        job_key: 'downline_lead_alert:lead:10',
        channel: 'telegram',
        recipient_role: 'downline',
        workflow: 'downline_lead_alert',
        lead_id: 10,
        webinar_registration_id: null,
        downline_id: 3,
        phone_key: '',
        destination_phone: '',
        destination_ref: null,
        recipient_name: 'DL Leader',
        payload: { variables: { leadName: 'Riya', age: 29, location: 'Pune' } },
        status: 'processing',
        provider: null,
        provider_message_id: null,
        attempts: 1,
        max_attempts: 5,
        next_attempt_at: new Date().toISOString(),
        locked_at: new Date().toISOString(),
        last_http_status: null,
        last_error_code: null,
        last_error_message: null,
        accepted_at: null,
        reconciled_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ];

    const runner: QueryRunner = {
      async query(text, params = []) {
        if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
          const found = jobs.find((j) => j.id === Number(params[0]));
          return { rows: (found ? [found] : []) as never[], rowCount: found ? 1 : 0 };
        }
        if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = \$2/i.test(text)) {
          const job = jobs.find((j) => j.id === Number(params[0]));
          if (job) {
            job.status = String(params[1]) as WhatsAppOutboundJobRow['status'];
            job.provider = params[2] ? String(params[2]) : null;
            job.last_http_status = params[3] === null ? null : Number(params[3]);
            job.last_error_code = params[4] ? String(params[4]) : null;
            job.last_error_message = params[5] ? String(params[5]) : null;
            if (params[7] === true) {
              job.attempts = Math.max(0, job.attempts - 1);
            }
            job.locked_at = null;
          }
          return { rows: [], rowCount: job ? 1 : 0 };
        }
        if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'failed_retryable'/i.test(text)) {
          const job = jobs.find((j) => j.id === Number(params[0]));
          if (job) {
            job.status = 'failed_retryable';
            job.attempts = 0;
            job.last_error_code = null;
            job.last_error_message = null;
            job.locked_at = null;
          }
          return { rows: [], rowCount: job ? 1 : 0 };
        }
        throw new Error(`Unexpected SQL: ${text}`);
      },
    };

    let whatsappCalled = false;
    const outcome = await executeClaimedOutboundJob(jobs[0], {
      runner,
      sendWhatsAppNotification: async () => {
        whatsappCalled = true;
        throw new Error('WhatsApp must never be called for DL Telegram jobs');
      },
    });

    assert.equal(whatsappCalled, false);
    assert.equal(outcome.finalStatus, 'blocked_provider_unavailable');
    assert.equal(outcome.flagSynced, false);
    assert.equal(outcome.result.accepted, false);
    assert.equal(outcome.result.deliveryConfirmed, false);
    assert.equal(outcome.result.state, 'provider_unavailable');
    assert.equal(outcome.result.errorCode, 'TELEGRAM_NOT_CONFIGURED');
    assert.equal(jobs[0].status, 'blocked_provider_unavailable');
    assert.equal(jobs[0].attempts, 0);
    assert.equal(jobs[0].provider, 'telegram');

    const stages = deriveWhatsAppDeliveryStages({
      status: jobs[0].status,
      provider: jobs[0].provider,
      attempts: jobs[0].attempts,
      accepted_at: jobs[0].accepted_at,
      reconciled_at: jobs[0].reconciled_at,
    });
    assert.equal(stages.blockedUnavailable, true);
    assert.equal(stages.requestAttempted, false);
    assert.equal(stages.providerAccepted, null);
    assert.equal(stages.messageSent, null);
    assert.equal(stages.messageDelivered, null);
    assert.equal(stages.messageFailed, false);
    assert.equal(stages.reconciliationSource, 'telegram_bot_api');

    // confirm_sent must be refused on blocked_provider_unavailable jobs
    const confirmAttempt = await reconcileOutboundWhatsAppJob(1, 'confirm_sent', {}, runner);
    assert.equal(confirmAttempt.found, true);
    assert.equal(confirmAttempt.blocked, true);
    assert.equal(jobs[0].status, 'blocked_provider_unavailable');

    // requeue_retry must be refused while Telegram is NOT operational
    const prematureRequeue = await reconcileOutboundWhatsAppJob(1, 'requeue_retry', {}, runner);
    assert.equal(prematureRequeue.found, true);
    assert.equal(prematureRequeue.blocked, true);
    assert.equal(jobs[0].status, 'blocked_provider_unavailable');

    // requeue_retry resets attempts cleanly ONLY when telegramOperational is true
    const requeueAttempt = await reconcileOutboundWhatsAppJob(
      1,
      'requeue_retry',
      { telegramOperational: true },
      runner
    );
    assert.equal(requeueAttempt.found, true);
    assert.equal(requeueAttempt.status, 'failed_retryable');
    assert.equal(jobs[0].status, 'failed_retryable');
    assert.equal(jobs[0].attempts, 0);
    assert.equal(jobs[0].last_error_code, null);
  });

  it('guards all 3 DL workflows in cron: never re-claims blocked jobs and never counts them dead-lettered', async () => {
    const dl: DownlineRecord = {
      id: 7,
      slot_number: 1,
      sponsor_code: 'DL07',
      member_id: '910000000007',
      member_name: 'Vikram',
      whatsapp_phone: '9800000007',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: new Date().toISOString(),
    };
    const nowIso = '2026-12-19T10:00:00.000Z';
    const makeJob = (id: number, workflow: WhatsAppOutboundJobRow['workflow'], status: WhatsAppOutboundJobRow['status']): WhatsAppOutboundJobRow => ({
      id,
      job_key: `${workflow}:test:${id}`,
      channel: 'telegram',
      recipient_role: 'downline',
      workflow,
      lead_id: 42,
      webinar_registration_id: null,
      downline_id: dl.id,
      phone_key: '',
      destination_phone: '',
      destination_ref: null,
      recipient_name: dl.member_name,
      payload: { variables: {} },
      status,
      provider: 'telegram',
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: nowIso,
      locked_at: null,
      last_http_status: null,
      last_error_code: status === 'blocked_provider_unavailable' ? 'TELEGRAM_NOT_CONFIGURED' : null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const jobs: WhatsAppOutboundJobRow[] = [
      makeJob(1, 'downline_lead_alert', 'blocked_provider_unavailable'),
      makeJob(2, 'crestline_booking_confirmation_dl', 'failed_retryable'),
      makeJob(3, 'crestline_reminder_final_dl', 'failed_retryable'),
      makeJob(4, 'downline_lead_alert', 'pending'),
    ];
    let claimedCount = 0;

    const runner: QueryRunner = {
      async query(text, params = []) {
        if (/SELECT \*[\s\S]*FROM whatsapp_outbound_jobs[\s\S]*status IN \('pending', 'failed_retryable'\)/i.test(text)) {
          return {
            rows: jobs.filter((j) => j.status === 'pending' || j.status === 'failed_retryable') as never[],
            rowCount: jobs.filter((j) => j.status === 'pending' || j.status === 'failed_retryable').length,
          };
        }
        if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'processing'/i.test(text) && !/INTERVAL '5 minutes'/i.test(text)) {
          claimedCount += 1;
          return { rows: [], rowCount: 0 };
        }
        if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'blocked_provider_unavailable'/i.test(text)) {
          const job = jobs.find((j) => j.id === Number(params[0]));
          if (job && (job.status === 'pending' || job.status === 'failed_retryable' || job.status === 'processing')) {
            job.status = 'blocked_provider_unavailable';
            job.last_error_code = String(params[1]);
            job.last_error_message = String(params[2]);
            return { rows: [{ id: job.id }] as never[], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'cancelled'/i.test(text)) {
          const cancelledIds: Array<{ id: number }> = [];
          for (const j of jobs) {
            if (
              j.lead_id === Number(params[0]) &&
              j.workflow === 'crestline_reminder_final_dl' &&
              ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(j.status)
            ) {
              j.status = 'cancelled';
              cancelledIds.push({ id: j.id });
            }
          }
          return { rows: cancelledIds as never[], rowCount: cancelledIds.length };
        }
        if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE LIMIT 1/i.test(text)) {
          return { rows: [dl] as never[], rowCount: 1 };
        }
        if (/SELECT booking_status, booking_cancelled_at/i.test(text)) {
          return {
            rows: [
              {
                booking_status: 'booked',
                booking_cancelled_at: null,
                appointment_start_at: '2026-12-22T13:30:00.000Z',
                whatsapp_opt_in: false,
                whatsapp_opt_out: false,
                whatsapp_suppressed: false,
              },
            ] as never[],
            rowCount: 1,
          };
        }
        if (/SELECT id, payload[\s\S]*FROM whatsapp_outbound_jobs/i.test(text) || /UPDATE whatsapp_outbound_jobs/i.test(text) || /FROM leads/i.test(text) || /FROM webinar_registrations/i.test(text)) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`Unexpected SQL in cron blocked-job test: ${text}`);
      },
    };

    // Already-blocked job is excluded from findDueRetryableOutboundJobs
    const due = await findDueRetryableOutboundJobs(50, runner);
    assert.deepEqual(due.map((j) => j.id), [2, 3, 4]);

    // Running cron moves all 3 due DL jobs to blocked_provider_unavailable WITHOUT claiming them
    const summary = await runWhatsAppCronCycle({
      runner,
      getNowMs: () => Date.parse(nowIso),
    });
    assert.equal(claimedCount, 0);
    assert.equal(summary.blockedUnavailable, 3);
    assert.equal(summary.deadLettered, 0);
    assert.equal(summary.suppressed, 0);
    assert.equal(summary.reminders, 0);
    assert.ok(jobs.every((j) => j.status === 'blocked_provider_unavailable' && j.attempts === 0));

    // confirm_sent is also refused on a job with TELEGRAM_NOT_CONFIGURED last_error_code even if status were tampered
    const tampered: WhatsAppOutboundJobRow = {
      ...jobs[0],
      id: 99,
      status: 'uncertain_timeout',
      last_error_code: 'TELEGRAM_NOT_CONFIGURED',
    };
    const tamperedRunner: QueryRunner = {
      async query(text) {
        if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1/i.test(text)) {
          return { rows: [tampered] as never[], rowCount: 1 };
        }
        throw new Error(`confirm_sent must not mutate tampered unavailable job: ${text}`);
      },
    };
    const refusedTampered = await reconcileOutboundWhatsAppJob(99, 'confirm_sent', {}, tamperedRunner);
    assert.equal(refusedTampered.blocked, true);

    // Booking cancellation clears blocked_provider_unavailable DL reminder so stale reminders are never requeued later
    const cancelledCount = await cancelBookingRemindersForLead(42, 'booking_cancelled', { runner });
    assert.equal(cancelledCount, 1);
    assert.equal(jobs[2].status, 'cancelled');
  });

  it('persists blocked_provider_unavailable rows on booking when Telegram is unconfigured (no silent discard)', async () => {
    const blockedJobs: Array<{ jobKey: string; workflow: string; status: string; errorCode: string }> = [];
    const dl: DownlineRecord = {
      id: 7,
      slot_number: 1,
      sponsor_code: 'DL07',
      member_id: '910000000007',
      member_name: 'Vikram',
      whatsapp_phone: '9800000007',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: new Date().toISOString(),
    };
    const runner: QueryRunner = {
      async query(text, params = []) {
        if (/UPDATE whatsapp_outbound_jobs/i.test(text) || /UPDATE leads/i.test(text)) {
          return { rows: [], rowCount: 0 };
        }
        if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE LIMIT 1/i.test(text)) {
          return { rows: [dl] as never[], rowCount: 1 };
        }
        if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'blocked_provider_unavailable'/i.test(text)) {
          blockedJobs.push({
            jobKey: String(params[0]),
            workflow: String(params[1]),
            status: 'blocked_provider_unavailable',
            errorCode: String(params[11]),
          });
          return { rows: [{ id: blockedJobs.length }] as never[], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${text}`);
      },
    };

    const res = await handlePostBookingNotifications(
      {
        bookingType: 'cal_id',
        lead: {
          id: 42,
          name: 'Meera Lead',
          phone: '9811112222',
          whatsapp_opt_in: false,
        },
        downlineId: dl.id,
        eventName: '1-on-1 Call',
        eventStartUtc: '2026-12-22T13:30:00.000Z',
        leadJoinUrl: 'https://cal.id/meera',
        bookingRef: 'CAL-42',
        bookingKeySuffix: 'cal:42',
      },
      {
        runner,
        getNowMs: () => Date.parse('2026-12-19T10:00:00.000Z'),
      }
    );

    assert.equal(res.dlConfirmed, false);
    assert.equal(res.remindersScheduled, 0);
    assert.deepEqual(
      blockedJobs.map((j) => [j.workflow, j.status, j.errorCode]),
      [
        ['crestline_booking_confirmation_dl', 'blocked_provider_unavailable', 'TELEGRAM_NOT_CONFIGURED'],
        ['crestline_reminder_final_dl', 'blocked_provider_unavailable', 'TELEGRAM_NOT_CONFIGURED'],
      ]
    );
  });
});

describe('Audit: consent isolation edge cases', () => {
  it('returns null/unsuppressed for missing downline ID in recordDownlineConsent and skips WA tables for downline role', async () => {
    const queries: string[] = [];
    const runner: QueryRunner = {
      async query(text) {
        queries.push(text);
        if (/UPDATE downlines/i.test(text)) return { rows: [], rowCount: 0 };
        if (/FROM downlines WHERE id = \$1 LIMIT 1/i.test(text)) return { rows: [], rowCount: 0 };
        throw new Error(`Unexpected query: ${text}`);
      },
    };

    const missing = await recordDownlineConsent(
      { downlineId: 99999, rawPhone: '9899999999', optInRequested: true },
      runner
    );
    assert.deepEqual(missing, { effectiveOptIn: null, effectiveOptInAt: null, suppressed: false });
    assert.ok(queries.every((q) => !/whatsapp_consents|whatsapp_opt_outs|leads/i.test(q)));

    queries.length = 0;
    const dlCheck = await checkWhatsAppConsentAndSuppression('9899999999', true, runner, 'downline');
    assert.equal(dlCheck.allowed, false);
    assert.equal(dlCheck.reasonCode, 'MISSING_WHATSAPP_CONSENT');
    assert.equal(queries.length, 0, 'downline role check must not read Lead WhatsApp consent/opt-out tables');
  });
});
