// Dashboard sharing, shared by the API and the web UI: version history and its diff, shared links
// (public, password, invite-only) and embeds, scheduled reports and graph snapshots.
import {
  ALL_VALUES,
  flattenWidgets,
  relativeRangeMs,
  storedWidgets,
  type DashboardInput,
  type TemplateVariable,
  type Widget,
  type WidgetLayout,
  type WidgetType,
} from './dashboards';

export const SHARE_LIMITS = {
  linksPerDashboard: 50,
  name: 120,
  title: 200,
  invitees: 200,
  origins: 20,
  allowedValues: 50,
  passwordMin: 8,
  passwordMax: 200,
  /** Viewers of an invite-only link stay signed in this long. */
  accessDays: 7,
  /** One-time email codes and magic links work this long. */
  codeMinutes: 15,
  viewLogDays: 90,
  reportRecipients: 50,
  reportChannels: 10,
  snapshotDays: 30,
  versionsKept: 100,
  versionDays: 90,
  deletedDays: 30,
} as const;

// ---------------------------------------------------------------- versions

export const VERSION_KINDS = ['created', 'baseline', 'edit', 'restore', 'external'] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

export interface VersionAuthor {
  id: string | null;
  name: string;
}

export interface DashboardVersionSummary {
  version: number;
  kind: VersionKind;
  savedAt: string;
  author: VersionAuthor | null;
  /** What changed against the version before, e.g. "3 widgets changed, 1 variable added". */
  summary: string;
  widgetCount: number;
  /** The dashboard looks exactly like this version right now. */
  current: boolean;
}

export interface DashboardVersion extends DashboardVersionSummary {
  dashboardId: string;
  content: DashboardInput;
}

export interface FieldChange {
  /** Dotted path inside the widget or variable, e.g. `options.queries[a].query`. */
  path: string;
  /** Missing when the field was added. */
  before?: unknown;
  /** Missing when the field was removed. */
  after?: unknown;
}

/** `resized`: same place and group, new size; `moved`: any other layout change. */
export type ChangeKind = 'added' | 'removed' | 'changed' | 'moved' | 'resized';

export interface WidgetChange {
  id: string;
  type: string;
  title: string;
  change: ChangeKind;
  /** The container (group) widget holding this one, if any. */
  parentId: string | null;
  /** Grid position before and after, when it moved or was resized. */
  layout?: { before: WidgetLayout; after: WidgetLayout };
  fields: FieldChange[];
}

export interface VariableChange {
  name: string;
  change: Exclude<ChangeKind, 'moved' | 'resized'>;
  fields: FieldChange[];
}

export interface DashboardDiff {
  /** Title, description, tags and default range. */
  meta: FieldChange[];
  variables: VariableChange[];
  widgets: WidgetChange[];
  summary: string;
  unchanged: boolean;
}

export interface VersionDiffResponse {
  /** The earlier version, or null for the first version (compared with an empty dashboard). */
  from: DashboardVersionSummary | null;
  /** The later version, or null for the dashboard as it is now. */
  to: DashboardVersionSummary | null;
  diff: DashboardDiff;
}

/** An empty dashboard, the "before" of a first version. */
export const EMPTY_DASHBOARD: DashboardInput = { title: '', description: '', tags: [], defaultRange: '1h', variables: [], widgets: [] };

export interface DeletedDashboard {
  id: string;
  title: string;
  deletedAt: string;
  deletedBy: VersionAuthor | null;
  /** When the versions are purged for good. */
  purgeAt: string;
  versions: number;
  widgetCount: number;
}

/** The parts of a dashboard a version keeps. */
export function contentOf(d: DashboardInput): DashboardInput {
  return { title: d.title, description: d.description, tags: d.tags, defaultRange: d.defaultRange, variables: d.variables, widgets: storedWidgets(d.widgets) };
}

