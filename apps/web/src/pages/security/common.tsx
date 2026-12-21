import { clsx } from 'clsx';
import {
  Activity,
  Biohazard,
  Box,
  ChevronDown,
  ChevronRight,
  Database,
  ExternalLink,
  Gauge,
  Globe,
  Grid3x3,
  LayoutGrid,
  ListOrdered,
  Package,
  PlaneTakeoff,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Siren,
  Sparkles,
  Telescope,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import type { LogEntry } from '@shared/logs';
import {
  ARCHIVE_REASON_LABELS,
  ENTITY_TYPE_LABELS,
  MITRE_TACTIC_NAMES,
  MITRE_TECHNIQUE_NAMES,
  mitreUrl,
  SIEM_RULE_TYPE_META,
  SIEM_SEVERITIES,
  SIGNAL_STATUS_LABELS,
  type ArchiveReason,
  type SiemEntityType,
  type SiemHistogram,
  type SiemRuleType,
  type SiemSeverity,
  type SignalStatus,
} from '@shared/siem';
import { CodeBlock } from '../../components/data';
import { TimeseriesChart, type TimeseriesMarker } from '../../components/timeseries';
import { Badge, type BadgeTone } from '../../components/ui';

// ------------------------------------------------------------------------------------ severity & status

export const SEVERITY_STYLE: Record<SiemSeverity, { label: string; tone: BadgeTone; dot: string; color: string; text: string }> = {
  critical: { label: 'Critical', tone: 'rose', dot: 'bg-rose-500', color: '#f43f5e', text: 'text-rose-300' },
  high: { label: 'High', tone: 'orange', dot: 'bg-orange-500', color: '#f97316', text: 'text-orange-300' },
  medium: { label: 'Medium', tone: 'amber', dot: 'bg-amber-400', color: '#fbbf24', text: 'text-amber-300' },
  low: { label: 'Low', tone: 'sky', dot: 'bg-sky-400', color: '#38bdf8', text: 'text-sky-300' },
  info: { label: 'Info', tone: 'slate', dot: 'bg-zinc-400', color: '#a1a1aa', text: 'text-zinc-300' },
};

/** Most severe first. */
export const SEVERITIES_DESC: SiemSeverity[] = [...SIEM_SEVERITIES].reverse();

export function SeverityBadge({ severity, className }: { severity: SiemSeverity; className?: string }) {
  const s = SEVERITY_STYLE[severity] ?? SEVERITY_STYLE.info;
  return (
    <Badge tone={s.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', s.dot)} />
      {s.label}
    </Badge>
  );
}

export function SeverityDot({ severity, className }: { severity: SiemSeverity; className?: string }) {
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', SEVERITY_STYLE[severity]?.dot ?? 'bg-zinc-500', className)} />;
}

export const STATUS_STYLE: Record<SignalStatus, { tone: BadgeTone; dot: string }> = {
  open: { tone: 'rose', dot: 'bg-rose-400' },
  under_review: { tone: 'sky', dot: 'bg-sky-400' },
  archived: { tone: 'neutral', dot: 'bg-zinc-500' },
};

export function SignalStatusBadge({ status, reason, className }: { status: SignalStatus; reason?: ArchiveReason | null; className?: string }) {
  const s = STATUS_STYLE[status] ?? STATUS_STYLE.open;
  return (
    <Badge tone={s.tone} className={className} title={reason ? ARCHIVE_REASON_LABELS[reason] : undefined}>
      {SIGNAL_STATUS_LABELS[status] ?? status}
      {status === 'archived' && reason && <span className="font-normal text-zinc-400">· {ARCHIVE_REASON_LABELS[reason]}</span>}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------ rule types

export const RULE_TYPE_ICONS: Record<SiemRuleType, LucideIcon> = {
  threshold: Gauge,
  new_value: Sparkles,
  anomaly: Activity,
  impossible_travel: PlaneTakeoff,
  sequence: ListOrdered,
  threat_intel: Biohazard,
};

export function RuleTypeBadge({ type, className }: { type: SiemRuleType; className?: string }) {
  const Icon = RULE_TYPE_ICONS[type] ?? Gauge;
  return (
    <Badge tone="neutral" className={className} title={SIEM_RULE_TYPE_META[type]?.description} icon={<Icon />}>
      {SIEM_RULE_TYPE_META[type]?.label ?? type}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------ MITRE

export const tacticName = (id: string | null | undefined) => (id ? (MITRE_TACTIC_NAMES[id] ?? id) : '');
export const techniqueName = (id: string | null | undefined) => (id ? (MITRE_TECHNIQUE_NAMES[id] ?? id) : '');

/** ATT&CK technique (or tactic) with a link to its page on attack.mitre.org. */
export function MitreTag({ tactic, technique, compact, className }: { tactic?: string | null; technique?: string | null; compact?: boolean; className?: string }) {
  const id = technique || tactic;
  if (!id) return null;
  const name = technique ? techniqueName(technique) : tacticName(tactic);
  const title = [technique ? `${technique} ${name}` : null, tactic ? `Tactic: ${tacticName(tactic)} (${tactic})` : null].filter(Boolean).join('\n');
  return (
    <a
      href={mitreUrl(id)}
      target="_blank"
      rel="noreferrer"
      title={title}
      onClick={(e) => e.stopPropagation()}
      className={clsx(
        'inline-flex h-5 max-w-full min-w-0 shrink items-center gap-1 rounded-md bg-violet-500/10 px-1.5 text-[11px] font-medium text-violet-300 ring-1 ring-violet-500/25 ring-inset hover:bg-violet-500/20',
        className,
      )}
    >
      <span className="tabular shrink-0 font-mono text-[10px]">{id}</span>
      {!compact && <span className="truncate">{name}</span>}
    </a>
  );
}

// ------------------------------------------------------------------------------------ entities

export const ENTITY_ICONS: Record<SiemEntityType, LucideIcon> = { user: UserRound, ip: Globe, host: Server, service: Box, resource: Database };

// The value rides in the query string: the server sends any path whose last segment looks like a file
// (203.0.113.7, jane@acme.example) to the static handler, so a path segment would 404 on reload.
export const entityPath = (type: SiemEntityType, value: string) => `/security/entities/${type}?value=${encodeURIComponent(value)}`;

export function EntityChip({ type, value, link = true, count, className }: { type: SiemEntityType; value: string; link?: boolean; count?: number; className?: string }) {
  const Icon = ENTITY_ICONS[type] ?? Box;
  const inner = (
    <>
      <Icon className="size-3 shrink-0 text-zinc-500" />
      <span className={clsx('truncate', type === 'ip' && 'font-mono text-[11px]')}>{value}</span>
      {count !== undefined && <span className="tabular rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">{count}</span>}
    </>
  );
  const cls = clsx(
    'inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/80 px-1.5 text-xs text-zinc-300',
    link && 'transition-colors hover:border-zinc-600 hover:text-zinc-50',
    className,
  );
  if (!link) return <span className={cls} title={`${ENTITY_TYPE_LABELS[type]}: ${value}`}>{inner}</span>;
  return (
    <Link to={entityPath(type, value)} className={cls} title={`Investigate ${ENTITY_TYPE_LABELS[type].toLowerCase()} ${value}`} onClick={(e) => e.stopPropagation()}>
      {inner}
    </Link>
  );
}

// ------------------------------------------------------------------------------------ section header

type SecurityTab = 'overview' | 'signals' | 'rules' | 'mitre' | 'entities' | 'intel' | 'packs' | 'settings';

const TABS: Array<{ value: SecurityTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: '/security', icon: LayoutGrid },
  { value: 'signals', label: 'Signals', path: '/security/signals', icon: Siren },
  { value: 'rules', label: 'Detection rules', path: '/security/rules', icon: ShieldCheck },
  { value: 'mitre', label: 'MITRE ATT&CK', path: '/security/mitre', icon: Grid3x3 },
  { value: 'entities', label: 'Investigator', path: '/security/entities', icon: Telescope },
  { value: 'intel', label: 'Threat intel', path: '/security/intel', icon: Biohazard },
  { value: 'packs', label: 'Content packs', path: '/security/packs', icon: Package },
  { value: 'settings', label: 'Settings', path: '/security/settings', icon: Settings2 },
];

/** Title row of the security section: name, tabs and page actions. */
export function SecurityHeader({ tab, actions, children }: { tab: SecurityTab; actions?: ReactNode; children?: ReactNode }) {
  const location = useLocation();
  // Keep the time range when moving between views that share one.
  const keep = new URLSearchParams(location.search);
  const range = ['t', 'from', 'to'].filter((k) => keep.has(k)).map((k) => `${k}=${encodeURIComponent(keep.get(k)!)}`);
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <ShieldAlert className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Cloud SIEM</h1>
        </div>
        <nav className="-mb-px flex items-center gap-0.5 self-end overflow-x-auto" aria-label="Security views">
          {TABS.map((t) => {
            const active = t.value === tab;
            const Icon = t.icon;
            const shareRange = range.length > 0 && ['overview', 'signals', 'mitre', 'entities'].includes(t.value);
            return (
              <Link
                key={t.value}
                to={shareRange ? `${t.path}?${range.join('&')}` : t.path}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium whitespace-nowrap transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

// ------------------------------------------------------------------------------------ URL state

/** A single search param (removed when empty or equal to the fallback). */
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

/** A comma-separated list in a search param, limited to `allowed` when given. */
export function useListParam<T extends string = string>(name: string, allowed?: readonly T[]): [T[], (v: T[]) => void, (v: T) => void] {
  const [raw, setRaw] = useParam(name);
  const list = useMemo(
    () =>
      raw
        .split(',')
        .map((v) => v.trim())
        .filter((v): v is T => v !== '' && (!allowed || (allowed as readonly string[]).includes(v))),
    [raw, allowed],
  );
  const set = useCallback((v: T[]) => setRaw(v.length ? v.join(',') : null), [setRaw]);
  const toggle = useCallback((v: T) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]), [list, set]);
  return [list, set, toggle];
}

// ------------------------------------------------------------------------------------ links

export function logsUrl(query: string | null | undefined, from?: number, to?: number, logId?: string): string {
  const p = new URLSearchParams();
  if (query) p.set('q', query);
  if (from !== undefined && to !== undefined) {
    p.set('from', String(Math.floor(from)));
    p.set('to', String(Math.ceil(to)));
  }
  if (logId) p.set('log', logId);
  const s = p.toString();
  return s ? `/logs?${s}` : '/logs';
}

export const signalPath = (id: string) => `/security/signals/${encodeURIComponent(id)}`;
export const rulePath = (id: string) => `/security/rules/${encodeURIComponent(id)}`;

// ------------------------------------------------------------------------------------ charts

/** Signals per bucket, stacked by severity. */
export function SignalHistogramChart({
  data,
  from,
  to,
  height = 140,
  loading,
  onZoom,
  markers,
}: {
  data: SiemHistogram | undefined;
  from: number;
  to: number;
  height?: number;
  loading?: boolean;
  onZoom?: (from: number, to: number) => void;
  markers?: TimeseriesMarker[];
}) {
  const series = useMemo(() => {
    if (!data) return [];
    const present = SEVERITIES_DESC.filter((s) => data.buckets.some((b) => b.counts[s] > 0));
    return present.map((s) => ({
      key: s,
      label: SEVERITY_STYLE[s].label,
      color: SEVERITY_STYLE[s].color,
      points: data.buckets.map((b) => [b.t, b.counts[s]] as [number, number]),
    }));
  }, [data]);
  return (
    <TimeseriesChart
      series={series}
      type="bars"
      stacked
      height={height}
      from={from}
      to={to}
      loading={loading}
      onZoom={onZoom}
      markers={markers}
      legend="always"
      emptyLabel="No signals in this time range"
    />
  );
}

// ------------------------------------------------------------------------------------ logs

const LOG_DOT: Record<string, string> = {
  critical: 'bg-rose-600',
  error: 'bg-red-400',
  warn: 'bg-amber-400',
  info: 'bg-sky-400/80',
  debug: 'bg-zinc-400/70',
  trace: 'bg-zinc-600',
};

const LOG_TIME = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function formatLogTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : LOG_TIME.format(d).replace(',', '');
}

/** Compact list of matching logs; a row expands to its attributes. */
export function LogSamples({ logs, empty = 'No matching logs', max, compact }: { logs: LogEntry[]; empty?: ReactNode; max?: number; compact?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const shown = max ? logs.slice(0, max) : logs;
  if (!shown.length) return <div className="px-4 py-6 text-center text-xs text-zinc-500">{empty}</div>;
  return (
    <ul className="divide-y divide-zinc-800/60">
      {shown.map((log, i) => {
        const key = `${log.id}:${i}`;
        const expanded = open === key;
        const ts = Date.parse(log.timestamp);
        return (
          <li key={key} className="min-w-0">
            <button
              type="button"
              onClick={() => setOpen(expanded ? null : key)}
              aria-expanded={expanded}
              className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 px-4 py-1.5 text-left text-xs hover:bg-zinc-800/30"
            >
              {expanded ? <ChevronDown className="size-3 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3 shrink-0 text-zinc-600" />}
              <span className={clsx('size-1.5 shrink-0 rounded-full', LOG_DOT[log.status] ?? 'bg-sky-400/80')} title={log.status} />
              <span className="tabular w-[7.5rem] shrink-0 font-mono text-[11px] text-zinc-500">{formatLogTime(log.timestamp)}</span>
              {!compact && (log.source || log.service) && (
                <span className="hidden w-28 shrink-0 truncate text-[11px] text-zinc-400 sm:block" title={[log.source, log.service].filter(Boolean).join(' · ')}>
                  {log.source || log.service}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-200">{log.message || <span className="text-zinc-600">(no message)</span>}</span>
            </button>
            {expanded && (
              <div className="flex flex-col gap-2 border-t border-zinc-800/60 bg-zinc-950/40 px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500">
                  {log.host && <span>host: <span className="text-zinc-300">{log.host}</span></span>}
                  {log.service && <span>service: <span className="text-zinc-300">{log.service}</span></span>}
                  {log.source && <span>source: <span className="text-zinc-300">{log.source}</span></span>}
                  {log.env && <span>env: <span className="text-zinc-300">{log.env}</span></span>}
                  {log.id && Number.isFinite(ts) && (
                    <Link to={logsUrl('', ts - 5 * 60_000, ts + 5 * 60_000, log.id)} className="ml-auto inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
                      Open in Log Explorer <ExternalLink className="size-3" />
                    </Link>
                  )}
                </div>
                <CodeBlock code={JSON.stringify({ message: log.message, attributes: log.attributes, tags: log.tags }, null, 2)} className="max-h-80 overflow-y-auto" />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ------------------------------------------------------------------------------------ misc

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export function formatMinutes(min: number): string {
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'}`;
  return `${min} minute${min === 1 ? '' : 's'}`;
}

/** Small uppercase label used above facet groups and side panels. */
export function MiniLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

// ------------------------------------------------------------------------------------ facets

export function FacetRow({ checked, onClick, children, count }: { checked: boolean; onClick: () => void; children: ReactNode; count?: number }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onClick}
      className={clsx(
        'focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] transition-colors',
        checked ? 'bg-accent-500/10 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
        !checked && !count && 'opacity-60',
      )}
    >
      <span
        className={clsx(
          'flex size-3.5 shrink-0 items-center justify-center rounded border',
          checked ? 'border-accent-400 bg-accent-500 text-white' : 'border-zinc-600 bg-zinc-900',
        )}
      >
        {checked && (
          <svg viewBox="0 0 12 12" className="size-2.5" aria-hidden>
            <path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">{children}</span>
      <span className="tabular shrink-0 text-[11px] text-zinc-500">{count === undefined ? '' : count}</span>
    </button>
  );
}

/** A titled group of facet rows that shows the first few values and expands to the rest. */
export function FacetGroup({ title, children, onClear, active }: { title: string; children: ReactNode[]; onClear?: () => void; active?: boolean }) {
  const [all, setAll] = useState(false);
  const LIMIT = 6;
  const shown = all ? children : children.slice(0, LIMIT);
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center justify-between px-2 pb-1">
        <MiniLabel>{title}</MiniLabel>
        {active && onClear && (
          <button type="button" onClick={onClear} className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-200">
            Clear
          </button>
        )}
      </div>
      {children.length === 0 ? <div className="px-2 py-1 text-xs text-zinc-600">None in range</div> : shown}
      {children.length > LIMIT && (
        <button type="button" onClick={() => setAll((v) => !v)} className="cursor-pointer px-2 py-1 text-left text-[11px] text-zinc-500 hover:text-zinc-200">
          {all ? 'Show less' : `Show ${children.length - LIMIT} more`}
        </button>
      )}
    </div>
  );
}
