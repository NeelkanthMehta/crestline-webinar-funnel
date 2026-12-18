export type WhatsAppWorkflowId =
  | 'funnel_link_reply'
  | 'downline_lead_alert'
  | 'crestline_nudge_01_gentle'
  | 'crestline_nudge_02_interest'
  | 'crestline_nudge_03_action'
  | 'crestline_booking_confirmation_lead'
  | 'crestline_booking_confirmation_dl'
  | 'crestline_reminder_booking'
  | 'crestline_reminder_event_day'
  | 'crestline_reminder_final_lead'
  | 'crestline_reminder_final_dl'
  | 'booking_confirmed'
  | 'video_dropoff_nudge'
  | 'session_reminder';

export type WhatsAppTemplateCategory = 'marketing' | 'utility';
export type WhatsAppRecipientRole = 'lead' | 'downline' | 'inbound_contact';

export const PHASE1_REQUIRED_WORKFLOWS: readonly WhatsAppWorkflowId[] = [
  'funnel_link_reply',
  'downline_lead_alert',
  'crestline_nudge_01_gentle',
  'crestline_nudge_02_interest',
  'crestline_nudge_03_action',
  'crestline_booking_confirmation_lead',
  'crestline_booking_confirmation_dl',
  'crestline_reminder_booking',
  'crestline_reminder_event_day',
  'crestline_reminder_final_lead',
  'crestline_reminder_final_dl',
] as const;

export const LEGACY_WHATSAPP_WORKFLOWS: readonly WhatsAppWorkflowId[] = [
  'booking_confirmed',
  'video_dropoff_nudge',
  'session_reminder',
] as const;

export const ALL_WHATSAPP_WORKFLOWS: readonly WhatsAppWorkflowId[] = [
  ...PHASE1_REQUIRED_WORKFLOWS,
  ...LEGACY_WHATSAPP_WORKFLOWS,
] as const;

