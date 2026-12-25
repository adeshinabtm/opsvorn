import { clsx } from 'clsx';
import {
  ArrowRight,
  BellOff,
  BellRing,
  Bug,
  Check,
  CircleCheck,
  CircleSlash,
  FileText,
  GitCompareArrows,
  MessageSquare,
  Network,
  Radar,
  RefreshCw,
  RotateCcw,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
  VolumeX,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { InsightChange, InsightDetail, InsightRef } from '@shared/insights';
import { formatSearchTerm } from '@shared/search';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { SEVERITY_META } from '../../components/status';
import { Badge, Button, ButtonLink, Card, CardHeader, IconButton, Spinner } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { formatCompact, formatDateTime, relativeTime, countOf } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import { formatDur, ServiceChip, tracePath } from '../apm/util';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS, eventKindLabel, eventMarkers, useChangeEvents } from '../events/api';
import { useCreateMute, useInsight, useInsightAction, useInsightFeedback, useInsightSeries, usePageInsight, useServiceOwnership } from './api';
import { OwnershipCard } from './ownership';
import {
  BandChart,
  DimensionCard,
  EpisodesPill,
  formatInsightValue,
  formatSpan,
  groupEpisodes,
  insightEnd,
  insightPath,
  insightRange,
  InsightLine,
  InsightScope,
  InsightStatusBadge,
  KindIcon,
  kindLabel,
  logsLink,
  MutedBadge,
  pct,
  serviceLink,
  SEVERITY_COLORS,
  SeverityPill,
  spanScopeQuery,
  tracesLink,
} from './parts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export default function InsightDetailPage() {
  const { id } = useParams();
  const q = useInsight(id);
  if (q.isLoading) return <LoadingState />;
  if (q.error || !q.data) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<Radar />}
          title="Insight not found"
          description="It may have been deleted by the insight retention policy."
          action={<ButtonLink to="/insights">Back to insights</ButtonLink>}
        />
      );
    return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  }
  return <DetailView insight={q.data} />;
}

/** Span query behind an insight (as used for its trace samples). */
function traceQueryFor(i: InsightDetail): string | null {
  if (!i.service) return null;
  const scope = spanScopeQuery(i.service, i.env, i.resource);
  switch (i.kind) {
    case 'error_rate':
      return `${scope} status:error`;
    case 'latency':
    case 'throughput':
      return scope;
    case 'error_issue':
      return i.details.fingerprint ? formatSearchTerm('error_fingerprint', i.details.fingerprint) : `${scope} status:error`;
    case 'deployment':
      return i.details.version ? `${spanScopeQuery(i.service, i.env)} ${formatSearchTerm('version', i.details.version)}${i.unit === 'ms' ? '' : ' status:error'}` : null;
    default:
      return `${spanScopeQuery(i.service, i.env)} status:error`;
  }
}

function logQueryFor(i: InsightDetail): string | null {
  if (!i.service) return null;
  return [formatSearchTerm('service', i.service), i.env ? formatSearchTerm('env', i.env) : null, 'status:error'].filter(Boolean).join(' ');
}

