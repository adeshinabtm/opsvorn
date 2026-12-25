import { clsx } from 'clsx';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { LatencyBucket, RedSeries, RedTotals } from '@shared/apm';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart, type TimeseriesMarker, type TimeseriesSeries } from '../../components/timeseries';
import { Card } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatCompact, formatInterval, countOf } from '../../lib/format';
import { ERROR_COLOR, formatCount, formatDur, formatDurTick, formatErrorRate, formatRps, LATENCY_COLORS, STATUS_CLASS_COLORS } from './util';

/** Width of an element, kept up to date with a ResizeObserver. */
export function useElementWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

export function ChartCard({
  title,
  value,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  value?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={clsx('flex min-w-0 flex-col p-4', className)}>
      <div className="mb-3 flex min-h-7 items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-zinc-200">{title}</div>
          {value && <div className="mt-0.5 truncate text-xs text-zinc-500">{value}</div>}
        </div>
        {actions}
      </div>
      {children}
    </Card>
  );
}

const STATUS_LABELS = { '2xx': '2xx', '3xx': '3xx', '4xx': '4xx', '5xx': '5xx', other: 'Non-HTTP' } as const;

/** Requests (stacked by HTTP status class), errors and latency percentiles, zoomable and synced. */
export function RedCharts({
  series,
  totals,
  from,
  to,
  onZoom,
  markers,
  syncId = 'apm-red',
  height = 190,
}: {
  series: RedSeries;
  totals: RedTotals;
  from: number;
  to: number;
  onZoom?: (from: number, to: number) => void;
  markers?: TimeseriesMarker[];
  syncId?: string;
  height?: number;
}) {
  const [errorMode, setErrorMode] = useState<'count' | 'rate'>('count');
  const requestSeries = useMemo<TimeseriesSeries[]>(() => {
    const classes = (Object.keys(STATUS_LABELS) as Array<keyof typeof STATUS_LABELS>).filter((k) => series.status[k].some((p) => (p[1] ?? 0) > 0));
    if (!classes.length) return [{ key: 'requests', label: 'Requests', points: series.requests, color: STATUS_CLASS_COLORS.other }];
    return classes.map((k) => ({ key: k, label: classes.length === 1 && k === 'other' ? 'Requests' : STATUS_LABELS[k], points: series.status[k], color: STATUS_CLASS_COLORS[k] }));
  }, [series]);
  const errorSeries = useMemo<TimeseriesSeries[]>(
    () => [
      errorMode === 'count'
        ? { key: 'errors', label: 'Errors', points: series.errors, color: ERROR_COLOR }
        : { key: 'rate', label: 'Error rate', points: series.errorRate, color: ERROR_COLOR },
    ],
    [series, errorMode],
  );
  const latencySeries = useMemo<TimeseriesSeries[]>(
    () => [
      { key: 'p50', label: 'p50', points: series.p50, color: LATENCY_COLORS.p50 },
      { key: 'p95', label: 'p95', points: series.p95, color: LATENCY_COLORS.p95 },
      { key: 'p99', label: 'p99', points: series.p99, color: LATENCY_COLORS.p99 },
    ],
    [series],
  );
  const per = formatInterval(Math.max(1, Math.round(series.step / 1000)));
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <ChartCard title="Requests" value={`${formatCompact(totals.requests)} total · ${formatRps(totals.rps)} · per ${per}`}>
        <TimeseriesChart series={requestSeries} type="bars" stacked from={from} to={to} onZoom={onZoom} markers={markers} syncId={syncId} height={height} format={formatCount} />
      </ChartCard>
      <ChartCard
        title="Errors"
        value={`${countOf(totals.errors, 'error')} · ${formatErrorRate(totals.errorRate)}`}
        actions={
          <SegmentedControl
            size="sm"
            value={errorMode}
            onChange={setErrorMode}
            options={[
              { value: 'count', label: 'Count' },
              { value: 'rate', label: 'Rate' },
            ]}
          />
        }
      >
        <TimeseriesChart
          series={errorSeries}
          type={errorMode === 'count' ? 'bars' : 'area'}
          from={from}
          to={to}
          onZoom={onZoom}
          markers={markers}
          syncId={syncId}
          height={height}
          format={errorMode === 'rate' ? (v) => `${formatCompact(v)}%` : formatCount}
        />
      </ChartCard>
      <ChartCard title="Latency" value={`p50 ${formatDur(totals.p50)} · p95 ${formatDur(totals.p95)} · p99 ${formatDur(totals.p99)}`}>
        <TimeseriesChart series={latencySeries} from={from} to={to} onZoom={onZoom} markers={markers} syncId={syncId} height={height} format={formatDurTick} legend="always" />
      </ChartCard>
    </div>
  );
}

/** Position of `ms` on a histogram whose buckets are drawn with equal widths (log-interpolated inside a bucket). */
function bucketPosition(buckets: LatencyBucket[], ms: number): number | null {
  if (!buckets.length) return null;
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    if (ms < b.toMs || i === buckets.length - 1) {
      if (ms <= b.fromMs) return i;
      const span = Math.log(Math.max(b.toMs, b.fromMs + 1e-9) / Math.max(b.fromMs, 1e-9));
      const frac = span > 0 ? Math.log(ms / Math.max(b.fromMs, 1e-9)) / span : 0;
      return i + Math.min(1, Math.max(0, frac));
    }
  }
  return buckets.length;
}

/**
 * Latency distribution: log-scale buckets drawn with equal widths, percentile markers, and a
 * drag-selectable latency band (e.g. to open the traces in that band).
 */
