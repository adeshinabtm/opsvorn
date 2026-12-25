// Robotic process automation: bot definitions, the step catalog, validation and API shapes.
// Shared by the server (API, engine, interpreter) and the web designer.
import { expressionError, expressionPaths, templateError, templatePaths } from './rpa-expr';

// ------------------------------------------------------------------ definitions

export const RPA_INPUT_TYPES = ['string', 'number', 'boolean', 'date', 'secret', 'dataset'] as const;
export type RpaInputType = (typeof RPA_INPUT_TYPES)[number];

export interface RpaInputDef {
  name: string;
  label?: string;
  type: RpaInputType;
  required?: boolean;
  /** Default value; for `secret` inputs the name of a vault entry, for `dataset` a dataset id. */
  default?: unknown;
  description?: string;
}

export interface RpaOutputDef {
  name: string;
  description?: string;
}

export const RPA_SELECTOR_KINDS = ['role', 'label', 'text', 'placeholder', 'testid', 'css', 'xpath'] as const;
export type RpaSelectorKind = (typeof RPA_SELECTOR_KINDS)[number];

/** One way of finding an element. Text values may contain {{ placeholders }}. */
export interface RpaSelector {
  by: RpaSelectorKind;
  value: string;
  /** ARIA role for `by: 'role'` (value is then the accessible name, optional). */
  role?: string;
  exact?: boolean;
}

/** An element, found by the first of its selectors that matches ("self-healing"). */
export interface RpaTarget {
  selectors: RpaSelector[];
  /** Which match to use when a selector matches several elements (0-based; -1 is the last). */
  nth?: number;
  /** Human description shown in run timelines, e.g. "Sign in button". */
  description?: string;
}

export interface RpaStep {
  id: string;
  type: RpaStepType;
  label?: string;
  disabled?: boolean;
  /** What a failure does: fail the run (default) or record it and continue. */
  onError?: 'fail' | 'continue';
  /** Overrides the bot's step timeout for this step. */
  timeoutMs?: number;
  args: Record<string, unknown>;
  /** Nested steps for blocks (if: then/else, loop and paginate: body, try: body/catch, group: body). */
  blocks?: Partial<Record<RpaBlockName, RpaStep[]>>;
}

export type RpaBlockName = 'then' | 'else' | 'body' | 'catch';

/** The versioned part of a bot. */
export interface RpaDefinition {
  inputs: RpaInputDef[];
  outputs: RpaOutputDef[];
  steps: RpaStep[];
}

export const RPA_PRIORITIES = { low: 0, normal: 5, high: 10 } as const;
export type RpaPriority = keyof typeof RPA_PRIORITIES;

export type RpaSla =
  | { type: 'deadline'; time: string; timezone: string; days: number[] }
  | { type: 'duration'; minutes: number };

/** Operational settings of a bot (not versioned). */
export interface RpaBotSettings {
  /** Runs of this bot that may execute at once; the rest wait in its queue. */
  concurrency: number;
  priority: RpaPriority;
  timeoutSec: number;
  /** Default wait for an element or a page, per step. */
  stepTimeoutMs: number;
  /** Total attempts for a failed run (1 = no retry), with a fixed backoff between them. */
  retry: { maxAttempts: number; backoffSec: number };
  /** A private location id, or null for the built-in location (inside Opsvorn). */
  locationId: string | null;
  screenshots: 'failures' | 'steps' | 'off';
  viewport: { width: number; height: number };
  alert: { enabled: boolean; severity: 'critical' | 'high' | 'warning' | 'info'; afterFailures: number };
  notify: { channelIds: string[]; onFailure: boolean; onSuccess: boolean; onApproval: boolean };
  sla: RpaSla | null;
  /** Days of run history (steps, screenshots, files) to keep. */
  retentionDays: number;
  /** Minutes a person would spend doing one run's work by hand (for "hours saved"). */
  manualMinutes: number;
}

export const DEFAULT_RPA_SETTINGS: RpaBotSettings = {
  concurrency: 1,
  priority: 'normal',
  timeoutSec: 600,
  stepTimeoutMs: 15_000,
  retry: { maxAttempts: 1, backoffSec: 60 },
  locationId: null,
  screenshots: 'failures',
  viewport: { width: 1280, height: 800 },
  alert: { enabled: true, severity: 'high', afterFailures: 1 },
  notify: { channelIds: [], onFailure: true, onSuccess: false, onApproval: true },
  sla: null,
  retentionDays: 30,
  manualMinutes: 0,
};

/** Fills missing settings (bots saved by older versions, partial API payloads) with defaults. */
export function withDefaultSettings(s: Partial<RpaBotSettings> | null | undefined): RpaBotSettings {
  const d = DEFAULT_RPA_SETTINGS;
  const v = s ?? {};
  return {
    ...d,
    ...v,
    retry: { ...d.retry, ...(v.retry ?? {}) },
    viewport: { ...d.viewport, ...(v.viewport ?? {}) },
    alert: { ...d.alert, ...(v.alert ?? {}) },
    notify: { ...d.notify, ...(v.notify ?? {}) },
    sla: v.sla === undefined ? d.sla : v.sla,
  };
}

export const RPA_LIMITS = {
  maxSteps: 500,
  maxDepth: 8,
  maxSubBotDepth: 3,
  maxLoopIterations: 10_000,
  /** Total size of the files a run may download. */
  maxDownloadBytes: 5 * 1024 * 1024,
  /** Size of one bot asset (files for upload steps); a run carries at most maxRunAssetBytes of them. */
  maxAssetBytes: 1024 * 1024,
  maxRunAssetBytes: 1024 * 1024,
  maxScreenshotBytes: 300 * 1024,
  maxDatasetRows: 50_000,
  maxDatasetRowsInRun: 5_000,
  maxOutputBytes: 256 * 1024,
  /** Size of one variable value, and of all variables together. */
  maxVarBytes: 2 * 1024 * 1024,
  maxVarsBytes: 8 * 1024 * 1024,
  /** Variables carried across an approval (they travel with the resumed run). */
  maxPausedVarsBytes: 1024 * 1024,
  /** Step records kept per run segment; past this only failures are recorded. */
  maxStepRecords: 3_000,
  maxConcurrency: 10,
};

/** Converts a run input to its declared type; throws a readable message when it cannot. */
export function coerceInputValue(def: RpaInputDef, value: unknown): unknown {
  if (value === undefined || value === null || value === '') return null;
  const name = def.label || def.name;
  switch (def.type) {
    case 'number': {
      const n = typeof value === 'number' ? value : Number(String(value).trim().replace(/,/g, ''));
      if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
      return n;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const s = String(value).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      if (['false', '0', 'no', 'off'].includes(s)) return false;
      throw new Error(`${name} must be true or false`);
    }
    case 'date': {
      const s = String(value).trim();
      if (Number.isNaN(Date.parse(s))) throw new Error(`${name} must be a date (yyyy-mm-dd)`);
      return s;
    }
    case 'string':
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    default:
      return String(value);
  }
}

