// Dashboards rendered on the server, for reports and graph snapshots. Every widget runs its saved
// queries and becomes a `Rendered` value, which is drawn as SVG (the whole dashboard or one widget),
// as email-safe HTML (tables that survive clients which strip SVG) and as CSV. With a browser
// configured, `browserCapture` screenshots the public share page instead (PDF and PNG).
import { DateTime } from 'luxon';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { budgetPhrase } from '../shared/slo';
import {
  applyTitleVariables,
  compactLayout,
  flattenWidgets,
  formulaKey,
  formulaSeriesName,
  GRID_COLUMNS,
  GRID_GAP_PX,
  GRID_ROW_PX,
  MAX_WIDGET_NESTING,
  primaryOutputKey,
  scalarOutputs,
  scalarTrend,
  type ConditionalFormat,
  type DataWidget,
  type VariableValues,
  type Widget,
  type WidgetOf,
} from '../shared/dashboards';
import type { PublicStatusSnapshot, ShareTheme } from '../shared/dashshare';
import { compactNumber, formatMetricValue, unitFamily } from '../shared/metrics';
import { groupKey, groupLabel, type NamedQuery, type QueryResultSeries } from '../shared/query';
import { runQueryRequest } from '../telemetry/query';
import { escapeHtml, type MailAttachment } from './mail';
import { createRenderToken, MONITOR_ORDER, savedRequest, statusSnapshot, visibleWidgets } from './public';

type Pt = [number, number | null];
type Layout = Widget['layout'];

interface Base {
  id: string;
  type: string;
  title: string;
  layout: Layout;
}

export interface SeriesLine {
  label: string;
  color: string;
  points: Pt[];
}

export type Rendered =
  | (Base & {
      kind: 'series';
      display: 'line' | 'area' | 'bars';
      stacked: boolean;
      unit?: string;
      lines: SeriesLine[];
      /** Series left out of the drawing. */
      more: number;
      from: number;
      to: number;
      markers: Array<{ value: number; label: string; color: string }>;
      yMin?: number;
      yMax?: number;
    })
  | (Base & { kind: 'value'; value: number | null; text: string; color: string | null; trend: Pt[] | null; caption: string })
  | (Base & { kind: 'list'; unit?: string; rows: Array<{ label: string; value: number; text: string }> })
  | (Base & { kind: 'table'; columns: string[]; numeric: boolean[]; rows: Array<Array<string | number | null>>; text: string[][] })
  | (Base & { kind: 'status'; snapshot: PublicStatusSnapshot })
  | (Base & { kind: 'note'; text: string })
  | (Base & { kind: 'group'; children: Rendered[] })
  | (Base & { kind: 'message'; text: string; error?: string });

export interface RenderInput {
  dashboard: { id: string; title: string; widgets: Widget[] };
  from: number;
  to: number;
  values: VariableValues;
  hiddenKinds: readonly string[];
  /** Only this widget, at full width. */
  widgetId?: string | null;
}

const SERIES_COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c', '#2dd4bf'];
const COLOR_HEX: Record<string, string> = { green: '#10b981', amber: '#f59e0b', red: '#f43f5e', blue: '#0ea5e9', gray: '#71717a' };
const STATUS_HEX: Record<string, string> = { up: '#10b981', down: '#f43f5e', degraded: '#f59e0b', pending: '#a1a1aa', maintenance: '#0ea5e9', paused: '#a1a1aa' };
const SEVERITY_HEX: Record<string, string> = { critical: '#f43f5e', high: '#fb923c', error: '#f43f5e', warning: '#f59e0b', medium: '#f59e0b', low: '#0ea5e9', info: '#0ea5e9' };
const SLO_HEX: Record<string, string> = { ok: '#10b981', warning: '#f59e0b', breached: '#f43f5e' };
const REDUCER_LABEL: Record<string, string> = { avg: 'Average', sum: 'Sum', min: 'Minimum', max: 'Maximum', last: 'Latest' };
const MAX_LINES = 12;

const byPosition = (a: { layout: Layout }, b: { layout: Layout }) => a.layout.y - b.layout.y || a.layout.x - b.layout.x;

async function mapPool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------- values

/** Same rules as the dashboard's widget values (`formatWidgetValue` in the web app). */
export function formatValue(v: number | null | undefined, unit: string | undefined, precision = 2, digits?: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (!unit) {
    if (Math.abs(v) >= 1e5) return compactNumber(v);
    return v.toLocaleString('en-US', { minimumFractionDigits: Math.min(digits ?? 0, precision), maximumFractionDigits: precision });
  }
  if (unitFamily(unit) === 'percent') return `${v.toFixed(precision)}%`;
  return formatMetricValue(v, unit);
}

function fractionDigits(values: number[], precision = 2): number {
  let digits = 0;
  for (const v of values) digits = Math.max(digits, (v.toFixed(precision).split('.')[1] ?? '').replace(/0+$/, '').length);
  return digits;
}

const COMPARE: Record<string, (a: number, b: number) => boolean> = { '>': (a, b) => a > b, '>=': (a, b) => a >= b, '<': (a, b) => a < b, '<=': (a, b) => a <= b };
const matchFormat = (v: number | null, formats: ConditionalFormat[] | undefined) => (v === null ? null : ((formats ?? []).find((f) => COMPARE[f.comparator]?.(v, f.value)) ?? null));

function shortQueryLabel(q: NamedQuery): string {
  const text = q.query.trim();
  if (q.source !== 'metrics') return `${q.source === 'logs' ? 'Logs' : q.source === 'events' ? 'Events' : 'Spans'}${text ? `: ${text}` : ''}`.slice(0, 60);
  const brace = text.indexOf('{');
  return (brace > 0 ? text.slice(0, brace) : text.split(/\s+by\s+/)[0]!) || q.name;
}

interface Output {
  key: string;
  series: string;
  label: string;
}

function widgetOutputs(w: DataWidget, aliases: Record<string, string> = {}): Output[] {
  const out: Output[] = [];
  for (const q of w.options.queries) if (!q.hidden) out.push({ key: q.name, series: q.name, label: aliases[q.name]?.trim() || shortQueryLabel(q) });
  (w.options.formulas ?? []).forEach((f, i) => {
    if (!f.formula.trim()) return;
    const key = formulaKey(i);
    out.push({ key, series: formulaSeriesName(f), label: aliases[key]?.trim() || formulaSeriesName(f) });
  });
  return out;
}

function seriesLabel(s: QueryResultSeries, outputs: Output[]): string {
  const group = groupLabel(s.group);
  const output = outputs.find((o) => o.series === s.query);
  if (!group) return outputs.length > 1 ? (output?.label ?? s.label) : s.label || output?.label || s.query;
  return outputs.length > 1 ? `${output?.label ?? s.query} · ${group}` : group;
}

// ---------------------------------------------------------------- running widgets

/** Runs every widget the viewer may see (or one widget) and returns what to draw, in reading order. */
export async function renderWidgets(ctx: Ctx, input: RenderInput): Promise<Rendered[]> {
  const tree = visibleWidgets(input.dashboard.widgets, new Set(input.hiddenKinds));
  let list: Widget[] = compactLayout([...tree]);
  if (input.widgetId) {
    const one = flattenWidgets(tree).find((w) => w.id === input.widgetId);
    list = one ? [{ ...one, layout: { x: 0, y: 0, w: GRID_COLUMNS, h: Math.max(5, one.layout.h) } } as Widget] : [];
  }
  return mapPool([...list].sort(byPosition), 4, (w) => renderWidget(ctx, w, input, 0));
}

