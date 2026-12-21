import { clsx } from 'clsx';
import { BellOff, ServerCog } from 'lucide-react';
import { Link } from 'react-router';
import { HOST_STATUSES } from '@shared/infrastructure';
import { SectionCard } from '../../components/data';
import { StatusDot } from '../../components/status';
import { ButtonLink } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useHostSummary } from './api';
import { HOST_STATUS_META } from './parts';

/** Host counts for the overview page; renders nothing until a host has reported. */
export function InfrastructureOverviewCard() {
  const summary = useHostSummary();
  const d = summary.data;
  if (!d || d.total === 0) return null;
  return (
    <SectionCard
      title="Infrastructure"
      icon={<ServerCog />}
      actions={
        <ButtonLink to="/infrastructure/map" size="xs" variant="ghost">
          Host map
        </ButtonLink>
      }
    >
      <div className="grid grid-cols-3 gap-2">
        {HOST_STATUSES.map((s) => {
          const meta = HOST_STATUS_META[s];
          const n = d.byStatus[s] ?? 0;
          return (
            <Link
              key={s}
              to={`/infrastructure?status=${s}`}
              title={meta.hint}
              className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2 transition-colors hover:border-zinc-700 hover:bg-zinc-800/30"
            >
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                <StatusDot status={meta.dot} pulse={false} />
                {meta.label}
              </div>
              <div className={clsx('tabular mt-0.5 text-lg font-semibold', n > 0 && s !== 'up' ? meta.text : 'text-zinc-100')}>{formatNumber(n)}</div>
            </Link>
          );
        })}
      </div>
      <div className="mt-3 flex items-center justify-between text-xs text-zinc-500">
        <Link to="/infrastructure" className="hover:text-zinc-200">
          {formatNumber(d.total)} {d.total === 1 ? 'host' : 'hosts'}
        </Link>
        {d.muted > 0 && (
          <Link to="/infrastructure?q=muted:true" className="inline-flex items-center gap-1 hover:text-zinc-200">
            <BellOff className="size-3" />
            {formatNumber(d.muted)} muted
          </Link>
        )}
      </div>
    </SectionCard>
  );
}
