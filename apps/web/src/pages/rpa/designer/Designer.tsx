import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Bug, CircleAlert, History, ListTree, Play, Plus, Redo2, Save, TriangleAlert, Undo2, Variable } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { hasErrors, newStep, sameJson, stepTitle, validateDefinition, type RpaBot, type RpaDefinition, type RpaIssue, type RpaStep, type RpaStepStatus, type RpaStepType } from '@shared/rpa';
import { EmptyState, SectionCard, Tabs } from '../../../components/data';
import { Field, Select } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Badge, Button, Card, IconButton, Kbd } from '../../../components/ui';
import { ApiError, errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { relativeTime } from '../../../lib/format';
import { useChannels } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { rpaApi, useRpaBots, useRpaDatasets, useRpaEnv, useRpaRun, useRpaVault } from '../api';
import { filledInputs, InputValuesForm, missingInputs } from '../InputsForm';
import { DebugPanel } from './DebugPanel';
import { IoEditor } from './IoEditor';
import { StepPalette } from './Palette';
import { StepEditor, type StepEditorContext } from './StepEditor';
import { StepTree, type IssueCount } from './StepTree';
import { duplicateStep, getStep, insertStep, locate, removeStep, renameStepId, stepOrder, uniqueId, updateStep, type StepLocation } from './tree';
import { VariablesPanel } from './Variables';

type Panel = 'step' | 'variables' | 'debug';

interface Stash {
  draft: RpaDefinition;
  baseUpdatedAt: string;
  savedAt: string;
}

const stashKey = (botId: string) => `opsvorn.rpa.draft.${botId}`;
function readStash(botId: string): Stash | null {
  try {
    const raw = localStorage.getItem(stashKey(botId));
    const v = raw ? (JSON.parse(raw) as Stash) : null;
    return v && Array.isArray(v.draft?.steps) ? v : null;
  } catch {
    return null;
  }
}
function writeStash(botId: string, stash: Stash | null) {
  try {
    if (stash) localStorage.setItem(stashKey(botId), JSON.stringify(stash));
    else localStorage.removeItem(stashKey(botId));
  } catch {
    // Storage may be full or disabled; the beforeunload warning still protects the draft.
  }
}

const newer = (a: string, b: string) => Date.parse(a) > Date.parse(b);
const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)));
};

/**
 * The visual bot designer: a step tree, a step editor, inputs/outputs, variables and debug runs of the
 * unsaved draft. Saving is optimistic-concurrency safe; drafts survive reloads in local storage.
 */
