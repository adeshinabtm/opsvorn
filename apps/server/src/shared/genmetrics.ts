// Generated metrics: metrics computed from 100% of ingested logs, spans and RUM events (before log
// exclusion filters and trace sampling). Shared by the server and the web app; see
// docs/generated-metrics.md.

export const GENMETRIC_SOURCES = ['logs', 'spans', 'rum'] as const;
export type GenMetricSource = (typeof GENMETRIC_SOURCES)[number];

export const GENMETRIC_SOURCE_LABELS: Record<GenMetricSource, string> = { logs: 'Logs', spans: 'Spans', rum: 'RUM' };

/** count: events (spans weighted by their sampling weight); errors: error spans; distribution: a numeric field. */
export const GENMETRIC_MEASURES = ['count', 'errors', 'distribution'] as const;
export type GenMetricMeasureType = (typeof GENMETRIC_MEASURES)[number];

export const GENMETRIC_RUM_EVENTS = ['session', 'view', 'action', 'error', 'resource', 'long_task'] as const;
export type GenMetricRumEvent = (typeof GENMETRIC_RUM_EVENTS)[number];

export const GENMETRIC_RUM_EVENT_LABELS: Record<GenMetricRumEvent, string> = {
  session: 'Sessions',
  view: 'Views',
  action: 'Actions',
  error: 'Errors',
  resource: 'Resources',
  long_task: 'Long tasks',
};

/** View vitals and timings a RUM distribution can measure (milliseconds, except CLS). */
export const GENMETRIC_RUM_VITALS = ['lcp', 'inp', 'cls', 'fcp', 'ttfb', 'loading_time'] as const;
export type GenMetricRumVital = (typeof GENMETRIC_RUM_VITALS)[number];

export const GENMETRIC_RUM_VITAL_LABELS: Record<GenMetricRumVital, string> = {
  lcp: 'Largest contentful paint',
  inp: 'Interaction to next paint',
  cls: 'Cumulative layout shift',
  fcp: 'First contentful paint',
  ttfb: 'Time to first byte',
  loading_time: 'Loading time',
};

export interface GenMetricMeasure {
  type: GenMetricMeasureType;
  /**
   * Distribution field: a numeric attribute (`@duration`) for logs; `duration` or an attribute
   * for spans; a vital (`lcp`…) for RUM views, `duration` for resources, actions and long tasks.
   */
  field?: string | null;
  /** Distributions: keep a sketch so p50…p99 can be queried (default true). */
  percentiles?: boolean;
  /** Spans: count entry spans (service entry points) only. */
  entryOnly?: boolean;
  /** RUM: which events to measure. */
  rumEvent?: GenMetricRumEvent | null;
  /** RUM: include synthetic (bot / browser test) sessions (default false). */
  includeSynthetic?: boolean;
}

export const GENMETRIC_LIMITS = {
  maxGroupBy: 10,
  /** Default and maximum distinct groups per definition per hour; new groups beyond it fold into `other`. */
  defaultCardinality: 2000,
  maxCardinality: 20_000,
  maxQueryLength: 2000,
  maxDescription: 500,
  /** Preview window: default 15 minutes, at most 24 hours. */
  previewDefaultMs: 15 * 60_000,
  previewMaxMs: 24 * 3_600_000,
  /** Backfill: default 24 hours, at most 15 days (and never beyond the source's retention). */
  backfillDefaultMs: 24 * 3_600_000,
  backfillMaxMs: 15 * 86_400_000,
} as const;

/** Tag value for events missing a group-by field. */
export const GENMETRIC_MISSING = 'n/a';
/** Tag value of the series that collects groups beyond the cardinality limit. */
export const GENMETRIC_OTHER = 'other';

export type GenMetricStatus = 'active' | 'disabled' | 'over_limit' | 'backfilling';

export type GenMetricBackfillState = 'none' | 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export interface GenMetricBackfill {
  state: GenMetricBackfillState;
  from: string | null;
  to: string | null;
  /** 0…1 */
  progress: number;
  rows: number;
  error: string | null;
  finishedAt: string | null;
}

export interface GenMetricInput {
  name: string;
  source: GenMetricSource;
  query: string;
  measure: GenMetricMeasure;
  groupBy: string[];
  unit?: string | null;
  description?: string | null;
  owner?: string | null;
  enabled?: boolean;
  cardinalityLimit?: number;
}

export interface GenMetricDefinition {
  id: string;
  name: string;
  source: GenMetricSource;
  query: string;
  measure: Required<Pick<GenMetricMeasure, 'type'>> & GenMetricMeasure;
  groupBy: string[];
  unit: string | null;
  description: string | null;
  owner: string | null;
  enabled: boolean;
  cardinalityLimit: number;
  /** Live counting covers events at or after this time; the backfill covers earlier ones. */
  liveFrom: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  /** The last time groups beyond the limit were folded into `other`. */
  overLimitAt: string | null;
  backfill: GenMetricBackfill;
}