/** Applies defaults and types to run inputs; only declared inputs are kept. */
export function resolveInputs(defs: RpaInputDef[], given: Record<string, unknown>): { values: Record<string, unknown>; errors: string[] } {
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const def of defs) {
    let v = given[def.name];
    if (v === undefined || v === null || v === '') v = def.default;
    try {
      const c = coerceInputValue(def, v);
      if (c === null && def.required) errors.push(`${def.label || def.name} is required`);
      values[def.name] = c;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { values, errors };
}

// ------------------------------------------------------------------ step catalog

export const RPA_STEP_GROUPS = ['browser', 'data', 'control', 'integration'] as const;
export type RpaStepGroup = (typeof RPA_STEP_GROUPS)[number];

export type RpaFieldKind =
  | 'template'
  | 'expr'
  | 'target'
  | 'number'
  | 'boolean'
  | 'enum'
  | 'code'
  | 'var'
  | 'dataset'
  | 'channels'
  | 'bot'
  | 'step'
  | 'pairs'
  | 'text';

export interface RpaFieldDef {
  key: string;
  label: string;
  kind: RpaFieldKind;
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  hint?: string;
  default?: unknown;
  /** Only shown (and validated) when another field has one of these values. */
  when?: { key: string; in: unknown[] };
  /** For `pairs`: what the left column is called ("Header", "Column"…); values are templates or expressions. */
  pairs?: { keyLabel: string; valueLabel: string; values: 'template' | 'expr' };
}

export interface RpaStepDef {
  type: RpaStepType;
  label: string;
  group: RpaStepGroup;
  description: string;
  fields: RpaFieldDef[];
  blocks?: RpaBlockName[];
  /** Needs a browser page. */
  browser: boolean;
  /** Variable written by the step (the field key holding its name). */
  writes?: string;
}

const opt = (...values: string[]) => values.map((v) => ({ value: v, label: v }));
const target = (label = 'Element', required = true): RpaFieldDef => ({ key: 'target', label, kind: 'target', required });
const saveAs = (required = true, hint?: string): RpaFieldDef => ({ key: 'var', label: 'Save as variable', kind: 'var', required, hint });

export const RPA_STEPS: RpaStepDef[] = [
  // browser
  {
    type: 'goto',
    label: 'Open URL',
    group: 'browser',
    browser: true,
    description: 'Navigates the current tab to a URL.',
    fields: [
      { key: 'url', label: 'URL', kind: 'template', required: true, placeholder: 'https://portal.example.com/login' },
      { key: 'waitUntil', label: 'Wait until', kind: 'enum', options: opt('load', 'domcontentloaded', 'networkidle', 'commit'), default: 'load' },
    ],
  },
  { type: 'click', label: 'Click', group: 'browser', browser: true, description: 'Clicks an element.', fields: [target(), { key: 'button', label: 'Button', kind: 'enum', options: opt('left', 'right', 'middle'), default: 'left' }] },
  { type: 'dblclick', label: 'Double-click', group: 'browser', browser: true, description: 'Double-clicks an element.', fields: [target()] },
  {
    type: 'fill',
    label: 'Fill field',
    group: 'browser',
    browser: true,
    description: 'Replaces the value of an input. Vault values are masked in logs.',
    fields: [target('Field'), { key: 'value', label: 'Value', kind: 'template', placeholder: '{{ vault.portal.username }}' }],
  },
  {
    type: 'type',
    label: 'Type text',
    group: 'browser',
    browser: true,
    description: 'Types text key by key, with a delay between keys (for fields that react to typing).',
    fields: [target('Field'), { key: 'text', label: 'Text', kind: 'template', required: true }, { key: 'delayMs', label: 'Delay between keys (ms)', kind: 'number', default: 50 }],
  },
  {
    type: 'select',
    label: 'Select option',
    group: 'browser',
    browser: true,
    description: 'Selects an option of a <select> by value or label.',
    fields: [target('Select'), { key: 'value', label: 'Option value or label', kind: 'template', required: true }],
  },
  { type: 'check', label: 'Check', group: 'browser', browser: true, description: 'Checks a checkbox or radio button.', fields: [target('Checkbox')] },
  { type: 'uncheck', label: 'Uncheck', group: 'browser', browser: true, description: 'Unchecks a checkbox.', fields: [target('Checkbox')] },
  { type: 'hover', label: 'Hover', group: 'browser', browser: true, description: 'Moves the mouse over an element.', fields: [target()] },
  {
    type: 'press',
    label: 'Press key',
    group: 'browser',
    browser: true,
    description: 'Presses a key or a combination such as Enter, Tab or Control+A, on an element or the page.',
    fields: [{ key: 'key', label: 'Key', kind: 'text', required: true, placeholder: 'Enter' }, target('Element (optional)', false)],
  },
  {
    type: 'scroll',
    label: 'Scroll',
    group: 'browser',
    browser: true,
    description: 'Scrolls an element into view, or the page by an amount, to the top or to the bottom.',
    fields: [
      { key: 'mode', label: 'Scroll', kind: 'enum', options: [{ value: 'into-view', label: 'Element into view' }, { value: 'by', label: 'By an amount' }, { value: 'bottom', label: 'To the bottom' }, { value: 'top', label: 'To the top' }], default: 'into-view' },
      { ...target(), required: false, when: { key: 'mode', in: ['into-view'] } },
      { key: 'y', label: 'Pixels down', kind: 'number', default: 600, when: { key: 'mode', in: ['by'] } },
    ],
  },
  {
    type: 'upload',
    label: 'Upload file',
    group: 'browser',
    browser: true,
    description: 'Sets the file of a file input, from the bot assets or a file downloaded earlier in the run.',
    fields: [
      target('File input'),
      { key: 'source', label: 'From', kind: 'enum', options: [{ value: 'asset', label: 'Bot asset' }, { value: 'download', label: 'Earlier download' }], default: 'download' },
      { key: 'file', label: 'File name', kind: 'template', required: true, placeholder: '{{ statement }}' },
    ],
  },
  {
    type: 'download',
    label: 'Download file',
    group: 'browser',
    browser: true,
    writes: 'var',
    description: 'Clicks an element that starts a download and keeps the file with the run.',
    fields: [target('Download link'), { key: 'saveAs', label: 'File name (optional)', kind: 'template', placeholder: 'payouts-{{ today() }}.csv' }, saveAs(false, 'Receives the file name, for upload steps.')],
  },
  {
    type: 'waitFor',
    label: 'Wait for',
    group: 'browser',
    browser: true,
    description: 'Waits until an element appears or disappears, text shows up, the URL matches, or the network is idle.',
    fields: [
      {
        key: 'mode',
        label: 'Wait for',
        kind: 'enum',
        options: [
          { value: 'element', label: 'Element to appear' },
          { value: 'hidden', label: 'Element to disappear' },
          { value: 'text', label: 'Text on the page' },
          { value: 'url', label: 'URL to contain' },
          { value: 'networkidle', label: 'Network idle' },
        ],
        default: 'element',
      },
      { ...target(), required: false, when: { key: 'mode', in: ['element', 'hidden'] } },
      { key: 'text', label: 'Text', kind: 'template', when: { key: 'mode', in: ['text'] } },
      { key: 'url', label: 'URL contains', kind: 'template', when: { key: 'mode', in: ['url'] } },
    ],
  },
  {
    type: 'switchTab',
    label: 'Switch tab',
    group: 'browser',
    browser: true,
    description: 'Makes another tab current: the newest one (e.g. opened by a link), one by position, or one whose URL or title contains text. Can also close the current tab.',
    fields: [
      { key: 'which', label: 'Tab', kind: 'enum', options: [{ value: 'latest', label: 'Newest tab' }, { value: 'index', label: 'By position' }, { value: 'url', label: 'URL contains' }, { value: 'title', label: 'Title contains' }, { value: 'close', label: 'Close current tab' }], default: 'latest' },
      { key: 'value', label: 'Position or text', kind: 'template', when: { key: 'which', in: ['index', 'url', 'title'] } },
    ],
  },
  {
    type: 'switchFrame',
    label: 'Switch frame',
    group: 'browser',
    browser: true,
    description: 'Runs the following steps inside an iframe, or back in the main page.',
    fields: [
      { key: 'which', label: 'Frame', kind: 'enum', options: [{ value: 'main', label: 'Main page' }, { value: 'selector', label: 'Iframe element' }, { value: 'name', label: 'Frame name' }, { value: 'url', label: 'Frame URL contains' }], default: 'selector' },
      { ...target('Iframe'), required: false, when: { key: 'which', in: ['selector'] } },
      { key: 'value', label: 'Name or URL', kind: 'template', when: { key: 'which', in: ['name', 'url'] } },
    ],
  },
  {
    type: 'dialog',
    label: 'Handle dialogs',
    group: 'browser',
    browser: true,
    description: 'Decides what happens to alert, confirm and prompt dialogs from now on (by default they are dismissed).',
    fields: [
      { key: 'action', label: 'Action', kind: 'enum', options: opt('accept', 'dismiss'), default: 'accept' },
      { key: 'promptText', label: 'Prompt answer', kind: 'template', when: { key: 'action', in: ['accept'] } },
    ],
  },
  {
    type: 'screenshot',
    label: 'Screenshot',
    group: 'browser',
    browser: true,
    description: 'Captures the page (or one element) into the run timeline.',
    fields: [{ key: 'fullPage', label: 'Full page', kind: 'boolean', default: false }, target('Element (optional)', false)],
  },
  {
    type: 'viewport',
    label: 'Set viewport',
    group: 'browser',
    browser: true,
    description: 'Resizes the browser viewport.',
    fields: [
      { key: 'width', label: 'Width', kind: 'number', required: true, default: 1280 },
      { key: 'height', label: 'Height', kind: 'number', required: true, default: 800 },
    ],
  },
  {
    type: 'evaluate',
    label: 'Script in page',
    group: 'browser',
    browser: true,
    writes: 'var',
    description: 'Runs JavaScript inside the page (never on the server). `vars` holds the bot variables; the return value is saved.',
    fields: [{ key: 'code', label: 'JavaScript (function body)', kind: 'code', required: true, placeholder: 'return document.title;' }, saveAs(false)],
  },
  // data
  {
    type: 'extract',
    label: 'Extract',
    group: 'data',
    browser: true,
    writes: 'var',
    description: 'Reads text, a value or an attribute of an element, or of every matching element into a list.',
    fields: [
      target(),
      { key: 'what', label: 'Read', kind: 'enum', options: [{ value: 'text', label: 'Text' }, { value: 'value', label: 'Input value' }, { value: 'attribute', label: 'Attribute' }, { value: 'html', label: 'Inner HTML' }, { value: 'count', label: 'Number of matches' }, { value: 'exists', label: 'Whether it exists' }], default: 'text' },
      { key: 'attribute', label: 'Attribute', kind: 'text', when: { key: 'what', in: ['attribute'] }, placeholder: 'href' },
      { key: 'all', label: 'Every match (list)', kind: 'boolean', default: false },
      saveAs(),
    ],
  },
  {
    type: 'extractTable',
    label: 'Extract table',
    group: 'data',
    browser: true,
    writes: 'var',
    description: 'Reads an HTML table (or rows of a grid) into a list of objects keyed by the header cells.',
    fields: [target('Table'), { key: 'rowSelector', label: 'Row selector (grids)', kind: 'text', placeholder: 'tbody tr' }, saveAs()],
  },
  {
    type: 'regex',
    label: 'Regex',
    group: 'data',
    browser: false,
    writes: 'var',
    description: 'Extracts text with a regular expression.',
    fields: [
      { key: 'input', label: 'Input', kind: 'expr', required: true, placeholder: 'pageText' },
      { key: 'pattern', label: 'Pattern', kind: 'text', required: true, placeholder: 'Total: ([\\d.,]+)' },
      { key: 'flags', label: 'Flags', kind: 'text', placeholder: 'i' },
      { key: 'group', label: 'Group', kind: 'number', default: 1 },
      { key: 'all', label: 'Every match (list)', kind: 'boolean', default: false },
      saveAs(),
    ],
  },
  {
    type: 'jsonPath',
    label: 'JSONPath',
    group: 'data',
    browser: false,
    writes: 'var',
    description: 'Selects values from JSON data with a JSONPath expression.',
    fields: [
      { key: 'input', label: 'Input', kind: 'expr', required: true, placeholder: 'response.body' },
      { key: 'path', label: 'JSONPath', kind: 'text', required: true, placeholder: '$.orders[?(@.status=="paid")].id' },
      { key: 'first', label: 'First match only', kind: 'boolean', default: false },
      saveAs(),
    ],
  },
  {
    type: 'set',
    label: 'Set variable',
    group: 'data',
    browser: false,
    writes: 'var',
    description: 'Computes a value with an expression (text, number and date functions are available).',
    fields: [saveAs(true), { key: 'value', label: 'Value (expression)', kind: 'expr', required: true, placeholder: "round(number(total) * 1.2, 2)" }],
  },
  {
    type: 'output',
    label: 'Set output',
    group: 'data',
    browser: false,
    description: 'Sets one of the bot outputs, shown on the run and returned by the API.',
    fields: [{ key: 'name', label: 'Output', kind: 'text', required: true }, { key: 'value', label: 'Value (expression)', kind: 'expr', required: true }],
  },
  {
    type: 'log',
    label: 'Log',
    group: 'data',
    browser: false,
    description: 'Writes a line to the run log (and to Opsvorn logs, with the run trace).',
    fields: [{ key: 'message', label: 'Message', kind: 'template', required: true }, { key: 'level', label: 'Level', kind: 'enum', options: opt('info', 'warn', 'error'), default: 'info' }],
  },
  {
    type: 'assert',
    label: 'Assert',
    group: 'data',
    browser: false,
    description: 'Fails the step when a condition is false.',
    fields: [{ key: 'condition', label: 'Condition', kind: 'expr', required: true, placeholder: 'adminCount == storeCount' }, { key: 'message', label: 'Failure message', kind: 'template' }],
  },
  // control
  { type: 'if', label: 'If / else', group: 'control', browser: false, blocks: ['then', 'else'], description: 'Runs one of two blocks depending on a condition.', fields: [{ key: 'condition', label: 'Condition', kind: 'expr', required: true }] },
  {
    type: 'loop',
    label: 'Loop',
    group: 'control',
    browser: false,
    blocks: ['body'],
    description: 'Repeats a block for every item of a list, every row of a dataset, or a range of numbers.',
    fields: [
      { key: 'source', label: 'Over', kind: 'enum', options: [{ value: 'list', label: 'A list' }, { value: 'dataset', label: 'Dataset rows' }, { value: 'range', label: 'A range' }], default: 'list' },
      { key: 'items', label: 'List (expression)', kind: 'expr', when: { key: 'source', in: ['list'] }, placeholder: 'orders' },
      { key: 'dataset', label: 'Dataset', kind: 'dataset', when: { key: 'source', in: ['dataset'] } },
      { key: 'from', label: 'From', kind: 'expr', when: { key: 'source', in: ['range'] }, default: '1' },
      { key: 'to', label: 'To (inclusive)', kind: 'expr', when: { key: 'source', in: ['range'] }, default: '10' },
      { key: 'as', label: 'Item variable', kind: 'var', default: 'item' },
      { key: 'max', label: 'Stop after (iterations)', kind: 'number', default: 1000 },
    ],
  },
  {
    type: 'paginate',
    label: 'Paginate',
    group: 'control',
    browser: true,
    blocks: ['body'],
    description: 'Runs a block on every page of a list, clicking Next until it is gone or disabled.',
    fields: [{ ...target('Next button'), key: 'next' }, { key: 'maxPages', label: 'At most (pages)', kind: 'number', default: 20 }, { key: 'as', label: 'Page number variable', kind: 'var', default: 'page' }],
  },
  {
    type: 'try',
    label: 'Try / catch',
    group: 'control',
    browser: false,
    blocks: ['body', 'catch'],
    description: 'Retries a block with backoff; when it still fails, runs the catch block (with `error`) instead of failing.',
    fields: [
      { key: 'retries', label: 'Retries', kind: 'number', default: 0 },
      { key: 'backoffMs', label: 'First backoff (ms)', kind: 'number', default: 1000 },
      { key: 'factor', label: 'Backoff factor', kind: 'number', default: 2 },
    ],
  },
  { type: 'group', label: 'Group', group: 'control', browser: false, blocks: ['body'], description: 'Groups steps, e.g. a login sequence that an approval re-runs on resume.', fields: [] },
  { type: 'wait', label: 'Wait', group: 'control', browser: false, description: 'Pauses for a while.', fields: [{ key: 'ms', label: 'Milliseconds', kind: 'expr', required: true, default: '1000' }] },
  {
    type: 'stop',
    label: 'Stop',
    group: 'control',
    browser: false,
    description: 'Ends the run with a status and a message.',
    fields: [{ key: 'status', label: 'Status', kind: 'enum', options: opt('succeeded', 'failed'), default: 'succeeded' }, { key: 'message', label: 'Message', kind: 'template' }],
  },
  // integration
  {
    type: 'http',
    label: 'HTTP request',
    group: 'integration',
    browser: false,
    writes: 'var',
    description: 'Calls an API. The response ({ status, headers, body }) is saved; JSON bodies are parsed.',
    fields: [
      { key: 'method', label: 'Method', kind: 'enum', options: opt('GET', 'POST', 'PUT', 'PATCH', 'DELETE'), default: 'GET' },
      { key: 'url', label: 'URL', kind: 'template', required: true },
      { key: 'headers', label: 'Headers', kind: 'pairs', pairs: { keyLabel: 'Header', valueLabel: 'Value', values: 'template' } },
      { key: 'body', label: 'Body', kind: 'template', when: { key: 'method', in: ['POST', 'PUT', 'PATCH', 'DELETE'] }, placeholder: '{"sku": "{{ item.sku }}"}' },
      { key: 'extract', label: 'Extract (JSONPath)', kind: 'pairs', pairs: { keyLabel: 'Variable', valueLabel: 'JSONPath', values: 'template' } },
      { key: 'failOnError', label: 'Fail on 4xx/5xx', kind: 'boolean', default: true },
      saveAs(false),
    ],
  },
  {
    type: 'notify',
    label: 'Notify',
    group: 'integration',
    browser: false,
    description: 'Sends a message to notification channels (Slack, email, webhooks…).',
    fields: [
      { key: 'channels', label: 'Channels', kind: 'channels', required: true },
      { key: 'title', label: 'Title', kind: 'template', required: true },
      { key: 'message', label: 'Message', kind: 'template' },
    ],
  },
  {
    type: 'metric',
    label: 'Write metric',
    group: 'integration',
    browser: false,
    description: 'Writes a metric point into Opsvorn (tagged with the bot).',
    fields: [
      { key: 'name', label: 'Metric', kind: 'text', required: true, placeholder: 'payments.payouts.total' },
      { key: 'value', label: 'Value (expression)', kind: 'expr', required: true },
      { key: 'kind', label: 'Kind', kind: 'enum', options: opt('gauge', 'count'), default: 'gauge' },
      { key: 'tags', label: 'Tags', kind: 'pairs', pairs: { keyLabel: 'Tag', valueLabel: 'Value', values: 'template' } },
    ],
  },
  {
    type: 'event',
    label: 'Write event',
    group: 'integration',
    browser: false,
    description: 'Records an event on the Opsvorn events timeline.',
    fields: [
      { key: 'title', label: 'Title', kind: 'template', required: true },
      { key: 'text', label: 'Text', kind: 'template' },
      { key: 'alertType', label: 'Type', kind: 'enum', options: opt('info', 'success', 'warning', 'error'), default: 'info' },
    ],
  },
  {
    type: 'datasetRead',
    label: 'Read dataset',
    group: 'integration',
    browser: false,
    writes: 'var',
    description: 'Loads the rows of a dataset (optionally only rows whose columns match) into a list.',
    fields: [
      { key: 'dataset', label: 'Dataset', kind: 'dataset', required: true },
      { key: 'where', label: 'Only rows where', kind: 'pairs', pairs: { keyLabel: 'Column', valueLabel: 'Equals', values: 'template' } },
      saveAs(),
    ],
  },
  {
    type: 'datasetWrite',
    label: 'Write dataset',
    group: 'integration',
    browser: false,
    description: 'Appends a row, updates rows by key, or upserts by the dataset unique key.',
    fields: [
      { key: 'dataset', label: 'Dataset', kind: 'dataset', required: true },
      { key: 'mode', label: 'Mode', kind: 'enum', options: [{ value: 'append', label: 'Append' }, { value: 'upsert', label: 'Upsert (unique key)' }, { value: 'update', label: 'Update existing (unique key)' }], default: 'append' },
      { key: 'row', label: 'Row', kind: 'pairs', required: true, pairs: { keyLabel: 'Column', valueLabel: 'Value', values: 'template' } },
    ],
  },
  {
    type: 'approval',
    label: 'Approval',
    group: 'integration',
    browser: false,
    description: 'Pauses the run until someone approves or rejects it in the approvals inbox. Approval resumes the run in a new browser session (re-run a step such as a login group first); rejection ends it as cancelled.',
    fields: [
      { key: 'title', label: 'Title', kind: 'template', required: true },
      { key: 'message', label: 'Details', kind: 'template' },
      { key: 'data', label: 'Data to review (expression)', kind: 'expr', placeholder: 'lowStock' },
      { key: 'timeoutMinutes', label: 'Timeout (minutes)', kind: 'number', default: 1440 },
      { key: 'onTimeout', label: 'If nobody decides in time', kind: 'enum', options: [{ value: 'reject', label: 'Treat as rejected (cancel the run)' }, { value: 'fail', label: 'Fail the run (pages)' }], default: 'fail' },
      { key: 'resumeFrom', label: 'On resume, first re-run', kind: 'step', hint: 'e.g. the login group; the browser starts fresh after a pause.' },
      { key: 'channels', label: 'Notify channels', kind: 'channels' },
      { key: 'var', label: 'Save decision as', kind: 'var', default: 'approval', hint: '{ approved, comment, by, at }' },
    ],
  },
  {
    type: 'subBot',
    label: 'Run sub-bot',
    group: 'integration',
    browser: false,
    writes: 'var',
    description: 'Runs the published version of another bot inline (same browser) and saves its outputs.',
    fields: [
      { key: 'bot', label: 'Bot', kind: 'bot', required: true },
      { key: 'inputs', label: 'Inputs', kind: 'pairs', pairs: { keyLabel: 'Input', valueLabel: 'Value (expression)', values: 'expr' } },
      saveAs(false),
    ],
  },
];

export type RpaStepType = (typeof RPA_STEP_TYPES)[number];
export const RPA_STEP_TYPES = [
  'goto', 'click', 'dblclick', 'fill', 'type', 'select', 'check', 'uncheck', 'hover', 'press', 'scroll', 'upload', 'download', 'waitFor', 'switchTab', 'switchFrame', 'dialog', 'screenshot', 'viewport', 'evaluate',
  'extract', 'extractTable', 'regex', 'jsonPath', 'set', 'output', 'log', 'assert',
  'if', 'loop', 'paginate', 'try', 'group', 'wait', 'stop',
  'http', 'notify', 'metric', 'event', 'datasetRead', 'datasetWrite', 'approval', 'subBot',
] as const;

export const RPA_STEP_MAP: Map<string, RpaStepDef> = new Map(RPA_STEPS.map((d) => [d.type, d]));

export function stepDef(type: string): RpaStepDef | undefined {
  return RPA_STEP_MAP.get(type);
}

export function stepTitle(step: RpaStep): string {
  return step.label?.trim() || stepDef(step.type)?.label || step.type;
}

/** Fills missing arguments with the catalog defaults. */
export function newStep(type: RpaStepType, id: string, args: Record<string, unknown> = {}): RpaStep {
  const def = stepDef(type)!;
  const filled: Record<string, unknown> = {};
  for (const field of def.fields) if (field.default !== undefined) filled[field.key] = field.default;
  const step: RpaStep = { id, type, args: { ...filled, ...args } };
  if (def.blocks) step.blocks = Object.fromEntries(def.blocks.map((b) => [b, []]));
  return step;
}

// ------------------------------------------------------------------ walking

export interface StepVisit {
  step: RpaStep;
  depth: number;
  /** Ancestors, outermost first. */
  parents: RpaStep[];
  block: RpaBlockName | null;
}

export function walkSteps(steps: RpaStep[], fn: (v: StepVisit) => void, depth = 0, parents: RpaStep[] = [], block: RpaBlockName | null = null): void {
  for (const step of steps) {
    fn({ step, depth, parents, block });
    for (const [name, children] of Object.entries(step.blocks ?? {}) as Array<[RpaBlockName, RpaStep[] | undefined]>) {
      if (children?.length) walkSteps(children, fn, depth + 1, [...parents, step], name);
    }
  }
}

export function flattenSteps(steps: RpaStep[]): RpaStep[] {
  const out: RpaStep[] = [];
  walkSteps(steps, (v) => out.push(v.step));
  return out;
}

export function findStep(steps: RpaStep[], id: string): StepVisit | null {
  let hit: StepVisit | null = null;
  walkSteps(steps, (v) => {
    if (!hit && v.step.id === id) hit = v;
  });
  return hit;
}

export function needsBrowser(def: Pick<RpaDefinition, 'steps'>): boolean {
  return flattenSteps(def.steps).some((s) => !s.disabled && stepDef(s.type)?.browser);
}

function stringArgs(step: RpaStep): Array<{ src: string; expr: boolean }> {
  const out: Array<{ src: string; expr: boolean }> = [];
  const def = stepDef(step.type);
  for (const field of def?.fields ?? []) {
    const v = step.args[field.key];
    if (field.kind === 'template' || field.kind === 'expr') {
      if (typeof v === 'string') out.push({ src: v, expr: field.kind === 'expr' });
    } else if (field.kind === 'target' && v && typeof v === 'object') {
      for (const s of (v as RpaTarget).selectors ?? []) if (typeof s?.value === 'string') out.push({ src: s.value, expr: false });
    } else if (field.kind === 'pairs' && v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) if (typeof val === 'string') out.push({ src: val, expr: field.pairs?.values === 'expr' });
    }
  }
  return out;
}