export function LatencyHistogram({
  buckets,
  percentiles,
  onSelect,
  height = 200,
}: {
  buckets: LatencyBucket[];
  percentiles: Array<{ label: string; value: number | null; color: string }>;
  onSelect?: (fromMs: number, toMs: number) => void;
  height?: number;
}) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const pad = { l: 44, r: 8, t: 8, b: 22 };
  const innerW = Math.max(0, width - pad.l - pad.r);
  const innerH = height - pad.t - pad.b;
  const max = Math.max(1, ...buckets.map((b) => b.count));
  const bw = buckets.length ? innerW / buckets.length : 0;
  const total = buckets.reduce((a, b) => a + b.count, 0);
  const labelEvery = Math.max(1, Math.ceil(buckets.length / Math.max(1, Math.floor(innerW / 64))));
  const indexAt = (clientX: number, el: SVGSVGElement) => {
    const x = clientX - el.getBoundingClientRect().left - pad.l;
    return Math.max(0, Math.min(buckets.length - 1, Math.floor(x / Math.max(bw, 1))));
  };
  const sel = drag ? [Math.min(drag.a, drag.b), Math.max(drag.a, drag.b)] : null;
  const yTicks = [0, 0.5, 1].map((f) => Math.round(max * f));

  if (!buckets.length || total === 0) {
    return <div className="flex items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500" style={{ height }}>No requests in this time range</div>;
  }
  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          className={clsx(onSelect && 'cursor-crosshair')}
          onMouseDown={(e) => onSelect && setDrag({ a: indexAt(e.clientX, e.currentTarget), b: indexAt(e.clientX, e.currentTarget) })}
          onMouseMove={(e) => {
            const i = indexAt(e.clientX, e.currentTarget);
            setHover(i);
            if (drag && i !== drag.b) setDrag({ a: drag.a, b: i });
          }}
          onMouseUp={() => {
            if (drag && sel && onSelect) onSelect(buckets[sel[0]!]!.fromMs, buckets[sel[1]!]!.toMs);
            setDrag(null);
          }}
          onMouseLeave={() => {
            setDrag(null);
            setHover(null);
          }}
        >
          {yTicks.map((v, i) => {
            const y = pad.t + innerH - (v / max) * innerH;
            return (
              <g key={i}>
                <line x1={pad.l} x2={pad.l + innerW} y1={y} y2={y} stroke="var(--color-zinc-800)" strokeDasharray={i === 0 ? undefined : '3 3'} />
                <text x={pad.l - 6} y={y + 3} textAnchor="end" fontSize={10} fill="var(--color-zinc-500)">
                  {formatCompact(v)}
                </text>
              </g>
            );
          })}
          {sel && <rect x={pad.l + sel[0]! * bw} y={pad.t} width={(sel[1]! - sel[0]! + 1) * bw} height={innerH} fill="#818cf8" fillOpacity={0.12} stroke="#818cf8" strokeOpacity={0.5} />}
          {buckets.map((b, i) => {
            const h = b.count > 0 ? Math.max(1.5, (b.count / max) * innerH) : 0;
            const inSel = sel && i >= sel[0]! && i <= sel[1]!;
            return (
              <rect
                key={i}
                x={pad.l + i * bw + Math.min(1, bw * 0.1)}
                y={pad.t + innerH - h}
                width={Math.max(1, bw - Math.min(2, bw * 0.2))}
                height={h}
                rx={1.5}
                fill={inSel || hover === i ? '#a5b4fc' : '#6366f1'}
                fillOpacity={inSel || hover === i ? 0.95 : 0.75}
              />
            );
          })}
          {buckets.map((b, i) =>
            i % labelEvery === 0 ? (
              <text key={`l${i}`} x={pad.l + i * bw} y={height - 6} fontSize={10} fill="var(--color-zinc-500)" textAnchor={i === 0 ? 'start' : 'middle'}>
                {formatDur(b.fromMs)}
              </text>
            ) : null,
          )}
          {percentiles.map((p, idx) => {
            if (p.value === null) return null;
            const pos = bucketPosition(buckets, p.value);
            if (pos === null) return null;
            const x = pad.l + pos * bw;
            const flip = x > pad.l + innerW - 90;
            return (
              <g key={p.label}>
                <line x1={x} x2={x} y1={pad.t} y2={pad.t + innerH} stroke={p.color} strokeDasharray="3 3" />
                <text
                  x={flip ? x - 4 : x + 4}
                  y={pad.t + 10 + idx * 13}
                  fontSize={10}
                  fontWeight={500}
                  fill={inkColor(p.color)}
                  textAnchor={flip ? 'end' : 'start'}
                  stroke="var(--color-zinc-900)"
                  strokeWidth={3}
                  paintOrder="stroke"
                >
                  {p.label} {formatDur(p.value)}
                </text>
              </g>
            );
          })}
        </svg>
      )}
      {hover !== null && !drag && buckets[hover] && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-md border border-zinc-700/80 bg-zinc-900/95 px-2 py-1 text-[11px] whitespace-nowrap text-zinc-300 shadow-xl"
          style={{ left: Math.min(Math.max(0, pad.l + hover * bw - 40), Math.max(0, width - 170)) }}
        >
          <span className="tabular">
            {formatDur(buckets[hover]!.fromMs)} – {formatDur(buckets[hover]!.toMs)}
          </span>
          <span className="ml-2 text-zinc-500">
            {formatCompact(buckets[hover]!.count)} req · {((buckets[hover]!.count / total) * 100).toFixed(1)}%
          </span>
        </div>
      )}
    </div>
  );
}
