// The saved views tab of /search: every view the user can see, grouped by page, with editing
// (name, description, sharing) and deletion for the views they own (or all, for admins).
import { useMutation } from '@tanstack/react-query';
import { Bookmark, Pencil, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { searchApi, useSavedViews, type SavedView } from '../../components/command/api';
import { SaveViewModal, useInvalidateViews, VISIBILITY_LABELS, VisibilityIcon } from '../../components/command/SavedViewsMenu';
import { CopyButton, EmptyState, QueryState, RelativeTime } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { titleCase } from '../../lib/format';
import { toast } from '../../lib/toast';

type Filter = 'all' | 'mine' | 'shared';

export function ViewsTab() {
  const views = useSavedViews();
  const [filter, setFilter] = useState<Filter>('all');
  const [editing, setEditing] = useState<SavedView | null>(null);
  const invalidate = useInvalidateViews();
  const remove = useMutation({
    mutationFn: (v: SavedView) => searchApi.deleteView(v.id),
    onSuccess: (_d, v) => toast.success(`Deleted the view “${v.name}”`),
    onError: (err) => toast.error('Could not delete the view', { description: errorMessage(err) }),
    onSettled: invalidate,
  });

  const counts = useMemo(() => {
    const list = views.data ?? [];
    return { all: list.length, mine: list.filter((v) => v.mine).length, shared: list.filter((v) => !v.mine).length };
  }, [views.data]);

  return (
    <QueryState query={views}>
      {(list) => {
        if (list.length === 0)
          return (
            <Card>
              <EmptyState
                icon={<Bookmark />}
                title="No saved views yet"
                description="Filter a list (monitors, alerts, logs, hosts…) and choose “Views → Save current view”, or run “Save current view” from the palette. Share views with your teams or everyone."
              />
            </Card>
          );
        const shown = list.filter((v) => filter === 'all' || (filter === 'mine' ? v.mine : !v.mine));
        const byPage = new Map<string, SavedView[]>();
        for (const v of shown) byPage.set(v.page, [...(byPage.get(v.page) ?? []), v]);
        return (
          <div className="flex flex-col gap-4" data-testid="views-list">
            <SegmentedControl<Filter>
              value={filter}
              onChange={setFilter}
              size="sm"
              className="w-fit"
              options={[
                { value: 'all', label: 'All', count: counts.all },
                { value: 'mine', label: 'Mine', count: counts.mine },
                { value: 'shared', label: 'Shared with me', count: counts.shared },
              ]}
            />
            {shown.length === 0 && <p className="px-1 text-xs text-zinc-500">No views match this filter.</p>}
            {[...byPage.entries()]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([page, items]) => (
                <section key={page}>
                  <h3 className="mb-1.5 px-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{titleCase(page.replace(/[-_]/g, ' '))}</h3>
                  <Card className="overflow-hidden">
                    <ul className="divide-y divide-zinc-800/50">
                      {items.map((v) => (
                        <li key={v.id} className="group flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/20">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950/60 text-zinc-400">
                            <Bookmark className="size-4" />
                          </span>
                          <Link to={v.url} className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-zinc-100 group-hover:text-zinc-50">{v.name}</span>
                            <span className="block truncate text-xs text-zinc-500">
                              {v.description || (v.mine ? 'Your view' : `Shared by ${v.ownerName ?? 'a teammate'}`)}
                            </span>
                          </Link>
                          <Badge
                            tone={v.visibility === 'private' ? 'neutral' : v.visibility === 'org' ? 'accent' : 'sky'}
                            icon={<VisibilityIcon visibility={v.visibility} />}
                            title={v.visibility === 'teams' ? v.teams.map((t) => `@${t}`).join(', ') : undefined}
                          >
                            {v.visibility === 'teams' && v.teams.length ? v.teams.map((t) => `@${t}`).join(', ') : VISIBILITY_LABELS[v.visibility]}
                          </Badge>
                          <RelativeTime value={v.updatedAt} className="hidden shrink-0 text-[11px] text-zinc-500 md:inline" />
                          <div className="flex shrink-0 items-center gap-0.5">
                            <CopyButton text={`${window.location.origin}${v.url}`} size="xs" />
                            {v.canEdit && (
                              <>
                                <IconButton size="sm" label={`Edit ${v.name}`} onClick={() => setEditing(v)}>
                                  <Pencil />
                                </IconButton>
                                <IconButton
                                  size="sm"
                                  label={`Delete ${v.name}`}
                                  disabled={remove.isPending}
                                  onClick={async () => {
                                    const ok = await confirmDialog({
                                      title: `Delete “${v.name}”?`,
                                      message: v.visibility === 'private' ? 'The view is removed for you.' : 'The view is removed for everyone it is shared with.',
                                      confirmLabel: 'Delete view',
                                      danger: true,
                                    });
                                    if (ok) remove.mutate(v);
                                  }}
                                >
                                  <Trash2 />
                                </IconButton>
                              </>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </Card>
                </section>
              ))}
            <SaveViewModal open={Boolean(editing)} view={editing} onClose={() => setEditing(null)} />
          </div>
        );
      }}
    </QueryState>
  );
}
