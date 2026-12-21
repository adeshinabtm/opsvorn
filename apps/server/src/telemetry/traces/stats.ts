// Readers for the trace metrics (apm_stats), dependency stats (apm_deps) and the service catalog
// (apm_services, apm_versions): service lists, service/resource RED, versions, the service map and
// the `apmStats`/`listServices` exports used by monitors and dashboards.
//
// Resolution: minute rows are used for steps under an hour (or that are not whole hours); otherwise
// whole hours come from the hourly rows and the partial hours at the range edges from minute rows.
// Ranges older than the minute retention always use hourly rows.
import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { rows } from '../../api/helpers';
import { apmDeps, apmServices, apmStats as statsTable, apmVersions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type {
  ApmDependency,
  ApmResourceRow,
  ApmServiceSummary,
  ApmServicesResponse,
  ApmServiceType,
  ApmVersion,
  LatencyBucket,
  Point,
  RedSeries,
  RedTotals,
  ServiceMapEdge,
  ServiceMapNode,
  ServiceMapResponse,
} from '../../shared/apm';
import { getTelemetryRetention } from '../retention';
import { SKETCH_SUB, sketchApdex, sketchBinBounds, sketchQuantiles } from './sketch';
import { SERVICE_ROLLUP } from './store';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const MAX_BUCKETS = 1500;
export const DEFAULT_APDEX_T = 500;
const NICE_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MINUTE);

/** Minute-resolution stats are kept this many days (at least a week). */
export const minuteRetentionDays = (spansDays: number) => Math.max(spansDays, 7);
/** Hourly stats and error occurrences are kept this many days (at least 30). */
export const hourRetentionDays = (rollupDays: number) => Math.max(rollupDays, 30);

export interface StatWindow {
  /** Minute-aligned range [from, to). */
  from: number;
  to: number;
  /** Length of the requested range in ms (for rates). */
  rangeMs: number;
  /** Bucket size in ms, or null for totals only. */
  step: number | null;
  /** Whole hours are read from the hourly rows. */
  hourly: boolean;
  /** Minute rows before this time have been deleted. */
  minuteCutoff: number;
}

/** A round bucket size (≥ 1 minute) giving about `points` buckets over the range. */
export function pickStep(rangeMs: number, points = 120): number {
  const raw = rangeMs / Math.max(1, points);
  return NICE_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / DAY) * DAY;
}

/**
 * Normalizes a time range for the stats tables. `step` undefined picks one for ~`points` buckets;
 * null means totals only. Steps are whole minutes, at most MAX_BUCKETS buckets, and whole hours
 * when the range reaches past the minute retention.
 */
export async function statWindow(ctx: Ctx, fromMs: number, toMs: number, opts: { step?: number | null; points?: number } = {}): Promise<StatWindow> {
  const retention = await getTelemetryRetention(ctx);
  const minuteCutoff = Date.now() - minuteRetentionDays(retention.spansDays) * DAY;
  const from = Math.floor(fromMs / MINUTE) * MINUTE;
  let to = Math.ceil(toMs / MINUTE) * MINUTE;
  if (to <= from) to = from + MINUTE;
  let step: number | null;
  if (opts.step === null) step = null;
  else {
    step = opts.step && opts.step > 0 ? Math.ceil(opts.step / MINUTE) * MINUTE : pickStep(to - from, opts.points);
    step = Math.max(step, MINUTE, Math.ceil((to - from) / MAX_BUCKETS / MINUTE) * MINUTE);
    if (from < minuteCutoff) step = Math.ceil(step / HOUR) * HOUR;
  }
  return { from, to, rangeMs: Math.max(MINUTE, toMs - fromMs), step, hourly: step === null || step % HOUR === 0, minuteCutoff };
}

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

/** Rows of a stats table (res/ts columns) covering the window. */
export function windowWhere(win: StatWindow, res: AnyPgColumn, ts: AnyPgColumn): SQL {
  const range = (r: number, a: number, b: number) => (b > a ? sql`(${res} = ${r} and ${ts} >= ${at(a)} and ${ts} < ${at(b)})` : null);
  const minutes = range(60, win.from, win.to) ?? sql`false`;
  if (!win.hourly) return minutes;
  const h0 = win.from < win.minuteCutoff ? Math.floor(win.from / HOUR) * HOUR : Math.ceil(win.from / HOUR) * HOUR;
  const h1 = win.to <= win.minuteCutoff ? Math.ceil(win.to / HOUR) * HOUR : Math.floor(win.to / HOUR) * HOUR;
  if (h1 <= h0) return minutes;
  const parts = [range(3600, h0, h1), range(60, win.from, h0), range(60, h1, win.to)].filter((p): p is SQL => p !== null);
  return sql`(${sql.join(parts, sql` or `)})`;
}

