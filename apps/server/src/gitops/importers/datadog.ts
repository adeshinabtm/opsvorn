// Converts Datadog monitor definitions (the JSON returned by GET /api/v1/monitor, a single monitor,
// or `{ "monitors": [...] }`) into Vigil monitors. Metric, log, APM (trace analytics), error
// tracking and composite monitors are converted, including anomaly, forecast, outlier and change
// detection. Every converted config is validated; monitors that cannot be expressed are skipped
// with a note that includes the original query. `@notification` handles become channel
// references through `channelMap`, or a `vigil.dev/todo` annotation when no mapping is given.
import { tryParseMetricExpression } from '../../shared/metrics-query';
import type { MonitorType } from '../../shared/types';
import { clamp, cleanTags, ImportBuilder, num, specProblem, str, type ImportResult } from './common';

type Json = Record<string, any>;

export interface DatadogOptions {
  /** Datadog notification handle (without "@", e.g. "slack-ops") → Vigil NotificationChannel name. */
  channelMap?: Record<string, string>;
}

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, mo: 2_592_000 };
const MIN_WINDOW = 60;
const MAX_WINDOW = 2 * 86_400;
const PRIORITY_SEVERITY: Record<number, string> = { 1: 'critical', 2: 'high', 3: 'warning', 4: 'info', 5: 'info' };
const LOG_AGGS: Record<string, string> = {
  count: 'count',
  cardinality: 'cardinality',
  sum: 'sum',
  avg: 'avg',
  min: 'min',
  max: 'max',
  median: 'p50',
  pc75: 'p75',
  pc90: 'p90',
  pc95: 'p95',
  pc98: 'p99',
  pc99: 'p99',
};
const KNOWN_SECTIONS = new Set(['is_alert', 'is_warning', 'is_recovery', 'is_no_data']);
const KNOWN_VARS = new Set(['value', 'threshold', 'warn_threshold', 'comparator', 'last_triggered_at', 'monitor.name', 'monitor.url', 'group', 'window']);

class Unsupported extends Error {}

