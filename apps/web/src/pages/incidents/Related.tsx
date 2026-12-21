import clsx from 'clsx';
import { ArrowRight, Megaphone } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { IncidentListItem } from '@shared/incidents';
import { RelativeTime, SectionCard } from '../../components/data';
import type { MenuItem } from '../../components/overlay';
import { useIncidentList, type IncidentQuery } from './api';
import { incidentHref, SeverityChip, StateBadge } from './common';

/** Compact incident rows for pages outside the incidents area. */
export function IncidentRows({ list }: { list: IncidentListItem[] }) {
  return (
    <ul className="@container divide-y divide-zinc-800/70">
      {list.map((i) => (
        <li key={i.id}>
          <Link to={incidentHref(i)} className="flex min-w-0 items-center gap-2.5 px-4 py-2.5 hover:bg-zinc-800/30">
            <SeverityChip severity={i.severity} className="shrink-0" />
            <span className="shrink-0 font-mono text-[11px] text-zinc-500">{i.key}</span>
            <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{i.title}</span>
            <StateBadge state={i.state} className="shrink-0" />
            <span className="hidden w-16 shrink-0 text-right text-[11px] text-zinc-500 @md:inline">
              <RelativeTime value={i.declaredAt} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * Incidents related to something (an alert, monitor or service), open ones first.
 * Without `emptyText` the card only shows up once there is something to list.
 */
export function RelatedIncidents({
  query,
  title = 'Incidents',
  description,
  viewAllHref,
  actions,
  emptyText,
  limit = 5,
  className,
}: {
  query: IncidentQuery;
  title?: ReactNode;
  description?: ReactNode;
  /** Link to the filtered incident list, shown when there may be more. */
  viewAllHref?: string;
  actions?: ReactNode;
  emptyText?: ReactNode;
  limit?: number;
  className?: string;
}) {
  const res = useIncidentList({ sort: 'default', ...query, limit: limit + 1 });
  const list = res.data ?? [];
  if (emptyText === undefined && (res.isLoading || res.error || !list.length)) return null;
  const more = list.length > limit;
  return (
    <SectionCard
      title={title}
      icon={<Megaphone />}
      description={description}
      className={className}
      bodyClassName="p-0"
      actions={
        <>
          {actions}
          {viewAllHref && list.length > 0 && (
            <Link to={viewAllHref} className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200">
              {more ? 'View all' : 'Open list'}
              <ArrowRight className="size-3" />
            </Link>
          )}
        </>
      }
    >
      {list.length ? (
        <IncidentRows list={list.slice(0, limit)} />
      ) : (
        <p className={clsx('px-4 py-3 text-xs', res.error ? 'text-rose-300' : 'text-zinc-500')}>
          {res.isLoading ? 'Loading incidents…' : res.error ? "Couldn't load incidents." : emptyText}
        </p>
      )}
    </SectionCard>
  );
}

/** "Declare incident" entry for action menus on other pages. */
export const declareMenuItem = (onClick: () => void): MenuItem => ({ label: 'Declare incident', icon: <Megaphone />, onClick });
