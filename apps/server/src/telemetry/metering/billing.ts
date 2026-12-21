// Usage billing: month models (billable quantity, month-to-date cost and month-end forecast per
// product), attribution of the bill to teams, services, ingest keys and tags, the biggest movers,
// hourly usage queries and CSV exports.
//
// Attribution splits each product's bill by its hourly usage: a group that used 30% of a product's
// event volume (or host-hours, or series-hours) this month is attributed 30% of that product's bill,
// commitment included. Prices are today's price list, also for past months.
import { sql, type SQL } from 'drizzle-orm';
import { ingestKeys } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  billableQuantity,
  billBlocks,
  DAY_MS,
  dayOf,
  HOUR_MS,
  monthOf,
  monthStart,
  nextMonthStart,
  parseMonth,
  projectMonth,
  type DailyValue,
  type UsageAttributionRow,
  type UsageCostLine,
  type UsageDailyCost,
  type UsageMover,
  type UsagePrice,
  type UsageProduct,
  type UsageProductLine,
  type UsageSummary,
} from '../../shared/metering';
import { csvCell } from '../cost/csv';
import { num, query } from '../metrics/db';
import { getSettings, priceMap } from './config';
import { productCatalog } from './sources';

type Db = Pick<Ctx, 'db'>;

/** Hours in an average month: peak and average products cost price / 730 per unit-hour. */
export const HOURS_PER_MONTH = 730;

export interface UsageScope {
  /** Product id; empty or `*` for every product. */
  product?: string | null;
  /** '' | team | service | env | ingest_key | tag:<key> */
  dimension?: string | null;
  value?: string | null;
}

const DIMENSION_RE = /^(team|service|env|ingest_key|product|tag:[A-Za-z][A-Za-z0-9_.\-/]{0,99})$/;

export function isUsageDimension(d: string): boolean {
  return DIMENSION_RE.test(d);
}

/** SQL expression of a usage dimension over usage_hourly. */
export function dimensionExpr(d: string): SQL {
  if (d.startsWith('tag:')) return sql`coalesce(tags->>${d.slice(4)}, '')`;
  switch (d) {
    case 'team':
      return sql`team`;
    case 'service':
      return sql`service`;
    case 'env':
      return sql`env`;
    case 'ingest_key':
      return sql`ingest_key`;
    case 'product':
      return sql`product`;
    default:
      throw new Error(`Unknown usage dimension "${d}"`);
  }
}

function scopeWhere(scope: UsageScope | undefined): SQL {
  const parts: SQL[] = [];
  if (scope?.product && scope.product !== '*') parts.push(sql`product = ${scope.product}`);
  if (scope?.dimension) parts.push(sql`${dimensionExpr(scope.dimension)} = ${scope.value ?? ''}`);
  return parts.length ? sql` and ${sql.join(parts, sql` and `)}` : sql``;
}

/** Hourly totals per product over [from, to): product -> hour (epoch ms) -> quantity. */
export async function hourlyTotals(ctx: Db, from: number, to: number, scope?: UsageScope): Promise<Map<string, Map<number, number>>> {
  const rows = await query<{ product: string; h: unknown; q: unknown }>(
    ctx,
    sql`select product, (extract(epoch from hour) * 1000)::bigint as h, sum(quantity) as q from usage_hourly
        where hour >= ${new Date(from)} and hour < ${new Date(to)}${scopeWhere(scope)} group by 1, 2`,
  );
  const out = new Map<string, Map<number, number>>();
  for (const r of rows) {
    let m = out.get(r.product);
    if (!m) {
      m = new Map();
      out.set(r.product, m);
    }
    m.set(num(r.h), num(r.q));
  }
  return out;
}

/** Ingest key id -> display name. */
export async function ingestKeyNames(ctx: Db): Promise<Map<string, string>> {
  const rows = await ctx.db.select({ id: ingestKeys.id, name: ingestKeys.name, prefix: ingestKeys.prefix }).from(ingestKeys);
  return new Map(rows.map((r) => [r.id, `${r.name} (${r.prefix}…)`]));
}

