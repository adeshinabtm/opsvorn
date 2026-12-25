// Building blocks shared by the cloud cost pages: the section nav, date ranges, charts, filters and
// small status pieces.
import { clsx } from 'clsx';
import { Plus, X } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router';
import { Area, Bar, CartesianGrid, ComposedChart, Line, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import {
  addDays,
  addMonths,
  COST_BASE_DIMENSIONS,
  COST_OTHER_KEY,
  costDimensionLabel,
  dayOf,
  formatBucket,
  formatCost,
  isDay,
  monthEnd,
  monthStart,
  providerLabel,
  type CostAnomalyStatus,
  type CostBudgetStatus,
  type CostDimensionValue,
  type CostFilter,
  type CostGranularity,
  type CostImportStatus,
  type CostSource,
} from '@shared/cost';
import { MEASURE_AGGS, QUERY_SOURCES, type MeasureAgg, type QuerySource, type TelemetryQuery } from '@shared/query';
import { AXIS_PROPS, BAR_CURSOR, GRID_PROPS } from '../../components/charts';
import { EmptyState, SectionNav } from '../../components/data';
import { Field, Input, MultiSelect, SegmentedControl, Select, type MultiOption } from '../../components/form';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { useAction, useChannels, useServices } from '../../lib/hooks';
import { costApi, useCostBounds, useCostTagKeys, useCostValues, type CostRange } from './api';

// ---------------------------------------------------------------- navigation

const NAV = [
  { to: '/cost', label: 'Overview', end: true },
  { to: '/cost/explorer', label: 'Explorer' },
  { to: '/cost/allocation', label: 'Allocation' },
  { to: '/cost/budgets', label: 'Budgets' },
  { to: '/cost/anomalies', label: 'Anomalies' },
  { to: '/cost/unit', label: 'Unit economics' },
  { to: '/cost/recommendations', label: 'Savings' },
  { to: '/cost/observability', label: 'Observability cost' },
  { to: '/cost/imports', label: 'Billing data' },
  { to: '/cost/settings', label: 'Settings' },
];

export function CostNav() {
  return (
    <SectionNav label="Cloud cost">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
    </SectionNav>
  );
}

// ---------------------------------------------------------------- formatting

export const money = (v: number | null | undefined, currency = 'USD') => formatCost(v, currency);

/** Chart axis money: whole amounts drop the cents ("$700", not "$700.00"). */
export const axisMoney = (v: number, currency = 'USD') => {
  const text = formatCost(v, currency);
  return Number.isInteger(v) ? text.replace(/\.00$/, '') : text;
};

/** A round axis maximum and evenly spaced ticks that cover `peak` (1, 2, 2.5 or 5 times a power of ten). */
export function niceTicks(peak: number, intervals = 4): number[] {
  if (!(peak > 0) || !Number.isFinite(peak)) return [0, 1];
  const raw = peak / intervals;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * power >= raw) ?? 10) * power;
  const count = Math.ceil(peak / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

/** Y axis domain and nice ticks from 0 past the peak; recharts' own when values go negative. */
function yAxisTicks(values: Iterable<number>): { domain?: [number, number]; ticks?: number[] } {
  let peak = 0;
  for (const v of values) {
    if (v < 0) return {};
    if (v > peak) peak = v;
  }
  if (!(peak > 0)) return {};
  const ticks = niceTicks(peak * 1.02);
  return { domain: [0, ticks[ticks.length - 1]!], ticks };
}

/** A 0–1 fraction as a percentage; a partial share never rounds to 0% or 100%. */
export function formatShare(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const p = v * 100;
  const step = 10 ** -digits;
  if (p > 0 && p < step) return `<${step.toFixed(digits)}%`;
  if (p < 100 && p > 100 - step) return `>${(100 - step).toFixed(digits)}%`;
  return `${p.toFixed(digits)}%`;
}

const SERIES_COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c', '#2dd4bf', '#e879f9', '#a3e635', '#f87171', '#94a3b8'];
export const OTHER_COLOR = '#52525b';
export const seriesColor = (i: number, key?: string) => (key === COST_OTHER_KEY ? OTHER_COLOR : SERIES_COLORS[i % SERIES_COLORS.length]!);

/** Relative change against a previous value; cost going up is shown as bad. */
export function Delta({ value, previous, invert, className }: { value: number | null | undefined; previous: number | null | undefined; invert?: boolean; className?: string }) {
  if (value === null || value === undefined || previous === null || previous === undefined) return null;
  if (!previous) return value ? <span className={clsx('text-zinc-500', className)}>new</span> : null;
  const pct = ((value - previous) / Math.abs(previous)) * 100;
  if (!Number.isFinite(pct)) return null;
  const flat = Math.abs(pct) < 0.5;
  const up = pct > 0;
  const bad = invert ? !up : up;
  return (
    <span className={clsx('tabular', flat ? 'text-zinc-500' : bad ? 'text-rose-300' : 'text-emerald-300', className)} title="Change against the previous period">
      {flat ? '±0%' : `${up ? '▲' : '▼'} ${Math.abs(pct) >= 100 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}%`}
    </span>
  );
}

export const shortDay = (day: string | null | undefined) => (day ? formatBucket(day, 'day') : '—');
export const dayWithYear = (day: string | null | undefined) => (day ? `${formatBucket(day, 'day')}, ${day.slice(0, 4)}` : '—');

// ---------------------------------------------------------------- date ranges

export const COST_RANGE_PRESETS = [
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'mtd', label: 'Month to date' },
  { value: 'lm', label: 'Last month' },
  { value: '90d', label: 'Last 90 days' },
  { value: '6m', label: 'Last 6 months' },
  { value: '12m', label: 'Last 12 months' },
  { value: 'ytd', label: 'Year to date' },
] as const;