/** Bucket start (epoch ms) of a timestamp column, or 0 for totals. */
export function bucketSql(win: StatWindow, ts: AnyPgColumn | SQL): SQL {
  if (win.step === null) return sql`0::float8`;
  return sql`(floor(extract(epoch from ${ts})::float8 * 1000 / ${win.step}::float8) * ${win.step}::float8)`;
}

export function bucketList(win: StatWindow): number[] {
  if (win.step === null) return [];
  const out: number[] = [];
  for (let t = Math.floor(win.from / win.step) * win.step; t < win.to; t += win.step) out.push(t);
  return out;
}

// ------------------------------------------------------------------------------------------ loading

export interface Cell {
  hits: number;
  errors: number;
  durSum: number;
  durMin: number | null;
  durMax: number | null;
  h2: number;
  h3: number;
  h4: number;
  h5: number;
}

type Hist = Map<number, number>;

export interface LoadedStats {
  /** group → bucket → counters. */
  cells: Map<string, Map<number, Cell>>;
  /** group → bucket (0 when loaded as totals) → latency sketch. */
  hists: Map<string, Map<number, Hist>>;
}

const emptyCell = (): Cell => ({ hits: 0, errors: 0, durSum: 0, durMin: null, durMax: null, h2: 0, h3: 0, h4: 0, h5: 0 });

export function mergeCells(cells: Iterable<Cell>): Cell {
  const out = emptyCell();
  for (const c of cells) {
    out.hits += c.hits;
    out.errors += c.errors;
    out.durSum += c.durSum;
    if (c.durMin !== null) out.durMin = out.durMin === null ? c.durMin : Math.min(out.durMin, c.durMin);
    if (c.durMax !== null) out.durMax = out.durMax === null ? c.durMax : Math.max(out.durMax, c.durMax);
    out.h2 += c.h2;
    out.h3 += c.h3;
    out.h4 += c.h4;
    out.h5 += c.h5;
  }
  return out;
}

export function mergeHists(hists: Iterable<Hist>): Hist {
  const out: Hist = new Map();
  for (const h of hists) for (const [bin, n] of h) out.set(bin, (out.get(bin) ?? 0) + n);
  return out;
}

/** Sketch rows fetched per query when merging latency sketches. */
const HIST_CHUNK_ROWS = 50_000;

/**
 * Loads apm_stats rows in the window matching `where`, grouped by `group` (default: one group "")
 * and by bucket. `hist` selects whether latency sketches are loaded per bucket, as totals or not at all.
 */
export async function loadStats(
  ctx: Ctx,
  win: StatWindow,
  where: SQL,
  opts: { group?: SQL; hist?: 'none' | 'total' | 'bucket'; chunkRows?: number } = {},
): Promise<LoadedStats> {
  const g = opts.group ?? sql`''`;
  const filter = sql`${windowWhere(win, statsTable.res, statsTable.ts)} and ${where}`;
  const b = bucketSql(win, statsTable.ts);
  const counters = rows<{ g: string; b: number; n: number; hits: number; errors: number; dur_sum: number; dur_min: number | null; dur_max: number | null; h2: number; h3: number; h4: number; h5: number }>(
    await ctx.db.execute(sql`
      select ${g} as g, ${b} as b, count(*)::float8 as n, sum(${statsTable.hits})::float8 as hits, sum(${statsTable.errors})::float8 as errors,
        sum(${statsTable.durSum})::float8 as dur_sum, min(${statsTable.durMin})::float8 as dur_min, max(${statsTable.durMax})::float8 as dur_max,
        sum(${statsTable.http2xx})::float8 as h2, sum(${statsTable.http3xx})::float8 as h3, sum(${statsTable.http4xx})::float8 as h4, sum(${statsTable.http5xx})::float8 as h5
      from ${statsTable} where ${filter} group by 1, 2`),
  );
  const cells = new Map<string, Map<number, Cell>>();
  for (const r of counters) {
    const group = String(r.g ?? '');
    let m = cells.get(group);
    if (!m) cells.set(group, (m = new Map()));
    m.set(Number(r.b), {
      hits: Number(r.hits),
      errors: Number(r.errors),
      durSum: Number(r.dur_sum),
      durMin: r.dur_min === null ? null : Number(r.dur_min),
      durMax: r.dur_max === null ? null : Number(r.dur_max),
      h2: Number(r.h2),
      h3: Number(r.h3),
      h4: Number(r.h4),
      h5: Number(r.h5),
    });
  }
  const hists = new Map<string, Map<number, Hist>>();
  if (opts.hist && opts.hist !== 'none' && counters.length) {
    // Sketches are merged here rather than in SQL (expanding every jsonb bin with jsonb_each and
    // grouping is ~5x slower on PGlite), in time slices so large windows don't load every row at once.
    // Slices partition the rows by ts, so their boundaries need not line up with buckets.
    const hb = opts.hist === 'bucket' ? b : sql`0::float8`;
    const total = counters.reduce((a, r) => a + Number(r.n), 0);
    const slices = Math.min(100, Math.max(1, Math.ceil(total / (opts.chunkRows ?? HIST_CHUNK_ROWS))));
    const lo = Math.floor(win.from / HOUR) * HOUR;
    const width = Math.ceil((Math.ceil(win.to / HOUR) * HOUR - lo) / slices);
    for (let i = 0; i < slices; i++) {
      const slice = [i > 0 ? sql` and ${statsTable.ts} >= ${at(lo + i * width)}` : sql``, i < slices - 1 ? sql` and ${statsTable.ts} < ${at(lo + (i + 1) * width)}` : sql``];
      const sketches = rows<{ g: string; b: number; h: string | null }>(
        await ctx.db.execute(sql`select ${g} as g, ${hb} as b, ${statsTable.hist}::text as h from ${statsTable} where ${filter}${slice[0]}${slice[1]}`),
      );
      for (const r of sketches) {
        if (!r.h) continue;
        const group = String(r.g ?? '');
        let m = hists.get(group);
        if (!m) hists.set(group, (m = new Map()));
        const bucket = Number(r.b);
        let h = m.get(bucket);
        if (!h) m.set(bucket, (h = new Map()));
        const bins = JSON.parse(r.h) as Record<string, number>;
        for (const key in bins) {
          const bin = Number(key);
          h.set(bin, (h.get(bin) ?? 0) + Number(bins[key]));
        }
      }
    }
  }
  return { cells, hists };
}

