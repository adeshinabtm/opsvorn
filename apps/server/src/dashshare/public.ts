// Public shared dashboards (`/share/d/:token`): what a link's viewers load and run. Only the saved
// dashboard's own widget definitions run, with the link's variable rules, range limits and hidden
// widget kinds applied on the server: the client's requests only say which saved widget is asking.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { UUID_RE } from '../api/helpers';
import { hasWidgetDataRunner, runWidgetData } from '../dashboards/widget-data';
import { alerts, dashboardShareCodes, dashboardShareLinks, monitors, services, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeSlo } from '../engine/slo';
import { randomToken, sha256, signToken, verifyPassword, verifyToken } from '../lib/crypto';
import { errorMessage, HttpError } from '../lib/util';
import { budgetPhrase } from '../shared/slo';
import {
  ALL_VALUES,
  applyQueryVariables,
  applyVariables,
  compactLayout,
  flattenWidgets,
  GRID_COLUMNS,
  groupHeight,
  isScalarWidget,
  isWorkspaceWidgetType,
  layoutsOverlap,
  MAX_WIDGET_NESTING,
  relativeRangeMs,
  widgetQuery,
  type Dashboard,
  type DataWidget,
  type VariableValues,
  type Widget,
  type WidgetLayout,
  type WidgetOf,
} from '../shared/dashboards';
import {
  defaultShareOptions,
  originAllowed,
  selectableRanges,
  SHARE_KINDS_OFF_BY_DEFAULT,
  sharedVariableValue,
  type PublicAccessGranted,
  type PublicAlertSnapshot,
  type PublicMonitorSnapshot,
  type PublicShare,
  type PublicShareState,
  type PublicSloSnapshot,
  type PublicStatusSnapshot,
  type PublicVariable,
  type ShareKind,
  type ShareMode,
  type ShareOptions,
  type ShareTheme,
} from '../shared/dashshare';
import type { LogEntry, LogSearchResponse } from '../shared/logs';
import type { NamedQuery, QueryFormula, QueryRequest, QueryResponse } from '../shared/query';
import { searchLogs } from '../telemetry/logs/query';
import { runQueryRequest } from '../telemetry/query';
import { getPolicy, isInvited, linkStatus, recordView, shareUrl, type LinkRow } from './links';
import { escapeHtml, sendMail, shareCodeEmail, smtpSettings } from './mail';
import { findDashboard } from './versions';

export const ACCESS_COOKIE = 'opsvorn_share';
export const ACCESS_HEADER = 'x-opsvorn-share-access';
const ACCESS_TTL_S = 7 * 86_400;
const CODE_TTL_MS = 15 * 60_000;
const CODE_MAX_ATTEMPTS = 10;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATUS_KINDS = new Set(['monitor_summary', 'slo', 'alert_list']);
export const MONITOR_ORDER = ['down', 'degraded', 'pending', 'maintenance', 'paused', 'up'];

/** A shared link problem the public page explains (`state`) rather than a plain error. */
export class ShareError extends HttpError {
  constructor(
    statusCode: number,
    message: string,
    readonly state?: PublicShareState,
    readonly theme?: ShareTheme,
  ) {
    super(statusCode, message);
  }
}

// ---------------------------------------------------------------- rate limits

export interface RateSpec {
  max: number;
  windowMs: number;
}

/** Per-instance fixed windows. Mutable so tests can lower them. */
export const PUBLIC_RATE_LIMITS: Record<'page' | 'widgetPerLink' | 'widgetPerIp' | 'password' | 'emailPerIp' | 'emailPerAddress' | 'code', RateSpec> = {
  /** Page and dashboard loads per IP. */
  page: { max: 120, windowMs: 60_000 },
  /** Widget data requests per link, all viewers together. */
  widgetPerLink: { max: 1200, windowMs: 60_000 },
  widgetPerIp: { max: 600, windowMs: 60_000 },
  /** Password attempts per link and IP. */
  password: { max: 10, windowMs: 15 * 60_000 },
  /** Sign-in emails per link and IP, and per link and address. */
  emailPerIp: { max: 5, windowMs: 15 * 60_000 },
  emailPerAddress: { max: 3, windowMs: 15 * 60_000 },
  /** Code attempts per link and IP. */
  code: { max: 20, windowMs: 15 * 60_000 },
};

class Limiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly spec: () => RateSpec) {}

  hit(key: string): void {
    const { max, windowMs } = this.spec();
    const now = Date.now();
    if (this.hits.size > 20_000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    const e = this.hits.get(key);
    if (!e || e.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    if (++e.count > max) throw new ShareError(429, `Too many requests: try again in ${Math.ceil((e.resetAt - now) / 1000)}s`);
  }
}

// ---------------------------------------------------------------- render tokens

/** Claims of a short-lived render token: a report or snapshot render of one dashboard and range. */
interface RenderClaims {
  r: 1;
  d: string;
  v: Record<string, string>;
  f: number;
  t: number;
  /** Only this widget, full width. */
  w?: string;
  th?: ShareTheme;
  /** Hidden widget kinds (default: log streams). */
  k?: string[];
  exp: number;
}

const renderSecret = (ctx: Ctx) => `${ctx.secret}:dashshare-render`;
const accessSecret = (ctx: Ctx) => `${ctx.secret}:dashshare-access`;

/**
 * A token opening `/share/d/<token>` as a read-only render of a dashboard over a fixed range, used
 * by the headless browser that renders reports and snapshots. It contains a dot, unlike link tokens.
 */
export function createRenderToken(
  ctx: Ctx,
  opts: { dashboardId: string; values: Record<string, string>; from: number; to: number; widgetId?: string; theme?: ShareTheme; hiddenKinds?: string[] },
  ttlSec = 600,
): string {
  return signToken(
    {
      r: 1,
      d: opts.dashboardId,
      v: opts.values,
      f: Math.round(opts.from),
      t: Math.round(opts.to),
      ...(opts.widgetId ? { w: opts.widgetId } : {}),
      ...(opts.theme ? { th: opts.theme } : {}),
      ...(opts.hiddenKinds ? { k: opts.hiddenKinds } : {}),
      exp: Math.floor(Date.now() / 1000) + ttlSec,
    },
    renderSecret(ctx),
  );
}

// ---------------------------------------------------------------- viewers

/** Who is looking at what: a link (with the viewer's access checked) or a render token. */
export interface Viewer {
  link: LinkRow | null;
  render: RenderClaims | null;
  dashboard: Dashboard;
  options: ShareOptions;
  kind: ShareKind;
  mode: ShareMode;
  /** The invited email the viewer signed in with. */
  email: string | null;
}

const notFoundShare = () => new ShareError(404, 'This link does not exist', 'not_found');

async function linkByToken(ctx: Ctx, token: string): Promise<LinkRow | null> {
  if (!TOKEN_RE.test(token)) return null;
  const [row] = await ctx.db.select().from(dashboardShareLinks).where(eq(dashboardShareLinks.tokenHash, sha256(token)));
  return row ?? null;
}

/** The active link of a token (any access mode), or why it does not open. */
async function activeLink(ctx: Ctx, token: string): Promise<LinkRow> {
  const link = await linkByToken(ctx, token);
  if (!link) throw notFoundShare();
  const policy = await getPolicy(ctx);
  const theme = link.options.theme;
  const status = linkStatus(link, policy);
  if (status === 'revoked') throw new ShareError(410, 'This link was revoked by its owner', 'revoked', theme);
  if (status === 'expired') throw new ShareError(410, 'This link has expired', 'expired', theme);
  if (status === 'disabled') {
    const why = link.mode === 'public' && !policy.publicLinks ? 'Public links are turned off on this Opsvorn server' : 'Embedding dashboards is turned off on this Opsvorn server';
    throw new ShareError(403, why, 'disabled', theme);
  }
  return link;
}

interface AccessClaims {
  l: string;
  e: number;
  m?: string;
  exp: number;
}

/** The viewer's access to a password or invite-only link (cookie or header), or a 401 saying how to get it. */
function accessOf(ctx: Ctx, req: FastifyRequest, link: LinkRow): { email: string | null } {
  if (link.mode === 'public') return { email: null };
  const header = req.headers[ACCESS_HEADER];
  const tokens = [typeof header === 'string' ? header : undefined, req.cookies?.[ACCESS_COOKIE]].filter((t): t is string => Boolean(t));
  for (const raw of tokens) {
    const c = verifyToken<AccessClaims>(raw, accessSecret(ctx));
    if (!c || c.l !== link.id || c.e !== link.accessEpoch) continue;
    if (link.mode === 'invite') {
      if (c.m && isInvited(link.invitees, c.m)) return { email: c.m };
      continue;
    }
    return { email: null };
  }
  if (link.mode === 'password') throw new ShareError(401, 'Enter the password to open this dashboard', 'password', link.options.theme);
  throw new ShareError(401, 'This dashboard is shared with invited people: sign in with your email', 'invite', link.options.theme);
}

/** Options of a render: the dashboard's defaults with variables and the range fixed by the token. */
function renderOptions(d: Dashboard, c: RenderClaims): ShareOptions {
  const base = defaultShareOptions(d);
  return {
    ...base,
    variables: d.variables.map((v) => ({ name: v.name, mode: 'locked', values: [c.v?.[v.name] || v.default || ALL_VALUES] })),
    hiddenKinds: c.k ?? [...SHARE_KINDS_OFF_BY_DEFAULT],
    refreshSec: 0,
    theme: c.th ?? 'dark',
  };
}

export async function resolveViewer(ctx: Ctx, req: FastifyRequest, token: string): Promise<Viewer> {
  if (token.includes('.')) {
    const c = verifyToken<RenderClaims>(token, renderSecret(ctx));
    if (!c || c.r !== 1 || typeof c.d !== 'string') throw new ShareError(404, 'This render link expired', 'expired');
    const d = await findDashboard(ctx, c.d);
    if (!d) throw new ShareError(404, 'This dashboard no longer exists', 'not_found');
    return { link: null, render: c, dashboard: d, options: renderOptions(d, c), kind: 'link', mode: 'public', email: null };
  }
  const link = await activeLink(ctx, token);
  const { email } = accessOf(ctx, req, link);
  const d = await findDashboard(ctx, link.dashboardId);
  if (!d) throw new ShareError(404, 'This dashboard no longer exists', 'not_found', link.options.theme);
  return { link, render: null, dashboard: d, options: link.options, kind: link.kind as ShareKind, mode: link.mode as ShareMode, email };
}

// ---------------------------------------------------------------- what a link shows

/** The widgets a viewer may see: hidden kinds removed at every level, and the gaps they leave closed. */
export function visibleWidgets(widgets: readonly Widget[], hidden: ReadonlySet<string>, depth = 0): Widget[] {
  const out: Widget[] = [];
  const holes: WidgetLayout[] = [];
  for (const w of widgets) {
    if (isWorkspaceWidgetType(w.type) || hidden.has(w.type)) {
      holes.push(w.layout);
      continue;
    }
    const children = (w.options as { widgets?: unknown } | null)?.widgets;
    if (Array.isArray(children)) {
      const kept = compactLayout(depth < MAX_WIDGET_NESTING ? visibleWidgets(children as Widget[], hidden, depth + 1) : []);
      out.push({ ...w, layout: { ...w.layout, h: groupHeight(kept) }, options: { ...w.options, widgets: kept } } as unknown as Widget);
    } else out.push(w);
  }
  return closeHoles(out, holes);
}

/**
 * Slides widgets left into the holes hidden widgets leave in their rows, so a hidden first widget
 * doesn't leave a blank start of the row. The grid compacts upwards afterwards.
 */
function closeHoles(widgets: Widget[], holes: WidgetLayout[]): Widget[] {
  if (!holes.length) return widgets;
  const pos = new Map(widgets.map((w) => [w.id, { ...w.layout }]));
  const sameRows = (a: WidgetLayout, b: WidgetLayout) => a.y < b.y + b.h && b.y < a.y + a.h;
  for (const w of [...widgets].sort((a, b) => a.layout.x - b.layout.x || a.layout.y - b.layout.y)) {
    const l = pos.get(w.id)!;
    const before = holes.filter((h) => h.x < l.x && sameRows(h, l));
    if (!before.length) continue;
    const floor = Math.min(...before.map((h) => h.x));
    const blocked = (x: number) => [...pos].some(([id, p]) => id !== w.id && layoutsOverlap({ ...l, x }, p));
    while (l.x > floor && !blocked(l.x - 1)) l.x--;
  }
  return widgets.map((w) => (pos.get(w.id)!.x === w.layout.x ? w : { ...w, layout: pos.get(w.id)! }));
}

function viewerTree(v: Viewer): Widget[] {
  const tree = visibleWidgets(v.dashboard.widgets, new Set(v.options.hiddenKinds));
  if (!v.render?.w) return tree;
  const one = flattenWidgets(tree).find((w) => w.id === v.render!.w);
  return one ? [{ ...one, layout: { x: 0, y: 0, w: GRID_COLUMNS, h: Math.max(4, one.layout.h) } } as Widget] : [];
}

/** A widget and everything inside it, if the viewer may see it. */
function subtreeOf(v: Viewer, id: string): Widget[] {
  const w = flattenWidgets(viewerTree(v)).find((x) => x.id === id);
  if (!w) throw new ShareError(404, 'This widget is not on the shared dashboard');
  return flattenWidgets([w]);
}

/** Status widgets read live app data: the public page gets their options without ids or filters. */
function stripStatus(w: Widget): Widget {
  if (w.type === 'monitor_summary') return { ...w, options: { display: w.options.display ?? 'both' } };
  if (w.type === 'slo') return { ...w, options: { sloId: '' } };
  if (w.type === 'alert_list') return { ...w, options: { status: w.options.status, limit: w.options.limit } };
  return w;
}

async function publicWidget(ctx: Ctx, w: Widget, depth: number): Promise<Widget> {
  if (STATUS_KINDS.has(w.type)) {
    if (depth === 0) return stripStatus(w);
    // Containers render their children with the signed-in widget bodies: show a snapshot note instead.
    const snap = await statusSnapshot(ctx, w).catch(() => null);
    return { id: w.id, type: 'note', title: w.title, layout: w.layout, options: { text: snap ? snapshotMarkdown(snap) : '_Not available on shared dashboards_', align: 'left', color: 'none' } };
  }
  const children = (w.options as { widgets?: unknown } | null)?.widgets;
  if (!Array.isArray(children)) return w;
  const kids: Widget[] = [];
  for (const c of children as Widget[]) kids.push(await publicWidget(ctx, c, depth + 1));
  return { ...w, options: { ...w.options, widgets: kids } } as unknown as Widget;
}

function publicVariables(v: Viewer): PublicVariable[] {
  return v.dashboard.variables.map((variable) => {
    const rule = v.options.variables.find((r) => r.name === variable.name);
    const def = sharedVariableValue(variable, v.options.variables, undefined);
    return { name: variable.name, values: rule?.mode === 'allowed' ? rule.values : [def], default: def };
  });
}

export async function publicShare(ctx: Ctx, v: Viewer): Promise<PublicShare> {
  const widgets: Widget[] = [];
  for (const w of viewerTree(v)) widgets.push(await publicWidget(ctx, w, 0));
  const d = v.dashboard;
  const range = v.render ? { mode: 'locked' as const, value: d.defaultRange, maxSpan: d.defaultRange, maxLookback: d.defaultRange } : v.options.range;
  return {
    linkId: v.link?.id ?? 'render',
    kind: v.kind,
    mode: v.mode,
    expiresAt: v.link?.expiresAt?.toISOString() ?? null,
    range,
    refreshSec: v.options.refreshSec,
    theme: v.options.theme,
    dashboard: {
      title: v.options.title || d.title,
      description: d.description,
      updatedAt: d.updatedAt,
      widgets: compactLayout(widgets),
      variables: publicVariables(v),
    },
    viewer: v.email,
    ranges: selectableRanges(range),
    fixedRange: v.render ? { from: v.render.f, to: v.render.t } : null,
  };
}

/** Variable values for the viewer's request: allowed picks are kept, everything else falls back to the link's value. */
export function viewerValues(v: Viewer, requested: Record<string, string>): VariableValues {
  const out: VariableValues = {};
  for (const variable of v.dashboard.variables) out[variable.name] = sharedVariableValue(variable, v.options.variables, requested[variable.name]);
  return out;
}

/** The requested range, kept within what the link shows (with a little slack for clock skew). */
export function clampRange(v: Viewer, from: number, to: number, now = Date.now()): { from: number; to: number } {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new ShareError(400, '"from" and "to" must be epoch milliseconds');
  if (v.render) {
    from = Math.max(from, v.render.f);
    to = Math.min(to, v.render.t);
  } else {
    const r = v.options.range;
    const value = relativeMs(r.value);
    const span = r.mode === 'locked' ? value : Math.max(value, relativeMs(r.maxSpan));
    const lookback = r.mode === 'locked' ? value : Math.max(span, relativeMs(r.maxLookback));
    const slack = (ms: number) => ms * 0.01 + 60_000;
    to = Math.min(to, now + 60_000);
    from = Math.max(from, to - span - slack(span), now - lookback - slack(lookback));
  }
  if (from >= to) throw new ShareError(400, 'This time range is outside what the link shows');
  return { from: Math.round(from), to: Math.round(to) };
}

const relativeMs = (key: string) => relativeRangeMs(key) ?? 3_600_000;

// ---------------------------------------------------------------- saved queries

/** The request a saved widget runs (as the web app builds it), or null when it has no complete queries. */
export function savedRequest(w: Widget, values: VariableValues): Pick<QueryRequest, 'queries' | 'formulas'> | null {
  const o = w.options as { queries?: unknown; formulas?: unknown } | null;
  if (!o || !Array.isArray(o.queries) || !o.queries.length) return null;
  const queries = o.queries as NamedQuery[];
  if (queries.some((q) => !q || typeof q.query !== 'string' || (q.source === 'metrics' && !q.query.trim()))) return null;
  const scalar = isScalarWidget(w);
  const formulas =
    scalar || !Array.isArray(o.formulas)
      ? []
      : (o.formulas as QueryFormula[])
          .filter((f) => typeof f?.formula === 'string' && f.formula.trim())
          .map((f) => ({ formula: f.formula.trim(), ...(f.alias?.trim() ? { alias: f.alias.trim() } : {}) }));
  return {
    queries: queries.map((q) => widgetQuery(w as DataWidget, applyQueryVariables(q, values))),
    ...(formulas.length ? { formulas } : {}),
  };
}

const querySig = (qs: unknown[]) =>
  qs
    .map((q) => {
      const o = asObject(q);
      return `${String(o.name)}|${String(o.source)}|${String(o.query)}`;
    })
    .sort()
    .join('\n');
const formulaSig = (fs: unknown) => (Array.isArray(fs) ? fs.map((f) => `${String(asObject(f).formula)}|${String(asObject(f).alias ?? '')}`).join('\n') : '');

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(asObject(v)).slice(0, 50)) if (typeof val === 'string' && val.length <= 500) out[k] = val;
  return out;
}

