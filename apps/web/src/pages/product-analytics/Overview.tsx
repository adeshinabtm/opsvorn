import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, ArrowDownRight, ArrowUpRight, BellRing, ChartLine, Clock, Pause, Pin, Play, Plug, Radio, UserRound, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat } from '../../components/data';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { formatCompact, formatDateTime, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useOverview, useSaved, type AnalyticsOverview, type LiveEvent } from './api';
import { KIND_ICON, KIND_LABEL, PaHeader, analysisHref, eventLabel, paHref, pct, savedHref, shortDuration } from './common';

export default function Overview() {
  useDocumentTitle('Product analytics');
  const overview = useOverview();
  return (
    <div>
      <PaHeader
        tab="overview"
        actions={
          <ButtonLink to={paHref('insights')} size="sm" variant="primary" icon={<ChartLine />}>
            New insight
          </ButtonLink>
        }
      />
      <QueryState query={overview}>{(o) => (isEmpty(o) ? <Onboarding /> : <Dashboard o={o} />)}</QueryState>
    </div>
  );
}

const isEmpty = (o: AnalyticsOverview) => o.people === 0 && o.daily.every((d) => d.events === 0);

function Onboarding() {
  return (
    <EmptyState
      icon={<Plug className="size-6" />}
      title="No product events yet"
      description="Send track, page and identify calls from a Segment-compatible library (analytics.js, analytics-node, mobile SDKs) or the HTTP API. RUM sessions are copied in automatically when the RUM bridge is on."
      action={
        <ButtonLink to={paHref('setup')} variant="primary" icon={<Plug />}>
          Set up a source
        </ButtonLink>
      }
    />
  );
}

