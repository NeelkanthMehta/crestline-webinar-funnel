import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';

async function main() {
  console.log('Running Crestline WhatsApp Phase 1 additive schema migration...');
  await withTransaction(async (client) => {
    await client.query(`
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_consent_source TEXT DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_consent_version TEXT DEFAULT NULL;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE downlines ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at TIMESTAMPTZ DEFAULT NULL;

      ALTER TABLE leads ADD COLUMN IF NOT EXISTS booking_cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS booking_event_name TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_anchor_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_stage_sent INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS nudge_cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_morning_reminder_date TEXT DEFAULT NULL;

      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE webinar_registrations ADD COLUMN IF NOT EXISTS last_morning_reminder_date TEXT DEFAULT NULL;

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
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS downline_id INTEGER REFERENCES downlines(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS sent_ist_date TEXT DEFAULT NULL;

      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_channel_status_due
        ON whatsapp_outbound_jobs(channel, status, next_attempt_at);

      -- Backfill nudge_anchor_at from created_at for pre-existing unbooked leads without overwriting
      UPDATE leads
      SET nudge_anchor_at = NULLIF(created_at, '')::timestamptz
      WHERE nudge_anchor_at IS NULL
        AND created_at IS NOT NULL
        AND created_at <> '';

      -- Backfill legacy dropoff_nudge_sent into nudge_stage_sent >= 1
      UPDATE leads
      SET nudge_stage_sent = 1
      WHERE dropoff_nudge_sent = TRUE
        AND nudge_stage_sent = 0;

      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_lead_workflow_status
        ON whatsapp_outbound_jobs(lead_id, workflow, status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_downline
        ON whatsapp_outbound_jobs(downline_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_phone_workflow_status
        ON whatsapp_outbound_jobs(phone_key, workflow, status);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_phone_workflow_ist_date
        ON whatsapp_message_logs(phone_key, workflow, sent_ist_date);
      CREATE INDEX IF NOT EXISTS idx_leads_nudge_eligible
        ON leads(booking_status, nudge_stage_sent, nudge_cancelled_at);
      CREATE INDEX IF NOT EXISTS idx_webinar_registrations_status_start
        ON webinar_registrations(status, webinar_start_utc);
    `);
  });
  console.log('Crestline WhatsApp Phase 1 additive schema migration completed.');
}

main()
  .catch((err) => {
    console.error('Crestline WhatsApp Phase 1 migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
