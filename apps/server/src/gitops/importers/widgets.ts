import {
  clampLayout, compactLayout, DASHBOARD_LIMITS, defaultReducer, GRID_COLUMNS, groupHeight, layoutsOverlap, type TemplateVariable, variableUsage, type Widget, type WidgetColor, type WidgetLayout, type WidgetType,
} from '../../shared/dashboards';
import { type MetricExpr, tryParseMetricExpression } from '../../shared/metrics-query';
import type { Measure } from '../../shared/query';
import type { QueryResult } from './columns';
import { type ImportBuilder, specProblem } from './common';

/** A widget before its layout is tidied. `children` are the widgets of a group, placed relative to it. */
export interface WidgetDraft {
  type: WidgetType;
  title: string;
  layout: WidgetLayout;
  options: Record<string, unknown>;
  children?: WidgetDraft[];
}

export interface ShownQuery {
  source: 'metrics' | 'logs' | 'spans' | 'events';
  query: string;
  groupBy?: string[];
  measure?: Measure;
  limit?: number;
}

/** One thing a widget shows: a query, or a formula over its queries, which it calls a, b and so on. */
export interface Shown {
  queries: ShownQuery[];
  formula?: string;
  alias?: string;
  /** How a single value or table column combines the time range. */
  reduce?: 'avg' | 'sum' | 'min' | 'max' | 'last';
  order?: 'asc' | 'desc';
  limit?: number;
}

export const queryName = (i: number) => String.fromCharCode(97 + i);

/** The tags that tell the series of a metric expression apart. */
function seriesTags(e: MetricExpr): string[] {
  switch (e.type) {
    case 'query':
      return e.by;
    case 'neg':
      return seriesTags(e.arg);
    case 'binary':
      return [...new Set([...seriesTags(e.left), ...seriesTags(e.right)])];
    case 'call': {
      if (e.name === 'count_not_null' || e.name === 'count_nonzero') return [];
      const tags = seriesTags(e.arg);
      if (e.name === 'combine') return tags.filter((t) => String(e.params[1] ?? '').split(',').includes(t));
      return e.name === 'histogram_quantile' ? tags.filter((t) => t !== 'le') : tags;
    }
    default:
      return [];
  }
}

const tagsOf = (q: ShownQuery): string[] => {
  if (q.source !== 'metrics') return q.groupBy ?? [];
  const parsed = tryParseMetricExpression(q.query);
  return parsed.ok ? seriesTags(parsed.expr) : [];
};

/** Whether something shows one series for each value of a tag, rather than a single one. */
export const isGrouped = (s: Shown) => s.queries.some((q) => tagsOf(q).length > 0);

interface Built {
  queries: Array<Record<string, unknown>>;
  formulas: Array<{ formula: string; alias?: string }>;
  /** The column of each shown item: a query's name or f1, f2… */
  columns: string[];
  reducers: Record<string, string>;
}

function build(shown: Shown[], todos: Set<string>, aliasQueries: boolean): Built {
  const out: Built = { queries: [], formulas: [], columns: [], reducers: {} };
  const known = new Map<string, number>();
  const visible = new Set<number>();
  for (const s of shown) {
    const fresh = s.queries.filter((q) => !known.has(JSON.stringify(q)));
    if (known.size + fresh.length > DASHBOARD_LIMITS.queries || out.formulas.length >= DASHBOARD_LIMITS.formulas) {
      todos.add(`A widget shows ${DASHBOARD_LIMITS.queries} queries at most; the rest were left out`);
      break;
    }
    const names = s.queries.map((q) => {
      const key = JSON.stringify(q);
      if (!known.has(key)) {
        known.set(key, known.size);
        out.queries.push({ name: queryName(known.size - 1), hidden: true, ...q });
      }
      if (s.reduce) out.reducers[queryName(known.get(key)!)] = s.reduce;
      return known.get(key)!;
    });
    if (s.formula || (s.alias && aliasQueries)) {
      const text = (s.formula ?? 'a').replace(/\b[a-z]\b/g, (c) => queryName(names[c.charCodeAt(0) - 97] ?? 0));
      out.formulas.push({ formula: text, ...(s.alias ? { alias: s.alias.slice(0, 100) } : {}) });
      out.columns.push(`f${out.formulas.length}`);
    } else {
      visible.add(names[0]!);
      out.columns.push(queryName(names[0]!));
    }
  }
  out.queries.forEach((q, i) => visible.has(i) && delete q.hidden);
  return out;
}