export interface WhatsAppWorkflowVariablesMap {
  funnel_link_reply: {
    recipientName: string;
    trackedUrl: string;
  };
  downline_lead_alert: {
    leadName: string;
    age: number | string;
    location: string;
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
  crestline_booking_confirmation_dl: {
    participantName: string;
    participantMobile: string;
    participantEmail: string;
    eventName: string;
    eventDateTime: string;
    bookingRef: string;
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
  crestline_reminder_final_dl: {
    eventDate: string;
    eventTime: string;
    participantCount: number | string;
    joinUrl: string;
  };
  booking_confirmed: {
    recipientName: string;
    sessionTimeLabel: string;
    actionUrl: string;
  };
  video_dropoff_nudge: {
    leadName: string;
    resumeUrl: string;
  };
  session_reminder: {
    recipientName: string;
    sessionTimeLabel: string;
    joinUrl: string;
  };
}

export interface WorkflowTemplateConfig<W extends WhatsAppWorkflowId = WhatsAppWorkflowId> {
  workflow: W;
  category: WhatsAppTemplateCategory;
  recipientRole: WhatsAppRecipientRole;
  requiresExplicitConsent: boolean;
  aisensyCampaignEnvVar: string;
  wanotifierWebhookUrlEnvVar: string;
  wanotifierVarKeysEnvVar: string;
  wanotifierParamCountEnvVar: string;
  defaultRecipientName: string;
  toNamedVariables: (variables: WhatsAppWorkflowVariablesMap[W]) => Record<string, string>;
  toOrderedValues: (variables: WhatsAppWorkflowVariablesMap[W]) => string[];
}

export interface ResolvedWorkflowTemplate {
  workflow: WhatsAppWorkflowId;
  category: WhatsAppTemplateCategory;
  recipientRole: WhatsAppRecipientRole;
  requiresExplicitConsent: boolean;
  aisensyCampaignEnvVar: string;
  aisensyCampaignName: string;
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

const REQUIRED_WORKFLOW_FIELDS: Record<WhatsAppWorkflowId, readonly string[]> = {
  funnel_link_reply: ['recipientName', 'trackedUrl'],
  downline_lead_alert: ['leadName', 'age', 'location'],
  crestline_nudge_01_gentle: ['firstName', 'resumeUrl'],
  crestline_nudge_02_interest: ['firstName', 'resumeUrl'],
  crestline_nudge_03_action: ['firstName', 'resumeUrl'],
  crestline_booking_confirmation_lead: ['leadName', 'eventDate', 'eventTime', 'venueOrMode', 'joinUrl'],
  crestline_booking_confirmation_dl: [
    'participantName',
    'participantMobile',
    'participantEmail',
    'eventName',
    'eventDateTime',
    'bookingRef',
  ],
  crestline_reminder_booking: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_event_day: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_final_lead: ['leadName', 'eventDate', 'eventTime', 'joinUrl'],
  crestline_reminder_final_dl: ['eventDate', 'eventTime', 'participantCount', 'joinUrl'],
  booking_confirmed: ['recipientName', 'sessionTimeLabel', 'actionUrl'],
  video_dropoff_nudge: ['leadName', 'resumeUrl'],
  session_reminder: ['recipientName', 'sessionTimeLabel', 'joinUrl'],
};

export function getRequiredFieldCount(workflow: WhatsAppWorkflowId): number {
  return REQUIRED_WORKFLOW_FIELDS[workflow].length;
}

export function validateWorkflowVariables<W extends WhatsAppWorkflowId>(
  workflow: W,
  variables: WhatsAppWorkflowVariablesMap[W] | undefined | null
): { ok: true } | { ok: false; missingFields: string[] } {
  const required = REQUIRED_WORKFLOW_FIELDS[workflow];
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

export function isValidWhatsAppWorkflowId(value: unknown): value is WhatsAppWorkflowId {
  return (
    typeof value === 'string' &&
    (ALL_WHATSAPP_WORKFLOWS as readonly string[]).includes(value)
  );
}

const WORKFLOW_TEMPLATE_REGISTRY: {
  [K in WhatsAppWorkflowId]: WorkflowTemplateConfig<K>;
} = {
  funnel_link_reply: {
    workflow: 'funnel_link_reply',
    category: 'utility',
    recipientRole: 'inbound_contact',
    requiresExplicitConsent: false,
    aisensyCampaignEnvVar: 'AISENSY_FUNNEL_CAMPAIGN',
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
  downline_lead_alert: {
    workflow: 'downline_lead_alert',
    category: 'utility',
    recipientRole: 'downline',
    requiresExplicitConsent: false,
    aisensyCampaignEnvVar: 'AISENSY_ALERT_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_ALERT_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_ALERT_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_ALERT_PARAM_COUNT',
    defaultRecipientName: 'Partner',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      age: sanitizeTemplateValue(vars.age),
      location: sanitizeTemplateValue(vars.location),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.age),
      sanitizeTemplateValue(vars.location),
    ],
  },
  crestline_nudge_01_gentle: {
    workflow: 'crestline_nudge_01_gentle',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_NUDGE_01_CAMPAIGN',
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
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_NUDGE_02_CAMPAIGN',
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
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_NUDGE_03_CAMPAIGN',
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
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_BOOKING_LEAD_CAMPAIGN',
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
  crestline_booking_confirmation_dl: {
    workflow: 'crestline_booking_confirmation_dl',
    category: 'utility',
    recipientRole: 'downline',
    requiresExplicitConsent: false,
    aisensyCampaignEnvVar: 'AISENSY_BOOKING_DL_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_BOOKING_DL_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_BOOKING_DL_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_BOOKING_DL_PARAM_COUNT',
    defaultRecipientName: 'Partner',
    toNamedVariables: (vars) => ({
      participantName: sanitizeTemplateValue(vars.participantName),
      participantMobile: sanitizeTemplateValue(vars.participantMobile),
      participantEmail: sanitizeTemplateValue(vars.participantEmail),
      eventName: sanitizeTemplateValue(vars.eventName),
      eventDateTime: sanitizeTemplateValue(vars.eventDateTime),
      bookingRef: sanitizeTemplateValue(vars.bookingRef),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.participantName),
      sanitizeTemplateValue(vars.participantMobile),
      sanitizeTemplateValue(vars.participantEmail),
      sanitizeTemplateValue(vars.eventName),
      sanitizeTemplateValue(vars.eventDateTime),
      sanitizeTemplateValue(vars.bookingRef),
    ],
  },
  crestline_reminder_booking: {
    workflow: 'crestline_reminder_booking',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_REMINDER_BOOKING_CAMPAIGN',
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
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_REMINDER_EVENT_DAY_CAMPAIGN',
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
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_REMINDER_FINAL_LEAD_CAMPAIGN',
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
  crestline_reminder_final_dl: {
    workflow: 'crestline_reminder_final_dl',
    category: 'utility',
    recipientRole: 'downline',
    requiresExplicitConsent: false,
    aisensyCampaignEnvVar: 'AISENSY_REMINDER_FINAL_DL_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_REMINDER_FINAL_DL_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_REMINDER_FINAL_DL_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_REMINDER_FINAL_DL_PARAM_COUNT',
    defaultRecipientName: 'Partner',
    toNamedVariables: (vars) => ({
      eventDate: sanitizeTemplateValue(vars.eventDate),
      eventTime: sanitizeTemplateValue(vars.eventTime),
      participantCount: sanitizeTemplateValue(vars.participantCount),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.eventDate),
      sanitizeTemplateValue(vars.eventTime),
      sanitizeTemplateValue(vars.participantCount),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
  booking_confirmed: {
    workflow: 'booking_confirmed',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_BOOKING_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_BOOKING_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_BOOKING_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_BOOKING_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      recipientName: sanitizeTemplateValue(vars.recipientName),
      sessionTimeLabel: sanitizeTemplateValue(vars.sessionTimeLabel),
      actionUrl: sanitizeTemplateValue(vars.actionUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.recipientName),
      sanitizeTemplateValue(vars.sessionTimeLabel),
      sanitizeTemplateValue(vars.actionUrl),
    ],
  },
  video_dropoff_nudge: {
    workflow: 'video_dropoff_nudge',
    category: 'marketing',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_NUDGE_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
      resumeUrl: sanitizeTemplateValue(vars.resumeUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.leadName),
      sanitizeTemplateValue(vars.resumeUrl),
    ],
  },
  session_reminder: {
    workflow: 'session_reminder',
    category: 'utility',
    recipientRole: 'lead',
    requiresExplicitConsent: true,
    aisensyCampaignEnvVar: 'AISENSY_REMINDER_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_REMINDER_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_REMINDER_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_REMINDER_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      recipientName: sanitizeTemplateValue(vars.recipientName),
      sessionTimeLabel: sanitizeTemplateValue(vars.sessionTimeLabel),
      joinUrl: sanitizeTemplateValue(vars.joinUrl),
    }),
    toOrderedValues: (vars) => [
      sanitizeTemplateValue(vars.recipientName),
      sanitizeTemplateValue(vars.sessionTimeLabel),
      sanitizeTemplateValue(vars.joinUrl),
    ],
  },
};

export function getWorkflowTemplateConfig<W extends WhatsAppWorkflowId>(
  workflow: W
): WorkflowTemplateConfig<W> {
  return WORKFLOW_TEMPLATE_REGISTRY[workflow];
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

export function resolveWorkflowTemplate<W extends WhatsAppWorkflowId>(
  workflow: W,
  variables: WhatsAppWorkflowVariablesMap[W],
  env: Record<string, string | undefined> = process.env
): ResolvedWorkflowTemplate {
  const config = getWorkflowTemplateConfig(workflow);
  const parsedCount = parseConfiguredParamCount(env[config.wanotifierParamCountEnvVar]);
  return {
    workflow,
    category: config.category,
    recipientRole: config.recipientRole,
    requiresExplicitConsent: config.requiresExplicitConsent,
    aisensyCampaignEnvVar: config.aisensyCampaignEnvVar,
    aisensyCampaignName: (env[config.aisensyCampaignEnvVar] || '').trim(),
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
