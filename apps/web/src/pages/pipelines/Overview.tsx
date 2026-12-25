// Overview tab: what came in, what the scanner, pipelines and quotas did, and where events went.
import { DESTINATION_INFO, type PipelinesOverview } from '@shared/pipelines';
import { clsx } from 'clsx';
import { AlertTriangle, ArchiveRestore, ArrowRight, Database, EyeOff, Inbox, Scale, Send, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { formatCompact, formatPct, pluralize, countOf } from '../../lib/format';
import { useSdsRules } from '../sensitive-data/api';
import { useDestinations, useOverview, usePipelineList, useQuotas } from './api';
import { DestinationStatusBadge, Meter, Num, PipelinesHeader, pct, SignalBadge, useTabHref } from './common';

const PRESETS = ['1h', '4h', '1d', '2d', '7d', '30d'];

export function OverviewTab() {
  useDocumentTitle('Data pipelines');
  const range = useTimeRange('1d');
  const overview = useOverview(range.from, range.to);
  const data = overview.data;
  return (
    <>
      <PipelinesHeader tab="overview" actions={<TimeRangePicker value={range} presets={PRESETS} />} />
      {overview.error && !data ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          {data && data.warnings.length > 0 && <Warnings warnings={data.warnings} />}
          <Flow data={data} />
          <SectionCard
            title="Throughput"
            description="Events per interval at the ingest edge, before indexing"
            bodyClassName="px-2 pt-3 pb-2"
            actions={
              data && data.totals.errors > 0 ? (
                <Badge tone="amber" icon={<AlertTriangle />} title="Processing errors fail open: the events are kept as they were">
                  {pluralize(data.totals.errors, 'error')}
                </Badge>
              ) : undefined
            }
          >
            <TimeseriesChart
              loading={overview.isLoading}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              height={240}
              series={
                data
                  ? [
                      { key: 'received', label: 'Received', points: data.series.received, color: '#818cf8' },
                      { key: 'stored', label: 'Indexed', points: data.series.stored, color: '#34d399' },
                      { key: 'dropped', label: 'Dropped', points: data.series.dropped, color: '#fbbf24' },
                      { key: 'forwarded', label: 'Sent to destinations', points: data.series.forwarded, color: '#38bdf8' },
                    ]
                  : []
              }
              emptyLabel="No events in this time range"
            />
          </SectionCard>
          <div className="grid gap-4 xl:grid-cols-2">
            <PipelineTable data={data} />
            <DestinationTable data={data} />
            <QuotaTable data={data} />
            <RuleTable data={data} />
          </div>
        </div>
      )}
    </>
  );
}

function Warnings({ warnings }: { warnings: string[] }) {
  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 text-[13px] text-amber-100">
      <div className="mb-1 flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 text-amber-300" />
        {warnings.length === 1 ? 'One part of the pipeline needs attention' : `${warnings.length} parts of the pipeline need attention`}
      </div>
      <ul className="ml-6 list-disc space-y-0.5 text-amber-100/80">
        {warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </div>
  );
}