export function Designer({
  bot,
  active = true,
  onDirtyChange,
  saveRef,
  focus,
}: {
  bot: RpaBot;
  /** False while another tab of the bot page is shown (keyboard shortcuts are off). */
  active?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** Lets the bot page save the draft before publishing. */
  saveRef?: RefObject<(() => Promise<boolean>) | null>;
  /** Selects a step (or shows inputs and outputs when null) each time the nonce changes. */
  focus?: { stepId: string | null; nonce: number } | null;
}) {
  const qc = useQueryClient();
  const readOnly = !useCan('responder');
  const datasets = useRpaDatasets();
  const bots = useRpaBots();
  const channels = useChannels();
  const vault = useRpaVault();
  const env = useRpaEnv();

  const [draft, setDraft] = useState<RpaDefinition>(bot.draft);
  const [base, setBase] = useState({ updatedAt: bot.updatedAt, draft: bot.draft });
  const [history, setHistory] = useState<{ undo: RpaDefinition[]; redo: RpaDefinition[] }>({ undo: [], redo: [] });
  const [selectedId, setSelectedId] = useState<string | null>(bot.draft.steps[0]?.id ?? null);
  const [panel, setPanel] = useState<Panel>('step');
  const [adding, setAdding] = useState<StepLocation | null>(null);
  const [debugAsk, setDebugAsk] = useState<{ untilStepId: string | null } | null>(null);
  const [debugInputs, setDebugInputs] = useState<Record<string, unknown>>({});
  const [debug, setDebug] = useState<{ runId: string; untilStepId: string | null } | null>(null);
  const [starting, setStarting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [recovered, setRecovered] = useState<Stash | null>(() => {
    const s = readStash(bot.id);
    return s && !sameJson(s.draft, bot.draft) ? s : null;
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastEdit = useRef<{ key: string; at: number } | null>(null);

  const dirty = useMemo(() => !sameJson(draft, base.draft), [draft, base.draft]);

  // Adopt changes saved elsewhere (another tab, a teammate, a settings change) when that is safe.
  if (newer(bot.updatedAt, base.updatedAt)) {
    if (sameJson(bot.draft, base.draft)) setBase({ updatedAt: bot.updatedAt, draft: base.draft });
    else if (!dirty) {
      setBase({ updatedAt: bot.updatedAt, draft: bot.draft });
      setDraft(bot.draft);
    }
  }
  const conflict = newer(bot.updatedAt, base.updatedAt);

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Keep unsaved work in this browser so a reload or a stray navigation never loses it.
  useEffect(() => {
    if (readOnly || recovered) return;
    if (!dirty) {
      writeStash(bot.id, null);
      return;
    }
    const t = window.setTimeout(() => writeStash(bot.id, { draft, baseUpdatedAt: base.updatedAt, savedAt: new Date().toISOString() }), 400);
    return () => window.clearTimeout(t);
  }, [draft, dirty, base.updatedAt, bot.id, recovered, readOnly]);

  /** Applies an edit. Edits with the same key in quick succession (typing) share one undo entry. */
  const change = (next: RpaDefinition, key?: string) => {
    if (readOnly) return;
    const prev = draftRef.current;
    const now = Date.now();
    const coalesce = key !== undefined && lastEdit.current?.key === key && now - lastEdit.current.at < 1200;
    lastEdit.current = key !== undefined ? { key, at: now } : null;
    if (!coalesce) setHistory((h) => ({ undo: [...h.undo.slice(-49), prev], redo: [] }));
    draftRef.current = next;
    setDraft(next);
  };
  const setSteps = (steps: RpaStep[], key?: string) => change({ ...draftRef.current, steps }, key);

  const undo = () => {
    const prev = history.undo[history.undo.length - 1];
    if (!prev) return;
    setHistory({ undo: history.undo.slice(0, -1), redo: [...history.redo, draftRef.current] });
    lastEdit.current = null;
    draftRef.current = prev;
    setDraft(prev);
  };
  const redo = () => {
    const next = history.redo[history.redo.length - 1];
    if (!next) return;
    setHistory({ undo: [...history.undo, draftRef.current], redo: history.redo.slice(0, -1) });
    lastEdit.current = null;
    draftRef.current = next;
    setDraft(next);
  };

  const save = async (opts: { force?: boolean; quiet?: boolean } = {}): Promise<boolean> => {
    if (readOnly) return false;
    if (!dirty && !opts.force) return true;
    const sent = draftRef.current;
    setSaving(true);
    try {
      const updated = await rpaApi.updateBot(bot.id, { draft: sent, expectedUpdatedAt: opts.force ? undefined : base.updatedAt });
      await qc.cancelQueries({ queryKey: ['rpa', 'bot', bot.id], exact: true });
      qc.setQueryData(['rpa', 'bot', bot.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
      setBase({ updatedAt: updated.updatedAt, draft: updated.draft });
      if (sameJson(draftRef.current, sent)) {
        draftRef.current = updated.draft;
        setDraft(updated.draft);
      }
      writeStash(bot.id, null);
      if (!opts.quiet) toast.success('Draft saved', { description: hasErrors(updated.issues) ? 'It still has errors to fix before it can be published.' : undefined });
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setSaving(false);
        const overwrite = await confirmDialog({
          title: 'Someone else saved this bot',
          message: 'The bot was saved by someone else after you opened it. Overwrite their draft with yours, or cancel to compare first.',
          confirmLabel: 'Overwrite their draft',
          danger: true,
        });
        if (overwrite) return save({ ...opts, force: true });
        void qc.invalidateQueries({ queryKey: ['rpa', 'bot', bot.id], exact: true });
        return false;
      }
      toast.error('Could not save the draft', { description: errorMessage(err) });
      return false;
    } finally {
      setSaving(false);
    }
  };
  if (saveRef) saveRef.current = () => save({ quiet: true });

  const discard = async () => {
    if (!(await confirmDialog({ title: 'Discard unsaved changes?', message: 'The draft goes back to its last saved state. You can still undo this.', confirmLabel: 'Discard', danger: true }))) return;
    change(base.draft);
    writeStash(bot.id, null);
  };

  const handlers = useRef({ save, undo, redo });
  handlers.current = { save, undo, redo };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        void handlers.current.save();
      } else if (!isTyping(e.target) && !document.querySelector('[role="dialog"]')) {
        if (k === 'z' && !e.shiftKey) {
          e.preventDefault();
          handlers.current.undo();
        } else if ((k === 'z' && e.shiftKey) || k === 'y') {
          e.preventDefault();
          handlers.current.redo();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  // ---------------------------------------------------------------- validation

  const vctx = useMemo(
    () => ({
      datasets: datasets.data?.map((d) => d.id),
      bots: bots.data?.filter((b) => b.publishedVersion !== null).map((b) => b.id),
      vault: bot.vaultEntries,
      channels: channels.data?.map((c) => c.id),
      botId: bot.id,
    }),
    [datasets.data, bots.data, channels.data, bot.vaultEntries, bot.id],
  );
  const issues = useMemo(() => validateDefinition(draft, vctx), [draft, vctx]);
  const issueMap = useMemo(() => {
    const m = new Map<string, IssueCount>();
    for (const i of issues) {
      if (!i.stepId) continue;
      const c = m.get(i.stepId) ?? { errors: 0, warnings: 0 };
      if (i.level === 'error') c.errors++;
      else c.warnings++;
      m.set(i.stepId, c);
    }
    return m;
  }, [issues]);
  const errorCount = issues.filter((i) => i.level === 'error').length;
  const warningCount = issues.length - errorCount;
  const general = issues.filter((i) => !i.stepId || !getStep(draft.steps, i.stepId));
  const order = useMemo(() => stepOrder(draft.steps), [draft.steps]);
  const firstIssue = (level: RpaIssue['level']) => order.find((s) => issues.some((i) => i.stepId === s.id && i.level === level));

  const jumpToIssue = () => {
    const s = firstIssue('error') ?? firstIssue('warning');
    if (s) select(s.id);
    else if (general.length) document.getElementById('rpa-io')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  useEffect(() => {
    if (!focus) return;
    const id = focus.stepId && getStep(draftRef.current.steps, focus.stepId) ? focus.stepId : null;
    if (id) {
      setSelectedId(id);
      setPanel('step');
    }
    const t = window.setTimeout(() => {
      const el = id ? document.querySelector(`[data-step-id="${CSS.escape(id)}"]`) : document.getElementById('rpa-io');
      el?.scrollIntoView({ behavior: 'smooth', block: id ? 'center' : 'start' });
    }, 50);
    return () => window.clearTimeout(t);
  }, [focus]);

  // ---------------------------------------------------------------- debug runs

  const debugRun = useRpaRun(debug?.runId);
  const statuses = useMemo(() => {
    const m = new Map<string, RpaStepStatus>();
    for (const s of debugRun.data?.steps ?? []) m.set(s.stepId, s.status);
    return m;
  }, [debugRun.data?.steps]);

  const startDebug = async (untilStepId: string | null, inputs: Record<string, unknown> = debugInputs) => {
    if (hasErrors(issues)) {
      toast.error('Fix the errors in the draft first', { description: issues.find((i) => i.level === 'error')?.message });
      jumpToIssue();
      return;
    }
    if (missingInputs(draft.inputs ?? [], inputs).length) {
      setDebugAsk({ untilStepId });
      return;
    }
    setStarting(true);
    try {
      const run = await rpaApi.debug(bot.id, { definition: draftRef.current, inputs: filledInputs(draft.inputs ?? [], inputs), untilStepId });
      setDebug({ runId: run.id, untilStepId });
      setDebugAsk(null);
      setPanel('debug');
    } catch (err) {
      toast.error('Could not start the debug run', { description: errorMessage(err) });
    } finally {
      setStarting(false);
    }
  };

  // ---------------------------------------------------------------- step operations

  const select = (id: string) => {
    setSelectedId(id);
    setPanel('step');
  };
  const addAt = (loc: StepLocation) => setAdding(loc);
  const addAfterSelection = () => {
    const loc = selectedId ? locate(draft.steps, selectedId) : null;
    setAdding(loc ? { ...loc, index: loc.index + 1 } : { parentId: null, block: null, index: draft.steps.length });
  };
  const insert = (type: RpaStepType) => {
    if (!adding) return;
    const step = newStep(type, uniqueId(draft.steps, type));
    setSteps(insertStep(draft.steps, step, adding));
    select(step.id);
  };
  const remove = (id: string) => {
    const loc = locate(draft.steps, id);
    const next = removeStep(draft.steps, id);
    setSteps(next);
    if (selectedId && !getStep(next, selectedId)) {
      const siblings = loc ? (loc.parentId ? getStep(next, loc.parentId)?.blocks?.[loc.block!] : next) : null;
      setSelectedId(siblings?.[Math.min(loc!.index, siblings.length - 1)]?.id ?? loc?.parentId ?? next[0]?.id ?? null);
    }
  };
  const duplicate = (id: string) => {
    const r = duplicateStep(draft.steps, id);
    if (!r.newId) return;
    setSteps(r.steps);
    select(r.newId);
  };

  const selected = selectedId ? getStep(draft.steps, selectedId) : null;
  const editorCtx: StepEditorContext = {
    botId: bot.id,
    definition: draft,
    datasets: datasets.data ?? [],
    bots: bots.data ?? [],
    channels: channels.data ?? [],
    debugInputs: filledInputs(draft.inputs ?? [], debugInputs),
    readOnly,
  };
  const vaultNames = bot.vaultEntries;

  return (
    <div className="flex flex-col gap-4">
      {recovered && (
        <Banner tone="sky" icon={<History />}>
          <span>
            Unsaved changes from {relativeTime(recovered.savedAt)} were kept in this browser.
            {newer(bot.updatedAt, recovered.baseUpdatedAt) && ' The bot has been saved since; restoring replaces that version when you save.'}
          </span>
          <div className="ml-auto flex shrink-0 gap-2">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                writeStash(bot.id, null);
                setRecovered(null);
              }}
            >
              Throw away
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                change(recovered.draft);
                setRecovered(null);
              }}
            >
              Restore them
            </Button>
          </div>
        </Banner>
      )}
      {conflict && (
        <Banner tone="amber" icon={<TriangleAlert />}>
          <span>Someone saved a different draft of this bot while you were editing.</span>
          <div className="ml-auto flex shrink-0 gap-2">
            <Button size="xs" variant="ghost" onClick={() => setBase({ updatedAt: bot.updatedAt, draft: bot.draft })}>
              Keep mine
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                setBase({ updatedAt: bot.updatedAt, draft: bot.draft });
                change(bot.draft);
              }}
            >
              Load theirs
            </Button>
          </div>
        </Banner>
      )}

      <Card className="sticky top-0 z-20 flex flex-wrap items-center gap-2 px-3 py-2 shadow-lg shadow-black/20">
        <SaveState dirty={dirty} saving={saving} readOnly={readOnly} updatedAt={base.updatedAt} />
        <div className="mx-1 h-5 w-px bg-zinc-800" />
        <button
          type="button"
          onClick={jumpToIssue}
          disabled={!issues.length}
          className={clsx(
            'flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors',
            errorCount ? 'text-rose-300 hover:bg-rose-500/10' : warningCount ? 'text-amber-300 hover:bg-amber-500/10' : 'text-emerald-300',
          )}
          title={issues.length ? 'Go to the first problem' : undefined}
        >
          {errorCount ? <CircleAlert className="size-3.5" /> : warningCount ? <TriangleAlert className="size-3.5" /> : <span className="size-2 rounded-full bg-emerald-400" />}
          {errorCount > 0 && `${errorCount} error${errorCount === 1 ? '' : 's'}`}
          {errorCount > 0 && warningCount > 0 && <span className="text-zinc-600">·</span>}
          {warningCount > 0 && <span className="text-amber-300">{`${warningCount} warning${warningCount === 1 ? '' : 's'}`}</span>}
          {!issues.length && 'No problems'}
        </button>
        <div className="ml-auto flex items-center gap-1.5">
          {!readOnly && (
            <>
              <IconButton label="Undo (Ctrl+Z)" disabled={!history.undo.length} onClick={undo}>
                <Undo2 />
              </IconButton>
              <IconButton label="Redo (Ctrl+Shift+Z)" disabled={!history.redo.length} onClick={redo}>
                <Redo2 />
              </IconButton>
              {dirty && (
                <Button size="sm" variant="ghost" onClick={() => void discard()}>
                  Discard
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                icon={<Bug className="size-3.5" />}
                loading={starting}
                onClick={() => ((draft.inputs ?? []).length ? setDebugAsk({ untilStepId: debug?.untilStepId ?? null }) : void startDebug(null))}
              >
                Debug run
              </Button>
              <Button size="sm" variant="primary" icon={<Save className="size-3.5" />} loading={saving} disabled={!dirty} onClick={() => void save()}>
                Save draft
              </Button>
            </>
          )}
        </div>
      </Card>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(380px,440px)]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard
            title="Steps"
            icon={<ListTree />}
            description={draft.steps.length ? 'Runs top to bottom. Drag to reorder or nest; Alt+↑/↓ moves the focused step.' : undefined}
            actions={
              !readOnly && draft.steps.length > 0 ? (
                <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={addAfterSelection}>
                  Add step
                </Button>
              ) : undefined
            }
            bodyClassName="p-2"
          >
            {draft.steps.length === 0 ? (
              <EmptyState
                compact
                icon={<ListTree />}
                title="No steps yet"
                description="Open a page, fill a form, call an API, loop over a dataset, ask for approval: add the first step to start building."
                action={
                  !readOnly && (
                    <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={() => addAt({ parentId: null, block: null, index: 0 })}>
                      Add the first step
                    </Button>
                  )
                }
              />
            ) : (
              <>
                <StepTree
                  steps={draft.steps}
                  selectedId={selectedId}
                  issues={issueMap}
                  statuses={debug ? statuses : undefined}
                  readOnly={readOnly}
                  onSelect={select}
                  onChange={(steps) => setSteps(steps)}
                  onAdd={addAt}
                  onDelete={remove}
                  onDuplicate={duplicate}
                />
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => addAt({ parentId: null, block: null, index: draft.steps.length })}
                    className="mt-1 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 py-2 text-xs text-zinc-500 transition-colors hover:border-zinc-600 hover:text-zinc-200"
                  >
                    <Plus className="size-3.5" />
                    Add a step at the end
                  </button>
                )}
              </>
            )}
          </SectionCard>

          <div id="rpa-io">
            <SectionCard title="Inputs and outputs" icon={<Variable />} description="Inputs are asked for when the bot starts; outputs are what each run returns and what callers receive.">
              {general.length > 0 && (
                <ul className="mb-4 flex flex-col gap-1.5">
                  {general.map((i, n) => (
                    <IssueLine key={n} issue={i} />
                  ))}
                </ul>
              )}
              <IoEditor definition={draft} onChange={(d) => change(d, 'io')} datasets={datasets.data ?? []} vaultNames={vaultNames} readOnly={readOnly} />
            </SectionCard>
          </div>
        </div>

        <Card className="flex min-w-0 flex-col lg:sticky lg:top-16 lg:max-h-[calc(100vh-5rem)]">
          <Tabs<Panel>
            className="shrink-0 px-2"
            value={panel}
            onChange={setPanel}
            tabs={[
              { value: 'step', label: 'Step' },
              { value: 'variables', label: 'Variables' },
              {
                value: 'debug',
                label: 'Debug',
                icon: debugRun.data && ['queued', 'running'].includes(debugRun.data.status) ? <span className="size-1.5 animate-pulse rounded-full bg-sky-400" /> : undefined,
              },
            ]}
          />
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {panel === 'step' &&
              (selected ? (
                <StepEditor
                  key={selected.id}
                  step={selected}
                  issues={issues.filter((i) => i.stepId === selected.id)}
                  ctx={editorCtx}
                  onChange={(s) => setSteps(updateStep(draft.steps, selected.id, () => s), `step:${selected.id}`)}
                  onRename={(id) => {
                    setSteps(renameStepId(draft.steps, selected.id, id));
                    setSelectedId(id);
                  }}
                  onDelete={() => remove(selected.id)}
                  onDuplicate={() => duplicate(selected.id)}
                  onDebugTo={readOnly ? undefined : () => void startDebug(selected.id)}
                />
              ) : (
                <div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
                  <ListTree className="size-6 text-zinc-600" />
                  <p className="text-sm text-zinc-300">Select a step to edit it</p>
                  <p className="text-xs text-zinc-500">
                    Shortcuts: <Kbd>Ctrl</Kbd> <Kbd>S</Kbd> saves, <Kbd>Ctrl</Kbd> <Kbd>Z</Kbd> undoes.
                  </p>
                </div>
              ))}
            {panel === 'variables' && <VariablesPanel definition={draft} vault={vault.data ?? []} vaultNames={vaultNames} env={env.data?.vars ?? {}} onSelectStep={select} />}
            {panel === 'debug' && (
              <DebugPanel
                runId={debug?.runId ?? null}
                definition={draft}
                selectedId={selectedId}
                onSelectStep={(id) => setSelectedId(id)}
                onStart={() => void startDebug(debug?.untilStepId ?? null)}
                starting={starting}
              />
            )}
          </div>
        </Card>
      </div>

      <StepPalette open={adding !== null} onClose={() => setAdding(null)} onPick={insert} apiOnly={bot.kind === 'api'} />

      <Modal
        open={debugAsk !== null}
        onClose={() => setDebugAsk(null)}
        title="Debug run"
        description="Runs the current draft (saved or not) with these inputs. Nothing is paged, and every browser step is screenshotted."
        icon={<Bug />}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDebugAsk(null)}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Play className="size-3.5" />} loading={starting} onClick={() => debugAsk && void startDebug(debugAsk.untilStepId)}>
              Start debug run
            </Button>
          </>
        }
      >
        {debugAsk && (
          <div className="flex flex-col gap-4">
            <InputValuesForm inputs={draft.inputs ?? []} values={debugInputs} onChange={setDebugInputs} datasets={datasets.data ?? []} vaultNames={vaultNames} showErrors />
            <Field label="Stop after" hint="Handy while building: run only up to the step you are working on.">
              <Select
                value={debugAsk.untilStepId ?? ''}
                onChange={(e) => setDebugAsk({ untilStepId: e.target.value || null })}
                options={[{ value: '', label: 'Run every step' }, ...order.map((s) => ({ value: s.id, label: stepTitle(s) }))]}
              />
            </Field>
          </div>
        )}
      </Modal>
    </div>
  );
}

