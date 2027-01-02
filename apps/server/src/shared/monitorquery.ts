// Query monitors: Datadog-style monitors over telemetry. Metric, log and APM monitors evaluate
// queries (shared/query.ts) over a sliding window; error tracking monitors watch error issues;
// composites combine other monitors. Config types, validation, condition wording, explore links,
// notification templates and the composite expression language live here so the server and the
// monitor form agree on them. Evaluation math is in monitorquery-eval.ts.
import { formatMetricValue } from './metrics';
import { formatDurationSeconds, metricQueries, tryParseMetricExpression } from './metrics-query';
import { tryParseSearch } from './search';
import { formulaRefs, parseFormula, QUERY_NAME_RE, type NamedQuery, type Point, type QuerySource, type RangeReducer, reducerFor, type SeriesResult } from './query';

export const TELEMETRY_MONITOR_TYPES = ['metric', 'log', 'apm', 'event', 'error_tracking', 'composite'] as const;
export type TelemetryMonitorType = (typeof TELEMETRY_MONITOR_TYPES)[number];
/** Types that evaluate telemetry queries with thresholds (QueryMonitorConfig). */
export const QUERY_MONITOR_TYPES = ['metric', 'log', 'apm', 'event'] as const;
export type QueryMonitorType = (typeof QUERY_MONITOR_TYPES)[number];

export const TELEMETRY_MONITOR_LABELS: Record<TelemetryMonitorType, string> = {
  metric: 'Metric',
  log: 'Log',
  apm: 'APM',
  event: 'Event',
  error_tracking: 'Error tracking',
  composite: 'Composite',
};

export function isTelemetryMonitorType(type: string): type is TelemetryMonitorType {
  return (TELEMETRY_MONITOR_TYPES as readonly string[]).includes(type);
}

export function isQueryMonitorType(type: string): type is QueryMonitorType {
  return (QUERY_MONITOR_TYPES as readonly string[]).includes(type);
}

export const MONITOR_QUERY_SOURCE: Record<QueryMonitorType, QuerySource> = { metric: 'metrics', log: 'logs', apm: 'spans', event: 'events' };

/** `check_results.location_id` of evaluations: telemetry monitors have no probe locations. */
export const QUERY_LOCATION_ID = 'query';
export const DEFAULT_QUERY_INTERVAL_SECONDS = 60;
export const MAX_MONITOR_QUERIES = 5;
export const MIN_WINDOW_SECONDS = 60;
export const MAX_WINDOW_SECONDS = 2 * 86_400;
export const MAX_EVALUATION_DELAY_SECONDS = 3600;
/** Groups tracked per monitor; the rest are ignored with a warning. */
export const MAX_MONITOR_GROUPS = 1000;
/** Groups kept in `details.query` of each evaluation. */
export const DETAIL_GROUPS = 50;
/** Show connection waits separately once they reach a second. */
export const MONITOR_WAIT_NOTICE_MS = 1000;

// ---------------------------------------------------------------- config

export const COMPARATORS = ['>', '>=', '<', '<='] as const;
export type Comparator = (typeof COMPARATORS)[number];
export const COMPARATOR_WORDS: Record<Comparator, string> = { '>': 'above', '>=': 'at or above', '<': 'below', '<=': 'at or below' };