/** Cost of one raw unit (per hour for peak and average products) at the marginal price. */
export function unitRate(product: UsageProduct, price: UsagePrice | undefined): number {
  const p = price ? (price.onDemandPrice ?? price.unitPrice) : product.defaultPrice;
  const perUnit = p / product.blockSize;
  return product.aggregation === 'sum' ? perUnit : perUnit / HOURS_PER_MONTH;
}

function unknownProduct(id: string): UsageProduct {
  return { id, label: id, unit: 'units', blockSize: 1, blockLabel: 'per unit', aggregation: 'sum', defaultPrice: 0, group: 'other', description: '', external: true };
}

// ---------------------------------------------------------------- month model

export interface ProductMonth {
  product: UsageProduct;
  price: UsagePrice;
  /** Hourly totals of the month so far (every elapsed hour, zeros included). */
  hourly: number[];
  /** Sum of `hourly`: the bill is split across groups by their share of it. */
  total: number;
  /** Billable quantity so far (raw units) and projected at month end. */
  accrued: number;
  forecast: number;
  cost: number;
  forecastCost: number;
  previousCost: number;
  /** Daily values per the aggregation, the last 30 days up to the end of the period. */
  recent: DailyValue[];
  /** Per day of the month: cost so far, and predicted cost still to come. */
  dailyActual: number[];
  dailyForecast: number[];
  /** Per day of the month: raw quantity, actual then predicted (meaningful for sum products). */
  dailyQuantity: number[];
}

export interface MonthModel {
  month: string;
  start: number;
  end: number;
  current: boolean;
  monthHours: number;
  elapsedHours: number;
  daysInMonth: number;
  daysElapsed: number;
  products: ProductMonth[];
}

