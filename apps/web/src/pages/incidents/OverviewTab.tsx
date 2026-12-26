import clsx from 'clsx';
import {
  Activity,
  BellRing,
  BookOpen,
  Crown,
  ExternalLink,
  FileSearch,
  Globe,
  Headset,
  LayoutDashboard,
  LineChart,
  Link2,
  ListTree,
  Megaphone,
  Pencil,
  Plus,
  ScrollText,
  Siren,
  Users,
  Waypoints,
  X,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  DEFAULT_PUBLIC_MESSAGES,
  formatDurationMs,
  guessLinkKind,
  INCIDENT_IMPACTS,
  LINK_KIND_LABEL,
  LINK_KINDS,
  STATUS_LABEL,
  type IncidentDetail,
  type IncidentImpact,
  type LinkKind,
} from '@shared/incidents';
import { RelativeTime, SectionCard } from '../../components/data';
import { Field, Input, MultiSelect, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Popover } from '../../components/overlay';
import { AlertStatusBadge, IMPACT_META, ImpactBadge, IncidentStatusBadge, SeverityBadge, StatusDot } from '../../components/status';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, fromLocalInput, pluralize, toLocalInput } from '../../lib/format';
import { useAction, useAlerts, useDebounced, useMonitors, useServices, useStatusPages } from '../../lib/hooks';
import type { MonitorStatus, Severity } from '../../lib/types';
import { incidentsApi, INCIDENT_INVALIDATE, useIncidentAction, useIncidentSettings, useUpdateIncident } from './api';
import { UserChip, UserPicker } from './common';
import { Markdown, MarkdownEditor } from './markdown';
import { IncidentIntegrationsCard } from '../cases/IncidentIntegrationsCard';
import { ChangesCard } from '../events/ChangesAround';

type TabName = 'overview' | 'timeline' | 'tasks' | 'responders' | 'postmortem';

