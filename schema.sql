-- Rajiv's Forever Webinar Funnel & Campaign Performance Schema (PostgreSQL / NeonDB)
-- Includes Sponsor ID & Direct Downline Override Attribution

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
  last_meaningful_interaction_at TIMESTAMPTZ DEFAULT NULL,
  relationship_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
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

-- Secure Cal.id Option C1 Booking Correlation (Additive, Non-Destructive)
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

-- Downline Leader (DL) Telegram Bot Foundation (Phase 3 Stage 1)
CREATE TABLE IF NOT EXISTS dl_telegram_verification_tokens (
  id SERIAL PRIMARY KEY,
  downline_id INTEGER NOT NULL REFERENCES downlines(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  code_hint TEXT DEFAULT NULL,
  created_by TEXT NOT NULL DEFAULT 'admin',
  delivery_channel TEXT DEFAULT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ DEFAULT NULL,
  consumed_by_telegram_user_id BIGINT DEFAULT NULL,
  revoked_at TIMESTAMPTZ DEFAULT NULL,
  revoke_reason TEXT DEFAULT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dl_telegram_accounts (
  id SERIAL PRIMARY KEY,
  downline_id INTEGER NOT NULL REFERENCES downlines(id) ON DELETE CASCADE,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  telegram_chat_id BIGINT NOT NULL CHECK (telegram_chat_id > 0),
  telegram_username TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'unbound')),
  notifications_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  opted_out_at TIMESTAMPTZ DEFAULT NULL,
  opt_out_reason TEXT DEFAULT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verification_token_id INTEGER REFERENCES dl_telegram_verification_tokens(id) ON DELETE SET NULL,
  reactivated_at TIMESTAMPTZ DEFAULT NULL,
  unbound_at TIMESTAMPTZ DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_dl_telegram_accounts_private_chat
    CHECK (status = 'unbound' OR telegram_user_id = telegram_chat_id)
);