const clampInt = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

/** Runs the saved queries of the widget (inside `id`) whose queries the client asked for. */
export async function runSharedQuery(ctx: Ctx, v: Viewer, id: string, body: unknown): Promise<QueryResponse> {
  const b = asObject(body);
  const request = asObject(b.request);
  const asked = stringMap(b.values);
  const values = viewerValues(v, asked);
  const candidates = subtreeOf(v, id)
    .map((w) => ({ mine: savedRequest(w, asked), run: savedRequest(w, values) }))
    .filter((c): c is { mine: NonNullable<typeof c.mine>; run: NonNullable<typeof c.run> } => Boolean(c.mine && c.run));
  if (!candidates.length) throw new ShareError(400, 'This widget has no queries to run');
  const sig = querySig(Array.isArray(request.queries) ? request.queries : []);
  const same = candidates.filter((c) => querySig(c.mine.queries) === sig);
  const pick = same.find((c) => formulaSig(c.mine.formulas) === formulaSig(request.formulas)) ?? same[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!pick) throw new ShareError(409, 'This dashboard changed: reload the page');
  const range = clampRange(v, Number(request.from), Number(request.to));
  // The step follows from the range and point count (as in the web app): a client-picked step could
  // stretch the aligned range back past what the link shows.
  return runQueryRequest(ctx, { ...pick.run, ...range, maxPoints: clampInt(request.maxPoints, 300, 30, 1500) });
}

