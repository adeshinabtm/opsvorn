/**
 * Runs Opsvorn in memory with synthetic telemetry for working on query monitors:
 *
 *   PORT=3995 pnpm --filter @opsvorn/server exec tsx scripts/dev-monitors.ts
 *
 * - 24 hours of metrics written to the real metrics store (CPU, load and disk by host, request counts
 *   and a latency distribution by service, queue depths), plus a live point every 10 seconds;
 * - logs and spans answered by a synthetic query override (their stores are not built yet), and a
 *   fake error-tracking issue provider;
 * - an on-call schedule, an escalation policy and services, so monitor alerts page someone;
 * - one monitor for every type and detection mode. Recurring incidents are timed from the start, so
 *   for the first ~25 minutes most of them are alerting (a CPU spike on web-3, a checkout error and
 *   latency incident, a payments error-log spike, a drop in search traffic, a filling disk on db-1,
 *   a load outlier on web-2 and a brand-new checkout error); they recover and recur later on.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 3995)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { setErrorIssueProvider, type ErrorIssue, type ErrorIssueProvider } from '../src/engine/querymonitor';
import { badRequest, errorMessage } from '../src/lib/util';
import { groupKey, groupLabel, type Point, type SeriesResult, type TelemetryQuery } from '../src/shared/query';
import { compileSearchMatcher, tryParseSearch } from '../src/shared/search';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type QueryRunner, type SourceResult } from '../src/telemetry/query';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The metrics store's raw bucket: live points are written once per bucket. */
const BUCKET = 10 * SECOND;

const port = Number(process.env.PORT?.trim() || 3995);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

/** Every synthetic signal is a function of time anchored here (the start, on a bucket boundary). */
const T0 = Math.floor(Date.now() / BUCKET) * BUCKET;
/** Logs and spans exist from a week before the start. */
const EVENTS_START = T0 - 7 * DAY;

// ------------------------------------------------------------------ deterministic noise

function seedOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Uniform in [0, 1) for (seed, index): the same bucket always gets the same noise, whoever asks. */
function uniform(seed: number, index: number): number {
  let h = (Math.imul(seed, 0x9e3779b1) ^ (index >>> 0)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ Math.floor(index / 4_294_967_296), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4_294_967_296;
}

/** Standard normal (Box–Muller over two deterministic uniforms). */
function gauss(seed: number, index: number): number {
  const u = Math.max(uniform(seed, index * 2), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * uniform(seed, index * 2 + 1));
}

/** A Poisson-distributed count with mean `lambda`. */
function poisson(lambda: number, seed: number, index: number): number {
  if (!(lambda > 0)) return 0;
  if (lambda >= 40) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(seed, index)));
  const u = uniform(seed, index);
  let k = 0;
  let p = Math.exp(-lambda);
  let cdf = p;
  while (u > cdf && k < 200) {
    k++;
    p *= lambda / k;
    cdf += p;
  }
  return k;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;

// ------------------------------------------------------------------ the synthetic world

const RAMP = 90 * SECOND;
/** 0–1 level of an episode lasting `length` that recurs every `period`; the start is `into` one. */
function episode(t: number, period: number, length: number, into: number): number {
  const phase = (((t - (T0 - into)) % period) + period) % period;
  if (phase >= length) return 0;
  return Math.min(1, phase / RAMP, (length - phase) / RAMP);
}
const cpuSpike = (t: number) => episode(t, 90 * MINUTE, 45 * MINUTE, 8 * MINUTE);
const checkoutIncident = (t: number) => episode(t, 3 * HOUR, 75 * MINUTE, 10 * MINUTE);
const paymentsSpike = (t: number) => episode(t, 2 * HOUR, 45 * MINUTE, 8 * MINUTE);
const searchDrop = (t: number) => episode(t, 6 * HOUR, 50 * MINUTE, 12 * MINUTE);
/** Web traffic peaks mid-afternoon UTC. Returns −1…1. */
const dayCycle = (t: number) => Math.sin((2 * Math.PI * (t / HOUR - 9)) / 24);
const hourCycle = (t: number) => Math.sin((2 * Math.PI * t) / HOUR);

interface HostSpec {
  name: string;
  role: string;
  cpu: number;
  /** CPU swing over the day. */
  swing: number;
  load: number;
  /** Disk use at the start (%) and its growth per hour. */
  disk: number;
  diskPerHour: number;
}

const HOSTS: HostSpec[] = [
  { name: 'web-1', role: 'web', cpu: 38, swing: 8, load: 2.0, disk: 41, diskPerHour: 0.02 },
  { name: 'web-2', role: 'web', cpu: 41, swing: 8, load: 2.05, disk: 47, diskPerHour: 0.03 },
  { name: 'web-3', role: 'web', cpu: 36, swing: 8, load: 1.95, disk: 39, diskPerHour: 0.02 },
  { name: 'web-4', role: 'web', cpu: 40, swing: 8, load: 2.0, disk: 44, diskPerHour: 0.02 },
  { name: 'api-1', role: 'api', cpu: 52, swing: 6, load: 3.1, disk: 58, diskPerHour: 0.05 },
  { name: 'api-2', role: 'api', cpu: 77, swing: 2, load: 3.4, disk: 61, diskPerHour: 0.05 },
  { name: 'db-1', role: 'db', cpu: 46, swing: 5, load: 2.6, disk: 88, diskPerHour: 0.45 },
  { name: 'worker-1', role: 'worker', cpu: 58, swing: 6, load: 2.8, disk: 82, diskPerHour: 0.35 },
];

