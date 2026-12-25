// /logs/pipelines/new and /logs/pipelines/:id: edit a pipeline's filter and ordered processors
// with a live preview of the unsaved draft.
import { LOG_PROCESSOR_LABELS, type LogPipeline, type LogPipelineInput, type LogProcessor, type LogProcessorType } from '@shared/logs';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Braces,
  ChevronDown,
  Copy,
  Filter,
  ListPlus,
  MoreHorizontal,
  Plus,
  Search,
  Trash2,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { CopyButton, EmptyState, ErrorState, LoadingState } from '../../components/data';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { Field, FormGrid, Input, Textarea, Toggle } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { logsApi, usePipeline } from './api';
import { LogsHeader } from './common';
import { PreviewPanel, previewErrors, usePipelinePreview, type PreviewSettings } from './PipelinePreview';
import {
  cleanProcessor,
  defaultProcessor,
  pipelineFromJson,
  PROCESSOR_GROUPS,
  PROCESSOR_INFO,
  ProcessorFields,
  processorFromJson,
  processorLabel,
  processorProblem,
  processorSummary,
  QueryInput,
  queryProblem,
} from './processors';
import { pipelineTemplate } from './templates';

interface Item {
  key: string;
  processor: LogProcessor;
}

interface Draft {
  name: string;
  filter: string;
  enabled: boolean;
  items: Item[];
}

let keySeq = 0;
const toItem = (processor: LogProcessor): Item => ({ key: `p${++keySeq}`, processor });

const toDraft = (p: LogPipelineInput): Draft => ({ name: p.name, filter: p.filter ?? '', enabled: p.enabled ?? true, items: (p.processors ?? []).map(toItem) });

const toInput = (d: Draft): Required<LogPipelineInput> => ({
  name: d.name.trim(),
  filter: d.filter.trim(),
  enabled: d.enabled,
  processors: d.items.map((i) => cleanProcessor(i.processor)),
});

const BLANK: LogPipelineInput = { name: '', filter: '', enabled: true, processors: [] };

export default function PipelineEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  if (id) return <ExistingPipeline id={id} />;
  const template = pipelineTemplate(params.get('template'));
  return <PipelineEditor key={`new:${template?.key ?? ''}`} initial={template?.pipeline ?? BLANK} samples={template?.samples} />;
}

function ExistingPipeline({ id }: { id: string }) {
  const query = usePipeline(id);
  if (query.data) return <PipelineEditor key={id} pipeline={query.data} initial={query.data} />;
  const missing = query.error instanceof ApiError && query.error.status === 404;
  return (
    <>
      <LogsHeader tab="pipelines" />
      <Card>
        {query.isLoading ? (
          <LoadingState label="Loading pipeline…" />
        ) : missing ? (
          <EmptyState
            title="Pipeline not found"
            description="It may have been deleted."
            action={
              <ButtonLink to="/logs/pipelines" size="sm" icon={<ArrowLeft />}>
                All pipelines
              </ButtonLink>
            }
          />
        ) : (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        )}
      </Card>
    </>
  );
}

