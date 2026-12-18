import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';

async function main() {
  console.log('Running webhook_events idempotent migration...');
  await withTransaction(async (client) => {
    await client.query(`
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

      CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received
        ON webhook_events(status, received_at);
    `);
  });
  console.log('webhook_events migration completed.');
}

main()
  .catch((err) => {
    console.error('webhook_events migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
