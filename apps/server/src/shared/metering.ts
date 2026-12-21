// Usage metering and cost governance for Vigil itself, shared by the server (api/usage.ts,
// telemetry/metering) and the web UI (@shared/metering): the billable product catalog, default list
// prices, billing math (commitments, on-demand overage, 99th percentile host billing), the month-end
// forecast (linear trend with weekday seasonality) and the API payload types.
//
// Conventions: quantities are in each product's raw unit (hosts, series, bytes, events, runs); prices
// are per billing block (for example per 100 custom metrics); hours and days are UTC, days are
// 'YYYY-MM-DD' strings and months 'YYYY-MM'.
import { formatChange, formatCost } from './cost';

export { formatChange, formatCost };

// ---------------------------------------------------------------- catalog

/**
 * How hourly usage turns into a monthly billable quantity:
 * - `sum`: flows (bytes, events, runs) add up;
 * - `peak`: hosts are billed on the 99th percentile of hourly counts (the busiest 1% of hours is
 *   ignored);
 * - `average`: custom metrics are billed on the average number of active series per hour.
 */
export type UsageAggregation = 'sum' | 'peak' | 'average';

export const USAGE_GROUPS = ['infrastructure', 'metrics', 'logs', 'apm', 'rum', 'synthetics', 'testing', 'other'] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];
export const USAGE_GROUP_LABELS: Record<UsageGroup, string> = {
  infrastructure: 'Infrastructure',
  metrics: 'Metrics',
  logs: 'Logs',
  apm: 'APM',
  rum: 'Real user monitoring',
  synthetics: 'Synthetics and checks',
  testing: 'Testing and automation',
  other: 'Other',
};

export interface UsageProduct {
  id: string;
  label: string;
  /** Raw unit stored in usage_hourly. */
  unit: string;
  /** Raw units per billing block. */
  blockSize: number;
  /** How the price is quoted: "per 100 custom metrics / month". */
  blockLabel: string;
  aggregation: UsageAggregation;
  /** Default price per block (public list price level, editable). */
  defaultPrice: number;
  group: UsageGroup;
  description: string;
  /** Reported by another module through `registerUsageSource`. */
  external?: boolean;
}

