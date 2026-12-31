// Static notebook rendering: the read-only page behind share links, scheduled report emails and the
// charts inside Markdown exports. Plain HTML with inline SVG charts, no scripts, every string escaped.
import { DateTime } from 'luxon';
import { escapeHtml as esc } from '../notify/messages';
import {
  ALL_VALUES,
  applyTitleVariables,
  formulaKey,
  formulaSeriesName,
  primaryOutputKey,
  scalarOutputs,
  scalarTrend,
  type Comparator,
  type ConditionalFormat,
  type DataWidget,
  type TemplateVariable,
  type ValueReducer,
  type VariableValues,
  type WidgetColor,
  type WidgetQuery,
} from '../shared/dashboards';
import { CHANGE_EVENT_KIND_LABELS } from '../shared/insights';
import { budgetLeft } from '../shared/slo';
import { compactNumber, formatMetricValue, metricChartScale, unitFamily } from '../shared/metrics';
import {
  autoCellTitle,
  CELL_HEIGHT_PX,
  cellToWidget,
  describeCellQuery,
  notebookOutline,
  parseInline,
  parseMarkdown,
  resolveNotebookTime,
  safeUrl,
  type Cell,
  type CellData,
  type CellOf,
  type CellRenderResponse,
  type MdBlock,
  type MdCallout,
  type MdInline,
  type NotebookAlert,
  type NotebookIncident,
  type NotebookInput,
  type NotebookLinks,
  type NotebookMonitor,
  type NotebookSlo,
  type OutlineEntry,
} from '../shared/notebooks';
import { groupKey, groupLabel, type Point, type QueryResponse, type QueryResultSeries } from '../shared/query';

// ---------------------------------------------------------------- themes

export interface HtmlTheme {
  dark: boolean;
  bg: string;
  card: string;
  border: string;
  text: string;
  muted: string;
  faint: string;
  accent: string;
  button: string;
  grid: string;
  code: string;
  /** Series colors, in order. */
  series: readonly string[];
  colors: Record<WidgetColor, string>;
}

/** The shared page: Opsvorn's dark look. */
export const DARK_THEME: HtmlTheme = {
  dark: true,
  bg: '#0b0d12',
  card: '#141821',
  border: '#262c3a',
  text: '#e6e8ee',
  muted: '#a3a9b8',
  faint: '#6f7686',
  accent: '#818cf8',
  button: '#6366f1',
  grid: '#222836',
  code: '#0f1218',
  series: ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c', '#2dd4bf'],
  colors: { green: '#34d399', amber: '#fbbf24', red: '#fb7185', blue: '#38bdf8', gray: '#a1a1aa' },
};

/** Emails and exports: readable on white and in print. */
export const LIGHT_THEME: HtmlTheme = {
  dark: false,
  bg: '#f4f5f8',
  card: '#ffffff',
  border: '#e2e5eb',
  text: '#111827',
  muted: '#4b5563',
  faint: '#8a919e',
  accent: '#4f46e5',
  button: '#4f46e5',
  grid: '#eceef3',
  code: '#f3f4f6',
  series: ['#6366f1', '#059669', '#d97706', '#db2777', '#0284c7', '#7c3aed', '#ea580c', '#0d9488'],
  colors: { green: '#059669', amber: '#d97706', red: '#e11d48', blue: '#0284c7', gray: '#6b7280' },
};

const TONE: Record<string, WidgetColor> = {
  emergency: 'red',
  alert: 'red',
  critical: 'red',
  high: 'red',
  error: 'red',
  down: 'red',
  triggered: 'red',
  warn: 'amber',
  warning: 'amber',
  medium: 'amber',
  degraded: 'amber',
  acknowledged: 'amber',
  notice: 'blue',
  info: 'blue',
  low: 'blue',
  maintenance: 'blue',
  ok: 'green',
  up: 'green',
  resolved: 'green',
  debug: 'gray',
  trace: 'gray',
  paused: 'gray',
  pending: 'gray',
};

const toneOf = (t: HtmlTheme, status: string | null | undefined) => t.colors[TONE[(status ?? '').toLowerCase()] ?? 'gray'];

/** Series grouped by status alone keep the status colors (errors red, warnings amber…), as dashboards do. */
function seriesColor(t: HtmlTheme, group: Record<string, string>, i: number): string {
  const keys = Object.keys(group);
  if (keys.length === 1 && keys[0] === 'status') {
    const c = TONE[group.status!.toLowerCase()];
    if (c) return t.colors[c];
  }
  return t.series[i % t.series.length]!;
}

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

// ---------------------------------------------------------------- formatting

function zoned(ms: number, zone: string): DateTime {
  const d = DateTime.fromMillis(ms, { zone });
  return d.isValid ? d : DateTime.fromMillis(ms, { zone: 'utc' });
}

/** A moment in the reader's time zone ("Dec 11, 2026 14:05"). */
export function formatWhen(ms: number | string, zone: string, fmt = 'LLL d, yyyy HH:mm'): string {
  const at = typeof ms === 'string' ? Date.parse(ms) : ms;
  return Number.isFinite(at) ? zoned(at, zone).toFormat(fmt) : '—';
}

/** "Dec 11, 14:00 – 15:00 UTC". */
export function formatRange(from: number, to: number, zone: string): string {
  const a = zoned(from, zone);
  const b = zoned(to, zone);
  const right = a.hasSame(b, 'day') ? b.toFormat('HH:mm') : b.toFormat(a.hasSame(b, 'year') ? 'LLL d, HH:mm' : 'LLL d yyyy, HH:mm');
  return `${a.toFormat(a.hasSame(b, 'year') ? 'LLL d, HH:mm' : 'LLL d yyyy, HH:mm')} – ${right} ${b.offsetNameShort ?? b.zoneName}`;
}

/** "350 ms", "4.2 s", "3m 10s", "2h 5m", "3d 4h". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms < 10 ? Number(ms.toFixed(2)) : Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(ms < 10_000 ? 2 : 1))} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ''}`;
  return `${Math.floor(s / 86_400)}d${Math.floor((s % 86_400) / 3600) ? ` ${Math.floor((s % 86_400) / 3600)}h` : ''}`;
}

interface ValueScale {
  magnitude: number;
  digits: number;
}

/** How the unitless values of one column are written so that they line up ("1.00" next to "0.37"). */
function valueScale(values: Array<number | null | undefined>, precision = 2): ValueScale {
  let magnitude = 0;
  let digits = 0;
  for (const v of values) {
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    magnitude = Math.max(magnitude, Math.abs(v));
    digits = Math.max(digits, v.toFixed(precision).split('.')[1]?.replace(/0+$/, '').length ?? 0);
  }
  return { magnitude, digits };
}

/** A reduced value in its unit, as dashboards write it. */
export function formatValue(v: number | null | undefined, unit: string | undefined, precision = 2, scale?: ValueScale): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const p = Math.max(0, Math.min(6, Math.round(precision)));
  if (!unit) {
    if (Math.abs(scale?.magnitude ?? v) >= 1e5) return compactNumber(v);
    return v.toLocaleString('en-US', { minimumFractionDigits: Math.min(scale?.digits ?? 0, p), maximumFractionDigits: p });
  }
  if (unitFamily(unit) === 'percent') return `${v.toFixed(p)}%`;
  return formatMetricValue(v, unit);
}

const COMPARE: Record<Comparator, (a: number, b: number) => boolean> = {
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
};

function matchFormat(v: number | null, formats: ConditionalFormat[]): ConditionalFormat | null {
  if (v === null) return null;
  return formats.find((f) => COMPARE[f.comparator](v, f.value)) ?? null;
}

const REDUCER_LABEL: Record<ValueReducer, string> = { avg: 'Average', sum: 'Sum', min: 'Minimum', max: 'Maximum', last: 'Latest', overall: 'Overall value' };

const pct = (v: number | null, digits = 2) => (v === null || !Number.isFinite(v) ? '—' : `${Number(v.toFixed(digits))}%`);
const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Selected variable values, defaults filled in. */
export function pageValues(variables: TemplateVariable[], values: Record<string, string> | undefined): VariableValues {
  const out: VariableValues = {};
  for (const v of variables) out[v.name] = values?.[v.name] ?? (v.default || ALL_VALUES);
  return out;
}

/** The title a cell shows (its own, else an automatic one), variables filled in. */
export function cellTitle(cell: Cell, values: VariableValues): string {
  return applyTitleVariables(cell.title.trim() || autoCellTitle(cell), values);
}

