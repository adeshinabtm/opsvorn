// Intake authentication. Telemetry clients authenticate with an ingest key (vgi_…) or a user API
// key (vgl_…, responder role or above) sent in whichever header their protocol uses. Lookups are
// cached briefly in memory so high-volume senders don't hit the database on every request.
import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { hasRole, isRole, minRole, resolveUser, SESSION_COOKIE } from '../../auth';
import { apiKeys, ingestKeys, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { randomToken, sha256 } from '../../lib/crypto';
import { requestScope } from '../../lib/request-scope';
import { errorMessage, HttpError } from '../../lib/util';

export const INGEST_KEY_PREFIX = 'vgi_';
const USER_KEY_PREFIX = 'vgl_';

export interface IntakePrincipal {
  kind: 'ingest_key' | 'api_key' | 'session';
  /** Ingest key or user API key id. */
  keyId: string | null;
  userId: string | null;
  name: string;
}

const POSITIVE_TTL_MS = 60_000;
/** User API keys are revoked from the users API, which can't reach this cache: keep them short. */
const USER_KEY_TTL_MS = 15_000;
const NEGATIVE_TTL_MS = 30_000;
const MAX_CACHE = 10_000;
const LAST_USED_EVERY_MS = 60_000;

type Lookup = { principal: IntakePrincipal } | { error: HttpError };

interface CacheEntry {
  result: Lookup;
  expires: number;
}

class KeyCache {
  entries = new Map<string, CacheEntry>();
  inflight = new Map<string, Promise<Lookup>>();
  lastUsedWrites = new Map<string, number>();
  /** Bumped on invalidation so in-flight lookups don't repopulate stale entries. */
  generation = 0;

  get(hash: string): Lookup | null {
    const e = this.entries.get(hash);
    if (!e) return null;
    if (e.expires <= Date.now()) {
      this.entries.delete(hash);
      return null;
    }
    return e.result;
  }

  set(hash: string, result: Lookup, ttl: number): void {
    if (this.entries.size >= MAX_CACHE) {
      const now = Date.now();
      for (const [k, v] of this.entries) if (v.expires <= now) this.entries.delete(k);
      // Still full: drop the oldest insertions.
      for (const k of this.entries.keys()) {
        if (this.entries.size < MAX_CACHE * 0.9) break;
        this.entries.delete(k);
      }
    }
    this.entries.set(hash, { result, expires: Date.now() + ttl });
  }
}

const caches = new WeakMap<Ctx, KeyCache>();

function cacheFor(ctx: Ctx): KeyCache {
  let c = caches.get(ctx);
  if (!c) {
    c = new KeyCache();
    caches.set(ctx, c);
  }
  return c;
}

/** Drops a key from this instance's cache (call after revoking or renaming it). */
export function invalidateIngestKey(ctx: Ctx, keyHash?: string): void {
  const c = cacheFor(ctx);
  c.generation++;
  if (keyHash) c.entries.delete(keyHash);
  else c.entries.clear();
}

export function generateIngestKey(): { token: string; prefix: string; hash: string } {
  const token = `${INGEST_KEY_PREFIX}${randomToken(24)}`;
  return { token, prefix: token.slice(0, 12), hash: sha256(token) };
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
const looksLikeKey = (s: string) => s.startsWith(INGEST_KEY_PREFIX) || s.startsWith(USER_KEY_PREFIX);

/** Headers whose whole value is the key (Datadog, Opsvorn, generic, Firehose, and vendor headers of OTLP exporters). */
const KEY_HEADERS = [
  'dd-api-key',
  'x-opsvorn-key',
  'x-api-key',
  'x-amz-firehose-access-key',
  'x-honeycomb-team',
  'api-key',
  'x-insert-key',
  'x-license-key',
  'x-sf-token',
  'lightstep-access-token',
];
const KEY_QUERY_PARAMS = ['api-key', 'api_key', 'dd-api-key', 'apikey'];

export type HeaderBag = Record<string, string | string[] | undefined>;

function decodeBase64(value: string): string | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  return decoded && !decoded.includes('\uFFFD') ? decoded : null;
}

/** "a:b" credentials: the part that looks like a key, else the password, else the username. */
function fromPair(decoded: string): string | null {
  const i = decoded.indexOf(':');
  const user = i < 0 ? decoded : decoded.slice(0, i);
  const pass = i < 0 ? '' : decoded.slice(i + 1);
  // Loki and Prometheus clients put the key in the password (the username is a tenant id).
  if (looksLikeKey(pass) || !looksLikeKey(user)) return pass || user || null;
  return user;
}

/**
 * The credential in a set of request headers (HTTP/1.1, HTTP/2 or gRPC metadata) plus optional
 * query and path parameters, from (in order): DD-API-KEY, X-Opsvorn-Key, X-API-Key and other key
 * headers (KEY_HEADERS), Authorization (Bearer/Token/Splunk/any scheme, Basic with the key as
 * password, Elasticsearch "ApiKey base64(id:key)", or a bare key), the api-key/api_key query
 * parameter, or the :apiKey path parameter (legacy Datadog log intake).
 */
export function extractKeyFrom(headers: HeaderBag, query?: unknown, params?: unknown): string | null {
  for (const name of KEY_HEADERS) {
    const v = first(headers[name]);
    if (v) return v;
  }
  const auth = first(headers.authorization);
  if (auth) {
    const m = /^([A-Za-z][\w-]*)\s+(\S.*)$/.exec(auth);
    if (!m) return auth;
    const scheme = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (scheme === 'basic') return fromPair(Buffer.from(value, 'base64').toString('utf8'));
    if (scheme === 'apikey' && !looksLikeKey(value)) {
      const decoded = decodeBase64(value);
      return decoded === null ? value : fromPair(decoded);
    }
    return value;
  }
  const q = (query ?? {}) as Record<string, unknown>;
  for (const name of KEY_QUERY_PARAMS) {
    const v = q[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p.apiKey === 'string' && p.apiKey.trim()) return p.apiKey.trim();
  return null;
}

/** The credential sent by a telemetry client over HTTP (see extractKeyFrom for the lookup order). */
export function extractIntakeKey(req: FastifyRequest): string | null {
  return extractKeyFrom(req.headers, req.query, req.params);
}

async function lookupIngestKey(ctx: Ctx, cache: KeyCache, hash: string): Promise<Lookup> {
  const [row] = await ctx.db
    .select({ id: ingestKeys.id, name: ingestKeys.name, lastUsedAt: ingestKeys.lastUsedAt })
    .from(ingestKeys)
    .where(eq(ingestKeys.keyHash, hash));
  if (!row) return { error: new HttpError(401, 'Invalid or revoked ingest key') };
  if (row.lastUsedAt && !cache.lastUsedWrites.has(row.id)) cache.lastUsedWrites.set(row.id, row.lastUsedAt.getTime());
  return { principal: { kind: 'ingest_key', keyId: row.id, userId: null, name: row.name } };
}

async function lookupUserKey(ctx: Ctx, cache: KeyCache, hash: string): Promise<Lookup> {
  const [row] = await ctx.db
    .select({ id: apiKeys.id, keyRole: apiKeys.role, lastUsedAt: apiKeys.lastUsedAt, userId: users.id, userName: users.name, userRole: users.role })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.userId))
    .where(eq(apiKeys.keyHash, hash));
  if (!row) return { error: new HttpError(401, 'Invalid or revoked API key') };
  const role = minRole(isRole(row.keyRole) ? row.keyRole : 'viewer', isRole(row.userRole) ? row.userRole : 'viewer');
  if (!hasRole({ role }, 'responder')) {
    return { error: new HttpError(403, 'This API key cannot send telemetry: it needs the responder role or above (or use an ingest key)') };
  }
  if (row.lastUsedAt && !cache.lastUsedWrites.has(row.id)) cache.lastUsedWrites.set(row.id, row.lastUsedAt.getTime());
  return { principal: { kind: 'api_key', keyId: row.id, userId: row.userId, name: row.userName } };
}

