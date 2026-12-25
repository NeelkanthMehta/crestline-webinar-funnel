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
const PAST_START_ISO = new Date(BASE_NOW_MS - 3 * 24 * 60 * 60 * 1000).toISOString();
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

function createP0CMockDb(initialNowMs = BASE_NOW_MS) {
  let nowMs = initialNowMs;
  let nextLeadId = 90;
  let nextJobId = 1;
  const leads: P0CLead[] = [];
  const downlines: DownlineRecord[] = [];
  const webinarRegs: P0CWebinarReg[] = [];
  const jobs: WhatsAppOutboundJobRow[] = [];
  const optOuts = new Set<string>();
  const uncertainPhones = new Set<string>();
  const uncertainLeadIds = new Set<number>();
  const tgAccounts: P0CTgAccount[] = [];
  const locksHeld = new Map<string, Promise<void>>();
  let advisoryLockCalls = 0;

  const isoNow = () => new Date(nowMs).toISOString();

  function hasActiveBookingForLead(lead: P0CLead): boolean {
    if (lead.booking_status === 'booked' && !lead.booking_cancelled_at) {
      if (lead.appointment_start_at && Date.parse(lead.appointment_start_at) > nowMs) {
        return true;
      }
      if (!lead.appointment_start_at && !lead.webinar_id) {
        const ref = lead.booked_at || lead.created_at;
        if (Date.parse(ref) >= nowMs - 7 * 24 * 60 * 60 * 1000) return true;
      }
    }
    return webinarRegs.some(
      (wr) =>
        wr.lead_id === lead.id &&
        (wr.status === 'confirmed' || wr.status === 'pending_schedule') &&
        !wr.cancelled_at &&
        ((wr.webinar_start_utc !== null && Date.parse(wr.webinar_start_utc) > nowMs) ||
          (wr.webinar_start_utc === null &&
            wr.status === 'pending_schedule' &&
            Date.parse(wr.created_at) >= nowMs - 7 * 24 * 60 * 60 * 1000))
    );
  }

  function hasActiveBookingForPhone(phoneKey: string, excludeLeadId?: number): boolean {
    const activeReg = webinarRegs.some((wr) => {
      if (normalizePhoneKey(wr.phone) !== phoneKey) return false;
      if (wr.status !== 'confirmed' && wr.status !== 'pending_schedule') return false;
      if (wr.cancelled_at) return false;
      const linked = wr.lead_id ? leads.find((l) => l.id === wr.lead_id) : null;
      if (linked?.booking_cancelled_at) return false;
      if (wr.webinar_start_utc !== null) return Date.parse(wr.webinar_start_utc) > nowMs;
      return (
        wr.status === 'pending_schedule' &&
        Date.parse(wr.created_at) >= nowMs - 7 * 24 * 60 * 60 * 1000
      );
    });
    if (activeReg) return true;
    return leads.some((l) => {
      if (excludeLeadId !== undefined && l.id === excludeLeadId) return false;
      if (normalizePhoneKey(l.phone) !== phoneKey) return false;
      if (l.booking_status !== 'booked' || l.booking_cancelled_at) return false;
      if (l.appointment_start_at) return Date.parse(l.appointment_start_at) > nowMs;
      if (!l.webinar_id) {
        return Date.parse(l.booked_at || l.created_at) >= nowMs - 7 * 24 * 60 * 60 * 1000;
      }
      return false;
    });
  }

  async function withTransaction<T>(fn: (client: QueryRunner) => Promise<T>): Promise<T> {
    let releaseCurrent: (() => void) | null = null;
    const heldKeys: string[] = [];
    const txRunner: QueryRunner = {
      async query<R extends Record<string, unknown>>(
        text: string,
        params: unknown[] = []
      ): Promise<{ rows: R[]; rowCount: number | null }> {
        if (/SELECT pg_advisory_xact_lock/i.test(text)) {
          advisoryLockCalls += 1;
          const key = `${String(params[0])}:${String(params[1])}`;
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

      // Existing journey lead lookup in leadCapture
      if (/SELECT l\.id, l\.email, l\.ref_id/i.test(text)) {
        const sessionId = String(params[0]);
        const phoneKey = String(params[1]);
        const matched = leads
          .filter((l) => {
            if (l.session_id !== sessionId) return false;
            if (normalizePhoneKey(l.phone) !== phoneKey) return false;
            const within24h = Date.parse(l.created_at) >= nowMs - 24 * 60 * 60 * 1000;
            const openWithin72h =
              l.booking_status === 'lead' &&
              !l.nudge_cancelled_at &&
              !l.booking_cancelled_at &&
              Date.parse(l.nudge_anchor_at || l.created_at) >= nowMs - 72 * 60 * 60 * 1000;
            return within24h || openWithin72h || hasActiveBookingForLead(l);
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

      // checkCandidateBeforeDispatch: webinar_registrations check for lead nudge
      if (/SELECT id FROM webinar_registrations\s+WHERE lead_id = \$1/i.test(text)) {
        const reg = webinarRegs.find(
          (r) => r.lead_id === Number(params[0]) && r.status !== 'cancelled' && !r.cancelled_at
        );
        return { rows: reg ? ([{ id: reg.id }] as unknown as T[]) : [], rowCount: reg ? 1 : 0 };
      }

      // checkCandidateBeforeDispatch: prior nudge blocked check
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

      // Confirmed webinar participants count for DL
      if (/SELECT COUNT\(DISTINCT wr\.id\)::int AS count\s+FROM webinar_registrations wr/i.test(text)) {
        const webinarId = String(params[0]);
        const dlId = Number(params[1]);
        const count = webinarRegs.filter((wr) => {
          if (wr.webinar_id !== webinarId || wr.status !== 'confirmed' || wr.cancelled_at) return false;
          const l = wr.lead_id ? leads.find((item) => item.id === wr.lead_id) : null;
          return l?.assigned_downline_id === dlId && !l.booking_cancelled_at;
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
          const priorBlocked = jobs.some(
            (j) =>
              j.lead_id === l.id &&
              nudgeWorkflows.includes(j.workflow) &&
              (j.status === 'suppressed' ||
                j.status === 'dead_letter' ||
                (j.status === 'blocked_provider_unavailable' &&
                  j.last_error_code === 'WHATSAPP_NOTIFICATIONS_DISABLED'))
          );
          if (priorBlocked) return false;
          return true;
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
    optOuts,
    uncertainPhones,
    uncertainLeadIds,
    tgAccounts,
    seedDl,
    seedLead,
    seedJob,
    getNowMs: () => nowMs,
    getAdvisoryLockCalls: () => advisoryLockCalls,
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
      db.leads[0].appointment_start_at = PAST_START_ISO;
      db.leads[0].booked_at = PAST_START_ISO;
      db.leads[0].created_at = PAST_START_ISO;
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
