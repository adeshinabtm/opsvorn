// The metering module's two hot-path hooks, kept free of database access so they cost a few map
// operations per batch:
//
// 1. `meterMetricWrite`, called at the top of `ingestMetrics` (telemetry/metrics/store.ts): counts
//    points per ingest key, samples which key each metric comes from, and applies Metrics without
//    Limits (tag allowlists and blocklists, percentile removal) and series caps. With no rules it
//    never touches individual samples.
// 2. `noteMetricQuery`, called by `runMetricQuery` (telemetry/metrics/query.ts): records which
//    metrics, tags and aggregations queries use, and warns about tags that are no longer indexed.
//
// Both are fail-open: any error is counted and the batch goes through unchanged. Rules come from an
// in-memory snapshot refreshed by the metering runtime (`setWriteRules`); counters are drained and
// written by the runtime's flush loop (`drainMeterState`). Caller objects are never mutated.
import { requestScope } from '../../lib/request-scope';
import type { MetricQueryNode, TagFilter } from '../../shared/metrics-query';
import { OVERFLOW_TAG, type MetricTagMode, type SeriesCapPolicy, type SeriesCapScope } from '../../shared/metering';
import { normalizeMetricName, normalizeTagKey, type MetricSampleInput } from '../metrics/store';

type Db = object;

/** One sample in this many is inspected to learn which ingest key sends which metric. */
export const KEY_SAMPLE_STRIDE = 32;
/** Cap trackers forget series that sent nothing for two windows. */
export const CAP_WINDOW_MS = 3_600_000;
const MAX_KEY_METRICS = 20_000;
const MAX_QUERY_METRICS = 5_000;
const MAX_QUERY_TAGS = 64;
const MAX_BLOCKED_TRACKED = 50_000;
const MAX_HIT_METRICS = 50;
const MAX_HIT_EXAMPLES = 5;
const MAX_NAME_CACHE = 10_000;
const MAX_DECISIONS = 1024;
const MAX_OBSERVATIONS = 10_000;

// ---------------------------------------------------------------- ingest key slot

let currentKey: string | null = null;

/**
 * Runs `fn` with `keyId` as the current ingest key. Metric writes made synchronously inside `fn`
 * (the intake path calls `writeMetrics` before its first await) are attributed to the key. HTTP
 * intake needs no wrapper: `authenticateKey` records the key in the request scope.
 */
export function withIngestKey<T>(keyId: string | null | undefined, fn: () => T): T {
  const prev = currentKey;
  currentKey = keyId || null;
  try {
    return fn();
  } finally {
    currentKey = prev;
  }
}

export function currentIngestKey(): string | null {
  return currentKey ?? requestScope()?.ingestKeyId ?? null;
}

// ---------------------------------------------------------------- rules

export interface TagConfigRule {
  metric: string;
  mode: MetricTagMode;
  tags: string[];
  percentiles: boolean;
}

export interface SeriesCapRule {
  id: string;
  scope: SeriesCapScope;
  target: string;
  maxSeries: number;
  policy: SeriesCapPolicy;
}

interface CompiledConfig {
  mode: MetricTagMode;
  tags: Set<string>;
  percentiles: boolean;
  decisions: Map<string, boolean>;
}

interface CapHits {
  dropped: number;
  aggregated: number;
  /** Distinct blocked series in the hour `blockedHour` (kept across drains within the hour). */
  blocked: Set<number>;
  blockedHour: number;
  metrics: Map<string, number>;
  examples: Array<Record<string, string>>;
}

export interface CapTracker {
  rule: SeriesCapRule;
  /** Ingest key the tracker counts (default key caps get one tracker per key). */
  key: string | null;
  cur: Set<number>;
  prev: Set<number>;
  /** Entries of `cur` not in `prev`. */
  curNew: number;
  windowStart: number;
  hits: CapHits;
}

interface Rules {
  configs: Map<string, CompiledConfig>;
  metricCaps: Map<string, CapTracker>;
  keyCaps: Map<string, CapTracker>;
  defaultKeyCap: SeriesCapRule | null;
  /** Raw metric name -> normalized name with rules (null: none). */
  names: Map<string, string | null>;
  active: boolean;
}

