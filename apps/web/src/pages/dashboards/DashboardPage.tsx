import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  BarChart3,
  Bell,
  Check,
  ChevronLeft,
  Clock,
  Copy,
  Download,
  Ellipsis,
  Expand,
  LayoutGrid,
  Link2,
  Lock,
  Pencil,
  Plus,
  Save,
  Shrink,
  StickyNote,
  Timer,
  TimerOff,
  Trash2,
  TriangleAlert,
  Tv,
  X,
} from 'lucide-react';
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, UNSAFE_NavigationContext, useNavigate, useParams, useSearchParams, type Navigator as RouterNavigator } from 'react-router';
import {
  ALL_VALUES,
  clampLayout,
  compactLayout,
  DASHBOARD_LIMITS,
  defaultWidgetOptions,
  firstFreeSpot,
  GRID_COLUMNS,
  layoutsOverlap,
  moveWidget,
  uniqueWidgetId,
  WIDGET_META,
  type Dashboard,
  type DashboardInput,
  type TemplateVariable,
  type Widget,
  type WidgetType,
} from '@shared/dashboards';
import { copyText, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Select, TagInput } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { relativeRangeLabel, TIME_PRESETS, TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, buttonClass, Card, IconButton } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useDashboardSharing } from '../dashshare/mount';
import { dashboardKeys, dashboardsApi, useDashboard, useDashboards } from './api';
import { FavoriteButton } from './DashboardList';
import { DashboardGrid } from './Grid';
import { dashboardInput, exportDashboard, renameVariableRefs, toggleFavorite, useFavorites, useVariableSelection, variableParam, variableUsage } from './lib';
import { VariableBar, VariableEditor } from './variables';
import { WidgetEditor } from './WidgetEditor';
import { WIDGET_ICONS, WidgetCard, widgetTitle, type WidgetActions, type WidgetContext } from './widgets';

const REFRESH_OPTIONS = [
  { key: 'off', label: 'Off', ms: null },
  { key: '10s', label: 'Every 10 seconds', ms: 10_000 },
  { key: '30s', label: 'Every 30 seconds', ms: 30_000 },
  { key: '1m', label: 'Every minute', ms: 60_000 },
  { key: '5m', label: 'Every 5 minutes', ms: 300_000 },
] as const;
type RefreshKey = (typeof REFRESH_OPTIONS)[number]['key'];
const DEFAULT_REFRESH: RefreshKey = '30s';
const TV_REFRESH_MS = 60_000;

const parseRefresh = (raw: string | null) => REFRESH_OPTIONS.find((o) => o.key === raw) ?? REFRESH_OPTIONS.find((o) => o.key === DEFAULT_REFRESH)!;

const PALETTE: Array<{ title: string; types: WidgetType[] }> = [
  { title: 'Charts and numbers', types: ['timeseries', 'query_value', 'toplist', 'table'] },
  { title: 'Events', types: ['log_stream', 'alert_list'] },
  { title: 'Reliability', types: ['monitor_summary', 'slo'] },
  { title: 'Context', types: ['note'] },
  { title: 'Workspace only', types: ['sql', 'plugin_datasource', 'plugin_panel'] },
];

/** JSON with sorted keys, so semantically equal drafts compare equal. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/**
 * While `active`, asks before in-app navigation leaves this page (other paths; search-parameter
 * changes such as the time range pass) and before the tab is closed or reloaded. The router is a
 * BrowserRouter, which has no blocker API, so this wraps its navigator. Browser back is not caught.
 */
function useLeaveGuard(active: boolean) {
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
        if (target === window.location.pathname) return go(to, state, opts);
        if (asking) return;
        asking = true;
        void confirmDialog({
          title: 'Leave without saving?',
          message: 'Your changes to this dashboard have not been saved and will be lost.',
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
  }, [active, navigator]);
}

