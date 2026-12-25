import { ArrowRight, Combine, Target } from 'lucide-react';
import { Link } from 'react-router';
import { SectionCard } from '../../components/data';
import { AlertStatusBadge } from '../../components/status';
import { pluralize } from '../../lib/format';
import type { AlertStatus } from '../../lib/types';
import { useGroupOfAlert } from './api';
import { GroupStatus } from './common';

/** On the alert page: the group this alert belongs to, if a correlation rule put it into one. */
export function GroupCard({ alertId }: { alertId: number }) {
  const g = useGroupOfAlert(alertId).data;
  if (!g) return null;
  const origin = g.items.find((a) => a.id === g.origin?.alertId);
  const others = g.items.filter((a) => a.id !== alertId && a.id !== origin?.id);
  return (
    <SectionCard title="Part of one problem" icon={<Combine />} actions={<GroupStatus status={g.status} />}>
      <p className="text-xs text-zinc-400">
        The rule “{g.ruleName}” sees {pluralize(g.alerts, 'alert')} in {pluralize(g.services.length, 'service')} as one problem.
      </p>
      {origin && (
        <div className="mt-3 rounded-lg border border-accent-500/30 bg-accent-500/5 px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5 text-zinc-400">
            <Target className="size-3.5 text-accent-300" /> Probably started {origin.id === alertId ? 'here' : 'with'}
          </div>
          {origin.id !== alertId && (
            <Link to={`/alerts/${origin.id}`} className="mt-1 block text-[13px] font-medium wrap-anywhere text-zinc-100 hover:text-accent-200">
              {origin.summary}
            </Link>
          )}
          {g.origin!.reasons[0] && <p className="mt-1 text-zinc-400">{g.origin!.reasons[0]}</p>}
        </div>
      )}
      {others.length > 0 && (
        <ul className="mt-3 flex flex-col gap-2">
          {others.slice(0, 5).map((a) => (
            <li key={a.id} className="flex items-start gap-2 text-xs">
              <AlertStatusBadge status={a.status as AlertStatus} />
              <Link to={`/alerts/${a.id}`} className="min-w-0 flex-1 truncate pt-0.5 text-zinc-200 hover:text-accent-200" title={`${a.service.name}: ${a.summary}`}>
                {a.summary}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link to={`/correlations/${g.id}`} className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-accent-300 hover:text-accent-200">
        {others.length > 5 ? `Open the group with all ${g.alerts} alerts` : 'Open the group'} <ArrowRight className="size-3" />
      </Link>
    </SectionCard>
  );
}
