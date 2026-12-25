import crypto, { type KeyObject } from 'node:crypto';

// Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm message encryption (RFC 8291, RFC 8188),
// implemented with node:crypto only. VAPID keys are derived from the instance secret, so every
// instance sharing a database signs with the same key and subscriptions survive restarts.
//
// This module must not import the notification providers (providers.ts imports it).

export const b64url = (buf: Buffer | Uint8Array | string) => Buffer.from(buf).toString('base64url');
export const fromB64url = (s: string) => Buffer.from(s.replace(/=+$/, ''), 'base64url');

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (the browser's applicationServerKey). */
  publicKey: string;
  privateKey: KeyObject;
}

const bySecret = new Map<string, VapidKeys>();
const byPublicKey = new Map<string, VapidKeys>();

/** Builds a P-256 key pair from a raw 32-byte private scalar. */
export function p256FromPrivate(d: Buffer): { publicKey: Buffer; privateKey: KeyObject } {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const privateKey = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64url(d), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  return { publicKey: pub, privateKey };
}

/**
 * Deterministic VAPID keys for an instance secret (HKDF, retried until the scalar is in range). The salt
 * keeps the product's former name: another one would end every browser's push subscription.
 */
export function vapidKeys(secret: string): VapidKeys {
  const cached = bySecret.get(secret);
  if (cached) return cached;
  for (let counter = 0; counter < 64; counter++) {
    const d = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.from('vigil-web-push'), Buffer.from(`vapid-p256/${counter}`), 32));
    const n = BigInt(`0x${d.toString('hex')}`);
    if (n === 0n || n >= P256_ORDER) continue;
    const pair = p256FromPrivate(d);
    const keys: VapidKeys = { publicKey: b64url(pair.publicKey), privateKey: pair.privateKey };
    bySecret.set(secret, keys);
    byPublicKey.set(keys.publicKey, keys);
    return keys;
  }
  throw new Error('Could not derive VAPID keys');
}

/** The signing keys for a subscription (by the public key it was created with), or the latest instance key. */
export function vapidFor(publicKey?: string | null): VapidKeys | null {
  if (publicKey && byPublicKey.has(publicKey)) return byPublicKey.get(publicKey)!;
  if (publicKey) return null;
  const all = [...byPublicKey.values()];
  return all[all.length - 1] ?? null;
}

/** A VAPID JWT (ES256) for one push service origin. */
export function vapidJwt(audience: string, subject: string, privateKey: KeyObject, expiresAt = Math.floor(Date.now() / 1000) + 12 * 3600): string {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud: audience, exp: expiresAt, sub: subject }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${b64url(signature)}`;
}

/** A contact address for push services (Apple requires mailto: or https:). */
export function vapidSubject(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    if (u.protocol === 'https:') return u.origin;
    return `mailto:oncall@${u.hostname.includes('.') ? u.hostname : 'example.com'}`;
  } catch {
    return 'mailto:oncall@example.com';
  }
}

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));

export interface EncryptOptions {
  /** Fixed values, for test vectors only. */
  salt?: Buffer;
  senderPrivateKey?: Buffer;
  recordSize?: number;
}

/**
 * RFC 8291 message encryption: ECDH with the browser's p256dh key, HKDF with its auth secret,
 * then a single aes128gcm record (RFC 8188) whose header carries the salt and our ephemeral key.
 */
export function encryptPushPayload(plaintext: Buffer, p256dh: string, auth: string, opts: EncryptOptions = {}): Buffer {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('Invalid p256dh key (expected an uncompressed P-256 point)');
  if (authSecret.length < 16) throw new Error('Invalid auth secret');
  const recordSize = opts.recordSize ?? 4096;
  if (plaintext.length + 17 > recordSize) throw new Error(`Push payload too large (${plaintext.length} bytes)`);

  const ecdh = crypto.createECDH('prime256v1');
  if (opts.senderPrivateKey) ecdh.setPrivateKey(opts.senderPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, sharedSecret, keyInfo, 32);
  const salt = opts.salt ?? crypto.randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 marks the last (and only) record; no further padding.
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** Inverse of encryptPushPayload with the browser's keys (used by tests and the self-check). */
export function decryptPushPayload(body: Buffer, uaPrivateKey: Buffer, auth: string): Buffer {
  const salt = body.subarray(0, 16);
  const idLen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idLen);
  const ciphertext = body.subarray(21 + idLen);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivateKey);
  const uaPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(fromB64url(auth), sharedSecret, keyInfo, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error('Missing final record delimiter');
  return padded.subarray(0, end);
}

export interface PushSubscriptionConfig {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The VAPID public key the subscription was created with. */
  vapidKey?: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  ackUrl?: string;
  severity?: string;
  state?: string;
  kind?: string;
  ts: number;
}

/** Thrown when the push service says the subscription no longer exists. */
export class PushGoneError extends Error {}

export async function sendWebPush(
  sub: PushSubscriptionConfig,
  payload: PushPayload,
  opts: { baseUrl: string; ttlSeconds?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string },
): Promise<number> {
  const keys = vapidFor(sub.vapidKey ?? null);
  if (!keys) throw new Error('This push subscription was created with a different server key; enable push on the device again');
  let endpoint: URL;
  try {
    endpoint = new URL(sub.endpoint);
  } catch {
    throw new Error('Invalid push endpoint');
  }
  const json = Buffer.from(JSON.stringify(payload));
  const body = encryptPushPayload(json, sub.p256dh, sub.auth);
  const jwt = vapidJwt(endpoint.origin, vapidSubject(opts.baseUrl), keys.privateKey);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'content-encoding': 'aes128gcm',
      ttl: String(opts.ttlSeconds ?? 86_400),
      urgency: opts.urgency ?? 'high',
      ...(opts.topic ? { topic: opts.topic } : {}),
      authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404 || res.status === 410) {
    throw new PushGoneError(`Push subscription expired (HTTP ${res.status}): enable push on that device again`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${endpoint.host}: ${text.slice(0, 200)}`);
  }
  return res.status;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A compact payload (push services cap bodies at 4 KB) for a notification message. */
export function pushPayloadFor(msg: {
  kind: string;
  state: string;
  title: string;
  text: string;
  shortText: string;
  severity: string;
  url: string;
  ackUrl?: string;
  alertId?: number;
  alertIds?: number[];
  dedupKey?: string;
}): PushPayload {
  const tag = msg.alertId ? `alert-${msg.alertId}` : msg.dedupKey ? clip(msg.dedupKey.replace(/[^\w-]/g, '-'), 60) : `${msg.kind}-${Date.now()}`;
  return {
    title: clip(msg.title, 120),
    body: clip(msg.text || msg.shortText, 400),
    url: msg.url,
    tag,
    ...(msg.ackUrl && (msg.state === 'triggered' || msg.state === 'reminder') ? { ackUrl: msg.ackUrl } : {}),
    severity: msg.severity,
    state: msg.state,
    kind: msg.kind,
    ts: Date.now(),
  };
}
