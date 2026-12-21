import { clsx } from 'clsx';
import { BellOff, Hexagon, List, Plus, ServerCog, ShipWheel } from 'lucide-react';
import { lazy, Suspense, useMemo, useState } from 'react';
import { Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  HOST_FILL_KEYS,
  HOST_SORTS,
  HOST_STATUSES,
  type HostFill,
  type HostMapGroup,
  type HostSort,
  type HostStatus,
  type HostStatusCounts,
} from '@shared/infrastructure';
import { setSearchTerm, termState } from '../../components/searchbar';
import { LoadingState, PageHeader, Tabs } from '../../components/data';
import { StatusDot } from '../../components/status';
import { Button, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { PAGE_SIZE, useHostList, useHostMap, useHostSummary, useHostTags } from './api';
import { HostList } from './HostList';
import { HostMap, MAX_GROUP_KEYS, type MapScale } from './HostMap';
import { HostPage } from './HostPage';
import { HostSearch } from './HostSearch';
import { addTagFilter, HOST_STATUS_META } from './parts';
import { SetupGuide, SetupModal } from './Setup';

type Tab = 'hosts' | 'map';

const KubernetesSection = lazy(() => import('./kubernetes'));

function StatusChips({
  status,
  counts,
  mutedActive,
  onToggle,
  onMuted,
}: {
  status: HostStatus[];
  counts: HostStatusCounts | undefined;
  mutedActive: boolean;
  onToggle: (s: HostStatus) => void;
  onMuted: () => void;
}) {
  const chip = (active: boolean) =>
    clsx(
      'focus-ring inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap transition-colors',
      active ? 'border-accent-500/50 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-900/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
    );
  const count = (n: number | undefined) => <span className="tabular text-[11px] text-zinc-500">{n ?? '–'}</span>;
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
      {HOST_STATUSES.map((s) => {
        const meta = HOST_STATUS_META[s];
        const active = status.includes(s);
        return (
          <button key={s} type="button" aria-pressed={active} title={meta.hint} className={chip(active)} onClick={() => onToggle(s)}>
            <StatusDot status={meta.dot} pulse={false} />
            {meta.label}
            {count(counts?.[s])}
          </button>
        );
      })}
      <button type="button" aria-pressed={mutedActive} title="Muted hosts" className={chip(mutedActive)} onClick={onMuted}>
        <BellOff className="size-3.5" />
        Muted
        {count(counts?.muted)}
      </button>
    </div>
  );
}

function FirstRun() {
  return (
    <Card className="overflow-hidden">
      <div className="grid grid-cols-1 gap-8 p-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)] lg:p-8">
        <div className="flex flex-col">
          <div className="mb-5 grid w-fit grid-cols-5 gap-1.5" aria-hidden>
            {[0.15, 0.3, 0.2, 0.75, 0.1, 0.4, 0.9, 0.25, 0.5, 0.2].map((t, i) => (
              <Hexagon key={i} className="size-7" strokeWidth={1.25} style={{ color: `hsl(${145 - 145 * t} 60% 50%)`, opacity: 0.35 + t * 0.5 }} />
            ))}
          </div>
          <h2 className="text-lg font-semibold text-zinc-50">No hosts yet</h2>
          <p className="mt-2 max-w-md text-[13px] leading-relaxed text-zinc-400">
            Infrastructure lists every machine that reports to Opsvorn, with live CPU, memory, load and disk, a host map to spot hot spots across the
            fleet, and a page per host with its metrics, logs and traces.
          </p>
          <ul className="mt-4 space-y-1.5 text-xs text-zinc-500">
            <li>• Filter and group hosts by any tag (env, role, region…)</li>
            <li>• Hosts that stop reporting turn stale after 3 minutes and down after 30</li>
            <li>• Jump from a host to its metrics, logs and traces, or create a monitor</li>
          </ul>
        </div>
        <SetupGuide />
      </div>
    </Card>
  );
}

