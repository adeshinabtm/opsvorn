import { clsx } from 'clsx';
import { Apple, AppWindow, Cpu, Terminal } from 'lucide-react';
import type { MouseEvent } from 'react';
import { Link } from 'react-router';
import { HOST_FILLS, HOST_SOURCE_LABELS, platformLabel, type HostFill, type HostMeta, type HostRow, type HostStatus } from '@shared/infrastructure';
import { formatMetricValue } from '@shared/metrics';
import { setSearchTerm } from '../../components/searchbar';
import { StatusDot } from '../../components/status';
import type { BadgeTone } from '../../components/ui';

export const hostHref = (name: string) => `/infrastructure/hosts/${encodeURIComponent(name)}`;

/** Adds a tag filter to a host search; valueless tags ("canary") filter on the tag being present. */
export function addTagFilter(q: string, key: string, value: string): string {
  if (value !== '') return setSearchTerm(q, key, value, 'include');
  const term = `${key}:*`;
  return q.split(/\s+/).includes(term) ? q : `${q} ${term}`.trim();
}

/** The host list filtered by a search, e.g. `/infrastructure?q=env:prod` (other areas link here). */
export const hostSearchHref = (q: string, tab: 'hosts' | 'map' = 'hosts') => `/infrastructure${tab === 'map' ? '/map' : ''}?${new URLSearchParams({ q })}`;

export const HOST_STATUS_META: Record<HostStatus, { label: string; dot: 'up' | 'degraded' | 'down'; tone: BadgeTone; text: string; hint: string }> = {
  up: { label: 'Up', dot: 'up', tone: 'emerald', text: 'text-emerald-300', hint: 'Reported in the last 3 minutes' },
  stale: { label: 'Stale', dot: 'degraded', tone: 'amber', text: 'text-amber-300', hint: 'No data for 3 to 30 minutes' },
  down: { label: 'Down', dot: 'down', tone: 'rose', text: 'text-rose-300', hint: 'No data for more than 30 minutes' },
};

export function HostStatusDot({ status, className }: { status: HostStatus; className?: string }) {
  const meta = HOST_STATUS_META[status];
  return (
    <span title={`${meta.label}: ${meta.hint.toLowerCase()}`} className={clsx('inline-flex', className)}>
      <StatusDot status={meta.dot} pulse={false} />
      <span className="sr-only">{meta.label}</span>
    </span>
  );
}

// ---------------------------------------------------------------- values

interface Thresholds {
  /** Value at which the bar is full. */
  max: number;
  warn: number;
  crit: number;
}

export const FILL_THRESHOLDS: Record<HostFill, Thresholds> = {
  cpu: { max: 100, warn: 70, crit: 90 },
  mem: { max: 100, warn: 80, crit: 92 },
  disk: { max: 100, warn: 80, crit: 90 },
  load: { max: 2, warn: 0.8, crit: 1.2 },
};

export function formatFill(value: number | null | undefined, fill: HostFill): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (HOST_FILLS[fill].unit === 'percent') return `${value >= 10 || value === 0 ? Math.round(value) : value.toFixed(1)}%`;
  return value >= 10 ? value.toFixed(0) : value.toFixed(2);
}

export const formatRate = (bytesPerSecond: number | null | undefined) => formatMetricValue(bytesPerSecond, 'byte/second');

/** A small horizontal bar with the value, colored by thresholds (for the host list). */
export function MiniBar({ value, fill, className }: { value: number | null; fill: HostFill; className?: string }) {
  const th = FILL_THRESHOLDS[fill];
  if (value === null || !Number.isFinite(value)) return <span className="text-zinc-600">—</span>;
  const pct = Math.max(0, Math.min(1, value / th.max)) * 100;
  const color = value >= th.crit ? 'bg-rose-500' : value >= th.warn ? 'bg-amber-400' : 'bg-emerald-500/80';
  return (
    <div className={clsx('flex items-center gap-1.5', className)}>
      <div className="h-1.5 w-10 shrink-0 overflow-hidden rounded-full bg-zinc-800" aria-hidden>
        <div className={clsx('h-full rounded-full', color)} style={{ width: `${Math.max(pct, 2)}%` }} />
      </div>
      <span className={clsx('tabular w-10 text-xs', value >= th.crit ? 'text-rose-300' : value >= th.warn ? 'text-amber-200' : 'text-zinc-300')}>{formatFill(value, fill)}</span>
    </div>
  );
}

// ---------------------------------------------------------------- color scale

/** Green (0) through yellow and orange to red (1). */
export function heatColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  const hue = 145 - 145 * x;
  const sat = 62 + 10 * x;
  const light = 42 + 6 * Math.sin(Math.PI * x);
  return `hsl(${hue.toFixed(1)} ${sat.toFixed(0)}% ${light.toFixed(0)}%)`;
}

