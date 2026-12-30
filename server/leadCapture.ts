import crypto from 'crypto';
import type { Request, Response } from 'express';
import { issueLeadBookingAuthToken } from './leadAuth.ts';
import {
  dispatchPersistedOutboundJobById,
  enqueueAndDispatchWhatsAppJob,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from './notificationJobs.ts';
import {
  classifyAgeBracket,
  classifyCityTier,
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  getPool,
  INDIAN_MOBILE_VALIDATION_ERROR,
  normalizePhoneKey,
  normalizeRefId,
  parseBrowserEnv,
  type QueryRunner,
  recordLeadConsentAtCapture,
  sanitizeUtm,
  validateAndNormalizeIndianMobile,
  WHATSAPP_CONSENT_SOURCE,
  WHATSAPP_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION,
  withTransaction,
} from './db.ts';
import {
  acquirePhoneLifecycleLock,
  buildActiveCalBookingSql,
  buildActiveWebinarRegistrationSql,
  buildNormalizedPhoneSql,
  isDownlineTelegramEligible,
  isPgClientLike,
  isPgLockTimeoutError,
  persistDownlineLeadAlertJob,
  scheduleLeadNudgeSequence,
  validateTransactionalJobEligibility,
} from './notificationScheduler.ts';

export interface LeadCaptureTxMetrics {
  lockWaitMs: number;
  lockHoldMs: number;
  txDurationMs: number;
  queriesInTx: number;
  deduplicated: boolean;
  usedFastPath: boolean;
  sqlState: string | null;
}

export interface LeadCaptureDeps {
  runner?: QueryRunner;
  findWhatsAppReferralByPhone?: (rawPhone: string) => Promise<string | null>;
  findMatchingSponsorDownline?: (
    sponsorId: string | null,
    referralPhone: string | null
  ) => Promise<DownlineRecord | null>;
  recordConsent?: typeof recordLeadConsentAtCapture;
  withTransaction?: <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T>;
  dispatchJob?: typeof enqueueAndDispatchWhatsAppJob;
  checkDownlineTelegramEligible?: (
    dl: DownlineRecord,
    runner: QueryRunner
  ) => Promise<{ allowed: boolean; reasonCode: string | null; reasonMessage: string | null }>;
  sendTelegramNotification?: (req: TelegramSendRequest) => Promise<import('./whatsapp.ts').WhatsAppSendResult>;
  scheduleNudges?: (
    lead: Parameters<typeof scheduleLeadNudgeSequence>[0],
    options?: Parameters<typeof scheduleLeadNudgeSequence>[1]
  ) => Promise<number>;
  lookupExistingNudgeAnchor?: (phoneKey: string) => Promise<string | Date | null>;
  getEnv?: () => Record<string, string | undefined>;
  disablePostCommitDispatch?: boolean;
  persistDlAlertJob?: typeof persistDownlineLeadAlertJob;
  dispatchPersistedJob?: typeof dispatchPersistedOutboundJobById;
  onBeforeTxCommit?: (info: { leadId: number; deduplicated: boolean }) => Promise<void>;
  onMetrics?: (metrics: LeadCaptureTxMetrics) => void;
}

/**
 * Lead Capture Handler (mounted on both POST /api/lead and POST /api/leads)
 * Accepts full_name/name, age, gender/sex, city/location, whatsapp_phone/phone,
 * sponsor_id/ref, and referral_phone.
 * Pre-links leads.assigned_downline_id immediately if sponsor_id or referral_phone
 * matches a valid record in `downlines` (sponsor_code, member_id, or whatsapp_phone).
 */
export function createLeadCaptureHandler(deps: LeadCaptureDeps = {}) {
  const findReferralByPhone = deps.findWhatsAppReferralByPhone ?? findWhatsAppReferralByPhone;
  const findSponsorDownline = deps.findMatchingSponsorDownline ?? findMatchingSponsorDownline;
  const recordConsent = deps.recordConsent ?? recordLeadConsentAtCapture;
  const runInTx = deps.withTransaction ?? withTransaction;
  const dispatchJob = deps.dispatchJob;
  const scheduleNudges = deps.scheduleNudges;
  const hasExplicitTxMock = Boolean(deps.withTransaction);

  return async (req: Request, res: Response): Promise<void> => {
    const body = (req.body || {}) as Record<string, unknown>;
    const sessionId =
      typeof body.session_id === 'string' && body.session_id.trim().length > 0
        ? body.session_id.trim().slice(0, 80)
        : `sess_${crypto.randomBytes(16).toString('hex')}`;

    const fullNameRaw = body.full_name ?? body.name;
    const genderRaw = body.gender ?? body.sex;
    const cityRaw = body.city ?? body.location;
    const whatsappPhoneRaw = body.whatsapp_phone ?? body.phone;
    const emailRaw = body.email;
    const referralPhoneRaw = body.referral_phone;

    const name = typeof fullNameRaw === 'string' ? fullNameRaw.trim().slice(0, 120) : '';
    const age =
      typeof body.age === 'number' ? Math.trunc(body.age) : parseInt(String(body.age || ''), 10);
    const sex = typeof genderRaw === 'string' ? genderRaw.trim() : '';
    const location = typeof cityRaw === 'string' ? cityRaw.trim().slice(0, 120) : '';
    const rawPhoneInput = typeof whatsappPhoneRaw === 'string' ? whatsappPhoneRaw.trim().slice(0, 32) : '';
    const phoneValidation = validateAndNormalizeIndianMobile(rawPhoneInput);
    const phone = phoneValidation.valid ? phoneValidation.canonicalDigits : rawPhoneInput;
    const email = typeof emailRaw === 'string' ? emailRaw.trim().slice(0, 180).toLowerCase() : '';
    const whatsappOptIn =
      typeof body.whatsapp_opt_in === 'boolean' ? body.whatsapp_opt_in : null;
    const requestedConsentSource =
      typeof body.whatsapp_consent_source === 'string' && body.whatsapp_consent_source.trim()
        ? body.whatsapp_consent_source.trim().slice(0, 64)
        : whatsappOptIn !== null
          ? WHATSAPP_CONSENT_SOURCE
          : null;
    const requestedConsentVersion =
      typeof body.whatsapp_consent_version === 'string' && body.whatsapp_consent_version.trim()
        ? body.whatsapp_consent_version.trim().slice(0, 64)
        : whatsappOptIn !== null
          ? WHATSAPP_CONSENT_VERSION
          : null;
    const requestedConsentText =
      typeof body.whatsapp_consent_text === 'string' && body.whatsapp_consent_text.trim()
        ? body.whatsapp_consent_text.trim().slice(0, 600)
        : whatsappOptIn !== null
          ? WHATSAPP_CONSENT_TEXT
          : null;

    if (name.length < 2) {
      res.status(400).json({ error: 'Please enter your full name.' });
      return;
    }
    if (!Number.isInteger(age) || age < 18 || age > 99) {
      res.status(400).json({ error: 'Age must be between 18 and 99.' });
      return;
    }
    if (!['Male', 'Female', 'Other'].includes(sex)) {
      res.status(400).json({ error: 'Please select a valid gender.' });
      return;
    }
    if (location.length < 2) {
      res.status(400).json({ error: 'Please enter your city or location.' });
      return;
    }
    if (!phoneValidation.valid) {
      res.status(400).json({ error: INDIAN_MOBILE_VALIDATION_ERROR });
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const primaryRef = normalizeRefId(body.sponsor_id);
    let normalizedRef = primaryRef !== 'DIRECT' ? primaryRef : normalizeRefId(body.ref);
    if (normalizedRef === 'DIRECT') {
      const recoveredWhatsAppRef = await findReferralByPhone(phone);
      if (recoveredWhatsAppRef) {
        normalizedRef = recoveredWhatsAppRef;
      }
    }
    const sponsorId = normalizedRef !== 'DIRECT' ? normalizedRef : null;
    const referralPhone =
      typeof referralPhoneRaw === 'string' && referralPhoneRaw.trim().length > 0
        ? referralPhoneRaw.trim().slice(0, 32)
        : null;

    const utmSource = sanitizeUtm(body.utm_source, 'direct');
    const utmCampaign = sanitizeUtm(body.utm_campaign, 'unassigned');
    const utmContent = sanitizeUtm(body.utm_content, 'default');
    const ageBracket = classifyAgeBracket(age);
    const cityTier = classifyCityTier(location);
    const now = new Date().toISOString();

    // Direct Downline Override: pre-link assigned_downline_id immediately if sponsor_id or referral_phone matches `downlines`
    const matchedSponsor = await findSponsorDownline(sponsorId, referralPhone);
    const assignedDownlineId = matchedSponsor ? matchedSponsor.id : null;
    const assignedDownlineSlot = matchedSponsor ? matchedSponsor.slot_number : null;
    const assignmentSource = matchedSponsor ? 'sponsor_lock' : null;

    const uaHeader = String(req.headers['user-agent'] || '');
    const { browser_env, browser_group } = parseBrowserEnv(uaHeader);
    const phoneKeyForJourney = normalizePhoneKey(phone);

    // Pre-resolve explicit injected anchor lookup (if provided by tests).
    let injectedPriorAnchorIso: string | null = null;
    if (phoneKeyForJourney && deps.lookupExistingNudgeAnchor) {
      const priorAnchor = await deps.lookupExistingNudgeAnchor(phoneKeyForJourney);
      if (priorAnchor) {
        const parsedPrior = new Date(priorAnchor);
        if (!Number.isNaN(parsedPrior.getTime())) {
          injectedPriorAnchorIso = parsedPrior.toISOString();
        }
      }
    }

    interface ExistingJourneyLeadRow {
      id: number;
      email: string | null;
      ref_id: string;
      sponsor_id: string | null;
      referral_phone: string | null;
      assigned_downline_id: number | null;
      assignment_source: string | null;
      assigned_sponsor_code?: string | null;
      booking_status: string;
      created_at: string;
      nudge_anchor_at: string | Date | null;
      nudge_cancelled_at: string | Date | null;
      booking_cancelled_at: string | Date | null;
      whatsapp_opt_in: boolean | null;
      whatsapp_opt_in_at: string | null;
      whatsapp_consent_source: string | null;
      whatsapp_consent_version: string | null;
      whatsapp_consent_text: string | null;
      whatsapp_opt_out: boolean;
      whatsapp_opt_out_at: string | null;
      whatsapp_suppressed: boolean;
      has_active_booking?: boolean;
    }

    const useDefaultConsent = !deps.recordConsent || deps.recordConsent === recordLeadConsentAtCapture;
    const txStartMs = Date.now();
    let lockWaitMs = 0;
    let lockAcquiredAtMs: number | null = null;
    let queriesInTx = 0;
    let usedFastPath = false;

    let txOutcome: {
      leadId: number;
      deduplicated: boolean;
      consentUpgradedToOptIn: boolean;
      sponsorConflict: boolean;
      hasActiveBooking: boolean;
      anchorIso: string;
      effectiveRef: string;
      effectiveSponsorId: string | null;
      effectiveReferralPhone: string | null;
      effectiveAssignedDownlineId: number | null;
      effectiveAssignedSponsorCode: string | null;
      effectiveAssignmentSource: string | null;
      effectiveEmail: string | null;
      nudgeEligible: boolean;
      persistedDlAlertJob: WhatsAppOutboundJobRow | null;
      consentResolution: Awaited<ReturnType<typeof recordLeadConsentAtCapture>>;
    };

    try {
      txOutcome = await runInTx(async (rawClient) => {
        const client: QueryRunner = {
          query: (text, params) => {
            queriesInTx += 1;
            return rawClient.query(text, params);
          },
        };
        const isRealPg = isPgClientLike(rawClient);

        // Serialize concurrent submissions for the same normalized phone across both same-session
        // and cross-session requests (including missing/empty session_id fallback) with a bounded
        // transaction-scoped lock timeout and zero deadlock risk (single lock per phone).
        if (phoneKeyForJourney) {
          const lockT0 = Date.now();
          await acquirePhoneLifecycleLock(client, phoneKeyForJourney);
          lockAcquiredAtMs = Date.now();
          lockWaitMs = lockAcquiredAtMs - lockT0;
        }

        const activeCalSqlL = buildActiveCalBookingSql('l');
        const activeCalSqlLb = buildActiveCalBookingSql('l_b');
        const activeWrSql = buildActiveWebinarRegistrationSql('wr', 'l_wr');
        const normLeadPhoneSqlL = buildNormalizedPhoneSql('l.phone');
        const normWrPhoneSql = buildNormalizedPhoneSql('wr.phone');
        const normLbPhoneSql = buildNormalizedPhoneSql('l_b.phone');

        let consentResolution: Awaited<ReturnType<typeof recordLeadConsentAtCapture>>;
        let existingJourneyLead: ExistingJourneyLeadRow | null = null;
        let phoneHasActiveCurrentBooking = false;
        let priorAnchorFromDb: string | Date | null = null;

        if (isRealPg && useDefaultConsent && phoneKeyForJourney) {
          // Real PostgreSQL fast path: combine consent reads, existing-journey lookup,
          // phone-wide active booking check, and prior 72h nudge anchor lookup into a
          // single round trip while holding the normalized-phone advisory lock.
          usedFastPath = true;
          interface CombinedSnapshotRow {
            consent_row: {
              phone_key: string;
              raw_phone: string;
              opt_in_status: boolean | null;
              consent_at: string | Date | null;
              consent_source: string | null;
              consent_version: string | null;
              consent_text: string | null;
              opt_out_at: string | Date | null;
              suppressed: boolean;
              suppression_reason: string | null;
              suppressed_at: string | Date | null;
            } | null;
            opt_out_row: {
              is_opted_out: boolean;
              opted_out_at: string;
            } | null;
            legacy_opt_out_row: {
              whatsapp_opt_out_at: string | null;
            } | null;
            existing_journey_row: ExistingJourneyLeadRow | null;
            has_active_phone_booking: boolean;
            prior_anchor_at: string | Date | null;
          }

          const snapRes = await client.query<CombinedSnapshotRow>(
            `SELECT
               (
                 SELECT row_to_json(c) FROM (
                   SELECT phone_key, raw_phone, opt_in_status, consent_at, consent_source,
                          consent_version, consent_text, opt_out_at, suppressed,
                          suppression_reason, suppressed_at
                   FROM whatsapp_consents
                   WHERE phone_key = $1
                   LIMIT 1
                 ) c
               ) AS consent_row,
               (
                 SELECT row_to_json(o) FROM (
                   SELECT is_opted_out, opted_out_at
                   FROM whatsapp_opt_outs
                   WHERE phone_key = $1 AND is_opted_out = TRUE
                   LIMIT 1
                 ) o
               ) AS opt_out_row,
               (
                 SELECT row_to_json(lo) FROM (
                   SELECT whatsapp_opt_out_at
                   FROM leads
                   WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
                     AND (whatsapp_opt_out = TRUE OR whatsapp_suppressed = TRUE)
                   ORDER BY id DESC
                   LIMIT 1
                 ) lo
               ) AS legacy_opt_out_row,
               (
                 SELECT row_to_json(ej) FROM (
                   SELECT l.id, l.email, l.ref_id, l.sponsor_id, l.referral_phone,
                          l.assigned_downline_id, l.assignment_source, l.booking_status,
                          l.created_at, l.nudge_anchor_at, l.nudge_cancelled_at, l.booking_cancelled_at,
                          l.whatsapp_opt_in, l.whatsapp_opt_in_at, l.whatsapp_consent_source,
                          l.whatsapp_consent_version, l.whatsapp_consent_text,
                          l.whatsapp_opt_out, l.whatsapp_opt_out_at,
                          COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed,
                          d.sponsor_code AS assigned_sponsor_code,
                          (
                            ${activeCalSqlL}
                            OR EXISTS (
                              SELECT 1 FROM webinar_registrations wr
                              LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                              WHERE wr.lead_id = l.id
                                AND ${activeWrSql}
                            )
                          ) AS has_active_booking
                   FROM leads l
                   LEFT JOIN downlines d ON d.id = l.assigned_downline_id
                   WHERE l.session_id = $2
                     AND ${normLeadPhoneSqlL} = $1
                     AND (
                       (
                         l.booking_status = 'lead'
                         AND l.nudge_cancelled_at IS NULL
                         AND l.booking_cancelled_at IS NULL
                         AND COALESCE(l.nudge_anchor_at, l.created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
                       )
                       OR ${activeCalSqlL}
                       OR EXISTS (
                         SELECT 1 FROM webinar_registrations wr
                         LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                         WHERE wr.lead_id = l.id
                           AND ${activeWrSql}
                       )
                     )
                   ORDER BY l.id DESC
                   LIMIT 1
                 ) ej
               ) AS existing_journey_row,
               (
                 EXISTS (
                   SELECT 1 FROM webinar_registrations wr
                   LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                   WHERE ${normWrPhoneSql} = $1
                     AND ${activeWrSql}
                 )
                 OR EXISTS (
                   SELECT 1 FROM leads l_b
                   WHERE ${normLbPhoneSql} = $1
                     AND ${activeCalSqlLb}
                 )
               ) AS has_active_phone_booking,
               (
                 SELECT COALESCE(nudge_anchor_at, created_at::timestamptz)
                 FROM leads
                 WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
                   AND booking_status = 'lead'
                   AND nudge_cancelled_at IS NULL
                   AND booking_cancelled_at IS NULL
                   AND COALESCE(nudge_anchor_at, created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
                 ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC
                 LIMIT 1
               ) AS prior_anchor_at`,
            [phoneKeyForJourney, sessionId]
          );

          const snap = snapRes.rows[0];
          const existingConsent = snap?.consent_row ?? null;
          const activeOptOutRow = snap?.opt_out_row ?? null;
          const legacyOptOutLead = snap?.legacy_opt_out_row ?? null;
          existingJourneyLead = snap?.existing_journey_row ?? null;
          phoneHasActiveCurrentBooking = Boolean(snap?.has_active_phone_booking);
          priorAnchorFromDb = snap?.prior_anchor_at ?? null;

          const cleanRawPhone = phone.trim().slice(0, 32);
          const cleanSource = (requestedConsentSource || WHATSAPP_CONSENT_SOURCE).trim().slice(0, 64);
          const cleanVersion = (requestedConsentVersion || WHATSAPP_CONSENT_VERSION).trim().slice(0, 64);
          const cleanText = (requestedConsentText || WHATSAPP_CONSENT_TEXT).trim().slice(0, 600);
          const isAlreadySuppressed =
            Boolean(activeOptOutRow?.is_opted_out) ||
            Boolean(existingConsent?.suppressed) ||
            Boolean(legacyOptOutLead);

          if (isAlreadySuppressed) {
            const priorOptOutAt =
              activeOptOutRow?.opted_out_at ||
              (existingConsent?.opt_out_at ? new Date(existingConsent.opt_out_at).toISOString() : null) ||
              legacyOptOutLead?.whatsapp_opt_out_at ||
              now;
            if (!existingConsent || existingConsent.suppressed !== true || existingConsent.opt_in_status !== false) {
              await client.query(
                `INSERT INTO whatsapp_consents (
                  phone_key, raw_phone, opt_in_status, opt_out_at, suppressed, suppression_reason, suppressed_at
                ) VALUES ($1, $2, FALSE, $3::timestamptz, TRUE, 'preserved_prior_opt_out', $3::timestamptz)
                ON CONFLICT (phone_key) DO UPDATE
                SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
                    opt_in_status = FALSE,
                    opt_out_at = COALESCE(whatsapp_consents.opt_out_at, EXCLUDED.opt_out_at),
                    suppressed = TRUE,
                    updated_at = NOW()`,
                [phoneKeyForJourney, cleanRawPhone || phoneKeyForJourney, priorOptOutAt]
              );
            }
            consentResolution = {
              phoneKey: phoneKeyForJourney,
              effectiveOptIn: false,
              effectiveOptInAt: null,
              consentSource:
                whatsappOptIn !== null ? cleanSource : existingConsent?.consent_source ?? null,
              consentVersion:
                whatsappOptIn !== null ? cleanVersion : existingConsent?.consent_version ?? null,
              consentText:
                whatsappOptIn !== null ? cleanText : existingConsent?.consent_text ?? null,
              effectiveOptOut: true,
              effectiveOptOutAt: priorOptOutAt,
              suppressed: true,
              preservedPriorOptOut: true,
            };
          } else if (whatsappOptIn === true) {
            const consentAlreadyMatches =
              existingConsent?.opt_in_status === true &&
              existingConsent.suppressed === false &&
              existingConsent.consent_source === cleanSource &&
              existingConsent.consent_version === cleanVersion &&
              existingConsent.consent_text === cleanText &&
              existingConsent.consent_at !== null;
            if (!consentAlreadyMatches) {
              await client.query(
                `INSERT INTO whatsapp_consents (
                  phone_key, raw_phone, opt_in_status, consent_at,
                  consent_source, consent_version, consent_text, suppressed
                ) VALUES ($1, $2, TRUE, $3::timestamptz, $4, $5, $6, FALSE)
                ON CONFLICT (phone_key) DO UPDATE
                SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
                    opt_in_status = TRUE,
                    consent_at = EXCLUDED.consent_at,
                    consent_source = EXCLUDED.consent_source,
                    consent_version = EXCLUDED.consent_version,
                    consent_text = EXCLUDED.consent_text,
                    suppressed = FALSE,
                    updated_at = NOW()`,
                [phoneKeyForJourney, cleanRawPhone || phoneKeyForJourney, now, cleanSource, cleanVersion, cleanText]
              );
            }
            consentResolution = {
              phoneKey: phoneKeyForJourney,
              effectiveOptIn: true,
              effectiveOptInAt: consentAlreadyMatches
                ? new Date(existingConsent!.consent_at!).toISOString()
                : now,
              consentSource: cleanSource,
              consentVersion: cleanVersion,
              consentText: cleanText,
              effectiveOptOut: false,
              effectiveOptOutAt: null,
              suppressed: false,
              preservedPriorOptOut: false,
            };
          } else if (whatsappOptIn === false) {
            const consentAlreadyMatches =
              existingConsent?.opt_in_status === false &&
              existingConsent.suppressed === false &&
              existingConsent.consent_source === cleanSource &&
              existingConsent.consent_version === cleanVersion &&
              existingConsent.consent_text === cleanText;
            if (!consentAlreadyMatches) {
              await client.query(
                `INSERT INTO whatsapp_consents (
                  phone_key, raw_phone, opt_in_status, consent_at,
                  consent_source, consent_version, consent_text, suppressed
                ) VALUES ($1, $2, FALSE, NULL, $3, $4, $5, FALSE)
                ON CONFLICT (phone_key) DO UPDATE
                SET raw_phone = CASE WHEN EXCLUDED.raw_phone <> '' THEN EXCLUDED.raw_phone ELSE whatsapp_consents.raw_phone END,
                    opt_in_status = FALSE,
                    consent_source = EXCLUDED.consent_source,
                    consent_version = EXCLUDED.consent_version,
                    consent_text = EXCLUDED.consent_text,
                    suppressed = FALSE,
                    updated_at = NOW()`,
                [phoneKeyForJourney, cleanRawPhone || phoneKeyForJourney, cleanSource, cleanVersion, cleanText]
              );
            }
            consentResolution = {
              phoneKey: phoneKeyForJourney,
              effectiveOptIn: false,
              effectiveOptInAt: null,
              consentSource: cleanSource,
              consentVersion: cleanVersion,
              consentText: cleanText,
              effectiveOptOut: false,
              effectiveOptOutAt: null,
              suppressed: false,
              preservedPriorOptOut: false,
            };
          } else {
            const existingOptInAtIso = existingConsent?.consent_at
              ? new Date(existingConsent.consent_at).toISOString()
              : null;
            consentResolution = {
              phoneKey: phoneKeyForJourney,
              effectiveOptIn: existingConsent?.opt_in_status ?? null,
              effectiveOptInAt: existingConsent?.opt_in_status === true ? existingOptInAtIso : null,
              consentSource: existingConsent?.consent_source ?? null,
              consentVersion: existingConsent?.consent_version ?? null,
              consentText: existingConsent?.consent_text ?? null,
              effectiveOptOut: false,
              effectiveOptOutAt: null,
              suppressed: false,
              preservedPriorOptOut: false,
            };
          }
        } else {
          // Standard path for custom DI mocks / unit tests using regex SQL runners.
          consentResolution = await recordConsent(
            {
              rawPhone: phone,
              optInRequested: whatsappOptIn,
              consentSource: requestedConsentSource,
              consentVersion: requestedConsentVersion,
              consentText: requestedConsentText,
              now,
            },
            client
          );

          // Check for an existing lead in the same logical funnel journey (same session_id + normalized phone)
          // under approved Option C policy (no arbitrary 24-hour reuse threshold):
          // - Its existing nudge journey remains active under the established 72-hour lifecycle; OR
          // - It has an active, valid booking (including pending_schedule Webinar.gg or confirmed
          //   Cal.id awaiting scheduling resolution).
          // Expired/cancelled journeys and stale historical bookings are NOT reused.
          if (phoneKeyForJourney) {
            const existingRes = await client.query<ExistingJourneyLeadRow>(
              `SELECT l.id, l.email, l.ref_id, l.sponsor_id, l.referral_phone,
                      l.assigned_downline_id, l.assignment_source, l.booking_status,
                      l.created_at, l.nudge_anchor_at, l.nudge_cancelled_at, l.booking_cancelled_at,
                      l.whatsapp_opt_in, l.whatsapp_opt_in_at, l.whatsapp_consent_source,
                      l.whatsapp_consent_version, l.whatsapp_consent_text,
                      l.whatsapp_opt_out, l.whatsapp_opt_out_at,
                      COALESCE(l.whatsapp_suppressed, FALSE) AS whatsapp_suppressed,
                      d.sponsor_code AS assigned_sponsor_code,
                      (
                        ${activeCalSqlL}
                        OR EXISTS (
                          SELECT 1 FROM webinar_registrations wr
                          LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                          WHERE wr.lead_id = l.id
                            AND ${activeWrSql}
                        )
                      ) AS has_active_booking
               FROM leads l
               LEFT JOIN downlines d ON d.id = l.assigned_downline_id
               WHERE l.session_id = $1
                 AND ${normLeadPhoneSqlL} = $2
                 AND (
                   (
                     l.booking_status = 'lead'
                     AND l.nudge_cancelled_at IS NULL
                     AND l.booking_cancelled_at IS NULL
                     AND COALESCE(l.nudge_anchor_at, l.created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
                   )
                   OR ${activeCalSqlL}
                   OR EXISTS (
                     SELECT 1 FROM webinar_registrations wr
                     LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                     WHERE wr.lead_id = l.id
                       AND ${activeWrSql}
                   )
                 )
               ORDER BY l.id DESC
               LIMIT 1`,
              [sessionId, phoneKeyForJourney]
            );
            existingJourneyLead = existingRes.rows[0] ?? null;
          }
        }

        if (existingJourneyLead) {
          const incomingRefDiffers =
            sponsorId !== null &&
            existingJourneyLead.sponsor_id !== null &&
            sponsorId.toUpperCase() !== existingJourneyLead.sponsor_id.toUpperCase();
          const incomingAddsSponsor =
            sponsorId !== null && existingJourneyLead.sponsor_id === null;
          const incomingRefPhoneDiffers =
            referralPhone !== null &&
            existingJourneyLead.referral_phone !== null &&
            normalizePhoneKey(referralPhone) !==
              normalizePhoneKey(existingJourneyLead.referral_phone);
          const sponsorConflict =
            incomingRefDiffers || incomingAddsSponsor || incomingRefPhoneDiffers;

          if (sponsorConflict) {
            console.warn(
              `[LeadCapture] Duplicate journey submission for lead=${existingJourneyLead.id} carried conflicting sponsor attribution; preserving existing attribution.`
            );
          }

          // Preserve original consent evidence, opt-out/suppression, anchor timestamp, and sponsor routing.
          // Only fill missing email and reflect newly verified opt-out or explicit withdrawal (or fresh opt-in
          // when never opted out/suppressed).
          let finalOptIn =
            whatsappOptIn === null && consentResolution.effectiveOptIn === false
              ? false
              : existingJourneyLead.whatsapp_opt_in;
          let finalOptOut = Boolean(
            existingJourneyLead.whatsapp_opt_out || consentResolution.effectiveOptOut
          );
          let finalSuppressed = Boolean(
            existingJourneyLead.whatsapp_suppressed || consentResolution.suppressed
          );
          let finalConsentSource = existingJourneyLead.whatsapp_consent_source;
          let finalConsentVersion = existingJourneyLead.whatsapp_consent_version;

          let consentUpgradedToOptIn = false;
          if (consentResolution.effectiveOptOut || consentResolution.suppressed) {
            finalOptIn = false;
            finalOptOut = true;
            finalSuppressed = true;
            finalConsentSource =
              consentResolution.consentSource ?? existingJourneyLead.whatsapp_consent_source;
            finalConsentVersion =
              consentResolution.consentVersion ?? existingJourneyLead.whatsapp_consent_version;
            await client.query(
              `UPDATE leads
               SET whatsapp_opt_in = FALSE,
                   whatsapp_opt_out = TRUE,
                   whatsapp_opt_out_at = COALESCE(whatsapp_opt_out_at, $2),
                   whatsapp_suppressed = TRUE,
                   email = COALESCE(NULLIF(email, ''), NULLIF($3, '')),
                   last_meaningful_interaction_at = GREATEST(COALESCE(last_meaningful_interaction_at, $4::timestamptz), $4::timestamptz)
               WHERE id = $1`,
              [
                existingJourneyLead.id,
                consentResolution.effectiveOptOutAt || now,
                email,
                now,
              ]
            );
          } else if (whatsappOptIn === false) {
            finalOptIn = false;
            finalConsentSource = consentResolution.consentSource;
            finalConsentVersion = consentResolution.consentVersion;
            await client.query(
              `UPDATE leads
               SET whatsapp_opt_in = FALSE,
                   whatsapp_consent_source = COALESCE($2, whatsapp_consent_source),
                   whatsapp_consent_version = COALESCE($3, whatsapp_consent_version),
                   whatsapp_consent_text = COALESCE($4, whatsapp_consent_text),
                   email = COALESCE(NULLIF(email, ''), NULLIF($5, '')),
                   last_meaningful_interaction_at = GREATEST(COALESCE(last_meaningful_interaction_at, $6::timestamptz), $6::timestamptz)
               WHERE id = $1`,
              [
                existingJourneyLead.id,
                consentResolution.consentSource,
                consentResolution.consentVersion,
                consentResolution.consentText,
                email,
                now,
              ]
            );
          } else if (
            whatsappOptIn === true &&
            existingJourneyLead.whatsapp_opt_in !== true &&
            !existingJourneyLead.whatsapp_opt_out &&
            !existingJourneyLead.whatsapp_suppressed
          ) {
            finalOptIn = true;
            consentUpgradedToOptIn = true;
            finalConsentSource = consentResolution.consentSource;
            finalConsentVersion = consentResolution.consentVersion;
            await client.query(
              `UPDATE leads
               SET whatsapp_opt_in = TRUE,
                   whatsapp_opt_in_at = COALESCE(whatsapp_opt_in_at, $2),
                   whatsapp_consent_source = $3,
                   whatsapp_consent_version = $4,
                   whatsapp_consent_text = $5,
                   email = COALESCE(NULLIF(email, ''), NULLIF($6, '')),
                   last_meaningful_interaction_at = GREATEST(COALESCE(last_meaningful_interaction_at, $7::timestamptz), $7::timestamptz)
               WHERE id = $1`,
              [
                existingJourneyLead.id,
                consentResolution.effectiveOptInAt || now,
                consentResolution.consentSource,
                consentResolution.consentVersion,
                consentResolution.consentText,
                email,
                now,
              ]
            );
          } else if (email && !existingJourneyLead.email) {
            await client.query(
              `UPDATE leads
               SET email = COALESCE(NULLIF(email, ''), NULLIF($2, '')),
                   last_meaningful_interaction_at = GREATEST(COALESCE(last_meaningful_interaction_at, $3::timestamptz), $3::timestamptz)
               WHERE id = $1`,
              [existingJourneyLead.id, email, now]
            );
          }

          const anchorRaw = existingJourneyLead.nudge_anchor_at || existingJourneyLead.created_at;
          const parsedAnchor = new Date(anchorRaw);
          const existingAnchorIso = Number.isNaN(parsedAnchor.getTime())
            ? now
            : parsedAnchor.toISOString();
          const hasActiveBooking = Boolean(existingJourneyLead.has_active_booking);
          const nudgeEligible =
            !hasActiveBooking &&
            existingJourneyLead.booking_status === 'lead' &&
            !existingJourneyLead.nudge_cancelled_at &&
            !existingJourneyLead.booking_cancelled_at &&
            finalOptIn === true &&
            !finalOptOut &&
            !finalSuppressed;

          // D-1: schedule nudges INSIDE the transaction under the phone advisory lock
          // when consent upgrades to opt-in so a concurrent booking cannot race past it.
          if (
            nudgeEligible &&
            consentUpgradedToOptIn &&
            (scheduleNudges || (!hasExplicitTxMock && (process.env.DATABASE_URL || '').trim()))
          ) {
            const nudgeRunner = scheduleNudges ?? scheduleLeadNudgeSequence;
            await nudgeRunner(
              {
                id: existingJourneyLead.id,
                name,
                phone,
                refId: existingJourneyLead.ref_id,
                anchorAt: existingAnchorIso,
                whatsappOptIn: finalOptIn,
                whatsappOptOut: finalOptOut,
                whatsappSuppressed: finalSuppressed,
              },
              { runner: client, lockAlreadyHeld: true, useBatchInsert: isRealPg }
            );
          }

          return {
            leadId: existingJourneyLead.id,
            deduplicated: true,
            consentUpgradedToOptIn,
            sponsorConflict,
            hasActiveBooking,
            anchorIso: existingAnchorIso,
            effectiveRef: existingJourneyLead.ref_id,
            effectiveSponsorId: existingJourneyLead.sponsor_id,
            effectiveReferralPhone: existingJourneyLead.referral_phone,
            effectiveAssignedDownlineId: existingJourneyLead.assigned_downline_id,
            effectiveAssignedSponsorCode: existingJourneyLead.assigned_sponsor_code ?? null,
            effectiveAssignmentSource: existingJourneyLead.assignment_source,
            effectiveEmail: existingJourneyLead.email || email || null,
            nudgeEligible,
            persistedDlAlertJob: null,
            consentResolution: {
              ...consentResolution,
              effectiveOptIn: finalOptIn,
              effectiveOptOut: finalOptOut,
              suppressed: finalSuppressed,
              consentSource: finalConsentSource,
              consentVersion: finalConsentVersion,
            },
          };
        }

        // Standard-path active booking & prior anchor lookups (fast path already fetched them).
        if (!(isRealPg && useDefaultConsent && phoneKeyForJourney)) {
          if (phoneKeyForJourney) {
            const activeRes = await client.query<{ id: number }>(
              `SELECT id FROM (
                 SELECT wr.id
                 FROM webinar_registrations wr
                 LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
                 WHERE ${normWrPhoneSql} = $1
                   AND ${activeWrSql}
                 UNION ALL
                 SELECT l_b.id
                 FROM leads l_b
                 WHERE ${normLbPhoneSql} = $1
                   AND ${activeCalSqlLb}
               ) active_bookings
               LIMIT 1`,
              [phoneKeyForJourney]
            );
            phoneHasActiveCurrentBooking = (activeRes.rowCount ?? activeRes.rows.length) > 0;
          }

          if (phoneKeyForJourney && !phoneHasActiveCurrentBooking) {
            try {
              const existingAnchorRes = await client.query<{ anchor_at: string | Date | null }>(
                `SELECT COALESCE(nudge_anchor_at, created_at::timestamptz) AS anchor_at
                 FROM leads
                 WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
                   AND booking_status = 'lead'
                   AND nudge_cancelled_at IS NULL
                   AND booking_cancelled_at IS NULL
                   AND COALESCE(nudge_anchor_at, created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
                 ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC
                 LIMIT 1`,
                [phoneKeyForJourney]
              );
              priorAnchorFromDb = existingAnchorRes.rows[0]?.anchor_at ?? null;
            } catch {
              priorAnchorFromDb = null;
            }
          }
        }

        // Preserve the original qualifying event timestamp across open unbooked submissions within 72h,
        // and prevent scheduling a second overlapping nudge sequence for the same phone within that window.
        let preservedAnchorIso = injectedPriorAnchorIso ?? now;
        let hasOverlappingOpenNudgeWindow = false;
        if (phoneKeyForJourney && !phoneHasActiveCurrentBooking && priorAnchorFromDb) {
          hasOverlappingOpenNudgeWindow = true;
          if (!injectedPriorAnchorIso) {
            const parsedPrior = new Date(priorAnchorFromDb);
            if (!Number.isNaN(parsedPrior.getTime())) {
              preservedAnchorIso = parsedPrior.toISOString();
            }
          }
        }

        let createdId: number;
        if (isRealPg) {
          // Real PostgreSQL fast path: upsert funnel_sessions, insert leads, and insert
          // form_submit telemetry_events atomically in a single round trip via writable CTEs.
          const insertRes = await client.query<{ id: number }>(
            `WITH upsert_session AS (
               INSERT INTO funnel_sessions (
                 session_id, utm_source, utm_campaign, utm_content, ref_id,
                 browser_env, browser_group, user_agent, created_at
               ) VALUES ($1, $16, $17, $18, $10, $30, $31, $32, $19)
               ON CONFLICT (session_id) DO UPDATE
               SET ref_id = CASE
                 WHEN funnel_sessions.ref_id = 'DIRECT' AND EXCLUDED.ref_id <> 'DIRECT' THEN EXCLUDED.ref_id
                 ELSE funnel_sessions.ref_id
               END
               RETURNING session_id
             ),
             inserted_lead AS (
               INSERT INTO leads (
                 session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
                 ref_id, sponsor_id, referral_phone, assigned_downline_id, downline_slot,
                 assignment_source, downline_counted,
                 utm_source, utm_campaign, utm_content, booking_status, created_at,
                 whatsapp_opt_in, whatsapp_opt_in_at,
                 whatsapp_consent_source, whatsapp_consent_version, whatsapp_consent_text,
                 whatsapp_opt_out, whatsapp_opt_out_at, whatsapp_suppressed, nudge_anchor_at,
                 last_meaningful_interaction_at
               )
               SELECT
                 $1, $2, $3, $4, $5, $6, $7, $8, $9,
                 $10, $11, $12, $13, $14,
                 $15, 0,
                 $16, $17, $18, 'lead', $19,
                 $20, $21,
                 $22, $23, $24,
                 $25, $26, $27, $28::timestamptz,
                 $29::timestamptz
               FROM upsert_session
               RETURNING id
             ),
             inserted_tel AS (
               INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
               SELECT $1, id, 'form_submit', $19 FROM inserted_lead
               ON CONFLICT (session_id, event_type) DO NOTHING
               RETURNING id
             )
             SELECT id FROM inserted_lead`,
            [
              sessionId,
              name,
              age,
              ageBracket,
              sex,
              location,
              cityTier,
              phone,
              email || null,
              normalizedRef,
              sponsorId,
              referralPhone,
              assignedDownlineId,
              assignedDownlineSlot,
              assignmentSource,
              utmSource,
              utmCampaign,
              utmContent,
              now,
              consentResolution.effectiveOptIn,
              consentResolution.effectiveOptInAt,
              consentResolution.consentSource,
              consentResolution.consentVersion,
              consentResolution.consentText,
              consentResolution.effectiveOptOut,
              consentResolution.effectiveOptOutAt,
              consentResolution.suppressed,
              preservedAnchorIso,
              now,
              browser_env,
              browser_group,
              uaHeader.slice(0, 400),
            ]
          );
          createdId = insertRes.rows[0].id;
        } else {
          await client.query(
            `INSERT INTO funnel_sessions (
              session_id, utm_source, utm_campaign, utm_content, ref_id,
              browser_env, browser_group, user_agent, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (session_id) DO UPDATE
            SET ref_id = CASE
              WHEN funnel_sessions.ref_id = 'DIRECT' AND EXCLUDED.ref_id <> 'DIRECT' THEN EXCLUDED.ref_id
              ELSE funnel_sessions.ref_id
            END`,
            [
              sessionId,
              utmSource,
              utmCampaign,
              utmContent,
              normalizedRef,
              browser_env,
              browser_group,
              uaHeader.slice(0, 400),
              now,
            ]
          );

          const insertRes = await client.query<{ id: number }>(
            `INSERT INTO leads (
              session_id, name, age, age_bracket, sex, location, city_tier, phone, email,
              ref_id, sponsor_id, referral_phone, assigned_downline_id, downline_slot,
              assignment_source, downline_counted,
              utm_source, utm_campaign, utm_content, booking_status, created_at,
              whatsapp_opt_in, whatsapp_opt_in_at,
              whatsapp_consent_source, whatsapp_consent_version, whatsapp_consent_text,
              whatsapp_opt_out, whatsapp_opt_out_at, whatsapp_suppressed, nudge_anchor_at,
              last_meaningful_interaction_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 0, $16, $17, $18, 'lead', $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::timestamptz, $29::timestamptz)
            RETURNING id`,
            [
              sessionId,
              name,
              age,
              ageBracket,
              sex,
              location,
              cityTier,
              phone,
              email || null,
              normalizedRef,
              sponsorId,
              referralPhone,
              assignedDownlineId,
              assignedDownlineSlot,
              assignmentSource,
              utmSource,
              utmCampaign,
              utmContent,
              now,
              consentResolution.effectiveOptIn,
              consentResolution.effectiveOptInAt,
              consentResolution.consentSource,
              consentResolution.consentVersion,
              consentResolution.consentText,
              consentResolution.effectiveOptOut,
              consentResolution.effectiveOptOutAt,
              consentResolution.suppressed,
              preservedAnchorIso,
              now,
            ]
          );

          createdId = insertRes.rows[0].id;

          await client.query(
            `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
             VALUES ($1, $2, 'form_submit', $3)
             ON CONFLICT (session_id, event_type) DO NOTHING`,
            [sessionId, createdId, now]
          );
        }

        const nudgeEligible =
          !phoneHasActiveCurrentBooking &&
          !hasOverlappingOpenNudgeWindow &&
          consentResolution.effectiveOptIn === true &&
          !consentResolution.effectiveOptOut &&
          !consentResolution.suppressed;

        // D-1: schedule nudge jobs atomically inside the SAME transaction while holding
        // the normalized-phone advisory lock, eliminating the post-commit fire-and-forget
        // race against concurrent booking confirmations and cancellations.
        if (
          nudgeEligible &&
          (scheduleNudges || (!hasExplicitTxMock && (process.env.DATABASE_URL || '').trim()))
        ) {
          const nudgeRunner = scheduleNudges ?? scheduleLeadNudgeSequence;
          await nudgeRunner(
            {
              id: createdId,
              name,
              phone,
              refId: normalizedRef,
              anchorAt: preservedAnchorIso,
              whatsappOptIn: consentResolution.effectiveOptIn,
              whatsappOptOut: consentResolution.effectiveOptOut,
              whatsappSuppressed: consentResolution.suppressed,
            },
            { runner: client, lockAlreadyHeld: true, useBatchInsert: isRealPg, env: deps.getEnv?.() }
          );
        }

        // P0-D.4.1: persist durable `downline_lead_alert` job inside the SAME transaction
        // that commits the lead (zero external HTTP calls inside tx; failure rolls back lead).
        let persistedDlAlertJob: WhatsAppOutboundJobRow | null = null;
        const shouldPersistDlAlertInTx =
          Boolean(matchedSponsor?.is_active) &&
          !dispatchJob &&
          (Boolean(deps.persistDlAlertJob) ||
            Boolean(deps.checkDownlineTelegramEligible) ||
            Boolean(deps.runner) ||
            isRealPg ||
            (!hasExplicitTxMock && Boolean((process.env.DATABASE_URL || '').trim())));

        if (shouldPersistDlAlertInTx && matchedSponsor) {
          const persistFn = deps.persistDlAlertJob ?? persistDownlineLeadAlertJob;
          persistedDlAlertJob = await persistFn(
            {
              leadId: createdId,
              leadName: name,
              age,
              location,
              downline: matchedSponsor,
            },
            client,
            {
              checkDownlineTelegramEligible: deps.checkDownlineTelegramEligible,
              getEnv: deps.getEnv,
            }
          );
        }

        if (deps.onBeforeTxCommit) {
          await deps.onBeforeTxCommit({ leadId: createdId, deduplicated: false });
        }

        return {
          leadId: createdId,
          deduplicated: false,
          consentUpgradedToOptIn: false,
          sponsorConflict: false,
          hasActiveBooking: phoneHasActiveCurrentBooking,
          anchorIso: preservedAnchorIso,
          effectiveRef: normalizedRef,
          effectiveSponsorId: sponsorId,
          effectiveReferralPhone: referralPhone,
          effectiveAssignedDownlineId: assignedDownlineId,
          effectiveAssignedSponsorCode: matchedSponsor?.sponsor_code ?? null,
          effectiveAssignmentSource: assignmentSource,
          effectiveEmail: email || null,
          nudgeEligible,
          persistedDlAlertJob,
          consentResolution,
        };
      });
    } catch (err) {
      const txEndMs = Date.now();
      const sqlState =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : null;
      deps.onMetrics?.({
        lockWaitMs: lockAcquiredAtMs !== null ? lockWaitMs : txEndMs - txStartMs,
        lockHoldMs: lockAcquiredAtMs !== null ? txEndMs - lockAcquiredAtMs : 0,
        txDurationMs: txEndMs - txStartMs,
        queriesInTx,
        deduplicated: false,
        usedFastPath,
        sqlState,
      });

      if (isPgLockTimeoutError(err)) {
        console.warn(
          '[LeadCapture] Temporary phone lock contention (SQLSTATE 55P03); returning retryable 503.'
        );
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', '2');
        }
        res.status(503).json({
          ok: false,
          error:
            'Registration is momentarily busy processing concurrent requests. Your details are preserved—please try again in a moment.',
          code: 'TEMPORARY_LOCK_CONTENTION',
          retryable: true,
        });
        return;
      }
      throw err;
    }

    const txEndMs = Date.now();
    deps.onMetrics?.({
      lockWaitMs,
      lockHoldMs: lockAcquiredAtMs !== null ? txEndMs - lockAcquiredAtMs : 0,
      txDurationMs: txEndMs - txStartMs,
      queriesInTx,
      deduplicated: txOutcome.deduplicated,
      usedFastPath,
      sqlState: null,
    });

    const leadId = txOutcome.leadId;

    // DL lead alerts belong exclusively to Telegram (never gated on whatsapp_phone; never sent via WhatsApp).
    // The durable job row was already persisted inside the lead commit transaction; dispatch
    // it post-commit using its persisted job ID and atomic claiming. If this callback never
    // runs (process crash after commit), cron recovers the pending job automatically.
    if (!txOutcome.deduplicated && matchedSponsor?.is_active && !deps.disablePostCommitDispatch) {
      if (txOutcome.persistedDlAlertJob) {
        if (txOutcome.persistedDlAlertJob.status === 'pending') {
          const jobIdToDispatch = txOutcome.persistedDlAlertJob.id;
          const dispatchById = deps.dispatchPersistedJob ?? dispatchPersistedOutboundJobById;
          const checkDlTelegram =
            deps.checkDownlineTelegramEligible ??
            ((dl, r) => isDownlineTelegramEligible(dl, r, (deps.getEnv ?? (() => process.env))()));
          void dispatchById(jobIdToDispatch, {
            runner: deps.runner,
            sendTelegramNotification: deps.sendTelegramNotification,
            getEnv: deps.getEnv,
            beforeClaimCheck: (job, r) =>
              validateTransactionalJobEligibility(job, r, {
                checkDownlineTelegramEligible: checkDlTelegram,
              }),
          }).catch((err) => {
            console.warn(
              '[LeadCapture] Post-commit downline Telegram alert dispatch failed (durable job retained for cron):',
              (err as Error).message
            );
          });
        }
      } else if (dispatchJob) {
        // Legacy DI test seam when an explicit dispatchJob mock is injected without DB persistence.
        void dispatchJob(
          {
            jobKey: `downline_lead_alert:lead:${leadId}`,
            channel: 'telegram' as const,
            recipientRole: 'downline' as const,
            workflow: 'downline_lead_alert' as const,
            destinationPhone: '',
            recipientName: matchedSponsor.member_name,
            leadId,
            downlineId: matchedSponsor.id,
            variables: {
              leadName: name,
              age,
              location,
            },
          },
          {
            runner: deps.runner,
            sendTelegramNotification: deps.sendTelegramNotification,
            getEnv: deps.getEnv,
          }
        ).catch((err) => {
          console.warn(
            '[LeadCapture] Injected downline Telegram alert dispatch failed:',
            (err as Error).message
          );
        });
      }
    }

    // Bind optional HttpOnly cookie check against cross-session replay of reused leads.
    // Never blocks cookieless in-app WebViews; refuses to re-mint a bearer capability
    // token when the caller presents a conflicting sponsor or a session cookie belonging
    // to a different funnel session.
    const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
    const existingSidCookie = cookieHeader
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('cwf_lead_sid='))
      ?.slice('cwf_lead_sid='.length)
      .trim() || '';
    const currentSidHash = crypto
      .createHash('sha256')
      .update(sessionId, 'utf8')
      .digest('hex')
      .slice(0, 32);
    const hasMismatchedSidCookie =
      Boolean(existingSidCookie) &&
      /^[0-9a-f]{32}$/.test(existingSidCookie) &&
      existingSidCookie !== currentSidHash;

    if (!txOutcome.deduplicated && !existingSidCookie && typeof res.setHeader === 'function') {
      const isProd = (deps.getEnv ?? (() => process.env))().NODE_ENV === 'production';
      res.setHeader(
        'Set-Cookie',
        `cwf_lead_sid=${currentSidHash}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isProd ? '; Secure' : ''}`
      );
    }

    let bookingAuthToken: string | null = null;
    const blockTokenOnReuse =
      txOutcome.deduplicated &&
      (txOutcome.sponsorConflict || txOutcome.hasActiveBooking || hasMismatchedSidCookie);
    if (!blockTokenOnReuse) {
      try {
        bookingAuthToken = issueLeadBookingAuthToken(
          { leadId, sessionId },
          { env: (deps.getEnv ?? (() => process.env))() }
        );
      } catch (err) {
        console.error('[LeadCapture] Unable to sign lead booking capability token:', (err as Error).message);
      }
    }

    res.status(txOutcome.deduplicated ? 200 : 201).json({
      ok: true,
      lead_id: leadId,
      ...(bookingAuthToken ? { booking_auth_token: bookingAuthToken } : {}),
      deduplicated: txOutcome.deduplicated,
      ...(txOutcome.sponsorConflict ? { sponsor_conflict: true } : {}),
      ...(txOutcome.hasActiveBooking ? { active_booking_exists: true } : {}),
      email: txOutcome.effectiveEmail,
      ref: txOutcome.effectiveRef,
      sponsor_id: txOutcome.effectiveSponsorId,
      referral_phone: txOutcome.effectiveReferralPhone,
      assigned_downline_id: txOutcome.effectiveAssignedDownlineId,
      assigned_sponsor_code: txOutcome.effectiveAssignedSponsorCode,
      assignment_source: txOutcome.effectiveAssignmentSource,
      whatsapp_opt_in: txOutcome.consentResolution.effectiveOptIn,
      whatsapp_opt_out: txOutcome.consentResolution.effectiveOptOut,
      whatsapp_suppressed: txOutcome.consentResolution.suppressed,
      whatsapp_consent_source: txOutcome.consentResolution.consentSource,
      whatsapp_consent_version: txOutcome.consentResolution.consentVersion,
      submitted_at: now,
    });
  };
}