function PipelineEditor({ pipeline, initial, samples }: { pipeline?: LogPipeline; initial: LogPipelineInput; samples?: string[] }) {
  const admin = useCan('admin');
  const readOnly = !admin;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [draft, setDraft] = useState(() => toDraft(initial));
  const [baseline, setBaseline] = useState(() => JSON.stringify(toInput(toDraft(initial))));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [previewSettings, setPreviewSettings] = useState<PreviewSettings>(() => ({ mode: 'recent', query: '', samples: (samples ?? []).join('\n'), limit: 10 }));

  const title = pipeline ? draft.name.trim() || pipeline.name : 'New pipeline';
  useDocumentTitle(`${title} · Log pipelines`);

  const input = useMemo(() => toInput(draft), [draft]);
  const dirty = JSON.stringify(input) !== baseline;
  const nameProblem = input.name ? null : 'Give the pipeline a name';
  const filterProblem = queryProblem(draft.filter);
  const problems = useMemo(() => draft.items.map((i) => processorProblem(i.processor)), [draft.items]);
  const problemCount = (nameProblem ? 1 : 0) + (filterProblem ? 1 : 0) + problems.filter(Boolean).length;

  const previewInput = useMemo(() => ({ filter: input.filter, processors: input.processors }), [input]);
  const preview = usePipelinePreview(previewInput, previewSettings, admin, problems.some(Boolean));
  const errorsByProcessor = useMemo(() => previewErrors(preview.query.data?.results), [preview.query.data]);

  const save = useMutation({
    mutationFn: (body: Required<LogPipelineInput>) => (pipeline ? logsApi.updatePipeline(pipeline.id, body) : logsApi.createPipeline(body)),
    onSuccess: (saved, body) => {
      qc.setQueryData(['logs', 'pipelines', saved.id], saved);
      void qc.invalidateQueries({ queryKey: ['logs', 'pipelines'], exact: true });
      setBaseline(JSON.stringify(body));
      if (pipeline) {
        toast.success('Pipeline saved');
      } else {
        toast.success('Pipeline created');
        navigate(`/logs/pipelines/${saved.id}`, { replace: true });
      }
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => logsApi.deletePipeline(id),
    onSuccess: (_data, id) => {
      navigate('/logs/pipelines');
      qc.removeQueries({ queryKey: ['logs', 'pipelines', id], exact: true });
      void qc.invalidateQueries({ queryKey: ['logs', 'pipelines'], exact: true });
      toast.success('Pipeline deleted');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = useCallback(() => {
    if (readOnly || save.isPending) return;
    if (problemCount > 0) {
      setAttempted(true);
      const first = problems.findIndex(Boolean);
      if (first >= 0 && !nameProblem && !filterProblem) {
        const key = draft.items[first]!.key;
        setExpanded((s) => new Set(s).add(key));
        setScrollTo(key);
      }
      toast.error(nameProblem ?? (filterProblem ? `Filter: ${filterProblem}` : `Processor ${first + 1}: ${problems[first]}`));
      return;
    }
    if (pipeline && !dirty) return;
    save.mutate(input);
  }, [readOnly, save, problemCount, problems, nameProblem, filterProblem, draft.items, pipeline, dirty, input]);

  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  }, [submit]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!dirty || readOnly) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty, readOnly]);

  const setItems = (fn: (items: Item[]) => Item[]) => setDraft((d) => ({ ...d, items: fn(d.items) }));
  const updateProcessor = (key: string, processor: LogProcessor) => setItems((items) => items.map((i) => (i.key === key ? { ...i, processor } : i)));
  const toggleExpanded = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const insert = (at: number, processor: LogProcessor) => {
    const item = toItem(processor);
    setItems((items) => [...items.slice(0, at), item, ...items.slice(at)]);
    setExpanded((s) => new Set(s).add(item.key));
    setScrollTo(item.key);
  };
  const move = (from: number, to: number) =>
    setItems((items) => {
      if (to < 0 || to >= items.length) return items;
      const next = [...items];
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it!);
      return next;
    });

  const discard = async () => {
    const ok = await confirmDialog({ title: 'Discard changes?', message: 'Your unsaved changes to this pipeline will be lost.', confirmLabel: 'Discard', danger: true });
    if (!ok) return;
    setDraft(toDraft(JSON.parse(baseline) as LogPipelineInput));
    setExpanded(new Set());
  };

  const askDelete = async () => {
    if (!pipeline) return;
    const ok = await confirmDialog({
      title: `Delete “${pipeline.name}”?`,
      message: 'Its processors stop running immediately. Logs that were already stored are not changed.',
      confirmLabel: 'Delete pipeline',
      danger: true,
    });
    if (ok) remove.mutate(pipeline.id);
  };

  const allExpanded = draft.items.length > 0 && draft.items.every((i) => expanded.has(i.key));

  return (
    <>
      <LogsHeader tab="pipelines" />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link to="/logs/pipelines" className="flex shrink-0 items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
            <ArrowLeft className="size-3.5" /> Pipelines
          </Link>
          <span className="text-zinc-700">/</span>
          <h2 className="truncate text-[15px] font-semibold text-zinc-100">{title}</h2>
          {!draft.enabled && <span className="rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Disabled</span>}
          {dirty && !readOnly && pipeline && (
            <span className="flex items-center gap-1.5 text-xs text-amber-300/90">
              <span className="size-1.5 rounded-full bg-amber-400" /> Unsaved changes
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {readOnly ? (
            <span className="text-xs text-zinc-500">Read only — admins can edit pipelines.</span>
          ) : (
            <>
              {problemCount > 0 && (dirty || !pipeline) && (
                <span className="flex items-center gap-1 text-xs text-rose-300">
                  <TriangleAlert className="size-3.5" />
                  {problemCount} problem{problemCount === 1 ? '' : 's'} to fix
                </span>
              )}
              {dirty && pipeline && (
                <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => void discard()}>
                  Discard
                </Button>
              )}
              <Button size="sm" variant="primary" onClick={submit} loading={save.isPending} disabled={Boolean(pipeline) && !dirty} title={`${pipeline ? 'Save' : 'Create'} (⌘S)`}>
                {pipeline ? 'Save changes' : 'Create pipeline'}
              </Button>
            </>
          )}
          <Menu
            width="w-48"
            items={[
              { label: readOnly ? 'View as JSON' : 'Edit as JSON', icon: <Braces />, onClick: () => setJsonOpen(true) },
              ...(pipeline && !readOnly ? (['divider', { label: 'Delete pipeline', icon: <Trash2 />, danger: true, onClick: () => void askDelete() }] satisfies MenuItem[]) : []),
            ]}
            trigger={({ toggle }) => (
              <IconButton label="More actions" size="md" onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      </div>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(24rem,30rem)]">
        <div className="min-w-0 space-y-4">
          <Card className="p-4">
            <FormGrid>
              <Field label="Name" required error={attempted && nameProblem}>
                <Input value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="e.g. Nginx access logs" maxLength={200} disabled={readOnly} autoFocus={!pipeline && !draft.name} />
              </Field>
              <Field label="Filter" hint="Only logs matching this search run through the pipeline. Empty: every log.">
                <QueryInput value={draft.filter} onChange={(filter) => setDraft((d) => ({ ...d, filter }))} placeholder="All logs — e.g. source:nginx" disabled={readOnly} />
              </Field>
            </FormGrid>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-3">
              <Toggle
                checked={draft.enabled}
                onChange={(enabled) => setDraft((d) => ({ ...d, enabled }))}
                disabled={readOnly}
                label="Enabled"
                description="Disabled pipelines are skipped; their processors don’t run."
              />
              {pipeline && <PipelineStats pipeline={pipeline} />}
            </div>
          </Card>

          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-zinc-200">
                Processors <span className="font-normal text-zinc-500 tabular-nums">{draft.items.length}</span>
              </h3>
              <div className="flex items-center gap-1.5">
                {draft.items.length > 0 && (
                  <Button size="xs" variant="ghost" onClick={() => setExpanded(allExpanded ? new Set() : new Set(draft.items.map((i) => i.key)))}>
                    {allExpanded ? 'Collapse all' : 'Expand all'}
                  </Button>
                )}
                {!readOnly && (
                  <Button size="xs" icon={<Plus />} onClick={() => setAdding(draft.items.length)}>
                    Add processor
                  </Button>
                )}
              </div>
            </div>
            {draft.items.length === 0 ? (
              <Card>
                <EmptyState
                  compact
                  icon={<ListPlus />}
                  title="No processors yet"
                  description="Processors run in order on every log matching the filter: parse raw text into attributes, remap fields, enrich, redact or drop logs."
                  action={
                    !readOnly && (
                      <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(0)}>
                        Add a processor
                      </Button>
                    )
                  }
                />
              </Card>
            ) : (
              <ol className="space-y-2">
                {draft.items.map((it, i) => (
                  <ProcessorCard
                    key={it.key}
                    index={i}
                    count={draft.items.length}
                    processor={it.processor}
                    problem={problems[i] ?? null}
                    previewError={errorsByProcessor.get(i)}
                    expanded={expanded.has(it.key)}
                    scroll={scrollTo === it.key}
                    onScrolled={() => setScrollTo(null)}
                    readOnly={readOnly}
                    onToggle={() => toggleExpanded(it.key)}
                    onChange={(p) => updateProcessor(it.key, p)}
                    onMove={(to) => move(i, to)}
                    onDuplicate={() => insert(i + 1, structuredClone(it.processor))}
                    onInsertBelow={() => setAdding(i + 1)}
                    onDelete={() => setItems((items) => items.filter((x) => x.key !== it.key))}
                  />
                ))}
                {!readOnly && (
                  <li>
                    <button
                      type="button"
                      onClick={() => setAdding(draft.items.length)}
                      className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 py-2.5 text-xs text-zinc-500 transition-colors hover:border-zinc-600 hover:text-zinc-200"
                    >
                      <Plus className="size-3.5" /> Add processor
                    </button>
                  </li>
                )}
              </ol>
            )}
          </div>
        </div>

        <div className="min-w-0 xl:sticky xl:top-[4.5rem]">
          {admin ? (
            <PreviewPanel settings={previewSettings} onSettings={setPreviewSettings} preview={preview} filter={draft.filter} />
          ) : (
            <Card>
              <EmptyState compact icon={<Search />} title="Preview" description="Only admins can run pipeline previews." />
            </Card>
          )}
        </div>
      </div>

      <AddProcessorModal
        open={adding !== null}
        onClose={() => setAdding(null)}
        onPick={(type) => {
          insert(adding ?? draft.items.length, defaultProcessor(type));
          setAdding(null);
        }}
      />
      <PipelineJsonModal
        open={jsonOpen}
        onClose={() => setJsonOpen(false)}
        value={input}
        readOnly={readOnly}
        onApply={(next) => {
          setDraft(toDraft(next));
          setExpanded(new Set());
          setJsonOpen(false);
        }}
      />
    </>
  );
}

function PipelineStats({ pipeline: { stats } }: { pipeline: LogPipeline }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500" title="Counted since the last restart">
      <span>
        <span className="font-medium text-zinc-200 tabular-nums" title={formatNumber(stats.processed)}>
          {formatCompact(stats.processed)}
        </span>{' '}
        processed
      </span>
      <span>
        <span className={clsx('font-medium tabular-nums', stats.dropped ? 'text-amber-300' : 'text-zinc-200')}>{formatCompact(stats.dropped)}</span> dropped
      </span>
      <span>
        <span className={clsx('font-medium tabular-nums', stats.errors ? 'text-rose-300' : 'text-zinc-200')}>{formatCompact(stats.errors)}</span> errors
      </span>
      {stats.lastError && (
        <span className="flex max-w-md min-w-0 items-center gap-1 text-rose-300/90" title={stats.lastError}>
          <TriangleAlert className="size-3 shrink-0" />
          <span className="truncate">{stats.lastError}</span>
        </span>
      )}
    </div>
  );
}