/** A log line with only what the widget shows: its configured columns, status, time and message. */
function publicLogEntry(e: LogEntry, columns: string[]): LogEntry {
  const attributes: Record<string, unknown> = {};
  for (const c of columns) {
    if (!c.startsWith('@')) continue;
    const p = c.slice(1);
    let val: unknown = Object.prototype.hasOwnProperty.call(e.attributes, p) ? e.attributes[p] : undefined;
    if (val === undefined) {
      val = e.attributes;
      for (const part of p.split('.')) val = val && typeof val === 'object' ? (val as Record<string, unknown>)[part] : undefined;
    }
    if (val !== undefined) attributes[p] = val;
  }
  const field = (k: 'service' | 'host' | 'source' | 'env') => (columns.includes(k) ? e[k] : null);
  return {
    id: e.id,
    timestamp: e.timestamp,
    status: e.status,
    service: field('service'),
    host: field('host'),
    source: field('source'),
    env: field('env'),
    message: e.message,
    attributes,
    tags: {},
    traceId: null,
    spanId: null,
    fingerprint: null,
  };
}

export async function runSharedLogs(ctx: Ctx, v: Viewer, id: string, body: unknown): Promise<LogSearchResponse> {
  const b = asObject(body);
  const request = asObject(b.request);
  const asked = stringMap(b.values);
  const streams = subtreeOf(v, id).filter((w): w is WidgetOf<'log_stream'> => w.type === 'log_stream');
  if (!streams.length) throw new ShareError(400, 'This widget does not show logs');
  const q = String(request.query ?? '');
  const pick = streams.find((w) => applyVariables(w.options.query, 'logs', asked) === q) ?? streams[0]!;
  const range = clampRange(v, Number(request.from), Number(request.to));
  const res = await searchLogs(ctx, {
    query: applyVariables(pick.options.query, 'logs', viewerValues(v, asked)),
    ...range,
    limit: clampInt(pick.options.limit, 50, 1, 200),
    sort: 'desc',
  });
  return { logs: res.logs.map((e) => publicLogEntry(e, pick.options.columns ?? [])), nextCursor: null };
}

