// The host side of the plugin API. A sandboxed plugin asks for every capability over message passing
// (sandbox/host.ts → onHost); each request is checked here against the permissions an admin approved:
// network hosts for http.fetch (plus the SSRF guard), `storage` for kv, declared names for secrets and
// `metrics` for metrics.write. Errors carry a string `code` that the sandbox forwards to the plugin.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { and, asc, count, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { waitText } from '../lib/util';
import { pluginKv } from '../db/schema';
import type { Ctx } from '../engine/context';
import { isPrivateAddress } from '../statuspages/cidr';
import { writeMetrics } from '../telemetry/metrics/store';
import { hostAllowed, type Permissions } from './manifest';

export const HTTP_LIMITS = {
  defaultTimeoutMs: 10_000,
  maxTimeoutMs: 30_000,
  maxRequestBytes: 1024 * 1024,
  maxResponseBytes: 5 * 1024 * 1024,
  maxRedirects: 5,
};

export const KV_LIMITS = { maxKeyLength: 200, maxValueBytes: 64 * 1024, maxKeys: 1000, defaultList: 100, maxList: 1000, maxTtlSeconds: 366 * 86_400 };
export const METRIC_LIMITS = { maxSamples: 500, maxTags: 20 };

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const STRIPPED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'proxy-connection', 'te', 'trailer']);
const METRIC_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const METRIC_KINDS = new Set(['gauge', 'count', 'rate', 'distribution']);

/** An error the plugin sees with `err.code` set. */
export function hostError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const denied = (message: string) => hostError('EPERM', message);
const invalid = (message: string) => hostError('EINVAL', message);

// ------------------------------------------------------------------ http.fetch

export interface FetchRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number | null;
  redirect: 'follow' | 'manual';
  responseType: 'text' | 'base64';
}

export interface FetchResponse {
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
}

export interface FetchPolicy {
  pluginId: string;
  /** The approved network permission (host patterns). */
  network: string[];
  /** Hosts or addresses allowed even though they are private (admin setting; tests use 127.0.0.1). */
  privateHosts: string[];
}

const bare = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

function privateAllowed(policy: FetchPolicy, hostname: string, address?: string): boolean {
  const list = policy.privateHosts.map(bare);
  return list.includes(bare(hostname)) || (address !== undefined && list.includes(bare(address)));
}

/** A DNS lookup that refuses private addresses unless the admin allowed the host, so the socket connects to what was checked. */
function guardedLookup(policy: FetchPolicy): net.LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const bad = addresses.find((a) => isPrivateAddress(a.address) && !privateAllowed(policy, hostname, a.address));
      if (!addresses.length || bad) {
        return callback(hostError('EPRIVATEADDR', `${hostname} resolves to a private address (${bad?.address ?? 'none'}); plugins may only reach public hosts`), []);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** Checks one hop of a request (the first URL and every redirect target). */
export function checkTarget(policy: FetchPolicy, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`Invalid URL: ${String(raw).slice(0, 200)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid(`Only http and https URLs are allowed (got ${url.protocol})`);
  if (url.username || url.password) throw invalid('URLs may not contain credentials; send an Authorization header instead');
  const host = bare(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!hostAllowed(policy.network, host, port)) {
    throw denied(`Plugin ${policy.pluginId} may not connect to ${host}:${port}: the host is not in its network permission`);
  }
  if (net.isIP(host) && isPrivateAddress(host) && !privateAllowed(policy, host)) {
    throw hostError('EPRIVATEADDR', `${host} is a private address; plugins may only reach public hosts`);
  }
  return url;
}

function cleanHeaders(headers: Record<string, string>, userAgent: string): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(headers ?? {})) {
    const key = String(k).toLowerCase().trim();
    if (!key || STRIPPED_HEADERS.has(key)) continue;
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(key)) throw invalid(`Invalid header name "${key.slice(0, 60)}"`);
    const value = String(v);
    if (/[\r\n\0]/.test(value)) throw invalid(`Header ${key} contains a line break`);
    if (++n > 100) throw invalid('At most 100 request headers');
    out[key] = value;
  }
  out['user-agent'] = userAgent;
  return out;
}

const flattenHeaders = (h: http.IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  return out;
};

interface Hop {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestOnce(policy: FetchPolicy, url: URL, method: string, headers: Record<string, string>, body: string | null, signal: AbortSignal, maxBytes: number): Promise<Hop> {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise<Hop>((resolve, reject) => {
    const req = mod.request(url, { method, headers, agent: false, lookup: guardedLookup(policy), signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          reject(hostError('ETOOBIG', `The response is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== null && method !== 'GET' && method !== 'HEAD') req.end(body);
    else req.end();
  });
}

