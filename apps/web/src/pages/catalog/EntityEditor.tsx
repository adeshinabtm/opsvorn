import { clsx } from 'clsx';
import { GitBranch, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  ENTITY_KINDS,
  RELATION_LABELS,
  RELATION_TYPES,
  type EntityDetail,
  type EntityInput,
  type EntityKind,
  type RelationType,
} from '@shared/catalog';
import { SERVICE_TIERS, type ServiceContact, type ServiceLink, type ServiceTier } from '@shared/insights';
import { Field, FormGrid, Input, Select, TagInput, Textarea } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useServices } from '../../lib/hooks';
import { useCatalogRefs, useSaveEntity } from './api';
import { kindLabel } from './parts';

const TIER_LABELS: Record<ServiceTier, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const URL_RE = /^https?:\/\/\S+$/i;
const NAME_RE = /^[^\s/][^\n\r]{0,199}$/;

const TYPE_SUGGESTIONS: Record<EntityKind, string[]> = {
  service: ['web', 'grpc', 'worker', 'cron', 'frontend', 'gateway', 'library'],
  system: ['product', 'platform', 'domain'],
  api: ['openapi', 'grpc', 'graphql', 'asyncapi'],
  datastore: ['postgres', 'mysql', 'redis', 'mongodb', 'elasticsearch', 's3', 'dynamodb'],
  queue: ['kafka', 'rabbitmq', 'sqs', 'nats', 'pubsub'],
  team: ['team', 'squad', 'guild', 'department'],
};

let seq = 0;
const nextKey = () => ++seq;

interface DraftLink extends ServiceLink {
  key: number;
}
interface DraftContact extends ServiceContact {
  key: number;
}
interface DraftRelation {
  key: number;
  type: RelationType;
  target: string;
}

function draftOf(e: EntityDetail | null, kind: EntityKind, name: string) {
  return {
    kind: e?.kind ?? kind,
    name: e?.name ?? name,
    title: e?.title ?? '',
    description: e?.description ?? '',
    owner: e?.owner ?? '',
    tier: (e?.tier ?? '') as ServiceTier | '',
    lifecycle: e?.lifecycle ?? '',
    oncallServiceId: e && !e.oncallInferred ? (e.oncallServiceId ?? '') : '',
    system: e?.system ?? '',
    type: e?.type ?? '',
    languages: e?.languages ?? [],
    runbookUrl: e?.runbookUrl ?? '',
    repoUrl: e?.repoUrl ?? '',
    docsUrl: e?.docsUrl ?? '',
    chatChannel: e?.chatChannel ?? '',
    links: (e?.links ?? []).map((l) => ({ ...l, key: nextKey() })) as DraftLink[],
    contacts: (e?.contacts ?? []).map((c) => ({ ...c, key: nextKey() })) as DraftContact[],
    tags: e?.tags ?? [],
    relations: (e?.relations ?? []).map((r) => ({ ...r, key: nextKey() })) as DraftRelation[],
    spec: e && Object.keys(e.spec).length ? JSON.stringify(e.spec, null, 2) : '',
  };
}

type Draft = ReturnType<typeof draftOf>;

