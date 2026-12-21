import { clsx } from 'clsx';
import { ArrowLeftRight, Hand, HandHelping } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { Avatar, Badge, type BadgeTone } from '../../components/ui';
import { browserTimezone, formatDuration, formatInZone } from '../../lib/format';
import type { Person, SwapKind, SwapStatus, SwapView } from './api';

const NAV = [
  { to: '/on-call', label: 'My on-call', end: true },
  { to: '/on-call/swaps', label: 'Swaps & cover', count: 'swaps' as const },
  { to: '/on-call/handoffs', label: 'Handoffs', count: 'handoffs' as const },
  { to: '/on-call/time-off', label: 'Time off' },
  { to: '/on-call/reports', label: 'Burden & fairness' },
  { to: '/on-call/coverage', label: 'Coverage' },
  { to: '/on-call/settings', label: 'Settings' },
];

export function OnCallNav({ counts, extra }: { counts?: { swaps?: number; handoffs?: number }; extra?: ReactNode }) {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="On-call">
      {NAV.map((n) => {
        const count = n.count ? counts?.[n.count] : undefined;
        return (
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
            {count ? <span className="rounded-full bg-accent-500/20 px-1.5 text-[10px] leading-4 font-semibold text-accent-200">{count}</span> : null}
          </NavLink>
        );
      })}
      {extra && <div className="ml-auto flex items-center gap-2 pb-1">{extra}</div>}
    </nav>
  );
}

/** Re-renders every `ms` so countdowns stay fresh. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const DAY_FMT: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };
const TIME_FMT: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };

/** "Mon, Dec 14 · 09:00 → Tue, Dec 15 · 09:00" in `tz` (or "Mon, Dec 14 · 09:00–17:00" within a day). */
export function formatRange(start: string, end: string, tz: string = browserTimezone()): string {
  const d1 = formatInZone(start, tz, DAY_FMT);
  const d2 = formatInZone(end, tz, DAY_FMT);
  const t1 = formatInZone(start, tz, TIME_FMT);
  const t2 = formatInZone(end, tz, TIME_FMT);
  if (d1 === d2) return `${d1} · ${t1}–${t2}`;
  return `${d1} · ${t1} → ${d2} · ${t2}`;
}

export function formatWhen(v: string, tz: string = browserTimezone()): string {
  return `${formatInZone(v, tz, DAY_FMT)} · ${formatInZone(v, tz, TIME_FMT)}`;
}

/** Short zone label such as "GMT+1" or "PST" for `tz` at `at`. */
export function zoneLabel(tz: string, at: string | number | Date = Date.now()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName');
    return part?.value ?? tz;
  } catch {
    return tz;
  }
}

export function hoursBetween(start: string, end: string): number {
  return Math.round(((Date.parse(end) - Date.parse(start)) / 3_600_000) * 10) / 10;
}

export function durationBetween(start: string, end: string): string {
  return formatDuration((Date.parse(end) - Date.parse(start)) / 1000);
}

export function countdown(to: string, now: number): string {
  return formatDuration(Math.max(0, (Date.parse(to) - now) / 1000));
}

export function formatHours(h: number | null | undefined): string {
  if (h === null || h === undefined) return '—';
  return h >= 100 ? `${Math.round(h)} h` : `${Math.round(h * 10) / 10} h`;
}

const KIND: Record<SwapKind, { label: string; icon: ReactNode; tone: BadgeTone }> = {
  cover: { label: 'Cover', icon: <HandHelping />, tone: 'sky' },
  swap: { label: 'Swap', icon: <ArrowLeftRight />, tone: 'violet' },
  offer: { label: 'Offer', icon: <Hand />, tone: 'emerald' },
};

export function SwapKindBadge({ kind }: { kind: SwapKind }) {
  const k = KIND[kind];
  return (
    <Badge tone={k.tone} icon={k.icon}>
      {k.label}
    </Badge>
  );
}

const STATUS: Record<SwapStatus, BadgeTone> = { requested: 'amber', accepted: 'emerald', declined: 'rose', expired: 'neutral', cancelled: 'neutral' };

export function SwapStatusBadge({ status }: { status: SwapStatus }) {
  return <Badge tone={STATUS[status]}>{status === 'requested' ? 'Waiting' : status[0]!.toUpperCase() + status.slice(1)}</Badge>;
}

/** One-line description of what a request asks for, from the reader's point of view. */
export function swapHeadline(w: SwapView, meId: string): string {
  const requester = w.requesterId === meId ? 'You' : (w.requesterName ?? 'Someone');
  const target = w.targetUserId === meId ? 'you' : (w.targetName ?? 'a teammate');
  if (w.kind === 'cover') return `${requester} ${w.requesterId === meId ? 'need' : 'needs'} cover`;
  if (w.kind === 'offer') return `${requester} ${w.requesterId === meId ? 'offer' : 'offers'} to take ${target === 'you' ? 'your' : `${target}'s`} shift`;
  return `${requester} ${w.requesterId === meId ? 'propose' : 'proposes'} a swap with ${target}`;
}

export function People({ people, empty = 'Nobody', max = 4, size = 'xs' }: { people: Person[]; empty?: string; max?: number; size?: 'xs' | 'sm' }) {
  if (!people.length) return <span className="text-zinc-500">{empty}</span>;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
      {people.slice(0, max).map((p) => (
        <span key={p.id} className="inline-flex min-w-0 items-center gap-1.5">
          <Avatar name={p.name} size={size} />
          <span className="truncate text-zinc-200">{p.name}</span>
        </span>
      ))}
      {people.length > max && <span className="text-xs text-zinc-500">+{people.length - max}</span>}
    </span>
  );
}

/** A small "label: value" pair for dense cards. */
export function Fact({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('min-w-0', className)}>
      <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-0.5 truncate text-[13px] text-zinc-200">{children}</div>
    </div>
  );
}

/** Callout used for warnings and notices. */
export function Callout({ tone, icon, children, action }: { tone: 'rose' | 'amber' | 'sky' | 'emerald'; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  const tones = {
    rose: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200',
    amber: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200',
    sky: 'border-sky-500/30 bg-sky-500/[0.07] text-sky-200',
    emerald: 'border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-200',
  };
  return (
    <div className={clsx('flex items-center gap-2.5 rounded-lg border px-3 py-2 text-[13px] [&>svg]:size-4 [&>svg]:shrink-0', tones[tone])}>
      {icon}
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}
