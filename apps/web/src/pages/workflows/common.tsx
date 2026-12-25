import clsx from 'clsx';
import {
  Activity,
  ArrowRightLeft,
  Ban,
  BellRing,
  CalendarClock,
  ChartLine,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Cloud,
  CodeXml,
  Columns2,
  Flame,
  GitBranch,
  Globe,
  Hand,
  Hash,
  Hourglass,
  LoaderCircle,
  OctagonX,
  Repeat,
  RotateCcw,
  Ship,
  Siren,
  Split,
  Stamp,
  Timer,
  Webhook,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import {
  ACTION_MAP,
  childLists,
  stepTitle,
  type ActionGroup,
  type ConnectionKind,
  type RunStatus,
  type RunTriggerKind,
  type StepKind,
  type StepStatus,
  type WorkflowStep,
} from '@shared/workflows';
import { Badge, type BadgeTone } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useApprovals } from './api';

// ------------------------------------------------------------------ navigation

export function WorkflowsNav({ extra }: { extra?: ReactNode }) {
  const pending = useApprovals('pending').data?.length ?? 0;
  const items = [
    { to: '/workflows', label: 'Workflows', end: true },
    { to: '/workflows/runs', label: 'Runs' },
    { to: '/workflows/approvals', label: 'Approvals', count: pending },
    { to: '/workflows/runbooks', label: 'Runbooks' },
    { to: '/workflows/templates', label: 'Templates' },
    { to: '/workflows/connections', label: 'Connections' },
    { to: '/workflows/events', label: 'Trigger log' },
  ];
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Workflows">
      {items.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
          {!!n.count && <span className="tabular rounded-full bg-amber-500/20 px-1.5 py-px text-[10px] text-amber-200">{n.count}</span>}
        </NavLink>
      ))}
      {extra && <div className="ml-auto flex items-center gap-2 pb-1">{extra}</div>}
    </nav>
  );
}

// ------------------------------------------------------------------ status

const RUN_STATUS: Record<RunStatus, { tone: BadgeTone; icon: LucideIcon; label: string; spin?: boolean }> = {
  queued: { tone: 'slate', icon: Timer, label: 'Queued' },
  running: { tone: 'sky', icon: LoaderCircle, label: 'Running', spin: true },
  waiting: { tone: 'amber', icon: Hourglass, label: 'Waiting' },
  succeeded: { tone: 'emerald', icon: CircleCheck, label: 'Succeeded' },
  failed: { tone: 'rose', icon: CircleX, label: 'Failed' },
  cancelled: { tone: 'neutral', icon: Ban, label: 'Cancelled' },
};

export function RunStatusBadge({ status, approvals = 0 }: { status: RunStatus; approvals?: number }) {
  const s = RUN_STATUS[status] ?? RUN_STATUS.queued;
  const Icon = s.icon;
  return (
    <Badge tone={s.tone} icon={<Icon className={clsx(s.spin && 'animate-spin')} />} title={approvals ? `Waiting for ${pluralize(approvals, 'approval')}` : undefined}>
      {status === 'waiting' && approvals ? 'Needs approval' : s.label}
    </Badge>
  );
}

export const runStatusLabel = (s: RunStatus) => RUN_STATUS[s]?.label ?? s;

const STEP_STATUS: Record<StepStatus | 'pending', { icon: LucideIcon; className: string; label: string }> = {
  running: { icon: LoaderCircle, className: 'text-sky-400 animate-spin', label: 'Running' },
  waiting: { icon: Hourglass, className: 'text-amber-400', label: 'Waiting' },
  succeeded: { icon: CircleCheck, className: 'text-emerald-400', label: 'Succeeded' },
  failed: { icon: CircleX, className: 'text-rose-400', label: 'Failed' },
  skipped: { icon: CircleSlash, className: 'text-zinc-500', label: 'Skipped' },
  cancelled: { icon: Ban, className: 'text-zinc-500', label: 'Cancelled' },
  rejected: { icon: OctagonX, className: 'text-rose-400', label: 'Rejected' },
  pending: { icon: CircleDashed, className: 'text-zinc-700', label: 'Did not run' },
};

export function StepStatusIcon({ status, className }: { status: StepStatus | 'pending'; className?: string }) {
  const s = STEP_STATUS[status] ?? STEP_STATUS.pending;
  const Icon = s.icon;
  return <Icon className={clsx('size-4 shrink-0', s.className, className)} aria-label={s.label} />;
}

export const stepStatusLabel = (s: StepStatus | 'pending') => STEP_STATUS[s]?.label ?? s;

// ------------------------------------------------------------------ triggers, steps, connections

