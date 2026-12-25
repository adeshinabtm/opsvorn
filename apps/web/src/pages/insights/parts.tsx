import { clsx } from 'clsx';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { CartesianGrid, ComposedChart, Line, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Point } from '@shared/apm';
import type { DimensionDiff, Insight, InsightSeverity, InsightUnit } from '@shared/insights';
import { AXIS_PROPS, GRID_PROPS } from '../../components/charts';
import { timeTicks, type TimeseriesMarker } from '../../components/timeseries';
import { lineColor } from '../../lib/colors';
import { formatDateTime } from '../../lib/format';
import { formatAxis, formatInsightValue, insightEnd, SEVERITY_COLORS, tracesLink } from './meta';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export * from './meta';

// ------------------------------------------------------------------------------------------ band charts

export interface Band {
  lower: number | null;
  upper: number | null;
  expected: number | null;
}

/** Marks points outside the band and their neighbours, so the anomalous segments draw in colour. */
function outsideSeries(points: Point[], band: Band): Array<number | null> {
  const out = points.map(([, v]) => v !== null && ((band.upper !== null && v > band.upper) || (band.lower !== null && v < band.lower)));
  return points.map(([, v], i) => (v !== null && (out[i] || out[i - 1] || out[i + 1]) ? v : null));
}

/**
 * Observed metric against its expected band (grey), with the anomaly window shaded in the severity
 * colour, values outside the band drawn in that colour, an optional comparison series (dashed) and
 * change-event markers.
 */
