import { clsx } from 'clsx';
import { Bell, BellOff, FlaskConical, Globe, MoreHorizontal, Pencil, Play, Plus, ShieldAlert, Tag, Trash2, Workflow } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { RULE_KIND_LABELS, RULE_KINDS, type ChangeAction, type CloudMapRule, type RuleConfig, type RuleHit, type RuleKind } from '@shared/cloudmap';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, Select, TagInput, Toggle } from '../../components/form';
import { ProviderIcon } from '../../components/ProviderFields';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { cloudMapApi, useResources, useRules, type RuleBody } from './api';
import { ACTION_LABELS, CloudMapNav, countOf, TypeIcon } from './parts';

const KIND_INFO: Record<RuleKind, { icon: ReactNode; description: string }> = {
  unmanaged_change: {
    icon: <Workflow />,
    description: 'A resource appeared, changed or disappeared and no deployment, CI run or infrastructure-as-code change was recorded around the same time.',
  },
  untagged: {
    icon: <Tag />,
    description: 'A resource in scope lacks one of the required tag keys. Fires once per resource and resolves when the tags are added.',
  },
  public_exposure: {
    icon: <Globe />,
    description: 'A resource became reachable from the internet: ingress open to 0.0.0.0/0, a public IP, a publicly accessible database or a public bucket.',
  },
};

const SEVERITIES: { value: CloudMapRule['severity']; label: string }[] = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'low', label: 'Low (warning)' },
];
const SEVERITY_TONES = { critical: 'rose', high: 'orange', low: 'slate' } as const;

/** Starting points offered when there are no rules yet. */
const TEMPLATES: RuleBody[] = [
  { name: 'Resources changed outside change management', kind: 'unmanaged_change', severity: 'high', config: { actions: ['created', 'deleted'], windowMinutes: 30 } },
  { name: 'Resources without team and env tags', kind: 'untagged', severity: 'low', config: { requiredTags: ['team', 'env'] } },
  { name: 'Resources exposed to the internet', kind: 'public_exposure', severity: 'critical', config: {} },
];

