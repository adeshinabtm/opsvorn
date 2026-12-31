import { BellPlus, ChevronDown, ChevronRight, Inbox } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, TD, TH, THead, TR, Table } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries, type TimeseriesThreshold } from '../../components/timeseries';
import { Badge, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatBytes, formatCompact } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { formatDur, formatDurTick, tracePath, useParam } from '../apm/util';
import { useDsmMonitors, useDsmQueue, type QueueGroup } from './api';
import {
  DsmNav,
  LagValue,
  OFFSET_SYSTEMS,
  SystemBadge,
  TrendBadge,
  basisLabel,
  drainLabel,
  formatLagSeconds,
  formatMessages,
  formatP,
  formatRate,
  lagTone,
  monitorThresholds,
  RateValue,
  serviceViewPath,
  systemLabel,
  useDsmLink,
} from './util';

const GROUP_COLORS = ['#818cf8', '#38bdf8', '#f472b6', '#2dd4bf', '#fbbf24', '#a78bfa', '#fb923c', '#34d399'];
const formatRateTick = (v: number) => (v === 0 ? '0' : `${formatCompact(v)}/s`);
const formatLagTick = (v: number) => (v === 0 ? '0' : formatLagSeconds(v));

function GroupRows({ g, offsets, open, toggle, link }: { g: QueueGroup; offsets: boolean; open: boolean; toggle: () => void; link: (p: string) => string }) {
  const parts = g.lag?.partitions ?? [];
  const expandable = parts.length > 0;
  return (
    <>
      <TR onClick={expandable ? toggle : undefined}>
        <TD>
          <span className="flex items-center gap-1.5">
            {expandable ? (
              open ? (
                <ChevronDown className="size-3.5 text-zinc-500" />
              ) : (
                <ChevronRight className="size-3.5 text-zinc-500" />
              )
            ) : (
              <span className="w-3.5" />
            )}
            <span className="font-mono text-xs text-zinc-100">{g.group || <span className="text-zinc-500">(no group)</span>}</span>
          </span>
        </TD>
        <TD className="text-xs">
          {g.services.length ? (
            g.services.map((s) => (
              <Link key={s} to={link(serviceViewPath(s))} onClick={(e) => e.stopPropagation()} className="mr-2 text-zinc-200 hover:text-accent-200">
                {s}
              </Link>
            ))
          ) : (
            <span className="text-zinc-600">not traced</span>
          )}
        </TD>
        <TD className="tabular text-right">
          <RateValue rate={g.rate} fromOffsets={g.fromOffsets} what="consumed" />
        </TD>
        <TD className="tabular text-right">{formatP(g.queueLatency)}</TD>
        <TD className="tabular text-right">{formatP(g.e2e)}</TD>
        <TD className="tabular text-right text-zinc-300">{g.lag ? formatMessages(g.lag.lag) : '—'}</TD>
        <TD className="text-right">
          <LagValue seconds={g.lag?.lagSeconds} />
        </TD>
        <TD>
          <TrendBadge trend={g.lag?.trend} />
        </TD>
        <TD className="tabular text-right text-xs text-zinc-300">{drainLabel(g.lag)}</TD>
        <TD className="text-xs text-zinc-500">{g.lag ? basisLabel(g.lag.basis) : offsets ? 'no offsets yet' : '—'}</TD>
        <TD className={g.errors ? 'tabular text-right text-rose-300' : 'tabular text-right text-zinc-500'}>{formatMessages(g.errors)}</TD>
      </TR>
      {open &&
        parts.map((p) => (
          <TR key={p.partition} className="bg-zinc-950/40">
            <TD className="pl-10 font-mono text-[11px] text-zinc-400">partition {p.partition}</TD>
            <TD className="tabular text-[11px] text-zinc-500" colSpan={4}>
              end offset {p.produce !== null ? formatCompact(p.produce) : '—'} · committed {p.commit !== null ? formatCompact(p.commit) : '—'}
            </TD>
            <TD className="tabular text-right text-[11px] text-zinc-300">{formatMessages(p.lag)}</TD>
            <TD className="text-right text-[11px]">
              <LagValue seconds={p.lagSeconds} />
            </TD>
            <TD colSpan={4} />
          </TR>
        ))}
    </>
  );
}

