// Converts what Datadog exports into documents: monitors (GET /api/v1/monitor), dashboards
// (GET /api/v1/dashboard/<id> or "Export dashboard JSON") and powerpacks (GET /api/v2/powerpacks).
// Every converted monitor is validated; one that cannot be expressed is skipped with a note that
// includes its query. `@notification` handles become channels through `channelMap`, or a to-do.
import { defaultAggregation } from '../../shared/monitorquery';
import type { MonitorType } from '../../shared/types';
import { clamp, cleanTags, ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, num, parseDocuments, specProblem, str } from './common';
import { addDatadogDashboards, type Pack } from './datadog-dashboards';
import { syntheticConfig, syntheticTiming } from './datadog-synthetics';
import { AGGREGATIONS, call, duration, eventSearch, metricQuery, NANOSECONDS, spanSearch, splitTop, unquote, Unsupported } from './datadog-query';
import type { Shown } from './widgets';

type Json = Record<string, any>;

const MIN_WINDOW = 60;
const MAX_WINDOW = 2 * 86_400;
const PRIORITY_SEVERITY: Record<number, string> = { 1: 'critical', 2: 'high', 3: 'warning', 4: 'info', 5: 'info' };
const KNOWN_SECTIONS = new Set(['is_alert', 'is_warning', 'is_recovery', 'is_no_data', 'is_match', 'is_exact_match']);
const KNOWN_VARS = new Set(['value', 'threshold', 'warn_threshold', 'comparator', 'last_triggered_at', 'monitor.name', 'monitor.url', 'group', 'window']);

