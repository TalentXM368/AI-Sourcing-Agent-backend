import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'crypto';

/**
 * Encryption for passport numbers, dates of birth and I-94 numbers.
 * AES-256-GCM with a key derived from TRUST_DATA_ENCRYPTION_SECRET (falls back to
 * API_KEY_ENCRYPTION_SECRET). Hashes are keyed HMACs, so a stolen hash can't be
 * matched against a list of passport numbers without the secret.
 */
export const SETUP_ERROR = 'WORKAUTH_SETUP: the server has no encryption secret. Add TRUST_DATA_ENCRYPTION_SECRET (or API_KEY_ENCRYPTION_SECRET) to the backend environment variables and redeploy.';

/** True when details can be stored (an encryption secret is set, or this is a dev machine). */
export function encryptionReady(): boolean {
  return !!(process.env.TRUST_DATA_ENCRYPTION_SECRET || process.env.API_KEY_ENCRYPTION_SECRET) || process.env.NODE_ENV !== 'production';
}

/** Throws a clear error before anything is written when the server can't encrypt. */
export function assertEncryptionReady(): void {
  if (!encryptionReady()) throw new Error(SETUP_ERROR);
}

function secret(): string {
  assertEncryptionReady();
  return process.env.TRUST_DATA_ENCRYPTION_SECRET || process.env.API_KEY_ENCRYPTION_SECRET || 'trust-dev-only-secret-change-me';
}

function key(purpose: 'enc' | 'hash'): Buffer {
  return createHash('sha256').update(`trust-${purpose}:${secret()}`).digest();
}

export function encryptJson(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key('enc'), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

export function decryptJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    const [v, iv, tag, body] = text.split(':');
    if (v !== 'v1') return fallback;
    const decipher = createDecipheriv('aes-256-gcm', key('enc'), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Keyed hash for comparing document numbers across candidates. */
export function docHash(kind: 'i94' | 'passport', normalized: string | null): string | null {
  return normalized ? createHmac('sha256', key('hash')).update(`${kind}:${normalized}`).digest('hex') : null;
}

/** "AB1234567" → "•••••4567". */
export function maskTail(v: string | null | undefined): string | null {
  if (!v) return null;
  const t = v.replace(/\s/g, '');
  return t.length <= 4 ? '••••' : `${'•'.repeat(Math.min(t.length - 4, 8))}${t.slice(-4)}`;
}

/** Random link token and the hash stored for it. */
export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: linkTokenHash(token) };
}

export function linkTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
