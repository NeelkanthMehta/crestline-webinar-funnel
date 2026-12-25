import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createCronExecutionBudget } from '../cronBudget.ts';
import { runWhatsAppCronCycle } from '../cronJobs.ts';
import { type DownlineRecord, normalizePhoneKey, type QueryRunner } from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import {
  deriveWhatsAppDeliveryStages,
  type TelegramSendRequest,
  type WhatsAppOutboundJobRow,
} from '../notificationJobs.ts';
import { cancelBookingRemindersForLead } from '../notificationScheduler.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';
import { postProviderJson } from '../whatsappHttp.ts';

const BASE_NOW_MS = Date.parse('2026-12-25T10:00:00.000Z');
const FUTURE_START_ISO = new Date(BASE_NOW_MS + 30 * 60 * 1000).toISOString();
const FUTURE_EPOCH_SEC = Math.floor(Date.parse(FUTURE_START_ISO) / 1000);
const PAST_START_ISO = new Date(BASE_NOW_MS - 4 * 24 * 60 * 60 * 1000).toISOString();
const RECENT_ANCHOR_ISO = new Date(BASE_NOW_MS - 45 * 60 * 1000).toISOString();

interface P0CLead {
  id: number;
  session_id: string;
  name: string;
  phone: string;
  email: string | null;
  ref_id: string;
  sponsor_id: string | null;
  referral_phone: string | null;
  assigned_downline_id: number | null;
  assignment_source: string | null;
  booking_status: 'lead' | 'booked' | 'attended' | 'closed';
  webinar_id: string | null;
  cal_booking_uid?: string | null;
  appointment_start_at: string | null;
  appointment_join_url: string | null;
  booked_at: string | null;
  created_at: string;
  nudge_anchor_at: string | null;
  nudge_stage_sent: number;
  nudge_cancelled_at: string | null;
  booking_cancelled_at: string | null;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
  dropoff_nudge_sent: boolean;
  whatsapp_opt_in: boolean | null;
  whatsapp_opt_in_at: string | null;
  whatsapp_consent_source: string | null;
  whatsapp_consent_version: string | null;
  whatsapp_consent_text: string | null;
  whatsapp_opt_out: boolean;
  whatsapp_opt_out_at: string | null;
  whatsapp_suppressed: boolean;
  last_meaningful_interaction_at: string | null;
}

interface P0CWebinarReg {
  id: number;
  lead_id: number | null;
  webinar_id: string;
  webinar_title: string;
  webinar_start_utc: string | null;
  webinar_url: string;
  email: string;
  phone: string;
  full_name: string;
  status: 'confirmed' | 'pending_schedule' | 'cancelled';
  cancelled_at: string | null;
  created_at: string;
  reminder_24h_sent: boolean;
  reminder_1h_sent: boolean;
}

interface P0CTgAccount {
  downline_id: number;
  status: 'active' | 'blocked' | 'unbound';
  notifications_enabled: boolean;
  opted_out: boolean;
  telegram_user_id: number;
  telegram_chat_id: number;
}

interface P0CMessageLog {
  id: number;
  lead_id: number | null;
  phone_key: string;
  workflow: string;
  status: string;
  error_code: string | null;
  reconciled_at: string | null;
  created_at: string;
}

