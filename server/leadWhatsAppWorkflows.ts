/**
 * Lead & inbound WhatsApp workflow registry (WANotifier exclusive).
 *
 * Downline Leader (DL) Telegram workflow definitions live separately in
 * `./dlTelegramWorkflows.ts` and are structurally excluded from WANotifier.
 */
export type LeadWhatsAppWorkflowId =
  | 'funnel_link_reply'
  | 'crestline_nudge_01_gentle'
  | 'crestline_nudge_02_interest'
  | 'crestline_nudge_03_action'
  | 'crestline_booking_confirmation_lead'
  | 'crestline_reminder_booking'
  | 'crestline_reminder_event_day'
  | 'crestline_reminder_final_lead';

export type WhatsAppTemplateCategory = 'marketing' | 'utility';

/**
 * The 8 active Lead/inbound WhatsApp workflows delivered exclusively via WANotifier.
 */
export const REQUIRED_LEAD_WHATSAPP_WORKFLOWS: readonly LeadWhatsAppWorkflowId[] = [
  'funnel_link_reply',
  'crestline_nudge_01_gentle',
  'crestline_nudge_02_interest',
  'crestline_nudge_03_action',
  'crestline_booking_confirmation_lead',
  'crestline_reminder_booking',
  'crestline_reminder_event_day',
  'crestline_reminder_final_lead',
] as const;

export interface LeadWhatsAppWorkflowVariablesMap {
  funnel_link_reply: {
    recipientName: string;
    trackedUrl: string;
  };
  crestline_nudge_01_gentle: {
    firstName: string;
    resumeUrl: string;
  };
  crestline_nudge_02_interest: {
    firstName: string;
    resumeUrl: string;
  };
  crestline_nudge_03_action: {
    firstName: string;
    resumeUrl: string;
  };
  crestline_booking_confirmation_lead: {
    leadName: string;
    eventDate: string;
    eventTime: string;
    venueOrMode: string;
    joinUrl: string;
  };
  crestline_reminder_booking: {
    leadName: string;
    eventDate: string;
    eventTime: string;
    joinUrl: string;
  };
  crestline_reminder_event_day: {
    leadName: string;
    eventDate: string;
    eventTime: string;
    joinUrl: string;
  };
  crestline_reminder_final_lead: {
    leadName: string;
    eventDate: string;
    eventTime: string;
    joinUrl: string;
  };
}

export interface LeadWorkflowConfig<W extends LeadWhatsAppWorkflowId = LeadWhatsAppWorkflowId> {
  workflow: W;
  channel: 'whatsapp';
  category: WhatsAppTemplateCategory;
  recipientRole: 'lead' | 'inbound_contact';
  requiresExplicitConsent: boolean;
  wanotifierWebhookUrlEnvVar: string;
  wanotifierVarKeysEnvVar: string;
  wanotifierParamCountEnvVar: string;
  defaultRecipientName: string;
  toNamedVariables: (variables: LeadWhatsAppWorkflowVariablesMap[W]) => Record<string, string>;
  toOrderedValues: (variables: LeadWhatsAppWorkflowVariablesMap[W]) => string[];
}

export interface ResolvedLeadWorkflowTemplate {
  workflow: LeadWhatsAppWorkflowId;
  channel: 'whatsapp';
  category: WhatsAppTemplateCategory;
  recipientRole: 'lead' | 'inbound_contact';
  requiresExplicitConsent: boolean;
  wanotifierWebhookUrlEnvVar: string;
  wanotifierWebhookUrl: string;
  wanotifierVarKeysEnvVar: string;
  wanotifierDefaultVarKeys: string[] | null;
  wanotifierParamCountEnvVar: string;
  wanotifierConfiguredParamCount: number | null;
  wanotifierParamCountInvalid: boolean;
  defaultRecipientName: string;
  positionalParams: string[];
  namedVariables: Record<string, string>;
}

export function sanitizeTemplateValue(value: unknown): string {
  const cleaned = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  return cleaned || 'See details';
}

const REQUIRED_LEAD_WORKFLOW_FIELDS: Record<LeadWhatsAppWorkflowId, readonly string[]> = {
  funnel_link_reply: ['recipientName', 'trackedUrl'],
  crestline_nudge_01_gentle: ['firstName', 'resumeUrl'],
  crestline_nudge_02_interest: ['firstName', 'resumeUrl'],
  crestline_nudge_03_action: ['firstName', 'resumeUrl'],
  crestline_booking_confirmation_lead: ['leadName', 'eventDate', 'eventTime', 'venueOrMode', 'joinUrl'],
  crestline_reminder_booking: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_event_day: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_final_lead: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
};

export function getRequiredFieldCount(workflow: LeadWhatsAppWorkflowId): number {
  return REQUIRED_LEAD_WORKFLOW_FIELDS[workflow].length;
}

