// Authoring helpers for the catalog: compact builders for metrics, dashboards (row layout),
// monitors and setup guides. Everything returns plain data that zPackDefinition validates.
import type { ValueReducer, WidgetColor } from '../../shared/dashboards';
import type { MetricKind } from '../../shared/telemetry';
import type { MeasureAgg, NamedQuery } from '../../shared/query';
import type { PackDefInput } from './model';

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type DashboardIn = Writable<NonNullable<PackDefInput['dashboards']>[number]>;
type MonitorIn = Writable<NonNullable<PackDefInput['monitors']>[number]>;
type SourceIn = Writable<NonNullable<PackDefInput['sources']>[number]>;
type LogsIn = Writable<NonNullable<PackDefInput['logs']>[number]>;
type MetricIn = Writable<NonNullable<PackDefInput['metrics']>[number]>;
type WidgetIn = DashboardIn['widgets'][number];
type VariableIn = NonNullable<DashboardIn['variables']>[number];

/** Identity, for type checking catalog files. */
export const definePack = (p: PackDefInput): PackDefInput => p;

type TileIn = Pick<PackDefInput, 'id' | 'name' | 'category' | 'description' | 'overview' | 'logo' | 'keywords' | 'links' | 'sources'> & { link: string; version?: string };

/** A catalog tile: a built-in Opsvorn feature or notification integration, opened at `link` instead of installed. */
export const defineTile = (t: TileIn): PackDefInput => ({ version: '1.0.0', ...t, kind: 'tile' });

// ---------------------------------------------------------------- metrics

type AliasIn = string | { name: string; type?: MetricKind; scale?: number; filter?: string };
export interface Aliases {
  datadog?: AliasIn;
  otel?: AliasIn;
  prometheus?: AliasIn;
}

const metricOf =
  (type: MetricKind) =>
  (name: string, unit: string | null, description: string, aliases?: Aliases, key?: boolean): MetricIn => ({
    name,
    type,
    ...(unit ? { unit } : {}),
    description,
    ...(aliases && Object.keys(aliases).length ? { aliases } : {}),
    ...(key ? { key: true } : {}),
  });

export const gauge = metricOf('gauge');
export const rate = metricOf('rate');
export const count = metricOf('count');
export const dist = metricOf('distribution');
/** Marks a metric other technologies emit too, so it never detects the pack on its own. */
export const shared = (m: MetricIn): MetricIn => ({ ...m, shared: true });

/** Alias that arrives as a counter (Prometheus / OpenTelemetry cumulative sums become per-interval counts); canonical rates and gauges read it per second. */
export const ctr = (name: string, filter?: string, scale?: number): AliasIn => ({ name, type: 'count', ...(filter ? { filter } : {}), ...(scale ? { scale } : {}) });
/** Alias that arrives as a per-second rate (Datadog Agent checks), for canonical counters. */
export const rt = (name: string, filter?: string, scale?: number): AliasIn => ({ name, type: 'rate', ...(filter ? { filter } : {}), ...(scale ? { scale } : {}) });
/** Gauge alias with an optional filter and unit scale. */
export const gg = (name: string, filter?: string, scale?: number): AliasIn => ({ name, type: 'gauge', ...(filter ? { filter } : {}), ...(scale ? { scale } : {}) });

// ---------------------------------------------------------------- queries

const LETTERS = 'abcdefghij';
/** A metrics query string, or a full named query (logs / spans / hidden). */
export type Q = string | NamedQuery;

const named = (qs: Q | Q[]): NamedQuery[] => (Array.isArray(qs) ? qs : [qs]).map((q, i) => (typeof q === 'string' ? { name: LETTERS[i]!, source: 'metrics', query: q } : q));

/** A hidden metrics query (used by a formula). */
export const hm = (name: string, query: string): NamedQuery => ({ name, source: 'metrics', query, hidden: true });