// ---------------------------------------------------------------- series

interface Output {
  key: string;
  series: string;
  label: string;
}

function shortQueryLabel(q: WidgetQuery): string {
  if (q.source !== 'metrics') return describeCellQuery({ ...q, query: '', groupBy: [] });
  const text = q.query.trim();
  const brace = text.indexOf('{');
  return (brace > 0 ? text.slice(0, brace) : text.split(/\s+by\s+/)[0]!) || q.name;
}

/** The visible queries and formulas of a graph cell, in display order. */
function outputsOf(w: DataWidget, aliases: Record<string, string> = {}): Output[] {
  const out: Output[] = [];
  for (const q of w.options.queries) if (!q.hidden) out.push({ key: q.name, series: q.name, label: aliases[q.name]?.trim() || shortQueryLabel(q) });
  w.options.formulas.forEach((f, i) => {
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

export interface ChartSeries {
  label: string;
  points: Point[];
  color: string;
}

/** The series a timeseries cell draws, labelled and colored as on the dashboard. */
export function timeseriesSeries(cell: CellOf<'timeseries'>, response: QueryResponse, theme: HtmlTheme): ChartSeries[] {
  const outputs = outputsOf(cellToWidget(cell) as DataWidget);
  return response.series.map((s, i) => ({ label: seriesLabel(s, outputs), points: s.points, color: seriesColor(theme, s.group, i) }));
}

// ---------------------------------------------------------------- SVG charts

export interface ChartInput {
  /** Prefix for element ids; unique within the page. */
  id: string;
  series: ChartSeries[];
  from: number;
  to: number;
  display?: 'line' | 'area' | 'bars';
  stacked?: boolean;
  unit?: string | null;
  yMin?: number;
  yMax?: number;
  /** Horizontal reference lines, in the series' unit. */
  thresholds?: Array<{ value: number; label?: string; color: string }>;
  /** Vertical lines at moments (an alert firing, a deploy). */
  marks?: Array<{ at: number; label: string }>;
  width?: number;
  /** Height of the plot with its axes; a legend adds to it. */
  height?: number;
  zone: string;
  theme: HtmlTheme;
  /** Draws the legend inside the SVG (for exports, where the HTML around a chart is lost). */
  legend?: boolean;
  /** Accessible name. */
  title?: string;
}

const n1 = (v: number) => String(Math.round(v * 10) / 10);

function niceStep(span: number, count: number): number {
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
}

function yAxis(lo: number, hi: number, count: number, extend: boolean): { lo: number; hi: number; ticks: number[] } {
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
  const step = niceStep(hi - lo, count);
  if (extend) {
    lo = Math.floor(lo / step + 1e-9) * step;
    hi = Math.ceil(hi / step - 1e-9) * step;
  }
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6 && ticks.length < 20; v += step) ticks.push(Number(v.toPrecision(12)));
  return { lo, hi, ticks };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const X_STEPS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];

/** Time ticks on round local times ("14:30", a date at midnight). */
function xTicks(from: number, to: number, count: number, zone: string): Array<{ at: number; label: string }> {
  const span = to - from;
  const step = X_STEPS.find((s) => span / s <= count) ?? X_STEPS[X_STEPS.length - 1]!;
  const out: Array<{ at: number; label: string }> = [];
  let t = zoned(from, zone).startOf('day');
  if (step < DAY) {
    const k = Math.ceil((from - t.toMillis()) / step);
    t = t.plus({ milliseconds: Math.max(0, k) * step });
    for (; t.toMillis() <= to && out.length < 40; t = t.plus({ milliseconds: step })) {
      if (t.toMillis() < from) continue;
      const midnight = t.hour === 0 && t.minute === 0;
      out.push({ at: t.toMillis(), label: midnight && span > 6 * HOUR ? t.toFormat('LLL d') : t.toFormat('HH:mm') });
    }
  } else {
    const days = Math.round(step / DAY);
    if (t.toMillis() < from) t = t.plus({ days: 1 });
    for (; t.toMillis() <= to && out.length < 40; t = t.plus({ days })) out.push({ at: t.toMillis(), label: t.toFormat('LLL d') });
  }
  return out;
}

interface LegendLayout {
  items: Array<{ x: number; y: number; label: string; color: string }>;
  more: number;
  height: number;
}

function legendLayout(series: ChartSeries[], width: number, top: number): LegendLayout {
  const items: LegendLayout['items'] = [];
  let x = 0;
  let row = 0;
  let more = 0;
  for (const s of series) {
    const label = truncate(s.label, 48);
    const w = 14 + label.length * 6.1 + 14;
    if (x > 0 && x + w > width) {
      row++;
      x = 0;
    }
    if (row >= 4) {
      more++;
      continue;
    }
    items.push({ x, y: top + row * 16, label, color: s.color });
    x += w;
  }
  const rows = items.length ? Math.max(...items.map((i) => i.y)) - top + 16 : 0;
  return { items, more, height: items.length ? rows + (more ? 16 : 0) + 6 : 0 };
}

/** A static chart (lines, areas or bars, stacked or not) with axes in the reader's time zone. */
export function svgChart(c: ChartInput): string {
  const t = c.theme;
  const W = Math.round(c.width ?? 880);
  const H0 = Math.round(c.height ?? 240);
  const display = c.display ?? 'line';
  const stacked = Boolean(c.stacked) && c.series.length > 1;
  const span = Math.max(1, c.to - c.from);
  const textAttrs = `font-family="${FONT}" font-size="10" fill="${t.faint}"`;
  const head = (h: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${h}" width="${W}" height="${h}" role="img" aria-label="${esc(c.title ?? 'Chart')}" style="display:block;max-width:100%;height:auto">` +
    (c.title ? `<title>${esc(c.title)}</title>` : '');

  // Each point's lower and upper edge: stacked series sit on top of the ones before them.
  const acc = new Map<number, number>();
  const layers = c.series.map((s) => ({
    s,
    pts: s.points.map(([at, v]) => {
      if (v === null || !Number.isFinite(v)) return null;
      const lo = stacked ? (acc.get(at) ?? 0) : 0;
      if (stacked) acc.set(at, lo + v);
      return { at, lo, hi: lo + v };
    }),
  }));
  let maxAbs = 0;
  let any = false;
  for (const l of layers)
    for (const p of l.pts)
      if (p) {
        any = true;
        maxAbs = Math.max(maxAbs, Math.abs(p.hi), Math.abs(p.lo));
      }
  if (!any) {
    return `${head(H0)}<rect x="0.5" y="0.5" width="${W - 1}" height="${H0 - 1}" rx="8" fill="none" stroke="${t.border}" stroke-dasharray="4 4"/><text x="${W / 2}" y="${H0 / 2 + 4}" text-anchor="middle" ${textAttrs} font-size="12">No data in this time range</text></svg>`;
  }

  const scale = metricChartScale(c.unit ?? null, maxAbs);
  const f = scale.factor;
  let lo = 0;
  let hi = 0;
  for (const l of layers)
    for (const p of l.pts)
      if (p) {
        lo = Math.min(lo, p.lo * f, p.hi * f);
        hi = Math.max(hi, p.lo * f, p.hi * f);
      }
  for (const th of c.thresholds ?? []) {
    lo = Math.min(lo, th.value * f);
    hi = Math.max(hi, th.value * f);
  }
  const fixed = c.yMin !== undefined || c.yMax !== undefined;
  if (c.yMin !== undefined) lo = c.yMin * f;
  if (c.yMax !== undefined) hi = c.yMax * f;
  const caption = scale.caption;
  const top = caption ? 20 : 10;
  const axis = yAxis(lo, hi, Math.max(2, Math.min(6, Math.floor((H0 - 40) / 42))), !fixed);
  const labels = axis.ticks.map((v) => scale.format(v));
  const padL = Math.min(96, Math.max(30, Math.max(...labels.map((l) => l.length)) * 6 + 12));
  const x0 = padL;
  const x1 = W - 14;
  const y0 = top;
  const y1 = H0 - 22;
  const X = (at: number) => x0 + ((at - c.from) / span) * (x1 - x0);
  const Y = (v: number) => y1 - ((v - axis.lo) / (axis.hi - axis.lo)) * (y1 - y0);
  const clip = `${c.id.replace(/[^A-Za-z0-9_-]/g, '')}-clip`;
  const parts: string[] = [];

  parts.push(`<clipPath id="${clip}"><rect x="${x0}" y="${y0 - 2}" width="${x1 - x0}" height="${y1 - y0 + 4}"/></clipPath>`);
  if (caption) parts.push(`<text x="${x0}" y="11" ${textAttrs}>${esc(caption)}</text>`);
  axis.ticks.forEach((v, i) => {
    const y = n1(Y(v));
    parts.push(`<line x1="${x0}" x2="${x1}" y1="${y}" y2="${y}" stroke="${t.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${x0 - 6}" y="${n1(Y(v) + 3.5)}" text-anchor="end" ${textAttrs}>${esc(labels[i]!)}</text>`);
  });
  for (const tick of xTicks(c.from, c.to, Math.max(2, Math.floor((x1 - x0) / 96)), c.zone)) {
    const x = X(tick.at);
    const anchor = x < x0 + 18 ? 'start' : x > x1 - 18 ? 'end' : 'middle';
    parts.push(`<line x1="${n1(x)}" x2="${n1(x)}" y1="${y1}" y2="${y1 + 4}" stroke="${t.border}"/>`);
    parts.push(`<text x="${n1(x)}" y="${y1 + 15}" text-anchor="${anchor}" ${textAttrs}>${esc(tick.label)}</text>`);
  }
  parts.push(`<line x1="${x0}" x2="${x1}" y1="${y1}" y2="${y1}" stroke="${t.border}"/>`);

  const body: string[] = [];
  if (display === 'bars') {
    let gap = Infinity;
    for (const l of layers)
      for (let i = 1; i < l.s.points.length; i++) {
        const d = l.s.points[i]![0] - l.s.points[i - 1]![0];
        if (d > 0 && d < gap) gap = d;
      }
    const longest = Math.max(1, ...layers.map((l) => l.s.points.length));
    const slot = Number.isFinite(gap) ? (gap / span) * (x1 - x0) : (x1 - x0) / longest;
    const groups = stacked ? 1 : layers.length;
    const bw = Math.max(1, (slot * 0.8) / groups);
    layers.forEach((l, li) => {
      for (const p of l.pts) {
        if (!p) continue;
        const ya = Y(p.lo * f);
        const yb = Y(p.hi * f);
        const x = X(p.at) - (slot * 0.8) / 2 + (stacked ? 0 : li * bw);
        body.push(`<rect x="${n1(x)}" y="${n1(Math.min(ya, yb))}" width="${n1(bw)}" height="${n1(Math.max(0.5, Math.abs(yb - ya)))}" fill="${l.s.color}" fill-opacity="0.85"/>`);
      }
    });
  } else {
    for (const l of layers) {
      const runs: Array<Array<{ at: number; lo: number; hi: number }>> = [];
      let run: Array<{ at: number; lo: number; hi: number }> = [];
      for (const p of l.pts) {
        if (p) run.push(p);
        else if (run.length) {
          runs.push(run);
          run = [];
        }
      }
      if (run.length) runs.push(run);
      for (const r of runs) {
        if (r.length === 1) {
          body.push(`<circle cx="${n1(X(r[0]!.at))}" cy="${n1(Y(r[0]!.hi * f))}" r="2" fill="${l.s.color}"/>`);
          continue;
        }
        const upper = r.map((p, i) => `${i ? 'L' : 'M'}${n1(X(p.at))},${n1(Y(p.hi * f))}`).join('');
        if (display === 'area' || stacked) {
          const lower = [...r]
            .reverse()
            .map((p) => `L${n1(X(p.at))},${n1(Y(p.lo * f))}`)
            .join('');
          body.push(`<path d="${upper}${lower}Z" fill="${l.s.color}" fill-opacity="${display === 'area' ? 0.2 : 0.12}" stroke="none"/>`);
        }
        body.push(`<path d="${upper}" fill="none" stroke="${l.s.color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`);
      }
    }
  }
  for (const th of c.thresholds ?? []) {
    const y = n1(Y(th.value * f));
    body.push(`<line x1="${x0}" x2="${x1}" y1="${y}" y2="${y}" stroke="${th.color}" stroke-width="1.2" stroke-dasharray="5 4"/>`);
    if (th.label) body.push(`<text x="${x1 - 4}" y="${n1(Y(th.value * f) - 4)}" text-anchor="end" ${textAttrs} fill="${th.color}">${esc(truncate(th.label, 40))}</text>`);
  }
  for (const m of c.marks ?? []) {
    if (m.at < c.from || m.at > c.to) continue;
    const x = X(m.at);
    body.push(`<line x1="${n1(x)}" x2="${n1(x)}" y1="${y0}" y2="${y1}" stroke="${t.accent}" stroke-width="1.2" stroke-dasharray="3 3"/>`);
    const anchor = x > x1 - 120 ? 'end' : 'start';
    body.push(`<text x="${n1(anchor === 'end' ? x - 4 : x + 4)}" y="${y0 + 10}" text-anchor="${anchor}" ${textAttrs} fill="${t.accent}">${esc(truncate(m.label, 36))}</text>`);
  }
  parts.push(`<g clip-path="url(#${clip})">${body.join('')}</g>`);

  let height = H0;
  if (c.legend && c.series.length) {
    const lg = legendLayout(c.series, W - x0, H0 + 6);
    for (const it of lg.items)
      parts.push(
        `<rect x="${n1(x0 + it.x)}" y="${it.y}" width="9" height="9" rx="2" fill="${it.color}"/><text x="${n1(x0 + it.x + 14)}" y="${it.y + 8.5}" ${textAttrs} font-size="11" fill="${t.muted}">${esc(it.label)}</text>`,
      );
    if (lg.more) parts.push(`<text x="${x0}" y="${H0 + 6 + 4 * 16 + 8.5}" ${textAttrs} font-size="11">+${lg.more} more</text>`);
    height = H0 + lg.height;
  }
  return `${head(height)}${parts.join('')}</svg>`;
}

/** A small trend line (query values). */
function sparkSvg(points: Point[], color: string, width = 320, height = 44): string {
  const valid = points.filter((p): p is [number, number] => p[1] !== null && Number.isFinite(p[1]));
  if (valid.length < 2) return '';
  const t0 = points[0]![0];
  const t1 = points[points.length - 1]![0];
  let lo = Infinity;
  let hi = -Infinity;
  for (const [, v] of valid) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const x = (at: number) => ((at - t0) / (t1 - t0 || 1)) * width;
  const y = (v: number) => height - 3 - ((v - lo) / (hi - lo || 1)) * (height - 6);
  const d = valid.map(([at, v], i) => `${i ? 'L' : 'M'}${n1(x(at))},${n1(y(v))}`).join('');
  const area = `${d}L${n1(x(valid[valid.length - 1]![0]))},${height}L${n1(x(valid[0]![0]))},${height}Z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true" style="display:block;width:100%;max-width:${width}px;height:auto;margin:10px auto 0"><path d="${area}" fill="${color}" fill-opacity="0.12"/><path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.7" stroke-width="1.5"/></svg>`;
}

// ---------------------------------------------------------------- Markdown

interface RenderCtx {
  theme: HtmlTheme;
  zone: string;
  values: VariableValues;
  /** Origin that same-site links and images resolve against. */
  baseUrl: string;
  now: number;
  /** Chart width in px. */
  width: number;
  /** Anchors of each Markdown cell's top-level headings, in order. */
  anchors: Map<string, string[]>;
  /** When the whole page was frozen: snapshots from that moment don't get their own label. */
  frozenAt?: string;
}

function absolute(url: string, base: string): string {
  return url.startsWith('/') && !url.startsWith('//') ? `${base.replace(/\/$/, '')}${url}` : url;
}

function inlineHtml(nodes: MdInline[], r: RenderCtx): string {
  let out = '';
  for (const n of nodes) {
    switch (n.t) {
      case 'text':
        out += esc(n.v);
        break;
      case 'code':
        out += `<code>${esc(n.v)}</code>`;
        break;
      case 'strong':
        out += `<strong>${inlineHtml(n.c, r)}</strong>`;
        break;
      case 'em':
        out += `<em>${inlineHtml(n.c, r)}</em>`;
        break;
      case 'del':
        out += `<del>${inlineHtml(n.c, r)}</del>`;
        break;
      case 'link': {
        const local = n.href.startsWith('#');
        out += `<a href="${esc(local ? n.href : absolute(n.href, r.baseUrl))}"${local ? '' : ' target="_blank" rel="noopener noreferrer nofollow"'}>${inlineHtml(n.c, r)}</a>`;
        break;
      }
      case 'image':
        out += `<img src="${esc(absolute(n.src, r.baseUrl))}" alt="${esc(n.alt)}">`;
        break;
      case 'br':
        out += '<br>';
        break;
    }
  }
  return out;
}

const inline = (text: string, r: RenderCtx) => inlineHtml(parseInline(text), r);

const CALLOUT: Record<MdCallout, { label: string; color: (t: HtmlTheme) => string }> = {
  note: { label: 'Note', color: (t) => t.colors.blue },
  tip: { label: 'Tip', color: (t) => t.colors.green },
  important: { label: 'Important', color: (t) => (t.dark ? '#a78bfa' : '#7c3aed') },
  warning: { label: 'Warning', color: (t) => t.colors.amber },
  caution: { label: 'Caution', color: (t) => t.colors.red },
};

function blocksHtml(blocks: MdBlock[], r: RenderCtx, anchors?: string[]): string {
  let heading = 0;
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.t) {
      case 'heading': {
        const id = anchors?.[heading++];
        const level = Math.max(1, Math.min(6, b.level));
        out.push(`<h${level}${id ? ` id="${esc(id)}"` : ''}>${inline(b.text, r)}</h${level}>`);
        break;
      }
      case 'paragraph':
        out.push(`<p>${inline(b.text, r)}</p>`);
        break;
      case 'code':
        out.push(`<pre><code>${esc(b.text)}</code></pre>`);
        break;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        const items = b.items.map((it) => {
          const only = it.blocks.length === 1 && it.blocks[0]!.t === 'paragraph' ? it.blocks[0] : null;
          const inner = only && only.t === 'paragraph' ? inline(only.text, r) : blocksHtml(it.blocks, r);
          if (it.checked === null) return `<li>${inner}</li>`;
          return `<li class="task"><span class="box${it.checked ? ' on' : ''}">${it.checked ? '✓' : ''}</span>${inner}</li>`;
        });
        out.push(`<${tag}${b.ordered && b.start !== 1 ? ` start="${b.start}"` : ''}${b.items.some((i) => i.checked !== null) ? ' class="tasks"' : ''}>${items.join('')}</${tag}>`);
        break;
      }
      case 'quote':
        if (b.callout) {
          const meta = CALLOUT[b.callout];
          const color = meta.color(r.theme);
          out.push(`<div class="callout" style="border-left-color:${color}"><div class="callout-title" style="color:${color}">${meta.label}</div>${blocksHtml(b.blocks, r)}</div>`);
        } else out.push(`<blockquote>${blocksHtml(b.blocks, r)}</blockquote>`);
        break;
      case 'table': {
        const al = (i: number) => (b.align[i] ? ` style="text-align:${b.align[i]}"` : '');
        const head = b.head.some((c) => c.trim()) ? `<thead><tr>${b.head.map((c, i) => `<th${al(i)}>${inline(c, r)}</th>`).join('')}</tr></thead>` : '';
        const rows = b.rows.map((row) => `<tr>${b.head.map((_, i) => `<td${al(i)}>${inline(row[i] ?? '', r)}</td>`).join('')}</tr>`).join('');
        out.push(`<div class="scroll"><table class="md">${head}<tbody>${rows}</tbody></table></div>`);
        break;
      }
      case 'rule':
        out.push('<hr>');
        break;
    }
  }
  return out.join('\n');
}

