// The visual workflow editor. The canvas on the left shows the trigger and the step tree; the
// inspector on the right edits whatever is selected. Edits stay in the browser (with undo) until
// they are saved, which stores a new version when the definition changed.
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft, Braces, Check, ChevronDown, CircleAlert, Copy, Lock, MessageSquareText, Play, Redo2, RotateCcw, Save, TriangleAlert, Undo2 } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactElement, type ReactNode } from 'react';
import { Link, UNSAFE_NavigationContext, useNavigate, useParams, useSearchParams, type Navigator as RouterNavigator } from 'react-router';
import {
  allSteps,
  childLists,
  emptyDefinition,
  newStep,
  STEP_KINDS,
  stepTitle,
  validateWorkflow,
  WORKFLOW_TRIGGER_TYPES,
  type ConnectionKind,
  type StepKind,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowDetail,
  type WorkflowSettings,
  type WorkflowStep,
  type WorkflowTriggerType,
} from '@shared/workflows';
import { copyText, ErrorState, LoadingState } from '../../../components/data';
import { Field, Textarea } from '../../../components/form';
import { Drawer, Menu, Modal, Popover } from '../../../components/overlay';
import { Button, IconButton } from '../../../components/ui';
import { ApiError, errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { useDocumentTitle } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { useWorkflow, useWorkflowOptions, useWorkflows, WF, wfApi } from '../api';
import { RunModal } from '../RunModal';
import { Canvas, type Selection, type StepCommand } from './Canvas';
import { BuilderContext } from './context';
import { SettingsPanel, type Meta } from './Settings';
import { StepEditor, type StepChange } from './StepEditor';
import { StepPicker } from './StepPicker';
import { TriggerEditor, type TriggerChange } from './TriggerEditor';
import { resetInspectorScroll } from './scroll';
import { countRefs, duplicateStep, insertStep, locate, moveStep, removeStep, renameStep, riskyWithoutApproval, ROOT, STEP_ID_RE, updateStep, type ListAddr } from './tree';

// ------------------------------------------------------------------ draft and history

interface Draft {
  meta: Meta;
  def: WorkflowDefinition;
}

interface History {
  past: Draft[];
  present: Draft;
  future: Draft[];
  /** What the last edit changed; quick edits of the same thing (typing) share one undo step. */
  tag: string | null;
  at: number;
}

interface EditorState {
  h: History;
  /** The last saved draft, as stable JSON, to tell whether there are unsaved changes. */
  savedJson: string;
  /** The version the edits are based on (sent so concurrent saves are caught). */
  base: number | null;
  loadedId: string | null;
}

const HISTORY_LIMIT = 100;
const COALESCE_MS = 1000;
const FALLBACK: Draft = { meta: { name: '', enabled: false }, def: emptyDefinition('manual') };

const fresh = (present: Draft): History => ({ past: [], present, future: [], tag: null, at: 0 });

function record(h: History, fn: (d: Draft) => Draft, tag?: string): History {
  const next = fn(h.present);
  if (next === h.present) return h;
  const now = Date.now();
  if (tag && tag === h.tag && now - h.at < COALESCE_MS) return { ...h, present: next, future: [], at: now };
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [], tag: tag ?? null, at: now };
}

function undoH(h: History): History {
  const prev = h.past.at(-1);
  return prev ? { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future], tag: null, at: 0 } : h;
}

function redoH(h: History): History {
  const [next, ...rest] = h.future;
  return next ? { past: [...h.past, h.present], present: next, future: rest, tag: null, at: 0 } : h;
}

