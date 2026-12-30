import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import {
  TELEGRAM_STAGE1_CONSTRAINTS_AND_TRIGGER_SQL,
  TELEGRAM_STAGE1_TABLES_SQL,
} from './telegramMigration.ts';

export const INIT_DB_LOCK_TIMEOUT_MS = 5_000;
export const INIT_DB_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Scoped timeouts exclusively for the bounded cron pool/client (P0-B).
 * Never applied globally to unrelated application routes.
 *
 * Rationale (30s cron-job.org timeout, 23s total budget, 3s cleanup reserve):
 * - CRON_DB_CONNECTION_TIMEOUT_MS (3.5s): bounds TCP/SSL/PG connect wait (vs 10s global).
 * - CRON_DB_LOCK_TIMEOUT_MS (1.5s): fails fast on row/table lock contention.
 * - CRON_DB_STATEMENT_TIMEOUT_MS (3.0s): cancels runaway SQL server-side cleanly.
 * - CRON_DB_IDLE_TX_TIMEOUT_MS (4.0s): safety net against stuck idle transactions.
 * - CRON_DB_QUERY_TIMEOUT_MS (4.5s): JS-side pg guard against half-open socket hangs.
 */
export const CRON_DB_CONNECTION_TIMEOUT_MS = 3_500;
export const CRON_DB_LOCK_TIMEOUT_MS = 1_500;
export const CRON_DB_STATEMENT_TIMEOUT_MS = 3_000;
export const CRON_DB_IDLE_TX_TIMEOUT_MS = 4_000;
export const CRON_DB_QUERY_TIMEOUT_MS = 4_500;

let poolInstance: Pool | null = null;
let cronPoolInstance: Pool | null = null;

export function buildPoolConfig(rawUrl: string) {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();

  // Normalize Neon's default ?sslmode=require to verify-full to avoid pg v8 deprecation warnings
  if (sslMode === 'require' && !isLocal) {
    parsed.searchParams.set('sslmode', 'verify-full');
  }

  return {
    connectionString: parsed.toString(),
    ssl:
      sslMode === 'disable' || (isLocal && !sslMode)
        ? false
        : sslMode === 'no-verify'
          ? { rejectUnauthorized: false }
          : { rejectUnauthorized: true },
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
}

export function getPool(): Pool {
  if (poolInstance) return poolInstance;
  const rawUrl = (process.env.DATABASE_URL || '').trim();
  if (!rawUrl) {
    throw new Error(
      'DATABASE_URL environment variable is required. Add your NeonDB PostgreSQL connection string to .env.'
    );
  }
  poolInstance = new Pool(buildPoolConfig(rawUrl));
  poolInstance.on('error', (err) => {
    console.error('[PostgreSQL Pool] Unexpected idle client error:', err.message);
  });
  return poolInstance;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors if connection is already broken
    }
    throw err;
  } finally {
    client.release();
  }
}

export function buildCronPoolConfig(rawUrl: string) {
  return {
    ...buildPoolConfig(rawUrl),
    max: 2,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: CRON_DB_CONNECTION_TIMEOUT_MS,
    query_timeout: CRON_DB_QUERY_TIMEOUT_MS,
  };
}

export function getCronPool(): Pool {
  if (cronPoolInstance) return cronPoolInstance;
  const rawUrl = (process.env.DATABASE_URL || '').trim();
  if (!rawUrl) {
    throw new Error(
      'DATABASE_URL environment variable is required. Add your NeonDB PostgreSQL connection string to .env.'
    );
  }
  cronPoolInstance = new Pool(buildCronPoolConfig(rawUrl));
  cronPoolInstance.on('error', (err) => {
    console.error('[PostgreSQL Cron Pool] Unexpected idle client error:', err.message);
  });
  return cronPoolInstance;
}

export async function closePool(): Promise<void> {
  if (cronPoolInstance) {
    await cronPoolInstance.end();
    cronPoolInstance = null;
  }
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}

/**
 * Idempotent PostgreSQL schema creation, safe column migrations, and indexes
 * for base funnel/messaging/Telegram tables.
 *
 * IMPORTANT: Privacy Stage 3A DDL is intentionally EXCLUDED from `initDb()`.
 * Ordinary application startup MUST NOT implicitly create or alter privacy
 * tables, columns, indexes, constraints, functions, or triggers. Apply Privacy
 * Stage 3A explicitly via `scripts/validate-privacy-staging.ts` (staging) or
 * `scripts/migrate-privacy-stage3a.ts` (explicitly approved target), or load
 * `schema.sql` for a fresh database.
 */