async function renderWidget(ctx: Ctx, w: Widget, input: RenderInput, depth: number): Promise<Rendered> {
  const base: Base = { id: w.id, type: w.type, title: applyTitleVariables(w.title ?? '', input.values).trim(), layout: w.layout };
  try {
    const children = (w.options as { widgets?: unknown } | null)?.widgets;
    if (Array.isArray(children)) {
      const kids = depth < MAX_WIDGET_NESTING ? [...(children as Widget[])].sort(byPosition) : [];
      return { ...base, kind: 'group', children: await mapPool(kids, 2, (c) => renderWidget(ctx, c, input, depth + 1)) };
    }
    switch (w.type) {
      case 'timeseries':
        return await seriesWidget(ctx, w, base, input);
      case 'query_value':
        return await valueWidget(ctx, w, base, input);
      case 'toplist':
        return await toplistWidget(ctx, w, base, input);
      case 'table':
        return await tableWidget(ctx, w, base, input);
      case 'monitor_summary':
      case 'slo':
      case 'alert_list':
        return { ...base, kind: 'status', snapshot: await statusSnapshot(ctx, w) };
      case 'note':
        return { ...base, kind: 'note', text: applyTitleVariables(String(w.options.text ?? ''), input.values) };
      case 'log_stream':
        return { ...base, kind: 'message', text: 'Log streams are not included in reports' };
    }
    // Kinds added later: anything with saved queries is drawn as lines.
    if (savedRequest(w, input.values)) return await seriesWidget(ctx, w, base, input);
    return { ...base, kind: 'message', text: 'Open the dashboard to see this widget' };
  } catch (err) {
    return { ...base, kind: 'message', text: 'This widget could not be loaded', error: errorMessage(err).slice(0, 300) };
  }
}

async function query(ctx: Ctx, w: Widget, input: RenderInput, maxPoints: number) {
  const saved = savedRequest(w, input.values);
  if (!saved) return null;
  return runQueryRequest(ctx, { ...saved, from: input.from, to: input.to, maxPoints });
}

async function seriesWidget(ctx: Ctx, w: Widget, base: Base, input: RenderInput): Promise<Rendered> {
  const res = await query(ctx, w, input, 240);
  if (!res) return { ...base, kind: 'message', text: 'This widget has no query' };
  const o = w.options as Partial<WidgetOf<'timeseries'>['options']>;
  const outputs = Array.isArray(o.queries) ? widgetOutputs(w as DataWidget) : [];
  return {
    ...base,
    kind: 'series',
    display: o.display === 'area' || o.display === 'bars' ? o.display : 'line',
    stacked: Boolean(o.stacked),
    ...(o.unit?.trim() || res.series.find((s) => s.unit)?.unit ? { unit: o.unit?.trim() || res.series.find((s) => s.unit)?.unit } : {}),
    lines: res.series.slice(0, MAX_LINES).map((s, i) => ({ label: seriesLabel(s, outputs), color: SERIES_COLORS[i % SERIES_COLORS.length]!, points: s.points })),
    more: Math.max(0, res.series.length - MAX_LINES),
    from: res.from,
    to: res.to,
    markers: (o.markers ?? []).filter((m) => Number.isFinite(m.value)).map((m) => ({ value: m.value, label: m.label ?? '', color: COLOR_HEX[m.color] ?? '#a1a1aa' })),
    ...(typeof o.yMin === 'number' ? { yMin: o.yMin } : {}),
    ...(typeof o.yMax === 'number' ? { yMax: o.yMax } : {}),
  };
}

async function valueWidget(ctx: Ctx, w: WidgetOf<'query_value'>, base: Base, input: RenderInput): Promise<Rendered> {
  const res = await query(ctx, w, input, 120);
  if (!res) return { ...base, kind: 'message', text: 'This widget has no query' };
  const o = w.options;
  const key = primaryOutputKey(w);
  const scalars = scalarOutputs(w, res, () => o.reducer, true);
  if (scalars.error) return { ...base, kind: 'message', text: scalars.error };
  const s = key ? scalars.outputs[key]?.[0] : undefined;
  const value = s?.value ?? null;
  const format = matchFormat(value, o.conditionalFormats);
  return {
    ...base,
    kind: 'value',
    value,
    text: formatValue(value, o.unit?.trim() || s?.unit, o.precision ?? 2),
    color: format ? (COLOR_HEX[format.color] ?? null) : null,
    trend: o.sparkline ? scalarTrend(w, res, o.reducer) : null,
    caption: `${REDUCER_LABEL[o.reducer] ?? 'Value'} over the range`,
  };
}

async function toplistWidget(ctx: Ctx, w: WidgetOf<'toplist'>, base: Base, input: RenderInput): Promise<Rendered> {
  const res = await query(ctx, w, input, 120);
  if (!res) return { ...base, kind: 'message', text: 'This widget has no query' };
  const o = w.options;
  const key = primaryOutputKey(w);
  const scalars = scalarOutputs(w, res, () => o.reducer);
  if (scalars.error) return { ...base, kind: 'message', text: scalars.error };
  const list = (key ? scalars.outputs[key] : undefined) ?? [];
  const unit = o.unit?.trim() || list.find((s) => s.unit)?.unit;
  const ranked = list
    .filter((s): s is typeof s & { value: number } => s.value !== null && Number.isFinite(s.value))
    .sort((a, b) => (o.order === 'asc' ? a.value - b.value : b.value - a.value))
    .slice(0, o.limit || 10);
  const digits = fractionDigits(ranked.map((r) => r.value));
  return {
    ...base,
    kind: 'list',
    ...(unit ? { unit } : {}),
    rows: ranked.map((s) => ({ label: groupLabel(s.group) || s.label, value: s.value, text: formatValue(s.value, unit, 2, digits) })),
  };
}

async function tableWidget(ctx: Ctx, w: WidgetOf<'table'>, base: Base, input: RenderInput): Promise<Rendered> {
  const res = await query(ctx, w, input, 120);
  if (!res) return { ...base, kind: 'message', text: 'This widget has no query' };
  const o = w.options;
  const outputs = widgetOutputs(w, o.aliases ?? {});
  const scalars = scalarOutputs(w, res, (name) => o.reducers?.[name] ?? o.reducer);
  if (scalars.error) return { ...base, kind: 'message', text: scalars.error };
  const tags: string[] = [];
  const rows = new Map<string, { group: Record<string, string>; values: Record<string, number | null> }>();
  const units: Record<string, string | undefined> = {};
  for (const out of outputs)
    for (const s of scalars.outputs[out.key] ?? []) {
      for (const k of Object.keys(s.group)) if (!tags.includes(k)) tags.push(k);
      const gk = groupKey(s.group);
      let row = rows.get(gk);
      if (!row) rows.set(gk, (row = { group: s.group, values: {} }));
      row.values[out.key] = s.value;
      units[out.key] ??= o.unit?.trim() || s.unit;
    }
  const sort = o.sort ?? { by: outputs[0]?.key ?? '', order: 'desc' };
  const dir = sort.order === 'asc' ? 1 : -1;
  const isTag = tags.includes(sort.by);
  const sorted = [...rows.values()]
    .sort((a, b) => {
      if (isTag) return dir * (a.group[sort.by] ?? '').localeCompare(b.group[sort.by] ?? '', undefined, { numeric: true });
      const av = a.values[sort.by] ?? null;
      const bv = b.values[sort.by] ?? null;
      if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
      return dir * (av - bv);
    })
    .slice(0, o.limit || 25);
  const digits = Object.fromEntries(outputs.map((out) => [out.key, fractionDigits(sorted.map((r) => r.values[out.key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v)))]));
  return {
    ...base,
    kind: 'table',
    columns: [...tags, ...outputs.map((out) => out.label)],
    numeric: [...tags.map(() => false), ...outputs.map(() => true)],
    rows: sorted.map((r) => [...tags.map((t) => r.group[t] ?? ''), ...outputs.map((out) => r.values[out.key] ?? null)]),
    text: sorted.map((r) => [...tags.map((t) => r.group[t] ?? ''), ...outputs.map((out) => formatValue(r.values[out.key], units[out.key], 2, digits[out.key]))]),
  };
}

