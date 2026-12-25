import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Building2, CircleAlert, Gauge, MonitorPlay, MousePointerClick, UserCheck, Users } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Avatar, Badge, Button, ButtonLink } from '../../components/ui';
import { formatDateTime, formatMs, formatNumber, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, type AnalyticsEventRow, type PersonProfile, type SessionSummary } from './api';
import { PaHeader, countryFlag, eventLabel, paHref, personName, propValueText, rumSessionHref, shortDuration } from './common';
import { insightHref } from './Insights';

const EVENTS_PAGE = 50;

export default function UserProfile() {
  const { id = '' } = useParams();
  const profile = useQuery({ queryKey: ['analytics', 'user', id], queryFn: () => analyticsApi.user(id), retry: false });
  useDocumentTitle(profile.data ? `${personName(profile.data)} · Users` : 'User · Product analytics');
  return (
    <div>
      <PaHeader tab="users" />
      <div className="mb-3">
        <ButtonLink to={paHref('users')} size="xs" variant="ghost" icon={<ArrowLeft />}>
          All users
        </ButtonLink>
      </div>
      {profile.error ? <ErrorState error={profile.error} /> : !profile.data ? <LoadingState /> : <Profile p={profile.data} />}
    </div>
  );
}

function Profile({ p }: { p: PersonProfile }) {
  const lcp = p.sessions.map((s) => s.lcpMs).filter((v): v is number => v !== null);
  const errors = p.sessions.reduce((a, s) => a + s.errorCount, 0);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
        <Avatar name={personName(p)} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-lg font-semibold text-zinc-50">{personName(p)}</h2>
            {p.identified ? (
              <Badge tone="emerald" icon={<UserCheck />}>
                identified
              </Badge>
            ) : (
              <Badge tone="neutral">anonymous</Badge>
            )}
            {p.plan && <Badge tone="violet">{p.plan}</Badge>}
            {p.group && (
              <Badge tone="sky" icon={<Building2 />}>
                {p.group.name ?? p.group.groupId}
              </Badge>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
            {p.email && <span>{p.email}</span>}
            <span className="font-mono">{p.userId ?? p.personId}</span>
            {p.country && (
              <span>
                {countryFlag(p.country)} {p.country}
              </span>
            )}
            <span>first seen {relativeTime(p.firstSeen)}</span>
            <span>last seen {relativeTime(p.lastSeen)}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Events" value={formatNumber(p.eventCount)} icon={<MousePointerClick />} />
        <Stat label="Sessions (recent)" value={formatNumber(p.sessions.length)} icon={<Users />} />
        <Stat label="Median page load (LCP)" value={lcp.length ? formatMs(median(lcp)) : '—'} icon={<Gauge />} tone={lcp.length && median(lcp) > 2500 ? 'amber' : undefined} />
        <Stat label="Errors seen" value={formatNumber(errors)} icon={<CircleAlert />} tone={errors ? 'rose' : undefined} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="flex flex-col gap-4 xl:col-span-2">
          <SectionCard title="Activity" description="Events per day, last 90 days">
            <TimeseriesChart
              type="bars"
              height={140}
              legend="none"
              series={[{ key: 'events', label: 'Events', points: p.activity.map((a) => [Date.parse(`${a.day}T00:00:00Z`), a.count]) }]}
              emptyLabel="No recent activity"
            />
          </SectionCard>
          <SectionCard title="Sessions" description="Linked to RUM when the session was recorded" bodyClassName="p-0">
            {p.sessions.length ? <SessionsTable sessions={p.sessions} /> : <EmptyState compact title="No sessions" />}
          </SectionCard>
          <EventTimeline id={p.userId ?? p.personId} topEvents={p.topEvents} />
        </div>
        <div className="flex flex-col gap-4">
          <SectionCard title="Properties" bodyClassName="p-0">
            <Properties values={p.properties} />
          </SectionCard>
          {p.group && (
            <SectionCard title="Company" icon={<Building2 />} bodyClassName="p-0">
              <div className="px-4 pt-3 pb-1 text-[13px] font-medium text-zinc-100">
                {p.group.name ?? p.group.groupId} <span className="font-mono text-[11px] text-zinc-500">{p.group.groupId}</span>
              </div>
              <Properties values={p.group.properties} />
            </SectionCard>
          )}
          <SectionCard title="Segments">
            {p.segments.length ? (
              <div className="flex flex-wrap gap-1.5">
                {p.segments.map((s) => (
                  <Link key={s.id} to={paHref(`segments/${s.id}`)}>
                    <Badge tone="accent">{s.name}</Badge>
                  </Link>
                ))}
              </div>
            ) : (
              <p className="text-xs text-zinc-500">Not in any segment.</p>
            )}
          </SectionCard>
          <SectionCard title="Top events" description="Last 90 days">
            {p.topEvents.length ? (
              <ul className="flex flex-col gap-1.5">
                {p.topEvents.map((e) => (
                  <li key={e.name} className="flex items-center gap-2 text-[13px]">
                    <Link to={insightHref(e.name)} className="min-w-0 flex-1 truncate text-zinc-200 hover:text-accent-200">
                      {eventLabel(e.name)}
                    </Link>
                    <span className="tabular text-xs text-zinc-500">{formatNumber(e.count)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">No events.</p>
            )}
          </SectionCard>
          <SectionCard title="Identities" description="IDs merged into this person">
            <div className="flex flex-col gap-1">
              {p.identities.map((i) => (
                <code key={i} className="truncate rounded bg-zinc-950/50 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {i}
                </code>
              ))}
            </div>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function median(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function Properties({ values }: { values: Record<string, unknown> }) {
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return <p className="px-4 py-3 text-xs text-zinc-500">No properties.</p>;
  return (
    <dl className="divide-y divide-zinc-800/60">
      {entries.map(([k, v]) => (
        <div key={k} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2 px-4 py-1.5 text-[13px]">
          <dt className="truncate font-mono text-[12px] text-zinc-500" title={k}>
            {k}
          </dt>
          <dd className="truncate text-zinc-200" title={propValueText(v)}>
            {propValueText(v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function SessionsTable({ sessions }: { sessions: SessionSummary[] }) {
  return (
    <Table>
      <THead>
        <TH>Started</TH>
        <TH>Length</TH>
        <TH className="text-right">Pages</TH>
        <TH className="text-right">Events</TH>
        <TH priority={2}>Device</TH>
        <TH priority={3} className="text-right">LCP</TH>
        <TH priority={3} className="text-right">INP</TH>
        <TH>Problems</TH>
        <TH />
      </THead>
      <tbody>
        {sessions.map((s) => (
          <TR key={s.sessionId}>
            <TD className="whitespace-nowrap text-zinc-300">{formatDateTime(s.startedAt)}</TD>
            <TD className="tabular text-zinc-400">{shortDuration(Date.parse(s.endedAt) - Date.parse(s.startedAt))}</TD>
            <TD className="tabular text-right text-zinc-300">{s.pageCount}</TD>
            <TD className="tabular text-right text-zinc-300">{s.eventCount}</TD>
            <TD priority={2} className="text-xs text-zinc-400">
              {[s.browser, s.device, s.country && `${countryFlag(s.country)} ${s.country}`, s.version && `v${s.version.replace(/^v/, '')}`].filter(Boolean).join(' · ') || '—'}
            </TD>
            <TD priority={3} className={`tabular text-right ${s.lcpMs !== null && s.lcpMs > 2500 ? 'text-amber-300' : 'text-zinc-400'}`}>{s.lcpMs === null ? '—' : formatMs(s.lcpMs)}</TD>
            <TD priority={3} className={`tabular text-right ${s.inpMs !== null && s.inpMs > 200 ? 'text-amber-300' : 'text-zinc-400'}`}>{s.inpMs === null ? '—' : formatMs(s.inpMs)}</TD>
            <TD className="max-w-xs">
              <div className="flex flex-col gap-0.5 text-xs">
                {s.slowRequests.slice(0, 2).map((r) => (
                  <span key={r.name} className="truncate text-amber-300" title={r.name}>
                    slow {r.name} ({formatMs(r.ms)})
                  </span>
                ))}
                {s.topError && (
                  <span className="truncate text-rose-300" title={s.topError}>
                    {s.errorCount > 1 ? `${s.errorCount} errors: ` : ''}
                    {s.topError}
                  </span>
                )}
                {!s.slowRequests.length && !s.topError && <span className="text-zinc-600">—</span>}
              </div>
            </TD>
            <TD className="text-right">
              {s.rum && (
                <ButtonLink to={rumSessionHref(s.rum)} size="xs" variant="ghost" icon={<MonitorPlay />}>
                  RUM
                </ButtonLink>
              )}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function EventTimeline({ id, topEvents }: { id: string; topEvents: Array<{ name: string; count: number }> }) {
  const [name, setName] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const events = useInfiniteQuery({
    queryKey: ['analytics', 'user-events', id, name],
    queryFn: ({ pageParam }) => analyticsApi.userEvents(id, { limit: EVENTS_PAGE, before: pageParam ?? undefined, name: name || undefined }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => (last.events.length < EVENTS_PAGE ? undefined : Date.parse(last.events[last.events.length - 1]!.ts)),
  });
  const rows: AnalyticsEventRow[] = events.data?.pages.flatMap((p) => p.events) ?? [];
  return (
    <SectionCard
      title="Event timeline"
      bodyClassName="p-0"
      actions={
        <Select aria-label="Event filter" inputSize="sm" className="w-48" value={name} onChange={(e) => setName(e.target.value)}>
          <option value="">All events</option>
          {topEvents.map((e) => (
            <option key={e.name} value={e.name}>
              {eventLabel(e.name)}
            </option>
          ))}
        </Select>
      }
    >
      {events.error ? (
        <ErrorState error={events.error} />
      ) : !events.data ? (
        <LoadingState />
      ) : !rows.length ? (
        <EmptyState compact title="No events" />
      ) : (
        <div>
          <ul className="divide-y divide-zinc-800/60">
            {rows.map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => setOpen(open === e.id ? null : e.id)} className="flex w-full items-center gap-3 px-4 py-1.5 text-left text-[13px] hover:bg-zinc-800/20">
                  <span className="tabular w-36 shrink-0 text-xs text-zinc-500">{formatDateTime(e.ts, { second: '2-digit' })}</span>
                  <span className="shrink-0 font-medium text-zinc-100">{eventLabel(e.name)}</span>
                  {e.page && <span className="min-w-0 truncate font-mono text-[11px] text-zinc-500">{e.page}</span>}
                  <span className="ml-auto shrink-0 text-[11px] text-zinc-600">{e.type !== 'track' ? e.type : ''}</span>
                </button>
                {open === e.id && (
                  <div className="bg-zinc-950/40 px-4 py-2">
                    <dl className="grid grid-cols-[10rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                      {Object.entries({
                        url: e.url,
                        browser: e.browser,
                        os: e.os,
                        device: e.device,
                        country: e.country,
                        version: e.version,
                        source: e.source,
                        sessionId: e.sessionId,
                        anonymousId: e.anonymousId,
                        ...e.properties,
                      })
                        .filter(([, v]) => v !== null && v !== undefined && v !== '')
                        .map(([k, v]) => (
                          <div key={k} className="contents">
                            <dt className="truncate font-mono text-zinc-500">{k}</dt>
                            <dd className="truncate text-zinc-300">{propValueText(v)}</dd>
                          </div>
                        ))}
                    </dl>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {events.hasNextPage && (
            <div className="border-t border-zinc-800/70 px-4 py-2">
              <Button size="xs" variant="ghost" loading={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()}>
                Load older events
              </Button>
            </div>
          )}
        </div>
      )}
    </SectionCard>
  );
}
