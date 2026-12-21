import { clsx } from 'clsx';
import { Cpu, HeartPulse, LineChart, Microchip, Sparkles, Trash2, TriangleAlert } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { GpuDevice, GpuDeviceDetail } from '@shared/gpu';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { deviceHref, gpuApi, useGpuDevice } from './api';
import { GpuChart, tagFilter } from './charts';
import { celsius, EngineBadge, EventTable, GpuNav, gpuName, HealthBadge, hours, MemBar, money, pct, rate, UtilBar, watts } from './parts';

const COLORS = { util: '#818cf8', sm: '#34d399', tensor: '#f472b6', mem: '#38bdf8', temp: '#fb923c', power: '#fbbf24' };

export default function DevicePage() {
  const key = useParams()['*'] ?? '';
  const detail = useGpuDevice(key);
  const d = detail.data?.device;
  useDocumentTitle(d ? `${d.host} ${gpuName(d)}` : 'GPU');
  if (detail.isLoading) return <LoadingState />;
  if (detail.error) {
    if (detail.error instanceof ApiError && detail.error.status === 404)
      return (
        <>
          <PageHeader back={{ to: '/gpu/fleet', label: 'Fleet' }} title="GPU not found" />
          <EmptyState icon={<Microchip />} title="This GPU is not in the inventory" description="It may have been removed, or its UUID changed after a replacement." />
        </>
      );
    return <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  }
  if (!detail.data) return null;
  return <DeviceBody data={detail.data} />;
}