const QUANTILES = [0.5, 0.75, 0.9, 0.95, 0.99];

export function redTotals(cell: Cell, hist: Hist | null | undefined, rangeMs: number, apdexT = DEFAULT_APDEX_T): RedTotals {
  const [p50, p75, p90, p95, p99] = hist && hist.size ? sketchQuantiles(hist, QUANTILES, cell.durMin, cell.durMax) : [null, null, null, null, null];
  return {
    requests: cell.hits,
    rps: cell.hits / (rangeMs / 1000),
    errors: cell.errors,
    errorRate: cell.hits ? (cell.errors / cell.hits) * 100 : 0,
    avgMs: cell.hits ? cell.durSum / cell.hits : null,
    minMs: cell.durMin,
    maxMs: cell.durMax,
    p50: p50 ?? null,
    p75: p75 ?? null,
    p90: p90 ?? null,
    p95: p95 ?? null,
    p99: p99 ?? null,
    apdex: hist && hist.size ? sketchApdex(hist, apdexT) : null,
    totalMs: cell.durSum,
  };
}

export function redSeries(win: StatWindow, cells: Map<number, Cell> | undefined, hists: Map<number, Hist> | undefined): RedSeries {
  const out: RedSeries = {
    step: win.step ?? 0,
    requests: [],
    errors: [],
    errorRate: [],
    avg: [],
    p50: [],
    p75: [],
    p90: [],
    p95: [],
    p99: [],
    max: [],
    status: { '2xx': [], '3xx': [], '4xx': [], '5xx': [], other: [] },
  };
  for (const b of bucketList(win)) {
    const c = cells?.get(b);
    const h = hists?.get(b);
    const [p50, p75, p90, p95, p99] = c && h && h.size ? sketchQuantiles(h, QUANTILES, c.durMin, c.durMax) : [null, null, null, null, null];
    out.requests.push([b, c?.hits ?? 0]);
    out.errors.push([b, c?.errors ?? 0]);
    out.errorRate.push([b, c && c.hits ? (c.errors / c.hits) * 100 : null]);
    out.avg.push([b, c && c.hits ? c.durSum / c.hits : null]);
    out.p50.push([b, p50 ?? null]);
    out.p75.push([b, p75 ?? null]);
    out.p90.push([b, p90 ?? null]);
    out.p95.push([b, p95 ?? null]);
    out.p99.push([b, p99 ?? null]);
    out.max.push([b, c?.durMax ?? null]);
    out.status['2xx'].push([b, c?.h2 ?? 0]);
    out.status['3xx'].push([b, c?.h3 ?? 0]);
    out.status['4xx'].push([b, c?.h4 ?? 0]);
    out.status['5xx'].push([b, c?.h5 ?? 0]);
    out.status.other.push([b, c ? Math.max(0, c.hits - c.h2 - c.h3 - c.h4 - c.h5) : 0]);
  }
  return out;
}

function sparkline(win: StatWindow, cells: Map<number, Cell> | undefined, value: (c: Cell) => number = (c) => c.hits): Point[] {
  return bucketList(win).map((b) => {
    const c = cells?.get(b);
    return [b, c ? value(c) : 0];
  });
}