export function presetRange(preset: string, anchor: string): CostRange {
  switch (preset) {
    case '7d':
      return { from: addDays(anchor, -6), to: anchor };
    case 'mtd':
      return { from: monthStart(anchor), to: anchor };
    case 'lm': {
      const start = addMonths(anchor, -1);
      return { from: start, to: monthEnd(start) };
    }
    case '90d':
      return { from: addDays(anchor, -89), to: anchor };
    case '6m':
      return { from: addMonths(anchor, -5), to: anchor };
    case '12m':
      return { from: addMonths(anchor, -11), to: anchor };
    case 'ytd':
      return { from: `${anchor.slice(0, 4)}-01-01`, to: anchor };
    default:
      return { from: addDays(anchor, -29), to: anchor };
  }
}

export interface CostRangeState extends CostRange {
  preset: string;
  /** Last day with data (or today without data): presets end here. */
  anchor: string;
  /** False until the data bounds are known. */
  ready: boolean;
  setPreset: (preset: string) => void;
  setCustom: (range: CostRange) => void;
}

/** A day range kept in the URL (?range=30d or ?from=…&to=…), anchored on the last day with data. */
export function useCostRange(defaultPreset = '30d'): CostRangeState {
  const [params, setParams] = useSearchParams();
  const bounds = useCostBounds();
  const today = dayOf(Date.now());
  const last = bounds.data?.last;
  const anchor = last && last < today ? last : today;
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const hasCustom = isDay(from) && isDay(to);
  const preset = params.get('range') ?? (hasCustom ? 'custom' : defaultPreset);
  const range = preset === 'custom' && hasCustom ? (from <= to ? { from, to } : { from: to, to: from }) : presetRange(preset, anchor);
  return {
    ...range,
    preset: preset === 'custom' && !hasCustom ? defaultPreset : preset,
    anchor,
    ready: !bounds.isLoading,
    setPreset: (next) =>
      setParams(
        (p) => {
          const n = new URLSearchParams(p);
          if (next === 'custom') {
            n.set('range', 'custom');
            n.set('from', range.from);
            n.set('to', range.to);
          } else {
            n.delete('from');
            n.delete('to');
            if (next === defaultPreset) n.delete('range');
            else n.set('range', next);
          }
          return n;
        },
        { replace: true },
      ),
    setCustom: (r) =>
      setParams(
        (p) => {
          const n = new URLSearchParams(p);
          n.set('range', 'custom');
          n.set('from', r.from);
          n.set('to', r.to);
          return n;
        },
        { replace: true },
      ),
  };
}

/** The last `days` days ending on the latest day with data: the window for value suggestions. */
export function useRecentRange(days = 90): CostRange {
  const bounds = useCostBounds();
  const today = dayOf(Date.now());
  const last = bounds.data?.last;
  const to = last && last < today ? last : today;
  return useMemo(() => ({ from: addDays(to, -(days - 1)), to }), [to, days]);
}