export async function initDb(): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`SET LOCAL lock_timeout = '${INIT_DB_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${INIT_DB_STATEMENT_TIMEOUT_MS}ms'`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS downlines (
        id SERIAL PRIMARY KEY,
        slot_number INTEGER NOT NULL UNIQUE,
        sponsor_code TEXT UNIQUE,
        member_id TEXT NOT NULL DEFAULT '',
        member_name TEXT NOT NULL DEFAULT '',
        whatsapp_phone TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        leads_assigned_count INTEGER NOT NULL DEFAULT 0,
        whatsapp_opt_in BOOLEAN DEFAULT NULL,
        whatsapp_opt_in_at TIMESTAMPTZ DEFAULT NULL,
        whatsapp_consent_source TEXT DEFAULT NULL,
        whatsapp_consent_version TEXT DEFAULT NULL,
        whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE,
        whatsapp_opt_out_at TIMESTAMPTZ DEFAULT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS funnel_sessions (
        session_id TEXT PRIMARY KEY,
        utm_source TEXT NOT NULL DEFAULT 'direct',
        utm_campaign TEXT NOT NULL DEFAULT 'unassigned',
        utm_content TEXT NOT NULL DEFAULT 'default',
        ref_id TEXT NOT NULL DEFAULT 'DIRECT',
        browser_env TEXT NOT NULL DEFAULT 'Other Browser',
        browser_group TEXT NOT NULL DEFAULT 'standard',
        user_agent TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        age INTEGER NOT NULL,
        age_bracket TEXT NOT NULL,
        sex TEXT NOT NULL,
        location TEXT NOT NULL,
        city_tier TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT DEFAULT NULL,
        ref_id TEXT NOT NULL DEFAULT 'DIRECT',
        sponsor_id TEXT DEFAULT NULL,
        referral_phone TEXT DEFAULT NULL,
        assigned_downline_id INTEGER REFERENCES downlines(id),
        downline_slot INTEGER,
        assignment_source TEXT DEFAULT NULL,
        downline_counted INTEGER NOT NULL DEFAULT 0,
        utm_source TEXT NOT NULL DEFAULT 'direct',
        utm_campaign TEXT NOT NULL DEFAULT 'unassigned',
        utm_content TEXT NOT NULL DEFAULT 'default',
        booking_status TEXT NOT NULL DEFAULT 'lead',
        cal_booking_uid TEXT,
        appointment_start_at TIMESTAMPTZ,
        appointment_join_url TEXT,
        webinar_slot TEXT DEFAULT NULL,
        webinar_id TEXT DEFAULT NULL,
        booked_at TEXT,
        dropoff_nudge_sent BOOLEAN NOT NULL DEFAULT FALSE,
        reminder_24h_sent BOOLEAN NOT NULL DEFAULT FALSE,
        reminder_1h_sent BOOLEAN NOT NULL DEFAULT FALSE,
        whatsapp_opt_in BOOLEAN DEFAULT NULL,
        whatsapp_opt_in_at TEXT DEFAULT NULL,
        whatsapp_consent_source TEXT DEFAULT NULL,
        whatsapp_consent_version TEXT DEFAULT NULL,
        whatsapp_consent_text TEXT DEFAULT NULL,
        whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE,
        whatsapp_opt_out_at TEXT DEFAULT NULL,
        whatsapp_suppressed BOOLEAN NOT NULL DEFAULT FALSE,
        booking_cancelled_at TIMESTAMPTZ DEFAULT NULL,
        booking_event_name TEXT DEFAULT NULL,
        nudge_anchor_at TIMESTAMPTZ DEFAULT NULL,
        nudge_stage_sent INTEGER NOT NULL DEFAULT 0,
        nudge_cancelled_at TIMESTAMPTZ DEFAULT NULL,
        last_morning_reminder_date TEXT DEFAULT NULL,
        attended_at TEXT,
        closed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_events (
        id SERIAL PRIMARY KEY,
        session_id TEXT NOT NULL,
        lead_id INTEGER REFERENCES leads(id),
        event_type TEXT NOT NULL,
        video_duration_sec DOUBLE PRECISION,
        time_to_unlock_sec DOUBLE PRECISION,
        is_scrubber INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, event_type)
      );

      CREATE TABLE IF NOT EXISTS ad_spend_logs (
        id SERIAL PRIMARY KEY,
        spend_date TEXT NOT NULL,
        utm_source TEXT NOT NULL,
        utm_campaign TEXT NOT NULL,
        utm_content TEXT NOT NULL DEFAULT 'default',
        amount_inr DOUBLE PRECISION NOT NULL CHECK (amount_inr >= 0),
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webinar_registrations (
        id SERIAL PRIMARY KEY,
        lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
        session_id TEXT,
        webinar_id TEXT NOT NULL,
        webinar_title TEXT NOT NULL,
        webinar_start_utc TIMESTAMPTZ DEFAULT NULL,
        webinar_url TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL,
        full_name TEXT NOT NULL,
        reminder_24h_sent BOOLEAN DEFAULT FALSE,
        reminder_1h_sent BOOLEAN DEFAULT FALSE,
        attended BOOLEAN DEFAULT FALSE,
        watch_duration_seconds INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'confirmed',
        cancelled_at TIMESTAMPTZ DEFAULT NULL,
        last_morning_reminder_date TEXT DEFAULT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(webinar_id, email)
      );

      CREATE TABLE IF NOT EXISTS whatsapp_referrals (
        phone_key TEXT PRIMARY KEY,
        raw_phone TEXT NOT NULL DEFAULT '',
        ref_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS whatsapp_opt_outs (
        phone_key TEXT PRIMARY KEY,
        raw_phone TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'keyword_stop',
        reason TEXT NOT NULL DEFAULT '',
        opted_out_at TEXT NOT NULL,
        resubscribed_at TEXT DEFAULT NULL,
        is_opted_out BOOLEAN NOT NULL DEFAULT TRUE
      );

      CREATE TABLE IF NOT EXISTS whatsapp_consents (
        phone_key TEXT PRIMARY KEY,
        raw_phone TEXT NOT NULL DEFAULT '',
        opt_in_status BOOLEAN DEFAULT NULL,
        consent_at TIMESTAMPTZ DEFAULT NULL,
        consent_source TEXT DEFAULT NULL,
        consent_version TEXT DEFAULT NULL,
        consent_text TEXT DEFAULT NULL,
        opt_out_at TIMESTAMPTZ DEFAULT NULL,
        suppressed BOOLEAN NOT NULL DEFAULT FALSE,
        suppression_reason TEXT DEFAULT NULL,
        suppressed_at TIMESTAMPTZ DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS whatsapp_webhook_dedup (
        dedup_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'wanotifier',
        ref_id TEXT NOT NULL DEFAULT 'DIRECT',
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS whatsapp_outbound_jobs (
        id SERIAL PRIMARY KEY,
        job_key TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL DEFAULT 'whatsapp',
        recipient_role TEXT NOT NULL DEFAULT 'lead',
        workflow TEXT NOT NULL,
        lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
        webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL,
        downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
        phone_key TEXT NOT NULL,
        destination_phone TEXT NOT NULL,
        destination_ref TEXT DEFAULT NULL,
        recipient_name TEXT NOT NULL DEFAULT '',
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending',
        provider TEXT DEFAULT NULL,
        provider_message_id TEXT DEFAULT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        scheduled_for TIMESTAMPTZ DEFAULT NULL,
        expires_at TIMESTAMPTZ DEFAULT NULL,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_at TIMESTAMPTZ DEFAULT NULL,
        last_http_status INTEGER DEFAULT NULL,
        last_error_code TEXT DEFAULT NULL,
        last_error_message TEXT DEFAULT NULL,
        accepted_at TIMESTAMPTZ DEFAULT NULL,
        reconciled_at TIMESTAMPTZ DEFAULT NULL,
        cancelled_at TIMESTAMPTZ DEFAULT NULL,
        cancel_reason TEXT DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS whatsapp_message_logs (
        id SERIAL PRIMARY KEY,
        job_id INTEGER REFERENCES whatsapp_outbound_jobs(id) ON DELETE SET NULL,
        job_key TEXT DEFAULT NULL,
        channel TEXT NOT NULL DEFAULT 'whatsapp',
        recipient_role TEXT NOT NULL DEFAULT 'lead',
        workflow TEXT NOT NULL,
        provider TEXT NOT NULL,
        phone_key TEXT NOT NULL,
        destination_ref TEXT DEFAULT NULL,
        lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
        webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL,
        downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
        sent_ist_date TEXT DEFAULT NULL,
        status TEXT NOT NULL,
        accepted BOOLEAN NOT NULL DEFAULT FALSE,
        delivery_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
        retryable BOOLEAN NOT NULL DEFAULT FALSE,
        http_status INTEGER,
        provider_message_id TEXT,
        error_code TEXT,
        error_message TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        reconciled_at TIMESTAMPTZ DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id SERIAL PRIMARY KEY,
        provider TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        event_type TEXT NOT NULL DEFAULT 'unknown',
        phone_key TEXT DEFAULT NULL,
        ref_id TEXT DEFAULT NULL,
        recovery_payload JSONB DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'received',
        error_details TEXT DEFAULT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ DEFAULT NULL,
        UNIQUE(provider, delivery_id)
      );

      CREATE TABLE IF NOT EXISTS cal_id_booking_intents (
        id SERIAL PRIMARY KEY,
        ref_hash TEXT NOT NULL UNIQUE CHECK (ref_hash ~ '^[0-9a-f]{64}$'),
        ref_hint TEXT NOT NULL,
        lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        phone_key TEXT NOT NULL,
        assigned_downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
        sponsor_id TEXT DEFAULT NULL,
        cal_event_link TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'consumed', 'revoked', 'expired')),
        consumed_booking_uid TEXT DEFAULT NULL,
        consumed_booking_id BIGINT DEFAULT NULL,
        consumed_at TIMESTAMPTZ DEFAULT NULL,
        revoked_at TIMESTAMPTZ DEFAULT NULL,
        revoke_reason TEXT DEFAULT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS cal_id_bookings (
        id SERIAL PRIMARY KEY,
        booking_uid TEXT NOT NULL UNIQUE,
        cal_booking_id BIGINT DEFAULT NULL,
        lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        intent_id INTEGER REFERENCES cal_id_booking_intents(id) ON DELETE SET NULL,
        ref_hash TEXT DEFAULT NULL CHECK (ref_hash IS NULL OR ref_hash ~ '^[0-9a-f]{64}$'),
        phone_key TEXT NOT NULL,
        assigned_downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
        sponsor_id TEXT DEFAULT NULL,
        cal_event_link TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'cancelled')),
        root_booking_uid TEXT NOT NULL,
        supersedes_booking_uid TEXT DEFAULT NULL,
        superseded_by_booking_uid TEXT DEFAULT NULL,
        appointment_start_at TIMESTAMPTZ DEFAULT NULL,
        appointment_end_at TIMESTAMPTZ DEFAULT NULL,
        cancelled_at TIMESTAMPTZ DEFAULT NULL,
        superseded_at TIMESTAMPTZ DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

${TELEGRAM_STAGE1_TABLES_SQL}
    `);

    // Safe idempotent column migrations for pre-existing tables
    await client.query(`
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_consent_source TEXT DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_consent_version TEXT DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS email TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS sponsor_id TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS referral_phone TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_downline_id INTEGER REFERENCES downlines(id);
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS assignment_source TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS downline_counted INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS webinar_slot TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS webinar_id TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS appointment_start_at TIMESTAMPTZ;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS appointment_join_url TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS dropoff_nudge_sent BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS reminder_24h_sent BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS reminder_1h_sent BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_source TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_version TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_text TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_suppressed BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS job_id INTEGER REFERENCES whatsapp_outbound_jobs(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS job_key TEXT DEFAULT NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS sent_ist_date TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS booking_cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS booking_event_name TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_anchor_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_stage_sent INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_morning_reminder_date TEXT DEFAULT NULL;
      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS last_morning_reminder_date TEXT DEFAULT NULL;
      ALTER TABLE webinar_registrations ALTER COLUMN webinar_start_utc DROP NOT NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS recipient_role TEXT NOT NULL DEFAULT 'lead';
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS destination_ref TEXT DEFAULT NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE whatsapp_outbound_jobs ADD COLUMN IF NOT EXISTS cancel_reason TEXT DEFAULT NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS recipient_role TEXT NOT NULL DEFAULT 'lead';
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS destination_ref TEXT DEFAULT NULL;
    `);

    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'downlines' AND column_name = 'active'
        ) THEN
          UPDATE downlines SET is_active = (active <> 0);
          ALTER TABLE downlines DROP COLUMN active;
        END IF;
      END $$;

      ALTER TABLE downlines DROP CONSTRAINT IF EXISTS downlines_id_check;
      ALTER TABLE downlines DROP CONSTRAINT IF EXISTS downlines_slot_number_check;

      DO $$
      DECLARE constraint_name TEXT;
      BEGIN
        FOR constraint_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'downlines'::regclass AND contype = 'c'
        LOOP
          EXECUTE format('ALTER TABLE downlines DROP CONSTRAINT %I', constraint_name);
        END LOOP;
      END $$;
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_downlines_sponsor_code ON downlines(sponsor_code);
      CREATE INDEX IF NOT EXISTS idx_downlines_member_id ON downlines(member_id);
      CREATE INDEX IF NOT EXISTS idx_downlines_phone ON downlines(whatsapp_phone);
      CREATE INDEX IF NOT EXISTS idx_telemetry_session ON telemetry_events(session_id);
      CREATE INDEX IF NOT EXISTS idx_telemetry_type ON telemetry_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_telemetry_created ON telemetry_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_leads_utm ON leads(utm_source, utm_campaign, utm_content);
      CREATE INDEX IF NOT EXISTS idx_leads_assigned_downline ON leads(assigned_downline_id);
      CREATE INDEX IF NOT EXISTS idx_leads_sponsor_id ON leads(sponsor_id);
      CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);
      CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone);
      CREATE INDEX IF NOT EXISTS idx_spend_date ON ad_spend_logs(spend_date);
      CREATE INDEX IF NOT EXISTS idx_spend_utm ON ad_spend_logs(utm_source, utm_campaign, utm_content);
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_lead_id ON webinar_registrations(lead_id);
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_webinar_id ON webinar_registrations(webinar_id);
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_pending_schedule
        ON webinar_registrations(webinar_id)
        WHERE webinar_start_utc IS NULL AND cancelled_at IS NULL AND status = 'pending_schedule';
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_start_utc ON webinar_registrations(webinar_start_utc);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_referrals_updated ON whatsapp_referrals(updated_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_opt_outs_active ON whatsapp_opt_outs(is_opted_out);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_consents_status ON whatsapp_consents(opt_in_status, suppressed);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_webhook_dedup_expires ON whatsapp_webhook_dedup(expires_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_phone ON whatsapp_message_logs(phone_key);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_lead ON whatsapp_message_logs(lead_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_status ON whatsapp_message_logs(status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_job_id ON whatsapp_message_logs(job_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_status_due ON whatsapp_outbound_jobs(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_channel_status_due ON whatsapp_outbound_jobs(channel, status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_lead ON whatsapp_outbound_jobs(lead_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_webinar ON whatsapp_outbound_jobs(webinar_registration_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_lead_workflow_status ON whatsapp_outbound_jobs(lead_id, workflow, status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_downline ON whatsapp_outbound_jobs(downline_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_phone_workflow_status ON whatsapp_outbound_jobs(phone_key, workflow, status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_phone_workflow_ist_date ON whatsapp_message_logs(phone_key, workflow, sent_ist_date);
      CREATE INDEX IF NOT EXISTS idx_leads_nudge_eligible ON leads(booking_status, nudge_stage_sent, nudge_cancelled_at);
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_status_start ON webinar_registrations(status, webinar_start_utc);
      CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received ON webhook_events(status, received_at);
      CREATE INDEX IF NOT EXISTS idx_cal_id_intents_lead_status ON cal_id_booking_intents(lead_id, status, expires_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cal_id_intents_phone_key ON cal_id_booking_intents(phone_key);
      CREATE INDEX IF NOT EXISTS idx_cal_id_intents_active_expires ON cal_id_booking_intents(expires_at) WHERE status = 'active';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_id_intents_consumed_uid ON cal_id_booking_intents(consumed_booking_uid) WHERE consumed_booking_uid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_lead_status ON cal_id_bookings(lead_id, status);
      CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_root_uid ON cal_id_bookings(root_booking_uid);
      CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_supersedes ON cal_id_bookings(supersedes_booking_uid) WHERE supersedes_booking_uid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_cal_id_bookings_phone_key ON cal_id_bookings(phone_key);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_id_bookings_active_lead ON cal_id_bookings(lead_id) WHERE status = 'active';
${TELEGRAM_STAGE1_CONSTRAINTS_AND_TRIGGER_SQL}
    `);

    // Attach a serial sequence on pre-existing downlines tables.
    const seqRes = await client.query<{ seq: string | null }>(
      "SELECT pg_get_serial_sequence('downlines', 'id') AS seq"
    );
    if (!seqRes.rows[0]?.seq) {
      await client.query('CREATE SEQUENCE IF NOT EXISTS downlines_id_seq OWNED BY downlines.id');
      await client.query(
        "ALTER TABLE downlines ALTER COLUMN id SET DEFAULT nextval('downlines_id_seq')"
      );
    }
    await client.query(
      "SELECT setval(pg_get_serial_sequence('downlines', 'id'), COALESCE((SELECT MAX(id) FROM downlines), 1), (SELECT COUNT(*) > 0 FROM downlines))"
    );

    await client.query(
      `INSERT INTO app_meta (key, value)
       VALUES ('assignment_mode', 'round_robin')
       ON CONFLICT (key) DO NOTHING`
    );

    await verifyCalIdCorrelationSchema(client);
  });
}

/**
 * Read-only startup verification ensuring Option C1 correlation tables,
 * required columns, CHECK constraints, and critical partial unique indexes
 * actually exist and are valid (CREATE ... IF NOT EXISTS alone does not catch
 * drifted, invalid, or partially created schemas).
 */
export async function verifyCalIdCorrelationSchema(client: QueryRunner): Promise<void> {
  const requiredColumns: Record<string, string[]> = {
    cal_id_booking_intents: [
      'ref_hash',
      'ref_hint',
      'lead_id',
      'session_id',
      'phone_key',
      'cal_event_link',
      'status',
      'consumed_booking_uid',
      'expires_at',
    ],
    cal_id_bookings: [
      'booking_uid',
      'cal_booking_id',
      'lead_id',
      'intent_id',
      'ref_hash',
      'phone_key',
      'status',
      'root_booking_uid',
      'supersedes_booking_uid',
      'superseded_by_booking_uid',
      'appointment_start_at',
      'appointment_end_at',
      'cancelled_at',
    ],
  };

  const colsRes = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = ANY($1::text[])`,
    [Object.keys(requiredColumns)]
  );
  const foundCols = new Set(colsRes.rows.map((r) => `${r.table_name}.${r.column_name}`));
  for (const [table, cols] of Object.entries(requiredColumns)) {
    for (const col of cols) {
      if (!foundCols.has(`${table}.${col}`)) {
        throw new Error(
          `[SchemaCheck] Option C1 schema incompatible: missing required column ${table}.${col}.`
        );
      }
    }
  }

  const requiredIndexes = [
    'uq_cal_id_intents_consumed_uid',
    'uq_cal_id_bookings_active_lead',
  ];
  const idxRes = await client.query<{ indexname: string; indisvalid: boolean }>(
    `SELECT c.relname AS indexname, i.indisvalid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = ANY($1::text[])`,
    [requiredIndexes]
  );
  const idxMap = new Map(idxRes.rows.map((r) => [r.indexname, r.indisvalid]));
  for (const idxName of requiredIndexes) {
    if (!idxMap.has(idxName)) {
      throw new Error(
        `[SchemaCheck] Option C1 schema incompatible: missing required unique index ${idxName}.`
      );
    }
    if (idxMap.get(idxName) !== true) {
      throw new Error(
        `[SchemaCheck] Option C1 schema incompatible: required unique index ${idxName} is INVALID.`
      );
    }
  }

  const requiredChecks: Array<{ table: string; pattern: RegExp; label: string }> = [
    { table: 'cal_id_booking_intents', pattern: /ref_hash/i, label: 'ref_hash CHECK' },
    { table: 'cal_id_booking_intents', pattern: /status/i, label: 'status CHECK' },
    { table: 'cal_id_bookings', pattern: /ref_hash/i, label: 'ref_hash CHECK' },
    { table: 'cal_id_bookings', pattern: /status/i, label: 'status CHECK' },
  ];
  const chkRes = await client.query<{ table_name: string; def: string }>(
    `SELECT rel.relname AS table_name, pg_get_constraintdef(con.oid) AS def
     FROM pg_constraint con
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     WHERE nsp.nspname = current_schema()
       AND con.contype = 'c'
       AND rel.relname = ANY($1::text[])`,
    [['cal_id_booking_intents', 'cal_id_bookings']]
  );
  for (const req of requiredChecks) {
    const ok = chkRes.rows.some((r) => r.table_name === req.table && req.pattern.test(r.def));
    if (!ok) {
      throw new Error(
        `[SchemaCheck] Option C1 schema incompatible: missing ${req.label} constraint on ${req.table}.`
      );
    }
  }
}

// --- Domain Validators & Classifiers ---

export type AssignmentMode = 'round_robin' | 'city_match' | 'post_webinar_hold';

export interface DownlineRecord {
  id: number;
  slot_number: number;
  sponsor_code: string;
  member_id: string;
  member_name: string;
  whatsapp_phone: string;
  city: string;
  is_active: boolean;
  leads_assigned_count: number;
  whatsapp_opt_in?: boolean | null;
  whatsapp_opt_in_at?: string | Date | null;
  whatsapp_consent_source?: string | null;
  whatsapp_consent_version?: string | null;
  whatsapp_opt_out?: boolean;
  whatsapp_opt_out_at?: string | Date | null;
  updated_at: string;
}

const INVALID_REF_TOKENS = new Set(['DIRECT', 'NULL', 'UNDEFINED', 'NONE', 'NAN']);

export function isValidTwelveDigitId(raw: unknown): boolean {
  return typeof raw === 'string' && /^\d{12}$/.test(raw.trim());
}

export function isValidSponsorCode(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.trim().toUpperCase();
  return /^[A-Z0-9_-]{2,20}$/.test(cleaned) && !INVALID_REF_TOKENS.has(cleaned);
}

function unwrapSponsorTag(raw: string): string {
  const bracketMatch = raw.match(/\[\s*Ref\s*:\s*([A-Za-z0-9_-]{2,20})\s*\]/i);
  if (bracketMatch?.[1]) return bracketMatch[1];
  const refBracketMatch = raw.match(/^Ref\s*:\s*\[\s*([A-Za-z0-9_-]{2,20})\s*\]$/i);
  if (refBracketMatch?.[1]) return refBracketMatch[1];
  const prefixMatch = raw.match(/^Ref\s*:\s*([A-Za-z0-9_-]{2,20})$/i);
  if (prefixMatch?.[1]) return prefixMatch[1];
  return raw;
}

/**
 * Normalizes sponsor/ref ID from ?sponsor=, ?ref=, or [Ref:...]:
 * - Accepts 12-digit numeric IDs (e.g. 910000847301)
 * - Accepts valid sponsor codes matching /^[A-Z0-9_-]{2,20}$/ (e.g. DL01, RAJIV, TEAM_1)
 * - Falls back to 'DIRECT' if missing, reserved, or invalid
 */
export function normalizeRefId(raw: unknown): string {
  if (typeof raw !== 'string') return 'DIRECT';
  const cleaned = unwrapSponsorTag(raw.trim()).trim().toUpperCase();
  if (!cleaned || INVALID_REF_TOKENS.has(cleaned)) return 'DIRECT';
  if (/^\d{12}$/.test(cleaned)) return cleaned;
  if (/^[A-Z0-9_-]{2,20}$/.test(cleaned)) return cleaned;
  return 'DIRECT';
}

export function normalizePhoneDigits(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(Math.trunc(raw)).replace(/\D/g, '');
  }
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '');
}

export const INDIAN_MOBILE_VALIDATION_ERROR =
  'Registration currently supports valid Indian mobile numbers only (10 digits starting with 6-9, with optional +91, 91, or leading 0).';

export interface IndianMobileValidationResult {
  valid: boolean;
  phoneKey: string;
  canonicalDigits: string;
  e164: string;
  error?: string;
}

/**
 * Validates and normalizes Indian mobile numbers unambiguously.
 * Supported formats:
 * - 10-digit national mobile number starting with 6-9 (e.g., 9876543210)
 * - Leading 0 + 10 digits (e.g., 09876543210)
 * - 91 + 10 digits (e.g., 919876543210)
 * - +91 + 10 digits (e.g., +91 98765-43210)
 * - 091 + 10 digits (e.g., 0919876543210)
 * - 0091 + 10 digits (e.g., 00919876543210)
 * Rejects non-Indian international numbers, ambiguous/malformed strings,
 * non-mobile prefixes (0-5), landlines, and unexpected characters.
 */
export function validateAndNormalizeIndianMobile(raw: unknown): IndianMobileValidationResult {
  const invalid = (): IndianMobileValidationResult => ({
    valid: false,
    phoneKey: '',
    canonicalDigits: '',
    e164: '',
    error: INDIAN_MOBILE_VALIDATION_ERROR,
  });

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0 || !Number.isInteger(raw)) return invalid();
    raw = String(raw);
  }
  if (typeof raw !== 'string') return invalid();

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return invalid();
  const hasParenPlus91 = /^\(\+91\)/.test(trimmed);
  const candidate = hasParenPlus91 ? `+91${trimmed.slice(5)}` : trimmed;
  if (!/^\+?[\d\s().-]+$/.test(candidate)) return invalid();

  const hasPlus = candidate.startsWith('+');
  const digits = candidate.replace(/\D/g, '');
  if (!digits) return invalid();

  let national = '';
  if (hasPlus) {
    // Leading '+' is only unambiguous for +91 followed by exactly 10 digits.
    if (digits.length === 12 && digits.startsWith('91')) {
      national = digits.slice(2);
    } else {
      return invalid();
    }
  } else if (digits.length === 10) {
    national = digits;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    national = digits.slice(1);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    national = digits.slice(2);
  } else if (digits.length === 13 && digits.startsWith('091')) {
    national = digits.slice(3);
  } else if (digits.length === 14 && digits.startsWith('0091')) {
    national = digits.slice(4);
  } else {
    return invalid();
  }

  if (!/^[6-9]\d{9}$/.test(national)) {
    return invalid();
  }

  const canonicalDigits = `91${national}`;
  return {
    valid: true,
    phoneKey: national,
    canonicalDigits,
    e164: `+${canonicalDigits}`,
  };
}

/**
 * Normalizes Indian WhatsApp mobile numbers to a 10-digit key (e.g., 9876543210).
 * Accepts valid Indian mobile numbers only (6-9 start, optional +91, 91, 0, 091, 0091).
 * Rejects insufficient, overlong, malformed, or non-Indian numbers by returning ''.
 */
export function normalizePhoneKey(raw: unknown): string {
  return validateAndNormalizeIndianMobile(raw).phoneKey;
}

export function sanitizeUtm(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function classifyAgeBracket(age: number): '18-24' | '25-34' | '35-44' | '45+' {
  if (age <= 24) return '18-24';
  if (age <= 34) return '25-34';
  if (age <= 44) return '35-44';
  return '45+';
}

const TIER_1_CITIES = new Set([
  'mumbai', 'bombay', 'delhi', 'new delhi', 'ncr', 'bengaluru', 'bangalore',
  'hyderabad', 'chennai', 'madras', 'kolkata', 'calcutta', 'pune', 'ahmedabad',
]);

const TIER_2_CITIES = new Set([
  'jaipur', 'surat', 'lucknow', 'kanpur', 'nagpur', 'indore', 'thane', 'bhopal',
  'visakhapatnam', 'vizag', 'vadodara', 'baroda', 'patna', 'ludhiana', 'agra',
  'nashik', 'faridabad', 'meerut', 'rajkot', 'varanasi', 'srinagar', 'aurangabad',
  'dhanbad', 'amritsar', 'navi mumbai', 'prayagraj', 'allahabad', 'ranchi',
  'coimbatore', 'jabalpur', 'gwalior', 'vijayawada', 'jodhpur', 'madurai',
  'raipur', 'kota', 'chandigarh', 'guwahati', 'solapur', 'hubli', 'mysuru',
  'mysore', 'tiruchirappalli', 'trichy', 'bareilly', 'aligarh', 'tiruppur',
  'moradabad', 'jalandhar', 'bhubaneswar', 'salem', 'warangal', 'thiruvananthapuram',
  'trivandrum', 'bhiwandi', 'saharanpur', 'guntur', 'amravati', 'bikaner',
  'noida', 'gurugram', 'gurgaon', 'ghaziabad', 'kochi', 'cochin', 'dehradun',
  'mangalore', 'mangaluru', 'siliguri', 'udaipur', 'jamshedpur', 'cuddalore',
]);

export function classifyCityTier(location: string): 'Tier 1' | 'Tier 2' | 'Tier 3 / Other' {
  const normalized = location.toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Tier 3 / Other';
  for (const city of TIER_1_CITIES) {
    if (normalized === city || normalized.includes(city)) return 'Tier 1';
  }
  for (const city of TIER_2_CITIES) {
    if (normalized === city || normalized.includes(city)) return 'Tier 2';
  }
  return 'Tier 3 / Other';
}

export function parseBrowserEnv(userAgentRaw: string): {
  browser_env: string;
  browser_group: 'in_app' | 'standard';
} {
  const ua = userAgentRaw || '';
  if (/Instagram/i.test(ua)) {
    return { browser_env: 'Instagram', browser_group: 'in_app' };
  }
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(ua)) {
    return { browser_env: 'Facebook (FBAN/FBAV)', browser_group: 'in_app' };
  }
  if (/WhatsApp/i.test(ua)) {
    return { browser_env: 'WhatsApp In-App', browser_group: 'in_app' };
  }
  if (/CriOS|Chrome/i.test(ua) && !/Edg|OPR|SamsungBrowser/i.test(ua)) {
    return { browser_env: 'Chrome', browser_group: 'standard' };
  }
  if (/Safari/i.test(ua) && !/Chrome|CriOS|Android/i.test(ua)) {
    return { browser_env: 'Safari', browser_group: 'standard' };
  }
  return { browser_env: 'Other Browser', browser_group: 'standard' };
}

// --- Sponsor Lookup & Assignment Mode Helpers ---

export interface QueryRunner {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

export async function getAssignmentMode(runner: QueryRunner = getPool()): Promise<AssignmentMode> {
  const res = await runner.query<{ value: string }>(
    "SELECT value FROM app_meta WHERE key = 'assignment_mode'"
  );
  const val = res.rows[0]?.value;
  if (val === 'city_match' || val === 'post_webinar_hold' || val === 'round_robin') {
    return val;
  }
  return 'round_robin';
}

export async function setAssignmentMode(mode: AssignmentMode): Promise<void> {
  await query(
    `INSERT INTO app_meta (key, value)
     VALUES ('assignment_mode', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [mode]
  );
}

/**
 * Matches an active sponsor in `downlines` by:
 * 1. `sponsor_code` (e.g., 'DL01', 'DL02', ...)
 * 2. 12-digit `member_id` (e.g., '910000847301')
 * 3. `whatsapp_phone` matching `referral_phone` (normalized digits or trailing 10 digits)
 */
export async function findMatchingSponsorDownline(
  sponsorId: string | null,
  referralPhone: string | null,
  runner: QueryRunner = getPool()
): Promise<DownlineRecord | null> {
  if (sponsorId && sponsorId !== 'DIRECT') {
    const cleanCode = sponsorId.trim().toUpperCase();
    const res = await runner.query<DownlineRecord>(
      `SELECT * FROM downlines
       WHERE is_active = TRUE
         AND (upper(sponsor_code) = $1 OR (member_id <> '' AND upper(member_id) = $2))
       LIMIT 1`,
      [cleanCode, cleanCode]
    );
    if (res.rows[0]) return res.rows[0];
  }

  const refDigits = normalizePhoneDigits(referralPhone);
  if (refDigits.length >= 7) {
    const lastTen = refDigits.slice(-10);
    const res = await runner.query<DownlineRecord>(
      `SELECT * FROM downlines
       WHERE is_active = TRUE
         AND whatsapp_phone <> ''
         AND right(regexp_replace(whatsapp_phone, '[^0-9]', '', 'g'), length($1)) = $1
       ORDER BY id ASC
       LIMIT 1`,
      [lastTen]
    );
    if (res.rows[0]) return res.rows[0];
  }

  return null;
}

/**
 * Stores or updates the latest inbound WhatsApp referral tag keyed by normalized 10-digit phone.
 * Rejects invalid phones and never stores or overwrites with 'DIRECT'.
 */
export async function upsertWhatsAppReferral(
  rawPhone: string,
  rawRefId: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const phoneKey = normalizePhoneKey(rawPhone);
  const refId = normalizeRefId(rawRefId);
  if (!phoneKey || refId === 'DIRECT') return false;

  const cleanRawPhone =
    typeof rawPhone === 'string'
      ? rawPhone.trim().slice(0, 32)
      : normalizePhoneDigits(rawPhone).slice(0, 32);
  const now = new Date().toISOString();
  await runner.query(
    `INSERT INTO whatsapp_referrals (phone_key, raw_phone, ref_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (phone_key) DO UPDATE
     SET raw_phone = EXCLUDED.raw_phone,
         ref_id = CASE
           WHEN EXCLUDED.ref_id <> 'DIRECT' THEN EXCLUDED.ref_id
           ELSE whatsapp_referrals.ref_id
         END,
         updated_at = EXCLUDED.updated_at`,
    [phoneKey, cleanRawPhone || phoneKey, refId, now]
  );
  return true;
}

/**
 * Looks up the latest inbound WhatsApp referral tag for a prospect's phone number.
 */
export async function findWhatsAppReferralByPhone(
  rawPhone: string,
  runner: QueryRunner = getPool()
): Promise<string | null> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) return null;

  const res = await runner.query<{ ref_id: string }>(
    'SELECT ref_id FROM whatsapp_referrals WHERE phone_key = $1 LIMIT 1',
    [phoneKey]
  );
  const candidate = normalizeRefId(res.rows[0]?.ref_id);
  return candidate !== 'DIRECT' ? candidate : null;
}