function touchLastUsed(ctx: Ctx, cache: KeyCache, p: IntakePrincipal): void {
  if (!p.keyId || p.kind === 'session') return;
  const now = Date.now();
  const last = cache.lastUsedWrites.get(p.keyId) ?? 0;
  if (now - last < LAST_USED_EVERY_MS) return;
  cache.lastUsedWrites.set(p.keyId, now);
  if (cache.lastUsedWrites.size > MAX_CACHE) cache.lastUsedWrites.clear();
  const table = p.kind === 'ingest_key' ? ingestKeys : apiKeys;
  void ctx.db
    .update(table)
    .set({ lastUsedAt: new Date(now) })
    .where(eq(table.id, p.keyId))
    .catch((err: unknown) => ctx.log.warn(`intake: failed to record key usage: ${errorMessage(err)}`));
}

/** Resolves a key to a principal, or throws 401/403. */
export async function authenticateKey(ctx: Ctx, key: string): Promise<IntakePrincipal> {
  const cache = cacheFor(ctx);
  const hash = sha256(key);
  let result = cache.get(hash);
  if (!result) {
    let pending = cache.inflight.get(hash);
    if (!pending) {
      const generation = cache.generation;
      const userKey = key.startsWith(USER_KEY_PREFIX);
      pending = (userKey ? lookupUserKey(ctx, cache, hash) : lookupIngestKey(ctx, cache, hash))
        .then((r) => {
          if (generation === cache.generation) cache.set(hash, r, 'error' in r ? NEGATIVE_TTL_MS : userKey ? USER_KEY_TTL_MS : POSITIVE_TTL_MS);
          return r;
        })
        .finally(() => cache.inflight.delete(hash));
      cache.inflight.set(hash, pending);
    }
    result = await pending;
  }
  if ('error' in result) throw result.error;
  touchLastUsed(ctx, cache, result.principal);
  // Usage metering attributes what this request writes to the key.
  const scope = requestScope();
  if (scope) scope.ingestKeyId = result.principal.keyId;
  return result.principal;
}

