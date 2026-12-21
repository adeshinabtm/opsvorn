// Cloud cost management types shared by the server (api/cost.ts, telemetry/cost) and the web UI
// (@shared/cost).
//
// Conventions: money is in the billing currency (USD unless the bills say otherwise), days are UTC
// 'YYYY-MM-DD' strings and billing periods 'YYYY-MM'. "Effective" cost is amortized: commitment
// purchases (Savings Plans, reservations, committed use discounts) are spread over the usage they
// cover, so a one-off upfront fee does not show up as a spike.
import type { TelemetryQuery } from './query';

export const COST_FORMATS = ['focus', 'aws_cur', 'azure', 'gcp'] as const;
export type CostFormat = (typeof COST_FORMATS)[number];
export const COST_FORMAT_LABELS: Record<CostFormat, string> = {
  focus: 'FOCUS 1.x',
  aws_cur: 'AWS Cost and Usage Report',
  azure: 'Azure cost details',
  gcp: 'Google Cloud billing export',
};

export const COST_SOURCE_KINDS = ['url', 's3', 'gcs', 'azure_blob'] as const;
export type CostSourceKind = (typeof COST_SOURCE_KINDS)[number];
export const COST_SOURCE_KIND_LABELS: Record<CostSourceKind, string> = {
  url: 'HTTPS URL',
  s3: 'Amazon S3',
  gcs: 'Google Cloud Storage',
  azure_blob: 'Azure Blob Storage',
};
/** Credential fields each source kind accepts (stored sealed, never returned). */
export const COST_SOURCE_SECRET_KEYS: Record<CostSourceKind, string[]> = {
  url: ['authorization'],
  s3: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
  gcs: ['accessKeyId', 'secretAccessKey'],
  azure_blob: ['sasToken', 'accountKey'],
};

export const COST_METRICS = ['effective', 'billed', 'list'] as const;
export type CostMetric = (typeof COST_METRICS)[number];
export const COST_METRIC_LABELS: Record<CostMetric, string> = {
  effective: 'Amortized',
  billed: 'Billed',
  list: 'List price',
};
export const COST_METRIC_HINTS: Record<CostMetric, string> = {
  effective: 'Commitments (Savings Plans, reservations, CUDs) spread over the usage they cover',
  billed: 'What the invoice says, with upfront fees on the day they were charged',
  list: 'Public on-demand price of the same usage, before any discount',
};

export const COST_BASE_DIMENSIONS = [
  'provider',
  'billing_account',
  'account',
  'service',
  'category',
  'region',
  'resource',
  'usage_type',
  'charge_category',
  'pricing_category',
  'team',
  'vigil_service',
] as const;
export type CostBaseDimension = (typeof COST_BASE_DIMENSIONS)[number];
/** A base dimension or `tag:<key>` for a resource tag (label). */
export type CostDimension = CostBaseDimension | `tag:${string}`;

export const COST_DIMENSION_LABELS: Record<CostBaseDimension, string> = {
  provider: 'Provider',
  billing_account: 'Billing account',
  account: 'Account',
  service: 'Cloud service',
  category: 'Service category',
  region: 'Region',
  resource: 'Resource',
  usage_type: 'Usage type',
  charge_category: 'Charge type',
  pricing_category: 'Pricing',
  team: 'Team',
  vigil_service: 'Opsvorn service',
};

const TAG_DIMENSION_RE = /^tag:[^\s,]{1,128}$/;

export function isCostDimension(value: string): value is CostDimension {
  return (COST_BASE_DIMENSIONS as readonly string[]).includes(value) || TAG_DIMENSION_RE.test(value);
}

export function costDimensionLabel(dim: string): string {
  if (dim.startsWith('tag:')) return `Tag ${dim.slice(4)}`;
  return COST_DIMENSION_LABELS[dim as CostBaseDimension] ?? dim;
}

/** Dimension → accepted values. An empty string matches rows where the dimension is empty. */
export type CostFilter = Record<string, string[]>;

