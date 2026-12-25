// Notebooks: investigation documents that mix Markdown with live telemetry cells. The model, API
// types and pure helpers (time ranges, the Markdown parser, outlines and version diffs) shared by
// the server (api/notebooks.ts, notebooks/*) and the web UI (@shared/notebooks).
//
// Conventions: times in cells and snapshots are epoch milliseconds; API timestamps are ISO strings.
import type { ApmSpan } from './apm';
import {
  DATA_WIDGET_TYPES,
  defaultWidgetOptions,
  GRID_COLUMNS,
  relativeRangeMs,
  WIDGET_META,
  type TemplateVariable,
  type Widget,
  type WidgetOptionsMap,
} from './dashboards';
import type { ChangeEvent, ChangeEventKind } from './insights';
import type { LogEntry } from './logs';
import type { QueryResponse } from './query';

// ---------------------------------------------------------------- cells

export const CELL_TYPES = [
  'markdown',
  'timeseries',
  'query_value',
  'toplist',
  'table',
  'log_stream',
  'trace_list',
  'event_stream',
  'monitor_summary',
  'slo',
  'alert_list',
  'alert',
  'incident',
  'image',
] as const;
export type CellType = (typeof CELL_TYPES)[number];

/** Cells drawn by a dashboard widget renderer; their options are the widget's options. */
export const WIDGET_CELL_TYPES = ['timeseries', 'query_value', 'toplist', 'table', 'log_stream', 'monitor_summary', 'slo', 'alert_list'] as const;
export type WidgetCellType = (typeof WIDGET_CELL_TYPES)[number];
export const isWidgetCellType = (t: CellType): t is WidgetCellType => (WIDGET_CELL_TYPES as readonly string[]).includes(t);

/** Cells whose data comes from telemetry queries (metrics, logs, spans and formulas). */
export type DataCellType = (typeof DATA_WIDGET_TYPES)[number];
export const isDataCellType = (t: CellType): t is DataCellType => (DATA_WIDGET_TYPES as readonly string[]).includes(t);

/** Cells without data: they render the same live and in a snapshot. */
export const STATIC_CELL_TYPES = ['markdown', 'image'] as const;
export const isStaticCellType = (t: CellType) => t === 'markdown' || t === 'image';

export const TRACE_SORTS = ['time', 'duration'] as const;
export const CELL_SIZES = ['s', 'm', 'l'] as const;
export type CellSize = (typeof CELL_SIZES)[number];
/** Body height in CSS pixels of a chart-like cell. */
export const CELL_HEIGHT_PX: Record<CellSize, number> = { s: 180, m: 280, l: 420 };

export interface MarkdownCellOptions {
  text: string;
}

export interface TraceListOptions {
  /** Span search ("service:checkout status:error"); empty matches every span. */
  query: string;
  sort: (typeof TRACE_SORTS)[number];
  limit: number;
  /** Only service entry spans (one per request). */
  entryOnly: boolean;
}

export interface EventStreamOptions {
  /** Free text; key:value terms filter on service, env, version, kind, source, author, host or a tag. */
  query: string;
  /** Empty means every kind. */
  kinds: ChangeEventKind[];
  limit: number;
}

export interface AlertCellOptions {
  alertId: number;
}

export interface IncidentCellOptions {
  /** Incident uuid. */
  incidentId: string;
}

export interface ImageCellOptions {
  /** An https URL, a same-site path or a data URI (PNG, JPEG, GIF or WebP) up to NOTEBOOK_LIMITS.imageBytes. */
  src: string;
  alt: string;
  caption: string;
}

export interface CellOptionsMap extends Pick<WidgetOptionsMap, WidgetCellType> {
  markdown: MarkdownCellOptions;
  trace_list: TraceListOptions;
  event_stream: EventStreamOptions;
  alert: AlertCellOptions;
  incident: IncidentCellOptions;
  image: ImageCellOptions;
}

/** A relative range ending now ("1h", "7d") or a fixed window. */
export type NotebookTime = { preset: string } | { from: number; to: number };

export interface CellSnapshot {
  takenAt: string;
  /** Who took it (their name at the time); null for reports and other automatic snapshots. */
  takenBy: string | null;
  /** The window the data covers. */
  from: number;
  to: number;
  data: CellData;
}

/** A moment highlighted on a cell's charts (an alert firing, a deploy). */
export interface CellMark {
  at: number;
  label: string;
}

export interface CellOf<T extends CellType> {
  /** Unique within the notebook (letters, digits, "_" and "-"). */
  id: string;
  type: T;
  /** Empty uses an automatic title (or none for Markdown and images). */
  title: string;
  options: CellOptionsMap[T];
  /** Overrides the notebook's time range for this cell. */
  time?: NotebookTime;
  /** Chart height. */
  size?: CellSize;
  /** Frozen results: the cell shows these instead of live data. */
  snapshot?: CellSnapshot;
  marks?: CellMark[];
}

export type Cell = { [T in CellType]: CellOf<T> }[CellType];
export type WidgetCell = { [T in WidgetCellType]: CellOf<T> }[WidgetCellType];

export const isWidgetCell = (c: Cell): c is WidgetCell => isWidgetCellType(c.type);

