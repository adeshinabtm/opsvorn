import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useSearchParams } from 'react-router';
import type { SyncMethod } from 'recharts';
import {
  applyQueryVariables,
  applyVariables,
  isDataWidget,
  isScalarWidget,
  variableRefs,
  WIDGET_META,
  type Comparator,
  type ConditionalFormat,
  type DashboardInput,
  type DataWidget,
  type TemplateVariable,
  type VariableValues,
  type Widget,
  type WidgetColor,
  type WidgetQuery,
} from '@shared/dashboards';
import { compactNumber, formatMetricValue, unitFamily } from '@shared/metrics';
import { groupKey, MIN_STEP_MS, type QueryRequest, type QueryResultSeries, type QuerySource } from '@shared/query';
import { CHART_COLORS } from '../../components/charts';
import { detectParams } from '../explorer/sqlText';

// ---------------------------------------------------------------- favorites (per browser)

const FAVORITES_KEY = 'vigil.dashboards.favorites';
const favoriteListeners = new Set<() => void>();
let favoriteCache: string[] | null = null;

function readFavorites(): string[] {
  if (favoriteCache) return favoriteCache;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]');
    favoriteCache = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    favoriteCache = [];
  }
  return favoriteCache;
}

function subscribeFavorites(listener: () => void) {
  favoriteListeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== FAVORITES_KEY) return;
    favoriteCache = null;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    favoriteListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function toggleFavorite(id: string) {
  const current = readFavorites();
  favoriteCache = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favoriteCache));
  } catch {
    // Storage can be unavailable (private mode); the star still works for this page view.
  }
  favoriteListeners.forEach((l) => l());
}

export function useFavorites(): ReadonlySet<string> {
  const list = useSyncExternalStore(subscribeFavorites, readFavorites);
  return useMemo(() => new Set(list), [list]);
}

// ---------------------------------------------------------------- export

export function dashboardInput(d: DashboardInput): DashboardInput {
  return { title: d.title, description: d.description, tags: d.tags, defaultRange: d.defaultRange, variables: d.variables, widgets: d.widgets };
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'dashboard'
  );
}

export function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportDashboard(d: DashboardInput) {
  downloadJson(`${slugify(d.title)}.json`, dashboardInput(d));
}

// ---------------------------------------------------------------- template variable selection

export const variableParam = (name: string) => `var_${name}`;

/** Selected variable values: `?var_<name>=` in the URL, else the variable's default. */
export function useVariableSelection(variables: TemplateVariable[]) {
  const [params, setParams] = useSearchParams();
  const key = JSON.stringify(variables.map((v) => [v.name, params.get(variableParam(v.name)) || v.default]));
  const values = useMemo<VariableValues>(() => Object.fromEntries(JSON.parse(key) as Array<[string, string]>), [key]);
  /** Sets several variables in one URL update (an empty value or the default clears the parameter). */
  const setValues = useCallback(
    (patch: VariableValues) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [name, value] of Object.entries(patch)) {
            const def = variables.find((v) => v.name === name)?.default;
            if (!value || value === def) next.delete(variableParam(name));
            else next.set(variableParam(name), value);
          }
          return next;
        },
        { replace: true },
      );
    },
    [variables, setParams],
  );
  return { values, setValues };
}

/** Texts of a widget that may reference `$variables`. */
function widgetVariableTexts(w: Widget): string[] {
  const texts = [w.title];
  if (isDataWidget(w)) for (const q of w.options.queries) texts.push(q.query);
  else if (w.type === 'log_stream') texts.push(w.options.query);
  else if (w.type === 'note') texts.push(w.options.text);
  else if (w.type === 'plugin_datasource') texts.push(...Object.values(w.options.query).filter((v): v is string => typeof v === 'string'));
  else if (w.type === 'sql' && w.options.sql) texts.push(...detectParams(w.options.sql).map((name) => `$${name}`));
  return texts;
}

/** How many widgets reference each variable. */
export function variableUsage(widgets: Widget[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of widgets) for (const name of new Set(widgetVariableTexts(w).flatMap(variableRefs))) out.set(name, (out.get(name) ?? 0) + 1);
  return out;
}

