import clsx from 'clsx';
import { useIncidentCounts } from './api';

/** Open incident count for the sidebar: red while any incident is still active. */
export function IncidentsNavBadge() {
  const { data } = useIncidentCounts({});
  const active = data?.byState.active ?? 0;
  const open = active + (data?.byState.stable ?? 0);
  if (!open) return null;
  return (
    <span
      className={clsx(
        'tabular ml-auto rounded-full px-1.5 py-px text-[10px] font-semibold',
        active ? 'bg-rose-700 text-white' : 'bg-amber-500/20 text-amber-200',
      )}
      title={`${active} active, ${open - active} stable`}
    >
      {open > 99 ? '99+' : open}
    </span>
  );
}
