import { clsx } from 'clsx';
import {
  Box,
  Boxes,
  ChartColumn,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Container,
  Database,
  Globe,
  HardDrive,
  Inbox,
  MemoryStick,
  Network,
  Server,
  Shield,
  Signpost,
  Split,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { NavLink } from 'react-router';
import {
  HOST_METRIC_INFO,
  resourceTypeInfo,
  type ChangeAction,
  type CollectSummary,
  type EdgeKind,
  type FindingSeverity,
  type HealthStatus,
  type HostMetric,
  type ResourceCategory,
} from '@shared/cloudmap';
import { Badge, Button } from '../../components/ui';
import { formatBytes, formatNumber } from '../../lib/format';
import { toast } from '../../lib/toast';

const NAV = [
  { to: '/cloud-map', label: 'Map', end: true },
  { to: '/cloud-map/catalog', label: 'Resources' },
  { to: '/cloud-map/changes', label: 'Changes' },
  { to: '/cloud-map/rules', label: 'Rules' },
  { to: '/cloud-map/diagrams', label: 'Diagrams' },
  { to: '/cloud-map/sources', label: 'Sources' },
];

/** "1,204 resources": like pluralize, with the number formatted. */
export const countOf = (n: number, word: string, plural = `${word}s`): string => `${formatNumber(n)} ${n === 1 ? word : plural}`;

/** Toasts the outcome of an inventory collection (a manual run, an upload…). */
export function collectToast(s: CollectSummary, title = 'Inventory collected') {
  const failed = s.sources.filter((x) => !x.ok);
  const changes = s.created + s.changed + s.deleted;
  const description = [
    `${countOf(s.resources, 'resource')}, ${countOf(s.edges, 'connection')}`,
    changes ? `${s.created} created, ${s.changed} changed, ${s.deleted} deleted` : 'no changes',
    failed.length ? `failed: ${failed.map((f) => f.id).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  if (failed.length) toast.error(`${title} with ${countOf(failed.length, 'failed source')}`, { description });
  else toast.success(title, { description });
}

export function CloudMapNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Infrastructure map">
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
    </nav>
  );
}

// ---------------------------------------------------------------- colours (hex: the map SVG is exported as is)

export const ACCENT = '#818cf8';

export const CATEGORY_COLORS: Record<ResourceCategory, string> = {
  network: '#38bdf8',
  lb: '#a78bfa',
  compute: '#818cf8',
  container: '#2dd4bf',
  serverless: '#fbbf24',
  service: '#f472b6',
  database: '#60a5fa',
  cache: '#fb923c',
  queue: '#c084fc',
  storage: '#a3e635',
  analytics: '#22d3ee',
  cdn: '#e879f9',
  dns: '#facc15',
  security: '#f87171',
  external: '#94a3b8',
  other: '#a1a1aa',
};

export const CATEGORY_ICONS: Record<ResourceCategory, LucideIcon> = {
  network: Network,
  lb: Split,
  compute: Server,
  container: Container,
  serverless: Zap,
  service: Boxes,
  database: Database,
  cache: MemoryStick,
  queue: Inbox,
  storage: HardDrive,
  analytics: ChartColumn,
  cdn: Globe,
  dns: Signpost,
  security: Shield,
  external: Cloud,
  other: Box,
};

export const HEALTH_COLORS: Record<HealthStatus, string> = { ok: '#34d399', warn: '#fbbf24', critical: '#f43f5e', unknown: '#71717a' };
export const HEALTH_LABELS: Record<HealthStatus, string> = { ok: 'Healthy', warn: 'Warning', critical: 'Critical', unknown: 'No data' };
export const SEVERITY_COLORS: Record<FindingSeverity, string> = { critical: '#f43f5e', high: '#fb923c', medium: '#fbbf24', low: '#a1a1aa' };
export const ACTION_COLORS: Record<ChangeAction, string> = { created: '#34d399', changed: '#fbbf24', deleted: '#f43f5e' };
export const ACTION_LABELS: Record<ChangeAction, string> = { created: 'Created', changed: 'Changed', deleted: 'Deleted' };

export const EDGE_STYLE: Record<EdgeKind, { color: string; width: number; dash?: string }> = {
  contains: { color: 'var(--color-zinc-700)', width: 1 },
  runs_on: { color: '#71717a', width: 1.2, dash: '4 3' },
  calls: { color: '#818cf8', width: 1.5 },
  routes: { color: '#a78bfa', width: 1.5 },
  uses: { color: '#71717a', width: 1.3 },
  attached: { color: '#71717a', width: 1.2, dash: '2 3' },
  replicates: { color: '#60a5fa', width: 1.4, dash: '6 3' },
};
/** The security finding mark (an SVG path centred on 0,0, about 10 by 12). */
export const SHIELD = 'M0,-5.5 L4.8,-3.7 L4.8,0.4 C4.8,3.4 2.6,5.2 0,6.2 C-2.6,5.2 -4.8,3.4 -4.8,0.4 L-4.8,-3.7 Z';

export const EDGE_LABELS: Record<EdgeKind, string> = {
  contains: 'Contains',
  runs_on: 'Runs on',
  calls: 'Calls',
  routes: 'Routes to',
  uses: 'Uses',
  attached: 'Attached',
  replicates: 'Replicates',
};

const HEALTH_RANK: Record<HealthStatus, number> = { unknown: 0, ok: 1, warn: 2, critical: 3 };
const SEVERITY_RANK: Record<FindingSeverity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
export const worseHealth = (a: HealthStatus | null, b: HealthStatus): HealthStatus => (a === null || HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a);
export const worseSeverity = (a: FindingSeverity | null, b: FindingSeverity): FindingSeverity => (a === null || SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a);

/** Heat colour of a metric ratio (0 → green, 1 → red), the host map palette. */
export function heatColor(ratio: number): string {
  const stops: Array<[number, [number, number, number]]> = [
    [0, [16, 185, 129]],
    [0.5, [234, 179, 8]],
    [0.75, [249, 115, 22]],
    [1, [239, 68, 68]],
  ];
  const r = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  let i = 0;
  while (i < stops.length - 2 && r > stops[i + 1]![0]) i++;
  const [r0, c0] = stops[i]!;
  const [r1, c1] = stops[i + 1]!;
  const t = (r - r0) / (r1 - r0 || 1);
  const c = c0.map((v, k) => Math.round(v + (c1[k]! - v) * t));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

// ---------------------------------------------------------------- formatting

export const categoryOf = (type: string): ResourceCategory => resourceTypeInfo(type).category;
export const typeLabel = (type: string) => resourceTypeInfo(type).label;

const SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹' };

/** Compact money for pills: $8, $412, $1.2k, $48k. */
export function shortMoney(v: number, currency = 'USD'): string {
  const s = SYMBOLS[currency] ?? `${currency} `;
  if (v > 0 && v < 1) return `<${s}1`;
  if (v < 1000) return `${s}${Math.round(v)}`;
  if (v < 10_000) return `${s}${(v / 1000).toFixed(1)}k`;
  if (v < 1_000_000) return `${s}${Math.round(v / 1000)}k`;
  return `${s}${(v / 1_000_000).toFixed(1)}M`;
}

export function formatMetric(v: number | null | undefined, unit: string): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (unit === '%') return `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
  if (unit === 'B/s') return `${formatBytes(v)}/s`;
  return v < 10 ? v.toFixed(2) : v.toFixed(1);
}

export const metricLabel = (m: HostMetric) => HOST_METRIC_INFO[m].label;

/** Diff values as one-line text. */
export function diffValue(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

// ---------------------------------------------------------------- small pieces

export function TypeIcon({ type, size = 16, className }: { type: string; size?: number; className?: string }) {
  const category = categoryOf(type);
  const Icon = CATEGORY_ICONS[category];
  return <Icon size={size} color={CATEGORY_COLORS[category]} className={clsx('shrink-0', className)} aria-hidden />;
}

const HEALTH_TONES = { ok: 'emerald', warn: 'amber', critical: 'rose', unknown: 'neutral' } as const;
const SEVERITY_TONES = { critical: 'rose', high: 'orange', medium: 'amber', low: 'slate' } as const;
const ACTION_TONES = { created: 'emerald', changed: 'amber', deleted: 'rose' } as const;

export const HealthBadge = ({ status }: { status: HealthStatus }) => <Badge tone={HEALTH_TONES[status]}>{HEALTH_LABELS[status]}</Badge>;
export const SeverityBadge = ({ severity }: { severity: FindingSeverity }) => (
  <Badge tone={SEVERITY_TONES[severity]} className="capitalize">
    {severity}
  </Badge>
);
export const ActionBadge = ({ action }: { action: ChangeAction }) => <Badge tone={ACTION_TONES[action]}>{ACTION_LABELS[action]}</Badge>;

/** A dot and a label, for legends. */
export function Swatch({ color, label, shape = 'dot' }: { color: string; label: string; shape?: 'dot' | 'square' | 'line' | 'ring' }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-400">
      <span
        className={clsx(
          'shrink-0',
          shape === 'dot' && 'size-2 rounded-full',
          shape === 'square' && 'size-2.5 rounded-sm',
          shape === 'line' && 'h-0.5 w-3.5 rounded',
          shape === 'ring' && 'size-2.5 rounded-full border-2',
        )}
        style={shape === 'ring' ? { borderColor: color } : { background: color }}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** Offset paging under a table: "51–100 of 1,204", previous and next. */
export function Pager({ offset, limit, total, onOffset }: { offset: number; limit: number; total: number; onOffset(offset: number): void }) {
  if (total <= limit && offset === 0) return null;
  const end = Math.min(total, offset + limit);
  return (
    <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(Math.min(total, offset + 1))}–{formatNumber(end)} of {formatNumber(total)}
      </span>
      <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))} aria-label="Previous page">
        Prev
      </Button>
      <Button size="xs" variant="ghost" disabled={end >= total} onClick={() => onOffset(offset + limit)} aria-label="Next page">
        Next
        <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );
}
