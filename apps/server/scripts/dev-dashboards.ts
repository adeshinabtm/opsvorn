/**
 * Runs Opsvorn with an in-memory database and everything the dashboards area needs to be looked at:
 * 24 hours of real metrics (kept live every 10 s), plausible logs and spans answered through the
 * telemetry query override, a few monitors, SLOs, open alerts, the four dashboard presets and an
 * "Acme production" dashboard that uses every widget type.
 *
 *   pnpm build   # the server serves apps/web/dist
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-dashboards.ts
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 *
 *   PORT  port for the Opsvorn UI/API (default 3996)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { ALL_VALUES, buildWidgets, DASHBOARD_PRESETS, type DashboardInput } from '../src/shared/dashboards';
import type { Point, SeriesResult, TelemetryQuery } from '../src/shared/query';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, writeMetrics } from '../src/telemetry/metrics/store';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type SourceResult } from '../src/telemetry/query';
import type { MetricSample } from '../src/telemetry/types';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LIVE_EVERY_MS = 10_000;

const port = Number(process.env.PORT?.trim() || 3996);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
/** Incidents in the fake data are placed relative to this, so history stays put while it runs. */
const START = Date.now();

// ------------------------------------------------------------------ deterministic noise

/** FNV-1a of a string with a final avalanche (so neighbouring keys differ), as a number in [0, 1). */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const hex = (s: string, length: number) => {
  let out = '';
  for (let i = 0; out.length < length; i++) out += Math.floor(hash(`${s}:${i}`) * 0xffffffff).toString(16).padStart(8, '0');
  return out.slice(0, length);
};
/** ±`amount` around 1, stable for a key. */
const jitter = (key: string, amount: number) => 1 + (hash(key) * 2 - 1) * amount;
/** Rounds to a whole count up or down at random, so small rates still add up to the right totals. */
const dither = (v: number, key: string) => Math.floor(v + hash(`dither:${key}`));
/** Daily traffic curve: quiet at night, busy in the afternoon (0.6 – 1.4). */
const diurnal = (t: number) => 1 + 0.4 * Math.sin(((t % DAY) / DAY) * 2 * Math.PI - Math.PI / 2);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const within = (t: number, fromAgo: number, toAgo: number) => t >= START - fromAgo && t < START - toAgo;

// ------------------------------------------------------------------ the fake estate

interface Service {
  resources: string[];
  /** Requests per minute in prod at the daily average. */
  rate: number;
  /** Median latency in ms. */
  latency: number;
  errorRate: number;
  hosts: string[];
}

const SERVICES: Record<string, Service> = {
  storefront: { resources: ['GET /', 'GET /products/:id', 'GET /cart', 'POST /cart/items'], rate: 900, latency: 85, errorRate: 0.004, hosts: ['web-1', 'web-2', 'web-3'] },
  checkout: { resources: ['POST /api/checkout', 'GET /api/checkout/:id', 'POST /api/checkout/:id/confirm'], rate: 240, latency: 140, errorRate: 0.008, hosts: ['web-1', 'web-2'] },
  payments: { resources: ['POST /v1/charges', 'POST /v1/refunds', 'GET /v1/charges/:id'], rate: 160, latency: 320, errorRate: 0.02, hosts: ['web-3'] },
  search: { resources: ['GET /api/search', 'GET /api/suggest'], rate: 520, latency: 180, errorRate: 0.006, hosts: ['web-2'] },
  auth: { resources: ['POST /login', 'POST /token/refresh', 'GET /me'], rate: 380, latency: 60, errorRate: 0.002, hosts: ['web-1'] },
};
const SERVICE_NAMES = Object.keys(SERVICES);
const ENVS = { prod: 1, staging: 0.08 } as const;
type Env = keyof typeof ENVS;
const STAGING_HOSTS = ['web-staging-1'];
const RESOURCE_SHARES = [0.45, 0.25, 0.18, 0.12];