/** JSON with object keys sorted, so equal content always gives the same text (and hash). */
export function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(',')}}`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keyOf = (v: unknown): string | null => (isObj(v) ? (typeof v.id === 'string' ? v.id : typeof v.name === 'string' ? v.name : null) : null);

/**
 * Field-level differences between two JSON values. Objects recurse by key; arrays of objects with an
 * `id` or `name` match by it (`queries[a].query`), other arrays compare as a whole.
 */
export function diffValues(before: unknown, after: unknown, path = '', out: FieldChange[] = [], limit = 100): FieldChange[] {
  if (out.length >= limit || stableJson(before) === stableJson(after)) return out;
  const at = (k: string) => (path ? `${path}.${k}` : k);
  if (isObj(before) && isObj(after)) {
    for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
      if (!(k in after) || after[k] === undefined) {
        if (before[k] !== undefined) out.push({ path: at(k), before: before[k] });
      } else if (!(k in before) || before[k] === undefined) out.push({ path: at(k), after: after[k] });
      else diffValues(before[k], after[k], at(k), out, limit);
      if (out.length >= limit) break;
    }
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const keyed = [...before, ...after].every((v) => keyOf(v) !== null);
    if (keyed && before.length + after.length > 0) {
      const b = new Map(before.map((v) => [keyOf(v)!, v]));
      const a = new Map(after.map((v) => [keyOf(v)!, v]));
      if (b.size === before.length && a.size === after.length) {
        for (const k of [...new Set([...b.keys(), ...a.keys()])]) {
          const p = `${path}[${k}]`;
          if (!a.has(k)) out.push({ path: p, before: b.get(k) });
          else if (!b.has(k)) out.push({ path: p, after: a.get(k) });
          else diffValues(b.get(k), a.get(k), p, out, limit);
          if (out.length >= limit) break;
        }
        const order = (m: Map<string, unknown>, other: Map<string, unknown>) => [...m.keys()].filter((k) => other.has(k)).join('\u0000');
        if (out.length < limit && order(b, a) !== order(a, b)) out.push({ path: `${path} (order)`, before: [...b.keys()], after: [...a.keys()] });
        return out;
      }
    }
  }
  out.push({ path: path || '(value)', before, after });
  return out;
}

interface Placed {
  widget: Widget;
  parentId: string | null;
}

function placedWidgets(widgets: Widget[]): Map<string, Placed> {
  const out = new Map<string, Placed>();
  const walk = (list: Widget[], parentId: string | null, depth: number) => {
    for (const w of list) {
      if (!out.has(w.id)) out.set(w.id, { widget: w, parentId });
      const children = (w.options as { widgets?: unknown } | null)?.widgets;
      if (Array.isArray(children) && depth < 4) walk(children as Widget[], w.id, depth + 1);
    }
  };
  walk(widgets, null, 0);
  return out;
}

/** A widget without its position and children (those are reported separately). */
function widgetBody(w: Widget): Record<string, unknown> {
  const options = isObj(w.options) ? { ...w.options } : {};
  delete (options as Record<string, unknown>).widgets;
  return { type: w.type, title: w.title, options };
}

const sameLayout = (a: WidgetLayout, b: WidgetLayout) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What changed between two versions of a dashboard. */
export function diffDashboards(from: DashboardInput, to: DashboardInput): DashboardDiff {
  const [before, after] = [contentOf(from), contentOf(to)];
  const meta: FieldChange[] = [];
  for (const k of ['title', 'description', 'tags', 'defaultRange'] as const) {
    if (stableJson(before[k]) !== stableJson(after[k])) meta.push({ path: k, before: before[k], after: after[k] });
  }

  const variables: VariableChange[] = [];
  const bv = new Map(before.variables.map((v) => [v.name, v]));
  const av = new Map(after.variables.map((v) => [v.name, v]));
  for (const [name, v] of av) {
    const old = bv.get(name);
    if (!old) variables.push({ name, change: 'added', fields: diffValues({}, v) });
    else {
      const fields = diffValues(old, v);
      if (fields.length) variables.push({ name, change: 'changed', fields });
    }
  }
  for (const [name, v] of bv) if (!av.has(name)) variables.push({ name, change: 'removed', fields: diffValues(v, {}) });

  const widgets: WidgetChange[] = [];
  const bw = placedWidgets(before.widgets);
  const aw = placedWidgets(after.widgets);
  for (const [id, { widget, parentId }] of aw) {
    const old = bw.get(id);
    const base = { id, type: widget.type, title: widget.title, parentId };
    if (!old) {
      widgets.push({ ...base, change: 'added', fields: [] });
      continue;
    }
    const fields = diffValues(widgetBody(old.widget), widgetBody(widget));
    const a = old.widget.layout;
    const b = widget.layout;
    const moved = !sameLayout(a, b) || old.parentId !== parentId;
    const layout = moved ? { before: a, after: b } : undefined;
    if (fields.length) widgets.push({ ...base, change: 'changed', fields, ...(layout ? { layout } : {}) });
    else if (moved) widgets.push({ ...base, change: old.parentId === parentId && a.x === b.x && a.y === b.y ? 'resized' : 'moved', fields: [], layout });
  }
  for (const [id, { widget, parentId }] of bw) {
    if (!aw.has(id)) widgets.push({ id, type: widget.type, title: widget.title, parentId, change: 'removed', fields: [] });
  }

  const diff: DashboardDiff = { meta, variables, widgets, summary: '', unchanged: false };
  diff.summary = diffSummary(diff);
  diff.unchanged = !meta.length && !variables.length && !widgets.length;
  return diff;
}

/** "Title changed, 3 widgets changed, 1 variable added" (or "No changes"). */
export function diffSummary(d: Pick<DashboardDiff, 'meta' | 'variables' | 'widgets'>): string {
  const parts: string[] = [];
  const labels: Record<string, string> = { title: 'title', description: 'description', tags: 'tags', defaultRange: 'default time range' };
  const metaNames = d.meta.map((m) => labels[m.path] ?? m.path);
  if (metaNames.length) parts.push(`${metaNames.join(' and ')} changed`);
  for (const c of ['added', 'removed', 'changed', 'moved', 'resized'] as const) {
    const n = d.widgets.filter((w) => w.change === c).length;
    if (n) parts.push(`${plural(n, 'widget')} ${c}`);
  }
  for (const c of ['added', 'removed', 'changed'] as const) {
    const n = d.variables.filter((v) => v.change === c).length;
    if (n) parts.push(`${plural(n, 'variable')} ${c}`);
  }
  if (!parts.length) return 'No changes';
  const text = parts.join(', ');
  return text[0]!.toUpperCase() + text.slice(1);
}

// ---------------------------------------------------------------- shared links

export const SHARE_MODES = ['public', 'password', 'invite'] as const;
export type ShareMode = (typeof SHARE_MODES)[number];
export const SHARE_KINDS = ['link', 'embed'] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];
export type ShareTheme = 'dark' | 'light';
export const SHARE_STATUSES = ['active', 'expired', 'revoked', 'disabled'] as const;
export type ShareStatus = (typeof SHARE_STATUSES)[number];

export const SHARE_MODE_LABELS: Record<ShareMode, string> = { public: 'Anyone with the link', password: 'Password', invite: 'Invited people' };

/** Relative ranges a shared link can lock to or offer. */
export const SHARE_RANGE_PRESETS = ['15m', '1h', '4h', '12h', '1d', '2d', '7d', '30d'];
/** Auto-refresh choices in seconds (0 = off). */
export const SHARE_REFRESH_CHOICES = [0, 30, 60, 300, 900];
/** Kinds left out of new links: log lines can carry personal data. */
export const SHARE_KINDS_OFF_BY_DEFAULT: readonly string[] = ['log_stream'];

export interface ShareRange {
  /** `locked`: always `value`; `selectable`: the viewer picks any range up to `maxSpan` within the last `maxLookback`. */
  mode: 'locked' | 'selectable';
  /** The locked range, or the default of a selectable one (a relative key such as "4h"). */
  value: string;
  maxSpan: string;
  maxLookback: string;
}

export interface ShareVariableRule {
  name: string;
  /** `locked`: always `values[0]`; `allowed`: the viewer picks one of `values` (the first is the default). */
  mode: 'locked' | 'allowed';
  values: string[];
}

export interface ShareOptions {
  range: ShareRange;
  /** Rules by variable; a variable without one is locked to the dashboard default. */
  variables: ShareVariableRule[];
  /** Widget kinds removed from the shared dashboard (log streams by default: log lines can carry personal data). */
  hiddenKinds: string[];
  refreshSec: number;
  theme: ShareTheme;
  /** Shown instead of the dashboard title (empty: the dashboard title). */
  title: string;
  /** Embeds: sites allowed to show the link in an iframe (`https://wiki.example.com`, `https://*.example.com`); empty: any site. */
  allowedOrigins: string[];
}

