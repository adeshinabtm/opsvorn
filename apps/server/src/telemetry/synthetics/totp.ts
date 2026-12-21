// Time-based one-time passwords (RFC 6238 on top of RFC 4226 HOTP) for TOTP global variables, so
// browser and API tests can sign in to accounts protected by two-factor authentication.
import crypto from 'node:crypto';
import type { TotpAlgorithm, TotpSpec } from '../../shared/synthetics';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Decodes RFC 4648 base32 (case-insensitive; spaces, dashes and padding ignored). */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]/g, '');
  if (!clean) throw new Error('The TOTP secret is empty');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid base32 character "${ch}" in the TOTP secret`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4226 HOTP for a raw key and counter. */
export function hotp(key: Buffer, counter: number, digits = 6, algorithm: TotpAlgorithm = 'SHA1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(counter)));
  const mac = crypto.createHmac(algorithm.toLowerCase(), key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(code % 10 ** digits).padStart(digits, '0');
}

/** RFC 6238 TOTP code at `atMs` for a raw key. */
export function totpFromKey(key: Buffer, atMs: number, opts: { digits?: number; period?: number; algorithm?: TotpAlgorithm } = {}): string {
  const period = opts.period ?? 30;
  return hotp(key, Math.floor(atMs / 1000 / period), opts.digits ?? 6, opts.algorithm ?? 'SHA1');
}

/** The current code of a TOTP variable. */
export function totpCode(spec: TotpSpec, atMs = Date.now()): string {
  return totpFromKey(base32Decode(spec.secret), atMs, spec);
}

/** Seconds until the current code expires. */
export function totpRemaining(spec: Pick<TotpSpec, 'period'>, atMs = Date.now()): number {
  const period = spec.period * 1000;
  return Math.ceil((period - (atMs % period)) / 1000);
}

/** Accepts a base32 secret or an otpauth:// URI (as shown in QR codes). */
export function parseTotpInput(input: string): Partial<TotpSpec> & { secret: string } {
  const text = input.trim();
  if (/^otpauth:\/\//i.test(text)) {
    const url = new URL(text);
    const secret = url.searchParams.get('secret') ?? '';
    const algorithm = (url.searchParams.get('algorithm') ?? '').toUpperCase();
    return {
      secret,
      ...(url.searchParams.get('digits') ? { digits: Number(url.searchParams.get('digits')) } : {}),
      ...(url.searchParams.get('period') ? { period: Number(url.searchParams.get('period')) } : {}),
      ...(algorithm === 'SHA1' || algorithm === 'SHA256' || algorithm === 'SHA512' ? { algorithm } : {}),
    };
  }
  return { secret: text };
}
