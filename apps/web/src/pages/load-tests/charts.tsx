import { clsx } from 'clsx';
import { useMemo, useState, type ReactNode } from 'react';
import { Area, CartesianGrid, ComposedChart, Line, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { EXECUTOR_META, loadProfile, walkSteps, type Scenario } from '@shared/loadtest';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { Card } from '../../components/ui';
import { inkColor, lineColor } from '../../lib/colors';
import { formatCompact } from '../../lib/format';
import { fmtClock } from './util';

export interface XYSeries {
  key: string;
  label: string;
  color: string;
  /** [x, y]; null leaves a gap. */
  points: Array<[number, number | null]>;
  type?: 'line' | 'area' | 'step';
  dashed?: boolean;
  /** Plot against the right-hand axis (its own unit). */
  axis?: 'left' | 'right';
  /** An overlay with fewer points than the chart's rows: draw straight through the rows it has no value for. */
  sparse?: boolean;
  /** Mark every point (for charts with few, discrete points such as one per run). */
  dots?: boolean;
}

export interface XYMarker {
  x: number;
  label: string;
  color?: string;
}

export interface XYBand {
  from: number;
  to: number;
  color: string;
  label?: string;
}

interface Row {
  x: number;
  [key: string]: number | null;
}

const NICE = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** Round elapsed-seconds ticks ("0:30", "1:00"…), about `target` of them. */
export function elapsedTicks(lo: number, hi: number, target = 7): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const step = NICE.find((s) => span / s <= target) ?? NICE[NICE.length - 1]!;
  const out: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9 && out.length < 50; t += step) out.push(t);
  return out;
}

/**
 * Lines and areas over a numeric x axis (elapsed seconds, a run number, a target rate), with an
 * optional right-hand axis, legend toggles, reference lines and shaded bands.
 */
