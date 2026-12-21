// The pipelines stage of ingestion, called by writeLogs and writeSpans before storage:
//   1. Sensitive Data Scanner rules (redact, mask, hash or tag what they find)
//   2. ingest pipelines in order (filter, processors; a drop ends the chain)
//   3. daily quotas
//   4. destinations (archives, forwarders) receive the final event, and with includeDropped also
//      the events stages 2 and 3 dropped
// A failing stage leaves the event as it was before that stage and counts an error (fail open).
import type { Ctx } from '../../engine/context';
import { LOG_TRUNCATED_ATTRIBUTE } from '../../shared/logs';
import type { PipelineSignal } from '../../shared/pipelines';
import { isPlainObject } from '../logs/attrs';
import { normalizeLog } from '../logs/normalize';
import type { WorkingLog } from '../logs/processors';
import type { LogInput, SpanInput } from '../types';
import { activeFor, type SignalConfig } from './config';
import { adapterFor, type SignalAdapter, type SpanWork } from './fields';
import { type CompiledPipeline, type CompiledProcessor, type RunEnv, runPipeline, type StepResult } from './processors';
import { type Finding, scanLog, scanSpan } from './sds';
import { pipelinesState, getPipelinesConfig, type PipelinesState } from './state';
import { errorText } from './destinations/queue';
import { findingTime } from './findings';
import { type BatchStats, TimedBatchStats } from './stats';

export interface Applied<T> {
  /** What continues to storage (the same objects when nothing changed them). */
  records: T[];
  /** Events dropped by pipelines or quotas (count them as accepted). */
  dropped: number;
}

/** Writes spans that pipelines dropped without storing them (trace metrics still count them). */
export type DroppedSpansWriter = (spans: SpanInput[]) => Promise<unknown>;

export async function applyPipelines(ctx: Ctx, signal: 'logs', input: LogInput[]): Promise<Applied<LogInput>>;
export async function applyPipelines(ctx: Ctx, signal: 'spans', input: SpanInput[], writeDropped?: DroppedSpansWriter): Promise<Applied<SpanInput>>;
export async function applyPipelines(
  ctx: Ctx,
  signal: PipelineSignal,
  input: LogInput[] | SpanInput[],
  writeDropped?: DroppedSpansWriter,
): Promise<Applied<LogInput> | Applied<SpanInput>> {
  if (!Array.isArray(input) || input.length === 0) return { records: input, dropped: 0 } as Applied<LogInput>;
  const s = pipelinesState(ctx);
  const cfg = await getPipelinesConfig(ctx);
  if (!activeFor(cfg, signal)) {
    const batch = new TimedBatchStats(Date.now());
    for (const e of input) {
      const b = batch.at(eventTime(signal, e));
      b.received++;
      b.stored++;
    }
    batch.mergeInto(s.stats, signal);
    return { records: input, dropped: 0 } as Applied<LogInput>;
  }
  await s.destinations.backpressure(signal);
  if (signal === 'logs') return applyToLogs(s, cfg.logs, input as LogInput[]);
  const out = applyToSpans(s, cfg.spans, input as SpanInput[]);
  if (out.droppedSpans.length && writeDropped) {
    try {
      await writeDropped(out.droppedSpans);
    } catch (err) {
      s.stats.error('pipeline');
      ctx.log.warn(`pipelines: could not count dropped spans: ${errorText(err)}`);
    }
  }
  return { records: out.records, dropped: out.droppedSpans.length };
}

/** When an intake record happened (ms), or NaN when it does not say. */
function eventTime(signal: PipelineSignal, e: unknown): number {
  if (!isPlainObject(e)) return Number.NaN;
  const t = signal === 'logs' ? e.timestamp : typeof e.startUs === 'number' ? e.startUs / 1000 : Number.NaN;
  return typeof t === 'number' ? t : Number.NaN;
}

/** Counts per pipeline and processor, and whether a processor changed the event. */
class Observer<E> {
  changed = false;
  private pipeline!: CompiledPipeline<E>;
  private b!: BatchStats;
  readonly fn = (p: CompiledProcessor<E>, result: StepResult) => {
    if (result === 'nomatch') return;
    if (result === 'changed') this.changed = true;
    const c = this.b.processor(this.pipeline.id, this.pipeline.name, p.id, p.name, p.type);
    c.matched++;
    if (result === 'dropped') c.dropped++;
  };
  start(pl: CompiledPipeline<E>, b: BatchStats) {
    this.pipeline = pl;
    this.b = b;
  }
}

function countFindings(s: PipelinesState, b: BatchStats, signal: PipelineSignal, service: string | null, findings: Finding[], at: number): void {
  if (!findings.length) return;
  b.scanned++;
  let redacting = false;
  for (const f of findings) {
    b.findings += f.count;
    const r = b.rules.get(f.rule.id);
    if (r) r.count += f.count;
    else b.rules.set(f.rule.id, { name: f.rule.name, count: f.count });
    if (f.rule.action !== 'tag') redacting = true;
  }
  if (redacting) b.redacted++;
  s.findings.add(signal, service, findings, at);
}

