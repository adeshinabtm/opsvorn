import { clsx } from 'clsx';
import { Bug, Cpu, FileText, ListTree, PlugZap, Rocket, Server, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { serviceLabel, type ApmDependency, type ApmResourceRow, type ApmServiceDetail } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import type { TimeseriesMarker } from '../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatCompact, relativeTime, countOf, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { ApiError } from '../../lib/api';
import { eventMarkers, thinMarkerLabels, useChangeEvents } from '../events/api';
import { DeploymentsTab } from '../insights/Deployments';
import { OwnershipStrip } from '../insights/ownership';
import { ServiceInsightsStrip } from '../insights/ServiceStrip';
import { ServiceProfilesButton } from '../profiling/links';
import { useApmHosts, useApmService, useSpanSearch } from './api';
import { RedCharts } from './charts';
import { IssueTable } from './issues';
import { RuntimeTab } from './runtime';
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
  searchQuery,
  serviceColor,
  servicePath,
  ServiceSwatch,
  ServiceTypeIcon,
  SortTH,
  sortRows,
  Sparkline,
  TYPE_LABELS,
  typeIcon,
  useApmLink,
  useParam,
  type SortState,
} from './util';

type Tab = 'resources' | 'dependencies' | 'errors' | 'traces' | 'hosts' | 'deployments' | 'runtime';

/** Deploy markers: versions first seen inside the range (the oldest version is not a deploy). */
export function deployMarkers(versions: ApmServiceDetail['versions'], from: number): TimeseriesMarker[] {
  const sorted = [...versions].sort((a, b) => a.firstSeen - b.firstSeen);
  return sorted.filter((v, i) => i > 0 && v.firstSeen > from).map((v) => ({ at: v.firstSeen, label: v.version, color: '#a78bfa' }));
}

