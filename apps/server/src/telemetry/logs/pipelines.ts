// Log pipelines: loading and caching compiled pipelines per server, running them on logs (with
// per-processor error isolation and statistics) and previewing unsaved pipelines.
import { asc } from 'drizzle-orm';
import { logPipelines } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { LOG_PIPELINE_ERRORS_ATTRIBUTE, LOG_PROCESSOR_LABELS, type LogPipelineStats, type LogPreviewChange, type LogPreviewResult, type LogProcessor, type LogRecordView } from '../../shared/logs';
import { type Attrs, isPlainObject } from './attrs';
import { type CompiledProcessor, compileProcessor, compileQuery, type WorkingLog } from './processors';

export interface CompiledPipeline {
  id: string;
  name: string;
  filter: ((log: WorkingLog) => boolean) | null;
  processors: CompiledProcessor[];
  stats: LogPipelineStats;
}

export interface PipelineRunError {
  processor: number;
  name: string;
  error: string;
}

interface PipelineState {
  version: number;
  loadedVersion: number;
  loadedAt: number;
  pipelines: CompiledPipeline[] | null;
  loading: Promise<CompiledPipeline[]> | null;
  stats: Map<string, LogPipelineStats>;
}

/** Pipelines are reloaded at least this often so changes made on other instances apply too. */
const REFRESH_MS = 30_000;
const MAX_RECORDED_ERRORS = 10;
const STATES = new WeakMap<Ctx, PipelineState>();

function state(ctx: Ctx): PipelineState {
  let s = STATES.get(ctx);
  if (!s) {
    s = { version: 0, loadedVersion: -1, loadedAt: 0, pipelines: null, loading: null, stats: new Map() };
    STATES.set(ctx, s);
  }
  return s;
}

const emptyStats = (): LogPipelineStats => ({ processed: 0, dropped: 0, errors: 0, lastError: null, lastErrorAt: null });

/** Statistics of a pipeline since this server started. */
export function pipelineStats(ctx: Ctx, id: string): LogPipelineStats {
  const s = state(ctx).stats.get(id);
  return s ? { ...s } : emptyStats();
}

