// Shared reads: the span of committed cost data, daily totals for a filter, and telemetry queries
// bucketed per UTC day (for unit economics and metric-proportional splits).
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { addDays, COST_DAY_MS, type CostFilter, type CostMetric, dayMs, dayOf, daysBetween } from '../../shared/cost';
import type { TelemetryQuery } from '../../shared/query';
import { runTelemetryQuery } from '../query';
import { filterJoins, filterSql, fromSql, num, valueSql } from './sqlbase';

/** First and last day with committed cost rows. */
export async function costBounds(ctx: Ctx): Promise<{ first: string | null; last: string | null }> {
  const [r] = rows<{ first: string | null; last: string | null }>(
    await ctx.db.execute(sql`
      select min(ci.day)::text as first, max(ci.day)::text as last
      from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'`),
  );
  return { first: r?.first ?? null, last: r?.last ?? null };
}

/** Cost per day for a filter (days without rows are absent). */
export async function dailyTotals(ctx: Ctx, input: { from: string; to: string; filter?: CostFilter; metric?: CostMetric }): Promise<Map<string, number>> {
  const filter = input.filter ?? {};
  const joins = filterJoins(filter);
  const res = rows<{ day: string; cost: number | string }>(
    await ctx.db.execute(sql`
      select ci.day::text as day, sum(${valueSql(input.metric ?? 'effective', joins)}) as cost
      from ${fromSql(joins)}
      where ci.day between ${input.from}::date and ${input.to}::date and ${filterSql(filter)}
      group by 1`),
  );
  return new Map(res.map((r) => [r.day, num(r.cost)]));
}

/** Telemetry queries reach back at most this far (the query engine's range limit). */
export const TELEMETRY_MAX_DAYS = 399;

export interface DailyTelemetry {
  series: { group: Record<string, string>; label: string; days: Map<string, number> }[];
  /** The range actually queried (clipped to the last TELEMETRY_MAX_DAYS days). */
  from: string;
  to: string;
  warnings: string[];
}

/** Runs a telemetry query with one bucket per UTC day over the inclusive range. */
export async function telemetryDaily(ctx: Ctx, query: TelemetryQuery, from: string, to: string): Promise<DailyTelemetry> {
  const start = daysBetween(from, to) >= TELEMETRY_MAX_DAYS ? addDays(to, -(TELEMETRY_MAX_DAYS - 1)) : from;
  const days = daysBetween(start, to) + 1;
  const res = await runTelemetryQuery(ctx, query, {
    from: dayMs(start),
    to: dayMs(to) + COST_DAY_MS,
    step: COST_DAY_MS,
    maxPoints: days + 2,
  });
  const series = res.series.map((s) => {
    const map = new Map<string, number>();
    for (const [t, v] of s.points) {
      if (v === null || !Number.isFinite(v)) continue;
      const day = dayOf(t);
      if (day < start || day > to) continue;
      map.set(day, (map.get(day) ?? 0) + v);
    }
    return { group: s.group, label: s.label, days: map };
  });
  const warnings = [...res.warnings];
  if (start !== from) warnings.push(`Telemetry is read for the last ${TELEMETRY_MAX_DAYS} days only`);
  return { series, from: start, to, warnings };
}
