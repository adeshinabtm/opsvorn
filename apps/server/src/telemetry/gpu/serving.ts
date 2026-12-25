// Inference serving: vLLM, TGI and Triton servers recognized from scrape targets. Stored scrape data
// keeps histograms as count/sum/min/max only, so the leader loop reads each server's exposition
// itself, keeps cumulative snapshots in memory and computes rates and latency quantiles from the
// bucket deltas over a rolling window. Results go to gpu_serving_models and gpu.serving.* gauges.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { gpuDevices, gpuServingModels, llmSpans, scrapeTargets } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuServingEngine, GpuServingModel, GpuServingStats } from '../../shared/gpu';
import { formatSearchTerm } from '../../shared/search';
import { parsePromFloat, parsePromText } from '../intake/promtext';
import { fetchMetrics } from '../intake/scrape';
import { openHeaders } from '../intake/secrets';
import { dbState, query } from '../metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { deviceLabel, isStale, STALE_MS } from './device';
import { loadGpuSettings } from './settings';

/** Statistics cover this much history (the oldest snapshot inside it is the baseline). */
export const SERVING_WINDOW_MS = 5 * 60_000;
const MAX_TARGETS = 100;
const FETCH_TIMEOUT_MS = 10_000;
const CONCURRENCY = 8;
/** Targets tagged with this select an engine (vllm, tgi, triton or auto). */
export const SERVING_TAG = 'gpu_serving';
const ENGINES: GpuServingEngine[] = ['vllm', 'tgi', 'triton'];

type Reducer = 'sum' | 'avg' | 'max';

interface EngineSpec {
  engine: GpuServingEngine;
  /** Sample names (":" and other punctuation folded to "_") that identify the engine. */
  prefix: RegExp;
  /** Labels naming the model, in order of preference. */
  modelLabels: string[];
  counters: Record<string, string>;
  /** Histogram family → stat key and the factor to milliseconds (1 for token counts). */
  hists: Record<string, { key: string; scale: number }>;
  gauges: Record<string, { key: string; reduce: Reducer; scale?: number }>;
}

const SECONDS = 1000;

export const SERVING_SPECS: Record<GpuServingEngine, EngineSpec> = {
  vllm: {
    engine: 'vllm',
    prefix: /^vllm_/,
    modelLabels: ['model_name', 'model'],
    counters: {
      vllm_request_success_total: 'requests',
      vllm_prompt_tokens_total: 'promptTokens',
      vllm_generation_tokens_total: 'genTokens',
    },
    hists: {
      vllm_time_to_first_token_seconds: { key: 'ttft', scale: SECONDS },
      vllm_time_per_output_token_seconds: { key: 'tpot', scale: SECONDS },
      vllm_inter_token_latency_seconds: { key: 'tpot', scale: SECONDS },
      vllm_request_time_per_output_token_seconds: { key: 'tpot', scale: SECONDS },
      vllm_e2e_request_latency_seconds: { key: 'e2e', scale: SECONDS },
      vllm_request_queue_time_seconds: { key: 'queue', scale: SECONDS },
      vllm_request_inference_time_seconds: { key: 'compute', scale: SECONDS },
    },
    gauges: {
      vllm_num_requests_running: { key: 'running', reduce: 'sum' },
      vllm_num_requests_waiting: { key: 'queue', reduce: 'sum' },
      vllm_gpu_cache_usage_perc: { key: 'kv', reduce: 'avg', scale: 100 },
      vllm_kv_cache_usage_perc: { key: 'kv', reduce: 'avg', scale: 100 },
    },
  },
  tgi: {
    engine: 'tgi',
    prefix: /^tgi_/,
    modelLabels: ['model_id', 'model'],
    counters: {
      tgi_request_count: 'requests',
      tgi_request_count_total: 'requests',
      tgi_request_failure: 'errors',
      tgi_request_failure_total: 'errors',
    },
    hists: {
      tgi_request_duration: { key: 'e2e', scale: SECONDS },
      tgi_request_queue_duration: { key: 'queue', scale: SECONDS },
      tgi_request_inference_duration: { key: 'compute', scale: SECONDS },
      tgi_request_mean_time_per_token_duration: { key: 'tpot', scale: SECONDS },
      tgi_request_generated_tokens: { key: 'genTokens', scale: 1 },
      tgi_request_input_length: { key: 'promptTokens', scale: 1 },
    },
    gauges: {
      tgi_queue_size: { key: 'queue', reduce: 'sum' },
      tgi_batch_current_size: { key: 'batch', reduce: 'sum' },
    },
  },
  triton: {
    engine: 'triton',
    prefix: /^nv_inference_/,
    modelLabels: ['model'],
    counters: {
      nv_inference_request_success: 'success',
      nv_inference_request_failure: 'errors',
      nv_inference_count: 'inferences',
      nv_inference_exec_count: 'execs',
      nv_inference_queue_duration_us: 'queueUs',
      nv_inference_compute_infer_duration_us: 'computeUs',
      nv_inference_request_duration_us: 'requestUs',
    },
    hists: {
      nv_inference_first_response_histogram_ms: { key: 'ttft', scale: 1 },
    },
    gauges: {
      nv_inference_pending_request_count: { key: 'queue', reduce: 'sum' },
    },
  },
};