function cpuAt(h: HostSpec, t: number): number {
  const seed = seedOf(`cpu|${h.name}`);
  const i = t / BUCKET;
  let v = h.cpu + h.swing * dayCycle(t) + 2 * Math.sin((2 * Math.PI * t) / (37 * MINUTE) + (seed % 7)) + 1.5 * gauss(seed, i);
  if (h.name === 'web-3') {
    const e = cpuSpike(t);
    v = v * (1 - e) + e * (95.5 + 1.2 * gauss(seed + 1, i));
  }
  return clamp(v, 0, 100);
}

/** web-2 drifted away from the other web hosts over the 2 hours before the start. */
const web2Drift = (t: number) => 2.4 * clamp((t - (T0 - 2 * HOUR)) / (90 * MINUTE), 0, 1);

function loadAt(h: HostSpec, t: number): number {
  const seed = seedOf(`load|${h.name}`);
  const v = h.load * (1 + 0.1 * dayCycle(t)) + 0.08 * Math.sin((2 * Math.PI * t) / (23 * MINUTE) + (seed % 5)) + 0.06 * gauss(seed, t / BUCKET);
  return Math.max(0, v + (h.name === 'web-2' ? web2Drift(t) : 0));
}

const diskAt = (h: HostSpec, t: number) => clamp(h.disk + (h.diskPerHour * (t - T0)) / HOUR + 0.03 * gauss(seedOf(`disk|${h.name}`), t / BUCKET), 0, 100);

const QUEUES = [
  { name: 'emails', depth: 12 },
  { name: 'webhooks', depth: 30 },
  { name: 'exports', depth: 4 },
];

interface ServiceSpec {
  name: string;
  /** Requests per second at the daily average. */
  rps: number;
  hosts: string[];
  source: string;
  operation: string;
  /** Request latency: lognormal median (ms) and shape. */
  median: number;
  sigma: number;
  resources: Array<{ name: string; method: string; share: number; factor: number }>;
  children: Array<{ operation: string; resource: string; fanout: number; median: number; sigma: number }>;
  logs: { info: string; warn: string; error: string };
}

const SERVICES: ServiceSpec[] = [
  {
    name: 'checkout',
    rps: 25,
    hosts: ['web-1', 'web-2'],
    source: 'nodejs',
    operation: 'express.request',
    median: 120,
    sigma: 0.45,
    resources: [
      { name: 'POST /api/checkout', method: 'POST', share: 0.35, factor: 1.25 },
      { name: 'GET /api/cart', method: 'GET', share: 0.65, factor: 0.85 },
    ],
    children: [
      { operation: 'postgres.query', resource: 'SELECT orders', fanout: 2, median: 6, sigma: 0.6 },
      { operation: 'redis.command', resource: 'GET cart:*', fanout: 3, median: 1.2, sigma: 0.4 },
    ],
    logs: { info: 'Order placed', warn: 'Cart total recalculated after a price change', error: "TypeError: Cannot read properties of undefined (reading 'total')" },
  },
  {
    name: 'payments',
    rps: 9,
    hosts: ['api-1', 'api-2'],
    source: 'go',
    operation: 'http.request',
    median: 180,
    sigma: 0.4,
    resources: [
      { name: 'POST /v1/charges', method: 'POST', share: 0.8, factor: 1.05 },
      { name: 'POST /v1/refunds', method: 'POST', share: 0.2, factor: 0.8 },
    ],
    children: [{ operation: 'http.client', resource: 'POST acquirer.example.com/authorize', fanout: 1, median: 140, sigma: 0.35 }],
    logs: { info: 'Charge captured', warn: 'Retrying charge after an acquirer timeout', error: 'PaymentGatewayError: acquirer did not answer within 3000 ms' },
  },
  {
    name: 'catalog',
    rps: 60,
    hosts: ['web-3', 'web-4'],
    source: 'python',
    operation: 'django.request',
    median: 45,
    sigma: 0.5,
    resources: [
      { name: 'GET /products/{id}', method: 'GET', share: 0.7, factor: 1 },
      { name: 'GET /categories/{slug}', method: 'GET', share: 0.3, factor: 1.1 },
    ],
    children: [{ operation: 'postgres.query', resource: 'SELECT products', fanout: 1.5, median: 5, sigma: 0.5 }],
    logs: { info: 'Product page rendered', warn: 'Image cache miss', error: "KeyError: 'sku'" },
  },
  {
    name: 'search',
    rps: 40,
    hosts: ['api-1', 'api-2'],
    source: 'java',
    operation: 'servlet.request',
    median: 85,
    sigma: 0.5,
    resources: [{ name: 'GET /search', method: 'GET', share: 1, factor: 1 }],
    children: [{ operation: 'elasticsearch.query', resource: 'search products', fanout: 1, median: 60, sigma: 0.45 }],
    logs: { info: 'Search served', warn: 'Slow shard response', error: 'TimeoutError: search backend did not answer within 2000 ms' },
  },
];

