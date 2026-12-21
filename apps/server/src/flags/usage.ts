// Evaluation counts, exposures and flag impact. Evaluations are counted in memory and flushed to
// per-minute rows every 30 s (and on shutdown) so the hot evaluation path never writes. While an
// experiment runs on a flag, the first variant each unit was served is recorded for the analysis.
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { featureFlags, flagExperiments, flagExposures, flagExposureUnits, flagTrackEvents, flagUsage } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { ExperimentMetric, FlagImpact, FlagImpactRow, VariantSeries } from '../shared/flags';
import { runTelemetryQuery } from '../telemetry/query';
import { MISSING_GROUP } from '../telemetry/traces/spans';

interface UnitExposure {
  experimentId: string;
  unit: string;
  variant: string;
  at: number;
  mixed: boolean;
}

interface UsageState {
  exposures: Map<string, number>;
  usage: Map<string, { last: number; n: number }>;
  units: Map<string, UnitExposure>;
}

interface RunningExperiment {
  id: string;
  flagKey: string;
  envKey: string;
  variations: string[];
  metrics: ExperimentMetric[];
}

const states = new WeakMap<Ctx, UsageState>();
const experimentCache = new WeakMap<Ctx, { at: number; list: RunningExperiment[] }>();
const EXPERIMENT_CACHE_MS = 5000;
/** Pending units kept in memory between flushes, at most. */
const MAX_PENDING_UNITS = 200_000;
const MAX_PENDING_KEYS = 100_000;

function stateOf(ctx: Ctx): UsageState {
  let s = states.get(ctx);
  if (!s) states.set(ctx, (s = { exposures: new Map(), usage: new Map(), units: new Map() }));
  return s;
}

export function experimentsChanged(ctx: Ctx): void {
  experimentCache.delete(ctx);
}

async function runningExperiments(ctx: Ctx): Promise<RunningExperiment[]> {
  const hit = experimentCache.get(ctx);
  if (hit && Date.now() - hit.at < EXPERIMENT_CACHE_MS) return hit.list;
  const list = await ctx.db
    .select({ id: flagExperiments.id, flagKey: featureFlags.key, envKey: flagExperiments.envKey, variations: flagExperiments.variations, metrics: flagExperiments.metrics })
    .from(flagExperiments)
    .innerJoin(featureFlags, eq(featureFlags.id, flagExperiments.flagId))
    .where(eq(flagExperiments.status, 'running'));
  experimentCache.set(ctx, { at: Date.now(), list });
  return list;
}

export interface Exposure {
  flagKey: string;
  variant: string | undefined;
  /** Targeting key of the evaluation, when known. */
  unit?: string;
  /** Targeting keys first served this variant (SDK batches); recorded for running experiments. */
  units?: string[];
  /** Evaluations represented (default 1; 0 when only units are reported). */
  count?: number;
}

/**
 * Counts evaluations served by Vigil or reported by SDKs. `usageOnly` records that flags were
 * evaluated (hygiene) without counting exposures, e.g. for bulk evaluations nobody may read.
 */