export const CELL_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const NOTEBOOK_LIMITS = {
  title: 200,
  tags: 20,
  tag: 60,
  cells: 200,
  cellTitle: 200,
  markdown: 50_000,
  variables: 20,
  /** Length of an image data URI (about 1.5 MB of base64). */
  imageBytes: 2_000_000,
  imageUrl: 2000,
  imageText: 500,
  traceLimit: 200,
  eventLimit: 200,
  comment: 5000,
  mentions: 20,
  /** Versions kept per notebook (older ones are pruned). */
  versions: 200,
  /** Stored size of a notebook's history: past this, the oldest versions go (the newest 10 always stay). */
  historyBytes: 100_000_000,
  /** Serialized size of one cell's snapshot. */
  snapshotBytes: 2_000_000,
  /** Serialized size of a whole notebook. */
  notebookBytes: 20_000_000,
  reportRecipients: 20,
} as const;

/** Saves by the same person within this window update one version instead of adding another. */
export const VERSION_COALESCE_MS = 5 * 60_000;

export interface CellMeta {
  label: string;
  description: string;
  /** Slash-menu section. */
  group: 'Text' | 'Graphs' | 'Telemetry' | 'Reliability' | 'Media';
  /** Extra words the slash menu matches. */
  keywords: string[];
}

export const CELL_META: Record<CellType, CellMeta> = {
  markdown: { label: 'Text', description: 'Markdown: headings build the outline', group: 'Text', keywords: ['markdown', 'heading', 'note', 'paragraph', 'list'] },
  timeseries: { label: 'Timeseries', description: 'Metrics, logs or spans over time', group: 'Graphs', keywords: ['graph', 'chart', 'line', 'metric'] },
  query_value: { label: 'Query value', description: 'One big number', group: 'Graphs', keywords: ['number', 'value', 'stat', 'kpi'] },
  toplist: { label: 'Top list', description: 'Ranked bars, one per group', group: 'Graphs', keywords: ['top', 'rank', 'bar'] },
  table: { label: 'Table', description: 'One row per group, one column per query', group: 'Graphs', keywords: ['grid', 'columns'] },
  log_stream: { label: 'Log stream', description: 'Log lines matching a search', group: 'Telemetry', keywords: ['logs', 'errors', 'lines'] },
  trace_list: { label: 'Trace list', description: 'Spans matching a search, newest or slowest', group: 'Telemetry', keywords: ['traces', 'spans', 'apm', 'latency', 'slow'] },
  event_stream: { label: 'Event stream', description: 'Deploys, config changes and other events', group: 'Telemetry', keywords: ['events', 'deploys', 'deployments', 'changes', 'flags'] },
  monitor_summary: { label: 'Monitor status', description: 'Monitors by status with uptime', group: 'Reliability', keywords: ['monitors', 'uptime', 'checks', 'status'] },
  slo: { label: 'SLO', description: 'Attainment, error budget and burn rate', group: 'Reliability', keywords: ['slo', 'budget', 'burn', 'objective'] },
  alert_list: { label: 'Alert list', description: 'Open, triggered or acknowledged alerts', group: 'Reliability', keywords: ['alerts', 'pages'] },
  alert: { label: 'Alert summary', description: 'One alert with its activity log', group: 'Reliability', keywords: ['alert', 'page', 'trigger'] },
  incident: { label: 'Incident summary', description: 'One incident: state, impact and updates', group: 'Reliability', keywords: ['incident', 'outage', 'sev'] },
  image: { label: 'Image', description: 'An uploaded screenshot or diagram', group: 'Media', keywords: ['image', 'picture', 'screenshot', 'upload', 'diagram'] },
};

export function defaultCellOptions<T extends CellType>(type: T): CellOptionsMap[T] {
  if (isWidgetCellType(type)) return defaultWidgetOptions(type) as unknown as CellOptionsMap[T];
  const own: Omit<CellOptionsMap, WidgetCellType> = {
    markdown: { text: '' },
    trace_list: { query: '', sort: 'time', limit: 25, entryOnly: true },
    event_stream: { query: '', kinds: [], limit: 25 },
    alert: { alertId: 0 },
    incident: { incidentId: '' },
    image: { src: '', alt: '', caption: '' },
  };
  return own[type as Exclude<CellType, WidgetCellType>] as CellOptionsMap[T];
}

/** A short random cell id. */
export function newCellId(): string {
  let id = '';
  while (id.length < 10) id += Math.random().toString(36).slice(2);
  return id.slice(0, 10);
}

export function newCell<T extends CellType>(type: T, patch: Partial<Omit<CellOf<T>, 'type'>> = {}): CellOf<T> {
  return { id: newCellId(), type, title: '', options: defaultCellOptions(type), ...patch };
}

/** The dashboard widget a widget cell is drawn as (full width, default height). */
export function cellToWidget(cell: WidgetCell): Widget {
  return { id: cell.id, type: cell.type, title: cell.title, layout: { x: 0, y: 0, w: GRID_COLUMNS, h: WIDGET_META[cell.type].defH }, options: cell.options } as Widget;
}

/** The cell for a dashboard widget (notes become Markdown cells); keeps the cell's other fields. */
export function widgetToCell(w: Widget, keep?: Pick<Cell, 'time' | 'size' | 'marks'>): Cell {
  const extra = { ...(keep?.time ? { time: keep.time } : {}), ...(keep?.size ? { size: keep.size } : {}), ...(keep?.marks?.length ? { marks: keep.marks } : {}) };
  if (w.type === 'note') return { id: w.id, type: 'markdown', title: w.title, options: { text: w.options.text }, ...extra };
  return { id: w.id, type: w.type, title: w.title, options: w.options, ...extra } as Cell;
}