/** Markdown to HTML for an email or page (links and images already vetted by the parser). */
export function markdownHtml(text: string, opts: { theme: HtmlTheme; baseUrl: string }): string {
  return blocksHtml(parseMarkdown(text), { theme: opts.theme, zone: 'utc', values: {}, baseUrl: opts.baseUrl, now: Date.now(), width: 880, anchors: new Map() });
}

// ---------------------------------------------------------------- cells

function notice(text: string, tone: 'muted' | 'error' = 'muted'): string {
  return `<div class="notice${tone === 'error' ? ' err' : ''}">${esc(text)}</div>`;
}

function dataTable(head: Array<{ label: string; cls?: string }>, rows: string[][], cls = ''): string {
  return `<div class="scroll"><table class="data ${cls}"><thead><tr>${head.map((h) => `<th${h.cls ? ` class="${h.cls}"` : ''}>${esc(h.label)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

const td = (html: string, cls = '') => `<td${cls ? ` class="${cls}"` : ''}>${html}</td>`;
const pill = (text: string, color: string) => `<span class="pill" style="color:${color};border-color:${color}55;background:${color}14">${esc(text)}</span>`;

function timeseriesHtml(cell: CellOf<'timeseries'>, res: CellRenderResponse & { data: { kind: 'query' } }, r: RenderCtx, title: string): string {
  const o = cell.options;
  const response = res.data.response;
  const series = timeseriesSeries(cell, response, r.theme);
  const unit = o.unit?.trim() || response.series.find((s) => s.unit)?.unit || null;
  const svg = svgChart({
    id: `c-${cell.id}`,
    series,
    from: res.from,
    to: res.to,
    display: o.display,
    stacked: o.stacked,
    unit,
    yMin: o.yMin,
    yMax: o.yMax,
    thresholds: o.markers.map((m) => ({ value: m.value, label: m.label, color: r.theme.colors[m.color] })),
    marks: cell.marks,
    width: r.width,
    height: CELL_HEIGHT_PX[cell.size ?? 'm'],
    zone: r.zone,
    theme: r.theme,
    title,
  });
  const showLegend = o.legend === 'bottom' || (o.legend === 'auto' && series.length > 1);
  const legend =
    showLegend && series.length
      ? `<div class="legend">${series
          .slice(0, 40)
          .map((s) => `<span><i style="background:${s.color}"></i>${esc(truncate(s.label, 80))}</span>`)
          .join('')}${series.length > 40 ? `<span>+${series.length - 40} more</span>` : ''}</div>`
      : '';
  return svg + legend;
}

export interface ScalarValue {
  value: number | null;
  text: string;
  /** The conditional format the value meets. */
  color: WidgetColor | null;
  spark: Point[] | null;
  error: string | null;
}

/** The number a query value cell shows. */
export function queryValueOf(cell: CellOf<'query_value'>, response: QueryResponse): ScalarValue {
  const o = cell.options;
  const w = cellToWidget(cell) as DataWidget;
  const key = primaryOutputKey(w);
  const scalars = scalarOutputs(w, response, () => o.reducer, true);
  const s = key ? scalars.outputs[key]?.[0] : undefined;
  const value = s?.value ?? null;
  return {
    value,
    text: formatValue(value, o.unit?.trim() || s?.unit, o.precision),
    color: matchFormat(value, o.conditionalFormats)?.color ?? null,
    spark: o.sparkline && value !== null ? scalarTrend(w, response, o.reducer) : null,
    error: scalars.error,
  };
}

export interface ToplistRow {
  label: string;
  value: number;
  text: string;
  /** Bar length, 0–100. */
  share: number;
}

/** The ranked rows a top list cell shows. */
export function toplistOf(cell: CellOf<'toplist'>, response: QueryResponse): { rows: ToplistRow[]; error: string | null } {
  const o = cell.options;
  const w = cellToWidget(cell) as DataWidget;
  const key = primaryOutputKey(w);
  const scalars = scalarOutputs(w, response, () => o.reducer);
  const list = (key ? scalars.outputs[key] : undefined) ?? [];
  const ranked = list
    .filter((s): s is typeof s & { value: number } => s.value !== null && Number.isFinite(s.value))
    .sort((a, b) => (o.order === 'desc' ? b.value - a.value : a.value - b.value))
    .slice(0, o.limit);
  const unit = o.unit?.trim() || list.find((s) => s.unit)?.unit;
  const max = Math.max(0, ...ranked.map((x) => Math.abs(x.value))) || 1;
  const scale = valueScale(ranked.map((x) => x.value));
  return {
    rows: ranked.map((s) => ({ label: groupLabel(s.group) || s.label, value: s.value, text: formatValue(s.value, unit, undefined, scale), share: (Math.abs(s.value) / max) * 100 })),
    error: scalars.error,
  };
}

export interface TableData {
  head: Array<{ label: string; numeric: boolean }>;
  /** Cell texts; null for a missing tag value. */
  rows: Array<Array<string | null>>;
  error: string | null;
}

/** The rows and columns a table cell shows, sorted and limited as configured. */
export function tableOf(cell: CellOf<'table'>, response: QueryResponse): TableData {
  const o = cell.options;
  const w = cellToWidget(cell) as DataWidget;
  const outputs = outputsOf(w, o.aliases);
  const scalars = scalarOutputs(w, response, (name) => o.reducers?.[name] ?? o.reducer);
  const tags: string[] = [];
  const byGroup = new Map<string, { group: Record<string, string>; values: Record<string, number | null> }>();
  const units: Record<string, string | undefined> = {};
  for (const out of outputs)
    for (const s of scalars.outputs[out.key] ?? []) {
      for (const k of Object.keys(s.group)) if (!tags.includes(k)) tags.push(k);
      const gk = groupKey(s.group);
      let row = byGroup.get(gk);
      if (!row) byGroup.set(gk, (row = { group: s.group, values: {} }));
      row.values[out.key] = s.value;
      units[out.key] ??= o.unit?.trim() || s.unit;
    }
  const dir = o.sort.order === 'asc' ? 1 : -1;
  const isTag = tags.includes(o.sort.by);
  const rows = [...byGroup.values()]
    .sort((a, b) => {
      if (isTag) return dir * (a.group[o.sort.by] ?? '').localeCompare(b.group[o.sort.by] ?? '', undefined, { numeric: true });
      const av = a.values[o.sort.by] ?? null;
      const bv = b.values[o.sort.by] ?? null;
      if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
      return dir * (av - bv);
    })
    .slice(0, o.limit);
  const scales = Object.fromEntries(outputs.map((out) => [out.key, valueScale(rows.map((x) => x.values[out.key]))]));
  return {
    head: [...tags.map((label) => ({ label, numeric: false })), ...outputs.map((out) => ({ label: out.label, numeric: true }))],
    rows: rows.map((row) => [...tags.map((tg) => row.group[tg] ?? null), ...outputs.map((out) => formatValue(row.values[out.key], units[out.key], undefined, scales[out.key]))]),
    error: scalars.error,
  };
}

function queryValueHtml(cell: CellOf<'query_value'>, response: QueryResponse, r: RenderCtx): string {
  const v = queryValueOf(cell, response);
  if (v.error) return notice(v.error, 'error');
  if (v.value === null) return notice('No data in this time range');
  const color = v.color ? r.theme.colors[v.color] : r.theme.text;
  return `<div class="qv"><div class="qv-num" style="color:${color}">${esc(v.text)}</div><div class="qv-sub">${REDUCER_LABEL[cell.options.reducer]} over the time range</div>${
    v.spark ? sparkSvg(v.spark, v.color ? color : r.theme.accent) : ''
  }</div>`;
}

function toplistHtml(cell: CellOf<'toplist'>, response: QueryResponse, r: RenderCtx): string {
  const { rows, error } = toplistOf(cell, response);
  if (error) return notice(error, 'error');
  if (!rows.length) return notice('No data in this time range');
  return `<table class="toplist">${rows
    .map(
      (s, i) =>
        `<tr><td class="rank">${i + 1}</td><td class="name"><div class="bar-label">${esc(truncate(s.label, 120))}</div><div class="bar"><div style="width:${Math.max(1.5, s.share).toFixed(1)}%;background:${
          r.theme.accent
        }"></div></div></td><td class="num">${esc(s.text)}</td></tr>`,
    )
    .join('')}</table>`;
}

function tableHtml(cell: CellOf<'table'>, response: QueryResponse): string {
  const t = tableOf(cell, response);
  if (t.error) return notice(t.error, 'error');
  if (!t.rows.length) return notice('No data in this time range');
  return dataTable(
    t.head.map((h) => ({ label: h.label, cls: h.numeric ? 'num' : undefined })),
    t.rows.map((row) => row.map((v, i) => (t.head[i]!.numeric ? td(esc(v ?? '—'), 'num') : td(v === null ? '<span class="faint">—</span>' : esc(v))))),
  );
}

export function logColumn(attrs: Record<string, unknown>, entry: Record<string, unknown>, column: string): string {
  if (!column.startsWith('@')) {
    const v = entry[column];
    return v === null || v === undefined || v === '' ? '' : String(v);
  }
  const path = column.slice(1);
  let v: unknown = Object.prototype.hasOwnProperty.call(attrs, path) ? attrs[path] : undefined;
  if (v === undefined) {
    v = attrs;
    for (const part of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
  }
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function logsHtml(cell: CellOf<'log_stream'>, data: Extract<CellData, { kind: 'logs' }>, r: RenderCtx): string {
  if (!data.logs.length) return notice('No logs in this time range');
  const cols = cell.options.columns;
  return dataTable(
    [{ label: 'Time' }, { label: 'Status' }, ...cols.map((label) => ({ label })), { label: 'Message' }],
    data.logs.map((l) => [
      td(esc(formatWhen(l.timestamp, r.zone, 'LLL d HH:mm:ss')), 'nowrap faint mono'),
      td(`<span style="color:${toneOf(r.theme, l.status)}">${esc(l.status.toUpperCase())}</span>`, 'nowrap mono'),
      ...cols.map((c) => td(esc(truncate(logColumn(l.attributes, l as unknown as Record<string, unknown>, c), 80)), 'mono muted')),
      td(esc(truncate(l.message, 600)), 'mono msg'),
    ]),
    'logs',
  );
}

function spansHtml(data: Extract<CellData, { kind: 'spans' }>, r: RenderCtx): string {
  if (!data.spans.length) return notice('No traces in this time range');
  return dataTable(
    [{ label: 'Time' }, { label: 'Service' }, { label: 'Resource' }, { label: 'Duration', cls: 'num' }, { label: 'Status' }],
    data.spans.map((s) => [
      td(esc(formatWhen(s.start, r.zone, 'LLL d HH:mm:ss')), 'nowrap faint mono'),
      td(esc(s.service), 'nowrap'),
      td(`${esc(truncate(s.resource || s.name, 140))}${s.resource && s.name !== s.resource ? `<div class="faint small">${esc(truncate(s.name, 80))}</div>` : ''}`),
      td(esc(formatDuration(s.durationMs)), 'num'),
      td(
        s.status === 'error'
          ? `<span style="color:${r.theme.colors.red}">${esc(s.httpStatus ? `error ${s.httpStatus}` : 'error')}</span>${s.statusMessage ? `<div class="faint small">${esc(truncate(s.statusMessage, 100))}</div>` : ''}`
          : `<span style="color:${r.theme.colors.green}">${esc(s.httpStatus ? String(s.httpStatus) : 'ok')}</span>`,
        'nowrap',
      ),
    ]),
  );
}

function eventsHtml(data: Extract<CellData, { kind: 'events' }>, r: RenderCtx): string {
  if (!data.events.length) return notice('No events in this time range');
  return dataTable(
    [{ label: 'Time' }, { label: 'Kind' }, { label: 'Event' }, { label: 'Service' }],
    data.events.map((e) => [
      td(esc(formatWhen(e.ts, r.zone, 'LLL d HH:mm')), 'nowrap faint mono'),
      td(pill(CHANGE_EVENT_KIND_LABELS[e.kind] ?? e.kind, e.kind === 'deployment' ? r.theme.accent : e.kind === 'alert' ? r.theme.colors.red : r.theme.colors.gray), 'nowrap'),
      td(`${esc(truncate(e.title, 160))}${e.version ? ` <span class="faint">${esc(e.version)}</span>` : ''}${e.author ? `<div class="faint small">by ${esc(e.author)}</div>` : ''}`),
      td(esc([e.service, e.env].filter(Boolean).join(' · ') || '—'), 'nowrap muted'),
    ]),
  );
}

const MONITOR_ORDER = ['down', 'degraded', 'pending', 'maintenance', 'paused', 'up'];

function monitorsHtml(cell: CellOf<'monitor_summary'>, data: Extract<CellData, { kind: 'monitors' }>, r: RenderCtx): string {
  const list: NotebookMonitor[] = data.monitors;
  if (!list.length) return notice('No monitors match this cell’s filters');
  const counts = new Map<string, number>();
  for (const m of list) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const display = cell.options.display;
  const tiles = MONITOR_ORDER.filter((s) => s === 'up' || s === 'down' || counts.get(s));
  const tileHtml =
    display === 'list'
      ? ''
      : `<table class="tiles"><tr>${tiles
          .map((s) => {
            const n = counts.get(s) ?? 0;
            return `<td><div class="tile-num" style="color:${n ? toneOf(r.theme, s) : r.theme.faint}">${n}</div><div class="tile-label">${esc(s)}</div></td>`;
          })
          .join('')}</tr></table>`;
  const listHtml =
    display === 'counts'
      ? ''
      : dataTable(
          [{ label: 'Monitor' }, { label: 'Type' }, { label: 'Latency', cls: 'num' }, { label: 'Uptime', cls: 'num' }],
          list.map((m) => [
            td(`<span class="dot" style="background:${toneOf(r.theme, m.status)}"></span>${esc(m.name)}`),
            td(esc(m.type), 'muted nowrap'),
            td(m.lastLatencyMs === null ? '—' : esc(formatDuration(m.lastLatencyMs)), 'num'),
            td(pct(m.uptime, 2), 'num'),
          ]),
        );
  const more = data.total > list.length ? `<div class="faint small">${data.total - list.length} more not shown</div>` : '';
  return tileHtml + listHtml + more;
}

function sloHtml(slo: NotebookSlo, r: RenderCtx): string {
  const st = slo.status;
  const meeting = st.sli !== null && st.sli >= slo.target;
  const sliColor = st.sli === null ? r.theme.faint : meeting ? r.theme.colors.green : r.theme.colors.red;
  const budget = st.budgetRemaining === null ? null : st.budgetRemaining * 100;
  const budgetColor = budget === null ? r.theme.faint : budget > 50 ? r.theme.colors.green : budget > 25 ? r.theme.colors.amber : r.theme.colors.red;
  const burn = (v: number | null) => {
    if (v === null || !Number.isFinite(v)) return '<span class="faint">—</span>';
    const color = v >= slo.pageBurnRate ? r.theme.colors.red : v > 1 ? r.theme.colors.amber : r.theme.text;
    return `<span style="color:${color}">${esc(v.toFixed(v >= 10 ? 0 : 1))}×</span>`;
  };
  return `<div class="slo"><div class="muted">${esc(slo.name)} · target ${esc(String(slo.target))}% over ${slo.windowDays}d</div>
