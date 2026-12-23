import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { query } from './db.ts';

export const MIN_SESSION_SECRET_LENGTH = 32;
export const MIN_ADMIN_PASSCODE_LENGTH = 12;
// Proportionate single-administrator dashboard session lifetime (4 hours).
export const ADMIN_TOKEN_TTL_MS = 4 * 60 * 60 * 1000;

export const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const ADMIN_LOGIN_MAX_FAILED_PER_IP = 5;
export const ADMIN_LOGIN_MAX_FAILED_GLOBAL = 15;
export const ADMIN_SETUP_WINDOW_MS = 15 * 60 * 1000;
export const ADMIN_SETUP_MAX_ATTEMPTS_PER_IP = 5;
export const ADMIN_SETUP_MAX_ATTEMPTS_GLOBAL = 10;
const MAX_TRACKED_IP_KEYS = 1_000;

const WEAK_SECRET_PATTERNS = [
  /^change[-_]?me$/i,
  /^secret$/i,
  /^password$/i,
  /^admin$/i,
  /^test/i,
  /^dev[-_]?secret$/i,
  /^placeholder/i,
  /^replace[-_]?me/i,
  /^(.)\1+$/, // single repeated character
];

let devFallbackSigningKey: string | null = null;
const revokedTokenJtis = new Map<string, number>();

function isProductionEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === 'production';
}

function getEnvPasscode(env: Record<string, string | undefined> = process.env): string {
  return (env.ADMIN_PASSCODE || '').trim();
}

export function isStrongSecretValue(raw: string, minLength: number): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < minLength) return false;
  for (const pattern of WEAK_SECRET_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }
  const uniqueChars = new Set(trimmed).size;
  return uniqueChars >= 4;
}

/**
 * Validates required single-administrator auth secrets at server startup.
 * Fails closed in production if SESSION_SECRET is missing/weak or if
 * ADMIN_PASSCODE is configured with fewer than 12 characters / weak value.
 */
export function validateAdminAuthStartupConfig(
  env: Record<string, string | undefined> = process.env
): { ok: true } {
  const isProd = isProductionEnv(env);
  const sessionSecret = (env.SESSION_SECRET || '').trim();
  const envPasscode = getEnvPasscode(env);

  if (isProd) {
    if (!sessionSecret) {
      throw new Error(
        'SESSION_SECRET is required in production (minimum 32 characters). Refusing to start with an ephemeral fallback signing key.'
      );
    }
    if (!isStrongSecretValue(sessionSecret, MIN_SESSION_SECRET_LENGTH)) {
      throw new Error(
        `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} non-trivial characters in production.`
      );
    }
    if (envPasscode && !isStrongSecretValue(envPasscode, MIN_ADMIN_PASSCODE_LENGTH)) {
      throw new Error(
        `ADMIN_PASSCODE must be at least ${MIN_ADMIN_PASSCODE_LENGTH} non-trivial characters in production.`
      );
    }
  } else if (sessionSecret && sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    console.warn(
      `[AdminAuth] Warning: SESSION_SECRET is shorter than ${MIN_SESSION_SECRET_LENGTH} characters (acceptable only outside production).`
    );
  }

  return { ok: true };
}

function getTokenSigningKey(env: Record<string, string | undefined> = process.env): string {
  const configured = (env.SESSION_SECRET || '').trim();
  if (configured) {
    if (isProductionEnv(env) && !isStrongSecretValue(configured, MIN_SESSION_SECRET_LENGTH)) {
      throw new Error('SESSION_SECRET is invalid or too weak in production.');
    }
    return configured;
  }
  if (isProductionEnv(env)) {
    throw new Error(
      'SESSION_SECRET is missing in production; refusing to fall back to an ephemeral signing key.'
    );
  }
  if (!devFallbackSigningKey) {
    devFallbackSigningKey = crypto.randomBytes(32).toString('hex');
  }
  return devFallbackSigningKey;
}

function pruneRevokedTokens(nowMs: number): void {
  for (const [jti, expMs] of revokedTokenJtis.entries()) {
    if (expMs <= nowMs) {
      revokedTokenJtis.delete(jti);
    }
  }
}

export function clearRevokedAdminTokensForTest(): void {
  revokedTokenJtis.clear();
}

/**
 * Resolves the trusted client IP key for rate limiting.
 * Relies strictly on Express's trusted `req.ip` (configured with bounded
 * `trust proxy` hop count, never blindly reading raw X-Forwarded-For headers).
 */
export function resolveTrustedClientIp(req: Request): string {
  const ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim().toLowerCase();
  return ip.slice(0, 80) || 'unknown';
}

export interface RateLimitReservation {
  allowed: boolean;
  retryAfterSeconds: number;
  scope: 'ok' | 'ip' | 'global';
  /** Call on successful authentication to release the pre-reserved failure slot. */
  releaseOnSuccess: () => void;
}