export function XYChart({
  series,
  height = 200,
  xFormat = fmtClock,
  xTicks,
  xDomain,
  yFormat = formatCompact,
  rightFormat = formatCompact,
  titleFormat,
  thresholds,
  markers,
  bands,
  legend = 'auto',
  emptyLabel = 'No data yet',
  syncId,
  onClickX,
  className,
}: {
  series: XYSeries[];
  height?: number;
  xFormat?: (x: number) => string;
  /** Defaults to round elapsed-time ticks. */
  xTicks?: number[] | 'auto';
  xDomain?: [number, number];
  yFormat?: (v: number) => string;
  rightFormat?: (v: number) => string;
  titleFormat?: (x: number) => ReactNode;
  thresholds?: Array<{ value: number; label?: string; color?: string; axis?: 'left' | 'right' }>;
  markers?: XYMarker[];
  bands?: XYBand[];
  legend?: 'auto' | 'always' | 'none';
  emptyLabel?: ReactNode;
  syncId?: string;
  onClickX?: (x: number) => void;
  className?: string;
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const rows = useMemo(() => {
    const byX = new Map<number, Row>();
    series.forEach((s, i) => {
      for (const [x, y] of s.points) {
        let row = byX.get(x);
        if (!row) byX.set(x, (row = { x }));
        row[`s${i}`] = y === null || !Number.isFinite(y) ? null : y;
      }
    });
    return [...byX.values()].sort((a, b) => a.x - b.x);
  }, [series]);
  const lo = xDomain?.[0] ?? rows[0]?.x ?? 0;
  const hi = xDomain?.[1] ?? rows[rows.length - 1]?.x ?? 0;
  const ticks = xTicks === 'auto' ? undefined : (xTicks ?? elapsedTicks(lo, hi));
  const hasRight = series.some((s) => s.axis === 'right');
  const showLegend = legend === 'always' || (legend === 'auto' && series.length > 1);
  const formatFor = (dataKey: string) => {
    const s = series[Number(dataKey.slice(1))];
    return s?.axis === 'right' ? rightFormat : yFormat;
  };
  const empty = !rows.length || series.every((s) => !s.points.some(([, y]) => y !== null));

  return (
    <div className={clsx('min-w-0', className)}>
      <div style={{ height }} className={clsx('[&_.recharts-surface:focus:not(:focus-visible)]:outline-none', onClickX && 'cursor-pointer')}>
        {empty ? (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">{emptyLabel}</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={rows}
              syncId={syncId}
              margin={{ top: 8, right: hasRight ? 0 : 8, bottom: 0, left: 0 }}
              onClick={(s) => {
                const x = Number(s?.activeLabel);
                if (onClickX && Number.isFinite(x)) onClickX(x);
              }}
            >
              <CartesianGrid {...GRID_PROPS} />
              <XAxis {...AXIS_PROPS} dataKey="x" type="number" domain={[lo, hi]} allowDataOverflow ticks={ticks} tickFormatter={(v: number) => xFormat(v)} minTickGap={20} />
              <YAxis {...AXIS_PROPS} yAxisId="left" width={52} tickFormatter={(v: number) => yFormat(v)} allowDecimals />
              {hasRight && <YAxis {...AXIS_PROPS} yAxisId="right" orientation="right" width={44} tickFormatter={(v: number) => rightFormat(v)} allowDecimals />}
              <Tooltip
                isAnimationActive={false}
                cursor={{ stroke: 'var(--color-zinc-600)', strokeDasharray: '3 3' }}
                content={(props) => (
                  <ChartTooltip
                    props={props}
                    format={(v, key) => formatFor(key)(v)}
                    title={(x) => (titleFormat ? titleFormat(Number(x)) : xFormat(Number(x)))}
                  />
                )}
              />
              {bands?.map((b, i) => (
                <ReferenceArea key={`b${i}`} yAxisId="left" x1={b.from} x2={b.to} fill={b.color} fillOpacity={0.08} strokeOpacity={0} ifOverflow="hidden"
                  label={b.label ? { value: b.label, position: 'insideTop', fill: 'var(--color-zinc-500)', fontSize: 10 } : undefined} />
              ))}
              {series.map((s, i) => {
                const common = {
                  dataKey: `s${i}`,
                  name: s.label,
                  hide: hidden.has(s.key),
                  isAnimationActive: false,
                  yAxisId: s.axis ?? 'left',
                  connectNulls: Boolean(s.sparse),
                };
                if (s.type === 'area')
                  return <Area key={s.key} {...common} type="linear" stroke={lineColor(s.color)} strokeWidth={1.5} fill={s.color} fillOpacity={0.14} strokeDasharray={s.dashed ? '4 3' : undefined} />;
                return (
                  <Line key={s.key} {...common} type={s.type === 'step' ? 'stepAfter' : 'linear'} stroke={lineColor(s.color)} strokeWidth={s.dashed ? 1.25 : 1.6} strokeDasharray={s.dashed ? '4 3' : undefined} dot={s.dots ? { r: 2.5, fill: s.color, strokeWidth: 0 } : false} activeDot={{ r: 3.5 }} />
                );
              })}
              {thresholds?.map((th, i) => (
                <ReferenceLine
                  key={`th${i}`}
                  yAxisId={th.axis ?? 'left'}
                  y={th.value}
                  ifOverflow="extendDomain"
                  stroke={th.color ?? '#f43f5e'}
                  strokeDasharray="4 4"
                  label={th.label ? { value: th.label, position: 'insideTopRight', fill: th.color ? inkColor(th.color) : 'var(--color-rose-300)', fontSize: 10 } : undefined}
                />
              ))}
              {markers?.map((m, i) => (
                <ReferenceLine key={`mk${i}`} yAxisId="left" x={m.x} stroke={m.color ?? '#a78bfa'} strokeDasharray="2 3"
                  label={{ value: m.label, position: 'insideTopLeft', fill: 'var(--color-zinc-400)', fontSize: 10 }} />
              ))}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
      {showLegend && !empty && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
          {series.map((s) => {
            const off = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() =>
                  setHidden((prev) => {
                    const next = new Set(prev);
                    if (next.has(s.key)) next.delete(s.key);
                    else next.add(s.key);
                    return next;
                  })
                }
                className={clsx('inline-flex cursor-pointer items-center gap-1.5', off ? 'text-zinc-600' : 'text-zinc-400 hover:text-zinc-200')}
              >
                <span
                  className="h-0.5 w-3 shrink-0 rounded"
                  style={{ background: off ? 'var(--color-zinc-700)' : s.dashed ? `repeating-linear-gradient(90deg, ${lineColor(s.color)} 0 4px, transparent 4px 6px)` : lineColor(s.color) }}
                />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ChartCard({ title, sub, actions, children, className }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={clsx('flex min-w-0 flex-col p-4', className)}>
      <div className="mb-3 flex min-h-6 items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-zinc-200">{title}</div>
          {sub && <div className="mt-0.5 truncate text-xs text-zinc-500">{sub}</div>}
        </div>
        {actions}
      </div>
      {children}
    </Card>
  );
}

// ---------------------------------------------------------------- planned load

const PROFILE_COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa'];

/** Linear interpolation of a polyline at x (0 outside it). */
function valueAt(points: Array<[number, number]>, x: number): number {
  if (!points.length || x < points[0]![0] || x > points[points.length - 1]![0]) return 0;
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    if (x <= x1) {
      const [x0, y0] = points[i - 1]!;
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1]![1];
}

/** A polyline evaluated at the given xs (keeps an overlay on the same rows as the series it overlays). */
export function resampleAt(points: Array<[number, number]>, xs: number[]): Array<[number, number]> {
  return xs.map((x): [number, number] => [x, Math.round(valueAt(points, x) * 100) / 100]);
}

/** Moves each point onto the nearest x of a sorted grid inside it, so overlays don't add rows that split the base series. */
export function snapToGrid<T>(points: Array<[number, T]>, grid: number[]): Array<[number, T]> {
  if (grid.length < 2) return points;
  const lo = grid[0]!;
  const hi = grid[grid.length - 1]!;
  return points.map(([x, y]): [number, T] => {
    if (x < lo || x > hi) return [x, y];
    let a = 0;
    let b = grid.length - 1;
    while (b - a > 1) {
      const m = (a + b) >> 1;
      if (grid[m]! <= x) a = m;
      else b = m;
    }
    return [x - grid[a]! <= grid[b]! - x ? grid[a]! : grid[b]!, y];
  });
}

/**
 * The planned load over time: VUs for closed-model scenarios, requests per second for open-model
 * ones (iteration rate × requests per iteration), summed across scenarios.
 */
export function plannedSeries(scenarios: Scenario[], resolution = 160): { duration: number; vus: Array<[number, number]> | null; rps: Array<[number, number]> | null } {
  const profile = loadProfile(scenarios, resolution);
  const steps = new Map(scenarios.map((s) => [s.name, Math.max(1, walkSteps(s.flow ?? []).filter(({ step }) => step.kind !== 'sleep').length)]));
  const xs = new Set<number>();
  for (const s of profile.series) for (const [x] of s.points) xs.add(x);
  const sorted = [...xs].sort((a, b) => a - b);
  const vusSeries = profile.series.filter((s) => s.unit === 'vus');
  const rpsSeries = profile.series.filter((s) => s.unit === 'rps');
  const sum = (list: typeof profile.series, scale: (name: string) => number) =>
    list.length ? sorted.map((x): [number, number] => [x, Math.round(list.reduce((n, s) => n + valueAt(s.points, x) * scale(s.scenario), 0) * 100) / 100]) : null;
  return { duration: profile.duration, vus: sum(vusSeries, () => 1), rps: sum(rpsSeries, (name) => steps.get(name) ?? 1) };
}

/** The editor's preview of what a test will do, one line per scenario. */
export function ProfileChart({ scenarios, height = 180 }: { scenarios: Scenario[]; height?: number }) {
  const profile = useMemo(() => loadProfile(scenarios, 160), [scenarios]);
  const series = useMemo<XYSeries[]>(
    () =>
      profile.series.map((s, i) => ({
        key: `${s.scenario}-${i}`,
        label: `${s.scenario} (${s.unit === 'vus' ? 'VUs' : 'iterations/s'})`,
        color: PROFILE_COLORS[i % PROFILE_COLORS.length]!,
        points: s.points,
        type: 'area' as const,
        axis: s.unit === 'rps' && profile.series.some((o) => o.unit === 'vus') ? ('right' as const) : ('left' as const),
      })),
    [profile],
  );
  const mixed = profile.series.some((s) => s.unit === 'vus') && profile.series.some((s) => s.unit === 'rps');
  const onlyOpen = profile.series.length > 0 && profile.series.every((s) => EXECUTOR_META[scenarios.find((x) => x.name === s.scenario)?.executor.type ?? 'constant-vus'].model === 'open');
  return (
    <XYChart
      series={series}
      height={height}
      xDomain={[0, Math.max(1, profile.duration)]}
      yFormat={(v) => `${formatCompact(v)}${onlyOpen ? '/s' : ''}`}
      rightFormat={(v) => `${formatCompact(v)}/s`}
      legend={series.length > 1 || mixed ? 'always' : 'none'}
      emptyLabel="Set up a scenario to see its load profile"
    />
  );
}
