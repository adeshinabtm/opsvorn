import { clsx } from 'clsx';
import { Activity, AlertTriangle, Gauge, PlugZap, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { platformService, serviceLabel, type ApmServiceSummary } from '@shared/apm';
import type { OwnershipSummary } from '@shared/insights';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink, Card } from '../../components/ui';
import { formatCompact, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useOwnershipSummaries } from '../insights/api';
import { OwnerCell } from '../insights/ownership';
import { useApmServices } from './api';
import {
  apdexClass,
  ApmNav,
  EnvSelect,
  errorRateClass,
  formatDur,
  formatErrorRate,
  formatRps,
  serviceColor,
  servicePath,
  ServiceSwatch,
  ServiceTypeIcon,
  SortTH,
  sortRows,
  Sparkline,
  TYPE_LABELS,
  useApmLink,
  useParam,
  type SortState,
} from './util';

type SortKey = 'service' | 'requests' | 'rps' | 'errorRate' | 'p50' | 'p95' | 'p99' | 'apdex' | 'lastSeen';
type Show = 'all' | 'instrumented' | 'inferred' | 'platform';

/** Checks, CI runs and robots write traces too, but are not services of the customer's own. */
const inView = (s: ApmServiceSummary, show: Show) => {
  const own = !platformService(s.service);
  if (show === 'platform') return !own;
  return own && (show === 'all' || (show === 'inferred') === s.inferred);
};

function sortValue(s: ApmServiceSummary, key: SortKey) {
  return key === 'service' ? s.service.toLowerCase() : s[key];
}