function InfrastructureHome({ tab }: { tab: Tab }) {
  useDocumentTitle(tab === 'map' ? 'Host map' : 'Infrastructure');
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [setupOpen, setSetupOpen] = useState(false);

  const q = params.get('q') ?? '';
  const status = useMemo(
    () => (params.get('status') ?? '').split(',').filter((s): s is HostStatus => (HOST_STATUSES as readonly string[]).includes(s)),
    [params],
  );
  const sortParam = params.get('sort');
  const sort: HostSort = (HOST_SORTS as readonly string[]).includes(sortParam ?? '') ? (sortParam as HostSort) : 'status';
  const order: 'asc' | 'desc' = params.get('order') === 'desc' ? 'desc' : params.get('order') === 'asc' ? 'asc' : sort === 'name' || sort === 'os' || sort === 'status' ? 'asc' : 'desc';
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
  const fillParam = params.get('fill');
  const fill: HostFill = HOST_FILL_KEYS.includes(fillParam as HostFill) ? (fillParam as HostFill) : 'cpu';
  const group = useMemo(
    () =>
      (params.get('group') ?? '')
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean)
        .slice(0, MAX_GROUP_KEYS),
    [params],
  );
  const scale: MapScale = params.get('scale') === 'abs' ? 'abs' : 'rel';
  const filtered = q.trim() !== '' || status.length > 0;

  const summary = useHostSummary();
  const tags = useHostTags();
  const list = useHostList({ q, status, sort, order, offset: (page - 1) * PAGE_SIZE }, tab === 'hosts');
  const map = useHostMap({ q, status, fill, group }, tab === 'map');
  const counts = tab === 'hosts' ? list.data?.counts : map.data?.counts;

  const update = (patch: Record<string, string | null>, resetPage = true) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        if (resetPage) next.delete('page');
        return next;
      },
      { replace: true },
    );
  const setQuery = (next: string) => update({ q: next.trim() || null });
  const toggleStatus = (s: HostStatus) => update({ status: (status.includes(s) ? status.filter((x) => x !== s) : [...status, s]).join(',') || null });
  const mutedActive = termState(q, 'muted', 'true') === 'include';

  const switchTab = (t: Tab) => {
    const keep = new URLSearchParams();
    if (q) keep.set('q', q);
    if (status.length) keep.set('status', status.join(','));
    const search = keep.toString();
    navigate({ pathname: t === 'map' ? '/infrastructure/map' : '/infrastructure', search: search ? `?${search}` : '' }, { state: location.state });
  };

  const noHosts = summary.data?.total === 0 && !filtered;

  return (
    <>
      <PageHeader
        icon={<ServerCog />}
        title="Infrastructure"
        description="Hosts reporting to Opsvorn, with live resource usage, tags and health."
        actions={
          <Button icon={<Plus />} onClick={() => setSetupOpen(true)}>
            Add hosts
          </Button>
        }
      />
      <SetupModal open={setupOpen} onClose={() => setSetupOpen(false)} />
      <Tabs<Tab | 'kubernetes'>
        className="mb-4"
        value={tab}
        onChange={(t) => (t === 'kubernetes' ? navigate('/infrastructure/kubernetes') : switchTab(t))}
        tabs={[
          { value: 'hosts', label: 'Hosts', icon: <List className="size-3.5" />, count: summary.data?.total },
          { value: 'map', label: 'Host map', icon: <Hexagon className="size-3.5" /> },
          { value: 'kubernetes', label: 'Kubernetes', icon: <ShipWheel className="size-3.5" /> },
        ]}
      />
      {noHosts ? (
        <FirstRun />
      ) : (
        <>
          <div className="mb-4 flex flex-col gap-2.5 lg:flex-row lg:items-start">
            <HostSearch value={q} onSubmit={setQuery} tags={tags.data?.tags} className="flex-1" />
            <StatusChips
              status={status}
              counts={counts}
              mutedActive={mutedActive}
              onToggle={toggleStatus}
              onMuted={() => setQuery(setSearchTerm(q, 'muted', 'true', mutedActive ? 'remove' : 'include'))}
            />
          </div>
          {tab === 'hosts' ? (
            <HostList
              query={list}
              sort={sort}
              order={order}
              page={page}
              filtered={filtered}
              onSort={(s, o) => update({ sort: s, order: o })}
              onPage={(p) => update({ page: p > 1 ? String(p) : null }, false)}
              onTag={(k, v) => setQuery(addTagFilter(q, k, v))}
              onClear={() => update({ q: null, status: null })}
            />
          ) : (
            <HostMap
              query={map}
              fill={fill}
              group={group}
              scale={scale}
              tagKeys={tags.data?.tags ?? []}
              filtered={filtered}
              onFill={(f) => update({ fill: f === 'cpu' ? null : f })}
              onGroup={(g) => update({ group: g.join(',') || null })}
              onScale={(s) => update({ scale: s === 'abs' ? 'abs' : null })}
              onFilterGroup={(key: HostMapGroup['key']) => {
                let next = q;
                for (const [k, v] of Object.entries(key)) if (v !== null) next = addTagFilter(next, k, v);
                setQuery(next);
              }}
              onClear={() => update({ q: null, status: null })}
            />
          )}
        </>
      )}
    </>
  );
}

/** Routes under /infrastructure. Owned by the infrastructure area. */
export default function InfrastructureSection() {
  return (
    <Routes>
      <Route index element={<InfrastructureHome tab="hosts" />} />
      <Route path="map" element={<InfrastructureHome tab="map" />} />
      <Route path="hosts/:name" element={<HostPage />} />
      <Route
        path="kubernetes/*"
        element={
          <Suspense fallback={<LoadingState label="Loading Kubernetes…" />}>
            <KubernetesSection />
          </Suspense>
        }
      />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
