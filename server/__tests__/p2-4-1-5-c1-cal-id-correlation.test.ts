/**
 * P2.4.1.5.C.1 — Secure Cal.id Option C1 Booking Correlation Tests
 *
 * Uses strictly isolated in-memory mocks and synthetic fixtures.
 * Zero production DB calls, zero live Cal.id/WANotifier/Telegram/Webinar.gg calls.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import {
  buildCalIdBookingUrl,
  isValidCalIdBookingRef,
} from '../../src/lib/funnel.ts';
import { createAdminAuthRateLimiter } from '../auth.ts';
import {
  createCalIdBookingIntentHandler,
  createCalIdWebhookHandler,
} from '../bookingEndpoints.ts';
import {
  extractCalIdBookingRef,
  extractCalIdVerifiedLifecycleFields,
  generateCalIdBookingRef,
  hashCalIdBookingRef,
  isValidCalIdBookingRefFormat,
  resolveCalIdIntentTtlMs,
  type CalIdBookingIntentRow,
  type CalIdBookingRow,
} from '../calIdCorrelation.ts';
import type { DownlineRecord, QueryRunner } from '../db.ts';
import type { DownlineTelegramWorkflowId } from '../dlTelegramWorkflows.ts';
import {
  issueLeadBookingAuthToken,
  verifyLeadBookingAuthToken,
} from '../leadAuth.ts';
import type { LeadWhatsAppWorkflowId } from '../leadWhatsAppWorkflows.ts';
import type {
  TelegramSendRequest,
  WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { DEFAULT_PHYSICAL_MEETING_MAPS_URL, DEFAULT_PHYSICAL_MEETING_VENUE } from '../physicalMeeting.ts';
import { executeControlledManualLeadErasure, scanResidualPiiForLead } from '../privacyManualErasure.ts';
import { formatDownlineTelegramMessage } from '../telegram.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';

const TEST_SESSION_SECRET = 'test_session_secret_value_for_c1_correlation_tests_2026';
const TEST_WEBHOOK_SECRET = 'test_cal_id_webhook_secret_for_c1_correlation_tests';
const TEST_ENV: Record<string, string | undefined> = {
  NODE_ENV: 'test',
  SESSION_SECRET: TEST_SESSION_SECRET,
  CAL_ID_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
  PROPRIETOR_DOWNLINE_ID: '1',
};

interface MockLead {
  id: number;
  session_id: string;
  name: string;
  phone: string;
  email: string | null;
  location: string;
  sponsor_id: string | null;
  referral_phone: string | null;
  assigned_downline_id: number | null;
  downline_slot: number | null;
  assignment_source: string | null;
  downline_counted: number;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  ref_id: string;
  cal_booking_uid: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  booking_cancelled_at: string | null;
  booking_status: string;
  booking_event_name: string | null;
  booked_at: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  nudge_cancelled_at: string | null;
  last_meaningful_interaction_at: string | null;
  relationship_active: boolean;
  created_at: string;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_out: boolean;
  whatsapp_suppressed: boolean;
}

interface MockWebhookEvent {
  id: number;
  provider: string;
  delivery_id: string;
  event_type: string;
  phone_key: string | null;
  ref_id: string | null;
  recovery_payload: Record<string, unknown>;
  status: string;
  error_details: string | null;
  attempts: number;
  received_at: string;
  processed_at: string | null;
}

function makeDownline(
  id: number,
  memberName: string,
  sponsorCode: string,
  isActive = true
): DownlineRecord {
  return {
    id,
    slot_number: id,
    sponsor_code: sponsorCode,
    member_id: `91000000000${id}`.slice(0, 12),
    member_name: memberName,
    whatsapp_phone: `91980000000${id}`,
    city: 'Mumbai',
    is_active: isActive,
    leads_assigned_count: 0,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function makeLead(overrides: Partial<MockLead> = {}): MockLead {
  return {
    id: 101,
    session_id: 'fs_test_session_101',
    name: 'Ananya Kulkarni',
    phone: '919876543210',
    email: 'ananya@example.com',
    location: 'Mumbai',
    sponsor_id: 'NEEL',
    referral_phone: null,
    assigned_downline_id: 2,
    downline_slot: 2,
    assignment_source: 'sponsor_lock',
    downline_counted: 1,
    utm_source: 'meta',
    utm_campaign: 'mumbai_bopp',
    utm_content: 'ad1',
    ref_id: 'NEEL',
    cal_booking_uid: null,
    appointment_start_at: null,
    appointment_join_url: null,
    booking_cancelled_at: null,
    booking_status: 'lead',
    booking_event_name: null,
    booked_at: null,
    reminder_24h_sent: false,
    reminder_1h_sent: false,
    nudge_cancelled_at: null,
    last_meaningful_interaction_at: '2026-12-30T08:00:00.000Z',
    relationship_active: false,
    created_at: '2026-12-30T08:00:00.000Z',
    whatsapp_opt_in: true,
    whatsapp_opt_out: false,
    whatsapp_suppressed: false,
    ...overrides,
  };
}

function createC1MockDb(initialNowIso = '2026-12-30T10:00:00.000Z') {
  let nowMs = Date.parse(initialNowIso);
  let nextIntentId = 1;
  let nextBookingId = 1;
  let nextEventId = 1;
  let nextJobId = 1;
  let nextAuditId = 1;

  const leads: MockLead[] = [];
  const downlines: DownlineRecord[] = [];
  const intents: CalIdBookingIntentRow[] = [];
  const bookings: CalIdBookingRow[] = [];
  const webhookEvents: MockWebhookEvent[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const auditEvents: Array<{ id: number; details: Record<string, unknown> }> = [];
  const referrals: Array<{ phone_key: string }> = [];
  let lockBusy = false;
  let txChain: Promise<unknown> = Promise.resolve();
  let failOnJobInsert = false;

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      const trimmed = text.trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL|SELECT pg_advisory_xact_lock)/i.test(trimmed)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT pg_try_advisory_xact_lock/i.test(trimmed)) {
        return { rows: [{ locked: !lockBusy }] as unknown as T[], rowCount: 1 };
      }

      // ---- cal_id_booking_intents ----
      if (/INSERT INTO cal_id_booking_intents/i.test(text)) {
        const row: CalIdBookingIntentRow = {
          id: nextIntentId++,
          ref_hash: String(params[0]),
          ref_hint: String(params[1]),
          lead_id: Number(params[2]),
          session_id: String(params[3]),
          phone_key: String(params[4]),
          assigned_downline_id: (params[5] as number | null) ?? null,
          sponsor_id: (params[6] as string | null) ?? null,
          cal_event_link: String(params[7]),
          status: 'active',
          consumed_booking_uid: null,
          consumed_booking_id: null,
          consumed_at: null,
          revoked_at: null,
          revoke_reason: null,
          expires_at: String(params[8]),
          created_at: String(params[9]),
          updated_at: String(params[9]),
        };
        intents.push(row);
        return { rows: [{ ...row }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE cal_id_booking_intents[\s\S]*SET status = 'revoked'/i.test(text)) {
        const leadId = Number(params[0]);
        const updated: Array<{ id: number }> = [];
        for (const row of intents) {
          if (row.lead_id === leadId && row.status === 'active') {
            row.status = 'revoked';
            row.revoked_at = String(params[1]);
            row.revoke_reason = String(params[2]);
            row.updated_at = String(params[1]);
            updated.push({ id: row.id });
          }
        }
        return { rows: updated as unknown as T[], rowCount: updated.length };
      }
      if (/UPDATE cal_id_booking_intents[\s\S]*SET status = 'expired'/i.test(text)) {
        const id = Number(params[0]);
        const row = intents.find((i) => i.id === id && i.status === 'active');
        if (row) {
          row.status = 'expired';
          row.updated_at = String(params[1]);
          return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (/UPDATE cal_id_booking_intents[\s\S]*SET status = 'consumed'/i.test(text)) {
        const id = Number(params[0]);
        const checksExpiry = /expires_at\s*>/i.test(text);
        const expiryCheckMs = checksExpiry ? Date.parse(String(params[4] ?? params[3])) : -Infinity;
        const row = intents.find(
          (i) =>
            i.id === id &&
            i.status === 'active' &&
            (!checksExpiry || Date.parse(String(i.expires_at)) > expiryCheckMs)
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'consumed';
        row.consumed_booking_uid = String(params[1]);
        row.consumed_booking_id = (params[2] as number | null) ?? null;
        row.consumed_at = String(params[3]);
        row.updated_at = String(params[3]);
        return { rows: [{ id: row.id }] as unknown as T[], rowCount: 1 };
      }
      if (/FROM cal_id_booking_intents[\s\S]*WHERE ref_hash = \$1/i.test(text)) {
        const found = intents.find((i) => i.ref_hash === String(params[0]));
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/DELETE FROM cal_id_booking_intents WHERE lead_id = \$1/i.test(text)) {
        const before = intents.length;
        const leadId = Number(params[0]);
        for (let i = intents.length - 1; i >= 0; i -= 1) {
          if (intents[i].lead_id === leadId) intents.splice(i, 1);
        }
        return { rows: [], rowCount: before - intents.length };
      }
      if (/SELECT COUNT\(\*\)::int AS cnt FROM cal_id_booking_intents/i.test(text)) {
        const cnt = intents.filter(
          (i) => i.session_id === String(params[0]) && i.phone_key === String(params[1])
        ).length;
        return { rows: [{ cnt }] as unknown as T[], rowCount: 1 };
      }

      // ---- cal_id_bookings ----
      if (/INSERT INTO cal_id_bookings/i.test(text)) {
        const uid = String(params[0]);
        if (bookings.some((b) => b.booking_uid === uid)) {
          throw new Error('duplicate key value violates unique constraint "cal_id_bookings_booking_uid_key"');
        }
        const isReschedInsert = /supersedes_booking_uid/i.test(text);
        const row: CalIdBookingRow = isReschedInsert
          ? {
              id: nextBookingId++,
              booking_uid: uid,
              cal_booking_id: (params[1] as number | null) ?? null,
              lead_id: Number(params[2]),
              intent_id: (params[3] as number | null) ?? null,
              ref_hash: (params[4] as string | null) ?? null,
              phone_key: String(params[5]),
              assigned_downline_id: (params[6] as number | null) ?? null,
              sponsor_id: (params[7] as string | null) ?? null,
              cal_event_link: (params[8] as string | null) ?? null,
              status: 'active',
              root_booking_uid: String(params[9]),
              supersedes_booking_uid: String(params[10]),
              superseded_by_booking_uid: null,
              appointment_start_at: (params[11] as string | null) ?? null,
              appointment_end_at: (params[12] as string | null) ?? null,
              cancelled_at: null,
              superseded_at: null,
              created_at: String(params[13]),
              updated_at: String(params[13]),
            }
          : {
              id: nextBookingId++,
              booking_uid: uid,
              cal_booking_id: (params[1] as number | null) ?? null,
              lead_id: Number(params[2]),
              intent_id: (params[3] as number | null) ?? null,
              ref_hash: (params[4] as string | null) ?? null,
              phone_key: String(params[5]),
              assigned_downline_id: (params[6] as number | null) ?? null,
              sponsor_id: (params[7] as string | null) ?? null,
              cal_event_link: (params[8] as string | null) ?? null,
              status: 'active',
              root_booking_uid: uid,
              supersedes_booking_uid: null,
              superseded_by_booking_uid: null,
              appointment_start_at: (params[9] as string | null) ?? null,
              appointment_end_at: (params[10] as string | null) ?? null,
              cancelled_at: null,
              superseded_at: null,
              created_at: String(params[11]),
              updated_at: String(params[11]),
            };
        bookings.push(row);
        return { rows: [{ ...row }] as unknown as T[], rowCount: 1 };
      }
      if (/FROM cal_id_bookings[\s\S]*WHERE booking_uid = \$1/i.test(text)) {
        const found = bookings.find((b) => b.booking_uid === String(params[0]));
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/FROM cal_id_bookings[\s\S]*WHERE lead_id = \$1 AND status = 'active'/i.test(text)) {
        const found = bookings.find((b) => b.lead_id === Number(params[0]) && b.status === 'active');
        return { rows: found ? ([{ ...found }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
      }
      if (/UPDATE cal_id_bookings[\s\S]*SET status = 'superseded'/i.test(text)) {
        const row = bookings.find((b) => b.id === Number(params[0]));
        if (row) {
          row.status = 'superseded';
          row.superseded_by_booking_uid = String(params[1]);
          row.superseded_at = String(params[2]);
          row.updated_at = String(params[2]);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/UPDATE cal_id_bookings[\s\S]*SET status = 'cancelled'/i.test(text)) {
        const row = bookings.find((b) => b.id === Number(params[0]));
        if (row) {
          row.status = 'cancelled';
          row.cancelled_at = String(params[1]);
          row.updated_at = String(params[1]);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/UPDATE cal_id_bookings[\s\S]*appointment_start_at = COALESCE/i.test(text)) {
        const row = bookings.find((b) => b.id === Number(params[0]));
        if (row) {
          row.appointment_start_at = (params[1] as string | null) ?? row.appointment_start_at;
          row.appointment_end_at = (params[2] as string | null) ?? row.appointment_end_at;
          row.updated_at = String(params[3]);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/DELETE FROM cal_id_bookings WHERE lead_id = \$1/i.test(text)) {
        const before = bookings.length;
        const leadId = Number(params[0]);
        for (let i = bookings.length - 1; i >= 0; i -= 1) {
          if (bookings[i].lead_id === leadId) bookings.splice(i, 1);
        }
        return { rows: [], rowCount: before - bookings.length };
      }
      if (/SELECT COUNT\(\*\)::int AS cnt FROM cal_id_bookings/i.test(text)) {
        const cnt = bookings.filter(
          (b) => b.phone_key === String(params[0]) && b.lead_id === null
        ).length;
        return { rows: [{ cnt }] as unknown as T[], rowCount: 1 };
      }

      // ---- webhook_events ----
      if (/INSERT INTO webhook_events/i.test(text)) {
        const provider = String(params[0]);
        const deliveryId = String(params[1]);
        if (webhookEvents.some((e) => e.provider === provider && e.delivery_id === deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const ev: MockWebhookEvent = {
          id: nextEventId++,
          provider,
          delivery_id: deliveryId,
          event_type: String(params[2]),
          phone_key: (params[3] as string | null) ?? null,
          ref_id: (params[4] as string | null) ?? null,
          recovery_payload: JSON.parse(String(params[5])),
          status: 'processing',
          error_details: null,
          attempts: 1,
          received_at: new Date(nowMs).toISOString(),
          processed_at: null,
        };
        webhookEvents.push(ev);
        return { rows: [{ ...ev }] as unknown as T[], rowCount: 1 };
      }
      if (/FROM webhook_events[\s\S]*WHERE provider = \$1 AND delivery_id = \$2/i.test(text)) {
        const ev = webhookEvents.find(
          (e) => e.provider === String(params[0]) && e.delivery_id === String(params[1])
        );
        return { rows: ev ? ([{ ...ev }] as unknown as T[]) : [], rowCount: ev ? 1 : 0 };
      }
      if (/FROM webhook_events[\s\S]*BOOKING_CANCELLED/i.test(text)) {
        const targetUid = String(params[1]);
        const match = webhookEvents.find(
          (e) =>
            e.provider === 'cal_id' &&
            ['BOOKING_CANCELLED', 'BOOKING_CANCELED', 'BOOKING_REJECTED'].includes(e.event_type) &&
            (e.status === 'processed' || e.recovery_payload.eventState === 'manual_review') &&
            (e.recovery_payload.bookingUid === targetUid || e.ref_id === targetUid.slice(0, 32))
        );
        return { rows: match ? ([{ id: match.id }] as unknown as T[]) : [], rowCount: match ? 1 : 0 };
      }
      if (/UPDATE webhook_events[\s\S]*SET phone_key = NULL[\s\S]*cal_id/i.test(text)) {
        let count = 0;
        for (const ev of webhookEvents) {
          if (
            ev.provider === 'cal_id' &&
            String(ev.recovery_payload.matchedLeadId) === String(params[0]) &&
            ev.recovery_payload.eventState !== 'processing' &&
            ev.recovery_payload.eventState !== 'erased'
          ) {
            ev.phone_key = null;
            ev.ref_id = null;
            ev.status = 'ignored';
            ev.recovery_payload = { kind: 'cal_id_event', eventState: 'erased', redacted: true };
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (/UPDATE webhook_events[\s\S]*WHERE id = \$1/i.test(text)) {
        const ev = webhookEvents.find((e) => e.id === Number(params[0]));
        if (!ev) return { rows: [], rowCount: 0 };
        ev.status = String(params[1]);
        if (/jsonb_build_object\(\s*'kind', 'cal_id_event'/i.test(text)) {
          ev.error_details = (params[2] as string | null) ?? null;
          ev.processed_at = String(params[7]);
          ev.recovery_payload = {
            kind: 'cal_id_event',
            eventState: String(params[3]),
            normalizedEvent: ev.recovery_payload.normalizedEvent ?? ev.event_type,
            bookingUid: ev.recovery_payload.bookingUid ?? null,
            calBookingId: ev.recovery_payload.calBookingId ?? null,
            rescheduleUid: ev.recovery_payload.rescheduleUid ?? null,
            refHash: ev.recovery_payload.refHash ?? null,
            refHint: ev.recovery_payload.refHint ?? null,
            appointmentStart: ev.recovery_payload.appointmentStart ?? null,
            appointmentEnd: ev.recovery_payload.appointmentEnd ?? null,
            matchedLeadId: (params[4] as number | null) ?? null,
            processingOwner: null,
            manualReconciliation: false,
            reasonCode: (params[5] as string | null) ?? null,
            completedAtIso: String(params[7]),
            updatedAtIso: String(params[7]),
          };
        } else {
          ev.error_details = (params[2] as string | null) ?? null;
          ev.recovery_payload = {
            ...ev.recovery_payload,
            eventState: String(params[3]),
            processingOwner: null,
            matchedLeadId: (params[4] as number | null) ?? ev.recovery_payload.matchedLeadId,
            manualReconciliation: Boolean(params[6]),
            reasonCode: (params[7] as string | null) ?? null,
            updatedAtIso: String(params[9]),
          };
        }
        return { rows: [{ id: ev.id }] as unknown as T[], rowCount: 1 };
      }

      // ---- leads ----
      if (/FROM leads[\s\S]*WHERE id <> \$1[\s\S]*right\(regexp_replace/i.test(text)) {
        const excludeId = Number(params[0]);
        const key = String(params[1]);
        const sibs = leads.filter(
          (l) => l.id !== excludeId && l.phone.replace(/\D/g, '').endsWith(key)
        );
        return { rows: sibs.map((l) => ({ id: l.id, phone: l.phone })) as unknown as T[], rowCount: sibs.length };
      }
      if (/SELECT COUNT\(\*\)::int AS cnt FROM leads WHERE session_id = \$1 AND id <> \$2/i.test(text)) {
        const cnt = leads.filter(
          (l) => l.session_id === String(params[0]) && l.id !== Number(params[1])
        ).length;
        return { rows: [{ cnt }] as unknown as T[], rowCount: 1 };
      }
      if (/FROM leads[\s\S]*WHERE cal_booking_uid = \$1/i.test(text)) {
        const matches = leads.filter((l) => l.cal_booking_uid === String(params[0]));
        return { rows: matches.map((l) => ({ ...l })) as unknown as T[], rowCount: matches.length };
      }
      if (/FROM leads l\s+WHERE l\.id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_status,
              booking_cancelled_at: lead.booking_cancelled_at,
              whatsapp_opt_in: lead.whatsapp_opt_in,
              whatsapp_opt_out: lead.whatsapp_opt_out,
              whatsapp_suppressed: lead.whatsapp_suppressed,
              has_wa_opt_out: false,
              has_wa_consent_block: false,
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/SELECT booking_status, booking_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (!lead) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              booking_status: lead.booking_status,
              booking_cancelled_at: lead.booking_cancelled_at,
              appointment_start_at: lead.appointment_start_at,
              webinar_id: null,
              whatsapp_opt_in: lead.whatsapp_opt_in,
              whatsapp_opt_out: lead.whatsapp_opt_out,
              whatsapp_suppressed: lead.whatsapp_suppressed,
            },
          ] as unknown as T[],
          rowCount: 1,
        };
      }
      if (/FROM leads\s+WHERE id = \$1\s+LIMIT 1/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        return { rows: lead ? ([{ ...lead }] as unknown as T[]) : [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads\s+SET booking_status = 'lead'/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) {
          lead.booking_status = 'lead';
          lead.booked_at = null;
          lead.appointment_start_at = null;
          lead.booking_cancelled_at = new Date(nowMs).toISOString();
          lead.nudge_cancelled_at = lead.nudge_cancelled_at || new Date(nowMs).toISOString();
        }
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/UPDATE leads[\s\S]*SET booking_status = 'booked'/i.test(text)) {
        if (/assigned_downline_id = \$5/i.test(text)) {
          const lead = leads.find((l) => l.id === Number(params[8]));
          if (lead) {
            lead.booking_status = 'booked';
            lead.cal_booking_uid = String(params[0] || '') || lead.cal_booking_uid;
            lead.booked_at = lead.booked_at || String(params[1]);
            lead.appointment_start_at = (params[2] as string | null) ?? lead.appointment_start_at;
            lead.appointment_join_url = String(params[3] || '') || lead.appointment_join_url;
            lead.booking_cancelled_at = null;
            lead.assigned_downline_id = (params[4] as number | null) ?? lead.assigned_downline_id;
            lead.downline_slot = (params[5] as number | null) ?? lead.downline_slot;
            lead.assignment_source = (params[6] as string | null) ?? lead.assignment_source;
            if (params[7]) lead.downline_counted = 1;
            lead.booking_event_name = String(params[9] || '') || lead.booking_event_name;
          }
          return { rows: [], rowCount: lead ? 1 : 0 };
        }
        const lead = leads.find((l) => l.id === Number(params[3]));
        if (lead) {
          lead.booking_status = 'booked';
          lead.cal_booking_uid = String(params[0] || '') || lead.cal_booking_uid;
          lead.appointment_start_at = (params[1] as string | null) ?? lead.appointment_start_at;
          lead.appointment_join_url = String(params[2] || '') || lead.appointment_join_url;
          lead.booking_cancelled_at = null;
          lead.booking_event_name = String(params[4] || '') || lead.booking_event_name;
          if (params[5] === true) {
            lead.reminder_24h_sent = false;
            lead.reminder_1h_sent = false;
          }
        }
        return { rows: [], rowCount: lead ? 1 : 0 };
      }
      if (/DELETE FROM leads WHERE id = \$1/i.test(text)) {
        const idx = leads.findIndex((l) => l.id === Number(params[0]));
        if (idx >= 0) {
          leads.splice(idx, 1);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (/UPDATE leads\s+SET nudge_cancelled_at/i.test(text)) {
        const lead = leads.find((l) => l.id === Number(params[0]));
        if (lead) lead.nudge_cancelled_at = lead.nudge_cancelled_at || new Date(nowMs).toISOString();
        return { rows: [], rowCount: lead ? 1 : 0 };
      }

      // ---- downlines ----
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([{ ...dl }] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }

      // ---- jobs ----
      if (/INSERT INTO whatsapp_outbound_jobs/i.test(text)) {
        if (failOnJobInsert) {
          throw new Error('SIMULATED_JOB_INSERT_FAILURE');
        }
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) {
          return { rows: [], rowCount: 0 };
        }
        if (/'blocked_provider_unavailable'/i.test(text)) {
          const job: WhatsAppOutboundJobRow = {
            id: nextJobId++,
            job_key: jobKey,
            channel: params[13] as WhatsAppOutboundJobRow['channel'],
            recipient_role: params[14] as WhatsAppOutboundJobRow['recipient_role'],
            workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
            lead_id: params[2] as number | null,
            webinar_registration_id: params[3] as number | null,
            downline_id: params[4] as number | null,
            phone_key: String(params[15] || ''),
            destination_phone: String(params[16] || ''),
            destination_ref: params[5] as string | null,
            recipient_name: String(params[6] || ''),
            payload: JSON.parse(String(params[7])),
            status: 'blocked_provider_unavailable',
            provider: String(params[17] || 'wanotifier'),
            provider_message_id: null,
            attempts: 0,
            max_attempts: Number(params[8] || 5),
            scheduled_for: String(params[9]),
            expires_at: params[10] as string | null,
            next_attempt_at: String(params[9]),
            locked_at: null,
            last_http_status: null,
            last_error_code: String(params[11]),
            last_error_message: String(params[12]),
            accepted_at: null,
            reconciled_at: null,
            created_at: new Date(nowMs).toISOString(),
            updated_at: new Date(nowMs).toISOString(),
          };
          jobs.push(job);
          return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
        }
        const job: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[1] as WhatsAppOutboundJobRow['channel'],
          recipient_role: params[2] as WhatsAppOutboundJobRow['recipient_role'],
          workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
          lead_id: params[4] as number | null,
          webinar_registration_id: params[5] as number | null,
          downline_id: params[6] as number | null,
          phone_key: String(params[7] || ''),
          destination_phone: String(params[8] || ''),
          destination_ref: params[9] as string | null,
          recipient_name: String(params[10] || ''),
          payload: JSON.parse(String(params[11])),
          status: 'pending',
          provider: null,
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[12] || 5),
          scheduled_for: String(params[13]),
          expires_at: params[14] as string | null,
          next_attempt_at: String(params[13]),
          locked_at: null,
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        };
        jobs.push(job);
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*SET status = 'cancelled'/i.test(text)) {
        let count = 0;
        const leadId = Number(params[0]);
        for (const j of jobs) {
          if (
            j.lead_id === leadId &&
            ['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(j.status)
          ) {
            if (/workflow = ANY/i.test(text)) {
              const allowed = Array.isArray(params[2]) ? (params[2] as string[]) : [];
              if (!allowed.includes(j.workflow)) continue;
            }
            j.status = 'cancelled';
            j.cancel_reason = String(params[1] || '');
            count += 1;
          }
        }
        return { rows: Array.from({ length: count }, (_, idx) => ({ id: idx + 1 })) as unknown as T[], rowCount: count };
      }
      if (/SELECT \* FROM whatsapp_outbound_jobs WHERE id = \$1 LIMIT 1/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        return { rows: job ? ([{ ...job }] as unknown as T[]) : [], rowCount: job ? 1 : 0 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'[\s\S]*WHERE id = \$1/i.test(text)) {
        const job = jobs.find(
          (j) => j.id === Number(params[0]) && ['pending', 'failed_retryable'].includes(j.status)
        );
        if (!job) return { rows: [], rowCount: 0 };
        job.status = 'processing';
        job.attempts += 1;
        return { rows: [{ ...job }] as unknown as T[], rowCount: 1 };
      }
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'/i.test(text)) {
        const job = jobs.find((j) => j.id === Number(params[0]));
        if (job) {
          job.status = 'accepted';
          job.provider = String(params[1]);
        }
        return { rows: [], rowCount: job ? 1 : 0 };
      }
      if (/FROM whatsapp_outbound_jobs[\s\S]*status IN \('processing', 'uncertain_timeout'\)/i.test(text)) {
        const cnt = jobs.filter(
          (j) =>
            j.lead_id === Number(params[0]) &&
            ['processing', 'uncertain_timeout'].includes(j.status)
        ).length;
        return { rows: [{ cnt }] as unknown as T[], rowCount: 1 };
      }

      // ---- privacy ----
      if (/INSERT INTO privacy_audit_events/i.test(text)) {
        const rec = { id: nextAuditId++, details: JSON.parse(String(params[3])) };
        auditEvents.push(rec);
        return { rows: [{ id: rec.id }] as unknown as T[], rowCount: 1 };
      }
      if (/DELETE FROM whatsapp_referrals WHERE phone_key = \$1/i.test(text)) {
        const key = String(params[0]);
        const before = referrals.length;
        for (let i = referrals.length - 1; i >= 0; i -= 1) {
          if (referrals[i].phone_key === key) referrals.splice(i, 1);
        }
        return { rows: [], rowCount: before - referrals.length };
      }
      if (/SELECT COUNT\(\*\)::int AS cnt FROM/i.test(text)) {
        return { rows: [{ cnt: 0 }] as unknown as T[], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  // Snapshot-rollback transaction wrapper to test atomic rollback accurately!
  const withTransaction = async <T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> => {
    const run = async () => {
      const snapLeads = structuredClone(leads);
      const snapIntents = structuredClone(intents);
      const snapBookings = structuredClone(bookings);
      const snapEvents = structuredClone(webhookEvents);
      const snapJobs = structuredClone(jobs);
      try {
        return await fn(runner);
      } catch (err) {
        leads.length = 0;
        leads.push(...snapLeads);
        intents.length = 0;
        intents.push(...snapIntents);
        bookings.length = 0;
        bookings.push(...snapBookings);
        webhookEvents.length = 0;
        webhookEvents.push(...snapEvents);
        jobs.length = 0;
        jobs.push(...snapJobs);
        throw err;
      }
    };
    const p = txChain.then(run, run);
    txChain = p.catch(() => {});
    return p;
  };

  return {
    runner,
    withTransaction,
    leads,
    downlines,
    intents,
    bookings,
    webhookEvents,
    jobs,
    auditEvents,
    referrals,
    getNowMs: () => nowMs,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    setFailOnJobInsert: (v: boolean) => {
      failOnJobInsert = v;
    },
  };
}

function makeFakeSenders() {
  const waSent: Array<{ workflow: string; destinationPhone: string; variables: Record<string, string> }> = [];
  const tgSent: Array<{ downlineId: number; workflow: string; formattedText: string }> = [];

  const sendWhatsAppNotification = async (req: {
    workflow: LeadWhatsAppWorkflowId;
    destinationPhone: string;
    variables: Record<string, string>;
  }): Promise<WhatsAppSendResult> => {
    waSent.push({ workflow: req.workflow, destinationPhone: req.destinationPhone, variables: { ...req.variables } });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'wanotifier',
      workflow: req.workflow,
      recipientPhone: req.destinationPhone,
      httpStatus: 200,
      providerMessageId: `wa_${waSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  const sendTelegramNotification = async (req: TelegramSendRequest): Promise<WhatsAppSendResult> => {
    const formatted = formatDownlineTelegramMessage(
      req.workflow as DownlineTelegramWorkflowId,
      req.variables as never
    );
    tgSent.push({ downlineId: req.downlineId ?? 0, workflow: req.workflow, formattedText: formatted.text });
    return {
      ok: true,
      accepted: true,
      deliveryConfirmed: false,
      reconciliationRequired: false,
      state: 'accepted',
      retryable: false,
      provider: 'telegram',
      workflow: req.workflow as DownlineTelegramWorkflowId,
      recipientPhone: null,
      httpStatus: 200,
      providerMessageId: `tg_${tgSent.length}`,
      providerResponse: { ok: true },
      errorCategory: null,
      errorCode: null,
      errorMessage: null,
      attempts: 1,
    };
  };

  return { waSent, tgSent, sendWhatsAppNotification, sendTelegramNotification };
}

function invokeJsonRoute(
  handler: (req: Request, res: Response) => Promise<void>,
  opts: { body?: Record<string, unknown>; headers?: Record<string, string>; ip?: string }
): Promise<{ status: number; json: Record<string, unknown>; headers: Record<string, string> }> {
  return new Promise((resolve) => {
    let statusCode = 200;
    const outHeaders: Record<string, string> = {};
    const req = {
      body: opts.body ?? {},
      headers: opts.headers ?? {},
      query: {},
      ip: opts.ip ?? '127.0.0.1',
      socket: { remoteAddress: opts.ip ?? '127.0.0.1' },
    } as unknown as Request;
    const res = {
      setHeader(k: string, v: string) {
        outHeaders[k.toLowerCase()] = String(v);
        return res;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: Record<string, unknown>) {
        resolve({ status: statusCode, json: payload, headers: outHeaders });
        return res;
      },
    } as unknown as Response;
    void handler(req, res);
  });
}

function invokeSignedCalWebhook(
  handler: ReturnType<typeof createCalIdWebhookHandler>,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
  const sig = `sha256=${crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex')}`;
  return new Promise((resolve) => {
    let statusCode = 200;
    const req = {
      body,
      rawBody,
      headers: { 'x-cal-signature-256': sig },
      query: {},
    } as unknown as Request;
    const res = {
      setHeader() {
        return res;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: Record<string, unknown>) {
        resolve({ status: statusCode, json: payload });
        return res;
      },
    } as unknown as Response;
    void handler(req, res);
  });
}

function makeCalWebhookBody(opts: {
  triggerEvent: 'BOOKING_CREATED' | 'BOOKING_RESCHEDULED' | 'BOOKING_CANCELLED';
  uid: string;
  bookingId?: number;
  rescheduleUid?: string;
  createdAt?: string;
  startTime?: string;
  endTime?: string;
  phone?: string;
  refPrimary?: unknown;
  refSecondary?: unknown;
  omitRefPrimary?: boolean;
  omitRefSecondary?: boolean;
}) {
  const responses: Record<string, unknown> = {};
  if (opts.phone !== undefined) {
    responses.attendeePhoneNumber = { label: 'Phone', value: opts.phone, isHidden: false };
  }
  if (!opts.omitRefPrimary && opts.refPrimary !== undefined) {
    responses.cwf_booking_ref = { label: 'cwf_booking_ref', value: opts.refPrimary, isHidden: true };
  }
  const userFieldsResponses: Record<string, unknown> = {};
  if (!opts.omitRefSecondary && opts.refSecondary !== undefined) {
    userFieldsResponses.cwf_booking_ref = { label: 'cwf_booking_ref', value: opts.refSecondary, isHidden: true };
  }
  return {
    triggerEvent: opts.triggerEvent,
    createdAt: opts.createdAt ?? '2026-12-30T10:05:00.000Z',
    payload: {
      uid: opts.uid,
      bookingId: opts.bookingId ?? 12345,
      ...(opts.rescheduleUid ? { rescheduleUid: opts.rescheduleUid } : {}),
      title: 'Business Opportunity Briefing',
      startTime: opts.startTime ?? '2026-12-31T04:30:00.000Z',
      endTime: opts.endTime ?? '2026-12-31T04:45:00.000Z',
      responses,
      userFieldsResponses,
      ...(opts.triggerEvent === 'BOOKING_CANCELLED' ? {} : { metadata: {} }),
    },
  };
}

describe('P2.4.1.5.C.1 Lead auth & opaque booking reference generation', () => {
  it('issues opaque references containing no PII and bounded TTL', () => {
    const gen = generateCalIdBookingRef();
    assert.equal(isValidCalIdBookingRefFormat(gen.rawRef), true);
    assert.equal(isValidCalIdBookingRef(gen.rawRef), true);
    assert.match(gen.refHash, /^[0-9a-f]{64}$/);
    assert.equal(gen.refHash, hashCalIdBookingRef(gen.rawRef));
    assert.ok(gen.refHint.startsWith('cwf1_...'));
    assert.equal(gen.refHint.includes(gen.rawRef), false);
    assert.equal(resolveCalIdIntentTtlMs({}), 120 * 60 * 1000);
    assert.equal(resolveCalIdIntentTtlMs({ CAL_ID_INTENT_TTL_MINUTES: '5' }), 15 * 60 * 1000);
    assert.equal(resolveCalIdIntentTtlMs({ CAL_ID_INTENT_TTL_MINUTES: '999' }), 240 * 60 * 1000);
  });

  it('signs and verifies domain-separated lead capability tokens', () => {
    const tok = issueLeadBookingAuthToken(
      { leadId: 42, sessionId: 'fs_abc1234567' },
      { env: TEST_ENV, nowMs: 1_000_000 }
    );
    const ok = verifyLeadBookingAuthToken(tok, {
      expectedSessionId: 'fs_abc1234567',
      env: TEST_ENV,
      nowMs: 1_005_000,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.ok && ok.claims.lid, 42);

    // Wrong session rejected
    const badSess = verifyLeadBookingAuthToken(tok, {
      expectedSessionId: 'fs_different',
      env: TEST_ENV,
      nowMs: 1_005_000,
    });
    assert.equal(badSess.ok, false);
    assert.equal(!badSess.ok && badSess.code, 'SESSION_MISMATCH');

    // Tampered token rejected
    const tampered = `${tok.slice(0, -1)}${tok.endsWith('a') ? 'b' : 'a'}`;
    assert.equal(
      verifyLeadBookingAuthToken(tampered, { expectedSessionId: 'fs_abc1234567', env: TEST_ENV, nowMs: 1_005_000 }).ok,
      false
    );

    // Expired token rejected
    const exp = verifyLeadBookingAuthToken(tok, {
      expectedSessionId: 'fs_abc1234567',
      env: TEST_ENV,
      nowMs: 1_000_000 + 25 * 60 * 60 * 1000,
    });
    assert.equal(exp.ok, false);
    assert.equal(!exp.ok && exp.code, 'EXPIRED_LEAD_AUTH_TOKEN');
  });

  it('authorises intent issuance, revokes prior active intent, and blocks unauthorised/cross-lead requests', async () => {
    const db = createC1MockDb();
    db.leads.push(makeLead({ id: 101, session_id: 'fs_session_101' }));
    db.leads.push(makeLead({ id: 202, session_id: 'fs_session_202', phone: '919876500000' }));

    const handler = createCalIdBookingIntentHandler({
      withTransactionFn: db.withTransaction as never,
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
      ipRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 10, maxGlobal: 50 }),
      leadRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 10, maxGlobal: 50 }),
    });

    const tok101 = issueLeadBookingAuthToken({ leadId: 101, sessionId: 'fs_session_101' }, { env: TEST_ENV, nowMs: db.getNowMs() });

    // Missing token -> 401
    const rMissing = await invokeJsonRoute(handler, { body: { session_id: 'fs_session_101', lead_id: 101 } });
    assert.equal(rMissing.status, 401);

    // Cross-lead attempt with lead 101 token targeting lead 202 -> 403
    const rCross = await invokeJsonRoute(handler, {
      headers: { authorization: `Bearer ${tok101}` },
      body: { session_id: 'fs_session_101', lead_id: 202 },
    });
    assert.equal(rCross.status, 403);
    assert.equal(rCross.json.code, 'FORBIDDEN_LEAD_MISMATCH');

    // Valid issuance #1 -> 201, stores ONLY hash (never raw ref)
    const r1 = await invokeJsonRoute(handler, {
      headers: { authorization: `Bearer ${tok101}` },
      body: { session_id: 'fs_session_101', lead_id: 101 },
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.headers['referrer-policy'], 'no-referrer');
    assert.match(String(r1.headers['cache-control']), /no-store/);
    const rawRef1 = String(r1.json.booking_ref);
    assert.equal(isValidCalIdBookingRefFormat(rawRef1), true);
    assert.equal(db.intents.length, 1);
    assert.equal(JSON.stringify(db.intents).includes(rawRef1), false);

    // Re-issuance revokes prior active intent (max 1 active intent per lead)
    const r2 = await invokeJsonRoute(handler, {
      headers: { authorization: `Bearer ${tok101}` },
      body: { session_id: 'fs_session_101', lead_id: 101 },
    });
    assert.equal(r2.status, 201);
    assert.equal(db.intents.filter((i) => i.status === 'active').length, 1);
    assert.equal(db.intents[0].status, 'revoked');
  });
});

describe('P2.4.1.5.C.1 Webhook parsing & full lifecycle correlation', () => {
  it('ignores payload.metadata for ref extraction and detects conflicts cleanly', () => {
    const refA = generateCalIdBookingRef().rawRef;
    const refB = generateCalIdBookingRef().rawRef;

    assert.equal(
      extractCalIdBookingRef({ payload: { metadata: { cwf_booking_ref: refA } } }).status,
      'missing'
    );
    assert.equal(
      extractCalIdBookingRef({
        payload: {
          responses: { cwf_booking_ref: { value: refA, isHidden: true } },
          userFieldsResponses: { cwf_booking_ref: { value: refB, isHidden: true } },
        },
      }).status,
      'conflict'
    );
    assert.equal(
      extractCalIdBookingRef({
        payload: {
          responses: { cwf_booking_ref: { value: 'CWF-BAD', isHidden: true } },
        },
      }).status,
      'malformed'
    );
    const valid = extractCalIdBookingRef({
      payload: {
        responses: { cwf_booking_ref: { value: refA, isHidden: true } },
        userFieldsResponses: { cwf_booking_ref: { value: refA, isHidden: true } },
      },
    });
    assert.equal(valid.status, 'valid');
    assert.equal(valid.bothLocationsPresent, true);
    assert.equal(valid.refHash, hashCalIdBookingRef(refA));

    const lc = extractCalIdVerifiedLifecycleFields({
      payload: {
        uid: 'uid_abc',
        bookingId: 987654,
        rescheduleUid: 'uid_orig',
        startTime: '2026-12-31T04:30:00.000Z',
        endTime: '2026-12-31T04:45:00.000Z',
      },
    });
    assert.equal(lc.bookingUid, 'uid_abc');
    assert.equal(lc.calBookingId, 987654);
    assert.equal(lc.rescheduleUid, 'uid_orig');
    assert.equal(lc.startTimeIso, '2026-12-31T04:30:00.000Z');
    assert.equal(lc.endTimeIso, '2026-12-31T04:45:00.000Z');
  });

  it('executes verified CREATED -> RESCHEDULED (after intent expiry!) -> CANCELLED, preserving sponsor, dedup, physical venue, and never storing raw refs', async () => {
    const db = createC1MockDb('2026-12-30T10:00:00.000Z');
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'), makeDownline(2, 'Neelkanth Mehta', 'NEEL'));
    db.leads.push(makeLead({ id: 101, assigned_downline_id: 2, sponsor_id: 'NEEL' }));
    const senders = makeFakeSenders();

    const intentHandler = createCalIdBookingIntentHandler({
      withTransactionFn: db.withTransaction as never,
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
      ipRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
      leadRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
    });
    const webhookHandler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
    });

    const tok = issueLeadBookingAuthToken({ leadId: 101, sessionId: 'fs_test_session_101' }, { env: TEST_ENV, nowMs: db.getNowMs() });
    const intentRes = await invokeJsonRoute(intentHandler, {
      headers: { authorization: `Bearer ${tok}` },
      body: { session_id: 'fs_test_session_101', lead_id: 101 },
    });
    const rawRef = String(intentRes.json.booking_ref);

    // 1. BOOKING_CREATED
    const cRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'cal_uid_orig_A',
        bookingId: 1001,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
        startTime: '2026-12-31T04:30:00.000Z',
        endTime: '2026-12-31T04:45:00.000Z',
      })
    );
    assert.equal(cRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(db.intents[0].status, 'consumed');
    assert.equal(db.intents[0].consumed_booking_uid, 'cal_uid_orig_A');
    assert.equal(db.bookings.length, 1);
    assert.equal(db.bookings[0].status, 'active');
    assert.equal(db.leads[0].cal_booking_uid, 'cal_uid_orig_A');
    assert.equal(senders.waSent.length, 1);
    assert.ok(senders.waSent[0].variables.venueOrMode.includes(DEFAULT_PHYSICAL_MEETING_VENUE));
    assert.equal(senders.waSent[0].variables.joinUrl, DEFAULT_PHYSICAL_MEETING_MAPS_URL);
    assert.equal(senders.tgSent.length, 2); // sponsor (2) + proprietor (1)

    // Raw bearer reference NEVER persisted in webhook_events
    assert.equal(JSON.stringify(db.webhookEvents).includes(rawRef), false);

    // Duplicate BOOKING_CREATED is idempotent
    const dupRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'cal_uid_orig_A',
        bookingId: 1001,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
        startTime: '2026-12-31T04:30:00.000Z',
        endTime: '2026-12-31T04:45:00.000Z',
      })
    );
    assert.equal(dupRes.json.deduplicated, true);
    assert.equal(senders.waSent.length, 1);

    // Consumed ref reused with unrelated UID fails closed
    const reuseRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'cal_uid_attacker_X',
        bookingId: 9999,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
      })
    );
    assert.equal(reuseRes.json.reason, 'CONSUMED_REF_UID_CONFLICT');
    assert.equal(db.bookings.some((b) => b.booking_uid === 'cal_uid_attacker_X'), false);

    // Advance clock PAST 2-hour intent expiry -> lifecycle events MUST STILL SUCCEED!
    db.advanceMs(5 * 60 * 60 * 1000);

    // 2. BOOKING_RESCHEDULED (A -> B)
    const rRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_RESCHEDULED',
        uid: 'cal_uid_repl_B',
        rescheduleUid: 'cal_uid_orig_A',
        bookingId: 1002,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
        startTime: '2026-12-31T05:30:00.000Z',
        endTime: '2026-12-31T05:45:00.000Z',
      })
    );
    assert.equal(rRes.status, 200);
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_orig_A')?.status, 'superseded');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_orig_A')?.superseded_by_booking_uid, 'cal_uid_repl_B');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_repl_B')?.status, 'active');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_repl_B')?.root_booking_uid, 'cal_uid_orig_A');
    assert.equal(db.leads[0].cal_booking_uid, 'cal_uid_repl_B');

    // Superseded cancellation (for A) MUST NOT cancel replacement booking B!
    const oldCancel = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CANCELLED',
        uid: 'cal_uid_orig_A',
        bookingId: 1001,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
      })
    );
    assert.equal(oldCancel.json.reason, 'CANCEL_SUPERSEDED_BOOKING_UID');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_repl_B')?.status, 'active');
    assert.equal(db.leads[0].booking_status, 'booked');

    // Conservative multi-hop reschedule (B -> C) MUST route to manual_review without mutating B!
    const hop2 = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_RESCHEDULED',
        uid: 'cal_uid_hop_C',
        rescheduleUid: 'cal_uid_repl_B',
        bookingId: 1003,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
        startTime: '2026-12-31T06:30:00.000Z',
        endTime: '2026-12-31T06:45:00.000Z',
      })
    );
    assert.equal(hop2.json.reason, 'MULTI_HOP_RESCHEDULE_REVIEW');
    assert.equal(db.leads[0].cal_booking_uid, 'cal_uid_repl_B');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_repl_B')?.status, 'active');

    // 3. BOOKING_CANCELLED for replacement booking B
    const canRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CANCELLED',
        uid: 'cal_uid_repl_B',
        bookingId: 1002,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
      })
    );
    assert.equal(canRes.json.cancelled, true);
    assert.equal(db.bookings.find((b) => b.booking_uid === 'cal_uid_repl_B')?.status, 'cancelled');
    assert.equal(db.leads[0].booking_status, 'lead');

    // Delayed BOOKING_CREATED for cancelled booking must NOT resurrect it!
    const lateCreate = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'cal_uid_repl_B',
        bookingId: 1002,
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
      })
    );
    assert.equal(lateCreate.json.ignored, true);
    assert.equal(lateCreate.json.reason, 'DELAYED_CREATE_AFTER_CANCEL');
    assert.equal(db.leads[0].booking_status, 'lead');
  });

  it('prevents concurrent double consumption of one booking intent and blocks replacement UID theft', async () => {
    const db = createC1MockDb('2026-12-30T10:00:00.000Z');
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'));
    db.leads.push(
      makeLead({ id: 101, session_id: 'fs_test_101', phone: '919876543210', assigned_downline_id: 1, sponsor_id: 'RAJIV' }),
      makeLead({ id: 202, session_id: 'fs_test_202', phone: '919876500202', assigned_downline_id: 1, sponsor_id: 'RAJIV' })
    );
    const senders = makeFakeSenders();

    const intentHandler = createCalIdBookingIntentHandler({
      withTransactionFn: db.withTransaction as never,
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
      ipRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
      leadRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
    });
    const webhookHandler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => ({
        ...TEST_ENV,
        WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false', // kill-switch check
      }),
    });

    const tok1 = issueLeadBookingAuthToken({ leadId: 101, sessionId: 'fs_test_101' }, { env: TEST_ENV, nowMs: db.getNowMs() });
    const issued1 = await invokeJsonRoute(intentHandler, {
      headers: { authorization: `Bearer ${tok1}` },
      body: { session_id: 'fs_test_101', lead_id: 101 },
    });
    assert.equal(issued1.status, 201);
    const ref1 = String(issued1.json.booking_ref);

    // Concurrent BOOKING_CREATED race on the SAME ref with two different UIDs
    const [rA, rB] = await Promise.all([
      invokeSignedCalWebhook(
        webhookHandler,
        makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'race_uid_1', phone: '+919876543210', refPrimary: ref1, refSecondary: ref1 })
      ),
      invokeSignedCalWebhook(
        webhookHandler,
        makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'race_uid_2', phone: '+919876543210', refPrimary: ref1, refSecondary: ref1 })
      ),
    ]);
    await new Promise((r) => setTimeout(r, 30));

    const successes = [rA, rB].filter((r) => r.json.reason === undefined && r.json.ok === true && !r.json.status);
    const conflicts = [rA, rB].filter((r) => r.json.reason === 'CONSUMED_REF_UID_CONFLICT');
    assert.equal(successes.length, 1, `Expected 1 success, got: ${JSON.stringify({ rA: rA.json, rB: rB.json, bookings: db.bookings.length })}`);
    assert.equal(conflicts.length, 1, `Expected 1 conflict, got: ${JSON.stringify({ rA: rA.json, rB: rB.json })}`);
    assert.equal(db.bookings.length, 1);

    // Sponsor === Proprietor deduplication: only 1 Telegram message sent!
    assert.equal(senders.tgSent.length, 1);
    // WA kill switch enforced: 0 WhatsApp messages dispatched!
    assert.equal(senders.waSent.length, 0);

    // Lead 202 owns its own booking UID; Lead 101's reschedule MUST NOT steal it!
    const tok2 = issueLeadBookingAuthToken({ leadId: 202, sessionId: 'fs_test_202' }, { env: TEST_ENV, nowMs: db.getNowMs() });
    const issued2 = await invokeJsonRoute(intentHandler, {
      headers: { authorization: `Bearer ${tok2}` },
      body: { session_id: 'fs_test_202', lead_id: 202 },
    });
    assert.equal(issued2.status, 201);
    const ref2 = String(issued2.json.booking_ref);
    await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'lead202_owned_uid', phone: '+919876500202', refPrimary: ref2, refSecondary: ref2 })
    );
    const theft = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_RESCHEDULED',
        uid: 'lead202_owned_uid',
        rescheduleUid: db.bookings[0].booking_uid,
        phone: '+919876543210',
        refPrimary: ref1,
        refSecondary: ref1,
      })
    );
    assert.equal(theft.json.reason, 'BOOKING_UID_OWNERSHIP_CONFLICT');
    assert.equal(db.bookings.find((b) => b.booking_uid === 'lead202_owned_uid')?.lead_id, 202);
  });

  it('rejects missing, expired, unknown, phone-edited, and conflicting refs without mutations or notifications', async () => {
    const db = createC1MockDb('2026-12-30T10:00:00.000Z');
    db.leads.push(makeLead({ id: 101, phone: '919876543210' }));
    db.leads.push(makeLead({ id: 202, session_id: 'fs_test_202', phone: '919876599999' }));
    const senders = makeFakeSenders();

    const intentHandler = createCalIdBookingIntentHandler({
      withTransactionFn: db.withTransaction as never,
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
      ipRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
      leadRateLimiter: createAdminAuthRateLimiter({ windowMs: 60_000, maxPerIp: 20, maxGlobal: 50 }),
    });
    const webhookHandler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
    });

    const tok = issueLeadBookingAuthToken({ leadId: 101, sessionId: 'fs_test_session_101' }, { env: TEST_ENV, nowMs: db.getNowMs() });
    const issued = await invokeJsonRoute(intentHandler, {
      headers: { authorization: `Bearer ${tok}` },
      body: { session_id: 'fs_test_session_101', lead_id: 101 },
    });
    const rawRef = String(issued.json.booking_ref);

    // Missing ref (phone-only initial booking) -> fails closed!
    const rMiss = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'u_miss', phone: '+919876543210', omitRefPrimary: true, omitRefSecondary: true })
    );
    assert.equal(rMiss.json.reason, 'MISSING_BOOKING_REF');

    // Unknown valid-format ref -> fails closed!
    const unknownRef = generateCalIdBookingRef().rawRef;
    const rUnk = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'u_unk', phone: '+919876543210', refPrimary: unknownRef, refSecondary: unknownRef })
    );
    assert.equal(rUnk.json.reason, 'UNKNOWN_BOOKING_REF');

    // Conflicting ref paths -> fails closed!
    const rConf = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'u_conf', phone: '+919876543210', refPrimary: rawRef, refSecondary: unknownRef })
    );
    assert.equal(rConf.json.reason, 'CONFLICTING_BOOKING_REF');

    // Edited phone belonging to another lead (202) -> fails closed!
    const rPhone = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({ triggerEvent: 'BOOKING_CREATED', uid: 'u_phone', phone: '+919876599999', refPrimary: rawRef, refSecondary: rawRef })
    );
    assert.equal(rPhone.json.reason, 'PHONE_INTENT_MISMATCH');

    // Advance past expiry -> EXPIRED_BOOKING_REF (createdAt is also after expiry!)
    db.advanceMs(3 * 60 * 60 * 1000);
    const rExp = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'u_exp',
        createdAt: new Date(db.getNowMs()).toISOString(),
        phone: '+919876543210',
        refPrimary: rawRef,
        refSecondary: rawRef,
      })
    );
    assert.equal(rExp.json.reason, 'EXPIRED_BOOKING_REF');

    assert.equal(db.bookings.length, 0);
    assert.equal(db.leads[0].booking_status, 'lead');
    assert.equal(db.leads[1].booking_status, 'lead');
    assert.equal(senders.waSent.length, 0);
    assert.equal(senders.tgSent.length, 0);
  });

  it('handles atomic rollback, historical UID-only reschedule/cancel, and privacy erasure cleanly', async () => {
    const db = createC1MockDb('2026-12-30T10:00:00.000Z');
    db.downlines.push(makeDownline(1, 'Rajiv Mehta', 'RAJIV'));
    db.leads.push(makeLead({ id: 101, assigned_downline_id: 1, sponsor_id: 'RAJIV' }));
    db.leads.push(
      makeLead({
        id: 303,
        session_id: 'fs_legacy',
        phone: '919876511111',
        booking_status: 'booked',
        cal_booking_uid: 'legacy_uid_303',
        appointment_start_at: '2026-12-31T04:30:00.000Z',
        assigned_downline_id: 1,
      })
    );
    const senders = makeFakeSenders();

    const webhookHandler = createCalIdWebhookHandler({
      getWebhookSecret: () => TEST_WEBHOOK_SECRET,
      isProduction: () => false,
      queryFn: db.runner.query as never,
      withTransactionFn: db.withTransaction as never,
      notifyRunner: db.runner,
      sendWhatsAppNotification: senders.sendWhatsAppNotification as never,
      sendTelegramNotification: senders.sendTelegramNotification,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      getNowMs: db.getNowMs,
      getEnv: () => TEST_ENV,
    });

    // Historical booking reschedule via established UID + matching phone (no ref) succeeds
    const legRes = await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_RESCHEDULED',
        uid: 'legacy_uid_303_repl',
        rescheduleUid: 'legacy_uid_303',
        phone: '+919876511111',
        omitRefPrimary: true,
        omitRefSecondary: true,
        startTime: '2026-12-31T06:00:00.000Z',
        endTime: '2026-12-31T06:45:00.000Z',
      })
    );
    assert.equal(legRes.status, 200);
    assert.equal(db.leads.find((l) => l.id === 303)?.cal_booking_uid, 'legacy_uid_303_repl');

    // Atomic rollback on job insert failure leaves intent ACTIVE and ZERO bookings
    const gen = generateCalIdBookingRef();
    db.intents.push({
      id: 77,
      ref_hash: gen.refHash,
      ref_hint: gen.refHint,
      lead_id: 101,
      session_id: 'fs_test_session_101',
      phone_key: '9876543210',
      assigned_downline_id: 1,
      sponsor_id: 'RAJIV',
      cal_event_link: 'rajivmehta/bopp-meeting',
      status: 'active',
      consumed_booking_uid: null,
      consumed_booking_id: null,
      consumed_at: null,
      revoked_at: null,
      revoke_reason: null,
      expires_at: '2026-12-30T12:00:00.000Z',
      created_at: '2026-12-30T10:00:00.000Z',
      updated_at: '2026-12-30T10:00:00.000Z',
    });
    db.setFailOnJobInsert(true);
    await invokeSignedCalWebhook(
      webhookHandler,
      makeCalWebhookBody({
        triggerEvent: 'BOOKING_CREATED',
        uid: 'u_rollback_1',
        phone: '+919876543210',
        refPrimary: gen.rawRef,
        refSecondary: gen.rawRef,
      })
    );
    assert.equal(db.intents[0].status, 'active');
    assert.equal(db.bookings.length, 0);
    db.setFailOnJobInsert(false);

    // Privacy erasure deletes intent & bookings for erased lead cleanly
    const erasure = await executeControlledManualLeadErasure(db.runner, {
      leadId: 101,
      privacyRequestId: 1,
      actorRef: 'admin_test',
      assessedAtMs: db.getNowMs(),
      basis: 'verified_erasure_request',
      identityVerified: true,
    });
    assert.equal(erasure.erased, true);
    assert.equal(erasure.counts.deletedCalIdIntents, 1);
    assert.equal(db.intents.length, 0);
    const findings = await scanResidualPiiForLead(db.runner, {
      name: 'Ananya Kulkarni',
      email: 'ananya@example.com',
      sessionId: 'fs_test_session_101',
      phoneKey: '9876543210',
      auditEventId: erasure.auditEventId!,
      privacyRequestId: 1,
      expectSharedPhoneRecordsRemoved: true,
      expectSessionScrubbed: true,
    });
    assert.deepEqual(findings, []);
  });

  it('verifies embed parameter propagation, validation, and fail-closed UI wiring', () => {
    const validRef = generateCalIdBookingRef().rawRef;
    const url = buildCalIdBookingUrl('https://cal.id/rajivmehta/bopp-meeting', {
      name: 'Ananya',
      email: 'ananya@example.com',
      phone: '9876543210',
      bookingRef: validRef,
    });
    assert.ok(url.includes(`cwf_booking_ref=${validRef}`));
    assert.ok(url.includes('phone=%2B919876543210'));

    const badUrl = buildCalIdBookingUrl('https://cal.id/rajivmehta/bopp-meeting', {
      bookingRef: 'not-a-valid-ref',
    });
    assert.equal(badUrl.includes('cwf_booking_ref'), false);

    const embedHtml = fs.readFileSync(path.resolve('public/cal-id-embed.html'), 'utf8');
    assert.ok(embedHtml.includes('cwf_booking_ref'));
    assert.ok(embedHtml.includes('/^cwf1_[0-9a-f]{32}$/'));
    assert.ok(embedHtml.includes('inlineOptions.config.cwf_booking_ref = bookingRef'));
    assert.ok(embedHtml.includes('name="referrer" content="no-referrer"'));

    const funnelSrc = fs.readFileSync(path.resolve('src/pages/ProspectFunnel.tsx'), 'utf8');
    assert.ok(funnelSrc.includes('/api/cal-id/booking-intent'));
    assert.ok(funnelSrc.includes('Retry Secure Booking'));
    assert.ok(funnelSrc.includes('bookingRef={activeCalBookingRef}'));
  });
});
