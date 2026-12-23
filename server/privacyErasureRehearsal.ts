import crypto from 'node:crypto';
import { Client, type ClientConfig } from 'pg';
import {
  executeControlledManualLeadErasure,
  scanResidualPiiForLead,
  SUPPRESSION_DELETION_GATE_LOCKED,
} from './privacyManualErasure.ts';
import { type RetentionHoldSummary } from './privacyRetention.ts';
import { inspectPrivacyStage3ASchema } from './privacySchemaCheck.ts';
import {
  validatePrivacyStagingDatabaseEnv,
  type SafePrivacyStagingIdentity,
} from './privacyStagingRunner.ts';
import {
  EXPECTED_STAGING_DB_NAME,
  redactDatabaseSecrets,
} from './telegramStagingRunner.ts';
import type { StagingClientLike } from './telegramStagingIntegrity.ts';

export const PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV =
  'ALLOW_PRIVACY_ERASURE_STAGING_REHEARSAL';

export const COMPLETE_DELETION_APPROVAL_GATE_LOCKED = SUPPRESSION_DELETION_GATE_LOCKED;
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const MS_PER_UTC_DAY = 24 * 60 * 60 * 1000;

export interface RehearsalCheckResult {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
  sqlState?: string | null;
}

export interface PrivacyErasureRehearsalReport {
  identity: SafePrivacyStagingIdentity;
  databaseName: string;
  pgVersion: string;
  preflightPassed: boolean;
  quiescenceVerified: boolean;
  rolledBack: boolean;
  passed: boolean;
  completeDeletionApprovalGateLocked: true;
  requiresApplicationQuiescence: true;
  externalCallsMade: 0;
  nonTransactionalSideEffects: string;
  analyticsImpact: {
    leadsBeforeErasure: number;
    leadsAfterErasure: number;
    liveLeadCountDelta: number;
    downlineCounterBefore: number;
    downlineCounterAfter: number;
    downlineCounterDivergence: number;
  };
  residualPiiFindings: string[];
  checks: RehearsalCheckResult[];
}

export interface PrivacyErasureRehearsalDeps {
  createClient?: (config: ClientConfig) => StagingClientLike;
  logger?: Pick<typeof console, 'log' | 'error'>;
  syntheticRunId?: string;
  nowMs?: number;
  cleanupTimeoutMs?: number;
}

interface PgErrorShape {
  code?: unknown;
}

function getSqlState(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as PgErrorShape).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function sanitizeErrorSummary(
  err: unknown,
  env: Record<string, string | undefined>
): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactDatabaseSecrets(raw, env).replace(/\s+/g, ' ').trim().slice(0, 220);
}

function buildSyntheticIndianPhoneKey(runId: string, slotDigit: number): string {
  const hashDigits = crypto
    .createHash('sha256')
    .update(`rehearsal:${runId}:${slotDigit}`)
    .digest('hex')
    .replace(/[a-f]/g, (ch) => String(ch.charCodeAt(0) % 10));
  return `9${hashDigits.slice(0, 8)}${slotDigit % 10}`;
}

/**
 * Validates enforceable runner & live database quiescence prerequisites.
 * An operator-set environment flag alone is NOT treated as proof of quiescence.
 */
async function verifyDatabaseQuiescence(
  client: StagingClientLike,
  env: Record<string, string | undefined>
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED === 'true') {
    return {
      ok: false,
      reason: 'WHATSAPP_LEAD_NOTIFICATIONS_ENABLED must NOT be "true" during staging erasure rehearsal.',
    };
  }
  if (env.TELEGRAM_DL_NOTIFICATIONS_ENABLED === 'true') {
    return {
      ok: false,
      reason: 'TELEGRAM_DL_NOTIFICATIONS_ENABLED must NOT be "true" during staging erasure rehearsal.',
    };
  }

  // Inspect live PostgreSQL sessions connected to the staging database.
  const activityRes = await client.query<{ active_cnt: number }>(
    `SELECT COUNT(*)::int AS active_cnt
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND pid <> pg_backend_pid()
       AND backend_type = 'client backend'
       AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')`
  );
  const activeSessions = Number(activityRes.rows[0]?.active_cnt ?? 0);
  if (activeSessions > 0) {
    return {
      ok: false,
      reason: `Detected ${activeSessions} concurrent active/in-transaction database session(s). Suspend the Render staging web service before running the rehearsal.`,
    };
  }

  const jobRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM whatsapp_outbound_jobs
     WHERE status IN ('processing', 'uncertain_timeout')`
  );
  if (Number(jobRes.rows[0]?.cnt ?? 0) > 0) {
    return {
      ok: false,
      reason: `Detected ${jobRes.rows[0].cnt} pre-existing processing/uncertain_timeout job(s) in staging.`,
    };
  }

  const whRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM webhook_events
     WHERE status IN ('received', 'processing')
        OR recovery_payload->>'dispatchState' = 'dispatch_started'`
  );
  if (Number(whRes.rows[0]?.cnt ?? 0) > 0) {
    return {
      ok: false,
      reason: `Detected ${whRes.rows[0].cnt} pre-existing unresolved/dispatch_started webhook event(s) in staging.`,
    };
  }

  return { ok: true };
}

/**
 * Staging-only, rollback-only synthetic-data erasure rehearsal for
 * Wellness & Business Briefing.
 *
 * Exercises the EXACT shared manual erasure procedure
 * (`executeControlledManualLeadErasure()` and `scanResidualPiiForLead()` in
 * `server/privacyManualErasure.ts`) rather than a separate synthetic-only path.
 */
