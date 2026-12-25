/**
 * Pure declarative schema expectations for P0-D.1 read-only database inspection.
 *
 * ZERO imports intentionally: importing this module can never touch `dotenv`,
 * `process.env`, `server/db.ts`, or open any database/network connection.
 *
 * Derived directly from:
 * - `schema.sql`
 * - `server/db.ts`
 * - `server/telegramMigration.ts`
 * - `server/privacyMigration.ts`
 * - `server/privacySchemaCheck.ts`
 */

export interface ExpectedColumnSpec {
  name: string;
  /** PostgreSQL `information_schema.columns.data_type` or `pg_catalog.format_type` accepted forms */
  dataTypes: readonly string[];
  isNullable: 'YES' | 'NO';
  /** Expected normalized default (substring/canonical), or null when no default expected */
  hasDefault?: boolean;
}

export interface ExpectedForeignKeySpec {
  id: string;
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  /** PostgreSQL `pg_constraint.confdeltype`: 'a'=NO ACTION, 'r'=RESTRICT, 'c'=CASCADE, 'n'=SET NULL */
  deleteAction: 'a' | 'r' | 'c' | 'n';
  updateAction: 'a' | 'r' | 'c' | 'n';
}

export interface ExpectedUniqueSpec {
  id: string;
  table: string;
  columns: readonly string[];
}

export interface ExpectedCheckSpec {
  id: string;
  table: string;
  /** Exact name when explicitly named in schema.sql / migrations */
  name?: string;
  /** Exact column name substring check if unnamed */
  columnHint?: string;
  /** Expected exact canonical enum values when applicable */
  canonicalEnum?: { column: string; values: readonly string[] };
  /** Exact canonical SQL expression when applicable */
  canonicalExpr?: string;
}

export interface ExpectedIndexSpec {
  name: string;
  table: string;
  isUnique: boolean;
  isPartial: boolean;
}

export interface ExpectedTriggerSpec {
  name: string;
  table: string;
  functionName: string;
  /** ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16) = 27 */
  tgtype: number;
}

export interface ExpectedSequenceSpec {
  table: string;
  column: string;
}

export interface ExpectedTableSpec {
  name: string;
  group: 'core' | 'webinar' | 'whatsapp' | 'webhook' | 'telegram' | 'privacy';
  primaryKeyColumns: readonly string[];
  requiredColumns: readonly ExpectedColumnSpec[];
}