function SaveState({ dirty, saving, readOnly, updatedAt }: { dirty: boolean; saving: boolean; readOnly: boolean; updatedAt: string }) {
  if (readOnly) return <Badge tone="neutral">Read only</Badge>;
  if (saving) return <span className="text-xs text-zinc-400">Saving…</span>;
  if (dirty)
    return (
      <span className="flex items-center gap-1.5 text-xs font-medium text-amber-200">
        <span className="size-1.5 rounded-full bg-amber-400" />
        Unsaved changes
      </span>
    );
  return <span className="text-xs text-zinc-500">Draft saved {relativeTime(updatedAt)}</span>;
}

function Banner({ tone, icon, children }: { tone: 'amber' | 'sky'; icon: ReactNode; children: ReactNode }) {
  return (
    <div
      className={clsx(
        'flex flex-wrap items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm ring-1 [&>svg]:size-4 [&>svg]:shrink-0',
        tone === 'amber' ? 'bg-amber-500/10 text-amber-100 ring-amber-500/25' : 'bg-sky-500/10 text-sky-100 ring-sky-500/25',
      )}
    >
      {icon}
      {children}
    </div>
  );
}

function IssueLine({ issue }: { issue: RpaIssue }) {
  return (
    <li className={clsx('flex items-start gap-2 text-xs', issue.level === 'error' ? 'text-rose-300' : 'text-amber-200')}>
      {issue.level === 'error' ? <CircleAlert className="mt-px size-3.5 shrink-0" /> : <TriangleAlert className="mt-px size-3.5 shrink-0" />}
      {issue.message}
    </li>
  );
}
