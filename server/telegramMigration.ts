import type { QueryRunner } from './db.ts';

/**
 * Single source of truth for the Phase 3 Stage 1 DL Telegram PostgreSQL DDL.
 * Shared by `server/db.ts` (`initDb()`), `scripts/migrate-telegram-phase3-stage1.ts`,
 * and the isolated staging-only runner `scripts/validate-telegram-staging.ts`.
 *
 * Strictly additive and idempotent. Mirrors `schema.sql`.
 */
export const TELEGRAM_STAGE1_TABLE_NAMES = [
  'dl_telegram_verification_tokens',
  'dl_telegram_accounts',
  'dl_telegram_audit_events',
  'dl_telegram_verification_attempts',
] as const;

export const TELEGRAM_STAGE1_TABLES_SQL = `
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
`;

export const TELEGRAM_STAGE1_CONSTRAINTS_AND_TRIGGER_SQL = `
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
`;

export const TELEGRAM_STAGE1_MIGRATION_SQL = `
${TELEGRAM_STAGE1_TABLES_SQL}
${TELEGRAM_STAGE1_CONSTRAINTS_AND_TRIGGER_SQL}
`;

export async function applyTelegramStage1Migration(client: QueryRunner): Promise<void> {
  await client.query(TELEGRAM_STAGE1_MIGRATION_SQL);
}
