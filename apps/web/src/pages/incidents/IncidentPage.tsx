import clsx from 'clsx';
import {
  BellRing,
  Check,
  ChevronDown,
  ChevronLeft,
  CircleCheck,
  Clock,
  Copy,
  Crown,
  Ellipsis,
  FileText,
  Globe,
  Link2,
  Lock,
  LockOpen,
  Megaphone,
  NotebookPen,
  Pencil,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  DEFAULT_PUBLIC_MESSAGES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATES,
  INCIDENT_STATUSES,
  SEVERITY_META,
  STATE_META,
  STATUS_LABEL,
  type IncidentDetail,
  type IncidentSeverity,
  type IncidentState,
  type IncidentStatus,
} from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Tabs } from '../../components/data';
import { Field, Input, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { ApiError, http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, fromLocalInput, pluralize, toLocalInput } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { InvestigateButton } from '../assistant/InvestigateButton';
import { incidentKeys, incidentsApi, INCIDENT_INVALIDATE, useIncident, useIncidentAction, useUpdateIncident, type IncidentPatch } from './api';
import { incidentHref, LiveDuration, SeverityChip, StateBadge, UserPicker } from './common';
import { MarkdownEditor } from './markdown';
import OverviewTab from './OverviewTab';
import PostmortemTab from './PostmortemTab';
import RespondersTab, { PageRespondersModal } from './RespondersTab';
import TasksTab from './TasksTab';
import TimelineTab from './TimelineTab';
import { RunWorkflowButton } from '../workflows/RunModal';

const TABS = ['overview', 'timeline', 'tasks', 'responders', 'postmortem'] as const;
type Tab = (typeof TABS)[number];

export default function IncidentPage() {
  const { ref = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const q = useIncident(ref);
  const incident = q.data;
  useDocumentTitle(incident ? `${incident.key} · ${incident.title}` : 'Incident');

  // Links by id or number (alerts, audit log, legacy pages) settle on the canonical INC-n URL.
  useEffect(() => {
    if (incident && ref !== incident.key) {
      qc.setQueryData(incidentKeys.detail(incident.key), incident);
      navigate({ pathname: incidentHref(incident), search: location.search }, { replace: true });
    }
  }, [incident, ref, navigate, location.search, qc]);

  if (q.isLoading) return <LoadingState label="Loading incident…" />;
  if (q.error) {
    if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400)) {
      return (
        <EmptyState
          title="Incident not found"
          description="It may have been deleted, or it's a private incident you don't have access to."
          action={
            <ButtonLink to="/incidents" icon={<ChevronLeft />}>
              Back to incidents
            </ButtonLink>
          }
        />
      );
    }
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!incident) return null;
  return <IncidentView incident={incident} />;
}