interface QueryAgg {
  queries: number;
  tags: Map<string, number>;
  aggregations: Map<string, number>;
  last: number;
}

interface MeterState {
  rules: Rules;
  keyPoints: Map<string, number>;
  /** `${key}\u0001${metric}` -> sampled samples. */
  keyMetrics: Map<string, number>;
  nextSample: number;
  queries: Map<string, QueryAgg>;
  /** Hits of trackers that were replaced since the last drain. */
  retiredHits: Array<{ capId: string; hits: CapHits }>;
  fault: Error | null;
}

export interface HookStats {
  batches: number;
  rewritten: number;
  dropped: number;
  errors: number;
  lastError: string | null;
}

const stats: HookStats = { batches: 0, rewritten: 0, dropped: 0, errors: 0, lastError: null };

const states = new WeakMap<Db, MeterState>();

function emptyRules(): Rules {
  return { configs: new Map(), metricCaps: new Map(), keyCaps: new Map(), defaultKeyCap: null, names: new Map(), active: false };
}

function stateOf(db: Db): MeterState {
  let st = states.get(db);
  if (!st) {
    st = { rules: emptyRules(), keyPoints: new Map(), keyMetrics: new Map(), nextSample: 0, queries: new Map(), retiredHits: [], fault: null };
    states.set(db, st);
  }
  return st;
}

function emptyHits(): CapHits {
  return { dropped: 0, aggregated: 0, blocked: new Set(), blockedHour: 0, metrics: new Map(), examples: [] };
}

function newTracker(rule: SeriesCapRule, key: string | null, now: number): CapTracker {
  return { rule, key, cur: new Set(), prev: new Set(), curNew: 0, windowStart: now, hits: emptyHits() };
}

function hasHits(h: CapHits): boolean {
  return h.dropped > 0 || h.aggregated > 0;
}

/**
 * Replaces the rules used by the write and query hooks for one database. Trackers of caps whose id
 * and limit are unchanged keep their series, so a refresh never resets a cap.
 */
export function setWriteRules(db: Db, configs: TagConfigRule[], caps: SeriesCapRule[], now = Date.now()): void {
  const st = stateOf(db);
  const old = st.rules;
  const next = emptyRules();
  for (const c of configs) {
    next.configs.set(c.metric, { mode: c.mode, tags: new Set(c.tags), percentiles: c.percentiles, decisions: new Map() });
  }
  const reuse = (rule: SeriesCapRule, prev: CapTracker | undefined, key: string | null): CapTracker => {
    if (prev && prev.rule.id === rule.id) {
      prev.rule = rule;
      return prev;
    }
    if (prev && hasHits(prev.hits)) st.retiredHits.push({ capId: prev.rule.id, hits: prev.hits });
    return newTracker(rule, key, now);
  };
  for (const cap of caps) {
    if (cap.scope === 'metric') next.metricCaps.set(cap.target, reuse(cap, old.metricCaps.get(cap.target), null));
    else if (cap.target === '*') next.defaultKeyCap = cap;
    else if (cap.target) next.keyCaps.set(cap.target, reuse(cap, old.keyCaps.get(cap.target), cap.target));
  }
  if (next.defaultKeyCap) {
    // Per-key trackers created from the default cap survive while it stays the same cap.
    for (const [key, t] of old.keyCaps) {
      if (!next.keyCaps.has(key) && t.rule.id === next.defaultKeyCap.id) {
        t.rule = next.defaultKeyCap;
        next.keyCaps.set(key, t);
      }
    }
  }
  for (const [target, t] of old.metricCaps) if (next.metricCaps.get(target) !== t && hasHits(t.hits)) st.retiredHits.push({ capId: t.rule.id, hits: t.hits });
  for (const [key, t] of old.keyCaps) if (next.keyCaps.get(key) !== t && hasHits(t.hits)) st.retiredHits.push({ capId: t.rule.id, hits: t.hits });
  next.active = next.configs.size > 0 || next.metricCaps.size > 0 || next.keyCaps.size > 0 || next.defaultKeyCap !== null;
  st.rules = next;
}

/** Whether a tag key is indexed for a metric under the current rules (true without a config). */
export function isTagIndexed(db: Db, metric: string, tag: string): boolean {
  const cfg = states.get(db)?.rules.configs.get(metric);
  return cfg ? allows(cfg, tag) : true;
}