function createP0CMockDb(initialNowMs = BASE_NOW_MS) {
  let nowMs = initialNowMs;
  let nextLeadId = 90;
  let nextJobId = 1;
  const leads: P0CLead[] = [];
  const downlines: DownlineRecord[] = [];
  const webinarRegs: P0CWebinarReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const messageLogs: P0CMessageLog[] = [];
  const optOuts = new Set<string>();
  const uncertainPhones = new Set<string>();
  const uncertainLeadIds = new Set<number>();
  const tgAccounts: P0CTgAccount[] = [];
  const locksHeld = new Map<string, Promise<void>>();
  let advisoryLockCalls = 0;
  const advisoryLockKeys: string[] = [];
  let lockTimeoutSetCount = 0;

  const isoNow = () => new Date(nowMs).toISOString();
  const HOUR_MS = 60 * 60 * 1000;
  const OVERLAP_MS = 72 * HOUR_MS;

  function normJobPhone(j: WhatsAppOutboundJobRow): string {
    return normalizePhoneKey(j.phone_key || j.destination_phone);
  }

  function effectiveLeadAnchorMs(l: P0CLead): number {
    return Date.parse(l.nudge_anchor_at || l.created_at);
  }

  function effectiveJobAnchorMs(j: WhatsAppOutboundJobRow): number {
    const l = j.lead_id ? leads.find((item) => item.id === j.lead_id) : null;
    if (l) return effectiveLeadAnchorMs(l);
    return Date.parse(String(j.created_at));
  }

  function isActiveWebinarReg(wr: P0CWebinarReg): boolean {
    if (wr.status !== 'confirmed' && wr.status !== 'pending_schedule') return false;
    if (wr.cancelled_at) return false;
    if (wr.lead_id !== null) {
      const linked = leads.find((l) => l.id === wr.lead_id);
      if (!linked || linked.booking_cancelled_at) return false;
      if (
        linked.booking_status === 'lead' &&
        (!linked.webinar_id || linked.webinar_id === wr.webinar_id)
      ) {
        return false;
      }
    }
    if (wr.webinar_start_utc !== null) {
      return Date.parse(wr.webinar_start_utc) > nowMs;
    }
    return wr.status === 'pending_schedule';
  }

  function isActiveCalBooking(l: P0CLead): boolean {
    if (l.booking_status !== 'booked' || l.booking_cancelled_at || l.webinar_id) return false;
    if (l.appointment_start_at !== null) {
      return Date.parse(l.appointment_start_at) > nowMs;
    }
    return Boolean(
      (l.cal_booking_uid && l.cal_booking_uid.trim()) ||
        (l.booked_at && l.booked_at.trim())
    );
  }

  function hasActiveBookingForLead(lead: P0CLead): boolean {
    if (isActiveCalBooking(lead)) return true;
    return webinarRegs.some((wr) => wr.lead_id === lead.id && isActiveWebinarReg(wr));
  }

  function hasActiveBookingForPhone(phoneKey: string, excludeLeadId?: number): boolean {
    if (webinarRegs.some((wr) => normalizePhoneKey(wr.phone) === phoneKey && isActiveWebinarReg(wr))) {
      return true;
    }
    return leads.some((l) => {
      if (excludeLeadId !== undefined && l.id === excludeLeadId) return false;
      if (normalizePhoneKey(l.phone) !== phoneKey) return false;
      return isActiveCalBooking(l);
    });
  }

  function isLeadOpenEligible(l: P0CLead): boolean {
    return (
      l.booking_status === 'lead' &&
      !l.nudge_cancelled_at &&
      !l.booking_cancelled_at &&
      l.whatsapp_opt_in === true &&
      !l.whatsapp_opt_out &&
      !l.whatsapp_suppressed
    );
  }

  async function withTransaction<T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> {
    let releaseCurrent: (() => void) | null = null;
    const heldKeys: string[] = [];
    const txRunner: QueryRunner = {
      async query<R extends Record<string, unknown>>(
        text: string,
        params: unknown[] = []
      ): Promise<{ rows: R[]; rowCount: number | null }> {
        if (/SET LOCAL lock_timeout/i.test(text)) {
          lockTimeoutSetCount += 1;
          return { rows: [], rowCount: 0 };
        }
        if (/SELECT pg_advisory_xact_lock/i.test(text)) {
          advisoryLockCalls += 1;
          const key = `${String(params[0])}:${String(params[1])}`;
          advisoryLockKeys.push(key);
          while (locksHeld.has(key)) {
            await locksHeld.get(key);
          }
          const lockPromise = new Promise<void>((resolve) => {
            releaseCurrent = resolve;
          });
          locksHeld.set(key, lockPromise);
          heldKeys.push(key);
          return { rows: [], rowCount: 1 };
        }
        return runner.query<R>(text, params);
      },
    };
    try {
      return await fn(txRunner);
    } finally {
      for (const key of heldKeys) {
        locksHeld.delete(key);
      }
      if (releaseCurrent) (releaseCurrent as () => void)();
    }
  }

  const runner: QueryRunner = {
    async query<T extends Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> {
      // Stale processing recovery
      if (/UPDATE whatsapp_outbound_jobs[\s\S]*INTERVAL '5 minutes'/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      // Reconcile accepted flags
      if (/SELECT id, payload\s+FROM whatsapp_outbound_jobs\s+WHERE status = 'accepted'/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }

      // Outbox due jobs
      if (/FROM whatsapp_outbound_jobs\s+WHERE status IN \('pending', 'failed_retryable'\)/i.test(text)) {
        const due = jobs
          .filter(
            (j) =>
              (j.status === 'pending' || j.status === 'failed_retryable') &&
              new Date(j.next_attempt_at).getTime() <= nowMs &&
              j.attempts < j.max_attempts
          )
          .slice(0, Number(params[0] || 200));
        return { rows: due.map((j) => ({ ...j })) as unknown as T[], rowCount: due.length };
      }

      // Active booking check in cron pre-dispatch and leadCapture
      if (/UNION ALL\s+SELECT l_b\.id/i.test(text)) {
        const phoneKey = String(params[0]);
        const active = hasActiveBookingForPhone(phoneKey);
        return { rows: active ? ([{ id: 1 }] as unknown as T[]) : [], rowCount: active ? 1 : 0 };
      }

      // Existing journey lead lookup in leadCapture (Option C: NO 24h threshold)
      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text)) {
        const sessionId = String(params[0]);
        const phoneKey = String(params[1]);
        const matched = leads
          .filter((l) => {
            if (l.session_id !== sessionId) return false;
            if (normalizePhoneKey(l.phone) !== phoneKey) return false;
            const openWithin72h =
              l.booking_status === 'lead' &&
              !l.nudge_cancelled_at &&
              !l.booking_cancelled_at &&
              Date.parse(l.nudge_anchor_at || l.created_at) >= nowMs - OVERLAP_MS;
            return openWithin72h || hasActiveBookingForLead(l);
          })
          .sort((a, b) => b.id - a.id)[0];
        if (!matched) return { rows: [], rowCount: 0 };
        const dl = matched.assigned_downline_id
          ? downlines.find((d) => d.id === matched.assigned_downline_id)
          : null;
        return {
          rows: [
            {
              ...matched,
              assigned_sponsor_code: dl?.sponsor_code ?? null,
              has_active_booking: hasActiveBookingForLead(matched),
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }

      // Prior anchor lookup in leadCapture
      if (/SELECT COALESCE\(nudge_anchor_at, created_at::timestamptz\) AS anchor_at/i.test(text)) {
        const phoneKey = String(params[0]);
        const matched = leads
          .filter(
            (l) =>
              normalizePhoneKey(l.phone) === phoneKey &&
              l.booking_status === 'lead' &&
              !l.nudge_cancelled_at &&
              !l.booking_cancelled_at &&
              Date.parse(l.nudge_anchor_at || l.created_at) >= nowMs - 72 * 60 * 60 * 1000
          )
          .sort(
            (a, b) =>
              Date.parse(a.nudge_anchor_at || a.created_at) -
              Date.parse(b.nudge_anchor_at || b.created_at)
          )[0];
        return {
          rows: matched
            ? ([{ anchor_at: matched.nudge_anchor_at || matched.created_at }] as unknown as T[])
            : [],
          rowCount: matched ? 1 : 0,
        };
      }

      // INSERT INTO funnel_sessions / telemetry_events
      if (/INSERT INTO funnel_sessions/i.test(text) || /INSERT INTO telemetry_events/i.test(text)) {
        return { rows: [], rowCount: 1 };
      }

      // INSERT INTO leads
      if (/INSERT INTO leads/i.test(text)) {
        // Yield slightly to expose real concurrency races if lock were missing.
        await new Promise((r) => setTimeout(r, 15));
        const id = nextLeadId++;
        const lead: P0CLead = {
          id,
          session_id: String(params[0]),
          name: String(params[1]),
          phone: String(params[7]),
          email: (params[8] as string | null) ?? null,
          ref_id: String(params[9]),
          sponsor_id: (params[10] as string | null) ?? null,
          referral_phone: (params[11] as string | null) ?? null,
          assigned_downline_id: (params[12] as number | null) ?? null,
          assignment_source: (params[14] as string | null) ?? null,
          booking_status: 'lead',
          webinar_id: null,
          appointment_start_at: null,
          appointment_join_url: null,
          booked_at: null,
          created_at: String(params[18]),
          nudge_anchor_at: String(params[27]),
          nudge_stage_sent: 0,
          nudge_cancelled_at: null,
          booking_cancelled_at: null,
          reminder_24h_sent: false,
          reminder_1h_sent: false,
          dropoff_nudge_sent: false,
          whatsapp_opt_in: params[19] as boolean | null,
          whatsapp_opt_in_at: (params[20] as string | null) ?? null,
          whatsapp_consent_source: (params[21] as string | null) ?? null,
          whatsapp_consent_version: (params[22] as string | null) ?? null,
          whatsapp_consent_text: (params[23] as string | null) ?? null,
          whatsapp_opt_out: Boolean(params[24]),
          whatsapp_opt_out_at: (params[25] as string | null) ?? null,
          whatsapp_suppressed: Boolean(params[26]),
          last_meaningful_interaction_at: String(params[28]),
        };
        leads.push(lead);
        return { rows: [{ id }] as unknown as T[], rowCount: 1 };
      }

      // Reused lead UPDATE statements in leadCapture
      if (/UPDATE leads[\s\S]*SET whatsapp_opt_in = FALSE,[\s\S]*whatsapp_opt_out = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.whatsapp_opt_in = false;
          l.whatsapp_opt_out = true;
          l.whatsapp_opt_out_at = l.whatsapp_opt_out_at || String(params[1]);
          l.whatsapp_suppressed = true;
          if (!l.email && params[2]) l.email = String(params[2]);
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads[\s\S]*SET whatsapp_opt_in = FALSE,[\s\S]*whatsapp_consent_source/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.whatsapp_opt_in = false;
          if (params[1]) l.whatsapp_consent_source = String(params[1]);
          if (params[2]) l.whatsapp_consent_version = String(params[2]);
          if (!l.email && params[4]) l.email = String(params[4]);
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads[\s\S]*SET whatsapp_opt_in = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          l.whatsapp_opt_in = true;
          l.whatsapp_opt_in_at = l.whatsapp_opt_in_at || String(params[1]);
          if (!l.email && params[5]) l.email = String(params[5]);
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }
      if (/UPDATE leads[\s\S]*SET email = COALESCE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l && !l.email && params[1]) l.email = String(params[1]);
        return { rows: [], rowCount: l ? 1 : 0 };
      }

      // Downline lookup
      if (/SELECT \* FROM downlines WHERE id = \$1 AND is_active = TRUE/i.test(text)) {
        const dl = downlines.find((d) => d.id === Number(params[0]) && d.is_active);
        return { rows: dl ? ([{ ...dl }] as unknown as T[]) : [], rowCount: dl ? 1 : 0 };
      }

      // Telegram account eligibility lookup
      if (/SELECT \* FROM dl_telegram_accounts/i.test(text)) {
        const acct = tgAccounts.find((a) => a.downline_id === Number(params[0]) && a.status !== 'unbound');
        return { rows: acct ? ([{ ...acct }] as unknown as T[]) : [], rowCount: acct ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: nudge lead lookup
      if (/SELECT id, booking_status, created_at, nudge_anchor_at[\s\S]*FROM leads[\s\S]*WHERE id = \$1/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return { rows: l ? ([{ ...l }] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: webinar_registrations check for lead nudge (Option C active predicate)
      if (/SELECT wr\.id\s+FROM webinar_registrations wr[\s\S]*WHERE wr\.lead_id = \$1/i.test(text)) {
        const reg = webinarRegs.find((r) => r.lead_id === Number(params[0]) && isActiveWebinarReg(r));
        return { rows: reg ? ([{ id: reg.id }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: 1. same-lead prior blocked/suppressed/uncertain
      if (/SELECT id, status, last_error_code FROM whatsapp_outbound_jobs/i.test(text)) {
        const [leadId, workflows, excludeId] = params as [number, string[], number];
        const hit = jobs.find(
          (j) =>
            j.lead_id === leadId &&
            workflows.includes(j.workflow) &&
            ['suppressed', 'dead_letter', 'uncertain_timeout'].includes(j.status) &&
            j.id !== excludeId
        );
        return {
          rows: hit
            ? ([{ id: hit.id, status: hit.status, last_error_code: hit.last_error_code }] as unknown as T[])
            : [],
          rowCount: hit ? 1 : 0,
        };
      }

      // checkCandidateBeforeDispatch: 2a. unresolved phone-level Meta 131049 job (NO 72h limit)
      if (/^SELECT j\.id FROM whatsapp_outbound_jobs j[\s\S]*j\.last_error_code = '131049'/i.test(text.trim())) {
        const [phoneKey, workflows, excludeId] = params as [string, string[], number];
        const hit = jobs.find(
          (j) =>
            normJobPhone(j) === phoneKey &&
            workflows.includes(j.workflow) &&
            j.status === 'dead_letter' &&
            j.last_error_code === '131049' &&
            j.id !== excludeId
        );
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: 2b. unresolved phone-level Meta 131049 message log (NO 72h limit)
      if (/^SELECT wml\.id FROM whatsapp_message_logs wml[\s\S]*wml\.error_code = '131049'/i.test(text.trim())) {
        const [phoneKey, workflows] = params as [string, string[]];
        const hit = messageLogs.find(
          (wml) =>
            normalizePhoneKey(wml.phone_key) === phoneKey &&
            workflows.includes(wml.workflow) &&
            wml.error_code === '131049' &&
            ['dead_letter', 'rejected_permanent'].includes(wml.status) &&
            !wml.reconciled_at
        );
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: 3. siblingPhoneJobs durable cross-cycle dedup
      if (/^SELECT j\.id,\s+j\.lead_id,\s+j\.status,\s+j\.last_error_code/i.test(text.trim())) {
        const [phoneKey, workflows, excludeId, leadId, anchorIso] = params as [
          string,
          string[],
          number,
          number,
          string,
        ];
        const anchorMs = Date.parse(anchorIso);
        const rank: Record<string, number> = {
          dead_letter: 0,
          suppressed: 1,
          accepted: 2,
          uncertain_timeout: 3,
          processing: 4,
          failed_retryable: 5,
          pending: 6,
        };
        const matches = jobs
          .filter((j) => {
            if (j.id === excludeId) return false;
            if (j.lead_id !== null && j.lead_id === leadId) return false;
            if (normJobPhone(j) !== phoneKey) return false;
            if (!workflows.includes(j.workflow)) return false;
            if (!(j.status in rank)) return false;
            const otherAnchorMs = effectiveJobAnchorMs(j);
            return otherAnchorMs >= anchorMs - OVERLAP_MS && otherAnchorMs <= anchorMs + OVERLAP_MS;
          })
          .sort((a, b) => {
            const rd = rank[a.status] - rank[b.status];
            if (rd !== 0) return rd;
            const ad = effectiveJobAnchorMs(a) - effectiveJobAnchorMs(b);
            if (ad !== 0) return ad;
            const ld = (a.lead_id ?? 0) - (b.lead_id ?? 0);
            if (ld !== 0) return ld;
            return a.id - b.id;
          })
          .slice(0, 20)
          .map((j) => {
            const l = j.lead_id ? leads.find((item) => item.id === j.lead_id) : null;
            return {
              id: j.id,
              lead_id: j.lead_id,
              status: j.status,
              last_error_code: j.last_error_code,
              other_anchor_at: new Date(effectiveJobAnchorMs(j)).toISOString(),
              other_eligible: l ? isLeadOpenEligible(l) : false,
            };
          });
        return { rows: matches as unknown as T[], rowCount: matches.length };
      }

      // checkCandidateBeforeDispatch: uncertain_timeout message log check (overlapping 72h anchor window)
      if (/^SELECT wml\.id\s+FROM whatsapp_message_logs wml\s+LEFT JOIN leads l_u ON l_u\.id = wml\.lead_id/i.test(text.trim())) {
        const [phoneKey, workflows, anchorIso] = params as [string, string[], string];
        const anchorMs = Date.parse(anchorIso);
        const hit = messageLogs.find((wml) => {
          if (normalizePhoneKey(wml.phone_key) !== phoneKey) return false;
          if (!workflows.includes(wml.workflow)) return false;
          if (wml.status !== 'uncertain_timeout' || wml.reconciled_at) return false;
          const lu = wml.lead_id ? leads.find((item) => item.id === wml.lead_id) : null;
          const otherAnchorMs = lu ? effectiveLeadAnchorMs(lu) : Date.parse(wml.created_at);
          return otherAnchorMs >= anchorMs - OVERLAP_MS && otherAnchorMs <= anchorMs + OVERLAP_MS;
        });
        return { rows: hit ? ([{ id: hit.id }] as unknown as T[]) : [], rowCount: hit ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: webinar_registrations LEFT JOIN leads
      if (/FROM webinar_registrations wr\s+LEFT JOIN leads l ON l\.id = wr\.lead_id\s+WHERE wr\.id = \$1/i.test(text)) {
        const wr = webinarRegs.find((r) => r.id === Number(params[0]));
        if (!wr) return { rows: [], rowCount: 0 };
        const l = wr.lead_id ? leads.find((item) => item.id === wr.lead_id) : null;
        return {
          rows: [
            {
              status: wr.status,
              cancelled_at: wr.cancelled_at,
              webinar_start_utc: wr.webinar_start_utc,
              lead_id: wr.lead_id,
              webinar_id: wr.webinar_id,
              linked_lead_id: l?.id ?? null,
              lead_booking_status: l?.booking_status ?? null,
              lead_booking_cancelled_at: l?.booking_cancelled_at ?? null,
              lead_webinar_id: l?.webinar_id ?? null,
              lead_whatsapp_opt_in: l?.whatsapp_opt_in ?? null,
              lead_whatsapp_opt_out: l?.whatsapp_opt_out ?? false,
              lead_whatsapp_suppressed: l?.whatsapp_suppressed ?? false,
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }

      // checkCandidateBeforeDispatch: Cal.id lead lookup
      if (/SELECT booking_status, booking_cancelled_at, appointment_start_at[\s\S]*FROM leads WHERE id = \$1/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        return { rows: l ? ([{ ...l }] as unknown as T[]) : [], rowCount: l ? 1 : 0 };
      }

      // Confirmed webinar participants count for DL (excludes admin-reverted leads and respects occurrence start time)
      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const startIso = params[2] ? String(params[2]) : null;
        const count = webinarRegs.filter((wr) => {
          if (wr.webinar_id !== webinarId || wr.status !== 'confirmed' || wr.cancelled_at) return false;
          if (startIso && wr.webinar_start_utc && Date.parse(wr.webinar_start_utc) !== Date.parse(startIso)) {
            return false;
          }
          const l = wr.lead_id ? leads.find((item) => item.id === wr.lead_id) : null;
          if (!l || l.assigned_downline_id !== dlId || l.booking_cancelled_at) return false;
          if (l.booking_status === 'lead' && (!l.webinar_id || l.webinar_id === wr.webinar_id)) {
            return false;
          }
          return true;
        }).length;
        return { rows: [{ count }] as unknown as T[], rowCount: 1 };
      }

      // runNudgesSection
      if (/FROM leads\s+WHERE booking_status = 'lead'/i.test(text)) {
        const nudgeWorkflows = params[0] as string[];
        const matched = leads.filter((l) => {
          if (l.booking_status !== 'lead' || l.nudge_cancelled_at || l.booking_cancelled_at) return false;
          if (l.nudge_stage_sent >= 3) return false;
          if (Date.parse(l.nudge_anchor_at || l.created_at) > nowMs - 30 * 60 * 1000) return false;
          if (l.whatsapp_opt_out || l.whatsapp_suppressed || l.whatsapp_opt_in !== true) return false;
          const pk = normalizePhoneKey(l.phone);
          if (!pk || optOuts.has(pk)) return false;
          if (hasActiveBookingForPhone(pk, l.id)) return false;
          if (hasActiveBookingForLead(l)) return false;
          const myAnchorMs = effectiveLeadAnchorMs(l);
          // Unresolved phone-level Meta 131049 (NO 72h limit)
          if (
            jobs.some(
              (j) =>
                normJobPhone(j) === pk &&
                nudgeWorkflows.includes(j.workflow) &&
                j.status === 'dead_letter' &&
                j.last_error_code === '131049'
            ) ||
            messageLogs.some(
              (wml) =>
                normalizePhoneKey(wml.phone_key) === pk &&
                nudgeWorkflows.includes(wml.workflow) &&
                wml.error_code === '131049' &&
                ['dead_letter', 'rejected_permanent'].includes(wml.status) &&
                !wml.reconciled_at
            )
          ) {
            return false;
          }
          // Prior blocked/accepted/in-flight/retryable/uncertain nudge on same lead or overlapping 72h sibling
          const priorBlocked = jobs.some((j) => {
            if (!nudgeWorkflows.includes(j.workflow)) return false;
            if (j.lead_id === l.id) {
              return (
                j.status === 'suppressed' ||
                j.status === 'dead_letter' ||
                j.status === 'uncertain_timeout' ||
                (j.status === 'blocked_provider_unavailable' &&
                  j.last_error_code === 'WHATSAPP_NOTIFICATIONS_DISABLED')
              );
            }
            if (normJobPhone(j) !== pk) return false;
            const otherAnchorMs = effectiveJobAnchorMs(j);
            if (otherAnchorMs < myAnchorMs - OVERLAP_MS || otherAnchorMs > myAnchorMs + OVERLAP_MS) {
              return false;
            }
            return (
              ['accepted', 'processing', 'failed_retryable', 'uncertain_timeout', 'suppressed', 'dead_letter'].includes(j.status) ||
              (j.status === 'blocked_provider_unavailable' &&
                j.last_error_code === 'WHATSAPP_NOTIFICATIONS_DISABLED')
            );
          });
          if (priorBlocked) return false;
          // Deterministic owner selection across overlapping eligible open leads
          const earlierOwner = leads.some((other) => {
            if (other.id === l.id || normalizePhoneKey(other.phone) !== pk) return false;
            if (!isLeadOpenEligible(other)) return false;
            const otherAnchorMs = effectiveLeadAnchorMs(other);
            if (otherAnchorMs < myAnchorMs - OVERLAP_MS || otherAnchorMs > myAnchorMs) return false;
            return otherAnchorMs < myAnchorMs || (otherAnchorMs === myAnchorMs && other.id < l.id);
          });
          if (earlierOwner) return false;
          // Unreconciled uncertain_timeout message log in overlapping window
          const uncertainLog = messageLogs.some((wml) => {
            if (!nudgeWorkflows.includes(wml.workflow)) return false;
            if (wml.status !== 'uncertain_timeout' || wml.reconciled_at) return false;
            if (wml.lead_id === l.id) return true;
            if (normalizePhoneKey(wml.phone_key) !== pk) return false;
            const lu = wml.lead_id ? leads.find((item) => item.id === wml.lead_id) : null;
            const otherAnchorMs = lu ? effectiveLeadAnchorMs(lu) : Date.parse(wml.created_at);
            return otherAnchorMs >= myAnchorMs - OVERLAP_MS && otherAnchorMs <= myAnchorMs + OVERLAP_MS;
          });
          if (uncertainLog) return false;
          return true;
        });
        matched.sort((a, b) => {
          const ad = effectiveLeadAnchorMs(a) - effectiveLeadAnchorMs(b);
          return ad !== 0 ? ad : a.id - b.id;
        });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // runCalRemindersSection (decoupled from Lead WhatsApp filters)
      if (/FROM leads\s+WHERE booking_status = 'booked'/i.test(text)) {
        const matched = leads
          .filter(
            (l) =>
              l.booking_status === 'booked' &&
              !l.booking_cancelled_at &&
              l.appointment_start_at !== null &&
              Date.parse(l.appointment_start_at) > nowMs
          )
          .map((l) => {
            const pk = normalizePhoneKey(l.phone);
            return {
              ...l,
              has_wa_opt_out: Boolean(pk && optOuts.has(pk)),
              has_wa_consent_block: false,
              has_wa_uncertain: uncertainLeadIds.has(l.id),
            };
          });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // runWebinarRemindersSection (decoupled from Lead WhatsApp filters)
      if (/FROM webinar_registrations wr\s+LEFT JOIN leads l ON l\.id = wr\.lead_id\s+WHERE wr\.webinar_start_utc > NOW\(\)/i.test(text)) {
        const matched = webinarRegs
          .filter((wr) => {
            if (!wr.webinar_start_utc || Date.parse(wr.webinar_start_utc) <= nowMs) return false;
            if (wr.status !== 'confirmed' || wr.cancelled_at) return false;
            const l = wr.lead_id ? leads.find((item) => item.id === wr.lead_id) : null;
            if (l?.booking_cancelled_at) return false;
            if (wr.lead_id !== null && !l) return false;
            if (l && l.booking_status === 'lead' && (!l.webinar_id || l.webinar_id === wr.webinar_id)) {
              return false;
            }
            return true;
          })
          .map((wr) => {
            const l = wr.lead_id ? leads.find((item) => item.id === wr.lead_id) : null;
            const pk = normalizePhoneKey(wr.phone);
            return {
              ...wr,
              assigned_downline_id: l?.assigned_downline_id ?? null,
              lead_whatsapp_opt_in: l?.whatsapp_opt_in ?? null,
              lead_whatsapp_opt_out: l?.whatsapp_opt_out ?? false,
              lead_whatsapp_suppressed: l?.whatsapp_suppressed ?? false,
              has_wa_opt_out: Boolean(pk && optOuts.has(pk)),
              has_wa_consent_block: false,
              has_wa_consent_allow: l?.whatsapp_opt_in === true,
              has_wa_uncertain: Boolean(pk && uncertainPhones.has(pk)),
            };
          });
        return { rows: matched as unknown as T[], rowCount: matched.length };
      }

      // Job mutations
      if (/UPDATE whatsapp_outbound_jobs\s+SET status = CASE WHEN attempts <= 1 THEN 'pending'/i.test(text)) {
        const [id, reasonMsg] = params as [number, string];
        const j = jobs.find((item) => item.id === id && item.status === 'processing');
        if (j) {
          j.status = j.attempts <= 1 ? 'pending' : 'failed_retryable';
          j.attempts = Math.max(0, j.attempts - 1);
          j.locked_at = null;
          j.last_error_code = 'BUDGET_DEFERRED';
          j.last_error_message = reasonMsg;
          return { rows: [{ id: j.id }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2,\s+provider = \$3/i.test(text)) {
        const [id, status, provider, httpStatus, errorCode, errorMessage, nextAttemptAt] = params as [
          number,
          WhatsAppOutboundJobRow['status'],
          string | null,
          number | null,
          string | null,
          string | null,
          string | null,
        ];
        const j = jobs.find((item) => item.id === id);
        if (j) {
          j.status = status;
          j.provider = provider;
          j.locked_at = null;
          j.last_http_status = httpStatus;
          j.last_error_code = errorCode;
          j.last_error_message = errorMessage;
          if (nextAttemptAt) j.next_attempt_at = nextAttemptAt;
          j.updated_at = isoNow();
          return { rows: [{ id: j.id }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = \$2,\s+cancelled_at/i.test(text)) {
        const [id, status, reason] = params as [number, WhatsAppOutboundJobRow['status'], string];
        const j = jobs.find((item) => item.id === id);
        if (j && ['pending', 'failed_retryable', 'processing'].includes(j.status)) {
          j.status = status;
          j.cancelled_at = isoNow();
          j.cancel_reason = reason;
          j.locked_at = null;
          return { rows: [{ id: j.id }] as unknown as T[], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'cancelled'/i.test(text)) {
        const regOrLeadId = Number(params[0]);
        const reason = String(params[1]);
        const workflows = (params[2] as string[]) || [];
        const cancelled: Array<{ id: number }> = [];
        for (const j of jobs) {
          if (!['pending', 'failed_retryable', 'blocked_provider_unavailable'].includes(j.status)) {
            continue;
          }
          if (/WHERE webinar_registration_id = \$1/i.test(text)) {
            if (
              j.webinar_registration_id === regOrLeadId &&
              workflows.includes(j.workflow) &&
              j.workflow !== 'crestline_reminder_final_dl'
            ) {
              j.status = 'cancelled';
              j.cancel_reason = reason;
              j.cancelled_at = isoNow();
              cancelled.push({ id: j.id });
            }
          } else if (/WHERE lead_id = \$1/i.test(text)) {
            if (j.lead_id === regOrLeadId && workflows.includes(j.workflow)) {
              j.status = 'cancelled';
              j.cancel_reason = reason;
              j.cancelled_at = isoNow();
              cancelled.push({ id: j.id });
            }
          }
        }
        return { rows: cancelled as unknown as T[], rowCount: cancelled.length };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'processing'/i.test(text)) {
        const j = jobs.find((item) => item.id === Number(params[0]));
        if (!j || !['pending', 'failed_retryable'].includes(j.status)) {
          return { rows: [], rowCount: 0 };
        }
        j.status = 'processing';
        j.attempts += 1;
        j.locked_at = isoNow();
        return { rows: [{ ...j }] as unknown as T[], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'blocked_provider_unavailable'/i.test(text)) {
        const [id, code, msg, provider] = params as [number, string, string, string];
        const j = jobs.find((item) => item.id === id);
        if (!j) return { rows: [], rowCount: 0 };
        j.status = 'blocked_provider_unavailable';
        j.provider = j.provider ?? provider;
        j.last_error_code = code;
        j.last_error_message = msg;
        j.locked_at = null;
        return { rows: [{ id: j.id }] as unknown as T[], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'blocked_provider_unavailable'/i.test(text)) {
        const jobKey = String(params[0]);
        if (jobs.some((j) => j.job_key === jobKey)) return { rows: [], rowCount: 0 };
        const created: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[13] as 'whatsapp' | 'telegram',
          recipient_role: params[14] as 'lead' | 'inbound_contact' | 'downline',
          workflow: params[1] as WhatsAppOutboundJobRow['workflow'],
          lead_id: (params[2] as number | null) ?? null,
          webinar_registration_id: (params[3] as number | null) ?? null,
          downline_id: (params[4] as number | null) ?? null,
          phone_key: String(params[15] || ''),
          destination_phone: String(params[16] || ''),
          destination_ref: (params[5] as string | null) ?? null,
          recipient_name: String(params[6] || ''),
          payload: JSON.parse(String(params[7])),
          status: 'blocked_provider_unavailable',
          provider: String(params[17] || 'wanotifier'),
          provider_message_id: null,
          attempts: 0,
          max_attempts: Number(params[8] || 5),
          scheduled_for: String(params[9] || isoNow()),
          expires_at: (params[10] as string | null) ?? null,
          next_attempt_at: String(params[9] || isoNow()),
          locked_at: null,
          last_http_status: null,
          last_error_code: String(params[11] || ''),
          last_error_message: String(params[12] || ''),
          accepted_at: null,
          reconciled_at: null,
          created_at: isoNow(),
          updated_at: isoNow(),
        };
        jobs.push(created);
        return { rows: [{ ...created }] as unknown as T[], rowCount: 1 };
      }

      if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'processing'/i.test(text)) {
        const jobKey = String(params[0]);
        const existing = jobs.find((j) => j.job_key === jobKey);
        if (existing) return { rows: [], rowCount: 0 };
        const created: WhatsAppOutboundJobRow = {
          id: nextJobId++,
          job_key: jobKey,
          channel: params[1] as 'whatsapp' | 'telegram',
          recipient_role: params[2] as 'lead' | 'inbound_contact' | 'downline',
          workflow: params[3] as WhatsAppOutboundJobRow['workflow'],
          lead_id: (params[4] as number | null) ?? null,
          webinar_registration_id: (params[5] as number | null) ?? null,
          downline_id: (params[12] as number | null) ?? null,
          phone_key: String(params[6] || ''),
          destination_phone: String(params[7] || ''),
          destination_ref: (params[8] as string | null) ?? null,
          recipient_name: String(params[9] || ''),
          payload: JSON.parse(String(params[10])),
          status: 'processing',
          provider: null,
          provider_message_id: null,
          attempts: 1,
          max_attempts: Number(params[11] || 5),
          scheduled_for: (params[13] as string | null) ?? isoNow(),
          expires_at: (params[14] as string | null) ?? null,
          next_attempt_at: isoNow(),
          locked_at: isoNow(),
          last_http_status: null,
          last_error_code: null,
          last_error_message: null,
          accepted_at: null,
          reconciled_at: null,
          created_at: isoNow(),
          updated_at: isoNow(),
        };
        jobs.push(created);
        return { rows: [{ ...created }] as unknown as T[], rowCount: 1 };
      }

      if (/UPDATE whatsapp_outbound_jobs\s+SET status = 'accepted'/i.test(text)) {
        const j = jobs.find((item) => item.id === Number(params[0]));
        if (j) {
          j.status = 'accepted';
          j.provider = String(params[1]);
          j.provider_message_id = (params[2] as string | null) ?? null;
          j.accepted_at = String(params[4]);
          j.locked_at = null;
        }
        return { rows: [], rowCount: j ? 1 : 0 };
      }

      if (/UPDATE whatsapp_outbound_jobs SET payload = \$2::jsonb/i.test(text)) {
        const j = jobs.find((item) => item.id === Number(params[0]));
        if (j) j.payload = JSON.parse(String(params[1]));
        return { rows: [], rowCount: j ? 1 : 0 };
      }

      if (/UPDATE leads SET (reminder_1h_sent|reminder_24h_sent|dropoff_nudge_sent) = TRUE/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) {
          if (/reminder_1h_sent/i.test(text)) l.reminder_1h_sent = true;
          if (/reminder_24h_sent/i.test(text)) l.reminder_24h_sent = true;
          if (/dropoff_nudge_sent/i.test(text)) l.dropoff_nudge_sent = true;
        }
        return { rows: [], rowCount: l ? 1 : 0 };
      }

      if (/UPDATE leads SET nudge_stage_sent = GREATEST/i.test(text)) {
        const l = leads.find((item) => item.id === Number(params[0]));
        if (l) l.nudge_stage_sent = Math.max(l.nudge_stage_sent, Number(params[1]));
        return { rows: [], rowCount: l ? 1 : 0 };
      }

      if (/UPDATE webinar_registrations SET (reminder_1h_sent|reminder_24h_sent) = TRUE/i.test(text)) {
        const r = webinarRegs.find((item) => item.id === Number(params[0]));
        if (r) {
          if (/reminder_1h_sent/i.test(text)) r.reminder_1h_sent = true;
          if (/reminder_24h_sent/i.test(text)) r.reminder_24h_sent = true;
        }
        return { rows: [], rowCount: r ? 1 : 0 };
      }

      throw new Error(`Unexpected SQL in P0-C mock DB: ${text}`);
    },
  };

  function seedDl(id: number, code = `DL${id}`): DownlineRecord {
    const dl: DownlineRecord = {
      id,
      slot_number: id,
      sponsor_code: code,
      member_id: String(910000000000 + id),
      member_name: `Leader ${id}`,
      whatsapp_phone: '9800000001',
      city: 'Mumbai',
      is_active: true,
      leads_assigned_count: 0,
      updated_at: isoNow(),
    };
    downlines.push(dl);
    return dl;
  }

  function seedLead(overrides: Partial<P0CLead> & { id: number; phone: string }): P0CLead {
    const lead: P0CLead = {
      session_id: `sess_${overrides.id}`,
      name: `Lead ${overrides.id}`,
      email: `lead${overrides.id}@example.com`,
      ref_id: 'DIRECT',
      sponsor_id: null,
      referral_phone: null,
      assigned_downline_id: null,
      assignment_source: null,
      booking_status: 'lead',
      webinar_id: null,
      appointment_start_at: null,
      appointment_join_url: null,
      booked_at: null,
      created_at: RECENT_ANCHOR_ISO,
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      nudge_stage_sent: 0,
      nudge_cancelled_at: null,
      booking_cancelled_at: null,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
      dropoff_nudge_sent: false,
      whatsapp_opt_in: true,
      whatsapp_opt_in_at: RECENT_ANCHOR_ISO,
      whatsapp_consent_source: 'web_lead_form',
      whatsapp_consent_version: 'v3-2026-12',
      whatsapp_consent_text: 'consent',
      whatsapp_opt_out: false,
      whatsapp_opt_out_at: null,
      whatsapp_suppressed: false,
      last_meaningful_interaction_at: RECENT_ANCHOR_ISO,
      ...overrides,
    };
    leads.push(lead);
    return lead;
  }

  function seedJob(
    overrides: Partial<WhatsAppOutboundJobRow> & {
      id: number;
      job_key: string;
      workflow: WhatsAppOutboundJobRow['workflow'];
    }
  ): WhatsAppOutboundJobRow {
    const job: WhatsAppOutboundJobRow = {
      channel: overrides.workflow === 'crestline_reminder_final_dl' ? 'telegram' : 'whatsapp',
      recipient_role: overrides.workflow === 'crestline_reminder_final_dl' ? 'downline' : 'lead',
      lead_id: null,
      webinar_registration_id: null,
      downline_id: null,
      phone_key: '9876543210',
      destination_phone: '919876543210',
      destination_ref: null,
      recipient_name: 'Recipient',
      payload: { variables: {} },
      status: 'pending',
      provider: null,
      provider_message_id: null,
      attempts: 0,
      max_attempts: 5,
      scheduled_for: new Date(nowMs - 60_000).toISOString(),
      expires_at: new Date(nowMs + 30 * 60_000).toISOString(),
      next_attempt_at: new Date(nowMs - 60_000).toISOString(),
      locked_at: null,
      last_http_status: null,
      last_error_code: null,
      last_error_message: null,
      accepted_at: null,
      reconciled_at: null,
      cancelled_at: null,
      cancel_reason: null,
      created_at: isoNow(),
      updated_at: isoNow(),
      ...overrides,
    };
    if (overrides.id >= nextJobId) {
      nextJobId = overrides.id + 1;
    }
    jobs.push(job);
    return job;
  }

  return {
    runner,
    withTransaction,
    leads,
    downlines,
    webinarRegs,
    jobs,
    messageLogs,
    optOuts,
    uncertainPhones,
    uncertainLeadIds,
    tgAccounts,
    seedDl,
    seedLead,
    seedJob,
    advanceNowMs: (ms: number) => {
      nowMs = ms;
    },
    getNowMs: () => nowMs,
    getAdvisoryLockCalls: () => advisoryLockCalls,
    getAdvisoryLockKeys: () => advisoryLockKeys,
    getLockTimeoutSetCount: () => lockTimeoutSetCount,
  };
}

function makeAcceptedResult(
  provider: 'wanotifier' | 'telegram',
  workflow: WhatsAppSendResult['workflow']
): WhatsAppSendResult {
  return {
    ok: true,
    accepted: true,
    deliveryConfirmed: false,
    reconciliationRequired: false,
    state: 'accepted',
    retryable: false,
    provider,
    workflow,
    recipientPhone: provider === 'wanotifier' ? '919876543210' : null,
    httpStatus: 200,
    providerMessageId: `${provider}_msg_1`,
    providerResponse: { ok: true },
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    attempts: 1,
  };
}

const VALID_TG_ENV = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'true',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
};

const WA_DISABLED_TG_ENABLED_ENV = {
  WHATSAPP_LEAD_NOTIFICATIONS_ENABLED: 'false',
  TELEGRAM_DL_NOTIFICATIONS_ENABLED: 'true',
};

async function startServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('P0-C.1 — Independent DL Telegram reminder eligibility', () => {
  it('delivers Cal.id DL Telegram reminder despite lead WA opt-out, invalid phone, uncertain WA delivery, or reminder_1h_sent=true', async () => {
    const scenarios = [
      { name: 'opt_out', phone: '9811110001', optOut: true, uncertain: false, rem1h: false },
      { name: 'invalid_phone', phone: 'not-a-phone', optOut: false, uncertain: false, rem1h: false },
      { name: 'uncertain_wa', phone: '9811110003', optOut: false, uncertain: true, rem1h: false },
      { name: 'lead_already_sent', phone: '9811110004', optOut: false, uncertain: false, rem1h: true },
    ];

    for (let i = 0; i < scenarios.length; i += 1) {
      const s = scenarios[i];
      const db = createP0CMockDb();
      const dl = db.seedDl(1);
      const lead = db.seedLead({
        id: 100 + i,
        phone: s.phone,
        booking_status: 'booked',
        assigned_downline_id: dl.id,
        appointment_start_at: FUTURE_START_ISO,
        appointment_join_url: 'https://cal.id/rajiv/call',
        booked_at: RECENT_ANCHOR_ISO,
        reminder_1h_sent: s.rem1h,
        whatsapp_opt_in: !s.optOut,
        whatsapp_opt_out: s.optOut,
      });
      if (s.uncertain) db.uncertainLeadIds.add(lead.id);

      const waCalls: string[] = [];
      const tgCalls: TelegramSendRequest[] = [];
      const summary = await runWhatsAppCronCycle({
        runner: db.runner,
        getNowMs: db.getNowMs,
        getEnv: () => VALID_TG_ENV,
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        sendWhatsAppNotification: async (req) => {
          waCalls.push(req.workflow);
          return makeAcceptedResult('wanotifier', req.workflow);
        },
        sendTelegramNotification: async (req) => {
          tgCalls.push(req);
          return makeAcceptedResult('telegram', req.workflow);
        },
      });

      assert.equal(waCalls.length, 0, `${s.name}: Lead WA must not be sent`);
      assert.equal(tgCalls.length, 1, `${s.name}: DL Telegram must be sent independently`);
      assert.equal(tgCalls[0].workflow, 'crestline_reminder_final_dl');
      assert.equal(summary.reminderBreakdown.finalDl, 1);
    }
  });

  it('delivers Webinar.gg DL Telegram reminder when WhatsApp kill switch is disabled, strips join token, and respects Telegram kill switch / unlinked DL', async () => {
    // Case 1: WA kill switch OFF, Telegram ON -> Lead WA blocked_provider_unavailable, DL TG accepted
    {
      const db = createP0CMockDb();
      const dl = db.seedDl(2);
      const lead1 = db.seedLead({
        id: 201,
        phone: '9822220001',
        booking_status: 'booked',
        webinar_id: 'web_p0c',
        assigned_downline_id: dl.id,
        nudge_cancelled_at: RECENT_ANCHOR_ISO,
      });
      const lead2 = db.seedLead({
        id: 202,
        phone: '9822220002',
        booking_status: 'booked',
        webinar_id: 'web_p0c',
        assigned_downline_id: dl.id,
        whatsapp_opt_in: false,
        whatsapp_opt_out: true,
      });
      db.webinarRegs.push(
        {
          id: 21,
          lead_id: lead1.id,
          webinar_id: 'web_p0c',
          webinar_title: 'P0-C Briefing',
          webinar_start_utc: FUTURE_START_ISO,
          webinar_url: 'https://webinar.gg/room/web_p0c?token=secret_tok_1',
          email: 'l1@example.com',
          phone: lead1.phone,
          full_name: lead1.name,
          status: 'confirmed',
          cancelled_at: null,
          created_at: RECENT_ANCHOR_ISO,
          reminder_24h_sent: true,
          reminder_1h_sent: false,
        },
        {
          id: 22,
          lead_id: lead2.id,
          webinar_id: 'web_p0c',
          webinar_title: 'P0-C Briefing',
          webinar_start_utc: FUTURE_START_ISO,
          webinar_url: 'https://webinar.gg/room/web_p0c?token=secret_tok_2',
          email: 'l2@example.com',
          phone: lead2.phone,
          full_name: lead2.name,
          status: 'confirmed',
          cancelled_at: null,
          created_at: RECENT_ANCHOR_ISO,
          reminder_24h_sent: true,
          reminder_1h_sent: false,
        }
      );

      let waCalls = 0;
      const tgCalls: TelegramSendRequest[] = [];
      const summary = await runWhatsAppCronCycle({
        runner: db.runner,
        getNowMs: db.getNowMs,
        getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        sendWhatsAppNotification: async (req) => {
          waCalls += 1;
          return makeAcceptedResult('wanotifier', req.workflow);
        },
        sendTelegramNotification: async (req) => {
          tgCalls.push(req);
          return makeAcceptedResult('telegram', req.workflow);
        },
      });

      assert.equal(waCalls, 0);
      assert.equal(summary.blockedUnavailable, 1);
      assert.equal(tgCalls.length, 1);
      assert.equal(tgCalls[0].variables.participantCount, '2');
      assert.ok(!String(tgCalls[0].variables.joinUrl).includes('token='));
    }

    // Case 2: Telegram kill switch OFF / unlinked DL -> no TG send, no WA fallback
    for (const reasonCode of ['TELEGRAM_NOT_ACTIVATED', 'TELEGRAM_NOT_LINKED'] as const) {
      const db = createP0CMockDb();
      const dl = db.seedDl(3);
      const lead = db.seedLead({
        id: 203,
        phone: '9822220003',
        booking_status: 'booked',
        assigned_downline_id: dl.id,
        appointment_start_at: FUTURE_START_ISO,
        whatsapp_opt_out: true,
      });
      assert.ok(lead);
      let tgCalls = 0;
      let waCalls = 0;
      await runWhatsAppCronCycle({
        runner: db.runner,
        getNowMs: db.getNowMs,
        getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
        checkDownlineTelegramEligible: async () => ({
          allowed: false,
          reasonCode,
          reasonMessage: reasonCode,
        }),
        sendWhatsAppNotification: async (req) => {
          waCalls += 1;
          return makeAcceptedResult('wanotifier', req.workflow);
        },
        sendTelegramNotification: async (req) => {
          tgCalls += 1;
          return makeAcceptedResult('telegram', req.workflow);
        },
      });
      assert.equal(tgCalls, 0, `${reasonCode} must block TG`);
      assert.equal(waCalls, 0, `${reasonCode} must never fall back to WA`);
    }
  });

  it('delivers pre-scheduled DL Telegram outbox job independently of lead job state (accepted/failed/uncertain)', async () => {
    for (const leadJobStatus of ['accepted', 'failed_retryable', 'uncertain_timeout'] as const) {
      const db = createP0CMockDb();
      const dl = db.seedDl(4);
      const lead = db.seedLead({
        id: 250,
        phone: '9822220050',
        booking_status: 'booked',
        assigned_downline_id: dl.id,
        appointment_start_at: FUTURE_START_ISO,
        whatsapp_opt_out: true,
        nudge_cancelled_at: RECENT_ANCHOR_ISO,
      });
      db.seedJob({
        id: 1,
        job_key: `crestline_reminder_final_lead:lead:250:cal:${FUTURE_EPOCH_SEC}`,
        workflow: 'crestline_reminder_final_lead',
        lead_id: lead.id,
        status: leadJobStatus,
      });
      const dlJob = db.seedJob({
        id: 2,
        job_key: `crestline_reminder_final_dl:dl:4:lead:250:cal:${FUTURE_EPOCH_SEC}`,
        workflow: 'crestline_reminder_final_dl',
        lead_id: lead.id,
        downline_id: dl.id,
        status: 'pending',
        payload: {
          variables: {
            eventDate: 'Fri, 25 Dec 2026',
            eventTime: '4:00 PM IST',
            participantCount: '1',
            joinUrl: 'https://cal.id/rajiv/call',
          },
          metadata: { bookingType: 'cal_id', eventStartUtc: FUTURE_START_ISO },
        },
      });

      const tgCalls: TelegramSendRequest[] = [];
      await runWhatsAppCronCycle({
        runner: db.runner,
        getNowMs: db.getNowMs,
        getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        sendTelegramNotification: async (req) => {
          tgCalls.push(req);
          return makeAcceptedResult('telegram', req.workflow);
        },
      });

      assert.equal(tgCalls.length, 1, `leadJobStatus=${leadJobStatus}: DL TG must still dispatch`);
      assert.equal(dlJob.status, 'accepted');
    }
  });

  it('keeps aggregated DL webinar reminder alive when referenced reg cancels but another participant remains confirmed', async () => {
    const db = createP0CMockDb();
    const dl = db.seedDl(5);
    const l1 = db.seedLead({
      id: 301,
      phone: '9833330001',
      booking_status: 'lead',
      webinar_id: 'web_shared',
      assigned_downline_id: dl.id,
      booking_cancelled_at: RECENT_ANCHOR_ISO,
    });
    const l2 = db.seedLead({
      id: 302,
      phone: '9833330002',
      booking_status: 'booked',
      webinar_id: 'web_shared',
      assigned_downline_id: dl.id,
      whatsapp_opt_out: true,
    });
    db.webinarRegs.push(
      {
        id: 31,
        lead_id: l1.id,
        webinar_id: 'web_shared',
        webinar_title: 'Shared Webinar',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/web_shared',
        email: 'a@example.com',
        phone: l1.phone,
        full_name: l1.name,
        status: 'cancelled',
        cancelled_at: RECENT_ANCHOR_ISO,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: true,
        reminder_1h_sent: false,
      },
      {
        id: 32,
        lead_id: l2.id,
        webinar_id: 'web_shared',
        webinar_title: 'Shared Webinar',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/web_shared',
        email: 'b@example.com',
        phone: l2.phone,
        full_name: l2.name,
        status: 'confirmed',
        cancelled_at: null,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: true,
        reminder_1h_sent: false,
      }
    );
    const dlJob = db.seedJob({
      id: 10,
      job_key: `crestline_reminder_final_dl:dl:5:webinar:web_shared:${FUTURE_EPOCH_SEC}`,
      workflow: 'crestline_reminder_final_dl',
      webinar_registration_id: 31,
      downline_id: dl.id,
      status: 'pending',
      payload: {
        variables: {
          eventDate: 'Fri, 25 Dec 2026',
          eventTime: '4:00 PM IST',
          participantCount: '2',
          joinUrl: 'https://webinar.gg/room/web_shared',
        },
        metadata: {
          bookingType: 'webinar_gg',
          webinarId: 'web_shared',
          eventStartUtc: FUTURE_START_ISO,
        },
      },
    });

    const tgCalls: TelegramSendRequest[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
      checkDownlineTelegramEligible: async () => ({
        allowed: true,
        reasonCode: null,
        reasonMessage: null,
      }),
      sendTelegramNotification: async (req) => {
        tgCalls.push(req);
        return makeAcceptedResult('telegram', req.workflow);
      },
    });

    assert.equal(tgCalls.length, 1);
    assert.equal(tgCalls[0].variables.participantCount, '1');
    assert.equal(dlJob.status, 'accepted');
  });
});

describe('P0-C.2 — Consistent fail-closed Meta error 131049 handling', () => {
  it('never retries 131049, fails closed consistently on later marketing nudges, leaves consent intact, and allows utility reminders', async () => {
    const res131049 = await postProviderJson({
      provider: 'wanotifier',
      workflow: 'crestline_nudge_01_gentle',
      recipientPhone: '919876543210',
      url: 'https://example.test/webhook',
      body: {},
      timeoutMs: 1_000,
      env: VALID_TG_ENV,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: 131049, message: 'Healthy ecosystem engagement' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(res131049.retryable, false);
    assert.equal(res131049.state, 'rejected_permanent');
    assert.equal(res131049.errorCategory, 'marketing_delivery_restricted');

    const stages = deriveWhatsAppDeliveryStages({
      status: 'dead_letter',
      provider: 'wanotifier',
      attempts: 1,
      last_error_code: '131049',
    });
    assert.match(stages.honestSummary, /131049/);
    assert.match(stages.honestSummary, /consent unchanged/i);
    assert.match(stages.honestSummary, /pending provider guidance/i);

    const db = createP0CMockDb();
    const nudgeAnchor = new Date(BASE_NOW_MS - 25 * 60 * 60 * 1000).toISOString();
    const lead = db.seedLead({
      id: 401,
      phone: '9844440001',
      booking_status: 'lead',
      nudge_anchor_at: nudgeAnchor,
      created_at: nudgeAnchor,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    });
    db.seedJob({
      id: 1,
      job_key: 'crestline_nudge_01_gentle:lead:401',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: lead.id,
      phone_key: '9844440001',
      status: 'dead_letter',
      last_error_code: '131049',
    });
    const nudge2Job = db.seedJob({
      id: 2,
      job_key: 'crestline_nudge_02_interest:lead:401',
      workflow: 'crestline_nudge_02_interest',
      lead_id: lead.id,
      phone_key: '9844440001',
      status: 'pending',
    });

    // Separate utility reminder for another booked lead with same 131049 history still proceeds
    const bookedLead = db.seedLead({
      id: 402,
      phone: '9844440002',
      booking_status: 'booked',
      appointment_start_at: FUTURE_START_ISO,
      whatsapp_opt_in: true,
      whatsapp_opt_out: false,
      whatsapp_suppressed: false,
    });
    db.seedJob({
      id: 3,
      job_key: 'crestline_nudge_01_gentle:lead:402',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: bookedLead.id,
      phone_key: '9844440002',
      status: 'dead_letter',
      last_error_code: '131049',
    });
    const utilityJob = db.seedJob({
      id: 4,
      job_key: `crestline_reminder_final_lead:lead:402:cal:${FUTURE_EPOCH_SEC}`,
      workflow: 'crestline_reminder_final_lead',
      lead_id: bookedLead.id,
      phone_key: '9844440002',
      status: 'pending',
      payload: { variables: {}, metadata: { eventStartUtc: FUTURE_START_ISO } },
    });

    const sent: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sent.push(req.workflow);
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    // Nudge 2 cancelled with distinct 131049 reason; consent untouched; NOT retried; NOT re-selected by runNudgesSection
    assert.equal(nudge2Job.status, 'cancelled');
    assert.equal(nudge2Job.cancel_reason, 'prior_nudge_marketing_restricted_131049');
    assert.equal(lead.whatsapp_opt_in, true);
    assert.equal(lead.whatsapp_opt_out, false);
    assert.equal(lead.whatsapp_suppressed, false);

    // Utility reminder STILL sent!
    assert.equal(utilityJob.status, 'accepted');
    assert.deepEqual(sent, ['crestline_reminder_final_lead']);
  });

  it('defers subsequent nudge on unreconciled uncertain_timeout and suppresses on explicit opt-out', async () => {
    const db = createP0CMockDb();
    const anchor = new Date(BASE_NOW_MS - 25 * 60 * 60 * 1000).toISOString();
    const uncertainLead = db.seedLead({
      id: 410,
      phone: '9844440010',
      nudge_anchor_at: anchor,
      created_at: anchor,
    });
    db.seedJob({
      id: 1,
      job_key: 'crestline_nudge_01_gentle:lead:410',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: uncertainLead.id,
      phone_key: '9844440010',
      status: 'uncertain_timeout',
    });
    const uncertainNudge2 = db.seedJob({
      id: 2,
      job_key: 'crestline_nudge_02_interest:lead:410',
      workflow: 'crestline_nudge_02_interest',
      lead_id: uncertainLead.id,
      phone_key: '9844440010',
      status: 'pending',
    });

    const optOutLead = db.seedLead({
      id: 411,
      phone: '9844440011',
      nudge_anchor_at: anchor,
      created_at: anchor,
      whatsapp_opt_in: false,
      whatsapp_opt_out: true,
    });
    const optOutNudge = db.seedJob({
      id: 3,
      job_key: 'crestline_nudge_02_interest:lead:411',
      workflow: 'crestline_nudge_02_interest',
      lead_id: optOutLead.id,
      phone_key: '9844440011',
      status: 'pending',
    });

    const sent: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sent.push(req.workflow);
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(sent.length, 0);
    assert.equal(uncertainNudge2.status, 'pending'); // deferred, never destroyed
    assert.equal(optOutNudge.status, 'suppressed');
  });
});

describe('P0-C.3 — Duplicate lead prevention (Leads #90/#91 scenario)', () => {
  it('reuses booked Lead #90 on repeat submission in same session without creating Lead #91, nudges, or duplicate DL alert', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL01');
    db.seedDl(2, 'DL02');
    const scheduledNudges: number[] = [];
    const dlAlerts: number[] = [];

    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        runner: db.runner,
        withTransaction: db.withTransaction,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async (code) =>
          db.downlines.find((d) => d.sponsor_code === code) ?? null,
        recordConsent: async (input) => ({
          phoneKey: normalizePhoneKey(input.rawPhone),
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: input.optInRequested === true ? input.now! : null,
          consentSource: 'web_lead_form',
          consentVersion: 'v3-2026-12',
          consentText: 'consent',
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          preservedPriorOptOut: false,
        }),
        scheduleNudges: async (lead) => {
          scheduledNudges.push(lead.id);
          return 3;
        },
        checkDownlineTelegramEligible: async () => ({
          allowed: true,
          reasonCode: null,
          reasonMessage: null,
        }),
        dispatchJob: async (input) => {
          dlAlerts.push(input.leadId ?? 0);
          return { claimed: true, finalStatus: 'accepted' };
        },
      })
    );

    const server = await startServer(app);
    try {
      const payload = {
        session_id: 'sess_90_91',
        name: 'Test Prospect',
        age: 30,
        gender: 'Male',
        city: 'Mumbai',
        phone: '9890909090',
        email: 'prospect@example.com',
        sponsor_id: 'DL01',
        whatsapp_opt_in: true,
      };

      const r1 = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r1.status, 201);
      const b1 = (await r1.json()) as Record<string, unknown>;
      assert.equal(b1.lead_id, 90);
      assert.equal(b1.deduplicated, false);

      // Lead #90 books a webinar 2 minutes later
      db.leads[0].booking_status = 'booked';
      db.leads[0].webinar_id = 'web_90';
      db.leads[0].nudge_cancelled_at = new Date(BASE_NOW_MS + 120_000).toISOString();
      db.webinarRegs.push({
        id: 90,
        lead_id: 90,
        webinar_id: 'web_90',
        webinar_title: 'Briefing',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/web_90',
        email: 'prospect@example.com',
        phone: '919890909090',
        full_name: 'Test Prospect',
        status: 'confirmed',
        cancelled_at: null,
        created_at: new Date(BASE_NOW_MS + 120_000).toISOString(),
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      });

      // Repeat submission ~6 minutes later WITH conflicting sponsor DL02
      const r2 = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, sponsor_id: 'DL02' }),
      });
      assert.equal(r2.status, 200);
      const b2 = (await r2.json()) as Record<string, unknown>;
      assert.equal(b2.lead_id, 90);
      assert.equal(b2.deduplicated, true);
      assert.equal(b2.active_booking_exists, true);
      assert.equal(b2.sponsor_conflict, true);
      assert.equal(b2.assigned_downline_id, dl1.id);
      assert.equal(b2.assigned_sponsor_code, 'DL01');

      assert.equal(db.leads.length, 1);
      assert.equal(db.leads[0].sponsor_id, 'DL01');
      assert.equal(db.leads[0].assigned_downline_id, dl1.id);
      assert.equal(db.leads[0].booking_status, 'booked');
      assert.deepEqual(scheduledNudges, [90]);
      assert.deepEqual(dlAlerts, [90]);
    } finally {
      await server.close();
    }
  });

  it('serializes concurrent duplicate submissions via advisory lock and allows returning prospect after stale booking', async () => {
    const db = createP0CMockDb();
    const scheduledNudges: number[] = [];

    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        runner: db.runner,
        withTransaction: db.withTransaction,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        recordConsent: async (input) => ({
          phoneKey: normalizePhoneKey(input.rawPhone),
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: input.optInRequested === true ? input.now! : null,
          consentSource: 'web_lead_form',
          consentVersion: 'v3-2026-12',
          consentText: 'consent',
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          preservedPriorOptOut: false,
        }),
        scheduleNudges: async (lead) => {
          scheduledNudges.push(lead.id);
          return 3;
        },
      })
    );

    const server = await startServer(app);
    try {
      const payload = {
        session_id: 'sess_concurrent',
        name: 'Race Prospect',
        age: 29,
        gender: 'Female',
        city: 'Pune',
        phone: '9891919191',
        whatsapp_opt_in: true,
      };
      const [r1, r2] = await Promise.all([
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      ]);
      const bodies = [await r1.json(), await r2.json()] as Array<Record<string, unknown>>;
      assert.equal(db.leads.length, 1);
      assert.equal(bodies[0].lead_id, bodies[1].lead_id);
      assert.ok(db.getAdvisoryLockCalls() >= 2);
      assert.equal(bodies.filter((b) => b.deduplicated === true).length, 1);

      // Different session while active future booking exists -> no nudges scheduled
      db.leads[0].booking_status = 'booked';
      db.leads[0].appointment_start_at = FUTURE_START_ISO;
      const rActive = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, session_id: 'sess_new_while_booked' }),
      });
      const bActive = (await rActive.json()) as Record<string, unknown>;
      assert.equal(rActive.status, 201);
      assert.equal(bActive.active_booking_exists, true);
      assert.equal(scheduledNudges.includes(Number(bActive.lead_id)), false);

      // Legitimate returning prospect after stale historical booking -> fresh journey & nudges eligible
      // (age both prior records past 72h so there is no overlapping active nudge window)
      for (const prior of db.leads) {
        prior.appointment_start_at = PAST_START_ISO;
        prior.booked_at = PAST_START_ISO;
        prior.created_at = PAST_START_ISO;
        prior.nudge_anchor_at = PAST_START_ISO;
      }
      const rReturn = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, session_id: 'sess_returning_prospect' }),
      });
      const bReturn = (await rReturn.json()) as Record<string, unknown>;
      assert.equal(rReturn.status, 201);
      assert.equal(bReturn.active_booking_exists, undefined);
      assert.equal(scheduledNudges.includes(Number(bReturn.lead_id)), true);
    } finally {
      await server.close();
    }
  });
});

describe('P0-C.4 — Webinar booking cancellation & identity safeguards', () => {
  it('blocks identity mismatch, cancelled registrations, lead-level cancellations, and opt-outs while preserving valid booked lead reminders and accepted/uncertain jobs', async () => {
    const db = createP0CMockDb();

    const validBooked = db.seedLead({
      id: 501,
      phone: '9855550001',
      booking_status: 'booked',
      webinar_id: 'w_501',
      nudge_cancelled_at: RECENT_ANCHOR_ISO, // drop-off nudges cancelled upon booking!
      whatsapp_opt_in: true,
    });
    const otherLead = db.seedLead({
      id: 502,
      phone: '9855550002',
      booking_status: 'booked',
      webinar_id: 'w_502',
      reminder_1h_sent: true,
    });
    const leadCancelled = db.seedLead({
      id: 503,
      phone: '9855550003',
      booking_status: 'lead',
      webinar_id: 'w_503',
      booking_cancelled_at: RECENT_ANCHOR_ISO,
    });
    const leadOptedOut = db.seedLead({
      id: 504,
      phone: '9855550004',
      booking_status: 'booked',
      webinar_id: 'w_504',
      whatsapp_opt_in: false,
      whatsapp_opt_out: true,
    });

    db.webinarRegs.push(
      {
        id: 51,
        lead_id: validBooked.id,
        webinar_id: 'w_501',
        webinar_title: 'W501',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/w_501',
        email: '501@example.com',
        phone: validBooked.phone,
        full_name: validBooked.name,
        status: 'confirmed',
        cancelled_at: null,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      },
      {
        id: 52,
        lead_id: otherLead.id,
        webinar_id: 'w_502',
        webinar_title: 'W502',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/w_502',
        email: '502@example.com',
        phone: otherLead.phone,
        full_name: otherLead.name,
        status: 'confirmed',
        cancelled_at: null,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: false,
        reminder_1h_sent: true,
      },
      {
        id: 53,
        lead_id: leadCancelled.id,
        webinar_id: 'w_503',
        webinar_title: 'W503',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/w_503',
        email: '503@example.com',
        phone: leadCancelled.phone,
        full_name: leadCancelled.name,
        status: 'confirmed',
        cancelled_at: null,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      },
      {
        id: 54,
        lead_id: leadOptedOut.id,
        webinar_id: 'w_504',
        webinar_title: 'W504',
        webinar_start_utc: FUTURE_START_ISO,
        webinar_url: 'https://webinar.gg/room/w_504',
        email: '504@example.com',
        phone: leadOptedOut.phone,
        full_name: leadOptedOut.name,
        status: 'confirmed',
        cancelled_at: null,
        created_at: RECENT_ANCHOR_ISO,
        reminder_24h_sent: false,
        reminder_1h_sent: false,
      }
    );

    const validJob = db.seedJob({
      id: 1,
      job_key: `crestline_reminder_final_lead:webinar:51:w_501:${FUTURE_EPOCH_SEC}`,
      workflow: 'crestline_reminder_final_lead',
      lead_id: validBooked.id,
      webinar_registration_id: 51,
      payload: { variables: {}, metadata: { eventStartUtc: FUTURE_START_ISO } },
    });
    const mismatchJob = db.seedJob({
      id: 2,
      job_key: `crestline_reminder_final_lead:webinar:52:w_502:${FUTURE_EPOCH_SEC}`,
      workflow: 'crestline_reminder_final_lead',
      lead_id: validBooked.id, // intentionally mismatched against reg 52 (belongs to 502)
      webinar_registration_id: 52,
      payload: { variables: {}, metadata: { eventStartUtc: FUTURE_START_ISO } },
    });
    const leadCancelledJob = db.seedJob({
      id: 3,
      job_key: 'crestline_reminder_final_lead:webinar:53:w_503:1',
      workflow: 'crestline_reminder_final_lead',
      lead_id: leadCancelled.id,
      webinar_registration_id: 53,
      payload: { variables: {}, metadata: { eventStartUtc: FUTURE_START_ISO } },
    });
    const optOutJob = db.seedJob({
      id: 4,
      job_key: 'crestline_reminder_final_lead:webinar:54:w_504:1',
      workflow: 'crestline_reminder_final_lead',
      lead_id: leadOptedOut.id,
      webinar_registration_id: 54,
      payload: { variables: {}, metadata: { eventStartUtc: FUTURE_START_ISO } },
    });
    const acceptedJob = db.seedJob({
      id: 5,
      job_key: 'crestline_reminder_final_lead:webinar:51:w_501:prev',
      workflow: 'crestline_reminder_final_lead',
      lead_id: validBooked.id,
      webinar_registration_id: 51,
      status: 'accepted',
    });
    const uncertainJob = db.seedJob({
      id: 6,
      job_key: 'crestline_reminder_final_lead:webinar:51:w_501:unc',
      workflow: 'crestline_reminder_final_lead',
      lead_id: validBooked.id,
      webinar_registration_id: 51,
      status: 'uncertain_timeout',
    });

    const sentJobKeys: string[] = [];
    const budget = createCronExecutionBudget();
    const summary = await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      budget,
      sendWhatsAppNotification: async (req) => {
        sentJobKeys.push(String(req.jobKey));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.deepEqual(sentJobKeys, [validJob.job_key]);
    assert.equal(validJob.status, 'accepted');
    assert.equal(mismatchJob.status, 'cancelled');
    assert.equal(mismatchJob.cancel_reason, 'webinar_lead_identity_mismatch');
    assert.equal(leadCancelledJob.status, 'cancelled');
    assert.equal(leadCancelledJob.cancel_reason, 'booking_cancelled_or_reverted');
    assert.equal(optOutJob.status, 'suppressed');
    assert.equal(optOutJob.cancel_reason, 'lead_opted_out_or_no_consent');

    // Historical accepted & uncertain jobs remain untouched even after cancellation call
    await cancelBookingRemindersForLead(validBooked.id, 'test_cancel', {
      runner: db.runner,
      webinarRegistrationId: 51,
    });
    assert.equal(acceptedJob.status, 'accepted');
    assert.equal(uncertainJob.status, 'uncertain_timeout');

    // P0-B execution metadata preserved
    assert.ok(summary.execution);
    assert.equal(summary.execution.status, 'complete');
  });
});

describe('P0-C Corrective Hardening — Cross-session locking, 131049 phone scope, DL aggregation & delivery descriptions', () => {
  it('serializes phone formatting variations and missing/empty/cross-session submits via bounded phone lock without overlapping nudge sequences', async () => {
    const db = createP0CMockDb();
    const scheduledNudges: number[] = [];
    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        runner: db.runner,
        withTransaction: db.withTransaction,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        recordConsent: async (input) => ({
          phoneKey: normalizePhoneKey(input.rawPhone),
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: input.optInRequested === true ? input.now! : null,
          consentSource: 'web_lead_form',
          consentVersion: 'v3-2026-12',
          consentText: 'consent',
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          preservedPriorOptOut: false,
        }),
        scheduleNudges: async (lead) => {
          scheduledNudges.push(lead.id);
          return 3;
        },
      })
    );

    const server = await startServer(app);
    try {
      const base = { name: 'Format Prospect', age: 30, gender: 'Male', city: 'Mumbai', whatsapp_opt_in: true };
      // Same session, equivalent phone formats -> single lead row
      const [f1, f2] = await Promise.all([
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, session_id: 'sess_fmt', phone: '+91 98929-29292' }),
        }),
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, session_id: 'sess_fmt', phone: '09892929292' }),
        }),
      ]);
      const [bf1, bf2] = (await Promise.all([f1.json(), f2.json()])) as Array<Record<string, unknown>>;
      assert.equal(db.leads.length, 1);
      assert.equal(bf1.lead_id, bf2.lead_id);
      assert.ok(db.getLockTimeoutSetCount() >= 2);
      assert.ok(db.getAdvisoryLockKeys().every((k) => k === 'lead_capture_phone:9892929292'));

      // Missing/empty session_id and different session_id concurrently -> serialized on phone lock,
      // preserves anchor, and schedules NO overlapping second nudge sequence!
      const [c1, c2] = await Promise.all([
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, session_id: '   ', phone: '00919892929292' }),
        }),
        fetch(`${server.baseUrl}/api/lead`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, session_id: 'sess_other', phone: '9892929292' }),
        }),
      ]);
      assert.equal(c1.status, 201);
      assert.equal(c2.status, 201);
      assert.equal(scheduledNudges.length, 1);
      assert.equal(db.leads[1].nudge_anchor_at, db.leads[0].nudge_anchor_at);
      assert.equal(db.leads[2].nudge_anchor_at, db.leads[0].nudge_anchor_at);
    } finally {
      await server.close();
    }
  });

  it('prevents a new session / duplicate lead from bypassing Meta 131049 or firing overlapping nudges in the same cron cycle', async () => {
    const db = createP0CMockDb();
    const anchor = new Date(BASE_NOW_MS - 25 * 60 * 60 * 1000).toISOString();
    const l1 = db.seedLead({ id: 701, session_id: 'sess_a', phone: '9870707070', nudge_anchor_at: anchor, created_at: anchor });
    const l2 = db.seedLead({ id: 702, session_id: 'sess_b', phone: '9870707070', nudge_anchor_at: anchor, created_at: anchor });
    db.seedJob({
      id: 1,
      job_key: 'crestline_nudge_01_gentle:lead:701',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: l1.id,
      phone_key: '9870707070',
      status: 'dead_letter',
      last_error_code: '131049',
    });
    const l2Nudge2 = db.seedJob({
      id: 2,
      job_key: 'crestline_nudge_02_interest:lead:702',
      workflow: 'crestline_nudge_02_interest',
      lead_id: l2.id,
      phone_key: '9870707070',
      status: 'pending',
    });

    // Separate phone with two overlapping open leads in same cycle -> only ONE dispatches!
    const l3 = db.seedLead({ id: 703, session_id: 'sess_c', phone: '9871717171', nudge_anchor_at: RECENT_ANCHOR_ISO, created_at: RECENT_ANCHOR_ISO });
    const l4 = db.seedLead({ id: 704, session_id: 'sess_d', phone: '9871717171', nudge_anchor_at: RECENT_ANCHOR_ISO, created_at: RECENT_ANCHOR_ISO });
    assert.ok(l3 && l4);

    const sentPhones: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sentPhones.push(normalizePhoneKey(req.destinationPhone));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(l2Nudge2.status, 'cancelled');
    assert.equal(l2Nudge2.cancel_reason, 'prior_nudge_marketing_restricted_131049');
    assert.equal(l2.whatsapp_opt_in, true);
    assert.deepEqual(sentPhones, ['9871717171']);
  });

  it('excludes admin-reverted leads, other DLs, and distinct occurrence start times in aggregated DL webinar count, and rejects webinarId mismatch', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL1');
    const dl2 = db.seedDl(2, 'DL2');
    const otherStartIso = new Date(BASE_NOW_MS + 24 * 60 * 60 * 1000).toISOString();

    const revertedLead = db.seedLead({ id: 801, phone: '9881000001', booking_status: 'lead', webinar_id: 'w_agg', assigned_downline_id: dl1.id, booking_cancelled_at: null });
    const otherDlLead = db.seedLead({ id: 802, phone: '9881000002', booking_status: 'booked', webinar_id: 'w_agg', assigned_downline_id: dl2.id });
    const otherOccLead = db.seedLead({ id: 803, phone: '9881000003', booking_status: 'booked', webinar_id: 'w_agg', assigned_downline_id: dl1.id });
    const validLead = db.seedLead({ id: 804, phone: '9881000004', booking_status: 'booked', webinar_id: 'w_agg', assigned_downline_id: dl1.id, whatsapp_opt_out: true });

    db.webinarRegs.push(
      { id: 81, lead_id: revertedLead.id, webinar_id: 'w_agg', webinar_title: 'Agg', webinar_start_utc: FUTURE_START_ISO, webinar_url: 'https://webinar.gg/room/w_agg', email: '1@e.com', phone: revertedLead.phone, full_name: revertedLead.name, status: 'confirmed', cancelled_at: null, created_at: RECENT_ANCHOR_ISO, reminder_24h_sent: true, reminder_1h_sent: true },
      { id: 82, lead_id: otherDlLead.id, webinar_id: 'w_agg', webinar_title: 'Agg', webinar_start_utc: FUTURE_START_ISO, webinar_url: 'https://webinar.gg/room/w_agg', email: '2@e.com', phone: otherDlLead.phone, full_name: otherDlLead.name, status: 'confirmed', cancelled_at: null, created_at: RECENT_ANCHOR_ISO, reminder_24h_sent: true, reminder_1h_sent: true },
      { id: 83, lead_id: otherOccLead.id, webinar_id: 'w_agg', webinar_title: 'Agg', webinar_start_utc: otherStartIso, webinar_url: 'https://webinar.gg/room/w_agg', email: '3@e.com', phone: otherOccLead.phone, full_name: otherOccLead.name, status: 'confirmed', cancelled_at: null, created_at: RECENT_ANCHOR_ISO, reminder_24h_sent: true, reminder_1h_sent: true },
      { id: 84, lead_id: validLead.id, webinar_id: 'w_agg', webinar_title: 'Agg', webinar_start_utc: FUTURE_START_ISO, webinar_url: 'https://webinar.gg/room/w_agg', email: '4@e.com', phone: validLead.phone, full_name: validLead.name, status: 'confirmed', cancelled_at: null, created_at: RECENT_ANCHOR_ISO, reminder_24h_sent: true, reminder_1h_sent: true },
      { id: 85, lead_id: validLead.id, webinar_id: 'w_other', webinar_title: 'Other', webinar_start_utc: otherStartIso, webinar_url: 'https://webinar.gg/room/w_other', email: '5@e.com', phone: validLead.phone, full_name: validLead.name, status: 'confirmed', cancelled_at: null, created_at: RECENT_ANCHOR_ISO, reminder_24h_sent: true, reminder_1h_sent: true }
    );

    const aggJob = db.seedJob({
      id: 1,
      job_key: `crestline_reminder_final_dl:dl:${dl1.id}:webinar:w_agg:${FUTURE_EPOCH_SEC}`,
      workflow: 'crestline_reminder_final_dl',
      webinar_registration_id: 81,
      downline_id: dl1.id,
      payload: { variables: { participantCount: '9' }, metadata: { bookingType: 'webinar_gg', webinarId: 'w_agg', eventStartUtc: FUTURE_START_ISO } },
    });
    const mismatchedWebinarJob = db.seedJob({
      id: 2,
      job_key: `crestline_reminder_final_dl:dl:${dl1.id}:webinar:w_agg:mismatch`,
      workflow: 'crestline_reminder_final_dl',
      webinar_registration_id: 85,
      downline_id: dl1.id,
      payload: { variables: { participantCount: '1' }, metadata: { bookingType: 'webinar_gg', webinarId: 'w_agg', eventStartUtc: FUTURE_START_ISO } },
    });

    const tgCalls: TelegramSendRequest[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
      checkDownlineTelegramEligible: async (dl) => ({
        allowed: dl.id === dl1.id,
        reasonCode: dl.id === dl1.id ? null : 'TELEGRAM_NOT_ACTIVATED',
        reasonMessage: dl.id === dl1.id ? null : 'DL2 not linked in this test',
      }),
      sendTelegramNotification: async (req) => {
        tgCalls.push(req);
        return makeAcceptedResult('telegram', req.workflow);
      },
    });

    assert.equal(tgCalls.length, 1);
    assert.equal(tgCalls[0].variables.participantCount, '1');
    assert.equal(aggJob.status, 'accepted');
    assert.equal(mismatchedWebinarJob.status, 'cancelled');
    assert.equal(mismatchedWebinarJob.cancel_reason, 'webinar_lead_identity_mismatch');
  });

  it('distinguishes omitted vs false consent on reuse, logs zero PII on sponsor conflict, and renders honest deferred/131049-cancelled summaries', async () => {
    const db = createP0CMockDb();
    db.seedDl(1, 'DL01');
    db.seedDl(2, 'DL02');
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '));

    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        runner: db.runner,
        withTransaction: db.withTransaction,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async (code) => db.downlines.find((d) => d.sponsor_code === code) ?? null,
        recordConsent: async (input) => ({
          phoneKey: normalizePhoneKey(input.rawPhone),
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: input.optInRequested === true ? input.now! : null,
          consentSource: input.optInRequested !== null ? 'web_lead_form' : null,
          consentVersion: input.optInRequested !== null ? 'v3-2026-12' : null,
          consentText: null,
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          preservedPriorOptOut: false,
        }),
      })
    );
    const server = await startServer(app);
    try {
      const r1 = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: 'sess_consent', name: 'Consent Lead', age: 28, gender: 'Female', city: 'Mumbai', phone: '9882828282', email: 'c@example.com', sponsor_id: 'DL01', whatsapp_opt_in: true }),
      });
      assert.equal(r1.status, 201);

      // Omitted whatsapp_opt_in preserves true
      const rOmit = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: 'sess_consent', name: 'Consent Lead', age: 28, gender: 'Female', city: 'Mumbai', phone: '9882828282', sponsor_id: 'DL02' }),
      });
      const bOmit = (await rOmit.json()) as Record<string, unknown>;
      assert.equal(bOmit.deduplicated, true);
      assert.equal(bOmit.whatsapp_opt_in, true);
      assert.equal(bOmit.sponsor_conflict, true);
      assert.ok(warns.some((w) => w.includes('conflicting sponsor attribution')));
      assert.ok(warns.every((w) => !w.includes('9882828282') && !w.includes('c@example.com') && !w.includes('DL02')));

      // Explicit false withdraws opt-in on reused lead
      const rFalse = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: 'sess_consent', name: 'Consent Lead', age: 28, gender: 'Female', city: 'Mumbai', phone: '9882828282', whatsapp_opt_in: false }),
      });
      const bFalse = (await rFalse.json()) as Record<string, unknown>;
      assert.equal(bFalse.deduplicated, true);
      assert.equal(bFalse.whatsapp_opt_in, false);
      assert.equal(db.leads[0].whatsapp_opt_in, false);
    } finally {
      console.warn = origWarn;
      await server.close();
    }

    const deferredStage = deriveWhatsAppDeliveryStages({
      status: 'failed_retryable',
      provider: 'wanotifier',
      attempts: 0,
      last_error_code: 'BUDGET_DEFERRED',
    });
    assert.equal(deferredStage.messageFailed, false);
    assert.match(deferredStage.honestSummary, /Deferred before provider request/i);

    const held131049Stage = deriveWhatsAppDeliveryStages({
      status: 'cancelled',
      provider: 'wanotifier',
      attempts: 0,
      cancel_reason: 'prior_nudge_marketing_restricted_131049',
    });
    assert.match(held131049Stage.honestSummary, /131049/);
    assert.match(held131049Stage.honestSummary, /consent unchanged/i);

    const dupNudgeStage = deriveWhatsAppDeliveryStages({
      status: 'cancelled',
      provider: 'wanotifier',
      attempts: 0,
      cancel_reason: 'duplicate_nudge_phone_journey_already_sent',
    });
    assert.match(dupNudgeStage.honestSummary, /duplicate overlapping nudge journey/i);
  });
});