const envFilter = (col: AnyPgColumn, env: string | null | undefined) => (env ? sql` and ${col} = ${env}` : sql``);

// ------------------------------------------------------------------------------------------ catalog

const TYPE_RANK: Record<string, number> = { custom: 0, queue: 1, rpc: 2, web: 3 };

interface CatalogEntry {
  service: string;
  type: ApmServiceType;
  language: string | null;
  envs: string[];
  firstSeen: number;
  lastSeen: number;
}

async function loadCatalog(ctx: Ctx, env?: string | null, service?: string): Promise<Map<string, CatalogEntry>> {
  const list = rows<{ service: string; env: string; type: string; language: string | null; first: number; last: number }>(
    await ctx.db.execute(sql`
      select ${apmServices.service} as service, ${apmServices.env} as env, ${apmServices.type} as type, ${apmServices.language} as language,
        (extract(epoch from ${apmServices.firstSeenAt}) * 1000)::float8 as first, (extract(epoch from ${apmServices.lastSeenAt}) * 1000)::float8 as last
      from ${apmServices} where true${envFilter(apmServices.env, env)}${service ? sql` and ${apmServices.service} = ${service}` : sql``}`),
  );
  const out = new Map<string, CatalogEntry>();
  for (const r of list) {
    let e = out.get(r.service);
    if (!e) out.set(r.service, (e = { service: r.service, type: 'custom', language: null, envs: [], firstSeen: r.first, lastSeen: r.last }));
    if ((TYPE_RANK[r.type] ?? 0) > (TYPE_RANK[e.type] ?? 0)) e.type = r.type as ApmServiceType;
    e.language ??= r.language;
    if (r.env && !e.envs.includes(r.env)) e.envs.push(r.env);
    e.firstSeen = Math.min(e.firstSeen, r.first);
    e.lastSeen = Math.max(e.lastSeen, r.last);
  }
  for (const e of out.values()) e.envs.sort();
  return out;
}

/** Environments seen in traces, most recently active first. */
export async function listEnvs(ctx: Ctx): Promise<Array<{ env: string; services: number; lastSeen: number }>> {
  return rows<{ env: string; services: number; lastSeen: number }>(
    await ctx.db.execute(sql`
      select ${apmServices.env} as env, count(distinct ${apmServices.service})::int as services, (extract(epoch from max(${apmServices.lastSeenAt})) * 1000)::float8 as "lastSeen"
      from ${apmServices} where ${apmServices.env} <> '' group by 1 order by 3 desc`),
  );
}

const PEER_TYPES: Record<string, ApmServiceType> = { db: 'db', cache: 'cache', queue: 'queue', http: 'http', rpc: 'rpc', service: 'service' };

interface PeerTotals {
  name: string;
  type: ApmServiceType;
  cells: Map<number, Cell>;
  /** Start of the latest stats bucket (minute or hour) with calls to the peer, epoch ms. */
  lastSeen: number | null;
}

/**
 * Inferred services (databases, caches, queues, external APIs) seen by client/producer spans,
 * excluding peers that resolve to instrumented services.
 */
async function loadInferred(ctx: Ctx, win: StatWindow, env: string | null | undefined, instrumented: Set<string>, only?: string): Promise<Map<string, PeerTotals>> {
  const range = windowWhere(win, apmDeps.res, apmDeps.ts);
  const b = bucketSql(win, apmDeps.ts);
  const peerRows = rows<{ callee: string; type: string; b: number; calls: number; errors: number; dur: number; last: number }>(
    await ctx.db.execute(sql`
      select ${apmDeps.callee} as callee, max(${apmDeps.calleeType}) as type, ${b} as b, sum(${apmDeps.calls})::float8 as calls,
        sum(${apmDeps.errors})::float8 as errors, sum(${apmDeps.durSum})::float8 as dur, (extract(epoch from max(${apmDeps.ts})) * 1000)::float8 as last
      from ${apmDeps}
      where ${range} and ${apmDeps.kind} = 'peer'${envFilter(apmDeps.env, env)}${only ? sql` and ${apmDeps.callee} = ${only}` : sql``}
        and not exists (select 1 from ${apmDeps} d2 where d2.kind = 'call' and d2.peer = ${apmDeps.callee} and d2.caller = ${apmDeps.caller}
          and d2.res = ${apmDeps.res} and d2.ts = ${apmDeps.ts})
      group by 1, 3`),
  );
  // Peers that some caller resolved to an instrumented service anywhere in the window.
  const aliased = new Set(
    rows<{ peer: string }>(
      await ctx.db.execute(sql`select distinct ${apmDeps.peer} as peer from ${apmDeps} where ${range} and ${apmDeps.kind} = 'call' and ${apmDeps.peer} <> ''${envFilter(apmDeps.env, env)}`),
    ).map((r) => r.peer),
  );
  const out = new Map<string, PeerTotals>();
  for (const r of peerRows) {
    if (instrumented.has(r.callee) || (aliased.has(r.callee) && r.type !== 'queue')) continue;
    let p = out.get(r.callee);
    if (!p) out.set(r.callee, (p = { name: r.callee, type: PEER_TYPES[r.type] ?? 'http', cells: new Map(), lastSeen: null }));
    if (r.last !== null && Number(r.last) > (p.lastSeen ?? 0)) p.lastSeen = Number(r.last);
    const c = p.cells.get(Number(r.b)) ?? emptyCell();
    c.hits += Number(r.calls);
    c.errors += Number(r.errors);
    c.durSum += Number(r.dur);
    p.cells.set(Number(r.b), c);
  }
  return out;
}

