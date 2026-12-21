import { clsx } from 'clsx';
import {
  Box,
  CircleDashed,
  CircleDot,
  Cloud,
  Cylinder,
  Database,
  FlaskConical,
  Flame,
  Hexagon,
  Layers,
  Snowflake,
  Waves,
  Wind,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link, NavLink, useSearchParams } from 'react-router';
import type { AssertionStatus, DataRunMini, DataRunState, DataSeverity, DatasetRow } from '@shared/dataobs';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatDateTime } from '../../lib/format';

export const BASE = '/data-observability';

export const jobPath = (id: string) => `${BASE}/jobs/${id}`;
export const runPath = (id: string) => `${BASE}/runs/${id}`;
export const datasetPath = (id: string) => `${BASE}/datasets/${id}`;
export const lineagePath = (focus?: string) => (focus ? `${BASE}/lineage?focus=${encodeURIComponent(focus)}` : `${BASE}/lineage`);

// ------------------------------------------------------------------------------------------ nav

const NAV = [
  { to: BASE, label: 'Overview', end: true },
  { to: `${BASE}/jobs`, label: 'Jobs' },
  { to: `${BASE}/datasets`, label: 'Datasets' },
  { to: `${BASE}/lineage`, label: 'Lineage' },
  { to: `${BASE}/monitors`, label: 'Monitors' },
  { to: `${BASE}/issues`, label: 'Issues' },
  { to: `${BASE}/warehouses`, label: 'Warehouses' },
  { to: `${BASE}/setup`, label: 'Setup' },
];

export function DataNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Data observability">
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

// ------------------------------------------------------------------------------------------ url state

/**
 * One query-string parameter as state; empty values are removed from the URL. The update starts
 * from the live URL rather than react-router's last-render params, so a handler can set several
 * parameters in a row (a filter, then `offset`) without the later call dropping the earlier one.
 */
export function useParam(key: string, fallback = ''): [string, (v: string | number | null | undefined) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(key) ?? fallback;
  const set = useCallback(
    (v: string | number | null | undefined) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(typeof window === 'undefined' ? prev : window.location.search);
          if (v === null || v === undefined || v === '' || String(v) === fallback) next.delete(key);
          else next.set(key, String(v));
          return next;
        },
        { replace: true },
      ),
    [key, fallback, setParams],
  );
  return [value, set];
}

// ------------------------------------------------------------------------------------------ states