/**
 * Records a WhatsApp opt-out keyed by normalized 10-digit phone and updates matching leads.
 */
export async function recordWhatsAppOptOut(
  rawPhone: string,
  source = 'keyword_stop',
  reason = '',
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) return false;

  const cleanRawPhone =
    typeof rawPhone === 'string'
      ? rawPhone.trim().slice(0, 32)
      : normalizePhoneDigits(rawPhone).slice(0, 32);
  const now = new Date().toISOString();

  await runner.query(
    `INSERT INTO whatsapp_opt_outs (
      phone_key, raw_phone, source, reason, opted_out_at, resubscribed_at, is_opted_out
    ) VALUES ($1, $2, $3, $4, $5, NULL, TRUE)
    ON CONFLICT (phone_key) DO UPDATE
    SET raw_phone = EXCLUDED.raw_phone,
        source = EXCLUDED.source,
        reason = EXCLUDED.reason,
        opted_out_at = CASE
          WHEN whatsapp_opt_outs.is_opted_out = TRUE THEN whatsapp_opt_outs.opted_out_at
          ELSE EXCLUDED.opted_out_at
        END,
        resubscribed_at = NULL,
        is_opted_out = TRUE`,
    [phoneKey, cleanRawPhone || phoneKey, source.slice(0, 64), reason.slice(0, 200), now]
  );

  await runner.query(
    `INSERT INTO whatsapp_consents (
      phone_key, raw_phone, opt_in_status, opt_out_at,
      suppressed, suppression_reason, suppressed_at
    ) VALUES ($1, $2, FALSE, $3::timestamptz, TRUE, $4, $3::timestamptz)
    ON CONFLICT (phone_key) DO UPDATE
    SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
        opt_in_status = FALSE,
        opt_out_at = COALESCE(whatsapp_consents.opt_out_at, EXCLUDED.opt_out_at),
        suppressed = TRUE,
        suppression_reason = EXCLUDED.suppression_reason,
        suppressed_at = COALESCE(whatsapp_consents.suppressed_at, EXCLUDED.suppressed_at),
        updated_at = NOW()`,
    [phoneKey, cleanRawPhone || phoneKey, now, (reason || source || 'opt_out').slice(0, 200)]
  );

  await runner.query(
    `UPDATE leads
     SET whatsapp_opt_out = TRUE,
         whatsapp_opt_out_at = COALESCE(whatsapp_opt_out_at, $1),
         whatsapp_suppressed = TRUE
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $2`,
    [now, phoneKey]
  );

  // Lead WhatsApp opt-out NEVER cascades to Downline Leader records (DLs use Telegram independently).
  return true;
}

