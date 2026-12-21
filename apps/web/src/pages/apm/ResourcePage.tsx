import { clsx } from 'clsx';
import { AlertTriangle, FileText, Route, Timer, Waypoints } from 'lucide-react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import type { SpanSummaryRow } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink, Card } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useApmResource } from './api';
import { ChartCard, LatencyHistogram, RedCharts } from './charts';
import { setDurationFilter } from './query';
import { SpanTable } from './spans';
import {
  apdexClass,
  ApmNav,
  DurationBar,
  EnvSelect,
  errorRateClass,
  formatDur,
  formatErrorRate,
  formatRps,
  LATENCY_COLORS,
  searchQuery,
  serviceColor,
  ServiceChip,
  servicePath,
  ServiceSwatch,
  useApmLink,
  useParam,
} from './util';

export default function ResourcePage() {
  const { service = '' } = useParams();
  const [params] = useSearchParams();
  const resource = params.get('name') ?? '';
  useDocumentTitle(`${resource || 'Resource'} · ${service} · APM`);
  const range = useTimeRange('1h');
  const [env, setEnv] = useParam('env');
  const link = useApmLink();
  const navigate = useNavigate();
  const detail = useApmResource(service, { resource, from: range.from, to: range.to, env: env || null });
  const d = detail.data;
  const base = searchQuery([['service', service], ['resource_name', resource], env ? ['env', env] : null]);

  return (
    <>
      <PageHeader
        back={{ to: link(servicePath(service), { env: env || null }), label: service }}
        icon={<Route />}
        title={<span title={resource}>{resource || 'Resource'}</span>}
        meta={
          <>
            <ServiceChip service={service} to={link(servicePath(service), { env: env || null })} className="text-zinc-300" />
            {d && <span>{formatCompact(d.sampledRequests)} sampled requests</span>}
          </>
        }
        actions={
          <>
            <EnvSelect value={env} onChange={setEnv} />
            <ButtonLink size="sm" icon={<Waypoints />} to={link('/apm/traces', { q: base })}>
              Traces
            </ButtonLink>
            <ButtonLink size="sm" icon={<FileText />} to={link('/logs', { q: searchQuery([['service', service], env ? ['env', env] : null]) })}>
              Logs
            </ButtonLink>
            <TimeRangePicker value={range} />
          </>
        }
      />
      <ApmNav />
      {!resource ? (
        <EmptyState icon={<Route />} title="No resource selected" description="Pick a resource from the service page." />
      ) : detail.isLoading ? (
        <LoadingState />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : d ? (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Requests" value={formatCompact(d.totals.requests)} sub={formatRps(d.totals.rps)} />
            <Stat
              label="Error rate"
              value={formatErrorRate(d.totals.errorRate)}
              tone={d.totals.errorRate >= 5 ? 'rose' : d.totals.errorRate >= 1 ? 'amber' : 'neutral'}
              sub={`${formatCompact(d.totals.errors)} errors`}
            />
            <Stat label="p50 latency" value={formatDur(d.totals.p50)} sub={`avg ${formatDur(d.totals.avgMs)}`} />
            <Stat label="p95 latency" value={formatDur(d.totals.p95)} sub={`p90 ${formatDur(d.totals.p90)}`} />
            <Stat label="p99 latency" value={formatDur(d.totals.p99)} sub={`max ${formatDur(d.totals.maxMs)}`} />
            <Stat
              label="Apdex"
              value={<span className={apdexClass(d.totals.apdex)}>{d.totals.apdex === null ? '—' : d.totals.apdex.toFixed(2)}</span>}
              sub={`T = ${d.apdexT} ms`}
            />
          </div>
          <RedCharts series={d.series} totals={d.totals} from={range.from} to={range.to} onZoom={range.setAbsolute} syncId={`res-${service}`} />
          <div className="mt-4 space-y-4">
            <ChartCard title="Latency distribution" value="Drag across buckets to see the requests in that latency band">
              <LatencyHistogram
                buckets={d.latency}
                height={200}
                percentiles={[
                  { label: 'p50', value: d.totals.p50, color: LATENCY_COLORS.p50 },
                  { label: 'p95', value: d.totals.p95, color: LATENCY_COLORS.p95 },
                  { label: 'p99', value: d.totals.p99, color: LATENCY_COLORS.p99 },
                ]}
                onSelect={(lo, hi) => navigate(link('/apm/traces', { q: setDurationFilter(base, lo, hi) }))}
              />
            </ChartCard>
            <Card className="min-w-0">
              <div className="border-b border-zinc-800/80 px-4 py-3">
                <div className="text-[13px] font-medium text-zinc-200">Span summary</div>
                <div className="text-xs text-zinc-500">
                  What a request to this resource does, from {formatCompact(d.sampledRequests)} sampled traces
                </div>
              </div>
              <SpanSummary rows={d.spanSummary} />
            </Card>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 2xl:grid-cols-2">
            <Card className="min-w-0">
              <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
                <Timer className="size-4 text-zinc-500" />
                <span className="text-[13px] font-medium text-zinc-200">Slowest requests</span>
              </div>
              <SpanTable
                spans={d.slowest}
                compact
                showService={false}
                empty={<EmptyState compact title="No sampled requests" description="Spans for this resource may have aged out of span retention." />}
              />
            </Card>
            <Card className="min-w-0">
              <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
                <AlertTriangle className="size-4 text-rose-400/80" />
                <span className="text-[13px] font-medium text-zinc-200">Recent errors</span>
              </div>
              <SpanTable spans={d.errors} compact showService={false} empty={<EmptyState compact title="No errors" description="No failed requests in this time range." />} />
            </Card>
          </div>
        </>
      ) : null}
    </>
  );
}

function SpanSummary({ rows }: { rows: SpanSummaryRow[] }) {
  if (!rows.length) return <EmptyState compact title="No sampled traces" description="No spans were retained for this resource in the selected time range." />;
  return (
    <Table>
      <THead>
        <TH>Service</TH>
        <TH>Resource</TH>
        <TH className="text-right">Avg spans / req</TH>
        <TH className="text-right">Avg duration</TH>
        <TH className="text-right">Errors</TH>
        <TH className="w-56">% exec time</TH>
      </THead>
      <tbody>
        {rows.map((r) => (
          <TR key={`${r.service}:${r.name}`}>
            <TD className="max-w-40">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-zinc-300">
                <ServiceSwatch service={r.service} />
                <span className="truncate">{r.service}</span>
              </span>
            </TD>
            <TD className="max-w-[28rem]">
              <div className="truncate text-zinc-100" title={r.name}>
                {r.name}
              </div>
              <div className="text-[11px] text-zinc-500">in {r.presence.toFixed(0)}% of requests</div>
            </TD>
            <TD className="tabular text-right text-zinc-300">{r.avgSpans.toFixed(r.avgSpans >= 10 ? 0 : 1)}</TD>
            <TD className="tabular text-right text-zinc-300">{formatDur(r.avgMs)}</TD>
            <TD className={clsx('tabular text-right', r.errors ? errorRateClass(100) : 'text-zinc-500')}>{formatCompact(r.errors)}</TD>
            <TD>
              <DurationBar value={r.execShare} max={100} color={serviceColor(r.service)} label={`${r.execShare.toFixed(1)}%`} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