export function BandChart({
  points,
  band,
  unit,
  from,
  to,
  window,
  severity,
  compare,
  markers,
  metric,
  height = 240,
}: {
  points: Point[];
  band: Band;
  unit: InsightUnit | null;
  from: number;
  to: number;
  /** Anomaly window [start, end]. */
  window: [number, number] | null;
  severity: InsightSeverity;
  compare?: { label: string; points: Point[] };
  markers?: TimeseriesMarker[];
  metric: string;
  height?: number;
}) {
  const color = SEVERITY_COLORS[severity];
  const rows = useMemo(() => {
    const outside = outsideSeries(points, band);
    const byT = new Map<number, { t: number; v: number | null; out: number | null; c?: number | null }>();
    points.forEach(([t, v], i) => byT.set(t, { t, v, out: outside[i] ?? null }));
    for (const [t, v] of compare?.points ?? []) {
      const row = byT.get(t) ?? { t, v: null, out: null };
      row.c = v;
      byT.set(t, row);
    }
    return [...byT.values()].sort((a, b) => a.t - b.t);
  }, [points, band, compare]);
  const axis = useMemo(() => {
    const { ticks, step } = timeTicks(from, to, 6);
    const fmt = (v: number) => {
      const d = new Date(v);
      if (step >= DAY || (to - from > DAY && d.getHours() === 0 && d.getMinutes() === 0)) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    };
    return { ticks, fmt };
  }, [from, to]);
  const max = useMemo(() => {
    let m = band.upper ?? 0;
    for (const r of rows) m = Math.max(m, r.v ?? 0, r.c ?? 0);
    return m > 0 ? m * 1.12 : 1;
  }, [rows, band.upper]);
  const visibleMarkers = (markers ?? []).filter((m) => m.at >= from && m.at <= to);

  return (
    <div style={{ height }} className="min-w-0 [&_.recharts-surface:focus:not(:focus-visible)]:outline-none">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={rows} margin={{ top: 14, right: 10, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis
            {...AXIS_PROPS}
            dataKey="t"
            type="number"
            scale="time"
            domain={[from, to]}
            allowDataOverflow
            ticks={axis.ticks.length ? axis.ticks : undefined}
            tickFormatter={axis.fmt}
            minTickGap={24}
          />
          <YAxis {...AXIS_PROPS} width={56} domain={[0, max]} allowDataOverflow tickFormatter={(v: number) => formatAxis(v, unit)} />
          {band.upper !== null && (
            <ReferenceArea y1={band.lower ?? 0} y2={band.upper} fill="#a1a1aa" fillOpacity={0.1} stroke="#71717a" strokeOpacity={0.25} strokeDasharray="2 4" ifOverflow="hidden" />
          )}
          {band.expected !== null && <ReferenceLine y={band.expected} stroke="var(--color-zinc-500)" strokeDasharray="4 4" ifOverflow="hidden" />}
          {window && (
            <ReferenceArea
              x1={Math.max(from, window[0])}
              x2={Math.min(to, window[1])}
              fill={color}
              fillOpacity={0.08}
              stroke={color}
              strokeOpacity={0.25}
              ifOverflow="hidden"
            />
          )}
          {visibleMarkers.map((m, i) => (
            <ReferenceLine
              key={`m${i}`}
              x={m.at}
              stroke={m.color ?? '#a78bfa'}
              strokeDasharray="2 3"
              label={{ value: m.label, position: 'insideTopRight', fill: 'var(--color-zinc-400)', fontSize: 10 }}
            />
          ))}
          <Tooltip
            isAnimationActive={false}
            cursor={{ stroke: 'var(--color-zinc-600)', strokeDasharray: '3 3' }}
            content={(p) => {
              const row = p.payload?.[0]?.payload as { t: number; v: number | null; c?: number | null } | undefined;
              if (!p.active || !row) return null;
              const outside = row.v !== null && ((band.upper !== null && row.v > band.upper) || (band.lower !== null && row.v < band.lower));
              return (
                <div className="min-w-44 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur">
                  <div className="mb-1.5 font-medium text-zinc-300">{formatDateTime(row.t, { second: undefined })}</div>
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-sm" style={{ background: outside ? color : 'var(--color-zinc-300)' }} />
                    <span className="flex-1 text-zinc-400">{metric}</span>
                    <span className="tabular font-medium text-zinc-100">{formatInsightValue(row.v, unit)}</span>
                  </div>
                  {compare && row.c !== undefined && (
                    <div className="mt-1 flex items-center gap-2">
                      <span className="size-2 rounded-sm bg-zinc-500" />
                      <span className="flex-1 text-zinc-400">{compare.label}</span>
                      <span className="tabular font-medium text-zinc-200">{formatInsightValue(row.c, unit)}</span>
                    </div>
                  )}
                  {band.upper !== null && (
                    <div className="mt-1 flex items-center gap-2">
                      <span className="size-2 rounded-sm bg-zinc-600" />
                      <span className="flex-1 text-zinc-400">Expected</span>
                      <span className="tabular text-zinc-300">
                        {band.lower !== null && band.lower > 0 ? `${formatInsightValue(band.lower, unit)} – ` : '≤ '}
                        {formatInsightValue(band.upper, unit)}
                      </span>
                    </div>
                  )}
                </div>
              );
            }}
          />
          {compare && <Line dataKey="c" name={compare.label} type="linear" stroke="var(--color-zinc-500)" strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls={false} />}
          <Line dataKey="v" name={metric} type="linear" stroke="var(--color-zinc-300)" strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls={false} />
          <Line dataKey="out" name={metric} type="linear" stroke={lineColor(color)} strokeWidth={2} dot={false} activeDot={false} isAnimationActive={false} connectNulls={false} legendType="none" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Small SVG band chart for cards and lists (many on a page, so no chart library). */
export function MiniBand({
  points,
  band,
  window,
  severity,
  className,
  height = 52,
}: {
  points: Point[];
  band: Band;
  window: [number, number] | null;
  severity: InsightSeverity;
  className?: string;
  height?: number;
}) {
  const W = 240;
  const H = height;
  const shape = useMemo(() => {
    const valid = points.filter((p): p is [number, number] => p[1] !== null);
    if (valid.length < 2) return null;
    const t0 = points[0]![0];
    const t1 = points[points.length - 1]![0];
    if (t1 <= t0) return null;
    const max = Math.max(band.upper ?? 0, ...valid.map((p) => p[1])) * 1.12 || 1;
    const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
    const y = (v: number) => H - 2 - (Math.max(0, v) / max) * (H - 6);
    const path = (vals: Array<number | null>) => {
      let d = '';
      let pen = false;
      vals.forEach((v, i) => {
        if (v === null) {
          pen = false;
          return;
        }
        d += `${pen ? 'L' : 'M'}${x(points[i]![0]).toFixed(1)},${y(v).toFixed(1)}`;
        pen = true;
      });
      return d;
    };
    return {
      line: path(points.map((p) => p[1])),
      out: path(outsideSeries(points, band)),
      band: band.upper !== null ? { y: y(band.upper), h: Math.max(1, y(band.lower ?? 0) - y(band.upper)) } : null,
      win: window ? { x: x(Math.max(t0, window[0])), w: Math.max(2, x(Math.min(t1, window[1])) - x(Math.max(t0, window[0]))) } : null,
    };
  }, [points, band, window, H]);
  const color = SEVERITY_COLORS[severity];
  if (!shape) return <div className={clsx('flex items-center justify-center text-[11px] text-zinc-600', className)} style={{ height }}>No series</div>;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={clsx('block w-full overflow-visible', className)} style={{ height }} aria-hidden>
      {shape.win && <rect x={shape.win.x} y={0} width={shape.win.w} height={H} fill={color} fillOpacity={0.09} />}
      {shape.band && <rect x={0} y={shape.band.y} width={W} height={shape.band.h} fill="#a1a1aa" fillOpacity={0.13} />}
      <path d={shape.line} fill="none" stroke="var(--color-zinc-500)" strokeWidth={1.25} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <path d={shape.out} fill="none" stroke={lineColor(color)} strokeWidth={1.75} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/** The mini band of an insight's evidence (as captured when detected). */
export function InsightSpark({ insight, className, height }: { insight: Insight; className?: string; height?: number }) {
  const ev = insight.evidence;
  if (!ev) return <div className={clsx('text-[11px] text-zinc-600', className)}>No series</div>;
  return (
    <MiniBand
      points={ev.points}
      band={{ lower: ev.lower, upper: ev.upper, expected: ev.expected }}
      window={[insight.startedAt, insightEnd(insight)]}
      severity={insight.severity}
      className={className}
      height={height}
    />
  );
}

// ------------------------------------------------------------------------------------------ dimensions

export const pct = (v: number) => `${v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)}%`;

/** One dimension of a selection-vs-baseline analysis: top values with paired share bars. */
export function DimensionCard({ dim, color, baseQuery, from, to }: { dim: DimensionDiff; color: string; baseQuery: string | null; from: number; to: number }) {
  return (
    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
      <div className="mb-2.5 flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate text-xs font-medium text-zinc-200" title={dim.aliases?.length ? `${dim.label}: ${dim.aliases.join(', ')} split the requests the same way` : undefined}>
          {dim.label}
          {dim.aliases?.length ? <span className="font-normal text-zinc-500"> · same as {dim.aliases.join(', ')}</span> : null}
        </span>
        <span className="tabular shrink-0 text-[11px] text-zinc-500">±{Math.round(dim.score)} pp</span>
      </div>
      <div className="flex flex-col gap-2.5">
        {dim.values.slice(0, 4).map((v) => {
          const label = (
            <span className="truncate font-mono text-[12px]" title={v.value}>
              {v.value}
            </span>
          );
          return (
            <div key={v.value}>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                {v.query && baseQuery !== null ? (
                  <Link to={tracesLink(`${baseQuery} ${v.query}`.trim(), from, to)} className="min-w-0 truncate text-zinc-200 hover:text-zinc-50 hover:underline">
                    {label}
                  </Link>
                ) : (
                  <span className="min-w-0 truncate text-zinc-200">{label}</span>
                )}
                <span className="tabular shrink-0 text-zinc-500">
                  <span className="font-medium text-zinc-100">{pct(v.selectionPct)}</span> vs {pct(v.baselinePct)}
                </span>
              </div>
              <div className="mt-1 flex flex-col gap-[3px]">
                <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800/80">
                  <div className="h-full rounded-full" style={{ width: `${Math.max(v.selectionPct > 0 ? 1 : 0, Math.min(100, v.selectionPct))}%`, background: color }} />
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-zinc-800/60">
                  <div className="h-full rounded-full bg-zinc-500" style={{ width: `${Math.max(v.baselinePct > 0 ? 1 : 0, Math.min(100, v.baselinePct))}%` }} />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
