import { clsx } from 'clsx';
import { ArrowDownRight, ArrowUpRight, BellPlus, Minus } from 'lucide-react';
import { useCallback, useMemo, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { sourceLabel, type DeploymentStatus, type DoraBand, type LeadTimeBreakdown } from '@shared/devtools';
import { formatTagValue } from '@shared/metrics-query';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatDuration } from '../../lib/format';
import { useParam } from '../apm/util';

export const DEPLOY_STATUS: Record<DeploymentStatus, { label: string; tone: BadgeTone; color: string }> = {
  pending: { label: 'Pending', tone: 'slate', color: '#71717a' },
  running: { label: 'Deploying', tone: 'sky', color: '#38bdf8' },
  success: { label: 'Succeeded', tone: 'emerald', color: '#34d399' },
  failed: { label: 'Failed', tone: 'rose', color: '#fb7185' },
  canceled: { label: 'Canceled', tone: 'neutral', color: '#a1a1aa' },
};

export function DeployStatusBadge({ status }: { status: DeploymentStatus }) {
  const m = DEPLOY_STATUS[status];
  return (
    <Badge tone={m.tone}>
      <span className={clsx('size-1.5 rounded-full', status === 'running' && 'animate-pulse')} style={{ background: m.color }} />
      {m.label}
    </Badge>
  );
}

export const BAND_META: Record<DoraBand, { label: string; tone: BadgeTone; color: string }> = {
  elite: { label: 'Elite', tone: 'emerald', color: '#34d399' },
  high: { label: 'High', tone: 'sky', color: '#38bdf8' },
  medium: { label: 'Medium', tone: 'amber', color: '#fbbf24' },
  low: { label: 'Low', tone: 'rose', color: '#fb7185' },
};

export function BandBadge({ band, className }: { band: DoraBand | null; className?: string }) {
  if (!band) return <Badge tone="slate">No data</Badge>;
  const m = BAND_META[band];
  return (
    <Badge tone={m.tone} className={className} title={`DORA performance band: ${m.label}`}>
      {m.label}
    </Badge>
  );
}

export const LEAD_STAGES = [
  { key: 'codingMs', label: 'Coding', hint: 'First commit to pull request opened', color: '#38bdf8' },
  { key: 'reviewMs', label: 'Review', hint: 'Pull request opened to merged', color: '#a78bfa' },
  { key: 'waitingMs', label: 'Waiting', hint: 'Merged to deploy started', color: '#fbbf24' },
  { key: 'deployingMs', label: 'Deploying', hint: 'Deploy started to finished', color: '#34d399' },
] as const;

/** Human duration of a span of milliseconds ("3h 20m", "45s"). */
export function fmtSpan(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return formatDuration(ms / 1000);
}

/** The lead time of a deployment (or a median breakdown) as four coloured segments. */
export function LeadTimeBar({ breakdown, max, className, label = true }: { breakdown: LeadTimeBreakdown | null; max?: number; className?: string; label?: boolean }) {
  if (!breakdown || breakdown.totalMs <= 0) return <span className="text-xs text-zinc-600">—</span>;
  const width = max && max > 0 ? Math.max(4, Math.min(100, (breakdown.totalMs / max) * 100)) : 100;
  const parts = LEAD_STAGES.map((s) => ({ ...s, ms: Math.max(0, breakdown[s.key]) }));
  const sum = parts.reduce((a, p) => a + p.ms, 0) || 1;
  const title = [...parts.map((p) => `${p.label}: ${fmtSpan(p.ms)}`), `Lead time: ${fmtSpan(breakdown.totalMs)}`].join('\n');
  return (
    <div className={clsx('flex min-w-0 items-center gap-2', className)} title={title}>
      <div className="h-2 min-w-16 flex-1 rounded-full bg-zinc-800/60">
        <div className="flex h-full gap-px overflow-hidden rounded-full" style={{ width: `${width}%` }}>
          {parts.map((p) => (p.ms > 0 ? <div key={p.key} className="h-full" style={{ width: `${(p.ms / sum) * 100}%`, background: p.color }} /> : null))}
        </div>
      </div>
      {label && <span className="tabular w-14 shrink-0 text-right text-xs text-zinc-300">{fmtSpan(breakdown.totalMs)}</span>}
    </div>
  );
}