export interface CatalogOptions {
  from: number;
  to: number;
  env?: string | null;
  apdexT?: number;
  /** Include inferred services (databases, caches, queues, external APIs). Default true. */
  inferred?: boolean;
  /** Sparkline buckets. */
  points?: number;
}

export async function serviceCatalog(ctx: Ctx, opts: CatalogOptions): Promise<ApmServicesResponse> {
  const apdexT = opts.apdexT ?? DEFAULT_APDEX_T;
  const win = await statWindow(ctx, opts.from, opts.to, { points: opts.points ?? 30 });
  const [stats, catalog] = await Promise.all([
    loadStats(ctx, win, sql`${statsTable.resource} = ${SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}`, { group: sql`${statsTable.service}`, hist: 'total' }),
    loadCatalog(ctx, opts.env),
  ]);
  const services: ApmServiceSummary[] = [];
  const names = new Set<string>([...stats.cells.keys()]);
  for (const e of catalog.values()) if (e.lastSeen >= win.from && e.firstSeen <= win.to) names.add(e.service);
  for (const name of names) {
    const cells = stats.cells.get(name);
    const total = mergeCells(cells?.values() ?? []);
    const meta = catalog.get(name);
    services.push({
      service: name,
      type: meta?.type ?? 'custom',
      inferred: false,
      language: meta?.language ?? null,
      envs: meta?.envs ?? [],
      ...redTotals(total, stats.hists.get(name)?.get(0), win.rangeMs, apdexT),
      sparkline: sparkline(win, cells),
      lastSeen: meta?.lastSeen ?? null,
    });
  }
  if (opts.inferred !== false) {
    const instrumented = new Set([...names, ...catalog.keys()]);
    for (const p of (await loadInferred(ctx, win, opts.env, instrumented)).values()) {
      const total = mergeCells(p.cells.values());
      services.push({
        service: p.name,
        type: p.type,
        inferred: true,
        language: null,
        envs: [],
        ...redTotals(total, null, win.rangeMs, apdexT),
        sparkline: sparkline(win, p.cells),
        lastSeen: p.lastSeen,
      });
    }
  }
  services.sort((a, b) => b.requests - a.requests || a.service.localeCompare(b.service));
  return { from: win.from, to: win.to, step: win.step ?? 0, apdexT, services };
}

/** Instrumented services active in the range with basic RED (for pickers and monitors). */
export async function listServices(ctx: Ctx, opts: { from: number; to: number; env?: string | null }): Promise<ApmServiceSummary[]> {
  return (await serviceCatalog(ctx, { ...opts, inferred: false })).services;
}

export interface ApmStatsResult {
  /** Bucket size in ms. */
  step: number;
  /** Requests (entry spans) per bucket. */
  requests: Point[];
  /** Errors per bucket. */
  errors: Point[];
  /** Error percentage (0–100) per bucket; null without requests. */
  errorRate: Point[];
  p50: Point[];
  p75: Point[];
  p90: Point[];
  p95: Point[];
  p99: Point[];
  avg: Point[];
  max: Point[];
  totals: RedTotals;
}

/**
 * Service (or service + resource) RED from the trace metrics: 100 % of traffic, independent of span
 * retention. Latencies in ms (percentiles within ±3.125 %), error rates in percent.
 */
