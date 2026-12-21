// Usage of generated metrics: list summaries (series, daily volume, sparkline), the hourly usage of
// one definition, and the per-day usage exposed to metering (docs/generated-metrics.md, "Usage").
import { sql } from 'drizzle-orm';
import type { GenMetricSource, GenMetricUsageHour } from '../../shared/genmetrics';
import { type MetricsDb, num, query } from '../metrics/db';

const HOUR = 3_600_000;

export interface GenMetricUsageSummary {
  /** Distinct series of the current or the previous hour, whichever is larger. */
  series: number;
  eventsPerDay: number;
  /** Matching events per hour over the last 24 hours, oldest first (the last entry is the current hour). */
  sparkline: number[];
}

const hourFloor = (t: number) => Math.floor(t / HOUR) * HOUR;

export async function usageSummaries(ctx: MetricsDb, now = Date.now()): Promise<Map<string, GenMetricUsageSummary>> {
  const current = hourFloor(now);
  const first = current - 23 * HOUR;
  const rows = await query<{ id: string; t: unknown; events: unknown; series: unknown }>(
    ctx,
    sql`select definition_id as id, (extract(epoch from hour) * 1000)::float8 as t, events, series
        from genmetric_usage where hour >= ${new Date(first)}`,
  );
  const out = new Map<string, GenMetricUsageSummary>();
  for (const r of rows) {
    let s = out.get(r.id);
    if (!s) out.set(r.id, (s = { series: 0, eventsPerDay: 0, sparkline: new Array<number>(24).fill(0) }));
    const t = num(r.t);
    const i = Math.round((t - first) / HOUR);
    if (i < 0 || i > 23) continue;
    const events = num(r.events);
    s.sparkline[i]! += events;
    s.eventsPerDay += events;
    if (i >= 22) s.series = Math.max(s.series, num(r.series));
  }
  return out;
}

export async function usageHours(ctx: MetricsDb, id: string, from: number, to: number): Promise<GenMetricUsageHour[]> {
  const rows = await query<{ t: unknown; events: unknown; samples: unknown; series: unknown; folded: unknown }>(
    ctx,
    sql`select (extract(epoch from hour) * 1000)::float8 as t, events, samples, series, folded
        from genmetric_usage where definition_id = ${id} and hour >= ${new Date(hourFloor(from))} and hour < ${new Date(to)}
        order by hour`,
  );
  return rows.map((r) => ({
    hour: new Date(num(r.t)).toISOString(),
    events: num(r.events),
    samples: num(r.samples),
    series: num(r.series),
    folded: num(r.folded),
  }));
}

// ---------------------------------------------------------------- metering

export interface GeneratedMetricsDailyUsage {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  metric: string;
  definitionId: string;
  source: GenMetricSource;
  /** Peak distinct series in any hour of the day. */
  series: number;
  /** Metric points written. */
  samples: number;
  /** Matching events (spans weighted). */
  events: number;
}

/** Per day and generated metric: series (hourly peak), samples and events written in [from, to). */
export async function generatedMetricsUsageByDay(ctx: MetricsDb, from: number, to: number): Promise<GeneratedMetricsDailyUsage[]> {
  const rows = await query<{ day: string; id: string; name: string; source: string; series: unknown; samples: unknown; events: unknown }>(
    ctx,
    sql`select to_char(u.hour at time zone 'UTC', 'YYYY-MM-DD') as day, d.id, d.name, d.source,
          max(u.series)::bigint as series, sum(u.samples)::bigint as samples, sum(u.events)::bigint as events
        from genmetric_usage u join genmetric_definitions d on d.id = u.definition_id
        where u.hour >= ${new Date(hourFloor(from))} and u.hour < ${new Date(to)}
        group by 1, 2, 3, 4 order by 1, 3`,
  );
  return rows.map((r) => ({
    day: r.day,
    metric: r.name,
    definitionId: r.id,
    source: r.source as GenMetricSource,
    series: num(r.series),
    samples: num(r.samples),
    events: num(r.events),
  }));
}

export interface GeneratedMetricsUsageRow {
  quantity: number;
  tags?: Record<string, string>;
}

/**
 * Structurally compatible with metering's `UsageSource` (telemetry/metering/sources.ts on the
 * metering branch), so the two bind without either importing the other:
 * `for (const s of generatedMetricsUsageSources) registerUsageSource(s)`.
 */
export interface GeneratedMetricsUsageSource {
  product: string;
  unit: string;
  label: string;
  description: string;
  aggregation: 'sum' | 'peak' | 'average';
  blockSize: number;
  blockLabel: string;
  defaultPrice: number;
  group: 'metrics';
  /** Usage of [hourStart, hourEnd) per generated metric; idempotent (reads stored usage). */
  collect(ctx: MetricsDb, hourStart: Date, hourEnd: Date): Promise<GeneratedMetricsUsageRow[]>;
}

async function hourlyRows(ctx: MetricsDb, hourStart: Date, hourEnd: Date, column: 'series' | 'samples'): Promise<GeneratedMetricsUsageRow[]> {
  const value = column === 'series' ? sql`max(u.series)` : sql`sum(u.samples)`;
  const rows = await query<{ name: string; source: string; q: unknown }>(
    ctx,
    sql`select d.name, d.source, ${value}::bigint as q
        from genmetric_usage u join genmetric_definitions d on d.id = u.definition_id
        where u.hour >= ${hourStart} and u.hour < ${hourEnd}
        group by 1, 2`,
  );
  return rows.filter((r) => num(r.q) > 0).map((r) => ({ quantity: num(r.q), tags: { metric: r.name, source: r.source } }));
}

/**
 * Generated metric series are also metric-store series, which metering already bills as
 * `custom_metrics`; both products here are priced 0 by default so nothing is billed twice. They
 * break the volume down per generated metric for the usage pages.
 */
export const generatedMetricsUsageSources: GeneratedMetricsUsageSource[] = [
  {
    product: 'generated_metrics_series',
    unit: 'series',
    label: 'Generated metric series',
    description: 'Distinct series written by generated metrics per hour (already counted in custom metrics).',
    aggregation: 'average',
    blockSize: 100,
    blockLabel: 'per 100 generated series / month',
    defaultPrice: 0,
    group: 'metrics',
    collect: (ctx, hourStart, hourEnd) => hourlyRows(ctx, hourStart, hourEnd, 'series'),
  },
  {
    product: 'generated_metrics_samples',
    unit: 'points',
    label: 'Generated metric points',
    description: 'Metric points written by generated metrics (live and backfill).',
    aggregation: 'sum',
    blockSize: 1_000_000,
    blockLabel: 'per million points',
    defaultPrice: 0,
    group: 'metrics',
    collect: (ctx, hourStart, hourEnd) => hourlyRows(ctx, hourStart, hourEnd, 'samples'),
  },
];