CREATE TABLE IF NOT EXISTS dl_telegram_audit_events (
  id SERIAL PRIMARY KEY,
  downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL,
  telegram_account_id INTEGER REFERENCES dl_telegram_accounts(id) ON DELETE SET NULL,
  verification_token_id INTEGER REFERENCES dl_telegram_verification_tokens(id) ON DELETE SET NULL,
  telegram_user_id BIGINT DEFAULT NULL,
  telegram_chat_id BIGINT DEFAULT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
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
    'admin_resumed'
  )),
  actor TEXT NOT NULL CHECK (actor IN ('dl', 'admin', 'system')),
  reason_code TEXT DEFAULT NULL,
  telegram_update_id TEXT DEFAULT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dl_telegram_verification_attempts (
  id SERIAL PRIMARY KEY,
  rate_key TEXT NOT NULL,
  telegram_user_id BIGINT DEFAULT NULL,
  telegram_chat_id BIGINT DEFAULT NULL,
  success BOOLEAN NOT NULL DEFAULT FALSE,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_dl_telegram_accounts_active_downline ON dl_telegram_accounts(downline_id) WHERE status <> 'unbound';
CREATE UNIQUE INDEX IF NOT EXISTS uq_dl_telegram_accounts_active_user ON dl_telegram_accounts(telegram_user_id) WHERE status <> 'unbound';
CREATE UNIQUE INDEX IF NOT EXISTS uq_dl_telegram_accounts_active_chat ON dl_telegram_accounts(telegram_chat_id) WHERE status <> 'unbound';
CREATE INDEX IF NOT EXISTS idx_dl_telegram_accounts_downline_status ON dl_telegram_accounts(downline_id, status);
CREATE INDEX IF NOT EXISTS idx_dl_telegram_tokens_active ON dl_telegram_verification_tokens(downline_id, expires_at) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dl_telegram_audit_downline_created ON dl_telegram_audit_events(downline_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dl_telegram_audit_event_created ON dl_telegram_audit_events(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dl_telegram_attempts_key_time ON dl_telegram_verification_attempts(rate_key, attempted_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_dl_telegram_accounts_private_chat'
      AND conrelid = 'dl_telegram_accounts'::regclass
  ) THEN
    ALTER TABLE dl_telegram_accounts
      ADD CONSTRAINT chk_dl_telegram_accounts_private_chat
      CHECK (status = 'unbound' OR telegram_user_id = telegram_chat_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_dl_telegram_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'dl_telegram_audit_events is append-only; DELETE is forbidden';
  END IF;

  IF OLD.id IS DISTINCT FROM NEW.id
     OR OLD.event_type IS DISTINCT FROM NEW.event_type
     OR OLD.actor IS DISTINCT FROM NEW.actor
     OR OLD.reason_code IS DISTINCT FROM NEW.reason_code
     OR OLD.telegram_user_id IS DISTINCT FROM NEW.telegram_user_id
     OR OLD.telegram_chat_id IS DISTINCT FROM NEW.telegram_chat_id
     OR OLD.telegram_update_id IS DISTINCT FROM NEW.telegram_update_id
     OR OLD.details IS DISTINCT FROM NEW.details
     OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'dl_telegram_audit_events is append-only; immutable columns cannot be modified';
  END IF;

  IF NEW.downline_id IS DISTINCT FROM OLD.downline_id THEN
    IF NEW.downline_id IS NOT NULL OR EXISTS (SELECT 1 FROM downlines WHERE id = OLD.downline_id) THEN
      RAISE EXCEPTION 'dl_telegram_audit_events is append-only; downline_id cannot be modified while parent exists';
    END IF;
  END IF;

  IF NEW.telegram_account_id IS DISTINCT FROM OLD.telegram_account_id THEN
    IF NEW.telegram_account_id IS NOT NULL OR EXISTS (SELECT 1 FROM dl_telegram_accounts WHERE id = OLD.telegram_account_id) THEN
      RAISE EXCEPTION 'dl_telegram_audit_events is append-only; telegram_account_id cannot be modified while parent exists';
    END IF;
  END IF;

  IF NEW.verification_token_id IS DISTINCT FROM OLD.verification_token_id THEN
    IF NEW.verification_token_id IS NOT NULL OR EXISTS (SELECT 1 FROM dl_telegram_verification_tokens WHERE id = OLD.verification_token_id) THEN
      RAISE EXCEPTION 'dl_telegram_audit_events is append-only; verification_token_id cannot be modified while parent exists';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_dl_telegram_audit_immutable ON dl_telegram_audit_events;
CREATE TRIGGER trg_dl_telegram_audit_immutable
  BEFORE UPDATE OR DELETE ON dl_telegram_audit_events
  FOR EACH ROW
  EXECUTE FUNCTION prevent_dl_telegram_audit_mutation();

-- Privacy Stage 3A Foundation (Additive, Non-Destructive, Mirrors server/privacyMigration.ts)
CREATE TABLE IF NOT EXISTS privacy_requests (
  id SERIAL PRIMARY KEY,
  request_ref TEXT NOT NULL UNIQUE,
  subject_lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  subject_ref_hash TEXT DEFAULT NULL,
  request_type TEXT NOT NULL CHECK (request_type IN (
    'erasure',
    'access',
    'correction',
    'retention_review',
    'withdrawal',
    'complaint'
  )),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
    'open',
    'identity_pending',
    'under_review',
    'hold_blocked',
    'approved',
    'rejected',
    'completed',
    'cancelled'
  )),
  source TEXT NOT NULL DEFAULT 'admin_manual',
  identity_verified BOOLEAN NOT NULL DEFAULT FALSE,
  identity_verified_at TIMESTAMPTZ DEFAULT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  due_at TIMESTAMPTZ DEFAULT NULL,
  resolved_at TIMESTAMPTZ DEFAULT NULL,
  created_by_ref TEXT NOT NULL DEFAULT 'system',
  notes_sanitized TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS privacy_holds (
  id SERIAL PRIMARY KEY,
  hold_ref TEXT NOT NULL UNIQUE,
  scope_type TEXT NOT NULL CHECK (scope_type IN (
    'lead',
    'webinar_registration',
    'whatsapp_job',
    'whatsapp_message_log',
    'webhook_event',
    'global'
  )),
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL,
  outbound_job_id INTEGER REFERENCES whatsapp_outbound_jobs(id) ON DELETE SET NULL,
  message_log_id INTEGER REFERENCES whatsapp_message_logs(id) ON DELETE SET NULL,
  webhook_event_id INTEGER REFERENCES webhook_events(id) ON DELETE SET NULL,
  privacy_request_id INTEGER REFERENCES privacy_requests(id) ON DELETE SET NULL,
  hold_type TEXT NOT NULL CHECK (hold_type IN (
    'legal_compliance',
    'dispute_complaint',
    'active_relationship',
    'reconciliation',
    'consent_evidence',
    'suppression_protection',
    'manual_review'
  )),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  reason_code TEXT NOT NULL,
  reason_summary TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ DEFAULT NULL,
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  placed_by_ref TEXT NOT NULL DEFAULT 'system',
  released_at TIMESTAMPTZ DEFAULT NULL,
  released_by_ref TEXT DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_privacy_holds_release_state
    CHECK (
      (status = 'active' AND released_at IS NULL)
      OR (status = 'released' AND released_at IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS privacy_external_followups (
  id SERIAL PRIMARY KEY,
  privacy_request_id INTEGER NOT NULL REFERENCES privacy_requests(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN (
    'wanotifier',
    'meta_whatsapp',
    'telegram',
    'webinar_gg',
    'cal_id',
    'render',
    'neondb',
    'other'
  )),
  status TEXT NOT NULL DEFAULT 'pending_local_erasure' CHECK (status IN (
    'pending_local_erasure',
    'local_erasure_completed',
    'external_deletion_requested',
    'external_deletion_confirmed',
    'external_deletion_unavailable_or_unverified'
  )),
  requested_at TIMESTAMPTZ DEFAULT NULL,
  confirmed_at TIMESTAMPTZ DEFAULT NULL,
  owner_ref TEXT DEFAULT NULL,
  notes_sanitized TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(privacy_request_id, provider)
);

CREATE TABLE IF NOT EXISTS privacy_audit_events (
  id SERIAL PRIMARY KEY,
  privacy_request_id INTEGER REFERENCES privacy_requests(id) ON DELETE SET NULL,
  privacy_hold_id INTEGER REFERENCES privacy_holds(id) ON DELETE SET NULL,
  subject_lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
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
    'relationship_status_changed'
  )),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'system')),
  actor_ref TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason_code TEXT DEFAULT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leads_last_meaningful_interaction ON leads(last_meaningful_interaction_at);
CREATE INDEX IF NOT EXISTS idx_leads_relationship_active ON leads(relationship_active) WHERE relationship_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_privacy_requests_status_requested ON privacy_requests(status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_subject_lead ON privacy_requests(subject_lead_id) WHERE subject_lead_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_privacy_holds_active_scope ON privacy_holds(scope_type, status) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_lead ON privacy_holds(lead_id) WHERE lead_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_webinar_reg ON privacy_holds(webinar_registration_id) WHERE webinar_registration_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_job ON privacy_holds(outbound_job_id) WHERE outbound_job_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_log ON privacy_holds(message_log_id) WHERE message_log_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_webhook ON privacy_holds(webhook_event_id) WHERE webhook_event_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_holds_global_active ON privacy_holds(status) WHERE scope_type = 'global' AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_privacy_external_followups_status ON privacy_external_followups(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_request_created ON privacy_audit_events(privacy_request_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_event_created ON privacy_audit_events(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_subject_lead ON privacy_audit_events(subject_lead_id, created_at DESC) WHERE subject_lead_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_privacy_holds_release_state'
      AND conrelid = 'privacy_holds'::regclass
  ) THEN
    ALTER TABLE privacy_holds
      ADD CONSTRAINT chk_privacy_holds_release_state
      CHECK (
        (status = 'active' AND released_at IS NULL)
        OR (status = 'released' AND released_at IS NOT NULL)
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_privacy_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy_audit_events is append-only; DELETE is forbidden';
  END IF;

  IF OLD.id IS DISTINCT FROM NEW.id
     OR OLD.event_type IS DISTINCT FROM NEW.event_type
     OR OLD.actor_type IS DISTINCT FROM NEW.actor_type
     OR OLD.actor_ref IS DISTINCT FROM NEW.actor_ref
     OR OLD.outcome IS DISTINCT FROM NEW.outcome
     OR OLD.reason_code IS DISTINCT FROM NEW.reason_code
     OR OLD.details IS DISTINCT FROM NEW.details
     OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'privacy_audit_events is append-only; immutable columns cannot be modified';
  END IF;

  IF NEW.subject_lead_id IS DISTINCT FROM OLD.subject_lead_id THEN
    IF NEW.subject_lead_id IS NOT NULL OR EXISTS (SELECT 1 FROM leads WHERE id = OLD.subject_lead_id) THEN
      RAISE EXCEPTION 'privacy_audit_events is append-only; subject_lead_id cannot be modified while parent exists';
    END IF;
  END IF;

  IF NEW.privacy_request_id IS DISTINCT FROM OLD.privacy_request_id THEN
    IF NEW.privacy_request_id IS NOT NULL OR EXISTS (SELECT 1 FROM privacy_requests WHERE id = OLD.privacy_request_id) THEN
      RAISE EXCEPTION 'privacy_audit_events is append-only; privacy_request_id cannot be modified while parent exists';
    END IF;
  END IF;

  IF NEW.privacy_hold_id IS DISTINCT FROM OLD.privacy_hold_id THEN
    IF NEW.privacy_hold_id IS NOT NULL OR EXISTS (SELECT 1 FROM privacy_holds WHERE id = OLD.privacy_hold_id) THEN
      RAISE EXCEPTION 'privacy_audit_events is append-only; privacy_hold_id cannot be modified while parent exists';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_privacy_audit_immutable ON privacy_audit_events;
CREATE TRIGGER trg_privacy_audit_immutable
  BEFORE UPDATE OR DELETE ON privacy_audit_events
  FOR EACH ROW
  EXECUTE FUNCTION prevent_privacy_audit_mutation();
