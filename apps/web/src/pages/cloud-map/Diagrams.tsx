import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  Box,
  Calculator,
  Copy,
  EyeOff,
  FileDown,
  Hexagon,
  ImageDown,
  LayoutGrid,
  Map as MapIcon,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  RefreshCw,
  RotateCcw,
  Save,
  Shapes,
  StickyNote,
  Trash2,
  Undo2,
  Workflow,
  X,
} from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, UNSAFE_NavigationContext, useNavigate, useParams, type Navigator as RouterNavigator } from 'react-router';
import { PRICE_HINTS, providerLabel, RESOURCE_TYPES, type DiagramConfig, type DiagramNote, type MapResponse, type MapView, type PlannedResource, type SavedDiagram } from '@shared/cloudmap';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { Checkbox, Field, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, type MultiOption } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { cloudMapApi, useCloudMap, useDiagram, useDiagrams } from './api';
import { downloadPng, downloadSvg } from './exports';
import MapCanvas, { type CanvasHandle, type DiagramLayer } from './MapCanvas';
import { effectiveGroupBy, FilterChips, FilterControl, GroupByControl, levelLabel, OverlayBar } from './MapControls';
import MapLegend from './MapLegend';
import { CloudMapNav, countOf, shortMoney, TypeIcon, typeLabel } from './parts';
import { ResourceDetail } from './ResourceDrawer';
import { diagramConfigOf, LIST_FILTERS, mapHref, mapQueryOf, mapStateOfDiagram, type MapState } from './state';

const VIEW_META: Record<MapView, { label: string; icon: ReactNode }> = {
  blueprint: { label: 'Blueprint', icon: <LayoutGrid /> },
  isometric: { label: 'Isometric', icon: <Box /> },
  hostmap: { label: 'Host map', icon: <Hexagon /> },
  service: { label: 'Service', icon: <Workflow /> },
};
const VIEW_OPTIONS = (Object.keys(VIEW_META) as MapView[]).map((v) => ({ value: v, label: VIEW_META[v].label, icon: VIEW_META[v].icon }));
/** Views where nodes, notes and planned resources can be dragged. */
const editableView = (v: MapView) => v === 'blueprint' || v === 'service';
const network = (v: MapView) => v === 'blueprint' || v === 'isometric';
const FILTER_KEYS = new Set<string>([...LIST_FILTERS, 'tag', 'untagged', 'noOwner']);
const NOTE_W = 190;
const PLANNED = { w: 168, h: 44 };

const copyName = (name: string) => `${name} (copy)`.slice(0, 200);
const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

function money(v: number, currency: string): string {
  try {
    const digits = v < 100 ? 2 : 0;
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
  } catch {
    return `${currency} ${v.toFixed(0)}`;
  }
}

/** JSON with sorted keys, so equal drafts compare equal. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

// ---------------------------------------------------------------- list

/** Saved diagrams: live, annotated views of the map. */
export default function Diagrams() {
  useDocumentTitle('Diagrams');
  const diagrams = useDiagrams();
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const remove = useAction((id: string) => cloudMapApi.deleteDiagram(id), { invalidate: [['cloud-map', 'diagrams']], success: 'Diagram deleted' });
  const duplicate = useAction((d: SavedDiagram) => cloudMapApi.createDiagram({ name: copyName(d.name), description: d.description || undefined, config: d.config }), {
    invalidate: [['cloud-map', 'diagrams']],
    success: 'Diagram duplicated',
    onSuccess: (d) => navigate(`/cloud-map/diagrams/${d.id}`),
  });
  const onDelete = async (d: SavedDiagram) => {
    const ok = await confirmDialog({
      title: `Delete ${d.name}?`,
      message: 'The diagram with its notes, planned resources and layout is removed. The inventory is not affected.',
      confirmLabel: 'Delete diagram',
      danger: true,
    });
    if (ok) remove.mutate(d.id);
  };

  let body: ReactNode;
  if (diagrams.isPending) body = <LoadingState label="Loading diagrams" />;
  else if (diagrams.isError) body = <ErrorState error={diagrams.error} onRetry={() => void diagrams.refetch()} />;
  else if (!diagrams.data.length)
    body = (
      <Card>
        <EmptyState
          icon={<Shapes />}
          title="No diagrams yet"
          description="Arrange the map the way you want it (view, grouping, filters and overlays), then choose Export › Save as diagram. Diagrams stay live and can carry notes, planned resources and a cost estimate."
          action={
            <ButtonLink to="/cloud-map" size="sm" variant="primary" icon={<MapIcon />}>
              Open the map
            </ButtonLink>
          }
        />
      </Card>
    );
  else
    body = (
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {diagrams.data.map((d) => (
          <DiagramCard key={d.id} d={d} canWrite={canWrite} onDelete={() => void onDelete(d)} onDuplicate={() => duplicate.mutate(d)} />
        ))}
      </div>
    );

  return (
    <div>
      <PageHeader
        title="Diagrams"
        icon={<Shapes />}
        description="Saved views of the live map with notes, planned resources and a cost estimate: architecture reviews, runbooks and change plans."
        actions={
          <ButtonLink to="/cloud-map" size="sm" icon={<MapIcon />}>
            Open the map
          </ButtonLink>
        }
      />
      <CloudMapNav />
      {body}
    </div>
  );
}