/** Rendered widgets in reading order, containers followed by their contents. */
export function flattenRendered(items: Rendered[]): Rendered[] {
  const out: Rendered[] = [];
  const walk = (list: Rendered[]) => {
    for (const r of list) {
      out.push(r);
      if (r.kind === 'group') walk(r.children);
    }
  };
  walk(items);
  return out;
}

// ---------------------------------------------------------------- time labels

export function rangeLabel(from: number, to: number, zone: string): string {
  const a = DateTime.fromMillis(from, { zone });
  const b = DateTime.fromMillis(to, { zone });
  const same = a.hasSame(b, 'year');
  const fmt = same ? 'LLL d, HH:mm' : 'LLL d yyyy, HH:mm';
  return `${a.toFormat(fmt)} – ${b.toFormat(a.hasSame(b, 'day') ? 'HH:mm' : fmt)} ${b.toFormat('ZZZZ')}`;
}

function tickFormat(span: number): string {
  if (span <= 36 * 3_600_000) return 'HH:mm';
  if (span <= 8 * 86_400_000) return 'ccc HH:mm';
  return 'LLL d';
}

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

// ---------------------------------------------------------------- SVG

interface Palette {
  bg: string;
  card: string;
  border: string;
  text: string;
  muted: string;
  faint: string;
  grid: string;
  accent: string;
}

const PALETTES: Record<ShareTheme, Palette> = {
  dark: { bg: '#09090b', card: '#18181b', border: '#27272a', text: '#f4f4f5', muted: '#a1a1aa', faint: '#71717a', grid: '#27272a', accent: '#818cf8' },
  light: { bg: '#f4f4f5', card: '#ffffff', border: '#e4e4e7', text: '#18181b', muted: '#52525b', faint: '#a1a1aa', grid: '#e4e4e7', accent: '#6366f1' },
};