export interface RawResponse extends Omit<FetchResponse, 'body'> {
  body: Buffer;
}

/** One guarded request: allowed hosts only, no private addresses, bounded size, time and redirects. */
export async function fetchRaw(policy: FetchPolicy, req: Omit<FetchRequest, 'responseType'>, opts: { maxResponseBytes?: number; userAgent?: string } = {}): Promise<RawResponse> {
  const started = Date.now();
  let method = String(req.method || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw invalid(`Unsupported HTTP method ${method.slice(0, 20)}`);
  let body = req.body === null || req.body === undefined ? null : String(req.body);
  if (body !== null && Buffer.byteLength(body) > HTTP_LIMITS.maxRequestBytes) throw hostError('ETOOBIG', 'The request body is larger than 1 MB');
  let headers = cleanHeaders(req.headers, opts.userAgent ?? `Opsvorn-Plugin/${policy.pluginId}`);
  const timeoutMs = Math.min(HTTP_LIMITS.maxTimeoutMs, Math.max(100, Number.isFinite(req.timeoutMs) && req.timeoutMs ? Number(req.timeoutMs) : HTTP_LIMITS.defaultTimeoutMs));
  const maxBytes = opts.maxResponseBytes ?? HTTP_LIMITS.maxResponseBytes;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let url = checkTarget(policy, req.url);
  let redirected = false;
  try {
    for (let hop = 0; ; hop++) {
      let res: Hop;
      try {
        res = await requestOnce(policy, url, method, headers, body, ctrl.signal, maxBytes);
      } catch (err) {
        if (ctrl.signal.aborted) throw hostError('ETIMEDOUT', `The request to ${url.host} timed out after ${waitText(timeoutMs)}`);
        const e = err as NodeJS.ErrnoException;
        throw hostError(e.code ?? 'EFETCH', e.message || 'The request failed');
      }
      const location = res.headers.location;
      if (req.redirect === 'follow' && [301, 302, 303, 307, 308].includes(res.status) && location) {
        if (hop >= HTTP_LIMITS.maxRedirects) throw hostError('EREDIRECT', `More than ${HTTP_LIMITS.maxRedirects} redirects`);
        const next = checkTarget(policy, new URL(location, url).toString());
        if (res.status === 303 ? method !== 'HEAD' : (res.status === 301 || res.status === 302) && method === 'POST') {
          method = 'GET';
          body = null;
          const { 'content-type': _type, ...rest } = headers;
          headers = rest;
        }
        if (next.origin !== url.origin) {
          const { authorization: _auth, cookie: _cookie, ...rest } = headers;
          headers = rest;
        }
        url = next;
        redirected = true;
        continue;
      }
      return { status: res.status, statusText: res.statusText, url: url.toString(), redirected, headers: flattenHeaders(res.headers), body: res.body, durationMs: Date.now() - started };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** fetch() for plugins (opsvorn.fetch inside the sandbox). */
export async function pluginFetch(policy: FetchPolicy, req: FetchRequest): Promise<FetchResponse> {
  const res = await fetchRaw(policy, req);
  return { ...res, body: req.responseType === 'base64' ? res.body.toString('base64') : res.body.toString('utf8') };
}

// ------------------------------------------------------------------ kv

const notExpired = () => or(isNull(pluginKv.expiresAt), gt(pluginKv.expiresAt, new Date()));

function kvKey(raw: unknown): string {
  const key = typeof raw === 'string' ? raw : '';
  if (!key || key.length > KV_LIMITS.maxKeyLength) throw invalid(`Keys are 1 to ${KV_LIMITS.maxKeyLength} characters`);
  return key;
}

export async function kvGet(ctx: Ctx, pluginId: string, rawKey: unknown): Promise<unknown> {
  const key = kvKey(rawKey);
  const [row] = await ctx.db
    .select({ value: pluginKv.value })
    .from(pluginKv)
    .where(and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, key), notExpired()));
  return row ? row.value : null;
}

export async function kvSet(ctx: Ctx, pluginId: string, rawKey: unknown, value: unknown, ttlSeconds: unknown): Promise<boolean> {
  const key = kvKey(rawKey);
  const text = JSON.stringify(value ?? null);
  if (Buffer.byteLength(text) > KV_LIMITS.maxValueBytes) throw hostError('ETOOBIG', `Values are at most ${KV_LIMITS.maxValueBytes / 1024} KB of JSON`);
  let expiresAt: Date | null = null;
  if (ttlSeconds !== null && ttlSeconds !== undefined) {
    const ttl = Number(ttlSeconds);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > KV_LIMITS.maxTtlSeconds) throw invalid(`ttlSeconds must be between 1 and ${KV_LIMITS.maxTtlSeconds}`);
    expiresAt = new Date(Date.now() + ttl * 1000);
  }
  const [existing] = await ctx.db
    .select({ key: pluginKv.key })
    .from(pluginKv)
    .where(and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, key), notExpired()));
  if (!existing) {
    const [{ n } = { n: 0 }] = await ctx.db
      .select({ n: count() })
      .from(pluginKv)
      .where(and(eq(pluginKv.pluginId, pluginId), notExpired()));
    if (Number(n) >= KV_LIMITS.maxKeys) throw hostError('ELIMIT', `Plugins may store at most ${KV_LIMITS.maxKeys} keys`);
  }
  const stored = JSON.parse(text) as unknown;
  await ctx.db
    .insert(pluginKv)
    .values({ pluginId, key, value: stored, expiresAt, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [pluginKv.pluginId, pluginKv.key], set: { value: stored, expiresAt, updatedAt: new Date() } });
  return true;
}

