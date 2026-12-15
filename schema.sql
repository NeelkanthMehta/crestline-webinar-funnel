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
