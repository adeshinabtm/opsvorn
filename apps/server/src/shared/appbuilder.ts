// App builder model shared by the API and the web UI: app definitions (components on a 12-column
// grid, queries bound to providers, state, event actions), the component catalog the editor and
// the runtime are generated from, access rules, provider metadata and the linter.
import { BLOCKED_KEYS, FUNCTION_NAMES, templateErrors, templateRefs } from './appbuilder-expr';
import { ROLE_RANK, type Role } from './types';

// ------------------------------------------------------------------ limits

export const APP_DEFINITION_VERSION = 1;
export const APP_GRID_COLUMNS = 12;
/** Row height and gap in CSS pixels. */
export const APP_ROW_PX = 36;
export const APP_GAP_PX = 10;

export const APP_LIMITS = {
  name: 120,
  description: 2000,
  components: 300,
  queries: 100,
  state: 100,
  /** Event actions per handler (nested run callbacks included). */
  actions: 25,
  actionDepth: 3,
  /** Serialized definition size in bytes. */
  definitionBytes: 1_000_000,
  idLength: 64,
  maxH: 200,
  maxY: 5000,
  /** Result size cap for one query run (bytes of JSON). */
  resultBytes: 2_000_000,
  transformCode: 20_000,
  minIntervalSeconds: 5,
  maxIntervalSeconds: 86_400,
  maxTimeoutMs: 60_000,
  defaultTimeoutMs: 15_000,
  approvalMinutes: 7 * 24 * 60,
};

// ------------------------------------------------------------------ definitions

export interface AppLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const EVENT_ACTION_TYPES = ['run', 'refresh', 'setState', 'setValue', 'toast', 'openModal', 'closeModal', 'navigate', 'openUrl', 'resetForm', 'copy'] as const;
export type EventActionType = (typeof EVENT_ACTION_TYPES)[number];

/** One step of an event handler. Values are literals or `{{ }}` templates rendered in the browser. */
export type AppEventAction = { when?: string } & (
  | { type: 'run'; query: string; onSuccess?: AppEventAction[]; onFailure?: AppEventAction[] }
  | { type: 'refresh'; queries: string[] }
  | { type: 'setState'; key: string; value: unknown }
  | { type: 'setValue'; component: string; value: unknown }
  | { type: 'toast'; message: string; tone?: 'info' | 'success' | 'warning' | 'danger' }
  | { type: 'openModal'; modal: string }
  | { type: 'closeModal'; modal: string }
  | { type: 'navigate'; app?: string; path?: string; params?: Record<string, string> }
  | { type: 'openUrl'; url: string; newTab?: boolean }
  | { type: 'resetForm'; form: string }
  | { type: 'copy'; text: string }
);

export interface AppComponentEvent {
  event: string;
  actions: AppEventAction[];
}

export interface AppComponent {
  /** Identifier used in expressions (`table1.selectedRow`). */
  id: string;
  type: string;
  /** Position on the parent's 12-column grid (the page, a container, a tab, a form or a modal). */
  layout: AppLayout;
  props: Record<string, unknown>;
  events?: AppComponentEvent[];
  /** Container, tabs, form or modal holding this component. */
  parent?: string | null;
  /** Tab key when the parent is a tabs component. */
  slot?: string | null;
  /** Template; hides the component when truthy. */
  hidden?: string;
  /** Hidden on narrow screens. */
  mobileHidden?: boolean;
}

export const QUERY_TRIGGERS = ['load', 'change', 'manual', 'interval'] as const;
export type QueryTrigger = (typeof QUERY_TRIGGERS)[number];

export interface AppQueryConfirm {
  required: boolean;
  title?: string;
  /** Template rendered in the confirmation dialog. */
  message?: string;
  /** Template; the user must type its rendered value to confirm (e.g. the node name). */
  typeToConfirm?: string;
}

export interface AppQueryApproval {
  required: boolean;
  /** Users who may approve. Empty: anyone with `minRole` (admins always qualify). */
  approverIds?: string[];
  minRole?: Role;
  /** Notification channels told about new requests. */
  channelIds?: string[];
  expiresMinutes?: number;
  /** Shown to approvers (template rendered at request time). */
  message?: string;
}

export interface AppQuery {
  /** Identifier used in expressions (`alerts.data`). */
  id: string;
  provider: string;
  /** Workflow connection for HTTP and Kubernetes providers. */
  connectionId?: string | null;
  /** Provider inputs; strings may hold `{{ }}` templates, rendered again by the server. */
  inputs: Record<string, unknown>;
  trigger: QueryTrigger;
  intervalSeconds?: number;
  /** JavaScript run in the server sandbox: receives `data` (and `inputs`), returns the new data. */
  transform?: string;
  confirm?: AppQueryConfirm;
  /** Extra role gate on top of the provider's own permission. */
  requiresRole?: Role;
  approval?: AppQueryApproval;
  timeoutMs?: number;
  onSuccess?: AppEventAction[];
  onFailure?: AppEventAction[];
  description?: string;
}

export interface AppStateVar {
  name: string;
  initial?: unknown;
  description?: string;
}

export interface AppContextParam {
  name: string;
  label?: string;
  required?: boolean;
}

export interface AppLaunchSettings {
  /** Offer the app on alert pages, with `context.alert` set. */
  alerts?: boolean;
  /** Offer the app on incident pages, with `context.incident` set. */
  incidents?: boolean;
  /** Only for alerts or incidents of these on-call service ids (empty: all). */
  serviceIds?: string[];
  /** Only for these alert severities or incident severities (empty: all). */
  severities?: string[];
}

export interface AppSettings {
  maxWidth?: 'narrow' | 'wide' | 'full';
  /** Origins iframes may load (https://grafana.example.com). */
  iframeOrigins?: string[];
  params?: AppContextParam[];
  launch?: AppLaunchSettings;
}

export interface AppDefinition {
  version: 1;
  components: AppComponent[];
  queries: AppQuery[];
  state: AppStateVar[];
  settings?: AppSettings;
}

export const emptyAppDefinition = (): AppDefinition => ({ version: 1, components: [], queries: [], state: [], settings: {} });

// ------------------------------------------------------------------ access

export interface AppAccessRule {
  /** Minimum role; null = only the listed users and teams. */
  role: Role | null;
  userIds: string[];
  teamIds: string[];
}

export interface AppAccess {
  use: AppAccessRule;
  edit: AppAccessRule;
}

export const defaultAppAccess = (): AppAccess => ({
  use: { role: 'viewer', userIds: [], teamIds: [] },
  edit: { role: 'responder', userIds: [], teamIds: [] },
});

export interface AccessSubject {
  id: string;
  role: Role;
  teamIds: readonly string[];
}