const FONT = `font-family="ui-sans-serif, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"`;
const esc = escapeHtml;
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Cuts text to roughly fit a width (no font metrics on the server: an average glyph width is assumed). */
function fit(text: string, width: number, size: number): string {
  const max = Math.floor(width / (size * 0.56));
  if (max <= 1) return '';
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function txt(x: number, y: number, text: string, o: { size?: number; fill: string; anchor?: 'start' | 'middle' | 'end'; weight?: number; width?: number }): string {
  const size = o.size ?? 12;
  const t = o.width !== undefined ? fit(text, o.width, size) : text;
  if (!t) return '';
  return `<text x="${r1(x)}" y="${r1(y)}" font-size="${size}" fill="${o.fill}"${o.anchor && o.anchor !== 'start' ? ` text-anchor="${o.anchor}"` : ''}${o.weight ? ` font-weight="${o.weight}"` : ''}>${esc(t)}</text>`;
}

/** Round numbers for an axis: ticks between lo and hi, about `count` of them. */
function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo || Math.abs(hi) || 1;
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9 && out.length < 12; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

class Svg {
  private clip = 0;
  constructor(readonly p: Palette, readonly zone: string, readonly now: number) {}

  clipId(): string {
    return `c${++this.clip}`;
  }

  card(r: Rendered, x: number, y: number, w: number, h: number, depth = 0): string {
    const p = this.p;
    const id = this.clipId();
    const head = r.title ? 30 : 12;
    const parts = [
      `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="8" fill="${depth ? 'none' : p.card}" stroke="${p.border}"/>`,
      `<clipPath id="${id}"><rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="8"/></clipPath>`,
      `<g clip-path="url(#${id})">`,
      r.title ? txt(x + 12, y + 20, r.title, { size: 13, fill: p.text, weight: 600, width: w - 24 }) : '',
      this.body(r, x + 12, y + head, w - 24, h - head - 10, depth),
      '</g>',
    ];
    return parts.join('');
  }

  body(r: Rendered, x: number, y: number, w: number, h: number, depth: number): string {
    if (w < 20 || h < 10) return '';
    switch (r.kind) {
      case 'series':
        return this.chart(r, x, y, w, h);
      case 'value':
        return this.value(r, x, y, w, h);
      case 'list':
        return this.list(r, x, y, w, h);
      case 'table':
        return this.table(r, x, y, w, h);
      case 'status':
        return this.status(r.snapshot, x, y, w, h);
      case 'note':
        return this.note(r.text, x, y, w, h);
      case 'group':
        return this.group(r.children, x, y, w, h, depth);
      case 'message':
        return this.center(r.text, x, y, w, h);
    }
  }

  center(text: string, x: number, y: number, w: number, h: number): string {
    return txt(x + w / 2, y + h / 2 + 4, text, { size: 12, fill: this.p.faint, anchor: 'middle', width: w });
  }

  chart(r: Extract<Rendered, { kind: 'series' }>, x: number, y: number, w: number, h: number): string {
    const p = this.p;
    const lines = r.lines.filter((l) => l.points.some(([, v]) => v !== null && Number.isFinite(v)));
    if (!lines.length) return this.center('No data in this time range', x, y, w, h);
    // Legend rows at the bottom when there is room.
    const legend: string[] = [];
    let legendH = 0;
    if (lines.length > 1 && h > 120) {
      const rows = h > 220 ? 2 : 1;
      let lx = x;
      let row = 0;
      let shown = 0;
      for (const l of lines) {
        const label = fit(l.label, 160, 11);
        const iw = 14 + label.length * 6.2 + 12;
        if (lx + iw > x + w && lx > x) {
          row++;
          lx = x;
        }
        if (row >= rows) break;
        const ly = y + h - (rows - row) * 16 + 11;
        legend.push(`<rect x="${r1(lx)}" y="${r1(ly - 8)}" width="8" height="8" rx="2" fill="${l.color}"/>`, txt(lx + 12, ly, label, { size: 11, fill: p.muted }));
        lx += iw;
        shown++;
      }
      const hidden = lines.length - shown + r.more;
      if (hidden > 0) legend.push(txt(x + w, y + h - 4, `+${hidden} more`, { size: 10, fill: p.faint, anchor: 'end' }));
      legendH = rows * 16 + 4;
    }
    const plotH = h - legendH - 16;
    if (plotH < 20) return this.center('Not enough room for the chart', x, y, w, h);

    const times = [...new Set(lines.flatMap((l) => l.points.map(([t]) => t)))].sort((a, b) => a - b);
    const at = new Map(times.map((t, i) => [t, i]));
    const own = lines.map((l) => {
      const row: Array<number | null> = new Array(times.length).fill(null);
      for (const [t, v] of l.points) if (v !== null && Number.isFinite(v)) row[at.get(t)!] = v;
      return row;
    });
    const stack = r.stacked || (r.display === 'bars' && lines.length > 1);
    const tops = own.map((row) => [...row]);
    if (stack) {
      const sum = new Array<number>(times.length).fill(0);
      own.forEach((row, i) =>
        row.forEach((v, j) => {
          if (v === null) return;
          sum[j]! += v;
          tops[i]![j] = sum[j]!;
        }),
      );
    }
    const all = tops.flat().filter((v): v is number => v !== null);
    let lo = r.yMin ?? Math.min(0, ...all, ...r.markers.map((m) => m.value));
    let hi = r.yMax ?? Math.max(...all, ...r.markers.map((m) => m.value));
    if (hi <= lo) hi = lo + (Math.abs(lo) || 1);
    const ticks = niceTicks(lo, hi, plotH > 120 ? 4 : 2);
    if (r.yMin === undefined) lo = Math.min(lo, ticks[0] ?? lo);
    if (r.yMax === undefined) hi = Math.max(hi, ticks.at(-1) ?? hi);
    const labels = ticks.map((v) => formatValue(v, r.unit, 2));
    const gutter = Math.min(w / 3, Math.max(...labels.map((l) => l.length)) * 6.2 + 8);
    const px0 = x + gutter;
    const pw = w - gutter;
    const from = r.from;
    const span = Math.max(1, r.to - from);
    const px = (t: number) => px0 + ((t - from) / span) * pw;
    const py = (v: number) => y + plotH - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * plotH;

    const out: string[] = [];
    ticks.forEach((v, i) => {
      const ty = py(v);
      out.push(`<line x1="${r1(px0)}" y1="${r1(ty)}" x2="${r1(x + w)}" y2="${r1(ty)}" stroke="${p.grid}" stroke-width="1"/>`);
      out.push(txt(px0 - 6, ty + 3.5, labels[i]!, { size: 10, fill: p.faint, anchor: 'end' }));
    });
    const fmt = tickFormat(span);
    const n = Math.max(2, Math.min(6, Math.floor(pw / 110)));
    for (let i = 0; i <= n; i++) {
      const t = from + (span * i) / n;
      out.push(txt(px(t), y + plotH + 13, DateTime.fromMillis(t, { zone: this.zone }).toFormat(fmt), { size: 10, fill: p.faint, anchor: i === 0 ? 'start' : i === n ? 'end' : 'middle' }));
    }
    const base = py(Math.max(lo, Math.min(hi, 0)));
    if (r.display === 'bars') {
      const bw = Math.max(1, (pw / Math.max(1, times.length)) * 0.75);
      for (let i = lines.length - 1; i >= 0; i--)
        tops[i]!.forEach((v, j) => {
          if (v === null) return;
          const bx = px(times[j]!) - bw / 2;
          const top = py(v);
          out.push(`<rect x="${r1(Math.max(px0, bx))}" y="${r1(Math.min(top, base))}" width="${r1(bw)}" height="${r1(Math.max(0.5, Math.abs(base - top)))}" fill="${lines[i]!.color}"/>`);
        });
    } else {
      for (let i = lines.length - 1; i >= 0; i--) {
        const segs: Array<Array<[number, number]>> = [];
        let cur: Array<[number, number]> = [];
        tops[i]!.forEach((v, j) => {
          if (v === null) {
            if (cur.length) segs.push(cur);
            cur = [];
          } else cur.push([px(times[j]!), py(v)]);
        });
        if (cur.length) segs.push(cur);
        for (const seg of segs) {
          const d = seg.map(([sx, sy], k) => `${k ? 'L' : 'M'}${r1(sx)} ${r1(sy)}`).join('');
          if (r.display === 'area' || stack)
            out.push(`<path d="${d}L${r1(seg.at(-1)![0])} ${r1(base)}L${r1(seg[0]![0])} ${r1(base)}Z" fill="${lines[i]!.color}" fill-opacity="${stack ? 0.35 : 0.15}"/>`);
          out.push(
            seg.length === 1
              ? `<circle cx="${r1(seg[0]![0])}" cy="${r1(seg[0]![1])}" r="2" fill="${lines[i]!.color}"/>`
              : `<path d="${d}" fill="none" stroke="${lines[i]!.color}" stroke-width="1.6" stroke-linejoin="round"/>`,
          );
        }
      }
    }
    for (const m of r.markers) {
      const my = py(m.value);
      out.push(`<line x1="${r1(px0)}" y1="${r1(my)}" x2="${r1(x + w)}" y2="${r1(my)}" stroke="${m.color}" stroke-width="1.2" stroke-dasharray="5 4"/>`);
      if (m.label) out.push(txt(x + w - 2, my - 4, m.label, { size: 10, fill: m.color, anchor: 'end', width: pw / 2 }));
    }
    return out.join('') + legend.join('');
  }

  value(r: Extract<Rendered, { kind: 'value' }>, x: number, y: number, w: number, h: number): string {
    const p = this.p;
    if (r.value === null) return this.center('No data in this time range', x, y, w, h);
    const out: string[] = [];
    if (r.trend && h > 70) out.push(this.spark(r.trend, x, y + h * 0.62, w, h * 0.38, r.color ?? p.accent));
    const size = Math.round(Math.max(14, Math.min(h * 0.45, (w * 0.9) / Math.max(1, r.text.length * 0.6), 64)));
    out.push(txt(x + w / 2, y + h / 2 + size * 0.3, r.text, { size, fill: r.color ?? p.text, anchor: 'middle', weight: 600 }));
    if (h > size + 34) out.push(txt(x + w / 2, y + h / 2 + size * 0.3 + 18, r.caption, { size: 10, fill: p.faint, anchor: 'middle', width: w }));
    return out.join('');
  }

  spark(points: Pt[], x: number, y: number, w: number, h: number, color: string): string {
    const pts = points.filter((pt): pt is [number, number] => pt[1] !== null && Number.isFinite(pt[1]));
    if (pts.length < 2) return '';
    const t0 = pts[0]![0];
    const t1 = pts.at(-1)![0];
    const vs = pts.map((pt) => pt[1]);
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    const sx = (t: number) => x + ((t - t0) / Math.max(1, t1 - t0)) * w;
    const sy = (v: number) => y + h - ((v - lo) / (hi - lo || 1)) * (h - 4) - 2;
    const d = pts.map(([t, v], i) => `${i ? 'L' : 'M'}${r1(sx(t))} ${r1(sy(v))}`).join('');
    return `<path d="${d}L${r1(x + w)} ${r1(y + h)}L${r1(x)} ${r1(y + h)}Z" fill="${color}" fill-opacity="0.1"/><path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.55" stroke-width="1.5"/>`;
  }

  list(r: Extract<Rendered, { kind: 'list' }>, x: number, y: number, w: number, h: number): string {
    const p = this.p;
    if (!r.rows.length) return this.center('No data in this time range', x, y, w, h);
    const rowH = 24;
    const fits = Math.max(1, Math.floor(h / rowH));
    const max = Math.max(...r.rows.map((row) => Math.abs(row.value))) || 1;
    const out: string[] = [];
    r.rows.slice(0, fits).forEach((row, i) => {
      const ry = y + i * rowH;
      const valueW = row.text.length * 6.6 + 8;
      out.push(`<rect x="${r1(x)}" y="${r1(ry + 1)}" width="${r1(Math.max(2, (Math.abs(row.value) / max) * w))}" height="${rowH - 4}" rx="4" fill="${p.accent}" fill-opacity="0.18"/>`);
      out.push(txt(x + 14, ry + 15.5, String(i + 1), { size: 10, fill: p.faint, anchor: 'end' }));
      out.push(txt(x + 22, ry + 15.5, row.label, { size: 12, fill: p.text, width: w - 30 - valueW }));
      out.push(txt(x + w - 6, ry + 15.5, row.text, { size: 12, fill: p.text, anchor: 'end', weight: 600 }));
    });
    if (r.rows.length > fits) out.push(txt(x + w, y + h, `+${r.rows.length - fits} more`, { size: 10, fill: p.faint, anchor: 'end' }));
    return out.join('');
  }

  table(r: Extract<Rendered, { kind: 'table' }>, x: number, y: number, w: number, h: number): string {
    const p = this.p;
    if (!r.rows.length) return this.center('No data in this time range', x, y, w, h);
    const weights = r.numeric.map((n) => (n ? 1 : 1.6));
    const total = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((wt) => (wt / total) * w);
    const lefts = widths.map((_, i) => x + widths.slice(0, i).reduce((a, b) => a + b, 0));
    const rowH = 20;
    const out: string[] = [];
    r.columns.forEach((c, i) => out.push(txt(r.numeric[i] ? lefts[i]! + widths[i]! - 4 : lefts[i]! + 4, y + 12, c, { size: 10, fill: p.faint, anchor: r.numeric[i] ? 'end' : 'start', width: widths[i]! - 8, weight: 600 })));
    out.push(`<line x1="${r1(x)}" y1="${r1(y + 18)}" x2="${r1(x + w)}" y2="${r1(y + 18)}" stroke="${p.border}"/>`);
    const fits = Math.max(0, Math.floor((h - 20) / rowH));
    r.text.slice(0, fits).forEach((row, j) => {
      const ry = y + 20 + j * rowH + 14;
      row.forEach((cell, i) => out.push(txt(r.numeric[i] ? lefts[i]! + widths[i]! - 4 : lefts[i]! + 4, ry, cell, { size: 11, fill: r.numeric[i] ? p.text : p.muted, anchor: r.numeric[i] ? 'end' : 'start', width: widths[i]! - 8 })));
    });
    if (r.rows.length > fits) out.push(txt(x + w, y + h, `+${r.rows.length - fits} more rows`, { size: 10, fill: p.faint, anchor: 'end' }));
    return out.join('');
  }

  status(s: PublicStatusSnapshot, x: number, y: number, w: number, h: number): string {
    const p = this.p;
    const out: string[] = [];
    if (s.type === 'monitor_summary') {
      const counts = MONITOR_ORDER.filter((k) => s.counts[k]);
      if (!s.total) return this.center('No monitors', x, y, w, h);
      if (s.display === 'counts' || !s.monitors.length) {
        const cw = w / Math.max(1, counts.length);
        counts.forEach((k, i) => {
          const cx = x + cw * i + cw / 2;
          out.push(txt(cx, y + h / 2, String(s.counts[k]), { size: Math.min(36, h * 0.4), fill: STATUS_HEX[k] ?? p.text, anchor: 'middle', weight: 600 }));
          out.push(txt(cx, y + h / 2 + 18, k, { size: 11, fill: p.muted, anchor: 'middle' }));
        });
        return out.join('');
      }
      let cx = x;
      for (const k of counts) {
        const label = `${s.counts[k]} ${k}`;
        out.push(`<circle cx="${r1(cx + 4)}" cy="${r1(y + 8)}" r="4" fill="${STATUS_HEX[k] ?? p.faint}"/>`, txt(cx + 12, y + 12, label, { size: 11, fill: p.muted }));
        cx += 22 + label.length * 6.2;
      }
      const rowH = 19;
      const fits = Math.max(0, Math.floor((h - 24) / rowH));
      s.monitors.slice(0, fits).forEach((m, i) => {
        const ry = y + 24 + i * rowH;
        out.push(`<circle cx="${r1(x + 4)}" cy="${r1(ry + 6)}" r="3.5" fill="${STATUS_HEX[m.status] ?? p.faint}"/>`);
        const right = m.latencyMs !== null ? `${Math.round(m.latencyMs)} ms` : m.status;
        out.push(txt(x + 14, ry + 10, m.name, { size: 11, fill: p.text, width: w - 24 - right.length * 6.4 }));
        out.push(txt(x + w, ry + 10, right, { size: 11, fill: p.faint, anchor: 'end' }));
      });
      if (s.total > fits) out.push(txt(x + w, y + h, `+${s.total - fits} more`, { size: 10, fill: p.faint, anchor: 'end' }));
      return out.join('');
    }
    if (s.type === 'slo') {
      if (s.status === 'missing') return this.center('SLO not found', x, y, w, h);
      if (s.sli === null) return this.center(`${s.name ?? 'SLO'}: no data yet`, x, y, w, h);
      const color = SLO_HEX[s.status] ?? p.text;
      const size = Math.round(Math.max(16, Math.min(40, h * 0.35)));
      out.push(txt(x, y + size, `${s.sli.toFixed(3)}%`, { size, fill: color, weight: 600 }));
      out.push(txt(x, y + size + 18, `${s.name ?? ''} · target ${s.target}% over ${s.window}`, { size: 11, fill: p.muted, width: w }));
      if (s.budgetRemaining !== null && h > size + 50) {
        const left = Math.max(0, Math.min(1, s.budgetRemaining));
        const by = y + size + 30;
        out.push(`<rect x="${r1(x)}" y="${r1(by)}" width="${r1(w)}" height="6" rx="3" fill="${p.grid}"/>`);
        out.push(`<rect x="${r1(x)}" y="${r1(by)}" width="${r1(w * left)}" height="6" rx="3" fill="${color}"/>`);
        out.push(txt(x, by + 20, budgetPhrase(s.budgetRemaining).replace(/^e/, 'E'), { size: 11, fill: p.faint, width: w }));
      }
      return out.join('');
    }
    if (!s.alerts.length) return this.center(`No ${s.status === 'open' ? 'open' : s.status} alerts`, x, y, w, h);
    const rowH = 20;
    const fits = Math.max(1, Math.floor(h / rowH));
    s.alerts.slice(0, fits).forEach((a, i) => {
      const ry = y + i * rowH + 13;
      const sev = a.severity.toUpperCase().slice(0, 4);
      out.push(txt(x, ry, sev, { size: 10, fill: SEVERITY_HEX[a.severity] ?? p.muted, weight: 700 }));
      const when = ago(a.startedAt, this.now);
      out.push(txt(x + 40, ry, `${a.title}${a.monitor || a.service ? ` · ${a.monitor ?? a.service}` : ''}`, { size: 11, fill: p.text, width: w - 48 - when.length * 6 }));
      out.push(txt(x + w, ry, when, { size: 10, fill: p.faint, anchor: 'end' }));
    });
    if (s.total > fits) out.push(txt(x + w, y + h, `+${s.total - fits} more`, { size: 10, fill: p.faint, anchor: 'end' }));
    return out.join('');
  }

  note(text: string, x: number, y: number, w: number, h: number): string {
    const lines = wrap(plainText(text), Math.max(8, Math.floor(w / (12 * 0.56))));
    const fits = Math.max(1, Math.floor(h / 17));
    return lines
      .slice(0, fits)
      .map((l, i) => txt(x, y + 13 + i * 17, l, { size: 12, fill: this.p.muted }))
      .join('');
  }

  group(children: Rendered[], x: number, y: number, w: number, h: number, depth: number): string {
    if (!children.length) return this.center('Empty group', x, y, w, h);
    const gap = 8;
    const col = (w - gap * (GRID_COLUMNS - 1)) / GRID_COLUMNS;
    return children
      .map((c) => {
        const cx = x + c.layout.x * (col + gap);
        const cy = y + c.layout.y * (GRID_ROW_PX + gap);
        const cw = c.layout.w * col + (c.layout.w - 1) * gap;
        const ch = c.layout.h * GRID_ROW_PX + (c.layout.h - 1) * gap;
        return cy < y + h ? this.card(c, cx, cy, cw, Math.min(ch, y + h - cy), depth + 1) : '';
      })
      .join('');
  }
}

/** Markdown reduced to its words, for notes in images and emails. */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+!|<>~])/g, '$1')
    .trim();
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (line && line.length + word.length + 1 > width) {
        out.push(line);
        line = '';
      }
      line = line ? `${line} ${word}` : word.length > width ? `${word.slice(0, width - 1)}…` : word;
    }
    out.push(line);
  }
  return out;
}

