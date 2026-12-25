// Browser test editor: steps built by hand, recorded live in a real browser or imported from a
// Chrome DevTools or Playwright recording, plus devices, emulation and variables. Admins can write
// a Playwright script instead.
import {
  DEVICE_IDS,
  DEVICES,
  KEY_MODIFIERS,
  NETWORK_PRESETS,
  describeBrowserStep,
  type ApiStep,
  type BrowserAction,
  type BrowserEmulation,
  type BrowserLocator,
  type BrowserStep,
  type DeviceId,
  type NetworkProfile,
  type UploadFile,
} from '@shared/synthetics';
import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Copy,
  CornerDownRight,
  EllipsisVertical,
  FileUp,
  GripVertical,
  Lock,
  Paperclip,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { Checkbox, Field, Input, KeyValueEditor, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Menu, Popover } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useHosted } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';
import {
  ActionIcon,
  BROWSER_ACTION_META,
  COUNT_OPERATOR_LABELS,
  LOCATOR_FIELDS,
  TEXT_OPERATOR_LABELS,
  actionLabel,
  actionsByGroup,
  hasTarget,
  type BrowserActionMeta,
  type EditableStep,
  type LocatorKey,
} from '../synthetics/actions';
import { baselineUrl, useSyntheticsOverview, type ImportedRecording } from '../synthetics/api';
import { DeviceIcon, deviceLabel } from '../synthetics/common';
import { ImportRecordingDialog } from '../synthetics/ImportDialog';
import { RecorderDialog, type RecorderResult, type RecorderStart } from '../synthetics/Recorder';
import { AddButton, HTTP_METHODS, IconBtn, buildConfig, move, str, type Cfg } from './editors';
import { RequestFields, TemplateHelp, apiStepIssue, cleanApiStep, keyed, newKey, rowKey } from './editors-api';

export { BROWSER_ACTION_META };

interface EditorProps {
  config: Cfg;
  onChange: (c: Cfg) => void;
}

type StepState = EditableStep;
type Target = { selector?: string; locator?: BrowserLocator };
type Cookie = NonNullable<BrowserEmulation['cookies']>[number];

const MAX_STEPS = 100;
/** Actions that wait for a navigation: the runner gives them 30 s instead of 10 s by default. */
const NAV_ACTIONS = new Set<BrowserAction>(['goto', 'go_back', 'go_forward', 'reload', 'wait_for_url', 'wait_for_network_idle', 'assert_download']);
/** Actions where a step timeout means nothing (or that have their own). */
const NO_TIMEOUT = new Set<BrowserAction>(['wait', 'subtest', 'http', 'dialog', 'screenshot', 'assert_no_console_errors']);
const CLICK_ACTIONS = new Set<BrowserAction>(['click', 'dblclick', 'right_click', 'hover']);
const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', 'Shift+Tab', 'Control+A', 'Meta+A'];
const ROLES = ['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'option', 'listbox', 'menuitem', 'tab', 'heading', 'img', 'dialog', 'row', 'cell', 'navigation'];
const STATUS_RE = /^\s*\d{3}(\s*-\s*\d{3})?(\s*,\s*\d{3}(\s*-\s*\d{3})?)*\s*$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const VARIABLE_RE = /^[A-Za-z_]\w*$/;
const DRAG_TYPE = 'application/x-opsvorn-step';

const NETWORK_LABELS: Record<NetworkProfile, string> = { online: 'No throttling', fast_3g: 'Fast 3G', slow_3g: 'Slow 3G', offline: 'Offline', custom: 'Custom' };
const speed = (kbps: number) => (kbps >= 1000 ? `${(kbps / 1000).toLocaleString()} Mbps` : `${kbps} kbps`);
const presetLabel = (p: 'fast_3g' | 'slow_3g') => `${NETWORK_LABELS[p]} (${speed(NETWORK_PRESETS[p].downloadKbps)}, ${NETWORK_PRESETS[p].latencyMs.toLocaleString()} ms)`;

const TEXT_OPTIONS = Object.entries(TEXT_OPERATOR_LABELS).map(([value, label]) => ({ value, label }));
const COUNT_OPTIONS = Object.entries(COUNT_OPERATOR_LABELS).map(([value, label]) => ({ value, label }));
const EXTRACT_OPTIONS = [
  { value: 'text', label: 'Element text' },
  { value: 'value', label: 'Field value' },
  { value: 'attribute', label: 'Element attribute' },
  { value: 'js', label: 'JavaScript' },
  { value: 'url', label: 'Page URL' },
];

const SCRIPT_EXAMPLE = `await page.goto('https://example.com/login');
await step('Sign in', async () => {
  await page.fill('#email', vars.email);
  await page.fill('#password', vars.password);
  await page.click('button[type=submit]');
});
await page.waitForURL('**/dashboard');
assert(await page.isVisible('nav'), 'Navigation should be visible');`;

// ------------------------------------------------------------------ step helpers

const isSlashRegex = (v: string) => v.length > 2 && v.startsWith('/') && /\/[dgimsuy]*$/.test(v.slice(1));

/** Mirrors the runner: "/pattern/flags" or a bare pattern. Templated values are only known at run time. */
function regexCompiles(v: string): boolean {
  if (v.includes('{{')) return true;
  const m = /^\/(.*)\/([dgimsuy]*)$/s.exec(v);
  try {
    if (m) new RegExp(m[1]!, m[2]);
    else new RegExp(v);
    return true;
  } catch {
    return false;
  }
}

/** The comparison the runner uses when a step does not set one. */
function defaultOperator(s: BrowserStep): string {
  if (s.action === 'wait_for_url' || s.action === 'assert_url') return isSlashRegex(str(s.value)) ? 'matches' : 'contains';
  if (s.action === 'assert_attribute') return 'equals';
  if (s.action === 'assert_count') return 'eq';
  return 'contains';
}

const newRequest = (): ApiStep => ({ name: 'HTTP request', method: 'GET', url: '', assertions: [{ source: 'status', operator: 'eq', target: '200' }] });

function actionDefaults(action: BrowserAction): Partial<BrowserStep> {
  switch (action) {
    case 'goto':
    case 'fill':
    case 'switch_tab':
    case 'assert_request':
      return { value: '' };
    case 'wait':
      return { value: '1000' };
    case 'assert_count':
      return { value: '1' };
    case 'http':
      return { request: newRequest() };
    case 'extract':
      return { variable: '', from: 'text' };
    case 'dialog':
      return { accept: true };
    default:
      return {};
  }
}

const newStep = (action: BrowserAction): StepState => ({ __key: newKey(), __open: true, action, ...actionDefaults(action) });

/** Switches a step to another action, keeping the element and any value that still means the same thing. */
function changeAction(s: StepState, action: BrowserAction): StepState {
  const from = BROWSER_ACTION_META[s.action] as BrowserActionMeta | undefined;
  const to = BROWSER_ACTION_META[action];
  const keepValue = to.value !== 'none' && Boolean(from?.valueLabel) && from?.valueLabel === to.valueLabel && Boolean(from?.code) === Boolean(to.code);
  const next: StepState = { ...s, action, operator: undefined, value: keepValue ? s.value : undefined };
  if (to.selector === 'none') {
    next.selector = undefined;
    next.locator = undefined;
  }
  const defaults = Object.entries(actionDefaults(action)).filter(([k]) => next[k as keyof StepState] === undefined);
  return { ...next, ...Object.fromEntries(defaults) };
}

const hasLocatorValue = (l: BrowserLocator | undefined) => Object.entries(l ?? {}).some(([k, v]) => k !== 'exact' && typeof v === 'string' && v.trim() !== '');

/** True while the steps are still the defaults of a new test (an empty "Go to URL" and a page check). */
function isPristine(steps: BrowserStep[]): boolean {
  return steps.every(
    (s) =>
      (s.action === 'goto' && !str(s.value).trim() && !str(s.selector).trim()) ||
      (s.action === 'assert_visible' && s.selector === 'body' && !hasLocatorValue(s.locator)),
  );
}

function stepTitle(s: StepState, tests: Array<{ id: string; name: string }>): string {
  if (str(s.name).trim()) return str(s.name);
  const meta = BROWSER_ACTION_META[s.action] as BrowserActionMeta | undefined;
  if (!meta) return s.action;
  if (s.action === 'subtest') {
    const t = tests.find((x) => x.id === s.testId);
    return t ? `Run “${t.name}”` : 'Run another test';
  }
  if (s.action === 'http') return str(s.request?.url).trim() ? `${s.request?.method ?? 'GET'} ${s.request?.url}` : 'HTTP request';
  if (meta.selector === 'required' && !hasTarget(s)) return actionLabel(s.action);
  if (meta.value === 'required' && !str(s.value).trim()) return actionLabel(s.action);
  return describeBrowserStep(s) || actionLabel(s.action);
}

/** A step as it will be saved (pruned and cleaned), to check it the way saving does. */
const builtStep = (s: StepState): BrowserStep => ((buildConfig('browser', { __mode: 'steps', steps: [s] }).steps as BrowserStep[] | undefined) ?? [])[0] ?? s;

const readBase64 = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('Could not read the file'));
    r.readAsDataURL(f);
  });

const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

// ------------------------------------------------------------------ editor

