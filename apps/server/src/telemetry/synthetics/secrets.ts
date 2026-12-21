// Seals secret and TOTP global variables at rest (AES-256-GCM with a key derived from the server
// secret), so a database dump does not leak credentials used by synthetic tests.
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

const keyFor = (secret: string) => crypto.createHash('sha256').update(`vigil:synthetics-variables:${secret}`).digest();

export function sealValue(secret: string, plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/** Opens a sealed value; plain (legacy or text) values pass through. Throws when the key is wrong. */
export function openValue(secret: string, stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

export const MASK = '••••••••';

/** Replaces every occurrence of the secret values in a text (longest first). */
export function maskText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].filter((v) => v && v.length >= 3).sort((a, b) => b.length - a.length)) {
    if (out.includes(s)) out = out.split(s).join(MASK);
  }
  return out;
}

const SECRET_NAME = /authorization|cookie|token|secret|key|password|passwd|credential/i;
const TEMPLATE = /\{\{[^{}]*\}\}/g;
const AUTH_SCHEME = /^(bearer|basic|token|bot|apikey|digest)?$/i;

/**
 * Whether a credential field holds literal secret material. `{{ API_TOKEN }}` or `Bearer {{ TOKEN }}`
 * only name a variable (resolved at run time), so they stay readable in exports and for viewers.
 */
export function holdsSecret(v: unknown): boolean {
  if (typeof v !== 'string') return v !== undefined && v !== null && v !== '';
  if (!v || v === MASK) return false;
  if (!v.includes('{{')) return true;
  return !AUTH_SCHEME.test(v.replace(TEMPLATE, '').trim());
}

const maskRecord = (h: unknown, all: boolean) =>
  h && typeof h === 'object' && !Array.isArray(h)
    ? Object.fromEntries(Object.entries(h as Record<string, unknown>).map(([k, v]) => [k, holdsSecret(v) && (all || SECRET_NAME.test(k)) ? MASK : v]))
    : h;

const maskFields = (o: Record<string, any>, keys: string[]) => {
  const out = { ...o };
  for (const k of keys) if (holdsSecret(out[k])) out[k] = MASK;
  return out;
};

function maskStep(s: unknown): unknown {
  if (!s || typeof s !== 'object') return s;
  const out = { ...(s as Record<string, any>) };
  if (out.headers) out.headers = maskRecord(out.headers, false);
  if (out.auth && typeof out.auth === 'object') out.auth = maskFields(out.auth, ['password', 'token', 'clientSecret']);
  if (out.clientCert && typeof out.clientCert === 'object') out.clientCert = maskFields(out.clientCert, ['key', 'passphrase']);
  if (out.request) out.request = maskStep(out.request);
  return out;
}

/**
 * Hides credentials in API and browser test configs: secret headers, step auth (passwords, tokens,
 * client secrets), client certificate keys, HTTP and proxy credentials and cookies. Test variables
 * are masked entirely for read-only users (`all`), and only when their names look secret otherwise
 * (exports for tests as code). Values that only reference `{{ VARIABLES }}` stay readable.
 * `restoreMasked` puts the stored values back when a config comes back.
 */
export function redactTestConfig(config: Record<string, unknown>, mode: 'all' | 'secrets'): Record<string, unknown> {
  const c = structuredClone(config) as Record<string, any>;
  if (c.variables) c.variables = maskRecord(c.variables, mode === 'all');
  if (c.basicAuth && typeof c.basicAuth === 'object') c.basicAuth = maskFields(c.basicAuth, ['password']);
  if (c.headers) c.headers = maskRecord(c.headers, false);
  if (Array.isArray(c.steps)) c.steps = c.steps.map(maskStep);
  const em = c.emulation;
  if (em && typeof em === 'object') {
    if (em.headers) em.headers = maskRecord(em.headers, false);
    if (Array.isArray(em.cookies)) em.cookies = em.cookies.map((ck: Record<string, any>) => (ck && typeof ck === 'object' ? maskFields(ck, ['value']) : ck));
    if (em.httpCredentials && typeof em.httpCredentials === 'object') em.httpCredentials = maskFields(em.httpCredentials, ['password']);
    if (em.proxy && typeof em.proxy === 'object') em.proxy = maskFields(em.proxy, ['password']);
  }
  return c;
}

/** Replaces masked values with the value at the same place in the stored config. */
export function restoreMasked<T>(next: T, prev: unknown): T {
  if (next === MASK) return (typeof prev === 'string' ? prev : '') as T;
  if (Array.isArray(next)) return next.map((v, i) => restoreMasked(v, Array.isArray(prev) ? prev[i] : undefined)) as T;
  if (next && typeof next === 'object') {
    const p = prev && typeof prev === 'object' ? (prev as Record<string, unknown>) : {};
    return Object.fromEntries(Object.entries(next as Record<string, unknown>).map(([k, v]) => [k, restoreMasked(v, p[k])])) as T;
  }
  return next;
}

/** Whether a value still contains a masked placeholder anywhere. */
export function containsMask(value: unknown): boolean {
  if (value === MASK) return true;
  if (Array.isArray(value)) return value.some(containsMask);
  if (value && typeof value === 'object') return Object.values(value).some(containsMask);
  return false;
}
