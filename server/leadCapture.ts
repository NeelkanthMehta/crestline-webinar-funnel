import crypto from 'crypto';
import type { Request, Response } from 'express';
import { sendAiSensyTemplate } from './aisensy.ts';
import {
  classifyAgeBracket,
  classifyCityTier,
  type DownlineRecord,
  findMatchingSponsorDownline,
  findWhatsAppReferralByPhone,
  normalizeRefId,
  parseBrowserEnv,
  type QueryRunner,
  sanitizeUtm,
  withTransaction,
} from './db.ts';

export interface LeadCaptureDeps {
  findWhatsAppReferralByPhone?: (rawPhone: string) => Promise<string | null>;
  findMatchingSponsorDownline?: (
    sponsorId: string | null,
    referralPhone: string | null
  ) => Promise<DownlineRecord | null>;
  withTransaction?: <T>(fn: (client: QueryRunner) => Promise<T>) => Promise<T>;
  sendAiSensyTemplate?: typeof sendAiSensyTemplate;
  getAlertCampaignName?: () => string;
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
  const runInTx = deps.withTransaction ?? withTransaction;
  const sendTemplate = deps.sendAiSensyTemplate ?? sendAiSensyTemplate;
  const getAlertCampaign =
    deps.getAlertCampaignName ?? (() => process.env.AISENSY_ALERT_CAMPAIGN || '');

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
    const phone = typeof whatsappPhoneRaw === 'string' ? whatsappPhoneRaw.trim().slice(0, 32) : '';
    const phoneDigits = phone.replace(/\D/g, '');
    const email = typeof emailRaw === 'string' ? emailRaw.trim().slice(0, 180).toLowerCase() : '';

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
    if (phoneDigits.length < 7 || phoneDigits.length > 15) {
      res.status(400).json({ error: 'Please enter a valid WhatsApp phone number.' });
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

    const leadId = await runInTx(async (client) => {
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
          utm_source, utm_campaign, utm_content, booking_status, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 0, $16, $17, $18, 'lead', $19)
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
        ]
      );

      const createdId = insertRes.rows[0].id;

      await client.query(
        `INSERT INTO telemetry_events (session_id, lead_id, event_type, created_at)
         VALUES ($1, $2, 'form_submit', $3)
         ON CONFLICT (session_id, event_type) DO NOTHING`,
        [sessionId, createdId, now]
      );

      return createdId;
    });

    if (matchedSponsor?.is_active && matchedSponsor.whatsapp_phone) {
      void sendTemplate({
        campaignName: getAlertCampaign(),
        destinationPhone: matchedSponsor.whatsapp_phone,
        userName: matchedSponsor.member_name,
        templateParams: [name, String(age), location],
      });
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
      submitted_at: now,
    });
  };
}
