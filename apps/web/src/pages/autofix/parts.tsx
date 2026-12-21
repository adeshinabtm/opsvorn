// Shared pieces of the autofix pages: navigation, status badges, source icons and small formatters.
import { clsx } from 'clsx';
import {
  Bug,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Database,
  ExternalLink,
  FlaskConical,
  GitMerge,
  GitPullRequestClosed,
  GitPullRequestDraft,
  LoaderCircle,
  ScanSearch,
  ShieldAlert,
  TestTubeDiagonal,
  TrendingDown,
  Undo2,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import {
  AUTOFIX_FIXER_LABELS,
  AUTOFIX_SOURCE_LABELS,
  AUTOFIX_STATUS_LABELS,
  type AutofixCheckStatus,
  type AutofixCiState,
  type AutofixFixer,
  type AutofixSource,
  type AutofixStatus,
  type AutofixStepState,
  type AutofixSessionSummary,
} from '@shared/autofix';
import { Badge, type BadgeTone } from '../../components/ui';

const NAV = [
  { to: '/autofix', label: 'Sessions', end: true },
  { to: '/autofix/metrics', label: 'Metrics' },
  { to: '/autofix/policy', label: 'Policy' },
  { to: '/autofix/connections', label: 'Connections' },
];

export function AutofixNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Autofix">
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

// ---------------------------------------------------------------- status

const STATUS_TONES: Record<AutofixStatus, BadgeTone> = {
  running: 'sky',
  awaiting_approval: 'amber',
  opening: 'sky',
  pr_open: 'accent',
  merged: 'emerald',
  closed: 'neutral',
  suggested: 'violet',
  failed: 'rose',
  rejected: 'neutral',
};

const STATUS_ICONS: Record<AutofixStatus, LucideIcon> = {
  running: LoaderCircle,
  awaiting_approval: CircleDashed,
  opening: LoaderCircle,
  pr_open: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
  suggested: CircleAlert,
  failed: CircleX,
  rejected: CircleMinus,
};

export function AutofixStatusBadge({ status, reverted, className }: { status: AutofixStatus; reverted?: boolean; className?: string }) {
  if (reverted)
    return (
      <Badge tone="orange" icon={<Undo2 />} className={className} title="The merged fix was reverted">
        Reverted
      </Badge>
    );
  const Icon = STATUS_ICONS[status];
  return (
    <Badge tone={STATUS_TONES[status]} icon={<Icon className={clsx((status === 'running' || status === 'opening') && 'animate-spin')} />} className={className}>
      {AUTOFIX_STATUS_LABELS[status]}
    </Badge>
  );
}

const CI_META: Record<AutofixCiState, { label: string; tone: BadgeTone; icon: LucideIcon }> = {
  none: { label: 'No CI', tone: 'neutral', icon: CircleMinus },
  pending: { label: 'CI pending', tone: 'amber', icon: CircleDashed },
  running: { label: 'CI running', tone: 'sky', icon: LoaderCircle },
  passed: { label: 'CI passed', tone: 'emerald', icon: CircleCheck },
  failed: { label: 'CI failed', tone: 'rose', icon: CircleX },
};

export function CiBadge({ state, className }: { state: AutofixCiState; className?: string }) {
  const m = CI_META[state];
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} icon={<Icon className={clsx(state === 'running' && 'animate-spin')} />} className={className}>
      {m.label}
    </Badge>
  );
}

export const CI_STATE_LABELS: Record<AutofixCiState, string> = { none: 'No checks', pending: 'Pending', running: 'Running', passed: 'Passed', failed: 'Failed' };

export function CiStateIcon({ state, className }: { state: AutofixCiState; className?: string }) {
  const m = CI_META[state];
  const Icon = m.icon;
  const tone = { emerald: 'text-emerald-400', rose: 'text-rose-400', amber: 'text-amber-400', sky: 'text-sky-400' }[m.tone as string] ?? 'text-zinc-500';
  return <Icon className={clsx('size-3.5 shrink-0', tone, state === 'running' && 'animate-spin', className)} />;
}

export function CheckIcon({ status, className }: { status: AutofixCheckStatus; className?: string }) {
  const map: Record<AutofixCheckStatus, [LucideIcon, string]> = {
    pass: [CircleCheck, 'text-emerald-400'],
    fail: [CircleX, 'text-rose-400'],
    warn: [CircleAlert, 'text-amber-400'],
    skip: [CircleMinus, 'text-zinc-500'],
  };
  const [Icon, tone] = map[status];
  return <Icon className={clsx('size-4 shrink-0', tone, className)} />;
}

