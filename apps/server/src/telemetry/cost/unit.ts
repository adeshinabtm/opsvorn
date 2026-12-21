// Unit economics: cost divided by a business or traffic volume from telemetry (orders, requests,
// active users) per UTC day, e.g. "cost per 1,000 checkouts".
import { desc, eq } from 'drizzle-orm';
import { costUnitMetrics } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import { addDays, type CostFilter, type CostMetric, type CostUnitMetric, type CostUnitSeries, type CostUnitTotals, dayRange, daysBetween } from '../../shared/cost';
import type { TelemetryQuery } from '../../shared/query';
import { costBounds, dailyTotals, TELEMETRY_MAX_DAYS, telemetryDaily } from './data';
import { previousRange } from './sqlbase';

type UnitRow = typeof costUnitMetrics.$inferSelect;

export function toUnitMetric(row: UnitRow): CostUnitMetric {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    unit: row.unit,
    filter: row.filter,
    metric: row.metric as CostMetric,
    target: row.target,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listUnitMetrics(ctx: Ctx): Promise<CostUnitMetric[]> {
  const list = await ctx.db.select().from(costUnitMetrics).orderBy(desc(costUnitMetrics.createdAt));
  return list.map(toUnitMetric);
}

export async function getUnitMetric(ctx: Ctx, id: string): Promise<CostUnitMetric> {
  const [row] = await ctx.db.select().from(costUnitMetrics).where(eq(costUnitMetrics.id, id));
  if (!row) throw notFound('Unit metric');
  return toUnitMetric(row);
}

const totalsOf = (points: { cost: number; units: number | null }[]): CostUnitTotals => {
  let cost = 0;
  let units = 0;
  for (const p of points) {
    if (p.units === null || p.units <= 0) continue;
    cost += p.cost;
    units += p.units;
  }
  return { cost, units, perUnit: units > 0 ? cost / units : null };
};

/**
 * Daily cost, units and cost per unit over a range (cut at the last day with cost data). Totals
 * only count days that have units, so a gap in telemetry does not inflate the cost per unit.
 */
export async function unitSeries(
  ctx: Ctx,
  metric: { id?: string; query: TelemetryQuery; filter: CostFilter; metric: CostMetric },
  range: { from: string; to: string },
): Promise<CostUnitSeries> {
  const warnings: string[] = [];
  const empty = (from: string, to: string): CostUnitSeries => ({
    metricId: metric.id ?? '',
    from,
    to,
    points: [],
    totals: { cost: 0, units: 0, perUnit: null },
    previous: { cost: 0, units: 0, perUnit: null },
    change: null,
    warnings,
  });
  const { last } = await costBounds(ctx);
  if (!last) {
    warnings.push('No cost data has been imported yet');
    return empty(range.from, range.to);
  }
  const to = range.to > last ? last : range.to;
  if (to < range.from) {
    warnings.push(`Cost data ends on ${last}, before the selected range`);
    return empty(range.from, range.to);
  }
  let from = range.from;
  if (daysBetween(from, to) >= TELEMETRY_MAX_DAYS) {
    from = addDays(to, -(TELEMETRY_MAX_DAYS - 1));
    warnings.push(`Unit economics cover at most ${TELEMETRY_MAX_DAYS} days`);
  }
  if (to < range.to) warnings.push(`Cost data ends on ${last}`);
  const prev = previousRange(from, to);
  const [costs, telemetry] = await Promise.all([
    dailyTotals(ctx, { from: prev.from, to, filter: metric.filter, metric: metric.metric }),
    telemetryDaily(ctx, metric.query, prev.from, to),
  ]);
  warnings.push(...telemetry.warnings.filter((w) => !w.startsWith('Telemetry is read for')));
  const units = new Map<string, number>();
  for (const s of telemetry.series) for (const [day, v] of s.days) units.set(day, (units.get(day) ?? 0) + v);
  const pointsFor = (a: string, b: string) =>
    dayRange(a, b).map((day) => {
      const cost = costs.get(day) ?? 0;
      const u = units.has(day) ? units.get(day)! : null;
      return { day, cost, units: u, perUnit: u !== null && u > 0 ? cost / u : null };
    });
  const points = pointsFor(from, to);
  const missing = points.filter((p) => p.cost > 0 && (p.units === null || p.units <= 0)).length;
  if (missing) warnings.push(`${missing} day${missing === 1 ? ' has' : 's have'} cost but no units and ${missing === 1 ? 'is' : 'are'} left out of the totals`);
  const totals = totalsOf(points);
  const previous = totalsOf(pointsFor(prev.from, prev.to));
  const change = totals.perUnit !== null && previous.perUnit !== null && previous.perUnit > 0 ? (totals.perUnit - previous.perUnit) / previous.perUnit : null;
  return { metricId: metric.id ?? '', from, to, points, totals, previous, change, warnings };
}