export const COST_PROVIDER_LABELS: Record<string, string> = {
  aws: 'AWS',
  azure: 'Azure',
  gcp: 'Google Cloud',
  oci: 'Oracle Cloud',
  alibaba: 'Alibaba Cloud',
  ibm: 'IBM Cloud',
  datadog: 'Datadog',
  snowflake: 'Snowflake',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
};
export const providerLabel = (provider: string) => COST_PROVIDER_LABELS[provider] ?? (provider || 'Unknown');

export const COST_CHARGE_CATEGORIES = ['Usage', 'Purchase', 'Tax', 'Credit', 'Adjustment'] as const;
export type CostChargeCategory = (typeof COST_CHARGE_CATEGORIES)[number];
export const COST_PRICING_CATEGORIES = ['Standard', 'Committed', 'Dynamic', 'Other'] as const;

// ---------------------------------------------------------------- imports and sources

export type CostImportStatus = 'staged' | 'ok' | 'error' | 'superseded';

/** One invoice scope: committing an import replaces older rows of the same scopes. */
export interface CostImportScope {
  provider: string;
  billingAccountId: string;
  billingPeriod: string;
  /** Days of the scope present in the import: committing replaces other imports' rows in this range. */
  firstDay?: string;
  lastDay?: string;
  cost?: number;
  items?: number;
}

export interface CostImport {
  id: string;
  sourceId: string | null;
  sourceName: string | null;
  name: string;
  format: CostFormat | null;
  status: CostImportStatus;
  files: number;
  bytes: number;
  rowsRead: number;
  rowsSkipped: number;
  itemsStored: number;
  scopes: CostImportScope[];
  total: number;
  currency: string | null;
  firstDay: string | null;
  lastDay: string | null;
  warnings: string[];
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface CostSourceConfig {
  /** url: the HTTPS (or HTTP) address of one CSV / CSV.GZ export. */
  url?: string;
  /** s3 / gcs: bucket and key prefix (a folder of exports). */
  bucket?: string;
  prefix?: string;
  /** s3: region (default us-east-1). */
  region?: string;
  /** s3 / gcs / azure_blob: custom endpoint, e.g. a MinIO or Azurite URL. */
  endpoint?: string;
  /** s3: use path-style URLs (endpoint/bucket/key) instead of virtual hosts. */
  pathStyle?: boolean;
  /** azure_blob: storage account name and container. */
  account?: string;
  container?: string;
  /** Reuse the credentials of a connected cloud account instead of storing new ones. */
  cloudAccountId?: string;
  /** Only import files modified within this many days (default 62). */
  lookbackDays?: number;
}

export interface CostSource {
  id: string;
  name: string;
  kind: CostSourceKind;
  format: CostFormat | 'auto';
  config: CostSourceConfig;
  /** Names of the stored credential fields (values are never returned). */
  secretKeys: string[];
  scheduleMinutes: number;
  enabled: boolean;
  lastStatus: 'pending' | 'running' | 'ok' | 'error';
  lastError: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  /** Export files already imported. */
  objects: number;
  createdAt: string;
  updatedAt: string;
}

/** What a source run would import (the "Test" button). */
export interface CostSourcePlan {
  /** Objects listed under the prefix. */
  listed: number;
  warnings: string[];
  /** One import per folder; `changed` folders are imported by the next run. */
  folders: { folder: string; files: number; bytes: number; modified: string | null; changed: boolean }[];
}

export interface CostSourceRunResult {
  imports: CostImport[];
  /** Folders (or the URL) skipped because nothing changed. */
  skipped: number;
  errors: string[];
  warnings: string[];
}

// ---------------------------------------------------------------- allocation

/** Conditions of a rule; all present conditions must hold. */
export interface CostRuleMatch {
  providers?: string[];
  /** Billing or sub account ids (or names). */
  accounts?: string[];
  services?: string[];
  categories?: string[];
  regions?: string[];
  chargeCategories?: string[];
  /** Each tag must be present; with values, it must have one of them. */
  tags?: { key: string; values?: string[] }[];
  /** Glob on the resource id ("*" and "?"), case-insensitive. */
  resource?: string;
  /** Glob on the usage type. */
  usageType?: string;
}

export const COST_SPLIT_MODES = ['even', 'fixed', 'proportional_cost', 'proportional_metric'] as const;
export type CostSplitMode = (typeof COST_SPLIT_MODES)[number];
export const COST_SPLIT_MODE_LABELS: Record<CostSplitMode, string> = {
  even: 'Evenly',
  fixed: 'Fixed percentages',
  proportional_cost: 'Proportional to direct cost',
  proportional_metric: 'Proportional to a telemetry query',
};

export type CostRuleAction =
  | { type: 'assign'; team?: string; serviceId?: string }
  | { type: 'from_tag'; teamTag?: string; serviceTag?: string }
  | {
      type: 'split';
      dimension: 'team' | 'service';
      mode: CostSplitMode;
      /** Team names, or Vigil service ids for the service dimension. */
      targets: string[];
      /** fixed: one weight per target (any scale; normalized). */
      weights?: number[];
      /** proportional_metric: grouped by one tag whose values name the targets. */
      query?: TelemetryQuery;
    };

export interface CostRuleStats {
  rows?: number;
  cost?: number;
  at?: string;
  /** Why a split fell back to even shares (e.g. the telemetry query failed). */
  warning?: string;
}

export interface CostRule {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  match: CostRuleMatch;
  action: CostRuleAction;
  stats: CostRuleStats;
  createdAt: string;
  updatedAt: string;
}

export interface CostUnallocatedRow {
  provider: string;
  account: string;
  accountName: string | null;
  service: string;
  cost: number;
  resources: number;
  /** Tag keys seen on these rows, most common first: candidates for a from_tag rule. */
  tagKeys: string[];
}

export interface CostUnallocatedReport {
  from: string;
  to: string;
  total: number;
  unallocatedTeam: number;
  unallocatedService: number;
  /** Rows with neither a team nor a service. */
  rows: CostUnallocatedRow[];
}

// ---------------------------------------------------------------- budgets

export const COST_BUDGET_PERIODS = ['monthly', 'quarterly', 'yearly'] as const;
export type CostBudgetPeriod = (typeof COST_BUDGET_PERIODS)[number];
export const COST_BUDGET_PERIOD_LABELS: Record<CostBudgetPeriod, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  yearly: 'Yearly',
};

