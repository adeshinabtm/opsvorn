// Dashboard model shared by the API and the web UI: widgets on a 12-column grid, template
// variables ($env, $host…) substituted into widget queries, layout maths and the presets.
import { formatTagValue } from './metrics-query';
import {
  bucketSeconds,
  type CountedSeconds,
  evaluateFormula,
  FormulaError,
  groupKey,
  parseFormula,
  reduceSeries,
  reducerFor,
  type NamedQuery,
  type Point,
  type QueryFormula,
  type QueryResponse,
  type QuerySource,
  type RangeReducer,
  type SeriesResult,
} from './query';
import { formatSearchValue } from './search';

// ---------------------------------------------------------------- widgets

export const CORE_WIDGET_TYPES = ['timeseries', 'query_value', 'toplist', 'table', 'log_stream', 'monitor_summary', 'slo', 'alert_list', 'note'] as const;
export const WORKSPACE_WIDGET_TYPES = ['sql', 'plugin_datasource', 'plugin_panel'] as const;
/** Widgets that hold others in `options.widgets`. */
export const CONTAINER_WIDGET_TYPES = ['group'] as const;
export const WIDGET_TYPES = [...CORE_WIDGET_TYPES, ...WORKSPACE_WIDGET_TYPES, ...CONTAINER_WIDGET_TYPES] as const;
export type WidgetType = (typeof WIDGET_TYPES)[number];
export const isWorkspaceWidgetType = (type: WidgetType) => WORKSPACE_WIDGET_TYPES.some((kind) => kind === type);

/** Widgets whose data comes from telemetry queries (metrics, logs, spans and formulas). */
export const DATA_WIDGET_TYPES = ['timeseries', 'query_value', 'toplist', 'table'] as const;
export type DataWidgetType = (typeof DATA_WIDGET_TYPES)[number];
export const isDataWidgetType = (t: WidgetType): t is DataWidgetType => (DATA_WIDGET_TYPES as readonly string[]).includes(t);

export const GRID_COLUMNS = 12;
/** Row height and gap in CSS pixels: a widget `h` rows tall is `h * 56 - 12` px. */
export const GRID_ROW_PX = 44;
export const GRID_GAP_PX = 12;
export const MAX_WIDGET_H = 30;
/** Groups grow with the widgets in them. */
export const MAX_GROUP_H = 200;
export const maxWidgetHeight = (type: WidgetType) => (type === 'group' ? MAX_GROUP_H : MAX_WIDGET_H);
export const MAX_WIDGET_Y = 5000;

export const DASHBOARD_LIMITS = {
  widgets: 100,
  variables: 20,
  title: 200,
  description: 2000,
  tags: 20,
  widgetTitle: 200,
  note: 10_000,
  queries: 10,
  formulas: 10,
  markers: 10,
  conditionalFormats: 10,
  logColumns: 10,
} as const;

export interface WidgetLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WidgetMeta {
  label: string;
  description: string;
  minW: number;
  minH: number;
  defW: number;
  defH: number;
}

export const WIDGET_META: Record<WidgetType, WidgetMeta> = {
  timeseries: { label: 'Timeseries', description: 'Lines, areas or bars over time with formulas and markers', minW: 3, minH: 4, defW: 6, defH: 6 },
  query_value: { label: 'Query value', description: 'One big number with conditional colors and a sparkline', minW: 2, minH: 3, defW: 3, defH: 4 },
  toplist: { label: 'Top list', description: 'Ranked horizontal bars, one per group', minW: 3, minH: 4, defW: 4, defH: 6 },
  table: { label: 'Table', description: 'One row per group, one column per query or formula', minW: 4, minH: 4, defW: 6, defH: 6 },
  log_stream: { label: 'Log stream', description: 'The latest log lines matching a search', minW: 4, minH: 4, defW: 12, defH: 7 },
  monitor_summary: { label: 'Monitor summary', description: 'Monitor counts by status and the monitors themselves', minW: 3, minH: 3, defW: 6, defH: 5 },
  slo: { label: 'SLO', description: 'Attainment, error budget and burn rate of one SLO', minW: 3, minH: 3, defW: 4, defH: 4 },
  alert_list: { label: 'Alert list', description: 'Open, triggered or acknowledged alerts', minW: 3, minH: 4, defW: 6, defH: 6 },
  note: { label: 'Note', description: 'Markdown text for context, runbooks and links', minW: 2, minH: 2, defW: 4, defH: 3 },
  sql: { label: 'SQL table', description: 'A read-only Data explorer query or a shared saved query', minW: 4, minH: 5, defW: 6, defH: 7 },
  plugin_datasource: { label: 'Plugin data', description: 'A table or chart from an installed plugin', minW: 4, minH: 4, defW: 6, defH: 7 },
  plugin_panel: { label: 'Plugin panel', description: 'An interactive panel from an installed plugin', minW: 4, minH: 4, defW: 6, defH: 8 },
  group: { label: 'Group', description: 'Several widgets under one heading, or a powerpack', minW: 4, minH: 3, defW: 12, defH: 8 },
};

export const VALUE_REDUCERS = ['avg', 'sum', 'min', 'max', 'last', 'overall'] as const;
export type ValueReducer = (typeof VALUE_REDUCERS)[number];

/** Metrics are averaged over the time range; log, span and event queries give their value for all of it. */
export function defaultReducer(queries: ReadonlyArray<{ source: QuerySource }>): ValueReducer {
  return queries.every((q) => q.source === 'metrics') ? 'avg' : 'overall';
}

export const WIDGET_COLORS = ['green', 'amber', 'red', 'blue', 'gray'] as const;
export type WidgetColor = (typeof WIDGET_COLORS)[number];

export const COMPARATORS = ['>', '>=', '<', '<='] as const;
export type Comparator = (typeof COMPARATORS)[number];