export const USAGE_PRODUCTS: UsageProduct[] = [
  {
    id: 'infra_hosts',
    label: 'Infrastructure hosts',
    unit: 'hosts',
    blockSize: 1,
    blockLabel: 'per host / month',
    aggregation: 'peak',
    defaultPrice: 15,
    group: 'infrastructure',
    description: 'Distinct hosts reporting each hour, billed on the 99th percentile hour of the month.',
  },
  {
    id: 'apm_hosts',
    label: 'APM hosts',
    unit: 'hosts',
    blockSize: 1,
    blockLabel: 'per host / month',
    aggregation: 'peak',
    defaultPrice: 31,
    group: 'apm',
    description: 'Distinct hosts sending traces each hour, billed on the 99th percentile hour.',
  },
  {
    id: 'custom_metrics',
    label: 'Custom metrics',
    unit: 'series',
    blockSize: 100,
    blockLabel: 'per 100 custom metrics / month',
    aggregation: 'average',
    defaultPrice: 5,
    group: 'metrics',
    description: 'Distinct active custom metric series (name and tag set) per hour, averaged over the month.',
  },
  {
    id: 'metric_points',
    label: 'Metric points ingested',
    unit: 'points',
    blockSize: 1_000_000,
    blockLabel: 'per million points',
    aggregation: 'sum',
    defaultPrice: 0,
    group: 'metrics',
    description: 'Metric data points written, per ingest key (informational by default).',
  },
  {
    id: 'logs_ingested',
    label: 'Logs ingested',
    unit: 'bytes',
    blockSize: 1e9,
    blockLabel: 'per GB ingested',
    aggregation: 'sum',
    defaultPrice: 0.1,
    group: 'logs',
    description: 'Uncompressed log bytes received, before exclusion filters.',
  },
  {
    id: 'logs_indexed',
    label: 'Indexed logs',
    unit: 'events',
    blockSize: 1_000_000,
    blockLabel: 'per million log events',
    aggregation: 'sum',
    defaultPrice: 1.7,
    group: 'logs',
    description: 'Log events stored and searchable.',
  },
  {
    id: 'spans_ingested',
    label: 'Spans ingested',
    unit: 'bytes',
    blockSize: 1e9,
    blockLabel: 'per GB ingested',
    aggregation: 'sum',
    defaultPrice: 0.1,
    group: 'apm',
    description: 'Uncompressed span bytes received, before sampling.',
  },
  {
    id: 'spans_indexed',
    label: 'Indexed spans',
    unit: 'spans',
    blockSize: 1_000_000,
    blockLabel: 'per million spans',
    aggregation: 'sum',
    defaultPrice: 1.7,
    group: 'apm',
    description: 'Spans stored and searchable.',
  },
  {
    id: 'traces',
    label: 'Traces',
    unit: 'traces',
    blockSize: 1_000_000,
    blockLabel: 'per million traces',
    aggregation: 'sum',
    defaultPrice: 0,
    group: 'apm',
    description: 'Root spans stored (informational by default).',
  },
  {
    id: 'rum_sessions',
    label: 'RUM sessions',
    unit: 'sessions',
    blockSize: 1000,
    blockLabel: 'per 1,000 sessions',
    aggregation: 'sum',
    defaultPrice: 1.5,
    group: 'rum',
    description: 'Real user browser sessions started (synthetic sessions excluded).',
  },
  {
    id: 'llm_spans',
    label: 'LLM requests',
    unit: 'requests',
    blockSize: 10_000,
    blockLabel: 'per 10,000 LLM requests',
    aggregation: 'sum',
    defaultPrice: 8,
    group: 'apm',
    description: 'LLM requests received, one per LLM observability span.',
  },
  {
    id: 'profiles',
    label: 'Profiles',
    unit: 'profiles',
    blockSize: 1000,
    blockLabel: 'per 1,000 profiles',
    aggregation: 'sum',
    defaultPrice: 0,
    group: 'apm',
    description: 'Continuous profiler uploads (informational by default).',
  },
  {
    id: 'check_runs',
    label: 'Uptime check runs',
    unit: 'runs',
    blockSize: 10_000,
    blockLabel: 'per 10,000 runs',
    aggregation: 'sum',
    defaultPrice: 5,
    group: 'synthetics',
    description: 'HTTP, TCP, DNS, ping and TLS check runs.',
  },
  {
    id: 'synthetics_api',
    label: 'Synthetic API test runs',
    unit: 'runs',
    blockSize: 10_000,
    blockLabel: 'per 10,000 runs',
    aggregation: 'sum',
    defaultPrice: 5,
    group: 'synthetics',
    description: 'Multistep API test runs.',
  },
  {
    id: 'synthetics_browser',
    label: 'Synthetic browser test runs',
    unit: 'runs',
    blockSize: 1000,
    blockLabel: 'per 1,000 runs',
    aggregation: 'sum',
    defaultPrice: 12,
    group: 'synthetics',
    description: 'Browser test runs.',
  },
  {
    id: 'loadtest_vu_minutes',
    label: 'Load-test VU-minutes',
    unit: 'VU-minutes',
    blockSize: 1000,
    blockLabel: 'per 1,000 VU-minutes',
    aggregation: 'sum',
    defaultPrice: 2,
    group: 'testing',
    description: 'Virtual-user minutes run by load tests.',
    external: true,
  },
  {
    id: 'e2e_runs',
    label: 'End-to-end test runs',
    unit: 'runs',
    blockSize: 1000,
    blockLabel: 'per 1,000 runs',
    aggregation: 'sum',
    defaultPrice: 12,
    group: 'testing',
    description: 'End-to-end monitor runs.',
    external: true,
  },
  {
    id: 'rpa_runs',
    label: 'RPA bot runs',
    unit: 'runs',
    blockSize: 1000,
    blockLabel: 'per 1,000 runs',
    aggregation: 'sum',
    defaultPrice: 12,
    group: 'testing',
    description: 'Robotic process automation runs.',
    external: true,
  },
];