export function ruleAllows(rule: AppAccessRule, who: AccessSubject): boolean {
  if (rule.role && ROLE_RANK[who.role] >= ROLE_RANK[rule.role]) return true;
  if (rule.userIds.includes(who.id)) return true;
  return rule.teamIds.some((t) => who.teamIds.includes(t));
}

/**
 * What a member may do with an app. Admins, the owner and the owning team's members always edit;
 * editors can also use it. Workspace permissions (apps.write, apps.run) are checked separately by the API.
 */
export function appAccessFor(access: AppAccess, ownerId: string | null, who: AccessSubject, ownerTeamId?: string | null): { use: boolean; edit: boolean } {
  const edit =
    ROLE_RANK[who.role] >= ROLE_RANK.admin || ownerId === who.id || (Boolean(ownerTeamId) && who.teamIds.includes(ownerTeamId!)) || ruleAllows(access.edit, who);
  return { edit, use: edit || ruleAllows(access.use, who) };
}

// ------------------------------------------------------------------ component catalog

export const COMPONENT_CATEGORIES = ['Data', 'Charts', 'Inputs', 'Layout', 'Actions', 'Media', 'Opsvorn'] as const;
export type ComponentCategory = (typeof COMPONENT_CATEGORIES)[number];

export type PropType = 'text' | 'template' | 'number' | 'boolean' | 'select' | 'json' | 'columns' | 'options' | 'code' | 'color';

export interface PropSpec {
  key: string;
  label: string;
  type: PropType;
  options?: Array<{ value: string; label: string }>;
  default?: unknown;
  help?: string;
  placeholder?: string;
  group?: 'Content' | 'Data' | 'Style' | 'Behavior';
}

export interface ExposedValue {
  key: string;
  description: string;
}

export interface ComponentSpec {
  type: string;
  label: string;
  category: ComponentCategory;
  description: string;
  /** lucide icon name. */
  icon: string;
  defaultSize: { w: number; h: number };
  props: PropSpec[];
  events: string[];
  exposes: ExposedValue[];
  /** Holds child components. */
  container?: boolean;
  /** Has a `value` the user edits (forms collect these). */
  input?: boolean;
  /** Query the editor creates when the component is dropped (Opsvorn components). */
  autoQuery?: { provider: string; inputs: Record<string, unknown>; bind: string };
}

export const COLUMN_FORMATS = ['text', 'number', 'percent', 'bytes', 'duration', 'currency', 'datetime', 'relative', 'badge', 'boolean', 'link', 'json'] as const;
export type AppColumnFormat = (typeof COLUMN_FORMATS)[number];

/** One table column (`table.props.columns`). A `template` (with `row` and `index` in scope) replaces the `key` lookup. */
export interface AppTableColumn {
  /** Property path in the row (`labels.app`). */
  key: string;
  label?: string;
  format?: AppColumnFormat;
  template?: string;
  /** Relative width (default 1). */
  width?: number;
}

const opts = (...values: string[]) => values.map((v) => ({ value: v, label: v[0]!.toUpperCase() + v.slice(1) }));
const TONES = opts('default', 'muted', 'success', 'warning', 'danger', 'info');
const FORMATS = opts('number', 'percent', 'bytes', 'duration', 'currency', 'raw');
const FORMAT_HELP = 'Percent shows values already in percent: 12.5 is 12.5 %. Duration reads milliseconds.';
const label = (def = ''): PropSpec => ({ key: 'label', label: 'Label', type: 'text', default: def, group: 'Content' });
const disabled: PropSpec = { key: 'disabled', label: 'Disabled', type: 'template', default: '', help: 'Truthy disables the input', group: 'Behavior' };
const required: PropSpec = { key: 'required', label: 'Required', type: 'boolean', default: false, group: 'Behavior' };
const valueExposes: ExposedValue[] = [{ key: 'value', description: 'Current value' }];