export interface CostBudgetNotice {
  kind: 'actual' | 'forecast';
  threshold: number;
  pct: number;
  at: string;
}

export interface CostBudgetState {
  /** Key of the period the notices belong to (e.g. "2026-12"). */
  period?: string;
  sent?: CostBudgetNotice[];
  alertId?: number | null;
}

export interface CostBudget {
  id: string;
  name: string;
  filter: CostFilter;
  period: CostBudgetPeriod;
  amount: number;
  metric: CostMetric;
  thresholds: number[];
  forecastAlerts: boolean;
  channelIds: string[];
  pageServiceId: string | null;
  enabled: boolean;
  state: CostBudgetState;
  createdAt: string;
  updatedAt: string;
}

export type CostForecastMethod = 'seasonal' | 'linear' | 'flat' | 'none';

export interface CostBudgetDay {
  day: string;
  actual: number | null;
  forecast: number | null;
  /** Cumulative spend in the period (actual through the last day with data, then forecast). */
  cumulative: number | null;
  cumulativeForecast: number | null;
  cumulativeLow: number | null;
  cumulativeHigh: number | null;
}

export interface CostBudgetStatus {
  budgetId: string;
  periodKey: string;
  periodLabel: string;
  start: string;
  end: string;
  /** Last day with cost data in the period, or null. */
  dataThrough: string | null;
  actual: number;
  forecast: number;
  forecastLow: number;
  forecastHigh: number;
  pctActual: number;
  pctForecast: number;
  state: 'ok' | 'at_risk' | 'over';
  method: CostForecastMethod;
  daily: CostBudgetDay[];
  /** Spend in the previous period. */
  previous: number | null;
}

export interface CostBudgetWithStatus extends CostBudget {
  status: CostBudgetStatus;
}

// ---------------------------------------------------------------- anomalies

export const COST_ANOMALY_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'] as const;
export type CostAnomalyStatus = (typeof COST_ANOMALY_STATUSES)[number];

export interface CostAnomalyContributor {
  resourceId: string;
  usageType: string;
  region: string;
  actual: number;
  expected: number;
  delta: number;
}

