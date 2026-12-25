import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, ChevronDown, Copy, Download, FileUp, LayoutGrid, Plus, Radar, ScrollText, Server, Share2, Sparkles, Star, Trash2, type LucideIcon } from 'lucide-react';
import { useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { DASHBOARD_PRESETS, type DashboardInput, type DashboardPreset, type DashboardSummary, type PresetId } from '@shared/dashboards';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useSharedIds } from '../dashshare/api';
import { dashboardKeys, dashboardsApi, useDashboards } from './api';
import { exportDashboard, toggleFavorite, useFavorites } from './lib';
import { withoutLinks } from './markdown';

const PRESET_ICONS: Record<PresetId, LucideIcon> = { synthetics: Radar, apm: Activity, logs: ScrollText, hosts: Server, llm: Sparkles, agent: LayoutGrid };

const BLANK: DashboardInput = { title: 'Untitled dashboard', description: '', tags: [], defaultRange: '1h', variables: [], widgets: [] };

/** Exports are small; anything this big is not a dashboard. */
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

type Show = 'all' | 'favorites';

function matches(d: DashboardSummary, terms: string[]): boolean {
  if (!terms.length) return true;
  const hay = [d.title, d.description, d.createdBy?.name ?? '', ...d.tags].join('\n').toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/** Creates a dashboard and opens it (a blank one opens in edit mode). */
function useCreateDashboard() {
  const navigate = useNavigate();
  return useAction((v: { input: DashboardInput; edit?: boolean }) => dashboardsApi.create(v.input), {
    invalidate: [dashboardKeys.list],
    onSuccess: (d, v) => navigate(`/dashboards/${d.id}${v.edit ? '?edit=1' : ''}`),
  });
}

export default function DashboardList() {
  useDocumentTitle('Dashboards');
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const dashboards = useDashboards();
  const favorites = useFavorites();
  const sharedIds = useSharedIds();
  const shared = useMemo(() => new Set(sharedIds.data ?? []), [sharedIds.data]);
  const [params, setParams] = useSearchParams();
  const [importOpen, setImportOpen] = useState(false);
  const create = useCreateDashboard();
  const q = params.get('q') ?? '';
  const tag = params.get('tag') ?? '';
  const show: Show = params.get('show') === 'favorites' ? 'favorites' : 'all';

  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const all = useMemo(() => dashboards.data ?? [], [dashboards.data]);
  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of all) for (const t of d.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].sort((a, b) => a[0].localeCompare(b[0]));
  }, [all]);
  const favoriteCount = all.filter((d) => favorites.has(d.id)).length;
  const list = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = all.filter((d) => matches(d, terms) && (!tag || d.tags.includes(tag)) && (show === 'all' || favorites.has(d.id)));
    // Favorites first; the server already orders by last update.
    return [...shown.filter((d) => favorites.has(d.id)), ...shown.filter((d) => !favorites.has(d.id))];
  }, [all, q, tag, show, favorites]);
  const filtered = Boolean(q || tag || show === 'favorites');

  const clone = useAction((d: DashboardSummary) => dashboardsApi.clone(d.id), {
    invalidate: [dashboardKeys.list],
    onSuccess: (copy) => toast.success(`Created “${copy.title}”`, { description: 'Click to open it.', href: `/dashboards/${copy.id}` }),
  });
  const remove = useAction((d: DashboardSummary) => dashboardsApi.remove(d.id), {
    invalidate: [dashboardKeys.list],
    success: (_r, d) => `Deleted “${d.title}”`,
    onSuccess: (_r, d) => {
      if (favorites.has(d.id)) toggleFavorite(d.id);
      qc.removeQueries({ queryKey: dashboardKeys.one(d.id) });
    },
  });
  const exportOne = async (d: DashboardSummary) => {
    try {
      exportDashboard(await qc.fetchQuery({ queryKey: dashboardKeys.one(d.id), queryFn: () => dashboardsApi.get(d.id), staleTime: 0 }));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  const confirmDelete = async (d: DashboardSummary) => {
    const ok = await confirmDialog({
      title: `Delete “${d.title}”?`,
      message: `The dashboard and its ${pluralize(d.widgetCount, 'widget')} are deleted for everyone. Export it first if you may want it back.`,
      confirmLabel: 'Delete dashboard',
      danger: true,
    });
    if (ok) remove.mutate(d);
  };

  const createPreset = (p: DashboardPreset) => create.mutate({ input: p.build() });
  const newMenu: MenuItem[] = [
    { label: 'Blank dashboard', icon: <LayoutGrid />, onClick: () => create.mutate({ input: BLANK, edit: true }) },
    'divider',
    ...DASHBOARD_PRESETS.map((p): MenuItem => {
      const Icon = PRESET_ICONS[p.id];
      return {
        icon: <Icon />,
        label: (
          <span className="block min-w-0">
            <span className="block truncate">{p.title}</span>
            <span className="block truncate text-[11px] text-zinc-500">{p.description}</span>
          </span>
        ),
        onClick: () => createPreset(p),
      };
    }),
    'divider',
    { label: 'Import JSON…', icon: <FileUp />, onClick: () => setImportOpen(true) },
  ];
  const newButton = canEdit && (
    <Menu
      width="w-80"
      items={newMenu}
      trigger={({ open, toggle }) => (
        <Button variant="primary" icon={<Plus />} loading={create.isPending} onClick={toggle} aria-expanded={open} aria-haspopup="menu">
          New dashboard
          <ChevronDown className="size-3.5 opacity-70" />
        </Button>
      )}
    />
  );

  return (
    <>
      <PageHeader
        icon={<LayoutGrid />}
        title="Dashboards"
        description="Metrics, logs, events, traces, monitors and SLOs side by side, with shared time ranges and template variables."
        actions={newButton}
      />
      {importOpen && <ImportModal onClose={() => setImportOpen(false)} />}

      {dashboards.isLoading ? (
        <LoadingState />
      ) : dashboards.error ? (
        <ErrorState error={dashboards.error} onRetry={() => void dashboards.refetch()} />
      ) : !all.length ? (
        <Card className="overflow-hidden">
          <EmptyState
            icon={<LayoutGrid />}
            title="No dashboards yet"
            description="Start from a preset, a blank canvas or a JSON export. Widgets share the dashboard's time range and template variables."
            action={
              canEdit && (
                <>
                  <Button variant="primary" icon={<Plus />} loading={create.isPending} onClick={() => create.mutate({ input: BLANK, edit: true })}>
                    Blank dashboard
                  </Button>
                  <Button icon={<FileUp />} onClick={() => setImportOpen(true)}>
                    Import JSON
                  </Button>
                </>
              )
            }
          />
          {canEdit && (
            <div className="border-t border-zinc-800/80 bg-zinc-950/30 p-5">
              <div className="mb-3 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Quick start from a preset</div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
                {DASHBOARD_PRESETS.map((p) => (
                  <PresetCard key={p.id} preset={p} disabled={create.isPending} onPick={() => createPreset(p)} />
                ))}
              </div>
            </div>
          )}
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <SearchInput value={q} onChange={(v) => setParam('q', v)} placeholder="Search dashboards…" className="sm:w-72" />
            <Select
              aria-label="Filter by tag"
              value={tag}
              onChange={(e) => setParam('tag', e.target.value)}
              className="sm:w-52"
              placeholder="All tags"
              options={tags.map(([t, n]) => ({ value: t, label: `${t} (${n})` }))}
            />
            <SegmentedControl<Show>
              value={show}
              onChange={(v) => setParam('show', v === 'all' ? '' : v)}
              options={[
                { value: 'all', label: 'All', count: all.length },
                { value: 'favorites', label: 'Favorites', icon: <Star />, count: favoriteCount },
              ]}
              className="sm:ml-auto"
            />
          </div>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH className="w-10">
                  <span className="sr-only">Favorite</span>
                </TH>
                <TH>Name</TH>
                <TH className="hidden sm:table-cell">Tags</TH>
                <TH className="hidden text-right md:table-cell">Widgets</TH>
                <TH className="hidden lg:table-cell">Author</TH>
                <TH>Updated</TH>
                <TH className="w-px">
                  <span className="sr-only">Actions</span>
                </TH>
              </THead>
              <tbody>
                {list.map((d) => {
                  const fav = favorites.has(d.id);
                  return (
                    <TR key={d.id} className="group" onClick={() => navigate(`/dashboards/${d.id}`)}>
                      <TD className="pr-0">
                        <FavoriteButton id={d.id} active={fav} />
                      </TD>
                      <TD className="w-1/2 max-w-0 min-w-48">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Link
                            to={`/dashboards/${d.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="block min-w-0 truncate text-[13px] font-medium text-zinc-200 hover:text-accent-200"
                          >
                            {d.title}
                          </Link>
                          {shared.has(d.id) && (
                            <Badge tone="sky" icon={<Share2 />} title="Shared outside Opsvorn: has active links or embeds">
                              Shared
                            </Badge>
                          )}
                        </div>
                        {d.description && <div className="truncate text-[11px] text-zinc-500">{withoutLinks(d.description)}</div>}
                      </TD>
                      <TD className="hidden sm:table-cell">
                        <div className="flex max-w-72 flex-wrap gap-1">
                          {d.tags.slice(0, 4).map((t) => (
                            <button
                              key={t}
                              type="button"
                              title={`Show dashboards tagged ${t}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setParam('tag', t === tag ? '' : t);
                              }}
                              className="cursor-pointer"
                            >
                              <Badge tone={t === tag ? 'accent' : 'neutral'}>{t}</Badge>
                            </button>
                          ))}
                          {d.tags.length > 4 && <span className="text-[11px] text-zinc-500" title={d.tags.slice(4).join(', ')}>+{d.tags.length - 4}</span>}
                          {!d.tags.length && <span className="text-xs text-zinc-600">—</span>}
                        </div>
                      </TD>
                      <TD className="tabular hidden text-right text-xs text-zinc-400 md:table-cell">{d.widgetCount}</TD>
                      <TD className="hidden lg:table-cell">
                        {d.createdBy ? (
                          <span className="inline-flex items-center gap-2 text-xs text-zinc-400">
                            <Avatar name={d.createdBy.name} size="xs" />
                            <span className="truncate">{d.createdBy.name}</span>
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={d.updatedAt} />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()} className="py-1">
                        <div className="flex items-center justify-end gap-0.5 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
                          {canEdit && (
                            <IconButton label="Clone" size="sm" disabled={clone.isPending} onClick={() => clone.mutate(d)}>
                              <Copy />
                            </IconButton>
                          )}
                          <IconButton label="Export JSON" size="sm" onClick={() => void exportOne(d)}>
                            <Download />
                          </IconButton>
                          {canEdit && (
                            <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void confirmDelete(d)}>
                              <Trash2 />
                            </IconButton>
                          )}
                        </div>
                      </TD>
                    </TR>
                  );
                })}
                {!list.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-xs text-zinc-500">
                      {show === 'favorites' && !favoriteCount ? 'No favorites yet: star a dashboard to pin it to the top.' : 'No dashboards match these filters.'}
                      {filtered && (
                        <Button size="xs" variant="ghost" className="ml-2" onClick={() => setParams({}, { replace: true })}>
                          Clear filters
                        </Button>
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </Card>
          <p className="mt-3 text-[11px] text-zinc-600">
            {pluralize(list.length, 'dashboard')}
            {filtered && ` of ${all.length}`} · favorites are saved in this browser
          </p>
        </>
      )}
    </>
  );
}

