// Verification of the OIDC tokens Pub/Sub push subscriptions attach ("Authorization: Bearer
// <JWT>", signed RS256 by Google). Enabled by an audience and/or service accounts, which admins set
// on the Google Cloud page (or OPSVORN_GCP_PUSH_AUDIENCE and OPSVORN_GCP_PUSH_SERVICE_ACCOUNT, which
// win): the token must then be present, signed by a current Google key, issued by
// accounts.google.com, unexpired, for the configured audience and one of the configured (verified)
// service-account emails.
import { createPublicKey, type JsonWebKey, type KeyObject, verify } from 'node:crypto';
import { type Ctx, getSetting, setSetting } from '../../engine/context';
import type { GcpPushSettings } from '../../shared/gcp';

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const SKEW_S = 300;
const DEFAULT_MAX_AGE_MS = 3_600_000;
/** Refetch the key set for an unknown key id at most this often. */
const REFETCH_EVERY_MS = 60_000;

export function gcpPushSettings(env: NodeJS.ProcessEnv = process.env): GcpPushSettings {
  const audience = env.OPSVORN_GCP_PUSH_AUDIENCE?.trim() || null;
  const serviceAccounts = [
    ...new Set(
      (env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT ?? '')
        .split(/[\s,]+/)
        .map((s) => s.toLowerCase())
        .filter(Boolean),
    ),
  ];
  return { audience, serviceAccounts };
}

const SETTINGS_KEY = 'gcp.push';
/** Other servers of the workspace pick up a change after this long. */
const SETTINGS_TTL_MS = 10_000;
const stored = new WeakMap<object, { until: number; value: Promise<GcpPushSettings> }>();

/** The settings in force: the server's environment, else what an admin set on the Google Cloud page. */
export async function currentPushSettings(ctx: Ctx, now = Date.now()): Promise<GcpPushSettings> {
  const env = gcpPushSettings();
  if (oidcRequired(env)) return env;
  let entry = stored.get(ctx);
  if (!entry || entry.until <= now) {
    const value = getSetting<GcpPushSettings>(ctx.db, SETTINGS_KEY, { audience: null, serviceAccounts: [] });
    entry = { until: now + SETTINGS_TTL_MS, value };
    stored.set(ctx, entry);
    value.catch(() => stored.delete(ctx));
  }
  return entry.value;
}

export async function savePushSettings(ctx: Ctx, settings: GcpPushSettings): Promise<void> {
  await setSetting(ctx.db, SETTINGS_KEY, settings);
  stored.delete(ctx);
}

export const oidcRequired = (s: GcpPushSettings) => s.audience !== null || s.serviceAccounts.length > 0;

export class OidcError extends Error {}

/** Google's key set could not be fetched and none is cached: the request should be retried. */
export class JwksUnavailableError extends Error {}

export interface JwksResponse {
  keys: unknown[];
  /** From Cache-Control max-age; null when absent. */
  maxAgeMs: number | null;
}

export type JwksFetcher = (url: string) => Promise<JwksResponse>;

export const fetchJwks: JwksFetcher = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  const m = /max-age=(\d+)/i.exec(res.headers.get('cache-control') ?? '');
  return { keys: Array.isArray(body.keys) ? body.keys : [], maxAgeMs: m ? Number(m[1]) * 1000 : null };
};

