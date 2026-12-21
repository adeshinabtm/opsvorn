import { clsx } from 'clsx';
import { BrushCleaning, Flag, FlaskConical, GitPullRequestArrow, Settings2, UsersRound } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import {
  describeServe,
  ROLLOUT_SCALE,
  type ChangeStatus,
  type EvalReason,
  type ExperimentStatus,
  type FlagEnvironment,
  type FlagServe,
  type FlagVariation,
  type RolloutStatus,
  type StaleReason,
} from '@shared/flags';
import { PageHeader } from '../../components/data';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { useChangeInbox, type EnvChangeResult } from './api';

const NAV = [
  { to: '/feature-flags', label: 'Flags', icon: Flag, end: true },
  { to: '/feature-flags/segments', label: 'Segments', icon: UsersRound },
  { to: '/feature-flags/experiments', label: 'Experiments', icon: FlaskConical },
  { to: '/feature-flags/changes', label: 'Changes', icon: GitPullRequestArrow },
  { to: '/feature-flags/cleanup', label: 'Cleanup', icon: BrushCleaning },
  { to: '/feature-flags/setup', label: 'Setup', icon: Settings2 },
];

/** Page header and section navigation shared by the top-level feature flag screens. */
export function FlagsShell({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  const pending = useChangeInbox('pending');
  const waiting = pending.data?.length ?? 0;
  return (
    <>
      <PageHeader icon={<Flag />} title={title} description={description} actions={actions} />
      <nav aria-label="Feature flags" className="mb-6 flex items-center gap-1 overflow-x-auto border-b border-zinc-800">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={({ isActive }) =>
              clsx(
                'focus-ring relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors [&_svg]:size-3.5',
                isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              )
            }
          >
            <n.icon />
            {n.label}
            {n.label === 'Changes' && waiting > 0 && (
              <span className="tabular rounded-full bg-amber-500/20 px-1.5 py-px text-[10px] text-amber-200" title={`${waiting} awaiting approval`}>
                {waiting}
              </span>
            )}
          </NavLink>
        ))}
      </nav>
      {children}
    </>
  );
}

// ---------------------------------------------------------------------------------- variations

