import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, CircleCheck, ExternalLink, Globe2, Layers, Lock, Megaphone, Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useCan } from '../../../lib/auth';
import { formatPct, pluralize } from '../../../lib/format';
import { useAction, useMonitors } from '../../../lib/hooks';
import { CopyField, EmptyState, LoadingState, RelativeTime, SectionCard } from '../../../components/data';
import { Field, Input, MultiSelect, Select, Textarea, Toggle, type MultiOption } from '../../../components/form';
import { Menu, Modal } from '../../../components/overlay';
import { IncidentStatusBadge, PUBLIC_STATE_META, StatusDot, uptimeColor } from '../../../components/status';
import { Badge, Button, IconButton } from '../../../components/ui';
import { DeclareModal } from '../../incidents/DeclareModal';
import { spApi, type ExternalPreview } from '../api';
import { newComponent, slugify, type DraftComponent, type TabProps } from './draft';

function QuickAddModal({ options, onClose, onAdd }: { options: MultiOption[]; onClose: () => void; onAdd: (ids: string[]) => void }) {
  const [ids, setIds] = useState<string[]>([]);
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Layers />}
      title="Add monitors as components"
      description="Creates one component per monitor, named after the monitor. You can rename them afterwards."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!ids.length}
            onClick={() => {
              onAdd(ids);
              onClose();
            }}
          >
            Add {ids.length ? pluralize(ids.length, 'component') : 'components'}
          </Button>
        </>
      }
    >
      <MultiSelect options={options} value={ids} onChange={setIds} placeholder="Choose monitors…" emptyText="No monitors yet" />
    </Modal>
  );
}

const INDICATOR_TONE: Record<string, 'emerald' | 'amber' | 'orange' | 'rose' | 'sky' | 'slate'> = {
  none: 'emerald',
  minor: 'amber',
  major: 'orange',
  critical: 'rose',
  maintenance: 'sky',
};

/** URL and component of another company's Statuspage-compatible page, checked before saving. */
function ExternalFields({
  comp,
  pageId,
  error,
  onChange,
  disabled,
}: {
  comp: DraftComponent;
  pageId: string | undefined;
  error: string | null | undefined;
  onChange: (external: DraftComponent['external']) => void;
  disabled: boolean;
}) {
  const ext = comp.external!;
  const [preview, setPreview] = useState<ExternalPreview | null>(null);
  const check = useAction(() => spApi.externalPreview(pageId!, ext.url.trim()), {
    silent: true,
    onSuccess: (p) => {
      setPreview(p);
      if (p.url !== ext.url) onChange({ ...ext, url: p.url });
    },
  });
  const listId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Field error={error ?? (check.error ? check.error.message : undefined)}>
          <div className="flex gap-2">
            <Input
              className="flex-1"
              value={ext.url}
              placeholder="https://www.githubstatus.com"
              aria-label="Third-party status page URL"
              leading={<Globe2 />}
              onChange={(e) => {
                setPreview(null);
                onChange({ ...ext, url: e.target.value });
              }}
            />
            {pageId && !disabled && (
              <Button size="sm" variant="secondary" loading={check.isPending} disabled={!ext.url.trim()} onClick={() => check.mutate()}>
                Check
              </Button>
            )}
          </div>
        </Field>
        <Input
          value={ext.componentName}
          placeholder="Component to follow (blank: whole page)"
          aria-label="Component on the third-party page"
          list={preview?.components.length ? listId : undefined}
          onChange={(e) => onChange({ ...ext, componentName: e.target.value })}
        />
        {preview && (
          <datalist id={listId}>
            {preview.components.map((c) => (
              <option key={c.name} value={c.name} />
            ))}
          </datalist>
        )}
      </div>
      {preview ? (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
          <CircleCheck className="size-3.5 text-emerald-400" />
          <span>
            Found <span className="text-zinc-200">{preview.name ?? preview.url}</span>
            {preview.description ? `: ${preview.description}` : ''}
          </span>
          {preview.indicator && <Badge tone={INDICATOR_TONE[preview.indicator] ?? 'slate'}>{preview.indicator}</Badge>}
          <span className="text-zinc-500">· {pluralize(preview.components.length, 'component')} to choose from</span>
        </div>
      ) : (
        <p className="text-[11px] text-zinc-500">
          Any Statuspage-compatible page works (it must serve /api/v2/summary.json). Opsvorn polls it every few minutes.
          {!pageId && ' Save the page to check the address.'}
        </p>
      )}
    </div>
  );
}

