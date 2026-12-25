// AES-256-GCM for every credential kept in the database, under a key derived from the instance secret.
import crypto from 'node:crypto';
import { derivedKey } from './crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

const older = new Set<string>();

/** Lets values sealed under a secret this installation used before still be opened. */
export const acceptOlderSecret = (secret: string): void => void older.add(secret);

export function encrypt(secret: string, purpose: string, value: string): Buffer {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey(secret, purpose), iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function decryptWith(secret: string, purpose: string, raw: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey(secret, purpose), raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
}

/** Opens what `encrypt` made; throws when neither the current nor an older secret fits. */
export function decrypt(secret: string, purpose: string, raw: Buffer): string {
  try {
    return decryptWith(secret, purpose, raw);
  } catch (err) {
    for (const old of older) {
      try {
        return decryptWith(old, purpose, raw);
      } catch {
        // Try the next one.
      }
    }
    throw err;
  }
}
