import crypto from 'node:crypto';
import type { Request } from 'express';
import { isStrongSecretValue, MIN_SESSION_SECRET_LENGTH } from './auth.ts';

/**
 * Server-signed capability tokens binding an authorised funnel session to the
 * specific `leads.id` created/returned by `POST /api/lead`.
 *
 * Security invariants:
 * - Client-supplied `lead_id` alone is NEVER accepted as proof of ownership.
 * - Tokens are domain-separated from admin tokens (`cal-id-lead-auth-v1`) and
 *   cannot authenticate `/api/admin/*` endpoints.
 * - Payloads contain NO PII (no phone, email, name, sponsor ID, or raw session_id;
 *   only the SHA-256 digest of `session_id`).
 * - Held strictly in frontend React memory (never localStorage, sessionStorage,
 *   URL query parameters, or logs).
 */

export const LEAD_BOOKING_AUTH_TOKEN_PREFIX = 'cwl1';
export const LEAD_BOOKING_AUTH_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DOMAIN_LABEL = 'cal-id-lead-auth-v1';

let devFallbackLeadAuthKey: string | null = null;

function isProductionEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === 'production';
}

function deriveLeadAuthSigningKey(
  env: Record<string, string | undefined> = process.env
): Buffer {
  const configured = (env.SESSION_SECRET || '').trim();
  if (configured) {
    if (isProductionEnv(env) && !isStrongSecretValue(configured, MIN_SESSION_SECRET_LENGTH)) {
      throw new Error('SESSION_SECRET is invalid or too weak in production.');
    }
    return crypto.createHmac('sha256', configured).update(DOMAIN_LABEL).digest();
  }
  if (isProductionEnv(env)) {
    throw new Error(
      'SESSION_SECRET is required in production to sign lead booking capability tokens.'
    );
  }
  if (!devFallbackLeadAuthKey) {
    devFallbackLeadAuthKey = crypto.randomBytes(32).toString('hex');
  }
  return crypto.createHmac('sha256', devFallbackLeadAuthKey).update(DOMAIN_LABEL).digest();
}

export function hashSessionIdForToken(sessionId: string): string {
  return crypto.createHash('sha256').update(sessionId.trim(), 'utf8').digest('hex');
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export interface LeadBookingAuthClaims {
  v: 1;
  lid: number;
  sidHash: string;
  iat: number;
  exp: number;
  jti: string;
}

export function issueLeadBookingAuthToken(
  input: { leadId: number; sessionId: string },
  options: {
    env?: Record<string, string | undefined>;
    nowMs?: number;
    ttlMs?: number;
  } = {}
): string {
  if (!Number.isInteger(input.leadId) || input.leadId <= 0) {
    throw new Error('Invalid leadId for lead booking capability token.');
  }
  const cleanSessionId = input.sessionId.trim();
  if (!cleanSessionId) {
    throw new Error('sessionId is required for lead booking capability token.');
  }
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? LEAD_BOOKING_AUTH_TTL_MS;
  const key = deriveLeadAuthSigningKey(options.env ?? process.env);

  const claims: LeadBookingAuthClaims = {
    v: 1,
    lid: input.leadId,
    sidHash: hashSessionIdForToken(cleanSessionId),
    iat: nowMs,
    exp: nowMs + ttlMs,
    jti: crypto.randomBytes(12).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', key)
    .update(`${LEAD_BOOKING_AUTH_TOKEN_PREFIX}.${encoded}`)
    .digest('base64url');

  return `${LEAD_BOOKING_AUTH_TOKEN_PREFIX}.${encoded}.${sig}`;
}

export function verifyLeadBookingAuthToken(
  token: unknown,
  options: {
    expectedSessionId?: string | null;
    env?: Record<string, string | undefined>;
    nowMs?: number;
  } = {}
): { ok: true; claims: LeadBookingAuthClaims } | { ok: false; code: string } {
  if (typeof token !== 'string' || !token.trim()) {
    return { ok: false, code: 'MISSING_LEAD_AUTH_TOKEN' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== LEAD_BOOKING_AUTH_TOKEN_PREFIX) {
    return { ok: false, code: 'MALFORMED_LEAD_AUTH_TOKEN' };
  }
  const [, encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return { ok: false, code: 'MALFORMED_LEAD_AUTH_TOKEN' };
  }

  let key: Buffer;
  try {
    key = deriveLeadAuthSigningKey(options.env ?? process.env);
  } catch {
    return { ok: false, code: 'AUTH_CONFIG_UNAVAILABLE' };
  }

  const expectedSig = crypto
    .createHmac('sha256', key)
    .update(`${LEAD_BOOKING_AUTH_TOKEN_PREFIX}.${encoded}`)
    .digest('base64url');

  if (!timingSafeEqualString(providedSig, expectedSig)) {
    return { ok: false, code: 'INVALID_LEAD_AUTH_TOKEN' };
  }

  let parsed: Partial<LeadBookingAuthClaims>;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<LeadBookingAuthClaims>;
  } catch {
    return { ok: false, code: 'MALFORMED_LEAD_AUTH_TOKEN' };
  }

  const nowMs = options.nowMs ?? Date.now();
  if (
    parsed.v !== 1 ||
    typeof parsed.lid !== 'number' ||
    !Number.isInteger(parsed.lid) ||
    parsed.lid <= 0 ||
    typeof parsed.sidHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(parsed.sidHash) ||
    typeof parsed.iat !== 'number' ||
    typeof parsed.exp !== 'number' ||
    typeof parsed.jti !== 'string' ||
    parsed.jti.length < 16
  ) {
    return { ok: false, code: 'MALFORMED_LEAD_AUTH_TOKEN' };
  }

  if (parsed.exp <= nowMs) {
    return { ok: false, code: 'EXPIRED_LEAD_AUTH_TOKEN' };
  }

  if (options.expectedSessionId !== undefined && options.expectedSessionId !== null) {
    const cleanSession = options.expectedSessionId.trim();
    if (!cleanSession) {
      return { ok: false, code: 'MISSING_SESSION_ID' };
    }
    const expectedHash = hashSessionIdForToken(cleanSession);
    if (!timingSafeEqualString(parsed.sidHash, expectedHash)) {
      return { ok: false, code: 'SESSION_MISMATCH' };
    }
  }

  return {
    ok: true,
    claims: {
      v: 1,
      lid: parsed.lid,
      sidHash: parsed.sidHash,
      iat: parsed.iat,
      exp: parsed.exp,
      jti: parsed.jti,
    },
  };
}

/**
 * Extracts lead booking capability token strictly from the Authorization Bearer
 * header — never from URL query parameters or JSON request bodies (prevents
 * referrer, proxy, and request-body logging leakage).
 */
export function extractLeadBookingAuthToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return null;
}