function scopeOf(c: DiagramConfig): string {
  if (c.view === 'service') return c.filters.focus ?? 'All services';
  return c.groupBy.length ? c.groupBy.map(levelLabel).join(' › ') : 'Default grouping';
}

function DiagramCard({ d, canWrite, onDelete, onDuplicate }: { d: SavedDiagram; canWrite: boolean; onDelete(): void; onDuplicate(): void }) {
  const c = d.config;
  const meta = VIEW_META[c.view];
  const filters = Object.keys(c.filters).filter((k) => FILTER_KEYS.has(k)).length;
  const moved = Object.keys(c.positions).length;
  return (
    <Card className="relative flex flex-col p-4 transition-colors hover:border-zinc-700">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent-500/10 text-accent-300 [&_svg]:size-4">{meta.icon}</span>
        <div className="min-w-0 flex-1">
          <Link to={`/cloud-map/diagrams/${d.id}`} className="block truncate text-[13px] font-semibold text-zinc-100 after:absolute after:inset-0 after:rounded-xl hover:underline">
            {d.name}
          </Link>
          <div className="truncate text-xs text-zinc-500">
            {meta.label} · {scopeOf(c)}
          </div>
        </div>
        <div className="relative z-10 -mt-1 -mr-1">
          <Menu
            trigger={({ toggle }) => (
              <IconButton label={`Actions for ${d.name}`} onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
            items={[
              { label: 'Open in map', icon: <MapIcon />, href: mapHref(mapStateOfDiagram(c)) },
              ...(canWrite
                ? [
                    { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
                    'divider' as const,
                    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete },
                  ]
                : []),
            ]}
          />
        </div>
      </div>
      <p className={clsx('mt-3 line-clamp-2 text-xs leading-relaxed', d.description ? 'text-zinc-400' : 'text-zinc-600')}>{d.description || 'No description'}</p>
      <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
        {filters > 0 && <Badge>{countOf(filters, 'filter')}</Badge>}
        {c.notes.length > 0 && (
          <Badge tone="amber" icon={<StickyNote />}>
            {countOf(c.notes.length, 'note')}
          </Badge>
        )}
        {c.planned.length > 0 && (
          <Badge tone="sky" icon={<PackagePlus />}>
            {c.planned.length} planned
          </Badge>
        )}
        {moved > 0 && <Badge>{countOf(moved, 'moved node')}</Badge>}
        {c.hidden.length > 0 && <Badge>{c.hidden.length} hidden</Badge>}
        <span className="ml-auto text-[11px] whitespace-nowrap text-zinc-500">
          Updated <RelativeTime value={d.updatedAt} />
        </span>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- editor

/** One saved diagram: the live map it describes with its layout edits, notes, planned resources and estimate. */
export function DiagramEditor() {
  const { id } = useParams();
  const q = useDiagram(id);
  useDocumentTitle(q.data?.name ?? 'Diagram');
  if (q.isPending) return <LoadingState label="Loading the diagram" />;
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <div>
          <PageHeader title="Diagram not found" back={{ to: '/cloud-map/diagrams', label: 'Diagrams' }} />
          <Card>
            <EmptyState
              icon={<Shapes />}
              title="This diagram does not exist"
              description="It may have been deleted."
              action={
                <ButtonLink to="/cloud-map/diagrams" size="sm">
                  All diagrams
                </ButtonLink>
              }
            />
          </Card>
        </div>
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  return <Editor key={q.data.id} saved={q.data} />;
}

interface Draft {
  name: string;
  description: string;
  config: DiagramConfig;
}
const draftOf = (d: SavedDiagram): Draft => ({ name: d.name, description: d.description, config: d.config });

function Editor({ saved }: { saved: SavedDiagram }) {
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canvas = useRef<CanvasHandle>(null);
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState<Draft>(() => draftOf(saved));
  const [selected, setSelected] = useState<string | null>(null);
  const [showEstimate, setShowEstimate] = useState(false);
  const [noteEdit, setNoteEdit] = useState<DiagramNote | 'new' | null>(null);
  const [plannedEdit, setPlannedEdit] = useState<PlannedResource | 'new' | null>(null);
  const [details, setDetails] = useState(false);
  const leaving = useRef(false);

  const config = draft.config;
  const dirty = canWrite && stableJson(draft) !== stableJson(draftOf(base));
  useLeaveGuard(dirty, leaving);

  const state = mapStateOfDiagram(config);
  const query = mapQueryOf(state);
  const mapQ = useCloudMap(query);
  const map = mapQ.data;
  const hidden = useMemo(() => new Set(config.hidden), [config.hidden]);
  const editable = canWrite && editableView(config.view);

  const setConfig = (fn: (c: DiagramConfig) => DiagramConfig) => setDraft((d) => ({ ...d, config: fn(d.config) }));
  /** Applies a map-state change (view, grouping, filters, overlays) and keeps the diagram's own additions. */
  const updateMap = (patch: Partial<MapState>) =>
    setConfig((c) => {
      const s = { ...mapStateOfDiagram(c), ...patch };
      return { ...diagramConfigOf(s, effectiveGroupBy(s)), positions: c.positions, notes: c.notes, planned: c.planned, hidden: c.hidden };
    });
  const setView = (view: MapView) => {
    if (view === state.view) return;
    const keepGrouping = network(view) && network(state.view);
    updateMap({ view, expand: [], focus: null, ...(keepGrouping ? {} : { groupBy: null, preset: null, workloads: null }) });
  };

  const nodeOfResource = (rid: string) => map?.layout.nodes.find((n) => n.resourceId === rid || n.aggregate?.ids.includes(rid));
  const selectedNode = selected ? nodeOfResource(selected) : undefined;
  const pinTarget = selected && selectedNode && !hidden.has(selectedNode.id) && editable ? { id: selected, name: map?.resources[selected]?.name ?? selectedNode.label } : null;
  const center = () => canvas.current?.center() ?? { x: 0, y: 0 };

  const layer: DiagramLayer = {
    positions: config.positions,
    hidden,
    notes: config.notes,
    planned: config.planned,
    editable,
    onMove: (kind, id, x, y) =>
      setConfig((c) =>
        kind === 'node'
          ? { ...c, positions: { ...c.positions, [id]: { x, y } } }
          : kind === 'note'
            ? { ...c, notes: c.notes.map((n) => (n.id === id ? { ...n, x, y } : n)) }
            : { ...c, planned: c.planned.map((p) => (p.id === id ? { ...p, x, y } : p)) },
      ),
    onNoteClick: canWrite ? (id) => setNoteEdit(config.notes.find((n) => n.id === id) ?? null) : undefined,
    onPlannedClick: canWrite ? (id) => setPlannedEdit(config.planned.find((p) => p.id === id) ?? null) : undefined,
  };

  /** A pinned note's position as a free-standing note (its node's corner plus the offset). */
  const unpin = (n: DiagramNote): DiagramNote => {
    const node = n.resourceId ? nodeOfResource(n.resourceId) : undefined;
    const at = node ? (config.positions[node.id] ?? { x: node.x, y: node.y }) : { x: 0, y: 0 };
    return { id: n.id, text: n.text, x: at.x + n.x, y: at.y + n.y, resourceId: null };
  };
  const saveNote = (text: string, pin: boolean) => {
    if (noteEdit === 'new') {
      const c = center();
      const note: DiagramNote =
        pin && pinTarget && selectedNode
          ? { id: newId('note'), text, resourceId: pinTarget.id, x: selectedNode.w + 28, y: -10 }
          : { id: newId('note'), text, x: Math.round(c.x - NOTE_W / 2), y: Math.round(c.y - 30) };
      setConfig((cf) => ({ ...cf, notes: [...cf.notes, note] }));
    } else if (noteEdit) {
      setConfig((cf) => ({ ...cf, notes: cf.notes.map((n) => (n.id !== noteEdit.id ? n : !pin && n.resourceId ? { ...unpin(n), text } : { ...n, text })) }));
    }
    setNoteEdit(null);
  };
  const savePlanned = (p: Pick<PlannedResource, 'type' | 'name' | 'monthly'>) => {
    if (plannedEdit === 'new') {
      const c = center();
      setConfig((cf) => ({ ...cf, planned: [...cf.planned, { ...p, id: newId('planned'), x: Math.round(c.x - PLANNED.w / 2), y: Math.round(c.y - PLANNED.h / 2) }] }));
    } else if (plannedEdit) {
      const id = plannedEdit.id;
      setConfig((cf) => ({ ...cf, planned: cf.planned.map((x) => (x.id === id ? { ...x, ...p } : x)) }));
    }
    setPlannedEdit(null);
  };
  const hideSelected = () => {
    if (!selectedNode) return;
    const id = selectedNode.id;
    setConfig((c) => ({ ...c, hidden: [...c.hidden, id] }));
    setSelected(null);
  };

  const save = useAction(() => cloudMapApi.updateDiagram(base.id, { name: draft.name.trim(), description: draft.description.trim(), config: draft.config }), {
    invalidate: [['cloud-map', 'diagrams']],
    success: 'Diagram saved',
    onSuccess: (d) => {
      qc.setQueryData(['cloud-map', 'diagram', d.id], d);
      setBase(d);
      setDraft(draftOf(d));
    },
  });
  const remove = useAction(() => cloudMapApi.deleteDiagram(base.id), {
    invalidate: [['cloud-map', 'diagrams']],
    success: 'Diagram deleted',
    onSuccess: () => {
      leaving.current = true;
      navigate('/cloud-map/diagrams');
    },
  });
  const duplicate = useAction(() => cloudMapApi.createDiagram({ name: copyName(draft.name), description: draft.description.trim() || undefined, config: draft.config }), {
    invalidate: [['cloud-map', 'diagrams']],
    success: (d) => `Saved as ${d.name}`,
    onSuccess: (d) => navigate(`/cloud-map/diagrams/${d.id}`),
  });
  const onDelete = async () => {
    const ok = await confirmDialog({ title: `Delete ${draft.name}?`, message: 'The diagram with its notes, planned resources and layout is removed. The inventory is not affected.', confirmLabel: 'Delete diagram', danger: true });
    if (ok) remove.mutate();
  };
  const exportImage = async (kind: 'svg' | 'png') => {
    const svg = canvas.current?.svg();
    if (!svg) return;
    const b = canvas.current!.bounds();
    try {
      if (kind === 'svg') downloadSvg(svg, b, draft.name);
      else await downloadPng(svg, b, draft.name);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The export failed');
    }
  };

  // Save with Ctrl/Cmd+S.
  const saveRef = useRef<() => void>(() => {});
  saveRef.current = () => dirty && !save.isPending && draft.name.trim() && save.mutate();
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const moved = Object.keys(config.positions).length;
  const firstHint = editable && !moved && !config.notes.length && !config.planned.length;
  const serviceOptions = [{ value: '', label: 'All services' }, ...[...(map?.services ?? []), ...(state.focus && !map?.services?.includes(state.focus) ? [state.focus] : [])].map((x) => ({ value: x, label: x }))];
  const fitKey = mapQ.isPlaceholderData ? undefined : stableJson([config.view, config.groupBy, config.filters]);
  const panel = selected ? 'resource' : showEstimate && map ? 'estimate' : null;
  const estimate = useEstimate(map, hidden, config.planned);
  const inset = panel ? 372 : 0;

  const meta = (
    <>
      <span className="inline-flex items-center gap-1 [&_svg]:size-3.5">
        {VIEW_META[config.view].icon}
        {VIEW_META[config.view].label} · {scopeOf(config)}
      </span>
      <span className="text-zinc-700">·</span>
      <span>
        Saved <RelativeTime value={base.updatedAt} />
      </span>
      {dirty && (
        <Badge tone="amber" className="ml-1">
          Unsaved changes
        </Badge>
      )}
    </>
  );

  const actions = (
    <>
      {dirty && (
        <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => setDraft(draftOf(base))}>
          Discard
        </Button>
      )}
      <ButtonLink to={mapHref(state)} size="sm" icon={<MapIcon />}>
        Open in map
      </ButtonLink>
      <Menu
        trigger={({ toggle, open }) => (
          <Button size="sm" className="w-7 px-0" icon={<MoreHorizontal />} onClick={toggle} aria-expanded={open} aria-label="More actions" title="More actions" />
        )}
        items={[
          ...(canWrite ? [{ label: 'Edit name and description…', icon: <Pencil />, onClick: () => setDetails(true) }, { label: 'Duplicate', icon: <Copy />, onClick: () => duplicate.mutate(), hint: dirty ? 'With your changes' : undefined }] : []),
          { label: 'SVG image', icon: <FileDown />, onClick: () => void exportImage('svg'), disabled: !map },
          { label: 'PNG image', icon: <ImageDown />, onClick: () => void exportImage('png'), disabled: !map, hint: '2x' },
          ...(canWrite ? ['divider' as const, { label: 'Delete diagram', icon: <Trash2 />, danger: true, onClick: () => void onDelete() }] : []),
        ]}
      />
      {canWrite && (
        <Button size="sm" variant="primary" icon={<Save />} disabled={!dirty || !draft.name.trim()} loading={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
      )}
    </>
  );

  let body: ReactNode;
  if (!map && mapQ.isError) body = <ErrorState error={mapQ.error} onRetry={() => void mapQ.refetch()} className="flex-1 rounded-xl border border-zinc-800" />;
  else if (!map) body = <LoadingState label="Drawing the diagram" className="flex-1 rounded-xl border border-zinc-800" />;
  else
    body = (
      <div className="relative isolate min-h-[420px] flex-1">
        <MapCanvas
          map={map}
          handle={canvas}
          className="size-full"
          selected={selected}
          hostFill={state.fill}
          fitKey={fitKey}
          inset={inset}
          insetTop={firstHint || (canWrite && !editableView(config.view)) ? 40 : 0}
          diagram={layer}
          onSelect={setSelected}
          onExpand={(nodeId) => updateMap({ expand: state.expand.includes(nodeId) ? state.expand : [...state.expand, nodeId] })}
          onBackground={() => selected && setSelected(null)}
        />
        <div className="pointer-events-none absolute top-3 left-3 z-[5] flex flex-wrap items-start gap-1.5" style={{ right: inset + 12 }}>
          {canWrite && !editableView(config.view) && (
            <Hint>Switch to the blueprint or service view to move nodes and add notes or planned resources.</Hint>
          )}
          {firstHint && <Hint>Drag nodes to arrange them. Add notes and planned resources from the toolbar.</Hint>}
          {mapQ.isFetching && mapQ.isPlaceholderData && (
            <Hint>
              <RefreshCw className="size-3 animate-spin" />
              Updating…
            </Hint>
          )}
        </div>
        <MapLegend map={map} hostFill={state.fill} hours={state.hours} className="absolute bottom-3 left-14 z-[5] max-h-[calc(100%-1.5rem)]" />
        {panel && (
          <aside
            className="absolute top-3 right-3 bottom-3 z-20 w-[min(360px,calc(100%-1.5rem))] overflow-y-auto overscroll-contain rounded-xl border border-zinc-800 bg-zinc-900/95 shadow-2xl shadow-black/50 backdrop-blur"
            aria-label={panel === 'resource' ? 'Resource details' : 'Cost estimate'}
          >
            {panel === 'resource' ? (
              <ResourceDetail id={selected!} onSelect={setSelected} onClose={() => setSelected(null)} />
            ) : (
              <EstimatePanel q={estimate} planned={config.planned} onClose={() => setShowEstimate(false)} />
            )}
          </aside>
        )}
      </div>
    );

  return (
    <div className="flex min-h-[640px] flex-col lg:h-[calc(100dvh-6.5rem)]">
      <PageHeader title={draft.name || 'Untitled diagram'} description={draft.description || undefined} icon={<Shapes />} back={{ to: '/cloud-map/diagrams', label: 'Diagrams' }} meta={meta} actions={actions} />
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <SegmentedControl size="sm" options={VIEW_OPTIONS} value={config.view} onChange={setView} />
        {config.view === 'service' ? (
          <Select inputSize="sm" className="w-52" aria-label="Service" value={state.focus ?? ''} options={serviceOptions} onChange={(e) => updateMap({ focus: e.target.value || null, expand: [] })} />
        ) : (
          <GroupByControl state={state} update={updateMap} />
        )}
        <FilterControl filters={state.filters} onChange={(filters) => updateMap({ filters })} />
        <FilterChips filters={state.filters} onChange={(filters) => updateMap({ filters })} />
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <OverlayBar state={state} update={updateMap} />
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {canWrite && (
            <>
              <Button size="sm" icon={<StickyNote />} disabled={!editable || !map} onClick={() => setNoteEdit('new')}>
                Note
              </Button>
              <Button size="sm" icon={<PackagePlus />} disabled={!editable || !map} onClick={() => setPlannedEdit('new')}>
                Planned resource
              </Button>
              {selectedNode && !hidden.has(selectedNode.id) && (
                <Button size="sm" icon={<EyeOff />} onClick={hideSelected}>
                  Hide {selectedNode.aggregate ? 'group' : 'resource'}
                </Button>
              )}
              {config.hidden.length > 0 && (
                <Button size="sm" variant="ghost" onClick={() => setConfig((c) => ({ ...c, hidden: [] }))}>
                  Show hidden ({config.hidden.length})
                </Button>
              )}
              {moved > 0 && (
                <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={() => setConfig((c) => ({ ...c, positions: {} }))}>
                  Reset layout
                </Button>
              )}
            </>
          )}
          <Button
            size="sm"
            variant={panel === 'estimate' ? 'secondary' : 'ghost'}
            icon={<Calculator />}
            aria-pressed={panel === 'estimate'}
            title="Monthly cost of what the diagram draws"
            onClick={() => (selected ? (setSelected(null), setShowEstimate(true)) : setShowEstimate((v) => !v))}
          >
            Estimate
            {estimate.data && <span className="tabular text-zinc-400">{shortMoney(estimate.data.total, estimate.data.currency)}/mo</span>}
          </Button>
        </div>
      </div>
      {body}
      {noteEdit && (
        <NoteModal
          note={noteEdit === 'new' ? null : noteEdit}
          pinTarget={noteEdit === 'new' ? pinTarget : null}
          pinnedTo={noteEdit !== 'new' && noteEdit.resourceId ? (map?.resources[noteEdit.resourceId]?.name ?? noteEdit.resourceId) : null}
          onSave={saveNote}
          onDelete={noteEdit === 'new' ? undefined : () => (setConfig((c) => ({ ...c, notes: c.notes.filter((n) => n.id !== noteEdit.id) })), setNoteEdit(null))}
          onClose={() => setNoteEdit(null)}
        />
      )}
      {plannedEdit && (
        <PlannedModal
          item={plannedEdit === 'new' ? null : plannedEdit}
          onSave={savePlanned}
          onDelete={plannedEdit === 'new' ? undefined : () => (setConfig((c) => ({ ...c, planned: c.planned.filter((p) => p.id !== plannedEdit.id) })), setPlannedEdit(null))}
          onClose={() => setPlannedEdit(null)}
        />
      )}
      {details && (
        <DetailsModal
          diagram={base}
          onSaved={(d) => {
            qc.setQueryData(['cloud-map', 'diagram', d.id], d);
            setBase(d);
            setDraft((cur) => ({ ...cur, name: d.name, description: d.description }));
            setDetails(false);
          }}
          onClose={() => setDetails(false)}
        />
      )}
    </div>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return (
    <div className="pointer-events-auto flex min-h-7 items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-900/90 px-2.5 py-1 text-[11px] font-medium text-zinc-400 shadow-lg backdrop-blur">
      {children}
    </div>
  );
}

/**
 * While `active`, asks before in-app navigation leaves the page and before the tab closes. The app
 * uses a BrowserRouter (no blocker API), so this wraps its navigator; browser back is not caught.
 */
function useLeaveGuard(active: boolean, skip: RefObject<boolean>) {
  const { navigator } = useContext(UNSAFE_NavigationContext);
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const nav = navigator as RouterNavigator;
    const { push, replace } = nav;
    let asking = false;
    const guard =
      (go: RouterNavigator['push']): RouterNavigator['push'] =>
      (to, state, opts) => {
        const target = typeof to === 'string' ? new URL(to, window.location.href).pathname : (to.pathname ?? window.location.pathname);
        if (skip.current || target === window.location.pathname) return go(to, state, opts);
        if (asking) return;
        asking = true;
        void confirmDialog({
          title: 'Leave without saving?',
          message: 'Your changes to this diagram have not been saved and will be lost.',
          confirmLabel: 'Leave page',
          cancelLabel: 'Keep editing',
          danger: true,
        }).then((ok) => {
          asking = false;
          if (!ok) return;
          nav.push = push;
          nav.replace = replace;
          go(to, state, opts);
        });
      };
    nav.push = guard(push);
    nav.replace = guard(replace);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      nav.push = push;
      nav.replace = replace;
    };
  }, [active, navigator, skip]);
}

// ---------------------------------------------------------------- estimate

const BASIS_LABELS = { actual: 'Billed', list: 'List price', override: 'Your estimate', unknown: 'No price' } as const;

/** The monthly cost of what the diagram draws: billed cost where there is cost data, list-price hints otherwise, plus planned resources. */
/** The monthly cost of what the diagram draws: the visible resources (with aggregate members and group containers) and the planned ones. */
function useEstimate(map: MapResponse | undefined, hidden: ReadonlySet<string>, planned: PlannedResource[]) {
  const ids = useMemo(() => {
    const out = new Set<string>();
    for (const n of map?.layout.nodes ?? []) {
      if (hidden.has(n.id)) continue;
      if (n.resourceId) out.add(n.resourceId);
      for (const id of n.aggregate?.ids ?? []) out.add(id);
    }
    for (const g of map?.layout.groups ?? []) if (g.resourceId) out.add(g.resourceId);
    return [...out].sort().slice(0, 5000);
  }, [map, hidden]);
  const plannedKey = planned.map((p) => [p.id, p.type, p.name, p.monthly ?? null]);
  return useQuery({
    queryKey: ['cloud-map', 'estimate', ids, plannedKey],
    queryFn: () => cloudMapApi.estimate({ resourceIds: ids, planned }),
    placeholderData: keepPreviousData,
    enabled: Boolean(map),
  });
}

function EstimatePanel({ q, planned, onClose }: { q: ReturnType<typeof useEstimate>; planned: PlannedResource[]; onClose(): void }) {
  const plannedIds = new Set(planned.map((p) => p.id));
  const data = q.data;

  let content: ReactNode;
  if (!data && q.isError) content = <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  else if (!data) content = <LoadingState label="Estimating" />;
  else {
    const existing = data.lines.filter((l) => !plannedIds.has(l.id));
    const added = data.lines.filter((l) => plannedIds.has(l.id));
    const sum = (ls: typeof data.lines) => ls.reduce((s, l) => s + l.monthly, 0);
    const by = (b: keyof typeof BASIS_LABELS) => existing.filter((l) => l.basis === b).length;
    const existingTotal = sum(existing);
    const plannedTotal = sum(added);
    const share = data.total > 0 ? (existingTotal / data.total) * 100 : 100;
    const top = data.lines.filter((l) => l.monthly > 0).slice(0, 10);
    content = (
      <div className="space-y-4 p-4 pt-0">
        <div>
          <div className="tabular text-2xl font-semibold text-zinc-50">
            {money(data.total, data.currency)}
            <span className="ml-1 text-sm font-normal text-zinc-500">/ month</span>
          </div>
          <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div className="bg-accent-500" style={{ width: `${share}%` }} />
            <div className="bg-sky-400" style={{ width: `${100 - share}%` }} />
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
            <div>
              <dt className="flex items-center gap-1.5 text-zinc-500">
                <span className="size-2 rounded-full bg-accent-500" /> Existing · {formatCount(existing.length)}
              </dt>
              <dd className="tabular mt-0.5 font-medium text-zinc-200">{money(existingTotal, data.currency)}</dd>
            </div>
            <div>
              <dt className="flex items-center gap-1.5 text-zinc-500">
                <span className="size-2 rounded-full bg-sky-400" /> Planned · {formatCount(added.length)}
              </dt>
              <dd className="tabular mt-0.5 font-medium text-zinc-200">{money(plannedTotal, data.currency)}</dd>
            </div>
          </dl>
          <p className="mt-2 text-[11px] text-zinc-500">
            {[by('actual') && `${by('actual')} billed`, by('list') && `${by('list')} at list price`, by('unknown') && `${by('unknown')} without a price`].filter(Boolean).join(' · ') || 'Nothing priced yet'}
          </p>
        </div>
        {top.length > 0 && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Largest items</div>
            <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
              {top.map((l) => (
                <li key={l.id} className="flex items-center gap-2 px-2.5 py-1.5">
                  <TypeIcon type={l.type} size={13} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-zinc-200">{l.name}</span>
                    <span className={clsx('block text-[10.5px]', plannedIds.has(l.id) ? 'text-sky-300' : 'text-zinc-500')}>
                      {plannedIds.has(l.id) ? 'Planned' : typeLabel(l.type)} · {BASIS_LABELS[l.basis]}
                    </span>
                  </span>
                  <span className="tabular text-xs text-zinc-300">{shortMoney(l.monthly, data.currency)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-[11px] leading-relaxed text-zinc-500">
          Billed amounts are the last 30 days of cost data. List prices are rough on-demand hints for resources without cost data and for planned ones. Hidden nodes are left out.
        </p>
      </div>
    );
  }
  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
        <div className="flex items-center gap-2 text-[13px] font-semibold text-zinc-100">
          <Calculator className="size-4 text-zinc-500" />
          Cost estimate
          {q.isFetching && <RefreshCw className="size-3 animate-spin text-zinc-500" />}
        </div>
        <IconButton label="Close the estimate" size="sm" onClick={onClose}>
          <X />
        </IconButton>
      </div>
      {content}
    </div>
  );
}

const formatCount = (n: number) => countOf(n, 'item');

// ---------------------------------------------------------------- modals

function NoteModal({
  note,
  pinTarget,
  pinnedTo,
  onSave,
  onDelete,
  onClose,
}: {
  note: DiagramNote | null;
  /** The selected resource a new note can be pinned to. */
  pinTarget: { id: string; name: string } | null;
  /** The resource an existing note is pinned to. */
  pinnedTo: string | null;
  onSave(text: string, pin: boolean): void;
  onDelete?(): void;
  onClose(): void;
}) {
  const [text, setText] = useState(note?.text ?? '');
  const [pin, setPin] = useState(note ? Boolean(note.resourceId) : Boolean(pinTarget));
  const ok = text.trim().length > 0 && text.length <= 2000;
  const submit = () => ok && onSave(text.trim(), pin);
  return (
    <Modal
      open
      onClose={onClose}
      title={note ? 'Edit note' : 'Add note'}
      icon={<StickyNote />}
      footer={
        <>
          {onDelete && (
            <Button variant="ghost" icon={<Trash2 />} className="mr-auto text-rose-300 hover:text-rose-200" onClick={onDelete}>
              Delete
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} onClick={submit}>
            {note ? 'Apply' : 'Add note'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Text" hint="Up to six lines show on the diagram.">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={2000} autoFocus placeholder="Failover to us-west-2 is manual: see the runbook." />
        </Field>
        {note && pinnedTo ? (
          <Checkbox checked={pin} onChange={setPin} label={`Pinned to ${pinnedTo}: follows it when it moves`} />
        ) : !note && pinTarget ? (
          <Checkbox checked={pin} onChange={setPin} label={`Pin to ${pinTarget.name}`} />
        ) : !note ? (
          <p className="text-xs text-zinc-500">Select a resource on the diagram first to pin the note to it.</p>
        ) : null}
      </form>
    </Modal>
  );
}

const PLANNED_TYPES: MultiOption[] = Object.entries(RESOURCE_TYPES)
  .filter(([, info]) => !info.container)
  .map(([type, info]) => ({
    value: type,
    label: info.label,
    group: type.includes('.') ? providerLabel(type.split('.')[0]!) : 'Other',
    icon: <TypeIcon type={type} size={14} />,
    hint: PRICE_HINTS[type] !== undefined ? `~${shortMoney(PRICE_HINTS[type]!)}/mo` : undefined,
  }))
  .sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.label.localeCompare(b.label));

function PlannedModal({
  item,
  onSave,
  onDelete,
  onClose,
}: {
  item: PlannedResource | null;
  onSave(p: Pick<PlannedResource, 'type' | 'name' | 'monthly'>): void;
  onDelete?(): void;
  onClose(): void;
}) {
  const [type, setType] = useState(item?.type ?? 'aws.ec2.instance');
  const [name, setName] = useState(item?.name ?? '');
  const [monthly, setMonthly] = useState<number | null>(item?.monthly ?? null);
  const hint = PRICE_HINTS[type];
  const ok = name.length <= 200 && Boolean(type);
  const submit = () => ok && onSave({ type, name: name.trim() || `New ${typeLabel(type)}`, monthly });
  return (
    <Modal
      open
      onClose={onClose}
      title={item ? 'Edit planned resource' : 'Add a planned resource'}
      description="Draw something that does not exist yet, for reviews and the cost estimate."
      icon={<PackagePlus />}
      footer={
        <>
          {onDelete && (
            <Button variant="ghost" icon={<Trash2 />} className="mr-auto text-rose-300 hover:text-rose-200" onClick={onDelete}>
              Delete
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} onClick={submit}>
            {item ? 'Apply' : 'Add to diagram'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Type">
          <MultiSelect single options={PLANNED_TYPES} value={[type]} onChange={(v) => v[0] && setType(v[0])} placeholder="Pick a resource type" />
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder={`New ${typeLabel(type)}`} autoFocus />
        </Field>
        <Field label="Monthly cost" hint={hint !== undefined ? `Leave empty to use the list-price hint (~${shortMoney(hint)}/month).` : 'No list-price hint for this type: leave empty to count it as unpriced.'}>
          <NumberInput value={monthly} min={0} max={1e9} onChange={setMonthly} placeholder={hint !== undefined ? String(hint) : '0'} />
        </Field>
      </form>
    </Modal>
  );
}

function DetailsModal({ diagram, onSaved, onClose }: { diagram: SavedDiagram; onSaved(d: SavedDiagram): void; onClose(): void }) {
  const [name, setName] = useState(diagram.name);
  const [description, setDescription] = useState(diagram.description);
  const save = useAction(() => cloudMapApi.updateDiagram(diagram.id, { name: name.trim(), description: description.trim() }), {
    invalidate: [['cloud-map', 'diagrams']],
    success: 'Details saved',
    onSuccess: onSaved,
  });
  const ok = name.trim().length > 0 && name.length <= 200;
  return (
    <Modal
      open
      onClose={onClose}
      title="Name and description"
      icon={<Pencil />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>
            Save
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
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} autoFocus />
        </Field>
        <Field label="Description">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} rows={3} />
        </Field>
      </form>
    </Modal>
  );
}
