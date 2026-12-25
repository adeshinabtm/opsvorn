// Budgets: spend of a filter per month, quarter or year against an amount, with a forecast to the
// end of the period, threshold notices (actual and forecast) and an optional page when exceeded.
import { asc, eq } from 'drizzle-orm';
import { costBudgets } from '../../db/schema';
import { createAlert, resolveAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  addDays,
  budgetPeriodOf,
  type CostBudget,
  type CostBudgetDay,
  type CostBudgetNotice,
  type CostBudgetPeriod,
  type CostBudgetState,
  type CostBudgetStatus,
  type CostBudgetWithStatus,
  type CostMetric,
  dayOf,
  dayRange,
  daysBetween,
  formatCost,
} from '../../shared/cost';
import { costBounds, dailyTotals } from './data';
import { forecastBand, forecastDaily } from './forecast';

type BudgetRow = typeof costBudgets.$inferSelect;

export const DEFAULT_THRESHOLDS = [50, 80, 100];
/** Days of history before the period used for the forecast. */
const HISTORY_DAYS = 90;

export function toBudget(row: BudgetRow): CostBudget {
  return {
    id: row.id,
    name: row.name,
    filter: row.filter,
    period: row.period as CostBudgetPeriod,
    amount: row.amount,
    metric: row.metric as CostMetric,
    thresholds: row.thresholds,
    forecastAlerts: row.forecastAlerts,
    channelIds: row.channelIds,
    pageServiceId: row.pageServiceId,
    enabled: row.enabled,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const budgetThresholds = (b: Pick<CostBudget, 'thresholds'>) =>
  [...new Set((b.thresholds.length ? b.thresholds : DEFAULT_THRESHOLDS).filter((t) => t > 0))].sort((a, b) => a - b);

/** The period a budget is evaluated for: today's, unless the data stopped before the previous one. */
function currentPeriod(period: CostBudgetPeriod, today: string, dataThrough: string | null) {
  const current = budgetPeriodOf(period, today);
  if (!dataThrough) return current;
  const previous = budgetPeriodOf(period, addDays(current.start, -1));
  return dataThrough < previous.start ? budgetPeriodOf(period, dataThrough) : current;
}

/** Spend, forecast and daily curve of a budget for its current period. */
export async function budgetStatus(
  ctx: Ctx,
  budget: CostBudget,
  opts: { today?: string; bounds?: { first: string | null; last: string | null } } = {},
): Promise<CostBudgetStatus> {
  const today = opts.today ?? dayOf(Date.now());
  const bounds = opts.bounds ?? (await costBounds(ctx));
  const p = currentPeriod(budget.period, today, bounds.last);
  const base: CostBudgetStatus = {
    budgetId: budget.id,
    periodKey: p.key,
    periodLabel: p.label,
    start: p.start,
    end: p.end,
    dataThrough: null,
    actual: 0,
    forecast: 0,
    forecastLow: 0,
    forecastHigh: 0,
    pctActual: 0,
    pctForecast: 0,
    state: 'ok',
    method: 'none',
    daily: dayRange(p.start, p.end).map((day) => ({
      day,
      actual: null,
      forecast: null,
      cumulative: null,
      cumulativeForecast: null,
      cumulativeLow: null,
      cumulativeHigh: null,
    })),
    previous: null,
  };
  if (!bounds.first || !bounds.last) return base;

  const through = bounds.last < p.end ? bounds.last : p.end;
  const histFrom = [addDays(p.start, -HISTORY_DAYS), bounds.first].sort()[1]!;
  const prevPeriod = budgetPeriodOf(budget.period, addDays(p.start, -1));
  const loadFrom = prevPeriod.start < histFrom ? prevPeriod.start : histFrom;
  const totals = through >= loadFrom ? await dailyTotals(ctx, { from: loadFrom, to: through, filter: budget.filter, metric: budget.metric }) : new Map<string, number>();

  // History for the forecast starts at the first day this filter had cost (zeros before it would
  // drag the trend down), and ends at the last day with data.
  const firstWithCost = [...totals.keys()].filter((d) => d >= histFrom).sort()[0];
  const history = firstWithCost && firstWithCost <= through ? dayRange(firstWithCost, through).map((d) => totals.get(d) ?? 0) : [];
  const futureStart = through < p.start ? p.start : addDays(through, 1);
  const horizon = futureStart > p.end ? 0 : daysBetween(through, p.end);
  const fc = forecastDaily(history, horizon);
  const offset = daysBetween(through, futureStart) - 1;
  const futureValues = fc.values.slice(offset);

  let actual = 0;
  let cumulative = 0;
  let projected = 0;
  let k = 0;
  const daily: CostBudgetDay[] = base.daily.map((d) => {
    if (d.day <= through) {
      const v = totals.get(d.day) ?? 0;
      actual += v;
      cumulative += v;
      const last = d.day === through;
      return {
        ...d,
        actual: v,
        cumulative,
        cumulativeForecast: last && horizon ? cumulative : null,
        cumulativeLow: last && horizon ? cumulative : null,
        cumulativeHigh: last && horizon ? cumulative : null,
      };
    }
    const v = futureValues[k++] ?? 0;
    projected += v;
    const band = forecastBand(fc.sigma, k);
    return {
      ...d,
      forecast: v,
      cumulativeForecast: cumulative + projected,
      cumulativeLow: Math.max(cumulative, cumulative + projected - band),
      cumulativeHigh: cumulative + projected + band,
    };
  });
  const band = forecastBand(fc.sigma, k);
  const forecast = actual + projected;
  let previous: number | null = null;
  let previousDays = 0;
  for (const day of totals.keys()) {
    if (day >= prevPeriod.start && day <= prevPeriod.end) {
      previous = (previous ?? 0) + totals.get(day)!;
      previousDays++;
    }
  }
  const amount = budget.amount > 0 ? budget.amount : 0;
  const pct = (v: number) => (amount ? (v / amount) * 100 : 0);
  return {
    ...base,
    dataThrough: through >= p.start ? through : null,
    actual,
    forecast,
    forecastLow: Math.max(actual, forecast - band),
    forecastHigh: forecast + band,
    pctActual: pct(actual),
    pctForecast: pct(forecast),
    state: amount && actual >= amount ? 'over' : amount && forecast >= amount ? 'at_risk' : 'ok',
    method: history.length ? fc.method : 'none',
    daily,
    previous: previousDays ? previous : null,
  };
}

export async function listBudgets(ctx: Ctx, today?: string): Promise<CostBudgetWithStatus[]> {
  const list = await ctx.db.select().from(costBudgets).orderBy(asc(costBudgets.name));
  const bounds = await costBounds(ctx);
  const out: CostBudgetWithStatus[] = [];
  for (const row of list) {
    const b = toBudget(row);
    out.push({ ...b, status: await budgetStatus(ctx, b, { today, bounds }) });
  }
  return out;
}

const OPSVORN_ACTOR = { via: 'cost', name: 'Opsvorn' };

function noticeText(b: CostBudget, s: CostBudgetStatus, kind: 'actual' | 'forecast', threshold: number): { title: string; text: string } {
  const cur = (v: number) => formatCost(v);
  if (kind === 'actual') {
    return {
      title: `Budget "${b.name}" ${threshold >= 100 ? 'exceeded' : `reached ${threshold}%`}`,
      text: `${cur(s.actual)} spent of ${cur(b.amount)} for ${s.periodLabel} (${s.pctActual.toFixed(0)}%), forecast ${cur(s.forecast)}.`,
    };
  }
  return {
    title: `Budget "${b.name}" forecast to reach ${threshold}%`,
    text: `Forecast ${cur(s.forecast)} of ${cur(b.amount)} for ${s.periodLabel} (${s.pctForecast.toFixed(0)}%); ${cur(s.actual)} spent so far.`,
  };
}

export interface BudgetEvaluation {
  evaluated: number;
  notices: number;
  pages: number;
}

export interface EvaluateBudgetsOptions {
  today?: string;
  /** false: record crossed thresholds as sent without notifying or paging (demo data). */
  notify?: boolean;
}

/**
 * Sends threshold notices for every enabled budget (each threshold once per period and kind; only
 * the highest newly crossed one is sent) and pages the budget's service when it is exceeded.
 */
export async function evaluateBudgets(ctx: Ctx, opts: EvaluateBudgetsOptions = {}): Promise<BudgetEvaluation> {
  return ctx.mutex.run('cost:budgets', async () => {
    const list = (await ctx.db.select().from(costBudgets)).filter((b) => b.enabled);
    const bounds = await costBounds(ctx);
    const result: BudgetEvaluation = { evaluated: 0, notices: 0, pages: 0 };
    for (const row of list) {
      try {
        const b = toBudget(row);
        const s = await budgetStatus(ctx, b, { today: opts.today, bounds });
        result.evaluated++;
        let state: CostBudgetState = { ...b.state, sent: [...(b.state.sent ?? [])] };
        if (state.period !== s.periodKey) {
          if (state.alertId) await resolveAlert(ctx, state.alertId, { ...OPSVORN_ACTOR, via: 'cost budget period ended' }).catch(() => undefined);
          state = { period: s.periodKey, sent: [], alertId: null };
        }
        if (!b.amount || !s.dataThrough) {
          if (JSON.stringify(state) !== JSON.stringify(b.state)) await ctx.db.update(costBudgets).set({ state }).where(eq(costBudgets.id, b.id));
          continue;
        }
        const sent = state.sent!;
        const was = (kind: 'actual' | 'forecast', t: number) => sent.some((n) => n.kind === kind && n.threshold === t);
        const at = new Date().toISOString();
        const thresholds = budgetThresholds(b);
        const actualNew = thresholds.filter((t) => s.pctActual >= t && !was('actual', t));
        const forecastNew = b.forecastAlerts ? thresholds.filter((t) => s.pctForecast >= t && s.pctActual < t && !was('forecast', t) && !was('actual', t)) : [];
        const send = async (kind: 'actual' | 'forecast', crossed: number[]) => {
          if (!crossed.length) return;
          const top = crossed[crossed.length - 1]!;
          for (const t of crossed) sent.push({ kind, threshold: t, pct: kind === 'actual' ? s.pctActual : s.pctForecast, at } satisfies CostBudgetNotice);
          if (!b.channelIds.length || opts.notify === false) return;
          const { title, text } = noticeText(b, s, kind, top);
          await notifyChannels(
            ctx,
            b.channelIds,
            noticeMessage(ctx, {
              title,
              text,
              url: `/cost/budgets/${b.id}`,
              state: 'triggered',
              severity: kind === 'actual' && top >= 100 ? 'high' : 'warning',
              fields: [
                { name: 'Period', value: s.periodLabel },
                { name: 'Spent', value: formatCost(s.actual) },
                { name: 'Forecast', value: formatCost(s.forecast) },
                { name: 'Budget', value: formatCost(b.amount) },
              ],
              data: { budgetId: b.id, period: s.periodKey, kind, threshold: top, actual: s.actual, forecast: s.forecast, amount: b.amount },
              dedupKey: `cost:budget:${b.id}:${s.periodKey}:${kind}:${top}`,
            }),
          );
          result.notices++;
        };
        await send('actual', actualNew);
        await send('forecast', forecastNew);
        if (b.pageServiceId && s.pctActual >= 100 && !state.alertId && opts.notify !== false) {
          const { alert } = await createAlert(
            ctx,
            {
              serviceId: b.pageServiceId,
              summary: `Budget "${b.name}" exceeded: ${formatCost(s.actual)} of ${formatCost(b.amount)} (${s.periodLabel})`,
              details: `Spend for ${s.periodLabel} is ${s.pctActual.toFixed(0)}% of the budget and is forecast to reach ${formatCost(s.forecast)}.`,
              severity: 'high',
              source: 'cost',
              dedupKey: `cost:budget:${b.id}:${s.periodKey}`,
              meta: { budgetId: b.id, period: s.periodKey, url: `/cost/budgets/${b.id}` },
            },
            OPSVORN_ACTOR,
          );
          state.alertId = alert.id;
          result.pages++;
        }
        if (JSON.stringify(state) !== JSON.stringify(b.state)) await ctx.db.update(costBudgets).set({ state }).where(eq(costBudgets.id, b.id));
      } catch (err) {
        ctx.log.warn(`cost: budget ${row.name} evaluation failed: ${errorMessage(err)}`);
      }
    }
    return result;
  });
}