export const EXPECTED_APPLICATION_TABLES: readonly ExpectedTableSpec[] = [
  {
    name: 'downlines',
    group: 'core',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'slot_number', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'sponsor_code', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'member_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'member_name', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'whatsapp_phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'city', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'is_active', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'leads_assigned_count', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'whatsapp_opt_in', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'whatsapp_opt_in_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'whatsapp_consent_source', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_consent_version', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_opt_out', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'whatsapp_opt_out_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'updated_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'funnel_sessions',
    group: 'core',
    primaryKeyColumns: ['session_id'],
    requiredColumns: [
      { name: 'session_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_source', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_campaign', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_content', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'ref_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'browser_env', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'browser_group', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'user_agent', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'leads',
    group: 'core',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'session_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'name', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'age', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'age_bracket', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'sex', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'location', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'city_tier', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'email', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'ref_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'sponsor_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'referral_phone', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'assigned_downline_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'downline_slot', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'assignment_source', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'downline_counted', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'booking_status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'cal_booking_uid', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'appointment_start_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'appointment_join_url', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'webinar_slot', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'webinar_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'booked_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'dropoff_nudge_sent', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'reminder_24h_sent', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'reminder_1h_sent', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'whatsapp_opt_in', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'whatsapp_opt_in_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_consent_source', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_consent_version', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_consent_text', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_opt_out', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'whatsapp_opt_out_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'whatsapp_suppressed', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'booking_cancelled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'booking_event_name', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'nudge_anchor_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'nudge_stage_sent', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'nudge_cancelled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'last_morning_reminder_date', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'attended_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'closed_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'last_meaningful_interaction_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'relationship_active', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'telemetry_events',
    group: 'core',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'session_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'event_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'video_duration_sec', dataTypes: ['double precision'], isNullable: 'YES' },
      { name: 'time_to_unlock_sec', dataTypes: ['double precision'], isNullable: 'YES' },
      { name: 'is_scrubber', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'ad_spend_logs',
    group: 'core',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'spend_date', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_source', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_campaign', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'utm_content', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'amount_inr', dataTypes: ['double precision'], isNullable: 'NO' },
      { name: 'notes', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'admin_auth',
    group: 'core',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'password_hash', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'salt', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'app_meta',
    group: 'core',
    primaryKeyColumns: ['key'],
    requiredColumns: [
      { name: 'key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'value', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'webinar_registrations',
    group: 'webinar',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'session_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'webinar_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'webinar_title', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'webinar_start_utc', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'webinar_url', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'email', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'full_name', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reminder_24h_sent', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'reminder_1h_sent', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'attended', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'watch_duration_seconds', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'cancelled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'last_morning_reminder_date', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
    ],
  },
  {
    name: 'whatsapp_referrals',
    group: 'whatsapp',
    primaryKeyColumns: ['phone_key'],
    requiredColumns: [
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'raw_phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'ref_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['text'], isNullable: 'NO' },
    ],
  },
  {
    name: 'whatsapp_opt_outs',
    group: 'whatsapp',
    primaryKeyColumns: ['phone_key'],
    requiredColumns: [
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'raw_phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'source', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reason', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'opted_out_at', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'resubscribed_at', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'is_opted_out', dataTypes: ['boolean'], isNullable: 'NO' },
    ],
  },
  {
    name: 'whatsapp_consents',
    group: 'whatsapp',
    primaryKeyColumns: ['phone_key'],
    requiredColumns: [
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'raw_phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'opt_in_status', dataTypes: ['boolean'], isNullable: 'YES' },
      { name: 'consent_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'consent_source', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'consent_version', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'consent_text', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'opt_out_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'suppressed', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'suppression_reason', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'suppressed_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'whatsapp_webhook_dedup',
    group: 'whatsapp',
    primaryKeyColumns: ['dedup_key'],
    requiredColumns: [
      { name: 'dedup_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'provider', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'ref_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'expires_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'whatsapp_outbound_jobs',
    group: 'whatsapp',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'job_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'channel', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'recipient_role', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'workflow', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'webinar_registration_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'downline_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'destination_phone', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'destination_ref', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'recipient_name', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'payload', dataTypes: ['jsonb'], isNullable: 'NO' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'provider', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'provider_message_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'attempts', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'max_attempts', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'scheduled_for', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'expires_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'next_attempt_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'locked_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'last_http_status', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'last_error_code', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'last_error_message', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'accepted_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'reconciled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'cancelled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'cancel_reason', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'whatsapp_message_logs',
    group: 'whatsapp',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'job_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'job_key', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'channel', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'recipient_role', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'workflow', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'provider', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'destination_ref', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'webinar_registration_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'downline_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'sent_ist_date', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'accepted', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'delivery_confirmed', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'retryable', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'http_status', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'provider_message_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'error_code', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'error_message', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'attempts', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'reconciled_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'webhook_events',
    group: 'webhook',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'provider', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'delivery_id', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'event_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'phone_key', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'ref_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'recovery_payload', dataTypes: ['jsonb'], isNullable: 'YES' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'error_details', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'attempts', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'received_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'processed_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
    ],
  },
  {
    name: 'dl_telegram_verification_tokens',
    group: 'telegram',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'downline_id', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'token_hash', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'code_hint', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_by', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'delivery_channel', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'expires_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'used_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'consumed_by_telegram_user_id', dataTypes: ['bigint'], isNullable: 'YES' },
      { name: 'revoked_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'revoke_reason', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'metadata', dataTypes: ['jsonb'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'dl_telegram_accounts',
    group: 'telegram',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'downline_id', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'telegram_user_id', dataTypes: ['bigint'], isNullable: 'NO' },
      { name: 'telegram_chat_id', dataTypes: ['bigint'], isNullable: 'NO' },
      { name: 'telegram_username', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'notifications_enabled', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'opted_out', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'opted_out_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'opt_out_reason', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'verified_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'verification_token_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'reactivated_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'unbound_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'dl_telegram_audit_events',
    group: 'telegram',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'downline_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'telegram_account_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'verification_token_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'telegram_user_id', dataTypes: ['bigint'], isNullable: 'YES' },
      { name: 'telegram_chat_id', dataTypes: ['bigint'], isNullable: 'YES' },
      { name: 'event_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'actor', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reason_code', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'telegram_update_id', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'details', dataTypes: ['jsonb'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'dl_telegram_verification_attempts',
    group: 'telegram',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'rate_key', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'telegram_user_id', dataTypes: ['bigint'], isNullable: 'YES' },
      { name: 'telegram_chat_id', dataTypes: ['bigint'], isNullable: 'YES' },
      { name: 'success', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'attempted_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'privacy_requests',
    group: 'privacy',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'request_ref', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'subject_lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'subject_ref_hash', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'request_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'source', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'identity_verified', dataTypes: ['boolean'], isNullable: 'NO' },
      { name: 'identity_verified_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'requested_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'due_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'resolved_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'created_by_ref', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'notes_sanitized', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'metadata', dataTypes: ['jsonb'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'privacy_holds',
    group: 'privacy',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'hold_ref', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'scope_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'webinar_registration_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'outbound_job_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'message_log_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'webhook_event_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'privacy_request_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'hold_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reason_code', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reason_summary', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'expires_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'placed_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'placed_by_ref', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'released_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'released_by_ref', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'privacy_external_followups',
    group: 'privacy',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'privacy_request_id', dataTypes: ['integer'], isNullable: 'NO' },
      { name: 'provider', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'status', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'requested_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'confirmed_at', dataTypes: ['timestamp with time zone'], isNullable: 'YES' },
      { name: 'owner_ref', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'notes_sanitized', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
      { name: 'updated_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
  {
    name: 'privacy_audit_events',
    group: 'privacy',
    primaryKeyColumns: ['id'],
    requiredColumns: [
      { name: 'id', dataTypes: ['integer'], isNullable: 'NO', hasDefault: true },
      { name: 'privacy_request_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'privacy_hold_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'subject_lead_id', dataTypes: ['integer'], isNullable: 'YES' },
      { name: 'event_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'actor_type', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'actor_ref', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'outcome', dataTypes: ['text'], isNullable: 'NO' },
      { name: 'reason_code', dataTypes: ['text'], isNullable: 'YES' },
      { name: 'details', dataTypes: ['jsonb'], isNullable: 'NO' },
      { name: 'created_at', dataTypes: ['timestamp with time zone'], isNullable: 'NO' },
    ],
  },
] as const;

export const EXPECTED_APPLICATION_TABLE_NAMES: readonly string[] = EXPECTED_APPLICATION_TABLES.map(
  (t) => t.name
);

export const EXPECTED_FOREIGN_KEYS: readonly ExpectedForeignKeySpec[] = [
  { id: 'leads.assigned_downline_id->downlines.id', table: 'leads', column: 'assigned_downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'a', updateAction: 'a' },
  { id: 'telemetry_events.lead_id->leads.id', table: 'telemetry_events', column: 'lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'webinar_registrations.lead_id->leads.id', table: 'webinar_registrations', column: 'lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_outbound_jobs.lead_id->leads.id', table: 'whatsapp_outbound_jobs', column: 'lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_outbound_jobs.webinar_registration_id->webinar_registrations.id', table: 'whatsapp_outbound_jobs', column: 'webinar_registration_id', refTable: 'webinar_registrations', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_outbound_jobs.downline_id->downlines.id', table: 'whatsapp_outbound_jobs', column: 'downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_message_logs.job_id->whatsapp_outbound_jobs.id', table: 'whatsapp_message_logs', column: 'job_id', refTable: 'whatsapp_outbound_jobs', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_message_logs.lead_id->leads.id', table: 'whatsapp_message_logs', column: 'lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_message_logs.webinar_registration_id->webinar_registrations.id', table: 'whatsapp_message_logs', column: 'webinar_registration_id', refTable: 'webinar_registrations', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'whatsapp_message_logs.downline_id->downlines.id', table: 'whatsapp_message_logs', column: 'downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'dl_telegram_verification_tokens.downline_id->downlines.id', table: 'dl_telegram_verification_tokens', column: 'downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'c', updateAction: 'a' },
  { id: 'dl_telegram_accounts.downline_id->downlines.id', table: 'dl_telegram_accounts', column: 'downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'c', updateAction: 'a' },
  { id: 'dl_telegram_accounts.verification_token_id->dl_telegram_verification_tokens.id', table: 'dl_telegram_accounts', column: 'verification_token_id', refTable: 'dl_telegram_verification_tokens', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'dl_telegram_audit_events.downline_id->downlines.id', table: 'dl_telegram_audit_events', column: 'downline_id', refTable: 'downlines', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'dl_telegram_audit_events.telegram_account_id->dl_telegram_accounts.id', table: 'dl_telegram_audit_events', column: 'telegram_account_id', refTable: 'dl_telegram_accounts', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'dl_telegram_audit_events.verification_token_id->dl_telegram_verification_tokens.id', table: 'dl_telegram_audit_events', column: 'verification_token_id', refTable: 'dl_telegram_verification_tokens', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_requests.subject_lead_id->leads.id', table: 'privacy_requests', column: 'subject_lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.lead_id->leads.id', table: 'privacy_holds', column: 'lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.webinar_registration_id->webinar_registrations.id', table: 'privacy_holds', column: 'webinar_registration_id', refTable: 'webinar_registrations', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.outbound_job_id->whatsapp_outbound_jobs.id', table: 'privacy_holds', column: 'outbound_job_id', refTable: 'whatsapp_outbound_jobs', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.message_log_id->whatsapp_message_logs.id', table: 'privacy_holds', column: 'message_log_id', refTable: 'whatsapp_message_logs', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.webhook_event_id->webhook_events.id', table: 'privacy_holds', column: 'webhook_event_id', refTable: 'webhook_events', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_holds.privacy_request_id->privacy_requests.id', table: 'privacy_holds', column: 'privacy_request_id', refTable: 'privacy_requests', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_external_followups.privacy_request_id->privacy_requests.id', table: 'privacy_external_followups', column: 'privacy_request_id', refTable: 'privacy_requests', refColumn: 'id', deleteAction: 'r', updateAction: 'a' },
  { id: 'privacy_audit_events.privacy_request_id->privacy_requests.id', table: 'privacy_audit_events', column: 'privacy_request_id', refTable: 'privacy_requests', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_audit_events.privacy_hold_id->privacy_holds.id', table: 'privacy_audit_events', column: 'privacy_hold_id', refTable: 'privacy_holds', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
  { id: 'privacy_audit_events.subject_lead_id->leads.id', table: 'privacy_audit_events', column: 'subject_lead_id', refTable: 'leads', refColumn: 'id', deleteAction: 'n', updateAction: 'a' },
] as const;

export const EXPECTED_UNIQUE_CONSTRAINTS: readonly ExpectedUniqueSpec[] = [
  { id: 'downlines(slot_number)', table: 'downlines', columns: ['slot_number'] },
  { id: 'downlines(sponsor_code)', table: 'downlines', columns: ['sponsor_code'] },
  { id: 'telemetry_events(session_id,event_type)', table: 'telemetry_events', columns: ['session_id', 'event_type'] },
  { id: 'webinar_registrations(webinar_id,email)', table: 'webinar_registrations', columns: ['webinar_id', 'email'] },
  { id: 'whatsapp_outbound_jobs(job_key)', table: 'whatsapp_outbound_jobs', columns: ['job_key'] },
  { id: 'webhook_events(provider,delivery_id)', table: 'webhook_events', columns: ['provider', 'delivery_id'] },
  { id: 'dl_telegram_verification_tokens(token_hash)', table: 'dl_telegram_verification_tokens', columns: ['token_hash'] },
  { id: 'privacy_requests(request_ref)', table: 'privacy_requests', columns: ['request_ref'] },
  { id: 'privacy_holds(hold_ref)', table: 'privacy_holds', columns: ['hold_ref'] },
  { id: 'privacy_external_followups(privacy_request_id,provider)', table: 'privacy_external_followups', columns: ['privacy_request_id', 'provider'] },
] as const;

export const EXPECTED_CHECK_CONSTRAINTS: readonly ExpectedCheckSpec[] = [
  { id: 'ad_spend_logs.amount_inr', table: 'ad_spend_logs', columnHint: 'amount_inr' },
  { id: 'admin_auth.id', table: 'admin_auth', columnHint: 'id' },
  { id: 'dl_telegram_verification_tokens.token_hash', table: 'dl_telegram_verification_tokens', columnHint: 'token_hash' },
  { id: 'dl_telegram_accounts.telegram_user_id', table: 'dl_telegram_accounts', columnHint: 'telegram_user_id' },
  { id: 'dl_telegram_accounts.telegram_chat_id', table: 'dl_telegram_accounts', columnHint: 'telegram_chat_id' },
  {
    id: 'dl_telegram_accounts.status',
    table: 'dl_telegram_accounts',
    canonicalEnum: { column: 'status', values: ['active', 'blocked', 'unbound'] },
  },
  {
    id: 'dl_telegram_accounts.chk_dl_telegram_accounts_private_chat',
    table: 'dl_telegram_accounts',
    name: 'chk_dl_telegram_accounts_private_chat',
    canonicalExpr: "CHECK (((status = 'unbound'::text) OR (telegram_user_id = telegram_chat_id)))",
  },
  {
    id: 'dl_telegram_audit_events.event_type',
    table: 'dl_telegram_audit_events',
    canonicalEnum: {
      column: 'event_type',
      values: [
        'token_issued',
        'token_revoked',
        'verification_succeeded',
        'verification_failed',
        'account_bound',
        'account_unlinked',
        'account_reactivated',
        'bot_blocked',
        'opt_out_stop',
        'admin_paused',
        'admin_resumed',
      ],
    },
  },
  {
    id: 'dl_telegram_audit_events.actor',
    table: 'dl_telegram_audit_events',
    canonicalEnum: { column: 'actor', values: ['dl', 'admin', 'system'] },
  },
  {
    id: 'privacy_requests.request_type',
    table: 'privacy_requests',
    canonicalEnum: {
      column: 'request_type',
      values: ['erasure', 'access', 'correction', 'retention_review', 'withdrawal', 'complaint'],
    },
  },
  {
    id: 'privacy_requests.status',
    table: 'privacy_requests',
    canonicalEnum: {
      column: 'status',
      values: [
        'open',
        'identity_pending',
        'under_review',
        'hold_blocked',
        'approved',
        'rejected',
        'completed',
        'cancelled',
      ],
    },
  },
  {
    id: 'privacy_holds.scope_type',
    table: 'privacy_holds',
    canonicalEnum: {
      column: 'scope_type',
      values: [
        'lead',
        'webinar_registration',
        'whatsapp_job',
        'whatsapp_message_log',
        'webhook_event',
        'global',
      ],
    },
  },
  {
    id: 'privacy_holds.hold_type',
    table: 'privacy_holds',
    canonicalEnum: {
      column: 'hold_type',
      values: [
        'legal_compliance',
        'dispute_complaint',
        'active_relationship',
        'reconciliation',
        'consent_evidence',
        'suppression_protection',
        'manual_review',
      ],
    },
  },
  {
    id: 'privacy_holds.status',
    table: 'privacy_holds',
    canonicalEnum: { column: 'status', values: ['active', 'released'] },
  },
  {
    id: 'privacy_holds.chk_privacy_holds_release_state',
    table: 'privacy_holds',
    name: 'chk_privacy_holds_release_state',
    canonicalExpr:
      "CHECK ((((status = 'active'::text) AND (released_at IS NULL)) OR ((status = 'released'::text) AND (released_at IS NOT NULL))))",
  },
  {
    id: 'privacy_external_followups.provider',
    table: 'privacy_external_followups',
    canonicalEnum: {
      column: 'provider',
      values: ['wanotifier', 'meta_whatsapp', 'telegram', 'webinar_gg', 'cal_id', 'render', 'neondb', 'other'],
    },
  },
  {
    id: 'privacy_external_followups.status',
    table: 'privacy_external_followups',
    canonicalEnum: {
      column: 'status',
      values: [
        'pending_local_erasure',
        'local_erasure_completed',
        'external_deletion_requested',
        'external_deletion_confirmed',
        'external_deletion_unavailable_or_unverified',
      ],
    },
  },
  {
    id: 'privacy_audit_events.event_type',
    table: 'privacy_audit_events',
    canonicalEnum: {
      column: 'event_type',
      values: [
        'request_created',
        'request_updated',
        'hold_placed',
        'hold_released',
        'eligibility_assessed',
        'erasure_previewed',
        'erasure_completed',
        'erasure_blocked',
        'external_followup_updated',
        'manual_review_flagged',
        'relationship_status_changed',
      ],
    },
  },
  {
    id: 'privacy_audit_events.actor_type',
    table: 'privacy_audit_events',
    canonicalEnum: { column: 'actor_type', values: ['admin', 'system'] },
  },
] as const;

export const EXPECTED_INDEXES: readonly ExpectedIndexSpec[] = [
  { name: 'idx_downlines_sponsor_code', table: 'downlines', isUnique: false, isPartial: false },
  { name: 'idx_downlines_member_id', table: 'downlines', isUnique: false, isPartial: false },
  { name: 'idx_downlines_phone', table: 'downlines', isUnique: false, isPartial: false },
  { name: 'idx_telemetry_session', table: 'telemetry_events', isUnique: false, isPartial: false },
  { name: 'idx_telemetry_type', table: 'telemetry_events', isUnique: false, isPartial: false },
  { name: 'idx_telemetry_created', table: 'telemetry_events', isUnique: false, isPartial: false },
  { name: 'idx_leads_utm', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_leads_assigned_downline', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_leads_sponsor_id', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_leads_created', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_leads_phone', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_spend_date', table: 'ad_spend_logs', isUnique: false, isPartial: false },
  { name: 'idx_spend_utm', table: 'ad_spend_logs', isUnique: false, isPartial: false },
  { name: 'idx_webinar_registrations_lead_id', table: 'webinar_registrations', isUnique: false, isPartial: false },
  { name: 'idx_webinar_registrations_webinar_id', table: 'webinar_registrations', isUnique: false, isPartial: false },
  { name: 'idx_webinar_registrations_pending_schedule', table: 'webinar_registrations', isUnique: false, isPartial: true },
  { name: 'idx_webinar_registrations_start_utc', table: 'webinar_registrations', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_referrals_updated', table: 'whatsapp_referrals', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_opt_outs_active', table: 'whatsapp_opt_outs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_consents_status', table: 'whatsapp_consents', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_webhook_dedup_expires', table: 'whatsapp_webhook_dedup', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_message_logs_phone', table: 'whatsapp_message_logs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_message_logs_lead', table: 'whatsapp_message_logs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_message_logs_status', table: 'whatsapp_message_logs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_message_logs_job_id', table: 'whatsapp_message_logs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_status_due', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_channel_status_due', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_lead', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_webinar', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_lead_workflow_status', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_downline', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_outbound_jobs_phone_workflow_status', table: 'whatsapp_outbound_jobs', isUnique: false, isPartial: false },
  { name: 'idx_whatsapp_message_logs_phone_workflow_ist_date', table: 'whatsapp_message_logs', isUnique: false, isPartial: false },
  { name: 'idx_leads_nudge_eligible', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_webinar_registrations_status_start', table: 'webinar_registrations', isUnique: false, isPartial: false },
  { name: 'idx_webhook_events_status_received', table: 'webhook_events', isUnique: false, isPartial: false },
  { name: 'uq_dl_telegram_accounts_active_downline', table: 'dl_telegram_accounts', isUnique: true, isPartial: true },
  { name: 'uq_dl_telegram_accounts_active_user', table: 'dl_telegram_accounts', isUnique: true, isPartial: true },
  { name: 'uq_dl_telegram_accounts_active_chat', table: 'dl_telegram_accounts', isUnique: true, isPartial: true },
  { name: 'idx_dl_telegram_accounts_downline_status', table: 'dl_telegram_accounts', isUnique: false, isPartial: false },
  { name: 'idx_dl_telegram_tokens_active', table: 'dl_telegram_verification_tokens', isUnique: false, isPartial: true },
  { name: 'idx_dl_telegram_audit_downline_created', table: 'dl_telegram_audit_events', isUnique: false, isPartial: false },
  { name: 'idx_dl_telegram_audit_event_created', table: 'dl_telegram_audit_events', isUnique: false, isPartial: false },
  { name: 'idx_dl_telegram_attempts_key_time', table: 'dl_telegram_verification_attempts', isUnique: false, isPartial: false },
  { name: 'idx_leads_last_meaningful_interaction', table: 'leads', isUnique: false, isPartial: false },
  { name: 'idx_leads_relationship_active', table: 'leads', isUnique: false, isPartial: true },
  { name: 'idx_privacy_requests_status_requested', table: 'privacy_requests', isUnique: false, isPartial: false },
  { name: 'idx_privacy_requests_subject_lead', table: 'privacy_requests', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_active_scope', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_lead', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_webinar_reg', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_job', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_log', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_webhook', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_holds_global_active', table: 'privacy_holds', isUnique: false, isPartial: true },
  { name: 'idx_privacy_external_followups_status', table: 'privacy_external_followups', isUnique: false, isPartial: false },
  { name: 'idx_privacy_audit_request_created', table: 'privacy_audit_events', isUnique: false, isPartial: false },
  { name: 'idx_privacy_audit_event_created', table: 'privacy_audit_events', isUnique: false, isPartial: false },
  { name: 'idx_privacy_audit_subject_lead', table: 'privacy_audit_events', isUnique: false, isPartial: true },
] as const;

export const EXPECTED_TRIGGERS: readonly ExpectedTriggerSpec[] = [
  {
    name: 'trg_dl_telegram_audit_immutable',
    table: 'dl_telegram_audit_events',
    functionName: 'prevent_dl_telegram_audit_mutation',
    tgtype: 27, // ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16)
  },
  {
    name: 'trg_privacy_audit_immutable',
    table: 'privacy_audit_events',
    functionName: 'prevent_privacy_audit_mutation',
    tgtype: 27,
  },
] as const;

export const EXPECTED_SERIAL_SEQUENCES: readonly ExpectedSequenceSpec[] = [
  { table: 'downlines', column: 'id' },
  { table: 'leads', column: 'id' },
  { table: 'telemetry_events', column: 'id' },
  { table: 'ad_spend_logs', column: 'id' },
  { table: 'webinar_registrations', column: 'id' },
  { table: 'whatsapp_outbound_jobs', column: 'id' },
  { table: 'whatsapp_message_logs', column: 'id' },
  { table: 'webhook_events', column: 'id' },
  { table: 'dl_telegram_verification_tokens', column: 'id' },
  { table: 'dl_telegram_accounts', column: 'id' },
  { table: 'dl_telegram_audit_events', column: 'id' },
  { table: 'dl_telegram_verification_attempts', column: 'id' },
  { table: 'privacy_requests', column: 'id' },
  { table: 'privacy_holds', column: 'id' },
  { table: 'privacy_external_followups', column: 'id' },
  { table: 'privacy_audit_events', column: 'id' },
] as const;