/** "Spans p95 @duration service:checkout by resource": a readable name for a query. */
export function describeCellQuery(q: { source: string; query: string; groupBy?: string[]; measure?: { agg: string; field?: string } }): string {
  if (q.source === 'metrics') return q.query.trim() || 'Metric query';
  const what = q.source === 'logs' ? 'Logs' : q.source === 'events' ? 'Events' : 'Spans';
  const m = q.measure ?? { agg: 'count' };
  const agg = m.agg === 'count' ? 'count' : m.agg === 'error_rate' ? 'error rate' : `${m.agg === 'cardinality' ? 'unique' : m.agg} ${m.field ?? ''}`.trim();
  const filter = q.query.trim() ? ` ${q.query.trim()}` : '';
  const by = q.groupBy?.length ? ` by ${q.groupBy.join(', ')}` : '';
  return `${what} ${agg}${filter}${by}`;
}

/** The title a cell shows when it has none ("" for Markdown and images). */
export function autoCellTitle(cell: Cell): string {
  switch (cell.type) {
    case 'markdown':
    case 'image':
      return '';
    case 'timeseries':
    case 'query_value':
    case 'toplist':
    case 'table': {
      const qs = cell.options.queries;
      const q = qs.find((x) => x.query.trim() || x.source !== 'metrics') ?? qs[0];
      return q ? describeCellQuery(q) : CELL_META[cell.type].label;
    }
    case 'log_stream':
      return cell.options.query.trim() ? `Logs · ${cell.options.query.trim()}` : 'Latest logs';
    case 'trace_list': {
      const what = cell.options.sort === 'duration' ? 'Slowest traces' : 'Latest traces';
      return cell.options.query.trim() ? `${what} · ${cell.options.query.trim()}` : what;
    }
    case 'event_stream':
      return cell.options.query.trim() ? `Events · ${cell.options.query.trim()}` : 'Recent events';
    case 'monitor_summary':
      return cell.options.query?.trim() ? `Monitors · ${cell.options.query.trim()}` : 'Monitors';
    case 'slo':
      return 'SLO';
    case 'alert_list':
      return `${cell.options.status[0]!.toUpperCase()}${cell.options.status.slice(1)} alerts`;
    case 'alert':
      return cell.options.alertId ? `Alert #${cell.options.alertId}` : 'Alert';
    case 'incident':
      return 'Incident';
  }
}

// ---------------------------------------------------------------- cell data

export interface NotebookMonitor {
  id: string;
  name: string;
  type: string;
  status: string;
  tags: string[];
  lastLatencyMs: number | null;
  /** Share of checks up in the cell's window, percent. */
  uptime: number | null;
  statusChangedAt: string | null;
}

export interface NotebookSloStatus {
  sli: number | null;
  good: number;
  total: number;
  budgetRemaining: number | null;
  burnRate1h: number | null;
  burnRate5m: number | null;
  burnRate6h: number | null;
}

export interface NotebookSlo {
  id: string;
  name: string;
  target: number;
  windowDays: number;
  pageBurnRate: number;
  status: NotebookSloStatus;
}

export interface NotebookAlertBrief {
  id: number;
  summary: string;
  severity: string;
  status: 'triggered' | 'acknowledged' | 'resolved';
  source: string;
  serviceId: string;
  serviceName: string | null;
  monitorId: string | null;
  monitorName: string | null;
  createdAt: string;
}

export interface NotebookAlert extends NotebookAlertBrief {
  details: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  dedupCount: number;
  logs: Array<{ event: string; message: string; user: string | null; at: string }>;
}

export interface NotebookIncident {
  id: string;
  key: string;
  title: string;
  severity: string;
  state: string;
  status: string;
  summary: string;
  rootCause: string;
  customerImpact: boolean;
  commander: string | null;
  services: Array<{ id: string; name: string }>;
  declaredAt: string;
  detectedAt: string | null;
  resolvedAt: string | null;
  impactStartedAt: string | null;
  impactEndedAt: string | null;
  /** Newest first. */
  updates: Array<{ status: string; message: string; at: string }>;
  /** Notes and key changes, oldest first. */
  timeline: Array<{ type: string; body: string; author: string | null; at: string }>;
}

/** What a cell shows: resolved live, or frozen in a snapshot. */
export type CellData =
  | { kind: 'query'; response: QueryResponse }
  | { kind: 'logs'; logs: LogEntry[] }
  | { kind: 'spans'; spans: ApmSpan[] }
  | { kind: 'events'; events: ChangeEvent[] }
  | { kind: 'monitors'; monitors: NotebookMonitor[]; total: number }
  | { kind: 'slo'; slo: NotebookSlo }
  | { kind: 'alerts'; alerts: NotebookAlertBrief[]; total: number }
  | { kind: 'alert'; alert: NotebookAlert }
  | { kind: 'incident'; incident: NotebookIncident }
  /** The cell can't run yet (no metric picked, nothing selected). */
  | { kind: 'pending'; message: string }
  /** Telemetry for the cell isn't available on this server (feature disabled). */
  | { kind: 'unavailable'; message: string }
  | { kind: 'missing'; message: string }
  | { kind: 'error'; message: string }
  /** Markdown and images. */
  | { kind: 'none' };

export interface CellRenderRequest {
  cell: Cell;
  /** The notebook's time range, used unless the cell overrides it. */
  time: NotebookTime;
  variables?: TemplateVariable[];
  /** Selected variable values; missing ones use the variable's default. */
  values?: Record<string, string>;
  /** Rendered width in CSS pixels (picks the step). */
  width?: number;
}

export interface CellRenderResponse {
  from: number;
  to: number;
  data: CellData;
}

// ---------------------------------------------------------------- notebooks

export interface NotebookUser {
  id: string;
  name: string;
}