export function BrowserEditor({ config, onChange, isAdmin }: EditorProps & { isAdmin: boolean }) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  const mode = (config.__mode as 'steps' | 'script' | undefined) ?? (str(config.script).trim() ? 'script' : 'steps');
  const steps = (config.steps as StepState[] | undefined) ?? [];
  const setSteps = (s: StepState[]) => set({ steps: s });
  const devices = (config.devices as DeviceId[] | undefined) ?? [];
  const { id: selfId } = useParams();
  const overview = useSyntheticsOverview();
  const tests = overview.data?.tests ?? [];
  const subtests = tests.filter((t) => t.type === 'browser' && t.id !== selfId);
  const [recorder, setRecorder] = useState<RecorderStart | null>(null);
  const [importMode, setImportMode] = useState<'replace' | 'append' | null>(null);
  const [importKey, setImportKey] = useState(0);
  const [variablesKey, setVariablesKey] = useState(0);
  const [drag, setDrag] = useState<{ from: number; over: number; after: boolean } | null>(null);
  const pristine = isPristine(steps);

  // `/monitors/new?type=browser&url=…` (RUM coverage's "Create test") starts the new test at that page.
  const [searchParams] = useSearchParams();
  const prefillUrl = selfId ? null : searchParams.get('url');
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !prefillUrl || !/^https?:\/\/\S+$/i.test(prefillUrl)) return;
    prefilled.current = true;
    const list = keyed(steps);
    const first = list.findIndex((s) => s.action === 'goto');
    if (mode !== 'steps' || !pristine || first < 0) return;
    list[first] = { ...list[first]!, value: prefillUrl };
    setSteps(list);
  });

  const insert = (at: number, action: BrowserAction) => {
    if (steps.length >= MAX_STEPS) return;
    const list = keyed(steps);
    setSteps([...list.slice(0, at), newStep(action), ...list.slice(at)]);
  };
  const duplicate = (i: number) => {
    const list = keyed(steps);
    const copy: StepState = { ...structuredClone(list[i]!), __key: newKey(), __open: true };
    if (str(copy.name).trim()) copy.name = `${copy.name} (copy)`;
    setSteps([...list.slice(0, i + 1), copy, ...list.slice(i + 1)]);
  };
  const dropAt = (d: { from: number; over: number; after: boolean }) => {
    let to = d.after ? d.over + 1 : d.over;
    if (d.from < to) to -= 1;
    return to;
  };

  const recordFresh = () => {
    const built = buildConfig('browser', { ...config, __mode: 'steps' });
    const firstUrl = steps.find((s) => s.action === 'goto' && str(s.value).trim())?.value;
    setRecorder({
      url: firstUrl,
      device: devices[0],
      config: { ...built, script: undefined, steps: [{ action: 'screenshot' }] },
      testId: selfId ?? null,
      note: pristine ? undefined : `Recording from scratch replaces the ${steps.length} current steps when you finish.`,
    });
  };
  const recordFrom = (fromStep: number) => {
    const built = buildConfig('browser', { ...config, __mode: 'steps' });
    const issue = validateBrowserConfig(built);
    if (issue) {
      toast.error('Fix the steps before recording from them', { description: issue });
      return;
    }
    setRecorder({ device: devices[0], config: built, fromStep, testId: selfId ?? null });
  };
  const onRecorded = (r: RecorderResult) => {
    const fresh = recorder?.fromStep === undefined;
    const added = r.steps.length - (recorder?.fromStep ?? 0);
    const patch: Cfg = { steps: keyed([...r.steps, ...r.tail] as StepState[]), __mode: 'steps' };
    if (fresh && !devices.length && r.device !== 'desktop') patch.devices = [r.device];
    set(patch);
    setRecorder(null);
    if (added > 0) toast.success(`Recorded ${added} step${added === 1 ? '' : 's'}`, { description: 'Review them, then save the test.' });
  };

  const openImport = (m: 'replace' | 'append') => {
    setImportKey((k) => k + 1);
    setImportMode(m);
  };
  const onImported = (r: ImportedRecording) => {
    const imported = (r.config.steps ?? []) as StepState[];
    const base = importMode === 'append' ? keyed(steps) : [];
    const next = keyed([...base, ...imported]);
    const patch: Cfg = { steps: next.slice(0, MAX_STEPS), __mode: 'steps' };
    if (!devices.length && !config.viewport) {
      if (r.config.devices?.length) patch.devices = r.config.devices;
      else if (r.config.viewport) patch.viewport = r.config.viewport;
    }
    if (r.config.variables && Object.keys(r.config.variables).length) {
      patch.variables = { ...r.config.variables, ...(config.variables as Record<string, string> | undefined) };
      setVariablesKey((k) => k + 1);
    }
    set(patch);
    setImportMode(null);
    const notes = [r.skipped.length ? `${r.skipped.length} line${r.skipped.length === 1 ? ' was' : 's were'} skipped` : '', next.length > MAX_STEPS ? `only the first ${MAX_STEPS} steps were kept` : '']
      .filter(Boolean)
      .join('; ');
    toast.success(`Imported ${imported.length} step${imported.length === 1 ? '' : 's'}`, notes ? { description: `${notes.charAt(0).toUpperCase()}${notes.slice(1)}.` } : undefined);
  };

  const importControl = pristine ? (
    <Button size="sm" icon={<FileUp />} onClick={() => openImport('replace')}>
      Import
    </Button>
  ) : (
    <Menu
      align="right"
      width="w-56"
      trigger={({ toggle }) => (
        <Button size="sm" icon={<FileUp />} onClick={toggle}>
          Import <ChevronDown className="size-3 text-zinc-500" />
        </Button>
      )}
      items={[
        { label: `Replace the ${pluralize(steps.length, 'step')}`, onClick: () => openImport('replace') },
        { label: 'Add after the last step', onClick: () => openImport('append'), disabled: steps.length >= MAX_STEPS },
      ]}
    />
  );
  const recordControl = pristine ? (
    <Button size="sm" variant="primary" icon={<CircleDot />} onClick={recordFresh}>
      Record
    </Button>
  ) : (
    <Menu
      align="right"
      width="w-60"
      trigger={({ toggle }) => (
        <Button size="sm" variant="primary" icon={<CircleDot />} onClick={toggle}>
          Record <ChevronDown className="size-3" />
        </Button>
      )}
      items={[
        { label: 'Continue after the last step', icon: <CornerDownRight />, onClick: () => recordFrom(steps.length), disabled: steps.length >= MAX_STEPS },
        { label: 'Record from scratch', icon: <CircleDot />, onClick: recordFresh },
      ]}
    />
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<'steps' | 'script'>
          value={mode}
          onChange={(m) => set({ __mode: m })}
          options={[
            { value: 'steps', label: 'Steps', count: steps.length || undefined },
            { value: 'script', label: 'Playwright script', icon: isAdmin ? undefined : <Lock /> },
          ]}
        />
        {mode === 'steps' && steps.length > 0 && (
          <div className="flex items-center gap-1.5">
            {importControl}
            {recordControl}
          </div>
        )}
      </div>

      {mode === 'steps' ? (
        steps.length ? (
          <div className="flex flex-col">
            {steps.map((s, i) => {
              const to = drag && drag.over === i ? dropAt(drag) : null;
              const line = drag && drag.over === i && to !== drag.from ? (drag.after ? 'after' : 'before') : null;
              return (
                <div
                  key={rowKey(s, i)}
                  className="relative py-[3px]"
                  onDragOver={(e: DragEvent<HTMLDivElement>) => {
                    if (!drag || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    const r = e.currentTarget.getBoundingClientRect();
                    const after = e.clientY > r.top + r.height / 2;
                    if (drag.over !== i || drag.after !== after) setDrag({ ...drag, over: i, after });
                  }}
                  onDrop={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    const target = dropAt(drag);
                    if (target !== drag.from) setSteps(move(keyed(steps), drag.from, target));
                    setDrag(null);
                  }}
                >
                  {line && (
                    <div
                      className={clsx(
                        'pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-accent-400 shadow-[0_0_6px] shadow-accent-400/60',
                        line === 'before' ? 'top-0 -translate-y-1/2' : 'bottom-0 translate-y-1/2',
                      )}
                    />
                  )}
                  <StepCard
                    step={s}
                    index={i}
                    total={steps.length}
                    tests={tests}
                    subtests={subtests}
                    dragging={drag?.from === i}
                    onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
                    onRemove={() => setSteps(keyed(steps).filter((_, j) => j !== i))}
                    onDuplicate={() => duplicate(i)}
                    onMove={(dir) => setSteps(move(keyed(steps), i, i + dir))}
                    onInsertBelow={(a) => insert(i + 1, a)}
                    onRecordAfter={() => recordFrom(i + 1)}
                    onDragStart={() => setDrag({ from: i, over: i, after: false })}
                    onDragEnd={() => setDrag(null)}
                  />
                </div>
              );
            })}
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <ActionPicker
                onPick={(a) => insert(steps.length, a)}
                trigger={({ toggle }) => (
                  <AddButton onClick={toggle} disabled={steps.length >= MAX_STEPS}>
                    Add step
                  </AddButton>
                )}
              />
              {steps.length > 1 && <span className="text-[11px] text-zinc-600">Drag the handle to reorder</span>}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-zinc-800 px-4 py-8 text-center">
            <div className="text-[13px] font-medium text-zinc-200">No steps yet</div>
            <p className="max-w-xs text-xs leading-relaxed text-zinc-500">
              Record the journey in a live browser, import a Chrome DevTools or Playwright recording, or add steps one by one.
            </p>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="primary" icon={<CircleDot />} onClick={recordFresh}>
                Record
              </Button>
              <Button size="sm" icon={<FileUp />} onClick={() => openImport('replace')}>
                Import
              </Button>
            </div>
            <ActionPicker
              onPick={(a) => insert(0, a)}
              trigger={({ toggle }) => <AddButton onClick={toggle}>Add a step</AddButton>}
            />
          </div>
        )
      ) : (
        <ScriptField script={str(config.script)} isAdmin={isAdmin} onChange={(script) => set({ script })} />
      )}

      <Field
        label="Devices"
        hint={
          devices.length
            ? `Each device runs the whole journey${devices.length > 1 ? `: ${devices.length} runs per location` : ''}.`
            : 'None selected: the test runs in a desktop browser at the viewport below.'
        }
      >
        <DevicePicker value={devices} onChange={(d) => set({ devices: d })} />
      </Field>
      {!devices.length && <ViewportFields value={config.viewport as { width?: number; height?: number } | undefined} onChange={(viewport) => set({ viewport })} />}

      <Field label="Screenshots" hint="Step screenshots show in each run's timeline. Without them, only a failing step is captured.">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Select
            inputSize="sm"
            className="w-56"
            aria-label="Result screenshot"
            value={str(config.screenshot) || 'on_failure'}
            options={[
              { value: 'on_failure', label: 'Keep when the test fails' },
              { value: 'always', label: 'Keep for every run' },
              { value: 'never', label: 'Never take screenshots' },
            ]}
            onChange={(e) => set({ screenshot: e.target.value })}
          />
          <Toggle
            size="sm"
            checked={config.stepScreenshots !== false && config.screenshot !== 'never'}
            disabled={config.screenshot === 'never'}
            onChange={(v) => set({ stepScreenshots: v })}
            label="After every step"
          />
        </div>
      </Field>

      <EmulationCard value={(config.emulation as BrowserEmulation | undefined) ?? {}} onChange={(emulation) => set({ emulation })} />

      <Field
        label="Test variables"
        aside={<TemplateHelp />}
        hint={
          mode === 'script' ? (
            <>
              Read them as <code className="text-zinc-300">vars.NAME</code> in the script.
            </>
          ) : (
            <>
              Use as <code className="text-zinc-300">{'{{ NAME }}'}</code> in step values, next to global variables and values extracted by earlier steps.
            </>
          )
        }
      >
        <KeyValueEditor
          key={variablesKey}
          value={config.variables as Record<string, string> | undefined}
          onChange={(v) => set({ variables: v })}
          keyPlaceholder="BASE_URL"
          valuePlaceholder="https://shop.example.com"
          addLabel="Add variable"
        />
      </Field>

      <ImportRecordingDialog
        key={importKey}
        open={importMode !== null}
        onClose={() => setImportMode(null)}
        onImport={onImported}
        confirmLabel={importMode === 'append' ? 'Add steps' : 'Import steps'}
      />
      <RecorderDialog start={recorder} onClose={() => setRecorder(null)} onDone={onRecorded} />
    </div>
  );
}

