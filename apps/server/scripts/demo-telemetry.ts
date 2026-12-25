// The Acme Shop's telemetry, delivered the way production collectors deliver it:
//   - an OpenTelemetry Collector exporting OTLP/HTTP (traces, logs and metrics of every service),
//   - a Datadog Agent on every host (/api/v2/series, /api/v1/check_run, /api/v2/logs, host metadata),
//   - the CD pipeline and Terraform posting change events (/api/v1/events).
// backfill() writes the last 24 hours straight into the stores through the decoders and converters the
// intake endpoints use (HTTP would only add serialization), sampled and coarser the older it gets, the
// way ingestion sampling and rollups thin real history. startLive() then POSTs fresh data to the real
// intake endpoints every few seconds with ingest keys. Requests that Opsvorn's synthetic checks send to
// the fake shop become backend traces that continue the checks' W3C traceparent.
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { rows } from '../src/api/helpers';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { recordHosts } from '../src/telemetry/hosts/store';
import { CumulativeTracker } from '../src/telemetry/intake/cumulative';
import { datadogLog, parseCheckRuns, parseSeriesV2Json } from '../src/telemetry/intake/datadog';
import { convertLogs, convertMetrics, convertSpans } from '../src/telemetry/intake/otlp-convert';
import { decodeLogsJson, decodeMetricsJson, decodeTracesJson } from '../src/telemetry/intake/otlp-json';
import { writeLogs } from '../src/telemetry/logs/store';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput } from '../src/telemetry/types';
import { agentSeries, checkRuns, type DdLog, hostReports, SeriesBatch, timedInfraLogs, traceInfraLogs } from './demo-agent';
import { type AppLog, logsPayload, MetricWindows, runtimePayload, timedLogs, traceLogs, tracesPayload } from './demo-otel';
import { createShop, ENV, HOUR, MINUTE, type Shop, type SimSpan, type SimTrace, type TraceOptions } from './demo-shop';

const SECOND = 1000;
const HISTORY = 24 * HOUR;
/** Backfill unit. 5-minute aligned, so metric windows (10 s, 1 min, 5 min) never straddle two chunks. */
const CHUNK = 15 * MINUTE;
const TICK = 5 * SECOND;
/** The live feed trails the clock like a batching exporter. */
const LAG = 5 * SECOND;
/** Share of the story's traffic that is simulated (each request is a trace of about 10 spans). */
const RATE = 0.5;
const SPANS_PER_BATCH = 2000;
const PRUNE_EVERY = 15 * MINUTE;
/** Indexed spans and info logs older than this are pruned to bound the in-memory database. */
const KEEP_SPANS = 2 * HOUR;
const KEEP_INFO_LOGS = 3 * HOUR;
const MAX_PENDING = 500;
const MAX_PROBLEMS = 20;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** One request the fake shop served (reported when the response finishes). */
export interface ShopRequest {
  method: string;
  url: string;
  status: number;
  startMs: number;
  endMs: number;
  traceparent?: string;
}

export interface DemoTelemetryOptions {
  ctx: Ctx;
  app: FastifyInstance;
  /** Ingest key of the "OpenTelemetry Collector" (OTLP). */
  otlpToken: string;
  /** Ingest key of the "Datadog Agent" (series, check runs, logs, events). */
  datadogToken: string;
  /** Demo start: the story is told relative to it. */
  start: number;
  log: (message: string) => void;
  /** Tags each simulated shop trace before it is stored (the pillars' decorateTrace). */
  decorate?: (trace: SimTrace) => void;
}

export interface DemoTelemetry {
  /** Host metadata of every Agent (first seen 24 hours ago). */
  registerHosts(): Promise<void>;
  /** Deployment and configuration change events of the story. */
  announceDeploys(): Promise<void>;
  /** Writes the last 24 hours; resolves with a summary line. */
  backfill(): Promise<string>;
  startLive(): void;
  stop(): Promise<void>;
  /** Turns a request the fake shop served into a backend trace (continuing a synthetic check's traceparent). */
  shopRequest(req: ShopRequest): void;
}