export interface NotebookInput {
  title: string;
  tags: string[];
  time: NotebookTime;
  variables: TemplateVariable[];
  cells: Cell[];
}

export interface NotebookLinks {
  service: { id: string; name: string } | null;
  alert: { id: number; summary: string } | null;
  incident: { id: string; key: string; title: string } | null;
}

export interface Notebook extends NotebookInput {
  id: string;
  owner: NotebookUser | null;
  isTemplate: boolean;
  /** Shown in the template gallery. */
  description: string;
  links: NotebookLinks;
  version: number;
  favorite: boolean;
  /** Unresolved comment threads per cell id ("" for notebook-level threads). */
  openComments: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  updatedBy: NotebookUser | null;
}

export interface NotebookSummary {
  id: string;
  title: string;
  description: string;
  tags: string[];
  owner: NotebookUser | null;
  isTemplate: boolean;
  links: NotebookLinks;
  cellCount: number;
  snapshotCount: number;
  version: number;
  favorite: boolean;
  /** When the caller last opened it. */
  viewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NotebookSaveResult {
  notebook: Notebook;
}

export const BUILTIN_TEMPLATES = ['postmortem', 'investigation', 'weekly_service_review', 'capacity_review'] as const;
export type BuiltinTemplate = (typeof BUILTIN_TEMPLATES)[number];

export const BUILTIN_TEMPLATE_META: Record<BuiltinTemplate, { name: string; description: string; needsService: boolean }> = {
  postmortem: {
    name: 'Postmortem',
    description: 'Summary, impact, timeline, root cause, graphs frozen from the incident window and action items',
    needsService: false,
  },
  investigation: {
    name: 'Investigation',
    description: 'Hypotheses next to live error rates, latency, error logs, slow traces and recent changes',
    needsService: true,
  },
  weekly_service_review: {
    name: 'Weekly service review',
    description: 'A week of traffic, errors, latency, SLOs, alerts and deploys for one service',
    needsService: true,
  },
  capacity_review: {
    name: 'Capacity review',
    description: 'CPU, memory and disk headroom by host with growth over the month',
    needsService: false,
  },
};

export interface NotebookTemplateInfo {
  /** A built-in template name, or the uuid of a notebook saved as a template. */
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  needsService: boolean;
  cellCount: number;
  owner: NotebookUser | null;
  updatedAt: string | null;
}

export interface NotebookVersionSummary {
  version: number;
  author: NotebookUser | null;
  createdAt: string;
  /** What changed, in a few words ("2 cells changed, title"). */
  summary: string;
  cellCount: number;
}

export interface NotebookVersion extends NotebookVersionSummary {
  content: NotebookInput;
}

export interface NotebookComment {
  id: string;
  /** The cell commented on; null for the notebook itself. */
  cellId: string | null;
  /** The thread's first comment; null for a thread starter. */
  parentId: string | null;
  body: string;
  mentions: NotebookUser[];
  author: NotebookUser | null;
  createdAt: string;
  updatedAt: string;
  /** Thread starters only. */
  resolvedAt: string | null;
  resolvedBy: NotebookUser | null;
}

export interface NotebookMention {
  commentId: string;
  notebookId: string;
  notebookTitle: string;
  cellId: string | null;
  body: string;
  author: NotebookUser | null;
  createdAt: string;
}

export const SHARE_EXPIRIES = ['1h', '1d', '7d', '30d', '90d'] as const;
export type ShareExpiry = (typeof SHARE_EXPIRIES)[number];

export interface NotebookShare {
  id: string;
  createdBy: NotebookUser | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** The link shows the data as it was when the link was made instead of live data. */
  frozen: boolean;
  views: number;
  lastViewedAt: string | null;
}

export interface NotebookShareCreated extends NotebookShare {
  /** The read-only link; only returned when the share is created. */
  url: string;
}

export interface NotebookReport {
  enabled: boolean;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  hour: number;
  timezone: string;
  /** Email addresses. */
  recipients: string[];
  /** Notification channels that get a link to a fresh read-only snapshot. */
  channelIds: string[];
  lastSentAt: string | null;
  lastError: string | null;
  nextRunAt: string | null;
}

export interface NotebookReportInput {
  enabled: boolean;
  weekday: number;
  hour: number;
  timezone: string;
  recipients: string[];
  channelIds: string[];
}

// ---------------------------------------------------------------- live collaboration

export interface PresenceUser {
  /** One browser tab. */
  sessionId: string;
  userId: string;
  name: string;
  /** The cell the person is looking at or editing. */
  cellId: string | null;
  since: number;
}

export interface CellLock {
  cellId: string;
  sessionId: string;
  userId: string;
  name: string;
  expiresAt: number;
}

export type NotebookLiveEvent =
  | { type: 'presence'; users: PresenceUser[]; locks: CellLock[] }
  | { type: 'saved'; version: number; updatedAt: string; by: NotebookUser | null; sessionId: string | null }
  | { type: 'comments'; cellId: string | null }
  | { type: 'deleted' };

/** Heartbeats keep presence and locks alive; both expire after this long without one. */
export const PRESENCE_TTL_MS = 45_000;
export const LOCK_TTL_MS = 60_000;
export const HEARTBEAT_MS = 15_000;

// ---------------------------------------------------------------- time

export const DEFAULT_NOTEBOOK_TIME: NotebookTime = { preset: '1h' };

export const isFixedTime = (t: NotebookTime): t is { from: number; to: number } => 'from' in t;

/** The window a time range covers right now. */
export function resolveNotebookTime(t: NotebookTime, now = Date.now()): { from: number; to: number } {
  if (isFixedTime(t)) return { from: t.from, to: t.to };
  const ms = relativeRangeMs(t.preset) ?? 3_600_000;
  return { from: now - ms, to: now };
}

/** The window a cell covers: its own override, else the notebook's range. */
export function cellWindow(cell: Pick<Cell, 'time'>, notebook: NotebookTime, now = Date.now()) {
  return resolveNotebookTime(cell.time ?? notebook, now);
}

/** A fixed window around a moment (an alert firing), rounded to the minute. */
export function windowAround(at: number, beforeMs: number, afterMs: number, now = Date.now()): { from: number; to: number } {
  const from = Math.floor((at - beforeMs) / 60_000) * 60_000;
  const to = Math.min(now, Math.ceil((at + afterMs) / 60_000) * 60_000);
  return { from, to: Math.max(to, from + 60_000) };
}

// ---------------------------------------------------------------- markdown

export type MdInline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: MdInline[] }
  | { t: 'em'; c: MdInline[] }
  | { t: 'del'; c: MdInline[] }
  | { t: 'link'; href: string; c: MdInline[] }
  | { t: 'image'; src: string; alt: string }
  | { t: 'br' };