/**
 * Clears an active Lead WhatsApp opt-out when a prospect explicitly resubscribes (e.g. START/RESTART).
 * Strictly isolated to Lead WhatsApp records — NEVER modifies Downline Leader records.
 */
export async function clearWhatsAppOptOut(
  rawPhone: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) return false;

  const now = new Date().toISOString();
  await runner.query(
    `UPDATE whatsapp_opt_outs
     SET is_opted_out = FALSE,
         resubscribed_at = $1
     WHERE phone_key = $2 AND is_opted_out = TRUE`,
    [now, phoneKey]
  );

  await runner.query(
    `INSERT INTO whatsapp_consents (
      phone_key, raw_phone, opt_in_status, consent_at,
      consent_source, consent_version, consent_text, suppressed, suppression_reason, suppressed_at
    ) VALUES ($1, $2, TRUE, $3::timestamptz, 'inbound_whatsapp_start', 'whatsapp-keyword-start-v1', 'Inbound WhatsApp START/RESTART keyword opt-in', FALSE, NULL, NULL)
    ON CONFLICT (phone_key) DO UPDATE
    SET opt_in_status = TRUE,
        consent_at = EXCLUDED.consent_at,
        consent_source = EXCLUDED.consent_source,
        consent_version = EXCLUDED.consent_version,
        consent_text = EXCLUDED.consent_text,
        suppressed = FALSE,
        suppression_reason = NULL,
        suppressed_at = NULL,
        updated_at = NOW()`,
    [phoneKey, phoneKey, now]
  );

  await runner.query(
    `UPDATE leads
     SET whatsapp_opt_out = FALSE,
         whatsapp_suppressed = FALSE,
         whatsapp_opt_in = TRUE,
         whatsapp_opt_in_at = COALESCE(whatsapp_opt_in_at, $2)
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
       AND (whatsapp_opt_out = TRUE OR whatsapp_suppressed = TRUE)`,
    [phoneKey, now]
  );

  return true;
}

export const DL_WHATSAPP_CONSENT_SOURCE = 'admin_verified_dl_opt_in';
export const DL_WHATSAPP_CONSENT_VERSION = 'dl-v1-2026-12';

/**
 * DEPRECATED: Downline Leaders (DLs) communicate exclusively via Telegram (Phase 3).
 * Never reads or writes the Lead-only `whatsapp_consents` / `whatsapp_opt_outs` tables
 * so shared phone numbers can never pollute Lead WhatsApp consent state.
 */
export async function recordDownlineConsent(
  input: {
    downlineId?: number | null;
    rawPhone: string;
    optInRequested: boolean | null;
    consentSource?: string | null;
    consentVersion?: string | null;
    now?: string;
  },
  runner: QueryRunner = getPool()
): Promise<{
  effectiveOptIn: boolean | null;
  effectiveOptInAt: string | null;
  suppressed: boolean;
}> {
  const now = input.now || new Date().toISOString();
  const cleanSource = (input.consentSource || DL_WHATSAPP_CONSENT_SOURCE).trim().slice(0, 64);
  const cleanVersion = (input.consentVersion || DL_WHATSAPP_CONSENT_VERSION).trim().slice(0, 64);

  if (input.optInRequested === true) {
    if (input.downlineId) {
      const upd = await runner.query(
        `UPDATE downlines
         SET whatsapp_opt_in = TRUE,
             whatsapp_opt_in_at = COALESCE(whatsapp_opt_in_at, $2::timestamptz),
             whatsapp_consent_source = $3,
             whatsapp_consent_version = $4,
             whatsapp_opt_out = FALSE
         WHERE id = $1 AND COALESCE(whatsapp_opt_out, FALSE) = FALSE`,
        [input.downlineId, now, cleanSource, cleanVersion]
      );
      if ((upd.rowCount ?? 0) === 0) {
        const existsRes = await runner.query<{ id: number; whatsapp_opt_out: boolean }>(
          'SELECT id, COALESCE(whatsapp_opt_out, FALSE) AS whatsapp_opt_out FROM downlines WHERE id = $1 LIMIT 1',
          [input.downlineId]
        );
        if (!existsRes.rows[0]) {
          return { effectiveOptIn: null, effectiveOptInAt: null, suppressed: false };
        }
        return { effectiveOptIn: false, effectiveOptInAt: null, suppressed: true };
      }
    }
    return { effectiveOptIn: true, effectiveOptInAt: now, suppressed: false };
  }

  if (input.optInRequested === false) {
    if (input.downlineId) {
      await runner.query(
        `UPDATE downlines
         SET whatsapp_opt_in = FALSE,
             whatsapp_consent_source = $2,
             whatsapp_consent_version = $3
         WHERE id = $1`,
        [input.downlineId, cleanSource, cleanVersion]
      );
    }
    return { effectiveOptIn: false, effectiveOptInAt: null, suppressed: false };
  }

  return { effectiveOptIn: null, effectiveOptInAt: null, suppressed: false };
}