function IncidentView({ incident: i }: { incident: IncidentDetail }) {
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab: Tab = (TABS as readonly string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as Tab) : 'overview';
  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (t === 'overview') n.delete('tab');
        else n.set('tab', t);
        return n;
      },
      { replace: true },
    );

  const [stateTarget, setStateTarget] = useState<IncidentState | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [pageOpen, setPageOpen] = useState(false);

  const update = useUpdateIncident(i.key);
  const quiet = useUpdateIncident(i.key, () => undefined);
  const remove = useAction(() => incidentsApi.remove(i.key), {
    invalidate: [...INCIDENT_INVALIDATE, 'alerts', 'alert'],
    success: `${i.key} deleted`,
    onSuccess: () => navigate('/incidents', { replace: true }),
  });

  const notebook = useAction(() => http.post<{ id: string }>(`/notebooks/from-incident/${encodeURIComponent(i.key)}`), {
    invalidate: [...INCIDENT_INVALIDATE, 'notebooks'],
    onSuccess: (nb) => navigate(`/notebooks/${nb.id}`),
  });

  const resolved = i.state === 'resolved';

  // Moving between active and stable needs no input unless the incident is on a status page.
  const requestState = (next: IncidentState) => {
    if (next === i.state) return;
    if (next !== 'resolved' && !i.statusPage) {
      update.mutate({ state: next }, { onSuccess: () => toast.success(`${i.key} is now ${STATE_META[next].label.toLowerCase()}`) });
      return;
    }
    setStateTarget(next);
  };

  const menu: MenuItem[] = [
    {
      label: 'Copy link',
      icon: <Link2 />,
      onClick: () => {
        void navigator.clipboard?.writeText(`${window.location.origin}${incidentHref(i)}`);
        toast.success('Link copied');
      },
    },
    {
      label: `Copy ${i.key}`,
      icon: <Copy />,
      onClick: () => {
        void navigator.clipboard?.writeText(`${i.key}: ${i.title}`);
        toast.success('Copied');
      },
    },
    { label: 'Postmortem', icon: <FileText />, onClick: () => setTab('postmortem') },
  ];
  if (canEdit) menu.push({ label: 'Create notebook', icon: <NotebookPen />, disabled: notebook.isPending, onClick: () => notebook.mutate() });
  if (canEdit) {
    menu.push('divider', {
      label: i.private ? 'Make visible to everyone' : 'Make private',
      icon: i.private ? <LockOpen /> : <Lock />,
      disabled: !i.private && Boolean(i.statusPageId),
      hint: !i.private && i.statusPageId ? 'on a status page' : undefined,
      onClick: async () => {
        const ok = await confirmDialog(
          i.private
            ? { title: 'Make the incident visible?', message: 'Everyone with access to Opsvorn will be able to see it.', confirmLabel: 'Make visible' }
            : {
                title: 'Make the incident private?',
                message: 'Only admins, the commander, role holders, paged responders and task assignees will be able to see it. It stays out of lists, analytics and channel posts for everyone else.',
                confirmLabel: 'Make private',
              },
        );
        if (ok) update.mutate({ private: !i.private });
      },
    });
  }
  if (isAdmin) {
    menu.push('divider', {
      label: 'Delete incident',
      icon: <Trash2 />,
      danger: true,
      onClick: async () => {
        const ok = await confirmDialog({
          title: `Delete ${i.key}?`,
          message: 'The incident, its timeline, tasks and postmortem are deleted for good, and any open pages are closed. Resolving keeps the history instead.',
          confirmLabel: 'Delete incident',
          danger: true,
        });
        if (ok) remove.mutate();
      },
    });
  }

  return (
    <>
      <div className="mb-5 flex flex-col gap-3">
        <Link to="/incidents" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ChevronLeft className="size-3.5" />
          Incidents
        </Link>
        <div className="flex flex-col gap-4 lg:flex-row lg:flex-wrap lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 lg:basis-80">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs font-medium text-zinc-400">{i.key}</span>
              <SeverityMenu severity={i.severity} canEdit={canEdit} onChange={(s) => update.mutate({ severity: s })} />
              <StateMenu state={i.state} canEdit={canEdit} onChange={requestState} />
              {i.private && (
                <Badge tone="slate" icon={<Lock />} title="Only people involved can see this incident">
                  Private
                </Badge>
              )}
              {i.customerImpact && (
                <Badge tone="rose" title={i.impactScope || 'Customers are affected'}>
                  Customer impact
                </Badge>
              )}
            </div>
            <EditableTitle value={i.title} canEdit={canEdit} onSave={(title) => quiet.mutate({ title })} />
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-zinc-500">
              <span>
                Declared <RelativeTime value={i.declaredAt} />
                {i.declaredBy && <> by {i.declaredBy.name}</>}
              </span>
              <span className="inline-flex items-center gap-1" title={resolved ? `Resolved ${formatDateTime(i.resolvedAt)}` : 'Time since the incident was declared'}>
                <Clock className="size-3.5" />
                {resolved ? 'Lasted' : 'Open for'} <LiveDuration from={i.declaredAt} to={i.resolvedAt} className="text-zinc-300" />
              </span>
              <CommanderControl incident={i} canEdit={canEdit} onChange={(commanderId) => update.mutate({ commanderId })} />
              {i.statusPage && (
                <a href={i.statusPage.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 transition-colors hover:text-zinc-200">
                  <Globe className="size-3.5" />
                  {i.statusPage.title}
                </a>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 lg:ml-auto lg:justify-end">
            <InvestigateButton targetType="incident" targetRef={i.key} size="md" />
            {canEdit && (
              <>
                {i.state === 'active' && (
                  <Button icon={<ShieldCheck />} onClick={() => requestState('stable')} loading={update.isPending && update.variables?.state === 'stable'}>
                    Mark stable
                  </Button>
                )}
                {!resolved && (
                  <Button variant="success" icon={<CircleCheck />} onClick={() => requestState('resolved')}>
                    Resolve
                  </Button>
                )}
                {resolved && (
                  <Button icon={<RotateCcw />} onClick={() => requestState('active')}>
                    Reopen
                  </Button>
                )}
                <Button icon={<Megaphone />} onClick={() => setUpdateOpen(true)}>
                  Post update
                </Button>
                {!resolved && (
                  <Button icon={<BellRing />} onClick={() => setPageOpen(true)}>
                    Page
                  </Button>
                )}
                <RunWorkflowButton incidentId={i.id} />
              </>
            )}
            <Menu
              width="w-60"
              items={menu}
              trigger={({ toggle, open }) => (
                <Button variant="ghost" icon={<Ellipsis />} onClick={toggle} aria-label="More actions" aria-expanded={open} />
              )}
            />
          </div>
        </div>
      </div>

      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'timeline', label: 'Timeline' },
          { value: 'tasks', label: 'Tasks', count: i.openTasks || null },
          { value: 'responders', label: 'Responders', count: i.responderCount || null },
          {
            value: 'postmortem',
            label: (
              <>
                Postmortem
                {i.postmortem && (
                  <span
                    className={clsx(
                      'size-1.5 rounded-full',
                      i.postmortem.status === 'published' ? 'bg-emerald-400' : i.postmortem.status === 'in_review' ? 'bg-sky-400' : 'bg-amber-400',
                    )}
                  />
                )}
              </>
            ),
          },
        ]}
      />

      {tab === 'overview' && <OverviewTab incident={i} canEdit={canEdit} onTab={setTab} onPostUpdate={() => setUpdateOpen(true)} />}
      {tab === 'timeline' && <TimelineTab incident={i} canEdit={canEdit} />}
      {tab === 'tasks' && <TasksTab incident={i} canEdit={canEdit} />}
      {tab === 'responders' && <RespondersTab incident={i} canEdit={canEdit} onPage={() => setPageOpen(true)} />}
      {tab === 'postmortem' && <PostmortemTab incident={i} canEdit={canEdit} onTab={setTab} />}

      {stateTarget && <StateChangeModal incident={i} target={stateTarget} onClose={() => setStateTarget(null)} />}
      {updateOpen && <PostUpdateModal incident={i} onClose={() => setUpdateOpen(false)} />}
      <PageRespondersModal incident={i} open={pageOpen} onClose={() => setPageOpen(false)} onPaged={() => setTab('responders')} />
    </>
  );
}

