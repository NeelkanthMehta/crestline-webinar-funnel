import {
  getPool,
  normalizePhoneDigits,
  normalizePhoneKey,
  type QueryRunner,
  recordWhatsAppOptOut,
} from './db.ts';

export interface AiSensyConsentImportRecord {
  phone: string;
  consentState: 'verified_opt_in' | 'opted_out' | 'unknown';
  consentAt?: string | null;
  optOutAt?: string | null;
  consentSource?: string | null;
  consentVersion?: string | null;
  consentText?: string | null;
  reason?: string | null;
}

export interface AiSensyReconciliationSummary {
  totalRows: number;
  importedOptIn: number;
  recordedOptOuts: number;
  preservedOptOuts: number;
  skippedUnknown: number;
  invalidPhones: number;
  dryRun: boolean;
}

function normalizeConsentState(rawValue: unknown, rawOptOutValue?: unknown): 'verified_opt_in' | 'opted_out' | 'unknown' {
  const optOutText = String(rawOptOutValue ?? '')
    .trim()
    .toLowerCase();
  if (['true', '1', 'yes', 'y', 'opted_out', 'unsubscribed', 'blocked', 'stop'].includes(optOutText)) {
    return 'opted_out';
  }

  const normalized = String(rawValue ?? '')
    .trim()
    .toLowerCase();
  if (!normalized) return 'unknown';

  if (
    [
      'opted_out',
      'opt_out',
      'unsubscribed',
      'unsubscribe',
      'declined',
      'false',
      'no',
      '0',
      'stop',
      'blocked',
    ].includes(normalized)
  ) {
    return 'opted_out';
  }

  if (['verified_opt_in', 'opted_in', 'opt_in', 'consented', 'true', 'yes', '1'].includes(normalized)) {
    return 'verified_opt_in';
  }

  return 'unknown';
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function parseAiSensyConsentCsv(csvText: string): AiSensyConsentImportRecord[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  if (lines.length < 2) return [];

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const indexOf = (...candidates: string[]) =>
    candidates.map((c) => headers.indexOf(c)).find((idx) => idx >= 0) ?? -1;

  const phoneIdx = indexOf('phone', 'whatsapp_phone', 'whatsapp_number', 'mobile', 'wa_number');
  const statusIdx = indexOf('consent_status', 'status', 'whatsapp_opt_in', 'opt_in', 'consent');
  const optOutIdx = indexOf('opted_out', 'opt_out', 'whatsapp_opt_out', 'unsubscribed');
  const consentAtIdx = indexOf('consent_at', 'opted_in_at', 'timestamp');
  const optOutAtIdx = indexOf('opt_out_at', 'opted_out_at');
  const sourceIdx = indexOf('consent_source', 'source');
  const versionIdx = indexOf('consent_version', 'version');
  const textIdx = indexOf('consent_text', 'wording');
  const reasonIdx = indexOf('reason', 'notes');

  if (phoneIdx < 0) return [];

  const records: AiSensyConsentImportRecord[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]);
    const phone = cells[phoneIdx] || '';
    const statusRaw = statusIdx >= 0 ? cells[statusIdx] : '';
    const optOutRaw = optOutIdx >= 0 ? cells[optOutIdx] : '';
    records.push({
      phone,
      consentState: normalizeConsentState(statusRaw, optOutRaw),
      consentAt: consentAtIdx >= 0 ? cells[consentAtIdx] || null : null,
      optOutAt: optOutAtIdx >= 0 ? cells[optOutAtIdx] || null : null,
      consentSource: sourceIdx >= 0 ? cells[sourceIdx] || null : null,
      consentVersion: versionIdx >= 0 ? cells[versionIdx] || null : null,
      consentText: textIdx >= 0 ? cells[textIdx] || null : null,
      reason: reasonIdx >= 0 ? cells[reasonIdx] || null : null,
    });
  }
  return records;
}

export function normalizeJsonConsentRecords(rawItems: unknown[]): AiSensyConsentImportRecord[] {
  return rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      phone: String(
        item.phone ?? item.whatsapp_phone ?? item.whatsapp_number ?? item.wa_number ?? ''
      ).trim(),
      consentState: normalizeConsentState(
        item.consentState ?? item.consent_status ?? item.status ?? item.whatsapp_opt_in,
        item.opted_out ?? item.opt_out ?? item.whatsapp_opt_out
      ),
      consentAt: typeof item.consentAt === 'string' ? item.consentAt : typeof item.consent_at === 'string' ? item.consent_at : null,
      optOutAt: typeof item.optOutAt === 'string' ? item.optOutAt : typeof item.opt_out_at === 'string' ? item.opt_out_at : null,
      consentSource: typeof item.consentSource === 'string' ? item.consentSource : typeof item.consent_source === 'string' ? item.consent_source : null,
      consentVersion: typeof item.consentVersion === 'string' ? item.consentVersion : typeof item.consent_version === 'string' ? item.consent_version : null,
      consentText: typeof item.consentText === 'string' ? item.consentText : typeof item.consent_text === 'string' ? item.consent_text : null,
      reason: typeof item.reason === 'string' ? item.reason : null,
    }));
}

