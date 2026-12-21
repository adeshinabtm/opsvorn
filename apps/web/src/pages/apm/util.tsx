import { clsx } from 'clsx';
import { ArrowLeftRight, Box, Cloud, Database, Globe, Layers, Network, Server, Zap, type LucideIcon } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type DependencyList, type ReactNode, type RefObject } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router';
import type { ApmServiceType, Point } from '@shared/apm';
import { formatSearchTerm } from '@shared/search';
import { Select } from '../../components/form';
import { formatCompact, formatLatency, formatPct } from '../../lib/format';
import { useApmEnvs } from './api';

// ------------------------------------------------------------------------------------------ colors

/** Per-service colours: bright hues that read well on zinc (red is reserved for errors). */
const SERVICE_PALETTE = [
  '#818cf8',
  '#34d399',
  '#f472b6',
  '#38bdf8',
  '#fbbf24',
  '#a78bfa',
  '#2dd4bf',
  '#fb923c',
  '#a3e635',
  '#e879f9',
  '#60a5fa',
  '#facc15',
  '#4ade80',
  '#22d3ee',
];

/** Stable colour for a service name (FNV-1a hash → palette), identical on every page. */
export function serviceColor(service: string | null | undefined): string {
  const s = service ?? '';
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return SERVICE_PALETTE[h % SERVICE_PALETTE.length]!;
}

export const ERROR_COLOR = '#fb7185';
export const STATUS_CLASS_COLORS = { '2xx': '#34d399', '3xx': '#38bdf8', '4xx': '#fbbf24', '5xx': '#fb7185', other: '#818cf8' } as const;
export const LATENCY_COLORS = { p50: '#38bdf8', p75: '#2dd4bf', p90: '#a78bfa', p95: '#818cf8', p99: '#f472b6', avg: '#a1a1aa', max: '#fb923c' } as const;

/** Text colour for an error rate (0–100). */
export function errorRateClass(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || rate <= 0) return 'text-zinc-500';
  if (rate >= 5) return 'text-rose-300';
  if (rate >= 1) return 'text-amber-300';
  return 'text-zinc-300';
}

/** Hex colour for an error rate, used by the service map. */
export function errorRateColor(rate: number): string {
  if (rate >= 5) return '#fb7185';
  if (rate >= 1) return '#fbbf24';
  return '#34d399';
}

export function apdexClass(apdex: number | null | undefined): string {
  if (apdex === null || apdex === undefined) return 'text-zinc-500';
  if (apdex >= 0.94) return 'text-emerald-300';
  if (apdex >= 0.85) return 'text-zinc-200';
  if (apdex >= 0.7) return 'text-amber-300';
  return 'text-rose-300';
}

// ------------------------------------------------------------------------------------------ format

export function formatRps(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0/s';
  if (v < 0.01) return '<0.01/s';
  return `${formatCompact(v)}/s`;
}

export function formatErrorRate(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0%';
  if (v < 0.01) return '<0.01%';
  return formatPct(v, v >= 10 ? 1 : 2);
}

/** Latency with "—" for missing values; durations under a microsecond read "<1µs". */
export function formatDur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms > 0 && ms < 0.001) return '<1µs';
  return formatLatency(ms);
}

/** Chart formats: count axes only label whole numbers; duration axes show a bare 0. */
export const formatCount = (v: number) => (Number.isInteger(v) ? formatCompact(v) : '');
export const formatDurTick = (v: number) => (v === 0 ? '0' : formatDur(v));

