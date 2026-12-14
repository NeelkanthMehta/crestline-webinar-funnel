import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

let poolInstance: Pool | null = null;

function buildPoolConfig(rawUrl: string) {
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

export async function closePool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}

/**
 * Idempotent PostgreSQL schema creation, safe column migrations, indexes, and initial seeding.
 * Mirrors schema.sql.
 */
export async function initDb(): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS downlines (
        id SERIAL PRIMARY KEY,
        slot_number INTEGER NOT NULL UNIQUE CHECK (slot_number >= 1),
        sponsor_code TEXT UNIQUE,
        member_id TEXT NOT NULL DEFAULT '',
        member_name TEXT NOT NULL DEFAULT '',
        whatsapp_phone TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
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
        webinar_slot TEXT DEFAULT NULL,
        webinar_id TEXT DEFAULT NULL,
        booked_at TEXT,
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
    `);

    // Safe idempotent column migrations for pre-existing tables
    await client.query(`
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS email TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS sponsor_id TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS referral_phone TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_downline_id INTEGER REFERENCES downlines(id);
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS assignment_source TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS downline_counted INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS webinar_slot TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS webinar_id TEXT DEFAULT NULL;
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
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_start_utc ON webinar_registrations(webinar_start_utc);
    `);

    // Remove legacy 1..10 CHECK constraints and attach a serial sequence on pre-existing downlines tables
    const checkConstraints = await client.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'downlines'::regclass AND contype = 'c'`
    );
    let hasPositiveSlotCheck = false;
    for (const c of checkConstraints.rows) {
      if (/\b10\b/i.test(c.def) || /\bbetween\b/i.test(c.def)) {
        const escapedName = c.conname.replace(/"/g, '""');
        await client.query(`ALTER TABLE downlines DROP CONSTRAINT IF EXISTS "${escapedName}"`);
      } else if (/slot_number\s*>=\s*1/i.test(c.def)) {
        hasPositiveSlotCheck = true;
      }
    }
    if (!hasPositiveSlotCheck) {
      await client.query(
        'ALTER TABLE downlines ADD CONSTRAINT downlines_slot_number_check CHECK (slot_number >= 1)'
      );
    }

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

    // Seed initial slots 1..10 when downlines table is empty
    const downlineCountRes = await client.query<{ cnt: string }>(
      'SELECT COUNT(*) AS cnt FROM downlines'
    );
    if (parseInt(downlineCountRes.rows[0]?.cnt || '0', 10) === 0) {
      const nowIso = new Date().toISOString();
      for (let slot = 1; slot <= 10; slot++) {
        const code = `DL${String(slot).padStart(2, '0')}`;
        await client.query(
          `INSERT INTO downlines (
            slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at
          ) VALUES ($1, $2, '', '', '', '', 1, 0, $3)`,
          [slot, code, nowIso]
        );
      }
      await client.query(
        "SELECT setval(pg_get_serial_sequence('downlines', 'id'), COALESCE((SELECT MAX(id) FROM downlines), 1), true)"
      );
    }

    await client.query(
      `INSERT INTO app_meta (key, value)
       VALUES ('assignment_mode', 'round_robin')
       ON CONFLICT (key) DO NOTHING`
    );
  });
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
  active: number;
  leads_assigned_count: number;
  updated_at: string;
}

export function isValidTwelveDigitId(raw: unknown): boolean {
  return typeof raw === 'string' && /^\d{12}$/.test(raw.trim());
}

export function isValidSponsorCode(raw: unknown): boolean {
  return typeof raw === 'string' && /^[A-Z0-9_-]{2,20}$/i.test(raw.trim());
}

/**
 * Normalizes sponsor/ref ID from ?sponsor= or ?ref=:
 * - Accepts 12-digit numeric IDs (e.g. 910000847301)
 * - Accepts sponsor codes (e.g. DL01, DL02, ...)
 * - Falls back to 'DIRECT' if missing or invalid
 */
export function normalizeRefId(raw: unknown): string {
  if (typeof raw !== 'string') return 'DIRECT';
  const cleaned = raw.trim().toUpperCase();
  if (/^\d{12}$/.test(cleaned)) return cleaned;
  if (/^DL\d{2}$/.test(cleaned) || /^[A-Z]{2,6}\d{1,6}$/.test(cleaned)) return cleaned;
  return 'DIRECT';
}