/** Service catalog: every traced service (and inferred dependency) with RED metrics. */
export default function Catalog() {
  useDocumentTitle('APM · Services');
  const range = useTimeRange('1h');
  const [env, setEnv] = useParam('env');
  const [search, setSearch] = useState('');
  const [show, setShow] = useParam('show', 'all');
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'requests', dir: 'desc' });
  const services = useApmServices({ from: range.from, to: range.to, env: env || null });
  const link = useApmLink();
  const navigate = useNavigate();

  const all = services.data?.services ?? [];
  const owners = useOwnershipSummaries();
  const ownerBy = useMemo(() => new Map((owners.data ?? []).map((o) => [o.service, o])), [owners.data]);
  const list = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = all.filter(
      (s) =>
        inView(s, show as Show) &&
        (!needle || s.service.toLowerCase().includes(needle) || serviceLabel(s.service).toLowerCase().includes(needle) || s.type.includes(needle) || Boolean(ownerBy.get(s.service)?.team?.toLowerCase().includes(needle))),
    );
    return sortRows(filtered, sort, sortValue);
  }, [all, search, show, sort, ownerBy]);

  const summary = useMemo(() => {
    const own = all.filter((s) => !platformService(s.service));
    const instrumented = own.filter((s) => !s.inferred);
    const requests = instrumented.reduce((a, s) => a + s.requests, 0);
    const errors = instrumented.reduce((a, s) => a + s.errors, 0);
    const slowest = [...instrumented].sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0))[0];
    const worst = instrumented.filter((s) => s.requests > 0).sort((a, b) => b.errorRate - a.errorRate)[0];
    const rangeS = Math.max(1, (range.to - range.from) / 1000);
    return { instrumented: instrumented.length, inferred: own.length - instrumented.length, platform: all.length - own.length, requests, rps: requests / rangeS, errors, rate: requests ? (errors / requests) * 100 : 0, slowest, worst };
  }, [all, range.from, range.to]);


  return (
    <>
      <PageHeader
        icon={<Waypoints />}
        title="APM"
        description="Request rate, errors and latency of every traced service, from distributed traces."
        actions={<TimeRangePicker value={range} />}
      />
      <ApmNav />
      {services.isLoading ? (
        <LoadingState />
      ) : services.error ? (
        <ErrorState error={services.error} onRetry={() => void services.refetch()} />
      ) : !all.length && !env ? (
        <Card>
          <EmptyState
            icon={<PlugZap />}
            title="No traces in this time range"
            description="Instrument your applications with OpenTelemetry (or send Zipkin spans) to see services, latency, errors and end-to-end traces here. Synthetic HTTP and API checks also produce traces."
            action={
              <ButtonLink to="/data-sources" variant="primary" icon={<PlugZap />}>
                Instrument a service
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Services" value={summary.instrumented} sub={`${summary.inferred} inferred dependencies`} icon={<Waypoints />} />
            <Stat label="Requests" value={formatCompact(summary.requests)} sub={formatRps(summary.rps)} icon={<Activity />} />
            <Stat
              label="Errors"
              value={formatCompact(summary.errors)}
              tone={summary.rate >= 5 ? 'rose' : summary.rate >= 1 ? 'amber' : 'neutral'}
              sub={summary.worst && summary.worst.errorRate > 0 ? `${formatErrorRate(summary.rate)} overall · worst ${summary.worst.service}` : `${formatErrorRate(summary.rate)} of requests`}
              icon={<AlertTriangle />}
            />
            <Stat
              label="Slowest p95"
              value={formatDur(summary.slowest?.p95)}
              sub={summary.slowest?.service ?? '—'}
              icon={<Gauge />}
              to={summary.slowest ? link(servicePath(summary.slowest.service), { env: env || null }) : undefined}
            />
          </div>

          <Card>
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
              <SearchInput value={search} onChange={setSearch} placeholder="Filter services…" />
              <EnvSelect value={env} onChange={(v) => setEnv(v)} />
              <SegmentedControl
                size="sm"
                value={show as Show}
                onChange={(v) => setShow(v)}
                options={[
                  { value: 'all', label: 'All', count: summary.instrumented + summary.inferred },
                  { value: 'instrumented', label: 'Instrumented', count: summary.instrumented },
                  { value: 'inferred', label: 'Inferred', count: summary.inferred },
                  ...(summary.platform || show === 'platform' ? [{ value: 'platform' as const, label: 'Checks & automation', count: summary.platform }] : []),
                ]}
              />
              <span className="ml-auto text-xs text-zinc-500">Apdex T = {services.data?.apdexT ?? 500} ms</span>
            </div>
            {!list.length ? (
              <EmptyState compact icon={<Waypoints />} title="No services match" description={env ? `Nothing reported in env:${env} for this time range.` : 'Try a different filter.'} />
            ) : (
              <Table>
                <THead>
                  <SortTH k="service" sort={sort} onSort={setSort} defaultDir="asc">
                    Service
                  </SortTH>
                  <TH priority={3}>Type</TH>
                  <TH>Owner</TH>
                  <SortTH k="requests" sort={sort} onSort={setSort}>
                    Requests
                  </SortTH>
                  <SortTH priority={3} k="rps" sort={sort} onSort={setSort} className="text-right">
                    Req/s
                  </SortTH>
                  <SortTH k="errorRate" sort={sort} onSort={setSort} className="text-right">
                    Error rate
                  </SortTH>
                  <SortTH priority={2} k="p50" sort={sort} onSort={setSort} className="text-right">
                    p50
                  </SortTH>
                  <SortTH k="p95" sort={sort} onSort={setSort} className="text-right">
                    p95
                  </SortTH>
                  <SortTH priority={2} k="p99" sort={sort} onSort={setSort} className="text-right">
                    p99
                  </SortTH>
                  <SortTH k="apdex" sort={sort} onSort={setSort} className="text-right">
                    Apdex
                  </SortTH>
                  <SortTH priority={2} k="lastSeen" sort={sort} onSort={setSort} className="text-right">
                    Last seen
                  </SortTH>
                </THead>
                <tbody>
                  {list.map((s) => (
                    <TR key={s.service} onClick={() => navigate(link(servicePath(s.service), { env: env || null }))}>
                      <TD className="max-w-80">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <ServiceSwatch service={s.service} />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-zinc-100" title={s.service}>
                              {serviceLabel(s.service)}
                            </div>
                            <div className="truncate text-[11px] text-zinc-500 empty:hidden">
                              {[s.language, s.envs.length ? s.envs.map((e) => `env:${e}`).join(' ') : null].filter(Boolean).join(' · ') || (s.inferred ? 'Inferred from client spans' : null)}
                            </div>
                          </div>
                        </div>
                      </TD>
                      <TD priority={3}>
                        <span className={clsx('inline-flex items-center gap-1.5 text-xs', s.inferred ? 'text-zinc-500' : 'text-zinc-300')}>
                          <ServiceTypeIcon type={s.type} />
                          {TYPE_LABELS[s.type]}
                        </span>
                      </TD>
                      <TD className="max-w-48">
                        <CatalogOwner owner={ownerBy.get(s.service)} />
                      </TD>
                      <TD>
                        <div className="flex items-center gap-3">
                          <Sparkline points={s.sparkline} color={serviceColor(s.service)} />
                          <span className="tabular text-zinc-300">{formatCompact(s.requests)}</span>
                        </div>
                      </TD>
                      <TD priority={3} className="tabular text-right text-zinc-300">{formatRps(s.rps)}</TD>
                      <TD className={clsx('tabular text-right', errorRateClass(s.errorRate))}>{formatErrorRate(s.errorRate)}</TD>
                      <TD priority={2} className="tabular text-right text-zinc-300">{formatDur(s.p50)}</TD>
                      <TD className="tabular text-right text-zinc-200">{formatDur(s.p95)}</TD>
                      <TD priority={2} className="tabular text-right text-zinc-300">{formatDur(s.p99)}</TD>
                      <TD className={clsx('tabular text-right', apdexClass(s.apdex))}>{s.apdex === null ? '—' : s.apdex.toFixed(2)}</TD>
                      <TD priority={2} className="text-right text-xs whitespace-nowrap text-zinc-500">{s.lastSeen ? relativeTime(new Date(s.lastSeen).toISOString()) : '—'}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function CatalogOwner({ owner }: { owner: OwnershipSummary | undefined }) {
  if (!owner || (!owner.team && !owner.tier && !owner.onCall.length)) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <div className="min-w-0 text-xs">
      <OwnerCell team={owner.team} tier={owner.tier} />
      {owner.onCall.length > 0 && (
        <div className="truncate text-[11px] text-zinc-500" title={owner.oncallServiceName ? `On call via ${owner.oncallServiceName}` : undefined}>
          On call: {owner.onCall.join(', ')}
        </div>
      )}
    </div>
  );
}