/** Inventory rules: drift, tagging and exposure checks that page an on-call service or notify channels. */
export default function Rules() {
  useDocumentTitle('Map rules');
  const rules = useRules();
  const canWrite = useCan('responder');
  const services = useServices().data;
  const [editing, setEditing] = useState<{ rule: CloudMapRule | null; draft: RuleBody } | null>(null);
  const [testing, setTesting] = useState<CloudMapRule | null>(null);

  const serviceName = useMemo(() => new Map((services ?? []).map((s) => [s.id, s.name])), [services]);

  const toggle = useAction(({ id, enabled }: { id: string; enabled: boolean }) => cloudMapApi.updateRule(id, { enabled }), {
    invalidate: [['cloud-map', 'rules']],
    success: (r) => (r.enabled ? `${r.name} enabled` : `${r.name} paused`),
  });
  const run = useAction((id: string) => cloudMapApi.runRule(id), {
    invalidate: [['cloud-map', 'rules']],
    onSuccess: ({ fired, rule }) => (fired ? toast.success(`${rule.name}: ${countOf(fired, 'alert')} sent`) : toast.success(`${rule.name}: nothing new to report`)),
  });
  const remove = useAction((id: string) => cloudMapApi.deleteRule(id), { invalidate: [['cloud-map', 'rules']], success: 'Rule deleted' });

  const onDelete = async (r: CloudMapRule) => {
    const ok = await confirmDialog({ title: `Delete ${r.name}?`, message: 'The rule stops checking the inventory. Alerts it already raised stay open until they are resolved.', confirmLabel: 'Delete rule', danger: true });
    if (ok) remove.mutate(r.id);
  };

  const notifies = (r: CloudMapRule) => {
    const parts: ReactNode[] = [];
    if (r.serviceId)
      parts.push(
        <Link key="s" to={`/services/${r.serviceId}`} onClick={(e) => e.stopPropagation()} className="text-zinc-200 hover:underline">
          Pages {serviceName.get(r.serviceId) ?? 'a service'}
        </Link>,
      );
    if (r.channelIds.length) parts.push(<span key="c">{countOf(r.channelIds.length, 'channel')}</span>);
    return parts.length ? (
      <span className="flex flex-wrap gap-x-2 text-zinc-400">{parts}</span>
    ) : (
      <span className="inline-flex items-center gap-1 text-zinc-500">
        <BellOff className="size-3.5" /> Records only
      </span>
    );
  };

  let body: ReactNode;
  if (rules.isPending) body = <LoadingState label="Loading rules" />;
  else if (rules.isError) body = <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />;
  else if (!rules.data.length)
    body = (
      <div className="p-6">
        <EmptyState
          compact
          icon={<ShieldAlert />}
          title="No rules yet"
          description="Rules watch the inventory as it is collected and page an on-call service or notify channels when something drifts. Start from one of these:"
        />
        <div className="mx-auto mt-4 grid max-w-4xl gap-3 md:grid-cols-3">
          {TEMPLATES.map((t) => (
            <button
              key={t.kind}
              type="button"
              disabled={!canWrite}
              onClick={() => setEditing({ rule: null, draft: t })}
              className="focus-ring group flex cursor-pointer flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900 disabled:cursor-default disabled:opacity-60"
            >
              <span className="grid size-8 place-items-center rounded-lg bg-accent-500/10 text-accent-300 [&_svg]:size-4">{KIND_INFO[t.kind].icon}</span>
              <span className="text-[13px] font-medium text-zinc-100">{t.name}</span>
              <span className="text-xs leading-relaxed text-zinc-500">{KIND_INFO[t.kind].description}</span>
            </button>
          ))}
        </div>
      </div>
    );
  else
    body = (
      <Table>
        <THead>
          <TH className="w-12">
            <span className="sr-only">Enabled</span>
          </TH>
          <TH>Rule</TH>
          <TH>Severity</TH>
          <TH>Notifies</TH>
          <TH className="text-right">Violations</TH>
          <TH>Last run</TH>
          <TH>Last fired</TH>
          <TH className="w-10">
            <span className="sr-only">Actions</span>
          </TH>
        </THead>
        <tbody>
          {rules.data.map((r) => (
            <TR key={r.id} onClick={canWrite ? () => setEditing({ rule: r, draft: bodyOf(r) }) : undefined}>
              <TD onClick={(e) => e.stopPropagation()}>
                <Toggle
                  size="sm"
                  checked={r.enabled}
                  disabled={!canWrite || toggle.isPending}
                  onChange={(enabled) => toggle.mutate({ id: r.id, enabled })}
                  label={<span className="sr-only">{r.enabled ? `Pause ${r.name}` : `Enable ${r.name}`}</span>}
                />
              </TD>
              <TD className="max-w-[28rem]">
                <div className={clsx('truncate font-medium', r.enabled ? 'text-zinc-100' : 'text-zinc-400')}>{r.name}</div>
                <div className="flex items-center gap-1.5 truncate text-xs text-zinc-500">
                  <span className="[&_svg]:size-3">{KIND_INFO[r.kind].icon}</span>
                  {RULE_KIND_LABELS[r.kind]}
                </div>
              </TD>
              <TD>
                <Badge tone={SEVERITY_TONES[r.severity]} className="capitalize">
                  {r.severity}
                </Badge>
              </TD>
              <TD className="text-xs">{notifies(r)}</TD>
              <TD className={clsx('tabular text-right', r.violations ? 'font-medium text-amber-300' : 'text-zinc-500')}>{r.violations}</TD>
              <TD className="whitespace-nowrap text-zinc-500">
                <RelativeTime value={r.lastRunAt} fallback="Not yet" />
              </TD>
              <TD className="whitespace-nowrap text-zinc-500">
                <RelativeTime value={r.lastFiredAt} fallback="Never" />
              </TD>
              <TD onClick={(e) => e.stopPropagation()}>
                <Menu
                  trigger={({ toggle: open }) => (
                    <IconButton label={`Actions for ${r.name}`} onClick={open}>
                      <MoreHorizontal />
                    </IconButton>
                  )}
                  items={[
                    { label: 'Test', icon: <FlaskConical />, onClick: () => setTesting(r), hint: 'Dry run' },
                    ...(canWrite
                      ? [
                          { label: 'Run now', icon: <Play />, onClick: () => run.mutate(r.id), disabled: !r.enabled || run.isPending },
                          { label: 'Edit', icon: <Pencil />, onClick: () => setEditing({ rule: r, draft: bodyOf(r) }) },
                          'divider' as const,
                          { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void onDelete(r) },
                        ]
                      : []),
                  ]}
                />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    );

  return (
    <div>
      <PageHeader
        title="Map rules"
        icon={<ShieldAlert />}
        description="Checks that run after every collection: changes outside change management, missing tags and new internet exposure. Page an on-call service or notify channels."
        actions={
          canWrite && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({ rule: null, draft: TEMPLATES[0]! })}>
              New rule
            </Button>
          )
        }
      />
      <CloudMapNav />
      <Card className="overflow-hidden">{body}</Card>
      {editing && <RuleModal rule={editing.rule} initial={editing.draft} onClose={() => setEditing(null)} />}
      {testing && <TestModal rule={testing} onClose={() => setTesting(null)} />}
    </div>
  );
}

function bodyOf(r: CloudMapRule): RuleBody {
  return { name: r.name, enabled: r.enabled, kind: r.kind, config: r.config, serviceId: r.serviceId, channelIds: r.channelIds, severity: r.severity };
}

/** The rule body as the API takes it: only the settings that apply to the kind, empty scope lists left out. */
function cleanBody(b: RuleBody): RuleBody {
  const c = b.config ?? {};
  const scope = Object.fromEntries(Object.entries(c.scope ?? {}).filter(([, v]) => Array.isArray(v) && v.length));
  const config: RuleConfig = {
    ...(Object.keys(scope).length ? { scope } : {}),
    ...(b.kind === 'unmanaged_change' ? { actions: c.actions?.length ? c.actions : ['created', 'deleted'], windowMinutes: c.windowMinutes ?? 30 } : {}),
    ...(b.kind === 'untagged' ? { requiredTags: c.requiredTags?.length ? c.requiredTags : ['team', 'env'] } : {}),
  };
  return { ...b, name: b.name.trim(), config, serviceId: b.serviceId || null, channelIds: b.channelIds ?? [] };
}

function RuleModal({ rule, initial, onClose }: { rule: CloudMapRule | null; initial: RuleBody; onClose(): void }) {
  const [draft, setDraft] = useState<RuleBody>(initial);
  const [hits, setHits] = useState<RuleHit[] | null>(null);
  const facets = useResources({ limit: 1 }).data?.facets;
  const services = useServices().data ?? [];
  const channels = useChannels().data ?? [];

  const config = draft.config ?? {};
  const scope = config.scope ?? {};
  const set = (patch: Partial<RuleBody>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setHits(null);
  };
  const setConfig = (patch: Partial<RuleConfig>) => set({ config: { ...config, ...patch } });
  const setScope = (key: keyof NonNullable<RuleConfig['scope']>, v: string[]) => setConfig({ scope: { ...scope, [key]: v } });

  const save = useAction(() => (rule ? cloudMapApi.updateRule(rule.id, cleanBody(draft)) : cloudMapApi.createRule(cleanBody(draft))), {
    invalidate: [['cloud-map', 'rules']],
    success: rule ? 'Rule saved' : 'Rule created',
    onSuccess: onClose,
  });
  const preview = useAction(() => cloudMapApi.previewRule(cleanBody(draft)), { onSuccess: (r) => setHits(r.hits), silent: true, onError: (e) => toast.error('Preview failed', { description: errorMessage(e) }) });

  const ok = draft.name.trim().length > 0 && draft.name.length <= 200;
  const opts = (list: { value: string; label: string }[] | undefined, current: string[] | undefined) => {
    const out = (list ?? []).map((f) => ({ value: f.value, label: f.label }));
    for (const v of current ?? []) if (!out.some((o) => o.value === v)) out.push({ value: v, label: v });
    return out;
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={rule ? 'Edit rule' : 'New rule'}
      icon={<ShieldAlert />}
      footer={
        <>
          <Button variant="ghost" icon={<FlaskConical />} className="mr-auto" loading={preview.isPending} disabled={!ok} onClick={() => preview.mutate()}>
            Preview
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !save.isPending) save.mutate();
        }}
      >
        <Field label="Name" required>
          <Input value={draft.name} onChange={(e) => set({ name: e.target.value })} maxLength={200} autoFocus />
        </Field>
        <Field label="Fires when">
          <div className="grid gap-2" role="radiogroup" aria-label="Rule kind">
            {RULE_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={draft.kind === k}
                onClick={() => set({ kind: k })}
                className={clsx(
                  'focus-ring flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                  draft.kind === k ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700',
                )}
              >
                <span className={clsx('mt-0.5 [&_svg]:size-4', draft.kind === k ? 'text-accent-300' : 'text-zinc-500')}>{KIND_INFO[k].icon}</span>
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium text-zinc-100">{RULE_KIND_LABELS[k]}</span>
                  <span className="block text-xs text-zinc-500">{KIND_INFO[k].description}</span>
                </span>
              </button>
            ))}
          </div>
        </Field>

        {draft.kind === 'unmanaged_change' && (
          <FormGrid cols={2}>
            <Field label="Changes that count">
              <MultiSelect
                value={config.actions ?? ['created', 'deleted']}
                onChange={(v) => setConfig({ actions: v as ChangeAction[] })}
                options={(['created', 'changed', 'deleted'] as const).map((a) => ({ value: a, label: ACTION_LABELS[a] }))}
              />
            </Field>
            <Field label="Managed window" hint="A deployment or CI event this many minutes either side makes the change managed.">
              <NumberInput value={config.windowMinutes ?? 30} min={0} max={1440} onChange={(v) => setConfig({ windowMinutes: v ?? 30 })} />
            </Field>
          </FormGrid>
        )}
        {draft.kind === 'untagged' && (
          <Field label="Required tag keys" hint="Every resource in scope must have all of them.">
            <TagInput value={config.requiredTags ?? ['team', 'env']} onChange={(v) => setConfig({ requiredTags: v.slice(0, 20) })} placeholder="Add a tag key" suggestions={(facets?.tagKeys ?? []).map((t) => t.value)} />
          </Field>
        )}

        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">Scope</div>
          <p className="mb-2 text-xs text-zinc-500">Leave a list empty to include everything.</p>
          <FormGrid cols={2}>
            <MultiSelect placeholder="All providers" value={scope.providers ?? []} onChange={(v) => setScope('providers', v)} options={opts(facets?.provider, scope.providers)} />
            <MultiSelect placeholder="All types" value={scope.types ?? []} onChange={(v) => setScope('types', v)} options={opts(facets?.type, scope.types)} />
            <MultiSelect placeholder="All accounts" value={scope.accounts ?? []} onChange={(v) => setScope('accounts', v)} options={opts(facets?.account, scope.accounts)} />
            <MultiSelect placeholder="All regions" value={scope.regions ?? []} onChange={(v) => setScope('regions', v)} options={opts(facets?.region, scope.regions)} />
          </FormGrid>
        </div>

        <FormGrid cols={2}>
          <Field label="Page an on-call service" hint="Opens an alert per resource (deduplicated).">
            <Select
              value={draft.serviceId ?? ''}
              onChange={(e) => set({ serviceId: e.target.value || null })}
              options={[{ value: '', label: 'Do not page' }, ...services.map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <Field label="Notify channels">
            <MultiSelect
              placeholder="No channels"
              value={draft.channelIds ?? []}
              onChange={(v) => set({ channelIds: v.slice(0, 20) })}
              options={channels.map((c) => ({ value: c.id, label: c.name, icon: <ProviderIcon type={c.type} size="sm" />, hint: c.enabled ? undefined : 'Disabled' }))}
            />
          </Field>
          <Field label="Severity">
            <Select value={draft.severity ?? 'high'} onChange={(e) => set({ severity: e.target.value as CloudMapRule['severity'] })} options={SEVERITIES} />
          </Field>
          <Field label="Status">
            <div className="flex h-8 items-center">
              <Toggle checked={draft.enabled ?? true} onChange={(enabled) => set({ enabled })} label={(draft.enabled ?? true) ? 'Enabled' : 'Paused'} />
            </div>
          </Field>
        </FormGrid>
        {!draft.serviceId && !draft.channelIds?.length && (
          <p className="flex items-center gap-1.5 text-xs text-zinc-500">
            <Bell className="size-3.5" />
            Without a service or channel the rule only records violations here.
          </p>
        )}
        {hits && <HitList hits={hits} kind={draft.kind} />}
      </form>
    </Modal>
  );
}