export type MdCallout = 'note' | 'tip' | 'important' | 'warning' | 'caution';
export type MdAlign = 'left' | 'center' | 'right' | null;

export type MdBlock =
  | { t: 'heading'; level: number; text: string }
  | { t: 'paragraph'; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; ordered: boolean; start: number; items: MdListItem[] }
  | { t: 'quote'; blocks: MdBlock[]; callout: MdCallout | null }
  | { t: 'table'; align: MdAlign[]; head: string[]; rows: string[][] }
  | { t: 'rule' };

export interface MdListItem {
  /** Task list items: [ ] or [x]. */
  checked: boolean | null;
  blocks: MdBlock[];
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>[ ]?(.*)$/;
const ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TABLE_DELIM_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const CALLOUT_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*$/i;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '`') {
      code = !code;
      cur += ch;
    } else if (ch === '|' && !code) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function startsBlock(line: string, next: string | undefined): boolean {
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || RULE_RE.test(line) || QUOTE_RE.test(line)) return true;
  const item = ITEM_RE.exec(line);
  // An ordered list only interrupts a paragraph when it starts at 1, and an empty item never does.
  if (item && item[4]?.trim() && (/^[-*+]$/.test(item[2]!) || /^1[.)]$/.test(item[2]!))) return true;
  return line.includes('|') && next !== undefined && TABLE_DELIM_RE.test(next) && next.includes('-');
}

const indentOf = (line: string) => {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
};

/** Removes up to `n` columns of leading whitespace. */
function dedent(line: string, n: number): string {
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < n) {
    if (line[i] === ' ') cols++;
    else if (line[i] === '\t') cols += 4 - (cols % 4);
    else break;
    i++;
  }
  return line.slice(i);
}

function parseLines(lines: string[], depth: number): MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const close = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push({ t: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ t: 'heading', level: heading[1]!.length, text: (heading[2] ?? '').trim() });
      i++;
      continue;
    }

    if (RULE_RE.test(line)) {
      blocks.push({ t: 'rule' });
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim()) {
        const q = QUOTE_RE.exec(lines[i]!);
        if (q) body.push(q[1]!);
        else if (body.length && !startsBlock(lines[i]!, lines[i + 1])) body.push(lines[i]!);
        else break;
        i++;
      }
      const callout = body.length ? CALLOUT_RE.exec(body[0]!.trim()) : null;
      blocks.push({
        t: 'quote',
        callout: callout ? (callout[1]!.toLowerCase() as MdCallout) : null,
        blocks: depth > 8 ? [{ t: 'paragraph', text: body.join('\n') }] : parseLines(callout ? body.slice(1) : body, depth + 1),
      });
      continue;
    }

    const first = ITEM_RE.exec(line);
    if (first) {
      const ordered = !/^[-*+]$/.test(first[2]!);
      const bulletChar = ordered ? first[2]!.slice(-1) : first[2]!;
      const items: MdListItem[] = [];
      let start = ordered ? Number.parseInt(first[2]!, 10) : 1;
      if (!Number.isFinite(start)) start = 1;
      while (i < lines.length) {
        const m = ITEM_RE.exec(lines[i]!);
        if (!m) break;
        const isOrdered = !/^[-*+]$/.test(m[2]!);
        if (isOrdered !== ordered || (isOrdered ? m[2]!.slice(-1) : m[2]!) !== bulletChar) break;
        const contentIndent = m[1]!.length + m[2]!.length + Math.min(4, Math.max(1, (m[3] ?? ' ').length));
        const body: string[] = [m[4] ?? ''];
        i++;
        while (i < lines.length) {
          const l = lines[i]!;
          if (!l.trim()) {
            // A blank line continues the item only when indented content follows.
            let j = i + 1;
            while (j < lines.length && !lines[j]!.trim()) j++;
            if (j < lines.length && indentOf(lines[j]!) >= contentIndent) {
              for (; i < j; i++) body.push('');
              continue;
            }
            break;
          }
          if (indentOf(l) >= contentIndent) body.push(dedent(l, contentIndent));
          else if (!ITEM_RE.test(l) && !startsBlock(l, lines[i + 1]) && body[body.length - 1]?.trim()) body.push(l.trim());
          else break;
          i++;
        }
        let checked: boolean | null = null;
        const task = TASK_RE.exec(body[0]!);
        if (task) {
          checked = task[1] !== ' ';
          body[0] = body[0]!.slice(task[0].length);
        }
        items.push({ checked, blocks: depth > 8 ? [{ t: 'paragraph', text: body.join('\n') }] : parseLines(body, depth + 1) });
        // A blank line between items keeps the list going.
        let j = i;
        while (j < lines.length && !lines[j]!.trim()) j++;
        if (j > i && j < lines.length && ITEM_RE.test(lines[j]!)) i = j;
      }
      blocks.push({ t: 'list', ordered, start, items });
      continue;
    }

    const next = lines[i + 1];
    if (line.includes('|') && next !== undefined && TABLE_DELIM_RE.test(next) && next.includes('-')) {
      const head = splitRow(line);
      const align = splitRow(next).map((d): MdAlign => {
        const l = d.startsWith(':');
        const r = d.endsWith(':');
        return l && r ? 'center' : r ? 'right' : l ? 'left' : null;
      });
      if (align.length === head.length) {
        i += 2;
        const body: string[][] = [];
        while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
          const cells = splitRow(lines[i]!);
          body.push(head.map((_, k) => cells[k] ?? ''));
          i++;
        }
        blocks.push({ t: 'table', align, head, rows: body });
        continue;
      }
    }

    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!, lines[i + 1])) para.push(lines[i++]!.trim());
    blocks.push({ t: 'paragraph', text: para.join('\n') });
  }
  return blocks;
}