export const HEAT_GRADIENT = `linear-gradient(to right, ${[0, 0.25, 0.5, 0.75, 1].map((t) => heatColor(t)).join(', ')})`;
export const NO_DATA_COLOR = 'var(--color-zinc-700)';

// ---------------------------------------------------------------- OS, sources, tags

/** Why a macOS host measured by Opsvorn's own collector shows high memory usage, or null. */
export function memoryCaveat(host: Pick<HostRow, 'meta' | 'sources'>): string | null {
  if (host.meta.platform !== 'darwin' || !host.sources.some((s) => s === 'opsvorn-agent' || s === 'server')) return null;
  return 'On macOS the Opsvorn Agent can only read free memory, so file cache and inactive memory count as used. Usage reads higher than in Activity Monitor.';
}

export function osLabel(meta: HostMeta): string | null {
  return meta.os ?? platformLabel(meta.platform);
}

export function OsIcon({ platform, className }: { platform: string | undefined; className?: string }) {
  const p = platform?.toLowerCase();
  const Icon = p === 'darwin' ? Apple : p === 'win32' ? AppWindow : p === 'linux' || p?.endsWith('bsd') ? Terminal : Cpu;
  return <Icon aria-hidden className={clsx('size-3.5 shrink-0 text-zinc-500', className)} />;
}

/** "Ubuntu 22.04.5 LTS" -> "Ubuntu 22.04", "Debian GNU/Linux 12 (bookworm)" -> "Debian GNU/Linux 12". */
export function shortOsLabel(label: string): string {
  return label
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+LTS$/i, '')
    .replace(/(\d+\.\d+)\.\d+/, '$1');
}

export function OsCell({ meta }: { meta: HostMeta }) {
  const label = osLabel(meta);
  if (!label) return <span className="text-zinc-600">—</span>;
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={[label, meta.arch, meta.kernel].filter(Boolean).join(' · ')}>
      <OsIcon platform={meta.platform} />
      <span className="truncate text-xs text-zinc-300">{shortOsLabel(label)}</span>
    </span>
  );
}

const SHORT_SOURCES: Record<string, string> = {
  'opsvorn-agent': 'Agent',
  server: 'Server',
  metrics: 'Metrics',
  otlp: 'OTel',
  'datadog-agent': 'Datadog',
  logs: 'Logs',
  spans: 'Traces',
};

export const sourceLabel = (source: string) => HOST_SOURCE_LABELS[source] ?? source;
export const shortSourceLabel = (source: string) => SHORT_SOURCES[source] ?? source;

const TAG_ORDER = ['env', 'service', 'role', 'team', 'region', 'availability-zone', 'zone', 'cluster', 'location'];

/** Tags as [key, value] pairs, the most useful keys first. */
export function orderedTags(tags: Record<string, string>): Array<[string, string]> {
  const rank = (k: string) => {
    const i = TAG_ORDER.indexOf(k);
    return i < 0 ? TAG_ORDER.length : i;
  };
  return Object.entries(tags).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

export const tagText = (key: string, value: string) => (value === '' ? key : `${key}:${value}`);

export function TagChip({
  tagKey,
  value,
  onClick,
  to,
  active,
  title,
  wide = false,
}: {
  tagKey: string;
  value: string;
  onClick?: (e: MouseEvent) => void;
  /** Renders a link instead of a button. */
  to?: string;
  active?: boolean;
  title?: string;
  /** Allows longer tags before truncating, for roomy layouts. */
  wide?: boolean;
}) {
  const text = tagText(tagKey, value);
  const cls = clsx(
    'inline-flex h-5 shrink-0 items-center rounded px-1.5 font-mono text-[11px] whitespace-nowrap ring-1 ring-inset transition-colors',
    wide ? 'max-w-96' : 'max-w-48',
    active ? 'bg-accent-500/20 text-accent-100 ring-accent-500/40' : 'bg-zinc-800/70 text-zinc-300 ring-zinc-700/60',
    (onClick || to) && 'cursor-pointer hover:bg-zinc-700/70 hover:text-zinc-100',
  );
  const inner = (
    <>
      <span className="truncate text-zinc-500">{value === '' ? '' : `${tagKey}:`}</span>
      <span className="truncate">{value === '' ? tagKey : value}</span>
    </>
  );
  if (to) {
    return (
      <Link to={to} className={cls} title={title ?? `Hosts with ${text}`}>
        {inner}
      </Link>
    );
  }
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} title={title ?? `Filter by ${text}`}>
      {inner}
    </button>
  ) : (
    <span className={cls} title={title ?? text}>
      {inner}
    </span>
  );
}
