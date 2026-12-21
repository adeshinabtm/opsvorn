// The pipeline tester: runs a draft pipeline on sample events exactly as ingestion would (scanner
// rules first, then the filter and each processor), without touching live state, and reports each
// processor's outcome, the field changes and the metrics generate_metrics processors would write.
import crypto from 'node:crypto';
import { LOG_TRUNCATED_ATTRIBUTE } from '../../shared/logs';
import type {
  PipelineProcessor,
  PipelineSignal,
  PipelineTestChange,
  PipelineTestEvent,
  PipelineTestMetric,
  PipelineTestResult,
  PipelineTestStep,
} from '../../shared/pipelines';
import { SPAN_KINDS } from '../../shared/telemetry';
import { isPlainObject } from '../logs/attrs';
import { normalizeLog } from '../logs/normalize';
import { diffLogs, toRecordView } from '../logs/pipelines';
import type { WorkingLog } from '../logs/processors';
import type { LogInput, SpanInput } from '../types';
import { adapterFor, deepCopy, type SignalAdapter, type SpanWork } from './fields';
import { type CompiledPipeline, type CompiledProcessor, compilePipeline, type MetricMeasure, newProcessorState, type RunEnv } from './processors';
import { type CompiledSdsRule, type Finding, scanLog, scanSpan } from './sds';