interface BucketState {
  timestamps: number[];
}

/**
 * Bounded, concurrency-safe in-memory rate limiter for single-administrator
 * auth endpoints (login & setup).
 *
 * Pre-reserves an attempt slot synchronously BEFORE any async DB/hash work so
 * concurrent bursts cannot bypass limits. Applies both per-IP and global
 * buckets to prevent bypass via spoofed headers or distributed IP rotation.
 *
 * Operational limitation (no schema change): state is held in process memory
 * and resets on restart/redeploy; it is single-instance only.
 */
export function createAdminAuthRateLimiter(options: {
  windowMs: number;
  maxPerIp: number;
  maxGlobal: number;
  maxTrackedIps?: number;
  now?: () => number;
}) {
  const windowMs = options.windowMs;
  const maxPerIp = options.maxPerIp;
  const maxGlobal = options.maxGlobal;
  const maxTrackedIps = options.maxTrackedIps ?? MAX_TRACKED_IP_KEYS;
  const nowFn = options.now ?? (() => Date.now());

  const perIp = new Map<string, BucketState>();
  const globalBucket: BucketState = { timestamps: [] };

  function pruneBucket(bucket: BucketState, cutoff: number): void {
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }
  }

  function evictOldestIpIfNeeded(cutoff: number): void {
    if (perIp.size < maxTrackedIps) return;
    for (const [key, bucket] of perIp.entries()) {
      pruneBucket(bucket, cutoff);
      if (bucket.timestamps.length === 0) {
        perIp.delete(key);
      }
    }
    if (perIp.size >= maxTrackedIps) {
      const oldestKey = perIp.keys().next().value;
      if (oldestKey !== undefined) {
        perIp.delete(oldestKey);
      }
    }
  }

  function computeRetryAfterSeconds(bucket: BucketState, nowMs: number): number {
    const oldest = bucket.timestamps[0];
    if (!oldest) return Math.ceil(windowMs / 1000);
    return Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
  }

  return {
    reserve(clientIp: string): RateLimitReservation {
      const nowMs = nowFn();
      const cutoff = nowMs - windowMs;
      const key = clientIp || 'unknown';

      pruneBucket(globalBucket, cutoff);
      if (globalBucket.timestamps.length >= maxGlobal) {
        return {
          allowed: false,
          retryAfterSeconds: computeRetryAfterSeconds(globalBucket, nowMs),
          scope: 'global',
          releaseOnSuccess: () => {},
        };
      }

      let ipBucket = perIp.get(key);
      if (ipBucket) {
        pruneBucket(ipBucket, cutoff);
        // Refresh insertion order for rough LRU eviction
        perIp.delete(key);
        perIp.set(key, ipBucket);
      } else {
        evictOldestIpIfNeeded(cutoff);
        ipBucket = { timestamps: [] };
        perIp.set(key, ipBucket);
      }

      if (ipBucket.timestamps.length >= maxPerIp) {
        return {
          allowed: false,
          retryAfterSeconds: computeRetryAfterSeconds(ipBucket, nowMs),
          scope: 'ip',
          releaseOnSuccess: () => {},
        };
      }

      // Synchronous reservation prevents concurrent burst bypass.
      const marker = nowMs;
      ipBucket.timestamps.push(marker);
      globalBucket.timestamps.push(marker);

      let released = false;
      return {
        allowed: true,
        retryAfterSeconds: 0,
        scope: 'ok',
        releaseOnSuccess: () => {
          if (released) return;
          released = true;
          const ipIdx = ipBucket!.timestamps.indexOf(marker);
          if (ipIdx >= 0) ipBucket!.timestamps.splice(ipIdx, 1);
          const glIdx = globalBucket.timestamps.indexOf(marker);
          if (glIdx >= 0) globalBucket.timestamps.splice(glIdx, 1);
        },
      };
    },
    reset(): void {
      perIp.clear();
      globalBucket.timestamps = [];
    },
  };
}

export const adminLoginRateLimiter = createAdminAuthRateLimiter({
  windowMs: ADMIN_LOGIN_WINDOW_MS,
  maxPerIp: ADMIN_LOGIN_MAX_FAILED_PER_IP,
  maxGlobal: ADMIN_LOGIN_MAX_FAILED_GLOBAL,
});

export const adminSetupRateLimiter = createAdminAuthRateLimiter({
  windowMs: ADMIN_SETUP_WINDOW_MS,
  maxPerIp: ADMIN_SETUP_MAX_ATTEMPTS_PER_IP,
  maxGlobal: ADMIN_SETUP_MAX_ATTEMPTS_GLOBAL,
});

async function getClaimedAdminRow(): Promise<{ password_hash: string; salt: string } | undefined> {
  const res = await query<{ password_hash: string; salt: string }>(
    'SELECT password_hash, salt FROM admin_auth WHERE id = 1'
  );
  return res.rows[0];
}

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

