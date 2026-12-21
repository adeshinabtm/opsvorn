import { clsx } from 'clsx';
import { CircleCheck, CircleDot, CircleSlash, CircleX, Clock, Octagon, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  formatDuration,
  newStepId,
  parseCondition,
  RUN_STATUS_LABELS,
  THRESHOLD_METRICS,
  type HttpStep,
  type LoadTestConfig,
  type RunListItem,
  type RunResult,
  type RunStatus,
  type Scenario,
} from '@shared/loadtest';
import { Badge, type BadgeTone } from '../../components/ui';
import { paths } from './api';

// ---------------------------------------------------------------- numbers

export function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 10_000) return `${(v / 1000).toFixed(1)} s`;
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`;
  if (v >= 100) return `${Math.round(v)} ms`;
  if (v >= 10) return `${v.toFixed(1)} ms`;
  return `${v.toFixed(2)} ms`;
}

/** Short form for chart axes. */
export function fmtMsTick(v: number): string {
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}s`;
  return `${Math.round(v)}ms`;
}

export function fmtRps(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 1000) return `${Math.round(v).toLocaleString('en-US')}/s`;
  return `${v.toFixed(v >= 100 ? 0 : 1)}/s`;
}

/** A 0–1 rate as a percentage. */
export function fmtRate(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const pct = v * 100;
  if (pct > 0 && pct < 0.01) return '<0.01%';
  return `${pct.toFixed(pct >= 10 ? 1 : digits)}%`;
}

/** Short form for chart axes and tooltips of a 0–100 percentage, so quarter-percent ticks read "0.25%", not "0.3%". */
export function fmtPctTick(v: number): string {
  return `${+v.toFixed(v > 0 && v < 10 ? 2 : 1)}%`;
}

export function fmtCount(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Math.round(v).toLocaleString('en-US');
}

export function fmtSec(v: number | null | undefined): string {
  return formatDuration(v);
}

/** "1:05" elapsed clock for live runs. */
export function fmtClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export const LATENCY_COLORS = { p50: '#38bdf8', p90: '#818cf8', p95: '#a78bfa', p99: '#f472b6', avg: '#2dd4bf', max: '#71717a' };
export const RPS_COLOR = '#34d399';
export const VUS_COLOR = '#818cf8';
export const ERROR_COLOR = '#f43f5e';
export const APM_COLOR = '#fbbf24';

// ---------------------------------------------------------------- run status

type RunLike = Pick<RunListItem, 'status' | 'result' | 'mode'> & { abortReason?: string | null };

/** One word for a run: Passed / Failed for finished tests with thresholds, the status otherwise. */
/** An arrival rate in iterations per second (breaking-point step targets). */
export function fmtIt(v: number): string {
  return `${+v.toFixed(2)} iterations/s`;
}

export function runVerdict(run: RunLike): { label: string; tone: BadgeTone; icon: ReactNode } {
  if (run.status === 'running') return { label: 'Running', tone: 'sky', icon: <CircleDot className="animate-pulse" /> };
  if (run.status === 'queued') return { label: 'Queued', tone: 'neutral', icon: <Clock /> };
  if (run.status === 'error') return { label: 'Error', tone: 'rose', icon: <TriangleAlert /> };
  if (run.result === 'failed') return { label: run.status === 'aborted' ? 'Aborted · failed' : 'Failed', tone: 'rose', icon: <CircleX /> };
  if (run.status === 'aborted') return { label: 'Aborted', tone: 'orange', icon: <Octagon /> };
  if (run.status === 'stopped') return { label: run.result === 'passed' ? 'Stopped · passed' : 'Stopped', tone: 'amber', icon: <CircleSlash /> };
  if (run.result === 'passed') return { label: 'Passed', tone: 'emerald', icon: <CircleCheck /> };
  return { label: run.mode === 'breakpoint' ? 'Finished' : RUN_STATUS_LABELS[run.status], tone: 'neutral', icon: <CircleCheck /> };
}

export function RunBadge({ run, className }: { run: RunLike; className?: string }) {
  const v = runVerdict(run);
  return (
    <Badge tone={v.tone} icon={v.icon} className={className} title={run.abortReason ?? undefined}>
      {v.label}
    </Badge>
  );
}