describe('P0-C Final Policy Alignment — Option C lifecycle, cross-cycle dedup, DL zero-count & durable 131049', () => {
  it('Option C 2A: removes 24h reuse threshold (reuses >24h active 72h journey; never reuses cancelled <24h or expired >72h journey)', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL01');
    const scheduledNudges: number[] = [];

    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        runner: db.runner,
        withTransaction: db.withTransaction,
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async (code) =>
          db.downlines.find((d) => d.sponsor_code === code) ?? null,
        recordConsent: async (input) => ({
          phoneKey: normalizePhoneKey(input.rawPhone),
          effectiveOptIn: input.optInRequested,
          effectiveOptInAt: input.optInRequested === true ? input.now! : null,
          consentSource: 'web_lead_form',
          consentVersion: 'v3-2026-12',
          consentText: 'consent',
          effectiveOptOut: false,
          effectiveOptOutAt: null,
          suppressed: false,
          preservedPriorOptOut: false,
        }),
        scheduleNudges: async (lead) => {
          scheduledNudges.push(lead.id);
          return 3;
        },
      })
    );

    const server = await startServer(app);
    try {
      // 1) Active unbooked lead 36h old (>24h, <72h) -> MUST reuse and preserve original anchor & sponsor
      const anchor36h = new Date(BASE_NOW_MS - 36 * 60 * 60 * 1000).toISOString();
      const activeLead = db.seedLead({
        id: 1001,
        session_id: 'sess_36h',
        phone: '9810001001',
        ref_id: 'DL01',
        sponsor_id: 'DL01',
        assigned_downline_id: dl1.id,
        created_at: anchor36h,
        nudge_anchor_at: anchor36h,
      });
      const rReuse = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_36h',
          name: 'Reuse Lead',
          age: 30,
          gender: 'Male',
          city: 'Mumbai',
          phone: '+91 98100-01001',
          sponsor_id: 'DL02',
          whatsapp_opt_in: true,
        }),
      });
      const bReuse = (await rReuse.json()) as Record<string, unknown>;
      assert.equal(rReuse.status, 200);
      assert.equal(bReuse.deduplicated, true);
      assert.equal(bReuse.lead_id, activeLead.id);
      assert.equal(bReuse.sponsor_conflict, true);
      assert.equal(activeLead.nudge_anchor_at, anchor36h);
      assert.equal(activeLead.sponsor_id, 'DL01');

      // 2) Cancelled nudge lead only 2h old (<24h) -> MUST NOT reuse or restart cancelled sequence
      const recent2h = new Date(BASE_NOW_MS - 2 * 60 * 60 * 1000).toISOString();
      const cancelledLead = db.seedLead({
        id: 1002,
        session_id: 'sess_cancelled_2h',
        phone: '9810001002',
        created_at: recent2h,
        nudge_anchor_at: recent2h,
        nudge_cancelled_at: recent2h,
      });
      const rNewAfterCancel = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_cancelled_2h',
          name: 'Fresh Journey',
          age: 30,
          gender: 'Female',
          city: 'Pune',
          phone: '09810001002',
          whatsapp_opt_in: true,
        }),
      });
      const bNewAfterCancel = (await rNewAfterCancel.json()) as Record<string, unknown>;
      assert.equal(rNewAfterCancel.status, 201);
      assert.equal(bNewAfterCancel.deduplicated, false);
      assert.notEqual(bNewAfterCancel.lead_id, cancelledLead.id);
      assert.equal(cancelledLead.nudge_cancelled_at, recent2h);

      // 3) Expired (>72h) unbooked lead -> MUST allow genuinely new journey
      const old80h = new Date(BASE_NOW_MS - 80 * 60 * 60 * 1000).toISOString();
      const expiredLead = db.seedLead({
        id: 1003,
        session_id: 'sess_expired_80h',
        phone: '9810001003',
        created_at: old80h,
        nudge_anchor_at: old80h,
      });
      const rExpired = await fetch(`${server.baseUrl}/api/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_expired_80h',
          name: 'Returning Prospect',
          age: 30,
          gender: 'Male',
          city: 'Delhi',
          phone: '9810001003',
          whatsapp_opt_in: true,
        }),
      });
      const bExpired = (await rExpired.json()) as Record<string, unknown>;
      assert.equal(rExpired.status, 201);
      assert.equal(bExpired.deduplicated, false);
      assert.notEqual(bExpired.lead_id, expiredLead.id);
      assert.ok(scheduledNudges.includes(Number(bExpired.lead_id)));
    } finally {
      await server.close();
    }
  });

  it('Option C 2B & 2C: treats >7d pending_schedule Webinar.gg and unscheduled confirmed Cal.id as active without firing time-based reminders, and rejects incomplete lead rows', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL01');
    const old14d = new Date(BASE_NOW_MS - 14 * 24 * 60 * 60 * 1000).toISOString();

    // 2B: pending_schedule Webinar.gg registration 14 days old
    const pendWebLead = db.seedLead({
      id: 1101,
      phone: '9811001101',
      booking_status: 'booked',
      webinar_id: 'w_pend_14d',
      booked_at: old14d,
      created_at: old14d,
      nudge_anchor_at: RECENT_ANCHOR_ISO,
    });
    db.webinarRegs.push({
      id: 111,
      lead_id: pendWebLead.id,
      webinar_id: 'w_pend_14d',
      webinar_title: 'Pending Old',
      webinar_start_utc: null,
      webinar_url: 'https://webinar.gg/room/w_pend_14d',
      email: 'p14@example.com',
      phone: pendWebLead.phone,
      full_name: pendWebLead.name,
      status: 'pending_schedule',
      cancelled_at: null,
      created_at: old14d,
      reminder_24h_sent: false,
      reminder_1h_sent: false,
    });
    const pendWebNudge = db.seedJob({
      id: 1,
      job_key: 'crestline_nudge_01_gentle:lead:1101',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: pendWebLead.id,
      phone_key: '9811001101',
    });

    // 2C: Valid confirmed Cal.id booking 14 days old with appointment_start_at = null
    const unschedCalLead = db.seedLead({
      id: 1102,
      phone: '9811001102',
      booking_status: 'booked',
      webinar_id: null,
      cal_booking_uid: 'cal_uid_14d',
      appointment_start_at: null,
      booked_at: old14d,
      created_at: old14d,
      assigned_downline_id: dl1.id,
    });
    const unschedCalSibling = db.seedLead({
      id: 1103,
      session_id: 'sess_cal_sib',
      phone: '9811001102',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });
    const unschedCalNudge = db.seedJob({
      id: 2,
      job_key: 'crestline_nudge_01_gentle:lead:1103',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: unschedCalSibling.id,
      phone_key: '9811001102',
    });

    // Incomplete booked lead row (no cal_booking_uid, no booked_at, no appointment_start_at, no webinar_id)
    db.seedLead({
      id: 1104,
      phone: '9811001104',
      booking_status: 'booked',
      webinar_id: null,
      cal_booking_uid: null,
      appointment_start_at: null,
      booked_at: null,
      created_at: old14d,
    });
    const incompleteSibling = db.seedLead({
      id: 1105,
      session_id: 'sess_inc_sib',
      phone: '9811001104',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });

    const sentPhones: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sentPhones.push(normalizePhoneKey(req.destinationPhone));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(pendWebNudge.status, 'cancelled');
    assert.equal(unschedCalNudge.status, 'cancelled');
    assert.equal(unschedCalNudge.cancel_reason, 'active_booking_exists_for_phone');
    // Only the sibling of the incomplete record receives a nudge; ZERO time-based reminders sent!
    assert.deepEqual(sentPhones, [normalizePhoneKey(incompleteSibling.phone)]);
    assert.ok(unschedCalLead.id > 0);
  });

  it('Durable cross-cycle dedup: prevents duplicate nudges across separate cycles/restarts/formats while preserving winner later stages and allowing post-72h new journeys', async () => {
    const db = createP0CMockDb();
    const anchorT0 = new Date(BASE_NOW_MS - 1 * 60 * 60 * 1000).toISOString();
    const anchorT1 = new Date(BASE_NOW_MS - 40 * 60 * 1000).toISOString();

    const lWinner = db.seedLead({
      id: 1201,
      session_id: 'sess_w1',
      phone: '+91 98120-01200',
      nudge_anchor_at: anchorT0,
      created_at: anchorT0,
    });
    const lDup = db.seedLead({
      id: 1202,
      session_id: 'sess_w2',
      phone: '09812001200',
      nudge_anchor_at: anchorT1,
      created_at: anchorT1,
    });

    // Both leads have pre-existing pending jobs
    const wNudge1 = db.seedJob({
      id: 10,
      job_key: 'crestline_nudge_01_gentle:lead:1201',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: lWinner.id,
      phone_key: '+91 98120-01200',
      destination_phone: '919812001200',
      status: 'pending',
    });
    const dupNudge1 = db.seedJob({
      id: 11,
      job_key: 'crestline_nudge_01_gentle:lead:1202',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: lDup.id,
      phone_key: '09812001200',
      destination_phone: '919812001200',
      status: 'pending',
    });

    const sent: string[] = [];
    // Cycle 1: winner dispatches nudge_01
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sent.push(String(req.jobKey));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });
    assert.deepEqual(sent, [wNudge1.job_key]);
    assert.equal(wNudge1.status, 'accepted');
    assert.equal(dupNudge1.status, 'pending'); // deferred in cycle 1

    // Simulated process restart + Cycle 2 (fresh in-memory state!)
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sent.push(String(req.jobKey));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });
    assert.equal(dupNudge1.status, 'cancelled');
    assert.equal(dupNudge1.cancel_reason, 'duplicate_nudge_phone_journey_already_sent');
    assert.equal(wNudge1.status, 'accepted'); // history untouched

    // Winner's own stage 2 remains eligible in Cycle 3 (+25h)
    db.advanceNowMs(BASE_NOW_MS + 25 * 60 * 60 * 1000);
    lWinner.nudge_stage_sent = 1;
    const wNudge2 = db.seedJob({
      id: 12,
      job_key: 'crestline_nudge_02_interest:lead:1201',
      workflow: 'crestline_nudge_02_interest',
      lead_id: lWinner.id,
      phone_key: '9812001200',
      destination_phone: '919812001200',
      status: 'pending',
      next_attempt_at: new Date(db.getNowMs() - 60_000).toISOString(),
      expires_at: new Date(db.getNowMs() + 10 * 60 * 60 * 1000).toISOString(),
    });
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sent.push(String(req.jobKey));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });
    assert.equal(wNudge2.status, 'accepted');

    // Processing / failed_retryable / uncertain_timeout sibling states defer without overwriting
    for (const busyStatus of ['processing', 'failed_retryable', 'uncertain_timeout'] as const) {
      const busyDb = createP0CMockDb();
      const la = busyDb.seedLead({ id: 1301, phone: '9813001300', nudge_anchor_at: anchorT0, created_at: anchorT0 });
      const lb = busyDb.seedLead({ id: 1302, phone: '9813001300', nudge_anchor_at: anchorT1, created_at: anchorT1 });
      const busyJob = busyDb.seedJob({
        id: 20,
        job_key: 'crestline_nudge_01_gentle:lead:1301',
        workflow: 'crestline_nudge_01_gentle',
        lead_id: la.id,
        phone_key: '9813001300',
        status: busyStatus,
        next_attempt_at: new Date(BASE_NOW_MS + 60 * 60_000).toISOString(),
      });
      const waitJob = busyDb.seedJob({
        id: 21,
        job_key: 'crestline_nudge_01_gentle:lead:1302',
        workflow: 'crestline_nudge_01_gentle',
        lead_id: lb.id,
        phone_key: '9813001300',
        status: 'pending',
      });
      const busySent: string[] = [];
      await runWhatsAppCronCycle({
        runner: busyDb.runner,
        getNowMs: busyDb.getNowMs,
        getEnv: () => VALID_TG_ENV,
        sendWhatsAppNotification: async (req) => {
          busySent.push(String(req.jobKey));
          return makeAcceptedResult('wanotifier', req.workflow);
        },
      });
      assert.equal(busySent.length, 0);
      assert.equal(busyJob.status, busyStatus);
      assert.equal(waitJob.status, 'pending');
    }

    // Legitimate subsequent journey (>72h after previous anchor, even if stage 3 was accepted <72h ago)
    const nowForNewJourney = db.getNowMs();
    const oldJourneyAnchor = new Date(nowForNewJourney - 80 * 60 * 60 * 1000).toISOString();
    const recentStage3Created = new Date(nowForNewJourney - 30 * 60 * 60 * 1000).toISOString();
    const newJourneyAnchor = new Date(nowForNewJourney - 45 * 60 * 1000).toISOString();
    const oldLead = db.seedLead({
      id: 1401,
      session_id: 'sess_old_j',
      phone: '9814001400',
      nudge_anchor_at: oldJourneyAnchor,
      created_at: oldJourneyAnchor,
      nudge_stage_sent: 3,
    });
    db.seedJob({
      id: 30,
      job_key: 'crestline_nudge_03_action:lead:1401',
      workflow: 'crestline_nudge_03_action',
      lead_id: oldLead.id,
      phone_key: '9814001400',
      status: 'accepted',
      created_at: recentStage3Created,
    });
    const newLead = db.seedLead({
      id: 1402,
      session_id: 'sess_new_j',
      phone: '9814001400',
      nudge_anchor_at: newJourneyAnchor,
      created_at: newJourneyAnchor,
    });
    const newJourneySent: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        newJourneySent.push(String(req.jobKey));
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });
    assert.ok(newJourneySent.includes(`crestline_nudge_01_gentle:lead:${newLead.id}`));
  });

  it('Meta 131049 fail-closed: persists beyond 72h lifecycle via job or log evidence without mutating consent or blocking utility/DL Telegram', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL01');
    const tenDaysAgo = new Date(BASE_NOW_MS - 10 * 24 * 60 * 60 * 1000).toISOString();

    // Case A: 131049 job from 10 days ago blocks a brand-new journey beyond 72h
    const oldLead = db.seedLead({
      id: 1501,
      session_id: 'sess_131049_old',
      phone: '9815001500',
      created_at: tenDaysAgo,
      nudge_anchor_at: tenDaysAgo,
    });
    db.seedJob({
      id: 40,
      job_key: 'crestline_nudge_01_gentle:lead:1501',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: oldLead.id,
      phone_key: '9815001500',
      status: 'dead_letter',
      last_error_code: '131049',
      created_at: tenDaysAgo,
    });
    const newLeadJobCase = db.seedLead({
      id: 1502,
      session_id: 'sess_131049_new',
      phone: '+91 98150-01500',
      created_at: RECENT_ANCHOR_ISO,
      nudge_anchor_at: RECENT_ANCHOR_ISO,
    });
    const pendingNewNudge = db.seedJob({
      id: 41,
      job_key: 'crestline_nudge_01_gentle:lead:1502',
      workflow: 'crestline_nudge_01_gentle',
      lead_id: newLeadJobCase.id,
      phone_key: '9815001500',
      status: 'pending',
    });

    // Case B: 131049 evidence only in whatsapp_message_logs blocks a new journey beyond 72h
    const logLead = db.seedLead({
      id: 1503,
      session_id: 'sess_131049_log',
      phone: '9815001503',
      created_at: RECENT_ANCHOR_ISO,
      nudge_anchor_at: RECENT_ANCHOR_ISO,
    });
    db.messageLogs.push({
      id: 1,
      lead_id: 9999,
      phone_key: '09815001503',
      workflow: 'crestline_nudge_01_gentle',
      status: 'rejected_permanent',
      error_code: '131049',
      reconciled_at: null,
      created_at: tenDaysAgo,
    });

    // Utility reminder & DL Telegram for the same 131049-affected phone stay eligible
    const bookedSamePhone = db.seedLead({
      id: 1504,
      phone: '9815001500',
      booking_status: 'booked',
      appointment_start_at: FUTURE_START_ISO,
      assigned_downline_id: dl1.id,
    });

    const waSent: string[] = [];
    const tgSent: string[] = [];
    await runWhatsAppCronCycle({
      runner: db.runner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      sendWhatsAppNotification: async (req) => {
        waSent.push(req.workflow);
        return makeAcceptedResult('wanotifier', req.workflow);
      },
      sendTelegramNotification: async (req) => {
        tgSent.push(req.workflow);
        return makeAcceptedResult('telegram', req.workflow);
      },
    });

    assert.equal(pendingNewNudge.status, 'cancelled');
    assert.equal(pendingNewNudge.cancel_reason, 'prior_nudge_marketing_restricted_131049');
    assert.equal(newLeadJobCase.whatsapp_opt_in, true);
    assert.equal(newLeadJobCase.whatsapp_opt_out, false);
    assert.equal(logLead.whatsapp_opt_in, true);
    assert.deepEqual(waSent, ['crestline_reminder_final_lead']);
    assert.deepEqual(tgSent, ['crestline_reminder_final_dl']);
    assert.ok(bookedSamePhone.id > 0);
  });

  it('Aggregated DL Telegram webinar reminder: never fabricates participantCount=1 when 0 eligible participants remain', async () => {
    const db = createP0CMockDb();
    const dl1 = db.seedDl(1, 'DL01');

    // Only participant has been admin-reverted to lead -> eligible count is 0
    const revertedLead = db.seedLead({
      id: 1601,
      phone: '9816001601',
      booking_status: 'booked',
      webinar_id: 'w_zero',
      assigned_downline_id: dl1.id,
    });
    // Force an eligible registration row whose linked lead is reverted by matching webinar_id
    db.webinarRegs.push({
      id: 161,
      lead_id: revertedLead.id,
      webinar_id: 'w_zero',
      webinar_title: 'Zero Eligible',
      webinar_start_utc: FUTURE_START_ISO,
      webinar_url: 'https://webinar.gg/room/w_zero?token=secret',
      email: 'z@example.com',
      phone: revertedLead.phone,
      full_name: revertedLead.name,
      status: 'confirmed',
      cancelled_at: null,
      created_at: RECENT_ANCHOR_ISO,
      reminder_24h_sent: true,
      reminder_1h_sent: true,
    });
    // Set booking_status='booked' on a different webinar_id so the mock returns 0 for count
    revertedLead.webinar_id = 'w_zero';
    const origQuery = db.runner.query.bind(db.runner);
    const zeroCountRunner: QueryRunner = {
      async query<T extends Record<string, unknown>>(text: string, params?: unknown[]) {
        if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count\s+FROM webinar_registrations wr/i.test(text)) {
          return { rows: [{ count: 0 }] as unknown as T[], rowCount: 1 };
        }
        return origQuery<T>(text, params);
      },
    };

    const tgCalls: TelegramSendRequest[] = [];
    await runWhatsAppCronCycle({
      runner: zeroCountRunner,
      getNowMs: db.getNowMs,
      getEnv: () => WA_DISABLED_TG_ENABLED_ENV,
      checkDownlineTelegramEligible: async () => ({ allowed: true, reasonCode: null, reasonMessage: null }),
      sendTelegramNotification: async (req) => {
        tgCalls.push(req);
        return makeAcceptedResult('telegram', req.workflow);
      },
    });

    assert.equal(tgCalls.length, 0);
  });
});

describe('P0-C Final Race Fix — Direct nudge pre-dispatch eligibility re-validation', () => {
  it('cancels direct nudge with 0 provider calls when a Webinar.gg booking commits after batch selection and before dispatch', async () => {
    const db = createP0CMockDb();
    const lead = db.seedLead({
      id: 1701,
      phone: '9817001701',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });

    let injected = false;
    const origQuery = db.runner.query.bind(db.runner);
    const racingRunner: QueryRunner = {
      async query<T extends Record<string, unknown>>(text: string, params?: unknown[]) {
        // Inject confirmed webinar registration right after claim INSERT (after initial batch SELECT).
        if (!injected && /INSERT INTO whatsapp_outbound_jobs[\s\S]*'processing'/i.test(text)) {
          const res = await origQuery<T>(text, params);
          injected = true;
          lead.booking_status = 'booked';
          lead.webinar_id = 'w_race_1';
          lead.nudge_cancelled_at = new Date(BASE_NOW_MS).toISOString();
          db.webinarRegs.push({
            id: 171,
            lead_id: lead.id,
            webinar_id: 'w_race_1',
            webinar_title: 'Race Webinar',
            webinar_start_utc: FUTURE_START_ISO,
            webinar_url: 'https://webinar.gg/room/w_race_1',
            email: 'race@example.com',
            phone: lead.phone,
            full_name: lead.name,
            status: 'confirmed',
            cancelled_at: null,
            created_at: new Date(BASE_NOW_MS).toISOString(),
            reminder_24h_sent: false,
            reminder_1h_sent: false,
          });
          return res;
        }
        return origQuery<T>(text, params);
      },
    };

    let providerCalls = 0;
    const summary = await runWhatsAppCronCycle({
      runner: racingRunner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        providerCalls += 1;
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(providerCalls, 0);
    assert.equal(summary.nudges, 0);
    assert.equal(summary.cancelledOrExpired, 1);
    const job = db.jobs.find((j) => j.lead_id === lead.id);
    assert.ok(job);
    assert.equal(job.status, 'cancelled');
    assert.equal(job.cancel_reason, 'lead_not_eligible_or_booked');
    assert.equal(
      deriveWhatsAppDeliveryStages({
        status: job.status,
        provider: 'wanotifier',
        attempts: job.attempts,
        cancel_reason: job.cancel_reason,
      }).requestAttempted,
      false
    );
  });

  it('cancels direct nudge with 0 provider calls when a Cal.id booking commits after batch selection (even with null appointment_start_at)', async () => {
    const db = createP0CMockDb();
    const lead = db.seedLead({
      id: 1702,
      phone: '9817001702',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });
    const sibLead = db.seedLead({
      id: 1703,
      session_id: 'sess_race_cal_sib',
      phone: '9817001702',
      nudge_anchor_at: new Date(BASE_NOW_MS - 35 * 60 * 1000).toISOString(),
      created_at: new Date(BASE_NOW_MS - 35 * 60 * 1000).toISOString(),
    });

    let injected = false;
    const origQuery = db.runner.query.bind(db.runner);
    const racingRunner: QueryRunner = {
      async query<T extends Record<string, unknown>>(text: string, params?: unknown[]) {
        if (!injected && /INSERT INTO whatsapp_outbound_jobs[\s\S]*'processing'/i.test(text)) {
          const res = await origQuery<T>(text, params);
          injected = true;
          // Simulate Cal.id booking committed on sibling lead row (phone-wide active booking, unscheduled).
          sibLead.booking_status = 'booked';
          sibLead.webinar_id = null;
          sibLead.cal_booking_uid = 'cal_race_uid';
          sibLead.appointment_start_at = null;
          sibLead.booked_at = new Date(BASE_NOW_MS).toISOString();
          return res;
        }
        return origQuery<T>(text, params);
      },
    };

    let providerCalls = 0;
    await runWhatsAppCronCycle({
      runner: racingRunner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        providerCalls += 1;
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(providerCalls, 0);
    const job = db.jobs.find((j) => j.lead_id === lead.id);
    assert.ok(job);
    assert.equal(job.status, 'cancelled');
    assert.equal(job.cancel_reason, 'active_booking_exists_for_phone');
  });

  it('prevents transmission when a booking commits right before final check, preserves accepted/uncertain history when booking commits after send starts, and still dispatches eligible leads', async () => {
    // Part A: Booking commits right after HTTP transmission begins -> accepted history preserved, never retried/overwritten.
    const dbAccepted = createP0CMockDb();
    const leadA = dbAccepted.seedLead({
      id: 1704,
      phone: '9817001704',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });
    const eligibleLead = dbAccepted.seedLead({
      id: 1705,
      phone: '9817001705',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });

    const sentLeads: number[] = [];
    await runWhatsAppCronCycle({
      runner: dbAccepted.runner,
      getNowMs: dbAccepted.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        sentLeads.push(req.leadId ?? 0);
        if (req.leadId === leadA.id) {
          // Booking commits mid-flight while provider call is in progress.
          leadA.booking_status = 'booked';
          leadA.appointment_start_at = FUTURE_START_ISO;
          await cancelBookingRemindersForLead(leadA.id, 'booking_confirmed', { runner: dbAccepted.runner });
        }
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.deepEqual(sentLeads.sort((a, b) => a - b), [leadA.id, eligibleLead.id]);
    assert.equal(dbAccepted.jobs.find((j) => j.lead_id === leadA.id)?.status, 'accepted');
    assert.equal(dbAccepted.jobs.find((j) => j.lead_id === eligibleLead.id)?.status, 'accepted');

    // Part B: Timeout (uncertain_timeout) with mid-flight booking -> preserved safely, never retried/overwritten.
    const dbUncertain = createP0CMockDb();
    const leadU = dbUncertain.seedLead({
      id: 1706,
      phone: '9817001706',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });
    await runWhatsAppCronCycle({
      runner: dbUncertain.runner,
      getNowMs: dbUncertain.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        leadU.booking_status = 'booked';
        leadU.appointment_start_at = FUTURE_START_ISO;
        return {
          ok: false,
          accepted: false,
          deliveryConfirmed: false,
          reconciliationRequired: true,
          state: 'uncertain_timeout',
          retryable: false,
          provider: 'wanotifier',
          workflow: req.workflow,
          recipientPhone: req.destinationPhone,
          httpStatus: null,
          providerMessageId: null,
          providerResponse: null,
          errorCategory: 'network_timeout',
          errorCode: 'REQUEST_TIMEOUT',
          errorMessage: 'Simulated timeout during mid-flight booking',
          attempts: 1,
        };
      },
    });
    assert.equal(dbUncertain.jobs.find((j) => j.lead_id === leadU.id)?.status, 'uncertain_timeout');

    // Part C: Second cycle after restart never retries leadU's uncertain nudge.
    const retryWorkflows: string[] = [];
    await runWhatsAppCronCycle({
      runner: dbUncertain.runner,
      getNowMs: dbUncertain.getNowMs,
      getEnv: () => VALID_TG_ENV,
      sendWhatsAppNotification: async (req) => {
        retryWorkflows.push(req.workflow);
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });
    assert.equal(
      retryWorkflows.filter((w) => w.startsWith('crestline_nudge_')).length,
      0
    );
    assert.equal(
      dbUncertain.jobs.find((j) => j.lead_id === leadU.id && j.workflow.startsWith('crestline_nudge_'))?.status,
      'uncertain_timeout'
    );
  });

  it('defers safely via releaseUnstartedClaimedJob without consuming a provider attempt when budget runs out before the final eligibility check', async () => {
    const db = createP0CMockDb();
    const lead = db.seedLead({
      id: 1707,
      phone: '9817001707',
      nudge_anchor_at: RECENT_ANCHOR_ISO,
      created_at: RECENT_ANCHOR_ISO,
    });

    let fakeNow = BASE_NOW_MS;
    const budget = createCronExecutionBudget({
      totalBudgetMs: 20_000,
      cleanupReserveMs: 2_000,
      whatsappRequestTimeoutMs: 5_000,
      minFinalizeBufferMs: 1_000,
      minDbOpBudgetMs: 500,
      nowMonotonicMs: () => fakeNow,
    });

    const origQuery = db.runner.query.bind(db.runner);
    const slowClaimRunner: QueryRunner = {
      async query<T extends Record<string, unknown>>(text: string, params?: unknown[]) {
        const res = await origQuery<T>(text, params);
        // After claiming the job, simulate elapsed DB time leaving < minDbOpBudgetMs for the final check.
        if (/INSERT INTO whatsapp_outbound_jobs[\s\S]*'processing'/i.test(text)) {
          fakeNow = BASE_NOW_MS + 17_800; // 200ms remaining < 500ms minDbOpBudgetMs
        }
        return res;
      },
    };

    let providerCalls = 0;
    const summary = await runWhatsAppCronCycle({
      runner: slowClaimRunner,
      getNowMs: db.getNowMs,
      getEnv: () => VALID_TG_ENV,
      budget,
      sendWhatsAppNotification: async (req) => {
        providerCalls += 1;
        return makeAcceptedResult('wanotifier', req.workflow);
      },
    });

    assert.equal(providerCalls, 0);
    assert.equal(summary.nudges, 0);
    const job = db.jobs.find((j) => j.lead_id === lead.id);
    assert.ok(job);
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 0);
    assert.equal(job.last_error_code, 'BUDGET_DEFERRED');
    assert.equal(job.locked_at, null);
    assert.equal(
      deriveWhatsAppDeliveryStages({
        status: job.status,
        provider: 'wanotifier',
        attempts: job.attempts,
        last_error_code: job.last_error_code,
      }).messageFailed,
      false
    );
  });
});