const PRODUCT_INDEX = new Map(USAGE_PRODUCTS.map((p) => [p.id, p]));

export function usageProduct(id: string): UsageProduct | undefined {
  return PRODUCT_INDEX.get(id);
}

export const USAGE_DIMENSIONS = ['team', 'service', 'env', 'ingest_key', 'product'] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];
export const USAGE_DIMENSION_LABELS: Record<UsageDimension, string> = {
  team: 'Team',
  service: 'Service',
  env: 'Environment',
  ingest_key: 'Ingest key',
  product: 'Product',
};

/** Attribution tags collected by default (configurable in the usage settings). */
export const DEFAULT_ATTRIBUTION_TAGS = ['cost-center'];

/** Canonical, order-independent form of attribution tags, used in the usage_hourly key. */
export function usageTagsKey(tags: Record<string, string>): string {
  const keys = Object.keys(tags).filter((k) => tags[k] !== '').sort();
  return keys.map((k) => `${k}:${tags[k]}`).join(',');
}

// ---------------------------------------------------------------- billing

export interface UsagePrice {
  product: string;
  /** Price per block under the commitment (the list price when there is none). */
  unitPrice: number;
  /** Price per block above the commitment; null uses `unitPrice`. */
  onDemandPrice: number | null;
  /** Committed blocks per month, billed even when unused. */
  committed: number;
}

export interface UsageBill {
  /** Billable blocks. */
  blocks: number;
  committedCost: number;
  onDemandCost: number;
  total: number;
}

/**
 * Bill for `blocks` billing blocks: the commitment is paid in full, usage above it at the on-demand
 * rate. `fraction` prorates the commitment (0.5 halfway through the month, for month-to-date).
 */
export function billBlocks(blocks: number, price: UsagePrice, fraction = 1): UsageBill {
  const committed = Math.max(0, price.committed) * fraction;
  const committedCost = committed * price.unitPrice;
  const onDemandCost = Math.max(0, blocks - committed) * (price.onDemandPrice ?? price.unitPrice);
  return { blocks, committedCost, onDemandCost, total: committedCost + onDemandCost };
}

/**
 * Billable quantity of a period from its hourly totals. `periodHours` is the length of the period in
 * hours; hours missing from `hourly` count as zero.
 */
export function billableQuantity(aggregation: UsageAggregation, hourly: number[], periodHours: number): number {
  let total = 0;
  for (const v of hourly) total += v;
  if (aggregation === 'sum') return total;
  if (aggregation === 'average') return periodHours > 0 ? total / periodHours : 0;
  const values = hourly.filter((v) => v > 0).sort((a, b) => a - b);
  const discard = Math.floor(Math.max(periodHours, hourly.length) * 0.01);
  const idx = values.length - 1 - discard;
  return idx >= 0 ? values[idx] : 0;
}

/** Splits `total` across weights proportionally (all zero weights: equal split). */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length) return [];
  if (sum <= 0) return weights.map(() => total / weights.length);
  return weights.map((w) => (total * w) / sum);
}

// ---------------------------------------------------------------- calendar

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export function monthOf(t: number | Date): string {
  return new Date(t).toISOString().slice(0, 7);
}

export function dayOf(t: number | Date): string {
  return new Date(t).toISOString().slice(0, 10);
}

/** UTC start of the month containing `t`. */
export function monthStart(t: number | Date): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** UTC start of the month after the one containing `t`. */
export function nextMonthStart(t: number | Date): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** Parses 'YYYY-MM' into the UTC start of that month (NaN when invalid). */
export function parseMonth(month: string): number {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return Number.NaN;
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return Number.NaN;
  return Date.UTC(Number(m[1]), mo - 1, 1);
}