function sumOf(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

/** Daily value of a product per its aggregation: total, busiest hour or mean hour. */
function dayValue(series: Map<number, number>, aggregation: UsageProduct['aggregation'], dayStart: number, hours = 24): number {
  let total = 0;
  let max = 0;
  for (let h = 0; h < hours; h++) {
    const v = series.get(dayStart + h * HOUR_MS) ?? 0;
    total += v;
    if (v > max) max = v;
  }
  if (aggregation === 'sum') return total;
  if (aggregation === 'peak') return max;
  return hours > 0 ? total / hours : 0;
}

/** Billable quantities of a month from its rollup (months past the hourly retention). */
async function rollupBillables(ctx: Db, month: string, monthHours: number, scope?: UsageScope): Promise<Map<string, number>> {
  const rows = await query<{ product: string; total: unknown; peak: unknown }>(
    ctx,
    sql`select product, sum(total) as total, sum(peak) as peak from usage_monthly where month = ${month}${scopeWhere(scope)} group by 1`,
  );
  const out = new Map<string, number>();
  for (const r of rows) {
    const p = productCatalog().find((x) => x.id === r.product) ?? unknownProduct(r.product);
    // Peaks of separate groups may fall in different hours: their sum is an upper bound.
    out.set(r.product, p.aggregation === 'sum' ? num(r.total) : p.aggregation === 'average' ? num(r.total) / monthHours : num(r.peak));
  }
  return out;
}

/**
 * Builds the bill of a month: per product, the billable quantity and cost so far, the month-end
 * forecast (current month), the previous month's cost and daily cost curves. `scope` restricts
 * usage to a product and a dimension value (budgets).
 */
export async function monthModel(
  ctx: Db,
  month: string,
  opts: { now?: number; scope?: UsageScope; previous?: boolean; prices?: Map<string, UsagePrice> } = {},
): Promise<MonthModel> {
  const now = opts.now ?? Date.now();
  const start = parseMonth(month);
  if (!Number.isFinite(start)) throw new Error(`Invalid month "${month}"`);
  const end = nextMonthStart(start);
  const current = now >= start && now < end;
  const future = now < start;
  const monthHours = (end - start) / HOUR_MS;
  const daysInMonth = Math.round((end - start) / DAY_MS);
  const elapsedHours = future ? 0 : current ? Math.floor((now - start) / HOUR_MS) + 1 : monthHours;
  const daysElapsed = future ? 0 : current ? Math.floor((now - start) / DAY_MS) + 1 : daysInMonth;
  const todayStart = current ? Math.floor(now / DAY_MS) * DAY_MS : end;
  const periodEnd = current ? Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS : end;
  const prevStart = monthStart(start - 1);
  const withPrevious = opts.previous !== false;
  const from = Math.min(withPrevious ? prevStart : start, todayStart - 30 * DAY_MS);
  const [totals, prices] = await Promise.all([hourlyTotals(ctx, from, periodEnd, opts.scope), opts.prices ? Promise.resolve(opts.prices) : priceMap(ctx)]);

  const scoped = opts.scope?.product && opts.scope.product !== '*' ? opts.scope.product : null;
  const catalog = productCatalog().filter((p) => !scoped || p.id === scoped);
  for (const id of totals.keys()) if (!catalog.some((p) => p.id === id)) catalog.push(unknownProduct(id));

  // Previous month: from hourly rows while retained, else from the monthly rollup.
  const prevHours = (start - prevStart) / HOUR_MS;
  let prevRollup: Map<string, number> | null = null;
  if (withPrevious && ![...totals.values()].some((m) => [...m.keys()].some((h) => h >= prevStart && h < start))) {
    prevRollup = await rollupBillables(ctx, monthOf(prevStart), prevHours, opts.scope);
  }
  // Months past the hourly retention are billed from the rollup.
  let rollup: Map<string, number> | null = null;
  if (!current && !future && ![...totals.values()].some((m) => [...m.keys()].some((h) => h >= start && h < end))) {
    rollup = await rollupBillables(ctx, month, monthHours, opts.scope);
  }

  const products: ProductMonth[] = [];
  for (const product of catalog) {
    const price = prices.get(product.id) ?? { product: product.id, unitPrice: product.defaultPrice, onDemandPrice: null, committed: 0 };
    const series = totals.get(product.id) ?? new Map<number, number>();
    const hourly = Array.from({ length: elapsedHours }, (_, i) => series.get(start + i * HOUR_MS) ?? 0);
    const total = sumOf(hourly);
    const dailyActual = new Array<number>(daysInMonth).fill(0);
    const dailyForecast = new Array<number>(daysInMonth).fill(0);
    const dailyQuantity = new Array<number>(daysInMonth).fill(0);
    hourly.forEach((v, i) => (dailyQuantity[Math.floor(i / 24)] += v));

    let accrued: number;
    let forecast: number;
    let cost: number;
    let forecastCost: number;
    if (current) {
      const history: DailyValue[] = [];
      for (let d = todayStart - 28 * DAY_MS; d < todayStart; d += DAY_MS) {
        const v = dayValue(series, product.aggregation, d);
        if (!history.length && v <= 0) continue;
        history.push({ day: dayOf(d), value: v });
      }
      const hourOfDay = Math.floor((now - todayStart) / HOUR_MS);
      const remaining = [{ day: dayOf(todayStart), hours: 23 - hourOfDay }];
      for (let d = todayStart + DAY_MS; d < end; d += DAY_MS) remaining.push({ day: dayOf(d), hours: 24 });
      const proj = projectMonth({ aggregation: product.aggregation, history, actualHourly: hourly, remaining, monthHours });
      accrued = proj.accrued;
      forecast = proj.forecast;
      cost = billBlocks(accrued / product.blockSize, price, elapsedHours / monthHours).total;
      forecastCost = Math.max(cost, billBlocks(forecast / product.blockSize, price, 1).total);
      const perHour = proj.days.map((d, i) => (product.aggregation === 'sum' ? d.value / 24 : d.value) * remaining[i].hours);
      const rest = allocateTo(forecastCost - cost, perHour);
      proj.days.forEach((_, i) => {
        dailyForecast[daysElapsed - 1 + i] += rest[i];
        dailyQuantity[daysElapsed - 1 + i] += product.aggregation === 'sum' ? perHour[i] : 0;
      });
    } else if (rollup) {
      accrued = forecast = rollup.get(product.id) ?? 0;
      cost = forecastCost = billBlocks(accrued / product.blockSize, price, 1).total;
    } else {
      accrued = forecast = future ? 0 : billableQuantity(product.aggregation, hourly, monthHours);
      cost = forecastCost = future ? 0 : billBlocks(accrued / product.blockSize, price, 1).total;
    }
    const weights = new Array<number>(Math.max(daysElapsed, 0)).fill(0);
    hourly.forEach((v, i) => (weights[Math.floor(i / 24)] += v));
    allocateTo(cost, weights).forEach((c, d) => (dailyActual[d] = c));

    let previousCost = 0;
    if (withPrevious) {
      const prevQty = prevRollup
        ? (prevRollup.get(product.id) ?? 0)
        : billableQuantity(
            product.aggregation,
            Array.from({ length: prevHours }, (_, i) => series.get(prevStart + i * HOUR_MS) ?? 0),
            prevHours,
          );
      previousCost = prevQty > 0 || price.committed > 0 ? billBlocks(prevQty / product.blockSize, price, 1).total : 0;
    }

    const recent: DailyValue[] = [];
    const lastDay = current ? todayStart : end - DAY_MS;
    for (let d = lastDay - 29 * DAY_MS; d <= lastDay; d += DAY_MS) {
      const hours = current && d === todayStart ? Math.floor((now - todayStart) / HOUR_MS) + 1 : 24;
      recent.push({ day: dayOf(d), value: dayValue(series, product.aggregation, d, hours) });
    }
    products.push({ product, price, hourly, total, accrued, forecast, cost, forecastCost, previousCost, recent, dailyActual, dailyForecast, dailyQuantity });
  }
  return { month, start, end, current, monthHours, elapsedHours, daysInMonth, daysElapsed, products };
}

/** Splits `total` by weights; an all-zero weight vector spreads it evenly. */
function allocateTo(total: number, weights: number[]): number[] {
  if (!weights.length) return [];
  if (!(total > 0)) return weights.map(() => 0);
  const sum = sumOf(weights);
  if (sum <= 0) return weights.map(() => total / weights.length);
  return weights.map((w) => (total * w) / sum);
}

function changePct(recent: DailyValue[]): number | null {
  if (recent.length < 14) return null;
  const v = recent.map((r) => r.value);
  const cur = sumOf(v.slice(-7));
  const prev = sumOf(v.slice(-14, -7));
  return prev > 0 ? ((cur - prev) / prev) * 100 : null;
}

// ---------------------------------------------------------------- summary

/** Shares of each product's month total per value of a dimension: product -> value -> share. */
export async function sharesBy(ctx: Db, model: MonthModel, dimension: string, scope?: UsageScope): Promise<Map<string, Map<string, number>>> {
  const rows = await query<{ product: string; v: string; q: unknown }>(
    ctx,
    sql`select product, ${dimensionExpr(dimension)} as v, sum(quantity) as q from usage_hourly
        where hour >= ${new Date(model.start)} and hour < ${new Date(model.end)}${scopeWhere(scope)} group by 1, 2`,
  );
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.product, (totals.get(r.product) ?? 0) + num(r.q));
  const out = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const t = totals.get(r.product) ?? 0;
    if (t <= 0) continue;
    let m = out.get(r.product);
    if (!m) {
      m = new Map();
      out.set(r.product, m);
    }
    m.set(r.v, num(r.q) / t);
  }
  return out;
}

