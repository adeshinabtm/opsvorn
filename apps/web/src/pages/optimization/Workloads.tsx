import { ChevronLeft, ChevronRight, ListFilter, TrendingDown } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { OPT_RISKS, WORKLOAD_KINDS, type WorkloadKind, type WorkloadRecommendation } from '@shared/optimization';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useOptOverview, useWorkloads, type WorkloadQuery, type WorkloadSort } from './api';
import { NoAnalysis } from './Overview';
import {
  ACTION_META,
  ActionBadge,
  ConfidenceMeter,
  OptNav,
  pct,
  podTotal,
  RecStatusBadge,
  ReplicaChange,
  ResourceChange,
  RiskBadge,
  RunNowButton,
  Savings,
  UsageSparkline,
  WorkloadName,
  workloadHref,
} from './parts';

const PAGE = 50;

const VIEWS = [
  { value: 'all', label: 'All', action: '' },
  { value: 'savings', label: 'Savings', action: 'downsize,idle' },
  { value: 'risk', label: 'At risk', action: 'upsize,resize' },
  { value: 'idle', label: 'Idle', action: 'idle' },
  { value: 'ok', label: 'Right-sized', action: 'none' },
  { value: 'unsized', label: 'Not sized', action: 'insufficient_data,excluded' },
] as const;
type View = (typeof VIEWS)[number]['value'] | 'custom';

const SORTS: Array<{ value: WorkloadSort; label: string }> = [
  { value: 'savings', label: 'Biggest saving' },
  { value: 'risk', label: 'Highest risk' },
  { value: 'cost', label: 'Highest cost' },
  { value: 'efficiency', label: 'Least efficient' },
  { value: 'confidence', label: 'Most confident' },
  { value: 'name', label: 'Name' },
];

const STATUSES = [
  { value: 'open', label: 'Open' },
  { value: 'applied', label: 'Applied' },
  { value: 'dismissed', label: 'Dismissed' },
  { value: 'all', label: 'Any status' },
];

const sameSet = (a: string, b: string) => a.split(',').filter(Boolean).sort().join(',') === b.split(',').filter(Boolean).sort().join(',');

