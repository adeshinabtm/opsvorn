/**
 * Ingest micro-benchmark for generated metrics: what the live taps cost on the ingest hot path.
 *
 *   pnpm --filter @opsvorn/server exec tsx scripts/bench-genmetrics.ts
 *
 * Writes batches of logs and spans through the real write paths (writeLogs and writeSpans, on an
 * in-memory PGlite database) with no generated metrics, so no tap is registered, and with 20
 * definitions (10 on logs and 10 on spans: counts and distributions with percentiles, filters on
 * reserved fields, attributes and free text, up to three group-bys, and one group-by on order ids
 * that runs over its cardinality limit). Rounds alternate between the two so that the database
 * growing during the run weighs on both alike. Then the tap batches captured during a run are
 * replayed straight into the taps to time them alone (no I/O), and one flush is timed.
 *
 *   BENCH_ROUNDS   rounds per variant (default 6)
 *   BENCH_BATCHES  batches of logs and of spans per round (default 10)
 *   BENCH_BATCH    events per batch (default 500)
 */
import { createOpsvorn } from '../src/app';
import type { GenMetricInput } from '../src/shared/genmetrics';
import { createDefinition } from '../src/telemetry/genmetrics/definitions';
import { flushGenMetrics, startGenMetrics, stopGenMetrics } from '../src/telemetry/genmetrics/live';
import { writeLogs } from '../src/telemetry/logs/store';
import { registerIngestTap, tapLogs, tapSpans, type LogTapBatch, type SpanTapBatch } from '../src/telemetry/taps';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';

const setting = (name: string, fallback: number) => {
  const n = Number(process.env[name]?.trim() || fallback);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const ROUNDS = setting('BENCH_ROUNDS', 6);
const BATCHES = setting('BENCH_BATCHES', 10);
const BATCH = setting('BENCH_BATCH', 500);
const REPLAYS = 20;

// ---------------------------------------------------------------- data

let seed = 0x9e3779b9;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
const lat = (median: number) => median * Math.exp(0.5 * Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand()));

const SERVICES = ['checkout', 'payments', 'search', 'web-frontend', 'catalog', 'order-worker'] as const;
const ROUTES = ['/checkout', '/cart', '/products/{id}', '/search', '/health'];
const EXCEPTIONS = ['java.lang.NullPointerException', 'com.acme.checkout.payments.PaymentException', 'TimeoutError'];

function logBatch(): LogInput[] {
  const now = Date.now();
  return Array.from({ length: BATCH }, () => {
    const service = pick(SERVICES);
    const u = rand();
    const status = u < 0.05 ? 'error' : u < 0.15 ? 'warn' : u < 0.2 ? 'debug' : 'info';
    const attributes: Record<string, unknown> = { 'http.route': pick(ROUTES), duration_ms: Math.round(lat(40)), 'order.id': `ord_${hex(10)}`, 'payment.method': pick(['card', 'paypal', 'apple_pay']) };
    if (status === 'error') attributes['exception.type'] = pick(EXCEPTIONS);
    return {
      timestamp: now - Math.floor(rand() * 60_000),
      status,
      message: status === 'error' ? `Request failed: ${attributes['exception.type']} after a timeout` : `${pick(['GET', 'POST'])} ${attributes['http.route']} 200`,
      service,
      host: `${service}-${Math.floor(rand() * 4)}`,
      source: 'java',
      env: 'prod',
      attributes,
      tags: { team: service === 'checkout' || service === 'payments' ? 'payments' : 'shop' },
      traceId: hex(32),
      spanId: hex(16),
    };
  });
}

