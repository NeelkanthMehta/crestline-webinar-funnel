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
  webinar_start_utc TIMESTAMPTZ NOT NULL,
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
