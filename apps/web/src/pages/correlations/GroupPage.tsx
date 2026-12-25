import clsx from 'clsx';
import { ArrowRight, Check, CheckCheck, Combine, ExternalLink, GitCommitHorizontal, Rocket, Target, Unlink, Workflow } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import type { CorrelationGroupAlert, CorrelationGroupDetail } from '@shared/correlation';
import { DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { AlertStatusBadge, SeverityBadge } from '../../components/status';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatDuration, formatTime, pluralize, titleCase } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import type { AlertStatus } from '../../lib/types';
import { correlationApi, useCorrelationRules, useGroup } from './api';
import { GroupStatus, ruleSentence } from './common';

const ms = (at: string) => new Date(at).getTime();
/** Alerts and everything that counts them change when a group is acknowledged or resolved. */
const TOUCHED = [['correlations'], ['alerts'], ['alert'], ['alert-counts'], ['paging']];

export default function GroupPage() {
  const { id = '' } = useParams();
  const group = useGroup(id);
  useDocumentTitle(group.data?.title ?? 'Alert group');
  return <QueryState query={group}>{(g) => <GroupView g={g} />}</QueryState>;
}

function GroupView({ g }: { g: CorrelationGroupDetail }) {
  const canAct = useCan('responder');
  const act = useAction((verb: 'ack' | 'resolve') => correlationApi.act(g.id, verb), {
    invalidate: TOUCHED,
    success: (_, verb) => (verb === 'ack' ? 'All open alerts acknowledged' : 'All alerts resolved'),
  });
  const triggered = g.items.filter((a) => a.status === 'triggered').length;
  const started = ms(g.startedAt);
  const end = g.resolvedAt ? ms(g.resolvedAt) : Date.now();

  return (
    <>
      <PageHeader
        back={{ to: '/correlations', label: 'Event correlation' }}
        icon={<Combine />}
        title={g.title}
        meta={
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <GroupStatus status={g.status} />
            <SeverityBadge severity={g.severity} />
            <span>
              {pluralize(g.alerts, 'alert')} in {pluralize(g.services.length, 'service')}
            </span>
            <span>
              started <RelativeTime value={g.startedAt} />
            </span>
          </div>
        }
        actions={
          canAct && g.status === 'open' ? (
            <>
              {triggered > 0 && (
                <Button variant="secondary" icon={<Check />} loading={act.isPending && act.variables === 'ack'} disabled={act.isPending} onClick={() => act.mutate('ack')}>
                  Acknowledge all
                </Button>
              )}
              <Button
                variant="primary"
                icon={<CheckCheck />}
                loading={act.isPending && act.variables === 'resolve'}
                disabled={act.isPending}
                onClick={async () => {
                  if (await confirmDialog({ title: `Resolve ${pluralize(g.openAlerts, 'open alert')}?`, message: 'Every open alert of this group is closed. A check that still fails raises a new alert.', confirmLabel: 'Resolve all' }))
                    act.mutate('resolve');
                }}
              >
                Resolve all
              </Button>
            </>
          ) : undefined
        }
      />
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <SectionCard title="Alerts, in the order they arrived" bodyClassName="px-4 py-3">
          <Spread g={g} from={started} to={end} />
          <ol className="mt-2 flex flex-col">
            {g.items.map((a) => (
              <AlertRow key={a.id} a={a} group={g} canAct={canAct} />
            ))}
          </ol>
        </SectionCard>
        <div className="flex min-w-0 flex-col gap-5">
          <Origin g={g} />
          <Dependencies g={g} />
          <Changes g={g} />
          <About g={g} />
        </div>
      </div>
    </>
  );
}

const BAR: Record<string, string> = { critical: 'bg-rose-500', high: 'bg-orange-500', warning: 'bg-amber-500', info: 'bg-sky-500' };

