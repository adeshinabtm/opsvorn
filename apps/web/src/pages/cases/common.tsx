import clsx from 'clsx';
import { AlarmClock, Bot, CircleCheck, Clock, Plus, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import {
  CATEGORY_META,
  formatSlaDuration,
  PRIORITY_META,
  type CasePriority,
  type CaseSla,
  type CaseSource,
  type SlaClock,
  type SlaState,
  type StatusCategory,
  type StatusColor,
  type TicketKind,
  type UserRef,
} from '@shared/cases';
import { PageHeader } from '../../components/data';
import { Avatar, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useNow } from '../incidents/common';
import { CreateCaseModal } from './CreateCaseModal';

export const caseHref = (c: { key: string } | string) => `/cases/${typeof c === 'string' ? c : c.key}`;

const PRIORITY_CLASS: Record<CasePriority, string> = {
  P1: 'bg-rose-500/20 text-rose-200 ring-rose-500/45',
  P2: 'bg-orange-500/18 text-orange-200 ring-orange-500/40',
  P3: 'bg-amber-500/15 text-amber-200 ring-amber-500/35',
  P4: 'bg-sky-500/12 text-sky-200 ring-sky-500/30',
  P5: 'bg-slate-500/15 text-slate-300 ring-slate-500/30',
};

/** Solid colour per priority, for charts and accents. */
export const PRIORITY_COLOR: Record<CasePriority, string> = {
  P1: '#f43f5e',
  P2: '#fb923c',
  P3: '#fbbf24',
  P4: '#38bdf8',
  P5: '#94a3b8',
};

export function PriorityChip({ priority, label, className }: { priority: CasePriority; label?: boolean; className?: string }) {
  return (
    <span
      title={`${PRIORITY_META[priority].label}: ${PRIORITY_META[priority].description}`}
      className={clsx(
        'tabular inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[11px] leading-none font-semibold whitespace-nowrap ring-1 ring-inset',
        PRIORITY_CLASS[priority],
        className,
      )}
    >
      {priority}
      {label && <span className="ml-1 font-medium opacity-80">{PRIORITY_META[priority].label}</span>}
    </span>
  );
}

export const STATUS_DOT: Record<StatusColor, string> = {
  slate: 'bg-slate-400',
  sky: 'bg-sky-400',
  violet: 'bg-violet-400',
  amber: 'bg-amber-400',
  orange: 'bg-orange-400',
  rose: 'bg-rose-400',
  emerald: 'bg-emerald-400',
};

const STATUS_CHIP: Record<StatusColor, string> = {
  slate: 'bg-slate-500/12 text-slate-300 ring-slate-500/25',
  sky: 'bg-sky-500/12 text-sky-300 ring-sky-500/25',
  violet: 'bg-violet-500/12 text-violet-300 ring-violet-500/25',
  amber: 'bg-amber-500/12 text-amber-300 ring-amber-500/25',
  orange: 'bg-orange-500/12 text-orange-300 ring-orange-500/25',
  rose: 'bg-rose-500/12 text-rose-300 ring-rose-500/25',
  emerald: 'bg-emerald-500/12 text-emerald-300 ring-emerald-500/25',
};

export const STATUS_HEX: Record<StatusColor, string> = {
  slate: '#94a3b8',
  sky: '#38bdf8',
  violet: '#a78bfa',
  amber: '#fbbf24',
  orange: '#fb923c',
  rose: '#fb7185',
  emerald: '#34d399',
};

export function StatusChip({ name, color, category, className }: { name: string; color: StatusColor; category?: StatusCategory; className?: string }) {
  return (
    <span
      title={category ? CATEGORY_META[category].label : undefined}
      className={clsx(
        'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[11px] leading-none font-medium whitespace-nowrap ring-1 ring-inset',
        STATUS_CHIP[color],
        className,
      )}
    >
      <span className={clsx('size-1.5 rounded-full', STATUS_DOT[color])} />
      {name}
    </span>
  );
}

export function Person({ user, fallback = 'Unassigned', size = 'xs', className }: { user: UserRef | null | undefined; fallback?: string; size?: 'xs' | 'sm'; className?: string }) {
  if (!user) return <span className={clsx('text-zinc-500', className)}>{fallback}</span>;
  return (
    <span className={clsx('inline-flex min-w-0 items-center gap-1.5', className)} title={user.email}>
      <Avatar name={user.name} size={size} />
      <span className="truncate text-zinc-200">{user.name}</span>
    </span>
  );
}

// ------------------------------------------------------------------ SLA timers

const SLA_TONE: Record<SlaState, string> = {
  none: 'text-zinc-500',
  running: 'bg-sky-500/10 text-sky-300 ring-sky-500/25',
  at_risk: 'bg-amber-500/12 text-amber-300 ring-amber-500/30',
  breached: 'bg-rose-500/15 text-rose-300 ring-rose-500/35',
  met: 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25',
  missed: 'bg-zinc-800 text-zinc-400 ring-zinc-700',
};

/** A clock re-evaluated against the current time (the API computes it at fetch time). */
export function liveClock(c: SlaClock, now: number): SlaClock {
  if (!c.dueAt || c.metAt || !c.targetMins) return c;
  const remaining = new Date(c.dueAt).getTime() - now;
  const state: SlaState = remaining < 0 ? 'breached' : remaining < c.targetMins * 60_000 * 0.25 ? 'at_risk' : 'running';
  return { ...c, remainingMs: remaining, state };
}

const RUNNING = new Set<SlaState>(['running', 'at_risk', 'breached']);

/** The most urgent running clock of a case, re-evaluated every 30 seconds. */
export function SlaBadge({ sla, className, compact }: { sla: CaseSla; className?: string; compact?: boolean }) {
  const now = useNow(30_000, RUNNING.has(sla.overall));
  const clocks = (
    [
      ['response', liveClock(sla.response, now)],
      ['resolution', liveClock(sla.resolution, now)],
    ] as const
  ).filter(([, c]) => RUNNING.has(c.state));
  clocks.sort((a, b) => (a[1].remainingMs ?? 0) - (b[1].remainingMs ?? 0));
  const next = clocks[0];
  if (!next) {
    if (sla.overall === 'none') return null;
    const missed = sla.response.state === 'missed' || sla.resolution.state === 'missed';
    return (
      <span className={clsx('inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset', SLA_TONE[missed ? 'missed' : 'met'], className)}>
        {missed ? <TriangleAlert className="size-3" /> : <CircleCheck className="size-3" />}
        {missed ? 'SLA missed' : 'SLA met'}
      </span>
    );
  }
  const [kind, c] = next;
  const left = formatSlaDuration(c.remainingMs ?? 0);
  const verb = kind === 'response' ? 'Respond' : 'Resolve';
  const text = c.state === 'breached' ? (compact ? `−${left}` : `${verb} overdue ${left}`) : compact ? left : `${verb} in ${left}`;
  return (
    <span
      title={`${kind === 'response' ? 'Response' : 'Resolution'} SLA ${c.state === 'breached' ? 'breached' : 'due'} ${new Date(c.dueAt!).toLocaleString()}`}
      className={clsx('tabular inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset', SLA_TONE[c.state], className)}
    >
      {c.state === 'breached' ? <AlarmClock className="size-3" /> : <Clock className="size-3" />}
      {text}
    </span>
  );
}

/** One SLA clock with a progress bar, for the case detail. */
export function SlaClockRow({ label, clock, createdAt }: { label: string; clock: SlaClock; createdAt: string }) {
  const now = useNow(30_000, RUNNING.has(clock.state));
  const c = liveClock(clock, now);
  if (c.state === 'none') {
    return (
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-zinc-400">{label}</span>
        <span className="text-zinc-600">No target</span>
      </div>
    );
  }
  const total = (c.targetMins ?? 0) * 60_000;
  const start = new Date(createdAt).getTime();
  const end = c.metAt ? new Date(c.metAt).getTime() : now;
  const used = total ? Math.min(1, Math.max(0, (end - start) / total)) : 0;
  const bar = c.state === 'breached' || c.state === 'missed' ? 'bg-rose-400' : c.state === 'at_risk' ? 'bg-amber-400' : c.state === 'met' ? 'bg-emerald-400' : 'bg-sky-400';
  const detail =
    c.state === 'met'
      ? `Met in ${formatSlaDuration(end - start)}`
      : c.state === 'missed'
        ? `Missed by ${formatSlaDuration(end - start - total)}`
        : c.state === 'breached'
          ? `Overdue by ${formatSlaDuration(-(c.remainingMs ?? 0))}`
          : `${formatSlaDuration(c.remainingMs ?? 0)} left`;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-zinc-400">
          {label} <span className="text-zinc-600">· {formatSlaDuration(total)}</span>
        </span>
        <span className={clsx('tabular font-medium', c.state === 'breached' || c.state === 'missed' ? 'text-rose-300' : c.state === 'at_risk' ? 'text-amber-300' : c.state === 'met' ? 'text-emerald-300' : 'text-zinc-200')}>
          {detail}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
        <div className={clsx('h-full rounded-full transition-[width]', bar)} style={{ width: `${Math.max(2, used * 100)}%` }} />
      </div>
      {c.dueAt && !c.metAt && <div className="text-[11px] text-zinc-600">Due {new Date(c.dueAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ sources and tickets

export const TICKET_LABEL: Record<TicketKind, string> = { jira: 'Jira', servicenow: 'ServiceNow' };

export function TicketGlyph({ kind, className }: { kind: TicketKind | 'slack' | 'teams' | 'bridge'; className?: string }) {
  const tone =
    kind === 'jira'
      ? 'bg-sky-500/15 text-sky-300'
      : kind === 'servicenow'
        ? 'bg-emerald-500/15 text-emerald-300'
        : kind === 'slack'
          ? 'bg-fuchsia-500/15 text-fuchsia-300'
          : kind === 'teams'
            ? 'bg-indigo-500/15 text-indigo-300'
            : 'bg-teal-500/15 text-teal-300';
  const letter = kind === 'jira' ? 'J' : kind === 'servicenow' ? 'SN' : kind === 'slack' ? '#' : kind === 'teams' ? 'T' : '▶';
  return <span className={clsx('inline-flex size-5 shrink-0 items-center justify-center rounded text-[9.5px] font-bold', tone, className)}>{letter}</span>;
}

export function sourceText(s: CaseSource): string {
  switch (s.kind) {
    case 'alert':
      return s.ref ? `Alert #${s.ref}` : 'Alert';
    case 'incident':
      return 'Incident follow-up';
    case 'signal':
      return 'Security signal';
    case 'finding':
      return 'Finding';
    case 'rule':
      return 'Automation rule';
    case 'api':
      return 'API';
    case 'jira':
      return 'Jira';
    case 'servicenow':
      return 'ServiceNow';
    case 'slack':
      return 'Slack';
    default:
      return 'Opened by hand';
  }
}

export function SourceIcon({ source, className }: { source: CaseSource; className?: string }) {
  if (source.kind !== 'rule' && !source.ruleId) return null;
  return (
    <span title="Opened by a rule" className={clsx('shrink-0', className)}>
      <Bot className="size-3.5 text-violet-300/80" aria-label="Opened by a rule" />
    </span>
  );
}

// ------------------------------------------------------------------ navigation

const NAV = [
  { to: '/cases', label: 'Cases', end: true },
  { to: '/cases/board', label: 'Board' },
  { to: '/cases/analytics', label: 'Analytics' },
  { to: '/cases/settings', label: 'Settings' },
];

export function CasesNav({ extra }: { extra?: ReactNode }) {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Cases">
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
      {extra && <div className="ml-auto flex items-center gap-2 pb-1">{extra}</div>}
    </nav>
  );
}

/** Header shared by the case pages: title, "New case" and the section tabs. */
export function CasesHeader({ description, extra, actions, defaultProjectId }: { description: ReactNode; extra?: ReactNode; actions?: ReactNode; defaultProjectId?: string }) {
  const canAct = useCan('responder');
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageHeader
        title="Cases"
        description={description}
        actions={
          <>
            {actions}
            {canAct && (
              <Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>
                New case
              </Button>
            )}
          </>
        }
      />
      <CasesNav extra={extra} />
      <CreateCaseModal open={open} onClose={() => setOpen(false)} defaultProjectId={defaultProjectId} />
    </>
  );
}
