import clsx from 'clsx';
import { Check, UserMinus } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import {
  formatDurationMs,
  INCIDENT_SEVERITIES,
  SEVERITY_META,
  STATE_META,
  type IncidentSeverity,
  type IncidentState,
  type UserRef,
} from '@shared/incidents';
import { Input } from '../../components/form';
import { Popover } from '../../components/overlay';
import { Avatar } from '../../components/ui';
import { useUsers } from '../../lib/hooks';

export const incidentHref = (i: { key: string } | string) => `/incidents/${typeof i === 'string' ? i : i.key}`;

const SEVERITY_CLASS: Record<IncidentSeverity, string> = {
  'SEV-1': 'bg-rose-500/20 text-rose-200 ring-rose-500/45',
  'SEV-2': 'bg-orange-500/18 text-orange-200 ring-orange-500/40',
  'SEV-3': 'bg-amber-500/15 text-amber-200 ring-amber-500/35',
  'SEV-4': 'bg-sky-500/12 text-sky-200 ring-sky-500/30',
  'SEV-5': 'bg-slate-500/15 text-slate-300 ring-slate-500/30',
  unknown: 'bg-zinc-800 text-zinc-400 ring-zinc-700',
};

/** Solid colour per severity, for charts and accents. */
export const SEVERITY_COLOR: Record<IncidentSeverity, string> = {
  'SEV-1': '#f43f5e',
  'SEV-2': '#fb923c',
  'SEV-3': '#fbbf24',
  'SEV-4': '#38bdf8',
  'SEV-5': '#94a3b8',
  unknown: '#52525b',
};

export const SEVERITY_OPTIONS = INCIDENT_SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label, hint: SEVERITY_META[s].description }));

export function SeverityChip({ severity, className, title }: { severity: IncidentSeverity; className?: string; title?: string }) {
  return (
    <span
      title={title ?? SEVERITY_META[severity].description}
      className={clsx(
        'tabular inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[11px] leading-none font-semibold whitespace-nowrap ring-1 ring-inset',
        SEVERITY_CLASS[severity],
        className,
      )}
    >
      {SEVERITY_META[severity].label}
    </span>
  );
}

const STATE_CLASS: Record<IncidentState, { chip: string; dot: string }> = {
  active: { chip: 'bg-rose-500/12 text-rose-300 ring-rose-500/25', dot: 'bg-rose-400' },
  stable: { chip: 'bg-amber-500/12 text-amber-300 ring-amber-500/25', dot: 'bg-amber-400' },
  resolved: { chip: 'bg-emerald-500/12 text-emerald-300 ring-emerald-500/25', dot: 'bg-emerald-400' },
};

export function StateBadge({ state, className }: { state: IncidentState; className?: string }) {
  const c = STATE_CLASS[state];
  return (
    <span
      title={STATE_META[state].description}
      className={clsx(
        'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[11px] leading-none font-medium whitespace-nowrap ring-1 ring-inset',
        c.chip,
        className,
      )}
    >
      <span className="relative flex size-1.5">
        {state === 'active' && <span className={clsx('absolute inline-flex size-full animate-ping rounded-full opacity-60', c.dot)} />}
        <span className={clsx('relative inline-flex size-1.5 rounded-full', c.dot)} />
      </span>
      {STATE_META[state].label}
    </span>
  );
}

/** Re-renders every `ms` so durations of ongoing incidents keep counting. */
export function useNow(ms = 30_000, enabled = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, enabled]);
  return now;
}

/** "3h 05m" from `from` until `to` (or now, ticking, while the incident is open). */
export function LiveDuration({ from, to, className }: { from: string; to?: string | null; className?: string }) {
  const now = useNow(15_000, !to);
  const end = to ? new Date(to).getTime() : now;
  return <span className={clsx('tabular', className)}>{formatDurationMs(end - new Date(from).getTime())}</span>;
}

export function UserChip({ user, size = 'xs', className, fallback = 'Unassigned' }: { user: UserRef | null | undefined; size?: 'xs' | 'sm'; className?: string; fallback?: string }) {
  if (!user) return <span className={clsx('text-zinc-500', className)}>{fallback}</span>;
  return (
    <span className={clsx('inline-flex min-w-0 items-center gap-1.5', className)} title={user.email}>
      <Avatar name={user.name} size={size} />
      <span className="truncate text-zinc-200">{user.name}</span>
    </span>
  );
}

const NAV = [
  { to: '/incidents', label: 'Incidents', end: true },
  { to: '/incidents/follow-ups', label: 'Follow-ups' },
  { to: '/incidents/analytics', label: 'Analytics' },
  { to: '/incidents/settings', label: 'Settings' },
];

export function IncidentsNav({ extra }: { extra?: ReactNode }) {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Incidents">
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

/** Tags as small mono chips. */
export function TagList({ tags, max = 6, wrap = true, className }: { tags: string[]; max?: number; wrap?: boolean; className?: string }) {
  if (!tags.length) return null;
  const shown = tags.slice(0, max);
  return (
    <span className={clsx('inline-flex items-center gap-1', wrap ? 'flex-wrap' : 'min-w-0 overflow-hidden', className)}>
      {shown.map((t) => (
        <span key={t} className="inline-flex h-5 items-center rounded bg-zinc-800/80 px-1.5 font-mono text-[10.5px] text-zinc-400 ring-1 ring-zinc-700/50 ring-inset">
          {t}
        </span>
      ))}
      {tags.length > max && <span className="text-[11px] text-zinc-500">+{tags.length - max}</span>}
    </span>
  );
}

const PICKER_ROW = 'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100';

export function UserPickerOption({ user, selected, onClick }: { user: Pick<UserRef, 'id' | 'name'>; selected: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={user.name} className={PICKER_ROW} onClick={onClick}>
      <Avatar name={user.name} size="xs" />
      <span className="min-w-0 flex-1 truncate">{user.name}</span>
      {selected && <Check className="size-3.5 text-accent-300" />}
    </button>
  );
}

/** Searchable people picker in a popover (commander, roles, assignees). */
export function UserPicker({
  value,
  onChange,
  trigger,
  noneLabel,
  align = 'left',
  title,
}: {
  value: string | null | undefined;
  onChange: (userId: string | null) => void;
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  /** When set, offers clearing the selection with this label. */
  noneLabel?: string;
  align?: 'left' | 'right';
  title?: string;
}) {
  const users = useUsers();
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (users.data ?? []).filter((u) => !needle || u.name.toLowerCase().includes(needle) || u.email.toLowerCase().includes(needle));
  }, [users.data, q]);
  return (
    <Popover trigger={trigger} align={align} width="w-64" className="p-1.5">
      {(close) => (
        <div className="flex flex-col gap-1">
          {title && <div className="px-1.5 pt-0.5 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{title}</div>}
          <Input inputSize="sm" autoFocus placeholder="Search people…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="max-h-64 overflow-y-auto">
            {noneLabel && value && (
              <button
                type="button"
                className={clsx(PICKER_ROW, 'text-zinc-400')}
                onClick={() => {
                  onChange(null);
                  close();
                }}
              >
                <UserMinus className="size-3.5" />
                {noneLabel}
              </button>
            )}
            {list.map((u) => (
              <UserPickerOption
                key={u.id}
                user={u}
                selected={u.id === value}
                onClick={() => {
                  if (u.id !== value) onChange(u.id);
                  close();
                }}
              />
            ))}
            {!list.length && <div className="px-2 py-3 text-center text-xs text-zinc-500">{users.isLoading ? 'Loading…' : 'Nobody matches'}</div>}
          </div>
        </div>
      )}
    </Popover>
  );
}
