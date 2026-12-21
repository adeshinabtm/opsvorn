// Live counting. Ingest taps hand every log, span and RUM event (before exclusion filters and
// sampling) to the enabled definitions, which aggregate them in memory per group and 10-second
// bucket. Tap callbacks are synchronous and do no I/O; a flush loop (every instance) resolves the
// cardinality guard, claims RUM views and sessions, and writes metric points and usage.
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DB } from '../../db/client';
import { genmetricDefinitions, genmetricRumClaims, genmetricSeries, genmetricUsage, rumSessions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { GenMetricRumEvent, GenMetricRumVital } from '../../shared/genmetrics';
import { normalizeRoute } from '../../shared/rum';
import { chunk, Lru, query } from '../metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { errorFingerprint } from '../rum/fingerprint';
import { urlParts, viewRoute } from '../rum/ingest';
import type { RumWireEvent } from '../rum/wire';
import { type LogTapBatch, registerIngestTap, type RumTapBatch, type SpanTapBatch } from '../taps';
import { addGrouped, Aggregator, type Guard, HOUR_MS, type SampleTarget, toSamples, usageByHour } from './aggregator';
import { resolve, type ResolvedDefinition } from './definitions';
import { readLog, readRumGroup, readSpan, type RumRecord, type RumVitals, type SpanItem } from './fields';

/** Events older than this (event time) when ingested are not counted live. */
export const LIVE_LATE_MS = HOUR_MS;
/** Events further in the future are not counted. */
export const LIVE_FUTURE_MS = 10 * 60_000;
/** Other instances pick up definition changes at least this often. */
const RELOAD_MS = 30_000;
/** Guard hours (and registry rows) are kept this long. */
export const GUARD_KEEP_MS = 3 * HOUR_MS;
const CLAIM_CACHE = 50_000;
const MAX_PENDING_CLAIMS = 200_000;
const OVER_LIMIT_MARK_MS = 60_000;
const NO_VITALS: RumVitals = {};

// ---------------------------------------------------------------- cardinality guard

interface HourGuard {
  /** Groups the registry admitted. */
  admitted: Set<string>;
  /** New groups seen since the last flush (counted under their own key until resolved). */
  pending: Set<string>;
  /** Groups being resolved by the running flush. */
  inflight: Set<string>;
  /** Groups the registry holds for this hour (at most the limit), as of the last resolution. */
  known: number;
}

/**
 * Cluster-wide guard: the first `limit` groups of each event-time hour (by registry sequence) get
 * their own series, later ones fold into `other`. Admission is decided in memory, optimistically,
 * and confirmed against the shared registry at flush time.
 */
export class LiveGuard implements Guard {
  readonly hours = new Map<number, HourGuard>();
  constructor(readonly limit: number) {}

  admit(hour: number, key: string): boolean {
    let h = this.hours.get(hour);
    if (!h) {
      h = { admitted: new Set(), pending: new Set(), inflight: new Set(), known: 0 };
      this.hours.set(hour, h);
    }
    if (h.admitted.has(key) || h.pending.has(key)) return true;
    if (h.inflight.has(key)) {
      h.pending.add(key);
      return true;
    }
    if (h.known + h.pending.size + h.inflight.size < this.limit) {
      h.pending.add(key);
      return true;
    }
    return false;
  }
}

export const groupHash = (key: string) => createHash('sha1').update(key).digest('base64url').slice(0, 16);

// ---------------------------------------------------------------- state

interface LiveDef {
  def: ResolvedDefinition;
  target: SampleTarget;
  guard: LiveGuard | null;
  agg: Aggregator;
}

interface PendingClaim {
  appId: string;
  key: string;
  what: string;
  rec: RumRecord;
}

export interface LiveStats {
  definitions: number;
  /** Events counted (weighted) since start. */
  events: number;
  /** Matching events too old to count live. */
  late: number;
  /** Events folded into `other` by the cardinality guard. */
  folded: number;
  samples: number;
  flushes: number;
  errors: number;
  claimDrops: number;
  lastFlushMs: number;
  /** The latest flush or RUM claim failure. */
  lastError: string | null;
}

interface LiveState {
  ctx: Ctx;
  tapName: string;
  defs: LiveDef[];
  logs: LiveDef[];
  spans: LiveDef[];
  rumDirect: Partial<Record<GenMetricRumEvent, LiveDef[]>>;
  rumViews: LiveDef[];
  rumVitals: LiveDef[];
  vitals: Set<GenMetricRumVital>;
  rumSessions: LiveDef[];
  retired: LiveDef[];
  claims: PendingClaim[];
  claimed: Lru<string, true>;
  unregister: (() => void) | null;
  chain: Promise<unknown>;
  lastReload: number;
  stopped: boolean;
  stats: LiveStats;
}

const STATES = new WeakMap<object, LiveState>();
let tapSeq = 0;

function newState(ctx: Ctx): LiveState {
  return {
    ctx,
    tapName: `genmetrics:${++tapSeq}`,
    defs: [],
    logs: [],
    spans: [],
    rumDirect: {},
    rumViews: [],
    rumVitals: [],
    vitals: new Set(),
    rumSessions: [],
    retired: [],
    claims: [],
    claimed: new Lru(CLAIM_CACHE),
    unregister: null,
    chain: Promise.resolve(),
    lastReload: 0,
    stopped: false,
    stats: { definitions: 0, events: 0, late: 0, folded: 0, samples: 0, flushes: 0, errors: 0, claimDrops: 0, lastFlushMs: 0, lastError: null },
  };
}

function liveDef(def: ResolvedDefinition): LiveDef {
  const guard = def.groupBy.length ? new LiveGuard(def.limit) : null;
  return {
    def,
    target: { name: def.name, tagKeys: def.shape.tagKeys, unit: def.unit, description: def.description },
    guard,
    agg: new Aggregator(def.shape.kind === 'distribution', def.shape.percentiles, guard),
  };
}

/** Routes definitions to the tap callbacks and (un)registers the tap so idle sources cost nothing. */
function install(st: LiveState, defs: LiveDef[]) {
  st.defs = defs;
  st.logs = defs.filter((d) => d.def.source === 'logs');
  st.spans = defs.filter((d) => d.def.source === 'spans');
  const rum = defs.filter((d) => d.def.source === 'rum');
  st.rumDirect = {};
  for (const d of rum) {
    const ev = d.def.shape.rumEvent!;
    if (ev === 'view' || ev === 'session') continue;
    (st.rumDirect[ev] ??= []).push(d);
  }
  st.rumViews = rum.filter((d) => d.def.shape.rumEvent === 'view' && !d.def.shape.rum!.vital);
  st.rumVitals = rum.filter((d) => d.def.shape.rumEvent === 'view' && !!d.def.shape.rum!.vital);
  st.vitals = new Set(st.rumVitals.map((d) => d.def.shape.rum!.vital!));
  st.rumSessions = rum.filter((d) => d.def.shape.rumEvent === 'session');
  st.stats.definitions = defs.length;

  if (st.stopped || !defs.length) {
    st.unregister?.();
    st.unregister = null;
    return;
  }
  const tap: Parameters<typeof registerIngestTap>[0] = { name: st.tapName, db: st.ctx.db };
  if (st.logs.length) tap.logs = (b) => tapLogs(st, b);
  if (st.spans.length) tap.spans = (b) => tapSpans(st, b);
  if (rum.length) tap.rum = (b) => tapRum(st, b);
  st.unregister = registerIngestTap(tap);
}

// ---------------------------------------------------------------- hot path

function tapLogs(st: LiveState, batch: LogTapBatch) {
  const now = Date.now();
  const hi = now + LIVE_FUTURE_MS;
  for (const d of st.logs) {
    const from = d.def.liveFrom;
    const lo = Math.max(from, now - LIVE_LATE_MS);
    const { match, value } = d.def.shape.log!;
    for (const l of batch.logs) {
      const t = l.timestamp;
      if (t < lo || t > hi) {
        if (t >= from && t < lo && (!match || match(l))) st.stats.late++;
        continue;
      }
      if (match && !match(l)) continue;
      let v = 0;
      if (value) {
        const x = value(l);
        if (x === null || !Number.isFinite(x)) continue;
        v = x;
      }
      addGrouped(d.agg, d.def.groupBy, l, readLog, t, v, 1);
      st.stats.events++;
    }
  }
}

function tapSpans(st: LiveState, batch: SpanTapBatch) {
  const now = Date.now();
  const hi = now + LIVE_FUTURE_MS;
  const w = batch.weight > 0 ? batch.weight : 1;
  const items = batch.spans as SpanItem[];
  for (const d of st.spans) {
    const shape = d.def.shape;
    const from = d.def.liveFrom;
    const lo = Math.max(from, now - LIVE_LATE_MS);
    const { match, value } = shape.span!;
    for (const item of items) {
      if (shape.entryOnly && !item.isEntry) continue;
      if (shape.errorsOnly && item.span.status !== 'error') continue;
      const t = item.span.startUs / 1000;
      if (t < lo || t > hi) {
        if (t >= from && t < lo && (!match || match(item))) st.stats.late += w;
        continue;
      }
      if (match && !match(item)) continue;
      let v = 0;
      if (value) {
        const x = value(item);
        if (x === null || !Number.isFinite(x)) continue;
        v = x;
      }
      addGrouped(d.agg, d.def.groupBy, item, readSpan, t, v, w);
      st.stats.events += w;
    }
  }
}

/** Counts one RUM record for a definition (filters, synthetic, time window, value). */
function addRum(st: LiveState, d: LiveDef, r: RumRecord, now: number) {
  const shape = d.def.shape;
  if (r.synthetic && !shape.includeSynthetic) return;
  const t = r.t;
  if (t < d.def.liveFrom || t > now + LIVE_FUTURE_MS) return;
  const { match, value } = shape.rum!;
  if (match && !match(r)) return;
  if (t < now - LIVE_LATE_MS) {
    st.stats.late++;
    return;
  }
  let v = 0;
  if (value) {
    const x = value(r);
    if (x === null || x === undefined || !Number.isFinite(x)) return;
    v = x;
  }
  addGrouped(d.agg, d.def.groupBy, r, readRumGroup, t, v, 1);
  st.stats.events++;
}

function claim(st: LiveState, appId: string, key: string, what: string, rec: RumRecord) {
  if (st.claims.length >= MAX_PENDING_CLAIMS) {
    st.stats.claimDrops++;
    return;
  }
  st.claims.push({ appId, key, what, rec });
}

function tapRum(st: LiveState, batch: RumTapBatch) {
  const now = Date.now();
  const sessions = st.rumSessions.length ? new Set<string>() : null;
  for (const { ev, t } of batch.events) {
    if (sessions && !sessions.has(ev.session_id)) {
      sessions.add(ev.session_id);
      if (!st.claimed.get(`${batch.appId}|${ev.session_id}|session`)) claim(st, batch.appId, ev.session_id, 'session', sessionRecord(batch, ev.session_id, t));
    }
    if (ev.type === 'view') {
      if (!st.rumViews.length && !st.vitals.size) continue;
      const base = `${batch.appId}|${ev.view_id}|`;
      const needView = st.rumViews.length > 0 && !st.claimed.get(`${base}view`);
      let vitals: GenMetricRumVital[] | null = null;
      for (const v of st.vitals) {
        const x = vitalOf(ev, v);
        if (x !== undefined && x !== null && !st.claimed.get(base + v)) (vitals ??= []).push(v);
      }
      if (!needView && !vitals) continue;
      const rec = rumRecord(batch, ev, t);
      if (needView) claim(st, batch.appId, ev.view_id, 'view', rec);
      if (vitals) for (const v of vitals) claim(st, batch.appId, ev.view_id, v, rec);
      continue;
    }
    const defs = st.rumDirect[ev.type];
    if (!defs) continue;
    const rec = rumRecord(batch, ev, t);
    for (const d of defs) addRum(st, d, rec, now);
  }
}

function vitalOf(ev: Extract<RumWireEvent, { type: 'view' }>, v: GenMetricRumVital): number | undefined {
  return v === 'loading_time' ? ev.loading_time : ev[v];
}

// ---------------------------------------------------------------- RUM records (mirror rum/ingest.ts rows)

function sessionRecord(b: RumTapBatch, sessionId: string, t: number): RumRecord {
  return {
    type: 'session',
    t,
    appId: b.appId,
    appName: b.appName,
    service: b.service,
    env: b.env,
    version: b.version,
    browser: b.browser,
    os: b.os,
    device: b.device,
    country: b.country,
    synthetic: b.synthetic,
    sessionId,
    viewId: null,
    kind: null,
    name: null,
    route: null,
    viewUrl: null,
    url: null,
    host: null,
    path: null,
    status: null,
    durationMs: null,
    frustration: null,
    attributes: {},
    vitals: NO_VITALS,
  };
}

/** The fields of the rum_events row ingest stores for a wire event. */
export function rumRecord(b: RumTapBatch, ev: RumWireEvent, t: number): RumRecord {
  const route = viewRoute(ev.view);
  const rec: RumRecord = {
    type: ev.type,
    t,
    appId: b.appId,
    appName: b.appName,
    service: b.service,
    env: b.env,
    version: b.version,
    browser: b.browser,
    os: b.os,
    device: b.device,
    country: b.country,
    synthetic: b.synthetic,
    sessionId: ev.session_id,
    viewId: ev.view_id,
    kind: null,
    name: null,
    route,
    viewUrl: ev.view.url,
    url: ev.view.url,
    host: null,
    path: null,
    status: null,
    durationMs: null,
    frustration: null,
    attributes: ev.attributes ?? {},
    vitals: NO_VITALS,
  };
  switch (ev.type) {
    case 'view':
      rec.kind = ev.loading_type ?? null;
      rec.name = ev.view.name ?? route;
      rec.path = urlParts(ev.view.url).path;
      rec.durationMs = ev.time_spent ?? null;
      rec.vitals = { lcp: ev.lcp, inp: ev.inp, cls: ev.cls, fcp: ev.fcp, ttfb: ev.ttfb, loading_time: ev.loading_time };
      if (ev.view.referrer) rec.attributes = { ...ev.attributes, referrer: ev.view.referrer };
      break;
    case 'action': {
      const a = ev.action;
      rec.kind = a.type;
      rec.name = a.name;
      rec.durationMs = a.duration ?? null;
      rec.frustration = a.frustration?.length ? [...new Set(a.frustration)] : null;
      if (a.target || (a.count && a.count > 1)) {
        rec.attributes = { ...ev.attributes, ...(a.target ? { target: a.target } : {}), ...(a.count && a.count > 1 ? { count: a.count } : {}) };
      }
      break;
    }
    case 'error': {
      const e = ev.error;
      const source = e.source ?? 'source';
      const type = e.type ?? (source === 'network' ? 'NetworkError' : 'Error');
      const { trace_id: _traceId, span_id: spanId, ...request } = e.resource ?? { url: '' };
      const resource = e.resource ? request : undefined;
      const { culprit } = errorFingerprint({ type, message: e.message, stack: e.stack, source, resource });
      rec.kind = source;
      rec.name = e.message;
      rec.status = e.resource?.status ?? null;
      rec.attributes = {
        ...ev.attributes,
        type,
        ...(e.stack ? { stack: e.stack } : {}),
        ...(e.handling ? { handling: e.handling } : {}),
        ...(resource ? { resource } : {}),
        ...(culprit ? { culprit } : {}),
        ...(spanId ? { spanId } : {}),
      };
      break;
    }
    case 'resource': {
      const r = ev.resource;
      const { host, path } = urlParts(r.url);
      const method = (r.method ?? 'GET').toUpperCase();
      const api = r.type === 'fetch' || r.type === 'xhr';
      rec.kind = r.type;
      rec.name = api ? `${method} ${normalizeRoute(path)}` : normalizeRoute(path);
      rec.url = r.url;
      rec.host = host;
      rec.path = path;
      rec.durationMs = r.duration;
      rec.status = r.status ?? null;
      rec.attributes = { ...ev.attributes, ...(api ? { method } : {}), ...(r.span_id ? { spanId: r.span_id } : {}), pageUrl: ev.view.url };
      break;
    }
    case 'long_task':
      rec.durationMs = ev.long_task.duration;
      rec.name = 'Long task';
      break;
  }
  return rec;
}

// ---------------------------------------------------------------- lifecycle

/** Starts live counting for this database (idempotent). */
export async function startGenMetrics(ctx: Ctx): Promise<void> {
  let st = STATES.get(ctx.db);
  if (!st) {
    st = newState(ctx);
    STATES.set(ctx.db, st);
  }
  st.stopped = false;
  await reloadGenMetrics(ctx);
}

/** Flushes what was counted and removes the taps. */
export async function stopGenMetrics(ctx: Ctx): Promise<void> {
  const st = STATES.get(ctx.db);
  if (!st) return;
  st.stopped = true;
  st.unregister?.();
  st.unregister = null;
  try {
    await flushGenMetrics(ctx);
  } catch (err) {
    ctx.log.warn('generated metrics: final flush failed', { error: errorMessage(err) });
  }
  STATES.delete(ctx.db);
}

/** Re-reads the enabled definitions (after an API change, and periodically for other instances). */
export async function reloadGenMetrics(ctx: Ctx): Promise<void> {
  const st = STATES.get(ctx.db);
  if (!st) return;
  st.lastReload = Date.now();
  const rows = await ctx.db
    .select()
    .from(genmetricDefinitions)
    .where(and(eq(genmetricDefinitions.enabled, true), isNull(genmetricDefinitions.deletedAt)));
  const current = new Map(st.defs.map((d) => [d.def.id, d]));
  const next: LiveDef[] = [];
  for (const row of rows) {
    const cur = current.get(row.id);
    if (cur && cur.def.version === row.version) {
      next.push(cur);
      continue;
    }
    const def = resolve(row);
    if (def) next.push(liveDef(def));
  }
  // Replaced, disabled and deleted definitions keep what they counted until the next flush.
  const kept = new Set(next);
  for (const d of st.defs) if (!kept.has(d) && !d.agg.empty) st.retired.push(d);
  install(st, next);
}

export function genMetricsLiveStats(ctx: Pick<Ctx, 'db'>): LiveStats | null {
  const st = STATES.get(ctx.db);
  return st ? { ...st.stats } : null;
}

/** The flush loop body: reloads definitions every 30 s, then flushes. */
export async function genMetricsTick(ctx: Ctx): Promise<void> {
  const st = STATES.get(ctx.db);
  if (!st || st.stopped) return;
  if (Date.now() - st.lastReload >= RELOAD_MS) await reloadGenMetrics(ctx);
  await flushGenMetrics(ctx);
}

// ---------------------------------------------------------------- flush

export interface FlushResult {
  samples: number;
  folded: number;
  claims: number;
}

export interface UsageRow {
  definitionId: string;
  hour: Date;
  events: number;
  samples: number;
  series: number;
  folded: number;
}

/** Writes everything counted so far. Flushes are serialized per database. */
export function flushGenMetrics(ctx: Ctx, opts: { now?: number } = {}): Promise<FlushResult> {
  const st = STATES.get(ctx.db);
  if (!st) return Promise.resolve({ samples: 0, folded: 0, claims: 0 });
  const go = () => doFlush(st, opts.now ?? Date.now());
  const run = st.chain.then(go, go);
  st.chain = run.catch(() => undefined);
  return run;
}

async function doFlush(st: LiveState, now: number): Promise<FlushResult> {
  const ctx = st.ctx;
  const started = Date.now();
  const claims = await claimRum(st, now);

  const work = [...st.defs, ...st.retired];
  st.retired = [];
  const swapped: Array<{ d: LiveDef; agg: Aggregator }> = [];
  for (const d of work) {
    if (d.agg.empty) continue;
    const agg = d.agg;
    d.agg = new Aggregator(agg.distribution, agg.percentiles, d.guard);
    if (d.guard) {
      for (const h of d.guard.hours.values()) {
        if (!h.pending.size) continue;
        h.inflight = h.pending;
        h.pending = new Set();
      }
    }
    swapped.push({ d, agg });
  }
  if (!swapped.length) {
    pruneGuards(st, now);
    st.stats.flushes++;
    st.stats.lastFlushMs = Date.now() - started;
    return { samples: 0, folded: 0, claims };
  }

  let folded = 0;
  let samples = 0;
  try {
    const rejected = new Map<LiveDef, number>();
    for (const { d, agg } of swapped) if (d.guard) rejected.set(d, await resolveGuard(ctx, d, agg));
    const all: MetricSampleInput[] = [];
    const usage: UsageRow[] = [];
    const overLimit: string[] = [];
    for (const { d, agg } of swapped) {
      for (const x of toSamples(d.target, agg)) all.push(x);
      let defFolded = 0;
      for (const [hour, u] of usageByHour(agg)) {
        const h = d.guard?.hours.get(hour);
        const series = Math.max(u.groups, h ? h.known + (u.folded > 0 ? 1 : 0) : 0);
        usage.push({ definitionId: d.def.id, hour: new Date(hour), events: Math.round(u.events), samples: u.samples, series, folded: Math.round(u.folded) });
        defFolded += u.folded;
      }
      folded += defFolded;
      if (defFolded > 0 || (rejected.get(d) ?? 0) > 0) overLimit.push(d.def.id);
    }
    // No transaction: the metric store keeps its series cache per database handle, and points merge
    // additively, so a flush that fails part-way loses (never duplicates) counts.
    for (const part of chunk(all, 5000)) {
      const res = await ingestMetrics(ctx, part, { now, maxPastMs: LIVE_LATE_MS + HOUR_MS, maxFutureMs: LIVE_FUTURE_MS + 60_000 });
      samples += res.accepted;
    }
    await upsertUsage(ctx.db, usage);
    if (overLimit.length) await markOverLimit(ctx.db, overLimit, now);
    st.stats.samples += samples;
    st.stats.folded += folded;
    st.stats.flushes++;
  } catch (err) {
    st.stats.errors++;
    st.stats.lastError = errorMessage(err);
    ctx.log.warn('generated metrics: flush failed; the counts of this interval are lost', { error: errorMessage(err) });
  } finally {
    pruneGuards(st, now);
    st.stats.lastFlushMs = Date.now() - started;
  }
  return { samples, folded, claims };
}

export async function upsertUsage(db: DB, usage: UsageRow[]): Promise<void> {
  // Retired versions of a definition flush alongside the current one: one row per (definition,
  // hour), since an upsert cannot update the same row twice.
  const merged = new Map<string, UsageRow>();
  for (const u of usage) {
    const key = `${u.definitionId}|${u.hour.getTime()}`;
    const m = merged.get(key);
    if (!m) merged.set(key, { ...u });
    else {
      m.events += u.events;
      m.samples += u.samples;
      m.series = Math.max(m.series, u.series);
      m.folded += u.folded;
    }
  }
  for (const part of chunk([...merged.values()], 500)) {
    await db
      .insert(genmetricUsage)
      .values(part)
      .onConflictDoUpdate({
        target: [genmetricUsage.definitionId, genmetricUsage.hour],
        set: {
          events: sql`${genmetricUsage.events} + excluded.events`,
          samples: sql`${genmetricUsage.samples} + excluded.samples`,
          series: sql`greatest(${genmetricUsage.series}, excluded.series)`,
          folded: sql`${genmetricUsage.folded} + excluded.folded`,
        },
      });
  }
}

/** Records that a definition folded groups into `other` (at most once a minute per definition). */
export async function markOverLimit(db: DB, ids: string[], now: number): Promise<void> {
  await db
    .update(genmetricDefinitions)
    .set({ overLimitAt: new Date(now) })
    .where(
      and(
        inArray(genmetricDefinitions.id, ids),
        sql`(${genmetricDefinitions.overLimitAt} is null or ${genmetricDefinitions.overLimitAt} < ${new Date(now - OVER_LIMIT_MARK_MS)})`,
      ),
    );
}

/**
 * Confirms the groups admitted optimistically since the last flush against the shared registry and
 * folds the ones that came after the limit into `other`. Returns the number of groups rejected.
 */
async function resolveGuard(ctx: Ctx, d: LiveDef, agg: Aggregator): Promise<number> {
  const guard = d.guard!;
  let rejected = 0;
  for (const [hour, h] of guard.hours) {
    if (!h.inflight.size) continue;
    const keys = [...h.inflight];
    const { admitted, known } = await registerGroups(ctx.db, d.def, hour, keys.map(groupHash), guard.limit);
    h.known = known;
    const thisHour = new Set([hour]);
    keys.forEach((key, i) => {
      if (admitted[i]) {
        h.admitted.add(key);
        h.pending.delete(key);
      } else {
        agg.fold(key, thisHour);
        rejected++;
      }
    });
    h.inflight = new Set();
  }
  return rejected;
}

/**
 * Adds group hashes to the registry of a definition's hour and tells which of them are among the
 * first `limit` groups registered (by any instance, live or backfill). `known` is the number of
 * registered groups, capped at the limit.
 */
export async function registerGroups(
  db: DB,
  def: { id: string; version: number },
  hour: number,
  hashes: string[],
  limit: number,
): Promise<{ admitted: boolean[]; known: number }> {
  const hourDate = new Date(hour);
  for (const part of chunk([...new Set(hashes)], 1000)) {
    await db
      .insert(genmetricSeries)
      .values(part.map((groupHash) => ({ definitionId: def.id, version: def.version, hour: hourDate, groupHash })))
      .onConflictDoNothing();
  }
  const where = sql`definition_id = ${def.id} and version = ${def.version} and hour = ${hourDate}`;
  const [stat] = await query<{ threshold: string | number | null; n: string | number }>(
    { db },
    sql`select
          (select seq from genmetric_series where ${where} order by seq offset ${limit - 1} limit 1) as threshold,
          (select count(*) from (select 1 from genmetric_series where ${where} limit ${limit}) x) as n`,
  );
  const known = Number(stat?.n ?? 0);
  if (stat?.threshold === null || stat?.threshold === undefined) return { admitted: hashes.map(() => true), known };
  const threshold = Number(stat.threshold);
  const ok = new Set<string>();
  for (const part of chunk([...new Set(hashes)], 1000)) {
    const rows = await query<{ group_hash: string }>(
      { db },
      sql`select group_hash from genmetric_series where ${where} and seq <= ${threshold}
          and group_hash in (${sql.join(part.map((h) => sql`${h}`), sql`, `)})`,
    );
    for (const r of rows) ok.add(r.group_hash);
  }
  return { admitted: hashes.map((h) => ok.has(h)), known };
}

function pruneGuards(st: LiveState, now: number) {
  const cutoff = now - GUARD_KEEP_MS;
  for (const d of st.defs) {
    if (!d.guard) continue;
    for (const hour of d.guard.hours.keys()) if (hour + HOUR_MS < cutoff) d.guard.hours.delete(hour);
  }
}

/**
 * Claims the RUM views, sessions and vitals seen since the last flush. Only the instance whose
 * insert wins counts them, so views re-sent while they update (and sessions spanning many batches
 * and instances) count once.
 */
async function claimRum(st: LiveState, now: number): Promise<number> {
  if (!st.claims.length) return 0;
  const pending = st.claims;
  st.claims = [];
  const fresh = new Map<string, PendingClaim>();
  for (const c of pending) {
    const k = `${c.appId}|${c.key}|${c.what}`;
    if (!fresh.has(k) && !st.claimed.get(k)) fresh.set(k, c);
  }
  let won = 0;
  try {
    for (const part of chunk([...fresh.values()], 500)) {
      const rows = await st.ctx.db
        .insert(genmetricRumClaims)
        .values(part.map((c) => ({ appId: c.appId, key: c.key, what: c.what })))
        .onConflictDoNothing()
        .returning({ appId: genmetricRumClaims.appId, key: genmetricRumClaims.key, what: genmetricRumClaims.what });
      for (const c of part) st.claimed.set(`${c.appId}|${c.key}|${c.what}`, true);
      const wins = rows.map((r) => fresh.get(`${r.appId}|${r.key}|${r.what}`)).filter((c): c is PendingClaim => !!c);
      await sessionStarts(st.ctx.db, wins);
      for (const c of wins) {
        won++;
        const defs = c.what === 'session' ? st.rumSessions : c.what === 'view' ? st.rumViews : st.rumVitals.filter((d) => d.def.shape.rum!.vital === c.what);
        for (const d of defs) addRum(st, d, c.rec, now);
      }
    }
  } catch (err) {
    st.stats.errors++;
    st.stats.lastError = errorMessage(err);
    st.ctx.log.warn('generated metrics: RUM claims failed', { error: errorMessage(err) });
  }
  return won;
}

/**
 * A session counts at its start (as rum_sessions records it), not when this instance first saw it, so
 * a session that began before a definition's live start is left to the backfill.
 */
async function sessionStarts(db: DB, wins: PendingClaim[]): Promise<void> {
  const byApp = new Map<string, PendingClaim[]>();
  for (const c of wins) {
    if (c.what !== 'session') continue;
    const list = byApp.get(c.appId);
    if (list) list.push(c);
    else byApp.set(c.appId, [c]);
  }
  for (const [appId, list] of byApp) {
    const rows = await db
      .select({ id: rumSessions.id, startedAt: rumSessions.startedAt })
      .from(rumSessions)
      .where(and(eq(rumSessions.appId, appId), inArray(rumSessions.id, list.map((c) => c.key))));
    const starts = new Map(rows.map((r) => [r.id, new Date(r.startedAt).getTime()]));
    for (const c of list) {
      const start = starts.get(c.key);
      if (start !== undefined && start < c.rec.t) c.rec.t = start;
    }
  }
}