export const lq = (query: string, o: { name?: string; groupBy?: string[]; agg?: MeasureAgg; field?: string; hidden?: boolean; limit?: number } = {}): NamedQuery => ({
  name: o.name ?? 'a',
  source: 'logs',
  query,
  measure: { agg: o.agg ?? 'count', ...(o.field ? { field: o.field } : {}) },
  ...(o.groupBy ? { groupBy: o.groupBy } : {}),
  ...(o.hidden ? { hidden: true } : {}),
  ...(o.limit ? { limit: o.limit } : {}),
});

export const sq = (query: string, o: { name?: string; groupBy?: string[]; agg?: MeasureAgg; field?: string; hidden?: boolean } = {}): NamedQuery => ({
  name: o.name ?? 'a',
  source: 'spans',
  query,
  measure: { agg: o.agg ?? 'count', ...(o.field ? { field: o.field } : {}) },
  entryOnly: true,
  ...(o.groupBy ? { groupBy: o.groupBy } : {}),
  ...(o.hidden ? { hidden: true } : {}),
});

const formulasOf = (f?: string | Array<string | { formula: string; alias?: string }>) =>
  f === undefined ? undefined : (Array.isArray(f) ? f : [f]).map((x) => (typeof x === 'string' ? { formula: x } : x));

// ---------------------------------------------------------------- widgets

export interface Cell {
  type: WidgetIn['type'];
  title: string;
  w: number;
  options: Record<string, unknown>;
}

const hidden = (qs: NamedQuery[]) => qs.map((q) => ({ ...q, hidden: true }));

/** Conditional colours: `warn`/`crit` thresholds, high values bad unless `below`. */
function colors(o: { warn?: number; crit?: number; below?: boolean }) {
  if (o.warn === undefined && o.crit === undefined) return undefined;
  const out: Array<{ comparator: '>' | '>=' | '<' | '<='; value: number; color: WidgetColor }> = [];
  if (o.below) {
    if (o.crit !== undefined) out.push({ comparator: '<', value: o.crit, color: 'red' });
    if (o.warn !== undefined) out.push({ comparator: '<', value: o.warn, color: 'amber' });
    out.push({ comparator: '>=', value: o.warn ?? o.crit!, color: 'green' });
  } else {
    if (o.crit !== undefined) out.push({ comparator: '>=', value: o.crit, color: 'red' });
    if (o.warn !== undefined) out.push({ comparator: '>=', value: o.warn, color: 'amber' });
    out.push({ comparator: '<', value: o.warn ?? o.crit!, color: 'green' });
  }
  return out;
}

/** Query value: one big number (with an optional formula over hidden queries). */
export function qv(
  title: string,
  q: Q | Q[],
  o: { unit?: string; reducer?: ValueReducer; precision?: number; formula?: string; warn?: number; crit?: number; below?: boolean; sparkline?: boolean; w?: number } = {},
): Cell {
  const queries = named(q);
  return {
    type: 'query_value',
    title,
    w: o.w ?? 3,
    options: {
      queries: o.formula ? hidden(queries) : queries,
      ...(o.formula ? { formulas: [{ formula: o.formula, alias: title }] } : {}),
      reducer: o.reducer ?? 'avg',
      ...(o.unit ? { unit: o.unit } : {}),
      precision: o.precision ?? (o.unit === 'percent' ? 1 : 0),
      sparkline: o.sparkline ?? true,
      ...(colors(o) ? { conditionalFormats: colors(o) } : {}),
    },
  };
}

/** Timeseries. */
export function ts(
  title: string,
  q: Q | Q[],
  o: {
    unit?: string;
    display?: 'line' | 'area' | 'bars';
    stacked?: boolean;
    formulas?: string | Array<string | { formula: string; alias?: string }>;
    w?: number;
    markers?: Array<{ value: number; label?: string; color: WidgetColor }>;
  } = {},
): Cell {
  const queries = named(q);
  const formulas = formulasOf(o.formulas);
  return {
    type: 'timeseries',
    title,
    w: o.w ?? 6,
    options: {
      queries: formulas ? hidden(queries) : queries,
      ...(formulas ? { formulas } : {}),
      display: o.display ?? 'line',
      stacked: o.stacked ?? (o.display === 'area' || o.display === 'bars'),
      ...(o.unit ? { unit: o.unit } : {}),
      ...(o.markers ? { markers: o.markers } : {}),
    },
  };
}