export const APP_COMPONENTS: ComponentSpec[] = [
  // ---- Data
  {
    type: 'text',
    label: 'Text',
    category: 'Data',
    description: 'Markdown or plain text with {{ }} templates',
    icon: 'Type',
    defaultSize: { w: 6, h: 2 },
    props: [
      { key: 'content', label: 'Content', type: 'template', default: '## Heading\nSome **markdown** text', group: 'Content' },
      { key: 'markdown', label: 'Markdown', type: 'boolean', default: true, group: 'Content' },
      { key: 'align', label: 'Align', type: 'select', options: opts('left', 'center', 'right'), default: 'left', group: 'Style' },
      { key: 'tone', label: 'Tone', type: 'select', options: TONES, default: 'default', group: 'Style' },
    ],
    events: [],
    exposes: [],
  },
  {
    type: 'stat',
    label: 'Stat',
    category: 'Data',
    description: 'A single number with an optional trend and thresholds',
    icon: 'Gauge',
    defaultSize: { w: 3, h: 3 },
    props: [
      { key: 'label', label: 'Label', type: 'text', default: 'Metric', group: 'Content' },
      { key: 'value', label: 'Value', type: 'template', default: '{{ 42 }}', group: 'Data' },
      { key: 'format', label: 'Format', type: 'select', options: FORMATS, default: 'number', help: FORMAT_HELP, group: 'Style' },
      { key: 'decimals', label: 'Decimals', type: 'number', default: 0, group: 'Style' },
      { key: 'unit', label: 'Unit', type: 'text', default: '', group: 'Style' },
      { key: 'caption', label: 'Caption', type: 'template', default: '', group: 'Content' },
      { key: 'warnAbove', label: 'Warn above', type: 'template', default: '', group: 'Behavior' },
      { key: 'critAbove', label: 'Critical above', type: 'template', default: '', group: 'Behavior' },
    ],
    events: ['click'],
    exposes: [],
  },
  {
    type: 'table',
    label: 'Table',
    category: 'Data',
    description: 'Rows from a query with search, paging, selection and row actions',
    icon: 'Table',
    defaultSize: { w: 12, h: 8 },
    props: [
      { key: 'data', label: 'Data', type: 'template', default: '{{ [] }}', help: 'A list of objects', group: 'Data' },
      { key: 'columns', label: 'Columns', type: 'columns', default: [], help: 'Empty: one column per key of the first row', group: 'Data' },
      { key: 'rowKey', label: 'Row key', type: 'text', default: 'id', group: 'Data' },
      { key: 'pageSize', label: 'Page size', type: 'number', default: 10, group: 'Behavior' },
      { key: 'searchable', label: 'Search box', type: 'boolean', default: true, group: 'Behavior' },
      { key: 'selection', label: 'Selection', type: 'select', options: opts('none', 'single', 'multi'), default: 'single', group: 'Behavior' },
      { key: 'rowActions', label: 'Row actions', type: 'options', default: [], help: 'Buttons on each row; each fires rowAction with event.action and event.row', group: 'Behavior' },
      { key: 'emptyText', label: 'Empty text', type: 'text', default: 'No rows', group: 'Content' },
    ],
    events: ['rowClick', 'selectionChange', 'rowAction'],
    exposes: [
      { key: 'selectedRow', description: 'The selected row (null when none)' },
      { key: 'selectedRows', description: 'Selected rows (multi selection)' },
      { key: 'selectedIndex', description: 'Index of the selected row in the data' },
      { key: 'searchText', description: 'Text in the search box' },
      { key: 'page', description: 'Current page (from 0)' },
    ],
  },
  {
    type: 'list',
    label: 'List',
    category: 'Data',
    description: 'A list rendered from item templates (item and index are in scope)',
    icon: 'List',
    defaultSize: { w: 4, h: 6 },
    props: [
      { key: 'data', label: 'Data', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'title', label: 'Item title', type: 'template', default: '{{ item.name ?? item }}', group: 'Content' },
      { key: 'subtitle', label: 'Item subtitle', type: 'template', default: '', group: 'Content' },
      { key: 'badge', label: 'Item badge', type: 'template', default: '', group: 'Content' },
      { key: 'emptyText', label: 'Empty text', type: 'text', default: 'Nothing here', group: 'Content' },
    ],
    events: ['itemClick'],
    exposes: [
      { key: 'selectedItem', description: 'The clicked item' },
      { key: 'selectedIndex', description: 'Index of the clicked item' },
    ],
  },
  {
    type: 'keyValue',
    label: 'Key-value',
    category: 'Data',
    description: 'Labelled values from an object or a list of {label, value}',
    icon: 'Rows3',
    defaultSize: { w: 4, h: 4 },
    props: [
      { key: 'data', label: 'Data', type: 'template', default: '{{ {} }}', group: 'Data' },
      { key: 'columns', label: 'Columns', type: 'number', default: 1, group: 'Style' },
    ],
    events: [],
    exposes: [],
  },
  {
    type: 'json',
    label: 'JSON viewer',
    category: 'Data',
    description: 'Pretty-printed JSON for debugging and raw API responses',
    icon: 'Braces',
    defaultSize: { w: 6, h: 6 },
    props: [{ key: 'data', label: 'Data', type: 'template', default: '{{ {} }}', group: 'Data' }],
    events: [],
    exposes: [],
  },
  {
    type: 'statusBadge',
    label: 'Status badge',
    category: 'Data',
    description: 'A coloured badge whose tone follows a value (up, down, critical…)',
    icon: 'BadgeCheck',
    defaultSize: { w: 2, h: 1 },
    props: [
      { key: 'value', label: 'Value', type: 'template', default: 'ok', group: 'Data' },
      { key: 'label', label: 'Label', type: 'template', default: '', help: 'Defaults to the value', group: 'Content' },
      { key: 'mapping', label: 'Tone mapping', type: 'json', default: {}, help: 'Value to tone, e.g. {"down": "danger"}; common statuses are mapped already', group: 'Style' },
    ],
    events: ['click'],
    exposes: [],
  },
  // ---- Charts
  {
    type: 'timeseries',
    label: 'Time series',
    category: 'Charts',
    description: 'Lines, areas or bars over time from a telemetry query',
    icon: 'LineChart',
    defaultSize: { w: 6, h: 6 },
    props: [
      { key: 'title', label: 'Title', type: 'text', default: '', group: 'Content' },
      { key: 'series', label: 'Series', type: 'template', default: '{{ [] }}', help: 'A telemetry query result or a list of {label, points: [[t, v]]}', group: 'Data' },
      { key: 'chartType', label: 'Type', type: 'select', options: opts('line', 'area', 'bar'), default: 'line', group: 'Style' },
      { key: 'stacked', label: 'Stacked', type: 'boolean', default: false, group: 'Style' },
      { key: 'format', label: 'Format', type: 'select', options: FORMATS, default: 'number', help: FORMAT_HELP, group: 'Style' },
    ],
    events: [],
    exposes: [],
  },
  {
    type: 'barChart',
    label: 'Bar chart',
    category: 'Charts',
    description: 'Bars from a list of objects',
    icon: 'BarChart3',
    defaultSize: { w: 6, h: 6 },
    props: [
      { key: 'title', label: 'Title', type: 'text', default: '', group: 'Content' },
      { key: 'data', label: 'Data', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'xKey', label: 'Category key', type: 'text', default: 'name', group: 'Data' },
      { key: 'yKeys', label: 'Value keys', type: 'text', default: 'value', help: 'Comma-separated', group: 'Data' },
      { key: 'horizontal', label: 'Horizontal', type: 'boolean', default: false, group: 'Style' },
      { key: 'stacked', label: 'Stacked', type: 'boolean', default: false, group: 'Style' },
      { key: 'format', label: 'Format', type: 'select', options: FORMATS, default: 'number', help: FORMAT_HELP, group: 'Style' },
    ],
    events: ['barClick'],
    exposes: [{ key: 'selectedBar', description: 'The clicked row' }],
  },
  {
    type: 'pieChart',
    label: 'Pie chart',
    category: 'Charts',
    description: 'Shares of a whole from a list of objects',
    icon: 'PieChart',
    defaultSize: { w: 4, h: 6 },
    props: [
      { key: 'title', label: 'Title', type: 'text', default: '', group: 'Content' },
      { key: 'data', label: 'Data', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'labelKey', label: 'Label key', type: 'text', default: 'name', group: 'Data' },
      { key: 'valueKey', label: 'Value key', type: 'text', default: 'value', group: 'Data' },
      { key: 'donut', label: 'Donut', type: 'boolean', default: true, group: 'Style' },
      { key: 'format', label: 'Format', type: 'select', options: FORMATS, default: 'number', help: FORMAT_HELP, group: 'Style' },
    ],
    events: ['sliceClick'],
    exposes: [{ key: 'selectedSlice', description: 'The clicked row' }],
  },
  // ---- Inputs
  {
    type: 'textInput',
    label: 'Text input',
    category: 'Inputs',
    description: 'Single-line text',
    icon: 'TextCursorInput',
    defaultSize: { w: 4, h: 2 },
    input: true,
    props: [
      label('Name'),
      { key: 'placeholder', label: 'Placeholder', type: 'text', default: '', group: 'Content' },
      { key: 'defaultValue', label: 'Default value', type: 'template', default: '', group: 'Data' },
      { key: 'kind', label: 'Kind', type: 'select', options: opts('text', 'email', 'url', 'password'), default: 'text', group: 'Behavior' },
      { key: 'pattern', label: 'Pattern', type: 'text', default: '', help: 'Regular expression the value must match', group: 'Behavior' },
      required,
      disabled,
    ],
    events: ['change', 'submit'],
    exposes: [...valueExposes, { key: 'valid', description: 'False when required and empty or the pattern does not match' }],
  },
  {
    type: 'numberInput',
    label: 'Number input',
    category: 'Inputs',
    description: 'A number with optional bounds',
    icon: 'Hash',
    defaultSize: { w: 3, h: 2 },
    input: true,
    props: [
      label('Count'),
      { key: 'defaultValue', label: 'Default value', type: 'template', default: '', group: 'Data' },
      { key: 'min', label: 'Minimum', type: 'template', default: '', group: 'Behavior' },
      { key: 'max', label: 'Maximum', type: 'template', default: '', group: 'Behavior' },
      { key: 'step', label: 'Step', type: 'number', default: 1, group: 'Behavior' },
      required,
      disabled,
    ],
    events: ['change'],
    exposes: [...valueExposes, { key: 'valid', description: 'False when out of bounds or required and empty' }],
  },
  {
    type: 'select',
    label: 'Select',
    category: 'Inputs',
    description: 'Choose one option (static or from a query)',
    icon: 'ChevronsUpDown',
    defaultSize: { w: 4, h: 2 },
    input: true,
    props: [
      label('Choose'),
      { key: 'options', label: 'Options', type: 'template', default: '{{ ["One", "Two", "Three"] }}', help: 'Strings or objects', group: 'Data' },
      { key: 'valueKey', label: 'Value key', type: 'text', default: 'value', help: 'For object options', group: 'Data' },
      { key: 'labelKey', label: 'Label key', type: 'text', default: 'label', help: 'For object options', group: 'Data' },
      { key: 'defaultValue', label: 'Default value', type: 'template', default: '', group: 'Data' },
      { key: 'placeholder', label: 'Placeholder', type: 'text', default: 'Select…', group: 'Content' },
      required,
      disabled,
    ],
    events: ['change'],
    exposes: [...valueExposes, { key: 'selectedOption', description: 'The chosen option (the object for object options)' }, { key: 'valid', description: 'False when required and empty' }],
  },
  {
    type: 'multiselect',
    label: 'Multi-select',
    category: 'Inputs',
    description: 'Choose several options',
    icon: 'ListChecks',
    defaultSize: { w: 4, h: 2 },
    input: true,
    props: [
      label('Choose'),
      { key: 'options', label: 'Options', type: 'template', default: '{{ ["One", "Two", "Three"] }}', group: 'Data' },
      { key: 'valueKey', label: 'Value key', type: 'text', default: 'value', group: 'Data' },
      { key: 'labelKey', label: 'Label key', type: 'text', default: 'label', group: 'Data' },
      { key: 'defaultValue', label: 'Default value', type: 'template', default: '{{ [] }}', group: 'Data' },
      required,
      disabled,
    ],
    events: ['change'],
    exposes: [...valueExposes, { key: 'valid', description: 'False when required and empty' }],
  },
  {
    type: 'dateRange',
    label: 'Time range',
    category: 'Inputs',
    description: 'A relative or absolute time range for queries',
    icon: 'CalendarRange',
    defaultSize: { w: 4, h: 2 },
    input: true,
    props: [label('Time range'), { key: 'defaultRange', label: 'Default', type: 'select', options: opts('15m', '1h', '6h', '24h', '7d', '30d'), default: '1h', group: 'Data' }],
    events: ['change'],
    exposes: [
      { key: 'value', description: '{from, to, range}: ISO times and the relative range' },
      { key: 'from', description: 'Start (ISO time)' },
      { key: 'to', description: 'End (ISO time)' },
    ],
  },
  {
    type: 'toggle',
    label: 'Toggle',
    category: 'Inputs',
    description: 'An on/off switch',
    icon: 'ToggleRight',
    defaultSize: { w: 3, h: 1 },
    input: true,
    props: [label('Enabled'), { key: 'defaultValue', label: 'Default value', type: 'template', default: '{{ false }}', group: 'Data' }, disabled],
    events: ['change'],
    exposes: valueExposes,
  },
  {
    type: 'textarea',
    label: 'Text area',
    category: 'Inputs',
    description: 'Multi-line text',
    icon: 'AlignLeft',
    defaultSize: { w: 6, h: 3 },
    input: true,
    props: [
      label('Notes'),
      { key: 'placeholder', label: 'Placeholder', type: 'text', default: '', group: 'Content' },
      { key: 'defaultValue', label: 'Default value', type: 'template', default: '', group: 'Data' },
      required,
      disabled,
    ],
    events: ['change'],
    exposes: [...valueExposes, { key: 'valid', description: 'False when required and empty' }],
  },
  {
    type: 'jsonEditor',
    label: 'JSON editor',
    category: 'Inputs',
    description: 'Edit a JSON value',
    icon: 'FileJson',
    defaultSize: { w: 6, h: 5 },
    input: true,
    props: [label('Payload'), { key: 'defaultValue', label: 'Default value', type: 'template', default: '{{ {} }}', group: 'Data' }, disabled],
    events: ['change'],
    exposes: [...valueExposes, { key: 'valid', description: 'False while the text is not valid JSON' }, { key: 'text', description: 'The raw text' }],
  },
  // ---- Layout
  {
    type: 'container',
    label: 'Container',
    category: 'Layout',
    description: 'A card that groups components on its own grid',
    icon: 'Square',
    defaultSize: { w: 6, h: 8 },
    container: true,
    props: [
      { key: 'title', label: 'Title', type: 'template', default: '', group: 'Content' },
      { key: 'description', label: 'Description', type: 'template', default: '', group: 'Content' },
      { key: 'bordered', label: 'Card', type: 'boolean', default: true, group: 'Style' },
    ],
    events: [],
    exposes: [],
  },
  {
    type: 'tabs',
    label: 'Tabs',
    category: 'Layout',
    description: 'Tabbed sections; children belong to one tab',
    icon: 'PanelsTopLeft',
    defaultSize: { w: 12, h: 10 },
    container: true,
    props: [
      { key: 'tabs', label: 'Tabs', type: 'options', default: [{ value: 'overview', label: 'Overview' }, { value: 'details', label: 'Details' }], group: 'Content' },
      { key: 'defaultTab', label: 'Default tab', type: 'text', default: 'overview', group: 'Behavior' },
    ],
    events: ['change'],
    exposes: [{ key: 'activeTab', description: 'Key of the open tab' }],
  },
  {
    type: 'modal',
    label: 'Modal',
    category: 'Layout',
    description: 'A dialog opened by an event action',
    icon: 'AppWindow',
    defaultSize: { w: 6, h: 8 },
    container: true,
    props: [
      { key: 'title', label: 'Title', type: 'template', default: 'Details', group: 'Content' },
      { key: 'size', label: 'Size', type: 'select', options: opts('sm', 'md', 'lg', 'xl'), default: 'md', group: 'Style' },
    ],
    events: ['open', 'close'],
    exposes: [{ key: 'open', description: 'True while the modal is open' }],
  },
  {
    type: 'form',
    label: 'Form',
    category: 'Layout',
    description: 'Groups inputs; submit hands their values to event.data',
    icon: 'ClipboardList',
    defaultSize: { w: 6, h: 8 },
    container: true,
    props: [
      { key: 'title', label: 'Title', type: 'template', default: '', group: 'Content' },
      { key: 'submitLabel', label: 'Submit label', type: 'text', default: 'Submit', group: 'Content' },
      { key: 'resetOnSubmit', label: 'Reset after submit', type: 'boolean', default: false, group: 'Behavior' },
      disabled,
    ],
    events: ['submit'],
    exposes: [
      { key: 'data', description: 'Values of the inputs inside, by component id' },
      { key: 'valid', description: 'True when every input inside is valid' },
    ],
  },
  // ---- Actions
  {
    type: 'button',
    label: 'Button',
    category: 'Actions',
    description: 'Runs event actions: queries, Opsvorn actions, workflows, navigation',
    icon: 'MousePointerClick',
    defaultSize: { w: 2, h: 1 },
    props: [
      { key: 'label', label: 'Label', type: 'template', default: 'Button', group: 'Content' },
      { key: 'variant', label: 'Variant', type: 'select', options: opts('primary', 'secondary', 'danger', 'ghost'), default: 'primary', group: 'Style' },
      { key: 'tooltip', label: 'Tooltip', type: 'template', default: '', group: 'Content' },
      { key: 'loading', label: 'Loading', type: 'template', default: '', help: 'Truthy shows a spinner (running queries already do)', group: 'Behavior' },
      disabled,
    ],
    events: ['click'],
    exposes: [],
  },
  {
    type: 'buttonGroup',
    label: 'Button group',
    category: 'Actions',
    description: 'Several buttons; click hands the chosen key to event.key',
    icon: 'Columns3',
    defaultSize: { w: 4, h: 1 },
    props: [
      { key: 'buttons', label: 'Buttons', type: 'options', default: [{ value: 'one', label: 'One' }, { value: 'two', label: 'Two' }], group: 'Content' },
      { key: 'variant', label: 'Variant', type: 'select', options: opts('primary', 'secondary', 'ghost'), default: 'secondary', group: 'Style' },
      disabled,
    ],
    events: ['click'],
    exposes: [{ key: 'lastClicked', description: 'Key of the last clicked button' }],
  },
  // ---- Media
  {
    type: 'iframe',
    label: 'Embed',
    category: 'Media',
    description: 'Embeds a page from an allowed origin (app settings)',
    icon: 'Frame',
    defaultSize: { w: 6, h: 8 },
    props: [{ key: 'url', label: 'URL', type: 'template', default: '', help: 'Its origin must be listed in the app settings', group: 'Data' }],
    events: [],
    exposes: [],
  },
  {
    type: 'image',
    label: 'Image',
    category: 'Media',
    description: 'An image from an https or data URL',
    icon: 'Image',
    defaultSize: { w: 3, h: 4 },
    props: [
      { key: 'src', label: 'Source', type: 'template', default: '', group: 'Data' },
      { key: 'alt', label: 'Alt text', type: 'text', default: '', group: 'Content' },
      { key: 'fit', label: 'Fit', type: 'select', options: opts('contain', 'cover'), default: 'contain', group: 'Style' },
    ],
    events: ['click'],
    exposes: [],
  },
  // ---- Opsvorn
  {
    type: 'alertList',
    label: 'Alert list',
    category: 'Opsvorn',
    description: 'Alerts with status and severity; select one to act on it',
    icon: 'Siren',
    defaultSize: { w: 6, h: 8 },
    props: [
      { key: 'data', label: 'Alerts', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'showService', label: 'Show service', type: 'boolean', default: true, group: 'Style' },
      { key: 'emptyText', label: 'Empty text', type: 'text', default: 'No alerts', group: 'Content' },
    ],
    events: ['select'],
    exposes: [{ key: 'selectedAlert', description: 'The selected alert' }],
    autoQuery: { provider: 'opsvorn.alerts.list', inputs: { status: 'open', limit: 50 }, bind: 'data' },
  },
  {
    type: 'monitorGrid',
    label: 'Monitor grid',
    category: 'Opsvorn',
    description: 'Monitor status tiles',
    icon: 'LayoutGrid',
    defaultSize: { w: 6, h: 6 },
    props: [
      { key: 'data', label: 'Monitors', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'columns', label: 'Columns', type: 'number', default: 3, group: 'Style' },
    ],
    events: ['select'],
    exposes: [{ key: 'selectedMonitor', description: 'The selected monitor' }],
    autoQuery: { provider: 'opsvorn.monitors.list', inputs: { limit: 60 }, bind: 'data' },
  },
  {
    type: 'logsViewer',
    label: 'Logs viewer',
    category: 'Opsvorn',
    description: 'Log lines with level colouring; select one to see its fields',
    icon: 'ScrollText',
    defaultSize: { w: 12, h: 8 },
    props: [
      { key: 'data', label: 'Logs', type: 'template', default: '{{ [] }}', group: 'Data' },
      { key: 'wrap', label: 'Wrap lines', type: 'boolean', default: false, group: 'Style' },
    ],
    events: ['select'],
    exposes: [{ key: 'selectedLog', description: 'The selected log record' }],
    autoQuery: { provider: 'logs.search', inputs: { query: '', range: '1h', limit: 100 }, bind: 'data' },
  },
  {
    type: 'onCall',
    label: 'On-call now',
    category: 'Opsvorn',
    description: 'Who is on call for each schedule right now',
    icon: 'PhoneCall',
    defaultSize: { w: 4, h: 5 },
    props: [{ key: 'data', label: 'Schedules', type: 'template', default: '{{ [] }}', group: 'Data' }],
    events: ['select'],
    exposes: [{ key: 'selectedSchedule', description: 'The selected schedule' }],
    autoQuery: { provider: 'opsvorn.oncall.now', inputs: {}, bind: 'data' },
  },
];