interface Band {
  /** OTLP metric window and runtime gauge step. */
  window: number;
  seriesStep: number;
  checkStep: number;
  /** OK traces are analysed 1-in-N (weight N). */
  sample: number;
  keepOk: boolean;
  keepErrors: boolean;
  infoLogs: boolean;
}

/** How finely history is written at `age` (age bands are multiples of CHUNK). */
function bandFor(age: number): Band {
  const window = age < HOUR ? 10 * SECOND : age < 4 * HOUR ? MINUTE : 5 * MINUTE;
  return {
    window,
    seriesStep: age < HOUR ? 15 * SECOND : window,
    checkStep: age < 2 * HOUR ? MINUTE : 5 * MINUTE,
    sample: age < HOUR ? 1 : age < 6 * HOUR ? 3 : 10,
    keepOk: age < HOUR,
    keepErrors: age < 2 * HOUR,
    infoLogs: age < KEEP_INFO_LOGS,
  };
}

interface Stats {
  traces: number;
  spans: number;
  indexed: number;
  points: number;
  logs: number;
}

type MetricsPayload = { resourceMetrics: unknown[] };

const fmt = (n: number) => n.toLocaleString('en-US');

/** Exponential gap to the next request at `t` (ms). */
const gap = (shop: Shop, t: number) => (-Math.log(1 - shop.rand.next()) / (RATE * shop.traffic(t))) * SECOND;

/** Whole traces grouped into batches of at most SPANS_PER_BATCH spans (parents stay with children). */
function batches(traces: SimTrace[]): SimSpan[][] {
  const out: SimSpan[][] = [];
  let batch: SimSpan[] = [];
  for (const t of traces) {
    if (batch.length && batch.length + t.spans.length > SPANS_PER_BATCH) {
      out.push(batch);
      batch = [];
    }
    batch.push(...t.spans);
  }
  if (batch.length) out.push(batch);
  return out;
}

const hasError = (t: SimTrace) => t.spans.some((s) => s.error);

