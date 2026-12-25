import { clsx } from 'clsx';
import { Box, Cloud, Globe, House, Layers, Monitor, Network, Router, Server, Tag, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type DependencyList, type ReactNode, type RefObject } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router';
import type { DeviceStatus, EndpointKind, FlowEndpointRef, FlowMetric, PathStatus, TrapSeverity } from '@shared/network';
import { SectionNav } from '../../components/data';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatBytes, formatCompact } from '../../lib/format';
import type { FlowFilterParams } from './api';

// ---------------------------------------------------------------- navigation

const NAV = [
  { to: '/network', label: 'Overview', end: true },
  { to: '/network/flows', label: 'Flows' },
  { to: '/network/map', label: 'Map' },
  { to: '/network/devices', label: 'Devices' },
  { to: '/network/traps', label: 'Traps' },
  { to: '/network/paths', label: 'Path tests' },
  { to: '/network/settings', label: 'Settings' },
];

const RANGE_PARAMS = ['t', 'from', 'to'];

/** The time range part of the current query string ("t=6h"), carried between the network tabs. */
export function useRangeQuery(): string {
  const [params] = useSearchParams();
  const out = new URLSearchParams();
  for (const k of RANGE_PARAMS) {
    const v = params.get(k);
    if (v) out.set(k, v);
  }
  return out.toString();
}