/** Top list: ranked bars, one per group. */
export function top(
  title: string,
  q: Q | Q[],
  o: { unit?: string; reducer?: ValueReducer; limit?: number; order?: 'asc' | 'desc'; formula?: string; w?: number } = {},
): Cell {
  const queries = named(q);
  return {
    type: 'toplist',
    title,
    w: o.w ?? 4,
    options: {
      queries: o.formula ? hidden(queries) : queries,
      ...(o.formula ? { formulas: [{ formula: o.formula, alias: title }] } : {}),
      reducer: o.reducer ?? 'avg',
      limit: o.limit ?? 10,
      order: o.order ?? 'desc',
      ...(o.unit ? { unit: o.unit } : {}),
    },
  };
}

/** Table: one row per group, one column per query (aliases name the columns). */
export function table(
  title: string,
  q: Q[],
  o: { aliases?: string[]; unit?: string; reducer?: ValueReducer; reducers?: ValueReducer[]; limit?: number; w?: number; sortBy?: string } = {},
): Cell {
  const queries = named(q);
  const aliases = o.aliases ? Object.fromEntries(o.aliases.map((a, i) => [queries[i]!.name, a])) : undefined;
  const reducers = o.reducers ? Object.fromEntries(o.reducers.map((r, i) => [queries[i]!.name, r])) : undefined;
  return {
    type: 'table',
    title,
    w: o.w ?? 6,
    options: {
      queries,
      reducer: o.reducer ?? 'avg',
      ...(reducers ? { reducers } : {}),
      limit: o.limit ?? 20,
      sort: { by: o.sortBy ?? queries[0]!.name, order: 'desc' },
      ...(aliases ? { aliases } : {}),
      ...(o.unit ? { unit: o.unit } : {}),
    },
  };
}

export const note = (text: string, o: { w?: number; title?: string; color?: 'none' | 'yellow' | 'blue' | 'green' | 'red' | 'gray' } = {}): Cell => ({
  type: 'note',
  title: o.title ?? '',
  w: o.w ?? 3,
  options: { text, align: 'left', color: o.color ?? 'none' },
});

const LOG_FIELDS = new Set(['service', 'host', 'source', 'env', 'traceId', 'spanId']);
const LOG_FIXED = new Set(['time', 'timestamp', 'status', 'message']);

/** Log stream; columns are log fields or attribute paths (`@` is added), time, status and message are always shown. */
export const logStream = (query: string, o: { title?: string; columns?: string[]; w?: number; limit?: number } = {}): Cell => ({
  type: 'log_stream',
  title: o.title ?? 'Logs',
  w: o.w ?? 12,
  options: {
    query,
    columns: (o.columns ?? ['host', 'service']).filter((c) => !LOG_FIXED.has(c)).map((c) => (c.startsWith('@') || LOG_FIELDS.has(c) ? c : `@${c}`)),
    limit: o.limit ?? 50,
  },
});

/** The pack's monitors (they carry the tag pack:<id>). */
export const monitorSummary = (packId: string, o: { w?: number; display?: 'counts' | 'list' | 'both' } = {}): Cell => ({
  type: 'monitor_summary',
  title: 'Monitors',
  w: o.w ?? 6,
  options: { query: `pack:${packId}`, display: o.display ?? 'both' },
});

export const alertList = (o: { w?: number; title?: string } = {}): Cell => ({
  type: 'alert_list',
  title: o.title ?? 'Open alerts',
  w: o.w ?? 6,
  options: { status: 'open', limit: 10 },
});

export interface Row {
  h: number;
  cells: Cell[];
}

export const row = (h: number, ...cells: Cell[]): Row => ({ h, cells });

/** Lays rows out top to bottom; a row's cells sit left to right (their widths must fit in 12 columns). */
export function grid(rows: Row[]): WidgetIn[] {
  const out: WidgetIn[] = [];
  let y = 0;
  for (const r of rows) {
    let x = 0;
    for (const c of r.cells) {
      if (x + c.w > 12) throw new Error(`Row at y=${y} is wider than 12 columns ("${c.title}")`);
      out.push({ type: c.type, title: c.title, layout: [x, y, c.w, r.h], options: c.options });
      x += c.w;
    }
    y += r.h;
  }
  return out;
}

