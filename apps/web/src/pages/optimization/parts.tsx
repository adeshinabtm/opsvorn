// Building blocks shared by the resource optimization pages: section nav, badges, resource deltas,
// sparklines, packing bars and a small line diff for pull request previews.
import { clsx } from 'clsx';
import { ArrowRight, Play } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router';
import { formatCost } from '@shared/cost';
import {
  displayCpu,
  displayMemory,
  type ApplyMethod,
  type ChangeStatus,
  type ContainerRecommendation,
  type CpuLimitPolicy,
  type NodeInfo,
  type OptRisk,
  type PriceOrigin,
  type RecommendationStatus,
  type ResourceSpec,
  type VerificationStatus,
  type WorkloadAction,
  type WorkloadRecommendation,
} from '@shared/optimization';
import { SectionNav } from '../../components/data';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { OPT_KEY, optApi } from './api';

// ---------------------------------------------------------------- navigation

const NAV = [
  { to: '/optimization', label: 'Overview', end: true },
  { to: '/optimization/workloads', label: 'Workloads' },
  { to: '/optimization/nodes', label: 'Nodes & pools' },
  { to: '/optimization/changes', label: 'Changes' },
  { to: '/optimization/policies', label: 'Policies' },
  { to: '/optimization/data', label: 'Data & runs' },
  { to: '/optimization/settings', label: 'Settings' },
];