<div class="slo-num" style="color:${sliColor}">${esc(pct(st.sli, 3))}</div><div class="faint small">${st.sli === null ? 'No data yet' : meeting ? 'Meeting target' : 'Below target'}</div>
<div class="small muted" style="margin-top:10px">Error budget left · <strong style="color:${budgetColor}">${budgetLeft(st.budgetRemaining, 1)}</strong></div>
<div class="bar"><div style="width:${budget === null ? 0 : Math.max(0, Math.min(100, budget)).toFixed(1)}%;background:${budgetColor}"></div></div>
<div class="small muted" style="margin-top:8px">Burn rate 1h ${burn(st.burnRate1h)} · 6h ${burn(st.burnRate6h)} · pages at ${esc(String(slo.pageBurnRate))}×</div></div>`;
}

function alertsHtml(data: Extract<CellData, { kind: 'alerts' }>, r: RenderCtx): string {
  if (!data.alerts.length) return notice('No alerts. All quiet.');
  const rows = dataTable(
    [{ label: 'Severity' }, { label: 'Alert' }, { label: 'Status' }, { label: 'Opened' }],
    data.alerts.map((a) => [
      td(pill(a.severity, toneOf(r.theme, a.severity)), 'nowrap'),
      td(`<a href="${esc(absolute(`/alerts/${a.id}`, r.baseUrl))}">#${a.id}</a> ${esc(truncate(a.summary, 160))}<div class="faint small">${esc(a.monitorName ?? a.serviceName ?? a.source)}</div>`),
      td(pill(a.status, toneOf(r.theme, a.status)), 'nowrap'),
      td(esc(formatWhen(a.createdAt, r.zone, 'LLL d HH:mm')), 'nowrap faint'),
    ]),
  );
  return rows + (data.total > data.alerts.length ? `<div class="faint small">${data.total - data.alerts.length} more not shown</div>` : '');
}

