// /pipelines/new and /pipelines/:id: a pipeline as a flow of processors, tested live on stored or
// pasted events, with version history.
import {
  PIPELINE_LIMITS,
  PROCESSOR_INFO,
  type PipelineInfo,
  type PipelineProcessor,
  type PipelineSignal,
  type PipelineSnapshot,
  type PipelineVersionInfo,
  type ProcessorType,
  type TestStepOutcome,
} from '@shared/pipelines';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Braces,
  ChevronDown,
  CircleCheck,
  Copy,
  Filter,
  History,
  ListPlus,
  MoreHorizontal,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Trash2,
  TriangleAlert,
  Undo2,
  Waypoints,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { CopyButton, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { Field, FormGrid, Input, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Drawer, Menu, Modal, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatPct } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEYS, pipelinesApi, usePipeline, usePipelineList, usePipelineVersions, useRecentCounts, type PipelineInput } from './api';
import { Num, PipelinesHeader, pct, PROCESSOR_ICONS, processorLabel, processorSummary, QueryInput, queryProblem, QueryText, Switch } from './common';
import { cleanProcessor, defaultProcessor, PROCESSOR_GROUPS, processorProblem, ProcessorFields } from './processors';
import { pipelineTemplate } from './templates';
import { TesterPanel, testOutcomes, usePipelineTest, type TesterSettings } from './Tester';

interface Item {
  key: string;
  processor: PipelineProcessor;
}

interface Draft {
  name: string;
  description: string;
  signal: PipelineSignal;
  filter: string;
  enabled: boolean;
  items: Item[];
}

let keySeq = 0;
const toItem = (processor: PipelineProcessor): Item => ({ key: `p${++keySeq}`, processor });

const toDraft = (p: PipelineSnapshot): Draft => ({
  name: p.name,
  description: p.description,
  signal: p.signal,
  filter: p.filter,
  enabled: p.enabled,
  items: p.processors.map(toItem),
});

const toInput = (d: Draft): PipelineInput => ({
  name: d.name.trim(),
  description: d.description.trim(),
  signal: d.signal,
  filter: d.filter.trim(),
  enabled: d.enabled,
  processors: d.items.map((i) => cleanProcessor(i.processor)),
});

const BLANK: PipelineInput = { name: '', description: '', signal: 'logs', filter: '', enabled: true, processors: [] };

const SIGNAL_ICON: Record<PipelineSignal, typeof ScrollText> = { logs: ScrollText, spans: Waypoints };

export function PipelineEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  if (id) return <ExistingPipeline id={id} />;
  const template = pipelineTemplate(params.get('template'));
  const initial = template?.pipeline ?? { ...BLANK, signal: params.get('signal') === 'spans' ? ('spans' as const) : ('logs' as const) };
  return <PipelineEditor key={`new:${template?.key ?? ''}`} initial={initial} samples={template?.samples} />;
}

