// Time-based one-time passwords (RFC 6238 over RFC 4226 HOTP, HMAC-SHA1, 6 digits, 30 s) and
// recovery codes for two-factor authentication.
import crypto from 'node:crypto';
import { sha256 } from '../lib/crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_STEP_S = 30;
export const TOTP_DIGITS = 6;

export function base32Encode(buf: Uint8Array): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes RFC 4648 base32 (case-insensitive, spaces and padding ignored); null on bad input. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  const out: number[] = [];
  let value = 0;
  let bits = 0;
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    value = ((value << 5) | idx) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(key: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(code % 10 ** digits).padStart(digits, '0');
}

export const totpStep = (ms = Date.now()) => Math.floor(ms / 1000 / TOTP_STEP_S);

export function totp(key: Uint8Array, ms = Date.now(), digits = TOTP_DIGITS): string {
  return hotp(key, totpStep(ms), digits);
}

/**
 * Checks a code against the current step and one step either side (clock drift). Returns the
 * matching step, or null. Steps at or before `lastStep` are refused so a code works only once.
 */
export function verifyTotp(key: Uint8Array, code: string, opts: { now?: number; window?: number; lastStep?: number | null } = {}): number | null {
  const clean = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const current = totpStep(opts.now ?? Date.now());
  const window = opts.window ?? 1;
  const expected = Buffer.from(clean);
  for (let delta = -window; delta <= window; delta++) {
    const step = current + delta;
    if (opts.lastStep != null && step <= opts.lastStep) continue;
    if (crypto.timingSafeEqual(Buffer.from(hotp(key, step)), expected)) return step;
  }
  return null;
}

export function newTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function otpauthUri(opts: { secret: string; issuer: string; account: string }): string {
  const label = `${encodeURIComponent(opts.issuer)}:${encodeURIComponent(opts.account)}`;
  const params = new URLSearchParams({ secret: opts.secret, issuer: opts.issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_S) });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
}

// ------------------------------------------------------------------ recovery codes

// No 0/o, 1/l/i: codes are read off paper.
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const RECOVERY_CODE_COUNT = 10;

export function newRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const bytes = crypto.randomBytes(8);
    const chars = [...bytes].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join('');
    return `${chars.slice(0, 4)}-${chars.slice(4)}`;
  });
}

export const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');
/** The prefix keeps the product's former name, so recovery codes handed out earlier still match. */
export const hashRecoveryCode = (code: string) => sha256(`vigil-recovery:${normalizeRecoveryCode(code)}`);

/** The remaining hashes after using `code`, or null when it is not one of them. */
export function consumeRecoveryCode(hashes: string[], code: string): string[] | null {
  const hash = hashRecoveryCode(code);
  const idx = hashes.indexOf(hash);
  if (idx < 0) return null;
  return hashes.filter((_, i) => i !== idx);
}
