// Charts of a query result: time series (through the shared timeseries chart), category bars and
// lines, a top list and a pie. Settings are part of the saved query's view.
import { clsx } from 'clsx';
import { AreaChart as AreaIcon, BarChart3, ChartLine, ChartPie, ListOrdered } from 'lucide-react';
import { useMemo } from 'react';
import { Area, Bar, CartesianGrid, Cell, ComposedChart, Line, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState } from '../../components/data';
import { Field, MultiSelect, Select, SegmentedControl, Toggle } from '../../components/form';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { lineColor } from '../../lib/colors';
import { formatCompact, formatNumber } from '../../lib/format';
import type { ChartKind, ViewSettings } from './api';
import type { GridColumn } from './ResultGrid';
import { displayValue, rawValue } from './shared';

const MAX_SERIES = 10;
const MAX_CATEGORIES = 500;
const TOP_N = 25;
const PIE_N = 8;

type Kind = Exclude<ChartKind, 'table'>;

const KINDS: Array<{ value: Kind; label: string; icon: React.ReactNode }> = [
  { value: 'line', label: 'Line', icon: <ChartLine /> },
  { value: 'area', label: 'Area', icon: <AreaIcon /> },
  { value: 'bar', label: 'Bars', icon: <BarChart3 /> },
  { value: 'toplist', label: 'Top list', icon: <ListOrdered /> },
  { value: 'pie', label: 'Pie', icon: <ChartPie /> },
];

export interface ResolvedChart {
  kind: Kind;
  x: string | null;
  y: string[];
  series: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/** The chart settings actually used for a result: saved choices that still fit, then sensible defaults. */
export function resolveChart(columns: GridColumn[], view: ViewSettings): ResolvedChart {
  const has = (n: string | undefined): n is string => Boolean(n) && columns.some((c) => c.name === n);
  const time = columns.find((c) => c.type === 'timestamp');
  const firstText = columns.find((c) => c.type !== 'number');
  const x = has(view.x) ? view.x : (time?.name ?? firstText?.name ?? columns[0]?.name ?? null);
  const xType = columns.find((c) => c.name === x)?.type;
  const numeric = columns.filter((c) => c.type === 'number' && c.name !== x).map((c) => c.name);
  let series: string | null = view.series === '' ? null : has(view.series) && view.series !== x ? view.series : null;
  if (view.series === undefined && xType === 'timestamp') {
    const others = columns.filter((c) => c.name !== x && c.type !== 'number' && c.type !== 'timestamp');
    if (others.length === 1) series = others[0]!.name;
  }
  let y = (view.y ?? []).filter((n) => numeric.includes(n) && n !== series);
  if (!y.length) y = numeric.slice(0, series ? 1 : 3);
  const kind: Kind = view.chart && view.chart !== 'table' ? view.chart : xType === 'timestamp' ? 'line' : 'bar';
  return { kind, x, y, series };
}

export function ResultChart({
  columns,
  rows,
  view,
  onChange,
  height = 360,
}: {
  columns: GridColumn[];
  rows: unknown[][];
  view: ViewSettings;
  onChange: (patch: Partial<ViewSettings>) => void;
  height?: number;
}) {
  const chart = resolveChart(columns, view);
  const xCol = columns.find((c) => c.name === chart.x);
  const numericCols = columns.filter((c) => c.type === 'number' && c.name !== chart.x);
  const seriesOptions = columns.filter((c) => c.name !== chart.x && !chart.y.includes(c.name));

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Chart">
          <SegmentedControl size="sm" options={KINDS} value={chart.kind} onChange={(k) => onChange({ chart: k })} />
        </Field>
        <Field label={chart.kind === 'toplist' || chart.kind === 'pie' ? 'Label' : 'X axis'} htmlFor="chart-x">
          <Select
            id="chart-x"
            inputSize="sm"
            className="w-44"
            value={chart.x ?? ''}
            onChange={(e) => onChange({ x: e.target.value })}
            options={columns.map((c) => ({ value: c.name, label: `${c.name} (${c.type})` }))}
          />
        </Field>
        <Field label={chart.kind === 'toplist' || chart.kind === 'pie' ? 'Value' : 'Y values'}>
          <MultiSelect
            className="w-60"
            options={numericCols.map((c) => ({ value: c.name, label: c.name }))}
            value={chart.y}
            single={chart.kind === 'toplist' || chart.kind === 'pie'}
            emptyText="No numeric columns"
            placeholder="Numeric columns…"
            onChange={(v) => onChange({ y: v })}
          />
        </Field>
        <Field label="Split by" htmlFor="chart-series">
          <Select
            id="chart-series"
            inputSize="sm"
            className="w-40"
            value={chart.series ?? ''}
            onChange={(e) => onChange({ series: e.target.value })}
            options={[{ value: '', label: 'None' }, ...seriesOptions.map((c) => ({ value: c.name, label: c.name }))]}
          />
        </Field>
        {(chart.kind === 'bar' || chart.kind === 'area') && (
          <div className="pb-1">
            <Toggle size="sm" checked={Boolean(view.stacked)} onChange={(v) => onChange({ stacked: v })} label="Stacked" />
          </div>
        )}
      </div>
      {!rows.length ? (
        <EmptyState compact icon={<BarChart3 />} title="Nothing to chart" description="The query returned no rows." />
      ) : !chart.x || !chart.y.length ? (
        <EmptyState compact icon={<BarChart3 />} title="Pick a numeric value" description="Charts need at least one numeric column besides the x axis, such as count(*) or avg(duration_ms)." />
      ) : chart.kind === 'toplist' ? (
        <TopList columns={columns} rows={rows} chart={chart} />
      ) : chart.kind === 'pie' ? (
        <PieView columns={columns} rows={rows} chart={chart} height={height} />
      ) : xCol?.type === 'timestamp' ? (
        <TimeChart columns={columns} rows={rows} chart={chart} stacked={Boolean(view.stacked)} height={height} />
      ) : (
        <CategoryChart columns={columns} rows={rows} chart={chart} stacked={Boolean(view.stacked)} height={height} />
      )}
    </div>
  );
}

