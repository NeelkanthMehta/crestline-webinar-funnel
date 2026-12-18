import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';

async function main() {
  console.log('Running WhatsApp durable outbound job & logs migration...');
  await withTransaction(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_outbound_jobs (
        id SERIAL PRIMARY KEY,
        job_key TEXT NOT NULL UNIQUE,
        workflow TEXT NOT NULL,
        lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
        webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL,
        phone_key TEXT NOT NULL,
        destination_phone TEXT NOT NULL,
        recipient_name TEXT NOT NULL DEFAULT '',
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending',
        provider TEXT DEFAULT NULL,
        provider_message_id TEXT DEFAULT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_at TIMESTAMPTZ DEFAULT NULL,
        last_http_status INTEGER DEFAULT NULL,
        last_error_code TEXT DEFAULT NULL,
        last_error_message TEXT DEFAULT NULL,
        accepted_at TIMESTAMPTZ DEFAULT NULL,
        reconciled_at TIMESTAMPTZ DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS job_id INTEGER REFERENCES whatsapp_outbound_jobs(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS job_key TEXT DEFAULT NULL;
      ALTER TABLE whatsapp_message_logs ADD COLUMN IF NOT EXISTS webinar_registration_id INTEGER REFERENCES webinar_registrations(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS idx_whatsapp_message_logs_job_id ON whatsapp_message_logs(job_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_status_due ON whatsapp_outbound_jobs(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_lead ON whatsapp_outbound_jobs(lead_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_jobs_webinar ON whatsapp_outbound_jobs(webinar_registration_id);
    `);
  });
  console.log('WhatsApp durable outbound job migration completed.');
}

main()
  .catch((err) => {
    console.error('WhatsApp outbound job migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
