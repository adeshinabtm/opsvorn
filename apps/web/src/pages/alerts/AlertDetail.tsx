import { clsx } from 'clsx';
import {
  ArrowUpRight,
  Ban,
  BellRing,
  Briefcase,
  Check,
  CheckCheck,
  Circle,
  Combine,
  Hourglass,
  Layers,
  Megaphone,
  MessageSquare,
  Moon,
  MoreHorizontal,
  NotebookPen,
  Route,
  Send,
  Shuffle,
  Siren,
  SkipForward,
  TriangleAlert,
  Unlink,
  VolumeX,
  Workflow,
  Wrench,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { alertSourceLabel } from '@shared/alertsource';
import { api, ApiError, http } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, formatDuration, formatInZone, pluralize, titleCase } from '../../lib/format';
import { useAction, useAlert, useDocumentTitle } from '../../lib/hooks';
import type { AlertDetail as AlertData, AlertLog, AlertNotification } from '../../lib/types';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Textarea } from '../../components/form';
import { Menu } from '../../components/overlay';
import { ProviderIcon } from '../../components/ProviderFields';
import { AlertStatusBadge, SeverityBadge } from '../../components/status';
import { Avatar, Badge, Button, ButtonLink } from '../../components/ui';
import { severityFromAlert } from '@shared/incidents';
import { InvestigateButton } from '../assistant/InvestigateButton';
import { DeclareModal } from '../incidents/DeclareModal';
import { RelatedIncidents } from '../incidents/Related';
import { useAlertPaging } from '../routing/api';
import { DeliveryStatus } from '../routing/common';
import { PickWorkflowModal } from '../workflows/RunModal';
import { AlertFields } from './fields';

const CreateCaseModal = lazy(() => import('../cases/CreateCaseModal').then((m) => ({ default: m.CreateCaseModal })));
import { GroupCard } from '../correlations/GroupCard';
import { ChangesCard } from '../events/ChangesAround';
import { AlertPagingPanel } from '../routing/AlertPagingPanel';