export async function recordExposures(ctx: Ctx, envKey: string, list: Exposure[], opts: { usageOnly?: boolean; at?: number } = {}): Promise<void> {
  if (!list.length) return;
  const s = stateOf(ctx);
  const at = opts.at ?? Date.now();
  const minute = Math.floor(at / 60_000) * 60_000;
  const experiments = (await runningExperiments(ctx)).filter((e) => e.envKey === envKey);
  for (const e of list) {
    const n = Math.max(0, Math.round(e.count ?? 1));
    if (n > 0) {
      const ukey = `${envKey}\0${e.flagKey}`;
      const u = s.usage.get(ukey);
      if (u) {
        u.last = Math.max(u.last, at);
        u.n += n;
      } else if (s.usage.size < MAX_PENDING_KEYS) s.usage.set(ukey, { last: at, n });
    }
    if (opts.usageOnly || e.variant === undefined) continue;
    if (n > 0) {
      const xkey = `${envKey}\0${e.flagKey}\0${e.variant}\0${minute}`;
      if (s.exposures.has(xkey) || s.exposures.size < MAX_PENDING_KEYS) s.exposures.set(xkey, (s.exposures.get(xkey) ?? 0) + n);
    }
    const units = e.units ?? (e.unit ? [e.unit] : []);
    if (!units.length) continue;
    for (const ex of experiments) {
      if (ex.flagKey !== e.flagKey || !ex.variations.includes(e.variant)) continue;
      for (const unit of units) {
        if (!unit) continue;
        const k = `${ex.id}\0${unit}`;
        const prev = s.units.get(k);
        if (prev) {
          if (prev.variant !== e.variant) prev.mixed = true;
        } else if (s.units.size < MAX_PENDING_UNITS) {
          s.units.set(k, { experimentId: ex.id, unit: unit.slice(0, 256), variant: e.variant, at, mixed: false });
        }
      }
    }
  }
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Writes pending counts. Safe to call at any time (tests and reads call it to see fresh data). */
export async function flushUsage(ctx: Ctx): Promise<void> {
  await ctx.mutex.run('flags:usage-flush', async () => {
    const s = stateOf(ctx);
    if (!s.exposures.size && !s.usage.size && !s.units.size) return;
    const exposures = s.exposures;
    const usage = s.usage;
    const units = s.units;
    s.exposures = new Map();
    s.usage = new Map();
    s.units = new Map();
    try {
      for (const part of chunks([...exposures], 500)) {
        await ctx.db
          .insert(flagExposures)
          .values(
            part.map(([k, count]) => {
              const [envKey, flagKey, variant, minute] = k.split('\0') as [string, string, string, string];
              return { envKey, flagKey, variant, minute: new Date(Number(minute)), count };
            }),
          )
          .onConflictDoUpdate({
            target: [flagExposures.flagKey, flagExposures.envKey, flagExposures.variant, flagExposures.minute],
            set: { count: sql`${flagExposures.count} + excluded.count` },
          });
      }
      for (const part of chunks([...usage], 500)) {
        await ctx.db
          .insert(flagUsage)
          .values(
            part.map(([k, v]) => {
              const [envKey, flagKey] = k.split('\0') as [string, string];
              return { envKey, flagKey, lastEvaluatedAt: new Date(v.last), evaluations: v.n };
            }),
          )
          .onConflictDoUpdate({
            target: [flagUsage.flagKey, flagUsage.envKey],
            set: {
              lastEvaluatedAt: sql`greatest(${flagUsage.lastEvaluatedAt}, excluded.last_evaluated_at)`,
              evaluations: sql`${flagUsage.evaluations} + excluded.evaluations`,
            },
          });
      }
      for (const part of chunks([...units.values()], 500)) {
        await ctx.db
          .insert(flagExposureUnits)
          .values(part.map((u) => ({ experimentId: u.experimentId, unitKey: u.unit, variant: u.variant, firstSeen: new Date(u.at), mixed: u.mixed })))
          .onConflictDoUpdate({
            target: [flagExposureUnits.experimentId, flagExposureUnits.unitKey],
            set: { mixed: sql`${flagExposureUnits.mixed} or excluded.mixed or ${flagExposureUnits.variant} <> excluded.variant` },
          });
      }
    } catch (err) {
      // Experiments may have been deleted meanwhile (foreign key); counts are best effort.
      ctx.log.warn(`flushing flag usage failed: ${errorMessage(err)}`);
    }
  });
}

export interface TrackEvent {
  name: string;
  unit: string;
  value?: number | null;
  ts?: number;
}

/** Stores SDK track() events that a running experiment in the environment measures; drops the rest. */
export async function recordTrackEvents(ctx: Ctx, envKey: string, events: TrackEvent[]): Promise<number> {
  const now = Date.now();
  const wanted = new Set(
    (await runningExperiments(ctx)).filter((e) => e.envKey === envKey).flatMap((e) => e.metrics.filter((m) => m.source === 'events').map((m) => m.query.trim())),
  );
  if (!wanted.size) return 0;
  const valid = events
    .filter((e) => e.name && e.unit && wanted.has(e.name))
    .map((e) => ({
      envKey,
      name: e.name.slice(0, 200),
      unitKey: e.unit.slice(0, 256),
      value: typeof e.value === 'number' && Number.isFinite(e.value) ? e.value : null,
      // Clock skew: accept SDK timestamps within a day of the server's clock.
      ts: new Date(e.ts && Math.abs(e.ts - now) < 86_400_000 ? e.ts : now),
    }));
  for (const part of chunks(valid, 500)) await ctx.db.insert(flagTrackEvents).values(part);
  return valid.length;
}

/** Drops old exposure rows and track events. */
export async function cleanupUsage(ctx: Ctx): Promise<void> {
  const now = Date.now();
  await ctx.db.delete(flagExposures).where(lt(flagExposures.minute, new Date(now - 30 * 86_400_000)));
  await ctx.db.delete(flagTrackEvents).where(lt(flagTrackEvents.ts, new Date(now - 90 * 86_400_000)));
}

// --------------------------------------------------------------------------------- reading

export async function evaluations24h(ctx: Ctx): Promise<Map<string, number>> {
  const list = rows<{ flag_key: string; n: number }>(
    await ctx.db.execute(sql`select flag_key, sum(count)::float8 as n from flag_exposures where minute >= ${new Date(Date.now() - 86_400_000)} group by 1`),
  );
  return new Map(list.map((r) => [r.flag_key, Number(r.n)]));
}

export async function usageByFlag(ctx: Ctx, keys?: string[]): Promise<Map<string, Map<string, Date>>> {
  const list = await ctx.db
    .select()
    .from(flagUsage)
    .where(keys ? inArray(flagUsage.flagKey, keys.length ? keys : ['']) : undefined);
  const out = new Map<string, Map<string, Date>>();
  for (const u of list) {
    let m = out.get(u.flagKey);
    if (!m) out.set(u.flagKey, (m = new Map()));
    m.set(u.envKey, u.lastEvaluatedAt);
  }
  return out;
}

export async function exposureSeries(ctx: Ctx, flagKey: string, envKey: string, from: number, to: number): Promise<{ step: number; series: VariantSeries[]; total: number }> {
  await flushUsage(ctx);
  const span = to - from;
  const step = [60_000, 300_000, 900_000, 3_600_000, 3 * 3_600_000, 86_400_000].find((s) => span / s <= 200) ?? 86_400_000;
  const stepSec = step / 1000;
  const list = rows<{ variant: string; t: number; n: number }>(
    await ctx.db.execute(sql`
      select variant, (floor(extract(epoch from minute) / ${stepSec}) * ${stepSec})::float8 * 1000 as t, sum(count)::float8 as n
      from flag_exposures
      where flag_key = ${flagKey} and env_key = ${envKey} and minute >= ${new Date(from)} and minute < ${new Date(to)}
      group by 1, 2 order by 2`),
  );
  const byVariant = new Map<string, Map<number, number>>();
  for (const r of list) {
    let m = byVariant.get(r.variant);
    if (!m) byVariant.set(r.variant, (m = new Map()));
    m.set(Number(r.t), Number(r.n));
  }
  const start = Math.floor(from / step) * step;
  const series: VariantSeries[] = [...byVariant].map(([variant, m]) => {
    const points: Array<[number, number]> = [];
    for (let t = start; t < to; t += step) points.push([t, m.get(t) ?? 0]);
    return { variant, points, total: [...m.values()].reduce((a, b) => a + b, 0) };
  });
  series.sort((a, b) => b.total - a.total);
  return { step, series, total: series.reduce((a, s) => a + s.total, 0) };
}

const attributeOf = (flagKey: string) => `@feature_flag.${flagKey}`;

function variantOf(group: Record<string, string>, attribute: string): string | null {
  const v = group[attribute];
  return v === undefined || v === MISSING_GROUP || v === '' ? null : v;
}

/** Error rate, p95 latency and volume of spans tagged with the variant they were served. */
export async function flagImpact(ctx: Ctx, flagKey: string, from: number, to: number): Promise<FlagImpact> {
  const attribute = attributeOf(flagKey);
  const base = { source: 'spans' as const, query: '', groupBy: [attribute], limit: 20 };
  const range = { from, to, maxPoints: 120 };
  const [count, errors, p95, p95Total] = await Promise.all([
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'count' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'error_rate' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'p95', field: '@duration' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'p95', field: '@duration' } }, { from, to, maxPoints: 1 }),
  ]);
  const totals = new Map<string, { n: number; errors: number; p95n: number; p95sum: number }>();
  const cell = (v: string) => {
    let c = totals.get(v);
    if (!c) totals.set(v, (c = { n: 0, errors: 0, p95n: 0, p95sum: 0 }));
    return c;
  };
  const counts = new Map<string, Map<number, number>>();
  for (const s of count.series) {
    const v = variantOf(s.group, attribute);
    if (!v) continue;
    const m = new Map<number, number>();
    for (const [t, n] of s.points) if (n) m.set(t, n);
    counts.set(v, m);
    cell(v).n += [...m.values()].reduce((a, b) => a + b, 0);
  }
  for (const s of errors.series) {
    const v = variantOf(s.group, attribute);
    if (!v) continue;
    const m = counts.get(v);
    for (const [t, rate] of s.points) if (rate !== null) cell(v).errors += ((m?.get(t) ?? 0) * rate) / 100;
  }
  for (const s of p95Total.series) {
    const v = variantOf(s.group, attribute);
    if (!v) continue;
    // A one-point query can still span two aligned buckets; average them.
    for (const [, value] of s.points) if (value !== null) {
      cell(v).p95sum += value;
      cell(v).p95n += 1;
    }
  }
  const rowsOut: FlagImpactRow[] = [...totals].map(([variant, c]) => ({
    variant,
    requests: Math.round(c.n),
    errorRate: c.n > 0 ? (100 * c.errors) / c.n : null,
    p95: c.p95n ? c.p95sum / c.p95n : null,
  }));
  rowsOut.sort((a, b) => b.requests - a.requests);
  const pick = (res: typeof errors) =>
    res.series.flatMap((s) => {
      const v = variantOf(s.group, attribute);
      return v ? [{ variant: v, points: s.points }] : [];
    });
  return { attribute, rows: rowsOut, errorRate: pick(errors), latency: pick(p95), warnings: [...new Set([...count.warnings, ...errors.warnings, ...p95.warnings])] };
}

