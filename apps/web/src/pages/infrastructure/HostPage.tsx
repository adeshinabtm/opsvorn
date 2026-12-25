import { clsx } from 'clsx';
import {
  Activity,
  ArrowDownUp,
  Bell,
  BellOff,
  BellPlus,
  Clock,
  Copy,
  Cpu,
  EllipsisVertical,
  ExternalLink,
  Gauge,
  HardDrive,
  Info,
  LayoutDashboard,
  LineChart,
  MapPin,
  MemoryStick,
  Network,
  Radar,
  ScrollText,
  Server,
  ServerOff,
  Trash2,
  Waypoints,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { HostLocationInfo, HostRow } from '@shared/infrastructure';
import type { MetricQueryRequest, MetricSeries } from '@shared/metrics';
import { formatTagValue } from '@shared/metrics-query';
import { formatSearchTerm } from '@shared/search';
import { copyText, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Field, Input, SegmentedControl } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { MonitorTypeIcon, StatusDot } from '../../components/status';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesThreshold, type TimeseriesType } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatDuration, formatLatency } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { MonitorStatus, MonitorType } from '../../lib/types';
import { useMetricQuery } from '../metrics/api';
import { commonUnit, useChartScale } from '../metrics/parts';
import { useDeleteHost, useHost, useMuteHost, useUnmuteHost } from './api';
import { NodePods } from './kubernetes/NodePods';
import { addTagFilter, HOST_STATUS_META, hostSearchHref, HostStatusDot, memoryCaveat, orderedTags, osLabel, OsIcon, sourceLabel, TagChip } from './parts';

// ---------------------------------------------------------------- links

const MIN_STEP_MS = 30_000;
const cpuQuery = (host: string) => `avg:system.cpu.user{host:${formatTagValue(host)}}`;

/** Links into the other areas, scoped to the host. */
export function hostLinks(host: string) {
  const term = formatSearchTerm('host', host);
  const def = { queries: [{ name: 'a', source: 'metrics', query: cpuQuery(host) }] };
  return {
    metrics: `/metrics?${new URLSearchParams({ q: cpuQuery(host) })}`,
    logs: `/logs?${new URLSearchParams({ q: term })}`,
    traces: `/apm/traces?${new URLSearchParams({ q: term })}`,
    dashboards: '/dashboards',
    monitor: `/monitors/new?type=metric&def=${encodeURIComponent(JSON.stringify(def))}`,
  };
}

/** Opens a chart's queries in the metrics explorer with the same time range and display. */
function explorerHref(queries: ChartQuery[], range: TimeRangeState, type: TimeseriesType, stacked: boolean): string {
  const p = new URLSearchParams();
  for (const q of queries) p.append('q', queries.length === 1 ? q.query : `${q.name}=${q.query}`);
  if (type !== 'line') p.set('viz', type);
  if (stacked) p.set('stack', '1');
  if (range.preset) p.set('t', range.preset);
  else {
    p.set('from', String(Math.round(range.from)));
    p.set('to', String(Math.round(range.to)));
  }
  return `/metrics?${p}`;
}

// ---------------------------------------------------------------- charts

interface ChartQuery {
  /** Query name (lowercase, used by the API and the explorer link). */
  name: string;
  query: string;
  /** Legend label; grouped queries are labelled by their group values when omitted. */
  label?: string;
  color?: string;
}

function seriesLabel(s: MetricSeries, queries: ChartQuery[]): string {
  const q = queries.find((x) => x.name === s.query);
  const group = Object.values(s.group).filter(Boolean).join(' · ');
  if (q?.label) return group ? `${q.label} ${group}` : q.label;
  return group || s.label;
}

