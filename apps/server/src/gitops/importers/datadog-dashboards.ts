// Converts Datadog dashboards: GET /api/v1/dashboard/<id> or "Export dashboard JSON" on the page.
import { defaultReducer, GRID_COLUMNS, type TemplateVariable, type WidgetColor, type WidgetLayout, type WidgetType } from '../../shared/dashboards';
import { FormulaError, type MeasureAgg, parseFormula } from '../../shared/query';
import { clamp, cleanTags, type ImportBuilder, isObject, list, num, str } from './common';
import { AGGREGATIONS, call, eventSearch, metricQuery, NANOSECONDS, rewriteCalls, spanSearch, splitExpression, splitTop, traceMetric, unquote, Unsupported, usesTraceMetrics } from './datadog-query';
import { addDashboard, addPowerpack, type DashboardDraft, flowLayout, note, queryName, queryValue, type Shown, type ShownQuery, table, timeseries, toplist, untranslated, type WidgetDraft } from './widgets';

type Json = Record<string, unknown>;
type Reduce = NonNullable<Shown['reduce']>;

const obj = (v: unknown): Json => (isObject(v) ? v : {});
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

/** What an import holds besides its dashboards. */
export interface Found {
  /** The configuration of converted monitors, by Datadog's id. */
  monitors: Map<string, Json>;
  /** By Datadog's id. */
  powerpacks: Map<string, Pack>;
}

export interface Pack {
  /** Its widgets, as a group of a dashboard has them. */
  group: Json;
  name: string;
  attributes: Json;
  /** Set once it has a document of its own. Without one, dashboards get copies of its widgets. */
  document?: { name: string; variables: Array<{ original: string; as: TemplateVariable }> };
}

/** A metric query as text, or a search with the factor from Opsvorn's unit to Datadog's. */
type Source = { metric: string } | { search: ShownQuery; factor: number; rate?: boolean };

interface Item {
  shown: Shown;
  /** From Datadog's numbers to Opsvorn's: spans are measured in milliseconds here. */
  scale: number;
  unit?: string;
  formats?: Json[];
}

const REDUCERS: Record<string, Reduce> = { avg: 'avg', mean: 'avg', sum: 'sum', min: 'min', max: 'max', last: 'last' };
const SEARCHES = { logs: 'logs', spans: 'spans', events: 'events' } as const;
const OLDER = { log_query: 'logs', apm_query: 'spans', event_query: 'events' } as const;
const OTHER_DATA: Record<string, string> = {
  rum: 'real user monitoring', slo: 'SLO', process: 'process', container: 'container', cloud_cost: 'cloud cost', ci_pipelines: 'CI pipeline', ci_tests: 'CI test',
  audit: 'audit trail', security_signals: 'security signal', network: 'network', profiles: 'profile', profile_metrics: 'profile', apm_dependency_stats: 'service dependency',
  incident_analytics: 'incident', product_analytics: 'product analytics', dora: 'DORA', llm_observability: 'LLM', data_streams: 'data stream', database_queries: 'database query',
};
const NO_EQUIVALENT: Record<string, string> = {
  slo: 'exports don\'t contain SLOs: create the SLO, then add an SLO widget',
  slo_list: 'exports don\'t contain SLOs: create them, then add SLO widgets',
  servicemap: 'service maps have a page of their own (Services → Map)',
  service_map: 'service maps have a page of their own (Services → Map)',
  topology_map: 'topology maps have pages of their own',
  funnel: 'it shows real user monitoring data',
  run_workflow: 'it starts a Datadog workflow',
  wildcard: 'it draws a custom Vega-Lite chart',
};

const TIMESHIFTS: Record<string, string> = { hour_before: 'hour', day_before: 'day', week_before: 'week', month_before: 'month' };
const MARKERS: Record<string, WidgetColor> = { error: 'red', warning: 'amber', ok: 'green', info: 'blue' };
const LOG_COLUMNS: Record<string, string> = { core_host: 'host', core_service: 'service', core_source: 'source' };
const OWN_COLUMNS = new Set(['content', 'status_line', 'timestamp', 'message', 'status', 'date', 'core_status', 'core_message']);

/** "white_on_red", "black_on_light_yellow", "vivid_blue" and so on. */
const colorNamed = (raw: unknown): WidgetColor | null => {
  const name = /red|pink|orange|yellow|green|blue|purple|gr[ae]y/.exec(str(raw).replace(/^white_on_|^black_on_(?:light_)?/, ''))?.[0];
  return !name ? null : name === 'pink' ? 'red' : name === 'orange' || name === 'yellow' ? 'amber' : name === 'purple' ? 'blue' : name === 'grey' ? 'gray' : (name as WidgetColor);
};
const background = (raw: unknown) => {
  const color = colorNamed(raw);
  return color === 'amber' ? 'yellow' : (color ?? 'none');
};

/** The functions a formula over searches may use. */
const FORMULA_FUNCTIONS = new Set(['abs', 'sqrt', 'log2', 'log10', 'default_zero', 'min', 'max']);

/** A formula in the few functions that work on every kind of data. */
function plainFormula(text: string): string {
  const out = rewriteCalls(text, (name, args) => {
    if (name === 'exclude_null' || name === 'round') return args[0] ?? '';
    if (name === 'clamp_min') return `max(${args.join(', ')})`;
    if (name === 'clamp_max') return `min(${args.join(', ')})`;
    if (FORMULA_FUNCTIONS.has(name)) return null;
    throw new Unsupported(`${name}() works only on metrics`);
  });
  try {
    parseFormula(out);
  } catch (err) {
    if (!(err instanceof FormulaError)) throw err;
    throw new Unsupported(`its formula could not be converted (${err.message})`);
  }
  return out;
}

