import clsx from 'clsx';
import { Briefcase, Link2, MessagesSquare, Phone, Plus, RefreshCw, RotateCcw, Unlink, Video } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { BRIDGE_LABEL, ticketStatusLabel, type CaseTicket, type TicketKind } from '@shared/cases';
import type { IncidentDetail } from '@shared/incidents';
import { RelativeTime, SectionCard } from '../../components/data';
import { Input } from '../../components/form';
import { Menu, Popover, type MenuItem } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { casesApi, useConnectionOptions, useIncidentIntegrations, useIntegrationAction } from './api';
import { TICKET_LABEL, TicketGlyph } from './common';
import { CreateCaseModal } from './CreateCaseModal';

const CATEGORY_DOT = { open: 'bg-zinc-400', active: 'bg-sky-400', done: 'bg-emerald-400' } as const;

function LinkStatus({ status, error }: { status: string; error: string | null }) {
  if (status === 'error')
    return (
      <Badge tone="rose" title={error ?? undefined}>
        Failed
      </Badge>
    );
  if (status === 'pending') return <Badge tone="amber">Starting…</Badge>;
  if (status === 'archived') return <Badge>Archived</Badge>;
  return null;
}

function Row({ glyph, children, actions, error }: { glyph: ReactNode; children: ReactNode; actions?: ReactNode; error?: string | null }) {
  return (
    <li className="group flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
      <div className="flex items-center gap-2.5">
        {glyph}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">{children}</div>
        {actions && <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">{actions}</div>}
      </div>
      {error && <p className="ml-7.5 text-[11px] leading-snug text-rose-300/90">{error}</p>}
    </li>
  );
}

function RowButton({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-default disabled:opacity-40 [&_svg]:size-3.5"
    >
      {icon}
    </button>
  );
}

function LinkTicketForm({ kind, onLink, close }: { kind: TicketKind; onLink: (key: string) => void; close: () => void }) {
  const [key, setKey] = useState('');
  return (
    <form
      className="flex flex-col gap-2 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!key.trim()) return;
        onLink(key.trim());
        close();
      }}
    >
      <label htmlFor="link-ticket" className="text-xs font-medium text-zinc-300">
        {kind === 'jira' ? 'Jira issue key' : 'ServiceNow incident number'}
      </label>
      <Input id="link-ticket" autoFocus value={key} onChange={(e) => setKey(e.target.value)} placeholder={kind === 'jira' ? 'OPS-123' : 'INC0012345'} mono inputSize="sm" />
      <Button type="submit" size="sm" variant="primary" disabled={!key.trim()}>
        Link ticket
      </Button>
    </form>
  );
}

function TicketItem({ t, incident, canAct }: { t: CaseTicket; incident: string; canAct: boolean }) {
  const refresh = useIntegrationAction(incident, () => casesApi.refreshIntegration(incident, t.id), `Refreshed ${t.externalKey}`);
  const unlink = useIntegrationAction(incident, () => casesApi.removeIntegration(incident, t.id), `Unlinked ${t.externalKey}`);
  return (
    <Row
      glyph={<TicketGlyph kind={t.kind} />}
      error={t.error}
      actions={
        canAct && (
          <>
            <RowButton label="Refresh from the ticket" icon={<RefreshCw className={clsx(refresh.isPending && 'animate-spin')} />} onClick={() => refresh.mutate()} disabled={refresh.isPending} />
            <RowButton
              label="Unlink"
              icon={<Unlink />}
              onClick={async () => {
                if (await confirmDialog({ title: `Unlink ${t.externalKey}?`, message: 'The ticket stays in ' + TICKET_LABEL[t.kind] + ' but stops syncing with this incident.', confirmLabel: 'Unlink' }))
                  unlink.mutate();
              }}
            />
          </>
        )
      }
    >
      <a href={t.url ?? undefined} target="_blank" rel="noreferrer" className="font-mono text-[12.5px] font-medium text-zinc-100 hover:underline">
        {t.externalKey}
      </a>
      {t.status && <span className="text-xs text-zinc-400">{ticketStatusLabel(t.kind, t.status)}</span>}
      {t.syncedAt && (
        <span className="text-[11px] text-zinc-600">
          synced <RelativeTime value={t.syncedAt} />
        </span>
      )}
    </Row>
  );
}

