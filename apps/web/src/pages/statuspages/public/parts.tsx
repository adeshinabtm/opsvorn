// Building blocks of the public status page: overall banner styles, incidents, maintenance and component rows.
import type { PublicComponent, PublicDay, PublicIncidentView, PublicMaintenanceView, PublicState } from '@shared/statuspages';
import type { IncidentImpact, IncidentStatus } from '@shared/types';
import { clsx } from 'clsx';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleCheckBig,
  CircleHelp,
  CircleX,
  ExternalLink,
  LineChart,
  Lock,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { PUBLIC_STATE_META } from '../../../components/status';
import { usePublic, type Formatters } from './shared';

const ResponseTime = lazy(() => import('./ResponseTime'));

export const OVERALL: Record<PublicState, { icon: LucideIcon; card: string; icon_: string; glow: string }> = {
  operational: {
    icon: CircleCheckBig,
    card: 'border-emerald-500/25 bg-gradient-to-br from-emerald-500/[0.14] to-emerald-500/[0.03]',
    icon_: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
    glow: 'bg-emerald-500',
  },
  degraded: {
    icon: TriangleAlert,
    card: 'border-amber-500/25 bg-gradient-to-br from-amber-500/[0.14] to-amber-500/[0.03]',
    icon_: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
    glow: 'bg-amber-500',
  },
  partial_outage: {
    icon: TriangleAlert,
    card: 'border-orange-500/25 bg-gradient-to-br from-orange-500/[0.15] to-orange-500/[0.03]',
    icon_: 'bg-orange-500/15 text-orange-300 ring-orange-500/30',
    glow: 'bg-orange-500',
  },
  major_outage: {
    icon: CircleX,
    card: 'border-rose-500/30 bg-gradient-to-br from-rose-500/[0.16] to-rose-500/[0.03]',
    icon_: 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
    glow: 'bg-rose-500',
  },
  maintenance: {
    icon: Wrench,
    card: 'border-sky-500/25 bg-gradient-to-br from-sky-500/[0.14] to-sky-500/[0.03]',
    icon_: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
    glow: 'bg-sky-500',
  },
  unknown: {
    icon: CircleHelp,
    card: 'border-zinc-700/60 bg-zinc-900/60',
    icon_: 'bg-zinc-800 text-zinc-400 ring-zinc-700',
    glow: 'bg-zinc-500',
  },
};

const COMPONENT_ICON: Record<PublicState, LucideIcon> = {
  operational: CircleCheckBig,
  degraded: TriangleAlert,
  partial_outage: TriangleAlert,
  major_outage: CircleX,
  maintenance: Wrench,
  unknown: CircleHelp,
};

export const IMPACT: Record<IncidentImpact, { bar: string; dot: string; text: string; rank: number }> = {
  none: { bar: 'bg-zinc-600', dot: 'bg-zinc-500', text: 'text-zinc-400', rank: 0 },
  minor: { bar: 'bg-amber-400', dot: 'bg-amber-400', text: 'text-amber-300', rank: 2 },
  major: { bar: 'bg-orange-500', dot: 'bg-orange-500', text: 'text-orange-300', rank: 3 },
  critical: { bar: 'bg-rose-500', dot: 'bg-rose-500', text: 'text-rose-300', rank: 4 },
};

const UPDATE_STATUS: Record<IncidentStatus, { dot: string; text: string }> = {
  investigating: { dot: 'bg-rose-400 ring-rose-400/20', text: 'text-rose-300' },
  identified: { dot: 'bg-orange-400 ring-orange-400/20', text: 'text-orange-300' },
  monitoring: { dot: 'bg-sky-400 ring-sky-400/20', text: 'text-sky-300' },
  resolved: { dot: 'bg-emerald-400 ring-emerald-400/20', text: 'text-emerald-300' },
};

const STATE_RANK: Record<PublicState, number> = { unknown: 0, operational: 1, maintenance: 2, degraded: 3, partial_outage: 4, major_outage: 5 };

export const worstState = (states: PublicState[]): PublicState => states.reduce<PublicState>((w, s) => (STATE_RANK[s] > STATE_RANK[w] ? s : w), 'unknown');