const SPECS = new Map(APP_COMPONENTS.map((c) => [c.type, c]));

/** Catalog entry; plugin components (`custom:<name>`) have none until the web registers them. */
export const componentSpec = (type: string): ComponentSpec | undefined => SPECS.get(type);
export const isCustomComponent = (type: string) => /^custom:[a-z][a-zA-Z0-9_-]{0,63}$/.test(type);

/** Props a new component starts with. */
export function defaultProps(type: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of componentSpec(type)?.props ?? []) if (p.default !== undefined) out[p.key] = structuredClone(p.default);
  return out;
}

/** Events each component type can fire. */
export const componentEvents = (type: string): string[] => componentSpec(type)?.events ?? (isCustomComponent(type) ? ['change', 'click'] : []);

// ------------------------------------------------------------------ providers (metadata)

export type ProviderKind = 'query' | 'action';

export const PROVIDER_CATEGORIES = [
  'Alerts & incidents',
  'On-call',
  'Monitors',
  'Telemetry',
  'Workflows',
  'Opsvorn',
  'HTTP',
  'Kubernetes',
  'AWS',
  'GitHub',
  'Slack',
  'Transform',
  'Plugins',
] as const;
export type ProviderCategory = (typeof PROVIDER_CATEGORIES)[number];

export interface ProviderField {
  key: string;
  label: string;
  type: 'text' | 'template' | 'number' | 'boolean' | 'select' | 'json' | 'code' | 'keyvalue' | 'list';
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  default?: unknown;
  help?: string;
  placeholder?: string;
  /** Redacted in run records and approvals. */
  secret?: boolean;
  /** Edited in a multi-line box. */
  multiline?: boolean;
  /** Shown under "More options". */
  advanced?: boolean;
}