export const WHATSAPP_CONSENT_VERSION = 'v3-2026-12';
export const WHATSAPP_CONSENT_SOURCE = 'web_lead_form';
export const WHATSAPP_CONSENT_TEXT =
  'Yes, send me WhatsApp messages with webinar-related information, my booking confirmation, session reminders (morning reminders ahead of the session and a final 60-minute reminder), and up to 3 follow-up messages if I have not booked yet. I understand I can reply STOP anytime to opt out.';

export interface WhatsAppConsentRecord {
  phone_key: string;
  raw_phone: string;
  opt_in_status: boolean | null;
  consent_at: string | Date | null;
  consent_source: string | null;
  consent_version: string | null;
  consent_text: string | null;
  opt_out_at: string | Date | null;
  suppressed: boolean;
  suppression_reason: string | null;
  suppressed_at: string | Date | null;
}

export interface LeadConsentResolution {
  phoneKey: string | null;
  effectiveOptIn: boolean | null;
  effectiveOptInAt: string | null;
  consentSource: string | null;
  consentVersion: string | null;
  consentText: string | null;
  effectiveOptOut: boolean;
  effectiveOptOutAt: string | null;
  suppressed: boolean;
  preservedPriorOptOut: boolean;
}

export async function recordLeadConsentAtCapture(
  input: {
    rawPhone: string;
    optInRequested: boolean | null;
    consentSource?: string | null;
    consentVersion?: string | null;
    consentText?: string | null;
    now?: string;
  },
  runner: QueryRunner = getPool()
): Promise<LeadConsentResolution> {
  const phoneKey = normalizePhoneKey(input.rawPhone);
  const now = input.now || new Date().toISOString();
  const cleanRawPhone =
    typeof input.rawPhone === 'string'
      ? input.rawPhone.trim().slice(0, 32)
      : normalizePhoneDigits(input.rawPhone).slice(0, 32);
  const cleanSource = (input.consentSource || WHATSAPP_CONSENT_SOURCE).trim().slice(0, 64);
  const cleanVersion = (input.consentVersion || WHATSAPP_CONSENT_VERSION).trim().slice(0, 64);
  const cleanText = (input.consentText || WHATSAPP_CONSENT_TEXT).trim().slice(0, 600);

  if (!phoneKey) {
    return {
      phoneKey: null,
      effectiveOptIn: input.optInRequested,
      effectiveOptInAt: input.optInRequested === true ? now : null,
      consentSource: input.optInRequested !== null ? cleanSource : null,
      consentVersion: input.optInRequested !== null ? cleanVersion : null,
      consentText: input.optInRequested !== null ? cleanText : null,
      effectiveOptOut: false,
      effectiveOptOutAt: null,
      suppressed: false,
      preservedPriorOptOut: false,
    };
  }

  const existingConsentRes = await runner.query<WhatsAppConsentRecord>(
    `SELECT phone_key, raw_phone, opt_in_status, consent_at, consent_source, consent_version,
            consent_text, opt_out_at, suppressed, suppression_reason, suppressed_at
     FROM whatsapp_consents
     WHERE phone_key = $1
     LIMIT 1`,
    [phoneKey]
  );
  const existingOptOutRes = await runner.query<{ is_opted_out: boolean; opted_out_at: string }>(
    `SELECT is_opted_out, opted_out_at
     FROM whatsapp_opt_outs
     WHERE phone_key = $1 AND is_opted_out = TRUE
     LIMIT 1`,
    [phoneKey]
  );
  const legacyOptOutLeadRes = await runner.query<{ whatsapp_opt_out_at: string | null }>(
    `SELECT whatsapp_opt_out_at
     FROM leads
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
       AND (whatsapp_opt_out = TRUE OR whatsapp_suppressed = TRUE)
     ORDER BY id DESC
     LIMIT 1`,
    [phoneKey]
  );

  const existingConsent = existingConsentRes.rows[0] ?? null;
  const activeOptOutRow = existingOptOutRes.rows[0] ?? null;
  const legacyOptOutLead = legacyOptOutLeadRes.rows[0] ?? null;
  const isAlreadySuppressed =
    Boolean(activeOptOutRow?.is_opted_out) ||
    Boolean(existingConsent?.suppressed) ||
    Boolean(legacyOptOutLead);

  // Preserve known opt-outs/suppressions even on unauthenticated web re-registration.
  if (isAlreadySuppressed) {
    const priorOptOutAt =
      activeOptOutRow?.opted_out_at ||
      (existingConsent?.opt_out_at ? new Date(existingConsent.opt_out_at).toISOString() : null) ||
      legacyOptOutLead?.whatsapp_opt_out_at ||
      now;
    await runner.query(
      `INSERT INTO whatsapp_consents (
        phone_key, raw_phone, opt_in_status, opt_out_at, suppressed, suppression_reason, suppressed_at
      ) VALUES ($1, $2, FALSE, $3::timestamptz, TRUE, 'preserved_prior_opt_out', $3::timestamptz)
      ON CONFLICT (phone_key) DO UPDATE
      SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
          opt_in_status = FALSE,
          opt_out_at = COALESCE(whatsapp_consents.opt_out_at, EXCLUDED.opt_out_at),
          suppressed = TRUE,
          updated_at = NOW()`,
      [phoneKey, cleanRawPhone || phoneKey, priorOptOutAt]
    );
    return {
      phoneKey,
      effectiveOptIn: false,
      effectiveOptInAt: null,
      consentSource: input.optInRequested !== null ? cleanSource : existingConsent?.consent_source ?? null,
      consentVersion: input.optInRequested !== null ? cleanVersion : existingConsent?.consent_version ?? null,
      consentText: input.optInRequested !== null ? cleanText : existingConsent?.consent_text ?? null,
      effectiveOptOut: true,
      effectiveOptOutAt: priorOptOutAt,
      suppressed: true,
      preservedPriorOptOut: true,
    };
  }

  if (input.optInRequested === true) {
    await runner.query(
      `INSERT INTO whatsapp_consents (
        phone_key, raw_phone, opt_in_status, consent_at,
        consent_source, consent_version, consent_text, suppressed
      ) VALUES ($1, $2, TRUE, $3::timestamptz, $4, $5, $6, FALSE)
      ON CONFLICT (phone_key) DO UPDATE
      SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
          opt_in_status = TRUE,
          consent_at = EXCLUDED.consent_at,
          consent_source = EXCLUDED.consent_source,
          consent_version = EXCLUDED.consent_version,
          consent_text = EXCLUDED.consent_text,
          suppressed = FALSE,
          updated_at = NOW()`,
      [phoneKey, cleanRawPhone || phoneKey, now, cleanSource, cleanVersion, cleanText]
    );
    return {
      phoneKey,
      effectiveOptIn: true,
      effectiveOptInAt: now,
      consentSource: cleanSource,
      consentVersion: cleanVersion,
      consentText: cleanText,
      effectiveOptOut: false,
      effectiveOptOutAt: null,
      suppressed: false,
      preservedPriorOptOut: false,
    };
  }

  if (input.optInRequested === false) {
    await runner.query(
      `INSERT INTO whatsapp_consents (
        phone_key, raw_phone, opt_in_status, consent_at,
        consent_source, consent_version, consent_text, suppressed
      ) VALUES ($1, $2, FALSE, NULL, $3, $4, $5, FALSE)
      ON CONFLICT (phone_key) DO UPDATE
      SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
          opt_in_status = FALSE,
          consent_source = EXCLUDED.consent_source,
          consent_version = EXCLUDED.consent_version,
          consent_text = EXCLUDED.consent_text,
          suppressed = FALSE,
          updated_at = NOW()`,
      [phoneKey, cleanRawPhone || phoneKey, cleanSource, cleanVersion, cleanText]
    );
    return {
      phoneKey,
      effectiveOptIn: false,
      effectiveOptInAt: null,
      consentSource: cleanSource,
      consentVersion: cleanVersion,
      consentText: cleanText,
      effectiveOptOut: false,
      effectiveOptOutAt: null,
      suppressed: false,
      preservedPriorOptOut: false,
    };
  }

  // optInRequested === null (omitted): preserve existing verified consent if present, otherwise stay unknown (null).
  const existingOptInAtIso = existingConsent?.consent_at
    ? new Date(existingConsent.consent_at).toISOString()
    : null;
  return {
    phoneKey,
    effectiveOptIn: existingConsent?.opt_in_status ?? null,
    effectiveOptInAt: existingConsent?.opt_in_status === true ? existingOptInAtIso : null,
    consentSource: existingConsent?.consent_source ?? null,
    consentVersion: existingConsent?.consent_version ?? null,
    consentText: existingConsent?.consent_text ?? null,
    effectiveOptOut: false,
    effectiveOptOutAt: null,
    suppressed: false,
    preservedPriorOptOut: false,
  };
}

/**
 * Handles provider contact.created / contact.updated webhooks safely:
 * - "unsubscribed" immediately records opt-out & suppression.
 * - "subscribed" NEVER reactivates an unsubscribed/suppressed contact and NEVER upgrades unknown consent to opted_in.
 */
export async function syncProviderContactSubscription(
  rawPhone: string,
  subscriptionStatus: 'subscribed' | 'unsubscribed',
  eventType: string,
  runner: QueryRunner = getPool()
): Promise<{
  phoneKey: string | null;
  optedOutRecorded: boolean;
  reactivationBlocked: boolean;
}> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) {
    return { phoneKey: null, optedOutRecorded: false, reactivationBlocked: false };
  }

  if (subscriptionStatus === 'unsubscribed') {
    await recordWhatsAppOptOut(
      rawPhone,
      `wanotifier_${eventType}`,
      'contact_status_unsubscribed',
      runner
    );
    return { phoneKey, optedOutRecorded: true, reactivationBlocked: false };
  }

  const existingOptOut = await isWhatsAppPhoneOptedOut(rawPhone, runner);
  const consentRes = await runner.query<{ opt_in_status: boolean | null; suppressed: boolean }>(
    `SELECT opt_in_status, suppressed FROM whatsapp_consents WHERE phone_key = $1 LIMIT 1`,
    [phoneKey]
  );
  const existingConsent = consentRes.rows[0] ?? null;
  const wasUnsubscribedOrSuppressed =
    existingOptOut || Boolean(existingConsent?.suppressed) || existingConsent?.opt_in_status === false;

  // Record contact row as unknown if absent, but never mark opted_in or clear prior suppression.
  await runner.query(
    `INSERT INTO whatsapp_consents (
      phone_key, raw_phone, opt_in_status, consent_source, suppressed
    ) VALUES ($1, $2, NULL, $3, FALSE)
    ON CONFLICT (phone_key) DO UPDATE
    SET updated_at = NOW()`,
    [phoneKey, String(rawPhone || phoneKey).trim().slice(0, 32), `wanotifier_${eventType}`]
  );

  return {
    phoneKey,
    optedOutRecorded: false,
    reactivationBlocked: wasUnsubscribedOrSuppressed,
  };
}

