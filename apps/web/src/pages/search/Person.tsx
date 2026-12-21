// /search/people/:id — who someone is and how to reach them: teams, whether they are on call now
// or next, their upcoming shifts, the schedules and escalation policies they are part of, and the
// alerts they recently handled. The target of every person search result.
import { AtSign, BellRing, CalendarClock, Clock, Mail, PhoneCall, ShieldAlert, Users } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { usePerson, type Person } from '../../components/command/api';
import { StarButton } from '../../components/command/StarButton';
import { CopyButton, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { AlertStatusBadge, SeverityBadge } from '../../components/status';
import { Avatar, Badge, ButtonLink } from '../../components/ui';
import { ROLE_DESCRIPTIONS } from '../../lib/auth';
import { formatDateTime, formatInZone, titleCase } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import type { AlertStatus, Role, Severity } from '../../lib/types';

export default function PersonPage() {
  const { id = '' } = useParams();
  const person = usePerson(id);
  useDocumentTitle(person.data?.user.name ?? 'Person');
  return <QueryState query={person}>{(p) => <PersonView p={p} />}</QueryState>;
}

const hours = (a: string, b: string) => Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 3_600_000);

function span(start: string, end: string): string {
  const h = hours(start, end);
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${Math.round(h * 10) / 10} h`;
  return `${Math.round(h / 24)} days`;
}

function PersonView({ p }: { p: Person }) {
  const { user } = p;
  const url = `/search/people/${user.id}`;
  const role = user.role as Role;
  return (
    <div className="flex flex-col gap-5" data-testid="person-page">
      <PageHeader
        title={user.name}
        icon={<Avatar name={user.name} size="md" />}
        back={{ to: '/search?q=%40', label: 'People' }}
        description={
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <a href={`mailto:${user.email}`} className="text-zinc-400 hover:text-zinc-200">
              {user.email}
            </a>
            <CopyButton text={user.email} size="xs" />
            <span className="text-zinc-700">·</span>
            <span title={ROLE_DESCRIPTIONS[role]}>{titleCase(user.role)}</span>
            {user.timezone && (
              <>
                <span className="text-zinc-700">·</span>
                <span>
                  {formatInZone(new Date(), user.timezone, { hour: '2-digit', minute: '2-digit' })} local time ({user.timezone})
                </span>
              </>
            )}
          </span>
        }
        actions={
          <>
            <StarButton entry={{ type: 'user', entityId: user.id, title: user.name, subtitle: user.email, url }} showLabel />
            <ButtonLink to={`mailto:${user.email}`} reloadDocument variant="secondary" size="sm" icon={<Mail />}>
              Email
            </ButtonLink>
          </>
        }
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <SectionCard title="On call" icon={<PhoneCall />}>
          <OnCall p={p} />
        </SectionCard>
        <SectionCard title="Teams" icon={<Users />}>
          {p.teams.length ? (
            <div className="flex flex-wrap gap-1.5">
              {p.teams.map((t) => (
                <Link key={t} to={`/search?${new URLSearchParams({ q: `team:${t}` })}`} title={`Everything owned by @${t}`}>
                  <Badge tone="sky" icon={<AtSign />}>
                    {t}
                  </Badge>
                </Link>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">Not on any team.</p>
          )}
        </SectionCard>
        <SectionCard title="Schedules" icon={<CalendarClock />}>
          {p.schedules.length ? (
            <ul className="flex flex-col gap-1.5 text-[13px]">
              {p.schedules.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2">
                  <Link to={`/schedules/${s.id}`} className="truncate text-zinc-200 hover:text-accent-200">
                    {s.name}
                  </Link>
                  <span className="shrink-0 text-[11px] text-zinc-500">{s.timezone}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">Not on any schedule.</p>
          )}
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard title="Upcoming shifts" description="The next 14 days, in your time zone" icon={<Clock />} bodyClassName="">
          {p.shifts.length ? (
            <ul className="divide-y divide-zinc-800/60" data-testid="person-shifts">
              {p.shifts.map((s, i) => {
                const now = Date.now();
                const live = new Date(s.start).getTime() <= now && new Date(s.end).getTime() > now;
                return (
                  <li key={`${s.scheduleId}:${s.start}:${i}`} className="flex items-center gap-3 px-4 py-2 text-[13px]">
                    <Link to={`/schedules/${s.scheduleId}`} className="w-40 shrink-0 truncate text-zinc-200 hover:text-accent-200">
                      {s.schedule}
                    </Link>
                    <span className="min-w-0 flex-1 truncate text-zinc-400">
                      {formatDateTime(s.start)} → {formatDateTime(s.end)}
                    </span>
                    <span className="shrink-0 text-xs text-zinc-500">{span(s.start, s.end)}</span>
                    {live && <Badge tone="emerald">Now</Badge>}
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState compact icon={<Clock />} title="No shifts in the next 14 days" />
          )}
        </SectionCard>

        <SectionCard title="Escalation policies" description="Where alerts reach them" icon={<ShieldAlert />} bodyClassName="">
          {p.policies.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {p.policies.map((pol) => (
                <li key={pol.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
                  <Link to={`/escalation-policies/${pol.id}`} className="min-w-0 flex-1 truncate text-zinc-200 hover:text-accent-200">
                    {pol.name}
                  </Link>
                  <span className="text-xs text-zinc-500">
                    {pol.steps.length === 1 ? 'Step' : 'Steps'} {pol.steps.join(', ')}
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {pol.via.map((v) => (
                      <Badge key={v} tone={v === 'direct' ? 'accent' : 'neutral'} title={v === 'direct' ? 'Named in the policy' : `Through the schedule ${v}`}>
                        {v === 'direct' ? 'Directly' : `via ${v}`}
                      </Badge>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<ShieldAlert />} title="Not in any escalation policy" description="Alerts can’t page them until a policy or schedule includes them." />
          )}
        </SectionCard>
      </div>

      <SectionCard title="Recently handled alerts" description="Alerts they acknowledged or resolved" icon={<BellRing />} bodyClassName="">
        {p.recentAlerts.length ? (
          <ul className="divide-y divide-zinc-800/60">
            {p.recentAlerts.map((a) => (
              <li key={a.id} className="flex items-center gap-3 px-4 py-2 text-[13px]">
                <SeverityBadge severity={a.severity as Severity} />
                <Link to={`/alerts/${a.id}`} className="min-w-0 flex-1 truncate text-zinc-200 hover:text-accent-200">
                  {a.summary}
                </Link>
                <span className="hidden shrink-0 text-xs text-zinc-500 md:inline">{a.service}</span>
                <AlertStatusBadge status={a.status as AlertStatus} />
                <RelativeTime value={a.updatedAt} className="w-20 shrink-0 text-right text-[11px] text-zinc-500" />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState compact icon={<BellRing />} title="No alerts handled yet" />
        )}
      </SectionCard>
    </div>
  );
}

function OnCall({ p }: { p: Person }) {
  const { now, next } = p.onCall;
  if (now.length) {
    return (
      <div className="flex flex-col gap-2" data-testid="person-oncall">
        <Badge tone="emerald" className="w-fit">
          On call now
        </Badge>
        <ul className="flex flex-col gap-1 text-[13px]">
          {now.map((s) => (
            <li key={`${s.scheduleId}:${s.start}`} className="text-zinc-300">
              <Link to={`/schedules/${s.scheduleId}`} className="text-zinc-100 hover:text-accent-200">
                {s.schedule}
              </Link>{' '}
              <span className="text-zinc-500">until {formatDateTime(s.end)}</span>
            </li>
          ))}
        </ul>
        {next && (
          <p className="text-xs text-zinc-500">
            Then {next.schedule} from {formatDateTime(next.start)}
          </p>
        )}
      </div>
    );
  }
  if (next) {
    return (
      <div className="flex flex-col gap-2" data-testid="person-oncall">
        <Badge tone="neutral" className="w-fit">
          Off call
        </Badge>
        <p className="text-[13px] text-zinc-300">
          Next:{' '}
          <Link to={`/schedules/${next.scheduleId}`} className="text-zinc-100 hover:text-accent-200">
            {next.schedule}
          </Link>{' '}
          <span className="text-zinc-500">
            <RelativeTime value={next.start} /> ({formatDateTime(next.start)})
          </span>
        </p>
      </div>
    );
  }
  return (
    <p className="text-xs text-zinc-500" data-testid="person-oncall">
      Not on call in the next 14 days.
    </p>
  );
}