/** Public description of a provider, for the query editor. */
export interface ProviderInfo {
  id: string;
  label: string;
  description: string;
  category: ProviderCategory;
  /** `query` reads; `action` changes something (manual trigger only, audited, confirmable, approvable). */
  kind: ProviderKind;
  fields: ProviderField[];
  /** Workflow connection kinds it can use. */
  connectionKinds?: string[];
  /** Permission the user needs (custom roles and API keys); built-in roles use `minRole`. */
  permission?: string;
  minRole?: Role;
  /** A field whose value decides the kind (http.request: GET and HEAD read). */
  kindFromField?: { key: string; queryValues: string[] };
}

/** Whether a query changes something (a non-GET HTTP request, an Opsvorn action, a workflow run…). */
export function queryKind(q: Pick<AppQuery, 'provider' | 'inputs'>, providers: ReadonlyMap<string, Pick<ProviderInfo, 'kind' | 'kindFromField'>>): ProviderKind | null {
  const p = providers.get(q.provider);
  if (!p) return null;
  if (p.kindFromField) {
    const raw = q.inputs?.[p.kindFromField.key];
    const v = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    return p.kindFromField.queryValues.includes(v) ? 'query' : 'action';
  }
  return p.kind;
}

// ------------------------------------------------------------------ names and scope