/** Every alert as a bar from its start to its end, on one shared time axis. */
function Spread({ g, from, to }: { g: CorrelationGroupDetail; from: number; to: number }) {
  const span = Math.max(to - from, 1000);
  return (
    <figure className="mb-3 rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2.5" aria-label="When each alert was open">
      <div className="flex flex-col gap-1">
        {g.items.slice(0, 20).map((a) => {
          const left = ((ms(a.createdAt) - from) / span) * 100;
          const width = (((a.resolvedAt ? ms(a.resolvedAt) : to) - ms(a.createdAt)) / span) * 100;
          return (
            <div key={a.id} className="flex items-center gap-2" title={`${a.summary}: ${formatDateTime(a.createdAt)}`}>
              <span className="w-24 shrink-0 truncate text-[11px] text-zinc-500 sm:w-32">{a.service.name}</span>
              <span className="relative h-2 min-w-0 flex-1 rounded-full bg-zinc-800/60">
                <span
                  className={clsx('absolute inset-y-0 min-w-1.5 rounded-full', BAR[a.severity], a.folded && 'opacity-55')}
                  style={{ left: `${Math.min(left, 98.5)}%`, width: `${Math.max(0.8, Math.min(width, 100 - left))}%` }}
                />
              </span>
            </div>
          );
        })}
      </div>
      <figcaption className="mt-1.5 flex justify-between pl-26 text-[10px] text-zinc-500 tabular sm:pl-34">
        <span>{formatTime(new Date(from))}</span>
        <span>{g.resolvedAt ? formatTime(new Date(to)) : 'now'}</span>
      </figcaption>
    </figure>
  );
}

function AlertRow({ a, group, canAct }: { a: CorrelationGroupAlert; group: CorrelationGroupDetail; canAct: boolean }) {
  const remove = useAction(() => correlationApi.removeAlert(group.id, a.id), {
    invalidate: TOUCHED,
    success: (r) => (r.pages ? 'Taken out of the group: it pages by itself now' : 'Taken out of the group'),
  });
  const offset = Math.round((ms(a.createdAt) - ms(group.startedAt)) / 1000);
  const origin = group.origin?.alertId === a.id;
  return (
    <li className="flex gap-3 border-t border-zinc-800/60 py-3 first:border-t-0">
      <span className="w-14 shrink-0 pt-0.5 text-right text-[11px] text-zinc-500 tabular" title={formatDateTime(a.createdAt)}>
        {offset < 1 ? formatTime(a.createdAt) : `+${formatDuration(offset)}`}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <SeverityBadge severity={a.severity} />
          <Link to={`/alerts/${a.id}`} className="focus-ring min-w-0 rounded text-[13px] font-medium wrap-anywhere text-zinc-100 hover:text-accent-200">
            {a.summary}
          </Link>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
          <AlertStatusBadge status={a.status as AlertStatus} />
          <Link to={`/services/${a.service.id}`} className="text-zinc-400 hover:text-zinc-100">
            {a.service.name}
          </Link>
          <span aria-hidden>·</span>
          <span>{a.folded ? 'joined silently' : 'paged'}</span>
          {a.why && (
            <>
              <span aria-hidden>·</span>
              <span>{a.why}</span>
            </>
          )}
          {origin && (
            <Badge tone="accent" className="gap-1">
              <Target className="size-3" /> Probable start
            </Badge>
          )}
        </div>
      </div>
      {canAct && group.items.length > 1 && (
        <IconButton
          label="Take this alert out of the group"
          size="sm"
          disabled={remove.isPending}
          onClick={async () => {
            if (
              await confirmDialog({
                title: 'Take this alert out of the group?',
                message: a.folded && a.status !== 'resolved' ? 'It starts paging its own on-call right away.' : 'The other alerts stay together.',
                confirmLabel: 'Take it out',
              })
            )
              remove.mutate();
          }}
        >
          <Unlink />
        </IconButton>
      )}
    </li>
  );
}