function DeviceBody({ data }: { data: GpuDeviceDetail }) {
  const { device: d, processes, events, migDevices, serving, usage } = data;
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const range = useTimeRange('6h');
  const s = d.state;
  const memTotal = s.memTotalBytes ?? d.memoryTotalBytes;
  const remove = useAction(() => gpuApi.deleteDevice(d.uuid), {
    // Not the device query itself: refetching it would 404 before the page unmounts.
    invalidate: [['gpu', 'overview'], ['gpu', 'devices'], ['gpu', 'heatmap'], ['gpu', 'jobs']],
    success: 'GPU removed from the inventory',
    onSuccess: () => navigate('/gpu/fleet'),
  });
  const queries = useMemo(() => {
    const t = tagFilter({ gpu_uuid: d.uuid });
    return {
      util: [
        { name: 'a', query: `avg:gpu.utilization${t}`, label: 'GPU utilization', color: COLORS.util },
        { name: 'b', query: `avg:gpu.sm_active${t}`, label: 'SM active', color: COLORS.sm },
        { name: 'c', query: `avg:gpu.tensor_active${t}`, label: 'Tensor active', color: COLORS.tensor },
      ],
      mem: [{ name: 'a', query: `max:gpu.memory.used${t}`, label: 'Memory used', color: COLORS.mem }],
      temp: [{ name: 'a', query: `max:gpu.temperature${t}`, label: 'Temperature', color: COLORS.temp }],
      power: [{ name: 'a', query: `avg:gpu.power.draw${t}`, label: 'Power draw', color: COLORS.power }],
    };
  }, [d.uuid]);
  const openEvents = events.filter((e) => e.status === 'open');
  const metricsHref = `/metrics?${new URLSearchParams({ q: `avg:gpu.utilization${tagFilter({ gpu_uuid: d.uuid })}` })}`;

  return (
    <>
      <PageHeader
        back={{ to: '/gpu/fleet', label: 'Fleet' }}
        icon={<Microchip />}
        title={
          <>
            {d.host} <span className="text-zinc-500">·</span> {gpuName(d)}
          </>
        }
        description={
          <>
            {d.modelLabel} <span className="font-mono text-[11px] text-zinc-600">{d.uuid}</span>
          </>
        }
        meta={
          <>
            <HealthBadge health={d.health} stale={d.stale} />
            {!d.stale && (d.allocated ? <Badge tone={d.idle ? 'amber' : 'accent'}>{d.idle ? 'Allocated · idle' : 'Allocated'}</Badge> : <Badge tone="neutral">Unallocated</Badge>)}
            {d.migProfile && <Badge tone="violet">MIG {d.migProfile}</Badge>}
            {d.sources.map((src) => (
              <Badge key={src} tone="slate">
                {src === 'dcgm' ? 'DCGM' : src}
              </Badge>
            ))}
            <span>
              Last sample <RelativeTime value={d.lastSeenAt} />
            </span>
          </>
        }
        actions={
          <>
            <TimeRangePicker value={range} />
            <ButtonLink to={metricsHref} size="sm" variant="secondary" icon={<LineChart className="size-3.5" />}>
              Metrics
            </ButtonLink>
            {isAdmin && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Trash2 className="size-3.5" />}
                loading={remove.isPending}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: 'Remove this GPU?',
                    message: 'Its inventory entry, processes and health events are deleted. It reappears if it reports again.',
                    confirmLabel: 'Remove',
                    danger: true,
                  });
                  if (ok) remove.mutate();
                }}
              >
                Remove
              </Button>
            )}
          </>
        }
      />
      <GpuNav />

      {(d.warnings.length > 0 || openEvents.length > 0) && (
        <div className="mb-5 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 text-[13px]">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-300" />
          <div className="space-y-1 text-zinc-200">
            {openEvents.map((e) => (
              <div key={e.id}>
                <span className="font-medium">{e.title}</span>
                <span className="text-zinc-400"> — {e.detail}</span>
              </div>
            ))}
            {d.warnings.map((w) => (
              <div key={w} className="text-zinc-300">
                {w}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Utilization" value={pct(s.util)} sub={`memory copy ${pct(s.memCopyUtil)}`} tone={d.idle ? 'amber' : 'neutral'} />
        <Stat label="SM active" value={pct(s.smActive)} sub={`occupancy ${pct(s.smOccupancy)} · tensor ${pct(s.tensorActive)}`} />
        <Stat label="Memory" value={formatBytes(s.memUsedBytes)} sub={memTotal ? `of ${formatBytes(memTotal)} (${pct(s.memUsedBytes ? (100 * s.memUsedBytes) / memTotal : 0)})` : undefined} />
        <Stat label="Temperature" value={celsius(s.temp)} sub={s.pstate ? `performance state ${s.pstate}` : undefined} tone={(s.temp ?? 0) >= 85 ? 'rose' : 'neutral'} />
        <Stat label="Power" value={watts(s.powerW)} sub={s.powerLimitW ? `limit ${watts(s.powerLimitW)}` : undefined} />
        <Stat label="Cost" value={`${money(d.hourlyPrice)}/h`} sub={`${money(usage.idleCostUsd)} idle in 24h`} tone={usage.idleCostUsd > 0 ? 'amber' : 'neutral'} />
      </div>

      <div className="mb-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <GpuChart syncId="gpu-device" title="Utilization, SM and tensor activity" queries={queries.util} range={range} format={(v) => `${Math.round(v)}%`} yMax={100} />
        <GpuChart
          syncId="gpu-device"
          title="Memory used"
          queries={queries.mem}
          range={range}
          format={formatBytes}
          thresholds={memTotal ? [{ value: memTotal, label: 'Total', color: '#f43f5e', extendDomain: true }] : undefined}
        />
        <GpuChart syncId="gpu-device" title="Temperature" queries={queries.temp} range={range} format={(v) => `${Math.round(v)} °C`} thresholds={[{ value: 85, label: '85 °C', color: '#f43f5e' }]} />
        <GpuChart
          syncId="gpu-device"
          title="Power draw"
          queries={queries.power}
          range={range}
          format={(v) => `${Math.round(v)} W`}
          thresholds={s.powerLimitW ? [{ value: s.powerLimitW, label: 'Limit', color: '#a1a1aa', extendDomain: true }] : undefined}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-5">
          <SectionCard title="Health events" description="XID, ECC, row remapping and lost-GPU events for this GPU." icon={<HeartPulse />} bodyClassName="">
            <EventTable events={events} showGpu={false} />
          </SectionCard>
          <SectionCard title="Processes" description="From the nvidia-smi apps intake." icon={<Cpu />} bodyClassName="">
            {processes.length ? (
              <Table>
                <THead>
                  <TH>PID</TH>
                  <TH>Process</TH>
                  <TH className="text-right">GPU memory</TH>
                  <TH>Seen</TH>
                </THead>
                <tbody>
                  {processes.map((p) => (
                    <TR key={p.pid}>
                      <TD className="tabular font-mono text-xs text-zinc-300">{p.pid}</TD>
                      <TD className="max-w-80 truncate font-mono text-xs text-zinc-100" title={p.name}>
                        {p.name}
                      </TD>
                      <TD className="tabular text-right text-zinc-300">{formatBytes(p.usedMemoryBytes)}</TD>
                      <TD className="text-xs text-zinc-500">
                        <RelativeTime value={p.seenAt} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <EmptyState compact icon={<Cpu />} title="No processes reported" description="Post nvidia-smi --query-compute-apps output to see them." />
            )}
          </SectionCard>
          {serving.length > 0 && (
            <SectionCard title="Models served on this GPU" icon={<Sparkles />} bodyClassName="">
              <Table>
                <THead>
                  <TH>Model</TH>
                  <TH className="text-right">Requests</TH>
                  <TH className="text-right">TTFT p95</TH>
                  <TH>KV cache</TH>
                </THead>
                <tbody>
                  {serving.map((m) => (
                    <TR key={m.key}>
                      <TD>
                        <div className="flex items-center gap-2">
                          <EngineBadge engine={m.engine} />
                          <Link to="/gpu/serving" className="text-zinc-100 hover:text-accent-200">
                            {m.model}
                          </Link>
                        </div>
                      </TD>
                      <TD className="tabular text-right text-zinc-300">{rate(m.stats.requestRate)}</TD>
                      <TD className={clsx('tabular text-right', m.breach ? 'text-rose-300' : 'text-zinc-300')}>{m.stats.ttftP95Ms ? `${Math.round(m.stats.ttftP95Ms)} ms` : '—'}</TD>
                      <TD>
                        <UtilBar value={m.stats.kvCachePct} width="w-14" />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </SectionCard>
          )}
          {migDevices.length > 0 && (
            <SectionCard title={d.migParent ? 'Other MIG instances on this GPU' : 'MIG instances'} icon={<Microchip />} bodyClassName="">
              <MigTable devices={migDevices} />
            </SectionCard>
          )}
        </div>
        <div className="min-w-0 space-y-5">
          <SectionCard title="Last 24 hours">
            <DescriptionList
              items={[
                ['GPU hours', hours(usage.gpuHours)],
                ['Allocated', hours(usage.allocatedHours)],
                ['Idle while allocated', <span className={usage.idleHours ? 'text-amber-300' : undefined}>{hours(usage.idleHours)}</span>],
                ['Underused', hours(usage.underusedHours)],
                ['Avg utilization', pct(usage.avgUtil, 1)],
                ['Avg SM active', pct(usage.avgSmActive, 1)],
                ['Cost', money(usage.costUsd)],
                ['Idle cost', <span className={usage.idleCostUsd ? 'text-amber-300' : undefined}>{money(usage.idleCostUsd)}</span>],
              ]}
            />
          </SectionCard>
          <SectionCard title="Details">
            <DescriptionList items={detailItems(d)} />
          </SectionCard>
        </div>
      </div>
    </>
  );
}

function detailItems(d: GpuDevice) {
  const s = d.state;
  const mono = (v: string | null | undefined) => (v ? <span className="font-mono text-xs break-all text-zinc-300">{v}</span> : null);
  const items: Array<[string, ReactNode] | false> = [
    ['UUID', mono(d.uuid)],
    ['Model', `${d.modelLabel}${d.name && d.name !== d.modelLabel ? ` (${d.name})` : ''}`],
    !!d.pciBusId && ['PCI bus', mono(d.pciBusId)],
    !!d.driverVersion && ['Driver', `${d.driverVersion}${d.cudaVersion ? ` · CUDA ${d.cudaVersion}` : ''}`],
    !!d.migParent && ['MIG parent', <Link to={deviceHref(d.migParent)} className="font-mono text-xs text-accent-300 hover:text-accent-200">{d.migParent}</Link>],
    !!d.pod && ['Pod', `${d.namespace ? `${d.namespace}/` : ''}${d.pod}${d.container ? ` (${d.container})` : ''}`],
    !!d.workload && ['Workload', d.workload],
    !!d.team && ['Team', d.team],
    !!d.job && ['Training job', <Link to={`/gpu/jobs?job=${encodeURIComponent(d.job)}`} className="text-accent-300 hover:text-accent-200">{d.job}</Link>],
    !!d.cluster && ['Cluster', d.cluster],
    !!d.nodePool && ['Node pool', d.nodePool],
    !!d.instanceType && ['Instance type', d.instanceType],
    ['Clocks', s.smClockMhz ? `SM ${Math.round(s.smClockMhz)} MHz · memory ${s.memClockMhz ? Math.round(s.memClockMhz) : '—'} MHz` : '—'],
    !!s.throttle?.length && ['Throttling', <span className="text-amber-300">{s.throttle.join(', ')}</span>],
    ['ECC (uncorrectable)', s.eccDbeVolatile === undefined || s.eccDbeVolatile === null ? '—' : String(s.eccDbeVolatile)],
    s.retiredPages !== undefined && s.retiredPages !== null && ['Retired pages', `${s.retiredPages}${s.retiredPending ? ' (pending reload)' : ''}`],
    !!s.rowRemapFailure && ['Row remapping', <span className="text-rose-300">Failed</span>],
    d.lastXid !== null && ['Last XID', `${d.lastXid}${d.lastXidAt ? ` · ${formatDateTime(d.lastXidAt)}` : ''}`],
    (s.pcieTxBps !== undefined && s.pcieTxBps !== null) && ['PCIe', `${formatBytes(s.pcieTxBps)}/s tx · ${formatBytes(s.pcieRxBps)}/s rx`],
    (s.nvlinkTxBps !== undefined && s.nvlinkTxBps !== null) && ['NVLink', `${formatBytes(s.nvlinkTxBps)}/s tx · ${formatBytes(s.nvlinkRxBps)}/s rx`],
    ['Price', d.hourlyPrice === null ? '—' : `${money(d.hourlyPrice)} per hour`],
    ['First seen', formatDateTime(d.firstSeenAt)],
    ...Object.entries(d.labels)
      .slice(0, 12)
      .map(([k, v]): [string, ReactNode] => [k, <span className="text-xs break-all text-zinc-300">{v}</span>]),
  ];
  return items;
}

function MigTable({ devices }: { devices: GpuDevice[] }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Instance</TH>
        <TH>Utilization</TH>
        <TH>Memory</TH>
        <TH>Pod</TH>
      </THead>
      <tbody>
        {devices.map((m) => (
          <TR key={m.uuid} onClick={() => navigate(deviceHref(m.uuid))}>
            <TD className="text-zinc-100">{m.migProfile ?? gpuName(m)}</TD>
            <TD>
              <UtilBar value={m.state.util ?? m.state.smActive} />
            </TD>
            <TD>
              <MemBar used={m.state.memUsedBytes} total={m.state.memTotalBytes ?? m.memoryTotalBytes} />
            </TD>
            <TD className="text-zinc-300">{m.pod ?? '—'}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
