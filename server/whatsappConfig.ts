/**
 * Authoritative configuration helper for the permanent global Lead WhatsApp
 * outbound kill switch.
 *
 * Security & fail-closed invariants:
 * - Only the exact configured value `"true"` enables outbound WhatsApp lead messaging.
 * - `false`, absent, empty, whitespace-padded, malformed, or unrecognised values
 *   ALL disable outbound WhatsApp lead messaging.
 * - Never auto-enables based on NODE_ENV, provider credentials, or APP_URL.
 * - Does NOT affect inbound webhook signature verification, STOP/opt-out recording,
 *   consent audit history, delivery reconciliation, or Telegram DL notifications.
 */

export const WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR =
  'WHATSAPP_LEAD_NOTIFICATIONS_ENABLED' as const;

export const WHATSAPP_NOTIFICATIONS_DISABLED_ERROR_CODE =
  'WHATSAPP_NOTIFICATIONS_DISABLED' as const;

export const WHATSAPP_NOTIFICATIONS_DISABLED_MESSAGE =
  'Outbound WhatsApp lead notifications are disabled (WHATSAPP_LEAD_NOTIFICATIONS_ENABLED is not explicitly set to "true").' as const;

export type WhatsAppKillSwitchValueState =
  | 'true'
  | 'false'
  | 'missing'
  | 'empty'
  | 'invalid';

export interface WhatsAppOutboundConfigStatus {
  leadNotificationsEnabled: boolean;
  configuredValueState: WhatsAppKillSwitchValueState;
  envVar: typeof WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR;
}

/**
 * Evaluates the authoritative global WhatsApp lead outbound kill switch without
 * exposing raw credential values or throwing on malformed input.
 */
export function getWhatsAppOutboundConfigStatus(
  env: Record<string, string | undefined> = process.env
): WhatsAppOutboundConfigStatus {
  const raw = env[WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR];
  if (raw === undefined) {
    return {
      leadNotificationsEnabled: false,
      configuredValueState: 'missing',
      envVar: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR,
    };
  }
  if (raw === '' || raw.trim() === '') {
    return {
      leadNotificationsEnabled: false,
      configuredValueState: 'empty',
      envVar: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR,
    };
  }
  if (raw === 'true') {
    return {
      leadNotificationsEnabled: true,
      configuredValueState: 'true',
      envVar: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR,
    };
  }
  if (raw === 'false') {
    return {
      leadNotificationsEnabled: false,
      configuredValueState: 'false',
      envVar: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR,
    };
  }
  return {
    leadNotificationsEnabled: false,
    configuredValueState: 'invalid',
    envVar: WHATSAPP_LEAD_NOTIFICATIONS_ENABLED_ENV_VAR,
  };
}

/**
 * Authoritative runtime check: returns `true` ONLY when
 * `WHATSAPP_LEAD_NOTIFICATIONS_ENABLED === "true"` (exact match).
 */
export function isWhatsAppLeadNotificationsEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return getWhatsAppOutboundConfigStatus(env).leadNotificationsEnabled;
}

/**
 * Safe, non-secret startup diagnostic logger. Never throws and never echoes
 * raw environment values or credentials.
 */
export function logWhatsAppOutboundConfigStatus(
  env: Record<string, string | undefined> = process.env,
  logger: Pick<typeof console, 'info' | 'warn'> = console
): WhatsAppOutboundConfigStatus {
  const status = getWhatsAppOutboundConfigStatus(env);
  if (status.leadNotificationsEnabled) {
    logger.info(
      `[WhatsApp Config] Outbound lead notifications ENABLED (${status.envVar}=true).`
    );
  } else if (status.configuredValueState === 'invalid') {
    logger.warn(
      `[WhatsApp Config] Outbound lead notifications DISABLED (${status.envVar} has an unrecognised or malformed value; only exact "true" enables sending). Inbound consent/STOP processing remains active.`
    );
  } else {
    logger.info(
      `[WhatsApp Config] Outbound lead notifications DISABLED (${status.envVar} state=${status.configuredValueState}). Inbound consent/STOP processing and Telegram DL channel isolation remain active.`
    );
  }
  return status;
}