/** Requests per second; search traffic periodically drops (an upstream router misroutes it). */
const requestRate = (s: ServiceSpec, t: number) => s.rps * (1 + 0.2 * dayCycle(t)) * (1 + 0.06 * hourCycle(t)) * (s.name === 'search' ? 1 - 0.65 * searchDrop(t) : 1);

function errorRatio(service: string, t: number): number {
  if (service === 'checkout') return 0.006 + 0.028 * checkoutIncident(t);
  if (service === 'payments') return 0.003 + 0.02 * paymentsSpike(t);
  return service === 'catalog' ? 0.001 : 0.002;
}

/** Latency: lognormal, plus (during the checkout incident) a slow tail of 3 % between 650 and 950 ms. */
interface Latency {
  median: number;
  sigma: number;
  tail: number;
  tailLo: number;
  tailHi: number;
}

function latencyAt(s: ServiceSpec, t: number, factor = 1): Latency {
  const tail = s.name === 'checkout' ? 0.03 * checkoutIncident(t) : 0;
  return { median: s.median * factor * (1 + 0.1 * dayCycle(t)), sigma: s.sigma, tail, tailLo: 650, tailHi: 950 };
}

// ------------------------------------------------------------------ metrics

const OBSERVATIONS_PER_SAMPLE = 150;

function requestSamples(t: number, cadenceSeconds: number): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  for (const s of SERVICES) {
    const total = requestRate(s, t) * cadenceSeconds;
    const err = errorRatio(s.name, t);
    for (const [statusClass, share] of [
      ['2xx', 1 - err],
      ['5xx', err],
    ] as const) {
      out.push({
        name: 'http.requests',
        kind: 'count',
        timestamp: t,
        value: poisson(total * share, seedOf(`req|${s.name}|${statusClass}`), t / SECOND),
        tags: { service: s.name, status_class: statusClass, env: 'prod' },
        unit: 'request',
        description: 'HTTP requests served',
      });
    }
  }
  return out;
}

function durationSample(s: ServiceSpec, hostName: string, t: number, cadenceSeconds: number): MetricSampleInput {
  const n = clamp(Math.round((requestRate(s, t) * cadenceSeconds) / s.hosts.length), 1, OBSERVATIONS_PER_SAMPLE);
  const lat = latencyAt(s, t);
  const seed = seedOf(`latency|${s.name}|${hostName}`);
  const base = (t / SECOND) * OBSERVATIONS_PER_SAMPLE;
  const observations: number[] = [];
  for (let k = 0; k < n; k++) {
    const idx = base + k;
    const slow = uniform(seed + 1, idx) < lat.tail;
    observations.push(round(slow ? lat.tailLo + (lat.tailHi - lat.tailLo) * uniform(seed + 2, idx) : lat.median * Math.exp(lat.sigma * gauss(seed, idx)), 1));
  }
  return {
    name: 'http.server.duration',
    kind: 'distribution',
    timestamp: t,
    value: observations.reduce((a, b) => a + b, 0) / n,
    observations,
    host: hostName,
    tags: { service: s.name, env: 'prod' },
    unit: 'millisecond',
    description: 'Server-side request latency',
  };
}

function hostAndQueueSamples(t: number, cadenceSeconds: number): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  for (const h of HOSTS) {
    const tags = { role: h.role, env: 'prod' };
    out.push({ name: 'system.cpu.user', kind: 'gauge', timestamp: t, value: round(cpuAt(h, t)), host: h.name, tags, unit: 'percent', description: 'CPU time spent in user space' });
    out.push({ name: 'system.load.1', kind: 'gauge', timestamp: t, value: round(loadAt(h, t)), host: h.name, tags, description: '1-minute load average' });
    out.push({ name: 'system.disk.in_use', kind: 'gauge', timestamp: t, value: round(diskAt(h, t)), host: h.name, tags, unit: 'percent', description: 'Share of the disk in use' });
  }
  for (const q of QUEUES) {
    const seed = seedOf(`queue|${q.name}`);
    const depth = q.depth * (1 + 0.35 * Math.sin((2 * Math.PI * t) / (47 * MINUTE) + (seed % 6))) + Math.sqrt(q.depth) * gauss(seed, t / BUCKET);
    out.push({
      name: 'queue.depth',
      kind: 'gauge',
      timestamp: t,
      value: Math.max(0, Math.round(depth)),
      tags: { queue: q.name, env: 'prod' },
      description: 'Jobs waiting in the queue',
    });
  }
  for (const s of SERVICES) for (const h of s.hosts) out.push(durationSample(s, h, t, cadenceSeconds));
  return out;
}

let metricWarnings = 0;
async function writeSamples(samples: MetricSampleInput[]): Promise<number> {
  const res = await ingestMetrics(ctx, samples, { maxPastMs: 25 * HOUR });
  if (res.rejected && metricWarnings++ < 3) console.warn(`${res.rejected} metric samples were rejected: ${(res.errors ?? []).join('; ')}`);
  return res.accepted;
}