/** Rewrites `$old` references to `$new` in widget titles, queries and notes. */
export function renameVariableRefs(widgets: Widget[], renames: Record<string, string>): Widget[] {
  const names = Object.keys(renames).filter((k) => renames[k] && renames[k] !== k);
  if (!names.length) return widgets;
  const re = new RegExp(`\\$(${names.join('|')})(?![a-z0-9_])`, 'g');
  const sub = (text: string) => text.replace(re, (_m, name: string) => `$${renames[name]}`);
  return widgets.map((w): Widget => {
    const title = sub(w.title);
    if (isDataWidget(w)) return { ...w, title, options: { ...w.options, queries: w.options.queries.map((q) => ({ ...q, query: sub(q.query) })) } } as Widget;
    if (w.type === 'log_stream') return { ...w, title, options: { ...w.options, query: sub(w.options.query) } };
    if (w.type === 'note') return { ...w, title, options: { ...w.options, text: sub(w.options.text) } };
    if (w.type === 'plugin_datasource') {
      const query = Object.fromEntries(Object.entries(w.options.query).map(([key, v]) => [key, typeof v === 'string' ? sub(v) : v]));
      return { ...w, title, options: { ...w.options, query } };
    }
    if (w.type === 'sql' && w.options.sql) {
      const sql = w.options.sql.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (match, name: string) => names.includes(name) ? `{{${renames[name]}}}` : match);
      const params = Object.fromEntries(Object.entries(w.options.params ?? {}).map(([k, v]) => [names.includes(k) ? renames[k] : k, v]));
      return { ...w, title, options: { ...w.options, sql, params } };
    }
    return { ...w, title };
  });
}

// ---------------------------------------------------------------- queries

export interface Range {
  from: number;
  to: number;
}

/** Buckets per series for a widget `widthPx` wide (about one per 4 px), rounded so small resizes keep the cache. */
export function maxPointsFor(widthPx: number): number {
  const raw = Math.round(widthPx / 4 / 25) * 25;
  return Math.min(1500, Math.max(30, raw || 30));
}

// The seam would also pick 15 s, which the metrics store (10 s granules) widens to 20 s with a
// warning on the widget, so widgets ask for a step from this ladder explicitly.
const WIDGET_STEPS_S = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** The bucket size for a widget query: the smallest step on the ladder giving at most `maxPoints` buckets. */
export function widgetStep(rangeMs: number, maxPoints: number): number {
  const floor = Math.max(MIN_STEP_MS, rangeMs / Math.max(1, maxPoints));
  const s = WIDGET_STEPS_S.find((x) => x * 1000 >= floor);
  return s ? s * 1000 : Math.ceil(floor / 86_400_000) * 86_400_000;
}

/** The seam request for a data widget, or why it cannot run yet. */
export function widgetRequest(w: DataWidget, values: VariableValues, range: Range, widthPx: number): { request: QueryRequest | null; pending: string | null } {
  const empty = w.options.queries.find((q) => q.source === 'metrics' && !q.query.trim());
  if (empty) return { request: null, pending: w.options.queries.length > 1 ? `Pick a metric for query ${empty.name}` : 'Pick a metric to graph' };
  // Scalar widgets need every query's series (hidden ones feed their formulas) and no point-wise formulas.
  const scalar = isScalarWidget(w);
  const formulas = scalar ? [] : w.options.formulas.filter((f) => f.formula.trim()).map((f) => ({ formula: f.formula.trim(), ...(f.alias?.trim() ? { alias: f.alias.trim() } : {}) }));
  const maxPoints = maxPointsFor(widthPx);
  return {
    request: {
      from: range.from,
      to: range.to,
      queries: w.options.queries.map((q) => ({ ...applyQueryVariables(q, values), ...(scalar ? { hidden: false } : {}) })),
      ...(formulas.length ? { formulas } : {}),
      step: widgetStep(range.to - range.from, maxPoints),
      maxPoints,
    },
    pending: null,
  };
}

/** Which query or formula a seam error names (`Query a: …`, `Formula "a / b": …`). */
export function parseQueryError(message: string): { query?: string; formula?: string; message: string } {
  const q = /^Query ([a-z][a-z0-9_]*): ([\s\S]*)$/.exec(message);
  if (q) return { query: q[1], message: q[2]! };
  const f = /^Formula "([\s\S]*?)": ([\s\S]*)$/.exec(message);
  if (f) return { formula: f[1], message: f[2]! };
  return { message };
}

export const seriesKey = (s: QueryResultSeries) => `${s.query}|${groupKey(s.group)}`;
export const seriesColor = (i: number) => CHART_COLORS[i % CHART_COLORS.length]!;

const STATUS_COLORS: Record<string, string> = {
  emergency: '#fb7185',
  alert: '#fb7185',
  critical: '#fb7185',
  error: '#fb7185',
  '5xx': '#fb7185',
  warn: '#fbbf24',
  warning: '#fbbf24',
  '4xx': '#fbbf24',
  notice: '#38bdf8',
  info: '#38bdf8',
  '3xx': '#38bdf8',
  ok: '#34d399',
  '2xx': '#34d399',
  debug: '#71717a',
  trace: '#71717a',
};