export default function Workloads() {
  useDocumentTitle('Workloads · Optimization');
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const overview = useOptOverview().data;
  const currency = overview?.currency ?? 'USD';
  const lastRun = overview?.lastRun;

  const actionParam = params.get('action') ?? '';
  const view: View = VIEWS.find((v) => sameSet(v.action, actionParam))?.value ?? 'custom';
  const page = Math.max(0, Number(params.get('page') ?? 0) || 0);

  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 300);

  const set = (patch: Record<string, string | null>, keepPage = false) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    if (!keepPage) next.delete('page');
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if ((params.get('q') ?? '') !== q) set({ q });
  }, [q]);

  const query: WorkloadQuery = useMemo(
    () => ({
      q: params.get('q') || undefined,
      cluster: params.get('cluster') || undefined,
      namespace: params.get('namespace') || undefined,
      kind: (params.get('kind') as WorkloadKind | null) || undefined,
      action: actionParam || undefined,
      status: (params.get('status') as WorkloadQuery['status']) || 'open',
      risk: (params.get('risk') as WorkloadQuery['risk']) || undefined,
      sort: (params.get('sort') as WorkloadSort | null) || 'savings',
      limit: PAGE,
      offset: page * PAGE,
    }),
    [params, actionParam, page],
  );
  const list = useWorkloads(query);
  const data = list.data;
  const filtered = Boolean(query.q || query.cluster || query.namespace || query.kind || query.action || query.risk || query.status !== 'open');

  return (
    <>
      <PageHeader
        icon={<TrendingDown />}
        title="Workloads"
        description="Every analysed Deployment, StatefulSet, DaemonSet and job with its recommended requests and limits. Pod values sum all containers in one pod."
        actions={<RunNowButton />}
      />
      <OptNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl<View>
          size="sm"
          value={view}
          onChange={(v) => set({ action: VIEWS.find((x) => x.value === v)?.action ?? null })}
          options={VIEWS.map((v) => ({ value: v.value, label: v.label }))}
        />
        {view === 'custom' && (
          <Badge tone="accent" title="Filtered by action">
            {actionParam
              .split(',')
              .map((a) => ACTION_META[a as keyof typeof ACTION_META]?.label ?? a)
              .join(', ')}
          </Badge>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search workloads, namespaces…" className="sm:w-56" />
          <Select
            inputSize="sm"
            className="w-36"
            value={query.cluster ?? ''}
            onChange={(e) => set({ cluster: e.target.value, namespace: null })}
            placeholder="All clusters"
            options={(data?.clusters ?? []).map((c) => ({ value: c, label: c }))}
          />
          <Select
            inputSize="sm"
            className="w-36"
            value={query.namespace ?? ''}
            onChange={(e) => set({ namespace: e.target.value })}
            placeholder="All namespaces"
            options={(data?.namespaces ?? []).map((n) => ({ value: n, label: n }))}
          />
          <Select
            inputSize="sm"
            className="w-32"
            value={query.kind ?? ''}
            onChange={(e) => set({ kind: e.target.value })}
            placeholder="All kinds"
            options={WORKLOAD_KINDS.map((k) => ({ value: k, label: k }))}
          />
          <Select
            inputSize="sm"
            className="w-28"
            value={query.risk ?? ''}
            onChange={(e) => set({ risk: e.target.value })}
            placeholder="Any risk"
            options={OPT_RISKS.map((r) => ({ value: r, label: `${r[0]!.toUpperCase()}${r.slice(1)} risk` }))}
          />
          <Select inputSize="sm" className="w-32" value={query.status} onChange={(e) => set({ status: e.target.value === 'open' ? null : e.target.value })} options={STATUSES} />
          <Select inputSize="sm" className="w-36" value={query.sort} onChange={(e) => set({ sort: e.target.value === 'savings' ? null : e.target.value })} options={SORTS} />
        </div>
      </div>

      {data ? (
        data.workloads.length ? (
          <Card>
            <Table>
              <THead>
                <TH>Workload</TH>
                <TH>Action</TH>
                <TH title="CPU request per pod">CPU / pod</TH>
                <TH title="Memory request per pod">Memory / pod</TH>
                <TH priority={2}>Replicas</TH>
                <TH title="Hourly CPU use per pod over the window; the dashed line is the current request">CPU use</TH>
                <TH title="Share of the requests that is used, cost weighted">Efficiency</TH>
                <TH>Risk</TH>
                <TH priority={3} className="hidden 2xl:table-cell">Confidence</TH>
                <TH className="text-right">Saving / mo</TH>
              </THead>
              <tbody>
                {data.workloads.map((w) => (
                  <WorkloadRow key={w.id} w={w} currency={currency} onOpen={() => navigate(workloadHref(w.id))} />
                ))}
              </tbody>
            </Table>
            <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
              <span>
                {data.total > PAGE
                  ? `${page * PAGE + 1}–${Math.min(data.total, (page + 1) * PAGE)} of ${data.total}`
                  : pluralize(data.total, 'workload')}
              </span>
              {data.total > PAGE && (
                <div className="flex gap-1.5">
                  <Button size="xs" icon={<ChevronLeft />} disabled={page === 0} onClick={() => set({ page: page > 1 ? String(page - 1) : null }, true)}>
                    Previous
                  </Button>
                  <Button size="xs" disabled={(page + 1) * PAGE >= data.total} onClick={() => set({ page: String(page + 1) }, true)}>
                    Next <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              )}
            </div>
          </Card>
        ) : (
          <Card>
            {lastRun === null && !filtered ? (
              <NoAnalysis />
            ) : (
              <EmptyState
                icon={<ListFilter />}
                title="No workloads match"
                description={filtered ? 'Try another filter or status.' : 'The last analysis produced no recommendations.'}
                action={
                  filtered ? (
                    <Button
                      onClick={() => {
                        setSearch('');
                        setParams(new URLSearchParams(), { replace: true });
                      }}
                    >
                      Clear filters
                    </Button>
                  ) : undefined
                }
              />
            )}
          </Card>
        )
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <LoadingState />
      )}
    </>
  );
}

function WorkloadRow({ w, currency, onOpen }: { w: WorkloadRecommendation; currency: string; onOpen: () => void }) {
  const now = podTotal(w.containers, 'current');
  const next = podTotal(w.containers, 'recommended');
  const sized = w.action !== 'insufficient_data' && w.action !== 'excluded';
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-64">
        <WorkloadName w={w} />
      </TD>
      <TD>
        <div className="flex flex-wrap items-center gap-1">
          <ActionBadge action={w.action} />
          {w.status !== 'open' && <RecStatusBadge status={w.status} />}
        </div>
      </TD>
      <TD>{sized ? <ResourceChange kind="cpu" before={now.cpu} after={next.cpu} compact /> : <ResourceChange kind="cpu" before={now.cpu} after={now.cpu} />}</TD>
      <TD>{sized ? <ResourceChange kind="memory" before={now.memory} after={next.memory} compact /> : <ResourceChange kind="memory" before={now.memory} after={now.memory} />}</TD>
      <TD priority={2}>
        <ReplicaChange before={w.replicas.current} after={w.replicas.recommended} />
      </TD>
      <TD>
        <UsageSparkline values={w.sparkline} request={now.cpu} width={96} />
      </TD>
      <TD className="tabular">{pct(w.efficiency)}</TD>
      <TD>{sized ? <RiskBadge risk={w.risk} reasons={[...w.riskReasons, `Confidence ${pct(w.confidence)}`]} /> : <span className="text-zinc-600">—</span>}</TD>
      <TD priority={3} className="hidden 2xl:table-cell">
        <ConfidenceMeter value={w.confidence} />
      </TD>
      <TD className="text-right whitespace-nowrap">
        <Savings value={w.cost.savings} currency={currency} />
      </TD>
    </TR>
  );
}