export const DETECTION_MODES = ['threshold', 'change', 'anomaly', 'forecast', 'outlier'] as const;
export type DetectionMode = (typeof DETECTION_MODES)[number];
export const ANOMALY_ALGORITHMS = ['basic', 'agile', 'robust'] as const;
export type AnomalyAlgorithm = (typeof ANOMALY_ALGORITHMS)[number];
export const SEASONALITIES = ['hourly', 'daily', 'weekly'] as const;
export type Seasonality = (typeof SEASONALITIES)[number];
export const SEASON_SECONDS: Record<Seasonality, number> = { hourly: 3600, daily: 86_400, weekly: 604_800 };
export const ANOMALY_DIRECTIONS = ['above', 'below', 'both'] as const;
export type AnomalyDirection = (typeof ANOMALY_DIRECTIONS)[number];
export const CHANGE_TYPES = ['absolute', 'percent'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export type Detection =
  | { mode: 'threshold' }
  | { mode: 'change'; compareToSeconds: number; changeType: ChangeType }
  | { mode: 'anomaly'; algorithm: AnomalyAlgorithm; deviations: number; seasonality: Seasonality; direction: AnomalyDirection }
  | { mode: 'forecast'; lookbackSeconds: number; horizonSeconds: number }
  | { mode: 'outlier'; tolerance: number; percent: number };

export const DETECTION_DEFAULTS: { [M in DetectionMode]: Extract<Detection, { mode: M }> } = {
  threshold: { mode: 'threshold' },
  change: { mode: 'change', compareToSeconds: 3600, changeType: 'percent' },
  anomaly: { mode: 'anomaly', algorithm: 'agile', deviations: 2, seasonality: 'daily', direction: 'both' },
  forecast: { mode: 'forecast', lookbackSeconds: 86_400, horizonSeconds: 7 * 86_400 },
  outlier: { mode: 'outlier', tolerance: 3, percent: 10 },
};

export interface MonitorThresholds {
  critical: number;
  warning?: number | null;
  /** The value must get past this (instead of `critical`) for an alerting group to recover. */
  criticalRecovery?: number | null;
  warningRecovery?: number | null;
}

export const NO_DATA_ACTIONS = ['ignore', 'alert', 'warn', 'resolve', 'last'] as const;
export type NoDataAction = (typeof NO_DATA_ACTIONS)[number];
export const NO_DATA_LABELS: Record<NoDataAction, string> = {
  ignore: 'Do nothing',
  alert: 'Alert',
  warn: 'Warn',
  resolve: 'Resolve (treat as OK)',
  last: 'Keep the last state',
};

export interface NoDataPolicy {
  action: NoDataAction;
  afterSeconds: number;
}

/** Metric, log and APM monitors. */
export interface QueryMonitorConfig {
  queries: NamedQuery[];
  /** Arithmetic over query names ("a / b * 100"); without it exactly one query is visible. */
  formula?: string;
  /** Seconds of data each evaluation looks at. */
  window: number;
  aggregation: RangeReducer;
  comparator: Comparator;
  thresholds: MonitorThresholds;
  detection: Detection;
  evaluationDelaySeconds: number;
  /** Groups whose data starts after the window start count as having no data. */
  requireFullWindow: boolean;
  noData: NoDataPolicy;
  /** One alert per group (needs a group-by) instead of one per monitor. */
  multiAlert: boolean;
  /** Warning groups also open alerts (severity warning). */
  notifyOnWarn: boolean;
  /** Notification template (see renderMonitorMessage). */
  message: string;
}

export const ERROR_TRIGGERS = ['new_issue', 'regression', 'high_impact'] as const;
export type ErrorTrigger = (typeof ERROR_TRIGGERS)[number];
export const ERROR_TRIGGER_LABELS: Record<ErrorTrigger, string> = {
  new_issue: 'New issue',
  regression: 'Regression',
  high_impact: 'High impact',
};

export interface ErrorTrackingMonitorConfig {
  /** Span search filter selecting issues, e.g. "service:checkout env:prod". */
  query: string;
  trigger: ErrorTrigger;
  /** high_impact: occurrences in the window that make an issue alert. */
  threshold?: number | null;
  window: number;
  message: string;
}

export interface CompositeMonitorRef {
  /** "a".."z", used in the expression. */
  ref: string;
  monitorId: string;
}

export interface CompositeMonitorConfig {
  monitors: CompositeMonitorRef[];
  /** Boolean expression over refs: `a && (b || !c)`. */
  expression: string;
  /** Count warning (degraded) monitors as triggered. */
  includeWarn: boolean;
  message: string;
}

export const DEFAULT_NO_DATA: NoDataPolicy = { action: 'ignore', afterSeconds: 600 };

/** The notification text used when a monitor's message is empty. */
export function defaultMonitorMessage(grouped: boolean): string {
  const on = grouped ? ' on {{group}}' : '';
  return [
    `{{#is_alert}}{{monitor.name}}${on}: {{value}} {{comparator}} {{threshold}} over the last {{window}}.{{/is_alert}}`,
    `{{#is_warning}}{{monitor.name}}${on} is near its threshold: {{value}} {{comparator}} {{warn_threshold}} over the last {{window}}.{{/is_warning}}`,
    `{{#is_recovery}}{{monitor.name}} recovered${on}: {{value}}.{{/is_recovery}}`,
    `{{#is_no_data}}{{monitor.name}} has had no data${grouped ? ' for {{group}}' : ''} over the last {{window}}.{{/is_no_data}}`,
  ].join('\n');
}

export function defaultErrorTrackingMessage(): string {
  return [
    '{{#is_alert}}{{monitor.name}}: "{{group}}" in {{group.service}} ({{value}} occurrences in the last {{window}}).{{/is_alert}}',
    '{{#is_recovery}}{{monitor.name}}: "{{group}}" in {{group.service}} is back under control.{{/is_recovery}}',
  ].join('\n');
}

export function defaultCompositeMessage(): string {
  return ['{{#is_alert}}{{monitor.name}} triggered.{{/is_alert}}', '{{#is_recovery}}{{monitor.name}} recovered.{{/is_recovery}}'].join('\n');
}

/** The template a telemetry monitor uses when its message is empty. */
export function defaultTelemetryMessage(type: TelemetryMonitorType, grouped: boolean): string {
  if (type === 'error_tracking') return defaultErrorTrackingMessage();
  if (type === 'composite') return defaultCompositeMessage();
  return defaultMonitorMessage(grouped);
}

/**
 * The aggregation that gives the queries' values over the window: counts add up, percentiles, averages
 * and unique counts are computed from the whole window. Metric series are averaged.
 */
export function defaultAggregation(type: QueryMonitorType, c: Pick<QueryMonitorConfig, 'queries' | 'formula'>): RangeReducer {
  if (type === 'metric') return 'avg';
  const reducers = new Set(evaluatedQueries(c).map((q) => reducerFor(q.measure)));
  if (reducers.size === 1 && (reducers.has('sum') || !c.formula?.trim())) return [...reducers][0]!;
  return reducers.size ? 'overall' : 'sum';
}

export function defaultQueryMonitorConfig(type: QueryMonitorType): QueryMonitorConfig {
  const source = MONITOR_QUERY_SOURCE[type];
  return {
    queries: [source === 'metrics' ? { name: 'a', source, query: '' } : { name: 'a', source, query: '', measure: { agg: 'count' }, groupBy: [] }],
    window: 300,
    aggregation: type === 'metric' ? 'avg' : 'sum',
    comparator: '>',
    thresholds: { critical: 0 },
    detection: { mode: 'threshold' },
    evaluationDelaySeconds: 0,
    requireFullWindow: false,
    noData: { ...DEFAULT_NO_DATA },
    multiAlert: false,
    notifyOnWarn: false,
    message: '',
  };
}

// ---------------------------------------------------------------- structure helpers

export const breaches = (value: number, threshold: number, c: Comparator): boolean =>
  c === '>' ? value > threshold : c === '>=' ? value >= threshold : c === '<' ? value < threshold : value <= threshold;

const isAbove = (c: Comparator) => c === '>' || c === '>=';

/** The queries whose output is evaluated: the formula's references, or the one visible query. */
export function evaluatedQueries(c: Pick<QueryMonitorConfig, 'queries' | 'formula'>): NamedQuery[] {
  const formula = c.formula?.trim();
  if (formula) {
    try {
      const refs = formulaRefs(parseFormula(formula));
      return c.queries.filter((q) => refs.includes(q.name));
    } catch {
      return [];
    }
  }
  return c.queries.filter((q) => !q.hidden).slice(0, 1);
}

/** Name of what is evaluated: the formula text or the visible query's name. */
export function evaluatedName(c: Pick<QueryMonitorConfig, 'queries' | 'formula'>): string {
  return c.formula?.trim() || evaluatedQueries(c)[0]?.name || 'a';
}

/**
 * The aggregation an evaluation uses. The sum of the percentiles, averages or unique counts of each
 * minute means nothing, so `sum` gives those their overall value.
 */
export function effectiveAggregation(c: Pick<QueryMonitorConfig, 'queries' | 'aggregation'>): RangeReducer {
  const adds = (q: NamedQuery) => q.source === 'metrics' || reducerFor(q.measure) !== 'overall';
  return c.aggregation === 'sum' && !c.queries.every(adds) ? 'overall' : c.aggregation;
}

/** Whether the queries run over the window as a whole, one value per group, instead of in buckets. */
export function evaluatesWholeWindow(c: Pick<QueryMonitorConfig, 'aggregation' | 'detection'>): boolean {
  return c.aggregation === 'overall' && (c.detection.mode === 'threshold' || c.detection.mode === 'change');
}

/**
 * Whether a threshold or change monitor sums each query over the window before applying its formula,
 * like Datadog's as_count() evaluation: with the `sum` aggregation, `errors / requests * 100` is the
 * window's error rate, where summing per-bucket rates would add up 100% for every bucket whose one
 * request failed. The other modes need the formula's time series.
 */
export function reducesQueriesFirst(c: Pick<QueryMonitorConfig, 'formula' | 'aggregation' | 'detection'>): boolean {
  return Boolean(c.formula?.trim()) && c.aggregation === 'sum' && (c.detection.mode === 'threshold' || c.detection.mode === 'change');
}

/** Tag keys the evaluated output is grouped by (empty when the monitor watches one series). */
export function monitorGroupBy(c: Pick<QueryMonitorConfig, 'queries' | 'formula'>): string[] {
  const keys = new Set<string>();
  for (const q of evaluatedQueries(c)) {
    if (q.source === 'metrics') {
      const parsed = tryParseMetricExpression(q.query);
      if (parsed.ok) for (const node of metricQueries(parsed.expr)) for (const k of node.by) keys.add(k);
    } else for (const k of q.groupBy ?? []) if (k.trim()) keys.add(k.trim());
  }
  return [...keys];
}

/** "hosts", "services", "groups": what the monitor's groups are called in messages. */
export function groupNoun(keys: string[], count = 2): string {
  if (keys.length !== 1) return count === 1 ? 'group' : 'groups';
  const k = keys[0].replace(/^@/, '').split('.').pop() || 'group';
  if (count === 1) return k;
  if (/(s|x|ch|sh)$/.test(k)) return `${k}es`;
  if (/[^aeiou]y$/.test(k)) return `${k.slice(0, -1)}ies`;
  return `${k}s`;
}

// ---------------------------------------------------------------- validation

export interface ConfigIssue {
  path: (string | number)[];
  message: string;
}

const MAX_SECONDS_30D = 30 * 86_400;

function checkThresholds(c: QueryMonitorConfig, add: (path: (string | number)[], message: string) => void): void {
  const t = c.thresholds;
  const above = isAbove(c.comparator);
  const healthySide = above ? 'below' : 'above';
  const worse = (a: number, b: number) => (above ? a > b : a < b);
  if (!Number.isFinite(t.critical)) add(['thresholds', 'critical'], 'Set a critical threshold');
  const pct = c.detection.mode === 'anomaly' || c.detection.mode === 'outlier';
  if (pct) {
    if (!above) add(['comparator'], `${c.detection.mode === 'anomaly' ? 'Anomaly' : 'Outlier'} monitors compare the percentage of points flagged, so use > or >=`);
    for (const k of ['critical', 'warning', 'criticalRecovery', 'warningRecovery'] as const) {
      const v = t[k];
      if (typeof v === 'number' && (v < 0 || v > 100)) add(['thresholds', k], 'Thresholds are percentages of window points (0-100)');
    }
  }
  if (typeof t.warning === 'number' && Number.isFinite(t.critical) && !worse(t.critical, t.warning)) {
    add(['thresholds', 'warning'], `The warning threshold must be ${healthySide} the critical threshold (${t.critical})`);
  }
  if (typeof t.criticalRecovery === 'number' && Number.isFinite(t.critical) && !worse(t.critical, t.criticalRecovery)) {
    add(['thresholds', 'criticalRecovery'], `The critical recovery value must be ${healthySide} the critical threshold (${t.critical})`);
  }
  if (typeof t.warningRecovery === 'number') {
    if (typeof t.warning !== 'number') add(['thresholds', 'warningRecovery'], 'Set a warning threshold before its recovery value');
    else if (!worse(t.warning, t.warningRecovery)) add(['thresholds', 'warningRecovery'], `The warning recovery value must be ${healthySide} the warning threshold (${t.warning})`);
  }
}

/** A typo in a search would only surface when the monitor runs. */
function searchIssue(query: string, path: ConfigIssue['path'], prefix: string): ConfigIssue[] {
  const { error } = tryParseSearch(query);
  return error ? [{ path, message: `${prefix}: ${error.message} (at character ${error.position + 1})` }] : [];
}

/** Semantic checks beyond the config's shape (the API turns them into 400s, the form shows them inline). */
export function validateQueryMonitorConfig(type: QueryMonitorType, c: QueryMonitorConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const add = (path: (string | number)[], message: string) => issues.push({ path, message });
  const source = MONITOR_QUERY_SOURCE[type];
  if (!c.queries.length) add(['queries'], 'Add at least one query');
  if (c.queries.length > MAX_MONITOR_QUERIES) add(['queries'], `At most ${MAX_MONITOR_QUERIES} queries per monitor`);
  const names = new Set<string>();
  c.queries.forEach((q, i) => {
    if (!QUERY_NAME_RE.test(q.name)) add(['queries', i, 'name'], `Invalid query name "${q.name}": use a lowercase letter followed by letters, digits or "_"`);
    else if (names.has(q.name)) add(['queries', i, 'name'], `Duplicate query name "${q.name}"`);
    names.add(q.name);
    if (q.source !== source) {
      add(['queries', i, 'source'], `Query ${q.name} reads ${q.source}, but ${TELEMETRY_MONITOR_LABELS[type]} monitors query ${source}`);
      return;
    }
    if (source === 'metrics') {
      const parsed = tryParseMetricExpression(q.query);
      if (!parsed.ok) add(['queries', i, 'query'], `Query ${q.name}: ${parsed.error} (at position ${parsed.position})`);
      if (q.groupBy?.length || q.measure) add(['queries', i], `Query ${q.name}: metric queries group and aggregate inside the expression, e.g. "avg:system.cpu.user{*} by {host}"`);
      return;
    }
    issues.push(...searchIssue(q.query, ['queries', i, 'query'], `Query ${q.name}`));
    const agg = q.measure?.agg ?? 'count';
    if (source === 'events' && (agg !== 'count' || q.measure?.field || q.entryOnly)) add(['queries', i, 'measure'], 'Events support counts only.');
    if (agg !== 'count' && agg !== 'error_rate' && !q.measure?.field?.trim()) add(['queries', i, 'measure', 'field'], `Query ${q.name}: choose the field to aggregate with ${agg}`);
    if ((q.groupBy ?? []).some((g) => !/^@?[\w.\-:/]+$/.test(g)))
      add(['queries', i, 'groupBy'], `Query ${q.name}: group-by fields are tag or attribute names such as service or @http.status_code`);
    if ((q.groupBy?.length ?? 0) > 4) add(['queries', i, 'groupBy'], `Query ${q.name}: group by at most 4 fields`);
  });

  const formula = c.formula?.trim();
  if (formula) {
    try {
      const refs = formulaRefs(parseFormula(formula));
      if (!refs.length) add(['formula'], 'The formula must use at least one query');
      for (const r of refs) if (!names.has(r)) add(['formula'], `The formula uses "${r}", which is not a query name`);
    } catch (err) {
      add(['formula'], `Formula: ${(err as Error).message}`);
    }
  } else if (c.queries.filter((q) => !q.hidden).length !== 1 && c.queries.length) {
    add(['formula'], 'Without a formula exactly one query can be visible: add a formula such as "a / b * 100" or hide the other queries');
  }

  if (!Number.isInteger(c.window) || c.window < MIN_WINDOW_SECONDS || c.window > MAX_WINDOW_SECONDS) add(['window'], 'The window must be between 1 minute and 2 days');
  if (c.aggregation === 'overall' && source === 'metrics') add(['aggregation'], 'Metric series need an aggregation: avg, sum, min, max, last or count');
  checkThresholds(c, add);

  const grouped = monitorGroupBy(c).length > 0;
  const d = c.detection;
  if (d.mode === 'change' && (d.compareToSeconds < 60 || d.compareToSeconds > MAX_SECONDS_30D))
    add(['detection', 'compareToSeconds'], 'Compare with a time between 1 minute and 30 days earlier');
  if (d.mode === 'forecast') {
    if (d.lookbackSeconds < 300 || d.lookbackSeconds > MAX_SECONDS_30D) add(['detection', 'lookbackSeconds'], 'The forecast lookback must be between 5 minutes and 30 days');
    if (d.horizonSeconds < 60 || d.horizonSeconds > 90 * 86_400) add(['detection', 'horizonSeconds'], 'The forecast horizon must be between 1 minute and 90 days');
  }
  if (d.mode === 'outlier' && !grouped) add(['detection'], 'Outlier detection compares groups with each other: group the query, e.g. "by {host}"');
  if (c.multiAlert && !grouped) add(['multiAlert'], 'Multi alert needs a group-by: each group alerts on its own');
  return issues;
}

export function validateErrorTrackingConfig(c: ErrorTrackingMonitorConfig): ConfigIssue[] {
  const issues = searchIssue(c.query ?? '', ['query'], 'Query');
  if (c.trigger === 'high_impact' && !(typeof c.threshold === 'number' && c.threshold >= 1)) {
    issues.push({ path: ['threshold'], message: 'High impact monitors need an occurrence threshold of at least 1' });
  }
  if (!Number.isInteger(c.window) || c.window < MIN_WINDOW_SECONDS || c.window > 7 * 86_400)
    issues.push({ path: ['window'], message: 'The window must be between 1 minute and 7 days' });
  return issues;
}

/** Shape checks for a composite; references to other monitors (existence, cycles) are checked by the API. */
export function validateCompositeConfig(c: CompositeMonitorConfig, selfId?: string | null): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const add = (path: (string | number)[], message: string) => issues.push({ path, message });
  if (!c.monitors.length) add(['monitors'], 'Add at least one monitor');
  const refs = new Set<string>();
  const ids = new Set<string>();
  c.monitors.forEach((m, i) => {
    if (!/^[a-z]$/.test(m.ref)) add(['monitors', i, 'ref'], `"${m.ref}" is not a valid reference: use a single letter a-z`);
    else if (refs.has(m.ref)) add(['monitors', i, 'ref'], `Reference "${m.ref}" is used twice`);
    refs.add(m.ref);
    if (ids.has(m.monitorId)) add(['monitors', i, 'monitorId'], `Monitor ${m.ref} is already in the composite`);
    ids.add(m.monitorId);
    if (selfId && m.monitorId === selfId) add(['monitors', i, 'monitorId'], 'A composite monitor cannot include itself');
  });
  const parsed = tryParseComposite(c.expression);
  if (!parsed.ok) add(['expression'], `Expression: ${parsed.error} (at position ${parsed.position})`);
  else {
    const used = compositeRefs(parsed.node);
    for (const r of used) if (!refs.has(r)) add(['expression'], `The expression uses "${r}", which is not one of the monitors`);
    for (const r of refs) if (!used.includes(r)) add(['expression'], `Monitor ${r} is not used in the expression`);
  }
  return issues;
}