/** Series grouped by status alone keep the usual status colors (errors red, warnings amber…). */
export function groupColor(group: Record<string, string>, i: number): string {
  const keys = Object.keys(group);
  const status = keys.length === 1 && keys[0] === 'status' ? STATUS_COLORS[group.status!.toLowerCase()] : undefined;
  return status ?? seriesColor(i);
}

/** The unit to format a widget's values with: the widget's own, else the first series'. */
export function effectiveUnit(unit: string | undefined, series: QueryResultSeries[]): string | undefined {
  return unit?.trim() || series.find((s) => s.unit)?.unit || undefined;
}

/** Formats a reduced value: plain numbers with `precision` fraction digits, units via the metrics formatter. */
/** How the unitless values of one list or table column are written so that they line up. */
export interface ValueScale {
  /** The largest absolute value: once it needs the compact form ("171k"), every value uses it ("98.5k"). */
  magnitude: number;
  /** Decimals every value shows: the most any of them needs at the precision ("1.00" next to "0.37"). */
  digits: number;
}

export function valueScale(values: (number | null | undefined)[], precision = 2): ValueScale {
  let magnitude = 0;
  let digits = 0;
  for (const v of values) {
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    magnitude = Math.max(magnitude, Math.abs(v));
    const decimals = v.toFixed(precision).split('.')[1]?.replace(/0+$/, '') ?? '';
    digits = Math.max(digits, decimals.length);
  }
  return { magnitude, digits };
}

/** A widget value in its unit; `scale` lines up the values of a list or column (see valueScale). */
export function formatWidgetValue(v: number | null | undefined, unit: string | undefined, precision = 2, scale?: ValueScale): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (!unit) {
    if (Math.abs(scale?.magnitude ?? v) >= 1e5) return compactNumber(v);
    return v.toLocaleString(undefined, { minimumFractionDigits: Math.min(scale?.digits ?? 0, precision), maximumFractionDigits: precision });
  }
  if (unitFamily(unit) === 'percent') return `${v.toFixed(precision)}%`;
  return formatMetricValue(v, unit);
}

const COMPARE: Record<Comparator, (a: number, b: number) => boolean> = {
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
};

/** The first conditional format whose rule the value meets. */
export function matchFormat(v: number | null, formats: ConditionalFormat[]): ConditionalFormat | null {
  if (v === null) return null;
  return formats.find((f) => COMPARE[f.comparator](v, f.value)) ?? null;
}

export const COLOR_META: Record<WidgetColor, { label: string; text: string; tint: string; hex: string; dot: string }> = {
  green: { label: 'Green', text: 'text-emerald-300', tint: 'bg-emerald-500/[0.07]', hex: '#34d399', dot: 'bg-emerald-400' },
  amber: { label: 'Amber', text: 'text-amber-300', tint: 'bg-amber-500/[0.08]', hex: '#fbbf24', dot: 'bg-amber-400' },
  red: { label: 'Red', text: 'text-rose-300', tint: 'bg-rose-500/[0.08]', hex: '#fb7185', dot: 'bg-rose-500' },
  blue: { label: 'Blue', text: 'text-sky-300', tint: 'bg-sky-500/[0.08]', hex: '#38bdf8', dot: 'bg-sky-400' },
  gray: { label: 'Gray', text: 'text-zinc-300', tint: 'bg-zinc-500/[0.08]', hex: '#a1a1aa', dot: 'bg-zinc-400' },
};

// ---------------------------------------------------------------- titles and links

/** "Spans p95 @duration service:checkout by resource" — a readable name for a query. */
export function describeQuery(q: WidgetQuery): string {
  if (q.source === 'metrics') return q.query.trim() || 'Metric query';
  const what = q.source === 'logs' ? 'Logs' : q.source === 'events' ? 'Events' : 'Spans';
  const m = q.measure ?? { agg: 'count' as const };
  const agg = m.agg === 'count' ? 'count' : m.agg === 'error_rate' ? 'error rate' : `${m.agg === 'cardinality' ? 'unique' : m.agg} ${m.field ?? ''}`.trim();
  const filter = q.query.trim() ? ` ${q.query.trim()}` : '';
  const by = q.groupBy?.length ? ` by ${q.groupBy.join(', ')}` : '';
  return `${what} ${agg}${filter}${by}`;
}