export interface ShareLink {
  id: string;
  dashboardId: string;
  /** Null when the dashboard was deleted. */
  dashboard: { id: string; title: string } | null;
  kind: ShareKind;
  name: string;
  mode: ShareMode;
  /** Invite-only: email addresses and `@domain` entries. */
  invitees: string[];
  options: ShareOptions;
  /** The first characters of the token (the token itself is only shown once). */
  tokenPrefix: string;
  createdBy: VersionAuthor | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastViewedAt: string | null;
  views: number;
  status: ShareStatus;
}

/** A link right after it was created or rotated: the only time its token is known. */
export interface ShareLinkSecret {
  link: ShareLink;
  token: string;
  url: string;
}

export interface ShareView {
  at: string;
  /** A salted hash of the viewer's IP address. */
  visitor: string;
  agent: string;
  email: string | null;
}

export interface ShareViewStats {
  total: number;
  last7d: number;
  visitors: number;
  views: ShareView[];
}

export interface SharingPolicy {
  /** Links that work for anyone with the URL. Off: existing public links stop working too. */
  publicLinks: boolean;
  /** Links that other sites may show in an iframe. */
  embeds: boolean;
  /** Longest expiry in days for new links (0: no limit, links may never expire). */
  maxExpiryDays: number;
}

export const DEFAULT_SHARING_POLICY: SharingPolicy = { publicLinks: true, embeds: true, maxExpiryDays: 0 };

