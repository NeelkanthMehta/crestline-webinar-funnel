export type WhatsAppWorkflowId =
  | 'funnel_link_reply'
  | 'downline_lead_alert'
  | 'booking_confirmed'
  | 'video_dropoff_nudge'
  | 'session_reminder';

export const ALL_WHATSAPP_WORKFLOWS: readonly WhatsAppWorkflowId[] = [
  'funnel_link_reply',
  'downline_lead_alert',
  'booking_confirmed',
  'video_dropoff_nudge',
  'session_reminder',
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
  booking_confirmed: {
    recipientName: string;
    sessionTimeLabel: string;
    actionUrl: string;
  };
  video_dropoff_nudge: {
    leadName: string;
  };
  session_reminder: {
    recipientName: string;
    sessionTimeLabel: string;
    joinUrl: string;
  };
}

export interface WorkflowTemplateConfig<W extends WhatsAppWorkflowId = WhatsAppWorkflowId> {
  workflow: W;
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
  booking_confirmed: ['recipientName', 'sessionTimeLabel', 'actionUrl'],
  video_dropoff_nudge: ['leadName'],
  session_reminder: ['recipientName', 'sessionTimeLabel', 'joinUrl'],
};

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
  booking_confirmed: {
    workflow: 'booking_confirmed',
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
    aisensyCampaignEnvVar: 'AISENSY_NUDGE_CAMPAIGN',
    wanotifierWebhookUrlEnvVar: 'WANOTIFIER_NUDGE_WEBHOOK_URL',
    wanotifierVarKeysEnvVar: 'WANOTIFIER_NUDGE_VAR_KEYS',
    wanotifierParamCountEnvVar: 'WANOTIFIER_NUDGE_PARAM_COUNT',
    defaultRecipientName: 'Prospect',
    toNamedVariables: (vars) => ({
      leadName: sanitizeTemplateValue(vars.leadName),
    }),
    toOrderedValues: (vars) => [sanitizeTemplateValue(vars.leadName)],
  },
  session_reminder: {
    workflow: 'session_reminder',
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
