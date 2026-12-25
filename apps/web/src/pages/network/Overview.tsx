import { clsx } from 'clsx';
import { ArrowRight, Cable, Gauge, Globe, Radar, Radio, Router, Route, Siren, Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { COLLECTOR_LABELS, type CollectorStatus, type FlowTopRow, type NetworkSummary } from '@shared/network';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat } from '../../components/data';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { ButtonLink, Card } from '../../components/ui';
import { useCan, useHosted } from '../../lib/auth';
import { formatBytes, formatCompact, formatNumber, pluralize, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { AGENT_ADDRESS, AGENT_FLOW_PORT } from './agent';
import { useNetworkSummary } from './api';
import {
  DeviceStatusBadge,
  Dot,
  EndpointCell,
  flowsHref,
  formatBps,
  formatShare,
  NetworkNav,
  ShareBar,
  TRAP_SEVERITY_META,
  devicePath,
  useRangeQuery,
} from './parts';

export default function Overview() {
  useDocumentTitle('Network');
  const range = useTimeRange('1h');
  const summary = useNetworkSummary(range);
  return (
    <>
      <PageHeader
        icon={<Waypoints />}
        title="Network"
        description="Traffic from NetFlow, IPFIX and sFlow exporters, SNMP devices and their interfaces, traps, and hop-by-hop path tests, in one place."
        actions={<TimeRangePicker value={range} />}
      />
      <NetworkNav />
      <QueryState query={summary}>{(s) => (isEmpty(s) ? <GettingStarted summary={s} /> : <OverviewBody s={s} range={range} />)}</QueryState>
    </>
  );
}

function isEmpty(s: NetworkSummary): boolean {
  return s.traffic.bytes === 0 && s.traffic.exporters === 0 && s.devices.total === 0 && s.paths.total === 0 && s.traps.total === 0;
}

function OverviewBody({ s, range }: { s: NetworkSummary; range: TimeRangeState }) {
  const rq = useRangeQuery();
  const devicesBad = s.devices.down + s.devices.warning;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat
          label="Traffic"
          icon={<Gauge />}
          value={formatBps(s.traffic.bps)}
          sub={`${formatBytes(s.traffic.bytes)} · ${pluralize(s.traffic.exporters, 'exporter')}`}
          to={flowsHref({}, { range: rq })}
        />
        <Stat
          label="Devices"
          icon={<Router />}
          value={
            <span>
              {s.devices.up}
              <span className="text-base font-normal text-zinc-500"> / {s.devices.total} up</span>
            </span>
          }
          tone={s.devices.down ? 'rose' : s.devices.warning ? 'amber' : 'neutral'}
          sub={devicesBad ? `${s.devices.down} down · ${s.devices.warning} warning` : s.devices.total ? 'All reachable' : 'None monitored yet'}
          to="/network/devices"
        />
        <Stat
          label="Interfaces down"
          icon={<Cable />}
          value={formatNumber(s.devices.interfacesDown)}
          tone={s.devices.interfacesDown ? 'amber' : 'neutral'}
          sub="Enabled ports with no link"
          to="/network/devices?status=warning,down"
        />
        <Stat
          label="Traps"
          icon={<Siren />}
          value={formatNumber(s.traps.total)}
          tone={s.traps.critical ? 'rose' : s.traps.warning ? 'amber' : 'neutral'}
          sub={`${s.traps.critical} critical · ${s.traps.warning} warning`}
          to={`/network/traps${rq ? `?${rq}` : ''}`}
        />
        <Stat
          label="Path tests"
          icon={<Route />}
          value={
            <span>
              {s.paths.reachable}
              <span className="text-base font-normal text-zinc-500"> / {s.paths.total} reachable</span>
            </span>
          }
          tone={s.paths.unreachable ? 'rose' : 'neutral'}
          sub={`${pluralize(s.paths.changed24h, 'route change')} in 24h`}
          to="/network/paths"
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <SectionCard
          title="Traffic"
          description={`All exporters, ${formatBytes(s.traffic.bytes)} in ${formatCompact(s.traffic.flows)} ${s.traffic.flows === 1 ? 'flow' : 'flows'}`}
          icon={<Gauge />}
          className="min-w-0 xl:col-span-2"
          bodyClassName="px-2 pt-2 pb-1"
          actions={
            <Link to={flowsHref({}, { range: rq, groupBy: 'src' })} className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
              Explore flows <ArrowRight className="size-3" />
            </Link>
          }
        >
          <TimeseriesChart
            series={[{ key: 'bps', label: 'Traffic', points: s.traffic.series, color: '#818cf8' }]}
            type="area"
            height={220}
            from={range.from}
            to={range.to}
            format={formatBps}
            onZoom={range.setAbsolute}
            legend="none"
            emptyLabel="No flows in this time range"
          />
        </SectionCard>
        <CollectorsCard collectors={s.collectors} />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <TopList
          title="Top talkers"
          description="Addresses by bytes sent and received"
          rows={s.topTalkers}
          more={flowsHref({}, { range: rq, groupBy: 'src' })}
          render={(r) => <EndpointCell endpoint={r.src!} />}
          href={(r) => (r.key === 'other' ? null : flowsHref({}, { range: rq, ip: r.key }))}
        />
        <TopList
          title="Top ports"
          description="Service ports by bytes"
          rows={s.topPorts}
          more={flowsHref({}, { range: rq, groupBy: 'port' })}
          render={(r) => <span className="truncate font-mono text-xs text-zinc-200">{r.label}</span>}
          href={(r) => (r.port === undefined || r.port < 0 ? null : flowsHref({ port: String(r.port), protocol: String(r.protocol) }, { range: rq, groupBy: 'conversation' }))}
        />
        <TopList
          title="Service to service"
          description="Labelled traffic between services"
          rows={s.topServicePairs}
          more={flowsHref({}, { range: rq, groupBy: 'service_pair' })}
          render={(r) => <ServicePair label={r.label} />}
          href={() => `/network/map${rq ? `?${rq}` : ''}`}
          empty="Label address ranges with services (Settings → Endpoint labels) to see traffic between them."
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <ProblemDevices s={s} />
        <RecentTraps s={s} />
        <DnsCard s={s} />
      </div>
    </div>
  );
}