function alertHtml(a: NotebookAlert, r: RenderCtx): string {
  const facts: Array<[string, string]> = [
    ['Status', pill(a.status, toneOf(r.theme, a.status))],
    ['Severity', pill(a.severity, toneOf(r.theme, a.severity))],
    ['Service', esc(a.serviceName ?? '—')],
    ...(a.monitorName ? ([['Monitor', esc(a.monitorName)]] as Array<[string, string]>) : []),
    ['Opened', esc(formatWhen(a.createdAt, r.zone))],
    ...(a.acknowledgedAt ? ([['Acknowledged', `${esc(formatWhen(a.acknowledgedAt, r.zone))}${a.acknowledgedBy ? ` by ${esc(a.acknowledgedBy)}` : ''}`]] as Array<[string, string]>) : []),
    ...(a.resolvedAt ? ([['Resolved', `${esc(formatWhen(a.resolvedAt, r.zone))}${a.resolvedBy ? ` by ${esc(a.resolvedBy)}` : ''}`]] as Array<[string, string]>) : []),
    ...(a.dedupCount > 0 ? ([['Events merged', String(a.dedupCount + 1)]] as Array<[string, string]>) : []),
  ];
  const log = a.logs.length
    ? `<div class="label">Activity</div><ul class="timeline">${a.logs
        .map((l) => `<li><span class="faint mono">${esc(formatWhen(l.at, r.zone, 'LLL d HH:mm'))}</span> <strong>${esc(l.event)}</strong> ${esc(truncate(l.message, 300))}${l.user ? ` <span class="faint">· ${esc(l.user)}</span>` : ''}</li>`)
        .join('')}</ul>`
    : '';
  return `<div class="entity-title"><a href="${esc(absolute(`/alerts/${a.id}`, r.baseUrl))}">Alert #${a.id}</a> · ${esc(a.summary)}</div>${factsHtml(facts)}${
    a.details.trim() ? `<pre class="details">${esc(truncate(a.details, 4000))}</pre>` : ''
  }${log}`;
}

