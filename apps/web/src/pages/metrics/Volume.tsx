// Metrics volume (/metrics/volume): how many series Opsvorn stores and which metrics drive cardinality.
import { Activity, BarChart3, Layers } from 'lucide-react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Card, CardHeader } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMetricVolume } from './api';
import { MetricsHeader, MetricTypeBadge } from './parts';

export default function Volume() {
  useDocumentTitle('Metrics volume');
  const volume = useMetricVolume();
  const navigate = useNavigate();
  const v = volume.data;
  const max = Math.max(1, ...(v?.top.map((m) => m.series) ?? []));

  return (
    <>
      <MetricsHeader tab="volume" description="Series cardinality per metric. Every distinct combination of metric name and tags is one series; high-cardinality tags (request ids, user ids) multiply storage and slow queries." />
      {volume.error && !v ? (
        <Card>
          <ErrorState error={volume.error} onRetry={() => void volume.refetch()} />
        </Card>
      ) : !v ? (
        <Card>
          <LoadingState />
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Stat label="Metrics" value={formatNumber(v.metrics)} icon={<BarChart3 />} sub="Distinct metric names" />
            <Stat label="Series" value={formatNumber(v.totalSeries)} icon={<Layers />} sub="Stored metric + tag combinations" />
            <Stat
              label="Active series"
              value={formatNumber(v.activeSeries)}
              icon={<Activity />}
              tone="accent"
              sub={v.totalSeries ? `${Math.round((v.activeSeries / v.totalSeries) * 100)}% reported in the last hour` : 'Reported in the last hour'}
            />
          </div>
          <Card>
            <CardHeader title="Top metrics by cardinality" description="Click a metric to see its tags and edit its metadata." />
            {v.top.length === 0 ? (
              <EmptyState compact icon={<Layers />} title="No metrics yet" description="Once metrics arrive, the metrics with the most series show up here." />
            ) : (
              <Table>
                <THead>
                  <TH>Metric</TH>
                  <TH>Type</TH>
                  <TH className="w-[32%]">Series</TH>
                  <TH className="text-right">Active</TH>
                  <TH className="text-right">Hosts</TH>
                  <TH>Highest-cardinality tag</TH>
                </THead>
                <tbody>
                  {v.top.map((m) => (
                    <TR key={m.name} onClick={() => navigate(`/metrics/summary?metric=${encodeURIComponent(m.name)}`)}>
                      <TD className="max-w-[24rem] truncate font-mono text-xs text-zinc-100">{m.name}</TD>
                      <TD>
                        <MetricTypeBadge type={m.type} />
                      </TD>
                      <TD>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800/80">
                            <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${Math.max(1.5, (m.series / max) * 100)}%` }} />
                          </div>
                          <span className="tabular w-14 text-right font-mono text-xs text-zinc-200">{formatNumber(m.series)}</span>
                        </div>
                      </TD>
                      <TD className="tabular text-right font-mono text-xs text-zinc-400">{formatNumber(m.activeSeries)}</TD>
                      <TD className="tabular text-right font-mono text-xs text-zinc-400">{formatNumber(m.hosts)}</TD>
                      <TD className="text-xs">
                        {m.topTag ? (
                          <span className="font-mono text-zinc-300">
                            {m.topTag.key} <span className="text-zinc-500">· {formatNumber(m.topTag.distinct)} {m.topTag.distinct === 1 ? 'value' : 'values'}</span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">no tags</span>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