export async function apmStats(
  ctx: Ctx,
  opts: { service: string; env?: string | null; resource?: string | null; version?: string | null; from: number; to: number; step?: number; apdexT?: number },
): Promise<ApmStatsResult> {
  const win = await statWindow(ctx, opts.from, opts.to, { step: opts.step });
  const where = sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} = ${opts.resource || SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}${
    opts.version ? sql` and ${statsTable.version} = ${opts.version}` : sql``
  }`;
  const stats = await loadStats(ctx, win, where, { hist: 'bucket' });
  const cells = stats.cells.get('');
  const hists = stats.hists.get('');
  const series = redSeries(win, cells, hists);
  const totalHist = mergeHists(hists?.values() ?? []);
  return {
    step: series.step,
    requests: series.requests,
    errors: series.errors,
    errorRate: series.errorRate,
    p50: series.p50,
    p75: series.p75,
    p90: series.p90,
    p95: series.p95,
    p99: series.p99,
    avg: series.avg,
    max: series.max,
    totals: redTotals(mergeCells(cells?.values() ?? []), totalHist, win.rangeMs, opts.apdexT),
  };
}

// ------------------------------------------------------------------------------------------ service detail

export interface ServiceStats {
  service: string;
  type: ApmServiceType;
  inferred: boolean;
  language: string | null;
  envs: string[];
  lastSeen: number | null;
  totals: RedTotals;
  series: RedSeries;
}

/** RED for an instrumented service, or for an inferred one from the callers' dependency stats. */
export async function serviceStats(
  ctx: Ctx,
  opts: { service: string; env?: string | null; version?: string | null; from: number; to: number; step?: number; apdexT?: number },
): Promise<ServiceStats | null> {
  const catalog = await loadCatalog(ctx, null, opts.service);
  const meta = catalog.get(opts.service);
  const win = await statWindow(ctx, opts.from, opts.to, { step: opts.step });
  if (meta) {
    const where = sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} = ${SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}${
      opts.version ? sql` and ${statsTable.version} = ${opts.version}` : sql``
    }`;
    const stats = await loadStats(ctx, win, where, { hist: 'bucket' });
    const cells = stats.cells.get('');
    const hists = stats.hists.get('');
    return {
      service: opts.service,
      type: meta.type,
      inferred: false,
      language: meta.language,
      envs: meta.envs,
      lastSeen: meta.lastSeen,
      totals: redTotals(mergeCells(cells?.values() ?? []), mergeHists(hists?.values() ?? []), win.rangeMs, opts.apdexT),
      series: redSeries(win, cells, hists),
    };
  }
  const peers = await loadInferred(ctx, win, opts.env, new Set(), opts.service);
  const peer = peers.get(opts.service);
  if (!peer) return null;
  return {
    service: opts.service,
    type: peer.type,
    inferred: true,
    language: null,
    envs: [],
    lastSeen: peer.lastSeen,
    totals: redTotals(mergeCells(peer.cells.values()), null, win.rangeMs, opts.apdexT),
    series: redSeries(win, peer.cells, undefined),
  };
}

/** Versions of a service with their first/last seen times and RED in the range. */
export async function serviceVersions(ctx: Ctx, opts: { service: string; env?: string | null; from: number; to: number }): Promise<ApmVersion[]> {
  const list = rows<{ version: string; first: number; last: number }>(
    await ctx.db.execute(sql`
      select ${apmVersions.version} as version, (extract(epoch from min(${apmVersions.firstSeenAt})) * 1000)::float8 as first,
        (extract(epoch from max(${apmVersions.lastSeenAt})) * 1000)::float8 as last
      from ${apmVersions} where ${apmVersions.service} = ${opts.service}${envFilter(apmVersions.env, opts.env)} group by 1`),
  );
  const win = await statWindow(ctx, opts.from, opts.to, { step: null });
  const stats = await loadStats(ctx, win, sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} = ${SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}`, {
    group: sql`${statsTable.version}`,
    hist: 'total',
  });
  const out: ApmVersion[] = [];
  for (const v of list) {
    const cells = stats.cells.get(v.version);
    if (!cells && (v.last < opts.from || v.first > opts.to)) continue;
    const t = redTotals(mergeCells(cells?.values() ?? []), stats.hists.get(v.version)?.get(0), win.rangeMs);
    out.push({ version: v.version, firstSeen: v.first, lastSeen: v.last, requests: t.requests, errorRate: t.errorRate, p95: t.p95 });
  }
  return out.sort((a, b) => a.firstSeen - b.firstSeen);
}

/** Entry-span resources of a service with RED and sparklines. */
export async function serviceResources(
  ctx: Ctx,
  opts: { service: string; env?: string | null; version?: string | null; from: number; to: number; apdexT?: number },
): Promise<ApmResourceRow[]> {
  const win = await statWindow(ctx, opts.from, opts.to, { points: 30 });
  const where = sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} <> ${SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}${
    opts.version ? sql` and ${statsTable.version} = ${opts.version}` : sql``
  }`;
  const stats = await loadStats(ctx, win, where, { group: sql`${statsTable.resource}`, hist: 'total' });
  const out: ApmResourceRow[] = [];
  let total = 0;
  for (const [resource, cells] of stats.cells) {
    const t = redTotals(mergeCells(cells.values()), stats.hists.get(resource)?.get(0), win.rangeMs, opts.apdexT);
    total += t.totalMs;
    out.push({ resource, ...t, timeShare: 0, sparkline: sparkline(win, cells) });
  }
  for (const r of out) r.timeShare = total > 0 ? (r.totalMs / total) * 100 : 0;
  return out.sort((a, b) => b.totalMs - a.totalMs);
}

