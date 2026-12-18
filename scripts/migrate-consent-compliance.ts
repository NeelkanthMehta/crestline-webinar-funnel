import 'dotenv/config';
import { closePool, withTransaction } from '../server/db.ts';

async function main() {
  console.log('Running WhatsApp consent & suppression compliance migration...');
  await withTransaction(async (client) => {
    await client.query(`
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

      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_source TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_version TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_consent_text TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_out BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at TEXT DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_suppressed BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE INDEX IF NOT EXISTS idx_whatsapp_consents_status
        ON whatsapp_consents(opt_in_status, suppressed);
    `);

    // Backfill known opt-outs first so all prior opt-outs remain preserved and suppressed.
    await client.query(`
      INSERT INTO whatsapp_consents (
        phone_key, raw_phone, opt_in_status, opt_out_at,
        suppressed, suppression_reason, suppressed_at
      )
      SELECT
        phone_key,
        raw_phone,
        FALSE,
        NULLIF(opted_out_at, '')::timestamptz,
        TRUE,
        COALESCE(NULLIF(reason, ''), NULLIF(source, ''), 'legacy_opt_out'),
        NULLIF(opted_out_at, '')::timestamptz
      FROM whatsapp_opt_outs
      WHERE is_opted_out = TRUE
      ON CONFLICT (phone_key) DO UPDATE
      SET opt_in_status = FALSE,
          opt_out_at = COALESCE(whatsapp_consents.opt_out_at, EXCLUDED.opt_out_at),
          suppressed = TRUE,
          suppression_reason = COALESCE(whatsapp_consents.suppression_reason, EXCLUDED.suppression_reason),
          suppressed_at = COALESCE(whatsapp_consents.suppressed_at, EXCLUDED.suppressed_at),
          updated_at = NOW();
    `);

    // Backfill leads that already recorded explicit TRUE consent, strictly excluding opted-out leads
    // and leaving all legacy NULL-consent leads untouched as unknown.
    await client.query(`
      INSERT INTO whatsapp_consents (
        phone_key, raw_phone, opt_in_status, consent_at,
        consent_source, consent_version, consent_text, suppressed
      )
      SELECT DISTINCT ON (right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10))
        right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10) AS phone_key,
        l.phone,
        TRUE,
        COALESCE(NULLIF(l.whatsapp_opt_in_at, '')::timestamptz, NULLIF(l.created_at, '')::timestamptz),
        COALESCE(NULLIF(l.whatsapp_consent_source, ''), 'legacy_explicit_opt_in'),
        COALESCE(NULLIF(l.whatsapp_consent_version, ''), 'v1-legacy'),
        l.whatsapp_consent_text,
        FALSE
      FROM leads l
      WHERE l.whatsapp_opt_in = TRUE
        AND COALESCE(l.whatsapp_opt_out, FALSE) = FALSE
        AND COALESCE(l.whatsapp_suppressed, FALSE) = FALSE
        AND length(regexp_replace(l.phone, '[^0-9]', '', 'g')) >= 10
        AND NOT EXISTS (
          SELECT 1 FROM whatsapp_opt_outs wo
          WHERE wo.phone_key = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
            AND wo.is_opted_out = TRUE
        )
      ORDER BY right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10), l.id DESC
      ON CONFLICT (phone_key) DO NOTHING;
    `);
  });
  console.log('WhatsApp consent & suppression compliance migration completed.');
}

main()
  .catch((err) => {
    console.error('WhatsApp consent compliance migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
