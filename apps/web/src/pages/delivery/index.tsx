import { ChevronLeft, ChevronRight, Flag, Gauge, History, Milestone, Plug, Rocket, Settings2, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { DEFAULT_DORA_THRESHOLDS, FAILURE_REASON_LABELS, type Deployment, type DoraSummary } from '@shared/devtools';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Tabs } from '../../components/data';
import { MultiSelect, SearchInput, Select, Toggle } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useParam } from '../apm/util';
import { useChangeEvents } from '../events/api';
import { useDeployments, useDevtoolsFacets, useDevtoolsSettings, useDora, useFlagChanges, useTimeline, type ChangeFilter } from './api';
import { FlagsTable, Timeline } from './Changes';
import { DeploymentDrawer, DeploymentsTable, NoDeployments, UNMAPPED } from './Deployments';
import { BandSummary, DoraTiles, FailureReasonsCard, LeadTimeCard } from './Dora';
import { UnmappedRepos } from './MapRepos';
import { DEPLOY_STATUS, useListParam, useSetParams, type ListParam } from './parts';
import { SettingsView } from './Settings';

type Tab = 'overview' | 'deployments' | 'flags' | 'timeline' | 'settings';
const TABS: Array<{ value: Tab; label: string; icon: ReactNode }> = [
  { value: 'overview', label: 'Overview', icon: <Gauge /> },
  { value: 'deployments', label: 'Deployments', icon: <Rocket /> },
  { value: 'flags', label: 'Flag changes', icon: <Flag /> },
  { value: 'timeline', label: 'Timeline', icon: <History /> },
  { value: 'settings', label: 'Settings', icon: <Settings2 /> },
];
const PRESETS = ['1d', '7d', '14d', '30d', '90d'];
const DAY = 86_400_000;
const PAGE = 50;

function Filters({ service, env, repo }: { service: ListParam; env: ListParam; repo: ListParam }) {
  const facets = useDevtoolsFacets();
  const f = facets.data;
  const serviceOptions = [...(f?.services ?? []).map((s) => ({ value: s, label: s })), ...(f?.unmappedRepos.length ? [{ value: UNMAPPED, label: 'Unmapped repositories' }] : [])];
  const setParams = useSetParams();
  const any = service[0].length + env[0].length + repo[0].length > 0;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <MultiSelect className="w-52" options={serviceOptions} value={service[0]} onChange={service[1]} placeholder="All services" />
      <MultiSelect className="w-44" options={(f?.envs ?? []).map((e) => ({ value: e, label: e }))} value={env[0]} onChange={env[1]} placeholder="Production envs" />
      <MultiSelect className="w-56" options={(f?.repos ?? []).map((r) => ({ value: r, label: r }))} value={repo[0]} onChange={repo[1]} placeholder="All repositories" />
      {any && (
        <Button
          size="sm"
          variant="ghost"
          icon={<X />}
          onClick={() => setParams({ service: null, env: null, repo: null })}
        >
          Clear
        </Button>
      )}
    </div>
  );
}

function DeploysChart({ summary, failures }: { summary: DoraSummary; failures: Deployment[] }) {
  const perBucket = (Math.max(1, summary.deploymentFrequency.services) * summary.bucketMs) / DAY;
  const points = summary.deploymentFrequency.series.map(([t, v]): [number, number | null] => [t, v === null ? null : Math.round(v * perBucket)]);
  const bucket = summary.bucketMs >= 7 * DAY ? 'week' : summary.bucketMs >= DAY ? 'day' : 'interval';
  return (
    <SectionCard title="Successful deploys" description={`Per ${bucket} to ${summary.envs.join(', ') || 'production'}; red markers are change failures.`}>
      <TimeseriesChart
        type="bars"
        height={210}
        from={summary.from}
        to={summary.to}
        format={(v) => String(Math.round(v))}
        series={[{ key: 'deploys', label: 'Deploys', points, color: '#a78bfa' }]}
        markers={failures.map((d) => ({
          at: Date.parse(d.startedAt),
          label: `${d.service ?? d.repo ?? 'deploy'} ${d.version ?? ''}: ${d.failureReason ? FAILURE_REASON_LABELS[d.failureReason] : 'failed'}`,
          color: '#fb7185',
        }))}
        legend="none"
        emptyLabel="No successful deploys in this range"
      />
    </SectionCard>
  );
}