/** Default options of a new link to `d`. */
export function defaultShareOptions(d: Pick<DashboardInput, 'defaultRange' | 'variables'>): ShareOptions {
  const span = relativeRangeMs(d.defaultRange) ?? 3_600_000;
  return {
    range: { mode: 'locked', value: d.defaultRange, maxSpan: span > 7 * 86_400_000 ? d.defaultRange : '7d', maxLookback: '30d' },
    variables: d.variables.map((v) => ({ name: v.name, mode: 'locked', values: [v.default || ALL_VALUES] })),
    hiddenKinds: [...SHARE_KINDS_OFF_BY_DEFAULT],
    refreshSec: 60,
    theme: 'dark',
    title: '',
    allowedOrigins: [],
  };
}

/** The value of a variable on a shared link: the viewer's pick when the link allows it, else the locked or default value. */
export function sharedVariableValue(v: Pick<TemplateVariable, 'name' | 'default'>, rules: ShareVariableRule[], requested: string | undefined): string {
  const rule = rules.find((r) => r.name === v.name);
  if (!rule || !rule.values.length) return v.default || ALL_VALUES;
  if (rule.mode === 'allowed' && requested !== undefined && rule.values.includes(requested)) return requested;
  return rule.values[0]!;
}

/** Whether an origin such as `https://wiki.example.com` (or `https://*.example.com`) is valid for `frame-ancestors`. */
export function normalizeOrigin(raw: string): string | null {
  const text = raw.trim().replace(/\/+$/, '');
  const m = /^(https?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d{1,5}))?$/i.exec(text);
  if (!m) return null;
  if (m[4] && Number(m[4]) > 65535) return null;
  return `${m[1]!.toLowerCase()}://${m[2] ?? ''}${m[3]!.toLowerCase()}${m[4] ? `:${m[4]}` : ''}`;
}