export default function QueueDetailPage() {
  const params = useParams();
  const system = params.system ?? '';
  const topic = params['*'] ?? '';
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const [env] = useParam('env');
  const q = useDsmQueue(system, topic, { from: range.from, to: range.to, env });
  const monitors = useDsmMonitors();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  useDocumentTitle(`${topic} · Queues`);
  const d = q.data;
  const offsets = OFFSET_SYSTEMS.has(system);

  const lagThresholds = useMemo<TimeseriesThreshold[]>(
    () =>
      monitorThresholds(
        (monitors.data?.monitors ?? []).filter((m) => m.rule === 'lag_seconds' && m.system === system && m.topic === topic),
        formatLagSeconds,
      ),
    [monitors.data, system, topic],
  );

  const charts = useMemo(() => {
    if (!d) return null;
    const throughput: TimeseriesSeries[] = [
      { key: 'produced', label: 'Produced', points: d.throughput.map((p) => [p.t, p.produced]), color: '#818cf8' },
      { key: 'consumed', label: 'Consumed', points: d.throughput.map((p) => [p.t, p.consumed]), color: '#2dd4bf' },
    ];
    const withLag = d.groups.filter((g) => g.timeline.length);
    const lagSeconds: TimeseriesSeries[] = withLag.map((g, i) => ({
      key: g.group || 'depth',
      label: g.group || 'Queue',
      points: g.timeline.map((p) => [p.t, p.lagSeconds]),
      color: GROUP_COLORS[i % GROUP_COLORS.length],
    }));
    const lagMessages: TimeseriesSeries[] = withLag.map((g, i) => ({
      key: g.group || 'depth',
      label: g.group || 'Queue',
      points: g.timeline.map((p) => [p.t, p.lag]),
      color: GROUP_COLORS[i % GROUP_COLORS.length],
    }));
    const queueP95: TimeseriesSeries[] = [{ key: 'p95', label: 'Time in queue p95', points: d.throughput.map((p) => [p.t, p.queueP95]), color: '#a78bfa' }];
    return { throughput, lagSeconds, lagMessages, queueP95 };
  }, [d]);

  if (q.isLoading) return <LoadingState label="Loading queue…" />;
  if (q.error instanceof ApiError && q.error.status === 404) {
    return (
      <>
        <DsmNav />
        <EmptyState
          icon={<Inbox />}
          title="Queue not found"
          description={`Opsvorn has not seen ${topic ? `${systemLabel(system)} ${topic}` : 'this queue'} in any trace, pipeline stats or lag metric.`}
          action={
            <ButtonLink to={link('/data-streams/queues')} size="sm">
              All queues
            </ButtonLink>
          }
        />
      </>
    );
  }
  if (q.error || !d || !charts) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;

  const maxQueueP95 = Math.max(0, ...d.groups.map((g) => g.queueLatency.p95 ?? 0));
  const lagS = d.totals.maxLagSeconds;
  return (
    <>
      <DsmNav />
      <PageHeader
        back={{ to: link('/data-streams/queues'), label: 'Queues' }}
        icon={<Inbox />}
        title={<span className="font-mono">{topic}</span>}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <SystemBadge system={system} />
            <span className="text-xs text-zinc-500">
              {d.producers.length} {d.producers.length === 1 ? 'producer' : 'producers'} · {d.groups.length} consumer {d.groups.length === 1 ? 'group' : 'groups'}
            </span>
          </span>
        }
        actions={
          <>
            <ButtonLink to={link('/data-streams/monitors', { new: 'lag_seconds', system, topic })} size="sm" variant="secondary" icon={<BellPlus />}>
              Monitor lag
            </ButtonLink>
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Produced" value={formatRate(d.totals.inRate)} sub={d.totals.fromOffsets.inRate ? 'from broker offsets' : undefined} />
          <Stat
            label="Consumed"
            value={formatRate(d.totals.outRate)}
            sub={d.totals.fromOffsets.outRate ? (d.groups.some((g) => g.services.length) ? 'partly from committed offsets' : 'from committed offsets') : undefined}
          />
          <Stat label="Time in queue p95" value={maxQueueP95 > 0 ? formatDur(maxQueueP95) : '—'} sub="slowest group" />
          <Stat label="Consumer lag" value={d.totals.lag !== null ? formatMessages(d.totals.lag) : '—'} sub={d.totals.lag !== null ? 'messages, all groups' : offsets ? 'no offsets reported' : 'no depth reported'} />
          <Stat
            label="Lag in time"
            value={formatLagSeconds(lagS)}
            tone={lagS === null ? 'neutral' : lagTone(lagS) === 'crit' ? 'rose' : lagTone(lagS) === 'warn' ? 'amber' : 'emerald'}
            sub="worst group"
          />
          <Stat label="Avg payload" value={d.payload.avg !== null ? formatBytes(d.payload.avg) : '—'} sub={d.payload.p95 !== null ? `p95 ${formatBytes(d.payload.p95)}` : undefined} />
        </div>

        <SectionCard title="Consumer groups" description="Lag is the newest produced offset minus the committed offset; lag in time is how long ago the oldest unconsumed message was produced." bodyClassName="p-0">
          {d.groups.length ? (
            <Table>
              <THead>
                <TH>Group</TH>
                <TH>Services</TH>
                <TH className="text-right">Throughput</TH>
                <TH className="text-right">Time in queue p95</TH>
                <TH className="text-right">End-to-end p95</TH>
                <TH className="text-right">Lag</TH>
                <TH className="text-right">Lag (time)</TH>
                <TH>Trend</TH>
                <TH className="text-right">Time to drain</TH>
                <TH>Source</TH>
                <TH className="text-right">Errors</TH>
              </THead>
              <tbody>
                {d.groups.map((g) => (
                  <GroupRows
                    key={g.group}
                    g={g}
                    offsets={offsets}
                    link={link}
                    open={open.has(g.group)}
                    toggle={() =>
                      setOpen((prev) => {
                        const next = new Set(prev);
                        if (next.has(g.group)) next.delete(g.group);
                        else next.add(g.group);
                        return next;
                      })
                    }
                  />
                ))}
              </tbody>
            </Table>
          ) : (
            <p className="px-4 py-6 text-sm text-zinc-500">No consumers seen in this time range.</p>
          )}
        </SectionCard>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <ChartCard title="Throughput" value={`produced ${formatRate(d.totals.inRate)} · consumed ${formatRate(d.totals.outRate)}`}>
            <TimeseriesChart series={charts.throughput} from={d.from} to={d.to} onZoom={range.setAbsolute} syncId="dsm-queue" height={190} format={formatRateTick} legend="always" />
          </ChartCard>
          <ChartCard title="Consumer lag (time)" value="Peak seconds behind the newest message, per group">
            <TimeseriesChart
              series={charts.lagSeconds}
              type="area"
              from={d.from}
              to={d.to}
              onZoom={range.setAbsolute}
              syncId="dsm-queue"
              height={190}
              format={formatLagTick}
              legend="always"
              thresholds={lagThresholds}
              emptyLabel="No lag reported in this time range"
            />
          </ChartCard>
          <ChartCard title="Consumer lag (messages)" value="Peak unconsumed messages, per group">
            <TimeseriesChart
              series={charts.lagMessages}
              from={d.from}
              to={d.to}
              onZoom={range.setAbsolute}
              syncId="dsm-queue"
              height={190}
              format={(v) => (v === 0 ? '0' : formatCompact(v))}
              legend="always"
              emptyLabel="No lag reported in this time range"
            />
          </ChartCard>
          <ChartCard title="Time in queue" value="p95 from produce to consume, all groups">
            <TimeseriesChart series={charts.queueP95} from={d.from} to={d.to} onZoom={range.setAbsolute} syncId="dsm-queue" height={190} format={formatDurTick} />
          </ChartCard>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SectionCard title="Producers" bodyClassName="p-0">
            {d.producers.length ? (
              <Table>
                <THead>
                  <TH>Service</TH>
                  <TH className="text-right">Throughput</TH>
                  <TH className="text-right">Messages</TH>
                  <TH className="text-right">Avg payload</TH>
                  <TH className="text-right">Pathways</TH>
                  <TH className="text-right">Errors</TH>
                </THead>
                <tbody>
                  {d.producers.map((p) => (
                    <TR key={p.service}>
                      <TD>
                        <Link to={link(serviceViewPath(p.service))} className="text-[13px] text-zinc-100 hover:text-accent-200">
                          {p.service}
                        </Link>
                      </TD>
                      <TD className="tabular text-right">{formatRate(p.rate)}</TD>
                      <TD className="tabular text-right">{formatMessages(p.messages)}</TD>
                      <TD className="tabular text-right">{p.payloadAvg !== null ? formatBytes(p.payloadAvg) : '—'}</TD>
                      <TD className="tabular text-right">{p.pathways}</TD>
                      <TD className={p.errors ? 'tabular text-right text-rose-300' : 'tabular text-right text-zinc-500'}>{formatMessages(p.errors)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">
                {d.totals.fromOffsets.inRate ? 'No traced producers in this time range: the produced rate is counted from the broker offsets.' : 'No traced producers in this time range.'}
              </p>
            )}
          </SectionCard>
          <SectionCard title="Schemas" description="Message schemas seen on this queue (from schema registry ids on spans or compatible schema tracking)." bodyClassName="p-0">
            {d.schemas.length ? (
              <Table>
                <THead>
                  <TH>Schema</TH>
                  <TH>Type</TH>
                  <TH>Services</TH>
                  <TH className="text-right">Messages</TH>
                  <TH>Last seen</TH>
                </THead>
                <tbody>
                  {d.schemas.map((s) => (
                    <TR key={s.schemaId}>
                      <TD>
                        <div className="text-[13px] text-zinc-100">{s.name ?? s.schemaId}</div>
                        {s.name && <div className="font-mono text-[11px] text-zinc-500">{s.schemaId}</div>}
                      </TD>
                      <TD className="text-xs text-zinc-400">{s.type ?? '—'}</TD>
                      <TD className="text-xs text-zinc-300">{s.services.join(', ') || '—'}</TD>
                      <TD className="tabular text-right">{formatMessages(s.messages)}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={new Date(s.lastSeen).toISOString()} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">No schemas seen. Add messaging.message.schema_id (or a schema registry id header) to your messaging spans.</p>
            )}
          </SectionCard>
        </div>

        <SectionCard title="Recent messages" description="A sample of recently traced messages with their partition, offset and key." bodyClassName="p-0">
          {d.samples.length ? (
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>Service</TH>
                <TH>Operation</TH>
                {offsets && <TH className="text-right">Partition</TH>}
                {offsets && <TH className="text-right">Offset</TH>}
                <TH>Key</TH>
                <TH className="text-right">Payload</TH>
                <TH>Trace</TH>
              </THead>
              <tbody>
                {d.samples.map((s) => (
                  <TR key={`${s.traceId}/${s.spanId}`}>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={new Date(s.at).toISOString()} />
                    </TD>
                    <TD className="text-[13px] text-zinc-200">{s.service}</TD>
                    <TD>
                      <Badge tone={s.direction === 'out' ? 'accent' : 'sky'}>{s.direction === 'out' ? 'produce' : 'consume'}</Badge>
                    </TD>
                    {offsets && <TD className="tabular text-right text-zinc-400">{s.partition ?? '—'}</TD>}
                    {offsets && <TD className="tabular text-right text-zinc-400">{s.offset ?? '—'}</TD>}
                    <TD className="max-w-[220px] truncate font-mono text-xs text-zinc-400">{s.key ?? '—'}</TD>
                    <TD className="tabular text-right text-zinc-400">{s.payloadBytes !== null ? formatBytes(s.payloadBytes) : '—'}</TD>
                    <TD>
                      <Link to={tracePath(s.traceId, s.spanId)} className="font-mono text-xs text-accent-300 hover:text-accent-200">
                        {s.traceId.slice(0, 16)}
                      </Link>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <p className="px-4 py-6 text-sm text-zinc-500">No traced messages in this time range.</p>
          )}
        </SectionCard>
      </div>
    </>
  );
}