function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}

/** "1st", "2nd", "21st"... */
export function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

// ---------------------------------------------------------------- forecast

export interface DailyValue {
  day: string;
  value: number;
}

/** Days of history the forecast looks at. */
export const FORECAST_HISTORY_DAYS = 28;

/**
 * Weekday factors (Sunday first): the mean of each weekday over the overall mean. Needs two full
 * weeks of history; otherwise every factor is 1.
 */
export function weekdayFactors(history: DailyValue[]): number[] {
  const factors = [1, 1, 1, 1, 1, 1, 1];
  if (history.length < 14) return factors;
  const sums = [0, 0, 0, 0, 0, 0, 0];
  const counts = [0, 0, 0, 0, 0, 0, 0];
  let total = 0;
  for (const h of history) {
    const w = weekdayOf(h.day);
    sums[w] += h.value;
    counts[w] += 1;
    total += h.value;
  }
  const mean = total / history.length;
  if (mean <= 0) return factors;
  for (let w = 0; w < 7; w++) {
    if (counts[w]) factors[w] = Math.min(5, Math.max(0.1, sums[w] / counts[w] / mean));
  }
  return factors;
}

/** Least-squares line through (x, y). Fewer than three points: a flat line at the mean. */
export function linearFit(xs: number[], ys: number[]): { intercept: number; slope: number } {
  const n = xs.length;
  if (!n) return { intercept: 0, slope: 0 };
  const my = ys.reduce((a, b) => a + b, 0) / n;
  if (n < 3) return { intercept: my, slope: 0 };
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  return { intercept: my - slope * mx, slope };
}

/**
 * Predicts daily values: a least-squares trend over the deseasonalized history (the last
 * `FORECAST_HISTORY_DAYS` days) multiplied by the weekday factor of each predicted day. Never
 * negative.
 */
export function forecastDays(history: DailyValue[], days: string[]): number[] {
  const hist = history.slice(-FORECAST_HISTORY_DAYS);
  if (!hist.length) return days.map(() => 0);
  const factors = weekdayFactors(hist);
  const origin = dayNumber(hist[0].day);
  const xs = hist.map((h) => dayNumber(h.day) - origin);
  const ys = hist.map((h) => h.value / factors[weekdayOf(h.day)]);
  const { intercept, slope } = linearFit(xs, ys);
  return days.map((d) => Math.max(0, (intercept + slope * (dayNumber(d) - origin)) * factors[weekdayOf(d)]));
}

export interface MonthProjection {
  /** Billable quantity accrued so far (peak and average products prorated to the elapsed time). */
  accrued: number;
  /** Projected billable quantity at month end. */
  forecast: number;
  /** Predicted daily values for the rest of the month (today included). */
  days: DailyValue[];
}

/**
 * Projects a product's billable quantity to the end of the month.
 *
 * - `history`: daily values of complete days before today, per the aggregation: the day's total
 *   for `sum`, the busiest hour for `peak`, the mean hour for `average`.
 * - `actualHourly`: this month's hourly totals so far (zeros included).
 * - `remaining`: hours left in each remaining day of the month, today first.
 */
export function projectMonth(opts: {
  aggregation: UsageAggregation;
  history: DailyValue[];
  actualHourly: number[];
  remaining: Array<{ day: string; hours: number }>;
  monthHours: number;
}): MonthProjection {
  const { aggregation, history, actualHourly, remaining, monthHours } = opts;
  const predicted = forecastDays(
    history,
    remaining.map((r) => r.day),
  );
  const elapsed = Math.max(1, actualHourly.length);
  const current = billableQuantity(aggregation, actualHourly, elapsed);
  const accrued = aggregation === 'sum' ? current : (current * Math.min(elapsed, monthHours)) / monthHours;
  const projected = actualHourly.slice();
  remaining.forEach((r, i) => {
    const perHour = aggregation === 'sum' ? predicted[i] / 24 : predicted[i];
    for (let h = 0; h < r.hours; h++) projected.push(perHour);
  });
  const forecast = Math.max(accrued, billableQuantity(aggregation, projected, monthHours));
  return { accrued, forecast, days: remaining.map((r, i) => ({ day: r.day, value: predicted[i] })) };
}

