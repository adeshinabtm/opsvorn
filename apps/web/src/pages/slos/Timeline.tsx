import { Activity, CheckCircle2, Flame, History, Pencil, ShieldAlert, Snowflake, Wrench } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { SLO_EVENT_KINDS, SLO_STATE_LABEL, type SloEvent, type SloEventKind, type SloState } from '@shared/slo';
import { formatDateTime, relativeTime } from '../../lib/format';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Select } from '../../components/form';
import { Badge, Card, type BadgeTone } from '../../components/ui';
import { useSloEvents } from './api';
import { STATE_TONE } from './parts';

const EVENT_META: Record<SloEventKind, { label: string; tone: BadgeTone; icon: ReactNode }> = {
  state: { label: 'State change', tone: 'accent', icon: <Activity /> },
  policy_fired: { label: 'Alert policy fired', tone: 'rose', icon: <Flame /> },
  policy_resolved: { label: 'Alert policy recovered', tone: 'emerald', icon: <CheckCircle2 /> },
  budget_policy: { label: 'Error-budget policy', tone: 'amber', icon: <ShieldAlert /> },
  correction: { label: 'Correction', tone: 'violet', icon: <Wrench /> },
  freeze: { label: 'Release freeze', tone: 'sky', icon: <Snowflake /> },
  definition: { label: 'Definition', tone: 'neutral', icon: <Pencil /> },
};

const ICON_TONE: Record<BadgeTone, string> = {
  neutral: 'text-zinc-400 bg-zinc-800/60',
  accent: 'text-accent-300 bg-accent-500/10',
  emerald: 'text-emerald-300 bg-emerald-500/10',
  rose: 'text-rose-300 bg-rose-500/10',
  amber: 'text-amber-300 bg-amber-500/10',
  sky: 'text-sky-300 bg-sky-500/10',
  orange: 'text-orange-300 bg-orange-500/10',
  violet: 'text-violet-300 bg-violet-500/10',
  slate: 'text-zinc-400 bg-zinc-800/60',
};

function toneOf(e: SloEvent): BadgeTone {
  if (e.kind === 'state' && typeof e.meta.to === 'string' && e.meta.to in STATE_TONE) return STATE_TONE[e.meta.to as SloState];
  if (e.kind === 'budget_policy' && e.meta.state === 'cleared') return 'emerald';
  return EVENT_META[e.kind]?.tone ?? 'neutral';
}

function Links({ e }: { e: SloEvent }) {
  const m = e.meta;
  const out: ReactNode[] = [];
  if (typeof m.alertId === 'number')
    out.push(
      <Link key="alert" to={`/alerts/${m.alertId}`} className="text-accent-300 hover:text-accent-200">
        Alert #{m.alertId}
      </Link>,
    );
  if (typeof m.incidentRef === 'string')
    out.push(
      <Link key="incident" to={`/incidents/${m.incidentRef}`} className="text-accent-300 hover:text-accent-200">
        {m.incidentRef}
      </Link>,
    );
  if (m.freezeId && e.kind !== 'freeze')
    out.push(
      <Link key="freeze" to="/slos/freezes" className="text-accent-300 hover:text-accent-200">
        Release freezes
      </Link>,
    );
  if (e.kind === 'state' && typeof m.from === 'string' && typeof m.to === 'string')
    out.push(
      <span key="state" className="text-zinc-500">
        {SLO_STATE_LABEL[m.from as SloState] ?? m.from} → {SLO_STATE_LABEL[m.to as SloState] ?? m.to}
      </span>,
    );
  return out.length ? <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px]">{out}</div> : null;
}

/** What happened to an SLO: state changes, policies firing and recovering, freezes, corrections, edits. */
export function Timeline({ sloId }: { sloId: string }) {
  const events = useSloEvents(sloId);
  const [kind, setKind] = useState('');
  if (events.isLoading) return <LoadingState />;
  if (events.error) return <ErrorState error={events.error} onRetry={() => void events.refetch()} />;
  const all = events.data ?? [];
  const list = kind ? all.filter((e) => e.kind === kind) : all;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <Select
          aria-label="Event kind"
          className="w-56"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          placeholder="All events"
          options={SLO_EVENT_KINDS.map((k) => ({ value: k, label: EVENT_META[k].label }))}
        />
        <span className="ml-auto text-[11px] text-zinc-500">{all.length >= 200 ? 'Latest 200 events' : `${all.length} event${all.length === 1 ? '' : 's'}`}</span>
      </div>
      {!list.length ? (
        <EmptyState compact icon={<History />} title="Nothing yet" description="State changes, alerts, freezes, corrections and edits show up here." />
      ) : (
        <ol className="divide-y divide-zinc-800/70">
          {list.map((e) => {
            const meta = EVENT_META[e.kind] ?? EVENT_META.definition;
            return (
              <li key={e.id} className="flex items-start gap-3 px-4 py-2.5">
                <span className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5 ${ICON_TONE[toneOf(e)]}`}>{meta.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] text-zinc-200">{e.message}</div>
                  <Links e={e} />
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <Badge tone={toneOf(e)}>{meta.label}</Badge>
                  <span className="text-[11px] whitespace-nowrap text-zinc-500" title={formatDateTime(e.ts, { year: 'numeric', second: '2-digit' })}>
                    {relativeTime(e.ts)}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
