// Usage budgets: monthly cost or quantity limits on a product (or every product), optionally scoped
// to a team, service, env, ingest key or attribution tag value. Soft limits and forecast warnings
// notify channels; hard limits and usage anomalies page the budget's service through an alert
// (never blocking ingestion). Events are recorded once per budget and month (anomalies per hour).
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { usageBudgets, usageEvents } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { notifyChannels, noticeMessage } from '../../notify/send';
import type { MessageState } from '../../notify/messages';
import {
  crossingDay,
  DAY_MS,
  detectSpike,
  formatCost,
  formatUsage,
  HOUR_MS,
  monthOf,
  ordinal,
  type UsageBudgetRow,
  type UsageEventRow,
  type UsagePrice,
} from '../../shared/metering';
import type { Severity } from '../../shared/types';
import { hourlyTotals, monthModel, sharesBy, unitRate, type MonthModel, type UsageScope } from './billing';
import { getSettings, priceMap } from './config';
import { catalogProduct } from './sources';

type Budget = typeof usageBudgets.$inferSelect;

export function budgetRow(b: Budget): UsageBudgetRow {
  return {
    id: b.id,
    name: b.name,
    product: b.product,
    measure: b.measure === 'quantity' ? 'quantity' : 'cost',
    dimension: b.dimension,
    dimensionValue: b.dimensionValue,
    softLimit: b.softLimit,
    hardLimit: b.hardLimit,
    value: b.lastValue ?? 0,
    forecast: b.lastForecast ?? 0,
    status: (['ok', 'forecast', 'soft', 'hard'] as const).find((s) => s === b.status) ?? 'ok',
    projectedDay: b.projectedDay,
    enabled: b.enabled,
    forecastWarning: b.forecastWarning,
    anomalyDetection: b.anomalyDetection,
    anomalyFactor: b.anomalyFactor,
    channelIds: b.channelIds,
    pageServiceId: b.pageServiceId,
    lastEvaluatedAt: b.lastEvaluatedAt ? b.lastEvaluatedAt.toISOString() : null,
  };
}

export async function listBudgets(ctx: Pick<Ctx, 'db'>): Promise<UsageBudgetRow[]> {
  const rows = await ctx.db.select().from(usageBudgets).orderBy(usageBudgets.name);
  return rows.map(budgetRow);
}

export function eventRow(e: typeof usageEvents.$inferSelect): UsageEventRow {
  return {
    id: e.id,
    kind: e.kind,
    severity: e.severity,
    title: e.title,
    product: e.product,
    metric: e.metric,
    budgetId: e.budgetId,
    capId: e.capId,
    details: e.details,
    alertId: e.alertId,
    createdAt: e.createdAt.toISOString(),
  };
}

export async function listEvents(ctx: Pick<Ctx, 'db'>, opts: { limit?: number; kind?: string; budgetId?: string; days?: number } = {}): Promise<UsageEventRow[]> {
  const where = [gte(usageEvents.createdAt, new Date(Date.now() - (opts.days ?? 90) * DAY_MS))];
  if (opts.kind) where.push(eq(usageEvents.kind, opts.kind));
  if (opts.budgetId) where.push(eq(usageEvents.budgetId, opts.budgetId));
  const rows = await ctx.db
    .select()
    .from(usageEvents)
    .where(and(...where))
    .orderBy(desc(usageEvents.createdAt))
    .limit(opts.limit ?? 100);
  return rows.map(eventRow);
}

// ---------------------------------------------------------------- evaluation

export interface BudgetEvaluation {
  value: number;
  forecast: number;
  status: UsageBudgetRow['status'];
  /** The day of the month the forecast crosses the next limit not reached yet. */
  projectedDay: number | null;
  /** The last complete hour against the usual hour, when anomaly detection is on. */
  anomaly: { spike: boolean; latest: number; baseline: number } | null;
}

function lowestLimit(b: Pick<Budget, 'softLimit' | 'hardLimit'>): number | null {
  const limits = [b.softLimit, b.hardLimit].filter((l): l is number => typeof l === 'number' && l > 0);
  return limits.length ? Math.min(...limits) : null;
}