export async function runPrivacyErasureStagingRehearsal(
  env: Record<string, string | undefined> = process.env,
  deps: PrivacyErasureRehearsalDeps = {}
): Promise<PrivacyErasureRehearsalReport> {
  if (env[PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV] !== 'true') {
    throw new Error(
      `Refusing to run staging erasure rehearsal without explicit opt-in: set ${PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV}=true.`
    );
  }
  if (env.WHATSAPP_LEAD_NOTIFICATIONS_ENABLED === 'true') {
    throw new Error(
      'Staging quiescence check failed: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED must NOT be "true" during staging erasure rehearsal.'
    );
  }
  if (env.TELEGRAM_DL_NOTIFICATIONS_ENABLED === 'true') {
    throw new Error(
      'Staging quiescence check failed: TELEGRAM_DL_NOTIFICATIONS_ENABLED must NOT be "true" during staging erasure rehearsal.'
    );
  }

  const logger = deps.logger ?? console;
  const { stagingConnectionString, identity } = validatePrivacyStagingDatabaseEnv(env, 'inspect');
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const runId = deps.syntheticRunId ?? crypto.randomBytes(6).toString('hex');
  const nowMs = deps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const daysAgoIso = (days: number) => new Date(nowMs - days * MS_PER_UTC_DAY).toISOString();

  logger.log(
    `[Privacy Erasure Rehearsal] host=${identity.hostname} database=${identity.database} pooler=${identity.isPooler} runId=${runId}`
  );

  const clientConfig: ClientConfig = {
    connectionString: stagingConnectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  };
  const createClient =
    deps.createClient ??
    ((cfg: ClientConfig): StagingClientLike => {
      const pgClient = new Client(cfg);
      return {
        connect: () => pgClient.connect(),
        query: (text, params) => pgClient.query(text, params),
        end: () => pgClient.end(),
        destroy: () => {
          const stream = (
            pgClient as unknown as { connection?: { stream?: { destroy?: () => void } } }
          ).connection?.stream;
          stream?.destroy?.();
        },
      };
    });

  const client: StagingClientLike = createClient(clientConfig);
  const checks: RehearsalCheckResult[] = [];
  const residualPiiFindings: string[] = [];
  const analyticsImpact = {
    leadsBeforeErasure: 0,
    leadsAfterErasure: 0,
    liveLeadCountDelta: 0,
    downlineCounterBefore: 0,
    downlineCounterAfter: 0,
    downlineCounterDivergence: 0,
  };

  let databaseName = '';
  let pgVersion = '';
  let preflightPassed = false;
  let quiescenceVerified = false;
  let txOpen = false;
  let rolledBack = false;

  const expectErrorInSavepoint = async (
    savepointName: string,
    id: string,
    label: string,
    action: () => Promise<void>,
    okDetail: string
  ): Promise<void> => {
    await client.query(`SAVEPOINT ${savepointName}`);
    try {
      await action();
      await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await client.query(`RELEASE SAVEPOINT ${savepointName}`);
      checks.push({
        id,
        label,
        passed: false,
        detail: 'Expected PostgreSQL error was not raised.',
      });
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await client.query(`RELEASE SAVEPOINT ${savepointName}`);
      checks.push({
        id,
        label,
        passed: true,
        sqlState: getSqlState(err),
        detail: okDetail,
      });
    }
  };

  const phoneSoloKey = buildSyntheticIndianPhoneKey(runId, 1);
  const phoneSiblingKey = buildSyntheticIndianPhoneKey(runId, 2);
  const phoneOptedOutKey = buildSyntheticIndianPhoneKey(runId, 3);
  const phonePrematureKey = buildSyntheticIndianPhoneKey(runId, 4);
  const phoneHoldKey = buildSyntheticIndianPhoneKey(runId, 5);
  const phoneInFlightKey = buildSyntheticIndianPhoneKey(runId, 6);
  const phoneLegacyNullKey = buildSyntheticIndianPhoneKey(runId, 7);
  const phoneCollisionKey = buildSyntheticIndianPhoneKey(runId, 8);

  const soloName = `RehearsalSolo_${runId}`;
  const soloEmail = `solo.${runId}@example.invalid`;
  const soloJoinToken = `tok_solo_${runId}`;
  const siblingOldName = `RehearsalSibOld_${runId}`;
  const siblingOldEmail = `sibold.${runId}@example.invalid`;
  const optedOutName = `RehearsalOptOut_${runId}`;
  const optedOutEmail = `optout.${runId}@example.invalid`;

  try {
    await client.connect();
    const metaRes = await client.query<{ database_name: string; pg_version: string }>(
      'SELECT current_database() AS database_name, version() AS pg_version'
    );
    databaseName = metaRes.rows[0]?.database_name || '';
    pgVersion = metaRes.rows[0]?.pg_version || '';

    if (databaseName !== EXPECTED_STAGING_DB_NAME) {
      throw new Error(
        `Connected database "${databaseName || '<empty>'}" does not match expected "${EXPECTED_STAGING_DB_NAME}". Failing closed.`
      );
    }

    const schemaReport = await inspectPrivacyStage3ASchema(client);
    preflightPassed = schemaReport.verified;
    if (!preflightPassed) {
      throw new Error(
        `Privacy Stage 3A schema preflight failed. Missing/invalid: ${schemaReport.missing.join(', ')}`
      );
    }

    // Enforce live DB & env quiescence prerequisites BEFORE starting synthetic mutations.
    const quiescence = await verifyDatabaseQuiescence(client, env);
    if (!quiescence.ok) {
      throw new Error(`Staging quiescence check failed: ${quiescence.reason}`);
    }
    quiescenceVerified = true;

    await client.query('BEGIN');
    txOpen = true;
    await client.query(`SET LOCAL lock_timeout = '${DEFAULT_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${DEFAULT_STATEMENT_TIMEOUT_MS}ms'`);

    const slotNumber = 900_000_000 + (parseInt(runId.slice(0, 6), 16) % 90_000_000);
    const dlRes = await client.query<{ id: number }>(
      `INSERT INTO downlines (
         slot_number, sponsor_code, member_id, member_name, whatsapp_phone,
         city, is_active, leads_assigned_count, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'Mumbai', TRUE, 10, $6)
       RETURNING id`,
      [
        slotNumber,
        `RH_${runId.slice(0, 8)}`.toUpperCase(),
        `9100${String(slotNumber).slice(0, 8)}`,
        `RehearsalDL_${runId}`,
        `91${buildSyntheticIndianPhoneKey(runId, 9)}`,
        nowIso,
      ]
    );
    const dlId = dlRes.rows[0].id;

    const insertLead = async (params: {
      sessionId: string;
      name: string;
      email: string;
      rawPhone: string;
      lastInteraction: string | null;
      optOut?: boolean;
      suppressed?: boolean;
      optIn?: boolean | null;
    }): Promise<number> => {
      await client.query(
        `INSERT INTO funnel_sessions (
           session_id, utm_source, utm_campaign, utm_content, ref_id,
           browser_env, browser_group, user_agent, created_at
         ) VALUES ($1, 'rehearsal', $2, 'default', 'DIRECT', 'Chrome', 'standard', $3, $4)`,
        [params.sessionId, `rehearsal_${runId}`, `RehearsalUA/${params.name}/${runId}`, nowIso]
      );
      const res = await client.query<{ id: number }>(
        `INSERT INTO leads (
           session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
           assigned_downline_id, downline_slot, assignment_source, downline_counted,
           utm_source, utm_campaign, utm_content, booking_status,
           whatsapp_opt_in, whatsapp_opt_out, whatsapp_suppressed,
           last_meaningful_interaction_at, relationship_active, created_at
         ) VALUES (
           $1, $2, 30, '25-34', 'Male', 'Mumbai', 'Tier 1', $3, $4,
           $5, $6, 'sponsor_lock', 1,
           'rehearsal', $7, 'default', 'lead',
           $8, $9, $10,
           $11::timestamptz, FALSE, $12
         )
         RETURNING id`,
        [
          params.sessionId,
          params.name,
          params.rawPhone,
          params.email,
          dlId,
          slotNumber,
          `rehearsal_${runId}`,
          params.optIn ?? null,
          params.optOut ?? false,
          params.suppressed ?? false,
          params.lastInteraction,
          daysAgoIso(120),
        ]
      );
      return res.rows[0].id;
    };

    const sessSolo = `rh_sess_solo_${runId}`;
    const sessSibOld = `rh_sess_sibold_${runId}`;
    const sessSibNew = `rh_sess_sibnew_${runId}`;
    const sessOptOut = `rh_sess_optout_${runId}`;
    const sessPremature = `rh_sess_prem_${runId}`;
    const sessHold = `rh_sess_hold_${runId}`;
    const sessInFlight = `rh_sess_inflight_${runId}`;
    const sessLegacyNull = `rh_sess_null_${runId}`;
    const sessColIn = `rh_sess_colin_${runId}`;
    const sessColIntl = `rh_sess_colintl_${runId}`;

    const soloLeadId = await insertLead({
      sessionId: sessSolo,
      name: soloName,
      email: soloEmail,
      rawPhone: `91${phoneSoloKey}`,
      lastInteraction: daysAgoIso(91),
      optIn: true,
    });
    const siblingOldLeadId = await insertLead({
      sessionId: sessSibOld,
      name: siblingOldName,
      email: siblingOldEmail,
      rawPhone: `91${phoneSiblingKey}`,
      lastInteraction: daysAgoIso(95),
      optIn: true,
    });
    const siblingNewLeadId = await insertLead({
      sessionId: sessSibNew,
      name: `RehearsalSibNew_${runId}`,
      email: `sibnew.${runId}@example.invalid`,
      rawPhone: `91${phoneSiblingKey}`,
      lastInteraction: daysAgoIso(1),
      optIn: true,
    });
    const optedOutLeadId = await insertLead({
      sessionId: sessOptOut,
      name: optedOutName,
      email: optedOutEmail,
      rawPhone: `91${phoneOptedOutKey}`,
      lastInteraction: daysAgoIso(95),
      optIn: false,
      optOut: true,
      suppressed: true,
    });
    const prematureLeadId = await insertLead({
      sessionId: sessPremature,
      name: `RehearsalPremature_${runId}`,
      email: `premature.${runId}@example.invalid`,
      rawPhone: `91${phonePrematureKey}`,
      lastInteraction: daysAgoIso(89),
      optIn: true,
    });
    const holdLeadId = await insertLead({
      sessionId: sessHold,
      name: `RehearsalHold_${runId}`,
      email: `hold.${runId}@example.invalid`,
      rawPhone: `91${phoneHoldKey}`,
      lastInteraction: daysAgoIso(100),
      optIn: true,
    });
    const inFlightLeadId = await insertLead({
      sessionId: sessInFlight,
      name: `RehearsalInFlight_${runId}`,
      email: `inflight.${runId}@example.invalid`,
      rawPhone: `91${phoneInFlightKey}`,
      lastInteraction: daysAgoIso(100),
      optIn: true,
    });
    const legacyNullLeadId = await insertLead({
      sessionId: sessLegacyNull,
      name: `RehearsalLegacyNull_${runId}`,
      email: `legacynull.${runId}@example.invalid`,
      rawPhone: `91${phoneLegacyNullKey}`,
      lastInteraction: null,
      optIn: null,
    });
    // Colliding Indian mobile + legacy international number sharing the exact last 10 digits!
    const collidingIndianLeadId = await insertLead({
      sessionId: sessColIn,
      name: `RehearsalColIndian_${runId}`,
      email: `colin.${runId}@example.invalid`,
      rawPhone: `91${phoneCollisionKey}`,
      lastInteraction: daysAgoIso(100),
      optIn: true,
    });
    const collidingLegacyIntlLeadId = await insertLead({
      sessionId: sessColIntl,
      name: `RehearsalColIntl_${runId}`,
      email: `colintl.${runId}@example.invalid`,
      rawPhone: `44${phoneCollisionKey}`,
      lastInteraction: daysAgoIso(100),
      optIn: null,
    });

    // Dependent rows for soloLeadId
    await client.query(
      `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
       VALUES ($1, $2, 'form_submit', $3)`,
      [sessSolo, soloLeadId, daysAgoIso(91)]
    );
    const soloRegRes = await client.query<{ id: number }>(
      `INSERT INTO webinar_registrations (
         lead_id, session_id, webinar_id, webinar_title, webinar_start_utc,
         webinar_url, email, phone, full_name, status
       ) VALUES ($1, $2, $3, 'Rehearsal Briefing', $4::timestamptz, $5, $6, $7, $8, 'confirmed')
       RETURNING id`,
      [
        soloLeadId,
        sessSolo,
        `rh_web_${runId}`,
        daysAgoIso(92),
        `https://webinar.gg/live/${soloJoinToken}`,
        soloEmail,
        `91${phoneSoloKey}`,
        soloName,
      ]
    );
    const soloRegId = soloRegRes.rows[0].id;
    await client.query(
      `INSERT INTO whatsapp_referrals (phone_key, raw_phone, ref_id, created_at, updated_at)
       VALUES ($1, $2, 'DIRECT', $3, $3)`,
      [phoneSoloKey, `91${phoneSoloKey}`, daysAgoIso(91)]
    );
    await client.query(
      `INSERT INTO whatsapp_consents (
         phone_key, raw_phone, opt_in_status, consent_at, consent_source,
         consent_version, consent_text, suppressed
       ) VALUES ($1, $2, TRUE, $3::timestamptz, 'web_lead_form', 'v3-2026-12', $4, FALSE)`,
      [phoneSoloKey, `91${phoneSoloKey}`, daysAgoIso(91), `SyntheticConsent_${soloName}`]
    );
    await client.query(
      `INSERT INTO whatsapp_outbound_jobs (
         job_key, channel, recipient_role, workflow, lead_id, webinar_registration_id,
         phone_key, destination_phone, recipient_name, payload, status
       ) VALUES ($1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $2, $3, $4, $5, $6, $7::jsonb, 'pending')`,
      [
        `rh_pending_${runId}`,
        soloLeadId,
        soloRegId,
        phoneSoloKey,
        `91${phoneSoloKey}`,
        soloName,
        JSON.stringify({ name: soloName, email: soloEmail, phone: phoneSoloKey }),
      ]
    );
    const soloTermJobRes = await client.query<{ id: number }>(
      `INSERT INTO whatsapp_outbound_jobs (
         job_key, channel, recipient_role, workflow, lead_id,
         phone_key, destination_phone, recipient_name, payload, status
       ) VALUES ($1, 'telegram', 'downline', 'downline_lead_alert', $2, '', '', $3, $4::jsonb, 'accepted')
       RETURNING id`,
      [
        `rh_dl_term_${runId}`,
        soloLeadId,
        `RehearsalDL_${runId}`,
        JSON.stringify({ leadName: soloName, city: 'Mumbai' }),
      ]
    );
    await client.query(
      `INSERT INTO whatsapp_message_logs (
         job_id, job_key, channel, recipient_role, workflow, provider, phone_key,
         lead_id, webinar_registration_id, status, accepted, delivery_confirmed, error_message
       ) VALUES ($1, $2, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', 'wanotifier', $3,
                 $4, $5, 'accepted', TRUE, FALSE, $6)`,
      [
        soloTermJobRes.rows[0].id,
        `rh_dl_term_${runId}`,
        phoneSoloKey,
        soloLeadId,
        soloRegId,
        `LogNote_${soloName}`,
      ]
    );
    await client.query(
      `INSERT INTO webhook_events (
         provider, delivery_id, event_type, phone_key, recovery_payload, status, processed_at
       ) VALUES
         ('wanotifier', $1, 'message.received', $3, $4::jsonb, 'processed', $5::timestamptz),
         ('wanotifier', $2, 'message.received.dedup', $3, $4::jsonb, 'processed', $5::timestamptz)`,
      [
        `rh_wh_resolved_${runId}`,
        `msg:rh_dedup_${runId}`,
        phoneSoloKey,
        JSON.stringify({
          phoneKey: phoneSoloKey,
          rawPhone: `91${phoneSoloKey}`,
          recipientName: soloName,
        }),
        daysAgoIso(45),
      ]
    );

    // Shared phone-keyed records for active sibling pair (MUST BE PRESERVED!)
    await client.query(
      `INSERT INTO whatsapp_referrals (phone_key, raw_phone, ref_id, created_at, updated_at)
       VALUES ($1, $2, 'DIRECT', $3, $3)`,
      [phoneSiblingKey, `91${phoneSiblingKey}`, daysAgoIso(95)]
    );
    await client.query(
      `INSERT INTO whatsapp_consents (
         phone_key, raw_phone, opt_in_status, consent_at, consent_source,
         consent_version, consent_text, suppressed
       ) VALUES ($1, $2, TRUE, $3::timestamptz, 'web_lead_form', 'v3-2026-12', 'SiblingActiveConsent', FALSE)`,
      [phoneSiblingKey, `91${phoneSiblingKey}`, daysAgoIso(1)]
    );

    // Dependent rows for opted-out lead
    await client.query(
      `INSERT INTO whatsapp_opt_outs (phone_key, raw_phone, source, reason, opted_out_at, is_opted_out)
       VALUES ($1, $2, 'keyword_stop', 'STOP', $3, TRUE)`,
      [phoneOptedOutKey, `91${phoneOptedOutKey}`, daysAgoIso(95)]
    );
    await client.query(
      `INSERT INTO whatsapp_consents (
         phone_key, raw_phone, opt_in_status, opt_out_at, consent_source,
         consent_version, consent_text, suppressed, suppression_reason, suppressed_at
       ) VALUES ($1, $2, FALSE, $3::timestamptz, 'web_lead_form', 'v3-2026-12', $4, TRUE, 'STOP', $3::timestamptz)`,
      [phoneOptedOutKey, `91${phoneOptedOutKey}`, daysAgoIso(95), `OptOutConsent_${optedOutName}`]
    );

    // Active privacy holds (dispute_complaint + consent_evidence)
    const holdRef = `RH_HOLD_${runId}`;
    await client.query(
      `INSERT INTO privacy_holds (
         hold_ref, scope_type, lead_id, hold_type, status, reason_code, reason_summary, placed_by_ref
       ) VALUES ($1, 'lead', $2, 'consent_evidence', 'active', 'SYNTHETIC_HOLD', 'Rehearsal hold check', 'rehearsal')`,
      [holdRef, holdLeadId]
    );
    const holdSummary: RetentionHoldSummary = {
      holdRef,
      scopeType: 'lead',
      holdType: 'consent_evidence',
      leadId: holdLeadId,
      reasonCode: 'SYNTHETIC_HOLD',
    };

    // In-flight processing/uncertain jobs + dispatch_started webhook for inFlightLeadId
    await client.query(
      `INSERT INTO whatsapp_outbound_jobs (
         job_key, channel, recipient_role, workflow, lead_id,
         phone_key, destination_phone, recipient_name, payload, status
       ) VALUES
         ($1, 'whatsapp', 'lead', 'crestline_nudge_01_gentle', $3, $4, $5, 'InFlight', '{}'::jsonb, 'processing'),
         ($2, 'whatsapp', 'lead', 'crestline_nudge_02_interest', $3, $4, $5, 'Uncertain', '{}'::jsonb, 'uncertain_timeout')`,
      [`rh_proc_${runId}`, `rh_unc_${runId}`, inFlightLeadId, phoneInFlightKey, `91${phoneInFlightKey}`]
    );
    await client.query(
      `INSERT INTO webhook_events (
         provider, delivery_id, event_type, phone_key, recovery_payload, status
       ) VALUES ('wanotifier', $1, 'message.received', $2, $3::jsonb, 'processing')`,
      [
        `rh_wh_dispatch_${runId}`,
        phoneInFlightKey,
        JSON.stringify({ dispatchState: 'dispatch_started', phoneKey: phoneInFlightKey }),
      ]
    );

    const reqRes = await client.query<{ id: number }>(
      `INSERT INTO privacy_requests (
         request_ref, subject_lead_id, request_type, status, source, identity_verified,
         identity_verified_at, created_by_ref, notes_sanitized
       ) VALUES ($1, $2, 'erasure', 'approved', 'admin_manual', TRUE, NOW(), 'rehearsal', 'Synthetic rehearsal')
       RETURNING id`,
      [`RH_REQ_${runId}`, soloLeadId]
    );
    const privacyRequestId = reqRes.rows[0].id;

    // Analytics snapshot BEFORE erasure
    const beforeCounts = await client.query<{ leads_cnt: number; dl_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM leads WHERE utm_campaign = $1) AS leads_cnt,
         (SELECT leads_assigned_count FROM downlines WHERE id = $2) AS dl_cnt`,
      [`rehearsal_${runId}`, dlId]
    );
    analyticsImpact.leadsBeforeErasure = Number(beforeCounts.rows[0]?.leads_cnt ?? 0);
    analyticsImpact.downlineCounterBefore = Number(beforeCounts.rows[0]?.dl_cnt ?? 0);

    // Scenario 1: Identify synthetic leads & dependencies
    const depCountRes = await client.query<{
      leads_cnt: number;
      regs_cnt: number;
      jobs_cnt: number;
      logs_cnt: number;
      wh_cnt: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM leads WHERE utm_campaign = $1) AS leads_cnt,
         (SELECT COUNT(*)::int FROM webinar_registrations WHERE lead_id = $2) AS regs_cnt,
         (SELECT COUNT(*)::int FROM whatsapp_outbound_jobs WHERE lead_id = $2) AS jobs_cnt,
         (SELECT COUNT(*)::int FROM whatsapp_message_logs WHERE lead_id = $2) AS logs_cnt,
         (SELECT COUNT(*)::int FROM webhook_events WHERE phone_key = $3) AS wh_cnt`,
      [`rehearsal_${runId}`, soloLeadId, phoneSoloKey]
    );
    const depRow = depCountRes.rows[0];
    checks.push({
      id: 'id_and_dependencies',
      label: 'Identify synthetic leads and dependent records across tables',
      passed:
        depRow?.leads_cnt === 10 &&
        depRow?.regs_cnt === 1 &&
        depRow?.jobs_cnt === 2 &&
        depRow?.logs_cnt === 1 &&
        depRow?.wh_cnt === 2,
      detail: `leads=${depRow?.leads_cnt}, webinar_regs=${depRow?.regs_cnt}, jobs=${depRow?.jobs_cnt}, logs=${depRow?.logs_cnt}, webhooks=${depRow?.wh_cnt}`,
    });

    // Scenario 2 & 3: Premature deletion rejected (89d), legacy NULL routed to manual review,
    // and active reentry sibling protected via the EXACT shared erasure procedure.
    const prematureRes = await executeControlledManualLeadErasure(client, {
      leadId: prematureLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    const legacyNullRes = await executeControlledManualLeadErasure(client, {
      leadId: legacyNullLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    const siblingReentryRes = await executeControlledManualLeadErasure(client, {
      leadId: siblingNewLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    checks.push({
      id: 'retention_90d_and_reentry',
      label: '90-day inactivity, genuine reentry reset, and legacy NULL manual review via shared procedure',
      passed:
        siblingReentryRes.blockedReason === 'PREMATURE_DELETION_BLOCKED' &&
        legacyNullRes.blockedReason === 'MANUAL_REVIEW_REQUIRED',
      detail: `reentry=${siblingReentryRes.blockedReason}, legacyNull=${legacyNullRes.blockedReason}`,
    });
    checks.push({
      id: 'reject_premature_deletion',
      label: 'Reject premature deletion of 89-day inactive synthetic lead',
      passed: !prematureRes.erased && prematureRes.blockedReason === 'PREMATURE_DELETION_BLOCKED',
      detail: prematureRes.detail,
    });

    // Scenario 4: Enforce active consent_evidence privacy hold
    const holdRes = await executeControlledManualLeadErasure(client, {
      leadId: holdLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    checks.push({
      id: 'enforce_active_holds',
      label: 'Enforce active consent_evidence privacy hold blocking erasure of 100-day inactive lead',
      passed: !holdRes.erased && holdRes.blockedReason === 'ACTIVE_PRIVACY_HOLD',
      detail: holdRes.detail,
    });

    // Legacy international collision fail-closed checks (BOTH directions!)
    const colIndianRes = await executeControlledManualLeadErasure(client, {
      leadId: collidingIndianLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    const colIntlRes = await executeControlledManualLeadErasure(client, {
      leadId: collidingLegacyIntlLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    checks.push({
      id: 'legacy_phone_collision_blocked',
      label: 'Block deletion on colliding last-10-digit legacy international records',
      passed:
        colIndianRes.blockedReason === 'LEGACY_PHONE_COLLISION_DETECTED' &&
        colIntlRes.blockedReason === 'LEGACY_NON_INDIAN_PHONE_MANUAL_REVIEW',
      detail: `indian=${colIndianRes.blockedReason}, legacyIntl=${colIntlRes.blockedReason}`,
    });

    // Scenario 10: Block erasure on processing / uncertain_timeout / dispatch_started
    const inFlightRes = await executeControlledManualLeadErasure(client, {
      leadId: inFlightLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });

    // Scenario 8: Block suppression deletion attempt while gate remains locked
    const suppressionDeleteAttempt = await executeControlledManualLeadErasure(client, {
      leadId: optedOutLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
      deleteActiveSuppression: true,
    });

    // Scenario 5: Execute shared manual erasure on solo eligible lead (no sibling, no hold, no in-flight)
    const soloEraseRes = await executeControlledManualLeadErasure(client, {
      leadId: soloLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    checks.push({
      id: 'safe_handling_jobs_states',
      label: 'Block erasure on processing/uncertain/dispatch_started; cancel and scrub pending jobs',
      passed:
        !inFlightRes.erased &&
        (inFlightRes.blockedReason === 'IN_FLIGHT_OR_UNCERTAIN_JOB' ||
          inFlightRes.blockedReason === 'ACTIVE_DISPATCH_FENCE') &&
        soloEraseRes.counts.cancelledPendingJobs === 1,
      detail: `inFlightBlocked=${inFlightRes.blockedReason}, soloCancelledPending=${soloEraseRes.counts.cancelledPendingJobs}`,
    });
    checks.push({
      id: 'remove_eligible_pii',
      label: 'Remove eligible lead PII and dependent records using shared operational procedure',
      passed:
        soloEraseRes.erased &&
        soloEraseRes.counts.deletedMessageLogs === 1 &&
        soloEraseRes.counts.deletedTerminalJobs === 2 &&
        soloEraseRes.counts.deletedWebinarRegistrations === 1 &&
        soloEraseRes.counts.unlinkedTelemetryEvents === 1 &&
        soloEraseRes.counts.deletedReferrals === 1 &&
        soloEraseRes.counts.deletedNonSuppressedConsents === 1,
      detail: JSON.stringify(soloEraseRes.counts),
    });

    // Active sibling protection: erase older eligible row while newer sibling shares phoneSiblingKey
    const sibOldEraseRes = await executeControlledManualLeadErasure(client, {
      leadId: siblingOldLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    const sibSharedRes = await client.query<{ ref_cnt: number; wc_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM whatsapp_referrals WHERE phone_key = $1) AS ref_cnt,
         (SELECT COUNT(*)::int FROM whatsapp_consents WHERE phone_key = $1) AS wc_cnt`,
      [phoneSiblingKey]
    );
    checks.push({
      id: 'preserve_active_sibling_phone_records',
      label: 'Preserve shared phone-keyed records belonging to an active sibling lead',
      passed:
        sibOldEraseRes.erased &&
        sibOldEraseRes.sharedPhoneRecordsPreservedForSibling &&
        Number(sibSharedRes.rows[0]?.ref_cnt ?? 0) === 1 &&
        Number(sibSharedRes.rows[0]?.wc_cnt ?? 0) === 1,
      detail: `siblingPreserved=${sibOldEraseRes.sharedPhoneRecordsPreservedForSibling}, refCnt=${sibSharedRes.rows[0]?.ref_cnt}, consentCnt=${sibSharedRes.rows[0]?.wc_cnt}`,
    });

    // Scenario 11: Concurrency check (quiescence verified + advisory lock prerequisite)
    checks.push({
      id: 'concurrency_protection_documented',
      label: 'Live DB quiescence verified and advisory lock enforced; Render suspension still required',
      passed: quiescenceVerified && soloEraseRes.requiresApplicationQuiescence,
      detail:
        'Verified zero concurrent active/in-tx sessions and zero pre-existing in-flight jobs/webhooks. Disabling cron alone is insufficient; suspend Render staging web service before live execution.',
    });

    // Scenario 6: Residual PII scan via shared scanResidualPiiForLead()
    if (soloEraseRes.auditEventId !== null) {
      const soloFindings = await scanResidualPiiForLead(client, {
        name: soloName,
        email: soloEmail,
        joinToken: soloJoinToken,
        sessionId: sessSolo,
        phoneKey: phoneSoloKey,
        auditEventId: soloEraseRes.auditEventId,
        privacyRequestId,
        expectSharedPhoneRecordsRemoved: true,
        expectSessionScrubbed: true,
      });
      residualPiiFindings.push(...soloFindings);
    }
    checks.push({
      id: 'detect_residual_pii',
      label: 'Detect residual PII in nullable FK rows, JSONB payloads, logs, telemetry, and non-FK rows',
      passed: soloEraseRes.auditEventId !== null && residualPiiFindings.length === 0,
      detail:
        residualPiiFindings.length === 0
          ? 'Zero residual PII detected for erased solo lead.'
          : `Residual PII found: ${residualPiiFindings.join(', ')}`,
    });

    // Scenario 7: Preserve interim STOP suppression while removing Lead profile & scrubbing raw_phone
    const stopEraseRes = await executeControlledManualLeadErasure(client, {
      leadId: optedOutLeadId,
      privacyRequestId,
      actorRef: 'rehearsal_operator',
      assessedAtMs: nowMs,
      holds: [holdSummary],
    });
    const stopCheckRes = await client.query<{ oo_cnt: number; wc_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM whatsapp_opt_outs WHERE phone_key = $1 AND is_opted_out = TRUE AND raw_phone = '') AS oo_cnt,
         (SELECT COUNT(*)::int FROM whatsapp_consents WHERE phone_key = $1 AND suppressed = TRUE AND opt_in_status = FALSE AND consent_text IS NULL) AS wc_cnt`,
      [phoneOptedOutKey]
    );
    checks.push({
      id: 'preserve_interim_stop_suppression',
      label: 'Preserve interim STOP suppression while scrubbing Lead profile and raw phone',
      passed:
        stopEraseRes.erased &&
        stopEraseRes.activeStopSuppressionPreserved &&
        Number(stopCheckRes.rows[0]?.oo_cnt ?? 0) === 1 &&
        Number(stopCheckRes.rows[0]?.wc_cnt ?? 0) === 1,
      detail: `optOutPreserved=${stopCheckRes.rows[0]?.oo_cnt}, consentSuppressedPreserved=${stopCheckRes.rows[0]?.wc_cnt}`,
    });

    // Scenario 8 assertion
    const stillSuppressedRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM whatsapp_opt_outs WHERE phone_key = $1 AND is_opted_out = TRUE`,
      [phoneOptedOutKey]
    );
    checks.push({
      id: 'block_suppression_deletion',
      label: 'Prevent suppression deletion while complete-deletion approval gate remains unresolved',
      passed:
        !suppressionDeleteAttempt.erased &&
        suppressionDeleteAttempt.blockedReason === 'SUPPRESSION_DELETION_GATE_LOCKED' &&
        Number(stillSuppressedRes.rows[0]?.cnt ?? 0) === 1,
      detail: suppressionDeleteAttempt.detail,
    });

    // Scenario 9: Preserve non-personal deduplication anchor metadata
    const dedupCheckRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM webhook_events
       WHERE delivery_id = $1 AND event_type = 'message.received.dedup' AND phone_key IS NULL AND recovery_payload = '{"redacted":true}'::jsonb`,
      [`msg:rh_dedup_${runId}`]
    );
    checks.push({
      id: 'preserve_non_personal_dedup_metadata',
      label: 'Preserve non-personal deduplication metadata with PII scrubbed',
      passed: Number(dedupCheckRes.rows[0]?.cnt ?? 0) === 1,
      detail: `scrubbedDedupAnchorCount=${dedupCheckRes.rows[0]?.cnt}`,
    });

    // Scenario 12: Verify privacy_audit_events integrity (SET NULL worked + trigger rejects DELETE)
    const auditId = soloEraseRes.auditEventId;
    const auditFkRes = auditId
      ? await client.query<{ subject_lead_id: number | null }>(
          'SELECT subject_lead_id FROM privacy_audit_events WHERE id = $1',
          [auditId]
        )
      : { rows: [] };
    const fkNulled = auditId !== null && auditFkRes.rows[0]?.subject_lead_id === null;
    if (!fkNulled || auditId === null) {
      checks.push({
        id: 'privacy_audit_integrity',
        label: 'Verify append-only privacy audit event preserved with subject_lead_id=NULL and rejects DELETE',
        passed: false,
        detail: 'Expected subject_lead_id to be set NULL after parent lead deletion.',
      });
    } else {
      await expectErrorInSavepoint(
        'sp_rehearsal_audit_delete',
        'privacy_audit_integrity',
        'Verify append-only privacy audit event preserved with subject_lead_id=NULL and rejects DELETE',
        async () => {
          await client.query('DELETE FROM privacy_audit_events WHERE id = $1', [auditId]);
        },
        'Audit event preserved with subject_lead_id=NULL and DELETE rejected by immutable trigger.'
      );
    }

    // Scenario 13: Analytics and referral-count impact report (erased solo + sibOld + optedOut = 3)
    const afterCounts = await client.query<{ leads_cnt: number; dl_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM leads WHERE utm_campaign = $1) AS leads_cnt,
         (SELECT leads_assigned_count FROM downlines WHERE id = $2) AS dl_cnt`,
      [`rehearsal_${runId}`, dlId]
    );
    analyticsImpact.leadsAfterErasure = Number(afterCounts.rows[0]?.leads_cnt ?? 0);
    analyticsImpact.downlineCounterAfter = Number(afterCounts.rows[0]?.dl_cnt ?? 0);
    analyticsImpact.liveLeadCountDelta =
      analyticsImpact.leadsAfterErasure - analyticsImpact.leadsBeforeErasure;
    analyticsImpact.downlineCounterDivergence =
      analyticsImpact.downlineCounterAfter - analyticsImpact.leadsAfterErasure;

    checks.push({
      id: 'analytics_and_referral_impact',
      label: 'Report live lead count decrement and monotonic downline counter divergence',
      passed:
        analyticsImpact.liveLeadCountDelta === -3 &&
        analyticsImpact.downlineCounterDivergence === 3,
      detail: `leadsDelta=${analyticsImpact.liveLeadCountDelta}, downlineCounter=${analyticsImpact.downlineCounterAfter}, liveLeads=${analyticsImpact.leadsAfterErasure}, divergence=${analyticsImpact.downlineCounterDivergence}`,
    });
  } finally {
    if (txOpen) {
      try {
        await withTimeout(client.query('ROLLBACK'), cleanupTimeoutMs, 'ROLLBACK');
        rolledBack = true;
      } catch (rbErr) {
        logger.error(
          `[Privacy Erasure Rehearsal] ROLLBACK failed: ${sanitizeErrorSummary(rbErr, env)}`
        );
        client.destroy?.();
      }
    }
    try {
      await withTimeout(client.end(), cleanupTimeoutMs, 'client.end()');
    } catch {
      client.destroy?.();
    }
  }

  // Scenario 14: Complete rollback check
  checks.push({
    id: 'complete_rollback',
    label: 'Complete transactional rollback of all synthetic rehearsal changes',
    passed: rolledBack,
    detail: rolledBack
      ? 'Transaction rolled back unconditionally in finally block; zero synthetic rows persisted.'
      : 'ROLLBACK did not confirm completion; inspect staging connection logs.',
  });

  return {
    identity,
    databaseName,
    pgVersion,
    preflightPassed,
    quiescenceVerified,
    rolledBack,
    passed: preflightPassed && quiescenceVerified && rolledBack && checks.every((c) => c.passed),
    completeDeletionApprovalGateLocked: COMPLETE_DELETION_APPROVAL_GATE_LOCKED,
    requiresApplicationQuiescence: true,
    externalCallsMade: 0,
    nonTransactionalSideEffects:
      'PostgreSQL SERIAL sequences advance non-transactionally and do not roll back; harmless ID gaps may result. Sequences are NOT reset.',
    analyticsImpact,
    residualPiiFindings,
    checks,
  };
}