const metricName = (query: string) => /:([\w.-]+)\{/.exec(query)?.[1];

const unitOf = (format: unknown): string | undefined => {
  const unit = obj(obj(format).unit);
  const name = str(unit.unit_name) || str(unit.label);
  return name ? (unit.per_unit_name ? `${name}/${str(unit.per_unit_name)}` : name).slice(0, 50) : undefined;
};

/** The queries of a widget as they were, for the note that takes its place. */
function originals(definition: Json): string[] {
  const requests = Array.isArray(definition.requests) ? list(definition.requests) : Object.values(obj(definition.requests)).filter(isObject);
  const queries = requests.map((r) => {
    if (typeof r.q === 'string') return r.q;
    const named = list(r.queries).map((q) => `${str(q.name)}: ${typeof q.query === 'string' ? q.query : JSON.stringify({ ...q, name: undefined })}`);
    return [...named, ...list(r.formulas).map((f) => str(f.formula))].join('\n') || JSON.stringify(r);
  });
  return queries.length ? queries : [str(definition.query)];
}

interface Variable {
  original: string;
  name: string;
  tag: string;
  value: string;
}

class Board {
  private readonly todos = new Set<string>();
  private readonly variables: Variable[] = [];
  private readonly longestFirst: Variable[];
  /** Variables given to powerpacks, with the powerpack's own that takes their value. */
  private readonly handedOn = new Map<string, TemplateVariable>();

  constructor(
    private readonly d: Json,
    private readonly found: Found,
  ) {
    for (const v of list(d.template_variables)) {
      const original = str(v.name);
      const values = Array.isArray(v.defaults) ? texts(v.defaults) : texts([v.default]);
      const base = original.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '').slice(0, 28) || 'variable';
      let name = base;
      for (let i = 2; this.variables.some((x) => x.name === name); i++) name = `${base}_${i}`;
      if (values.length > 1) this.todos.add(`$${name} starts with all values: Datadog's default had ${values.length} of them`);
      this.variables.push({ original, name, tag: str(v.prefix) === '*' ? '' : str(v.prefix), value: values.length === 1 ? values[0]! : '*' });
    }
    this.longestFirst = [...this.variables].sort((a, b) => b.original.length - a.original.length);
  }

  // -------------------------------------------------------------- variables

  /** `$env` stands for `env:prod` in Datadog and for `prod` in Opsvorn. */
  private fill(text: string, isQuery: boolean): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const v = text[i] === '$' ? this.longestFirst.find((x) => x.original && text.startsWith(x.original, i + 1)) : undefined;
      if (!v) {
        out += text[i++];
        continue;
      }
      i += 1 + v.original.length;
      const part = /^\.(value|key)\b/.exec(text.slice(i))?.[1];
      if (part) i += part.length + 1;
      if (part === 'key') out += v.tag;
      else if (!v.tag) {
        if (isQuery) this.todos.add(`$${v.original} was replaced by its value: a variable of Opsvorn belongs to a tag`);
        out += v.value;
      } else out += isQuery && !part && !/[:(]\s*$/.test(out) ? `${v.tag}:$${v.name}` : `$${v.name}`;
    }
    return out;
  }

  private templateVariables(widgets: WidgetDraft[]): TemplateVariable[] {
    const all = widgets.flatMap((w) => [w, ...(w.children ?? [])]);
    const queries = all.flatMap((w): Array<{ source: ShownQuery['source']; query: string }> =>
      w.type === 'log_stream' ? [{ source: 'logs', query: str(w.options.query) }] : ((w.options.queries as ShownQuery[] | undefined) ?? []));
    return this.variables
      .filter((v) => v.tag)
      .map((v) => {
        const using = queries.filter((q) => new RegExp(`\\$${v.name}\\b`).test(q.query));
        const metric = using.find((q) => q.source === 'metrics');
        const inPack = using.length ? undefined : this.handedOn.get(v.name);
        return {
          name: v.name,
          tag: v.tag,
          source: (metric ?? using[0] ?? inPack)?.source ?? 'metrics',
          ...(metric ? { metric: metricName(metric.query) } : inPack?.metric ? { metric: inPack.metric } : {}),
          default: v.value,
        };
      });
  }

  // -------------------------------------------------------------- queries

  private reducer(raw: unknown): Reduce | undefined {
    const name = str(raw);
    if (!name) return undefined;
    if (!REDUCERS[name]) this.todos.add(`Datadog combined the time range of a query with "${name}", which became an average`);
    return REDUCERS[name] ?? 'avg';
  }

  private search(source: 'logs' | 'spans' | 'events', q: Json, compute: Json): Source {
    const name = str(compute.aggregation) || 'count';
    const agg = AGGREGATIONS[name];
    if (!agg || (source === 'events' && agg !== 'count')) throw new Unsupported(`it calculates "${name}" of ${source}`);
    const field = str(compute.metric ?? compute.facet);
    let query = this.fill(str(obj(q.search).query), true).trim();
    query = source === 'spans' ? spanSearch(query) : source === 'events' ? eventSearch(query) : query;
    const groups = Array.isArray(q.group_by) ? list(q.group_by) : texts(obj(q.group_by).fields).map((facet): Json => ({ facet, limit: obj(q.group_by).limit }));
    const most = source === 'logs' ? 3 : 4;
    if (groups.length > most) this.todos.add(`${groups.length} groups became ${most}, the most a query of ${source} has`);
    const kept = groups.slice(0, most);
    const measured = agg !== 'count';
    return {
      search: {
        source,
        query: query === '*' ? '' : query,
        ...(kept.length ? { groupBy: kept.map((g) => str(g.facet)), limit: clamp(kept.reduce((n, g) => n * (num(g.limit) ?? 10), 1), 1, 100) } : {}),
        ...(measured ? { measure: { agg, ...(field ? { field } : {}) } } : {}),
      },
      factor: source === 'spans' && field === '@duration' && measured && agg !== 'cardinality' ? 1 / NANOSECONDS : 1,
    };
  }

  /** Statistics of requests by service, operation and resource. */
  private requestStats(q: Json, stat: string, groupBy: string[]): Source {
    const latency = /^latency_(avg|min|max|p50|p75|p90|p95|p99)$/.exec(stat)?.[1];
    if (!latency && !['hits', 'errors', 'error_rate'].includes(stat)) throw new Unsupported(`it shows the request statistic "${stat}"`);
    const term = (key: string, value: unknown) => {
      const v = this.fill(str(value), true).trim();
      return !v || v === '*' ? '' : v.startsWith(`${key}:`) ? v : `${key}:${/^[\w.$*-]+$/.test(v) ? v : JSON.stringify(v)}`;
    };
    const query = [
      term('env', q.env), term('service', q.service), term('operation_name', q.operation_name), term('resource_name', q.resource_name),
      q.primary_tag_name ? term(str(q.primary_tag_name), q.primary_tag_value) : '', this.fill(str(q.query_filter), true), stat === 'errors' ? 'status:error' : '',
    ].filter(Boolean).join(' ');
    return {
      search: {
        source: 'spans',
        query,
        ...(groupBy.length ? { groupBy: groupBy.slice(0, 4), limit: 25 } : {}),
        ...(latency ? { measure: { agg: latency as MeasureAgg, field: '@duration' } } : stat === 'error_rate' ? { measure: { agg: 'error_rate' } } : {}),
      },
      factor: 1,
    };
  }

  private source(q: Json): Source {
    const kind = str(q.data_source);
    if (kind === 'metrics') return { metric: str(q.query) };
    if (kind in SEARCHES) return this.search(kind as keyof typeof SEARCHES, q, obj(q.compute));
    if (kind === 'apm_resource_stats' || kind === 'apm_metrics') return this.requestStats(q, str(q.stat), texts(q.group_by));
    throw new Unsupported(`it shows ${OTHER_DATA[kind] ?? kind} data`);
  }

  /** The formula over some queries that Opsvorn draws. In a scalar widget each query is reduced to one value first. */
  private combine(formula: string, find: (name: string) => Source | undefined, scalar: boolean): Omit<Item, 'unit'> {
    let text = formula.trim();
    const ranking: Partial<Shown> = {};
    const ranked = call(text);
    const rank = ranked && /^(top|bottom)(\d*)(?:_(\w+))?$/.exec(ranked.name);
    if (rank && scalar) {
      const [inner, count, by, order] = ranked.args;
      text = inner ?? '';
      ranking.limit = clamp(Number(rank[2] || count) || 10, 1, 100);
      ranking.order = rank[1] === 'bottom' || unquote(order) === 'asc' ? 'asc' : 'desc';
      const reduce = REDUCERS[rank[3] ?? unquote(by)];
      if (reduce) ranking.reduce = reduce;
    }

    // A query over Datadog's trace metrics is a formula over spans here.
    const parts = new Map<string, Source>();
    text = text.replace(/\b[A-Za-z_]\w*\b(?!\s*\()/g, (name) => {
      const source = find(name);
      if (!source) return name;
      if (!('metric' in source) || !usesTraceMetrics(source.metric)) {
        parts.set(name, source);
        return name;
      }
      const split = splitExpression(this.fill(source.metric, true));
      const inner = split.formula.replace(/\b[a-z]\b/g, (c) => {
        const query = split.queries[c.charCodeAt(0) - 97]!;
        const traced = traceMetric(query, this.todos);
        const key = `${name}__${c}`;
        parts.set(key, traced ? { search: { source: traced.source, query: traced.query, ...(traced.groupBy ? { groupBy: traced.groupBy } : {}), ...(traced.measure ? { measure: traced.measure } : {}) }, factor: 1 / (traced.scale ?? 1), rate: traced.rate } : { metric: query });
        return key;
      });
      return /^\w+$/.test(inner) ? inner : `(${inner})`;
    });
    if (!parts.size) throw new Unsupported('it has no queries');

    const sources = [...parts];
    const single = /^\w+$/.test(text) ? parts.get(text) : undefined;
    if (single && 'search' in single) return { shown: { queries: [single.search], ...(single.rate ? { formula: 'per_second(a)' } : {}), ...ranking }, scale: 1 / single.factor };
    const metrics = sources.every(([, s]) => 'metric' in s);
    const metric = (query: string): ShownQuery => ({ source: 'metrics', query: metricQuery(this.fill(query, true), this.todos) });
    if (metrics && (single || !scalar || !this.isPlain(text))) {
      const whole = text.replace(/\b[A-Za-z_]\w*\b(?!\s*\()/g, (name) => {
        const query = (parts.get(name) as { metric: string } | undefined)?.metric;
        return query === undefined ? name : single || splitExpression(query).formula === 'a' ? query : `(${query})`;
      });
      try {
        return { shown: { queries: [metric(whole)], ...ranking }, scale: 1 };
      } catch (err) {
        // min(a, b) and max(a, b) work on the results of queries, not inside one.
        if (!(err instanceof Unsupported) || single || !this.isPlain(text)) throw err;
      }
    }
    const letters = new Map(sources.map(([name, s], i) => {
      const letter = 'search' in s && s.rate ? `per_second(${queryName(i)})` : queryName(i);
      const factor = 'search' in s ? s.factor : 1;
      return [name, factor === 1 ? letter : factor > 1 ? `(${letter} * ${factor})` : `(${letter} / ${1 / factor})`];
    }));
    return {
      shown: {
        queries: sources.map(([, s]) => ('search' in s ? s.search : metric(s.metric))),
        formula: plainFormula(text).replace(/\b[A-Za-z_]\w*\b(?!\s*\()/g, (name) => letters.get(name) ?? name),
        ...ranking,
      },
      scale: 1,
    };
  }

  private isPlain(formula: string): boolean {
    try {
      plainFormula(formula);
      return true;
    } catch (err) {
      if (err instanceof Unsupported) return false;
      throw err;
    }
  }

  /** What one request of a widget shows. Something that can't be converted throws when it is asked for. */
  private items(r: Json, scalar: boolean): Array<() => Item> {
    const formats = list(r.conditional_formats);
    const alias = this.fill(str(r.alias), false);
    if (typeof r.q === 'string' && r.q.trim()) {
      const names = new Map(list(r.metadata).map((m) => [str(m.expression).replace(/\s/g, ''), str(m.alias_name)]));
      const parts = splitTop(r.q, ',').map((t) => t.trim()).filter(Boolean);
      return parts.map((text) => () => {
        const { shown, scale } = this.combineText(text, scalar);
        const label = this.fill(names.get(text.replace(/\s/g, '')) ?? '', false) || (parts.length === 1 ? alias : '');
        const reduce = this.reducer(r.aggregator) ?? shown.reduce;
        const limit = num(r.limit);
        return { scale, formats, shown: { ...shown, ...(label ? { alias: label } : {}), ...(reduce ? { reduce } : {}), ...(limit ? { limit } : {}), ...(r.order === 'asc' ? { order: 'asc' as const } : {}) } };
      });
    }
    const queries = list(r.queries).length ? list(r.queries) : isObject(r.query) ? [{ name: 'query', ...r.query }] : [];
    if (queries.length) {
      const formulas = list(r.formulas).length ? list(r.formulas) : queries.map((q): Json => ({ formula: str(q.name) }));
      const sort = obj(r.sort);
      const first = list(sort.order_by)[0];
      return formulas.map((f) => () => {
        const used = queries.filter((q) => new RegExp(`\\b${str(q.name).replace(/\W/g, '\\$&')}\\b`).test(str(f.formula)));
        const { shown, scale } = this.combine(str(f.formula), (name) => {
          const q = queries.find((x) => str(x.name) === name);
          return q && this.source(q);
        }, scalar);
        const metrics = used.filter((q) => str(q.data_source) === 'metrics');
        const reducers = new Set(metrics.map((q) => this.reducer(q.aggregator)).filter((x): x is Reduce => !!x));
        if (scalar && reducers.size > 1) this.todos.add('The queries of a formula combined the time range in different ways: all use the first one\'s now');
        const limit = obj(f.limit);
        const count = num(limit.count) ?? num(sort.count);
        const order = str(limit.order) || str(first?.order);
        const [reduce] = reducers;
        return {
          scale,
          unit: unitOf(f.number_format),
          formats: list(f.conditional_formats).length ? list(f.conditional_formats) : formats,
          shown: {
            ...shown,
            ...(f.alias ? { alias: this.fill(str(f.alias), false) } : {}),
            ...(reduce && metrics.length === used.length ? { reduce } : {}),
            ...(count ? { limit: clamp(count, 1, 500) } : {}),
            ...(order === 'asc' ? { order: 'asc' as const } : {}),
          },
        };
      });
    }
    for (const [key, source] of Object.entries(OLDER) as Array<[keyof typeof OLDER, 'logs' | 'spans' | 'events']>) {
      if (!isObject(r[key])) continue;
      const q = r[key] as Json;
      const computes = list(q.multi_compute).length ? list(q.multi_compute) : [obj(q.compute)];
      return computes.map((compute) => () => {
        const { search, factor } = this.search(source, q, compute) as Extract<Source, { search: unknown }>;
        return { scale: 1 / factor, formats, shown: { queries: [search], ...(alias ? { alias } : {}) } };
      });
    }
    if (isObject(r.apm_stats_query)) {
      const q = r.apm_stats_query;
      const by = q.row_type === 'service' ? ['service'] : ['resource_name'];
      const [tag, value] = str(q.primary_tag).split(':');
      const from: Json = { ...q, operation_name: q.name, resource_name: q.resource, ...(tag && value ? { primary_tag_name: tag, primary_tag_value: value } : {}) };
      return (['hits', 'errors', 'latency_p95'] as const).map((stat, i) => () => ({
        scale: 1,
        shown: { queries: [(this.requestStats(from, stat, by) as Extract<Source, { search: unknown }>).search], alias: ['Requests', 'Errors', 'p95 latency'][i]! },
      }));
    }
    const other = Object.keys(r).find((key) => key.endsWith('_query'))?.replace(/_query$/, '');
    return [() => { throw new Unsupported(other ? `it shows ${OTHER_DATA[other] ?? other.replaceAll('_', ' ')} data` : 'it has no queries'); }];
  }

  /** An expression from before queries had names. */
  private combineText(text: string, scalar: boolean): Omit<Item, 'unit'> {
    if (!scalar && !usesTraceMetrics(text)) return this.combine('q', () => ({ metric: text }), scalar);
    const ranked = call(text);
    const wrapper = ranked && /^(?:top|bottom)/.test(ranked.name) ? ranked : null;
    const { queries, formula } = splitExpression(wrapper ? (wrapper.args[0] ?? '') : text);
    const names = new Map(queries.map((query, i) => [`q${i}`, { metric: query }]));
    const inner = formula.replace(/\b[a-z]\b/g, (c) => `q${c.charCodeAt(0) - 97}`);
    return this.combine(wrapper ? `${wrapper.name}(${[inner, ...wrapper.args.slice(1)].join(', ')})` : inner, (name) => names.get(name), scalar);
  }

  private shown(title: string, requests: Json[], scalar: boolean): Item[] {
    const out: Item[] = [];
    const problems: string[] = [];
    for (const r of requests)
      for (const item of this.items(r, scalar)) {
        try {
          out.push(item());
        } catch (err) {
          if (!(err instanceof Unsupported)) throw err;
          problems.push(err.message);
        }
      }
    if (!out.length) throw new Unsupported(problems[0] ?? 'it has no queries');
    for (const p of problems) this.todos.add(`Part of "${title || this.nameOf(out)}" was left out because ${p}`);
    return out;
  }

  private nameOf(items: Item[]): string {
    const q = items[0]?.shown.queries[0];
    return !q ? '' : q.source === 'metrics' ? (metricName(q.query) ?? 'Metric') : q.source === 'spans' ? 'Requests' : q.source === 'logs' ? 'Logs' : 'Events';
  }

  // -------------------------------------------------------------- widgets

  private chart(title: string, layout: WidgetLayout, items: Item[], definition: Json, display: 'line' | 'area' | 'bars'): WidgetDraft {
    const scale = items.every((i) => i.scale === items[0]!.scale) ? items[0]!.scale : 1;
    const axis = obj(definition.yaxis);
    const bound = (v: unknown) => (num(v) === undefined ? undefined : num(v)! * scale);
    if (axis.scale && axis.scale !== 'linear') this.todos.add('Axes with a logarithmic or other scale became linear');
    const markers = list(definition.markers).flatMap((m) => {
      const numbers = (str(m.value).match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi) ?? []).map(Number);
      const lines = numbers.length > 1 ? numbers.filter((n) => n !== 0) : numbers;
      const label = this.fill(str(m.label), false).trim();
      return lines.map((n, i) => ({ value: n * scale, color: MARKERS[str(m.display_type).split(' ')[0]!] ?? 'gray', ...(label && i === 0 ? { label: label.slice(0, 100) } : {}) }));
    });
    return timeseries(title || this.nameOf(items), layout, items.map((i) => i.shown), {
      display,
      stacked: display !== 'line',
      yMin: bound(axis.min),
      yMax: bound(axis.max),
      unit: items.find((i) => i.unit)?.unit,
      legend: definition.show_legend === false ? 'hidden' : 'auto',
      markers: markers.slice(0, 10),
    }, this.todos);
  }

  private value(title: string, layout: WidgetLayout, item: Item, definition: Json, formats: Json[]): WidgetDraft {
    const { shown, scale } = item;
    return queryValue(title || this.nameOf([item]), layout, shown, defaultReducer(shown.queries), {
      unit: str(definition.custom_unit).trim().slice(0, 50) || item.unit,
      precision: num(definition.precision) === undefined ? undefined : clamp(Math.round(num(definition.precision)!), 0, 6),
      conditionalFormats: formats.flatMap((f) => {
        const color = colorNamed(f.palette);
        const value = num(f.value);
        return color && value !== undefined && ['>', '>=', '<', '<='].includes(str(f.comparator)) ? [{ comparator: str(f.comparator), value: value * scale, color }] : [];
      }).slice(0, 10),
    }, this.todos);
  }

  private ranking(title: string, layout: WidgetLayout, items: Item[]): WidgetDraft {
    const shown = items.map((i) => i.shown);
    return toplist(title || this.nameOf(items), layout, shown, defaultReducer(shown.flatMap((s) => s.queries)), items.find((i) => i.unit)?.unit, this.todos);
  }

  private columns(title: string, layout: WidgetLayout, items: Item[]): WidgetDraft {
    const shown = items.map((i) => i.shown);
    return table(title || this.nameOf(items), layout, shown, defaultReducer(shown.flatMap((s) => s.queries)), items.find((i) => i.unit)?.unit, this.todos);
  }

  private events(title: string, layout: WidgetLayout, query: unknown): WidgetDraft {
    this.todos.add('Lists of events became charts of their number: the events themselves are on the Events page');
    const search = eventSearch(this.fill(str(query), true).trim());
    return timeseries(title || 'Events', layout, [{ queries: [{ source: 'events', query: search === '*' ? '' : search }] }], { display: 'bars', stacked: true, legend: 'auto', markers: [] }, this.todos);
  }

  private logs(title: string, layout: WidgetLayout, query: unknown, columns: string[]): WidgetDraft {
    const search = this.fill(str(query), true).trim();
    const kept = columns.map((c) => LOG_COLUMNS[c] ?? c.replace(/^tag_/, '')).filter((c) => !OWN_COLUMNS.has(c));
    return { type: 'log_stream', title: title || 'Logs', layout, options: { query: search === '*' ? '' : search, columns: [...new Set(kept)].slice(0, 10), limit: 50 } };
  }

  private monitors(title: string, layout: WidgetLayout, d: Json): WidgetDraft {
    const text = this.fill(str(d.query), false);
    const states: Record<string, string> = { alert: 'down', warn: 'degraded', ok: 'up', 'no data': 'pending' };
    const statuses = [...text.matchAll(/\b(?:group_)?status:(?:"([^"]+)"|\(([^)]*)\)|(\S+))/gi)]
      .flatMap((m) => (m[1] ?? m[2] ?? m[3])!.split(/\s+OR\s+/i))
      .map((s) => states[s.replace(/"/g, '').trim().toLowerCase()])
      .filter((s): s is string => !!s);
    const rest = text.replace(/\b(?:group_)?status:(?:"[^"]+"|\([^)]*\)|\S+)/gi, '').replace(/\btag:/g, '').replace(/[()"]/g, ' ');
    const terms = rest.split(/\s+/).filter((t) => t && !/^(?:AND|OR|NOT)$/i.test(t));
    if (terms.length > 1) this.todos.add(`A list of monitors was filtered by "${str(d.query)}": it matches only "${terms[0]}" now`);
    return {
      type: 'monitor_summary',
      title: title || 'Monitors',
      layout,
      options: { display: d.display_format === 'counts' ? 'counts' : d.display_format === 'list' ? 'list' : 'both', ...(terms[0] ? { query: terms[0].slice(0, 200) } : {}), ...(statuses.length ? { statuses: [...new Set(statuses)] } : {}) },
    };
  }

  private convert(d: Json, title: string, layout: WidgetLayout): WidgetDraft[] {
    const type = str(d.type);
    const requests = list(d.requests);
    if (str(obj(d.time).live_span)) this.todos.add('Some graphs had a time range of their own: all follow the dashboard now');
    switch (type) {
      case 'timeseries': {
        const kinds = new Set(requests.map((r) => str(r.display_type) || 'line'));
        if (kinds.size > 1) this.todos.add('Graphs that mixed lines, areas and bars show one of them');
        if (requests.some((r) => r.on_right_yaxis)) this.todos.add('Second axes were left out: every line uses the left axis');
        if (list(d.events).length) this.todos.add('Events drawn over graphs were left out');
        return [this.chart(title, layout, this.shown(title, requests, false), d, kinds.has('bars') ? 'bars' : kinds.has('area') ? 'area' : 'line')];
      }
      case 'heatmap':
      case 'distribution': {
        this.todos.add('Heat maps and distributions became line charts');
        const spread = requests.flatMap((r) =>
          list(r.queries).concat(isObject(r.query) ? [r.query] : []).filter((q) => q.stat === 'latency_distribution').flatMap((q) => ['p50', 'p95', 'p99'].map((p): Json => ({ queries: [{ ...q, name: p, stat: `latency_${p}` }], formulas: [{ formula: p, alias: p }] }))));
        return [this.chart(title, layout, this.shown(title, spread.length ? spread : requests, false), d, 'line')];
      }
      case 'query_value': {
        const [item] = this.shown(title, requests, true);
        return [this.value(title, layout, item!, d, item!.formats ?? [])];
      }
      case 'toplist':
      case 'bar_chart':
      case 'treemap':
      case 'sunburst':
      case 'geomap':
        return [this.ranking(title, layout, this.shown(title, requests, true))];
      case 'query_table':
        return [this.columns(title, layout, this.shown(title, requests, true))];
      case 'hostmap':
        return [this.ranking(title, layout, this.shown(title, [obj(obj(d.requests).fill)], true))];
      case 'scatterplot': {
        const r = obj(d.requests);
        if (isObject(r.table)) return [this.columns(title, layout, this.shown(title, [{ ...r.table, formulas: list(r.table.formulas).map((f) => ({ ...f, alias: f.alias ?? f.dimension })) }], true))];
        const label = (axis: 'x' | 'y') => str(obj(d[`${axis}axis`]).label) || axis;
        return [this.columns(title, layout, this.shown(title, (['x', 'y'] as const).map((axis) => ({ ...obj(r[axis]), alias: label(axis) })), true))];
      }
      case 'change':
        return [this.change(title, layout, requests)];
      case 'check_status': {
        const scope = [...texts(d.tags), str(d.group)].map((t) => this.fill(t, true)).filter((t) => t && t !== '*').join(',') || '*';
        const shown: Shown = { queries: [{ source: 'metrics', query: `max:${str(d.check)}.status{${scope}}` }], reduce: 'last' };
        const formats = [{ comparator: '>=', value: 3, palette: 'gray' }, { comparator: '>=', value: 2, palette: 'red' }, { comparator: '>=', value: 1, palette: 'yellow' }, { comparator: '<', value: 1, palette: 'green' }];
        return [this.value(title || str(d.check), layout, { shown, scale: 1 }, { precision: 0 }, formats)];
      }
      case 'note':
      case 'free_text': {
        const draft = note(title, layout, this.fill(str(d.content ?? d.text), false), background(d.background_color));
        const align = str(d.text_align);
        return [{ ...draft, options: { ...draft.options, align: ['center', 'right'].includes(align) ? align : 'left' } }];
      }
      case 'image':
      case 'iframe': {
        const url = str(d.url);
        if (!/^https?:/.test(url)) {
          this.todos.add('Pictures from Datadog\'s own server were left out');
          return [];
        }
        return [note(title, layout, `[${type === 'image' ? 'Picture' : 'Page'}](${url})`)];
      }
      case 'log_stream':
        return [this.logs(title, layout, d.query, texts(d.columns))];
      case 'list_stream': {
        const query = obj(requests[0]?.query);
        const kind = str(query.data_source);
        if (/^logs?_(?:stream|pattern_stream|transaction_stream)$/.test(kind)) return [this.logs(title, layout, query.query_string, list(requests[0]?.columns).map((c) => str(c.field)))];
        if (/^events?_stream$/.test(kind)) return [this.events(title, layout, query.query_string)];
        throw new Unsupported(`it is a list of ${kind.replace(/_stream$/, '').replaceAll('_', ' ') || 'other'} data`);
      }
      case 'event_stream':
      case 'event_timeline':
        return [this.events(title, layout, d.query)];
      case 'alert_graph':
      case 'alert_value':
        return [this.monitor(title, layout, d, type)];
      case 'manage_status':
        return [this.monitors(title, layout, d)];
      case 'trace_service': {
        const q = { env: d.env, service: d.service, operation_name: d.span_name };
        const stats = (names: Array<[string, string]>) => names.map(([stat, alias]): Json => ({ queries: [{ ...q, data_source: 'apm_resource_stats', name: 'q', stat }], formulas: [{ formula: 'q', alias }] }));
        const name = title || this.fill(str(d.service), false);
        const half = { ...layout, w: layout.w / 2 };
        return [
          this.chart(`${name}: requests`, half, this.shown(name, stats([['hits', 'Requests'], ['errors', 'Errors']]), false), {}, 'bars'),
          this.chart(`${name}: latency`, { ...half, x: layout.x + half.w }, this.shown(name, stats([['latency_p50', 'p50'], ['latency_p95', 'p95'], ['latency_p99', 'p99']]), false), {}, 'line'),
        ];
      }
      case 'split_group': {
        const by = list(obj(d.split_config).split_dimensions).map((s) => str(s.one_graph_per)).join(', ');
        this.todos.add(`"${title || 'A graph'}" was repeated for each ${by || 'value'}: it is one graph now, so group its query by ${by || 'that tag'}`);
        const source = obj(d.source_widget_definition);
        return this.convert(source, title || this.fill(str(source.title), false), layout);
      }
      default:
        throw new Unsupported(NO_EQUIVALENT[type] ?? `Opsvorn has no widget like "${type.replaceAll('_', ' ')}"`);
    }
  }

  /** A table of each group's value now and its difference to an earlier time. */
  private change(title: string, layout: WidgetLayout, requests: Json[]): WidgetDraft {
    const r = requests[0] ?? {};
    const [item] = this.shown(title, [{ ...r, ...(list(r.formulas)[0] ? { formulas: [list(r.formulas)[0]!] } : {}) }], true);
    const [now, ...others] = item!.shown.queries;
    if (!now || now.source !== 'metrics' || others.length) throw new Unsupported('only a single metric can be compared with an earlier time');
    const compare = str(r.compare_to) || 'hour_before';
    const before: ShownQuery = { source: 'metrics', query: metricQuery(`${compare in TIMESHIFTS ? compare : 'hour_before'}(${now.query})`, this.todos) };
    const relative = r.change_type === 'relative';
    const order = r.order_dir === 'asc' ? 'asc' : 'desc';
    const reduce = item!.shown.reduce ?? 'avg';
    return table(title || this.nameOf([item!]), layout, [
      { queries: [now, before], formula: relative ? '(a - b) / b * 100' : 'a - b', alias: `Change since the ${TIMESHIFTS[compare] ?? 'hour'} before${relative ? ' (%)' : ''}`, reduce, order },
      { queries: [now], alias: 'Now', reduce },
    ], reduce, undefined, this.todos);
  }

  private monitor(title: string, layout: WidgetLayout, d: Json, type: string): WidgetDraft {
    const config = this.found.monitors.get(str(d.alert_id));
    const queries = (config?.queries as ShownQuery[] | undefined) ?? [];
    if (!config || !queries.length) throw new Unsupported(`it shows monitor ${str(d.alert_id)}, which isn't in this import`);
    const shown: Shown = { queries: queries.map(({ source, query, groupBy, measure }) => ({ source, query, ...(groupBy ? { groupBy } : {}), ...(measure ? { measure } : {}) })), ...(config.formula ? { formula: str(config.formula) } : {}) };
    if (type === 'alert_value') return this.value(title, layout, { shown, scale: 1 }, { ...d, custom_unit: d.unit }, []);
    const limits = obj(config.thresholds);
    const markers = (['critical', 'warning'] as const).flatMap((k) => (num(limits[k]) === undefined ? [] : [{ value: num(limits[k])!, color: k === 'critical' ? 'red' : 'amber' }]));
    return timeseries(title || this.nameOf([{ shown, scale: 1 }]), layout, [shown], { display: 'line', stacked: false, legend: 'auto', markers }, this.todos);
  }

  /** The widgets of a dashboard or group in Opsvorn's columns, and how many of Datadog's columns each one is wide. */
  private place(widgets: Json[], width: number, free = false): Array<{ definition: Json; layout: WidgetLayout; width: number }> {
    const own = widgets.map((w) => obj(w.layout));
    const known = own.every((l) => num(l.x) !== undefined && num(l.y) !== undefined && num(l.width) && num(l.height));
    const reach = Math.max(...own.map((l) => (num(l.x) ?? 0) + (num(l.width) ?? 0)), 1);
    const total = free ? reach : Math.max(width, reach);
    const [across, down] = [GRID_COLUMNS / total, free ? 25 / total : 2];
    const flowing = known ? [] : flowLayout(widgets.map((w) => (['group', 'powerpack'].includes(str(obj(w.definition).type)) ? { w: GRID_COLUMNS, h: 4 } : { w: 4, h: 4 })));
    return widgets.map((w, i) => ({
      definition: obj(w.definition),
      width: num(own[i]!.width) ?? GRID_COLUMNS,
      layout: known ? { x: num(own[i]!.x)! * across, y: num(own[i]!.y)! * down, w: num(own[i]!.width)! * across, h: num(own[i]!.height)! * down } : flowing[i]!,
    }));
  }

  /** A group that shows a powerpack, whose variables follow the dashboard or have the values given here. */
  private linked(definition: Json, { document, group }: Required<Pack>, title: string, layout: WidgetLayout): WidgetDraft {
    const own = new Map(list(obj(definition.template_variables).controlled_by_powerpack).map((v) => [str(v.name), texts(v.values)]));
    const values = document.variables.map(({ original, as }) => {
      const fixed = own.get(original);
      const outer = fixed ? undefined : this.variables.find((x) => x.original === original && x.tag);
      if (outer) this.handedOn.set(outer.name, as);
      return [as.name, outer ? `$${outer.name}` : fixed?.length === 1 ? fixed[0]! : fixed ? '*' : as.default];
    });
    return {
      type: 'group',
      title: title || this.fill(str(group.title), false) || 'Group',
      layout: { ...layout, h: 3 },
      options: { color: background(definition.background_color ?? group.background_color), powerpack: document.name, ...(values.length ? { values: Object.fromEntries(values) } : {}) },
    };
  }

  private draft(definition: Json, layout: WidgetLayout, width: number): WidgetDraft[] {
    const title = definition.show_title === false ? '' : this.fill(str(definition.title), false).slice(0, 200);
    const type = str(definition.type);
    try {
      const pack = type === 'powerpack' ? this.found.powerpacks.get(str(definition.powerpack_id)) : undefined;
      if (pack?.document) return [this.linked(definition, pack as Required<Pack>, title, layout)];
      const group = pack?.group ?? (type === 'group' ? definition : undefined);
      if (group) {
        const children = this.place(list(group.widgets), width).flatMap((c) => this.draft(c.definition, c.layout, c.width));
        return [{ type: 'group' as WidgetType, title: title || this.fill(str(group.title), false) || 'Group', layout, options: { color: background(definition.background_color ?? group.background_color) }, children }];
      }
      if (type === 'powerpack') throw new Unsupported('its powerpack isn\'t in this import: add the answer of GET /api/v2/powerpacks');
      return this.convert(definition, title, layout);
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      this.todos.add(`"${title || type.replaceAll('_', ' ')}" wasn't imported because ${err.message}`);
      return [untranslated(title || type.replaceAll('_', ' '), layout, err.message, originals(definition))];
    }
  }

  private converted(kind: 'dashboard' | 'powerpack'): DashboardDraft {
    const { d } = this;
    const title = str(d.title).trim() || `Datadog ${kind}`;
    const widgets = this.place(list(d.widgets), GRID_COLUMNS, d.layout_type === 'free').flatMap((w) => this.draft(w.definition, w.layout, w.width));
    return {
      title,
      description: str(d.description) || undefined,
      tags: cleanTags(texts(d.tags)),
      variables: this.templateVariables(widgets),
      widgets,
      todos: this.todos,
      from: `datadog:${kind}:${str(d.id) || title}`,
    };
  }

  dashboard(b: ImportBuilder): void {
    const draft = this.converted('dashboard');
    if (!draft.widgets.length) return b.skip('The dashboard has no widgets', draft.title, 'Dashboard');
    if (list(this.d.template_variable_presets).length) this.todos.add('Saved views (sets of variable values) were left out');
    addDashboard(b, draft);
  }

  powerpack(b: ImportBuilder): Pack['document'] {
    const draft = this.converted('powerpack');
    if (!draft.widgets.length) return void b.skip('The powerpack has no widgets', draft.title, 'Powerpack');
    const name = addPowerpack(b, draft);
    if (name) return { name, variables: draft.variables!.map((as) => ({ original: this.variables.find((v) => v.name === as.name)!.original, as })) };
    b.skip('The powerpack has too many widgets for one of Opsvorn, so its dashboards got copies of them', draft.title, 'Powerpack');
  }
}

/** Dashboards come after the powerpacks they show. */
export function addDatadogDashboards(b: ImportBuilder, dashboards: Json[], found: Found): void {
  for (const [id, pack] of found.powerpacks) {
    const { name, description, tags, template_variables } = pack.attributes;
    pack.document = new Board({ id, title: name || pack.name, description, tags, template_variables, widgets: pack.group.widgets }, found).powerpack(b);
  }
  for (const d of dashboards) new Board(d, found).dashboard(b);
}