/** Creates an entity (entity null) or edits its definition. */
export function EntityEditor({
  open,
  onClose,
  entity,
  onSaved,
  defaultKind = 'service',
  defaultName = '',
}: {
  open: boolean;
  onClose: () => void;
  entity: EntityDetail | null;
  onSaved?: (e: EntityDetail) => void;
  defaultKind?: EntityKind;
  defaultName?: string;
}) {
  const fid = useId();
  const creating = !entity;
  const [d, setD] = useState<Draft>(() => draftOf(entity, defaultKind, defaultName));
  useEffect(() => {
    if (open) setD(draftOf(entity, defaultKind, defaultName));
    // Reset only when the drawer opens, so background refetches don't wipe edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((prev) => ({ ...prev, [k]: v }));

  const services = useServices();
  const refs = useCatalogRefs(open);
  const teams = useMemo(() => (refs.data ?? []).filter((r) => r.kind === 'team').map((r) => r.name), [refs.data]);
  const systems = useMemo(() => (refs.data ?? []).filter((r) => r.kind === 'system').map((r) => r.name), [refs.data]);
  const allRefs = useMemo(() => (refs.data ?? []).map((r) => r.ref), [refs.data]);

  const save = useSaveEntity(d.kind, d.name.trim(), {
    create: creating,
    onDone: (e) => {
      onClose();
      onSaved?.(e);
    },
  });

  const badUrl = (v: string) => (v.trim() && !URL_RE.test(v.trim()) ? 'Must start with http:// or https://' : undefined);
  let specError: string | undefined;
  if (d.spec.trim()) {
    try {
      const v: unknown = JSON.parse(d.spec);
      if (!v || typeof v !== 'object' || Array.isArray(v)) specError = 'Spec must be a JSON object';
    } catch (err) {
      specError = `Invalid JSON: ${(err as Error).message}`;
    }
  }
  const errors = {
    name: creating && d.name && !NAME_RE.test(d.name.trim()) ? 'Names cannot start with "/" or contain line breaks' : undefined,
    runbookUrl: badUrl(d.runbookUrl),
    repoUrl: badUrl(d.repoUrl),
    docsUrl: badUrl(d.docsUrl),
    links: d.links.some((l) => !l.name.trim() || !URL_RE.test(l.url.trim())) ? 'Every link needs a name and an http(s) URL' : undefined,
    relations: d.relations.some((r) => !r.target.trim()) ? 'Every relation needs a target' : undefined,
    spec: specError,
  };
  const invalid = Object.values(errors).some(Boolean) || (creating && !d.name.trim());

  const submit = () => {
    const body: EntityInput = {
      title: d.title.trim() || null,
      description: d.description.trim(),
      owner: d.owner.trim() || null,
      tier: d.tier || null,
      lifecycle: d.lifecycle.trim() || null,
      system: d.system.trim() || null,
      type: d.type.trim() || null,
      languages: d.languages,
      runbookUrl: d.runbookUrl.trim() || null,
      repoUrl: d.repoUrl.trim() || null,
      docsUrl: d.docsUrl.trim() || null,
      chatChannel: d.chatChannel.trim() || null,
      links: d.links.map(({ name, url, type }) => ({ name: name.trim(), url: url.trim(), type })),
      contacts: d.contacts.filter((c) => c.contact.trim()).map(({ type, contact, name }) => ({ type, contact: contact.trim(), ...(name?.trim() ? { name: name.trim() } : {}) })),
      tags: d.tags,
      relations: d.relations.map(({ type, target }) => ({ type, target: target.trim() })),
      spec: d.spec.trim() ? (JSON.parse(d.spec) as Record<string, unknown>) : {},
    };
    // An inferred on-call match stays inferred unless someone picks a service.
    if (creating || d.oncallServiceId || (entity && !entity.oncallInferred)) body.oncallServiceId = d.oncallServiceId || null;
    save.mutate(body);
  };

  const label = entity ? entity.title || entity.name : null;
  const showLanguages = d.kind === 'service' || d.kind === 'api';

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="lg"
      title={creating ? 'Add to the catalog' : `Edit ${label}`}
      description={
        creating
          ? 'Define a service, system, API, datastore, queue or team. Services that already send telemetry merge with what Opsvorn has seen.'
          : `${kindLabel(entity.kind)} ${entity.ref}. Changes apply right away and re-score the entity.`
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={invalid} onClick={submit}>
            {creating ? 'Add entity' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {entity?.git && (
          <div className="flex gap-2.5 rounded-lg border border-violet-500/25 bg-violet-500/5 px-3 py-2.5 text-xs leading-relaxed text-violet-200">
            <GitBranch className="mt-0.5 size-3.5 shrink-0" />
            <div>
              Defined in{' '}
              <a href={entity.git.url} target="_blank" rel="noreferrer" className="font-mono underline decoration-violet-400/40 underline-offset-2 hover:text-violet-100">
                {entity.git.repo}/{entity.git.path}
              </a>
              . Edits made here are kept until the same field changes in git; then you choose which value wins. Change the file to make it permanent.
            </div>
          </div>
        )}

        {creating && (
          <FormGrid>
            <Field label="Kind" htmlFor={`${fid}-kind`}>
              <Select id={`${fid}-kind`} value={d.kind} onChange={(e) => set('kind', e.target.value as EntityKind)} options={ENTITY_KINDS.map((k) => ({ value: k, label: kindLabel(k) }))} />
            </Field>
            <Field
              label="Name"
              required
              error={errors.name}
              hint={d.kind === 'service' ? 'As it appears in traces and logs (service.name), so telemetry merges in.' : 'Unique within its kind; used in refs like system:commerce.'}
              htmlFor={`${fid}-name`}
            >
              <Input id={`${fid}-name`} value={d.name} onChange={(e) => set('name', e.target.value)} placeholder={d.kind === 'team' ? 'payments' : d.kind === 'system' ? 'commerce' : 'checkout'} maxLength={200} autoFocus />
            </Field>
          </FormGrid>
        )}

        <FormGrid>
          <Field label="Title" hint="Display name; defaults to the name." htmlFor={`${fid}-title`}>
            <Input id={`${fid}-title`} value={d.title} onChange={(e) => set('title', e.target.value)} placeholder={d.name || 'Checkout'} maxLength={200} />
          </Field>
          {d.kind !== 'team' ? (
            <Field label="Owner" hint="The team that owns it." htmlFor={`${fid}-owner`}>
              <Input id={`${fid}-owner`} value={d.owner} onChange={(e) => set('owner', e.target.value)} placeholder="payments" list={`${fid}-teams`} maxLength={200} />
              <datalist id={`${fid}-teams`}>
                {teams.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
          ) : (
            <Field label="Parent team" hint="Optional; the group this team belongs to." htmlFor={`${fid}-owner`}>
              <Input id={`${fid}-owner`} value={d.owner} onChange={(e) => set('owner', e.target.value)} placeholder="engineering" list={`${fid}-teams`} maxLength={200} />
              <datalist id={`${fid}-teams`}>
                {teams.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
          )}
        </FormGrid>

        <Field label="Description" htmlFor={`${fid}-description`}>
          <Textarea id={`${fid}-description`} rows={3} value={d.description} onChange={(e) => set('description', e.target.value)} placeholder="What it does and who relies on it" maxLength={5000} />
        </Field>

        <FormGrid cols={3}>
          <Field label="Tier" htmlFor={`${fid}-tier`}>
            <Select
              id={`${fid}-tier`}
              value={d.tier}
              onChange={(e) => set('tier', e.target.value as ServiceTier | '')}
              options={[{ value: '', label: 'Not set' }, ...SERVICE_TIERS.map((t) => ({ value: t, label: TIER_LABELS[t] }))]}
            />
          </Field>
          <Field label="Lifecycle" htmlFor={`${fid}-lifecycle`}>
            <Input id={`${fid}-lifecycle`} value={d.lifecycle} onChange={(e) => set('lifecycle', e.target.value)} placeholder="production" list={`${fid}-lifecycles`} maxLength={100} />
            <datalist id={`${fid}-lifecycles`}>
              {['production', 'beta', 'experimental', 'deprecated'].map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </Field>
          <Field label="Type" htmlFor={`${fid}-type`}>
            <Input id={`${fid}-type`} value={d.type} onChange={(e) => set('type', e.target.value)} placeholder={TYPE_SUGGESTIONS[d.kind][0]} list={`${fid}-types`} maxLength={100} />
            <datalist id={`${fid}-types`}>
              {TYPE_SUGGESTIONS[d.kind].map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </Field>
        </FormGrid>

        <FormGrid>
          {d.kind !== 'system' && d.kind !== 'team' && (
            <Field label="System" hint="The product or platform it belongs to." htmlFor={`${fid}-system`}>
              <Input id={`${fid}-system`} value={d.system} onChange={(e) => set('system', e.target.value)} placeholder="commerce" list={`${fid}-systems`} maxLength={200} />
              <datalist id={`${fid}-systems`}>
                {systems.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
          )}
          <Field
            label="On-call service"
            hint={entity?.oncallInferred && !d.oncallServiceId ? `Matched by name to ${entity.oncallServiceName}; pick one to set it explicitly.` : 'Paged by “Page owner” and by insights.'}
            htmlFor={`${fid}-oncall`}
          >
            <Select
              id={`${fid}-oncall`}
              value={d.oncallServiceId}
              onChange={(e) => set('oncallServiceId', e.target.value)}
              options={[
                { value: '', label: services.isLoading ? 'Loading…' : entity?.oncallInferred ? `Automatic (${entity.oncallServiceName})` : 'None' },
                ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name })),
              ]}
            />
          </Field>
          {showLanguages && (
            <Field label="Languages" hint="e.g. go, typescript, java.">
              <TagInput value={d.languages} onChange={(v) => set('languages', v.map((x) => x.toLowerCase()))} placeholder="Add language…" suggestions={['go', 'java', 'typescript', 'python', 'ruby', 'rust', 'kotlin', 'csharp', 'php', 'elixir']} max={20} />
            </Field>
          )}
        </FormGrid>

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
            <Input id={`${fid}-chat`} value={d.chatChannel} onChange={(e) => set('chatChannel', e.target.value)} placeholder="#payments-oncall" maxLength={300} />
          </Field>
        </FormGrid>

        <Field label="Relations" hint="Declared dependencies; the dependency map compares them with calls seen in traces." error={errors.relations}>
          <div className="flex flex-col gap-2">
            {d.relations.map((r, i) => (
              <div key={r.key} className="grid grid-cols-[9rem_1fr_auto] items-center gap-2">
                <Select
                  inputSize="sm"
                  value={r.type}
                  onChange={(e) => set('relations', d.relations.map((x, j) => (j === i ? { ...x, type: e.target.value as RelationType } : x)))}
                  options={RELATION_TYPES.map((t) => ({ value: t, label: RELATION_LABELS[t] }))}
                  aria-label="Relation"
                />
                <Input
                  inputSize="sm"
                  mono
                  value={r.target}
                  placeholder={r.type === 'partOf' ? 'system:commerce' : r.type === 'dependsOn' ? 'service:payments or datastore:orders-db' : 'api:payments-api'}
                  list={`${fid}-refs`}
                  onChange={(e) => set('relations', d.relations.map((x, j) => (j === i ? { ...x, target: e.target.value } : x)))}
                  aria-label="Target"
                />
                <RemoveButton label="Remove relation" onClick={() => set('relations', d.relations.filter((_, j) => j !== i))} />
              </div>
            ))}
            <datalist id={`${fid}-refs`}>
              {allRefs.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
            <AddButton onClick={() => set('relations', [...d.relations, { key: nextKey(), type: 'dependsOn', target: '' }])}>Add relation</AddButton>
          </div>
        </Field>

        <Field label="Other links" error={errors.links}>
          <div className="flex flex-col gap-2">
            {d.links.map((l, i) => (
              <div key={l.key} className="grid grid-cols-[1fr_2fr_auto_auto] items-center gap-2">
                <Input inputSize="sm" value={l.name} placeholder="Name" aria-label="Link name" onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Input inputSize="sm" value={l.url} placeholder="https://…" aria-label="Link URL" onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} />
                <Select
                  inputSize="sm"
                  className="w-28"
                  value={l.type}
                  aria-label="Link type"
                  onChange={(e) => set('links', d.links.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))}
                  options={['runbook', 'repo', 'doc', 'dashboard', 'other'].map((t) => ({ value: t, label: t }))}
                />
                <RemoveButton label="Remove link" onClick={() => set('links', d.links.filter((_, j) => j !== i))} />
              </div>
            ))}
            <AddButton onClick={() => set('links', [...d.links, { key: nextKey(), name: '', url: '', type: 'dashboard' }])}>Add link</AddButton>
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
                  aria-label="Contact type"
                  onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))}
                  options={['email', 'slack', 'microsoft-teams', 'other'].map((t) => ({ value: t, label: t }))}
                />
                <Input inputSize="sm" value={c.contact} placeholder="payments@acme.dev" aria-label="Contact" onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, contact: e.target.value } : x)))} />
                <Input inputSize="sm" value={c.name ?? ''} placeholder="Name (optional)" aria-label="Contact name" onChange={(e) => set('contacts', d.contacts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <RemoveButton label="Remove contact" onClick={() => set('contacts', d.contacts.filter((_, j) => j !== i))} />
              </div>
            ))}
            <AddButton onClick={() => set('contacts', [...d.contacts, { key: nextKey(), type: 'email', contact: '' }])}>Add contact</AddButton>
          </div>
        </Field>

        <Field label="Tags" hint="key:value tags such as env:prod or cost-center:retail.">
          <TagInput value={d.tags} onChange={(v) => set('tags', v)} max={100} />
        </Field>

        <details className="group rounded-lg border border-zinc-800 bg-zinc-950/30" open={Boolean(errors.spec)}>
          <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium text-zinc-400 select-none hover:text-zinc-200">
            <span className="mr-1 inline-block transition-transform group-open:rotate-90">›</span>
            Spec (advanced)
          </summary>
          <div className="border-t border-zinc-800 px-3 py-3">
            <Field label="Extra spec as JSON" hint="Kept as-is and exported in the definition, e.g. a Backstage API definition or extra Datadog fields." error={errors.spec} htmlFor={`${fid}-spec`}>
              <Textarea id={`${fid}-spec`} mono rows={6} value={d.spec} onChange={(e) => set('spec', e.target.value)} placeholder='{ "definition": "openapi: 3.0.0 …" }' className={clsx(errors.spec && 'border-rose-500/60')} />
            </Field>
          </div>
        </details>
      </div>
    </Drawer>
  );
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} className="cursor-pointer rounded p-1 text-zinc-500 hover:text-zinc-200" onClick={onClick}>
      <X className="size-3.5" />
    </button>
  );
}

function AddButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button type="button" className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs text-accent-300 hover:text-accent-200" onClick={onClick}>
      <Plus className="size-3.5" />
      {children}
    </button>
  );
}