export function RangePicker({ range, className }: { range: CostRangeState; className?: string }) {
  return (
    <div className={clsx('flex flex-wrap items-center gap-2', className)}>
      <Select
        aria-label="Date range"
        value={range.preset}
        onChange={(e) => range.setPreset(e.target.value)}
        options={[...COST_RANGE_PRESETS.map((p) => ({ value: p.value, label: p.label })), { value: 'custom', label: 'Custom range' }]}
        className="w-40"
      />
      {range.preset === 'custom' && (
        <div className="flex items-center gap-1.5">
          <Input type="date" aria-label="From" value={range.from} max={range.to} onChange={(e) => isDay(e.target.value) && range.setCustom({ from: e.target.value, to: range.to })} className="w-36" />
          <span className="text-xs text-zinc-500">to</span>
          <Input type="date" aria-label="To" value={range.to} min={range.from} onChange={(e) => isDay(e.target.value) && range.setCustom({ from: range.from, to: e.target.value })} className="w-36" />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- charts

export interface CostChartSeries {
  key: string;
  label: string;
  values: (number | null)[];
  color?: string;
}

export type CostChartType = 'bars' | 'area' | 'line';

type TooltipRow = { key: string; label: string; value: number; color: string; dashed?: boolean };

function TooltipBox({ title, rows, currency, total, max = 12 }: { title: ReactNode; rows: TooltipRow[]; currency: string; total?: number; max?: number }) {
  const shown = rows.slice(0, max);
  return (
    <div className="min-w-48 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur">
      <div className="mb-1.5 font-medium text-zinc-300">{title}</div>
      <div className="flex flex-col gap-1">
        {shown.map((r) => (
          <div key={r.key} className="flex items-center gap-2">
            <span className={clsx('size-2 shrink-0 rounded-sm', r.dashed && 'border border-dashed bg-transparent')} style={r.dashed ? { borderColor: r.color } : { background: r.color }} />
            <span className="max-w-56 flex-1 truncate text-zinc-400">{r.label}</span>
            <span className="tabular font-medium text-zinc-100">{formatCost(r.value, currency)}</span>
          </div>
        ))}
        {rows.length > shown.length && <div className="text-zinc-500">{rows.length - shown.length} more</div>}
        {total !== undefined && rows.length > 1 && (
          <div className="mt-0.5 flex items-center gap-2 border-t border-zinc-800 pt-1">
            <span className="flex-1 text-zinc-400">Total</span>
            <span className="tabular font-semibold text-zinc-50">{formatCost(total, currency)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** Daily or monthly cost by group: stacked bars, stacked areas or lines. */
export function CostChart({
  buckets,
  series,
  type = 'bars',
  granularity = 'day',
  currency = 'USD',
  height = 260,
  hidden,
  reference,
  average,
  highlight,
  showTotal = true,
}: {
  buckets: string[];
  series: CostChartSeries[];
  type?: CostChartType;
  granularity?: CostGranularity;
  currency?: string;
  height?: number;
  hidden?: Set<string>;
  reference?: { value: number; label: string };
  /** Adds a trailing average line over the stacked total (days). */
  average?: number;
  /** Bucket to mark (e.g. an anomaly day). */
  highlight?: string;
  /** Sum the series in the tooltip; off when they are alternatives rather than parts. */
  showTotal?: boolean;
}) {
  const visible = series.filter((s) => !hidden?.has(s.key));
  const keys = visible.map((_, i) => `s${i}`);
  const data = useMemo(() => {
    const rows = buckets.map((bucket, b) => {
      const row: Record<string, string | number | null> = { bucket };
      let total = 0;
      visible.forEach((s, i) => {
        const v = s.values[b] ?? null;
        row[keys[i]!] = v;
        total += v ?? 0;
      });
      row.__total = total;
      return row;
    });
    if (average && rows.length) {
      rows.forEach((row, i) => {
        const window = rows.slice(Math.max(0, i - average + 1), i + 1);
        row.__avg = window.length >= Math.min(average, 3) ? window.reduce((a, r) => a + Number(r.__total), 0) / window.length : null;
      });
    }
    return rows;
  }, [buckets, visible, keys, average]);
  const labelOf = new Map(keys.map((k, i) => [k, visible[i]!]));
  const colorOf = (i: number) => visible[i]!.color ?? seriesColor(series.indexOf(visible[i]!), visible[i]!.key);
  const stack = type !== 'line' ? 'cost' : undefined;
  const yAxis = yAxisTicks(
    data.flatMap((row) => {
      const values = keys.map((k) => Number(row[k] ?? 0));
      const peak = values.some((v) => v < 0) ? -1 : stack ? values.reduce((a, v) => a + v, 0) : Math.max(0, ...values);
      return [peak, Number(row.__avg ?? 0), reference?.value ?? 0];
    }),
  );

  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap={buckets.length > 45 ? 1 : '18%'}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="bucket" {...AXIS_PROPS} tickFormatter={(b: string) => formatBucket(b, granularity)} minTickGap={28} interval="equidistantPreserveStart" />
          <YAxis {...AXIS_PROPS} width={60} {...yAxis} tickFormatter={(v: number) => axisMoney(v, currency)} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p: TooltipContentProps) => {
              if (!p.active || !p.payload?.length) return null;
              const row = p.payload[0]?.payload as Record<string, number | string | null>;
              const rows: TooltipRow[] = keys
                .map((k, i) => ({ key: k, label: labelOf.get(k)!.label, value: Number(row[k] ?? 0), color: colorOf(i) }))
                .filter((r) => r.value !== 0)
                .sort((a, b) => b.value - a.value);
              if (average && row.__avg !== null && row.__avg !== undefined) rows.push({ key: '__avg', label: `${average}-day average`, value: Number(row.__avg), color: 'var(--color-zinc-200)', dashed: true });
              return <TooltipBox title={formatBucket(String(row.bucket), granularity)} rows={rows} currency={currency} total={showTotal ? Number(row.__total) : undefined} />;
            }}
          />
          {visible.map((s, i) =>
            type === 'bars' ? (
              <Bar key={s.key} dataKey={keys[i]!} name={s.label} stackId={stack} fill={colorOf(i)} isAnimationActive={false} />
            ) : type === 'area' ? (
              <Area key={s.key} dataKey={keys[i]!} name={s.label} stackId={stack} type="monotone" stroke={lineColor(colorOf(i))} fill={colorOf(i)} fillOpacity={0.22} strokeWidth={1.5} isAnimationActive={false} />
            ) : (
              <Line key={s.key} dataKey={keys[i]!} name={s.label} type="monotone" stroke={lineColor(colorOf(i))} strokeWidth={1.75} dot={false} isAnimationActive={false} connectNulls />
            ),
          )}
          {average && <Line dataKey="__avg" name="Average" type="monotone" stroke="var(--color-zinc-200)" strokeDasharray="4 3" strokeWidth={1.25} dot={false} isAnimationActive={false} />}
          {reference && (
            <ReferenceLine
              y={reference.value}
              stroke="#fb7185"
              strokeDasharray="5 4"
              ifOverflow="extendDomain"
              label={{ value: reference.label, position: 'insideTopRight', fill: 'var(--color-rose-300)', fontSize: 11 }}
            />
          )}
          {highlight && <ReferenceLine x={highlight} stroke="#fb7185" strokeOpacity={0.5} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Clickable legend that hides and shows chart series. */
export function ChartLegend({ series, hidden, onToggle, currency, totals }: { series: CostChartSeries[]; hidden: Set<string>; onToggle: (key: string) => void; currency?: string; totals?: Map<string, number> }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1.5">
      {series.map((s, i) => {
        const off = hidden.has(s.key);
        return (
          <button
            key={s.key}
            type="button"
            onClick={() => onToggle(s.key)}
            className={clsx('flex max-w-64 cursor-pointer items-center gap-1.5 text-xs transition-opacity', off ? 'opacity-40' : 'hover:opacity-80')}
            title={off ? 'Show' : 'Hide'}
          >
            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color ?? seriesColor(i, s.key) }} />
            <span className={clsx('truncate', off ? 'text-zinc-500 line-through' : 'text-zinc-300')}>{s.label}</span>
            {totals?.has(s.key) && <span className="tabular text-zinc-500">{formatCost(totals.get(s.key)!, currency)}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Cumulative spend of a budget period against the budget, with the forecast and its range. */
export function BudgetChart({ status, amount, currency = 'USD', height = 240 }: { status: CostBudgetStatus; amount: number; currency?: string; height?: number }) {
  const data = useMemo(
    () =>
      status.daily.map((d) => ({
        day: d.day,
        actual: d.cumulative,
        forecast: d.cumulativeForecast,
        band: d.cumulativeLow !== null && d.cumulativeHigh !== null ? [d.cumulativeLow, d.cumulativeHigh] : null,
        spend: d.actual,
      })),
    [status],
  );
  const ticks = niceTicks(Math.max(amount, status.forecastHigh, status.actual) * 1.04);
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => formatBucket(d, 'day')} minTickGap={28} interval="equidistantPreserveStart" />
          <YAxis {...AXIS_PROPS} width={60} domain={[0, ticks[ticks.length - 1]!]} ticks={ticks} tickFormatter={(v: number) => axisMoney(v, currency)} />
          <Tooltip
            cursor={{ stroke: 'var(--color-zinc-600)' }}
            content={(p: TooltipContentProps) => {
              if (!p.active || !p.payload?.length) return null;
              const row = p.payload[0]?.payload as (typeof data)[number];
              const rows: TooltipRow[] = [];
              if (row.spend !== null) rows.push({ key: 'spend', label: 'Spend that day', value: row.spend, color: '#52525b' });
              if (row.actual !== null) rows.push({ key: 'actual', label: 'Spent so far', value: row.actual, color: '#818cf8' });
              if (row.forecast !== null && row.actual === null) rows.push({ key: 'forecast', label: 'Forecast', value: row.forecast, color: '#fbbf24', dashed: true });
              if (row.band && row.actual === null) {
                rows.push({ key: 'low', label: 'Forecast low', value: row.band[0]!, color: '#78716c', dashed: true });
                rows.push({ key: 'high', label: 'Forecast high', value: row.band[1]!, color: '#78716c', dashed: true });
              }
              rows.push({ key: 'budget', label: 'Budget', value: amount, color: '#fb7185', dashed: true });
              return <TooltipBox title={dayWithYear(row.day)} rows={rows} currency={currency} />;
            }}
          />
          <Area dataKey="band" stroke="none" fill="#fbbf24" fillOpacity={0.1} isAnimationActive={false} connectNulls={false} />
          <Area dataKey="actual" type="monotone" stroke="#818cf8" strokeWidth={2} fill="#818cf8" fillOpacity={0.16} isAnimationActive={false} connectNulls={false} />
          <Line dataKey="forecast" type="monotone" stroke={lineColor('#fbbf24')} strokeWidth={1.75} strokeDasharray="5 4" dot={false} isAnimationActive={false} connectNulls={false} />
          <ReferenceLine y={amount} stroke="#fb7185" strokeDasharray="5 4" label={{ value: `Budget ${formatCost(amount, currency)}`, position: 'insideTopLeft', fill: 'var(--color-rose-300)', fontSize: 11 }} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** A scope's daily cost around an anomaly, with the expected value and the upper end of normal. */
export function AnomalyChart({
  series,
  day,
  currency = 'USD',
  height = 240,
}: {
  series: { day: string; cost: number; expected: number | null; upper: number | null }[];
  day: string;
  currency?: string;
  height?: number;
}) {
  const data = useMemo(() => series.map((s) => ({ ...s, band: s.expected !== null && s.upper !== null ? [Math.max(0, s.expected - (s.upper - s.expected)), s.upper] : null })), [series]);
  const point = data.find((d) => d.day === day);
  const yAxis = yAxisTicks(series.flatMap((s) => [s.cost, s.expected ?? 0, s.upper ?? 0]));
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => formatBucket(d, 'day')} minTickGap={28} interval="equidistantPreserveStart" />
          <YAxis {...AXIS_PROPS} width={60} {...yAxis} tickFormatter={(v: number) => axisMoney(v, currency)} />
          <Tooltip
            cursor={{ stroke: 'var(--color-zinc-600)' }}
            content={(p: TooltipContentProps) => {
              if (!p.active || !p.payload?.length) return null;
              const row = p.payload[0]?.payload as (typeof data)[number];
              const rows: TooltipRow[] = [{ key: 'cost', label: 'Cost', value: row.cost, color: row.day === day ? '#fb7185' : '#818cf8' }];
              if (row.expected !== null) rows.push({ key: 'expected', label: 'Expected', value: row.expected, color: 'var(--color-zinc-500)', dashed: true });
              if (row.upper !== null) rows.push({ key: 'upper', label: 'Upper end of normal', value: row.upper, color: '#71717a', dashed: true });
              return <TooltipBox title={dayWithYear(row.day)} rows={rows} currency={currency} />;
            }}
          />
          <Area dataKey="band" stroke="none" fill="#a1a1aa" fillOpacity={0.1} isAnimationActive={false} />
          <Line dataKey="expected" type="monotone" stroke="var(--color-zinc-500)" strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
          <Line dataKey="cost" type="monotone" stroke="#818cf8" strokeWidth={2} dot={false} isAnimationActive={false} />
          <ReferenceLine x={day} stroke="#fb7185" strokeOpacity={0.4} />
          {point && <ReferenceDot x={day} y={point.cost} r={4.5} fill="#fb7185" stroke="var(--color-zinc-900)" strokeWidth={2} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** A tiny inline trend line. */
export function Sparkline({ values, color = '#818cf8', width = 96, height = 24, className }: { values: (number | null)[]; color?: string; width?: number; height?: number; className?: string }) {
  const nums = values.map((v) => v ?? 0);
  if (nums.length < 2) return <span className={clsx('inline-block', className)} style={{ width, height }} />;
  const max = Math.max(...nums);
  const min = Math.min(0, ...nums);
  const span = max - min || 1;
  const step = width / (nums.length - 1);
  const pts = nums.map((v, i) => `${(i * step).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`);
  return (
    <svg width={width} height={height} className={clsx('overflow-visible', className)} aria-hidden>
      <polyline points={`0,${height} ${pts.join(' ')} ${width},${height}`} fill={color} fillOpacity={0.12} stroke="none" />
      <polyline points={pts.join(' ')} fill="none" stroke={lineColor(color)} strokeWidth={1.4} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Ranked values with a share bar each (top services, teams, accounts). */
export function ShareList({
  items,
  currency = 'USD',
  href,
  empty = 'Nothing yet',
  colorful,
  total,
}: {
  items: CostDimensionValue[];
  currency?: string;
  href?: (item: CostDimensionValue) => string;
  empty?: ReactNode;
  colorful?: boolean;
  /** What the shares are of; defaults to the sum of the items. */
  total?: number;
}) {
  if (!items.length) return <div className="py-6 text-center text-xs text-zinc-500">{empty}</div>;
  const max = Math.max(...items.map((i) => i.cost), 0) || 1;
  const whole = total && total > 0 ? total : items.reduce((a, i) => a + i.cost, 0);
  return (
    <ul className="space-y-3">
      {items.map((item, i) => {
        const body = (
          <>
            <div className="flex items-baseline justify-between gap-3 text-[13px]">
              <span className={clsx('min-w-0 truncate', item.value ? 'text-zinc-200' : 'text-zinc-500 italic')}>{item.label || item.value || 'Unallocated'}</span>
              <span className="flex shrink-0 items-baseline gap-2">
                <span className="tabular text-[11px] text-zinc-500">{whole > 0 ? formatShare(item.cost / whole) : '—'}</span>
                <span className="tabular font-medium text-zinc-100">{formatCost(item.cost, currency)}</span>
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800/80">
              <div className="h-full rounded-full" style={{ width: `${Math.max(1.5, (item.cost / max) * 100)}%`, background: colorful ? seriesColor(i) : item.value ? '#818cf8' : '#52525b' }} />
            </div>
          </>
        );
        return (
          <li key={item.value || `none-${i}`}>
            {href ? (
              <Link to={href(item)} className="-mx-1.5 block rounded-md px-1.5 py-0.5 transition-colors hover:bg-zinc-800/40">
                {body}
              </Link>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Actual (solid) and forecast (light) spend against the budget, scaled so 100% is a visible mark. */
export function BudgetBar({ pctActual, pctForecast, state, className }: { pctActual: number; pctForecast: number; state: CostBudgetStatus['state']; className?: string }) {
  const scale = Math.max(100, Math.min(200, Math.max(pctActual, pctForecast)));
  const w = (pct: number) => `${Math.min(100, (Math.max(0, pct) / scale) * 100)}%`;
  const fill = state === 'over' ? 'bg-rose-400' : state === 'at_risk' ? 'bg-amber-400' : 'bg-emerald-400';
  return (
    <div className={clsx('relative h-2 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className={clsx('absolute inset-y-0 left-0 rounded-full opacity-30', fill)} style={{ width: w(pctForecast) }} />
      <div className={clsx('absolute inset-y-0 left-0 rounded-full', fill)} style={{ width: w(pctActual) }} />
      <div className="absolute inset-y-0 w-px bg-zinc-300/70" style={{ left: w(100) }} title="Budget" />
    </div>
  );
}

// ---------------------------------------------------------------- badges

export function BudgetStateBadge({ state }: { state: CostBudgetStatus['state'] }) {
  if (state === 'over') return <Badge tone="rose">Over budget</Badge>;
  if (state === 'at_risk') return <Badge tone="amber">At risk</Badge>;
  return <Badge tone="emerald">On track</Badge>;
}

const ANOMALY_STATUS: Record<CostAnomalyStatus, { label: string; tone: 'rose' | 'amber' | 'emerald' | 'slate' }> = {
  open: { label: 'Open', tone: 'rose' },
  acknowledged: { label: 'Acknowledged', tone: 'amber' },
  resolved: { label: 'Resolved', tone: 'emerald' },
  dismissed: { label: 'Dismissed', tone: 'slate' },
};
export const AnomalyStatusBadge = ({ status }: { status: CostAnomalyStatus }) => <Badge tone={ANOMALY_STATUS[status].tone}>{ANOMALY_STATUS[status].label}</Badge>;

const IMPORT_STATUS: Record<CostImportStatus, { label: string; tone: 'emerald' | 'rose' | 'sky' | 'slate' }> = {
  ok: { label: 'Imported', tone: 'emerald' },
  staged: { label: 'Staged', tone: 'sky' },
  error: { label: 'Failed', tone: 'rose' },
  superseded: { label: 'Superseded', tone: 'slate' },
};
export const ImportStatusBadge = ({ status }: { status: CostImportStatus }) => <Badge tone={IMPORT_STATUS[status].tone}>{IMPORT_STATUS[status].label}</Badge>;

const SOURCE_STATUS: Record<CostSource['lastStatus'], { label: string; tone: 'emerald' | 'rose' | 'sky' | 'slate' }> = {
  ok: { label: 'Healthy', tone: 'emerald' },
  error: { label: 'Failing', tone: 'rose' },
  running: { label: 'Running', tone: 'sky' },
  pending: { label: 'Not run yet', tone: 'slate' },
};
export const SourceStatusBadge = ({ status }: { status: CostSource['lastStatus'] }) => <Badge tone={SOURCE_STATUS[status].tone}>{SOURCE_STATUS[status].label}</Badge>;

// ---------------------------------------------------------------- dimensions and filters

/** Group-by and filter dimensions: the base ones plus every tag key seen in the bills. */
export function useDimensionOptions(): MultiOption[] {
  const tags = useCostTagKeys();
  return useMemo(
    () => [
      ...COST_BASE_DIMENSIONS.map((d) => ({ value: d, label: costDimensionLabel(d), group: 'Dimensions' })),
      ...(tags.data?.keys ?? []).map((k) => ({ value: `tag:${k.key}`, label: k.key, hint: `${k.rows.toLocaleString()} rows`, group: 'Tags' })),
    ],
    [tags.data],
  );
}

export function DimensionSelect({ value, onChange, placeholder = 'Choose…', className }: { value: string; onChange: (v: string) => void; placeholder?: string; className?: string }) {
  const options = useDimensionOptions();
  const all = value && !options.some((o) => o.value === value) ? [...options, { value, label: costDimensionLabel(value) }] : options;
  return <MultiSelect single options={all} value={value ? [value] : []} onChange={(v) => onChange(v[0] ?? '')} placeholder={placeholder} className={className} />;
}

const NONE_LABEL = '(none)';

/** Picks values of one dimension, suggesting those seen in recent bills. */
export function DimensionValuesSelect({
  dimension,
  value,
  onChange,
  placeholder = 'Any',
  className,
}: {
  dimension: string;
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  className?: string;
}) {
  const range = useRecentRange();
  const found = useCostValues({ ...range, dimension });
  const options = useMemo(() => {
    const list: MultiOption[] = (found.data?.values ?? [])
      .filter((v) => v.value)
      .map((v) => ({ value: v.value, label: dimension === 'provider' ? providerLabel(v.value) : v.label || v.value, hint: formatCost(v.cost) }));
    for (const v of value) if (!list.some((o) => o.value === v)) list.push({ value: v, label: v });
    return list;
  }, [found.data, value, dimension]);
  return <MultiSelect options={options} value={value} onChange={onChange} placeholder={found.isLoading ? 'Loading…' : placeholder} emptyText="No values in recent bills" className={className} />;
}

/** Read-only filter summary: "Team: payments, web · Tag env: prod". */
export function FilterChips({ filter, onRemove, labels, empty }: { filter: CostFilter; onRemove?: (dimension: string) => void; labels?: Record<string, string>; empty?: ReactNode }) {
  const entries = Object.entries(filter).filter(([, v]) => v.length);
  if (!entries.length) return <>{empty ?? <span className="text-xs text-zinc-500">All costs</span>}</>;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {entries.map(([dim, values]) => (
        <span key={dim} className="inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-700/70 bg-zinc-800/60 py-0.5 pr-1 pl-2 text-xs">
          <span className="text-zinc-500">{costDimensionLabel(dim)}:</span>
          <span className="truncate text-zinc-200">{values.map((v) => (v ? (labels?.[v] ?? v) : NONE_LABEL)).join(', ')}</span>
          {onRemove && (
            <button type="button" aria-label={`Remove ${costDimensionLabel(dim)} filter`} onClick={() => onRemove(dim)} className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200">
              <X className="size-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

function FilterRow({ dimension, values, range, onChange, onRemove }: { dimension: string; values: string[]; range: CostRange; onChange: (dimension: string, values: string[]) => void; onRemove: () => void }) {
  const found = useCostValues({ ...range, dimension }, Boolean(dimension));
  const options = useMemo(() => {
    const list: MultiOption[] = (found.data?.values ?? []).map((v) => ({ value: v.value, label: v.value ? v.label || v.value : NONE_LABEL, hint: formatCost(v.cost) }));
    if (!list.some((o) => o.value === '')) list.push({ value: '', label: NONE_LABEL, hint: 'No value' });
    for (const v of values) if (!list.some((o) => o.value === v)) list.push({ value: v, label: v || NONE_LABEL });
    return list;
  }, [found.data, values]);
  return (
    <div className="flex items-start gap-2">
      <DimensionSelect value={dimension} onChange={(d) => onChange(d, [])} className="w-48 shrink-0" />
      <MultiSelect options={options} value={values} onChange={(v) => onChange(dimension, v)} placeholder={found.isLoading ? 'Loading values…' : 'Any value'} className="min-w-0 flex-1" />
      <IconButton label="Remove filter" onClick={onRemove}>
        <X />
      </IconButton>
    </div>
  );
}

/** Edits a cost filter: one row per dimension with the accepted values. */
export function FilterEditor({ value, onChange, range, addLabel = 'Add filter' }: { value: CostFilter; onChange: (f: CostFilter) => void; range: CostRange; addLabel?: string }) {
  const [draft, setDraft] = useState<string[]>([]);
  const dims = [...Object.keys(value), ...draft.filter((d) => !(d in value))];
  const set = (old: string, dim: string, values: string[]) => {
    const next: CostFilter = {};
    for (const [k, v] of Object.entries(value)) if (k !== old) next[k] = v;
    setDraft((d) => d.filter((x) => x !== old && x !== dim));
    if (dim && values.length) next[dim] = values;
    else if (dim) setDraft((d) => [...d.filter((x) => x !== old), dim]);
    onChange(next);
  };
  return (
    <div className="flex flex-col gap-2">
      {dims.map((dim, i) => (
        <FilterRow
          key={`${dim}-${i}`}
          dimension={dim}
          values={value[dim] ?? []}
          range={range}
          onChange={(d, v) => set(dim, d, v)}
          onRemove={() => {
            setDraft((d) => d.filter((x) => x !== dim));
            const next = { ...value };
            delete next[dim];
            onChange(next);
          }}
        />
      ))}
      <div>
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setDraft((d) => [...d, ''])} disabled={dims.includes('')}>
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

/** Explorer filters in the URL: one `f.<dimension>` parameter per accepted value. */
export function readFilter(params: URLSearchParams): CostFilter {
  const out: CostFilter = {};
  for (const key of new Set(params.keys())) if (key.startsWith('f.') && key.length > 2) out[key.slice(2)] = params.getAll(key);
  return out;
}

export function explorerHref(opts: { group?: string; filter?: CostFilter; range?: CostRange; preset?: string; metric?: string }): string {
  const p = new URLSearchParams();
  if (opts.group) p.set('group', opts.group);
  if (opts.range) {
    p.set('range', 'custom');
    p.set('from', opts.range.from);
    p.set('to', opts.range.to);
  } else if (opts.preset) p.set('range', opts.preset);
  if (opts.metric) p.set('metric', opts.metric);
  for (const [dim, values] of Object.entries(opts.filter ?? {})) for (const v of values) p.append(`f.${dim}`, v);
  const qs = p.toString();
  return `/cost/explorer${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------- telemetry queries

const SOURCE_LABELS: Record<QuerySource, string> = { metrics: 'Metrics', logs: 'Logs', spans: 'Spans', events: 'Events' };
const QUERY_PLACEHOLDERS: Record<QuerySource, string> = {
  metrics: 'sum:acme.finance.orders{env:prod}',
  logs: 'service:checkout "order placed"',
  spans: 'service:checkout resource_name:"POST /orders"',
  events: 'kind:deployment service:checkout',
};
const FIELD_AGGS = new Set<MeasureAgg>(['cardinality', 'sum', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99']);

/** Edits a telemetry query (metrics expression, or a logs / spans search with a measure). */
export function TelemetryQueryEditor({ value, onChange, groupTag, onGroupTag }: { value: TelemetryQuery; onChange: (q: TelemetryQuery) => void; groupTag?: string; onGroupTag?: (tag: string) => void }) {
  const measure = value.measure ?? { agg: 'count' as MeasureAgg };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          size="sm"
          value={value.source}
          onChange={(source) => onChange({ ...value, source, measure: source === 'metrics' || source === 'events' ? undefined : value.measure })}
          options={QUERY_SOURCES.map((s) => ({ value: s, label: SOURCE_LABELS[s] }))}
        />
        {value.source !== 'metrics' && value.source !== 'events' && (
          <>
            <Select
              inputSize="sm"
              aria-label="Measure"
              className="w-36"
              value={measure.agg}
              onChange={(e) => {
                const agg = e.target.value as MeasureAgg;
                onChange({ ...value, measure: FIELD_AGGS.has(agg) ? { agg, field: measure.field ?? '' } : { agg } });
              }}
              options={MEASURE_AGGS.filter((a) => a !== 'error_rate').map((a) => ({ value: a, label: a === 'count' ? 'Count' : a }))}
            />
            {FIELD_AGGS.has(measure.agg) && (
              <Input inputSize="sm" mono className="w-44" placeholder="@order.total" value={measure.field ?? ''} onChange={(e) => onChange({ ...value, measure: { agg: measure.agg, field: e.target.value } })} aria-label="Field" />
            )}
          </>
        )}
      </div>
      <Input mono value={value.query} placeholder={QUERY_PLACEHOLDERS[value.source]} onChange={(e) => onChange({ ...value, query: e.target.value })} aria-label="Query" />
      {onGroupTag && (
        <Field label="Group by tag" hint="Its values must name the split targets (team names, or Opsvorn service names).">
          <Input mono value={groupTag ?? ''} placeholder={value.source === 'metrics' ? 'team' : '@team'} onChange={(e) => onGroupTag(e.target.value)} />
        </Field>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- notification targets

export function ChannelPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const channels = useChannels();
  const options = (channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }));
  return <MultiSelect options={options} value={value} onChange={onChange} placeholder={channels.isLoading ? 'Loading channels…' : 'No channels'} emptyText="No channels yet" />;
}

/** Goes beside a channel field's label (`Field aside`). */
export function ManageChannelsLink() {
  return (
    <Link to="/channels" className="text-xs text-indigo-400 hover:text-indigo-300">
      Manage channels
    </Link>
  );
}

export function ServiceSelect({ value, onChange, placeholder = 'Nobody (no page)' }: { value: string | null; onChange: (id: string | null) => void; placeholder?: string }) {
  const services = useServices();
  return (
    <Select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      placeholder={placeholder}
      options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
    />
  );
}

/** Service id → name, for labels. */
export function useServiceNames(): Map<string, string> {
  const services = useServices();
  return useMemo(() => new Map((services.data ?? []).map((s) => [s.id, s.name])), [services.data]);
}

// ---------------------------------------------------------------- empty state

/** Shown when no bills have been imported yet. */
export function NoCostData({ compact }: { compact?: boolean }) {
  const admin = useCan('admin');
  const sample = useAction(() => costApi.sample(), { invalidate: [['cost']], success: 'Sample bills loaded: 90 days of AWS, Google Cloud and OpenAI costs' });
  return (
    <EmptyState
      compact={compact}
      title="No billing data yet"
      description="Import a FOCUS, AWS Cost and Usage Report, Azure or Google Cloud billing export, or connect the bucket your provider writes exports to. Costs then show up here per service, team and account."
      action={
        admin ? (
          <>
            <ButtonLink to="/cost/imports" variant="primary">
              Import billing data
            </ButtonLink>
            <Button onClick={() => sample.mutate()} loading={sample.isPending}>
              Load sample data
            </Button>
          </>
        ) : (
          <span className="text-xs text-zinc-500">Ask an admin to import billing data.</span>
        )
      }
    />
  );
}
