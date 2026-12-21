// Star (favorite) toggle for page and entity headers. `<StarButton />` stars the current page;
// pass `entry` to star a specific entity, e.g. `<StarButton entry={{ type: 'monitor', entityId: m.id, title: m.name, url: `/monitors/${m.id}` }} />`.
import { clsx } from 'clsx';
import { Star } from 'lucide-react';
import { useLocation } from 'react-router';
import { useFavoriteFor, useToggleFavorite, type EntryInput } from './api';
import { describePage } from './recents';

export function StarButton({
  entry,
  showLabel = false,
  className,
}: {
  /** What to star; defaults to the current page (its title, section and URL). */
  entry?: EntryInput;
  /** Shows "Star" / "Starred" next to the icon. */
  showLabel?: boolean;
  className?: string;
}) {
  const location = useLocation();
  const url = entry?.url ?? `${location.pathname}${location.search}`;
  const favorite = useFavoriteFor(url);
  const toggle = useToggleFavorite();
  const starred = Boolean(favorite);
  const label = starred ? 'Remove from favorites' : 'Add to favorites';
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={label}
      title={`${label} (palette: “Star this page”)`}
      data-testid="star-button"
      disabled={toggle.isPending}
      onClick={() => toggle.mutate({ entry: entry ?? describePage(location.pathname, location.search), starred })}
      className={clsx(
        'focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors disabled:cursor-wait',
        starred
          ? 'border-amber-500/30 bg-amber-500/10 text-amber-200 hover:bg-amber-500/15'
          : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-100',
        className,
      )}
    >
      <Star className={clsx('size-3.5', starred && 'fill-amber-400 text-amber-400')} />
      {showLabel && <span>{starred ? 'Starred' : 'Star'}</span>}
    </button>
  );
}