/** Data of a widget type with a server-side runner, from its saved definition. */
export async function runSharedData(ctx: Ctx, v: Viewer, id: string, body: unknown): Promise<{ data: unknown }> {
  const b = asObject(body);
  const subtree = subtreeOf(v, id);
  const wid = typeof b.widgetId === 'string' ? b.widgetId : id;
  const w = subtree.find((x) => x.id === wid);
  if (!w) throw new ShareError(404, 'This widget is not on the shared dashboard');
  if (!hasWidgetDataRunner(w.type)) throw new ShareError(400, `Widget type "${w.type}" has no server-side data`);
  const range = clampRange(v, Number(b.from), Number(b.to));
  const data = await runWidgetData(ctx, { widget: w, ...range, values: viewerValues(v, stringMap(b.values)), shared: true });
  return { data };
}

// ---------------------------------------------------------------- status widgets

export async function statusSnapshot(ctx: Ctx, w: Widget): Promise<PublicStatusSnapshot> {
  if (w.type === 'monitor_summary') return monitorSnapshot(ctx, w);
  if (w.type === 'slo') return sloSnapshot(ctx, w);
  if (w.type === 'alert_list') return alertSnapshot(ctx, w);
  throw new ShareError(400, 'This widget has no status snapshot');
}

async function monitorSnapshot(ctx: Ctx, w: WidgetOf<'monitor_summary'>): Promise<PublicMonitorSnapshot> {
  const o = w.options;
  const rows = await ctx.db.select({ name: monitors.name, type: monitors.type, status: monitors.status, tags: monitors.tags, latencyMs: monitors.lastLatencyMs }).from(monitors);
  const q = o.query?.trim().toLowerCase();
  const rank = (s: string) => (MONITOR_ORDER.includes(s) ? MONITOR_ORDER.indexOf(s) : MONITOR_ORDER.length);
  const list = rows
    .filter(
      (m) =>
        (!q || m.name.toLowerCase().includes(q) || (m.tags ?? []).some((t) => t.toLowerCase().includes(q))) &&
        (!o.types?.length || o.types.includes(m.type)) &&
        (!o.statuses?.length || o.statuses.includes(m.status)),
    )
    .sort((a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name));
  const counts: Record<string, number> = {};
  for (const m of list) counts[m.status] = (counts[m.status] ?? 0) + 1;
  const display = o.display ?? 'both';
  return {
    type: 'monitor_summary',
    counts,
    monitors: display === 'counts' ? [] : list.slice(0, 200).map((m) => ({ name: m.name, type: m.type, status: m.status, latencyMs: m.latencyMs })),
    total: list.length,
    display,
  };
}

async function sloSnapshot(ctx: Ctx, w: WidgetOf<'slo'>): Promise<PublicSloSnapshot> {
  const missing: PublicSloSnapshot = { type: 'slo', name: null, target: null, sli: null, budgetRemaining: null, burnRate1h: null, burnRate6h: null, window: null, status: 'missing' };
  const id = w.options.sloId;
  if (!id || !UUID_RE.test(id)) return missing;
  const [row] = await ctx.db.select().from(slos).where(eq(slos.id, id));
  if (!row) return missing;
  const s = await computeSlo(ctx.db, row);
  const status: PublicSloSnapshot['status'] =
    s.sli === null ? 'no_data' : s.sli >= row.target ? (s.budgetRemaining !== null && s.budgetRemaining < 0.25 ? 'warning' : 'ok') : 'breached';
  return {
    type: 'slo',
    name: row.name,
    target: row.target,
    sli: s.sli,
    budgetRemaining: s.budgetRemaining,
    burnRate1h: s.burnRate1h,
    burnRate6h: s.burnRate6h,
    window: `${row.windowDays}d`,
    status,
  };
}