function ComponentRow({
  comp,
  index,
  count,
  props,
  monitorOptions,
  groups,
}: {
  comp: DraftComponent;
  index: number;
  count: number;
  props: TabProps;
  monitorOptions: MultiOption[];
  groups: string[];
}) {
  const { setDraft, errors, showErrors, page, isAdmin } = props;
  const groupList = useId();
  const patch = (p: Partial<DraftComponent>) => setDraft((d) => ({ ...d, components: d.components.map((c) => (c.key === comp.key ? { ...c, ...p } : c)) }));
  const move = (dir: -1 | 1) =>
    setDraft((d) => {
      const next = [...d.components];
      const j = index + dir;
      if (j < 0 || j >= next.length) return d;
      [next[index], next[j]] = [next[j]!, next[index]!];
      return { ...d, components: next };
    });
  return (
    <li className={clsx('rounded-lg border bg-zinc-950/40 p-3', comp.internal ? 'border-violet-500/25' : 'border-zinc-800')} data-component={comp.name}>
      <div className="flex items-start gap-2">
        <span className="tabular mt-1.5 grid size-5 shrink-0 place-items-center rounded bg-zinc-800 text-[10px] font-semibold text-zinc-400">{index + 1}</span>
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
          <Field error={showErrors ? errors.components[index] : undefined}>
            <Input value={comp.name} placeholder="Component name" maxLength={200} aria-label={`Component ${index + 1} name`} onChange={(e) => patch({ name: e.target.value })} />
          </Field>
          <Input
            value={comp.description}
            placeholder="Description (optional)"
            maxLength={1000}
            aria-label={`Component ${index + 1} description`}
            onChange={(e) => patch({ description: e.target.value })}
          />
        </div>
        {isAdmin && (
          <div className="flex shrink-0 items-center">
            <IconButton label="Move up" size="sm" disabled={index === 0} onClick={() => move(-1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label="Move down" size="sm" disabled={index === count - 1} onClick={() => move(1)}>
              <ArrowDown />
            </IconButton>
            <IconButton label="Remove component" size="sm" onClick={() => setDraft((d) => ({ ...d, components: d.components.filter((x) => x.key !== comp.key) }))}>
              <Trash2 />
            </IconButton>
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-col gap-2 pl-7">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Input
            inputSize="sm"
            value={comp.group}
            placeholder="Group (optional)"
            maxLength={100}
            list={groupList}
            aria-label={`Component ${index + 1} group`}
            onChange={(e) => patch({ group: e.target.value })}
          />
          <datalist id={groupList}>
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
          <Select
            inputSize="sm"
            aria-label={`Component ${index + 1} visibility`}
            value={comp.internal ? 'internal' : 'public'}
            onChange={(e) => patch({ internal: e.target.value === 'internal' })}
            options={[
              { value: 'public', label: 'Everyone can see it' },
              { value: 'internal', label: 'Internal: signed-in team only' },
            ]}
          />
          <Select
            inputSize="sm"
            aria-label={`Component ${index + 1} status source`}
            value={comp.external ? 'external' : 'monitors'}
            onChange={(e) => patch({ external: e.target.value === 'external' ? { url: '', componentName: '' } : null })}
            options={[
              { value: 'monitors', label: 'Status from monitors' },
              { value: 'external', label: 'Status from a third-party page' },
            ]}
          />
        </div>
        {comp.external ? (
          <ExternalFields
            comp={comp}
            pageId={page?.id}
            error={showErrors ? errors.external[index] : undefined}
            onChange={(external) => patch({ external })}
            disabled={!isAdmin}
          />
        ) : (
          <>
            <MultiSelect
              options={monitorOptions}
              value={comp.monitorIds}
              onChange={(ids) => patch({ monitorIds: ids })}
              placeholder="Monitors that determine this component's status…"
              emptyText="No monitors yet"
              disabled={!isAdmin}
            />
            {!comp.monitorIds.length && <p className="text-[11px] text-zinc-500">Without monitors this component only changes status through incidents.</p>}
          </>
        )}
      </div>
    </li>
  );
}

function Preview({ slug }: { slug: string }) {
  const q = useQuery({ queryKey: ['public-status', slug, ''], queryFn: () => spApi.status(slug), refetchInterval: 60_000 });
  if (q.isLoading) return <LoadingState className="py-6" />;
  if (q.error || !q.data) return <p className="text-xs text-zinc-500">Preview unavailable: {(q.error as Error | null)?.message ?? 'no data'}</p>;
  const overall = PUBLIC_STATE_META[q.data.overall];
  return (
    <div className="flex flex-col gap-3">
      <div className={clsx('flex items-center gap-2.5 rounded-lg bg-zinc-950/60 px-3 py-2.5 ring-1', overall.ring)}>
        <span className={clsx('size-2.5 rounded-full', overall.dot)} />
        <span className={clsx('text-[13px] font-medium', overall.text)}>{q.data.overall === 'operational' ? 'All systems operational' : overall.label}</span>
      </div>
      {q.data.components.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {q.data.components.map((c) => (
            <li key={c.id} className="flex items-center gap-2 text-xs">
              <span className={clsx('size-2 shrink-0 rounded-full', PUBLIC_STATE_META[c.status].dot)} />
              <span className="flex-1 truncate text-zinc-300">
                {c.group ? <span className="text-zinc-500">{c.group} / </span> : null}
                {c.name}
              </span>
              {c.internal && <Lock className="size-3 text-violet-400" aria-label="Internal" />}
              <span className={clsx('tabular', uptimeColor(c.uptime))}>{c.uptime === null ? '—' : formatPct(c.uptime)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] text-zinc-600">
        Generated <RelativeTime value={q.data.generatedAt} /> · refreshes every minute
      </p>
    </div>
  );
}

export function PageTab(props: TabProps) {
  const { draft, update, setDraft, errors, showErrors, page, isAdmin } = props;
  const canRespond = useCan('responder');
  const monitors = useMonitors();
  const [quickAdd, setQuickAdd] = useState(false);
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [slugTouched, setSlugTouched] = useState(() => Boolean(page) || (Boolean(draft.slug) && draft.slug !== slugify(draft.title)));

  const monitorOptions: MultiOption[] = useMemo(
    () => (monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type, icon: <StatusDot status={m.enabled ? m.status : 'paused'} /> })),
    [monitors.data],
  );
  const monitorName = useMemo(() => new Map((monitors.data ?? []).map((m) => [m.id, m.name])), [monitors.data]);
  const groups = useMemo(() => [...new Set(draft.components.map((c) => c.group.trim()).filter(Boolean))], [draft.components]);
  const add = (c: DraftComponent[]) => setDraft((d) => ({ ...d, components: [...d.components, ...c] }));

  const openIncidents = (page?.incidents ?? []).filter((i) => !i.resolvedAt);
  const recentIncidents = (page?.incidents ?? []).filter((i) => i.resolvedAt).slice(0, 5);

  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
      {quickAdd && (
        <QuickAddModal
          options={monitorOptions}
          onClose={() => setQuickAdd(false)}
          onAdd={(ids) => add(ids.map((id) => newComponent({ name: monitorName.get(id) ?? 'Component', monitorIds: [id] })))}
        />
      )}
      {page && <DeclareModal open={incidentOpen} defaultStatusPageId={page.id} onClose={() => setIncidentOpen(false)} />}

      <fieldset disabled={!isAdmin} className="flex min-w-0 flex-col gap-5">
        <SectionCard title="Page">
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Title" required htmlFor="sp-title" error={showErrors ? errors.title : undefined}>
                <Input
                  id="sp-title"
                  value={draft.title}
                  maxLength={200}
                  placeholder="Acme status"
                  onChange={(e) => update({ title: e.target.value, ...(slugTouched ? {} : { slug: slugify(e.target.value) }) })}
                />
              </Field>
              <Field
                label="Slug"
                required
                htmlFor="sp-slug"
                error={showErrors || (slugTouched && draft.slug) ? errors.slug : undefined}
                hint={
                  <>
                    Public address: <span className="font-mono text-zinc-400">/status/{draft.slug || 'your-slug'}</span>
                  </>
                }
              >
                <Input
                  id="sp-slug"
                  mono
                  value={draft.slug}
                  maxLength={60}
                  placeholder="acme"
                  onChange={(e) => {
                    setSlugTouched(true);
                    update({ slug: e.target.value.toLowerCase().replace(/\s+/g, '-') });
                  }}
                />
              </Field>
            </div>
            <Field label="Description" htmlFor="sp-desc" hint="Shown under the title on the public page.">
              <Textarea id="sp-desc" rows={2} value={draft.description} maxLength={5000} onChange={(e) => update({ description: e.target.value })} />
            </Field>
            <Field label="Footer" htmlFor="sp-footer" hint="Contact details, legal notes and the like.">
              <Textarea id="sp-footer" rows={2} value={draft.footer} maxLength={2000} onChange={(e) => update({ footer: e.target.value })} />
            </Field>
            <Toggle
              checked={draft.published}
              onChange={(v) => update({ published: v })}
              label="Published"
              description="Unpublished pages are only visible to signed-in users. Monitor badges only work for monitors on a published page."
            />
          </div>
        </SectionCard>

        <SectionCard
          title="Components"
          icon={<Layers />}
          description="A component's status is the worst of its monitors (or the third-party page it follows), raised by active incidents and maintenance."
          actions={
            isAdmin && (
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => setQuickAdd(true)} disabled={!monitorOptions.length}>
                  Add from monitors
                </Button>
                <Menu
                  items={[
                    { label: 'Component backed by monitors', icon: <Layers />, onClick: () => add([newComponent()]) },
                    { label: 'Third-party component', icon: <Globe2 />, onClick: () => add([newComponent({ external: { url: '', componentName: '' } })]) },
                    { label: 'Internal component', icon: <Lock />, onClick: () => add([newComponent({ internal: true })]) },
                  ]}
                  trigger={({ toggle }) => (
                    <Button size="sm" icon={<Plus />} onClick={toggle}>
                      Add component
                    </Button>
                  )}
                />
              </div>
            )
          }
        >
          {!draft.components.length ? (
            <EmptyState
              compact
              icon={<Layers />}
              title="No components"
              description="Components are the parts of your product your users care about, like “Website”, “API” or “Payments”."
              action={
                isAdmin && (
                  <Button size="sm" icon={<Plus />} onClick={() => setQuickAdd(true)} disabled={!monitorOptions.length}>
                    Add from monitors
                  </Button>
                )
              }
            />
          ) : (
            <>
              <ol className="flex flex-col gap-3">
                {draft.components.map((c, i) => (
                  <ComponentRow key={c.key} comp={c} index={i} count={draft.components.length} props={props} monitorOptions={monitorOptions} groups={groups} />
                ))}
              </ol>
              <p className="mt-3 text-[11px] text-zinc-500">
                Components with the same group are shown together under a collapsible heading. Internal components are only shown to signed-in team members and internal
                subscribers.
              </p>
            </>
          )}
        </SectionCard>
      </fieldset>

      <div className="flex min-w-0 flex-col gap-5">
        {page ? (
          <>
            <SectionCard title="Public URL">
              <div className="flex flex-col gap-2">
                <CopyField value={page.url} />
                <a href={`/status/${page.slug}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
                  Open public page <ExternalLink className="size-3" />
                </a>
              </div>
            </SectionCard>
            <SectionCard title="Live preview" description="What visitors see right now (saved version)">
              <Preview slug={page.slug} />
            </SectionCard>
            <SectionCard
              title="Incidents"
              icon={<Megaphone />}
              actions={
                canRespond && (
                  <Button size="xs" icon={<Plus />} onClick={() => setIncidentOpen(true)}>
                    Declare
                  </Button>
                )
              }
              bodyClassName={openIncidents.length || recentIncidents.length ? '' : undefined}
            >
              {!openIncidents.length && !recentIncidents.length ? (
                <p className="text-xs text-zinc-500">No incidents posted on this page.</p>
              ) : (
                <ul className="divide-y divide-zinc-800/70">
                  {[...openIncidents, ...recentIncidents].map((i) => (
                    <li key={i.id}>
                      <Link to={`/incidents/${i.id}`} className="flex flex-col gap-1 px-4 py-2.5 hover:bg-zinc-800/30">
                        <div className="flex items-center gap-2">
                          <span className={clsx('flex-1 truncate text-[13px]', i.resolvedAt ? 'text-zinc-400' : 'text-zinc-100')}>{i.title}</span>
                          <IncidentStatusBadge status={i.status} />
                        </div>
                        <span className="text-[11px] text-zinc-500">
                          <RelativeTime value={i.createdAt} />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
          </>
        ) : (
          <SectionCard title="How it works">
            <ul className="flex list-disc flex-col gap-2 pl-4 text-xs text-zinc-400">
              <li>Add components and attach the monitors that back them, or follow a vendor's status page.</li>
              <li>Component status follows its monitors automatically; no manual updates needed.</li>
              <li>Declare incidents and announce maintenance; subscribers hear about both by email, SMS, webhook, Slack or RSS.</li>
              <li>Each page shows 90 days of uptime history per component, and can live on your own domain.</li>
            </ul>
          </SectionCard>
        )}
      </div>
    </div>
  );
}
