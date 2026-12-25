// Anomaly detectors. Each compares the last 10 minutes (W) with the two hours before (B, twelve
// 10-minute blocks) using robust statistics, and returns findings plus the keys it evaluated (so the
// engine can resolve insights whose metric is back to normal). Every query uses explicit time ranges
// derived from `now`, so detection can be replayed over historical data.
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { apmServices, apmStats as statsTable, apmVersions, errorIssues, errorStats, logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { formatSearchTerm } from '../../shared/search';
import type { Point } from '../../shared/apm';
import type { InsightDetails, InsightEvidence, InsightKind, InsightSeverity, InsightUnit } from '../../shared/insights';
import { logTemplate } from '../logs/fingerprint';
import { sketchQuantiles } from '../traces/sketch';
import { loadStats, mergeCells, mergeHists, type Cell, type StatWindow } from '../traces/stats';
import { SERVICE_ROLLUP } from '../traces/store';
import { binomialZ, dispersion, mad, median, poissonZ, robustBand, round, twoProportionZ } from './baseline';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** Detection window and baseline block size. */
export const BLOCK = 10 * MINUTE;
export const BASELINE_BLOCKS = 12;
/** Resolution of evidence series. */
export const POINT_STEP = 2 * MINUTE;
/** Services (service/env groups) evaluated per run, busiest first. */
export const MAX_GROUPS = 30;
/** Endpoints evaluated per service. */
export const TOP_RESOURCES = 5;

type Hist = Map<number, number>;

// ------------------------------------------------------------------------------------------ thresholds

export const THRESHOLDS = {
  errorRate: { minHits: 100, minErrors: 10, minDeltaPp: 2, minRatio: 2, minZ: 4, holdDeltaPp: 1, holdRatio: 1.5, holdZ: 2.5 },
  latency: { minHits: 100, minRatio: 1.5, minDeltaMs: 50, holdRatio: 1.25, holdDeltaMs: 25, p99MinHits: 500, p99Ratio: 2, p99DeltaMs: 100 },
  throughput: { minExpectedRps: 1, dropRatio: 0.4, holdDropRatio: 0.6, surgeRatio: 2.5, surgeDeltaRps: 2, holdSurgeRatio: 1.8 },
  issues: { newMin: 20, regressionMin: 5, spikeMin: 20, spikeRatio: 5, holdMin: 5 },
  logs: { spikeMin: 50, spikeRatio: 3, spikeZ: 5, holdRatio: 2, holdMin: 20, patternMin: 20, holdPatternMin: 5, baselineBlocks: 6 },
  deployment: { minHits: 100, minDeltaPp: 2, minRatio: 1.5, minZ: 4, p95Ratio: 1.5, p95DeltaMs: 50, openWithinMs: 60 * MINUTE, lookbackMs: 6 * HOUR },
} as const;

// ------------------------------------------------------------------------------------------ types

export interface DetectionWindows {
  now: number;
  /** End of the last complete 2-minute bucket. */
  end: number;
  wFrom: number;
  wTo: number;
  bFrom: number;
  bTo: number;
}

export function detectionWindows(now: number): DetectionWindows {
  // Aligned to the evidence step so 2-minute buckets line up with the windows.
  const end = Math.floor((now - 15_000) / POINT_STEP) * POINT_STEP;
  return { now, end, wFrom: end - BLOCK, wTo: end, bFrom: end - BLOCK * (BASELINE_BLOCKS + 1), bTo: end - BLOCK };
}

/** What the engine knows about an open (active) insight. */
export interface ActiveInsight {
  id: string;
  key: string;
  kind: InsightKind;
  service: string | null;
  env: string | null;
  resource: string | null;
  startedAt: number;
  expected: number | null;
  unit?: string | null;
  details: InsightDetails;
}

export interface SpanSet {
  query: string;
  from: number;
  to: number;
  entryOnly: boolean;
  label: string;
}

export interface LogSet {
  service: string;
  env: string | null;
  statuses: string[] | null;
  fingerprint?: string | null;
  from: number;
  to: number;
  label: string;
}

/** Inputs for the root cause analysis of a finding. */
export type RcaSpec =
  | { type: 'spans'; selection: SpanSet; baselines: SpanSet[]; downstream: boolean }
  | { type: 'logs'; selection: LogSet; baselines: LogSet[] }
  | { type: 'stats'; service: string; env: string; from: number; to: number; baselineFrom: number; baselineTo: number }
  | { type: 'none' };

export interface Finding {
  key: string;
  kind: InsightKind;
  service: string | null;
  env: string | null;
  resource: string | null;
  severity: InsightSeverity;
  title: string;
  summary: string;
  startedAt: number;
  observed: number | null;
  expected: number | null;
  unit: InsightUnit;
  evidence: InsightEvidence;
  details: InsightDetails;
  rca: RcaSpec;
  /** Only the relaxed "has not recovered" test holds (an open insight). */
  continuing: boolean;
}

export interface DetectorOutput {
  findings: Finding[];
  /** Keys evaluated in this run (with enough data to tell normal from anomalous). */
  checked: Set<string>;
  /** Service/env groups evaluated. */
  groups: number;
}

export interface DetectInput {
  ctx: Ctx;
  w: DetectionWindows;
  active: Map<string, ActiveInsight>;
}

// ------------------------------------------------------------------------------------------ formatting

export const fmtPct = (v: number) => `${v >= 10 ? v.toFixed(1) : v.toFixed(2)}%`;
export const fmtMs = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10_000 ? 0 : 2)} s` : `${Math.round(v)} ms`);
export const fmtRps = (v: number) => `${v >= 10 ? v.toFixed(0) : v.toFixed(2)} req/s`;
export const fmtCount = (v: number) => Math.round(v).toLocaleString('en-US');
const where = (resource: string | null) => (resource ? ` · ${resource}` : '');
const minutesAgo = (w: DetectionWindows, t: number) => `${Math.max(1, Math.round((w.wTo - t) / MINUTE))} min`;
export const envPart = (env: string) => (env ? ` env:${env}` : '');

export function groupKey(kind: InsightKind, service: string, env: string, resource?: string | null): string {
  return `${kind}:${service}:${env}${resource ? `:${resource}` : ''}`;
}

/** Span query for a service (and endpoint). */
export function spanScope(service: string, env: string, resource?: string | null): string {
  const parts = [formatSearchTerm('service', service)];
  if (env) parts.push(formatSearchTerm('env', env));
  if (resource) parts.push(formatSearchTerm('resource_name', resource));
  return parts.join(' ');
}

// ------------------------------------------------------------------------------------------ series helpers

interface Series {
  cells: Map<number, Cell>;
  hists: Map<number, Hist>;
}

interface Block {
  cell: Cell;
  hist: Hist;
}

function blockOf(s: Series, from: number, to: number): Block {
  const cells: Cell[] = [];
  const hists: Hist[] = [];
  for (let t = from; t < to; t += POINT_STEP) {
    const c = s.cells.get(t);
    if (c) cells.push(c);
    const h = s.hists.get(t);
    if (h) hists.push(h);
  }
  return { cell: mergeCells(cells), hist: mergeHists(hists) };
}

function baselineBlocks(s: Series, w: DetectionWindows): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < BASELINE_BLOCKS; i++) out.push(blockOf(s, w.bFrom + i * BLOCK, w.bFrom + (i + 1) * BLOCK));
  return out;
}

const quantile = (b: Block, q: number): number | null => (b.hist.size ? (sketchQuantiles(b.hist, [q], b.cell.durMin, b.cell.durMax)[0] ?? null) : null);
const rate = (c: Cell) => (c.hits ? (c.errors / c.hits) * 100 : 0);

function pointTimes(w: DetectionWindows): number[] {
  const out: number[] = [];
  for (let t = w.bFrom; t < w.wTo; t += POINT_STEP) out.push(t);
  return out;
}

function seriesPoints(s: Series, w: DetectionWindows, value: (c: Cell, h: Hist | undefined) => number | null): Point[] {
  return pointTimes(w).map((t) => {
    const c = s.cells.get(t);
    return [t, c && c.hits ? value(c, s.hists.get(t)) : null];
  });
}

/** Display band from the evidence points before the window (median ± 3 MAD). */
function displayBand(points: Point[], w: DetectionWindows, expected: number | null): { lower: number | null; upper: number | null } {
  const before = points.filter(([t, v]) => t < w.wFrom && v !== null).map(([, v]) => v as number);
  if (expected === null || before.length < 4) return { lower: null, upper: null };
  const spread = mad(before);
  return { lower: Math.max(0, round(expected - 3 * spread, 4)), upper: round(expected + 3 * spread, 4) };
}

/**
 * Estimated start: walking back from the window end until two consecutive normal points (points with
 * too little data are skipped), at most an hour back, the point where the cumulative excess over
 * `threshold` peaks (a CUSUM change point), so noisy blips just before a sustained increase don't
 * pull the start earlier.
 */
export function estimateStart(points: Point[], threshold: number, opts: { end: number; weights?: Map<number, number>; minWeight?: number }): number {
  let start = opts.end - BLOCK;
  let normal = 0;
  let sum = 0;
  let best = -Infinity;
  for (let i = points.length - 1; i >= 0; i--) {
    const [t, v] = points[i]!;
    if (t < opts.end - HOUR) break;
    if (v === null || (opts.weights && (opts.weights.get(t) ?? 0) < (opts.minWeight ?? 0))) continue;
    sum += v - threshold;
    if (v >= threshold) {
      normal = 0;
      if (sum >= best) {
        best = sum;
        start = t;
      }
    } else if (++normal >= 2) break;
  }
  return start;
}

const evidenceOf = (
  w: DetectionWindows,
  metric: string,
  unit: InsightUnit,
  points: Point[],
  expected: number | null,
  extra: Partial<InsightEvidence> = {},
): InsightEvidence => ({
  metric,
  unit,
  step: POINT_STEP,
  points: points.map(([t, v]) => [t, v === null ? null : round(v, 4)]),
  expected: expected === null ? null : round(expected, 4),
  ...displayBand(points, w, expected),
  windowFrom: w.wFrom,
  windowTo: w.wTo,
  baselineFrom: w.bFrom,
  baselineTo: w.bTo,
  ...extra,
});

// ------------------------------------------------------------------------------------------ APM loading

interface GroupData {
  service: string;
  env: string;
  series: Series;
  resources: Map<string, Series>;
  /** Same window on previous days: [label, cell, hist]. */
  seasonal: Array<{ label: string; block: Block }>;
}

const iso = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const SEP = '\u0001';

function pairsIn(pairs: Array<[string, string]>): SQL {
  return sql`(${statsTable.service}, ${statsTable.env}) in (${sql.join(
    pairs.map(([s, e]) => sql`(${s}, ${e})`),
    sql`, `,
  )})`;
}

function minuteWindow(from: number, to: number, step: number | null): StatWindow {
  return { from, to, rangeMs: to - from, step, hourly: false, minuteCutoff: 0 };
}

/** Busiest service/env groups over the baseline and window (plus groups with open insights). */
async function pickGroups(input: DetectInput): Promise<Array<[string, string]>> {
  const { ctx, w } = input;
  const list = rows<{ service: string; env: string; hits: number }>(
    await ctx.db.execute(sql`
      select ${statsTable.service} as service, ${statsTable.env} as env, sum(${statsTable.hits})::float8 as hits
      from ${statsTable}
      where ${statsTable.res} = 60 and ${statsTable.resource} = ${SERVICE_ROLLUP} and ${statsTable.ts} >= ${iso(w.bFrom)} and ${statsTable.ts} < ${iso(w.wTo)}
      group by 1, 2 order by 3 desc`),
  );
  const chosen = new Map<string, [string, string]>();
  for (const r of list.slice(0, MAX_GROUPS)) chosen.set(`${r.service}${SEP}${r.env}`, [r.service, r.env]);
  const present = new Set(list.map((r) => `${r.service}${SEP}${r.env}`));
  for (const a of input.active.values()) {
    if (!a.service || !['error_rate', 'latency', 'throughput', 'deployment'].includes(a.kind)) continue;
    const k = `${a.service}${SEP}${a.env ?? ''}`;
    if (present.has(k) && !chosen.has(k)) chosen.set(k, [a.service, a.env ?? '']);
  }
  return [...chosen.values()];
}

async function loadGroups(input: DetectInput): Promise<GroupData[]> {
  const { ctx, w } = input;
  const pairs = await pickGroups(input);
  if (!pairs.length) return [];
  const win = minuteWindow(w.bFrom, w.wTo, POINT_STEP);
  const groupSql = sql`concat_ws(chr(1), ${statsTable.service}, ${statsTable.env})`;
  const rollup = await loadStats(ctx, win, sql`${statsTable.resource} = ${SERVICE_ROLLUP} and ${pairsIn(pairs)}`, { group: groupSql, hist: 'bucket' });

  // Endpoints: the busiest few per group in the window, plus endpoints with open insights.
  const resRows = rows<{ g: string; resource: string; w: number }>(
    await ctx.db.execute(sql`
      select ${groupSql} as g, ${statsTable.resource} as resource, sum(${statsTable.hits})::float8 as w
      from ${statsTable}
      where ${statsTable.res} = 60 and ${statsTable.resource} <> ${SERVICE_ROLLUP} and ${statsTable.ts} >= ${iso(w.wFrom)} and ${statsTable.ts} < ${iso(w.wTo)} and ${pairsIn(pairs)}
      group by 1, 2 order by 3 desc`),
  );
  const perGroup = new Map<string, string[]>();
  for (const r of resRows) {
    const list = perGroup.get(r.g) ?? [];
    if (list.length < TOP_RESOURCES && Number(r.w) >= THRESHOLDS.errorRate.minHits) list.push(r.resource);
    perGroup.set(r.g, list);
  }
  for (const a of input.active.values()) {
    if (!a.service || !a.resource || (a.kind !== 'error_rate' && a.kind !== 'latency')) continue;
    const g = `${a.service}${SEP}${a.env ?? ''}`;
    const list = perGroup.get(g);
    if (list && !list.includes(a.resource)) list.push(a.resource);
  }
  const triples: SQL[] = [];
  for (const [g, list] of perGroup) {
    const [service, env] = g.split(SEP) as [string, string];
    for (const r of list) triples.push(sql`(${service}, ${env}, ${r})`);
  }
  const res = triples.length
    ? await loadStats(ctx, win, sql`(${statsTable.service}, ${statsTable.env}, ${statsTable.resource}) in (${sql.join(triples, sql`, `)})`, {
        group: sql`concat_ws(chr(1), ${statsTable.service}, ${statsTable.env}, ${statsTable.resource})`,
        hist: 'bucket',
      })
    : { cells: new Map(), hists: new Map() };

  // Same 10 minutes yesterday and last week, to avoid flagging daily or weekly patterns. Minute rows
  // only (kept at least 7 days); a day is skipped unless most of its window has data.
  const seasonal: Array<{ label: string; stats: Awaited<ReturnType<typeof loadStats>> }> = [];
  for (const [label, offset] of [
    ['yesterday', DAY],
    ['last week', 7 * DAY],
  ] as const) {
    const sw = minuteWindow(w.wFrom - offset, w.wTo - offset, POINT_STEP);
    seasonal.push({ label, stats: await loadStats(ctx, sw, sql`${statsTable.resource} = ${SERVICE_ROLLUP} and ${pairsIn(pairs)}`, { group: groupSql, hist: 'total' }) });
  }
  const pointsPerBlock = BLOCK / POINT_STEP;

  const out: GroupData[] = [];
  for (const [service, env] of pairs) {
    const g = `${service}${SEP}${env}`;
    const resources = new Map<string, Series>();
    for (const r of perGroup.get(g) ?? []) {
      const rg = `${g}${SEP}${r}`;
      resources.set(r, { cells: res.cells.get(rg) ?? new Map(), hists: res.hists.get(rg) ?? new Map() });
    }
    out.push({
      service,
      env,
      series: { cells: rollup.cells.get(g) ?? new Map(), hists: rollup.hists.get(g) ?? new Map() },
      resources,
      seasonal: seasonal
        .filter(({ stats }) => (stats.cells.get(g)?.size ?? 0) >= pointsPerBlock - 1)
        .map(({ label, stats }) => {
          const cells = stats.cells.get(g)!;
          const cell = mergeCells(cells.values());
          // Scale counts to the full window when a bucket is missing.
          const scale = pointsPerBlock / cells.size;
          return { label, block: { cell: { ...cell, hits: cell.hits * scale, errors: cell.errors * scale }, hist: stats.hists.get(g)?.get(0) ?? new Map() } };
        })
        .filter((s) => s.block.cell.hits >= 100),
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ APM detectors

interface MetricCheck {
  open: boolean;
  hold: boolean;
  observed: number;
  expected: number;
  severity: InsightSeverity;
}

function severityForErrorDelta(delta: number, ratio: number): InsightSeverity {
  if (delta >= 25) return 'critical';
  if (delta >= 10 || (delta >= 5 && ratio >= 10)) return 'high';
  if (delta >= 3) return 'warning';
  return 'info';
}

function checkErrorRate(s: Series, w: DetectionWindows, frozen: number | null): (MetricCheck & { hits: number; errors: number; spread: number }) | null {
  const T = THRESHOLDS.errorRate;
  const win = blockOf(s, w.wFrom, w.wTo).cell;
  const blocks = baselineBlocks(s, w).map((b) => b.cell);
  const pooledHits = blocks.reduce((a, c) => a + c.hits, 0);
  if (pooledHits < 50 && frozen === null) return null;
  const counted = blocks.filter((c) => c.hits >= 20);
  const rates = counted.map(rate);
  const pooled = pooledHits ? (blocks.reduce((a, c) => a + c.errors, 0) / pooledHits) * 100 : 0;
  // The median block ignores a past incident but reads 0% when errors come in bursts (or from
  // weighted, sampled spans) that leave most blocks empty, so never expect less than the pooled rate
  // of the baseline without its two worst blocks.
  const best = [...counted].sort((a, b) => rate(a) - rate(b)).slice(0, -2);
  const bestHits = best.reduce((a, c) => a + c.hits, 0);
  const trimmed = bestHits ? (best.reduce((a, c) => a + c.errors, 0) / bestHits) * 100 : 0;
  const expected = rates.length >= 4 ? Math.max(median(rates) ?? pooled, trimmed) : pooled;
  const spread = rates.length >= 4 ? mad(rates, expected) : 0;
  const observed = rate(win);
  const p0 = Math.max(expected, 0.1) / 100;
  // Evidence is discounted by how much more than a binomial the baseline blocks themselves vary.
  const phi = rates.length >= 4 ? dispersion(counted.map((c) => ({ k: c.errors, n: c.hits })), p0) : 1;
  const z = binomialZ(win.errors, win.hits, p0) / Math.sqrt(phi);
  const delta = observed - expected;
  const open =
    win.hits >= T.minHits &&
    win.errors >= T.minErrors &&
    delta >= T.minDeltaPp &&
    observed >= T.minRatio * Math.max(expected, 0.05) &&
    z >= T.minZ &&
    observed > expected + 3 * spread;
  let hold = false;
  if (frozen !== null && win.hits >= 30) {
    hold = observed - frozen >= T.holdDeltaPp && observed >= T.holdRatio * Math.max(frozen, 0.05) && binomialZ(win.errors, win.hits, Math.max(frozen, 0.1) / 100) >= T.holdZ;
  }
  const base = frozen ?? expected;
  return {
    open,
    hold,
    observed,
    expected: base,
    hits: win.hits,
    errors: win.errors,
    spread,
    severity: severityForErrorDelta(observed - base, observed / Math.max(base, 0.05)),
  };
}

function checkLatency(s: Series, w: DetectionWindows, frozen: number | null, q: 0.95 | 0.99): (MetricCheck & { hits: number }) | null {
  const T = THRESHOLDS.latency;
  const win = blockOf(s, w.wFrom, w.wTo);
  const values = baselineBlocks(s, w)
    .filter((b) => b.cell.hits >= 50)
    .map((b) => quantile(b, q))
    .filter((v): v is number => v !== null);
  if (values.length < 4 && frozen === null) return null;
  const observed = quantile(win, q);
  if (observed === null) return null;
  const expected = values.length >= 4 ? median(values)! : frozen!;
  const spread = values.length >= 4 ? mad(values, expected) : 0;
  const ratio = q === 0.95 ? T.minRatio : T.p99Ratio;
  const deltaMs = q === 0.95 ? T.minDeltaMs : T.p99DeltaMs;
  const minHits = q === 0.95 ? T.minHits : T.p99MinHits;
  const open = win.cell.hits >= minHits && observed >= ratio * expected && observed >= expected + deltaMs && observed > expected + 3 * spread;
  const hold = frozen !== null && win.cell.hits >= 30 && observed >= T.holdRatio * frozen && observed >= frozen + T.holdDeltaMs;
  const base = frozen ?? expected;
  const r = observed / Math.max(base, 0.001);
  return { open, hold, observed, expected: base, hits: win.cell.hits, severity: r >= 4 ? 'high' : r >= 2 ? 'warning' : 'info' };
}

/** True when the same window on every available previous day showed a comparable value. */
function seasonallyNormal(g: GroupData, value: (b: Block) => number | null, observed: number, expected: number): boolean {
  if (!g.seasonal.length) return false;
  const threshold = expected + 0.6 * (observed - expected);
  return g.seasonal.every((s) => {
    const v = value(s.block);
    if (v === null) return false;
    return observed >= expected ? v >= threshold : v <= threshold;
  });
}

function errorRateFinding(
  input: DetectInput,
  g: GroupData,
  s: Series,
  resource: string | null,
  c: NonNullable<ReturnType<typeof checkErrorRate>>,
  active: ActiveInsight | undefined,
): Finding {
  const { w } = input;
  const points = seriesPoints(s, w, (cell) => rate(cell));
  const weights = new Map([...s.cells].map(([t, cell]) => [t, cell.hits]));
  const startedAt = active?.startedAt ?? estimateStart(points, c.expected + Math.max(1, 0.3 * (c.observed - c.expected)), { end: w.wTo, weights, minWeight: 5 });
  const scope = spanScope(g.service, g.env, resource);
  const selFrom = Math.max(startedAt, w.wTo - 30 * MINUTE);
  return {
    key: groupKey('error_rate', g.service, g.env, resource),
    kind: 'error_rate',
    service: g.service,
    env: g.env || null,
    resource,
    severity: c.severity,
    title: `Error rate increase on ${g.service}${where(resource)}`,
    summary: `${fmtPct(c.observed)} of requests failed in the last 10 minutes (${fmtCount(c.errors)} of ${fmtCount(c.hits)}), vs ${fmtPct(c.expected)} expected.`,
    startedAt,
    observed: round(c.observed, 4),
    expected: round(c.expected, 4),
    unit: 'percent',
    evidence: evidenceOf(w, 'Error rate', 'percent', points, c.expected, {
      seasonal: g.seasonal.map((x) => ({ label: x.label, value: round(rate(x.block.cell), 4) })),
    }),
    details: { errors: c.errors, requests: c.hits },
    rca: {
      type: 'spans',
      selection: { query: `${scope} status:error`, from: selFrom, to: w.wTo, entryOnly: true, label: 'failed requests' },
      baselines: [
        { query: `${scope} status:error`, from: w.bFrom, to: Math.min(startedAt, w.bTo), entryOnly: true, label: 'errors before' },
        { query: scope, from: selFrom, to: w.wTo, entryOnly: true, label: 'all requests' },
      ],
      downstream: true,
    },
    continuing: !c.open,
  };
}

function latencyFinding(
  input: DetectInput,
  g: GroupData,
  s: Series,
  resource: string | null,
  c: NonNullable<ReturnType<typeof checkLatency>>,
  q: 0.95 | 0.99,
  active: ActiveInsight | undefined,
): Finding {
  const { w } = input;
  const label = q === 0.95 ? 'p95' : 'p99';
  const points = seriesPoints(s, w, (cell, h) => (h && h.size ? (sketchQuantiles(h, [q], cell.durMin, cell.durMax)[0] ?? null) : null));
  const weights = new Map([...s.cells].map(([t, cell]) => [t, cell.hits]));
  const startedAt = active?.startedAt ?? estimateStart(points, c.expected + 0.4 * (c.observed - c.expected), { end: w.wTo, weights, minWeight: 10 });
  const scope = spanScope(g.service, g.env, resource);
  const selFrom = Math.max(startedAt, w.wTo - 30 * MINUTE);
  const slow = Math.max(1, Math.round(c.expected));
  return {
    key: groupKey('latency', g.service, g.env, resource),
    kind: 'latency',
    service: g.service,
    env: g.env || null,
    resource,
    severity: c.severity,
    title: `Latency increase on ${g.service}${where(resource)}`,
    summary: `${label} latency is ${fmtMs(c.observed)} over the last 10 minutes, vs ${fmtMs(c.expected)} expected (${(c.observed / Math.max(c.expected, 0.001)).toFixed(1)}×).`,
    startedAt,
    observed: round(c.observed, 3),
    expected: round(c.expected, 3),
    unit: 'ms',
    evidence: evidenceOf(w, `${label} latency`, 'ms', points, c.expected, {
      seasonal: g.seasonal.map((x) => ({ label: x.label, value: round(quantile(x.block, q) ?? 0, 3) })),
    }),
    details: { variant: label, requests: c.hits },
    rca: {
      type: 'spans',
      selection: { query: `${scope} duration:>=${slow}ms`, from: selFrom, to: w.wTo, entryOnly: true, label: `requests slower than ${fmtMs(slow)}` },
      baselines: [{ query: scope, from: w.bFrom, to: Math.min(startedAt, w.bTo), entryOnly: true, label: 'requests before' }],
      downstream: false,
    },
    continuing: !c.open,
  };
}

function throughputFinding(input: DetectInput, g: GroupData, active: ActiveInsight | undefined): Finding | null {
  const T = THRESHOLDS.throughput;
  const { w } = input;
  const win = blockOf(g.series, w.wFrom, w.wTo).cell.hits;
  const counts = baselineBlocks(g.series, w).map((b) => b.cell.hits);
  const band = robustBand(counts);
  if (!band) return null;
  const frozen = active?.expected !== null && active?.expected !== undefined ? active.expected * (BLOCK / 1000) : null;
  const expected = frozen ?? band.expected;
  if (expected / (BLOCK / 1000) < T.minExpectedRps && frozen === null) return null;
  let variant: 'drop' | 'surge' | null = null;
  if (win <= T.dropRatio * band.expected && win < band.expected - 3 * band.spread && band.expected / (BLOCK / 1000) >= T.minExpectedRps) variant = 'drop';
  else if (win >= T.surgeRatio * band.expected && (win - band.expected) / (BLOCK / 1000) >= T.surgeDeltaRps && win > band.expected + 3 * band.spread) variant = 'surge';
  if (variant && seasonallyNormal(g, (b) => b.cell.hits, win, band.expected)) variant = null;
  let continuing = false;
  if (!variant && frozen !== null && active) {
    const prev = active.details.variant;
    if (prev === 'drop' && win <= T.holdDropRatio * frozen) variant = 'drop';
    else if (prev === 'surge' && win >= T.holdSurgeRatio * frozen) variant = 'surge';
    continuing = variant !== null;
  }
  if (!variant) return null;
  const secs = BLOCK / 1000;
  const observedRps = win / secs;
  const expectedRps = expected / secs;
  const ratio = win / Math.max(expected, 1);
  const points = seriesPoints(g.series, input.w, (c) => c.hits / (POINT_STEP / 1000));
  for (const p of points) if (p[1] === null) p[1] = 0;
  const startedAt =
    active?.startedAt ??
    (variant === 'drop'
      ? estimateStart(
          points.map(([t, v]) => [t, v === null ? null : -v]),
          -(expectedRps - 0.5 * (expectedRps - observedRps)),
          { end: w.wTo },
        )
      : estimateStart(points, expectedRps + 0.5 * (observedRps - expectedRps), { end: w.wTo }));
  const change = Math.round((ratio - 1) * 100);
  return {
    key: groupKey('throughput', g.service, g.env),
    kind: 'throughput',
    service: g.service,
    env: g.env || null,
    resource: null,
    severity: variant === 'drop' ? (ratio <= 0.1 ? 'high' : 'warning') : ratio >= 5 ? 'warning' : 'info',
    title: `${variant === 'drop' ? 'Drop' : 'Surge'} in requests on ${g.service}`,
    summary: `${fmtRps(observedRps)} over the last 10 minutes, vs ${fmtRps(expectedRps)} expected (${change > 0 ? '+' : ''}${change}%).`,
    startedAt,
    observed: round(observedRps, 4),
    expected: round(expectedRps, 4),
    unit: 'rps',
    evidence: evidenceOf(w, 'Requests per second', 'rps', points, expectedRps, {
      seasonal: g.seasonal.map((x) => ({ label: x.label, value: round(x.block.cell.hits / secs, 4) })),
    }),
    details: { variant },
    rca: { type: 'stats', service: g.service, env: g.env, from: Math.max(startedAt, w.wTo - 30 * MINUTE), to: w.wTo, baselineFrom: w.bFrom, baselineTo: Math.min(startedAt, w.bTo) },
    continuing,
  };
}

/** Error rate, latency and throughput of the busiest services and their top endpoints. */
export async function detectApm(input: DetectInput, preloaded?: GroupData[]): Promise<DetectorOutput & { data: GroupData[] }> {
  const data = preloaded ?? (await loadGroups(input));
  const findings: Finding[] = [];
  const checked = new Set<string>();
  const { w, active } = input;
  for (const g of data) {
    // Error rate: service level, then endpoints (unless the service-level insight explains them).
    const errKey = groupKey('error_rate', g.service, g.env);
    const errActive = active.get(errKey);
    const err = checkErrorRate(g.series, w, errActive?.expected ?? null);
    let serviceErr: Finding | null = null;
    if (err) {
      checked.add(errKey);
      if (err.open || err.hold) {
        if (!(err.open && !err.hold && seasonallyNormal(g, (b) => rate(b.cell), err.observed, err.expected))) {
          serviceErr = errorRateFinding(input, g, g.series, null, err, errActive);
          findings.push(serviceErr);
        }
      }
    }
    const latKey = groupKey('latency', g.service, g.env);
    const latActive = active.get(latKey);
    const frozenLat = latActive?.expected ?? null;
    const latQ: 0.95 | 0.99 = latActive?.details.variant === 'p99' ? 0.99 : 0.95;
    let lat = checkLatency(g.series, w, frozenLat, latQ);
    let q: 0.95 | 0.99 = latQ;
    if (!latActive && lat && !lat.open) {
      const p99 = checkLatency(g.series, w, null, 0.99);
      if (p99?.open) {
        lat = p99;
        q = 0.99;
      }
    }
    let serviceLat: Finding | null = null;
    if (lat) {
      checked.add(latKey);
      if ((lat.open || lat.hold) && !(lat.open && !lat.hold && seasonallyNormal(g, (b) => quantile(b, q), lat.observed, lat.expected))) {
        serviceLat = latencyFinding(input, g, g.series, null, lat, q, latActive);
        findings.push(serviceLat);
      }
    }
    const tpKey = groupKey('throughput', g.service, g.env);
    if (blockOf(g.series, w.bFrom, w.bTo).cell.hits > 0) {
      checked.add(tpKey);
      const tp = throughputFinding(input, g, active.get(tpKey));
      if (tp) findings.push(tp);
    }

    const topErr: NonNullable<InsightDetails['topResources']> = [];
    const topLat: NonNullable<InsightDetails['topResources']> = [];
    for (const [resource, s] of g.resources) {
      const rErrKey = groupKey('error_rate', g.service, g.env, resource);
      const rErrActive = active.get(rErrKey);
      const re = checkErrorRate(s, w, rErrActive?.expected ?? null);
      if (re) {
        checked.add(rErrKey);
        if (serviceErr) {
          if (re.observed > re.expected) topErr.push({ resource, observed: round(re.observed, 3), expected: round(re.expected, 3) });
        } else if (re.open || re.hold) findings.push(errorRateFinding(input, g, s, resource, re, rErrActive));
      }
      const rLatKey = groupKey('latency', g.service, g.env, resource);
      const rLatActive = active.get(rLatKey);
      const rl = checkLatency(s, w, rLatActive?.expected ?? null, 0.95);
      if (rl) {
        checked.add(rLatKey);
        if (serviceLat) {
          if (rl.observed > rl.expected) topLat.push({ resource, observed: round(rl.observed, 3), expected: round(rl.expected, 3) });
        } else if (rl.open || rl.hold) findings.push(latencyFinding(input, g, s, resource, rl, 0.95, rLatActive));
      }
    }
    const byGap = (a: { observed: number; expected: number | null }, b: { observed: number; expected: number | null }) =>
      b.observed - (b.expected ?? 0) - (a.observed - (a.expected ?? 0));
    if (serviceErr && topErr.length) serviceErr.details.topResources = topErr.sort(byGap).slice(0, 5);
    if (serviceLat && topLat.length) serviceLat.details.topResources = topLat.sort(byGap).slice(0, 5);
  }
  return { findings, checked, groups: data.length, data };
}

// ------------------------------------------------------------------------------------------ error issues

interface IssueRow {
  id: string;
  fingerprint: string;
  service: string;
  env: string;
  error_type: string | null;
  message: string | null;
  status: string;
  first: number;
  regressed: number | null;
}

/** New, regressed and spiking error-tracking issues. */
export async function detectIssues(input: DetectInput): Promise<DetectorOutput> {
  const { ctx, w, active } = input;
  const T = THRESHOLDS.issues;
  const activeFps = [...active.values()].filter((a) => a.kind === 'error_issue' && typeof a.details.fingerprint === 'string').map((a) => a.details.fingerprint as string);
  const candidates = rows<IssueRow>(
    await ctx.db.execute(sql`
      select ${errorIssues.id} as id, ${errorIssues.fingerprint} as fingerprint, ${errorIssues.service} as service, ${errorIssues.env} as env,
        ${errorIssues.errorType} as error_type, ${errorIssues.message} as message, ${errorIssues.status} as status,
        (extract(epoch from ${errorIssues.firstSeenAt}) * 1000)::float8 as first, (extract(epoch from ${errorIssues.regressedAt}) * 1000)::float8 as regressed
      from ${errorIssues}
      where (${errorIssues.status} = 'open' and ${errorIssues.lastSeenAt} >= ${iso(w.wFrom)} and ${errorIssues.firstSeenAt} < ${iso(w.wTo)})
        ${activeFps.length ? sql`or ${errorIssues.fingerprint} in (${sql.join(activeFps.map((f) => sql`${f}`), sql`, `)})` : sql``}
      order by ${errorIssues.lastSeenAt} desc limit 200`),
  );
  const findings: Finding[] = [];
  const checked = new Set<string>();
  if (!candidates.length) return { findings, checked, groups: 0 };
  const counts = rows<{ fp: string; b: number; n: number }>(
    await ctx.db.execute(sql`
      select ${errorStats.fingerprint} as fp, (floor(extract(epoch from ${errorStats.ts}) * 1000 / ${POINT_STEP}::float8) * ${POINT_STEP}::float8)::float8 as b, sum(${errorStats.count})::float8 as n
      from ${errorStats}
      where ${errorStats.fingerprint} in (${sql.join(candidates.map((c) => sql`${c.fingerprint}`), sql`, `)}) and ${errorStats.ts} >= ${iso(w.bFrom)} and ${errorStats.ts} < ${iso(w.wTo)}
      group by 1, 2`),
  );
  const byFp = new Map<string, Map<number, number>>();
  for (const r of counts) {
    const m = byFp.get(r.fp) ?? new Map<number, number>();
    m.set(Number(r.b), Number(r.n));
    byFp.set(r.fp, m);
  }
  for (const issue of candidates) {
    const series = byFp.get(issue.fingerprint) ?? new Map<number, number>();
    const sum = (from: number, to: number) => {
      let n = 0;
      for (let t = from; t < to; t += POINT_STEP) n += series.get(t) ?? 0;
      return n;
    };
    const inW = sum(w.wFrom, w.wTo);
    const blocks: number[] = [];
    for (let i = 0; i < BASELINE_BLOCKS; i++) blocks.push(sum(w.bFrom + i * BLOCK, w.bFrom + (i + 1) * BLOCK));
    const first = Number(issue.first);
    const regressed = issue.regressed === null ? null : Number(issue.regressed);
    // Blocks before the issue existed don't count towards its baseline.
    const existed = blocks.filter((_, i) => w.bFrom + (i + 1) * BLOCK > first);
    const expected = existed.length ? Math.max(median(existed) ?? 0, existed.reduce((a, b) => a + b, 0) / existed.length) : 0;
    const variants: Array<'new' | 'regression' | 'spike'> = [];
    if (issue.status === 'open') {
      if (first >= w.wTo - 30 * MINUTE && inW >= T.newMin) variants.push('new');
      else if (regressed !== null && regressed >= w.wTo - 30 * MINUTE && regressed < w.wTo && inW >= T.regressionMin) variants.push('regression');
      else if (first < w.bTo && inW >= T.spikeMin && inW >= T.spikeRatio * Math.max(1, expected) && poissonZ(inW, Math.max(1, expected)) >= 4) variants.push('spike');
    }
    for (const variant of ['new', 'regression', 'spike'] as const) {
      const key = `error_issue:${variant}:${issue.fingerprint}`;
      const act = active.get(key);
      checked.add(key);
      let continuing = false;
      if (!variants.includes(variant)) {
        if (!act || issue.status !== 'open') continue;
        const frozen = act.expected ?? 0;
        const holds = variant === 'spike' ? inW >= Math.max(T.holdMin, 2 * Math.max(1, frozen)) : inW >= T.holdMin;
        if (!holds) continue;
        continuing = true;
      }
      const type = issue.error_type || 'Error';
      const message = (issue.message ?? '').slice(0, 300);
      const points: Point[] = pointTimes(w).map((t) => [t, series.get(t) ?? 0]);
      const startedAt =
        act?.startedAt ??
        (variant === 'new' ? first : variant === 'regression' ? (regressed ?? w.wFrom) : estimateStart(points, Math.max(1, (expected / 5) * 2), { end: w.wTo }));
      const base = act?.expected ?? (variant === 'spike' ? expected : 0);
      const ratio = inW / Math.max(1, base);
      const scope = spanScope(issue.service, issue.env);
      const selFrom = Math.max(Math.min(startedAt, w.wFrom), w.wTo - 30 * MINUTE);
      findings.push({
        key,
        kind: 'error_issue',
        service: issue.service,
        env: issue.env || null,
        resource: null,
        severity: variant === 'spike' ? (ratio >= 20 && inW >= 100 ? 'high' : 'warning') : inW >= 100 ? 'high' : 'warning',
        title:
          variant === 'new'
            ? `New error on ${issue.service}: ${type}`
            : variant === 'regression'
              ? `Regression on ${issue.service}: ${type}`
              : `Spike of ${/^(error|exception)$/i.test(type) ? 'errors' : /(error|exception)$/i.test(type) ? type : `${type} errors`} on ${issue.service}`,
        summary:
          `${message ? `${message} — ` : ''}${fmtCount(inW)} occurrences in the last 10 minutes` +
          (variant === 'spike'
            ? ` (vs ~${fmtCount(base)} per 10 minutes before).`
            : variant === 'new'
              ? ` (first seen ${minutesAgo(w, first)} ago).`
              : ` (regressed ${minutesAgo(w, regressed ?? startedAt)} ago).`),
        startedAt,
        observed: inW,
        expected: round(base, 3),
        unit: 'count',
        evidence: { ...evidenceOf(w, 'Occurrences per 2 minutes', 'count', points, base / 5), lower: null, upper: null },
        details: { variant, issueId: issue.id, fingerprint: issue.fingerprint, errorType: type, message },
        rca: {
          type: 'spans',
          selection: { query: `${scope} ${formatSearchTerm('error_fingerprint', issue.fingerprint)}`, from: selFrom, to: w.wTo, entryOnly: false, label: 'occurrences' },
          baselines: [{ query: scope, from: selFrom, to: w.wTo, entryOnly: true, label: 'all requests' }],
          downstream: true,
        },
        continuing,
      });
    }
  }
  return { findings, checked, groups: 0 };
}

// ------------------------------------------------------------------------------------------ logs

/** Log statuses counted as errors. */
export const ERROR_STATUSES = ['error', 'critical'];

/** Error log spikes per service and new error log patterns. */
export async function detectLogs(input: DetectInput): Promise<DetectorOutput> {
  const { ctx, w, active } = input;
  const T = THRESHOLDS.logs;
  const findings: Finding[] = [];
  const checked = new Set<string>();
  const lbFrom = w.wFrom - T.baselineBlocks * BLOCK;
  const statusIn = sql`${logs.status} in (${sql.join(ERROR_STATUSES.map((s) => sql`${s}`), sql`, `)})`;
  const counts = rows<{ service: string; env: string; b: number; n: number }>(
    await ctx.db.execute(sql`
      select ${logs.service} as service, coalesce(${logs.env}, '') as env,
        (floor(extract(epoch from ${logs.ts}) * 1000 / ${POINT_STEP}::float8) * ${POINT_STEP}::float8)::float8 as b, count(*)::float8 as n
      from ${logs}
      where ${logs.ts} >= ${iso(lbFrom)} and ${logs.ts} < ${iso(w.wTo)} and ${statusIn} and ${logs.service} is not null
      group by 1, 2, 3`),
  );
  const groups = new Map<string, { service: string; env: string; series: Map<number, number> }>();
  for (const r of counts) {
    const k = `${r.service}${SEP}${r.env}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { service: r.service, env: r.env, series: new Map() }));
    g.series.set(Number(r.b), Number(r.n));
  }
  for (const g of [...groups.values()].slice(0, 200)) {
    const sum = (from: number, to: number) => {
      let n = 0;
      for (let t = from; t < to; t += POINT_STEP) n += g.series.get(t) ?? 0;
      return n;
    };
    const inW = sum(w.wFrom, w.wTo);
    const blocks: number[] = [];
    for (let i = 0; i < T.baselineBlocks; i++) blocks.push(sum(lbFrom + i * BLOCK, lbFrom + (i + 1) * BLOCK));
    const key = groupKey('log_errors', g.service, g.env);
    const act = active.get(key);
    checked.add(key);
    const band = robustBand(blocks)!;
    const expected = Math.max(band.expected, blocks.reduce((a, b) => a + b, 0) / blocks.length, 1);
    let open = inW >= T.spikeMin && inW >= T.spikeRatio * expected && inW > band.expected + 3 * band.spread && poissonZ(inW, expected) >= T.spikeZ;
    const frozen = act?.expected ?? null;
    const hold = frozen !== null && inW >= T.holdMin && inW >= T.holdRatio * Math.max(frozen, 1);
    if (!open && !hold) continue;
    const base = frozen ?? expected;
    const ratio = inW / Math.max(base, 1);
    const points: Point[] = [];
    for (let t = w.bFrom; t < w.wTo; t += POINT_STEP) points.push([t, t < lbFrom ? null : (g.series.get(t) ?? 0)]);
    const startedAt = act?.startedAt ?? estimateStart(points, (base / 5) * 2 + 1, { end: w.wTo });
    findings.push({
      key,
      kind: 'log_errors',
      service: g.service,
      env: g.env || null,
      resource: null,
      severity: ratio >= 10 && inW >= 500 ? 'high' : ratio >= 5 ? 'warning' : 'info',
      title: `Spike in error logs on ${g.service}`,
      summary: `${fmtCount(inW)} error logs in the last 10 minutes, vs ~${fmtCount(base)} expected (${ratio.toFixed(1)}×).`,
      startedAt,
      observed: inW,
      expected: round(base, 3),
      unit: 'count',
      evidence: evidenceOf(w, 'Error logs per 2 minutes', 'count', points, base / 5),
      details: {},
      rca: {
        type: 'logs',
        selection: { service: g.service, env: g.env || null, statuses: ERROR_STATUSES, from: Math.max(startedAt, w.wTo - 30 * MINUTE), to: w.wTo, label: 'error logs' },
        baselines: [
          { service: g.service, env: g.env || null, statuses: ERROR_STATUSES, from: lbFrom, to: Math.min(startedAt, w.wFrom), label: 'error logs before' },
          { service: g.service, env: g.env || null, statuses: null, from: Math.max(startedAt, w.wTo - 30 * MINUTE), to: w.wTo, label: 'all logs' },
        ],
      },
      continuing: !open,
    });
  }

  // New patterns: error log fingerprints with a burst in the window and no occurrence in the day before.
  const activePatterns = [...active.values()].filter((a) => a.kind === 'log_pattern' && typeof a.details.fingerprint === 'string');
  const bursts = rows<{ fingerprint: string; service: string; env: string; n: number; sample: string; status: string }>(
    await ctx.db.execute(sql`
      select ${logs.fingerprint} as fingerprint, ${logs.service} as service, coalesce(${logs.env}, '') as env, count(*)::float8 as n,
        min(${logs.message}) as sample, max(${logs.status}) as status
      from ${logs}
      where ${logs.ts} >= ${iso(w.wFrom)} and ${logs.ts} < ${iso(w.wTo)} and ${statusIn} and ${logs.fingerprint} is not null and ${logs.service} is not null
      group by 1, 2, 3
      having count(*) >= ${Math.min(T.patternMin, T.holdPatternMin)}
      order by 4 desc limit 50`),
  );
  const seen = new Set<string>();
  for (const b of bursts) {
    const key = `log_pattern:${b.service}:${b.env}:${b.fingerprint}`;
    seen.add(key);
    const act = active.get(key);
    const n = Number(b.n);
    let open = false;
    if (!act && n >= T.patternMin) {
      const [first] = rows<{ first: number | null }>(
        await ctx.db.execute(sql`
          select (extract(epoch from min(${logs.ts})) * 1000)::float8 as first from ${logs}
          where ${logs.fingerprint} = ${b.fingerprint} and ${logs.ts} >= ${iso(w.wTo - DAY)} and ${logs.ts} < ${iso(w.wTo)}`),
      );
      open = first?.first !== null && first?.first !== undefined && Number(first.first) >= w.wFrom - 5 * MINUTE;
    }
    checked.add(key);
    const hold = !!act && n >= T.holdPatternMin;
    if (!open && !hold) continue;
    const pattern = logTemplate(b.sample ?? '').slice(0, 300);
    const series = rows<{ b: number; n: number }>(
      await ctx.db.execute(sql`
        select (floor(extract(epoch from ${logs.ts}) * 1000 / ${POINT_STEP}::float8) * ${POINT_STEP}::float8)::float8 as b, count(*)::float8 as n
        from ${logs} where ${logs.fingerprint} = ${b.fingerprint} and ${logs.ts} >= ${iso(w.bFrom)} and ${logs.ts} < ${iso(w.wTo)} group by 1`),
    );
    const byT = new Map(series.map((r) => [Number(r.b), Number(r.n)]));
    const points: Point[] = pointTimes(w).map((t) => [t, byT.get(t) ?? 0]);
    const firstPoint = points.find(([, v]) => (v ?? 0) > 0)?.[0] ?? w.wFrom;
    const startedAt = act?.startedAt ?? firstPoint;
    findings.push({
      key,
      kind: 'log_pattern',
      service: b.service,
      env: b.env || null,
      resource: null,
      severity: n >= 200 || b.status === 'critical' ? 'high' : 'warning',
      title: `New error log pattern on ${b.service}`,
      summary: `"${pattern.slice(0, 160)}" appeared ${fmtCount(n)} times in the last 10 minutes and was not seen in the previous day.`,
      startedAt,
      observed: n,
      expected: 0,
      unit: 'count',
      evidence: { ...evidenceOf(w, 'Matching logs per 2 minutes', 'count', points, 0), lower: null, upper: null },
      details: { pattern, fingerprint: b.fingerprint, sample: (b.sample ?? '').slice(0, 1000) },
      rca: {
        type: 'logs',
        selection: { service: b.service, env: b.env || null, statuses: null, fingerprint: b.fingerprint, from: Math.max(startedAt - MINUTE, w.wTo - 30 * MINUTE), to: w.wTo, label: 'matching logs' },
        baselines: [{ service: b.service, env: b.env || null, statuses: null, from: Math.max(startedAt - MINUTE, w.wTo - 30 * MINUTE), to: w.wTo, label: 'all logs' }],
      },
      continuing: !open,
    });
  }
  // Open insights without any matching log in the window are back to normal.
  for (const a of activePatterns) if (!seen.has(a.key)) checked.add(a.key);
  for (const a of active.values()) if (a.kind === 'log_errors') checked.add(a.key);
  return { findings, checked, groups: groups.size };
}

