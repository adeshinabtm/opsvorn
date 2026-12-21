import { Box, Braces, Check, Download, FileDown, Hexagon, ImageDown, LayoutGrid, Link2, Map as MapIcon, RefreshCw, Save, Search, TriangleAlert, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { MapResponse, MapView } from '@shared/cloudmap';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, copyText } from '../../components/data';
import { Field, Input, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { cloudMapApi, exportJsonHref, useCloudMap, useCloudSummary } from './api';
import { downloadPng, downloadSvg } from './exports';
import MapCanvas, { type CanvasHandle } from './MapCanvas';
import { effectiveGroupBy, FilterChips, FilterControl, formatDay, GroupByControl, levelLabel, OverlayBar, TimeStrip } from './MapControls';
import MapLegend from './MapLegend';
import { searchMatches } from './model';
import { CloudMapNav, collectToast, countOf } from './parts';
import { ResourceDetail } from './ResourceDrawer';
import { activeFilterCount, diagramConfigOf, EMPTY_MAP_STATE, mapQueryOf, useMapState, type MapState } from './state';

const VIEW_LABELS: Record<MapView, string> = { blueprint: 'Blueprint', isometric: 'Isometric', hostmap: 'Host map', service: 'Service' };
const VIEW_OPTIONS = [
  { value: 'blueprint' as const, label: 'Blueprint', icon: <LayoutGrid /> },
  { value: 'isometric' as const, label: 'Isometric', icon: <Box /> },
  { value: 'hostmap' as const, label: 'Host map', icon: <Hexagon /> },
  { value: 'service' as const, label: 'Service', icon: <Workflow /> },
];
const network = (v: MapView) => v === 'blueprint' || v === 'isometric';
/** Width of the detail panel floating over the map (the canvas keeps its fit and minimap clear of it). */
const PANEL_W = 372;

export default function MapPage() {
  useDocumentTitle('Infrastructure map');
  const [state, update] = useMapState();
  const query = useMemo(() => mapQueryOf(state), [state]);
  const summary = useCloudSummary();
  const noResources = summary.data?.resources === 0 && !state.day;
  const mapQ = useCloudMap(query, !noResources);
  const map = mapQ.data;
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const canvas = useRef<CanvasHandle>(null);
  const [saving, setSaving] = useState(false);

  // The search box writes `q` to the URL once typing pauses; URL changes (back, links) flow back into it.
  const [search, setSearch] = useState(state.q);
  const debounced = useDebounced(search, 200);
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
  const matches = useMemo(() => (map ? searchMatches(map, debounced) : null), [map, debounced]);

  const collect = useAction(cloudMapApi.collect, { invalidate: ['cloud-map'], onSuccess: (s) => collectToast(s) });

  const select = (resource: string | null) => update({ resource });
  const setView = (view: MapView) => {
    if (view === state.view) return;
    const keepGrouping = network(view) && network(state.view);
    update({ view, expand: [], focus: null, ...(keepGrouping ? {} : { groupBy: null, preset: null, workloads: null }) }, { push: true });
  };
  const setFilters = (filters: MapState['filters']) => update({ filters });

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && search) {
      e.preventDefault();
      setSearch('');
      return;
    }
    if (e.key !== 'Enter' || !map) return;
    e.preventDefault();
    const found = searchMatches(map, search);
    if (!found?.size) return;
    const nodes = map.layout.nodes.filter((n) => found.has(n.id));
    const cur = state.resource ? nodes.findIndex((n) => n.resourceId === state.resource || n.aggregate?.ids.includes(state.resource!)) : -1;
    const step = e.shiftKey ? -1 : 1;
    const next = cur < 0 ? (e.shiftKey ? nodes.length - 1 : 0) : (cur + step + nodes.length) % nodes.length;
    const n = nodes[next]!;
    select(n.resourceId ?? n.aggregate?.ids[0] ?? null);
  };

  const exportTitle = (m: MapResponse) => {
    const scope = m.view === 'service' ? (m.service ?? 'all services') : m.groupBy.map(levelLabel).join(' › ');
    const when = m.at ? `as of ${new Date(m.at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    return `Infrastructure map · ${VIEW_LABELS[m.view]} · ${scope} · ${when}`;
  };
  const exportImage = async (kind: 'svg' | 'png') => {
    const svg = canvas.current?.svg();
    if (!svg || !map) return;
    const b = canvas.current!.bounds();
    try {
      if (kind === 'svg') downloadSvg(svg, b, exportTitle(map));
      else await downloadPng(svg, b, exportTitle(map));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The export failed');
    }
  };
  const exportJson = () => {
    const a = document.createElement('a');
    a.href = exportJsonHref(query);
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const s = summary.data;
  const sep = <span className="text-zinc-700">·</span>;
  const meta = s && (
    <>
      <span>{countOf(s.resources, 'resource')}</span>
      {s.providers.length > 0 && (
        <>
          {sep}
          <span>{s.providers.map((p) => p.label).join(', ')}</span>
        </>
      )}
      {sep}
      {s.lastCollectAt ? (
        <span>
          Collected <RelativeTime value={s.lastCollectAt} />
        </span>
      ) : (
        <span>Not collected yet</span>
      )}
      {s.changes24h > 0 && (
        <>
          {sep}
          <Link to="/cloud-map/changes" className="text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline">
            {countOf(s.changes24h, 'change')} in 24h
          </Link>
        </>
      )}
    </>
  );

  const actions = (
    <>
      {canWrite && (
        <Button size="sm" icon={<RefreshCw className={collect.isPending ? 'animate-spin' : undefined} />} disabled={collect.isPending} onClick={() => collect.mutate()}>
          Collect now
        </Button>
      )}
      <Menu
        trigger={({ toggle, open }) => (
          <Button size="sm" icon={<Download />} onClick={toggle} aria-expanded={open} disabled={!map}>
            Export
          </Button>
        )}
        items={[
          { label: 'SVG image', icon: <FileDown />, onClick: () => void exportImage('svg'), hint: 'Whole map' },
          { label: 'PNG image', icon: <ImageDown />, onClick: () => void exportImage('png'), hint: '2x' },
          { label: 'JSON graph', icon: <Braces />, onClick: exportJson, hint: 'Filtered' },
          'divider',
          {
            label: 'Copy link',
            icon: <Link2 />,
            onClick: () => void copyText(window.location.href).then((ok) => (ok ? toast.success('Link copied') : toast.error('The link could not be copied'))),
          },
          ...(canWrite ? [{ label: 'Save as diagram…', icon: <Save />, onClick: () => setSaving(true) }] : []),
        ]}
      />
    </>
  );

  const hasFilters = activeFilterCount(state.filters) > 0;
  const services = map?.services ?? [];
  const serviceOptions = [{ value: '', label: 'All services' }, ...[...services, ...(state.focus && !services.includes(state.focus) ? [state.focus] : [])].map((x) => ({ value: x, label: x }))];

  let body: ReactNode;
  if (noResources)
    body = (
      <div className="flex flex-1 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-950/40">
        <EmptyState
          icon={<MapIcon />}
          title="No resources yet"
          description="Connect a cloud account, ship host or Kubernetes telemetry, or upload an inventory. The map draws itself from what Opsvorn collects."
          action={
            <div className="flex gap-2">
              <ButtonLink to="/cloud-map/sources" size="sm" variant="primary">
                Set up sources
              </ButtonLink>
              {canWrite && (
                <Button size="sm" icon={<RefreshCw />} disabled={collect.isPending} onClick={() => collect.mutate()}>
                  Collect now
                </Button>
              )}
            </div>
          }
        />
      </div>
    );
  else if (!map && mapQ.isError) body = <ErrorState error={mapQ.error} onRetry={() => void mapQ.refetch()} className="flex-1 rounded-xl border border-zinc-800" />;
  else if (!map) body = <LoadingState label="Drawing the map" className="flex-1 rounded-xl border border-zinc-800" />;
  else {
    const inset = state.resource ? PANEL_W : 0;
    const stats = map.layout.stats;
    const empty = !map.layout.nodes.length && !map.layout.groups.length;
    const fitKey = mapQ.isPlaceholderData ? undefined : JSON.stringify([state.view, query.groupBy, query.preset, query.focus, query.workloads, state.filters]);
    body = (
      <div className="relative isolate min-h-[420px] flex-1">
        <MapCanvas
          map={map}
          handle={canvas}
          className="size-full"
          selected={state.resource}
          search={debounced}
          hostFill={state.fill}
          fitKey={fitKey}
          inset={inset}
          insetTop={state.day || stats.hidden > 0 || state.expand.length > 0 ? 40 : 0}
          onSelect={(id) => select(id)}
          onExpand={(nodeId) => update((cur) => ({ expand: cur.expand.includes(nodeId) ? cur.expand : [...cur.expand, nodeId] }))}
          onBackground={() => state.resource && select(null)}
        />
        <div className="pointer-events-none absolute top-3 left-3 z-[5] flex flex-wrap items-start gap-1.5" style={{ right: inset + 12 }}>
          {state.day && (
            <Chip tone="amber">
              Snapshot of {formatDay(state.day)} (end of day, UTC)
              <ChipButton onClick={() => update({ day: null }, { push: true })}>Back to live</ChipButton>
            </Chip>
          )}
          {stats.hidden > 0 && (
            <Chip tone="amber">
              <TriangleAlert className="size-3.5" />
              {formatNumber(stats.hidden)} resources not drawn: narrow the map with filters or grouping
            </Chip>
          )}
          {state.expand.length > 0 && (
            <Chip>
              {countOf(state.expand.length, 'group')} expanded
              <ChipButton onClick={() => update({ expand: [] })}>Collapse all</ChipButton>
            </Chip>
          )}
          {mapQ.isFetching && mapQ.isPlaceholderData && (
            <Chip>
              <RefreshCw className="size-3 animate-spin" />
              Updating…
            </Chip>
          )}
          {mapQ.isError && (
            <Chip tone="rose">
              <TriangleAlert className="size-3.5" />
              The map could not be refreshed
              <ChipButton onClick={() => void mapQ.refetch()}>Retry</ChipButton>
            </Chip>
          )}
        </div>
        {empty && (
          <div className="pointer-events-none absolute inset-0 z-[4] grid place-items-center" style={{ right: inset }}>
            <div className="pointer-events-auto max-w-sm rounded-xl border border-zinc-800 bg-zinc-900/95 px-5 py-4 text-center shadow-xl">
              <p className="text-sm font-medium text-zinc-100">{emptyTitle(state, hasFilters)}</p>
              <p className="mt-1 text-xs text-zinc-500">{emptyHint(state, hasFilters)}</p>
              {hasFilters && (
                <Button size="xs" className="mt-3" onClick={() => setFilters(EMPTY_MAP_STATE.filters)}>
                  Clear filters
                </Button>
              )}
            </div>
          </div>
        )}
        <MapLegend map={map} hostFill={state.fill} hours={state.hours} className="absolute bottom-3 left-14 z-[5] max-h-[calc(100%-1.5rem)]" />
        {state.resource && (
          <aside
            className="absolute top-3 right-3 bottom-3 z-20 w-[min(360px,calc(100%-1.5rem))] overflow-y-auto overscroll-contain rounded-xl border border-zinc-800 bg-zinc-900/95 shadow-2xl shadow-black/50 backdrop-blur"
            aria-label="Resource details"
          >
            <ResourceDetail id={state.resource} onSelect={(id) => select(id)} onClose={() => select(null)} mapLink={false} />
          </aside>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-[640px] flex-col lg:h-[calc(100dvh-6.5rem)]">
      <PageHeader title="Infrastructure map" icon={<MapIcon />} meta={meta} actions={actions} />
      <CloudMapNav />
      {!noResources && (
        <>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <SegmentedControl size="sm" options={VIEW_OPTIONS} value={state.view} onChange={setView} />
            {state.view === 'service' ? (
              <Select inputSize="sm" className="w-52" aria-label="Service" value={state.focus ?? ''} options={serviceOptions} onChange={(e) => update({ focus: e.target.value || null, expand: [] })} />
            ) : (
              <GroupByControl state={state} update={update} />
            )}
            <FilterControl filters={state.filters} at={query.at} onChange={setFilters} />
            <FilterChips filters={state.filters} onChange={setFilters} />
            <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
              {matches && (
                <span className="tabular text-[11px] whitespace-nowrap text-zinc-500" aria-live="polite">
                  {matches.size ? `${countOf(matches.size, 'match', 'matches')} · Enter to step` : 'No matches'}
                </span>
              )}
              <Input
                inputSize="sm"
                className="w-56"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={onSearchKey}
                placeholder="Find on map…"
                aria-label="Find resources on the map"
                leading={<Search className="size-3.5" />}
                trailing={
                  search ? (
                    <button type="button" aria-label="Clear search" onClick={() => setSearch('')} className="cursor-pointer rounded p-0.5 text-zinc-500 hover:text-zinc-200">
                      <X className="size-3.5" />
                    </button>
                  ) : undefined
                }
              />
            </div>
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <OverlayBar state={state} update={update} />
            <div className="ml-auto max-w-full">
              <TimeStrip day={state.day} onDay={(day) => update({ day }, { push: true })} />
            </div>
          </div>
        </>
      )}
      {body}
      {saving && map && <SaveDiagramModal state={state} groupBy={effectiveGroupBy(state)} onClose={() => setSaving(false)} onSaved={(id) => navigate(`/cloud-map/diagrams/${id}`)} />}
    </div>
  );
}

function emptyTitle(s: MapState, filtered: boolean) {
  if (s.view === 'service') return s.focus ? `Nothing found for ${s.focus}` : 'No services with infrastructure yet';
  if (filtered) return 'No resources match these filters';
  if (s.day) return `Nothing was collected by ${formatDay(s.day)}`;
  return 'Nothing to draw';
}

function emptyHint(s: MapState, filtered: boolean) {
  if (s.view === 'service') return 'The service view joins APM traces to the hosts, pods and databases they ran on. Send traces with a service name to fill it.';
  if (filtered) return 'Clear or loosen the filters to bring resources back.';
  if (s.day) return 'Pick a later day on the time strip, or go back to the live map.';
  return 'No resources in this view. Try another view or grouping.';
}

const CHIP_TONES = {
  zinc: 'border-zinc-700/80 bg-zinc-900/90 text-zinc-300',
  amber: 'border-amber-500/30 bg-amber-950/80 text-amber-200',
  rose: 'border-rose-500/30 bg-rose-950/80 text-rose-200',
};

function Chip({ tone = 'zinc', children }: { tone?: keyof typeof CHIP_TONES; children: ReactNode }) {
  return <div className={`pointer-events-auto flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium shadow-lg backdrop-blur ${CHIP_TONES[tone]}`}>{children}</div>;
}

function ChipButton({ onClick, children }: { onClick(): void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="focus-ring -mr-1 cursor-pointer rounded px-1.5 py-0.5 font-semibold underline-offset-2 hover:bg-white/10 hover:underline">
      {children}
    </button>
  );
}

function SaveDiagramModal({ state, groupBy, onClose, onSaved }: { state: MapState; groupBy: string[]; onClose(): void; onSaved(id: string): void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const save = useAction(() => cloudMapApi.createDiagram({ name: name.trim(), description: description.trim() || undefined, config: diagramConfigOf(state, groupBy) }), {
    invalidate: [['cloud-map', 'diagrams']],
    success: 'Diagram saved',
    onSuccess: (d) => onSaved(d.id),
  });
  const ok = name.trim().length > 0 && name.length <= 200;
  return (
    <Modal
      open
      onClose={onClose}
      title="Save as diagram"
      description="Keeps this view, grouping, filters and overlays. Diagrams stay live: they redraw from the current inventory, and you can add notes and planned resources."
      icon={<Save />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Check />} disabled={!ok || save.isPending} onClick={() => save.mutate()}>
            Save diagram
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !save.isPending) save.mutate();
        }}
      >
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="Payments production network" />
        </Field>
        <Field label="Description" hint="Optional. Shown on the diagram list.">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} rows={3} />
        </Field>
      </form>
    </Modal>
  );
}
