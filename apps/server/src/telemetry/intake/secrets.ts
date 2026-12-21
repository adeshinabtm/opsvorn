// Scrape-target request headers: sensitive values (Authorization, cookies, tokens…) are encrypted
// at rest with a key derived from the instance secret and masked in API responses.
import crypto from 'node:crypto';
import { SECRET_MASK } from '../../shared/intake';

export const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;

const SEALED = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class HeaderSecretError extends Error {}

const keyFor = (secret: string) => crypto.createHash('sha256').update(`vigil:scrape-headers:${secret}`).digest();

export function sealValue(secret: string, value: string): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret), iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return SEALED + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function openValue(secret: string, stored: string): string {
  if (!stored.startsWith(SEALED)) return stored;
  const raw = Buffer.from(stored.slice(SEALED.length), 'base64url');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret), raw.subarray(0, IV_BYTES));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new HeaderSecretError('A saved header value could not be decrypted (the instance secret changed); edit the target and enter it again');
  }
}

/** Header values for an outbound request (decrypted). */
export function openHeaders(secret: string, stored: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, openValue(secret, v)]));
}

/** Header values for API responses: sensitive ones are replaced by the mask. */
export function maskHeaders(stored: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, SECRET_HEADER.test(k) || v.startsWith(SEALED) ? SECRET_MASK : v]));
}

/**
 * Header values to store from client input: masked values are kept from `previous` (matched by
 * case-insensitive name; dropped when there is none) and new sensitive values are encrypted.
 */
export function storeHeaders(secret: string, input: Record<string, string>, previous: Record<string, string> = {}): Record<string, string> {
  const prev = new Map(Object.entries(previous).map(([k, v]) => [k.toLowerCase(), v]));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === SECRET_MASK) {
      const kept = prev.get(k.toLowerCase());
      if (kept !== undefined) out[k] = kept;
    } else out[k] = SECRET_HEADER.test(k) ? sealValue(secret, v) : v;
  }
  return out;
}
