import { useMemo } from 'react';
import type { MetricQueryRequest } from '@shared/metrics';
import { formatTagValue } from '@shared/metrics-query';
import { ErrorState } from '../../components/data';
import type { TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesThreshold } from '../../components/timeseries';
import { useMetricQuery } from '../metrics/api';

const MIN_STEP_MS = 60_000;

export interface GpuChartQuery {
  name: string;
  query: string;
  /** Series label; grouped queries label each series by its group values instead. */
  label: string;
  color?: string;
}

export const tagFilter = (tags: Record<string, string>) =>
  `{${
    Object.entries(tags)
      .map(([k, v]) => `${k}:${formatTagValue(v)}`)
      .join(',') || '*'
  }}`;

/** A metric chart card for GPU and model-serving gauges. */
export function GpuChart({
  title,
  queries,
  range,
  format,
  yMax,
  thresholds,
  height = 170,
  syncId = 'gpu',
}: {
  title: string;
  queries: GpuChartQuery[];
  range: TimeRangeState;
  format: (v: number) => string;
  yMax?: number;
  thresholds?: TimeseriesThreshold[];
  height?: number;
  syncId?: string;
}) {
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(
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
          const grouped = Object.keys(s.group).length > 0;
          return { key: s.id, label: grouped ? Object.values(s.group).join(' · ') : (q?.label ?? s.label), points: s.points, color: grouped ? undefined : q?.color };
        }),
    [result.data, queries],
  );
  return (
    <div className="min-w-0 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
      <div className="mb-2 text-[13px] font-medium text-zinc-200">{title}</div>
      {result.error ? (
        <ErrorState error={result.error} />
      ) : (
        <TimeseriesChart
          series={series}
          from={range.from}
          to={range.to}
          height={height}
          format={format}
          loading={result.isLoading}
          yMin={0}
          yMax={yMax}
          thresholds={thresholds}
          onZoom={range.setAbsolute}
          syncId={syncId}
        />
      )}
    </div>
  );
}