/** Whether `origin` (scheme://host[:port]) matches one of the allowed origins, wildcards included. */
export function originAllowed(origin: string, allowed: string[]): boolean {
  const o = normalizeOrigin(origin);
  if (!o) return false;
  return allowed.some((a) => {
    if (a === o) return true;
    const m = /^(https?):\/\/\*\.(.+)$/.exec(a);
    if (!m) return false;
    const [scheme, rest] = [m[1]!, m[2]!];
    return o.startsWith(`${scheme}://`) && o.slice(scheme.length + 3).endsWith(`.${rest}`);
  });
}

/** An iframe snippet for an embed URL. */
export function embedSnippet(url: string, opts: { title: string; height?: number; theme?: ShareTheme }): string {
  const src = `${url}${url.includes('?') ? '&' : '?'}embed=1${opts.theme === 'light' ? '&theme=light' : ''}`;
  const title = opts.title.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);
  return `<iframe src="${src}" title="${title}" width="100%" height="${opts.height ?? 640}" style="border:0;border-radius:8px" loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
}

// ---------------------------------------------------------------- public pages

export interface PublicVariable {
  name: string;
  /** The values a viewer may pick (one value: locked). */
  values: string[];
  default: string;
}

export interface PublicDashboard {
  title: string;
  description: string;
  updatedAt: string;
  /** Widgets the link includes, with sensitive options removed and the grid compacted. */
  widgets: Widget[];
  variables: PublicVariable[];
}

export interface PublicShare {
  linkId: string;
  kind: ShareKind;
  mode: ShareMode;
  expiresAt: string | null;
  range: ShareRange;
  refreshSec: number;
  theme: ShareTheme;
  dashboard: PublicDashboard;
  /** The invited email the viewer signed in with. */
  viewer: string | null;
  /** Ranges the viewer can pick (empty: locked). */
  ranges: string[];
  /** Report and snapshot renders show this exact range instead of a relative one. */
  fixedRange: { from: number; to: number } | null;
}

/** Why a shared link does not open. */
export type PublicShareState = 'not_found' | 'expired' | 'revoked' | 'disabled' | 'password' | 'invite';

export interface PublicShareError {
  error: string;
  state: PublicShareState;
  /** The link's theme, so the sign-in and error screens match it. */
  theme?: ShareTheme;
}

/**
 * `GET /share/api/d/:token`: the dashboard (200), a sign-in screen (200 with `ok: false` and state
 * `password` or `invite`), or why it does not open (403, 404, 410 or 429).
 */
export type PublicShareResponse = ({ ok: true } & PublicShare) | ({ ok: false } & PublicShareError);

/**
 * Body of the widget data endpoints. The server rebuilds the request from the saved widget with the
 * allowed variable values and the clamped range: the client's queries are only used to tell which
 * saved widget (inside a group) is asking.
 */
export interface PublicWidgetBody<R> {
  request: R;
  values: Record<string, string>;
}

export interface PublicAccessGranted {
  ok: true;
  /** Send it back as the `x-opsvorn-share-access` header where cookies are blocked (embeds). */
  access: string;
  email?: string;
}

export interface PublicMonitorSnapshot {
  type: 'monitor_summary';
  counts: Record<string, number>;
  /** The first 200 matching monitors, worst status first. */
  monitors: Array<{ name: string; type: string; status: string; latencyMs: number | null }>;
  total: number;
  display: 'counts' | 'list' | 'both';
}

export interface PublicSloSnapshot {
  type: 'slo';
  name: string | null;
  target: number | null;
  sli: number | null;
  budgetRemaining: number | null;
  burnRate1h: number | null;
  burnRate6h: number | null;
  window: string | null;
  status: 'ok' | 'warning' | 'breached' | 'no_data' | 'missing';
}

export interface PublicAlertSnapshot {
  type: 'alert_list';
  status: string;
  alerts: Array<{ title: string; severity: string; status: string; startedAt: string; service: string | null; monitor: string | null }>;
  total: number;
}

export type PublicStatusSnapshot = PublicMonitorSnapshot | PublicSloSnapshot | PublicAlertSnapshot;

/** Ranges a viewer may pick on a selectable link: presets up to the maximum span, plus the default. */
export function selectableRanges(range: ShareRange): string[] {
  if (range.mode === 'locked') return [];
  const max = relativeRangeMs(range.maxSpan) ?? 0;
  const out = SHARE_RANGE_PRESETS.filter((p) => (relativeRangeMs(p) ?? Infinity) <= max);
  if (!out.includes(range.value) && relativeRangeMs(range.value) !== null) out.push(range.value);
  return out.sort((a, b) => relativeRangeMs(a)! - relativeRangeMs(b)!);
}

// ---------------------------------------------------------------- reports and snapshots

export const REPORT_FREQUENCIES = ['daily', 'weekly', 'monthly', 'cron'] as const;
export type ReportFrequency = (typeof REPORT_FREQUENCIES)[number];
export const REPORT_FORMATS = ['auto', 'pdf', 'png', 'svg'] as const;
/** `auto`: a PDF and a PNG when a browser is available, else SVG charts in the email. */
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export interface ReportSchedule {
  frequency: ReportFrequency;
  hour: number;
  minute: number;
  /** Weekly: 0 = Sunday. */
  weekday: number;
  /** Monthly: 1-31 (a short month uses its last day). */
  monthday: number;
  /** Cron: five fields, in the report's time zone. */
  cron: string;
  timezone: string;
}

export interface ReportChannelResult {
  channelId: string;
  name: string;
  ok: boolean;
  error?: string;
}

export type DeliveryStatus = 'ok' | 'partial' | 'failed';

export interface ReportDelivery {
  id: string;
  reportId: string;
  at: string;
  trigger: 'schedule' | 'manual';
  status: DeliveryStatus;
  renderer: 'browser' | 'svg';
  emailed: number;
  channels: ReportChannelResult[];
  attachments: string[];
  error: string | null;
  durationMs: number;
  /** A public 30-day image of the dashboard as sent. */
  imageUrl: string | null;
}

export interface DashboardReport {
  id: string;
  dashboardId: string;
  dashboard: { id: string; title: string } | null;
  name: string;
  schedule: ReportSchedule;
  /** Relative range covered by each report, e.g. "7d". */
  range: string;
  variables: Record<string, string>;
  recipients: string[];
  channelIds: string[];
  format: ReportFormat;
  enabled: boolean;
  createdBy: VersionAuthor | null;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: DeliveryStatus | null;
  lastError: string | null;
  deliveries: number;
}

export interface GraphSnapshot {
  id: string;
  dashboardId: string;
  dashboardTitle: string;
  widgetId: string | null;
  title: string;
  format: 'svg' | 'png';
  url: string;
  from: number;
  to: number;
  createdAt: string;
  expiresAt: string;
  createdBy: VersionAuthor | null;
  channels: ReportChannelResult[];
}

const two = (n: number) => String(n).padStart(2, '0');

/** "Daily at 09:00 (Europe/Berlin)", "Mondays at 08:30 (UTC)", "Cron 0 9 * * 1-5 (UTC)". */
export function describeSchedule(s: ReportSchedule): string {
  const at = `${two(s.hour)}:${two(s.minute)}`;
  const tz = `(${s.timezone})`;
  if (s.frequency === 'daily') return `Daily at ${at} ${tz}`;
  if (s.frequency === 'weekly') return `${WEEKDAY_NAMES[s.weekday] ?? 'Monday'}s at ${at} ${tz}`;
  if (s.frequency === 'monthly') return `Monthly on day ${s.monthday} at ${at} ${tz}`;
  return `Cron ${s.cron} ${tz}`;
}

/** Widget kinds by label, for the link editor. */
export function widgetKindsOf(widgets: Widget[]): WidgetType[] {
  return [...new Set(flattenWidgets(widgets).map((w) => w.type))];
}
