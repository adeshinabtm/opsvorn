import { clsx } from 'clsx';
import { useMemo, useState, type ReactNode } from 'react';
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  DefaultZIndexes,
  getNiceTickValues,
  Line,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  usePlotArea,
  XAxis,
  YAxis,
  ZIndexLayer,
  type AxisDomain,
  type SyncMethod,
} from 'recharts';
import { inkColor, lineColor } from '../lib/colors';
import { formatCompact, formatDateTime } from '../lib/format';
import { Spinner } from './ui';
import { AXIS_PROPS, CHART_COLORS, ChartTooltip, GRID_PROPS } from './charts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface TimeseriesSeries {
  /** Stable identity (used for visibility toggles). */
  key: string;
  /** Legend and tooltip label. */
  label: string;
  /** [epoch ms, value]; null leaves a gap. */
  points: Array<[number, number | null]>;
  color?: string;
}

/** A vertical marker such as a deploy or an alert. */
export interface TimeseriesMarker {
  at: number;
  label: string;
  color?: string;
}

/** A horizontal line such as a monitor threshold. */
export interface TimeseriesThreshold {
  value: number;
  label?: string;
  color?: string;
  /** Grow the y axis to include the line instead of hiding it when it is outside the data. */
  extendDomain?: boolean;
}

export type TimeseriesType = 'line' | 'area' | 'bars';

interface Row {
  t: number;
  [key: string]: number | null;
}

function mergeSeries(series: TimeseriesSeries[]): Row[] {
  const rows = new Map<number, Row>();
  series.forEach((s, i) => {
    for (const [t, v] of s.points) {
      let row = rows.get(t);
      if (!row) rows.set(t, (row = { t }));
      row[`s${i}`] = v === null || !Number.isFinite(v) ? null : v;
    }
  });
  return [...rows.values()].sort((a, b) => a.t - b.t);
}

const SECOND = 1000;
const HOUR = 60 * MINUTE;
const TICK_STEPS = [
  SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND,
  MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
  DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY,
];

/** Ticks on round local times (e.g. every 15 minutes on the quarter hour), about `target` of them. */
export function timeTicks(lo: number, hi: number, target = 7): { ticks: number[]; step: number } {
  const span = hi - lo;
  if (!(span > 0) || !Number.isFinite(span)) return { ticks: [], step: MINUTE };
  const step = TICK_STEPS.find((s) => span / s <= target) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  // Align to the local wall clock so hourly ticks land on the hour and daily ticks on midnight.
  const offset = new Date(lo).getTimezoneOffset() * MINUTE;
  const ticks: number[] = [];
  for (let t = Math.ceil((lo - offset) / step) * step + offset; t <= hi && ticks.length < 100; t += step) ticks.push(t);
  return { ticks, step };
}

const AXIS_FONT_SIZE = AXIS_PROPS.tick.fontSize;
let measureContext: CanvasRenderingContext2D | null | undefined;

function textWidth(text: string): number {
  if (measureContext === undefined) {
    measureContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (measureContext) measureContext.font = `${AXIS_FONT_SIZE}px ${getComputedStyle(document.body).fontFamily}`;
  }
  return measureContext ? measureContext.measureText(text).width : text.length * AXIS_FONT_SIZE * 0.62;
}

const Y_TICK_COUNT = 5;
const MARKER_COLOR = '#a78bfa';

/**
 * The value axis as recharts will draw it: its extent and a width that fits the longest tick label
 * ("200 KiB/s"), never under 52px. Whole numbers only get whole ticks, so a small count reads 0, 1, 2.
 */