function Dashboard({ o }: { o: AnalyticsOverview }) {
  const change = o.eventsPrev24h ? (o.events24h - o.eventsPrev24h) / o.eventsPrev24h : null;
  const days = o.daily.map((d) => d.day);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Events, last 24h"
          value={formatCompact(o.events24h)}
          icon={<Activity />}
          sub={
            change === null ? (
              'No events the day before'
            ) : (
              <span className={clsx('inline-flex items-center gap-0.5', change >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
                {change >= 0 ? <ArrowUpRight className="size-3" /> : <ArrowDownRight className="size-3" />}
                {pct(Math.abs(change))} vs previous 24h
              </span>
            )
          }
        />
        <Stat label="Daily active users" value={formatNumber(o.dau)} icon={<UserRound />} to={paHref('users')} sub="Seen in the last 24h" />
        <Stat label="Weekly active" value={formatNumber(o.wau)} icon={<Users />} sub={o.mau ? `${pct(o.wau / o.mau, 0)} of monthly` : undefined} />
        <Stat label="Monthly active" value={formatNumber(o.mau)} icon={<Users />} sub={`${pluralize(o.people, 'person', 'people')} in total`} />
        <Stat label="Identified" value={pct(o.identifiedShare, 0)} icon={<UserRound />} sub="Of monthly active users" tone="sky" />
        <Stat
          label="Monitors alerting"
          value={`${o.monitors.alerting} / ${o.monitors.total}`}
          icon={<BellRing />}
          tone={o.monitors.alerting ? 'rose' : 'neutral'}
          to={paHref('monitors')}
          sub={o.monitors.total ? 'Product metric monitors' : 'No monitors yet'}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard title="Events per day" description="Track, page and screen calls, last 30 days">
          <TimeseriesChart
            type="bars"
            height={200}
            from={days[0]}
            to={days[days.length - 1]}
            legend="none"
            series={[{ key: 'events', label: 'Events', points: o.daily.map((d) => [d.day, d.events]) }]}
          />
        </SectionCard>
        <SectionCard title="Active users per day" description="Distinct people with at least one event">
          <TimeseriesChart
            type="area"
            height={200}
            from={days[0]}
            to={days[days.length - 1]}
            legend="none"
            series={[{ key: 'users', label: 'Users', points: o.daily.map((d) => [d.day, d.users]), color: '#34d399' }]}
          />
        </SectionCard>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <SectionCard title="Top events" description="Last 7 days" bodyClassName="p-2">
          <RankList
            items={o.topEvents.map((e) => ({
              key: e.name,
              label: eventLabel(e.name),
              count: e.count,
              to: analysisHref('insights', { series: [{ event: e.name, math: 'total' }], range: '7d' }),
            }))}
            empty="No events in the last 7 days"
          />
        </SectionCard>
        <SectionCard title="Top pages" description="Page views, last 7 days" bodyClassName="p-2">
          <RankList
            items={o.topPages.map((p) => ({
              key: p.page,
              label: p.page,
              count: p.count,
              to: analysisHref('insights', { series: [{ event: '$pageview', math: 'total', filters: [{ key: '$page', op: 'eq', value: p.page }] }], range: '7d' }),
            }))}
            mono
            empty="No page views in the last 7 days"
          />
        </SectionCard>
        <PinnedCard />
      </div>

      <LiveEvents />
    </div>
  );
}

function RankList({ items, empty, mono }: { items: Array<{ key: string; label: string; count: number; to: string }>; empty: string; mono?: boolean }) {
  if (!items.length) return <p className="px-2 py-6 text-center text-xs text-zinc-500">{empty}</p>;
  const max = Math.max(...items.map((i) => i.count), 1);
  return (
    <ul className="flex flex-col">
      {items.map((i) => (
        <li key={i.key}>
          <Link to={i.to} className="group relative flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-zinc-800/40">
            <span className="absolute inset-y-1 left-0 rounded bg-accent-500/10" style={{ width: `${(i.count / max) * 100}%` }} aria-hidden />
            <span className={clsx('relative min-w-0 flex-1 truncate text-[13px] text-zinc-200 group-hover:text-zinc-50', mono && 'font-mono text-xs')}>{i.label}</span>
            <span className="tabular relative text-xs text-zinc-400">{formatNumber(i.count)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function PinnedCard() {
  const saved = useSaved();
  const pinned = (saved.data?.saved ?? []).filter((s) => s.pinned);
  return (
    <SectionCard
      title="Pinned analyses"
      description="Saved insights, funnels and more"
      bodyClassName="p-2"
      actions={
        <ButtonLink to={paHref('saved')} size="xs" variant="ghost">
          All saved
        </ButtonLink>
      }
    >
      {pinned.length ? (
        <ul className="flex flex-col">
          {pinned.slice(0, 8).map((s) => {
            const Icon = KIND_ICON[s.kind];
            return (
              <li key={s.id}>
                <Link to={savedHref(s)} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-800/40">
                  <Icon className="size-3.5 shrink-0 text-zinc-500" />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{s.name}</span>
                  <Badge>{KIND_LABEL[s.kind]}</Badge>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="flex items-center justify-center gap-1.5 px-2 py-6 text-center text-xs text-zinc-500">
          <Pin className="size-3.5" /> Pin a saved analysis to show it here
        </p>
      )}
    </SectionCard>
  );
}

function LiveEvents() {
  const [paused, setPaused] = useState(false);
  const live = useQuery({
    queryKey: ['analytics', 'live'],
    queryFn: () => analyticsApi.live({ limit: 25 }),
    refetchInterval: paused ? false : 5000,
  });
  const events = live.data?.events ?? [];
  return (
    <SectionCard
      title={
        <span className="flex items-center gap-2">
          Live events
          {!paused && <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" aria-label="Live" />}
        </span>
      }
      description="The latest calls as they arrive, refreshed every 5 seconds"
      icon={<Radio />}
      bodyClassName="p-0"
      actions={
        <Button size="xs" variant="ghost" icon={paused ? <Play /> : <Pause />} onClick={() => setPaused((p) => !p)}>
          {paused ? 'Resume' : 'Pause'}
        </Button>
      }
    >
      {events.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {events.map((e) => (
            <LiveRow key={e.id} e={e} />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">{live.isLoading ? 'Loading…' : 'Waiting for events'}</p>
      )}
    </SectionCard>
  );
}

function LiveRow({ e }: { e: LiveEvent }) {
  const who = e.userId ?? (e.anonymousId ? `anon ${e.anonymousId.slice(0, 10)}` : e.personId.slice(0, 8));
  // Rows are in arrival order, so the time shown is the arrival; batched or offline events also say
  // how much later than the event they came.
  const late = Date.parse(e.receivedAt) - Date.parse(e.ts);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-[13px]">
      <span
        className="tabular w-20 shrink-0 whitespace-nowrap text-xs text-zinc-500"
        title={`Happened ${formatDateTime(e.ts, { second: '2-digit' })}, received ${formatDateTime(e.receivedAt, { second: '2-digit' })}`}
      >
        {relativeTime(e.receivedAt)}
      </span>
      <Badge tone={e.type === 'track' ? 'accent' : e.type === 'page' ? 'sky' : 'violet'} className="w-12 justify-center">
        {e.type}
      </Badge>
      <span className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-2">
        <span className="truncate font-medium text-zinc-100">{eventLabel(e.name)}</span>
        {late >= 60_000 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-300/80" title="Sent later than it happened, as mobile batches and offline queues do">
            <Clock className="size-3" aria-hidden />
            {shortDuration(Math.round(late / 60_000) * 60_000)} late
          </span>
        )}
      </span>
      {e.page && <span className="hidden max-w-64 truncate font-mono text-xs text-zinc-500 md:inline">{e.page}</span>}
      <Link to={paHref(`users/${encodeURIComponent(e.userId ?? e.personId)}`)} className="max-w-48 truncate text-xs text-accent-300 hover:underline">
        {who}
      </Link>
      <span className="hidden w-28 truncate text-right text-xs text-zinc-500 lg:inline">{e.source ?? 'native'}</span>
    </li>
  );
}