/** Every dotted path read by a bot's steps (from placeholders and expressions). */
export function definitionPaths(def: Pick<RpaDefinition, 'steps'>): Set<string> {
  const out = new Set<string>();
  for (const step of flattenSteps(def.steps)) for (const s of stringArgs(step)) (s.expr ? expressionPaths : templatePaths)(s.src, out);
  return out;
}

/** Vault entries a definition names statically (`vault.<name>…`). */
export function referencedVaultNames(def: Pick<RpaDefinition, 'steps'>): string[] {
  const names = new Set<string>();
  for (const p of definitionPaths(def)) {
    const m = /^vault\.([A-Za-z0-9_-]+)/.exec(p);
    if (m) names.add(m[1]!);
  }
  return [...names].sort();
}

export function referencedDatasets(def: Pick<RpaDefinition, 'steps'>): string[] {
  const ids = new Set<string>();
  for (const s of flattenSteps(def.steps)) {
    const v = s.args.dataset;
    if ((s.type === 'loop' || s.type === 'datasetRead' || s.type === 'datasetWrite') && typeof v === 'string' && v) ids.add(v);
  }
  return [...ids];
}

export function referencedBots(def: Pick<RpaDefinition, 'steps'>): string[] {
  const ids = new Set<string>();
  for (const s of flattenSteps(def.steps)) if (s.type === 'subBot' && typeof s.args.bot === 'string' && s.args.bot) ids.add(s.args.bot);
  return [...ids];
}

