import { useQuery } from '@tanstack/react-query';
import { ArrowRight, History, Milestone } from 'lucide-react';
import { Link } from 'react-router';
import { changeEnvironmentQuery, type ChangesAround, type NearbyChange } from '@shared/insights';
import { LoadingState, SectionCard } from '../../components/data';
import { http } from '../../lib/api';
import { inkColor } from '../../lib/colors';
import { formatDateTime, formatDuration, pluralize } from '../../lib/format';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS } from './api';

const MINUTE = 60_000;

function when(ts: number, start: number): string {
  const apart = Math.abs(start - ts);
  if (apart < MINUTE) return 'at the same time';
  return `${formatDuration(Math.floor(apart / MINUTE) * 60)} ${ts < start ? 'before' : 'after'}`;
}

const about = (c: NearbyChange): string =>
  [c.service, c.relation === 'dependency' && 'called by the affected service', c.author && `by ${c.author}`].filter(Boolean).join(' · ');

const eventLink = (d: ChangesAround, event?: string): string => {
  const params = new URLSearchParams({ from: String(d.from), to: String(d.to) });
  if (event) params.set('event', event);
  else {
    params.set('kind', 'deployment,config,feature_flag,infrastructure');
    if (d.env) params.set('q', changeEnvironmentQuery(d.env));
  }
  return `/events?${params}`;
};

/** On alert and incident pages: deployments and other changes from shortly before it began. */
export function ChangesCard({ of }: { of: { alert: number } | { incident: string } }) {
  const path = 'alert' in of ? `/alerts/${of.alert}/changes` : `/incidents/${encodeURIComponent(of.incident)}/changes`;
  const res = useQuery({ queryKey: ['changes-around', path], queryFn: () => http.get<ChangesAround>(path), staleTime: MINUTE });
  const d = res.data;
  return (
    <SectionCard title="What changed" icon={<History />} description={d && `In the ${formatDuration((d.start - d.from) / 1000)} before and ${formatDuration((d.to - d.start) / 1000)} after it began`}>
      {res.isLoading ? (
        <LoadingState className="py-3" />
      ) : !d ? (
        <p className="text-xs text-rose-300">Couldn't load the changes.</p>
      ) : (
        <>
          {d.changes.length === 0 && (
            <p className="text-xs text-zinc-500">
              No deployments, configuration or flag changes{d.services.length > 0 && ` to ${d.services.join(', ')}`}.
              {d.more === 0 && ' Send them as events and they show up here.'}
            </p>
          )}
          <ul className="flex flex-col gap-3">
            {d.changes.map((c) => {
              const Icon = EVENT_KIND_ICONS[c.kind] ?? Milestone;
              return (
                <li key={c.id} className="flex items-start gap-2.5 text-xs">
                  <Icon className="mt-0.5 size-3.5 shrink-0" style={{ color: inkColor(EVENT_KIND_COLORS[c.kind]) }} />
                  <div className="min-w-0 flex-1">
                    <Link to={eventLink(d, c.id)} className="text-[13px] font-medium wrap-anywhere text-zinc-200 hover:text-accent-200">
                      {c.title}
                    </Link>
                    {about(c) && <div className="mt-0.5 text-zinc-500">{about(c)}</div>}
                  </div>
                  <span className="tabular shrink-0 pt-0.5 text-zinc-400" title={formatDateTime(c.ts, { second: '2-digit' })}>
                    {when(c.ts, d.start)}
                  </span>
                </li>
              );
            })}
          </ul>
          {d.more > 0 && (
            <Link
              to={eventLink(d)}
              className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-accent-300 hover:text-accent-200"
            >
              {d.changes.length ? pluralize(d.more, 'more change') : `${pluralize(d.more, 'change')} elsewhere`} <ArrowRight className="size-3" />
            </Link>
          )}
        </>
      )}
    </SectionCard>
  );
}