export function EditableTitle({ value, canEdit, onSave }: { value: string; canEdit: boolean; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  const start = () => {
    cancelled.current = false;
    setDraft(value);
    setEditing(true);
  };
  const commit = () => {
    if (cancelled.current) return;
    setEditing(false);
    const v = draft.trim();
    if (v && v !== value) onSave(v);
  };
  if (editing) {
    return (
      <input
        autoFocus
        aria-label="Incident title"
        value={draft}
        maxLength={300}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            cancelled.current = true;
            setEditing(false);
          }
        }}
        className="mt-1.5 -ml-2 w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-xl font-semibold tracking-tight text-zinc-50 outline-none focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20"
      />
    );
  }
  return (
    <div className="group mt-1.5 flex items-start gap-2">
      <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words text-zinc-50">{value}</h1>
      {canEdit && (
        <button
          type="button"
          onClick={start}
          aria-label="Rename incident"
          className="mt-1 shrink-0 cursor-pointer rounded p-1 text-zinc-600 opacity-0 transition group-hover:opacity-100 hover:bg-zinc-800 hover:text-zinc-200 focus-visible:opacity-100"
        >
          <Pencil className="size-3.5" />
        </button>
      )}
    </div>
  );
}

const menuTrigger = 'inline-flex cursor-pointer items-center gap-0.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40';

function SeverityMenu({ severity, canEdit, onChange }: { severity: IncidentSeverity; canEdit: boolean; onChange: (s: IncidentSeverity) => void }) {
  if (!canEdit) return <SeverityChip severity={severity} />;
  return (
    <Menu
      align="left"
      width="w-80"
      header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Severity</div>}
      trigger={({ toggle, open }) => (
        <button type="button" onClick={toggle} aria-label="Change severity" aria-expanded={open} className={menuTrigger}>
          <SeverityChip severity={severity} />
          <ChevronDown className="size-3 text-zinc-500" />
        </button>
      )}
      items={INCIDENT_SEVERITIES.map((s) => ({
        label: (
          <span className="flex items-center gap-2" title={SEVERITY_META[s].description}>
            <SeverityChip severity={s} className="w-14 justify-center" title="" />
            <span className="truncate text-zinc-400">{SEVERITY_META[s].description.split(': ').pop()}</span>
          </span>
        ),
        icon: s === severity ? <Check className="text-accent-300" /> : <span className="size-3.5 shrink-0" />,
        onClick: () => s !== severity && onChange(s),
      }))}
    />
  );
}

