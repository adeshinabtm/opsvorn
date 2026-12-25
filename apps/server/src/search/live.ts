// The live search index of one Opsvorn instance: every provider with a `documents` loader is loaded into
// an in-process trigram index and kept fresh by incremental refreshes (rows changed since the last
// one), periodic full sweeps (which drop deleted rows), change tokens and bus events. Searches answer
// from the index only while it is fresh; otherwise they query the providers directly.
import type { Ctx } from '../engine/context';
import type { StreamEvent } from '../shared/types';
import { InvertedIndex } from './inverted';
import { getSearchProvider, listSearchProviders, registryVersion } from './registry';
import type { IndexDoc, SearchProvider } from './types';

/** Re-read rows changed a little before the previous refresh (commit latency, clock drift). */
const OVERLAP_MS = 5_000;
/** The index answers searches only when it was refreshed this recently. */
export const READY_MS = 30_000;
/** A search older than this since the last refresh starts one in the background. */
export const REFRESH_MS = 5_000;
const DEFAULT_FULL_S = 120;
export const DEFAULT_MAX_DOCS = 10_000;
/** Bus events are batched into one refresh. */
const EVENT_DEBOUNCE_MS = 250;

export function globalMaxDocs(): number {
  const n = Number(process.env.OPSVORN_SEARCH_INDEX_MAX_DOCS);
  return Number.isFinite(n) && n >= 100 ? Math.trunc(n) : 50_000;
}

interface TypeState {
  provider: SearchProvider;
  /** When the last successful load of this type finished (0 = never). */
  loadedAt: number;
  fullAt: number;
  /** Rows changed before this instant are in the index. */
  watermark: number;
  complete: boolean;
  token?: string;
  needFull: boolean;
  error?: string;
}

interface LiveState {
  index: InvertedIndex;
  types: Map<string, TypeState>;
  version: number;
  chain: Promise<unknown>;
  queued: Promise<RefreshReport> | null;
  refreshedAt: number;
  refreshing: boolean;
  eventTypes: Set<string>;
  eventTimer: NodeJS.Timeout | null;
  unsubscribe: (() => void) | null;
  last: RefreshReport | null;
}

export interface RefreshReport {
  took: number;
  docs: number;
  types: { type: string; mode: 'full' | 'incremental'; loaded: number; removed: number; error?: string }[];
}

const states = new WeakMap<Ctx, LiveState>();

/** Entity types whose documents change with each kind of bus event. */
const EVENT_TYPES: Partial<Record<StreamEvent['type'], string[]>> = {
  monitor: ['monitor'],
  alert: ['alert', 'service'],
  incident: ['incident'],
};

function stateOf(ctx: Ctx): LiveState {
  let s = states.get(ctx);
  if (s) return s;
  const state: LiveState = {
    index: new InvertedIndex(),
    types: new Map(),
    version: -1,
    chain: Promise.resolve(),
    queued: null,
    refreshedAt: 0,
    refreshing: false,
    eventTypes: new Set(),
    eventTimer: null,
    unsubscribe: null,
    last: null,
  };
  state.unsubscribe = ctx.bus.subscribe((e) => {
    const types = EVENT_TYPES[e.type];
    if (!types || !state.refreshedAt) return;
    for (const t of types) state.eventTypes.add(t);
    if (state.eventTimer) return;
    state.eventTimer = setTimeout(() => {
      state.eventTimer = null;
      const pending = [...state.eventTypes];
      state.eventTypes.clear();
      void refreshSearchIndex(ctx, { types: pending }).catch(() => undefined);
    }, EVENT_DEBOUNCE_MS);
    state.eventTimer.unref?.();
  });
  states.set(ctx, state);
  return state;
}

export function searchIndex(ctx: Ctx): InvertedIndex {
  return stateOf(ctx).index;
}

const indexed = (p: SearchProvider) => typeof p.documents === 'function';

/** Adds state for newly registered (or replaced) providers and drops the documents of removed ones. */
function syncProviders(s: LiveState): void {
  const version = registryVersion();
  if (s.version === version) return;
  s.version = version;
  const live = new Map(listSearchProviders().filter(indexed).map((p) => [p.type, p]));
  for (const [type, st] of [...s.types]) {
    if (live.get(type) === st.provider) continue;
    s.types.delete(type);
    s.index.dropType(type);
  }
  for (const [type, provider] of live) {
    if (!s.types.has(type)) s.types.set(type, { provider, loadedAt: 0, fullAt: 0, watermark: 0, complete: false, needFull: true });
  }
}

/** True when searches of this type can be answered from the index. */
export function typeReady(ctx: Ctx, type: string, now = Date.now()): boolean {
  const st = states.get(ctx)?.types.get(type);
  return Boolean(st && st.loadedAt && now - st.loadedAt < READY_MS && getSearchProvider(type) === st.provider);
}

/** True when the index holds every document of the type (no cap was hit). */
export function typeComplete(ctx: Ctx, type: string): boolean {
  return Boolean(states.get(ctx)?.types.get(type)?.complete);
}

const maxDocsOf = (p: SearchProvider) => Math.max(1, Math.min(p.maxDocs ?? DEFAULT_MAX_DOCS, globalMaxDocs()));

