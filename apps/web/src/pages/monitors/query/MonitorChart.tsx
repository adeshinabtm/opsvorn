// Chart for telemetry monitors: the evaluated series with threshold lines and shaded alert/warning
// zones, the evaluation window, anomaly bands (with the points outside them), forecast cones and
// state-change markers. The shared TimeseriesChart has no bands or zones, hence this component.
import { clsx } from 'clsx';
import { useMemo, useState, type ReactNode } from 'react';
import { Area, CartesianGrid, ComposedChart, Line, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatMetricValue, metricChartScale } from '@shared/metrics';
import { formatMonitorValue, type Detection, type MonitorPreview } from '@shared/monitorquery';
import { groupKey } from '@shared/query';
import { AXIS_PROPS, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../../components/charts';
import { timeTicks } from '../../../components/timeseries';
import { Spinner } from '../../../components/ui';
import { lineColor } from '../../../lib/colors';
import { formatDateTime } from '../../../lib/format';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ALERT = '#f43f5e';
const WARN = '#f59e0b';
const BAND = '#a78bfa';

export interface ChartMarker {
  at: number;
  label: string;
  color: string;
}

interface Row {
  t: number;
  [key: string]: number | null | [number, number];
}

function timeFormatter(span: number, step: number) {
  return (v: number) => {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return '';
    const midnight = d.getHours() === 0 && d.getMinutes() === 0;
    if (step >= DAY || (span > DAY && midnight)) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  };
}

/** Axis and tooltip formatting: percent changes as signed %, everything else in the series unit. */
export function chartFormatter(detection: Detection, unit?: string | null) {
  if (detection.mode === 'change') return (v: number) => formatMonitorValue(v, detection, unit);
  return (v: number) => formatMetricValue(v, unit);
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A y-axis range on round ticks: 3 to 6 steps of 1, 2, 2.5 or 5 × 10ⁿ, choosing the tightest fit. */
export function niceAxis(lo: number, hi: number): { domain: [number, number]; ticks: number[] } {
  const span = hi - lo || Math.abs(hi) || 1;
  const base = 10 ** Math.floor(Math.log10(span / 6));
  let best: { lo: number; hi: number; step: number } | null = null;
  for (const magnitude of [base, base * 10, base * 100]) {
    for (const m of [1, 2, 2.5, 5]) {
      const step = m * magnitude;
      const a = Math.floor(lo / step) * step;
      const b = Math.ceil(hi / step) * step;
      const n = Math.round((b - a) / step);
      if (n >= 3 && n <= 6 && (!best || b - a < best.hi - best.lo - step * 1e-9)) best = { lo: a, hi: b, step };
    }
  }
  if (!best) return { domain: [lo, hi], ticks: [] };
  const { lo: first, step } = best;
  const n = Math.round((best.hi - first) / step);
  const ticks = Array.from({ length: n + 1 }, (_, i) => Number((first + i * step).toPrecision(12)));
  return { domain: [ticks[0]!, ticks[n]!], ticks };
}

export function MonitorChart({
  preview,
  detection,
  showThresholds,
  focus,
  height = 240,
  loading,
  markers,
  emptyLabel = 'No data in this time range',
  className,
}: {
  preview: MonitorPreview | undefined;
  detection: Detection;
  /** Draw threshold lines and zones (off while thresholds are incomplete). */
  showThresholds: boolean;
  /** Group key whose anomaly band or forecast is drawn (default: the worst group's). */
  focus?: string | null;
  height?: number;
  loading?: boolean;
  markers?: ChartMarker[];
  emptyLabel?: ReactNode;
  className?: string;
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const format = useMemo(() => chartFormatter(detection, preview?.unit), [detection, preview?.unit]);

  const model = useMemo(() => {
    if (!preview) return null;
    const series = preview.series.map((s, i) => ({
      key: groupKey(s.group) || `#${i}`,
      label: s.label || 'value',
      dataKey: `s${i}`,
      color: CHART_COLORS[i % CHART_COLORS.length]!,
      points: s.points,
    }));
    const bands = preview.band ?? [];
    const band = (focus ? bands.find((b) => groupKey(b.group) === focus) : undefined) ?? bands[0];
    const bandSeries = band ? series.find((s) => s.key === groupKey(band.group)) : undefined;
    const rows = new Map<number, Row>();
    const row = (t: number) => {
      let r = rows.get(t);
      if (!r) rows.set(t, (r = { t }));
      return r;
    };
    for (const s of series) for (const [t, v] of s.points) row(t)[s.dataKey] = finite(v) ? v : null;
    if (band) {
      band.upper.forEach(([t, up], i) => {
        const lo = band.lower[i]?.[1];
        const r = row(t);
        r.band = finite(up) && finite(lo) ? [lo, up] : null;
        const ex = band.expected[i]?.[1];
        r.expected = finite(ex) ? ex : null;
      });
      if (band.kind === 'anomaly' && bandSeries) {
        for (const r of rows.values()) {
          const v = r[bandSeries.dataKey];
          const b = r.band;
          if (finite(v) && Array.isArray(b) && (v > b[1] || v < b[0])) r.outside = v;
        }
      }
    }
    const sorted = [...rows.values()].sort((a, b) => a.t - b.t);
    return { series, band, bandSeries, rows: sorted };
  }, [preview, focus]);

  const thresholdsOn = showThresholds && (detection.mode === 'threshold' || detection.mode === 'change' || detection.mode === 'forecast');
  const th = preview?.thresholds;
  const critical = thresholdsOn && finite(th?.critical) ? th!.critical : null;
  const warning = thresholdsOn && finite(th?.warning) ? th!.warning : null;
  // Each threshold's label sits on the side away from the other line, so close thresholds don't overlap.
  const alertOnTop = critical !== null && warning !== null && critical > warning;
  const above = !th || th.comparator === '>' || th.comparator === '>=';

  const domain = useMemo(() => {
    if (!model) return null;
    let lo = Infinity;
    let hi = -Infinity;
    const see = (v: unknown) => {
      if (finite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    };
    for (const s of model.series) if (!hidden.has(s.key)) for (const [, v] of s.points) see(v);
    see(critical);
    see(warning);
    let bandLo = Infinity;
    let bandHi = -Infinity;
    for (const r of model.rows)
      if (Array.isArray(r.band))
        for (const v of r.band)
          if (finite(v)) {
            bandLo = Math.min(bandLo, v);
            bandHi = Math.max(bandHi, v);
          }
    if (lo === Infinity) {
      lo = bandLo;
      hi = bandHi;
    } else if (bandLo !== Infinity) {
      // A band widens the axis by at most half the data's span; a wider one (thin history, a long horizon) is clipped
      // rather than flattening the series. Never below zero when the data is non-negative.
      const floor = lo >= 0 ? 0 : -Infinity;
      const reach = Math.max(hi - Math.min(lo, 0), Math.abs(hi) * 0.1, 1e-9) * 0.5;
      lo = Math.min(lo, Math.max(bandLo, lo - reach, floor));
      hi = Math.max(hi, Math.min(bandHi, hi + reach));
    }
    if (lo === Infinity) return null;
    if (lo >= 0) lo = 0;
    const pad = (hi - lo) * 0.02 || Math.abs(hi) * 0.1 || 1;
    return niceAxis(lo === 0 ? 0 : lo - pad, hi + pad);
  }, [model, hidden, critical, warning]);

  // Axis ticks stay compact: durations and bytes in one display unit, word units ("request") as a caption.
  const yAxis = useMemo(() => {
    if (detection.mode === 'change' || !domain) return { format, caption: null };
    const scale = metricChartScale(preview?.unit, Math.max(Math.abs(domain.domain[0]), Math.abs(domain.domain[1])));
    return { format: (v: number) => scale.format(v * scale.factor), caption: scale.caption };
  }, [detection.mode, domain, preview?.unit, format]);

  const from = preview?.from ?? 0;
  const lastBand = model?.band?.upper.at(-1)?.[0];
  const to = Math.max(preview?.to ?? 0, model?.band?.kind === 'forecast' && lastBand ? lastBand : 0);
  const axis = useMemo(() => {
    const { ticks, step } = timeTicks(from, to);
    return { ticks, format: timeFormatter(to - from, step) };
  }, [from, to]);

  const toggle = (key: string, isolate: boolean) =>
    setHidden((prev) => {
      const all = model?.series.map((s) => s.key) ?? [];
      if (isolate) {
        const others = all.filter((k) => k !== key);
        return !prev.has(key) && others.every((k) => prev.has(k)) ? new Set() : new Set(others);
      }
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const empty = !model || (!model.rows.length && !loading);
  const win = preview?.evaluation.window;
  const forecastNow = model?.band?.kind === 'forecast' ? preview?.evaluation.at : null;
  const showLegend = (model?.series.length ?? 0) > 1;

  return (
    <div className={clsx('relative min-w-0', className)}>
      <div style={{ height }} className="relative [&_.recharts-surface:focus:not(:focus-visible)]:outline-none">
        {yAxis.caption && !empty && domain && (
          <span className="pointer-events-none absolute top-0 left-1 z-10 text-[10px] text-zinc-500" title="Unit of the values on the chart">
            {yAxis.caption}
          </span>
        )}
        {empty || !domain ? (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-zinc-800 px-6 text-center text-xs text-zinc-500">
            {loading ? null : emptyLabel}
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={model.rows} margin={{ top: yAxis.caption ? 18 : 8, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid {...GRID_PROPS} />
              <XAxis
                {...AXIS_PROPS}
                dataKey="t"
                type="number"
                scale="time"
                domain={[from, to]}
                allowDataOverflow
                ticks={axis.ticks.length ? axis.ticks : undefined}
                tickFormatter={axis.format}
                minTickGap={24}
              />
              <YAxis {...AXIS_PROPS} width={60} domain={domain.domain} ticks={domain.ticks.length ? domain.ticks : undefined} allowDataOverflow tickFormatter={yAxis.format} />
              {win && win.from > from && <ReferenceArea x1={win.from} x2={Math.min(win.to, to)} fill="#818cf8" fillOpacity={0.07} ifOverflow="hidden" />}
              {critical !== null && <ReferenceArea y1={critical} y2={above ? domain.domain[1] : domain.domain[0]} fill={ALERT} fillOpacity={0.07} ifOverflow="hidden" />}
              {critical !== null && warning !== null && <ReferenceArea y1={warning} y2={critical} fill={WARN} fillOpacity={0.06} ifOverflow="hidden" />}
              <Tooltip
                isAnimationActive={false}
                cursor={{ stroke: 'var(--color-zinc-600)', strokeDasharray: '3 3' }}
                content={(props) => (
                  <ChartTooltip
                    props={props}
                    format={(v, key) => (key === 'band' ? '' : format(v))}
                    title={(t) => formatDateTime(typeof t === 'number' ? t : Number(t), { second: '2-digit' })}
                  />
                )}
              />
              {model.band && (
                <Area
                  dataKey="band"
                  name={`${model.band.kind === 'forecast' ? 'Forecast' : 'Expected'} range${model.series.length > 1 ? ` (${model.band.label})` : ''}`}
                  type="monotone"
                  stroke={BAND}
                  strokeOpacity={0.35}
                  strokeWidth={1}
                  fill={BAND}
                  fillOpacity={0.14}
                  isAnimationActive={false}
                  connectNulls
                  activeDot={false}
                  tooltipType="none"
                />
              )}
              {model.band && (
                <Line
                  dataKey="expected"
                  name={model.band.kind === 'forecast' ? 'Forecast' : 'Expected'}
                  type="monotone"
                  stroke={BAND}
                  strokeWidth={1.25}
                  strokeDasharray="4 3"
                  dot={false}
                  isAnimationActive={false}
                  connectNulls
                />
              )}
              {model.series.map((s) => (
                <Line
                  key={s.key}
                  dataKey={s.dataKey}
                  name={s.label}
                  hide={hidden.has(s.key)}
                  type="linear"
                  stroke={lineColor(s.color)}
                  strokeWidth={model.bandSeries && model.bandSeries.key !== s.key ? 1 : 1.5}
                  strokeOpacity={model.bandSeries && model.bandSeries.key !== s.key ? 0.45 : 1}
                  dot={false}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              ))}
              {model.band?.kind === 'anomaly' && (
                <Line
                  dataKey="outside"
                  name="Outside the band"
                  stroke="transparent"
                  dot={{ r: 2.5, fill: ALERT, stroke: ALERT }}
                  activeDot={false}
                  isAnimationActive={false}
                  legendType="none"
                />
              )}
              {critical !== null && (
                <ReferenceLine
                  y={critical}
                  stroke={ALERT}
                  strokeDasharray="4 4"
                  label={{ value: `Alert ${format(critical)}`, position: alertOnTop ? 'insideBottomRight' : 'insideTopRight', fill: 'var(--color-rose-300)', fontSize: 11 }}
                />
              )}
              {warning !== null && (
                <ReferenceLine
                  y={warning}
                  stroke={WARN}
                  strokeDasharray="4 4"
                  label={{ value: `Warn ${format(warning)}`, position: alertOnTop ? 'insideTopRight' : 'insideBottomRight', fill: 'var(--color-amber-300)', fontSize: 11 }}
                />
              )}
              {forecastNow && (
                <ReferenceLine x={forecastNow} stroke="var(--color-zinc-600)" strokeDasharray="2 3" label={{ value: 'now', position: 'insideTopLeft', fill: 'var(--color-zinc-500)', fontSize: 11 }} />
              )}
              {markers?.map((m, i) =>
                m.at >= from && m.at <= to ? (
                  <ReferenceLine
                    key={`mk${i}`}
                    x={m.at}
                    stroke={m.color}
                    strokeOpacity={0.7}
                    strokeDasharray="2 3"
                    label={{ value: m.label, position: 'insideTopLeft', fill: 'var(--color-zinc-400)', fontSize: 11 }}
                  />
                ) : null,
              )}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
      {loading && (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center" style={{ height }}>
          <Spinner className="size-4 text-zinc-500" />
        </div>
      )}
      {showLegend && model && (
        <div className="mt-2 flex max-h-16 flex-wrap gap-x-3 gap-y-1 overflow-y-auto text-[11px]">
          {model.series.map((s) => {
            const off = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                title="Click to hide, ⌘/Alt-click to show only this series"
                onClick={(e) => toggle(s.key, e.metaKey || e.altKey || e.ctrlKey)}
                className={clsx('inline-flex max-w-64 cursor-pointer items-center gap-1.5', off ? 'text-zinc-600' : 'text-zinc-400 hover:text-zinc-200')}
              >
                <span className="size-2 shrink-0 rounded-sm" style={{ background: off ? 'var(--color-zinc-700)' : s.color }} />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