export const RESULT_DOT: Record<string, string> = {
  passed: 'bg-emerald-400',
  failed: 'bg-rose-500',
  stopped: 'bg-amber-400',
  aborted: 'bg-orange-400',
  error: 'bg-rose-700',
  running: 'bg-sky-400',
  queued: 'bg-zinc-500',
  completed: 'bg-zinc-400',
};

export function dotFor(status: RunStatus, result: RunResult): string {
  if (status === 'running' || status === 'queued' || status === 'error') return RESULT_DOT[status]!;
  if (result) return RESULT_DOT[result]!;
  return RESULT_DOT[status] ?? RESULT_DOT.completed!;
}

export function RunLink({ run, children, className }: { run: Pick<RunListItem, 'id' | 'number'>; children?: ReactNode; className?: string }) {
  return (
    <Link to={paths.run(run.id)} className={clsx('tabular font-medium text-zinc-100 hover:text-accent-200', className)} onClick={(e) => e.stopPropagation()}>
      {children ?? `#${run.number}`}
    </Link>
  );
}

// ---------------------------------------------------------------- small visuals

/** Bars of the last runs' p95, colored by result. */
export function RunSparkline({
  runs,
  height = 22,
  className,
}: {
  runs: Array<{ id: string; number: number; status: RunStatus; result: RunResult; p95: number | null }>;
  height?: number;
  className?: string;
}) {
  if (!runs.length) return <span className="text-xs text-zinc-600">No runs yet</span>;
  const max = Math.max(1, ...runs.map((r) => r.p95 ?? 0));
  return (
    <div className={clsx('flex items-end gap-[3px]', className)} style={{ height }} aria-label="p95 of recent runs">
      {runs.map((r) => (
        <Link
          key={r.id}
          to={paths.run(r.id)}
          onClick={(e) => e.stopPropagation()}
          title={`#${r.number} · p95 ${fmtMs(r.p95)} · ${runVerdict({ ...r, mode: 'test' }).label}`}
          className={clsx('w-[6px] rounded-[2px] opacity-80 transition-opacity hover:opacity-100', dotFor(r.status, r.result))}
          style={{ height: `${Math.max(12, ((r.p95 ?? 0) / max) * 100)}%` }}
        />
      ))}
    </div>
  );
}