export function StepStateIcon({ state, className }: { state: AutofixStepState | 'pending'; className?: string }) {
  const map: Record<AutofixStepState | 'pending', [LucideIcon, string]> = {
    started: [LoaderCircle, 'animate-spin text-sky-400'],
    ok: [CircleCheck, 'text-emerald-400'],
    warn: [CircleAlert, 'text-amber-400'],
    error: [CircleX, 'text-rose-400'],
    skipped: [CircleMinus, 'text-zinc-500'],
    info: [CircleDashed, 'text-sky-400'],
    pending: [CircleDashed, 'text-zinc-600'],
  };
  const [Icon, tone] = map[state];
  return <Icon className={clsx('size-4 shrink-0', tone, className)} />;
}

// ---------------------------------------------------------------- sources and fixers

export const SOURCE_ICONS: Record<AutofixSource, LucideIcon> = {
  apm_error: Zap,
  error: Bug,
  debugger: ScanSearch,
  ci_test: TestTubeDiagonal,
  quality: FlaskConical,
  codesec: ShieldAlert,
  dbm: Database,
  optimization: TrendingDown,
  manual: CircleAlert,
};

export function SourceBadge({ source, className }: { source: AutofixSource; className?: string }) {
  const Icon = SOURCE_ICONS[source];
  return (
    <Badge tone="slate" icon={<Icon />} className={className}>
      {AUTOFIX_SOURCE_LABELS[source]}
    </Badge>
  );
}

export function FixerBadge({ fixer, className }: { fixer: AutofixFixer; className?: string }) {
  return (
    <Badge tone={fixer === 'model' ? 'violet' : 'sky'} className={className} title={fixer === 'model' ? 'Written by the AI model' : 'Deterministic fixer (no model)'}>
      {AUTOFIX_FIXER_LABELS[fixer]}
    </Badge>
  );
}

export function DiffStat({ additions, deletions, className }: { additions: number | null; deletions: number | null; className?: string }) {
  if (additions === null && deletions === null) return null;
  return (
    <span className={clsx('tabular font-mono text-xs whitespace-nowrap', className)}>
      <span className="text-emerald-400">+{additions ?? 0}</span> <span className="text-rose-400">−{deletions ?? 0}</span>
    </span>
  );
}

/** "#41" linking to the pull request, opened in a new tab. */
export function PrLink({ s, className }: { s: Pick<AutofixSessionSummary, 'prUrl' | 'prNumber'>; className?: string }) {
  if (!s.prUrl || s.prNumber === null) return null;
  return (
    <a
      href={s.prUrl}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(e) => e.stopPropagation()}
      className={clsx('inline-flex items-center gap-1 font-mono text-xs text-accent-300 hover:text-accent-200 hover:underline', className)}
    >
      #{s.prNumber}
      <ExternalLink className="size-3" />
    </a>
  );
}

const CALLOUT_TONES = {
  amber: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-100 [&_svg]:text-amber-400',
  rose: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-100 [&_svg]:text-rose-400',
  sky: 'border-sky-500/25 bg-sky-500/[0.06] text-sky-100 [&_svg]:text-sky-400',
  violet: 'border-violet-500/25 bg-violet-500/[0.06] text-violet-100 [&_svg]:text-violet-400',
  emerald: 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-100 [&_svg]:text-emerald-400',
} as const;

export function Callout({
  tone = 'sky',
  icon,
  title,
  children,
  action,
  className,
}: {
  tone?: keyof typeof CALLOUT_TONES;
  icon: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={clsx('flex items-start gap-3 rounded-lg border px-3.5 py-2.5', CALLOUT_TONES[tone], className)} role="status">
      <span className="mt-0.5 shrink-0 [&_svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="font-medium">{title}</div>
        {children && <div className="mt-0.5 text-xs leading-relaxed text-zinc-300">{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

export const shortSha = (sha: string | null | undefined) => (sha ? (sha.length > 12 ? sha.slice(0, 7) : sha) : '');

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = s / 60;
  if (m < 60) return `${Math.round(m)} min`;
  const h = m / 60;
  if (h < 48) return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  return `${Math.round(h / 24)} d`;
}