export function createDemoTelemetry(opts: DemoTelemetryOptions): DemoTelemetry {
  const { ctx, app, otlpToken, datadogToken, start, log } = opts;
  const decorate = (traces: SimTrace[]) => {
    if (opts.decorate) for (const trace of traces) opts.decorate(trace);
  };
  /** Backfill/live boundary (5-minute aligned). */
  const S = Math.floor(start / (5 * MINUTE)) * 5 * MINUTE;
  const hist = createShop(start, 7);
  const live = createShop(start, 11);
  const pending: SimTrace[] = [];
  let stopped = false;
  let problems = 0;

  function problem(message: string) {
    problems++;
    if (problems <= MAX_PROBLEMS) log(`demo telemetry: ${message}`);
    else if (problems === MAX_PROBLEMS + 1) log('demo telemetry: more problems, no longer reported');
  }

  function noteInvalid(what: string, c: { invalid: number; errors: string[] }) {
    if (c.invalid) problem(`${c.invalid} ${what} dropped by conversion: ${c.errors.join('; ')}`);
  }

  // ---------------------------------------------------------------- direct writes (backfill)

  const tracker = new CumulativeTracker();

  async function storeSpans(traces: SimTrace[], keep: boolean, weight: number, stats: Stats) {
    for (const batch of batches(traces)) {
      const c = convertSpans(decodeTracesJson(tracesPayload(batch)));
      noteInvalid('spans', c);
      const res = await writeSpans(ctx, c.records, { keep, weight });
      if (res.rejected) problem(`${res.rejected} spans rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
      stats.spans += res.accepted * weight;
      if (keep) stats.indexed += res.accepted;
    }
  }

  async function storeSamples(records: MetricSampleInput[], now: number, stats: Stats) {
    for (let i = 0; i < records.length; i += 20_000) {
      const res = await ingestMetrics(ctx, records.slice(i, i + 20_000), { maxPastMs: HISTORY + HOUR, now });
      if (res.rejected) problem(`${res.rejected} metric points rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
      stats.points += res.accepted;
    }
  }

  async function storeLogs(appLogs: AppLog[], infraLogs: DdLog[], now: number, stats: Stats) {
    const records: LogInput[] = [];
    if (appLogs.length) {
      const c = convertLogs(decodeLogsJson(logsPayload(appLogs)), now);
      noteInvalid('logs', c);
      records.push(...c.records);
    }
    for (const l of infraLogs) records.push(datadogLog(l, {}, now));
    for (let i = 0; i < records.length; i += 5000) {
      const res = await writeLogs(ctx, records.slice(i, i + 5000));
      if (res.rejected) problem(`${res.rejected} logs rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
      stats.logs += res.accepted;
    }
  }

  async function backfillChunk(c0: number, c1: number, stats: Stats) {
    const now = Date.now();
    const band = bandFor(S - c1);
    const traces: SimTrace[] = [];
    for (let t = c0 + gap(hist, c0); t < c1; t += gap(hist, t)) traces.push(hist.trace(t));
    decorate(traces);
    stats.traces += traces.length;

    const windows = new MetricWindows();
    const appLogs = timedLogs(hist, c0, c1);
    const infraLogs = timedInfraLogs(hist, c0, c1);
    const groups = new Map<string, { keep: boolean; weight: number; traces: SimTrace[] }>();
    const group = (keep: boolean, weight: number, trace: SimTrace) => {
      const key = `${keep}|${weight}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { keep, weight, traces: [] }));
      g.traces.push(trace);
    };
    for (const trace of traces) {
      windows.observe(Math.floor(trace.startMs / band.window) * band.window, trace);
      appLogs.push(...traceLogs(trace));
      infraLogs.push(...traceInfraLogs(trace));
      if (hasError(trace)) group(band.keepErrors, 1, trace);
      else if (band.sample === 1) group(band.keepOk, 1, trace);
      else if (hist.rand.next() * band.sample < 1) group(false, band.sample, trace);
    }
    for (const g of groups.values()) await storeSpans(g.traces, g.keep, g.weight, stats);

    const payloads: MetricsPayload[] = [];
    for (const w of windows.starts()) {
      const p = windows.take(w, band.window);
      if (p) payloads.push(p);
    }
    for (let t = c0; t < c1; t += band.window) payloads.push(runtimePayload(hist, t));
    const otlp = convertMetrics(decodeMetricsJson({ resourceMetrics: payloads.flatMap((p) => p.resourceMetrics) }), tracker, now);
    noteInvalid('metric points', otlp);
    await storeSamples(otlp.records, now, stats);

    const series = new SeriesBatch();
    for (let t = c0; t < c1; t += band.seriesStep) agentSeries(hist, t, band.seriesStep >= MINUTE || t % MINUTE === 0, series);
    const dd = parseSeriesV2Json(series.body(), now);
    noteInvalid('series points', dd);
    await storeSamples(dd.records, now, stats);

    const runs = [];
    for (let t = c0; t < c1; t += band.checkStep) runs.push(...checkRuns(t));
    const checks = parseCheckRuns(runs, now);
    noteInvalid('check runs', checks);
    await storeSamples(checks.records, now, stats);

    await storeLogs(
      band.infoLogs ? appLogs : appLogs.filter((l) => l.level !== 'INFO'),
      band.infoLogs ? infraLogs : infraLogs.filter((l) => l.status !== 'info'),
      now,
      stats,
    );
  }

  let backfilling: Promise<string> | null = null;

  async function runBackfill(): Promise<string> {
    const began = Date.now();
    const stats: Stats = { traces: 0, spans: 0, indexed: 0, points: 0, logs: 0 };
    // Newest first, so the views people open first fill in first.
    for (let c1 = S; c1 > S - HISTORY && !stopped; c1 -= CHUNK) await backfillChunk(c1 - CHUNK, c1, stats);
    let windows = 0;
    for (;;) {
      const run = await computeMetricRollups(ctx, { maxWindows: 100_000 });
      if (!run.windows || stopped) break;
      windows += run.windows;
    }
    const secs = ((Date.now() - began) / 1000).toFixed(1);
    return (
      `Telemetry backfill: 24h in ${secs}s — ${fmt(stats.traces)} requests, ${fmt(stats.spans)} spans analysed ` +
      `(${fmt(stats.indexed)} indexed), ${fmt(stats.points)} metric points, ${fmt(stats.logs)} logs, ${fmt(windows)} rollup windows`
    );
  }

  // ---------------------------------------------------------------- intake (live)

  async function post(url: string, headers: Record<string, string>, body: unknown, what: string) {
    const res = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify(body) });
    if (res.statusCode < 200 || res.statusCode >= 300) problem(`${what}: HTTP ${res.statusCode} ${res.body.slice(0, 300)}`);
    else if (res.body.includes('partialSuccess')) problem(`${what}: ${res.body.slice(0, 300)}`);
  }
  const otlp = (path: string, body: unknown) => post(path, { authorization: `Bearer ${otlpToken}` }, body, `POST ${path}`);
  const agent = (path: string, body: unknown) => post(path, { 'dd-api-key': datadogToken }, body, `POST ${path}`);

  const windows = new MetricWindows();
  /** End of the newest flushed metric window: late traces (slow shop requests) count in the next one. */
  let flushed = S;
  let cursor = S;
  let nextArrival = S + gap(live, S);
  let nextRuntime = S;
  let nextSeries = S;
  let nextCheck = S;
  let nextHosts = S;
  let nextPrune = start + PRUNE_EVERY;

  async function tick() {
    const until = Date.now() - LAG;
    if (until <= cursor) return;
    const traces = pending.splice(0);
    while (nextArrival < until) {
      traces.push(live.trace(nextArrival));
      nextArrival += gap(live, nextArrival);
    }
    decorate(traces);

    const appLogs = timedLogs(live, cursor, until);
    const infraLogs = timedInfraLogs(live, cursor, until);
    for (const trace of traces) {
      windows.observe(Math.floor(Math.max(trace.startMs, flushed) / (10 * SECOND)) * 10 * SECOND, trace);
      appLogs.push(...traceLogs(trace));
      infraLogs.push(...traceInfraLogs(trace));
    }
    for (const batch of batches(traces)) await otlp('/v1/traces', tracesPayload(batch));
    if (appLogs.length) await otlp('/v1/logs', logsPayload(appLogs));
    if (infraLogs.length) await agent('/api/v2/logs', infraLogs);

    const resourceMetrics: unknown[] = [];
    for (const w of windows.starts()) {
      if (w + 10 * SECOND > until) break;
      const p = windows.take(w, 10 * SECOND);
      flushed = w + 10 * SECOND;
      if (p) resourceMetrics.push(...p.resourceMetrics);
    }
    for (; nextRuntime < until; nextRuntime += 10 * SECOND) resourceMetrics.push(...runtimePayload(live, nextRuntime).resourceMetrics);
    for (let i = 0; i < resourceMetrics.length; i += 400) await otlp('/v1/metrics', { resourceMetrics: resourceMetrics.slice(i, i + 400) });

    const series = new SeriesBatch();
    for (; nextSeries < until; nextSeries += 15 * SECOND) agentSeries(live, nextSeries, nextSeries % MINUTE === 0, series);
    if (series.size) await agent('/api/v2/series', series.body());
    const runs = [];
    for (; nextCheck < until; nextCheck += MINUTE) runs.push(...checkRuns(nextCheck));
    if (runs.length) await agent('/api/v1/check_run', runs);
    if (until >= nextHosts) {
      await recordHosts(ctx, hostReports(live, until), until);
      nextHosts = until + MINUTE;
    }
    cursor = until;

    if (Date.now() >= nextPrune) {
      nextPrune = Date.now() + PRUNE_EVERY;
      await prune();
    }
  }

  /** Deletes matching rows in batches of 5000 (like the retention loops). */
  async function deleteBatched(table: string, where: ReturnType<typeof sql>): Promise<number> {
    const t = sql.raw(table);
    let total = 0;
    for (;;) {
      const res = await ctx.db.execute(sql`delete from ${t} where ctid in (select ctid from ${t} where ${where} limit 5000) returning 1 as x`);
      const n = rows(res).length;
      total += n;
      if (n < 5000 || stopped) return total;
    }
  }

  /** Bounds the in-memory database: indexed spans older than 2 hours and info logs older than 3 hours go. */
  async function prune() {
    const at = (age: number) => sql`${new Date(Date.now() - age).toISOString()}::timestamptz`;
    await deleteBatched('spans', sql`start_time < ${at(KEEP_SPANS)}`);
    await deleteBatched('logs', sql`ts < ${at(KEEP_INFO_LOGS)} and status in ('info', 'debug', 'trace')`);
  }

  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;

  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      running = tick()
        .catch((err: unknown) => problem(`live feed failed: ${errorMessage(err)}`))
        .finally(() => {
          running = null;
          schedule(TICK);
        });
    }, delay);
  }

  // ---------------------------------------------------------------- shop requests

  /** The simulated flow behind a request the fake shop served, or null when it isn't instrumented. */
  function flowFor(method: string, url: URL, status: number): TraceOptions | 'bare' | null {
    switch (`${method} ${url.pathname}`) {
      case 'GET /':
        return { flow: 'home' };
      case 'GET /api/health':
        return { flow: 'health' };
      case 'GET /api/search':
        return { flow: 'search', searchTerm: url.searchParams.get('q') || undefined, root: { method: 'GET', route: '/api/search', path: '/api/search' } };
      case 'GET /api/payments/health':
        return { flow: 'payments-health' };
      case 'POST /api/login':
        return { flow: 'login' };
      case 'POST /api/cart':
        return status === 401 || status === 400 ? 'bare' : { flow: 'cart' };
      case 'POST /api/checkout':
        return status === 401 || status === 400 ? 'bare' : { flow: 'checkout', method: 'paypal', root: { method: 'POST', route: '/api/checkout', path: '/api/checkout' } };
      default:
        return null;
    }
  }

  /** A request rejected by the frontend before calling anything (401, 400): a single server span. */
  function bareTrace(req: ShopRequest, url: URL, traceId: string, parent: string | null, rootStart: number, rootMs: number): SimTrace {
    const svc = live.services.frontend;
    const span: SimSpan = {
      traceId,
      spanId: live.rand.hex(16),
      parentSpanId: parent,
      service: svc,
      pod: live.rand.pick(svc.pods),
      version: live.versionAt(svc, rootStart),
      name: `${req.method} ${url.pathname}`,
      kind: 'server',
      startMs: rootStart,
      durationMs: rootMs,
      error: false,
      statusMessage: null,
      attrs: {
        'http.request.method': req.method,
        'http.route': url.pathname,
        'url.path': url.pathname,
        'url.scheme': 'http',
        'http.response.status_code': req.status,
        'server.address': svc.name,
        'server.port': 8080,
        'network.protocol.version': '1.1',
        'client.address': `10.42.${live.rand.int(1, 9)}.${live.rand.int(2, 250)}`,
      },
      exception: null,
    };
    return { traceId, flow: url.pathname === '/api/cart' ? 'cart' : 'checkout', startMs: rootStart, spans: [span] };
  }

  function shopRequest(req: ShopRequest) {
    if (stopped || pending.length >= MAX_PENDING || req.status === 404) return;
    const url = new URL(req.url, 'http://shop.local');
    if (url.pathname.startsWith('/hooks/')) return;
    const flow = flowFor(req.method, url, req.status);
    if (!flow) return;
    const parent = TRACEPARENT.exec(req.traceparent?.trim().toLowerCase() ?? '');
    const valid = parent && !/^0+$/.test(parent[1]!) && !/^0+$/.test(parent[2]!);
    const traceId = valid ? parent[1]! : live.rand.hex(32);
    const parentSpanId = valid ? parent[2]! : null;
    const measured = Math.max(1, req.endMs - req.startMs);
    // The server span covers most of the request; the rest is network and the client.
    const rootStart = req.startMs + 0.025 * measured;
    const rootMs = 0.95 * measured;
    if (flow === 'bare') {
      pending.push(bareTrace(req, url, traceId, parentSpanId, rootStart, rootMs));
      return;
    }
    // Pick the simulated request that best matches what the shop answered, then fit it to the measured time.
    const candidates = Array.from({ length: 8 }, () => live.trace(req.startMs, { ...flow, traceId, ...(parentSpanId ? { parentSpanId } : {}) }));
    const status = (t: SimTrace) => Number(t.spans[0]!.attrs['http.response.status_code']);
    const matching = candidates.filter((t) => status(t) === req.status);
    const pool = matching.length ? matching : candidates;
    let best = pool[0]!;
    for (const t of pool) if (Math.abs(t.spans[0]!.durationMs - rootMs) < Math.abs(best.spans[0]!.durationMs - rootMs)) best = t;
    const root = best.spans[0]!;
    const k = rootMs / root.durationMs;
    const f = Math.min(k, 2.5);
    const origin = root.startMs;
    for (const s of best.spans) {
      s.startMs = rootStart + (s.startMs - origin) * f;
      s.durationMs = s === root ? rootMs : s.durationMs * f;
    }
    best.startMs = rootStart;
    pending.push(best);
  }

  // ---------------------------------------------------------------- setup

  async function registerHosts() {
    await recordHosts(ctx, hostReports(hist, S - HISTORY), S - HISTORY);
    await recordHosts(ctx, hostReports(hist, start), start);
  }

  async function announceDeploys() {
    const story = hist.story;
    const deploy = (service: string, version: string, at: number, text: string, repo = service) => ({
      title: `Deployed ${service} ${version} to ${ENV}`,
      text,
      date_happened: Math.floor(at / 1000),
      kind: 'deployment',
      service,
      env: ENV,
      version,
      tags: [`env:${ENV}`, `service:${service}`, `version:${version}`, 'kube_cluster_name:shop-prod', 'kube_namespace:shop'],
      alert_type: 'success',
      aggregation_key: `deploy:${service}`,
      source: 'argocd',
      source_type_name: 'argocd',
      url: `https://github.com/acme/${repo}/releases/tag/v${version}`,
    });
    const events = [
      deploy(
        'web-frontend',
        '1.43.0',
        story.frontendDeploy,
        'Argo CD synced `web-frontend` to `ghcr.io/acme/web-frontend:1.43.0` (3/3 pods healthy).\n\n- Product page redesign with sticky add-to-cart (#2817)\n- Lazy-load product recommendations (#2821)',
      ),
      deploy(
        'checkout',
        '2.15.0',
        story.checkoutDeploy,
        'Argo CD synced `checkout` to `ghcr.io/acme/checkout:2.15.0` (3/3 pods healthy).\n\n- Reserve inventory with `SELECT … FOR UPDATE` to stop overselling (#1194)\n- Coupon engine v2 (#1187)',
        'shop-backend',
      ),
      deploy(
        'order-worker',
        '2.15.0',
        story.checkoutDeploy + 2 * MINUTE,
        'Argo CD synced `order-worker` to `ghcr.io/acme/order-worker:2.15.0` (2/2 pods healthy).\n\n- Shared order model 2.15 (#1199)',
        'shop-backend',
      ),
      {
        title: 'products index: refresh_interval 30s → 1s',
        text: 'terraform apply on `elasticsearch/shop-search` changed `index.refresh_interval` of `products` from `30s` to `1s` so new stock shows up in search sooner (acme/infra#418).',
        date_happened: Math.floor(story.searchDrift / 1000),
        kind: 'config',
        service: 'search',
        env: ENV,
        tags: [`env:${ENV}`, 'service:search', 'elastic_cluster:shop-search', 'team:search'],
        alert_type: 'info',
        aggregation_key: 'config:elasticsearch/shop-search',
        source: 'terraform',
        source_type_name: 'terraform',
        url: 'https://github.com/acme/infra/pull/418',
      },
    ];
    for (const e of events) await agent('/api/v1/events', e);
  }

  return {
    registerHosts,
    announceDeploys,
    backfill() {
      backfilling ??= runBackfill();
      return backfilling;
    },
    startLive() {
      if (!timer && !running) schedule(0);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await Promise.allSettled([running, backfilling].filter(Boolean));
    },
    shopRequest,
  };
}