export function normalizePhoneDigits(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '');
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

type QueryRunner = Pick<PoolClient, 'query'>;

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
 * Matches a sponsor in `downlines` by:
 * 1. `sponsor_code` (e.g., 'DL01', 'DL02', ...)
 * 2. 12-digit `member_id` (e.g., '910000847301')
 * 3. `whatsapp_phone` matching `referral_phone` (normalized digits or trailing 10 digits)
 */
export async function findMatchingSponsorDownline(
  sponsorId: string | null,
  referralPhone: string | null
): Promise<DownlineRecord | null> {
  if (sponsorId && sponsorId !== 'DIRECT') {
    const cleanCode = sponsorId.trim().toUpperCase();
    const res = await query<DownlineRecord>(
      `SELECT * FROM downlines
       WHERE upper(sponsor_code) = $1 OR (member_id <> '' AND member_id = $2)
       LIMIT 1`,
      [cleanCode, cleanCode]
    );
    if (res.rows[0]) return res.rows[0];
  }

  const refDigits = normalizePhoneDigits(referralPhone);
  if (refDigits.length >= 7) {
    const lastTen = refDigits.slice(-10);
    const res = await query<DownlineRecord>(
      "SELECT * FROM downlines WHERE whatsapp_phone <> ''"
    );
    const matched = res.rows.find((d) => {
      const dDigits = normalizePhoneDigits(d.whatsapp_phone);
      return dDigits.length >= 7 && (dDigits === refDigits || dDigits.slice(-10) === lastTen);
    });
    if (matched) return matched;
  }

  return null;
}

/**
 * Priority 2 Fallback Routing on Cal.com Booking:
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
    'SELECT * FROM downlines WHERE active = 1 ORDER BY slot_number ASC'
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
}

/**
 * Resolves Priority 1 (Sponsor Lock) or Priority 2 (Campaign Fallback) downline routing
 * and increments `downlines.leads_assigned_count` once per lead.
 */
export async function resolveLeadBookingRouting(
  client: PoolClient,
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
      'SELECT * FROM downlines WHERE id = $1 AND active = 1',
      [finalDownlineId]
    );

    if (sponsorRes.rows[0]) {
      routingPriority = 'priority_1_sponsor_lock';
      finalSlotNumber = sponsorRes.rows[0].slot_number;
      finalSource = 'sponsor_lock';
    } else {
      // Sponsor is inactive — fall back cleanly to Priority 2
      finalDownlineId = null;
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

/**
 * Validates outbound webhook URLs to prevent SSRF to loopback / private IP ranges.
 */
export function isSafeExternalWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith('.internal') ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Posts a JSON payload to `MAKE_WEBHOOK_URL` when configured and SSRF-safe.
 * Returns true if delivered with HTTP 2xx, false otherwise.
 */
export async function postToMakeWebhook(payload: Record<string, unknown>): Promise<boolean> {
  const webhookUrl = (process.env.MAKE_WEBHOOK_URL || '').trim();
  if (!webhookUrl || !isSafeExternalWebhookUrl(webhookUrl)) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[Make Webhook] HTTP ${res.status} response from Make.com webhook.`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[Make Webhook] Forward skipped/failed gracefully:', (err as Error).message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// --- Editable Non-Secret Funnel & Cal.com Settings (persisted in app_meta) ---

export interface SavedFunnelSettings {
  video_url?: string;
  cal_com_url?: string;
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
  'funnel_cal_com_url',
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

export async function getSavedFunnelSettings(): Promise<SavedFunnelSettings> {
  const res = await query<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key = ANY($1::text[])',
    [[...SETTINGS_KEYS]]
  );

  const map = new Map(res.rows.map((r) => [r.key, r.value]));
  const embedMode = map.get('funnel_cal_embed_mode');
  const unlockRaw = map.get('funnel_unlock_at_percent');
  const unlockNum = unlockRaw ? parseInt(unlockRaw, 10) : undefined;

  return {
    video_url: map.get('funnel_video_url') || undefined,
    cal_com_url: map.get('funnel_cal_com_url') || undefined,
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
    if (settings.cal_com_url !== undefined) {
      await client.query(upsertSql, ['funnel_cal_com_url', settings.cal_com_url]);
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
