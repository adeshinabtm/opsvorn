import crypto from 'node:crypto';
import type { HeaderMap } from './providers/common';

export type VerifyResult = { ok: true } | { ok: false; reason: string };
export const VERIFIED: VerifyResult = { ok: true };
export const reject = (reason: string): VerifyResult => ({ ok: false, reason });

export function hmac(algo: 'sha1' | 'sha256' | 'sha512', key: string | Buffer, data: string | Buffer): Buffer {
  return crypto.createHmac(algo, key).update(data).digest();
}

/** Constant-time comparison of two strings or buffers (false on length mismatch). */
export function safeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const x = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const y = Buffer.isBuffer(b) ? b : Buffer.from(b);
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** First value of a header (names are case-insensitive). */
export function header(headers: HeaderMap, name: string): string | null {
  const v = headers[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s !== '' ? s : null;
}

/** Verifies a hex HMAC signature header such as `sha256=<hex>` (prefix optional). */
export function verifyHexHmac(value: string | null, secret: string, body: Buffer, prefix = '', algo: 'sha1' | 'sha256' = 'sha256'): VerifyResult {
  if (!value) return reject('Missing signature header');
  const v = value.trim();
  if (prefix && !v.startsWith(prefix)) return reject(`Signature must start with "${prefix}"`);
  const given = v.slice(prefix.length).toLowerCase();
  if (!/^[0-9a-f]+$/.test(given)) return reject('Malformed signature');
  const expected = hmac(algo, secret, body).toString('hex');
  return safeEqual(given, expected) ? VERIFIED : reject('Signature mismatch: check the webhook secret');
}

/** Verifies a header that carries the shared secret itself (optionally after a scheme like "Bearer"). */
export function verifyToken(value: string | null, secret: string, scheme?: string): VerifyResult {
  if (!value) return reject('Missing token header');
  let v = value.trim();
  if (scheme && v.toLowerCase().startsWith(`${scheme.toLowerCase()} `)) v = v.slice(scheme.length + 1).trim();
  return safeEqual(v, secret) ? VERIFIED : reject('Token mismatch: check the webhook secret');
}

export const isStandardWebhooksSecret = (secret: string) => secret.startsWith('whsec_');

/** whsec_ secrets are base64 keys; rawKey uses the secret's own bytes (GrowthBook signs that way). */
function standardKey(secret: string, rawKey: boolean): Buffer {
  return rawKey ? Buffer.from(secret) : Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
}

/** `v1,<base64>` signature of the Standard Webhooks scheme. */
export function standardSignature(secret: string, id: string, timestamp: string, body: Buffer | string, rawKey = false): string {
  const mac = crypto.createHmac('sha256', standardKey(secret, rawKey)).update(`${id}.${timestamp}.`).update(body).digest('base64');
  return `v1,${mac}`;
}

/** Verifies Standard Webhooks headers (webhook-id, webhook-timestamp within 5 minutes, webhook-signature). */
export function verifyStandardWebhook(headers: HeaderMap, secret: string, body: Buffer, now = Date.now(), rawKey = false): VerifyResult {
  const id = header(headers, 'webhook-id');
  const timestamp = header(headers, 'webhook-timestamp');
  const signature = header(headers, 'webhook-signature');
  if (!id || !timestamp || !signature) return reject('Missing webhook-id, webhook-timestamp or webhook-signature header');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return reject('webhook-timestamp is more than 5 minutes off');
  const expected = standardSignature(secret, id, timestamp, body, rawKey);
  for (const candidate of signature.split(' ')) {
    if (candidate.startsWith('v1,') && safeEqual(candidate, expected)) return VERIFIED;
  }
  return reject('Signature mismatch: check the signing secret');
}

/** Short content hash, used as a delivery id when the provider sends none. */
export function bodyHash(body: Buffer | string): string {
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 32);
}