/**
 * 24 hours of history: request counts every 10 s for the last 6 hours (anomaly detection compares
 * with the same time in each of the previous 4 hours) and every minute before that; everything else
 * every 10 s for the last hour and every minute before that.
 */
async function backfillMetrics(): Promise<number> {
  let batch: MetricSampleInput[] = [];
  let written = 0;
  for (let t = T0 - DAY; t < T0; t += BUCKET) {
    const age = T0 - t;
    const minute = t % MINUTE === 0;
    if (age > 6 * HOUR) {
      if (minute) batch.push(...requestSamples(t, 60), ...hostAndQueueSamples(t, 60));
    } else if (age > HOUR) {
      batch.push(...requestSamples(t, 10));
      if (minute) batch.push(...hostAndQueueSamples(t, 60));
    } else {
      batch.push(...requestSamples(t, 10), ...hostAndQueueSamples(t, 10));
    }
    if (batch.length >= 4000) {
      written += await writeSamples(batch);
      batch = [];
    }
  }
  if (batch.length) written += await writeSamples(batch);
  return written;
}

/** Writes each 10 s bucket exactly once (counts would add up otherwise), as soon as it starts. */
let nextBucket = T0;
let writing = false;
async function writeLiveMetrics(): Promise<void> {
  if (writing) return;
  writing = true;
  try {
    const current = Math.floor(Date.now() / BUCKET) * BUCKET;
    const samples: MetricSampleInput[] = [];
    for (let t = nextBucket; t <= current; t += BUCKET) samples.push(...requestSamples(t, 10), ...hostAndQueueSamples(t, 10));
    if (samples.length) await writeSamples(samples);
    nextBucket = current + BUCKET;
  } catch (err) {
    console.warn(`Could not write live metrics: ${errorMessage(err)}`);
  } finally {
    writing = false;
  }
}

// ------------------------------------------------------------------ logs and spans (query override)

/** A kind of log line or span with a fixed attribute set, arriving at a time-varying rate. */
interface EventClass {
  seed: number;
  attrs: Record<string, string | number>;
  text: string;
  /** Service entry span (one per request). */
  entry: boolean;
  error: boolean;
  /** Events per second. */
  rate: (t: number) => number;
  duration?: (t: number) => Latency;
}

const LOG_CLASSES: EventClass[] = [];
const SPAN_CLASSES: EventClass[] = [];
for (const s of SERVICES) {
  const share = 1 / s.hosts.length;
  for (const h of s.hosts) {
    const logRates: Record<'info' | 'warn' | 'error', (t: number) => number> = {
      info: (t) => 0.6 * requestRate(s, t),
      warn: (t) => 0.02 * requestRate(s, t),
      // payments logs every failed acquirer call; the acquirer periodically times out
      error: s.name === 'payments' ? (t) => 0.02 + 0.6 * paymentsSpike(t) : (t) => errorRatio(s.name, t) * requestRate(s, t),
    };
    for (const status of ['info', 'warn', 'error'] as const) {
      LOG_CLASSES.push({
        seed: seedOf(`log|${s.name}|${h}|${status}`),
        attrs: { service: s.name, status, host: h, source: s.source, env: 'prod' },
        text: s.logs[status],
        entry: false,
        error: status === 'error',
        rate: (t) => logRates[status](t) * share,
      });
    }
    for (const r of s.resources) {
      for (const error of [false, true]) {
        SPAN_CLASSES.push({
          seed: seedOf(`span|${s.name}|${h}|${r.name}|${error}`),
          attrs: {
            service: s.name,
            resource: r.name,
            operation: s.operation,
            env: 'prod',
            host: h,
            status: error ? 'error' : 'ok',
            kind: 'server',
            '@http.method': r.method,
            '@http.status_code': error ? 500 : 200,
          },
          text: `${s.operation} ${r.name}`,
          entry: true,
          error,
          rate: (t) => requestRate(s, t) * share * r.share * (error ? errorRatio(s.name, t) : 1 - errorRatio(s.name, t)),
          duration: (t) => latencyAt(s, t, r.factor),
        });
      }
    }
    for (const c of s.children) {
      SPAN_CLASSES.push({
        seed: seedOf(`span|${s.name}|${h}|${c.resource}`),
        attrs: { service: s.name, resource: c.resource, operation: c.operation, env: 'prod', host: h, status: 'ok', kind: 'client' },
        text: `${c.operation} ${c.resource}`,
        entry: false,
        error: false,
        rate: (t) => requestRate(s, t) * share * c.fanout,
        duration: () => ({ median: c.median, sigma: c.sigma, tail: 0, tailLo: 0, tailHi: 0 }),
      });
    }
  }
}

/** Events of one class in a bucket, or null when the bucket has no data yet (future / before the history). */
function bucketCount(c: EventClass, t: number, step: number, end: number): number | null {
  const lo = Math.max(t, EVENTS_START);
  const hi = Math.min(t + step, end);
  if (hi <= lo) return null;
  const n = clamp(Math.round((hi - lo) / MINUTE), 1, 30);
  const dt = (hi - lo) / n;
  let lambda = 0;
  for (let i = 0; i < n; i++) lambda += c.rate(lo + (i + 0.5) * dt) * (dt / SECOND);
  return poisson(lambda, c.seed ^ step, t / SECOND);
}