function indexOf(columns: GridColumn[], name: string | null): number {
  return name ? columns.findIndex((c) => c.name === name) : -1;
}

/** Splits rows by the series column: the biggest series by total, the rest folded into "other". */
function splitSeries<K>(rows: unknown[][], si: number, yi: number, keyOf: (row: unknown[]) => K | null) {
  const groups = new Map<string, Map<K, number>>();
  const totals = new Map<string, number>();
  for (const r of rows) {
    const k = keyOf(r);
    const v = num(r[yi]);
    if (k === null || v === null) continue;
    const s = r[si] === null || r[si] === undefined ? '(null)' : rawValue(r[si]);
    let g = groups.get(s);
    if (!g) groups.set(s, (g = new Map()));
    g.set(k, (g.get(k) ?? 0) + v);
    totals.set(s, (totals.get(s) ?? 0) + Math.abs(v));
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);
  const keep = ranked.slice(0, MAX_SERIES);
  const out = keep.map((s) => ({ name: s, values: groups.get(s)! }));
  if (ranked.length > MAX_SERIES) {
    const other = new Map<K, number>();
    for (const s of ranked.slice(MAX_SERIES)) for (const [k, v] of groups.get(s)!) other.set(k, (other.get(k) ?? 0) + v);
    out.push({ name: `other (${ranked.length - MAX_SERIES})`, values: other });
  }
  return out;
}

function TimeChart({ columns, rows, chart, stacked, height }: { columns: GridColumn[]; rows: unknown[][]; chart: ResolvedChart; stacked: boolean; height: number }) {
  const series = useMemo<TimeseriesSeries[]>(() => {
    const xi = indexOf(columns, chart.x);
    const time = (r: unknown[]) => {
      const v = r[xi];
      const t = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN;
      return Number.isFinite(t) ? t : null;
    };
    const si = indexOf(columns, chart.series);
    if (si >= 0) {
      const yi = indexOf(columns, chart.y[0]!);
      return splitSeries(rows, si, yi, time).map((s) => ({ key: s.name, label: s.name, points: [...s.values.entries()].sort((a, b) => a[0] - b[0]) }));
    }
    return chart.y.map((name) => {
      const yi = indexOf(columns, name);
      const points: Array<[number, number | null]> = [];
      for (const r of rows) {
        const t = time(r);
        if (t !== null) points.push([t, num(r[yi])]);
      }
      points.sort((a, b) => a[0] - b[0]);
      return { key: name, label: name, points };
    });
  }, [columns, rows, chart.x, chart.y, chart.series]);
  return <TimeseriesChart series={series} type={chart.kind === 'bar' ? 'bars' : chart.kind === 'area' ? 'area' : 'line'} stacked={stacked} height={height} legend="auto" />;
}