/** Variables a definition defines, in step order (for the designer's variables panel). */
export function definedVariables(def: RpaDefinition): Array<{ name: string; stepId: string | null; source: string }> {
  const out: Array<{ name: string; stepId: string | null; source: string }> = [];
  const seen = new Set<string>();
  const add = (name: unknown, stepId: string | null, source: string) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, stepId, source });
  };
  for (const step of flattenSteps(def.steps)) {
    const label = stepTitle(step);
    if (step.type === 'loop' || step.type === 'paginate') add(step.args.as || (step.type === 'loop' ? 'item' : 'page'), step.id, label);
    if (step.type === 'loop') add('index', step.id, label);
    if (step.type === 'try' && step.blocks?.catch?.length) add('error', step.id, label);
    if (step.type === 'approval') add(step.args.var || 'approval', step.id, label);
    if (step.type === 'http' && step.args.extract && typeof step.args.extract === 'object') for (const k of Object.keys(step.args.extract)) add(k, step.id, label);
    const writes = stepDef(step.type)?.writes;
    if (writes) add(step.args[writes], step.id, label);
  }
  return out;
}

// ------------------------------------------------------------------ validation

export interface RpaIssue {
  stepId: string | null;
  field?: string;
  level: 'error' | 'warning';
  message: string;
}