/** Uptime colour tiers; a day with an incident is at least as bad as the incident's impact. */
const BAR_TIERS = ['bg-emerald-500', 'bg-lime-500', 'bg-amber-400', 'bg-orange-500', 'bg-rose-500'];

function dayTier(d: PublicDay): number | null {
  let tier: number | null = null;
  if (d.uptime !== null) tier = d.uptime >= 99.9 ? 0 : d.uptime >= 99 ? 1 : d.uptime >= 95 ? 2 : d.uptime >= 80 ? 3 : 4;
  for (const i of d.incidents) tier = Math.max(tier ?? 0, IMPACT[i.impact]?.rank ?? 0);
  return tier;
}

export function maintenanceRange(m: Pick<PublicMaintenanceView, 'startsAt' | 'endsAt'>, f: Formatters): string {
  const s = m.startsAt ? new Date(m.startsAt) : null;
  const e = m.endsAt ? new Date(m.endsAt) : null;
  let out: string;
  if (s && e) out = s.toDateString() === e.toDateString() ? `${f.dateTime(m.startsAt)} – ${f.time(m.endsAt!)}` : `${f.dateTime(m.startsAt)} – ${f.dateTime(m.endsAt)}`;
  else if (s) out = `${f.dateTime(m.startsAt)} – …`;
  else if (e) out = `… – ${f.dateTime(m.endsAt)}`;
  else return '…';
  const tz = f.tz(s ?? e!);
  return tz ? `${out} (${tz})` : out;
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 className="text-[13px] font-semibold tracking-wide text-zinc-300 uppercase">{children}</h2>
      {aside && <span className="text-xs text-zinc-500">{aside}</span>}
    </div>
  );
}

export function ComponentChips({ ids }: { ids: string[] | undefined }) {
  const { t, names } = usePublic();
  const list = (ids ?? []).map((id) => names.get(id)).filter((n): n is string => Boolean(n));
  if (!list.length) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] text-zinc-500">{t('incident.affected')}</span>
      {list.map((n) => (
        <span key={n} className="rounded-md border border-zinc-700/70 bg-zinc-800/60 px-1.5 py-0.5 text-[11px] text-zinc-300">
          {n}
        </span>
      ))}
    </div>
  );
}

export function UpdatesTimeline({ updates }: { updates: PublicIncidentView['updates'] }) {
  const { t, f } = usePublic();
  return (
    <ol className="relative mt-4 ml-1 border-l border-zinc-800">
      {updates.map((u, i) => {
        const meta = UPDATE_STATUS[u.status] ?? UPDATE_STATUS.investigating;
        return (
          <li key={u.id ?? `${u.createdAt}-${i}`} className="relative pb-4 pl-5 last:pb-0">
            <span className={clsx('absolute top-1.5 -left-[5px] size-2.5 rounded-full ring-4', meta.dot)} />
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className={clsx('text-[13px] font-semibold', meta.text)}>{t(`incident.${u.status}`)}</span>
              <time className="text-xs text-zinc-500" dateTime={u.createdAt}>
                {f.dateTime(u.createdAt)}
              </time>
            </div>
            <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-zinc-300">{u.message}</p>
          </li>
        );
      })}
    </ol>
  );
}

export function ImpactLabel({ impact }: { impact: IncidentImpact }) {
  const { t } = usePublic();
  const meta = IMPACT[impact] ?? IMPACT.minor;
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-xs font-medium', meta.text)}>
      <span className={clsx('size-1.5 rounded-full', meta.dot)} />
      {t(`impact.${impact}`)}
    </span>
  );
}

const secondsBetween = (a: string, b: string | null) => ((b ? new Date(b).getTime() : Date.now()) - new Date(a).getTime()) / 1000;

export function ActiveIncident({ incident }: { incident: PublicIncidentView }) {
  const { t, f, link } = usePublic();
  const impact = IMPACT[incident.impact] ?? IMPACT.minor;
  return (
    <article className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-lg shadow-black/20">
      <div className={clsx('h-1', impact.bar)} />
      <div className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-zinc-50">
            <Link to={link({ incident: incident.id })} className="focus-ring rounded hover:underline hover:underline-offset-2">
              {incident.title}
            </Link>
          </h3>
          <ImpactLabel impact={incident.impact} />
        </div>
        <p className="mt-1 text-xs text-zinc-500">
          {f.dateTime(incident.createdAt)} · {t('incident.ongoing', { duration: f.duration(secondsBetween(incident.createdAt, null)) })}
        </p>
        <ComponentChips ids={incident.componentIds} />
        <UpdatesTimeline updates={incident.updates} />
      </div>
    </article>
  );
}