export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Names the runtime puts in scope; components, queries and state cannot use them. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  'state',
  'context',
  'currentUser',
  'app',
  'event',
  'item',
  'index',
  'row',
  'value',
  'true',
  'false',
  'null',
  'undefined',
  'in',
  'and',
  'or',
  'not',
  'this',
  'window',
  'document',
  'globalThis',
  ...BLOCKED_KEYS,
]);

export function nameError(name: string, what: string): string | null {
  if (!IDENT_RE.test(name)) return `${what} names must start with a letter or _ and use only letters, digits and _ (at most 64)`;
  if (RESERVED_NAMES.has(name)) return `"${name}" is reserved`;
  if (FUNCTION_NAMES.includes(name)) return `"${name}" is the name of a built-in function`;
  return null;
}

/** Suggests the next free id for a component or query type (`table1`, `table2`…). */
export function nextName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const stem = base.replace(/[^A-Za-z0-9_]/g, '').replace(/^[^A-Za-z_]+/, '') || 'item';
  for (let i = 1; ; i++) if (!used.has(`${stem}${i}`) && !RESERVED_NAMES.has(`${stem}${i}`)) return `${stem}${i}`;
}

// ------------------------------------------------------------------ lint

export interface AppLintIssue {
  level: 'error' | 'warning';
  /** Where: `components.table1.props.data`, `queries.alerts.inputs.status`, `state.selected`. */
  path: string;
  message: string;
}

export interface LintOptions {
  providers?: ReadonlyMap<string, Pick<ProviderInfo, 'kind' | 'kindFromField'>>;
  /** Component types registered as plugins (custom:<name>). */
  customTypes?: ReadonlySet<string>;
}

const GLOBAL_NAMES = new Set(['state', 'context', 'currentUser', 'app']);

function lintActions(actions: unknown, path: string, names: { queries: Set<string>; components: Map<string, AppComponent>; state: Set<string> }, out: AppLintIssue[], depth = 0): void {
  if (!Array.isArray(actions)) return;
  if (depth > APP_LIMITS.actionDepth) {
    out.push({ level: 'error', path, message: `Callbacks can nest at most ${APP_LIMITS.actionDepth} levels` });
    return;
  }
  if (actions.length > APP_LIMITS.actions) out.push({ level: 'error', path, message: `At most ${APP_LIMITS.actions} actions per handler` });
  actions.forEach((raw, i) => {
    const a = raw as AppEventAction;
    const p = `${path}[${i}]`;
    if (!a || typeof a !== 'object' || !(EVENT_ACTION_TYPES as readonly string[]).includes(a.type)) {
      out.push({ level: 'error', path: p, message: 'Unknown action' });
      return;
    }
    const comp = (id: string, type: string | null, what: string) => {
      const c = names.components.get(id);
      if (!c || (type && c.type !== type)) out.push({ level: 'error', path: p, message: `No ${what} named "${id}"` });
    };
    switch (a.type) {
      case 'run':
        if (!names.queries.has(a.query)) out.push({ level: 'error', path: p, message: `No query named "${a.query}"` });
        lintActions(a.onSuccess, `${p}.onSuccess`, names, out, depth + 1);
        lintActions(a.onFailure, `${p}.onFailure`, names, out, depth + 1);
        break;
      case 'refresh':
        for (const q of a.queries ?? []) if (!names.queries.has(q)) out.push({ level: 'error', path: p, message: `No query named "${q}"` });
        break;
      case 'setState':
        if (!names.state.has(a.key)) out.push({ level: 'error', path: p, message: `No state variable named "${a.key}"` });
        break;
      case 'setValue': {
        const c = names.components.get(a.component);
        if (!c || !componentSpec(c.type)?.input) out.push({ level: 'error', path: p, message: `No input named "${a.component}"` });
        break;
      }
      case 'openModal':
      case 'closeModal':
        comp(a.modal, 'modal', 'modal');
        break;
      case 'resetForm':
        comp(a.form, 'form', 'form');
        break;
      case 'openUrl':
        if (typeof a.url !== 'string' || !a.url) out.push({ level: 'error', path: p, message: 'Set the URL to open' });
        break;
      case 'navigate':
        if (!a.app && !a.path) out.push({ level: 'error', path: p, message: 'Choose an app or an Opsvorn page' });
        if (a.path && !a.path.startsWith('/')) out.push({ level: 'error', path: p, message: 'Opsvorn pages start with /' });
        break;
      case 'toast':
        if (!a.message) out.push({ level: 'warning', path: p, message: 'The toast has no message' });
        break;
    }
  });
}