/**
 * First day of the month on which a cumulative cost curve reaches `limit`: `curve` holds the daily
 * cost (actual, then predicted) from the 1st, scaled so its total equals `monthTotal`. Null when the
 * month ends below the limit.
 */
export function crossingDay(curve: number[], monthTotal: number, limit: number): number | null {
  const sum = curve.reduce((a, b) => a + b, 0);
  if (!(limit > 0) || monthTotal < limit) return null;
  const scale = sum > 0 ? monthTotal / sum : 0;
  let acc = 0;
  for (let i = 0; i < curve.length; i++) {
    acc += curve[i] * scale;
    if (acc >= limit - 1e-9) return i + 1;
  }
  return curve.length || null;
}

/**
 * Whether the latest hour is a spike: at least `factor` times the median of the previous hours
 * (at least 24 of them, with usage in at least half). `minIncrease` filters out tiny volumes.
 */
export function detectSpike(
  previous: number[],
  latest: number,
  factor: number,
  minIncrease = 0,
): { spike: boolean; baseline: number } {
  const hist = previous.slice(-168);
  if (hist.length < 24 || hist.filter((v) => v > 0).length < hist.length / 2) return { spike: false, baseline: 0 };
  const sorted = hist.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const baseline = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const spike = baseline > 0 && latest >= baseline * Math.max(1.01, factor) && latest - baseline >= minIncrease;
  return { spike, baseline };
}

// ---------------------------------------------------------------- formatting

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Compact number: 950, 12.3k, 4.56M, 1.2B. */
export function formatCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs < 1000) return `${sign}${abs >= 100 || Number.isInteger(abs) ? Math.round(abs) : abs.toFixed(abs < 10 ? 2 : 1)}`;
  if (abs < 1e6) return `${sign}${(abs / 1e3).toFixed(abs < 1e4 ? 2 : 1)}k`;
  if (abs < 1e9) return `${sign}${(abs / 1e6).toFixed(abs < 1e7 ? 2 : 1)}M`;
  return `${sign}${(abs / 1e9).toFixed(2)}B`;
}

/** A quantity in a product's raw unit: bytes as GB and friends, everything else compact. */
export function formatUsage(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (unit === 'bytes') {
    let v = Math.abs(value);
    let i = 0;
    while (v >= 1000 && i < BYTE_UNITS.length - 1) {
      v /= 1000;
      i++;
    }
    return `${value < 0 ? '-' : ''}${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${BYTE_UNITS[i]}`;
  }
  return `${formatCompact(value)} ${unit}`;
}

// ---------------------------------------------------------------- API payloads

export interface UsageProductLine {
  product: string;
  label: string;
  unit: string;
  blockLabel: string;
  group: UsageGroup;
  aggregation: UsageAggregation;
  /** Billable quantity accrued this month (raw units). */
  accrued: number;
  /** Projected billable quantity at month end (raw units). */
  forecast: number;
  /** Accrued month-to-date cost. */
  cost: number;
  forecastCost: number;
  /** Bill of the previous month. */
  previousCost: number;
  unitPrice: number;
  committed: number;
  /** Daily usage over the last 30 days (raw units per the aggregation), oldest first. */
  sparkline: number[];
  /** Last 7 days against the 7 before, in percent (null without a baseline). */
  change: number | null;
}

export interface UsageDailyCost {
  day: string;
  actual: number | null;
  forecast: number | null;
}

export interface UsageMover {
  product: string;
  dimension: UsageDimension;
  value: string;
  /** Cost of the last 7 days and of the 7 before. */
  current: number;
  previous: number;
  delta: number;
}

