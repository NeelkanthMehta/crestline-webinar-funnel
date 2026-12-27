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
  | 'crestline_reminder_final_lead'
  | 'conversion_reply';

export type WhatsAppMessageKind = 'session_reply' | 'template';
export type WhatsAppTemplateCategory = 'marketing' | 'utility';
export type WhatsAppWorkflowCategory = WhatsAppTemplateCategory | 'session';

/**
 * The 8 active Lead/inbound WhatsApp workflows delivered exclusively via WANotifier:
 * - 1 free-form session reply (`funnel_link_reply`) via Messaging API (/api/v1/messages)
 * - 7 template-based transactional notification workflows via dedicated webhook URLs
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

/**
 * Conversion-journey free-form WhatsApp session reply workflow (P1.2 + P1.3).
 * Uses the existing WANotifier Messaging API (`WANOTIFIER_API_KEY`) inside an
 * active 24-hour customer service window; requires no new Meta template or env var.
 */
export const CONVERSION_WHATSAPP_WORKFLOWS: readonly LeadWhatsAppWorkflowId[] = [
  'conversion_reply',
] as const;

/**
 * The 7 template-based transactional Lead WhatsApp workflows.
 * Parameter counts: 2, 2, 2, 5, 4, 4, 4.
 */
export const TEMPLATE_LEAD_WHATSAPP_WORKFLOWS: readonly LeadWhatsAppWorkflowId[] = [
  'crestline_nudge_01_gentle',
  'crestline_nudge_02_interest',
  'crestline_nudge_03_action',
  'crestline_booking_confirmation_lead',
  'crestline_reminder_booking',
  'crestline_reminder_event_day',
  'crestline_reminder_final_lead',
] as const;

/**
 * Deprecated env vars from the retired Funnel Link Reply Marketing template.
 * Retained only for config-validator deprecation warnings; never used at runtime.
 */
export const DEPRECATED_FUNNEL_TEMPLATE_ENV_VARS = [
  'WANOTIFIER_FUNNEL_WEBHOOK_URL',
  'WANOTIFIER_FUNNEL_VAR_KEYS',
  'WANOTIFIER_FUNNEL_PARAM_COUNT',
] as const;

export interface LeadWhatsAppWorkflowVariablesMap {
  funnel_link_reply: {
    recipientName?: string;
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
  conversion_reply: {
    messageBody: string;
  };
}

export interface LeadWorkflowConfig<W extends LeadWhatsAppWorkflowId = LeadWhatsAppWorkflowId> {
  workflow: W;
  channel: 'whatsapp';
  messageKind: WhatsAppMessageKind;
  category: WhatsAppWorkflowCategory;
  recipientRole: 'lead' | 'inbound_contact';
  requiresExplicitConsent: boolean;
  requiresActiveServiceWindow: boolean;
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
  messageKind: WhatsAppMessageKind;
  category: WhatsAppWorkflowCategory;
  recipientRole: 'lead' | 'inbound_contact';
  requiresExplicitConsent: boolean;
  requiresActiveServiceWindow: boolean;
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
  // recipientName is optional for the session reply; formatter uses a neutral greeting when unavailable.
  funnel_link_reply: ['trackedUrl'],
  crestline_nudge_01_gentle: ['firstName', 'resumeUrl'],
  crestline_nudge_02_interest: ['firstName', 'resumeUrl'],
  crestline_nudge_03_action: ['firstName', 'resumeUrl'],
  crestline_booking_confirmation_lead: ['leadName', 'eventDate', 'eventTime', 'venueOrMode', 'joinUrl'],
  crestline_reminder_booking: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_event_day: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_final_lead: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  conversion_reply: ['messageBody'],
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
    ((REQUIRED_LEAD_WHATSAPP_WORKFLOWS as readonly string[]).includes(value) ||
      (CONVERSION_WHATSAPP_WORKFLOWS as readonly string[]).includes(value))
  );
}

const LEAD_WHATSAPP_REGISTRY: {
  [K in LeadWhatsAppWorkflowId]: LeadWorkflowConfig<K>;
} = {
  funnel_link_reply: {
    workflow: 'funnel_link_reply',
    channel: 'whatsapp',
    messageKind: 'session_reply',
    category: 'session',
    recipientRole: 'inbound_contact',
    requiresExplicitConsent: false,
    requiresActiveServiceWindow: true,
    // Transactional Marketing template retired from runtime; never used as fallback.
    wanotifierWebhookUrlEnvVar: '',
    wanotifierVarKeysEnvVar: '',
    wanotifierParamCountEnvVar: '',
    defaultRecipientName: 'there',
    toNamedVariables: (vars) => ({
      recipientName: typeof vars.recipientName === 'string' ? vars.recipientName.trim() : '',
      trackedUrl: sanitizeTemplateValue(vars.trackedUrl),
    }),
    toOrderedValues: (vars) => [
      typeof vars.recipientName === 'string' ? vars.recipientName.trim() : '',
      sanitizeTemplateValue(vars.trackedUrl),
    ],
  },
  crestline_nudge_01_gentle: {
    workflow: 'crestline_nudge_01_gentle',
    channel: 'whatsapp',
    messageKind: 'template',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
    messageKind: 'template',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    requiresActiveServiceWindow: false,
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
  conversion_reply: {
    workflow: 'conversion_reply',
    channel: 'whatsapp',
    messageKind: 'session_reply',
    category: 'session',
    recipientRole: 'inbound_contact',
    requiresExplicitConsent: false,
    requiresActiveServiceWindow: true,
    wanotifierWebhookUrlEnvVar: '',
    wanotifierVarKeysEnvVar: '',
    wanotifierParamCountEnvVar: '',
    defaultRecipientName: 'there',
    toNamedVariables: (vars) => ({
      messageBody: typeof vars.messageBody === 'string' ? vars.messageBody.trim() : '',
    }),
    toOrderedValues: (vars) => [
      typeof vars.messageBody === 'string' ? vars.messageBody.trim() : '',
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
  const isTemplate = config.messageKind === 'template';
  const parsedCount =
    isTemplate && config.wanotifierParamCountEnvVar
      ? parseConfiguredParamCount(env[config.wanotifierParamCountEnvVar])
      : { count: null, invalid: false };
  return {
    workflow,
    channel: 'whatsapp',
    messageKind: config.messageKind,
    category: config.category,
    recipientRole: config.recipientRole,
    requiresExplicitConsent: config.requiresExplicitConsent,
    requiresActiveServiceWindow: config.requiresActiveServiceWindow,
    wanotifierWebhookUrlEnvVar: config.wanotifierWebhookUrlEnvVar,
    wanotifierWebhookUrl:
      isTemplate && config.wanotifierWebhookUrlEnvVar
        ? (env[config.wanotifierWebhookUrlEnvVar] || '').trim()
        : '',
    wanotifierVarKeysEnvVar: config.wanotifierVarKeysEnvVar,
    wanotifierDefaultVarKeys:
      isTemplate && config.wanotifierVarKeysEnvVar
        ? parseVarKeys(env[config.wanotifierVarKeysEnvVar])
        : null,
    wanotifierParamCountEnvVar: config.wanotifierParamCountEnvVar,
    wanotifierConfiguredParamCount: parsedCount.count,
    wanotifierParamCountInvalid: parsedCount.invalid,
    defaultRecipientName: config.defaultRecipientName,
    positionalParams: config.toOrderedValues(variables),
    namedVariables: config.toNamedVariables(variables),
  };
}