export function LeadStageLegend({ breakdown, className }: { breakdown?: LeadTimeBreakdown | null; className?: string }) {
  return (
    <div className={clsx('flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400', className)}>
      {LEAD_STAGES.map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5" title={s.hint}>
          <span className="size-2 rounded-sm" style={{ background: s.color }} />
          {s.label}
          {breakdown && <span className="tabular text-zinc-200">{fmtSpan(breakdown[s.key])}</span>}
        </span>
      ))}
    </div>
  );
}

export function ProviderBadge({ provider }: { provider: string }) {
  return <Badge tone="neutral">{sourceLabel(provider)}</Badge>;
}

/** Change of a metric against the previous period; `higherIsBetter` decides the colour. */
export function Trend({ value, previous, higherIsBetter, format }: { value: number | null; previous: number | null; higherIsBetter: boolean; format: (v: number) => string }) {
  if (value === null || previous === null) return <span className="text-xs text-zinc-600">No previous data</span>;
  const diff = value - previous;
  const rel = previous !== 0 ? (diff / Math.abs(previous)) * 100 : null;
  if (Math.abs(diff) < 1e-9 || (rel !== null && Math.abs(rel) < 0.5)) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
        <Minus className="size-3" />
        Same as previous period
      </span>
    );
  }
  const better = diff > 0 === higherIsBetter;
  const Icon = diff > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={clsx('inline-flex items-center gap-1 text-xs', better ? 'text-emerald-300' : 'text-rose-300')} title={`Previous period: ${format(previous)}`}>
      <Icon className="size-3.5" />
      {rel !== null ? `${Math.abs(rel) >= 100 ? Math.round(Math.abs(rel)) : Math.abs(rel).toFixed(0)}%` : format(Math.abs(diff))}
      <span className="text-zinc-500">vs previous</span>
    </span>
  );
}

// ---------------------------------------------------------------- "Monitor this" links

type TagValue = string | string[] | null | undefined | false;

/** A metric query (`p95:ci.pipeline.duration{repo:acme/web,branch:main}`) with quoted tag values. */
export function metricExpr(agg: string, metric: string, tags: Record<string, TagValue>, suffix = ''): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(tags)) {
    if (!v || (Array.isArray(v) && !v.length)) continue;
    if (Array.isArray(v)) parts.push(v.length === 1 ? `${k}:${formatTagValue(v[0]!)}` : `${k} IN (${v.map(formatTagValue).join(', ')})`);
    else parts.push(`${k}:${formatTagValue(v)}`);
  }
  return `${agg}:${metric}{${parts.length ? parts.join(', ') : '*'}}${suffix}`;
}

export const monitorLink = (expr: string) => `/monitors/new?type=metric&q=${encodeURIComponent(expr)}`;

export function MonitorThis({ expr, label = 'Monitor this', className }: { expr: string; label?: ReactNode; className?: string }) {
  return (
    <Link
      to={monitorLink(expr)}
      className={clsx('inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-accent-200', className)}
      title={`Create a monitor on ${expr}`}
      onClick={(e) => e.stopPropagation()}
    >
      <BellPlus className="size-3.5" />
      {label}
    </Link>
  );
}

// ---------------------------------------------------------------- URL list filters

export type ListParam = [string[], (v: string[]) => void];

/** A comma-separated list kept in the URL (`?repo=a,b`). */
export function useListParam(name: string): ListParam {
  const [raw, set] = useParam(name);
  const value = useMemo(() => (raw ? raw.split(',').filter(Boolean) : []), [raw]);
  return [value, (v) => set(v.length ? v.join(',') : null)];
}

/** Sets several URL params in one navigation (separate `useParam` setters in one event overwrite each other). */
export function useSetParams(): (patch: Record<string, string | null>) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (patch) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === '') next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
}