export const TRIGGER_META: Record<RunTriggerKind, { icon: LucideIcon; label: string; tone: BadgeTone; hint: string }> = {
  manual: { icon: Hand, label: 'Manual', tone: 'slate', hint: 'Run from the UI, a runbook page, an alert or an incident, or the API.' },
  alert: { icon: Siren, label: 'Alert', tone: 'rose', hint: 'When alerts are created, acknowledged or resolved.' },
  incident: { icon: Flame, label: 'Incident', tone: 'orange', hint: 'When incidents are declared, updated or resolved.' },
  monitor: { icon: Activity, label: 'Monitor', tone: 'sky', hint: 'When a monitor goes down, degrades or recovers.' },
  schedule: { icon: CalendarClock, label: 'Schedule', tone: 'violet', hint: 'On a cron schedule.' },
  webhook: { icon: Webhook, label: 'Webhook', tone: 'accent', hint: 'When a signed HTTP request arrives at the workflow URL.' },
  rerun: { icon: RotateCcw, label: 'Re-run', tone: 'neutral', hint: 'Started again from an earlier run.' },
};

export function TriggerIcon({ type, className }: { type: RunTriggerKind; className?: string }) {
  const Icon = TRIGGER_META[type]?.icon ?? Hand;
  return <Icon className={clsx('size-4 shrink-0', className)} />;
}

export function TriggerBadge({ type, title }: { type: RunTriggerKind; title?: string }) {
  const m = TRIGGER_META[type] ?? TRIGGER_META.manual;
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} icon={<Icon />} title={title}>
      {m.label}
    </Badge>
  );
}

const GROUP_ICON: Record<ActionGroup, LucideIcon> = {
  Opsvorn: BellRing,
  Telemetry: ChartLine,
  HTTP: Globe,
  GitHub: GitBranch,
  Kubernetes: Ship,
  AWS: Cloud,
  Slack: Hash,
  Utility: Wrench,
};

export const groupIcon = (g: ActionGroup) => GROUP_ICON[g] ?? Wrench;

const CONTROL_ICON: Record<Exclude<StepKind, 'action'>, LucideIcon> = {
  if: Split,
  switch: ArrowRightLeft,
  foreach: Repeat,
  parallel: Columns2,
  wait: Hourglass,
  approval: Stamp,
  script: CodeXml,
  stop: OctagonX,
};

export const controlIcon = (k: Exclude<StepKind, 'action'>) => CONTROL_ICON[k] ?? Wrench;

/** Tile colours per kind so a flow is scannable at a glance. */
const GROUP_TONE: Record<string, string> = {
  Opsvorn: 'bg-accent-500/15 text-accent-300 ring-accent-500/30',
  Telemetry: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  HTTP: 'bg-zinc-700/40 text-zinc-200 ring-zinc-600/50',
  GitHub: 'bg-zinc-700/40 text-zinc-100 ring-zinc-600/50',
  Kubernetes: 'bg-blue-500/15 text-blue-300 ring-blue-500/30',
  AWS: 'bg-orange-500/15 text-orange-300 ring-orange-500/30',
  Slack: 'bg-fuchsia-500/15 text-fuchsia-300 ring-fuchsia-500/30',
  Utility: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/50',
  control: 'bg-violet-500/15 text-violet-300 ring-violet-500/30',
  approval: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  stop: 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
};

export function StepGlyph({ step, kind, action, size = 'md' }: { step?: WorkflowStep; kind?: StepKind; action?: string; size?: 'sm' | 'md' }) {
  const k = step?.kind ?? kind ?? 'action';
  const a = step?.kind === 'action' ? step.action : action;
  let Icon: LucideIcon;
  let tone: string;
  if (k === 'action') {
    const def = ACTION_MAP[a ?? ''];
    Icon = def ? groupIcon(def.group) : Wrench;
    tone = GROUP_TONE[def?.group ?? 'Utility']!;
  } else {
    Icon = controlIcon(k);
    tone = GROUP_TONE[k === 'approval' ? 'approval' : k === 'stop' ? 'stop' : 'control']!;
  }
  return (
    <span className={clsx('grid shrink-0 place-items-center rounded-md ring-1 ring-inset', tone, size === 'sm' ? 'size-6 [&_svg]:size-3.5' : 'size-8 [&_svg]:size-4')}>
      <Icon />
    </span>
  );
}

const CONNECTION_ICON: Record<ConnectionKind, LucideIcon> = { http: Globe, github: GitBranch, kubernetes: Ship, aws: Cloud, slack: Hash };

export const connectionIcon = (kind: ConnectionKind): LucideIcon => CONNECTION_ICON[kind] ?? Globe;

