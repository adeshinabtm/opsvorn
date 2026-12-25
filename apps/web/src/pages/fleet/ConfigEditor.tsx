import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  FLEET_CONFIG_KIND_AGENTS,
  FLEET_CONFIG_KIND_LABELS,
  FLEET_CONFIG_KINDS,
  FLEET_CONFIG_STARTERS,
  type FleetConfigDetail,
  type FleetConfigIssue,
  type FleetConfigKind,
  type FleetConfigVersion,
  type FleetSelector,
} from '@shared/fleet';
import { clsx } from 'clsx';
import { CircleCheck, CircleX, Eye, FileCode2, GitCompare, History, LoaderCircle, Rocket, RotateCcw, Save, Trash2, TriangleAlert } from 'lucide-react';
import { useMemo, useRef, useState, type KeyboardEvent, type Ref, type RefObject } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard, Tabs } from '../../components/data';
import { Field, Input, KeyValueEditor, NumberInput, Select, Textarea } from '../../components/form';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEY, previewConfig, useConfigDiff, useCreateConfig, useDeleteConfig, useFleetAgents, useFleetConfig, useUpdateConfig, validateConfig, type SavedConfig } from './api';
import { cleanSelector, DiffView, IssuesList, RolloutStatusBadge, SelectorEditor, shortHash, useParam } from './util';

interface Draft {
  name: string;
  description: string;
  priority: number;
  selector: FleetSelector;
  variables: Record<string, string>;
  body: string;
}

const isConfigKind = (v: string): v is FleetConfigKind => (FLEET_CONFIG_KINDS as readonly string[]).includes(v);

const draftOf = (d: FleetConfigDetail): Draft => ({
  name: d.config.name,
  description: d.config.description,
  priority: d.config.priority,
  selector: d.config.selector,
  variables: d.config.variables,
  body: d.body,
});

const starterDraft = (kind: FleetConfigKind): Draft => ({
  name: '',
  description: '',
  priority: 0,
  selector: { kinds: [...FLEET_CONFIG_KIND_AGENTS[kind]] },
  variables: { ...FLEET_CONFIG_STARTERS[kind].variables },
  body: FLEET_CONFIG_STARTERS[kind].body,
});

/** `/fleet/configs/new` and `/fleet/configs/:id`. */
export default function ConfigEditorPage() {
  const { id } = useParams();
  const [kindParam] = useParam('kind', 'collector');
  if (!id || id === 'new') {
    const kind = isConfigKind(kindParam) ? kindParam : 'collector';
    return <ConfigForm key={`new:${kind}`} kind={kind} />;
  }
  return <ExistingConfig id={id} />;
}

function ExistingConfig({ id }: { id: string }) {
  const q = useFleetConfig(id);
  return <QueryState query={q}>{(d) => <ConfigForm key={d.config.id} kind={d.config.kind} detail={d} />}</QueryState>;
}

type EditorTab = 'edit' | 'versions' | 'preview';

