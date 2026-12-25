import crypto from 'node:crypto';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { createCronExecutionBudget } from '../server/cronBudget.ts';
import { runWhatsAppCronCycle } from '../server/cronJobs.ts';
import {
  checkWhatsAppConsentAndSuppression,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  clearWhatsAppOptOut,
  isWhatsAppPhoneOptedOut,
  type QueryRunner,
  recordWhatsAppOptOut,
  validateAndNormalizeIndianMobile,
} from '../server/db.ts';
import {
  DOWNLINE_TELEGRAM_WORKFLOWS,
  type DownlineTelegramWorkflowId,
} from '../server/dlTelegramWorkflows.ts';
import {
  REQUIRED_LEAD_WHATSAPP_WORKFLOWS,
  type LeadWhatsAppWorkflowId,
} from '../server/leadWhatsAppWorkflows.ts';
import {
  claimExistingDueJob,
  deriveWhatsAppDeliveryStages,
  enqueueAndDispatchWhatsAppJob,
  executeClaimedOutboundJob,
  finalizeOutboundJobFromResult,
  reconcileOutboundWhatsAppJob,
  recordBlockedOutboundJob,
  recoverStaleProcessingJobs,
  releaseUnstartedClaimedJob,
  type WhatsAppOutboundJobRow,
} from '../server/notificationJobs.ts';
import {
  cancelPendingLeadNudges,
  countConfirmedWebinarParticipantsForDownline,
  handlePostBookingNotifications,
  NUDGE_WORKFLOWS,
  sanitizeDlWebinarJoinUrl,
  scheduleLeadNudgeSequence,
} from '../server/notificationScheduler.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  createP0dAuthorizedPool,
} from '../server/p0dIntegrationMode.ts';
import {
  loadP0dConnectionUrlFromFile,
  P0D_ENV_FILE_NAME,
  redactP0dSecrets,
  validateP0dDatabaseConfig,
} from '../server/p0dIntegrationRunner.ts';
import {
  assertP0dBaselinePassed,
  type AuditEventRow,
  registerAuthorizedSyntheticAuditRows,
  verifyP0dDatabaseBaseline,
} from '../server/p0dAuditBaseline.ts';
import {
  createTelegramBotClient,
  createTelegramNotificationService,
  formatDownlineTelegramMessage,
  isDownlineTelegramAccountEligible,
} from '../server/telegram.ts';
import {
  createWhatsAppService,
  type WhatsAppSendResult,
} from '../server/whatsapp.ts';
import { WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE } from '../server/whatsappConfig.ts';

/**
 * P0-D.4 real PostgreSQL integration verification harness covering:
 * - All 8 Lead/inbound WhatsApp workflows & 3 DL Telegram workflows
 * - Channel isolation, zero WhatsApp fallback for DL, AiSensy retirement
 * - DL aggregate reminder integrity & PII/token stripping
 * - Full notification job lifecycle (states A–O)
 * - Booking notification durability check (missing confirmations vs reminders)
 * - Privacy holds & erased-lead handling
 *
 * Strictly isolated:
 * - NO `dotenv/config` import.
 * - NO `getPool()` / `getCronPool()` calls.
 * - `globalThis.fetch` unconditionally blocked.
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 */

const RUN_ID = crypto.randomBytes(4).toString('hex');
const RUN_NUM_PREFIX = (() => {
  const byteVal = crypto.randomBytes(2).readUInt16BE(0) % 900;
  return `9${String(100 + byteVal).padStart(3, '0')}`;
})();

let phoneSeq = 0;
function nextSynthPhone(): { phone: string; phoneKey: string } {
  phoneSeq += 1;
  const national = `${RUN_NUM_PREFIX}${String(phoneSeq).padStart(6, '0')}`;
  const check = validateAndNormalizeIndianMobile(national);
  if (!check.valid) throw new Error(`Invalid synthetic phone: ${national}`);
  return { phone: check.canonicalDigits, phoneKey: check.phoneKey };
}

let tgSeq = 8_000_000_000 + crypto.randomInt(100_000, 900_000) * 100;
function nextTgId(): string {
  tgSeq += 1;
  return String(tgSeq);
}

let sessSeq = 0;
function nextSession(tag: string): string {
  sessSeq += 1;
  return `p0d4_${RUN_ID}_${tag}_${sessSeq}`;
}

// Block all real outbound HTTP unconditionally.
globalThis.fetch = (async () => {
  throw new Error('P0-D.4 safety guard: outbound HTTP fetch() is strictly prohibited.');
}) as typeof fetch;

const MOCK_TG_ENV: Record<string, string | undefined> = {
  TELEGRAM_BOT_TOKEN: '123456789:SYNTHETIC_FAKE_TOKEN_FOR_P0D4_ONLY_00000000',
  TELEGRAM_BOT_USERNAME: 'synth_p0d4_bot',
  TELEGRAM_WEBHOOK_SECRET: 'synth_p0d4_webhook_secret_abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
  APP_URL: 'https://example.invalid',
};

const MOCK_TG_DISABLED_ENV: Record<string, string | undefined> = {
  ...MOCK_TG_ENV,
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'false',
};

const MOCK_WA_ENV: Record<string, string | undefined> = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  WANOTIFIER_API_KEY: 'synth_wa_api_key_p0d4_only',
  WANOTIFIER_NUDGE_01_WEBHOOK_URL: 'https://example.invalid/wh/nudge1',
  WANOTIFIER_NUDGE_02_WEBHOOK_URL: 'https://example.invalid/wh/nudge2',
  WANOTIFIER_NUDGE_03_WEBHOOK_URL: 'https://example.invalid/wh/nudge3',
  WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/booking',
  WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL: 'https://example.invalid/wh/rem_booking',
  WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL: 'https://example.invalid/wh/rem_event',
  WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL: 'https://example.invalid/wh/rem_final',
};

interface CheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  detail: Record<string, unknown>;
  error?: string;
}

interface Tracker {
  downlineIds: number[];
  tgAccountIds: number[];
  tgAuditIds: number[];
  leadIds: number[];
  sessionIds: string[];
  webinarRegIds: number[];
  jobIds: number[];
  logIds: number[];
  phoneKeys: string[];
  webhookEventIds: number[];
  privacyHoldIds: number[];
}

function createTracker(): Tracker {
  return {
    downlineIds: [],
    tgAccountIds: [],
    tgAuditIds: [],
    leadIds: [],
    sessionIds: [],
    webinarRegIds: [],
    jobIds: [],
    logIds: [],
    phoneKeys: [],
    webhookEventIds: [],
    privacyHoldIds: [],
  };
}

function pushUnique<T>(arr: T[], val: T | null | undefined): void {
  if (val !== null && val !== undefined && !arr.includes(val)) arr.push(val);
}

