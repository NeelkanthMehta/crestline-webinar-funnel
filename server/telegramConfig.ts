/**
 * Telegram Bot configuration parser and validator for Downline Leader (DL) messaging.
 *
 * Security invariants:
 * - Never hardcode tokens or secrets.
 * - Never echo TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET in errors, logs, or API responses.
 * - Missing Telegram configuration MUST NEVER block or break Lead WANotifier WhatsApp messaging.
 * - Outbound DL Telegram delivery stays disabled by default during Phase 3 Stage 1.
 */

export const DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES = 1440; // 24 hours
export const MIN_TELEGRAM_VERIFICATION_TTL_MINUTES = 5;
export const MAX_TELEGRAM_VERIFICATION_TTL_MINUTES = 10_080; // 7 days
export const PROPRIETOR_DOWNLINE_ID_ENV_VAR = 'PROPRIETOR_DOWNLINE_ID' as const;

export function parseProprietorDownlineId(
  env: Record<string, string | undefined> = process.env
): {
  downlineId: number | null;
  configured: boolean;
  error: string | null;
} {
  const raw = (env[PROPRIETOR_DOWNLINE_ID_ENV_VAR] || '').trim();
  if (!raw) {
    return { downlineId: null, configured: false, error: null };
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    return {
      downlineId: null,
      configured: true,
      error: `${PROPRIETOR_DOWNLINE_ID_ENV_VAR} must be a positive integer matching an active downlines.id record.`,
    };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return {
      downlineId: null,
      configured: true,
      error: `${PROPRIETOR_DOWNLINE_ID_ENV_VAR} must be a positive integer matching an active downlines.id record.`,
    };
  }
  return { downlineId: parsed, configured: true, error: null };
}

const BOT_TOKEN_PATTERN = /^\d{5,16}:[A-Za-z0-9_-]{30,80}$/;
const BOT_TOKEN_REDACT_PATTERN = /\b\d{5,16}:[A-Za-z0-9_-]{20,80}\b/g;
const WEBHOOK_SECRET_ALLOWED_PATTERN = /^[A-Za-z0-9_-]+$/;
const BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

function looksLikePlaceholder(raw: string): boolean {
  return /(?:your[_-]|paste|placeholder|example\.com|<|>|replace[_-]?me|changeme|todo)/i.test(raw);
}

export function normalizeTelegramBotUsername(raw: string | undefined): string {
  return (raw || '').trim().replace(/^@+/, '');
}

export function parseTelegramVerificationTtlMinutes(raw: string | undefined): {
  value: number;
  error: string | null;
} {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { value: DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES, error: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      value: DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES,
      error: 'TELEGRAM_VERIFICATION_TTL_MINUTES must be a positive integer.',
    };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isFinite(parsed) ||
    parsed < MIN_TELEGRAM_VERIFICATION_TTL_MINUTES ||
    parsed > MAX_TELEGRAM_VERIFICATION_TTL_MINUTES
  ) {
    return {
      value: DEFAULT_TELEGRAM_VERIFICATION_TTL_MINUTES,
      error: `TELEGRAM_VERIFICATION_TTL_MINUTES must be between ${MIN_TELEGRAM_VERIFICATION_TTL_MINUTES} and ${MAX_TELEGRAM_VERIFICATION_TTL_MINUTES}.`,
    };
  }
  return { value: parsed, error: null };
}

export interface TelegramConfigValidationResult {
  configured: boolean;
  valid: boolean;
  missingKeys: string[];
  errors: string[];
  warnings: string[];
  botTokenConfigured: boolean;
  webhookSecretConfigured: boolean;
  botUsername: string | null;
  verificationTtlMinutes: number;
  notificationsEnabled: boolean;
}

/**
 * Validates Telegram bot environment variables without ever leaking secret values.
 * Does not throw; safe to invoke on server startup regardless of whether Telegram is enabled.
 */
