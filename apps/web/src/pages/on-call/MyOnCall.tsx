import { clsx } from 'clsx';
import {
  ArrowRight,
  BellRing,
  CalendarClock,
  CalendarDays,
  ChevronRight,
  Clock,
  Eye,
  Hand,
  HandHelping,
  Info,
  Moon,
  NotebookPen,
  Plane,
  ShieldAlert,
  Siren,
  Smartphone,
  Timer,
  TriangleAlert,
  Users,
  Workflow,
} from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat } from '../../components/data';
import { SeverityBadge } from '../../components/status';
import { Avatar, Badge, Button, ButtonLink } from '../../components/ui';
import { formatDate, formatDuration, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { useMyOnCall, type MyOnCall } from './api';
import { Callout, countdown, durationBetween, formatHours, formatRange, formatWhen, People, useNow, zoneLabel } from './common';
import { HandoffNotesEditor } from './Handoffs';
import { SwapCard, SwapRequestModal, type SwapDraft } from './Swaps';

const LEVEL = {
  critical: { tone: 'rose', icon: <ShieldAlert /> },
  warning: { tone: 'amber', icon: <TriangleAlert /> },
  info: { tone: 'sky', icon: <Info /> },
} as const;

const SOURCE_LABEL: Record<string, string | undefined> = {
  drag: 'drawn on the timeline',
  cover: 'cover request',
  swap: 'swap',
  time_off: 'time off',
};

function Hero({ me, now, onCover }: { me: MyOnCall; now: number; onCover: (d: SwapDraft) => void }) {
  const cur = me.current[0];
  const shadow = me.shadowing[0];
  const next = me.nextShift;
  const tone = me.status === 'on_call' ? 'on' : me.status === 'shadow' ? 'shadow' : 'off';
  return (
    <div
      className={clsx(
        'relative overflow-hidden rounded-xl border px-5 py-4',
        tone === 'on' && 'border-emerald-500/30 bg-gradient-to-br from-emerald-500/[0.12] via-zinc-900 to-zinc-950',
        tone === 'shadow' && 'border-violet-500/30 bg-gradient-to-br from-violet-500/[0.12] via-zinc-900 to-zinc-950',
        tone === 'off' && 'border-zinc-800 bg-gradient-to-br from-zinc-900 to-zinc-950',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <span className="relative flex size-2.5">
              {tone !== 'off' && (
                <span className={clsx('absolute inline-flex size-full animate-ping rounded-full opacity-60', tone === 'on' ? 'bg-emerald-400' : 'bg-violet-400')} />
              )}
              <span className={clsx('relative inline-flex size-2.5 rounded-full', tone === 'on' ? 'bg-emerald-400' : tone === 'shadow' ? 'bg-violet-400' : 'bg-zinc-600')} />
            </span>
            <h2 className="text-lg font-semibold text-zinc-50">
              {tone === 'on' ? 'You are on call' : tone === 'shadow' ? 'You are shadowing' : 'You are off call'}
            </h2>
          </div>
          {cur ? (
            <div className="mt-1.5 text-[13px] text-zinc-300">
              <span className="font-medium text-zinc-100">{me.current.map((c) => c.scheduleName).join(', ')}</span>
              {cur.endsAtHorizon ? (
                <span className="text-zinc-400"> · for the foreseeable future</span>
              ) : (
                <>
                  {' '}
                  · until {formatWhen(cur.end, me.user.timezone)} <span className="text-zinc-500">{zoneLabel(me.user.timezone, cur.end)}</span>
                  <span className="ml-2 rounded-md bg-emerald-500/15 px-1.5 py-0.5 font-mono text-xs text-emerald-200 tabular-nums">{countdown(cur.end, now)} left</span>
                </>
              )}
              {cur.via === 'override' && (
                <div className="mt-1 text-xs text-zinc-400">
                  {cur.replacing ? `Covering for ${cur.replacing}` : 'Added by an override'}
                  {cur.overrideSource && SOURCE_LABEL[cur.overrideSource] ? ` (${SOURCE_LABEL[cur.overrideSource]})` : ''}
                </div>
              )}
              {cur.via === 'rotation' && cur.layerName && <div className="mt-1 text-xs text-zinc-500">Rotation: {cur.layerName}</div>}
            </div>
          ) : shadow ? (
            <div className="mt-1.5 text-[13px] text-zinc-300">
              <span className="font-medium text-zinc-100">{shadow.scheduleName}</span> · until {formatWhen(shadow.end, me.user.timezone)}
              <div className="mt-1 text-xs text-zinc-400">You get copies of every page to learn the ropes; you are never escalated to.</div>
            </div>
          ) : next ? (
            <div className="mt-1.5 text-[13px] text-zinc-300">
              Next: <span className="font-medium text-zinc-100">{next.scheduleName}</span>
              {next.shadow && (
                <Badge tone="violet" className="ml-1.5">
                  shadow
                </Badge>
              )}{' '}
              · {formatRange(next.start, next.end, me.user.timezone)}
              <span className="ml-2 rounded-md bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-300 tabular-nums">in {countdown(next.start, now)}</span>
            </div>
          ) : (
            <p className="mt-1.5 text-[13px] text-zinc-400">No shifts in the next four weeks.</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {cur && !cur.endsAtHorizon && (
            <Button
              size="sm"
              icon={<HandHelping />}
              onClick={() => onCover({ kind: 'cover', scheduleId: cur.scheduleId, startAt: new Date(Math.ceil(now / 900_000) * 900_000).toISOString(), endAt: cur.end })}
            >
              Ask for cover
            </Button>
          )}
          {me.status === 'on_call' && (
            <Button size="sm" variant="ghost" icon={<NotebookPen />} onClick={() => document.getElementById('handoff-notes')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
              Handoff notes
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function UpcomingCard({ me, onCover }: { me: MyOnCall; onCover: (d: SwapDraft) => void }) {
  const tz = me.user.timezone;
  return (
    <SectionCard title="Your upcoming shifts" icon={<CalendarClock />} description="The next four weeks, overrides and swaps included" bodyClassName="p-0">
      {me.upcoming.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {me.upcoming.slice(0, 8).map((s) => (
            <li key={`${s.scheduleId}-${s.start}-${s.shadow}`} className="group flex items-center gap-3 px-4 py-2.5">
              <div className="flex w-14 shrink-0 flex-col items-center rounded-md border border-zinc-800 bg-zinc-900 py-1 leading-tight">
                <span className="text-[10px] font-medium text-zinc-500 uppercase">{new Date(s.start).toLocaleDateString(undefined, { month: 'short', timeZone: tz })}</span>
                <span className="text-base font-semibold text-zinc-100 tabular-nums">{new Date(s.start).toLocaleDateString(undefined, { day: 'numeric', timeZone: tz })}</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px]">
                  <Link to={`/schedules/${s.scheduleId}?at=${encodeURIComponent(s.start)}`} className="truncate font-medium text-zinc-100 hover:underline">
                    {s.scheduleName}
                  </Link>
                  {s.shadow && <Badge tone="violet">shadow</Badge>}
                </div>
                <div className="text-xs text-zinc-400">
                  {formatRange(s.start, s.end, tz)} <span className="text-zinc-600">· {durationBetween(s.start, s.end)}</span>
                </div>
              </div>
              <span className="hidden text-xs text-zinc-500 sm:block">{relativeTime(s.start)}</span>
              {!s.shadow && (
                <Button size="xs" variant="ghost" icon={<HandHelping />} onClick={() => onCover({ kind: 'cover', scheduleId: s.scheduleId, startAt: s.start, endAt: s.end })}>
                  Cover
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<CalendarDays />} title="Nothing scheduled" description="You have no shifts in the next four weeks." />
      )}
    </SectionCard>
  );
}

function TakeableCard({ me, onOffer }: { me: MyOnCall; onOffer: (d: SwapDraft) => void }) {
  if (!me.takeable.length) return null;
  return (
    <SectionCard title="Pick up a shift" icon={<Hand />} description="Teammates' upcoming shifts you could take; they confirm" bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/70">
        {me.takeable.slice(0, 5).map((t) => (
          <li key={`${t.scheduleId}-${t.userId}-${t.start}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
            <Avatar name={t.userName ?? '?'} size="xs" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-zinc-200">
                {t.userName} · <span className="text-zinc-400">{t.scheduleName}</span>
              </div>
              <div className="text-xs text-zinc-500">{formatRange(t.start, t.end, me.user.timezone)}</div>
            </div>
            <Button size="xs" variant="ghost" icon={<Hand />} onClick={() => onOffer({ kind: 'offer', scheduleId: t.scheduleId, startAt: t.start, endAt: t.end, targetUserId: t.userId })}>
              Offer to take
            </Button>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function AlertsCard({ me }: { me: MyOnCall }) {
  return (
    <SectionCard
      title="Open alerts on your services"
      icon={<Siren />}
      bodyClassName="p-0"
      actions={
        <Link to="/alerts" className="text-xs text-zinc-400 hover:text-zinc-200">
          All alerts
        </Link>
      }
    >
      {me.alerts.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {me.alerts.slice(0, 8).map((a) => (
            <li key={a.id}>
              <Link to={`/alerts/${a.id}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
                <SeverityBadge severity={a.severity as Severity} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-zinc-100">{a.summary}</span>
                  <span className="block text-xs text-zinc-500">
                    {a.service} · {relativeTime(a.createdAt)}
                    {a.acknowledgedBy ? ` · acked by ${a.acknowledgedBy}` : ''}
                  </span>
                </span>
                {a.pagedMe && (
                  <Badge tone="amber" icon={<BellRing />}>
                    paged you
                  </Badge>
                )}
                <Badge tone={a.status === 'acknowledged' ? 'amber' : 'rose'}>{a.status}</Badge>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<Siren />} title="All quiet" description="No open alerts on the services your schedules cover." />
      )}
    </SectionCard>
  );
}

function HandoffCard({ me }: { me: MyOnCall }) {
  const drafts = me.handoffs.drafts;
  const items = me.handoffs.items.slice(0, 4);
  if (!drafts.length && !items.length) return null;
  return (
    <SectionCard
      title="Handoffs"
      icon={<NotebookPen />}
      actions={
        <Link to="/on-call/handoffs" className="text-xs text-zinc-400 hover:text-zinc-200">
          All handoffs
        </Link>
      }
    >
      <div id="handoff-notes" className="flex scroll-mt-20 flex-col gap-4">
        {drafts.map((d) => (
          <div key={d.scheduleId}>
            <div className="mb-1.5 text-[13px] font-medium text-zinc-200">Notes for the next {d.scheduleName} shift</div>
            <HandoffNotesEditor scheduleId={d.scheduleId} initial={d.notes} boundaryAt={d.boundaryAt} timezone={me.user.timezone} />
          </div>
        ))}
        {items.length > 0 && (
          <ul className={clsx('flex flex-col divide-y divide-zinc-800/70', drafts.length && 'border-t border-zinc-800 pt-2')}>
            {items.map((h) => (
              <li key={h.id}>
                <Link to={`/on-call/handoffs/${h.id}`} className="flex items-center gap-2 py-2 text-[13px] hover:text-zinc-50">
                  <span className={clsx('size-1.5 shrink-0 rounded-full', !h.readAt && h.direction === 'incoming' ? 'bg-accent-400' : 'bg-transparent')} />
                  <span className="min-w-0 flex-1 truncate text-zinc-300">
                    {h.scheduleName}
                    <span className="ml-1.5 text-xs text-zinc-500">
                      {h.direction === 'incoming' ? `from ${h.outgoing.map((p) => p.name).join(', ') || 'nobody'}` : `to ${h.incoming.map((p) => p.name).join(', ') || 'nobody'}`}
                    </span>
                  </span>
                  {h.stats && (
                    <span className="text-xs text-zinc-500 tabular-nums">
                      {h.stats.alerts} alert{h.stats.alerts === 1 ? '' : 's'}
                    </span>
                  )}
                  <span className="text-xs text-zinc-600">{relativeTime(h.boundaryAt)}</span>
                  <ChevronRight className="size-3.5 text-zinc-600" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SectionCard>
  );
}

function PagesCard({ me }: { me: MyOnCall }) {
  if (!me.pages.length) return null;
  return (
    <SectionCard title="Pages to you this week" icon={<BellRing />} bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/70">
        {me.pages.slice(0, 8).map((p) => (
          <li key={p.alertId}>
            <Link to={`/alerts/${p.alertId}`} className="flex items-center gap-3 px-4 py-2 text-[13px] hover:bg-zinc-800/30">
              <SeverityBadge severity={p.severity as Severity} />
              <span className="min-w-0 flex-1 truncate text-zinc-200">{p.summary}</span>
              {p.shadow && <Badge tone="violet">shadow copy</Badge>}
              {p.night && <Moon className="size-3.5 text-violet-300" aria-label="At night" />}
              <span className="w-24 text-right text-xs text-zinc-500">{p.sentAt ? relativeTime(p.sentAt) : '—'}</span>
            </Link>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function WhoIsOnCard({ me }: { me: MyOnCall }) {
  return (
    <SectionCard
      title="Your schedules"
      icon={<Users />}
      bodyClassName="p-0"
      actions={
        <Link to="/schedules" className="text-xs text-zinc-400 hover:text-zinc-200">
          All schedules
        </Link>
      }
    >
      {me.schedules.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {me.schedules.map((s) => (
            <li key={s.id}>
              <Link to={`/schedules/${s.id}`} className="flex items-center gap-2 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-medium text-zinc-100">{s.name}</span>
                    {s.shadow && <Badge tone="violet">shadow</Badge>}
                  </span>
                  <span className="block text-[11px] text-zinc-500">{s.timezone}</span>
                </span>
                {s.onCall.length ? <People people={s.onCall} max={2} /> : <Badge tone="rose">nobody on call</Badge>}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<Users />} title="Not on any schedule" description="Ask a schedule owner to add you to a rotation." />
      )}
    </SectionCard>
  );
}

function EscalationCard({ me }: { me: MyOnCall }) {
  if (!me.escalation.length) return null;
  return (
    <SectionCard title="If you are paged" icon={<Workflow />} description="Escalation chains your schedules are part of, with who is in them right now">
      <div className="flex flex-col gap-4">
        {me.escalation.map((p) => (
          <div key={p.policyId}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <Link to={`/escalation-policies/${p.policyId}`} className="truncate text-[13px] font-medium text-zinc-100 hover:underline">
                {p.policyName}
              </Link>
              <span className="truncate text-[11px] text-zinc-500">{p.services.map((s) => s.name).join(', ')}</span>
            </div>
            <ol className="relative flex flex-col gap-2 border-l border-zinc-800 pl-4">
              {p.steps.map((st, i) => (
                <li key={st.position} className="relative">
                  <span className="absolute top-1.5 -left-[21px] size-2 rounded-full border border-zinc-600 bg-zinc-900" />
                  <div className="text-[11px] text-zinc-500">{i === 0 ? 'Immediately' : `After ${formatDuration(st.delayMinutes * 60)}`}</div>
                  <div className="mt-0.5 flex flex-wrap gap-1.5">
                    {st.targets.map((t) => (
                      <span
                        key={`${t.type}-${t.id}`}
                        className={clsx(
                          'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs',
                          t.people.some((x) => x.me) ? 'border-accent-500/40 bg-accent-500/10 text-accent-100' : 'border-zinc-800 bg-zinc-900 text-zinc-300',
                        )}
                      >
                        {t.type === 'schedule' ? <CalendarDays className="size-3 text-zinc-500" /> : t.type === 'channel' ? <BellRing className="size-3 text-zinc-500" /> : null}
                        {t.type === 'schedule' ? `${t.name}: ${t.people.map((x) => (x.me ? 'you' : x.name)).join(', ') || 'nobody'}` : t.type === 'user' ? (t.people[0]?.me ? 'you' : t.name) : t.name}
                      </span>
                    ))}
                  </div>
                </li>
              ))}
            </ol>
            {p.repeat > 0 && <div className="mt-1.5 text-[11px] text-zinc-500">Repeats {p.repeat}× if nobody acknowledges</div>}
          </div>
        ))}
      </div>
    </SectionCard>
  );
}

function IncidentsCard({ me }: { me: MyOnCall }) {
  if (!me.incidents.length) return null;
  return (
    <SectionCard title="Active incidents" icon={<Siren />} bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/70">
        {me.incidents.slice(0, 5).map((i) => (
          <li key={i.id}>
            <Link to={`/incidents/${i.key}`} className="flex items-center gap-2 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
              <span className="font-mono text-xs text-accent-300">{i.key}</span>
              <span className="min-w-0 flex-1 truncate text-zinc-200">{i.title}</span>
              <Badge tone={i.role === 'commander' ? 'accent' : i.role === 'responder' ? 'sky' : 'neutral'}>{i.role === 'service' ? 'your service' : i.role}</Badge>
            </Link>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function TimeOffCard({ me }: { me: MyOnCall }) {
  return (
    <SectionCard
      title="Your time off"
      icon={<Plane />}
      bodyClassName="p-0"
      actions={
        <Link to="/on-call/time-off" className="text-xs text-zinc-400 hover:text-zinc-200">
          Plan time off
        </Link>
      }
    >
      {me.timeOff.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {me.timeOff.slice(0, 4).map((t) => (
            <li key={t.id}>
              <Link to={`/on-call/time-off?id=${t.id}`} className="flex items-center gap-2 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
                <span className="min-w-0 flex-1 truncate text-zinc-200">
                  {formatDate(t.startAt)} → {formatDate(new Date(Date.parse(t.endAt) - 1).toISOString())}
                  {t.note && <span className="ml-1.5 text-xs text-zinc-500">{t.note}</span>}
                </span>
                {t.appliedAt ? <Badge tone="emerald">covered</Badge> : <Badge tone="amber">needs cover</Badge>}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-xs text-zinc-500">Nothing planned. Add vacations so Opsvorn can line up cover ahead of time.</p>
      )}
    </SectionCard>
  );
}

function PushCta({ me }: { me: MyOnCall }) {
  if (me.devices.push > 0) return null;
  return (
    <div className="flex items-center gap-3 rounded-xl border border-accent-500/25 bg-accent-500/[0.06] px-4 py-3">
      <Smartphone className="size-5 shrink-0 text-accent-300" />
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="font-medium text-zinc-100">Get pages on your phone</div>
        <div className="text-xs text-zinc-400">Install Opsvorn and turn on push: acknowledge from the lock screen, no extra app.</div>
      </div>
      <ButtonLink size="xs" variant="primary" to="/on-call/settings">
        Set up
      </ButtonLink>
    </div>
  );
}

export default function MyOnCallPage() {
  useDocumentTitle('My on-call');
  const q = useMyOnCall();
  const now = useNow(15_000);
  const [draft, setDraft] = useState<SwapDraft | null>(null);
  return (
    <QueryState query={q}>
      {(me) => (
        <div className="flex flex-col gap-4">
          {me.warnings.length > 0 && (
            <div className="flex flex-col gap-2">
              {me.warnings.map((w, i) => (
                <Callout
                  key={`${w.kind}-${i}`}
                  tone={LEVEL[w.level].tone}
                  icon={LEVEL[w.level].icon}
                  action={
                    w.url ? (
                      <Link to={w.url} className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap hover:underline">
                        {w.kind === 'no_contact' ? 'Fix this' : w.kind === 'time_off' ? 'Find cover' : 'Review'} <ArrowRight className="size-3" />
                      </Link>
                    ) : undefined
                  }
                >
                  {w.text}
                </Callout>
              ))}
            </div>
          )}
          <Hero me={me} now={now} onCover={setDraft} />
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="On call, last 30 days" value={formatHours(me.stats.hours30d)} icon={<Clock />} />
            <Stat label="Pages, last 30 days" value={me.stats.pages30d} icon={<BellRing />} />
            <Stat label="At night" value={me.stats.nightPages30d} sub="22:00–07:00 your time" icon={<Moon />} tone={me.stats.nightPages30d ? 'amber' : 'neutral'} />
            <Stat label="Your time to ack" value={formatDuration(me.stats.mttaSeconds)} sub="mean, last 30 days" icon={<Timer />} />
          </div>
          {me.swaps.inbox.length > 0 && (
            <SectionCard title="Waiting for your answer" icon={<HandHelping />} description="Cover and swap requests sent to you" bodyClassName="flex flex-col gap-2 p-3">
              {me.swaps.inbox.map((w) => (
                <SwapCard key={w.id} w={w} compact />
              ))}
            </SectionCard>
          )}
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <div className="flex min-w-0 flex-col gap-4">
              <AlertsCard me={me} />
              <UpcomingCard me={me} onCover={setDraft} />
              <HandoffCard me={me} />
              <PagesCard me={me} />
              <TakeableCard me={me} onOffer={setDraft} />
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              <PushCta me={me} />
              <WhoIsOnCard me={me} />
              <IncidentsCard me={me} />
              <EscalationCard me={me} />
              <TimeOffCard me={me} />
              {me.swaps.outbox.length > 0 && (
                <SectionCard
                  title="Your open requests"
                  icon={<Eye />}
                  bodyClassName="flex flex-col gap-2 p-3"
                  actions={
                    <Link to="/on-call/swaps" className="text-xs text-zinc-400 hover:text-zinc-200">
                      All swaps
                    </Link>
                  }
                >
                  {me.swaps.outbox.slice(0, 3).map((w) => (
                    <SwapCard key={w.id} w={w} compact />
                  ))}
                </SectionCard>
              )}
            </div>
          </div>
          <SwapRequestModal open={Boolean(draft)} onClose={() => setDraft(null)} draft={draft ?? undefined} />
        </div>
      )}
    </QueryState>
  );
}
