// The notebook list: views (all, mine, favorites, recently opened, templates), search, tag and link
// filters, mentions of the current user, and quick starts from the built-in templates.
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { AtSign, BellRing, Boxes, ChevronDown, Clock, Copy, FilePlus2, FileUp, LayoutTemplate, Megaphone, NotebookPen, Plus, Snowflake, Star, Trash2, User, X } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { BUILTIN_TEMPLATE_META, BUILTIN_TEMPLATES, type BuiltinTemplate, type Notebook, type NotebookMention, type NotebookSummary } from '@shared/notebooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { nbKeys, notebooksApi, useMentions, useNotebookList, useNotebookTags, type ListQuery, type ListView } from './api';
import { ImportModal, TEMPLATE_ICONS, TemplateGallery } from './panels';

const VIEWS: Array<{ value: ListView; label: string; icon?: ReactNode }> = [
  { value: 'all', label: 'All' },
  { value: 'mine', label: 'Mine', icon: <User /> },
  { value: 'favorites', label: 'Favorites', icon: <Star /> },
  { value: 'recent', label: 'Recent', icon: <Clock /> },
  { value: 'templates', label: 'Templates', icon: <LayoutTemplate /> },
];

const EMPTY_VIEW: Record<ListView, string> = {
  all: 'No notebooks match these filters.',
  mine: 'You have not created a notebook yet.',
  favorites: 'No favorites yet: star a notebook to find it here.',
  recent: 'Notebooks you open show up here.',
  templates: 'No saved templates yet: open a notebook and choose “Save as template…” in its menu.',
};

const parseView = (v: string | null): ListView => VIEWS.find((x) => x.value === v)?.value ?? 'all';

