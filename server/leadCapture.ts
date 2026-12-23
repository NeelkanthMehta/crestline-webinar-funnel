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
  query,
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

    // Preserve the original qualifying event timestamp across repeated lead submissions for the same phone.
    let preservedAnchorIso = now;
    const phoneKeyForAnchor = normalizePhoneKey(phone);
    if (phoneKeyForAnchor) {
      if (deps.lookupExistingNudgeAnchor) {
        const priorAnchor = await deps.lookupExistingNudgeAnchor(phoneKeyForAnchor);
        if (priorAnchor) {
          const parsedPrior = new Date(priorAnchor);
          if (!Number.isNaN(parsedPrior.getTime())) {
            preservedAnchorIso = parsedPrior.toISOString();
          }
        }
      } else if (!hasExplicitTxMock && (process.env.DATABASE_URL || '').trim()) {
        try {
          const existingAnchorRes = await query<{ anchor_at: string | Date | null }>(
            `SELECT COALESCE(nudge_anchor_at, created_at::timestamptz) AS anchor_at
             FROM leads
             WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
               AND booking_status = 'lead'
               AND nudge_cancelled_at IS NULL
               AND booking_cancelled_at IS NULL
               AND COALESCE(nudge_anchor_at, created_at::timestamptz) >= NOW() - INTERVAL '72 hours'
             ORDER BY COALESCE(nudge_anchor_at, created_at::timestamptz) ASC
             LIMIT 1`,
            [phoneKeyForAnchor]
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
    }

    const txOutcome = await runInTx(async (client) => {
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

      return { leadId: createdId, consentResolution };
    });

    const leadId = txOutcome.leadId;

    if (
      txOutcome.consentResolution.effectiveOptIn === true &&
      !txOutcome.consentResolution.effectiveOptOut &&
      !txOutcome.consentResolution.suppressed &&
      (scheduleNudges || (!hasExplicitTxMock && (process.env.DATABASE_URL || '').trim()))
    ) {
      const nudgeRunner = scheduleNudges ?? scheduleLeadNudgeSequence;
      void nudgeRunner({
        id: leadId,
        name,
        phone,
        refId: normalizedRef,
        anchorAt: preservedAnchorIso,
        whatsappOptIn: txOutcome.consentResolution.effectiveOptIn,
        whatsappOptOut: txOutcome.consentResolution.effectiveOptOut,
        whatsappSuppressed: txOutcome.consentResolution.suppressed,
      }).catch((err) => {
        console.warn('[LeadCapture] Failed to pre-schedule nudge jobs:', (err as Error).message);
      });
    }

    // DL lead alerts belong exclusively to Telegram (never gated on whatsapp_phone; never sent via WhatsApp).
    if (matchedSponsor?.is_active) {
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

    res.status(201).json({
      ok: true,
      lead_id: leadId,
      email: email || null,
      ref: normalizedRef,
      sponsor_id: sponsorId,
      referral_phone: referralPhone,
      assigned_downline_id: assignedDownlineId,
      assigned_sponsor_code: matchedSponsor?.sponsor_code ?? null,
      assignment_source: assignmentSource,
      whatsapp_opt_in: txOutcome.consentResolution.effectiveOptIn,
      whatsapp_opt_out: txOutcome.consentResolution.effectiveOptOut,
      whatsapp_suppressed: txOutcome.consentResolution.suppressed,
      whatsapp_consent_source: txOutcome.consentResolution.consentSource,
      whatsapp_consent_version: txOutcome.consentResolution.consentVersion,
      submitted_at: now,
    });
  };
}
