import type { AwsNamespaceSummary } from '@shared/aws';
import { ArrowUpRight, ChartLine, ListTree, Rocket } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../../../components/data';
import { SearchInput } from '../../../../components/form';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../../../components/timerange';
import { TimeseriesChart } from '../../../../components/timeseries';
import { ButtonLink, Card } from '../../../../components/ui';
import { formatCompact, pluralize } from '../../../../lib/format';
import { useMetricQuery } from '../../../metrics/api';
import { commonUnit, useChartScale } from '../../../metrics/parts';
import { explorerLink } from '../../../metrics/state';
import { useAwsNamespaces } from './api';
import { AWS_BASE } from './parts';

/** CloudWatch metrics in Opsvorn, by namespace, with a sample chart each. */
export default function Namespaces() {
  const range = useTimeRange('1h');
  const query = useAwsNamespaces(range.from, range.to);
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = query.data?.namespaces ?? [];
    return needle ? list.filter((n) => `${n.namespace} ${n.label} ${n.prefix}`.toLowerCase().includes(needle)) : list;
  }, [query.data, q]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">CloudWatch namespaces</h3>
          <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-zinc-500">
            Metrics from metric streams and polling, grouped by AWS service and named with the compatible <code className="text-zinc-400">aws.*</code> convention (<code className="text-zinc-400">aws.ec2.cpuutilization</code>,{' '}
            <code className="text-zinc-400">aws.sqs.approximate_number_of_messages_visible</code>), tagged with the account, region, dimensions and resource tags.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={q} onChange={setQ} placeholder="Filter namespaces" className="sm:w-52" />
          <TimeRangePicker value={range} />
        </div>
      </div>
      {query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <LoadingState />
      ) : !query.data.namespaces.length ? (
        <Card>
          <EmptyState
            icon={<ChartLine />}
            title="No CloudWatch metrics in this time range"
            description="Deploy the stack with a metric stream, or add a polling role, and namespaces appear here within a few minutes."
            action={
              <ButtonLink to={`${AWS_BASE}/setup`} variant="primary" size="sm" icon={<Rocket />}>
                Set up AWS
              </ButtonLink>
            }
          />
        </Card>
      ) : !shown.length ? (
        <Card>
          <EmptyState compact icon={<ListTree />} title="No namespace matches" description={`Nothing matches “${q}”.`} />
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
          {shown.map((n) => (
            <NamespaceCard key={n.namespace} ns={n} range={range} />
          ))}
        </div>
      )}
    </div>
  );
}

function NamespaceCard({ ns, range }: { ns: AwsNamespaceSummary; range: TimeRangeState }) {
  const [ref, visible] = useInView<HTMLDivElement>();
  const timeParams: Record<string, string> = range.preset ? { t: range.preset } : { from: String(range.from), to: String(range.to) };
  const explore = explorerLink(ns.sample?.query ?? `avg:${ns.prefix}.*{*}`, timeParams);
  return (
    <Card className="flex min-w-0 flex-col">
      <div className="flex items-start justify-between gap-3 px-4 pt-3.5">
        <div className="min-w-0">
          <h4 className="truncate text-[13px] font-semibold text-zinc-100">{ns.label}</h4>
          <div className="truncate font-mono text-[11px] text-zinc-500">{ns.namespace}</div>
        </div>
        <RelativeTime value={ns.lastSeenAt} className="shrink-0 text-[11px] text-zinc-500" />
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 px-4">
        <Figure label="Metrics" value={ns.metrics} />
        <Figure label="Series" value={ns.series} />
        <Figure label="Resources" value={ns.resources} />
      </div>
      <div ref={ref} className="mt-3 min-h-[148px] px-2">
        {ns.sample ? (
          <>
            <div className="truncate px-2 text-[11px] font-medium text-zinc-400" title={ns.sample.query}>
              {ns.sample.title}
            </div>
            {visible ? <SampleChart query={ns.sample.query} range={range} /> : <div className="h-[128px]" />}
          </>
        ) : (
          <div className="flex h-[148px] items-center justify-center text-xs text-zinc-600">No sample chart for this namespace</div>
        )}
      </div>
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-zinc-800/70 px-4 py-2">
        <Link to={`/metrics/summary?q=${encodeURIComponent(`${ns.prefix}.`)}`} className="text-[11px] text-zinc-500 hover:text-zinc-200">
          {pluralize(ns.metrics, 'metric')} under <span className="font-mono">{ns.prefix}.*</span>
        </Link>
        <Link to={explore} className="inline-flex items-center gap-1 text-[11px] font-medium text-accent-300 hover:text-accent-200">
          Open in explorer
          <ArrowUpRight className="size-3" />
        </Link>
      </div>
    </Card>
  );
}

function SampleChart({ query, range }: { query: string; range: TimeRangeState }) {
  const result = useMetricQuery({ query, from: range.from, to: range.to, maxSeries: 8 });
  const raw = useMemo(() => (result.data?.series ?? []).map((s) => ({ key: s.id, label: s.label, points: s.points })), [result.data]);
  const scaled = useChartScale(raw, commonUnit(result.data?.series ?? []));
  if (result.error && !result.data) return <div className="flex h-[128px] items-center justify-center px-4 text-center text-[11px] text-rose-300">Could not load the chart</div>;
  return (
    <TimeseriesChart
      series={scaled.series}
      height={128}
      from={range.from}
      to={range.to}
      format={scaled.format}
      legend="none"
      loading={result.isLoading}
      emptyLabel="No data in this range"
    />
  );
}

function Figure({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-2.5 py-1.5">
      <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular text-sm font-semibold text-zinc-100">{formatCompact(value)}</div>
    </div>
  );
}

/** True once the element has scrolled near the viewport (charts load lazily). */
function useInView<T extends Element>() {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setVisible(true);
    }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);
  return [ref, visible] as const;
}