/** Payments has a bad half hour (errors and latency up), and search is slow for a while. */
function errorRateAt(service: string, t: number): number {
  const s = SERVICES[service]!;
  if (service === 'payments' && within(t, 50 * MINUTE, 20 * MINUTE)) return 0.11;
  if (service === 'payments' && within(t, 7 * HOUR, 6.5 * HOUR)) return 0.06;
  return s.errorRate;
}
function latencyAt(service: string, t: number): number {
  const s = SERVICES[service]!;
  let f = 1 + 0.15 * Math.sin(((t % DAY) / DAY) * 2 * Math.PI);
  if (service === 'payments' && within(t, 50 * MINUTE, 20 * MINUTE)) f *= 2.4;
  if (service === 'search' && within(t, 3 * HOUR, 2 * HOUR)) f *= 1.8;
  return s.latency * f;
}

const GIB = 1024 ** 3;
const HOSTS = [
  { host: 'web-1', env: 'prod', role: 'web', cpu: 41, mem: 5.4e9, ram: 8 * GIB, load: 1.7, disk: 58 },
  { host: 'web-2', env: 'prod', role: 'web', cpu: 36, mem: 5.1e9, ram: 8 * GIB, load: 1.4, disk: 61 },
  { host: 'web-3', env: 'prod', role: 'web', cpu: 68, mem: 6.6e9, ram: 8 * GIB, load: 3.2, disk: 64 },
  { host: 'db-1', env: 'prod', role: 'db', cpu: 52, mem: 27.5e9, ram: 32 * GIB, load: 2.9, disk: 86 },
  { host: 'web-staging-1', env: 'staging', role: 'web', cpu: 12, mem: 2.2e9, ram: 4 * GIB, load: 0.4, disk: 41 },
  { host: 'db-staging-1', env: 'staging', role: 'db', cpu: 9, mem: 7.8e9, ram: 16 * GIB, load: 0.3, disk: 47 },
] as const;

const SYNTHETICS = [
  { monitor: 'storefront-home', name: 'Storefront home page', duration: 110, availability: 0.999 },
  { monitor: 'checkout-api', name: 'Checkout API health', duration: 75, availability: 0.998 },
  { monitor: 'search-api', name: 'Search API', duration: 520, availability: 0.995 },
  { monitor: 'payments-api', name: 'Payments API', duration: 1100, availability: 0.93 },
  { monitor: 'auth-login', name: 'Login page', duration: 95, availability: 1 },
] as const;

// ------------------------------------------------------------------ metrics

