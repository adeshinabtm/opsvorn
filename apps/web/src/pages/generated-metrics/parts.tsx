// Shared pieces of the generated metrics pages: badges, links, the usage sparkline, backfill
// progress and the "Add to dashboard" dialog.
import { clsx } from 'clsx';
import { LayoutDashboard, MonitorSmartphone, Plus, ScrollText, Waypoints } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { defaultWidgetOptions, firstFreeSpot, uniqueWidgetId, type DashboardInput, type Widget } from '@shared/dashboards';
import {
  GENMETRIC_SOURCE_LABELS,
  genMetricKind,
  genMetricQuery,
  genMetricTagKey,
  type GenMetricBackfill,
  type GenMetricDefinition,
  type GenMetricListItem,
  type GenMetricSource,
  type GenMetricStatus,
} from '@shared/genmetrics';
import { Field, Input, Select } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { dashboardsApi, useDashboards } from '../dashboards/api';
import { dashboardInput } from '../dashboards/lib';

export const STATUS_META: Record<GenMetricStatus, { label: string; tone: BadgeTone; hint: string }> = {
  active: { label: 'Active', tone: 'emerald', hint: 'Counting every matching event as it is ingested' },
  over_limit: { label: 'Over limit', tone: 'amber', hint: 'New groups beyond the cardinality limit are folded into "other"' },
  disabled: { label: 'Disabled', tone: 'slate', hint: 'Not counting: no new points are written' },
  backfilling: { label: 'Backfilling', tone: 'sky', hint: 'Recomputing stored data from before the metric existed' },
};

export function StatusBadge({ status, className }: { status: GenMetricStatus; className?: string }) {
  const m = STATUS_META[status];
  return (
    <Badge tone={m.tone} title={m.hint} className={className}>
      {status === 'backfilling' && <span className="size-1.5 animate-pulse rounded-full bg-sky-300" />}
      {m.label}
    </Badge>
  );
}

export const SOURCE_ICONS: Record<GenMetricSource, ReactNode> = {
  logs: <ScrollText />,
  spans: <Waypoints />,
  rum: <MonitorSmartphone />,
};

export function SourceBadge({ source, className }: { source: GenMetricSource; className?: string }) {
  return (
    <Badge tone={source === 'logs' ? 'sky' : source === 'spans' ? 'violet' : 'orange'} icon={SOURCE_ICONS[source]} className={className}>
      {GENMETRIC_SOURCE_LABELS[source]}
    </Badge>
  );
}

export function KindBadge({ def, className }: { def: Pick<GenMetricDefinition, 'measure'>; className?: string }) {
  const kind = genMetricKind(def.measure);
  return (
    <Badge tone={kind === 'count' ? 'emerald' : 'violet'} className={className}>
      {kind}
    </Badge>
  );
}

/** Group-by fields as chips, shown with the tag key they are stored under. */
export function GroupByChips({ groupBy, max = 4, className }: { groupBy: string[]; max?: number; className?: string }) {
  if (!groupBy.length) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <div className={clsx('flex flex-wrap gap-1', className)}>
      {groupBy.slice(0, max).map((g) => (
        <span key={g} title={`Tag ${genMetricTagKey(g)}`} className="rounded bg-zinc-800/70 px-1.5 py-px font-mono text-[10px] text-zinc-300">
          {g}
        </span>
      ))}
      {groupBy.length > max && <span className="px-1 text-[10px] text-zinc-500">+{groupBy.length - max}</span>}
    </div>
  );
}

/** Hourly bars, oldest first. */
export function UsageSparkline({ values, width = 96, height = 22, className }: { values: number[]; width?: number; height?: number; className?: string }) {
  const max = Math.max(1, ...values);
  const w = values.length ? width / values.length : width;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={clsx('shrink-0', className)} aria-hidden>
      <line x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} stroke="var(--color-zinc-800)" />
      {values.map((v, i) => {
        if (!v) return null;
        const h = Math.max(1.5, (v / max) * (height - 2));
        return <rect key={i} x={i * w + 0.5} y={height - h} width={Math.max(1, w - 1)} height={h} rx={0.5} fill="#818cf8" fillOpacity={0.85} />;
      })}
    </svg>
  );
}

const NOTICE_TONES = {
  amber: 'border-amber-500/25 bg-amber-500/[0.06] text-amber-100/90 [&_svg]:text-amber-300',
  rose: 'border-rose-500/25 bg-rose-500/[0.06] text-rose-100/90 [&_svg]:text-rose-300',
  sky: 'border-sky-500/20 bg-sky-500/[0.05] text-sky-100/80 [&_svg]:text-sky-300',
  neutral: 'border-zinc-800 bg-zinc-900/40 text-zinc-400 [&_svg]:text-zinc-500',
};