/** The title shown when a widget has none. */
export function autoTitle(w: Widget): string {
  switch (w.type) {
    case 'timeseries':
    case 'query_value':
    case 'toplist':
    case 'table': {
      const q = w.options.queries.find((x) => x.query.trim() || x.source !== 'metrics') ?? w.options.queries[0];
      return q ? describeQuery(q) : WIDGET_META[w.type].label;
    }
    case 'log_stream':
      return w.options.query.trim() ? `Logs · ${w.options.query.trim()}` : 'Latest logs';
    case 'monitor_summary':
      return 'Monitors';
    case 'slo':
      return 'SLO';
    case 'alert_list':
      return `${w.options.status[0]!.toUpperCase()}${w.options.status.slice(1)} alerts`;
    case 'note':
      return '';
    case 'sql':
    case 'plugin_datasource':
    case 'plugin_panel':
      return WIDGET_META[w.type].label;
  }
}

const EXPLORER_PATH: Record<QuerySource, string> = { metrics: '/metrics', logs: '/logs', spans: '/apm/traces', events: '/events' };

export function explorerHref(q: { source: QuerySource; query: string }, range: Range): string {
  const p = new URLSearchParams({ q: q.query, from: String(Math.round(range.from)), to: String(Math.round(range.to)) });
  return `${EXPLORER_PATH[q.source]}?${p.toString()}`;
}

export const SOURCE_LABEL: Record<QuerySource, string> = { metrics: 'Metrics', logs: 'Logs', spans: 'APM spans', events: 'Events' };

export const EXPLORER_LABEL: Record<QuerySource, string> = { metrics: 'Metrics explorer', logs: 'Log explorer', spans: 'Trace explorer', events: 'Events explorer' };

/** Explorer links for a widget's queries, variables substituted. */
export function explorerTargets(w: Widget, values: VariableValues, range: Range): Array<{ name: string; source: QuerySource; href: string }> {
  if (isDataWidget(w))
    return w.options.queries
      .filter((q) => q.source !== 'metrics' || q.query.trim())
      .map((q) => ({ name: q.name, source: q.source, href: explorerHref(applyQueryVariables(q, values), range) }));
  if (w.type === 'log_stream')
    return [{ name: 'logs', source: 'logs', href: explorerHref({ source: 'logs', query: applyVariables(w.options.query, 'logs', values) }, range) }];
  return [];
}

const MONITOR_TYPE: Record<QuerySource, string> = { metrics: 'metric', logs: 'log', spans: 'apm', events: 'event' };

/** `/monitors/new?type=…&def=…` prefilled with the widget's queries (variables substituted). */
export function monitorHref(w: Widget, values: VariableValues): string | null {
  let queries: WidgetQuery[];
  let formula: string | undefined;
  if (isDataWidget(w)) {
    queries = w.options.queries.filter((q) => q.source !== 'metrics' || q.query.trim()).map(({ hidden: _hidden, ...q }) => applyQueryVariables(q, values));
    formula = w.options.formulas.find((f) => f.formula.trim())?.formula.trim();
  } else if (w.type === 'log_stream') {
    queries = [{ name: 'a', source: 'logs', query: applyVariables(w.options.query, 'logs', values), measure: { agg: 'count' } }];
  } else return null;
  if (!queries.length) return null;
  const def = { queries, ...(formula ? { formula } : {}) };
  return `/monitors/new?type=${MONITOR_TYPE[queries[0]!.source]}&def=${encodeURIComponent(JSON.stringify(def))}`;
}

// ---------------------------------------------------------------- charts

/**
 * Crosshair sync across widgets whose buckets differ (each widget picks its own step from its
 * width): point at the nearest bucket in time, and hide the tooltip beyond one bucket away.
 */
export const nearestTimeSync: SyncMethod = (ticks, data) => {
  const t = Number(data.activeLabel);
  if (!Number.isFinite(t) || !ticks.length) return -1;
  let best = -1;
  let bestDistance = Infinity;
  ticks.forEach((tick, i) => {
    const d = Math.abs(Number(tick.value) - t);
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  });
  const spacing = ticks.length > 1 ? Math.abs(Number(ticks[1]!.value) - Number(ticks[0]!.value)) : Infinity;
  return bestDistance <= spacing ? best : -1;
};

// ---------------------------------------------------------------- DOM helpers

/** Layout size of an element (unaffected by transforms such as a modal's zoom-in), kept current. */
export function useElementSize<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setSize((s) => (s.width === el.offsetWidth && s.height === el.offsetHeight ? s : { width: el.offsetWidth, height: el.offsetHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size] as const;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(query).matches,
  );
}