function CategoryChart({ columns, rows, chart, stacked, height }: { columns: GridColumn[]; rows: unknown[][]; chart: ResolvedChart; stacked: boolean; height: number }) {
  const xi = indexOf(columns, chart.x);
  const xType = columns[xi]?.type;
  const numericX = xType === 'number' && chart.kind !== 'bar';
  const { data, keys } = useMemo(() => {
    const si = indexOf(columns, chart.series);
    const label = (r: unknown[]) => (numericX ? num(r[xi]) : displayValue(r[xi], xType ?? 'text'));
    if (si >= 0) {
      const yi = indexOf(columns, chart.y[0]!);
      const order: Array<string | number> = [];
      const seen = new Set<string | number>();
      for (const r of rows) {
        const k = label(r);
        if (k === null || seen.has(k)) continue;
        if (order.length >= MAX_CATEGORIES) break;
        seen.add(k);
        order.push(k);
      }
      const split = splitSeries(rows, si, yi, (r) => {
        const k = label(r);
        return k !== null && seen.has(k) ? k : null;
      });
      const data = order.map((k) => Object.fromEntries([['x', k], ...split.map((s, i) => [`s${i}`, s.values.get(k) ?? null])]) as Record<string, unknown>);
      return { data: numericX ? data.sort((a, b) => (a.x as number) - (b.x as number)) : data, keys: split.map((s, i) => ({ key: `s${i}`, name: s.name })) };
    }
    const ys = chart.y.map((n) => indexOf(columns, n));
    const data = rows
      .slice(0, MAX_CATEGORIES)
      .map((r) => Object.fromEntries([['x', label(r)], ...ys.map((yi, i) => [`s${i}`, num(r[yi])])]) as Record<string, unknown>)
      .filter((d) => d.x !== null);
    return { data: numericX ? data.sort((a, b) => (a.x as number) - (b.x as number)) : data, keys: chart.y.map((n, i) => ({ key: `s${i}`, name: n })) };
  }, [columns, rows, chart.series, chart.y, xi, xType, numericX]);

  const stackId = stacked ? 'stack' : undefined;
  return (
    <div style={{ height }} className="flex min-w-0 flex-col">
      <div className="min-h-0 flex-1">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <ComposedChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <CartesianGrid {...GRID_PROPS} />
            <XAxis dataKey="x" {...AXIS_PROPS} type={numericX ? 'number' : 'category'} domain={numericX ? ['dataMin', 'dataMax'] : undefined} tickFormatter={(v) => (typeof v === 'number' ? formatCompact(v) : String(v).slice(0, 18))} minTickGap={16} />
            <YAxis {...AXIS_PROPS} width={56} tickFormatter={(v: number) => formatCompact(v)} />
            <Tooltip
              cursor={BAR_CURSOR}
              content={(p) => <ChartTooltip props={p} title={(l) => (typeof l === 'number' ? formatNumber(l) : String(l ?? ''))} format={(v) => formatNumber(v)} />}
            />
            {keys.map((k, i) => {
              const color = CHART_COLORS[i % CHART_COLORS.length]!;
              if (chart.kind === 'bar') return <Bar key={k.key} dataKey={k.key} name={k.name} fill={color} stackId={stackId} radius={stacked ? 0 : [3, 3, 0, 0]} maxBarSize={48} isAnimationActive={false} />;
              if (chart.kind === 'area')
                return <Area key={k.key} dataKey={k.key} name={k.name} stroke={lineColor(color)} fill={color} fillOpacity={0.18} stackId={stackId} type="monotone" connectNulls isAnimationActive={false} />;
              return <Line key={k.key} dataKey={k.key} name={k.name} stroke={lineColor(color)} strokeWidth={1.75} dot={data.length < 40} type="monotone" connectNulls isAnimationActive={false} />;
            })}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      {keys.length > 1 && <Legend items={keys.map((k) => k.name)} />}
    </div>
  );
}

function Legend({ items }: { items: string[] }) {
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 px-2 text-[11px] text-zinc-400">
      {items.map((name, i) => (
        <span key={name} className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm" style={{ background: CHART_COLORS[i % CHART_COLORS.length] }} />
          {name}
        </span>
      ))}
    </div>
  );
}

