// The Datadog-compatible RUM intake. Every event is resolved to an app (by client token, or by its
// `application.id` with an ingest key or for apps that accept that), stored in RUM (sessions,
// views, actions, resources, errors) and, for mobile SDK traffic, kept as mobile facts: sessions
// with their crash state, screens with their vitals, app starts, releases and crashes, which are
// symbolicated with the uploaded symbol files and grouped into issues.
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { mobileAppStarts, mobileCrashes, mobileIssues, mobileReleases, mobileSessions, mobileViews, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import type { BinaryImage, CrashKind, MobileFrame, MobilePlatform, MobileThread, SymbolicationState } from '../../shared/mobile';
import { RUM_LIMITS } from '../../shared/rum';
import { recordChangeEvents } from '../intake/changes';
import type { IntakePrincipal } from '../intake/keys';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { ingestRumBatch, sessionSampled } from '../rum/ingest';
import type { RumBatch } from '../rum/wire';
import { appByApplicationId, autoCreateApp, ensureMobileRow, recordApplicationId, type ResolvedApp } from './apps';
import {
  type AppStartFact,
  appStartFact,
  type ClientInfo,
  clientInfo,
  type CrashFact,
  crashFact,
  crashTypeOf,
  type DdEvent,
  isSyntheticEvent,
  mobilePlatformOf,
  normalizeDdEvent,
  toWireEvent,
  type ViewFact,
  viewFact,
} from './ddrum';
import { crashFingerprint } from './fingerprint';
import { regroupCrash, upsertIssue } from './issues';
import { type CrashInput, symbolicateCrash, type SymbolResolver } from './stack';
import { createSymbolResolver, setCrashResymbolicator } from './symbols';

type Obj = Record<string, unknown>;

/** How the request was authenticated. */
export type IntakeAuth =
  /** A RUM client token (`vrc_…`): every event belongs to its app. */
  | { mode: 'token'; app: ResolvedApp }
  /** An ingest or API key: events resolve by `application.id`; unknown mobile apps are created. */
  | { mode: 'key'; principal: IntakePrincipal }
  /** No Opsvorn credential (e.g. a Datadog `pub…` token): only mobile apps that accept their application id alone. */
  | { mode: 'open' };

export interface DdIngestOptions {
  auth: IntakeAuth;
  /** `ddsource` query parameter. */
  source?: string | null;
  /** `ddtags` query parameter. */
  tags?: string | null;
  userAgent?: string | null;
  country?: string | null;
  now?: number;
}

export interface DdIngestResult {
  accepted: number;
  rejected: number;
  /** Valid events not stored: sampled out, too old, or of a type Opsvorn does not keep (SDK telemetry). */
  dropped: number;
  errors?: string[];
}

/** RUM keeps events up to a day old (mobile SDKs upload batches stored while offline). */
export const RUM_MAX_AGE_MS = 24 * 3600_000;
/** Crash reports are sent on the next launch, which can be days later. */
export const CRASH_MAX_AGE_MS = 7 * 24 * 3600_000;
const START_DEDUPE_MS = 10_000;
const MAX_BUILDS = 50;
const MAX_THREAD_STACKS = 512 * 1024;
const METRIC_BUCKET_MS = 10_000;
const CHUNK = 500;
const IGNORED_TYPES = new Set(['telemetry', 'view_update']);

const json = <T>(v: T) => v as unknown as Obj[];

/** ios | android for symbol scoping (React Native bundles are uploaded per OS). */
export function osFamily(os: string | null | undefined, platform: string | null | undefined): 'ios' | 'android' | null {
  const s = (os ?? '').toLowerCase();
  if (s.includes('android')) return 'android';
  if (/ios|ipados|tvos|watchos|visionos|mac/.test(s)) return 'ios';
  if (platform === 'ios' || platform === 'android') return platform;
  return null;
}

// ---------------------------------------------------------------------------- app resolution

type Resolution = { app: ResolvedApp; platform: MobilePlatform | null } | { error: HttpError };

class AppResolver {
  private readonly lookups = new Map<string, Promise<ResolvedApp | HttpError>>();
  private readonly recorded = new Set<string>();

  constructor(
    private readonly ctx: Ctx,
    private readonly auth: IntakeAuth,
  ) {}

  async resolve(e: DdEvent): Promise<Resolution> {
    const platform = mobilePlatformOf(e.source);
    if (this.auth.mode === 'token') {
      const app = this.auth.app;
      if (platform && !app.mobile) await ensureMobileRow(this.ctx, app, platform);
      if (platform && e.applicationId && e.applicationId !== app.rum.id && !this.recorded.has(e.applicationId)) {
        this.recorded.add(e.applicationId);
        await recordApplicationId(this.ctx, app, e.applicationId);
      }
      return { app, platform };
    }
    if (!e.applicationId) {
      return { error: new HttpError(401, `${e.type}: missing "application.id" (send the app's client token, or its application id with an ingest key)`) };
    }
    const key = `${e.applicationId}|${platform ?? 'browser'}`;
    let pending = this.lookups.get(key);
    if (!pending) {
      pending = this.lookup(e, platform);
      this.lookups.set(key, pending);
    }
    const res = await pending;
    return res instanceof HttpError ? { error: res } : { app: res, platform };
  }

  private async lookup(e: DdEvent, platform: MobilePlatform | null): Promise<ResolvedApp | HttpError> {
    const id = e.applicationId!;
    const found = await appByApplicationId(this.ctx, id);
    if (this.auth.mode === 'key') {
      if (found) {
        if (platform && !found.mobile) await ensureMobileRow(this.ctx, found, platform);
        return found;
      }
      if (!platform) return new HttpError(403, `Unknown RUM application "${id}": create it in Opsvorn (RUM → Applications) or send its client token`);
      return autoCreateApp(this.ctx, id, { service: e.service, env: e.env, platform, userId: this.auth.principal.userId });
    }
    if (!platform) return new HttpError(401, 'Browser events need the RUM application\'s client token ("vrc_…") as clientToken');
    if (!found?.mobile) {
      return new HttpError(401, `Unknown application "${id}": add it to a mobile app in Opsvorn (Mobile → app settings → Datadog application ids) or use the app's client token`);
    }
    if (found.mobile.requireToken) return new HttpError(401, `The app "${found.rum.name}" only accepts events that carry its client token`);
    return found;
  }
}

// ---------------------------------------------------------------------------- metrics

class MetricBag {
  private readonly samples = new Map<string, MetricSampleInput>();

  count(name: string, t: number, tags: Record<string, string>, n = 1) {
    if (n > 0) this.sample(name, 'count', t, tags).value += n;
  }

  observe(name: string, t: number, tags: Record<string, string>, value: number, unit: string) {
    const s = this.sample(name, 'distribution', t, tags, unit);
    (s.observations ??= []).push(value);
    s.value = value;
  }

  private sample(name: string, kind: 'count' | 'distribution', t: number, tags: Record<string, string>, unit: string | null = null) {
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

// ---------------------------------------------------------------------------- entry point

interface Item {
  e: DdEvent;
  platform: MobilePlatform | null;
  synthetic: boolean;
  crash: CrashFact | null;
  /** Event time clamped to now. */
  t: number;
}

/** Stores a Datadog RUM payload (already split into JSON events). DB errors propagate. */
export async function ingestDatadogRum(ctx: Ctx, raws: Obj[], opts: DdIngestOptions): Promise<DdIngestResult> {
  const now = opts.now ?? Date.now();
  const result: DdIngestResult = { accepted: 0, rejected: 0, dropped: 0 };
  const errors: string[] = [];
  const fail = (msg: string) => {
    result.rejected++;
    if (errors.length < 10 && !errors.includes(msg)) errors.push(msg);
  };
  let denied: HttpError | null = null;
  const resolver = new AppResolver(ctx, opts.auth);
  const crashMaxAge = Math.min(CRASH_MAX_AGE_MS, ctx.config.rumRetentionDays * 86_400_000);
  const perApp = new Map<string, { app: ResolvedApp; items: Item[] }>();

  for (const raw of raws) {
    const e = normalizeDdEvent(raw, { source: opts.source, tags: opts.tags });
    if (typeof e === 'string') {
      fail(e);
      continue;
    }
    if (IGNORED_TYPES.has(e.type)) {
      result.dropped++;
      continue;
    }
    const res = await resolver.resolve(e);
    if ('error' in res) {
      denied ??= res.error;
      fail(res.error.message);
      continue;
    }
    const { app, platform } = res;
    const synthetic = isSyntheticEvent(e);
    const crash = platform ? crashFact(e) : null;
    const t = Math.min(now, e.ts);
    if (now - t > (crash ? crashMaxAge : RUM_MAX_AGE_MS) || (!synthetic && !sessionSampled(e.sessionId, app.rum.sessionSampleRate))) {
      result.dropped++;
      continue;
    }
    let group = perApp.get(app.rum.id);
    if (!group) perApp.set(app.rum.id, (group = { app, items: [] }));
    group.items.push({ e, platform, synthetic, crash, t });
    result.accepted++;
  }

  if (!result.accepted && !result.dropped && denied) throw denied;
  for (const { app, items } of perApp.values()) {
    const rum = await storeRum(ctx, app, items, opts, now);
    result.rejected += rum.rejected;
    result.accepted = Math.max(0, result.accepted - rum.rejected);
    for (const err of rum.errors) if (errors.length < 10 && !errors.includes(err)) errors.push(err);
    const mobile = items.filter((i) => i.platform);
    if (mobile.length) await storeMobileFacts(ctx, app, mobile, opts.country ?? null, now);
  }
  if (errors.length) result.errors = errors;
  return result;
}

// ---------------------------------------------------------------------------- RUM

async function storeRum(ctx: Ctx, app: ResolvedApp, items: Item[], opts: DdIngestOptions, now: number): Promise<{ rejected: number; errors: string[] }> {
  const groups = new Map<string, { batch: Omit<RumBatch, 'events'>; client: ClientInfo | undefined; events: Obj[] }>();
  for (const it of items) {
    if (now - it.t > RUM_MAX_AGE_MS) continue;
    const wire = toWireEvent(it.e);
    if (!wire) continue;
    const e = it.e;
    const client = it.platform ? clientInfo(e, it.platform) : undefined;
    const key = JSON.stringify([e.service, e.env, e.version, e.userId, e.userName, e.userEmail, it.synthetic, client]);
    let g = groups.get(key);
    if (!g) {
      const user = e.userId || e.userName || e.userEmail ? { id: e.userId ?? undefined, name: e.userName ?? undefined, email: e.userEmail ?? undefined } : undefined;
      g = {
        batch: { service: e.service ?? undefined, env: e.env ?? undefined, version: e.version ?? undefined, user, synthetic: it.synthetic || undefined },
        client,
        events: [],
      };
      groups.set(key, g);
    }
    g.events.push(wire);
  }
  let rejected = 0;
  const errors: string[] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.events.length; i += RUM_LIMITS.batchEvents) {
      const res = await ingestRumBatch(
        ctx,
        app.rum,
        { ...g.batch, events: g.events.slice(i, i + RUM_LIMITS.batchEvents) },
        { userAgent: opts.userAgent ?? null, country: opts.country ?? null, now, maxAgeMs: RUM_MAX_AGE_MS, client: g.client },
      );
      rejected += res.rejected;
      for (const err of res.errors ?? []) if (errors.length < 5) errors.push(err);
    }
  }
  return { rejected, errors };
}

// ---------------------------------------------------------------------------- mobile facts

interface SessionFold {
  id: string;
  start: number;
  end: number;
  env: string | null;
  version: string | null;
  build: string | null;
  os: string | null;
  osVersion: string | null;
  deviceModel: string | null;
  deviceBrand: string | null;
  deviceType: string | null;
  userId: string | null;
  synthetic: boolean;
  crashed: boolean;
  crashes: number;
  anrs: number;
  hangs: number;
  errors: number;
  views: number;
}

function newFold(e: DdEvent, t: number, synthetic: boolean): SessionFold {
  return {
    id: e.sessionId,
    start: t,
    end: t,
    env: e.env,
    version: e.version,
    build: e.build,
    os: e.os,
    osVersion: e.osVersion,
    deviceModel: e.deviceModel,
    deviceBrand: e.deviceBrand,
    deviceType: e.deviceType?.toLowerCase() ?? null,
    userId: e.userId,
    synthetic,
    crashed: false,
    crashes: 0,
    anrs: 0,
    hangs: 0,
    errors: 0,
    views: 0,
  };
}

async function storeMobileFacts(ctx: Ctx, app: ResolvedApp, items: Item[], country: string | null, now: number): Promise<void> {
  const appId = app.rum.id;
  const platform = app.mobile?.platform ?? items[0]!.platform ?? 'other';
  const sessions = new Map<string, SessionFold>();
  const views = new Map<string, { fact: ViewFact; e: DdEvent }>();
  const starts: Array<{ fact: AppStartFact; e: DdEvent; vital: boolean }> = [];
  const crashes: Array<{ e: DdEvent; crash: CrashFact; synthetic: boolean }> = [];
  const releases = new Map<string, { first: number; last: number; builds: Set<string>; env: string | null; synthetic: boolean }>();

  for (const it of items) {
    const { e, t } = it;
    let s = sessions.get(e.sessionId);
    if (!s) sessions.set(e.sessionId, (s = newFold(e, t, it.synthetic)));
    const vf = viewFact(e);
    const end = vf?.timeSpentMs ? Math.min(now, t + Math.round(vf.timeSpentMs)) : t;
    s.start = Math.min(s.start, t);
    s.end = Math.max(s.end, end);
    s.version ??= e.version;
    s.build ??= e.build;
    s.userId = e.userId ?? s.userId;
    if (vf) {
      const prev = views.get(vf.viewId);
      if (!prev || vf.documentVersion > prev.fact.documentVersion || (vf.documentVersion === prev.fact.documentVersion && vf.ts >= prev.fact.ts)) views.set(vf.viewId, { fact: vf, e });
    }
    const start = appStartFact(e);
    if (start) starts.push({ fact: { ...start, ts: Math.min(now, start.ts) }, e, vital: e.type === 'vital' });
    if (it.crash) crashes.push({ e, crash: it.crash, synthetic: it.synthetic });
    else if (e.type === 'error') s.errors++;
    if (e.version) {
      let r = releases.get(e.version);
      if (!r) releases.set(e.version, (r = { first: t, last: t, builds: new Set(), env: e.env, synthetic: it.synthetic }));
      r.first = Math.min(r.first, t);
      r.last = Math.max(r.last, t);
      r.synthetic &&= it.synthetic;
      if (e.build && r.builds.size < MAX_BUILDS) r.builds.add(e.build);
    }
  }

  const metrics = new MetricBag();
  const tagsOf = (e: { version: string | null; env: string | null }, extra: Record<string, string> = {}) => {
    const tags: Record<string, string> = { app: app.rum.name, service: app.rum.service, env: e.env ?? app.rum.env, platform };
    if (e.version) tags.version = e.version;
    return { ...tags, ...extra };
  };
  const metricWorthy = (t: number, synthetic: boolean) => !synthetic && now - t <= RUM_MAX_AGE_MS;

  // ---- screens and their vitals
  const viewList = [...views.values()].sort((a, b) => (a.fact.viewId < b.fact.viewId ? -1 : 1));
  for (let i = 0; i < viewList.length; i += CHUNK) {
    const part = viewList.slice(i, i + CHUNK);
    const before = new Map<string, { frozen: number; slow: number; doc: number }>();
    const existing = await ctx.db
      .select({ viewId: mobileViews.viewId, frozen: mobileViews.frozenFrames, slow: mobileViews.slowFrames, doc: mobileViews.documentVersion })
      .from(mobileViews)
      .where(and(eq(mobileViews.appId, appId), inArray(mobileViews.viewId, part.map((v) => v.fact.viewId))));
    for (const r of existing) before.set(r.viewId, r);
    const written = await ctx.db
      .insert(mobileViews)
      .values(
        part.map(({ fact: v, e }) => ({
          appId,
          viewId: v.viewId,
          sessionId: v.sessionId,
          ts: new Date(Math.min(now, v.ts)),
          name: v.name,
          version: e.version,
          os: e.os,
          osVersion: e.osVersion,
          deviceModel: e.deviceModel,
          deviceType: e.deviceType?.toLowerCase() ?? null,
          country,
          documentVersion: v.documentVersion,
          timeSpentMs: v.timeSpentMs,
          loadingTimeMs: v.loadingTimeMs,
          frozenFrames: v.frozenFrames,
          slowFrames: v.slowFrames,
          refreshRateAvg: v.refreshRateAvg,
          refreshRateMin: v.refreshRateMin,
          cpuTicksPerSec: v.cpuTicksPerSec,
          memoryAvg: v.memoryAvg,
          memoryMax: v.memoryMax,
          crashCount: v.crashCount,
          errorCount: v.errorCount,
        })),
      )
      .onConflictDoUpdate({
        target: [mobileViews.appId, mobileViews.viewId],
        set: {
          ts: sql`least(${mobileViews.ts}, excluded.ts)`,
          name: sql`coalesce(excluded.name, ${mobileViews.name})`,
          version: sql`coalesce(${mobileViews.version}, excluded.version)`,
          documentVersion: sql`excluded.document_version`,
          timeSpentMs: sql`coalesce(excluded.time_spent_ms, ${mobileViews.timeSpentMs})`,
          loadingTimeMs: sql`coalesce(excluded.loading_time_ms, ${mobileViews.loadingTimeMs})`,
          frozenFrames: sql`greatest(excluded.frozen_frames, ${mobileViews.frozenFrames})`,
          slowFrames: sql`greatest(excluded.slow_frames, ${mobileViews.slowFrames})`,
          refreshRateAvg: sql`coalesce(excluded.refresh_rate_avg, ${mobileViews.refreshRateAvg})`,
          refreshRateMin: sql`coalesce(excluded.refresh_rate_min, ${mobileViews.refreshRateMin})`,
          cpuTicksPerSec: sql`coalesce(excluded.cpu_ticks_per_sec, ${mobileViews.cpuTicksPerSec})`,
          memoryAvg: sql`coalesce(excluded.memory_avg, ${mobileViews.memoryAvg})`,
          memoryMax: sql`coalesce(excluded.memory_max, ${mobileViews.memoryMax})`,
          crashCount: sql`greatest(excluded.crash_count, ${mobileViews.crashCount})`,
          errorCount: sql`greatest(excluded.error_count, ${mobileViews.errorCount})`,
        },
        setWhere: sql`excluded.document_version >= ${mobileViews.documentVersion}`,
      })
      .returning({ viewId: mobileViews.viewId, inserted: sql<boolean>`(xmax = 0)` });
    const fresh = new Set(written.filter((w) => w.inserted === true || String(w.inserted) === 'true').map((w) => w.viewId));
    const updated = new Set(written.map((w) => w.viewId));
    for (const { fact: v, e } of part) {
      if (fresh.has(v.viewId)) sessions.get(v.sessionId)!.views++;
      if (!updated.has(v.viewId)) continue;
      const prev = before.get(v.viewId);
      const synthetic = isSyntheticEvent(e);
      if (!metricWorthy(v.ts, synthetic)) continue;
      const tags = tagsOf(e);
      metrics.count('mobile.frozen_frames', v.ts, tags, Math.max(0, v.frozenFrames - (prev?.frozen ?? 0)));
      metrics.count('mobile.slow_frames', v.ts, tags, Math.max(0, v.slowFrames - (prev?.slow ?? 0)));
      if (!prev) metrics.count('mobile.views', v.ts, tags);
    }
  }

  // ---- crashes, ANRs and app hangs
  const stored = await storeCrashes(ctx, app, crashes, country, now);
  for (const c of stored) {
    const s = sessions.get(c.crash.sessionId);
    if (!s) continue;
    if (c.crash.fatal) {
      s.crashed = true;
      s.crashes++;
    }
    if (c.crash.kind === 'anr') s.anrs++;
    if (c.crash.kind === 'app_hang') s.hangs++;
    if (metricWorthy(c.crash.ts, c.synthetic)) metrics.count('mobile.crashes', c.crash.ts, tagsOf(c.e, { kind: c.crash.kind, fatal: String(c.crash.fatal) }));
  }

  // ---- sessions
  const sessionRows = [...sessions.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (let i = 0; i < sessionRows.length; i += CHUNK) {
    const part = sessionRows.slice(i, i + CHUNK);
    const written = await ctx.db
      .insert(mobileSessions)
      .values(
        part.map((s) => ({
          appId,
          id: s.id,
          startedAt: new Date(s.start),
          lastSeenAt: new Date(s.end),
          env: s.env,
          version: s.version,
          buildVersion: s.build,
          os: s.os,
          osVersion: s.osVersion,
          deviceModel: s.deviceModel,
          deviceBrand: s.deviceBrand,
          deviceType: s.deviceType,
          country,
          userId: s.userId,
          synthetic: s.synthetic,
          crashed: s.crashed,
          crashCount: s.crashes,
          anrCount: s.anrs,
          hangCount: s.hangs,
          errorCount: s.errors,
          viewCount: s.views,
        })),
      )
      .onConflictDoUpdate({
        target: [mobileSessions.appId, mobileSessions.id],
        set: {
          startedAt: sql`least(${mobileSessions.startedAt}, excluded.started_at)`,
          lastSeenAt: sql`greatest(${mobileSessions.lastSeenAt}, excluded.last_seen_at)`,
          env: sql`coalesce(${mobileSessions.env}, excluded.env)`,
          version: sql`coalesce(${mobileSessions.version}, excluded.version)`,
          buildVersion: sql`coalesce(${mobileSessions.buildVersion}, excluded.build_version)`,
          os: sql`coalesce(${mobileSessions.os}, excluded.os)`,
          osVersion: sql`coalesce(${mobileSessions.osVersion}, excluded.os_version)`,
          deviceModel: sql`coalesce(${mobileSessions.deviceModel}, excluded.device_model)`,
          deviceBrand: sql`coalesce(${mobileSessions.deviceBrand}, excluded.device_brand)`,
          deviceType: sql`coalesce(${mobileSessions.deviceType}, excluded.device_type)`,
          country: sql`coalesce(${mobileSessions.country}, excluded.country)`,
          userId: sql`coalesce(excluded.user_id, ${mobileSessions.userId})`,
          synthetic: sql`${mobileSessions.synthetic} or excluded.synthetic`,
          crashed: sql`${mobileSessions.crashed} or excluded.crashed`,
          crashCount: sql`${mobileSessions.crashCount} + excluded.crash_count`,
          anrCount: sql`${mobileSessions.anrCount} + excluded.anr_count`,
          hangCount: sql`${mobileSessions.hangCount} + excluded.hang_count`,
          errorCount: sql`${mobileSessions.errorCount} + excluded.error_count`,
          viewCount: sql`${mobileSessions.viewCount} + excluded.view_count`,
        },
      })
      .returning({ id: mobileSessions.id, inserted: sql<boolean>`(xmax = 0)` });
    for (const w of written) {
      if (w.inserted !== true && String(w.inserted) !== 'true') continue;
      const s = sessions.get(w.id)!;
      if (metricWorthy(s.start, s.synthetic)) metrics.count('mobile.sessions', s.start, tagsOf(s, s.os ? { os: s.os } : {}));
    }
  }

  // ---- app starts (prefer app-launch vitals over application_start actions for the same launch)
  const kept: typeof starts = [];
  for (const st of starts.sort((a, b) => a.fact.ts - b.fact.ts)) {
    const twin = kept.findIndex((k) => k.fact.sessionId === st.fact.sessionId && k.fact.startType === st.fact.startType && Math.abs(k.fact.ts - st.fact.ts) <= START_DEDUPE_MS);
    if (twin < 0) kept.push(st);
    else if (st.vital && !kept[twin]!.vital) kept[twin] = st;
  }
  if (kept.length) {
    const lo = new Date(Math.min(...kept.map((k) => k.fact.ts)) - START_DEDUPE_MS);
    const hi = new Date(Math.max(...kept.map((k) => k.fact.ts)) + START_DEDUPE_MS);
    const known = await ctx.db
      .select({ sessionId: mobileAppStarts.sessionId, startType: mobileAppStarts.startType, ts: mobileAppStarts.ts })
      .from(mobileAppStarts)
      .where(
        and(
          eq(mobileAppStarts.appId, appId),
          inArray(mobileAppStarts.sessionId, [...new Set(kept.map((k) => k.fact.sessionId))]),
          sql`${mobileAppStarts.ts} between ${lo.toISOString()}::timestamptz and ${hi.toISOString()}::timestamptz`,
        ),
      );
    const fresh = kept.filter(
      (k) => !known.some((r) => r.sessionId === k.fact.sessionId && r.startType === k.fact.startType && Math.abs(r.ts.getTime() - k.fact.ts) <= START_DEDUPE_MS),
    );
    if (fresh.length) {
      await ctx.db.insert(mobileAppStarts).values(
        fresh.map(({ fact, e }) => ({
          appId,
          sessionId: fact.sessionId,
          ts: new Date(fact.ts),
          startType: fact.startType,
          durationMs: fact.durationMs,
          version: e.version,
          os: e.os,
          osVersion: e.osVersion,
          deviceModel: e.deviceModel,
          country,
        })),
      );
      for (const { fact, e } of fresh) {
        if (!metricWorthy(fact.ts, isSyntheticEvent(e))) continue;
        metrics.observe('mobile.app_start.duration', fact.ts, tagsOf(e, { start_type: fact.startType, ...(e.os ? { os: e.os } : {}) }), fact.durationMs, 'millisecond');
      }
    }
  }

  // ---- releases (the first sighting of a version records a deployment event)
  const releaseRows = [...releases.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (releaseRows.length) {
    const written = await ctx.db
      .insert(mobileReleases)
      .values(releaseRows.map(([version, r]) => ({ appId, version, firstSeenAt: new Date(r.first), lastSeenAt: new Date(r.last), builds: [...r.builds] })))
      .onConflictDoUpdate({
        target: [mobileReleases.appId, mobileReleases.version],
        set: {
          firstSeenAt: sql`least(${mobileReleases.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`greatest(${mobileReleases.lastSeenAt}, excluded.last_seen_at)`,
          builds: sql`case when jsonb_array_length(${mobileReleases.builds}) >= ${MAX_BUILDS} or excluded.builds <@ ${mobileReleases.builds} then ${mobileReleases.builds}
            else (select coalesce(jsonb_agg(b), '[]'::jsonb) from (select distinct b from jsonb_array_elements_text(${mobileReleases.builds} || excluded.builds) as x(b) limit ${MAX_BUILDS}) s) end`,
        },
      })
      .returning({ version: mobileReleases.version, inserted: sql<boolean>`(xmax = 0)` });
    const events = written
      .filter((w) => w.inserted === true || String(w.inserted) === 'true')
      .map((w) => ({ version: w.version, r: releases.get(w.version)! }))
      .filter(({ r }) => !r.synthetic)
      .map(({ version, r }) => ({
        timestamp: r.first,
        kind: 'deployment' as const,
        title: `${app.rum.name} ${version} released`,
        text: `First session on version ${version}${r.builds.size ? ` (build ${[...r.builds].slice(0, 3).join(', ')})` : ''} of the ${platform} app.`,
        service: app.rum.service,
        env: r.env ?? app.rum.env,
        version,
        tags: { app: app.rum.name, platform },
        source: 'mobile',
        url: `/mobile/${appId}/releases`,
        alertType: 'info' as const,
        dedupKey: `mobile:${appId}:${version}`,
      }));
    if (events.length) {
      await recordChangeEvents(ctx, events).catch((err: unknown) => ctx.log.warn(`mobile: failed to record release events: ${errorMessage(err)}`));
    }
  }

  const samples = metrics.list();
  if (samples.length) await ingestMetrics(ctx, samples, { now, maxPastMs: RUM_MAX_AGE_MS + 60_000 });
}

// ---------------------------------------------------------------------------- crashes

interface StoredThread {
  name: string;
  crashed: boolean;
  state?: string | null;
  frames: MobileFrame[];
  /** The thread's stack as reported (absent when over the storage budget). */
  stack?: string;
  /** The thread's stack is the crash's main stack. */
  sameAsMain?: boolean;
}

/** Symbolicated threads plus the reported stacks needed to symbolicate them again later. */
function storedThreads(threads: MobileThread[], raw: CrashInput['threads'], mainStack: string): StoredThread[] {
  const input = raw ?? [];
  let budget = MAX_THREAD_STACKS;
  const order = input.map((_, i) => i).sort((a, b) => Number(!!input[b]?.crashed) - Number(!!input[a]?.crashed));
  const keep = new Set<number>();
  for (const i of order) {
    const stack = input[i]?.stack ?? '';
    if (!stack || stack === mainStack || stack.length > budget) continue;
    keep.add(i);
    budget -= stack.length;
  }
  return threads.map((t, i) => {
    const stack = input[i]?.stack ?? '';
    const out: StoredThread = { name: t.name, crashed: t.crashed, state: t.state ?? null, frames: t.frames };
    if (stack && stack === mainStack) out.sameAsMain = true;
    else if (keep.has(i)) out.stack = stack;
    return out;
  });
}

interface StoredCrash {
  e: DdEvent;
  crash: CrashFact;
  synthetic: boolean;
  id: number;
  issueId: string;
}

async function storeCrashes(ctx: Ctx, app: ResolvedApp, list: Array<{ e: DdEvent; crash: CrashFact; synthetic: boolean }>, country: string | null, now: number): Promise<StoredCrash[]> {
  if (!list.length) return [];
  const appId = app.rum.id;
  const seen = new Set<string>();
  const unique = list.filter(({ crash }) => {
    if (!crash.eventId) return true;
    if (seen.has(crash.eventId)) return false;
    seen.add(crash.eventId);
    return true;
  });
  const known = new Set<string>();
  const ids = [...seen];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const found = await ctx.db
      .select({ eventId: mobileCrashes.eventId })
      .from(mobileCrashes)
      .where(and(eq(mobileCrashes.appId, appId), inArray(mobileCrashes.eventId, ids.slice(i, i + CHUNK))));
    for (const f of found) known.add(f.eventId!);
  }

  const resolvers = new Map<string, SymbolResolver>();
  const stored: StoredCrash[] = [];
  for (const { e, crash, synthetic } of unique) {
    if (crash.eventId && known.has(crash.eventId)) continue;
    const service = e.service ?? app.rum.service;
    const os = osFamily(e.os, crash.platform);
    const scopeKey = JSON.stringify([service, e.version, e.build, os]);
    let resolver = resolvers.get(scopeKey);
    if (!resolver) resolvers.set(scopeKey, (resolver = createSymbolResolver(ctx, { service, version: e.version, build: e.build, os })));
    const input: CrashInput = {
      sourceType: crash.sourceType ?? crash.platform,
      stack: crash.stack,
      threads: crash.threads,
      binaryImages: crash.binaryImages,
      buildId: crash.buildId,
      arch: crash.arch,
    };
    const sym = await symbolicateCrash(input, resolver);
    const errorType = crashTypeOf(crash.kind, sym.errorType || crash.errorType);
    const message = (sym.message ?? crash.message).slice(0, 2000);
    const { fingerprint, culprit } = crashFingerprint({ kind: crash.kind, errorType, message, frames: sym.frames, custom: crash.fingerprint });
    const ts = new Date(Math.min(now, crash.ts));
    const [row] = await ctx.db
      .insert(mobileCrashes)
      .values({
        appId,
        eventId: crash.eventId,
        sessionId: crash.sessionId,
        viewId: crash.viewId,
        viewName: crash.viewName,
        ts,
        kind: crash.kind,
        fatal: crash.fatal,
        platform: crash.platform,
        sourceType: crash.sourceType,
        errorType,
        message,
        stack: crash.stack || null,
        symbolicatedStack: sym.text || null,
        threads: json(storedThreads(sym.threads, input.threads, crash.stack)),
        binaryImages: json(sym.binaryImages),
        meta: crash.meta,
        frames: json(sym.frames),
        symbolication: sym.status,
        missingSymbols: json(sym.missing),
        fingerprint,
        customFingerprint: crash.fingerprint,
        service,
        env: e.env,
        version: e.version,
        buildVersion: e.build,
        buildId: crash.buildId,
        os: e.os,
        osVersion: e.osVersion,
        deviceModel: e.deviceModel,
        deviceBrand: e.deviceBrand,
        deviceType: e.deviceType?.toLowerCase() ?? null,
        arch: crash.arch,
        country,
        userId: e.userId,
        state: crash.state,
      })
      .onConflictDoNothing()
      .returning({ id: mobileCrashes.id });
    if (!row) continue;
    const issue = await upsertIssue(ctx, { appId, fingerprint, kind: crash.kind, errorType, message, culprit, ts, version: e.version });
    await ctx.db.update(mobileCrashes).set({ issueId: issue.id }).where(eq(mobileCrashes.id, row.id));
    stored.push({ e, crash, synthetic, id: row.id, issueId: issue.id });
  }
  return stored;
}

// ---------------------------------------------------------------------------- late symbols

/** Key order and undefined members ignored: jsonb stores object keys in its own order. */
function canonicalJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalJson);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => [k, canonicalJson(o[k])]),
  );
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));

/** Symbolicates a stored crash again with the symbols uploaded since; moves it if its group changed. */
export async function resymbolicateStoredCrash(ctx: Ctx, crashId: number): Promise<{ updated: boolean; regrouped: boolean }> {
  const none = { updated: false, regrouped: false };
  const [row] = await ctx.db
    .select({ crash: mobileCrashes, appService: rumApps.service })
    .from(mobileCrashes)
    .innerJoin(rumApps, eq(rumApps.id, mobileCrashes.appId))
    .where(eq(mobileCrashes.id, crashId));
  if (!row) return none;
  const c = row.crash;
  const mainStack = c.stack ?? '';
  const threads = c.threads as unknown as StoredThread[];
  const input: CrashInput = {
    sourceType: c.sourceType ?? c.platform,
    stack: mainStack,
    threads: threads.map((t) => ({ name: t.name, crashed: t.crashed, state: t.state ?? null, stack: t.sameAsMain ? mainStack : (t.stack ?? '') })),
    binaryImages: (c.binaryImages as unknown as BinaryImage[]).map(({ symbolicated: _s, ...b }) => b),
    buildId: c.buildId,
    arch: c.arch,
  };
  const resolver = createSymbolResolver(ctx, { service: c.service ?? row.appService, version: c.version, build: c.buildVersion, os: osFamily(c.os, c.platform) });
  const sym = await symbolicateCrash(input, resolver);
  // Threads whose stack was not kept stay as they were.
  const nextThreads = storedThreads(sym.threads, input.threads, mainStack).map((t, i) => (input.threads?.[i]?.stack ? t : (threads[i] ?? t)));
  const changed = sym.status !== c.symbolication || sym.missing.length !== c.missingSymbols.length || !sameJson(sym.frames, c.frames);
  if (!changed) return none;
  const errorType = crashTypeOf(c.kind as CrashKind, sym.errorType || c.errorType);
  const message = (sym.message ?? c.message).slice(0, 2000);
  await ctx.db
    .update(mobileCrashes)
    .set({
      frames: json(sym.frames),
      threads: json(nextThreads),
      binaryImages: json(sym.binaryImages),
      symbolication: sym.status as SymbolicationState,
      missingSymbols: json(sym.missing),
      symbolicatedStack: sym.text || null,
      errorType,
      message,
    })
    .where(eq(mobileCrashes.id, c.id));
  const kind = c.kind as CrashKind;
  const { fingerprint, culprit } = crashFingerprint({ kind, errorType, message, frames: sym.frames, custom: c.customFingerprint });
  if (fingerprint === c.fingerprint) {
    // Same group: the issue shows the better frames if this is its latest crash.
    if (c.issueId) {
      await ctx.db
        .update(mobileIssues)
        .set({ culprit, errorType })
        .where(and(eq(mobileIssues.id, c.issueId), lte(mobileIssues.lastSeenAt, c.ts)));
    }
    return { updated: true, regrouped: false };
  }
  const outcome = await regroupCrash(ctx, { id: c.id, appId: c.appId, issueId: c.issueId, ts: c.ts, version: c.version }, { fingerprint, kind, errorType, message, culprit });
  return { updated: true, regrouped: outcome.id !== c.issueId };
}

setCrashResymbolicator(resymbolicateStoredCrash);
