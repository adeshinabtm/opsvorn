import clsx from 'clsx';
import { BellRing, ChevronRight, Flame, Globe, Lock, Megaphone, Siren, Activity } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  DEFAULT_PUBLIC_MESSAGES,
  INCIDENT_IMPACTS,
  INCIDENT_SEVERITIES,
  SEVERITY_META,
  type IncidentDetail,
  type IncidentImpact,
  type IncidentSeverity,
} from '@shared/incidents';
import { Field, Input, MultiSelect, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { IMPACT_META } from '../../components/status';
import { Button } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useChannels, usePolicies, useServices, useStatusPages, useUsers } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, type DeclareInput } from './api';
import { incidentHref, SeverityChip } from './common';

/** Collapsible group inside a form; shows a one-line summary while collapsed. */
export function Disclosure({
  icon,
  title,
  summary,
  open,
  onToggle,
  children,
  disabled,
}: {
  icon: ReactNode;
  title: ReactNode;
  summary?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className={clsx('rounded-lg border border-zinc-800 bg-zinc-900/40', disabled && 'opacity-60')}>
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left disabled:cursor-not-allowed"
      >
        <span className="flex text-zinc-500 [&_svg]:size-4">{icon}</span>
        <span className="text-[13px] font-medium text-zinc-200">{title}</span>
        {summary && <span className="min-w-0 truncate text-xs text-zinc-500">{summary}</span>}
        <ChevronRight className={clsx('ml-auto size-4 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />
      </button>
      {open && <div className="flex flex-col gap-4 border-t border-zinc-800 px-3 py-3">{children}</div>}
    </div>
  );
}

export interface DeclareModalProps {
  open: boolean;
  onClose: () => void;
  /** Declare from an alert: it's linked, and its summary, severity and service are suggested. */
  fromAlertId?: number;
  fromMonitorId?: string;
  /** Shown in the banner when declaring from an alert or monitor. */
  sourceLabel?: string;
  defaultTitle?: string;
  defaultSeverity?: IncidentSeverity;
  defaultServiceIds?: string[];
  defaultStatusPageId?: string;
  /** Defaults to opening the new incident. */
  onDeclared?: (incident: IncidentDetail) => void;
}

export function DeclareModal(props: DeclareModalProps) {
  // Remount on open so every declaration starts from the defaults.
  return props.open ? <DeclareForm {...props} /> : null;
}

function DeclareForm({
  open,
  onClose,
  fromAlertId,
  fromMonitorId,
  sourceLabel,
  defaultTitle,
  defaultSeverity,
  defaultServiceIds,
  defaultStatusPageId,
  onDeclared,
}: DeclareModalProps) {
  const me = useUser();
  const navigate = useNavigate();
  const services = useServices();
  const users = useUsers();
  const policies = usePolicies();
  const channels = useChannels();
  const pages = useStatusPages();

  const [title, setTitle] = useState(defaultTitle ?? '');
  const [severity, setSeverity] = useState<IncidentSeverity>(defaultSeverity ?? 'unknown');
  const [commanderId, setCommanderId] = useState(me.id);
  const [serviceIds, setServiceIds] = useState<string[]>(defaultServiceIds ?? []);
  const [summary, setSummary] = useState('');
  const [customerImpact, setCustomerImpact] = useState(false);
  const [impactScope, setImpactScope] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [isPrivate, setPrivate] = useState(false);

  const [section, setSection] = useState<'page' | 'notify' | 'status' | null>(defaultStatusPageId ? 'status' : null);
  const [policyIds, setPolicyIds] = useState<string[]>([]);
  const [userIds, setUserIds] = useState<string[]>([]);
  const [pageMessage, setPageMessage] = useState('');
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [statusPageId, setStatusPageId] = useState(defaultStatusPageId ?? '');
  const [componentIds, setComponentIds] = useState<string[]>([]);
  const [pickedImpact, setImpact] = useState<IncidentImpact | null>(null);
  // Follows the severity until someone decides otherwise.
  const impact: IncidentImpact = pickedImpact ?? (severity === 'SEV-1' ? 'critical' : severity === 'SEV-2' ? 'major' : 'minor');
  const [publicTitle, setPublicTitle] = useState('');
  const [publicMessage, setPublicMessage] = useState(DEFAULT_PUBLIC_MESSAGES.investigating);

  const page = pages.data?.find((p) => p.id === statusPageId);
  useEffect(() => setComponentIds((ids) => ids.filter((id) => page?.components.some((c) => c.id === id))), [statusPageId, page]);

  // A new service usually means its escalation policy should be paged; suggest it once.
  const suggestedPolicies = useMemo(() => {
    const list = services.data ?? [];
    return [...new Set(serviceIds.map((id) => list.find((s) => s.id === id)?.escalationPolicyId).filter(Boolean) as string[])];
  }, [serviceIds, services.data]);

  const fromSignal = fromAlertId !== undefined || fromMonitorId !== undefined;
  const canSubmit = Boolean(title.trim() || fromSignal);
  const publishing = Boolean(statusPageId) && !isPrivate;

  const declare = useAction(
    () => {
      const body: DeclareInput = {
        title: title.trim() || undefined,
        severity,
        summary: summary.trim() || undefined,
        customerImpact,
        impactScope: customerImpact && impactScope.trim() ? impactScope.trim() : undefined,
        serviceIds: serviceIds.length || !fromSignal ? serviceIds : undefined,
        tags,
        commanderId: commanderId || null,
        private: isPrivate,
        fromAlertId,
        fromMonitorId,
        page: policyIds.length || userIds.length ? { policyIds, userIds, message: pageMessage.trim() || undefined } : undefined,
        notifyChannelIds: channelIds.length ? channelIds : undefined,
      };
      if (publishing) {
        body.statusPageId = statusPageId;
        body.componentIds = componentIds;
        body.impact = impact;
        body.publicTitle = publicTitle.trim() || null;
        body.message = publicMessage.trim() || null;
      }
      return incidentsApi.declare(body);
    },
    {
      invalidate: [...INCIDENT_INVALIDATE, 'alerts', 'alert', 'monitor', 'monitors'],
      success: (i) => `${i.key} declared`,
      onSuccess: (i) => {
        onClose();
        if (onDeclared) onDeclared(i);
        else navigate(incidentHref(i));
      },
    },
  );

  const submit = () => {
    if (canSubmit && !declare.isPending) declare.mutate();
  };

  const userOptions = (users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }));
  const pageSummary = policyIds.length || userIds.length ? [policyIds.length && pluralize(policyIds.length, 'policy', 'policies'), userIds.length && pluralize(userIds.length, 'person', 'people')].filter(Boolean).join(', ') : 'Nobody paged yet';

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Flame />}
      title="Declare incident"
      description="Start a coordinated response: a timeline, a commander and, if you want, pages and a status page update."
      footer={
        <>
          <span className="mr-auto hidden text-xs text-zinc-500 sm:inline">
            {severity !== 'unknown' && <SeverityChip severity={severity} className="mr-1.5 align-middle" />}
            {policyIds.length + userIds.length > 0 && <span>will page {pageSummary}</span>}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<Flame />} onClick={submit} loading={declare.isPending} disabled={!canSubmit}>
            Declare incident
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {fromSignal && (
          <div className="flex items-start gap-2.5 rounded-lg border border-accent-500/25 bg-accent-500/8 px-3 py-2.5 text-[13px] text-zinc-300">
            {fromAlertId !== undefined ? <Siren className="mt-0.5 size-4 shrink-0 text-accent-300" /> : <Activity className="mt-0.5 size-4 shrink-0 text-accent-300" />}
            <div className="min-w-0">
              <div className="font-medium text-zinc-100">
                Declaring from {fromAlertId !== undefined ? `alert #${fromAlertId}` : 'a monitor'}
                {sourceLabel ? `: ${sourceLabel}` : ''}
              </div>
              <div className="text-xs text-zinc-400">It's linked to the incident, and its service is added. Its status changes show up on the timeline.</div>
            </div>
          </div>
        )}

        <Field label="Title" required={!fromSignal} htmlFor="declare-title" hint="What's broken, in plain words. You can change it later.">
          <Input
            id="declare-title"
            data-autofocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={300}
            placeholder={fromSignal ? 'Defaults to the alert or monitor' : 'Checkout is failing for card payments'}
          />
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Severity" htmlFor="declare-severity" hint={SEVERITY_META[severity].description}>
            <Select
              id="declare-severity"
              value={severity}
              onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}
              options={INCIDENT_SEVERITIES.map((s) => ({ value: s, label: s === 'unknown' ? 'Unknown (assess later)' : `${s} · ${SEVERITY_META[s].description.split(':')[0]}` }))}
            />
          </Field>
          <Field label="Incident commander" htmlFor="declare-commander" hint="Coordinates the response and makes the calls.">
            <Select id="declare-commander" value={commanderId} onChange={(e) => setCommanderId(e.target.value)} placeholder="No commander yet">
              {!users.data && <option value={me.id}>{me.name}</option>}
              {(users.data ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                  {u.id === me.id ? ' (you)' : ''}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label="Affected services" hint="Used for routing, rules and analytics.">
          <MultiSelect
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            value={serviceIds}
            onChange={setServiceIds}
            placeholder={fromSignal ? 'Defaults to the alert or monitor service' : 'Choose services…'}
            emptyText="No services yet"
          />
        </Field>

        <Field label="What's happening?" htmlFor="declare-summary" hint="What you know so far. Markdown supported.">
          <Textarea id="declare-summary" rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={50_000} placeholder="Card payments fail with 502s since 14:05; PayPal works." />
        </Field>

        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-3">
          <Toggle checked={customerImpact} onChange={setCustomerImpact} label="Customers are affected" description="Tracks the impact window and counts toward customer-impact analytics." />
          {customerImpact && (
            <Input value={impactScope} onChange={(e) => setImpactScope(e.target.value)} maxLength={5000} placeholder="Who or what is affected, e.g. EU customers paying by card" />
          )}
        </div>

        <Field label="Tags" hint="key:value pairs, e.g. team:payments or region:eu. Rules can match on them.">
          <TagInput value={tags} onChange={setTags} placeholder="team:payments" max={50} />
        </Field>

        <Disclosure
          icon={<BellRing />}
          title="Page responders"
          summary={pageSummary}
          open={section === 'page'}
          onToggle={() => {
            const opening = section !== 'page';
            setSection(opening ? 'page' : null);
            if (opening && !policyIds.length && suggestedPolicies.length) setPolicyIds(suggestedPolicies.slice(0, 10));
          }}
        >
          <Field label="Escalation policies" hint="Pages whoever is on call, then escalates until someone acknowledges.">
            <MultiSelect
              options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name, hint: p.services.map((s) => s.name).join(', ') || undefined }))}
              value={policyIds}
              onChange={(v) => setPolicyIds(v.slice(0, 10))}
              placeholder="Choose escalation policies…"
              emptyText="No escalation policies"
            />
          </Field>
          <Field label="People" hint="Pages these people directly through their contact methods.">
            <MultiSelect options={userOptions} value={userIds} onChange={(v) => setUserIds(v.slice(0, 25))} placeholder="Choose people…" />
          </Field>
          <Field label="Message" htmlFor="declare-page-message">
            <Input id="declare-page-message" value={pageMessage} onChange={(e) => setPageMessage(e.target.value)} maxLength={5000} placeholder="Join the war room: checkout is down" />
          </Field>
        </Disclosure>

        <Disclosure
          icon={<Megaphone />}
          title="Notify channels"
          summary={channelIds.length ? pluralize(channelIds.length, 'channel') : 'Incident rules may notify channels too'}
          open={section === 'notify'}
          onToggle={() => setSection(section === 'notify' ? null : 'notify')}
        >
          <Field label="Channels" hint="Posts the declaration (and later state changes) to these channels.">
            <MultiSelect
              options={(channels.data ?? []).filter((c) => c.enabled).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
              value={channelIds}
              onChange={(v) => setChannelIds(v.slice(0, 20))}
              placeholder="Choose channels…"
              emptyText="No notification channels"
            />
          </Field>
        </Disclosure>

        <Disclosure
          icon={<Globe />}
          title="Status page"
          summary={isPrivate ? "Private incidents can't be published" : page ? `Publish on ${page.title}` : 'Not published'}
          open={section === 'status' && !isPrivate}
          onToggle={() => setSection(section === 'status' ? null : 'status')}
          disabled={isPrivate}
        >
          <Field label="Publish on" htmlFor="declare-page">
            <Select
              id="declare-page"
              value={statusPageId}
              onChange={(e) => setStatusPageId(e.target.value)}
              placeholder="Don't publish"
              options={(pages.data ?? []).map((p) => ({ value: p.id, label: p.title }))}
            />
          </Field>
          {page && (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Affected components">
                  <MultiSelect
                    options={page.components.map((c) => ({ value: c.id, label: c.name }))}
                    value={componentIds}
                    onChange={setComponentIds}
                    placeholder="Whole page"
                    emptyText="This page has no components"
                  />
                </Field>
                <Field label="Impact" htmlFor="declare-impact">
                  <Select
                    id="declare-impact"
                    value={impact}
                    onChange={(e) => setImpact(e.target.value as IncidentImpact)}
                    options={INCIDENT_IMPACTS.map((i) => ({ value: i, label: IMPACT_META[i].label }))}
                  />
                </Field>
              </div>
              <Field label="Public title" htmlFor="declare-public-title" hint="What visitors see. Defaults to the incident title.">
                <Input id="declare-public-title" value={publicTitle} onChange={(e) => setPublicTitle(e.target.value)} maxLength={300} placeholder={title || 'Degraded checkout'} />
              </Field>
              <Field label="First update" htmlFor="declare-public-message">
                <Textarea id="declare-public-message" rows={2} value={publicMessage} onChange={(e) => setPublicMessage(e.target.value)} maxLength={10_000} />
              </Field>
            </>
          )}
        </Disclosure>

        <Toggle
          checked={isPrivate}
          onChange={(v) => {
            setPrivate(v);
            if (v && section === 'status') setSection(null);
          }}
          label={
            <span className="inline-flex items-center gap-1.5">
              <Lock className="size-3.5 text-zinc-500" /> Private incident
            </span>
          }
          description="Only admins, the commander, role holders, paged responders and task assignees can see it."
        />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