/**
 * Finds a cycle through `startId` in the composite graph (`refsOf(id)` lists the monitors a
 * composite references; undefined for other monitors). Returns the path, e.g. [A, B, A], or null.
 */
export function findCompositeCycle(startId: string, refsOf: (id: string) => readonly string[] | undefined): string[] | null {
  const seen = new Set<string>();
  const walk = (id: string, path: string[]): string[] | null => {
    for (const next of refsOf(id) ?? []) {
      if (next === startId) return [...path, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(startId, [startId]);
}

// ---------------------------------------------------------------- wording

/** Formats a monitor value: percentages for anomaly/outlier counts and percent changes, the series unit otherwise. */
export function formatMonitorValue(v: number | null | undefined, detection: Detection, unit?: string | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'no data';
  if (detection.mode === 'anomaly' || detection.mode === 'outlier') return `${formatMetricValue(v, null)}%`;
  if (detection.mode === 'change') {
    const sign = v > 0 ? '+' : '';
    return detection.changeType === 'percent' ? `${sign}${formatMetricValue(v, null)}%` : `${sign}${formatMetricValue(v, unit)}`;
  }
  return formatMetricValue(v, unit);
}

/** "avg of a over the last 5m > 90": the alert condition in words. */
export function describeQueryCondition(c: QueryMonitorConfig, unit?: string | null): string {
  const target = evaluatedName(c);
  const w = formatDurationSeconds(c.window);
  const d = c.detection;
  const fmt = (v: number) => formatMonitorValue(v, d, unit);
  const cond = `${c.comparator} ${fmt(c.thresholds.critical)}`;
  switch (d.mode) {
    case 'threshold':
      if (reducesQueriesFirst(c)) return `${target} of each query's sum over the last ${w} ${cond}`;
      return `${c.aggregation === 'overall' ? '' : `${c.aggregation} of `}${target} over the last ${w} ${cond}`;
    case 'change': {
      const value = reducesQueriesFirst(c) ? `${target} of each query's sum` : c.aggregation === 'overall' ? target : `${c.aggregation} of ${target}`;
      return `${d.changeType === 'percent' ? '% change' : 'change'} in ${value} over the last ${w} vs ${formatDurationSeconds(d.compareToSeconds)} earlier ${cond}`;
    }
    case 'anomaly':
      return `share of ${target} points outside the ${d.algorithm} ${d.seasonality} band (${d.deviations} deviations, ${d.direction === 'both' ? 'either side' : d.direction}) over the last ${w} ${cond}`;
    case 'forecast':
      return `forecast of ${target} ${formatDurationSeconds(d.horizonSeconds)} ahead, from the trend over the last ${formatDurationSeconds(d.lookbackSeconds)}, ${cond}`;
    case 'outlier':
      return `share of ${target} points where a group is an outlier (${d.tolerance} MADs and ${d.percent}% from the median) over the last ${w} ${cond}`;
  }
}

export function describeErrorTrackingCondition(c: ErrorTrackingMonitorConfig): string {
  const w = formatDurationSeconds(c.window);
  const scope = c.query.trim() ? ` matching "${c.query.trim()}"` : '';
  switch (c.trigger) {
    case 'new_issue':
      return `a new error issue${scope} appears (last ${w})`;
    case 'regression':
      return `a resolved error issue${scope} regresses (last ${w})`;
    case 'high_impact':
      return `an error issue${scope} occurs ${c.threshold ?? 1}+ times in ${w}`;
  }
}

export function describeMonitorCondition(type: string, config: unknown, nameOf?: (monitorId: string) => string | undefined): string | null {
  if (isQueryMonitorType(type)) return describeQueryCondition(config as QueryMonitorConfig);
  if (type === 'error_tracking') return describeErrorTrackingCondition(config as ErrorTrackingMonitorConfig);
  if (type === 'composite') {
    const c = config as CompositeMonitorConfig;
    return compositeText(c.expression, (ref) => {
      const id = c.monitors?.find((m) => m.ref === ref)?.monitorId;
      return (id && nameOf?.(id)) || ref;
    });
  }
  return null;
}

// ---------------------------------------------------------------- explore links

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * A relative link that opens the monitor's data in the metrics, logs or traces explorer for a
 * range. Log and trace searches are narrowed to `group` when given.
 */
export function queryExploreLink(
  type: QueryMonitorType,
  c: Pick<QueryMonitorConfig, 'queries' | 'formula'>,
  range: { from: number; to: number },
  group?: Record<string, string>,
): string {
  const time = { from: String(Math.round(range.from)), to: String(Math.round(range.to)) };
  if (type === 'metric') {
    const p = new URLSearchParams();
    const formula = c.formula?.trim();
    const sequential = c.queries.every((q, i) => q.name === LETTERS[i]);
    for (const q of c.queries) p.append('q', sequential ? q.query : `${q.name}=${q.query}`);
    if (formula) {
      p.append('f', formula);
      p.set('hide', c.queries.map((q) => q.name).join(','));
    } else {
      const hidden = c.queries.filter((q) => q.hidden).map((q) => q.name);
      if (hidden.length) p.set('hide', hidden.join(','));
    }
    p.set('from', time.from);
    p.set('to', time.to);
    return `/metrics?${p.toString()}`;
  }
  const q = evaluatedQueries(c)[0] ?? c.queries[0];
  const narrowed = [q?.query.trim() ?? '', ...Object.entries(group ?? {}).map(([k, v]) => `${k}:${/[\s"]/.test(v) ? JSON.stringify(v) : v}`)].filter(Boolean).join(' ');
  const p = new URLSearchParams({ q: narrowed, ...time });
  return `${type === 'log' ? '/logs' : type === 'event' ? '/events' : '/apm/traces'}?${p.toString()}`;
}

// ---------------------------------------------------------------- templates

export const TEMPLATE_VARIABLES: { name: string; description: string }[] = [
  { name: 'value', description: 'Evaluated value' },
  { name: 'threshold', description: 'Critical threshold' },
  { name: 'warn_threshold', description: 'Warning threshold' },
  { name: 'comparator', description: 'Comparison, e.g. >' },
  { name: 'monitor.name', description: 'Monitor name' },
  { name: 'monitor.url', description: 'Link to the monitor' },
  { name: 'group', description: 'Group label, e.g. host:web-3' },
  { name: 'group.<tag>', description: 'One tag of the group, e.g. {{group.host}}' },
  { name: 'window', description: 'Evaluation window, e.g. 5m' },
  { name: 'last_triggered_at', description: 'When the group last triggered' },
];
export const TEMPLATE_SECTIONS = ['is_alert', 'is_warning', 'is_recovery', 'is_no_data'] as const;
export type TemplateState = 'alert' | 'warning' | 'recovery' | 'no_data';

export interface TemplateContext {
  state: TemplateState;
  /** value, threshold, warn_threshold, comparator, monitor.name, monitor.url, group, window, last_triggered_at */
  values: Record<string, string>;
  /** Group tags for {{group.<tag>}}. */
  tags: Record<string, string>;
}

const TEMPLATE_TOKEN = /\{\{\s*([#^/]?)\s*([A-Za-z0-9_.@:-]+)((?:\s+(?:"[^"]*"|'[^']*'))*)\s*\}\}/g;
const KNOWN_VARIABLES = new Set(TEMPLATE_VARIABLES.map((v) => v.name).filter((n) => !n.includes('<')));
const isVariable = (name: string) => KNOWN_VARIABLES.has(name) || /^group\.[^.]+/.test(name);
/** Sections that compare a variable with texts: `{{#is_match "group.env" "prod"}}` (contains) and `is_exact_match`. */
const COMPARING_SECTIONS = new Set(['is_match', 'is_exact_match']);
const quotedTexts = (raw: string) => [...raw.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '');

/** Renders a notification template: `{{var}}` substitutions and `{{#is_alert}}…{{/is_alert}}` sections. */
export function renderMonitorMessage(template: string, ctx: TemplateContext): string {
  const flags: Record<string, boolean> = {
    is_alert: ctx.state === 'alert',
    is_warning: ctx.state === 'warning',
    is_recovery: ctx.state === 'recovery',
    is_no_data: ctx.state === 'no_data',
  };
  const valueOf = (name: string) => (name.startsWith('group.') ? ctx.tags[name.slice(6)] : ctx.values[name]) ?? '';
  const applies = (name: string, args: string[]): boolean => {
    if (!COMPARING_SECTIONS.has(name)) return Boolean(flags[name]);
    const value = valueOf(args[0] ?? '').toLowerCase();
    return args.slice(1).some((text) => (name === 'is_match' && text ? value.includes(text.toLowerCase()) : value === text.toLowerCase()));
  };
  const stack: boolean[] = [];
  const active = () => stack.every(Boolean);
  let out = '';
  let last = 0;
  for (const m of template.matchAll(TEMPLATE_TOKEN)) {
    const index = m.index ?? 0;
    if (active()) out += template.slice(last, index);
    last = index + m[0].length;
    const [, sigil, name, args] = m;
    if (sigil === '#' || sigil === '^') stack.push(applies(name, quotedTexts(args)) === (sigil === '#'));
    else if (sigil === '/') stack.pop();
    else if (active()) out += valueOf(name);
  }
  if (active()) out += template.slice(last);
  return out
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Problems in a template: unknown variables or sections and unbalanced sections. */
export function templateWarnings(template: string): string[] {
  const out = new Set<string>();
  const stack: string[] = [];
  for (const m of template.matchAll(TEMPLATE_TOKEN)) {
    const [, sigil, name, args] = m;
    if (sigil === '#' || sigil === '^') {
      if (COMPARING_SECTIONS.has(name)) {
        const [variable, ...texts] = quotedTexts(args);
        if (!variable || !texts.length) out.add(`{{${sigil}${name}}} needs a variable and a text, e.g. {{#${name} "group.env" "prod"}}`);
        else if (!isVariable(variable)) out.add(`Unknown variable "${variable}" in {{${sigil}${name}}}`);
      } else if (!(TEMPLATE_SECTIONS as readonly string[]).includes(name)) out.add(`Unknown section {{${sigil}${name}}}`);
      stack.push(name);
    } else if (sigil === '/') {
      if (stack[stack.length - 1] !== name) out.add(`{{/${name}}} does not close the open section`);
      else stack.pop();
    } else if (!isVariable(name)) out.add(`Unknown variable {{${name}}} renders empty`);
  }
  for (const name of stack) out.add(`Section {{#${name}}} is not closed`);
  return [...out];
}

// ---------------------------------------------------------------- composite expressions

export type CompositeNode = { kind: 'ref'; name: string } | { kind: 'not'; arg: CompositeNode } | { kind: 'and' | 'or'; left: CompositeNode; right: CompositeNode };

export class CompositeError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
  }
}

interface CompositeToken {
  kind: 'ref' | 'and' | 'or' | 'not' | '(' | ')';
  text: string;
  pos: number;
}

function tokenizeComposite(text: string): CompositeToken[] {
  const out: CompositeToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      out.push({ kind: two === '&&' ? 'and' : 'or', text: two, pos: i });
      i += 2;
    } else if (ch === '!' || ch === '(' || ch === ')') {
      out.push({ kind: (ch === '!' ? 'not' : ch) as CompositeToken['kind'], text: ch, pos: i });
      i++;
    } else if (/[A-Za-z_]/.test(ch)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))![0];
      const lower = word.toLowerCase();
      if (lower === 'and' || lower === 'or' || lower === 'not') out.push({ kind: lower as CompositeToken['kind'], text: word, pos: i });
      else if (/^[a-z]$/.test(word)) out.push({ kind: 'ref', text: word, pos: i });
      else throw new CompositeError(`"${word}" is not a monitor reference (use the letters a-z)`, i);
      i += word.length;
    } else throw new CompositeError(`Unexpected "${ch}"`, i);
  }
  return out;
}

/**
 * A composite condition in words, with the monitors' names for their letters: "Checkout errors and
 * Payments latency are alerting", "Checkout errors is alerting and Deploy window is not alerting".
 */
export function compositeText(expression: string, nameOf: (ref: string) => string): string {
  let toks: CompositeToken[];
  try {
    toks = tokenizeComposite(expression);
  } catch {
    return expression.trim();
  }
  const names = toks.filter((t) => t.kind === 'ref').map((t) => nameOf(t.text));
  if (names.length > 1) {
    const joined = (word: string) => `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1)}`;
    if (toks.every((t) => t.kind === 'ref' || t.kind === 'and')) return `${joined('and')} are alerting`;
    if (toks.every((t) => t.kind === 'ref' || t.kind === 'or')) return `${joined('or')} is alerting`;
  }
  let out = '';
  toks.forEach((t, i) => {
    const negated = toks[i - 1]?.kind === 'not';
    if (t.kind === 'not' && toks[i + 1]?.kind === 'ref') return;
    const word = t.kind === 'ref' ? `${nameOf(t.text)} is ${negated ? 'not ' : ''}alerting` : t.kind;
    out += (out && !out.endsWith('(') && t.kind !== ')' ? ' ' : '') + word;
  });
  return out;
}

/** Parses `a && (b || !c)` (also `and`, `or`, `not`). */
export function parseComposite(text: string): CompositeNode {
  const toks = tokenizeComposite(text);
  let i = 0;
  const end = text.length;
  const or = (): CompositeNode => {
    let left = and();
    while (toks[i]?.kind === 'or') {
      i++;
      left = { kind: 'or', left, right: and() };
    }
    return left;
  };
  const and = (): CompositeNode => {
    let left = unary();
    while (toks[i]?.kind === 'and') {
      i++;
      left = { kind: 'and', left, right: unary() };
    }
    return left;
  };
  const unary = (): CompositeNode => {
    if (toks[i]?.kind === 'not') {
      i++;
      return { kind: 'not', arg: unary() };
    }
    const t = toks[i++];
    if (!t) throw new CompositeError('The expression ends unexpectedly', end);
    if (t.kind === 'ref') return { kind: 'ref', name: t.text };
    if (t.kind === '(') {
      const inner = or();
      const close = toks[i++];
      if (close?.kind !== ')') throw new CompositeError('Expected ")"', close?.pos ?? end);
      return inner;
    }
    throw new CompositeError(`Unexpected "${t.text}"`, t.pos);
  };
  if (!toks.length) throw new CompositeError('Enter an expression such as "a && b"', 0);
  const node = or();
  if (i < toks.length) throw new CompositeError(`Unexpected "${toks[i].text}"`, toks[i].pos);
  return node;
}

export function tryParseComposite(text: string): { ok: true; node: CompositeNode } | { ok: false; error: string; position: number } {
  try {
    return { ok: true, node: parseComposite(text) };
  } catch (err) {
    if (err instanceof CompositeError) return { ok: false, error: err.message, position: err.position };
    throw err;
  }
}

export function compositeRefs(node: CompositeNode, out: string[] = []): string[] {
  if (node.kind === 'ref') {
    if (!out.includes(node.name)) out.push(node.name);
  } else if (node.kind === 'not') compositeRefs(node.arg, out);
  else {
    compositeRefs(node.left, out);
    compositeRefs(node.right, out);
  }
  return out;
}

export function evaluateComposite(node: CompositeNode, truth: Record<string, boolean>): boolean {
  switch (node.kind) {
    case 'ref':
      return truth[node.name] ?? false;
    case 'not':
      return !evaluateComposite(node.arg, truth);
    case 'and':
      return evaluateComposite(node.left, truth) && evaluateComposite(node.right, truth);
    case 'or':
      return evaluateComposite(node.left, truth) || evaluateComposite(node.right, truth);
  }
}

/** Whether a sub-monitor counts as triggered in a composite. */
export function compositeTruth(status: string, includeWarn: boolean): boolean {
  return status === 'down' || (includeWarn && status === 'degraded');
}

// ---------------------------------------------------------------- evaluation results (API + details)

export const GROUP_STATUSES = ['ok', 'warn', 'alert', 'no_data'] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];
/** Worst first: alert > warn > no data > ok. */
export const GROUP_STATUS_RANK: Record<GroupStatus, number> = { alert: 3, warn: 2, no_data: 1, ok: 0 };

export interface EvaluatedGroup {
  key: string;
  group: Record<string, string>;
  label: string;
  status: GroupStatus;
  value: number | null;
  /** Set when the state does not come from the value, e.g. "no data". */
  reason?: string | null;
}

/** `details.query` of a check result written by a telemetry monitor evaluation. */
export interface QueryEvaluationDetails {
  level: GroupStatus;
  /** The worst group's value. */
  value: number | null;
  unit?: string | null;
  comparator?: Comparator;
  thresholds?: MonitorThresholds;
  detection?: DetectionMode;
  window?: { from: number; to: number };
  counts: Record<GroupStatus, number>;
  total: number;
  /** Worst first, at most DETAIL_GROUPS. */
  groups: EvaluatedGroup[];
  warnings: string[];
  /** Database connection queue time, excluded from the evaluation's query latency. */
  waitMs?: number;
  /** Composite monitors: the expression and the sub-monitor states it saw. */
  expression?: string;
  monitors?: { ref: string; monitorId: string; name: string; status: string; value: boolean }[];
}

/** Anomaly band or forecast line for one group (charting). */
export interface MonitorBand {
  group: Record<string, string>;
  label: string;
  kind: 'anomaly' | 'forecast';
  upper: Point[];
  lower: Point[];
  expected: Point[];
}

/** POST /api/v1/monitors/preview */
export interface MonitorPreviewRequest {
  type: string;
  config: unknown;
  from?: number;
  to?: number;
  /** Monitor being edited: lets the preview use its known groups and exclude it from composite cycles. */
  monitorId?: string;
}

export interface MonitorPreview {
  /** Evaluated output series over the range (one per group, capped). */
  series: SeriesResult[];
  band?: MonitorBand[];
  evaluation: {
    at: number;
    window: { from: number; to: number };
    /** What the monitor status would be: up, degraded, down or pending (no data). */
    status: 'up' | 'degraded' | 'down' | 'pending';
    level: GroupStatus;
    /** Worst first, capped (see `total`). */
    groups: EvaluatedGroup[];
    counts: Record<GroupStatus, number>;
    total: number;
    message: string;
  };
  thresholds: MonitorThresholds & { comparator: Comparator };
  unit?: string | null;
  from: number;
  to: number;
  step: number;
  warnings: string[];
  /** Composite previews: each sub-monitor's current state. */
  monitors?: QueryEvaluationDetails['monitors'];
}

/** GET /api/v1/monitors/:id/groups */
export interface MonitorGroupRow extends EvaluatedGroup {
  since: string;
  lastEvaluatedAt: string | null;
  lastDataAt: string | null;
  /** The open alert covering the group (its own in multi alert mode, the monitor's otherwise). */
  alertId: number | null;
  exploreUrl: string | null;
}