const normalizeHost = (host: string | undefined) => (host ?? '').trim().toLowerCase().replace(/:(80|443)$/, '');

/** Same-origin check for cookie-authenticated intake requests (the UI's "send a test event"). */
function assertSameOrigin(req: FastifyRequest): void {
  const site = first(req.headers['sec-fetch-site']);
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request blocked');
  const origin = first(req.headers.origin);
  if (!origin) return;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    throw new HttpError(403, 'Invalid Origin header');
  }
  const expected = first(req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host;
  if (!expected || normalizeHost(host) !== normalizeHost(expected)) throw new HttpError(403, 'Cross-origin request blocked');
}

export const MISSING_KEY_MESSAGE =
  'Missing API key. Send an ingest key as "Authorization: Bearer vgi_…" (or the DD-API-KEY / X-Opsvorn-Key header, HTTP Basic password, or ?api-key=)';

/** Authenticates an intake request (key first, then a signed-in session for the UI). */
export async function authenticateIntake(ctx: Ctx, req: FastifyRequest): Promise<IntakePrincipal> {
  const key = extractIntakeKey(req);
  if (key) return authenticateKey(ctx, key);
  if (req.cookies?.[SESSION_COOKIE]) {
    const user = await resolveUser(ctx, req);
    if (user) {
      assertSameOrigin(req);
      if (!hasRole(user, 'responder')) throw new HttpError(403, 'Sending telemetry requires the responder role');
      return { kind: 'session', keyId: null, userId: user.id, name: user.name };
    }
  }
  throw new HttpError(401, MISSING_KEY_MESSAGE);
}
