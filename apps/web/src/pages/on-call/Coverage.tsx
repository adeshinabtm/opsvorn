import { clsx } from 'clsx';
import { BellOff, BellRing, CalendarCheck2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, ButtonLink } from '../../components/ui';
import { relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCoverage, type CoverageView } from './api';
import { durationBetween, formatHours, formatRange, zoneLabel } from './common';

const DAYS = [
  { value: '7', label: '7 days' },
  { value: '14', label: '14 days' },
  { value: '30', label: '30 days' },
];

type Sched = CoverageView['schedules'][number];

/** The look-ahead window as one bar with the uncovered stretches in red. */
function WindowBar({ s, from, days }: { s: Sched; from: string; days: number }) {
  const start = Date.parse(from);
  const span = days * 86_400_000;
  return (
    <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-emerald-500/20">
      {Array.from({ length: days - 1 }, (_, i) => (
        <span key={i} className="absolute inset-y-0 w-px bg-zinc-950/60" style={{ left: `${((i + 1) / days) * 100}%` }} />
      ))}
      {s.gaps.map((g) => {
        const left = Math.max(0, (Date.parse(g.start) - start) / span);
        const right = Math.min(1, (Date.parse(g.end) - start) / span);
        return (
          <span
            key={g.start}
            title={`${formatRange(g.start, g.end, s.timezone)} uncovered`}
            className="absolute inset-y-0 rounded-sm bg-rose-500"
            style={{ left: `${left * 100}%`, width: `max(3px, ${(right - left) * 100}%)` }}
          />
        );
      })}
    </div>
  );
}

function ScheduleGaps({ s, from, days }: { s: Sched; from: string; days: number }) {
  const hours = s.gaps.reduce((sum, g) => sum + g.hours, 0);
  return (
    <SectionCard
      title={
        <Link to={`/schedules/${s.id}`} className="hover:underline">
          {s.name}
        </Link>
      }
      icon={<ShieldAlert className="text-rose-400" />}
      description={`${s.gaps.length} gap${s.gaps.length === 1 ? '' : 's'} · ${formatHours(hours)} with nobody on call · times in ${s.timezone} (${zoneLabel(s.timezone)})`}
      actions={
        <>
          {!s.coverageAlerts && (
            <Badge tone="slate" icon={<BellOff />} title="Coverage notices are off for this schedule">
              Notices off
            </Badge>
          )}
          <ButtonLink size="xs" to={`/schedules/${s.id}?at=${encodeURIComponent(s.gaps[0]!.start)}`}>
            Fix on timeline
          </ButtonLink>
        </>
      }
    >
      <WindowBar s={s} from={from} days={days} />
      <ul className="mt-3 flex flex-col divide-y divide-zinc-800/70">
        {s.gaps.map((g) => (
          <li key={g.start} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
            <span className="text-zinc-200">
              {formatRange(g.start, g.end, s.timezone)}
              <span className="ml-2 text-xs text-zinc-500">
                {durationBetween(g.start, g.end)} · starts {relativeTime(g.start)}
              </span>
            </span>
            {g.notifiedAt ? (
              <Badge tone="sky" icon={<BellRing />} title="Owners were told about this gap">
                Owners notified {relativeTime(g.notifiedAt)}
              </Badge>
            ) : (
              <Badge tone="neutral">Not yet notified</Badge>
            )}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

export default function CoveragePage() {
  useDocumentTitle('Coverage');
  const [days, setDays] = useState('14');
  const q = useCoverage(Number(days));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl options={DAYS} value={days} onChange={setDays} size="sm" />
        <p className="text-xs text-zinc-500">Owners and channels of a schedule are notified ahead of each gap, once.</p>
      </div>
      <QueryState query={q}>
        {(c) => {
          const withGaps = c.schedules.filter((s) => s.gaps.length);
          const covered = c.schedules.filter((s) => !s.gaps.length);
          const hours = withGaps.reduce((sum, s) => sum + s.gaps.reduce((a, g) => a + g.hours, 0), 0);
          return (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Stat label="Gaps ahead" value={c.total} icon={<ShieldAlert />} tone={c.total ? 'rose' : 'emerald'} />
                <Stat label="Uncovered time" value={formatHours(hours)} icon={<ShieldAlert />} tone={hours ? 'rose' : 'neutral'} />
                <Stat label="Schedules with gaps" value={`${withGaps.length} of ${c.schedules.length}`} icon={<CalendarCheck2 />} />
                <Stat label="Fully covered" value={covered.length} icon={<ShieldCheck />} tone={covered.length ? 'emerald' : 'neutral'} />
              </div>
              {withGaps.map((s) => (
                <ScheduleGaps key={s.id} s={s} from={c.from} days={c.days} />
              ))}
              {!c.schedules.length ? (
                <SectionCard title="Coverage" bodyClassName="p-0">
                  <EmptyState compact icon={<CalendarCheck2 />} title="No schedules yet" description="Create a schedule to see who is on call and where nobody is." />
                </SectionCard>
              ) : (
                covered.length > 0 && (
                  <SectionCard title="Fully covered" icon={<ShieldCheck className="text-emerald-400" />} bodyClassName="p-0">
                    <ul className="divide-y divide-zinc-800/70">
                      {covered.map((s) => (
                        <li key={s.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
                          <Link to={`/schedules/${s.id}`} className="min-w-0 flex-1 truncate text-zinc-100 hover:underline">
                            {s.name}
                          </Link>
                          <span className="text-xs text-zinc-500">{s.timezone}</span>
                          <span className={clsx('w-40')}>
                            <WindowBar s={s} from={c.from} days={c.days} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  </SectionCard>
                )
              )}
            </>
          );
        }}
      </QueryState>
    </div>
  );
}