export interface ValueStyle {
  unit?: string;
  precision?: number;
  conditionalFormats?: Array<{ comparator: string; value: number; color: WidgetColor }>;
}

export function timeseries(title: string, layout: WidgetLayout, shown: Shown[], options: Record<string, unknown>, todos: Set<string>): WidgetDraft {
  const { queries, formulas } = build(shown, todos, true);
  return { type: 'timeseries', title, layout, options: { queries, formulas, ...options } };
}

export function queryValue(title: string, layout: WidgetLayout, shown: Shown, reducer: string, style: ValueStyle, todos: Set<string>): WidgetDraft {
  const { queries, formulas } = build([shown], todos, false);
  return { type: 'query_value', title, layout, options: { queries, formulas, reducer: shown.reduce ?? reducer, sparkline: true, ...style } };
}

export function toplist(title: string, layout: WidgetLayout, shown: Shown[], reducer: string, unit: string | undefined, todos: Set<string>): WidgetDraft {
  const { queries, formulas } = build(shown, todos, shown.length > 1);
  const first = shown[0];
  return {
    type: 'toplist',
    title,
    layout,
    options: { queries, formulas, reducer: first?.reduce ?? reducer, limit: Math.min(100, first?.limit ?? 25), order: first?.order ?? 'desc', unit },
  };
}

export function table(title: string, layout: WidgetLayout, shown: Shown[], reducer: string, unit: string | undefined, todos: Set<string>): WidgetDraft {
  const { queries, formulas, columns, reducers } = build(shown, todos, false);
  const aliases: Record<string, string> = {};
  shown.forEach((s, i) => s.alias && columns[i] && (aliases[columns[i]!] = s.alias.slice(0, 100)));
  const sorted = Math.max(0, shown.findIndex((s) => s.order));
  return {
    type: 'table',
    title,
    layout,
    options: { queries, formulas, reducer, reducers, limit: Math.min(500, shown[0]?.limit ?? 100), sort: { by: columns[sorted] ?? columns[0] ?? 'a', order: shown[sorted]?.order ?? 'desc' }, aliases, unit },
  };
}

/** How a chart of another tool looks. */
export interface Look {
  kind: 'line' | 'area' | 'column' | 'bar' | 'pie' | 'single' | 'table' | 'events';
  stacked?: boolean;
  unit?: string;
  precision?: number;
  formats?: Array<{ comparator: string; value: number; color: WidgetColor }>;
}

/** The widget that shows what a translated query returns in the way the other tool did. */
export function drawResult(title: string, layout: WidgetLayout, r: QueryResult, look: Look, todos: Set<string>): WidgetDraft {
  if (r.events) return { type: 'log_stream', title, layout, options: { query: r.events.query, columns: r.events.columns.slice(0, 10), limit: 100 } };
  const named = r.columns.length > 1;
  const shown: Shown[] = r.columns.map((c, i) => ({
    queries: c.queries,
    formula: c.formula,
    alias: named || c.formula ? c.name : undefined,
    reduce: c.reduce,
    order: (r.sortedBy ? r.sortedBy === c.name : i === 0) ? r.order : undefined,
    limit: r.limit,
  }));
  const first = shown[0]!;
  const column = r.columns[0]!;
  const unit = (column.scale === undefined ? look.unit : undefined) ?? column.unit;
  const precision = look.precision ?? column.precision;
  const reducer = r.overTime && look.kind === 'single' ? 'last' : defaultReducer(first.queries);
  if (r.overTime && look.kind !== 'single') {
    const display = look.kind === 'area' ? 'area' : look.kind === 'column' || look.kind === 'bar' ? 'bars' : 'line';
    return timeseries(title, layout, shown, { display, stacked: look.stacked, unit }, todos);
  }
  if (!isGrouped(first)) {
    if (named) return table(title, layout, shown, reducer, unit, todos);
    const conditionalFormats = look.formats?.map((f) => ({ ...f, value: Number((f.value / (column.scale ?? 1)).toPrecision(12)) }));
    return queryValue(title, layout, first, reducer, { unit, precision, conditionalFormats }, todos);
  }
  if (named || look.kind === 'table' || look.kind === 'events') return table(title, layout, shown, reducer, unit, todos);
  return toplist(title, layout, shown, reducer, unit, todos);
}

/** Notes don't load pictures from elsewhere; they link to them. */
const linked = (text: string) => text.replace(/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)[^)\n]*\)/g, (_all, alt: string, url: string) => (/^data:/i.test(url) ? alt.trim() : `[${alt.trim() || 'Picture'}](${url})`));

