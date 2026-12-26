/**
 * Private Downline Leader (DL) Telegram workflow registry.
 *
 * DL operational communications are permanently isolated from Lead WhatsApp
 * (WANotifier) and belong exclusively to the dedicated Crestline Telegram bot
 * (private 1-to-1 chats only; no groups, no WhatsApp fallback).
 */

export type DownlineTelegramWorkflowId =
  | 'downline_lead_alert'
  | 'crestline_booking_confirmation_dl'
  | 'crestline_reminder_final_dl';

export const DOWNLINE_TELEGRAM_WORKFLOWS: readonly DownlineTelegramWorkflowId[] = [
  'downline_lead_alert',
  'crestline_booking_confirmation_dl',
  'crestline_reminder_final_dl',
] as const;

export interface DownlineTelegramWorkflowVariablesMap {
  downline_lead_alert: {
    leadName: string;
    age: number | string;
    location: string;
  };
  crestline_booking_confirmation_dl: {
    participantName: string;
    participantMobile: string;
    participantEmail: string;
    eventName: string;
    eventDateTime: string;
    bookingRef: string;
    /** Optional Cal.id one-to-one metadata (not required for webinar/legacy callers). */
    bookingType?: 'cal_id' | 'webinar_gg';
    sponsorName?: string;
    eventDate?: string;
    eventTime?: string;
    meetingPlatform?: string;
  };
  crestline_reminder_final_dl: {
    eventDate: string;
    eventTime: string;
    participantCount: number | string;
    joinUrl: string;
  };
}

export interface DownlineTelegramWorkflowConfig<
  W extends DownlineTelegramWorkflowId = DownlineTelegramWorkflowId,
> {
  workflow: W;
  channel: 'telegram';
  recipientRole: 'downline';
  requiredFields: readonly (keyof DownlineTelegramWorkflowVariablesMap[W] & string)[];
  containsParticipantPii: boolean;
  description: string;
}

const DOWNLINE_TELEGRAM_REGISTRY: {
  [K in DownlineTelegramWorkflowId]: DownlineTelegramWorkflowConfig<K>;
} = {
  downline_lead_alert: {
    workflow: 'downline_lead_alert',
    channel: 'telegram',
    recipientRole: 'downline',
    requiredFields: ['leadName', 'age', 'location'],
    containsParticipantPii: false,
    description: 'Private DL alert when a prospect submits Step 1 via Priority 1 sponsor lock.',
  },
  crestline_booking_confirmation_dl: {
    workflow: 'crestline_booking_confirmation_dl',
    channel: 'telegram',
    recipientRole: 'downline',
    requiredFields: [
      'participantName',
      'participantMobile',
      'participantEmail',
      'eventName',
      'eventDateTime',
      'bookingRef',
    ],
    containsParticipantPii: true,
    description: 'Private DL booking confirmation for Cal ID 1-on-1 or Webinar.gg registration.',
  },
  crestline_reminder_final_dl: {
    workflow: 'crestline_reminder_final_dl',
    channel: 'telegram',
    recipientRole: 'downline',
    requiredFields: ['eventDate', 'eventTime', 'participantCount', 'joinUrl'],
    containsParticipantPii: false,
    description:
      'Private DL T-60 minute session reminder with live participant count and token-stripped join URL.',
  },
};

export function isDownlineTelegramWorkflowId(value: unknown): value is DownlineTelegramWorkflowId {
  return (
    typeof value === 'string' &&
    (DOWNLINE_TELEGRAM_WORKFLOWS as readonly string[]).includes(value)
  );
}

export function getDownlineTelegramWorkflowConfig<W extends DownlineTelegramWorkflowId>(
  workflow: W
): DownlineTelegramWorkflowConfig<W> {
  return DOWNLINE_TELEGRAM_REGISTRY[workflow];
}

export function getDownlineTelegramRequiredFieldCount(
  workflow: DownlineTelegramWorkflowId
): number {
  return DOWNLINE_TELEGRAM_REGISTRY[workflow].requiredFields.length;
}

export function validateDownlineTelegramVariables<W extends DownlineTelegramWorkflowId>(
  workflow: W,
  variables: DownlineTelegramWorkflowVariablesMap[W] | undefined | null
): { ok: true } | { ok: false; missingFields: string[] } {
  const required = DOWNLINE_TELEGRAM_REGISTRY[workflow].requiredFields;
  if (!variables || typeof variables !== 'object') {
    return { ok: false, missingFields: [...required] };
  }
  const record = variables as Record<string, unknown>;
  const missingFields: string[] = [];
  for (const field of required) {
    const raw = record[field];
    const str =
      typeof raw === 'string'
        ? raw.trim()
        : typeof raw === 'number' && Number.isFinite(raw)
          ? String(raw)
          : '';
    if (!str) {
      missingFields.push(field);
    }
  }
  return missingFields.length === 0 ? { ok: true } : { ok: false, missingFields };
}