export function validateTelegramConfig(
  env: Record<string, string | undefined> = process.env
): TelegramConfigValidationResult {
  const missingKeys: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const botToken = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const webhookSecret = (env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const botUsername = normalizeTelegramBotUsername(env.TELEGRAM_BOT_USERNAME);
  const ttl = parseTelegramVerificationTtlMinutes(env.TELEGRAM_VERIFICATION_TTL_MINUTES);
  const notificationsEnabled =
    (env.TELEGRAM_DL_NOTIFICATIONS_ENABLED || '').trim().toLowerCase() === 'true';

  if (!botToken) {
    missingKeys.push('TELEGRAM_BOT_TOKEN');
  } else if (looksLikePlaceholder(botToken) || !BOT_TOKEN_PATTERN.test(botToken)) {
    errors.push('TELEGRAM_BOT_TOKEN is not a valid BotFather token format.');
  }

  if (!webhookSecret) {
    missingKeys.push('TELEGRAM_WEBHOOK_SECRET');
  } else if (looksLikePlaceholder(webhookSecret) || webhookSecret.length < 16) {
    errors.push('TELEGRAM_WEBHOOK_SECRET must be a random secret of at least 16 characters.');
  } else if (webhookSecret.length > 256 || !WEBHOOK_SECRET_ALLOWED_PATTERN.test(webhookSecret)) {
    errors.push(
      'TELEGRAM_WEBHOOK_SECRET must be 16-256 characters containing only A-Z, a-z, 0-9, underscore, or hyphen.'
    );
  }

  if (!botUsername) {
    missingKeys.push('TELEGRAM_BOT_USERNAME');
  } else if (looksLikePlaceholder(botUsername) || !BOT_USERNAME_PATTERN.test(botUsername)) {
    errors.push(
      'TELEGRAM_BOT_USERNAME must be 5-32 characters (letters, digits, underscore; starting with a letter).'
    );
  } else if (!/bot$/i.test(botUsername)) {
    warnings.push(
      'TELEGRAM_BOT_USERNAME does not end with "bot"; verify this matches the BotFather handle.'
    );
  }

  if (ttl.error) {
    errors.push(ttl.error);
  }

  const proprietor = parseProprietorDownlineId(env);
  if (proprietor.error) {
    warnings.push(proprietor.error);
  }

  const configured = missingKeys.length === 0;
  const valid = configured && errors.length === 0;

  if (!configured) {
    warnings.push(
      `Telegram DL bot is not fully configured (missing: ${missingKeys.join(', ')}). Lead WANotifier WhatsApp messaging is unaffected and DL Telegram notifications remain safely blocked.`
    );
  } else if (notificationsEnabled) {
    warnings.push(
      'TELEGRAM_DL_NOTIFICATIONS_ENABLED is set to "true", but outbound Telegram delivery is not activated in Stage 1.'
    );
  }

  return {
    configured,
    valid,
    missingKeys,
    errors,
    warnings,
    botTokenConfigured: Boolean(botToken),
    webhookSecretConfigured: Boolean(webhookSecret),
    botUsername: botUsername && BOT_USERNAME_PATTERN.test(botUsername) ? botUsername : null,
    verificationTtlMinutes: ttl.value,
    notificationsEnabled,
  };
}

export function isTelegramConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return validateTelegramConfig(env).valid;
}

/**
 * Safe, non-secret status summary suitable for admin API responses and startup logs.
 * Explicitly excludes raw TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET.
 */
export function getTelegramConfigSummary(
  env: Record<string, string | undefined> = process.env
): TelegramConfigValidationResult {
  return validateTelegramConfig(env);
}

/**
 * Reads runtime Telegram configuration for internal server modules only.
 * Never serialize the returned object directly into API responses or logs.
 */
export function getTelegramServerSecrets(
  env: Record<string, string | undefined> = process.env
): {
  botToken: string | null;
  webhookSecret: string | null;
  botUsername: string | null;
  verificationTtlMinutes: number;
  notificationsEnabled: boolean;
} {
  const status = validateTelegramConfig(env);
  const rawToken = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const rawSecret = (env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  return {
    botToken: status.valid && rawToken ? rawToken : null,
    webhookSecret: status.valid && rawSecret ? rawSecret : null,
    botUsername: status.botUsername,
    verificationTtlMinutes: status.verificationTtlMinutes,
    notificationsEnabled: status.notificationsEnabled,
  };
}

/**
 * Redacts BotFather token patterns and configured Telegram secrets from log/audit strings.
 */
export function redactTelegramSecrets(
  rawText: string,
  env: Record<string, string | undefined> = process.env,
  extraSecrets: readonly string[] = []
): string {
  if (!rawText) return '';
  let sanitized = rawText.replace(BOT_TOKEN_REDACT_PATTERN, '[REDACTED_TELEGRAM_TOKEN]');
  const candidates = [
    env.TELEGRAM_BOT_TOKEN,
    env.TELEGRAM_WEBHOOK_SECRET,
    ...extraSecrets,
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed.length >= 6) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]');
    }
  }
  return sanitized;
}

/**
 * Builds a Telegram deep link (https://t.me/<bot>?start=<token>) for out-of-band DL onboarding.
 * Returns null if bot username is unset/invalid or token is unsafe for Telegram start payload.
 */
export function buildTelegramDeepLink(
  token: string,
  botUsername?: string | null
): string | null {
  const cleanUser = normalizeTelegramBotUsername(botUsername ?? process.env.TELEGRAM_BOT_USERNAME);
  const cleanToken = (token || '').trim();
  if (!cleanUser || !BOT_USERNAME_PATTERN.test(cleanUser)) return null;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanToken)) return null;
  return `https://t.me/${cleanUser}?start=${cleanToken}`;
}

/**
 * Safe startup diagnostic logger — never throws and never logs secret values.
 */
export function logTelegramConfigStatus(
  env: Record<string, string | undefined> = process.env,
  logger: Pick<typeof console, 'info' | 'warn'> = console
): TelegramConfigValidationResult {
  const status = validateTelegramConfig(env);
  if (status.valid) {
    logger.info(
      `[Telegram Config] Valid configuration detected for @${status.botUsername} (ttl=${status.verificationTtlMinutes}m, outboundDelivery=disabled_stage_1).`
    );
  } else if (!status.configured) {
    logger.warn(
      `[Telegram Config] Incomplete configuration (missing: ${status.missingKeys.join(', ')}). Lead WANotifier WhatsApp remains operational; DL Telegram notifications remain blocked.`
    );
  } else {
    logger.warn(
      `[Telegram Config] Invalid configuration: ${status.errors.map((e) => redactTelegramSecrets(e, env)).join(' | ')}`
    );
  }
  for (const warning of status.warnings) {
    if (!status.configured && warning.includes('not fully configured')) continue;
    logger.warn(`[Telegram Config] ${redactTelegramSecrets(warning, env)}`);
  }
  return status;
}