const LEAD_ONLY_CONSENT_SOURCES = new Set(['web_lead_form', 'legacy_explicit_opt_in']);
const DL_ONLY_CONSENT_SOURCES = new Set([
  'admin_verified_dl_opt_in',
  'partner_onboarding',
  'dl_opt_in_form',
]);

export async function checkWhatsAppConsentAndSuppression(
  rawPhone: string,
  requireExplicitConsent: boolean,
  runner: QueryRunner = getPool(),
  recipientRole: 'lead' | 'downline' | 'inbound_contact' = 'lead'
): Promise<{
  allowed: boolean;
  reasonCode: 'RECIPIENT_OPTED_OUT' | 'RECIPIENT_SUPPRESSED' | 'MISSING_WHATSAPP_CONSENT' | null;
  reasonMessage: string | null;
}> {
  if (recipientRole === 'downline') {
    return {
      allowed: false,
      reasonCode: 'MISSING_WHATSAPP_CONSENT',
      reasonMessage:
        'Downline Leader notifications do not use WhatsApp consent; Telegram is the exclusive DL channel.',
    };
  }

  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) {
    // Fail closed so unsupported/non-Indian/invalid legacy numbers can never bypass
    // suppression or consent checks via any caller.
    return {
      allowed: false,
      reasonCode: 'MISSING_WHATSAPP_CONSENT',
      reasonMessage:
        'Unsupported or invalid phone number; automated WhatsApp dispatch is blocked.',
    };
  }

  const optOutRes = await runner.query<{ is_opted_out: boolean }>(
    'SELECT is_opted_out FROM whatsapp_opt_outs WHERE phone_key = $1 LIMIT 1',
    [phoneKey]
  );
  if (optOutRes.rows[0]?.is_opted_out === true) {
    return {
      allowed: false,
      reasonCode: 'RECIPIENT_OPTED_OUT',
      reasonMessage: 'Recipient has opted out of WhatsApp notifications.',
    };
  }

  const consentRes = await runner.query<{
    opt_in_status: boolean | null;
    suppressed: boolean;
    opt_out_at: string | Date | null;
    consent_source?: string | null;
  }>(
    `SELECT opt_in_status, suppressed, opt_out_at, consent_source
     FROM whatsapp_consents
     WHERE phone_key = $1
     LIMIT 1`,
    [phoneKey]
  );
  const consentRow = consentRes.rows[0] ?? null;

  if (consentRow?.suppressed === true || (consentRow?.opt_out_at && consentRow.opt_in_status !== true)) {
    return {
      allowed: false,
      reasonCode: 'RECIPIENT_SUPPRESSED',
      reasonMessage: 'Recipient is marked suppressed from WhatsApp notifications.',
    };
  }

  const leadRes = await runner.query<{
    whatsapp_opt_in: boolean | null;
    whatsapp_opt_out: boolean;
    whatsapp_suppressed: boolean;
  }>(
    `SELECT whatsapp_opt_in, whatsapp_opt_out, COALESCE(whatsapp_suppressed, FALSE) AS whatsapp_suppressed
     FROM leads
     WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
     ORDER BY id DESC
     LIMIT 1`,
    [phoneKey]
  );
  const latestLead = leadRes.rows[0] ?? null;

  if (latestLead?.whatsapp_opt_out === true || latestLead?.whatsapp_suppressed === true) {
    return {
      allowed: false,
      reasonCode: latestLead.whatsapp_opt_out ? 'RECIPIENT_OPTED_OUT' : 'RECIPIENT_SUPPRESSED',
      reasonMessage: 'Recipient lead record is opted out or suppressed from WhatsApp notifications.',
    };
  }

  // Conservative fail-closed policy (pending final owner approval):
  // Explicitly declined consent records block even scoped session replies.
  const hasExplicitDeclinedConsent =
    consentRow?.opt_in_status === false ||
    (consentRow === null && latestLead?.whatsapp_opt_in === false);
  if (hasExplicitDeclinedConsent) {
    return {
      allowed: false,
      reasonCode: 'MISSING_WHATSAPP_CONSENT',
      reasonMessage: 'Recipient explicitly declined WhatsApp notifications.',
    };
  }

  if (requireExplicitConsent) {
    const source = (consentRow?.consent_source || '').trim();
    const hasLeadConsentRow =
      consentRow?.opt_in_status === true && !DL_ONLY_CONSENT_SOURCES.has(source);
    const hasExplicitConsent =
      hasLeadConsentRow || (consentRow === null && latestLead?.whatsapp_opt_in === true);
    if (!hasExplicitConsent) {
      return {
        allowed: false,
        reasonCode: 'MISSING_WHATSAPP_CONSENT',
        reasonMessage: 'Recipient WhatsApp consent status is unknown; opt-in is required.',
      };
    }
  }

  return { allowed: true, reasonCode: null, reasonMessage: null };
}

/**
 * Returns true if the normalized phone number is currently opted out of WhatsApp messages.
 */
export async function isWhatsAppPhoneOptedOut(
  rawPhone: string,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const phoneKey = normalizePhoneKey(rawPhone);
  if (!phoneKey) return false;

  const res = await runner.query<{ is_opted_out: boolean }>(
    'SELECT is_opted_out FROM whatsapp_opt_outs WHERE phone_key = $1 LIMIT 1',
    [phoneKey]
  );
  return res.rows[0]?.is_opted_out === true;
}

/**
 * Atomically claims a webhook deduplication key in PostgreSQL with TTL expiration.
 * Returns { claimed: true } if this caller should process the event, or { claimed: false, existingRef } if duplicate.
 */
export async function claimWebhookDedupKey(
  dedupKey: string,
  provider: string,
  refId: string,
  ttlMs: number,
  runner: QueryRunner = getPool()
): Promise<{ claimed: boolean; existingRef: string | null }> {
  const cleanKey = dedupKey.trim().slice(0, 255);
  if (!cleanKey) return { claimed: true, existingRef: null };

  const expiresAt = new Date(Date.now() + Math.max(1_000, ttlMs)).toISOString();
  const claimRes = await runner.query<{ dedup_key: string }>(
    `INSERT INTO whatsapp_webhook_dedup (dedup_key, provider, ref_id, expires_at)
     VALUES ($1, $2, $3, $4::timestamptz)
     ON CONFLICT (dedup_key) DO UPDATE
     SET provider = EXCLUDED.provider,
         ref_id = EXCLUDED.ref_id,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()
     WHERE whatsapp_webhook_dedup.expires_at <= NOW()
     RETURNING dedup_key`,
    [cleanKey, provider.slice(0, 32), refId.slice(0, 32), expiresAt]
  );

  if ((claimRes.rowCount ?? 0) > 0) {
    return { claimed: true, existingRef: null };
  }

  const existingRes = await runner.query<{ ref_id: string }>(
    'SELECT ref_id FROM whatsapp_webhook_dedup WHERE dedup_key = $1 LIMIT 1',
    [cleanKey]
  );
  return { claimed: false, existingRef: existingRes.rows[0]?.ref_id ?? null };
}

export interface WhatsAppMessageLogEntry {
  jobId?: number | null;
  jobKey?: string | null;
  channel?: 'whatsapp' | 'telegram';
  recipientRole?: 'lead' | 'inbound_contact' | 'downline';
  workflow: string;
  provider: string;
  phoneKey: string;
  destinationRef?: string | null;
  leadId?: number | null;
  webinarRegistrationId?: number | null;
  downlineId?: number | null;
  sentIstDate?: string | null;
  status: string;
  accepted: boolean;
  deliveryConfirmed: boolean;
  retryable: boolean;
  httpStatus?: number | null;
  providerMessageId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attempts: number;
}

export async function logWhatsAppMessageAttempt(
  entry: WhatsAppMessageLogEntry,
  runner: QueryRunner = getPool()
): Promise<number | null> {
  const res = await runner.query<{ id: number }>(
    `INSERT INTO whatsapp_message_logs (
      job_id, job_key, channel, recipient_role, workflow, provider, phone_key, destination_ref,
      lead_id, webinar_registration_id,
      status, accepted, delivery_confirmed,
      retryable, http_status, provider_message_id, error_code, error_message, attempts,
      downline_id, sent_ist_date
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
    RETURNING id`,
    [
      entry.jobId ?? null,
      entry.jobKey ? entry.jobKey.slice(0, 128) : null,
      entry.channel ?? 'whatsapp',
      entry.recipientRole ?? 'lead',
      entry.workflow.slice(0, 64),
      entry.provider.slice(0, 32),
      entry.phoneKey.slice(0, 32),
      entry.destinationRef ? entry.destinationRef.slice(0, 128) : null,
      entry.leadId ?? null,
      entry.webinarRegistrationId ?? null,
      entry.status.slice(0, 32),
      entry.accepted,
      entry.deliveryConfirmed,
      entry.retryable,
      entry.httpStatus ?? null,
      entry.providerMessageId ? entry.providerMessageId.slice(0, 128) : null,
      entry.errorCode ? entry.errorCode.slice(0, 64) : null,
      entry.errorMessage ? entry.errorMessage.slice(0, 300) : null,
      entry.attempts,
      entry.downlineId ?? null,
      entry.sentIstDate ? entry.sentIstDate.slice(0, 16) : null,
    ]
  );
  return res.rows[0]?.id ?? null;
}

export type WebhookEventStatus = 'received' | 'processing' | 'processed' | 'ignored' | 'failed';

export interface WebhookEventRow {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: unknown;
  status: WebhookEventStatus;
  error_details: string | null;
  attempts: number;
  received_at: string | Date;
  processed_at: string | Date | null;
}