function MetricChart({
  queries,
  range,
  type = 'line',
  stacked = false,
  height = 190,
  thresholds,
  emptyLabel,
}: {
  queries: ChartQuery[];
  range: TimeRangeState;
  type?: TimeseriesType;
  stacked?: boolean;
  height?: number;
  thresholds?: TimeseriesThreshold[];
  emptyLabel?: ReactNode;
}) {
  // Agents report every 15 seconds: finer buckets would leave gaps between points.
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(
    () => ({ queries: Object.fromEntries(queries.map((q) => [q.name, q.query])), from: range.from, to: range.to, step }),
    [queries, range.from, range.to, step],
  );
  const result = useMetricQuery(request);
  // The query engine answers a query with no matching data with one all-null series; treat that as no data.
  const raw = useMemo(() => (result.data?.series ?? []).filter((s) => !s.band && s.points.some((p) => p[1] !== null)), [result.data]);
  const unit = commonUnit(raw);
  const labelled = useMemo(
    () =>
      raw.map((s) => ({
        key: s.id,
        label: seriesLabel(s, queries),
        points: s.points,
        color: queries.find((q) => q.name === s.query && !Object.keys(s.group).length)?.color,
      })),
    [raw, queries],
  );
  const { series, format } = useChartScale(labelled, unit, stacked);
  if (result.error && !result.data) return <ErrorState error={result.error} onRetry={() => void result.refetch()} />;
  return (
    <TimeseriesChart
      series={series}
      type={type}
      stacked={stacked}
      height={height}
      from={range.from}
      to={range.to}
      format={format}
      onZoom={range.setAbsolute}
      thresholds={thresholds}
      loading={result.isLoading}
      emptyLabel={emptyLabel ?? 'No data in this time range'}
      syncId="host"
    />
  );
}

function HostChart({
  title,
  icon,
  hint,
  queries,
  range,
  type = 'line',
  stacked = false,
  thresholds,
  emptyLabel,
  note,
}: {
  title: string;
  icon: ReactNode;
  hint?: string;
  queries: ChartQuery[];
  range: TimeRangeState;
  type?: TimeseriesType;
  stacked?: boolean;
  thresholds?: TimeseriesThreshold[];
  emptyLabel?: ReactNode;
  /** A short caveat shown in the header, with the full text as its tooltip. */
  note?: { text: string; detail: string };
}) {
  return (
    <Card className="min-w-0">
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <h3 className="flex min-w-0 shrink-0 items-center gap-2 text-[13px] font-semibold text-zinc-100" title={hint}>
          <span className="text-zinc-500 [&_svg]:size-4">{icon}</span>
          <span className="truncate">{title}</span>
        </h3>
        <div className="flex min-w-0 items-center gap-2">
          {note && (
            <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-zinc-500" title={note.detail}>
              <Info className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{note.text}</span>
            </span>
          )}
          <Link
            to={explorerHref(queries, range, type, stacked)}
            className="focus-ring inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
            title="Open in the metrics explorer"
          >
            Explore
            <ExternalLink className="size-3" />
          </Link>
        </div>
      </div>
      <div className="px-2 pt-1 pb-2">
        <MetricChart queries={queries} range={range} type={type} stacked={stacked} thresholds={thresholds} emptyLabel={emptyLabel} />
      </div>
    </Card>
  );
}

/** Empty-chart text for metrics the Opsvorn agent only collects on Linux. */
function linuxOnlyLabel(host: HostRow): string | undefined {
  const platform = host.meta.platform;
  if (!platform || platform === 'linux' || !host.sources.some((s) => s === 'opsvorn-agent' || s === 'server')) return undefined;
  return `The Opsvorn Agent collects this on Linux only, not on ${osLabel({ platform }) ?? platform}`;
}