function ServicePair({ label }: { label: string }) {
  const [a, b] = label.split(' → ');
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs">
      <span className="truncate text-zinc-200">{a}</span>
      <ArrowRight className="size-3 shrink-0 text-zinc-600" />
      <span className="truncate text-zinc-200">{b}</span>
    </span>
  );
}

function TopList({
  title,
  description,
  rows,
  render,
  href,
  more,
  empty = 'No traffic in this time range',
}: {
  title: string;
  description: string;
  rows: FlowTopRow[];
  render: (r: FlowTopRow) => ReactNode;
  href: (r: FlowTopRow) => string | null;
  more: string;
  empty?: string;
}) {
  const max = Math.max(...rows.map((r) => r.bytes), 1);
  return (
    <SectionCard
      title={title}
      description={description}
      className="min-w-0"
      bodyClassName="py-1.5"
      actions={
        <Link to={more} className="text-xs text-zinc-500 hover:text-zinc-200">
          View all
        </Link>
      }
    >
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">{empty}</p>
      ) : (
        <ul>
          {rows.map((r) => {
            const to = href(r);
            const inner = (
              <>
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">{render(r)}</div>
                  <div className="shrink-0 text-right">
                    <div className="tabular text-xs text-zinc-200">{formatBps(r.bps)}</div>
                    <div className="tabular text-[11px] text-zinc-500">{formatShare(r.share)}</div>
                  </div>
                </div>
                <ShareBar value={r.bytes / max} className="mt-1.5" />
              </>
            );
            return (
              <li key={r.key}>
                {to ? (
                  <Link to={to} className="block px-4 py-2 transition-colors hover:bg-zinc-800/40">
                    {inner}
                  </Link>
                ) : (
                  <div className="px-4 py-2">{inner}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

/** Data that comes through an agent has no listener here, so what arrived lately counts. */
export function collectorTone(c: CollectorStatus, agent = false): { dot: string; label: string } {
  if (agent) {
    if (!c.lastDatagramAt) return { dot: 'bg-slate-600', label: 'Nothing received' };
    return Date.now() - Date.parse(c.lastDatagramAt) < 10 * 60_000 ? { dot: 'bg-emerald-400', label: 'Receiving' } : { dot: 'bg-amber-400', label: 'Nothing received for 10 minutes' };
  }
  if (!c.enabled) return { dot: 'bg-slate-600', label: 'Disabled' };
  if (c.error) return { dot: 'bg-rose-500', label: 'Error' };
  if (!c.listening) return { dot: 'bg-amber-400', label: 'Not listening' };
  return { dot: 'bg-emerald-400', label: 'Listening' };
}

export function collectorActivity(c: CollectorStatus): ReactNode {
  if (!c.lastDatagramAt) return 'Nothing received yet';
  return (
    <>
      {formatCompact(c.datagrams)} {c.datagrams === 1 ? 'datagram' : 'datagrams'}
      {c.dropped ? ` · ${formatCompact(c.dropped)} dropped` : ''} · last <RelativeTime value={c.lastDatagramAt} />
    </>
  );
}

function CollectorsCard({ collectors }: { collectors: CollectorStatus[] }) {
  const hosted = useHosted();
  return (
    <SectionCard
      title="Collectors"
      description={hosted ? 'Received through the Opsvorn Agent' : 'UDP listeners on this server'}
      icon={<Radio />}
      className="min-w-0"
      bodyClassName="divide-y divide-zinc-800/60"
      actions={
        <Link to="/network/settings" className="text-xs text-zinc-500 hover:text-zinc-200">
          Configure
        </Link>
      }
    >
      {collectors.map((c) => {
        const tone = collectorTone(c, hosted);
        return (
          <div key={c.kind} className="flex items-center gap-3 px-4 py-2.5">
            <span title={tone.label} className="inline-flex">
              <Dot className={tone.dot} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="truncate text-[13px] text-zinc-100">{COLLECTOR_LABELS[c.kind]}</span>
                {!hosted && <span className="tabular font-mono text-[11px] text-zinc-500">{c.enabled ? `udp/${c.boundPort ?? c.port}` : 'off'}</span>}
              </div>
              <div className="truncate text-[11px] text-zinc-500">
                {!hosted && c.error ? <span className="text-rose-300">{c.error}</span> : hosted || c.enabled ? collectorActivity(c) : 'Disabled'}
              </div>
            </div>
          </div>
        );
      })}
    </SectionCard>
  );
}

function ProblemDevices({ s }: { s: NetworkSummary }) {
  return (
    <SectionCard
      title="Devices needing attention"
      icon={<Router />}
      className="min-w-0"
      bodyClassName="py-1"
      actions={
        <Link to="/network/devices" className="text-xs text-zinc-500 hover:text-zinc-200">
          All devices
        </Link>
      }
    >
      {s.problemDevices.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">{s.devices.total ? `All ${pluralize(s.devices.total, 'device')} healthy` : 'No SNMP devices yet'}</p>
      ) : (
        <ul>
          {s.problemDevices.map((d) => (
            <li key={d.id}>
              <Link to={devicePath(d.id)} className="flex items-center gap-3 px-4 py-2 transition-colors hover:bg-zinc-800/40">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] text-zinc-100">{d.name}</span>
                    <span className="truncate font-mono text-[11px] text-zinc-500">{d.host}</span>
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">{d.lastError ?? d.vendor ?? ''}</div>
                </div>
                <DeviceStatusBadge status={d.status} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function RecentTraps({ s }: { s: NetworkSummary }) {
  const rq = useRangeQuery();
  return (
    <SectionCard
      title="Recent traps"
      icon={<Siren />}
      className="min-w-0"
      bodyClassName="py-1"
      actions={
        <Link to={`/network/traps${rq ? `?${rq}` : ''}`} className="text-xs text-zinc-500 hover:text-zinc-200">
          All traps
        </Link>
      }
    >
      {s.traps.recent.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">No traps in this time range</p>
      ) : (
        <ul>
          {s.traps.recent.map((t) => (
            <li key={t.id}>
              <Link to={`/network/traps?trap=${t.id}${rq ? `&${rq}` : ''}`} state={{ trap: t }} className="flex items-start gap-3 px-4 py-2 transition-colors hover:bg-zinc-800/40">
                <span className="mt-1.5 inline-flex" title={TRAP_SEVERITY_META[t.severity].label}>
                  <Dot className={TRAP_SEVERITY_META[t.severity].dot} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[13px] text-zinc-100">{t.trapName}</span>
                    <RelativeTime value={t.receivedAt} className="shrink-0 text-[11px] text-zinc-500" />
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">
                    {t.sourceName ?? t.sourceIp}
                    {t.summary ? ` · ${t.summary}` : ''}
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function DnsCard({ s }: { s: NetworkSummary }) {
  const rq = useRangeQuery();
  const max = Math.max(...s.dns.map((d) => d.flows), 1);
  return (
    <SectionCard
      title="DNS servers"
      description="Resolvers by query flows (udp/53, tcp/53, DoT)"
      icon={<Globe />}
      className="min-w-0"
      bodyClassName="py-1.5"
      actions={
        <Link to={flowsHref({ port: '53' }, { range: rq, groupBy: 'dst' })} className="text-xs text-zinc-500 hover:text-zinc-200">
          DNS flows
        </Link>
      }
    >
      {s.dns.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">No DNS traffic in this time range</p>
      ) : (
        <ul>
          {s.dns.map((d) => (
            <li key={d.ip}>
              <Link to={flowsHref({}, { range: rq, ip: d.ip })} className="block px-4 py-2 transition-colors hover:bg-zinc-800/40">
                <div className="flex items-center justify-between gap-3">
                  <EndpointCell endpoint={d} showService={false} />
                  <div className="shrink-0 text-right">
                    <div className="tabular text-xs text-zinc-200">{pluralize(d.clients, 'client')}</div>
                    <div className="tabular text-[11px] text-zinc-500">{countOf(d.flows, 'flow')}</div>
                  </div>
                </div>
                <ShareBar value={d.flows / max} className="mt-1.5" tone="emerald" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- empty state

function GettingStarted({ summary }: { summary: NetworkSummary }) {
  const canEdit = useCan('responder');
  const hosted = useHosted();
  const host = hosted ? AGENT_ADDRESS : window.location.hostname;
  const port = (kind: CollectorStatus['kind']) => summary.collectors.find((c) => c.kind === kind)?.port;
  return (
    <div className="space-y-4">
      <EmptyState
        icon={<Waypoints />}
        title="No network data yet"
        description="Opsvorn collects flow records, polls switches, routers and firewalls over SNMP, receives their traps and traces paths to the hosts that matter. Start with any of the three."
        compact
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <Step
          n={1}
          icon={<Gauge />}
          title="Send flows"
          text={
            hosted ? (
              <>
                Install the Opsvorn Agent on a machine your devices can reach and point their NetFlow, IPFIX or sFlow exporters at it. The agent forwards the flows over HTTPS.{' '}
                <Link to="/network/settings#collectors" className="text-accent-300 hover:text-accent-200">
                  Show me how
                </Link>
              </>
            ) : (
              <>
                Point NetFlow v5/v9 exporters at <span className="font-mono text-zinc-300">udp/{port('netflow') ?? 2055}</span>, IPFIX at{' '}
                <span className="font-mono text-zinc-300">udp/{port('ipfix') ?? 4739}</span> and sFlow at{' '}
                <span className="font-mono text-zinc-300">udp/{port('sflow') ?? 6343}</span> on this server.
              </>
            )
          }
        >
          <CodeBlock code={`# Linux host without a flow-capable switch\nsoftflowd -i eth0 -v 9 -n ${host}:${hosted ? AGENT_FLOW_PORT : (port('netflow') ?? 2055)}`} />
        </Step>
        <Step
          n={2}
          icon={<Router />}
          title="Monitor devices over SNMP"
          text="Add a switch, router or firewall by address and community, or scan a subnet for SNMP agents. Opsvorn polls interfaces, CPU and memory and pages on outages."
        >
          <div className="flex flex-wrap gap-2">
            {canEdit && (
              <ButtonLink to="/network/devices?new=1" size="sm" variant="primary" icon={<Router />}>
                Add a device
              </ButtonLink>
            )}
            <ButtonLink to="/network/settings#discovery" size="sm" icon={<Radar />}>
              Scan a subnet
            </ButtonLink>
          </div>
        </Step>
        <Step
          n={3}
          icon={<Route />}
          title="Trace paths"
          text="Path tests run a traceroute to a host on a schedule, chart latency and loss per hop and record an event when the route changes."
        >
          {canEdit && (
            <ButtonLink to="/network/paths?new=1" size="sm" icon={<Route />}>
              New path test
            </ButtonLink>
          )}
        </Step>
      </div>
    </div>
  );
}

function Step({ n, icon, title, text, children }: { n: number; icon: ReactNode; title: string; text: ReactNode; children?: ReactNode }) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-2.5">
        <span className="flex size-6 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-200">{n}</span>
        <span className="text-zinc-500 [&_svg]:size-4">{icon}</span>
        <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
      </div>
      <p className={clsx('text-xs leading-relaxed text-zinc-400')}>{text}</p>
      {children}
    </Card>
  );
}