/** Problems in an app definition: errors block publishing, warnings are shown in the editor. */
export function lintApp(def: AppDefinition, options: LintOptions = {}): AppLintIssue[] {
  const out: AppLintIssue[] = [];
  const components = Array.isArray(def.components) ? def.components : [];
  const queries = Array.isArray(def.queries) ? def.queries : [];
  const state = Array.isArray(def.state) ? def.state : [];
  if (components.length > APP_LIMITS.components) out.push({ level: 'error', path: 'components', message: `At most ${APP_LIMITS.components} components` });
  if (queries.length > APP_LIMITS.queries) out.push({ level: 'error', path: 'queries', message: `At most ${APP_LIMITS.queries} queries` });
  if (state.length > APP_LIMITS.state) out.push({ level: 'error', path: 'state', message: `At most ${APP_LIMITS.state} state variables` });

  // Names share one namespace: `x.data` must mean exactly one thing.
  const seen = new Map<string, string>();
  const claim = (name: string, what: string, path: string) => {
    const err = nameError(name, what);
    if (err) out.push({ level: 'error', path, message: err });
    const prev = seen.get(name);
    if (prev) out.push({ level: 'error', path, message: `"${name}" is already used by ${prev}` });
    else seen.set(name, `a ${what.toLowerCase()}`);
  };
  const byId = new Map<string, AppComponent>();
  for (const c of components) {
    claim(c.id, 'Component', `components.${c.id}`);
    byId.set(c.id, c);
  }
  for (const q of queries) claim(q.id, 'Query', `queries.${q.id}`);
  const stateNames = new Set<string>();
  for (const s of state) {
    const err = nameError(s.name, 'State');
    if (err) out.push({ level: 'error', path: `state.${s.name}`, message: err });
    if (stateNames.has(s.name)) out.push({ level: 'error', path: `state.${s.name}`, message: `Duplicate state variable "${s.name}"` });
    stateNames.add(s.name);
  }
  const names = { queries: new Set(queries.map((q) => q.id)), components: byId, state: stateNames };
  const known = new Set<string>([...seen.keys(), ...GLOBAL_NAMES]);

  const refsCheck = (value: unknown, path: string, local: readonly string[] = []) => {
    for (const e of templateErrors(value)) out.push({ level: 'error', path: e.path ? `${path}.${e.path}` : path, message: e.error });
    for (const ref of new Set(templateRefs(value))) {
      const root = ref.split('.')[0]!;
      if (local.includes(root) || known.has(root)) {
        if (root === 'state') {
          const key = ref.split('.')[1];
          if (key && !stateNames.has(key)) out.push({ level: 'warning', path, message: `No state variable named "${key}"` });
        }
        continue;
      }
      out.push({ level: 'warning', path, message: `"${root}" is not a component, query or state` });
    }
  };

  for (const c of components) {
    const base = `components.${c.id}`;
    const spec = componentSpec(c.type);
    if (!spec && !(isCustomComponent(c.type) && (!options.customTypes || options.customTypes.has(c.type)))) {
      out.push({ level: isCustomComponent(c.type) ? 'warning' : 'error', path: base, message: `Unknown component type "${c.type}"` });
    }
    const l = c.layout;
    if (!l || ![l.x, l.y, l.w, l.h].every((n) => Number.isInteger(n))) out.push({ level: 'error', path: `${base}.layout`, message: 'Layout needs whole numbers' });
    else {
      if (l.x < 0 || l.w < 1 || l.x + l.w > APP_GRID_COLUMNS) out.push({ level: 'error', path: `${base}.layout`, message: 'The component does not fit in 12 columns' });
      if (l.y < 0 || l.y > APP_LIMITS.maxY || l.h < 1 || l.h > APP_LIMITS.maxH) out.push({ level: 'error', path: `${base}.layout`, message: 'The component height or position is out of range' });
    }
    if (c.parent) {
      const p = byId.get(c.parent);
      if (!p || !componentSpec(p.type)?.container) out.push({ level: 'error', path: `${base}.parent`, message: `"${c.parent}" is not a container` });
      else if (p.type === 'tabs') {
        const tabs = Array.isArray(p.props.tabs) ? (p.props.tabs as Array<{ value?: unknown }>).map((t) => String(t?.value ?? '')) : [];
        if (!c.slot || !tabs.includes(c.slot)) out.push({ level: 'error', path: `${base}.slot`, message: 'Choose the tab this component belongs to' });
      }
      // Parent chains must end at the page.
      const chain = new Set<string>([c.id]);
      for (let cur = p; cur; cur = cur.parent ? byId.get(cur.parent) : undefined) {
        if (chain.has(cur.id)) {
          out.push({ level: 'error', path: `${base}.parent`, message: 'Containers cannot hold themselves' });
          break;
        }
        chain.add(cur.id);
      }
    }
    if (c.type === 'modal' && c.parent) out.push({ level: 'error', path: `${base}.parent`, message: 'Modals belong to the page, not a container' });
    const local = c.type === 'list' ? ['item', 'index'] : c.type === 'table' ? ['row', 'index'] : [];
    refsCheck(c.props, `${base}.props`, local);
    if (c.hidden) refsCheck(c.hidden, `${base}.hidden`);
    const allowed = componentEvents(c.type);
    for (const [i, h] of (c.events ?? []).entries()) {
      if (!allowed.includes(h.event)) out.push({ level: 'error', path: `${base}.events[${i}]`, message: `${spec?.label ?? c.type} has no "${h.event}" event` });
      lintActions(h.actions, `${base}.events[${i}].actions`, names, out);
      refsCheck(h.actions, `${base}.events[${i}].actions`, ['event']);
    }
  }

  for (const q of queries) {
    const base = `queries.${q.id}`;
    if (!(QUERY_TRIGGERS as readonly string[]).includes(q.trigger)) out.push({ level: 'error', path: `${base}.trigger`, message: 'Unknown trigger' });
    const kind = options.providers ? queryKind(q, options.providers) : null;
    if (options.providers && !options.providers.has(q.provider)) out.push({ level: 'error', path: `${base}.provider`, message: `Unknown provider "${q.provider}"` });
    if (kind === 'action') {
      if (q.trigger !== 'manual') out.push({ level: 'error', path: `${base}.trigger`, message: 'Actions only run when an event runs them (manual trigger)' });
      const method = q.inputs?.method;
      if (typeof method === 'string' && method.includes('{{')) out.push({ level: 'error', path: `${base}.inputs.method`, message: 'The HTTP method must be fixed, not a template' });
    }
    if (kind === 'query' && q.approval?.required) out.push({ level: 'warning', path: `${base}.approval`, message: 'Approval only applies to actions' });
    if (q.trigger === 'interval') {
      const s = q.intervalSeconds ?? 0;
      if (!(s >= APP_LIMITS.minIntervalSeconds && s <= APP_LIMITS.maxIntervalSeconds)) {
        out.push({ level: 'error', path: `${base}.intervalSeconds`, message: `Refresh every ${APP_LIMITS.minIntervalSeconds} s to 24 h` });
      }
    }
    if (q.transform && q.transform.length > APP_LIMITS.transformCode) out.push({ level: 'error', path: `${base}.transform`, message: 'The transform is too long' });
    if (q.approval?.required && q.approval.expiresMinutes !== undefined && !(q.approval.expiresMinutes >= 1 && q.approval.expiresMinutes <= APP_LIMITS.approvalMinutes)) {
      out.push({ level: 'error', path: `${base}.approval.expiresMinutes`, message: 'Approvals expire after 1 minute to 7 days' });
    }
    refsCheck(q.inputs, `${base}.inputs`);
    if (q.confirm?.message) refsCheck(q.confirm.message, `${base}.confirm.message`);
    if (q.confirm?.typeToConfirm) refsCheck(q.confirm.typeToConfirm, `${base}.confirm.typeToConfirm`);
    if (q.approval?.message) refsCheck(q.approval.message, `${base}.approval.message`);
    lintActions(q.onSuccess, `${base}.onSuccess`, names, out, 1);
    lintActions(q.onFailure, `${base}.onFailure`, names, out, 1);
    refsCheck(q.onSuccess, `${base}.onSuccess`);
    refsCheck(q.onFailure, `${base}.onFailure`);
    // A load or change query reading its own data re-runs forever.
    if (q.trigger !== 'manual' && templateRefs(q.inputs).some((r) => r === q.id || r.startsWith(`${q.id}.`))) {
      out.push({ level: 'error', path: `${base}.inputs`, message: 'A query cannot read its own result' });
    }
  }
  for (const s of state) if (s.initial !== undefined) refsCheck(s.initial, `state.${s.name}.initial`);
  for (const [i, origin] of (def.settings?.iframeOrigins ?? []).entries()) {
    if (!/^https?:\/\/[^/\s]+$/i.test(origin)) out.push({ level: 'error', path: `settings.iframeOrigins[${i}]`, message: 'Origins look like https://grafana.example.com (no path)' });
  }
  return out;
}