// ------------------------------------------------------------------------------------------ service map

interface DepRow {
  caller: string;
  callee: string;
  kind: 'peer' | 'call' | 'async' | 'direct';
  peer: string;
  type: string;
  calls: number;
  errors: number;
  dur: number;
}

/**
 * Builds the service graph from the dependency stats:
 * - "call" rows (client span → server entry span) are caller → service edges; the client span's
 *   peer (a host name, say) is then known to be that service and its "peer" rows are not repeated;
 * - other "peer" rows become edges to inferred nodes (databases, caches, external APIs), or to the
 *   service of that name;
 * - producers publish to queue nodes, and "async" rows (producer → consumer) link the queue to the
 *   consuming service;
 * - "direct" rows (any other cross-service parent/child) are plain edges.
 * Instrumented nodes get RED from the trace metrics; inferred nodes from their incoming calls.
 */
export async function serviceMap(ctx: Ctx, opts: { from: number; to: number; env?: string | null }): Promise<ServiceMapResponse> {
  const win = await statWindow(ctx, opts.from, opts.to, { step: null });
  const [depRows, stats, catalog] = await Promise.all([
    ctx.db.execute(sql`
      select ${apmDeps.caller} as caller, ${apmDeps.callee} as callee, ${apmDeps.kind} as kind, ${apmDeps.peer} as peer, max(${apmDeps.calleeType}) as type,
        sum(${apmDeps.calls})::float8 as calls, sum(${apmDeps.errors})::float8 as errors, sum(${apmDeps.durSum})::float8 as dur
      from ${apmDeps} where ${windowWhere(win, apmDeps.res, apmDeps.ts)}${envFilter(apmDeps.env, opts.env)}
      group by 1, 2, 3, 4`),
    loadStats(ctx, win, sql`${statsTable.resource} = ${SERVICE_ROLLUP}${envFilter(statsTable.env, opts.env)}`, { group: sql`${statsTable.service}`, hist: 'total' }),
    loadCatalog(ctx, opts.env),
  ]);
  const deps = rows<DepRow>(depRows);
  const instrumented = new Set<string>([...stats.cells.keys(), ...catalog.keys()]);
  const aliased = new Set(deps.filter((d) => d.kind === 'call' && d.peer).map((d) => `${d.caller}\u0000${d.peer}`));
  const queues = new Set(deps.filter((d) => d.kind === 'peer' && d.type === 'queue').map((d) => d.callee));
  const inferred = new Map<string, ApmServiceType>();
  const edges = new Map<string, ServiceMapEdge & { dur: number }>();
  const addEdge = (source: string, target: string, d: DepRow, mode: 'sync' | 'async') => {
    if (source === target) return;
    const key = `${source}\u0000${target}`;
    let e = edges.get(key);
    if (!e) edges.set(key, (e = { source, target, calls: 0, rps: 0, errors: 0, errorRate: 0, avgMs: null, mode, dur: 0 }));
    e.calls += Number(d.calls);
    e.errors += Number(d.errors);
    e.dur += Number(d.dur);
  };
  for (const d of deps) {
    switch (d.kind) {
      case 'peer': {
        if (d.type === 'queue') {
          if (!instrumented.has(d.callee)) inferred.set(d.callee, 'queue');
          addEdge(d.caller, d.callee, d, 'async');
        } else if (!aliased.has(`${d.caller}\u0000${d.callee}`)) {
          if (!instrumented.has(d.callee)) inferred.set(d.callee, PEER_TYPES[d.type] ?? 'http');
          addEdge(d.caller, d.callee, d, 'sync');
        }
        break;
      }
      case 'call':
        addEdge(d.caller, d.callee, d, 'sync');
        break;
      case 'async':
        if (d.peer && (queues.has(d.peer) || !instrumented.has(d.peer))) {
          if (!instrumented.has(d.peer)) inferred.set(d.peer, 'queue');
          addEdge(d.peer, d.callee, d, 'async');
        } else addEdge(d.caller, d.callee, d, 'async');
        break;
      default:
        addEdge(d.caller, d.callee, d, 'sync');
    }
  }
  const seconds = win.rangeMs / 1000;
  const outEdges: ServiceMapEdge[] = [...edges.values()].map(({ dur, ...e }) => ({
    ...e,
    rps: e.calls / seconds,
    errorRate: e.calls ? (e.errors / e.calls) * 100 : 0,
    avgMs: e.calls ? dur / e.calls : null,
  }));
  const ids = new Set<string>([...stats.cells.keys()]);
  for (const e of outEdges) {
    ids.add(e.source);
    ids.add(e.target);
  }
  const nodes: ServiceMapNode[] = [];
  for (const id of ids) {
    const type = inferred.get(id);
    if (type && !instrumented.has(id)) {
      const incoming = outEdges.filter((e) => e.target === id);
      const calls = incoming.reduce((s, e) => s + e.calls, 0);
      const errors = incoming.reduce((s, e) => s + e.errors, 0);
      const dur = incoming.reduce((s, e) => s + (e.avgMs ?? 0) * e.calls, 0);
      nodes.push({ id, type, inferred: true, requests: calls, rps: calls / seconds, errors, errorRate: calls ? (errors / calls) * 100 : 0, avgMs: calls ? dur / calls : null, p95: null });
      continue;
    }
    const t = redTotals(mergeCells(stats.cells.get(id)?.values() ?? []), stats.hists.get(id)?.get(0), win.rangeMs);
    nodes.push({ id, type: catalog.get(id)?.type ?? 'custom', inferred: false, requests: t.requests, rps: t.rps, errors: t.errors, errorRate: t.errorRate, avgMs: t.avgMs, p95: t.p95 });
  }
  nodes.sort((a, b) => a.id.localeCompare(b.id));
  outEdges.sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  return { from: win.from, to: win.to, nodes, edges: outEdges };
}

