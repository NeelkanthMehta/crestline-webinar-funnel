import type { QueryRunner } from './db.ts';

/**
 * Single source of truth for the Privacy Stage 3A additive PostgreSQL DDL.
 * Shared by `server/db.ts` (`initDb()`), `scripts/migrate-privacy-stage3a.ts`,
 * and the isolated staging-only runner `scripts/validate-privacy-staging.ts`.
 *
 * Strictly additive and idempotent. Mirrors `schema.sql`.
 *
 * IMPORTANT:
 * - Does NOT populate `leads.last_meaningful_interaction_at` for legacy records.
 *   Existing rows remain NULL and route to manual review (OD-4).
 * - Does NOT add destructive deletion procedures or cascading PII deletes.
 * - `telemetry_events.lead_id` is updated to `ON DELETE SET NULL` (never cascades DELETE).
 */

export const PRIVACY_STAGE3A_TABLE_NAMES = [
  'privacy_requests',
  'privacy_holds',
  'privacy_external_followups',
  'privacy_audit_events',
] as const;

export const PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS = [
  'last_meaningful_interaction_at',
  'relationship_active',
] as const;

export const PRIVACY_STAGE3A_REQUIRED_INDEXES = [
  'idx_leads_last_meaningful_interaction',
  'idx_leads_relationship_active',
  'idx_privacy_requests_status_requested',
  'idx_privacy_requests_subject_lead',
  'idx_privacy_holds_active_scope',
  'idx_privacy_holds_lead',
  'idx_privacy_holds_webinar_reg',
  'idx_privacy_holds_job',
  'idx_privacy_holds_log',
  'idx_privacy_holds_webhook',
  'idx_privacy_holds_global_active',
  'idx_privacy_external_followups_status',
  'idx_privacy_audit_request_created',
  'idx_privacy_audit_event_created',
  'idx_privacy_audit_subject_lead',
] as const;

export const PRIVACY_STAGE3A_REQUIRED_TRIGGER = 'trg_privacy_audit_immutable';

export const PRIVACY_STAGE3A_TABLES_SQL = `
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
`;

export const PRIVACY_STAGE3A_ALTER_SQL = `
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_meaningful_interaction_at TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS relationship_active BOOLEAN NOT NULL DEFAULT FALSE;

      DO $$
      DECLARE fk_name TEXT;
      DECLARE needs_replace BOOLEAN := FALSE;
      BEGIN
        SELECT c.conname, (c.confdeltype <> 'n')
        INTO fk_name, needs_replace
        FROM pg_constraint c
        JOIN pg_attribute a
          ON a.attrelid = c.conrelid
         AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'telemetry_events'::regclass
          AND c.confrelid = 'leads'::regclass
          AND c.contype = 'f'
          AND a.attname = 'lead_id'
        LIMIT 1;

        IF fk_name IS NOT NULL AND needs_replace THEN
          EXECUTE format('ALTER TABLE telemetry_events DROP CONSTRAINT %I', fk_name);
          ALTER TABLE telemetry_events
            ADD CONSTRAINT telemetry_events_lead_id_fkey
            FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE SET NULL;
        ELSIF fk_name IS NULL THEN
          ALTER TABLE telemetry_events
            ADD CONSTRAINT telemetry_events_lead_id_fkey
            FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE SET NULL;
        END IF;
      END $$;
`;

export const PRIVACY_STAGE3A_INDEXES_AND_TRIGGER_SQL = `
      CREATE INDEX IF NOT EXISTS idx_leads_last_meaningful_interaction
        ON leads(last_meaningful_interaction_at);
      CREATE INDEX IF NOT EXISTS idx_leads_relationship_active
        ON leads(relationship_active)
        WHERE relationship_active = TRUE;

      CREATE INDEX IF NOT EXISTS idx_privacy_requests_status_requested
        ON privacy_requests(status, requested_at DESC);
      CREATE INDEX IF NOT EXISTS idx_privacy_requests_subject_lead
        ON privacy_requests(subject_lead_id)
        WHERE subject_lead_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_privacy_holds_active_scope
        ON privacy_holds(scope_type, status)
        WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_lead
        ON privacy_holds(lead_id)
        WHERE lead_id IS NOT NULL AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_webinar_reg
        ON privacy_holds(webinar_registration_id)
        WHERE webinar_registration_id IS NOT NULL AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_job
        ON privacy_holds(outbound_job_id)
        WHERE outbound_job_id IS NOT NULL AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_log
        ON privacy_holds(message_log_id)
        WHERE message_log_id IS NOT NULL AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_webhook
        ON privacy_holds(webhook_event_id)
        WHERE webhook_event_id IS NOT NULL AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_privacy_holds_global_active
        ON privacy_holds(status)
        WHERE scope_type = 'global' AND status = 'active';

      CREATE INDEX IF NOT EXISTS idx_privacy_external_followups_status
        ON privacy_external_followups(status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_privacy_audit_request_created
        ON privacy_audit_events(privacy_request_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_privacy_audit_event_created
        ON privacy_audit_events(event_type, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_privacy_audit_subject_lead
        ON privacy_audit_events(subject_lead_id, created_at DESC)
        WHERE subject_lead_id IS NOT NULL;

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
`;

export const PRIVACY_STAGE3A_MIGRATION_SQL = `
${PRIVACY_STAGE3A_ALTER_SQL}
${PRIVACY_STAGE3A_TABLES_SQL}
${PRIVACY_STAGE3A_INDEXES_AND_TRIGGER_SQL}
`;

export async function applyPrivacyStage3AMigration(client: QueryRunner): Promise<void> {
  await client.query(PRIVACY_STAGE3A_MIGRATION_SQL);
}
