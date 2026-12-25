// The cost overview: month to date against last month, the month-end forecast, the trend, the
// biggest services, teams and accounts, and what needs attention (anomalies, budgets).
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import {
  addDays,
  addMonths,
  type CostOverview,
  dayRange,
  daysBetween,
  monthEnd,
  monthStart,
} from '../../shared/cost';
import { countOpenAnomalies, listAnomalies } from './anomalies';
import { listBudgets } from './budgets';
import { costBounds, dailyTotals } from './data';
import { dimensionValues } from './explorer';
import { forecastBand, forecastDaily } from './forecast';
import { fromSql, joinsFor, num } from './sqlbase';

const TREND_DAYS = 90;
const TOP = 6;

/** The same span of days in the previous month (clipped to that month's length). */
export function previousMonthToDate(day: string): { from: string; to: string } {
  const from = addMonths(day, -1);
  const end = monthEnd(from);
  const to = addDays(from, daysBetween(monthStart(day), day));
  return { from, to: to > end ? end : to };
}

const sumRange = (daily: Map<string, number>, from: string, to: string) => {
  let total = 0;
  for (const [day, v] of daily) if (day >= from && day <= to) total += v;
  return total;
};

export async function costOverview(ctx: Ctx): Promise<CostOverview> {
  const bounds = await costBounds(ctx);
  const [importStats] = rows<{ n: number; last: string | null }>(
    await ctx.db.execute(sql`select count(*)::int as n, max(finished_at)::text as last from cost_imports where status = 'ok'`),
  );
  const [budgets, openAnomalies, latest] = await Promise.all([listBudgets(ctx), countOpenAnomalies(ctx), listAnomalies(ctx, { status: 'active', limit: 5 })]);
  const budgetSummary = {
    total: budgets.length,
    over: budgets.filter((b) => b.enabled && b.status.state === 'over').length,
    atRisk: budgets.filter((b) => b.enabled && b.status.state === 'at_risk').length,
    worst: budgets
      .filter((b) => b.enabled)
      .sort((a, b) => b.status.pctForecast - a.status.pctForecast)
      .slice(0, 5)
      .map((b) => ({ id: b.id, name: b.name, pctForecast: b.status.pctForecast, pctActual: b.status.pctActual })),
  };
  const base: CostOverview = {
    currency: 'USD',
    dataThrough: bounds.last,
    monthToDate: 0,
    previousMonthToDate: 0,
    previousMonth: 0,
    forecastMonth: 0,
    forecastLow: 0,
    forecastHigh: 0,
    last30: 0,
    previous30: 0,
    allocatedShare: null,
    daily: [],
    topServices: [],
    topOpsvornServices: [],
    topTeams: [],
    topAccounts: [],
    providers: [],
    anomalies: { open: openAnomalies, latest },
    budgets: budgetSummary,
    imports: { count: importStats?.n ?? 0, lastAt: importStats?.last ? new Date(importStats.last).toISOString() : null },
  };
  const last = bounds.last;
  if (!last) return base;

  const monthFrom = monthStart(last);
  const prevMtd = previousMonthToDate(last);
  const prevMonthFrom = addMonths(last, -1);
  const historyFrom = [addDays(last, -(TREND_DAYS - 1)), addDays(last, -59), prevMonthFrom].sort()[0]!;
  const from30 = addDays(last, -29);
  const top = (dimension: string) => dimensionValues(ctx, { dimension, from: from30, to: last, limit: TOP });
  const allocJoins = joinsFor('team');
  const [daily, services, opsvornServices, teams, accounts, providers, currencyRows, allocRows] = await Promise.all([
    dailyTotals(ctx, { from: historyFrom, to: last }),
    top('service'),
    top('opsvorn_service'),
    top('team'),
    top('account'),
    top('provider'),
    ctx.db.execute(sql`
      select ci.currency, count(*)::int as n from ${fromSql(joinsFor())}
      where ci.day between ${from30}::date and ${last}::date group by 1 order by 2 desc limit 1`),
    ctx.db.execute(sql`
      select sum(ci.effective_cost * coalesce(ts.fraction, 1)) as total,
        sum(case when coalesce(ts.target, ci.team, '') <> '' then ci.effective_cost * coalesce(ts.fraction, 1) else 0 end) as allocated
      from ${fromSql(allocJoins)} where ci.day between ${from30}::date and ${last}::date`),
  ]);

  const dense = dayRange(historyFrom, last).map((day) => daily.get(day) ?? 0);
  const monthToDate = sumRange(daily, monthFrom, last);
  const remaining = daysBetween(last, monthEnd(last));
  const forecast = forecastDaily(dense, remaining);
  const projected = forecast.values.reduce((a, b) => a + b, 0);
  const band = forecastBand(forecast.sigma, remaining);
  const [alloc] = rows<{ total: number | string | null; allocated: number | string | null }>(allocRows);
  const total30 = num(alloc?.total);
  return {
    ...base,
    currency: rows<{ currency: string }>(currencyRows)[0]?.currency || 'USD',
    monthToDate,
    previousMonthToDate: sumRange(daily, prevMtd.from, prevMtd.to),
    previousMonth: sumRange(daily, prevMonthFrom, monthEnd(prevMonthFrom)),
    forecastMonth: monthToDate + projected,
    forecastLow: monthToDate + Math.max(0, projected - band),
    forecastHigh: monthToDate + projected + band,
    last30: sumRange(daily, from30, last),
    previous30: sumRange(daily, addDays(last, -59), addDays(last, -30)),
    allocatedShare: total30 > 0 ? num(alloc?.allocated) / total30 : null,
    daily: dayRange(addDays(last, -(TREND_DAYS - 1)), last).map((day) => ({ day, cost: daily.get(day) ?? 0 })),
    topServices: services,
    topOpsvornServices: opsvornServices.filter((v) => v.value),
    topTeams: teams.filter((v) => v.value),
    topAccounts: accounts,
    providers,
  };
}