/** Makes the write hook throw internally (tests of the fail-open path). */
export function injectMeteringFault(db: Db, fault: Error | null): void {
  stateOf(db).fault = fault;
}

export function meteringHookStats(): HookStats {
  return { ...stats };
}

// ---------------------------------------------------------------- hook 1: metric writes

/**
 * Write hook: returns the samples to store (the same array when nothing changes). Never throws.
 */
export function meterMetricWrite(ctx: { db: unknown }, samples: MetricSampleInput[]): MetricSampleInput[] {
  try {
    if (!Array.isArray(samples) || samples.length === 0) return samples;
    const st = stateOf(ctx.db as Db);
    if (st.fault) throw st.fault;
    stats.batches++;
    const key = currentIngestKey() ?? '';
    st.keyPoints.set(key, (st.keyPoints.get(key) ?? 0) + samples.length);
    let i = st.nextSample;
    for (; i < samples.length; i += KEY_SAMPLE_STRIDE) {
      const name = samples[i]?.name;
      if (typeof name !== 'string') continue;
      const k = `${key}\u0001${name}`;
      const n = st.keyMetrics.get(k);
      if (n !== undefined) st.keyMetrics.set(k, n + 1);
      else if (st.keyMetrics.size < MAX_KEY_METRICS) st.keyMetrics.set(k, 1);
    }
    st.nextSample = i - samples.length;
    if (!st.rules.active) return samples;
    return applyRules(st.rules, key, samples, Date.now());
  } catch (err) {
    stats.errors++;
    stats.lastError = err instanceof Error ? err.message : String(err);
    return samples;
  }
}

function ruleName(rules: Rules, raw: string): string | null {
  const cached = rules.names.get(raw);
  if (cached !== undefined) return cached;
  let name: string | null = raw;
  if (!rules.configs.has(raw) && !rules.metricCaps.has(raw)) {
    const norm = normalizeMetricName(raw);
    name = norm && (rules.configs.has(norm) || rules.metricCaps.has(norm)) ? norm : null;
  }
  if (rules.names.size >= MAX_NAME_CACHE) rules.names.clear();
  rules.names.set(raw, name);
  return name;
}

function allows(cfg: CompiledConfig, tag: string): boolean {
  const known = cfg.decisions.get(tag);
  if (known !== undefined) return known;
  const listed = cfg.tags.has(tag) || cfg.tags.has(normalizeTagKey(tag));
  const ok = cfg.mode === 'allow' ? listed : !listed;
  if (cfg.decisions.size < MAX_DECISIONS) cfg.decisions.set(tag, ok);
  return ok;
}

function applyRules(rules: Rules, key: string, samples: MetricSampleInput[], now: number): MetricSampleInput[] {
  let keyCap = key ? rules.keyCaps.get(key) : undefined;
  if (!keyCap && key && rules.defaultKeyCap) {
    keyCap = newTracker(rules.defaultKeyCap, key, now);
    rules.keyCaps.set(key, keyCap);
  }
  const perMetric = rules.configs.size > 0 || rules.metricCaps.size > 0;
  if (!perMetric && !keyCap) return samples;
  let out: MetricSampleInput[] | null = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    let r: MetricSampleInput | null = s;
    if (s && typeof s === 'object' && typeof s.name === 'string') {
      const name = perMetric ? ruleName(rules, s.name) : null;
      if (name !== null) {
        const cfg = rules.configs.get(name);
        if (cfg) r = reaggregate(s, cfg);
        const cap = rules.metricCaps.get(name);
        if (cap) r = admit(cap, r, now);
      }
      if (r && keyCap) r = admit(keyCap, r, now);
    }
    if (r !== s && !out) out = samples.slice(0, i);
    if (out && r) out.push(r);
  }
  if (out) {
    stats.rewritten++;
    stats.dropped += samples.length - out.length;
  }
  return out ?? samples;
}