export interface UsageBudgetStatus {
  id: string;
  name: string;
  product: string;
  measure: 'cost' | 'quantity';
  dimension: string;
  dimensionValue: string;
  softLimit: number | null;
  hardLimit: number | null;
  value: number;
  forecast: number;
  status: 'ok' | 'forecast' | 'soft' | 'hard';
  /** Day of the month the forecast crosses the next limit not reached yet (the hard limit once past the soft one). */
  projectedDay: number | null;
  enabled: boolean;
}

export interface UsageEventRow {
  id: string;
  kind: string;
  severity: string;
  title: string;
  product: string | null;
  metric: string | null;
  budgetId: string | null;
  capId: string | null;
  details: Record<string, unknown>;
  alertId: number | null;
  createdAt: string;
}

export interface UsageSummary {
  month: string;
  currency: string;
  generatedAt: string;
  daysElapsed: number;
  daysInMonth: number;
  cost: number;
  forecastCost: number;
  previousCost: number;
  products: UsageProductLine[];
  daily: UsageDailyCost[];
  byTeam: Array<{ team: string; cost: number; forecastCost: number }>;
  movers: UsageMover[];
  budgets: UsageBudgetStatus[];
  events: UsageEventRow[];
}

export interface UsageAttributionRow {
  /** Values of the requested dimensions, in order. */
  keys: string[];
  quantity: number;
  cost: number;
  share: number;
}

// ---------------------------------------------------------------- Metrics without Limits

export type MetricTagMode = 'allow' | 'block';
export type SeriesCapScope = 'metric' | 'key';
export type SeriesCapPolicy = 'drop' | 'aggregate';

/** Tag added to series folded by an `aggregate` series cap. */
export const OVERFLOW_TAG = 'overflow';

export interface MetricTagConfigRow {
  metric: string;
  mode: MetricTagMode;
  tags: string[];
  percentiles: boolean;
  enabled: boolean;
  seriesBefore: number | null;
  seriesAfter: number | null;
  updatedAt: string;
}

export interface SeriesCapRow {
  id: string;
  scope: SeriesCapScope;
  target: string;
  maxSeries: number;
  policy: SeriesCapPolicy;
  enabled: boolean;
  /** Samples refused or folded over the last 24 hours. */
  hits24h?: number;
}

/** Whether a tag key stays indexed under a Metrics without Limits configuration. */
export function tagIndexed(cfg: { mode: MetricTagMode; tags: string[] }, key: string): boolean {
  const listed = cfg.tags.includes(key);
  return cfg.mode === 'allow' ? listed : !listed;
}

export interface MetricCardinalityRow {
  metric: string;
  series: number;
  /** Series first seen in the last 24 hours. */
  newSeries: number;
  type: string | null;
  /** Share of custom metric series. */
  share: number;
  configured: boolean;
  /** Days since a query used it (null: never in the retained window). */
  lastQueriedDays: number | null;
  custom: boolean;
}

export interface TagRecommendation {
  metric: string;
  series: number;
  /** Tags to keep: used by queries, dashboards and monitors, plus the attribution tags. */
  keep: string[];
  drop: string[];
  /** Estimated series after re-aggregating onto `keep`. */
  seriesAfter: number;
  saved: number;
  /** Estimated monthly saving at the custom metric price. */
  savedCost: number;
  usedBy: { queries: number; dashboards: number; monitors: number };
}

export interface MetricUsageRef {
  kind: 'dashboard' | 'monitor';
  id: string;
  name: string;
  /** Tags the definition filters or groups by. */
  tags: string[];
  /** Tags it uses that the configuration would stop indexing. */
  broken: string[];
}

/** Metric name prefixes of integrations and Vigil itself: their series are not custom metrics. */
export const STANDARD_METRIC_PREFIXES = [
  'system.',
  'process.',
  'docker.',
  'container.',
  'containerd.',
  'kubernetes.',
  'kubernetes_state.',
  'kube_',
  'ntp.',
  'datadog.',
  'trace.',
  'vigil.',
  'cost.',
  'synthetics.',
  'aws.',
  'gcp.',
  'azure.',
];