function spanBatch(): SpanInput[] {
  const now = Date.now();
  const out: SpanInput[] = [];
  while (out.length < BATCH) {
    // A small trace: a server span with a database call and, for payments, a processor call.
    const traceId = hex(32);
    const service = pick(SERVICES);
    const route = pick(ROUTES);
    const start = (now - Math.floor(rand() * 60_000)) * 1000;
    const rootId = hex(16);
    const error = rand() < 0.03;
    const total = Math.round(lat(9000)) / 100;
    out.push({
      traceId,
      spanId: rootId,
      parentSpanId: null,
      service,
      name: 'http.request',
      resource: `POST ${route}`,
      kind: 'server',
      startUs: start,
      durationUs: Math.round(lat(80) * 1000),
      status: error ? 'error' : 'ok',
      statusMessage: error ? 'Internal error' : null,
      env: 'prod',
      host: `${service}-${Math.floor(rand() * 4)}`,
      version: '2.15.0',
      attributes: { 'http.route': route, 'http.response.status_code': error ? 500 : 200, ...(service === 'checkout' ? { 'order.total': total, 'order.id': `ord_${hex(10)}`, country: pick(['US', 'GB', 'DE', 'FR']) } : {}) },
      resourceAttributes: { 'service.name': service },
      events: [],
      links: [],
    });
    out.push({
      traceId,
      spanId: hex(16),
      parentSpanId: rootId,
      service,
      name: 'postgresql.query',
      resource: 'SELECT inventory',
      kind: 'client',
      startUs: start + 1000,
      durationUs: Math.round(lat(4) * 1000),
      status: 'unset',
      env: 'prod',
      host: `${service}-0`,
      attributes: { 'db.system': 'postgresql', 'peer.service': 'postgres' },
      resourceAttributes: { 'service.name': service },
      events: [],
      links: [],
    });
    if (service === 'payments')
      out.push({
        traceId,
        spanId: hex(16),
        parentSpanId: rootId,
        service,
        name: 'POST',
        resource: 'POST /v1/charges',
        kind: 'client',
        startUs: start + 2000,
        durationUs: Math.round(lat(260) * 1000),
        status: 'unset',
        env: 'prod',
        host: `${service}-0`,
        attributes: { 'peer.service': pick(['stripe', 'paypal']), 'http.response.status_code': 200 },
        resourceAttributes: { 'service.name': service },
        events: [],
        links: [],
      });
  }
  return out;
}

const DEFINITIONS: GenMetricInput[] = [
  { name: 'bench.logs.all', source: 'logs', query: '', measure: { type: 'count' }, groupBy: ['service'] },
  { name: 'bench.logs.errors', source: 'logs', query: 'status:error', measure: { type: 'count' }, groupBy: ['service', '@exception.type'] },
  { name: 'bench.logs.checkout', source: 'logs', query: 'service:checkout', measure: { type: 'count' }, groupBy: ['status'] },
  { name: 'bench.logs.duration', source: 'logs', query: 'service:(checkout OR payments)', measure: { type: 'distribution', field: '@duration_ms', percentiles: true }, groupBy: ['@http.route'] },
  { name: 'bench.logs.by_order', source: 'logs', query: '@order.id:*', measure: { type: 'count' }, groupBy: ['@order.id'], cardinalityLimit: 100 },
  { name: 'bench.logs.payments', source: 'logs', query: 'service:payments status:(warn OR error)', measure: { type: 'count' }, groupBy: ['@payment.method'] },
  { name: 'bench.logs.timeouts', source: 'logs', query: 'timeout', measure: { type: 'count' }, groupBy: [] },
  { name: 'bench.logs.hosts', source: 'logs', query: '-status:debug', measure: { type: 'count' }, groupBy: ['host', 'env', 'team'] },
  { name: 'bench.logs.dur_all', source: 'logs', query: '@duration_ms:>10', measure: { type: 'distribution', field: '@duration_ms' }, groupBy: ['service'] },
  { name: 'bench.logs.team', source: 'logs', query: 'team:payments', measure: { type: 'count' }, groupBy: ['service', 'status'] },
  { name: 'bench.spans.hits', source: 'spans', query: 'kind:server', measure: { type: 'count' }, groupBy: ['service', 'resource_name'] },
  { name: 'bench.spans.latency', source: 'spans', query: '', measure: { type: 'distribution', field: '@duration', percentiles: true }, groupBy: ['service'] },
  { name: 'bench.spans.errors', source: 'spans', query: 'status:error', measure: { type: 'count' }, groupBy: ['service'] },
  { name: 'bench.spans.processor', source: 'spans', query: 'kind:client @peer.service:(stripe OR paypal)', measure: { type: 'distribution', field: '@duration', percentiles: true }, groupBy: ['@peer.service'] },
  { name: 'bench.spans.orders', source: 'spans', query: '@order.total:*', measure: { type: 'distribution', field: '@order.total', percentiles: true }, groupBy: ['@country'] },
  { name: 'bench.spans.routes', source: 'spans', query: 'kind:server', measure: { type: 'count' }, groupBy: ['@http.route', 'env', 'version'] },
  { name: 'bench.spans.slow', source: 'spans', query: '@duration:>200ms', measure: { type: 'count' }, groupBy: ['service'] },
  { name: 'bench.spans.hosts', source: 'spans', query: '', measure: { type: 'count' }, groupBy: ['host'] },
  { name: 'bench.spans.by_order', source: 'spans', query: '@order.id:*', measure: { type: 'count' }, groupBy: ['@order.id'], cardinalityLimit: 100 },
  { name: 'bench.spans.db', source: 'spans', query: '@db.system:postgresql', measure: { type: 'distribution', field: '@duration' }, groupBy: ['service'] },
];