export const note = (title: string, layout: WidgetLayout, text: string, color = 'none'): WidgetDraft => ({
  type: 'note',
  title,
  layout,
  options: { text: linked(text).slice(0, DASHBOARD_LIMITS.note) || ' ', align: 'left', color },
});

/** What stands in for a widget that has no equivalent: the reason and the original queries. */
export function untranslated(title: string, layout: WidgetLayout, reason: string, queries: string[]): WidgetDraft {
  const source = queries.filter((q) => q.trim()).map((q) => `\`\`\`\n${q.trim().slice(0, 3000)}\n\`\`\``);
  return note(title, layout, [`**Not imported:** ${reason}.`, ...source].join('\n\n'), 'yellow');
}

/** A name that a variable of a dashboard can have. */
export const variableName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^(?![a-z])/, 'v')
    .slice(0, 31);

/** The field whose value a variable stands for, as the queries that use it show. */
export function variableField(name: string, queries: Array<{ source: string; query: string }>): Pick<TemplateVariable, 'tag' | 'source'> | null {
  for (const q of queries) {
    const field = new RegExp(`([@\\w./-]+)(?::\\(?"?| IN \\()\\$${name}\\b`).exec(q.query)?.[1] ?? (new RegExp(`\\$${name}\\b`).test(q.query) ? 'message' : null);
    if (field) return { tag: field, source: q.source === 'metrics' ? 'metrics' : 'logs' };
  }
  return null;
}

export interface DashboardDraft {
  title: string;
  description?: string;
  tags?: string[];
  defaultRange?: string;
  variables?: TemplateVariable[];
  widgets: WidgetDraft[];
  todos: Set<string>;
  from?: string;
}

/** Adds a dashboard whose every widget is valid: a widget that isn't becomes a note with the reason. */
export function addDashboard(b: ImportBuilder, d: DashboardDraft): void {
  const variables = (d.variables ?? []).slice(0, DASHBOARD_LIMITS.variables);
  const size = (w: Record<string, unknown>) => 1 + (((w.options as { widgets?: unknown[] }).widgets ?? []).length || 0);
  const parts: Array<Array<Record<string, unknown>>> = [[]];
  let count = 0;
  for (const w of finished(d.widgets, variables)) {
    if (count + size(w) > DASHBOARD_LIMITS.widgets && parts[parts.length - 1]!.length) {
      parts.push([]);
      count = 0;
    }
    count += size(w);
    parts[parts.length - 1]!.push(w);
  }
  const title = (d.title.trim() || 'Imported dashboard').slice(0, DASHBOARD_LIMITS.title - 10);
  parts.forEach((widgets, i) => {
    const used = usedVariables(widgets);
    const top = Math.min(0, ...widgets.map((w) => (w.layout as WidgetLayout).y));
    const first = widgets.length ? Math.min(...widgets.map((w) => (w.layout as WidgetLayout).y)) : top;
    const spec = {
      title: parts.length > 1 ? `${title} (${i + 1} of ${parts.length})` : title,
      description: d.description?.slice(0, DASHBOARD_LIMITS.description) || undefined,
      tags: d.tags?.length ? [...new Set(d.tags.map((t) => t.trim().slice(0, 100)).filter(Boolean))].slice(0, DASHBOARD_LIMITS.tags) : undefined,
      defaultRange: d.defaultRange,
      variables: variables.filter((v) => used.has(v.name)),
      widgets: widgets.map((w) => ({ ...w, layout: { ...(w.layout as WidgetLayout), y: (w.layout as WidgetLayout).y - first } })),
    };
    const problem = specProblem('Dashboard', spec);
    if (problem) return b.skip(problem, spec.title, 'Dashboard');
    b.add('Dashboard', b.name('Dashboard', spec.title), spec, { todos: [...d.todos], from: d.from });
  });
}

/** Adds a powerpack and returns the name of its document, or null when it has too many widgets for one. */
export function addPowerpack(b: ImportBuilder, d: DashboardDraft): string | null {
  const widgets = finished(d.widgets, d.variables ?? []);
  const used = usedVariables(widgets);
  const variables = (d.variables ?? []).filter((v) => used.has(v.name));
  const spec = {
    name: d.title.trim().slice(0, 200) || 'Imported powerpack',
    description: d.description?.slice(0, DASHBOARD_LIMITS.description) || undefined,
    tags: d.tags?.length ? d.tags.slice(0, DASHBOARD_LIMITS.tags) : undefined,
    variables,
    widgets,
  };
  if (specProblem('Powerpack', spec)) return null;
  const name = b.name('Powerpack', spec.name);
  b.add('Powerpack', name, spec, { todos: [...d.todos], from: d.from });
  return name;
}