export const SORT_ORDERS = ['desc', 'asc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

export const MONITOR_STATUSES = ['up', 'down', 'degraded', 'paused', 'maintenance', 'pending'] as const;
export const ALERT_LIST_STATUSES = ['open', 'triggered', 'acknowledged'] as const;

/** A query inside a widget: the seam's NamedQuery (`a`, `b`…, any source). */
export type WidgetQuery = NamedQuery;
export type WidgetFormula = QueryFormula;

export interface Marker {
  value: number;
  label?: string;
  color: WidgetColor;
}

export interface ConditionalFormat {
  comparator: Comparator;
  value: number;
  color: WidgetColor;
}

interface QueryOptions {
  queries: WidgetQuery[];
  formulas: WidgetFormula[];
}

export interface TimeseriesOptions extends QueryOptions {
  display: 'line' | 'area' | 'bars';
  stacked: boolean;
  yMin?: number;
  yMax?: number;
  unit?: string;
  legend: 'auto' | 'bottom' | 'hidden';
  markers: Marker[];
}

/**
 * Query values, top lists and tables are scalar: each query is reduced over the time range first and
 * formulas then combine the reduced values, so `b / a * 100` with `sum` is errors over hits for the
 * whole range rather than a sum of per-bucket rates.
 */
export interface QueryValueOptions extends QueryOptions {
  /** How each query is reduced over the time range (a grouped query is first combined into one series). */
  reducer: ValueReducer;
  unit?: string;
  /** Fraction digits for unitless values. */
  precision: number;
  conditionalFormats: ConditionalFormat[];
  sparkline: boolean;
}

export interface ToplistOptions extends QueryOptions {
  /** How each group of each query is reduced over the time range. */
  reducer: ValueReducer;
  limit: number;
  order: SortOrder;
  unit?: string;
}

export interface TableOptions extends QueryOptions {
  /** How each query column is reduced over the time range, unless `reducers` names one for it. */
  reducer: ValueReducer;
  /** Per-query reducers by query name (`{ c: 'avg' }`); formula columns use their queries' reduced values. */
  reducers?: Record<string, ValueReducer>;
  limit: number;
  /** `by` is a column key: a query name (`a`) or a formula key (`f1`). */
  sort: { by: string; order: SortOrder };
  /** Column headers by column key. */
  aliases: Record<string, string>;
  unit?: string;
}

export interface LogStreamOptions {
  query: string;
  /** Extra columns besides time, status and message: service, host, source, env or @attribute paths. */
  columns: string[];
  limit: number;
}

export interface MonitorSummaryOptions {
  /** Case-insensitive match on monitor name or tags. */
  query?: string;
  types?: string[];
  statuses?: string[];
  display: 'counts' | 'list' | 'both';
}

export interface SloOptions {
  sloId: string;
}

export interface AlertListOptions {
  status: (typeof ALERT_LIST_STATUSES)[number];
  serviceId?: string;
  limit: number;
}

export interface NoteOptions {
  text: string;
  align: 'left' | 'center' | 'right';
  color: 'none' | 'yellow' | 'blue' | 'green' | 'red' | 'gray';
}

export const GROUP_COLORS = ['none', 'yellow', 'blue', 'green', 'red', 'gray'] as const;

export interface GroupOptions {
  color: (typeof GROUP_COLORS)[number];
  /** The powerpack shown here. Its widgets are read when the dashboard is, so they are not stored with the group. */
  packId?: string;
  /** What the powerpack's variables stand for: a value, or `$name` for a variable of the dashboard. */
  values?: VariableValues;
  /** Only when read: null when the powerpack no longer exists. */
  packName?: string | null;
  widgets: Widget[];
}

export interface WidgetOptionsMap {
  timeseries: TimeseriesOptions;
  query_value: QueryValueOptions;
  toplist: ToplistOptions;
  table: TableOptions;
  log_stream: LogStreamOptions;
  monitor_summary: MonitorSummaryOptions;
  slo: SloOptions;
  alert_list: AlertListOptions;
  note: NoteOptions;
  sql: { sql?: string; queryId?: string; params?: Record<string, string>; limit?: number };
  plugin_datasource: { pluginId: string; datasourceId: string; query: Record<string, unknown>; maxDataPoints?: number };
  plugin_panel: { pluginId: string; panelId: string };
  group: GroupOptions;
}

export interface WidgetOf<T extends WidgetType> {
  id: string;
  type: T;
  title: string;
  layout: WidgetLayout;
  options: WidgetOptionsMap[T];
}

export type Widget = { [T in WidgetType]: WidgetOf<T> }[WidgetType];
export type DataWidget = { [T in DataWidgetType]: WidgetOf<T> }[DataWidgetType];

export const isDataWidget = (w: Widget): w is DataWidget => isDataWidgetType(w.type);

// ---------------------------------------------------------------- dashboards

export interface TemplateVariable {
  /** Referenced as `$name` in queries and titles. */
  name: string;
  /** Tag (metrics) or field (logs/spans) whose values the variable picks from. */
  tag: string;
  source: QuerySource;
  /** Metric whose tag values are offered (metrics source only). */
  metric?: string;
  /** Initial value; `*` means all values. */
  default: string;
}

export interface DashboardInput {
  title: string;
  description: string;
  tags: string[];
  /** Relative range key such as "1h" or "7d". */
  defaultRange: string;
  variables: TemplateVariable[];
  widgets: Widget[];
}

export interface DashboardAuthor {
  id: string;
  name: string;
}

export interface Dashboard extends DashboardInput {
  id: string;
  createdBy: DashboardAuthor | null;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardSummary {
  id: string;
  title: string;
  description: string;
  tags: string[];
  widgetCount: number;
  createdBy: DashboardAuthor | null;
  createdAt: string;
  updatedAt: string;
}

export interface VariableValue {
  value: string;
  /** Series (metrics) or events (logs/spans) carrying the value: a popularity hint. */
  count: number;
}

export const VARIABLE_NAME_RE = /^[a-z][a-z0-9_]{0,30}$/;
export const WIDGET_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const METRIC_NAME_RE = /^[A-Za-z][A-Za-z0-9_.]{0,199}$/;
/** The variable value meaning "every value": terms using it are dropped from queries. */
export const ALL_VALUES = '*';

const RANGE_RE = /^(\d{1,4})([mhdw])$/;
const RANGE_UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Milliseconds of a relative range key ("15m", "4h", "7d", "2w"), or null when invalid or outside 1 minute to 400 days. */
export function relativeRangeMs(key: string): number | null {
  const m = RANGE_RE.exec(key);
  if (!m) return null;
  const ms = Number(m[1]) * RANGE_UNIT_MS[m[2]!]!;
  return ms >= 60_000 && ms <= 400 * 86_400_000 ? ms : null;
}

/** A short random widget id (unique within a dashboard; callers re-roll on collision). */
export function newWidgetId(): string {
  let id = '';
  while (id.length < 8) id += Math.random().toString(36).slice(2);
  return id.slice(0, 8);
}

/** Widget ids that do not collide with `taken` (which is updated). */
export function uniqueWidgetId(taken: Set<string>): string {
  let id = newWidgetId();
  while (taken.has(id)) id = newWidgetId();
  taken.add(id);
  return id;
}

export function defaultWidgetOptions<T extends WidgetType>(type: T): WidgetOptionsMap[T] {
  const query = (): WidgetQuery[] => [{ name: 'a', source: 'metrics', query: '' }];
  const all: WidgetOptionsMap = {
    timeseries: { queries: query(), formulas: [], display: 'line', stacked: false, legend: 'auto', markers: [] },
    query_value: { queries: query(), formulas: [], reducer: 'avg', precision: 2, conditionalFormats: [], sparkline: true },
    toplist: { queries: query(), formulas: [], reducer: 'avg', limit: 10, order: 'desc' },
    table: { queries: query(), formulas: [], reducer: 'avg', reducers: {}, limit: 50, sort: { by: 'a', order: 'desc' }, aliases: {} },
    log_stream: { query: '', columns: ['service', 'host'], limit: 50 },
    monitor_summary: { display: 'both' },
    slo: { sloId: '' },
    alert_list: { status: 'open', limit: 10 },
    note: { text: '', align: 'left', color: 'none' },
    sql: { sql: '' },
    plugin_datasource: { pluginId: '', datasourceId: '', query: {} },
    plugin_panel: { pluginId: '', panelId: '' },
    group: { color: 'none', widgets: [] },
  };
  return all[type];
}

/** The queries a widget runs (empty for widgets that are not query-based). */
export function widgetQueries(w: Widget): WidgetQuery[] {
  return isDataWidget(w) ? w.options.queries : [];
}

/** Deepest nesting followed by flattenWidgets; deeper children are ignored. */
export const MAX_WIDGET_NESTING = 4;

/**
 * Every widget of a dashboard, depth first, including the children of container widgets (such as
 * groups), which hold them in `options.widgets`: the only nesting shape. Find widgets by id with it.
 */
export function flattenWidgets<W extends { options?: unknown }>(widgets: readonly W[]): W[] {
  const out: W[] = [];
  const walk = (list: readonly W[], depth: number) => {
    for (const w of list) {
      out.push(w);
      const children = (w.options as { widgets?: unknown } | null | undefined)?.widgets;
      if (Array.isArray(children) && depth < MAX_WIDGET_NESTING) walk(children as W[], depth + 1);
    }
  };
  walk(widgets, 0);
  return out;
}

/** The same widgets with every one replaced by what `change` returns, children of groups included. */
function mapWidgets(widgets: Widget[], change: (w: Widget) => Widget): Widget[] {
  return widgets.map((w) => {
    const next = change(w);
    return next.type === 'group' ? { ...next, options: { ...next.options, widgets: mapWidgets(next.options.widgets, change) } } : next;
  });
}

/** Column key of a formula in tables and sort options. */
export const formulaKey = (i: number) => `f${i + 1}`;

// ---------------------------------------------------------------- scalar widgets

/**
 * Query values, top lists and tables are scalar: they reduce each query over the time range and then
 * evaluate formulas on the reduced values (as Datadog does), so they evaluate formulas themselves.
 */
export const isScalarWidget = (w: Widget): w is WidgetOf<'query_value'> | WidgetOf<'toplist'> | WidgetOf<'table'> =>
  w.type === 'query_value' || w.type === 'toplist' || w.type === 'table';

export const formulaSeriesName = (f: { formula: string; alias?: string }) => f.alias?.trim() || f.formula.trim();

type Results = Record<string, SeriesResult[]>;

/** A widget output (a query or a formula) reduced to one value for one group. */
export interface ScalarSeries {
  group: Record<string, string>;
  label: string;
  value: number | null;
  unit?: string;
}

/** The output a single-number widget shows: its first formula, else its first visible query. */
export function primaryOutputKey(w: DataWidget): string | null {
  const i = w.options.formulas.findIndex((f) => f.formula.trim());
  if (i >= 0) return formulaKey(i);
  return w.options.queries.find((q) => !q.hidden)?.name ?? null;
}

function seriesByQuery(w: DataWidget, response: QueryResponse): Results {
  const out: Results = Object.fromEntries(w.options.queries.map((q) => [q.name, []]));
  for (const s of response.series) out[s.query]?.push(s);
  return out;
}

/** What `overall` means for a query: counts add up, a p95 is computed from the whole range, metrics are averaged. */
function rangeReducer(w: DataWidget, name: string, reducer: ValueReducer): RangeReducer {
  if (reducer !== 'overall') return reducer;
  const query = w.options.queries.find((q) => q.name === name);
  return !query || query.source === 'metrics' ? 'avg' : reducerFor(query.measure);
}

/**
 * The query a widget runs. Values also need the hidden queries that their formulas use. A query value shows one
 * number, so it measures logs, spans and events without groups: the average of each host's p95 isn't the p95.
 */
export function widgetQuery(w: DataWidget, q: WidgetQuery): WidgetQuery {
  if (!isScalarWidget(w)) return q;
  const ungrouped = w.type === 'query_value' && w.options.reducer === 'overall' && q.source !== 'metrics';
  return { ...q, hidden: false, ...(ungrouped ? { groupBy: [] } : {}) };
}

/** Combines several values the way a reducer would across groups: summed, min, max, else the mean. */
function combineValues(values: number[], reducer: RangeReducer): number | null {
  if (!values.length) return null;
  if (reducer === 'sum') return values.reduce((a, b) => a + b, 0);
  if (reducer === 'min') return Math.min(...values);
  if (reducer === 'max') return Math.max(...values);
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Merges each query's groups point by point into one ungrouped series (a query value shows one number). */
function collapseGroups(results: Results, reducerOf: (query: string) => RangeReducer): Results {
  const out: Results = {};
  for (const [name, list] of Object.entries(results)) {
    if (list.length <= 1 && (!list[0] || groupKey(list[0].group) === '*')) {
      out[name] = list;
      continue;
    }
    const byTime = new Map<number, number[]>();
    for (const s of list)
      for (const [t, v] of s.points) {
        const at = byTime.get(t) ?? [];
        if (v !== null && Number.isFinite(v)) at.push(v);
        byTime.set(t, at);
      }
    const points = [...byTime].sort((a, b) => a[0] - b[0]).map(([t, vs]): Point => [t, combineValues(vs, reducerOf(name))]);
    const whole = list.flatMap((s) => (typeof s.overall === 'number' ? [s.overall] : []));
    const unit = list.find((s) => s.unit)?.unit;
    out[name] = [{ group: {}, label: name, points, ...(whole.length ? { overall: combineValues(whole, reducerOf(name)) } : {}), ...(unit ? { unit } : {}) }];
  }
  return out;
}

/** The visible queries' results plus every formula evaluated on `results`, by output key. */
function evaluateOutputs(w: DataWidget, results: Results, seconds: CountedSeconds): { outputs: Results; error: string | null } {
  const outputs: Results = {};
  let error: string | null = null;
  for (const q of w.options.queries) if (!q.hidden) outputs[q.name] = results[q.name] ?? [];
  w.options.formulas.forEach((f, i) => {
    const text = f.formula.trim();
    if (!text) return;
    try {
      outputs[formulaKey(i)] = evaluateFormula(parseFormula(text), results, formulaSeriesName(f), seconds);
    } catch (err) {
      if (!(err instanceof FormulaError)) throw err;
      error ??= `Formula "${text}": ${err.message}`;
    }
  });
  return { outputs, error };
}

/**
 * Datadog-style scalar values: every series is reduced over the time range by its query's reducer and
 * formulas are evaluated on those values, so `errors / hits * 100` with `sum` is the error rate of the
 * whole range. With `collapse`, each query's groups are first merged into one series.
 */
export function scalarOutputs(
  w: DataWidget,
  response: QueryResponse,
  chosen: (query: string) => ValueReducer,
  collapse = false,
): { outputs: Record<string, ScalarSeries[]>; error: string | null } {
  const reducerOf = (name: string) => rangeReducer(w, name, chosen(name));
  const results = collapse ? collapseGroups(seriesByQuery(w, response), reducerOf) : seriesByQuery(w, response);
  const reduced: Results = {};
  for (const [name, list] of Object.entries(results)) reduced[name] = list.map((s): SeriesResult => ({ ...s, points: [[0, reduceSeries(s, reducerOf(name))]] }));
  // A total was counted over the whole range, an average or a highest value over one interval.
  const range = (response.to - response.from) / 1000;
  const { outputs, error } = evaluateOutputs(w, reduced, (name) => (reducerOf(name) === 'sum' || reducerOf(name) === 'overall' ? range : response.step / 1000));
  const scalars: Record<string, ScalarSeries[]> = {};
  for (const [key, list] of Object.entries(outputs))
    scalars[key] = list.map((s) => ({ group: s.group, label: s.label, value: s.points[0]?.[1] ?? null, ...(s.unit ? { unit: s.unit } : {}) }));
  return { outputs: scalars, error };
}

/** The point-by-point trend behind a query value (its sparkline): groups merged, then formulas applied. */
export function scalarTrend(w: DataWidget, response: QueryResponse, reducer: ValueReducer): Point[] | null {
  const key = primaryOutputKey(w);
  if (!key) return null;
  return evaluateOutputs(w, collapseGroups(seriesByQuery(w, response), (name) => rangeReducer(w, name, reducer)), bucketSeconds(response)).outputs[key]?.[0]?.points ?? null;
}

// ---------------------------------------------------------------- template variables

export type VariableValues = Record<string, string>;

const VAR_REF = '\\$([a-z][a-z0-9_]{0,30})(?![a-z0-9_])';
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Names of the variables a text refers to (`$env` → "env"), in order of first use. */
export function variableRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(VAR_REF, 'g'))) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** Substitutes `$name` in a title with the literal selected value (`*` included). Unknown names stay as written. */
export function applyTitleVariables(title: string, values: VariableValues): string {
  return title.replace(new RegExp(VAR_REF, 'g'), (m, name: string) => (hasOwn(values, name) ? values[name]! : m));
}

/**
 * Substitutes template variables in a query. Metric filters (`{env:$env,host:$host}`) and log/span
 * searches (`env:$env -host:$host`) get the selected value, quoted when needed; a variable set to `*`
 * removes its whole term (with its connector), and an emptied metric filter becomes `{*}`.
 */
export function applyVariables(text: string, source: QuerySource, values: VariableValues): string {
  if (!text.includes('$')) return text;
  return source === 'metrics' ? applyMetricVariables(text, values) : applySearch(text, values, SEARCH);
}

/** `{{name}}` in SQL widgets is filled by the variable of that name. */
const SQL_PARAM = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Texts of a widget that may reference `$variables`, those of its children included. */
function widgetVariableTexts(w: Widget): string[] {
  const texts = [w.title];
  if (isDataWidget(w)) for (const q of w.options.queries) texts.push(q.query);
  else if (w.type === 'log_stream') texts.push(w.options.query);
  else if (w.type === 'note') texts.push(w.options.text);
  else if (w.type === 'plugin_datasource') texts.push(...Object.values(w.options.query).filter((v): v is string => typeof v === 'string'));
  else if (w.type === 'sql' && w.options.sql) texts.push(...[...w.options.sql.matchAll(SQL_PARAM)].map((m) => `$${m[1]}`));
  else if (w.type === 'group') texts.push(...(w.options.packId ? Object.values(w.options.values ?? {}) : w.options.widgets.flatMap(widgetVariableTexts)));
  return texts;
}

/** How many widgets reference each variable. */
export function variableUsage(widgets: Widget[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of widgets) for (const name of new Set(widgetVariableTexts(w).flatMap(variableRefs))) out.set(name, (out.get(name) ?? 0) + 1);
  return out;
}

/** One widget with `text` applied to everything in it that may name a variable; its children are left alone. */
function rewriteVariables(w: Widget, text: (value: string, source: QuerySource | null) => string, param: (name: string) => string | null, fill: VariableValues = {}): Widget {
  const title = text(w.title, null);
  if (isDataWidget(w)) return { ...w, title, options: { ...w.options, queries: w.options.queries.map((q) => ({ ...q, query: text(q.query, q.source) })) } } as Widget;
  switch (w.type) {
    case 'log_stream':
      return { ...w, title, options: { ...w.options, query: text(w.options.query, 'logs') } };
    case 'note':
      return { ...w, title, options: { ...w.options, text: text(w.options.text, null) } };
    case 'plugin_datasource':
      return { ...w, title, options: { ...w.options, query: Object.fromEntries(Object.entries(w.options.query).map(([k, v]) => [k, typeof v === 'string' ? text(v, null) : v])) } };
    case 'sql': {
      const own = Object.fromEntries(Object.entries(w.options.params ?? {}).map(([k, v]) => [param(k) ?? k, v]));
      const params = { ...own, ...fill };
      const sql = w.options.sql?.replace(SQL_PARAM, (all, name: string) => (param(name) ? `{{${param(name)}}}` : all));
      return { ...w, title, options: { ...w.options, ...(sql === undefined ? {} : { sql }), ...(Object.keys(params).length ? { params } : {}) } };
    }
    default:
      return { ...w, title };
  }
}

/** Rewrites `$old` references to `$new` in widget titles, queries and notes, all at once. */
export function renameVariableRefs(widgets: Widget[], renames: Record<string, string>): Widget[] {
  const names = Object.keys(renames).filter((k) => renames[k] && renames[k] !== k);
  if (!names.length) return widgets;
  const text = (value: string) => value.replace(new RegExp(VAR_REF, 'g'), (all, name: string) => (names.includes(name) ? `$${renames[name]}` : all));
  return mapWidgets(widgets, (w) => {
    const next = rewriteVariables(w, text, (name) => (names.includes(name) ? renames[name]! : null));
    if (next.type !== 'group' || !next.options.values) return next;
    return { ...next, options: { ...next.options, values: Object.fromEntries(Object.entries(next.options.values).map(([k, v]) => [k, text(v)])) } };
  });
}

/** One widget with these variables replaced by their values for good. */
function fixVariables(w: Widget, values: VariableValues): Widget {
  const saved = w.type === 'sql' && Boolean(w.options.queryId);
  // SQL written here keeps its placeholders, under names no variable of a dashboard has.
  const param = (name: string) => (!saved && hasOwn(values, name) ? `${name}_fixed` : null);
  const used = w.type === 'sql' ? [...(w.options.sql ?? '').matchAll(SQL_PARAM)].map((m) => m[1]!).filter((name) => hasOwn(values, name)) : [];
  const fill = saved ? values : Object.fromEntries(used.map((name) => [`${name}_fixed`, values[name]!]));
  return rewriteVariables(w, (value, source) => (source ? applyVariables(value, source, values) : applyTitleVariables(value, values)), param, fill);
}

/** A query with its variables substituted. */
export function applyQueryVariables<Q extends { source: QuerySource; query: string }>(q: Q, values: VariableValues): Q {
  return { ...q, query: applyVariables(q.query, q.source, values) };
}

interface Grammar {
  commas: boolean;
  /** Characters that negate a term (`!env:x` in metric filters, `-env:x` in searches). */
  negation: string;
  /** Whether a bare `$name` (free text) is a removable term. */
  bareTerms: boolean;
  format: (value: string) => string;
}

const SEARCH_KEYWORDS = new Set(['AND', 'OR', 'NOT', 'TO']);
const SEARCH: Grammar = {
  commas: false,
  negation: '-',
  bareTerms: true,
  format: (v) => (/^[\w.\-/@*?]+$/.test(v) && !v.startsWith('-') && !SEARCH_KEYWORDS.has(v) ? v : formatSearchValue(v)),
};
const METRIC_FILTER: Grammar = { commas: true, negation: '!', bareTerms: false, format: formatTagValue };

/** Variables inside each `{…}` filter of a metric expression (`by {…}` groupings are left alone). */
function applyMetricVariables(text: string, values: VariableValues): string {
  let out = '';
  let i = 0;
  let quoted = false;
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      out += c;
      if (c === '\\' && i + 1 < text.length) out += text[++i];
      else if (c === '"') quoted = false;
      i++;
      continue;
    }
    if (c === '"') quoted = true;
    if (c === '{' && !/\bby\s*$/.test(out)) {
      const end = closingBrace(text, i + 1);
      if (end < 0) return out + text.slice(i);
      const inner = applySearch(text.slice(i + 1, end), values, METRIC_FILTER);
      out += `{${inner.trim() || '*'}}`;
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function closingBrace(text: string, from: number): number {
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '}') return i;
  }
  return -1;
}