/** Biggest week-over-week cost changes per product and team, service or ingest key. */
async function movers(ctx: Db, model: MonthModel, now: number): Promise<UsageMover[]> {
  const to = model.current ? Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS : model.end;
  const cut = to - 7 * DAY_MS;
  const from = to - 14 * DAY_MS;
  const byId = new Map(model.products.map((p) => [p.product.id, p]));
  const names = await ingestKeyNames(ctx);
  const out: UsageMover[] = [];
  for (const dimension of ['team', 'service', 'ingest_key'] as const) {
    const rows = await query<{ product: string; v: string; cur: unknown; prev: unknown }>(
      ctx,
      sql`select product, ${dimensionExpr(dimension)} as v,
            sum(quantity) filter (where hour >= ${new Date(cut)}) as cur,
            sum(quantity) filter (where hour < ${new Date(cut)}) as prev
          from usage_hourly where hour >= ${new Date(from)} and hour < ${new Date(to)} group by 1, 2`,
    );
    for (const r of rows) {
      const pm = byId.get(r.product);
      if (!pm || !r.v) continue;
      const rate = unitRate(pm.product, pm.price);
      const current = num(r.cur) * rate;
      const previous = num(r.prev) * rate;
      const delta = current - previous;
      if (Math.abs(delta) < 0.01) continue;
      out.push({ product: r.product, dimension, value: dimension === 'ingest_key' ? (names.get(r.v) ?? r.v) : r.v, current, previous, delta });
    }
  }
  return out.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 10);
}