export const lintErrors = (issues: AppLintIssue[]) => issues.filter((i) => i.level === 'error');

// ------------------------------------------------------------------ redaction

const SECRET_KEY_RE = /pass(word)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

/** Copy of a JSON-like value with secret-looking keys masked, for run records and approvals. */
export function redactValue(value: unknown, secretKeys: ReadonlySet<string> = new Set(), depth = 0): unknown {
  if (depth > 12) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactValue(v, secretKeys, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (BLOCKED_KEYS.has(k)) continue;
      out[k] = secretKeys.has(k) || SECRET_KEY_RE.test(k) ? (v === '' || v === null || v === undefined ? v : '••••••') : redactValue(v, secretKeys, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 4000) return `${value.slice(0, 4000)}…`;
  return value;
}

// ------------------------------------------------------------------ API shapes

export interface AppSummary {
  id: string;
  name: string;
  description: string;
  icon: string;
  folder: string;
  tags: string[];
  publishedVersion: number | null;
  hasDraftChanges: boolean;
  ownerId: string | null;
  ownerName: string | null;
  ownerTeamId: string | null;
  ownerTeamName: string | null;
  templateId: string | null;
  favorite: boolean;
  canEdit: boolean;
  launch: AppLaunchSettings | null;
  /** Optimistic concurrency token sent back with PUT. */
  revision: number;
  updatedAt: string;
  createdAt: string;
}

export interface AppDetail extends AppSummary {
  draft: AppDefinition;
  published: AppDefinition | null;
  access: AppAccess;
  lint: AppLintIssue[];
}

export interface AppVersionInfo {
  version: number;
  note: string;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
}

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled', 'failed'] as const;
export type AppApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export interface AppApprovalInfo {
  id: string;
  appId: string;
  appName: string;
  version: number;
  queryName: string;
  provider: string;
  providerLabel: string;
  requestedBy: { id: string | null; name: string };
  inputs: unknown;
  message: string;
  reason: string;
  status: AppApprovalStatus;
  approverIds: string[];
  minRole: Role | null;
  decidedBy: { id: string | null; name: string } | null;
  comment: string;
  decidedAt: string | null;
  expiresAt: string;
  createdAt: string;
  result: unknown;
  error: string | null;
  canDecide: boolean;
  context: Record<string, unknown> | null;
}

export interface AppRunContextInput {
  alertId?: number;
  incidentId?: string;
  /** On-call service id or name (`?service=` in the app URL). */
  service?: string;
  params?: Record<string, string>;
}

export interface AppRunResponse {
  status: 'ok' | 'error' | 'pending_approval';
  data?: unknown;
  error?: string;
  durationMs: number;
  approvalId?: string;
  truncated?: boolean;
  kind: ProviderKind;
  /** What the transform printed with console.log (shown in the editor). */
  logs?: string[];
}

export interface AppRunRecord {
  id: number;
  appId: string;
  appName: string;
  version: number;
  queryName: string;
  provider: string;
  providerLabel: string;
  kind: ProviderKind;
  userId: string | null;
  userName: string;
  status: string;
  inputs: unknown;
  error: string | null;
  durationMs: number;
  approvalId: string | null;
  /** Where the linked approval request stands now, on runs that were sent for approval. */
  approvalStatus: AppApprovalStatus | null;
  createdAt: string;
}

/** A stored connection an HTTP or Kubernetes query can use (secrets never leave the server). */
export interface AppConnectionInfo {
  id: string;
  name: string;
  kind: string;
  description: string;
  /** Registry it comes from: `workflows` for workflow connections, or a plugin id. */
  source: string;
}

export interface AppTemplateInfo {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  components: number;
  queries: number;
  providers: string[];
}

/** Portable app file (GET /apps/:id/export, POST /apps/import). */
export interface AppExport {
  opsvornApp: 1;
  name: string;
  description: string;
  icon: string;
  folder: string;
  tags: string[];
  definition: AppDefinition;
  /** Version exported (0 = the draft). */
  sourceVersion: number;
  exportedAt: string;
}

/** An app offered on an alert or incident page ("Open in app"). */
export interface AppLauncher {
  id: string;
  name: string;
  icon: string;
  description: string;
  /** Opsvorn path that opens the app with the alert or incident as its context. */
  url: string;
}

export interface AppUsageTotals {
  views: number;
  queryRuns: number;
  queryErrors: number;
  actionRuns: number;
  actionErrors: number;
  users: number;
}

export interface AppAnalytics {
  days: Array<AppUsageTotals & { day: string }>;
  apps: Array<AppUsageTotals & { appId: string; name: string; lastUsed: string | null }>;
  users: Array<{ userId: string; name: string; views: number; runs: number }>;
  totals: AppUsageTotals;
}