function Overview({ filter, onOpen }: { filter: ChangeFilter; onOpen: (id: string) => void }) {
  const dora = useDora(filter);
  const settings = useDevtoolsSettings();
  const facets = useDevtoolsFacets();
  const recent = useDeployments({ ...filter, limit: 8 });
  const scoredEnvs = filter.env?.length ? filter.env : (dora.data?.envs ?? []);
  const failures = useDeployments({ ...filter, env: scoredEnvs, failed: true, limit: 100 });
  const events = useChangeEvents({ from: filter.from, to: filter.to, kinds: ['deployment'], enabled: recent.data?.total === 0 });

  if (dora.isLoading) return <LoadingState label="Computing DORA metrics…" />;
  if (dora.error) return <ErrorState error={dora.error} onRetry={() => void dora.refetch()} />;
  const s = dora.data!;
  const filtered = Boolean(filter.service?.length || filter.env?.length || filter.repo?.length);
  const noData = s.deploymentFrequency.value === null && s.leadTime.value === null && s.changeFailureRate.value === null;
  const otherEnvs = (facets.data?.envs ?? []).filter((e) => !s.envs.includes(e));
  const unscored = !filtered && !otherEnvs.length && events.data?.length ? events.data.length : 0;
  const tags = { service: filter.service?.filter((v) => v !== UNMAPPED), env: s.envs, repo: filter.repo };

  return (
    <div className="flex flex-col gap-4">
      {facets.data && !filter.service?.length && <UnmappedRepos facets={facets.data} />}
      {noData ? (
        <Card>
          <EmptyState
            icon={<Rocket />}
            title={filtered ? 'No production deployments match these filters' : `No deployments to ${s.envs.join(', ') || 'production'} yet`}
            description={
              otherEnvs.length && !filter.env?.length
                ? `Deploys were reported to ${otherEnvs.join(', ')}. DORA scores the production environments set in Settings (${s.envs.join(', ')}).`
                : unscored
                  ? 'Deployment events from your cloud, clusters and workflows mark your charts, but they do not say which commits shipped, so they cannot be scored. Connect GitHub, GitLab, Argo CD or your CD tool to track deploys, lead time and change failures.'
                  : 'Connect GitHub, GitLab, Argo CD or your CD tool to start tracking deploys, lead time and change failures.'
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <ButtonLink to="/data-sources/devtools" variant="primary" icon={<Plug />}>
                  Connect dev tools
                </ButtonLink>
                {unscored > 0 && (
                  <ButtonLink to={`/events?kind=deployment&from=${Math.round(filter.from)}&to=${Math.round(filter.to)}`} icon={<Milestone />}>
                    View {unscored >= 200 ? '200+' : unscored} deployment event{unscored === 1 ? '' : 's'}
                  </ButtonLink>
                )}
              </div>
            }
          />
        </Card>
      ) : (
        <>
          <DoraTiles summary={s} tags={tags} />
          <div className="grid gap-4 xl:grid-cols-2">
            <DeploysChart summary={s} failures={failures.data?.deployments ?? []} />
            <BandSummary summary={s} thresholds={settings.data?.dora.thresholds ?? DEFAULT_DORA_THRESHOLDS} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <LeadTimeCard summary={s} />
            <FailureReasonsCard summary={s} />
          </div>
        </>
      )}
      <SectionCard title="Recent deployments" description="All environments" bodyClassName="p-0">
        {recent.data?.deployments.length ? (
          <DeploymentsTable deployments={recent.data.deployments} onOpen={onOpen} />
        ) : recent.isLoading ? (
          <LoadingState />
        ) : (
          <NoDeployments filtered={filtered} />
        )}
      </SectionCard>
    </div>
  );
}