export function NetworkNav() {
  const range = useRangeQuery();
  return (
    <SectionNav label="Network">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={range && n.to !== '/network/settings' ? `${n.to}?${range}` : n.to}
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

export const FLOW_FILTER_KEYS = ['ip', 'srcIp', 'dstIp', 'port', 'protocol', 'exporter', 'service', 'direction', 'q'] as const;

/** Link to the flow explorer with filters (and an optional grouping), keeping the time range. */
export function flowsHref(filters: FlowFilterParams, opts: { groupBy?: string; range?: string; ip?: string } = {}): string {
  const p = new URLSearchParams(opts.range ?? '');
  for (const k of FLOW_FILTER_KEYS) {
    const v = filters[k];
    if (v) p.set(k, String(v));
  }
  if (opts.groupBy) p.set('by', opts.groupBy);
  if (opts.ip) p.set('inspect', opts.ip);
  const s = p.toString();
  return s ? `/network/flows?${s}` : '/network/flows';
}

export const devicePath = (id: string) => `/network/devices/${encodeURIComponent(id)}`;
export const pathTestPath = (id: string) => `/network/paths/${encodeURIComponent(id)}`;

// ---------------------------------------------------------------- formatting

/** Decimal bit rates as network gear reports them: 850 bps, 12.4 kbps, 340 Mbps, 1.2 Gbps. */
export function formatBps(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const units = ['bps', 'kbps', 'Mbps', 'Gbps', 'Tbps'];
  let n = Math.abs(v);
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  const s = i === 0 ? String(Math.round(n)) : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
  return `${v < 0 ? '-' : ''}${s} ${units[i]}`;
}

/** Interface speeds: 100 Mb, 1 Gb, 10 Gb, 2.5 Gb. */
export function formatSpeed(v: number | null | undefined): string {
  if (!v) return '—';
  if (v >= 1e9) return `${Number((v / 1e9).toPrecision(3))} Gb`;
  if (v >= 1e6) return `${Number((v / 1e6).toPrecision(3))} Mb`;
  if (v >= 1e3) return `${Number((v / 1e3).toPrecision(3))} kb`;
  return `${v} b`;
}

export function formatPps(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${formatCompact(v)} pps`;
}

export const FLOW_METRIC_LABELS: Record<FlowMetric, string> = {
  bps: 'Bits per second',
  pps: 'Packets per second',
  bytes: 'Bytes',
  packets: 'Packets',
  flows: 'Flows',
};

export function metricFormatter(metric: FlowMetric): (v: number) => string {
  switch (metric) {
    case 'bps':
      return formatBps;
    case 'pps':
      return formatPps;
    case 'bytes':
      return formatBytes;
    default:
      return formatCompact;
  }
}

export function formatShare(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return '0%';
  const pct = share * 100;
  if (pct < 0.1) return '<0.1%';
  return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

// ---------------------------------------------------------------- status

export const DEVICE_STATUS_META: Record<DeviceStatus, { label: string; tone: BadgeTone; dot: string; text: string }> = {
  up: { label: 'Up', tone: 'emerald', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  warning: { label: 'Warning', tone: 'amber', dot: 'bg-amber-400', text: 'text-amber-300' },
  down: { label: 'Down', tone: 'rose', dot: 'bg-rose-500', text: 'text-rose-300' },
  pending: { label: 'Pending', tone: 'slate', dot: 'bg-slate-400', text: 'text-slate-300' },
  paused: { label: 'Paused', tone: 'slate', dot: 'bg-slate-600', text: 'text-slate-400' },
};

export const DEVICE_STATUSES: DeviceStatus[] = ['down', 'warning', 'up', 'pending', 'paused'];

export function Dot({ className, pulse }: { className: string; pulse?: boolean }) {
  return (
    <span className="relative inline-flex size-2.5 shrink-0">
      {pulse && <span className={clsx('absolute inset-0 animate-pulse-ring rounded-full', className)} />}
      <span className={clsx('relative inline-flex size-2.5 rounded-full', className)} />
    </span>
  );
}

export function DeviceStatusDot({ status }: { status: DeviceStatus }) {
  const meta = DEVICE_STATUS_META[status] ?? DEVICE_STATUS_META.pending;
  return (
    <span title={meta.label} className="inline-flex">
      <Dot className={meta.dot} pulse={status === 'down'} />
    </span>
  );
}

export function DeviceStatusBadge({ status }: { status: DeviceStatus }) {
  const meta = DEVICE_STATUS_META[status] ?? DEVICE_STATUS_META.pending;
  return (
    <Badge tone={meta.tone} icon={<Dot className={meta.dot} />}>
      {meta.label}
    </Badge>
  );
}

export const TRAP_SEVERITY_META: Record<TrapSeverity, { label: string; tone: BadgeTone; color: string; dot: string }> = {
  critical: { label: 'Critical', tone: 'rose', color: '#f43f5e', dot: 'bg-rose-500' },
  warning: { label: 'Warning', tone: 'amber', color: '#fbbf24', dot: 'bg-amber-400' },
  info: { label: 'Info', tone: 'sky', color: '#38bdf8', dot: 'bg-sky-400' },
  ok: { label: 'OK', tone: 'emerald', color: '#34d399', dot: 'bg-emerald-400' },
};

export function TrapSeverityBadge({ severity }: { severity: TrapSeverity }) {
  const meta = TRAP_SEVERITY_META[severity] ?? TRAP_SEVERITY_META.info;
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const PATH_STATUS_META: Record<PathStatus, { label: string; tone: BadgeTone; dot: string }> = {
  reachable: { label: 'Reachable', tone: 'emerald', dot: 'bg-emerald-400' },
  unreachable: { label: 'Unreachable', tone: 'rose', dot: 'bg-rose-500' },
  error: { label: 'Error', tone: 'orange', dot: 'bg-orange-500' },
  unsupported: { label: 'Unsupported', tone: 'slate', dot: 'bg-slate-500' },
  pending: { label: 'Pending', tone: 'slate', dot: 'bg-slate-400' },
  paused: { label: 'Paused', tone: 'slate', dot: 'bg-slate-600' },
};

export function PathStatusBadge({ status }: { status: PathStatus }) {
  const meta = PATH_STATUS_META[status] ?? PATH_STATUS_META.pending;
  return (
    <Badge tone={meta.tone} icon={<Dot className={meta.dot} />}>
      {meta.label}
    </Badge>
  );
}

// ---------------------------------------------------------------- endpoints

export const ENDPOINT_KIND_LABELS: Record<EndpointKind, string> = {
  host: 'Host',
  device: 'Network device',
  pod: 'Pod',
  service: 'Service',
  vm: 'VM',
  network: 'Network',
  external: 'External',
  custom: 'Label',
  internal: 'Internal address',
};

const KIND_ICONS: Record<EndpointKind | 'other', LucideIcon> = {
  host: Server,
  device: Router,
  pod: Box,
  service: Layers,
  vm: Monitor,
  network: Network,
  external: Cloud,
  custom: Tag,
  internal: House,
  other: Globe,
};

export function kindIcon(kind: EndpointKind | 'other' | null | undefined, ip?: string | null, isPrivate?: boolean): LucideIcon {
  if (kind) return KIND_ICONS[kind] ?? Globe;
  if (ip && isPrivate === false) return Globe;
  return House;
}

/** "checkout pods" over "10.42.1.7", or just the address. */
export function EndpointCell({
  endpoint,
  onClick,
  showService = true,
  className,
}: {
  endpoint: FlowEndpointRef;
  onClick?: () => void;
  showService?: boolean;
  className?: string;
}) {
  const Icon = kindIcon(endpoint.kind);
  const service = showService && endpoint.service !== endpoint.name ? endpoint.service : null;
  const body = (
    <>
      <Icon className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
      <span className="min-w-0">
        {endpoint.name ? (
          <>
            <span className="block truncate text-zinc-100">{endpoint.name}</span>
            <span className="block truncate font-mono text-[11px] text-zinc-500">{endpoint.ip}</span>
          </>
        ) : (
          <span className="block truncate font-mono text-xs text-zinc-200">{endpoint.ip}</span>
        )}
        {service && <span className="block truncate text-[11px] text-violet-300 sm:hidden">{service}</span>}
      </span>
      {service && (
        <Badge tone="violet" className="ml-1 shrink-0 max-sm:hidden">
          {service}
        </Badge>
      )}
    </>
  );
  const cls = clsx('flex min-w-0 items-center gap-2 text-left', className);
  return onClick ? (
    <button
      type="button"
      className={clsx(cls, 'focus-ring -mx-1 cursor-pointer rounded px-1 transition-colors hover:bg-zinc-800/60')}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={`Inspect ${endpoint.ip}`}
    >
      {body}
    </button>
  ) : (
    <span className={cls}>{body}</span>
  );
}

/** A thin horizontal bar for shares and utilisation. */
export function ShareBar({ value, className, tone = 'accent' }: { value: number; className?: string; tone?: 'accent' | 'amber' | 'rose' | 'emerald' }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  const color = { accent: 'bg-accent-500/70', amber: 'bg-amber-400/80', rose: 'bg-rose-500/80', emerald: 'bg-emerald-400/70' }[tone];
  return (
    <span className={clsx('block h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      <span className={clsx('block h-full rounded-full', color)} style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%` }} />
    </span>
  );
}