function factsHtml(facts: Array<[string, string]>): string {
  return `<table class="facts">${facts.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('')}</table>`;
}

function incidentHtml(inc: NotebookIncident, r: RenderCtx): string {
  const facts: Array<[string, string]> = [
    ['Severity', pill(inc.severity, inc.severity === 'SEV-1' || inc.severity === 'SEV-2' ? r.theme.colors.red : r.theme.colors.amber)],
    ['State', esc(inc.status || inc.state)],
    ['Commander', esc(inc.commander ?? '—')],
    ['Services', esc(inc.services.map((s) => s.name).join(', ') || '—')],
    ['Declared', esc(formatWhen(inc.declaredAt, r.zone))],
    ...(inc.resolvedAt ? ([['Resolved', esc(formatWhen(inc.resolvedAt, r.zone))]] as Array<[string, string]>) : []),
    ...(inc.impactStartedAt
      ? ([
          [
            'Impact',
            `${esc(formatWhen(inc.impactStartedAt, r.zone))} – ${inc.impactEndedAt ? esc(formatWhen(inc.impactEndedAt, r.zone)) : 'ongoing'}${
              inc.impactEndedAt ? ` <span class="faint">(${esc(formatDuration(Date.parse(inc.impactEndedAt) - Date.parse(inc.impactStartedAt)))})</span>` : ''
            }`,
          ],
        ] as Array<[string, string]>)
      : []),
    ['Customer impact', inc.customerImpact ? 'Yes' : 'No'],
  ];
  const md = (label: string, text: string) => (text.trim() ? `<div class="label">${label}</div><div class="md">${blocksHtml(parseMarkdown(text), r)}</div>` : '');
  const updates = inc.updates.length
    ? `<div class="label">Status updates</div><ul class="timeline">${inc.updates
        .slice(0, 30)
        .map((u) => `<li><span class="faint mono">${esc(formatWhen(u.at, r.zone, 'LLL d HH:mm'))}</span> <strong>${esc(u.status)}</strong> ${esc(truncate(u.message, 600))}</li>`)
        .join('')}</ul>`
    : '';
  const timeline = inc.timeline.length
    ? `<div class="label">Timeline</div><ul class="timeline">${inc.timeline
        .slice(0, 60)
        .map((e) => `<li><span class="faint mono">${esc(formatWhen(e.at, r.zone, 'LLL d HH:mm'))}</span> ${inline(truncate(e.body, 600), r)}${e.author ? ` <span class="faint">· ${esc(e.author)}</span>` : ''}</li>`)
        .join('')}</ul>`
    : '';
  return `<div class="entity-title">${esc(inc.key)} · ${esc(inc.title)}</div>${factsHtml(facts)}${md('Summary', inc.summary)}${md('Root cause', inc.rootCause)}${updates}${timeline}`;
}

