// Building blocks shared by the GPU monitoring pages.
import { clsx } from 'clsx';
import { CircleCheck, CircleX, Microchip, TriangleAlert, Unplug } from 'lucide-react';
import { Fragment, useMemo, type ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router';
import type { GpuDevice, GpuHealth, GpuHealthEvent, GpuHeatmap, GpuHeatmapMetric, GpuServingEngine, GpuSeverity } from '@shared/gpu';
import { EmptyState, RelativeTime, SectionNav, TD, TH, THead, TR, Table } from '../../components/data';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatTime } from '../../lib/format';
import { deviceHref, useResolveGpuEvent } from './api';

// ---------------------------------------------------------------- navigation

const NAV = [
  { to: '/gpu', label: 'Overview', end: true },
  { to: '/gpu/fleet', label: 'Fleet', end: false },
  { to: '/gpu/serving', label: 'Inference serving', end: false },
  { to: '/gpu/jobs', label: 'Training jobs', end: false },
  { to: '/gpu/cost', label: 'Cost & waste', end: false },
  { to: '/gpu/settings', label: 'Settings', end: false },
];

export function GpuNav() {
  return (
    <SectionNav label="GPU monitoring">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
    </SectionNav>
  );
}

export const GPU_ICON = <Microchip />;
export const GPU_DESCRIPTION =
  'GPU fleets and AI infrastructure: DCGM and nvidia-smi metrics, XID and ECC health, idle cost per team, inference serving and training jobs.';

// ---------------------------------------------------------------- formatting