// ------------------------------------------------------------------ steps

function StepCard({
  step,
  index,
  total,
  tests,
  subtests,
  dragging,
  onChange,
  onRemove,
  onDuplicate,
  onMove,
  onInsertBelow,
  onRecordAfter,
  onDragStart,
  onDragEnd,
}: {
  step: StepState;
  index: number;
  total: number;
  tests: Array<{ id: string; name: string }>;
  subtests: Array<{ id: string; name: string }>;
  dragging: boolean;
  onChange: (s: StepState) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onMove: (dir: -1 | 1) => void;
  onInsertBelow: (a: BrowserAction) => void;
  onRecordAfter: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const open = step.__open ?? (step.action === 'goto' && !str(step.value).trim());
  const issue = open ? null : browserStepIssue(builtStep(step));
  const set = (patch: Partial<StepState>) => onChange({ ...step, ...patch });
  return (
    <div
      ref={card}
      className={clsx(
        'group/step rounded-lg border bg-zinc-900/40 transition-colors',
        open ? 'border-zinc-700/80 bg-zinc-900/70' : 'border-zinc-800 hover:border-zinc-700',
        dragging && 'opacity-40',
      )}
    >
      <div className="flex h-9 items-center gap-1.5 pr-1">
        <span
          draggable
          title="Drag to reorder"
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData(DRAG_TYPE, String(index));
            if (card.current) e.dataTransfer.setDragImage(card.current, 16, 18);
            onDragStart();
          }}
          onDragEnd={onDragEnd}
          className="flex h-full w-5 shrink-0 cursor-grab items-center justify-center text-zinc-600 hover:text-zinc-300 active:cursor-grabbing"
        >
          <GripVertical className="size-3.5" />
        </span>
        <span className="w-4 shrink-0 text-right text-[11px] font-semibold text-zinc-500 tabular-nums">{index + 1}</span>
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-zinc-800/80 text-zinc-300 [&_svg]:size-3.5">
          <ActionIcon action={step.action} />
        </span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => set({ __open: !open })}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 pl-0.5 text-left"
        >
          <span className="truncate text-[13px] text-zinc-200">{stepTitle(step, tests)}</span>
          {step.critical === false && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">optional</span>}
          {step.continueOnFailure && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">continues</span>}
          {issue && (
            <span title={`This step ${issue}`} className="flex shrink-0 text-amber-400">
              <TriangleAlert className="size-3.5" aria-label={`This step ${issue}`} />
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/step:opacity-100 focus-within:opacity-100 has-[[role=dialog]]:opacity-100 [@media(hover:none)]:opacity-100">
          <ActionPicker
            align="right"
            onPick={onInsertBelow}
            trigger={({ toggle }) => (
              <IconBtn label="Insert a step below" onClick={toggle} disabled={total >= MAX_STEPS}>
                <Plus />
              </IconBtn>
            )}
          />
          <IconBtn label="Duplicate step" onClick={onDuplicate} disabled={total >= MAX_STEPS}>
            <Copy />
          </IconBtn>
          <IconBtn label="Delete step" danger onClick={onRemove}>
            <Trash2 />
          </IconBtn>
        </div>
        <Menu
          align="right"
          width="w-56"
          trigger={({ toggle }) => (
            <IconBtn label="Step actions" onClick={toggle}>
              <EllipsisVertical />
            </IconBtn>
          )}
          items={[
            { label: 'Record after this step', icon: <CircleDot />, onClick: onRecordAfter, disabled: total >= MAX_STEPS },
            'divider',
            { label: 'Move up', icon: <ArrowUp />, onClick: () => onMove(-1), disabled: index === 0 },
            { label: 'Move down', icon: <ArrowDown />, onClick: () => onMove(1), disabled: index === total - 1 },
            { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate, disabled: total >= MAX_STEPS },
            'divider',
            { label: 'Delete', icon: <Trash2 />, onClick: onRemove, danger: true },
          ]}
        />
      </div>
      {open && (
        <div className="flex flex-col gap-3 border-t border-zinc-800/70 p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field label="Action">
              <Select inputSize="sm" value={step.action} onChange={(e) => onChange(changeAction(step, e.target.value as BrowserAction))}>
                {actionsByGroup().map((g) => (
                  <optgroup key={g.group} label={g.label}>
                    {g.actions.map((a) => (
                      <option key={a} value={a}>
                        {BROWSER_ACTION_META[a].label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </Select>
            </Field>
            <Field label="Name">
              <Input inputSize="sm" value={str(step.name)} maxLength={200} placeholder={stepTitle({ ...step, name: undefined }, tests)} onChange={(e) => set({ name: e.target.value })} />
            </Field>
          </div>
          <ActionFields step={step} set={set} subtests={subtests} />
          <StepOutcome step={step} set={set} />
        </div>
      )}
    </div>
  );
}

function StepOutcome({ step, set }: { step: StepState; set: (patch: Partial<StepState>) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-zinc-800/60 pt-3">
      {!NO_TIMEOUT.has(step.action) && (
        <label className="flex items-center gap-2 text-xs text-zinc-400">
          Timeout
          <NumberInput
            inputSize="sm"
            className="w-28"
            value={step.timeoutMs ?? null}
            min={100}
            max={120_000}
            step={1000}
            suffix="ms"
            placeholder={NAV_ACTIONS.has(step.action) ? '30000' : '10000'}
            onChange={(n) => set({ timeoutMs: n ?? undefined })}
          />
        </label>
      )}
      <Checkbox checked={step.critical !== false} onChange={(v) => set({ critical: v ? undefined : false })} label="Failure fails the test" />
      <Checkbox checked={Boolean(step.continueOnFailure)} onChange={(v) => set({ continueOnFailure: v || undefined })} label="Continue after a failure" />
    </div>
  );
}

/** The fields of one action, below the action and name. */
function ActionFields({ step, set, subtests }: { step: StepState; set: (patch: Partial<StepState>) => void; subtests: Array<{ id: string; name: string }> }) {
  const keysId = useId();
  const a = step.action;
  const meta = BROWSER_ACTION_META[a] as BrowserActionMeta | undefined;
  if (!meta) return <p className="text-xs text-amber-300">Opsvorn does not know the action “{a}”. Choose another one.</p>;
  const v = str(step.value);
  const onValue = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set({ value: e.target.value });
  const from = step.from ?? (hasTarget(step) ? 'text' : 'url');
  const showTarget = meta.selector !== 'none' && !(a === 'extract' && (from === 'js' || from === 'url'));
  const targetLabel = a === 'upload' ? 'File input' : a === 'drag' ? 'Element to drag' : a === 'switch_frame' ? 'Frame' : 'Element';
  const target = showTarget ? (
    <TargetEditor
      label={targetLabel}
      optional={meta.selector === 'optional'}
      placeholder={meta.selectorPlaceholder}
      value={{ selector: step.selector, locator: step.locator }}
      onChange={(t) => set({ selector: t.selector, locator: t.locator })}
    />
  ) : null;
  const text = (label: string, opts: { mono?: boolean; hint?: ReactNode; placeholder?: string } = {}) => (
    <Field label={label} hint={opts.hint}>
      <Input inputSize="sm" mono={opts.mono} value={v} placeholder={opts.placeholder ?? meta.valuePlaceholder} onChange={onValue} />
    </Field>
  );
  const comparison = (label: string, mono?: boolean) => (
    <Field label={label}>
      <div className="flex items-center gap-1.5">
        <Select inputSize="sm" className="w-36 shrink-0" aria-label="Comparison" value={step.operator ?? defaultOperator(step)} options={TEXT_OPTIONS} onChange={(e) => set({ operator: e.target.value })} />
        <Input inputSize="sm" mono={mono} className="min-w-0 flex-1" value={v} placeholder={meta.valuePlaceholder} onChange={onValue} />
      </div>
    </Field>
  );

  let fields: ReactNode = null;
  let targetPlaced = false;
  switch (a) {
    case 'goto':
      fields = text('URL', { mono: true });
      break;
    case 'fill':
      fields = text('Text', { hint: 'Empty clears the field. Use {{ VARIABLE }} for credentials and test data.' });
      break;
    case 'type':
      fields = (
        <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] gap-2">
          {text('Text')}
          <Field label="Delay per key">
            <NumberInput inputSize="sm" value={step.delayMs ?? null} min={0} max={1000} suffix="ms" placeholder="50" onChange={(n) => set({ delayMs: n ?? undefined })} />
          </Field>
        </div>
      );
      break;
    case 'press':
      fields = (
        <Field label="Key" hint="A key name, or a combination such as Control+A.">
          <Input inputSize="sm" mono list={keysId} value={v} placeholder={meta.valuePlaceholder} onChange={onValue} />
          <datalist id={keysId}>
            {KEYS.map((k) => (
              <option key={k} value={k} />
            ))}
          </datalist>
        </Field>
      );
      break;
    case 'select':
      fields = text('Option');
      break;
    case 'scroll':
      fields = text('Where', { hint: hasTarget(step) ? 'Ignored: the element above is scrolled into view.' : 'top, bottom, up, down, a pixel offset or x,y.' });
      break;
    case 'upload':
      fields = <UploadFiles files={step.files ?? []} onChange={(files) => set({ files })} />;
      break;
    case 'drag': {
      const { selector, ...locator } = step.target ?? {};
      fields = (
        <TargetEditor
          label="Drop on"
          value={{ selector, locator: Object.keys(locator).length ? locator : undefined }}
          onChange={(t) => set({ target: { ...(t.locator ?? {}), ...(t.selector !== undefined ? { selector: t.selector } : {}) } })}
        />
      );
      break;
    }
    case 'dialog':
      fields = (
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<'accept' | 'dismiss'>
            size="sm"
            value={step.accept === false ? 'dismiss' : 'accept'}
            onChange={(x) => set({ accept: x === 'accept' })}
            options={[
              { value: 'accept', label: 'Accept' },
              { value: 'dismiss', label: 'Dismiss' },
            ]}
          />
          {step.accept !== false && <Input inputSize="sm" className="min-w-0 flex-1" aria-label="Prompt text" value={v} placeholder={meta.valuePlaceholder} onChange={onValue} />}
        </div>
      );
      break;
    case 'wait':
      fields = (
        <Field label="Wait for" hint="At most 60 seconds. Waiting for an element or a URL is faster and less flaky than a fixed pause.">
          <NumberInput inputSize="sm" className="w-40" value={v.trim() === '' ? null : Number(v)} min={0} max={60_000} step={500} suffix="ms" onChange={(n) => set({ value: n === null ? '' : String(n) })} />
        </Field>
      );
      break;
    case 'wait_for_url':
    case 'assert_url':
      fields = comparison('URL', true);
      break;
    case 'assert_title':
      fields = comparison('Title');
      break;
    case 'assert_text':
      fields = comparison('Text');
      break;
    case 'assert_download':
      fields = comparison('File name');
      break;
    case 'assert_page_contains':
    case 'assert_page_not_contains':
      fields = text('Text');
      break;
    case 'assert_attribute':
      fields = (
        <>
          <Field label="Attribute">
            <Input inputSize="sm" mono value={str(step.attribute)} placeholder="href, aria-expanded, data-state" onChange={(e) => set({ attribute: e.target.value })} />
          </Field>
          {comparison('Value')}
        </>
      );
      break;
    case 'assert_count':
      fields = (
        <Field label="Count">
          <div className="flex items-center gap-1.5">
            <Select inputSize="sm" className="w-20 shrink-0" aria-label="Comparison" value={step.operator ?? 'eq'} options={COUNT_OPTIONS} onChange={(e) => set({ operator: e.target.value })} />
            <NumberInput inputSize="sm" className="min-w-0 flex-1" value={v.trim() === '' ? null : Number(v)} min={0} onChange={(n) => set({ value: n === null ? '' : String(n) })} />
          </div>
        </Field>
      );
      break;
    case 'assert_request':
      fields = (
        <>
          {text('URL', { mono: true, hint: 'A substring, a glob such as **/api/* or a /regex/. Empty matches any request.' })}
          <div className="grid grid-cols-2 gap-2">
            <Field label="Method">
              <Select
                inputSize="sm"
                value={str(step.method)}
                options={[{ value: '', label: 'Any method' }, ...HTTP_METHODS.map((m) => ({ value: m, label: m }))]}
                onChange={(e) => set({ method: e.target.value || undefined })}
              />
            </Field>
            <Field label="Status">
              <Input inputSize="sm" mono value={str(step.status)} placeholder="Below 400" onChange={(e) => set({ status: e.target.value })} />
            </Field>
          </div>
        </>
      );
      break;
    case 'run_js':
    case 'assert_js':
      fields = (
        <Field label={meta.valueLabel ?? 'Code'} hint={a === 'assert_js' ? 'Runs in the page; the step fails unless the result is truthy.' : 'Runs in the page. Return a value to see it in the run.'}>
          <Textarea mono rows={4} value={v} placeholder={meta.valuePlaceholder} spellCheck={false} onChange={onValue} />
        </Field>
      );
      break;
    case 'assert_visual':
      fields = (
        <>
          <Field label="Allowed difference" hint="Share of the pixels that may change before the step fails. Anti-aliasing never counts.">
            <NumberInput
              inputSize="sm"
              className="w-40"
              value={step.threshold === undefined ? null : Math.round(step.threshold * 10_000) / 100}
              min={0}
              max={100}
              step={0.5}
              suffix="%"
              placeholder="1"
              onChange={(n) => set({ threshold: n === null ? undefined : n / 100 })}
            />
          </Field>
          <Baselines value={step.baselines} onChange={(baselines) => set({ baselines })} />
        </>
      );
      break;
    case 'extract':
      targetPlaced = true;
      fields = (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field label="Variable">
              <Input inputSize="sm" mono value={str(step.variable)} maxLength={64} placeholder="ORDER_ID" onChange={(e) => set({ variable: e.target.value })} />
            </Field>
            <Field label="From">
              <Select inputSize="sm" value={from} options={EXTRACT_OPTIONS} onChange={(e) => set({ from: e.target.value as BrowserStep['from'] })} />
            </Field>
          </div>
          {target}
          {from === 'attribute' && (
            <Field label="Attribute">
              <Input inputSize="sm" mono value={str(step.attribute)} placeholder="href" onChange={(e) => set({ attribute: e.target.value })} />
            </Field>
          )}
          {from === 'js' ? (
            <Field label="Expression" hint="Runs in the page; the result becomes the variable's value.">
              <Textarea mono rows={3} value={v} placeholder="document.querySelector('#order').dataset.id" spellCheck={false} onChange={onValue} />
            </Field>
          ) : (
            text('Pattern', { mono: true, hint: 'Optional regular expression: its first group, or the whole match, is kept.' })
          )}
          <p className="text-[11px] text-zinc-500">
            Later steps read it as <code className="text-zinc-300">{`{{ ${str(step.variable).trim() || 'NAME'} }}`}</code>.
          </p>
        </>
      );
      break;
    case 'http':
      fields = <RequestFields step={step.request ?? newRequest()} onChange={(request) => set({ request })} />;
      break;
    case 'subtest':
      fields = (
        <Field label="Browser test to run" hint="Its steps run here, in the same page, and share variables with this test.">
          <Select
            inputSize="sm"
            value={str(step.testId)}
            placeholder={subtests.length ? 'Choose a test…' : 'No other browser tests yet'}
            options={subtests.map((t) => ({ value: t.id, label: t.name }))}
            onChange={(e) => set({ testId: e.target.value })}
          />
        </Field>
      );
      break;
    case 'switch_tab':
      fields = text('Tab', { placeholder: meta.valuePlaceholder });
      break;
    case 'switch_frame':
      fields = text('Or', { placeholder: 'main' });
      break;
  }
  return (
    <>
      {!targetPlaced && target}
      {fields}
      {CLICK_ACTIONS.has(a) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="text-xs text-zinc-400">While holding</span>
          {KEY_MODIFIERS.map((m) => (
            <Checkbox
              key={m}
              label={m}
              checked={Boolean(step.modifiers?.includes(m))}
              onChange={(on) => set({ modifiers: on ? [...(step.modifiers ?? []), m] : (step.modifiers ?? []).filter((x) => x !== m) })}
            />
          ))}
        </div>
      )}
      {meta.help && <p className="text-[11px] leading-relaxed text-zinc-500">{meta.help}</p>}
    </>
  );
}

/**
 * Where an element is: one or more locator strategies, tried in a fixed order (role, label,
 * placeholder, text, test ID, then CSS and XPath). A lone CSS selector is saved as `selector`.
 */
/** The accepted baselines of a visual check, one per device, each of which can be dropped. */
function Baselines({ value, onChange }: { value: Record<string, string> | undefined; onChange: (v: Record<string, string> | undefined) => void }) {
  const entries = Object.entries(value ?? {});
  return (
    <Field
      label="Baselines"
      hint={
        entries.length
          ? 'Removing a baseline makes the next run capture a new screenshot to accept.'
          : 'None yet. Save the test and run it, then accept the screenshot from the run page; each device keeps its own baseline.'
      }
    >
      {entries.length > 0 && (
        <div className="flex flex-wrap gap-2.5">
          {entries.map(([key, id]) => (
            <div key={key} className="group relative w-36 overflow-hidden rounded-md border border-zinc-800 bg-zinc-950">
              <a href={baselineUrl(id)!} target="_blank" rel="noreferrer" title="Open the baseline">
                <img src={baselineUrl(id)!} alt={`Baseline ${key ? deviceLabel(key as DeviceId) : 'viewport'}`} loading="lazy" className="h-20 w-full object-cover object-top" />
              </a>
              <div className="flex items-center gap-1.5 border-t border-zinc-800 px-2 py-1 text-[11px] text-zinc-400">
                {key ? <DeviceIcon device={key as DeviceId} className="size-3" /> : null}
                <span className="min-w-0 flex-1 truncate">{key ? deviceLabel(key as DeviceId) : 'Test viewport'}</span>
                <button
                  type="button"
                  aria-label={`Remove the ${key ? deviceLabel(key as DeviceId) : 'viewport'} baseline`}
                  title="Remove baseline"
                  onClick={() => {
                    const next = { ...value };
                    delete next[key];
                    onChange(Object.keys(next).length ? next : undefined);
                  }}
                  className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-300"
                >
                  <X className="size-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Field>
  );
}

function TargetEditor({
  label,
  value,
  onChange,
  placeholder,
  optional,
}: {
  label: string;
  value: Target;
  onChange: (t: Target) => void;
  placeholder?: string;
  optional?: boolean;
}) {
  const rolesId = useId();
  const loc: BrowserLocator = { ...(value.selector !== undefined && value.locator?.css === undefined ? { css: value.selector } : {}), ...value.locator };
  const used = LOCATOR_FIELDS.filter((f) => loc[f.key] !== undefined).map((f) => f.key);
  const rows: LocatorKey[] = used.length ? used : ['css'];
  const commit = (next: BrowserLocator) => {
    const clean = Object.fromEntries(Object.entries(next).filter(([, x]) => x !== undefined)) as BrowserLocator;
    const keys = LOCATOR_FIELDS.filter((f) => clean[f.key] !== undefined).map((f) => f.key);
    if (keys.length <= 1 && (keys[0] ?? 'css') === 'css') onChange({ selector: clean.css ?? '', locator: undefined });
    else onChange({ selector: undefined, locator: clean });
  };
  const free = LOCATOR_FIELDS.filter((f) => !rows.includes(f.key));
  const fuzzy = rows.some((k) => k === 'role' || k === 'label' || k === 'placeholder' || k === 'text');
  const addFallback = () => {
    const k = (['css', 'xpath'] as LocatorKey[]).find((x) => !rows.includes(x)) ?? free[0]?.key;
    if (k) commit({ ...loc, ...(loc.css === undefined && rows.includes('css') ? { css: '' } : {}), [k]: '' });
  };
  return (
    <Field
      label={
        <>
          {label}
          {optional && <span className="ml-1 font-normal text-zinc-500">(optional)</span>}
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        {rows.map((k) => {
          const field = LOCATOR_FIELDS.find((f) => f.key === k)!;
          return (
            <div key={k} className="flex items-center gap-1.5">
              <Select
                inputSize="sm"
                className="w-[6.5rem] shrink-0"
                aria-label="Locator strategy"
                value={k}
                options={LOCATOR_FIELDS.filter((f) => f.key === k || !rows.includes(f.key)).map((f) => ({ value: f.key, label: f.label }))}
                onChange={(e) => {
                  const to = e.target.value as LocatorKey;
                  commit({ ...loc, [k]: undefined, [to]: loc[k] ?? '', ...(k === 'role' ? { name: undefined } : {}) });
                }}
              />
              {k === 'role' ? (
                <>
                  <div className="w-24 shrink-0">
                    <Input inputSize="sm" mono list={rolesId} aria-label="Role" value={str(loc.role)} placeholder="button" onChange={(e) => commit({ ...loc, role: e.target.value })} />
                  </div>
                  <Input inputSize="sm" className="min-w-0 flex-1" aria-label="Accessible name" value={str(loc.name)} placeholder="Accessible name" onChange={(e) => commit({ ...loc, name: e.target.value })} />
                  <datalist id={rolesId}>
                    {ROLES.map((r) => (
                      <option key={r} value={r} />
                    ))}
                  </datalist>
                </>
              ) : (
                <Input
                  inputSize="sm"
                  mono={k === 'css' || k === 'xpath' || k === 'testId'}
                  className="min-w-0 flex-1"
                  aria-label={field.label}
                  value={str(loc[k])}
                  placeholder={k === 'css' && rows.length === 1 && placeholder ? placeholder : field.placeholder}
                  onChange={(e) => commit({ ...loc, [k]: e.target.value })}
                />
              )}
              {rows.length > 1 && (
                <IconBtn label={`Remove the ${field.label} locator`} onClick={() => commit({ ...loc, [k]: undefined, ...(k === 'role' ? { name: undefined } : {}) })}>
                  <X />
                </IconBtn>
              )}
            </div>
          );
        })}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {free.length > 0 && <AddButton onClick={addFallback}>Add fallback</AddButton>}
          {fuzzy && <Checkbox checked={Boolean(loc.exact)} onChange={(on) => commit({ ...loc, exact: on || undefined })} label={<span className="text-xs">Exact text match</span>} />}
          {rows.length > 1 && <span className="text-[11px] text-zinc-500">Tried top to bottom; runs flag steps that only matched a fallback.</span>}
        </div>
      </div>
    </Field>
  );
}

function UploadFiles({ files, onChange }: { files: UploadFile[]; onChange: (f: UploadFile[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const add = async (picked: File[]) => {
    if (!picked.length) return;
    const room = 5 - files.length;
    if (picked.length > room) toast.error('A step can upload at most 5 files');
    const added: UploadFile[] = [];
    for (const f of picked.slice(0, Math.max(room, 0))) {
      if (f.size > 1_000_000) {
        toast.error(`${f.name} is larger than 1 MB`);
        continue;
      }
      try {
        added.push({ name: f.name, ...(f.type ? { mimeType: f.type } : {}), content: await readBase64(f) });
      } catch {
        toast.error(`Could not read ${f.name}`);
      }
    }
    if (added.length) onChange([...files, ...added]);
  };
  return (
    <Field label="Files" hint="Saved with the test: up to 5 files of 1 MB each.">
      <div className="flex flex-col gap-1.5">
        {files.map((f, i) => (
          <div key={`${f.name}-${i}`} className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/50 py-0.5 pr-0.5 pl-2">
            <Paperclip className="size-3.5 shrink-0 text-zinc-500" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{f.name}</span>
            <span className="shrink-0 text-[11px] text-zinc-500">{formatBytes(Math.floor((f.content.length * 3) / 4))}</span>
            <IconBtn label={`Remove ${f.name}`} onClick={() => onChange(files.filter((_, j) => j !== i))}>
              <X />
            </IconBtn>
          </div>
        ))}
        <input
          ref={input}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = '';
            void add(picked);
          }}
        />
        <AddButton disabled={files.length >= 5} onClick={() => input.current?.click()}>
          Add files
        </AddButton>
      </div>
    </Field>
  );
}

/** Searchable action list, grouped like the step's action select. */
function ActionPicker({
  onPick,
  trigger,
  align = 'left',
}: {
  onPick: (a: BrowserAction) => void;
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  align?: 'left' | 'right';
}) {
  return (
    <Popover align={align} width="w-[26rem] max-w-[calc(100vw-2rem)]" trigger={trigger}>
      {(close) => (
        <ActionList
          onPick={(a) => {
            close();
            onPick(a);
          }}
        />
      )}
    </Popover>
  );
}

function ActionList({ onPick }: { onPick: (a: BrowserAction) => void }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const groups = actionsByGroup()
    .map((g) => ({ ...g, actions: g.actions.filter((a) => !needle || actionLabel(a).toLowerCase().includes(needle) || BROWSER_ACTION_META[a].label.toLowerCase().includes(needle)) }))
    .filter((g) => g.actions.length);
  const first = groups[0]?.actions[0];
  return (
    <div className="flex max-h-[26rem] flex-col gap-2">
      <Input
        inputSize="sm"
        autoFocus
        leading={<Search />}
        placeholder="Search actions…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (first) onPick(first);
        }}
      />
      <div className="-mx-1 flex flex-col gap-2.5 overflow-y-auto px-1">
        {groups.map((g) => (
          <div key={g.group}>
            <div className="mb-0.5 px-1.5 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">{g.label}</div>
            <div className="grid grid-cols-2 gap-x-1">
              {g.actions.map((a) => (
                <button
                  key={a}
                  type="button"
                  onClick={() => onPick(a)}
                  className={clsx(
                    'flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-zinc-500',
                    needle && a === first && 'bg-zinc-800/70',
                  )}
                >
                  <ActionIcon action={a} />
                  <span className="truncate">{BROWSER_ACTION_META[a].label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
        {!groups.length && <p className="py-4 text-center text-xs text-zinc-500">No action matches “{q}”</p>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ settings

function DevicePicker({ value, onChange }: { value: DeviceId[]; onChange: (d: DeviceId[]) => void }) {
  return (
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
      {DEVICE_IDS.map((id) => {
        const on = value.includes(id);
        const m = /^(.*?) \((.*)\)$/.exec(DEVICES[id].label);
        return (
          <button
            key={id}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((d) => d !== id) : DEVICE_IDS.filter((d) => d === id || value.includes(d)))}
            className={clsx(
              'flex min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
              on ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
            )}
          >
            <DeviceIcon device={id} className={clsx('size-4 shrink-0', on ? 'text-accent-300' : 'text-zinc-500')} />
            <span className="min-w-0">
              <span className={clsx('block truncate text-xs font-medium', on ? 'text-zinc-100' : 'text-zinc-300')}>{m?.[1] ?? DEVICES[id].label}</span>
              {m && <span className="block truncate text-[10px] text-zinc-500">{m[2]}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function ViewportFields({ value, onChange }: { value: { width?: number; height?: number } | undefined; onChange: (v: { width?: number; height?: number } | undefined) => void }) {
  const update = (patch: { width?: number; height?: number }) => {
    const next = { ...value, ...patch };
    onChange(next.width === undefined && next.height === undefined ? undefined : next);
  };
  return (
    <div className="grid grid-cols-2 gap-2">
      <Field label="Viewport width">
        <NumberInput inputSize="sm" value={value?.width ?? null} min={320} max={3840} suffix="px" placeholder="1440" onChange={(n) => update({ width: n ?? undefined })} />
      </Field>
      <Field label="Viewport height">
        <NumberInput inputSize="sm" value={value?.height ?? null} min={240} max={2160} suffix="px" placeholder="900" onChange={(n) => update({ height: n ?? undefined })} />
      </Field>
    </div>
  );
}

function emulationSummary(e: BrowserEmulation): string {
  const parts: string[] = [];
  const n = (x: unknown[] | Record<string, unknown> | undefined) => (Array.isArray(x) ? x.length : x ? Object.keys(x).length : 0);
  if (e.network && e.network !== 'online') parts.push(NETWORK_LABELS[e.network]);
  if (e.colorScheme) parts.push(e.colorScheme === 'no-preference' ? 'no color preference' : `${e.colorScheme} mode`);
  if (e.locale) parts.push(e.locale);
  if (e.timezoneId) parts.push(e.timezoneId);
  if (e.geolocation) parts.push('geolocation');
  if (e.ignoreHttpsErrors) parts.push('ignores HTTPS errors');
  if (n(e.headers)) parts.push(`${n(e.headers)} header${n(e.headers) === 1 ? '' : 's'}`);
  if (n(e.cookies)) parts.push(`${n(e.cookies)} cookie${n(e.cookies) === 1 ? '' : 's'}`);
  if (e.httpCredentials?.username) parts.push('HTTP auth');
  if (e.proxy?.server) parts.push('proxy');
  if (n(e.blockedUrls)) parts.push(`${n(e.blockedUrls)} blocked`);
  if (n(e.apmHosts)) parts.push(`${n(e.apmHosts)} APM host${n(e.apmHosts) === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function EmulationCard({ value, onChange }: { value: BrowserEmulation; onChange: (e: BrowserEmulation) => void }) {
  const [open, setOpen] = useState(false);
  const tzId = useId();
  const zones = useMemo(() => {
    try {
      return typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    } catch {
      return [];
    }
  }, []);
  const set = (patch: Partial<BrowserEmulation>) => onChange({ ...value, ...patch });
  const network = value.network ?? 'online';
  const custom: Partial<NonNullable<BrowserEmulation['customNetwork']>> = value.customNetwork ?? {};
  const setCustom = (k: 'downloadKbps' | 'uploadKbps' | 'latencyMs', n: number | null) =>
    set({ customNetwork: { ...custom, [k]: n ?? undefined } as BrowserEmulation['customNetwork'] });
  const geo: Partial<NonNullable<BrowserEmulation['geolocation']>> | undefined = value.geolocation;
  const setGeo = (k: 'latitude' | 'longitude' | 'accuracy', n: number | null) => set({ geolocation: { ...geo, [k]: n ?? undefined } as BrowserEmulation['geolocation'] });
  const auth = value.httpCredentials;
  const proxy = value.proxy;
  const summary = emulationSummary(value);
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/30">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left">
        <SlidersHorizontal className="size-3.5 shrink-0 text-zinc-500" />
        <span className="shrink-0 text-xs font-medium text-zinc-200">Emulation and network</span>
        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-zinc-500">{summary || 'Browser defaults'}</span>
        {open ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />}
      </button>
      {open && (
        <div className="flex flex-col gap-4 border-t border-zinc-800/70 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Network">
              <Select
                inputSize="sm"
                value={network}
                options={[
                  { value: 'online', label: NETWORK_LABELS.online },
                  { value: 'fast_3g', label: presetLabel('fast_3g') },
                  { value: 'slow_3g', label: presetLabel('slow_3g') },
                  { value: 'offline', label: NETWORK_LABELS.offline },
                  { value: 'custom', label: 'Custom…' },
                ]}
                onChange={(e) => {
                  const next = e.target.value as NetworkProfile;
                  set({ network: next, customNetwork: next === 'custom' ? (value.customNetwork ?? { downloadKbps: 10_000, uploadKbps: 5_000, latencyMs: 40 }) : undefined });
                }}
              />
            </Field>
            <Field label="Color scheme">
              <Select
                inputSize="sm"
                value={value.colorScheme ?? ''}
                placeholder="Browser default"
                options={[
                  { value: 'light', label: 'Light' },
                  { value: 'dark', label: 'Dark' },
                  { value: 'no-preference', label: 'No preference' },
                ]}
                onChange={(e) => set({ colorScheme: (e.target.value || undefined) as BrowserEmulation['colorScheme'] })}
              />
            </Field>
          </div>
          {network === 'custom' && (
            <div className="grid grid-cols-3 gap-2">
              <Field label="Download">
                <NumberInput inputSize="sm" value={custom.downloadKbps ?? null} min={1} suffix="kbps" onChange={(n) => setCustom('downloadKbps', n)} />
              </Field>
              <Field label="Upload">
                <NumberInput inputSize="sm" value={custom.uploadKbps ?? null} min={1} suffix="kbps" onChange={(n) => setCustom('uploadKbps', n)} />
              </Field>
              <Field label="Latency">
                <NumberInput inputSize="sm" value={custom.latencyMs ?? null} min={0} suffix="ms" onChange={(n) => setCustom('latencyMs', n)} />
              </Field>
            </div>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Locale">
              <Input inputSize="sm" mono value={str(value.locale)} placeholder="en-US" onChange={(e) => set({ locale: e.target.value || undefined })} />
            </Field>
            <Field label="Time zone">
              <Input inputSize="sm" mono list={tzId} value={str(value.timezoneId)} placeholder="Europe/Paris" onChange={(e) => set({ timezoneId: e.target.value || undefined })} />
              <datalist id={tzId}>
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </Field>
          </div>
          <div className="flex flex-col gap-2">
            <Toggle
              size="sm"
              checked={Boolean(geo)}
              onChange={(on) => set({ geolocation: on ? ({} as BrowserEmulation['geolocation']) : undefined })}
              label="Set the location"
              description="Grants the geolocation permission and reports these coordinates."
            />
            {geo && (
              <div className="grid grid-cols-3 gap-2">
                <Field label="Latitude">
                  <NumberInput inputSize="sm" value={geo.latitude ?? null} min={-90} max={90} step={0.0001} placeholder="48.8566" onChange={(n) => setGeo('latitude', n)} />
                </Field>
                <Field label="Longitude">
                  <NumberInput inputSize="sm" value={geo.longitude ?? null} min={-180} max={180} step={0.0001} placeholder="2.3522" onChange={(n) => setGeo('longitude', n)} />
                </Field>
                <Field label="Accuracy">
                  <NumberInput inputSize="sm" value={geo.accuracy ?? null} min={0} max={100_000} suffix="m" placeholder="50" onChange={(n) => setGeo('accuracy', n)} />
                </Field>
              </div>
            )}
          </div>
          <Toggle
            size="sm"
            checked={Boolean(value.ignoreHttpsErrors)}
            onChange={(on) => set({ ignoreHttpsErrors: on || undefined })}
            label="Ignore HTTPS errors"
            description="For test environments with self-signed or expired certificates."
          />
          <Field label="Extra request headers" hint="Sent with every request to the test's own hosts.">
            <KeyValueEditor value={value.headers} onChange={(headers) => set({ headers })} keyPlaceholder="X-Synthetic" valuePlaceholder="true" addLabel="Add header" />
          </Field>
          <Field label="Cookies" hint="Set before the first step. Without a domain, a cookie goes to the first page's site.">
            <CookieRows value={value.cookies ?? []} onChange={(cookies) => set({ cookies })} />
          </Field>
          <Field label="HTTP authentication" hint="For sites behind basic or digest authentication. Use {{ VARIABLE }} for the password.">
            <div className="grid grid-cols-2 gap-2">
              <Input
                inputSize="sm"
                aria-label="Username"
                placeholder="Username"
                value={str(auth?.username)}
                onChange={(e) => set({ httpCredentials: { username: e.target.value, password: str(auth?.password) } })}
              />
              <Input
                inputSize="sm"
                aria-label="Password"
                placeholder="Password"
                value={str(auth?.password)}
                onChange={(e) => set({ httpCredentials: { username: str(auth?.username), password: e.target.value } })}
              />
            </div>
          </Field>
          <Field label="Proxy">
            <div className="grid grid-cols-2 gap-2">
              <Input inputSize="sm" mono aria-label="Proxy server" placeholder="http://proxy.internal:3128" value={str(proxy?.server)} onChange={(e) => set({ proxy: { ...proxy, server: e.target.value } })} />
              <Input inputSize="sm" mono aria-label="Bypass" placeholder="Bypass: .internal, localhost" value={str(proxy?.bypass)} onChange={(e) => set({ proxy: { server: '', ...proxy, bypass: e.target.value } })} />
              <Input inputSize="sm" aria-label="Proxy username" placeholder="Username" value={str(proxy?.username)} onChange={(e) => set({ proxy: { server: '', ...proxy, username: e.target.value } })} />
              <Input inputSize="sm" aria-label="Proxy password" placeholder="Password" value={str(proxy?.password)} onChange={(e) => set({ proxy: { server: '', ...proxy, password: e.target.value } })} />
            </div>
          </Field>
          <Field label="Blocked requests" hint="URL globs or substrings, e.g. analytics and ads that slow runs down or skew real-user data.">
            <TagInput value={value.blockedUrls ?? []} max={50} placeholder="**/analytics.js, ads.example.com" onChange={(blockedUrls) => set({ blockedUrls })} />
          </Field>
          <Field label="APM hosts" hint="Other hosts, besides the start URL's, that get the trace headers linking this test to backend traces.">
            <TagInput value={value.apmHosts ?? []} max={20} placeholder="api.example.com" onChange={(apmHosts) => set({ apmHosts })} />
          </Field>
        </div>
      )}
    </div>
  );
}

function CookieRows({ value, onChange }: { value: Cookie[]; onChange: (c: Cookie[]) => void }) {
  const update = (i: number, patch: Partial<Cookie>) => onChange(value.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="flex flex-col gap-1.5">
      {value.map((c, i) => (
        <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_3.5rem_auto] items-center gap-1.5">
          <Input inputSize="sm" mono aria-label="Cookie name" placeholder="name" value={c.name} onChange={(e) => update(i, { name: e.target.value })} />
          <Input inputSize="sm" mono aria-label="Cookie value" placeholder="value" value={c.value} onChange={(e) => update(i, { value: e.target.value })} />
          <Input inputSize="sm" mono aria-label="Cookie domain" placeholder="domain" value={str(c.domain)} onChange={(e) => update(i, { domain: e.target.value })} />
          <Input inputSize="sm" mono aria-label="Cookie path" placeholder="/" value={str(c.path)} onChange={(e) => update(i, { path: e.target.value })} />
          <IconBtn label="Remove cookie" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <X />
          </IconBtn>
        </div>
      ))}
      <AddButton disabled={value.length >= 50} onClick={() => onChange([...value, { name: '', value: '' }])}>
        Add cookie
      </AddButton>
    </div>
  );
}

function ScriptField({ script, isAdmin, onChange }: { script: string; isAdmin: boolean; onChange: (s: string) => void }) {
  const hosted = useHosted();
  if (isAdmin)
    return (
      <Field
        label="Script"
        hint={
          <>
            Async function body. Available: <code className="text-zinc-300">page</code>, <code className="text-zinc-300">context</code>,{' '}
            <code className="text-zinc-300">step(name, fn)</code>, <code className="text-zinc-300">assert(cond, msg)</code>, <code className="text-zinc-300">vars</code>.
            {hosted && (
              <>
                {' '}
                Scripts run in your own network, so choose a{' '}
                <Link to="/locations" className="text-accent-300 hover:text-accent-200">
                  private location
                </Link>{' '}
                below.
              </>
            )}
          </>
        }
      >
        <Textarea mono rows={16} value={script} placeholder={SCRIPT_EXAMPLE} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      </Field>
    );
  return (
    <div className="flex items-start gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] p-3 text-xs text-amber-100/90">
      <Lock className="mt-0.5 size-4 shrink-0 text-amber-300" />
      <div className="min-w-0">
        Scripts run arbitrary code, so only admins can create or change them. Use steps instead
        {script.trim() && ': the existing script is kept unless you switch this test to steps'}.
        {script.trim() && <pre className="mt-2 max-h-48 overflow-auto rounded bg-zinc-950/70 p-2 font-mono text-[11px] text-zinc-400">{script}</pre>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ build + validate (called from editors.tsx)

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function cleanLocator(l: BrowserLocator | undefined): BrowserLocator | undefined {
  if (!l) return undefined;
  const out: BrowserLocator = { ...l };
  if (!out.role) delete out.name;
  if (!out.exact || !(out.role || out.label || out.placeholder || out.text)) delete out.exact;
  return hasLocatorValue(out) ? out : undefined;
}

/** Drops what does not apply to the step's action. `s` is already pruned (no empty strings). */
export function cleanBrowserStep(s: BrowserStep): BrowserStep {
  const meta = BROWSER_ACTION_META[s.action] as BrowserActionMeta | undefined;
  if (!meta) return s;
  const a = s.action;
  const out: BrowserStep = { ...s };
  // Empty values that mean something: clear the field, the newest tab, any request.
  if ((a === 'fill' || a === 'switch_tab' || a === 'assert_request') && out.value === undefined) out.value = '';
  if (a === 'goto' && out.value === undefined && out.selector) out.value = out.selector;
  const from = a === 'extract' ? (s.from ?? (hasTarget(s) ? 'text' : 'url')) : undefined;
  if (meta.selector === 'none' || from === 'js' || from === 'url') {
    delete out.selector;
    delete out.locator;
  } else {
    const locator = cleanLocator(out.locator);
    if (locator) out.locator = locator;
    else delete out.locator;
  }
  if (meta.value === 'none') delete out.value;
  if (a === 'http' && s.request) out.request = cleanApiStep({ ...s.request, name: str(s.name).trim() || str(s.request.name).trim() || 'HTTP request' });
  else delete out.request;
  if (a !== 'subtest') delete out.testId;
  if (a !== 'upload' || !out.files?.length) delete out.files;
  if (a === 'drag' && out.target) {
    const { selector, ...rest } = out.target;
    const locator = cleanLocator(rest);
    if (locator || selector) out.target = { ...locator, ...(selector ? { selector } : {}) };
    else delete out.target;
  } else delete out.target;
  if (a === 'extract') out.from = from;
  else {
    delete out.variable;
    delete out.from;
  }
  if (a !== 'dialog' || out.accept !== false) delete out.accept;
  if (a !== 'assert_request') {
    delete out.method;
    delete out.status;
  }
  if (a !== 'assert_visual') delete out.threshold;
  if (a !== 'assert_visual' || !Object.keys(out.baselines ?? {}).length) delete out.baselines;
  if (a !== 'type') delete out.delayMs;
  if (!CLICK_ACTIONS.has(a) || !out.modifiers?.length) delete out.modifiers;
  if (a !== 'assert_attribute' && from !== 'attribute') delete out.attribute;
  if (!meta.operators) delete out.operator;
  if (NO_TIMEOUT.has(a)) delete out.timeoutMs;
  if (out.critical !== false) delete out.critical;
  if (!out.continueOnFailure) delete out.continueOnFailure;
  return out;
}

function cleanEmulation(e: BrowserEmulation | undefined): BrowserEmulation | undefined {
  if (!isRecord(e)) return undefined;
  const out: BrowserEmulation = { ...e };
  if (!out.network || out.network === 'online') delete out.network;
  if (out.network !== 'custom') delete out.customNetwork;
  if (out.headers && !Object.keys(out.headers).length) delete out.headers;
  if (out.cookies) {
    out.cookies = out.cookies.filter((c) => c.name || c.value || c.domain || c.path).map((c) => ({ ...c, name: c.name ?? '', value: c.value ?? '' }));
    if (!out.cookies.length) delete out.cookies;
  }
  if (out.httpCredentials) {
    const { username, password } = out.httpCredentials;
    if (!username && !password) delete out.httpCredentials;
    else out.httpCredentials = { username: username ?? '', password: password ?? '' };
  }
  if (out.proxy && !out.proxy.server && !out.proxy.username && !out.proxy.password && !out.proxy.bypass) delete out.proxy;
  if (!out.blockedUrls?.length) delete out.blockedUrls;
  if (!out.apmHosts?.length) delete out.apmHosts;
  if (!out.ignoreHttpsErrors) delete out.ignoreHttpsErrors;
  return Object.keys(out).length ? out : undefined;
}

/** The `browser` part of `buildConfig`: `c` is the pruned editor state, `raw` the unpruned one. */
export function buildBrowserConfig(c: Cfg, raw: Cfg): Cfg {
  const mode = raw.__mode ?? (str(raw.script).trim() ? 'script' : 'steps');
  if (mode === 'script') delete c.steps;
  else {
    delete c.script;
    c.steps = ((c.steps as BrowserStep[] | undefined) ?? []).map(cleanBrowserStep);
  }
  if (c.stepScreenshots !== false) delete c.stepScreenshots;
  if ((c.devices as DeviceId[] | undefined)?.length) delete c.viewport;
  else delete c.devices;
  if (isRecord(c.viewport) && !Object.keys(c.viewport).length) delete c.viewport;
  if (isRecord(c.variables) && !Object.keys(c.variables).length) delete c.variables;
  const emulation = cleanEmulation(c.emulation as BrowserEmulation | undefined);
  if (emulation) c.emulation = emulation;
  else delete c.emulation;
  return c;
}

/** What is wrong with one built step, as the end of "Step N …"; null when it can run. */
export function browserStepIssue(s: BrowserStep): string | null {
  const meta = BROWSER_ACTION_META[s.action] as BrowserActionMeta | undefined;
  if (!meta) return `uses an unknown action "${s.action}"`;
  const a = s.action;
  const v = str(s.value);
  const target = hasTarget(s);
  if (meta.selector === 'required' && !target) return a === 'upload' ? 'needs the file input' : a === 'drag' ? 'needs the element to drag' : 'needs the element to act on';
  switch (a) {
    case 'goto':
      if (!v.trim()) return 'needs the URL to open';
      break;
    case 'type':
      if (!v) return 'needs the text to type';
      break;
    case 'press':
      if (!v.trim()) return 'needs the key to press';
      break;
    case 'select':
      if (!v.trim()) return 'needs the option to select';
      break;
    case 'wait': {
      const n = Number(v);
      if (!v.trim() || !Number.isFinite(n) || n < 0) return 'needs a duration in milliseconds';
      if (n > 60_000) return 'can wait at most 60 seconds';
      break;
    }
    case 'wait_for_url':
    case 'assert_url':
      if (!v.trim()) return 'needs the URL to match';
      break;
    case 'assert_title':
      if (!v.trim()) return 'needs the expected title';
      break;
    case 'assert_text':
    case 'assert_page_contains':
    case 'assert_page_not_contains':
      if (!v.trim()) return 'needs the text to look for';
      break;
    case 'assert_attribute':
      if (!str(s.attribute).trim()) return 'needs the attribute to check';
      break;
    case 'assert_count':
      if (!/^\d+$/.test(v.trim())) return 'needs the expected number of elements';
      break;
    case 'assert_request':
      if (s.status && !STATUS_RE.test(s.status)) return 'needs a status such as 200, 200-299 or 200,204';
      break;
    case 'run_js':
      if (!v.trim()) return 'needs the code to run';
      break;
    case 'assert_js':
      if (!v.trim()) return 'needs the expression to check';
      break;
    case 'assert_visual':
      if (s.threshold !== undefined && (s.threshold < 0 || s.threshold > 1)) return 'needs an allowed difference between 0 and 100%';
      break;
    case 'extract': {
      const variable = str(s.variable).trim();
      if (!variable) return 'needs the variable to set';
      if (!VARIABLE_RE.test(variable) || variable.length > 64) return 'needs a variable name made of letters, digits and _ (not starting with a digit)';
      const from = s.from ?? (target ? 'text' : 'url');
      if ((from === 'text' || from === 'value' || from === 'attribute') && !target) return 'needs the element to read';
      if (from === 'attribute' && !str(s.attribute).trim()) return 'needs the attribute to read';
      if (from === 'js' && !v.trim()) return 'needs the JavaScript expression';
      if (from !== 'js' && v && !regexCompiles(v)) return 'has a pattern that is not a valid regular expression';
      break;
    }
    case 'http': {
      if (!s.request) return 'needs the request to send';
      const issue = apiStepIssue(s.request, { needName: false });
      if (issue) return issue;
      break;
    }
    case 'subtest':
      if (!s.testId) return 'needs the browser test to run';
      break;
    case 'upload':
      if (!s.files?.length) return 'needs at least one file';
      break;
    case 'drag':
      if (!hasTarget({ selector: s.target?.selector, locator: s.target })) return 'needs where to drop';
      break;
    case 'switch_frame':
      if (!target && !v.trim()) return 'needs the frame, or "main"';
      break;
  }
  if (meta.operators === 'text' && (s.operator ?? defaultOperator(s)) === 'matches' && v && !regexCompiles(v)) return 'has a value that is not a valid regular expression';
  if (str(s.name).length > 200) return 'has a name longer than 200 characters';
  if (s.timeoutMs !== undefined && (s.timeoutMs < 100 || s.timeoutMs > 120_000)) return 'needs a timeout between 100 ms and 2 minutes';
  if (s.delayMs !== undefined && (s.delayMs < 0 || s.delayMs > 1000)) return 'can wait at most 1000 ms between keys';
  return null;
}

function emulationIssue(e: BrowserEmulation | undefined): string | null {
  if (!e) return null;
  if (e.network === 'custom') {
    const n: Partial<NonNullable<BrowserEmulation['customNetwork']>> = e.customNetwork ?? {};
    if (n.downloadKbps === undefined || n.uploadKbps === undefined || n.latencyMs === undefined) return 'Enter the download and upload speeds and the latency of the custom network';
    if (n.downloadKbps < 1 || n.downloadKbps > 10_000_000 || n.uploadKbps < 1 || n.uploadKbps > 10_000_000) return 'Network speeds must be between 1 kbps and 10,000,000 kbps';
    if (n.latencyMs < 0 || n.latencyMs > 20_000) return 'Network latency must be between 0 and 20,000 ms';
  }
  if (e.geolocation) {
    const g: Partial<BrowserEmulation['geolocation'] & object> = e.geolocation;
    if (g.latitude === undefined || g.longitude === undefined) return 'Enter the latitude and longitude of the location';
    if (g.latitude < -90 || g.latitude > 90) return 'The latitude must be between -90 and 90';
    if (g.longitude < -180 || g.longitude > 180) return 'The longitude must be between -180 and 180';
    if (g.accuracy !== undefined && (g.accuracy < 0 || g.accuracy > 100_000)) return 'The location accuracy must be between 0 and 100,000 m';
  }
  if (e.locale && !LOCALE_RE.test(e.locale)) return `Use a locale such as en-US instead of "${e.locale}"`;
  if (e.timezoneId) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: e.timezoneId });
    } catch {
      return `Unknown time zone "${e.timezoneId}"`;
    }
  }
  if (e.cookies?.some((c) => !str(c.name).trim())) return 'Every cookie needs a name';
  if ((e.cookies?.length ?? 0) > 50) return 'A test can set at most 50 cookies';
  if (e.proxy && !str(e.proxy.server).trim()) return 'Enter the proxy server';
  if ((e.blockedUrls?.length ?? 0) > 50) return 'A test can block at most 50 URL patterns';
  if ((e.apmHosts?.length ?? 0) > 20) return 'A test can list at most 20 APM hosts';
  return null;
}

export function validateBrowserConfig(c: Cfg): string | null {
  const steps = c.steps as BrowserStep[] | undefined;
  if (steps === undefined) {
    if (!str(c.script).trim()) return 'Write the Playwright script, or switch to steps';
  } else {
    if (!steps.length) return 'Add at least one step, or record them';
    if (steps.length > MAX_STEPS) return `A test can have at most ${MAX_STEPS} steps`;
    for (const [i, s] of steps.entries()) {
      const issue = browserStepIssue(s);
      if (issue) return `Step ${i + 1} (${str(s.name).trim() || actionLabel(s.action)}) ${issue}`;
    }
  }
  const vp = c.viewport as { width?: number; height?: number } | undefined;
  if (vp) {
    if (!vp.width || !vp.height) return 'Enter both the viewport width and height, or clear them';
    if (vp.width < 320 || vp.width > 3840) return 'The viewport width must be between 320 and 3840 px';
    if (vp.height < 240 || vp.height > 2160) return 'The viewport height must be between 240 and 2160 px';
  }
  return emulationIssue(c.emulation as BrowserEmulation | undefined);
}