type TokKind = 'ws' | 'open' | 'close' | 'comma' | 'quoted' | 'word';
interface Tok {
  kind: TokKind;
  text: string;
}

function tokenize(s: string, commas: boolean): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    let j = i + 1;
    let kind: TokKind;
    if (/\s/.test(c)) {
      kind = 'ws';
      while (j < s.length && /\s/.test(s[j]!)) j++;
    } else if (c === '(') kind = 'open';
    else if (c === ')') kind = 'close';
    else if (c === ',' && commas) kind = 'comma';
    else if (c === '"') {
      kind = 'quoted';
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, s.length);
    } else {
      kind = 'word';
      j = i;
      while (j < s.length) {
        const d = s[j]!;
        if (/\s/.test(d) || d === '(' || d === ')' || d === '"' || (commas && d === ',')) break;
        j += d === '\\' ? 2 : 1;
      }
      j = Math.min(j, s.length);
    }
    out.push({ kind, text: s.slice(i, j) });
    i = j;
  }
  return out;
}

const escapeQuoted = (v: string) => v.replace(/["\\]/g, '\\$&');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function applySearch(text: string, values: VariableValues, g: Grammar): string {
  const toks = tokenize(text, g.commas);
  const isAll = (name: string) => hasOwn(values, name) && values[name] === ALL_VALUES;
  const neg = `[${escapeRe(g.negation)}]?`;
  const patterns: TermPatterns = {
    termRe: new RegExp(`^${neg}[^\\s:]+:${VAR_REF}$`),
    keyRe: new RegExp(`^${neg}[^\\s:]+:$`),
    bareRe: new RegExp(`^${neg}${VAR_REF}$`),
    quotedRe: new RegExp(`^"${VAR_REF}"$`),
    bareTerms: g.bareTerms,
  };

  // Drop terms whose variable is set to `*`, one at a time (indexes shift after each removal).
  for (let guard = 0; guard < 1000; guard++) {
    const span = findAllTerm(toks, isAll, patterns);
    if (!span) break;
    removeTerm(toks, span[0], span[1]);
  }

  const whole = new RegExp(`^(${neg}(?:[^\\s:]+:)?)${VAR_REF}$`);
  const anyRef = new RegExp(VAR_REF, 'g');
  const merged = toks.filter((t, i) => t.kind !== 'ws' || toks[i - 1]?.kind !== 'ws');
  let out = '';
  merged.forEach((t, i) => {
    if (t.kind === 'ws') {
      const prev = merged[i - 1];
      const next = merged[i + 1];
      if (prev && next && prev.kind !== 'open' && next.kind !== 'close' && next.kind !== 'comma') out += ' ';
    } else if (t.kind === 'quoted') {
      out += t.text.replace(anyRef, (ref, name: string) => (hasOwn(values, name) ? escapeQuoted(values[name]!) : ref));
    } else if (t.kind === 'word') {
      const m = whole.exec(t.text);
      if (m && hasOwn(values, m[2]!)) out += m[1] + g.format(values[m[2]!]!);
      else out += t.text.replace(anyRef, (ref, name: string) => (hasOwn(values, name) ? values[name]! : ref));
    } else out += t.text;
  });
  return out;
}

interface TermPatterns {
  termRe: RegExp;
  keyRe: RegExp;
  bareRe: RegExp;
  quotedRe: RegExp;
  bareTerms: boolean;
}

/** [start, end] token indexes of the first term that a `*` variable removes, or of an emptied group. */
function findAllTerm(toks: Tok[], isAll: (name: string) => boolean, p: TermPatterns): [number, number] | null {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === 'word') {
      const term = p.termRe.exec(t.text);
      if (term) {
        if (isAll(term[1]!)) return [i, i];
        continue;
      }
      const bare = p.bareRe.exec(t.text);
      if (!bare || !isAll(bare[1]!)) continue;
      const span = inListSpan(toks, i) ?? (p.bareTerms ? ([i, i] as [number, number]) : null);
      if (span) return span;
    } else if (t.kind === 'quoted') {
      const m = p.quotedRe.exec(t.text);
      if (!m || !isAll(m[1]!)) continue;
      const prev = toks[i - 1];
      if (prev?.kind === 'word' && p.keyRe.test(prev.text)) return [i - 1, i];
      const span = inListSpan(toks, i);
      if (span) return span;
    } else if (t.kind === 'open') {
      let j = i + 1;
      while (toks[j]?.kind === 'ws') j++;
      if (toks[j]?.kind !== 'close') continue;
      const prev = toks[i - 1];
      return prev?.kind === 'word' && p.keyRe.test(prev.text) ? [i - 1, j] : [i, j];
    }
  }
  return null;
}