function DetailView({ insight: i }: { insight: InsightDetail }) {
  useDocumentTitle(i.title);
  const [paging, setPaging] = useState(false);
  const range = insightRange(i);
  const series = useInsightSeries(i.id);
  const from = series.data?.from ?? range.from;
  const to = series.data?.to ?? range.to;
  const events = useChangeEvents({ from, to });
  const changeIds = useMemo(() => new Set(i.causes.changes.map((c) => c.id)), [i.causes.changes]);
  const markers = useMemo(
    () => eventMarkers((events.data ?? []).filter((e) => changeIds.has(e.id) || !e.service || e.service === i.service), { withService: true }),
    [events.data, changeIds, i.service],
  );
  // One entry per anomaly (episodes grouped), the story's root cause first, then by start.
  const related = useMemo(
    () => groupEpisodes([...i.related].sort((a, b) => Number(b.id === i.storyId) - Number(a.id === i.storyId) || a.startedAt - b.startedAt)),
    [i.related, i.storyId],
  );
  const end = insightEnd(i);
  const ongoing = i.status === 'open' && i.active;
  const ev = i.evidence;
  const traceQuery = traceQueryFor(i);
  const logQuery = logQueryFor(i);

  return (
    <>
      <PageHeader
        back={{ to: '/insights', label: 'Insights' }}
        icon={<KindIcon kind={i.kind} />}
        title={i.title}
        meta={
          <>
            <SeverityPill severity={i.severity} />
            <InsightStatusBadge insight={i} />
            {i.muted && <MutedBadge />}
            <span className="text-zinc-400">{kindLabel(i.kind)}</span>
            <span>·</span>
            <InsightScope insight={i} className="w-auto" />
            <span>·</span>
            <span className="whitespace-nowrap" title={formatDateTime(i.startedAt)}>
              Started {relativeTime(i.startedAt)}
              {!ongoing && ` · lasted ${formatSpan(Math.max(MINUTE, end - i.startedAt))}`}
            </span>
          </>
        }
        actions={<DetailActions insight={i} onPage={() => setPaging(true)} />}
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <CardHeader
              title={series.data?.metric ?? ev?.metric ?? kindLabel(i.kind)}
              description={i.summary}
              actions={
                <>
                  {traceQuery && (
                    <ButtonLink size="xs" variant="ghost" icon={<Waypoints />} to={tracesLink(traceQuery, from, to)}>
                      Traces
                    </ButtonLink>
                  )}
                  {logQuery && (
                    <ButtonLink size="xs" variant="ghost" icon={<FileText />} to={logsLink(logQuery, from, to)}>
                      Logs
                    </ButtonLink>
                  )}
                </>
              }
            />
            <div className="grid grid-cols-2 gap-px border-b border-zinc-800/70 bg-zinc-800/40 sm:grid-cols-4">
              <Figure label={ongoing ? 'Now' : 'Observed'} value={formatInsightValue(i.observed, i.unit)} tone={ongoing ? inkColor(SEVERITY_COLORS[i.severity]) : undefined} />
              <Figure label="Expected" value={formatInsightValue(i.expected, i.unit)} sub={ev && ev.upper !== null ? `normal range ${formatInsightValue(ev.lower ?? 0, i.unit)} – ${formatInsightValue(ev.upper, i.unit)}` : undefined} />
              <Figure label="Peak" value={formatInsightValue(i.peak, i.unit)} />
              <Figure
                label={ev?.seasonal?.length ? ev.seasonal[0]!.label : 'Detected'}
                value={ev?.seasonal?.length ? formatInsightValue(ev.seasonal[0]!.value, i.unit) : relativeTime(i.detectedAt)}
                sub={ev?.seasonal?.length ? ev.seasonal.slice(1).map((s) => `${s.label} ${formatInsightValue(s.value, i.unit)}`).join(' · ') || 'same time' : formatDateTime(i.detectedAt)}
              />
            </div>
            <div className="px-2 pt-3 pb-2">
              {series.isLoading ? (
                <div className="flex h-[260px] items-center justify-center">
                  <Spinner />
                </div>
              ) : series.data && series.data.points.length > 0 ? (
                <BandChart
                  points={series.data.points}
                  band={{ lower: ev?.lower ?? null, upper: ev?.upper ?? null, expected: ev?.expected ?? i.expected }}
                  unit={series.data.unit}
                  from={series.data.from}
                  to={series.data.to}
                  window={[i.startedAt, end]}
                  severity={i.severity}
                  compare={series.data.compare}
                  markers={markers}
                  metric={series.data.metric}
                  height={260}
                />
              ) : (
                <div className="flex h-[200px] items-center justify-center text-xs text-zinc-500">No data in this range anymore</div>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 px-3 text-[11px] text-zinc-500">
                <Legend swatch={<span className="h-0.5 w-3 rounded bg-zinc-300" />}>Observed</Legend>
                <Legend swatch={<span className="h-2.5 w-3 rounded-sm bg-zinc-400/25" />}>Expected range</Legend>
                <Legend swatch={<span className="h-2.5 w-3 rounded-sm" style={{ background: `${SEVERITY_COLORS[i.severity]}33` }} />}>Anomaly</Legend>
                {series.data?.compare && <Legend swatch={<span className="h-0 w-3 border-t border-dashed border-sky-300" />}>{series.data.compare.label}</Legend>}
                {ev && <span className="ml-auto">Baseline {baselineLabel(ev.baselineFrom, ev.baselineTo)}</span>}
              </div>
            </div>
          </Card>

          <WhyCard insight={i} traceQuery={traceQuery} />
          <SamplesCard insight={i} traceQuery={traceQuery} logQuery={logQuery} />
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {i.alert && (
            <Link to={`/alerts/${i.alert.id}`} className="block rounded-xl border border-violet-500/25 bg-violet-500/[0.06] px-4 py-3 transition-colors hover:border-violet-500/40">
              <div className="flex items-center gap-2 text-[13px] font-medium text-violet-200">
                <BellRing className="size-4" />
                Paged · alert #{i.alert.id}
                <Badge tone={i.alert.status === 'resolved' ? 'emerald' : i.alert.status === 'acknowledged' ? 'amber' : 'rose'} className="ml-auto capitalize">
                  {i.alert.status}
                </Badge>
              </div>
              {i.alert.serviceName && <div className="mt-1 text-xs text-zinc-400">On-call service {i.alert.serviceName}</div>}
            </Link>
          )}
          {i.service && <OwnershipCard service={i.service} compact pageable={false} />}
          {related.length > 0 && (
            <Card>
              <CardHeader icon={<Network />} title="In the same story" description={`${related.length} related insight${related.length === 1 ? '' : 's'}`} />
              <div className="divide-y divide-zinc-800/60 py-1">
                {related.map(({ ref: r, episodes }) => {
                  const isRoot = episodes.some((e) => e.id === i.storyId);
                  const tag = isRoot ? 'root cause' : r.key === i.key ? (r.startedAt < i.startedAt ? 'earlier episode' : 'later episode') : null;
                  return (
                    <InsightLine
                      key={r.id}
                      insight={r}
                      extra={
                        <span className="mt-0.5 flex shrink-0 items-center gap-1">
                          {tag && <span className="rounded bg-zinc-800 px-1 py-px text-[10px] font-medium text-zinc-300">{tag}</span>}
                          <EpisodesPill episodes={episodes} />
                        </span>
                      }
                    />
                  );
                })}
              </div>
            </Card>
          )}
          <DetailsCard insight={i} />
          <ActivityCard insight={i} />
        </div>
      </div>
      <PageInsightModal open={paging} onClose={() => setPaging(false)} insight={i} />
    </>
  );
}

function baselineLabel(from: number, to: number) {
  const span = to - from;
  if (span >= DAY) return `${Math.round(span / DAY)} d`;
  if (span >= HOUR) return `previous ${Math.round(span / HOUR)} h`;
  return `previous ${Math.round(span / MINUTE)} min`;
}

function Legend({ swatch, children }: { swatch: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {swatch}
      {children}
    </span>
  );
}

function Figure({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="min-w-0 bg-zinc-900/80 px-4 py-3">
      <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular mt-1 truncate text-lg font-semibold tracking-tight text-zinc-100" style={tone ? { color: tone } : undefined}>
        {value}
      </div>
      {sub && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ actions

function DetailActions({ insight: i, onPage }: { insight: InsightDetail; onPage: () => void }) {
  const canRespond = useCan('responder');
  const act = useInsightAction(i.id);
  const feedback = useInsightFeedback(i.id);
  const mute = useCreateMute();
  const muteFor = (ms: number | null) =>
    mute.mutate({ service: i.service!, env: i.env, kinds: [i.kind], reason: `Muted from “${i.title}”`, until: ms === null ? null : Date.now() + ms, insightId: i.id });
  if (!canRespond) return null;
  return (
    <>
      <div className="flex items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900/60 p-0.5" title="Was this insight useful? Your answer is saved on the insight and in its activity.">
        <IconButton
          label="Useful"
          size="sm"
          className={clsx(i.feedback === 'useful' && 'bg-emerald-500/15 text-emerald-300 hover:text-emerald-200')}
          onClick={() => feedback.mutate(i.feedback === 'useful' ? null : 'useful')}
        >
          <ThumbsUp />
        </IconButton>
        <IconButton
          label="Not useful"
          size="sm"
          className={clsx(i.feedback === 'not_useful' && 'bg-rose-500/15 text-rose-300 hover:text-rose-200')}
          onClick={() => feedback.mutate(i.feedback === 'not_useful' ? null : 'not_useful')}
        >
          <ThumbsDown />
        </IconButton>
      </div>
      {i.service && (
        <Menu
          width="w-60"
          header={
            <div className="px-2 pt-1.5 pb-1 text-[11px] leading-snug text-zinc-500">
              Mute {kindLabel(i.kind).toLowerCase()} insights for {i.service}
              {i.env ? ` in ${i.env}` : ''}: they are still recorded, but not paged and hidden from the feed.
            </div>
          }
          trigger={({ toggle, open }) => (
            <Button icon={<VolumeX />} onClick={toggle} aria-expanded={open} loading={mute.isPending}>
              Mute
            </Button>
          )}
          items={[
            { label: 'For 1 hour', onClick: () => muteFor(HOUR) },
            { label: 'For 4 hours', onClick: () => muteFor(4 * HOUR) },
            { label: 'For 1 day', onClick: () => muteFor(DAY) },
            { label: 'For 1 week', onClick: () => muteFor(7 * DAY) },
            { label: 'Until unmuted', onClick: () => muteFor(null) },
            'divider',
            { label: 'Manage mutes', href: '/insights/rules?tab=mutes' },
          ]}
        />
      )}
      <Button icon={<BellRing />} onClick={onPage}>
        Page owner
      </Button>
      {i.status === 'open' ? (
        <>
          <Button icon={<CircleSlash />} loading={act.isPending && act.variables === 'dismiss'} onClick={() => act.mutate('dismiss')}>
            Dismiss
          </Button>
          <Button variant="primary" icon={<Check />} loading={act.isPending && act.variables === 'resolve'} onClick={() => act.mutate('resolve')}>
            Resolve
          </Button>
        </>
      ) : i.active ? (
        <Button icon={<RotateCcw />} loading={act.isPending} onClick={() => act.mutate('reopen')}>
          Reopen
        </Button>
      ) : null}
    </>
  );
}

function PageInsightModal({ open, onClose, insight: i }: { open: boolean; onClose: () => void; insight: InsightDetail }) {
  const fid = useId();
  const ownership = useServiceOwnership(i.service ?? undefined);
  const services = useServices();
  const owner = ownership.data?.definition?.oncallServiceId ?? '';
  const [target, setTarget] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (open) {
      setTarget(owner);
      setMessage('');
    }
  }, [open, owner]);
  const page = usePageInsight(i.id, onClose);
  const targetName = services.data?.find((s) => s.id === target)?.name;
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<BellRing />}
      title="Page about this insight"
      description="Opens an alert (or adds to the open one for this story) on an on-call service; its escalation policy notifies whoever is on call, with the probable cause and a link back here."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<BellRing />} disabled={!target} loading={page.isPending} onClick={() => page.mutate({ oncallServiceId: target, message: message.trim() || null })}>
            {targetName ? `Page ${targetName}` : 'Page'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label="On-call service"
          htmlFor={`${fid}-target`}
          hint={
            owner
              ? `The owner of ${i.service} (from its service definition).`
              : i.service
                ? `No owner is defined for ${i.service}; choose who to page, or set the owner on the service page.`
                : undefined
          }
        >
          <Select
            id={`${fid}-target`}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            options={[{ value: '', label: 'Choose a service…' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.id === owner ? `${s.name} (owner)` : s.name }))]}
          />
        </Field>
        <Field label="Note" hint="Optional; added to the alert." htmlFor={`${fid}-note`}>
          <Textarea id={`${fid}-note`} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Looks related to the 14:02 deploy; can you take a look?" />
        </Field>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------ root cause

function WhyCard({ insight: i, traceQuery }: { insight: InsightDetail; traceQuery: string | null }) {
  const c = i.causes;
  const dims = c.dimensions.filter((d) => d.values.length > 0).slice(0, 6);
  const chain = c.chain.length > 1 ? c.chain : [];
  const hasAny = Boolean(c.headline) || dims.length > 0 || chain.length > 0 || c.changes.length > 0 || c.downstream.length > 0;
  const color = SEVERITY_COLORS[i.severity];
  const range = insightRange(i);
  return (
    <Card>
      <CardHeader
        icon={<Sparkles />}
        title="Probable cause"
        description={c.analyzedAt ? `Root cause analysis ${relativeTime(c.analyzedAt)}` : 'Root cause analysis'}
      />
      <div className="flex flex-col gap-5 px-4 py-4">
        {c.headline ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-accent-500/20 bg-accent-500/[0.06] px-3.5 py-3">
            <Sparkles className="mt-0.5 size-4 shrink-0 text-accent-300" />
            <p className="text-[14px] leading-relaxed text-zinc-100">{c.headline}</p>
          </div>
        ) : (
          !hasAny && (
            <p className="text-[13px] leading-relaxed text-zinc-400">
              No single cause stands out: the anomalous requests look like the baseline on every dimension Opsvorn compared, no change happened shortly before, and no
              other anomaly explains it.
            </p>
          )
        )}

        {chain.length > 0 && (
          <Section title="Story" hint="From the root cause to this insight">
            <StoryChain chain={chain} currentId={i.id} />
          </Section>
        )}

        {c.changes.length > 0 && (
          <Section title="Changes around the start" hint="Deployments, config and infrastructure changes that may explain it">
            <div className="flex flex-col divide-y divide-zinc-800/60 overflow-hidden rounded-lg border border-zinc-800/80">
              {c.changes.slice(0, 6).map((ch) => (
                <ChangeRow key={ch.id} change={ch} />
              ))}
            </div>
          </Section>
        )}

        {c.downstream.length > 0 && (
          <Section title="Failing downstream calls" hint="Calls the failed requests made that also failed">
            <div className="flex flex-col gap-2">
              {c.downstream.slice(0, 5).map((d) => (
                <div key={d.peer} className="grid grid-cols-[minmax(0,12rem)_1fr_auto] items-center gap-3 text-xs">
                  <ServiceChip service={d.peer} className="text-zinc-200" />
                  <div className="h-1.5 rounded-full bg-zinc-800">
                    <div className="h-full rounded-full" style={{ width: `${Math.min(100, d.pct)}%`, background: color }} />
                  </div>
                  <span className="tabular text-zinc-400">
                    <span className="font-medium text-zinc-100">{pct(d.pct)}</span> · {formatCompact(d.count)}
                  </span>
                </div>
              ))}
            </div>
          </Section>
        )}

        {dims.length > 0 && (
          <Section
            title="What is different"
            hint={
              <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
                <Legend swatch={<span className="h-1.5 w-3 rounded-full" style={{ background: color }} />}>anomalous requests</Legend>
                <Legend swatch={<span className="h-1.5 w-3 rounded-full bg-zinc-500" />}>{c.baselineLabel ?? 'baseline'}</Legend>
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {dims.map((d) => (
                <DimensionCard key={d.field} dim={d} color={color} baseQuery={traceQuery} from={range.from} to={range.to} />
              ))}
            </div>
          </Section>
        )}
      </div>
    </Card>
  );
}

function Section({ title, hint, children }: { title: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="text-[11px] font-medium tracking-wide text-zinc-400 uppercase">{title}</h4>
        {hint && <div className="text-[11px] text-zinc-500">{hint}</div>}
      </div>
      {children}
    </section>
  );
}

function StoryChain({ chain, currentId }: { chain: InsightRef[]; currentId: string }) {
  return (
    <ol className="flex flex-wrap items-center gap-1.5">
      {chain.map((c, idx) => (
        <li key={c.id} className="flex min-w-0 items-center gap-1.5">
          {idx > 0 && <ArrowRight className="size-3.5 shrink-0 text-zinc-600" />}
          <Link
            to={insightPath(c.id)}
            title={c.title}
            className={clsx(
              'inline-flex max-w-[20rem] items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors',
              c.id === currentId ? 'border-accent-500/50 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 bg-zinc-900/60 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100',
            )}
          >
            <span className={clsx('size-1.5 shrink-0 rounded-full', c.status === 'open' ? SEVERITY_META[c.severity].bar : 'bg-zinc-600')} />
            <KindIcon kind={c.kind} className="size-3.5 text-zinc-400" />
            <span className="truncate">
              {c.service ? `${c.service} · ` : ''}
              {kindLabel(c.kind)}
            </span>
            {idx === 0 && <span className="rounded bg-zinc-800 px-1 py-px text-[10px] font-medium text-zinc-300">root cause</span>}
          </Link>
        </li>
      ))}
    </ol>
  );
}

function ChangeRow({ change: ch }: { change: InsightChange }) {
  const Icon: LucideIcon = EVENT_KIND_ICONS[ch.kind] ?? EVENT_KIND_ICONS.custom;
  return (
    <Link to={`/events?event=${encodeURIComponent(ch.id)}&from=${ch.ts - HOUR}&to=${ch.ts + HOUR}`} className="flex items-start gap-3 px-3 py-2.5 transition-colors hover:bg-zinc-800/30">
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md" style={{ background: `${EVENT_KIND_COLORS[ch.kind]}1f`, color: EVENT_KIND_COLORS[ch.kind] }}>
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-zinc-100">{ch.title}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
          <span className="text-zinc-400">{ch.reason}</span>
          <span>·</span>
          <span>{eventKindLabel(ch.kind)}</span>
          {ch.service && (
            <>
              <span>·</span>
              <ServiceChip service={ch.service} />
            </>
          )}
          {ch.version && <span className="font-mono text-[11px] text-zinc-400">{ch.version}</span>}
        </div>
      </div>
      <span className="shrink-0 text-xs text-zinc-500" title={formatDateTime(ch.ts)}>
        {relativeTime(ch.ts)}
      </span>
    </Link>
  );
}

// ------------------------------------------------------------------------------------------ samples

type SampleTab = 'traces' | 'logs' | 'issues';

const LOG_DOT: Record<string, string> = { error: 'bg-rose-400', critical: 'bg-rose-500', emergency: 'bg-rose-500', alert: 'bg-rose-500', warn: 'bg-amber-400', warning: 'bg-amber-400' };

function SamplesCard({ insight: i, traceQuery, logQuery }: { insight: InsightDetail; traceQuery: string | null; logQuery: string | null }) {
  const s = i.samples;
  const tabs = (
    [
      { value: 'traces', label: 'Traces', count: s.traces.length },
      { value: 'logs', label: 'Logs', count: s.logs.length },
      { value: 'issues', label: 'Error issues', count: s.issues.length },
    ] as Array<{ value: SampleTab; label: string; count: number }>
  ).filter((t) => t.count > 0 || t.value === 'traces');
  const [tab, setTab] = useState<SampleTab>(tabs.find((t) => t.count > 0)?.value ?? 'traces');
  const range = insightRange(i);
  if (!s.traces.length && !s.logs.length && !s.issues.length) return null;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/70 pr-3">
        <Tabs<SampleTab> className="border-b-0 px-2" value={tab} onChange={setTab} tabs={tabs} />
        {tab === 'traces' && traceQuery && (
          <ButtonLink size="xs" variant="ghost" icon={<Waypoints />} to={tracesLink(traceQuery, range.from, range.to)}>
            All matching traces
          </ButtonLink>
        )}
        {tab === 'logs' && logQuery && (
          <ButtonLink size="xs" variant="ghost" icon={<FileText />} to={logsLink(logQuery, range.from, range.to)}>
            All error logs
          </ButtonLink>
        )}
      </div>
      {tab === 'traces' &&
        (s.traces.length ? (
          <Table>
            <THead>
              <TH>Time</TH>
              <TH priority={3}>Service</TH>
              <TH>Endpoint</TH>
              <TH className="text-right">Duration</TH>
              <TH>Error</TH>
            </THead>
            <tbody>
              {s.traces.map((t) => (
                <TR key={t.spanId}>
                  <TD className="whitespace-nowrap text-xs text-zinc-500">
                    <Link to={tracePath(t.traceId, t.spanId)} className="hover:text-zinc-200 hover:underline">
                      {formatDateTime(t.start, { second: '2-digit' })}
                    </Link>
                  </TD>
                  <TD priority={3}>
                    <ServiceChip service={t.service} className="text-zinc-300" />
                  </TD>
                  <TD className="max-w-[16rem]">
                    <Link to={tracePath(t.traceId, t.spanId)} className="block truncate font-mono text-xs text-zinc-200 hover:underline">
                      {t.resource}
                    </Link>
                  </TD>
                  <TD className="tabular text-right text-xs whitespace-nowrap text-zinc-300">{formatDur(t.durationMs)}</TD>
                  <TD className="max-w-[20rem]">
                    {t.status === 'error' ? (
                      <span className="block truncate text-xs text-rose-300" title={t.message ?? undefined}>
                        {t.message ?? 'error'}
                      </span>
                    ) : (
                      <span className="text-xs text-zinc-600">—</span>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <div className="px-4 py-8 text-center text-xs text-zinc-500">No sample traces for this insight.</div>
        ))}
      {tab === 'logs' && (
        <div className="divide-y divide-zinc-800/50">
          {s.logs.map((l) => (
            <Link key={l.id} to={logsLink(logQuery ?? '', l.ts - 5 * MINUTE, l.ts + 5 * MINUTE, l.id)} className="flex items-start gap-3 px-4 py-2 font-mono text-xs transition-colors hover:bg-zinc-800/30">
              <span className={clsx('mt-1 size-1.5 shrink-0 rounded-full', LOG_DOT[l.status] ?? 'bg-zinc-500')} />
              <span className="shrink-0 text-zinc-500">{formatDateTime(l.ts, { second: '2-digit' })}</span>
              {l.service && <span className="shrink-0 text-zinc-400">{l.service}</span>}
              <span className="min-w-0 flex-1 truncate text-zinc-200">{l.message}</span>
            </Link>
          ))}
        </div>
      )}
      {tab === 'issues' && (
        <div className="divide-y divide-zinc-800/50">
          {s.issues.map((is) => (
            <Link key={is.id} to={`/apm/errors/${encodeURIComponent(is.id)}`} className="flex items-start gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
              <Bug className="mt-0.5 size-4 shrink-0 text-rose-300" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-zinc-100">{is.type ?? 'Error'}</div>
                <div className="truncate text-xs text-zinc-400">{is.message ?? '—'}</div>
              </div>
              <div className="shrink-0 text-right text-xs text-zinc-500">
                <div className="tabular text-zinc-300">{countOf(is.count, 'event')}</div>
                <div>first seen {relativeTime(is.firstSeen)}</div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------------------------------ side cards

function DetailsCard({ insight: i }: { insight: InsightDetail }) {
  const d = i.details;
  const top = d.topResources ?? [];
  return (
    <Card>
      <CardHeader title="Details" />
      <div className="flex flex-col gap-4 px-4 py-3.5">
        <DescriptionList
          className="grid-cols-[minmax(96px,auto)_1fr] text-xs"
          items={[
            ['Type', kindLabel(i.kind)],
            i.service && [
              'Service',
              <Link key="s" to={serviceLink(i.service, i.env)} className="hover:underline">
                {i.service}
              </Link>,
            ],
            i.env && ['Environment', <span className="font-mono">{i.env}</span>],
            i.resource && ['Endpoint', <span className="font-mono break-all">{i.resource}</span>],
            d.version && ['Version', <span className="font-mono">{d.version}</span>],
            d.previousVersion && ['Previous', <span className="font-mono">{d.previousVersion}</span>],
            d.issueId && [
              'Issue',
              <Link key="i" to={`/apm/errors/${encodeURIComponent(d.issueId)}`} className="text-accent-300 hover:underline">
                Open in error tracking
              </Link>,
            ],
            d.variant && ['Signal', <span className="capitalize">{d.variant}</span>],
            ['Started', formatDateTime(i.startedAt)],
            ['Detected', formatDateTime(i.detectedAt)],
            ['Last anomalous', formatDateTime(i.lastSeenAt)],
            i.resolvedAt != null && ['Resolved', formatDateTime(i.resolvedAt)],
            i.feedback && ['Feedback', i.feedback === 'useful' ? 'Useful' : 'Not useful'],
          ]}
        />
        {d.pattern && (
          <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Pattern</div>
            <pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-300">{d.pattern}</pre>
          </div>
        )}
        {i.kind === 'deployment' && i.service && d.version && (
          <ButtonLink
            size="sm"
            icon={<GitCompareArrows />}
            to={serviceLink(i.service, i.env, undefined, undefined, `tab=deployments${d.previousVersion ? `&a=${encodeURIComponent(d.previousVersion)}` : ''}&b=${encodeURIComponent(d.version)}`)}
          >
            Compare {d.previousVersion ? `${d.previousVersion} → ${d.version}` : 'versions'}
          </ButtonLink>
        )}
        {top.length > 0 && i.service && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Most affected endpoints</div>
            <div className="flex flex-col gap-1">
              {top.slice(0, 5).map((r) => (
                <Link
                  key={r.resource}
                  to={tracesLink(spanScopeQuery(i.service!, i.env, r.resource), insightRange(i).from, insightRange(i).to)}
                  className="flex items-baseline justify-between gap-3 rounded px-1 py-0.5 text-xs hover:bg-zinc-800/40"
                >
                  <span className="truncate font-mono text-zinc-300">{r.resource}</span>
                  <span className="tabular shrink-0 text-zinc-500">
                    <span className="text-zinc-200">{formatInsightValue(r.observed, i.unit)}</span>
                    {r.expected !== null && <> vs {formatInsightValue(r.expected, i.unit)}</>}
                  </span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

const ACTIVITY_ICONS: Record<string, LucideIcon> = {
  detected: Radar,
  escalated: TrendingUp,
  updated: RefreshCw,
  resolved: CircleCheck,
  reopened: RotateCcw,
  dismissed: CircleSlash,
  paged: BellRing,
  page_failed: BellOff,
  feedback: ThumbsUp,
  muted: VolumeX,
  note: MessageSquare,
};

function ActivityCard({ insight: i }: { insight: InsightDetail }) {
  const list = [...i.activity].sort((a, b) => b.at - a.at);
  if (!list.length) return null;
  return (
    <Card>
      <CardHeader title="Activity" />
      <ol className="relative flex flex-col gap-3 px-4 py-3.5">
        {list.slice(0, 20).map((a, idx) => {
          const Icon = ACTIVITY_ICONS[a.type] ?? MessageSquare;
          return (
            <li key={`${a.at}-${idx}`} className="flex items-start gap-2.5">
              <span
                className={clsx(
                  'mt-px flex size-5 shrink-0 items-center justify-center rounded-full border',
                  a.type === 'page_failed' ? 'border-rose-500/40 bg-rose-500/10 text-rose-300' : a.type === 'resolved' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-zinc-700 bg-zinc-900 text-zinc-400',
                )}
              >
                <Icon className="size-3" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-xs leading-relaxed text-zinc-300">{a.message}</div>
                <div className="text-[11px] text-zinc-500" title={formatDateTime(a.at)}>
                  {relativeTime(a.at)}
                  {a.user ? ` · ${a.user}` : ''}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