export interface ImageOptions {
  title: string;
  subtitle: string;
  theme: ShareTheme;
  zone: string;
  now?: number;
  width?: number;
  footer?: string;
}

function frame(o: ImageOptions, width: number, height: number, inner: string): string {
  const p = PALETTES[o.theme];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${FONT}>`,
    `<rect width="${width}" height="${height}" fill="${p.bg}"/>`,
    txt(24, 34, o.title, { size: 18, fill: p.text, weight: 600, width: width - 48 }),
    txt(24, 54, o.subtitle, { size: 12, fill: p.muted, width: width - 48 }),
    inner,
    txt(24, height - 14, o.footer ?? 'Opsvorn', { size: 11, fill: p.faint, width: width - 200 }),
    txt(width - 24, height - 14, 'Powered by Opsvorn', { size: 11, fill: p.faint, anchor: 'end' }),
    '</svg>',
  ].join('');
}

/** The whole dashboard as one image, laid out on its grid. */
export function dashboardSvg(items: Rendered[], o: ImageOptions): string {
  const width = o.width ?? 1200;
  const pad = 24;
  const top = 72;
  const col = (width - pad * 2 - GRID_GAP_PX * (GRID_COLUMNS - 1)) / GRID_COLUMNS;
  const svg = new Svg(PALETTES[o.theme], o.zone, o.now ?? Date.now());
  let bottom = top;
  const cards = items.map((r) => {
    const x = pad + r.layout.x * (col + GRID_GAP_PX);
    const y = top + r.layout.y * (GRID_ROW_PX + GRID_GAP_PX);
    const w = r.layout.w * col + (r.layout.w - 1) * GRID_GAP_PX;
    const h = r.layout.h * GRID_ROW_PX + (r.layout.h - 1) * GRID_GAP_PX;
    bottom = Math.max(bottom, y + h);
    return svg.card(r, x, y, w, h);
  });
  if (!items.length) cards.push(txt(width / 2, top + 60, 'This dashboard has no widgets to show', { size: 13, fill: PALETTES[o.theme].faint, anchor: 'middle' }));
  return frame(o, width, Math.max(bottom, top + 100) + 44, cards.join(''));
}

/** One widget as an image (graph snapshots). */
export function widgetSvg(r: Rendered, o: ImageOptions & { height?: number }): string {
  const width = o.width ?? 900;
  const height = o.height ?? Math.max(300, Math.min(900, r.layout.h * (GRID_ROW_PX + GRID_GAP_PX) + 140));
  const svg = new Svg(PALETTES[o.theme], o.zone, o.now ?? Date.now());
  return frame(o, width, height, svg.card({ ...r, title: '' }, 24, 72, width - 48, height - 72 - 36));
}

// ---------------------------------------------------------------- email HTML

const CELL = 'padding:4px 8px;border-bottom:1px solid #f4f4f5;font-size:12px;';

function emailBlock(r: Rendered, now: number, zone: string, depth: number): string {
  const head = r.title ? `<div style="font-size:${depth ? 13 : 14}px;font-weight:600;color:#18181b;margin:0 0 8px">${esc(r.title)}</div>` : '';
  const muted = (text: string) => `<div style="font-size:12px;color:#71717a">${esc(text)}</div>`;
  let body = '';
  switch (r.kind) {
    case 'series': {
      const svg = new Svg(PALETTES.light, zone, now).chart(r, 0, 0, 592, 190);
      const stats = r.lines.slice(0, 8).map((l) => {
        const vs = l.points.map((pt) => pt[1]).filter((v): v is number => v !== null && Number.isFinite(v));
        const avg = vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
        return `<tr><td style="${CELL}color:#3f3f46"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${l.color};margin-right:6px"></span>${esc(l.label)}</td>${[vs.length ? Math.min(...vs) : null, avg, vs.length ? Math.max(...vs) : null, vs.at(-1) ?? null].map((v) => `<td style="${CELL}text-align:right;color:#18181b">${esc(formatValue(v, r.unit))}</td>`).join('')}</tr>`;
      });
      body = `<svg xmlns="http://www.w3.org/2000/svg" width="592" height="190" viewBox="0 0 592 190" ${FONT} style="display:block;max-width:100%;height:auto;margin:0 0 8px">${svg}</svg><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><th style="${CELL}text-align:left;color:#a1a1aa;font-weight:600">Series</th><th style="${CELL}text-align:right;color:#a1a1aa;font-weight:600">Min</th><th style="${CELL}text-align:right;color:#a1a1aa;font-weight:600">Avg</th><th style="${CELL}text-align:right;color:#a1a1aa;font-weight:600">Max</th><th style="${CELL}text-align:right;color:#a1a1aa;font-weight:600">Last</th></tr>${stats.join('')}</table>${r.lines.length > 8 || r.more ? muted(`+${r.lines.length - 8 + r.more} more series in the CSV`) : ''}`;
      if (!r.lines.some((l) => l.points.some((pt) => pt[1] !== null))) body = muted('No data in this time range');
      break;
    }
    case 'value':
      body =
        r.value === null
          ? muted('No data in this time range')
          : `<div style="font-size:34px;font-weight:700;color:${r.color ?? '#18181b'};line-height:1.1">${esc(r.text)}</div>${muted(r.caption)}`;
      break;
    case 'list': {
      if (!r.rows.length) {
        body = muted('No data in this time range');
        break;
      }
      const max = Math.max(...r.rows.map((row) => Math.abs(row.value))) || 1;
      body = `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${r.rows
        .slice(0, 25)
        .map(
          (row, i) =>
            `<tr><td style="${CELL}width:20px;color:#a1a1aa">${i + 1}</td><td style="${CELL}color:#3f3f46">${esc(row.label)}<div style="height:4px;background:#6366f1;opacity:0.35;border-radius:2px;margin-top:3px;width:${Math.max(1, Math.round((Math.abs(row.value) / max) * 100))}%"></div></td><td style="${CELL}text-align:right;font-weight:600;color:#18181b;white-space:nowrap">${esc(row.text)}</td></tr>`,
        )
        .join('')}</table>`;
      break;
    }
    case 'table':
      body = r.rows.length
        ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr>${r.columns.map((c, i) => `<th style="${CELL}color:#a1a1aa;font-weight:600;text-align:${r.numeric[i] ? 'right' : 'left'}">${esc(c)}</th>`).join('')}</tr>${r.text
            .slice(0, 25)
            .map((row) => `<tr>${row.map((cell, i) => `<td style="${CELL}text-align:${r.numeric[i] ? 'right' : 'left'};color:${r.numeric[i] ? '#18181b' : '#3f3f46'}">${esc(cell)}</td>`).join('')}</tr>`)
            .join('')}</table>${r.rows.length > 25 ? muted(`+${r.rows.length - 25} more rows in the CSV`) : ''}`
        : muted('No data in this time range');
      break;
    case 'status':
      body = statusHtml(r.snapshot, now);
      break;
    case 'note':
      body = `<div style="font-size:13px;color:#3f3f46;line-height:1.5">${esc(plainText(r.text)).replace(/\n/g, '<br>')}</div>`;
      break;
    case 'group':
      body = r.children.map((c) => emailBlock(c, now, zone, depth + 1)).join('');
      break;
    case 'message':
      body = muted(r.text);
      break;
  }
  const box = depth ? 'padding:10px 0 4px;border-top:1px solid #f4f4f5' : 'background:#ffffff;border:1px solid #e4e4e7;border-radius:8px;padding:14px 16px;margin:0 0 12px';
  return `<div style="${box}">${head}${body}</div>`;
}

function statusHtml(s: PublicStatusSnapshot, now: number): string {
  const dot = (color: string) => `<span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${color};margin-right:6px"></span>`;
  if (s.type === 'monitor_summary') {
    if (!s.total) return '<div style="font-size:12px;color:#71717a">No monitors</div>';
    const counts = MONITOR_ORDER.filter((k) => s.counts[k])
      .map((k) => `<span style="display:inline-block;margin:0 14px 6px 0;font-size:13px;color:#3f3f46">${dot(STATUS_HEX[k] ?? '#a1a1aa')}<b>${s.counts[k]}</b> ${esc(k)}</span>`)
      .join('');
    const list = s.monitors
      .slice(0, 20)
      .map(
        (m) =>
          `<tr><td style="${CELL}color:#3f3f46">${dot(STATUS_HEX[m.status] ?? '#a1a1aa')}${esc(m.name)}</td><td style="${CELL}color:#71717a">${esc(m.status)}</td><td style="${CELL}text-align:right;color:#71717a">${m.latencyMs !== null ? `${Math.round(m.latencyMs)} ms` : ''}</td></tr>`,
      )
      .join('');
    return `<div>${counts}</div>${list ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${list}</table>` : ''}${s.monitors.length && s.total > 20 ? `<div style="font-size:12px;color:#71717a">+${s.total - 20} more</div>` : ''}`;
  }
  if (s.type === 'slo') {
    if (s.status === 'missing') return '<div style="font-size:12px;color:#71717a">SLO not found</div>';
    if (s.sli === null) return `<div style="font-size:12px;color:#71717a">${esc(s.name ?? 'SLO')}: no data yet</div>`;
    const color = SLO_HEX[s.status] ?? '#18181b';
    const budget = s.budgetRemaining === null ? '' : ` · ${budgetPhrase(s.budgetRemaining)}`;
    return `<div style="font-size:30px;font-weight:700;color:${color}">${s.sli.toFixed(3)}%</div><div style="font-size:12px;color:#71717a">${esc(s.name ?? '')} · target ${s.target}% over ${esc(s.window ?? '')}${budget}</div>`;
  }
  if (!s.alerts.length) return `<div style="font-size:12px;color:#71717a">No ${s.status === 'open' ? 'open' : esc(s.status)} alerts</div>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${s.alerts
    .map(
      (a) =>
        `<tr><td style="${CELL}font-weight:700;font-size:11px;color:${SEVERITY_HEX[a.severity] ?? '#71717a'}">${esc(a.severity.toUpperCase())}</td><td style="${CELL}color:#18181b">${esc(a.title)}${a.monitor || a.service ? `<div style="color:#71717a;font-size:11px">${esc(a.monitor ?? a.service ?? '')}</div>` : ''}</td><td style="${CELL}color:#71717a;white-space:nowrap">${esc(a.status)}</td><td style="${CELL}text-align:right;color:#71717a;white-space:nowrap">${ago(a.startedAt, now)}</td></tr>`,
    )
    .join('')}</table>${s.total > s.alerts.length ? `<div style="font-size:12px;color:#71717a">+${s.total - s.alerts.length} more</div>` : ''}`;
}

export interface ReportEmail {
  title: string;
  /** "Weekly report · Last 7 days". */
  heading: string;
  range: string;
  variables: Record<string, string>;
  items: Rendered[];
  zone: string;
  now: number;
  dashboardUrl: string;
  /** The image as sent (30 days). */
  imageUrl: string | null;
  /** `cid:` of an inline PNG of the dashboard: replaces the per-widget blocks. */
  inlineImage?: string | null;
  footer: string;
  notes?: string[];
}

export function reportEmailHtml(e: ReportEmail): string {
  const vars = Object.entries(e.variables)
    .map(([k, v]) => `<span style="display:inline-block;background:#f4f4f5;border-radius:4px;padding:2px 6px;margin:0 4px 4px 0;font-size:11px;color:#52525b">${esc(k)}: ${esc(v)}</span>`)
    .join('');
  const body = e.inlineImage
    ? `<img src="${esc(e.inlineImage)}" alt="${esc(e.title)}" width="640" style="display:block;width:100%;max-width:640px;height:auto;border:1px solid #e4e4e7;border-radius:8px;margin:0 0 12px">`
    : e.items.map((r) => emailBlock(r, e.now, e.zone, 0)).join('') || '<div style="font-size:13px;color:#71717a">This dashboard has no widgets to show.</div>';
  const notes = (e.notes ?? []).map((n) => `<div style="font-size:12px;color:#b45309;margin:0 0 8px">${esc(n)}</div>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#f4f4f5;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<div style="max-width:660px;margin:0 auto;padding:20px 10px">