export interface ValidationContext {
  datasets?: string[];
  bots?: string[];
  vault?: string[];
  channels?: string[];
  /** The bot being validated (a sub-bot step may not call it). */
  botId?: string;
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_SCOPE = new Set(['inputs', 'vault', 'run', 'bot', 'outputs', 'env', 'true', 'false', 'null', 'and', 'or', 'not']);

function fieldVisible(field: RpaFieldDef, args: Record<string, unknown>, def: RpaStepDef): boolean {
  if (!field.when) return true;
  const other = def.fields.find((f) => f.key === field.when!.key);
  const v = args[field.when.key] ?? other?.default;
  return field.when.in.includes(v);
}

function validateTarget(t: unknown): string | null {
  if (!t || typeof t !== 'object') return 'Choose how to find the element';
  const selectors = (t as RpaTarget).selectors;
  if (!Array.isArray(selectors) || selectors.length === 0) return 'Add at least one selector';
  for (const s of selectors) {
    if (!s || !RPA_SELECTOR_KINDS.includes(s.by)) return 'Unknown selector kind';
    if (s.by === 'role') {
      if (!s.role?.trim()) return 'A role selector needs a role (button, link, textbox…)';
    } else if (typeof s.value !== 'string' || !s.value.trim()) return `The ${s.by} selector is empty`;
    const err = typeof s.value === 'string' ? templateError(s.value) : null;
    if (err) return err;
  }
  return null;
}

export function validateDefinition(def: RpaDefinition, vctx: ValidationContext = {}): RpaIssue[] {
  const issues: RpaIssue[] = [];
  const err = (stepId: string | null, message: string, field?: string) => issues.push({ stepId, field, level: 'error', message });
  const warn = (stepId: string | null, message: string, field?: string) => issues.push({ stepId, field, level: 'warning', message });

  const inputNames = new Set<string>();
  for (const input of def.inputs ?? []) {
    if (!NAME_RE.test(input.name ?? '')) err(null, `Input "${input.name}" must start with a letter and use letters, digits and _`);
    else if (inputNames.has(input.name)) err(null, `Input "${input.name}" is defined twice`);
    inputNames.add(input.name);
    if (!RPA_INPUT_TYPES.includes(input.type)) err(null, `Input "${input.name}" has an unknown type`);
  }
  const outputNames = new Set<string>();
  for (const output of def.outputs ?? []) {
    if (!NAME_RE.test(output.name ?? '')) err(null, `Output "${output.name}" must start with a letter and use letters, digits and _`);
    else if (outputNames.has(output.name)) err(null, `Output "${output.name}" is defined twice`);
    outputNames.add(output.name);
  }

  const ids = new Set<string>();
  let count = 0;
  const all = flattenSteps(def.steps ?? []);
  const stepIds = new Set(all.map((s) => s.id));
  walkSteps(def.steps ?? [], ({ step, depth, parents }) => {
    count++;
    if (!step.id || ids.has(step.id)) err(step.id ?? null, 'Step ids must be unique');
    ids.add(step.id);
    const sdef = stepDef(step.type);
    if (!sdef) {
      err(step.id, `Unknown step type "${step.type}"`);
      return;
    }
    if (depth >= RPA_LIMITS.maxDepth) err(step.id, `Blocks may be nested at most ${RPA_LIMITS.maxDepth} deep`);
    if (step.disabled) return;
    const args = step.args ?? {};
    for (const field of sdef.fields) {
      if (!fieldVisible(field, args, sdef)) continue;
      const v = args[field.key];
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
      if (empty) {
        if (field.required) err(step.id, `${field.label} is required`, field.key);
        continue;
      }
      switch (field.kind) {
        case 'template': {
          const e = typeof v === 'string' ? templateError(v) : 'Must be text';
          if (e) err(step.id, `${field.label}: ${e}`, field.key);
          break;
        }
        case 'expr': {
          const e = typeof v === 'string' ? expressionError(v) : typeof v === 'number' || typeof v === 'boolean' ? null : 'Must be an expression';
          if (e) err(step.id, `${field.label}: ${e}`, field.key);
          break;
        }
        case 'target': {
          const e = validateTarget(v);
          if (e) err(step.id, `${field.label}: ${e}`, field.key);
          else if ((v as RpaTarget).selectors.length === 1 && (v as RpaTarget).selectors[0]!.by === 'css') warn(step.id, `${field.label}: only a CSS selector; add a role, label or text fallback so the step survives page changes`, field.key);
          break;
        }
        case 'number':
          if (typeof v !== 'number' || !Number.isFinite(v)) err(step.id, `${field.label} must be a number`, field.key);
          break;
        case 'var':
          if (typeof v !== 'string' || !NAME_RE.test(v)) err(step.id, `${field.label} must be a name made of letters, digits and _`, field.key);
          else if (RESERVED_SCOPE.has(v)) err(step.id, `"${v}" is reserved; choose another variable name`, field.key);
          break;
        case 'enum':
          if (!field.options?.some((o) => o.value === v)) err(step.id, `${field.label} has an unknown value`, field.key);
          break;
        case 'dataset':
          if (vctx.datasets && !vctx.datasets.includes(String(v))) err(step.id, 'The dataset no longer exists', field.key);
          break;
        case 'bot':
          if (vctx.botId && v === vctx.botId) err(step.id, 'A bot cannot run itself', field.key);
          else if (vctx.bots && !vctx.bots.includes(String(v))) err(step.id, 'The bot no longer exists or has no published version', field.key);
          break;
        case 'channels':
          if (!Array.isArray(v)) err(step.id, `${field.label} must be a list`, field.key);
          else if (vctx.channels && v.some((c) => !vctx.channels!.includes(String(c)))) err(step.id, 'A channel no longer exists', field.key);
          break;
        case 'step':
          if (!stepIds.has(String(v))) err(step.id, `${field.label}: the step no longer exists`, field.key);
          break;
        case 'pairs': {
          if (typeof v !== 'object' || Array.isArray(v)) {
            err(step.id, `${field.label} must be a list of pairs`, field.key);
            break;
          }
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            if (!k.trim()) err(step.id, `${field.label}: a name is empty`, field.key);
            if (typeof val !== 'string') continue;
            const e = field.pairs?.values === 'expr' ? expressionError(val) : templateError(val);
            if (e) err(step.id, `${field.label} "${k}": ${e}`, field.key);
          }
          break;
        }
        case 'code':
          if (typeof v !== 'string') err(step.id, `${field.label} must be text`, field.key);
          break;
        default:
          break;
      }
    }
    if (step.type === 'output' && typeof args.name === 'string' && args.name && !outputNames.has(args.name)) warn(step.id, `"${args.name}" is not one of the bot outputs`, 'name');
    if (step.type === 'approval' && parents.some((p) => p.type === 'loop' || p.type === 'paginate')) err(step.id, 'Approvals cannot be inside a loop or paginate block (the run resumes after the approval in a new session)');
    if (step.type === 'approval' && typeof args.resumeFrom === 'string' && args.resumeFrom) {
      if (args.resumeFrom === step.id) err(step.id, 'An approval cannot re-run itself', 'resumeFrom');
    }
    if (step.type === 'loop' && args.source === 'range') {
      for (const key of ['from', 'to'] as const) if (args[key] === undefined || args[key] === '') err(step.id, `${key === 'from' ? 'From' : 'To'} is required`, key);
    }
    if (step.type === 'loop' && (args.source ?? 'list') === 'list' && (args.items === undefined || args.items === '')) err(step.id, 'List (expression) is required', 'items');
    if (step.type === 'loop' && args.source === 'dataset' && !args.dataset) err(step.id, 'Dataset is required', 'dataset');
    if (sdef.blocks) {
      const body = sdef.blocks.includes('body') ? step.blocks?.body : step.blocks?.then;
      if (!body?.length) warn(step.id, 'The block is empty');
    }
  });
  if (count === 0) warn(null, 'The bot has no steps yet');
  if (count > RPA_LIMITS.maxSteps) err(null, `A bot can have at most ${RPA_LIMITS.maxSteps} steps`);