export async function claimDurableWebhookEvent(
  input: {
    provider: string;
    deliveryId: string;
    eventType: string;
    phoneKey?: string | null;
    refId?: string | null;
    recoveryPayload?: unknown;
  },
  runner: QueryRunner = getPool()
): Promise<{ claimed: true; id: number } | { claimed: false; existingStatus: string }> {
  const provider = input.provider.trim().slice(0, 32);
  const deliveryId = input.deliveryId.trim().slice(0, 128);
  const eventType = input.eventType.trim().slice(0, 64) || 'unknown';
  const recoveryJson =
    input.recoveryPayload !== undefined ? JSON.stringify(input.recoveryPayload) : null;

  const insertRes = await runner.query<{ id: number }>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, phone_key, ref_id, recovery_payload, status, attempts
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'processing', 1)
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id`,
    [
      provider,
      deliveryId,
      eventType,
      input.phoneKey ? input.phoneKey.slice(0, 32) : null,
      input.refId ? input.refId.slice(0, 32) : null,
      recoveryJson,
    ]
  );

  if (insertRes.rows[0]) {
    return { claimed: true, id: insertRes.rows[0].id };
  }

  const existingRes = await runner.query<{ status: string }>(
    `SELECT status FROM webhook_events
     WHERE provider = $1 AND delivery_id = $2
     LIMIT 1`,
    [provider, deliveryId]
  );
  const existingStatus = existingRes.rows[0]?.status ?? 'unknown';

  // If the prior delivery failed or timed out stale in 'processing', re-claim on provider/manual retry
  if (
    existingStatus === 'failed' ||
    existingStatus === 'received' ||
    existingStatus === 'processing'
  ) {
    const rowRes = await runner.query<{
      id: number;
      status: string;
      received_at: string | Date;
    }>(
      `SELECT id, status, received_at FROM webhook_events
       WHERE provider = $1 AND delivery_id = $2
       LIMIT 1`,
      [provider, deliveryId]
    );
    const existingRow = rowRes.rows[0];
    if (existingRow) {
      const reclaimed = await claimRecoverableWebhookEvent(existingRow.id, runner);
      if (reclaimed) {
        return { claimed: true, id: existingRow.id };
      }
      // Allow bounded same-deliveryId retries for pre-dispatch conversion transaction failures
      // (which set recoverable=false so funnel-link cron recovery never hijacks them).
      if (existingStatus === 'failed' && provider === 'wanotifier' && eventType === 'message.received') {
        const retryConvRes = await runner.query<{ id: number }>(
          `UPDATE webhook_events
           SET status = 'processing',
               attempts = attempts + 1
           WHERE id = $1
             AND provider = 'wanotifier'
             AND event_type = 'message.received'
             AND status = 'failed'
             AND attempts < 5
             AND recovery_payload->>'conversionRetryable' = 'true'
             AND recovery_payload->>'dispatchState' = 'pending'
             AND recovery_payload->>'dispatchOwner' IS NULL
           RETURNING id`,
          [existingRow.id]
        );
        if ((retryConvRes.rowCount ?? 0) > 0) {
          return { claimed: true, id: existingRow.id };
        }
      }
      return { claimed: false, existingStatus: existingRow.status };
    }
  }

  return {
    claimed: false,
    existingStatus,
  };
}

export async function updateDurableWebhookEventStatus(
  id: number,
  updates: {
    status: WebhookEventStatus;
    phoneKey?: string | null;
    refId?: string | null;
    errorDetails?: string | null;
    clearRecoveryPayload?: boolean;
    replacementRecoveryPayload?: unknown;
    expectedDispatchOwner?: string | null;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const isTerminal = updates.status === 'processed' || updates.status === 'ignored';
  const hasReplacement = updates.replacementRecoveryPayload !== undefined;
  const expectedOwner = updates.expectedDispatchOwner ?? null;

  if (hasReplacement) {
    const res = await runner.query(
      `UPDATE webhook_events
       SET status = $2,
           phone_key = COALESCE($3, phone_key),
           ref_id = COALESCE($4, ref_id),
           error_details = $5,
           recovery_payload = $7::jsonb,
           processed_at = CASE WHEN $6::boolean THEN NOW() ELSE processed_at END
       WHERE id = $1
         AND (
           $8::text IS NULL
           OR recovery_payload->>'dispatchOwner' = $8::text
         )`,
      [
        id,
        updates.status,
        updates.phoneKey ? updates.phoneKey.slice(0, 32) : null,
        updates.refId ? updates.refId.slice(0, 32) : null,
        updates.errorDetails ? updates.errorDetails.slice(0, 300) : null,
        isTerminal,
        JSON.stringify(updates.replacementRecoveryPayload),
        expectedOwner,
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }

  const res = await runner.query(
    `UPDATE webhook_events
     SET status = $2,
         phone_key = COALESCE($3, phone_key),
         ref_id = COALESCE($4, ref_id),
         error_details = $5,
         recovery_payload = CASE WHEN $7::boolean THEN NULL ELSE recovery_payload END,
         processed_at = CASE WHEN $6::boolean THEN NOW() ELSE processed_at END
     WHERE id = $1
       AND (
         $8::text IS NULL
         OR recovery_payload->>'dispatchOwner' = $8::text
       )`,
    [
      id,
      updates.status,
      updates.phoneKey ? updates.phoneKey.slice(0, 32) : null,
      updates.refId ? updates.refId.slice(0, 32) : null,
      updates.errorDetails ? updates.errorDetails.slice(0, 300) : null,
      isTerminal,
      updates.clearRecoveryPayload === true,
      expectedOwner,
    ]
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Atomically claims exclusive pre-dispatch ownership for a webhook event
 * using existing `webhook_events.recovery_payload` JSONB (no open DB transaction
 * held across the external HTTP request).
 *
 * Returns `{ acquired: true }` only when the conditional UPDATE commits and
 * affects exactly one eligible row. Any error, timeout, or 0-row result MUST
 * prevent outbound HTTP dispatch.
 */
export async function acquireWebhookDispatchFence(
  id: number,
  input: {
    phoneKey?: string | null;
    refId?: string | null;
    recoveryPayload: unknown;
  },
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET recovery_payload = $2::jsonb,
         phone_key = COALESCE($3, phone_key),
         ref_id = COALESCE($4, ref_id)
     WHERE id = $1
       AND status = 'processing'
       AND COALESCE(recovery_payload->>'recoverable', 'true') <> 'false'
       AND COALESCE(recovery_payload->>'dispatchState', 'pending') NOT IN ('dispatch_started', 'completed', 'uncertain_manual_review')
       AND recovery_payload->>'dispatchOwner' IS NULL
     RETURNING id`,
    [
      id,
      JSON.stringify(input.recoveryPayload),
      input.phoneKey ? input.phoneKey.slice(0, 32) : null,
      input.refId ? input.refId.slice(0, 32) : null,
    ]
  );
  return (res.rowCount ?? res.rows.length) === 1;
}

/**
 * Atomically deduplicates inbound `message.received` events by logical provider
 * message ID (`wa_message_id`) across distinct `X-Notifier-Delivery-Id` values
 * using the existing `UNIQUE(provider, delivery_id)` constraint in `webhook_events`.
 */
export async function claimLogicalInboundMessageKey(
  provider: string,
  messageId: string,
  winnerDeliveryId: string,
  runner: QueryRunner = getPool()
): Promise<{ claimed: boolean; winnerDeliveryId: string | null }> {
  const cleanProvider = provider.trim().slice(0, 32);
  const cleanMsgId = messageId.trim().slice(0, 120);
  const dedupDeliveryId = `msg:${cleanMsgId}`.slice(0, 128);
  const cleanWinner = winnerDeliveryId.trim().slice(0, 128);
  const payload = {
    recoverable: false,
    dispatchState: 'completed',
    winnerDeliveryId: cleanWinner,
    audit: {
      sourceEventId: cleanWinner,
      sourceMessageId: cleanMsgId,
      outcome: 'logical_message_dedup_anchor',
      deliveryConfirmed: false,
    },
  };

  const insertRes = await runner.query<{ id: number }>(
    `INSERT INTO webhook_events (
      provider, delivery_id, event_type, recovery_payload, status, attempts, processed_at
    ) VALUES ($1, $2, 'message.received.dedup', $3::jsonb, 'processed', 1, NOW())
    ON CONFLICT (provider, delivery_id) DO NOTHING
    RETURNING id`,
    [cleanProvider, dedupDeliveryId, JSON.stringify(payload)]
  );

  if (insertRes.rows[0]) {
    return { claimed: true, winnerDeliveryId: cleanWinner };
  }

  const existingRes = await runner.query<{ winner: string | null }>(
    `SELECT recovery_payload->>'winnerDeliveryId' AS winner
     FROM webhook_events
     WHERE provider = $1 AND delivery_id = $2
     LIMIT 1`,
    [cleanProvider, dedupDeliveryId]
  );
  const existingWinner = existingRes.rows[0]?.winner ?? null;
  if (existingWinner && existingWinner === cleanWinner) {
    return { claimed: true, winnerDeliveryId: existingWinner };
  }
  return { claimed: false, winnerDeliveryId: existingWinner };
}

/**
 * Conservatively transitions stale `processing` events that either started
 * outbound dispatch (`dispatchState = 'dispatch_started'`) or are ambiguous
 * historical rows (missing `dispatchState`) to terminal manual-review state so
 * they never remain stuck in `processing` and are never automatically resent.
 */
export async function markStaleDispatchedWebhookEventsUncertain(
  provider: string,
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<number> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'failed',
         error_details = CASE
           WHEN recovery_payload->>'dispatchState' = 'dispatch_started'
             THEN 'DISPATCH_INTERRUPTED_UNCERTAIN: Process stopped after dispatch fence committed; manual review required (no auto-resend).'
           ELSE 'LEGACY_PROCESSING_UNCERTAIN: Stale processing row lacks pre-dispatch fence metadata; manual review required (no auto-resend).'
         END,
         recovery_payload = COALESCE(recovery_payload, '{}'::jsonb) || jsonb_build_object(
           'recoverable', false,
           'dispatchState', 'uncertain_manual_review',
           'dispatchOwner', NULL,
           'uncertainMarkedAtIso', NOW()::text
         )
     WHERE id IN (
       SELECT id
       FROM webhook_events
       WHERE provider = $1
         AND event_type = 'message.received'
         AND status = 'processing'
         AND received_at <= NOW() - INTERVAL '2 minutes'
         AND (
           recovery_payload->>'dispatchState' = 'dispatch_started'
           OR recovery_payload->>'dispatchOwner' IS NOT NULL
           OR recovery_payload->>'dispatchState' IS NULL
         )
       ORDER BY received_at ASC
       LIMIT $2
     )
     RETURNING id`,
    [provider, limit]
  );
  return res.rowCount ?? res.rows.length;
}

export async function findRecoverableWebhookEvents(
  provider: string,
  limit = 50,
  runner: QueryRunner = getPool()
): Promise<WebhookEventRow[]> {
  const res = await runner.query<WebhookEventRow>(
    `SELECT id, provider, delivery_id, event_type, phone_key, ref_id,
            recovery_payload, status, error_details, attempts, received_at, processed_at
     FROM webhook_events
     WHERE provider = $1
       AND event_type = 'message.received'
       AND recovery_payload IS NOT NULL
       AND recovery_payload->>'recoverable' IS DISTINCT FROM 'false'
       AND COALESCE(recovery_payload->>'dispatchState', 'pending') NOT IN ('dispatch_started', 'completed', 'uncertain_manual_review')
       AND recovery_payload->>'dispatchOwner' IS NULL
       AND attempts < 5
       AND (
         status IN ('received', 'failed')
         OR (
           status = 'processing'
           AND received_at <= NOW() - INTERVAL '2 minutes'
           AND recovery_payload->>'dispatchState' = 'pending'
         )
       )
     ORDER BY received_at ASC
     LIMIT $2`,
    [provider, limit]
  );
  return res.rows;
}

export async function claimRecoverableWebhookEvent(
  id: number,
  runner: QueryRunner = getPool()
): Promise<boolean> {
  const res = await runner.query<{ id: number }>(
    `UPDATE webhook_events
     SET status = 'processing',
         attempts = attempts + 1
     WHERE id = $1
       AND COALESCE(recovery_payload->>'recoverable', 'true') <> 'false'
       AND COALESCE(recovery_payload->>'dispatchState', 'pending') NOT IN ('dispatch_started', 'completed', 'uncertain_manual_review')
       AND recovery_payload->>'dispatchOwner' IS NULL
       AND (
         status IN ('received', 'failed')
         OR (
           status = 'processing'
           AND received_at <= NOW() - INTERVAL '2 minutes'
           AND recovery_payload->>'dispatchState' = 'pending'
         )
       )
     RETURNING id`,
    [id]
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Priority 2 Fallback Routing on Booking:
 * Executes active assignment_mode ('round_robin', 'city_match', or 'post_webinar_hold')
 */
export async function pickCampaignFallbackDownline(
  leadCity: string,
  runner: QueryRunner = getPool()
): Promise<{
  downlineId: number | null;
  slotNumber: number | null;
  assignmentSource: AssignmentMode;
}> {
  const mode = await getAssignmentMode(runner);

  if (mode === 'post_webinar_hold') {
    return { downlineId: null, slotNumber: null, assignmentSource: 'post_webinar_hold' };
  }

  const activeRes = await runner.query<DownlineRecord>(
    'SELECT * FROM downlines WHERE is_active = TRUE ORDER BY slot_number ASC'
  );
  const activeDownlines = activeRes.rows;

  if (activeDownlines.length === 0) {
    return { downlineId: null, slotNumber: null, assignmentSource: mode };
  }

  if (mode === 'city_match') {
    const normalizedLeadCity = (leadCity || '').trim().toLowerCase();
    if (normalizedLeadCity.length >= 2) {
      const cityMatches = activeDownlines.filter((d) => {
        const dCity = (d.city || '').trim().toLowerCase();
        return (
          dCity.length >= 2 &&
          (dCity === normalizedLeadCity ||
            normalizedLeadCity.includes(dCity) ||
            dCity.includes(normalizedLeadCity))
        );
      });
      if (cityMatches.length > 0) {
        cityMatches.sort(
          (a, b) => a.leads_assigned_count - b.leads_assigned_count || a.slot_number - b.slot_number
        );
        return {
          downlineId: cityMatches[0].id,
          slotNumber: cityMatches[0].slot_number,
          assignmentSource: 'city_match',
        };
      }
    }
  }

  // Round-robin (also fallback if city_match had no matching city)
  const configuredActive = activeDownlines.filter(
    (d) => d.member_id !== '' || d.member_name !== '' || d.whatsapp_phone !== ''
  );
  const pool = configuredActive.length > 0 ? configuredActive : activeDownlines;

  const metaRes = await runner.query<{ value: string }>(
    "SELECT value FROM app_meta WHERE key = 'last_assigned_slot' FOR UPDATE"
  );
  const lastSlot = metaRes.rows[0] ? parseInt(metaRes.rows[0].value, 10) : 0;

  const nextCandidate = pool.find((d) => d.slot_number > lastSlot) || pool[0];
  await runner.query(
    `INSERT INTO app_meta (key, value)
     VALUES ('last_assigned_slot', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [String(nextCandidate.slot_number)]
  );

  return {
    downlineId: nextCandidate.id,
    slotNumber: nextCandidate.slot_number,
    assignmentSource: 'round_robin',
  };
}