// ---------------------------------------------------------------- run

const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
const { ctx } = opsvorn;

interface Timing {
  logsMs: number;
  spansMs: number;
}

async function ingestRound(): Promise<Timing> {
  // Generated up front so that only the writes are timed.
  const logs = Array.from({ length: BATCHES }, logBatch);
  const spans = Array.from({ length: BATCHES }, spanBatch);
  let t = performance.now();
  for (const b of logs) await writeLogs(ctx, b);
  const logsMs = performance.now() - t;
  t = performance.now();
  for (const b of spans) await writeSpans(ctx, b);
  return { logsMs, spansMs: performance.now() - t };
}

let defined = false;
async function useTaps(on: boolean): Promise<void> {
  if (!on) {
    await stopGenMetrics(ctx);
    return;
  }
  if (!defined) {
    for (const d of DEFINITIONS) await createDefinition(ctx, d, null, null, Date.now() - 10 * 60_000);
    defined = true;
  }
  await startGenMetrics(ctx);
}

const total = { none: { logsMs: 0, spansMs: 0 }, taps: { logsMs: 0, spansMs: 0 } };
// Warm-up: JIT, prepared statements and the first pages of every table.
await ingestRound();
for (let round = 0; round < ROUNDS; round++) {
  for (const variant of round % 2 ? (['taps', 'none'] as const) : (['none', 'taps'] as const)) {
    await useTaps(variant === 'taps');
    const r = await ingestRound();
    total[variant].logsMs += r.logsMs;
    total[variant].spansMs += r.spansMs;
  }
}

// The taps alone: replay the batches they received during one round.
await useTaps(true);
const captured: { logs: LogTapBatch[]; spans: SpanTapBatch[] } = { logs: [], spans: [] };
const unregister = registerIngestTap({ name: 'bench-capture', db: ctx.db, logs: (b) => captured.logs.push(b), spans: (b) => captured.spans.push(b) });
await ingestRound();
unregister();
const tapLogEvents = captured.logs.reduce((n, b) => n + b.logs.length, 0);
const tapSpanEvents = captured.spans.reduce((n, b) => n + b.spans.length, 0);
const time = (fn: () => void) => {
  const t = performance.now();
  for (let i = 0; i < REPLAYS; i++) fn();
  return performance.now() - t;
};
time(() => captured.logs.forEach((b) => tapLogs(ctx.db, b)));
time(() => captured.spans.forEach((b) => tapSpans(ctx.db, b)));
const logTapMs = time(() => captured.logs.forEach((b) => tapLogs(ctx.db, b)));
const spanTapMs = time(() => captured.spans.forEach((b) => tapSpans(ctx.db, b)));
let t = performance.now();
const flushed = await flushGenMetrics(ctx);
const flushMs = performance.now() - t;
await useTaps(false);

const events = ROUNDS * BATCHES * BATCH;
const perSec = (ms: number) => Math.round(events / (ms / 1000)).toLocaleString('en-US');
const overhead = (a: number, b: number) => `${(((b - a) / a) * 100).toFixed(1)}%`;
const ns = (ms: number, n: number) => ((ms * 1e6) / n).toFixed(0);
console.log(`
  Generated metrics ingest benchmark: ${ROUNDS} rounds of ${BATCHES} batches of ${BATCH} logs and ${BATCH} spans per variant (in-memory PGlite)

                      no generated metrics     20 definitions (10 logs, 10 spans)   overhead
  writeLogs           ${perSec(total.none.logsMs).padStart(8)} logs/s         ${perSec(total.taps.logsMs).padStart(8)} logs/s                      ${overhead(total.none.logsMs, total.taps.logsMs)}
  writeSpans          ${perSec(total.none.spansMs).padStart(8)} spans/s        ${perSec(total.taps.spansMs).padStart(8)} spans/s                     ${overhead(total.none.spansMs, total.taps.spansMs)}

  Taps alone (${REPLAYS} replays of one round's batches, no I/O):
    logs   ${ns(logTapMs, tapLogEvents * REPLAYS)} ns per log for 10 definitions (${ns(logTapMs, tapLogEvents * REPLAYS * 10)} ns per log and definition)
    spans  ${ns(spanTapMs, tapSpanEvents * REPLAYS)} ns per span for 10 definitions (${ns(spanTapMs, tapSpanEvents * REPLAYS * 10)} ns per span and definition)
  One flush after that: ${flushed.samples.toLocaleString('en-US')} samples in ${flushMs.toFixed(0)} ms (off the ingest path, every 10 s)
`);
await opsvorn.close();