/** Call after any pipeline change; the next write reloads pipelines. */
export function invalidatePipelines(ctx: Ctx) {
  const s = state(ctx);
  s.version++;
  s.loadedAt = 0;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Compiles a processor list; invalid processors become stubs that fail (and are counted) on every log. */
export function compileProcessors(processors: LogProcessor[]): CompiledProcessor[] {
  return processors.map((p, index) => {
    try {
      return compileProcessor(p, index);
    } catch (err) {
      const message = errorText(err);
      return {
        index,
        type: p.type,
        label: p.name?.trim() || LOG_PROCESSOR_LABELS[p.type] || p.type,
        enabled: p.enabled !== false,
        run() {
          if (p.enabled === false) return 'skipped';
          throw new Error(`invalid configuration: ${message}`);
        },
      } satisfies CompiledProcessor;
    }
  });
}

export function compilePipeline(def: { id: string; name: string; filter: string; processors: LogProcessor[] }, stats: LogPipelineStats): CompiledPipeline {
  let filter: CompiledPipeline['filter'];
  try {
    filter = compileQuery(def.filter);
  } catch (err) {
    // A stored filter that no longer parses: the pipeline matches nothing until it is fixed.
    filter = () => false;
    stats.lastError = `filter: ${errorText(err)}`;
    stats.lastErrorAt = new Date().toISOString();
  }
  return { id: def.id, name: def.name, filter, processors: compileProcessors(def.processors), stats };
}

async function load(ctx: Ctx): Promise<CompiledPipeline[]> {
  const s = state(ctx);
  const rowsList = await ctx.db.select().from(logPipelines).orderBy(asc(logPipelines.position), asc(logPipelines.createdAt));
  const out: CompiledPipeline[] = [];
  for (const row of rowsList) {
    if (!row.enabled) continue;
    let stats = s.stats.get(row.id);
    if (!stats) {
      stats = emptyStats();
      s.stats.set(row.id, stats);
    }
    out.push(compilePipeline({ id: row.id, name: row.name, filter: row.filter, processors: row.processors as unknown as LogProcessor[] }, stats));
  }
  return out;
}

/** The enabled pipelines in order, compiled (cached until invalidated or 30 s old). */
export async function getPipelines(ctx: Ctx): Promise<CompiledPipeline[]> {
  const s = state(ctx);
  if (s.pipelines && s.loadedVersion === s.version && Date.now() - s.loadedAt < REFRESH_MS) return s.pipelines;
  if (s.loading) return s.loading;
  const version = s.version;
  s.loading = load(ctx)
    .then((list) => {
      s.pipelines = list;
      s.loadedVersion = version;
      s.loadedAt = Date.now();
      return list;
    })
    .catch((err) => {
      // Keep processing with the last known pipelines rather than failing every write.
      if (s.pipelines) {
        ctx.log.warn(`log pipelines: reload failed, using the previous version: ${errorText(err)}`);
        s.loadedAt = Date.now();
        return s.pipelines;
      }
      throw err;
    })
    .finally(() => {
      s.loading = null;
    });
  return s.loading;
}

export interface PipelineRunResult {
  dropped: boolean;
  /** Some processor applied a change (or recorded an error). */
  changed: boolean;
  errors: PipelineRunError[];
}

/** Runs one pipeline's processors on a log that matched its filter. */
export function runPipeline(p: Pick<CompiledPipeline, 'processors'>, log: WorkingLog): PipelineRunResult {
  let changed = false;
  const errors: PipelineRunError[] = [];
  for (const proc of p.processors) {
    try {
      const outcome = proc.run(log);
      if (outcome === 'dropped') return { dropped: true, changed, errors };
      if (outcome === 'ok') changed = true;
    } catch (err) {
      errors.push({ processor: proc.index, name: proc.label, error: errorText(err) });
    }
  }
  return { dropped: false, changed: changed || errors.length > 0, errors };
}

function recordErrors(log: WorkingLog, pipeline: string, errors: PipelineRunError[]) {
  const existing = log.attributes[LOG_PIPELINE_ERRORS_ATTRIBUTE];
  const list = Array.isArray(existing) ? existing.filter((e): e is string => typeof e === 'string') : [];
  for (const e of errors) {
    if (list.length >= MAX_RECORDED_ERRORS) break;
    list.push(`${pipeline} › ${e.name}: ${e.error}`.slice(0, 500));
  }
  log.attributes[LOG_PIPELINE_ERRORS_ATTRIBUTE] = list;
}

/** Runs every pipeline whose filter matches, in order. Never throws. */
export function runPipelines(pipelines: CompiledPipeline[], log: WorkingLog): { dropped: boolean; changed: boolean } {
  let changed = false;
  for (const p of pipelines) {
    try {
      if (p.filter && !p.filter(log)) continue;
    } catch {
      continue;
    }
    p.stats.processed++;
    const res = runPipeline(p, log);
    if (res.changed) changed = true;
    if (res.errors.length > 0) {
      p.stats.errors += res.errors.length;
      const last = res.errors[res.errors.length - 1]!;
      p.stats.lastError = `${last.name}: ${last.error}`;
      p.stats.lastErrorAt = new Date().toISOString();
      recordErrors(log, p.name, res.errors);
    }
    if (res.dropped) {
      p.stats.dropped++;
      return { dropped: true, changed };
    }
  }
  return { dropped: false, changed };
}

// ------------------------------------------------------------------------------------- preview

export function toRecordView(log: WorkingLog, id?: string): LogRecordView {
  return {
    ...(id ? { id } : {}),
    timestamp: new Date(log.timestamp).toISOString(),
    status: log.status,
    service: log.service,
    host: log.host,
    source: log.source,
    env: log.env,
    message: log.message,
    attributes: log.attributes,
    tags: log.tags,
    traceId: log.traceId,
    spanId: log.spanId,
  };
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>) {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else out.set(prefix, value);
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Field-level differences between two versions of a log. */
export function diffLogs(before: LogRecordView, after: LogRecordView | null): LogPreviewChange[] {
  if (!after) return [];
  const changes: LogPreviewChange[] = [];
  const reserved: Array<[string, keyof LogRecordView]> = [
    ['timestamp', 'timestamp'],
    ['status', 'status'],
    ['service', 'service'],
    ['host', 'host'],
    ['source', 'source'],
    ['env', 'env'],
    ['message', 'message'],
    ['trace_id', 'traceId'],
    ['span_id', 'spanId'],
  ];
  for (const [field, key] of reserved) {
    if (!same(before[key], after[key])) changes.push({ field, before: before[key] ?? null, after: after[key] ?? null });
  }
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  flatten(before.attributes, '', a);
  flatten(after.attributes, '', b);
  a.delete('');
  b.delete('');
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key);
    const y = b.get(key);
    if (!same(x, y)) changes.push({ field: `@${key}`, before: x ?? null, after: y ?? null });
  }
  for (const key of new Set([...Object.keys(before.tags), ...Object.keys(after.tags)])) {
    const x = before.tags[key];
    const y = after.tags[key];
    if (x !== y) changes.push({ field: `tags.${key}`, before: x ?? null, after: y ?? null });
  }
  return changes;
}

const clone = <T>(v: T): T => structuredClone(v);

/** Runs an unsaved pipeline over sample logs and reports each log before and after. */
export function previewPipeline(def: { name?: string; filter?: string; processors: LogProcessor[] }, logs: Array<{ id?: string; log: WorkingLog }>): LogPreviewResult[] {
  const filter = compileQuery(def.filter);
  const processors = compileProcessors(def.processors);
  return logs.map(({ id, log }) => {
    const input = toRecordView(clone(log), id);
    const working: WorkingLog = { ...log, attributes: clone(log.attributes) as Attrs, tags: { ...log.tags } };
    const matched = filter ? filter(working) : true;
    if (!matched) return { input, output: input, matched, dropped: false, changes: [], errors: [] };
    const res = runPipeline({ processors }, working);
    const output = res.dropped ? null : toRecordView(working, id);
    return { input, output, matched, dropped: res.dropped, changes: output ? diffLogs(input, output) : [], errors: res.errors };
  });
}