export function MaintenanceCard({ m }: { m: PublicMaintenanceView }) {
  const { t, f } = usePublic();
  const inProgress = m.status === 'in_progress';
  const hint = inProgress ? (m.endsAt ? f.relative(m.endsAt) : null) : m.startsAt ? f.relative(m.startsAt) : null;
  return (
    <article className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-lg shadow-black/20">
      <div className={clsx('h-1', inProgress ? 'bg-sky-500' : 'bg-sky-500/35')} />
      <div className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-zinc-50">{m.title}</h3>
          {inProgress ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs font-medium text-sky-300 ring-1 ring-sky-500/30">
              <span className="relative flex size-1.5">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-75" />
                <span className="relative inline-flex size-1.5 rounded-full bg-sky-400" />
              </span>
              {t('maintenance.in_progress')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-800 px-2 py-0.5 text-xs font-medium text-zinc-300 ring-1 ring-zinc-700">
              <CalendarClock className="size-3" />
              {t('maintenance.scheduled')}
            </span>
          )}
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-zinc-400">
          <CalendarClock className="size-3.5 text-zinc-500" />
          <span>{maintenanceRange(m, f)}</span>
          {hint && <span className="text-zinc-500">· {hint}</span>}
        </p>
        {m.description && <p className="mt-3 text-sm leading-relaxed whitespace-pre-wrap text-zinc-300">{m.description}</p>}
        <ComponentChips ids={m.componentIds} />
      </div>
    </article>
  );
}

function UptimeBars({ days }: { days: PublicDay[] }) {
  const { t, f, link } = usePublic();
  const n = days.length;
  return (
    <div className="mt-3 flex h-8 items-stretch gap-[2px]" role="img" aria-label={t('uptime.title', { days: n })}>
      {days.map((d, i) => {
        const tier = dayTier(d);
        const worst = [...d.incidents].sort((a, b) => (IMPACT[b.impact]?.rank ?? 0) - (IMPACT[a.impact]?.rank ?? 0))[0];
        const cls = clsx(
          'group relative flex-1 rounded-[2px] transition-opacity hover:opacity-75',
          tier === null ? 'bg-zinc-800' : BAR_TIERS[tier],
          i < n - 30 && 'hidden sm:block',
        );
        const tip = (
          <span
            className={clsx(
              'pointer-events-none absolute bottom-full z-20 mb-2 hidden w-max max-w-64 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-left text-[11px] shadow-xl shadow-black/40 group-hover:block group-focus-visible:block',
              i < 8 ? 'left-0' : i > n - 9 ? 'right-0' : 'left-1/2 -translate-x-1/2',
            )}
          >
            <span className="block font-medium text-zinc-100">{f.day(d.day)}</span>
            <span className="block text-zinc-300">{d.uptime === null ? t('uptime.noData') : t('uptime.value', { value: f.pct(d.uptime) })}</span>
            {d.downChecks > 0 && <span className="block text-rose-300">{t('uptime.downChecks', { count: d.downChecks })}</span>}
            {d.incidents.length ? (
              <span className="mt-1 block border-t border-zinc-800 pt-1">
                {d.incidents.map((inc) => (
                  <span key={inc.id} className="flex items-start gap-1.5 text-zinc-200">
                    <span className={clsx('mt-[5px] size-1.5 shrink-0 rounded-full', IMPACT[inc.impact]?.dot ?? 'bg-zinc-500')} />
                    <span className="whitespace-normal">{inc.title}</span>
                  </span>
                ))}
              </span>
            ) : (
              d.uptime !== null && <span className="block text-zinc-500">{t('uptime.noIncidents')}</span>
            )}
          </span>
        );
        return worst ? (
          <Link key={d.day} to={link({ incident: worst.id })} className={clsx(cls, 'focus-ring')} aria-label={`${f.day(d.day)}: ${worst.title}`}>
            <span className="absolute inset-x-0 -top-1 mx-auto h-[3px] w-[3px] rounded-full bg-zinc-400" />
            {tip}
          </Link>
        ) : (
          <div key={d.day} className={cls}>
            {tip}
          </div>
        );
      })}
    </div>
  );
}

