// Secrets stored by the identity features (TOTP seeds, OIDC client secrets, webhook signing keys)
// are encrypted at rest with AES-256-GCM under a key derived from the instance secret.
import { decrypt, encrypt } from '../lib/sealing';

const PREFIX = 'enc:v1:';

export function seal(secret: string, purpose: string, value: string): string {
  return PREFIX + encrypt(secret, purpose, value).toString('base64url');
}

/** Decrypts a sealed value; null when it cannot be opened (e.g. the instance secret changed). */
export function unseal(secret: string, purpose: string, stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith(PREFIX)) return stored;
  try {
    return decrypt(secret, purpose, Buffer.from(stored.slice(PREFIX.length), 'base64url'));
  } catch {
    return null;
  }
}

export const isSealed = (v: unknown): boolean => typeof v === 'string' && v.startsWith(PREFIX);