/** Slack channel, video bridge, Teams cards, tickets and follow-up cases of an incident. */
export function IncidentIntegrationsCard({ incident: i }: { incident: IncidentDetail }) {
  const canAct = useCan('responder');
  const isAdmin = useCan('admin');
  const q = useIncidentIntegrations(i.id);
  const options = useConnectionOptions();
  const [creating, setCreating] = useState(false);
  const add = useIntegrationAction(
    i.id,
    (body: { kind: 'slack' | 'teams' | 'bridge' | 'ticket'; connectionId?: string; externalKey?: string }) => casesApi.addIntegration(i.id, body),
    (d, v) =>
      v.kind === 'slack'
        ? d.slack?.status === 'active'
          ? `Created ${d.slack.name}`
          : undefined
        : v.kind === 'bridge'
          ? 'Video bridge ready'
          : v.kind === 'teams'
            ? 'Posted to Teams'
            : v.externalKey
              ? `Linked ${v.externalKey}`
              : `Opened ${d.tickets[d.tickets.length - 1]?.externalKey ?? 'a ticket'}`,
  );
  const remove = useIntegrationAction(i.id, (id: string) => casesApi.removeIntegration(i.id, id));
  const d = q.data;
  const resolved = i.state === 'resolved';

  const teamsConns = (options.data ?? []).filter((o) => o.kind === 'teams' && o.enabled);
  const freeTeams = teamsConns.filter((o) => !d?.teams.some((t) => t.name === o.name));
  const freeTickets = (d?.available.ticketConnections ?? []).filter((c) => !d?.tickets.some((t) => t.connectionId === c.id));
  const items: MenuItem[] = [];
  if (d) {
    if (d.available.slack && !d.slack) items.push({ label: 'Create a Slack channel', icon: <TicketGlyph kind="slack" className="!size-4 !text-[9px]" />, onClick: () => add.mutate({ kind: 'slack' }) });
    if (d.available.bridge && !d.bridge) items.push({ label: 'Start a video bridge', icon: <Video />, onClick: () => add.mutate({ kind: 'bridge' }) });
    for (const c of freeTeams)
      items.push({ label: teamsConns.length > 1 ? `Post updates to ${c.name}` : 'Post updates to Teams', icon: <TicketGlyph kind="teams" className="!size-4 !text-[9px]" />, onClick: () => add.mutate({ kind: 'teams', connectionId: c.id }) });
    for (const c of freeTickets)
      items.push({
        label: `Open a ${TICKET_LABEL[c.kind]} ticket${freeTickets.filter((x) => x.kind === c.kind).length > 1 ? ` in ${c.name}` : ''}`,
        icon: <TicketGlyph kind={c.kind} className="!size-4 !text-[8px]" />,
        onClick: () => add.mutate({ kind: 'ticket', connectionId: c.id }),
      });
  }
  const nothingConfigured = d && !d.available.slack && !d.available.bridge && !d.available.teams && !d.available.ticketConnections.length;
  const empty = d && !d.slack && !d.bridge && !d.teams.length && !d.tickets.length && !d.cases.length;

  return (
    <SectionCard
      title="Collaboration"
      icon={<MessagesSquare />}
      actions={
        canAct &&
        items.length > 0 && (
          <Menu
            align="right"
            width="w-60"
            items={items}
            trigger={({ toggle }) => (
              <Button size="xs" variant="ghost" icon={<Plus />} onClick={toggle} loading={add.isPending}>
                Add
              </Button>
            )}
          />
        )
      }
    >
      {q.isLoading ? (
        <p className="text-xs text-zinc-500">Loading…</p>
      ) : q.error ? (
        <p className="text-xs text-rose-300">Couldn't load integrations: {q.error.message}</p>
      ) : (
        d && (
          <div className="flex flex-col gap-3">
            {empty && (
              <p className="text-xs leading-relaxed text-zinc-500">
                {nothingConfigured ? (
                  isAdmin ? (
                    <>
                      Connect Slack, Microsoft Teams, a video bridge, Jira or ServiceNow in{' '}
                      <Link to="/cases/settings?tab=connections" className="text-accent-300 hover:underline">
                        case settings
                      </Link>{' '}
                      to open channels, bridges and tickets from here.
                    </>
                  ) : (
                    'No Slack, Teams, bridge or ticket connections are set up. An admin can add them in case settings.'
                  )
                ) : resolved ? (
                  'No channel, bridge or ticket was opened for this incident.'
                ) : (
                  'No channel, bridge or ticket yet. Use Add to open one.'
                )}
              </p>
            )}
            {(d.slack || d.bridge || d.teams.length > 0 || d.tickets.length > 0) && (
              <ul className="flex flex-col divide-y divide-zinc-800/60">
                {d.slack && (
                  <Row
                    glyph={<TicketGlyph kind="slack" />}
                    error={d.slack.status === 'error' ? d.slack.error : null}
                    actions={
                      canAct && (
                        <>
                          {d.slack.status === 'error' && <RowButton label="Retry" icon={<RotateCcw />} onClick={() => add.mutate({ kind: 'slack' })} disabled={add.isPending} />}
                          <RowButton
                            label={d.slack.status === 'active' ? 'Archive the channel' : 'Remove'}
                            icon={<Unlink />}
                            onClick={async () => {
                              if (
                                await confirmDialog({
                                  title: d.slack!.status === 'active' ? `Archive ${d.slack!.name}?` : 'Remove the Slack channel link?',
                                  message: d.slack!.status === 'active' ? 'The channel is archived in Slack and updates stop being mirrored.' : undefined,
                                  confirmLabel: d.slack!.status === 'active' ? 'Archive' : 'Remove',
                                })
                              )
                                remove.mutate(d.slack!.id);
                            }}
                          />
                        </>
                      )
                    }
                  >
                    {d.slack.url ? (
                      <a href={d.slack.url} target="_blank" rel="noreferrer" className="font-medium text-zinc-100 hover:underline">
                        {d.slack.name}
                      </a>
                    ) : (
                      <span className="font-medium text-zinc-300">{d.slack.name || 'Slack channel'}</span>
                    )}
                    <LinkStatus status={d.slack.status} error={d.slack.error} />
                  </Row>
                )}
                {d.bridge && (
                  <Row
                    glyph={<TicketGlyph kind="bridge" />}
                    actions={
                      canAct && (
                        <RowButton
                          label="Remove the bridge"
                          icon={<Unlink />}
                          onClick={async () => {
                            if (await confirmDialog({ title: 'Remove the video bridge?', message: 'Pages and updates stop including the link.', confirmLabel: 'Remove' })) remove.mutate(d.bridge!.id);
                          }}
                        />
                      )
                    }
                  >
                    <a
                      href={d.bridge.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-md bg-teal-500/15 px-2 py-0.5 text-xs font-medium text-teal-200 ring-1 ring-teal-500/25 hover:bg-teal-500/25"
                    >
                      <Video className="size-3.5" /> Join {BRIDGE_LABEL[d.bridge.provider] ?? 'bridge'}
                    </a>
                    {d.bridge.dialIn && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400" title="Dial-in">
                        <Phone className="size-3" /> {d.bridge.dialIn}
                      </span>
                    )}
                  </Row>
                )}
                {d.teams.map((t) => (
                  <Row
                    key={t.id}
                    glyph={<TicketGlyph kind="teams" />}
                    error={t.status === 'error' ? t.error : null}
                    actions={
                      canAct && (
                        <>
                          {t.status === 'error' && (
                            <RowButton
                              label="Retry"
                              icon={<RotateCcw />}
                              onClick={() => add.mutate({ kind: 'teams', connectionId: teamsConns.find((o) => o.name === t.name)?.id })}
                              disabled={add.isPending}
                            />
                          )}
                          <RowButton label="Stop posting updates" icon={<Unlink />} onClick={() => remove.mutate(t.id)} />
                        </>
                      )
                    }
                  >
                    <span className="text-zinc-200">Updates to {t.name}</span>
                    <LinkStatus status={t.status} error={t.error} />
                    {t.sentAt && t.status === 'active' && (
                      <span className="text-[11px] text-zinc-600">
                        since <RelativeTime value={t.sentAt} />
                      </span>
                    )}
                  </Row>
                ))}
                {d.tickets.map((t) => (
                  <TicketItem key={t.id} t={t} incident={i.id} canAct={canAct} />
                ))}
              </ul>
            )}
            {canAct && freeTickets.length > 0 && (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {freeTickets.map((c) => (
                  <Popover
                    key={c.id}
                    align="left"
                    width="w-64"
                    trigger={({ toggle }) => (
                      <button type="button" onClick={toggle} className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-300">
                        <Link2 className="size-3" /> Link an existing {TICKET_LABEL[c.kind]} ticket
                      </button>
                    )}
                  >
                    {(close) => <LinkTicketForm kind={c.kind} close={close} onLink={(externalKey) => add.mutate({ kind: 'ticket', connectionId: c.id, externalKey })} />}
                  </Popover>
                ))}
              </div>
            )}
            <div className="border-t border-zinc-800/70 pt-3">
              <div className="mb-1.5 flex items-center gap-2">
                <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Follow-up cases</span>
                {canAct && (
                  <button type="button" onClick={() => setCreating(true)} className="ml-auto inline-flex cursor-pointer items-center gap-1 text-xs text-accent-300 hover:underline">
                    <Plus className="size-3" /> New case
                  </button>
                )}
              </div>
              {d.cases.length ? (
                <ul className="flex flex-col gap-1">
                  {d.cases.map((c) => (
                    <li key={c.id}>
                      <Link to={`/cases/${c.key}`} className="group flex min-w-0 items-center gap-2 rounded px-1 py-0.5 -mx-1 hover:bg-zinc-800/60">
                        <span className={clsx('size-1.5 shrink-0 rounded-full', CATEGORY_DOT[c.category])} />
                        <span className="font-mono text-[11px] text-zinc-500">{c.key}</span>
                        <span className={clsx('min-w-0 flex-1 truncate text-[13px] group-hover:underline', c.category === 'done' ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-200')}>{c.title}</span>
                        <span className="shrink-0 text-[11px] text-zinc-500">{c.statusName}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-zinc-600">
                  <Briefcase className="mr-1 inline size-3 align-[-1px]" />
                  Track remediation work as cases; they link back here.
                </p>
              )}
            </div>
          </div>
        )
      )}
      <CreateCaseModal
        open={creating}
        onClose={() => setCreating(false)}
        source={{ kind: 'incident', ref: i.id }}
        sourceLabel={
          <span>
            Follow-up to <span className="font-mono">{i.key}</span> {i.private ? '' : `· ${i.title}`}
          </span>
        }
        defaultTitle={i.private ? `Follow up on ${i.key}` : `Follow up on ${i.key}: ${i.title}`}
        navigateOnCreate={false}
      />
    </SectionCard>
  );
}