/** Re-aggregation onto the indexed tags: drops the others (and percentile detail when disabled). */
function reaggregate(s: MetricSampleInput, cfg: CompiledConfig): MetricSampleInput {
  let tags: Record<string, string> | null = null;
  const input = s.tags;
  if (input && typeof input === 'object') {
    for (const k in input) {
      if (!Object.prototype.hasOwnProperty.call(input, k)) continue;
      if (!allows(cfg, k)) {
        tags = {};
        for (const k2 in input) {
          if (Object.prototype.hasOwnProperty.call(input, k2) && allows(cfg, k2)) tags[k2] = input[k2];
        }
        break;
      }
    }
  }
  const dropHost = typeof s.host === 'string' && s.host !== '' && !allows(cfg, 'host');
  const summary = !cfg.percentiles && s.kind === 'distribution' ? toSummary(s) : null;
  if (!tags && !dropHost && !summary) return s;
  const r: MetricSampleInput = { ...s };
  if (tags) r.tags = tags;
  if (dropHost) r.host = null;
  if (summary) {
    r.summary = summary;
    delete r.observations;
    delete r.histogram;
  }
  return r;
}

/** Count, sum, min and max of a distribution sample (null when it already has no detail). */
function toSummary(s: MetricSampleInput): MetricSampleInput['summary'] | null {
  if (s.summary) return s.observations || s.histogram ? s.summary : null;
  const obs = s.observations;
  if (Array.isArray(obs) && obs.length) {
    if (obs.length > MAX_OBSERVATIONS) return null;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const v of obs) {
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { count: obs.length, sum, min, max };
  }
  if (typeof s.value === 'number' && Number.isFinite(s.value)) return { count: 1, sum: s.value, min: s.value, max: s.value };
  return null;
}

// ---------------------------------------------------------------- series caps

function fmix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// Two independent 32-bit FNV-style lanes, written to module scratch to avoid allocations.
let laneA = 0;
let laneB = 0;

function hashPair(k: string, v: string): void {
  let a = 0x811c9dc5;
  let b = 0x2545f491;
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  a = Math.imul(a ^ 0x3d, 0x01000193);
  b = Math.imul(b ^ 0x3d, 0x5bd1e995);
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  laneA = fmix(a);
  laneB = fmix(b);
}

/**
 * 53-bit identity of a series: its name, tag set and host, independent of tag order (pair hashes
 * are summed, so no sorting or string building per sample).
 */
export function seriesIdentity(name: string, tags: Record<string, string> | undefined, host: unknown): number {
  hashPair(name, '');
  const nameA = laneA;
  const nameB = laneB;
  let sa = 0;
  let sb = 0;
  let hasHost = false;
  if (tags && typeof tags === 'object') {
    for (const k in tags) {
      if (!Object.prototype.hasOwnProperty.call(tags, k)) continue;
      const v = tags[k];
      hashPair(k, typeof v === 'string' ? v : String(v ?? ''));
      sa = (sa + laneA) | 0;
      sb = (sb + laneB) | 0;
      if (k === 'host') hasHost = true;
    }
  }
  if (!hasHost && typeof host === 'string' && host) {
    hashPair('host', host);
    sa = (sa + laneA) | 0;
    sb = (sb + laneB) | 0;
  }
  const a = fmix(nameA ^ fmix(sa));
  const b = fmix(nameB ^ fmix(sb ^ 0x6b43a9b5));
  return a * 2_097_152 + (b >>> 11);
}

function rotate(t: CapTracker, now: number): void {
  if (now - t.windowStart < CAP_WINDOW_MS) return;
  // Two windows without any write: nothing to carry over.
  t.prev = now - t.windowStart < 2 * CAP_WINDOW_MS ? t.cur : new Set();
  t.cur = new Set();
  t.curNew = 0;
  t.windowStart = now;
}