export async function kvDelete(ctx: Ctx, pluginId: string, rawKey: unknown): Promise<boolean> {
  const key = kvKey(rawKey);
  const rows = await ctx.db
    .delete(pluginKv)
    .where(and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, key)))
    .returning({ key: pluginKv.key });
  return rows.length > 0;
}

export interface KvEntry {
  key: string;
  value: unknown;
  expiresAt: string | null;
}

export async function kvList(ctx: Ctx, pluginId: string, prefix: unknown, limit: unknown): Promise<KvEntry[]> {
  const p = typeof prefix === 'string' ? prefix.slice(0, KV_LIMITS.maxKeyLength) : '';
  const n = Math.min(KV_LIMITS.maxList, Math.max(1, Number.isFinite(Number(limit)) && limit !== null ? Math.floor(Number(limit)) : KV_LIMITS.defaultList));
  const rows = await ctx.db
    .select({ key: pluginKv.key, value: pluginKv.value, expiresAt: pluginKv.expiresAt })
    .from(pluginKv)
    .where(and(eq(pluginKv.pluginId, pluginId), notExpired(), p ? sql`starts_with(${pluginKv.key}, ${p})` : undefined))
    .orderBy(asc(pluginKv.key))
    .limit(n);
  return rows.map((r) => ({ key: r.key, value: r.value, expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null }));
}

// ------------------------------------------------------------------ metrics

interface RawSample {
  name?: unknown;
  value?: unknown;
  tags?: unknown;
  kind?: unknown;
  timestamp?: unknown;
}

