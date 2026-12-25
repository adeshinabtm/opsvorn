import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Cable,
  Cpu,
  Ellipsis,
  Gauge,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Router,
  Siren,
  Timer,
  Trash2,
  TriangleAlert,
  Waves,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { NetworkDeviceDetail, NetworkInterface } from '@shared/network';
import { FLOW_FORMAT_LABELS } from '@shared/network';
import { CopyButton, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { LocationTag } from '../../components/location';
import { Drawer, Menu } from '../../components/overlay';
import { SeverityBadge } from '../../components/status';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatDateTime, formatDuration, formatMs, since } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { useDeleteDevice, useDevice, useDeviceProfiles, useInterfaceAlerting, usePollDevice, useUpdateDevice } from './api';
import { MetricChart, MetricChartCard, tagFilter, type NetChartQuery } from './charts';
import { DeviceFormModal } from './Devices';
import { Banner, DEVICE_STATUS_META, DeviceStatusBadge, Dot, flowsHref, formatBps, formatSpeed, Label, NetworkNav, ShareBar, TrapSeverityBadge, useRangeQuery, utilTone } from './parts';

const IN_COLOR = '#38bdf8';
const OUT_COLOR = '#a78bfa';
const pct = (v: number) => `${v.toFixed(v >= 10 ? 0 : 1)}%`;
const perSecond = (v: number) => `${formatCompact(v)}/s`;

export default function DevicePage() {
  const { id } = useParams();
  const q = useDevice(id);
  useDocumentTitle(q.data?.name ?? 'Device');
  if (q.isLoading) return <LoadingState label="Loading device…" />;
  if (q.error || !q.data) {
    const missing = q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400);
    return (
      <>
        <NetworkNav />
        {missing ? (
          <EmptyState
            icon={<Router />}
            title="Device not found"
            description="It may have been deleted."
            action={
              <ButtonLink to="/network/devices" size="sm">
                All devices
              </ButtonLink>
            }
          />
        ) : (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        )}
      </>
    );
  }
  return <DeviceView device={q.data} />;
}