export default function DashboardPage() {
  const { id } = useParams();
  const query = useDashboard(id);
  if (query.isLoading) return <LoadingState label="Loading dashboard…" />;
  if (!query.data) {
    if (query.error instanceof ApiError && query.error.status === 404)
      return (
        <Card className="mt-6">
          <EmptyState
            icon={<LayoutGrid />}
            title="Dashboard not found"
            description="It may have been deleted, or the link is wrong."
            action={
              <ButtonLink to="/dashboards" variant="primary">
                All dashboards
              </ButtonLink>
            }
          />
        </Card>
      );
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  }
  return <DashboardView key={query.data.id} dashboard={query.data} />;
}

interface EditState {
  /** The version editing started from: its `updatedAt` goes with the save (optimistic concurrency). */
  base: Dashboard;
  draft: DashboardInput;
}

interface EditorState {
  widget: Widget;
  isNew: boolean;
  /** Edit mode was entered just for this widget: closing the editor without changes leaves it again. */
  transient: boolean;
}

const GridWidget = memo(function GridWidget({
  widget,
  ctx,
  editing,
  actions,
  handleProps,
  dragging,
}: {
  widget: Widget;
  ctx: WidgetContext;
  editing: boolean;
  actions?: WidgetActions;
  handleProps?: HTMLAttributes<HTMLDivElement>;
  dragging: boolean;
}) {
  return <WidgetCard widget={widget} ctx={ctx} editing={editing} actions={actions} handleProps={handleProps} className={clsx(dragging && 'border-accent-500/50 bg-zinc-900')} />;
});