function DeploymentsTab({ filter, onOpen, selected }: { filter: ChangeFilter; onOpen: (id: string) => void; selected: string | null }) {
  const [status, setStatus] = useParam('status');
  const [failed, setFailed] = useParam('failed');
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const [page, setPage] = useState(0);
  const list = useDeployments({ ...filter, status: status ? [status] : undefined, failed: failed === '1' ? true : undefined, q: dq, limit: PAGE, offset: page * PAGE });
  const total = list.data?.total ?? 0;
  const filtered = Boolean(status || failed || dq || filter.service?.length || filter.env?.length || filter.repo?.length);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          value={q}
          onChange={(v) => {
            setQ(v);
            setPage(0);
          }}
          placeholder="Search version, commit, author…"
          className="sm:w-72"
        />
        <Select
          inputSize="sm"
          className="w-36"
          value={status}
          placeholder="Any status"
          options={Object.entries(DEPLOY_STATUS).map(([value, m]) => ({ value, label: m.label }))}
          onChange={(e) => {
            setStatus(e.target.value || null);
            setPage(0);
          }}
        />
        <Toggle
          size="sm"
          checked={failed === '1'}
          onChange={(v) => {
            setFailed(v ? '1' : null);
            setPage(0);
          }}
          label="Change failures only"
        />
        <span className="ml-auto text-xs text-zinc-500">{list.data ? `${total.toLocaleString()} deployment${total === 1 ? '' : 's'}` : ''}</span>
      </div>
      <Card className="overflow-hidden">
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data?.deployments.length ? (
          <DeploymentsTable deployments={list.data.deployments} onOpen={onOpen} selected={selected} />
        ) : (
          <NoDeployments filtered={filtered} />
        )}
      </Card>
      {total > PAGE && (
        <div className="flex items-center justify-end gap-2 text-xs text-zinc-500">
          {page * PAGE + 1}–{Math.min(total, (page + 1) * PAGE)} of {total.toLocaleString()}
          <Button size="sm" variant="secondary" icon={<ChevronLeft />} disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button size="sm" variant="secondary" icon={<ChevronRight />} disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

function FlagsTab({ filter }: { filter: ChangeFilter }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const flags = useFlagChanges({ ...filter, q: dq, limit: 500 });
  return (
    <div className="flex flex-col gap-3">
      <SearchInput value={q} onChange={setQ} placeholder="Search flag, author, change…" className="sm:w-72" />
      <Card className="overflow-hidden">
        {flags.isLoading ? <LoadingState /> : flags.error ? <ErrorState error={flags.error} onRetry={() => void flags.refetch()} /> : <FlagsTable flags={flags.data ?? []} />}
      </Card>
    </div>
  );
}

function TimelineTab({ filter, onOpen }: { filter: ChangeFilter; onOpen: (id: string) => void }) {
  const items = useTimeline({ ...filter, limit: 500 });
  return (
    <Card className="p-3">
      {items.isLoading ? <LoadingState /> : items.error ? <ErrorState error={items.error} onRetry={() => void items.refetch()} /> : <Timeline items={items.data ?? []} onOpenDeployment={onOpen} />}
    </Card>
  );
}

export default function DeliveryPage() {
  useDocumentTitle('Delivery');
  const range = useTimeRange('30d');
  const [tabRaw, setTab] = useParam('tab', 'overview');
  const tab = (TABS.some((t) => t.value === tabRaw) ? tabRaw : 'overview') as Tab;
  const service = useListParam('service');
  const env = useListParam('env');
  const repo = useListParam('repo');
  const [deployment, setDeployment] = useParam('deployment');
  const filter: ChangeFilter = { from: range.from, to: range.to, service: service[0], env: env[0], repo: repo[0] };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        className="mb-0!"
        icon={<Rocket />}
        title="Delivery"
        description="Deployments, DORA metrics and every change that reaches production: deploys, flag changes and releases."
        actions={
          <>
            {tab !== 'settings' && <TimeRangePicker value={range} presets={PRESETS} />}
            <ButtonLink to="/data-sources/devtools" icon={<Plug />}>
              Connect tools
            </ButtonLink>
          </>
        }
      />
      <Tabs tabs={TABS} value={tab} onChange={(v) => setTab(v)} />
      {tab !== 'settings' && <Filters service={service} env={env} repo={repo} />}
      {tab === 'overview' && <Overview filter={filter} onOpen={setDeployment} />}
      {tab === 'deployments' && <DeploymentsTab filter={filter} onOpen={setDeployment} selected={deployment || null} />}
      {tab === 'flags' && <FlagsTab filter={filter} />}
      {tab === 'timeline' && <TimelineTab filter={filter} onOpen={setDeployment} />}
      {tab === 'settings' && <SettingsView />}
      <DeploymentDrawer id={deployment || null} onClose={() => setDeployment(null)} onOpen={setDeployment} />
    </div>
  );
}