/** Downstream dependencies and upstream callers of a service, from the service map. */
export async function serviceDependencies(ctx: Ctx, opts: { service: string; from: number; to: number; env?: string | null }): Promise<{ downstream: ApmDependency[]; upstream: ApmDependency[] }> {
  const map = await serviceMap(ctx, opts);
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const dep = (name: string, e: ServiceMapEdge): ApmDependency => ({
    name,
    type: byId.get(name)?.type ?? 'custom',
    inferred: byId.get(name)?.inferred ?? false,
    calls: e.calls,
    rps: e.rps,
    errors: e.errors,
    errorRate: e.errorRate,
    avgMs: e.avgMs,
    mode: e.mode,
  });
  return {
    downstream: map.edges.filter((e) => e.source === opts.service).map((e) => dep(e.target, e)).sort((a, b) => b.calls - a.calls),
    upstream: map.edges.filter((e) => e.target === opts.service).map((e) => dep(e.source, e)).sort((a, b) => b.calls - a.calls),
  };
}

// ------------------------------------------------------------------------------------------ latency

/**
 * Display histogram from a latency sketch: sketch bins are merged into log-scale buckets (4, 2 or 1
 * per power of two so there are at most `maxBuckets`), contiguous from the fastest to the slowest.
 */
export function latencyDistribution(hist: Map<number, number>, maxBuckets = 60): LatencyBucket[] {
  const bins = [...hist.entries()].filter(([, n]) => n > 0);
  if (!bins.length) return [];
  let perGroup = SKETCH_SUB / 4;
  const groupOf = (bin: number) => (bin <= 0 ? -1 : Math.floor((bin - 1) / perGroup));
  const span = () => {
    const gs = bins.map(([b]) => groupOf(b));
    return Math.max(...gs) - Math.min(...gs) + 1;
  };
  while (perGroup < SKETCH_SUB && span() > maxBuckets) perGroup *= 2;
  const counts = new Map<number, number>();
  for (const [bin, n] of bins) counts.set(groupOf(bin), (counts.get(groupOf(bin)) ?? 0) + n);
  const groups = [...counts.keys()];
  const lo = Math.min(...groups);
  const hi = Math.max(...groups);
  const out: LatencyBucket[] = [];
  for (let g = lo; g <= hi; g++) {
    const bounds: [number, number] = g < 0 ? [0, 0.001] : [sketchBinBounds(g * perGroup + 1)[0], sketchBinBounds(g * perGroup + perGroup)[1]];
    out.push({ fromMs: bounds[0], toMs: bounds[1], count: counts.get(g) ?? 0 });
  }
  return out;
}

/** RED series, totals, the latency distribution and the merged latency sketch of one resource of a service. */
export async function resourceStats(
  ctx: Ctx,
  opts: { service: string; resource: string; env?: string | null; from: number; to: number; step?: number; apdexT?: number },
): Promise<{ totals: RedTotals; series: RedSeries; latency: LatencyBucket[]; sketch: Map<number, number> }> {
  const win = await statWindow(ctx, opts.from, opts.to, { step: opts.step });
  const stats = await loadStats(ctx, win, sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} = ${opts.resource}${envFilter(statsTable.env, opts.env)}`, {
    hist: 'bucket',
  });
  const cells = stats.cells.get('');
  const hists = stats.hists.get('');
  const total = mergeHists(hists?.values() ?? []);
  return {
    totals: redTotals(mergeCells(cells?.values() ?? []), total, win.rangeMs, opts.apdexT),
    series: redSeries(win, cells, hists),
    latency: latencyDistribution(total),
    sketch: total,
  };
}