/** `env IN ($env, prod)` with `$env` = `*`: the whole IN term goes (any value matches). */
function inListSpan(toks: Tok[], i: number): [number, number] | null {
  let depth = 0;
  let open = -1;
  for (let k = i - 1; k >= 0; k--) {
    const kind = toks[k]!.kind;
    if (kind === 'close') depth++;
    else if (kind === 'open') {
      if (depth === 0) {
        open = k;
        break;
      }
      depth--;
    }
  }
  if (open < 0) return null;
  let k = prevSolid(toks, open);
  if (k < 0 || toks[k]!.text !== 'IN') return null;
  k = prevSolid(toks, k);
  if (k >= 0 && toks[k]!.text === 'NOT') k = prevSolid(toks, k);
  if (k < 0 || toks[k]!.kind !== 'word') return null;
  depth = 0;
  for (let j = open; j < toks.length; j++) {
    const kind = toks[j]!.kind;
    if (kind === 'open') depth++;
    else if (kind === 'close' && --depth === 0) return [k, j];
  }
  return null;
}

function prevSolid(toks: Tok[], i: number): number {
  let k = i - 1;
  while (k >= 0 && toks[k]!.kind === 'ws') k--;
  return k;
}

function nextSolid(toks: Tok[], i: number): number {
  let k = i + 1;
  while (k < toks.length && toks[k]!.kind === 'ws') k++;
  return k < toks.length ? k : -1;
}