function StateMenu({ state, canEdit, onChange }: { state: IncidentState; canEdit: boolean; onChange: (s: IncidentState) => void }) {
  if (!canEdit) return <StateBadge state={state} />;
  return (
    <Menu
      align="left"
      width="w-80"
      header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">State</div>}
      trigger={({ toggle, open }) => (
        <button type="button" onClick={toggle} aria-label="Change state" aria-expanded={open} className={menuTrigger}>
          <StateBadge state={state} />
          <ChevronDown className="size-3 text-zinc-500" />
        </button>
      )}
      items={INCIDENT_STATES.map((s) => ({
        label: (
          <span className="flex items-center gap-2" title={STATE_META[s].description}>
            <StateBadge state={s} className="w-[4.75rem]" />
            <span className="truncate text-zinc-400">{STATE_META[s].description}</span>
          </span>
        ),
        icon: s === state ? <Check className="text-accent-300" /> : <span className="size-3.5 shrink-0" />,
        onClick: () => onChange(s),
      }))}
    />
  );
}

function CommanderControl({ incident: i, canEdit, onChange }: { incident: IncidentDetail; canEdit: boolean; onChange: (id: string | null) => void }) {
  const body = (
    <>
      <Crown className="size-3.5 text-amber-400/80" />
      {i.commander ? <span className="text-zinc-300">{i.commander.name}</span> : <span className="text-amber-300/90">No commander</span>}
    </>
  );
  if (!canEdit) return <span className="inline-flex items-center gap-1.5" title="Incident commander">{body}</span>;
  return (
    <UserPicker
      title="Incident commander"
      value={i.commander?.id}
      noneLabel="Unassign commander"
      onChange={onChange}
      trigger={({ toggle, open }) => (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          title="Incident commander"
          className="inline-flex cursor-pointer items-center gap-1.5 rounded transition-colors hover:text-zinc-200"
        >
          {body}
          <ChevronDown className="size-3" />
        </button>
      )}
    />
  );
}

/** Status the public page ends up with after moving to `target` (mirrors transitionState on the server). */
function publicStatusAfter(i: IncidentDetail, target: IncidentState): IncidentStatus {
  if (target === 'resolved') return 'resolved';
  if (i.state === 'resolved') return target === 'stable' ? 'monitoring' : 'investigating';
  return target === 'stable' ? 'monitoring' : i.status;
}

