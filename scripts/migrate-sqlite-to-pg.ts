import 'dotenv/config';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { closePool, initDb, withTransaction } from '../server/db.ts';

async function main() {
  const sqlitePath = path.resolve(process.cwd(), 'data', 'funnel.db');
  if (!fs.existsSync(sqlitePath)) {
    console.log(`No local SQLite file found at ${sqlitePath}. Initializing NeonDB schema only...`);
    await initDb();
    console.log('NeonDB schema initialized.');
    return;
  }

  console.log(`Initializing NeonDB schema before migrating from ${sqlitePath}...`);
  await initDb();

  const sqlite = new Database(sqlitePath, { readonly: true });

  const downlines = sqlite.prepare('SELECT * FROM downlines ORDER BY id ASC').all() as Array<
    Record<string, unknown>
  >;
  const sessions = sqlite.prepare('SELECT * FROM funnel_sessions').all() as Array<
    Record<string, unknown>
  >;
  const leads = sqlite.prepare('SELECT * FROM leads ORDER BY id ASC').all() as Array<
    Record<string, unknown>
  >;
  const telemetry = sqlite
    .prepare('SELECT * FROM telemetry_events ORDER BY id ASC')
    .all() as Array<Record<string, unknown>>;
  const spendLogs = sqlite
    .prepare('SELECT * FROM ad_spend_logs ORDER BY id ASC')
    .all() as Array<Record<string, unknown>>;
  const adminAuth = sqlite.prepare('SELECT * FROM admin_auth').all() as Array<
    Record<string, unknown>
  >;
  const appMeta = sqlite.prepare('SELECT * FROM app_meta').all() as Array<
    Record<string, unknown>
  >;

  await withTransaction(async (client) => {
    for (const d of downlines) {
      await client.query(
        `INSERT INTO downlines (
          id, slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, active, leads_assigned_count, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (id) DO UPDATE SET
          sponsor_code = EXCLUDED.sponsor_code,
          member_id = EXCLUDED.member_id,
          member_name = EXCLUDED.member_name,
          whatsapp_phone = EXCLUDED.whatsapp_phone,
          city = EXCLUDED.city,
          active = EXCLUDED.active,
          leads_assigned_count = EXCLUDED.leads_assigned_count,
          updated_at = EXCLUDED.updated_at`,
        [
          d.id,
          d.slot_number,
          d.sponsor_code,
          d.member_id ?? '',
          d.member_name ?? '',
          d.whatsapp_phone ?? '',
          d.city ?? '',
          d.active ?? 1,
          d.leads_assigned_count ?? 0,
          d.updated_at ?? new Date().toISOString(),
        ]
      );
    }

    for (const s of sessions) {
      await client.query(
        `INSERT INTO funnel_sessions (
          session_id, utm_source, utm_campaign, utm_content, ref_id, browser_env, browser_group, user_agent, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (session_id) DO NOTHING`,
        [
          s.session_id,
          s.utm_source ?? 'direct',
          s.utm_campaign ?? 'unassigned',
          s.utm_content ?? 'default',
          s.ref_id ?? 'DIRECT',
          s.browser_env ?? 'Other Browser',
          s.browser_group ?? 'standard',
          s.user_agent ?? '',
          s.created_at,
        ]
      );
    }

    for (const l of leads) {
      await client.query(
        `INSERT INTO leads (
          id, session_id, name, age, age_bracket, sex, location, city_tier, phone,
          ref_id, sponsor_id, referral_phone, assigned_downline_id, downline_slot,
          assignment_source, downline_counted, utm_source, utm_campaign, utm_content,
          booking_status, cal_booking_uid, booked_at, attended_at, closed_at, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19,
          $20, $21, $22, $23, $24, $25
        )
        ON CONFLICT (id) DO NOTHING`,
        [
          l.id,
          l.session_id,
          l.name,
          l.age,
          l.age_bracket,
          l.sex,
          l.location,
          l.city_tier,
          l.phone,
          l.ref_id ?? 'DIRECT',
          l.sponsor_id ?? null,
          l.referral_phone ?? null,
          l.assigned_downline_id ?? null,
          l.downline_slot ?? null,
          l.assignment_source ?? null,
          l.downline_counted ?? 0,
          l.utm_source ?? 'direct',
          l.utm_campaign ?? 'unassigned',
          l.utm_content ?? 'default',
          l.booking_status ?? 'lead',
          l.cal_booking_uid ?? null,
          l.booked_at ?? null,
          l.attended_at ?? null,
          l.closed_at ?? null,
          l.created_at,
        ]
      );
    }

    for (const t of telemetry) {
      await client.query(
        `INSERT INTO telemetry_events (
          id, session_id, lead_id, event_type, video_duration_sec, time_to_unlock_sec, is_scrubber, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (session_id, event_type) DO NOTHING`,
        [
          t.id,
          t.session_id,
          t.lead_id ?? null,
          t.event_type,
          t.video_duration_sec ?? null,
          t.time_to_unlock_sec ?? null,
          t.is_scrubber ?? 0,
          t.created_at,
        ]
      );
    }

    for (const sp of spendLogs) {
      await client.query(
        `INSERT INTO ad_spend_logs (
          id, spend_date, utm_source, utm_campaign, utm_content, amount_inr, notes, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO NOTHING`,
        [
          sp.id,
          sp.spend_date,
          sp.utm_source,
          sp.utm_campaign,
          sp.utm_content ?? 'default',
          sp.amount_inr,
          sp.notes ?? '',
          sp.created_at,
        ]
      );
    }

    for (const auth of adminAuth) {
      await client.query(
        `INSERT INTO admin_auth (id, password_hash, salt, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [auth.id, auth.password_hash, auth.salt, auth.updated_at]
      );
    }

    for (const m of appMeta) {
      await client.query(
        `INSERT INTO app_meta (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [m.key, m.value]
      );
    }

    // Sync SERIAL sequences so subsequent inserts do not collide with migrated IDs
    await client.query(
      "SELECT setval(pg_get_serial_sequence('downlines', 'id'), COALESCE((SELECT MAX(id) FROM downlines), 1), (SELECT COUNT(*) > 0 FROM downlines))"
    );
    await client.query(
      "SELECT setval(pg_get_serial_sequence('leads', 'id'), COALESCE((SELECT MAX(id) FROM leads), 1), (SELECT COUNT(*) > 0 FROM leads))"
    );
    await client.query(
      "SELECT setval(pg_get_serial_sequence('telemetry_events', 'id'), COALESCE((SELECT MAX(id) FROM telemetry_events), 1), (SELECT COUNT(*) > 0 FROM telemetry_events))"
    );
    await client.query(
      "SELECT setval(pg_get_serial_sequence('ad_spend_logs', 'id'), COALESCE((SELECT MAX(id) FROM ad_spend_logs), 1), (SELECT COUNT(*) > 0 FROM ad_spend_logs))"
    );
  });

  sqlite.close();
  console.log(
    `Migrated: downlines=${downlines.length}, sessions=${sessions.length}, leads=${leads.length}, telemetry=${telemetry.length}, ad_spend_logs=${spendLogs.length}, admin_auth=${adminAuth.length}, app_meta=${appMeta.length}`
  );
}

main()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