/** Splits "head <comparator> <threshold>". */
function splitComparison(query: string): { expr: string; comparator: string; value: number } {
  const m = /^([\s\S]*?)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*$/i.exec(query.trim());
  if (!m) throw new Unsupported('the query has no "<comparator> <threshold>" suffix');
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

  if (/^current_/.test(h.args[0] ?? '')) todos.push('Datadog looked at the current hour or day so far, Opsvorn looks at the last one');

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
      // Datadog anomaly thresholds are fractions of the alert window; Opsvorn uses percentages.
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

  const equality = comparator === '==' || comparator === '!=';
  if (equality) {
    if (detection.mode !== 'threshold') throw new Unsupported(`"${comparator}" works only on the values themselves here`);
    query = value ? `abs((${query}) - ${value})` : `abs(${query})`;
    todos.push(`Datadog compared the value with "${comparator} ${value}". Opsvorn compares its distance to ${value}, so {{value}} in the message is that distance`);
  }
  query = metricQuery(query, { add: (todo) => todos.push(todo) });
  const grouped = /\bby\s*\{/.test(query) && !options.groupby_simple_monitor;
  return {
    queries: [{ name: 'a', source: 'metrics', query }],
    window: windowSeconds(rawWindow, todos),
    aggregation,
    comparator: equality ? (comparator === '==' ? '<=' : '>') : comparator,
    thresholds: equality ? { critical: 0 } : thresholds(options, value, thresholdScale),
    detection,
    multiAlert: grouped ? true : undefined,
    notifyOnWarn: options.thresholds?.warning !== undefined ? true : undefined,
    ...common(m, todos),
  };
}

// ---------------------------------------------------------------- logs, trace analytics, events

const SOURCES = { log: 'logs', apm: 'spans', event: 'events' } as const;

/** The calls of `logs("…").index("*").last("5m")`, in order. */
const calls = (text: string): { name: string; args: string[] }[] =>
  splitTop(text.trim(), ').').map((part, i, all) => {
    const c = call(i < all.length - 1 ? `${part})` : part);
    if (!c) throw new Unsupported(`cannot read "${part}"`);
    return { name: c.name, args: c.args.map(unquote) };
  });

function searchConfig(m: Json, type: keyof typeof SOURCES, todos: string[]): Json {
  const source = SOURCES[type];
  const { expr, comparator, value } = splitComparison(str(m.query));
  if ((comparator === '==' || comparator === '!=') && value !== 0) throw new Unsupported(`"${comparator} ${value}" can't be compared here (use >, >=, < or <=)`);
  const [first, ...chain] = calls(expr);
  let query = first!.args[0] ?? '';
  let measure: Json | undefined;
  let groupBy: string[] | undefined;
  let window: number | null = null;
  for (const c of chain) {
    if (c.name === 'index') {
      const idx = c.args.filter((x) => x && x !== '*');
      if (idx.length) todos.push(`Datadog searched the log index(es) ${idx.join(', ')}; Opsvorn searches all logs`);
    } else if (c.name === 'rollup') {
      const agg = (c.args[0] ?? '').toLowerCase();
      const mapped = AGGREGATIONS[agg];
      if (!mapped || (type === 'event' && mapped !== 'count')) throw new Unsupported(`the "${agg}" rollup is not supported`);
      if (agg === 'pc98') todos.push('The 98th percentile became p99');
      measure = mapped === 'count' ? undefined : { agg: mapped, field: c.args[1] || undefined };
    } else if (c.name === 'by') {
      const fields = c.args.flatMap((a) => a.split(',')).map((a) => a.trim()).filter(Boolean);
      const most = type === 'log' ? 3 : 4;
      groupBy = fields.slice(0, most);
      if (fields.length > most) todos.push(`Opsvorn groups ${type === 'log' ? 'logs' : 'these'} by at most ${most} fields: ${fields.slice(most).join(', ')} left out`);
    } else if (c.name === 'last') {
      window = duration(c.args[0] ?? '');
    } else {
      throw new Unsupported(`the .${c.name}() modifier is not supported`);
    }
  }
  if (type === 'apm') query = spanSearch(query);
  if (type === 'event') query = eventSearch(query);
  const inNanoseconds = type === 'apm' && measure?.field === '@duration' && measure.agg !== 'cardinality';
  const queries = [{ name: 'a', source, query, ...(groupBy?.length ? { groupBy } : {}), ...(measure ? { measure } : {}) }];
  return {
    queries,
    window: windowSeconds(window, todos),
    aggregation: defaultAggregation(type, { queries } as Parameters<typeof defaultAggregation>[1]),
    comparator: comparator === '==' ? '<=' : comparator === '!=' ? '>' : comparator,
    thresholds: thresholds(m.options ?? {}, value, inNanoseconds ? NANOSECONDS : 1),
    detection: { mode: 'threshold' },
    multiAlert: groupBy?.length && !(m.options ?? {}).groupby_simple_monitor ? true : undefined,
    notifyOnWarn: (m.options ?? {}).thresholds?.warning !== undefined ? true : undefined,
    ...common(m, todos),
  };
}

/**
 * `"http.can_connect".over("env:prod").by("host").last(4).count_by_status()`: the Agent's checks report
 * 0 (OK), 1 (warning), 2 (critical) or 3 (unknown), which Opsvorn stores as the metric `<check>.status`.
 */
function serviceCheckConfig(m: Json, todos: string[]): Json {
  const [, check, rest] = /^\s*"([^"]+)"\.([\s\S]+)$/.exec(str(m.query)) ?? [];
  if (!check || !rest) throw new Unsupported('expected "check".over(…).last(…).count_by_status()');
  const chain = new Map(calls(rest).map((c) => [c.name, c.args]));
  if (chain.has('pct_by_status')) throw new Unsupported('it alerts on the share of failing checks in a cluster');
  const filter = [...(chain.get('over') ?? []).filter((t) => t !== '*'), ...(chain.get('exclude') ?? []).map((t) => `!${t}`)].join(',') || '*';
  const by = (chain.get('by') ?? []).map((t) => (t === '*' ? 'host' : t)).slice(0, 4);
  if (chain.get('by')?.includes('*')) todos.push('Datadog alerted on every combination of tags; Opsvorn does on every host');
  const failures = Math.max(1, num((m.options ?? {}).thresholds?.critical) ?? 1);
  const window = Math.ceil(failures / 4) * 60;
  todos.push(`Datadog alerted after ${failures} failed ${failures === 1 ? 'check' : 'checks in a row'}. Opsvorn does when the check fails for ${window / 60} min: choose a longer window if it runs less than every 15 seconds`);
  return {
    queries: [{ name: 'a', source: 'metrics', query: `min:${check}.status{${filter}}${by.length ? ` by {${by.join(',')}}` : ''}` }],
    window,
    aggregation: 'min',
    comparator: '>=',
    thresholds: { critical: 2, warning: 1 },
    detection: { mode: 'threshold' },
    multiAlert: by.length ? true : undefined,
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

/** A monitor's title without Datadog's templates: alerts here name the group by themselves. */
function plainName(name: string): string {
  if (!name.includes('{{')) return name.trim();
  return name
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\(\s*\)|"\s*"|'\s*'/g, '')
    .replace(/\s+(?:on|for|of|at|in|by|from|to)(?=\s*(?:$|[,;:.)]|(?:on|for|of|at|in|by|from|to|with|is|are|has)\s))/gi, '')
    .replace(/\s+(?=[,;:.)])/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s,;:-]+$/, '')
    .trim();
}

/** The tags or fields that tell a monitor's groups apart. */
function groupKeys(config: Json): string[] {
  const q = (config.queries as Json[] | undefined)?.[0];
  return q?.groupBy ?? /\bby\s*\{([^}]*)\}/.exec(str(q?.query))?.[1]?.split(',').map((k) => k.trim()) ?? [];
}