function valueAxis(
  rows: Row[],
  seriesCount: number,
  stacked: boolean,
  format: (value: number) => string,
  bounds: { min?: number; max?: number; extend?: number[] } = {},
): { width: number; min: number; max: number; tickCount: number; whole: boolean } {
  let lo = 0;
  let hi = 0;
  let whole = true;
  for (const v of bounds.extend ?? []) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  for (const row of rows) {
    let sum = 0;
    for (let i = 0; i < seriesCount; i++) {
      const v = row[`s${i}`];
      if (typeof v !== 'number') continue;
      whole &&= Number.isInteger(v);
      if (stacked) sum += v;
      else {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    if (stacked) {
      lo = Math.min(lo, sum);
      hi = Math.max(hi, sum);
    }
  }
  if (bounds.min !== undefined) lo = bounds.min;
  if (bounds.max !== undefined) hi = bounds.max;
  whole &&= [bounds.min, bounds.max].every((v) => v === undefined || Number.isInteger(v));
  const tickCount = whole && lo >= 0 && hi > 0 ? Math.min(Y_TICK_COUNT, Math.max(2, Math.ceil(hi) + 1)) : Y_TICK_COUNT;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { width: 52, min: 0, max: 0, tickCount, whole };
  // The same ticks recharts draws for the default [0, auto] domain.
  const ticks = getNiceTickValues([lo, hi], tickCount, !whole);
  const widest = Math.max(0, ...ticks.map((t) => textWidth(format(t))));
  // Recharts draws tick labels 8px left of the plot; leave a little room on the left too.
  return { width: Math.max(52, Math.ceil(widest) + 14), min: ticks[0] ?? lo, max: ticks[ticks.length - 1] ?? hi, tickCount, whole };
}

function timeFormatter(span: number, step: number) {
  return (v: number) => {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return '';
    const midnight = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
    if (step >= DAY || (span > DAY && midnight)) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    if (step < MINUTE) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  };
}

/** Tooltip heading that is only as precise as the data: a day, the span a bar covers, or a time. */
function pointTitle(rows: Row[], bars: boolean): (t: number) => string {
  const gaps = rows.slice(1).map((r, i) => r.t - rows[i]!.t);
  const step = gaps.length ? Math.min(...gaps) : 0;
  // Daylight saving makes one calendar day 23 hours long.
  if (step >= 23 * HOUR) {
    const day = (t: number, timeZone?: string) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone });
    if (rows.every((r) => new Date(r.t).getHours() === 0 && new Date(r.t).getMinutes() === 0)) return (t) => day(t);
    if (rows.every((r) => r.t % DAY === 0)) return (t) => day(t, 'UTC');
    if (bars) return (t) => `${formatDateTime(t)} – ${formatDateTime(t + step)}`;
  }
  const seconds = step < MINUTE || rows.some((r) => r.t % MINUTE !== 0 && step < HOUR);
  return (t) => formatDateTime(t, seconds ? { second: '2-digit' } : {});
}

const LABEL_ROWS = 3;
const LABEL_ROW_HEIGHT = 14;
const LABEL_MAX_WIDTH = 200;

function fitLabel(text: string, max: number): string {
  if (textWidth(text) <= max) return text;
  let n = text.length - 1;
  while (n > 1 && textWidth(`${text.slice(0, n)}…`) > max) n--;
  return `${text.slice(0, n).trimEnd()}…`;
}

/**
 * Names at the top of the marker lines. A name moves down a row when it would cover another one, and
 * is left to the tooltip when every row is taken.
 */
function MarkerLabels({ markers, from, to }: { markers: TimeseriesMarker[]; from: number; to: number }) {
  const plot = usePlotArea();
  if (!plot || !(to > from)) return null;
  const end = plot.x + plot.width;
  const taken = Array.from({ length: Math.max(1, Math.min(LABEL_ROWS, Math.floor(plot.height / 2 / LABEL_ROW_HEIGHT))) }, (): Array<[number, number]> => []);
  const labels: Array<{ key: string; x: number; y: number; text: string }> = [];
  for (const m of [...markers].sort((a, b) => a.at - b.at)) {
    if (!m.label || m.at < from || m.at > to) continue;
    const line = plot.x + ((m.at - from) / (to - from)) * plot.width;
    const text = fitLabel(m.label, Math.min(LABEL_MAX_WIDTH, Math.max(line - plot.x, end - line) - 6));
    const width = textWidth(text);
    const x = line + 5 + width <= end ? line + 5 : line - 5 - width;
    const row = taken.findIndex((spans) => spans.every(([a, b]) => x > b + 6 || x + width < a - 6));
    if (row < 0) continue;
    taken[row]!.push([x, x + width]);
    labels.push({ key: `${m.at}:${labels.length}`, x, y: plot.y + 10 + row * LABEL_ROW_HEIGHT, text });
  }
  return (
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
      {labels.map((l) => (
        <text key={l.key} x={l.x} y={l.y} fontSize={AXIS_FONT_SIZE} fill="var(--color-zinc-400)" stroke="var(--color-zinc-900)" strokeWidth={3} paintOrder="stroke" pointerEvents="none">
          {l.text}
        </text>
      ))}
    </ZIndexLayer>
  );
}

const NOTES_SHOWN = 4;

function MarkerNotes({ markers }: { markers: TimeseriesMarker[] }) {
  return (
    <div className="mt-1.5 flex max-w-72 flex-col gap-1 border-t border-zinc-800 pt-1.5 text-zinc-300">
      {markers.slice(0, NOTES_SHOWN).map((m, i) => (
        <div key={i} className="flex items-start gap-2">
          <span className="mx-[3px] mt-0.5 h-3 w-0.5 shrink-0 rounded-full" style={{ background: m.color ?? MARKER_COLOR }} />
          <span>{m.label}</span>
        </div>
      ))}
      {markers.length > NOTES_SHOWN && <div className="text-zinc-500">+{markers.length - NOTES_SHOWN} more</div>}
    </div>
  );
}