async function refreshType(ctx: Ctx, s: LiveState, p: SearchProvider, st: TypeState, started: number, forceFull: boolean) {
  const max = maxDocsOf(p);
  let full = forceFull || st.needFull || !st.loadedAt || p.incremental === false || started - st.fullAt >= (p.fullEvery ?? DEFAULT_FULL_S) * 1000;
  let token: string | undefined;
  if (p.changeToken) {
    token = await p.changeToken(ctx);
    if (token !== st.token) full = true;
  }
  if (full) {
    const res = await p.documents!(ctx, { limit: max });
    const { added, removed } = s.index.replaceType(p.type, res.docs);
    st.complete = res.complete !== false;
    st.fullAt = started;
    st.needFull = false;
    st.token = token;
    st.watermark = started;
    return { mode: 'full' as const, loaded: added, removed };
  }
  const res = await p.documents!(ctx, { since: new Date(Math.max(0, st.watermark - OVERLAP_MS)), limit: max });
  let loaded = 0;
  for (const d of res.docs) if (s.index.upsert(p.type, d)) loaded++;
  // More changes than the cap: some were skipped, so reload everything next time.
  if (res.complete === false) st.needFull = true;
  const trimmed = s.index.trimType(p.type, max);
  if (trimmed) st.complete = false;
  st.watermark = started;
  return { mode: 'incremental' as const, loaded, removed: trimmed };
}

/** Keeps the whole index under the global cap by trimming the largest types (oldest documents first). */
function enforceGlobalCap(s: LiveState): void {
  const max = globalMaxDocs();
  let guard = 0;
  while (s.index.size > max && guard++ < 50) {
    let biggest = '';
    let count = 0;
    for (const t of s.index.typeNames()) {
      const c = s.index.count(t);
      if (c > count) [biggest, count] = [t, c];
    }
    if (!biggest) break;
    s.index.trimType(biggest, Math.max(0, count - Math.max(1, s.index.size - max, Math.ceil(count * 0.1))));
    const st = s.types.get(biggest);
    if (st) st.complete = false;
  }
}

async function runRefresh(ctx: Ctx, s: LiveState, opts: { full?: boolean; types?: string[] }): Promise<RefreshReport> {
  const t0 = Date.now();
  s.refreshing = true;
  try {
    syncProviders(s);
    const report: RefreshReport = { took: 0, docs: 0, types: [] };
    for (const [type, st] of s.types) {
      if (opts.types && !opts.types.includes(type)) continue;
      const p = st.provider;
      const started = Date.now();
      try {
        const r = await refreshType(ctx, s, p, st, started, Boolean(opts.full));
        st.loadedAt = Date.now();
        st.error = undefined;
        report.types.push({ type, ...r });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (st.error !== msg) ctx.log.warn(`search index: ${type} failed to load`, { error: msg });
        st.error = msg;
        report.types.push({ type, mode: 'full', loaded: 0, removed: 0, error: msg });
      }
    }
    enforceGlobalCap(s);
    if (!opts.types) s.refreshedAt = Date.now();
    report.took = Date.now() - t0;
    report.docs = s.index.size;
    s.last = report;
    return report;
  } finally {
    s.refreshing = false;
  }
}

/**
 * Refreshes the index (incrementally unless `full`), serialized with any refresh already running.
 * Concurrent plain refresh requests share one run.
 */
export function refreshSearchIndex(ctx: Ctx, opts: { full?: boolean; types?: string[] } = {}): Promise<RefreshReport> {
  const s = stateOf(ctx);
  const plain = !opts.full && !opts.types;
  if (plain && s.queued) return s.queued;
  const run: Promise<RefreshReport> = s.chain.then(() => {
    if (s.queued === run) s.queued = null;
    return runRefresh(ctx, s, opts);
  });
  if (plain) s.queued = run;
  s.chain = run.catch(() => undefined);
  return run;
}

/** Starts a background refresh when the index is older than REFRESH_MS (searches call this). */
export function nudgeSearchIndex(ctx: Ctx): void {
  const s = stateOf(ctx);
  if (s.refreshing || s.queued || Date.now() - s.refreshedAt < REFRESH_MS) return;
  void refreshSearchIndex(ctx).catch(() => undefined);
}

/** Removes one document right away (a deleted saved view), ahead of the next full sweep. */
export function removeFromSearchIndex(ctx: Ctx, type: string, id: string): void {
  states.get(ctx)?.index.remove(type, id);
}

/** Puts documents into the index right away (a saved view that was just created). */
export function upsertSearchDocs(ctx: Ctx, type: string, docs: IndexDoc[]): void {
  const s = states.get(ctx);
  if (!s?.types.get(type)?.loadedAt) return;
  for (const d of docs) s.index.upsert(type, d);
}

export interface IndexStatus {
  ready: boolean;
  refreshedAt: string | null;
  refreshing: boolean;
  docs: number;
  maxDocs: number;
  stats: ReturnType<InvertedIndex['stats']>;
  types: { type: string; docs: number; complete: boolean; loadedAt: string | null; fullAt: string | null; error?: string }[];
  lastRefreshMs: number | null;
}

export function searchIndexStatus(ctx: Ctx): IndexStatus {
  const s = stateOf(ctx);
  const iso = (t: number) => (t ? new Date(t).toISOString() : null);
  return {
    ready: Boolean(s.refreshedAt && Date.now() - s.refreshedAt < READY_MS),
    refreshedAt: iso(s.refreshedAt),
    refreshing: s.refreshing,
    docs: s.index.size,
    maxDocs: globalMaxDocs(),
    stats: s.index.stats(),
    types: [...s.types].map(([type, st]) => ({
      type,
      docs: s.index.count(type),
      complete: st.complete,
      loadedAt: iso(st.loadedAt),
      fullAt: iso(st.fullAt),
      ...(st.error ? { error: st.error } : {}),
    })),
    lastRefreshMs: s.last?.took ?? null,
  };
}

/** Stops listening to the bus (the index itself is garbage-collected with the context). */
export function disposeSearchIndex(ctx: Ctx): void {
  const s = states.get(ctx);
  if (!s) return;
  s.unsubscribe?.();
  if (s.eventTimer) clearTimeout(s.eventTimer);
  states.delete(ctx);
}
