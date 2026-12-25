import crypto from 'crypto';
import type { Request, Response } from 'express';
import {
  enqueueAndDispatchWhatsAppJob,
  isTelegramUnavailableReason,
  recordBlockedOutboundJob,
  type TelegramSendRequest,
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
  isDownlineTelegramEligible,
  scheduleLeadNudgeSequence,
} from './notificationScheduler.ts';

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
  scheduleNudges?: typeof scheduleLeadNudgeSequence;
  lookupExistingNudgeAnchor?: (phoneKey: string) => Promise<string | Date | null>;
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
        : `sess_${crypto.randomBytes(8).toString('hex')}`;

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

    const txOutcome = await runInTx(async (client) => {
      // Serialize concurrent submissions for the same logical journey (session_id + phone_key)
      // without requiring a schema migration or blanket phone uniqueness constraint.
      if (phoneKeyForJourney) {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
          ['lead_capture_journey', `${sessionId}:${phoneKeyForJourney}`]
        );
      }

      const consentResolution = await recordConsent(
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
      // that is still active (submitted within 24h, open unbooked within 72h, or holds an active valid booking).
      // Stale historical leads/bookings outside this journey are NOT merged and never block returning prospects.
      let existingJourneyLead: ExistingJourneyLeadRow | null = null;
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
                    (
                      l.booking_status = 'booked'
                      AND l.booking_cancelled_at IS NULL
                      AND (
                        (l.appointment_start_at IS NOT NULL AND l.appointment_start_at > NOW())
                        OR (
                          l.appointment_start_at IS NULL
                          AND l.webinar_id IS NULL
                          AND COALESCE(
                            CASE WHEN l.booked_at ~ '^\\d{4}-\\d{2}-\\d{2}' THEN l.booked_at::timestamptz ELSE NULL END,
                            l.created_at::timestamptz
                          ) >= NOW() - INTERVAL '7 days'
                        )
                      )
                    )
                    OR EXISTS (
                      SELECT 1 FROM webinar_registrations wr
                      WHERE wr.lead_id = l.id
                        AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule')
                        AND wr.cancelled_at IS NULL
                        AND (
                          (wr.webinar_start_utc IS NOT NULL AND wr.webinar_start_utc > NOW())
                          OR (
                            wr.webinar_start_utc IS NULL
                            AND wr.status = 'pending_schedule'
                            AND wr.created_at >= NOW() - INTERVAL '7 days'
                          )
                        )
                    )
                  ) AS has_active_booking
           FROM leads l
           LEFT JOIN downlines d ON d.id = l.assigned_downline_id
           WHERE l.session_id = $1
             AND right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10) = $2
             AND (
               l.created_at::timestamptz >= NOW() - INTERVAL '24 hours'
               OR (
                 l.booking_status = 'lead'
                 AND l.nudge_cancelled_at IS NULL
                 AND l.booking_cancelled_at IS NULL
                 AND COALESCE(l.nudge_anchor_at, l.created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
               )
               OR (
                 l.booking_status = 'booked'
                 AND l.booking_cancelled_at IS NULL
                 AND (
                   (l.appointment_start_at IS NOT NULL AND l.appointment_start_at > NOW())
                   OR (
                     l.appointment_start_at IS NULL
                     AND l.webinar_id IS NULL
                     AND COALESCE(
                       CASE WHEN l.booked_at ~ '^\\d{4}-\\d{2}-\\d{2}' THEN l.booked_at::timestamptz ELSE NULL END,
                       l.created_at::timestamptz
                     ) >= NOW() - INTERVAL '7 days'
                   )
                 )
               )
               OR EXISTS (
                 SELECT 1 FROM webinar_registrations wr
                 WHERE wr.lead_id = l.id
                   AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule')
                   AND wr.cancelled_at IS NULL
                   AND (
                     (wr.webinar_start_utc IS NOT NULL AND wr.webinar_start_utc > NOW())
                     OR (
                       wr.webinar_start_utc IS NULL
                       AND wr.status = 'pending_schedule'
                       AND wr.created_at >= NOW() - INTERVAL '7 days'
                     )
                   )
               )
             )
           ORDER BY l.id DESC
           LIMIT 1`,
          [sessionId, phoneKeyForJourney]
        );
        existingJourneyLead = existingRes.rows[0] ?? null;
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
        let finalOptIn = existingJourneyLead.whatsapp_opt_in;
        let finalOptOut = Boolean(
          existingJourneyLead.whatsapp_opt_out || consentResolution.effectiveOptOut
        );
        let finalSuppressed = Boolean(
          existingJourneyLead.whatsapp_suppressed || consentResolution.suppressed
        );
        let finalConsentSource = existingJourneyLead.whatsapp_consent_source;
        let finalConsentVersion = existingJourneyLead.whatsapp_consent_version;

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
        const hasActiveBooking = Boolean(
          existingJourneyLead.has_active_booking ||
            existingJourneyLead.booking_status === 'booked' ||
            existingJourneyLead.booking_status === 'attended' ||
            existingJourneyLead.booking_status === 'closed'
        );

        return {
          leadId: existingJourneyLead.id,
          deduplicated: true,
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
          nudgeEligible:
            !hasActiveBooking &&
            existingJourneyLead.booking_status === 'lead' &&
            !existingJourneyLead.nudge_cancelled_at &&
            !existingJourneyLead.booking_cancelled_at &&
            finalOptIn === true &&
            !finalOptOut &&
            !finalSuppressed,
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

      // Check whether this normalized phone already has an active valid current booking
      // (future confirmed webinar, recent pending_schedule webinar, or future Cal.id appointment).
      // Stale historical bookings are explicitly excluded so returning prospects can start fresh.
      let phoneHasActiveCurrentBooking = false;
      if (phoneKeyForJourney) {
        const activeRes = await client.query<{ id: number }>(
          `SELECT id FROM (
             SELECT wr.id
             FROM webinar_registrations wr
             LEFT JOIN leads l_wr ON l_wr.id = wr.lead_id
             WHERE right(regexp_replace(wr.phone, '[^0-9]', '', 'g'), 10) = $1
               AND COALESCE(wr.status, 'confirmed') IN ('confirmed', 'pending_schedule')
               AND wr.cancelled_at IS NULL
               AND COALESCE(l_wr.booking_cancelled_at IS NULL, TRUE)
               AND (
                 (wr.webinar_start_utc IS NOT NULL AND wr.webinar_start_utc > NOW())
                 OR (
                   wr.webinar_start_utc IS NULL
                   AND wr.status = 'pending_schedule'
                   AND wr.created_at >= NOW() - INTERVAL '7 days'
                 )
               )
             UNION ALL
             SELECT l_b.id
             FROM leads l_b
             WHERE right(regexp_replace(l_b.phone, '[^0-9]', '', 'g'), 10) = $1
               AND l_b.booking_status = 'booked'
               AND l_b.booking_cancelled_at IS NULL
               AND (
                 (l_b.appointment_start_at IS NOT NULL AND l_b.appointment_start_at > NOW())
                 OR (
                   l_b.appointment_start_at IS NULL
                   AND l_b.webinar_id IS NULL
                   AND COALESCE(
                     CASE WHEN l_b.booked_at ~ '^\\d{4}-\\d{2}-\\d{2}' THEN l_b.booked_at::timestamptz ELSE NULL END,
                     l_b.created_at::timestamptz
                   ) >= NOW() - INTERVAL '7 days'
                 )
               )
           ) active_bookings
           LIMIT 1`,
          [phoneKeyForJourney]
        );
        phoneHasActiveCurrentBooking = (activeRes.rowCount ?? activeRes.rows.length) > 0;
      }

      // Preserve the original qualifying event timestamp across open unbooked submissions within 72h.
      let preservedAnchorIso = injectedPriorAnchorIso ?? now;
      if (!injectedPriorAnchorIso && phoneKeyForJourney && !phoneHasActiveCurrentBooking) {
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
          const priorAnchor = existingAnchorRes.rows[0]?.anchor_at;
          if (priorAnchor) {
            const parsedPrior = new Date(priorAnchor);
            if (!Number.isNaN(parsedPrior.getTime())) {
              preservedAnchorIso = parsedPrior.toISOString();
            }
          }
        } catch {
          // Fallback to current timestamp if lookup fails
        }
      }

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

      const createdId = insertRes.rows[0].id;

      await client.query(
        `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
         VALUES ($1, $2, 'form_submit', $3)
         ON CONFLICT (session_id, event_type) DO NOTHING`,
        [sessionId, createdId, now]
      );

      return {
        leadId: createdId,
        deduplicated: false,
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
        nudgeEligible:
          !phoneHasActiveCurrentBooking &&
          consentResolution.effectiveOptIn === true &&
          !consentResolution.effectiveOptOut &&
          !consentResolution.suppressed,
        consentResolution,
      };
    });

    const leadId = txOutcome.leadId;

    if (
      txOutcome.nudgeEligible &&
      (scheduleNudges || (!hasExplicitTxMock && (process.env.DATABASE_URL || '').trim()))
    ) {
      const nudgeRunner = scheduleNudges ?? scheduleLeadNudgeSequence;
      void nudgeRunner({
        id: leadId,
        name,
        phone,
        refId: txOutcome.effectiveRef,
        anchorAt: txOutcome.anchorIso,
        whatsappOptIn: txOutcome.consentResolution.effectiveOptIn,
        whatsappOptOut: txOutcome.consentResolution.effectiveOptOut,
        whatsappSuppressed: txOutcome.consentResolution.suppressed,
      }).catch((err) => {
        console.warn('[LeadCapture] Failed to pre-schedule nudge jobs:', (err as Error).message);
      });
    }

    // DL lead alerts belong exclusively to Telegram (never gated on whatsapp_phone; never sent via WhatsApp).
    // Skip re-dispatching lead alerts on deduplicated repeat submissions within the same journey.
    if (!txOutcome.deduplicated && matchedSponsor?.is_active) {
      const shouldRunGuard =
        Boolean(deps.checkDownlineTelegramEligible || deps.runner) ||
        (!dispatchJob && !hasExplicitTxMock && Boolean((process.env.DATABASE_URL || '').trim()));

      if (shouldRunGuard || dispatchJob || deps.sendTelegramNotification) {
        void (async () => {
          const dlJobInput = {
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
          };

          if (shouldRunGuard) {
            const eligibilityRunner = deps.runner ?? getPool();
            const checkDlTelegram = deps.checkDownlineTelegramEligible ?? isDownlineTelegramEligible;
            const dlEligibility = await checkDlTelegram(matchedSponsor, eligibilityRunner);

            if (!dlEligibility.allowed && isTelegramUnavailableReason(dlEligibility.reasonCode)) {
              await recordBlockedOutboundJob(
                {
                  ...dlJobInput,
                  reasonCode: dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED',
                  reasonMessage:
                    dlEligibility.reasonMessage ||
                    'Telegram bot is not yet implemented/configured; DL notifications never fall back to WhatsApp.',
                },
                eligibilityRunner
              );
              console.info(
                `[LeadCapture] Responsible DL id=${matchedSponsor.id} (${matchedSponsor.sponsor_code}) blocked (${dlEligibility.reasonCode || 'TELEGRAM_NOT_CONFIGURED'}); no WhatsApp fallback.`
              );
              return;
            }
          }

          const jobRunner = dispatchJob ?? enqueueAndDispatchWhatsAppJob;
          await jobRunner(dlJobInput, {
            runner: deps.runner,
            sendTelegramNotification: deps.sendTelegramNotification,
          });
        })().catch((err) => {
          console.warn(
            '[LeadCapture] Durable downline Telegram alert enqueue/dispatch failed:',
            (err as Error).message
          );
        });
      }
    }

    res.status(txOutcome.deduplicated ? 200 : 201).json({
      ok: true,
      lead_id: leadId,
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