function admit(t: CapTracker, s: MetricSampleInput | null, now: number): MetricSampleInput | null {
  if (!s) return null;
  rotate(t, now);
  const tags = s.tags && typeof s.tags === 'object' ? s.tags : undefined;
  if (t.rule.policy === 'aggregate' && tags && tags[OVERFLOW_TAG] === 'true') return s;
  const id = seriesIdentity(s.name, tags, s.host);
  if (t.cur.has(id)) return s;
  if (t.prev.has(id)) {
    t.cur.add(id);
    return s;
  }
  if (t.prev.size + t.curNew < t.rule.maxSeries) {
    t.cur.add(id);
    t.curNew++;
    return s;
  }
  const hits = t.hits;
  const hour = now - (now % 3_600_000);
  if (hits.blockedHour !== hour) {
    hits.blocked = new Set();
    hits.blockedHour = hour;
  }
  if (hits.blocked.size < MAX_BLOCKED_TRACKED) hits.blocked.add(id);
  const n = hits.metrics.get(s.name);
  if (n !== undefined) hits.metrics.set(s.name, n + 1);
  else if (hits.metrics.size < MAX_HIT_METRICS) hits.metrics.set(s.name, 1);
  if (hits.examples.length < MAX_HIT_EXAMPLES) hits.examples.push({ metric: s.name, ...(tags ?? {}) });
  if (t.rule.policy === 'drop') {
    hits.dropped++;
    return null;
  }
  hits.aggregated++;
  const folded: Record<string, string> = { [OVERFLOW_TAG]: 'true' };
  if (tags?.service) folded.service = tags.service;
  if (tags?.env) folded.env = tags.env;
  return { ...s, tags: folded, host: null };
}

// ---------------------------------------------------------------- hook 2: metric queries

function filterKeys(f: TagFilter | null, out: Set<string>): void {
  if (!f) return;
  switch (f.type) {
    case 'and':
    case 'or':
      for (const item of f.items) filterKeys(item, out);
      return;
    case 'not':
      filterKeys(f.item, out);
      return;
    default:
      out.add(f.key);
  }
}

/** Tag keys a metric query filters or groups by. */
export function queryTagKeys(node: Pick<MetricQueryNode, 'filter' | 'by'>): string[] {
  const keys = new Set<string>();
  filterKeys(node.filter, keys);
  for (const b of node.by) keys.add(b);
  return [...keys];
}

/** Query hook: records usage of each metric query node. Never throws. */
export function noteMetricQuery(ctx: { db: unknown }, nodes: MetricQueryNode[], warnings: Set<string>): void {
  try {
    if (!nodes.length) return;
    const st = stateOf(ctx.db as Db);
    const now = Date.now();
    for (const n of nodes) {
      const keys = queryTagKeys(n);
      let q = st.queries.get(n.metric);
      if (!q) {
        if (st.queries.size >= MAX_QUERY_METRICS) continue;
        q = { queries: 0, tags: new Map(), aggregations: new Map(), last: now };
        st.queries.set(n.metric, q);
      }
      q.queries++;
      q.last = now;
      const agg = n.aggregator ?? 'default';
      q.aggregations.set(agg, (q.aggregations.get(agg) ?? 0) + 1);
      for (const k of keys) {
        const c = q.tags.get(k);
        if (c !== undefined) q.tags.set(k, c + 1);
        else if (q.tags.size < MAX_QUERY_TAGS) q.tags.set(k, 1);
      }
      const cfg = st.rules.configs.get(n.metric);
      if (!cfg) continue;
      const missing = keys.filter((k) => !allows(cfg, k));
      if (missing.length) {
        warnings.add(
          `${n.metric}: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} no longer indexed (Metrics without Limits), so recent data is aggregated across ${missing.length > 1 ? 'them' : 'it'}.`,
        );
      }
      if (!cfg.percentiles && /^p\d/.test(agg)) {
        warnings.add(`${n.metric}: percentiles are disabled (Metrics without Limits), so recent data has no ${agg}.`);
      }
    }
  } catch (err) {
    stats.errors++;
    stats.lastError = err instanceof Error ? err.message : String(err);
  }
}

// ---------------------------------------------------------------- draining

export interface DrainedCapHits {
  capId: string;
  dropped: number;
  aggregated: number;
  blockedSeries: number;
  metrics: Record<string, number>;
  examples: Array<Record<string, string>>;
}

export interface DrainedMeterState {
  keyPoints: Array<{ key: string; points: number }>;
  keyMetrics: Array<{ key: string; metric: string; samples: number }>;
  queries: Array<{ metric: string; queries: number; tags: Record<string, number>; aggregations: Record<string, number>; last: number }>;
  capHits: DrainedCapHits[];
}