export function validateWorkflowVariables<W extends LeadWhatsAppWorkflowId>(
  workflow: W,
  variables: LeadWhatsAppWorkflowVariablesMap[W] | undefined | null
): { ok: true } | { ok: false; missingFields: string[] } {
  const required = REQUIRED_LEAD_WORKFLOW_FIELDS[workflow];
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

export function isLeadWhatsAppWorkflowId(value: unknown): value is LeadWhatsAppWorkflowId {
  return (
    typeof value === 'string' &&
    (REQUIRED_LEAD_WHATSAPP_WORKFLOWS as readonly string[]).includes(value)
  );
}

const LEAD_WHATSAPP_REGISTRY: {
  [K in LeadWhatsAppWorkflowId]: LeadWorkflowConfig<K>;
} = {
  funnel_link_reply: {
    workflow: 'funnel_link_reply',
    channel: 'whatsapp',
    category: 'utility',
    recipientRole: 'inbound_contact',
    requiresExplicitConsent: false,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_FUNNEL_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_FUNNEL_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_FUNNEL_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      recipientName: sanitizeTemplateValue(vars.recipientName),
      trackedUrl: sanitizeTemplateValue(vars.trackedUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.recipientName),
      sanitizeTemplateValue(vars.trackedUrl),
    ],
  },
  crestline_nudge_01_gentle: {
    workflow: 'crestline_nudge_01_gentle',
    channel: 'whatsapp',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_01_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_01_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_01_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      firstName: sanitizeTemplateValue(vars.firstName),
      resumeUrl: sanitizeTemplateValue(vars.resumeUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.firstName),
      sanitizeTemplateValue(vars.resumeUrl),
    ],
  },
  crestline_nudge_02_interest: {
    workflow: 'crestline_nudge_02_interest',
    channel: 'whatsapp',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_02_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_02_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_02_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      firstName: sanitizeTemplateValue(vars.firstName),
      resumeUrl: sanitizeTemplateValue(vars.resumeUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.firstName),
      sanitizeTemplateValue(vars.resumeUrl),
    ],
  },
  crestline_nudge_03_action: {
    workflow: 'crestline_nudge_03_action',
    channel: 'whatsapp',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_03_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_03_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_03_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      firstName: sanitizeTemplateValue(vars.firstName),
      resumeUrl: sanitizeTemplateValue(vars.resumeUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.firstName),
      sanitizeTemplateValue(vars.resumeUrl),
    ],
  },
  crestline_booking_confirmation_lead: {
    workflow: 'crestline_booking_confirmation_lead',
    channel: 'whatsapp',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_BOOKING_LEAD_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_BOOKING_LEAD_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_BOOKING_LEAD_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      eventDate: sanitizeTemplateValue(vars.eventDate),
      eventTime: sanitizeTemplateValue(vars.eventTime),
      venueOrMode: sanitizeTemplateValue(vars.venueOrMode),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.eventDate),
      sanitizeTemplateValue(vars.eventTime),
      sanitizeTemplateValue(vars.venueOrMode),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
  crestline_reminder_booking: {
    workflow: 'crestline_reminder_booking',
    channel: 'whatsapp',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_REMINDER_BOOKING_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_REMINDER_BOOKING_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_REMINDER_BOOKING_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      eventDate: sanitizeTemplateValue(vars.eventDate),
      eventTime: sanitizeTemplateValue(vars.eventTime),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.eventDate),
      sanitizeTemplateValue(vars.eventTime),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
  crestline_reminder_event_day: {
    workflow: 'crestline_reminder_event_day',
    channel: 'whatsapp',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_REMINDER_EVENT_DAY_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_REMINDER_EVENT_DAY_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_REMINDER_EVENT_DAY_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      eventDate: sanitizeTemplateValue(vars.eventDate),
      eventTime: sanitizeTemplateValue(vars.eventTime),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.eventDate),
      sanitizeTemplateValue(vars.eventTime),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
  crestline_reminder_final_lead: {
    workflow: 'crestline_reminder_final_lead',
    channel: 'whatsapp',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_REMINDER_FINAL_LEAD_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_REMINDER_FINAL_LEAD_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_REMINDER_FINAL_LEAD_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      eventDate: sanitizeTemplateValue(vars.eventDate),
      eventTime: sanitizeTemplateValue(vars.eventTime),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.eventDate),
      sanitizeTemplateValue(vars.eventTime),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
};

export function getLeadWorkflowConfig<W extends LeadWhatsAppWorkflowId>(
  workflow: W
): LeadWorkflowConfig<W> {
  return LEAD_WHATSAPP_REGISTRY[workflow];
}

function parseVarKeys(raw: string | undefined): string[] | null {
  if (!raw || !raw.trim()) return null;
  const keys = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return keys.length > 0 ? keys : null;
}

function parseConfiguredParamCount(raw: string | undefined): {
  count: number | null;
  invalid: boolean;
} {
  if (!raw || !raw.trim()) {
    return { count: null, invalid: false };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { count: null, invalid: true };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 20) {
    return { count: null, invalid: true };
  }
  return { count: parsed, invalid: false };
}

export function resolveLeadWorkflowTemplate<W extends LeadWhatsAppWorkflowId>(
  workflow: W,
  variables: LeadWhatsAppWorkflowVariablesMap[W],
  env: Record<string, string | undefined> = process.env
): ResolvedLeadWorkflowTemplate {
  const config = getLeadWorkflowConfig(workflow);
  const parsedCount = parseConfiguredParamCount(env[config.wanotifierParamCountEnvVar]);
  return {
    workflow,
    channel: 'whatsapp',
    category: config.category,
    recipientRole: config.recipientRole,
    requiresExplicitConsent: config.requiresExplicitConsent,
    wanotifierWebhookUrlEnvVar: config.wanotifierWebhookUrlEnvVar,
    wanotifierWebhookUrl: (env[config.wanotifierWebhookUrlEnvVar] || '').trim(),
    wanotifierVarKeysEnvVar: config.wanotifierVarKeysEnvVar,
    wanotifierDefaultVarKeys: parseVarKeys(env[config.wanotifierVarKeysEnvVar]),
    wanotifierParamCountEnvVar: config.wanotifierParamCountEnvVar,
    wanotifierConfiguredParamCount: parsedCount.count,
    wanotifierParamCountInvalid: parsedCount.invalid,
    defaultRecipientName: config.defaultRecipientName,
    positionalParams: config.toOrderedValues(variables),
    namedVariables: config.toNamedVariables(variables),
  };
}