function normalCdf(z: number): number {
  // Abramowitz & Stegun 7.1.26 (error < 1.5e-7)
  const x = Math.abs(z) / Math.SQRT2;
  const k = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

const latencyCdf = (d: Latency, x: number) =>
  (1 - d.tail) * normalCdf((Math.log(x) - Math.log(d.median)) / d.sigma) + (d.tail > 0 ? d.tail * clamp((x - d.tailLo) / (d.tailHi - d.tailLo), 0, 1) : 0);
const latencyMean = (d: Latency) => (1 - d.tail) * d.median * Math.exp((d.sigma * d.sigma) / 2) + d.tail * ((d.tailLo + d.tailHi) / 2);

/** Quantile of a count-weighted mixture of latency distributions (bisection on the CDF). */
function mixtureQuantile(parts: Array<{ w: number; d: Latency }>, q: number): number {
  const total = parts.reduce((a, p) => a + p.w, 0);
  let lo = Math.min(...parts.map((p) => p.d.median * Math.exp(-7 * p.d.sigma)));
  let hi = Math.max(...parts.map((p) => Math.max(p.d.median * Math.exp(7 * p.d.sigma), p.d.tail > 0 ? p.d.tailHi : 0)));
  for (let i = 0; i < 48; i++) {
    const mid = Math.sqrt(lo * hi);
    if (parts.reduce((a, p) => a + p.w * latencyCdf(p.d, mid), 0) / total < q) lo = mid;
    else hi = mid;
  }
  return Math.sqrt(lo * hi);
}

const PERCENTILES: Record<string, number> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };

/** One bucket of a measure over the classes of a group. */
function measureValue(agg: string, field: string | undefined, classes: EventClass[], counts: Array<number | null>, t: number, noiseSeed: number, index: number): number | null {
  if (counts.every((n) => n === null)) return null;
  const total = counts.reduce<number>((a, n) => a + (n ?? 0), 0);
  if (agg === 'count') return total;
  if (agg === 'error_rate') return total ? (100 * classes.reduce((a, c, i) => a + (c.error ? (counts[i] ?? 0) : 0), 0)) / total : null;
  if (!field) return null;
  const present = classes.map((c, i) => ({ c, n: counts[i] ?? 0 })).filter((x) => x.n > 0);
  if (agg === 'cardinality') return new Set(present.map((x) => x.c.attrs[field]).filter((v) => v !== undefined)).size;
  if (!total) return null;
  const jitter = (spread: number) => 1 + clamp(spread / Math.sqrt(total), 0.005, 0.3) * gauss(noiseSeed, index);

  if (field === '@duration') {
    const parts = present.filter((x) => x.c.duration).map((x) => ({ w: x.n, d: x.c.duration!(t) }));
    if (!parts.length) return null;
    const n = parts.reduce((a, p) => a + p.w, 0);
    const mean = parts.reduce((a, p) => a + p.w * latencyMean(p.d), 0) / n;
    if (agg === 'avg') return round(mean * jitter(0.4));
    if (agg === 'sum') return round(mean * n * jitter(0.4));
    const q = agg === 'min' ? 1 / (n + 1) : agg === 'max' ? n / (n + 1) : PERCENTILES[agg];
    return q === undefined ? null : round(mixtureQuantile(parts, q) * jitter(agg === 'p50' ? 0.5 : 1.2));
  }

  const values = present.filter((x) => typeof x.c.attrs[field] === 'number').map((x) => ({ v: x.c.attrs[field] as number, n: x.n }));
  if (!values.length) return null;
  const n = values.reduce((a, x) => a + x.n, 0);
  if (agg === 'sum') return values.reduce((a, x) => a + x.v * x.n, 0);
  if (agg === 'avg') return round(values.reduce((a, x) => a + x.v * x.n, 0) / n);
  if (agg === 'min') return Math.min(...values.map((x) => x.v));
  if (agg === 'max') return Math.max(...values.map((x) => x.v));
  const q = PERCENTILES[agg];
  if (q === undefined) return null;
  const sorted = [...values].sort((a, b) => a.v - b.v);
  let seen = 0;
  for (const x of sorted) {
    seen += x.n;
    if (seen >= q * n) return x.v;
  }
  return sorted[sorted.length - 1]!.v;
}