function Origin({ g }: { g: CorrelationGroupDetail }) {
  const a = g.items.find((x) => x.id === g.origin?.alertId);
  if (!g.origin || !a) return null;
  return (
    <SectionCard title="Where it probably started" icon={<Target />} className="border-accent-500/30">
      <Link to={`/alerts/${a.id}`} className="text-[13px] font-medium wrap-anywhere text-zinc-100 hover:text-accent-200">
        {a.summary}
      </Link>
      <p className="mt-0.5 text-xs text-zinc-500">{a.service.name}</p>
      <ul className="mt-3 flex list-disc flex-col gap-1 pl-4 text-xs text-zinc-300 marker:text-zinc-600">
        {g.origin.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
    </SectionCard>
  );
}

function Dependencies({ g }: { g: CorrelationGroupDetail }) {
  const rows = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const d of g.dependencies) by.set(d.from, [...(by.get(d.from) ?? []), d.to]);
    return [...by];
  }, [g.dependencies]);
  if (!rows.length) return null;
  const start = g.items.find((x) => x.id === g.origin?.alertId)?.service.name;
  return (
    <SectionCard title="How these services depend on each other" icon={<Workflow />}>
      <ul className="flex flex-col gap-2 text-xs">
        {rows.map(([from, to]) => (
          <li key={from} className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md bg-zinc-800/70 px-1.5 py-0.5 text-zinc-300 ring-1 ring-zinc-700/50 ring-inset">{from}</span>
            <ArrowRight className="size-3 shrink-0 text-zinc-500" aria-label="depends on" />
            {to.map((t) => (
              <span
                key={t}
                className={clsx('rounded-md px-1.5 py-0.5 ring-1 ring-inset', t === start ? 'bg-accent-500/15 text-accent-200 ring-accent-500/40' : 'bg-zinc-800/70 text-zinc-300 ring-zinc-700/50')}
              >
                {t}
              </span>
            ))}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function Changes({ g }: { g: CorrelationGroupDetail }) {
  if (!g.changes.length) return null;
  return (
    <SectionCard title="Changes shortly before" icon={<GitCommitHorizontal />}>
      <ul className="flex flex-col gap-3">
        {g.changes.map((c) => {
          const before = Math.round((ms(g.startedAt) - ms(c.at)) / 1000);
          return (
            <li key={c.id} className="flex gap-2 text-xs">
              <Rocket className="mt-0.5 size-3.5 shrink-0 text-violet-300" />
              <div className="min-w-0">
                <div className="wrap-anywhere text-zinc-200">
                  {c.title}
                  {c.url && (
                    <a href={c.url} target="_blank" rel="noreferrer" className="ml-1 inline-flex align-middle text-zinc-500 hover:text-zinc-200" aria-label="Open the change">
                      <ExternalLink className="size-3" />
                    </a>
                  )}
                </div>
                <div className="mt-0.5 text-zinc-500">
                  {[titleCase(c.kind.replace(/_/g, ' ')), c.service, c.kind === 'deployment' && c.version].filter(Boolean).join(' · ')}, {before >= 0 ? `${formatDuration(before)} before` : `${formatDuration(-before)} after the first alert`}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </SectionCard>
  );
}

function About({ g }: { g: CorrelationGroupDetail }) {
  const rule = useCorrelationRules().data?.find((r) => r.id === g.ruleId);
  return (
    <SectionCard title="About this group" icon={<Combine />}>
      <DescriptionList
        items={[
          ['Rule', rule ? <Link className="text-accent-300 hover:text-accent-200" to={`/correlations/rules?edit=${rule.id}`}>{rule.name}</Link> : g.ruleName],
          ['Started', formatDateTime(g.startedAt)],
          ['Latest alert', formatDateTime(g.lastAlertAt)],
          g.resolvedAt && ['Resolved', formatDateTime(g.resolvedAt)],
          ['Joined silently', `${g.folded} of ${g.alerts}`],
        ]}
      />
      {rule && <p className="mt-3 border-t border-zinc-800/70 pt-3 text-xs text-zinc-500">{ruleSentence(rule)}</p>}
    </SectionCard>
  );
}