function HostCharts({ host, range }: { host: HostRow; range: TimeRangeState }) {
  const h = `host:${formatTagValue(host.name)}`;
  const charts = useMemo(
    () => ({
      cpu: [
        { name: 'user', query: `avg:system.cpu.user{${h}}`, label: 'user', color: '#818cf8' },
        { name: 'system', query: `avg:system.cpu.system{${h}}`, label: 'system', color: '#38bdf8' },
        { name: 'iowait', query: `avg:system.cpu.iowait{${h}}`, label: 'iowait', color: '#fbbf24' },
      ],
      load: [
        { name: 'load1', query: `avg:system.load.1{${h}}`, label: '1 min', color: '#818cf8' },
        { name: 'load5', query: `avg:system.load.5{${h}}`, label: '5 min', color: '#34d399' },
        { name: 'load15', query: `avg:system.load.15{${h}}`, label: '15 min', color: '#fbbf24' },
      ],
      mem: [
        { name: 'used', query: `avg:system.mem.used{${h}}`, label: 'used', color: '#f472b6' },
        { name: 'usable', query: `avg:system.mem.usable{${h}}`, label: 'usable', color: '#34d399' },
      ],
      disk: [{ name: 'disk', query: `max:system.disk.in_use{${h}} by {mount}` }],
      net: [
        { name: 'rcvd', query: `sum:system.net.bytes_rcvd{${h}}`, label: 'in', color: '#38bdf8' },
        { name: 'sent', query: `sum:system.net.bytes_sent{${h}}`, label: 'out', color: '#a78bfa' },
      ],
      io: [
        { name: 'read', query: `sum:system.io.rkb_s{${h}}`, label: 'read', color: '#2dd4bf' },
        { name: 'write', query: `sum:system.io.wkb_s{${h}}`, label: 'write', color: '#fb923c' },
      ],
    }),
    [h],
  );
  const cores = host.meta.cpuCores;
  const memNote = useMemo(() => {
    const detail = memoryCaveat(host);
    return detail ? { text: 'macOS counts cache as used', detail } : undefined;
  }, [host]);
  const linuxOnly = linuxOnlyLabel(host);
  const loadThresholds = useMemo(() => (cores ? [{ value: cores, label: `${cores} cores`, color: '#f43f5e' }] : undefined), [cores]);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <HostChart title="CPU usage" icon={<Cpu />} hint="Percent of CPU time, all cores" queries={charts.cpu} range={range} type="area" stacked />
      <HostChart title="Load average" icon={<Gauge />} hint="Runnable processes; compare with the number of cores" queries={charts.load} range={range} thresholds={loadThresholds} />
      <HostChart title="Memory" icon={<MemoryStick />} hint="Used and usable (available) memory" queries={charts.mem} range={range} type="area" stacked note={memNote} />
      <HostChart title="Disk in use" icon={<HardDrive />} hint="Used space per mounted filesystem" queries={charts.disk} range={range} />
      <HostChart title="Network" icon={<Network />} hint="Bytes per second, all interfaces" queries={charts.net} range={range} emptyLabel={linuxOnly} />
      <HostChart
        title="Disk I/O"
        icon={<ArrowDownUp />}
        hint="Read and written per second, all devices"
        queries={charts.io}
        range={range}
        emptyLabel={linuxOnly}
      />
    </div>
  );
}

// ---------------------------------------------------------------- header facts

function uptime(host: HostRow): string | null {
  const boot = host.meta.bootTime ? Date.parse(host.meta.bootTime) : NaN;
  if (!Number.isFinite(boot) || host.status === 'down') return null;
  return formatDuration((Date.parse(host.lastSeenAt) - boot) / 1000);
}

function mutedText(host: HostRow): string {
  return host.mutedUntil ? `Muted until ${formatDateTime(host.mutedUntil)}` : 'Muted until unmuted';
}

function Fact({ icon, children, title }: { icon?: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-zinc-400 [&_svg]:size-3.5 [&_svg]:text-zinc-500" title={title}>
      {icon}
      {children}
    </span>
  );
}