function runSynthetic(q: TelemetryQuery, range: QueryRange): SourceResult {
  const what = q.source === 'logs' ? 'logs' : 'spans';
  const parsed = tryParseSearch(q.query.trim());
  if (parsed.error) throw badRequest(`Invalid ${what} search: ${parsed.error.message}`);
  const match = compileSearchMatcher<EventClass>(parsed.node, { get: (c, f) => c.attrs[f], text: (c) => c.text, durationFields: new Set(['@duration']) });
  const classes = (q.source === 'logs' ? LOG_CLASSES : SPAN_CLASSES).filter((c) => (!q.entryOnly || c.entry) && match(c));
  const agg = q.measure?.agg ?? 'count';
  const field = q.measure?.field;
  const warnings: string[] = [];
  if (field && agg !== 'count' && agg !== 'error_rate' && field !== '@duration' && !classes.some((c) => c.attrs[field] !== undefined)) {
    warnings.push(`No ${what} have the field "${field}"`);
  }

  const groups = new Map<string, { group: Record<string, string>; classes: EventClass[] }>();
  for (const c of classes) {
    const group = Object.fromEntries((q.groupBy ?? []).map((f) => [f, c.attrs[f] === undefined ? 'N/A' : String(c.attrs[f])]));
    const key = groupKey(group);
    const g = groups.get(key) ?? { group, classes: [] };
    g.classes.push(c);
    groups.set(key, g);
  }

  const end = Math.min(range.to, Date.now());
  const times: number[] = [];
  for (let t = range.from; t < range.to; t += range.step) times.push(t);
  const unit = agg === 'error_rate' ? 'percent' : field === '@duration' && agg !== 'count' && agg !== 'cardinality' ? 'millisecond' : undefined;

  const series: Array<SeriesResult & { volume: number }> = [];
  for (const [key, g] of groups) {
    const counts = g.classes.map((c) => times.map((t) => bucketCount(c, t, range.step, end)));
    const noiseSeed = seedOf(`${q.source}|${key}|${agg}|${field ?? ''}`);
    const points: Point[] = times.map((t, i) => [
      t,
      measureValue(
        agg,
        field,
        g.classes,
        counts.map((row) => row[i]!),
        t,
        noiseSeed,
        t / SECOND,
      ),
    ]);
    const volume = counts.reduce((a, row) => a + row.reduce<number>((b, n) => b + (n ?? 0), 0), 0);
    series.push({ group: g.group, label: groupLabel(g.group) || q.query.trim() || '*', points, ...(unit ? { unit } : {}), volume });
  }
  series.sort((a, b) => b.volume - a.volume);
  return { series: series.slice(0, q.limit ?? 100).map(({ volume: _volume, ...s }) => s), warnings };
}

const syntheticQueries: QueryRunner = async (ctx, q, range) => (q.source === 'metrics' ? queryStores(ctx, q, range) : runSynthetic(q, range));

// ------------------------------------------------------------------ error tracking

interface IssueSpec {
  id: string;
  title: string;
  service: string;
  env: string;
  firstSeen: number;
  /** Last occurrence of a resolved issue; open issues are still happening. */
  until?: number;
  regressedAt?: number;
  status: ErrorIssue['status'];
  perHour: number;
}

const BASE_ISSUES: IssueSpec[] = [
  {
    id: 'iss-checkout-total',
    title: "TypeError: Cannot read properties of undefined (reading 'total')",
    service: 'checkout',
    env: 'prod',
    firstSeen: T0 - 6 * MINUTE,
    status: 'open',
    perHour: 90,
  },
  {
    id: 'iss-payments-declined',
    title: 'PaymentDeclinedError: issuer declined the charge (do_not_honor)',
    service: 'payments',
    env: 'prod',
    firstSeen: T0 - 9 * DAY,
    regressedAt: T0 - 20 * MINUTE,
    status: 'open',
    perHour: 30,
  },
  {
    id: 'iss-search-timeout',
    title: 'TimeoutError: search backend did not answer within 2000 ms',
    service: 'search',
    env: 'prod',
    firstSeen: T0 - 3 * DAY,
    status: 'open',
    perHour: 12,
  },
  { id: 'iss-catalog-sku', title: "KeyError: 'sku'", service: 'catalog', env: 'prod', firstSeen: T0 - 5 * DAY, until: T0 - 2 * DAY, status: 'resolved', perHour: 4 },
  { id: 'iss-checkout-address', title: 'TypeError: address is null', service: 'checkout', env: 'staging', firstSeen: T0 - 30 * MINUTE, status: 'open', perHour: 6 },
];

/** Another new production issue appears every 2 hours after the start. */
const LATER_ISSUES = [
  { title: 'RangeError: Invalid time value', service: 'catalog', perHour: 20 },
  { title: 'Error: ECONNRESET while reserving inventory', service: 'checkout', perHour: 35 },
  { title: 'NullPointerException in SearchRanker.score', service: 'search', perHour: 15 },
];

function issuesAt(now: number): IssueSpec[] {
  const out = [...BASE_ISSUES];
  for (let k = 1; T0 + k * 2 * HOUR <= now; k++) {
    const spec = LATER_ISSUES[(k - 1) % LATER_ISSUES.length]!;
    out.push({ id: `iss-later-${k}`, ...spec, env: 'prod', firstSeen: T0 + k * 2 * HOUR, status: 'open' });
  }
  return out;
}