/** Google's signing keys, cached for the Cache-Control max-age of the key set. */
export class GoogleKeys {
  private keys = new Map<string, KeyObject>();
  private expires = 0;
  private lastFetch = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private fetcher: JwksFetcher = fetchJwks,
    private now: () => number = Date.now,
    private url = GOOGLE_JWKS_URL,
  ) {}

  private refresh(): Promise<void> {
    this.inflight ??= (async () => {
      try {
        this.lastFetch = this.now();
        const res = await this.fetcher(this.url);
        const keys = new Map<string, KeyObject>();
        for (const jwk of res.keys) {
          const k = jwk as { kid?: unknown; kty?: unknown; use?: unknown };
          if (typeof k.kid !== 'string' || k.kty !== 'RSA' || (k.use !== undefined && k.use !== 'sig')) continue;
          try {
            keys.set(k.kid, createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' }));
          } catch {
            // Skip malformed keys.
          }
        }
        if (!keys.size) throw new Error('the key set has no usable RSA keys');
        this.keys = keys;
        this.expires = this.now() + (res.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  async key(kid: string): Promise<KeyObject | null> {
    const t = this.now();
    if (t >= this.expires || (!this.keys.has(kid) && t - this.lastFetch >= REFETCH_EVERY_MS)) {
      try {
        await this.refresh();
      } catch (err) {
        // Keep using the cached keys when Google is unreachable.
        if (!this.keys.size) throw new JwksUnavailableError(`Could not fetch Google's signing keys: ${(err as Error).message}`);
      }
    }
    return this.keys.get(kid) ?? null;
  }
}

export interface OidcClaims {
  email: string | null;
  sub: string | null;
  aud: string[];
}

const b64json = (part: string): Record<string, unknown> => {
  const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v as Record<string, unknown>;
};

/** "Bearer <JWT>" → the JWT, or null when the header holds something else (e.g. an API key). */
export function bearerJwt(authorization: string | undefined | null): string | null {
  const m = /^Bearer\s+(eyJ[\w-]*\.[\w-]+\.[\w-]*)\s*$/i.exec(authorization ?? '');
  return m ? m[1]! : null;
}

/** Verifies a push token; throws OidcError with the reason (JwksUnavailableError when Google's keys can't be fetched). */
export async function verifyPushToken(token: string, settings: GcpPushSettings, keys: GoogleKeys, now = Date.now()): Promise<OidcClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new OidcError('Malformed token');
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = b64json(parts[0]!);
    payload = b64json(parts[1]!);
  } catch {
    throw new OidcError('Malformed token');
  }
  if (header.alg !== 'RS256') throw new OidcError(`Unsupported token algorithm ${String(header.alg)}`);
  if (typeof header.kid !== 'string') throw new OidcError('Token has no key id');
  const key = await keys.key(header.kid);
  if (!key) throw new OidcError('Token is not signed by a current Google key');
  const ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'));
  if (!ok) throw new OidcError('Invalid token signature');

  if (!ISSUERS.has(String(payload.iss))) throw new OidcError(`Unexpected token issuer ${String(payload.iss)}`);
  const t = now / 1000;
  const exp = typeof payload.exp === 'number' ? payload.exp : null;
  const iat = typeof payload.iat === 'number' ? payload.iat : null;
  if (exp === null || t > exp + SKEW_S) throw new OidcError('Token expired');
  if (iat !== null && iat > t + SKEW_S) throw new OidcError('Token issued in the future');
  const aud = Array.isArray(payload.aud) ? payload.aud.map(String) : typeof payload.aud === 'string' ? [payload.aud] : [];
  if (settings.audience && !aud.includes(settings.audience)) throw new OidcError('The token is for another audience');
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
  if (settings.serviceAccounts.length) {
    if (!email || !settings.serviceAccounts.includes(email)) throw new OidcError('The token is from a service account this workspace does not accept');
    if (payload.email_verified !== true && payload.email_verified !== 'true') throw new OidcError('Token email is not verified');
  }
  return { email, sub: typeof payload.sub === 'string' ? payload.sub : null, aud };
}

let googleKeys = new GoogleKeys();

/** The process-wide key cache used by the push endpoints. */
export const pushTokenKeys = () => googleKeys;

/** Replaces the JWKS fetcher (tests); null restores the real one. */
export function setGoogleJwksFetcher(fetcher: JwksFetcher | null): void {
  googleKeys = new GoogleKeys(fetcher ?? fetchJwks);
}