/** Currency amounts: $0.42, $9.90, $1,900, $12.3K. */
export function money(v: number | null | undefined, currency = 'USD', opts: { compact?: boolean } = {}): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  try {
    if (opts.compact && abs >= 10_000) return new Intl.NumberFormat('en-US', { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 }).format(v);
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: abs >= 1000 ? 0 : 2, minimumFractionDigits: abs >= 1000 ? 0 : 2 }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency}`;
  }
}

export const pct = (v: number | null | undefined, digits = 0) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(digits)}%`);
export const hours = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v >= 100 ? `${Math.round(v).toLocaleString()} h` : `${v.toFixed(1)} h`);
export const watts = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v)} W`);
export const celsius = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v)} °C`);
export const rate = (v: number | null | undefined, unit = '/s') =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v >= 100 ? Math.round(v).toLocaleString() : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${unit}`;

export function gpuName(d: Pick<GpuDevice, 'index' | 'migProfile' | 'uuid'>): string {
  if (d.index === null) return d.uuid.length > 18 ? `${d.uuid.slice(0, 16)}…` : d.uuid;
  return `GPU ${d.index}${d.migProfile ? ` · MIG ${d.migProfile}` : ''}`;
}

// ---------------------------------------------------------------- health

export const HEALTH_META: Record<GpuHealth, { label: string; tone: BadgeTone; icon: ReactNode; dot: string }> = {
  ok: { label: 'Healthy', tone: 'emerald', icon: <CircleCheck />, dot: 'bg-emerald-400' },
  warning: { label: 'Warning', tone: 'amber', icon: <TriangleAlert />, dot: 'bg-amber-400' },
  critical: { label: 'Critical', tone: 'rose', icon: <CircleX />, dot: 'bg-rose-500' },
  lost: { label: 'Lost', tone: 'rose', icon: <Unplug />, dot: 'bg-rose-500' },
};

export function HealthBadge({ health, stale }: { health: GpuHealth; stale?: boolean }) {
  const meta = HEALTH_META[health] ?? HEALTH_META.ok;
  return (
    <span className="inline-flex items-center gap-1">
      <Badge tone={meta.tone} icon={meta.icon}>
        {meta.label}
      </Badge>
      {stale && health !== 'lost' && (
        <Badge tone="slate" title="No sample for more than 10 minutes">
          Stale
        </Badge>
      )}
    </span>
  );
}

export const SEVERITY_TONE: Record<GpuSeverity, BadgeTone> = { critical: 'rose', warning: 'amber', info: 'sky' };

export function SeverityTag({ severity }: { severity: GpuSeverity }) {
  return (
    <Badge tone={SEVERITY_TONE[severity] ?? 'neutral'} className="capitalize">
      {severity}
    </Badge>
  );
}

export const ENGINE_META: Record<GpuServingEngine, { label: string; tone: BadgeTone }> = {
  vllm: { label: 'vLLM', tone: 'violet' },
  tgi: { label: 'TGI', tone: 'amber' },
  triton: { label: 'Triton', tone: 'emerald' },
};

export function EngineBadge({ engine }: { engine: GpuServingEngine }) {
  const meta = ENGINE_META[engine] ?? { label: engine, tone: 'neutral' as BadgeTone };
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

// ---------------------------------------------------------------- bars

/** A utilization bar: red-ish when idle, amber when saturated, accent otherwise. */
export function UtilBar({ value, idleBelow, className, width = 'w-14' }: { value: number | null | undefined; idleBelow?: number; className?: string; width?: string }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return <span className="text-zinc-600">—</span>;
  const v = Math.max(0, Math.min(100, value));
  const tone = idleBelow !== undefined && v < idleBelow ? 'bg-rose-400/80' : v >= 95 ? 'bg-amber-400/90' : 'bg-accent-400/90';
  return (
    <span className={clsx('inline-flex items-center gap-2', className)}>
      <span className={clsx('relative h-1.5 overflow-hidden rounded-full bg-zinc-800', width)}>
        <span className={clsx('absolute inset-y-0 left-0 rounded-full', tone)} style={{ width: `${Math.max(v, 1.5)}%` }} />
      </span>
      <span className="tabular w-9 text-right text-xs text-zinc-300">{Math.round(v)}%</span>
    </span>
  );
}

export function MemBar({ used, total }: { used: number | null | undefined; total: number | null | undefined }) {
  if (!used && used !== 0) return <span className="text-zinc-600">—</span>;
  const p = total ? Math.min(100, (100 * used) / total) : null;
  const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b >= 100 * 1024 ** 3 ? 0 : 1)}`;
  return (
    <span className="inline-flex items-center gap-2" title={p !== null ? `${p.toFixed(1)}% of memory used` : undefined}>
      {p !== null && (
        <span className="relative h-1.5 w-14 overflow-hidden rounded-full bg-zinc-800">
          <span className={clsx('absolute inset-y-0 left-0 rounded-full', p >= 95 ? 'bg-rose-400' : p >= 85 ? 'bg-amber-400' : 'bg-sky-400/80')} style={{ width: `${Math.max(p, 1.5)}%` }} />
        </span>
      )}
      <span className="tabular text-xs whitespace-nowrap text-zinc-300">
        {gb(used)}
        {total ? <span className="text-zinc-500"> / {gb(total)} GB</span> : ' GB'}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------- heatmap

const STOPS: Array<[number, [number, number, number]]> = [
  [0, [49, 46, 129]],
  [0.3, [8, 145, 178]],
  [0.6, [16, 185, 129]],
  [0.85, [234, 179, 8]],
  [1, [249, 115, 22]],
];

export function heatColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    const [t1, c1] = STOPS[i];
    const [t0, c0] = STOPS[i - 1];
    if (x <= t1) {
      const f = (x - t0) / (t1 - t0 || 1);
      const c = c0.map((v, k) => Math.round(v + (c1[k] - v) * f));
      return `rgb(${c[0]} ${c[1]} ${c[2]})`;
    }
  }
  return 'rgb(249 115 22)';
}

export const HEATMAP_METRICS: Array<{ value: GpuHeatmapMetric; label: string }> = [
  { value: 'util', label: 'Utilization' },
  { value: 'sm', label: 'SM active' },
  { value: 'mem', label: 'Memory' },
  { value: 'power', label: 'Power' },
  { value: 'temp', label: 'Temperature' },
];

function heatDomain(map: GpuHeatmap): { min: number; max: number; format: (v: number) => string } {
  if (map.metric === 'temp') return { min: 30, max: 90, format: (v) => `${Math.round(v)} °C` };
  if (map.metric === 'power') {
    let max = 100;
    for (const r of map.rows) for (const v of r.values) if (v !== null && v > max) max = v;
    return { min: 0, max: Math.ceil(max / 50) * 50, format: (v) => `${Math.round(v)} W` };
  }
  return { min: 0, max: 100, format: (v) => `${v.toFixed(v < 10 ? 1 : 0)}%` };
}