/** Stages 2 and 3; returns what dropped the event (a "pipeline: processor" or "quota: name" label). */
function process<E>(s: PipelinesState, sc: SignalConfig<E>, a: SignalAdapter<E>, e: E, env: RunEnv, b: BatchStats, obs: Observer<E>): string | null {
  for (const pl of sc.pipelines) {
    if (pl.filter && !pl.filter(e)) continue;
    const pc = b.pipeline(pl.id, pl.name);
    pc.in++;
    obs.start(pl, b);
    let by: CompiledProcessor<E> | null = null;
    try {
      by = runPipeline(pl, e, env, obs.fn);
    } catch {
      b.errors++;
    }
    if (by) {
      pc.dropped++;
      b.droppedPipeline++;
      return `${pl.name}: ${by.name}`;
    }
    pc.out++;
  }
  if (!sc.quotas.length) return null;
  try {
    const q = s.quotas.apply(sc.quotas, e, a, env.now);
    if (q) {
      b.droppedQuota++;
      const c = b.quotas.get(q.id);
      if (c) c.dropped++;
      else b.quotas.set(q.id, { name: q.name, dropped: 1 });
      return `quota: ${q.name}`;
    }
  } catch {
    s.stats.error('quota');
  }
  return null;
}

function applyToLogs(s: PipelinesState, sc: SignalConfig<WorkingLog>, input: LogInput[]): Applied<LogInput> {
  const now = Date.now();
  const a = adapterFor('logs');
  const batch = new TimedBatchStats(now);
  const obs = new Observer<WorkingLog>();
  const env: RunEnv = { now, state: s.processors, metric: (name, measure, tags, value) => s.metrics.add(name, measure, tags, value) };
  const forward = s.destinations.has('logs');
  const records: LogInput[] = [];
  let dropped = 0;

  for (const record of input) {
    // Not a log: storage rejects it with the usual error.
    if (!record || typeof record !== 'object') {
      batch.current.received++;
      records.push(record);
      continue;
    }
    let n: ReturnType<typeof normalizeLog>;
    try {
      n = normalizeLog(record, now);
    } catch {
      batch.current.received++;
      batch.current.errors++;
      records.push(record);
      continue;
    }
    const log = n.log;
    const b = batch.at(log.timestamp);
    b.received++;
    let changed = false;
    if (sc.rules.length) {
      try {
        const scan = scanLog(log, sc.rules);
        if (scan.changed) changed = true;
        countFindings(s, b, 'logs', log.service, scan.findings, findingTime(log.timestamp, now));
      } catch {
        s.stats.error('sds');
      }
    }
    obs.changed = false;
    env.truncated = n.truncated;
    const droppedBy = process(s, sc, a, log, env, b, obs);
    if (obs.changed) changed = true;
    if (forward) s.destinations.dispatch('logs', log, droppedBy);
    if (droppedBy) {
      dropped++;
      continue;
    }
    b.stored++;
    records.push(changed ? toLogInput(log, n.truncated) : record);
  }
  batch.mergeInto(s.stats, 'logs');
  return { records, dropped };
}

/** A changed log as an intake record (storage normalizes it again, which keeps it as it is). */
function toLogInput(log: WorkingLog, truncated: Set<string>): LogInput {
  let attributes = log.attributes;
  if (truncated.size) {
    const prev = attributes[LOG_TRUNCATED_ATTRIBUTE];
    const merged = new Set([...(Array.isArray(prev) ? prev.map(String) : []), ...truncated]);
    attributes = { ...attributes, [LOG_TRUNCATED_ATTRIBUTE]: [...merged] };
  }
  return {
    timestamp: log.timestamp,
    status: log.status,
    message: log.message,
    service: log.service,
    host: log.host,
    source: log.source,
    env: log.env,
    attributes,
    tags: log.tags,
    traceId: log.traceId,
    spanId: log.spanId,
  };
}

function applyToSpans(s: PipelinesState, sc: SignalConfig<SpanWork>, input: SpanInput[]): { records: SpanInput[]; droppedSpans: SpanInput[] } {
  const now = Date.now();
  const a = adapterFor('spans');
  const batch = new TimedBatchStats(now);
  const obs = new Observer<SpanWork>();
  const env: RunEnv = { now, state: s.processors, metric: (name, measure, tags, value) => s.metrics.add(name, measure, tags, value) };
  const forward = s.destinations.has('spans');
  const records: SpanInput[] = [];
  const droppedSpans: SpanInput[] = [];

  for (const span of input) {
    if (!isPlainObject(span)) {
      batch.current.received++;
      records.push(span);
      continue;
    }
    const b = batch.at(eventTime('spans', span));
    b.received++;
    const w: SpanWork = { span, copied: false };
    if (sc.rules.length) {
      try {
        countFindings(s, b, 'spans', span.service ?? null, scanSpan(w, sc.rules).findings, findingTime(span.startUs / 1000, now));
      } catch {
        s.stats.error('sds');
      }
    }
    const droppedBy = process(s, sc, a, w, env, b, obs);
    if (forward) s.destinations.dispatch('spans', w, droppedBy);
    if (droppedBy) droppedSpans.push(w.span);
    else {
      b.stored++;
      records.push(w.span);
    }
  }
  batch.mergeInto(s.stats, 'spans');
  return { records, droppedSpans };
}