/** JSON with sorted keys, so the same draft always serializes the same way. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

function draftOf(w: WorkflowDetail): Draft {
  return { meta: { name: w.name, description: w.description, team: w.team, tags: w.tags, enabled: w.enabled, runbook: w.runbook }, def: w.definition };
}

function newDraft(params: URLSearchParams): Draft {
  const asked = params.get('trigger') ?? '';
  const type: WorkflowTriggerType = (WORKFLOW_TRIGGER_TYPES as readonly string[]).includes(asked) ? (asked as WorkflowTriggerType) : 'alert';
  const runbook = params.get('runbook') === '1';
  return { meta: { name: runbook ? 'Untitled runbook' : 'Untitled workflow', description: '', team: '', tags: [], enabled: true, runbook }, def: emptyDefinition(type) };
}

function start(d: Draft, w: WorkflowDetail | null): EditorState {
  return { h: fresh(d), savedJson: stableJson(d), base: w?.version ?? null, loadedId: w?.id ?? null };
}

function findStep(def: WorkflowDefinition, id: string): WorkflowStep | null {
  const at = locate(def.steps, id);
  return at ? at.list[at.index]! : null;
}

/**
 * Checks that pasted JSON has the shape the editor walks (known step kinds, lists where lists
 * go, unique ids). Everything else is left to validation, which reports it per step.
 */
