// Previews: what a definition would produce, computed from retained data before it is saved. Nothing
// is written. The scan reads newest first so a capped scan still shows the most recent part.
import type { Ctx } from '../../engine/context';
import { type GenMetricInput, GENMETRIC_LIMITS, type GenMetricPreviewGroup, type GenMetricPreviewResult } from '../../shared/genmetrics';
import { mergeSketch, type SketchBins, sketchQuantiles } from '../metrics/sketch';
import { Aggregator, BUCKET_MS, type Cell, groupTags, hourOf, OTHER_KEY, usageByHour } from './aggregator';
import { checkShape, GenMetricInputError } from './definitions';
import { scanChunk, type ScanPosition } from './scan';

/** Rows a preview reads at most (newest first); beyond it the preview is partial. */
export const PREVIEW_ROW_CAP = 200_000;
const PREVIEW_CHUNK = 5000;
const PREVIEW_TIME_BUDGET_MS = 8000;
const PREVIEW_POINTS = 60;
const TOP_GROUPS = 20;

export type PreviewInput = Pick<GenMetricInput, 'source' | 'query' | 'measure' | 'groupBy' | 'cardinalityLimit'>;

export interface PreviewOptions {
  from?: number;
  to?: number;
  now?: number;
  rowCap?: number;
}

interface Acc {
  count: number;
  sum: number;
  min: number;
  max: number;
  bins: SketchBins | null;
}

const newAcc = (): Acc => ({ count: 0, sum: 0, min: Infinity, max: -Infinity, bins: null });

function addCell(a: Acc, c: Cell) {
  a.count += c.count;
  a.sum += c.sum;
  if (c.min < a.min) a.min = c.min;
  if (c.max > a.max) a.max = c.max;
  if (c.bins) mergeSketch((a.bins ??= {}), c.bins);
}

const quantile = (a: Acc, q: number) => (a.bins ? (sketchQuantiles(a.bins, [q], a.min, a.max)[0] ?? null) : null);

export async function previewGenMetric(ctx: Ctx, input: PreviewInput, opts: PreviewOptions = {}): Promise<GenMetricPreviewResult> {
  const shape = checkShape(input);
  const limit = Math.max(1, Math.min(GENMETRIC_LIMITS.maxCardinality, Math.trunc(input.cardinalityLimit ?? GENMETRIC_LIMITS.defaultCardinality)));
  const now = opts.now ?? Date.now();
  const to = Math.min(opts.to ?? now, now);
  let from = Math.max(opts.from ?? to - GENMETRIC_LIMITS.previewDefaultMs, to - GENMETRIC_LIMITS.previewMaxMs);
  if (!(from < to)) throw new GenMetricInputError('The preview window is empty');

  const distribution = shape.kind === 'distribution';
  const agg = new Aggregator(distribution, shape.percentiles, null);
  const cap = Math.max(1, opts.rowCap ?? PREVIEW_ROW_CAP);
  const deadline = Date.now() + PREVIEW_TIME_BUDGET_MS;
  let after: ScanPosition | null = null;
  let scanned = 0;
  let events = 0;
  let partial = false;
  for (;;) {
    const want = Math.min(PREVIEW_CHUNK, cap - scanned);
    const res = await scanChunk(ctx, shape, { from, to }, after, { limit: want, desc: true }, agg);
    scanned += res.rows;
    events += res.events;
    if (res.last) after = res.last;
    if (res.done) break;
    if (scanned >= cap || Date.now() > deadline) {
      partial = true;
      break;
    }
  }
  if (partial && after) from = Math.max(from, Math.ceil(after.t));

  // Series per hour before the limit, then fold each hour's smallest groups beyond it.
  let estimatedSeries = 0;
  for (const u of usageByHour(agg).values()) estimatedSeries = Math.max(estimatedSeries, u.groups);
  const overLimit = shape.groupBy.length > 0 && estimatedSeries > limit;
  if (overLimit) {
    const perHour = new Map<number, Map<string, number>>();
    for (const g of agg.groups.values()) {
      for (const c of g.cells.values()) {
        const hour = hourOf(c.bucket);
        let m = perHour.get(hour);
        if (!m) perHour.set(hour, (m = new Map()));
        m.set(g.key, (m.get(g.key) ?? 0) + c.count);
      }
    }
    for (const [hour, m] of perHour) {
      if (m.size <= limit) continue;
      const ranked = [...m.entries()].sort((a, b) => b[1] - a[1]);
      const hours = new Set([hour]);
      for (const [key] of ranked.slice(limit)) agg.fold(key, hours);
    }
  }

  const stepMs = Math.max(BUCKET_MS, Math.ceil((to - from) / PREVIEW_POINTS / BUCKET_MS) * BUCKET_MS);
  const start = Math.floor(from / stepMs) * stepMs;
  const steps = new Map<number, Acc>();
  const total = newAcc();
  const groups: Array<{ key: string; values: string[] | null; acc: Acc }> = [];
  for (const g of agg.groups.values()) {
    const acc = newAcc();
    for (const c of g.cells.values()) {
      addCell(acc, c);
      addCell(total, c);
      const s = Math.floor(c.bucket / stepMs) * stepMs;
      let a = steps.get(s);
      if (!a) steps.set(s, (a = newAcc()));
      addCell(a, c);
    }
    groups.push({ key: g.key, values: g.values, acc });
  }
  const valueOf = (a: Acc): number | null => {
    if (!distribution) return a.count;
    if (!a.count) return null;
    return shape.percentiles ? quantile(a, 0.95) : a.sum / a.count;
  };
  const points: GenMetricPreviewResult['points'] = [];
  for (let t = start; t < to; t += stepMs) {
    const a = steps.get(t);
    points.push({ t, value: a ? valueOf(a) : distribution ? null : 0, events: a ? round(a.count) : 0 });
  }
  const target = { name: '', tagKeys: shape.tagKeys, unit: null, description: null };
  const topGroups: GenMetricPreviewGroup[] = groups
    .filter((g) => shape.groupBy.length > 0 || g.key === '')
    .sort((a, b) => b.acc.count - a.acc.count || (a.key === OTHER_KEY ? 1 : b.key === OTHER_KEY ? -1 : a.key.localeCompare(b.key)))
    .slice(0, TOP_GROUPS)
    .map((g) => ({ tags: groupTags(target, g.values), value: round(valueOf(g.acc) ?? 0), events: round(g.acc.count) }));

  return {
    from,
    to,
    stepMs,
    points,
    topGroups,
    events: round(events),
    scanned,
    estimatedSeries,
    overLimit,
    partial,
    summary:
      distribution && total.count > 0
        ? {
            count: round(total.count),
            sum: total.sum,
            min: Number.isFinite(total.min) ? total.min : null,
            max: Number.isFinite(total.max) ? total.max : null,
            p50: quantile(total, 0.5),
            p95: quantile(total, 0.95),
            p99: quantile(total, 0.99),
          }
        : null,
  };
}

const round = (v: number) => Math.round(v * 1000) / 1000;