export default function OverviewTab({
  incident: i,
  canEdit,
  onTab,
  onPostUpdate,
}: {
  incident: IncidentDetail;
  canEdit: boolean;
  onTab: (t: TabName) => void;
  onPostUpdate: () => void;
}) {
  const update = useUpdateIncident(i.key);
  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="flex min-w-0 flex-col gap-5">
        <Lifecycle incident={i} canEdit={canEdit} />
        <TextCard
          title="Summary"
          icon={<ListTree />}
          value={i.summary}
          canEdit={canEdit}
          empty="No summary yet. Describe what's happening, who's affected and what the team is doing."
          placeholder="What's happening, who's affected, what we know so far…"
          onSave={(summary, done) => update.mutate({ summary }, { onSuccess: done })}
          saving={update.isPending}
        />
        <ImpactCard incident={i} canEdit={canEdit} />
        <TextCard
          title="Root cause"
          icon={<FileSearch />}
          value={i.rootCause}
          canEdit={canEdit}
          empty={i.state === 'resolved' ? 'No root cause recorded. Add it here or in the postmortem.' : 'Not identified yet.'}
          placeholder="What caused the incident, and what fixed it?"
          onSave={(rootCause, done) => update.mutate({ rootCause }, { onSuccess: done })}
          saving={update.isPending}
        />
        <SignalsCard incident={i} canEdit={canEdit} />
        <UpdatesCard incident={i} canEdit={canEdit} onPostUpdate={onPostUpdate} />
      </div>
      <div className="flex min-w-0 flex-col gap-5">
        <TeamCard incident={i} canEdit={canEdit} onTab={onTab} />
        <ChangesCard of={{ incident: i.key }} />
        <IncidentIntegrationsCard incident={i} />
        <PropertiesCard incident={i} canEdit={canEdit} />
        <ResourcesCard incident={i} canEdit={canEdit} />
        <PublicationCard incident={i} canEdit={canEdit} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ lifecycle

function Lifecycle({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const declared = new Date(i.declaredAt).getTime();
  const detected = i.detectedAt ? new Date(i.detectedAt).getTime() : declared;
  const after = (v: string, from: number) => formatDurationMs(Math.max(0, new Date(v).getTime() - from));
  type Step = { label: string; at: string | null; note?: string | null; edit?: ReactNode };
  const declaredStep: Step = { label: 'Declared', at: i.declaredAt, note: i.detectedAt ? `${after(i.declaredAt, detected)} to declare` : null };
  const ackStep: Step = { label: 'Acknowledged', at: i.acknowledgedAt, note: i.acknowledgedAt ? `${after(i.acknowledgedAt, detected)} to acknowledge` : null };
  // On-call often acknowledges the alert before declaring, so keep the steps in the order they happened.
  const ackFirst = i.acknowledgedAt !== null && new Date(i.acknowledgedAt).getTime() < declared;
  const steps: Step[] = [
    {
      label: 'Detected',
      at: i.detectedAt,
      note: i.detectedAt ? null : 'Unknown',
      edit: canEdit ? <DetectedEditor incident={i} /> : null,
    },
    ...(ackFirst ? [ackStep, declaredStep] : [declaredStep, ackStep]),
    { label: 'Stable', at: i.stabilizedAt, note: i.stabilizedAt ? `${after(i.stabilizedAt, declared)} to stabilize` : null },
    { label: 'Resolved', at: i.resolvedAt, note: i.resolvedAt ? `${after(i.resolvedAt, declared)} to resolve` : null },
  ];
  return (
    <Card className="px-4 py-4">
      <ol className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-5">
        {steps.map((s, idx) => {
          const next = steps[idx + 1];
          return (
            <li key={s.label} className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className={clsx('size-2.5 shrink-0 rounded-full ring-4', s.at ? 'bg-accent-400 ring-accent-500/15' : 'bg-zinc-700 ring-zinc-800/60')} />
                {next && <span className={clsx('hidden h-px flex-1 sm:block', next.at ? 'bg-accent-500/40' : 'bg-zinc-800')} />}
              </div>
              <span className="mt-1 flex items-center gap-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                {s.label}
                {s.edit}
              </span>
              <span className={clsx('tabular truncate text-[13px]', s.at ? 'text-zinc-200' : 'text-zinc-600')} title={s.at ? formatDateTime(s.at, { second: '2-digit' }) : undefined}>
                {s.at ? formatDateTime(s.at) : '—'}
              </span>
              {s.note && <span className="truncate text-[11px] text-zinc-500">{s.note}</span>}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

function DetectedEditor({ incident: i }: { incident: IncidentDetail }) {
  const update = useUpdateIncident(i.key, 'Detection time updated');
  const [value, setValue] = useState(toLocalInput(i.detectedAt ?? i.declaredAt));
  return (
    <Popover
      align="left"
      width="w-72"
      trigger={({ toggle }) => (
        <button
          type="button"
          onClick={() => {
            setValue(toLocalInput(i.detectedAt ?? i.declaredAt));
            toggle();
          }}
          aria-label="Edit detection time"
          className="cursor-pointer rounded p-0.5 text-zinc-600 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
        >
          <Pencil className="size-3" />
        </button>
      )}
    >
      {(close) => (
        <div className="flex flex-col gap-3">
          <Field label="Detected at" hint="When the problem first started or was first noticed. Drives time-to-detect.">
            <Input type="datetime-local" value={value} max={toLocalInput(new Date())} onChange={(e) => setValue(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            {i.detectedAt && (
              <Button size="sm" variant="ghost" onClick={() => update.mutate({ detectedAt: null }, { onSuccess: close })}>
                Clear
              </Button>
            )}
            <Button size="sm" variant="primary" loading={update.isPending} disabled={!value} onClick={() => update.mutate({ detectedAt: fromLocalInput(value) }, { onSuccess: close })}>
              Save
            </Button>
          </div>
        </div>
      )}
    </Popover>
  );
}

// ------------------------------------------------------------------ text sections

function TextCard({
  title,
  icon,
  value,
  canEdit,
  empty,
  placeholder,
  onSave,
  saving,
}: {
  title: string;
  icon: ReactNode;
  value: string;
  canEdit: boolean;
  empty: string;
  placeholder: string;
  onSave: (v: string, done: () => void) => void;
  saving: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => draft !== null && (draft === value ? setDraft(null) : onSave(draft, () => setDraft(null)));
  return (
    <SectionCard
      title={title}
      icon={icon}
      actions={
        canEdit &&
        draft === null && (
          <Button size="xs" variant="ghost" icon={value ? <Pencil /> : <Plus />} onClick={() => setDraft(value)}>
            {value ? 'Edit' : 'Add'}
          </Button>
        )
      }
    >
      {draft !== null ? (
        <MarkdownEditor
          value={draft}
          onChange={setDraft}
          rows={7}
          autoFocus
          placeholder={placeholder}
          onSubmit={save}
          footer={
            <>
              <span className="text-[11px] text-zinc-600">⌘/Ctrl + Enter to save</span>
              <div className="ml-auto flex gap-2">
                <Button size="xs" variant="ghost" onClick={() => setDraft(null)}>
                  Cancel
                </Button>
                <Button size="xs" variant="primary" loading={saving} onClick={save}>
                  Save
                </Button>
              </div>
            </>
          }
        />
      ) : value.trim() ? (
        <Markdown source={value} />
      ) : (
        <p className="text-[13px] text-zinc-500">{empty}</p>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ customer impact

function ImpactCard({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const update = useUpdateIncident(i.key);
  const [edit, setEdit] = useState<{ scope: string; start: string; end: string } | null>(null);
  const duration = i.impactStartedAt ? (i.impactEndedAt ? new Date(i.impactEndedAt).getTime() : Date.now()) - new Date(i.impactStartedAt).getTime() : null;
  const save = () => {
    if (!edit) return;
    update.mutate(
      { impactScope: edit.scope, impactStartedAt: fromLocalInput(edit.start), impactEndedAt: fromLocalInput(edit.end) },
      { onSuccess: () => setEdit(null) },
    );
  };
  return (
    <SectionCard
      title="Customer impact"
      icon={<Users />}
      description={i.customerImpact ? undefined : 'Track whether customers are affected, separately from how long the team works on it.'}
      actions={
        canEdit && (
          <>
            {i.customerImpact && !edit && (
              <Button
                size="xs"
                variant="ghost"
                icon={<Pencil />}
                onClick={() => setEdit({ scope: i.impactScope, start: toLocalInput(i.impactStartedAt), end: toLocalInput(i.impactEndedAt) })}
              >
                Edit
              </Button>
            )}
            <Toggle
              size="sm"
              checked={i.customerImpact}
              onChange={async (v) => {
                if (
                  !v &&
                  !(await confirmDialog({
                    title: 'Remove customer impact?',
                    message: 'The impact window and description are cleared and the incident no longer counts as customer-impacting.',
                    confirmLabel: 'Remove',
                  }))
                )
                  return;
                setEdit(null);
                update.mutate({ customerImpact: v });
              }}
              label={<span className="sr-only">Customer impact</span>}
            />
          </>
        )
      }
    >
      {!i.customerImpact ? (
        <p className="text-[13px] text-zinc-500">No customer impact recorded.</p>
      ) : edit ? (
        <div className="flex flex-col gap-3">
          <Field label="Who's affected and how">
            <Textarea rows={3} autoFocus value={edit.scope} maxLength={5000} placeholder="e.g. EU customers can't check out; ~12% of requests fail" onChange={(e) => setEdit({ ...edit, scope: e.target.value })} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Impact started">
              <Input type="datetime-local" value={edit.start} onChange={(e) => setEdit({ ...edit, start: e.target.value })} />
            </Field>
            <Field label="Impact ended" hint="Leave empty while customers are still affected.">
              <Input type="datetime-local" value={edit.end} onChange={(e) => setEdit({ ...edit, end: e.target.value })} />
            </Field>
          </div>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={update.isPending} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {i.impactScope.trim() ? <Markdown source={i.impactScope} /> : <p className="text-[13px] text-zinc-500">No description of the impact yet.</p>}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-zinc-800/70 pt-3 text-xs text-zinc-400">
            <span>
              <span className="text-zinc-500">Started</span> {i.impactStartedAt ? formatDateTime(i.impactStartedAt) : '—'}
            </span>
            <span>
              <span className="text-zinc-500">Ended</span> {i.impactEndedAt ? formatDateTime(i.impactEndedAt) : <Badge tone="rose">Ongoing</Badge>}
            </span>
            {duration !== null && (
              <span>
                <span className="text-zinc-500">Duration</span> <span className="tabular text-zinc-200">{formatDurationMs(Math.max(0, duration))}</span>
              </span>
            )}
          </div>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ signals

function SignalsCard({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const unlinkAlert = useIncidentAction(i.key, (id: number) => incidentsApi.unlinkAlert(i.key, id), { success: 'Alert unlinked', invalidate: ['alerts', 'alert'] });
  const unlinkMonitor = useIncidentAction(i.key, (id: string) => incidentsApi.unlinkMonitor(i.key, id), { success: 'Monitor unlinked' });
  const empty = !i.alerts.length && !i.monitors.length;
  return (
    <SectionCard
      title="Signals"
      icon={<Siren />}
      // Hidden on phones, where the link buttons leave it a column a few words wide.
      description={<span className="hidden sm:inline">Alerts and monitors linked to this incident. Their activity is mirrored into the timeline.</span>}
      actions={
        canEdit && (
          <>
            <LinkAlertButton incident={i} />
            <LinkMonitorButton incident={i} />
          </>
        )
      }
      bodyClassName="p-0"
    >
      {empty ? (
        <p className="px-4 py-4 text-[13px] text-zinc-500">Nothing linked yet. Link the alerts and monitors that show the problem to keep everything in one place.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {i.alerts.map((a) => (
            <li key={`a${a.id}`} className="group flex items-start gap-3 px-4 py-2.5 sm:items-center">
              <BellRing className="mt-0.5 size-4 shrink-0 text-zinc-500 sm:mt-0" />
              {/* Badges sit under the summary on phones and to its right from sm up. */}
              <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <div className="min-w-0 flex-1">
                  <Link to={`/alerts/${a.id}`} className="block truncate text-[13px] text-zinc-100 hover:text-accent-200">
                    <span className="tabular mr-1.5 text-zinc-500">#{a.id}</span>
                    {a.summary}
                  </Link>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
                    <Link to={`/services/${a.serviceId}`} className="hover:text-zinc-300">
                      {a.serviceName}
                    </Link>
                    <span>·</span>
                    <span>
                      opened <RelativeTime value={a.createdAt} />
                    </span>
                    {a.linkedBy && (
                      <>
                        <span>·</span>
                        <span>linked by {a.linkedBy.name}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <SeverityBadge severity={a.severity as Severity} />
                  <AlertStatusBadge status={a.status} />
                </div>
              </div>
              {canEdit && (
                <IconButton label={`Unlink alert #${a.id}`} size="sm" className="opacity-60 group-hover:opacity-100" onClick={() => unlinkAlert.mutate(a.id)}>
                  <X />
                </IconButton>
              )}
            </li>
          ))}
          {i.monitors.map((m) => (
            <li key={`m${m.id}`} className="group flex items-center gap-3 px-4 py-2.5">
              <Activity className="size-4 shrink-0 text-zinc-500" />
              <div className="min-w-0 flex-1">
                <Link to={`/monitors/${m.id}`} className="block truncate text-[13px] text-zinc-100 hover:text-accent-200">
                  {m.name}
                </Link>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  {m.type} monitor · linked <RelativeTime value={m.linkedAt} />
                  {m.linkedBy && <> by {m.linkedBy.name}</>}
                </div>
              </div>
              <span className="inline-flex items-center gap-1.5 text-xs text-zinc-300 capitalize">
                <StatusDot status={m.status as MonitorStatus} />
                {m.status}
              </span>
              {canEdit && (
                <IconButton label={`Unlink ${m.name}`} size="sm" className="opacity-60 group-hover:opacity-100" onClick={() => unlinkMonitor.mutate(m.id)}>
                  <X />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function LinkAlertButton({ incident: i }: { incident: IncidentDetail }) {
  const [q, setQ] = useState('');
  const term = useDebounced(q, 250);
  const [open, setOpen] = useState(false);
  const alerts = useAlerts({ status: term.trim() ? 'all' : 'open', q: term.trim() || undefined, limit: 8 });
  const link = useIncidentAction(i.key, (id: number) => incidentsApi.linkAlert(i.key, id), { success: (_d, id) => `Alert #${id} linked`, invalidate: ['alerts', 'alert'] });
  const linked = new Set(i.alerts.map((a) => a.id));
  return (
    <Popover
      align="right"
      width="w-96 max-w-[calc(100vw-2rem)]"
      className="p-2"
      trigger={({ toggle }) => (
        <Button
          size="xs"
          variant="ghost"
          icon={<Plus />}
          onClick={() => {
            setOpen(!open);
            toggle();
          }}
        >
          Alert
        </Button>
      )}
    >
      {(close) => (
        <div className="flex flex-col gap-2">
          <Input inputSize="sm" autoFocus placeholder="Search alerts or #id…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="max-h-72 overflow-y-auto">
            {(alerts.data?.items ?? []).map((a) => (
              <button
                key={a.id}
                type="button"
                disabled={linked.has(a.id) || link.isPending}
                onClick={() => link.mutate(a.id, { onSuccess: close })}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800 disabled:cursor-default disabled:opacity-50"
              >
                <span className="tabular w-10 shrink-0 text-[11px] text-zinc-500">#{a.id}</span>
                <span className="min-w-0 flex-1 truncate">{a.summary}</span>
                {linked.has(a.id) ? <span className="text-[11px] text-zinc-500">linked</span> : <AlertStatusBadge status={a.status} />}
              </button>
            ))}
            {!alerts.isLoading && !alerts.data?.items.length && (
              <p className="px-2 py-3 text-center text-xs text-zinc-500">{term.trim() ? 'No alerts match' : 'No open alerts. Search to find older ones.'}</p>
            )}
          </div>
        </div>
      )}
    </Popover>
  );
}

function LinkMonitorButton({ incident: i }: { incident: IncidentDetail }) {
  const monitors = useMonitors();
  const link = useIncidentAction(i.key, (id: string) => incidentsApi.linkMonitor(i.key, id), { success: 'Monitor linked' });
  const linked = new Set(i.monitors.map((m) => m.id));
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const all = (monitors.data ?? []).filter((m) => !linked.has(m.id) && (!needle || m.name.toLowerCase().includes(needle)));
    // Failing monitors first: they're the likely candidates.
    const rank = (s: string) => (s === 'down' ? 0 : s === 'degraded' ? 1 : 2);
    return all.sort((a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name)).slice(0, 50);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monitors.data, q, i.monitors]);
  return (
    <Popover
      align="right"
      width="w-80 max-w-[calc(100vw-2rem)]"
      className="p-2"
      trigger={({ toggle }) => (
        <Button size="xs" variant="ghost" icon={<Plus />} onClick={toggle}>
          Monitor
        </Button>
      )}
    >
      {(close) => (
        <div className="flex flex-col gap-2">
          <Input inputSize="sm" autoFocus placeholder="Search monitors…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="max-h-72 overflow-y-auto">
            {list.map((m) => (
              <button
                key={m.id}
                type="button"
                disabled={link.isPending}
                onClick={() => link.mutate(m.id, { onSuccess: close })}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                <StatusDot status={m.status} />
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                <span className="text-[11px] text-zinc-500">{m.type}</span>
              </button>
            ))}
            {!list.length && <p className="px-2 py-3 text-center text-xs text-zinc-500">{monitors.isLoading ? 'Loading…' : 'No monitors to link'}</p>}
          </div>
        </div>
      )}
    </Popover>
  );
}

// ------------------------------------------------------------------ status updates

function UpdatesCard({ incident: i, canEdit, onPostUpdate }: { incident: IncidentDetail; canEdit: boolean; onPostUpdate: () => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? i.updates : i.updates.slice(0, 4);
  return (
    <SectionCard
      title={i.statusPage ? 'Public updates' : 'Status updates'}
      icon={<Megaphone />}
      description={i.statusPage ? `Shown on ${i.statusPage.title}` : 'Updates for stakeholders. Publish the incident on a status page to share them with customers.'}
      actions={
        canEdit && (
          <Button size="xs" variant="ghost" icon={<Plus />} onClick={onPostUpdate}>
            Post update
          </Button>
        )
      }
    >
      {i.updates.length ? (
        <ol className="flex flex-col gap-4">
          {shown.map((u) => (
            <li key={u.id} className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                <IncidentStatusBadge status={u.status} />
                <span title={formatDateTime(u.createdAt, { second: '2-digit' })}>
                  <RelativeTime value={u.createdAt} />
                </span>
                {u.author && <span>· {u.author}</span>}
              </div>
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-300">{u.message}</p>
            </li>
          ))}
          {i.updates.length > 4 && (
            <button type="button" className="w-fit cursor-pointer text-xs text-accent-300 hover:text-accent-200" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${i.updates.length} updates`}
            </button>
          )}
        </ol>
      ) : (
        <p className="text-[13px] text-zinc-500">No updates posted yet.</p>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ sidebar

function Row({ label, title, children }: { label: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3">
      <span className="shrink-0 text-xs text-zinc-500" title={title}>
        {label}
      </span>
      <div className="flex min-w-0 items-center justify-end">{children}</div>
    </div>
  );
}

function AssignButton({ user, canEdit, onChange, title, warn }: { user: IncidentDetail['commander']; canEdit: boolean; onChange: (id: string | null) => void; title: string; warn?: boolean }) {
  const content = user ? (
    <UserChip user={user} className="text-[13px]" />
  ) : (
    <span className={clsx('text-[13px]', warn ? 'text-amber-300/90' : 'text-zinc-500')}>{canEdit ? 'Assign' : 'Unassigned'}</span>
  );
  if (!canEdit) return content;
  return (
    <UserPicker
      title={title}
      value={user?.id}
      noneLabel="Unassign"
      align="right"
      onChange={onChange}
      trigger={({ toggle }) => (
        <button type="button" onClick={toggle} className="-mr-1.5 min-w-0 cursor-pointer rounded-md px-1.5 py-1 transition-colors hover:bg-zinc-800/80">
          {content}
        </button>
      )}
    />
  );
}

function TeamCard({ incident: i, canEdit, onTab }: { incident: IncidentDetail; canEdit: boolean; onTab: (t: TabName) => void }) {
  const settings = useIncidentSettings();
  const update = useUpdateIncident(i.key);
  const roles = useMemo(() => {
    const defs = settings.data?.roles ?? [];
    const known = new Set(defs.map((r) => r.key));
    // Roles removed from settings stay visible while someone still holds them.
    const orphans = Object.keys(i.roles)
      .filter((k) => !known.has(k))
      .map((key) => ({ key, name: key.replace(/_/g, ' '), description: 'No longer defined in settings', builtin: false }));
    return [...defs, ...orphans];
  }, [settings.data, i.roles]);
  return (
    <SectionCard
      title="Response team"
      icon={<Users />}
      actions={
        <Button size="xs" variant="ghost" icon={<BellRing />} onClick={() => onTab('responders')}>
          {pluralize(i.responderCount, 'page')}
        </Button>
      }
    >
      <div className="flex flex-col gap-0.5">
        <Row
          label={
            <span className="inline-flex items-center gap-1.5">
              <Crown className="size-3.5 text-amber-400/80" />
              Commander
            </span>
          }
          title="Owns the response and makes the calls"
        >
          <AssignButton title="Incident commander" user={i.commander} canEdit={canEdit} warn={i.state !== 'resolved'} onChange={(commanderId) => update.mutate({ commanderId })} />
        </Row>
        {roles.map((r) => (
          <Row key={r.key} label={r.name} title={r.description}>
            <AssignButton title={r.name} user={i.roles[r.key] ?? null} canEdit={canEdit} onChange={(uid) => update.mutate({ roles: { [r.key]: uid } })} />
          </Row>
        ))}
      </div>
    </SectionCard>
  );
}

function PropertiesCard({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const services = useServices();
  const update = useUpdateIncident(i.key);
  const [edit, setEdit] = useState<{ serviceIds: string[]; tags: string[] } | null>(null);
  const serviceOptions = (services.data ?? []).map((s) => ({ value: s.id, label: s.name }));
  return (
    <SectionCard
      title="Properties"
      icon={<ListTree />}
      actions={
        canEdit &&
        !edit && (
          <Button size="xs" variant="ghost" icon={<Pencil />} onClick={() => setEdit({ serviceIds: i.serviceIds, tags: i.tags })}>
            Edit
          </Button>
        )
      }
    >
      {edit ? (
        <div className="flex flex-col gap-3">
          <Field label="Services">
            <MultiSelect options={serviceOptions} value={edit.serviceIds} onChange={(serviceIds) => setEdit({ ...edit, serviceIds })} placeholder="Affected services…" />
          </Field>
          <Field label="Tags" hint="key:value, e.g. team:payments">
            <TagInput value={edit.tags} onChange={(tags) => setEdit({ ...edit, tags })} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={update.isPending} onClick={() => update.mutate(edit, { onSuccess: () => setEdit(null) })}>
              Save
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[13px]">
          <div>
            <div className="mb-1.5 text-xs text-zinc-500">Services</div>
            {i.services.length ? (
              <div className="flex flex-wrap gap-1.5">
                {i.services.map((s) => (
                  <Link key={s.id} to={`/services/${s.id}`}>
                    <Badge tone="violet">{s.name}</Badge>
                  </Link>
                ))}
              </div>
            ) : (
              <span className="text-zinc-500">None</span>
            )}
          </div>
          <div>
            <div className="mb-1.5 text-xs text-zinc-500">Tags</div>
            {i.tags.length ? (
              <div className="flex flex-wrap gap-1">
                {i.tags.map((t) => (
                  <Link
                    key={t}
                    to={`/incidents?tab=all&tag=${encodeURIComponent(t)}`}
                    title="Incidents with this tag"
                    className="inline-flex h-5 items-center rounded bg-zinc-800/80 px-1.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 transition-colors ring-inset hover:bg-zinc-700/80"
                  >
                    {t}
                  </Link>
                ))}
              </div>
            ) : (
              <span className="text-zinc-500">None</span>
            )}
          </div>
          {i.declaredBy && (
            <div className="flex items-center justify-between gap-3 border-t border-zinc-800/70 pt-3 text-xs">
              <span className="text-zinc-500">Declared by</span>
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <Avatar name={i.declaredBy.name} size="xs" />
                {i.declaredBy.name}
              </span>
            </div>
          )}
        </div>
      )}
    </SectionCard>
  );
}

const LINK_ICON: Record<LinkKind, ReactNode> = {
  dashboard: <LayoutDashboard />,
  metric: <LineChart />,
  log: <ScrollText />,
  trace: <Waypoints />,
  runbook: <BookOpen />,
  war_room: <Headset />,
  other: <Link2 />,
};

function ResourcesCard({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const [form, setForm] = useState<{ url: string; title: string; kind: LinkKind | '' } | null>(null);
  const add = useAction((body: { url: string; title?: string; kind?: LinkKind }) => incidentsApi.addNote(i.key, { type: 'link', ...body }), {
    invalidate: INCIDENT_INVALIDATE,
    success: 'Link added',
    onSuccess: () => setForm(null),
  });
  const remove = useAction((id: string) => incidentsApi.deleteNote(i.key, id), { invalidate: INCIDENT_INVALIDATE, success: 'Link removed' });
  const submit = () => {
    if (!form?.url.trim()) return;
    const url = form.url.trim();
    add.mutate({ url, title: form.title.trim() || undefined, kind: form.kind || guessLinkKind(url) });
  };
  return (
    <SectionCard
      title="Resources"
      icon={<Link2 />}
      actions={
        canEdit &&
        !form && (
          <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setForm({ url: '', title: '', kind: '' })}>
            Add
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {i.links.length ? (
          <ul className="-mx-1.5 flex flex-col">
            {i.links.map((l) => {
              const internal = l.url.startsWith('/');
              const cls = 'flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800/70 hover:text-zinc-100';
              const body = (
                <>
                  <span className="text-zinc-500 [&_svg]:size-3.5">{LINK_ICON[l.kind]}</span>
                  <span className="min-w-0 flex-1 truncate" title={l.url}>
                    {l.title}
                  </span>
                  <span className="shrink-0 text-[11px] text-zinc-600">{LINK_KIND_LABEL[l.kind]}</span>
                  {!internal && <ExternalLink className="size-3 shrink-0 text-zinc-600" />}
                </>
              );
              return (
                <li key={l.id} className="group flex items-center gap-1">
                  {internal ? (
                    <Link to={l.url} className={cls}>
                      {body}
                    </Link>
                  ) : (
                    <a href={l.url} target="_blank" rel="noreferrer noopener" className={cls}>
                      {body}
                    </a>
                  )}
                  {canEdit && (
                    <IconButton label={`Remove ${l.title}`} size="sm" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={() => remove.mutate(l.id)}>
                      <X />
                    </IconButton>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          !form && <p className="text-[13px] text-zinc-500">Dashboards, runbooks, traces, the war room… everything responders need, one click away.</p>
        )}
        {form && (
          <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-2.5">
            <Input
              inputSize="sm"
              autoFocus
              placeholder="https://… or /dashboards/…"
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && submit()}
            />
            <Input inputSize="sm" placeholder="Title (optional)" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && submit()} />
            <Select
              inputSize="sm"
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value as LinkKind | '' })}
              options={[{ value: '', label: form.url.trim() ? `Auto (${LINK_KIND_LABEL[guessLinkKind(form.url.trim())]})` : 'Auto-detect type' }, ...LINK_KINDS.map((k) => ({ value: k, label: LINK_KIND_LABEL[k] }))]}
            />
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="ghost" onClick={() => setForm(null)}>
                Cancel
              </Button>
              <Button size="xs" variant="primary" loading={add.isPending} disabled={!form.url.trim()} onClick={submit}>
                Add link
              </Button>
            </div>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function PublicationCard({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const pages = useStatusPages();
  const update = useUpdateIncident(i.key);
  const [edit, setEdit] = useState<{ pageId: string; componentIds: string[]; impact: IncidentImpact; publicTitle: string; message: string } | null>(null);
  const page = edit ? pages.data?.find((p) => p.id === edit.pageId) : undefined;
  const componentNames = useMemo(() => {
    const p = pages.data?.find((x) => x.id === i.statusPageId);
    return i.componentIds.map((id) => p?.components.find((c) => c.id === id)?.name ?? id);
  }, [pages.data, i.statusPageId, i.componentIds]);

  const start = () =>
    setEdit({
      pageId: i.statusPageId ?? pages.data?.[0]?.id ?? '',
      componentIds: i.componentIds,
      impact: i.impact,
      publicTitle: i.publicTitle ?? '',
      message: i.statusPageId ? '' : DEFAULT_PUBLIC_MESSAGES[i.status],
    });
  const save = () => {
    if (!edit?.pageId) return;
    update.mutate(
      {
        statusPageId: edit.pageId,
        componentIds: edit.componentIds,
        impact: edit.impact,
        publicTitle: edit.publicTitle.trim() || null,
        ...(edit.message.trim() ? { publicMessage: edit.message.trim() } : {}),
      },
      { onSuccess: () => setEdit(null) },
    );
  };
  const unpublish = async () => {
    if (
      await confirmDialog({
        title: 'Remove from the status page?',
        message: `${i.key} disappears from ${i.statusPage?.title ?? 'the status page'}. Its updates are kept and come back if you publish it again.`,
        confirmLabel: 'Remove',
      })
    )
      update.mutate({ statusPageId: null });
  };

  return (
    <SectionCard
      title="Status page"
      icon={<Globe />}
      actions={
        canEdit &&
        !edit &&
        !i.private &&
        (i.statusPage ? (
          <Button size="xs" variant="ghost" icon={<Pencil />} onClick={start}>
            Edit
          </Button>
        ) : (
          (pages.data?.length ?? 0) > 0 && (
            <Button size="xs" variant="ghost" icon={<Plus />} onClick={start}>
              Publish
            </Button>
          )
        ))
      }
    >
      {edit ? (
        <div className="flex flex-col gap-3">
          <Field label="Page">
            <Select
              inputSize="sm"
              value={edit.pageId}
              onChange={(e) => setEdit({ ...edit, pageId: e.target.value, componentIds: [] })}
              options={(pages.data ?? []).map((p) => ({ value: p.id, label: p.published ? p.title : `${p.title} (unpublished)` }))}
            />
          </Field>
          <Field label="Affected components">
            <MultiSelect
              options={(page?.components ?? []).map((c) => ({ value: c.id, label: c.name }))}
              value={edit.componentIds}
              onChange={(componentIds) => setEdit({ ...edit, componentIds })}
              placeholder="Whole page"
              emptyText="This page has no components"
            />
          </Field>
          <Field label="Public impact">
            <Select
              inputSize="sm"
              value={edit.impact}
              onChange={(e) => setEdit({ ...edit, impact: e.target.value as IncidentImpact })}
              options={INCIDENT_IMPACTS.map((v) => ({ value: v, label: IMPACT_META[v].label }))}
            />
          </Field>
          <Field label="Public title" hint="Leave empty to use the incident title.">
            <Input inputSize="sm" value={edit.publicTitle} maxLength={300} placeholder={i.title} onChange={(e) => setEdit({ ...edit, publicTitle: e.target.value })} />
          </Field>
          <Field label={i.statusPageId ? 'Public update (optional)' : 'First public update'} hint={`Posted with status ${STATUS_LABEL[i.status]}.`}>
            <Textarea rows={3} value={edit.message} maxLength={10_000} onChange={(e) => setEdit({ ...edit, message: e.target.value })} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={update.isPending} disabled={!edit.pageId} onClick={save}>
              {i.statusPageId ? 'Save' : 'Publish'}
            </Button>
          </div>
        </div>
      ) : i.statusPage ? (
        <div className="flex flex-col gap-2.5 text-[13px]">
          <a href={i.statusPage.url} target="_blank" rel="noreferrer" className="inline-flex w-fit items-center gap-1.5 text-accent-300 hover:text-accent-200">
            {i.statusPage.title}
            <ExternalLink className="size-3" />
          </a>
          <div className="flex flex-wrap items-center gap-1.5">
            <IncidentStatusBadge status={i.status} />
            <ImpactBadge impact={i.impact} />
          </div>
          {i.publicTitle && (
            <p className="text-xs text-zinc-400">
              <span className="text-zinc-500">Shown as</span> “{i.publicTitle}”
            </p>
          )}
          <p className="text-xs text-zinc-400">
            <span className="text-zinc-500">Components</span> {componentNames.length ? componentNames.join(', ') : 'Whole page'}
          </p>
          {canEdit && (
            <button type="button" onClick={unpublish} className="w-fit cursor-pointer text-xs text-zinc-500 transition-colors hover:text-rose-300">
              Remove from status page
            </button>
          )}
        </div>
      ) : (
        <p className="text-[13px] text-zinc-500">
          {i.private
            ? "Private incidents can't be published."
            : (pages.data?.length ?? 0) > 0
              ? 'Not published. Publish it to keep customers informed.'
              : (
                  <>
                    No status pages yet. <Link to="/status-pages" className="text-accent-300 hover:text-accent-200">Create one</Link> to share incidents with customers.
                  </>
                )}
        </p>
      )}
    </SectionCard>
  );
}