  for (const p of definitionPaths(def)) {
    const m = /^inputs\.([A-Za-z0-9_]+)/.exec(p);
    if (m && !inputNames.has(m[1]!)) warn(null, `inputs.${m[1]} is used but there is no such input`);
  }
  if (vctx.vault) for (const name of referencedVaultNames(def)) if (!vctx.vault.includes(name)) err(null, `Vault entry "${name}" does not exist or this bot may not use it`);
  return issues;
}

export function hasErrors(issues: RpaIssue[]): boolean {
  return issues.some((i) => i.level === 'error');
}

// ------------------------------------------------------------------ diff

export interface RpaDiffEntry {
  kind: 'added' | 'removed' | 'changed' | 'moved';
  stepId: string | null;
  label: string;
  /** For changes: the fields that differ. */
  fields?: string[];
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  // Keys holding undefined are dropped, as in JSON: { a: undefined } equals {}.
  return `{${Object.keys(v as object)
    .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/** What changed from definition a to definition b: steps added, removed, changed or moved, and inputs/outputs. */
export function diffDefinitions(a: RpaDefinition, b: RpaDefinition): RpaDiffEntry[] {
  const out: RpaDiffEntry[] = [];
  const index = (def: RpaDefinition) => {
    const map = new Map<string, { step: RpaStep; parent: string; position: number }>();
    const positions = new Map<string, number>();
    walkSteps(def.steps, ({ step, parents, block }) => {
      const parent = `${parents.at(-1)?.id ?? 'root'}:${block ?? ''}`;
      const position = positions.get(parent) ?? 0;
      positions.set(parent, position + 1);
      map.set(step.id, { step, parent, position });
    });
    return map;
  };
  const ia = index(a);
  const ib = index(b);
  const shallow = (s: RpaStep) => ({ ...s, blocks: undefined });
  for (const [id, { step }] of ib) {
    const before = ia.get(id);
    if (!before) {
      out.push({ kind: 'added', stepId: id, label: stepTitle(step) });
      continue;
    }
    const fields: string[] = [];
    const x = shallow(before.step);
    const y = shallow(step);
    for (const key of new Set([...Object.keys(x.args ?? {}), ...Object.keys(y.args ?? {})])) if (!sameJson(x.args?.[key], y.args?.[key])) fields.push(key);
    for (const key of ['type', 'label', 'disabled', 'onError', 'timeoutMs'] as const) if (!sameJson(x[key], y[key])) fields.push(key);
    if (fields.length) out.push({ kind: 'changed', stepId: id, label: stepTitle(step), fields });
    else if (before.parent !== ib.get(id)!.parent || before.position !== ib.get(id)!.position) out.push({ kind: 'moved', stepId: id, label: stepTitle(step) });
  }
  for (const [id, { step }] of ia) if (!ib.has(id)) out.push({ kind: 'removed', stepId: id, label: stepTitle(step) });
  if (!sameJson(a.inputs, b.inputs)) out.push({ kind: 'changed', stepId: null, label: 'Inputs' });
  if (!sameJson(a.outputs, b.outputs)) out.push({ kind: 'changed', stepId: null, label: 'Outputs' });
  // Moves that are only the consequence of an insertion or removal before them are noise.
  const structural = out.some((e) => e.kind === 'added' || e.kind === 'removed');
  return structural ? out.filter((e) => e.kind !== 'moved') : out;
}

// ------------------------------------------------------------------ triggers

export const RPA_TRIGGER_TYPES = ['schedule', 'webhook', 'alert', 'queue'] as const;
export type RpaTriggerType = (typeof RPA_TRIGGER_TYPES)[number];

export interface RpaBusinessHours {
  /** ISO weekdays, 1 (Monday) to 7 (Sunday). */
  days: number[];
  /** HH:mm, inclusive start and exclusive end, in the trigger timezone. */
  start: string;
  end: string;
}

export interface RpaScheduleConfig {
  cron: string;
  timezone: string;
  businessHours?: RpaBusinessHours | null;
  inputs?: Record<string, unknown>;
}

export interface RpaWebhookConfig {
  /** Input name → JSONPath into the request body; unmapped inputs take body keys with the same name. */
  mapping?: Record<string, string>;
}

export interface RpaAlertTriggerConfig {
  /** Only alerts of these services (all services when empty). */
  serviceIds: string[];
  minSeverity: 'critical' | 'high' | 'warning' | 'info';
  /** Only alerts whose summary contains this text (case-insensitive). */
  match?: string;
  /** Minutes before the same alert dedup key may start the bot again. */
  cooldownMinutes: number;
  inputs?: Record<string, string>;
}

export interface RpaQueueTriggerConfig {
  queueId: string;
}

export type RpaTriggerConfig = RpaScheduleConfig | RpaWebhookConfig | RpaAlertTriggerConfig | RpaQueueTriggerConfig;

export const SEVERITY_RANK: Record<string, number> = { info: 0, warning: 1, high: 2, critical: 3 };

// ------------------------------------------------------------------ API shapes

export const RPA_RUN_STATUSES = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'timed_out'] as const;
export type RpaRunStatus = (typeof RPA_RUN_STATUSES)[number];
export const RPA_FINAL_STATUSES: RpaRunStatus[] = ['succeeded', 'failed', 'cancelled', 'timed_out'];
export const RPA_RUN_TRIGGERS = ['manual', 'schedule', 'webhook', 'api', 'alert', 'retry', 'rerun', 'debug', 'dataset', 'queue'] as const;
export type RpaRunTrigger = (typeof RPA_RUN_TRIGGERS)[number];

export type RpaStepStatus = 'running' | 'succeeded' | 'failed' | 'skipped' | 'warning';

export interface RpaBotListItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  ownerTeam: string;
  serviceId: string | null;
  serviceName: string | null;
  tags: string[];
  kind: 'browser' | 'api';
  enabled: boolean;
  publishedVersion: number | null;
  draftChanged: boolean;
  stepCount: number;
  triggers: Array<{ id: string; type: RpaTriggerType; enabled: boolean; label: string }>;
  nextRunAt: string | null;
  lastRun: { id: string; number: number; status: RpaRunStatus; at: string; durationMs: number | null } | null;
  stats: { runs: number; succeeded: number; failed: number; successRate: number | null; p50Ms: number | null };
  /** Outcome per day for the last 14 days (oldest first). */
  daily: Array<{ day: string; succeeded: number; failed: number }>;
  pendingApprovals: number;
  running: number;
  queued: number;
  createdAt: string;
  updatedAt: string;
}

export interface RpaBot extends RpaBotListItem {
  draft: RpaDefinition;
  published: RpaDefinition | null;
  settings: RpaBotSettings;
  vaultEntries: string[];
  issues: RpaIssue[];
  createdByName: string | null;
}

export interface RpaVersion {
  id: string;
  version: number;
  note: string;
  publishedByName: string | null;
  publishedAt: string;
  stepCount: number;
  runs: number;
}

export interface RpaRun {
  id: string;
  botId: string;
  botName: string;
  botSlug: string;
  number: number;
  version: number | null;
  status: RpaRunStatus;
  trigger: RpaRunTrigger;
  triggerDetail: Record<string, unknown>;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  message: string | null;
  error: string | null;
  errorStepId: string | null;
  priority: number;
  locationId: string | null;
  attempt: number;
  retryOf: string | null;
  rerunOf: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  traceId: string | null;
  stepsDone: number;
  createdByName: string | null;
  debugUntil: string | null;
  itemId: string | null;
  slaBreached: boolean;
}

export interface RpaRunStep {
  seq: number;
  stepId: string;
  label: string;
  type: string;
  depth: number;
  iteration: number | null;
  segment: number;
  status: RpaStepStatus;
  startedAt: string;
  durationMs: number | null;
  detail: Record<string, unknown>;
  error: string | null;
  screenshot: string | null;
  /** The selector that matched, e.g. "role" — and its position when it was not the first ("healed"). */
  strategy: string | null;
  healed: boolean;
}

export interface RpaRunLog {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  seq: number | null;
}

export interface RpaFileInfo {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'download' | 'asset';
  createdAt: string;
}

export interface RpaRunDetail extends RpaRun {
  steps: RpaRunStep[];
  logs: RpaRunLog[];
  files: RpaFileInfo[];
  approvals: RpaApproval[];
  retries: Array<{ id: string; number: number; status: RpaRunStatus; attempt: number }>;
  definition: RpaDefinition | null;
}

export interface RpaRunDiff {
  baseRun: { id: string; number: number; finishedAt: string | null } | null;
  firstDifference: { seq: number; stepId: string; label: string; status: RpaStepStatus | 'missing'; baseStatus: RpaStepStatus | 'missing'; message: string } | null;
  outputs: Array<{ name: string; value: unknown; baseValue: unknown }>;
  durationDeltaMs: number | null;
  stepDeltas: Array<{ stepId: string; label: string; durationMs: number; baseDurationMs: number }>;
}

export interface RpaApproval {
  id: string;
  runId: string;
  runNumber: number;
  botId: string;
  botName: string;
  stepId: string;
  title: string;
  message: string;
  data: unknown;
  screenshot: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  requestedAt: string;
  expiresAt: string | null;
  onTimeout: 'reject' | 'fail';
  decidedByName: string | null;
  decidedAt: string | null;
  comment: string | null;
  history: Array<{ at: string; action: string; by: string | null; comment?: string | null }>;
}

export const RPA_COLUMN_TYPES = ['string', 'number', 'boolean', 'date'] as const;
export type RpaColumnType = (typeof RPA_COLUMN_TYPES)[number];

export interface RpaDatasetColumn {
  name: string;
  type: RpaColumnType;
  required?: boolean;
}

/** Converts a dataset cell to its column type; throws a readable message when it cannot. Empty values become null. */
export function coerceCell(col: RpaDatasetColumn, value: unknown): string | number | boolean | null {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (col.required) throw new Error(`${col.name} is required`);
    return null;
  }
  switch (col.type) {
    case 'number': {
      const n = typeof value === 'number' ? value : Number(String(value).trim().replace(/,/g, ''));
      if (!Number.isFinite(n)) throw new Error(`${col.name} must be a number (got "${String(value).slice(0, 40)}")`);
      return n;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const s = String(value).trim().toLowerCase();
      if (['true', '1', 'yes', 'y', 'on'].includes(s)) return true;
      if (['false', '0', 'no', 'n', 'off'].includes(s)) return false;
      throw new Error(`${col.name} must be true or false (got "${String(value).slice(0, 40)}")`);
    }
    case 'date': {
      const s = String(value).trim();
      const t = Date.parse(s);
      if (Number.isNaN(t)) throw new Error(`${col.name} must be a date such as 2024-05-31 (got "${s.slice(0, 40)}")`);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : new Date(t).toISOString();
    }
    default:
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
}

/** Checks a row against a dataset's columns: unknown columns are rejected, values converted to their types. */
export function coerceRow(columns: RpaDatasetColumn[], row: Record<string, unknown>, partial = false): Record<string, unknown> {
  const known = new Map(columns.map((c) => [c.name, c]));
  for (const k of Object.keys(row)) if (!known.has(k)) throw new Error(`The dataset has no column "${k}"`);
  const out: Record<string, unknown> = {};
  for (const col of columns) {
    if (partial && !(col.name in row)) continue;
    out[col.name] = coerceCell(col, row[col.name]);
  }
  return out;
}

export interface RpaDataset {
  id: string;
  name: string;
  description: string;
  columns: RpaDatasetColumn[];
  uniqueKey: string | null;
  rowCount: number;
  createdAt: string;
  updatedAt: string;
  usedBy: Array<{ id: string; name: string }>;
}

export interface RpaDatasetRow {
  id: number;
  key: string | null;
  data: Record<string, unknown>;
  updatedAt: string;
}

export const RPA_VAULT_TYPES = ['login', 'apiKey', 'totp', 'note'] as const;
export type RpaVaultType = (typeof RPA_VAULT_TYPES)[number];

/** Fields each vault entry type holds; `code` is computed from a TOTP secret when read by a bot. */
export const RPA_VAULT_FIELDS: Record<RpaVaultType, string[]> = {
  login: ['username', 'password'],
  apiKey: ['key'],
  totp: ['secret'],
  note: ['value'],
};

/** Optional fields: a login may carry its two-factor (TOTP) secret, which also provides `code`. */
export const RPA_VAULT_OPTIONAL_FIELDS: Record<RpaVaultType, string[]> = {
  login: ['totp'],
  apiKey: [],
  totp: [],
  note: [],
};

/** What a bot can read from an entry: its fields, plus `code` when it holds a TOTP secret. */
export function vaultReferences(type: RpaVaultType, fields: string[]): string[] {
  const hasTotp = type === 'totp' || fields.includes('totp');
  return [...fields.filter((f) => !(type === 'login' && f === 'totp')), ...(hasTotp ? ['code'] : [])];
}

export interface RpaVaultEntry {
  id: string;
  name: string;
  type: RpaVaultType;
  description: string;
  fields: string[];
  access: 'all' | 'selected';
  botIds: string[];
  lastUsedAt: string | null;
  updatedAt: string;
  createdAt: string;
  usedBy: Array<{ id: string; name: string }>;
}

export interface RpaTrigger {
  id: string;
  botId: string;
  type: RpaTriggerType;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  nextRunAt: string | null;
  lastFiredAt: string | null;
  lastError: string | null;
  tokenPrefix: string | null;
  createdAt: string;
}

export interface RpaHealth {
  days: number;
  runs: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  daily: Array<{ day: string; succeeded: number; failed: number; other: number; p50Ms: number | null; p95Ms: number | null }>;
  durations: Array<{ at: string; durationMs: number; status: RpaRunStatus; number: number; id: string }>;
  failuresByStep: Array<{ stepId: string; label: string; count: number; lastError: string | null; lastAt: string }>;
  fragileSteps: Array<{ stepId: string; label: string; healed: number; total: number; strategies: Record<string, number> }>;
  slowSteps: Array<{ stepId: string; label: string; p50Ms: number; count: number }>;
  sla: null | { description: string; compliance: number | null; met: number; missed: number; periods: Array<{ label: string; met: boolean | null; detail: string }> };
}

export interface RpaOverview {
  bots: number;
  enabledBots: number;
  runs24h: number;
  succeeded24h: number;
  failed24h: number;
  running: number;
  queued: number;
  waiting: number;
  pendingApprovals: number;
  hoursSaved30d: number;
  hourly: Array<{ at: string; succeeded: number; failed: number }>;
}

export interface RpaQueue {
  id: string;
  name: string;
  description: string;
  maxAttempts: number;
  slaMinutes: number | null;
  botId: string | null;
  botName: string | null;
  counts: Record<'new' | 'in_progress' | 'done' | 'failed', number>;
  overdue: number;
  throughput24h: number;
  createdAt: string;
}

export interface RpaQueueItem {
  id: string;
  reference: string;
  data: Record<string, unknown>;
  status: 'new' | 'in_progress' | 'done' | 'failed';
  priority: number;
  attempts: number;
  lastError: string | null;
  output: Record<string, unknown> | null;
  runId: string | null;
  deadline: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** A DOM element found by the element picker, with the selectors that would find it again. */
export interface RpaPickedElement {
  box: { x: number; y: number; width: number; height: number };
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  label: string | null;
  placeholder: string | null;
  testId: string | null;
  css: string;
  selectors: RpaSelector[];
}

export interface RpaPickerResult {
  url: string;
  title: string;
  screenshot: string | null;
  width: number;
  height: number;
  elements: RpaPickedElement[];
}

export interface RpaTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  icon: string;
  definition: RpaDefinition;
  settings?: Partial<RpaBotSettings>;
  schedule?: RpaScheduleConfig;
}

/** Interprets a step's `matched` detail: which selector of its target worked. */
export function describeSelector(s: RpaSelector): string {
  switch (s.by) {
    case 'role':
      return s.value ? `${s.role} "${s.value}"` : `${s.role}`;
    case 'label':
      return `label "${s.value}"`;
    case 'text':
      return `text "${s.value}"`;
    case 'placeholder':
      return `placeholder "${s.value}"`;
    case 'testid':
      return `test id "${s.value}"`;
    case 'css':
      return `css ${s.value}`;
    case 'xpath':
      return `xpath ${s.value}`;
  }
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'bot'
  );
}