function DeviceView({ device: d }: { device: NetworkDeviceDetail }) {
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const range = useTimeRange('1h');
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState(false);
  const poll = usePollDevice(d.id);
  const save = useUpdateDevice(d.id);
  const del = useDeleteDevice(() => navigate('/network/devices'));
  const ifIndex = params.get('if');
  const openIf = ifIndex === null ? null : (d.interfaces.find((i) => String(i.ifIndex) === ifIndex) ?? null);
  const setIf = (v: number | null) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (v === null) p.delete('if');
        else p.set('if', String(v));
        return p;
      },
      { replace: true },
    );
  const tags = tagFilter({ device: d.name });
  const charts = useMemo(
    () => ({
      traffic: [
        { name: 'a', query: `sum:snmp.interface.in_bps${tags}`, label: 'In', color: IN_COLOR },
        { name: 'b', query: `sum:snmp.interface.out_bps${tags}`, label: 'Out', color: OUT_COLOR },
      ],
      cpu: [
        { name: 'a', query: `avg:snmp.device.cpu${tags}`, label: 'CPU', color: '#fb923c' },
        { name: 'b', query: `avg:snmp.device.memory${tags}`, label: 'Memory', color: '#34d399' },
      ],
      errors: [
        { name: 'a', query: `sum:snmp.interface.in_errors${tags}`, label: 'In errors', color: '#f43f5e' },
        { name: 'b', query: `sum:snmp.interface.out_errors${tags}`, label: 'Out errors', color: '#fb7185' },
        { name: 'c', query: `sum:snmp.interface.in_discards${tags}`, label: 'In discards', color: '#f59e0b' },
        { name: 'd', query: `sum:snmp.interface.out_discards${tags}`, label: 'Out discards', color: '#fbbf24' },
      ],
      poll: [{ name: 'a', query: `avg:snmp.device.poll_duration${tags}`, label: 'Poll time', color: '#818cf8' }],
    }),
    [tags],
  );

  const ic = d.interfaceCounts;
  const meta = DEVICE_STATUS_META[d.status];
  const stale = d.status === 'down' || d.status === 'paused';
  const unreported = d.lastOkAt ? 'Not reported by this profile' : 'Not polled yet';
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${d.name}?`,
      message: 'Polling stops and its open alerts resolve. Metrics already collected stay until they age out.',
      confirmLabel: 'Delete device',
      danger: true,
    });
    if (ok) del.mutate({ id: d.id, name: d.name });
  };

  return (
    <>
      <NetworkNav />
      <PageHeader
        back={{ to: '/network/devices', label: 'Devices' }}
        icon={<Router />}
        title={d.name}
        meta={
          <>
            <DeviceStatusBadge status={d.status} />
            <span className="font-mono">
              {d.host}
              {d.port !== 161 && `:${d.port}`}
            </span>
            <LocationTag id={d.locationId} />
            {d.vendor && <span>{d.vendor}</span>}
            <span>
              polled every {formatDuration(d.intervalSeconds)}
              {d.lastPollAt && (
                <>
                  {', last '}
                  <RelativeTime value={d.lastPollAt} />
                </>
              )}
            </span>
          </>
        }
        actions={
          <>
            <TimeRangePicker value={range} />
            {canWrite && (
              <>
                <Button size="sm" icon={<RefreshCw />} loading={poll.isPending} onClick={() => poll.mutate()} disabled={!d.enabled}>
                  Poll now
                </Button>
                <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                <Menu
                  trigger={({ toggle }) => (
                    <Button size="sm" variant="ghost" onClick={toggle} aria-label="More actions" icon={<Ellipsis />} />
                  )}
                  items={[
                    d.enabled
                      ? { label: 'Pause polling', icon: <Pause />, onClick: () => save.mutate({ enabled: false }) }
                      : { label: 'Resume polling', icon: <Play />, onClick: () => save.mutate({ enabled: true }) },
                    'divider',
                    { label: 'Delete device', icon: <Trash2 />, danger: true, onClick: () => void remove() },
                  ]}
                />
              </>
            )}
          </>
        }
      />

      <StatusBanner device={d} onResume={canWrite ? () => save.mutate({ enabled: true }) : undefined} />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Status" value={<span className={meta.text}>{meta.label}</span>} sub={d.lastChangeAt ? <>changed <RelativeTime value={d.lastChangeAt} /></> : undefined} icon={<Router />} />
        <Stat
          label="Interfaces up"
          value={ic.total ? `${ic.up}/${ic.total}` : '—'}
          sub={ic.total ? `${ic.down} down · ${ic.adminDown} disabled` : 'Not polled yet'}
          tone={ic.down > 0 ? 'amber' : undefined}
          icon={<Cable />}
        />
        <Stat label="Traffic" value={formatBps(d.inBps)} sub={stale ? 'Last known inbound' : `in · ${formatBps(d.outBps)} out`} icon={<Waves />} />
        <Stat label="CPU" value={d.cpuPct === null ? '—' : pct(d.cpuPct)} sub={d.cpuPct === null ? unreported : stale ? 'Last known' : 'Average over cores'} icon={<Cpu />} tone={(d.cpuPct ?? 0) >= 90 ? 'rose' : undefined} />
        <Stat label="Memory" value={d.memPct === null ? '—' : pct(d.memPct)} sub={d.memPct === null ? unreported : stale ? 'Last known' : 'Used'} icon={<Gauge />} tone={(d.memPct ?? 0) >= 90 ? 'rose' : undefined} />
        <Stat
          label="Uptime"
          value={d.uptimeSeconds === null ? '—' : formatDuration(d.uptimeSeconds)}
          sub={stale && d.uptimeSeconds !== null ? 'Last known' : d.pollMs !== null ? `poll took ${formatMs(d.pollMs)}` : undefined}
          icon={<Timer />}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <div className="grid gap-4 lg:grid-cols-2">
            <MetricChartCard title="Traffic" icon={<Waves />} queries={charts.traffic} range={range} format={formatBps} type="area" syncId="net-device" hint="Sum over the interfaces" />
            <MetricChartCard
              title="CPU and memory"
              icon={<Cpu />}
              queries={charts.cpu}
              range={range}
              format={pct}
              yMax={100}
              syncId="net-device"
              emptyLabel={d.lastOkAt && d.cpuPct === null && d.memPct === null ? "This device's profile does not report CPU or memory" : undefined}
            />
            <MetricChartCard title="Errors and discards" icon={<TriangleAlert />} queries={charts.errors} range={range} format={perSecond} syncId="net-device" />
            <MetricChartCard title="Poll time" icon={<Timer />} queries={charts.poll} range={range} format={formatMs} syncId="net-device" hint="How long a full SNMP poll takes" />
          </div>
          <InterfacesCard device={d} canWrite={canWrite} onOpen={(i) => setIf(i.ifIndex)} />
        </div>
        <div className="min-w-0 space-y-4">
          <DetailsCard device={d} />
          <FlowsCard device={d} />
          <TrapsCard device={d} />
        </div>
      </div>

      <DeviceFormModal open={editing} device={d} onClose={() => setEditing(false)} />
      <InterfaceDrawer device={d} iface={openIf} range={range} canWrite={canWrite} onClose={() => setIf(null)} />
    </>
  );
}

function StatusBanner({ device: d, onResume }: { device: NetworkDeviceDetail; onResume?: () => void }) {
  if (d.status === 'down') {
    return (
      <Banner tone="rose" icon={<Siren />}>
        <span className="font-medium text-rose-100">No SNMP response</span>
        {d.lastChangeAt && ` for ${since(d.lastChangeAt)}`}
        {d.lastError && <span className="text-rose-200/80">: {d.lastError}</span>}
        {d.failures > 1 && <span className="text-rose-200/70"> ({d.failures} failed polls)</span>}
        {d.nextPollAt && (
          <span className="text-rose-200/70">
            {'. Next try '}
            <RelativeTime value={d.nextPollAt} />
          </span>
        )}
      </Banner>
    );
  }
  if (d.status === 'warning') {
    return (
      <Banner tone="amber" icon={<TriangleAlert />}>
        <span className="font-medium text-amber-100">
          {d.interfaceCounts.down} interface{d.interfaceCounts.down === 1 ? ' is' : 's are'} down
        </span>
        <span className="text-amber-200/80"> while administratively up.</span>
      </Banner>
    );
  }
  if (d.status === 'pending') {
    return (
      <Banner tone="sky" icon={<RefreshCw />}>
        Waiting for the first poll. Results appear within a few seconds of it answering.
      </Banner>
    );
  }
  if (d.status === 'paused') {
    return (
      <Banner tone="slate" icon={<Pause />}>
        Polling is paused: no metrics or alerts for this device.
        {onResume && (
          <button type="button" onClick={onResume} className="ml-2 cursor-pointer font-medium text-zinc-100 underline-offset-2 hover:underline">
            Resume
          </button>
        )}
      </Banner>
    );
  }
  return null;
}

// ---------------------------------------------------------------- interfaces

type IfFilter = 'all' | 'up' | 'down' | 'disabled';
type IfSort = 'index' | 'traffic' | 'errors';

function isIfDown(i: NetworkInterface) {
  return i.adminStatus === 'up' && i.operStatus !== 'up';
}

function ifStatusDot(i: NetworkInterface): string {
  if (i.adminStatus !== 'up') return 'bg-zinc-600';
  if (i.operStatus === 'up') return 'bg-emerald-400';
  if (i.operStatus === 'dormant' || i.operStatus === 'testing') return 'bg-sky-400';
  return i.alerting ? 'bg-rose-500' : 'bg-amber-400';
}

function ifStatusLabel(i: NetworkInterface): string {
  if (i.adminStatus !== 'up') return 'Disabled (admin down)';
  if (i.operStatus === 'up') return 'Up';
  if (i.operStatus === 'lowerLayerDown') return 'Down (lower layer)';
  if (i.operStatus === 'notPresent') return 'Not present';
  return i.operStatus[0]!.toUpperCase() + i.operStatus.slice(1);
}

function InterfacesCard({ device: d, canWrite, onOpen }: { device: NetworkDeviceDetail; canWrite: boolean; onOpen: (i: NetworkInterface) => void }) {
  const [filter, setFilter] = useState<IfFilter>('all');
  const [sort, setSort] = useState<IfSort>('index');
  const [find, setFind] = useState('');
  const alerting = useInterfaceAlerting(d.id);
  const counts = {
    all: d.interfaces.length,
    up: d.interfaces.filter((i) => i.adminStatus === 'up' && i.operStatus === 'up').length,
    down: d.interfaces.filter(isIfDown).length,
    disabled: d.interfaces.filter((i) => i.adminStatus !== 'up').length,
  };
  const needle = find.trim().toLowerCase();
  const rows = d.interfaces
    .filter((i) => {
      if (filter === 'up' && !(i.adminStatus === 'up' && i.operStatus === 'up')) return false;
      if (filter === 'down' && !isIfDown(i)) return false;
      if (filter === 'disabled' && i.adminStatus === 'up') return false;
      return !needle || [i.name, i.alias, i.descr, String(i.ifIndex)].some((s) => s.toLowerCase().includes(needle));
    })
    .sort((a, b) => {
      if (sort === 'traffic') return (b.inBps ?? 0) + (b.outBps ?? 0) - ((a.inBps ?? 0) + (a.outBps ?? 0));
      if (sort === 'errors') return (b.inErrors ?? 0) + (b.outErrors ?? 0) + (b.inDiscards ?? 0) - ((a.inErrors ?? 0) + (a.outErrors ?? 0) + (a.inDiscards ?? 0));
      return a.ifIndex - b.ifIndex;
    });

  return (
    <SectionCard
      title="Interfaces"
      icon={<Cable />}
      description="Rates are per second over the last poll interval; utilisation is relative to the interface speed."
      bodyClassName="p-0"
    >
      {d.interfaces.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
          <SearchInput value={find} onChange={setFind} placeholder="Filter interfaces…" className="sm:w-52" />
          <SegmentedControl
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All', count: counts.all },
              { value: 'up', label: 'Up', count: counts.up },
              { value: 'down', label: 'Down', count: counts.down },
              { value: 'disabled', label: 'Disabled', count: counts.disabled },
            ]}
          />
          <Select
            inputSize="sm"
            aria-label="Sort interfaces"
            value={sort}
            onChange={(e) => setSort(e.target.value as IfSort)}
            options={[
              { value: 'index', label: 'Interface order' },
              { value: 'traffic', label: 'Most traffic' },
              { value: 'errors', label: 'Most errors' },
            ]}
            className="ml-auto w-40"
          />
        </div>
      )}
      {d.interfaces.length === 0 ? (
        <EmptyState compact icon={<Cable />} title="No interfaces yet" description={d.status === 'pending' ? 'They appear after the first poll.' : 'The agent did not return an interface table.'} />
      ) : rows.length === 0 ? (
        <EmptyState compact icon={<Cable />} title="No interfaces match" />
      ) : (
        <Table>
          <THead>
            <TH>Interface</TH>
            <TH>Speed</TH>
            <TH>In</TH>
            <TH>Out</TH>
            <TH className="text-right">Errors</TH>
            <TH priority={3} className="text-right">Discards</TH>
            <TH priority={2}>Changed</TH>
            <TH className="text-right" title="Page when this interface goes down">
              Alerts
            </TH>
          </THead>
          <tbody>
            {rows.map((i) => {
              const errs = (i.inErrors ?? 0) + (i.outErrors ?? 0);
              const disc = (i.inDiscards ?? 0) + (i.outDiscards ?? 0);
              return (
                <TR key={i.ifIndex} onClick={() => onOpen(i)}>
                  <TD>
                    <div className="flex items-center gap-2.5">
                      <span title={ifStatusLabel(i)}>
                        <Dot className={ifStatusDot(i)} pulse={isIfDown(i) && i.alerting} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-zinc-100">{i.name || `if${i.ifIndex}`}</span>
                          {isIfDown(i) && <Badge tone={i.alerting ? 'rose' : 'amber'}>{ifStatusLabel(i)}</Badge>}
                          {i.adminStatus !== 'up' && <Badge tone="slate">Disabled</Badge>}
                        </div>
                        <div className="max-w-72 truncate text-[11px] text-zinc-500">{i.alias || (i.descr !== i.name ? i.descr : '') || `ifIndex ${i.ifIndex}`}</div>
                      </div>
                    </div>
                  </TD>
                  <TD className="tabular text-xs text-zinc-300">{formatSpeed(i.speedBps)}</TD>
                  <TD>
                    <RateCell bps={i.inBps} util={i.inUtilization} />
                  </TD>
                  <TD>
                    <RateCell bps={i.outBps} util={i.outUtilization} />
                  </TD>
                  <TD className={clsx('tabular text-right text-xs', errs > 0 ? 'text-rose-300' : 'text-zinc-500')}>{i.inErrors === null && i.outErrors === null ? '—' : perSecond(errs)}</TD>
                  <TD priority={3} className={clsx('tabular text-right text-xs', disc > 0 ? 'text-amber-300' : 'text-zinc-500')}>{i.inDiscards === null && i.outDiscards === null ? '—' : perSecond(disc)}</TD>
                  <TD priority={2} className="text-xs text-zinc-400">
                    <RelativeTime value={i.lastChangeAt} />
                  </TD>
                  <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-end">
                      <Toggle
                        size="sm"
                        ariaLabel="Page when this interface goes down"
                        checked={i.alerting}
                        disabled={!canWrite || alerting.isPending}
                        onChange={(v) => alerting.mutate({ ifIndex: i.ifIndex, alerting: v })}
                      />
                    </div>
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

function RateCell({ bps, util }: { bps: number | null; util: number | null }) {
  if (bps === null) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <div className="w-28">
      <div className="tabular flex items-baseline justify-between gap-2 text-xs">
        <span className="text-zinc-200">{formatBps(bps)}</span>
        {util !== null && <span className="text-[10px] text-zinc-500">{pct(util)}</span>}
      </div>
      {util !== null && <ShareBar value={util / 100} tone={utilTone(util)} className="mt-1" />}
    </div>
  );
}

// ---------------------------------------------------------------- side cards

function DetailsCard({ device: d }: { device: NetworkDeviceDetail }) {
  const services = useServices();
  const profiles = useDeviceProfiles();
  const service = services.data?.find((s) => s.id === d.serviceId);
  const profile = profiles.data?.find((p) => p.id === d.profile);
  return (
    <SectionCard title="Details" icon={<Router />}>
      <DescriptionList
        items={[
          [
            'Address',
            <span className="inline-flex items-center gap-1.5 font-mono text-xs">
              {d.host}:{d.port}
              <CopyButton text={d.host} size="xs" />
            </span>,
          ],
          ['SNMP', `v${d.version} · ${d.profile === 'auto' ? 'auto-detected profile' : (profile?.name ?? d.profile)}`],
          d.sysName && ['System name', d.sysName],
          d.sysDescr && ['Description', <span className="line-clamp-3 text-xs text-zinc-300" title={d.sysDescr}>{d.sysDescr}</span>],
          d.sysObjectId && ['Object ID', <span className="font-mono text-xs">{d.sysObjectId}</span>],
          d.sysLocation && ['Location', d.sysLocation],
          d.sysContact && ['Contact', d.sysContact],
          ['Polling', `Every ${formatDuration(d.intervalSeconds)} · ${formatMs(d.timeoutMs)} timeout · ${d.retries} ${d.retries === 1 ? 'retry' : 'retries'}`],
          [
            'Paging',
            d.serviceId ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Link to={`/services/${d.serviceId}`} className="text-accent-300 hover:text-accent-200">
                  {service?.name ?? 'Service'}
                </Link>
                <SeverityBadge severity={d.severity as Severity} />
                {!d.alertInterfaces && <span className="text-xs text-zinc-500">device only</span>}
              </span>
            ) : (
              <span className="text-zinc-500">Not paged</span>
            ),
          ],
          Object.keys(d.tags).length > 0 && [
            'Tags',
            <span className="flex flex-wrap gap-1">
              {Object.entries(d.tags).map(([k, v]) => (
                <Badge key={k} tone="neutral">
                  {k}:{v}
                </Badge>
              ))}
            </span>,
          ],
          ['Added', formatDateTime(d.createdAt, { year: 'numeric' })],
        ]}
      />
    </SectionCard>
  );
}

function FlowsCard({ device: d }: { device: NetworkDeviceDetail }) {
  const rangeQuery = useRangeQuery();
  if (!d.exporter) {
    return (
      <SectionCard title="Flows" icon={<Waves />}>
        <p className="text-xs leading-relaxed text-zinc-400">
          Export NetFlow, IPFIX or sFlow from this device to Opsvorn to see which conversations fill its links.
        </p>
        <Link to="/network/settings" className="mt-2 inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
          Collector ports <ArrowRight className="size-3" />
        </Link>
      </SectionCard>
    );
  }
  return (
    <SectionCard title="Flows" icon={<Waves />}>
      <p className="text-xs leading-relaxed text-zinc-400">
        This device exports {d.exporter.formats.map((f) => FLOW_FORMAT_LABELS[f]).join(' and ')} from {d.exporter.ip}.
      </p>
      <Link
        to={flowsHref({ exporter: d.exporter.ip }, { groupBy: 'conversation', range: rangeQuery })}
        className="mt-2 inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200"
      >
        Conversations through this device <ArrowRight className="size-3" />
      </Link>
    </SectionCard>
  );
}

function TrapsCard({ device: d }: { device: NetworkDeviceDetail }) {
  return (
    <SectionCard
      title="Recent traps"
      icon={<Siren />}
      bodyClassName="p-0"
      actions={
        <Link to={`/network/traps?deviceId=${encodeURIComponent(d.id)}&t=7d`} className="text-xs text-accent-300 hover:text-accent-200">
          All traps
        </Link>
      }
    >
      {d.recentTraps.length === 0 ? (
        <p className="px-4 py-3 text-xs text-zinc-500">No traps received from this device.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {d.recentTraps.slice(0, 8).map((t) => (
            <li key={t.id}>
              <Link
                to={`/network/traps?trap=${t.id}&deviceId=${encodeURIComponent(d.id)}&t=7d`}
                state={{ trap: t }}
                className="block px-4 py-2 transition-colors hover:bg-zinc-800/40"
              >
                <div className="flex items-center gap-2">
                  <TrapSeverityBadge severity={t.severity} />
                  <span className="truncate text-[13px] text-zinc-100">{t.trapName}</span>
                  <RelativeTime value={t.receivedAt} className="ml-auto shrink-0 text-[11px] text-zinc-500" />
                </div>
                {t.summary && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{t.summary}</div>}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- interface drawer

function InterfaceDrawer({
  device: d,
  iface: i,
  range,
  canWrite,
  onClose,
}: {
  device: NetworkDeviceDetail;
  iface: NetworkInterface | null;
  range: TimeRangeState;
  canWrite: boolean;
  onClose: () => void;
}) {
  const alerting = useInterfaceAlerting(d.id);
  const tags = i ? tagFilter({ device: d.name, if_index: String(i.ifIndex) }) : '';
  const charts = useMemo<Record<string, NetChartQuery[]>>(
    () => ({
      traffic: [
        { name: 'a', query: `avg:snmp.interface.in_bps${tags}`, label: 'In', color: IN_COLOR },
        { name: 'b', query: `avg:snmp.interface.out_bps${tags}`, label: 'Out', color: OUT_COLOR },
      ],
      util: [
        { name: 'a', query: `avg:snmp.interface.in_utilization${tags}`, label: 'In', color: IN_COLOR },
        { name: 'b', query: `avg:snmp.interface.out_utilization${tags}`, label: 'Out', color: OUT_COLOR },
      ],
      errors: [
        { name: 'a', query: `avg:snmp.interface.in_errors${tags}`, label: 'In errors', color: '#f43f5e' },
        { name: 'b', query: `avg:snmp.interface.out_errors${tags}`, label: 'Out errors', color: '#fb7185' },
        { name: 'c', query: `avg:snmp.interface.in_discards${tags}`, label: 'In discards', color: '#f59e0b' },
        { name: 'd', query: `avg:snmp.interface.out_discards${tags}`, label: 'Out discards', color: '#fbbf24' },
      ],
      status: [{ name: 'a', query: `min:snmp.interface.status${tags}`, label: 'Up', color: '#34d399' }],
    }),
    [tags],
  );
  if (!i) return null;
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <Dot className={ifStatusDot(i)} />
          {i.name || `if${i.ifIndex}`}
          {i.alias && <span className="font-normal text-zinc-400">{i.alias}</span>}
        </span>
      }
      description={`${d.name} · ifIndex ${i.ifIndex} · ${ifStatusLabel(i)}`}
    >
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <MiniStat label="In" value={formatBps(i.inBps)} sub={i.inUtilization !== null ? `${pct(i.inUtilization)} of ${formatSpeed(i.speedBps)}` : undefined} icon={<ArrowDown className="text-sky-400" />} />
          <MiniStat label="Out" value={formatBps(i.outBps)} sub={i.outUtilization !== null ? `${pct(i.outUtilization)} of ${formatSpeed(i.speedBps)}` : undefined} icon={<ArrowUp className="text-violet-400" />} />
          <MiniStat label="Errors" value={i.inErrors === null && i.outErrors === null ? '—' : perSecond((i.inErrors ?? 0) + (i.outErrors ?? 0))} />
          <MiniStat label="Discards" value={i.inDiscards === null && i.outDiscards === null ? '—' : perSecond((i.inDiscards ?? 0) + (i.outDiscards ?? 0))} />
        </div>
        <ChartBlock title="Traffic">
          <MetricChart queries={charts.traffic!} range={range} format={formatBps} type="area" height={170} syncId="net-if" />
        </ChartBlock>
        {i.speedBps ? (
          <ChartBlock title="Utilisation">
            <MetricChart queries={charts.util!} range={range} format={pct} yMax={100} height={150} syncId="net-if" thresholds={[{ value: 90, label: '90%', color: '#f43f5e' }]} />
          </ChartBlock>
        ) : null}
        <ChartBlock title="Errors and discards">
          <MetricChart queries={charts.errors!} range={range} format={perSecond} height={150} syncId="net-if" />
        </ChartBlock>
        <ChartBlock title="Operational status">
          <MetricChart queries={charts.status!} range={range} format={(v) => (v >= 1 ? 'up' : v <= 0 ? 'down' : v.toFixed(2))} type="area" height={90} yMax={1} syncId="net-if" />
        </ChartBlock>
        <DescriptionList
          items={[
            ['Description', i.descr || '—'],
            ['Speed', formatSpeed(i.speedBps)],
            ['Admin / oper', `${i.adminStatus} / ${i.operStatus}`],
            i.mac && ['MAC', <span className="font-mono text-xs">{i.mac}</span>],
            i.mtu !== null && ['MTU', String(i.mtu)],
            i.type !== null && ['ifType', String(i.type)],
            ['Last change', i.lastChangeAt ? <RelativeTime value={i.lastChangeAt} /> : '—'],
          ]}
        />
        <div className="rounded-lg border border-zinc-800 p-3">
          <Toggle
            checked={i.alerting}
            disabled={!canWrite || alerting.isPending}
            onChange={(v) => alerting.mutate({ ifIndex: i.ifIndex, alerting: v })}
            label="Alert when this interface goes down"
            description={
              d.serviceId
                ? d.alertInterfaces
                  ? 'Opens an alert on the device service while the interface is down but administratively up.'
                  : 'Interface alerts are off for the whole device; edit the device to turn them on.'
                : 'The device has no service to page; edit the device to pick one.'
            }
          />
        </div>
      </div>
    </Drawer>
  );
}

function MiniStat({ label, value, sub, icon }: { label: string; value: string; sub?: string; icon?: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5">
      <Label className="flex items-center gap-1 [&_svg]:size-3">
        {icon}
        {label}
      </Label>
      <div className="tabular mt-1 text-sm font-semibold text-zinc-100">{value}</div>
      {sub && <div className="tabular text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

function ChartBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="px-2 pt-2.5 pb-1.5">
      <Label className="px-2">{title}</Label>
      {children}
    </Card>
  );
}