function imageHtml(cell: CellOf<'image'>, r: RenderCtx): string {
  const src = safeUrl(cell.options.src, 'image');
  if (!src) return notice('No image');
  return `<figure class="image"><img src="${esc(absolute(src, r.baseUrl))}" alt="${esc(cell.options.alt)}">${cell.options.caption.trim() ? `<figcaption>${esc(cell.options.caption)}</figcaption>` : ''}</figure>`;
}

/** What a cell shows: its snapshot if it has one, else the resolved result. */
export function cellResult(cell: Cell, results: Map<string, CellRenderResponse>): CellRenderResponse | undefined {
  if (cell.snapshot) return { from: cell.snapshot.from, to: cell.snapshot.to, data: cell.snapshot.data };
  return results.get(cell.id);
}

function cellBody(cell: Cell, res: CellRenderResponse | undefined, r: RenderCtx, title: string): string {
  if (cell.type === 'markdown') return '';
  if (cell.type === 'image') return imageHtml(cell, r);
  const data = res?.data;
  if (!data || data.kind === 'none') return notice('Not loaded');
  switch (data.kind) {
    case 'pending':
    case 'unavailable':
    case 'missing':
      return notice(data.message);
    case 'error':
      return notice(data.message, 'error');
    case 'query': {
      const warn = data.response.warnings?.length ? `<div class="faint small">${esc(data.response.warnings.slice(0, 3).join(' · '))}</div>` : '';
      if (cell.type === 'timeseries') return timeseriesHtml(cell, res as CellRenderResponse & { data: { kind: 'query' } }, r, title) + warn;
      if (cell.type === 'query_value') return queryValueHtml(cell, data.response, r) + warn;
      if (cell.type === 'toplist') return toplistHtml(cell, data.response, r) + warn;
      if (cell.type === 'table') return tableHtml(cell, data.response) + warn;
      return notice('Unsupported cell');
    }
    case 'logs':
      return cell.type === 'log_stream' ? logsHtml(cell, data, r) : notice('Unsupported cell');
    case 'spans':
      return spansHtml(data, r);
    case 'events':
      return eventsHtml(data, r);
    case 'monitors':
      return cell.type === 'monitor_summary' ? monitorsHtml(cell, data, r) : notice('Unsupported cell');
    case 'slo':
      return sloHtml(data.slo, r);
    case 'alerts':
      return alertsHtml(data, r);
    case 'alert':
      return alertHtml(data.alert, r);
    case 'incident':
      return incidentHtml(data.incident, r);
  }
}

function cellHtml(cell: Cell, res: CellRenderResponse | undefined, r: RenderCtx, notebookWindow: { from: number; to: number }): string {
  if (cell.type === 'markdown') {
    const text = applyTitleVariables(cell.options.text, r.values);
    if (!text.trim()) return '';
    return `<section class="md" id="cell-${esc(cell.id)}">${cell.title.trim() ? `<h3 class="cell-title">${esc(applyTitleVariables(cell.title, r.values))}</h3>` : ''}${blocksHtml(parseMarkdown(text), r, r.anchors.get(cell.id))}</section>`;
  }
  const title = cellTitle(cell, r.values);
  const meta: string[] = [];
  const frozenNow = Boolean(cell.snapshot && cell.snapshot.takenAt === r.frozenAt);
  if (res && cell.type !== 'image' && ((cell.snapshot && !frozenNow) || cell.time || res.from !== notebookWindow.from || res.to !== notebookWindow.to) && res.to > res.from)
    meta.push(esc(formatRange(res.from, res.to, r.zone)));
  if (cell.snapshot && cell.snapshot.takenAt !== r.frozenAt) meta.push(`<span class="snap"${cell.snapshot.takenBy ? ` title="Taken by ${esc(cell.snapshot.takenBy)}"` : ''}>Snapshot · ${esc(formatWhen(cell.snapshot.takenAt, r.zone, 'LLL d HH:mm'))}</span>`);
  const head = title || meta.length ? `<div class="cell-head"><h3 class="cell-title">${esc(title)}</h3><div class="cell-meta">${meta.join(' ')}</div></div>` : '';
  return `<section class="cell" id="cell-${esc(cell.id)}">${head}${cellBody(cell, res, r, title)}</section>`;
}

// ---------------------------------------------------------------- page

export interface PageNotebook extends NotebookInput {
  owner?: { name: string } | null;
  updatedAt?: string | null;
  links?: NotebookLinks | null;
}

export interface PageOptions {
  theme: HtmlTheme;
  /** IANA zone times are written in. */
  zone: string;
  now: number;
  /** Origin same-site links and images resolve against. */
  baseUrl: string;
  values?: Record<string, string>;
  /** A line above the title ("Read-only link · expires Dec 18"). */
  banner?: string;
  /** A button under the title. */
  link?: { href: string; label: string };
  /** Text in the footer. */
  footer?: string;
  /** Narrower layout and smaller charts for email clients. */
  email?: boolean;
  /** The page shows content frozen at this moment (frozen links, reports). */
  frozenAt?: string;
}