export type VarIn = string | { name: string; tag?: string; source?: 'metrics' | 'logs' | 'spans'; metric?: string; default?: string };

/** A dashboard. Variables are shorthand names (tag = name) whose values come from `varMetric`. */
export function board(o: { key?: string; title: string; description: string; range?: string; vars?: VarIn[]; varMetric?: string; rows: Row[] }): DashboardIn {
  const variables: VariableIn[] = (o.vars ?? []).map((v) => {
    const x = typeof v === 'string' ? { name: v } : v;
    const source = x.source ?? 'metrics';
    const metric = x.metric ?? (source === 'metrics' ? o.varMetric : undefined);
    return { name: x.name, tag: x.tag ?? x.name, source, ...(metric ? { metric } : {}), default: x.default ?? '*' };
  });
  return {
    key: o.key ?? 'overview',
    title: o.title,
    description: o.description,
    defaultRange: o.range ?? '4h',
    variables,
    widgets: grid(o.rows),
  };
}

// ---------------------------------------------------------------- monitors

/** A metric monitor on one query: alert when the window's aggregate crosses `critical`. */
export function metricMonitor(
  key: string,
  name: string,
  query: string,
  o: {
    critical: number;
    warning?: number;
    comparator?: '>' | '>=' | '<' | '<=';
    window?: number;
    aggregation?: 'avg' | 'sum' | 'min' | 'max' | 'last' | 'count';
    severity?: 'critical' | 'high' | 'warning' | 'info';
    description?: string;
    message?: string;
    multiAlert?: boolean;
    recommended?: boolean;
    noData?: { action: 'ignore' | 'alert' | 'warn' | 'resolve' | 'last'; afterSeconds: number };
  },
): MonitorIn {
  return {
    key,
    name,
    type: 'metric',
    query,
    critical: o.critical,
    ...(o.warning !== undefined ? { warning: o.warning } : {}),
    comparator: o.comparator ?? '>',
    window: o.window ?? 300,
    ...(o.aggregation ? { aggregation: o.aggregation } : {}),
    severity: o.severity ?? 'warning',
    description: o.description ?? '',
    message: o.message ?? '',
    multiAlert: o.multiAlert ?? false,
    recommended: o.recommended ?? true,
    ...(o.noData ? { noData: o.noData } : {}),
  };
}

/** A metric monitor on a formula over several queries, e.g. "a / b * 100". */
export function formulaMonitor(
  key: string,
  name: string,
  queries: string[],
  formula: string,
  o: Omit<Parameters<typeof metricMonitor>[3], never>,
): MonitorIn {
  const m = metricMonitor(key, name, '', o);
  delete m.query;
  return { ...m, queries: queries.map((query, i) => ({ name: LETTERS[i]!, query })), formula };
}

/** A log monitor: count (or measure) of matching logs over the window. */
export function logMonitor(
  key: string,
  name: string,
  query: string,
  o: {
    critical: number;
    warning?: number;
    comparator?: '>' | '>=' | '<' | '<=';
    window?: number;
    groupBy?: string[];
    severity?: 'critical' | 'high' | 'warning' | 'info';
    description?: string;
    message?: string;
    multiAlert?: boolean;
    recommended?: boolean;
  },
): MonitorIn {
  return {
    key,
    name,
    type: 'log',
    query,
    measure: { agg: 'count' },
    ...(o.groupBy ? { groupBy: o.groupBy } : {}),
    critical: o.critical,
    ...(o.warning !== undefined ? { warning: o.warning } : {}),
    comparator: o.comparator ?? '>',
    window: o.window ?? 300,
    aggregation: 'sum',
    severity: o.severity ?? 'warning',
    description: o.description ?? '',
    message: o.message ?? '',
    multiAlert: o.multiAlert ?? Boolean(o.groupBy?.length),
    recommended: o.recommended ?? true,
  };
}

