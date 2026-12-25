import clsx from 'clsx';
import { BellRing, CircleCheck, Hand, PhoneCall, PhoneOutgoing, Send, Users, Waypoints } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { IncidentDetail, IncidentResponder, ResponderNotification } from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Field, MultiSelect, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Avatar, Badge, Button, Card } from '../../components/ui';
import { api } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useOnCall, usePolicies, useServices, useUsers } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { incidentsApi, INCIDENT_INVALIDATE, useResponders } from './api';

type PageState = 'paging' | 'acknowledged' | 'closed';

function pageState(r: IncidentResponder): PageState {
  if (!r.alert || r.alert.status === 'resolved') return 'closed';
  return r.alert.status === 'acknowledged' ? 'acknowledged' : 'paging';
}

const STATE_BADGE: Record<PageState, { label: string; tone: 'rose' | 'emerald' | 'neutral' }> = {
  paging: { label: 'Paging', tone: 'rose' },
  acknowledged: { label: 'Acknowledged', tone: 'emerald' },
  closed: { label: 'Closed', tone: 'neutral' },
};

export default function RespondersTab({ incident: i, canEdit, onPage }: { incident: IncidentDetail; canEdit: boolean; onPage: () => void }) {
  const responders = useResponders(i.key);
  const list = responders.data ?? [];
  const stats = useMemo(() => {
    const s = { paging: 0, acknowledged: 0, closed: 0 };
    for (const r of list) s[pageState(r)] += 1;
    return s;
  }, [list]);
  const canPage = canEdit && i.state !== 'resolved';

  if (responders.isLoading) return <LoadingState label="Loading responders" />;
  if (responders.error) return <ErrorState error={responders.error} onRetry={() => responders.refetch()} />;

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
        <Stat label="Pages" value={list.length} />
        <Stat label="Waiting for an answer" value={stats.paging} tone={stats.paging ? 'text-rose-300' : undefined} />
        <Stat label="Acknowledged" value={stats.acknowledged} tone={stats.acknowledged ? 'text-emerald-300' : undefined} />
        <Stat label="Closed" value={stats.closed} />
        <p className="min-w-60 flex-1 text-xs text-zinc-500">
          Pages go through escalation policies and contact methods like any alert, so on-call schedules, overrides and quiet hours all apply. Acknowledging the page alert
          acknowledges the page.
        </p>
        {canPage && (
          <Button variant="primary" icon={<BellRing />} onClick={onPage}>
            Page responders
          </Button>
        )}
      </Card>

      {list.length ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {list.map((r) => (
            <ResponderCard key={r.id} incident={i} responder={r} canEdit={canEdit} />
          ))}
        </div>
      ) : (
        <Card>
          <EmptyState
            icon={<PhoneCall />}
            title="Nobody has been paged"
            description="Page an escalation policy to reach whoever is on call, or page specific people directly. Their acknowledgements show up here and on the timeline."
            action={
              canPage && (
                <Button variant="primary" icon={<BellRing />} onClick={onPage}>
                  Page responders
                </Button>
              )
            }
          />
        </Card>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="flex flex-col">
      <span className={clsx('tabular text-lg leading-tight font-semibold', tone ?? 'text-zinc-100')}>{value}</span>
      <span className="text-[11px] text-zinc-500">{label}</span>
    </div>
  );
}