function dailyCosts(model: MonthModel): UsageDailyCost[] {
  const out: UsageDailyCost[] = [];
  const today = model.current ? model.daysElapsed - 1 : -1;
  for (let d = 0; d < model.daysInMonth; d++) {
    let actual = 0;
    let predicted = 0;
    for (const p of model.products) {
      actual += p.dailyActual[d];
      predicted += p.dailyForecast[d];
    }
    const day = dayOf(model.start + d * DAY_MS);
    if (!model.current) out.push({ day, actual: d < model.daysElapsed ? actual : null, forecast: null });
    else if (d < today) out.push({ day, actual, forecast: null });
    else if (d === today) out.push({ day, actual, forecast: actual + predicted });
    else out.push({ day, actual: null, forecast: predicted });
  }
  return out;
}

/**
 * The usage overview of a month (budgets and events are filled in by the caller). Products without
 * usage, cost or commitment are left out.
 */
export async function usageSummary(ctx: Db, month: string, now = Date.now()): Promise<UsageSummary> {
  const [model, settings] = await Promise.all([monthModel(ctx, month, { now }), getSettings(ctx)]);
  const products: UsageProductLine[] = model.products
    .filter((p) => p.accrued > 0 || p.forecast > 0 || p.cost > 0 || p.previousCost > 0 || p.price.committed > 0 || p.recent.some((r) => r.value > 0))
    .map((p) => ({
      product: p.product.id,
      label: p.product.label,
      unit: p.product.unit,
      blockLabel: p.product.blockLabel,
      group: p.product.group,
      aggregation: p.product.aggregation,
      accrued: p.accrued,
      forecast: p.forecast,
      cost: p.cost,
      forecastCost: p.forecastCost,
      previousCost: p.previousCost,
      unitPrice: p.price.unitPrice,
      committed: p.price.committed,
      sparkline: p.recent.map((r) => r.value),
      change: changePct(p.recent),
    }))
    .sort((a, b) => b.forecastCost - a.forecastCost || b.accrued - a.accrued);

  const teamShares = await sharesBy(ctx, model, 'team');
  const teams = new Map<string, { cost: number; forecastCost: number }>();
  for (const p of model.products) {
    for (const [team, share] of teamShares.get(p.product.id) ?? []) {
      const t = teams.get(team) ?? { cost: 0, forecastCost: 0 };
      t.cost += p.cost * share;
      t.forecastCost += p.forecastCost * share;
      teams.set(team, t);
    }
  }
  const byTeam = [...teams]
    .map(([team, t]) => ({ team, ...t }))
    .filter((t) => t.cost > 0 || t.forecastCost > 0)
    .sort((a, b) => b.forecastCost - a.forecastCost);

  return {
    month,
    currency: settings.currency,
    generatedAt: new Date(now).toISOString(),
    daysElapsed: model.daysElapsed,
    daysInMonth: model.daysInMonth,
    cost: sumOf(model.products.map((p) => p.cost)),
    forecastCost: sumOf(model.products.map((p) => p.forecastCost)),
    previousCost: sumOf(model.products.map((p) => p.previousCost)),
    products,
    daily: dailyCosts(model),
    byTeam,
    movers: await movers(ctx, model, now),
    budgets: [],
    events: [],
  };
}

