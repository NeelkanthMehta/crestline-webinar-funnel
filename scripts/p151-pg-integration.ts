import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import {
  CONVERSION_CONTEXT_EVENT_TYPE,
  CONVERSION_OUTCOME_EVENT_TYPE,
  CONVERSION_STORAGE_PROVIDER,
  handleInboundConversionMessage,
  loadActiveConversionContext,
} from '../server/conversionFlow.ts';
import {
  acquireWebhookDispatchFence,
  claimDurableWebhookEvent,
  claimLogicalInboundMessageKey,
  claimRecoverableWebhookEvent,
  findMatchingSponsorDownline,
  findRecoverableWebhookEvents,
  markStaleDispatchedWebhookEventsUncertain,
  pickCampaignFallbackDownline,
  type DownlineRecord,
  type QueryRunner,
  updateDurableWebhookEventStatus,
} from '../server/db.ts';
import {
  prepareAndPersistPostBookingJobs,
  validateTransactionalJobEligibility,
} from '../server/notificationScheduler.ts';
import {
  assertP0dBaselinePassed,
  verifyP0dDatabaseBaseline,
} from '../server/p0dAuditBaseline.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  createP0dAuthorizedPool,
} from '../server/p0dIntegrationMode.ts';
import {
  loadP0dConnectionUrlFromFile,
  P0D_ENV_FILE_NAME,
  redactP0dSecrets,
} from '../server/p0dIntegrationRunner.ts';
import {
  executeControlledManualLeadErasure,
  scanResidualPiiForLead,
} from '../server/privacyManualErasure.ts';
import { evaluateWebhookEventRetention } from '../server/privacyRetention.ts';
import {
  createWaNotifierWebhookHandler,
  recoverPendingWaNotifierWebhooks,
} from '../server/wanotifierWebhook.ts';
import type { WhatsAppSendRequest, WhatsAppSendResult } from '../server/whatsapp.ts';

/**
 * P1.5.1 / P1.5.2 Isolated PostgreSQL Integration Test Suite (Suites A–F).
 *
 * Isolation & safety guarantees:
 * - Requires `--mode=integration` AND `ALLOW_P0D_INTEGRATION_WRITES=true`.
 * - Reads exclusively `P0D_TEST_DATABASE_URL` from `.env.p0d.local` (no dotenv / no server/db.ts fallback).
 * - Blocks `globalThis.fetch` so zero real external provider calls can occur.
 * - Verifies preflight and postcleanup immutable audit baseline via `verifyP0dDatabaseBaseline`.
 * - Runs all `executeControlledManualLeadErasure` assertions inside `BEGIN ... ROLLBACK`
 *   so zero permanent undeletable rows are written to `privacy_audit_events`.
 * - Cleans up only synthetic mutable rows created by this run.
 */

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`P1.5.2 safety guard: outbound fetch(${u}) is strictly prohibited.`);
}) as typeof fetch;

function makeServiceWindow(nowMs: number, eventId: string) {
  const inboundIso = new Date(nowMs - 60_000).toISOString();
  const expiresIso = new Date(nowMs - 60_000 + 24 * 60 * 60 * 1000).toISOString();
  return {
    isAuthenticatedInbound: true,
    sourceEventId: eventId,
    sourceMessageId: `wamid-${eventId}`,
    inboundTimestampIso: inboundIso,
    inboundTimestampSource: 'data.message.created_datetime',
    serviceWindowExpiresAtIso: expiresIso,
    replyPurpose: 'requested_conversion_reply' as const,
  };
}

function makeSignedInboundReqRes(input: {
  secret: string;
  phone: string;
  text: string;
  deliveryId: string;
  messageId: string;
  createdDatetime: string;
  firstName?: string;
  lastName?: string;
}) {
  const bodyObj = {
    event: 'message.received',
    data: {
      contact: {
        whatsapp_number: input.phone,
        first_name: input.firstName ?? 'Synth',
        last_name: input.lastName ?? 'Prospect',
        subscription: 'subscribed',
      },
      message: {
        wa_message_id: input.messageId,
        created_datetime: input.createdDatetime,
        type: 'text',
        text: { body: input.text },
      },
    },
  };
  const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const signature = crypto.createHmac('sha256', input.secret).update(rawBody).digest('hex');

  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const req = {
    headers: {
      'x-notifier-signature': signature,
      'x-notifier-event': 'message.received',
      'x-notifier-delivery-id': input.deliveryId,
    },
    body: rawBody,
  } as unknown as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;

  return { req, res, get: () => ({ statusCode, body: jsonBody }) };
}

