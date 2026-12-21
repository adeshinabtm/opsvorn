import { clsx } from 'clsx';
import { Boxes, Braces, Map as MapIcon, Tag, UserX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select, Toggle } from '../../components/form';
import { Badge, Button, ButtonLink, buttonClass, Card } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { exportJsonHref, useResources, type ResourceQuery } from './api';
import { FilterChips, FilterControl } from './MapControls';
import { CloudMapNav, countOf, Pager, TypeIcon, typeLabel } from './parts';
import { ResourceDrawer } from './ResourceDrawer';
import { activeFilterCount, EMPTY_MAP_STATE, mapHref, readMapState, writeMapState, type MapState } from './state';

const PAGE_SIZE = 50;
const SORTS = [
  { value: 'name', label: 'Name' },
  { value: 'type', label: 'Type' },
  { value: 'changed', label: 'Recently changed' },
  { value: 'created', label: 'Recently created' },
] as const;
type Sort = (typeof SORTS)[number]['value'];

/** The catalog's URL state: the map's filters, search and open resource, plus its own list settings. */
interface CatalogState {
  filters: MapState['filters'];
  q: string;
  resource: string | null;
  deleted: boolean;
  sort: Sort;
  page: number;
}

function readCatalog(p: URLSearchParams): CatalogState {
  const m = readMapState(p);
  const sort = SORTS.find((s) => s.value === p.get('sort'))?.value ?? 'name';
  const page = Number(p.get('page'));
  return { filters: m.filters, q: m.q, resource: m.resource, deleted: p.get('deleted') === '1', sort, page: Number.isInteger(page) && page > 1 ? page : 1 };
}