/** The estimated bill: quantity, blocks, commitment and on-demand split per product. */
export function costLines(model: MonthModel): UsageCostLine[] {
  const fraction = model.current ? model.elapsedHours / model.monthHours : 1;
  return model.products
    .filter((p) => p.accrued > 0 || p.forecast > 0 || p.price.committed > 0)
    .map((p) => {
      const bill = billBlocks(p.accrued / p.product.blockSize, p.price, fraction);
      return {
        product: p.product.id,
        label: p.product.label,
        unit: p.product.unit,
        quantity: p.accrued,
        blocks: bill.blocks,
        unitPrice: p.price.unitPrice,
        onDemandPrice: p.price.onDemandPrice,
        committed: p.price.committed,
        committedCost: bill.committedCost,
        onDemandCost: bill.onDemandCost,
        cost: bill.total,
        forecastQuantity: p.forecast,
        forecastCost: p.forecastCost,
      };
    })
    .sort((a, b) => b.forecastCost - a.forecastCost);
}

// ---------------------------------------------------------------- attribution

export interface AttributionResult {
  month: string;
  dims: string[];
  product: string | null;
  /** Unit of `quantity` when a single product is attributed. */
  unit: string | null;
  cost: number;
  forecastCost: number;
  rows: Array<UsageAttributionRow & { forecastCost: number }>;
  /** Ingest key id -> name, for `ingest_key` values. */
  keyNames: Record<string, string>;
}

const MAX_ATTRIBUTION_ROWS = 1000;

/**
 * Splits the month's bill by the given dimensions. `quantity` is the attributed billable quantity
 * (only when the rows are about a single product).
 */
export async function usageAttribution(ctx: Db, month: string, dims: string[], product: string | null, now = Date.now()): Promise<AttributionResult> {
  const model = await monthModel(ctx, month, { now, previous: false, scope: product ? { product } : undefined });
  const byId = new Map(model.products.map((p) => [p.product.id, p]));
  const cols = dims.map((d, i) => sql`${dimensionExpr(d)} as ${sql.raw(`d${i}`)}`);
  const groupCols = sql.raw(['1', ...dims.map((_, i) => String(i + 2))].join(', '));
  const rows = await query<Record<string, unknown>>(
    ctx,
    sql`select product${cols.length ? sql`, ${sql.join(cols, sql`, `)}` : sql``}, sum(quantity) as q from usage_hourly
        where hour >= ${new Date(model.start)} and hour < ${new Date(model.end)}${scopeWhere(product ? { product } : undefined)}
        group by ${groupCols}`,
  );
  const singleProduct = !!product || dims.includes('product');
  const groups = new Map<string, { keys: string[]; quantity: number; cost: number; forecastCost: number }>();
  for (const r of rows) {
    const pm = byId.get(r.product as string);
    if (!pm || pm.total <= 0) continue;
    const share = num(r.q) / pm.total;
    const keys = dims.map((_, i) => String(r[`d${i}`] ?? ''));
    const k = keys.join('\u0001');
    const g = groups.get(k) ?? { keys, quantity: 0, cost: 0, forecastCost: 0 };
    g.cost += pm.cost * share;
    g.forecastCost += pm.forecastCost * share;
    if (singleProduct) g.quantity += pm.accrued * share;
    groups.set(k, g);
  }
  const cost = sumOf([...groups.values()].map((g) => g.cost));
  const quantity = sumOf([...groups.values()].map((g) => g.quantity));
  const list = [...groups.values()]
    .map((g) => ({ ...g, share: cost > 0 ? g.cost / cost : quantity > 0 ? g.quantity / quantity : 0 }))
    .sort((a, b) => b.cost - a.cost || b.quantity - a.quantity)
    .slice(0, MAX_ATTRIBUTION_ROWS);
  const keyNames: Record<string, string> = {};
  if (dims.includes('ingest_key')) for (const [id, name] of await ingestKeyNames(ctx)) keyNames[id] = name;
  const unitProduct = product ? byId.get(product)?.product : null;
  return {
    month,
    dims,
    product,
    unit: unitProduct ? unitProduct.unit : null,
    cost,
    forecastCost: sumOf(list.map((r) => r.forecastCost)),
    rows: list,
    keyNames,
  };
}