const LOG_META: Record<string, { icon: ReactNode; tone: string }> = {
  created: { icon: <Siren />, tone: 'bg-rose-500/15 text-rose-300 ring-rose-500/30' },
  acknowledged: { icon: <Check />, tone: 'bg-amber-500/15 text-amber-300 ring-amber-500/30' },
  resolved: { icon: <CheckCheck />, tone: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30' },
  escalated: { icon: <ArrowUpRight />, tone: 'bg-orange-500/15 text-orange-300 ring-orange-500/30' },
  escalation_requested: { icon: <ArrowUpRight />, tone: 'bg-orange-500/15 text-orange-300 ring-orange-500/30' },
  escalation_stopped: { icon: <Ban />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  escalation_exhausted: { icon: <Ban />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  escalation_skipped: { icon: <SkipForward />, tone: 'bg-amber-500/15 text-amber-300 ring-amber-500/30' },
  routed: { icon: <Route />, tone: 'bg-violet-500/15 text-violet-300 ring-violet-500/30' },
  rerouted: { icon: <Shuffle />, tone: 'bg-violet-500/15 text-violet-300 ring-violet-500/30' },
  grouped: { icon: <Layers />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  group_child: { icon: <Layers />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  correlated: { icon: <Combine />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  ungrouped: { icon: <Unlink />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  promoted: { icon: <BellRing />, tone: 'bg-orange-500/15 text-orange-300 ring-orange-500/30' },
  handed_over: { icon: <Shuffle />, tone: 'bg-violet-500/15 text-violet-300 ring-violet-500/30' },
  suppressed: { icon: <VolumeX />, tone: 'bg-zinc-700/40 text-zinc-300 ring-zinc-600/40' },
  delayed: { icon: <Hourglass />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  quiet_notified: { icon: <Moon />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  snoozed: { icon: <Moon />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  snooze_ended: { icon: <BellRing />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  notified: { icon: <Send />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  notification_failed: { icon: <TriangleAlert />, tone: 'bg-rose-500/15 text-rose-300 ring-rose-500/30' },
  note: { icon: <MessageSquare />, tone: 'bg-accent-500/15 text-accent-200 ring-accent-500/30' },
  maintenance: { icon: <Wrench />, tone: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
};

const NOTIFICATION_TONE: Record<string, 'emerald' | 'rose' | 'amber' | 'slate' | 'sky'> = {
  sent: 'emerald',
  failed: 'rose',
  pending: 'amber',
  sending: 'sky',
  cancelled: 'slate',
};

function TimelineItem({ log }: { log: AlertLog }) {
  const meta = LOG_META[log.event] ?? { icon: <Circle />, tone: 'bg-zinc-800 text-zinc-400 ring-zinc-700' };
  const isNote = log.event === 'note';
  const workflowName = !log.userName && typeof log.meta?.workflowName === 'string' ? log.meta.workflowName : null;
  const workflowRunId = typeof log.meta?.workflowRunId === 'string' ? log.meta.workflowRunId : null;
  return (
    <li className="relative flex gap-3 pb-5 last:pb-0">
      <div className={clsx('relative z-10 flex size-7 shrink-0 items-center justify-center rounded-full ring-1 [&_svg]:size-3.5', meta.tone)}>{meta.icon}</div>
      <div className="min-w-0 flex-1 pt-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
          <span className="font-medium text-zinc-200">
            {!isNote ? (
              titleCase(log.event.replace(/_/g, ' '))
            ) : workflowName ? (
              <>
                Workflow{' '}
                {workflowRunId ? (
                  <Link className="text-accent-300 hover:text-accent-200" to={`/workflows/runs/${workflowRunId}`}>
                    {workflowName}
                  </Link>
                ) : (
                  workflowName
                )}{' '}
                added a note
              </>
            ) : log.meta?.source === 'rule' ? (
              'Routing rule added a note'
            ) : (
              `${log.userName ?? (log.meta?.via === 'ai' ? 'Opsvorn AI' : 'Someone')} added a note`
            )}
          </span>
          <span className="text-[11px] text-zinc-500" title={formatDateTime(log.createdAt, { second: '2-digit', year: 'numeric' })}>
            <RelativeTime value={log.createdAt} />
          </span>
        </div>
        {isNote ? (
          <div className="mt-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[13px] whitespace-pre-wrap text-zinc-200">{log.message}</div>
        ) : (
          <p className="mt-0.5 text-xs break-words text-zinc-400">{log.message}</p>
        )}
      </div>
    </li>
  );
}

function NoteForm({ alertId }: { alertId: number }) {
  const [text, setText] = useState('');
  const add = useAction(() => api.noteAlert(alertId, text.trim()), {
    invalidate: [['alert', String(alertId)]],
    success: 'Note added',
    onSuccess: () => setText(''),
  });
  return (
    <form
      className="mt-5 flex flex-col gap-2 border-t border-zinc-800/70 pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) add.mutate();
      }}
    >
      <Textarea
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Add a note for the timeline — what you found, what you tried…"
        maxLength={2000}
        aria-label="Note"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) add.mutate();
        }}
      />
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-zinc-600">⌘/Ctrl + Enter to post</span>
        <Button type="submit" size="sm" icon={<MessageSquare />} loading={add.isPending} disabled={!text.trim()}>
          Add note
        </Button>
      </div>
    </form>
  );
}

function Deliveries({ alertId, list }: { alertId: number; list: AlertNotification[] }) {
  const paging = useAlertPaging(alertId);
  const receipts = new Map(paging.data?.deliveries.map((r) => [r.notificationId, r]));
  return (
    <SectionCard title="Notifications" icon={<BellRing />} bodyClassName={list.length ? '' : undefined} description={list.length ? `${list.length} deliver${list.length === 1 ? 'y' : 'ies'}` : undefined}>
      {!list.length ? (
        <p className="text-xs text-zinc-500">Nobody has been notified about this alert yet.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {list.map((n) => {
            const receipt = receipts.get(n.id);
            return (
              <li key={n.id} className="flex gap-3 px-4 py-2.5">
                <div className="mt-0.5 shrink-0">
                  <ProviderIcon type={n.destination?.type ?? 'webhook'} size="sm" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] text-zinc-200">
                      {n.destination?.userName ? `${n.destination.userName} · ` : ''}
                      {n.destination?.name ?? 'Unknown'}
                    </span>
                    <span className="ml-auto flex shrink-0 items-center gap-1">
                      {receipt?.fallback && (
                        <Badge tone="amber" title="This delivery failed, so the person’s next contact method was tried">
                          fell back
                        </Badge>
                      )}
                      {receipt && n.status === 'sent' ? <DeliveryStatus status={receipt.status} /> : <Badge tone={NOTIFICATION_TONE[n.status] ?? 'neutral'}>{n.status}</Badge>}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    {titleCase(n.kind.replace(/_/g, ' '))} · {n.destination?.kind === 'channel' ? 'channel' : 'contact method'}
                    {n.attempts > 1 && ` · ${n.attempts} attempts`}
                    {n.status === 'cancelled' && !n.sentAt ? null : (
                      <>
                        {' · '}
                        {n.status === 'pending' && !n.sentAt && 'due '}
                        <RelativeTime value={n.sentAt ?? n.scheduledAt ?? n.createdAt} />
                      </>
                    )}
                  </div>
                  {n.error ? (
                    <div className="mt-1 text-[11px] break-words text-rose-300">{n.error}</div>
                  ) : (
                    receipt?.detail && <div className="mt-0.5 text-[11px] break-words text-zinc-500">{receipt.detail}</div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

export function snoozeTime(at: string, timezone: string, now = Date.now()): string {
  const day = { year: 'numeric', month: '2-digit', day: '2-digit' } satisfies Intl.DateTimeFormatOptions;
  const anotherDay = formatInZone(at, timezone, day) !== formatInZone(new Date(now), timezone, day);
  return formatInZone(at, timezone, anotherDay ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } : { hour: 'numeric', minute: '2-digit' });
}

export function snoozeCountdown(at: string, now = Date.now()): string {
  const remaining = Date.parse(at) - now;
  if (remaining <= 0) return 'ending now';
  return `${pluralize(Math.ceil(remaining / 60_000), 'minute')} left`;
}

function SnoozeBanner({ at, timezone, firstStep }: { at: string; timezone: string; firstStep: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((n) => n + 1), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <>
      Paging is snoozed until <time dateTime={at} title={timezone} className="font-medium">{snoozeTime(at, timezone)}</time> ({snoozeCountdown(at)}). If the alert is still open then, whoever is on call is paged{firstStep ? '' : ' again'}.
    </>
  );
}

/** Says what happens when nobody acknowledges: the next step, a fresh start at step 1, or the end of the policy. */
export function NextEscalation({ a, at, timezone = browserTimezone() }: { a: Pick<AlertData, 'snoozedUntil' | 'escalation' | 'escalationStep' | 'escalationLoops'>; at: string; timezone?: string }) {
  const when = <RelativeTime value={at} className="font-medium" />;
  const e = a.escalation;
  const snoozed = a.snoozedUntil === at;
  if (snoozed) return <SnoozeBanner at={at} timezone={timezone} firstStep={a.escalationStep < 0} />;
  if (!e) return <>Escalates {when} unless acknowledged.</>;
  if (!e.next)
    return (
      <>
        This is the last escalation step. Escalation ends {when} and the alert stays open.
      </>
    );
  const n = e.next.step + 1;
  if (a.escalationStep < 0)
    return (
      <>
        Pages step {n} {when} unless acknowledged.
      </>
    );
  if (e.next.step === a.escalationStep && e.next.loops === a.escalationLoops)
    return (
      <>
        Pages step {n} again {when} unless acknowledged.
      </>
    );
  if (e.next.loops > a.escalationLoops)
    return (
      <>
        {e.steps === 1 ? 'Pages the same people again' : `Starts over at step ${n} of ${e.steps}`} {when} unless acknowledged.
      </>
    );
  return (
    <>
      Escalates to step {n} of {e.steps} {when} unless acknowledged.
    </>
  );
}

export function SnoozeControls({ snoozed, snoozePending, endPending, onSnooze, onEnd }: { snoozed: boolean; snoozePending: boolean; endPending: boolean; onSnooze: (minutes: number) => void; onEnd: () => void }) {
  return (
    <>
      {snoozed && <Button icon={<BellRing />} onClick={onEnd} loading={endPending}>End snooze</Button>}
      <Menu
        width="w-52"
        trigger={({ open, toggle }) => (
          <Button icon={<Moon />} aria-haspopup="menu" aria-expanded={open} loading={snoozePending} onClick={toggle}>{snoozed ? 'Change snooze' : 'Snooze'}</Button>
        )}
        items={[5, 15, 30, 60].map((minutes) => ({ label: `${minutes} minutes`, onClick: () => onSnooze(minutes) }))}
      />
    </>
  );
}

function AlertView({ a }: { a: AlertData }) {
  const canAct = useCan('responder');
  const timezone = useUser().timezone || browserTimezone();
  const qc = useQueryClient();
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [caseOpen, setCaseOpen] = useState(false);
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const invalidate = ['alerts', ['alert', String(a.id)], 'alert-counts', 'alert-stats', 'overview', 'services', 'service'];
  const ack = useAction(() => api.ackAlert(a.id), { invalidate, success: 'Alert acknowledged — escalation paused' });
  const resolve = useAction(() => api.resolveAlert(a.id), { invalidate, success: 'Alert resolved' });
  const escalate = useAction(() => api.escalateAlert(a.id), { invalidate, success: 'Escalated to the next step' });
  const snooze = useAction((minutes: number) => api.snoozeAlert(a.id, minutes), { invalidate, success: a.snoozedUntil ? 'Snooze updated' : 'Alert snoozed' });
  const unsnooze = useAction(() => api.unsnoozeAlert(a.id), { invalidate, success: 'Snooze ended' });
  const snoozed = a.snoozedUntil;
  useEffect(() => {
    const at = snoozed ?? a.nextEscalationAt;
    if (a.status !== 'triggered' || !at) return;
    const remaining = Date.parse(at) - Date.now();
    let timer: number;
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ['alert', String(a.id)] });
      timer = window.setTimeout(refresh, 5_000);
    };
    timer = window.setTimeout(refresh, remaining > 0 ? remaining + 250 : 5_000);
    return () => window.clearTimeout(timer);
  }, [a.id, a.nextEscalationAt, a.status, qc, snoozed]);
  const navigate = useNavigate();
  const notebook = useAction(() => http.post<{ id: string }>(`/notebooks/from-alert/${a.id}`), {
    invalidate: [...invalidate, 'notebooks'],
    onSuccess: (nb) => navigate(`/notebooks/${nb.id}`),
  });

  const open = a.status !== 'resolved';
  const duration = ((a.resolvedAt ? new Date(a.resolvedAt).getTime() : Date.now()) - new Date(a.createdAt).getTime()) / 1000;

  return (
    <>
      <PageHeader
        back={{ to: '/alerts', label: 'Alerts' }}
        title={a.summary}
        meta={
          <>
            <span className="tabular text-xs text-zinc-500">#{a.id}</span>
            <AlertStatusBadge status={a.status} />
            <SeverityBadge severity={a.severity} />
            {a.serviceName && (
              <Link to={`/services/${a.serviceId}`}>
                <Badge tone="violet">{a.serviceName}</Badge>
              </Link>
            )}
            {a.monitorId && (
              <Link to={`/monitors/${a.monitorId}`}>
                <Badge tone="accent">{a.monitorName ?? 'Monitor'}</Badge>
              </Link>
            )}
            <span className="text-xs text-zinc-500">
              opened <RelativeTime value={a.createdAt} /> · {a.resolvedAt ? 'lasted' : 'open for'} {formatDuration(duration)}
            </span>
          </>
        }
        actions={
          <>
            <InvestigateButton targetType="alert" targetRef={String(a.id)} size="md" />
            {canAct && (
              <>
                {a.status === 'triggered' && (
                  <>
                    <Button variant="primary" icon={<Check />} onClick={() => ack.mutate()} loading={ack.isPending}>
                      Acknowledge
                    </Button>
                    <SnoozeControls
                      snoozed={Boolean(snoozed)}
                      snoozePending={snooze.isPending}
                      endPending={unsnooze.isPending}
                      onSnooze={(minutes) => snooze.mutate(minutes)}
                      onEnd={() => unsnooze.mutate()}
                    />
                  </>
                )}
                {open && (
                  <Button
                    variant="success"
                    icon={<CheckCheck />}
                    onClick={() => resolve.mutate()}
                    loading={resolve.isPending}
                  >
                    Resolve
                  </Button>
                )}
                {open && (
                  <Button
                    icon={<ArrowUpRight />}
                    loading={escalate.isPending}
                    onClick={async () => {
                      if (
                        await confirmDialog({
                          title: 'Escalate now?',
                          message: 'Skips the remaining delay and notifies the next step of the escalation policy immediately.',
                          confirmLabel: 'Escalate',
                        })
                      )
                        escalate.mutate();
                    }}
                  >
                    Escalate
                  </Button>
                )}
                <Button icon={<Megaphone />} onClick={() => setIncidentOpen(true)}>
                  Declare incident
                </Button>
                <Menu
                  width="w-60"
                  trigger={({ open: shown, toggle }) => (
                    <Button icon={<MoreHorizontal />} aria-haspopup="menu" aria-expanded={shown} loading={notebook.isPending} onClick={toggle}>
                      More
                    </Button>
                  )}
                  items={[
                    { label: 'Investigate in a notebook', icon: <NotebookPen />, onClick: () => notebook.mutate() },
                    { label: 'Create case', icon: <Briefcase />, onClick: () => setCaseOpen(true) },
                    { label: 'Run workflow', icon: <Workflow />, onClick: () => setWorkflowOpen(true) },
                  ]}
                />
              </>
            )}
          </>
        }
      />
      <DeclareModal
        open={incidentOpen}
        onClose={() => setIncidentOpen(false)}
        fromAlertId={a.id}
        sourceLabel={a.summary}
        defaultTitle={a.summary}
        defaultSeverity={severityFromAlert(a.severity)}
        defaultServiceIds={a.serviceId ? [a.serviceId] : []}
      />
      <PickWorkflowModal open={workflowOpen} onClose={() => setWorkflowOpen(false)} alertId={a.id} />
      {caseOpen && (
        <Suspense fallback={null}>
          <CreateCaseModal open onClose={() => setCaseOpen(false)} source={{ kind: 'alert', ref: String(a.id) }} sourceLabel={a.summary} defaultTitle={a.summary} />
        </Suspense>
      )}

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          {a.status === 'triggered' && a.nextEscalationAt && (
            <div className="flex items-center gap-3 rounded-xl border border-rose-500/30 bg-rose-500/[0.07] px-4 py-3 text-[13px] text-rose-100">
              <Siren className="size-4 shrink-0 text-rose-300" />
              <span>
                <NextEscalation a={a} at={a.nextEscalationAt} timezone={timezone} />
              </span>
            </div>
          )}
          <SectionCard title="Details">
            {a.details ? (
              <pre className="max-h-96 overflow-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-zinc-300">{a.details}</pre>
            ) : (
              <p className="text-xs text-zinc-500">No details were provided.</p>
            )}
            <AlertFields meta={a.meta} />
          </SectionCard>

          <SectionCard title="Timeline" description={`${a.logs.length} event${a.logs.length === 1 ? '' : 's'}`}>
            {a.logs.length ? (
              <ol className="relative before:absolute before:top-3 before:bottom-3 before:left-3.5 before:w-px before:bg-zinc-800">
                {a.logs.map((l) => (
                  <TimelineItem key={l.id} log={l} />
                ))}
              </ol>
            ) : (
              <p className="text-xs text-zinc-500">No events yet.</p>
            )}
            {canAct && <NoteForm alertId={a.id} />}
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <RelatedIncidents query={{ alertId: a.id }} limit={3} viewAllHref={`/incidents?tab=all&alertId=${a.id}`} />
          <SectionCard title="Summary">
            <DescriptionList
              className="text-xs"
              items={[
                ['Status', <AlertStatusBadge status={a.status} />],
                ['Severity', <SeverityBadge severity={a.severity} />],
                ['Service', a.serviceName ? <Link className="text-accent-300 hover:text-accent-200" to={`/services/${a.serviceId}`}>{a.serviceName}</Link> : '—'],
                a.monitorId && ['Monitor', <Link className="text-accent-300 hover:text-accent-200" to={`/monitors/${a.monitorId}`}>{a.monitorName ?? a.monitorId}</Link>],
                ['Source', alertSourceLabel(a.source)],
                ['Dedup key', <span className="font-mono break-all">{a.dedupKey}</span>],
                a.dedupCount > 0 && ['Events merged', a.dedupCount + 1],
                ['Created', formatDateTime(a.createdAt, { year: 'numeric', second: '2-digit' })],
                ['Last event', <RelativeTime value={a.lastEventAt} />],
                a.acknowledgedAt && [
                  'Acknowledged',
                  <span className="flex items-center gap-1.5">
                    {a.acknowledgedByName && <Avatar name={a.acknowledgedByName} size="xs" />}
                    {a.acknowledgedByName ?? 'automatically'} · {formatDuration((new Date(a.acknowledgedAt).getTime() - new Date(a.createdAt).getTime()) / 1000)}
                  </span>,
                ],
                a.resolvedAt && [
                  'Resolved',
                  <span className="flex items-center gap-1.5">
                    {a.resolvedByName && <Avatar name={a.resolvedByName} size="xs" />}
                    {a.resolvedByName ?? 'automatically'} · <RelativeTime value={a.resolvedAt} />
                  </span>,
                ],
                a.escalationStep >= 0 && [
                  'Escalation',
                  `Step ${a.escalationStep + 1}${a.escalation && a.escalation.steps > a.escalationStep ? ` of ${a.escalation.steps}` : ''}${a.escalationLoops ? ` · repeat ${a.escalationLoops}` : ''}`,
                ],
              ]}
            />
          </SectionCard>
          <GroupCard alertId={a.id} />
          <ChangesCard of={{ alert: a.id }} />
          <AlertPagingPanel alertId={a.id} listed={a.notifications.map((n) => n.id)} />
          <Deliveries alertId={a.id} list={a.notifications} />
        </div>
      </div>
    </>
  );
}

export default function AlertDetail() {
  const { id } = useParams();
  const q = useAlert(id);
  useDocumentTitle(q.data ? `#${q.data.id} ${q.data.summary}` : 'Alert');
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
      return (
        <EmptyState
          title="Alert not found"
          description="It may have been purged by retention, or the link is wrong."
          action={
            <ButtonLink to="/alerts" variant="primary">
              Back to alerts
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <AlertView a={q.data} />;
}