function structureError(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'The definition must be a JSON object with "trigger" and "steps".';
  const d = v as Record<string, unknown>;
  const t = d.trigger as Record<string, unknown> | undefined;
  if (!t || typeof t !== 'object' || !(WORKFLOW_TRIGGER_TYPES as readonly unknown[]).includes(t.type)) return `"trigger.type" must be one of ${WORKFLOW_TRIGGER_TYPES.join(', ')}.`;
  if (!Array.isArray(d.steps)) return '"steps" must be a list.';
  if (d.settings !== undefined && (typeof d.settings !== 'object' || d.settings === null || Array.isArray(d.settings))) return '"settings" must be an object.';
  const ids = new Set<string>();
  const walk = (steps: unknown[], path: string): string | null => {
    for (const [i, raw] of steps.entries()) {
      const at = `${path}[${i}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return `${at} must be an object.`;
      const s = raw as Record<string, unknown>;
      if (typeof s.id !== 'string' || !s.id) return `${at} needs an "id".`;
      if (ids.has(s.id)) return `Two steps have the id "${s.id}".`;
      ids.add(s.id);
      if (!(STEP_KINDS as readonly unknown[]).includes(s.kind)) return `${at} ("${s.id}") has an unknown kind; use one of ${STEP_KINDS.join(', ')}.`;
      const lists: Array<[string, unknown]> = [];
      const many = (key: string, inner: string) => {
        const xs = s[key];
        if (!Array.isArray(xs)) return `${at}.${key} must be a list.`;
        xs.forEach((x, j) => lists.push([`${key}[${j}].${inner}`, x && typeof x === 'object' ? (x as Record<string, unknown>)[inner] : undefined]));
        return null;
      };
      let err: string | null = null;
      if (s.kind === 'if') lists.push(['then', s.then], ['else', s.else]);
      if (s.kind === 'switch') {
        err = many('cases', 'steps');
        lists.push(['default', s.default]);
      }
      if (s.kind === 'foreach') lists.push(['steps', s.steps]);
      if (s.kind === 'parallel') err = many('branches', 'steps');
      if (err) return err;
      if (s.onError === 'branch' && s.errorSteps !== undefined) lists.push(['errorSteps', s.errorSteps]);
      for (const [key, list] of lists) {
        if (!Array.isArray(list)) return `${at}.${key} must be a list of steps.`;
        const e = walk(list, `${at}.${key}`);
        if (e) return e;
      }
    }
    return null;
  };
  return walk(d.steps, 'steps');
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------ leave guard

/**
 * While `active`, asks before in-app navigation leaves the page and before the tab closes. The
 * router is a BrowserRouter without a blocker API, so this wraps its navigator. `bypass` lets the
 * builder move itself (new → edit after the first save).
 */
function useLeaveGuard(active: boolean, bypass: MutableRefObject<boolean>) {
  const { navigator } = useContext(UNSAFE_NavigationContext);
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const nav = navigator as RouterNavigator;
    const { push, replace } = nav;
    let asking = false;
    const guard =
      (go: RouterNavigator['push']): RouterNavigator['push'] =>
      (to, state, opts) => {
        const target = typeof to === 'string' ? new URL(to, window.location.href).pathname : (to.pathname ?? window.location.pathname);
        if (bypass.current || target === window.location.pathname) return go(to, state, opts);
        if (asking) return;
        asking = true;
        void confirmDialog({
          title: 'Leave without saving?',
          message: 'Your changes to this workflow have not been saved and will be lost.',
          confirmLabel: 'Leave page',
          cancelLabel: 'Keep editing',
          danger: true,
        }).then((ok) => {
          asking = false;
          if (!ok) return;
          nav.push = push;
          nav.replace = replace;
          go(to, state, opts);
        });
      };
    nav.push = guard(push);
    nav.replace = guard(replace);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      nav.push = push;
      nav.replace = replace;
    };
  }, [active, navigator, bypass]);
}

// ------------------------------------------------------------------ page

export default function Builder() {
  const { id } = useParams();
  const isNew = !id;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  const wf = useWorkflow(id);
  const options = useWorkflowOptions();
  const list = useWorkflows();

  const [st, setSt] = useState<EditorState | null>(() => (id ? null : start(newDraft(params), null)));
  const [selected, setSelected] = useState<Selection>('trigger');
  const [stale, setStale] = useState<number | null>(null);
  const [picker, setPicker] = useState<{ addr: ListAddr; index: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const bypass = useRef(false);
  const inspector = useRef<HTMLDivElement>(null);

  const present = st?.h.present ?? FALLBACK;
  const { def, meta } = present;
  const presentJson = useMemo(() => stableJson(present), [present]);
  const dirty = !!st && presentJson !== st.savedJson;

  // Load the workflow, follow newer versions saved elsewhere, and reset when moving to /new.
  useEffect(() => {
    if (!id) {
      if (st?.loadedId) {
        setSt(start(newDraft(params), null));
        setSelected('trigger');
      }
      return;
    }
    const w = wf.data;
    if (!w || w.id !== id) return;
    if (!st || st.loadedId !== id) {
      setSt(start(draftOf(w), w));
      setSelected('trigger');
      setStale(null);
      return;
    }
    if (st.base !== null && w.version > st.base) {
      if (stableJson(st.h.present) === st.savedJson) setSt(start(draftOf(w), w));
      else setStale(w.version);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the route or the server copy changes
  }, [id, wf.data]);

  const savedScripts = !!wf.data && allSteps(wf.data.definition).some((s) => s.kind === 'script');
  const scriptLocked = !isAdmin && savedScripts;
  const readOnly = !canEdit || scriptLocked;

  const connKinds = useMemo(() => (options.data ? new Map<string, ConnectionKind>(options.data.connections.map((c) => [c.id, c.kind])) : undefined), [options.data]);
  const connNames = useMemo(() => new Map((options.data?.connections ?? []).map((c) => [c.id, c.name])), [options.data]);
  const issues = useMemo(() => validateWorkflow(def, { allowScripts: isAdmin || readOnly, connections: connKinds }), [def, isAdmin, readOnly, connKinds]);
  const byTarget = useMemo(() => {
    const m = new Map<string, ValidationIssue[]>();
    for (const i of issues) m.set(i.target, [...(m.get(i.target) ?? []), i]);
    return m;
  }, [issues]);
  const errorCount = issues.filter((i) => i.level === 'error').length;
  const risky = useMemo(() => new Set(riskyWithoutApproval(def)), [def]);
  const suggestions = useMemo(() => {
    const tags = new Set<string>();
    const teams = new Set<string>();
    for (const w of list.data ?? []) {
      w.tags.forEach((t) => tags.add(t));
      if (w.team) teams.add(w.team);
    }
    return { tags: [...tags].sort(), teams: [...teams].sort() };
  }, [list.data]);
  const builderState = useMemo(() => ({ def, options: options.data, isAdmin }), [def, options.data, isAdmin]);

  const selStep = typeof selected === 'object' ? findStep(def, selected.step) : null;
  const sel: Selection = typeof selected === 'object' && !selStep ? 'settings' : selected;
  const selKey = typeof sel === 'object' ? `step:${sel.step}` : sel;
  useEffect(() => resetInspectorScroll(inspector.current), [selKey]);

  useLeaveGuard(dirty && !readOnly, bypass);
  useDocumentTitle(st ? (isNew ? 'New workflow' : `Edit ${meta.name || 'workflow'}`) : 'Workflow builder');

  // ---------------------------------------------------------------- edits

  const apply = useCallback((fn: (d: Draft) => Draft, tag?: string) => setSt((s) => (s ? { ...s, h: record(s.h, fn, tag) } : s)), []);
  const editDef = useCallback(
    (fn: (d: WorkflowDefinition) => WorkflowDefinition, tag?: string) =>
      apply((d) => {
        const next = fn(d.def);
        return next === d.def ? d : { ...d, def: next };
      }, tag),
    [apply],
  );
  const undo = useCallback(() => setSt((s) => (s ? { ...s, h: undoH(s.h) } : s)), []);
  const redo = useCallback(() => setSt((s) => (s ? { ...s, h: redoH(s.h) } : s)), []);

  const onMeta = (patch: Partial<Meta>, tag?: string) => apply((d) => ({ ...d, meta: { ...d.meta, ...patch } }), tag);
  const onSettings = (fn: (s: WorkflowSettings) => WorkflowSettings, tag?: string) =>
    editDef((d) => {
      const next = Object.fromEntries(Object.entries(fn(d.settings ?? {})).filter(([, v]) => v !== undefined)) as WorkflowSettings;
      return { ...d, settings: Object.keys(next).length ? next : undefined };
    }, tag);
  const onTrigger: TriggerChange = (fn, tag) => editDef((d) => ({ ...d, trigger: fn(d.trigger) }), tag && `trigger:${tag}`);
  const onStep =
    (stepId: string): StepChange =>
    (fn, tag) =>
      editDef((d) => updateStep(d, stepId, fn), tag && `${stepId}:${tag}`);

  const pick = (kind: StepKind, action?: string) => {
    if (!picker) return;
    const step = newStep(def, kind, action);
    editDef((d) => insertStep(d, picker.addr, picker.index, step));
    setSelected({ step: step.id });
  };

  const addApproval = (stepId: string) => {
    const at = locate(def.steps, stepId);
    if (!at) return;
    const target = at.list[at.index]!;
    const step = newStep(def, 'approval');
    if (step.kind === 'approval') step.title = `Approve: ${stepTitle(target)}`;
    editDef((d) => insertStep(d, at.addr, at.index, step));
    setSelected({ step: step.id });
  };

  const onCommand = async (stepId: string, cmd: StepCommand) => {
    if (readOnly) return;
    if (cmd === 'up' || cmd === 'down') return editDef((d) => moveStep(d, stepId, cmd === 'up' ? -1 : 1));
    if (cmd === 'toggle') return editDef((d) => updateStep(d, stepId, (s) => ({ ...s, disabled: s.disabled ? undefined : true })));
    if (cmd === 'duplicate') {
      const copy = duplicateStep(def, stepId).id;
      if (!copy) return;
      editDef((d) => duplicateStep(d, stepId).def);
      setSelected({ step: copy });
      return;
    }
    const step = findStep(def, stepId);
    if (!step) return;
    const inner = childLists(step).reduce((n, l) => n + allSteps({ steps: l.steps }).length, 0);
    const refs = countRefs(def, stepId);
    if (inner || refs) {
      const ok = await confirmDialog({
        title: `Delete ${stepTitle(step)}?`,
        message: [inner ? `The ${plural(inner, 'step')} inside it go too.` : '', refs ? `${plural(refs, 'reference')} to its output will stop working.` : ''].filter(Boolean).join(' '),
        confirmLabel: 'Delete step',
        danger: true,
      });
      if (!ok) return;
    }
    editDef((d) => removeStep(d, stepId));
    setSelected('settings');
  };

  const onAddLane = (stepId: string) => {
    editDef((d) =>
      updateStep(d, stepId, (s) => {
        if (s.kind === 'switch') return { ...s, cases: [...s.cases, { value: '', steps: [] }] };
        if (s.kind === 'parallel') return { ...s, branches: [...s.branches, { name: `Branch ${s.branches.length + 1}`, steps: [] }] };
        return s;
      }),
    );
    setSelected({ step: stepId });
  };

  const rename =
    (from: string) =>
    (to: string): string | null => {
      if (to === from) return null;
      if (!STEP_ID_RE.test(to)) return 'Start with a lowercase letter; use a-z, 0-9 and _ (40 at most).';
      if (allSteps(def).some((s) => s.id === to)) return `Another step already has the id ${to}.`;
      const refs = countRefs(def, from);
      editDef((d) => renameStep(d, from, to));
      setSelected({ step: to });
      if (refs) toast.success(`Renamed; ${plural(refs, 'reference')} updated`);
      return null;
    };

  const discard = async () => {
    if (!st || !dirty) return;
    const ok = await confirmDialog({ title: 'Discard your changes?', message: 'The workflow goes back to how it was last saved. You can still undo this.', confirmLabel: 'Discard changes', danger: true });
    if (ok) apply(() => JSON.parse(st.savedJson) as Draft);
  };

  // ---------------------------------------------------------------- save

  const save = async (note?: string) => {
    if (!st || saving || readOnly) return;
    if (!dirty && !isNew) return;
    const sent = st.h.present;
    let body = { ...sent.meta, name: sent.meta.name.trim() || 'Untitled workflow', definition: sent.def, note: note?.trim() || undefined };
    if (errorCount > 0 && sent.meta.enabled) {
      const ok = await confirmDialog({
        title: 'Save it turned off?',
        message: `The workflow has ${plural(errorCount, 'error')}, so it can't run yet. It will be saved turned off; turn it on once they are fixed.`,
        confirmLabel: 'Save turned off',
        cancelLabel: 'Keep editing',
      });
      if (!ok) return;
      body = { ...body, enabled: false };
    }
    setSaving(true);
    try {
      const r = id ? await wfApi.save(id, { ...body, baseVersion: st.base ?? undefined }) : await wfApi.create(body);
      const w = r.workflow;
      qc.setQueryData([WF.one, w.id], w);
      void qc.invalidateQueries({ queryKey: [WF.list] });
      void qc.invalidateQueries({ queryKey: [WF.versions, w.id] });
      const d = draftOf(w);
      setSt((s) => s && { h: s.h.present === sent ? { ...s.h, present: d, tag: null } : s.h, savedJson: stableJson(d), base: w.version, loadedId: w.id });
      setStale(null);
      toast.success(!id ? 'Workflow created' : st.base !== null && w.version > st.base ? `Saved as version ${w.version}` : 'Saved', {
        description: !w.enabled && sent.meta.enabled ? 'Saved turned off until its errors are fixed.' : undefined,
      });
      if (!id) {
        bypass.current = true;
        navigate(`/workflows/${w.id}/edit`, { replace: true });
        bypass.current = false;
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast.error('Someone saved a newer version', { description: 'Reload it, or keep your changes and save over it.' });
        void wf.refetch();
      } else toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const keys = useRef({ save, undo, redo });
  useEffect(() => {
    keys.current = { save, undo, redo };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        void keys.current.save();
        return;
      }
      const el = e.target as HTMLElement | null;
      if (el?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) keys.current.redo();
        else keys.current.undo();
      } else if (k === 'y') {
        e.preventDefault();
        keys.current.redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---------------------------------------------------------------- render

  if (!st) {
    if (wf.error) return <ErrorState error={wf.error} onRetry={() => void wf.refetch()} />;
    return <LoadingState label="Loading the workflow…" />;
  }

  const canUndo = st.h.past.length > 0 && !readOnly;
  const canRedo = st.h.future.length > 0 && !readOnly;
  const pickerWhere = picker ? describeAddr(def, picker.addr) : undefined;

  return (
    <BuilderContext.Provider value={builderState}>
      <div className="flex flex-col gap-3 lg:h-[calc(100dvh-104px)] lg:min-h-[600px]">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Link
            to={id ? `/workflows/${id}` : '/workflows'}
            className="focus-ring grid size-8 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            aria-label={id ? 'Back to the workflow' : 'Back to workflows'}
            title={id ? 'Back to the workflow' : 'Back to workflows'}
          >
            <ArrowLeft className="size-4" />
          </Link>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[11px] text-zinc-500">
              <span>{isNew ? 'New workflow' : `Workflow builder · v${st.base ?? 1}`}</span>
              {!meta.enabled && <span className="rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400">Off</span>}
              {meta.runbook && <span className="rounded bg-sky-500/10 px-1.5 py-px text-[10px] font-medium text-sky-300">Runbook</span>}
            </div>
            <h1 className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setSelected('settings')}
                className="focus-ring min-w-0 truncate rounded text-left text-lg font-semibold text-zinc-50 hover:text-zinc-50"
                title="Edit the name and settings"
              >
                {meta.name.trim() || 'Untitled workflow'}
              </button>
              {dirty && (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-amber-300/90">
                  <span className="size-1.5 rounded-full bg-amber-400" />
                  Unsaved
                </span>
              )}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {!readOnly && (
              <>
                <IconButton label="Undo (⌘Z)" onClick={undo} disabled={!canUndo}>
                  <Undo2 />
                </IconButton>
                <IconButton label="Redo (⇧⌘Z)" onClick={redo} disabled={!canRedo}>
                  <Redo2 />
                </IconButton>
              </>
            )}
            <ProblemsButton issues={issues} def={def} onSelect={setSelected} />
            <Button size="sm" variant="ghost" icon={<Braces />} onClick={() => setJsonOpen(true)}>
              JSON
            </Button>
            {id && wf.data && (
              <Button size="sm" variant="secondary" icon={<Play />} disabled={dirty} title={dirty ? 'Save your changes first' : 'Run the saved version now'} onClick={() => setRunOpen(true)}>
                Run
              </Button>
            )}
            {!readOnly && (
              <div className="flex">
                <Button size="sm" variant="primary" icon={<Save />} loading={saving} disabled={!dirty && !isNew} onClick={() => void save()} className="rounded-r-none" title="Save (⌘S)">
                  {isNew ? 'Create workflow' : 'Save'}
                </Button>
                <Menu
                  width="w-56"
                  trigger={({ toggle }) => (
                    <Button size="sm" variant="primary" className="rounded-l-none border-l border-black/20 px-1.5" onClick={toggle} aria-label="More save options">
                      <ChevronDown className="size-3.5" />
                    </Button>
                  )}
                  items={[
                    { label: 'Save with a note…', icon: <MessageSquareText />, onClick: () => setNoteOpen(true), disabled: saving || (!dirty && !isNew) },
                    { label: 'Discard changes', icon: <RotateCcw />, onClick: () => void discard(), disabled: !dirty, danger: true },
                  ]}
                />
              </div>
            )}
          </div>
        </header>

        {readOnly && (
          <Banner tone="zinc" icon={<Lock />}>
            {!canEdit
              ? 'You can look around, but changing workflows needs the responder role.'
              : 'This workflow runs scripts, which execute code on the server, so only admins can change it.'}
          </Banner>
        )}
        {stale !== null && (
          <Banner
            tone="amber"
            icon={<TriangleAlert />}
            actions={
              <>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    if (wf.data) setSt(start(draftOf(wf.data), wf.data));
                    setStale(null);
                  }}
                >
                  Load version {stale}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setSt((s) => s && { ...s, base: stale });
                    setStale(null);
                  }}
                >
                  Keep mine
                </Button>
              </>
            }
          >
            Someone saved version {stale} while you were editing. Load it (dropping your changes), or keep yours and save over it.
          </Banner>
        )}

        <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_420px]">
          <div className="h-[65vh] min-h-0 lg:h-auto">
            <Canvas
              def={def}
              selected={sel}
              onSelect={setSelected}
              issues={byTarget}
              risky={risky}
              connections={connNames}
              readOnly={readOnly}
              onInsert={(addr, index) => setPicker({ addr, index })}
              onCommand={(stepId, cmd) => void onCommand(stepId, cmd)}
              onAddLane={onAddLane}
            />
          </div>
          <aside ref={inspector} className="min-h-0 overflow-y-auto overscroll-contain rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-5" aria-label="Inspector">
            {sel === 'settings' && (
              <SettingsPanel
                meta={meta}
                settings={def.settings}
                onMeta={onMeta}
                onSettings={onSettings}
                issues={byTarget.get('settings') ?? []}
                errorCount={errorCount}
                readOnly={readOnly}
                workflow={wf.data}
                tagSuggestions={suggestions.tags}
                teamSuggestions={suggestions.teams}
              />
            )}
            {sel === 'trigger' && <TriggerEditor trigger={def.trigger} onChange={onTrigger} workflow={wf.data} issues={byTarget.get('trigger') ?? []} readOnly={readOnly} />}
            {selStep && typeof sel === 'object' && (
              <StepEditor
                key={selStep.id}
                step={selStep}
                issues={byTarget.get(selStep.id) ?? []}
                readOnly={readOnly}
                needsApproval={risky.has(selStep.id)}
                onChange={onStep(selStep.id)}
                onRename={rename(selStep.id)}
                onCommand={(cmd) => void onCommand(selStep.id, cmd)}
                onAddApproval={() => addApproval(selStep.id)}
              />
            )}
          </aside>
        </div>
      </div>

      <StepPicker open={!!picker} onClose={() => setPicker(null)} onPick={pick} isAdmin={isAdmin} where={pickerWhere} />
      {jsonOpen && <JsonDrawer def={def} readOnly={readOnly} onClose={() => setJsonOpen(false)} onApply={(next) => editDef(() => next)} />}
      {noteOpen && <NoteModal onClose={() => setNoteOpen(false)} onSave={(note) => void save(note)} />}
      <RunModal workflow={runOpen && wf.data ? wf.data : null} open={runOpen} onClose={() => setRunOpen(false)} />
    </BuilderContext.Provider>
  );
}