/** All metric samples for one moment; `intervalMs` sizes the request counts. */
function metricSamples(t: number, intervalMs: number): MetricSample[] {
  const out: MetricSample[] = [];
  const minuteKey = Math.floor(t / 10_000);
  for (const h of HOSTS) {
    const tags = { env: h.env, role: h.role };
    const busy = h.env === 'prod' ? diurnal(t) : 1;
    const spike = h.host === 'web-3' && within(t, 50 * MINUTE, 20 * MINUTE) ? 1.35 : 1;
    const cpu = clamp(h.cpu * busy * spike * jitter(`cpu:${h.host}:${minuteKey}`, 0.12), 1, 99);
    const mem = h.mem * (0.94 + 0.06 * busy) * jitter(`mem:${h.host}:${minuteKey}`, 0.015);
    const load = h.load * busy * spike * jitter(`load:${h.host}:${minuteKey}`, 0.2);
    // disks fill up slowly over the day
    const disk = clamp(h.disk + ((t - (START - DAY)) / DAY) * 3 + (hash(`disk:${h.host}:${Math.floor(t / HOUR)}`) - 0.5) * 0.4, 1, 99.5);
    out.push(
      { name: 'system.cpu.user', kind: 'gauge', timestamp: t, value: round(cpu, 2), tags, host: h.host, unit: 'percent' },
      { name: 'system.mem.used', kind: 'gauge', timestamp: t, value: Math.round(mem), tags, host: h.host, unit: 'byte' },
      { name: 'system.mem.total', kind: 'gauge', timestamp: t, value: h.ram, tags, host: h.host, unit: 'byte' },
      { name: 'system.load.1', kind: 'gauge', timestamp: t, value: round(load, 2), tags, host: h.host },
      { name: 'system.disk.used', kind: 'gauge', timestamp: t, value: round(disk, 2), tags, host: h.host, unit: 'percent' },
    );
  }
  for (const service of SERVICE_NAMES) {
    for (const env of Object.keys(ENVS) as Env[]) {
      const perMinute = SERVICES[service]!.rate * ENVS[env] * (env === 'prod' ? diurnal(t) : 1);
      const total = perMinute * (intervalMs / MINUTE) * jitter(`req:${service}:${env}:${minuteKey}`, 0.1);
      const errors = errorRateAt(service, t);
      const statuses = { '2xx': 1 - errors - 0.025, '4xx': 0.025, '5xx': errors };
      for (const [status, share] of Object.entries(statuses)) {
        out.push({ name: 'http.requests', kind: 'count', timestamp: t, value: dither(total * share, `req:${service}:${env}:${status}:${t}`), tags: { service, env, status } });
      }
    }
  }
  for (const s of SYNTHETICS) {
    const slot = Math.floor(t / 30_000);
    const down = s.monitor === 'payments-api' && within(t, 45 * MINUTE, 25 * MINUTE);
    const up = down ? 0 : hash(`up:${s.monitor}:${slot}`) < s.availability ? 1 : 0;
    const slow = s.monitor === 'search-api' && within(t, 3 * HOUR, 2 * HOUR) ? 1.7 : 1;
    const duration = s.duration * slow * (up ? 1 : 2.5) * jitter(`dur:${s.monitor}:${slot}`, 0.18);
    const tags = { monitor: s.monitor, env: 'prod' };
    out.push(
      { name: 'synthetics.check.up', kind: 'gauge', timestamp: t, value: up, tags },
      { name: 'synthetics.check.duration', kind: 'gauge', timestamp: t, value: Math.round(duration), tags, unit: 'millisecond' },
    );
  }
  return out;
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

// ------------------------------------------------------------------ logs and spans (fake)

/** One aggregatable slice of the fake traffic: every combination of the tags queries can use. */
interface Slice {
  tags: Record<string, string>;
  service: string;
  /** Share of the service's request rate. */
  share: number;
  error: boolean;
}

function spanSlices(): Slice[] {
  const out: Slice[] = [];
  for (const [service, s] of Object.entries(SERVICES))
    for (const env of Object.keys(ENVS) as Env[])
      s.resources.forEach((resource, i) => {
        const weight = (RESOURCE_SHARES[i] ?? 0.1) / RESOURCE_SHARES.slice(0, s.resources.length).reduce((a, b) => a + b, 0);
        const hostList = env === 'prod' ? s.hosts : STAGING_HOSTS;
        for (const h of hostList)
          for (const error of [false, true])
            out.push({
              service,
              share: (weight * ENVS[env]) / hostList.length,
              error,
              tags: {
                service,
                env,
                resource,
                resource_name: resource,
                host: h,
                status: error ? 'error' : 'ok',
                '@http.method': resource.split(' ')[0]!,
                '@http.status_code': error ? (hash(resource) < 0.5 ? '500' : '503') : resource.startsWith('POST') ? '201' : '200',
                version: env === 'prod' ? 'v2.14.0' : 'v2.15.0-rc.1',
              },
            });
      });
  return out;
}

const LOG_STATUSES = [
  ['info', 1.6],
  ['warn', 0.09],
  ['debug', 0.05],
] as const;

function logSlices(): Slice[] {
  const out: Slice[] = [];
  for (const [service, s] of Object.entries(SERVICES))
    for (const env of Object.keys(ENVS) as Env[]) {
      const hostList = env === 'prod' ? s.hosts : STAGING_HOSTS;
      for (const h of hostList) {
        const base = { service, env, host: h, source: service === 'storefront' ? 'nginx' : 'nodejs', version: env === 'prod' ? 'v2.14.0' : 'v2.15.0-rc.1' };
        for (const [status, perRequest] of LOG_STATUSES)
          out.push({ service, share: (perRequest * ENVS[env]) / hostList.length, error: false, tags: { ...base, status } });
        // error lines follow the service's error rate (one per failed request, plus a few)
        out.push({ service, share: ENVS[env] / hostList.length, error: true, tags: { ...base, status: 'error' } });
      }
    }
  return out;
}

const SPAN_SLICES = spanSlices();
const LOG_SLICES = logSlices();

interface Term {
  key: string;
  value: string;
  negate: boolean;
}

/** Just enough of the search syntax for the fixtures: `key:value`, `-key:value`, `NOT key:value`, `*` suffixes and free text. */
function parseSearch(query: string): { terms: Term[]; text: string[] } {
  const terms: Term[] = [];
  const text: string[] = [];
  const tokens = query.match(/-?(?:@?[\w.]+:)?(?:"[^"]*"|\S+)/g) ?? [];
  let negateNext = false;
  for (const raw of tokens) {
    if (raw === 'NOT') {
      negateNext = true;
      continue;
    }
    if (raw === 'AND' || raw === 'OR' || raw === '(' || raw === ')') continue;
    const negate = negateNext || raw.startsWith('-');
    negateNext = false;
    const tok = raw.replace(/^-/, '').replace(/[()]/g, '');
    const m = /^(@?[\w.]+):(.*)$/.exec(tok);
    if (m) terms.push({ key: m[1]!, value: m[2]!.replace(/^"|"$/g, ''), negate });
    else if (tok && tok !== '*') text.push(tok.replace(/^"|"$/g, '').toLowerCase());
  }
  return { terms, text };
}

function termMatches(tags: Record<string, string>, t: Term): boolean {
  if (t.value === '*' || t.value === '') return !t.negate;
  const actual = tags[t.key];
  const hit = actual !== undefined && (t.value.endsWith('*') ? actual.startsWith(t.value.slice(0, -1)) : actual === t.value);
  return t.negate ? !hit : hit;
}

const PERCENTILE: Record<string, number> = { min: 0.25, p50: 1, avg: 1.18, p75: 1.35, p90: 1.75, p95: 2.15, p99: 3.4, max: 5.2 };

/** Answers a logs or spans query from the fake traffic model (honouring filters, groupBy, measure and limit). */
function fakeQuery(q: TelemetryQuery, range: QueryRange): SourceResult {
  const slices = (q.source === 'spans' ? SPAN_SLICES : LOG_SLICES).filter((s) => parseSearch(q.query).terms.every((t) => termMatches(s.tags, t)));
  const groupBy = q.groupBy ?? [];
  const groups = new Map<string, { group: Record<string, string>; members: Slice[] }>();
  for (const s of slices) {
    const group = Object.fromEntries(groupBy.map((k) => [k, s.tags[k] ?? 'n/a']));
    const key = JSON.stringify(group);
    const g = groups.get(key) ?? { group, members: [] };
    g.members.push(s);
    groups.set(key, g);
  }
  const agg = q.measure?.agg ?? 'count';
  const series: Array<SeriesResult & { total: number }> = [];
  for (const [key, g] of groups) {
    const points: Point[] = [];
    let total = 0;
    for (let t = range.from; t < range.to; t += range.step) {
      const minutes = range.step / MINUTE;
      let count = 0;
      let errors = 0;
      let latencyWeighted = 0;
      for (const s of g.members) {
        const svc = SERVICES[s.service]!;
        const env = s.tags.env === 'staging' ? 1 : diurnal(t);
        const errorRate = errorRateAt(s.service, t);
        let n: number;
        if (q.source === 'spans') n = svc.rate * s.share * env * minutes * (s.error ? errorRate : 1 - errorRate);
        else n = svc.rate * s.share * env * minutes * (s.error ? errorRate * 1.4 + 0.002 : 1);
        n *= jitter(`${key}:${s.tags.host}:${s.tags.resource ?? s.tags.status}:${t}`, 0.12);
        count += n;
        if (s.error) errors += n;
        const resourceIndex = svc.resources.indexOf(s.tags.resource ?? '');
        latencyWeighted += n * latencyAt(s.service, t) * (1 + Math.max(0, resourceIndex) * 0.35) * (s.error ? 1.6 : 1);
      }
      let value: number | null;
      if (agg === 'count') value = dither(count, `n:${key}:${t}`);
      else if (agg === 'error_rate') value = count > 0 ? round((errors / count) * 100, 3) : null;
      else if (agg === 'cardinality') value = count > 0 ? Math.round(Math.sqrt(count) * 3) : 0;
      else if (count < 0.5) value = null;
      else {
        const avg = latencyWeighted / count;
        value = agg === 'sum' ? Math.round(avg * count) : round(avg * (PERCENTILE[agg] ?? 1) * jitter(`${key}:${agg}:${t}`, 0.08), 1);
      }
      if (value !== null) total += agg === 'count' || agg === 'sum' ? value : count;
      points.push([t, value]);
    }
    series.push({ group: g.group, label: groupBy.length ? groupBy.map((k) => `${k}:${g.group[k]}`).join(', ') : q.query || '*', points, total, ...(agg !== 'count' && agg !== 'error_rate' && agg !== 'cardinality' ? { unit: 'millisecond' } : {}) });
  }
  series.sort((a, b) => b.total - a.total);
  return { series: series.slice(0, q.limit ?? 10).map(({ total: _total, ...s }) => s), warnings: [] };
}

const MESSAGES: Record<string, Record<string, string[]>> = {
  storefront: {
    info: ['GET /products/{id} 200 in {ms}ms', 'GET / 200 in {ms}ms (cache hit)', 'POST /cart/items 201 in {ms}ms'],
    warn: ['Slow render of /products/{id}: {ms}ms', 'Image CDN returned 404 for /img/{id}.webp'],
    error: ['GET /cart 502 in {ms}ms: upstream checkout unavailable', 'Template error rendering /products/{id}: undefined price'],
    debug: ['Cache miss for product:{id}'],
  },
  checkout: {
    info: ['Order {id} created ({items} items)', 'POST /api/checkout 201 in {ms}ms'],
    warn: ['Retrying inventory reservation for order {id} (attempt 2)'],
    error: ['Checkout {id} failed: payment authorization timed out after {ms}ms', 'Inventory reservation failed for order {id}: lock timeout'],
    debug: ['Tax calculated for order {id}'],
  },
  payments: {
    info: ['Charge {id} authorized in {ms}ms', 'Refund {id} accepted'],
    warn: ['Provider latency above 800ms for charge {id}'],
    error: ['Charge {id} failed: card_declined (provider=stripe)', 'Upstream connect error or disconnect/reset before headers (provider=adyen)', 'Charge {id} failed: provider returned 503 after {ms}ms'],
    debug: ['Idempotency key reused for charge {id}'],
  },
  search: {
    info: ['GET /api/search 200 in {ms}ms ({items} results)', 'Suggest index refreshed'],
    warn: ['Slow query: "{q}" took {ms}ms'],
    error: ['Search backend timeout after {ms}ms for "{q}"'],
    debug: ['Query plan for "{q}" used index products_v7'],
  },
  auth: {
    info: ['User {id} signed in', 'Token refreshed for user {id}'],
    warn: ['5 failed sign-in attempts for user {id}'],
    error: ['Session store unavailable: connection refused (redis:6379)'],
    debug: ['JWKS cache refreshed'],
  },
};
const WORDS = ['trail runners', 'rain shell', 'daypack', 'socks', 'headlamp', 'tent'];

/** A log line for a 1-second slot (some slots are empty); stable for a slot. */
function logAt(slot: number) {
  const r = hash(`log:${slot}`);
  if (r > 0.75) return null;
  const t = slot * 1000 + Math.floor(hash(`ms:${slot}`) * 1000);
  const weights = SERVICE_NAMES.map((s) => SERVICES[s]!.rate);
  let pick = hash(`svc:${slot}`) * weights.reduce((a, b) => a + b, 0);
  let service = SERVICE_NAMES[0]!;
  for (const [i, w] of weights.entries()) {
    if ((pick -= w) < 0) {
      service = SERVICE_NAMES[i]!;
      break;
    }
  }
  const env: Env = hash(`env:${slot}`) < 0.08 ? 'staging' : 'prod';
  const e = hash(`status:${slot}`);
  const errorShare = clamp(errorRateAt(service, t) * 6, 0.01, 0.6);
  const status = e < errorShare ? 'error' : e < errorShare + 0.09 ? 'warn' : e < errorShare + 0.13 ? 'debug' : 'info';
  const svc = SERVICES[service]!;
  const hosts = env === 'prod' ? svc.hosts : STAGING_HOSTS;
  const hostName = hosts[Math.floor(hash(`host:${slot}`) * hosts.length)]!;
  const templates = MESSAGES[service]![status]!;
  const template = templates[Math.floor(hash(`tpl:${slot}`) * templates.length)]!;
  const ms = Math.round(latencyAt(service, t) * (status === 'error' ? 6 : 1) * jitter(`lat:${slot}`, 0.5));
  const message = template
    .replace('{id}', hex(`id:${slot}`, 8))
    .replace('{ms}', String(ms))
    .replace('{items}', String(1 + Math.floor(hash(`items:${slot}`) * 30)))
    .replace('{q}', WORDS[Math.floor(hash(`q:${slot}`) * WORDS.length)]!);
  const traced = status !== 'debug';
  return {
    id: `log-${slot}`,
    timestamp: new Date(t).toISOString(),
    status,
    service,
    host: hostName,
    source: service === 'storefront' ? 'nginx' : 'nodejs',
    env,
    message,
    attributes: { duration_ms: ms, http: { status_code: status === 'error' ? 503 : 200 }, version: env === 'prod' ? 'v2.14.0' : 'v2.15.0-rc.1' },
    tags: [`env:${env}`, `service:${service}`, `version:${env === 'prod' ? 'v2.14.0' : 'v2.15.0-rc.1'}`],
    traceId: traced ? hex(`trace:${slot}`, 32) : null,
    spanId: traced ? hex(`span:${slot}`, 16) : null,
  };
}

/** Stand-in for the logs team's `POST /logs/search` until it exists. */
function fakeLogSearch(body: Json) {
  const now = Date.now();
  const to = Math.min(Number(body.to) || now, now);
  const from = Math.max(Number(body.from) || to - HOUR, to - 30 * DAY);
  const limit = clamp(Math.floor(Number(body.limit) || 50), 1, 500);
  const { terms, text } = parseSearch(typeof body.query === 'string' ? body.query : '');
  const logs: Array<NonNullable<ReturnType<typeof logAt>>> = [];
  const first = Math.floor(from / 1000);
  const last = Math.floor((to - 1) / 1000);
  const asc = body.sort === 'asc';
  for (let i = 0; i < 200_000 && logs.length < limit; i++) {
    const slot = asc ? first + i : last - i;
    if (slot < first || slot > last) break;
    const entry = logAt(slot);
    if (!entry) continue;
    const ts = Date.parse(entry.timestamp);
    if (ts < from || ts >= to) continue;
    const tags: Record<string, string> = { service: entry.service, env: entry.env, host: entry.host, status: entry.status, source: entry.source };
    if (!terms.every((t) => termMatches(tags, t))) continue;
    if (!text.every((w) => entry.message.toLowerCase().includes(w))) continue;
    logs.push(entry);
  }
  return { logs, nextCursor: null };
}

// ------------------------------------------------------------------ a tiny target for the monitors

const target = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://target.local');
  const reply = (status: number, body: unknown, delay: number) =>
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    }, delay);
  switch (url.pathname) {
    case '/':
    case '/login':
      return reply(200, { ok: true }, 40 + Math.random() * 60);
    case '/api/health':
      return reply(200, { status: 'ok' }, 30 + Math.random() * 40);
    case '/api/search':
      return reply(200, { results: 24 }, 450 + Math.random() * 150);
    case '/api/payments/health':
      return reply(503, { status: 'degraded', provider: 'timeout' }, 200 + Math.random() * 300);
    default:
      return reply(404, { error: 'not found' }, 5);
  }
});
await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