/** An APM monitor over spans, e.g. p95 latency or error count of a service. */
export function apmMonitor(
  key: string,
  name: string,
  query: string,
  o: {
    agg?: MeasureAgg;
    field?: string;
    critical: number;
    warning?: number;
    comparator?: '>' | '>=' | '<' | '<=';
    window?: number;
    groupBy?: string[];
    aggregation?: 'avg' | 'sum' | 'min' | 'max' | 'last';
    severity?: 'critical' | 'high' | 'warning' | 'info';
    description?: string;
    message?: string;
    recommended?: boolean;
  },
): MonitorIn {
  return {
    key,
    name,
    type: 'apm',
    query,
    measure: { agg: o.agg ?? 'count', ...(o.field ? { field: o.field } : {}) },
    ...(o.groupBy ? { groupBy: o.groupBy } : {}),
    critical: o.critical,
    ...(o.warning !== undefined ? { warning: o.warning } : {}),
    comparator: o.comparator ?? '>',
    window: o.window ?? 300,
    aggregation: o.aggregation ?? (o.agg && o.agg !== 'count' ? 'avg' : 'sum'),
    severity: o.severity ?? 'warning',
    description: o.description ?? '',
    message: o.message ?? '',
    multiAlert: Boolean(o.groupBy?.length),
    recommended: o.recommended ?? true,
  };
}

/** Alert / warning / recovery / no-data text, plus a troubleshooting hint shown while it fires. */
export const msg = (alert: string, hint?: string): string =>
  [
    `{{#is_alert}}${alert} Current value: {{value}} ({{comparator}} {{threshold}} over {{window}}).{{/is_alert}}`,
    `{{#is_warning}}${alert} Current value: {{value}} (warning at {{warn_threshold}}).{{/is_warning}}`,
    '{{#is_recovery}}{{monitor.name}} recovered: {{value}}.{{/is_recovery}}',
    '{{#is_no_data}}{{monitor.name}} has had no data over the last {{window}}.{{/is_no_data}}',
    ...(hint ? [`{{^is_recovery}}\n${hint}\n{{/is_recovery}}`] : []),
  ].join('\n');

// ---------------------------------------------------------------- setup guides

/** The otlphttp/opsvorn exporter block, for custom Collector snippets. */
export const OTLP_EXPORTER = `exporters:
  otlphttp/opsvorn:
    endpoint: {{baseUrl}}
    headers:
      Authorization: "Bearer {{ingestKey}}"
    compression: gzip`;

const indent = (text: string, n: number) =>
  text
    .split('\n')
    .map((l) => (l ? ' '.repeat(n) + l : l))
    .join('\n');

/** OpenTelemetry Collector receiver → Opsvorn OTLP exporter. */
export function otelGuide(o: { receiver: string; config: string; signal?: 'metrics' | 'logs' | 'traces'; intro?: string; extra?: string; title?: string }): SourceIn {
  const signal = o.signal ?? 'metrics';
  const recvName = o.receiver;
  return {
    kind: 'otel-collector',
    title: o.title ?? `OpenTelemetry Collector (${recvName.split('/')[0]} receiver)`,
    scheme: signal === 'metrics' ? 'otel' : undefined,
    steps: [
      {
        title: `Configure the ${recvName.split('/')[0]} receiver`,
        body:
          o.intro ??
          `Use the contrib distribution (otel/opentelemetry-collector-contrib), which ships the ${recvName.split('/')[0]} receiver. Opsvorn turns cumulative counters into per-interval deltas, so no extra processors are needed.`,
        snippet: {
          language: 'yaml',
          code: `receivers:
${indent(`${recvName}:\n${indent(o.config, 2)}`, 2)}

processors:
  batch: {}
  resourcedetection:
    detectors: [env, system]

${OTLP_EXPORTER}

service:
  pipelines:
    ${signal}:
      receivers: [${recvName}]
      processors: [resourcedetection, batch]
      exporters: [otlphttp/opsvorn]`,
        },
      },
      ...(o.extra ? [{ title: 'Notes', body: o.extra }] : []),
    ],
  };
}