const issueProvider: ErrorIssueProvider = async (_ctx, q) => {
  const parsed = tryParseSearch(q.query.trim());
  if (parsed.error) throw badRequest(`Invalid issue search: ${parsed.error.message}`);
  const fields: Record<string, (i: IssueSpec) => string> = { service: (i) => i.service, env: (i) => i.env, status: (i) => i.status };
  const match = compileSearchMatcher<IssueSpec>(parsed.node, { get: (i, f) => fields[f]?.(i), text: (i) => i.title });
  const now = Date.now();
  const issues: ErrorIssue[] = [];
  for (const spec of issuesAt(now)) {
    const last = Math.min(spec.until ?? now, now);
    const overlap = Math.min(q.to, last) - Math.max(q.from, spec.firstSeen);
    if (overlap <= 0 || !match(spec)) continue;
    issues.push({
      id: spec.id,
      title: spec.title,
      service: spec.service,
      env: spec.env,
      firstSeen: spec.firstSeen,
      lastSeen: last,
      count: Math.max(1, Math.round((spec.perHour * overlap) / HOUR)),
      regressedAt: spec.regressedAt ?? null,
      status: spec.status,
    });
  }
  return { issues, warnings: [] };
};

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
setTelemetryQueryOverride(syntheticQueries);
setErrorIssueProvider(issueProvider);

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }

  const schedule = await api('POST', '/schedules', {
    name: 'Platform on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(T0 - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Platform paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  return {
    checkout: await service('Checkout', 'Cart and order APIs.'),
    payments: await service('Payments', 'Card processing and refunds.'),
    platform: await service('Platform', 'Hosts, queues and shared traffic.'),
  };
}