async function alertSnapshot(ctx: Ctx, w: WidgetOf<'alert_list'>): Promise<PublicAlertSnapshot> {
  const o = w.options;
  const status = o.status ?? 'open';
  const conds: SQL[] = [status === 'open' ? ne(alerts.status, 'resolved') : eq(alerts.status, status)];
  if (o.serviceId && UUID_RE.test(o.serviceId)) conds.push(eq(alerts.serviceId, o.serviceId));
  const where = and(...conds);
  const rows = await ctx.db
    .select({ summary: alerts.summary, severity: alerts.severity, status: alerts.status, createdAt: alerts.createdAt, service: services.name, monitor: monitors.name })
    .from(alerts)
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
    .where(where)
    .orderBy(desc(alerts.createdAt))
    .limit(clampInt(o.limit, 10, 1, 50));
  const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(where);
  return {
    type: 'alert_list',
    status,
    alerts: rows.map((r) => ({ title: r.summary, severity: r.severity, status: r.status, startedAt: r.createdAt.toISOString(), service: r.service, monitor: r.monitor })),
    total: Number(count?.n ?? 0),
  };
}

const md = (s: string) => s.replace(/([\\`*_{}[\]()#+!|<>~])/g, '\\$1');
const pct = (n: number | null, digits = 2) => (n === null ? '–' : `${n.toFixed(digits)}%`);

/** A status snapshot as markdown, for status widgets inside containers and text reports. */
export function snapshotMarkdown(s: PublicStatusSnapshot): string {
  if (s.type === 'monitor_summary') {
    const counts = MONITOR_ORDER.filter((k) => s.counts[k]).map((k) => `${s.counts[k]} ${k}`);
    const head = counts.length ? `**${counts.join(' · ')}**` : '_No monitors_';
    const list = s.monitors.slice(0, 20).map((m) => `- ${m.status.toUpperCase()} · ${md(m.name)}`);
    return [head, ...(list.length ? ['', ...list] : []), ...(s.total > 20 && list.length ? [`- … ${s.total - 20} more`] : [])].join('\n');
  }
  if (s.type === 'slo') {
    if (s.status === 'missing') return '_SLO not found_';
    const budget = s.budgetRemaining === null ? '' : ` · ${budgetPhrase(s.budgetRemaining)}`;
    return `**${pct(s.sli, 3)}** of ${s.target}% over ${s.window}${budget}\n\n${md(s.name ?? '')}`;
  }
  if (!s.alerts.length) return `_No ${s.status === 'open' ? 'open' : s.status} alerts_`;
  const list = s.alerts.map((a) => `- **${a.severity.toUpperCase()}** ${md(a.title)} · ${md(a.monitor ?? a.service ?? '')} · ${a.status}`);
  return [...list, ...(s.total > s.alerts.length ? [`- … ${s.total - s.alerts.length} more`] : [])].join('\n');
}

// ---------------------------------------------------------------- sign-in

const codeHash = (ctx: Ctx, linkId: string, email: string, code: string) => sha256(`${ctx.secret}:dashshare-code:${linkId}:${email}:${code}`);

function grantAccess(ctx: Ctx, reply: FastifyReply, token: string, link: LinkRow, email?: string): PublicAccessGranted {
  const access = signToken({ l: link.id, e: link.accessEpoch, ...(email ? { m: email } : {}), exp: Math.floor(Date.now() / 1000) + ACCESS_TTL_S }, accessSecret(ctx));
  const https = ctx.config.baseUrl.startsWith('https:');
  reply.setCookie(ACCESS_COOKIE, access, {
    path: `/share/api/d/${token}`,
    httpOnly: true,
    // Embeds are third-party frames: their cookie must be SameSite=None (which needs https), or the header is used.
    sameSite: link.kind === 'embed' && https ? 'none' : 'lax',
    secure: https,
    maxAge: ACCESS_TTL_S,
  });
  return { ok: true, access, ...(email ? { email } : {}) };
}

async function sendCode(ctx: Ctx, token: string, link: LinkRow, email: string): Promise<void> {
  const smtp = await smtpSettings(ctx);
  if (!smtp) return;
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const magic = randomToken(24);
  await ctx.db.insert(dashboardShareCodes).values({
    linkId: link.id,
    email,
    codeHash: codeHash(ctx, link.id, email, code),
    magicHash: sha256(magic),
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  const d = await findDashboard(ctx, link.dashboardId);
  const title = link.options.title || d?.title || 'Shared dashboard';
  const msg = shareCodeEmail({ title, code, magicUrl: `${shareUrl(ctx, token)}?magic=${magic}`, minutes: CODE_TTL_MS / 60_000 });
  await sendMail(ctx, { to: [email], ...msg }, smtp);
}

/** Deletes used and expired sign-in codes. */
export async function purgeCodes(ctx: Ctx, now = new Date()): Promise<number> {
  const old = new Date(now.getTime() - 86_400_000);
  const gone = await ctx.db
    .delete(dashboardShareCodes)
    .where(or(lt(dashboardShareCodes.expiresAt, now), lt(dashboardShareCodes.usedAt, old)))
    .returning({ id: dashboardShareCodes.id });
  return gone.length;
}

// ---------------------------------------------------------------- HTML

const deniedFrameHtml = (message: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Opsvorn</title></head>` +
  `<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#a1a1aa;font:14px -apple-system,Segoe UI,Roboto,sans-serif;text-align:center">` +
  `<div><div style="color:#f4f4f5;font-size:15px;margin-bottom:6px">${escapeHtml(message)}</div><div style="font-size:12px">Ask the dashboard owner to allow this site.</div></div></body></html>`;

const NO_WEB_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Opsvorn</title></head><body><p>The Opsvorn web UI is not built on this server.</p></body></html>';

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- routes

/** Registers the public share pages and API (`/share/...`); each app gets its own rate limiters. */
export function registerPublicShareRoutes(app: FastifyInstance, ctx: Ctx): void {
  const L = PUBLIC_RATE_LIMITS;
  const page = new Limiter(() => L.page);
  const perLink = new Limiter(() => L.widgetPerLink);
  const perIp = new Limiter(() => L.widgetPerIp);
  const passwords = new Limiter(() => L.password);
  const emailsPerIp = new Limiter(() => L.emailPerIp);
  const emailsPerAddress = new Limiter(() => L.emailPerAddress);
  const codes = new Limiter(() => L.code);
  const frameable = new WeakSet<FastifyRequest>();

  const tokenOf = (req: FastifyRequest) => String((req.params as { token?: string }).token ?? '');
  const widgetOf = (req: FastifyRequest) => String((req.params as { id?: string }).id ?? '');

  /**
   * Share errors become `{ ok: false, error, state }` with their status; nothing here is cached. With
   * `gatesOk`, a sign-in screen (password or invite) is a normal state of the page and answers 200.
   */
  const guarded =
    <T>(fn: (req: FastifyRequest, reply: FastifyReply) => Promise<T>, gatesOk = false) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'no-store');
      try {
        return await fn(req, reply);
      } catch (err) {
        if (!(err instanceof ShareError)) throw err;
        const gate = gatesOk && (err.state === 'password' || err.state === 'invite');
        return reply.code(gate ? 200 : err.statusCode).send({ ok: false, error: err.message, ...(err.state ? { state: err.state } : {}), ...(err.theme ? { theme: err.theme } : {}) });
      }
    };

  const widgetViewer = async (req: FastifyRequest) => {
    perIp.hit(req.ip);
    const v = await resolveViewer(ctx, req, tokenOf(req));
    perLink.hit(v.link?.id ?? `render:${v.dashboard.id}`);
    return v;
  };

  app.get(
    '/share/d/:token',
    {
      onSend: async (req, reply, payload) => {
        if (frameable.has(req)) reply.removeHeader('x-frame-options');
        return payload;
      },
    },
    async (req, reply) => {
      const token = tokenOf(req);
      reply.header('cache-control', 'no-store').header('x-robots-tag', 'noindex, nofollow').type('text/html; charset=utf-8');
      try {
        page.hit(`html:${req.ip}`);
      } catch (err) {
        return reply.code(429).send(deniedFrameHtml(errorMessage(err)));
      }
      const ancestors = ["'self'"];
      const link = token.includes('.') ? null : await linkByToken(ctx, token);
      const policy = link ? await getPolicy(ctx) : null;
      if (link && policy && link.kind === 'embed' && linkStatus(link, policy) === 'active') {
        const allowed = link.options.allowedOrigins;
        const referer = originOf(req.headers.referer);
        const own = [originOf(ctx.config.baseUrl), `${req.protocol}://${req.headers.host ?? ''}`];
        frameable.add(req);
        if (req.headers['sec-fetch-dest'] === 'iframe' && allowed.length && referer && !own.includes(referer) && !originAllowed(referer, allowed)) {
          reply.header('content-security-policy', "frame-ancestors *; default-src 'none'; style-src 'unsafe-inline'");
          return reply.code(403).send(deniedFrameHtml('This dashboard cannot be embedded on this site'));
        }
        ancestors.splice(0, 1, ...(allowed.length ? ["'self'", ...allowed] : ['*']));
      }
      reply.header('content-security-policy', `frame-ancestors ${ancestors.join(' ')}`);
      const html = await fs.readFile(path.join(ctx.config.webDist, 'index.html'), 'utf8').catch(() => NO_WEB_HTML);
      return reply.send(html);
    },
  );

  app.get(
    '/share/api/d/:token',
    guarded(async (req) => {
      page.hit(`api:${req.ip}`);
      const v = await resolveViewer(ctx, req, tokenOf(req));
      if (v.link) await recordView(ctx, req, v.link, v.email);
      return { ok: true, ...(await publicShare(ctx, v)) };
    }, true),
  );

  app.post(
    '/share/api/d/:token/auth/password',
    guarded(async (req, reply) => {
      const token = tokenOf(req);
      const link = await activeLink(ctx, token);
      if (link.mode !== 'password') throw new ShareError(400, 'This link does not use a password');
      passwords.hit(`${link.id}:${req.ip}`);
      const password = asObject(req.body).password;
      if (typeof password !== 'string' || !(await verifyPassword(password, link.passwordHash))) {
        throw new ShareError(401, 'That password is not right', 'password', link.options.theme);
      }
      return grantAccess(ctx, reply, token, link);
    }),
  );

  app.post(
    '/share/api/d/:token/auth/email',
    guarded(async (req) => {
      const token = tokenOf(req);
      const link = await activeLink(ctx, token);
      if (link.mode !== 'invite') throw new ShareError(400, 'This link does not use email sign-in');
      emailsPerIp.hit(`${link.id}:${req.ip}`);
      const email = String(asObject(req.body).email ?? '')
        .trim()
        .toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 320) throw new ShareError(400, 'Enter a valid email address');
      emailsPerAddress.hit(`${link.id}:${email}`);
      if (!(await smtpSettings(ctx))) throw new ShareError(503, 'Email sign-in is not set up on this Opsvorn server: ask the person who shared this dashboard');
      // The same answer whether or not the address is invited, and the email goes out in the background.
      if (isInvited(link.invitees, email)) void sendCode(ctx, token, link, email).catch((err) => ctx.log.warn(`dashshare: sign-in email failed: ${errorMessage(err)}`));
      return { ok: true, sent: true };
    }),
  );

  app.post(
    '/share/api/d/:token/auth/code',
    guarded(async (req, reply) => {
      const token = tokenOf(req);
      const link = await activeLink(ctx, token);
      if (link.mode !== 'invite') throw new ShareError(400, 'This link does not use email sign-in');
      codes.hit(`${link.id}:${req.ip}`);
      const body = asObject(req.body);
      const email = String(body.email ?? '')
        .trim()
        .toLowerCase();
      const code = String(body.code ?? '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(code)) throw new ShareError(400, 'Enter the 6-digit code from the email');
      const now = new Date();
      const rows = await ctx.db
        .select({ id: dashboardShareCodes.id, codeHash: dashboardShareCodes.codeHash })
        .from(dashboardShareCodes)
        .where(
          and(
            eq(dashboardShareCodes.linkId, link.id),
            eq(dashboardShareCodes.email, email),
            isNull(dashboardShareCodes.usedAt),
            gt(dashboardShareCodes.expiresAt, now),
            lt(dashboardShareCodes.attempts, CODE_MAX_ATTEMPTS),
          ),
        )
        .orderBy(desc(dashboardShareCodes.createdAt))
        .limit(5);
      const hash = codeHash(ctx, link.id, email, code);
      const hit = rows.find((r) => r.codeHash.length === hash.length && crypto.timingSafeEqual(Buffer.from(r.codeHash), Buffer.from(hash)));
      const wrong = new ShareError(401, 'That code is not right or has expired', 'invite', link.options.theme);
      if (!hit) {
        if (rows.length)
          await ctx.db
            .update(dashboardShareCodes)
            .set({ attempts: sql`${dashboardShareCodes.attempts} + 1` })
            .where(
              inArray(
                dashboardShareCodes.id,
                rows.map((r) => r.id),
              ),
            );
        throw wrong;
      }
      const [used] = await ctx.db
        .update(dashboardShareCodes)
        .set({ usedAt: now })
        .where(and(eq(dashboardShareCodes.id, hit.id), isNull(dashboardShareCodes.usedAt)))
        .returning({ id: dashboardShareCodes.id });
      if (!used || !isInvited(link.invitees, email)) throw wrong;
      return grantAccess(ctx, reply, token, link, email);
    }),
  );

  app.post(
    '/share/api/d/:token/auth/magic',
    guarded(async (req, reply) => {
      const token = tokenOf(req);
      const link = await activeLink(ctx, token);
      if (link.mode !== 'invite') throw new ShareError(400, 'This link does not use email sign-in');
      codes.hit(`${link.id}:${req.ip}`);
      const magic = String(asObject(req.body).magic ?? '');
      const expired = new ShareError(401, 'This sign-in link expired or was already used: ask for a new code', 'invite', link.options.theme);
      if (!TOKEN_RE.test(magic)) throw expired;
      const now = new Date();
      const [used] = await ctx.db
        .update(dashboardShareCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(dashboardShareCodes.magicHash, sha256(magic)),
            eq(dashboardShareCodes.linkId, link.id),
            isNull(dashboardShareCodes.usedAt),
            gt(dashboardShareCodes.expiresAt, now),
          ),
        )
        .returning({ email: dashboardShareCodes.email });
      if (!used || !isInvited(link.invitees, used.email)) throw expired;
      return grantAccess(ctx, reply, token, link, used.email);
    }),
  );

  app.post(
    '/share/api/d/:token/widgets/:id/query',
    guarded(async (req) => runSharedQuery(ctx, await widgetViewer(req), widgetOf(req), req.body)),
  );
  app.post(
    '/share/api/d/:token/widgets/:id/logs',
    guarded(async (req) => runSharedLogs(ctx, await widgetViewer(req), widgetOf(req), req.body)),
  );
  app.post(
    '/share/api/d/:token/widgets/:id/data',
    guarded(async (req) => runSharedData(ctx, await widgetViewer(req), widgetOf(req), req.body)),
  );
  app.get(
    '/share/api/d/:token/widgets/:id/snapshot',
    guarded(async (req) => {
      const v = await widgetViewer(req);
      const [w] = subtreeOf(v, widgetOf(req));
      return statusSnapshot(ctx, w!);
    }),
  );
}
