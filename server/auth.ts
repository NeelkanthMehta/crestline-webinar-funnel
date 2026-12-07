import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { query } from './db.ts';

// Ephemeral in-memory fallback signing key if SESSION_SECRET is not set
const TOKEN_SIGNING_KEY = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function getEnvPasscode(): string {
  return (process.env.ADMIN_PASSCODE || '').trim();
}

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

export function issueAdminToken(): string {
  const payload = JSON.stringify({
    role: 'admin',
    exp: Date.now() + TOKEN_TTL_MS,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', TOKEN_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyAdminToken(token: string | undefined): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return false;

  const expectedSig = crypto
    .createHmac('sha256', TOKEN_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');

  if (!safeEqualStrings(signature, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    return parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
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

export async function verifyAdminPassword(password: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0) return false;

  // Environment variable passcode always overrides claimed fallback hash
  const envPasscode = getEnvPasscode();
  if (envPasscode.length > 0) {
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
}> {
  if (getEnvPasscode().length > 0) {
    return { ok: false, error: 'Admin passcode is managed via server environment.' };
  }

  if (typeof password !== 'string' || password.trim().length < 6) {
    return { ok: false, error: 'Passcode must be at least 6 characters.' };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPassword(password.trim(), salt);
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
    return { ok: false, error: 'Admin passcode has already been configured.' };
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