setTelemetryQueryOverride((c, q, range) => (q.source === 'metrics' ? queryStores(c, q, range) : Promise.resolve(fakeQuery(q, range))));
// Routes can only be added before the first request, which readies the app.
if (!app.hasRoute({ method: 'POST', url: '/api/v1/logs/search' })) app.post('/api/v1/logs/search', async (req) => fakeLogSearch((req.body ?? {}) as Json));

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

async function backfillMetrics() {
  const now = Date.now();
  const startedAt = Date.now();
  let batch: MetricSample[] = [];
  let accepted = 0;
  // Each sample counts the traffic since the one before it: minutes for most of the day, then the live
  // interval for the last ten minutes, so the live samples carry on without a step where they take over.
  let prev = now - DAY - MINUTE;
  for (let t = now - DAY; t <= now; t += now - t <= 10 * MINUTE ? LIVE_EVERY_MS : MINUTE) {
    batch.push(...metricSamples(t, t - prev));
    prev = t;
    if (batch.length >= 5000) {
      accepted += (await ingestMetrics(ctx, batch, { maxPastMs: DAY + HOUR })).accepted;
      batch = [];
    }
  }
  if (batch.length) accepted += (await ingestMetrics(ctx, batch, { maxPastMs: DAY + HOUR })).accepted;
  // Roll up now so day-long ranges are quick from the first page view.
  for (;;) if ((await computeMetricRollups(ctx, { maxWindows: 1000 })).windows < 1000) break;
  return { accepted, seconds: round((Date.now() - startedAt) / 1000, 1), until: now };
}