export function ConnectionGlyph({ kind, className }: { kind: ConnectionKind; className?: string }) {
  const Icon = CONNECTION_ICON[kind] ?? Globe;
  return (
    <span className={clsx('grid size-8 shrink-0 place-items-center rounded-md bg-zinc-800/80 text-zinc-300 ring-1 ring-zinc-700/60 ring-inset [&_svg]:size-4', className)}>
      <Icon />
    </span>
  );
}

// ------------------------------------------------------------------ small pieces

/** Runs per day as tiny bars (oldest first). */
export function Sparkline({ values, failed, className }: { values: number[]; failed?: boolean; className?: string }) {
  const max = Math.max(1, ...values);
  const w = 4;
  const gap = 2;
  const h = 22;
  const total = values.reduce((a, b) => a + b, 0);
  return (
    <svg
      width={values.length * (w + gap) - gap}
      height={h}
      className={clsx('shrink-0', className)}
      role="img"
      aria-label={`${pluralize(total, 'run')} in ${pluralize(values.length, 'day')}`}
    >
      <title>{`${pluralize(total, 'run')} in the last ${pluralize(values.length, 'day')}`}</title>
      {values.map((v, i) => {
        const bh = v ? Math.max(3, Math.round((v / max) * h)) : 1;
        return (
          <rect
            key={i}
            x={i * (w + gap)}
            y={h - bh}
            width={w}
            height={bh}
            rx={1}
            className={v ? (failed && i === values.length - 1 ? 'fill-rose-400/80' : 'fill-accent-400/70') : 'fill-zinc-700'}
          />
        );
      })}
    </svg>
  );
}

/** Success rate as text with a colour hint. */
export function SuccessRate({ succeeded, failed, runs, className = 'text-[13px] font-medium' }: { succeeded: number; failed: number; runs: number; className?: string }) {
  const decided = succeeded + failed;
  if (!runs || !decided)
    return (
      <span className="text-zinc-600" title="No succeeded or failed runs yet">
        —
      </span>
    );
  const pct = Math.round((succeeded / decided) * 100);
  return (
    <span className={clsx('tabular', className, pct >= 95 ? 'text-emerald-300' : pct >= 80 ? 'text-amber-300' : 'text-rose-300')} title={`${succeeded} succeeded, ${failed} failed`}>
      {pct}%
    </span>
  );
}

export function prettyJson(v: unknown): string {
  if (v === undefined) return '';
  try {
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** Monospace value viewer that keeps long payloads contained. */
export function JsonView({ value, label, maxHeight = 'max-h-72', className }: { value: unknown; label?: string; maxHeight?: string; className?: string }) {
  const text = prettyJson(value);
  return (
    <div className={clsx('min-w-0 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950', className)}>
      {label && <div className="border-b border-zinc-800/80 px-3 py-1.5 text-[11px] font-medium text-zinc-500">{label}</div>}
      <pre className={clsx('overflow-auto p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-zinc-300 wrap-anywhere', maxHeight)}>{text || <span className="text-zinc-600">empty</span>}</pre>
    </div>
  );
}

export function TagChips({ tags, max = 4, className }: { tags: string[]; max?: number; className?: string }) {
  if (!tags.length) return null;
  return (
    <span className={clsx('flex flex-wrap items-center gap-1', className)}>
      {tags.slice(0, max).map((t) => (
        <span key={t} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[10.5px] text-zinc-400">
          {t}
        </span>
      ))}
      {tags.length > max && <span className="text-[10.5px] text-zinc-500">+{tags.length - max}</span>}
    </span>
  );
}

/** Milliseconds as a compact duration (850 ms, 4.2 s, 3m 10s, 2h 5m). */
export function shortDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export const runHref = (id: string) => `/workflows/runs/${id}`;
export const workflowHref = (id: string) => `/workflows/${id}`;

/** A compact tree of a definition's steps. */
export function StepOutline({ steps, depth = 0 }: { steps: WorkflowStep[]; depth?: number }) {
  return (
    <ul className={clsx(depth > 0 && 'ml-3 border-l border-zinc-800 pl-2')}>
      {steps.map((s) => (
        <li key={s.id}>
          <div className={clsx('flex items-center gap-2 rounded-md px-2 py-1.5', s.disabled && 'opacity-50')}>
            <StepGlyph step={s} size="sm" />
            <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{stepTitle(s)}</span>
            {s.disabled && <span className="text-[10px] text-zinc-500 uppercase">off</span>}
          </div>
          {childLists(s).map((c) => (
            <div key={c.key} className="ml-3">
              <div className="px-2 pt-1 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">{c.label}</div>
              {c.steps.length ? <StepOutline steps={c.steps} depth={depth + 1} /> : <div className="ml-3 border-l border-zinc-800 py-1 pl-4 text-xs text-zinc-600">empty</div>}
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}