/** Documents name a group's powerpack, where the API has its id. */
const usedVariables = (widgets: Array<Record<string, unknown>>) =>
  variableUsage(widgets.map((w) => {
    const options = w.options as Record<string, unknown>;
    return options.powerpack ? { ...w, options: { ...options, packId: options.powerpack } } : w;
  }) as unknown as Widget[]);

/** Widgets as documents have them: valid, on the grid and without gaps. */
function finished(drafts: WidgetDraft[], variables: TemplateVariable[]): Array<Record<string, unknown>> {
  const items = drafts.map((w, i) => {
    const children = w.children ? finished(w.children, variables) : undefined;
    const layout = onGrid(w.layout);
    if (children) layout.h = groupHeight(children.map((c, j) => ({ id: String(j), layout: c.layout as WidgetLayout })));
    const widget = {
      type: w.type,
      title: w.title.trim().slice(0, DASHBOARD_LIMITS.widgetTitle),
      layout: clampLayout(layout, w.type),
      options: children ? { ...w.options, widgets: children } : w.options,
    };
    const problem = specProblem('Dashboard', { title: 'Import', variables, widgets: [widget] });
    if (!problem || w.type === 'note') return { id: String(i), ...widget };
    const queries = ((w.options.queries ?? []) as Array<{ query?: string }>).map((q) => q.query ?? '');
    const note = untranslated(w.title, layout, problem.replace(/^widgets\[?\.?0\]?\.?\s*/, '').replace(/\.$/, ''), queries);
    return { id: String(i), type: 'note', title: note.title.slice(0, DASHBOARD_LIMITS.widgetTitle), layout: clampLayout(note.layout, 'note'), options: note.options };
  });
  return compactLayout(arranged(items, drafts.map((w) => w.layout))).map(({ id: _id, ...w }) => w);
}

/** Rounds the edges rather than the size, so that neighbours neither overlap nor drift apart. */
function onGrid(l: WidgetLayout): WidgetLayout {
  const [x, y] = [Math.round(l.x), Math.round(l.y)];
  return { x, y, w: Math.round(l.x + l.w) - x, h: Math.round(l.y + l.h) - y };
}

/**
 * Widgets that had to grow to their smallest useful size cover their neighbours. The rows they
 * belong to are then filled again from the left, in reading order, which leaves no holes.
 */
function arranged<T extends { layout: WidgetLayout }>(items: T[], wanted: WidgetLayout[]): T[] {
  const order = items.map((item, i) => ({ i, l: item.layout, want: wanted[i]! })).sort((a, b) => a.want.y - b.want.y || a.want.x - b.want.x);
  const out: WidgetLayout[] = [];
  let top = 0;
  for (let i = 0; i < order.length; ) {
    const band = [order[i]!];
    let end = band[0]!.want.y + band[0]!.want.h;
    for (i++; i < order.length && order[i]!.want.y < end - 0.01; i++) {
      band.push(order[i]!);
      end = Math.max(end, order[i]!.want.y + order[i]!.want.h);
    }
    const shift = top - Math.min(...band.map((b) => b.l.y));
    let placed = band.map((b) => ({ ...b.l, y: b.l.y + shift }));
    if (placed.some((l, j) => placed.some((o, k) => k > j && layoutsOverlap(l, o)))) {
      placed = band.reduce<WidgetLayout[]>((done, { l: { w, h } }) => {
        for (let y = top; ; y++) {
          for (let x = 0; x <= GRID_COLUMNS - w; x++) {
            if (!done.some((d) => layoutsOverlap({ x, y, w, h }, d))) return [...done, { x, y, w, h }];
          }
        }
      }, []);
    }
    band.forEach((b, j) => (out[b.i] = placed[j]!));
    top = Math.max(...placed.map((l) => l.y + l.h));
  }
  return items.map((item, i) => ({ ...item, layout: out[i]! }));
}

/** Places widgets left to right in rows, for tools whose dashboards don't say where a panel goes. */
export function flowLayout(sizes: Array<{ w: number; h: number }>): WidgetLayout[] {
  const out: WidgetLayout[] = [];
  let x = 0;
  let y = 0;
  let row = 0;
  for (const { w, h } of sizes) {
    if (x + w > GRID_COLUMNS) {
      x = 0;
      y += row;
      row = 0;
    }
    out.push({ x, y, w, h });
    x += w;
    row = Math.max(row, h);
  }
  return out;
}