function convertMessage(
  message: string,
  channelMap: Record<string, string>,
  todos: string[],
  groups: string[] = [],
): { message: string; channels: string[] } {
  const channels: string[] = [];
  const unmapped: string[] = [];
  let text = message.replace(/(^|[\s(,])@([\w.+-]+(?:@[\w.-]+)?)/g, (_all, lead: string, handle: string) => {
    const mapped = channelMap[handle] ?? channelMap[`@${handle}`];
    if (mapped) {
      if (!channels.includes(mapped)) channels.push(mapped);
    } else if (!unmapped.includes(handle)) unmapped.push(handle);
    return lead;
  });
  if (unmapped.length) todos.push(`Datadog notified ${unmapped.map((h) => `@${h}`).join(', ')}: add matching channels (opsvornctl --channel-map ${unmapped[0]}=<channel>)`);
  const named = (all: string, tag: string) => (tag === 'monitor' ? all : `group.${tag}`);
  text = text
    .replace(/(?<=\{\{\s*)\[([^\]}]+)\](?=\.name\s*\}\})/g, '$1')
    .replace(/(?<=\{\{\s*)([\w@/-][\w.@/-]*)\.name(?=\s*\}\})/g, named)
    .replace(/(?<=\{\{\s*)([\w@/-][\w.@/-]*)(?=\s*\}\})/g, (tag) => (groups.includes(tag) ? `group.${tag}` : tag))
    .replace(/\{\{\s*([#^])\s*(is_match|is_exact_match)\s+([^}]*)\}\}/g, (_all, sigil: string, name: string, args: string) =>
      `{{${sigil}${name} ${args.trim().replace(/^(["'])([^"']+)\.name\1/, (all, quote: string, tag: string) => `${quote}${named(`${tag}.name`, tag)}${quote}`)}}}`)
    .replace(/\{\{\s*eval\s+["']\s*round\(\s*(\w+)\s*(?:,\s*\d+\s*)?\)\s*["']\s*\}\}/g, '{{$1}}');
  // A recovery is one state here, whichever threshold was crossed before.
  if (/\{\{\s*#\s*is_alert_recovery/.test(text)) text = text.replace(/\{\{\s*#\s*is_warning_recovery\s*\}\}[\s\S]*?\{\{\s*\/\s*is_warning_recovery\s*\}\}/g, '');
  text = text.replace(/(\{\{\s*[#^/]\s*)is_(?:alert|warning)_recovery(?=\s*\}\})/g, '$1is_recovery');
  const unknown = new Set<string>();
  text = text.replace(/\{\{\s*eval\b[^}]*\}\}/g, (all) => {
    unknown.add(all);
    return '';
  });
  if (channels.length + unmapped.length && /\{\{\s*[#^]\s*is_(?:exact_)?match/.test(text)) todos.push('Datadog notified some handles only when {{#is_match}} applied; Opsvorn notifies every channel of a monitor');
  for (const m of text.matchAll(/\{\{\s*([#^/]?)\s*([\w.@:-]+)[^}]*\}\}/g)) {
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
  'event alert': 'event',
  'event-v2 alert': 'event',
  'service check': 'metric',
  'error-tracking alert': 'error_tracking',
  composite: 'composite',
};

const SKIP_HINTS: Record<string, string> = {
  'synthetics alert': 'import the synthetic test itself, from GET /api/v1/synthetics/tests',
  'process alert': 'process monitors are not supported',
  'rum alert': 'RUM monitors are not supported',
  'slo alert': 'manage SLO burn alerts on the Opsvorn SLO',
  'audit alert': 'audit trail monitors are not supported',
  'ci-pipelines alert': 'CI monitors are not supported',
  'ci-tests alert': 'CI monitors are not supported',
};

/** Adds monitors to an import. Returns their queries by Datadog's id, for the graphs that show a monitor. */
function addMonitors(b: ImportBuilder, monitors: Json[], opts: ImportOptions): Map<string, Json> {
  const channelMap = opts.channelMap ?? {};
  const names = new Map<string, string>();
  const display = (m: Json) => plainName(str(m.name)) || `Datadog monitor ${m.id ?? ''}`.trim();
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
      const config =
        ddType === 'service check' ? serviceCheckConfig(m, todos)
        : type === 'metric' ? metricConfig(m, todos)
        : type === 'error_tracking' ? errorTrackingConfig(m, todos)
        : searchConfig(m, type as keyof typeof SOURCES, todos);
      const msg = convertMessage(str(m.message), channelMap, todos, groupKeys(config));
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
  return new Map([...converted].map(([id, c]) => [id, c.spec.config as Json]));
}

function addTests(b: ImportBuilder, tests: Json[], opts: ImportOptions): void {
  for (const t of tests) {
    const display = plainName(str(t.name)) || `Datadog test ${str(t.public_id)}`.trim();
    const name = b.name('Monitor', display);
    const todos: string[] = [];
    try {
      const { type, config, timeoutMs } = syntheticConfig(b, name, t, todos);
      const { message, channels } = convertMessage(str(t.message), opts.channelMap ?? {}, todos);
      const spec: Json = {
        name: display.slice(0, 200),
        type,
        description: message.slice(0, 2000) || undefined,
        ...syntheticTiming(t, type),
        timeoutMs,
        tags: cleanTags([...(Array.isArray(t.tags) ? t.tags.map(str) : []), 'source:datadog']),
        channels: channels.length ? channels : undefined,
        config,
      };
      const error = specProblem('Monitor', spec);
      if (error) b.skip(`"${display}": the converted test is not valid (${error})`, name, 'Monitor');
      else b.add('Monitor', name, spec, { todos, from: `datadog:synthetics:${str(t.public_id) || display}` });
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      b.skip(`"${display}" wasn't converted because ${err.message}`, name, 'Monitor');
    }
  }
}

interface Contents {
  monitors: Json[];
  dashboards: Json[];
  tests: Json[];
  powerpacks: Map<string, Pack>;
}

/** Sorts what a file holds: exports from Datadog's pages, answers of its API or a list of either. */
function collect(b: ImportBuilder, doc: unknown, out: Contents): void {
  if (Array.isArray(doc)) return doc.forEach((d) => collect(b, d, out));
  if (!isObject(doc)) return;
  if (doc.type === 'powerpack' && isObject(doc.attributes)) {
    const group = (doc.attributes.group_widget as Json | undefined)?.definition;
    if (isObject(group)) out.powerpacks.set(str(doc.id), { group, name: str(group.title), attributes: doc.attributes });
    return;
  }
  if (Array.isArray(doc.widgets)) return void out.dashboards.push(doc);
  // The templates of Datadog's integrations.
  if (isObject(doc.definition) && typeof doc.definition.query === 'string') return void out.monitors.push(doc.definition);
  if (Array.isArray(doc.dashboards)) {
    if (doc.dashboards.some((d) => isObject(d) && !Array.isArray(d.widgets))) {
      return b.skip('This is a list of dashboards without their widgets: export each one, or let "opsvornctl import datadog --api" read them all', undefined, 'Dashboard');
    }
    return collect(b, doc.dashboards, out);
  }
  for (const key of ['monitors', 'tests', 'data'] as const) if (Array.isArray(doc[key]) || isObject(doc[key])) return collect(b, doc[key], out);
  if (isObject(doc.config) && (doc.type === 'api' || doc.type === 'browser' || doc.type === 'mobile')) out.tests.push(doc);
  else if (typeof doc.query === 'string' || typeof doc.type === 'string') out.monitors.push(doc);
}

/** Monitors, dashboards and synthetic tests from Datadog. */
export function importDatadog(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('datadog', opts.secretName ?? 'datadog-import');
  const found: Contents = { monitors: [], dashboards: [], tests: [], powerpacks: new Map() };
  const size = () => found.monitors.length + found.dashboards.length + found.tests.length + found.powerpacks.size + b.skipped.length;
  for (const file of files) {
    const before = size();
    try {
      for (const doc of parseDocuments(file.text)) collect(b, doc, found);
    } catch (err) {
      b.skip(`The file can't be read as JSON: ${(err as Error).message}`, file.name);
    }
    if (size() === before) b.skip('No monitors, dashboards or synthetic tests were found in this file', file.name);
  }
  const monitors = addMonitors(b, found.monitors, opts);
  addTests(b, found.tests, opts);
  addDatadogDashboards(b, found.dashboards, { monitors, powerpacks: found.powerpacks });
  return b.result();
}

function specFor(m: Json, type: MonitorType, config: Json, channels: string[]): Json {
  const options = (m.options ?? {}) as Json;
  const renotify = num(options.renotify_interval);
  const tags = cleanTags([...(Array.isArray(m.tags) ? m.tags.map(str) : []), 'source:datadog']);
  return {
    name: plainName(str(m.name)).slice(0, 200) || `Datadog monitor ${m.id}`,
    type,
    severity: PRIORITY_SEVERITY[num(m.priority) ?? 0],
    renotifyMinutes: renotify && renotify > 0 ? clamp(Math.round(renotify), 1, 10_080) : undefined,
    tags,
    channels: channels.length ? channels : undefined,
    config,
  };
}
