import { clsx } from 'clsx';
import { BellRing, CircleCheck, Play, Radar, SlidersHorizontal, Sparkles, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { serviceLabel } from '@shared/apm';
import { INSIGHT_KINDS, INSIGHT_SEVERITIES, type InsightCounts, type InsightKind, type InsightRunStats, type InsightSeverity, type InsightStatus, type InsightStoryCard } from '@shared/insights';
import { EmptyState, ErrorState, PageHeader, Tabs } from '../../components/data';
import { SearchInput, Select, Toggle } from '../../components/form';
import { SEVERITY_META } from '../../components/status';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { relativeTime } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useApmServices } from '../apm/api';
import { EnvSelect, useParam } from '../apm/util';
import { useInsightFeed, useRunDetection } from './api';
import {
  EpisodesPill,
  formatInsightValue,
  formatSpan,
  groupEpisodes,
  insightEnd,
  insightPath,
  InsightScope,
  InsightSpark,
  InsightStatusBadge,
  KindIcon,
  kindLabel,
  MutedBadge,
  SeverityPill,
} from './parts';

type StatusTab = InsightStatus | 'all';
const STATUS_TABS: StatusTab[] = ['open', 'resolved', 'dismissed', 'all'];
const STATUS_LABELS: Record<StatusTab, string> = { open: 'Open', resolved: 'Resolved', dismissed: 'Dismissed', all: 'All' };

const parseList = <T extends string>(raw: string, allowed: readonly T[]): T[] => raw.split(',').filter((v): v is T => (allowed as readonly string[]).includes(v));