const PALETTE = ['#818cf8', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c', '#2dd4bf', '#e879f9', '#a3e635', '#f87171'];
const ON_COLOR = '#34d399';
const OFF_COLOR = '#71717a';

/** A stable color per variation: green/grey for booleans, a palette by position otherwise. */
export function variationColor(variations: FlagVariation[], key: string): string {
  const i = variations.findIndex((v) => v.key === key);
  const v = variations[i];
  if (!v) return '#52525b';
  if (typeof v.value === 'boolean') return v.value ? ON_COLOR : OFF_COLOR;
  return PALETTE[i % PALETTE.length]!;
}

export function formatValue(value: unknown, max = 60): string {
  if (value === undefined) return '—';
  const text = JSON.stringify(value) ?? String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function VariationChip({ variations, variation, value, className }: { variations: FlagVariation[]; variation: string; value?: boolean; className?: string }) {
  const v = variations.find((x) => x.key === variation);
  return (
    <span className={clsx('inline-flex h-5 max-w-full min-w-0 items-center gap-1.5 rounded-md bg-zinc-800/70 px-1.5 text-[11px] font-medium text-zinc-200 ring-1 ring-zinc-700/60 ring-inset', className)}>
      <span className="size-2 shrink-0 rounded-full" style={{ background: variationColor(variations, variation) }} />
      <span className="truncate">{variation}</span>
      {value && v && <span className="truncate font-mono text-[10px] text-zinc-500">{formatValue(v.value, 24)}</span>}
    </span>
  );
}

/** Horizontal bar of what a rule serves: one color, or the split's shares. */
export function ServeBar({ serve, variations, className }: { serve: FlagServe; variations: FlagVariation[]; className?: string }) {
  const parts =
    serve.variation !== undefined
      ? [{ variation: serve.variation, weight: ROLLOUT_SCALE }]
      : (serve.rollout?.weights.filter((w) => w.weight > 0) ?? []);
  return (
    <div className={clsx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)} title={describeServe(serve)}>
      {parts.map((p) => (
        <div key={p.variation} style={{ width: `${(p.weight / ROLLOUT_SCALE) * 100}%`, background: variationColor(variations, p.variation) }} />
      ))}
    </div>
  );
}

/** Values shown as chips where an editor is read-only. */
export function ValueChips({ values, empty = 'None', className }: { values: string[]; empty?: string; className?: string }) {
  if (!values.length) return <span className="text-xs text-zinc-600">{empty}</span>;
  return (
    <div className={clsx('flex flex-wrap gap-1', className)}>
      {values.map((v) => (
        <span key={v} className="inline-flex h-5 max-w-full items-center truncate rounded bg-zinc-800/80 px-1.5 font-mono text-[11px] text-zinc-300">
          {v}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------- environments

export function EnvDot({ color, className }: { color: string; className?: string }) {
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', className)} style={{ background: color || '#71717a' }} />;
}

export function EnvName({ env, className }: { env: FlagEnvironment | undefined; className?: string }) {
  if (!env) return null;
  return (
    <span className={clsx('inline-flex items-center gap-1.5', className)}>
      <EnvDot color={env.color} />
      {env.name}
    </span>
  );
}

export const ENV_COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899', '#71717a'];

/** Names a label-less Toggle for screen readers without changing the layout. */
export function NamedSwitch({ name, children }: { name: string; children: ReactNode }) {
  return (
    <label className="inline-flex shrink-0">
      <span className="sr-only">{name}</span>
      {children}
    </label>
  );
}

// ---------------------------------------------------------------------------------- badges

const CHANGE_STATUS: Record<ChangeStatus, [BadgeTone, string]> = {
  applied: ['emerald', 'Applied'],
  pending: ['amber', 'Awaiting approval'],
  scheduled: ['sky', 'Scheduled'],
  rejected: ['rose', 'Rejected'],
  cancelled: ['neutral', 'Cancelled'],
  failed: ['rose', 'Failed'],
};

export function ChangeStatusBadge({ status }: { status: ChangeStatus }) {
  const [tone, label] = CHANGE_STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export const ROLLOUT_STATUS: Record<RolloutStatus, [BadgeTone, string]> = {
  running: ['accent', 'Rolling out'],
  paused: ['amber', 'Paused'],
  completed: ['emerald', 'Completed'],
  rolled_back: ['rose', 'Rolled back'],
  cancelled: ['neutral', 'Stopped'],
};

export function RolloutStatusBadge({ status }: { status: RolloutStatus }) {
  const [tone, label] = ROLLOUT_STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export const STALE_LABELS: Record<StaleReason, string> = {
  fully_rolled_out: 'Fully rolled out',
  unused: 'Not evaluated for 7 days',
  never_evaluated: 'Never evaluated',
};

export function StaleBadge({ reasons }: { reasons: StaleReason[] }) {
  if (!reasons.length) return null;
  return (
    <Badge tone="orange" title={reasons.map((r) => STALE_LABELS[r]).join(' · ')}>
      {reasons.includes('fully_rolled_out') ? 'Ready to remove' : 'Stale'}
    </Badge>
  );
}

export const REASONS: Record<EvalReason, [BadgeTone, string]> = {
  TARGETING_MATCH: ['accent', 'Targeting match'],
  SPLIT: ['violet', 'Percentage split'],
  DEFAULT: ['neutral', 'Default rule'],
  DISABLED: ['slate', 'Flag is off'],
  PREREQUISITE_FAILED: ['amber', 'Prerequisite not met'],
  ERROR: ['rose', 'Error'],
};

export function ReasonBadge({ reason }: { reason: EvalReason }) {
  const [tone, label] = REASONS[reason];
  return (
    <Badge tone={tone} title={reason}>
      {label}
    </Badge>
  );
}

const EXPERIMENT_STATUS: Record<ExperimentStatus, [BadgeTone, string]> = {
  draft: ['neutral', 'Draft'],
  running: ['accent', 'Running'],
  stopped: ['slate', 'Stopped'],
};

export function ExperimentStatusBadge({ status }: { status: ExperimentStatus }) {
  const [tone, label] = EXPERIMENT_STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

/** Toast text for the outcome of a targeting change, which may need approval or wait for a schedule. */
export function outcomeMessage(res: EnvChangeResult, envName: string): string {
  if (res.status === 'unchanged') return 'Nothing changed';
  if (res.status === 'pending') return `Sent for approval in ${envName}`;
  if (res.status === 'scheduled') return `Scheduled for ${formatDateTime(res.change.scheduledFor)}`;
  if (res.status === 'applied') return `Saved in ${envName}`;
  return `Change ${res.status}`;
}

/** A search param as state; the default value is kept out of the URL. */
export function useParam<T extends string>(name: string, fallback: T, allowed?: readonly T[]): [T, (v: T) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get(name);
  const value = raw !== null && (!allowed || allowed.includes(raw as T)) ? (raw as T) : fallback;
  const set = useCallback(
    (v: T) =>
      setParams(
        (p) => {
          const n = new URLSearchParams(p);
          if (v === fallback || v === '') n.delete(name);
          else n.set(name, v);
          return n;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** A short random id for new rules (the server keeps ids stable across edits). */
export const newId = () => Math.random().toString(36).slice(2, 10);

/** JSON with sorted keys, for comparing drafts with saved configs. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v,
  );
}
