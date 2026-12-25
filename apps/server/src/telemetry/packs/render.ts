// Renders a pack for one naming scheme and install scope: metric names, types, units and tag keys
// are rewritten on the query AST, so a dashboard written once against the canonical (Datadog)
// names works for data from the OpenTelemetry Collector or Prometheus exporters too.
import {
  filterTerms,
  formatMetricExpr,
  formatTagFilter,
  metricQueries,
  parseTagFilter,
  tryParseMetricExpression,
  type MetricExpr,
  type MetricQueryNode,
  type TagFilter,
} from '../../shared/metrics-query';
import type { NamingScheme, ResolvedPackOptions } from '../../shared/packs';
import { defaultAggregation } from '../../shared/monitorquery';
import { formulaRefs, parseFormula, type NamedQuery, type QuerySource } from '../../shared/query';
import { metricIn, type PackDashboardDef, type PackDef, type PackLogsDef, type PackMetricDef, type PackMonitorDef } from './model';

export interface RenderScope {
  env: string | null;
  service: string | null;
  /** Extra metric filter in the scheme's own tag names, e.g. "cluster:prod". */
  tagFilter: string | null;
}

export const NO_SCOPE: RenderScope = { env: null, service: null, tagFilter: null };

export class PackRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackRenderError';
  }
}

/** Monitor tags are at most 50 characters, so ids stay short (see PACK_ID_RE). */
export const packTag = (packId: string) => `pack:${packId}`;

const span = { start: 0, end: 0 };

function and(a: TagFilter | null, b: TagFilter | null): TagFilter | null {
  if (!a) return b;
  if (!b) return a;
  const items = [...(a.type === 'and' ? a.items : [a]), ...(b.type === 'and' ? b.items : [b])];
  return { type: 'and', items };
}

function hasKey(f: TagFilter | null, key: string): boolean {
  if (!f) return false;
  switch (f.type) {
    case 'and':
    case 'or':
      return f.items.some((i) => hasKey(i, key));
    case 'not':
      return hasKey(f.item, key);
    default:
      return f.key === key;
  }
}

