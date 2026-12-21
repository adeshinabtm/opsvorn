// Secrets stored by the identity features (TOTP seeds, OIDC client secrets, webhook signing keys)
// are encrypted at rest with AES-256-GCM under a key derived from the instance secret.
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

const keyFor = (secret: string, purpose: string) => crypto.createHash('sha256').update(`vigil:${purpose}:${secret}`).digest();

export function seal(secret: string, purpose: string, value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret, purpose), iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** Decrypts a sealed value; null when it cannot be opened (e.g. the instance secret changed). */
export function unseal(secret: string, purpose: string, stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith(PREFIX)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64url');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret, purpose), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const isSealed = (v: unknown): boolean => typeof v === 'string' && v.startsWith(PREFIX);