export function utilTone(pct: number | null | undefined): 'accent' | 'amber' | 'rose' {
  if (pct === null || pct === undefined) return 'accent';
  return pct >= 90 ? 'rose' : pct >= 70 ? 'amber' : 'accent';
}

/** Small uppercase label used inside cards. */
export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

export function InlineLink({ to, children, className, title }: { to: string; children: ReactNode; className?: string; title?: string }) {
  return (
    <Link to={to} title={title} className={clsx('text-accent-300 transition-colors hover:text-accent-200', className)}>
      {children}
    </Link>
  );
}

/** Series colours for the flow charts (stable by position; "Everything else" is always grey). */
export const FLOW_COLORS = ['#818cf8', '#34d399', '#38bdf8', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c', '#2dd4bf', '#f87171', '#a3e635', '#e879f9', '#60a5fa'];
export const OTHER_COLOR = '#52525b';

export function seriesColor(key: string, i: number): string {
  return key === '__other__' ? OTHER_COLOR : FLOW_COLORS[i % FLOW_COLORS.length]!;
}

// ---------------------------------------------------------------- layout hooks

export function useElementWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Height that fills the viewport below the element (the app shell scrolls the window). */
export function useFillHeight(deps: DependencyList, min = 420, bottom = 24): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(640);
  useLayoutEffect(() => {
    const update = () => {
      const el = ref.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      setHeight(Math.max(min, Math.round(window.innerHeight - top - bottom)));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [min, bottom, ...deps]);
  return [ref, height];
}

// ---------------------------------------------------------------- filter chips

export function FilterChip({ active, onClick, dot, label, count }: { active: boolean; onClick: () => void; dot?: string; label: ReactNode; count?: number }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors',
        active ? 'border-accent-500/50 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {dot && <span className={clsx('size-2 rounded-full', dot)} />}
      {label}
      {count !== undefined && <span className={clsx('tabular', active ? 'text-zinc-300' : 'text-zinc-500')}>{count}</span>}
    </button>
  );
}

/** Percent with a small bar, coloured by how close it is to full. */
export function PctBar({ value, className }: { value: number | null | undefined; className?: string }) {
  if (value === null || value === undefined) return <span className="text-zinc-600">—</span>;
  return (
    <div className={clsx('w-20', className)}>
      <div className="tabular text-xs text-zinc-200">{value.toFixed(value >= 10 ? 0 : 1)}%</div>
      <ShareBar value={value / 100} tone={utilTone(value)} className="mt-1" />
    </div>
  );
}

/** A full-width status strip under a page header. */
export function Banner({ tone, icon, children }: { tone: 'rose' | 'amber' | 'sky' | 'slate'; icon: ReactNode; children: ReactNode }) {
  const cls = {
    rose: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200 [&>svg]:text-rose-400',
    amber: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200 [&>svg]:text-amber-400',
    sky: 'border-sky-500/30 bg-sky-500/[0.07] text-sky-200 [&>svg]:text-sky-400',
    slate: 'border-zinc-700 bg-zinc-900/60 text-zinc-300 [&>svg]:text-zinc-500',
  }[tone];
  return (
    <div className={clsx('mb-4 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-[13px] [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0', cls)}>
      {icon}
      <div className="min-w-0">{children}</div>
    </div>
  );
}