interface AdminTokenPayload {
  role: 'admin';
  exp: number;
  jti: string;
  nonce?: string;
}

function parseVerifiedAdminToken(
  token: string | undefined,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now()
): AdminTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;

  let signingKey: string;
  try {
    signingKey = getTokenSigningKey(env);
  } catch {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', signingKey)
    .update(encoded)
    .digest('base64url');

  if (!safeEqualStrings(signature, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as Partial<AdminTokenPayload>;
    if (
      parsed.role !== 'admin' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowMs ||
      typeof parsed.jti !== 'string' ||
      parsed.jti.length < 16
    ) {
      return null;
    }
    pruneRevokedTokens(nowMs);
    if (revokedTokenJtis.has(parsed.jti)) {
      return null;
    }
    return {
      role: 'admin',
      exp: parsed.exp,
      jti: parsed.jti,
      nonce: typeof parsed.nonce === 'string' ? parsed.nonce : undefined,
    };
  } catch {
    return null;
  }
}

export function issueAdminToken(
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now()
): string {
  const signingKey = getTokenSigningKey(env);
  const payload: AdminTokenPayload = {
    role: 'admin',
    exp: nowMs + ADMIN_TOKEN_TTL_MS,
    jti: crypto.randomBytes(16).toString('hex'),
    nonce: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyAdminToken(
  token: string | undefined,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now()
): boolean {
  return parseVerifiedAdminToken(token, env, nowMs) !== null;
}

/**
 * Revokes a valid Bearer token's unique `jti` in process memory until expiry.
 * Note: without a database schema change, revocation is per-instance and resets on restart.
 */
export function revokeAdminToken(
  token: string | undefined,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now()
): boolean {
  const parsed = parseVerifiedAdminToken(token, env, nowMs);
  if (!parsed) return false;
  pruneRevokedTokens(nowMs);
  revokedTokenJtis.set(parsed.jti, parsed.exp);
  return true;
}

export function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return undefined;
  return authHeader.slice(7).trim();
}

export async function getAdminAuthStatus(req: Request): Promise<{
  configuredViaEnv: boolean;
  setupRequired: boolean;
  authenticated: boolean;
}> {
  const envPasscode = getEnvPasscode();
  const configuredViaEnv = envPasscode.length > 0;
  const claimedRow = configuredViaEnv ? undefined : await getClaimedAdminRow();
  const setupRequired = !configuredViaEnv && !claimedRow;
  const authenticated = verifyAdminToken(extractBearerToken(req));
  return { configuredViaEnv, setupRequired, authenticated };
}

export async function verifyAdminPassword(
  password: string,
  env: Record<string, string | undefined> = process.env
): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0) return false;

  // Environment variable passcode always overrides claimed fallback hash
  const envPasscode = getEnvPasscode(env);
  if (envPasscode.length > 0) {
    if (isProductionEnv(env) && !isStrongSecretValue(envPasscode, MIN_ADMIN_PASSCODE_LENGTH)) {
      return false;
    }
    return safeEqualStrings(password, envPasscode);
  }

  const claimed = await getClaimedAdminRow();
  if (!claimed) return false;

  const candidateHash = hashPassword(password, claimed.salt);
  return safeEqualStrings(candidateHash, claimed.password_hash);
}

export async function setupInitialAdminPassword(password: string): Promise<{
  ok: boolean;
  error?: string;
  token?: string;
  statusCode?: number;
}> {
  if (getEnvPasscode().length > 0) {
    return {
      ok: false,
      statusCode: 409,
      error: 'Admin passcode is managed via server environment.',
    };
  }

  const existing = await getClaimedAdminRow();
  if (existing) {
    return {
      ok: false,
      statusCode: 409,
      error: 'Admin passcode has already been configured.',
    };
  }

  const trimmed = typeof password === 'string' ? password.trim() : '';
  if (!isStrongSecretValue(trimmed, MIN_ADMIN_PASSCODE_LENGTH)) {
    return {
      ok: false,
      statusCode: 400,
      error: `Passcode must be at least ${MIN_ADMIN_PASSCODE_LENGTH} non-trivial characters.`,
    };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(trimmed, salt);
  const now = new Date().toISOString();

  // Atomic one-time insert guarded by id = 1 primary key
  const result = await query<{ id: number }>(
    `INSERT INTO admin_auth (id, password_hash, salt, updated_at)
     VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [passwordHash, salt, now]
  );

  if ((result.rowCount ?? 0) === 0) {
    return {
      ok: false,
      statusCode: 409,
      error: 'Admin passcode has already been configured.',
    };
  }

  return { ok: true, token: issueAdminToken() };
}

export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!verifyAdminToken(token)) {
    res.status(401).json({ error: 'Unauthorized. Valid admin Bearer token required.' });
    return;
  }
  next();
}
