// Processors: compiled once per config load, then run per event. Each processor has its own query;
// a drop stops the chain. Dedupe and throttle keep in-memory state per processor (per node).
import {
  PIPELINE_LIMITS,
  type PipelineProcessor,
  type PipelineSignal,
  PROCESSOR_INFO,
  PROCESSOR_TYPES,
  type ProcessorType,
  type TestStepOutcome,
} from '../../shared/pipelines';
import { normalizeMetricName } from '../metrics/store';
import { isPlainObject } from '../logs/attrs';
import { hash64, hashUnit } from '../logs/fingerprint';
import type { WorkingLog } from '../logs/processors';
import { keyText, type Matcher, PipelineConfigError, type SignalAdapter } from './fields';

/** Dedupe and throttle memory, keyed by processor id. */
export interface ProcessorState {
  dedupe: Map<string, Map<string, number>>;
  throttle: Map<string, Map<string, { start: number; count: number }>>;
}

export const newProcessorState = (): ProcessorState => ({ dedupe: new Map(), throttle: new Map() });

/** Key of a processor's dedupe/throttle state. */
export const processorStateKey = (pipelineId: string, processorId: string) => (pipelineId ? `${pipelineId}/${processorId}` : processorId);

/** Drops the state of processors that no longer exist (`ids` are processorStateKey values). */
export function pruneProcessorState(state: ProcessorState, ids: Set<string>): void {
  for (const map of [state.dedupe, state.throttle]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
}

const MAX_DEDUPE_KEYS = 100_000;
const MAX_THROTTLE_GROUPS = 10_000;

export type MetricMeasure = 'count' | 'sum' | 'distribution';

export interface RunEnv {
  now: number;
  state: ProcessorState;
  /** generate_metrics output. */
  metric(name: string, measure: MetricMeasure, tags: Record<string, string>, value: number): void;
  /** Logs: fields cut by a processor (reported as the _truncated attribute). */
  truncated?: Set<string>;
}

export type StepResult = Exclude<TestStepOutcome, 'disabled'>;

export interface CompiledProcessor<E> {
  id: string;
  name: string;
  type: ProcessorType;
  run(e: E, env: RunEnv): StepResult;
}

export interface CompiledPipeline<E> {
  id: string;
  name: string;
  signal: PipelineSignal;
  filter: Matcher<E> | null;
  processors: CompiledProcessor<E>[];
}

const num = (v: unknown, fallback: number, min: number, max: number) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const strings = (v: unknown, max = 20): string[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, max)
    : [];
const record = (v: unknown): Array<[string, string]> =>
  isPlainObject(v)
    ? Object.entries(v)
        .filter(([k]) => k.trim())
        .map(([k, x]) => [k.trim(), typeof x === 'string' ? x : keyText(x)] as [string, string])
        .slice(0, 50)
    : [];

/** Tag key for a group-by field: "@http.status_code" → "http.status_code", "tags.team" → "team". */
export const groupTagKey = (field: string) => field.trim().replace(/^@/, '').replace(/^tags\./, '') || 'value';

const isSet = (v: unknown) => v !== undefined && v !== null && v !== '';

/**
 * Compiles one processor. Throws PipelineConfigError for unusable settings (unknown fields, bad
 * queries…). `scope` (the pipeline id) keeps the dedupe/throttle state of copied processors apart.
 */
export function compileProcessor<E>(p: PipelineProcessor, a: SignalAdapter<E>, scope = ''): CompiledProcessor<E> {
  if (!isPlainObject(p) || !(PROCESSOR_TYPES as readonly string[]).includes(p.type)) throw new PipelineConfigError(`Unknown processor type "${String((p as { type?: unknown })?.type)}"`);
  const info = PROCESSOR_INFO[p.type];
  const label = p.name?.trim() || info.label;
  if (!info.signals.includes(a.signal)) throw new PipelineConfigError(`${info.label} processors only apply to ${info.signals.join(' and ')}`);
  let match: Matcher<E> | null;
  try {
    match = a.compile(p.query);
  } catch (err) {
    throw new PipelineConfigError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const base = { id: String(p.id), name: label, type: p.type };
  const stateKey = processorStateKey(scope, base.id);
  const skip = (e: E) => match !== null && !match(e);

  switch (p.type) {
    case 'exclusion': {
      const keep = num(p.keepPercent, 0, 0, 100) / 100;
      const keepErrors = p.keepErrors === true;
      const sampleBy = typeof p.sampleBy === 'string' ? p.sampleBy.trim() : '';
      return {
        ...base,
        run(e) {
          if (skip(e)) return 'nomatch';
          if (keep >= 1 || (keepErrors && a.isError(e))) return 'kept';
          if (keep <= 0) return 'dropped';
          // No processor id in the hash: the same traces are kept by every sampler (logs and spans alike).
          const unit = sampleBy ? keyText(a.read(e, sampleBy)) : a.traceId(e) || a.content(e);
          return hashUnit(unit) < keep ? 'kept' : 'dropped';
        },
      };
    }
    case 'dedupe': {
      const fields = strings(p.fields);
      const windowMs = num(p.windowSeconds, 60, 1, 86_400) * 1000;
      return {
        ...base,
        run(e, env) {
          if (skip(e)) return 'nomatch';
          const key = hash64(fields.length ? fields.map((f) => keyText(a.read(e, f))).join('\u0001') : a.content(e));
          let seen = env.state.dedupe.get(stateKey);
          if (!seen) env.state.dedupe.set(stateKey, (seen = new Map()));
          const expires = seen.get(key);
          if (expires !== undefined && expires > env.now) return 'dropped';
          if (expires !== undefined) seen.delete(key);
          else if (seen.size >= MAX_DEDUPE_KEYS) evict(seen, (exp) => exp <= env.now, MAX_DEDUPE_KEYS * 0.9);
          seen.set(key, env.now + windowMs);
          return 'kept';
        },
      };
    }
    case 'throttle': {
      const limit = Math.floor(num(p.limit, 100, 0, 1e9));
      const windowMs = num(p.windowSeconds, 60, 1, 86_400) * 1000;
      const groupBy = strings(p.groupBy, 5);
      return {
        ...base,
        run(e, env) {
          if (skip(e)) return 'nomatch';
          const group = groupBy.length ? groupBy.map((f) => keyText(a.read(e, f))).join('\u0001') : '';
          let groups = env.state.throttle.get(stateKey);
          if (!groups) env.state.throttle.set(stateKey, (groups = new Map()));
          const start = Math.floor(env.now / windowMs) * windowMs;
          let g = groups.get(group);
          if (!g || g.start !== start) {
            if (!g && groups.size >= MAX_THROTTLE_GROUPS) evict(groups, (x) => x.start !== start, MAX_THROTTLE_GROUPS * 0.9);
            g = { start, count: 0 };
            groups.set(group, g);
          }
          g.count++;
          return g.count > limit ? 'dropped' : 'kept';
        },
      };
    }
    case 'add_fields': {
      const tags = record(p.tags);
      const attributes = record(p.attributes);
      if (!tags.length && !attributes.length) throw new PipelineConfigError(`${label}: add at least one tag or attribute`);
      const override = p.override === true;
      return {
        ...base,
        run(e) {
          if (skip(e)) return 'nomatch';
          let changed = false;
          for (const [k, v] of tags) changed = a.addTag(e, k, v, override) || changed;
          for (const [k, v] of attributes) changed = a.addAttribute(e, k, v, override) || changed;
          return changed ? 'changed' : 'unchanged';
        },
      };
    }
    case 'remove_fields': {
      const fields = strings(p.fields, 50);
      if (!fields.length) throw new PipelineConfigError(`${label}: list at least one field`);
      for (const f of fields) a.checkField(f, 'remove');
      return {
        ...base,
        run(e) {
          if (skip(e)) return 'nomatch';
          let changed = false;
          for (const f of fields) changed = a.remove(e, f) || changed;
          return changed ? 'changed' : 'unchanged';
        },
      };
    }
    case 'rename_field': {
      const from = typeof p.from === 'string' ? p.from.trim() : '';
      const to = typeof p.to === 'string' ? p.to.trim() : '';
      if (!from || !to) throw new PipelineConfigError(`${label}: both fields are required`);
      if (from === to) throw new PipelineConfigError(`${label}: the source and target are the same field`);
      a.checkField(from, 'rename_from');
      a.checkField(to, 'rename_to');
      const keepSource = p.keepSource === true;
      const override = p.override === true;
      return {
        ...base,
        run(e) {
          if (skip(e)) return 'nomatch';
          return a.rename(e, from, to, keepSource, override) ? 'changed' : 'unchanged';
        },
      };
    }
    case 'truncate': {
      const max = Math.floor(num(p.maxMessageLength, 2048, 16, 1_000_000));
      return {
        ...base,
        run(e, env) {
          if (skip(e)) return 'nomatch';
          const log = e as unknown as WorkingLog;
          if (log.message.length <= max) return 'unchanged';
          log.message = log.message.slice(0, max);
          env.truncated?.add('message');
          return 'changed';
        },
      };
    }
    case 'generate_metrics': {
      const metric = normalizeMetricName(p.metric);
      if (!metric) throw new PipelineConfigError(`${label}: "${String(p.metric ?? '')}" is not a valid metric name`);
      const measure: MetricMeasure = p.measure === 'sum' || p.measure === 'distribution' ? p.measure : 'count';
      const field = typeof p.field === 'string' ? p.field.trim() : '';
      if (measure !== 'count' && !field) throw new PipelineConfigError(`${label}: choose the numeric field to ${measure === 'sum' ? 'sum' : 'measure'}`);
      const groupBy = strings(p.groupBy, 8).map((f) => [f, groupTagKey(f)] as const);
      return {
        ...base,
        run(e, env) {
          if (skip(e)) return 'nomatch';
          let value = 1;
          if (measure !== 'count') {
            const raw = a.read(e, field);
            const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN;
            if (!Number.isFinite(n)) return 'unchanged';
            value = n;
          }
          const tags: Record<string, string> = {};
          for (const [f, key] of groupBy) {
            const v = a.read(e, f);
            if (isSet(v)) tags[key] = keyText(v).slice(0, 200);
          }
          env.metric(metric, measure, tags, value);
          return 'counted';
        },
      };
    }
  }
}

/** Removes entries matching `stale`, then the oldest ones, until at most `keep` entries are left. */
function evict<V>(map: Map<string, V>, stale: (v: V) => boolean, keep: number): void {
  for (const [k, v] of map) if (stale(v)) map.delete(k);
  let excess = map.size - keep;
  if (excess <= 0) return;
  for (const k of map.keys()) {
    if (excess-- <= 0) break;
    map.delete(k);
  }
}

export interface PipelineDef {
  id: string;
  name: string;
  signal: string;
  filter: string;
  enabled: boolean;
  processors: PipelineProcessor[];
}

/** Compiles a pipeline (its filter and enabled processors). Throws PipelineConfigError. */
export function compilePipeline<E>(def: PipelineDef, a: SignalAdapter<E>): CompiledPipeline<E> {
  if (def.signal !== a.signal) throw new PipelineConfigError(`The pipeline processes ${def.signal}, not ${a.signal}`);
  if (def.processors.length > PIPELINE_LIMITS.maxProcessors) throw new PipelineConfigError(`A pipeline has at most ${PIPELINE_LIMITS.maxProcessors} processors`);
  let filter: Matcher<E> | null;
  try {
    filter = a.compile(def.filter);
  } catch (err) {
    throw new PipelineConfigError(`Filter: ${err instanceof Error ? err.message : String(err)}`);
  }
  const ids = new Set<string>();
  const processors: CompiledProcessor<E>[] = [];
  for (const p of def.processors) {
    if (!p || typeof p !== 'object') throw new PipelineConfigError('A processor is not an object');
    if (ids.has(String(p.id))) throw new PipelineConfigError(`Duplicate processor id "${String(p.id)}"`);
    ids.add(String(p.id));
    const compiled = compileProcessor(p, a, def.id);
    if (p.enabled !== false) processors.push(compiled);
  }
  return { id: def.id, name: def.name, signal: a.signal, filter, processors };
}

/**
 * Runs one pipeline on an event (when its filter matches). Returns the processor that dropped the
 * event, or null. `steps` (tests) records every processor's outcome.
 */
export function runPipeline<E>(
  pl: CompiledPipeline<E>,
  e: E,
  env: RunEnv,
  observe?: (p: CompiledProcessor<E>, result: StepResult) => void,
): CompiledProcessor<E> | null {
  for (const p of pl.processors) {
    const result = p.run(e, env);
    observe?.(p, result);
    if (result === 'dropped') return p;
  }
  return null;
}