async function createMonitors(svc: Awaited<ReturnType<typeof seedWorkspace>>) {
  const monitor = async (body: Json) => (await api('POST', '/monitors', { intervalSeconds: 30, autoResolve: true, ...body })) as Json;
  const metric = (query: string) => [{ name: 'a', source: 'metrics', query }];

  const cpu = await monitor({
    type: 'metric',
    name: 'High CPU',
    description: 'User CPU per host, averaged over 5 minutes.',
    serviceId: svc.platform,
    severity: 'high',
    tags: ['team:platform', 'hosts'],
    runbookUrl: 'https://runbooks.example.com/high-cpu',
    config: {
      queries: metric('avg:system.cpu.user{*} by {host}'),
      window: 300,
      aggregation: 'avg',
      thresholds: { critical: 90, warning: 70 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}CPU on {{group.host}} has averaged {{value}} over the last {{window}} (critical above {{threshold}}).{{/is_alert}}' +
        '{{#is_warning}}CPU on {{group.host}} is {{value}}, above the {{warn_threshold}} warning.{{/is_warning}}' +
        '{{#is_recovery}}CPU on {{group.host}} is back to {{value}}.{{/is_recovery}}\n\nCheck the busiest processes and recent deploys: {{monitor.url}}',
    },
  });
  const errorRate = await monitor({
    type: 'apm',
    name: 'Checkout error rate',
    description: 'Share of checkout requests that fail.',
    serviceId: svc.checkout,
    severity: 'critical',
    tags: ['team:checkout'],
    config: {
      queries: [
        { name: 'a', source: 'spans', query: 'service:checkout status:error', measure: { agg: 'count' }, entryOnly: true },
        { name: 'b', source: 'spans', query: 'service:checkout', measure: { agg: 'count' }, entryOnly: true },
      ],
      formula: 'a / b * 100',
      window: 300,
      aggregation: 'avg',
      thresholds: { critical: 5, warning: 2 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{value}}% of checkout requests failed over the last {{window}}.{{/is_alert}}{{#is_warning}}Checkout errors are at {{value}}% (warning above {{warn_threshold}}%).{{/is_warning}}{{#is_recovery}}Checkout errors are back to {{value}}%.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'log',
    name: 'Payment errors in logs',
    description: 'Error logs from the payments service.',
    serviceId: svc.payments,
    severity: 'high',
    tags: ['team:payments'],
    config: {
      queries: [{ name: 'a', source: 'logs', query: 'service:payments status:error', measure: { agg: 'count' } }],
      window: 300,
      aggregation: 'sum',
      thresholds: { critical: 50, warning: 20 },
      message:
        '{{#is_alert}}{{value}} payment errors were logged in the last {{window}}.{{/is_alert}}{{#is_recovery}}Payment errors are back to normal ({{value}}).{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Anomalous request volume',
    description: 'Request counts per service compared with the same minutes in previous hours.',
    serviceId: svc.platform,
    severity: 'high',
    tags: ['team:platform', 'traffic'],
    config: {
      queries: metric('sum:http.requests{*} by {service}.as_count()'),
      window: 900,
      thresholds: { critical: 50 },
      detection: { mode: 'anomaly', algorithm: 'robust', deviations: 3, seasonality: 'hourly', direction: 'both' },
      multiAlert: true,
      message:
        '{{#is_alert}}Traffic for {{group.service}} has left its usual range: {{value}} of the last {{window}} was outside the band.{{/is_alert}}{{#is_recovery}}Traffic for {{group.service}} is back to normal.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Disk will fill',
    description: 'Disk use forecast a day ahead, from the last day of data.',
    intervalSeconds: 60,
    serviceId: svc.platform,
    severity: 'high',
    tags: ['team:platform', 'hosts'],
    config: {
      queries: metric('max:system.disk.in_use{*} by {host}'),
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 95, warning: 90 },
      detection: { mode: 'forecast', lookbackSeconds: DAY / SECOND, horizonSeconds: DAY / SECOND },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{group.host}} is forecast to reach {{value}} disk use within a day.{{/is_alert}}{{#is_warning}}{{group.host}} is forecast to reach {{value}} disk use within a day.{{/is_warning}}{{#is_recovery}}The disk forecast for {{group.host}} is back to {{value}}.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Host outlier',
    description: 'Web hosts whose load drifts away from the rest of the pool.',
    serviceId: svc.platform,
    severity: 'warning',
    tags: ['team:platform', 'hosts'],
    config: {
      queries: metric('avg:system.load.1{role:web} by {host}'),
      window: 900,
      thresholds: { critical: 50 },
      detection: { mode: 'outlier', tolerance: 3, percent: 20 },
      multiAlert: true,
      message:
        '{{#is_alert}}{{group.host}} is an outlier among the web hosts ({{value}} of the last {{window}}).{{/is_alert}}{{#is_recovery}}{{group.host}} is back in line with the other web hosts.{{/is_recovery}}',
    },
  });
  const latency = await monitor({
    type: 'metric',
    name: 'Checkout p99 latency',
    description: '99th percentile checkout latency.',
    serviceId: svc.checkout,
    severity: 'high',
    tags: ['team:checkout'],
    config: {
      queries: metric('p99:http.server.duration{service:checkout}'),
      window: 300,
      aggregation: 'avg',
      // The latency episode hovers around 700-800 ms: the warning clears only below 600 ms, so it doesn't flap.
      thresholds: { critical: 1000, warning: 700, warningRecovery: 600 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}Checkout p99 latency is {{value}}.{{/is_alert}}{{#is_warning}}Checkout p99 latency is {{value}} (warning above {{warn_threshold}}).{{/is_warning}}{{#is_recovery}}Checkout latency is back to {{value}}.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'error_tracking',
    name: 'New errors in production',
    description: 'Any new error issue in production.',
    intervalSeconds: 60,
    serviceId: svc.checkout,
    severity: 'high',
    tags: ['errors'],
    config: {
      query: 'env:prod',
      trigger: 'new_issue',
      window: 3600,
      message:
        '{{#is_alert}}New error in {{group.service}}: "{{group}}", seen {{value}} times in the last {{window}}. {{monitor.url}}{{/is_alert}}{{#is_recovery}}"{{group}}" in {{group.service}} is no longer a new issue.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'composite',
    name: 'Checkout degraded',
    description: 'Checkout is failing and slow at the same time.',
    serviceId: svc.checkout,
    severity: 'critical',
    tags: ['team:checkout'],
    config: {
      monitors: [
        { ref: 'a', monitorId: errorRate.id },
        { ref: 'b', monitorId: latency.id },
      ],
      expression: 'a && b',
      includeWarn: true,
      message: 'Checkout is erroring and slow at the same time. Consider pausing the latest deploy.',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Checkout traffic change',
    description: 'Checkout requests compared with an hour earlier.',
    serviceId: svc.checkout,
    severity: 'warning',
    tags: ['team:checkout', 'traffic'],
    config: {
      queries: metric('sum:http.requests{service:checkout}.as_count()'),
      window: 600,
      aggregation: 'sum',
      comparator: '<',
      thresholds: { critical: -50, warning: -30 },
      detection: { mode: 'change', compareToSeconds: 3600, changeType: 'percent' },
      message: '{{#is_alert}}Checkout traffic changed by {{value}} compared with an hour ago.{{/is_alert}}{{#is_recovery}}Checkout traffic has recovered.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Queue backlog',
    description: 'Jobs waiting in each background queue.',
    serviceId: svc.platform,
    severity: 'warning',
    tags: ['team:platform'],
    config: {
      queries: metric('max:queue.depth{*} by {queue}'),
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 500, warning: 200 },
      multiAlert: true,
      message: '{{#is_alert}}The {{group.queue}} queue has {{value}} waiting jobs.{{/is_alert}}{{#is_recovery}}The {{group.queue}} queue has drained.{{/is_recovery}}',
    },
  });
}

// ------------------------------------------------------------------ run

let liveTimer: NodeJS.Timeout | null = null;
try {
  const services = await seedWorkspace();
  const started = Date.now();
  const points = await backfillMetrics();
  console.log(`Backfilled ${points.toLocaleString('en-US')} metric points in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  await writeLiveMetrics();
  liveTimer = setInterval(() => void writeLiveMetrics(), 2000);
  await createMonitors(services);
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  if (liveTimer) clearInterval(liveTimer);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  if (liveTimer) clearInterval(liveTimer);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (query monitors dev) is running at ${baseUrl}/monitors

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Expected for the first ~25 minutes: High CPU alerting on web-3 and warning on api-2, Checkout
  error rate and p99 latency warning, Checkout degraded, Payment errors in logs, Anomalous request
  volume (search), Disk will fill (db-1, warning on worker-1), Host outlier (web-2) and New errors
  in production alerting; Checkout traffic change and Queue backlog OK.

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  if (liveTimer) clearInterval(liveTimer);
  setTelemetryQueryOverride(null);
  setErrorIssueProvider(null);
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
