import { clsx } from 'clsx';
import { BellRing, BookOpen, Code2, ExternalLink, FileText, Hash, Link2, Mail, Pencil, Plus, Trash2, UsersRound, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { SERVICE_TIERS, type ServiceContact, type ServiceDefinition, type ServiceDefinitionInput, type ServiceLink, type ServiceTier } from '@shared/insights';
import { SectionCard } from '../../components/data';
import { Field, FormGrid, Input, Select, TagInput, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, Card, CardHeader, Spinner, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useServices } from '../../lib/hooks';
import { servicePath, ServiceSwatch } from '../apm/util';
import { insightsApi, useOwnershipSummaries, usePageOwner, useSaveDefinition, useServiceOwnership } from './api';

export const TIER_META: Record<ServiceTier, { label: string; tone: BadgeTone }> = {
  critical: { label: 'Tier critical', tone: 'rose' },
  high: { label: 'Tier high', tone: 'orange' },
  medium: { label: 'Tier medium', tone: 'amber' },
  low: { label: 'Tier low', tone: 'slate' },
};

export function TierBadge({ tier, className }: { tier: ServiceTier | null | undefined; className?: string }) {
  if (!tier) return null;
  const meta = TIER_META[tier];
  return (
    <Badge tone={meta.tone} className={className}>
      {meta.label}
    </Badge>
  );
}

const LINK_ICONS: Record<string, typeof Link2> = { runbook: BookOpen, repo: Code2, doc: FileText, dashboard: Link2 };

/** Runbook, repository, docs and other links, once per URL (a named link wins over the generic name). */
function linkList(def: ServiceDefinition): ServiceLink[] {
  const named = new Map(def.links.map((l) => [l.url, l]));
  const out: ServiceLink[] = [];
  const add = (l: ServiceLink) => {
    if (!out.some((x) => x.url === l.url)) out.push(named.get(l.url) ?? l);
  };
  if (def.runbookUrl) add({ name: 'Runbook', url: def.runbookUrl, type: 'runbook' });
  if (def.repoUrl) add({ name: 'Repository', url: def.repoUrl, type: 'repo' });
  if (def.docsUrl) add({ name: 'Docs', url: def.docsUrl, type: 'doc' });
  for (const l of def.links) add(l);
  return out;
}

interface ContactChip {
  key: string;
  label: string;
  href: string | null;
  icon: typeof Link2;
}

const isUrl = (s: string) => /^https?:\/\//i.test(s);
const channelName = (url: string) => url.replace(/\/+$/, '').split('/').pop() ?? url;

/** Chat channel and contacts, once each: a Slack contact repeating the channel is not shown twice. */
function contactList(def: ServiceDefinition): ContactChip[] {
  const out: ContactChip[] = [];
  const add = (value: string, chip: Omit<ContactChip, 'key'>) => {
    if (!out.some((x) => x.key === value)) out.push({ ...chip, key: value });
  };
  const chatLabel = (value: string, name?: string) => (name ?? (isUrl(value) ? channelName(value) : value)).replace(/^#/, '');
  if (def.chatChannel) {
    const ch = def.chatChannel;
    add(ch, { icon: Hash, href: isUrl(ch) ? ch : null, label: chatLabel(ch, def.contacts.find((c) => c.contact === ch)?.name) });
  }
  for (const c of def.contacts) {
    const email = c.type === 'email' || /^[^@\s/]+@[^@\s/]+$/.test(c.contact);
    const chat = c.type === 'slack' || c.type === 'microsoft-teams';
    add(c.contact, {
      icon: email ? Mail : chat ? Hash : ExternalLink,
      href: email ? `mailto:${c.contact}` : isUrl(c.contact) ? c.contact : null,
      label: chat ? chatLabel(c.contact, c.name) : c.name ? `${c.name}: ${c.contact}` : c.contact,
    });
  }
  return out;
}

function ContactChips({ def, compact, channelOnly }: { def: ServiceDefinition; compact?: boolean; channelOnly?: boolean }) {
  const chips = contactList(def).filter((c) => !channelOnly || c.key === def.chatChannel);
  return (
    <>
      {chips.map((c) => {
        const Icon = c.icon;
        const cls = compact
          ? 'inline-flex max-w-56 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-zinc-400'
          : 'inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs text-zinc-300';
        const body = (
          <>
            <Icon className={clsx('size-3.5 shrink-0', !compact && 'text-zinc-500')} />
            <span className="truncate">{c.label}</span>
          </>
        );
        return c.href ? (
          <a
            key={c.key}
            href={c.href}
            title={c.href.replace(/^mailto:/, '')}
            target={c.href.startsWith('mailto:') ? undefined : '_blank'}
            rel="noreferrer noopener"
            className={clsx(cls, 'transition-colors hover:text-zinc-100', compact ? 'hover:bg-zinc-800' : 'hover:border-zinc-700')}
          >
            {body}
          </a>
        ) : (
          <span key={c.key} className={cls}>
            {body}
          </span>
        );
      })}
    </>
  );
}

/**
 * Who owns a telemetry service: team, tier, who is on call right now for its on-call service,
 * runbook and repo links, with "Page owner" (unless `pageable` is false because the page has its
 * own) and an editor for the service definition.
 */
export function OwnershipCard({ service, className, compact, pageable = true }: { service: string; className?: string; compact?: boolean; pageable?: boolean }) {
  const ownership = useServiceOwnership(service);
  const canEdit = useCan('responder');
  const canPage = useCan('responder') && pageable;
  const [editing, setEditing] = useState(false);
  const [paging, setPaging] = useState(false);
  const def = ownership.data?.definition ?? null;
  const onCall = ownership.data?.onCall ?? null;

  return (
    <Card className={className}>
      <CardHeader
        icon={<UsersRound />}
        title="Ownership"
        description={def?.team ? undefined : 'Team, on-call and runbooks for this service'}
        actions={
          canEdit && def ? (
            <Button size="xs" variant="ghost" icon={<Pencil />} onClick={() => setEditing(true)}>
              Edit
            </Button>
          ) : undefined
        }
      />
      {ownership.isLoading ? (
        <div className="flex h-24 items-center justify-center">
          <Spinner className="size-4 text-zinc-500" />
        </div>
      ) : !def ? (
        <div className="px-4 py-4 text-xs leading-relaxed text-zinc-500">
          <p>
            No owner is defined for <span className="font-medium text-zinc-300">{service}</span>. Link it to a team and an on-call service so insights page the right
            people.
          </p>
          {canEdit && (
            <Button size="sm" variant="secondary" icon={<Plus />} className="mt-3" onClick={() => setEditing(true)}>
              Set owner
            </Button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3.5 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            {def.team ? <span className="font-semibold text-zinc-100">{def.team}</span> : <span className="text-zinc-500">No team</span>}
            <TierBadge tier={def.tier} />
            {def.lifecycle && <Badge tone="neutral">{def.lifecycle}</Badge>}
          </div>
          {def.description && !compact && <p className="text-xs leading-relaxed text-zinc-400">{def.description}</p>}

          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">On call now</div>
            {!def.oncallServiceId ? (
              <p className="text-xs text-zinc-500">No on-call service linked.</p>
            ) : onCall ? (
              <>
                {onCall.users.length ? (
                  <div className="flex flex-wrap gap-x-3 gap-y-1.5">
                    {onCall.users.map((u) => (
                      <span key={u.id} className="inline-flex items-center gap-1.5 text-zinc-200">
                        <Avatar name={u.name} size="xs" />
                        {u.name}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-amber-300/90">Nobody is on call in the first escalation step.</p>
                )}
                <div className="mt-1.5 text-xs text-zinc-500">
                  via{' '}
                  <Link to={`/services/${onCall.serviceId}`} className="text-zinc-300 hover:underline">
                    {onCall.serviceName}
                  </Link>
                  {onCall.policyName && <> · {onCall.policyName}</>}
                  {onCall.openAlerts > 0 && (
                    <>
                      {' · '}
                      <Link to={`/alerts?service=${onCall.serviceId}`} className="text-rose-300 hover:underline">
                        {onCall.openAlerts} open alert{onCall.openAlerts === 1 ? '' : 's'}
                      </Link>
                    </>
                  )}
                </div>
              </>
            ) : (
              <p className="text-xs text-zinc-500">The linked on-call service no longer exists.</p>
            )}
          </div>

          {(linkList(def).length > 0 || def.chatChannel || def.contacts.length > 0) && (
            <div className="flex flex-wrap gap-1.5">
              {linkList(def).map((l, i) => {
                const Icon = LINK_ICONS[l.type] ?? ExternalLink;
                return (
                  <a
                    key={`${l.url}${i}`}
                    href={l.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100"
                  >
                    <Icon className="size-3.5 text-zinc-500" />
                    {l.name}
                  </a>
                );
              })}
              <ContactChips def={def} />
            </div>
          )}

          {canPage && (
            <div className="flex items-center gap-2 pt-0.5">
              <Button size="sm" variant="secondary" icon={<BellRing />} disabled={!def.oncallServiceId} onClick={() => setPaging(true)}>
                Page owner
              </Button>
            </div>
          )}
        </div>
      )}
      <OwnershipDrawer open={editing} onClose={() => setEditing(false)} service={service} definition={def} />
      <PageOwnerModal open={paging} onClose={() => setPaging(false)} service={service} target={onCall?.serviceName ?? def?.oncallServiceName ?? null} />
    </Card>
  );
}

/**
 * One-line ownership summary for page headers (APM service page): team and tier, who is on call,
 * runbook / repo / chat links, "Page owner" and "Edit".
 */
export function OwnershipStrip({ service, className }: { service: string; className?: string }) {
  const ownership = useServiceOwnership(service);
  const canEdit = useCan('responder');
  const canPage = useCan('responder');
  const [editing, setEditing] = useState(false);
  const [paging, setPaging] = useState(false);
  if (ownership.isLoading || ownership.error) return null;
  const def = ownership.data?.definition ?? null;
  const onCall = ownership.data?.onCall ?? null;
  if (!def && !canEdit) return null;
  const links = def ? linkList(def) : [];
  return (
    <Card className={clsx('flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-2.5 text-[13px]', className)}>
      <span className="flex min-w-0 items-center gap-2">
        <UsersRound className="size-4 shrink-0 text-zinc-500" />
        {def?.team ? (
          <span className="font-semibold text-zinc-100">{def.team}</span>
        ) : (
          <span className="text-zinc-500">{def ? 'No team' : 'No owner defined'}</span>
        )}
        <TierBadge tier={def?.tier} />
      </span>
      {def && (
        <span className="flex min-w-0 items-center gap-2 text-xs text-zinc-500">
          <span className="text-[11px] font-medium tracking-wide uppercase">On call</span>
          {!def.oncallServiceId ? (
            <span>not linked</span>
          ) : !onCall ? (
            <span>missing on-call service</span>
          ) : (
            <>
              {onCall.users.length ? (
                onCall.users.slice(0, 3).map((u) => (
                  <span key={u.id} className="inline-flex items-center gap-1.5 text-[13px] text-zinc-200">
                    <Avatar name={u.name} size="xs" />
                    {u.name}
                  </span>
                ))
              ) : (
                <span className="text-amber-300/90">nobody</span>
              )}
              <span>
                via{' '}
                <Link to={`/services/${onCall.serviceId}`} className="text-zinc-300 hover:underline">
                  {onCall.serviceName}
                </Link>
              </span>
              {onCall.openAlerts > 0 && (
                <Link to={`/alerts?service=${onCall.serviceId}`} className="text-rose-300 hover:underline">
                  {onCall.openAlerts} open alert{onCall.openAlerts === 1 ? '' : 's'}
                </Link>
              )}
            </>
          )}
        </span>
      )}
      {(links.length > 0 || def?.chatChannel) && (
        <span className="flex flex-wrap items-center gap-1.5">
          {links.slice(0, 4).map((l, i) => {
            const Icon = LINK_ICONS[l.type] ?? ExternalLink;
            return (
              <a
                key={`${l.url}${i}`}
                href={l.url}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Icon className="size-3.5" />
                {l.name}
              </a>
            );
          })}
          {def?.chatChannel && <ContactChips def={def} compact channelOnly />}
        </span>
      )}
      <span className="ml-auto flex items-center gap-1.5">
        {def && canPage && (
          <Button size="xs" variant="secondary" icon={<BellRing />} disabled={!def.oncallServiceId} onClick={() => setPaging(true)}>
            Page owner
          </Button>
        )}
        {canEdit && (
          <Button size="xs" variant="ghost" icon={def ? <Pencil /> : <Plus />} onClick={() => setEditing(true)}>
            {def ? 'Edit' : 'Set owner'}
          </Button>
        )}
      </span>
      <OwnershipDrawer open={editing} onClose={() => setEditing(false)} service={service} definition={def} />
      <PageOwnerModal open={paging} onClose={() => setPaging(false)} service={service} target={onCall?.serviceName ?? def?.oncallServiceName ?? null} />
    </Card>
  );
}

/** Page the on-call service owning a telemetry service (an alert on that on-call service). */
export function PageOwnerModal({
  open,
  onClose,
  service,
  target,
  defaultSummary,
}: {
  open: boolean;
  onClose: () => void;
  service: string;
  target: string | null;
  defaultSummary?: string;
}) {
  const fid = useId();
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [severity, setSeverity] = useState<'critical' | 'high' | 'warning' | 'info'>('high');
  useEffect(() => {
    if (open) {
      setSummary(defaultSummary ?? `Help needed with ${service}`);
      setDetails('');
      setSeverity('high');
    }
  }, [open, service, defaultSummary]);
  const page = usePageOwner(service, onClose);
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<BellRing />}
      title={`Page the owner of ${service}`}
      description={target ? `Opens an alert on ${target}; its escalation policy notifies whoever is on call.` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<BellRing />} loading={page.isPending} disabled={!summary.trim()} onClick={() => page.mutate({ summary: summary.trim(), details, severity })}>
            Page now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Summary" required htmlFor={`${fid}-summary`}>
          <Input id={`${fid}-summary`} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={500} />
        </Field>
        <Field label="Details" hint="Markdown is fine. A link back to this page is a good idea." htmlFor={`${fid}-details`}>
          <Textarea id={`${fid}-details`} rows={4} value={details} onChange={(e) => setDetails(e.target.value)} />
        </Field>
        <Field label="Severity" htmlFor={`${fid}-severity`}>
          <Select
            id={`${fid}-severity`}
            value={severity}
            onChange={(e) => setSeverity(e.target.value as typeof severity)}
            options={[
              { value: 'critical', label: 'Critical' },
              { value: 'high', label: 'High' },
              { value: 'warning', label: 'Warning' },
              { value: 'info', label: 'Info' },
            ]}
          />
        </Field>
      </div>
    </Modal>
  );
}

interface DraftLink extends ServiceLink {
  key: number;
}
interface DraftContact extends ServiceContact {
  key: number;
}

let seq = 0;
const nextKey = () => ++seq;

function emptyDraft(def: ServiceDefinition | null) {
  return {
    displayName: def?.displayName ?? '',
    description: def?.description ?? '',
    team: def?.team ?? '',
    tier: (def?.tier ?? '') as ServiceTier | '',
    lifecycle: def?.lifecycle ?? '',
    oncallServiceId: def?.oncallServiceId ?? '',
    runbookUrl: def?.runbookUrl ?? '',
    repoUrl: def?.repoUrl ?? '',
    docsUrl: def?.docsUrl ?? '',
    chatChannel: def?.chatChannel ?? '',
    links: (def?.links ?? []).map((l) => ({ ...l, key: nextKey() })) as DraftLink[],
    contacts: (def?.contacts ?? []).map((c) => ({ ...c, key: nextKey() })) as DraftContact[],
    tags: def?.tags ?? [],
  };
}

const URL_RE = /^https?:\/\/\S+$/i;

/** Edits (or creates) the service definition of a telemetry service. */
export function OwnershipDrawer({ open, onClose, service, definition }: { open: boolean; onClose: () => void; service: string; definition: ServiceDefinition | null }) {
  const fid = useId();
  const [d, setD] = useState(() => emptyDraft(definition));
  const services = useServices();
  useEffect(() => {
    if (open) setD(emptyDraft(definition));
  }, [open, definition]);
  const save = useSaveDefinition(service, onClose);
  const remove = useAction(() => insightsApi.deleteDefinition(service), { invalidate: ['service-ownership', 'service-definitions'], success: 'Ownership removed', onSuccess: onClose });
  const set = <K extends keyof typeof d>(k: K, v: (typeof d)[K]) => setD((prev) => ({ ...prev, [k]: v }));

  const badUrl = (v: string) => (v.trim() && !URL_RE.test(v.trim()) ? 'Must start with http:// or https://' : undefined);
  const errors = {
    runbookUrl: badUrl(d.runbookUrl),
    repoUrl: badUrl(d.repoUrl),
    docsUrl: badUrl(d.docsUrl),
    links: d.links.some((l) => !l.name.trim() || !URL_RE.test(l.url.trim())) ? 'Every link needs a name and an http(s) URL' : undefined,
  };
  const invalid = Object.values(errors).some(Boolean);

  const submit = () => {
    const body: ServiceDefinitionInput = {
      displayName: d.displayName.trim() || null,
      description: d.description.trim(),
      team: d.team.trim() || null,
      tier: d.tier || null,
      lifecycle: d.lifecycle.trim() || null,
      oncallServiceId: d.oncallServiceId || null,
      runbookUrl: d.runbookUrl.trim() || null,
      repoUrl: d.repoUrl.trim() || null,
      docsUrl: d.docsUrl.trim() || null,
      chatChannel: d.chatChannel.trim() || null,
      links: d.links.map(({ name, url, type }) => ({ name: name.trim(), url: url.trim(), type })),
      contacts: d.contacts.filter((c) => c.contact.trim()).map(({ type, contact, name }) => ({ type, contact: contact.trim(), ...(name?.trim() ? { name: name.trim() } : {}) })),
      tags: d.tags,
    };
    save.mutate(body);
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={definition ? `Ownership of ${service}` : `Set the owner of ${service}`}
      description="Used by insights to page the owning team, and shown on the service page and in the catalog."
      footer={
        <>
          {definition && (
            <Button
              variant="ghost"
              icon={<Trash2 />}
              className="mr-auto text-rose-300"
              loading={remove.isPending}
              onClick={async () => {
                if (await confirmDialog({ title: `Remove the ownership of ${service}?`, message: 'Insights for this service will no longer page an owner.', confirmLabel: 'Remove', danger: true }))
                  remove.mutate();
              }}
            >
              Remove
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={invalid} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <FormGrid>
          <Field label="Team" hint="The team that owns the service." htmlFor={`${fid}-team`}>
            <Input id={`${fid}-team`} value={d.team} onChange={(e) => set('team', e.target.value)} placeholder="payments" />
          </Field>
          <Field label="Tier" hint="Criticality; tier critical pages first." htmlFor={`${fid}-tier`}>
            <Select
              id={`${fid}-tier`}
              value={d.tier}
              onChange={(e) => set('tier', e.target.value as ServiceTier | '')}
              options={[{ value: '', label: 'Not set' }, ...SERVICE_TIERS.map((t) => ({ value: t, label: TIER_META[t].label }))]}
            />
          </Field>
        </FormGrid>
        <Field label="On-call service" hint="Paged by “Page owner” and by insight rules that target the owner." htmlFor={`${fid}-oncall`}>
          <Select
            id={`${fid}-oncall`}
            value={d.oncallServiceId}
            onChange={(e) => set('oncallServiceId', e.target.value)}
            options={[{ value: '', label: services.isLoading ? 'Loading…' : 'None' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
          />
        </Field>
        <FormGrid>
          <Field label="Display name" htmlFor={`${fid}-display`}>
            <Input id={`${fid}-display`} value={d.displayName} onChange={(e) => set('displayName', e.target.value)} placeholder={service} />
          </Field>
          <Field label="Lifecycle" htmlFor={`${fid}-lifecycle`}>
            <Input id={`${fid}-lifecycle`} value={d.lifecycle} onChange={(e) => set('lifecycle', e.target.value)} placeholder="production" list="opsvorn-lifecycles" />
            <datalist id="opsvorn-lifecycles">
              <option value="production" />
              <option value="beta" />
              <option value="experimental" />
              <option value="deprecated" />
            </datalist>
          </Field>
        </FormGrid>
        <Field label="Description" htmlFor={`${fid}-description`}>
          <Textarea id={`${fid}-description`} rows={3} value={d.description} onChange={(e) => set('description', e.target.value)} placeholder="What the service does" />
        </Field>
        <FormGrid>
          <Field label="Runbook URL" error={errors.runbookUrl} htmlFor={`${fid}-runbook`}>
            <Input id={`${fid}-runbook`} value={d.runbookUrl} onChange={(e) => set('runbookUrl', e.target.value)} placeholder="https://…" />
          </Field>
          <Field label="Repository URL" error={errors.repoUrl} htmlFor={`${fid}-repo`}>
            <Input id={`${fid}-repo`} value={d.repoUrl} onChange={(e) => set('repoUrl', e.target.value)} placeholder="https://github.com/acme/checkout" />
          </Field>
          <Field label="Docs URL" error={errors.docsUrl} htmlFor={`${fid}-docs`}>
            <Input id={`${fid}-docs`} value={d.docsUrl} onChange={(e) => set('docsUrl', e.target.value)} placeholder="https://…" />
          </Field>
          <Field label="Chat channel" htmlFor={`${fid}-chat`}>
            <Input id={`${fid}-chat`} value={d.chatChannel} onChange={(e) => set('chatChannel', e.target.value)} placeholder="#payments-oncall" />
          </Field>
        </FormGrid>

        <Field label="Other links" error={errors.links}>
          <div className="flex flex-col gap-2">
            {d.links.map((l, i) => (
              <div key={l.key} className="grid grid-cols-[1fr_2fr_auto_auto] items-center gap-2">
                <Input inputSize="sm" value={l.name} placeholder="Name" onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Input inputSize="sm" value={l.url} placeholder="https://…" onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} />
                <Select
                  inputSize="sm"
                  className="w-28"
                  value={l.type}
                  onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))}
                  options={['runbook', 'repo', 'doc', 'dashboard', 'other'].map((t) => ({ value: t, label: t }))}
                />
                <button type="button" aria-label="Remove link" className="cursor-pointer rounded p-1 text-zinc-500 hover:text-zinc-200" onClick={() => set('links', d.links.filter((_, j) => j !== i))}>
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs text-accent-300 hover:text-accent-200"
              onClick={() => set('links', [...d.links, { key: nextKey(), name: '', url: '', type: 'dashboard' }])}
            >
              <Plus className="size-3.5" />
              Add link
            </button>
          </div>
        </Field>

        <Field label="Contacts">
          <div className="flex flex-col gap-2">
            {d.contacts.map((c, i) => (
              <div key={c.key} className="grid grid-cols-[auto_1fr_1fr_auto] items-center gap-2">
                <Select
                  inputSize="sm"
                  className="w-32"
                  value={c.type}
                  onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))}
                  options={['email', 'slack', 'microsoft-teams', 'other'].map((t) => ({ value: t, label: t }))}
                />
                <Input inputSize="sm" value={c.contact} placeholder="payments@acme.dev" onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, contact: e.target.value } : x)))} />
                <Input inputSize="sm" value={c.name ?? ''} placeholder="Name (optional)" onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <button type="button" aria-label="Remove contact" className="cursor-pointer rounded p-1 text-zinc-500 hover:text-zinc-200" onClick={() => set('contacts', d.contacts.filter((_, j) => j !== i))}>
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs text-accent-300 hover:text-accent-200"
              onClick={() => set('contacts', [...d.contacts, { key: nextKey(), type: 'email', contact: '' }])}
            >
              <Plus className="size-3.5" />
              Add contact
            </button>
          </div>
        </Field>

        <Field label="Tags" hint="key:value tags, e.g. cost-center:retail.">
          <TagInput value={d.tags} onChange={(v) => set('tags', v)} />
        </Field>
      </div>
    </Drawer>
  );
}

/** Team and on-call cells for tables (catalog). */
export function OwnerCell({ team, tier, className }: { team: string | null | undefined; tier?: ServiceTier | null; className?: string }) {
  if (!team && !tier) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <span className={clsx('inline-flex min-w-0 items-center gap-1.5', className)}>
      {team && <span className="truncate text-zinc-300">{team}</span>}
      {tier && <span className={clsx('size-1.5 shrink-0 rounded-full', { critical: 'bg-rose-400', high: 'bg-orange-400', medium: 'bg-amber-300', low: 'bg-zinc-500' }[tier])} title={TIER_META[tier].label} />}
    </span>
  );
}

/** On-call service page: the telemetry services whose insights and "Page owner" route to it. */
export function OwnedTelemetryCard({ oncallServiceId }: { oncallServiceId: string }) {
  const owned = useOwnershipSummaries(oncallServiceId);
  const list = owned.data ?? [];
  return (
    <SectionCard
      title="Telemetry services"
      description={list.length ? `${list.length} owned · insights page this service` : undefined}
      bodyClassName={list.length ? '' : undefined}
    >
      {owned.isLoading ? (
        <div className="flex h-12 items-center justify-center">
          <Spinner className="size-4 text-zinc-500" />
        </div>
      ) : !list.length ? (
        <p className="text-xs leading-relaxed text-zinc-500">
          No APM service names this on-call service as its owner. Set it under Ownership on a service&apos;s APM page so its insights page whoever is on call here.
        </p>
      ) : (
        <ul className="max-h-80 divide-y divide-zinc-800/70 overflow-y-auto">
          {list.map((o) => (
            <li key={o.service}>
              <Link to={servicePath(o.service)} className="flex items-center gap-2.5 px-4 py-2 hover:bg-zinc-800/30">
                <ServiceSwatch service={o.service} />
                <span className="flex-1 truncate text-[13px] text-zinc-200">{o.service}</span>
                <OwnerCell team={o.team} tier={o.tier} className="max-w-[50%] text-xs" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