export interface CostAnomaly {
  id: string;
  scopeKey: string;
  day: string;
  provider: string;
  billingAccountId: string;
  accountName: string | null;
  service: string;
  actual: number;
  expected: number;
  spread: number;
  score: number;
  /** actual − expected */
  delta: number;
  /** delta / expected in percent (null when the baseline is zero). */
  pct: number | null;
  status: CostAnomalyStatus;
  contributors: CostAnomalyContributor[];
  team: string | null;
  vigilServiceId: string | null;
  vigilServiceName: string | null;
  alertId: number | null;
  notifiedAt: string | null;
  resolvedAt: string | null;
  acknowledgedBy: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CostAnomalyDetail extends CostAnomaly {
  /** Daily cost of the scope around the anomaly with the expected band. */
  series: { day: string; cost: number; expected: number | null; upper: number | null }[];
}

// ---------------------------------------------------------------- unit economics

export interface CostUnitMetric {
  id: string;
  name: string;
  query: TelemetryQuery;
  unit: string;
  filter: CostFilter;
  metric: CostMetric;
  target: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CostUnitPoint {
  day: string;
  cost: number;
  units: number | null;
  perUnit: number | null;
}

export interface CostUnitTotals {
  cost: number;
  units: number;
  perUnit: number | null;
}

export interface CostUnitSeries {
  metricId: string;
  from: string;
  to: string;
  points: CostUnitPoint[];
  totals: CostUnitTotals;
  previous: CostUnitTotals;
  /** Relative change of the cost per unit versus the previous period. */
  change: number | null;
  warnings: string[];
}

// ---------------------------------------------------------------- explorer

export const COST_GRANULARITIES = ['day', 'month'] as const;
export type CostGranularity = (typeof COST_GRANULARITIES)[number];

export interface CostQueryRequest {
  from: string;
  to: string;
  groupBy?: string | null;
  filter?: CostFilter;
  metric?: CostMetric;
  granularity?: CostGranularity;
  /** Top groups kept; the rest are folded into "Other" (default 10). */
  limit?: number;
}

export interface CostQuerySeries {
  /** Group value ("" for empty, "__other__" for the folded tail). */
  key: string;
  label: string;
  total: number;
  /** Total over the previous range of the same length. */
  previous: number;
  /** One value per bucket, aligned with `buckets`. */
  values: number[];
}

export interface CostQueryResponse {
  from: string;
  to: string;
  granularity: CostGranularity;
  metric: CostMetric;
  groupBy: string | null;
  currency: string;
  /** Bucket start days (YYYY-MM-DD, or YYYY-MM-01 for months). */
  buckets: string[];
  series: CostQuerySeries[];
  total: number;
  previousTotal: number;
  /** Groups beyond the limit, folded into "Other". */
  otherGroups: number;
}

export const COST_OTHER_KEY = '__other__';

export interface CostDimensionValue {
  value: string;
  label: string;
  cost: number;
}

// ---------------------------------------------------------------- Vigil observability cost

/** Unit prices for observability data; one book for Vigil itself and one for the Datadog estimate. */
export interface CostPriceBook {
  /** Per GB of logs ingested. */
  logsIngestedGb: number;
  /** Per million log events indexed (searchable). */
  logsIndexedMillion: number;
  /** Per GB of spans ingested. */
  spansIngestedGb: number;
  /** Per million spans indexed. */
  spansIndexedMillion: number;
  /** Per APM host per month. */
  apmHostMonth: number;
  /** Per custom metric series per month. */
  customMetricMonth: number;
  /** Per infrastructure host per month. */
  infraHostMonth: number;
  /** Per 1,000 RUM sessions. */
  rumThousandSessions: number;
  /** Per 1,000 session replays. */
  replayThousand: number;
  /** Per 10,000 API / uptime check runs. */
  syntheticsApiTenThousand: number;
  /** Per 1,000 browser check runs. */
  syntheticsBrowserThousand: number;
}

export const COST_PRICE_LABELS: Record<keyof CostPriceBook, { label: string; unit: string }> = {
  logsIngestedGb: { label: 'Logs ingested', unit: 'per GB' },
  logsIndexedMillion: { label: 'Logs indexed', unit: 'per million events' },
  spansIngestedGb: { label: 'Spans ingested', unit: 'per GB' },
  spansIndexedMillion: { label: 'Spans indexed', unit: 'per million spans' },
  apmHostMonth: { label: 'APM hosts', unit: 'per host / month' },
  customMetricMonth: { label: 'Custom metrics', unit: 'per series / month' },
  infraHostMonth: { label: 'Infrastructure hosts', unit: 'per host / month' },
  rumThousandSessions: { label: 'RUM sessions', unit: 'per 1,000 sessions' },
  replayThousand: { label: 'Session replays', unit: 'per 1,000 replays' },
  syntheticsApiTenThousand: { label: 'API & uptime checks', unit: 'per 10,000 runs' },
  syntheticsBrowserThousand: { label: 'Browser checks', unit: 'per 1,000 runs' },
};

/**
 * Datadog's published list prices (annual billing, US site) as of 2025. They are estimates: real
 * contracts differ (commitments, included allotments per host, retention tiers). Editable in settings.
 */
export const DATADOG_LIST_PRICES: CostPriceBook = {
  logsIngestedGb: 0.1,
  logsIndexedMillion: 1.7,
  spansIngestedGb: 0.1,
  spansIndexedMillion: 1.7,
  apmHostMonth: 31,
  customMetricMonth: 0.05,
  infraHostMonth: 15,
  rumThousandSessions: 1.5,
  replayThousand: 2.5,
  syntheticsApiTenThousand: 5,
  syntheticsBrowserThousand: 12,
};

/**
 * Rough self-hosted unit costs (compute + storage on a typical cloud VM and disk). Replace them, or
 * point "Vigil infrastructure" at the bill rows of the machines that run Vigil for the real figure.
 */
export const VIGIL_DEFAULT_PRICES: CostPriceBook = {
  logsIngestedGb: 0.02,
  logsIndexedMillion: 0,
  spansIngestedGb: 0.02,
  spansIndexedMillion: 0,
  apmHostMonth: 0,
  customMetricMonth: 0.001,
  infraHostMonth: 0,
  rumThousandSessions: 0.01,
  replayThousand: 0.05,
  syntheticsApiTenThousand: 0.02,
  syntheticsBrowserThousand: 0.1,
};

export interface CostAnomalySettings {
  /** Minimum robust z-score (deviation / spread). */
  minScore: number;
  /** Minimum increase over the baseline, in currency per day. */
  minIncrease: number;
  /** Minimum increase relative to the baseline, in percent. */
  minPercent: number;
  /** Page (create an alert) for anomalies at least this large per day; 0 disables paging. */
  pageAbove: number;
  /** Service paged when the anomalous cost is not allocated to a Vigil service. */
  pageServiceId: string | null;
  /** Channels notified of every new anomaly. */
  channelIds: string[];
}

export interface CostSettings {
  vigilPrices: CostPriceBook;
  datadogPrices: CostPriceBook;
  /** Bill rows that are the infrastructure running Vigil (e.g. tag app:vigil). Empty: not configured. */
  vigilInfraFilter: CostFilter;
  anomaly: CostAnomalySettings;
}

export const DEFAULT_COST_SETTINGS: CostSettings = {
  vigilPrices: VIGIL_DEFAULT_PRICES,
  datadogPrices: DATADOG_LIST_PRICES,
  vigilInfraFilter: {},
  anomaly: { minScore: 4, minIncrease: 25, minPercent: 20, pageAbove: 250, pageServiceId: null, channelIds: [] },
};

export const VIGIL_USAGE_KINDS = [
  'logs_ingested',
  'logs_indexed',
  'spans_ingested',
  'spans_indexed',
  'apm_hosts',
  'custom_metrics',
  'infra_hosts',
  'rum_sessions',
  'replays',
  'synthetics_api',
  'synthetics_browser',
] as const;
export type VigilUsageKind = (typeof VIGIL_USAGE_KINDS)[number];

export interface VigilUsageLine {
  kind: VigilUsageKind;
  label: string;
  /** Volume in the window, in `unit`s (GB, events, series, hosts, sessions, runs). */
  volume: number;
  unit: string;
  /** Monthly run rate of the volume (the window scaled to 30 days; hosts and series as-is). */
  monthlyVolume: number;
  price: keyof CostPriceBook;
  /**
   * Monthly cost on Vigil: the price-book estimate or, when Vigil's infrastructure is configured,
   * this line's share of that bill (split in proportion to the estimate).
   */
  vigil: number;
  datadog: number;
  /** Set when the volume could not be read (feature not installed, no data). */
  note?: string;
}

export interface VigilServiceUsage {
  service: string;
  logs: number;
  logBytes: number;
  spans: number;
  spanBytes: number;
  /** Monthly, split like `VigilUsageLine.vigil`. */
  vigil: number;
  datadog: number;
}

export interface VigilSourceUsage {
  source: string;
  label: string;
  signal: string;
  count: number;
  bytes: number;
  rejected: number;
}

export interface VigilCostReport {
  from: string;
  to: string;
  days: number;
  /** Days of telemetry the run rates are extrapolated from (less than `days` for a new install). */
  observedDays: number;
  lines: VigilUsageLine[];
  /** Monthly run rates. `vigilMonthly` is always the price-book estimate. */
  vigilMonthly: number;
  datadogMonthly: number;
  /** Datadog minus Vigil's bill when configured, else minus the estimate. */
  savingsMonthly: number;
  /** Actual monthly run rate of Vigil's own infrastructure from the bills, when configured. */
  infraMonthly: number | null;
  services: VigilServiceUsage[];
  sources: VigilSourceUsage[];
  /** `vigil` is the daily bill of Vigil's infrastructure when configured (its run rate on days without a bill). */
  daily: { day: string; vigil: number; datadog: number; bytes: number }[];
  warnings: string[];
}

// ---------------------------------------------------------------- overview and recommendations

export interface CostRecommendation {
  id: string;
  /** rightsizing: Kubernetes workload and node recommendations from Optimization (/optimization). */
  kind: 'idle_host' | 'untagged' | 'commitment' | 'unallocated' | 'anomaly' | 'rightsizing';
  title: string;
  detail: string;
  /** Estimated monthly saving, when it can be estimated. */
  savings: number | null;
  severity: 'info' | 'warning' | 'high';
  /** Link inside Vigil. */
  href?: string;
  resource?: string;
}

export interface CostRecommendationsReport {
  recommendations: CostRecommendation[];
  coverage: {
    /** Share of compute usage covered by commitments, last 30 days. */
    committedShare: number | null;
    committedCost: number;
    onDemandCost: number;
    /** List cost minus effective cost: what discounts saved, last 30 days. */
    savings: number;
  };
}

export interface CostOverview {
  currency: string;
  /** Last day with data. */
  dataThrough: string | null;
  monthToDate: number;
  /** Same days of the previous month. */
  previousMonthToDate: number;
  previousMonth: number;
  forecastMonth: number;
  forecastLow: number;
  forecastHigh: number;
  last30: number;
  previous30: number;
  allocatedShare: number | null;
  daily: { day: string; cost: number }[];
  /** Cloud services (EC2, BigQuery…), last 30 days. */
  topServices: CostDimensionValue[];
  /** Vigil services the cost is allocated to, last 30 days. */
  topVigilServices: CostDimensionValue[];
  topTeams: CostDimensionValue[];
  topAccounts: CostDimensionValue[];
  providers: CostDimensionValue[];
  anomalies: { open: number; latest: CostAnomaly[] };
  budgets: { total: number; over: number; atRisk: number; worst: { id: string; name: string; pctForecast: number; pctActual: number }[] };
  imports: { count: number; lastAt: string | null };
}

// ---------------------------------------------------------------- dates

const DAY_MS = 86_400_000;
export const COST_DAY_MS = DAY_MS;

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day: string, n: number) => dayOf(dayMs(day) + n * DAY_MS);
export const daysBetween = (from: string, to: string) => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
export const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayMs(value));