function ComponentRow({ c, showUptime, showResponseTime, nested }: { c: PublicComponent; showUptime: boolean; showResponseTime: boolean; nested?: boolean }) {
  const { t, f } = usePublic();
  const [chart, setChart] = useState(false);
  const meta = PUBLIC_STATE_META[c.status];
  const Icon = COMPONENT_ICON[c.status];
  const n = c.days.length;
  return (
    <div className={clsx('py-4 pr-5', nested ? 'pl-9' : 'pl-5')} data-component={c.id}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-medium text-zinc-100">{c.name}</span>
            {c.internal && (
              <span className="inline-flex items-center gap-1 rounded-md bg-violet-500/10 px-1.5 py-px text-[10px] font-medium text-violet-300 ring-1 ring-violet-500/25">
                <Lock className="size-2.5" />
                {t('internal.badge')}
              </span>
            )}
            {c.external && (
              <a
                href={c.external.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md bg-zinc-800/80 px-1.5 py-px text-[10px] font-medium text-zinc-400 ring-1 ring-zinc-700/70 hover:text-zinc-200"
                title={c.external.checkedAt ? f.dateTime(c.external.checkedAt) : undefined}
              >
                {t('thirdParty.badge')}
                {c.external.name ? ` · ${c.external.name}` : ''}
                <ExternalLink className="size-2.5" />
              </a>
            )}
          </div>
          {c.description && <div className="mt-0.5 text-xs text-zinc-500">{c.description}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {showResponseTime && c.hasMetrics && (
            <button
              type="button"
              onClick={() => setChart((v) => !v)}
              aria-expanded={chart}
              title={t('section.responseTime')}
              className={clsx(
                'focus-ring grid size-6 place-items-center rounded-md transition-colors',
                chart ? 'bg-zinc-800 text-zinc-200' : 'text-zinc-500 hover:bg-zinc-800/70 hover:text-zinc-300',
              )}
            >
              <LineChart className="size-3.5" />
              <span className="sr-only">{t('section.responseTime')}</span>
            </button>
          )}
          <span className={clsx('inline-flex items-center gap-1.5 text-xs font-medium', meta.text)}>
            <Icon className="size-3.5" />
            {t(`state.${c.status}`)}
          </span>
        </div>
      </div>
      {/* A third-party component only mirrors the vendor's current status, so it has no history of its own to draw. */}
      {showUptime && n > 0 && !(c.external && c.uptime === null) && (
        <>
          <UptimeBars days={c.days} />
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
            <span>
              <span className="sm:hidden">{t('uptime.daysAgo', { days: Math.min(30, n) })}</span>
              <span className="hidden sm:inline">{t('uptime.daysAgo', { days: n })}</span>
            </span>
            <span className="h-px flex-1 bg-zinc-800/80" />
            <span className="text-zinc-400">{c.uptime === null ? t('uptime.noData') : t('uptime.value', { value: f.pct(c.uptime) })}</span>
            <span className="h-px flex-1 bg-zinc-800/80" />
            <span>{t('uptime.today')}</span>
          </div>
        </>
      )}
      {chart && (
        <Suspense fallback={<div className="mt-3 h-40 animate-pulse rounded-lg bg-zinc-800/40" />}>
          <ResponseTime componentId={c.id} />
        </Suspense>
      )}
    </div>
  );
}

function ComponentGroup({ name, items, showUptime, showResponseTime }: { name: string; items: PublicComponent[]; showUptime: boolean; showResponseTime: boolean }) {
  const { t } = usePublic();
  const [open, setOpen] = useState(true);
  const state = worstState(items.map((c) => c.status));
  const meta = PUBLIC_STATE_META[state];
  const Icon = COMPONENT_ICON[state];
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="focus-ring flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-zinc-800/30"
      >
        <span className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="size-4 shrink-0 text-zinc-500" /> : <ChevronRight className="size-4 shrink-0 text-zinc-500" />}
          <span className="truncate text-sm font-semibold text-zinc-100">{name}</span>
          <span className="rounded-full bg-zinc-800 px-1.5 text-[10px] font-medium text-zinc-400 tabular-nums">{items.length}</span>
        </span>
        <span className={clsx('inline-flex shrink-0 items-center gap-1.5 text-xs font-medium', meta.text)}>
          <Icon className="size-3.5" />
          {t(`state.${state}`)}
        </span>
      </button>
      {open && (
        <div className="divide-y divide-zinc-800/50 border-t border-zinc-800/50">
          {items.map((c) => (
            <ComponentRow key={c.id} c={c} nested showUptime={showUptime} showResponseTime={showResponseTime} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Components in page order; components sharing a group name are shown together under it. */
export function ComponentList({ components, showUptime, showResponseTime }: { components: PublicComponent[]; showUptime: boolean; showResponseTime: boolean }) {
  const blocks: Array<{ group: string; items: PublicComponent[] }> = [];
  for (const c of components) {
    const g = c.group?.trim() ?? '';
    const existing = g ? blocks.find((b) => b.group === g) : null;
    if (existing) existing.items.push(c);
    else blocks.push({ group: g, items: [c] });
  }
  return (
    <div className="divide-y divide-zinc-800/70 rounded-xl border border-zinc-800 bg-zinc-900/50 shadow-lg shadow-black/20">
      {blocks.map((b) =>
        b.group ? (
          <ComponentGroup key={`g:${b.group}`} name={b.group} items={b.items} showUptime={showUptime} showResponseTime={showResponseTime} />
        ) : (
          b.items.map((c) => <ComponentRow key={c.id} c={c} showUptime={showUptime} showResponseTime={showResponseTime} />)
        ),
      )}
    </div>
  );
}

export function PastIncident({ incident, open }: { incident: PublicIncidentView; open?: boolean }) {
  const { t, f, link } = usePublic();
  const impact = IMPACT[incident.impact] ?? IMPACT.minor;
  return (
    <details className="group px-5 py-4" open={open}>
      <summary className="flex cursor-pointer list-none items-start gap-3 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="mt-0.5 size-4 shrink-0 text-zinc-500 transition-transform group-open:rotate-90" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={clsx('size-2 shrink-0 rounded-full', impact.dot)} title={t(`impact.${incident.impact}`)} />
            <span className="text-sm font-medium text-zinc-100">{incident.title}</span>
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {incident.resolvedAt ? (
              <>
                {t('incident.resolved')} {f.dateTime(incident.resolvedAt)} · {t('incident.duration', { duration: f.duration(secondsBetween(incident.createdAt, incident.resolvedAt)) })}
              </>
            ) : (
              <>
                {t(`incident.${incident.status}`)} · {t('incident.ongoing', { duration: f.duration(secondsBetween(incident.createdAt, null)) })}
              </>
            )}
          </div>
        </div>
      </summary>
      <div className="pl-7">
        <ComponentChips ids={incident.componentIds} />
        <UpdatesTimeline updates={incident.updates} />
        <Link to={link({ incident: incident.id })} className="sp-link mt-3 inline-block text-xs">
          {t('incident.permalink')} →
        </Link>
      </div>
    </details>
  );
}

export function CompletedMaintenance({ m }: { m: PublicMaintenanceView }) {
  const { t, f } = usePublic();
  return (
    <details className="group px-5 py-4">
      <summary className="flex cursor-pointer list-none items-start gap-3 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="mt-0.5 size-4 shrink-0 text-zinc-500 transition-transform group-open:rotate-90" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Wrench className="size-3.5 shrink-0 text-sky-400" />
            <span className="text-sm font-medium text-zinc-100">{m.title}</span>
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {t('maintenance.completed')} · {maintenanceRange(m, f)}
          </div>
        </div>
      </summary>
      <div className="pl-7">
        {m.description && <p className="mt-3 text-sm leading-relaxed whitespace-pre-wrap text-zinc-300">{m.description}</p>}
        <ComponentChips ids={m.componentIds} />
      </div>
    </details>
  );
}