function excerpt(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function NotebookList() {
  useDocumentTitle('Notebooks');
  const canEdit = useCan('responder');
  const user = useUser();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const tag = params.get('tag') ?? '';
  const view = parseView(params.get('view'));
  const serviceId = params.get('service') ?? '';
  const incidentId = params.get('incident') ?? '';
  const alertId = Number(params.get('alert')) || undefined;
  const search = useDebounced(q.trim(), 250);
  const query: ListQuery = { view, q: search || undefined, tag: tag || undefined, serviceId: serviceId || undefined, incidentId: incidentId || undefined, alertId };
  const list = useNotebookList(query);
  const tags = useNotebookTags();
  const mentions = useMentions();
  const [gallery, setGallery] = useState<{ initial?: string } | null>(null);
  const [importOpen, setImportOpen] = useState(false);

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

  const rows = useMemo(() => list.data ?? [], [list.data]);
  const filtered = Boolean(q || tag || serviceId || incidentId || alertId);
  const linkFilter = useMemo(() => {
    const first = (pick: (n: NotebookSummary) => string | null) => rows.map(pick).find(Boolean) ?? null;
    if (serviceId)
      return { key: 'service', icon: <Boxes />, label: first((n) => (n.links.service?.id === serviceId ? n.links.service.name : null)) ?? 'Service' };
    if (incidentId) return { key: 'incident', icon: <Megaphone />, label: first((n) => (n.links.incident?.id === incidentId ? n.links.incident.key : null)) ?? 'Incident' };
    if (alertId) return { key: 'alert', icon: <BellRing />, label: `Alert #${alertId}` };
    return null;
  }, [rows, serviceId, incidentId, alertId]);

  const create = useAction(() => notebooksApi.create({ title: 'Untitled notebook' }), {
    invalidate: [nbKeys.all],
    onSuccess: (nb) => {
      qc.setQueryData(nbKeys.one(nb.id), nb);
      navigate(`/notebooks/${nb.id}`);
    },
  });
  const clone = useAction((n: NotebookSummary) => notebooksApi.clone(n.id), {
    invalidate: [nbKeys.all],
    onSuccess: (copy) => toast.success(`Created “${copy.title}”`, { description: 'Click to open it.', href: `/notebooks/${copy.id}` }),
  });
  const remove = useAction((n: NotebookSummary) => notebooksApi.remove(n.id), {
    invalidate: [['notebooks', 'list'], nbKeys.tags, nbKeys.templates],
    success: (_r, n) => `Deleted “${n.title}”`,
    onSuccess: (_r, n) => qc.removeQueries({ queryKey: nbKeys.one(n.id) }),
  });
  const fav = useAction((v: { id: string; favorite: boolean }) => notebooksApi.favorite(v.id, v.favorite), {
    invalidate: [['notebooks', 'list']],
    onSuccess: (r, v) => qc.setQueryData<Notebook>(nbKeys.one(v.id), (old) => (old ? { ...old, favorite: r.favorite } : old)),
  });
  const favoriteOf = (n: NotebookSummary) => (fav.isPending && fav.variables?.id === n.id ? fav.variables.favorite : n.favorite);

  const confirmDelete = async (n: NotebookSummary) => {
    const ok = await confirmDialog({
      title: `Delete “${n.title}”?`,
      message: `The ${n.isTemplate ? 'template' : 'notebook'}, its history, comments, share links and scheduled report are deleted for everyone. This cannot be undone.`,
      confirmLabel: n.isTemplate ? 'Delete template' : 'Delete notebook',
      danger: true,
    });
    if (ok) remove.mutate(n);
  };

  const newMenu: MenuItem[] = [
    { label: 'Blank notebook', icon: <FilePlus2 />, onClick: () => create.mutate() },
    { label: 'From a template…', icon: <LayoutTemplate />, onClick: () => setGallery({}) },
    'divider',
    ...BUILTIN_TEMPLATES.map((t): MenuItem => {
      const Icon = TEMPLATE_ICONS[t] ?? LayoutTemplate;
      return {
        icon: <Icon />,
        label: (
          <span className="block min-w-0">
            <span className="block truncate">{BUILTIN_TEMPLATE_META[t].name}</span>
            <span className="block truncate text-[11px] text-zinc-500">{BUILTIN_TEMPLATE_META[t].description}</span>
          </span>
        ),
        onClick: () => setGallery({ initial: t }),
      };
    }),
    'divider',
    { label: 'Import JSON…', icon: <FileUp />, onClick: () => setImportOpen(true) },
  ];
  const actions = canEdit && (
    <Menu
      width="w-80"
      items={newMenu}
      trigger={({ open, toggle }) => (
        <Button variant="primary" icon={<Plus />} loading={create.isPending} onClick={toggle} aria-expanded={open} aria-haspopup="menu">
          New notebook
          <ChevronDown className="size-3.5 opacity-70" />
        </Button>
      )}
    />
  );

  const empty = !list.isPending && !list.error && !rows.length && view === 'all' && !filtered;
  const showMentions = view === 'all' && !filtered && (mentions.data?.length ?? 0) > 0;
  const chipClass =
    'inline-flex max-w-44 cursor-pointer items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-1.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-100';

  return (
    <>
      <PageHeader
        icon={<NotebookPen />}
        title="Notebooks"
        description="Investigations, postmortems and reviews: write next to live graphs, logs and traces, freeze what you found, and share it."
        actions={actions}
      />
      {gallery && <TemplateGallery initial={gallery.initial} onClose={() => setGallery(null)} />}
      {importOpen && <ImportModal onClose={() => setImportOpen(false)} />}

      {empty ? (
        <Card className="overflow-hidden">
          <EmptyState
            icon={<NotebookPen />}
            title="No notebooks yet"
            description="A notebook mixes text with live graphs, logs, traces and events. Start blank, from a template, or from an alert or incident (“Notebook” on its page)."
            action={
              canEdit && (
                <>
                  <Button variant="primary" icon={<FilePlus2 />} loading={create.isPending} onClick={() => create.mutate()}>
                    Blank notebook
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
              <div className="mb-3 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Start from a template</div>
              <TemplateCards onPick={(t) => setGallery({ initial: t })} />
            </div>
          )}
        </Card>
      ) : (
        <>
          {showMentions && <Mentions mentions={mentions.data!} />}
          {view === 'templates' && canEdit && !filtered && (
            <div className="mb-5">
              <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Built in</div>
              <TemplateCards onPick={(t) => setGallery({ initial: t })} />
            </div>
          )}
          <div className="mb-3 flex flex-col gap-2 lg:flex-row lg:items-center">
            <SearchInput value={q} onChange={(v) => setParam('q', v)} placeholder={view === 'templates' ? 'Search templates…' : 'Search notebooks…'} className="lg:w-72" />
            <Select
              aria-label="Filter by tag"
              value={tag}
              onChange={(e) => setParam('tag', e.target.value)}
              className="lg:w-52"
              placeholder="All tags"
              options={[
                ...(tag && !tags.data?.some((t) => t.tag === tag) ? [{ value: tag, label: tag }] : []),
                ...(tags.data ?? []).map((t) => ({ value: t.tag, label: `${t.tag} (${t.count})` })),
              ]}
            />
            {linkFilter && (
              <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-accent-500/40 bg-accent-500/10 pr-1 pl-2 text-xs text-accent-100 [&>svg]:size-3.5">
                {linkFilter.icon}
                <span className="max-w-48 truncate">{linkFilter.label}</span>
                <IconButton label="Remove filter" size="sm" onClick={() => setParam(linkFilter.key, '')}>
                  <X />
                </IconButton>
              </span>
            )}
            <SegmentedControl<ListView> value={view} onChange={(v) => setParam('view', v === 'all' ? '' : v)} options={VIEWS} className="lg:ml-auto" />
          </div>

          {list.isPending ? (
            <Card>
              <LoadingState />
            </Card>
          ) : list.error ? (
            <Card>
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            </Card>
          ) : (
            <Card className={clsx('overflow-hidden transition-opacity', list.isPlaceholderData && 'opacity-70')}>
              <Table>
                <THead>
                  <TH className="w-10">
                    <span className="sr-only">Favorite</span>
                  </TH>
                  <TH>Name</TH>
                  <TH className="hidden xl:table-cell">Linked to</TH>
                  <TH className="hidden sm:table-cell">Tags</TH>
                  <TH className="hidden text-right md:table-cell">Cells</TH>
                  <TH className="hidden lg:table-cell">Owner</TH>
                  <TH>{view === 'recent' ? 'Opened' : 'Updated'}</TH>
                  <TH className="w-px">
                    <span className="sr-only">Actions</span>
                  </TH>
                </THead>
                <tbody>
                  {rows.map((n) => {
                    const isFav = favoriteOf(n);
                    return (
                      <TR key={n.id} className="group" onClick={() => navigate(`/notebooks/${n.id}`)}>
                        <TD className="pr-0" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            aria-pressed={isFav}
                            aria-label={isFav ? 'Remove from favorites' : 'Add to favorites'}
                            title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                            onClick={() => fav.mutate({ id: n.id, favorite: !isFav })}
                            className={clsx(
                              'focus-ring flex size-6 cursor-pointer items-center justify-center rounded transition-colors',
                              isFav ? 'text-amber-300 hover:text-amber-200' : 'text-zinc-600 hover:text-zinc-300',
                            )}
                          >
                            <Star className={clsx('size-3.5', isFav && 'fill-current')} />
                          </button>
                        </TD>
                        <TD className="max-w-0 min-w-72">
                          <div className="flex min-w-0 items-center gap-2">
                            <Link
                              to={`/notebooks/${n.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="truncate text-[13px] font-medium text-zinc-200 hover:text-accent-200"
                            >
                              {n.title}
                            </Link>
                            {n.isTemplate && view !== 'templates' && (
                              <Badge tone="violet" icon={<LayoutTemplate />}>
                                Template
                              </Badge>
                            )}
                          </div>
                          {n.description && <div className="truncate text-[11px] text-zinc-500">{n.description}</div>}
                        </TD>
                        <TD className="hidden xl:table-cell" onClick={(e) => e.stopPropagation()}>
                          <div className="flex max-w-80 flex-wrap gap-1">
                            {n.links.service && (
                              <button type="button" className={chipClass} title={`Show notebooks for ${n.links.service.name}`} onClick={() => setParam('service', n.links.service!.id)}>
                                <Boxes className="size-3 shrink-0" />
                                <span className="truncate">{n.links.service.name}</span>
                              </button>
                            )}
                            {n.links.incident && (
                              <button type="button" className={chipClass} title={`${n.links.incident.key} · ${n.links.incident.title}`} onClick={() => setParam('incident', n.links.incident!.id)}>
                                <Megaphone className="size-3 shrink-0" />
                                <span className="truncate">{n.links.incident.key}</span>
                              </button>
                            )}
                            {n.links.alert && (
                              <button type="button" className={chipClass} title={n.links.alert.summary} onClick={() => setParam('alert', String(n.links.alert!.id))}>
                                <BellRing className="size-3 shrink-0" />
                                <span className="truncate">{n.links.alert.summary}</span>
                              </button>
                            )}
                            {!n.links.service && !n.links.incident && !n.links.alert && <span className="text-xs text-zinc-600">—</span>}
                          </div>
                        </TD>
                        <TD className="hidden sm:table-cell" onClick={(e) => e.stopPropagation()}>
                          <div className="flex max-w-64 flex-wrap gap-1">
                            {n.tags.slice(0, 3).map((t) => (
                              <button key={t} type="button" title={`Show notebooks tagged ${t}`} onClick={() => setParam('tag', t === tag ? '' : t)} className="cursor-pointer">
                                <Badge tone={t === tag ? 'accent' : 'neutral'}>{t}</Badge>
                              </button>
                            ))}
                            {n.tags.length > 3 && (
                              <span className="text-[11px] text-zinc-500" title={n.tags.slice(3).join(', ')}>
                                +{n.tags.length - 3}
                              </span>
                            )}
                            {!n.tags.length && <span className="text-xs text-zinc-600">—</span>}
                          </div>
                        </TD>
                        <TD className="hidden text-right md:table-cell">
                          <span className="tabular text-xs text-zinc-400">{n.cellCount}</span>
                          {n.snapshotCount > 0 && (
                            <span className="ml-2 inline-flex items-center gap-0.5 text-[11px] text-sky-300/80" title={`${pluralize(n.snapshotCount, 'cell')} frozen with a snapshot`}>
                              <Snowflake className="size-3" />
                              {n.snapshotCount}
                            </span>
                          )}
                        </TD>
                        <TD className="hidden lg:table-cell">
                          {n.owner ? (
                            <span className="inline-flex max-w-40 items-center gap-2 text-xs text-zinc-400">
                              <Avatar name={n.owner.name} size="xs" />
                              <span className="truncate">{n.owner.id === user.id ? 'You' : n.owner.name}</span>
                            </span>
                          ) : (
                            <span className="text-xs text-zinc-600">—</span>
                          )}
                        </TD>
                        <TD className="text-xs whitespace-nowrap text-zinc-400">
                          <RelativeTime value={view === 'recent' && n.viewedAt ? n.viewedAt : n.updatedAt} />
                        </TD>
                        <TD onClick={(e) => e.stopPropagation()} className="py-1">
                          <div className="flex items-center justify-end gap-0.5">
                            {n.isTemplate && canEdit && (
                              <Button size="xs" variant="subtle" className="mr-1" onClick={() => setGallery({ initial: n.id })}>
                                Use template
                              </Button>
                            )}
                            <div className="flex items-center gap-0.5 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
                              {canEdit && (
                                <IconButton label="Clone" size="sm" disabled={clone.isPending} onClick={() => clone.mutate(n)}>
                                  <Copy />
                                </IconButton>
                              )}
                              {canEdit && (
                                <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void confirmDelete(n)}>
                                  <Trash2 />
                                </IconButton>
                              )}
                            </div>
                          </div>
                        </TD>
                      </TR>
                    );
                  })}
                  {!rows.length && (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-xs text-zinc-500">
                        {filtered ? `No ${view === 'templates' ? 'templates' : 'notebooks'} match these filters.` : EMPTY_VIEW[view]}
                        {filtered && (
                          <Button
                            size="xs"
                            variant="ghost"
                            className="ml-2"
                            onClick={() => setParams(view === 'all' ? {} : { view }, { replace: true })}
                          >
                            Clear filters
                          </Button>
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </Table>
            </Card>
          )}
          {rows.length > 0 && <p className="mt-3 text-[11px] text-zinc-600">{pluralize(rows.length, view === 'templates' ? 'template' : 'notebook')}</p>}
        </>
      )}
    </>
  );
}

function TemplateCards({ onPick }: { onPick: (t: BuiltinTemplate) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {BUILTIN_TEMPLATES.map((t) => {
        const Icon = TEMPLATE_ICONS[t] ?? LayoutTemplate;
        const meta = BUILTIN_TEMPLATE_META[t];
        return (
          <button
            key={t}
            type="button"
            onClick={() => onPick(t)}
            className="group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-800/40"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 transition-colors group-hover:bg-accent-500/15 group-hover:text-accent-200">
              <Icon className="size-4.5" />
            </span>
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] font-medium text-zinc-100">
                <span>{meta.name}</span>
                {meta.needsService && <Badge>per service</Badge>}
              </span>
              <span className="mt-0.5 block text-[12px] leading-snug text-zinc-400">{meta.description}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Mentions({ mentions }: { mentions: NotebookMention[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? mentions : mentions.slice(0, 3);
  return (
    <Card className="mb-5 overflow-hidden">
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-2.5">
        <AtSign className="size-3.5 text-accent-300" />
        <span className="text-[13px] font-medium text-zinc-200">Mentioned you</span>
        <span className="text-xs text-zinc-500">{pluralize(mentions.length, 'comment')}</span>
        {mentions.length > 3 && (
          <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setAll((a) => !a)}>
            {all ? 'Show fewer' : `Show all ${mentions.length}`}
          </Button>
        )}
      </div>
      <ul className="divide-y divide-zinc-800/60">
        {shown.map((m) => {
          const p = new URLSearchParams({ comment: m.commentId });
          if (m.cellId) p.set('cell', m.cellId);
          return (
            <li key={m.commentId}>
              <Link to={`/notebooks/${m.notebookId}?${p}`} className="flex items-start gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                <Avatar name={m.author?.name ?? 'Someone'} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs">
                    <span className="min-w-0 truncate font-medium text-zinc-200">{m.author?.name ?? 'Someone'} <span className="text-zinc-500">in</span></span>
                    <span className="flex-1 basis-32 truncate font-medium text-zinc-300" title={m.notebookTitle}>{m.notebookTitle}</span>
                    <span className="ml-auto shrink-0 pl-2 text-[11px] text-zinc-500">
                      <RelativeTime value={m.createdAt} />
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-[13px] text-zinc-400">{excerpt(m.body)}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