/** Inclusive list of days from `from` to `to`. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = dayMs(from), end = dayMs(to); d <= end; d += DAY_MS) out.push(dayOf(d));
  return out;
}

export const monthOf = (day: string) => day.slice(0, 7);
export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
export function monthEnd(day: string): string {
  const d = new Date(dayMs(monthStart(day)));
  d.setUTCMonth(d.getUTCMonth() + 1);
  return addDays(dayOf(d.getTime()), -1);
}
export const addMonths = (day: string, n: number) => {
  const d = new Date(dayMs(monthStart(day)));
  d.setUTCMonth(d.getUTCMonth() + n);
  return dayOf(d.getTime());
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The budget period containing `day`: a key, a label and inclusive start and end days. */
export function budgetPeriodOf(period: CostBudgetPeriod, day: string): { key: string; label: string; start: string; end: string } {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  if (period === 'yearly') return { key: `${year}`, label: `${year}`, start: `${year}-01-01`, end: `${year}-12-31` };
  if (period === 'quarterly') {
    const q = Math.floor((month - 1) / 3) + 1;
    const startMonth = String((q - 1) * 3 + 1).padStart(2, '0');
    const start = `${year}-${startMonth}-01`;
    return { key: `${year}-Q${q}`, label: `Q${q} ${year}`, start, end: monthEnd(addMonths(start, 2)) };
  }
  const start = monthStart(day);
  return { key: start.slice(0, 7), label: `${MONTHS[month - 1]} ${year}`, start, end: monthEnd(start) };
}