/** label -> summed value of the first y column, largest first. */
function ranked(columns: GridColumn[], rows: unknown[][], chart: ResolvedChart) {
  const xi = indexOf(columns, chart.x);
  const si = indexOf(columns, chart.series);
  const yi = indexOf(columns, chart.y[0]!);
  const xType = columns[xi]?.type ?? 'text';
  const sums = new Map<string, number>();
  for (const r of rows) {
    const v = num(r[yi]);
    if (v === null) continue;
    const label = si >= 0 ? `${displayValue(r[xi], xType)} · ${displayValue(r[si], columns[si]!.type)}` : displayValue(r[xi], xType);
    sums.set(label, (sums.get(label) ?? 0) + v);
  }
  return [...sums.entries()].sort((a, b) => b[1] - a[1]);
}

function TopList({ columns, rows, chart }: { columns: GridColumn[]; rows: unknown[][]; chart: ResolvedChart }) {
  const items = useMemo(() => ranked(columns, rows, chart), [columns, rows, chart]);
  const top = items.slice(0, TOP_N);
  const max = Math.max(...top.map(([, v]) => Math.abs(v)), 0) || 1;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between px-1 text-[11px] text-zinc-500">
        <span>{chart.x}</span>
        <span>
          {chart.y[0]}
          {items.length > TOP_N && ` · top ${TOP_N} of ${formatNumber(items.length)}`}
        </span>
      </div>
      <ol className="flex flex-col gap-1">
        {top.map(([label, value], i) => (
          <li key={label} className="relative flex h-7 items-center gap-3 overflow-hidden rounded-md px-2 text-xs">
            <span
              className={clsx('absolute inset-y-0 left-0 rounded-md', value < 0 ? 'bg-rose-500/15' : 'bg-accent-500/15')}
              style={{ width: `${(Math.abs(value) / max) * 100}%` }}
              aria-hidden
            />
            <span className="tabular relative w-5 shrink-0 text-right text-[10px] text-zinc-500">{i + 1}</span>
            <span className="relative min-w-0 flex-1 truncate font-mono text-zinc-200" title={label}>
              {label}
            </span>
            <span className="tabular relative font-medium text-zinc-100">{formatNumber(value)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

const pieColor = (name: string, i: number) => (name.startsWith('other (') ? '#52525b' : CHART_COLORS[i % CHART_COLORS.length]!);

function PieView({ columns, rows, chart, height }: { columns: GridColumn[]; rows: unknown[][]; chart: ResolvedChart; height: number }) {
  const data = useMemo(() => {
    const items = ranked(columns, rows, chart).filter(([, v]) => v > 0);
    const top = items.slice(0, PIE_N).map(([name, value]) => ({ name, value }));
    const rest = items.slice(PIE_N).reduce((a, [, v]) => a + v, 0);
    if (rest > 0) top.push({ name: `other (${items.length - PIE_N})`, value: rest });
    return top;
  }, [columns, rows, chart]);
  const total = data.reduce((a, d) => a + d.value, 0);
  if (!data.length) return <EmptyState compact icon={<ChartPie />} title="Nothing to show" description="Pie charts need positive values." />;
  return (
    <div className="flex flex-col items-center gap-6 md:flex-row" style={{ minHeight: height }}>
      <div className="h-72 w-full max-w-sm min-w-0">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <PieChart>
            <Pie data={data} dataKey="value" nameKey="name" innerRadius="55%" outerRadius="90%" paddingAngle={1} stroke="var(--color-zinc-900)" isAnimationActive={false}>
              {data.map((d, i) => (
                <Cell key={d.name} fill={pieColor(d.name, i)} />
              ))}
            </Pie>
            <Tooltip content={(p) => <ChartTooltip props={p} title={() => chart.y[0]} format={(v) => `${formatNumber(v)} (${((v / total) * 100).toFixed(1)}%)`} />} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs">
        {data.map((d, i) => (
          <li key={d.name} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: pieColor(d.name, i) }} />
            <span className="min-w-0 flex-1 truncate font-mono text-zinc-300" title={d.name}>
              {d.name}
            </span>
            <span className="tabular text-zinc-100">{formatNumber(d.value)}</span>
            <span className="tabular w-12 text-right text-zinc-500">{((d.value / total) * 100).toFixed(1)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