export interface PipelineDraft {
  id?: string;
  name: string;
  signal: PipelineSignal;
  filter: string;
  processors: PipelineProcessor[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

class MetricCollector {
  private cells = new Map<string, PipelineTestMetric & { sum: number }>();

  add(name: string, measure: MetricMeasure, tags: Record<string, string>, value: number): void {
    const key = `${name}\u0000${measure}\u0000${JSON.stringify(Object.entries(tags).sort())}`;
    let c = this.cells.get(key);
    if (!c) this.cells.set(key, (c = { metric: name, measure, tags, count: 0, value: 0, sum: 0 }));
    c.count++;
    c.sum += value;
    c.value = measure === 'count' ? c.count : measure === 'sum' ? c.sum : c.sum / c.count;
  }

  list(): PipelineTestMetric[] {
    return [...this.cells.values()].map(({ sum: _sum, ...m }) => m).sort((a, b) => a.metric.localeCompare(b.metric) || b.count - a.count);
  }
}

const findingsOf = (findings: Finding[]) =>
  findings.map((f) => ({ ruleId: f.rule.id, ruleName: f.rule.name, action: f.rule.action, field: f.field, count: f.count }));

/**
 * Runs the enabled processors of one pipeline on an event, recording every processor (disabled ones
 * too) until one drops it. Returns the name of the processor that dropped the event.
 */
function runSteps<E>(def: PipelineDraft, pl: CompiledPipeline<E>, e: E, env: RunEnv, steps: PipelineTestStep[]): string | null {
  const compiled = new Map<string, CompiledProcessor<E>>(pl.processors.map((p) => [p.id, p]));
  for (const p of def.processors) {
    const c = compiled.get(String(p.id));
    if (p.enabled === false || !c) {
      steps.push({ processorId: String(p.id), name: p.name?.trim() || p.type, type: p.type, outcome: 'disabled' });
      continue;
    }
    const outcome = c.run(e, env);
    steps.push({ processorId: c.id, name: c.name, type: c.type, outcome });
    if (outcome === 'dropped') return c.name;
  }
  return null;
}

/** A sample as a log intake record: objects as they are, plain strings as the message. */
function logRecord(raw: unknown): LogInput | null {
  if (typeof raw === 'string') return { message: raw } as LogInput;
  return isPlainObject(raw) ? (raw as unknown as LogInput) : null;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * A sample as a span. Missing fields get defaults; missing ids are derived from the sample so the
 * same sample is always sampled the same way. Accepts intake spans (startUs, durationUs), samples
 * (timestamp, durationMs) and the tester's own views (snake_case names, duration in milliseconds).
 */
export function testSpan(raw: unknown, now: number): SpanInput | null {
  if (!isPlainObject(raw)) return null;
  const o = raw as Record<string, unknown>;
  const pick = (...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);
  const digest = crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
  const hex = (v: unknown, len: number) => (typeof v === 'string' && new RegExp(`^[0-9a-f]{${len}}$`).test(v.toLowerCase()) ? v.toLowerCase() : null);
  const ts = pick('timestamp', 'start');
  const startMs = typeof ts === 'string' && !/^\d+(\.\d+)?$/.test(ts.trim()) ? Date.parse(ts) : finite(ts);
  const durationMs = finite(pick('durationMs', 'duration'));
  const kind = text(o.kind)?.toLowerCase();
  const status = text(o.status)?.toLowerCase();
  const attrs = (v: unknown) => (isPlainObject(v) ? deepCopy(v as Record<string, unknown>) : {});
  return {
    traceId: hex(pick('traceId', 'trace_id'), 32) ?? digest.slice(0, 32),
    spanId: hex(pick('spanId', 'span_id'), 16) ?? digest.slice(32, 48),
    parentSpanId: hex(pick('parentSpanId', 'parent_id'), 16),
    service: text(o.service) ?? 'unknown',
    name: text(o.name) ?? 'span',
    resource: text(o.resource),
    kind: (SPAN_KINDS as readonly string[]).includes(kind ?? '') ? (kind as SpanInput['kind']) : 'internal',
    startUs: finite(o.startUs) ?? (startMs !== null && Number.isFinite(startMs) ? Math.round(startMs * 1000) : now * 1000),
    durationUs: finite(o.durationUs) ?? (durationMs !== null ? Math.max(0, Math.round(durationMs * 1000)) : 1000),
    status: status === 'error' || status === 'ok' ? status : 'unset',
    statusMessage: text(pick('statusMessage', 'status_message')),
    env: text(o.env),
    host: text(o.host),
    version: text(o.version),
    attributes: attrs(o.attributes),
    resourceAttributes: attrs(pick('resourceAttributes', 'resource_attributes')),
    events: Array.isArray(o.events) ? (deepCopy(o.events.filter(isPlainObject)) as unknown as SpanInput['events']) : [],
    links: [],
  };
}

/** A span with search-language field names (what queries and processors refer to). */
export function spanView(s: SpanInput): Record<string, unknown> {
  return {
    trace_id: s.traceId,
    span_id: s.spanId,
    parent_id: s.parentSpanId ?? null,
    service: s.service,
    name: s.name,
    resource: s.resource ?? null,
    kind: s.kind,
    timestamp: new Date(s.startUs / 1000).toISOString(),
    duration: s.durationUs / 1000,
    status: s.status,
    status_message: s.statusMessage ?? null,
    env: s.env ?? null,
    host: s.host ?? null,
    version: s.version ?? null,
    attributes: deepCopy(s.attributes),
    resource_attributes: deepCopy(s.resourceAttributes),
    events: deepCopy(s.events),
  };
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix.endsWith('@') ? `${prefix}${k}` : `${prefix}.${k}`, out);
  } else out.set(prefix, value);
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Field-level differences between two span views (attributes as @path, resource attributes as resource.@path). */
export function diffSpans(before: Record<string, unknown>, after: Record<string, unknown> | null): PipelineTestChange[] {
  if (!after) return [];
  const flat = (v: Record<string, unknown>) => {
    const out = new Map<string, unknown>();
    for (const [k, x] of Object.entries(v)) {
      if (k === 'attributes') flatten(x, '@', out);
      else if (k === 'resource_attributes') flatten(x, 'resource.@', out);
      else if (k === 'events') (Array.isArray(x) ? x : []).forEach((e, i) => flatten((e as { attributes?: unknown })?.attributes ?? {}, `events[${i}].@`, out));
      else out.set(k, x);
    }
    for (const k of ['@', 'resource.@']) out.delete(k);
    for (const k of [...out.keys()]) if (/^events\[\d+\]\.@$/.test(k)) out.delete(k);
    return out;
  };
  const a = flat(before);
  const b = flat(after);
  const changes: PipelineTestChange[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key);
    const y = b.get(key);
    if (!same(x, y)) changes.push({ field: key, before: x ?? null, after: y ?? null });
  }
  return changes;
}

function emptyEvent(index: number, before: Record<string, unknown>): PipelineTestEvent {
  return { index, matched: false, dropped: false, droppedBy: null, steps: [], findings: [], before, after: null, changes: [] };
}

function testLog(def: PipelineDraft, pl: CompiledPipeline<WorkingLog>, raw: unknown, index: number, env: RunEnv, rules: CompiledSdsRule[]): PipelineTestEvent {
  const record = logRecord(raw);
  if (!record) return { ...emptyEvent(index, { value: raw ?? null }), error: 'A sample log must be a JSON object or a string' };
  const n = normalizeLog(record, env.now);
  const log = n.log;
  const before = deepCopy(toRecordView(log)) as unknown as Record<string, unknown>;
  const out = emptyEvent(index, before);
  const truncatedBefore = n.truncated.size;
  try {
    if (rules.length) out.findings = findingsOf(scanLog(log, rules).findings);
    out.matched = !pl.filter || pl.filter(log);
    if (out.matched) {
      env.truncated = n.truncated;
      out.droppedBy = runSteps(def, pl, log, env, out.steps);
      out.dropped = out.droppedBy !== null;
    }
  } catch (err) {
    out.error = message(err);
  }
  if (out.dropped) return out;
  const view = toRecordView(log);
  if (n.truncated.size > truncatedBefore) {
    const prev = view.attributes[LOG_TRUNCATED_ATTRIBUTE];
    view.attributes = { ...view.attributes, [LOG_TRUNCATED_ATTRIBUTE]: [...new Set([...(Array.isArray(prev) ? prev.map(String) : []), ...n.truncated])] };
  }
  out.after = deepCopy(view) as unknown as Record<string, unknown>;
  out.changes = diffLogs(before as never, view);
  return out;
}

function testSpanEvent(def: PipelineDraft, pl: CompiledPipeline<SpanWork>, raw: unknown, index: number, env: RunEnv, rules: CompiledSdsRule[]): PipelineTestEvent {
  const span = testSpan(raw, env.now);
  if (!span) return { ...emptyEvent(index, { value: raw ?? null }), error: 'A sample span must be a JSON object' };
  const before = spanView(span);
  const out = emptyEvent(index, before);
  const w: SpanWork = { span, copied: false };
  try {
    if (rules.length) out.findings = findingsOf(scanSpan(w, rules).findings);
    out.matched = !pl.filter || pl.filter(w);
    if (out.matched) {
      out.droppedBy = runSteps(def, pl, w, env, out.steps);
      out.dropped = out.droppedBy !== null;
    }
  } catch (err) {
    out.error = message(err);
  }
  if (out.dropped) return out;
  out.after = spanView(w.span);
  out.changes = diffSpans(before, out.after);
  return out;
}

/**
 * Tests a draft pipeline on samples (logs: intake records or strings; spans: intake or explorer
 * spans). `rules` are the scanner rules to apply first, as ingestion does. Dedupe and throttle start
 * empty and see the samples in order. Throws PipelineConfigError when the draft does not compile.
 */
export function testPipeline(def: PipelineDraft, samples: unknown[], rules: CompiledSdsRule[] = [], now = Date.now()): PipelineTestResult {
  const metrics = new MetricCollector();
  const env: RunEnv = { now, state: newProcessorState(), metric: (name, measure, tags, value) => metrics.add(name, measure, tags, value) };
  const full = { id: def.id ?? 'test', name: def.name, signal: def.signal, filter: def.filter, enabled: true, processors: def.processors };
  const events: PipelineTestEvent[] = [];
  if (def.signal === 'logs') {
    const pl = compilePipeline(full, adapterFor('logs') as SignalAdapter<WorkingLog>);
    samples.forEach((raw, i) => events.push(testLog(def, pl, raw, i, env, rules)));
  } else {
    const pl = compilePipeline(full, adapterFor('spans') as SignalAdapter<SpanWork>);
    samples.forEach((raw, i) => events.push(testSpanEvent(def, pl, raw, i, env, rules)));
  }
  const dropped = events.filter((e) => e.dropped).length;
  return { events, kept: events.length - dropped, dropped, metrics: metrics.list() };
}