export function formatBucket(bucket: string, granularity: CostGranularity): string {
  const month = MONTHS[Number(bucket.slice(5, 7)) - 1] ?? '';
  if (granularity === 'month') return `${month} ${bucket.slice(0, 4)}`;
  return `${month} ${Number(bucket.slice(8, 10))}`;
}

// ---------------------------------------------------------------- formatting

const SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹', CAD: 'CA$', AUD: 'A$' };

/** Compact money: $0.42, $12.30, $1,234, $12.3k, $1.24M. */
export function formatCost(value: number | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const symbol = SYMBOLS[currency] ?? `${currency} `;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  let body: string;
  if (abs === 0) body = '0';
  else if (abs < 0.01) body = abs.toFixed(4);
  else if (abs < 1000) body = abs.toFixed(2);
  else if (abs < 10_000) body = Math.round(abs).toLocaleString('en-US');
  else if (abs < 1_000_000) body = `${(abs / 1000).toFixed(abs < 100_000 ? 1 : 0)}k`;
  else body = `${(abs / 1_000_000).toFixed(2)}M`;
  return `${sign}${symbol}${body}`;
}

/** Full precision money with thousands separators: $12,345.67. */
export function formatCostFull(value: number | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const symbol = SYMBOLS[currency] ?? `${currency} `;
  const digits = Math.abs(value) < 1 && value !== 0 ? 4 : 2;
  const body = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits });
  return `${value < 0 ? '-' : ''}${symbol}${body}`;
}

/** Signed relative change: "+12.5%", "−3.0%", or "—" when there is no baseline. */
export function formatChange(current: number, previous: number): string {
  if (!previous) return current ? 'new' : '—';
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  if (Math.abs(pct) < 0.05) return '0%';
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct).toFixed(Math.abs(pct) >= 100 ? 0 : 1)}%`;
}

/**
 * The readable end of a cloud resource id: the instance id of an ARN, the name at the end of a
 * Google Cloud or Azure resource path. Plain ids come back unchanged.
 */
export function shortResourceId(id: string): string {
  const s = id.trim().replace(/\/+$/, '');
  const cut = Math.max(s.lastIndexOf('/'), s.startsWith('arn:') ? s.lastIndexOf(':') : -1);
  return cut >= 0 && cut < s.length - 1 ? s.slice(cut + 1) : s;
}

/** Normalizes tag keys from the many export spellings (user:team, resourceTags/user:team, tags.team). */
export function normalizeTagKey(key: string): string {
  let k = key.trim();
  const slash = k.lastIndexOf('/');
  if (slash >= 0) k = k.slice(slash + 1);
  k = k.replace(/^(?:user[:_]|(?:tags?|labels?)[:.])/i, '');
  return k.slice(0, 128);
}
