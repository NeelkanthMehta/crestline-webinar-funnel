import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPool, type QueryRunner } from './db.ts';

/**
 * Runtime-safe, strictly READ-ONLY Privacy Stage 3A schema verification module.
 *
 * Intentionally imports NO staging runner helpers, NO migration DDL, and NO
 * environment bypass flags. Safe to run during application startup and reused
 * by the isolated staging migration and integrity runners.
 *
 * Verifies structured PostgreSQL catalog properties (validity, readiness,
 * liveness, uniqueness, exact column order, access method, partial predicates,
 * validated FKs/CHECKs/UNIQUEs, exact canonical function body/signature/security,
 * and exact trigger timing/event bitmask/arguments/WHEN clause).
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

export const PRIVACY_STAGE3A_REQUIRED_TRIGGER = 'trg_privacy_audit_immutable';
export const PRIVACY_STAGE3A_REQUIRED_FUNCTION = 'prevent_privacy_audit_mutation';
export const PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT = 'chk_privacy_holds_release_state';

export const PRIVACY_READINESS_LOCK_TIMEOUT_MS = 3_000;
export const PRIVACY_READINESS_STATEMENT_TIMEOUT_MS = 5_000;

// Exact PostgreSQL pg_trigger.tgtype bit flags: ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16) = 27
export const PG_TGTYPE_BEFORE_ROW_UPDATE_OR_DELETE = 1 | 2 | 8 | 16;

const PG_URI_REDACT_PATTERN = /postgres(?:ql)?:\/\/[^\s"'`]+/gi;

/**
 * Exact canonical PL/pgSQL body (`pg_proc.prosrc`) matching `schema.sql` and
 * `server/privacyMigration.ts`. Comments are NOT stripped during comparison so
 * commented-out enforcement logic or injected comments are rejected.
 */
export const CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY = `BEGIN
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
END;`;

/**
 * Normalizes whitespace *only outside single-quoted string literals and
 * double-quoted identifiers* while preserving case, operators, comments,
 * casts, and grouping.
 */