export default function InsightsFeed() {
  useDocumentTitle('Insights');
  const range = useTimeRange('1d');
  const isAdmin = useCan('admin');
  const [statusParam, setStatus] = useParam('status', 'open');
  const status = (STATUS_TABS as string[]).includes(statusParam) ? (statusParam as StatusTab) : 'open';
  const [severityParam, setSeverity] = useParam('severity');
  const [kindParam, setKind] = useParam('kind');
  const [service, setService] = useParam('service');
  const [env, setEnv] = useParam('env');
  const [mutedParam, setMuted] = useParam('muted');
  const [qParam, setQParam] = useParam('q');
  const [search, setSearch] = useState(qParam);
  const debounced = useDebounced(search.trim(), 250);
  useEffect(() => {
    if (debounced !== qParam) setQParam(debounced || null);
  }, [debounced]);

  const severity = parseList(severityParam, INSIGHT_SEVERITIES);
  const kind = parseList(kindParam, INSIGHT_KINDS);
  const muted = mutedParam === '1';

  const feed = useInsightFeed({
    from: Math.floor(range.from / 60_000) * 60_000,
    to: Math.ceil(range.to / 60_000) * 60_000,
    status: status === 'all' ? undefined : [status],
    severity,
    kind,
    service: service || null,
    env: env || null,
    q: qParam || null,
    muted,
    limit: 200,
  });
  const services = useApmServices({ from: range.from, to: range.to, env: env || null });
  const run = useRunDetection();
  const counts = feed.data?.counts;
  const serviceOptions = [
    { value: '', label: 'All services' },
    ...[...new Set([...(services.data?.services.filter((s) => !s.inferred).map((s) => s.service) ?? []), ...(service ? [service] : [])])]
      .sort()
      .map((s) => ({ value: s, label: serviceLabel(s) })),
  ];
  const filtered = severity.length > 0 || kind.length > 0 || Boolean(service || env || qParam);
  const clear = () => {
    setSeverity(null);
    setKind(null);
    setService(null);
    setEnv(null);
    setSearch('');
    setQParam(null);
  };
  const toggle = <T extends string>(list: T[], v: T, set: (v: string | null) => void) => {
    const next = list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
    set(next.length ? next.join(',') : null);
  };

  return (
    <>
      <PageHeader
        icon={<Radar />}
        title="Insights"
        description="Anomalies Opsvorn finds on its own: error rates, latency and throughput of every service and endpoint, error-tracking issues, error logs and new deployments, grouped into stories with their probable root cause."
        meta={<LastRun stats={feed.data?.lastRun ?? null} />}
        actions={
          <>
            <ButtonLink to="/insights/rules" icon={<SlidersHorizontal />}>
              Rules &amp; mutes
            </ButtonLink>
            {isAdmin && (
              <Button icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
                Run analysis
              </Button>
            )}
            <TimeRangePicker value={range} />
          </>
        }
      />

      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <Tabs<StatusTab>
          className="border-b-0"
          value={status}
          onChange={(v) => setStatus(v)}
          tabs={STATUS_TABS.map((s) => ({
            value: s,
            label: STATUS_LABELS[s],
            count: counts ? (s === 'all' ? counts.status.open + counts.status.resolved + counts.status.dismissed : counts.status[s]) : undefined,
          }))}
        />
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search title, service, endpoint…" />
          <Select inputSize="sm" className="w-48" value={service} onChange={(e) => setService(e.target.value)} options={serviceOptions} aria-label="Service" />
          <EnvSelect value={env} onChange={setEnv} />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[212px_minmax(0,1fr)] lg:items-start">
        <Facets
          counts={counts}
          severity={severity}
          kind={kind}
          muted={muted}
          onSeverity={(v) => toggle(severity, v, setSeverity)}
          onKind={(v) => toggle(kind, v, setKind)}
          onMuted={(v) => setMuted(v ? '1' : null)}
          onClear={filtered ? clear : undefined}
        />
        <div className="flex min-w-0 flex-col gap-3">
          {feed.error ? (
            <Card>
              <ErrorState error={feed.error} onRetry={() => feed.refetch()} />
            </Card>
          ) : !feed.data ? (
            <Card className="flex h-64 items-center justify-center">
              <Spinner />
            </Card>
          ) : feed.data.stories.length === 0 ? (
            <Card>
              <EmptyFeed status={status} filtered={filtered} onClear={clear} lastRun={feed.data.lastRun} />
            </Card>
          ) : (
            <>
              <div className="flex items-center justify-between px-1 text-xs text-zinc-500">
                <span>
                  {feed.data.stories.length} {feed.data.stories.length === 1 ? 'story' : 'stories'} · {feed.data.total} insight{feed.data.total === 1 ? '' : 's'}
                </span>
                {feed.isFetching && <Spinner className="size-3.5" />}
              </div>
              {feed.data.stories.map((s) => (
                <StoryCard key={s.id} story={s} />
              ))}
            </>
          )}
        </div>
      </div>
    </>
  );
}

function LastRun({ stats }: { stats: InsightRunStats | null }) {
  if (!stats) return <span>Waiting for the first analysis…</span>;
  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        <span className="relative inline-flex size-1.5">
          <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400 opacity-50" />
          <span className="relative size-1.5 rounded-full bg-emerald-400" />
        </span>
        Analyzed {relativeTime(stats.at)}
      </span>
      <span>·</span>
      <span>
        {stats.services} service{stats.services === 1 ? '' : 's'} in {stats.tookMs < 1000 ? `${stats.tookMs} ms` : `${(stats.tookMs / 1000).toFixed(1)} s`}
      </span>
      {stats.errors.length > 0 && (
        <span className="inline-flex items-center gap-1 text-amber-300" title={stats.errors.join('\n')}>
          <TriangleAlert className="size-3.5" />
          {stats.errors.length} detector error{stats.errors.length === 1 ? '' : 's'}
        </span>
      )}
    </>
  );
}