function ProcessorCard({
  index,
  count,
  processor: p,
  problem,
  previewError,
  expanded,
  scroll,
  onScrolled,
  readOnly,
  onToggle,
  onChange,
  onMove,
  onDuplicate,
  onInsertBelow,
  onDelete,
}: {
  index: number;
  count: number;
  processor: LogProcessor;
  problem: string | null;
  previewError: { count: number; first: string } | undefined;
  expanded: boolean;
  scroll: boolean;
  onScrolled: () => void;
  readOnly: boolean;
  onToggle: () => void;
  onChange: (p: LogProcessor) => void;
  onMove: (to: number) => void;
  onDuplicate: () => void;
  onInsertBelow: () => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const [json, setJson] = useState(false);
  const info = PROCESSOR_INFO[p.type];
  const Icon = info.icon;
  const disabled = p.enabled === false;

  useEffect(() => {
    if (!scroll) return;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    onScrolled();
  }, [scroll, onScrolled]);

  const items: MenuItem[] = [
    { label: json ? 'Edit with the form' : 'Edit as JSON', icon: <Braces />, onClick: () => (setJson((j) => !j), !expanded && onToggle()) },
    { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
    { label: 'Add processor below', icon: <ListPlus />, onClick: onInsertBelow },
    'divider',
    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete },
  ];

  return (
    <li
      ref={ref}
      className={clsx(
        'scroll-mt-20 rounded-lg border bg-zinc-900/40 transition-colors',
        problem ? 'border-rose-500/40' : expanded ? 'border-zinc-700' : 'border-zinc-800 hover:border-zinc-700',
      )}
    >
      <div className="flex items-center gap-2.5 px-3 py-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-zinc-800 text-[10px] font-medium text-zinc-400 tabular-nums">{index + 1}</span>
        <button type="button" onClick={onToggle} aria-expanded={expanded} className={clsx('flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left', disabled && 'opacity-50')}>
          <Icon className="size-4 shrink-0 text-zinc-500" />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="truncate text-[13px] font-medium text-zinc-100">{processorLabel(p)}</span>
              {p.name?.trim() && <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline">{LOG_PROCESSOR_LABELS[p.type]}</span>}
            </span>
            <span className={clsx('block truncate font-mono text-[11px]', problem ? 'text-rose-300' : 'text-zinc-500')}>{problem ?? processorSummary(p)}</span>
          </span>
        </button>
        {p.filter?.trim() && (
          <span title={`Only for logs matching: ${p.filter}`} className="hidden shrink-0 items-center gap-1 rounded bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400 md:flex">
            <Filter className="size-2.5" /> filtered
          </span>
        )}
        {previewError && (
          <span title={previewError.first} className="flex shrink-0 items-center gap-1 rounded bg-rose-500/10 px-1.5 py-px text-[10px] font-medium text-rose-300">
            <TriangleAlert className="size-2.5" />
            {previewError.count} preview error{previewError.count === 1 ? '' : 's'}
          </span>
        )}
        <span className="flex shrink-0" title={disabled ? 'Disabled' : 'Enabled'}>
          <Toggle size="sm" checked={!disabled} onChange={(on) => onChange({ ...p, enabled: on ? undefined : false })} disabled={readOnly} />
        </span>
        {!readOnly && (
          <div className="flex shrink-0 items-center">
            <IconButton label="Move up" size="sm" disabled={index === 0} onClick={() => onMove(index - 1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label="Move down" size="sm" disabled={index === count - 1} onClick={() => onMove(index + 1)}>
              <ArrowDown />
            </IconButton>
            <Menu
              width="w-52"
              items={items}
              trigger={({ toggle }) => (
                <IconButton label="Processor actions" size="sm" onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
            />
          </div>
        )}
        <IconButton label={expanded ? 'Collapse' : 'Expand'} size="sm" onClick={onToggle}>
          <ChevronDown className={clsx('transition-transform', expanded && 'rotate-180')} />
        </IconButton>
      </div>
      {expanded && (
        <div className="space-y-4 border-t border-zinc-800 px-4 py-3.5">
          {json && !readOnly ? (
            <ProcessorJson
              processor={p}
              onApply={(next) => {
                onChange(next);
                setJson(false);
              }}
              onCancel={() => setJson(false)}
            />
          ) : (
            <>
              <p className="text-xs leading-relaxed text-zinc-500">{info.description}</p>
              <FormGrid>
                <Field label="Name">
                  <Input inputSize="sm" value={p.name ?? ''} onChange={(e) => onChange({ ...p, name: e.target.value || undefined })} placeholder={LOG_PROCESSOR_LABELS[p.type]} maxLength={200} disabled={readOnly} />
                </Field>
                <Field label="Only for logs matching" hint="Optional; empty runs on every log of the pipeline.">
                  <QueryInput value={p.filter ?? ''} onChange={(filter) => onChange({ ...p, filter: filter || undefined })} placeholder="All logs in the pipeline" disabled={readOnly} />
                </Field>
              </FormGrid>
              <ErrorBoundary resetKey={JSON.stringify(p)}>
                <ProcessorFields processor={p} onChange={onChange} readOnly={readOnly} />
              </ErrorBoundary>
            </>
          )}
          {previewError && (
            <p className="flex items-start gap-1.5 text-xs text-rose-300">
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              <span>
                Preview: {previewError.first}
                {previewError.count > 1 && ` (and ${previewError.count - 1} more)`}
              </span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function ProcessorJson({ processor, onApply, onCancel }: { processor: LogProcessor; onApply: (p: LogProcessor) => void; onCancel: () => void }) {
  const [text, setText] = useState(() => JSON.stringify(processor, null, 2));
  const [error, setError] = useState<string | null>(null);
  const apply = () => {
    try {
      onApply(processorFromJson(JSON.parse(text)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="space-y-2">
      <Textarea
        mono
        rows={Math.min(22, Math.max(6, text.split('\n').length + 1))}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        spellCheck={false}
        aria-invalid={Boolean(error)}
        className="text-[11px]"
      />
      {error && <p className="text-xs text-rose-300">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" onClick={apply}>
          Apply JSON
        </Button>
      </div>
    </div>
  );
}

function AddProcessorModal({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (type: LogProcessorType) => void }) {
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (open) setSearch('');
  }, [open]);
  const needle = search.trim().toLowerCase();
  const types = (Object.keys(PROCESSOR_INFO) as LogProcessorType[]).filter(
    (t) => !needle || LOG_PROCESSOR_LABELS[t].toLowerCase().includes(needle) || PROCESSOR_INFO[t].description.toLowerCase().includes(needle) || t.includes(needle),
  );
  return (
    <Modal open={open} onClose={onClose} title="Add a processor" description="Processors run in order on every log that matches the pipeline filter." size="lg">
      <Input
        leading={<Search />}
        placeholder="Search processors"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && types.length > 0) {
            e.preventDefault();
            onPick(types[0]!);
          }
        }}
        className="mb-4"
      />
      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        {PROCESSOR_GROUPS.map((group) => {
          const inGroup = types.filter((t) => PROCESSOR_INFO[t].group === group);
          if (!inGroup.length) return null;
          return (
            <section key={group}>
              <h4 className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{group}</h4>
              <div className="grid gap-2 sm:grid-cols-2">
                {inGroup.map((t) => {
                  const Icon = PROCESSOR_INFO[t].icon;
                  return (
                    <button
                      key={t}
                      type="button"
                      onClick={() => onPick(t)}
                      className="group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-accent-300">
                        <Icon className="size-3.5" />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium text-zinc-100">{LOG_PROCESSOR_LABELS[t]}</span>
                        <span className="mt-0.5 block text-xs leading-snug text-zinc-500">{PROCESSOR_INFO[t].description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
        {types.length === 0 && <p className="py-6 text-center text-xs text-zinc-500">No processor matches “{search}”.</p>}
      </div>
    </Modal>
  );
}

function PipelineJsonModal({
  open,
  onClose,
  value,
  readOnly,
  onApply,
}: {
  open: boolean;
  onClose: () => void;
  value: Required<LogPipelineInput>;
  readOnly: boolean;
  onApply: (input: LogPipelineInput) => void;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const formatted = useMemo(() => JSON.stringify(value, null, 2), [value]);
  useEffect(() => {
    if (open) {
      setText(formatted);
      setError(null);
    }
    // Reset only when the modal opens, not while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const apply = () => {
    try {
      onApply(pipelineFromJson(text));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Pipeline JSON"
      description={readOnly ? 'The pipeline definition, for copying to another Opsvorn.' : 'Paste a pipeline definition or edit it directly. Changes apply to the draft; save to keep them.'}
      size="lg"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <CopyButton text={text} label="Copy JSON" />
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={onClose}>
              {readOnly ? 'Close' : 'Cancel'}
            </Button>
            {!readOnly && (
              <Button size="sm" variant="primary" onClick={apply}>
                Apply to draft
              </Button>
            )}
          </div>
        </div>
      }
    >
      <Textarea
        mono
        rows={22}
        value={text}
        readOnly={readOnly}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        spellCheck={false}
        aria-invalid={Boolean(error)}
        className="text-[11px]"
      />
      {error && <p className="mt-2 text-xs text-rose-300">{error}</p>}
    </Modal>
  );
}