// ---------------------------------------------------------------- snapshots

interface Hist {
  src: string;
  scale: number;
  /** Upper bounds, ascending; the last is +Inf. */
  bounds: number[];
  /** Cumulative counts per bound. */
  cum: number[];
  sum: number;
}

interface ModelSnap {
  counters: Map<string, { src: string; value: number }>;
  hists: Map<string, Hist>;
  gauges: Map<string, { src: string; values: number[]; reduce: Reducer; scale: number }>;
}

export interface ServingSnapshot {
  ts: number;
  engine: GpuServingEngine | null;
  models: Map<string, ModelSnap>;
  /** Triton's own per-GPU utilization (0–1) by GPU UUID. */
  gpus: Map<string, number>;
}

const fold = (name: string) => name.replace(/[^A-Za-z0-9_]/g, '_');

function detectEngine(names: Iterable<string>): GpuServingEngine | null {
  const hits = new Map<GpuServingEngine, number>();
  for (const n of names) for (const e of ENGINES) if (SERVING_SPECS[e].prefix.test(n)) hits.set(e, (hits.get(e) ?? 0) + 1);
  let best: GpuServingEngine | null = null;
  for (const [e, n] of hits) if (!best || n > hits.get(best)!) best = e;
  return best;
}

function sameBounds(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Reads one exposition into cumulative per-model values. `engine` forces the engine (otherwise it
 * is detected from the names); `fallbackModel` names the model when the server has no model label
 * (TGI serves a single model).
 */
export function parseServingSnapshot(text: string, ts: number, opts: { engine?: GpuServingEngine | null; fallbackModel?: string } = {}): ServingSnapshot {
  const parsed = parsePromText(text);
  const samples = parsed.samples.map((s) => ({ ...s, name: fold(s.name) }));
  const engine = opts.engine ?? detectEngine(samples.map((s) => s.name));
  const snap: ServingSnapshot = { ts, engine, models: new Map(), gpus: new Map() };
  if (!engine) return snap;
  const spec = SERVING_SPECS[engine];
  const modelOf = (labels: Record<string, string>) => {
    for (const l of spec.modelLabels) if (labels[l]) return labels[l]!;
    return opts.fallbackModel ?? 'default';
  };
  const modelSnap = (model: string) => {
    let m = snap.models.get(model);
    if (!m) {
      m = { counters: new Map(), hists: new Map(), gauges: new Map() };
      snap.models.set(model, m);
    }
    return m;
  };

  // Histograms are assembled per label set first (le removed), then merged into the model.
  const groups = new Map<string, { family: string; model: string; buckets: Array<[number, number]>; count: number | null; sum: number }>();
  for (const s of samples) {
    if (!Number.isFinite(s.value) && s.value !== Infinity) continue;
    if (engine === 'triton' && s.name === 'nv_gpu_utilization') {
      const uuid = s.labels.gpu_uuid;
      if (uuid && Number.isFinite(s.value)) snap.gpus.set(uuid, s.value);
      continue;
    }
    const counter = spec.counters[s.name];
    if (counter) {
      const m = modelSnap(modelOf(s.labels));
      const cur = m.counters.get(counter);
      if (!cur) m.counters.set(counter, { src: s.name, value: s.value });
      else if (cur.src === s.name) cur.value += s.value;
      continue;
    }
    const gauge = spec.gauges[s.name];
    if (gauge) {
      const m = modelSnap(modelOf(s.labels));
      const cur = m.gauges.get(gauge.key);
      if (!cur) m.gauges.set(gauge.key, { src: s.name, values: [s.value], reduce: gauge.reduce, scale: gauge.scale ?? 1 });
      else if (cur.src === s.name) cur.values.push(s.value);
      continue;
    }
    const m = /^(.*)_(bucket|count|sum)$/.exec(s.name);
    if (!m || !spec.hists[m[1]!]) continue;
    const family = m[1]!;
    const labels = { ...s.labels };
    const le = labels.le;
    delete labels.le;
    const key = `${family}|${Object.keys(labels)
      .sort()
      .map((k) => `${k}=${labels[k]}`)
      .join(',')}`;
    let g = groups.get(key);
    if (!g) {
      g = { family, model: modelOf(labels), buckets: [], count: null, sum: 0 };
      groups.set(key, g);
    }
    if (m[2] === 'bucket') {
      const bound = le === undefined ? null : parsePromFloat(le);
      if (bound !== null && !Number.isNaN(bound)) g.buckets.push([bound, s.value]);
    } else if (m[2] === 'count') g.count = s.value;
    else if (Number.isFinite(s.value)) g.sum = s.value;
  }
  for (const g of groups.values()) {
    const buckets = g.buckets.sort((a, b) => a[0] - b[0]);
    if (!buckets.length || buckets.at(-1)![0] !== Infinity) buckets.push([Infinity, g.count ?? buckets.at(-1)?.[1] ?? 0]);
    const def = spec.hists[g.family]!;
    const ms = modelSnap(g.model);
    const cur = ms.hists.get(def.key);
    const bounds = buckets.map((b) => b[0]);
    const cum = buckets.map((b) => b[1]);
    if (!cur) ms.hists.set(def.key, { src: g.family, scale: def.scale, bounds, cum, sum: g.sum });
    else if (cur.src === g.family && sameBounds(cur.bounds, bounds)) {
      cum.forEach((c, i) => (cur.cum[i]! += c));
      cur.sum += g.sum;
    }
  }
  return snap;
}

/** Prometheus histogram_quantile over cumulative bucket counts (linear inside the bucket). */
export function bucketQuantile(q: number, bounds: number[], cum: number[]): number | null {
  const total = cum.at(-1) ?? 0;
  if (!(total > 0) || !bounds.length) return null;
  const rank = q * total;
  let i = cum.findIndex((c) => c >= rank);
  if (i < 0) i = cum.length - 1;
  const upper = bounds[i]!;
  if (upper === Infinity) {
    const finite = bounds.filter((b) => b !== Infinity);
    return finite.length ? finite.at(-1)! : null;
  }
  const lower = i === 0 ? Math.min(0, upper) : bounds[i - 1]!;
  const below = i === 0 ? 0 : cum[i - 1]!;
  const inBucket = cum[i]! - below;
  if (inBucket <= 0) return upper;
  return lower + (upper - lower) * ((rank - below) / inBucket);
}

const round = (v: number | null, digits = 2): number | null => {
  if (v === null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

function reduce(g: { values: number[]; reduce: Reducer; scale: number } | undefined): number | null {
  if (!g || !g.values.length) return null;
  const v = g.reduce === 'sum' ? g.values.reduce((a, b) => a + b, 0) : g.reduce === 'max' ? Math.max(...g.values) : g.values.reduce((a, b) => a + b, 0) / g.values.length;
  return v * g.scale;
}

/** Counter increase between snapshots (a reset counts from zero). */
function increase(cur: ModelSnap, base: ModelSnap | null, key: string): number | null {
  const c = cur.counters.get(key);
  if (!c || !base) return null;
  const b = base.counters.get(key);
  if (!b || b.src !== c.src) return null;
  return c.value >= b.value ? c.value - b.value : c.value;
}

function histDelta(cur: ModelSnap, base: ModelSnap | null, key: string): { h: Hist; count: number; sum: number } | null {
  const c = cur.hists.get(key);
  if (!c || !base) return null;
  const b = base.hists.get(key);
  if (!b || b.src !== c.src || !sameBounds(b.bounds, c.bounds)) return null;
  const cum = c.cum.map((v, i) => v - b.cum[i]!);
  const reset = cum.some((v) => v < 0);
  const h = reset ? c : { ...c, cum, sum: c.sum - b.sum };
  return { h, count: h.cum.at(-1) ?? 0, sum: h.sum };
}

function quantileMs(d: { h: Hist; count: number } | null, q: number): number | null {
  if (!d || d.count <= 0) return null;
  const v = bucketQuantile(q, d.h.bounds, d.h.cum);
  return v === null ? null : round(v * d.h.scale, 1);
}

/** Per-model statistics between a baseline and the current snapshot (gauges only without a baseline). */
export function servingStats(engine: GpuServingEngine, cur: ModelSnap, base: ModelSnap | null, dtS: number, gpus?: Map<string, number>): GpuServingStats {
  const out: GpuServingStats = {
    queueSize: round(reduce(cur.gauges.get('queue'))),
    running: round(reduce(cur.gauges.get('running'))),
    kvCachePct: round(reduce(cur.gauges.get('kv')), 1),
    batchSize: round(reduce(cur.gauges.get('batch'))),
  };
  if (engine === 'tgi' && out.running === null) out.running = out.batchSize;
  if (gpus?.size) {
    out.gpuUuids = [...gpus.keys()].sort();
    out.serverGpuUtil = round(([...gpus.values()].reduce((a, b) => a + b, 0) / gpus.size) * 100, 1);
  }
  if (!base || !(dtS > 0)) return out;
  out.intervalS = Math.round(dtS);
  const rate = (v: number | null) => (v === null ? null : round(v / dtS, 3));
  const ttft = histDelta(cur, base, 'ttft');
  const tpot = histDelta(cur, base, 'tpot');
  const e2e = histDelta(cur, base, 'e2e');
  const queue = histDelta(cur, base, 'queue');
  const compute = histDelta(cur, base, 'compute');
  Object.assign(out, {
    ttftP50Ms: quantileMs(ttft, 0.5),
    ttftP95Ms: quantileMs(ttft, 0.95),
    tpotP50Ms: quantileMs(tpot, 0.5),
    tpotP95Ms: quantileMs(tpot, 0.95),
    e2eP50Ms: quantileMs(e2e, 0.5),
    e2eP95Ms: quantileMs(e2e, 0.95),
    queueTimeP95Ms: quantileMs(queue, 0.95),
    computeP95Ms: quantileMs(compute, 0.95),
  });

  let requests: number | null;
  let errors: number | null = increase(cur, base, 'errors');
  if (engine === 'triton') {
    const success = increase(cur, base, 'success');
    requests = success === null && errors === null ? null : (success ?? 0) + (errors ?? 0);
    const ok = success ?? 0;
    const per = (key: string, n: number) => {
      const v = increase(cur, base, key);
      return v === null || n <= 0 ? null : round(v / n / 1000, 2);
    };
    out.queueTimeAvgMs = per('queueUs', ok);
    out.computeAvgMs = per('computeUs', ok);
    out.e2eAvgMs = per('requestUs', requests ?? 0);
    const inferences = increase(cur, base, 'inferences');
    const execs = increase(cur, base, 'execs');
    if (inferences !== null && execs) out.batchSize = round(inferences / execs);
  } else {
    requests = increase(cur, base, 'requests') ?? (e2e ? e2e.count : null);
  }
  if (engine === 'vllm') errors = null;
  out.requestRate = rate(requests);
  out.errorRate = rate(errors);
  out.errorPct = requests && errors !== null ? round((errors / requests) * 100, 2) : errors === 0 ? 0 : null;

  const tokens = (key: string) => {
    const counter = increase(cur, base, key);
    if (counter !== null) return counter;
    const h = histDelta(cur, base, key);
    return h ? h.sum : null;
  };
  out.promptTps = rate(tokens('promptTokens'));
  out.generationTps = rate(tokens('genTokens'));
  return out;
}

// ---------------------------------------------------------------- the loop

type TargetRow = typeof scrapeTargets.$inferSelect;

interface ServingState {
  snapshots: Map<string, ServingSnapshot[]>;
}

const state = (ctx: Ctx) => dbState<ServingState>(ctx, 'gpu.serving', () => ({ snapshots: new Map() }));

const ENGINE_NAMES = [`name like 'vllm%'`, `name like 'tgi\\_%'`, `name like 'nv\\_inference\\_%'`];

/** Scrape targets that look like model servers: tagged by a preset, or scraping engine metrics. */
export async function servingTargets(ctx: Ctx, now = Date.now()): Promise<TargetRow[]> {
  const targets = await ctx.db.select().from(scrapeTargets).where(eq(scrapeTargets.enabled, true)).orderBy(asc(scrapeTargets.name));
  const tagged = targets.filter((t) => t.tags?.[SERVING_TAG]);
  const rest = targets.filter((t) => !t.tags?.[SERVING_TAG]);
  if (!rest.length) return tagged.slice(0, MAX_TARGETS);
  const names = await query<{ name: string }>(ctx, sql`select name from metric_metadata where ${sql.raw(ENGINE_NAMES.join(' or '))}`);
  if (!names.length) return tagged.slice(0, MAX_TARGETS);
  const jobs = await query<{ job: string }>(
    ctx,
    sql`select distinct tags->>'job' as job from metric_series
      where name = any(string_to_array(${names.map((n) => n.name).join(',')}, ','))
        and last_seen_at > ${new Date(now - 15 * 60_000).toISOString()}::timestamptz`,
  );
  const seen = new Set(jobs.map((j) => j.job).filter(Boolean));
  return [...tagged, ...rest.filter((t) => seen.has(t.name))].slice(0, MAX_TARGETS);
}

const engineTag = (t: Pick<TargetRow, 'tags'>): GpuServingEngine | null => {
  const v = t.tags?.[SERVING_TAG];
  return v && (ENGINES as string[]).includes(v) ? (v as GpuServingEngine) : null;
};

function targetHost(t: Pick<TargetRow, 'tags' | 'url'>): string | null {
  if (t.tags?.host) return t.tags.host;
  try {
    return new URL(t.url).hostname || null;
  } catch {
    return null;
  }
}

const modelKey = (engine: string, targetId: string, model: string) => `${engine}|${targetId}|${model}`;

export interface ServingRefresh {
  targets: number;
  models: number;
  errors: number;
}

/** Fetches every serving target once, updates gpu_serving_models and emits gpu.serving.* gauges. */
export async function refreshServing(ctx: Ctx, now = Date.now(), opts: { signal?: AbortSignal } = {}): Promise<ServingRefresh> {
  const targets = await servingTargets(ctx, now);
  const st = state(ctx);
  const live = new Set(targets.map((t) => t.id));
  for (const [id, ring] of st.snapshots) {
    if (id.startsWith(AGENT_PREFIX) ? (ring.at(-1)?.ts ?? 0) < now - SERVING_WINDOW_MS : !live.has(id)) st.snapshots.delete(id);
  }
  const result: ServingRefresh = { targets: targets.length, models: 0, errors: 0 };
  const samples: MetricSampleInput[] = [];
  const queue = [...targets];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      try {
        result.models += await refreshTarget(ctx, t, now, samples, opts.signal);
      } catch (err) {
        result.errors++;
        await recordTargetError(ctx, t, err instanceof Error ? err.message : String(err), now);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  if (samples.length) await ingestMetrics(ctx, samples, { now });
  return result;
}

async function refreshTarget(ctx: Ctx, t: TargetRow, now: number, samples: MetricSampleInput[], signal?: AbortSignal): Promise<number> {
  const res = await fetchMetrics({ url: t.url, headers: openHeaders(ctx.secret, t.headers ?? {}), timeoutMs: Math.min(t.timeoutMs, FETCH_TIMEOUT_MS), signal });
  return recordSnapshot(ctx, { ...t, targetId: t.id }, res.text, now, samples);
}

/** A model server and where its metrics came from. */
interface ServingSource {
  id: string;
  /** Null when an Opsvorn Agent read the metrics instead of a scrape target. */
  targetId: string | null;
  name: string;
  url: string;
  tags: Record<string, string>;
}

const AGENT_PREFIX = 'agent:';
const ENGINE_METRIC = /^(?:vllm[:_]|tgi_|nv_inference_)/m;

/** Records the metrics an Opsvorn Agent read from a model server in a private network. */
export async function observeServing(ctx: Ctx, agent: string, source: Pick<ServingSource, 'name' | 'url' | 'tags'>, text: string, now: number): Promise<number> {
  if (!ENGINE_METRIC.test(text)) return 0;
  const samples: MetricSampleInput[] = [];
  const models = await recordSnapshot(ctx, { ...source, id: `${AGENT_PREFIX}${agent}:${source.url}`, targetId: null }, text, now, samples);
  if (samples.length) await ingestMetrics(ctx, samples, { now });
  return models;
}

async function recordSnapshot(ctx: Ctx, t: ServingSource, text: string, now: number, samples: MetricSampleInput[]): Promise<number> {
  const fallbackModel = t.tags?.model ?? t.tags?.model_id ?? t.name;
  const snap = parseServingSnapshot(text, now, { engine: engineTag(t), fallbackModel });
  if (!snap.engine || !snap.models.size) throw new Error('No vLLM, TGI or Triton metrics in the response');
  const st = state(ctx);
  const ring = (st.snapshots.get(t.id) ?? []).filter((s) => s.ts >= now - SERVING_WINDOW_MS && s.ts < now && s.engine === snap.engine);
  const base = ring[0] ?? null;
  st.snapshots.set(t.id, [...ring, snap].slice(-20));
  const dtS = base ? (now - base.ts) / 1000 : 0;
  const host = targetHost(t);
  const namespace = t.tags?.namespace ?? null;
  const pod = t.tags?.pod ?? null;
  const at = new Date(now);
  for (const [model, cur] of snap.models) {
    const stats: GpuServingStats = { ts: now, ...servingStats(snap.engine, cur, base?.models.get(model) ?? null, dtS, snap.gpus) };
    await ctx.db
      .insert(gpuServingModels)
      .values({ key: modelKey(snap.engine, t.id, model), engine: snap.engine, model, server: t.name, targetId: t.targetId, url: t.url, host, namespace, pod, stats, lastError: null, firstSeenAt: at, lastSeenAt: at })
      .onConflictDoUpdate({
        target: gpuServingModels.key,
        set: { server: t.name, url: t.url, host, namespace, pod, stats, lastError: null, lastSeenAt: at },
      });
    const tags: Record<string, string> = { engine: snap.engine, model, server: t.name };
    if (host) tags.host = host;
    if (namespace) tags.namespace = namespace;
    if (pod) tags.pod = pod;
    const gauge = (name: string, value: number | null | undefined, unit: string | null = null) => {
      if (value === null || value === undefined || !Number.isFinite(value)) return;
      samples.push({ name, kind: 'gauge', timestamp: now, value, tags, unit });
    };
    gauge('gpu.serving.request_rate', stats.requestRate, 'request/second');
    gauge('gpu.serving.error_rate', stats.errorPct, 'percent');
    gauge('gpu.serving.ttft.p50', stats.ttftP50Ms, 'millisecond');
    gauge('gpu.serving.ttft.p95', stats.ttftP95Ms, 'millisecond');
    gauge('gpu.serving.tpot.p95', stats.tpotP95Ms, 'millisecond');
    gauge('gpu.serving.e2e.p95', stats.e2eP95Ms ?? stats.e2eAvgMs, 'millisecond');
    gauge('gpu.serving.queue.size', stats.queueSize);
    gauge('gpu.serving.queue.time', stats.queueTimeP95Ms ?? stats.queueTimeAvgMs, 'millisecond');
    gauge('gpu.serving.running', stats.running);
    gauge('gpu.serving.kv_cache', stats.kvCachePct, 'percent');
    gauge('gpu.serving.batch_size', stats.batchSize);
    gauge('gpu.serving.tokens.prompt', stats.promptTps, 'token/second');
    gauge('gpu.serving.tokens.generation', stats.generationTps, 'token/second');
  }
  // A server-level placeholder row (no model yet) goes away once models report.
  if (t.targetId) await ctx.db.delete(gpuServingModels).where(and(eq(gpuServingModels.targetId, t.targetId), eq(gpuServingModels.model, '')));
  return snap.models.size;
}

async function recordTargetError(ctx: Ctx, t: TargetRow, message: string, now: number): Promise<void> {
  const error = message.slice(0, 500);
  const updated = await ctx.db.update(gpuServingModels).set({ lastError: error }).where(eq(gpuServingModels.targetId, t.id)).returning({ key: gpuServingModels.key });
  const engine = engineTag(t);
  if (updated.length || !engine) return;
  const at = new Date(now);
  await ctx.db
    .insert(gpuServingModels)
    .values({ key: modelKey(engine, t.id, ''), engine, model: '', server: t.name, targetId: t.id, url: t.url, host: targetHost(t), namespace: t.tags?.namespace ?? null, pod: t.tags?.pod ?? null, stats: {}, lastError: error, firstSeenAt: at, lastSeenAt: at })
    .onConflictDoUpdate({ target: gpuServingModels.key, set: { lastError: error } });
}

// ---------------------------------------------------------------- reads

/** Models with LLM-observability calls in the last week (request or response model). */
async function llmModels(ctx: Ctx, models: string[], now: number): Promise<Set<string>> {
  if (!models.length) return new Set();
  const since = new Date(now - 7 * 86_400_000);
  const rows = await ctx.db
    .selectDistinct({ request: llmSpans.requestModel, response: llmSpans.responseModel })
    .from(llmSpans)
    .where(and(sql`${llmSpans.startTime} > ${since.toISOString()}::timestamptz`, sql`(${inArray(llmSpans.requestModel, models)} or ${inArray(llmSpans.responseModel, models)})`))
    .limit(500);
  const out = new Set<string>();
  for (const r of rows) {
    if (r.request) out.add(r.request);
    if (r.response) out.add(r.response);
  }
  return out;
}

/** LLM search link for a model (the interactions view filtered to its calls). */
export function llmLinkFor(model: string): string {
  return `/llm/interactions?${new URLSearchParams({ scope: 'calls', q: formatSearchTerm('model', model) }).toString()}`;
}

export async function listServingModels(ctx: Ctx, opts: { now?: number; engine?: GpuServingEngine; model?: string } = {}): Promise<GpuServingModel[]> {
  const now = opts.now ?? Date.now();
  const settings = await loadGpuSettings(ctx);
  const where = [];
  if (opts.engine) where.push(eq(gpuServingModels.engine, opts.engine));
  if (opts.model) where.push(eq(gpuServingModels.model, opts.model));
  const rows = await ctx.db
    .select()
    .from(gpuServingModels)
    .where(where.length ? and(...where) : undefined)
    .orderBy(asc(gpuServingModels.model), asc(gpuServingModels.server));
  if (!rows.length) return [];
  const devices = await ctx.db
    .select({ uuid: gpuDevices.uuid, host: gpuDevices.host, gpuIndex: gpuDevices.gpuIndex, model: gpuDevices.model, migProfile: gpuDevices.migProfile, pod: gpuDevices.pod, state: gpuDevices.state, lastSeenAt: gpuDevices.lastSeenAt })
    .from(gpuDevices)
    .where(sql`${gpuDevices.lastSeenAt} > ${new Date(now - 7 * 86_400_000).toISOString()}::timestamptz`);
  const byUuid = new Map(devices.map((d) => [d.uuid, d]));
  const llm = await llmModels(ctx, [...new Set(rows.map((r) => r.model).filter(Boolean))], now).catch(() => new Set<string>());
  return rows.map((r) => {
    const stats = r.stats ?? {};
    const under = stats.gpuUuids?.length
      ? stats.gpuUuids.map((u) => byUuid.get(u)).filter((d): d is (typeof devices)[number] => !!d)
      : r.pod
        ? devices.filter((d) => d.pod === r.pod)
        : r.host
          ? devices.filter((d) => d.host.toLowerCase() === r.host!.toLowerCase())
          : [];
    const stale = now - r.lastSeenAt.getTime() > STALE_MS;
    const ttftSloMs = settings.ttftSloMs;
    return {
      key: r.key,
      engine: r.engine as GpuServingEngine,
      model: r.model,
      server: r.server,
      targetId: r.targetId,
      url: r.url,
      host: r.host,
      namespace: r.namespace,
      pod: r.pod,
      stats,
      lastError: r.lastError,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      stale,
      breach: !stale && stats.ttftP95Ms !== null && stats.ttftP95Ms !== undefined && stats.ttftP95Ms > ttftSloMs,
      ttftSloMs,
      gpus: under
        .filter((d) => !isStale(d, now))
        .sort((a, b) => a.host.localeCompare(b.host) || (a.gpuIndex ?? 0) - (b.gpuIndex ?? 0))
        .slice(0, 64)
        .map((d) => ({
          uuid: d.uuid,
          host: d.host,
          index: d.gpuIndex,
          model: d.model,
          label: deviceLabel(d),
          util: d.state?.util ?? null,
          memUsedBytes: d.state?.memUsedBytes ?? null,
          memTotalBytes: d.state?.memTotalBytes ?? null,
        })),
      llmLink: r.model && (r.engine !== 'triton' || llm.has(r.model)) ? llmLinkFor(r.model) : null,
      llmCalls: llm.has(r.model),
    };
  });
}

/** Fetches a URL once and returns what the serving loop would see (no baseline, so gauges only). */
export async function previewServing(url: string, headers: Record<string, string> = {}, opts: { engine?: GpuServingEngine | null; model?: string } = {}) {
  const res = await fetchMetrics({ url, headers, timeoutMs: FETCH_TIMEOUT_MS });
  const snap = parseServingSnapshot(res.text, Date.now(), { engine: opts.engine ?? null, fallbackModel: opts.model ?? 'default' });
  return {
    engine: snap.engine,
    models: [...snap.models.entries()].map(([model, m]) => ({ model, stats: servingStats(snap.engine!, m, null, 0, snap.gpus) })),
  };
}