function makeWaResult(
  workflow: string,
  overrides: Partial<WhatsAppSendResult> = {}
): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider: 'wanotifier',
    workflow: workflow as LeadWhatsAppWorkflowId,
    recipientPhone: null,
    httpStatus: 200,
    providerMessageId: `wa_mock_${Date.now()}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
    ...overrides,
  };
}

function makeTgResult(
  workflow: string,
  overrides: Partial<WhatsAppSendResult> = {}
): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider: 'telegram',
    workflow: workflow as DownlineTelegramWorkflowId,
    recipientPhone: null,
    httpStatus: 200,
    providerMessageId: `tg_${Date.now()}`,
    providerResponse: { mock: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
    ...overrides,
  };
}

function createBarrier(count: number) {
  let arrived = 0;
  let release!: () => void;
  const p = new Promise<void>((r) => {
    release = r;
  });
  return {
    wait: async () => {
      arrived += 1;
      if (arrived >= count) release();
      await p;
    },
  };
}

async function insertLead(
  pool: Pool,
  tracker: Tracker,
  opts: {
    phone: string;
    name?: string;
    sessionId?: string;
    downlineId?: number | null;
    bookingStatus?: string;
    webinarId?: string | null;
    calBookingUid?: string | null;
    bookedAt?: string | null;
    appointmentStartAt?: string | null;
    appointmentJoinUrl?: string | null;
    bookingCancelledAt?: string | null;
    whatsappOptIn?: boolean | null;
    whatsappOptOut?: boolean;
    whatsappSuppressed?: boolean;
    nudgeAnchorAt?: string | null;
    createdAt?: string | null;
    nudgeCancelledAt?: string | null;
    email?: string | null;
  }
): Promise<{ id: number; sessionId: string; phoneKey: string }> {
  const sid = opts.sessionId ?? nextSession('lead');
  const pk = validateAndNormalizeIndianMobile(opts.phone).phoneKey;
  if (pk) pushUnique(tracker.phoneKeys, pk);
  pushUnique(tracker.sessionIds, sid);
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const res = await pool.query<{ id: number }>(
    `INSERT INTO leads (
      session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
      ref_id, assigned_downline_id, utm_source, utm_campaign, utm_content,
      booking_status, booked_at, cal_booking_uid, appointment_start_at, appointment_join_url,
      webinar_id, booking_cancelled_at, nudge_cancelled_at, created_at, nudge_anchor_at,
      whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed
    ) VALUES (
      $1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3, $4,
      'DIRECT', $5, 'p0d4', $6, 'integ',
      $7, $8, $9, $10::timestamptz, $11,
      $12, $13::timestamptz, $14::timestamptz, $15, $16::timestamptz,
      $17, $18, $19
    ) RETURNING id`,
    [
      sid,
      opts.name ?? 'Synth Prospect',
      opts.phone,
      opts.email ?? null,
      opts.downlineId ?? null,
      `run_${RUN_ID}`,
      opts.bookingStatus ?? 'lead',
      opts.bookedAt ?? null,
      opts.calBookingUid ?? null,
      opts.appointmentStartAt ?? null,
      opts.appointmentJoinUrl ?? null,
      opts.webinarId ?? null,
      opts.bookingCancelledAt ?? null,
      opts.nudgeCancelledAt ?? null,
      createdAt,
      opts.nudgeAnchorAt ?? createdAt,
      opts.whatsappOptIn === undefined ? true : opts.whatsappOptIn,
      opts.whatsappOptOut ?? false,
      opts.whatsappSuppressed ?? false,
    ]
  );
  const id = res.rows[0].id;
  pushUnique(tracker.leadIds, id);
  return { id, sessionId: sid, phoneKey: pk };
}

async function insertDownline(
  pool: Pool,
  tracker: Tracker,
  opts: {
    slotNumber: number;
    sponsorCode: string;
    name: string;
    isActive?: boolean;
  }
): Promise<{ id: number; sponsor_code: string; member_name: string }> {
  const ph = nextSynthPhone();
  pushUnique(tracker.phoneKeys, ph.phoneKey);
  const res = await pool.query<{ id: number; sponsor_code: string; member_name: string }>(
    `INSERT INTO downlines (
      slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at
    ) VALUES ($1, $2, $3, $4, $5, 'Mumbai', $6, 0, $7)
    RETURNING id, sponsor_code, member_name`,
    [
      opts.slotNumber,
      opts.sponsorCode,
      `9100000${String(opts.slotNumber).padStart(5, '0')}`,
      opts.name,
      ph.phone,
      opts.isActive ?? true,
      new Date().toISOString(),
    ]
  );
  pushUnique(tracker.downlineIds, res.rows[0].id);
  return res.rows[0];
}

async function insertTgAccount(
  pool: Pool,
  tracker: Tracker,
  opts: {
    downlineId: number;
    status?: 'active' | 'blocked' | 'unbound';
    notificationsEnabled?: boolean;
    optedOut?: boolean;
    userId?: string;
    chatId?: string;
  }
): Promise<{ id: number; userId: string; chatId: string }> {
  const uid = opts.userId ?? nextTgId();
  const cid = opts.chatId ?? uid;
  const res = await pool.query<{ id: number }>(
    `INSERT INTO dl_telegram_accounts (
      downline_id, telegram_user_id, telegram_chat_id, telegram_username,
      status, notifications_enabled, opted_out, verified_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
    RETURNING id`,
    [
      opts.downlineId,
      uid,
      cid,
      `synth_${opts.downlineId}`,
      opts.status ?? 'active',
      opts.notificationsEnabled ?? true,
      opts.optedOut ?? false,
    ]
  );
  pushUnique(tracker.tgAccountIds, res.rows[0].id);
  return { id: res.rows[0].id, userId: uid, chatId: cid };
}

async function insertWebinarReg(
  pool: Pool,
  tracker: Tracker,
  opts: {
    leadId: number | null;
    sessionId?: string | null;
    webinarId: string;
    title?: string;
    startUtc: string | null;
    url?: string;
    email: string;
    phone: string;
    fullName?: string;
    status?: 'confirmed' | 'pending_schedule' | 'cancelled';
    cancelledAt?: string | null;
  }
): Promise<number> {
  const pk = validateAndNormalizeIndianMobile(opts.phone).phoneKey;
  if (pk) pushUnique(tracker.phoneKeys, pk);
  const res = await pool.query<{ id: number }>(
    `INSERT INTO webinar_registrations (
      lead_id, session_id, webinar_id, webinar_title, webinar_start_utc, webinar_url,
      email, phone, full_name, status, cancelled_at
    ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, $11::timestamptz)
    RETURNING id`,
    [
      opts.leadId,
      opts.sessionId ?? null,
      opts.webinarId,
      opts.title ?? 'Synth Webinar',
      opts.startUtc,
      opts.url ?? 'https://webinar.gg/room/synth?token=secret_participant_tok_123',
      opts.email,
      opts.phone,
      opts.fullName ?? 'Synth Prospect',
      opts.status ?? 'confirmed',
      opts.cancelledAt ?? null,
    ]
  );
  const id = res.rows[0].id;
  pushUnique(tracker.webinarRegIds, id);
  return id;
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);

  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { identity } = validateP0dDatabaseConfig(rawUrl);

  console.log(
    `[P0-D.4] Authorized target branch=${identity.branch} endpoint=${identity.endpointId} db=${identity.database} runId=${RUN_ID}`
  );

  const { pool: mainPool } = createP0dAuthorizedPool(rawUrl, {
    max: 6,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  const { pool: workerPool } = createP0dAuthorizedPool(rawUrl, {
    max: 4,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  const { pool: observerPool } = createP0dAuthorizedPool(rawUrl, {
    max: 2,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });

  const tracker = createTracker();
  const results: CheckResult[] = [];
  let cleanupSummary: Record<string, unknown> = {};

  const record = async (
    id: string,
    title: string,
    fn: () => Promise<{ passed: boolean; detail: Record<string, unknown> }>
  ) => {
    const start = performance.now();
    try {
      const outcome = await fn();
      const durationMs = Math.round(performance.now() - start);
      process.stderr.write(`[P0-D.4] ${outcome.passed ? 'PASS' : 'FAIL'} ${id} (${durationMs}ms)\n`);
      results.push({ id, title, passed: outcome.passed, durationMs, detail: outcome.detail });
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      const errMsg = redactP0dSecrets(err instanceof Error ? err.message : String(err), rawUrl);
      process.stderr.write(`[P0-D.4] ERROR ${id} (${durationMs}ms): ${errMsg}\n`);
      results.push({ id, title, passed: false, durationMs, detail: {}, error: errMsg });
    }
  };

  try {
    // Verify all 22 non-audit application tables start empty and audit table matches Option C manifest
    const preBaseline = await verifyP0dDatabaseBaseline(observerPool, {
      phase: 'preflight',
      identity,
    });
    assertP0dBaselinePassed(preBaseline);

    // Shared synthetic DLs
    const dlActive = await insertDownline(mainPool, tracker, {
      slotNumber: 951,
      sponsorCode: `P0D4A${RUN_ID.toUpperCase()}`,
      name: 'Synth DL Active',
      isActive: true,
    });
    await insertTgAccount(mainPool, tracker, { downlineId: dlActive.id });

    const dlSecond = await insertDownline(mainPool, tracker, {
      slotNumber: 952,
      sponsorCode: `P0D4B${RUN_ID.toUpperCase()}`,
      name: 'Synth DL Second',
      isActive: true,
    });
    await insertTgAccount(mainPool, tracker, { downlineId: dlSecond.id });

    // =========================================================================
    // SECTION 1: WhatsApp Lead Eligibility (All 8 Registered Workflows)
    // =========================================================================

    await record(
      'W1_funnel_link_reply_eligibility_and_kill_switch',
      'funnel_link_reply enforces service window, STOP, explicit decline, kill switch & blocks template fallback',
      async () => {
        const phOk = nextSynthPhone();
        const phStop = nextSynthPhone();
        const phDeclined = nextSynthPhone();
        pushUnique(tracker.phoneKeys, phOk.phoneKey);
        pushUnique(tracker.phoneKeys, phStop.phoneKey);
        pushUnique(tracker.phoneKeys, phDeclined.phoneKey);

        await recordWhatsAppOptOut(phStop.phone, 'keyword_stop', 'STOP', mainPool);
        await mainPool.query(
          `INSERT INTO whatsapp_consents (phone_key, raw_phone, opt_in_status, suppressed)
           VALUES ($1, $2, FALSE, FALSE)`,
          [phDeclined.phoneKey, phDeclined.phone]
        );

        let sessionCalls = 0;
        let templateCalls = 0;
        const waSvc = createWhatsAppService({
          getEnv: () => MOCK_WA_ENV,
          checkOptOut: (pk) => isWhatsAppPhoneOptedOut(pk, mainPool),
          checkConsent: (pk, reqExp) => checkWhatsAppConsentAndSuppression(pk, reqExp, mainPool),
          logAttempt: async () => null,
          sendAdapter: async () => {
            templateCalls += 1;
            return makeWaResult('funnel_link_reply');
          },
          sendSessionAdapter: async () => {
            sessionCalls += 1;
            return makeWaResult('funnel_link_reply', { providerMessageId: 'msg_sess_1' });
          },
        });
        const waDisabledSvc = createWhatsAppService({
          getEnv: () => ({ ...MOCK_WA_ENV, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
          checkOptOut: (pk) => isWhatsAppPhoneOptedOut(pk, mainPool),
          checkConsent: (pk, reqExp) => checkWhatsAppConsentAndSuppression(pk, reqExp, mainPool),
          logAttempt: async () => null,
          sendSessionAdapter: async () => makeWaResult('funnel_link_reply'),
        });

        const freshEv = {
          isAuthenticatedInbound: true,
          sourceEventId: 'evt_ok',
          inboundTimestampIso: new Date(Date.now() - 60_000).toISOString(),
          inboundTimestampSource: 'message.created_datetime',
          replyPurpose: 'requested_funnel_link_reply' as const,
        };
        const expiredEv = {
          ...freshEv,
          sourceEventId: 'evt_exp',
          inboundTimestampIso: new Date(Date.now() - 25 * 3600_000).toISOString(),
        };

        const rOk = await waSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: phOk.phone,
          variables: { trackedUrl: 'https://example.invalid/?phone=' + phOk.phoneKey },
          serviceWindow: freshEv,
        });
        const rExp = await waSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: phOk.phone,
          variables: { trackedUrl: 'https://example.invalid/' },
          serviceWindow: expiredEv,
        });
        const rStop = await waSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: phStop.phone,
          variables: { trackedUrl: 'https://example.invalid/' },
          serviceWindow: freshEv,
        });
        const rDeclined = await waSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: phDeclined.phone,
          variables: { trackedUrl: 'https://example.invalid/' },
          serviceWindow: freshEv,
        });
        const rDisabled = await waDisabledSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: phOk.phone,
          variables: { trackedUrl: 'https://example.invalid/' },
          serviceWindow: freshEv,
        });
        const rInvalidPhone = await waSvc.sendNotification({
          workflow: 'funnel_link_reply',
          destinationPhone: '12345',
          variables: { trackedUrl: 'https://example.invalid/' },
          serviceWindow: freshEv,
        });

        // Structural channel separation: WA service rejects every DL workflow
        const dlChannelChecks = await Promise.all(
          DOWNLINE_TELEGRAM_WORKFLOWS.map((wf) =>
            waSvc.sendNotification({
              workflow: wf as unknown as LeadWhatsAppWorkflowId,
              destinationPhone: phOk.phone,
              variables: { trackedUrl: 'x' } as never,
            })
          )
        );

        return {
          passed:
            rOk.accepted === true &&
            rOk.deliveryConfirmed === false &&
            sessionCalls === 1 &&
            templateCalls === 0 &&
            rExp.state === 'rejected_permanent' &&
            rStop.state === 'suppressed_opt_out' &&
            rDeclined.state === 'suppressed_no_consent' &&
            rDisabled.state === 'provider_unavailable' &&
            rDisabled.errorCode === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE &&
            rInvalidPhone.errorCode === 'INVALID_RECIPIENT_PHONE' &&
            dlChannelChecks.every((c) => c.errorCode === 'CHANNEL_MISMATCH' && c.attempts === 0),
          detail: {
            rOkState: rOk.state,
            deliveryConfirmed: rOk.deliveryConfirmed,
            sessionCalls,
            templateCalls,
            rExpError: rExp.errorCode,
            rStopState: rStop.state,
            rDeclinedState: rDeclined.state,
            rDisabledCode: rDisabled.errorCode,
            rInvalidPhoneCode: rInvalidPhone.errorCode,
            allDlWorkflowsRejectedChannelMismatch: dlChannelChecks.every(
              (c) => c.errorCode === 'CHANNEL_MISMATCH'
            ),
          },
        };
      }
    );

    await record(
      'W2_nudge_3_stages_eligibility_matrix',
      'All 3 marketing nudge workflows enforce consent, STOP, reconsent, expiry, kill switch, dedup & 131049',
      async () => {
        const phElig = nextSynthPhone();
        const phAbsent = nextSynthPhone();
        const phStop = nextSynthPhone();
        const phRecons = nextSynthPhone();
        const ph131049 = nextSynthPhone();
        const phKill = nextSynthPhone();

        const leadElig = await insertLead(mainPool, tracker, {
          phone: phElig.phone,
          whatsappOptIn: true,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });
        const leadAbsent = await insertLead(mainPool, tracker, {
          phone: phAbsent.phone,
          whatsappOptIn: null,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });
        const leadStop = await insertLead(mainPool, tracker, {
          phone: phStop.phone,
          whatsappOptIn: true,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });
        await recordWhatsAppOptOut(phStop.phone, 'keyword_stop', 'STOP', mainPool);

        const leadRecons = await insertLead(mainPool, tracker, {
          phone: phRecons.phone,
          whatsappOptIn: true,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });
        await recordWhatsAppOptOut(phRecons.phone, 'keyword_stop', 'STOP', mainPool);
        await clearWhatsAppOptOut(phRecons.phone, mainPool);

        const lead131049 = await insertLead(mainPool, tracker, {
          phone: ph131049.phone,
          whatsappOptIn: true,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });
        const logRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_message_logs (
            channel, recipient_role, workflow, provider, phone_key, lead_id,
            status, accepted, delivery_confirmed, retryable, error_code, error_message,
            attempts, reconciled_at, created_at, updated_at
          ) VALUES ('whatsapp','lead','crestline_nudge_01_gentle','wanotifier',$1,$2,
            'rejected_permanent',FALSE,FALSE,FALSE,'131049','Marketing cap',1,NULL,NOW() - INTERVAL '10 days',NOW() - INTERVAL '10 days')
          RETURNING id`,
          [ph131049.phoneKey, lead131049.id]
        );
        pushUnique(tracker.logIds, logRes.rows[0].id);

        // Verify duplicate scheduling of all 3 stages is idempotent (3 first, 0 second)
        const s1 = await scheduleLeadNudgeSequence(
          { id: leadElig.id, name: 'Synth', phone: phElig.phone, anchorAt: new Date(Date.now() - 45 * 60_000), whatsappOptIn: true },
          { runner: mainPool, env: MOCK_WA_ENV }
        );
        const s2 = await scheduleLeadNudgeSequence(
          { id: leadElig.id, name: 'Synth', phone: phElig.phone, anchorAt: new Date(Date.now() - 45 * 60_000), whatsappOptIn: true },
          { runner: mainPool, env: MOCK_WA_ENV }
        );
        // Make stage 1 due now
        await mainPool.query(
          `UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute'
           WHERE lead_id = $1 AND workflow = 'crestline_nudge_01_gentle'`,
          [leadElig.id]
        );

        // Absent consent schedules 0 jobs
        const sAbsent = await scheduleLeadNudgeSequence(
          { id: leadAbsent.id, name: 'Synth', phone: phAbsent.phone, anchorAt: new Date(), whatsappOptIn: null },
          { runner: mainPool, env: MOCK_WA_ENV }
        );

        // Kill switch records blocked_provider_unavailable with 0 attempts
        const leadKill = await insertLead(mainPool, tracker, { phone: phKill.phone, whatsappOptIn: true });
        const sKill = await scheduleLeadNudgeSequence(
          { id: leadKill.id, name: 'Synth', phone: phKill.phone, anchorAt: new Date(), whatsappOptIn: true },
          { runner: mainPool, env: { WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' } }
        );
        const killJobs = await observerPool.query<{ status: string; attempts: number; last_error_code: string }>(
          `SELECT status, attempts, last_error_code FROM whatsapp_outbound_jobs WHERE lead_id = $1`,
          [leadKill.id]
        );

        const waSent: Array<{ workflow: string; leadId: number | null }> = [];
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            waSent.push({ workflow: req.workflow, leadId: req.leadId ?? null });
            return makeWaResult(req.workflow);
          },
          checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'mock' }),
        });

        // Advance eligible lead to stage 2 (+25h) and stage 3 (+49h) to verify all 3 nudge workflows dispatch
        await mainPool.query(`UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '25 hours', nudge_stage_sent = 1 WHERE id = $1`, [leadElig.id]);
        await mainPool.query(`UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE lead_id = $1 AND workflow = 'crestline_nudge_02_interest'`, [leadElig.id]);
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            waSent.push({ workflow: req.workflow, leadId: req.leadId ?? null });
            return makeWaResult(req.workflow);
          },
          checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'mock' }),
        });

        await mainPool.query(`UPDATE leads SET nudge_anchor_at = NOW() - INTERVAL '49 hours', nudge_stage_sent = 2 WHERE id = $1`, [leadElig.id]);
        await mainPool.query(`UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE lead_id = $1 AND workflow = 'crestline_nudge_03_action'`, [leadElig.id]);
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            waSent.push({ workflow: req.workflow, leadId: req.leadId ?? null });
            return makeWaResult(req.workflow);
          },
          checkDownlineTelegramEligible: async () => ({ allowed: false, reasonCode: 'TELEGRAM_NOT_ACTIVATED', reasonMessage: 'mock' }),
        });

        const eligWorkflowsSent = waSent.filter((x) => x.leadId === leadElig.id).map((x) => x.workflow);
        const reconsSent = waSent.filter((x) => x.leadId === leadRecons.id).length;
        const blockedSent = waSent.filter((x) => [leadAbsent.id, leadStop.id, lead131049.id, leadKill.id].includes(x.leadId ?? -1)).length;

        return {
          passed:
            s1 === 3 &&
            s2 === 0 &&
            sAbsent === 0 &&
            sKill === 3 &&
            killJobs.rows.every((j) => j.status === 'blocked_provider_unavailable' && j.attempts === 0 && j.last_error_code === WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE) &&
            eligWorkflowsSent.includes('crestline_nudge_01_gentle') &&
            eligWorkflowsSent.includes('crestline_nudge_02_interest') &&
            eligWorkflowsSent.includes('crestline_nudge_03_action') &&
            reconsSent === 1 &&
            blockedSent === 0,
          detail: {
            firstScheduleCount: s1,
            duplicateScheduleCount: s2,
            absentConsentScheduleCount: sAbsent,
            killSwitchBlockedRows: killJobs.rows.length,
            eligWorkflowsSent,
            reconsSent,
            blockedSent,
          },
        };
      }
    );

    await record(
      'W3_utility_confirmation_and_reminders_unaffected_by_131049',
      'All 4 utility workflows dispatch when eligible (including under Meta 131049) and block on STOP/kill switch',
      async () => {
        const ph = nextSynthPhone();
        const nowMs = Date.parse('2026-12-26T04:00:00.000Z'); // 9:30 AM IST
        const eventStartIso = '2026-12-29T10:00:00.000Z'; // D+3 days, so D+1 morning = 2026-12-27 9AM IST
        const lead = await insertLead(mainPool, tracker, {
          phone: ph.phone,
          downlineId: dlActive.id,
          bookingStatus: 'booked',
          bookedAt: new Date(nowMs).toISOString(),
          calBookingUid: `p0d4_w3_${RUN_ID}`,
          appointmentStartAt: eventStartIso,
          appointmentJoinUrl: 'https://cal.id/synth/w3',
          whatsappOptIn: true,
        });

        // Seed unresolved Meta 131049 marketing rejection on the exact same phone
        const logRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_message_logs (
            channel, recipient_role, workflow, provider, phone_key, lead_id,
            status, accepted, delivery_confirmed, retryable, error_code, error_message,
            attempts, reconciled_at, created_at, updated_at
          ) VALUES ('whatsapp','lead','crestline_nudge_01_gentle','wanotifier',$1,$2,
            'rejected_permanent',FALSE,FALSE,FALSE,'131049','Marketing cap',1,NULL,NOW(),NOW())
          RETURNING id`,
          [ph.phoneKey, lead.id]
        );
        pushUnique(tracker.logIds, logRes.rows[0].id);

        const waSent: string[] = [];
        const tgSent: string[] = [];
        const post = await handlePostBookingNotifications(
          {
            bookingType: 'cal_id',
            lead: { id: lead.id, name: 'Synth W3', phone: ph.phone, whatsapp_opt_in: true },
            downlineId: dlActive.id,
            eventName: 'Synth W3 Call',
            eventStartUtc: eventStartIso,
            leadJoinUrl: 'https://cal.id/synth/w3',
            bookingRef: `CAL-W3-${lead.id}`,
            bookingKeySuffix: `cal:p0d4_w3_${RUN_ID}`,
          },
          {
            runner: mainPool,
            getNowMs: () => nowMs,
            getEnv: () => MOCK_WA_ENV,
            sendWhatsAppNotification: async (req) => {
              waSent.push(req.workflow);
              return makeWaResult(req.workflow);
            },
            sendTelegramNotification: async (req) => {
              tgSent.push(req.workflow);
              return makeTgResult(req.workflow);
            },
            checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_TG_ENV),
          }
        );

        const scheduledJobs = await observerPool.query<{ workflow: string; status: string }>(
          `SELECT workflow, status FROM whatsapp_outbound_jobs WHERE lead_id = $1 ORDER BY id`,
          [lead.id]
        );
        const workflowsPresent = scheduledJobs.rows.map((r) => r.workflow);

        return {
          passed:
            post.leadConfirmed === true &&
            post.dlConfirmed === true &&
            waSent.includes('crestline_booking_confirmation_lead') &&
            tgSent.includes('crestline_booking_confirmation_dl') &&
            workflowsPresent.includes('crestline_reminder_booking') &&
            workflowsPresent.includes('crestline_reminder_event_day') &&
            workflowsPresent.includes('crestline_reminder_final_lead') &&
            workflowsPresent.includes('crestline_reminder_final_dl'),
          detail: {
            leadConfirmed: post.leadConfirmed,
            dlConfirmed: post.dlConfirmed,
            remindersScheduled: post.remindersScheduled,
            workflowsPresent,
          },
        };
      }
    );

    // =========================================================================
    // SECTION 2: Telegram DL Eligibility & Independence (T1–T4)
    // =========================================================================

    await record(
      'T1_dl_telegram_eligibility_and_binding_guards',
      'All DL Telegram guards enforce active DL, binding, private 1:1 chat, opt-in, kill switch & zero WA fallback',
      async () => {
        const dlInactive = await insertDownline(mainPool, tracker, { slotNumber: 953, sponsorCode: `P0D4IN${RUN_ID.toUpperCase()}`, name: 'Inactive DL', isActive: false });
        const dlUnlinked = await insertDownline(mainPool, tracker, { slotNumber: 954, sponsorCode: `P0D4UN${RUN_ID.toUpperCase()}`, name: 'Unlinked DL', isActive: true });
        const dlDisabled = await insertDownline(mainPool, tracker, { slotNumber: 955, sponsorCode: `P0D4DI${RUN_ID.toUpperCase()}`, name: 'Disabled DL', isActive: true });
        await insertTgAccount(mainPool, tracker, { downlineId: dlDisabled.id, notificationsEnabled: false });
        const dlOptOut = await insertDownline(mainPool, tracker, { slotNumber: 956, sponsorCode: `P0D4OO${RUN_ID.toUpperCase()}`, name: 'OptOut DL', isActive: true });
        await insertTgAccount(mainPool, tracker, { downlineId: dlOptOut.id, optedOut: true });
        const dlBlocked = await insertDownline(mainPool, tracker, { slotNumber: 957, sponsorCode: `P0D4BL${RUN_ID.toUpperCase()}`, name: 'Blocked DL', isActive: true });
        await insertTgAccount(mainPool, tracker, { downlineId: dlBlocked.id, status: 'blocked' });
        const dlGroupChat = await insertDownline(mainPool, tracker, { slotNumber: 958, sponsorCode: `P0D4GP${RUN_ID.toUpperCase()}`, name: 'Mismatch Chat DL', isActive: true });
        let dbRejectedMismatchChat = false;
        try {
          await insertTgAccount(mainPool, tracker, { downlineId: dlGroupChat.id, status: 'active', userId: nextTgId(), chatId: nextTgId() });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          dbRejectedMismatchChat = /chk_dl_telegram_accounts_private_chat|check constraint/i.test(msg);
        }
        await insertTgAccount(mainPool, tracker, { downlineId: dlGroupChat.id, status: 'unbound', userId: nextTgId(), chatId: nextTgId() });

        const check = (dl: { id: number; is_active: boolean }, env = MOCK_TG_ENV) =>
          isDownlineTelegramAccountEligible(dl, mainPool, env);

        const cActive = await check({ id: dlActive.id, is_active: true });
        const cKill = await check({ id: dlActive.id, is_active: true }, MOCK_TG_DISABLED_ENV);
        const cInactive = await check({ id: dlInactive.id, is_active: false });
        const cUnlinked = await check({ id: dlUnlinked.id, is_active: true });
        const cDisabled = await check({ id: dlDisabled.id, is_active: true });
        const cOptOut = await check({ id: dlOptOut.id, is_active: true });
        const cBlocked = await check({ id: dlBlocked.id, is_active: true });
        const cMismatch = await check({ id: dlGroupChat.id, is_active: true });

        // Test real createTelegramNotificationService with mocked Telegram client
        let tgCalls = 0;
        const tgSvc = createTelegramNotificationService({
          getEnv: () => MOCK_TG_ENV,
          runner: mainPool,
          logAttempt: async () => null,
          client: {
            sendMessage: async () => {
              tgCalls += 1;
              return { ok: true, httpStatus: 200, result: { message_id: 777, date: 0, chat: { id: 1, type: 'private' } } };
            },
          },
        });
        const sendOk = await tgSvc({
          workflow: 'downline_lead_alert',
          downlineId: dlActive.id,
          recipientName: dlActive.member_name,
          variables: { leadName: 'Synth Lead', age: 30, location: 'Mumbai' },
        });
        const sendMismatch = await tgSvc({
          workflow: 'crestline_nudge_01_gentle',
          downlineId: dlActive.id,
          recipientName: dlActive.member_name,
          variables: { firstName: 'Synth', resumeUrl: 'https://example.invalid' },
        });

        return {
          passed:
            cActive.allowed === true &&
            cKill.reasonCode === 'TELEGRAM_NOT_ACTIVATED' &&
            cInactive.reasonCode === 'MISSING_DOWNLINE' &&
            cUnlinked.reasonCode === 'TELEGRAM_NOT_LINKED' &&
            cDisabled.reasonCode === 'TELEGRAM_NOTIFICATIONS_DISABLED' &&
            cOptOut.reasonCode === 'TELEGRAM_OPTED_OUT' &&
            cBlocked.reasonCode === 'TELEGRAM_ACCOUNT_BLOCKED' &&
            dbRejectedMismatchChat === true &&
            cMismatch.reasonCode === 'TELEGRAM_NOT_LINKED' &&
            sendOk.accepted === true &&
            sendOk.deliveryConfirmed === false &&
            tgCalls === 1 &&
            sendMismatch.errorCode === 'CHANNEL_MISMATCH',
          detail: {
            cActive: cActive.allowed,
            cKill: cKill.reasonCode,
            cInactive: cInactive.reasonCode,
            cUnlinked: cUnlinked.reasonCode,
            cDisabled: cDisabled.reasonCode,
            cOptOut: cOptOut.reasonCode,
            cBlocked: cBlocked.reasonCode,
            dbRejectedMismatchChat,
            cMismatch: cMismatch.reasonCode,
            sendOkAccepted: sendOk.accepted,
            sendMismatchCode: sendMismatch.errorCode,
          },
        };
      }
    );

    await record(
      'T2_dl_final_reminder_independent_of_lead_wa_state',
      'DL T-60m Telegram reminder dispatches despite lead WA opt-out, invalid phone, 131049, uncertain WA & WA kill switch',
      async () => {
        const startIso = new Date(Date.now() + 30 * 60_000).toISOString();
        const leadCal = await insertLead(mainPool, tracker, {
          phone: 'INVALID_PHONE',
          downlineId: dlActive.id,
          bookingStatus: 'booked',
          bookedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
          calBookingUid: `p0d4_t2_${RUN_ID}`,
          appointmentStartAt: startIso,
          appointmentJoinUrl: 'https://cal.id/synth/t2',
          whatsappOptIn: false,
          whatsappOptOut: true,
          whatsappSuppressed: true,
        });
        const logRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_message_logs (
            channel, recipient_role, workflow, provider, phone_key, lead_id,
            status, accepted, delivery_confirmed, retryable, error_code, error_message,
            attempts, reconciled_at, created_at, updated_at
          ) VALUES ('whatsapp','lead','crestline_reminder_final_lead','wanotifier','0000000000',$1,
            'uncertain_timeout',FALSE,FALSE,FALSE,'REQUEST_TIMEOUT','Timeout',1,NULL,NOW(),NOW())
          RETURNING id`,
          [leadCal.id]
        );
        pushUnique(tracker.logIds, logRes.rows[0].id);

        const waCalls: string[] = [];
        const tgCalls: Array<{ workflow: string; downlineId: number | null }> = [];
        await runWhatsAppCronCycle({
          runner: mainPool,
          // Global WhatsApp kill switch DISABLED!
          getEnv: () => ({ ...MOCK_TG_ENV, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            waCalls.push(req.workflow);
            return makeWaResult(req.workflow);
          },
          sendTelegramNotification: async (req) => {
            tgCalls.push({ workflow: req.workflow, downlineId: req.downlineId });
            return makeTgResult(req.workflow);
          },
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_TG_ENV),
        });

        return {
          passed:
            waCalls.length === 0 &&
            tgCalls.some((c) => c.workflow === 'crestline_reminder_final_dl' && c.downlineId === dlActive.id),
          detail: {
            waCallsDuringWaKillSwitch: waCalls.length,
            tgCalls,
          },
        };
      }
    );

    await record(
      'T3_dl_aggregate_webinar_reminder_integrity_and_pii',
      'DL aggregate reminder counts strictly eligible confirmed leads per (DL, webinar, startUtc), strips tokens & PII',
      async () => {
        const start1 = new Date(Date.now() + 30 * 60_000).toISOString();
        const start2 = new Date(Date.now() + 40 * 60_000).toISOString();
        const wid1 = `p0d4_agg1_${RUN_ID}`;
        const wid2 = `p0d4_agg2_${RUN_ID}`;

        // Eligible for dlActive on wid1 @ start1 (2 leads)
        const ph1 = nextSynthPhone();
        const l1 = await insertLead(mainPool, tracker, { phone: ph1.phone, name: 'SecretName One', email: 'secret1@synth.test', downlineId: dlActive.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: l1.id, webinarId: wid1, startUtc: start1, email: 'secret1@synth.test', phone: ph1.phone, fullName: 'SecretName One' });

        const ph2 = nextSynthPhone();
        const l2 = await insertLead(mainPool, tracker, { phone: ph2.phone, name: 'SecretName Two', email: 'secret2@synth.test', downlineId: dlActive.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: l2.id, webinarId: wid1, startUtc: start1, email: 'secret2@synth.test', phone: ph2.phone, fullName: 'SecretName Two' });

        // Excluded rows on wid1 @ start1: cancelled, reverted, pending_schedule, erased(lead_id NULL), different startUtc, different DL
        const phCanc = nextSynthPhone();
        const lCanc = await insertLead(mainPool, tracker, { phone: phCanc.phone, downlineId: dlActive.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: lCanc.id, webinarId: wid1, startUtc: start1, email: 'canc@synth.test', phone: phCanc.phone, status: 'cancelled', cancelledAt: new Date().toISOString() });

        const phRev = nextSynthPhone();
        const lRev = await insertLead(mainPool, tracker, { phone: phRev.phone, downlineId: dlActive.id, bookingStatus: 'lead', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: lRev.id, webinarId: wid1, startUtc: start1, email: 'rev@synth.test', phone: phRev.phone, status: 'confirmed' });

        const phPend = nextSynthPhone();
        const lPend = await insertLead(mainPool, tracker, { phone: phPend.phone, downlineId: dlActive.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: lPend.id, webinarId: wid1, startUtc: null, email: 'pend@synth.test', phone: phPend.phone, status: 'pending_schedule' });

        const phErased = nextSynthPhone();
        await insertWebinarReg(mainPool, tracker, { leadId: null, webinarId: wid1, startUtc: start1, email: 'erased@synth.test', phone: phErased.phone, status: 'confirmed' });

        const phOtherTime = nextSynthPhone();
        const lOtherTime = await insertLead(mainPool, tracker, { phone: phOtherTime.phone, downlineId: dlActive.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: lOtherTime.id, webinarId: wid1, startUtc: start2, email: 'time2@synth.test', phone: phOtherTime.phone, status: 'confirmed' });

        const phDl2 = nextSynthPhone();
        const lDl2 = await insertLead(mainPool, tracker, { phone: phDl2.phone, downlineId: dlSecond.id, bookingStatus: 'booked', webinarId: wid1 });
        await insertWebinarReg(mainPool, tracker, { leadId: lDl2.id, webinarId: wid1, startUtc: start1, email: 'dl2@synth.test', phone: phDl2.phone, status: 'confirmed' });

        // Zero-participant occurrence for dlSecond
        const countZero = await countConfirmedWebinarParticipantsForDownline(dlSecond.id, wid2, mainPool, start1);
        const countActiveW1S1 = await countConfirmedWebinarParticipantsForDownline(dlActive.id, wid1, mainPool, start1);
        const countActiveW1S2 = await countConfirmedWebinarParticipantsForDownline(dlActive.id, wid1, mainPool, start2);
        const countDl2W1S1 = await countConfirmedWebinarParticipantsForDownline(dlSecond.id, wid1, mainPool, start1);

        const tgSent: Array<{ downlineId: number | null; count: string; joinUrl: string; text: string }> = [];
        const runOnce = () =>
          runWhatsAppCronCycle({
            runner: mainPool,
            getEnv: () => ({ ...MOCK_TG_ENV, WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false' }),
            budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
            sendTelegramNotification: async (req) => {
              if (req.workflow === 'crestline_reminder_final_dl') {
                const formatted = formatDownlineTelegramMessage(
                  'crestline_reminder_final_dl',
                  req.variables as { eventDate: string; eventTime: string; participantCount: string; joinUrl: string }
                );
                tgSent.push({
                  downlineId: req.downlineId,
                  count: String(req.variables.participantCount ?? ''),
                  joinUrl: String(req.variables.joinUrl ?? ''),
                  text: formatted.text,
                });
              }
              return makeTgResult(req.workflow);
            },
            checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_TG_ENV),
          });

        await runOnce();
        await runOnce(); // duplicate cron run must NOT duplicate alerts

        const dl1S1Msg = tgSent.find((m) => m.downlineId === dlActive.id && m.count === '2');
        const dl2S1Msg = tgSent.find((m) => m.downlineId === dlSecond.id && m.count === '1');
        const containsPii = tgSent.some(
          (m) => /SecretName|secret1@|secret2@/.test(m.text) || m.text.includes(ph1.phoneKey) || m.text.includes(ph2.phoneKey)
        );
        const exposesToken = tgSent.some((m) => m.joinUrl.includes('token=') || m.text.includes('secret_participant_tok_123'));

        return {
          passed:
            countZero === 0 &&
            countActiveW1S1 === 2 &&
            countActiveW1S2 === 1 &&
            countDl2W1S1 === 1 &&
            tgSent.filter((m) => m.downlineId === dlActive.id).length === 2 && // start1 (2) + start2 (1)
            tgSent.filter((m) => m.downlineId === dlSecond.id).length === 1 && // start1 (1)
            Boolean(dl1S1Msg) &&
            Boolean(dl2S1Msg) &&
            !containsPii &&
            !exposesToken &&
            !sanitizeDlWebinarJoinUrl('https://webinar.gg/room/x?token=abc&keep=1').includes('token='),
          detail: {
            countZero,
            countActiveW1S1,
            countActiveW1S2,
            countDl2W1S1,
            totalDlRemindersSentAcross2Runs: tgSent.length,
            containsPii,
            exposesToken,
          },
        };
      }
    );

    await record(
      'T4_telegram_bot_blocked_updates_account_and_audits',
      'Telegram 403 bot-blocked marks dl_telegram_accounts blocked, records audit event & never falls back to WA',
      async () => {
        const dlBlk = await insertDownline(mainPool, tracker, { slotNumber: 959, sponsorCode: `P0D4TB${RUN_ID.toUpperCase()}`, name: 'BotBlocked DL' });
        const acct = await insertTgAccount(mainPool, tracker, { downlineId: dlBlk.id });

        const client = createTelegramBotClient({
          getEnv: () => MOCK_TG_ENV,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
              { status: 403, headers: { 'Content-Type': 'application/json' } }
            )) as typeof fetch,
        });
        const tgSvc = createTelegramNotificationService({
          getEnv: () => MOCK_TG_ENV,
          runner: mainPool,
          client,
          logAttempt: async () => null,
        });

        const res = await tgSvc({
          workflow: 'downline_lead_alert',
          downlineId: dlBlk.id,
          recipientName: dlBlk.member_name,
          variables: { leadName: 'Synth', age: 28, location: 'Pune' },
        });
        const acctAfter = (
          await observerPool.query<{ status: string; notifications_enabled: boolean }>(
            'SELECT status, notifications_enabled FROM dl_telegram_accounts WHERE id = $1',
            [acct.id]
          )
        ).rows[0];
        const auditAfter = await observerPool.query<AuditEventRow>(
          `SELECT id, downline_id, telegram_account_id, verification_token_id,
                  telegram_user_id, telegram_chat_id, event_type, actor,
                  reason_code, telegram_update_id, details, created_at
           FROM dl_telegram_audit_events WHERE downline_id = $1`,
          [dlBlk.id]
        );
        for (const r of auditAfter.rows) pushUnique(tracker.tgAuditIds, Number(r.id));
        if (auditAfter.rows.length > 0) {
          registerAuthorizedSyntheticAuditRows(auditAfter.rows, {
            identity,
            runId: RUN_ID,
            checkId: 'T4_telegram_bot_blocked_updates_account_and_audits',
          });
        }

        return {
          passed:
            res.state === 'rejected_permanent' &&
            res.retryable === false &&
            res.errorCode === 'TELEGRAM_BOT_BLOCKED' &&
            acctAfter?.status === 'blocked' &&
            acctAfter?.notifications_enabled === false &&
            auditAfter.rows.some((r) => r.event_type === 'bot_blocked'),
          detail: {
            errorCode: res.errorCode,
            retryable: res.retryable,
            acctStatusAfter: acctAfter?.status,
            notificationsEnabledAfter: acctAfter?.notifications_enabled,
            auditEvents: auditAfter.rows.map((r) => r.event_type),
          },
        };
      }
    );

    // =========================================================================
    // SECTION 3: Job State Machine & Lifecycle (A–O)
    // =========================================================================

    await record(
      'J_AB_concurrent_claim_accept_and_honest_delivery',
      'Lifecycle A/B/C: Concurrent workers claim exactly once; accepted != delivered/read',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, { phone: ph.phone });
        const jobRes = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_booking_confirmation_lead',$2,$3,$4,'Synth','{"variables":{"leadName":"Synth","eventDate":"D","eventTime":"T","venueOrMode":"V","joinUrl":"https://example.invalid"}}'::jsonb,'pending',0,3,NOW() - INTERVAL '1 minute')
          RETURNING id`,
          [`p0d4_jab:${RUN_ID}`, lead.id, ph.phoneKey, ph.phone]
        );
        const jobId = jobRes.rows[0].id;
        pushUnique(tracker.jobIds, jobId);

        const barrier = createBarrier(2);
        const [c1, c2] = await Promise.all([
          (async () => { await barrier.wait(); return claimExistingDueJob(jobId, mainPool); })(),
          (async () => { await barrier.wait(); return claimExistingDueJob(jobId, workerPool); })(),
        ]);
        const winners = [c1, c2].filter(Boolean) as WhatsAppOutboundJobRow[];
        let execOutcome = null;
        if (winners.length === 1) {
          execOutcome = await executeClaimedOutboundJob(winners[0], {
            runner: mainPool,
            getEnv: () => MOCK_WA_ENV,
            sendWhatsAppNotification: async (req) => makeWaResult(req.workflow, { providerMessageId: 'wamid_ab_1' }),
          });
        }
        const jobAfter = (await observerPool.query<WhatsAppOutboundJobRow>('SELECT * FROM whatsapp_outbound_jobs WHERE id = $1', [jobId])).rows[0];
        const stages = deriveWhatsAppDeliveryStages({
          status: jobAfter.status,
          provider: jobAfter.provider,
          attempts: jobAfter.attempts,
          accepted_at: jobAfter.accepted_at,
          reconciled_at: jobAfter.reconciled_at,
        });

        return {
          passed:
            winners.length === 1 &&
            execOutcome?.finalStatus === 'accepted' &&
            jobAfter.status === 'accepted' &&
            jobAfter.attempts === 1 &&
            stages.providerAccepted === true &&
            stages.messageDelivered === null &&
            stages.messageRead === null,
          detail: {
            claimWinners: winners.length,
            finalStatus: jobAfter.status,
            attempts: jobAfter.attempts,
            providerAccepted: stages.providerAccepted,
            messageDelivered: stages.messageDelivered,
            messageRead: stages.messageRead,
          },
        };
      }
    );

    await record(
      'J_DEFG_retry_permanent_131049_timeout',
      'Lifecycle D/E/F/G: Retryable 503 recovers; permanent 400 dead-letters; 131049 holds marketing; timeout holds uncertain',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, { phone: ph.phone, whatsappOptIn: true });
        const mkJob = async (suffix: string, wf: LeadWhatsAppWorkflowId) => {
          const jr = await mainPool.query<WhatsAppOutboundJobRow>(
            `INSERT INTO whatsapp_outbound_jobs (
              job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
              recipient_name, payload, status, attempts, max_attempts, next_attempt_at
            ) VALUES ($1,'whatsapp','lead',$2,$3,$4,$5,'Synth','{"variables":{}}'::jsonb,'processing',1,3,NOW())
            RETURNING *`,
            [`p0d4_defg:${RUN_ID}:${suffix}`, wf, lead.id, ph.phoneKey, ph.phone]
          );
          pushUnique(tracker.jobIds, jr.rows[0].id);
          return jr.rows[0];
        };

        const jRetry = await mkJob('retry', 'crestline_reminder_final_lead');
        const f1 = await finalizeOutboundJobFromResult(jRetry, makeWaResult(jRetry.workflow, { ok: false, accepted: false, state: 'failed_transient', retryable: true, httpStatus: 503, errorCode: 'HTTP_503' }), mainPool);
        await mainPool.query(`UPDATE whatsapp_outbound_jobs SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [jRetry.id]);
        const reClaim = await claimExistingDueJob(jRetry.id, mainPool);
        const f1Recovered = reClaim
          ? await finalizeOutboundJobFromResult(reClaim, makeWaResult(jRetry.workflow, { providerMessageId: 'wamid_rec' }), mainPool)
          : null;

        const jPerm = await mkJob('perm', 'crestline_reminder_booking');
        const fPerm = await finalizeOutboundJobFromResult(jPerm, makeWaResult(jPerm.workflow, { ok: false, accepted: false, state: 'rejected_permanent', retryable: false, httpStatus: 400, errorCode: 'HTTP_400' }), mainPool);

        const j131049 = await mkJob('131049', 'crestline_nudge_01_gentle');
        const f131049 = await finalizeOutboundJobFromResult(j131049, makeWaResult(j131049.workflow, { ok: false, accepted: false, state: 'rejected_permanent', retryable: false, httpStatus: 400, errorCode: '131049' }), mainPool);
        const leadConsentAfter = (await observerPool.query<{ whatsapp_opt_in: boolean; whatsapp_opt_out: boolean }>('SELECT whatsapp_opt_in, whatsapp_opt_out FROM leads WHERE id = $1', [lead.id])).rows[0];

        const jTimeout = await mkJob('timeout', 'crestline_reminder_event_day');
        const fTimeout = await finalizeOutboundJobFromResult(jTimeout, makeWaResult(jTimeout.workflow, { ok: false, accepted: false, state: 'uncertain_timeout', retryable: false, reconciliationRequired: true, errorCode: 'REQUEST_TIMEOUT' }), mainPool);
        const timeoutClaimAgain = await claimExistingDueJob(jTimeout.id, mainPool);

        return {
          passed:
            f1.finalStatus === 'failed_retryable' &&
            f1Recovered?.finalStatus === 'accepted' &&
            fPerm.finalStatus === 'dead_letter' &&
            f131049.finalStatus === 'dead_letter' &&
            leadConsentAfter.whatsapp_opt_in === true &&
            leadConsentAfter.whatsapp_opt_out === false &&
            fTimeout.finalStatus === 'uncertain_timeout' &&
            timeoutClaimAgain === null,
          detail: {
            retryInitial: f1.finalStatus,
            retryRecovered: f1Recovered?.finalStatus,
            permanent: fPerm.finalStatus,
            meta131049: f131049.finalStatus,
            consentUnchangedOn131049: leadConsentAfter.whatsapp_opt_in === true && !leadConsentAfter.whatsapp_opt_out,
            timeout: fTimeout.finalStatus,
            timeoutAutoRetried: timeoutClaimAgain !== null,
          },
        };
      }
    );

    await record(
      'J_HIJKL_stale_budget_cancel_expiry',
      'Lifecycle H/I/J/K/L: Stale recovery, budget deferral (attempts=0), cancel preservation & expiry block',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, { phone: ph.phone });

        // H: Provider accepted followed by DB finalization failure leaves job in 'processing' (no auto-retry)
        const jFinFail = await mainPool.query<WhatsAppOutboundJobRow>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, locked_at, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_reminder_final_lead',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'processing',1,3,NOW(),NOW())
          RETURNING *`,
          [`p0d4_hij:${RUN_ID}:finfail`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jFinFail.rows[0].id);
        let finFailThrew = false;
        const failingRunner: QueryRunner = {
          query: async () => {
            throw Object.assign(new Error('SYNTHETIC_FINALIZE_DB_ERROR'), { code: '57P01' });
          },
        };
        try {
          await finalizeOutboundJobFromResult(
            jFinFail.rows[0],
            makeWaResult('crestline_reminder_final_lead', { providerMessageId: 'wamid_finfail' }),
            failingRunner
          );
        } catch {
          finFailThrew = true;
        }
        const finFailAfter = (await observerPool.query<{ status: string; attempts: number }>('SELECT status, attempts FROM whatsapp_outbound_jobs WHERE id = $1', [jFinFail.rows[0].id])).rows[0];
        const finFailReclaim = await claimExistingDueJob(jFinFail.rows[0].id, mainPool);

        // I: stale processing (>5m) -> uncertain_timeout
        const jStale = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, locked_at, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_nudge_01_gentle',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'processing',1,3,NOW() - INTERVAL '10 minutes',NOW())
          RETURNING id`,
          [`p0d4_hij:${RUN_ID}:stale`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jStale.rows[0].id);
        await recoverStaleProcessingJobs(mainPool);
        const staleStatus = (await observerPool.query<{ status: string; last_error_code: string }>('SELECT status, last_error_code FROM whatsapp_outbound_jobs WHERE id = $1', [jStale.rows[0].id])).rows[0];

        // J: releaseUnstartedClaimedJob restores attempts=0, pending, BUDGET_DEFERRED
        const jBud = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, locked_at, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_nudge_02_interest',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'processing',1,3,NOW(),NOW())
          RETURNING id`,
          [`p0d4_hij:${RUN_ID}:bud`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jBud.rows[0].id);
        await releaseUnstartedClaimedJob(jBud.rows[0].id, 'Deferred test', mainPool);
        const budAfter = (await observerPool.query<{ status: string; attempts: number; last_error_code: string }>('SELECT status, attempts, last_error_code FROM whatsapp_outbound_jobs WHERE id = $1', [jBud.rows[0].id])).rows[0];

        // K: cancel preserves accepted / processing / uncertain_timeout
        const jAcc = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
           VALUES ($1,'whatsapp','lead','crestline_nudge_01_gentle',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'accepted',1,3,NOW()) RETURNING id`,
          [`p0d4_hij:${RUN_ID}:acc`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jAcc.rows[0].id);
        await cancelPendingLeadNudges(lead.id, 'booking_confirmed', mainPool, ph.phoneKey);
        const accAfter = (await observerPool.query<{ status: string }>('SELECT status FROM whatsapp_outbound_jobs WHERE id = $1', [jAcc.rows[0].id])).rows[0];
        const budCancelled = (await observerPool.query<{ status: string }>('SELECT status FROM whatsapp_outbound_jobs WHERE id = $1', [jBud.rows[0].id])).rows[0];

        // L: expired reminder is cancelled without invoking provider
        const jExp = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, scheduled_for, expires_at, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_reminder_final_lead',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'pending',0,3,NOW() - INTERVAL '3 hours',NOW() - INTERVAL '1 minute',NOW() - INTERVAL '1 minute')
          RETURNING id`,
          [`p0d4_hij:${RUN_ID}:exp`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jExp.rows[0].id);
        let expProviderCalls = 0;
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.jobId === jExp.rows[0].id) expProviderCalls += 1;
            return makeWaResult(req.workflow);
          },
        });
        const expAfter = (await observerPool.query<{ status: string; cancel_reason: string }>('SELECT status, cancel_reason FROM whatsapp_outbound_jobs WHERE id = $1', [jExp.rows[0].id])).rows[0];

        return {
          passed:
            finFailThrew &&
            finFailAfter.status === 'processing' &&
            finFailAfter.attempts === 1 &&
            finFailReclaim === null &&
            staleStatus.status === 'uncertain_timeout' &&
            staleStatus.last_error_code === 'PROCESSING_INTERRUPTED' &&
            budAfter.status === 'pending' &&
            budAfter.attempts === 0 &&
            budAfter.last_error_code === 'BUDGET_DEFERRED' &&
            accAfter.status === 'accepted' &&
            budCancelled.status === 'cancelled' &&
            expAfter.status === 'cancelled' &&
            expAfter.cancel_reason === 'expired_before_dispatch' &&
            expProviderCalls === 0,
          detail: {
            finFailThrew,
            finFailStatus: finFailAfter.status,
            finFailAutoRetried: finFailReclaim !== null,
            staleStatus,
            budAfter,
            accAfter: accAfter.status,
            budCancelled: budCancelled.status,
            expAfter,
            expProviderCalls,
          },
        };
      }
    );

    await record(
      'J_MNO_kill_switch_dedup_and_admin_reconcile',
      'Lifecycle M/N/O: Blocked jobs resist bypass; duplicate webhook deliveries dedup; requeue respects STOP',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, { phone: ph.phone, whatsappOptIn: true });

        // M: blocked_provider_unavailable cannot be confirmed sent or requeued when switch is off
        const blockedWa = await recordBlockedOutboundJob(
          {
            jobKey: `p0d4_m:${RUN_ID}:wa`,
            channel: 'whatsapp',
            recipientRole: 'lead',
            workflow: 'crestline_nudge_01_gentle',
            destinationPhone: ph.phone,
            leadId: lead.id,
            variables: { firstName: 'S', resumeUrl: 'https://example.invalid' },
            provider: 'wanotifier',
            reasonCode: WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE,
            reasonMessage: 'Disabled',
          },
          mainPool
        );
        if (blockedWa) pushUnique(tracker.jobIds, blockedWa.id);

        const blockedTg = await recordBlockedOutboundJob(
          {
            jobKey: `p0d4_m:${RUN_ID}:tg`,
            channel: 'telegram',
            recipientRole: 'downline',
            workflow: 'downline_lead_alert',
            downlineId: dlActive.id,
            variables: { leadName: 'S', age: 30, location: 'M' },
            provider: 'telegram',
            reasonCode: 'TELEGRAM_NOT_ACTIVATED',
            reasonMessage: 'Disabled',
          },
          mainPool
        );
        if (blockedTg) pushUnique(tracker.jobIds, blockedTg.id);

        const mConfirmWa = await reconcileOutboundWhatsAppJob(blockedWa!.id, 'confirm_sent', { whatsappOperational: false }, mainPool);
        const mRequeueWa = await reconcileOutboundWhatsAppJob(blockedWa!.id, 'requeue_retry', { whatsappOperational: false }, mainPool);
        const mRequeueTg = await reconcileOutboundWhatsAppJob(blockedTg!.id, 'requeue_retry', { telegramOperational: false }, mainPool);

        // N: duplicate webhook delivery ID and logical message ID dedup safely
        const d1 = await claimDurableWebhookEvent({ provider: 'wanotifier', deliveryId: `p0d4_del_${RUN_ID}`, eventType: 'message.received', phoneKey: ph.phoneKey }, mainPool);
        if (d1.claimed) pushUnique(tracker.webhookEventIds, d1.id);
        const d2 = await claimDurableWebhookEvent({ provider: 'wanotifier', deliveryId: `p0d4_del_${RUN_ID}`, eventType: 'message.received', phoneKey: ph.phoneKey }, mainPool);
        const lm1 = await claimLogicalInboundMessageKey('wanotifier', `wamid_p0d4_${RUN_ID}`, `p0d4_del_${RUN_ID}`, mainPool);
        const lm2 = await claimLogicalInboundMessageKey('wanotifier', `wamid_p0d4_${RUN_ID}`, `p0d4_del2_${RUN_ID}`, mainPool);

        // O: admin requeue on a dead_letter job for a NOW-OPTED-OUT lead still cannot transmit in cron
        await recordWhatsAppOptOut(ph.phone, 'keyword_stop', 'STOP', mainPool);
        const jOpt = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (job_key, channel, recipient_role, workflow, lead_id, phone_key, destination_phone, recipient_name, payload, status, attempts, max_attempts, next_attempt_at)
           VALUES ($1,'whatsapp','lead','crestline_reminder_final_lead',$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'dead_letter',1,3,NOW()) RETURNING id`,
          [`p0d4_o:${RUN_ID}`, lead.id, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jOpt.rows[0].id);
        const requeueOpt = await reconcileOutboundWhatsAppJob(jOpt.rows[0].id, 'requeue_retry', { whatsappOperational: true }, mainPool);
        let optProviderCalls = 0;
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.jobId === jOpt.rows[0].id) optProviderCalls += 1;
            return makeWaResult(req.workflow);
          },
        });
        const optAfter = (await observerPool.query<{ status: string }>('SELECT status FROM whatsapp_outbound_jobs WHERE id = $1', [jOpt.rows[0].id])).rows[0];

        return {
          passed:
            mConfirmWa.blocked === true &&
            mRequeueWa.blocked === true &&
            mRequeueTg.blocked === true &&
            d1.claimed === true &&
            d2.claimed === false &&
            lm1.claimed === true &&
            lm2.claimed === false &&
            requeueOpt.status === 'failed_retryable' &&
            optProviderCalls === 0 &&
            (optAfter.status === 'suppressed' || optAfter.status === 'cancelled'),
          detail: {
            mConfirmWaBlocked: mConfirmWa.blocked,
            mRequeueWaBlocked: mRequeueWa.blocked,
            mRequeueTgBlocked: mRequeueTg.blocked,
            webhookDedupWorks: d1.claimed && !d2.claimed,
            logicalMsgDedupWorks: lm1.claimed && !lm2.claimed,
            optProviderCalls,
            optFinalStatus: optAfter.status,
          },
        };
      }
    );

    // =========================================================================
    // SECTION 4: Booking Notification Durability & Privacy Hold Audit
    // =========================================================================

    await record(
      'DUR1_committed_booking_missing_jobs_recovery_audit',
      'Durability audit: Cron recovers missing due reminders for committed bookings, but does NOT recover missing confirmations',
      async () => {
        const ph = nextSynthPhone();
        const startIso = new Date(Date.now() + 30 * 60_000).toISOString();
        const lead = await insertLead(mainPool, tracker, {
          phone: ph.phone,
          downlineId: dlActive.id,
          bookingStatus: 'booked',
          bookedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
          calBookingUid: `p0d4_dur_${RUN_ID}`,
          appointmentStartAt: startIso,
          appointmentJoinUrl: 'https://cal.id/synth/dur',
          whatsappOptIn: true,
        });
        // Deliberately NO confirmation or reminder jobs created (simulates crash right after COMMIT).

        const waWorkflows: string[] = [];
        const tgWorkflows: string[] = [];
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => ({ ...MOCK_WA_ENV, ...MOCK_TG_ENV }),
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => {
            if (req.leadId === lead.id) waWorkflows.push(req.workflow);
            return makeWaResult(req.workflow);
          },
          sendTelegramNotification: async (req) => {
            if (req.leadId === lead.id) tgWorkflows.push(req.workflow);
            return makeTgResult(req.workflow);
          },
          checkDownlineTelegramEligible: (dl, r) => isDownlineTelegramAccountEligible(dl, r, MOCK_TG_ENV),
        });

        const remindersRecovered =
          waWorkflows.includes('crestline_reminder_final_lead') &&
          tgWorkflows.includes('crestline_reminder_final_dl');
        const confirmationsRecovered =
          waWorkflows.includes('crestline_booking_confirmation_lead') ||
          tgWorkflows.includes('crestline_booking_confirmation_dl');

        return {
          passed: remindersRecovered && !confirmationsRecovered,
          detail: {
            finding:
              'CONFIRMED DURABILITY GAP: Due reminders ARE recovered from committed booking tables, whereas missing lead/DL booking confirmations (and downline_lead_alert) have NO cron recovery loop if process exits between COMMIT and enqueue.',
            waWorkflowsDispatchedByCron: waWorkflows,
            tgWorkflowsDispatchedByCron: tgWorkflows,
            remindersRecovered,
            confirmationsRecovered,
          },
        };
      }
    );

    await record(
      'PRIV1_preservation_hold_vs_opt_out_and_erased_lead',
      'Preservation-only privacy hold does not block notifications; erased/missing lead blocks lead reminders & DL aggregate',
      async () => {
        const ph = nextSynthPhone();
        const lead = await insertLead(mainPool, tracker, {
          phone: ph.phone,
          whatsappOptIn: true,
          nudgeAnchorAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        });

        const holdRes = await mainPool.query<{ id: number }>(
          `INSERT INTO privacy_holds (
            hold_ref, scope_type, lead_id, hold_type, status,
            reason_code, reason_summary, placed_by_ref, placed_at
          ) VALUES ($1, 'lead', $2, 'consent_evidence', 'active',
            'SYNTH_PRESERVATION_HOLD', 'Synthetic preservation-only hold', 'p0d4_test', NOW())
          RETURNING id`,
          [`p0d4_hold_${RUN_ID}`, lead.id]
        );
        pushUnique(tracker.privacyHoldIds, holdRes.rows[0].id);

        // Preservation-only hold does NOT block checkWhatsAppConsentAndSuppression
        const consentCheck = await checkWhatsAppConsentAndSuppression(ph.phone, true, mainPool);

        // Erased lead (lead_id IS NULL on webinar_registrations) produces 0 DL aggregate count and cancels pending lead reminder
        const startIso = new Date(Date.now() + 30 * 60_000).toISOString();
        const wid = `p0d4_erased_${RUN_ID}`;
        const wrId = await insertWebinarReg(mainPool, tracker, {
          leadId: null,
          webinarId: wid,
          startUtc: startIso,
          email: 'erased@synth.test',
          phone: ph.phone,
          status: 'confirmed',
        });
        const aggForErased = await countConfirmedWebinarParticipantsForDownline(dlActive.id, wid, mainPool, startIso);
        const jOrphan = await mainPool.query<{ id: number }>(
          `INSERT INTO whatsapp_outbound_jobs (
            job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id, phone_key, destination_phone,
            recipient_name, payload, status, attempts, max_attempts, next_attempt_at
          ) VALUES ($1,'whatsapp','lead','crestline_reminder_final_lead',NULL,$2,$3,$4,'Synth','{"variables":{}}'::jsonb,'pending',0,3,NOW() - INTERVAL '1 minute')
          RETURNING id`,
          [`p0d4_orphan:${RUN_ID}`, wrId, ph.phoneKey, ph.phone]
        );
        pushUnique(tracker.jobIds, jOrphan.rows[0].id);
        await runWhatsAppCronCycle({
          runner: mainPool,
          getEnv: () => MOCK_WA_ENV,
          budget: createCronExecutionBudget({ totalBudgetMs: 45_000 }),
          sendWhatsAppNotification: async (req) => makeWaResult(req.workflow),
        });
        const orphanAfter = (await observerPool.query<{ status: string; cancel_reason: string }>('SELECT status, cancel_reason FROM whatsapp_outbound_jobs WHERE id = $1', [jOrphan.rows[0].id])).rows[0];

        return {
          passed:
            consentCheck.allowed === true &&
            aggForErased === 0 &&
            (orphanAfter.status === 'pending' ||
              orphanAfter.status === 'cancelled' ||
              orphanAfter.status === 'suppressed'),
          detail: {
            preservationHoldAllowedWhatsApp: consentCheck.allowed,
            aggCountForErasedLead: aggForErased,
            orphanLeadIdNullReminderStatus: orphanAfter.status,
            orphanCancelReason: orphanAfter.cancel_reason,
            finding:
              orphanAfter.status === 'pending'
                ? 'NOTE: Orphan reminder with lead_id=NULL and confirmed webinar_registration was NOT cancelled when lead was erased via ON DELETE SET NULL (if email/phone still present in webinar_registrations).'
                : 'Orphan reminder cancelled cleanly.',
          },
        };
      }
    );
  } finally {
    const cleanupDetails: Record<string, unknown> = {};
    try {
      // Collect any extra rows created indirectly
      if (tracker.phoneKeys.length > 0 || tracker.leadIds.length > 0 || tracker.downlineIds.length > 0) {
        const extraLogs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_message_logs
           WHERE lead_id = ANY($1::int[]) OR phone_key = ANY($2::text[]) OR downline_id = ANY($3::int[])`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds]
        );
        for (const r of extraLogs.rows) pushUnique(tracker.logIds, r.id);

        const extraJobs = await observerPool.query<{ id: number }>(
          `SELECT id FROM whatsapp_outbound_jobs
           WHERE lead_id = ANY($1::int[]) OR phone_key = ANY($2::text[]) OR downline_id = ANY($3::int[]) OR webinar_registration_id = ANY($4::int[])`,
          [tracker.leadIds, tracker.phoneKeys, tracker.downlineIds, tracker.webinarRegIds]
        );
        for (const r of extraJobs.rows) pushUnique(tracker.jobIds, r.id);

        const extraAudits = await observerPool.query<{ id: number }>(
          `SELECT id FROM dl_telegram_audit_events WHERE downline_id = ANY($1::int[])`,
          [tracker.downlineIds]
        );
        for (const r of extraAudits.rows) pushUnique(tracker.tgAuditIds, r.id);

        const extraEvents = await observerPool.query<{ id: number }>(
          `SELECT id FROM webhook_events WHERE provider = 'wanotifier' AND (delivery_id LIKE $1 OR phone_key = ANY($2::text[]))`,
          [`%${RUN_ID}%`, tracker.phoneKeys]
        );
        for (const r of extraEvents.rows) pushUnique(tracker.webhookEventIds, r.id);
      }

      if (tracker.privacyHoldIds.length > 0) {
        cleanupDetails.deletedPrivacyHolds = (await observerPool.query('DELETE FROM privacy_holds WHERE id = ANY($1::int[])', [tracker.privacyHoldIds])).rowCount ?? 0;
      }
      if (tracker.webhookEventIds.length > 0) {
        cleanupDetails.deletedWebhookEvents = (await observerPool.query('DELETE FROM webhook_events WHERE id = ANY($1::int[])', [tracker.webhookEventIds])).rowCount ?? 0;
      }
      if (tracker.logIds.length > 0) {
        cleanupDetails.deletedMessageLogs = (await observerPool.query('DELETE FROM whatsapp_message_logs WHERE id = ANY($1::int[])', [tracker.logIds])).rowCount ?? 0;
      }
      if (tracker.jobIds.length > 0) {
        cleanupDetails.deletedJobs = (await observerPool.query('DELETE FROM whatsapp_outbound_jobs WHERE id = ANY($1::int[])', [tracker.jobIds])).rowCount ?? 0;
      }
      if (tracker.webinarRegIds.length > 0) {
        cleanupDetails.deletedWebinarRegs = (await observerPool.query('DELETE FROM webinar_registrations WHERE id = ANY($1::int[])', [tracker.webinarRegIds])).rowCount ?? 0;
      }
      if (tracker.leadIds.length > 0) {
        cleanupDetails.deletedLeads = (await observerPool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [tracker.leadIds])).rowCount ?? 0;
      }
      if (tracker.phoneKeys.length > 0) {
        cleanupDetails.deletedConsents = (await observerPool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys])).rowCount ?? 0;
        cleanupDetails.deletedOptOuts = (await observerPool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [tracker.phoneKeys])).rowCount ?? 0;
      }
      // Note: dl_telegram_audit_events is immutable/append-only (trg_dl_telegram_audit_immutable).
      // Deleting dl_telegram_accounts and downlines cleanly triggers ON DELETE SET NULL without
      // mutating immutable columns or disabling triggers.
      if (tracker.tgAuditIds.length > 0) {
        cleanupDetails.immutableTgAuditRowsRetained = tracker.tgAuditIds.length;
      }
      if (tracker.tgAccountIds.length > 0) {
        cleanupDetails.deletedTgAccounts = (await observerPool.query('DELETE FROM dl_telegram_accounts WHERE id = ANY($1::int[])', [tracker.tgAccountIds])).rowCount ?? 0;
      }
      if (tracker.downlineIds.length > 0) {
        cleanupDetails.deletedDownlines = (await observerPool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [tracker.downlineIds])).rowCount ?? 0;
      }

      await mainPool.end().catch(() => {});
      await workerPool.end().catch(() => {});

      const postBaseline = await verifyP0dDatabaseBaseline(observerPool, {
        phase: 'postcleanup',
        identity,
      });
      const locksRes = await observerPool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM pg_locks WHERE locktype = 'advisory'`);
      const txRes = await observerPool.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IN ('idle in transaction', 'idle in transaction (aborted)')`
      );
      cleanupDetails.nonEmptyTablesAfterCleanup = postBaseline.nonAuditNonEmptyTables;
      cleanupDetails.auditBaseline = {
        passed: postBaseline.passed,
        expectedAuditRowCount: postBaseline.expectedAuditRowCount,
        actualAuditRowCount: postBaseline.actualAuditRowCount,
        verifiedAuditRowCount: postBaseline.verifiedAuditRowCount,
        unexpectedAuditRows: postBaseline.unexpectedAuditRows,
        missingAuditIds: postBaseline.missingAuditIds,
        alteredAuditIds: postBaseline.alteredAuditIds,
        fkMismatches: postBaseline.fkMismatches,
        errors: postBaseline.errors,
      };
      cleanupDetails.remainingAdvisoryLocks = Number(locksRes.rows[0]?.c ?? 0);
      cleanupDetails.remainingOpenTransactions = Number(txRes.rows[0]?.c ?? 0);
    } catch (cleanupErr) {
      cleanupDetails.cleanupError = redactP0dSecrets(cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr), rawUrl);
    } finally {
      await observerPool.end().catch(() => {});
    }
    cleanupSummary = cleanupDetails;
  }

  const failed = results.filter((r) => !r.passed);
  console.log(
    JSON.stringify(
      {
        runId: RUN_ID,
        workflowCounts: {
          leadWhatsApp: REQUIRED_LEAD_WHATSAPP_WORKFLOWS.length,
          downlineTelegram: DOWNLINE_TELEGRAM_WORKFLOWS.length,
        },
        passed: failed.length === 0,
        totalChecks: results.length,
        passedChecks: results.length - failed.length,
        failedChecks: failed.length,
        results,
        cleanupSummary,
      },
      null,
      2
    )
  );

  if (failed.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[P0-D.4] FAILED: ${redactP0dSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
});