function describeAddr(def: WorkflowDefinition, addr: ListAddr): string {
  if (addr.parent === null || addr.key === ROOT.key) return 'Adds it to the main flow.';
  const parent = findStep(def, addr.parent);
  if (!parent) return '';
  const lane = childLists(parent).find((l) => l.key === addr.key)?.label ?? addr.key;
  return `Adds it to “${lane}” of ${stepTitle(parent)}.`;
}

// ------------------------------------------------------------------ pieces

function Banner({ tone, icon, actions, children }: { tone: 'zinc' | 'amber'; icon: ReactElement; actions?: ReactNode; children: ReactNode }) {
  return (
    <div
      className={clsx(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3.5 py-2.5 text-xs [&>svg]:size-4 [&>svg]:shrink-0',
        tone === 'amber' ? 'border-amber-500/25 bg-amber-500/[0.07] text-amber-100 [&>svg]:text-amber-300' : 'border-zinc-800 bg-zinc-900/70 text-zinc-300 [&>svg]:text-zinc-400',
      )}
    >
      {icon}
      <p className="min-w-0 flex-1 leading-relaxed">{children}</p>
      {actions && <div className="flex items-center gap-1.5">{actions}</div>}
    </div>
  );
}

function ProblemsButton({ issues, def, onSelect }: { issues: ValidationIssue[]; def: WorkflowDefinition; onSelect: (s: Selection) => void }) {
  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level === 'warning');
  const sorted = [...errors, ...warnings];
  const label = (target: string) => {
    if (target === 'trigger') return 'Trigger';
    if (target === 'settings') return 'Settings';
    const step = findStep(def, target);
    return step ? `${stepTitle(step)} · ${target}` : target;
  };
  const toSelection = (target: string): Selection => (target === 'trigger' || target === 'settings' ? target : { step: target });
  return (
    <Popover
      align="right"
      width="w-96"
      className="p-1.5"
      trigger={({ toggle, open }) => (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className={clsx(
            'focus-ring inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors [&_svg]:size-3.5',
            errors.length
              ? 'border-rose-500/30 bg-rose-500/10 text-rose-200 hover:bg-rose-500/15'
              : warnings.length
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-200 hover:bg-amber-500/15'
                : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/15',
          )}
        >
          {errors.length ? <CircleAlert /> : warnings.length ? <TriangleAlert /> : <Check />}
          {errors.length || warnings.length
            ? [errors.length && plural(errors.length, 'error'), warnings.length && plural(warnings.length, 'warning')].filter(Boolean).join(' · ')
            : 'No problems'}
        </button>
      )}
    >
      {(close) =>
        sorted.length ? (
          <ul className="max-h-96 overflow-y-auto">
            {sorted.map((i, n) => (
              <li key={n}>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(toSelection(i.target));
                    close();
                  }}
                  className="flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-zinc-800/80"
                >
                  {i.level === 'error' ? <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-rose-400" /> : <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-400" />}
                  <span className="min-w-0">
                    <span className="block truncate text-[11px] text-zinc-500">{label(i.target)}</span>
                    <span className="block text-xs leading-relaxed text-zinc-200">{i.message}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-2.5 py-2 text-xs leading-relaxed text-zinc-400">Nothing to fix. Every step is configured and every reference points at an earlier step.</p>
        )
      }
    </Popover>
  );
}