/** Error rate per variant over a window, for the guard (null when the data is too thin). */
export async function variantErrorRates(ctx: Ctx, flagKey: string, from: number, to: number): Promise<Map<string, { n: number; rate: number }>> {
  const attribute = attributeOf(flagKey);
  const base = { source: 'spans' as const, query: '', groupBy: [attribute], limit: 20 };
  const range = { from, to, maxPoints: 30 };
  const [count, errors] = await Promise.all([
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'count' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'error_rate' } }, range),
  ]);
  const n = new Map<string, Map<number, number>>();
  for (const s of count.series) {
    const v = variantOf(s.group, attribute);
    if (v) n.set(v, new Map(s.points.filter((p): p is [number, number] => p[1] !== null).map((p) => [p[0], p[1]])));
  }
  const out = new Map<string, { n: number; rate: number }>();
  for (const s of errors.series) {
    const v = variantOf(s.group, attribute);
    if (!v) continue;
    const m = n.get(v) ?? new Map<number, number>();
    let total = 0;
    let errs = 0;
    for (const [t, rate] of s.points) {
      const c = m.get(t) ?? 0;
      total += c;
      if (rate !== null) errs += (c * rate) / 100;
    }
    if (total > 0) out.set(v, { n: total, rate: (100 * errs) / total });
  }
  return out;
}

export async function deleteUsageFor(ctx: Ctx, flagKey: string): Promise<void> {
  await ctx.db.delete(flagUsage).where(eq(flagUsage.flagKey, flagKey));
  await ctx.db.delete(flagExposures).where(and(eq(flagExposures.flagKey, flagKey), gte(flagExposures.minute, new Date(0))));
}