function css(t: HtmlTheme, email: boolean): string {
  const soft = t.dark ? '#1b2030' : '#f1f3f7';
  return `*{box-sizing:border-box}
body{margin:0;background:${t.bg};color:${t.text};font:14px/1.6 ${FONT};-webkit-text-size-adjust:100%}
a{color:${t.accent};text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:${email ? 680 : 980}px;margin:0 auto;padding:${email ? '20px 14px 32px' : '32px 24px 56px'}}
.brand{font-weight:700;letter-spacing:.12em;color:${t.accent};font-size:12px}
.banner{margin-top:14px;padding:8px 12px;border:1px solid ${t.border};background:${soft};border-radius:8px;color:${t.muted};font-size:12.5px}
h1.title{font-size:${email ? 24 : 30}px;line-height:1.25;margin:14px 0 6px;letter-spacing:-.01em}
.meta{color:${t.muted};font-size:13px}.meta span+span:before{content:"·";margin:0 8px;color:${t.faint}}
.tags{margin-top:8px}.tag{display:inline-block;font-size:11.5px;color:${t.muted};border:1px solid ${t.border};border-radius:999px;padding:1px 9px;margin:0 6px 4px 0}
.btn{display:inline-block;background:${t.button};color:#fff!important;padding:9px 16px;border-radius:8px;font-weight:600;font-size:13.5px;margin-top:14px}
.toc{border:1px solid ${t.border};background:${t.card};border-radius:12px;padding:12px 18px;margin:22px 0 6px;font-size:13.5px}
.toc-title{font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:${t.faint};margin-bottom:4px}
.toc a{color:${t.muted}}.toc div{padding:1px 0}
main{margin-top:18px}
section.md{margin:18px 0}
.md h1,.md h2,.md h3,.md h4,.md h5,.md h6{line-height:1.3;margin:22px 0 8px}
.md h1{font-size:24px}.md h2{font-size:20px}.md h3{font-size:17px}.md h4,.md h5,.md h6{font-size:15px}
.md p{margin:8px 0}.md ul,.md ol{margin:8px 0;padding-left:24px}.md li{margin:3px 0}
.md img{max-width:100%;border-radius:8px}
ul.tasks{list-style:none;padding-left:4px}.task .box{display:inline-block;width:14px;height:14px;line-height:12px;text-align:center;font-size:10px;border:1px solid ${t.faint};border-radius:4px;margin-right:8px;vertical-align:-2px}
.task .box.on{background:${t.accent};border-color:${t.accent};color:#fff}
blockquote{margin:10px 0;padding:2px 14px;border-left:3px solid ${t.border};color:${t.muted}}
.callout{margin:12px 0;padding:8px 14px;border-left:3px solid;background:${soft};border-radius:6px}
.callout-title{font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
pre{background:${t.code};border:1px solid ${t.border};border-radius:8px;padding:10px 12px;overflow:auto;font:12.5px/1.5 ${MONO};white-space:pre}
code{font-family:${MONO};font-size:.9em;background:${t.code};border:1px solid ${t.border};padding:0 4px;border-radius:4px}
pre code{background:none;border:0;padding:0}
hr{border:0;border-top:1px solid ${t.border};margin:20px 0}
.scroll{overflow-x:auto}
table.md{border-collapse:collapse;font-size:13px;margin:10px 0}table.md th,table.md td{border:1px solid ${t.border};padding:5px 10px}table.md th{background:${soft}}
.cell{background:${t.card};border:1px solid ${t.border};border-radius:12px;padding:14px 16px 12px;margin:16px 0}
.cell-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px}
.cell-title{font-size:14px;font-weight:600;margin:0;line-height:1.4}
.cell-meta{color:${t.faint};font-size:12px;white-space:nowrap}
.snap{display:inline-block;margin-left:6px;font-size:11px;color:${t.accent};border:1px solid ${t.accent}55;border-radius:999px;padding:0 8px}
table.data{width:100%;border-collapse:collapse;font-size:12.5px}
table.data th{text-align:left;color:${t.faint};font-weight:600;font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;padding:6px 8px;border-bottom:1px solid ${t.border};white-space:nowrap}
table.data td{padding:5px 8px;border-top:1px solid ${t.border}80;vertical-align:top}
table.data th.num,td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
table.logs td.msg{word-break:break-word}
.mono{font-family:${MONO};font-size:12px}.nowrap{white-space:nowrap}.muted{color:${t.muted}}.faint{color:${t.faint}}.small{font-size:11.5px}
.notice{color:${t.muted};font-size:13px;padding:22px 12px;text-align:center;border:1px dashed ${t.border};border-radius:8px}
.notice.err{color:${t.colors.red};border-color:${t.colors.red}66}
.legend{display:flex;flex-wrap:wrap;gap:2px 16px;font-size:12px;color:${t.muted};margin-top:8px}
.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;vertical-align:0}
.qv{text-align:center;padding:14px 0 6px}.qv-num{font-size:46px;font-weight:650;letter-spacing:-.02em;line-height:1.1;font-variant-numeric:tabular-nums}.qv-sub{color:${t.faint};font-size:12px;margin-top:4px}
table.toplist{width:100%;border-collapse:collapse;font-size:12.5px}table.toplist td{padding:4px 6px;vertical-align:middle}
table.toplist td.rank{width:22px;color:${t.faint};text-align:right}table.toplist td.name{width:100%}
.bar-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:${email ? 420 : 720}px}
.bar{height:6px;border-radius:3px;background:${soft};overflow:hidden;margin-top:3px}.bar div{height:6px;border-radius:3px}
table.tiles{width:100%;border-collapse:separate;border-spacing:6px;margin:-6px -6px 4px;width:calc(100% + 12px)}
table.tiles td{border:1px solid ${t.border};border-radius:8px;text-align:center;padding:10px 4px;background:${soft}}
.tile-num{font-size:24px;font-weight:650;line-height:1.1}.tile-label{font-size:10.5px;color:${t.faint};text-transform:uppercase;letter-spacing:.06em;margin-top:2px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px}
.pill{display:inline-block;font-size:11px;border:1px solid;border-radius:999px;padding:0 8px;line-height:18px;white-space:nowrap}
.slo-num{font-size:40px;font-weight:650;line-height:1.15;margin-top:6px;font-variant-numeric:tabular-nums}
.entity-title{font-size:15px;font-weight:600;margin-bottom:8px}
table.facts{border-collapse:collapse;font-size:13px;margin-bottom:8px}table.facts th{text-align:left;color:${t.faint};font-weight:500;padding:3px 18px 3px 0;white-space:nowrap;vertical-align:top}table.facts td{padding:3px 0}
.label{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:${t.faint};margin:14px 0 4px}
ul.timeline{list-style:none;padding:0;margin:0;font-size:13px}ul.timeline li{padding:4px 0;border-top:1px solid ${t.border}80}
pre.details{white-space:pre-wrap;font-size:12px}
figure.image{margin:0}figure.image img{max-width:100%;border-radius:8px;display:block;margin:0 auto}figure.image figcaption{text-align:center;color:${t.faint};font-size:12px;margin-top:6px}
footer{color:${t.faint};font-size:12px;margin-top:36px;border-top:1px solid ${t.border};padding-top:14px}
@media (max-width:640px){.cell-head{display:block}.cell-meta{white-space:normal}}`;
}

function linksLine(links: NotebookLinks | null | undefined): string[] {
  if (!links) return [];
  const out: string[] = [];
  if (links.service) out.push(`Service ${esc(links.service.name)}`);
  if (links.incident) out.push(`Incident ${esc(links.incident.key)}`);
  if (links.alert) out.push(`Alert #${links.alert.id}`);
  return out;
}

function tocHtml(outline: OutlineEntry[]): string {
  if (outline.length < 3) return '';
  const min = Math.min(...outline.map((e) => e.level));
  return `<nav class="toc"><div class="toc-title">Contents</div>${outline
    .map((e) => `<div style="padding-left:${(e.level - min) * 16}px"><a href="#${esc(e.id)}">${esc(e.text)}</a></div>`)
    .join('')}</nav>`;
}

/** A whole notebook as a standalone page (shared links) or email body (reports). */
export function notebookHtml(nb: PageNotebook, results: Map<string, CellRenderResponse>, o: PageOptions): string {
  const values = pageValues(nb.variables, o.values);
  const cells = nb.cells.map((c) => (c.type === 'markdown' ? { ...c, options: { text: applyTitleVariables(c.options.text, values) } } : c));
  const outline = notebookOutline(cells);
  const anchors = new Map<string, string[]>();
  for (const e of outline) anchors.set(e.cellId, [...(anchors.get(e.cellId) ?? []), e.id]);
  const r: RenderCtx = { theme: o.theme, zone: o.zone, values, baseUrl: o.baseUrl, now: o.now, width: o.email ? 620 : 900, anchors, frozenAt: o.frozenAt };
  // Frozen pages show the window the data covered; live ones the notebook's range as set.
  const notebookWindow = resolveNotebookTime(nb.time, o.frozenAt ? Date.parse(o.frozenAt) : o.now);
  const range = 'from' in nb.time || o.frozenAt ? formatRange(notebookWindow.from, notebookWindow.to, o.zone) : `Past ${nb.time.preset}`;
  const meta = [
    ...(nb.owner ? [`By ${esc(nb.owner.name)}`] : []),
    ...(nb.updatedAt ? [`Updated ${esc(formatWhen(nb.updatedAt, o.zone))}`] : []),
    esc(range),
    ...linksLine(nb.links),
    ...nb.variables.map((v) => `$${esc(v.name)} = ${esc(values[v.name] ?? '*')}`),
  ];
  const body = cells.map((c) => cellHtml(c, cellResult(c, results), r, notebookWindow)).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="${
    o.theme.dark ? 'dark' : 'light'
  }"><title>${esc(nb.title)} · Opsvorn</title><style>${css(o.theme, Boolean(o.email))}</style></head><body><div class="wrap">
<div class="brand">Opsvorn</div>
${o.banner ? `<div class="banner">${esc(o.banner)}</div>` : ''}
<h1 class="title">${esc(nb.title)}</h1>
<div class="meta">${meta.map((m) => `<span>${m}</span>`).join('')}</div>
${nb.tags.length ? `<div class="tags">${nb.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
${o.link ? `<a class="btn" href="${esc(o.link.href)}">${esc(o.link.label)}</a>` : ''}
${tocHtml(outline)}
<main>${body || notice('This notebook is empty.')}</main>
<footer>${esc(o.footer ?? `Generated by Opsvorn on ${formatWhen(o.now, o.zone, 'LLL d, yyyy HH:mm ZZZZ')}.`)}</footer>
</div></body></html>`;
}

/** A small page for links that no longer work. */
export function messagePage(title: string, text: string, theme: HtmlTheme = DARK_THEME): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · Opsvorn</title><style>${css(
    theme,
    false,
  )}</style></head><body><div class="wrap" style="max-width:560px;padding-top:80px"><div class="brand">Opsvorn</div><h1 class="title">${esc(title)}</h1><p class="muted">${esc(text)}</p></div></body></html>`;
}

/** Cells whose data must be resolved to render the notebook (no snapshot, not static). */
export function cellsToResolve(cells: Cell[]): Cell[] {
  return cells.filter((c) => !c.snapshot && c.type !== 'markdown' && c.type !== 'image');
}