export interface GenMetricListItem extends GenMetricDefinition {
  status: GenMetricStatus;
  /** Distinct series in the last complete (or current) hour. */
  series: number;
  /** Matching events over the last 24 hours. */
  eventsPerDay: number;
  /** Hourly matching events over the last 24 hours (oldest first). */
  sparkline: number[];
}

export interface GenMetricUsageHour {
  hour: string;
  events: number;
  samples: number;
  series: number;
  folded: number;
}

export interface GenMetricPreviewGroup {
  tags: Record<string, string>;
  value: number;
  events: number;
}

export interface GenMetricPreviewResult {
  from: number;
  to: number;
  /** Chart bucket size in milliseconds. */
  stepMs: number;
  /** Count per bucket, or the distribution's p95 (its average without percentiles). */
  points: Array<{ t: number; value: number | null; events: number }>;
  /** Largest groups over the window (at most 20). */
  topGroups: GenMetricPreviewGroup[];
  /** Matching events (spans weighted). */
  events: number;
  /** Rows read from storage. */
  scanned: number;
  /** Estimated distinct series per hour (the busiest hour), before the cardinality limit. */
  estimatedSeries: number;
  overLimit: boolean;
  /** The scan stopped at the row cap: counts cover part of the window only. */
  partial: boolean;
  /** Distribution summary over the window. */
  summary: { count: number; sum: number; min: number | null; max: number | null; p50: number | null; p95: number | null; p99: number | null } | null;
}

export interface GenMetricDetail {
  metric: GenMetricListItem;
  /** Hourly usage over the last 7 days (oldest first, hours without events omitted). */
  usage: GenMetricUsageHour[];
}

export interface GenMetricFieldSuggestion {
  /** As written in a query or group-by: `service`, `team` (tag) or `@http.status_code`. */
  field: string;
  kind: 'reserved' | 'tag' | 'attribute';
  /** Sampled events that have the field. */
  present: number;
  /** Every sampled value is a number (usable as a distribution). */
  numeric: boolean;
  values: Array<{ value: string; count: number }>;
}

export interface GenMetricFieldsResult {
  /** Recent events the suggestions are based on. */
  sampled: number;
  fields: GenMetricFieldSuggestion[];
}

/** Metric names a generated metric may use (the same rules as the metric store). */
export const GENMETRIC_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;

/** The metric type a definition writes. */
export function genMetricKind(measure: Pick<GenMetricMeasure, 'type'>): 'count' | 'distribution' {
  return measure.type === 'distribution' ? 'distribution' : 'count';
}

/** Tag key a group-by field is stored under ("@http.status_code" → "http.status_code"). */
export function genMetricTagKey(field: string): string {
  const bare = field.startsWith('@') ? field.slice(1) : field.startsWith('tags.') ? field.slice(5) : field;
  return bare.replace(/[^A-Za-z0-9_.\-/@]/g, '_').slice(0, 100) || 'tag';
}

/** A metrics query for a generated metric, e.g. `sum:shop.errors{*} by {kind}.as_count()`. */
export function genMetricQuery(def: Pick<GenMetricDefinition, 'name' | 'measure' | 'groupBy'>, opts: { aggregator?: string; groupBy?: boolean } = {}): string {
  const dist = def.measure.type === 'distribution';
  const agg = opts.aggregator ?? (dist ? (def.measure.percentiles === false ? 'avg' : 'p95') : 'sum');
  const by = opts.groupBy === false || !def.groupBy.length ? '' : ` by {${def.groupBy.map(genMetricTagKey).join(',')}}`;
  return `${agg}:${def.name}{*}${by}${dist ? '' : '.as_count()'}`;
}

export function genMetricMeasureLabel(def: Pick<GenMetricDefinition, 'source' | 'measure'>): string {
  const m = def.measure;
  if (def.source === 'rum') {
    const what = GENMETRIC_RUM_EVENT_LABELS[m.rumEvent ?? 'view'] ?? 'Events';
    if (m.type !== 'distribution') return `Count of ${what.toLowerCase()}`;
    const vital = GENMETRIC_RUM_VITAL_LABELS[m.field as GenMetricRumVital];
    return `Distribution of ${vital ? vital.toLowerCase() : (m.field ?? '')}`;
  }
  if (m.type === 'errors') return m.entryOnly ? 'Count of entry span errors' : 'Count of span errors';
  if (m.type === 'distribution') return `Distribution of ${m.field ?? ''}`;
  if (def.source === 'spans') return m.entryOnly ? 'Count of entry spans' : 'Count of spans';
  return 'Count of logs';
}