function HeaderFacts({ host }: { host: HostRow }) {
  const meta = HOST_STATUS_META[host.status];
  const os = osLabel(host.meta);
  const up = uptime(host);
  return (
    <>
      <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap" title={meta.hint}>
        <HostStatusDot status={host.status} />
        <span className={meta.text}>{meta.label}</span>
      </span>
      {host.muted && (
        <Badge tone="slate" icon={<BellOff />}>
          {mutedText(host)}
        </Badge>
      )}
      {host.muted && host.mutedReason && (
        <span className="max-w-80 truncate text-zinc-400" title={host.mutedReason}>
          {host.mutedReason}
        </span>
      )}
      {os && (
        <Fact icon={<OsIcon platform={host.meta.platform} />} title={host.meta.kernel ? `Kernel ${host.meta.kernel}` : undefined}>
          {os}
          {host.meta.arch ? ` · ${host.meta.arch}` : ''}
        </Fact>
      )}
      {host.meta.cpuCores !== undefined && (
        <Fact icon={<Cpu />} title={host.meta.cpuModel}>
          {host.meta.cpuCores} {host.meta.cpuCores === 1 ? 'core' : 'cores'}
        </Fact>
      )}
      {host.meta.memoryTotalBytes !== undefined && <Fact icon={<MemoryStick />}>{formatBytes(host.meta.memoryTotalBytes)}</Fact>}
      {up && (
        <Fact icon={<Clock />} title={host.meta.bootTime ? `Booted ${formatDateTime(host.meta.bootTime)}` : undefined}>
          Up {up}
        </Fact>
      )}
      {host.meta.agentVersion && <Fact icon={<Activity />}>Agent {host.meta.agentVersion}</Fact>}
      <Fact>
        Last seen <RelativeTime value={host.lastSeenAt} className="text-zinc-300" />
      </Fact>
      <Fact>
        First seen <RelativeTime value={host.firstSeenAt} className="text-zinc-300" />
      </Fact>
    </>
  );
}

// ---------------------------------------------------------------- mute

const MUTE_OPTIONS = [
  { value: '60', label: '1 hour' },
  { value: '240', label: '4 hours' },
  { value: '1440', label: '1 day' },
  { value: '10080', label: '1 week' },
  { value: 'forever', label: 'Until unmuted' },
] as const;
type MuteChoice = (typeof MUTE_OPTIONS)[number]['value'];