function FacetRow({
  checked,
  onClick,
  children,
  count,
}: {
  checked: boolean;
  onClick: () => void;
  children: React.ReactNode;
  count: number | undefined;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onClick}
      className={clsx(
        'focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] transition-colors',
        checked ? 'bg-accent-500/10 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
        !checked && !count && 'opacity-60',
      )}
    >
      <span
        className={clsx(
          'flex size-3.5 shrink-0 items-center justify-center rounded border',
          checked ? 'border-accent-400 bg-accent-500 text-white' : 'border-zinc-600 bg-zinc-900',
        )}
      >
        {checked && (
          <svg viewBox="0 0 12 12" className="size-2.5" aria-hidden>
            <path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">{children}</span>
      <span className="tabular text-[11px] text-zinc-500">{count ?? ''}</span>
    </button>
  );
}

function Facets({
  counts,
  severity,
  kind,
  muted,
  onSeverity,
  onKind,
  onMuted,
  onClear,
}: {
  counts: InsightCounts | undefined;
  severity: InsightSeverity[];
  kind: InsightKind[];
  muted: boolean;
  onSeverity: (v: InsightSeverity) => void;
  onKind: (v: InsightKind) => void;
  onMuted: (v: boolean) => void;
  onClear?: () => void;
}) {
  return (
    <Card className="grid grid-cols-1 gap-4 p-3 sm:grid-cols-2 lg:sticky lg:top-4 lg:grid-cols-1">
      <div>
        <div className="mb-1 flex items-center justify-between px-2">
          <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Severity</span>
          {onClear && (
            <button type="button" onClick={onClear} className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200">
              Clear filters
            </button>
          )}
        </div>
        {INSIGHT_SEVERITIES.map((s) => (
          <FacetRow key={s} checked={severity.includes(s)} onClick={() => onSeverity(s)} count={counts?.severity[s]}>
            <span className={clsx('size-2 shrink-0 rounded-full', SEVERITY_META[s].bar)} />
            {SEVERITY_META[s].label}
          </FacetRow>
        ))}
      </div>
      <div>
        <div className="mb-1 px-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Type</div>
        {INSIGHT_KINDS.map((k) => (
          <FacetRow key={k} checked={kind.includes(k)} onClick={() => onKind(k)} count={counts?.kind[k]}>
            <KindIcon kind={k} className="size-3.5 shrink-0 text-zinc-500" />
            <span className="truncate">{kindLabel(k)}</span>
          </FacetRow>
        ))}
      </div>
      <div className="border-t border-zinc-800/70 px-2 pt-3 sm:col-span-2 lg:col-span-1">
        <Toggle
          size="sm"
          checked={muted}
          onChange={onMuted}
          label={
            <span>
              Show muted{counts && counts.muted > 0 && <span className="tabular ml-1 text-zinc-500">({counts.muted})</span>}
            </span>
          }
        />
      </div>
    </Card>
  );
}

function EmptyFeed({ status, filtered, onClear, lastRun }: { status: StatusTab; filtered: boolean; onClear: () => void; lastRun: InsightRunStats | null }) {
  if (filtered)
    return (
      <EmptyState
        icon={<Radar />}
        title="No insights match these filters"
        description="Try another time range, or clear the filters."
        action={
          <Button size="sm" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    );
  if (status === 'open')
    return (
      <EmptyState
        icon={<CircleCheck />}
        title="Nothing unusual right now"
        description={
          lastRun
            ? 'Every service is within its expected range. Opsvorn compares the last ten minutes of each service, endpoint, error-tracking issue and log stream with its own history, and checks every new deployment against the previous version.'
            : 'The first analysis runs once telemetry arrives. Send traces, logs or deployment events and anomalies will appear here with their probable cause.'
        }
        action={
          <ButtonLink size="sm" to="/insights?status=all">
            Show resolved insights
          </ButtonLink>
        }
      />
    );
  return <EmptyState icon={<Radar />} title="No insights in this range" description="Pick a longer time range to see older insights." />;
}

function StoryCard({ story }: { story: InsightStoryCard }) {
  const lead = story.lead;
  const open = lead.status === 'open';
  const end = insightEnd(lead);
  const ev = lead.evidence;
  const groups = groupEpisodes(story.members, lead.key);
  const shown = groups.slice(0, 4);
  const more = groups.length - shown.length;
  return (
    <Card className="group relative overflow-hidden transition-colors hover:border-zinc-700 hover:bg-zinc-900/60">
      <span className={clsx('absolute inset-y-0 left-0 w-1', open ? SEVERITY_META[lead.severity].bar : 'bg-zinc-700')} />
      <div className="grid grid-cols-1 gap-x-6 gap-y-3 py-3.5 pr-4 pl-5 md:grid-cols-[minmax(0,1fr)_240px]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 inline-flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">
              <KindIcon kind={lead.kind} className="size-3.5" />
              {kindLabel(lead.kind)}
            </span>
            <SeverityPill severity={lead.severity} />
            <InsightStatusBadge insight={lead} />
            {lead.muted && <MutedBadge />}
            {lead.alertId !== null && (
              <Badge tone="violet" icon={<BellRing />} title={`Alert #${lead.alertId}`}>
                Paged
              </Badge>
            )}
          </div>
          <Link to={insightPath(lead.id)} className="mt-1.5 block text-[15px] leading-snug font-semibold text-zinc-50 after:absolute after:inset-0 group-hover:text-zinc-50">
            {lead.title}
          </Link>
          <InsightScope insight={lead} className="relative z-10 mt-1 w-fit" />
          {lead.cause ? (
            <p className="mt-2.5 flex items-start gap-1.5 text-[13px] leading-relaxed text-zinc-300">
              <Sparkles className="mt-[3px] size-3.5 shrink-0 text-accent-300" />
              <span className="min-w-0">{lead.cause}</span>
            </p>
          ) : (
            <p className="mt-2.5 line-clamp-2 text-[13px] leading-relaxed text-zinc-400">{lead.summary}</p>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
            <span title={new Date(lead.startedAt).toLocaleString()}>Started {relativeTime(lead.startedAt)}</span>
            <span>·</span>
            <span>{open && lead.active ? `for ${formatSpan(end - lead.startedAt)}` : `lasted ${formatSpan(Math.max(end - lead.startedAt, 60_000))}`}</span>
          </div>
          {shown.length > 0 && (
            <div className="relative z-10 mt-3 flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-[11px] text-zinc-500">Also in this story</span>
              {shown.map(({ ref: m, episodes }) => (
                <Link
                  key={m.id}
                  to={insightPath(m.id)}
                  title={m.title}
                  className={clsx(
                    'inline-flex max-w-[20rem] min-w-0 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950/50 px-2 py-0.5 text-xs transition-colors hover:border-zinc-700 hover:text-zinc-100',
                    episodes.some((e) => story.matched.includes(e.id)) ? 'text-zinc-300' : 'text-zinc-500',
                  )}
                >
                  <span className={clsx('size-1.5 shrink-0 rounded-full', m.status === 'open' ? SEVERITY_META[m.severity].bar : 'bg-zinc-600')} />
                  <KindIcon kind={m.kind} className="size-3 shrink-0" />
                  <span className="shrink-0">
                    {m.service ? `${m.service} · ` : ''}
                    {kindLabel(m.kind)}
                  </span>
                  {m.resource && <span className="min-w-0 truncate font-mono text-[11px] opacity-75">{m.resource}</span>}
                  <EpisodesPill episodes={episodes} className="-mr-1" />
                </Link>
              ))}
              {more > 0 && <span className="text-xs text-zinc-500">+{more} more</span>}
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-col justify-center gap-1.5">
          <InsightSpark insight={lead} height={56} />
          {ev && (
            <div className="flex items-baseline justify-between gap-2 text-[11px] text-zinc-500">
              <span className="truncate">{ev.metric}</span>
              <span className="tabular shrink-0">
                <span className={clsx('font-semibold', open ? 'text-zinc-100' : 'text-zinc-300')}>{formatInsightValue(lead.peak ?? lead.observed, lead.unit)}</span>
                {lead.expected !== null && <> vs {formatInsightValue(lead.expected, lead.unit)}</>}
              </span>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