const connector = (t: Tok | undefined): 'and' | 'or' | null =>
  !t ? null : t.kind === 'comma' || (t.kind === 'word' && t.text === 'AND') ? 'and' : t.kind === 'word' && t.text === 'OR' ? 'or' : null;

const isWord = (t: Tok | undefined, text: string) => t?.kind === 'word' && t.text === text;

/**
 * Removes a term that is now always true (tokens [start, end], plus a preceding NOT). Inside an AND
 * chain it goes with one adjacent AND/comma; as an operand of OR it makes its whole group true, so
 * the enclosing group (or the whole query) goes instead.
 */
function removeTerm(toks: Tok[], start: number, end: number) {
  for (;;) {
    const p = prevSolid(toks, start);
    if (p >= 0 && isWord(toks[p], 'NOT')) start = p;
    const before = prevSolid(toks, start);
    const after = nextSolid(toks, end);
    const tb = before >= 0 ? toks[before] : undefined;
    const ta = after >= 0 ? toks[after] : undefined;
    const cb = connector(tb);
    const ca = connector(ta);
    if (cb === 'and') start = before;
    else if (ca === 'and') end = after;
    else if ((cb || ca) && !(tb && !cb && tb.kind !== 'open') && !(ta && !ca && ta.kind !== 'close')) {
      const group = enclosingGroup(toks, start);
      if (!group) {
        toks.splice(0, toks.length);
        return;
      }
      [start, end] = group;
      continue;
    }
    break;
  }
  toks.splice(start, end - start + 1, { kind: 'ws', text: ' ' });
}