function useCatalogState(): [CatalogState, (patch: Partial<CatalogState>) => void] {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => readCatalog(params), [params]);
  const update = useCallback(
    (patch: Partial<CatalogState>) =>
      setParams(
        (prev) => {
          const next = { ...readCatalog(prev), ...patch };
          // A new filter, search or sort starts over at the first page.
          if (!('page' in patch) && Object.keys(patch).some((k) => k !== 'resource')) next.page = 1;
          const p = writeMapState(prev, { ...readMapState(prev), filters: next.filters, q: next.q, resource: next.resource });
          const set = (k: string, v: string | null) => (v ? p.set(k, v) : p.delete(k));
          set('deleted', next.deleted ? '1' : null);
          set('sort', next.sort === 'name' ? null : next.sort);
          set('page', next.page > 1 ? String(next.page) : null);
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [state, update];
}

/** Every resource in the inventory: filter, search and open one for its details. */
export default function Catalog() {
  useDocumentTitle('Cloud resources');
  const [state, update] = useCatalogState();

  const [search, setSearch] = useState(state.q);
  const debounced = useDebounced(search, 250);
  const written = useRef(state.q);
  const updateRef = useRef(update);
  useEffect(() => {
    updateRef.current = update;
  });
  useEffect(() => {
    if (debounced === written.current) return;
    written.current = debounced;
    updateRef.current({ q: debounced });
  }, [debounced]);
  useEffect(() => {
    if (state.q === written.current) return;
    written.current = state.q;
    setSearch(state.q);
  }, [state.q]);

  const query: ResourceQuery = {
    ...state.filters,
    untagged: state.filters.untagged || undefined,
    noOwner: state.filters.noOwner || undefined,
    q: state.q || undefined,
    deleted: state.deleted || undefined,
    sort: state.sort,
    limit: PAGE_SIZE,
    offset: (state.page - 1) * PAGE_SIZE,
  };
  const list = useResources(query);
  const data = list.data;
  const filtered = activeFilterCount(state.filters) > 0 || Boolean(state.q);

  const labels = useMemo(() => {
    const of = (facets: { value: string; label: string }[] | undefined) => new Map((facets ?? []).map((f) => [f.value, f.label]));
    return { provider: of(data?.facets.provider), account: of(data?.facets.account) };
  }, [data]);

  const setFilters = (filters: MapState['filters']) => update({ filters });
  const toggleFlag = (key: 'untagged' | 'noOwner') => setFilters({ ...state.filters, [key]: !state.filters[key] });

  const actions = (
    <>
      <ButtonLink size="sm" icon={<MapIcon />} to={mapHref({ ...EMPTY_MAP_STATE, filters: state.filters, q: state.q })}>
        View on map
      </ButtonLink>
      <a href={exportJsonHref({ ...state.filters, q: state.q || undefined })} download className={buttonClass('secondary', 'sm')} title="The resources and connections matching the filters and search">
        <Braces className="size-3.5" />
        Export JSON
      </a>
    </>
  );

  let body: ReactNode;
  if (!data && list.isError) body = <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  else if (!data) body = <LoadingState label="Loading resources" />;
  else if (!data.total)
    body = (
      <EmptyState
        icon={<Boxes />}
        title={filtered ? 'No resources match' : 'No resources yet'}
        description={
          filtered
            ? 'Loosen the filters or the search to bring resources back.'
            : 'Resources appear once a cloud account, host or Kubernetes telemetry, or an uploaded inventory has been collected.'
        }
        action={
          filtered ? (
            <Button
              size="sm"
              onClick={() => {
                setSearch('');
                update({ filters: EMPTY_MAP_STATE.filters, q: '' });
              }}
            >
              Clear filters
            </Button>
          ) : (
            <ButtonLink size="sm" variant="primary" to="/cloud-map/sources">
              Set up sources
            </ButtonLink>
          )
        }
      />
    );
  else
    body = (
      <>
        <Table>
          <THead>
            <TH>Resource</TH>
            <TH>Type</TH>
            <TH>Account</TH>
            <TH>Owner</TH>
            <TH className="text-right">Changed</TH>
          </THead>
          <tbody className={clsx(list.isPlaceholderData && 'opacity-60 transition-opacity')}>
            {data.resources.map((r) => (
              <TR key={r.id} onClick={() => update({ resource: r.id })} selected={state.resource === r.id}>
                <TD className="max-w-[26rem]">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <TypeIcon type={r.type} size={15} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={clsx('truncate font-medium', r.deletedAt ? 'text-zinc-500 line-through' : 'text-zinc-100')}>{r.name}</span>
                        {r.deletedAt && <Badge tone="rose">Deleted</Badge>}
                      </div>
                      <div className="truncate font-mono text-[11px] text-zinc-500" title={r.id}>
                        {r.id}
                      </div>
                    </div>
                  </div>
                </TD>
                <TD className="whitespace-nowrap">
                  <div className="text-zinc-300">{typeLabel(r.type)}</div>
                  <div className="text-[11px] text-zinc-500">{labels.provider.get(r.provider) ?? r.provider}</div>
                </TD>
                <TD className="max-w-[14rem]">
                  <div className="truncate text-zinc-300" title={r.account ?? undefined}>
                    {r.account ? (labels.account.get(r.account) ?? r.account) : <Dash />}
                  </div>
                  {r.region && <div className="truncate text-[11px] text-zinc-500">{r.region}</div>}
                </TD>
                <TD className="max-w-[12rem]">
                  {r.owner ? <div className="truncate text-zinc-300">{r.owner}</div> : <span className="text-zinc-600">No owner</span>}
                  {r.service && <div className="truncate text-[11px] text-zinc-500">{r.service}</div>}
                </TD>
                <TD className="text-right whitespace-nowrap text-zinc-500">
                  <RelativeTime value={r.deletedAt ?? r.changedAt} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
        <Pager offset={(state.page - 1) * PAGE_SIZE} limit={PAGE_SIZE} total={data.total} onOffset={(o) => update({ page: Math.floor(o / PAGE_SIZE) + 1 })} />
      </>
    );

  return (
    <div>
      <PageHeader
        title="Cloud resources"
        icon={<Boxes />}
        description="Everything Opsvorn has discovered across cloud accounts, hosts, clusters and uploaded inventories."
        meta={data ? <span>{countOf(data.total, filtered ? 'matching resource' : 'resource')}</span> : undefined}
        actions={actions}
      />
      <CloudMapNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name, id, tag…" className="w-full sm:w-72" />
        <FilterControl filters={state.filters} onChange={setFilters} />
        <FilterChips filters={state.filters} onChange={setFilters} max={6} />
        <div className="ml-auto flex items-center gap-3">
          <Toggle size="sm" checked={state.deleted} onChange={(deleted) => update({ deleted })} label="Show deleted" />
          <Select inputSize="sm" className="w-44" aria-label="Sort by" value={state.sort} options={SORTS.map((s) => ({ value: s.value, label: s.label }))} onChange={(e) => update({ sort: e.target.value as Sort })} />
        </div>
      </div>
      {data && (data.untagged > 0 || data.noOwner > 0 || state.filters.untagged || state.filters.noOwner) && (
        <div className="mb-3 flex flex-wrap gap-2">
          <GapChip icon={<Tag />} active={state.filters.untagged} count={data.untagged} label="missing required tags" onClick={() => toggleFlag('untagged')} />
          <GapChip icon={<UserX />} active={state.filters.noOwner} count={data.noOwner} label="without an owner" onClick={() => toggleFlag('noOwner')} />
        </div>
      )}
      <Card className="overflow-hidden">{body}</Card>
      <ResourceDrawer id={state.resource} onClose={() => update({ resource: null })} onSelect={(id) => update({ resource: id })} />
    </div>
  );
}

const Dash = () => <span className="text-zinc-600">—</span>;

/** A governance count that doubles as a filter toggle. */
function GapChip({ icon, active, count, label, onClick }: { icon: ReactNode; active: boolean; count: number; label: string; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={clsx(
        'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors [&_svg]:size-3.5',
        active ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {icon}
      <span className="tabular font-medium">{countOf(count, 'resource')}</span>
      <span>{label}</span>
    </button>
  );
}