export default function ServicePage() {
  const { service = '' } = useParams();
  useDocumentTitle(`${serviceLabel(service)} · APM`);
  const range = useTimeRange('1h');
  const [env, setEnv] = useParam('env');
  const [version, setVersion] = useParam('version');
  const [tab, setTab] = useParam('tab', 'resources');
  const detail = useApmService(service, { from: range.from, to: range.to, env: env || null, version: version || null });
  const link = useApmLink();
  const d = detail.data;
  const Icon = typeIcon(d?.type);
  const changes = useChangeEvents({ from: range.from, to: range.to, service, env: env || null });
  const markers = useMemo(() => {
    const deploys = d ? deployMarkers(d.versions, range.from) : [];
    // Deployment events for versions APM already marks would draw twice.
    const known = new Set(deploys.map((m) => m.label));
    const events = eventMarkers((changes.data ?? []).filter((e) => !(e.kind === 'deployment' && e.version && known.has(e.version))));
    // Three charts share a row on wide screens.
    return thinMarkerLabels([...deploys, ...events].sort((a, b) => a.at - b.at), range.from, range.to, 320);
  }, [d, range.from, range.to, changes.data]);
  const traceQuery = searchQuery([['service', service], env ? ['env', env] : null, version ? ['version', version] : null]);

  return (
    <>
      <ApmNav />
      <PageHeader
        back={{ to: link('/apm', { env: env || null }), label: 'Services' }}
        icon={<Icon />}
        title={
          <span className="flex items-center gap-2.5">
            <ServiceSwatch service={service} className="size-3" />
            {serviceLabel(service)}
          </span>
        }
        meta={
          d && (
            <>
              <Badge tone="neutral" icon={<ServiceTypeIcon type={d.type} />}>
                {TYPE_LABELS[d.type]}
              </Badge>
              {d.inferred && <Badge tone="slate">Inferred from client spans</Badge>}
              {d.language && <span>{d.language}</span>}
              {d.lastSeen && <span>Last seen {relativeTime(d.lastSeen)}</span>}
            </>
          )
        }
        actions={
          <>
            <EnvSelect value={env} onChange={setEnv} envs={d?.envs} />
            {d && d.versions.length > 0 && (
              <Select
                inputSize="sm"
                className="w-40"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                aria-label="Version"
                options={[{ value: '', label: 'All versions' }, ...d.versions.map((v) => ({ value: v.version, label: `version:${v.version}` }))]}
              />
            )}
            <ButtonLink size="sm" icon={<Waypoints />} to={link('/apm/traces', { q: traceQuery })}>
              Traces
            </ButtonLink>
            <ButtonLink size="sm" icon={<FileText />} to={link('/logs', { q: searchQuery([['service', service], env ? ['env', env] : null]) })}>
              Logs
            </ButtonLink>
            <ServiceProfilesButton service={service} env={env} version={version} range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      {detail.isLoading ? (
        <LoadingState />
      ) : detail.error instanceof ApiError && detail.error.status === 404 ? (
        <EmptyState
          icon={<Waypoints />}
          title={`No traces from ${serviceLabel(service)}`}
          description="Its logs and metrics may still be here. Send traces to see requests, errors and latency."
          action={
            <ButtonLink to="/data-sources" variant="primary" icon={<PlugZap />}>
              Send traces
            </ButtonLink>
          }
        />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : d ? (
        <>
          <div className="mb-4 flex flex-col gap-3 empty:hidden">
            <OwnershipStrip service={service} />
            <ServiceInsightsStrip service={service} env={env} from={range.from} to={range.to} />
          </div>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Requests" value={formatCompact(d.totals.requests)} sub={formatRps(d.totals.rps)} />
            <Stat
              label="Error rate"
              value={formatErrorRate(d.totals.errorRate)}
              tone={d.totals.errorRate >= 5 ? 'rose' : d.totals.errorRate >= 1 ? 'amber' : 'neutral'}
              sub={countOf(d.totals.errors, 'error')}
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
          <RedCharts series={d.series} totals={d.totals} from={range.from} to={range.to} onZoom={range.setAbsolute} markers={markers} syncId={`svc-${service}`} />
          <Tabs<Tab>
            className="mt-6"
            value={tab as Tab}
            onChange={(t) => setTab(t)}
            tabs={[
              { value: 'resources', label: 'Resources', count: d.resources.length, icon: <ListTree /> },
              { value: 'dependencies', label: 'Dependencies', count: d.downstream.length + d.upstream.length, icon: <Waypoints /> },
              { value: 'errors', label: 'Errors', count: d.errors.length, icon: <Bug /> },
              { value: 'traces', label: 'Traces', icon: <Waypoints /> },
              { value: 'hosts', label: 'Hosts', icon: <Server /> },
              { value: 'deployments', label: 'Deployments', count: d.versions.length, icon: <Rocket /> },
              { value: 'runtime', label: 'Runtime', icon: <Cpu /> },
            ]}
          />
          <div className="mt-4">
            {tab === 'resources' && <ResourcesTab detail={d} env={env} />}
            {tab === 'dependencies' && <DependenciesTab detail={d} env={env} />}
            {tab === 'errors' && (
              <Card>
                {d.errors.length ? (
                  <>
                    <IssueTable issues={d.errors} showService={false} showStatus />
                    <div className="border-t border-zinc-800/80 px-4 py-2.5 text-right">
                      <Link to={link('/apm/errors', { service, env: env || null })} className="text-xs text-accent-300 hover:underline">
                        Open in Error Tracking →
                      </Link>
                    </div>
                  </>
                ) : (
                  <EmptyState compact icon={<Bug />} title="No errors" description="No error issues for this service in the selected time range." />
                )}
              </Card>
            )}
            {tab === 'traces' && <TracesTab service={service} env={env} version={version} from={range.from} to={range.to} />}
            {tab === 'hosts' && <HostsTab service={service} env={env} from={range.from} to={range.to} />}
            {tab === 'deployments' && <DeploymentsTab service={service} env={env} from={range.from} to={range.to} />}
            {tab === 'runtime' && <RuntimeTab service={service} env={env} version={version} language={d.language} range={range} />}
          </div>
        </>
      ) : null}
    </>
  );
}

type ResSort = 'resource' | 'requests' | 'rps' | 'errorRate' | 'p50' | 'p95' | 'p99' | 'timeShare';

function ResourcesTab({ detail, env }: { detail: ApmServiceDetail; env: string }) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState<ResSort>>({ key: 'requests', dir: 'desc' });
  const navigate = useNavigate();
  const link = useApmLink();
  const list = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return sortRows(
      detail.resources.filter((r) => !f || r.resource.toLowerCase().includes(f)),
      sort,
      (r: ApmResourceRow, k) => (k === 'resource' ? r.resource.toLowerCase() : r[k]),
    );
  }, [detail.resources, filter, sort]);
  const color = serviceColor(detail.service);
  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
        <SearchInput value={filter} onChange={setFilter} placeholder="Filter resources…" />
        <span className="ml-auto text-xs text-zinc-500">{pluralize(detail.resources.length, 'resource')}</span>
      </div>
      {!list.length ? (
        <EmptyState compact icon={<ListTree />} title="No resources" description="No requests were recorded for this service in the selected time range." />
      ) : (
        <Table>
          <THead>
            <SortTH k="resource" sort={sort} onSort={setSort} defaultDir="asc">
              Resource
            </SortTH>
            <SortTH k="requests" sort={sort} onSort={setSort}>
              Requests
            </SortTH>
            <SortTH k="rps" sort={sort} onSort={setSort} className="text-right">
              Req/s
            </SortTH>
            <SortTH k="errorRate" sort={sort} onSort={setSort} className="text-right">
              Error rate
            </SortTH>
            <SortTH k="p50" sort={sort} onSort={setSort} className="text-right">
              p50
            </SortTH>
            <SortTH k="p95" sort={sort} onSort={setSort} className="text-right">
              p95
            </SortTH>
            <SortTH k="p99" sort={sort} onSort={setSort} className="text-right">
              p99
            </SortTH>
            <SortTH k="timeShare" sort={sort} onSort={setSort} className="w-48">
              Total time
            </SortTH>
          </THead>
          <tbody>
            {list.map((r) => (
              <TR key={r.resource} onClick={() => navigate(link(`${servicePath(detail.service)}/resource`, { name: r.resource, env: env || null }))}>
                <TD className="max-w-[26rem]">
                  <div className="truncate font-medium text-zinc-100" title={r.resource}>
                    {r.resource}
                  </div>
                </TD>
                <TD>
                  <div className="flex items-center gap-3">
                    <Sparkline points={r.sparkline} color={color} width={80} />
                    <span className="tabular text-zinc-300">{formatCompact(r.requests)}</span>
                  </div>
                </TD>
                <TD className="tabular text-right text-zinc-300">{formatRps(r.rps)}</TD>
                <TD className={clsx('tabular text-right', errorRateClass(r.errorRate))}>{formatErrorRate(r.errorRate)}</TD>
                <TD className="tabular text-right text-zinc-300">{formatDur(r.p50)}</TD>
                <TD className="tabular text-right text-zinc-200">{formatDur(r.p95)}</TD>
                <TD className="tabular text-right text-zinc-300">{formatDur(r.p99)}</TD>
                <TD>
                  <DurationBar value={r.timeShare} max={100} color={color} label={`${r.timeShare.toFixed(1)}%`} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function DependencyTable({ deps, emptyText, env }: { deps: ApmDependency[]; emptyText: string; env: string }) {
  const navigate = useNavigate();
  const link = useApmLink();
  if (!deps.length) return <EmptyState compact icon={<Waypoints />} title="None" description={emptyText} />;
  const max = Math.max(...deps.map((d) => d.calls));
  return (
    <Table>
      <THead>
        <TH>Service</TH>
        <TH>Type</TH>
        <TH className="w-48">Calls</TH>
        <TH className="text-right">Calls/s</TH>
        <TH className="text-right">Error rate</TH>
        <TH className="text-right">Avg latency</TH>
      </THead>
      <tbody>
        {deps.map((d) => (
          <TR key={`${d.name}:${d.mode}`} onClick={() => navigate(link(servicePath(d.name), { env: env || null }))}>
            <TD className="max-w-72">
              <div className="flex min-w-0 items-center gap-2">
                <ServiceSwatch service={d.name} />
                <span className="truncate font-medium text-zinc-100">{d.name}</span>
                {d.mode === 'async' && <Badge tone="violet">async</Badge>}
              </div>
            </TD>
            <TD>
              <span className={clsx('inline-flex items-center gap-1.5 text-xs', d.inferred ? 'text-zinc-500' : 'text-zinc-300')}>
                <ServiceTypeIcon type={d.type} />
                {TYPE_LABELS[d.type]}
              </span>
            </TD>
            <TD>
              <DurationBar value={d.calls} max={max} color={serviceColor(d.name)} label={formatCompact(d.calls)} />
            </TD>
            <TD className="tabular text-right text-zinc-300">{formatRps(d.rps)}</TD>
            <TD className={clsx('tabular text-right', errorRateClass(d.errorRate))}>{formatErrorRate(d.errorRate)}</TD>
            <TD className="tabular text-right text-zinc-300">{formatDur(d.avgMs)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function DependenciesTab({ detail, env }: { detail: ApmServiceDetail; env: string }) {
  return (
    <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
      <Card>
        <div className="border-b border-zinc-800/80 px-4 py-3">
          <div className="text-[13px] font-medium text-zinc-200">Downstream</div>
          <div className="text-xs text-zinc-500">Services, databases and APIs that {serviceLabel(detail.service)} calls</div>
        </div>
        <DependencyTable deps={detail.downstream} env={env} emptyText="No outgoing calls were traced in this time range." />
      </Card>
      <Card>
        <div className="border-b border-zinc-800/80 px-4 py-3">
          <div className="text-[13px] font-medium text-zinc-200">Upstream</div>
          <div className="text-xs text-zinc-500">Callers of {serviceLabel(detail.service)}</div>
        </div>
        <DependencyTable deps={detail.upstream} env={env} emptyText="No traced callers in this time range." />
      </Card>
    </div>
  );
}

function TracesTab({ service, env, version, from, to }: { service: string; env: string; version: string; from: number; to: number }) {
  const [sort, setSort] = useState<'time' | 'duration'>('time');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const query = searchQuery([['service', service], env ? ['env', env] : null, version ? ['version', version] : null, errorsOnly ? 'status:error' : null]);
  const spans = useSpanSearch({ query, from, to, sort, entryOnly: true, limit: 50 });
  const link = useApmLink();
  const list = spans.data?.pages.flatMap((p) => p.spans) ?? [];
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 px-4 py-3">
        <SegmentedControl
          size="sm"
          value={sort}
          onChange={setSort}
          options={[
            { value: 'time', label: 'Most recent' },
            { value: 'duration', label: 'Slowest' },
          ]}
        />
        <Toggle checked={errorsOnly} onChange={setErrorsOnly} label="Errors only" />
        <Link to={link('/apm/traces', { q: query })} className="ml-auto text-xs text-accent-300 hover:underline">
          Open in Trace Explorer →
        </Link>
      </div>
      {spans.isLoading ? (
        <LoadingState />
      ) : spans.error ? (
        <ErrorState error={spans.error} onRetry={() => void spans.refetch()} />
      ) : (
        <SpanTable
          spans={list}
          showService={false}
          empty={<EmptyState compact icon={<Waypoints />} title="No traces" description="No sampled requests match in this time range (span retention may be shorter than the stats)." />}
        />
      )}
    </Card>
  );
}

function HostsTab({ service, env, from, to }: { service: string; env: string; from: number; to: number }) {
  const hosts = useApmHosts(service, { from, to, env: env || null });
  const list = hosts.data?.hosts ?? [];
  const max = Math.max(0, ...list.map((h) => h.requests));
  return (
    <Card>
      {hosts.isLoading ? (
        <LoadingState />
      ) : hosts.error ? (
        <ErrorState error={hosts.error} onRetry={() => void hosts.refetch()} />
      ) : !list.length ? (
        <EmptyState compact icon={<Server />} title="No hosts" description="Spans for this service did not report a host in this time range." />
      ) : (
        <Table>
          <THead>
            <TH>Host</TH>
            <TH className="w-56">Requests</TH>
            <TH className="text-right">Error rate</TH>
            <TH className="text-right">Avg latency</TH>
            <TH className="text-right">p95</TH>
            <TH className="text-right">Last seen</TH>
          </THead>
          <tbody>
            {list.map((h) => (
              <TR key={h.host}>
                <TD className="font-mono text-xs text-zinc-200">{h.host}</TD>
                <TD>
                  <DurationBar value={h.requests} max={max} color={serviceColor(service)} label={formatCompact(h.requests)} />
                </TD>
                <TD className={clsx('tabular text-right', errorRateClass(h.errorRate))}>{formatErrorRate(h.errorRate)}</TD>
                <TD className="tabular text-right text-zinc-300">{formatDur(h.avgMs)}</TD>
                <TD className="tabular text-right text-zinc-300">{formatDur(h.p95)}</TD>
                <TD className="text-right text-xs text-zinc-500">{h.lastSeen ? relativeTime(h.lastSeen) : '—'}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {list.length > 0 && <div className="border-t border-zinc-800/80 px-4 py-2 text-[11px] text-zinc-500">From sampled spans (entry spans of this service).</div>}
    </Card>
  );
}