function MuteModal({ host, open, onClose }: { host: string; open: boolean; onClose: () => void }) {
  const [choice, setChoice] = useState<MuteChoice>('240');
  const [reason, setReason] = useState('');
  const mute = useMuteHost(host, onClose);
  const submit = () => mute.mutate({ minutes: choice === 'forever' ? null : Number(choice), reason: reason.trim() || undefined });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Mute ${host}`}
      icon={<BellOff />}
      description="For planned work or a host being retired. The host keeps reporting and stays in the inventory; it is shown as muted in lists and on the map."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<BellOff />} loading={mute.isPending} onClick={submit}>
            Mute host
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Duration">
          <SegmentedControl options={MUTE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} value={choice} onChange={setChoice} className="w-fit max-w-full flex-wrap" />
        </Field>
        <Field label="Reason" hint="Optional. Shown next to the muted badge." htmlFor="mute-reason">
          <Input id="mute-reason" value={reason} maxLength={500} placeholder="Kernel upgrade, decommissioning…" onChange={(e) => setReason(e.target.value)} />
        </Field>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- side cards

function HostDetails({ host }: { host: HostRow }) {
  const m = host.meta;
  const cloud = m.cloud && [m.cloud.provider, m.cloud.region, m.cloud.instanceType].filter(Boolean).join(' · ');
  return (
    <SectionCard title="Host details" icon={<Server />}>
      <DescriptionList
        items={[
          ['Host name', <span className="font-mono text-xs break-all">{host.name}</span>],
          ['Status', `${HOST_STATUS_META[host.status].label}: ${HOST_STATUS_META[host.status].hint.toLowerCase()}`],
          host.muted && ['Muted', host.mutedReason ? `${mutedText(host)} · ${host.mutedReason}` : mutedText(host)],
          osLabel(m) && ['Operating system', osLabel(m)],
          m.kernel && ['Kernel', <span className="font-mono text-xs">{m.kernel}</span>],
          m.arch && ['Architecture', m.arch],
          (m.cpuCores !== undefined || m.cpuModel) && ['CPU', [m.cpuCores !== undefined ? `${m.cpuCores} cores` : null, m.cpuModel].filter(Boolean).join(' · ')],
          m.memoryTotalBytes !== undefined && ['Memory', formatBytes(m.memoryTotalBytes)],
          m.bootTime && ['Booted', formatDateTime(m.bootTime)],
          m.ips && m.ips.length > 0 && ['IP addresses', <span className="font-mono text-xs">{m.ips.join(', ')}</span>],
          cloud && ['Cloud', cloud],
          m.agentVersion && ['Agent version', m.agentVersion],
          [
            'Sources',
            <span className="flex flex-wrap gap-1">
              {host.sources.map((s) => (
                <Badge key={s} tone="neutral">
                  {sourceLabel(s)}
                </Badge>
              ))}
            </span>,
          ],
          ['First seen', formatDateTime(host.firstSeenAt)],
          ['Last seen', formatDateTime(host.lastSeenAt)],
          ['Last agent report', host.lastReportAt ? formatDateTime(host.lastReportAt) : 'Never (known from telemetry only)'],
        ]}
      />
    </SectionCard>
  );
}

function SyntheticChecks({ location, range }: { location: HostLocationInfo; range: TimeRangeState }) {
  const queries = useMemo<ChartQuery[]>(() => [{ name: 'duration', query: `avg:synthetics.check.duration{location:${formatTagValue(location.name)}} by {monitor}` }], [location.name]);
  return (
    <SectionCard
      title="Synthetic checks from this host"
      icon={<Radar />}
      description={
        <>
          This host runs the private location <span className="text-zinc-300">{location.name}</span>
          {location.region ? ` (${location.region})` : ''}
          {location.version ? `, runner ${location.version}` : ''}.
        </>
      }
      actions={
        <>
          <Badge tone={location.online ? 'emerald' : 'rose'}>{location.online ? 'Online' : 'Offline'}</Badge>
          <ButtonLink to="/locations" size="xs" variant="ghost" icon={<MapPin />}>
            Locations
          </ButtonLink>
        </>
      }
      bodyClassName="p-0"
    >
      {location.monitors.length === 0 ? (
        <EmptyState compact icon={<Radar />} title="No checks run here yet" description="Add this location to a monitor to run checks from this host." />
      ) : (
        <>
          <div className="px-2 pt-2">
            <MetricChart queries={queries} range={range} height={150} emptyLabel="No check results in this time range" />
          </div>
          <ul className="divide-y divide-zinc-800/70 border-t border-zinc-800/70">
            {location.monitors.map((mon) => (
              <li key={mon.id}>
                <Link to={`/monitors/${mon.id}`} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                  <StatusDot status={(mon.locationStatus ?? mon.status) as MonitorStatus} pulse={false} />
                  <MonitorTypeIcon type={mon.type as MonitorType} className="size-3.5 shrink-0 text-zinc-500" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-zinc-100">{mon.name}</span>
                    {mon.lastMessage && <span className="block truncate text-xs text-zinc-500">{mon.lastMessage}</span>}
                  </span>
                  <span className="tabular shrink-0 text-xs text-zinc-300">{formatLatency(mon.lastLatencyMs)}</span>
                  <RelativeTime value={mon.lastResultAt} fallback="no results" className="hidden w-20 shrink-0 text-right text-xs text-zinc-500 sm:block" />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- page

function LinkBar({ name }: { name: string }) {
  const links = hostLinks(name);
  const cls =
    'focus-ring inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 [&_svg]:size-3.5 [&_svg]:text-zinc-500';
  return (
    <nav className="flex flex-wrap items-center gap-1.5" aria-label="Related views">
      <Link to={links.metrics} className={cls}>
        <LineChart />
        Metrics
      </Link>
      <Link to={links.logs} className={cls}>
        <ScrollText />
        Logs
      </Link>
      <Link to={links.traces} className={cls}>
        <Waypoints />
        Traces
      </Link>
      <Link to={links.dashboards} className={cls}>
        <LayoutDashboard />
        Dashboards
      </Link>
    </nav>
  );
}

export function HostPage() {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const range = useTimeRange('1h');
  const query = useHost(name);
  const canRespond = useCan('responder');
  const isAdmin = useCan('admin');
  const [muteOpen, setMuteOpen] = useState(false);
  const unmute = useUnmuteHost(name);
  const remove = useDeleteHost(() => navigate('/infrastructure'));
  useDocumentTitle(name || 'Host');

  // A 404 wins over cached data: the host was removed (here or elsewhere) since it was last loaded.
  if (query.error instanceof ApiError && query.error.status === 404) {
    return (
      <>
        <PageHeader title={name} back={{ to: '/infrastructure', label: 'Infrastructure' }} icon={<ServerOff />} />
        <Card>
          <EmptyState
            icon={<ServerOff />}
            title="Host not found"
            description={`No host named “${name}” is in the inventory. It may have been removed, or it has not reported yet.`}
            action={
              <ButtonLink to="/infrastructure" size="sm">
                All hosts
              </ButtonLink>
            }
          />
        </Card>
      </>
    );
  }
  if (!query.data) {
    return query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <LoadingState label="Loading host…" />;
  }

  const { host, location } = query.data;
  const tags = orderedTags(host.tags);
  const links = hostLinks(host.name);
  const menuItems: MenuItem[] = [
    {
      label: 'Copy host name',
      icon: <Copy />,
      onClick: () => void copyText(host.name).then((ok) => (ok ? toast.success('Host name copied') : toast.error('Could not copy to the clipboard'))),
    },
  ];
  if (tags.length) {
    const similar = tags.slice(0, 2).reduce((q, [k, v]) => addTagFilter(q, k, v), '');
    menuItems.push({ label: 'Similar hosts on the map', icon: <Server />, href: hostSearchHref(similar, 'map') });
  }
  if (isAdmin) menuItems.push('divider', { label: 'Remove from inventory', icon: <Trash2 />, danger: true, onClick: () => void onDelete() });
  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Remove ${host.name}?`,
      message: 'The host leaves the inventory; its metrics are kept. If it reports again it comes back with fresh tags.',
      confirmLabel: 'Remove host',
      danger: true,
    });
    if (ok) remove.mutate(host.name);
  };

  return (
    <>
      <PageHeader
        back={{ to: '/infrastructure', label: 'Infrastructure' }}
        icon={<OsIcon platform={host.meta.platform} />}
        title={host.name}
        meta={<HeaderFacts host={host} />}
        className="mb-4"
        actions={
          <>
            {canRespond && (
              <ButtonLink to={links.monitor} size="sm" icon={<BellPlus />}>
                Create monitor
              </ButtonLink>
            )}
            {canRespond &&
              (host.muted ? (
                <Button size="sm" icon={<Bell />} loading={unmute.isPending} onClick={() => unmute.mutate()}>
                  Unmute
                </Button>
              ) : (
                <Button size="sm" icon={<BellOff />} onClick={() => setMuteOpen(true)}>
                  Mute
                </Button>
              ))}
            <Menu
              trigger={({ toggle }) => (
                <IconButton label="More actions" onClick={toggle}>
                  <EllipsisVertical />
                </IconButton>
              )}
              items={menuItems}
            />
          </>
        }
      />
      {tags.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {tags.map(([k, v]) => (
            <TagChip key={k} tagKey={k} value={v} to={hostSearchHref(addTagFilter('', k, v))} wide />
          ))}
        </div>
      )}
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <LinkBar name={host.name} />
        <TimeRangePicker value={range} className="self-start sm:self-auto" />
      </div>
      {host.status !== 'up' && (
        <div
          className={clsx(
            'mb-4 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-[13px]',
            host.status === 'down' ? 'border-rose-500/30 bg-rose-500/5 text-rose-200' : 'border-amber-500/30 bg-amber-500/5 text-amber-200',
          )}
        >
          <ServerOff className="mt-0.5 size-4 shrink-0" />
          <span>
            {host.status === 'down' ? 'This host has not reported for more than 30 minutes.' : 'This host has not reported for a few minutes.'} Last data{' '}
            <RelativeTime value={host.lastSeenAt} />.
          </span>
        </div>
      )}
      <HostCharts host={host} range={range} />
      <div className={clsx('mt-4 grid gap-4', location && 'lg:grid-cols-5')}>
        <div className={clsx(location && 'lg:col-span-2')}>
          <HostDetails host={host} />
        </div>
        {location && (
          <div className="lg:col-span-3">
            <SyntheticChecks location={location} range={range} />
          </div>
        )}
      </div>
      <NodePods host={host.name} />
      {canRespond && <MuteModal key={String(muteOpen)} host={host.name} open={muteOpen} onClose={() => setMuteOpen(false)} />}
    </>
  );
}
