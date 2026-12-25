/**
 * Light insight helpers (labels, links, badges, one-line rows) without chart dependencies, so the
 * overview, the sidebar and the APM pages can use them without loading recharts.
 */
import { clsx } from 'clsx';
import {
  Activity,
  Bug,
  ChevronRight,
  FileWarning,
  Fingerprint,
  Rocket,
  Timer,
  TriangleAlert,
  VolumeX,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { INSIGHT_KIND_LABELS, type Insight, type InsightKind, type InsightRef, type InsightSeverity, type InsightUnit } from '@shared/insights';
import { formatSearchTerm } from '@shared/search';
import { SEVERITY_META } from '../../components/status';
import { Badge } from '../../components/ui';
import { formatCompact, formatTime, relativeTime, pluralize } from '../../lib/format';
import { formatDur, formatErrorRate, formatRps, ServiceChip, servicePath } from '../apm/util';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ------------------------------------------------------------------------------------------ meta

export const KIND_ICONS: Record<InsightKind, LucideIcon> = {
  error_rate: TriangleAlert,
  latency: Timer,
  throughput: Activity,
  error_issue: Bug,
  log_errors: FileWarning,
  log_pattern: Fingerprint,
  deployment: Rocket,
};

export const kindLabel = (k: InsightKind | string) => INSIGHT_KIND_LABELS[k as InsightKind] ?? k;

/** Chart colours per severity (the badges use the shared SEVERITY_META tones). */
export const SEVERITY_COLORS: Record<InsightSeverity, string> = {
  critical: '#f43f5e',
  high: '#f97316',
  warning: '#fbbf24',
  info: '#38bdf8',
};

export const insightPath = (id: string) => `/insights/${id}`;

export function formatInsightValue(v: number | null | undefined, unit: InsightUnit | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  switch (unit) {
    case 'percent':
      return formatErrorRate(v);
    case 'ms':
      return formatDur(v);
    case 'rps':
      return formatRps(v);
    default:
      return formatCompact(Math.round(v * 10) / 10);
  }
}

/** Axis ticks: shorter than the tooltip values. */
export function formatAxis(v: number, unit: InsightUnit | null | undefined): string {
  if (!Number.isFinite(v)) return '';
  if (unit === 'percent') return `${formatCompact(Math.round(v * 100) / 100)}%`;
  if (unit === 'ms') return v === 0 ? '0' : formatDur(v);
  if (unit === 'rps') return `${formatCompact(Math.round(v * 100) / 100)}/s`;
  return formatCompact(v);
}

/** "for 23 min", "for 2 h 5 min". */
export function formatSpan(ms: number): string {
  const m = Math.max(1, Math.round(ms / MINUTE));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} d`;
}

/** End of an insight's anomaly (now while it is active). */
export const insightEnd = (i: Pick<Insight, 'active' | 'resolvedAt' | 'lastSeenAt'>, now = Date.now()) => (i.active ? now : (i.resolvedAt ?? i.lastSeenAt));

export function KindIcon({ kind, className }: { kind: InsightKind; className?: string }) {
  const Icon = KIND_ICONS[kind] ?? Activity;
  return <Icon className={clsx(!/(^|\s)size-/.test(className ?? '') && 'size-4', 'shrink-0', className)} />;
}

export function SeverityPill({ severity, className }: { severity: InsightSeverity; className?: string }) {
  const meta = SEVERITY_META[severity] ?? SEVERITY_META.info;
  return (
    <Badge tone={meta.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', meta.bar)} />
      {meta.label}
    </Badge>
  );
}

/** Open (ongoing or recovering), resolved or dismissed. */
export function InsightStatusBadge({
  insight,
  className,
}: {
  insight: Pick<Insight, 'status' | 'active' | 'lastSeenAt'> | Pick<InsightRef, 'status'>;
  className?: string;
}) {
  if (insight.status === 'resolved')
    return (
      <Badge tone="emerald" className={className}>
        <span className="size-1.5 rounded-full bg-emerald-400" />
        Resolved
      </Badge>
    );
  if (insight.status === 'dismissed')
    return (
      <Badge tone="slate" className={className}>
        Dismissed
      </Badge>
    );
  const full = 'active' in insight ? insight : null;
  const recovering = full && full.active && Date.now() - full.lastSeenAt > 3 * MINUTE;
  return (
    <Badge tone={recovering ? 'amber' : 'rose'} className={className} title={recovering ? 'Back within the expected range; resolves automatically if it stays there' : undefined}>
      <span className="relative inline-flex size-1.5">
        {!recovering && <span className="absolute inset-0 animate-ping rounded-full bg-rose-400 opacity-60" />}
        <span className={clsx('relative size-1.5 rounded-full', recovering ? 'bg-amber-400' : 'bg-rose-400')} />
      </span>
      {recovering ? 'Recovering' : 'Ongoing'}
    </Badge>
  );
}

export function MutedBadge({ className }: { className?: string }) {
  return (
    <Badge tone="slate" icon={<VolumeX />} className={className} title="Matches an active mute: not paged and hidden from the default feed">
      Muted
    </Badge>
  );
}

// ------------------------------------------------------------------------------------------ links

const rangeParams = (from: number, to: number) => `from=${Math.floor(from)}&to=${Math.ceil(to)}`;

/** Traces explorer filtered by `query` around an insight. */
export function tracesLink(query: string, from: number, to: number) {
  return `/apm/traces?q=${encodeURIComponent(query)}&${rangeParams(from, to)}`;
}

export function logsLink(query: string, from: number, to: number, logId?: number) {
  return `/logs?q=${encodeURIComponent(query)}&${rangeParams(from, to)}${logId ? `&log=${logId}` : ''}`;
}

export function serviceLink(service: string, env: string | null | undefined, from?: number, to?: number, extra = '') {
  const qs = [env ? `env=${encodeURIComponent(env)}` : '', from && to ? rangeParams(from, to) : '', extra].filter(Boolean).join('&');
  return `${servicePath(service)}${qs ? `?${qs}` : ''}`;
}

/** Span search clause for a service (and env / endpoint). */
export function spanScopeQuery(service: string, env?: string | null, resource?: string | null) {
  return [formatSearchTerm('service', service), env ? formatSearchTerm('env', env) : null, resource ? formatSearchTerm('resource_name', resource) : null].filter(Boolean).join(' ');
}

/** Range around an insight: an hour before it started until 30 minutes after it ended. */
export function insightRange(i: Pick<Insight, 'startedAt' | 'active' | 'resolvedAt' | 'lastSeenAt'>, now = Date.now()): { from: number; to: number } {
  const end = insightEnd(i, now);
  return { from: i.startedAt - HOUR, to: Math.min(now, Math.max(end + 30 * MINUTE, i.startedAt + 30 * MINUTE)) };
}

// ------------------------------------------------------------------------------------------ rows

/** "checkout · env:prod · GET /cart" */
export function InsightScope({ insight, link = true, className }: { insight: Pick<InsightRef, 'service' | 'env' | 'resource'>; link?: boolean; className?: string }) {
  return (
    <span className={clsx('flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-400', className)}>
      {insight.service && <ServiceChip service={insight.service} to={link ? serviceLink(insight.service, insight.env) : undefined} className="text-zinc-300" />}
      {insight.env && <span className="font-mono text-[11px] text-zinc-500">env:{insight.env}</span>}
      {insight.resource && <span className="truncate font-mono text-[11px] text-zinc-400">{insight.resource}</span>}
    </span>
  );
}

export interface EpisodeGroup {
  /** The episode to link to: the open one, else the latest. */
  ref: InsightRef;
  /** Every episode, oldest first. */
  episodes: InsightRef[];
}

/**
 * Groups story insights by key, so an anomaly that resolved and came back during the story is one
 * entry with several episodes. `exceptKey` drops the episodes of the insight being shown.
 */
export function groupEpisodes(refs: InsightRef[], exceptKey?: string): EpisodeGroup[] {
  const groups = new Map<string, InsightRef[]>();
  for (const r of refs) {
    if (r.key === exceptKey) continue;
    const list = groups.get(r.key);
    if (list) list.push(r);
    else groups.set(r.key, [r]);
  }
  return [...groups.values()].map((list) => {
    const episodes = [...list].sort((a, b) => a.startedAt - b.startedAt);
    return { ref: episodes.find((e) => e.status === 'open') ?? episodes[episodes.length - 1]!, episodes };
  });
}

/** "×2" next to an insight that was anomalous more than once in its story. */
export function EpisodesPill({ episodes, className }: { episodes: InsightRef[]; className?: string }) {
  if (episodes.length < 2) return null;
  const spans = episodes.map((e) => `${formatTime(e.startedAt)}–${e.resolvedAt ? formatTime(e.resolvedAt) : 'now'}`).join(', ');
  return (
    <span title={`Anomalous ${pluralize(episodes.length, 'time')} in this story: ${spans}`} className={clsx('tabular shrink-0 rounded bg-zinc-800 px-1 py-px text-[10px] font-medium text-zinc-400', className)}>
      ×{episodes.length}
    </span>
  );
}

/** Compact one-line insight (overview card, service page strip, story members). */
export function InsightLine({
  insight,
  extra,
  showService = true,
  className,
}: {
  insight: InsightRef & Partial<Pick<Insight, 'cause' | 'active' | 'lastSeenAt'>>;
  extra?: ReactNode;
  showService?: boolean;
  className?: string;
}) {
  const meta = SEVERITY_META[insight.severity] ?? SEVERITY_META.info;
  return (
    <Link
      to={insightPath(insight.id)}
      className={clsx('group flex min-w-0 items-start gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/40', className)}
    >
      <span className={clsx('mt-1 h-8 w-1 shrink-0 rounded-full', insight.status === 'open' ? meta.bar : 'bg-zinc-700')} />
      <KindIcon kind={insight.kind} className={clsx('mt-0.5', insight.status === 'open' ? 'text-zinc-300' : 'text-zinc-500')} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-zinc-100 group-hover:text-zinc-50">{insight.title}</div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-zinc-500">
          {showService && insight.service && <ServiceChip service={insight.service} className="text-zinc-400" />}
          <span>{relativeTime(insight.startedAt)}</span>
          {insight.cause && (
            <span title={insight.cause} className="truncate text-zinc-400">
              {insight.cause}
            </span>
          )}
        </div>
      </div>
      {extra}
      <ChevronRight className="mt-1 size-4 shrink-0 text-zinc-600 group-hover:text-zinc-400" />
    </Link>
  );
}