/**
 * Time-series chart for telemetry: lines, areas or (stacked) bars over a time axis, with
 * drag-to-zoom (`onZoom`), legend toggles (click to hide, ⌘/Alt-click to isolate), event markers
 * and threshold lines. Use `syncId` to sync crosshairs across charts on a page (`syncMethod` decides
 * how a hovered point maps onto the other charts; the default matches by index). `yMin`/`yMax` pin
 * the value axis; data outside them is clipped.
 */
export function TimeseriesChart({
  series,
  type = 'line',
  stacked = false,
  height = 220,
  from,
  to,
  format = formatCompact,
  onZoom,
  markers,
  thresholds,
  legend = 'auto',
  loading = false,
  emptyLabel = 'No data in this time range',
  syncId,
  syncMethod,
  yMin,
  yMax,
  className,
}: {
  series: TimeseriesSeries[];
  type?: TimeseriesType;
  stacked?: boolean;
  height?: number;
  /** Fixes the time axis to the queried range (epoch ms) instead of the data's extent. */
  from?: number;
  to?: number;
  format?: (value: number) => string;
  onZoom?: (from: number, to: number) => void;
  markers?: TimeseriesMarker[];
  thresholds?: TimeseriesThreshold[];
  legend?: 'auto' | 'always' | 'none';
  loading?: boolean;
  emptyLabel?: ReactNode;
  syncId?: string;
  syncMethod?: SyncMethod;
  yMin?: number;
  yMax?: number;
  className?: string;
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null);
  const colored = useMemo(() => series.map((s, i) => ({ ...s, dataKey: `s${i}`, color: s.color ?? CHART_COLORS[i % CHART_COLORS.length]! })), [series]);
  const rows = useMemo(() => mergeSeries(series), [series]);
  const first = rows[0]?.t ?? 0;
  const last = rows[rows.length - 1]?.t ?? 0;
  const axis = useMemo(() => {
    const lo = from ?? first;
    const hi = to ?? last;
    const { ticks, step } = timeTicks(lo, hi);
    return { ticks, format: timeFormatter(hi - lo, step) };
  }, [from, to, first, last]);
  const extendTo = useMemo(() => (thresholds ?? []).filter((th) => th.extendDomain).map((th) => th.value), [thresholds]);
  const yAxis = useMemo(
    () => valueAxis(rows, series.length, stacked, format, { min: yMin, max: yMax, extend: extendTo }),
    [rows, series.length, stacked, format, yMin, yMax, extendTo],
  );
  // Threshold labels sit under their line, or above it near the bottom where they would hit the time axis.
  const labelAbove = (value: number) => yAxis.max > yAxis.min && (value - yAxis.min) / (yAxis.max - yAxis.min) < 0.15;
  const title = useMemo(() => pointTitle(rows, type === 'bars'), [rows, type]);
  // Markers by the data point the tooltip opens on.
  const notes = useMemo(() => {
    const near = new Map<number, TimeseriesMarker[]>();
    for (const m of markers ?? []) {
      if (!m.label || !rows.length || (from !== undefined && m.at < from) || (to !== undefined && m.at > to)) continue;
      const { t } = rows.reduce((best, r) => (Math.abs(r.t - m.at) < Math.abs(best.t - m.at) ? r : best));
      near.set(t, [...(near.get(t) ?? []), m]);
    }
    return near;
  }, [rows, markers, from, to]);
  const yDomain = useMemo<AxisDomain | undefined>(
    () => (yMin === undefined && yMax === undefined ? undefined : [yMin ?? ((lo: number) => Math.min(0, lo)), yMax ?? 'auto']),
    [yMin, yMax],
  );
  const showLegend = legend === 'always' || (legend === 'auto' && series.length > 1);
  const stackId = stacked ? 'stack' : undefined;

  const toggle = (key: string, isolate: boolean) =>
    setHidden((prev) => {
      if (isolate) {
        const others = colored.filter((s) => s.key !== key).map((s) => s.key);
        const alreadyIsolated = !prev.has(key) && others.every((k) => prev.has(k));
        return alreadyIsolated ? new Set() : new Set(others);
      }
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const label = (v: unknown) => (typeof v === 'number' ? v : Number(v));

  return (
    <div className={clsx('relative min-w-0', className)}>
      <div style={{ height }} className={clsx('[&_.recharts-surface:focus:not(:focus-visible)]:outline-none', onZoom && 'cursor-crosshair select-none')}>
        {rows.length === 0 && !loading ? (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">{emptyLabel}</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={rows}
              syncId={syncId}
              syncMethod={syncMethod ?? 'index'}
              margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
              onMouseDown={(s) => {
                const v = label(s.activeLabel);
                if (onZoom && Number.isFinite(v)) setDrag({ a: v, b: v });
              }}
              onMouseMove={(s) => {
                const v = label(s.activeLabel);
                if (drag && Number.isFinite(v) && v !== drag.b) setDrag({ a: drag.a, b: v });
              }}
              onMouseUp={() => {
                if (drag && onZoom) {
                  const lo = Math.min(drag.a, drag.b);
                  const hi = Math.max(drag.a, drag.b);
                  if (hi > lo) onZoom(lo, hi);
                }
                setDrag(null);
              }}
              onMouseLeave={() => setDrag(null)}
            >
              <CartesianGrid {...GRID_PROPS} />
              <XAxis
                {...AXIS_PROPS}
                dataKey="t"
                type="number"
                scale="time"
                domain={[from ?? 'dataMin', to ?? 'dataMax']}
                allowDataOverflow
                ticks={axis.ticks.length ? axis.ticks : undefined}
                tickFormatter={axis.format}
                minTickGap={24}
              />
              <YAxis
                {...AXIS_PROPS}
                width={yAxis.width}
                tickCount={yAxis.tickCount}
                tickFormatter={(v: number) => format(v)}
                allowDecimals={!yAxis.whole}
                domain={yDomain}
                allowDataOverflow={yDomain !== undefined}
              />
              <Tooltip
                isAnimationActive={false}
                cursor={{ stroke: 'var(--color-zinc-600)', strokeDasharray: '3 3' }}
                content={(props) => {
                  const near = notes.get(label(props.label));
                  return <ChartTooltip props={props} format={(v) => format(v)} title={(t) => title(label(t))} footer={near && <MarkerNotes markers={near} />} />;
                }}
              />
              {colored.map((s) => {
                const common = { dataKey: s.dataKey, name: s.label, hide: hidden.has(s.key), isAnimationActive: false } as const;
                if (type === 'bars') return <Bar key={s.key} {...common} fill={s.color} fillOpacity={0.85} stackId={stackId} maxBarSize={28} />;
                if (type === 'area')
                  return (
                    <Area key={s.key} {...common} type="linear" stroke={lineColor(s.color)} strokeWidth={1.5} fill={s.color} fillOpacity={0.16} stackId={stackId} connectNulls={false} />
                  );
                return <Line key={s.key} {...common} type="linear" stroke={lineColor(s.color)} strokeWidth={1.5} dot={false} connectNulls={false} />;
              })}
              {thresholds?.map((th, i) => (
                <ReferenceLine
                  key={`th${i}`}
                  y={th.value}
                  ifOverflow={th.extendDomain ? 'extendDomain' : 'discard'}
                  stroke={th.color ?? '#f43f5e'}
                  strokeDasharray="4 4"
                  label={
                    th.label
                      ? { value: th.label, position: labelAbove(th.value) ? 'insideBottomRight' : 'insideTopRight', fill: th.color ? inkColor(th.color) : 'var(--color-rose-300)', fontSize: 11 }
                      : undefined
                  }
                />
              ))}
              {markers?.map((m, i) => (
                <ReferenceLine key={`mk${i}`} x={m.at} stroke={m.color ?? MARKER_COLOR} strokeDasharray="2 3" />
              ))}
              {markers?.length ? <MarkerLabels markers={markers} from={from ?? first} to={to ?? last} /> : null}
              {drag && drag.a !== drag.b && <ReferenceArea x1={drag.a} x2={drag.b} fill="#818cf8" fillOpacity={0.12} stroke="#818cf8" strokeOpacity={0.4} />}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
      {loading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Spinner className="size-4 text-zinc-500" />
        </div>
      )}
      {showLegend && (
        <div className="mt-2 flex max-h-20 flex-wrap gap-x-3 gap-y-1 overflow-y-auto text-[11px]">
          {colored.map((s) => {
            const off = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                title="Click to hide, ⌘/Alt-click to show only this series"
                onClick={(e) => toggle(s.key, e.metaKey || e.altKey || e.ctrlKey)}
                className={clsx('inline-flex max-w-64 cursor-pointer items-center gap-1.5', off ? 'text-zinc-600' : 'text-zinc-400 hover:text-zinc-200')}
              >
                <span className="size-2 shrink-0 rounded-sm" style={{ background: off ? 'var(--color-zinc-700)' : type === 'bars' ? s.color : lineColor(s.color) }} />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