const searchValue = (v: string) => (/^[^\s"():\\]+$/.test(v) ? v : JSON.stringify(v));

export interface Renderer {
  scheme: NamingScheme;
  /** The tag key in this scheme. */
  tag(key: string): string;
  /** The metric's name in this scheme, or null when the scheme lacks it (undeclared names pass through). */
  metric(name: string): string | null;
  /** Rewrites a canonical metric expression; null when it uses a metric the scheme lacks. Throws PackRenderError on syntax errors. */
  metricQuery(text: string, scope?: { env?: boolean; tagFilter?: boolean }): string | null;
  /** Adds the scope's env / service terms to a log or span search. */
  searchQuery(text: string, scope?: { env?: boolean; service?: boolean }): string;
}

export function createRenderer(def: PackDef, scheme: NamingScheme, scope: RenderScope = NO_SCOPE): Renderer {
  const metrics = new Map<string, PackMetricDef>(def.metrics.map((m) => [m.name, m]));
  const tagMap = scheme === def.canonical ? {} : (def.tagMap?.[scheme] ?? {});
  const tag = (key: string) => (Object.prototype.hasOwnProperty.call(tagMap, key) ? tagMap[key]! : key);

  let extra: TagFilter | null = null;
  if (scope.tagFilter?.trim()) {
    try {
      extra = parseTagFilter(scope.tagFilter.trim());
    } catch (err) {
      throw new PackRenderError(`Tag filter: ${(err as Error).message}`);
    }
  }

  const mapFilter = (f: TagFilter | null): TagFilter | null => {
    if (!f) return f;
    switch (f.type) {
      case 'and':
      case 'or':
        return { type: f.type, items: f.items.map((i) => mapFilter(i)!) };
      case 'not':
        return { type: 'not', item: mapFilter(f.item)! };
      case 'tag':
        return { ...f, key: tag(f.key) };
      case 'in':
        return { ...f, key: tag(f.key) };
    }
  };

  const mapQuery = (q: MetricQueryNode, opts: { env: boolean; tagFilter: boolean }): MetricExpr | null => {
    const node: MetricQueryNode = { ...q, filter: mapFilter(q.filter), by: q.by.map(tag) };
    let out: MetricExpr = node;
    const m = metrics.get(q.metric);
    if (m) {
      const a = metricIn(def, m, scheme);
      if (!a) return null;
      node.metric = a.name;
      if (a.filter) {
        try {
          node.filter = and(node.filter, parseTagFilter(a.filter));
        } catch (err) {
          throw new PackRenderError(`Alias filter of ${m.name} (${scheme}): ${(err as Error).message}`);
        }
      }
      // Datadog Agent checks report per-second rates where OpenTelemetry / Prometheus counters arrive as deltas.
      if (m.type === 'rate' && a.type === 'count') node.as = node.as === 'count' ? null : (node.as ?? 'rate');
      else if (m.type === 'count' && a.type === 'rate') node.as = node.as === 'rate' ? null : (node.as ?? 'count');
      // A gauge the scheme only exposes as a cumulative counter (CPU seconds, say) reads as that counter's per-second rate.
      else if (m.type === 'gauge' && a.type === 'count') node.as = node.as ?? 'rate';
      if (a.scale && a.scale !== 1) out = { type: 'binary', op: '*', left: node, right: { type: 'number', value: a.scale, ...span }, ...span };
    }
    if (opts.env && scope.env) {
      const key = tag('env');
      if (!hasKey(node.filter, key)) node.filter = and(node.filter, { type: 'tag', key, value: scope.env });
    }
    if (opts.tagFilter && extra) node.filter = and(node.filter, extra);
    return out;
  };

  const walk = (e: MetricExpr, opts: { env: boolean; tagFilter: boolean }): MetricExpr | null => {
    switch (e.type) {
      case 'query':
        return mapQuery(e, opts);
      case 'neg': {
        const arg = walk(e.arg, opts);
        return arg && { ...e, arg };
      }
      case 'binary': {
        const left = walk(e.left, opts);
        const right = left && walk(e.right, opts);
        return left && right && { ...e, left, right };
      }
      case 'call': {
        const arg = walk(e.arg, opts);
        return arg && { ...e, arg };
      }
      default:
        return e;
    }
  };

  return {
    scheme,
    tag,
    metric(name) {
      const m = metrics.get(name);
      if (!m) return name;
      return metricIn(def, m, scheme)?.name ?? null;
    },
    metricQuery(text, s = {}) {
      const parsed = tryParseMetricExpression(text);
      if (!parsed.ok) throw new PackRenderError(`${parsed.error} in "${text}"`);
      const out = walk(parsed.expr, { env: s.env ?? true, tagFilter: s.tagFilter ?? true });
      return out ? formatMetricExpr(out) : null;
    },
    searchQuery(text, s = {}) {
      const terms: string[] = [];
      if ((s.env ?? true) && scope.env && !/(^|[\s(])env:/.test(text)) terms.push(`env:${searchValue(scope.env)}`);
      if ((s.service ?? true) && scope.service && !/(^|[\s(])service:/.test(text)) terms.push(`service:${searchValue(scope.service)}`);
      const q = text.trim();
      if (!terms.length) return q;
      return q ? `${terms.join(' ')} (${q})` : terms.join(' ');
    },
  };
}

// ---------------------------------------------------------------- queries

function renderNamed(r: Renderer, q: NamedQuery, scope: { env: boolean; service: boolean; tagFilter: boolean }): NamedQuery | null {
  if (q.source === 'metrics') {
    const query = r.metricQuery(q.query, scope);
    return query === null ? null : { ...q, query };
  }
  return { ...q, query: r.searchQuery(q.query, scope) };
}

/** Formulas only keep the queries they can still use. */
function formulaRefsOk(formula: string, names: Set<string>): boolean {
  try {
    return formulaRefs(parseFormula(formula)).every((ref) => names.has(ref));
  } catch {
    return false;
  }
}

/** The legend label a timeseries gives a metric query: its expression up to the tag filter. */
function legendLabel(query: string): string {
  const text = query.trim();
  const brace = text.indexOf('{');
  return brace > 0 ? text.slice(0, brace) : text.split(/\s+by\s+/)[0]!;
}

/**
 * Series a scheme only tells apart by a tag (OpenTelemetry's nginx.connections_current{state:…}
 * for the Agent's nginx.net.reading / writing / waiting) would share a legend label, so they are
 * shown through formulas aliased with the tags that differ.
 */
function labelApart(options: Record<string, unknown>, kept: NamedQuery[]): void {
  const shown = kept.filter((q) => !q.hidden);
  if (shown.length < 2 || shown.some((q) => q.source !== 'metrics')) return;
  const labels = shown.map((q) => legendLabel(q.query));
  if (new Set(labels).size === labels.length) return;
  const terms = shown.map((q) => {
    const parsed = tryParseMetricExpression(q.query);
    const node = parsed.ok ? metricQueries(parsed.expr)[0] : undefined;
    return filterTerms(node?.filter ?? null)?.map((t) => formatTagFilter(t)) ?? [];
  });
  const common = terms.reduce((acc, t) => acc.filter((x) => t.includes(x)));
  const aliases = shown.map((q, i) => {
    const own = terms[i]!.filter((t) => !common.includes(t));
    return (own.length ? `${labels[i]}{${own.join(', ')}}` : q.query.trim()).slice(0, 100);
  });
  if (new Set(aliases).size !== aliases.length) return;
  options.queries = kept.map((q) => ({ ...q, hidden: true }));
  options.formulas = shown.map((q, i) => ({ formula: q.name, alias: aliases[i]! }));
}

// ---------------------------------------------------------------- dashboards

export interface DashboardBody {
  title: string;
  description: string;
  tags: string[];
  defaultRange: string;
  variables: Array<{ name: string; tag: string; source: QuerySource; metric?: string; default: string }>;
  widgets: Array<{ type: string; title: string; layout: { x: number; y: number; w: number; h: number }; options: Record<string, unknown> }>;
}

export interface RenderedDashboard {
  key: string;
  body: DashboardBody;
  /** Widgets left out because the scheme lacks their metrics. */
  dropped: string[];
}

export function renderDashboard(def: PackDef, d: PackDashboardDef, r: Renderer, scope: RenderScope): RenderedDashboard {
  const varNames = new Set(d.variables.map((v) => v.name));
  // A dashboard with an $env / $service variable gets the scope as the variable's default instead.
  const qScope = { env: !varNames.has('env'), service: !varNames.has('service'), tagFilter: true };
  const dropped: string[] = [];
  const widgets: DashboardBody['widgets'] = [];

  for (const w of d.widgets) {
    const [x, y, width, h] = w.layout;
    const options = structuredClone(w.options) as Record<string, unknown>;
    if (Array.isArray(options.queries)) {
      const kept: NamedQuery[] = [];
      for (const q of options.queries as NamedQuery[]) {
        const out = renderNamed(r, q, qScope);
        if (out) kept.push(out);
      }
      const names = new Set(kept.map((q) => q.name));
      const formulas = Array.isArray(options.formulas) ? (options.formulas as Array<{ formula: string }>).filter((f) => formulaRefsOk(f.formula, names)) : [];
      const visible = kept.some((q) => !q.hidden) || formulas.length > 0;
      if (!kept.length || !visible) {
        dropped.push(w.title || w.type);
        continue;
      }
      options.queries = kept;
      if (Array.isArray(options.formulas)) options.formulas = formulas;
      if (w.type === 'timeseries' && !formulas.length) labelApart(options, kept);
      if (options.sort && typeof options.sort === 'object' && !names.has((options.sort as { by: string }).by) && !/^f\d+$/.test((options.sort as { by: string }).by)) {
        options.sort = { ...(options.sort as object), by: kept[0]!.name };
      }
    } else if (w.type === 'log_stream' && typeof options.query === 'string') {
      options.query = r.searchQuery(options.query, qScope);
    }
    widgets.push({ type: w.type, title: w.title, layout: { x, y, w: width, h }, options });
  }

  const variables = d.variables.map((v) => {
    let metric = v.metric;
    if (v.source === 'metrics' && metric) metric = r.metric(metric) ?? def.metrics.map((m) => r.metric(m.name)).find((n): n is string => Boolean(n)) ?? undefined;
    const fallback = v.name === 'env' && scope.env ? scope.env : v.name === 'service' && scope.service ? scope.service : v.default;
    return {
      name: v.name,
      tag: v.source === 'metrics' ? r.tag(v.tag) : v.tag,
      source: v.source,
      ...(metric ? { metric } : {}),
      default: fallback,
    };
  });

  return {
    key: d.key,
    body: {
      title: d.title,
      description: d.description,
      tags: [packTag(def.id)],
      defaultRange: d.defaultRange,
      variables,
      widgets,
    },
    dropped,
  };
}

// ---------------------------------------------------------------- monitors

export interface MonitorBody {
  type: 'metric' | 'log' | 'apm';
  name: string;
  description: string;
  severity: 'critical' | 'high' | 'warning' | 'info';
  tags: string[];
  enabled: boolean;
  serviceId: string | null;
  channelIds: string[];
  config: Record<string, unknown>;
}

const SOURCE_OF = { metric: 'metrics', log: 'logs', apm: 'spans' } as const;

export const monitorName = (def: PackDef, m: PackMonitorDef) => `[${def.name}] ${m.name}`.slice(0, 200);

/** The monitor's create body, or null when the scheme lacks a metric it needs. */
export function renderMonitor(
  def: PackDef,
  m: PackMonitorDef,
  r: Renderer,
  opts: Pick<ResolvedPackOptions, 'serviceId' | 'channelIds' | 'monitorsEnabled'>,
): MonitorBody | null {
  const source = SOURCE_OF[m.type];
  const raw: NamedQuery[] = m.queries
    ? m.queries.map((q) => ({ name: q.name, source, query: q.query, ...(q.measure ? { measure: q.measure } : {}), ...(q.groupBy ? { groupBy: q.groupBy } : {}), ...(q.hidden ? { hidden: q.hidden } : {}) }))
    : [{ name: 'a', source, query: m.query ?? '', ...(m.measure ? { measure: m.measure } : {}), ...(m.groupBy ? { groupBy: m.groupBy } : {}) }];
  const queries: NamedQuery[] = [];
  for (const q of raw) {
    const out = renderNamed(r, q, { env: true, service: true, tagFilter: true });
    if (!out) return null;
    queries.push(out);
  }
  const tags = [packTag(def.id)];
  return {
    type: m.type,
    name: monitorName(def, m),
    description: m.description,
    severity: m.severity,
    tags,
    enabled: opts.monitorsEnabled,
    serviceId: opts.serviceId,
    channelIds: opts.channelIds,
    config: {
      queries,
      ...(m.formula ? { formula: m.formula } : {}),
      window: m.window,
      aggregation: m.aggregation ?? defaultAggregation(m.type, { queries, formula: m.formula }),
      comparator: m.comparator,
      thresholds: { critical: m.critical, ...(m.warning !== undefined ? { warning: m.warning } : {}) },
      detection: { mode: 'threshold' },
      ...(m.noData ? { noData: m.noData } : {}),
      multiAlert: m.multiAlert,
      notifyOnWarn: m.warning !== undefined,
      // {{group.host}} becomes {{group.instance}} in a scheme that names the tag differently.
      message: m.message?.replace(/\{\{\s*group\.([\w.-]+)\s*\}\}/g, (_, key: string) => `{{group.${r.tag(key)}}}`),
    },
  };
}

// ---------------------------------------------------------------- pipelines

export interface PipelineBody {
  name: string;
  filter: string;
  enabled: boolean;
  processors: Array<Record<string, unknown>>;
}

export const pipelineName = (def: PackDef, l: PackLogsDef) => `${def.name}${l.title ? `: ${l.title}` : ''} (pack)`.slice(0, 100);

export function renderPipeline(def: PackDef, l: PackLogsDef): PipelineBody {
  return { name: pipelineName(def, l), filter: l.filter ?? `source:${l.source}`, enabled: true, processors: structuredClone(l.processors) };
}

// ---------------------------------------------------------------- everything

export interface RenderedPack {
  scheme: NamingScheme;
  dashboards: RenderedDashboard[];
  monitors: Array<{ key: string; body: MonitorBody }>;
  /** Monitors the scheme cannot express. */
  skippedMonitors: string[];
  pipelines: Array<{ key: string; body: PipelineBody }>;
}

/** Renders the selected parts of a pack (options name the dashboards and monitors to include). */
export function renderPack(def: PackDef, opts: ResolvedPackOptions): RenderedPack {
  const scope: RenderScope = { env: opts.env, service: opts.service, tagFilter: opts.tagFilter };
  const r = createRenderer(def, opts.scheme, scope);
  const dashboards = def.dashboards.filter((d) => opts.dashboards.includes(d.key)).map((d) => renderDashboard(def, d, r, scope));
  const monitors: RenderedPack['monitors'] = [];
  const skippedMonitors: string[] = [];
  for (const m of def.monitors.filter((x) => opts.monitors.includes(x.key))) {
    const body = renderMonitor(def, m, r, opts);
    if (body) monitors.push({ key: m.key, body });
    else skippedMonitors.push(m.key);
  }
  const pipelines = opts.pipelines ? def.logs.map((l) => ({ key: l.source, body: renderPipeline(def, l) })) : [];
  return { scheme: opts.scheme, dashboards: dashboards.filter((d) => d.body.widgets.length > 0), monitors, skippedMonitors, pipelines };
}