export const RUN_STATE_META: Record<DataRunState, { label: string; tone: BadgeTone; bar: string; dot: string; text: string }> = {
  success: { label: 'Success', tone: 'emerald', bar: 'bg-emerald-500', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  failed: { label: 'Failed', tone: 'rose', bar: 'bg-rose-500', dot: 'bg-rose-400', text: 'text-rose-300' },
  running: { label: 'Running', tone: 'sky', bar: 'bg-sky-500', dot: 'bg-sky-400', text: 'text-sky-300' },
  aborted: { label: 'Aborted', tone: 'amber', bar: 'bg-amber-500', dot: 'bg-amber-400', text: 'text-amber-300' },
  other: { label: 'Other', tone: 'neutral', bar: 'bg-zinc-500', dot: 'bg-zinc-400', text: 'text-zinc-300' },
};

/** SVG fill colors for the charts (Tailwind 400/500 shades). */
export const RUN_STATE_FILL: Record<DataRunState, string> = {
  success: '#10b981',
  failed: '#f43f5e',
  running: '#0ea5e9',
  aborted: '#f59e0b',
  other: '#71717a',
};

export function RunStateBadge({ state, className }: { state: DataRunState | null; className?: string }) {
  if (!state) return <Badge className={className}>Never ran</Badge>;
  const m = RUN_STATE_META[state];
  return (
    <Badge tone={m.tone} className={className} icon={state === 'running' ? <span className="size-1.5 animate-pulse rounded-full bg-sky-400" /> : undefined}>
      {m.label}
    </Badge>
  );
}

export function StateDot({ state, className }: { state: DataRunState | null; className?: string }) {
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', state ? RUN_STATE_META[state].dot : 'bg-zinc-600', className)} />;
}

const HEALTH_META: Record<DatasetRow['health'], { label: string; tone: BadgeTone }> = {
  ok: { label: 'Healthy', tone: 'emerald' },
  stale: { label: 'Stale', tone: 'amber' },
  failing: { label: 'Failing', tone: 'rose' },
  unknown: { label: 'Unknown', tone: 'neutral' },
};

export function HealthBadge({ health, className }: { health: DatasetRow['health']; className?: string }) {
  const m = HEALTH_META[health];
  return (
    <Badge tone={m.tone} className={className}>
      {m.label}
    </Badge>
  );
}

const SEVERITY_TONE: Record<DataSeverity, BadgeTone> = { critical: 'rose', high: 'orange', warning: 'amber', info: 'sky' };

export function DataSeverityBadge({ severity, className }: { severity: DataSeverity; className?: string }) {
  return (
    <Badge tone={SEVERITY_TONE[severity] ?? 'neutral'} className={clsx('capitalize', className)}>
      {severity}
    </Badge>
  );
}

const ASSERTION_TONE: Record<AssertionStatus, BadgeTone> = { pass: 'emerald', fail: 'rose', warn: 'amber', error: 'rose', skipped: 'neutral' };
export const ASSERTION_FILL: Record<AssertionStatus, string> = { pass: '#10b981', fail: '#f43f5e', warn: '#f59e0b', error: '#e11d48', skipped: '#52525b' };

export function AssertionBadge({ status }: { status: AssertionStatus }) {
  return (
    <Badge tone={ASSERTION_TONE[status]} className="capitalize">
      {status}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------------ integrations

const INTEGRATIONS: Record<string, { label: string; icon: LucideIcon; color: string }> = {
  airflow: { label: 'Airflow', icon: Wind, color: 'text-sky-300' },
  dbt: { label: 'dbt', icon: Layers, color: 'text-orange-300' },
  spark: { label: 'Spark', icon: Flame, color: 'text-amber-300' },
  dagster: { label: 'Dagster', icon: Hexagon, color: 'text-violet-300' },
  flink: { label: 'Flink', icon: Waves, color: 'text-pink-300' },
  trino: { label: 'Trino', icon: Workflow, color: 'text-teal-300' },
  great_expectations: { label: 'Great Expectations', icon: FlaskConical, color: 'text-emerald-300' },
  custom: { label: 'Custom', icon: CircleDot, color: 'text-zinc-300' },
};

export function integrationLabel(integration: string): string {
  return INTEGRATIONS[integration]?.label ?? (integration || 'Unknown');
}

export function IntegrationIcon({ integration, className }: { integration: string; className?: string }) {
  const meta = INTEGRATIONS[integration];
  const Icon = meta?.icon ?? CircleDashed;
  return (
    <span title={integrationLabel(integration)} className={clsx('inline-flex shrink-0', meta?.color ?? 'text-zinc-400', className)}>
      <Icon className="size-4" />
    </span>
  );
}

export function IntegrationBadge({ integration }: { integration: string }) {
  const meta = INTEGRATIONS[integration];
  const Icon = meta?.icon ?? CircleDashed;
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-md bg-zinc-800/80 px-1.5 text-[11px] font-medium text-zinc-300 ring-1 ring-zinc-700/60 ring-inset">
      <Icon className={clsx('size-3', meta?.color)} />
      {integrationLabel(integration)}
    </span>
  );
}

const PLATFORMS: Record<string, { label: string; icon: LucideIcon; color: string }> = {
  postgres: { label: 'Postgres', icon: Database, color: 'text-sky-300' },
  redshift: { label: 'Redshift', icon: Database, color: 'text-rose-300' },
  snowflake: { label: 'Snowflake', icon: Snowflake, color: 'text-cyan-300' },
  bigquery: { label: 'BigQuery', icon: Cloud, color: 'text-blue-300' },
  s3: { label: 'S3', icon: Cylinder, color: 'text-amber-300' },
  gcs: { label: 'GCS', icon: Cylinder, color: 'text-blue-300' },
  azure: { label: 'Azure', icon: Cylinder, color: 'text-sky-300' },
  file: { label: 'File', icon: Box, color: 'text-zinc-300' },
  hdfs: { label: 'HDFS', icon: Cylinder, color: 'text-amber-300' },
  mysql: { label: 'MySQL', icon: Database, color: 'text-orange-300' },
  mssql: { label: 'SQL Server', icon: Database, color: 'text-rose-300' },
  kafka: { label: 'Kafka', icon: Waves, color: 'text-zinc-200' },
  trino: { label: 'Trino', icon: Workflow, color: 'text-teal-300' },
  dbt: { label: 'dbt', icon: Layers, color: 'text-orange-300' },
};

export function platformLabel(platform: string): string {
  return PLATFORMS[platform]?.label ?? platform;
}

export function PlatformIcon({ platform, className }: { platform: string; className?: string }) {
  const meta = PLATFORMS[platform];
  const Icon = meta?.icon ?? Database;
  return (
    <span title={platformLabel(platform)} className={clsx('inline-flex shrink-0', meta?.color ?? 'text-zinc-400', className)}>
      <Icon className="size-4" />
    </span>
  );
}

// ------------------------------------------------------------------------------------------ formatting

/** Issue entity label: dataset issues store `namespace/name`, so drop the namespace (`postgres://host:5432/`, `bigquery/`, …). */
export function entityLabel(kind: string, name: string): string {
  if (kind !== 'dataset') return name;
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(name) ?? /^[^/:]+\/(.+)$/.exec(name);
  return m?.[1] ?? name;
}

/** The word alone, singular or plural, for labels that print (and format) the count themselves. */
export const noun = (n: number, word: string, plural = `${word}s`): string => (n === 1 ? word : plural);

/** Duration in milliseconds: "850ms", "12.4s", "4m 10s", "1h 5m". */
export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${Math.round(s % 60) ? ` ${Math.round(s % 60)}s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function fmtMinutes(min: number | null | undefined): string {
  if (min === null || min === undefined) return '—';
  return fmtMs(min * 60_000);
}

/** A success rate already in 0–100. */
export function fmtRate(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

export function rateTone(pct: number | null | undefined): string {
  if (pct === null || pct === undefined) return 'text-zinc-500';
  return pct >= 99 ? 'text-emerald-300' : pct >= 90 ? 'text-amber-300' : 'text-rose-300';
}

// ------------------------------------------------------------------------------------------ run strip

/** The last runs of a job as a strip of bars: height = duration, color = state. Newest on the right. */
export function RunStrip({ runs, slots = 20, className }: { runs: DataRunMini[]; slots?: number; className?: string }) {
  const list = runs.slice(-slots);
  const max = Math.max(1, ...list.map((r) => r.durationMs ?? 0));
  const pad = slots - list.length;
  return (
    <div className={clsx('flex h-6 items-end gap-[2px]', className)} aria-label={`${list.length} recent runs`}>
      {Array.from({ length: pad }, (_, i) => (
        <span key={`pad-${i}`} className="h-1 w-[5px] rounded-[1px] bg-zinc-800" />
      ))}
      {list.map((r) => {
        const h = r.durationMs ? Math.max(18, Math.round((r.durationMs / max) * 100)) : 30;
        return (
          <Link
            key={r.id}
            to={runPath(r.id)}
            onClick={(e) => e.stopPropagation()}
            title={`${RUN_STATE_META[r.state].label} · ${r.startedAt ? formatDateTime(r.startedAt) : 'no start time'} · ${fmtMs(r.durationMs)}`}
            className={clsx('w-[5px] rounded-[1px] opacity-85 transition-opacity hover:opacity-100', RUN_STATE_META[r.state].bar)}
            style={{ height: `${h}%` }}
          />
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ misc

export function Owner({ owner }: { owner: string }) {
  return owner ? <span className="text-zinc-300">{owner}</span> : <span className="text-zinc-600">No owner</span>;
}

export function Tags({ tags, max = 4 }: { tags: string[]; max?: number }) {
  if (!tags.length) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {tags.slice(0, max).map((t) => (
        <Badge key={t} tone="slate">
          {t}
        </Badge>
      ))}
      {tags.length > max && <Badge>+{tags.length - max}</Badge>}
    </span>
  );
}

/** A small titled block inside a card. */
export function Mini({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('min-w-0', className)}>
      <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-1 text-[13px] text-zinc-200">{children}</div>
    </div>
  );
}

export function JobLink({ id, name, className }: { id: string; name: string; className?: string }) {
  return (
    <Link to={jobPath(id)} className={clsx('truncate font-medium text-zinc-100 hover:text-accent-200', className)} title={name}>
      {name}
    </Link>
  );
}

export function DatasetLink({ id, name, className }: { id: string; name: string; className?: string }) {
  return (
    <Link to={datasetPath(id)} className={clsx('truncate font-mono text-[12px] text-zinc-100 hover:text-accent-200', className)} title={name}>
      {name}
    </Link>
  );
}