// ---------------------------------------------------------------- hourly usage

export interface HourlyUsageRow {
  hour: string;
  product: string;
  keys: string[];
  quantity: number;
}

export const MAX_HOURLY_ROWS = 20_000;

/** Hourly usage over [from, to), per product and the given dimensions. */
export async function hourlyUsage(ctx: Db, opts: { from: number; to: number; product?: string | null; dims: string[] }): Promise<{ rows: HourlyUsageRow[]; truncated: boolean }> {
  const cols = opts.dims.map((d, i) => sql`${dimensionExpr(d)} as ${sql.raw(`d${i}`)}`);
  const groupCols = sql.raw(['1', '2', ...opts.dims.map((_, i) => String(i + 3))].join(', '));
  const rows = await query<Record<string, unknown>>(
    ctx,
    sql`select (extract(epoch from hour) * 1000)::bigint as h, product${cols.length ? sql`, ${sql.join(cols, sql`, `)}` : sql``}, sum(quantity) as q
        from usage_hourly where hour >= ${new Date(opts.from)} and hour < ${new Date(opts.to)}${scopeWhere(opts.product ? { product: opts.product } : undefined)}
        group by ${groupCols} order by 1, 2 limit ${MAX_HOURLY_ROWS + 1}`,
  );
  return {
    truncated: rows.length > MAX_HOURLY_ROWS,
    rows: rows.slice(0, MAX_HOURLY_ROWS).map((r) => ({
      hour: new Date(num(r.h)).toISOString(),
      product: r.product as string,
      keys: opts.dims.map((_, i) => String(r[`d${i}`] ?? '')),
      quantity: num(r.q),
    })),
  };
}

// ---------------------------------------------------------------- CSV

function csv(header: string[], rows: Array<Array<string | number | null | undefined>>): string {
  return [header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

export function costLinesCsv(lines: UsageCostLine[]): string {
  return csv(
    ['product', 'label', 'unit', 'quantity', 'blocks', 'unit_price', 'on_demand_price', 'committed_blocks', 'committed_cost', 'on_demand_cost', 'cost', 'forecast_quantity', 'forecast_cost'],
    lines.map((l) => [l.product, l.label, l.unit, l.quantity, l.blocks, l.unitPrice, l.onDemandPrice, l.committed, l.committedCost, l.onDemandCost, l.cost, l.forecastQuantity, l.forecastCost]),
  );
}

function dimLabel(d: string): string {
  return d.startsWith('tag:') ? d.slice(4) : d;
}

export function attributionCsv(res: AttributionResult): string {
  return csv(
    [...res.dims.map(dimLabel), 'quantity', 'cost', 'forecast_cost', 'share'],
    res.rows.map((r) => [...r.keys.map((k, i) => (res.dims[i] === 'ingest_key' ? (res.keyNames[k] ?? k) : k)), res.product || res.dims.includes('product') ? r.quantity : null, r.cost, r.forecastCost, r.share]),
  );
}

export function hourlyCsv(dims: string[], rows: HourlyUsageRow[]): string {
  const units = new Map(productCatalog().map((p) => [p.id, p.unit]));
  return csv(
    ['hour', 'product', ...dims.map(dimLabel), 'quantity', 'unit'],
    rows.map((r) => [r.hour, r.product, ...r.keys, r.quantity, units.get(r.product) ?? '']),
  );
}