export function FavoriteButton({ id, active, className }: { id: string; active: boolean; className?: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={active ? 'Remove from favorites' : 'Add to favorites'}
      title={active ? 'Remove from favorites' : 'Add to favorites'}
      onClick={(e) => {
        e.stopPropagation();
        toggleFavorite(id);
      }}
      className={clsx(
        'focus-ring flex size-6 cursor-pointer items-center justify-center rounded transition-colors',
        active ? 'text-amber-300 hover:text-amber-200' : 'text-zinc-600 hover:text-zinc-300',
        className,
      )}
    >
      <Star className={clsx('size-3.5', active && 'fill-current')} />
    </button>
  );
}

function PresetCard({ preset, disabled, onPick }: { preset: DashboardPreset; disabled?: boolean; onPick: () => void }) {
  const Icon = PRESET_ICONS[preset.id];
  const built = useMemo(() => preset.build(), [preset]);
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className="focus-ring group flex cursor-pointer flex-col items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-900 disabled:pointer-events-none disabled:opacity-60"
    >
      <span className="flex size-8 items-center justify-center rounded-lg bg-accent-500/10 text-accent-300 ring-1 ring-accent-500/20">
        <Icon className="size-4" />
      </span>
      <span className="text-[13px] font-medium text-zinc-100 group-hover:text-accent-100">{preset.title}</span>
      <span className="text-xs leading-relaxed text-zinc-500">{preset.description}</span>
      <span className="mt-auto pt-1 text-[11px] text-zinc-600">
        {pluralize(built.widgets.length, 'widget')} · {pluralize(built.variables.length, 'variable')}
      </span>
    </button>
  );
}

function ImportModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const fileRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const parsed = useMemo((): { ok: true; value: unknown } | { ok: false; error: string } | null => {
    if (!text.trim()) return null;
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Not valid JSON' };
    }
  }, [text]);
  const summary = useMemo(() => {
    if (!parsed?.ok || typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) return null;
    const v = parsed.value as { title?: unknown; widgets?: unknown; variables?: unknown };
    if (typeof v.title !== 'string') return null;
    return {
      title: v.title,
      widgets: Array.isArray(v.widgets) ? v.widgets.length : 0,
      variables: Array.isArray(v.variables) ? v.variables.length : 0,
    };
  }, [parsed]);

  const submit = useAction((body: unknown) => dashboardsApi.import(body), {
    invalidate: [dashboardKeys.list],
    silent: true,
    success: (d) => `Imported “${d.title}”`,
    onSuccess: (d) => {
      onClose();
      navigate(`/dashboards/${d.id}`);
    },
    onError: (err) => setServerError(errorMessage(err)),
  });

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setServerError(null);
    if (file.size > MAX_IMPORT_BYTES) {
      setFileError(`${file.name} is larger than 2 MB, which is too big for a dashboard export.`);
      return;
    }
    setFileError(null);
    setFileName(file.name);
    setText(await file.text());
  };
  const onDrop = (e: DragEvent<HTMLTextAreaElement>) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    void readFile(e.dataTransfer.files[0]);
  };

  const error = fileError ?? (parsed && !parsed.ok ? `Not valid JSON: ${parsed.error}` : serverError);
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FileUp />}
      title="Import a dashboard"
      description="Paste the JSON export of an Opsvorn dashboard or choose an exported file. The import becomes a new dashboard with fresh widget ids; the original is not changed."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<FileUp />} disabled={!parsed?.ok} loading={submit.isPending} onClick={() => parsed?.ok && submit.mutate(parsed.value)}>
            Import dashboard
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
            Choose file…
          </Button>
          <span className="truncate text-xs text-zinc-500">{fileName ?? 'or paste the JSON below, or drop a file on it'}</span>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              void readFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        <Textarea
          mono
          rows={14}
          value={text}
          spellCheck={false}
          aria-label="Dashboard JSON"
          aria-invalid={Boolean(error) || undefined}
          placeholder={'{\n  "title": "Checkout service",\n  "widgets": [ … ]\n}'}
          onChange={(e) => {
            setText(e.target.value);
            setFileName(null);
            setServerError(null);
            setFileError(null);
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
          className="max-h-[50vh] min-h-48"
        />
        {error ? (
          <p className="text-xs leading-relaxed whitespace-pre-wrap text-rose-400">{error}</p>
        ) : summary ? (
          <p className="text-xs text-zinc-400">
            Ready to import <span className="font-medium text-zinc-200">“{summary.title}”</span> with {pluralize(summary.widgets, 'widget')} and{' '}
            {pluralize(summary.variables, 'template variable')}.
          </p>
        ) : null}
        <p className="text-xs text-zinc-500">
          Coming from Grafana or another tool?{' '}
          <Link to="/config-as-code?tab=import" className="text-accent-300 hover:text-accent-200 hover:underline">
            Convert its dashboards
          </Link>
          .
        </p>
      </div>
    </Modal>
  );
}