// ------------------------------------------------------------------------------------------ deployments

export interface VersionCompare {
  requestsA: number;
  errorsA: number;
  requestsB: number;
  errorsB: number;
  rateA: number;
  rateB: number;
  p95A: number | null;
  p95B: number | null;
  z: number;
  errorRegression: boolean;
  latencyRegression: boolean;
}

/** Compares a version (b) with the previous one (a). `strict` uses the opening thresholds, otherwise the relaxed ones. */
export function compareVersions(a: Block, b: Block, strict = true): VersionCompare {
  const T = THRESHOLDS.deployment;
  const rateA = rate(a.cell);
  const rateB = rate(b.cell);
  const z = twoProportionZ(b.cell.errors, b.cell.hits, a.cell.errors, a.cell.hits);
  const p95A = quantile(a, 0.95);
  const p95B = quantile(b, 0.95);
  const enough = a.cell.hits >= T.minHits && b.cell.hits >= T.minHits;
  const k = strict ? 1 : 0.5;
  const errorRegression =
    enough && rateB - rateA >= T.minDeltaPp * k && rateB >= (strict ? T.minRatio : 1.25) * Math.max(rateA, 0.05) && z >= (strict ? T.minZ : 3) && b.cell.errors >= 5;
  const latencyRegression =
    enough && p95A !== null && p95B !== null && p95B >= (strict ? T.p95Ratio : 1.25) * p95A && p95B >= p95A + T.p95DeltaMs * k;
  return { requestsA: a.cell.hits, errorsA: a.cell.errors, requestsB: b.cell.hits, errorsB: b.cell.errors, rateA, rateB, p95A, p95B, z, errorRegression, latencyRegression };
}

