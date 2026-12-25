// RUM ingestion: turns a validated SDK batch into stored sessions, views, events and error issues,
// and emits the derived rum.* metrics. Views are upserted (the SDK re-sends a view as its vitals
// become final); every other event is appended.
import { inArray, sql } from 'drizzle-orm';
import { rumApps, rumErrorIssues, rumEvents, rumSessions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { normalizeRoute, RUM_LIMITS, type VitalKey } from '../../shared/rum';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import type { RumAppRow } from './apps';
import { errorFingerprint } from './fingerprint';
import { recordRumErrors, type RumErrorOccurrence } from '../errors/rum';
import { isCrashAttributes } from '../mobile/ddrum';
import { parseUserAgent, type UserAgentInfo } from './ua';
import { rows } from './sqlutil';
import { parseEvents, type RumBatch, type RumWireEvent, type RumWireView } from './wire';
import { tapRum } from '../taps';

export interface RumIngestMeta {
  userAgent?: string | null;
  /** ISO country code from a CDN header. */
  country?: string | null;
  /** Clock override (tests, backfills). */
  now?: number;
  /** Oldest accepted event (after clock-skew correction); raise it for backfills. */
  maxAgeMs?: number;
  /** Client facts that override the user-agent parse (mobile SDKs report their OS and device). */
  client?: Partial<UserAgentInfo>;
}

export interface RumIngestResult {
  /** Events stored. */
  accepted: number;
  /** Invalid events. */
  rejected: number;
  /** Valid events discarded by session sampling or for being too old. */
  dropped: number;
  errors?: string[];
}

type EventInsert = typeof rumEvents.$inferInsert;
type MetricsCtx = Pick<Ctx, 'db'>;

const CHUNK = 500;
const LAST_EVENT_BUMP_MS = 30_000;
const METRIC_BUCKET_MS = 10_000;
export const SYNTHETICS_UA_RE = /opsvorn[- ]synthetics/i;

/** FNV-1a (32-bit) of a session id; the SDK uses the same hash so both sampling decisions nest. */
export function sessionHash(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function sessionSampled(id: string, ratePct: number): boolean {
  if (ratePct >= 100) return true;
  if (ratePct <= 0) return false;
  return sessionHash(id) % 10_000 < Math.round(ratePct * 100);
}

export function urlParts(url: string): { host: string | null; path: string } {
  try {
    const u = new URL(url, 'http://relative.invalid');
    return { host: u.host === 'relative.invalid' ? null : u.host, path: u.pathname || '/' };
  } catch {
    return { host: null, path: url.replace(/[?#].*$/, '') || '/' };
  }
}

/**
 * The normalized route of the view an event belongs to, or the route name set by the app. Hash
 * routes ("#/product/12") count, like in the SDK: `/#/product/?`.
 */
export function viewRoute(view: { url: string; name?: string }): string {
  if (view.name) return view.name.slice(0, 200);
  const route = normalizeRoute(urlParts(view.url).path);
  const hash = /#(\/[^?#]*)/.exec(view.url)?.[1];
  return hash ? `${route}#${normalizeRoute(hash)}`.slice(0, 200) : route;
}

function statusClass(status: number | null | undefined): string {
  if (status === null || status === undefined) return 'none';
  return status === 0 ? '0' : `${Math.floor(status / 100)}xx`;
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// ---------------------------------------------------------------- folding

interface ViewFold {
  ev: RumWireView;
  /** Earliest (corrected) timestamp of this view in the batch. */
  t: number;
  route: string;
  timeSpent?: number;
  loading?: number;
  lcp?: number;
  fcp?: number;
  inp?: number;
  ttfb?: number;
  cls?: number;
  kind?: string;
  attributes?: Record<string, unknown>;
}

const maxOf = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));

function foldView(acc: ViewFold | undefined, ev: RumWireView, t: number): ViewFold {
  if (!acc) {
    return {
      ev,
      t,
      route: viewRoute(ev.view),
      timeSpent: ev.time_spent,
      loading: ev.loading_time,
      lcp: ev.lcp,
      fcp: ev.fcp,
      inp: ev.inp,
      ttfb: ev.ttfb,
      cls: ev.cls,
      kind: ev.loading_type,
      attributes: ev.attributes,
    };
  }
  acc.t = Math.min(acc.t, t);
  acc.timeSpent = maxOf(acc.timeSpent, ev.time_spent);
  acc.lcp = maxOf(acc.lcp, ev.lcp);
  acc.inp = maxOf(acc.inp, ev.inp);
  acc.cls = maxOf(acc.cls, ev.cls);
  acc.loading ??= ev.loading_time;
  acc.fcp ??= ev.fcp;
  acc.ttfb ??= ev.ttfb;
  acc.kind ??= ev.loading_type;
  if (ev.attributes) acc.attributes = { ...acc.attributes, ...ev.attributes };
  return acc;
}

interface SessionFold {
  id: string;
  start: number;
  end: number;
  firstUrl: string;
  lastUrl: string;
  views: number;
  errors: number;
  actions: number;
  frustrations: number;
  resources: number;
  longTasks: number;
}

// ---------------------------------------------------------------- metrics

class MetricBatch {
  private readonly samples = new Map<string, MetricSampleInput>();

  count(name: string, t: number, tags: Record<string, string>, n = 1) {
    const s = this.sample(name, 'count', t, tags);
    s.value += n;
  }

  observe(name: string, t: number, tags: Record<string, string>, value: number, unit: string | null) {
    const s = this.sample(name, 'distribution', t, tags, unit);
    (s.observations ??= []).push(value);
    s.value = value;
  }

  private sample(name: string, kind: 'count' | 'distribution', t: number, tags: Record<string, string>, unit: string | null = null): MetricSampleInput {
    const ts = Math.floor(t / METRIC_BUCKET_MS) * METRIC_BUCKET_MS;
    const key = `${name}|${ts}|${JSON.stringify(tags)}`;
    let s = this.samples.get(key);
    if (!s) this.samples.set(key, (s = { name, kind, timestamp: ts, value: 0, tags, unit }));
    return s;
  }

  list() {
    return [...this.samples.values()];
  }
}

/** Per-process cap of resource hosts used as metric tag values, per app. */
const KNOWN_HOSTS = new Map<string, Set<string>>();

function hostTag(appId: string, host: string | null): string {
  if (!host) return 'none';
  let set = KNOWN_HOSTS.get(appId);
  if (!set) KNOWN_HOSTS.set(appId, (set = new Set()));
  if (set.has(host)) return host;
  if (set.size >= RUM_LIMITS.resourceHosts) return 'other';
  set.add(host);
  return host;
}

/** Adds routes to the app's bounded list of view tag values (atomic; concurrent writers merge). */
async function registerRoutes(ctx: MetricsCtx, app: RumAppRow, routes: Set<string>): Promise<void> {
  const known = new Set(app.viewRoutes);
  const fresh = [...routes].filter((r) => !known.has(r));
  if (!fresh.length || app.viewRoutes.length >= RUM_LIMITS.viewRoutes) return;
  const res = await ctx.db.execute(sql`
    update ${rumApps}
    set view_routes = ${rumApps.viewRoutes} || (
      select coalesce(jsonb_agg(to_jsonb(n.r)), '[]'::jsonb)
      from (
        select r from jsonb_array_elements_text(${JSON.stringify(fresh)}::jsonb) as x(r)
        where not (${rumApps.viewRoutes} @> to_jsonb(x.r))
        limit greatest(0, ${RUM_LIMITS.viewRoutes} - jsonb_array_length(${rumApps.viewRoutes}))
      ) n
    )
    where ${rumApps.id} = ${app.id} and jsonb_array_length(${rumApps.viewRoutes}) < ${RUM_LIMITS.viewRoutes}
    returning view_routes`);
  const row = rows<{ view_routes: unknown }>(res)[0];
  if (row) app.viewRoutes = (typeof row.view_routes === 'string' ? JSON.parse(row.view_routes) : row.view_routes) as string[];
  else {
    const [fresh2] = await ctx.db.select({ viewRoutes: rumApps.viewRoutes }).from(rumApps).where(sql`${rumApps.id} = ${app.id}`);
    if (fresh2) app.viewRoutes = fresh2.viewRoutes;
  }
}

// ---------------------------------------------------------------- ingest

/**
 * Stores one SDK batch for `app`. `app` should come from rumAppByToken (its cached row is updated
 * in place). Never throws for bad events; database errors propagate.
 */
export async function ingestRumBatch(ctx: MetricsCtx, app: RumAppRow, batch: RumBatch, meta: RumIngestMeta = {}): Promise<RumIngestResult> {
  const now = meta.now ?? Date.now();
  const maxAge = meta.maxAgeMs ?? RUM_LIMITS.maxEventAgeMs;
  const parsed = parseEvents(batch.events);
  const result: RumIngestResult = {
    accepted: 0,
    rejected: parsed.rejected,
    dropped: 0,
    ...(parsed.errors.length ? { errors: parsed.errors } : {}),
  };

  const userAgent = meta.userAgent ?? '';
  // Synthetic sessions are never sampled out: every browser-check run is recorded.
  const synthetic = batch.synthetic === true || SYNTHETICS_UA_RE.test(userAgent);
  const skew = isFiniteNum(batch.sent_at) && batch.sent_at > 0 ? now - batch.sent_at : 0;
  const kept: Array<{ ev: RumWireEvent; t: number }> = [];
  for (const ev of parsed.events) {
    const t = Math.min(now, Math.round(ev.ts + skew));
    if (t < now - maxAge || (!synthetic && !sessionSampled(ev.session_id, app.sessionSampleRate))) result.dropped++;
    else kept.push({ ev, t });
  }
  if (!kept.length) return result;
  kept.sort((a, b) => a.t - b.t);

  const ua: UserAgentInfo = { ...parseUserAgent(userAgent), ...meta.client };
  const country = meta.country ?? null;
  const service = batch.service ?? app.service;
  const env = batch.env ?? app.env;
  const version = batch.version ?? null;
  const common = {
    appId: app.id,
    env,
    version,
    browser: ua.browser,
    os: ua.os,
    device: ua.device,
    country,
    synthetic,
  };
  tapRum(ctx.db, { ...common, appName: app.name, service, events: kept });

  // ---- fold views and build the append-only rows
  const views = new Map<string, ViewFold>();
  const others: EventInsert[] = [];
  const sessions = new Map<string, SessionFold>();
  const issues = new Map<string, { fingerprint: string; type: string; message: string; source: string; culprit: string | null; count: number; first: number; last: number; sample: Record<string, unknown> }>();
  const errorEvents: RumErrorOccurrence[] = [];
  const sessionOf = (id: string, start: number, end: number, url: string) => {
    let s = sessions.get(id);
    if (!s) {
      s = { id, start, end, firstUrl: url, lastUrl: url, views: 0, errors: 0, actions: 0, frustrations: 0, resources: 0, longTasks: 0 };
      sessions.set(id, s);
    }
    if (start < s.start) {
      s.start = start;
      s.firstUrl = url;
    }
    if (end >= s.end) {
      s.end = end;
      s.lastUrl = url;
    }
    return s;
  };

  for (const { ev, t } of kept) {
    // A view event carries its start time; the user was last seen at its end.
    const end = ev.type === 'view' ? Math.min(now, t + Math.round(ev.time_spent ?? 0)) : t;
    const s = sessionOf(ev.session_id, t, end, ev.view.url);
    if (ev.type === 'view') {
      views.set(ev.view_id, foldView(views.get(ev.view_id), ev, t));
      continue;
    }
    const route = viewRoute(ev.view);
    const row: EventInsert = { ...common, sessionId: ev.session_id, viewId: ev.view_id, type: ev.type, ts: new Date(t), route, url: ev.view.url };
    if (ev.type === 'action') {
      const a = ev.action;
      s.actions++;
      s.frustrations += a.frustration?.length ?? 0;
      Object.assign(row, {
        kind: a.type,
        name: a.name,
        durationMs: a.duration ?? null,
        frustration: a.frustration?.length ? [...new Set(a.frustration)].join(',') : null,
        attributes: { ...ev.attributes, ...(a.target ? { target: a.target } : {}), ...(a.count && a.count > 1 ? { count: a.count } : {}) },
      });
    } else if (ev.type === 'error') {
      const e = ev.error;
      const source = e.source ?? 'source';
      const type = e.type ?? (source === 'network' ? 'NetworkError' : 'Error');
      // A failed request that was traced links to its backend trace, like its resource event does. The
      // ids stay out of the fingerprint and the stored request, which describe the endpoint.
      const { trace_id: traceId, span_id: spanId, ...request } = e.resource ?? { url: '' };
      const resource = e.resource ? request : undefined;
      const { fingerprint, culprit } = errorFingerprint({ type, message: e.message, stack: e.stack, source, resource });
      s.errors++;
      Object.assign(row, {
        kind: source,
        name: e.message,
        status: e.resource?.status ?? null,
        fingerprint,
        traceId: traceId ?? null,
        attributes: {
          ...ev.attributes,
          type,
          ...(e.stack ? { stack: e.stack } : {}),
          ...(e.handling ? { handling: e.handling } : {}),
          ...(resource ? { resource } : {}),
          ...(culprit ? { culprit } : {}),
          ...(spanId ? { spanId } : {}),
        },
      });
      const issue = issues.get(fingerprint);
      const sample = {
        message: e.message,
        type,
        stack: e.stack ?? null,
        url: ev.view.url,
        route,
        sessionId: ev.session_id,
        viewId: ev.view_id,
        browser: ua.browser,
        browserVersion: ua.browserVersion,
        os: ua.os,
        device: ua.device,
        version,
        resource: resource ?? null,
      };
      // Mobile crashes reach the unified inbox symbolicated, through the mobile crash source.
      if (!(meta.client && isCrashAttributes(ev.attributes))) errorEvents.push({ t, sessionId: ev.session_id, viewId: ev.view_id, url: ev.view.url, route, type, message: e.message, stack: e.stack ?? null, source, handling: e.handling ?? null, fingerprint, culprit, traceId: traceId ?? null, spanId: spanId ?? null, resource: resource ?? null, attributes: ev.attributes ?? null });
      if (!issue) issues.set(fingerprint, { fingerprint, type, message: e.message.slice(0, 500), source, culprit, count: 1, first: t, last: t, sample });
      else {
        issue.count++;
        issue.last = t;
        issue.sample = sample;
      }
    } else if (ev.type === 'resource') {
      const r = ev.resource;
      const { host, path } = urlParts(r.url);
      const method = (r.method ?? 'GET').toUpperCase();
      const api = r.type === 'fetch' || r.type === 'xhr';
      s.resources++;
      Object.assign(row, {
        kind: r.type,
        name: api ? `${method} ${normalizeRoute(path)}` : normalizeRoute(path),
        url: r.url,
        host,
        path,
        durationMs: r.duration,
        status: r.status ?? null,
        sizeBytes: isFiniteNum(r.size) ? Math.round(r.size) : null,
        traceId: r.trace_id ?? null,
        attributes: { ...ev.attributes, ...(api ? { method } : {}), ...(r.span_id ? { spanId: r.span_id } : {}), pageUrl: ev.view.url },
      });
    } else {
      s.longTasks++;
      Object.assign(row, { durationMs: ev.long_task.duration, name: 'Long task', attributes: ev.attributes ?? {} });
    }
    others.push(row);
  }

  // ---- views: detect new views and vitals reported for the first time, then upsert
  const existing = new Map<string, Partial<Record<VitalKey | 'loading', number | null>>>();
  const viewIds = [...views.keys()];
  for (let i = 0; i < viewIds.length; i += CHUNK) {
    const part = viewIds.slice(i, i + CHUNK);
    const found = await ctx.db
      .select({
        viewId: rumEvents.viewId,
        lcp: rumEvents.lcpMs,
        fcp: rumEvents.fcpMs,
        inp: rumEvents.inpMs,
        ttfb: rumEvents.ttfbMs,
        cls: rumEvents.cls,
        loading: rumEvents.loadingTimeMs,
      })
      .from(rumEvents)
      .where(sql`${rumEvents.appId} = ${app.id} and ${rumEvents.type} = 'view' and ${inArray(rumEvents.viewId, part)}`);
    for (const f of found) existing.set(f.viewId!, f);
  }

  const viewRows: EventInsert[] = [];
  const sortedViews = [...views.values()].sort((a, b) => (a.ev.view_id < b.ev.view_id ? -1 : a.ev.view_id > b.ev.view_id ? 1 : 0));
  for (const v of sortedViews) {
    if (!existing.has(v.ev.view_id)) sessions.get(v.ev.session_id)!.views++;
    viewRows.push({
      ...common,
      sessionId: v.ev.session_id,
      viewId: v.ev.view_id,
      type: 'view',
      kind: v.kind ?? null,
      ts: new Date(v.t),
      name: v.ev.view.name ?? v.route,
      url: v.ev.view.url,
      path: urlParts(v.ev.view.url).path,
      route: v.route,
      durationMs: v.timeSpent ?? null,
      loadingTimeMs: v.loading ?? null,
      lcpMs: v.lcp ?? null,
      fcpMs: v.fcp ?? null,
      inpMs: v.inp ?? null,
      ttfbMs: v.ttfb ?? null,
      cls: v.cls ?? null,
      attributes: { ...v.attributes, ...(v.ev.view.referrer ? { referrer: v.ev.view.referrer } : {}) },
    });
  }
  for (let i = 0; i < viewRows.length; i += CHUNK) {
    await ctx.db
      .insert(rumEvents)
      .values(viewRows.slice(i, i + CHUNK))
      .onConflictDoUpdate({
        target: [rumEvents.appId, rumEvents.viewId],
        targetWhere: sql`type = 'view'`,
        set: {
          ts: sql`least(${rumEvents.ts}, excluded.ts)`,
          kind: sql`coalesce(${rumEvents.kind}, excluded.kind)`,
          durationMs: sql`greatest(${rumEvents.durationMs}, excluded.duration_ms)`,
          loadingTimeMs: sql`coalesce(${rumEvents.loadingTimeMs}, excluded.loading_time_ms)`,
          lcpMs: sql`greatest(${rumEvents.lcpMs}, excluded.lcp_ms)`,
          fcpMs: sql`coalesce(${rumEvents.fcpMs}, excluded.fcp_ms)`,
          inpMs: sql`greatest(${rumEvents.inpMs}, excluded.inp_ms)`,
          ttfbMs: sql`coalesce(${rumEvents.ttfbMs}, excluded.ttfb_ms)`,
          cls: sql`greatest(${rumEvents.cls}, excluded.cls)`,
          version: sql`coalesce(${rumEvents.version}, excluded.version)`,
          attributes: sql`${rumEvents.attributes} || excluded.attributes`,
        },
      });
  }

  for (let i = 0; i < others.length; i += CHUNK) await ctx.db.insert(rumEvents).values(others.slice(i, i + CHUNK));

  // ---- error issues (reopened when a resolved issue occurs again)
  const issueRows = [...issues.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  for (let i = 0; i < issueRows.length; i += CHUNK) {
    await ctx.db
      .insert(rumErrorIssues)
      .values(
        issueRows.slice(i, i + CHUNK).map((r) => ({
          appId: app.id,
          fingerprint: r.fingerprint,
          type: r.type,
          message: r.message,
          source: r.source,
          culprit: r.culprit,
          count: r.count,
          firstSeenAt: new Date(r.first),
          lastSeenAt: new Date(r.last),
          firstVersion: version,
          lastVersion: version,
          sample: r.sample,
        })),
      )
      .onConflictDoUpdate({
        target: [rumErrorIssues.appId, rumErrorIssues.fingerprint],
        set: {
          count: sql`${rumErrorIssues.count} + excluded.count`,
          firstSeenAt: sql`least(${rumErrorIssues.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`greatest(${rumErrorIssues.lastSeenAt}, excluded.last_seen_at)`,
          lastVersion: sql`case when excluded.last_seen_at >= ${rumErrorIssues.lastSeenAt} then coalesce(excluded.last_version, ${rumErrorIssues.lastVersion}) else ${rumErrorIssues.lastVersion} end`,
          sample: sql`case when excluded.last_seen_at >= ${rumErrorIssues.lastSeenAt} then excluded.sample else ${rumErrorIssues.sample} end`,
          culprit: sql`coalesce(${rumErrorIssues.culprit}, excluded.culprit)`,
          status: sql`case when ${rumErrorIssues.status} = 'resolved' and excluded.last_seen_at > coalesce(${rumErrorIssues.resolvedAt}, 'epoch'::timestamptz) then 'open' else ${rumErrorIssues.status} end`,
          resolvedAt: sql`case when ${rumErrorIssues.status} = 'resolved' and excluded.last_seen_at > coalesce(${rumErrorIssues.resolvedAt}, 'epoch'::timestamptz) then null else ${rumErrorIssues.resolvedAt} end`,
        },
      });
  }

  // Unified error tracking (best effort, never fails the batch).
  if (errorEvents.length) await recordRumErrors(ctx, { appId: app.id, service, env, version, user: batch.user ?? null, ua, country, synthetic }, errorEvents);

  // ---- sessions
  const user = batch.user;
  const context = batch.context && Object.keys(batch.context).length ? batch.context : null;
  const sessionRows = [...sessions.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const newSessions = new Set<string>();
  for (let i = 0; i < sessionRows.length; i += CHUNK) {
    const inserted = await ctx.db
      .insert(rumSessions)
      .values(
        sessionRows.slice(i, i + CHUNK).map((s) => ({
          id: s.id,
          appId: app.id,
          startedAt: new Date(s.start),
          lastSeenAt: new Date(s.end),
          service,
          env,
          version,
          userId: user?.id ?? null,
          userName: user?.name ?? null,
          userEmail: user?.email ?? null,
          browser: ua.browser,
          browserVersion: ua.browserVersion,
          os: ua.os,
          osVersion: ua.osVersion,
          device: ua.device,
          country,
          synthetic,
          viewCount: s.views,
          errorCount: s.errors,
          actionCount: s.actions,
          frustrationCount: s.frustrations,
          resourceCount: s.resources,
          longTaskCount: s.longTasks,
          firstUrl: s.firstUrl,
          lastUrl: s.lastUrl,
          context: context ?? {},
        })),
      )
      .onConflictDoUpdate({
        target: [rumSessions.id, rumSessions.appId],
        set: {
          startedAt: sql`least(${rumSessions.startedAt}, excluded.started_at)`,
          lastSeenAt: sql`greatest(${rumSessions.lastSeenAt}, excluded.last_seen_at)`,
          firstUrl: sql`case when excluded.started_at < ${rumSessions.startedAt} then excluded.first_url else ${rumSessions.firstUrl} end`,
          lastUrl: sql`case when excluded.last_seen_at >= ${rumSessions.lastSeenAt} then excluded.last_url else ${rumSessions.lastUrl} end`,
          version: sql`coalesce(excluded.version, ${rumSessions.version})`,
          userId: sql`coalesce(excluded.user_id, ${rumSessions.userId})`,
          userName: sql`coalesce(excluded.user_name, ${rumSessions.userName})`,
          userEmail: sql`coalesce(excluded.user_email, ${rumSessions.userEmail})`,
          country: sql`coalesce(${rumSessions.country}, excluded.country)`,
          synthetic: sql`${rumSessions.synthetic} or excluded.synthetic`,
          viewCount: sql`${rumSessions.viewCount} + excluded.view_count`,
          errorCount: sql`${rumSessions.errorCount} + excluded.error_count`,
          actionCount: sql`${rumSessions.actionCount} + excluded.action_count`,
          frustrationCount: sql`${rumSessions.frustrationCount} + excluded.frustration_count`,
          resourceCount: sql`${rumSessions.resourceCount} + excluded.resource_count`,
          longTaskCount: sql`${rumSessions.longTaskCount} + excluded.long_task_count`,
          context: context ? sql`excluded.context` : sql`${rumSessions.context}`,
        },
      })
      .returning({ id: rumSessions.id, inserted: sql<boolean>`(xmax = 0)` });
    for (const r of inserted) if (r.inserted === true || String(r.inserted) === 'true') newSessions.add(r.id);
  }

  if (!app.lastEventAt || now - app.lastEventAt.getTime() > LAST_EVENT_BUMP_MS) {
    app.lastEventAt = new Date(now);
    await ctx.db.update(rumApps).set({ lastEventAt: app.lastEventAt }).where(sql`${rumApps.id} = ${app.id}`);
  }

  result.accepted = kept.length;

  // ---- derived metrics (real users only)
  if (!synthetic) {
    const routes = new Set<string>();
    for (const v of views.values()) routes.add(v.route);
    for (const r of others) routes.add(r.route!);
    await registerRoutes(ctx, app, routes);
    const knownRoutes = new Set(app.viewRoutes);
    const baseTags: Record<string, string> = { app: app.name, service, env, browser: ua.browser, os: ua.os, device: ua.device };
    if (version) baseTags.version = version;
    const tagsFor = (route: string, extra: Record<string, string> = {}) => ({ ...baseTags, view: knownRoutes.has(route) ? route : 'other', ...extra });
    const m = new MetricBatch();

    for (const s of sessionRows) if (newSessions.has(s.id)) m.count('rum.session.count', s.start, baseTags);
    for (const v of views.values()) {
      const prev = existing.get(v.ev.view_id);
      const tags = tagsFor(v.route);
      if (!prev) m.count('rum.view.count', v.t, tags);
      const vitals: Array<[string, number | undefined, number | null | undefined, string | null]> = [
        ['rum.view.loading_time', v.loading, prev?.loading, 'millisecond'],
        ['rum.view.lcp', v.lcp, prev?.lcp, 'millisecond'],
        ['rum.view.fcp', v.fcp, prev?.fcp, 'millisecond'],
        ['rum.view.inp', v.inp, prev?.inp, 'millisecond'],
        ['rum.view.ttfb', v.ttfb, prev?.ttfb, 'millisecond'],
        ['rum.view.cls', v.cls, prev?.cls, null],
      ];
      for (const [name, value, before, unit] of vitals) {
        if (isFiniteNum(value) && (before === null || before === undefined)) m.observe(name, v.t, tags, value, unit);
      }
    }
    for (const r of others) {
      const t = (r.ts as Date).getTime();
      const route = r.route!;
      if (r.type === 'error') m.count('rum.error.count', t, tagsFor(route, { source: r.kind ?? 'source' }));
      else if (r.type === 'action') {
        m.count('rum.action.count', t, tagsFor(route, { action_type: r.kind ?? 'custom' }));
        for (const f of r.frustration ? r.frustration.split(',') : []) m.count('rum.frustration.count', t, tagsFor(route, { frustration_type: f }));
      } else if (r.type === 'resource' && isFiniteNum(r.durationMs)) {
        m.observe(
          'rum.resource.duration',
          t,
          tagsFor(route, { resource_type: r.kind ?? 'other', status_class: statusClass(r.status), host: hostTag(app.id, r.host ?? null) }),
          r.durationMs,
          'millisecond',
        );
      }
    }
    const samples = m.list();
    if (samples.length) await ingestMetrics(ctx, samples, { now, maxPastMs: maxAge + 60_000 });
  }

  return result;
}