/** The parenthesised group around token `i` (with an attached `field:` prefix), or null at the top level. */
function enclosingGroup(toks: Tok[], i: number): [number, number] | null {
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const kind = toks[k]!.kind;
    if (kind === 'close') depth++;
    else if (kind === 'open' && depth-- === 0) {
      for (let j = i, d = 0; j < toks.length; j++) {
        const jk = toks[j]!.kind;
        if (jk === 'open') d++;
        else if (jk === 'close' && d-- === 0) return toks[k - 1]?.kind === 'word' && toks[k - 1]!.text.endsWith(':') ? [k - 1, j] : [k, j];
      }
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------- layout

export interface LayoutItem {
  id: string;
  layout: WidgetLayout;
}

export function layoutsOverlap(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Snaps a layout to whole cells inside the grid and the widget type's size limits. */
export function clampLayout(l: WidgetLayout, type: WidgetType): WidgetLayout {
  const meta = WIDGET_META[type];
  const w = clamp(Math.round(l.w) || meta.defW, meta.minW, GRID_COLUMNS);
  const h = clamp(Math.round(l.h) || meta.defH, meta.minH, maxWidgetHeight(type));
  return { x: clamp(Math.round(l.x) || 0, 0, GRID_COLUMNS - w), y: clamp(Math.round(l.y) || 0, 0, MAX_WIDGET_Y), w, h };
}

const byPosition = (a: WidgetLayout, b: WidgetLayout) => a.y - b.y || a.x - b.x;

/**
 * Vertical compaction: in top-to-bottom, left-to-right order each item floats up until it touches
 * an item above, and items that overlap one already placed are pushed below it. `first` wins ties.
 */
export function compactLayout<T extends LayoutItem>(items: T[], first?: string): T[] {
  const order = [...items].sort((a, b) => byPosition(a.layout, b.layout) || (a.id === first ? -1 : b.id === first ? 1 : 0));
  const placed: WidgetLayout[] = [];
  const result = new Map<string, WidgetLayout>();
  for (const item of order) {
    const l = { ...item.layout };
    while (l.y > 0 && !placed.some((p) => layoutsOverlap({ ...l, y: l.y - 1 }, p))) l.y--;
    for (let hit = placed.find((p) => layoutsOverlap(l, p)); hit; hit = placed.find((p) => layoutsOverlap(l, p))) l.y = hit.y + hit.h;
    placed.push(l);
    result.set(item.id, l);
  }
  return items.map((i) => {
    const l = result.get(i.id)!;
    return l.x === i.layout.x && l.y === i.layout.y && l.w === i.layout.w && l.h === i.layout.h ? i : { ...i, layout: l };
  });
}

/**
 * Moves or resizes one item to `target`, then resolves collisions the way a dashboard grid feels
 * natural: when moving, an item that the target covers hops above it if there is room there,
 * otherwise it (and anything it then hits) is pushed below; the result is compacted.
 */
export function moveWidget<T extends LayoutItem>(items: T[], id: string, target: WidgetLayout, opts: { resize?: boolean } = {}): T[] {
  if (!items.some((i) => i.id === id)) return items;
  const pos = new Map(items.map((i) => [i.id, i.id === id ? { ...target } : { ...i.layout }]));
  const others = items.filter((i) => i.id !== id).sort((a, b) => byPosition(a.layout, b.layout));
  const free = (l: WidgetLayout, except: string) => [...pos].every(([k, p]) => k === except || !layoutsOverlap(l, p));

  const queue = [id];
  while (queue.length) {
    const cur = queue.shift()!;
    const cl = pos.get(cur)!;
    for (const o of others) {
      if (o.id === cur) continue;
      const ol = pos.get(o.id)!;
      if (!layoutsOverlap(cl, ol)) continue;
      if (cur === id && !opts.resize) {
        const above = { ...ol, y: cl.y - ol.h };
        if (above.y >= 0 && free(above, o.id)) {
          pos.set(o.id, above);
          continue;
        }
      }
      pos.set(o.id, { ...ol, y: cl.y + cl.h });
      queue.push(o.id);
    }
  }
  return compactLayout(
    items.map((i) => ({ ...i, layout: pos.get(i.id)! })),
    id,
  );
}

/** The first free top-left-most spot for a w×h item (below everything when the grid is full). */
export function firstFreeSpot(layouts: WidgetLayout[], w: number, h: number): WidgetLayout {
  const width = Math.min(w, GRID_COLUMNS);
  const bottom = layouts.reduce((m, l) => Math.max(m, l.y + l.h), 0);
  for (let y = 0; y <= bottom; y++) {
    for (let x = 0; x + width <= GRID_COLUMNS; x++) {
      const cand = { x, y, w: width, h };
      if (!layouts.some((l) => layoutsOverlap(cand, l))) return cand;
    }
  }
  return { x: 0, y: bottom, w: width, h };
}

/** Grid height in rows. */
export const layoutBottom = (layouts: WidgetLayout[]) => layouts.reduce((m, l) => Math.max(m, l.y + l.h), 0);

// ---------------------------------------------------------------- groups and powerpacks

/** A group is as tall as its widgets, plus one row for its heading. */
export const groupHeight = (children: LayoutItem[]) => Math.max(WIDGET_META.group.minH, layoutBottom(children.map((c) => c.layout)) + 1);

/** Small enough that a dashboard made of powerpacks stays fast. */
export const MAX_POWERPACK_WIDGETS = 40;

/** Widgets saved under one name. Every group that uses a powerpack shows its widgets as they are now. */
export interface PowerpackInput {
  name: string;
  description: string;
  tags: string[];
  /** Each group that uses the powerpack says what these stand for. */
  variables: TemplateVariable[];
  widgets: Widget[];
}

export interface PowerpackSummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
  /** Types of its widgets, in order. */
  widgetTypes: WidgetType[];
  variables: TemplateVariable[];
  /** Dashboards that use it. */
  dashboardCount: number;
  createdBy: DashboardAuthor | null;
  createdAt: string;
  updatedAt: string;
}

export interface Powerpack extends PowerpackInput {
  id: string;
  createdBy: DashboardAuthor | null;
  createdAt: string;
  updatedAt: string;
  dashboards: { id: string; title: string }[];
}

/** A short text for `text`, always the same. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

function childId(groupId: string, id: string): string {
  const joined = `${groupId}-${id}`;
  return joined.length <= 32 ? joined : `${shortHash(groupId)}-${shortHash(joined)}`;
}

/** A powerpack's widgets as one group shows them, with its variables replaced by what the group says they stand for. */
export function powerpackWidgets(groupId: string, pack: Pick<PowerpackInput, 'variables' | 'widgets'>, values: VariableValues = {}): Widget[] {
  const fixed: VariableValues = {};
  const renames: Record<string, string> = {};
  for (const v of pack.variables) {
    const value = hasOwn(values, v.name) ? values[v.name]! : v.default;
    if (value.startsWith('$')) renames[v.name] = value.slice(1);
    else fixed[v.name] = value;
  }
  const widgets = mapWidgets(pack.widgets, (w) => ({ ...fixVariables(w, fixed), id: childId(groupId, w.id) }) as Widget);
  return renameVariableRefs(widgets, renames);
}

/** Puts the current widgets of each powerpack into the groups that use it. */
export function resolvePowerpacks(widgets: Widget[], packs: ReadonlyMap<string, Pick<PowerpackInput, 'name' | 'variables' | 'widgets'>>): Widget[] {
  if (!widgets.some((w) => w.type === 'group' && w.options.packId)) return widgets;
  return compactLayout(
    widgets.map((w): Widget => {
      if (w.type !== 'group' || !w.options.packId) return w;
      const pack = packs.get(w.options.packId);
      const children = pack ? powerpackWidgets(w.id, pack, w.options.values) : [];
      return { ...w, layout: { ...w.layout, h: groupHeight(children) }, options: { ...w.options, packName: pack?.name ?? null, widgets: children } };
    }),
  );
}

/**
 * What is stored: a group that uses a powerpack keeps which one and its values, never the widgets or
 * the height they give it, so a changed powerpack does not look like a changed dashboard.
 */
export function storedWidgets(widgets: Widget[]): Widget[] {
  if (!widgets.some((w) => w.type === 'group')) return widgets;
  return compactLayout(
    widgets.map((w): Widget => {
      if (w.type !== 'group') return w;
      const { packName: _, ...options } = w.options;
      return options.packId ? { ...w, layout: { ...w.layout, h: WIDGET_META.group.minH }, options: { ...options, widgets: [] } } : { ...w, options };
    }),
  );
}

/** The group with its powerpack's current widgets as its own. */
export function unlinkGroup(group: WidgetOf<'group'>, taken: Set<string>): WidgetOf<'group'> {
  return { ...group, options: { color: group.options.color, widgets: group.options.widgets.map((w) => ({ ...w, id: uniqueWidgetId(taken) })) } };
}

/** A group that shows a powerpack's widgets. */
export function linkedGroup(
  group: { id: string; title: string; layout: WidgetLayout; color: GroupOptions['color'] },
  pack: Pick<Powerpack, 'id' | 'name' | 'variables' | 'widgets'>,
  values: VariableValues,
): WidgetOf<'group'> {
  const widgets = powerpackWidgets(group.id, pack, values);
  const options: GroupOptions = { color: group.color, packId: pack.id, packName: pack.name, values, widgets };
  return { id: group.id, type: 'group', title: group.title, layout: { ...group.layout, h: groupHeight(widgets) }, options };
}

/** What a powerpack's variables stand for on a dashboard until someone chooses: the variable of the same name or tag, else the default. */
export function suggestPowerpackValues(pack: TemplateVariable[], dashboard: TemplateVariable[]): VariableValues {
  return Object.fromEntries(
    pack.map((v) => {
      const match = dashboard.find((d) => d.name === v.name) ?? dashboard.find((d) => d.tag === v.tag);
      return [v.name, match ? `$${match.name}` : v.default];
    }),
  );
}

/** Every widget that can be changed here. Those of a powerpack are changed in the powerpack. */
export const ownWidgets = (widgets: readonly Widget[]): Widget[] => widgets.flatMap((w) => (w.type === 'group' && !w.options.packId ? [w, ...w.options.widgets] : [w]));

/** The group whose own widgets include this one; null for the dashboard itself. */
export const parentGroup = (widgets: readonly Widget[], id: string): string | null =>
  widgets.find((w) => w.type === 'group' && !w.options.packId && w.options.widgets.some((c) => c.id === id))?.id ?? null;

/** The widgets directly in a group, or directly on the dashboard (null). */
export function groupContent(widgets: Widget[], groupId: string | null): Widget[] {
  if (groupId === null) return widgets;
  const group = widgets.find((w) => w.id === groupId);
  return group?.type === 'group' ? group.options.widgets : [];
}

/** The dashboard's widgets after those directly in a group (or on the dashboard, null) changed. The group's height follows them. */
export function withGroupContent(widgets: Widget[], groupId: string | null, content: Widget[]): Widget[] {
  if (groupId === null) return content;
  const group = widgets.find((w) => w.id === groupId);
  if (group?.type !== 'group') return widgets;
  const layout = { ...group.layout, h: groupHeight(content) };
  const changed: Widget = { ...group, layout, options: { ...group.options, widgets: content } };
  return moveWidget(
    widgets.map((w) => (w.id === groupId ? changed : w)),
    groupId,
    layout,
    { resize: true },
  );
}

/** Puts a changed widget in the place of the old one, or a new one at the first free spot. */
export function placeWidget(content: Widget[], widget: Widget): Widget[] {
  const layout = clampLayout(widget.layout, widget.type);
  if (content.some((w) => w.id === widget.id)) {
    return moveWidget(
      content.map((w) => (w.id === widget.id ? { ...widget, layout } : w)),
      widget.id,
      layout,
      { resize: true },
    );
  }
  const spot = firstFreeSpot(
    content.map((w) => w.layout),
    layout.w,
    layout.h,
  );
  return [...content, { ...widget, layout: spot }];
}

/** A copy with ids that aren't `taken`. */
export function copyWidget(widget: Widget, taken: Set<string>): Widget {
  const copy = { ...structuredClone(widget), id: uniqueWidgetId(taken) };
  if (copy.type !== 'group') return copy;
  return { ...copy, options: { ...copy.options, widgets: copy.options.widgets.map((w) => copyWidget(w, taken)) } };
}

/** How many columns inside a group are as wide as this many columns of the dashboard. */
export function columnsInGroup(widgets: readonly Widget[], groupId: string | null, columns: number): number {
  const group = widgets.find((w) => w.id === groupId);
  return group ? clamp(Math.round((columns * GRID_COLUMNS) / group.layout.w), 1, GRID_COLUMNS) : columns;
}

/** Moves a widget into a group, or out of its group (null). It stays about as wide as it was. */
export function moveToGroup(widgets: Widget[], id: string, groupId: string | null): Widget[] {
  const from = parentGroup(widgets, id);
  const widget = groupContent(widgets, from).find((w) => w.id === id);
  if (!widget || widget.type === 'group' || from === groupId) return widgets;
  const width = (widget.layout.w * (widgets.find((w) => w.id === from)?.layout.w ?? GRID_COLUMNS)) / GRID_COLUMNS;
  const moved = { ...widget, layout: { ...widget.layout, w: columnsInGroup(widgets, groupId, width) } };
  const rest = withGroupContent(widgets, from, compactLayout(groupContent(widgets, from).filter((w) => w.id !== id)));
  return withGroupContent(rest, groupId, placeWidget(groupContent(rest, groupId), moved));
}

/** Leaves a group's widgets where the group was. */
export function dissolveGroup(widgets: Widget[], groupId: string): Widget[] {
  const group = widgets.find((w) => w.id === groupId);
  if (group?.type !== 'group') return widgets;
  const { x, y, w } = group.layout;
  const scale = w / GRID_COLUMNS;
  const freed = group.options.widgets.map(
    (c) => ({ ...c, layout: clampLayout({ x: x + c.layout.x * scale, y: y + c.layout.y, w: c.layout.w * scale, h: c.layout.h }, c.type) }) as Widget,
  );
  return compactLayout([...widgets.filter((o) => o.id !== groupId), ...freed]);
}

/** The powerpacks used by these widgets. */
export const usedPowerpacks = (widgets: readonly Widget[]): string[] => [...new Set(widgets.flatMap((w) => (w.type === 'group' && w.options.packId ? [w.options.packId] : [])))];

// ---------------------------------------------------------------- presets

export const PRESET_IDS = ['synthetics', 'apm', 'logs', 'hosts', 'llm', 'agent'] as const;
export type PresetId = (typeof PRESET_IDS)[number];

export interface DashboardPreset {
  id: PresetId;
  title: string;
  description: string;
  build: () => DashboardInput;
}

type WidgetSpec = { [T in WidgetType]: { type: T; title: string; layout: [number, number, number, number]; options: Partial<WidgetOptionsMap[T]> } }[WidgetType];

const presetReducer = ({ type, options }: WidgetSpec) =>
  type !== 'timeseries' && 'queries' in options && options.queries ? { reducer: defaultReducer(options.queries) } : {};

/** Builds widgets with fresh ids and full default options from compact specs. */
export function buildWidgets(specs: WidgetSpec[]): Widget[] {
  const taken = new Set<string>();
  return specs.map((s) => {
    const [x, y, w, h] = s.layout;
    return { id: uniqueWidgetId(taken), type: s.type, title: s.title, layout: { x, y, w, h }, options: { ...defaultWidgetOptions(s.type), ...presetReducer(s), ...s.options } } as Widget;
  });
}

const m = (name: string, query: string, hidden?: boolean): WidgetQuery => ({ name, source: 'metrics', query, ...(hidden ? { hidden } : {}) });
const spans = (name: string, query: string, measure: WidgetQuery['measure'], groupBy?: string[], extra: Partial<WidgetQuery> = {}): WidgetQuery => ({
  name,
  source: 'spans',
  query,
  measure,
  entryOnly: true,
  ...(groupBy ? { groupBy } : {}),
  ...extra,
});
const logs = (name: string, query: string, groupBy?: string[], extra: Partial<WidgetQuery> = {}): WidgetQuery => ({
  name,
  source: 'logs',
  query,
  measure: { agg: 'count' },
  ...(groupBy ? { groupBy } : {}),
  ...extra,
});

const SVC = 'service:$service env:$env';

export const agentDashboard: DashboardPreset = {
  id: 'agent',
  title: 'Cloud operations',
  description: 'Host metrics, application logs, changes and traces across your clouds.',
  build: () => ({
    title: 'Cloud operations',
    description: 'Opsvorn Agent and OpenTelemetry signals from this organization.',
    tags: ['cloud', 'opsvorn-agent'],
    defaultRange: '1h',
    variables: [],
    widgets: buildWidgets([
      { type: 'timeseries', title: 'CPU by host', layout: [0, 0, 6, 5], options: { queries: [m('a', 'avg:system.cpu.user{opsvorn_agent:true} by {host}')] } },
      { type: 'timeseries', title: 'Log volume', layout: [6, 0, 6, 5], options: { queries: [logs('a', '', ['status'])], display: 'bars', stacked: true } },
      { type: 'timeseries', title: 'Events by kind', layout: [0, 5, 6, 5], options: { queries: [{ name: 'a', source: 'events', query: '', groupBy: ['kind'], measure: { agg: 'count' } }], display: 'bars' } },
      { type: 'timeseries', title: 'Trace latency by service', layout: [6, 5, 6, 5], options: { queries: [spans('a', '', { agg: 'p95', field: '@duration' }, ['service'], { entryOnly: false })] } },
      { type: 'log_stream', title: 'Latest errors', layout: [0, 10, 12, 6], options: { query: 'status:error', columns: ['service', 'host'], limit: 50 } },
    ]),
  }),
};

export const DASHBOARD_PRESETS: DashboardPreset[] = [
  agentDashboard,
  {
    id: 'synthetics',
    title: 'Synthetics overview',
    description: 'Monitor health, availability and check latency across every synthetic monitor.',
    build: () => ({
      title: 'Synthetics overview',
      description: 'Monitor health, availability and check latency across every synthetic monitor.',
      tags: ['synthetics'],
      defaultRange: '4h',
      variables: [{ name: 'monitor', tag: 'monitor', source: 'metrics', metric: 'synthetics.check.up', default: ALL_VALUES }],
      widgets: buildWidgets([
        { type: 'monitor_summary', title: 'Monitor status', layout: [0, 0, 8, 3], options: { display: 'counts' } },
        {
          type: 'query_value',
          title: 'Availability',
          layout: [8, 0, 4, 3],
          options: {
            queries: [m('a', 'avg:synthetics.check.up{monitor:$monitor}', true)],
            formulas: [{ formula: 'a * 100', alias: 'Availability' }],
            unit: 'percent',
            precision: 2,
            conditionalFormats: [
              { comparator: '>=', value: 99.9, color: 'green' },
              { comparator: '>=', value: 99, color: 'amber' },
              { comparator: '<', value: 99, color: 'red' },
            ],
          },
        },
        {
          type: 'timeseries',
          title: 'Check duration by monitor',
          layout: [0, 3, 8, 6],
          options: { queries: [m('a', 'avg:synthetics.check.duration{monitor:$monitor} by {monitor}')], unit: 'millisecond' },
        },
        { type: 'alert_list', title: 'Open alerts', layout: [8, 3, 4, 6], options: { status: 'open', limit: 10 } },
        { type: 'monitor_summary', title: 'Monitors', layout: [0, 9, 6, 7], options: { display: 'list' } },
        {
          type: 'toplist',
          title: 'Least available monitors',
          layout: [6, 9, 6, 7],
          options: {
            queries: [m('a', 'avg:synthetics.check.up{monitor:$monitor} by {monitor}', true)],
            formulas: [{ formula: 'a * 100', alias: 'Availability' }],
            order: 'asc',
            unit: 'percent',
          },
        },
      ]),
    }),
  },
  {
    id: 'apm',
    title: 'APM service',
    description: 'Hits, errors and latency of one service, broken down by resource.',
    build: () => ({
      title: 'APM service: $service',
      description: 'Hits, errors and latency of one service, broken down by resource.',
      tags: ['apm'],
      defaultRange: '1h',
      variables: [
        { name: 'service', tag: 'service', source: 'spans', default: ALL_VALUES },
        { name: 'env', tag: 'env', source: 'spans', default: ALL_VALUES },
      ],
      widgets: buildWidgets([
        { type: 'query_value', title: 'Requests', layout: [0, 0, 3, 3], options: { queries: [spans('a', SVC, { agg: 'count' })], reducer: 'sum', precision: 0, sparkline: true } },
        {
          type: 'query_value',
          title: 'Error rate',
          layout: [3, 0, 3, 3],
          options: {
            queries: [spans('a', SVC, { agg: 'count' }, undefined, { hidden: true }), spans('b', `${SVC} status:error`, { agg: 'count' }, undefined, { hidden: true })],
            formulas: [{ formula: 'b / a * 100', alias: 'Error rate' }],
            reducer: 'sum',
            unit: 'percent',
            conditionalFormats: [
              { comparator: '>', value: 5, color: 'red' },
              { comparator: '>', value: 1, color: 'amber' },
              { comparator: '<=', value: 1, color: 'green' },
            ],
          },
        },
        {
          type: 'query_value',
          title: 'p95 latency',
          layout: [6, 0, 3, 3],
          options: { queries: [spans('a', SVC, { agg: 'p95', field: '@duration' })], unit: 'millisecond', precision: 0 },
        },
        {
          type: 'query_value',
          title: 'Errors',
          layout: [9, 0, 3, 3],
          options: {
            queries: [spans('a', `${SVC} status:error`, { agg: 'count' })],
            reducer: 'sum',
            precision: 0,
            conditionalFormats: [
              { comparator: '>', value: 0, color: 'red' },
              { comparator: '<=', value: 0, color: 'green' },
            ],
          },
        },
        {
          type: 'timeseries',
          title: 'Hits by resource',
          layout: [0, 3, 6, 6],
          options: { queries: [spans('a', SVC, { agg: 'count' }, ['resource'], { limit: 10 })], display: 'bars', stacked: true },
        },
        {
          type: 'timeseries',
          title: 'Error rate',
          layout: [6, 3, 6, 6],
          options: {
            queries: [spans('a', SVC, { agg: 'count' }, undefined, { hidden: true }), spans('b', `${SVC} status:error`, { agg: 'count' }, undefined, { hidden: true })],
            formulas: [{ formula: 'b / a * 100', alias: 'Error rate' }],
            display: 'area',
            unit: 'percent',
            markers: [{ value: 5, label: 'SLO limit', color: 'red' }],
          },
        },
        {
          type: 'timeseries',
          title: 'p95 latency by resource',
          layout: [0, 9, 8, 6],
          options: { queries: [spans('a', SVC, { agg: 'p95', field: '@duration' }, ['resource'], { limit: 10 })], unit: 'millisecond' },
        },
        {
          type: 'toplist',
          title: 'Slowest resources (p95)',
          layout: [8, 9, 4, 6],
          options: { queries: [spans('a', SVC, { agg: 'p95', field: '@duration' }, ['resource'], { limit: 25 })], reducer: 'avg', unit: 'millisecond' },
        },
        {
          type: 'table',
          title: 'Resources',
          layout: [0, 15, 12, 7],
          options: {
            queries: [
              spans('a', SVC, { agg: 'count' }, ['resource'], { limit: 50 }),
              spans('b', `${SVC} status:error`, { agg: 'count' }, ['resource'], { limit: 50 }),
              spans('c', SVC, { agg: 'p95', field: '@duration' }, ['resource'], { limit: 50 }),
            ],
            formulas: [{ formula: 'b / a * 100', alias: 'Error %' }],
            reducer: 'sum',
            reducers: { c: 'avg' },
            sort: { by: 'a', order: 'desc' },
            aliases: { a: 'Hits', b: 'Errors', c: 'p95 (ms)', f1: 'Error %' },
          },
        },
      ]),
    }),
  },
  {
    id: 'logs',
    title: 'Logs overview',
    description: 'Log volume by status, the noisiest services and the latest errors.',
    build: () => ({
      title: 'Logs overview',
      description: 'Log volume by status, the noisiest services and the latest errors.',
      tags: ['logs'],
      defaultRange: '1h',
      variables: [
        { name: 'service', tag: 'service', source: 'logs', default: ALL_VALUES },
        { name: 'env', tag: 'env', source: 'logs', default: ALL_VALUES },
      ],
      widgets: buildWidgets([
        { type: 'timeseries', title: 'Logs by status', layout: [0, 0, 8, 6], options: { queries: [logs('a', SVC, ['status'])], display: 'bars', stacked: true } },
        { type: 'toplist', title: 'Top services', layout: [8, 0, 4, 6], options: { queries: [logs('a', SVC, ['service'], { limit: 25 })], reducer: 'sum', limit: 10 } },
        { type: 'log_stream', title: 'Latest errors', layout: [0, 6, 12, 8], options: { query: `status:error ${SVC}`, columns: ['service', 'host'], limit: 100 } },
      ]),
    }),
  },
  {
    id: 'hosts',
    title: 'Host metrics',
    description: 'CPU, memory, load and disk for every host, with the busiest hosts on top.',
    build: () => {
      const f = '{env:$env,host:$host}';
      return {
        title: 'Host metrics',
        description: 'CPU, memory, load and disk for every host, with the busiest hosts on top.',
        tags: ['infrastructure'],
        defaultRange: '1h',
        variables: [
          { name: 'env', tag: 'env', source: 'metrics', metric: 'system.cpu.user', default: ALL_VALUES },
          { name: 'host', tag: 'host', source: 'metrics', metric: 'system.cpu.user', default: ALL_VALUES },
        ],
        widgets: buildWidgets([
          {
            type: 'query_value',
            title: 'CPU (user)',
            layout: [0, 0, 3, 4],
            options: {
              queries: [m('a', `avg:system.cpu.user${f}`)],
              reducer: 'last',
              unit: 'percent',
              precision: 1,
              conditionalFormats: [
                { comparator: '>', value: 90, color: 'red' },
                { comparator: '>', value: 75, color: 'amber' },
                { comparator: '<=', value: 75, color: 'green' },
              ],
            },
          },
          {
            type: 'query_value',
            title: 'Memory used',
            layout: [3, 0, 3, 4],
            options: {
              queries: [m('a', `sum:system.mem.used${f}`, true), m('b', `sum:system.mem.total${f}`, true)],
              formulas: [{ formula: 'a / b * 100', alias: 'Memory used' }],
              reducer: 'last',
              unit: 'percent',
              precision: 1,
              conditionalFormats: [
                { comparator: '>', value: 90, color: 'red' },
                { comparator: '>', value: 80, color: 'amber' },
                { comparator: '<=', value: 80, color: 'green' },
              ],
            },
          },
          { type: 'query_value', title: 'Load (1m)', layout: [6, 0, 3, 4], options: { queries: [m('a', `avg:system.load.1${f}`)], reducer: 'last', precision: 2 } },
          {
            type: 'query_value',
            title: 'Disk used (max)',
            layout: [9, 0, 3, 4],
            options: {
              queries: [m('a', `max:system.disk.used${f}`)],
              reducer: 'last',
              unit: 'percent',
              precision: 1,
              sparkline: false,
              conditionalFormats: [
                { comparator: '>', value: 90, color: 'red' },
                { comparator: '>', value: 80, color: 'amber' },
                { comparator: '<=', value: 80, color: 'green' },
              ],
            },
          },
          { type: 'timeseries', title: 'CPU by host', layout: [0, 4, 6, 6], options: { queries: [m('a', `avg:system.cpu.user${f} by {host}`)], unit: 'percent', markers: [{ value: 90, label: 'Hot', color: 'red' }] } },
          { type: 'timeseries', title: 'Memory used by host', layout: [6, 4, 6, 6], options: { queries: [m('a', `avg:system.mem.used${f} by {host}`)], display: 'area', unit: 'byte' } },
          { type: 'timeseries', title: 'Load by host', layout: [0, 10, 6, 6], options: { queries: [m('a', `avg:system.load.1${f} by {host}`)] } },
          { type: 'timeseries', title: 'Disk used by host', layout: [6, 10, 6, 6], options: { queries: [m('a', `max:system.disk.used${f} by {host}`)], unit: 'percent', yMin: 0, yMax: 100 } },
          { type: 'toplist', title: 'Busiest hosts (CPU)', layout: [0, 16, 4, 6], options: { queries: [m('a', `avg:system.cpu.user${f} by {host}`)], unit: 'percent' } },
          {
            type: 'table',
            title: 'Hosts',
            layout: [4, 16, 8, 6],
            options: {
              queries: [m('a', `avg:system.cpu.user${f} by {host}`), m('b', `avg:system.load.1${f} by {host}`), m('c', `max:system.disk.used${f} by {host}`)],
              reducer: 'avg',
              sort: { by: 'a', order: 'desc' },
              aliases: { a: 'CPU %', b: 'Load', c: 'Disk %' },
            },
          },
        ]),
      };
    },
  },
  {
    id: 'llm',
    title: 'LLM apps',
    description: 'Spend, tokens, errors and latency of your LLM apps by app and model, from the llm.* metrics.',
    build: () => {
      const f = '{ml_app:$ml_app,env:$env}';
      return {
        title: 'LLM apps',
        description: 'Spend, tokens, errors and latency of your LLM apps by app and model, from the llm.* metrics.',
        tags: ['llm'],
        defaultRange: '4h',
        variables: [
          { name: 'ml_app', tag: 'ml_app', source: 'metrics', metric: 'llm.requests', default: ALL_VALUES },
          { name: 'env', tag: 'env', source: 'metrics', metric: 'llm.requests', default: ALL_VALUES },
        ],
        widgets: buildWidgets([
          { type: 'query_value', title: 'Spend', layout: [0, 0, 3, 3], options: { queries: [m('a', `sum:llm.cost${f}`)], reducer: 'sum', unit: 'USD', sparkline: true } },
          { type: 'query_value', title: 'Model calls', layout: [3, 0, 3, 3], options: { queries: [m('a', `sum:llm.requests${f}`)], reducer: 'sum', precision: 0, sparkline: true } },
          {
            type: 'query_value',
            title: 'Error rate',
            layout: [6, 0, 3, 3],
            options: {
              queries: [m('a', `sum:llm.errors${f}`, true), m('b', `sum:llm.requests${f}`, true)],
              formulas: [{ formula: 'a / b * 100', alias: 'Error rate' }],
              reducer: 'sum',
              unit: 'percent',
              conditionalFormats: [
                { comparator: '>', value: 5, color: 'red' },
                { comparator: '>', value: 1, color: 'amber' },
                { comparator: '<=', value: 1, color: 'green' },
              ],
            },
          },
          {
            type: 'query_value',
            title: 'Tokens',
            layout: [9, 0, 3, 3],
            options: {
              queries: [m('a', `sum:llm.tokens.input${f}`, true), m('b', `sum:llm.tokens.output${f}`, true)],
              formulas: [{ formula: 'a + b', alias: 'Tokens' }],
              reducer: 'sum',
              precision: 0,
            },
          },
          {
            type: 'timeseries',
            title: 'Spend by app',
            layout: [0, 3, 6, 6],
            options: { queries: [m('a', `sum:llm.cost${f} by {ml_app}`)], display: 'bars', stacked: true, unit: 'USD' },
          },
          { type: 'timeseries', title: 'Model calls by model', layout: [6, 3, 6, 6], options: { queries: [m('a', `sum:llm.requests${f} by {model}`)], display: 'bars', stacked: true } },
          { type: 'timeseries', title: 'p95 latency by model', layout: [0, 9, 8, 6], options: { queries: [m('a', `p95:llm.duration${f} by {model}`)], unit: 'millisecond' } },
          { type: 'toplist', title: 'Spend by model', layout: [8, 9, 4, 6], options: { queries: [m('a', `sum:llm.cost${f} by {model}`)], reducer: 'sum', unit: 'USD' } },
          {
            type: 'timeseries',
            title: 'Tokens by app',
            layout: [0, 15, 6, 6],
            options: {
              queries: [m('a', `sum:llm.tokens.input${f} by {ml_app}`, true), m('b', `sum:llm.tokens.output${f} by {ml_app}`, true)],
              formulas: [{ formula: 'a + b', alias: 'Tokens' }],
              display: 'area',
              stacked: true,
            },
          },
          {
            type: 'table',
            title: 'Apps',
            layout: [6, 15, 6, 6],
            options: {
              queries: [m('a', `sum:llm.requests${f} by {ml_app}`), m('b', `sum:llm.errors${f} by {ml_app}`), m('c', `sum:llm.cost${f} by {ml_app}`), m('d', `p95:llm.duration${f} by {ml_app}`)],
              reducer: 'sum',
              reducers: { d: 'avg' },
              sort: { by: 'c', order: 'desc' },
              aliases: { a: 'Calls', b: 'Errors', c: 'Spend ($)', d: 'p95 (ms)' },
            },
          },
        ]),
      };
    },
  },
];