function TestModal({ rule, onClose }: { rule: CloudMapRule; onClose(): void }) {
  const test = useQuery({ queryKey: ['cloud-map', 'rule-test', rule.id], queryFn: () => cloudMapApi.testRule(rule.id), gcTime: 0, staleTime: 0, retry: false });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`Test ${rule.name}`}
      description="A dry run: nothing is sent and the rule's state does not change."
      icon={<FlaskConical />}
      footer={
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      {test.isPending ? (
        <LoadingState label="Evaluating" />
      ) : test.isError ? (
        <ErrorState error={test.error} onRetry={() => void test.refetch()} />
      ) : (
        <HitList hits={test.data.hits} kind={rule.kind} />
      )}
    </Modal>
  );
}

function HitList({ hits, kind }: { hits: RuleHit[]; kind: RuleKind }) {
  const window = kind === 'untagged' ? 'right now' : 'in the last 7 days';
  if (!hits.length) return <p className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2.5 text-xs text-emerald-200">Nothing would fire {window}.</p>;
  return (
    <div>
      <div className="mb-2 text-xs font-medium text-zinc-300">
        Would fire for {countOf(hits.length, 'resource')} {window}
      </div>
      <ul className="max-h-72 divide-y divide-zinc-800/70 overflow-y-auto rounded-lg border border-zinc-800">
        {hits.map((h) => (
          <li key={h.resourceId} className="flex items-start gap-2.5 px-3 py-2">
            <TypeIcon type={h.type} size={14} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <Link to={`/cloud-map/catalog?resource=${encodeURIComponent(h.resourceId)}`} className="block truncate text-[13px] text-zinc-100 hover:underline">
                {h.name}
              </Link>
              <div className="text-xs text-zinc-500">{h.reason}</div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