async function main() {
  assertP0dIntegrationWriteAuthorized(process.argv.slice(2), process.env);
  const envFilePath = path.resolve(process.cwd(), P0D_ENV_FILE_NAME);
  const rawUrl = loadP0dConnectionUrlFromFile(envFilePath);
  const { pool, identity } = createP0dAuthorizedPool(rawUrl, { max: 6 });
  const freshPool = createP0dAuthorizedPool(rawUrl, { max: 2 }).pool;

  const createdLeadIds: number[] = [];
  const createdDownlineIds: number[] = [];
  const createdSessionIds: string[] = [];
  const createdPhoneKeys = new Set<string>();
  const createdPrivacyReqIds: number[] = [];
  const createdHoldIds: number[] = [];
  const createdAppMetaKeys: string[] = [];
  const createdWebhookDeliveryIds = new Set<string>();
  const telegramSends: Array<{ workflow: string; downlineId: number | null }> = [];
  const whatsappSends: Array<{ workflow: string; destinationPhone: string }> = [];
  const results: Record<string, string> = {};

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runHex = crypto.randomBytes(3).toString('hex');
  const tag = `p152_${nowMs}_${runHex}`;

  // Synthetic webhook secret generated per run (not a real credential)
  const webhookSecret = `synth_wh_${crypto.randomBytes(16).toString('hex')}`;

  const preflightReport = await verifyP0dDatabaseBaseline(pool, {
    phase: 'preflight',
    identity,
    allowBootstrapInitialOnly: false,
  });
  assertP0dBaselinePassed(preflightReport);
  console.log(
    '[P1.5.2 PG] Connected:',
    JSON.stringify({
      branch: identity.branch,
      endpoint: identity.endpointId,
      db: identity.database,
      preflightNonAuditEmpty: `${preflightReport.nonAuditEmptyTableCount}/${preflightReport.nonAuditTablesChecked}`,
      preflightAuditVerified: `${preflightReport.verifiedAuditRowCount}/${preflightReport.expectedAuditRowCount}`,
    })
  );

  const preMaxWhRes = await pool.query<{ max_id: number }>(
    'SELECT COALESCE(MAX(id), 0)::int AS max_id FROM webhook_events'
  );
  const preMaxWebhookId = preMaxWhRes.rows[0]?.max_id ?? 0;

  async function seedDownline(
    slotNum: number,
    code: string,
    name: string,
    memberId: string,
    phone: string,
    city = 'Mumbai'
  ): Promise<DownlineRecord> {
    const res = await pool.query<DownlineRecord>(
      `INSERT INTO downlines (slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, 0, $7)
       RETURNING *`,
      [slotNum, code, memberId, name, phone, city, nowIso]
    );
    createdDownlineIds.push(res.rows[0].id);
    return res.rows[0];
  }

  async function seedLead(
    name: string,
    phone: string,
    downlineId: number | null,
    sponsorCode: string | null
  ): Promise<{ id: number; sessionId: string; email: string }> {
    const sid = `${tag}_sid_${createdSessionIds.length + 1}`;
    const email = `${sid}@example.test`;
    createdSessionIds.push(sid);
    createdPhoneKeys.add(phone.replace(/\D/g, '').slice(-10));
    await pool.query(
      `INSERT INTO funnel_sessions (session_id, utm_source, utm_campaign, utm_content, ref_id, browser_env, browser_group, user_agent, created_at)
       VALUES ($1, 'direct', 'p152', 'test', $2, 'Chrome', 'standard', $3, $4)`,
      [sid, sponsorCode || 'DIRECT', `UA-${name}`, nowIso]
    );
    const res = await pool.query<{ id: number }>(
      `INSERT INTO leads (
         session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
         ref_id, sponsor_id, assigned_downline_id, booking_status, created_at, whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed
       ) VALUES ($1, $2, 30, '26-35', 'Other', 'Mumbai', 'Tier 1', $3, $4, $5, $5, $6, 'booked', $7, TRUE, FALSE, FALSE)
       RETURNING id`,
      [sid, name, phone, email, sponsorCode || 'DIRECT', downlineId, nowIso]
    );
    createdLeadIds.push(res.rows[0].id);
    return { id: res.rows[0].id, sessionId: sid, email };
  }

  const fakeEnv = {
    WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
    TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
    WANOTIFIER_API_KEY: 'synth_mock_api_key',
  };

  const baseDeps = {
    runner: pool,
    getNowMs: () => nowMs,
    getEnv: () => fakeEnv,
    checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
    sendTelegramNotification: async (req: { workflow: string; downlineId: number | null }) => {
      telegramSends.push({ workflow: req.workflow, downlineId: req.downlineId });
      return {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted' as const,
        retryable: false,
        provider: 'telegram',
        workflow: req.workflow as 'conversion_sponsor_discussion_dl',
        recipientPhone: null,
        httpStatus: 200,
        providerMessageId: `mock-tg-${telegramSends.length}`,
        providerResponse: { ok: true },
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };
    },
  };

  const mockSendWhatsApp = async (req: WhatsAppSendRequest): Promise<WhatsAppSendResult> => {
    whatsappSends.push({ workflow: req.workflow, destinationPhone: req.destinationPhone });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'wanotifier',
      workflow: req.workflow,
      recipientPhone: req.destinationPhone,
      httpStatus: 200,
      providerMessageId: `mock-wa-${whatsappSends.length}`,
      providerResponse: { error: false },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  try {
    // Seed 2 distinct synthetic sponsors + synthetic proprietor (zero real personal data)
    const sponsorA = await seedDownline(9901, `PA_${runHex}`, 'Sponsor Alpha', '910-000-111-222', '919800001001', 'Mumbai');
    const sponsorB = await seedDownline(9902, `PB_${runHex}`, 'Sponsor Beta', '910000333444', '919800001002', 'Pune');
    const propDl = await seedDownline(9903, `PP_${runHex}`, 'Proprietor Test', '910000999888', '919800009999', 'Mumbai');

    // === A. JOIN conversation persistence, expiry, and retention classification ===
    const phoneA = '9870001001';
    const leadARec = await seedLead(`ConvLeadA_${tag}`, phoneA, sponsorA.id, sponsorA.sponsor_code);
    const leadA = leadARec.id;
    const joinA = await handleInboundConversionMessage(
      {
        phoneKey: phoneA,
        rawPhone: `+91${phoneA}`,
        inboundTexts: ['JOIN'],
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: `${tag}_del_join_a`,
        messageId: `${tag}_msg_join_a`,
        serviceWindow: makeServiceWindow(nowMs, `${tag}_del_join_a`),
        nowMs,
      },
      baseDeps
    );
    assert.equal(joinA.action, 'join_menu_sent');
    assert.ok(joinA.journeyId);

    // Retrieve context from a completely fresh pool connection
    const loadedFresh = await loadActiveConversionContext(phoneA, nowMs, freshPool);
    assert.ok(loadedFresh);
    assert.equal(loadedFresh.journeyId, joinA.journeyId);
    assert.equal(loadedFresh.leadId, leadA);
    assert.equal(loadedFresh.downlineId, sponsorA.id);

    // Retention evaluator MUST protect active unexpired conversion context
    const retentionActive = evaluateWebhookEventRetention(
      {
        id: 1,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: loadedFresh,
      },
      { assessedAtMs: nowMs }
    );
    assert.ok(
      retentionActive.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'),
      'Active unexpired conversion context must be protected from retention cleanup'
    );

    // Expired context rejects selection
    const afterExpiryMs = nowMs + 25 * 60 * 60 * 1000;
    const expiredLoaded = await loadActiveConversionContext(phoneA, afterExpiryMs, freshPool);
    assert.equal(expiredLoaded, null);

    // Retention evaluator MUST NOT indefinitely classify expired conversion context as unresolved
    // solely because its stored status is 'active'.
    const retentionExpired25h = evaluateWebhookEventRetention(
      {
        id: 1,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: loadedFresh,
      },
      { assessedAtMs: afterExpiryMs }
    );
    assert.ok(
      !retentionExpired25h.reasons.includes('UNRESOLVED_WEBHOOK_PROCESSING'),
      `Expired conversion context (25h elapsed) must NOT remain UNRESOLVED_WEBHOOK_PROCESSING; got reasons=${retentionExpired25h.reasons.join(',')}`
    );
    assert.equal(retentionExpired25h.classification, 'not_yet_eligible');

    const retentionExpired31d = evaluateWebhookEventRetention(
      {
        id: 1,
        eventType: CONVERSION_CONTEXT_EVENT_TYPE,
        status: 'processed',
        processedAt: nowIso,
        recoveryPayload: loadedFresh,
      },
      { assessedAtMs: nowMs + 31 * 24 * 60 * 60 * 1000 }
    );
    assert.equal(
      retentionExpired31d.classification,
      'eligible_for_admin_review',
      `Expired conversion context past 30d must be eligible_for_admin_review; got ${retentionExpired31d.classification} (${retentionExpired31d.reasons.join(',')})`
    );

    // Option 2 produces exact Forever India URL from sponsorA hyphenated member_id
    const opt2A = await handleInboundConversionMessage(
      {
        phoneKey: phoneA,
        rawPhone: `+91${phoneA}`,
        inboundTexts: ['2'],
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: `${tag}_del_opt2_a`,
        messageId: `${tag}_msg_opt2_a`,
        serviceWindow: makeServiceWindow(nowMs, `${tag}_del_opt2_a`),
        nowMs,
      },
      baseDeps
    );
    assert.equal(opt2A.action, 'option_2_ready_to_join');
    assert.equal(opt2A.signupLinkFound, true);
    assert.ok(opt2A.replyBody?.includes('https://foreverliving.com/join?store=IND&language=en-US&fboId=910000111222'));

    // Deliberate fresh JOIN starts new journey without corrupting prior outcome
    const joinA2 = await handleInboundConversionMessage(
      {
        phoneKey: phoneA,
        rawPhone: `+91${phoneA}`,
        inboundTexts: ['join'],
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: `${tag}_del_join_a2`,
        messageId: `${tag}_msg_join_a2`,
        serviceWindow: makeServiceWindow(nowMs, `${tag}_del_join_a2`),
        nowMs,
      },
      baseDeps
    );
    assert.notEqual(joinA2.journeyId, joinA.journeyId);
    const outARes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = $1 AND event_type = $2 AND phone_key = $3`,
      [CONVERSION_STORAGE_PROVIDER, CONVERSION_OUTCOME_EVENT_TYPE, phoneA]
    );
    assert.equal(outARes.rows[0].cnt, 1);
    results.A_persistence_and_expiry = 'PASS';

    // === B. Concurrent and conflicting conversion selections ===
    const phoneB = '9870001002';
    await seedLead(`ConvLeadB_${tag}`, phoneB, sponsorB.id, sponsorB.sponsor_code);
    const joinB = await handleInboundConversionMessage(
      {
        phoneKey: phoneB,
        rawPhone: `+91${phoneB}`,
        inboundTexts: ['JOIN'],
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: `${tag}_del_join_b`,
        messageId: `${tag}_msg_join_b`,
        serviceWindow: makeServiceWindow(nowMs, `${tag}_del_join_b`),
        nowMs,
      },
      baseDeps
    );
    const sendsBeforeB = telegramSends.length;
    const raceResults = await Promise.all([
      handleInboundConversionMessage(
        {
          phoneKey: phoneB,
          rawPhone: `+91${phoneB}`,
          inboundTexts: ['1'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: `${tag}_race_1a`,
          messageId: `${tag}_race_m1a`,
          serviceWindow: makeServiceWindow(nowMs, `${tag}_race_1a`),
          nowMs,
        },
        baseDeps
      ),
      handleInboundConversionMessage(
        {
          phoneKey: phoneB,
          rawPhone: `+91${phoneB}`,
          inboundTexts: ['1'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: `${tag}_race_1b`,
          messageId: `${tag}_race_m1b`,
          serviceWindow: makeServiceWindow(nowMs, `${tag}_race_1b`),
          nowMs,
        },
        baseDeps
      ),
      handleInboundConversionMessage(
        {
          phoneKey: phoneB,
          rawPhone: `+91${phoneB}`,
          inboundTexts: ['2'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: `${tag}_race_2`,
          messageId: `${tag}_race_m2`,
          serviceWindow: makeServiceWindow(nowMs, `${tag}_race_2`),
          nowMs,
        },
        baseDeps
      ),
    ]);
    const winners = raceResults.filter(
      (r) => r.action === 'option_1_speak_to_sponsor' || r.action === 'option_2_ready_to_join'
    );
    assert.equal(winners.length, 1, `Expected exactly 1 race winner, got ${winners.length}`);
    assert.equal(telegramSends.length - sendsBeforeB, 1);
    const outBRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = $1 AND event_type = $2 AND phone_key = $3`,
      [CONVERSION_STORAGE_PROVIDER, CONVERSION_OUTCOME_EVENT_TYPE, phoneB]
    );
    assert.equal(outBRes.rows[0].cnt, 1);
    const jobBRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM whatsapp_outbound_jobs WHERE job_key LIKE $1`,
      [`%conv:${joinB.journeyId}`]
    );
    assert.equal(jobBRes.rows[0].cnt, 1);
    results.B_concurrency = 'PASS';

    // === C. Transaction failure, rollback and safe inbound recovery ===
    const phoneC = '9870001003';
    await seedLead(`ConvLeadC_${tag}`, phoneC, sponsorA.id, sponsorA.sponsor_code);
    const joinC = await handleInboundConversionMessage(
      {
        phoneKey: phoneC,
        rawPhone: `+91${phoneC}`,
        inboundTexts: ['JOIN'],
        parsedRefId: 'DIRECT',
        optAction: null,
        deliveryId: `${tag}_del_join_c`,
        messageId: `${tag}_msg_join_c`,
        serviceWindow: makeServiceWindow(nowMs, `${tag}_del_join_c`),
        nowMs,
      },
      baseDeps
    );
    // Inject failure on outbound job insert inside the atomic transaction
    const failingPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          release: () => client.release(),
          query: async <T extends Record<string, unknown>>(text: string, params?: unknown[]) => {
            if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
              throw new Error('INJECTED_JOB_INSERT_FAILURE');
            }
            return client.query<T>(text, params);
          },
        };
      },
      query: ((text: string, params?: unknown[]) => pool.query(text, params)) as QueryRunner['query'],
    } as unknown as QueryRunner;

    // C1: Direct conversion tx rollback
    await assert.rejects(
      handleInboundConversionMessage(
        {
          phoneKey: phoneC,
          rawPhone: `+91${phoneC}`,
          inboundTexts: ['1'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: `${tag}_fail_c1`,
          messageId: `${tag}_fail_mc1`,
          serviceWindow: makeServiceWindow(nowMs, `${tag}_fail_c1`),
          nowMs,
        },
        { ...baseDeps, runner: failingPool }
      ),
      /INJECTED_JOB_INSERT_FAILURE/
    );
    const afterFailCtx = await loadActiveConversionContext(phoneC, nowMs, freshPool);
    assert.ok(afterFailCtx, 'Context must stay active after rolled-back conversion tx');
    assert.equal(afterFailCtx.journeyId, joinC.journeyId);
    const afterFailOut = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = $1 AND event_type = $2 AND phone_key = $3`,
      [CONVERSION_STORAGE_PROVIDER, CONVERSION_OUTCOME_EVENT_TYPE, phoneC]
    );
    assert.equal(afterFailOut.rows[0].cnt, 0);

    // C2: End-to-end WANotifier webhook failure -> MUST NOT be hijacked by funnel-link cron recovery,
    // AND same deliveryId retry MUST safely recover the conversion flow!
    const delC2 = `${tag}_wh_fail_c2`;
    const msgC2 = `${tag}_wh_msg_c2`;
    createdWebhookDeliveryIds.add(delC2);
    createdWebhookDeliveryIds.add(`msg:${msgC2}`);

    const makeWebhookHandler = (runnerForConv: QueryRunner) =>
      createWaNotifierWebhookHandler({
        getWebhookSecret: () => webhookSecret,
        getAppUrl: () => 'https://example.invalid',
        getNowMs: () => nowMs,
        getEnv: () => fakeEnv,
        runner: pool,
        claimEvent: (inp) => claimDurableWebhookEvent(inp, pool),
        claimLogicalMessageKey: (p, m, w) => claimLogicalInboundMessageKey(p, m, w, pool),
        acquireDispatchFence: (id, inp) => acquireWebhookDispatchFence(id, inp, pool),
        updateEventStatus: (id, upd) => updateDurableWebhookEventStatus(id, upd, pool),
        upsertWhatsAppReferral: async () => true,
        findWhatsAppReferralByPhone: async () => null,
        recordOptOut: async () => true,
        clearOptOut: async () => true,
        suppressPendingJobs: async () => 0,
        recordMeaningfulInteractionByPhone: async () => undefined,
        sendWhatsAppNotification: mockSendWhatsApp,
        conversionDeps: {
          ...baseDeps,
          runner: runnerForConv,
        },
      });

    const failingWebhook = makeWebhookHandler(failingPool);
    const c2FailCall = makeSignedInboundReqRes({
      secret: webhookSecret,
      phone: `+91${phoneC}`,
      text: '1',
      deliveryId: delC2,
      messageId: msgC2,
      createdDatetime: new Date(nowMs - 60_000).toISOString(),
    });
    await failingWebhook(c2FailCall.req, c2FailCall.res);
    assert.equal(c2FailCall.get().statusCode, 500, 'Failed conversion webhook should return 500 for retry');

    // Context must still be active and zero outcome persisted
    const afterC2FailCtx = await loadActiveConversionContext(phoneC, nowMs, freshPool);
    assert.ok(afterC2FailCtx);
    assert.equal(afterC2FailCtx.journeyId, joinC.journeyId);
    const afterC2FailOut = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = $1 AND event_type = $2 AND phone_key = $3`,
      [CONVERSION_STORAGE_PROVIDER, CONVERSION_OUTCOME_EVENT_TYPE, phoneC]
    );
    assert.equal(afterC2FailOut.rows[0].cnt, 0);

    // Cron funnel-link recovery MUST NOT hijack the failed conversion event!
    const recoverableBeforeCron = await findRecoverableWebhookEvents('wanotifier', 50, pool);
    assert.equal(
      recoverableBeforeCron.some((r) => r.delivery_id === delC2),
      false,
      'Failed conversion webhook must NOT be picked up by funnel-link cron recovery'
    );
    const waBeforeCron = whatsappSends.length;
    await recoverPendingWaNotifierWebhooks({
      runner: pool,
      getNowMs: () => nowMs,
      getEnv: () => fakeEnv,
      getAppUrl: () => 'https://example.invalid',
      findRecoverableEvents: (p, l) => findRecoverableWebhookEvents(p, l, pool),
      claimRecoverableEvent: (id) => claimRecoverableWebhookEvent(id, pool),
      markStaleUncertainEvents: (p, l) => markStaleDispatchedWebhookEventsUncertain(p, l, pool),
      acquireDispatchFence: (id, inp) => acquireWebhookDispatchFence(id, inp, pool),
      updateEventStatus: (id, upd) => updateDurableWebhookEventStatus(id, upd, pool),
      upsertWhatsAppReferral: async () => true,
      findWhatsAppReferralByPhone: async () => null,
      recordOptOut: async () => true,
      clearOptOut: async () => true,
      suppressPendingJobs: async () => 0,
      sendWhatsAppNotification: mockSendWhatsApp,
    });
    assert.equal(
      whatsappSends.length,
      waBeforeCron,
      'Cron recovery must NOT send a stray funnel_link_reply for a failed conversion event'
    );

    // Retry with the EXACT SAME deliveryId succeeds cleanly and creates exactly 1 outcome + 1 job
    const healthyWebhook = makeWebhookHandler(pool);
    const c2RetryCall = makeSignedInboundReqRes({
      secret: webhookSecret,
      phone: `+91${phoneC}`,
      text: '1',
      deliveryId: delC2,
      messageId: msgC2,
      createdDatetime: new Date(nowMs - 60_000).toISOString(),
    });
    await healthyWebhook(c2RetryCall.req, c2RetryCall.res);
    assert.equal(
      c2RetryCall.get().statusCode,
      200,
      `Retry of failed conversion webhook must return 200; got ${c2RetryCall.get().statusCode}`
    );
    assert.equal(
      c2RetryCall.get().body.duplicate,
      undefined,
      'Failed conversion webhook must NOT be permanently consumed as a duplicate'
    );
    assert.equal(c2RetryCall.get().body.conversionAction, 'option_1_speak_to_sponsor');

    const afterC2Out = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events WHERE provider = $1 AND event_type = $2 AND phone_key = $3`,
      [CONVERSION_STORAGE_PROVIDER, CONVERSION_OUTCOME_EVENT_TYPE, phoneC]
    );
    assert.equal(afterC2Out.rows[0].cnt, 1);
    const afterC2Jobs = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM whatsapp_outbound_jobs WHERE job_key LIKE $1`,
      [`%conv:${joinC.journeyId}`]
    );
    assert.equal(afterC2Jobs.rows[0].cnt, 1);
    results.C_tx_rollback_recovery = 'PASS';

    // === D. Privacy erasure, sibling preservation and privacy holds (ROLLBACK-ONLY so privacy_audit_events stays 0) ===
    const eraseClient = await pool.connect();
    try {
      // D1: Active hold blocks erasure
      const holdLead = (await seedLead(`HoldLead_${tag}`, '9870001004', sponsorA.id, sponsorA.sponsor_code)).id;
      const reqHold = await eraseClient.query<{ id: number }>(
        `INSERT INTO privacy_requests (request_ref, subject_lead_id, request_type, status, source, identity_verified, identity_verified_at, created_by_ref, notes_sanitized)
         VALUES ($1, $2, 'erasure', 'approved', 'admin_manual', TRUE, NOW(), 'p152', 'p152 hold test') RETURNING id`,
        [`REQ_HOLD_${tag}`, holdLead]
      );
      createdPrivacyReqIds.push(reqHold.rows[0].id);
      const holdRow = await eraseClient.query<{ id: number }>(
        `INSERT INTO privacy_holds (hold_ref, scope_type, lead_id, hold_type, status, reason_code, reason_summary, placed_by_ref)
         VALUES ($1, 'lead', $2, 'legal_compliance', 'active', 'LEGAL_HOLD', 'p152 test hold', 'p152') RETURNING id`,
        [`HOLD_${tag}`, holdLead]
      );
      createdHoldIds.push(holdRow.rows[0].id);
      await eraseClient.query('BEGIN');
      try {
        const holdResult = await executeControlledManualLeadErasure(eraseClient, {
          leadId: holdLead,
          privacyRequestId: reqHold.rows[0].id,
          actorRef: 'p152',
          basis: 'verified_erasure_request',
          identityVerified: true,
          assessedAtMs: nowMs,
        });
        assert.equal(holdResult.erased, false);
        assert.equal(holdResult.blockedReason, 'ACTIVE_PRIVACY_HOLD');
      } finally {
        await eraseClient.query('ROLLBACK');
      }

      // D2: Erase leadA inside ROLLBACK-only tx (has active conv:ctx + completed conv:outcome + conversion Telegram job)
      const reqA = await eraseClient.query<{ id: number }>(
        `INSERT INTO privacy_requests (request_ref, subject_lead_id, request_type, status, source, identity_verified, identity_verified_at, created_by_ref, notes_sanitized)
         VALUES ($1, $2, 'erasure', 'approved', 'admin_manual', TRUE, NOW(), 'p152', 'p152 erase test') RETURNING id`,
        [`REQ_A_${tag}`, leadA]
      );
      createdPrivacyReqIds.push(reqA.rows[0].id);
      await eraseClient.query('BEGIN');
      try {
        const eraseA = await executeControlledManualLeadErasure(eraseClient, {
          leadId: leadA,
          privacyRequestId: reqA.rows[0].id,
          actorRef: 'p152',
          basis: 'verified_erasure_request',
          identityVerified: true,
          assessedAtMs: nowMs,
        });
        assert.equal(eraseA.erased, true, `Expected leadA erased; got blocked=${eraseA.blockedReason} (${eraseA.detail})`);
        assert.ok(eraseA.auditEventId !== null);
        const residualA = await scanResidualPiiForLead(eraseClient, {
          name: `ConvLeadA_${tag}`,
          email: leadARec.email,
          sessionId: leadARec.sessionId,
          phoneKey: phoneA,
          auditEventId: eraseA.auditEventId,
          privacyRequestId: reqA.rows[0].id,
          expectSharedPhoneRecordsRemoved: true,
          expectSessionScrubbed: true,
        });
        assert.deepEqual(residualA, [], `Residual PII found for leadA: ${residualA.join(', ')}`);

        const tombRes = await eraseClient.query<{
          id: number;
          delivery_id: string;
          phone_key: string | null;
          status: string;
          recovery_payload: Record<string, unknown>;
        }>(
          `SELECT id, delivery_id, phone_key, status, recovery_payload
           FROM webhook_events
           WHERE provider = $1 AND delivery_id LIKE 'erased:conv:%' AND id > $2`,
          [CONVERSION_STORAGE_PROVIDER, preMaxWebhookId]
        );
        assert.ok(tombRes.rows.length >= 2, `Expected both context and outcome tombstoned; got ${tombRes.rows.length}`);
        for (const r of tombRes.rows) {
          assert.equal(r.phone_key, null);
          assert.equal(r.status, 'ignored');
          assert.equal(r.recovery_payload.redacted, true);
          assert.equal(r.recovery_payload.status, 'erased');
          assert.ok(!r.delivery_id.includes(phoneA));
          const tombRet = evaluateWebhookEventRetention(
            {
              id: r.id,
              eventType: CONVERSION_CONTEXT_EVENT_TYPE,
              status: r.status,
              processedAt: nowIso,
              recoveryPayload: r.recovery_payload,
            },
            { assessedAtMs: nowMs + 31 * 24 * 60 * 60 * 1000 }
          );
          assert.equal(tombRet.classification, 'eligible_for_admin_review');
        }

        // Subsequent numbered reply after erasure sees no active context
        const afterEraseCtx = await loadActiveConversionContext(phoneA, nowMs, eraseClient);
        assert.equal(afterEraseCtx, null);
      } finally {
        await eraseClient.query('ROLLBACK');
      }

      // D3: Surviving sibling lead sharing phone keeps its legitimate conversion context
      const phoneSib = '9870001005';
      const sib1 = (await seedLead(`Sib1_${tag}`, phoneSib, sponsorA.id, sponsorA.sponsor_code)).id;
      await handleInboundConversionMessage(
        {
          phoneKey: phoneSib,
          rawPhone: `+91${phoneSib}`,
          inboundTexts: ['JOIN'],
          parsedRefId: 'DIRECT',
          optAction: null,
          deliveryId: `${tag}_sib1_j`,
          messageId: `${tag}_sib1_mj`,
          serviceWindow: makeServiceWindow(nowMs, `${tag}_sib1_j`),
          nowMs,
        },
        baseDeps
      );
      const sib2 = (await seedLead(`Sib2_${tag}`, phoneSib, sponsorA.id, sponsorA.sponsor_code)).id;
      const reqSib = await eraseClient.query<{ id: number }>(
        `INSERT INTO privacy_requests (request_ref, subject_lead_id, request_type, status, source, identity_verified, identity_verified_at, created_by_ref, notes_sanitized)
         VALUES ($1, $2, 'erasure', 'approved', 'admin_manual', TRUE, NOW(), 'p152', 'p152 sibling test') RETURNING id`,
        [`REQ_SIB_${tag}`, sib2]
      );
      createdPrivacyReqIds.push(reqSib.rows[0].id);
      await eraseClient.query('BEGIN');
      try {
        const eraseSib2 = await executeControlledManualLeadErasure(eraseClient, {
          leadId: sib2,
          privacyRequestId: reqSib.rows[0].id,
          actorRef: 'p152',
          basis: 'verified_erasure_request',
          identityVerified: true,
          assessedAtMs: nowMs,
        });
        assert.equal(eraseSib2.erased, true, `Expected sib2 erased; got ${eraseSib2.blockedReason}`);
        assert.equal(eraseSib2.sharedPhoneRecordsPreservedForSibling, true);
        // sib1's active conversion context MUST survive inside the transaction!
        const sib1Ctx = await loadActiveConversionContext(phoneSib, nowMs, eraseClient);
        assert.ok(sib1Ctx);
        assert.equal(sib1Ctx.leadId, sib1);
      } finally {
        await eraseClient.query('ROLLBACK');
      }

      results.D_privacy_erasure = 'PASS';
    } finally {
      eraseClient.release();
    }

    // === E. Cal.id dual-recipient Telegram notification jobs ===
    const calPhone = '9870001006';
    const calLeadId = (await seedLead(`CalLead_${tag}`, calPhone, sponsorA.id, sponsorA.sponsor_code)).id;
    const calStartIso = new Date(nowMs + 2 * 24 * 60 * 60 * 1000).toISOString();
    await pool.query(
      `UPDATE leads SET booking_status = 'booked', cal_booking_uid = $2, appointment_start_at = $3::timestamptz WHERE id = $1`,
      [calLeadId, `${tag}_cal_uid`, calStartIso]
    );
    const propEnv = { ...fakeEnv, PROPRIETOR_DOWNLINE_ID: String(propDl.id) };
    const dualPrep = await prepareAndPersistPostBookingJobs(
      {
        bookingType: 'cal_id',
        bookingKeySuffix: `cal:${tag}_uid`,
        lead: { id: calLeadId, name: `CalLead_${tag}`, phone: calPhone, email: 'cal@example.test' },
        downlineId: sponsorA.id,
        eventName: '1-on-1 Discussion',
        eventStartUtc: calStartIso,
        leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
        dlJoinUrl: 'https://meet.google.com/abc-defg-hij',
        bookingRef: `${tag}_REF`,
      },
      pool,
      {
        getEnv: () => propEnv,
        getNowMs: () => nowMs,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      }
    );
    assert.ok(dualPrep.dlConfirmJob);
    assert.ok(dualPrep.proprietorConfirmJob);
    assert.notEqual(dualPrep.dlConfirmJob.downline_id, dualPrep.proprietorConfirmJob.downline_id);
    assert.deepEqual(dualPrep.dlConfirmJob.payload.variables, dualPrep.proprietorConfirmJob.payload.variables);

    // Same person (proprietor === sponsor) produces 1 job
    const samePrep = await prepareAndPersistPostBookingJobs(
      {
        bookingType: 'cal_id',
        bookingKeySuffix: `cal:${tag}_same`,
        lead: { id: calLeadId, name: `CalLead_${tag}`, phone: calPhone, email: 'cal@example.test' },
        downlineId: propDl.id,
        eventName: '1-on-1 Discussion',
        eventStartUtc: calStartIso,
        leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
        dlJoinUrl: 'https://meet.google.com/abc-defg-hij',
        bookingRef: `${tag}_SAME`,
      },
      pool,
      {
        getEnv: () => propEnv,
        getNowMs: () => nowMs,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      }
    );
    assert.ok(samePrep.dlConfirmJob);
    assert.equal(samePrep.proprietorConfirmJob, null);

    // Duplicate booking event does not duplicate jobs
    const dupPrep = await prepareAndPersistPostBookingJobs(
      {
        bookingType: 'cal_id',
        bookingKeySuffix: `cal:${tag}_uid`,
        lead: { id: calLeadId, name: `CalLead_${tag}`, phone: calPhone, email: 'cal@example.test' },
        downlineId: sponsorA.id,
        eventName: '1-on-1 Discussion',
        eventStartUtc: calStartIso,
        leadJoinUrl: 'https://meet.google.com/abc-defg-hij',
        dlJoinUrl: 'https://meet.google.com/abc-defg-hij',
        bookingRef: `${tag}_REF`,
      },
      pool,
      {
        getEnv: () => propEnv,
        getNowMs: () => nowMs,
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      }
    );
    assert.equal(dupPrep.dlConfirmJob, null);
    assert.equal(dupPrep.proprietorConfirmJob, null);

    // Eligibility check against real PG for persisted Cal.id Telegram job
    const calJobEligibility = await validateTransactionalJobEligibility(dualPrep.dlConfirmJob, pool, {
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
    });
    assert.deepEqual(calJobEligibility, { action: 'dispatch' });
    results.E_cal_id_dual_recipient = 'PASS';

    // === F. Targeted regressions for affected existing functionality ===
    // F1: wanotifier_conversion records are isolated from wanotifier recovery and stale-marking
    const convRecs = await findRecoverableWebhookEvents(CONVERSION_STORAGE_PROVIDER, 50, pool);
    assert.equal(convRecs.length, 0, 'Conversion records must never be returned by findRecoverableWebhookEvents');
    const markedStaleConv = await markStaleDispatchedWebhookEventsUncertain(CONVERSION_STORAGE_PROVIDER, 50, pool);
    assert.equal(markedStaleConv, 0, 'Conversion records must never be marked uncertain by stale webhook sweeper');

    // F2: Existing sponsor lock & campaign fallback routing still work cleanly
    const matchedByCode = await findMatchingSponsorDownline(sponsorA.sponsor_code, null, pool);
    assert.ok(matchedByCode);
    assert.equal(matchedByCode.id, sponsorA.id);
    const matchedByHyphenId = await findMatchingSponsorDownline('910-000-111-222', null, pool);
    assert.ok(matchedByHyphenId);
    assert.equal(matchedByHyphenId.id, sponsorA.id, 'Existing sponsor_code/member_id exact match preserved');
    const matchedByPhone = await findMatchingSponsorDownline(null, '919800001002', pool);
    assert.ok(matchedByPhone);
    assert.equal(matchedByPhone.id, sponsorB.id);

    createdAppMetaKeys.push('assignment_mode', 'last_assigned_slot');
    await pool.query(
      `INSERT INTO app_meta (key, value) VALUES ('assignment_mode', 'round_robin')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
    );
    const fallbackDl = await pickCampaignFallbackDownline('Delhi', pool);
    assert.ok(fallbackDl.downlineId !== null);
    assert.ok(createdDownlineIds.includes(fallbackDl.downlineId));

    // F3: Confirm conversion job eligibility against real PG
    const convJobRes = await pool.query<Record<string, unknown>>(
      `SELECT * FROM whatsapp_outbound_jobs WHERE job_key LIKE $1 LIMIT 1`,
      [`%conv:${joinB.journeyId}`]
    );
    assert.equal(convJobRes.rows.length, 1);
    const convJobEligibility = await validateTransactionalJobEligibility(
      convJobRes.rows[0] as unknown as Parameters<typeof validateTransactionalJobEligibility>[0],
      pool,
      {
        checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      }
    );
    assert.deepEqual(convJobEligibility, { action: 'dispatch' });

    // F4: Ensure privacy_audit_events remained strictly empty (0 rows)
    const paeRes = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM privacy_audit_events'
    );
    assert.equal(paeRes.rows[0].cnt, 0, 'ROLLBACK-only Suite D must leave privacy_audit_events empty');

    results.F_targeted_regressions = 'PASS';

    console.log('[P1.5.2 PG] ALL SUITES PASSED:', JSON.stringify(results));
  } finally {
    // Cleanup ONLY synthetic mutable rows created by this run; never touch immutable audit tables or disable triggers.
    if (createdHoldIds.length > 0) {
      await pool.query('DELETE FROM privacy_holds WHERE id = ANY($1::int[])', [createdHoldIds]);
    }
    if (createdLeadIds.length > 0 || createdDownlineIds.length > 0) {
      await pool.query(
        'DELETE FROM whatsapp_message_logs WHERE lead_id = ANY($1::int[]) OR downline_id = ANY($2::int[])',
        [createdLeadIds, createdDownlineIds]
      );
      await pool.query(
        'DELETE FROM whatsapp_outbound_jobs WHERE lead_id = ANY($1::int[]) OR downline_id = ANY($2::int[])',
        [createdLeadIds, createdDownlineIds]
      );
    }
    if (createdPhoneKeys.size > 0) {
      await pool.query(
        'DELETE FROM webhook_events WHERE provider = $1 AND id > $2 AND phone_key = ANY($3::text[])',
        [CONVERSION_STORAGE_PROVIDER, preMaxWebhookId, Array.from(createdPhoneKeys)]
      );
    }
    if (createdWebhookDeliveryIds.size > 0) {
      await pool.query(
        'DELETE FROM webhook_events WHERE provider = $1 AND id > $2 AND delivery_id = ANY($3::text[])',
        ['wanotifier', preMaxWebhookId, Array.from(createdWebhookDeliveryIds)]
      );
    }
    if (createdLeadIds.length > 0) {
      await pool.query('DELETE FROM leads WHERE id = ANY($1::int[])', [createdLeadIds]);
    }
    if (createdSessionIds.length > 0) {
      await pool.query('DELETE FROM funnel_sessions WHERE session_id = ANY($1::text[])', [createdSessionIds]);
    }
    if (createdPhoneKeys.size > 0) {
      await pool.query('DELETE FROM whatsapp_consents WHERE phone_key = ANY($1::text[])', [Array.from(createdPhoneKeys)]);
      await pool.query('DELETE FROM whatsapp_opt_outs WHERE phone_key = ANY($1::text[])', [Array.from(createdPhoneKeys)]);
      await pool.query('DELETE FROM whatsapp_referrals WHERE phone_key = ANY($1::text[])', [Array.from(createdPhoneKeys)]);
    }
    if (createdPrivacyReqIds.length > 0) {
      await pool.query('DELETE FROM privacy_requests WHERE id = ANY($1::int[])', [createdPrivacyReqIds]);
    }
    if (createdDownlineIds.length > 0) {
      await pool.query('DELETE FROM downlines WHERE id = ANY($1::int[])', [createdDownlineIds]);
    }
    if (createdAppMetaKeys.length > 0) {
      await pool.query('DELETE FROM app_meta WHERE key = ANY($1::text[])', [createdAppMetaKeys]);
    }

    // Check open transactions / lingering locks in neondb (excluding this backend)
    const activityRes = await pool.query<{ pid: number; state: string; query_prefix: string }>(
      `SELECT pid, COALESCE(state, 'unknown') AS state, left(COALESCE(query, ''), 60) AS query_prefix
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')`
    );
    const locksRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE a.datname = current_database()
         AND a.pid <> pg_backend_pid()
         AND l.mode NOT IN ('AccessShareLock')`
    );

    const postReport = await verifyP0dDatabaseBaseline(pool, {
      phase: 'postcleanup',
      identity,
      allowBootstrapInitialOnly: false,
    });
    assertP0dBaselinePassed(postReport);
    console.log(
      '[P1.5.2 PG] Post-cleanup integrity:',
      JSON.stringify({
        nonAuditEmpty: `${postReport.nonAuditEmptyTableCount}/${postReport.nonAuditTablesChecked}`,
        auditVerified: `${postReport.verifiedAuditRowCount}/${postReport.expectedAuditRowCount}`,
        otherOpenTransactions: activityRes.rows.length,
        otherWriteLocks: locksRes.rows[0]?.cnt ?? 0,
      })
    );

    await pool.end();
    await freshPool.end();
  }
}

main().catch((err) => {
  console.error('[P1.5.2 PG] FAILED:', redactP0dSecrets(err instanceof Error ? err.stack || err.message : String(err)));
  process.exitCode = 1;
});