/** Parses Markdown (CommonMark basics plus GitHub tables, task lists, strikethrough and callouts). */
export function parseMarkdown(text: string): MdBlock[] {
  return parseLines(text.replace(/\r\n?/g, '\n').split('\n'), 0);
}

const IMAGE_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/;

/** A link or image target that is safe to render, or null (javascript:, protocol-relative …). */
export function safeUrl(raw: string, kind: 'link' | 'image' = 'link'): string | null {
  const url = raw.trim();
  if (!url) return null;
  if (kind === 'image' && IMAGE_DATA_RE.test(url)) return url;
  if (url.startsWith('#')) return kind === 'link' ? url : null;
  if (url.startsWith('/')) return url.startsWith('//') || url.startsWith('/\\') ? null : url;
  if (/^https?:\/\/[^\s]+$/i.test(url)) return url;
  if (kind === 'link' && /^mailto:[^\s]+$/i.test(url)) return url;
  return null;
}

const PUNCT_RE = /[!-/:-@[-`{-~]/;
const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Index of the `]` closing the bracket opened at `open`, or -1. */
function closingBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') i++;
    else if (ch === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > 0) i = end;
    } else if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) return i;
  }
  return -1;
}

/** Parses `(url "title")` at `at`; returns the url and the index after `)`. */
function linkTarget(s: string, at: number): { url: string; end: number } | null {
  if (s[at] !== '(') return null;
  let i = at + 1;
  let depth = 1;
  let url = '';
  if (s[i] === '<') {
    const close = s.indexOf('>', i);
    if (close < 0) return null;
    url = s.slice(i + 1, close);
    i = close + 1;
  } else {
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === '\\' && i + 1 < s.length) {
        url += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === '(') depth++;
      if (ch === ')' && --depth === 0) break;
      if (/\s/.test(ch)) break;
      url += ch;
      i++;
    }
  }
  while (s[i] === ' ') i++;
  if (s[i] === '"' || s[i] === "'") {
    const close = s.indexOf(s[i]!, i + 1);
    if (close < 0) return null;
    i = close + 1;
    while (s[i] === ' ') i++;
  }
  if (s[i] !== ')') return null;
  return { url, end: i + 1 };
}

/** Finds the closing delimiter for emphasis opened at `from` (not escaped, not inside code). */
function closingDelim(s: string, from: number, delim: string): number {
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`') {
      const run = /^`+/.exec(s.slice(i))![0];
      const end = s.indexOf(run, i + run.length);
      if (end > 0) i = end + run.length - 1;
      continue;
    }
    if (s.startsWith(delim, i) && i > from && !/\s/.test(s[i - 1]!)) {
      if (delim.length === 1 && s[i + 1] === delim) {
        i++;
        continue;
      }
      if (delim[0] === '_' && isWordChar(s[i + delim.length])) continue;
      return i;
    }
  }
  return -1;
}

/** Parses inline Markdown: code, emphasis, strikethrough, links, images, autolinks and line breaks. */
export function parseInline(s: string, depth = 0): MdInline[] {
  const out: MdInline[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', v: text });
    text = '';
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '\n') {
        flush();
        out.push({ t: 'br' });
        i += 2;
        continue;
      }
      if (PUNCT_RE.test(s[i + 1]!)) {
        text += s[i + 1];
        i += 2;
        continue;
      }
    }
    if (ch === '\n') {
      text = text.replace(/ +$/, '');
      flush();
      out.push({ t: 'br' });
      i++;
      continue;
    }
    if (ch === '`') {
      const run = /^`+/.exec(s.slice(i))![0];
      const end = s.indexOf(run, i + run.length);
      if (end > 0) {
        flush();
        let code = s.slice(i + run.length, end).replace(/\n/g, ' ');
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
        out.push({ t: 'code', v: code });
        i = end + run.length;
        continue;
      }
      text += run;
      i += run.length;
      continue;
    }
    if (depth < 6 && (ch === '[' || (ch === '!' && s[i + 1] === '['))) {
      const open = ch === '!' ? i + 1 : i;
      const close = closingBracket(s, open);
      const target = close > 0 ? linkTarget(s, close + 1) : null;
      if (target) {
        const label = s.slice(open + 1, close);
        flush();
        if (ch === '!') {
          const src = safeUrl(target.url, 'image');
          if (src) out.push({ t: 'image', src, alt: label });
          else out.push({ t: 'text', v: label });
        } else {
          const href = safeUrl(target.url, 'link');
          const children = parseInline(label, depth + 1);
          if (href) out.push({ t: 'link', href, c: children });
          else out.push(...children);
        }
        i = target.end;
        continue;
      }
    }
    if (depth < 6 && (ch === '*' || ch === '_' || ch === '~')) {
      const double = s[i + 1] === ch;
      if (ch === '~' && !double) {
        text += ch;
        i++;
        continue;
      }
      const delim = double ? ch + ch : ch;
      const leftOk = !/\s/.test(s[i + delim.length] ?? ' ') && !(ch === '_' && isWordChar(s[i - 1]));
      const end = leftOk ? closingDelim(s, i + delim.length, delim) : -1;
      if (end > 0) {
        flush();
        const inner = parseInline(s.slice(i + delim.length, end), depth + 1);
        out.push(ch === '~' ? { t: 'del', c: inner } : double ? { t: 'strong', c: inner } : { t: 'em', c: inner });
        i = end + delim.length;
        continue;
      }
      text += delim;
      i += delim.length;
      continue;
    }
    if ((ch === 'h' || ch === 'H') && !isWordChar(s[i - 1]) && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      const m = /^https?:\/\/[^\s<>"]+/i.exec(s.slice(i))!;
      let url = m[0];
      // Trailing punctuation ends a sentence rather than the URL (keep balanced parentheses).
      while (/[.,:;!?'"]$/.test(url) || (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))) url = url.slice(0, -1);
      flush();
      out.push({ t: 'link', href: url, c: [{ t: 'text', v: url }] });
      i += url.length;
      continue;
    }
    text += ch;
    i++;
  }
  flush();
  return out;
}

/** Plain text of inline Markdown (headings in the outline, exports, search). */
export function inlineText(s: string): string {
  const walk = (nodes: MdInline[]): string =>
    nodes
      .map((n) => {
        switch (n.t) {
          case 'text':
          case 'code':
            return n.v;
          case 'br':
            return ' ';
          case 'image':
            return n.alt;
          default:
            return walk(n.c);
        }
      })
      .join('');
  return walk(parseInline(s)).replace(/\s+/g, ' ').trim();
}

/** A URL fragment for a heading ("Root cause" → "root-cause"). */
export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/[\s-]+/g, '-')
      .slice(0, 80) || 'section'
  );
}

export interface OutlineEntry {
  cellId: string;
  /** Unique within the notebook; used as the heading's anchor. */
  id: string;
  level: number;
  text: string;
  /** Position of the heading among its cell's top-level headings. */
  index: number;
}

/**
 * The notebook's table of contents: top-level headings of Markdown cells, in order, with unique
 * anchors. Titled non-Markdown cells appear as entries one level below the closest heading.
 */
export function notebookOutline(cells: Array<Pick<Cell, 'id' | 'type' | 'title' | 'options'>>, opts: { includeCells?: boolean } = {}): OutlineEntry[] {
  const used = new Map<string, number>();
  const unique = (base: string) => {
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
  const out: OutlineEntry[] = [];
  let level = 1;
  for (const cell of cells) {
    if (cell.type === 'markdown') {
      let index = 0;
      for (const b of parseMarkdown((cell.options as MarkdownCellOptions).text)) {
        if (b.t !== 'heading') continue;
        const text = inlineText(b.text);
        out.push({ cellId: cell.id, id: unique(slugify(text)), level: b.level, text, index: index++ });
        level = b.level;
      }
    } else if (opts.includeCells && cell.title.trim()) {
      out.push({ cellId: cell.id, id: unique(`cell-${cell.id}`), level: Math.min(6, level + 1), text: cell.title.trim(), index: -1 });
    }
  }
  return out;
}

// ---------------------------------------------------------------- mentions

/** Display-name mentions ("@Grace Hopper") of the given users that appear in a comment. */
export function mentionedUsers<U extends { id: string; name: string }>(body: string, users: U[]): U[] {
  const hits: U[] = [];
  for (const u of [...users].sort((a, b) => b.name.length - a.name.length)) {
    const name = u.name.trim();
    if (!name) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu');
    if (re.test(body)) hits.push(u);
  }
  return hits;
}

// ---------------------------------------------------------------- versions and diffs

export interface LineChange {
  op: '=' | '+' | '-';
  line: string;
}

/** A line diff (longest common subsequence); falls back to remove-all/add-all for huge inputs. */
export function lineDiff(before: string, after: string): LineChange[] {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head = a.slice(0, start).map((line): LineChange => ({ op: '=', line }));
  const tail = a.slice(endA).map((line): LineChange => ({ op: '=', line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > 4_000_000) {
    return [...head, ...midA.map((line): LineChange => ({ op: '-', line })), ...midB.map((line): LineChange => ({ op: '+', line })), ...tail];
  }
  const n = midA.length;
  const m = midB.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const mid: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      mid.push({ op: '=', line: midA[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) mid.push({ op: '-', line: midA[i++]! });
    else mid.push({ op: '+', line: midB[j++]! });
  }
  while (i < n) mid.push({ op: '-', line: midA[i++]! });
  while (j < m) mid.push({ op: '+', line: midB[j++]! });
  return [...head, ...mid, ...tail];
}

export type CellChange =
  | { kind: 'same'; cell: Cell; index: number }
  | { kind: 'added'; cell: Cell; index: number }
  | { kind: 'removed'; cell: Cell; index: number }
  /** `fields`: title, type, options, time, size, snapshot. `text` is set for Markdown edits. */
  | { kind: 'changed'; before: Cell; after: Cell; index: number; fields: string[]; moved: boolean; text?: LineChange[] }
  | { kind: 'moved'; cell: Cell; index: number; from: number };

export interface NotebookDiff {
  title: { before: string; after: string } | null;
  tags: { added: string[]; removed: string[] } | null;
  time: { before: NotebookTime; after: NotebookTime } | null;
  variables: boolean;
  /** The cells of `after` in order, with removed cells at their old positions. */
  cells: CellChange[];
  counts: { added: number; removed: number; changed: number; moved: number };
}

/** Canonical JSON: key order is ignored (jsonb columns return keys in a different order than they were saved). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : stable(x))).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** Indexes (into `ids`) of a longest increasing subsequence of `positions`. */
function lisIndexes(positions: number[]): Set<number> {
  const tails: number[] = [];
  const prev: number[] = new Array(positions.length).fill(-1);
  for (let i = 0; i < positions.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (positions[tails[mid]!]! < positions[i]!) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const keep = new Set<number>();
  let k = tails.length ? tails[tails.length - 1]! : -1;
  while (k >= 0) {
    keep.add(k);
    k = prev[k]!;
  }
  return keep;
}

/** What changed between two versions of a notebook, cell by cell (cells match by id). */
export function diffNotebooks(before: NotebookInput, after: NotebookInput): NotebookDiff {
  const oldIndex = new Map(before.cells.map((c, i) => [c.id, i]));
  const newIds = new Set(after.cells.map((c) => c.id));
  const common = after.cells.filter((c) => oldIndex.has(c.id));
  const inOrder = lisIndexes(common.map((c) => oldIndex.get(c.id)!));
  const movedIds = new Set(common.filter((_, i) => !inOrder.has(i)).map((c) => c.id));

  const changes: CellChange[] = [];
  const counts = { added: 0, removed: 0, changed: 0, moved: 0 };
  const removedAt = new Map<number, Cell[]>();
  // Removed cells are shown after the surviving cell that preceded them.
  let anchor = -1;
  before.cells.forEach((c) => {
    if (newIds.has(c.id)) anchor = after.cells.findIndex((x) => x.id === c.id);
    else {
      const list = removedAt.get(anchor) ?? [];
      list.push(c);
      removedAt.set(anchor, list);
    }
  });
  const pushRemoved = (at: number) => {
    for (const cell of removedAt.get(at) ?? []) {
      changes.push({ kind: 'removed', cell, index: oldIndex.get(cell.id)! });
      counts.removed++;
    }
  };
  pushRemoved(-1);
  after.cells.forEach((cell, index) => {
    const oi = oldIndex.get(cell.id);
    if (oi === undefined) {
      changes.push({ kind: 'added', cell, index });
      counts.added++;
    } else {
      const old = before.cells[oi]!;
      const fields = (['type', 'title', 'options', 'time', 'size', 'snapshot', 'marks'] as const).filter((f) => stable(old[f]) !== stable(cell[f]));
      const moved = movedIds.has(cell.id);
      if (fields.length) {
        const text = old.type === 'markdown' && cell.type === 'markdown' && fields.includes('options') ? lineDiff(old.options.text, cell.options.text) : undefined;
        changes.push({ kind: 'changed', before: old, after: cell, index, fields, moved, ...(text ? { text } : {}) });
        counts.changed++;
        if (moved) counts.moved++;
      } else if (moved) {
        changes.push({ kind: 'moved', cell, index, from: oi });
        counts.moved++;
      } else changes.push({ kind: 'same', cell, index });
    }
    pushRemoved(index);
  });

  const added = after.tags.filter((t) => !before.tags.includes(t));
  const removed = before.tags.filter((t) => !after.tags.includes(t));
  return {
    title: before.title !== after.title ? { before: before.title, after: after.title } : null,
    tags: added.length || removed.length ? { added, removed } : null,
    time: stable(before.time) !== stable(after.time) ? { before: before.time, after: after.time } : null,
    variables: stable(before.variables) !== stable(after.variables),
    cells: changes,
    counts,
  };
}

/** A few words on what a diff changed ("Added 2 cells, edited the title"). */
export function describeDiff(d: NotebookDiff): string {
  const parts: string[] = [];
  const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
  if (d.counts.added) parts.push(`added ${n(d.counts.added, 'cell')}`);
  if (d.counts.removed) parts.push(`removed ${n(d.counts.removed, 'cell')}`);
  if (d.counts.changed) parts.push(`edited ${n(d.counts.changed, 'cell')}`);
  if (d.counts.moved && d.counts.moved > d.cells.filter((c) => c.kind === 'changed' && c.moved).length)
    parts.push(`moved ${n(d.counts.moved - d.cells.filter((c) => c.kind === 'changed' && c.moved).length, 'cell')}`);
  if (d.title) parts.push('renamed');
  if (d.tags) parts.push('changed tags');
  if (d.time) parts.push('changed the time range');
  if (d.variables) parts.push('changed variables');
  if (!parts.length) return 'No changes';
  const s = parts.join(', ');
  return s[0]!.toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------- export

export interface NotebookExport {
  /** Format marker for imports. */
  opsvorn: 'notebook';
  version: 1;
  exportedAt: string;
  notebook: NotebookInput & { description?: string };
}
