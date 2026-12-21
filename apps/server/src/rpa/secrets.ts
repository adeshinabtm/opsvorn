// Vault helpers for bot runs: RFC 6238 TOTP codes, and masking of secret values in everything a
// run records (logs, step details, errors, outputs).
import { createHmac } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('The TOTP secret is not valid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function base32Encode(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export interface TotpOptions {
  /** Unix time in milliseconds (default: now). */
  at?: number;
  period?: number;
  digits?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}

/** Parses a base32 secret, or an otpauth:// URI (whose algorithm, digits and period override the defaults). */
export function parseTotpSecret(secret: string): { key: Buffer; period: number; digits: number; algorithm: 'sha1' | 'sha256' | 'sha512' } {
  const trimmed = secret.trim();
  if (trimmed.toLowerCase().startsWith('otpauth://')) {
    const url = new URL(trimmed);
    const s = url.searchParams.get('secret');
    if (!s) throw new Error('The otpauth URI has no secret');
    const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    if (algorithm !== 'sha1' && algorithm !== 'sha256' && algorithm !== 'sha512') throw new Error(`Unsupported TOTP algorithm ${algorithm}`);
    const digits = Number(url.searchParams.get('digits') ?? 6);
    const period = Number(url.searchParams.get('period') ?? 30);
    return { key: base32Decode(s), algorithm, digits: digits >= 6 && digits <= 10 ? digits : 6, period: period >= 1 && period <= 300 ? period : 30 };
  }
  return { key: base32Decode(trimmed), algorithm: 'sha1', digits: 6, period: 30 };
}

/** RFC 6238 time-based one-time password over a raw key. */
export function totpFromKey(key: Buffer, opts: TotpOptions = {}): string {
  const period = opts.period ?? 30;
  const digits = opts.digits ?? 6;
  const counter = Math.floor((opts.at ?? Date.now()) / 1000 / period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(opts.algorithm ?? 'sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code = ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) | (hmac[offset + 2]! << 8) | hmac[offset + 3]!;
  return String(code % 10 ** digits).padStart(digits, '0');
}

/** The current code for a base32 secret or otpauth:// URI. */
export function totp(secret: string, at?: number): string {
  const parsed = parseTotpSecret(secret);
  return totpFromKey(parsed.key, { at, period: parsed.period, digits: parsed.digits, algorithm: parsed.algorithm });
}

export const MASK = '••••••';

/**
 * Replaces every occurrence of registered secret values (and their URL- and JSON-encoded forms).
 * Values shorter than 4 characters are not masked: they would mangle ordinary text.
 */
export class Masker {
  private values = new Set<string>();
  private re: RegExp | null = null;

  add(value: unknown): void {
    if (value === null || value === undefined) return;
    const s = String(value);
    if (s.length < 4) return;
    const variants = [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64')];
    let changed = false;
    for (const v of variants) {
      if (v.length >= 4 && !this.values.has(v)) {
        this.values.add(v);
        changed = true;
      }
    }
    if (changed) this.re = null;
  }

  get size(): number {
    return this.values.size;
  }

  list(): string[] {
    return [...this.values];
  }

  mask(text: string): string {
    if (!this.values.size || !text) return text;
    if (!this.re) {
      const sorted = [...this.values].sort((a, b) => b.length - a.length);
      this.re = new RegExp(sorted.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    }
    return text.replace(this.re, MASK);
  }

  /** Masks every string in a JSON-like value (returns a copy). */
  maskDeep<T>(value: T): T {
    if (!this.values.size) return value;
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') return this.mask(v);
      if (depth > 40 || v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
      return out;
    };
    return walk(value, 0) as T;
  }
}