function StateChangeModal({ incident: i, target, onClose }: { incident: IncidentDetail; target: IncidentState; onClose: () => void }) {
  const resolving = target === 'resolved';
  const reopening = i.state === 'resolved';
  const nextStatus = publicStatusAfter(i, target);
  // The server always posts a public update when the public status changes; when it doesn't, it's optional.
  const statusChanges = nextStatus !== i.status;
  const [postPublic, setPostPublic] = useState(statusChanges);
  const [message, setMessage] = useState(DEFAULT_PUBLIC_MESSAGES[nextStatus]);
  const [rootCause, setRootCause] = useState(i.rootCause);
  const askImpactEnd = resolving && i.customerImpact && !i.impactEndedAt;
  const [impactEnd, setImpactEnd] = useState(() => toLocalInput(new Date()));

  const done = (d: IncidentDetail) => toast.success(`${d.key} is now ${STATE_META[d.state].label.toLowerCase()}`);
  const onSuccess = (d: IncidentDetail) => {
    done(d);
    onClose();
  };
  const patch = useIncidentAction(i.key, (body: IncidentPatch) => incidentsApi.update(i.key, body), { onSuccess });
  const post = useIncidentAction(i.key, (body: { status: IncidentStatus; message: string }) => incidentsApi.postUpdate(i.key, body), { onSuccess });

  const submit = () => {
    const publicMessage = i.statusPage && postPublic ? message.trim() : '';
    // Becoming stable with a public "Monitoring" update is one status update (it moves the state too).
    if (target === 'stable' && !reopening && publicMessage && i.status !== 'monitoring') {
      post.mutate({ status: 'monitoring', message: publicMessage });
      return;
    }
    patch.mutate({
      state: target,
      ...(publicMessage ? { publicMessage } : {}),
      ...(resolving && rootCause !== i.rootCause ? { rootCause } : {}),
      ...(askImpactEnd && impactEnd ? { impactEndedAt: fromLocalInput(impactEnd) } : {}),
    });
  };

  const title = resolving ? `Resolve ${i.key}` : reopening ? `Reopen ${i.key}` : target === 'stable' ? `Mark ${i.key} stable` : `Make ${i.key} active again`;
  const pending = patch.isPending || post.isPending;
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={title}
      description={STATE_META[target].description}
      icon={resolving ? <CircleCheck /> : reopening ? <RotateCcw /> : <ShieldCheck />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={resolving ? 'success' : 'primary'} loading={pending} onClick={submit} data-autofocus>
            {resolving ? 'Resolve incident' : reopening ? 'Reopen incident' : target === 'stable' ? 'Mark stable' : 'Make active'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {resolving && (i.openTasks > 0 || i.responderCount > 0) && (
          <ul className="flex flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-xs text-zinc-400">
            {i.responderCount > 0 && <li>Open pages are closed, so nobody keeps getting escalated.</li>}
            {i.openTasks > 0 && <li>{pluralize(i.openTasks, 'task is', 'tasks are')} still open; they stay open on the incident.</li>}
          </ul>
        )}
        {resolving && (
          <Field label="Root cause" hint="Optional now. It seeds the postmortem; you can keep refining it later.">
            <MarkdownEditor value={rootCause} onChange={setRootCause} rows={4} placeholder="What caused the incident, and what fixed it?" onSubmit={submit} />
          </Field>
        )}
        {askImpactEnd && (
          <Field label="Customer impact ended" hint="Used for the impact duration in analytics and the postmortem.">
            <Input type="datetime-local" value={impactEnd} max={toLocalInput(new Date())} onChange={(e) => setImpactEnd(e.target.value)} />
          </Field>
        )}
        {i.statusPage ? (
          <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3">
            {statusChanges ? (
              <div className="flex items-center gap-2 text-[13px] text-zinc-300">
                <Globe className="size-4 text-zinc-500" />
                Public update on <span className="font-medium text-zinc-100">{i.statusPage.title}</span>
                <Badge tone="neutral">{STATUS_LABEL[nextStatus]}</Badge>
              </div>
            ) : (
              <Toggle
                checked={postPublic}
                onChange={setPostPublic}
                label={
                  <>
                    Post a public update on <span className="font-medium text-zinc-100">{i.statusPage.title}</span>
                  </>
                }
                description={target === 'stable' ? 'Tells customers a fix is in place (status Monitoring).' : `Posted with status ${STATUS_LABEL[i.status]}.`}
              />
            )}
            {(statusChanges || postPublic) && (
              <Textarea aria-label="Public update" rows={3} value={message} maxLength={10_000} onChange={(e) => setMessage(e.target.value)} />
            )}
          </div>
        ) : (
          !resolving && <p className="text-[13px] text-zinc-400">{STATE_META[target].description}.</p>
        )}
      </div>
    </Modal>
  );
}

function PostUpdateModal({ incident: i, onClose }: { incident: IncidentDetail; onClose: () => void }) {
  const [status, setStatus] = useState<IncidentStatus>(i.status === 'resolved' ? 'resolved' : i.status);
  const [message, setMessage] = useState('');
  const post = useIncidentAction(i.key, (body: { status: IncidentStatus; message: string }) => incidentsApi.postUpdate(i.key, body), {
    success: i.statusPage ? 'Public update posted' : 'Status update posted',
    onSuccess: onClose,
  });
  const submit = () => message.trim() && post.mutate({ status, message: message.trim() });
  const moves =
    status === 'resolved' && i.state !== 'resolved'
      ? 'This resolves the incident.'
      : status !== 'resolved' && i.state === 'resolved'
        ? 'This reopens the incident.'
        : status === 'monitoring' && i.state === 'active'
          ? 'This marks the incident stable.'
          : null;
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={i.statusPage ? 'Post a public update' : 'Post a status update'}
      description={
        i.statusPage ? (
          <>
            Published on <span className="text-zinc-300">{i.statusPage.title}</span> and added to the timeline.
          </>
        ) : (
          "Recorded on the timeline for stakeholders. Publish the incident on a status page (Overview tab) to share updates with customers."
        )
      }
      icon={<Megaphone />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={post.isPending} disabled={!message.trim()} onClick={submit}>
            Post update
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Status" hint={moves ?? undefined}>
          <SegmentedControl<IncidentStatus> value={status} onChange={setStatus} options={INCIDENT_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))} />
        </Field>
        <Field
          label="Message"
          aside={
            <button type="button" className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200" onClick={() => setMessage(DEFAULT_PUBLIC_MESSAGES[status])}>
              Use template
            </button>
          }
        >
          <Textarea
            data-autofocus
            rows={5}
            value={message}
            maxLength={10_000}
            placeholder={DEFAULT_PUBLIC_MESSAGES[status]}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
            }}
          />
        </Field>
        {i.updates.length > 0 && (
          <p className="text-xs text-zinc-500">
            Last update <RelativeTime value={i.updates[0]!.createdAt} /> ({STATUS_LABEL[i.updates[0]!.status]}).
          </p>
        )}
      </div>
    </Modal>
  );
}
