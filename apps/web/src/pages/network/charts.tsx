import { ChartLine } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatTagValue } from '@shared/metrics-query';
import { ErrorState } from '../../components/data';
import type { TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesMarker, type TimeseriesThreshold, type TimeseriesType } from '../../components/timeseries';
import { Card } from '../../components/ui';
import { useMetricQuery } from '../metrics/api';

/** SNMP polls run every minute by default (10s at the fastest): finer buckets would only show gaps. */
const MIN_STEP_MS = 30_000;

export interface NetChartQuery {
  name: string;
  query: string;
  label: string;
  color?: string;
}

/** `{device:core-sw-1,if_index:3}` with values quoted when needed. */
export function tagFilter(tags: Record<string, string>): string {
  return `{${Object.entries(tags)
    .map(([k, v]) => `${k}:${formatTagValue(v)}`)
    .join(',')}}`;
}

function explorerHref(queries: NetChartQuery[], range: TimeRangeState, type: TimeseriesType): string {
  const p = new URLSearchParams();
  for (const q of queries) p.append('q', queries.length === 1 ? q.query : `${q.name}=${q.query}`);
  if (type !== 'line') p.set('viz', type);
  if (range.preset) p.set('t', range.preset);
  else {
    p.set('from', String(Math.round(range.from)));
    p.set('to', String(Math.round(range.to)));
  }
  return `/metrics?${p}`;
}

export function MetricChart({
  queries,
  range,
  format,
  type = 'line',
  stacked = false,
  height = 180,
  yMax,
  thresholds,
  markers,
  emptyLabel,
  syncId,
}: {
  queries: NetChartQuery[];
  range: TimeRangeState;
  format: (v: number) => string;
  type?: TimeseriesType;
  stacked?: boolean;
  height?: number;
  yMax?: number;
  thresholds?: TimeseriesThreshold[];
  markers?: TimeseriesMarker[];
  emptyLabel?: ReactNode;
  syncId?: string;
}) {
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo(
    () => ({ queries: Object.fromEntries(queries.map((q) => [q.name, q.query])), from: range.from, to: range.to, step }),
    [queries, range.from, range.to, step],
  );
  const result = useMetricQuery(request);
  const series = useMemo(
    () =>
      (result.data?.series ?? [])
        .filter((s) => !s.band && s.points.some((p) => p[1] !== null))
        .map((s) => {
          const q = queries.find((x) => x.name === s.query);
          const group = Object.values(s.group).join(' · ');
          return { key: s.id, label: group ? `${q?.label ?? s.label} ${group}` : (q?.label ?? s.label), points: s.points, color: group ? undefined : q?.color };
        }),
    [result.data, queries],
  );
  if (result.error && !result.data) return <ErrorState error={result.error} onRetry={() => void result.refetch()} />;
  return (
    <TimeseriesChart
      series={series}
      type={type}
      stacked={stacked}
      height={height}
      from={range.from}
      to={range.to}
      format={format}
      onZoom={range.setAbsolute}
      yMin={0}
      yMax={yMax}
      thresholds={thresholds}
      markers={markers}
      loading={result.isLoading}
      emptyLabel={emptyLabel ?? 'No data in this time range'}
      syncId={syncId}
    />
  );
}

export function MetricChartCard({ title, icon, hint, ...chart }: Parameters<typeof MetricChart>[0] & { title: string; icon: ReactNode; hint?: string }) {
  return (
    <Card className="min-w-0">
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <h3 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-zinc-100" title={hint}>
          <span className="text-zinc-500 [&_svg]:size-4">{icon}</span>
          <span className="truncate">{title}</span>
        </h3>
        <Link
          to={explorerHref(chart.queries, chart.range, chart.type ?? 'line')}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
        >
          <ChartLine className="size-3" /> Metrics
        </Link>
      </div>
      <div className="px-2 pt-1 pb-2">
        <MetricChart {...chart} />
      </div>
    </Card>
  );
}