function ConfigForm({ kind, detail }: { kind: FleetConfigKind; detail?: FleetConfigDetail }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [, setKindParam] = useParam('kind', 'collector');
  const [tab, setTab] = useParam('tab', 'edit');
  const [base, setBase] = useState<Draft>(() => (detail ? draftOf(detail) : starterDraft(kind)));
  const [draft, setDraft] = useState<Draft>(base);
  const [message, setMessage] = useState('');
  // Remounts the uncontrolled editors (key/value rows) after a reset.
  const [rev, setRev] = useState(0);
  const editor = useRef<YamlEditorHandle>(null);
  useDocumentTitle(detail ? `${detail.config.name} · Fleet` : 'New configuration · Fleet');

  const reset = (d: Draft) => {
    setBase(d);
    setDraft(d);
    setMessage('');
    setRev((r) => r + 1);
  };
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(base);
  const templateDirty = draft.body !== base.body || JSON.stringify(draft.variables) !== JSON.stringify(base.variables);

  const validationInput = useDebounced(JSON.stringify({ kind, body: draft.body, variables: draft.variables }), 350);
  const validation = useQuery({
    queryKey: [KEY, 'validate', validationInput],
    queryFn: () => validateConfig(JSON.parse(validationInput) as Parameters<typeof validateConfig>[0]),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  });
  const issues = validation.data?.issues ?? [];
  const errors = issues.filter((i) => i.level === 'error').length;

  const create = useCreateConfig((d) => navigate(`/fleet/configs/${d.config.id}`, { replace: true }));
  const update = useUpdateConfig(detail?.config.id ?? '', (d: SavedConfig) => reset(draftOf(d)));
  const del = useDeleteConfig(() => navigate('/fleet/configs'));
  const saving = create.isPending || update.isPending;

  const save = () => {
    if (!draft.name.trim()) {
      toast.error('Name the configuration');
      return;
    }
    const body = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      selector: cleanSelector(draft.selector),
      variables: draft.variables,
      priority: draft.priority,
      body: draft.body,
      message: message.trim() || undefined,
    };
    if (detail) update.mutate(body);
    else create.mutate({ ...body, kind });
  };

  const c = detail?.config;
  const header = (
    <PageHeader
      back={{ to: '/fleet/configs', label: 'Configurations' }}
      icon={<FileCode2 />}
      title={c ? c.name : `New ${FLEET_CONFIG_KIND_LABELS[kind].toLowerCase()} configuration`}
      description={c ? c.description || undefined : 'A versioned YAML template. {{ variables }} fill in from the configuration and from each agent.'}
      meta={
        c && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="neutral">{FLEET_CONFIG_KIND_LABELS[c.kind]}</Badge>
            <Badge tone="accent">v{c.currentVersion}</Badge>
            {c.deployedVersion !== null ? <Badge tone="emerald">v{c.deployedVersion} deployed</Badge> : <Badge tone="slate">Not rolled out</Badge>}
            <span className="text-xs text-zinc-500">
              {c.matching} matching agent{c.matching === 1 ? '' : 's'}
            </span>
          </div>
        )
      }
      actions={
        c &&
        canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            {c.activeRollout ? (
              <Link to={`/fleet/rollouts/${c.activeRollout.id}`} className="inline-flex items-center gap-2 text-xs text-zinc-300 hover:text-zinc-100">
                {c.activeRollout.name} <RolloutStatusBadge status={c.activeRollout.status} />
              </Link>
            ) : c.matching > 0 && c.deployedVersion === c.currentVersion && (c.states.applied ?? 0) >= c.matching ? (
              <span className="text-xs text-zinc-500">Every matching agent runs v{c.currentVersion}</span>
            ) : (
              <ButtonLink size="sm" variant="secondary" icon={<Rocket />} to={`/fleet/rollouts?new=1&config=${c.id}`}>
                Roll out v{c.currentVersion}
              </ButtonLink>
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 />}
              loading={del.isPending}
              onClick={async () => {
                const ok = await confirmDialog({
                  title: `Delete ${c.name}?`,
                  message: 'Its versions go with it. Agents keep running what they have, but Opsvorn stops managing their configuration.',
                  confirmLabel: 'Delete',
                  danger: true,
                  typeToConfirm: c.name,
                });
                if (ok) del.mutate(c.id);
              }}
            >
              Delete
            </Button>
          </div>
        )
      }
    />
  );

  return (
    <div className="pb-20">
      {header}
      {detail && (
        <Tabs
          className="mb-5"
          value={tab as EditorTab}
          onChange={(t) => setTab(t)}
          tabs={[
            { value: 'edit', label: 'Template', icon: <FileCode2 className="size-3.5" /> },
            { value: 'versions', label: 'Versions', count: detail.versions.length, icon: <History className="size-3.5" /> },
            { value: 'preview', label: 'Preview', icon: <Eye className="size-3.5" /> },
          ]}
        />
      )}
      {(!detail || tab === 'edit') && (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
          <div className="flex min-w-0 flex-col gap-5">
            <SectionCard
              title="Template"
              icon={<FileCode2 />}
              actions={<ValidationPill pending={validation.isFetching || validationInput !== JSON.stringify({ kind, body: draft.body, variables: draft.variables })} errors={errors} warnings={issues.length - errors} />}
            >
              <YamlEditor ref={editor} value={draft.body} onChange={(v) => set('body', v)} issues={issues} readOnly={!canEdit} />
              <div className="mt-3 flex flex-col gap-2">
                <IssuesList issues={issues} onSelect={(it) => it.line && editor.current?.focusLine(it.line)} />
                {validation.data && validation.data.variables.length > 0 && (
                  <p className="text-[11px] text-zinc-500">
                    Uses{' '}
                    {validation.data.variables.map((v, i) => (
                      <span key={v}>
                        {i > 0 && ', '}
                        <code className="text-zinc-300">{v}</code>
                      </span>
                    ))}
                  </p>
                )}
              </div>
            </SectionCard>
            <SectionCard title="Applies to" description="Agents this configuration is assigned to by rollouts. When several match, the highest priority wins.">
              <fieldset disabled={!canEdit} className="min-w-0">
                <SelectorEditor key={rev} value={draft.selector} onChange={(v) => set('selector', v)} kinds={FLEET_CONFIG_KIND_AGENTS[kind]} />
              </fieldset>
            </SectionCard>
          </div>
          <div className="flex min-w-0 flex-col gap-5">
            <SectionCard title="Settings">
              <div className="flex flex-col gap-4">
                <Field label="Name" required>
                  <Input value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder={kind === 'collector' ? 'Edge collectors' : kind === 'sdk' ? 'Checkout SDK settings' : 'Runner defaults'} disabled={!canEdit} />
                </Field>
                <Field label="Description">
                  <Textarea rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} placeholder="What it is for" disabled={!canEdit} />
                </Field>
                {!detail && (
                  <Field label="Kind" hint="Can't be changed later">
                    <Select
                      value={kind}
                      onChange={(e) => setKindParam(e.target.value)}
                      options={FLEET_CONFIG_KINDS.map((k) => ({ value: k, label: FLEET_CONFIG_KIND_LABELS[k] }))}
                    />
                  </Field>
                )}
                <Field label="Priority" hint="Higher wins when several configurations match an agent">
                  <NumberInput value={draft.priority} onChange={(n) => set('priority', n ?? 0)} min={-1000} max={1000} disabled={!canEdit} />
                </Field>
              </div>
            </SectionCard>
            <SectionCard
              title="Variables"
              description={
                <>
                  Fill <code className="whitespace-nowrap text-zinc-300">{'{{ name }}'}</code> in the template. Agent fields like <code className="whitespace-nowrap text-zinc-300">{'{{ agent.host }}'}</code> fill in per agent.
                </>
              }
            >
              <fieldset disabled={!canEdit} className="min-w-0">
                <KeyValueEditor key={rev} value={draft.variables} onChange={(v) => set('variables', v)} keyPlaceholder="name" valuePlaceholder="value" addLabel="Add a variable" />
              </fieldset>
            </SectionCard>
          </div>
        </div>
      )}
      {detail && tab === 'versions' && (
        <VersionsTab
          detail={detail}
          canEdit={canEdit}
          onRestore={(v) => {
            setDraft((d) => ({ ...d, body: v.body ?? d.body, variables: v.variables ?? d.variables }));
            setMessage(`Restore v${v.version}`);
            setRev((r) => r + 1);
            setTab('edit');
            toast.success(`Loaded v${v.version} into the editor; save to make it v${detail.config.currentVersion + 1}`);
          }}
        />
      )}
      {detail && tab === 'preview' && <PreviewTab detail={detail} kind={kind} draft={draft} templateDirty={templateDirty} />}

      {canEdit && (dirty || !detail) && (
        <div data-bottom-bar className="fixed inset-x-0 bottom-4 z-30 flex justify-center px-4 lg:pl-60">
          <div className="flex w-full max-w-3xl animate-pop-in flex-wrap items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 shadow-2xl shadow-black/60 backdrop-blur">
            <span className="text-xs text-zinc-400">
              {detail ? (templateDirty ? `Unsaved changes · saving makes v${detail.config.currentVersion + 1}` : 'Unsaved settings') : 'New configuration'}
            </span>
            {(templateDirty || !detail) && (
              <Input inputSize="sm" className="min-w-40 flex-1" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="What changed? (optional)" />
            )}
            <span className="flex-1" />
            {detail && (
              <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={() => reset(base)}>
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" icon={<Save />} loading={saving} onClick={save} title={errors ? 'Saved with errors: fix them before rolling it out' : undefined}>
              {detail ? 'Save' : 'Create configuration'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function ValidationPill({ pending, errors, warnings }: { pending: boolean; errors: number; warnings: number }) {
  if (pending)
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
        <LoaderCircle className="size-3.5 animate-spin" /> Checking…
      </span>
    );
  if (errors)
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-rose-300">
        <CircleX className="size-3.5" /> {errors} error{errors === 1 ? '' : 's'}
        {warnings > 0 && <span className="text-amber-300">· {warnings} warning{warnings === 1 ? '' : 's'}</span>}
      </span>
    );
  if (warnings)
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-amber-300">
        <TriangleAlert className="size-3.5" /> {warnings} warning{warnings === 1 ? '' : 's'}
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-emerald-300">
      <CircleCheck className="size-3.5" /> Valid
    </span>
  );
}

// ---------------------------------------------------------------------------------- YAML editor

interface YamlEditorHandle {
  focusLine: (line: number) => void;
}

const LINE_PX = 20;

/** A plain textarea with a line gutter that marks lines with problems. Tab inserts two spaces. */
function YamlEditor({
  value,
  onChange,
  issues,
  readOnly,
  ref,
}: {
  value: string;
  onChange: (v: string) => void;
  issues: FleetConfigIssue[];
  readOnly?: boolean;
  ref?: Ref<YamlEditorHandle>;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const lines = value.split('\n').length;
  const marks = useMemo(() => {
    const m = new Map<number, FleetConfigIssue>();
    for (const i of issues) if (i.line && m.get(i.line)?.level !== 'error') m.set(i.line, i);
    return m;
  }, [issues]);
  const setRef = (el: HTMLTextAreaElement | null) => {
    ta.current = el;
    const handle: YamlEditorHandle = {
      focusLine: (line) => {
        const t = ta.current;
        if (!t) return;
        const parts = t.value.split('\n');
        const start = parts.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
        t.focus();
        t.setSelectionRange(start, start + (parts[line - 1]?.length ?? 0));
        t.scrollTop = Math.max(0, (line - 4) * LINE_PX);
      },
    };
    if (typeof ref === 'function') ref(handle);
    else if (ref) (ref as RefObject<YamlEditorHandle | null>).current = handle;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Tab' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || readOnly) return;
    e.preventDefault();
    const el = e.currentTarget;
    const s = el.selectionStart;
    onChange(value.slice(0, s) + '  ' + value.slice(el.selectionEnd));
    requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
  };
  return (
    <div className="flex h-[30rem] overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 font-mono text-xs focus-within:border-accent-500/60">
      <div ref={gutter} aria-hidden className="w-11 shrink-0 overflow-hidden border-r border-zinc-800/80 bg-zinc-900/40 pt-2 pb-8 text-right text-zinc-600 select-none">
        {Array.from({ length: lines }, (_, i) => {
          const m = marks.get(i + 1);
          return (
            <div
              key={i}
              title={m?.message}
              style={{ height: LINE_PX, lineHeight: `${LINE_PX}px` }}
              className={clsx('pr-2', m?.level === 'error' && 'bg-rose-500/20 text-rose-300', m?.level === 'warning' && 'bg-amber-500/15 text-amber-300')}
            >
              {i + 1}
            </div>
          );
        })}
      </div>
      <textarea
        ref={setRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onKeyDown={onKeyDown}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        wrap="off"
        aria-label="Configuration template (YAML)"
        style={{ lineHeight: `${LINE_PX}px` }}
        className="min-w-0 flex-1 resize-none bg-transparent px-3 pt-2 pb-2 text-zinc-200 caret-accent-300 outline-none"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------- versions

function VersionsTab({ detail, canEdit, onRestore }: { detail: FleetConfigDetail; canEdit: boolean; onRestore: (v: FleetConfigVersion) => void }) {
  const c = detail.config;
  const versions = detail.versions;
  const [to, setTo] = useState<number>(c.currentVersion);
  const [from, setFrom] = useState<number>(Math.max(1, c.currentVersion - 1));
  const diff = useConfigDiff(c.id, from, to);
  const [restoring, setRestoring] = useState<number | null>(null);
  const restore = async (n: number) => {
    setRestoring(n);
    try {
      onRestore(await http.get<FleetConfigVersion>(`/fleet/configs/${c.id}/versions/${n}`));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not load the version');
    } finally {
      setRestoring(null);
    }
  };
  const options = versions.map((v) => ({ value: String(v.version), label: `v${v.version}${v.version === c.deployedVersion ? ' · deployed' : ''}` }));
  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-[400px_minmax(0,1fr)]">
      <SectionCard title="History" icon={<History />} bodyClassName="p-0">
        <ol className="divide-y divide-zinc-800/70">
          {versions.map((v) => (
            <li key={v.version} className={clsx('px-4 py-3', v.version === to && 'bg-zinc-900/60')}>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-zinc-100">v{v.version}</span>
                {v.version === c.currentVersion && <Badge tone="accent">Latest</Badge>}
                {v.version === c.deployedVersion && <Badge tone="emerald">Deployed</Badge>}
                {!v.valid && <Badge tone="rose">Has errors</Badge>}
                <span className="ml-auto font-mono text-[11px] text-zinc-500">{shortHash(v.hash)}</span>
              </div>
              <p className="mt-1 text-xs text-zinc-300">{v.message}</p>
              <div className="mt-1.5 flex items-center gap-2 text-[11px] text-zinc-500">
                <RelativeTime value={v.createdAt} />
                {v.createdBy && <span>· {v.createdBy}</span>}
                <span className="flex-1" />
                {v.version > 1 && (
                  <button
                    type="button"
                    className="cursor-pointer text-accent-300 hover:text-accent-200"
                    onClick={() => {
                      setFrom(v.version - 1);
                      setTo(v.version);
                    }}
                  >
                    Changes
                  </button>
                )}
                {canEdit && v.version !== c.currentVersion && (
                  <button type="button" className="cursor-pointer text-accent-300 hover:text-accent-200 disabled:opacity-50" disabled={restoring !== null} onClick={() => void restore(v.version)}>
                    {restoring === v.version ? 'Loading…' : 'Restore'}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      </SectionCard>
      <SectionCard
        title="Compare"
        icon={<GitCompare />}
        actions={
          versions.length > 1 && (
            <div className="flex items-center gap-1.5 text-xs text-zinc-500">
              <Select inputSize="sm" className="w-36" aria-label="From version" value={String(from)} onChange={(e) => setFrom(Number(e.target.value))} options={options} />
              →
              <Select inputSize="sm" className="w-36" aria-label="To version" value={String(to)} onChange={(e) => setTo(Number(e.target.value))} options={options} />
            </div>
          )
        }
      >
        {versions.length < 2 ? (
          <p className="py-6 text-center text-xs text-zinc-500">There is only one version so far. Every save that changes the template or its variables adds one.</p>
        ) : from === to ? (
          <p className="py-6 text-center text-xs text-zinc-500">Pick two different versions.</p>
        ) : (
          <QueryState query={diff}>
            {(d) => (
              <div className="flex flex-col gap-4">
                <DiffView lines={d.lines} empty="The templates are identical" />
                {d.variables.length > 0 && (
                  <div>
                    <h4 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Variables</h4>
                    <DescriptionList
                      items={d.variables.map((v) => [
                        <code key="n">{v.name}</code>,
                        <span key="v" className="font-mono text-xs">
                          {v.before !== null && <span className="text-rose-300 line-through">{v.before || '""'}</span>}
                          {v.before !== null && v.after !== null && ' → '}
                          {v.after !== null && <span className="text-emerald-300">{v.after || '""'}</span>}
                        </span>,
                      ])}
                    />
                  </div>
                )}
              </div>
            )}
          </QueryState>
        )}
      </SectionCard>
    </div>
  );
}

// ---------------------------------------------------------------------------------- preview

function PreviewTab({ detail, kind, draft, templateDirty }: { detail: FleetConfigDetail; kind: FleetConfigKind; draft: Draft; templateDirty: boolean }) {
  const c = detail.config;
  const agents = (useFleetAgents({}).data?.agents ?? []).filter((a) => FLEET_CONFIG_KIND_AGENTS[kind].includes(a.kind));
  const [picked, setAgentId] = useState<string | null>(null);
  // Until someone picks, render for an agent that runs this configuration so agent fields are filled in.
  const agentId = picked ?? (agents.find((a) => a.config?.id === c.id) ?? agents[0])?.id ?? '';
  const [source, setSource] = useState<string>(templateDirty ? 'draft' : String(c.currentVersion));
  const draftKey = useDebounced(source === 'draft' ? JSON.stringify({ body: draft.body, variables: draft.variables }) : '', 300);
  const preview = useQuery({
    queryKey: [KEY, 'preview', c.id, agentId, source, draftKey],
    queryFn: () =>
      previewConfig(c.id, {
        agentId: agentId || undefined,
        ...(source === 'draft' ? (JSON.parse(draftKey || '{}') as { body?: string; variables?: Record<string, string> }) : { version: Number(source) }),
      }),
    placeholderData: keepPreviousData,
  });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Render for" className="w-72">
          <Select
            inputSize="sm"
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            placeholder="No agent (agent fields stay empty)"
            options={agents.map((a) => ({ value: a.id, label: `${a.name}${a.host ? ` · ${a.host}` : ''}` }))}
          />
        </Field>
        <Field label="Version" className="w-48">
          <Select
            inputSize="sm"
            value={source}
            onChange={(e) => setSource(e.target.value)}
            options={[
              ...(templateDirty ? [{ value: 'draft', label: 'Unsaved draft' }] : []),
              ...detail.versions.map((v) => ({ value: String(v.version), label: `v${v.version}${v.version === c.deployedVersion ? ' · deployed' : ''}` })),
            ]}
          />
        </Field>
        {preview.isFetching && <LoaderCircle className="mb-2 size-4 animate-spin text-zinc-500" />}
      </div>
      <QueryState query={preview}>
        {(p) => (
          <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
            <CodeBlock code={p.text} label={p.agent ? `Rendered for ${p.agent.name}` : 'Rendered'} />
            <div className="flex flex-col gap-4">
              <DescriptionList
                items={[
                  ['Hash', <span key="h" className="font-mono text-xs">{shortHash(p.hash)}</span>],
                  ['Agent', p.agent ? p.agent.name : 'None'],
                ]}
              />
              {p.missing.length > 0 && (
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Empty for this agent: {p.missing.map((m) => `{{ ${m} }}`).join(', ')}
                </div>
              )}
              <IssuesList issues={p.validation.issues} />
            </div>
          </div>
        )}
      </QueryState>
    </div>
  );
}