export function compareReasons(c: VersionCompare): string[] {
  const out: string[] = [];
  if (c.errorRegression) out.push(`Error rate ${fmtPct(c.rateB)} vs ${fmtPct(c.rateA)}`);
  if (c.latencyRegression && c.p95A !== null && c.p95B !== null) out.push(`p95 ${fmtMs(c.p95B)} vs ${fmtMs(c.p95A)}`);
  return out;
}

/** Faulty deployments: a new version doing worse than the version it replaced. */
export async function detectDeployments(input: DetectInput): Promise<DetectorOutput> {
  const { ctx, w, active } = input;
  const T = THRESHOLDS.deployment;
  const findings: Finding[] = [];
  const checked = new Set<string>();
  const recent = rows<{ service: string; env: string; version: string; first: number; svc_first: number | null }>(
    await ctx.db.execute(sql`
      select v.service, v.env, v.version, (extract(epoch from v.first_seen_at) * 1000)::float8 as first, (extract(epoch from s.first_seen_at) * 1000)::float8 as svc_first
      from ${apmVersions} v left join ${apmServices} s on s.service = v.service and s.env = v.env
      where v.first_seen_at >= ${iso(w.wTo - T.lookbackMs)} and v.first_seen_at < ${iso(w.wTo)} and v.version <> ''
      order by v.first_seen_at desc limit 200`),
  );
  const latest = new Map<string, (typeof recent)[number]>();
  for (const r of recent) {
    const k = `${r.service}${SEP}${r.env}`;
    if (!latest.has(k)) latest.set(k, r);
  }
  for (const r of latest.values()) {
    const first = Number(r.first);
    if (r.svc_first !== null && first - Number(r.svc_first) < 2 * MINUTE) continue;
    const [prev] = rows<{ version: string; first: number }>(
      await ctx.db.execute(sql`
        select ${apmVersions.version} as version, (extract(epoch from ${apmVersions.firstSeenAt}) * 1000)::float8 as first from ${apmVersions}
        where ${apmVersions.service} = ${r.service} and ${apmVersions.env} = ${r.env} and ${apmVersions.version} <> ${r.version} and ${apmVersions.version} <> ''
          and ${apmVersions.firstSeenAt} < ${iso(first)}
        order by ${apmVersions.firstSeenAt} desc limit 1`),
    );
    if (!prev) continue;
    const key = `deployment:${r.service}:${r.env}:${r.version}`;
    const act = active.get(key);
    const from = Math.max(first - HOUR, w.wTo - 8 * HOUR);
    const win = minuteWindow(Math.floor(from / BLOCK) * BLOCK, w.wTo, BLOCK);
    const scope = sql`${statsTable.service} = ${r.service} and ${statsTable.env} = ${r.env} and ${statsTable.version} in (${r.version}, ${prev.version})`;
    const stats = await loadStats(ctx, win, scope, { group: sql`concat_ws(chr(1), ${statsTable.version}, ${statsTable.resource})`, hist: 'bucket' });
    const series = (version: string, resource: string): Series => ({
      cells: stats.cells.get(`${version}${SEP}${resource}`) ?? new Map(),
      hists: stats.hists.get(`${version}${SEP}${resource}`) ?? new Map(),
    });
    // 10-minute buckets overlapping [a, b).
    const blockRange = (s: Series, a: number, b: number): Block => {
      const cells: Cell[] = [];
      const hists: Hist[] = [];
      for (const [t, c] of s.cells) if (t + BLOCK > a && t < b) cells.push(c);
      for (const [t, h] of s.hists) if (t + BLOCK > a && t < b) hists.push(h);
      return { cell: mergeCells(cells), hist: mergeHists(hists) };
    };
    // The new version over its last two hours vs the previous version's last hour before the deploy
    // plus any time both served traffic.
    const vFrom = Math.max(first, w.wTo - 2 * HOUR);
    const compareService = compareVersions(blockRange(series(prev.version, SERVICE_ROLLUP), first - HOUR, w.wTo), blockRange(series(r.version, SERVICE_ROLLUP), vFrom, w.wTo));
    const prevInW = blockRange(series(prev.version, SERVICE_ROLLUP), w.wFrom, w.wTo).cell.hits;
    const newInW = blockRange(series(r.version, SERVICE_ROLLUP), w.wFrom, w.wTo).cell.hits;
    const coexisting = prevInW > 0.05 * (prevInW + newInW);
    const canOpen = coexisting || first >= w.wTo - T.openWithinMs;
    const resources = new Set<string>();
    for (const g of stats.cells.keys()) {
      const [version, resource] = g.split(SEP) as [string, string];
      if (version === r.version && resource !== SERVICE_ROLLUP) resources.add(resource);
    }
    const endpoints: Array<{ resource: string; c: VersionCompare; strict: boolean }> = [];
    for (const resource of resources) {
      const c = compareVersions(blockRange(series(prev.version, resource), first - HOUR, w.wTo), blockRange(series(r.version, resource), vFrom, w.wTo));
      const relaxed = c.errorRegression || c.latencyRegression ? c : compareVersions(blockRange(series(prev.version, resource), first - HOUR, w.wTo), blockRange(series(r.version, resource), vFrom, w.wTo), false);
      endpoints.push({ resource, c: relaxed, strict: c.errorRegression || c.latencyRegression });
    }
    const strictHit = compareService.errorRegression || compareService.latencyRegression || endpoints.some((e) => e.strict);
    const relaxedService = compareVersions(blockRange(series(prev.version, SERVICE_ROLLUP), first - HOUR, w.wTo), blockRange(series(r.version, SERVICE_ROLLUP), vFrom, w.wTo), false);
    const relaxedHit = relaxedService.errorRegression || relaxedService.latencyRegression || endpoints.some((e) => e.c.errorRegression || e.c.latencyRegression);
    if (compareService.requestsB >= T.minHits) checked.add(key);
    const open = canOpen && strictHit && !act;
    const hold = !!act && relaxedHit;
    if (!open && !hold) continue;
    const worst = endpoints
      .filter((e) => e.c.errorRegression || e.c.latencyRegression)
      .sort((a, b) => b.c.rateB - b.c.rateA - (a.c.rateB - a.c.rateA) || (b.c.p95B ?? 0) / (b.c.p95A ?? 1) - (a.c.p95B ?? 0) / (a.c.p95A ?? 1));
    const main = compareService.errorRegression || compareService.latencyRegression ? compareService : relaxedService;
    const reasons = compareReasons(main);
    for (const e of worst.slice(0, 3)) reasons.push(...compareReasons(e.c).map((x) => `${e.resource}: ${x}`));
    // An open insight keeps its unit while that regression lasts, so its chart and analysis don't
    // flip as the numbers hover around a threshold; latency gives way to clearly regressed errors.
    const errorsRegress = relaxedService.errorRegression || worst.some((e) => e.c.errorRegression);
    const latencyRegresses = relaxedService.latencyRegression || worst.some((e) => e.c.latencyRegression);
    const errorDriven =
      act?.unit === 'percent' && errorsRegress
        ? true
        : act?.unit === 'ms' && latencyRegresses
          ? compareService.errorRegression
          : main.errorRegression || (!main.latencyRegression && worst.some((e) => e.c.errorRegression));
    const errDelta = Math.max(main.rateB - main.rateA, ...worst.map((e) => e.c.rateB - e.c.rateA));
    const p95Ratio = Math.max(main.p95A && main.p95B ? main.p95B / main.p95A : 0, ...worst.map((e) => (e.c.p95A && e.c.p95B ? e.c.p95B / e.c.p95A : 0)));
    const points = (version: string): Point[] => {
      const out: Point[] = [];
      const s = series(version, SERVICE_ROLLUP);
      for (let t = win.from; t < w.wTo; t += BLOCK) {
        const b = blockRange(s, t, t + BLOCK);
        out.push([t, b.cell.hits ? (errorDriven ? rate(b.cell) : quantile(b, 0.95)) : null]);
      }
      return out;
    };
    const newIssues = rows<{ n: number }>(
      await ctx.db.execute(sql`
        select count(*)::int as n from ${errorIssues}
        where ${errorIssues.service} = ${r.service} and ${errorIssues.env} = ${r.env} and ${errorIssues.firstSeenAt} >= ${iso(first)} and ${errorIssues.firstSeenAt} < ${iso(w.wTo)}`),
    );
    const worstResource = worst[0]?.resource ?? null;
    // Root cause over the version's first two hours: what the deploy changed, not a later unrelated incident.
    const rcaTo = Math.min(w.wTo, first + 2 * HOUR);
    const scopeQ = spanScope(r.service, r.env);
    const expectedValue = errorDriven ? main.rateA : main.p95A;
    const observedValue = errorDriven ? main.rateB : main.p95B;
    findings.push({
      key,
      kind: 'deployment',
      service: r.service,
      env: r.env || null,
      resource: null,
      severity: errDelta >= 5 || p95Ratio >= 2 ? 'high' : 'warning',
      title: `Faulty deployment: ${r.service} ${r.version}`,
      summary: `Since ${r.version} replaced ${prev.version}: ${reasons.slice(0, 2).join('; ') || 'regression on some endpoints'}.${worstResource ? ` Worst endpoint: ${worstResource}.` : ''}`,
      startedAt: act?.startedAt ?? first,
      observed: observedValue === null ? null : round(observedValue, 4),
      expected: expectedValue === null ? null : round(expectedValue, 4),
      unit: errorDriven ? 'percent' : 'ms',
      evidence: {
        metric: errorDriven ? 'Error rate' : 'p95 latency',
        unit: errorDriven ? 'percent' : 'ms',
        step: BLOCK,
        points: points(r.version),
        expected: expectedValue === null ? null : round(expectedValue, 4),
        lower: null,
        upper: null,
        windowFrom: first,
        windowTo: w.wTo,
        baselineFrom: first - HOUR,
        baselineTo: first,
        compare: { label: prev.version, points: points(prev.version) },
      },
      details: {
        version: r.version,
        previousVersion: prev.version,
        reasons,
        newIssues: Number(newIssues[0]?.n ?? 0),
        endpoints: worst.slice(0, 5).map((e) => ({ resource: e.resource, errorRateA: round(e.c.rateA, 3), errorRateB: round(e.c.rateB, 3), p95A: e.c.p95A, p95B: e.c.p95B })),
      },
      rca: errorDriven
        ? {
            type: 'spans',
            selection: { query: `${scopeQ} ${formatSearchTerm('version', r.version)} status:error`, from: first, to: rcaTo, entryOnly: true, label: `errors on ${r.version}` },
            baselines: [
              { query: `${scopeQ} ${formatSearchTerm('version', prev.version)} status:error`, from: first - 2 * HOUR, to: w.wTo, entryOnly: true, label: `errors on ${prev.version}` },
              { query: `${scopeQ} ${formatSearchTerm('version', prev.version)}`, from: first - HOUR, to: w.wTo, entryOnly: true, label: `requests on ${prev.version}` },
            ],
            downstream: true,
          }
        : {
            type: 'spans',
            selection: {
              query: `${scopeQ} ${formatSearchTerm('version', r.version)} duration:>=${Math.max(1, Math.round(main.p95A ?? 0))}ms`,
              from: first,
              to: rcaTo,
              entryOnly: true,
              label: `slow requests on ${r.version}`,
            },
            baselines: [{ query: `${scopeQ} ${formatSearchTerm('version', prev.version)}`, from: first - HOUR, to: w.wTo, entryOnly: true, label: `requests on ${prev.version}` }],
            downstream: false,
          },
      continuing: !open,
    });
  }
  for (const a of active.values()) if (a.kind === 'deployment' && !findings.some((f) => f.key === a.key)) checked.add(a.key);
  return { findings, checked, groups: latest.size };
}