/** The lowest limit `value` hasn't reached yet. */
function nextLimit(b: Pick<Budget, 'softLimit' | 'hardLimit'>, value: number): number | null {
  const limits = [b.softLimit, b.hardLimit].filter((l): l is number => typeof l === 'number' && l > 0 && value < l);
  return limits.length ? Math.min(...limits) : null;
}

function scopeOf(b: Budget): UsageScope {
  return { product: b.product === '*' ? null : b.product, dimension: b.dimension || null, value: b.dimensionValue };
}

/** Value, forecast and status of one budget against this month's usage. */
export async function measureBudget(ctx: Pick<Ctx, 'db'>, b: Budget, full: MonthModel, prices: Map<string, UsagePrice>, now: number): Promise<BudgetEvaluation> {
  const scope = scopeOf(b);
  const lowest = lowestLimit(b);
  let value = 0;
  let forecast = 0;
  let projectedDay: number | null = null;
  if (b.measure === 'quantity' && scope.product) {
    const model = await monthModel(ctx, full.month, { now, prices, previous: false, scope });
    const pm = model.products.find((p) => p.product.id === scope.product);
    if (pm) {
      value = pm.accrued / pm.product.blockSize;
      forecast = pm.forecast / pm.product.blockSize;
      const next = nextLimit(b, value);
      // Peak and average quantities have no cumulative curve to cross.
      if (next !== null && forecast >= next && pm.product.aggregation === 'sum') projectedDay = crossingDay(pm.dailyQuantity, pm.forecast, next * pm.product.blockSize);
    }
  } else {
    const products = full.products.filter((p) => !scope.product || p.product.id === scope.product);
    const shares = scope.dimension ? await sharesBy(ctx, full, scope.dimension, scope.product ? { product: scope.product } : undefined) : null;
    const curve = new Array<number>(full.daysInMonth).fill(0);
    for (const p of products) {
      const share = shares ? (shares.get(p.product.id)?.get(scope.value ?? '') ?? 0) : 1;
      if (share <= 0) continue;
      value += p.cost * share;
      forecast += p.forecastCost * share;
      for (let d = 0; d < curve.length; d++) curve[d] += (p.dailyActual[d] + p.dailyForecast[d]) * share;
    }
    const next = nextLimit(b, value);
    if (next !== null && forecast >= next) projectedDay = crossingDay(curve, forecast, next);
  }

  let status: BudgetEvaluation['status'] = 'ok';
  if (b.hardLimit !== null && b.hardLimit > 0 && value >= b.hardLimit) status = 'hard';
  else if (b.softLimit !== null && b.softLimit > 0 && value >= b.softLimit) status = 'soft';
  else if (b.forecastWarning && lowest !== null && forecast >= lowest) status = 'forecast';

  let anomaly: BudgetEvaluation['anomaly'] = null;
  if (b.anomalyDetection) anomaly = await budgetAnomaly(ctx, b, scope, prices, lowest, now);
  return { value, forecast, status, projectedDay, anomaly };
}

/** Compares the last complete hour of the budget's scope with the median of the week before. */
async function budgetAnomaly(ctx: Pick<Ctx, 'db'>, b: Budget, scope: UsageScope, prices: Map<string, UsagePrice>, lowest: number | null, now: number) {
  const last = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
  const from = last - 168 * HOUR_MS;
  const totals = await hourlyTotals(ctx, from, last + HOUR_MS, scope);
  const quantity = b.measure === 'quantity' && !!scope.product;
  const series = new Array<number>(169).fill(0);
  for (const [productId, hours] of totals) {
    const product = catalogProduct(productId);
    if (!product) continue;
    const rate = quantity ? 1 / product.blockSize : unitRate(product, prices.get(productId));
    for (const [h, q] of hours) {
      const i = Math.round((h - from) / HOUR_MS);
      if (i >= 0 && i < series.length) series[i] += q * rate;
    }
  }
  const latest = series[168];
  // A spike must also matter against the budget: half an average hour of its lowest limit.
  const minIncrease = lowest !== null ? lowest / (30 * 24) / 2 : 0;
  const { spike, baseline } = detectSpike(series.slice(0, 168), latest, b.anomalyFactor, minIncrease);
  return { spike, latest, baseline };
}

function describe(b: Budget, v: number, currency: string): string {
  if (b.measure === 'quantity') {
    const p = catalogProduct(b.product);
    return p ? `${formatUsage(v * p.blockSize, p.unit)}` : v.toFixed(2);
  }
  return formatCost(v, currency);
}