async function seed() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;

  const service = (name: string, description: string) => api('POST', '/services', { name, description });
  const storefront = await service('Storefront', 'The public web shop.');
  const checkout = await service('Checkout', 'Cart, checkout and order confirmation.');
  const payments = await service('Payments', 'Card payments through external providers.');
  const search = await service('Search', 'Product search and suggestions.');

  const monitor = (body: Json) => api('POST', '/monitors', { type: 'http', intervalSeconds: 30, ...body });
  const monitors = {
    storefront: await monitor({ name: 'Storefront home page', serviceId: storefront.id, severity: 'high', tags: ['storefront', 'prod'], config: { url: `${targetUrl}/` } }),
    checkout: await monitor({ name: 'Checkout API health', serviceId: checkout.id, severity: 'critical', tags: ['checkout', 'prod'], config: { url: `${targetUrl}/api/health` } }),
    search: await monitor({ name: 'Search API', serviceId: search.id, degradedThresholdMs: 400, tags: ['search', 'prod'], config: { url: `${targetUrl}/api/search` } }),
    payments: await monitor({ name: 'Payments API', serviceId: payments.id, severity: 'critical', tags: ['payments', 'prod'], config: { url: `${targetUrl}/api/payments/health` } }),
    login: await monitor({ name: 'Login page', serviceId: storefront.id, tags: ['auth', 'prod'], config: { url: `${targetUrl}/login` } }),
  };
  const slo = await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [monitors.checkout.id, monitors.storefront.id], target: 99.9, windowDays: 30, serviceId: checkout.id });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [monitors.payments.id], target: 99.5, windowDays: 30, serviceId: payments.id });

  await api('POST', '/alerts', { serviceId: payments.id, summary: 'Payments error rate above 5% (card authorizations failing)', severity: 'critical' });
  const latency = await api('POST', '/alerts', { serviceId: search.id, summary: 'Search p95 latency above 500 ms', severity: 'warning' });
  await api('POST', `/alerts/${latency.id}/ack`);
  await api('POST', '/alerts', { serviceId: storefront.id, summary: 'Disk 88% full on db-1', severity: 'high' });

  for (const preset of DASHBOARD_PRESETS) await api('POST', '/dashboards', preset.build());
  await api('POST', '/dashboards', acmeProduction(slo.id));
}