export function normalizeSqlPreservingSemantics(raw: string | null | undefined): string {
  const input = String(raw ?? '').replace(/\r\n/g, '\n');
  let out = '';
  let i = 0;
  let pendingSpace = false;

  while (i < input.length) {
    const ch = input[i];

    if (ch === "'" || ch === '"') {
      if (pendingSpace && out.length > 0) {
        out += ' ';
        pendingSpace = false;
      }
      const quote = ch;
      out += ch;
      i += 1;
      while (i < input.length) {
        out += input[i];
        if (input[i] === quote) {
          if (i + 1 < input.length && input[i + 1] === quote) {
            out += input[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (pendingSpace && out.length > 0) {
      out += ' ';
    }
    pendingSpace = false;
    out += ch;
    i += 1;
  }

  return out.trim();
}

/**
 * Lowercases SQL tokens outside single-quoted string literals and double-quoted
 * identifiers, while collapsing outer whitespace and preserving comments,
 * operators, casts, and parentheses.
 */
function canonicalizeSqlExpression(raw: string | null | undefined): string {
  const input = normalizeSqlPreservingSemantics(raw);
  let out = '';
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < input.length) {
        out += input[i];
        if (input[i] === quote) {
          if (i + 1 < input.length && input[i + 1] === quote) {
            out += input[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch.toLowerCase();
    i += 1;
  }

  // Strip balanced whitespace immediately inside parentheses only (safe: never alters literals/identifiers/grouping).
  let prev = '';
  let cur = out;
  while (cur !== prev) {
    prev = cur;
    cur = stripParenEdgeSpacesOutsideQuotes(cur);
  }
  return cur;
}

function stripParenEdgeSpacesOutsideQuotes(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < input.length) {
        out += input[i];
        if (input[i] === quote) {
          if (i + 1 < input.length && input[i + 1] === quote) {
            out += input[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '(' && input[i + 1] === ' ') {
      out += '(';
      i += 2;
      continue;
    }
    if (ch === ' ' && input[i + 1] === ')') {
      out += ')';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export const CANONICAL_PRIVACY_AUDIT_FUNCTION_SHA256 = sha256Hex(
  normalizeSqlPreservingSemantics(CANONICAL_PRIVACY_AUDIT_FUNCTION_BODY)
);

export interface RequiredIndexSpec {
  name: string;
  table: string;
  accessMethod: 'btree';
  isUnique: boolean;
  /** Exact ordered index key specifications matching PostgreSQL catalog output. */
  keys: readonly string[];
  /** Exact canonical `pg_get_expr(indpred, indrelid)` predicate, or null for non-partial indexes. */
  predicate: string | null;
}

export const PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS: readonly RequiredIndexSpec[] = [
  {
    name: 'idx_leads_last_meaningful_interaction',
    table: 'leads',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['last_meaningful_interaction_at'],
    predicate: null,
  },
  {
    name: 'idx_leads_relationship_active',
    table: 'leads',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['relationship_active'],
    predicate: '(relationship_active = true)',
  },
  {
    name: 'idx_privacy_requests_status_requested',
    table: 'privacy_requests',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['status', 'requested_at DESC'],
    predicate: null,
  },
  {
    name: 'idx_privacy_requests_subject_lead',
    table: 'privacy_requests',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['subject_lead_id'],
    predicate: '(subject_lead_id IS NOT NULL)',
  },
  {
    name: 'idx_privacy_holds_active_scope',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['scope_type', 'status'],
    predicate: "(status = 'active'::text)",
  },
  {
    name: 'idx_privacy_holds_lead',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['lead_id'],
    predicate: "((lead_id IS NOT NULL) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_holds_webinar_reg',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['webinar_registration_id'],
    predicate: "((webinar_registration_id IS NOT NULL) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_holds_job',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['outbound_job_id'],
    predicate: "((outbound_job_id IS NOT NULL) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_holds_log',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['message_log_id'],
    predicate: "((message_log_id IS NOT NULL) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_holds_webhook',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['webhook_event_id'],
    predicate: "((webhook_event_id IS NOT NULL) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_holds_global_active',
    table: 'privacy_holds',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['status'],
    predicate: "((scope_type = 'global'::text) AND (status = 'active'::text))",
  },
  {
    name: 'idx_privacy_external_followups_status',
    table: 'privacy_external_followups',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['status', 'updated_at DESC'],
    predicate: null,
  },
  {
    name: 'idx_privacy_audit_request_created',
    table: 'privacy_audit_events',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['privacy_request_id', 'created_at DESC'],
    predicate: null,
  },
  {
    name: 'idx_privacy_audit_event_created',
    table: 'privacy_audit_events',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['event_type', 'created_at DESC'],
    predicate: null,
  },
  {
    name: 'idx_privacy_audit_subject_lead',
    table: 'privacy_audit_events',
    accessMethod: 'btree',
    isUnique: false,
    keys: ['subject_lead_id', 'created_at DESC'],
    predicate: '(subject_lead_id IS NOT NULL)',
  },
] as const;

export const PRIVACY_STAGE3A_REQUIRED_INDEXES = PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS.map(
  (spec) => spec.name
);

export interface RequiredForeignKeySpec {
  id: string;
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  expectedDeleteAction: 'n' | 'r';
  expectedUpdateAction: 'a';
  expectedDeferrable: false;
}

export const PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS: readonly RequiredForeignKeySpec[] = [
  {
    id: 'telemetry_events.lead_id->leads.id',
    table: 'telemetry_events',
    column: 'lead_id',
    refTable: 'leads',
    refColumn: 'id',
    expectedDeleteAction: 'n', // ON DELETE SET NULL
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
  {
    id: 'privacy_external_followups.privacy_request_id->privacy_requests.id',
    table: 'privacy_external_followups',
    column: 'privacy_request_id',
    refTable: 'privacy_requests',
    refColumn: 'id',
    expectedDeleteAction: 'r', // ON DELETE RESTRICT
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
  {
    id: 'privacy_requests.subject_lead_id->leads.id',
    table: 'privacy_requests',
    column: 'subject_lead_id',
    refTable: 'leads',
    refColumn: 'id',
    expectedDeleteAction: 'n',
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
  {
    id: 'privacy_audit_events.subject_lead_id->leads.id',
    table: 'privacy_audit_events',
    column: 'subject_lead_id',
    refTable: 'leads',
    refColumn: 'id',
    expectedDeleteAction: 'n',
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
  {
    id: 'privacy_audit_events.privacy_request_id->privacy_requests.id',
    table: 'privacy_audit_events',
    column: 'privacy_request_id',
    refTable: 'privacy_requests',
    refColumn: 'id',
    expectedDeleteAction: 'n',
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
  {
    id: 'privacy_audit_events.privacy_hold_id->privacy_holds.id',
    table: 'privacy_audit_events',
    column: 'privacy_hold_id',
    refTable: 'privacy_holds',
    refColumn: 'id',
    expectedDeleteAction: 'n',
    expectedUpdateAction: 'a',
    expectedDeferrable: false,
  },
] as const;

export interface RequiredUniqueConstraintSpec {
  id: string;
  table: string;
  columns: readonly string[];
}

export const PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS: readonly RequiredUniqueConstraintSpec[] = [
  { id: 'privacy_requests(request_ref)', table: 'privacy_requests', columns: ['request_ref'] },
  { id: 'privacy_holds(hold_ref)', table: 'privacy_holds', columns: ['hold_ref'] },
  {
    id: 'privacy_external_followups(privacy_request_id,provider)',
    table: 'privacy_external_followups',
    columns: ['privacy_request_id', 'provider'],
  },
] as const;

export interface RequiredCheckConstraintSpec {
  id: string;
  table: string;
  /** Optional exact constraint name (for explicitly named constraints). */
  name?: string;
  /** Exact canonical PostgreSQL `pg_get_constraintdef()` representation(s). */
  canonicalEnumCheck?: { column: string; values: readonly string[] };
  canonicalExpr?: string;
}

export const PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS: readonly RequiredCheckConstraintSpec[] = [
  {
    id: 'privacy_requests.request_type',
    table: 'privacy_requests',
    canonicalEnumCheck: {
      column: 'request_type',
      values: ['erasure', 'access', 'correction', 'retention_review', 'withdrawal', 'complaint'],
    },
  },
  {
    id: 'privacy_requests.status',
    table: 'privacy_requests',
    canonicalEnumCheck: {
      column: 'status',
      values: [
        'open',
        'identity_pending',
        'under_review',
        'hold_blocked',
        'approved',
        'rejected',
        'completed',
        'cancelled',
      ],
    },
  },
  {
    id: 'privacy_holds.scope_type',
    table: 'privacy_holds',
    canonicalEnumCheck: {
      column: 'scope_type',
      values: [
        'lead',
        'webinar_registration',
        'whatsapp_job',
        'whatsapp_message_log',
        'webhook_event',
        'global',
      ],
    },
  },
  {
    id: 'privacy_holds.hold_type',
    table: 'privacy_holds',
    canonicalEnumCheck: {
      column: 'hold_type',
      values: [
        'legal_compliance',
        'dispute_complaint',
        'active_relationship',
        'reconciliation',
        'consent_evidence',
        'suppression_protection',
        'manual_review',
      ],
    },
  },
  {
    id: 'privacy_holds.status',
    table: 'privacy_holds',
    canonicalEnumCheck: {
      column: 'status',
      values: ['active', 'released'],
    },
  },
  {
    id: `privacy_holds.${PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT}`,
    table: 'privacy_holds',
    name: PRIVACY_STAGE3A_HOLD_RELEASE_CONSTRAINT,
    canonicalExpr:
      "CHECK ((((status = 'active'::text) AND (released_at IS NULL)) OR ((status = 'released'::text) AND (released_at IS NOT NULL))))",
  },
  {
    id: 'privacy_external_followups.provider',
    table: 'privacy_external_followups',
    canonicalEnumCheck: {
      column: 'provider',
      values: [
        'wanotifier',
        'meta_whatsapp',
        'telegram',
        'webinar_gg',
        'cal_id',
        'render',
        'neondb',
        'other',
      ],
    },
  },
  {
    id: 'privacy_external_followups.status',
    table: 'privacy_external_followups',
    canonicalEnumCheck: {
      column: 'status',
      values: [
        'pending_local_erasure',
        'local_erasure_completed',
        'external_deletion_requested',
        'external_deletion_confirmed',
        'external_deletion_unavailable_or_unverified',
      ],
    },
  },
  {
    id: 'privacy_audit_events.event_type',
    table: 'privacy_audit_events',
    canonicalEnumCheck: {
      column: 'event_type',
      values: [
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
        'relationship_status_changed',
      ],
    },
  },
  {
    id: 'privacy_audit_events.actor_type',
    table: 'privacy_audit_events',
    canonicalEnumCheck: {
      column: 'actor_type',
      values: ['admin', 'system'],
    },
  },
] as const;

export function formatCanonicalEnumCheckDef(column: string, values: readonly string[]): string {
  const renderedValues = values.map((v) => `'${v}'::text`).join(', ');
  return `CHECK ((${column} = ANY (ARRAY[${renderedValues}])))`;
}

function matchesCanonicalCheckDef(
  actualDef: string,
  spec: RequiredCheckConstraintSpec
): boolean {
  const actualCanon = canonicalizeSqlExpression(actualDef);
  if (spec.canonicalEnumCheck) {
    const expected = formatCanonicalEnumCheckDef(
      spec.canonicalEnumCheck.column,
      spec.canonicalEnumCheck.values
    );
    return actualCanon === canonicalizeSqlExpression(expected);
  }
  if (spec.canonicalExpr) {
    return actualCanon === canonicalizeSqlExpression(spec.canonicalExpr);
  }
  return false;
}

function matchesExactIndexKeys(actualKeys: readonly string[], expectedKeys: readonly string[]): boolean {
  if (actualKeys.length !== expectedKeys.length) return false;
  for (let i = 0; i < expectedKeys.length; i += 1) {
    if (canonicalizeSqlExpression(actualKeys[i]) !== canonicalizeSqlExpression(expectedKeys[i])) {
      return false;
    }
  }
  return true;
}

export interface LeadsColumnInspection {
  columnName: string;
  dataType: string;
  isNullable: string;
  columnDefault: string | null;
}

export interface ForeignKeyInspection {
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  deleteAction: string;
  updateAction: string;
  isDeferrable: boolean;
  isValidated: boolean;
}

export interface PrivacySchemaVerificationReport {
  verified: boolean;
  tables: string[];
  leadsColumns: LeadsColumnInspection[];
  telemetryLeadFkDeleteAction: string | null;
  foreignKeys: ForeignKeyInspection[];
  uniqueConstraints: string[];
  indexes: string[];
  triggers: string[];
  checkConstraints: string[];
  auditFunctionVerified: boolean;
  auditTriggerVerified: boolean;
  missing: string[];
}

function redactRuntimeDbMessage(rawText: string): string {
  if (!rawText) return '';
  let out = rawText.replace(PG_URI_REDACT_PATTERN, '[REDACTED_DATABASE_URL]');
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (dbUrl) {
    out = out.split(dbUrl).join('[REDACTED_DATABASE_URL]');
    try {
      const parsed = new URL(dbUrl);
      if (parsed.password && parsed.password.length >= 4) {
        out = out.split(parsed.password).join('[REDACTED]');
        const decoded = decodeURIComponent(parsed.password);
        if (decoded && decoded.length >= 4) {
          out = out.split(decoded).join('[REDACTED]');
        }
      }
    } catch {
      // ignore unparseable URL during redaction
    }
  }
  return out;
}

/**
 * Strictly read-only inspector verifying complete Privacy Stage 3A schema integrity
 * via structured PostgreSQL catalog checks (zero substring-only checks).
 */
export async function inspectPrivacyStage3ASchema(
  client: QueryRunner
): Promise<PrivacySchemaVerificationReport> {
  const missing: string[] = [];

  // 1. Required tables in `public` schema
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name ASC`,
    [[...PRIVACY_STAGE3A_TABLE_NAMES]]
  );
  const tables = tablesRes.rows.map((r) => r.table_name);
  for (const t of PRIVACY_STAGE3A_TABLE_NAMES) {
    if (!tables.includes(t)) missing.push(`table:${t}`);
  }

  // 2. `leads` additive columns: exact type, nullability, and default
  const leadsColsRes = await client.query<{
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'leads'
       AND column_name = ANY($1::text[])
     ORDER BY column_name ASC`,
    [[...PRIVACY_STAGE3A_REQUIRED_LEADS_COLUMNS]]
  );
  const leadsColumns: LeadsColumnInspection[] = leadsColsRes.rows.map((r) => ({
    columnName: r.column_name,
    dataType: r.data_type,
    isNullable: r.is_nullable,
    columnDefault: r.column_default,
  }));

  const interactionCol = leadsColumns.find(
    (c) => c.columnName === 'last_meaningful_interaction_at'
  );
  if (!interactionCol) {
    missing.push('column:leads.last_meaningful_interaction_at');
  } else {
    if (interactionCol.dataType !== 'timestamp with time zone') {
      missing.push(`column_type:leads.last_meaningful_interaction_at=${interactionCol.dataType}`);
    }
    if (interactionCol.isNullable !== 'YES') {
      missing.push(`column_nullable:leads.last_meaningful_interaction_at=${interactionCol.isNullable}`);
    }
    const defaultNorm = canonicalizeSqlExpression(interactionCol.columnDefault);
    if (defaultNorm && defaultNorm !== 'null' && defaultNorm !== 'null::timestamp with time zone') {
      missing.push(`column_default:leads.last_meaningful_interaction_at=${defaultNorm}`);
    }
  }

  const relActiveCol = leadsColumns.find((c) => c.columnName === 'relationship_active');
  if (!relActiveCol) {
    missing.push('column:leads.relationship_active');
  } else {
    if (relActiveCol.dataType !== 'boolean') {
      missing.push(`column_type:leads.relationship_active=${relActiveCol.dataType}`);
    }
    if (relActiveCol.isNullable !== 'NO') {
      missing.push(`column_nullable:leads.relationship_active=${relActiveCol.isNullable}`);
    }
    const relDefaultNorm = canonicalizeSqlExpression(relActiveCol.columnDefault);
    if (relDefaultNorm !== 'false' && relDefaultNorm !== 'false::boolean') {
      missing.push(`column_default:leads.relationship_active=${relDefaultNorm || 'missing'}`);
    }
  }

  // 3. Foreign keys: exact single-column source/target, validated, exact actions, non-deferrable
  const fkTables = [...new Set(PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS.map((f) => f.table))];
  const fkRes = await client.query<{
    table_name: string;
    source_columns: string[];
    ref_table_name: string;
    ref_columns: string[];
    confdeltype: string;
    confupdtype: string;
    condeferrable: boolean;
    convalidated: boolean;
  }>(
    `SELECT t.relname AS table_name,
            ARRAY(
              SELECT a.attname::text
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
              ORDER BY u.ord
            ) AS source_columns,
            rt.relname AS ref_table_name,
            ARRAY(
              SELECT ra.attname::text
              FROM unnest(c.confkey) WITH ORDINALITY AS ru(attnum, ord)
              JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = ru.attnum
              ORDER BY ru.ord
            ) AS ref_columns,
            c.confdeltype::text AS confdeltype,
            c.confupdtype::text AS confupdtype,
            c.condeferrable AS condeferrable,
            c.convalidated AS convalidated
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace tn ON tn.oid = t.relnamespace
     JOIN pg_class rt ON rt.oid = c.confrelid
     JOIN pg_namespace rtn ON rtn.oid = rt.relnamespace
     WHERE c.contype = 'f'
       AND tn.nspname = 'public'
       AND rtn.nspname = 'public'
       AND t.relname = ANY($1::text[])`,
    [fkTables]
  );

  const foreignKeys: ForeignKeyInspection[] = fkRes.rows.map((r) => ({
    table: r.table_name,
    columns: Array.isArray(r.source_columns) ? r.source_columns : [],
    refTable: r.ref_table_name,
    refColumns: Array.isArray(r.ref_columns) ? r.ref_columns : [],
    deleteAction: r.confdeltype,
    updateAction: r.confupdtype,
    isDeferrable: Boolean(r.condeferrable),
    isValidated: Boolean(r.convalidated),
  }));

  for (const spec of PRIVACY_STAGE3A_REQUIRED_FOREIGN_KEYS) {
    const match = foreignKeys.find(
      (fk) =>
        fk.table === spec.table &&
        fk.columns.length === 1 &&
        fk.columns[0] === spec.column &&
        fk.refTable === spec.refTable &&
        fk.refColumns.length === 1 &&
        fk.refColumns[0] === spec.refColumn
    );
    if (!match) {
      missing.push(`fk:${spec.id}`);
      continue;
    }
    if (!match.isValidated) {
      missing.push(`fk_unvalidated:${spec.id}`);
    }
    if (match.deleteAction !== spec.expectedDeleteAction) {
      missing.push(
        `fk_delete_action:${spec.table}.${spec.column}=${match.deleteAction} (expected ${spec.expectedDeleteAction})`
      );
    }
    if (match.updateAction !== spec.expectedUpdateAction) {
      missing.push(
        `fk_update_action:${spec.table}.${spec.column}=${match.updateAction} (expected ${spec.expectedUpdateAction})`
      );
    }
    if (match.isDeferrable !== spec.expectedDeferrable) {
      missing.push(`fk_deferrable:${spec.id}=${String(match.isDeferrable)}`);
    }
  }

  const telemetryFk = foreignKeys.find(
    (fk) =>
      fk.table === 'telemetry_events' &&
      fk.columns.length === 1 &&
      fk.columns[0] === 'lead_id' &&
      fk.refTable === 'leads' &&
      fk.refColumns.length === 1 &&
      fk.refColumns[0] === 'id'
  );
  const telemetryLeadFkDeleteAction = telemetryFk?.deleteAction ?? null;

  // 4. Structured index verification via pg_index + pg_am (validity, readiness, liveness, uniqueness, exact keys & predicate)
  const indexesRes = await client.query<{
    index_name: string;
    index_schema: string;
    table_schema: string;
    table_name: string;
    access_method: string;
    indisvalid: boolean;
    indisready: boolean;
    indislive: boolean;
    indisunique: boolean;
    indnatts: number;
    indnkeyatts: number;
    key_columns: string[];
    predicate: string | null;
  }>(
    `SELECT ic.relname AS index_name,
            ins.nspname AS index_schema,
            tns.nspname AS table_schema,
            t.relname AS table_name,
            am.amname AS access_method,
            i.indisvalid AS indisvalid,
            i.indisready AS indisready,
            i.indislive AS indislive,
            i.indisunique AS indisunique,
            i.indnatts::int AS indnatts,
            i.indnkeyatts::int AS indnkeyatts,
            ARRAY(
              SELECT pg_get_indexdef(i.indexrelid, k, false)
                     || CASE WHEN (i.indoption[k - 1] & 1) = 1 THEN ' DESC' ELSE '' END
              FROM generate_series(1, i.indnkeyatts) AS k
              ORDER BY k
            ) AS key_columns,
            pg_get_expr(i.indpred, i.indrelid) AS predicate
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_namespace ins ON ins.oid = ic.relnamespace
     JOIN pg_class t ON t.oid = i.indrelid
     JOIN pg_namespace tns ON tns.oid = t.relnamespace
     JOIN pg_am am ON am.oid = ic.relam
     WHERE ins.nspname = 'public'
       AND ic.relname = ANY($1::text[])
     ORDER BY ic.relname ASC`,
    [[...PRIVACY_STAGE3A_REQUIRED_INDEXES]]
  );
  const indexes = indexesRes.rows.map((r) => r.index_name);
  for (const spec of PRIVACY_STAGE3A_REQUIRED_INDEX_SPECS) {
    const found = indexesRes.rows.find((r) => r.index_name === spec.name);
    if (!found) {
      missing.push(`index:${spec.name}`);
      continue;
    }
    if (found.index_schema !== 'public' || found.table_schema !== 'public') {
      missing.push(`index_schema:${spec.name}=${found.index_schema}/${found.table_schema}`);
    }
    if (found.table_name !== spec.table) {
      missing.push(`index_table:${spec.name}=${found.table_name}`);
    }
    if (!found.indisvalid) {
      missing.push(`index_invalid:${spec.name}`);
    }
    if (!found.indisready) {
      missing.push(`index_unready:${spec.name}`);
    }
    if (!found.indislive) {
      missing.push(`index_not_live:${spec.name}`);
    }
    if (Boolean(found.indisunique) !== spec.isUnique) {
      missing.push(`index_unique:${spec.name}=${String(found.indisunique)}`);
    }
    if (found.access_method !== spec.accessMethod) {
      missing.push(`index_method:${spec.name}=${found.access_method}`);
    }
    if (Number(found.indnatts) !== Number(found.indnkeyatts)) {
      missing.push(`index_include_cols:${spec.name}`);
    }
    const actualKeys = Array.isArray(found.key_columns) ? found.key_columns : [];
    if (!matchesExactIndexKeys(actualKeys, spec.keys)) {
      missing.push(`index_keys:${spec.name}=[${actualKeys.join(',')}]`);
    }
    const actualPred = found.predicate ? canonicalizeSqlExpression(found.predicate) : null;
    const expectedPred = spec.predicate ? canonicalizeSqlExpression(spec.predicate) : null;
    if (actualPred !== expectedPred) {
      missing.push(
        `index_predicate:${spec.name}=${actualPred ?? 'NULL'} (expected ${expectedPred ?? 'NULL'})`
      );
    }
  }

  // 5. Canonical UNIQUE constraints (validated, exact column list, valid backing index)
  const uniqueRes = await client.query<{
    conname: string;
    table_name: string;
    columns: string[];
    convalidated: boolean;
    indisvalid: boolean;
    indisready: boolean;
    indislive: boolean;
  }>(
    `SELECT c.conname,
            t.relname AS table_name,
            ARRAY(
              SELECT a.attname::text
              FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
              ORDER BY u.ord
            ) AS columns,
            c.convalidated AS convalidated,
            COALESCE(i.indisvalid, FALSE) AS indisvalid,
            COALESCE(i.indisready, FALSE) AS indisready,
            COALESCE(i.indislive, FALSE) AS indislive
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     LEFT JOIN pg_index i ON i.indexrelid = c.conindid
     WHERE n.nspname = 'public'
       AND c.contype = 'u'
       AND t.relname = ANY($1::text[])
     ORDER BY c.conname ASC`,
    [[...PRIVACY_STAGE3A_TABLE_NAMES]]
  );
  const uniqueConstraints: string[] = [];
  for (const spec of PRIVACY_STAGE3A_REQUIRED_UNIQUE_CONSTRAINTS) {
    const match = uniqueRes.rows.find(
      (r) =>
        r.table_name === spec.table &&
        Array.isArray(r.columns) &&
        r.columns.length === spec.columns.length &&
        r.columns.every((col, idx) => col === spec.columns[idx])
    );
    if (!match) {
      missing.push(`unique:${spec.id}`);
      continue;
    }
    uniqueConstraints.push(match.conname);
    if (!match.convalidated) {
      missing.push(`unique_unvalidated:${spec.id}`);
    }
    if (!match.indisvalid || !match.indisready || !match.indislive) {
      missing.push(`unique_index_unusable:${spec.id}`);
    }
  }

  // 6. All canonical CHECK constraints (validated, exact canonical definition — rejects OR true / extra clauses)
  const checksRes = await client.query<{
    conname: string;
    table_name: string;
    convalidated: boolean;
    condef: string;
  }>(
    `SELECT c.conname,
            t.relname AS table_name,
            c.convalidated AS convalidated,
            pg_get_constraintdef(c.oid) AS condef
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND c.contype = 'c'
       AND t.relname = ANY($1::text[])
     ORDER BY t.relname ASC, c.conname ASC`,
    [[...PRIVACY_STAGE3A_TABLE_NAMES]]
  );
  const checkConstraints = checksRes.rows.map((r) => r.conname);
  for (const spec of PRIVACY_STAGE3A_REQUIRED_CHECK_CONSTRAINTS) {
    const candidates = checksRes.rows.filter(
      (r) => r.table_name === spec.table && (spec.name ? r.conname === spec.name : true)
    );
    const matchingDef = candidates.find((r) => matchesCanonicalCheckDef(r.condef, spec));
    if (!matchingDef) {
      if (spec.name && candidates.length > 0) {
        missing.push(`constraint_def:${spec.name}`);
      } else {
        missing.push(`constraint:${spec.id}`);
      }
      continue;
    }
    if (!matchingDef.convalidated) {
      missing.push(`constraint_unvalidated:${spec.id}`);
    }
  }

  // 7. Audit immutability function: exact schema, zero args (no overloads), return type, language, security, exact body hash
  const funcRes = await client.query<{
    proname: string;
    pronargs: number;
    result_type: string;
    lang_name: string;
    prosecdef: boolean;
    provolatile: string;
    prosrc: string;
  }>(
    `SELECT p.proname,
            p.pronargs::int AS pronargs,
            pg_get_function_result(p.oid) AS result_type,
            l.lanname AS lang_name,
            p.prosecdef AS prosecdef,
            p.provolatile::text AS provolatile,
            p.prosrc AS prosrc
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_language l ON l.oid = p.prolang
     WHERE n.nspname = 'public'
       AND p.proname = $1`,
    [PRIVACY_STAGE3A_REQUIRED_FUNCTION]
  );

  let auditFunctionVerified = false;
  if (funcRes.rows.length === 0) {
    missing.push(`function:${PRIVACY_STAGE3A_REQUIRED_FUNCTION}`);
  } else if (funcRes.rows.length > 1) {
    missing.push(`function_overload:${PRIVACY_STAGE3A_REQUIRED_FUNCTION}`);
  } else {
    const f = funcRes.rows[0];
    const bodyHash = sha256Hex(normalizeSqlPreservingSemantics(f.prosrc));
    const reasons: string[] = [];
    if (Number(f.pronargs) !== 0) reasons.push('args');
    if (canonicalizeSqlExpression(f.result_type) !== 'trigger') reasons.push('return_type');
    if (String(f.lang_name).toLowerCase() !== 'plpgsql') reasons.push('language');
    if (Boolean(f.prosecdef) !== false) reasons.push('security_definer');
    if (f.provolatile !== 'v') reasons.push('volatility');
    if (bodyHash !== CANONICAL_PRIVACY_AUDIT_FUNCTION_SHA256) reasons.push('body');
    if (reasons.length > 0) {
      missing.push(`function_def:${PRIVACY_STAGE3A_REQUIRED_FUNCTION}(${reasons.join(',')})`);
    } else {
      auditFunctionVerified = true;
    }
  }

  // 8. Audit trigger: exact table, function, schema, arity, enabled state, exact tgtype===27, no args, no WHEN clause, non-deferrable
  const triggersRes = await client.query<{
    trigger_name: string;
    tgtype: number;
    tgenabled: string;
    tgnargs: number;
    tgqual: string | null;
    tgdeferrable: boolean;
    func_name: string;
    func_schema: string;
    func_nargs: number;
  }>(
    `SELECT tg.tgname AS trigger_name,
            tg.tgtype::int AS tgtype,
            tg.tgenabled::text AS tgenabled,
            tg.tgnargs::int AS tgnargs,
            pg_get_expr(tg.tgqual, tg.tgrelid) AS tgqual,
            tg.tgdeferrable AS tgdeferrable,
            p.proname AS func_name,
            pn.nspname AS func_schema,
            p.pronargs::int AS func_nargs
     FROM pg_trigger tg
     JOIN pg_class t ON t.oid = tg.tgrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     JOIN pg_proc p ON p.oid = tg.tgfoid
     JOIN pg_namespace pn ON pn.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'privacy_audit_events'
       AND NOT tg.tgisinternal
     ORDER BY tg.tgname ASC`
  );
  const triggers = triggersRes.rows.map((r) => r.trigger_name);
  const auditTrigger = triggersRes.rows.find(
    (r) => r.trigger_name === PRIVACY_STAGE3A_REQUIRED_TRIGGER
  );
  const auditTriggerVerified = Boolean(
    auditTrigger &&
      (auditTrigger.tgenabled === 'O' || auditTrigger.tgenabled === 'A') &&
      Number(auditTrigger.tgtype) === PG_TGTYPE_BEFORE_ROW_UPDATE_OR_DELETE &&
      Number(auditTrigger.tgnargs) === 0 &&
      (auditTrigger.tgqual === null || auditTrigger.tgqual === undefined) &&
      Boolean(auditTrigger.tgdeferrable) === false &&
      auditTrigger.func_schema === 'public' &&
      auditTrigger.func_name === PRIVACY_STAGE3A_REQUIRED_FUNCTION &&
      Number(auditTrigger.func_nargs) === 0
  );
  if (!auditTrigger) {
    missing.push(`trigger:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`);
  } else if (!auditTriggerVerified) {
    missing.push(`trigger_def:${PRIVACY_STAGE3A_REQUIRED_TRIGGER}`);
  }

  return {
    verified: missing.length === 0,
    tables,
    leadsColumns,
    telemetryLeadFkDeleteAction,
    foreignKeys,
    uniqueConstraints,
    indexes,
    triggers,
    checkConstraints,
    auditFunctionVerified,
    auditTriggerVerified,
    missing,
  };
}

export interface ReadinessClientLike extends QueryRunner {
  release(): void;
}

export interface ReadinessCheckDeps {
  connect?: () => Promise<ReadinessClientLike>;
  inspect?: (client: QueryRunner) => Promise<PrivacySchemaVerificationReport>;
}

/**
 * Fail-closed, strictly read-only startup readiness check.
 *
 * - Runs inside `BEGIN READ ONLY` with bounded lock/statement timeouts.
 * - Never executes DDL and has NO environment-variable bypass.
 * - Throws a clear, credential-safe error if the required Privacy Stage 3A
 *   schema is missing, incompatible, or cannot be verified.
 */
export async function verifyPrivacyStage3AReadiness(
  deps: ReadinessCheckDeps = {}
): Promise<PrivacySchemaVerificationReport> {
  const connect = deps.connect ?? (() => getPool().connect() as Promise<PoolClient>);
  const inspect = deps.inspect ?? inspectPrivacyStage3ASchema;

  let client: ReadinessClientLike | null = null;
  let txStarted = false;
  try {
    client = await connect();
    await client.query('BEGIN READ ONLY');
    txStarted = true;
    await client.query(`SET LOCAL lock_timeout = '${PRIVACY_READINESS_LOCK_TIMEOUT_MS}ms'`);
    await client.query(
      `SET LOCAL statement_timeout = '${PRIVACY_READINESS_STATEMENT_TIMEOUT_MS}ms'`
    );

    const report = await inspect(client);
    await client.query('COMMIT');
    txStarted = false;

    if (!report.verified) {
      const details = report.missing.slice(0, 20).join(', ');
      const suffix =
        report.missing.length > 20 ? ` (+${report.missing.length - 20} more)` : '';
      throw new Error(
        `Privacy Stage 3A schema is missing or incompatible (${details}${suffix}). Automatic startup migration is disabled; run an explicit approved Privacy Stage 3A migration (staging: npm run db:privacy:staging:inspect / migrate / verify; explicitly approved DB: npm run db:migrate:privacy3a) before starting the server.`
      );
    }

    return report;
  } catch (err) {
    if (client && txStarted) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error when connection is broken
      }
    }
    const safeMsg = redactRuntimeDbMessage(err instanceof Error ? err.message : String(err));
    if (safeMsg.includes('Privacy Stage 3A schema is missing or incompatible')) {
      throw new Error(safeMsg);
    }
    throw new Error(
      `Privacy Stage 3A startup readiness check failed (${safeMsg}). Application startup halted safely without running DDL; verify database connectivity and confirm the explicit Privacy Stage 3A migration has been applied.`
    );
  } finally {
    if (client) {
      client.release();
    }
  }
}