function DashboardView({ dashboard }: { dashboard: Dashboard }) {
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const favorites = useFavorites();
  const [params, setParams] = useSearchParams();
  const [edit, setEdit] = useState<EditState | null>(() =>
    canEdit && params.get('edit') === '1' ? { base: dashboard, draft: dashboardInput(dashboard) } : null,
  );
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [palette, setPalette] = useState(false);
  const [variablesOpen, setVariablesOpen] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ latest: Dashboard; draft: DashboardInput } | null>(null);

  const editing = edit !== null;
  const shown: DashboardInput = edit?.draft ?? dashboard;
  const tv = params.get('tv') === '1' && !editing;
  const refresh = parseRefresh(params.get('refresh'));
  const range = useTimeRange(shown.defaultRange, { refreshMs: tv ? TV_REFRESH_MS : refresh.ms });
  const { values, setValues } = useVariableSelection(shown.variables);
  const dirty = useMemo(() => edit !== null && stableJson(edit.draft) !== stableJson(dashboardInput(edit.base)), [edit]);
  const stale = edit !== null && edit.base.updatedAt !== dashboard.updatedAt;
  const titleError = edit && !edit.draft.title.trim() ? 'Give the dashboard a title' : null;
  const atLimit = shown.widgets.length >= DASHBOARD_LIMITS.widgets;
  useDocumentTitle(`${shown.title.trim() || 'Dashboard'}${tv ? ' (TV)' : ''}`);
  useLeaveGuard(dirty);

  // `?edit=1` (used by "New dashboard") opens edit mode once; it is not kept in the URL.
  useEffect(() => {
    if (params.get('edit') === null) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('edit');
        return next;
      },
      { replace: true },
    );
  }, [params, setParams]);

  const setParam = useCallback(
    (key: string, value: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  const ctx = useMemo<WidgetContext>(
    () => ({
      range: { from: range.from, to: range.to },
      values,
      variables: shown.variables,
      setVariables: setValues,
      onZoom: range.setAbsolute,
      syncId: `dashboard-${dashboard.id}`,
      tv,
    }),
    [range.from, range.to, range.setAbsolute, values, shown.variables, setValues, dashboard.id, tv],
  );
  const itemLabel = useCallback((w: Widget) => widgetTitle(w, values), [values]);

  // ------------------------------------------------------------ editing

  const current = () => edit?.draft ?? dashboardInput(dashboard);
  const commit = (draft: DashboardInput) => setEdit((e) => ({ base: e?.base ?? dashboard, draft }));
  const patchDraft = (patch: Partial<DashboardInput>) => setEdit((e) => e && { ...e, draft: { ...e.draft, ...patch } });
  const startEdit = () => setEdit((e) => e ?? { base: dashboard, draft: dashboardInput(dashboard) });
  const onGridChange = useCallback((widgets: Widget[]) => setEdit((e) => e && { ...e, draft: { ...e.draft, widgets } }), []);

  const openNew = (type: WidgetType) => {
    const meta = WIDGET_META[type];
    const taken = new Set(current().widgets.map((w) => w.id));
    const widget = { id: uniqueWidgetId(taken), type, title: '', layout: { x: 0, y: 0, w: meta.defW, h: meta.defH }, options: defaultWidgetOptions(type) } as Widget;
    setPalette(false);
    setEditor({ widget, isNew: true, transient: false });
  };

  const closeEditor = () => {
    if (editor?.transient && !dirty) setEdit(null);
    setEditor(null);
  };

  const saveWidget = (w: Widget) => {
    const d = current();
    const old = d.widgets.find((x) => x.id === w.id);
    if (old && stableJson(old) === stableJson(w)) return closeEditor();
    let widgets: Widget[];
    if (old) {
      const layout = clampLayout(w.layout, w.type);
      widgets = moveWidget(
        d.widgets.map((x) => (x.id === w.id ? { ...w, layout } : x)),
        w.id,
        layout,
        { resize: true },
      );
    } else {
      const size = clampLayout(w.layout, w.type);
      const spot = firstFreeSpot(
        d.widgets.map((x) => x.layout),
        size.w,
        size.h,
      );
      widgets = [...d.widgets, { ...w, layout: spot }];
    }
    commit({ ...d, widgets });
    setEditor(null);
    setFocusId(w.id);
  };

  const editWidget = (id: string) => {
    const w = current().widgets.find((x) => x.id === id);
    if (!w) return;
    startEdit();
    setEditor({ widget: w, isNew: false, transient: !edit });
  };

  const duplicateWidget = (id: string) => {
    const d = current();
    const src = d.widgets.find((w) => w.id === id);
    if (!src) return;
    if (d.widgets.length >= DASHBOARD_LIMITS.widgets) {
      toast.error(`A dashboard holds at most ${DASHBOARD_LIMITS.widgets} widgets`);
      return;
    }
    const { x, y, w, h } = src.layout;
    const right = { x: x + w, y, w, h };
    const target = right.x + w <= GRID_COLUMNS && !d.widgets.some((o) => layoutsOverlap(right, o.layout)) ? right : { x, y: y + h, w, h };
    const copy = {
      ...structuredClone(src),
      id: uniqueWidgetId(new Set(d.widgets.map((o) => o.id))),
      title: src.title ? `${src.title} (copy)`.slice(0, DASHBOARD_LIMITS.widgetTitle) : '',
      layout: target,
    } as Widget;
    commit({ ...d, widgets: moveWidget([...d.widgets, copy], copy.id, target) });
    setFocusId(copy.id);
    if (!edit) toast.info('Widget duplicated', { description: 'Save the dashboard to keep the copy.' });
  };

  const deleteWidget = (id: string) => {
    const d = current();
    const w = d.widgets.find((x) => x.id === id);
    if (!w) return;
    commit({ ...d, widgets: compactLayout(d.widgets.filter((x) => x.id !== id)) });
    if (!edit) toast.info(`Removed “${widgetTitle(w, values)}”`, { description: 'Save the dashboard to keep the change, or discard it to bring the widget back.' });
  };

  // Stable per widget, so the memoized widgets skip re-rendering while another one is dragged.
  const ops = useRef({ editWidget, duplicateWidget, deleteWidget });
  ops.current = { editWidget, duplicateWidget, deleteWidget };
  const actionCache = useRef(new Map<string, WidgetActions>());
  const actionsFor = (id: string) => {
    let a = actionCache.current.get(id);
    if (!a) {
      a = {
        onEdit: () => ops.current.editWidget(id),
        onDuplicate: () => ops.current.duplicateWidget(id),
        onDelete: () => ops.current.deleteWidget(id),
      };
      actionCache.current.set(id, a);
    }
    return a;
  };

  const applyVariables = (variables: TemplateVariable[], renames: Record<string, string>) => {
    const d = current();
    commit({ ...d, variables, widgets: renameVariableRefs(d.widgets, renames) });
    setVariablesOpen(false);
    // Selected values follow renamed variables; values of removed variables leave the URL.
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        const names = new Set(variables.map((v) => v.name));
        const moved = new Map<string, string>();
        for (const [from, to] of Object.entries(renames)) {
          const value = prev.get(variableParam(from));
          if (from === to || value === null) continue;
          moved.set(to, value);
          next.delete(variableParam(from));
        }
        for (const key of [...next.keys()]) if (key.startsWith('var_') && !names.has(key.slice(4))) next.delete(key);
        for (const [name, value] of moved) if (names.has(name)) next.set(variableParam(name), value);
        return next;
      },
      { replace: true },
    );
  };

  const save = useMutation({
    mutationFn: (v: { draft: DashboardInput; updatedAt: string }) => dashboardsApi.update(dashboard.id, { ...v.draft, updatedAt: v.updatedAt }),
    onSuccess: (saved) => {
      qc.setQueryData(dashboardKeys.one(saved.id), saved);
      void qc.invalidateQueries({ queryKey: dashboardKeys.list });
      setEdit(null);
      setConflict(null);
      toast.success('Dashboard saved');
    },
    onError: async (err, v) => {
      if (err instanceof ApiError && err.status === 409) {
        try {
          setConflict({ latest: await dashboardsApi.get(dashboard.id), draft: v.draft });
        } catch (e) {
          toast.error('Could not load the latest version', { description: errorMessage(e) });
        }
        return;
      }
      toast.error('Could not save the dashboard', { description: errorMessage(err) });
    },
  });
  const doSave = () => {
    if (!edit || titleError || save.isPending) return;
    save.mutate({ draft: { ...edit.draft, title: edit.draft.title.trim(), description: edit.draft.description.trim() }, updatedAt: edit.base.updatedAt });
  };
  const discard = async () => {
    if (
      dirty &&
      !(await confirmDialog({
        title: 'Discard your changes?',
        message: 'Everything you changed since you started editing is lost.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        danger: true,
      }))
    )
      return;
    setEdit(null);
    setFocusId(null);
  };

  const saveShortcut = useRef(doSave);
  saveShortcut.current = editor || palette || variablesOpen || conflict ? () => undefined : doSave;
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveShortcut.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  // ------------------------------------------------------------ dashboard actions

  const clone = useAction(() => dashboardsApi.clone(dashboard.id), {
    invalidate: [dashboardKeys.list],
    success: (d) => `Created “${d.title}”`,
    onSuccess: (d) => navigate(`/dashboards/${d.id}`),
  });
  const remove = useAction(() => dashboardsApi.remove(dashboard.id), {
    invalidate: [dashboardKeys.list],
    success: `Deleted “${dashboard.title}”`,
    onSuccess: () => {
      if (favorites.has(dashboard.id)) toggleFavorite(dashboard.id);
      navigate('/dashboards', { replace: true });
      qc.removeQueries({ queryKey: dashboardKeys.one(dashboard.id) });
    },
  });
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete “${dashboard.title}”?`,
      message: `The dashboard and its ${pluralize(dashboard.widgets.length, 'widget')} are deleted for everyone. Export it first if you may want it back.`,
      confirmLabel: 'Delete dashboard',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  const copyLink = () =>
    void copyText(window.location.href).then((ok) =>
      ok ? toast.success('Link copied', { description: 'It opens this dashboard with the same time range and variables.' }) : toast.error('Could not copy the link'),
    );

  const sharing = useDashboardSharing(dashboard, ctx.range, values);
  const moreItems: MenuItem[] = [
    ...(canEdit ? [{ label: 'Clone', icon: <Copy />, onClick: () => clone.mutate() }] : []),
    { label: 'Export JSON', icon: <Download />, onClick: () => exportDashboard(dashboard) },
    { label: 'Copy link', icon: <Link2 />, onClick: copyLink },
    ...sharing.menuItems,
    ...(canEdit ? ['divider' as const, { label: 'Delete dashboard', icon: <Trash2 />, danger: true, onClick: () => void confirmDelete() }] : []),
  ];

  if (tv) return <TvMode dashboard={shown} ctx={ctx} rangeLabel={range.label} onExit={() => setParam('tv', null)} />;

  const rangeOptions = [...new Set([...TIME_PRESETS, shown.defaultRange])].map((k) => ({ value: k, label: `Default: ${relativeRangeLabel(k)}` }));

  return (
    <>
      {edit && (
        <div className="sticky top-14 z-[15] -mx-4 -mt-6 mb-5 border-b border-accent-500/25 bg-zinc-950/90 px-4 py-2 backdrop-blur-md sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-accent-200">
              <Pencil className="size-3.5" />
              Editing
            </span>
            {dirty ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-amber-300">
                <span className="size-1.5 rounded-full bg-amber-400" />
                Unsaved changes
              </span>
            ) : (
              <span className="text-xs text-zinc-500">No changes yet</span>
            )}
            {stale && (
              <span className="inline-flex items-center gap-1 text-xs text-amber-300" title="Saving will ask whether to keep their version or yours.">
                <TriangleAlert className="size-3.5" />
                Someone saved a newer version
              </span>
            )}
            <span className="hidden text-[11px] text-zinc-600 lg:inline">Drag headers to move, corners to resize · arrow keys on a focused widget</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button size="sm" icon={<Plus />} disabled={atLimit} title={atLimit ? `At most ${DASHBOARD_LIMITS.widgets} widgets` : undefined} onClick={() => setPalette(true)}>
                Add widget
              </Button>
              <Select
                inputSize="sm"
                aria-label="Default time range"
                value={edit.draft.defaultRange}
                onChange={(e) => patchDraft({ defaultRange: e.target.value })}
                options={rangeOptions}
                className="w-48"
              />
              <Button size="sm" variant="ghost" onClick={() => void discard()}>
                {dirty ? 'Discard' : 'Done'}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={<Save />}
                loading={save.isPending}
                disabled={!dirty || Boolean(titleError)}
                title={titleError ?? 'Save (⌘S)'}
                onClick={doSave}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className="mb-4 flex flex-col gap-3">
        <Link to="/dashboards" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ChevronLeft className="size-3.5" />
          Dashboards
        </Link>
        <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <FavoriteButton id={dashboard.id} active={favorites.has(dashboard.id)} className="mt-1" />
            {edit ? (
              <HeaderFields draft={edit.draft} titleError={titleError} onChange={patchDraft} />
            ) : (
              <div className="min-w-0">
                <h1 className="truncate text-xl font-semibold tracking-tight text-zinc-50">{dashboard.title}</h1>
                {dashboard.description && <p className="mt-1 max-w-3xl text-[13px] leading-relaxed whitespace-pre-line text-zinc-500">{dashboard.description}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-zinc-500">
                  {dashboard.tags.length > 0 && (
                    <span className="flex flex-wrap gap-1">
                      {dashboard.tags.map((t) => (
                        <Link key={t} to={`/dashboards?tag=${encodeURIComponent(t)}`} title={`Dashboards tagged ${t}`}>
                          <Badge>{t}</Badge>
                        </Link>
                      ))}
                    </span>
                  )}
                  <span>{pluralize(dashboard.widgets.length, 'widget')}</span>
                  <span>
                    Updated <RelativeTime value={dashboard.updatedAt} />
                  </span>
                  {dashboard.createdBy && <span>Created by {dashboard.createdBy.name}</span>}
                </div>
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <TimeRangePicker value={range} liveControl={false} />
            <RefreshMenu
              value={refresh.key}
              disabled={!range.preset}
              onChange={(key) => setParam('refresh', key === DEFAULT_REFRESH ? null : key)}
            />
            {!edit && (
              <>
                {canEdit && (
                  <Button icon={<Pencil />} onClick={startEdit}>
                    Edit
                  </Button>
                )}
                {sharing.element}
                <IconButton label="TV mode" variant="secondary" onClick={() => setParam('tv', '1')}>
                  <Tv />
                </IconButton>
                <Menu
                  items={moreItems}
                  trigger={({ open, toggle }) => (
                    <IconButton label="More actions" variant="secondary" onClick={toggle} aria-expanded={open} aria-haspopup="menu">
                      <Ellipsis />
                    </IconButton>
                  )}
                />
              </>
            )}
          </div>
        </div>
        <VariableBar variables={shown.variables} values={values} range={ctx.range} onChange={setValues} onEdit={edit ? () => setVariablesOpen(true) : undefined} />
      </div>

      {shown.widgets.length > 0 ? (
        <DashboardGrid
          widgets={shown.widgets}
          editing={editing}
          onChange={editing ? onGridChange : undefined}
          focusId={focusId}
          itemLabel={itemLabel}
          renderItem={(w, p) => <GridWidget widget={w} ctx={ctx} editing={editing} actions={actionsFor(w.id)} handleProps={p.handleProps} dragging={p.dragging} />}
        />
      ) : edit ? (
        <button
          type="button"
          onClick={() => setPalette(true)}
          className="focus-ring flex h-56 w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-700 text-zinc-400 transition-colors hover:border-accent-500/50 hover:bg-accent-500/[0.03] hover:text-accent-200"
        >
          <Plus className="size-5" />
          <span className="text-[13px] font-medium">Add your first widget</span>
          <span className="text-xs text-zinc-500">Timeseries, top lists, tables, log streams, monitors, SLOs, alerts and notes</span>
        </button>
      ) : (
        <Card>
          <EmptyState
            icon={<LayoutGrid />}
            title="This dashboard has no widgets yet"
            description="Widgets share the dashboard's time range and template variables: chart metrics, logs and traces side by side with monitors, SLOs and alerts."
            action={
              canEdit && (
                <Button
                  variant="primary"
                  icon={<Plus />}
                  onClick={() => {
                    startEdit();
                    setPalette(true);
                  }}
                >
                  Add a widget
                </Button>
              )
            }
          />
        </Card>
      )}
      {edit && shown.widgets.length > 0 && (
        <button
          type="button"
          disabled={atLimit}
          onClick={() => setPalette(true)}
          className="focus-ring mt-3 flex h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500 transition-colors hover:border-accent-500/40 hover:text-accent-200 disabled:pointer-events-none disabled:opacity-50"
        >
          <Plus className="size-3.5" />
          {atLimit ? `This dashboard has the maximum of ${DASHBOARD_LIMITS.widgets} widgets` : 'Add widget'}
        </button>
      )}

      {palette && <WidgetPalette onPick={openNew} onClose={() => setPalette(false)} />}
      {editor && <WidgetEditor widget={editor.widget} isNew={editor.isNew} ctx={ctx} rangeLabel={range.label} onClose={closeEditor} onSave={saveWidget} />}
      {variablesOpen && edit && (
        <VariableEditor variables={edit.draft.variables} usage={variableUsage(edit.draft.widgets)} onClose={() => setVariablesOpen(false)} onApply={applyVariables} />
      )}
      {conflict && (
        <Modal
          open
          onClose={() => setConflict(null)}
          icon={<TriangleAlert />}
          title="Someone else saved this dashboard"
          description={
            <>
              A newer version was saved <RelativeTime value={conflict.latest.updatedAt} /> while you were editing. Keep their version, or overwrite it with yours.
            </>
          }
          footer={
            <>
              <Button variant="ghost" onClick={() => setConflict(null)}>
                Keep editing
              </Button>
              <Button
                onClick={() => {
                  qc.setQueryData(dashboardKeys.one(dashboard.id), conflict.latest);
                  setConflict(null);
                  setEdit(null);
                  toast.info('Loaded the latest version');
                }}
              >
                Reload their version
              </Button>
              <Button variant="danger" loading={save.isPending} onClick={() => save.mutate({ draft: conflict.draft, updatedAt: conflict.latest.updatedAt })}>
                Overwrite with mine
              </Button>
            </>
          }
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <VersionSummary label="Their version" version={conflict.latest} />
            <VersionSummary label="Your version" version={conflict.draft} />
          </div>
        </Modal>
      )}
    </>
  );
}

const editField =
  'w-full rounded-md border border-dashed border-zinc-700/80 bg-transparent px-2 transition-colors placeholder:text-zinc-600 hover:border-zinc-600 focus:border-solid focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none aria-invalid:border-rose-500/60';

function HeaderFields({ draft, titleError, onChange }: { draft: DashboardInput; titleError: string | null; onChange: (patch: Partial<DashboardInput>) => void }) {
  const dashboards = useDashboards();
  const suggestions = useMemo(() => [...new Set((dashboards.data ?? []).flatMap((d) => d.tags))].sort(), [dashboards.data]);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2 xl:max-w-3xl">
      <div>
        <input
          aria-label="Dashboard title"
          value={draft.title}
          maxLength={DASHBOARD_LIMITS.title}
          placeholder="Dashboard title"
          aria-invalid={Boolean(titleError) || undefined}
          onChange={(e) => onChange({ title: e.target.value })}
          className={clsx(editField, 'h-9 text-xl font-semibold tracking-tight text-zinc-50')}
        />
        {titleError && <p className="mt-1 text-xs text-rose-400">{titleError}</p>}
      </div>
      <textarea
        aria-label="Dashboard description"
        value={draft.description}
        maxLength={DASHBOARD_LIMITS.description}
        rows={1}
        placeholder="Add a description: what this dashboard is for and who reads it"
        onChange={(e) => onChange({ description: e.target.value })}
        className={clsx(editField, 'max-h-40 min-h-8 resize-none py-1.5 text-[13px] leading-relaxed text-zinc-300 [field-sizing:content]')}
      />
      <TagInput value={draft.tags} onChange={(tags) => onChange({ tags })} max={DASHBOARD_LIMITS.tags} suggestions={suggestions} placeholder="Add tags (team, service, env)…" />
    </div>
  );
}

function VersionSummary({ label, version }: { label: string; version: DashboardInput }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <div className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-1 truncate text-[13px] font-medium text-zinc-200">{version.title || 'Untitled'}</div>
      <div className="mt-0.5 text-xs text-zinc-500">
        {pluralize(version.widgets.length, 'widget')} · {pluralize(version.variables.length, 'variable')}
      </div>
    </div>
  );
}

function RefreshMenu({ value, disabled, onChange }: { value: RefreshKey; disabled: boolean; onChange: (key: RefreshKey) => void }) {
  const off = disabled || value === 'off';
  return (
    <Menu
      width="w-52"
      header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Auto-refresh</div>}
      items={REFRESH_OPTIONS.map((o) => ({
        label: o.label,
        icon: o.key === value ? <Check className="text-accent-300" /> : <span className="size-3.5" />,
        onClick: () => onChange(o.key),
      }))}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          onClick={toggle}
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Auto-refresh"
          title={disabled ? 'Auto-refresh applies to relative time ranges' : 'Auto-refresh'}
          className={clsx(buttonClass('secondary', 'md'), 'gap-1.5 px-2.5')}
        >
          {off ? <TimerOff className="size-3.5 text-zinc-500" /> : <Timer className="size-3.5 text-zinc-400" />}
          <span className="tabular text-xs">{off ? 'Off' : value}</span>
        </button>
      )}
    />
  );
}

const PALETTE_ICONS: Record<string, ReactNode> = {
  'Charts and numbers': <BarChart3 />,
  Events: <Bell />,
  Reliability: <Check />,
  Context: <StickyNote />,
  'Workspace only': <Lock />,
};

function WidgetPalette({ onPick, onClose }: { onPick: (type: WidgetType) => void; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} size="xl" icon={<Plus />} title="Add a widget" description="Pick a visualization. You can switch the type later in the widget editor.">
      <div className="flex flex-col gap-4">
        {PALETTE.map((group) => (
          <section key={group.title}>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase [&_svg]:size-3">
              {PALETTE_ICONS[group.title]}
              {group.title}
            </h3>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {group.types.map((t) => {
                const Icon = WIDGET_ICONS[t];
                const meta = WIDGET_META[t];
                return (
                  <button
                    key={t}
                    type="button"
                    data-autofocus={t === 'timeseries' ? true : undefined}
                    onClick={() => onPick(t)}
                    className="focus-ring group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-800/40"
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 transition-colors group-hover:bg-accent-500/15 group-hover:text-accent-200">
                      <Icon className="size-4" />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-zinc-100">{meta.label}</span>
                      <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{meta.description}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </Modal>
  );
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

/** Full-screen, read-only view for wall displays: big title, clock, 1-minute refresh; Esc leaves. */
function TvMode({ dashboard, ctx, rangeLabel, onExit }: { dashboard: DashboardInput; ctx: WidgetContext; rangeLabel: string; onExit: () => void }) {
  const now = useClock();
  const [fullscreen, setFullscreen] = useState(() => Boolean(document.fullscreenElement));
  const exit = useRef(onExit);
  exit.current = onExit;

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) exit.current();
    };
    const onFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFullscreen);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFullscreen);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else if (document.documentElement.requestFullscreen) void document.documentElement.requestFullscreen().catch(() => toast.error('This browser blocked full screen'));
    else toast.error('Full screen is not available in this browser');
  };

  return createPortal(
    <div className="fixed inset-0 z-[60] overflow-y-auto bg-zinc-950" role="dialog" aria-modal="true" aria-label={`${dashboard.title}, TV mode`}>
      <div className="mx-auto flex min-h-full max-w-[2560px] flex-col gap-5 px-6 py-5">
        <header className="flex items-start gap-6">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-3xl font-semibold tracking-tight text-zinc-50">{dashboard.title}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-zinc-400">
              <span className="inline-flex items-center gap-1.5">
                <Clock className="size-4 text-zinc-500" />
                {rangeLabel}
              </span>
              {dashboard.variables.map((v) => {
                const value = ctx.values[v.name] ?? v.default;
                return (
                  <span key={v.name}>
                    <span className="font-mono text-accent-300">${v.name}</span> <span className="text-zinc-200">{value === ALL_VALUES || !value ? 'All' : value}</span>
                  </span>
                );
              })}
              <span className="text-zinc-600">Refreshes every minute · Esc to exit</span>
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="tabular text-4xl leading-none font-semibold tracking-tight text-zinc-100">
              {now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
            </div>
            <div className="mt-1.5 text-sm text-zinc-500">{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <IconButton label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={toggleFullscreen}>
              {fullscreen ? <Shrink /> : <Expand />}
            </IconButton>
            <IconButton label="Exit TV mode" onClick={onExit}>
              <X />
            </IconButton>
          </div>
        </header>
        {dashboard.widgets.length ? (
          <DashboardGrid
            widgets={dashboard.widgets}
            editing={false}
            itemLabel={(w) => widgetTitle(w, ctx.values)}
            renderItem={(w) => <WidgetCard widget={w} ctx={ctx} />}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-lg text-zinc-500">This dashboard has no widgets yet.</div>
        )}
      </div>
    </div>,
    document.body,
  );
}