/** A Prometheus exporter, read by the Opsvorn Agent on its machine or forwarded with remote_write. */
export function promGuide(o: { exporter: string; port: number; job: string; run?: string; intro?: string; path?: string; host?: string }): SourceIn {
  const target = `${o.host ?? `${o.job}-exporter`}:${o.port}`;
  return {
    kind: 'prometheus',
    title: `Prometheus (${o.exporter})`,
    scheme: 'prometheus',
    steps: [
      {
        title: `Run ${o.exporter}`,
        body: o.intro ?? `${o.exporter} exposes metrics on :${o.port}${o.path ?? '/metrics'}.`,
        ...(o.run ? { snippet: { language: 'bash', code: o.run } } : {}),
      },
      {
        title: 'Read it with the Opsvorn Agent',
        body: [
          `No Prometheus server needed: the agent on the same machine reads the endpoint every 30 seconds and also reports the machine itself. If the agent already reads other endpoints, add them to the list, separated by commas, because it replaces the earlier one.`,
          'Settings you leave out stay as they are. If the endpoint is reachable from the internet, a [scrape target](/data-sources/scrape) works without an agent.',
        ].join('\n\n'),
        snippet: {
          language: 'bash',
          code: `curl -fsSL {{baseUrl}}/install/agent.sh | sudo env \\
  OPSVORN_URL={{baseUrl}} \\
  OPSVORN_INGEST_KEY={{ingestKey}} \\
  OPSVORN_SCRAPE='${o.job}=http://127.0.0.1:${o.port}${o.path ?? '/metrics'}' \\
  sh`,
        },
      },
      {
        title: 'Or forward from Prometheus',
        body: 'Already running Prometheus? Keep the scrape job and add Opsvorn as a remote_write destination.',
        snippet: {
          language: 'yaml',
          code: `scrape_configs:
  - job_name: ${o.job}
    static_configs:
      - targets: ['${target}']

remote_write:
  - url: {{baseUrl}}/api/v1/prom/write
    authorization:
      credentials: {{ingestKey}}`,
        },
      },
    ],
  };
}

/** The datadog.yaml step that points an Agent at Opsvorn, for custom guides. */
export const DD_AGENT_STEP = {
  title: 'Point the Agent at Opsvorn',
  body: 'In datadog.yaml, use an Opsvorn ingest key as the API key and Opsvorn as the intake. Existing checks keep working unchanged.',
  snippet: {
    language: 'yaml',
    code: `api_key: {{ingestKey}}
dd_url: {{baseUrl}}
serializer_compressor_kind: zlib
logs_enabled: true
logs_config:
  force_use_http: true
  logs_dd_url: {{intakeHost}}:{{intakePort}}
  logs_no_ssl: {{logsNoSsl}}`,
  },
};

/** A Datadog Agent check (conf.d/<check>.d/conf.yaml) reporting to Opsvorn. */
export function ddGuide(o: { check: string; config: string; logs?: string; intro?: string }): SourceIn {
  return {
    kind: 'datadog-agent',
    title: `Datadog Agent (${o.check} check)`,
    scheme: 'datadog',
    steps: [
      DD_AGENT_STEP,
      {
        title: `Enable the ${o.check} check`,
        body: o.intro ?? `Create conf.d/${o.check}.d/conf.yaml and restart the Agent.`,
        snippet: { language: 'yaml', code: o.config + (o.logs ? `\n\nlogs:\n${indent(o.logs, 2)}` : '') },
      },
    ],
  };
}

/** A Datadog tracing library with runtime metrics on, reporting through the Agent's DogStatsD. */
export function tracerGuide(o: { library: string; run: string; intro?: string }): SourceIn {
  return {
    kind: 'datadog-agent',
    title: `Datadog tracer (${o.library})`,
    scheme: 'datadog',
    steps: [
      DD_AGENT_STEP,
      {
        title: 'Turn on runtime metrics in the tracer',
        body: o.intro ?? `${o.library} sends runtime metrics to the Agent's DogStatsD port (8125) when DD_RUNTIME_METRICS_ENABLED is set. In containers, set dogstatsd_non_local_traffic: true on the Agent.`,
        snippet: { language: 'bash', code: `DD_RUNTIME_METRICS_ENABLED=true DD_SERVICE=checkout DD_ENV=prod DD_AGENT_HOST=localhost \\\n  ${o.run}` },
      },
    ],
  };
}

