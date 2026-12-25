import type { AppSummary } from '@shared/appbuilder';
import { Blocks, Copy, Download, Ellipsis, LayoutTemplate, Pencil, Play, Plus, Star, Trash2, Upload, Users } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Button, ButtonLink, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useHasPermission } from '../auth/api';
import { toast } from '../../lib/toast';
import { AB, appsApi, useApps, useToggleFavorite } from './api';
import { AppBuilderNav, appHref, AppTile, downloadJson, editHref, PublishBadge } from './common';
import { NewAppModal } from './meta';

type Scope = 'all' | 'favorites' | 'mine';

export default function AppList() {
  useDocumentTitle('App builder');
  const canBuild = useHasPermission('apps.write');
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 250);
  const [scope, setScope] = useState<Scope>('all');
  const [folder, setFolder] = useState('');
  const [creating, setCreating] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const list = useApps({ q: q || undefined, folder: folder || undefined, favorites: scope === 'favorites', owner: scope === 'mine' ? 'me' : undefined });
  const all = useApps();
  const folders = useMemo(() => [...new Set((all.data ?? []).map((a) => a.folder).filter(Boolean))].sort(), [all.data]);

  const importApp = useAction((file: unknown) => appsApi.importApp(file), {
    invalidate: [AB.list],
    onSuccess: (r) => {
      toast.success(`Imported “${r.app.name}”`, { description: r.warnings.length ? r.warnings.slice(0, 3).join(' · ') : 'Opened in the editor as a draft' });
      void navigate(editHref(r.app.id));
    },
  });
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      importApp.mutate(JSON.parse(await f.text()));
    } catch (err) {
      toast.error('Not an app file', { description: errorMessage(err) });
    }
  };

  const apps = list.data ?? [];
  const groups = useMemo(() => {
    const by = new Map<string, AppSummary[]>();
    for (const a of apps) by.set(a.folder, [...(by.get(a.folder) ?? []), a]);
    return [...by.entries()].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  }, [apps]);
  const filtered = Boolean(q || folder || scope !== 'all');

  return (
    <>
      <PageHeader
        title="App builder"
        description="Internal tools on top of your telemetry and on-call: tables, charts, forms and buttons wired to queries, HTTP APIs, workflows and paging."
        actions={
          canBuild && (
            <>
              <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => void onFile(e.target.files?.[0]).finally(() => (e.target.value = ''))} />
              <Button icon={<Upload />} loading={importApp.isPending} onClick={() => fileRef.current?.click()}>
                Import
              </Button>
              <ButtonLink to="/app-builder/templates" icon={<LayoutTemplate />}>
                Templates
              </ButtonLink>
              <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                New app
              </Button>
            </>
          )
        }
      />
      <AppBuilderNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name, description or tag…" className="w-full sm:w-72" />
        {folders.length > 0 && (
          <Select value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="All folders" options={folders.map((f) => ({ value: f, label: f }))} className="w-40" />
        )}
        <SegmentedControl<Scope>
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: 'All' },
            { value: 'favorites', label: 'Starred' },
            { value: 'mine', label: 'Mine' },
          ]}
        />
        <span className="ml-auto text-xs text-zinc-500">{list.data ? pluralize(apps.length, 'app') : ''}</span>
      </div>
      {list.isLoading ? (
        <LoadingState />
      ) : list.error && !list.data ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !apps.length ? (
        <Card>
          {filtered ? (
            <EmptyState compact title="No apps match" description="Try a different search, folder or filter." />
          ) : (
            <EmptyState
              icon={<Blocks />}
              title="No apps yet"
              description={
                canBuild
                  ? 'Start from a template (alert triage console, incident commander panel, pod restarter, feature flag toggler and more) or build one on an empty canvas.'
                  : 'Apps that builders publish and share with you appear here.'
              }
              action={
                canBuild && (
                  <div className="flex gap-2">
                    <ButtonLink to="/app-builder/templates" variant="primary" icon={<LayoutTemplate />}>
                      Browse templates
                    </ButtonLink>
                    <Button icon={<Plus />} onClick={() => setCreating(true)}>
                      Blank app
                    </Button>
                  </div>
                )
              }
            />
          )}
        </Card>
      ) : (
        <div className="flex flex-col gap-6">
          {groups.map(([name, items]) => (
            <section key={name || '-'} aria-label={name || 'Apps'}>
              {(groups.length > 1 || name) && <h2 className="mb-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">{name || 'Unfiled'}</h2>}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {items.map((a) => (
                  <AppCard key={a.id} app={a} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      <NewAppModal open={creating} onClose={() => setCreating(false)} folders={folders} />
    </>
  );
}

function AppCard({ app }: { app: AppSummary }) {
  const navigate = useNavigate();
  const favorite = useToggleFavorite();
  const duplicate = useAction(() => appsApi.duplicate(app.id), { invalidate: [AB.list], success: 'Duplicated', onSuccess: (copy) => void navigate(editHref(copy.id)) });
  const remove = useAction(() => appsApi.remove(app.id), { invalidate: [AB.list], success: `Deleted “${app.name}”` });
  const exportApp = async () => {
    try {
      downloadJson(`${app.name}.opsvorn-app.json`, await appsApi.exportApp(app.id));
    } catch (err) {
      toast.error('Export failed', { description: errorMessage(err) });
    }
  };
  const runnable = app.publishedVersion !== null || app.canEdit;
  return (
    <Card className="group relative flex flex-col gap-3 p-4 transition-colors hover:border-zinc-700">
      <div className="flex items-start gap-3">
        <AppTile name={app.icon} />
        <div className="min-w-0 flex-1">
          {runnable ? (
            <Link to={appHref(app.id)} className="block truncate text-sm font-semibold text-zinc-100 after:absolute after:inset-0 after:rounded-xl hover:text-zinc-50">
              {app.name}
            </Link>
          ) : (
            <span className="block truncate text-sm font-semibold text-zinc-100">{app.name}</span>
          )}
          <div className="mt-1">
            <PublishBadge app={app} />
          </div>
        </div>
        <div className="relative z-10 flex items-center gap-0.5">
          <Button
            size="xs"
            variant="ghost"
            aria-label={app.favorite ? 'Unstar' : 'Star'}
            aria-pressed={app.favorite}
            icon={<Star className={app.favorite ? 'fill-amber-300 text-amber-300' : undefined} />}
            onClick={() => favorite.mutate({ id: app.id, on: !app.favorite })}
          />
          {app.canEdit && (
            <Menu
              trigger={({ toggle }) => <Button size="xs" variant="ghost" aria-label={`Actions for ${app.name}`} icon={<Ellipsis />} onClick={toggle} />}
              items={[
                { label: 'Open', icon: <Play />, onClick: () => void navigate(appHref(app.id)) },
                { label: 'Edit', icon: <Pencil />, onClick: () => void navigate(editHref(app.id)) },
                { label: 'Duplicate', icon: <Copy />, onClick: () => duplicate.mutate() },
                { label: 'Export', icon: <Download />, onClick: () => void exportApp() },
                'divider',
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    const ok = await confirmDialog({
                      title: `Delete “${app.name}”?`,
                      message: 'The app, its versions, pending approvals and run history are removed. This cannot be undone.',
                      confirmLabel: 'Delete app',
                      danger: true,
                      typeToConfirm: app.publishedVersion !== null ? app.name : undefined,
                    });
                    if (ok) remove.mutate();
                  },
                },
              ]}
            />
          )}
        </div>
      </div>
      <p className="line-clamp-2 min-h-[2.5em] text-xs leading-relaxed text-zinc-400">{app.description || <span className="text-zinc-600">No description</span>}</p>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
        {app.ownerTeamName ? (
          <span className="flex min-w-0 items-center gap-1 truncate">
            <Users className="size-3" />
            {app.ownerTeamName}
          </span>
        ) : (
          app.ownerName && <span className="truncate">{app.ownerName}</span>
        )}
        {app.tags.slice(0, 3).map((t) => (
          <span key={t} className="max-w-full truncate rounded bg-zinc-800/80 px-1.5 py-px text-zinc-400">
            {t}
          </span>
        ))}
        <span className="ml-auto shrink-0">
          Updated <RelativeTime value={app.updatedAt} />
        </span>
      </div>
    </Card>
  );
}