export function isCustomMetric(name: string): boolean {
  return !STANDARD_METRIC_PREFIXES.some((p) => name.startsWith(p));
}

export interface MetricDetail {
  metric: string;
  type: string | null;
  custom: boolean;
  series: number;
  newSeries: number;
  hosts: number;
  /** Distinct values per tag key, largest first. */
  tagKeys: Array<{ key: string; values: number; indexed: boolean; queried: number; topValues: Array<{ value: string; series: number }> }>;
  /** Daily active and new series (snapshots, then today live), oldest first. */
  growth: Array<{ day: string; series: number; newSeries: number }>;
  /** Ingest keys sending it over the last 7 days (sampled points). */
  keys: Array<{ key: string; name: string; points: number }>;
  services: Array<{ service: string; series: number }>;
  config: MetricTagConfigRow | null;
  queries30d: number;
  lastQueriedAt: string | null;
  aggregations: Record<string, number>;
  refs: MetricUsageRef[];
  /** Estimated monthly cost of its series at the custom metric price. */
  monthlyCost: number;
}

export interface UnusedMetricRow {
  metric: string;
  series: number;
  custom: boolean;
  configured: boolean;
  lastQueriedAt: string | null;
  dashboards: number;
  monitors: number;
  monthlyCost: number;
}

export interface TagConfigPreview {
  metric: string;
  mode: MetricTagMode;
  tags: string[];
  percentiles: boolean;
  seriesBefore: number;
  seriesAfter: number;
  saved: number;
  savedCost: number;
  /** Tag keys no longer indexed. */
  dropped: string[];
  /** Dashboards and monitors that filter or group by a dropped tag. */
  affected: MetricUsageRef[];
  /** Tags recorded queries used over 30 days that would no longer be indexed, with their counts. */
  brokenQueryTags: Array<{ tag: string; queries: number }>;
}

export interface UsagePriceRow extends UsagePrice {
  label: string;
  unit: string;
  blockLabel: string;
  blockSize: number;
  group: UsageGroup;
  aggregation: UsageAggregation;
  defaultPrice: number;
  /** Whether the price differs from the catalog default. */
  custom: boolean;
  external: boolean;
}

export interface UsageBudgetRow extends UsageBudgetStatus {
  forecastWarning: boolean;
  anomalyDetection: boolean;
  anomalyFactor: number;
  channelIds: string[];
  pageServiceId: string | null;
  lastEvaluatedAt: string | null;
}

export interface UsageCostLine {
  product: string;
  label: string;
  unit: string;
  /** Billable quantity in raw units and in billing blocks. */
  quantity: number;
  blocks: number;
  unitPrice: number;
  onDemandPrice: number | null;
  committed: number;
  committedCost: number;
  onDemandCost: number;
  cost: number;
  forecastQuantity: number;
  forecastCost: number;
}

export interface MeteringSettings {
  /** Tag keys whose values attribute usage (besides team, service and env). */
  attributionTags: string[];
  currency: string;
  /** A metric's active series at least this many times its usual count is a cardinality spike... */
  cardinalitySpikeFactor: number;
  /** ...when it also grew by at least this many series. */
  cardinalitySpikeMinSeries: number;
  cardinalityChannelIds: string[];
  /** Service paged (through an alert) on cardinality spikes; null only notifies. */
  cardinalityPageServiceId: string | null;
  /** Hourly rows are kept this many days; monthly rollups for 13 months. */
  hourlyRetentionDays: number;
}

export const DEFAULT_METERING_SETTINGS: MeteringSettings = {
  attributionTags: DEFAULT_ATTRIBUTION_TAGS,
  currency: 'USD',
  cardinalitySpikeFactor: 3,
  cardinalitySpikeMinSeries: 1000,
  cardinalityChannelIds: [],
  cardinalityPageServiceId: null,
  hourlyRetentionDays: 100,
};