function safeIsoOrNow(raw: string | null | undefined): string {
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

export async function reconcileAiSensyConsents(
  records: AiSensyConsentImportRecord[],
  options: { dryRun?: boolean } = {},
  runner: QueryRunner = getPool()
): Promise<AiSensyReconciliationSummary> {
  const dryRun = options.dryRun === true;
  const summary: AiSensyReconciliationSummary = {
    totalRows: records.length,
    importedOptIn: 0,
    recordedOptOuts: 0,
    preservedOptOuts: 0,
    skippedUnknown: 0,
    invalidPhones: 0,
    dryRun,
  };

  for (const record of records) {
    const phoneKey = normalizePhoneKey(record.phone);
    if (!phoneKey) {
      summary.invalidPhones += 1;
      continue;
    }

    if (record.consentState === 'unknown') {
      // Never auto-mark unknown existing contacts as opted in.
      summary.skippedUnknown += 1;
      continue;
    }

    const cleanRawPhone =
      record.phone.trim().slice(0, 32) || normalizePhoneDigits(record.phone).slice(0, 32) || phoneKey;

    if (record.consentState === 'opted_out') {
      if (!dryRun) {
        await recordWhatsAppOptOut(
          cleanRawPhone,
          (record.consentSource || 'aisensy_reconciliation').slice(0, 64),
          (record.reason || 'aisensy_export_opt_out').slice(0, 200),
          runner
        );
      }
      summary.recordedOptOuts += 1;
      continue;
    }

    // verified_opt_in: verify against ALL known opt-outs and suppressions first!
    const optOutCheck = await runner.query<{ is_opted_out: boolean }>(
      'SELECT is_opted_out FROM whatsapp_opt_outs WHERE phone_key = $1 LIMIT 1',
      [phoneKey]
    );
    const consentCheck = await runner.query<{
      suppressed: boolean;
      opt_in_status: boolean | null;
      opt_out_at: string | Date | null;
    }>(
      `SELECT suppressed, opt_in_status, opt_out_at
       FROM whatsapp_consents
       WHERE phone_key = $1
       LIMIT 1`,
      [phoneKey]
    );
    const leadOptOutCheck = await runner.query<{ id: number }>(
      `SELECT id
       FROM leads
       WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
         AND (whatsapp_opt_out = TRUE OR COALESCE(whatsapp_suppressed, FALSE) = TRUE)
       LIMIT 1`,
      [phoneKey]
    );

    const existingConsent = consentCheck.rows[0] ?? null;
    const isSuppressed =
      optOutCheck.rows[0]?.is_opted_out === true ||
      Boolean(existingConsent?.suppressed) ||
      Boolean(existingConsent?.opt_out_at && existingConsent.opt_in_status !== true) ||
      Boolean(leadOptOutCheck.rows[0]);

    if (isSuppressed) {
      summary.preservedOptOuts += 1;
      continue;
    }

    if (!dryRun) {
      const consentAt = safeIsoOrNow(record.consentAt);
      const source = (record.consentSource || 'aisensy_reconciliation').slice(0, 64);
      const version = (record.consentVersion || 'aisensy-verified-import-v1').slice(0, 64);
      const text = (
        record.consentText || 'Verified WhatsApp opt-in record reconciled from AiSensy export.'
      ).slice(0, 600);

      await runner.query(
        `INSERT INTO whatsapp_consents (
          phone_key, raw_phone, opt_in_status, consent_at,
          consent_source, consent_version, consent_text, suppressed
        ) VALUES ($1, $2, TRUE, $3::timestamptz, $4, $5, $6, FALSE)
        ON CONFLICT (phone_key) DO UPDATE
        SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
            opt_in_status = TRUE,
            consent_at = COALESCE(whatsapp_consents.consent_at, EXCLUDED.consent_at),
            consent_source = COALESCE(whatsapp_consents.consent_source, EXCLUDED.consent_source),
            consent_version = COALESCE(whatsapp_consents.consent_version, EXCLUDED.consent_version),
            consent_text = COALESCE(whatsapp_consents.consent_text, EXCLUDED.consent_text),
            suppressed = FALSE,
            updated_at = NOW()`,
        [phoneKey, cleanRawPhone, consentAt, source, version, text]
      );

      await runner.query(
        `UPDATE leads
         SET whatsapp_opt_in = TRUE,
             whatsapp_opt_in_at = COALESCE(whatsapp_opt_in_at, $2),
             whatsapp_consent_source = COALESCE(whatsapp_consent_source, $3),
             whatsapp_consent_version = COALESCE(whatsapp_consent_version, $4),
             whatsapp_consent_text = COALESCE(whatsapp_consent_text, $5)
         WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
           AND whatsapp_opt_in IS NULL
           AND COALESCE(whatsapp_opt_out, FALSE) = FALSE
           AND COALESCE(whatsapp_suppressed, FALSE) = FALSE`,
        [phoneKey, consentAt, source, version, text]
      );
    }

    summary.importedOptIn += 1;
  }

  return summary;
}