/** Formats an epoch-ms value with milliseconds (e.g. span start times). */
export function formatPreciseTime(ms: number): string {
  const d = new Date(ms);
  const base = d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  return `${base}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** Offsets inside a trace: "+12.4ms". */
export const formatOffset = (ms: number) => `+${formatDur(Math.max(0, ms))}`;

// ------------------------------------------------------------------------------------------ icons

const TYPE_ICONS: Record<ApmServiceType, LucideIcon> = {
  web: Globe,
  rpc: ArrowLeftRight,
  queue: Layers,
  custom: Box,
  db: Database,
  cache: Zap,
  http: Cloud,
  service: Server,
};

export const TYPE_LABELS: Record<ApmServiceType, string> = {
  web: 'Web',
  rpc: 'RPC',
  queue: 'Queue',
  custom: 'Custom',
  db: 'Database',
  cache: 'Cache',
  http: 'External API',
  service: 'Service',
};

export function typeIcon(type: ApmServiceType | string | null | undefined): LucideIcon {
  return TYPE_ICONS[(type ?? 'custom') as ApmServiceType] ?? Network;
}

export function ServiceTypeIcon({ type, className }: { type: ApmServiceType | string | null | undefined; className?: string }) {
  const Icon = typeIcon(type);
  return <Icon className={clsx('size-3.5 shrink-0', className)} />;
}

// ------------------------------------------------------------------------------------------ chips

export function ServiceSwatch({ service, className }: { service: string | null | undefined; className?: string }) {
  return <span className={clsx('inline-block size-2.5 shrink-0 rounded-[3px]', className)} style={{ background: serviceColor(service) }} />;
}

/** Colour swatch + service name, optionally linking to the service page. */
export function ServiceChip({ service, to, className }: { service: string | null | undefined; to?: string; className?: string }) {
  const inner = (
    <>
      <ServiceSwatch service={service} />
      <span className="truncate">{service ?? 'unknown'}</span>
    </>
  );
  const cls = clsx('inline-flex min-w-0 items-center gap-1.5', className);
  return to ? (
    <Link to={to} className={clsx(cls, 'hover:text-zinc-50 hover:underline')} onClick={(e) => e.stopPropagation()}>
      {inner}
    </Link>
  ) : (
    <span className={cls}>{inner}</span>
  );
}

export function SpanStatusDot({ status, className }: { status: string; className?: string }) {
  const error = status === 'error';
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-xs', error ? 'text-rose-300' : 'text-zinc-400', className)}>
      <span className={clsx('size-1.5 rounded-full', error ? 'bg-rose-400' : 'bg-emerald-400')} />
      {error ? 'Error' : 'OK'}
    </span>
  );
}

export function HttpStatus({ code }: { code: number | null | undefined }) {
  if (!code) return <span className="text-zinc-600">—</span>;
  const cls = code >= 500 ? 'text-rose-300' : code >= 400 ? 'text-amber-300' : code >= 300 ? 'text-sky-300' : 'text-emerald-300';
  return <span className={clsx('tabular font-mono text-xs', cls)}>{code}</span>;
}

/** A thin horizontal bar showing `value` relative to `max`. */
export function DurationBar({ value, max, color, label, className }: { value: number; max: number; color?: string; label?: ReactNode; className?: string }) {
  const pct = max > 0 ? Math.max(1.5, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div className={clsx('flex min-w-0 items-center gap-2', className)}>
      <div className="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-zinc-800/80">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color ?? '#818cf8' }} />
      </div>
      {label !== undefined && <span className="tabular w-16 shrink-0 text-right text-xs text-zinc-300">{label}</span>}
    </div>
  );
}

/** Lightweight SVG sparkline (tables render many of them, so no chart library here). */
export function Sparkline({
  points,
  color = '#818cf8',
  width = 96,
  height = 22,
  className,
}: {
  points: Point[];
  color?: string;
  width?: number;
  height?: number;
  className?: string;
}) {
  const path = useMemo(() => {
    const vals = points.map((p) => p[1] ?? 0);
    if (vals.length < 2) return null;
    const max = Math.max(...vals);
    const step = width / (vals.length - 1);
    const y = (v: number) => (max > 0 ? height - 1 - (v / max) * (height - 3) : height - 1);
    const line = vals.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join('');
    return { line, area: `${line}L${width},${height}L0,${height}Z` };
  }, [points, width, height]);
  if (!path) return <span className={clsx('inline-block text-xs text-zinc-600', className)} style={{ width }} />;
  return (
    <svg width={width} height={height} className={clsx('shrink-0 overflow-visible', className)} aria-hidden>
      <path d={path.area} fill={color} fillOpacity={0.14} />
      <path d={path.line} fill="none" stroke={color} strokeWidth={1.25} strokeLinejoin="round" />
    </svg>
  );
}

// ------------------------------------------------------------------------------------------ url state

const RANGE_KEYS = ['t', 'from', 'to'] as const;

/** Builds links that keep the current time range (and optionally env) of the page. */
export function useApmLink() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, extra: Record<string, string | number | null | undefined> = {}, keep: string[] = []) => {
      const next = new URLSearchParams();
      for (const k of [...RANGE_KEYS, ...keep]) {
        const v = params.get(k);
        if (v) next.set(k, v);
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      return qs ? `${path}?${qs}` : path;
    },
    [params],
  );
}

/** A single search parameter as state (replacing the history entry on change). */
export function useParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) next.delete(name);
          else next.set(name, v);
          return next;
        },
        { replace: true },
      ),
    [name, fallback, setParams],
  );
  return [value, set];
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
  }, [min, bottom, ...deps]);
  return [ref, height];
}

export const servicePath = (service: string) => `/apm/services/${encodeURIComponent(service)}`;
export const tracePath = (traceId: string, spanId?: string | null) => `/apm/traces/${traceId}${spanId ? `?span=${spanId}` : ''}`;

/** Builds a search query from [field, value] pairs (escaped) and raw query fragments. */
export function searchQuery(terms: Array<[string, string] | string | null | undefined | false>): string {
  return terms
    .filter((t): t is [string, string] | string => Boolean(t))
    .map((t) => (typeof t === 'string' ? t : formatSearchTerm(t[0], t[1])))
    .join(' ');
}

// ------------------------------------------------------------------------------------------ nav

const NAV = [
  { to: '/apm', label: 'Services', end: true },
  { to: '/apm/traces', label: 'Traces', end: false },
  { to: '/apm/map', label: 'Service map', end: false },
  { to: '/apm/errors', label: 'Error tracking', end: false },
  { to: '/profiling', label: 'Profiler', end: false },
  { to: '/apm/ingestion', label: 'Ingestion control', end: false },
];

/** Sub-navigation shared by all APM pages (keeps the time range and environment). */
export function ApmNav() {
  const link = useApmLink();
  const [params] = useSearchParams();
  const env = params.get('env');
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="APM">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={link(n.to, { env })}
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
    </nav>
  );
}

/** Environment picker fed by /apm/envs ("" = all environments). */
export function EnvSelect({ value, onChange, envs, className }: { value: string; onChange: (env: string) => void; envs?: string[]; className?: string }) {
  const all = useApmEnvs();
  const list = envs ?? all.data?.map((e) => e.env) ?? [];
  const options = [{ value: '', label: 'All environments' }, ...[...new Set([...list, ...(value ? [value] : [])])].map((e) => ({ value: e, label: `env:${e}` }))];
  return <Select inputSize="sm" className={clsx('w-44', className)} value={value} onChange={(e) => onChange(e.target.value)} options={options} aria-label="Environment" />;
}

/** Small uppercase section label used inside cards. */
export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

/** Sort state for client-side sortable tables. */
export interface SortState<K extends string> {
  key: K;
  dir: 'asc' | 'desc';
}

export function sortRows<T, K extends string>(rows: T[], sort: SortState<K>, get: (row: T, key: K) => string | number | null | undefined): T[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = get(a, sort.key);
    const vb = get(b, sort.key);
    if (va === vb) return 0;
    if (va === null || va === undefined) return 1;
    if (vb === null || vb === undefined) return -1;
    return (typeof va === 'string' && typeof vb === 'string' ? va.localeCompare(vb) : Number(va) - Number(vb)) * dir;
  });
}

/** A sortable table header cell. */
export function SortTH<K extends string>({
  k,
  sort,
  onSort,
  children,
  className,
  defaultDir = 'desc',
}: {
  k: K;
  sort: SortState<K>;
  onSort: (s: SortState<K>) => void;
  children: ReactNode;
  className?: string;
  defaultDir?: 'asc' | 'desc';
}) {
  const active = sort.key === k;
  return (
    <th className={clsx('px-3 py-2 font-medium whitespace-nowrap first:pl-4 last:pr-4', className)} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        className={clsx('inline-flex cursor-pointer items-center gap-1 uppercase hover:text-zinc-200', active && 'text-zinc-200')}
        onClick={() => onSort({ key: k, dir: active ? (sort.dir === 'asc' ? 'desc' : 'asc') : defaultDir })}
      >
        {children}
        <span className={clsx('text-[9px]', active ? 'opacity-100' : 'opacity-0')}>{sort.dir === 'asc' ? '▲' : '▼'}</span>
      </button>
    </th>
  );
}