export function OptNav() {
  return (
    <SectionNav label="Resource optimization">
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

/** Starts an analysis run (responders and up). */
export function RunNowButton({ variant = 'secondary' }: { variant?: 'primary' | 'secondary' }) {
  const can = useCan('responder');
  const run = useAction(() => optApi.run(), {
    invalidate: [[...OPT_KEY]],
    success: (r) =>
      r.status === 'running'
        ? 'Analysis started; results appear when it finishes'
        : r.status === 'failed'
          ? undefined
          : `Analysed ${pluralize(r.workloads, 'workload')} and ${pluralize(r.nodes, 'node')}`,
    onSuccess: (r) => {
      if (r.status === 'failed') toast.error(r.error ?? 'The analysis failed');
    },
  });
  if (!can) return null;
  return (
    <Button variant={variant} icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
      Run analysis
    </Button>
  );
}

// ---------------------------------------------------------------- formatting

export const money = (v: number | null | undefined, currency = 'USD') => formatCost(v, currency);

/** "$1,840/mo", with whole amounts above $100 rounded. */
export function perMonth(v: number | null | undefined, currency = 'USD'): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const rounded = Math.abs(v) >= 100 ? Math.round(v) : v;
  return `${formatCost(rounded, currency).replace(/\.00$/, '')}/mo`;
}

export function pct(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

export function downloadText(filename: string, content: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

// ---------------------------------------------------------------- badges

export const ACTION_META: Record<WorkloadAction, { label: string; tone: BadgeTone; hint: string }> = {
  downsize: { label: 'Downsize', tone: 'emerald', hint: 'Requests are well above what the workload uses' },
  upsize: { label: 'Upsize', tone: 'rose', hint: 'Requests or limits are too low: OOM kills, throttling or restarts' },
  resize: { label: 'Resize', tone: 'sky', hint: 'One resource goes up and another down' },
  idle: { label: 'Idle', tone: 'violet', hint: 'No meaningful use for days' },
  none: { label: 'Right-sized', tone: 'neutral', hint: 'Requests match use' },
  insufficient_data: { label: 'Needs data', tone: 'slate', hint: 'Not enough days of metrics yet' },
  excluded: { label: 'Excluded', tone: 'slate', hint: 'A policy leaves this workload out' },
};

export function ActionBadge({ action, className }: { action: WorkloadAction; className?: string }) {
  const m = ACTION_META[action];
  return (
    <Badge tone={m.tone} title={m.hint} className={className}>
      {m.label}
    </Badge>
  );
}

export const RISK_META: Record<OptRisk, { label: string; tone: BadgeTone }> = {
  low: { label: 'Low risk', tone: 'emerald' },
  medium: { label: 'Medium risk', tone: 'amber' },
  high: { label: 'High risk', tone: 'rose' },
};

export function RiskBadge({ risk, reasons }: { risk: OptRisk; reasons?: string[] }) {
  return (
    <Badge tone={RISK_META[risk].tone} title={reasons?.length ? reasons.join('\n') : undefined}>
      {RISK_META[risk].label}
    </Badge>
  );
}

const STATUS_META: Record<RecommendationStatus, { label: string; tone: BadgeTone }> = {
  open: { label: 'Open', tone: 'accent' },
  applied: { label: 'Applied', tone: 'emerald' },
  dismissed: { label: 'Dismissed', tone: 'slate' },
};

export const RecStatusBadge = ({ status }: { status: RecommendationStatus }) => <Badge tone={STATUS_META[status].tone}>{STATUS_META[status].label}</Badge>;

export const VERIFY_META: Record<VerificationStatus, { label: string; tone: BadgeTone }> = {
  watching: { label: 'Watching', tone: 'sky' },
  ok: { label: 'Verified', tone: 'emerald' },
  regressed: { label: 'Regressed', tone: 'rose' },
  insufficient_data: { label: 'Not enough data', tone: 'slate' },
  skipped: { label: 'Not verified', tone: 'neutral' },
};

export const VerifyBadge = ({ status }: { status: VerificationStatus }) => <Badge tone={VERIFY_META[status].tone}>{VERIFY_META[status].label}</Badge>;

const CHANGE_META: Record<ChangeStatus, { label: string; tone: BadgeTone }> = {
  applied: { label: 'Applied', tone: 'emerald' },
  proposed: { label: 'Proposed', tone: 'amber' },
  reverted: { label: 'Reverted', tone: 'slate' },
};

export const ChangeStatusBadge = ({ status }: { status: ChangeStatus }) => <Badge tone={CHANGE_META[status].tone}>{CHANGE_META[status].label}</Badge>;

export const METHOD_LABELS: Record<ApplyMethod, string> = {
  patch: 'Patch file',
  kubectl: 'kubectl',
  helm: 'Helm values',
  pull_request: 'Pull request',
  manual: 'Manual',
  auto: 'Auto-apply (dry run)',
};

export const NODE_STATE_META: Record<NodeInfo['state'], { label: string; tone: BadgeTone }> = {
  idle: { label: 'Idle', tone: 'violet' },
  underutilized: { label: 'Underutilized', tone: 'amber' },
  ok: { label: 'Busy', tone: 'emerald' },
  unknown: { label: 'Unknown', tone: 'slate' },
};

export const CPU_LIMIT_LABELS: Record<CpuLimitPolicy, string> = {
  none: 'Remove CPU limits',
  ratio: 'Request × ratio',
  keep: 'Keep current (raised when throttled)',
};

export const PRICE_ORIGIN: Record<PriceOrigin, { label: string; hint: string }> = {
  bill: { label: 'bill', hint: 'Priced from your imported cloud bill' },
  list: { label: 'list', hint: 'Public on-demand list price' },
  estimate: { label: 'est.', hint: 'Estimated from CPU and memory' },
  custom: { label: 'custom', hint: 'Price set in settings' },
};

// ---------------------------------------------------------------- resources

/** Sums the requests (or limits) of every container in one pod; null when none of them set it. */
export function podTotal(containers: ContainerRecommendation[], side: 'current' | 'recommended', field: keyof ResourceSpec = 'requests') {
  let cpu: number | null = null;
  let memory: number | null = null;
  for (const c of containers) {
    const r = c[side][field];
    if (r.cpu !== null) cpu = (cpu ?? 0) + r.cpu;
    if (r.memory !== null) memory = (memory ?? 0) + r.memory;
  }
  return { cpu, memory };
}

export const showResource = (kind: 'cpu' | 'memory', v: number | null | undefined) => (kind === 'cpu' ? displayCpu(v) : displayMemory(v));

/** "8 cores → 1.85 cores", green when it goes down, amber when it goes up. */
export function ResourceChange({
  kind,
  before,
  after,
  compact,
  className,
}: {
  kind: 'cpu' | 'memory';
  before: number | null | undefined;
  after: number | null | undefined;
  compact?: boolean;
  className?: string;
}) {
  const same = (before ?? null) === (after ?? null) || (before !== null && before !== undefined && after !== null && after !== undefined && Math.abs(before - after) < 1e-9);
  const tone = same ? 'text-zinc-400' : (after ?? 0) < (before ?? 0) ? 'text-emerald-300' : 'text-amber-300';
  if (same) return <span className={clsx('tabular text-zinc-300', className)}>{showResource(kind, before)}</span>;
  return (
    <span className={clsx('tabular inline-flex items-center gap-1 whitespace-nowrap', className)}>
      <span className={clsx(compact ? 'text-zinc-500' : 'text-zinc-400', 'line-through decoration-zinc-600')}>{showResource(kind, before)}</span>
      <ArrowRight className="size-3 shrink-0 text-zinc-600" />
      <span className={clsx('font-medium', tone)}>{after === null || after === undefined ? 'unset' : showResource(kind, after)}</span>
    </span>
  );
}

export function ReplicaChange({ before, after }: { before: number | null | undefined; after: number | null | undefined }) {
  if (before === null || before === undefined) return <span className="text-zinc-500">—</span>;
  const b = Math.round(before * 10) / 10;
  if (after === null || after === undefined || Math.round(after) === Math.round(before)) return <span className="tabular text-zinc-300">{b}</span>;
  return (
    <span className="tabular inline-flex items-center gap-1 whitespace-nowrap">
      <span className="text-zinc-500 line-through decoration-zinc-600">{b}</span>
      <ArrowRight className="size-3 text-zinc-600" />
      <span className={clsx('font-medium', after < before ? 'text-emerald-300' : 'text-amber-300')}>{after}</span>
    </span>
  );
}

/** Monthly saving (green) or added cost (amber). */
export function Savings({ value, currency = 'USD', className }: { value: number; currency?: string; className?: string }) {
  if (Math.abs(value) < 0.5) return <span className={clsx('tabular text-zinc-500', className)}>—</span>;
  return value > 0 ? (
    <span className={clsx('tabular font-medium text-emerald-300', className)}>{perMonth(value, currency)}</span>
  ) : (
    <span className={clsx('tabular font-medium text-amber-300', className)} title="Added cost: the workload needs more than it requests">
      +{perMonth(-value, currency)}
    </span>
  );
}

// ---------------------------------------------------------------- small charts

/** CPU sparkline with the pod's CPU request as a dashed line. */
export function UsageSparkline({ values, request, width = 112, height = 26 }: { values: number[]; request?: number | null; width?: number; height?: number }) {
  if (values.length < 2) return <span className="inline-block text-xs text-zinc-600" style={{ width }}>no data</span>;
  const max = Math.max(...values, request ?? 0) || 1;
  const step = width / (values.length - 1);
  const y = (v: number) => height - 2 - (v / max) * (height - 4);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`);
  return (
    <svg width={width} height={height} className="overflow-visible" aria-hidden>
      <polyline points={`0,${height} ${pts.join(' ')} ${width},${height}`} fill="#818cf8" fillOpacity={0.14} stroke="none" />
      <polyline points={pts.join(' ')} fill="none" stroke="#818cf8" strokeWidth={1.3} strokeLinejoin="round" />
      {request ? <line x1={0} x2={width} y1={y(request)} y2={y(request)} stroke={lineColor('#fbbf24')} strokeWidth={1} strokeDasharray="3 2" /> : null}
    </svg>
  );
}

/** Requested (solid) and used (bright) share of a pool or node, with the packing target marked. */
export function PackingBar({ requested, used, target, className }: { requested: number | null; used: number | null; target?: number; className?: string }) {
  const clamp = (v: number | null) => Math.max(0, Math.min(1, v ?? 0));
  const tone = requested === null ? 'bg-zinc-700' : requested < 0.4 ? 'bg-rose-500/45' : requested < 0.6 ? 'bg-amber-500/45' : 'bg-emerald-500/45';
  return (
    <div className={clsx('relative h-2 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className={clsx('absolute inset-y-0 left-0 rounded-full', tone)} style={{ width: `${clamp(requested) * 100}%` }} />
      <div className="absolute inset-y-0 left-0 rounded-full bg-sky-400/80" style={{ width: `${clamp(used) * 100}%` }} />
      {target ? <div className="absolute inset-y-0 w-px bg-zinc-300/70" style={{ left: `${clamp(target) * 100}%` }} title={`Target ${pct(target)}`} /> : null}
    </div>
  );
}

export function ConfidenceMeter({ value }: { value: number }) {
  const tone = value >= 0.75 ? 'bg-emerald-400' : value >= 0.5 ? 'bg-amber-400' : 'bg-rose-400';
  return (
    <span className="inline-flex items-center gap-1.5" title={`Confidence ${pct(value)}`}>
      <span className="flex gap-0.5">
        {[0.25, 0.5, 0.75, 1].map((step) => (
          <span key={step} className={clsx('h-2.5 w-1 rounded-sm', value >= step - 0.125 ? tone : 'bg-zinc-700')} />
        ))}
      </span>
      <span className="tabular text-xs text-zinc-400">{pct(value)}</span>
    </span>
  );
}

// ---------------------------------------------------------------- links

export const workloadHref = (id: string) => `/optimization/workloads/${encodeURIComponent(id)}`;

export function WorkloadName({ w, sub = true }: { w: Pick<WorkloadRecommendation, 'id' | 'name' | 'namespace' | 'kind' | 'cluster'>; sub?: boolean }) {
  return (
    <div className="min-w-0">
      <Link to={workloadHref(w.id)} className="truncate font-medium text-zinc-100 hover:text-accent-200" onClick={(e) => e.stopPropagation()}>
        {w.name}
      </Link>
      {sub && (
        <div className="truncate text-[11px] text-zinc-500">
          {w.namespace} · {w.kind} · {w.cluster}
        </div>
      )}
    </div>
  );
}

export function SmallLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
      {children} <ArrowRight className="size-3" />
    </Link>
  );
}

// ---------------------------------------------------------------- diff

type DiffLine = { kind: ' ' | '+' | '-'; text: string };

/** Line diff (LCS) for small files; falls back to delete-all/add-all for very large ones. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length * b.length > 4_000_000) return [...a.map((text) => ({ kind: '-' as const, text })), ...b.map((text) => ({ kind: '+' as const, text }))];
  const n = a.length;
  const m = b.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: ' ', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: '-', text: a[i++]! });
    else out.push({ kind: '+', text: b[j++]! });
  }
  while (i < n) out.push({ kind: '-', text: a[i++]! });
  while (j < m) out.push({ kind: '+', text: b[j++]! });
  return out;
}

/** Unified diff view with unchanged runs collapsed to three lines of context. */
export function FileDiff({ path, before, after }: { path: string; before: string; after: string }) {
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const shown = useMemo(() => {
    const keep = new Set<number>();
    lines.forEach((l, i) => {
      if (l.kind !== ' ') for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) keep.add(k);
    });
    const rows: Array<DiffLine | { kind: 'gap'; count: number }> = [];
    let gap = 0;
    lines.forEach((l, i) => {
      if (keep.has(i)) {
        if (gap) rows.push({ kind: 'gap', count: gap });
        gap = 0;
        rows.push(l);
      } else gap++;
    });
    if (gap) rows.push({ kind: 'gap', count: gap });
    return rows;
  }, [lines]);
  const added = lines.filter((l) => l.kind === '+').length;
  const removed = lines.filter((l) => l.kind === '-').length;
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-1.5 text-[11px]">
        <span className="truncate font-mono text-zinc-300">{path}</span>
        <span className="tabular shrink-0">
          <span className="text-emerald-400">+{added}</span> <span className="text-rose-400">−{removed}</span>
        </span>
      </div>
      <pre className="overflow-x-auto py-1 font-mono text-[11.5px] leading-relaxed">
        {shown.map((row, i) =>
          row.kind === 'gap' ? (
            <div key={i} className="bg-zinc-900/60 px-3 text-zinc-600">
              ⋯ {row.count} unchanged {row.count === 1 ? 'line' : 'lines'}
            </div>
          ) : (
            <div
              key={i}
              className={clsx('px-3 whitespace-pre', row.kind === '+' ? 'bg-emerald-500/10 text-emerald-200' : row.kind === '-' ? 'bg-rose-500/10 text-rose-200' : 'text-zinc-400')}
            >
              <span className="mr-2 inline-block w-2 text-zinc-600 select-none">{row.kind}</span>
              {row.text || ' '}
            </div>
          ),
        )}
      </pre>
    </div>
  );
}