export interface MatchedLeadBookingRow {
  id: number;
  session_id: string;
  name: string;
  age?: number;
  sex?: string;
  phone: string;
  email?: string | null;
  location: string;
  sponsor_id: string | null;
  referral_phone: string | null;
  assigned_downline_id: number | null;
  assignment_source: string | null;
  downline_counted: number;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  ref_id: string;
  whatsapp_opt_in?: boolean | null;
  whatsapp_opt_out?: boolean;
  whatsapp_suppressed?: boolean;
  cal_booking_uid?: string | null;
  appointment_start_at?: string | Date | null;
  appointment_join_url?: string | null;
}

/**
 * Resolves Priority 1 (Sponsor Lock) or Priority 2 (Campaign Fallback) downline routing
 * and increments `downlines.leads_assigned_count` once per lead.
 */
export async function resolveLeadBookingRouting(
  client: QueryRunner,
  matchedLead: MatchedLeadBookingRow,
  now: string
): Promise<{
  finalDownlineId: number | null;
  finalSlotNumber: number | null;
  finalSource: string | null;
  routingPriority: 'priority_1_sponsor_lock' | 'priority_2_campaign_fallback';
  shouldIncrementCount: boolean;
}> {
  let finalDownlineId: number | null = matchedLead.assigned_downline_id;
  let finalSlotNumber: number | null = null;
  let finalSource: string | null = matchedLead.assignment_source;
  let routingPriority: 'priority_1_sponsor_lock' | 'priority_2_campaign_fallback' =
    'priority_2_campaign_fallback';

  // Priority 1 (Sponsor Lock): Check if pre-linked assigned_downline_id exists AND that downline is active
  if (finalDownlineId !== null) {
    const sponsorRes = await client.query<DownlineRecord>(
      'SELECT * FROM downlines WHERE id = $1 AND is_active = TRUE',
      [finalDownlineId]
    );

    if (sponsorRes.rows[0]) {
      const hasSponsorAttribution =
        matchedLead.assignment_source === 'sponsor_lock' ||
        Boolean(matchedLead.sponsor_id && matchedLead.sponsor_id !== 'DIRECT') ||
        Boolean(matchedLead.referral_phone);
      routingPriority = hasSponsorAttribution
        ? 'priority_1_sponsor_lock'
        : 'priority_2_campaign_fallback';
      finalSlotNumber = sponsorRes.rows[0].slot_number;
      finalSource = hasSponsorAttribution
        ? 'sponsor_lock'
        : matchedLead.assignment_source || 'round_robin';
    } else {
      // Pre-linked downline is inactive — fall back cleanly
      finalDownlineId = null;
    }
  }

  // If no active pre-link exists yet, honor explicit sponsor_id / referral_phone before Priority 2 fallback
  if (
    finalDownlineId === null &&
    ((matchedLead.sponsor_id && matchedLead.sponsor_id !== 'DIRECT') || matchedLead.referral_phone)
  ) {
    const matchedSponsor = await findMatchingSponsorDownline(
      matchedLead.sponsor_id,
      matchedLead.referral_phone,
      client
    );
    if (matchedSponsor) {
      routingPriority = 'priority_1_sponsor_lock';
      finalDownlineId = matchedSponsor.id;
      finalSlotNumber = matchedSponsor.slot_number;
      finalSource = 'sponsor_lock';
    }
  }

  // Priority 2 (Campaign Traffic Fallback): Only run if no active sponsor lock is present
  if (finalDownlineId === null) {
    routingPriority = 'priority_2_campaign_fallback';
    const fallback = await pickCampaignFallbackDownline(matchedLead.location, client);
    finalDownlineId = fallback.downlineId;
    finalSlotNumber = fallback.slotNumber;
    finalSource = fallback.assignmentSource;
  }

  // Increment leads_assigned_count once per booked lead when assigned to a downline
  const shouldIncrementCount = finalDownlineId !== null && matchedLead.downline_counted === 0;
  if (shouldIncrementCount) {
    await client.query(
      'UPDATE downlines SET leads_assigned_count = leads_assigned_count + 1, updated_at = $1 WHERE id = $2',
      [now, finalDownlineId]
    );
  }

  return {
    finalDownlineId,
    finalSlotNumber,
    finalSource,
    routingPriority,
    shouldIncrementCount,
  };
}

// --- Editable Non-Secret Funnel & Scheduler Settings (persisted in app_meta) ---

export interface SavedFunnelSettings {
  video_url?: string;
  cal_id_url?: string;
  webinar_gg_url?: string;
  webinar_gg_series_id?: string;
  webinar_gg_slot_1_id?: string;
  webinar_gg_slot_1_label?: string;
  webinar_gg_slot_2_id?: string;
  webinar_gg_slot_2_label?: string;
  cal_embed_mode?: 'inline' | 'new_tab';
  whatsapp_number?: string;
  prefilled_message?: string;
  unlock_at_percent?: number;
}

const SETTINGS_KEYS = [
  'funnel_video_url',
  'funnel_cal_id_url',
  'funnel_webinar_gg_url',
  'webinar_gg_series_id',
  'webinar_gg_slot_1_id',
  'webinar_gg_slot_1_label',
  'webinar_gg_slot_2_id',
  'webinar_gg_slot_2_label',
  'funnel_cal_embed_mode',
  'funnel_whatsapp_number',
  'funnel_prefilled_message',
  'funnel_unlock_at_percent',
] as const;

export async function getSavedFunnelSettings(
  runner: QueryRunner = getPool()
): Promise<SavedFunnelSettings> {
  const res = await runner.query<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key = ANY($1::text[])',
    [[...SETTINGS_KEYS]]
  );

  const map = new Map(res.rows.map((r) => [r.key, r.value]));
  const embedMode = map.get('funnel_cal_embed_mode');
  const unlockRaw = map.get('funnel_unlock_at_percent');
  const unlockNum = unlockRaw ? parseInt(unlockRaw, 10) : undefined;

  return {
    video_url: map.get('funnel_video_url') || undefined,
    cal_id_url: map.get('funnel_cal_id_url') || undefined,
    webinar_gg_url: map.get('funnel_webinar_gg_url') || undefined,
    webinar_gg_series_id: map.get('webinar_gg_series_id') || undefined,
    webinar_gg_slot_1_id: map.get('webinar_gg_slot_1_id') || undefined,
    webinar_gg_slot_1_label: map.get('webinar_gg_slot_1_label') || undefined,
    webinar_gg_slot_2_id: map.get('webinar_gg_slot_2_id') || undefined,
    webinar_gg_slot_2_label: map.get('webinar_gg_slot_2_label') || undefined,
    cal_embed_mode: embedMode === 'inline' || embedMode === 'new_tab' ? embedMode : undefined,
    whatsapp_number: map.get('funnel_whatsapp_number') || undefined,
    prefilled_message: map.get('funnel_prefilled_message') || undefined,
    unlock_at_percent:
      unlockNum !== undefined && Number.isFinite(unlockNum) ? unlockNum : undefined,
  };
}

export async function saveFunnelSettings(settings: SavedFunnelSettings): Promise<void> {
  const upsertSql = `
    INSERT INTO app_meta (key, value)
    VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
  `;
  await withTransaction(async (client) => {
    if (settings.video_url !== undefined) {
      await client.query(upsertSql, ['funnel_video_url', settings.video_url]);
    }
    if (settings.cal_id_url !== undefined) {
      await client.query(upsertSql, ['funnel_cal_id_url', settings.cal_id_url]);
    }
    if (settings.webinar_gg_url !== undefined) {
      await client.query(upsertSql, ['funnel_webinar_gg_url', settings.webinar_gg_url]);
    }
    if (settings.webinar_gg_series_id !== undefined) {
      await client.query(upsertSql, ['webinar_gg_series_id', settings.webinar_gg_series_id]);
    }
    if (settings.webinar_gg_slot_1_id !== undefined) {
      await client.query(upsertSql, ['webinar_gg_slot_1_id', settings.webinar_gg_slot_1_id]);
    }
    if (settings.webinar_gg_slot_1_label !== undefined) {
      await client.query(upsertSql, ['webinar_gg_slot_1_label', settings.webinar_gg_slot_1_label]);
    }
    if (settings.webinar_gg_slot_2_id !== undefined) {
      await client.query(upsertSql, ['webinar_gg_slot_2_id', settings.webinar_gg_slot_2_id]);
    }
    if (settings.webinar_gg_slot_2_label !== undefined) {
      await client.query(upsertSql, ['webinar_gg_slot_2_label', settings.webinar_gg_slot_2_label]);
    }
    if (settings.cal_embed_mode !== undefined) {
      await client.query(upsertSql, ['funnel_cal_embed_mode', settings.cal_embed_mode]);
    }
    if (settings.whatsapp_number !== undefined) {
      await client.query(upsertSql, ['funnel_whatsapp_number', settings.whatsapp_number]);
    }
    if (settings.prefilled_message !== undefined) {
      await client.query(upsertSql, ['funnel_prefilled_message', settings.prefilled_message]);
    }
    if (settings.unlock_at_percent !== undefined) {
      await client.query(upsertSql, [
        'funnel_unlock_at_percent',
        String(settings.unlock_at_percent),
      ]);
    }
  });
}
