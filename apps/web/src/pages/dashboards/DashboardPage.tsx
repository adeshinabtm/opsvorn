import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  Check,
  ChevronLeft,
  Clock,
  Copy,
  Download,
  Ellipsis,
  Expand,
  LayoutGrid,
  Link2,
  Pencil,
  Shrink,
  Timer,
  TimerOff,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  ALL_VALUES,
  DASHBOARD_LIMITS,
  ownWidgets,
  renameVariableRefs,
  variableUsage,
  type Dashboard,
  type DashboardInput,
  type TemplateVariable,
} from '@shared/dashboards';
import { copyText, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Select } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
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
import { useWidgetBoard } from './board';
import { FavoriteButton } from './DashboardList';
import { ConflictDialog, DraftHeader, EditBar } from './draft-parts';
import { stableJson, useLeaveGuard, useSaveShortcut } from './editing';
import { DashboardGrid } from './Grid';
import { dashboardInput, exportDashboard, toggleFavorite, useFavorites, useVariableSelection } from './lib';
import { Markdown } from './markdown';
import { VariableBar, VariableEditor } from './variables';
import { WidgetCard, widgetTitle, type WidgetContext } from './widgets';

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

function DashboardView({ dashboard }: { dashboard: Dashboard }) {
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const favorites = useFavorites();
  const [params, setParams] = useSearchParams();
  const [edit, setEdit] = useState<EditState | null>(() =>
    canEdit && params.get('edit') === '1' ? { base: dashboard, draft: dashboardInput(dashboard) } : null,
  );
  const [variablesOpen, setVariablesOpen] = useState(false);
  const [conflict, setConflict] = useState<{ latest: Dashboard; draft: DashboardInput } | null>(null);

  const editing = edit !== null;
  const shown: DashboardInput = edit?.draft ?? dashboard;
  const tv = params.get('tv') === '1' && !editing;
  const refresh = parseRefresh(params.get('refresh'));
  const range = useTimeRange(shown.defaultRange, { refreshMs: tv ? TV_REFRESH_MS : refresh.ms });
  const { values, setValues, followVariables } = useVariableSelection(shown.variables);
  const dashboards = useDashboards();
  const tagSuggestions = useMemo(() => [...new Set((dashboards.data ?? []).flatMap((d) => d.tags))].sort(), [dashboards.data]);
  const dirty = useMemo(() => edit !== null && stableJson(edit.draft) !== stableJson(dashboardInput(edit.base)), [edit]);
  const stale = edit !== null && edit.base.updatedAt !== dashboard.updatedAt;
  const titleError = edit && !edit.draft.title.trim() ? 'Give the dashboard a title' : null;
  useDocumentTitle(`${shown.title.trim() || 'Dashboard'}${tv ? ' (TV)' : ''}`);
  useLeaveGuard(dirty, 'dashboard');

  // `?edit=1` (used by "New dashboard") opens edit mode once; it is not kept in the URL.
  useEffect(() => {
    if (params.get('edit') === null && params.get('powerpack') === null) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('edit');
        next.delete('powerpack');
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

  // ------------------------------------------------------------ editing

  const current = () => edit?.draft ?? dashboardInput(dashboard);
  const commit = (draft: DashboardInput) => setEdit((e) => ({ base: e?.base ?? dashboard, draft }));
  const patchDraft = (patch: Partial<DashboardInput>) => setEdit((e) => e && { ...e, draft: { ...e.draft, ...patch } });
  const startEdit = () => setEdit((e) => e ?? { base: dashboard, draft: dashboardInput(dashboard) });
  const board = useWidgetBoard({
    widgets: shown.widgets,
    variables: shown.variables,
    ctx,
    rangeLabel: range.label,
    editing,
    canEdit,
    noun: 'dashboard',
    limit: DASHBOARD_LIMITS.widgets,
    onChange: (widgets, variables) => commit({ ...current(), widgets, ...(variables ? { variables } : {}) }),
    onStart: startEdit,
    onCancel: () => {
      if (!dirty) setEdit(null);
    },
  });
  // `?powerpack=<id>` adds one, from the page of the powerpack.
  const packToAdd = useRef(params.get('powerpack'));
  const addPowerpack = useRef(board.addPowerpack);
  addPowerpack.current = board.addPowerpack;
  useEffect(() => {
    const id = packToAdd.current;
    packToAdd.current = null;
    if (id && canEdit) addPowerpack.current(id);
  }, [canEdit]);

  const applyVariables = (variables: TemplateVariable[], renames: Record<string, string>) => {
    const d = current();
    commit({ ...d, variables, widgets: renameVariableRefs(d.widgets, renames) });
    setVariablesOpen(false);
    followVariables(variables, renames);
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
    board.clearFocus();
  };

  useSaveShortcut(editing, board.busy || variablesOpen || conflict !== null ? null : doSave);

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
      message: `The dashboard and its ${pluralize(ownWidgets(dashboard.widgets).length, 'widget')} are deleted for everyone. Export it first if you may want it back.`,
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
        <EditBar board={board} dirty={dirty} stale={stale} saving={save.isPending} error={titleError} onSave={doSave} onDiscard={() => void discard()}>
          <Select
            inputSize="sm"
            aria-label="Default time range"
            value={edit.draft.defaultRange}
            onChange={(e) => patchDraft({ defaultRange: e.target.value })}
            options={rangeOptions}
            className="w-48"
          />
        </EditBar>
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
              <DraftHeader noun="dashboard" name={edit.draft.title} description={edit.draft.description} tags={edit.draft.tags} error={titleError} suggestions={tagSuggestions} onChange={({ name, ...rest }) => patchDraft(name === undefined ? rest : { ...rest, title: name })} />
            ) : (
              <div className="min-w-0">
                <h1 className="truncate text-xl font-semibold tracking-tight text-zinc-50">{dashboard.title}</h1>
                {dashboard.description && <Markdown text={dashboard.description} className="mt-1 max-w-3xl text-zinc-500" />}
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
                  <span>{pluralize(ownWidgets(dashboard.widgets).length, 'widget')}</span>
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

      {board.grid}
      {board.dialogs}
      {variablesOpen && edit && (
        <VariableEditor variables={edit.draft.variables} usage={variableUsage(edit.draft.widgets)} onClose={() => setVariablesOpen(false)} onApply={applyVariables} />
      )}
      {conflict && (
        <ConflictDialog
          noun="dashboard"
          latest={conflict.latest}
          mine={conflict.draft}
          saving={save.isPending}
          onClose={() => setConflict(null)}
          onReload={() => {
            qc.setQueryData(dashboardKeys.one(dashboard.id), conflict.latest);
            setConflict(null);
            setEdit(null);
            toast.info('Loaded the latest version');
          }}
          onOverwrite={() => save.mutate({ draft: conflict.draft, updatedAt: conflict.latest.updatedAt })}
        />
      )}
    </>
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
              {now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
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