function ExistingPipeline({ id }: { id: string }) {
  const query = usePipeline(id);
  if (query.data) return <PipelineEditor key={id} pipeline={query.data} initial={query.data} />;
  const missing = query.error instanceof ApiError && query.error.status === 404;
  return (
    <>
      <PipelinesHeader tab="pipelines" />
      <Card>
        {query.isLoading ? (
          <LoadingState label="Loading pipeline…" />
        ) : missing ? (
          <EmptyState
            title="Pipeline not found"
            description="It may have been deleted."
            action={
              <ButtonLink to="/pipelines?tab=pipelines" size="sm" icon={<ArrowLeft />}>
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

function PipelineEditor({ pipeline, initial, samples }: { pipeline?: PipelineInfo; initial: PipelineSnapshot; samples?: string }) {
  const admin = useCan('admin');
  const readOnly = !admin;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [saved, setSaved] = useState(pipeline);
  const [draft, setDraft] = useState(() => toDraft(initial));
  const [baseline, setBaseline] = useState(() => JSON.stringify(toInput(toDraft(initial))));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [note, setNote] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [tester, setTester] = useState<TesterSettings>(() => ({ mode: samples ? 'paste' : 'stored', query: '', limit: 10, text: samples ?? '', applyScanner: true }));

  const title = saved ? draft.name.trim() || saved.name : 'New pipeline';
  useDocumentTitle(`${title} · Data pipelines`);

  const input = useMemo(() => toInput(draft), [draft]);
  const dirty = JSON.stringify(input) !== baseline;
  const nameProblem = input.name ? null : 'Give the pipeline a name';
  const filterProblem = queryProblem(draft.filter);
  const problems = useMemo(() => draft.items.map((i) => processorProblem(i.processor, draft.signal)), [draft.items, draft.signal]);
  const problemCount = (nameProblem ? 1 : 0) + (filterProblem ? 1 : 0) + problems.filter(Boolean).length;
  const atLimit = draft.items.length >= PIPELINE_LIMITS.maxProcessors;

  const firstProblem = problems.findIndex(Boolean);
  const blocked = filterProblem ? `Filter: ${filterProblem}` : firstProblem >= 0 ? `Processor ${firstProblem + 1}: ${problems[firstProblem]}` : null;
  const testDraft = useMemo(
    () => ({ id: saved?.id, name: input.name || 'Draft', signal: input.signal, filter: input.filter, processors: input.processors }),
    [saved?.id, input],
  );
  const test = usePipelineTest(testDraft, tester, blocked);
  const outcomes = useMemo(() => testOutcomes(test.query.data), [test.query.data]);
  const counts = useRecentCounts();
  const list = usePipelineList();

  const reset = useCallback((p: PipelineInfo) => {
    setDraft((d) => ({ ...toDraft(p), items: p.processors.map((processor, i) => ({ key: d.items[i]?.key ?? `p${++keySeq}`, processor })) }));
    setBaseline(JSON.stringify(toInput(toDraft(p))));
    setSaved(p);
  }, []);

  const save = useMutation({
    mutationFn: (body: PipelineInput) => (saved ? pipelinesApi.update(saved.id, { ...body, note: note.trim() || undefined }) : pipelinesApi.create(body)),
    onSuccess: (result) => {
      qc.setQueryData(KEYS.pipeline(result.id), result);
      void qc.invalidateQueries({ queryKey: KEYS.list, exact: true });
      void qc.invalidateQueries({ queryKey: KEYS.versions(result.id) });
      setAttempted(false);
      if (saved) {
        reset(result);
        setNote('');
        toast.success(result.version === saved.version ? 'Pipeline saved' : `Saved as version ${result.version}`);
      } else {
        toast.success('Pipeline created');
        navigate(`/pipelines/${result.id}`, { replace: true });
      }
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => pipelinesApi.remove(id),
    onSuccess: (_data, id) => {
      navigate('/pipelines?tab=pipelines');
      qc.removeQueries({ queryKey: KEYS.pipeline(id) });
      void qc.invalidateQueries({ queryKey: KEYS.list, exact: true });
      toast.success('Pipeline deleted');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = useCallback(() => {
    if (readOnly || save.isPending) return;
    if (problemCount > 0) {
      setAttempted(true);
      if (firstProblem >= 0 && !nameProblem && !filterProblem) {
        const key = draft.items[firstProblem]!.key;
        setExpanded((s) => new Set(s).add(key));
        setScrollTo(key);
      }
      toast.error(nameProblem ?? (filterProblem ? `Filter: ${filterProblem}` : `Processor ${firstProblem + 1}: ${problems[firstProblem]}`));
      return;
    }
    if (saved && !dirty) return;
    save.mutate(input);
  }, [readOnly, save, problemCount, firstProblem, nameProblem, filterProblem, draft.items, problems, saved, dirty, input]);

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
  const updateProcessor = (key: string, processor: PipelineProcessor) => setItems((items) => items.map((i) => (i.key === key ? { ...i, processor } : i)));
  const toggleExpanded = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const insert = (at: number, processor: PipelineProcessor) => {
    if (atLimit) return toast.error(`A pipeline has at most ${PIPELINE_LIMITS.maxProcessors} processors`);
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
    setDraft(toDraft(JSON.parse(baseline) as PipelineSnapshot));
    setExpanded(new Set());
    setNote('');
  };

  const askDelete = async () => {
    if (!saved) return;
    const ok = await confirmDialog({
      title: `Delete “${saved.name}”?`,
      message: 'Its processors stop running right away and its version history is deleted. Events already stored are not changed.',
      confirmLabel: 'Delete pipeline',
      danger: true,
    });
    if (ok) remove.mutate(saved.id);
  };

  const pipelineCounts = saved ? counts.data?.pipelines[saved.id] : undefined;
  const earlier = saved ? (list.data ?? []).filter((p) => p.signal === draft.signal && p.enabled && p.position < saved.position && p.id !== saved.id) : [];
  const allExpanded = draft.items.length > 0 && draft.items.every((i) => expanded.has(i.key));
  const SignalIcon = SIGNAL_ICON[draft.signal];

  return (
    <>
      <PipelinesHeader tab="pipelines" />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link to="/pipelines?tab=pipelines" className="flex shrink-0 items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
            <ArrowLeft className="size-3.5" /> Pipelines
          </Link>
          <span className="text-zinc-700">/</span>
          <h2 className="truncate text-[15px] font-semibold text-zinc-100">{title}</h2>
          {saved && (
            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              className="shrink-0 cursor-pointer rounded bg-zinc-800 px-1.5 py-px text-[11px] text-zinc-400 tabular-nums hover:bg-zinc-700 hover:text-zinc-200"
              title="Version history"
            >
              v{saved.version}
            </button>
          )}
          {!draft.enabled && <span className="rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Disabled</span>}
          {dirty && !readOnly && saved && (
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-amber-300/90">
              <span className="size-1.5 rounded-full bg-amber-400" /> Unsaved changes
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {readOnly ? (
            <span className="text-xs text-zinc-500">Read only — admins can edit pipelines.</span>
          ) : (
            <>
              {problemCount > 0 && (dirty || attempted) && (
                <span className="flex items-center gap-1 text-xs text-rose-300">
                  <TriangleAlert className="size-3.5" />
                  {problemCount} problem{problemCount === 1 ? '' : 's'} to fix
                </span>
              )}
              {dirty && saved && (
                <>
                  <Input
                    inputSize="sm"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && submit()}
                    placeholder="What changed? (optional)"
                    maxLength={200}
                    aria-label="Change note"
                    className="w-56"
                  />
                  <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => void discard()}>
                    Discard
                  </Button>
                </>
              )}
              <Button size="sm" variant="primary" onClick={submit} loading={save.isPending} disabled={Boolean(saved) && !dirty} title={`${saved ? 'Save' : 'Create'} (⌘S)`}>
                {saved ? 'Save changes' : 'Create pipeline'}
              </Button>
            </>
          )}
          <Menu
            width="w-52"
            items={[
              ...(saved ? [{ label: 'Version history', icon: <History />, onClick: () => setHistoryOpen(true) } satisfies MenuItem] : []),
              { label: readOnly ? 'View as JSON' : 'Edit as JSON', icon: <Braces />, onClick: () => setJsonOpen(true) },
              ...(saved && !readOnly ? (['divider', { label: 'Delete pipeline', icon: <Trash2 />, danger: true, onClick: () => void askDelete() }] satisfies MenuItem[]) : []),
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
            <fieldset disabled={readOnly} className="min-w-0">
              <FormGrid>
                <Field label="Name" required error={attempted && nameProblem}>
                  <Input
                    value={draft.name}
                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                    placeholder="e.g. Drop debug noise"
                    maxLength={100}
                    autoFocus={!saved && !draft.name}
                  />
                </Field>
                <Field label="Signal" hint={saved ? 'Processors that only apply to logs are flagged when you switch.' : 'What this pipeline processes.'}>
                  <SegmentedControl
                    value={draft.signal}
                    onChange={(signal) => setDraft((d) => ({ ...d, signal }))}
                    options={[
                      { value: 'logs', label: 'Logs', icon: <ScrollText className="size-3.5" /> },
                      { value: 'spans', label: 'Spans', icon: <Waypoints className="size-3.5" /> },
                    ]}
                  />
                </Field>
                <Field label="Description">
                  <Input value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} placeholder="Why this pipeline exists" maxLength={500} />
                </Field>
                <Field label="Filter" hint={`Only ${draft.signal} matching this search go through the pipeline. Empty: all ${draft.signal}.`} error={attempted && filterProblem}>
                  <QueryInput
                    value={draft.filter}
                    onChange={(filter) => setDraft((d) => ({ ...d, filter }))}
                    placeholder={draft.signal === 'logs' ? 'All logs — e.g. service:checkout' : 'All spans — e.g. service:checkout kind:server'}
                  />
                </Field>
              </FormGrid>
            </fieldset>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-3">
              <Toggle
                checked={draft.enabled}
                onChange={(enabled) => setDraft((d) => ({ ...d, enabled }))}
                disabled={readOnly}
                label="Enabled"
                description="A disabled pipeline is skipped; its processors don’t run."
              />
              {saved && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500" title="Last 24 hours">
                  <span>
                    <Num value={pipelineCounts?.in} className="font-medium text-zinc-200" /> in
                  </span>
                  <span>
                    <Num value={pipelineCounts?.dropped} className={clsx('font-medium', pipelineCounts?.dropped ? 'text-amber-300' : undefined)} /> dropped
                  </span>
                  <span>
                    <span className="font-medium text-zinc-200 tabular-nums">{pipelineCounts?.in ? formatPct(pct(pipelineCounts.dropped, pipelineCounts.in), 1) : '—'}</span> reduction
                  </span>
                  <span className="text-zinc-600">24h</span>
                </div>
              )}
            </div>
          </Card>

          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-zinc-200">
                Flow <span className="font-normal text-zinc-500 tabular-nums">{draft.items.length} processor{draft.items.length === 1 ? '' : 's'}</span>
              </h3>
              <div className="flex items-center gap-1.5">
                {draft.items.length > 0 && (
                  <Button size="xs" variant="ghost" onClick={() => setExpanded(allExpanded ? new Set() : new Set(draft.items.map((i) => i.key)))}>
                    {allExpanded ? 'Collapse all' : 'Expand all'}
                  </Button>
                )}
                {!readOnly && (
                  <Button size="xs" icon={<Plus />} onClick={() => setAdding(draft.items.length)} disabled={atLimit}>
                    Add processor
                  </Button>
                )}
              </div>
            </div>

            <ol className="relative">
              <div aria-hidden className="absolute top-5 bottom-5 left-[15px] w-px bg-zinc-800" />
              <FlowStep marker={<SignalIcon className="size-3.5" />}>
                <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                  <span className="font-medium text-zinc-200 capitalize">{draft.signal} intake</span>
                  <span className="text-zinc-500">
                    after the{' '}
                    <Link to="/sensitive-data" className="text-zinc-400 hover:text-zinc-200 hover:underline">
                      sensitive data scanner
                    </Link>
                    {earlier.length > 0 && (
                      <>
                        {' '}
                        and{' '}
                        <Link to="/pipelines?tab=pipelines" className="text-zinc-400 hover:text-zinc-200 hover:underline" title={earlier.map((p) => p.name).join(', ')}>
                          {earlier.length} earlier pipeline{earlier.length === 1 ? '' : 's'}
                        </Link>
                      </>
                    )}
                  </span>
                </div>
              </FlowStep>
              <FlowGap />
              <FlowStep marker={<Filter className="size-3.5" />} tone={filterProblem ? 'rose' : undefined}>
                <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                  <span className="font-medium text-zinc-200">Filter</span>
                  <QueryText query={draft.filter} signal={draft.signal} />
                  {filterProblem && <span className="text-rose-300">{filterProblem}</span>}
                  {saved && (
                    <span className="ml-auto text-zinc-500" title="Events that matched the filter in the last 24 hours">
                      <Num value={pipelineCounts?.in} className="text-zinc-300" /> matched · 24h
                    </span>
                  )}
                </div>
              </FlowStep>
              {draft.items.length === 0 ? (
                <>
                  <FlowGap />
                  <FlowStep marker={<ListPlus className="size-3.5" />}>
                    <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-5 text-center">
                      <p className="text-[13px] font-medium text-zinc-200">No processors yet</p>
                      <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-zinc-500">
                        Processors run in order on every matching event: drop or sample noise, deduplicate, throttle, add or remove fields, or count events into metrics before they are dropped.
                      </p>
                      {!readOnly && (
                        <Button className="mt-3" size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(0)}>
                          Add a processor
                        </Button>
                      )}
                    </div>
                  </FlowStep>
                </>
              ) : (
                draft.items.map((it, i) => (
                  <ProcessorNode
                    key={it.key}
                    index={i}
                    count={draft.items.length}
                    processor={it.processor}
                    signal={draft.signal}
                    problem={problems[i] ?? null}
                    showProblem={attempted || Boolean(it.processor.id) || !expanded.has(it.key)}
                    stats={saved && it.processor.id ? counts.data?.processors[`${saved.id}/${it.processor.id}`] : undefined}
                    outcome={test.query.data && !blocked ? outcomes.get(i) : undefined}
                    expanded={expanded.has(it.key)}
                    scroll={scrollTo === it.key}
                    onScrolled={() => setScrollTo(null)}
                    readOnly={readOnly}
                    onInsertAbove={atLimit ? undefined : () => setAdding(i)}
                    onToggle={() => toggleExpanded(it.key)}
                    onChange={(p) => updateProcessor(it.key, p)}
                    onMove={(to) => move(i, to)}
                    onDuplicate={() => insert(i + 1, { ...structuredClone(it.processor), id: '' })}
                    onInsertBelow={() => setAdding(i + 1)}
                    onDelete={() => setItems((items) => items.filter((x) => x.key !== it.key))}
                  />
                ))
              )}
              <FlowGap onAdd={readOnly || atLimit || draft.items.length === 0 ? undefined : () => setAdding(draft.items.length)} always />
              <FlowStep marker={<CircleCheck className="size-3.5" />} tone="emerald">
                <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                  <span className="font-medium text-zinc-200">Kept</span>
                  <span className="text-zinc-500">
                    {draft.enabled ? 'continue to later pipelines, then quotas, indexing, ' : 'The pipeline is disabled: every event continues unchanged to quotas, indexing, '}
                    <Link to="/pipelines?tab=destinations" className="text-zinc-400 hover:text-zinc-200 hover:underline">
                      archives and forwarding
                    </Link>
                  </span>
                  {saved && (
                    <span className="ml-auto text-zinc-500" title="Events the pipeline kept in the last 24 hours">
                      <Num value={pipelineCounts?.out} className="text-zinc-300" /> out · 24h
                    </span>
                  )}
                </div>
              </FlowStep>
            </ol>
          </div>
        </div>

        <div className="min-w-0 xl:sticky xl:top-[4.5rem]">
          <TesterPanel signal={draft.signal} filter={draft.filter} settings={tester} onSettings={setTester} test={test} blocked={blocked} />
        </div>
      </div>

      <AddProcessorModal
        open={adding !== null}
        signal={draft.signal}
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
      {saved && (
        <HistoryDrawer
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          pipeline={saved}
          readOnly={readOnly}
          dirty={dirty}
          onRestored={(p) => {
            reset(p);
            setExpanded(new Set());
            setHistoryOpen(false);
          }}
          onLoad={(snapshot) => {
            setDraft(toDraft(snapshot));
            setExpanded(new Set());
            setHistoryOpen(false);
          }}
        />
      )}
    </>
  );
}

const MARKER_TONES = {
  zinc: 'border-zinc-700 text-zinc-400',
  rose: 'border-rose-500/60 text-rose-300',
  emerald: 'border-emerald-500/40 text-emerald-300',
  accent: 'border-accent-500/60 text-accent-200',
} as const;

function FlowStep({ marker, tone = 'zinc', children }: { marker: ReactNode; tone?: keyof typeof MARKER_TONES; children: ReactNode }) {
  return (
    <li className="relative flex gap-3">
      <span className={clsx('relative z-10 mt-0.5 flex size-[31px] shrink-0 items-center justify-center rounded-full border bg-zinc-950 text-[11px] font-medium tabular-nums', MARKER_TONES[tone])}>
        {marker}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

/** The edge between two flow steps, with an insert button on hover. */
function FlowGap({ onAdd, always }: { onAdd?: () => void; always?: boolean }) {
  if (!onAdd) return <li aria-hidden className="h-3" />;
  return (
    <li className="group/gap relative flex h-7 items-center">
      <button
        type="button"
        onClick={onAdd}
        title="Add a processor here"
        aria-label="Add a processor here"
        className={clsx(
          'focus-ring relative z-10 ml-[8px] flex size-4 cursor-pointer items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 transition-opacity hover:border-accent-500 hover:text-accent-200',
          always ? 'opacity-100' : 'opacity-0 group-hover/gap:opacity-100 focus-visible:opacity-100',
        )}
      >
        <Plus className="size-3" />
      </button>
      <span className={clsx('ml-5 text-[11px] text-zinc-500 transition-opacity', always ? 'opacity-0 group-hover/gap:opacity-100' : 'opacity-0 group-hover/gap:opacity-100')}>
        Add a processor here
      </span>
    </li>
  );
}

const OUTCOME_CHIPS: Array<{ outcome: TestStepOutcome; label: string; className: string }> = [
  { outcome: 'dropped', label: 'dropped', className: 'text-rose-300' },
  { outcome: 'changed', label: 'changed', className: 'text-sky-300' },
  { outcome: 'counted', label: 'counted', className: 'text-violet-300' },
  { outcome: 'kept', label: 'kept', className: 'text-emerald-300' },
];

function ProcessorNode({
  index,
  count,
  processor: p,
  signal,
  problem,
  showProblem,
  stats,
  outcome,
  expanded,
  scroll,
  onScrolled,
  readOnly,
  onInsertAbove,
  onToggle,
  onChange,
  onMove,
  onDuplicate,
  onInsertBelow,
  onDelete,
}: {
  index: number;
  count: number;
  processor: PipelineProcessor;
  signal: PipelineSignal;
  problem: string | null;
  showProblem: boolean;
  stats: { matched: number; dropped: number } | undefined;
  outcome: Partial<Record<TestStepOutcome, number>> | undefined;
  expanded: boolean;
  scroll: boolean;
  onScrolled: () => void;
  readOnly: boolean;
  onInsertAbove?: () => void;
  onToggle: () => void;
  onChange: (p: PipelineProcessor) => void;
  onMove: (to: number) => void;
  onDuplicate: () => void;
  onInsertBelow: () => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const info = PROCESSOR_INFO[p.type];
  const Icon = PROCESSOR_ICONS[p.type];
  const off = !p.enabled;
  const flagged = problem && showProblem;

  useEffect(() => {
    if (!scroll) return;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    onScrolled();
  }, [scroll, onScrolled]);

  const items: MenuItem[] = [
    { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
    { label: 'Add processor below', icon: <ListPlus />, onClick: onInsertBelow },
    'divider',
    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete },
  ];
  const chips = outcome ? OUTCOME_CHIPS.filter((c) => outcome[c.outcome]) : [];

  return (
    <>
      <FlowGap onAdd={readOnly ? undefined : onInsertAbove} />
      <FlowStep marker={index + 1} tone={flagged ? 'rose' : off ? 'zinc' : 'accent'}>
        <div
          ref={ref}
          className={clsx(
            'scroll-mt-20 rounded-lg border bg-zinc-900/40 transition-colors',
            flagged ? 'border-rose-500/40' : expanded ? 'border-zinc-700' : 'border-zinc-800 hover:border-zinc-700',
          )}
        >
          <div className="flex items-center gap-2.5 px-3 py-2">
            <button type="button" onClick={onToggle} aria-expanded={expanded} className={clsx('flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left', off && 'opacity-50')}>
              <Icon className="size-4 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-[13px] font-medium text-zinc-100">{processorLabel(p)}</span>
                  {p.name.trim() && p.name.trim() !== info.label && <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline">{info.label}</span>}
                </span>
                <span className={clsx('block truncate font-mono text-[11px]', flagged ? 'text-rose-300' : 'text-zinc-500')}>
                  {flagged ? problem : `${p.query.trim() ? `${p.query.trim()} → ` : ''}${processorSummary(p)}`}
                </span>
              </span>
            </button>
            <span className="hidden shrink-0 flex-col items-end gap-0.5 text-[11px] md:flex">
              {stats && (stats.matched > 0 || stats.dropped > 0) && (
                <span className="text-zinc-500" title="Last 24 hours">
                  <Num value={stats.matched} className="text-zinc-300" /> matched
                  {info.drops && (
                    <>
                      {' · '}
                      <Num value={stats.dropped} className={stats.dropped ? 'text-rose-300' : undefined} /> dropped
                    </>
                  )}
                </span>
              )}
              {chips.length > 0 && (
                <span className="text-zinc-600" title="In the test on the right">
                  test:{' '}
                  {chips.map((c, i) => (
                    <span key={c.outcome}>
                      {i > 0 && ', '}
                      <span className={c.className}>
                        {outcome![c.outcome]} {c.label}
                      </span>
                    </span>
                  ))}
                </span>
              )}
            </span>
            <span className="flex shrink-0">
              <Switch checked={p.enabled} onChange={(enabled) => onChange({ ...p, enabled })} disabled={readOnly} label={`${p.enabled ? 'Disable' : 'Enable'} ${processorLabel(p)}`} size="sm" />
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
            <div className="space-y-3 border-t border-zinc-800 px-4 py-3.5">
              <p className="text-xs leading-relaxed text-zinc-500">{info.description}</p>
              <fieldset disabled={readOnly} className="min-w-0">
                <ErrorBoundary resetKey={JSON.stringify(p)}>
                  <ProcessorFields processor={p} signal={signal} onChange={onChange} />
                </ErrorBoundary>
              </fieldset>
              {problem && (
                <p className="flex items-center gap-1.5 text-xs text-rose-300">
                  <TriangleAlert className="size-3.5 shrink-0" /> {problem}
                </p>
              )}
            </div>
          )}
        </div>
      </FlowStep>
    </>
  );
}

function AddProcessorModal({ open, signal, onClose, onPick }: { open: boolean; signal: PipelineSignal; onClose: () => void; onPick: (type: ProcessorType) => void }) {
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (open) setSearch('');
  }, [open]);
  const needle = search.trim().toLowerCase();
  const matches = (t: ProcessorType) => !needle || PROCESSOR_INFO[t].label.toLowerCase().includes(needle) || PROCESSOR_INFO[t].description.toLowerCase().includes(needle) || t.includes(needle);
  const usable = PROCESSOR_GROUPS.flatMap((g) => g.types).filter((t) => matches(t) && PROCESSOR_INFO[t].signals.includes(signal));
  return (
    <Modal open={open} onClose={onClose} title="Add a processor" description={`Processors run in order on every ${signal === 'logs' ? 'log' : 'span'} that matches the pipeline filter.`} size="lg">
      <Input
        leading={<Search />}
        placeholder="Search processors"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && usable.length > 0) {
            e.preventDefault();
            onPick(usable[0]!);
          }
        }}
        autoFocus
        className="mb-4"
      />
      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        {PROCESSOR_GROUPS.map((group) => {
          const types = group.types.filter(matches);
          if (!types.length) return null;
          return (
            <section key={group.label}>
              <h4 className="mb-1.5 flex items-baseline gap-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                {group.label} <span className="font-normal tracking-normal text-zinc-600 normal-case">{group.description}</span>
              </h4>
              <div className="grid gap-2 sm:grid-cols-2">
                {types.map((t) => {
                  const Icon = PROCESSOR_ICONS[t];
                  const supported = PROCESSOR_INFO[t].signals.includes(signal);
                  return (
                    <button
                      key={t}
                      type="button"
                      onClick={() => onPick(t)}
                      disabled={!supported}
                      className="group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-zinc-800 disabled:hover:bg-zinc-900/40"
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-accent-300">
                        <Icon className="size-3.5" />
                      </span>
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                          {PROCESSOR_INFO[t].label}
                          {!supported && <span className="text-[10px] font-normal text-zinc-500">{PROCESSOR_INFO[t].signals.join(', ')} only</span>}
                        </span>
                        <span className="mt-0.5 block text-xs leading-snug text-zinc-500">{PROCESSOR_INFO[t].description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
        {PROCESSOR_GROUPS.every((g) => !g.types.some(matches)) && <p className="py-6 text-center text-xs text-zinc-500">No processor matches “{search}”.</p>}
      </div>
    </Modal>
  );
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function processorFromJson(raw: unknown, i: number): PipelineProcessor {
  const where = `Processor ${i + 1}`;
  if (!isObject(raw)) throw new Error(`${where} must be an object`);
  const type = raw.type;
  if (typeof type !== 'string' || !(type in PROCESSOR_INFO)) throw new Error(`${where}: unknown type ${JSON.stringify(type)}`);
  const base = defaultProcessor(type as ProcessorType) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in base) || value === undefined) continue;
    const expected = base[key];
    const ok = Array.isArray(expected)
      ? Array.isArray(value) && value.every((v) => typeof v === 'string')
      : isObject(expected)
        ? isObject(value) && Object.values(value).every((v) => typeof v === 'string')
        : typeof value === typeof expected;
    if (!ok) throw new Error(`${where}: "${key}" must be ${Array.isArray(expected) ? 'a list of strings' : isObject(expected) ? 'an object of strings' : `a ${typeof expected}`}`);
    out[key] = value;
  }
  return out as unknown as PipelineProcessor;
}

function pipelineFromJson(text: string): PipelineSnapshot {
  const raw = JSON.parse(text) as unknown;
  if (!isObject(raw)) throw new Error('Expected a JSON object');
  const str = (key: string) => {
    const v = raw[key];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new Error(`"${key}" must be a string`);
    return v;
  };
  if (raw.signal !== undefined && raw.signal !== 'logs' && raw.signal !== 'spans') throw new Error('"signal" must be "logs" or "spans"');
  if (raw.processors !== undefined && !Array.isArray(raw.processors)) throw new Error('"processors" must be a list');
  const processors = ((raw.processors as unknown[] | undefined) ?? []).map(processorFromJson);
  if (processors.length > PIPELINE_LIMITS.maxProcessors) throw new Error(`At most ${PIPELINE_LIMITS.maxProcessors} processors`);
  return {
    name: str('name'),
    description: str('description'),
    signal: (raw.signal as PipelineSignal | undefined) ?? 'logs',
    filter: str('filter'),
    enabled: raw.enabled !== false,
    processors,
  };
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
  value: PipelineInput;
  readOnly: boolean;
  onApply: (input: PipelineSnapshot) => void;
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
      description={readOnly ? 'The pipeline definition, for copying to another Opsvorn.' : 'Paste a pipeline definition or edit it here. Changes apply to the draft; save to keep them.'}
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
        aria-label="Pipeline JSON"
        className="text-[11px]"
      />
      {error && <p className="mt-2 text-xs text-rose-300">{error}</p>}
    </Modal>
  );
}

/** What changed from `from` to `to`, in words. */
function describeChanges(from: PipelineSnapshot, to: PipelineSnapshot): string[] {
  const out: string[] = [];
  if (from.name !== to.name) out.push(`renamed from “${from.name}”`);
  if (from.signal !== to.signal) out.push(`signal ${from.signal} → ${to.signal}`);
  if (from.filter !== to.filter) out.push('filter changed');
  if (from.description !== to.description) out.push('description changed');
  if (from.enabled !== to.enabled) out.push(to.enabled ? 'enabled' : 'disabled');
  const before = new Map(from.processors.map((p) => [p.id, p]));
  const after = new Map(to.processors.map((p) => [p.id, p]));
  const added = to.processors.filter((p) => !before.has(p.id));
  const removed = from.processors.filter((p) => !after.has(p.id));
  const changed = to.processors.filter((p) => before.has(p.id) && JSON.stringify(before.get(p.id)) !== JSON.stringify(p));
  const kept = to.processors.filter((p) => before.has(p.id)).map((p) => p.id);
  const keptBefore = from.processors.filter((p) => after.has(p.id)).map((p) => p.id);
  if (added.length) out.push(`added ${added.map((p) => processorLabel(p)).join(', ')}`);
  if (removed.length) out.push(`removed ${removed.map((p) => processorLabel(p)).join(', ')}`);
  if (changed.length) out.push(`changed ${changed.map((p) => processorLabel(p)).join(', ')}`);
  if (kept.join() !== keptBefore.join()) out.push('reordered processors');
  return out;
}

function HistoryDrawer({
  open,
  onClose,
  pipeline,
  readOnly,
  dirty,
  onRestored,
  onLoad,
}: {
  open: boolean;
  onClose: () => void;
  pipeline: PipelineInfo;
  readOnly: boolean;
  dirty: boolean;
  onRestored: (p: PipelineInfo) => void;
  onLoad: (snapshot: PipelineSnapshot) => void;
}) {
  const qc = useQueryClient();
  const versions = usePipelineVersions(pipeline.id, open);
  const [selected, setSelected] = useState<number | null>(null);
  useEffect(() => {
    if (open) setSelected(null);
  }, [open]);
  const list = versions.data ?? [];
  const pick = list.find((v) => v.version === selected) ?? list[0];
  const previous = pick ? list.find((v) => v.version < pick.version) : undefined;

  const restore = useMutation({
    mutationFn: (v: PipelineVersionInfo) => pipelinesApi.restore(pipeline.id, v.version),
    onSuccess: (restored, v) => {
      qc.setQueryData(KEYS.pipeline(restored.id), restored);
      void qc.invalidateQueries({ queryKey: KEYS.versions(restored.id) });
      void qc.invalidateQueries({ queryKey: KEYS.list, exact: true });
      toast.success(`Restored version ${v.version} as version ${restored.version}`);
      onRestored(restored);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const askRestore = async (v: PipelineVersionInfo) => {
    const ok = await confirmDialog({
      title: `Restore version ${v.version}?`,
      message: `The pipeline goes back to how it was in version ${v.version}, saved as a new version.${dirty ? ' Your unsaved changes are discarded.' : ''}`,
      confirmLabel: 'Restore',
    });
    if (ok) restore.mutate(v);
  };

  const askLoad = async (v: PipelineVersionInfo) => {
    if (dirty) {
      const ok = await confirmDialog({ title: 'Replace your draft?', message: `Version ${v.version} replaces your unsaved changes in the editor.`, confirmLabel: 'Open in editor', danger: true });
      if (!ok) return;
    }
    onLoad(v.snapshot);
  };

  return (
    <Drawer open={open} onClose={onClose} title="Version history" description={`Every save of “${pipeline.name}” is kept. Restoring saves the old settings as a new version.`} size="lg">
      {versions.isLoading ? (
        <LoadingState label="Loading versions…" />
      ) : versions.error ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : list.length === 0 ? (
        <EmptyState compact icon={<History />} title="No versions yet" />
      ) : (
        <div className="space-y-4">
          <ol className="overflow-hidden rounded-lg border border-zinc-800">
            {list.map((v) => {
              const active = pick?.version === v.version;
              return (
                <li key={v.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(v.version)}
                    className={clsx(
                      'flex w-full cursor-pointer items-start gap-3 border-b border-zinc-800/70 px-3 py-2 text-left transition-colors last:border-b-0',
                      active ? 'bg-accent-500/10' : 'hover:bg-zinc-900/60',
                    )}
                  >
                    <span className={clsx('mt-px w-9 shrink-0 text-xs font-medium tabular-nums', active ? 'text-accent-200' : 'text-zinc-400')}>v{v.version}</span>
                    <span className="min-w-0 flex-1">
                      <span className={clsx('block truncate text-[13px]', v.note ? 'text-zinc-200' : 'text-zinc-500 italic')}>{v.note || 'No note'}</span>
                      <span className="mt-0.5 block text-[11px] text-zinc-500">
                        {v.actorName ?? 'System'} · <RelativeTime value={v.createdAt} />
                      </span>
                    </span>
                    {v.version === pipeline.version && <Badge tone="emerald">Current</Badge>}
                  </button>
                </li>
              );
            })}
          </ol>
          {pick && (
            <section className="rounded-lg border border-zinc-800 bg-zinc-900/30">
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
                <h4 className="text-[13px] font-semibold text-zinc-100">Version {pick.version}</h4>
                {!readOnly && pick.version !== pipeline.version && (
                  <div className="flex gap-2">
                    <Button size="xs" variant="ghost" onClick={() => void askLoad(pick)}>
                      Open in editor
                    </Button>
                    <Button size="xs" variant="primary" icon={<RotateCcw />} loading={restore.isPending} onClick={() => void askRestore(pick)}>
                      Restore
                    </Button>
                  </div>
                )}
              </header>
              <div className="space-y-3 px-4 py-3 text-xs">
                {previous && (
                  <p className="text-zinc-400">
                    <span className="text-zinc-500">Since v{previous.version}: </span>
                    {describeChanges(previous.snapshot, pick.snapshot).join('; ') || 'no changes to the settings'}
                  </p>
                )}
                <SnapshotView snapshot={pick.snapshot} />
              </div>
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
}

function SnapshotView({ snapshot: s }: { snapshot: PipelineSnapshot }) {
  return (
    <div className="space-y-2.5">
      <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        <dt className="text-zinc-500">Name</dt>
        <dd className="text-zinc-200">
          {s.name} {!s.enabled && <span className="ml-1 rounded bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400 uppercase">Disabled</span>}
        </dd>
        <dt className="text-zinc-500">Signal</dt>
        <dd className="text-zinc-200 capitalize">{s.signal}</dd>
        <dt className="text-zinc-500">Filter</dt>
        <dd className="min-w-0">
          <QueryText query={s.filter} signal={s.signal} />
        </dd>
        {s.description && (
          <>
            <dt className="text-zinc-500">Description</dt>
            <dd className="text-zinc-300">{s.description}</dd>
          </>
        )}
      </dl>
      <ol className="space-y-1">
        {s.processors.map((p, i) => {
          const Icon = PROCESSOR_ICONS[p.type];
          return (
            <li key={p.id || i} className={clsx('flex min-w-0 items-center gap-2 rounded-md border border-zinc-800 px-2.5 py-1.5', !p.enabled && 'opacity-50')}>
              <span className="w-4 shrink-0 text-right text-[10px] text-zinc-600 tabular-nums">{i + 1}</span>
              <Icon className="size-3.5 shrink-0 text-zinc-500" />
              <span className="shrink-0 text-zinc-200">{processorLabel(p)}</span>
              <span className="truncate font-mono text-[11px] text-zinc-500">
                {p.query ? `${p.query} → ` : ''}
                {processorSummary(p)}
              </span>
              {!p.enabled && <span className="ml-auto shrink-0 text-[10px] text-zinc-500 uppercase">off</span>}
            </li>
          );
        })}
        {s.processors.length === 0 && <li className="text-zinc-500">No processors</li>}
      </ol>
    </div>
  );
}