function scopeLabel(b: Budget): string {
  const product = b.product === '*' ? 'all products' : (catalogProduct(b.product)?.label ?? b.product);
  if (!b.dimension) return product;
  const dim = b.dimension.startsWith('tag:') ? b.dimension.slice(4) : b.dimension.replace('_', ' ');
  return `${product}, ${dim} ${b.dimensionValue || '(none)'}`;
}

async function recordEvent(
  ctx: Ctx,
  b: Budget,
  e: { kind: string; severity: 'info' | 'warning' | 'critical'; title: string; dedupKey: string; details: Record<string, unknown> },
): Promise<string | null> {
  const [row] = await ctx.db
    .insert(usageEvents)
    .values({ kind: e.kind, severity: e.severity, title: e.title, product: b.product === '*' ? null : b.product, budgetId: b.id, details: e.details, dedupKey: e.dedupKey })
    .onConflictDoNothing()
    .returning({ id: usageEvents.id });
  return row?.id ?? null;
}

/** Notifies the budget's channels and, for pages, raises an alert on its service. */
async function announce(ctx: Ctx, b: Budget, eventId: string, opts: { title: string; text: string; severity: Severity; state: MessageState; page: boolean; fields: Array<{ name: string; value: string }> }) {
  const url = `/usage/budgets?budget=${b.id}`;
  if (opts.page && b.pageServiceId) {
    try {
      const { alert } = await createAlert(ctx, {
        serviceId: b.pageServiceId,
        summary: opts.title,
        details: `${opts.text}\n\n${opts.fields.map((f) => `${f.name}: ${f.value}`).join('\n')}\n\n${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
        severity: opts.severity,
        source: 'metering',
        dedupKey: `metering:${b.id}`,
        meta: { budgetId: b.id, eventId, product: b.product },
      });
      await ctx.db.update(usageEvents).set({ alertId: alert.id }).where(eq(usageEvents.id, eventId));
    } catch (err) {
      ctx.log.warn(`metering: paging for budget ${b.name} failed: ${errorMessage(err)}`);
    }
  }
  if (b.channelIds.length) {
    const msg = noticeMessage(ctx, { title: opts.title, text: opts.text, url, state: opts.state, severity: opts.severity, fields: opts.fields, dedupKey: `metering:${b.id}` });
    await notifyChannels(ctx, b.channelIds, msg).catch((err) => ctx.log.warn(`metering: budget notification failed: ${errorMessage(err)}`));
  }
}

/** Evaluates enabled budgets (or one budget), records their status and raises events. */
export async function evaluateBudgets(ctx: Ctx, now = Date.now(), onlyId?: string): Promise<UsageBudgetRow[]> {
  const where = onlyId ? eq(usageBudgets.id, onlyId) : eq(usageBudgets.enabled, true);
  const budgets = await ctx.db.select().from(usageBudgets).where(where);
  if (!budgets.length) return [];
  const month = monthOf(now);
  const prices = await priceMap(ctx);
  const full = await monthModel(ctx, month, { now, prices, previous: false });
  const settings = await getSettings(ctx);
  const out: UsageBudgetRow[] = [];
  for (const b of budgets) {
    try {
      const r = await measureBudget(ctx, b, full, prices, now);
      const [updated] = await ctx.db
        .update(usageBudgets)
        .set({ status: r.status, lastValue: r.value, lastForecast: r.forecast, projectedDay: r.projectedDay, lastEvaluatedAt: new Date(now) })
        .where(eq(usageBudgets.id, b.id))
        .returning();
      out.push(budgetRow(updated ?? b));
      if (b.enabled) await raiseEvents(ctx, b, r, month, settings.currency, now);
    } catch (err) {
      ctx.log.warn(`metering: budget ${b.name} evaluation failed: ${errorMessage(err)}`);
      out.push(budgetRow(b));
    }
  }
  return out;
}

async function raiseEvents(ctx: Ctx, b: Budget, r: BudgetEvaluation, month: string, currency: string, now: number): Promise<void> {
  const scope = scopeLabel(b);
  const fields = [
    { name: 'Budget', value: b.name },
    { name: 'Scope', value: scope },
    { name: 'Month to date', value: describe(b, r.value, currency) },
    { name: 'Forecast', value: describe(b, r.forecast, currency) },
    ...(b.softLimit ? [{ name: 'Soft limit', value: describe(b, b.softLimit, currency) }] : []),
    ...(b.hardLimit ? [{ name: 'Hard limit', value: describe(b, b.hardLimit, currency) }] : []),
  ];
  const details = { value: r.value, forecast: r.forecast, softLimit: b.softLimit, hardLimit: b.hardLimit, measure: b.measure, month, currency, projectedDay: r.projectedDay };
  if (r.status === 'hard' && b.hardLimit) {
    const title = `Budget "${b.name}" exceeded its hard limit: ${describe(b, r.value, currency)} of ${describe(b, b.hardLimit, currency)}`;
    const id = await recordEvent(ctx, b, { kind: 'budget_hard', severity: 'critical', title, dedupKey: `budget_hard:${b.id}:${month}`, details });
    if (id) await announce(ctx, b, id, { title, text: `${scope} has used ${describe(b, r.value, currency)} this month, over the hard limit of ${describe(b, b.hardLimit, currency)}. Ingestion is not blocked.`, severity: 'critical', state: 'triggered', page: true, fields });
  } else if (r.status === 'soft' && b.softLimit) {
    const title = `Budget "${b.name}" passed its soft limit: ${describe(b, r.value, currency)} of ${describe(b, b.softLimit, currency)}`;
    const id = await recordEvent(ctx, b, { kind: 'budget_soft', severity: 'warning', title, dedupKey: `budget_soft:${b.id}:${month}`, details });
    if (id) await announce(ctx, b, id, { title, text: `${scope} is at ${describe(b, r.value, currency)} this month (forecast ${describe(b, r.forecast, currency)}${r.projectedDay ? `, over the hard limit by the ${ordinal(r.projectedDay)}` : ''}).`, severity: 'warning', state: 'degraded', page: false, fields });
  } else if (r.status === 'forecast') {
    const limit = lowestLimit(b) ?? 0;
    const by = r.projectedDay ? `by the ${ordinal(r.projectedDay)}` : 'this month';
    const title = `Budget "${b.name}" is projected to exceed ${describe(b, limit, currency)} ${by}`;
    const id = await recordEvent(ctx, b, { kind: 'budget_forecast', severity: 'info', title, dedupKey: `budget_forecast:${b.id}:${month}`, details });
    if (id) await announce(ctx, b, id, { title, text: `${scope} is forecast to reach ${describe(b, r.forecast, currency)} this month.`, severity: 'info', state: 'reminder', page: false, fields });
  }

  if (r.anomaly?.spike) {
    const hour = new Date(Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS).toISOString();
    const rate = (v: number) => (b.measure === 'quantity' ? `${describe(b, v, currency)}/h` : `${formatCost(v, currency)}/h`);
    const title = `Usage anomaly on budget "${b.name}": ${rate(r.anomaly.latest)} against a usual ${rate(r.anomaly.baseline)}`;
    const id = await recordEvent(ctx, b, {
      kind: 'usage_anomaly',
      severity: 'warning',
      title,
      dedupKey: `usage_anomaly:${b.id}:${hour}`,
      details: { ...details, hour, latest: r.anomaly.latest, baseline: r.anomaly.baseline, factor: b.anomalyFactor },
    });
    if (id) {
      await announce(ctx, b, id, {
        title,
        text: `${scope} used ${(r.anomaly.latest / Math.max(r.anomaly.baseline, 1e-9)).toFixed(1)}x its usual hourly volume in the hour starting ${hour.slice(11, 16)} UTC.`,
        severity: 'warning',
        state: 'triggered',
        page: true,
        fields,
      });
    }
  }
  if (b.pageServiceId && r.status !== 'hard' && !r.anomaly?.spike) {
    await resolveServiceAlerts(ctx, b.pageServiceId, `metering:${b.id}`, 'usage back within budget').catch(() => 0);
  }
}

/** Status counts for the usage overview. */
export async function budgetCounts(ctx: Pick<Ctx, 'db'>): Promise<Record<string, number>> {
  const rows = await ctx.db
    .select({ status: usageBudgets.status, n: sql<number>`count(*)::int` })
    .from(usageBudgets)
    .where(eq(usageBudgets.enabled, true))
    .groupBy(usageBudgets.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