/** "5m", "last_5m", "next_1w", "1h" → seconds. */
function duration(text: string): number | null {
  const m = /^(?:last_|next_)?(\d+)(mo|[smhdw])$/.exec(text.trim().replace(/^['"]|['"]$/g, ''));
  return m ? Number(m[1]) * UNIT_SECONDS[m[2]!]! : null;
}

/** Splits on `sep` outside parentheses, braces, brackets and quotes. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\') cur += text[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ('({['.includes(ch)) depth++;
    else if (')}]'.includes(ch)) depth--;
    if (depth === 0 && text.startsWith(sep, i)) {
      out.push(cur);
      cur = '';
      i += sep.length - 1;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** `name(args)` when the whole text is one call, or null. */
function call(text: string): { name: string; args: string[] } | null {
  const t = text.trim();
  const m = /^([A-Za-z_][\w-]*)\s*\(/.exec(t);
  if (!m || !t.endsWith(')')) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = m[0].length - 1; i < t.length; i++) {
    const ch = t[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
      if (depth === 0 && i !== t.length - 1) return null;
    }
  }
  const inner = t.slice(m[0].length, -1);
  return { name: m[1]!, args: inner.trim() ? splitTop(inner, ',').map((a) => a.trim()) : [] };
}

const unquote = (s: string | undefined) => {
  const t = (s ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    try {
      return t.startsWith('"') ? (JSON.parse(t) as string) : t.slice(1, -1);
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
};

/** Splits "head <comparator> <threshold>". */
function splitComparison(query: string): { expr: string; comparator: string; value: number } {
  const m = /^([\s\S]*?)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*$/i.exec(query.trim());
  if (!m) throw new Unsupported('the query has no "<comparator> <threshold>" suffix');
  if (m[2] === '==' || m[2] === '!=') throw new Unsupported(`the ${m[2]} comparator is not supported (use >, >=, < or <=)`);
  return { expr: m[1]!, comparator: m[2]!, value: Number(m[3]) };
}

function windowSeconds(seconds: number | null, todos: string[], what = 'evaluation window'): number {
  if (seconds === null) throw new Unsupported(`the ${what} could not be read`);
  const w = clamp(seconds, MIN_WINDOW, MAX_WINDOW);
  if (w !== seconds) todos.push(`The ${what} of ${seconds}s was clamped to ${w}s (Opsvorn supports 1 minute to 2 days)`);
  return w;
}

/** Named keyword arguments such as direction='above' in anomalies(...). */
function kwargs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of args) {
    const m = /^(\w+)\s*=\s*(.+)$/.exec(a);
    if (m) out[m[1]!] = unquote(m[2]);
  }
  return out;
}

function thresholds(options: Json, parsed: number, scale = 1) {
  const t = (options.thresholds ?? {}) as Json;
  const v = (x: unknown) => (num(x) === undefined ? undefined : num(x)! * scale);
  return {
    critical: v(t.critical) ?? parsed * scale,
    warning: v(t.warning),
    criticalRecovery: v(t.critical_recovery),
    warningRecovery: v(t.warning_recovery),
  };
}

function common(m: Json, todos: string[]) {
  const options = (m.options ?? {}) as Json;
  const noDataMinutes = num(options.no_data_timeframe);
  const delay = num(options.evaluation_delay);
  if (delay !== undefined && delay > 3600) todos.push(`The evaluation delay of ${delay}s was reduced to 3600s`);
  return {
    evaluationDelaySeconds: delay !== undefined ? clamp(Math.round(delay), 0, 3600) : undefined,
    requireFullWindow: typeof options.require_full_window === 'boolean' ? options.require_full_window : undefined,
    noData: options.notify_no_data ? { action: 'alert', afterSeconds: clamp(Math.round((noDataMinutes ?? 10) * 60), 0, 7 * 86_400) } : undefined,
  };
}

// ---------------------------------------------------------------- metric monitors

function metricConfig(m: Json, todos: string[]): Json {
  const { expr, comparator, value } = splitComparison(str(m.query));
  const [head, ...rest] = splitTop(expr, ':');
  const body = rest.join(':').trim();
  if (!head || !body) throw new Unsupported('expected "<aggregation>(<window>):<query>"');
  const options = (m.options ?? {}) as Json;

  let aggregation: string;
  let rawWindow: number | null;
  let detection: Json = { mode: 'threshold' };
  const h = call(head);
  if (!h) throw new Unsupported(`unknown time aggregation "${head}"`);
  if (h.name === 'change' || h.name === 'pct_change') {
    const inner = call(h.args[0] ?? '');
    if (!inner) throw new Unsupported(`cannot read "${head}"`);
    aggregation = inner.name;
    rawWindow = duration(inner.args[0] ?? '');
    const compare = duration(h.args[1] ?? '');
    if (compare === null) throw new Unsupported(`cannot read the comparison window in "${head}"`);
    detection = { mode: 'change', compareToSeconds: compare, changeType: h.name === 'pct_change' ? 'percent' : 'absolute' };
  } else {
    aggregation = h.name;
    rawWindow = duration(h.args[0] ?? '');
  }
  if (!['avg', 'sum', 'min', 'max', 'last', 'count'].includes(aggregation)) throw new Unsupported(`the "${aggregation}" time aggregation is not supported`);

  let query = body;
  let thresholdScale = 1;
  const wrapper = call(body);
  if (wrapper && ['anomalies', 'forecast', 'outliers'].includes(wrapper.name)) {
    const [inner, ...args] = wrapper.args;
    query = inner ?? '';
    const kw = kwargs(args);
    const positional = args.filter((a) => !/^\w+\s*=/.test(a)).map(unquote);
    if (wrapper.name === 'anomalies') {
      const algorithm = (positional[0] ?? 'basic').toLowerCase();
      detection = {
        mode: 'anomaly',
        algorithm: ['basic', 'agile', 'robust'].includes(algorithm) ? algorithm : 'agile',
        deviations: clamp(num(positional[1]) ?? 2, 1, 6),
        seasonality: ['hourly', 'daily', 'weekly'].includes(kw.seasonality ?? '') ? kw.seasonality : 'daily',
        direction: ['above', 'below', 'both'].includes(kw.direction ?? '') ? kw.direction : 'both',
      };
      if (kw.alert_window) rawWindow = duration(kw.alert_window) ?? rawWindow;
      // Datadog anomaly thresholds are fractions of the alert window; Vigil uses percentages.
      thresholdScale = 100;
    } else if (wrapper.name === 'forecast') {
      detection = {
        mode: 'forecast',
        lookbackSeconds: clamp(duration(kw.history ?? '') ?? 7 * 86_400, 300, 30 * 86_400),
        horizonSeconds: clamp(rawWindow ?? 7 * 86_400, 60, 90 * 86_400),
      };
      const interval = kw.interval ? (/^\d+$/.test(kw.interval) ? Number(kw.interval) : duration(kw.interval)) : null;
      rawWindow = interval ?? 3600;
      todos.push('Forecast monitors are evaluated differently: review the window and thresholds');
    } else {
      detection = { mode: 'outlier', tolerance: clamp(num(positional[1]) ?? 3, 0.5, 10), percent: clamp(num(positional[2]) ?? 10, 0, 1000) };
      const algorithm = (positional[0] ?? '').toLowerCase();
      if (algorithm && algorithm !== 'dbscan' && algorithm !== 'mad' && algorithm !== 'scaledmad') todos.push(`The ${positional[0]} outlier algorithm became tolerance-based detection`);
      thresholdScale = 100;
    }
  }

  const parsed = tryParseMetricExpression(query);
  if (!parsed.ok) throw new Unsupported(`the metric query could not be converted (${parsed.error})`);
  const grouped = /\bby\s*\{/.test(query);
  return {
    queries: [{ name: 'a', source: 'metrics', query: query.trim() }],
    window: windowSeconds(rawWindow, todos),
    aggregation,
    comparator,
    thresholds: thresholds(options, value, thresholdScale),
    detection,
    multiAlert: grouped ? true : undefined,
    notifyOnWarn: options.thresholds?.warning !== undefined ? true : undefined,
    ...common(m, todos),
  };
}

// ---------------------------------------------------------------- logs / trace analytics

function eventQueryConfig(m: Json, source: 'logs' | 'spans', todos: string[]): Json {
  const { expr, comparator, value } = splitComparison(str(m.query));
  const chain = splitTop(expr.trim(), ').').map((part, i, all) => (i < all.length - 1 ? `${part})` : part));
  const first = call(chain[0] ?? '');
  if (!first) throw new Unsupported('expected logs("…") or trace-analytics("…")');
  let query = unquote(first.args[0]);
  let measure: Json | undefined;
  let groupBy: string[] | undefined;
  let window: number | null = null;
  for (const part of chain.slice(1)) {
    const c = call(part);
    if (!c) throw new Unsupported(`cannot read ".${part}"`);
    if (c.name === 'index') {
      const idx = c.args.map(unquote).filter((x) => x && x !== '*');
      if (idx.length) todos.push(`Datadog searched the log index(es) ${idx.join(', ')}; Opsvorn searches all logs`);
    } else if (c.name === 'rollup') {
      const agg = unquote(c.args[0]).toLowerCase();
      const mapped = LOG_AGGS[agg];
      if (!mapped) throw new Unsupported(`the "${agg}" rollup is not supported`);
      if (agg === 'pc98') todos.push('The 98th percentile became p99');
      const field = c.args[1] ? unquote(c.args[1]) : undefined;
      measure = mapped === 'count' ? undefined : { agg: mapped, field };
    } else if (c.name === 'by') {
      groupBy = c.args.map(unquote).filter(Boolean).slice(0, 4);
      if (c.args.length > 4) todos.push('Opsvorn groups by at most 4 fields; extra group-by fields were dropped');
    } else if (c.name === 'last') {
      window = duration(unquote(c.args[0]));
    } else {
      throw new Unsupported(`the .${c.name}() modifier is not supported`);
    }
  }
  if (source === 'spans' && query.includes('@_top_level')) query = query.replace(/\s*@_top_level:1\s*/g, ' ').trim();
  return {
    queries: [{ name: 'a', source, query, ...(groupBy?.length ? { groupBy } : {}), ...(measure ? { measure } : {}) }],
    window: windowSeconds(window, todos),
    aggregation: 'sum',
    comparator,
    thresholds: thresholds(m.options ?? {}, value),
    detection: { mode: 'threshold' },
    multiAlert: groupBy?.length ? true : undefined,
    notifyOnWarn: (m.options ?? {}).thresholds?.warning !== undefined ? true : undefined,
    ...common(m, todos),
  };
}

function errorTrackingConfig(m: Json, todos: string[]): Json {
  const { expr, value } = splitComparison(str(m.query));
  const first = call(splitTop(expr.trim(), ').')[0] + ')');
  const raw = unquote(first?.args[0]);
  const isNew = /@issue\.age:/.test(raw);
  const query = raw.replace(/@issue\.[\w.]+:\S+/g, '').replace(/\s+/g, ' ').trim();
  const last = /\.last\(\s*["']?(\w+)["']?\s*\)/.exec(expr);
  todos.push('Error tracking monitors were converted from the Datadog query: review the trigger');
  return {
    query,
    trigger: isNew ? 'new_issue' : 'high_impact',
    threshold: isNew ? undefined : Math.max(1, Math.ceil(value)),
    window: clamp(duration(last?.[1] ?? '') ?? 3600, MIN_WINDOW, 7 * 86_400),
  };
}

// ---------------------------------------------------------------- messages, composites

function convertMessage(message: string, channelMap: Record<string, string>, todos: string[]): { message: string; channels: string[] } {
  const channels: string[] = [];
  const unmapped: string[] = [];
  let text = message.replace(/(^|[\s(,])@([\w.+-]+(?:@[\w.-]+)?)/g, (_all, lead: string, handle: string) => {
    const mapped = channelMap[handle] ?? channelMap[`@${handle}`];
    if (mapped) {
      if (!channels.includes(mapped)) channels.push(mapped);
    } else if (!unmapped.includes(handle)) unmapped.push(handle);
    return lead;
  });
  if (unmapped.length) todos.push(`Datadog notified ${unmapped.map((h) => `@${h}`).join(', ')}: add matching channels (vigilctl --channel-map ${unmapped[0]}=<channel>)`);
  text = text.replace(/\{\{\s*([\w-]+)\.name\s*\}\}/g, (all, tag: string) => (tag === 'monitor' ? all : `{{group.${tag}}}`));
  const unknown = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([#^/]?)\s*([\w.@:-]+)\s*\}\}/g)) {
    const [, sigil, name] = m;
    if (sigil) {
      if (!KNOWN_SECTIONS.has(name!)) unknown.add(`{{${sigil}${name}}}`);
    } else if (!KNOWN_VARS.has(name!) && !name!.startsWith('group.')) unknown.add(`{{${name}}}`);
  }
  if (unknown.size) todos.push(`The message uses template features Opsvorn does not support: ${[...unknown].slice(0, 6).join(', ')}`);
  return {
    message: text
      .split('\n')
      .map((l) => l.trimEnd())
      .join('\n')
      .trim(),
    channels,
  };
}

const MONITOR_TYPE: Record<string, MonitorType> = {
  'metric alert': 'metric',
  'query alert': 'metric',
  'log alert': 'log',
  'trace-analytics alert': 'apm',
  'error-tracking alert': 'error_tracking',
  composite: 'composite',
};

const SKIP_HINTS: Record<string, string> = {
  'synthetics alert': 'recreate the synthetic test as an Opsvorn API or browser monitor',
  'service check': 'agent service checks are not supported; use an HTTP or TCP monitor',
  'process alert': 'process monitors are not supported',
  'event alert': 'event monitors are not supported',
  'event-v2 alert': 'event monitors are not supported',
  'rum alert': 'RUM monitors are not supported',
  'slo alert': 'manage SLO burn alerts on the Opsvorn SLO',
  'audit alert': 'audit trail monitors are not supported',
  'ci-pipelines alert': 'CI monitors are not supported',
  'ci-tests alert': 'CI monitors are not supported',
};

export function parseDatadogInput(input: unknown): Json[] {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  const list = Array.isArray(data) ? data : Array.isArray((data as Json)?.monitors) ? (data as Json).monitors : data && typeof data === 'object' && (data as Json).query !== undefined ? [data] : null;
  if (!list) throw new Error('Expected Datadog monitor JSON: an array of monitors, {"monitors": [...]} or one monitor');
  return list.filter((m: unknown) => m && typeof m === 'object');
}

export function importDatadogMonitors(input: unknown, opts: DatadogOptions = {}): ImportResult {
  const monitors = parseDatadogInput(input);
  const b = new ImportBuilder('datadog', 'datadog-import');
  const channelMap = opts.channelMap ?? {};
  const names = new Map<string, string>();
  const display = (m: Json) => str(m.name).trim() || `Datadog monitor ${m.id ?? ''}`.trim();
  for (const m of monitors) names.set(String(m.id ?? names.size), b.name('Monitor', display(m).replace(/\{\{[^}]*\}\}/g, '')));

  const converted = new Map<string, { name: string; spec: Json; todos: string[]; from: string }>();
  const composites: Json[] = [];
  monitors.forEach((m, i) => {
    const id = String(m.id ?? i);
    const name = names.get(id)!;
    const ddType = str(m.type);
    const type = MONITOR_TYPE[ddType];
    if (!type) {
      b.skip(`"${display(m)}" (${ddType || 'unknown type'}): ${SKIP_HINTS[ddType] ?? 'this monitor type is not supported'}. Query: ${str(m.query).slice(0, 300)}`, name, 'Monitor');
      return;
    }
    if (type === 'composite') {
      composites.push(m);
      return;
    }
    const todos: string[] = [];
    try {
      const config = type === 'metric' ? metricConfig(m, todos) : type === 'error_tracking' ? errorTrackingConfig(m, todos) : eventQueryConfig(m, type === 'log' ? 'logs' : 'spans', todos);
      const msg = convertMessage(str(m.message), channelMap, todos);
      config.message = msg.message || undefined;
      converted.set(id, { name, spec: specFor(m, type, config, msg.channels), todos, from: `datadog:monitor:${id}` });
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      b.skip(`"${display(m)}": ${err.message}. Query: ${str(m.query).slice(0, 300)}`, name, 'Monitor');
    }
  });

  for (const m of composites) {
    const id = String(m.id);
    const name = names.get(id)!;
    const todos: string[] = [];
    const refs = new Map<string, string>();
    let missing: string | null = null;
    const expression = str(m.query).replace(/\d+/g, (ddId) => {
      const target = converted.get(ddId);
      if (!target) {
        missing ??= ddId;
        return ddId;
      }
      if (!refs.has(ddId)) refs.set(ddId, String.fromCharCode(97 + refs.size));
      return refs.get(ddId)!;
    });
    if (missing || !refs.size || refs.size > 26) {
      b.skip(`Composite "${display(m)}" uses monitor ${missing ?? '(none)'} which was not imported. Query: ${str(m.query)}`, name, 'Monitor');
      continue;
    }
    const msg = convertMessage(str(m.message), channelMap, todos);
    const config = {
      monitors: [...refs].map(([ddId, ref]) => ({ ref, monitor: converted.get(ddId)!.name })),
      expression: expression.replace(/\bAND\b/g, '&&').replace(/\bOR\b/g, '||').replace(/\bNOT\b/g, '!'),
      includeWarn: undefined,
      message: msg.message || undefined,
    };
    converted.set(id, { name, spec: specFor(m, 'composite', config, msg.channels), todos, from: `datadog:monitor:${id}` });
  }

  for (const [, c] of converted) {
    const error = specProblem('Monitor', c.spec);
    if (error) {
      b.skip(`"${c.spec.name}": the converted monitor is not valid (${error})`, c.name, 'Monitor');
      continue;
    }
    b.add('Monitor', c.name, c.spec, { todos: c.todos, from: c.from });
  }
  return b.result();
}

function specFor(m: Json, type: MonitorType, config: Json, channels: string[]): Json {
  const options = (m.options ?? {}) as Json;
  const renotify = num(options.renotify_interval);
  const tags = cleanTags([...(Array.isArray(m.tags) ? m.tags.map(str) : []), 'source:datadog']);
  return {
    name: str(m.name).trim().slice(0, 200) || `Datadog monitor ${m.id}`,
    type,
    severity: PRIORITY_SEVERITY[num(m.priority) ?? 0],
    renotifyMinutes: renotify && renotify > 0 ? clamp(Math.round(renotify), 1, 10_080) : undefined,
    tags,
    channels: channels.length ? channels : undefined,
    config,
  };
}