function JsonDrawer({ def, readOnly, onClose, onApply }: { def: WorkflowDefinition; readOnly: boolean; onClose: () => void; onApply: (d: WorkflowDefinition) => void }) {
  const [text, setText] = useState(() => JSON.stringify(def, null, 2));
  const [error, setError] = useState<string | null>(null);
  const applyText = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      setError(`This is not valid JSON: ${(e as Error).message}`);
      return;
    }
    const problem = structureError(parsed);
    if (problem) {
      setError(problem);
      return;
    }
    onApply(parsed as WorkflowDefinition);
    toast.success('Definition applied', { description: 'Undo brings the previous one back.' });
    onClose();
  };
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title="Definition JSON"
      description={readOnly ? 'The workflow as stored. Copy it to version it in Git or to import elsewhere.' : 'Edit the definition directly, or paste one copied from another workflow.'}
      footer={
        <div className="flex w-full items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<Copy />}
            onClick={() =>
              void copyText(text).then((ok) => (ok ? toast.success('Copied the definition') : toast.error('Could not copy; select the text and copy it instead')))
            }
          >
            Copy
          </Button>
          <div className="flex-1" />
          <Button size="sm" variant="ghost" onClick={onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </Button>
          {!readOnly && (
            <Button size="sm" variant="primary" onClick={applyText}>
              Apply
            </Button>
          )}
        </div>
      }
    >
      <Textarea
        mono
        spellCheck={false}
        readOnly={readOnly}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        className="h-[calc(100dvh-15rem)] min-h-80 resize-none text-xs leading-relaxed"
        aria-label="Workflow definition JSON"
      />
      {error && (
        <p className="mt-2 flex items-start gap-2 rounded-md bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-200">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          {error}
        </p>
      )}
    </Drawer>
  );
}

function NoteModal({ onClose, onSave }: { onClose: () => void; onSave: (note: string) => void }) {
  const [note, setNote] = useState('');
  const submit = () => {
    onClose();
    onSave(note);
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Save with a note"
      description="The note is shown next to this version in the workflow's history."
      icon={<MessageSquareText />}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Save />} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <Field label="What changed?">
        <Textarea
          autoFocus
          rows={3}
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ask for approval before restarting pods"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
          }}
        />
      </Field>
    </Modal>
  );
}