/** GPUs as rows, time buckets as columns. Rows are grouped by host; a click opens the GPU. */
export function Heatmap({ map, rowHeight = 12, maxRows, emptyLabel = 'No GPU samples in this time range' }: { map: GpuHeatmap; rowHeight?: number; maxRows?: number; emptyLabel?: ReactNode }) {
  const navigate = useNavigate();
  const domain = useMemo(() => heatDomain(map), [map]);
  const rows = maxRows ? map.rows.slice(0, maxRows) : map.rows;
  if (!rows.length) return <EmptyState compact icon={<Microchip />} title={emptyLabel} description="GPUs appear here once DCGM or nvidia-smi reports them." />;
  const n = map.buckets.length;
  const ticks = Array.from({ length: 5 }, (_, i) => Math.round((i * (n - 1)) / 4));
  const spanMs = map.to - map.from;
  const tick = (ms: number) => (spanMs > 2 * 86_400_000 ? formatDateTime(ms, { month: 'short', day: 'numeric' }) : formatTime(ms));
  const color = (v: number) => heatColor((v - domain.min) / (domain.max - domain.min || 1));
  const hosts: Array<GpuHeatmap['rows']> = [];
  for (const r of rows) {
    if (hosts.at(-1)?.[0]?.host === r.host) hosts.at(-1)!.push(r);
    else hosts.push([r]);
  }
  const labels = rowHeight >= 12;
  return (
    <div className="min-w-0 overflow-x-auto">
      <div className="grid gap-x-3 gap-y-1.5" style={{ gridTemplateColumns: `minmax(90px, 180px) minmax(${Math.max(200, n * 2)}px, 1fr)` }}>
        {hosts.map((gpus) => (
          <Fragment key={gpus[0]!.uuid}>
            <div className="overflow-hidden text-[11px] leading-[13px] break-all text-zinc-300" style={{ maxHeight: Math.max(13, gpus.length * rowHeight) }} title={gpus[0]!.host}>
              {gpus[0]!.host}
            </div>
            <div className="min-w-0">
              {gpus.map((r) => (
                <button
                  key={r.uuid}
                  type="button"
                  className="focus-ring flex w-full cursor-pointer items-stretch gap-1.5 hover:brightness-125"
                  style={{ height: rowHeight }}
                  onClick={() => navigate(deviceHref(r.uuid))}
                  aria-label={`Open ${r.label} on ${r.host}`}
                >
                  {labels && (
                    <span className="w-10 shrink-0 truncate text-right text-[10px] text-zinc-500" style={{ lineHeight: `${rowHeight - 1}px` }}>
                      {r.label}
                    </span>
                  )}
                  <span className="mb-px grid min-w-0 flex-1 gap-px" style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
                    {r.values.map((v, j) => (
                      <span
                        key={j}
                        className={clsx('rounded-[1px]', v === null && 'bg-zinc-800/40')}
                        style={v === null ? undefined : { backgroundColor: color(v) }}
                        title={`${r.host} · ${r.label} · ${r.model}${r.pod ? ` · ${r.namespace ? `${r.namespace}/` : ''}${r.pod}` : ''}\n${formatDateTime(map.buckets[j])} · ${v === null ? 'no data' : domain.format(v)}`}
                      />
                    ))}
                  </span>
                </button>
              ))}
            </div>
          </Fragment>
        ))}
        <div />
        <div className={clsx('@container relative h-4 text-[10px] text-zinc-500', labels && 'ml-[46px]')}>
          {ticks.map((t, i) => (
            <span
              key={i}
              className={clsx('tabular absolute whitespace-nowrap', i % 2 === 1 && '@max-xs:hidden')}
              style={{ left: `${(t / Math.max(1, n - 1)) * 100}%`, transform: i === 0 ? 'none' : i === ticks.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)' }}
            >
              {tick(map.buckets[t] ?? map.from)}
            </span>
          ))}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>
          {map.truncated || (maxRows && map.rows.length > maxRows) ? `Showing ${rows.length} of ${map.rows.length}${map.truncated ? '+' : ''} GPUs · ` : ''}
          {Math.round(map.step / 60_000)}-minute buckets
        </span>
        <span className="flex items-center gap-2">
          <span className="tabular">{domain.format(domain.min)}</span>
          <span className="h-2 w-32 rounded-full" style={{ background: `linear-gradient(to right, ${STOPS.map(([t]) => `${heatColor(t)} ${t * 100}%`).join(', ')})` }} />
          <span className="tabular">{domain.format(domain.max)}</span>
          <span className="ml-2 inline-flex items-center gap-1">
            <span className="size-2 rounded-[1px] bg-zinc-800/80" /> no data
          </span>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- health events

/** `compact` drops the count, paging and resolve columns so the table fits a half-width card. */
export function EventTable({ events, showGpu = true, compact = false, empty }: { events: GpuHealthEvent[]; showGpu?: boolean; compact?: boolean; empty?: ReactNode }) {
  const canResolve = useCan('responder');
  const resolve = useResolveGpuEvent();
  const navigate = useNavigate();
  if (!events.length) return <>{empty ?? <EmptyState compact icon={<CircleCheck />} title="No health events" description="XID, ECC and lost-GPU events appear here." />}</>;
  return (
    <Table>
      <THead>
        <TH>Severity</TH>
        <TH>Event</TH>
        {showGpu && <TH>GPU</TH>}
        {!compact && <TH className="text-right">Count</TH>}
        {!compact && <TH>Paging</TH>}
        <TH>Last seen</TH>
        {!compact && <TH />}
      </THead>
      <tbody>
        {events.map((e) => (
          <TR key={e.id} onClick={showGpu ? () => navigate(deviceHref(e.gpuUuid)) : undefined}>
            <TD>
              <SeverityTag severity={e.severity} />
            </TD>
            {/* Takes the width the other columns leave and truncates, so the table never clips them. */}
            <TD className="max-w-64 sm:w-full sm:max-w-0">
              <div className="truncate font-medium text-zinc-100" title={e.title}>
                {e.title}
              </div>
              <div className="truncate text-xs text-zinc-500" title={e.detail}>
                {e.detail}
              </div>
            </TD>
            {showGpu && (
              <TD className="whitespace-nowrap">
                <div className="text-zinc-200">{e.host}</div>
                <div className={clsx('truncate font-mono text-[11px] text-zinc-500', compact ? 'max-w-28' : 'max-w-48')} title={e.gpuUuid}>
                  {e.gpuUuid}
                </div>
              </TD>
            )}
            {!compact && <TD className="tabular text-right text-zinc-300">{e.count}</TD>}
            {!compact && (
              <TD>
                {e.paged ? (
                  <Badge tone="rose" title={e.alertId ? `Alert #${e.alertId}` : undefined}>
                    Paged
                  </Badge>
                ) : (
                  <Badge tone="neutral">Recorded</Badge>
                )}
              </TD>
            )}
            <TD className="text-xs whitespace-nowrap text-zinc-400">
              {e.status === 'resolved' ? (
                <span className="text-emerald-300">
                  Resolved <RelativeTime value={e.resolvedAt} />
                </span>
              ) : (
                <RelativeTime value={e.lastSeenAt} />
              )}
            </TD>
            {!compact && (
              <TD className="text-right">
                {e.status === 'open' && canResolve && (
                  <Button
                    size="xs"
                    variant="subtle"
                    loading={resolve.isPending && resolve.variables === e.id}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      resolve.mutate(e.id);
                    }}
                  >
                    Resolve
                  </Button>
                )}
              </TD>
            )}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

/** Device placement: pod (namespace), or "unallocated". */
export function Placement({ d }: { d: Pick<GpuDevice, 'pod' | 'namespace' | 'workload' | 'allocated'> }) {
  if (d.pod)
    return (
      <span className="block max-w-56 truncate" title={`${d.namespace ? `${d.namespace}/` : ''}${d.pod}`}>
        <span className="text-zinc-200">{d.pod}</span>
        {d.namespace && <span className="text-zinc-500"> · {d.namespace}</span>}
      </span>
    );
  if (d.workload) return <span className="text-zinc-300">{d.workload}</span>;
  return <span className="text-zinc-600">{d.allocated ? 'Allocated' : 'Unallocated'}</span>;
}
