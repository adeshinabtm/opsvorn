import clsx from 'clsx';
import { ArrowRight, BellRing, Crown, Gauge, Lock, Megaphone, Pencil, Plus, Trash2, Users, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  BUILTIN_ROLES,
  INCIDENT_SEVERITIES,
  ruleMatches,
  SEVERITY_META,
  type IncidentRule,
  type IncidentRuleActions,
  type IncidentRuleMatch,
  type IncidentSeverity,
} from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Field, Input, MultiSelect, TagInput, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, usePolicies, useServices } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, useIncidentList, useIncidentSettings } from './api';
import { incidentHref, SEVERITY_OPTIONS, SeverityChip } from './common';
import { IncidentsHeader } from './Header';

const MAX_CUSTOM_ROLES = 20;

export default function Settings() {
  useDocumentTitle('Incident settings');
  const isAdmin = useCan('admin');
  const settings = useIncidentSettings();

  return (
    <>
      <IncidentsHeader description="Rules that notify channels and page teams automatically, and the roles responders take on." />
      {!isAdmin && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
          <Lock className="size-3.5 shrink-0" />
          Only admins can change incident settings.
        </div>
      )}
      {settings.isLoading ? (
        <LoadingState label="Loading incident settings" />
      ) : settings.error || !settings.data ? (
        <ErrorState error={settings.error} onRetry={() => settings.refetch()} />
      ) : (
        <div className="flex flex-col gap-5">
          <RulesSection rules={settings.data.rules} isAdmin={isAdmin} />
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <RolesSection custom={settings.data.roles.filter((r) => !r.builtin)} isAdmin={isAdmin} />
            <SeveritiesSection />
          </div>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ rules

function RulesSection({ rules, isAdmin }: { rules: IncidentRule[]; isAdmin: boolean }) {
  const [editing, setEditing] = useState<IncidentRule | 'new' | null>(null);
  return (
    <SectionCard
      title="Incident rules"
      icon={<Workflow />}
      description="When an incident is declared, or later changes to match, a rule notifies its channels and pages its escalation policies. Each rule fires once per incident."
      actions={
        isAdmin &&
        rules.length > 0 && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')} disabled={rules.length >= 50}>
            New rule
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      {rules.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {rules.map((r) => (
            <RuleRow key={r.id} rule={r} isAdmin={isAdmin} onEdit={() => setEditing(r)} />
          ))}
        </ul>
      ) : (
        <EmptyState
          compact
          icon={<Workflow />}
          title="No incident rules yet"
          description="For example: page the payments on-call and post in #payments-incidents whenever a SEV-1 or SEV-2 hits the checkout service."
          action={
            isAdmin && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                Create a rule
              </Button>
            )
          }
        />
      )}
      {editing && <RuleModal rule={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

function Chip({ children, mono, icon }: { children: ReactNode; mono?: boolean; icon?: ReactNode }) {
  return (
    <span
      className={clsx(
        'inline-flex h-5 max-w-56 items-center gap-1 truncate rounded bg-zinc-800/80 px-1.5 text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 ring-inset [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-zinc-500',
        mono && 'font-mono text-[10.5px]',
      )}
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

function RuleRow({ rule: r, isAdmin, onEdit }: { rule: IncidentRule; isAdmin: boolean; onEdit: () => void }) {
  const services = useServices();
  const channels = useChannels();
  const policies = usePolicies();
  const serviceName = (id: string) => services.data?.find((s) => s.id === id)?.name ?? 'Deleted service';
  const channel = (id: string) => channels.data?.find((c) => c.id === id);
  const policyName = (id: string) => policies.data?.find((p) => p.id === id)?.name ?? 'Deleted policy';
  const toggle = useAction((enabled: boolean) => incidentsApi.updateRule(r.id, { enabled }), {
    invalidate: INCIDENT_INVALIDATE,
    success: (_, enabled) => (enabled ? `Rule "${r.name}" enabled` : `Rule "${r.name}" disabled`),
  });
  const remove = useAction(() => incidentsApi.deleteRule(r.id), { invalidate: INCIDENT_INVALIDATE, success: 'Rule deleted' });
  const enabled = toggle.isPending && toggle.variables !== undefined ? toggle.variables : r.enabled;
  const m = r.match;
  const anything = !m.severities.length && !m.serviceIds.length && !m.tags.length;

  return (
    <li className={clsx('flex items-start gap-4 px-4 py-3.5', !enabled && 'opacity-60')}>
      <div className="pt-0.5">
        <Toggle size="sm" checked={enabled} disabled={!isAdmin} onChange={(v) => toggle.mutate(v)} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-zinc-100">{r.name}</span>
          {!enabled && <Badge tone="neutral">Disabled</Badge>}
        </div>
        <div className="mt-2 flex flex-col gap-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-11 shrink-0 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">When</span>
            {anything && <span className="text-zinc-400">any incident is declared</span>}
            {m.severities.length > 0 && (
              <span className="inline-flex flex-wrap items-center gap-1">
                {m.severities.map((s) => (
                  <SeverityChip key={s} severity={s} />
                ))}
              </span>
            )}
            {m.serviceIds.length > 0 && (
              <>
                {m.severities.length > 0 && <span className="text-zinc-600">on</span>}
                {m.serviceIds.map((id) => (
                  <Chip key={id}>{serviceName(id)}</Chip>
                ))}
              </>
            )}
            {m.tags.length > 0 && (
              <>
                {(m.severities.length > 0 || m.serviceIds.length > 0) && <span className="text-zinc-600">tagged</span>}
                {m.tags.map((t) => (
                  <Chip key={t} mono>
                    {t}
                  </Chip>
                ))}
              </>
            )}
            {m.includePrivate && (
              <Chip icon={<Lock />}>incl. private</Chip>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-11 shrink-0 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Then</span>
            {r.actions.pagePolicyIds.map((id) => (
              <Chip key={id} icon={<BellRing />}>
                page {policyName(id)}
              </Chip>
            ))}
            {r.actions.channelIds.map((id) => {
              const c = channel(id);
              return (
                <Chip key={id} icon={<Megaphone />}>
                  {c ? `${c.name} (${c.type})` : 'Deleted channel'}
                </Chip>
              );
            })}
            {r.actions.notifyStateChanges && r.actions.channelIds.length > 0 && <span className="text-zinc-500">and post state changes</span>}
          </div>
        </div>
      </div>
      {isAdmin && (
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton label={`Edit ${r.name}`} onClick={onEdit}>
            <Pencil />
          </IconButton>
          <IconButton
            label={`Delete ${r.name}`}
            disabled={remove.isPending}
            onClick={async () => {
              if (await confirmDialog({ title: `Delete the rule "${r.name}"?`, message: 'Incidents it already fired for keep their pages and messages.', confirmLabel: 'Delete rule', danger: true }))
                remove.mutate();
            }}
          >
            <Trash2 />
          </IconButton>
        </div>
      )}
    </li>
  );
}

function RuleModal({ rule, onClose }: { rule: IncidentRule | null; onClose: () => void }) {
  const services = useServices();
  const channels = useChannels();
  const policies = usePolicies();
  const [name, setName] = useState(rule?.name ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [match, setMatch] = useState<IncidentRuleMatch>(rule?.match ?? { severities: [], serviceIds: [], tags: [], includePrivate: false });
  const [actions, setActions] = useState<IncidentRuleActions>(rule?.actions ?? { channelIds: [], pagePolicyIds: [], notifyStateChanges: true });
  const patchMatch = (p: Partial<IncidentRuleMatch>) => setMatch((m) => ({ ...m, ...p }));
  const patchActions = (p: Partial<IncidentRuleActions>) => setActions((a) => ({ ...a, ...p }));

  const recent = useIncidentList({ sort: 'newest', limit: 100 });
  const preview = useMemo(() => {
    const list = recent.data ?? [];
    const probe: IncidentRule = { id: '', name, enabled: true, match, actions };
    const hits = list.filter((i) => ruleMatches(probe, { severity: i.severity, serviceIds: i.serviceIds, tags: i.tags, private: i.private }));
    return { total: list.length, hits };
  }, [recent.data, name, match, actions]);

  const noAction = !actions.channelIds.length && !actions.pagePolicyIds.length;
  const save = useAction(
    () => {
      const body = { name: name.trim(), enabled, match, actions };
      return rule ? incidentsApi.updateRule(rule.id, body) : incidentsApi.createRule(body);
    },
    { invalidate: INCIDENT_INVALIDATE, success: rule ? 'Rule saved' : 'Rule created', onSuccess: onClose },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Workflow />}
      title={rule ? `Edit rule` : 'New incident rule'}
      description="Rules run when an incident is declared and whenever its severity, services, tags or visibility change. Resolved incidents never fire rules."
      footer={
        <>
          <Toggle size="sm" checked={enabled} onChange={setEnabled} label="Enabled" className="mr-auto" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!name.trim() || noAction} onClick={() => save.mutate()}>
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <Field label="Name" htmlFor="rule-name" required>
          <Input id="rule-name" autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Page payments on-call for SEV-1/2 checkout incidents" />
        </Field>

        <fieldset className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3.5">
          <legend className="px-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">When an incident matches</legend>
          <Field label="Severity" hint="Any of these. Leave empty for every severity.">
            <MultiSelect options={SEVERITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} value={match.severities} onChange={(v) => patchMatch({ severities: v as IncidentSeverity[] })} placeholder="Any severity" />
          </Field>
          <Field label="Services" hint="Any of these services is affected. Leave empty for every service.">
            <MultiSelect
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
              value={match.serviceIds}
              onChange={(v) => patchMatch({ serviceIds: v.slice(0, 50) })}
              placeholder="Any service"
              emptyText="No services yet"
            />
          </Field>
          <Field label="Tags" hint={<>Any of these tags. Use <code className="font-mono">team:*</code> to match every value of a key.</>}>
            <TagInput value={match.tags} onChange={(v) => patchMatch({ tags: v })} placeholder="team:payments" max={20} />
          </Field>
          <Toggle
            size="sm"
            checked={match.includePrivate}
            onChange={(v) => patchMatch({ includePrivate: v })}
            label="Include private incidents"
            description="Off by default so private incidents never leak into shared channels."
          />
        </fieldset>

        <fieldset className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3.5">
          <legend className="px-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Then</legend>
          <Field label="Page escalation policies" hint="Goes through the alert pipeline: on-call schedules, escalation and acknowledgements all apply.">
            <MultiSelect
              options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name, hint: p.services.map((s) => s.name).join(', ') || undefined }))}
              value={actions.pagePolicyIds}
              onChange={(v) => patchActions({ pagePolicyIds: v.slice(0, 10) })}
              placeholder="Don't page anyone"
              emptyText="No escalation policies yet"
            />
          </Field>
          <Field label="Notify channels">
            <MultiSelect
              options={(channels.data ?? []).filter((c) => c.enabled || actions.channelIds.includes(c.id)).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
              value={actions.channelIds}
              onChange={(v) => patchActions({ channelIds: v.slice(0, 20) })}
              placeholder="Don't notify channels"
              emptyText="No notification channels yet"
            />
          </Field>
          <Toggle
            size="sm"
            checked={actions.notifyStateChanges}
            disabled={!actions.channelIds.length}
            onChange={(v) => patchActions({ notifyStateChanges: v })}
            label="Post state and severity changes"
            description="Keeps the channels updated until the incident is resolved."
          />
          {noAction && <p className="text-xs text-amber-300/90">Choose at least one escalation policy to page or channel to notify.</p>}
        </fieldset>

        <div className="rounded-lg bg-zinc-900/70 px-3.5 py-3 text-xs ring-1 ring-zinc-800">
          {recent.isLoading ? (
            <span className="text-zinc-500">Checking recent incidents…</span>
          ) : preview.total === 0 ? (
            <span className="text-zinc-500">No incidents yet to test the rule against.</span>
          ) : (
            <>
              <p className="text-zinc-300">
                Would have matched <span className="font-semibold text-zinc-100">{preview.hits.length}</span> of the last {pluralize(preview.total, 'incident')}.
              </p>
              {preview.hits.length > 0 && (
                <ul className="mt-2 flex flex-col gap-1">
                  {preview.hits.slice(0, 4).map((i) => (
                    <li key={i.id} className="flex min-w-0 items-center gap-2">
                      <SeverityChip severity={i.severity} />
                      <Link to={incidentHref(i)} className="shrink-0 font-mono text-[11px] text-zinc-500 hover:text-zinc-300" onClick={onClose}>
                        {i.key}
                      </Link>
                      <span className="truncate text-zinc-400">{i.title}</span>
                    </li>
                  ))}
                  {preview.hits.length > 4 && <li className="text-zinc-500">and {preview.hits.length - 4} more</li>}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ roles

interface RoleDraft {
  key?: string;
  name: string;
  description: string;
}

const toDrafts = (roles: RoleDraft[]): RoleDraft[] => roles.map((r) => ({ key: r.key, name: r.name, description: r.description }));

function RolesSection({ custom, isAdmin }: { custom: RoleDraft[]; isAdmin: boolean }) {
  const savedJson = JSON.stringify(toDrafts(custom));
  const saved = useMemo<RoleDraft[]>(() => JSON.parse(savedJson), [savedJson]);
  const [draft, setDraft] = useState<RoleDraft[]>(saved);
  const dirty = JSON.stringify(draft) !== savedJson;
  // Pick up changes saved elsewhere unless there are local edits.
  useEffect(() => {
    if (!dirty) setDraft(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);

  const names = draft.map((r) => r.name.trim().toLowerCase());
  const reserved = new Set(['commander', 'incident commander', ...BUILTIN_ROLES.map((r) => r.name.toLowerCase())]);
  const problem = draft.some((r) => !r.name.trim())
    ? 'Every role needs a name.'
    : names.some((n, idx) => names.indexOf(n) !== idx)
      ? 'Role names must be unique.'
      : names.some((n) => reserved.has(n))
        ? 'That name is taken by a built-in role.'
        : null;

  const save = useAction(() => incidentsApi.saveRoles(draft.map((r) => ({ key: r.key, name: r.name.trim(), description: r.description.trim() }))), {
    invalidate: INCIDENT_INVALIDATE,
    success: 'Roles saved',
    // New roles come back with their generated keys.
    onSuccess: (res) => setDraft(toDrafts(res.roles.filter((r) => !r.builtin))),
  });
  const update = (idx: number, p: Partial<RoleDraft>) => setDraft((d) => d.map((r, i) => (i === idx ? { ...r, ...p } : r)));

  return (
    <SectionCard
      title="Roles"
      icon={<Users />}
      description="Assigned on each incident from its overview. Custom roles show up next to the built-in ones."
      bodyClassName="p-0"
      actions={
        isAdmin &&
        dirty && (
          <>
            <Button size="sm" variant="ghost" onClick={() => setDraft(saved)}>
              Discard
            </Button>
            <Button size="sm" variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={() => save.mutate()}>
              Save roles
            </Button>
          </>
        )
      }
    >
      <ul className="divide-y divide-zinc-800/60">
        <RoleLine icon={<Crown />} name="Incident commander" description="Leads the response, makes the calls and owns communication until the incident is resolved." builtin />
        {BUILTIN_ROLES.map((r) => (
          <RoleLine key={r.key} name={r.name} description={r.description} builtin />
        ))}
        {draft.map((r, idx) =>
          isAdmin ? (
            <li key={r.key ?? `new-${idx}`} className="flex items-start gap-2 px-4 py-2.5">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                <Input inputSize="sm" value={r.name} maxLength={60} placeholder="Role name, e.g. Scribe" aria-label="Role name" onChange={(e) => update(idx, { name: e.target.value })} />
                <Input
                  inputSize="sm"
                  value={r.description}
                  maxLength={300}
                  placeholder="What they do"
                  aria-label="Role description"
                  onChange={(e) => update(idx, { description: e.target.value })}
                />
              </div>
              <IconButton label={`Remove ${r.name || 'role'}`} size="sm" className="mt-0.5" onClick={() => setDraft((d) => d.filter((_, i) => i !== idx))}>
                <X />
              </IconButton>
            </li>
          ) : (
            <RoleLine key={r.key ?? idx} name={r.name} description={r.description} />
          ),
        )}
      </ul>
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800/70 px-4 py-2.5">
          <Button
            size="sm"
            variant="ghost"
            icon={<Plus />}
            disabled={draft.length >= MAX_CUSTOM_ROLES}
            onClick={() => setDraft((d) => [...d, { name: '', description: '' }])}
          >
            Add role
          </Button>
          {problem && dirty && <span className="text-xs text-amber-300/90">{problem}</span>}
          {draft.length >= MAX_CUSTOM_ROLES && <span className="text-xs text-zinc-500">Up to {MAX_CUSTOM_ROLES} custom roles.</span>}
        </div>
      )}
    </SectionCard>
  );
}

function RoleLine({ name, description, builtin, icon }: { name: string; description: string; builtin?: boolean; icon?: ReactNode }) {
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <span className="mt-0.5 text-zinc-500 [&_svg]:size-3.5">{icon ?? <ArrowRight />}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-medium text-zinc-100">{name}</span>
          {builtin && <Badge tone="slate">Built-in</Badge>}
        </div>
        {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
      </div>
    </li>
  );
}

// ------------------------------------------------------------------ severities

function SeveritiesSection() {
  return (
    <SectionCard title="Severity levels" icon={<Gauge />} description="Fixed levels, so analytics stay comparable over time." bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/60">
        {INCIDENT_SEVERITIES.map((s) => (
          <li key={s} className="flex items-start gap-3 px-4 py-2.5">
            <SeverityChip severity={s} className="mt-0.5 shrink-0" />
            <SeverityDescription text={SEVERITY_META[s].description} />
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function SeverityDescription({ text }: { text: string }) {
  const at = text.indexOf(':');
  if (at < 0) return <p className="text-xs leading-relaxed text-zinc-400">{text}</p>;
  return (
    <p className="text-xs leading-relaxed text-zinc-400">
      <span className="font-medium text-zinc-200">{text.slice(0, at)}</span>
      {text.slice(at)}
    </p>
  );
}
