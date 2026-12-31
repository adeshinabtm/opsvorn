import { clsx } from 'clsx';
import { AlertTriangle, BellPlus, Gauge, Waypoints } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, TD, TH, THead, TR, Table } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries, type TimeseriesThreshold } from '../../components/timeseries';
import { Badge, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { ERROR_COLOR, LATENCY_COLORS, formatCount, formatDur, formatDurTick, tracePath, useParam } from '../apm/util';
import { useDsmMonitors, useDsmPathway, type HopView, type PathwayDetail as Detail } from './api';
import { SOURCE_LABELS } from './Pathways';
import { ChainLabel, DsmNav, SystemBadge, chainName, formatMessages, formatRate, monitorThresholds, pathwayPath, queuePath, serviceViewPath, useDsmLink } from './util';

/** What a hop's edge latency measures, in words. */
function hopLabel(h: HopView, i: number): { title: string; measure: string } {
  if (h.direction === 'in') return { title: `${h.destination} → ${h.service}`, measure: h.group ? `time in queue (group ${h.group})` : 'time in queue' };
  if (i === 0) return { title: `${h.service} → ${h.destination}`, measure: 'pathway start' };
  return { title: `${h.service} → ${h.destination}`, measure: `time in ${h.service}` };
}

function Waterfall({ data, link }: { data: Detail; link: (p: string) => string }) {
  const { hops, bottleneck, slowestHop } = data;
  const last = hops[hops.length - 1]!;
  const scale = Math.max(last.path.p95 ?? 0, ...hops.map((h) => h.offset + (h.edge.p95 ?? h.edge.p50 ?? 0)));
  const pct = (v: number) => (scale > 0 ? Math.min(100, Math.max(0, (v / scale) * 100)) : 0);
  return (
    <div className="divide-y divide-zinc-800/70">
      {hops.map((h, i) => {
        const { title, measure } = hopLabel(h, i);
        const tone = bottleneck?.hop === i ? 'crit' : slowestHop === i && hops.length > 1 ? 'warn' : 'ok';
        const bar = tone === 'crit' ? 'bg-rose-400/80' : tone === 'warn' ? 'bg-amber-400/80' : 'bg-accent-400/70';
        const p50 = h.edge.p50 ?? 0;
        const p95 = h.edge.p95 ?? p50;
        const target = h.direction === 'in' ? link(queuePath(h.system, h.destination)) : link(serviceViewPath(h.service));
        const delta = h.edge.p95 !== null && h.baselineEdgeP95 !== null ? h.edge.p95 - h.baselineEdgeP95 : null;
        return (
          <div key={h.hash} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(220px,300px)_1fr_150px] px-4 py-2.5">
            <div className="min-w-0">
              <Link to={target} className="flex min-w-0 items-center gap-2 text-[13px] text-zinc-100 hover:text-accent-200">
                <span className="tabular w-5 shrink-0 text-right text-[11px] text-zinc-600">{i + 1}</span>
                {h.direction === 'in' && <SystemBadge system={h.system} />}
                <span className="truncate">{title}</span>
              </Link>
              <div className="mt-0.5 pl-7 text-[11px] text-zinc-500">{measure}</div>
            </div>
            <div className="relative h-5 max-sm:order-last max-sm:col-span-2" title={`p50 ${formatDur(h.edge.p50)} · p95 ${formatDur(h.edge.p95)} · starts at ${formatDur(h.offset)}`}>
              <div className="absolute inset-y-2 right-0 left-0 rounded bg-zinc-800/50" />
              {h.edge.p50 === null && h.edge.p95 === null ? (
                <div className="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-500" style={{ left: `${pct(h.offset)}%` }} />
              ) : (
                <>
                  <div className="absolute top-1/2 h-px -translate-y-1/2 bg-zinc-400/70" style={{ left: `${pct(h.offset + p50)}%`, width: `${Math.max(0, pct(h.offset + p95) - pct(h.offset + p50))}%` }} />
                  <div className="absolute top-1/2 h-2.5 w-px -translate-y-1/2 bg-zinc-400/70" style={{ left: `${pct(h.offset + p95)}%` }} />
                  <div className={clsx('absolute inset-y-0.5 rounded-sm', bar)} style={{ left: `${pct(h.offset)}%`, width: `max(3px, ${pct(p50)}%)` }} />
                </>
              )}
            </div>
            <div className="tabular text-right text-xs">
              {i === 0 && h.direction === 'out' && h.edge.p95 === null ? (
                <span className="text-zinc-500">start</span>
              ) : (
                <>
                  <div className="text-zinc-100">
                    {formatDur(h.edge.p50)} <span className="text-zinc-500">/</span> {formatDur(h.edge.p95)}
                  </div>
                  <div className={clsx('text-[11px]', delta !== null && delta > 5 && h.baselineEdgeP95 && delta > h.baselineEdgeP95 * 0.1 ? 'text-rose-300' : 'text-zinc-500')}>
                    {delta === null ? 'p50 / p95' : `${delta >= 0 ? '+' : '−'}${formatDur(Math.abs(delta))} vs before`}
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(220px,300px)_1fr_150px] bg-zinc-900/40 px-4 py-2.5">
        <div className="pl-7 text-[13px] font-medium text-zinc-200">End to end</div>
        <div className="relative h-5 max-sm:order-last max-sm:col-span-2">
          <div className="absolute inset-y-1.5 left-0 rounded-sm bg-zinc-500/40" style={{ width: `${pct(last.path.p50 ?? 0)}%` }} />
          <div className="absolute top-1/2 h-2.5 w-px -translate-y-1/2 bg-zinc-300" style={{ left: `${pct(last.path.p95 ?? 0)}%` }} />
        </div>
        <div className="tabular text-right text-xs text-zinc-100">
          {formatDur(last.path.p50)} <span className="text-zinc-500">/</span> {formatDur(last.path.p95)}
        </div>
      </div>
    </div>
  );
}

function Callout({ data }: { data: Detail }) {
  const { bottleneck: b, hops, slowestHop } = data;
  if (b) {
    const h = hops[b.hop]!;
    const what = h.direction === 'in' ? `time in ${b.destination} before ${b.service} consumed it` : b.hop === 0 ? `${b.service} publishing to ${b.destination}` : `time spent in ${b.service} before producing to ${b.destination}`;
    return (
      <div className="flex items-start gap-3 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-4 py-3">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
        <div className="text-[13px] text-zinc-200">
          <span className="font-medium text-rose-200">
            End-to-end p95 rose from {formatDur(b.totalBefore)} to {formatDur(b.totalAfter)}
          </span>{' '}
          compared with the previous period. The bottleneck is hop {b.hop + 1}, the {what}: its p95 went from {formatDur(b.before)} to {formatDur(b.after)} (+{formatDur(b.deltaMs)},{' '}
          {Math.round(b.share * 100)}% of the increase).
        </div>
      </div>
    );
  }
  const s = slowestHop >= 0 ? hops[slowestHop] : undefined;
  const last = hops[hops.length - 1]!;
  if (!s || s.edge.p95 === null || hops.length < 2) return null;
  const share = last.path.p95 ? Math.min(100, Math.round(((s.edge.p95 ?? 0) / last.path.p95) * 100)) : null;
  return (
    <div className="flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-3">
      <Gauge className="mt-0.5 size-4 shrink-0 text-amber-300" />
      <div className="text-[13px] text-zinc-300">
        The slowest hop is <span className="font-medium text-zinc-100">{hopLabel(s, slowestHop).title}</span> ({hopLabel(s, slowestHop).measure}) at p95 {formatDur(s.edge.p95)}
        {share !== null && <> — about {share}% of the end-to-end p95</>}. End-to-end latency is stable compared with the previous period.
      </div>
    </div>
  );
}

export default function PathwayDetailPage() {
  const { hash = '' } = useParams();
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const [env] = useParam('env');
  const q = useDsmPathway(hash, { from: range.from, to: range.to, env });
  const monitors = useDsmMonitors();
  const d = q.data;
  useDocumentTitle(d ? `${chainName(d.pathway.chain)} · Pathways` : 'Pathway · Data streams');

  const thresholds = useMemo<TimeseriesThreshold[]>(
    () => monitorThresholds((monitors.data?.monitors ?? []).filter((m) => m.rule === 'e2e_latency' && m.pathway === hash), formatDur),
    [monitors.data, hash],
  );

  const series = useMemo(() => {
    const ts = d?.timeseries ?? [];
    const lat: TimeseriesSeries[] = [
      { key: 'p50', label: 'p50', points: ts.map((p) => [p.t, p.p50]), color: LATENCY_COLORS.p50 },
      { key: 'p95', label: 'p95', points: ts.map((p) => [p.t, p.p95]), color: LATENCY_COLORS.p95 },
      { key: 'p99', label: 'p99', points: ts.map((p) => [p.t, p.p99]), color: LATENCY_COLORS.p99 },
    ];
    const tput: TimeseriesSeries[] = [
      { key: 'messages', label: 'Messages', points: ts.map((p) => [p.t, p.messages]), color: '#818cf8' },
      { key: 'errors', label: 'Errors', points: ts.map((p) => [p.t, p.errors]), color: ERROR_COLOR },
    ];
    const edge: TimeseriesSeries[] = [{ key: 'edge', label: 'Last hop p95', points: ts.map((p) => [p.t, p.edgeP95]), color: '#2dd4bf' }];
    return { lat, tput, edge };
  }, [d]);

  if (q.isLoading) return <LoadingState label="Loading pathway…" />;
  if (q.error instanceof ApiError && q.error.status === 404) {
    return (
      <>
        <DsmNav />
        <EmptyState
          icon={<Waypoints />}
          title="Pathway not found"
          description={`No pathway with hash ${hash} has been seen. Pathways are kept while messages flow through them.`}
          action={
            <ButtonLink to={link('/data-streams/pathways')} size="sm">
              All pathways
            </ButtonLink>
          }
        />
      </>
    );
  }
  if (q.error || !d) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;

  const p = d.pathway;
  const last = d.hops[d.hops.length - 1]!;
  const per = Math.max(1, Math.round(d.step / 1000));
  return (
    <>
      <DsmNav />
      <PageHeader
        back={{ to: link('/data-streams/pathways'), label: 'Pathways' }}
        icon={<Waypoints />}
        title={<ChainLabel chain={p.chain} className="text-lg" max={12} />}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <SystemBadge system={p.system} />
            <span className="font-mono text-xs text-zinc-500">{p.hash}</span>
            <span className="text-xs text-zinc-500">
              {p.hops} {p.hops === 1 ? 'hop' : 'hops'} · first seen {formatDateTime(p.firstSeen)}
            </span>
            {p.sources !== 'spans' && <Badge tone="violet">{SOURCE_LABELS[p.sources] ?? p.sources}</Badge>}
          </span>
        }
        actions={
          <>
            <ButtonLink to={link('/data-streams/monitors', { new: 'e2e_latency', pathway: p.hash })} size="sm" variant="secondary" icon={<BellPlus />}>
              Create monitor
            </ButtonLink>
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Throughput" value={formatRate(d.totals.rate)} sub={`${formatMessages(d.totals.messages)} messages`} />
          <Stat label="Errors" value={formatMessages(d.totals.errors)} tone={d.totals.errors > 0 ? 'rose' : 'neutral'} />
          <Stat label="End-to-end p50" value={formatDur(d.totals.e2e.p50)} />
          <Stat label="End-to-end p95" value={formatDur(d.totals.e2e.p95)} tone={d.bottleneck ? 'rose' : 'neutral'} sub={last.baselinePathP95 !== null ? `${formatDur(last.baselinePathP95)} before` : undefined} />
          <Stat label="End-to-end p99" value={formatDur(d.totals.e2e.p99)} />
          <Stat label="Last hop p95" value={formatDur(last.edge.p95)} sub={last.direction === 'in' ? 'time in queue' : 'time in service'} />
        </div>
        <Callout data={d} />
        <SectionCard
          title="Latency by hop"
          description="Bars start where the previous hops end (p50) and show this hop's p50, with a whisker to p95. Consumer hops measure time in the queue; producer hops measure time inside the service."
          bodyClassName="p-0"
        >
          <Waterfall data={d} link={link} />
        </SectionCard>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <ChartCard title="End-to-end latency" value={`p50 ${formatDur(d.totals.e2e.p50)} · p95 ${formatDur(d.totals.e2e.p95)} · p99 ${formatDur(d.totals.e2e.p99)}`}>
            <TimeseriesChart series={series.lat} from={d.from} to={d.to} onZoom={range.setAbsolute} syncId="dsm-pathway" height={190} format={formatDurTick} legend="always" thresholds={thresholds} />
          </ChartCard>
          <ChartCard title="Messages" value={`${formatRate(d.totals.rate)} · per ${per}s`}>
            <TimeseriesChart series={series.tput} type="bars" from={d.from} to={d.to} onZoom={range.setAbsolute} syncId="dsm-pathway" height={190} format={formatCount} />
          </ChartCard>
          <ChartCard title="Last hop latency" value={last.direction === 'in' ? `p95 time in ${last.destination}` : `p95 time in ${last.service}`}>
            <TimeseriesChart series={series.edge} from={d.from} to={d.to} onZoom={range.setAbsolute} syncId="dsm-pathway" height={190} format={formatDurTick} />
          </ChartCard>
        </div>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SectionCard title="Sample traces" description="The slowest message per minute, errors first." bodyClassName="p-0">
            {d.samples.length ? (
              <Table>
                <THead>
                  <TH>Time</TH>
                  <TH className="text-right">End to end</TH>
                  <TH className="text-right">Last hop</TH>
                  <TH>Trace</TH>
                </THead>
                <tbody>
                  {d.samples.map((s) => (
                    <TR key={`${s.traceId}/${s.spanId}`}>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={new Date(s.at).toISOString()} />
                      </TD>
                      <TD className="tabular text-right">{formatDur(s.e2eMs)}</TD>
                      <TD className="tabular text-right">{formatDur(s.edgeMs)}</TD>
                      <TD>
                        <Link to={tracePath(s.traceId, s.spanId)} className="inline-flex items-center gap-2 font-mono text-xs text-accent-300 hover:text-accent-200">
                          {s.traceId.slice(0, 16)}
                          {s.error && <Badge tone="rose">error</Badge>}
                        </Link>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">{p.sources === 'dd' ? 'Compatible pipeline stats carry no traces; samples come from traced messages.' : 'No sampled messages in this time range.'}</p>
            )}
          </SectionCard>
          <SectionCard title="Downstream" description="Pathways that continue from this one." bodyClassName="p-0">
            {d.children.length ? (
              <Table>
                <THead>
                  <TH>Next hop</TH>
                  <TH className="text-right">Messages</TH>
                  <TH className="text-right">End-to-end p95</TH>
                </THead>
                <tbody>
                  {d.children.map((c) => (
                    <TR key={c.hash}>
                      <TD>
                        <Link to={link(pathwayPath(c.hash))} className="flex min-w-0 items-center gap-2 text-[13px] text-zinc-100 hover:text-accent-200">
                          <SystemBadge system={c.system} />
                          <span className="truncate">{c.direction === 'in' ? `${c.destination} → ${c.service}${c.group ? ` (${c.group})` : ''}` : `${c.service} → ${c.destination}`}</span>
                        </Link>
                      </TD>
                      <TD className="tabular text-right">{formatMessages(c.messages)}</TD>
                      <TD className="tabular text-right">{formatDur(c.e2e.p95)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">This pathway ends here.</p>
            )}
          </SectionCard>
        </div>
      </div>
    </>
  );
}