/** An inline callout. */
export function Notice({ tone = 'neutral', icon, children, className }: { tone?: keyof typeof NOTICE_TONES; icon?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0', NOTICE_TONES[tone], className)}>
      {icon}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------- links

export function explorerHref(def: Pick<GenMetricDefinition, 'name' | 'measure' | 'groupBy'>, range = '1d'): string {
  return `/metrics?${new URLSearchParams({ q: genMetricQuery(def), t: range })}`;
}

export function monitorHref(def: Pick<GenMetricDefinition, 'name' | 'measure' | 'groupBy'>): string {
  return `/monitors/new?${new URLSearchParams({ type: 'metric', q: genMetricQuery(def) })}`;
}

export function sourceHref(def: Pick<GenMetricDefinition, 'source' | 'query'>): string {
  const q = def.query.trim();
  if (def.source === 'logs') return `/logs${q ? `?${new URLSearchParams({ q })}` : ''}`;
  if (def.source === 'spans') return `/apm/traces${q ? `?${new URLSearchParams({ q, spans: 'all' })}` : ''}`;
  return '/rum';
}

// ---------------------------------------------------------------- backfill

export const BACKFILL_LABELS: Record<GenMetricBackfill['state'], string> = {
  none: 'No backfill',
  pending: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function BackfillSummary({ backfill, className }: { backfill: GenMetricBackfill; className?: string }) {
  const b = backfill;
  if (b.state === 'none') return <span className={clsx('text-xs text-zinc-500', className)}>No backfill: counting started when the metric was created.</span>;
  const pct = Math.round(b.progress * 100);
  const tone = b.state === 'failed' ? 'bg-rose-400' : b.state === 'cancelled' ? 'bg-zinc-500' : b.state === 'done' ? 'bg-emerald-400' : 'bg-sky-400';
  return (
    <div className={clsx('flex flex-col gap-1.5', className)}>
      <div className="flex items-center justify-between gap-3 text-xs">
        <span className="text-zinc-300">
          {BACKFILL_LABELS[b.state]}
          {(b.state === 'running' || b.state === 'pending') && <span className="text-zinc-500"> · {pct}%</span>}
        </span>
        <span className="text-zinc-500 tabular-nums">{pluralize(b.rows, 'event')} read</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
        <div className={clsx('h-full rounded-full transition-[width] duration-500', tone)} style={{ width: `${b.state === 'done' ? 100 : pct}%` }} />
      </div>
      {b.from && b.to && (
        <div className="text-[11px] text-zinc-500">
          {formatDateTime(b.from)} → {formatDateTime(b.to)}
          {b.finishedAt && b.state !== 'running' && <> · finished {formatDateTime(b.finishedAt)}</>}
        </div>
      )}
      {b.error && <div className="text-[11px] text-rose-300">{b.error}</div>}
    </div>
  );
}

export const BACKFILL_CHOICES: Array<{ value: string; label: string }> = [
  { value: '0', label: 'No backfill' },
  { value: '1', label: 'Last hour' },
  { value: '6', label: 'Last 6 hours' },
  { value: '24', label: 'Last 24 hours' },
  { value: '72', label: 'Last 3 days' },
  { value: '168', label: 'Last 7 days' },
  { value: '360', label: 'Last 15 days' },
];

export const BACKFILL_NOTE =
  'Only stored data can be backfilled: logs dropped by exclusion filters and spans dropped by sampling were never stored, so history can read lower than live counts. Backfill never reaches past the source’s retention.';

// ---------------------------------------------------------------- add to dashboard

const NEW_DASHBOARD = '__new__';

/** Adds a timeseries widget for the metric to an existing or a new dashboard, then opens it. Mount it only while open. */
export function AddToDashboardModal({ metric, open, onClose }: { metric: GenMetricListItem; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const dashboards = useDashboards();
  const [target, setTarget] = useState(NEW_DASHBOARD);
  const [title, setTitle] = useState(metric.name);
  const add = useAction(
    async () => {
      const widget = (taken: Set<string>, layouts: Widget['layout'][]): Widget => {
        const options = defaultWidgetOptions('timeseries');
        const dist = metric.measure.type === 'distribution';
        return {
          id: uniqueWidgetId(taken),
          type: 'timeseries',
          title: title.trim() || metric.name,
          layout: firstFreeSpot(layouts, 6, 6),
          options: { ...options, display: dist ? 'line' : 'bars', stacked: !dist && metric.groupBy.length > 0, queries: [{ name: 'a', source: 'metrics', query: genMetricQuery(metric) }], unit: metric.unit ?? undefined },
        };
      };
      if (target === NEW_DASHBOARD) {
        const input: DashboardInput = { title: metric.name, description: metric.description ?? `Generated from ${GENMETRIC_SOURCE_LABELS[metric.source].toLowerCase()}`, tags: ['generated-metrics'], defaultRange: '1d', variables: [], widgets: [widget(new Set(), [])] };
        return dashboardsApi.create(input);
      }
      const d = await dashboardsApi.get(target);
      const next = [...d.widgets, widget(new Set(d.widgets.map((w) => w.id)), d.widgets.map((w) => w.layout))];
      return dashboardsApi.update(d.id, { ...dashboardInput(d), widgets: next, updatedAt: d.updatedAt });
    },
    {
      invalidate: (d) => [['dashboards'], ['dashboard', d.id]],
      success: (d) => `Added to ${d.title}`,
      onSuccess: (d) => {
        onClose();
        navigate(`/dashboards/${d.id}`);
      },
    },
  );
  const options = [{ value: NEW_DASHBOARD, label: 'New dashboard' }, ...(dashboards.data ?? []).map((d) => ({ value: d.id, label: d.title }))];
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add to dashboard"
      description="Adds a timeseries widget that graphs this metric. The widget shares the dashboard's time range and variables."
      icon={<LayoutDashboard />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Plus />} loading={add.isPending} onClick={() => add.mutate()}>
            Add widget
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Dashboard" hint={dashboards.isLoading ? 'Loading dashboards…' : undefined}>
          <Select value={target} onChange={(e) => setTarget(e.target.value)} options={options} />
        </Field>
        <Field label="Widget title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Query">
          <code className="block rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-2 font-mono text-[11px] break-all text-zinc-300">{genMetricQuery(metric)}</code>
        </Field>
      </div>
    </Modal>
  );
}