function drainHits(capId: string, h: CapHits, into: Map<string, DrainedCapHits>): void {
  if (!hasHits(h)) return;
  let d = into.get(capId);
  if (!d) {
    d = { capId, dropped: 0, aggregated: 0, blockedSeries: 0, metrics: {}, examples: [] };
    into.set(capId, d);
  }
  d.dropped += h.dropped;
  d.aggregated += h.aggregated;
  d.blockedSeries += h.blocked.size;
  for (const [m, n] of h.metrics) d.metrics[m] = (d.metrics[m] ?? 0) + n;
  for (const e of h.examples) if (d.examples.length < MAX_HIT_EXAMPLES) d.examples.push(e);
}

/** Takes the counters accumulated since the last drain (the runtime writes them out). */
export function drainMeterState(db: Db): DrainedMeterState {
  const st = stateOf(db);
  const keyPoints = [...st.keyPoints].map(([key, points]) => ({ key, points }));
  const keyMetrics = [...st.keyMetrics].map(([k, samples]) => {
    const at = k.indexOf('\u0001');
    return { key: k.slice(0, at), metric: k.slice(at + 1), samples };
  });
  const queries = [...st.queries].map(([metric, q]) => ({
    metric,
    queries: q.queries,
    tags: Object.fromEntries(q.tags),
    aggregations: Object.fromEntries(q.aggregations),
    last: q.last,
  }));
  st.keyPoints = new Map();
  st.keyMetrics = new Map();
  st.queries = new Map();
  const hits = new Map<string, DrainedCapHits>();
  for (const r of st.retiredHits) drainHits(r.capId, r.hits, hits);
  st.retiredHits = [];
  const trackers = [...st.rules.metricCaps.values(), ...st.rules.keyCaps.values()];
  for (const t of trackers) {
    drainHits(t.rule.id, t.hits, hits);
    t.hits = { ...emptyHits(), blocked: t.hits.blocked, blockedHour: t.hits.blockedHour };
  }
  return { keyPoints, keyMetrics, queries, capHits: [...hits.values()] };
}

/** Puts drained counters back after a failed flush so they are written next time. */
export function restoreMeterState(db: Db, d: DrainedMeterState): void {
  const st = stateOf(db);
  for (const { key, points } of d.keyPoints) st.keyPoints.set(key, (st.keyPoints.get(key) ?? 0) + points);
  for (const { key, metric, samples } of d.keyMetrics) {
    const k = `${key}\u0001${metric}`;
    if (st.keyMetrics.has(k) || st.keyMetrics.size < MAX_KEY_METRICS) st.keyMetrics.set(k, (st.keyMetrics.get(k) ?? 0) + samples);
  }
  for (const q of d.queries) {
    let cur = st.queries.get(q.metric);
    if (!cur) {
      if (st.queries.size >= MAX_QUERY_METRICS) continue;
      cur = { queries: 0, tags: new Map(), aggregations: new Map(), last: q.last };
      st.queries.set(q.metric, cur);
    }
    cur.queries += q.queries;
    cur.last = Math.max(cur.last, q.last);
    for (const [k, n] of Object.entries(q.tags)) cur.tags.set(k, (cur.tags.get(k) ?? 0) + n);
    for (const [k, n] of Object.entries(q.aggregations)) cur.aggregations.set(k, (cur.aggregations.get(k) ?? 0) + n);
  }
  for (const h of d.capHits) {
    st.retiredHits.push({
      capId: h.capId,
      hits: {
        dropped: h.dropped,
        aggregated: h.aggregated,
        // Only the count matters once drained; placeholder ids keep it.
        blocked: new Set(Array.from({ length: Math.min(h.blockedSeries, MAX_BLOCKED_TRACKED) }, (_, i) => -1 - i)),
        blockedHour: 0,
        metrics: new Map(Object.entries(h.metrics)),
        examples: h.examples,
      },
    });
  }
}

/** Active series per cap tracker (for the caps table in the UI). */
export function capUsage(db: Db): Array<{ capId: string; key: string | null; series: number }> {
  const st = states.get(db);
  if (!st) return [];
  return [...st.rules.metricCaps.values(), ...st.rules.keyCaps.values()].map((t) => ({
    capId: t.rule.id,
    key: t.key,
    series: t.prev.size + t.curNew,
  }));
}