export function ProgressBar({ value, max, tone = 'sky', className }: { value: number; max: number; tone?: 'sky' | 'amber' | 'rose' | 'emerald'; className?: string }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const bar = { sky: 'bg-sky-400', amber: 'bg-amber-400', rose: 'bg-rose-500', emerald: 'bg-emerald-400' }[tone];
  return (
    <div className={clsx('h-1.5 overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className={clsx('h-full rounded-full transition-[width] duration-700 ease-linear', bar)} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function MethodBadge({ method }: { method: string }) {
  const tone: Record<string, string> = {
    GET: 'text-sky-300',
    POST: 'text-emerald-300',
    PUT: 'text-amber-300',
    PATCH: 'text-amber-300',
    DELETE: 'text-rose-300',
    WS: 'text-violet-300',
    PAGE: 'text-fuchsia-300',
  };
  return <span className={clsx('font-mono text-[11px] font-semibold', tone[method] ?? 'text-zinc-400')}>{method}</span>;
}

// ---------------------------------------------------------------- new tests

export function newHttpStep(patch: Partial<HttpStep> = {}): HttpStep {
  return {
    kind: 'http',
    id: newStepId(),
    name: 'Home page',
    method: 'GET',
    url: '/',
    checks: [{ source: 'status', operator: 'eq', target: '200' }],
    think: { min: 1, max: 2 },
    ...patch,
  };
}

export function newScenario(name = 'default'): Scenario {
  return {
    name,
    executor: { type: 'ramping-vus', startVUs: 0, stages: [{ duration: 30, target: 10 }, { duration: 60, target: 10 }, { duration: 30, target: 0 }], gracefulRampDown: 10 },
    flow: [newHttpStep()],
  };
}

export function newConfig(): LoadTestConfig {
  return {
    baseUrl: '',
    variables: {},
    scenarios: [newScenario()],
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<500' },
    ],
    dataFiles: [],
    options: {},
  };
}

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain English for common five-field cron expressions; anything else comes back as is. */
export function describeCron(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const num = (s: string) => /^\d+$/.test(s);
  if (mon !== '*') return expr;
  if (/^\*\/\d+$/.test(min) && hour === '*' && dom === '*' && dow === '*') return `Every ${min.slice(2)} minutes`;
  if (num(min) && hour === '*' && dom === '*' && dow === '*') return `Hourly at :${min.padStart(2, '0')}`;
  if (num(min) && /^\*\/\d+$/.test(hour) && dom === '*' && dow === '*') return `Every ${hour.slice(2)} hours at :${min.padStart(2, '0')}`;
  if (!num(min) || !num(hour)) return expr;
  const time = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `Daily at ${time}`;
  if (dom === '*') {
    if (dow === '1-5') return `Weekdays at ${time}`;
    if (dow === '0,6' || dow === '6,0') return `Weekends at ${time}`;
    const days = dow.split(',').map((d) => (num(d) ? DOW[Number(d) % 7] : null));
    if (days.every(Boolean)) return `${days.map((d) => `${d}s`).join(', ')} at ${time}`;
    return expr;
  }
  if (num(dom) && dow === '*') return `Monthly on day ${dom} at ${time}`;
  return expr;
}

export const CRON_PRESETS = [
  { label: 'Nightly 02:00', cron: '0 2 * * *' },
  { label: 'Weekdays 06:00', cron: '0 6 * * 1-5' },
  { label: 'Sundays 03:00', cron: '0 3 * * 0' },
  { label: 'Every 6 hours', cron: '0 */6 * * *' },
];

/** A step's group path ("::Checkout::Pay", or "Checkout::Pay" in summaries) as "Checkout › Pay"; "" at the top level. */
export function groupLabel(group: string): string {
  return group.split('::').filter(Boolean).join(' › ');
}

// ---------------------------------------------------------------- comparisons

/** A metric change: relative for values, percentage points for rates ("+12%", "+0.8 pt"). */
export function formatDelta(d: { unit: string; base: number | null; current: number | null; change: number | null }): string {
  if (d.base === null || d.current === null) return '—';
  if (d.unit === '%') {
    const pt = d.current - d.base;
    return `${pt >= 0 ? '+' : ''}${pt.toFixed(Math.abs(pt) < 1 ? 2 : 1)} pt`;
  }
  if (d.change === null) return d.current === d.base ? '±0' : 'new';
  const pct = d.change * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(Math.abs(pct) < 10 ? 1 : 0)}%`;
}

// ---------------------------------------------------------------- thresholds

/** "95th percentile of request duration below 500 ms". */
export function describeThreshold(metric: string, condition: string): string {
  const meta = THRESHOLD_METRICS[metric];
  const c = parseCondition(condition);
  const what =
    c.agg === 'p' ? `${ordinal(c.p!)} percentile of` : c.agg === 'avg' ? 'average' : c.agg === 'med' ? 'median' : c.agg === 'count' ? 'count of' : c.agg === 'rate' && meta?.kind !== 'rate' ? 'rate of' : c.agg;
  const ops: Record<string, string> = { '<': 'below', '<=': 'at most', '>': 'above', '>=': 'at least', '==': 'exactly', '!=': 'not' };
  const value = meta?.kind === 'rate' && c.agg === 'rate' ? `${+(c.value * 100).toFixed(3)}%` : meta?.unit === 'ms' && c.agg !== 'count' ? `${c.value} ms` : `${c.value}${c.agg === 'rate' ? '/s' : ''}`;
  const label = (meta?.label ?? metric).toLowerCase();
  return meta?.kind === 'rate' && c.agg === 'rate' ? `${meta.label} ${ops[c.op]} ${value}` : `${what} ${label} ${ops[c.op]} ${value}`.replace(/^\w/, (x) => x.toUpperCase());
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}