/** A custom dashboard that uses every widget type. */
function acmeProduction(sloId: string): DashboardInput {
  const svc = 'service:$service env:$env';
  return {
    title: 'Acme production',
    description: 'Traffic, errors and latency across the shop, with the monitors, SLOs and alerts that page us.',
    tags: ['prod', 'overview', 'on-call'],
    defaultRange: '4h',
    variables: [
      { name: 'env', tag: 'env', source: 'metrics', metric: 'system.cpu.user', default: 'prod' },
      { name: 'service', tag: 'service', source: 'spans', default: ALL_VALUES },
    ],
    widgets: buildWidgets([
      {
        type: 'note',
        title: '',
        layout: [0, 0, 4, 4],
        options: {
          color: 'blue',
          text: '### Acme production\nOne screen for the shop. **On call**: Platform primary, then payments.\n\n- [Runbooks](https://wiki.example.com/runbooks)\n- [Status page](/status-pages)\n- Click a service in a top list to filter everything by it.',
        },
      },
      { type: 'query_value', title: 'Requests', layout: [4, 0, 2, 4], options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:http.requests{env:$env,service:$service}' }], reducer: 'sum', precision: 0, sparkline: true } },
      {
        type: 'query_value',
        title: '5xx rate',
        layout: [6, 0, 2, 4],
        options: {
          queries: [
            { name: 'a', source: 'metrics', query: 'sum:http.requests{env:$env,service:$service,status:5xx}', hidden: true },
            { name: 'b', source: 'metrics', query: 'sum:http.requests{env:$env,service:$service}', hidden: true },
          ],
          formulas: [{ formula: 'a / b * 100', alias: '5xx rate' }],
          reducer: 'sum',
          unit: 'percent',
          precision: 2,
          conditionalFormats: [
            { comparator: '>', value: 2, color: 'red' },
            { comparator: '>', value: 0.5, color: 'amber' },
            { comparator: '<=', value: 0.5, color: 'green' },
          ],
        },
      },
      {
        type: 'query_value',
        title: 'CPU (avg)',
        layout: [8, 0, 2, 4],
        options: {
          queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:$env}' }],
          unit: 'percent',
          precision: 1,
          conditionalFormats: [
            { comparator: '>', value: 80, color: 'red' },
            { comparator: '>', value: 60, color: 'amber' },
            { comparator: '<=', value: 60, color: 'green' },
          ],
        },
      },
      {
        type: 'query_value',
        title: 'p95 latency',
        layout: [10, 0, 2, 4],
        options: { queries: [{ name: 'a', source: 'spans', query: svc, measure: { agg: 'p95', field: '@duration' }, entryOnly: true }], unit: 'millisecond', precision: 0 },
      },
      {
        type: 'timeseries',
        title: 'Requests by service',
        layout: [0, 4, 8, 6],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:http.requests{env:$env,service:$service} by {service}' }], display: 'bars', stacked: true },
      },
      {
        type: 'toplist',
        title: 'Busiest services (spans)',
        layout: [8, 4, 4, 6],
        options: { queries: [{ name: 'a', source: 'spans', query: 'env:$env', measure: { agg: 'count' }, groupBy: ['service'], entryOnly: true }], reducer: 'sum', limit: 10 },
      },
      {
        type: 'timeseries',
        title: 'CPU by host',
        layout: [0, 10, 6, 6],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:$env} by {host}' }], unit: 'percent', markers: [{ value: 80, label: 'Hot', color: 'red' }] },
      },
      {
        type: 'table',
        title: 'Endpoints',
        layout: [6, 10, 6, 6],
        options: {
          queries: [
            { name: 'a', source: 'spans', query: svc, measure: { agg: 'count' }, groupBy: ['resource'], limit: 50, entryOnly: true },
            { name: 'b', source: 'spans', query: `${svc} status:error`, measure: { agg: 'count' }, groupBy: ['resource'], limit: 50, entryOnly: true },
            { name: 'c', source: 'spans', query: svc, measure: { agg: 'p95', field: '@duration' }, groupBy: ['resource'], limit: 50, entryOnly: true },
          ],
          formulas: [{ formula: 'b / a * 100', alias: 'Error %' }],
          reducer: 'sum',
          reducers: { c: 'avg' },
          sort: { by: 'a', order: 'desc' },
          aliases: { a: 'Hits', b: 'Errors', c: 'p95 (ms)', f1: 'Error %' },
        },
      },
      { type: 'monitor_summary', title: 'Monitors', layout: [0, 16, 4, 6], options: { display: 'both' } },
      { type: 'slo', title: 'Checkout availability', layout: [4, 16, 4, 6], options: { sloId } },
      { type: 'alert_list', title: 'Open alerts', layout: [8, 16, 4, 6], options: { status: 'open', limit: 10 } },
      { type: 'log_stream', title: 'Errors', layout: [0, 22, 12, 7], options: { query: `status:error ${svc}`, columns: ['service', 'host'], limit: 100 } },
    ]),
  };
}

// ------------------------------------------------------------------ run

let backfill: Awaited<ReturnType<typeof backfillMetrics>>;
try {
  await seed();
  backfill = await backfillMetrics();
} catch (err) {
  console.error(`Could not seed the dashboards dev data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Pick another with PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(1);
}
await opsvorn.start();

let writing = false;
// The first live write also covers the start-up time since the backfill ended.
let writtenUntil = backfill.until;
const live = setInterval(() => {
  if (writing) return;
  writing = true;
  const t = Date.now();
  const samples = metricSamples(t, t - writtenUntil);
  writtenUntil = t;
  writeMetrics(ctx, samples)
    .catch((err: unknown) => console.error(`Writing live metrics failed: ${errorMessage(err)}`))
    .finally(() => {
      writing = false;
    });
}, LIVE_EVERY_MS);

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn dashboards dev server is running at ${baseUrl}/dashboards

  Sign in:   ${EMAIL} / ${PASSWORD}
  Metrics:   ${backfill.accepted.toLocaleString('en-US')} samples backfilled in ${backfill.seconds}s, live every ${LIVE_EVERY_MS / 1000}s
  Logs/APM:  answered by fixtures (see fakeQuery in this script)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  clearInterval(live);
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