<div style="font-size:12px;color:#71717a;margin:0 0 4px">${esc(e.heading)}</div>
<div style="font-size:20px;font-weight:700;margin:0 0 4px">${esc(e.title)}</div>
<div style="font-size:12px;color:#52525b;margin:0 0 8px">${esc(e.range)}</div>
${vars ? `<div style="margin:0 0 10px">${vars}</div>` : ''}${notes}
<div style="margin:0 0 14px"><a href="${esc(e.dashboardUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:8px 14px;border-radius:6px;font-size:13px">Open the dashboard</a>${e.imageUrl ? ` <a href="${esc(e.imageUrl)}" style="display:inline-block;color:#4f46e5;text-decoration:none;padding:8px 10px;font-size:13px">View as an image</a>` : ''}</div>
${body}
<div style="font-size:11px;color:#a1a1aa;margin:16px 0 0">${esc(e.footer)}</div>
</div></body></html>`;
}

/** Plain-text part of a report email. */
export function reportEmailText(e: ReportEmail): string {
  const lines = [`${e.title}`, e.heading, e.range, ''];
  for (const [k, v] of Object.entries(e.variables)) lines.push(`${k}: ${v}`);
  for (const n of e.notes ?? []) lines.push(n);
  for (const r of flattenRendered(e.items)) {
    const title = r.title || '(untitled widget)';
    if (r.kind === 'value') lines.push(`${title}: ${r.text}`);
    else if (r.kind === 'list') lines.push(`${title}: ${r.rows.slice(0, 5).map((row) => `${row.label} ${row.text}`).join(', ') || 'no data'}`);
    else if (r.kind === 'series')
      lines.push(`${title}: ${r.lines.slice(0, 5).map((l) => `${l.label} ${formatValue([...l.points].reverse().find((pt) => pt[1] !== null)?.[1] ?? null, r.unit)}`).join(', ') || 'no data'}`);
    else if (r.kind === 'status') {
      const s = r.snapshot;
      if (s.type === 'monitor_summary') lines.push(`${title}: ${MONITOR_ORDER.filter((k) => s.counts[k]).map((k) => `${s.counts[k]} ${k}`).join(', ') || 'no monitors'}`);
      else if (s.type === 'slo') lines.push(`${title}: ${s.sli === null ? 'no data' : `${s.sli.toFixed(3)}% (target ${s.target}%)`}`);
      else lines.push(`${title}: ${s.total} ${s.status} alerts`);
    }
  }
  lines.push('', `Open the dashboard: ${e.dashboardUrl}`);
  if (e.imageUrl) lines.push(`The dashboard as sent (30 days): ${e.imageUrl}`);
  lines.push('', e.footer);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- CSV

/** One CSV cell; text that a spreadsheet would run as a formula is prefixed with a quote. */
function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csvRow = (cells: Array<string | number | null | undefined>) => cells.map(csvCell).join(',');

/** The numbers behind a widget, or null when it has none. */
export function widgetCsv(r: Rendered): string | null {
  const rows: string[] = [];
  if (r.kind === 'series') {
    const times = [...new Set(r.lines.flatMap((l) => l.points.map(([t]) => t)))].sort((a, b) => a - b);
    if (!times.length) return null;
    const maps = r.lines.map((l) => new Map(l.points));
    rows.push(csvRow(['time', ...r.lines.map((l) => l.label)]));
    for (const t of times) rows.push(csvRow([new Date(t).toISOString(), ...maps.map((m) => m.get(t) ?? null)]));
  } else if (r.kind === 'value') {
    rows.push(csvRow(['value', 'formatted']), csvRow([r.value, r.text]));
  } else if (r.kind === 'list') {
    if (!r.rows.length) return null;
    rows.push(csvRow(['rank', 'label', 'value']));
    r.rows.forEach((row, i) => rows.push(csvRow([i + 1, row.label, row.value])));
  } else if (r.kind === 'table') {
    if (!r.rows.length) return null;
    rows.push(csvRow(r.columns));
    for (const row of r.rows) rows.push(csvRow(row));
  } else if (r.kind === 'status') {
    const s = r.snapshot;
    if (s.type === 'monitor_summary') {
      rows.push(csvRow(['name', 'type', 'status', 'latency_ms']));
      for (const m of s.monitors) rows.push(csvRow([m.name, m.type, m.status, m.latencyMs]));
      if (!s.monitors.length) for (const [k, n] of Object.entries(s.counts)) rows.push(csvRow(['', '', k, n]));
    } else if (s.type === 'slo') {
      rows.push(csvRow(['name', 'target', 'sli', 'budget_remaining', 'burn_rate_1h', 'burn_rate_6h', 'window', 'status']));
      rows.push(csvRow([s.name, s.target, s.sli, s.budgetRemaining, s.burnRate1h, s.burnRate6h, s.window, s.status]));
    } else {
      rows.push(csvRow(['started_at', 'severity', 'status', 'title', 'monitor', 'service']));
      for (const a of s.alerts) rows.push(csvRow([a.startedAt, a.severity, a.status, a.title, a.monitor, a.service]));
    }
  } else return null;
  return `${rows.join('\r\n')}\r\n`;
}

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'widget';

/** CSV attachments for every widget with numbers (at most 30). */
export function csvAttachments(items: Rendered[]): MailAttachment[] {
  const out: MailAttachment[] = [];
  const taken = new Set<string>();
  for (const r of flattenRendered(items)) {
    if (out.length >= 30) break;
    const csv = widgetCsv(r);
    if (!csv) continue;
    let name = `${String(out.length + 1).padStart(2, '0')}-${slug(r.title || r.type)}.csv`;
    while (taken.has(name)) name = name.replace(/\.csv$/, '-1.csv');
    taken.add(name);
    out.push({ filename: name, content: csv, contentType: 'text/csv; charset=utf-8' });
  }
  return out;
}

// ---------------------------------------------------------------- browser

export interface CaptureInput {
  dashboardId: string;
  values: VariableValues;
  from: number;
  to: number;
  hiddenKinds: string[];
  widgetId?: string | null;
  theme: ShareTheme;
  pdf: boolean;
  png: boolean;
  width?: number;
}

/**
 * Opens the public page of the dashboard with a short-lived render token in headless Chromium and
 * captures it. Needs the server's own HTTP port (`PORT`) and the built web app.
 */
export async function browserCapture(ctx: Ctx, input: CaptureInput): Promise<{ pdf: Buffer | null; png: Buffer | null }> {
  if (!ctx.config.port) throw new Error('the server port is not known');
  const token = createRenderToken(
    ctx,
    { dashboardId: input.dashboardId, values: input.values, from: input.from, to: input.to, theme: input.theme, hiddenKinds: input.hiddenKinds, ...(input.widgetId ? { widgetId: input.widgetId } : {}) },
    300,
  );
  // `single=1`: the page shows the one widget alone, sized for a chat message.
  const url = `http://127.0.0.1:${ctx.config.port}/share/d/${token}?render=1${input.widgetId ? '&single=1' : ''}`;
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: ctx.config.browserExecutablePath || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-first-run'],
    timeout: 30_000,
  });
  try {
    const width = input.width ?? (input.widgetId ? 960 : 1400);
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: input.widgetId ? 2 : 1 });
    const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 45_000 });
    if (!res || !res.ok()) throw new Error(`the share page answered ${res?.status() ?? 'nothing'}`);
    await page.waitForSelector('[data-share-ready="true"]', { timeout: 45_000 }).catch(() => undefined);
    const png = !input.png
      ? null
      : input.widgetId
        ? await page.locator('[data-share-ready]').first().screenshot({ type: 'png' })
        : await page.screenshot({ fullPage: true, type: 'png' });
    let pdf: Buffer | null = null;
    if (input.pdf) {
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      pdf = await page.pdf({ printBackground: true, width: `${width}px`, height: `${Math.min(14_000, Math.max(600, height + 40))}px`, pageRanges: '1' });
    }
    return { pdf, png };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Whether reports in `format` should try the browser. */
export function wantsBrowser(ctx: Ctx, format: string): boolean {
  if (format === 'svg') return false;
  if (format === 'pdf' || format === 'png') return true;
  return Boolean(ctx.config.browserExecutablePath);
}