export async function pluginWriteMetrics(ctx: Ctx, pluginId: string, raw: unknown): Promise<{ accepted: number; rejected: number; errors: string[] }> {
  const list = Array.isArray(raw) ? (raw as RawSample[]) : [];
  if (!list.length) throw invalid('Pass at least one sample');
  if (list.length > METRIC_LIMITS.maxSamples) throw invalid(`At most ${METRIC_LIMITS.maxSamples} samples per call`);
  const now = Date.now();
  const samples = list.map((s, i) => {
    const name = typeof s?.name === 'string' ? s.name : '';
    if (!METRIC_NAME_RE.test(name) || name.length > 200) throw invalid(`Sample ${i}: invalid metric name "${name.slice(0, 80)}" (letters, digits, _ and dots)`);
    const value = Number(s.value);
    if (!Number.isFinite(value)) throw invalid(`Sample ${i} (${name}): the value must be a finite number`);
    const kind = s.kind === undefined || s.kind === null ? 'gauge' : String(s.kind);
    if (!METRIC_KINDS.has(kind)) throw invalid(`Sample ${i} (${name}): kind must be gauge, count, rate or distribution`);
    const tags: Record<string, string> = {};
    const rawTags = s.tags && typeof s.tags === 'object' && !Array.isArray(s.tags) ? Object.entries(s.tags as Record<string, unknown>) : [];
    if (rawTags.length > METRIC_LIMITS.maxTags) throw invalid(`Sample ${i} (${name}): at most ${METRIC_LIMITS.maxTags} tags`);
    for (const [k, v] of rawTags) {
      if (k === 'plugin' || !k) continue;
      tags[k.slice(0, 100)] = v === null || v === undefined ? '' : String(v).slice(0, 200);
    }
    tags.plugin = pluginId;
    const timestamp = s.timestamp === undefined || s.timestamp === null ? now : Number(s.timestamp);
    return { name, kind: kind as 'gauge', value, tags, timestamp: Number.isFinite(timestamp) ? timestamp : now };
  });
  const res = await writeMetrics(ctx, samples);
  return { accepted: res.accepted, rejected: res.rejected, errors: [...(res.errors ?? [])].slice(0, 10) };
}

// ------------------------------------------------------------------ dispatcher

export interface HostApiOptions {
  ctx: Ctx;
  pluginId: string;
  permissions: () => Permissions;
  privateHosts: () => string[];
  /** Named secret values (already unsealed), by declared name. */
  secret: (name: string) => Promise<string | null>;
  /** Counts host calls for the plugin's usage (e.g. http requests). */
  onCall?: (op: string) => void;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The onHost handler of one plugin's sandbox. */
export function createHostApi(o: HostApiOptions): (op: string, args: unknown) => Promise<unknown> {
  const needStorage = () => {
    if (!o.permissions().storage) throw denied(`Plugin ${o.pluginId} has no storage permission (permissions.storage)`);
  };
  return async (op, rawArgs) => {
    const a = asRecord(rawArgs);
    o.onCall?.(op);
    switch (op) {
      case 'http.fetch':
        return pluginFetch(
          { pluginId: o.pluginId, network: o.permissions().network, privateHosts: o.privateHosts() },
          {
            url: String(a.url ?? ''),
            method: String(a.method ?? 'GET'),
            headers: asRecord(a.headers) as Record<string, string>,
            body: typeof a.body === 'string' ? a.body : null,
            timeoutMs: typeof a.timeoutMs === 'number' ? a.timeoutMs : null,
            redirect: a.redirect === 'manual' ? 'manual' : 'follow',
            responseType: a.responseType === 'base64' ? 'base64' : 'text',
          },
        );
      case 'kv.get':
        needStorage();
        return kvGet(o.ctx, o.pluginId, a.key);
      case 'kv.set':
        needStorage();
        return kvSet(o.ctx, o.pluginId, a.key, a.value, a.ttlSeconds);
      case 'kv.delete':
        needStorage();
        return kvDelete(o.ctx, o.pluginId, a.key);
      case 'kv.list':
        needStorage();
        return kvList(o.ctx, o.pluginId, a.prefix, a.limit);
      case 'secrets.get': {
        const name = String(a.name ?? '');
        if (!o.permissions().secrets.includes(name)) throw denied(`Secret "${name.slice(0, 60)}" is not granted to plugin ${o.pluginId}`);
        return o.secret(name);
      }
      case 'metrics.write':
        if (!o.permissions().metrics) throw denied(`Plugin ${o.pluginId} has no metrics permission (permissions.metrics)`);
        return pluginWriteMetrics(o.ctx, o.pluginId, a.samples);
      default:
        throw invalid(`Unknown host call ${String(op).slice(0, 40)}`);
    }
  };
}