function FlowNode({ icon, title, value, sub, to, tone = 'neutral', className }: { icon: ReactNode; title: string; value: ReactNode; sub: ReactNode; to: string; tone?: 'neutral' | 'amber' | 'emerald' | 'sky' | 'violet'; className?: string }) {
  const tones = {
    neutral: 'text-zinc-50',
    amber: 'text-amber-200',
    emerald: 'text-emerald-200',
    sky: 'text-sky-200',
    violet: 'text-violet-200',
  };
  return (
    <Link
      to={to}
      className={clsx(
        'group flex min-w-0 flex-1 flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-3.5 py-3 shadow-sm shadow-black/20 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70',
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-500 group-hover:text-zinc-300 [&_svg]:size-3.5">
        {icon}
        {title}
      </div>
      <div className={clsx('tabular mt-1.5 text-xl font-semibold tracking-tight', tones[tone])}>{value}</div>
      <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sub}</div>
    </Link>
  );
}

const Arrow = () => (
  <div className="hidden shrink-0 items-center text-zinc-700 lg:flex" aria-hidden>
    <ArrowRight className="size-4" />
  </div>
);

/** The ingest path as a row of stages, in the order events go through them. */
function Flow({ data }: { data: PipelinesOverview | undefined }) {
  const href = useTabHref();
  const pipelines = usePipelineList();
  const quotas = useQuotas();
  const rules = useSdsRules();
  const t = data?.totals;
  const v = (n: number | undefined) => (data ? formatCompact(n ?? 0) : '…');
  const pipelineDropped = data ? Object.values(data.pipelines).reduce((s, p) => s + p.dropped, 0) : 0;
  const quotaDropped = data ? Object.values(data.quotas).reduce((s, q) => s + q.dropped, 0) : 0;
  const enabledPipelines = pipelines.data?.filter((p) => p.enabled).length ?? 0;
  const enabledRules = rules.data?.filter((r) => r.enabled).length ?? 0;
  const activeQuotas = quotas.data?.filter((q) => q.enabled).length ?? 0;
  const dropped = (n: number) => (data ? (n ? `−${formatCompact(n)}` : '0') : '…');
  return (
    <div className="flex flex-col gap-2 lg:flex-row lg:items-stretch">
      <FlowNode
        icon={<Inbox />}
        title="Received"
        value={v(t?.received)}
        sub={data ? `${countOf(data.bySignal.logs.received, 'log')} · ${countOf(data.bySignal.spans.received, 'span')}` : 'logs and spans'}
        to={href('overview')}
      />
      <Arrow />
      <FlowNode
        icon={<EyeOff />}
        title="Sensitive data"
        value={v(t?.findings)}
        tone={t?.findings ? 'violet' : 'neutral'}
        sub={`findings in ${countOf(t?.redacted ?? 0, 'event')} · ${enabledRules} ${enabledRules === 1 ? 'rule' : 'rules'}`}
        to="/sensitive-data?tab=findings"
      />
      <Arrow />
      <FlowNode
        icon={<Workflow />}
        title="Pipelines"
        value={dropped(pipelineDropped)}
        tone={pipelineDropped ? 'amber' : 'neutral'}
        sub={`dropped by ${enabledPipelines} ${enabledPipelines === 1 ? 'pipeline' : 'pipelines'}`}
        to={href('pipelines')}
      />
      <Arrow />
      <FlowNode
        icon={<Scale />}
        title="Quotas"
        value={dropped(quotaDropped)}
        tone={quotaDropped ? 'amber' : 'neutral'}
        sub={`dropped · ${activeQuotas} active`}
        to={href('quotas')}
      />
      <Arrow />
      {/* Indexing and destinations both take what the pipelines kept: side by side, without an arrow. */}
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row lg:contents">
        <FlowNode
          icon={<Database />}
          title="Indexed"
          value={v(t?.stored)}
          tone="emerald"
          sub={data ? `${formatPct(pct(t!.stored, t!.received), 1)} of received` : 'searchable in Opsvorn'}
          to="/logs"
        />
        <FlowNode
          icon={<Send />}
          title="Destinations"
          value={v((t?.forwarded ?? 0) + (t?.archived ?? 0))}
          tone="sky"
          sub={`${formatCompact(t?.archived ?? 0)} archived · ${formatCompact(t?.forwarded ?? 0)} sent`}
          to={href('destinations')}
        />
      </div>
    </div>
  );
}

function PipelineTable({ data }: { data: PipelinesOverview | undefined }) {
  const list = usePipelineList();
  const admin = useCan('admin');
  const href = useTabHref();
  const rows = (list.data ?? []).map((p) => ({ p, c: data?.pipelines[p.id] ?? { in: 0, out: 0, dropped: 0 } }));
  return (
    <SectionCard
      title="Pipelines"
      icon={<Workflow />}
      description="Volume each pipeline saw and dropped"
      bodyClassName=""
      actions={
        <ButtonLink to={href('pipelines')} size="xs" variant="ghost">
          Manage
        </ButtonLink>
      }
    >
      {list.isLoading ? (
        <div className="h-24" />
      ) : rows.length === 0 ? (
        <EmptyState
          compact
          icon={<Workflow />}
          title="No pipelines yet"
          description="Drop noisy events, sample, deduplicate or reshape data before it is indexed."
          action={
            admin && (
              <ButtonLink to="/pipelines/new" size="sm" variant="primary">
                New pipeline
              </ButtonLink>
            )
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Pipeline</TH>
            <TH className="text-right">In</TH>
            <TH className="text-right">Out</TH>
            <TH priority={3} className="text-right">Dropped</TH>
            <TH className="w-28">Reduction</TH>
          </THead>
          <tbody>
            {rows.map(({ p, c }) => (
              <TR key={p.id}>
                <TD className="w-1/2 max-w-0 min-w-64">
                  <div className="flex min-w-0 items-center gap-2">
                    <Link to={`/pipelines/${p.id}`} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                      {p.name}
                    </Link>
                    <SignalBadge signal={p.signal} />
                    {!p.enabled && <Badge>Off</Badge>}
                  </div>
                </TD>
                <TD className="text-right">
                  <Num value={c.in} />
                </TD>
                <TD className="text-right">
                  <Num value={c.out} />
                </TD>
                <TD priority={3} className="text-right">
                  <Num value={c.dropped} className={c.dropped ? 'text-amber-200' : undefined} />
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <Meter percent={pct(c.dropped, c.in)} className="w-14" />
                    <span className="tabular text-[11px] text-zinc-400">{c.in ? formatPct(pct(c.dropped, c.in), 0) : '—'}</span>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function DestinationTable({ data }: { data: PipelinesOverview | undefined }) {
  const list = useDestinations();
  const href = useTabHref();
  return (
    <SectionCard
      title="Archives & forwarding"
      icon={<Send />}
      description="Events delivered to each destination"
      bodyClassName=""
      actions={
        <ButtonLink to={href('destinations')} size="xs" variant="ghost">
          Manage
        </ButtonLink>
      }
    >
      {list.isLoading ? (
        <div className="h-24" />
      ) : !list.data?.length ? (
        <EmptyState
          compact
          icon={<ArchiveRestore />}
          title="No destinations"
          description="Archive logs to disk or S3 for cheap long-term storage, or forward them to Splunk, Elasticsearch, Datadog, syslog or OTLP."
          action={
            <ButtonLink to={href('destinations')} size="sm" variant="primary">
              Add a destination
            </ButtonLink>
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Destination</TH>
            <TH>Status</TH>
            <TH className="text-right">Sent</TH>
            <TH className="text-right">Failed batches</TH>
            <TH className="text-right">Dropped</TH>
          </THead>
          <tbody>
            {sortDestinations(list.data, data).map((d) => {
              const c = data?.destinations[d.id] ?? { sent: 0, failed: 0, dropped: 0 };
              return (
                <TR key={d.id}>
                  <TD className="w-1/2 max-w-0 min-w-40">
                    <Link to={href('destinations', { destination: d.id })} className="block truncate font-medium text-zinc-100 hover:text-accent-200">
                      {d.name}
                    </Link>
                    <div className="truncate text-[11px] text-zinc-500">{DESTINATION_INFO[d.type].label}</div>
                  </TD>
                  <TD>
                    <DestinationStatusBadge status={d.status} message={d.statusMessage} />
                  </TD>
                  <TD className="text-right">
                    <Num value={c.sent} />
                  </TD>
                  <TD className="text-right">
                    <Num value={c.failed} className={c.failed ? 'text-rose-300' : undefined} />
                  </TD>
                  <TD className="text-right">
                    <Num value={c.dropped} className={c.dropped ? 'text-amber-200' : undefined} />
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

/** Enabled destinations first, busiest first. */
function sortDestinations<D extends { id: string; enabled: boolean; name: string }>(list: D[], data: PipelinesOverview | undefined): D[] {
  const sent = (d: D) => data?.destinations[d.id]?.sent ?? 0;
  return [...list].sort((a, b) => Number(b.enabled) - Number(a.enabled) || sent(b) - sent(a) || a.name.localeCompare(b.name));
}

function QuotaTable({ data }: { data: PipelinesOverview | undefined }) {
  const list = useQuotas();
  const href = useTabHref();
  return (
    <SectionCard
      title="Daily quotas"
      icon={<Scale />}
      description="Today's usage of the busiest group, and what was dropped in this range"
      bodyClassName=""
      actions={
        <ButtonLink to={href('quotas')} size="xs" variant="ghost">
          Manage
        </ButtonLink>
      }
    >
      {list.isLoading ? (
        <div className="h-24" />
      ) : !list.data?.length ? (
        <EmptyState compact icon={<Scale />} title="No quotas" description="Cap daily volume per service, source or host, and get warned before a team blows the budget." />
      ) : (
        <Table>
          <THead>
            <TH>Quota</TH>
            <TH className="w-40">Today</TH>
            <TH className="text-right">Dropped</TH>
          </THead>
          <tbody>
            {list.data.map((q) => {
              const top = q.usage[0];
              const percent = top?.percent ?? 0;
              return (
                <TR key={q.id}>
                  <TD className="w-1/2 max-w-0 min-w-52">
                    <div className="flex min-w-0 items-center gap-2">
                      <Link to={href('quotas', { quota: q.id })} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                        {q.name}
                      </Link>
                      {!q.enabled ? <Badge>Off</Badge> : q.state === 'exceeded' ? <Badge tone="rose">Exceeded</Badge> : q.state === 'warning' ? <Badge tone="amber">Warning</Badge> : null}
                    </div>
                  </TD>
                  <TD>
                    <div className="flex items-center gap-2">
                      <Meter percent={percent} warnAt={q.warnPercent} className="w-20" />
                      <span className="tabular text-[11px] text-zinc-400">{formatPct(percent, 0)}</span>
                    </div>
                  </TD>
                  <TD className="text-right">
                    <Num value={data?.quotas[q.id]?.dropped ?? 0} className={data?.quotas[q.id]?.dropped ? 'text-amber-200' : undefined} />
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function RuleTable({ data }: { data: PipelinesOverview | undefined }) {
  const rules = useSdsRules();
  const counts = data?.rules ?? {};
  const rows = [...(rules.data ?? [])].sort((a, b) => (counts[b.id] ?? 0) - (counts[a.id] ?? 0) || a.position - b.position).slice(0, 8);
  return (
    <SectionCard
      title="Sensitive data findings"
      icon={<EyeOff />}
      description="Matches per scanner rule in this range"
      bodyClassName=""
      actions={
        <ButtonLink to="/sensitive-data" size="xs" variant="ghost">
          Manage
        </ButtonLink>
      }
    >
      {rules.isLoading ? (
        <div className="h-24" />
      ) : rows.length === 0 ? (
        <EmptyState
          compact
          icon={<EyeOff />}
          title="No scanner rules"
          description="Find and redact card numbers, secrets and personal data before they are stored or forwarded."
          action={
            <ButtonLink to="/sensitive-data?tab=library" size="sm" variant="primary">
              Browse the library
            </ButtonLink>
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Rule</TH>
            <TH>Action</TH>
            <TH className="text-right">Findings</TH>
          </THead>
          <tbody>
            {rows.map((r) => (
              <TR key={r.id}>
                <TD className="w-1/2 max-w-0 min-w-44">
                  <div className="flex min-w-0 items-center gap-2">
                    <Link to={`/sensitive-data/rules/${r.id}`} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                      {r.name}
                    </Link>
                    {!r.enabled && <Badge>Off</Badge>}
                  </div>
                </TD>
                <TD className="capitalize text-zinc-400">{r.action}</TD>
                <TD className="text-right">
                  <Num value={counts[r.id] ?? 0} className={counts[r.id] ? 'text-violet-200' : undefined} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}
