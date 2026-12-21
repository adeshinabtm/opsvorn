// The favorites and recently viewed tabs of /search.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Check, History, Pencil, Star, Trash2, X } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import {
  PERSONAL_KEY,
  searchApi,
  useFavorites,
  useInvalidatePersonal,
  useRecents,
  useSearchProviders,
  type FavoriteEntry,
  type RecentEntry,
} from '../../components/command/api';
import { SearchIcon, typeIconName } from '../../components/command/icons';
import { typeLabel } from '../../components/command/parts';
import { EmptyState, QueryState, RelativeTime } from '../../components/data';
import { inputClass } from '../../components/form';
import { Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';

const FAVORITES_KEY = [...PERSONAL_KEY, 'favorites'];

function EntryIcon({ type, fallback }: { type: string; fallback: 'star' | 'history' }) {
  const providers = useSearchProviders();
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950/60 text-zinc-400">
      {type === 'page' ? (
        fallback === 'star' ? (
          <Star className="size-4" />
        ) : (
          <History className="size-4" />
        )
      ) : (
        <SearchIcon name={typeIconName(type, providers.data?.providers)} className="size-4" />
      )}
    </span>
  );
}

// ------------------------------------------------------------------------------------ favorites

export function FavoritesTab() {
  const favorites = useFavorites();
  const qc = useQueryClient();
  const invalidate = useInvalidatePersonal();
  const [editing, setEditing] = useState<string | null>(null);

  const reorder = useMutation<unknown, Error, string[], { prev?: FavoriteEntry[] }>({
    mutationFn: (ids) => searchApi.reorderFavorites(ids),
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: FAVORITES_KEY });
      const prev = qc.getQueryData<FavoriteEntry[]>(FAVORITES_KEY);
      if (prev) {
        const byId = new Map(prev.map((f) => [f.id, f]));
        qc.setQueryData(
          FAVORITES_KEY,
          ids.map((id, i) => ({ ...byId.get(id)!, position: i })),
        );
      }
      return { prev };
    },
    onError: (err, _ids, c) => {
      if (c?.prev) qc.setQueryData(FAVORITES_KEY, c.prev);
      toast.error('Could not reorder favorites', { description: errorMessage(err) });
    },
    onSettled: invalidate,
  });
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => searchApi.renameFavorite(id, title),
    onSuccess: () => setEditing(null),
    onError: (err) => toast.error('Could not rename the favorite', { description: errorMessage(err) }),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: (f: FavoriteEntry) => searchApi.removeFavorite(f.id),
    onSuccess: (_d, f) => toast.success(`Removed “${f.title}” from favorites`),
    onError: (err) => toast.error('Could not remove the favorite', { description: errorMessage(err) }),
    onSettled: invalidate,
  });

  const move = (list: FavoriteEntry[], index: number, delta: number) => {
    const to = index + delta;
    if (to < 0 || to >= list.length) return;
    const ids = list.map((f) => f.id);
    [ids[index], ids[to]] = [ids[to]!, ids[index]!];
    reorder.mutate(ids);
  };

  return (
    <QueryState query={favorites}>
      {(list) =>
        list.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Star />}
              title="No favorites yet"
              description="Star monitors, dashboards, services and any other page to keep them one keystroke away: they're listed first in the palette (⌘K / Ctrl K) and rank first in search."
            />
          </Card>
        ) : (
          <Card className="overflow-hidden" data-testid="favorites-list">
            <ul className="divide-y divide-zinc-800/50">
              {list.map((f, i) => (
                <li key={f.id} className="group flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/20">
                  <EntryIcon type={f.type} fallback="star" />
                  {editing === f.id ? (
                    <RenameField
                      initial={f.title}
                      busy={rename.isPending}
                      onCancel={() => setEditing(null)}
                      onSave={(title) => (title === f.title ? setEditing(null) : rename.mutate({ id: f.id, title }))}
                    />
                  ) : (
                    <Link to={f.url} className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-zinc-100 group-hover:text-zinc-50">{f.title}</span>
                      <span className="block truncate text-xs text-zinc-500">{f.subtitle || f.url}</span>
                    </Link>
                  )}
                  {editing !== f.id && (
                    <>
                      <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline">{f.type === 'page' ? 'Page' : typeLabel(f.type)}</span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <IconButton size="sm" label={`Move ${f.title} up`} disabled={i === 0 || reorder.isPending} onClick={() => move(list, i, -1)}>
                          <ArrowUp />
                        </IconButton>
                        <IconButton
                          size="sm"
                          label={`Move ${f.title} down`}
                          disabled={i === list.length - 1 || reorder.isPending}
                          onClick={() => move(list, i, 1)}
                        >
                          <ArrowDown />
                        </IconButton>
                        <IconButton size="sm" label={`Rename ${f.title}`} onClick={() => setEditing(f.id)}>
                          <Pencil />
                        </IconButton>
                        <IconButton size="sm" label={`Remove ${f.title} from favorites`} disabled={remove.isPending} onClick={() => remove.mutate(f)}>
                          <X />
                        </IconButton>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )
      }
    </QueryState>
  );
}

function RenameField({ initial, busy, onSave, onCancel }: { initial: string; busy: boolean; onSave: (title: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const title = value.trim();
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && title) {
      e.preventDefault();
      onSave(title);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <input
        autoFocus
        value={value}
        maxLength={200}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Favorite name"
        className={clsx(inputClass, 'h-8 min-w-0 flex-1')}
      />
      <IconButton size="sm" variant="primary" label="Save name" disabled={!title || busy} onClick={() => onSave(title)}>
        <Check />
      </IconButton>
      <IconButton size="sm" label="Cancel" onClick={onCancel}>
        <X />
      </IconButton>
    </div>
  );
}

// --------------------------------------------------------------------------------------- recents

const DAY = 86_400_000;

function dayLabel(iso: string, now: Date): string {
  const d = new Date(iso);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= start) return 'Today';
  if (t >= start - DAY) return 'Yesterday';
  if (t >= start - 6 * DAY) return 'Earlier this week';
  return 'Older';
}

export function RecentsTab() {
  const recents = useRecents(100);
  const invalidate = useInvalidatePersonal();
  const remove = useMutation({
    mutationFn: (r: RecentEntry) => searchApi.deleteRecent(r.id),
    onError: (err) => toast.error('Could not remove the entry', { description: errorMessage(err) }),
    onSettled: invalidate,
  });
  const clear = useMutation({
    mutationFn: () => searchApi.clearRecents(),
    onSuccess: (r) => toast.success(`Cleared ${pluralize(r.deleted, 'recent page')}`),
    onError: (err) => toast.error('Could not clear history', { description: errorMessage(err) }),
    onSettled: invalidate,
  });

  return (
    <QueryState query={recents}>
      {(list) => {
        if (list.length === 0)
          return (
            <Card>
              <EmptyState
                icon={<History />}
                title="Nothing here yet"
                description="Pages and things you open are listed here and in the palette, so you can get back to them quickly. Only you can see this list."
              />
            </Card>
          );
        const now = new Date();
        const groups = new Map<string, RecentEntry[]>();
        for (const r of list) {
          const label = dayLabel(r.visitedAt, now);
          groups.set(label, [...(groups.get(label) ?? []), r]);
        }
        return (
          <div className="flex flex-col gap-4" data-testid="recents-list">
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-zinc-500">Only you can see your history. It also boosts these pages in search.</p>
              <Button
                size="sm"
                variant="ghost"
                icon={<Trash2 />}
                loading={clear.isPending}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: 'Clear your history?',
                    message: 'This removes every recently viewed page from the palette and from search ranking. Favorites and saved views are kept.',
                    confirmLabel: 'Clear history',
                    danger: true,
                  });
                  if (ok) clear.mutate();
                }}
              >
                Clear history
              </Button>
            </div>
            {[...groups.entries()].map(([label, items]) => (
              <section key={label}>
                <h3 className="mb-1.5 px-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</h3>
                <Card className="overflow-hidden">
                  <ul className="divide-y divide-zinc-800/50">
                    {items.map((r) => (
                      <li key={r.id} className="group flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/20">
                        <EntryIcon type={r.type} fallback="history" />
                        <Link to={r.url} className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-zinc-100 group-hover:text-zinc-50">{r.title}</span>
                          <span className="block truncate text-xs text-zinc-500">{r.subtitle || r.url}</span>
                        </Link>
                        <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline">{pluralize(r.count, 'visit')}</span>
                        <RelativeTime value={r.visitedAt} className="shrink-0 text-[11px] text-zinc-500" />
                        <IconButton
                          size="sm"
                          label={`Remove ${r.title} from history`}
                          className="opacity-60 group-hover:opacity-100"
                          disabled={remove.isPending}
                          onClick={() => remove.mutate(r)}
                        >
                          <X />
                        </IconButton>
                      </li>
                    ))}
                  </ul>
                </Card>
              </section>
            ))}
          </div>
        );
      }}
    </QueryState>
  );
}