interface LogFilesIn {
  source: string;
  paths: string[];
  service?: string;
  multiline?: string;
}

/** The Opsvorn Agent on a Linux host. It reports the host's system.* metrics, and collects the log files or the journal that a pack reads. */
export function agentGuide(o: { logs?: LogFilesIn; journal?: boolean; intro?: string; scheme?: SourceIn['scheme'] } = {}): SourceIn {
  const { source, service = source, paths = [] } = o.logs ?? {};
  const name = service === source ? source : `${service}:${source}`;
  const command = [
    'curl -fsSL {{baseUrl}}/install/agent.sh | sudo env',
    'OPSVORN_URL={{baseUrl}}',
    'OPSVORN_INGEST_KEY={{ingestKey}}',
    ...(paths.length ? [`OPSVORN_LOG_FILES='${paths.map((p) => `${name}=${p}`).join(',')}'`] : []),
    ...(o.journal ? ['OPSVORN_JOURNAL=true'] : []),
    'sh',
  ];
  return {
    kind: 'opsvorn-agent',
    title: paths.length && !o.scheme ? 'Opsvorn Agent (log files)' : o.journal ? 'Opsvorn Agent (journal)' : 'Opsvorn Agent',
    scheme: o.scheme,
    steps: [
      {
        title: 'Install the agent on each host',
        body: [
          o.intro ?? 'The agent reports CPU, memory, load, disks and network of the machine every 15 seconds.',
          paths.length > 0 &&
            `It sends new lines of the log files below. Change the paths if yours are elsewhere${service === 'checkout' ? ', and checkout to the name of your service' : ''}. If the agent already collects other files on this host, add them to the list, which replaces the earlier one.`,
          'Settings you leave out stay as they are. The [Opsvorn Agent page](/agent) has more of them, and Windows and macOS.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        snippet: { language: 'bash', code: command.map((part, i) => (i ? `  ${part}` : part)).join(' \\\n') },
      },
    ],
  };
}

/** OpenTelemetry SDK / auto-instrumentation in the application, exporting OTLP straight to Opsvorn. */
export function sdkGuide(o: {
  runtime: string;
  install: { language: string; code: string };
  run?: { language: string; code: string };
  intro?: string;
  extra?: string;
}): SourceIn {
  return {
    kind: 'sdk',
    title: `OpenTelemetry SDK (${o.runtime})`,
    scheme: 'otel',
    steps: [
      {
        title: 'Add OpenTelemetry to the application',
        body: o.intro ?? `Runtime metrics come with the ${o.runtime} auto-instrumentation alongside traces and logs.`,
        snippet: o.install,
      },
      {
        title: 'Point the exporter at Opsvorn',
        body: 'Every OpenTelemetry SDK reads these variables. Set service.name per service and deployment.environment.name per environment so the pack can filter by them.',
        snippet: {
          language: 'bash',
          code: `OTEL_EXPORTER_OTLP_ENDPOINT={{baseUrl}}
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer {{ingestKey}}"
OTEL_SERVICE_NAME=checkout
OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=prod
OTEL_METRIC_EXPORT_INTERVAL=15000`,
        },
      },
      ...(o.run ? [{ title: 'Start the application', snippet: o.run }] : []),
      ...(o.extra ? [{ title: 'Notes', body: o.extra }] : []),
    ],
  };
}

/** Log files, sent by the Opsvorn Agent or an OpenTelemetry Collector. Both tag the lines with `source`. */
export function fileLogsGuides(o: LogFilesIn): SourceIn[] {
  // The agent is installed on Linux hosts; the logs of Kubernetes pods come from the cluster's collector.
  const paths = o.paths.filter((p) => p.startsWith('/') && !/^\/var\/log\/(pods|containers)\//.test(p));
  const intro = 'One command installs the agent. It also reports CPU, memory, disks and network of the machine.';
  const windows = o.paths.filter((p) => /^[A-Z]:\\/.test(p));
  return [
    ...(paths.length ? [agentGuide({ logs: { ...o, paths }, intro })] : []),
    ...(windows.length ? [windowsAgentGuide(`Name them ${o.source} and add these log files:`, windows)] : []),
    filelogGuide(o),
  ];
}

/** The page of the agent writes the PowerShell commands, because they contain the settings. */
export function windowsAgentGuide(body: string, paths: string[] = [], scheme?: SourceIn['scheme']): SourceIn {
  return {
    kind: 'opsvorn-agent',
    title: paths.length ? 'Opsvorn Agent (log files)' : 'Opsvorn Agent',
    scheme,
    steps: [
      {
        title: 'Install the agent on each host',
        body: `Open the [Opsvorn Agent page](/agent), choose Windows and run the commands it shows in PowerShell as administrator. The host needs Node.js 20 or later. The agent reports CPU, memory, disks and network every 15 seconds, and can collect log files.\n\n${body}`,
        snippet: paths.length ? { language: 'text', code: paths.join('\n') } : undefined,
      },
    ],
  };
}

/** Ship log files with the OpenTelemetry Collector's filelog receiver. */
export function filelogGuide(o: LogFilesIn): SourceIn {
  return {
    kind: 'logs',
    title: 'Log files (OpenTelemetry filelog)',
    steps: [
      {
        title: 'Tail the log files',
        body: `The "source: ${o.source}" attribute routes the lines through this pack's log pipeline.`,
        snippet: {
          language: 'yaml',
          code: `receivers:
  filelog/${o.source}:
    include: [${o.paths.join(', ')}]
    start_at: end${o.multiline ? `\n    multiline:\n      line_start_pattern: '${o.multiline}'` : ''}
    attributes:
      source: ${o.source}${o.service ? `\n    resource:\n      service.name: ${o.service}` : ''}

${OTLP_EXPORTER}

service:
  pipelines:
    logs:
      receivers: [filelog/${o.source}]
      exporters: [otlphttp/opsvorn]`,
        },
      },
    ],
  };
}

/** A cloud provider integration (Data sources → Cloud → <provider>). */
export function cloudGuide(o: { provider: 'aws' | 'gcp' | 'azure'; service: string; namespace: string; extra?: string }): SourceIn {
  const label = o.provider === 'aws' ? 'AWS' : o.provider === 'gcp' ? 'Google Cloud' : 'Azure';
  const how =
    o.provider === 'aws'
      ? `Open [Data sources → Cloud → AWS](/data-sources/cloud/aws) and create a CloudWatch Metric Stream to Opsvorn's Firehose endpoint. Include the ${o.namespace} namespace, or stream every namespace.`
      : o.provider === 'gcp'
        ? `Open [Data sources → Cloud → Google Cloud](/data-sources/cloud/gcp) and connect the project. Opsvorn collects Cloud Monitoring metrics for ${o.namespace}.`
        : `Open [Data sources → Cloud → Azure](/data-sources/cloud/azure) and connect the subscription. Opsvorn collects Azure Monitor platform metrics for ${o.namespace}.`;
  return {
    kind: 'cloud',
    title: `${label} integration`,
    scheme: 'datadog',
    steps: [
      { title: `Connect ${label}`, body: how },
      ...(o.extra ? [{ title: `Collect ${o.service} data`, body: o.extra }] : []),
    ],
  };
}

/** A pipeline whose samples are raw lines tagged with the pack's source. */
export const logsDef = (o: LogsIn): LogsIn => o;

/** Grok helper: a pipeline that parses `rules`, remaps status from `statusField` and the date from `dateField`. */
export function grokPipeline(rules: string[], o: { patterns?: Record<string, string>; status?: string[]; date?: string[]; extra?: Array<Record<string, unknown>> } = {}): Array<Record<string, unknown>> {
  return [
    { type: 'grok', name: 'Parse', rules, ...(o.patterns ? { patterns: o.patterns } : {}) },
    ...(o.status ? [{ type: 'status_remapper', name: 'Status', sources: o.status }] : []),
    ...(o.date ? [{ type: 'date_remapper', name: 'Timestamp', sources: o.date }] : []),
    ...(o.extra ?? []),
  ];
}