function ResponderCard({ incident: i, responder: r, canEdit }: { incident: IncidentDetail; responder: IncidentResponder; canEdit: boolean }) {
  const state = pageState(r);
  const badge = STATE_BADGE[state];
  const name = r.kind === 'policy' ? (r.policy?.name ?? 'Deleted policy') : (r.user?.name ?? 'Deleted user');
  const repage = useAction(() => incidentsApi.repage(i.key, r.id), {
    invalidate: [...INCIDENT_INVALIDATE, 'alerts', 'alert'],
    success: state === 'closed' ? `Paged ${name} again` : r.kind === 'policy' ? `Escalated to the next step` : `Paged ${name} again`,
  });
  const release = useAction(() => incidentsApi.release(i.key, r.id), { invalidate: [...INCIDENT_INVALIDATE, 'alerts', 'alert'], success: 'Page closed' });
  const ack = useAction(() => api.ackAlert(r.alert!.id), { invalidate: [...INCIDENT_INVALIDATE, 'alerts', 'alert'], success: 'Page acknowledged' });

  const activity = useMemo(() => buildActivity(r), [r]);
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? activity : activity.slice(-6);

  return (
    <Card className={clsx('flex flex-col', state === 'paging' && 'ring-1 ring-rose-500/30')}>
      <div className="flex items-start gap-3 px-4 pt-4 pb-3">
        {r.kind === 'policy' ? (
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-violet-500/10 text-violet-300 ring-1 ring-violet-500/25">
            <Waypoints className="size-4" />
          </span>
        ) : (
          <Avatar name={name} size="lg" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {r.kind === 'policy' && r.policy ? (
              <Link to={`/escalation-policies/${r.policy.id}`} className="truncate text-[14px] font-semibold text-zinc-100 hover:text-accent-200">
                {name}
              </Link>
            ) : (
              <span className="truncate text-[14px] font-semibold text-zinc-100">{name}</span>
            )}
            <Badge tone={badge.tone} className={clsx(state === 'paging' && 'animate-pulse')}>
              {badge.label}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            {r.kind === 'policy' ? 'Escalation policy' : 'Paged directly'}
            {r.requestedBy && <> · by {r.requestedBy.name}</>} · <RelativeTime value={r.requestedAt} />
            {r.alert && (
              <>
                {' · '}
                <Link to={`/alerts/${r.alert.id}`} className="text-zinc-400 hover:text-zinc-200">
                  Alert #{r.alert.id}
                </Link>
              </>
            )}
            {r.kind === 'policy' && r.alert && state !== 'closed' && <> · step {r.alert.escalationStep + 1}</>}
          </p>
          {state === 'acknowledged' && r.alert?.acknowledgedAt && (
            <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-emerald-300/90">
              <CircleCheck className="size-3.5" />
              {r.alert.acknowledgedBy ? `${r.alert.acknowledgedBy.name} acknowledged` : 'Acknowledged'} {formatDateTime(r.alert.acknowledgedAt)} (
              {durationBetween(r.requestedAt, r.alert.acknowledgedAt)} after the page)
            </p>
          )}
        </div>
      </div>
      {r.message && <p className="mx-4 mb-3 rounded-md border-l-2 border-zinc-700 bg-zinc-900/50 px-3 py-1.5 text-[13px] text-zinc-300">{r.message}</p>}

      {activity.length > 0 && (
        <div className="border-t border-zinc-800/70 px-4 py-3">
          <ol className="flex flex-col gap-1.5">
            {shown.map((a, idx) => (
              <li key={idx} className="flex items-start gap-2.5 text-xs">
                <time className="tabular w-14 shrink-0 text-right whitespace-nowrap text-zinc-600" title={formatDateTime(a.at, { second: '2-digit' })}>
                  {new Date(a.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
                </time>
                <span className={clsx('mt-0.5 shrink-0 [&_svg]:size-3', a.tone)}>{a.icon}</span>
                <span className={clsx('min-w-0 flex-1 break-words', a.tone === 'text-rose-300' ? 'text-rose-300/90' : 'text-zinc-400')}>{a.text}</span>
              </li>
            ))}
          </ol>
          {activity.length > 6 && (
            <button type="button" className="mt-2 cursor-pointer text-[11px] text-accent-300 hover:text-accent-200" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show recent only' : `Show all ${pluralize(activity.length, 'event')}`}
            </button>
          )}
        </div>
      )}

      {canEdit && (
        <div className="mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2.5">
          {state === 'paging' && r.alert && (
            <Button size="sm" variant="secondary" icon={<Hand />} loading={ack.isPending} onClick={() => ack.mutate()}>
              Acknowledge
            </Button>
          )}
          {state !== 'closed' && (
            <Button
              size="sm"
              variant="ghost"
              loading={release.isPending}
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: `Close the page to ${name}?`,
                    message: 'Resolves the page alert so nobody keeps getting escalated. You can page again at any time.',
                    confirmLabel: 'Close page',
                  })
                )
                  release.mutate();
              }}
            >
              Close page
            </Button>
          )}
          {i.state !== 'resolved' && (
            <Button size="sm" variant="ghost" icon={<PhoneOutgoing />} loading={repage.isPending} onClick={() => repage.mutate()}>
              {state === 'closed' ? 'Page again' : r.kind === 'policy' ? 'Escalate' : 'Re-notify'}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function durationBetween(a: string, b: string): string {
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

interface ActivityRow {
  at: string;
  text: string;
  icon: ReactNode;
  tone: string;
}

function notificationText(n: ResponderNotification): { text: string; tone: string } {
  const who = n.user?.name ?? n.target;
  const via = n.method ? ` via ${n.method}${n.user ? ` (${n.target})` : ''}` : '';
  switch (n.status) {
    case 'sent':
      return { text: `Notified ${who}${via}`, tone: 'text-zinc-500' };
    case 'failed':
      return { text: `Couldn't notify ${who}${via}${n.error ? `: ${n.error}` : ''}`, tone: 'text-rose-300' };
    case 'cancelled':
      return { text: `Notification to ${who} cancelled (answered before it was sent)`, tone: 'text-zinc-600' };
    default:
      return { text: `Notifying ${who}${via}…${n.error ? ` (retrying: ${n.error})` : ''}`, tone: 'text-amber-300' };
  }
}

function buildActivity(r: IncidentResponder): ActivityRow[] {
  const rows: ActivityRow[] = [
    ...r.steps.map((s) => ({
      at: s.at,
      text: s.message.charAt(0).toUpperCase() + s.message.slice(1),
      icon: /acknowledg/i.test(s.message) ? <CircleCheck /> : /resolv|stopp/i.test(s.message) ? <CircleCheck /> : <BellRing />,
      tone: /acknowledg/i.test(s.message) ? 'text-emerald-400' : 'text-zinc-500',
    })),
    ...r.notifications.map((n) => {
      const { text, tone } = notificationText(n);
      return { at: n.sentAt ?? n.scheduledAt, text, icon: <Send />, tone };
    }),
  ];
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}

// ------------------------------------------------------------------ page modal

export function PageRespondersModal({ incident: i, open, onClose, onPaged }: { incident: IncidentDetail; open: boolean; onClose: () => void; onPaged?: () => void }) {
  if (!open) return null;
  return <PageForm incident={i} onClose={onClose} onPaged={onPaged} />;
}

function PageForm({ incident: i, onClose, onPaged }: { incident: IncidentDetail; onClose: () => void; onPaged?: () => void }) {
  const policies = usePolicies();
  const users = useUsers();
  const services = useServices();
  const oncall = useOnCall();
  const responders = useResponders(i.key);

  // The incident's services' policies are the usual choice, so start with them selected.
  const suggested = useMemo(() => {
    const ids = (services.data ?? []).filter((s) => i.serviceIds.includes(s.id)).map((s) => s.escalationPolicyId);
    return [...new Set(ids.filter((x): x is string => Boolean(x)))];
  }, [services.data, i.serviceIds]);
  const openPages = useMemo(() => {
    const set = new Set<string>();
    for (const r of responders.data ?? []) {
      if (pageState(r) === 'closed') continue;
      if (r.policy) set.add(`p:${r.policy.id}`);
      if (r.kind === 'user' && r.user) set.add(`u:${r.user.id}`);
    }
    return set;
  }, [responders.data]);

  const [policyIds, setPolicyIds] = useState<string[] | null>(null);
  const chosenPolicies = policyIds ?? suggested.filter((id) => !openPages.has(`p:${id}`));
  const [userIds, setUserIds] = useState<string[]>([]);
  const [message, setMessage] = useState('');

  const onCallBy = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const e of oncall.data ?? []) for (const u of e.users) m.set(u.id, [...(m.get(u.id) ?? []), e.scheduleName]);
    return m;
  }, [oncall.data]);

  const page = useAction(() => incidentsApi.page(i.key, { policyIds: chosenPolicies, userIds, message: message.trim() || undefined }), {
    invalidate: [...INCIDENT_INVALIDATE, 'alerts'],
    onSuccess: (res) => {
      if (res.paged) toast.success(`Paged ${pluralize(res.paged, 'responder')}${res.alreadyPaged ? ` (${res.alreadyPaged} already being paged)` : ''}`);
      else toast.info(res.alreadyPaged === 1 ? 'Already being paged' : 'Everyone you chose is already being paged');
      onPaged?.();
      onClose();
    },
  });
  const count = chosenPolicies.length + userIds.length;

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<BellRing />}
      title={`Page responders for ${i.key}`}
      description="Escalation policies notify whoever is on call and keep escalating until someone acknowledges. People are notified directly through their contact methods."
      footer={
        <>
          <span className="mr-auto text-xs text-zinc-500">{count ? `Pages ${pluralize(count, 'target')}` : 'Choose who to page'}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<BellRing />} loading={page.isPending} disabled={!count} onClick={() => page.mutate()}>
            Page now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Escalation policies" hint={suggested.length ? "Policies of the incident's services are preselected." : undefined}>
          <MultiSelect
            options={(policies.data ?? []).map((p) => ({
              value: p.id,
              label: p.name,
              hint: openPages.has(`p:${p.id}`) ? 'Already paging' : p.services.map((s) => s.name).join(', ') || undefined,
              icon: <Waypoints className="size-3.5" />,
            }))}
            value={chosenPolicies}
            onChange={(v) => setPolicyIds(v.slice(0, 10))}
            placeholder="Choose escalation policies…"
            emptyText="No escalation policies yet"
          />
        </Field>
        <Field label="People">
          <MultiSelect
            options={(users.data ?? []).map((u) => ({
              value: u.id,
              label: u.name,
              hint: openPages.has(`u:${u.id}`) ? 'Already paged' : onCallBy.has(u.id) ? `On call: ${onCallBy.get(u.id)!.join(', ')}` : u.email,
              group: onCallBy.has(u.id) ? 'On call now' : 'Everyone',
            }))}
            value={userIds}
            onChange={(v) => setUserIds(v.slice(0, 25))}
            placeholder="Choose people…"
          />
        </Field>
        <Field label="Message" hint="Sent with the page. Defaults to the incident title and severity.">
          <Textarea
            rows={2}
            maxLength={5000}
            value={message}
            placeholder={`Join the response for ${i.key}: ${i.title}`}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && count) page.mutate();
            }}
          />
        </Field>
        {i.commander === null && (
          <p className="inline-flex items-center gap-1.5 text-xs text-amber-300/90">
            <Users className="size-3.5" />
            Nobody is commanding this incident yet. Assign a commander on the overview so responders know who's leading.
          </p>
        )}
      </div>
    </Modal>
  );
}

