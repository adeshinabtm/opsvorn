// Field access for the two signals pipelines process: logs (normalized WorkingLog, a private copy
// that is changed in place) and spans (SpanWork, copied on the first change so the caller's spans
// are never mutated). Queries use the same search syntax as the Logs and Traces explorers.
import type { PipelineSignal } from '../../shared/pipelines';
import { compileSearchMatcher, getAttribute, type SearchMatchSchema, tryParseSearch } from '../../shared/search';
import { type Attrs, attrPath, deletePath, isPlainObject, setPath, stringify } from '../logs/attrs';
import { compileQuery, readField, type WorkingLog } from '../logs/processors';
import type { SpanInput } from '../types';

export class PipelineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineConfigError';
  }
}

/** A span while it moves through pipelines; `span` is replaced by a deep copy before the first change. */
export interface SpanWork {
  span: SpanInput;
  copied: boolean;
}

export type Matcher<E> = (event: E) => boolean;

/** Deep copy of plain objects and arrays (other values are shared: they are never changed in place). */
export function deepCopy<T>(v: T): T {
  if (Array.isArray(v)) return v.map(deepCopy) as T;
  if (isPlainObject(v)) {
    const out: Attrs = {};
    for (const [k, x] of Object.entries(v)) out[k] = deepCopy(x);
    return out as T;
  }
  return v;
}

/** The span to change: copied (attributes, resource attributes and events) on the first call. */
export function mutableSpan(w: SpanWork): SpanInput {
  if (!w.copied) {
    const s = w.span;
    w.span = {
      ...s,
      attributes: isPlainObject(s.attributes) ? deepCopy(s.attributes) : {},
      resourceAttributes: isPlainObject(s.resourceAttributes) ? deepCopy(s.resourceAttributes) : {},
      events: Array.isArray(s.events) ? s.events.map((e) => ({ ...e, attributes: isPlainObject(e?.attributes) ? deepCopy(e.attributes) : {} })) : [],
      links: Array.isArray(s.links) ? s.links : [],
    };
    w.copied = true;
  }
  return w.span;
}

// ---------------------------------------------------------------- spans

const spanResource = (s: SpanInput) => s.resource ?? null;
const spanName = (s: SpanInput) => s.name;
const spanDuration = (s: SpanInput) => (Number.isFinite(s.durationUs) ? s.durationUs / 1000 : null);

const SPAN_FIELDS: Record<string, (s: SpanInput) => unknown> = {
  service: (s) => s.service,
  env: (s) => s.env ?? null,
  host: (s) => s.host ?? null,
  version: (s) => s.version ?? null,
  status: (s) => s.status,
  kind: (s) => s.kind,
  resource: spanResource,
  resource_name: spanResource,
  name: spanName,
  operation_name: spanName,
  trace_id: (s) => s.traceId,
  span_id: (s) => s.spanId,
  parent_id: (s) => s.parentSpanId ?? null,
  status_message: (s) => s.statusMessage ?? null,
  duration: spanDuration,
  '@duration': spanDuration,
  timestamp: (s) => new Date(s.startUs / 1000),
};

/** Span field by search name: reserved fields, else span attributes, then resource attributes. */
export function readSpanField(s: SpanInput, field: string): unknown {
  const known = SPAN_FIELDS[field] ?? SPAN_FIELDS[field.toLowerCase()];
  if (known) return known(s);
  const path = attrPath(field);
  const v = getAttribute(s.attributes, path);
  return v !== undefined ? v : getAttribute(s.resourceAttributes, path);
}

export const SPAN_MATCH: SearchMatchSchema<SpanInput> = {
  get: readSpanField,
  text: (s) => `${s.resource ?? ''} ${s.name}`,
  durationFields: new Set(['duration', '@duration']),
  lowercaseFields: new Set(['status', 'kind', 'trace_id', 'span_id', 'parent_id']),
};

function compileSpanQuery(query: string): Matcher<SpanInput> | null {
  const q = query.trim();
  if (!q) return null;
  const parsed = tryParseSearch(q);
  if (parsed.error) throw new PipelineConfigError(`Invalid query "${q}": ${parsed.error.message}`);
  if (parsed.node.type === 'all') return null;
  return compileSearchMatcher(parsed.node, SPAN_MATCH);
}

// ---------------------------------------------------------------- adapters

/** Reserved log fields a processor may clear or rename into. */
const LOG_CLEARABLE = new Set(['host', 'env', 'source', 'trace_id', 'span_id']);
const LOG_SETTABLE = new Set(['service', 'host', 'env', 'source']);
const SPAN_CLEARABLE = new Set(['host', 'env', 'version', 'status_message']);
const SPAN_SETTABLE = new Set(['host', 'env', 'version']);

type FieldRef = { kind: 'attr'; path: string } | { kind: 'tag'; key: string } | { kind: 'reserved'; name: string };

/** Everything processors, quotas and the scanner need from an event, per signal. */
export interface SignalAdapter<E> {
  signal: PipelineSignal;
  compile(query: string | null | undefined): Matcher<E> | null;
  read(e: E, field: string): unknown;
  service(e: E): string;
  isError(e: E): boolean;
  traceId(e: E): string | null;
  /** Content used to sample or deduplicate events without a trace id. */
  content(e: E): string;
  /** Approximate size in bytes (quotas). */
  size(e: E): number;
  /** Field names accepted by remove/rename (throws PipelineConfigError when not supported). */
  checkField(field: string, use: 'remove' | 'rename_from' | 'rename_to'): void;
  addTag(e: E, key: string, value: string, override: boolean): boolean;
  addAttribute(e: E, path: string, value: string, override: boolean): boolean;
  remove(e: E, field: string): boolean;
  rename(e: E, from: string, to: string, keepSource: boolean, override: boolean): boolean;
}

const isSet = (v: unknown) => v !== undefined && v !== null && v !== '';
const tagText = (v: unknown) => (typeof v === 'string' ? v : stringify(v));

function logRef(field: string): FieldRef {
  const f = field.trim();
  if (f.startsWith('@')) return { kind: 'attr', path: attrPath(f) };
  if (f.startsWith('tags.')) return { kind: 'tag', key: f.slice(5) };
  if (f === 'service' || f === 'host' || f === 'env' || f === 'source' || f === 'trace_id' || f === 'span_id' || f === 'message' || f === 'status') return { kind: 'reserved', name: f };
  return { kind: 'tag', key: f };
}

function setLogReserved(log: WorkingLog, name: string, value: unknown): void {
  const text = value === null || value === undefined ? null : tagText(value).slice(0, 200) || null;
  if (name === 'service') log.service = text;
  else if (name === 'host') log.host = text;
  else if (name === 'env') log.env = text;
  else if (name === 'source') log.source = text;
  else if (name === 'trace_id') log.traceId = text;
  else if (name === 'span_id') log.spanId = text;
}

export const LOG_ADAPTER: SignalAdapter<WorkingLog> = {
  signal: 'logs',
  compile: (query) => {
    try {
      return compileQuery(query);
    } catch (err) {
      throw new PipelineConfigError(err instanceof Error ? err.message : String(err));
    }
  },
  read: (log, field) => readField(log, field),
  service: (log) => log.service ?? '',
  isError: (log) => log.status === 'error' || log.status === 'critical',
  traceId: (log) => log.traceId,
  content: (log) => `${log.service ?? ''}\u0000${log.status}\u0000${log.message}`,
  size: (log) => estimateLogSize(log),
  checkField(field, use) {
    const ref = logRef(field);
    if (ref.kind === 'attr' && !ref.path) throw new PipelineConfigError(`"${field}" is not a field`);
    if (ref.kind === 'tag' && !ref.key) throw new PipelineConfigError(`"${field}" is not a field`);
    if (ref.kind === 'reserved') {
      const ok = use === 'rename_to' ? LOG_SETTABLE.has(ref.name) : use === 'remove' ? LOG_CLEARABLE.has(ref.name) : ref.name !== 'message' && ref.name !== 'status';
      if (!ok) throw new PipelineConfigError(`"${ref.name}" cannot be ${use === 'remove' ? 'removed' : 'renamed'}`);
    }
  },
  addTag(log, key, value, override) {
    if (!override && log.tags[key] !== undefined) return false;
    if (log.tags[key] === value) return false;
    log.tags[key] = value;
    return true;
  },
  addAttribute(log, path, value, override) {
    if (!override && isSet(getAttribute(log.attributes, attrPath(path)))) return false;
    return setPath(log.attributes, path, value);
  },
  remove(log, field) {
    const ref = logRef(field);
    if (ref.kind === 'attr') return deletePath(log.attributes, ref.path);
    if (ref.kind === 'tag') {
      if (log.tags[ref.key] !== undefined) {
        delete log.tags[ref.key];
        return true;
      }
      // A bare name that is not a tag is an attribute, as in searches.
      return !field.startsWith('tags.') && deletePath(log.attributes, ref.key);
    }
    if (!LOG_CLEARABLE.has(ref.name)) return false;
    if (readField(log, ref.name) === null) return false;
    setLogReserved(log, ref.name, null);
    return true;
  },
  rename(log, from, to, keepSource, override) {
    const src = logRef(from);
    // A bare name that is not a tag is an attribute, as in searches.
    let source: FieldRef = src;
    if (src.kind === 'tag' && log.tags[src.key] === undefined && !from.trim().startsWith('tags.')) source = { kind: 'attr', path: src.key };
    const value = source.kind === 'attr' ? getAttribute(log.attributes, source.path) : source.kind === 'tag' ? log.tags[source.key] : readField(log, source.name);
    if (!isSet(value)) return false;
    const dst = logRef(to);
    const current = dst.kind === 'attr' ? getAttribute(log.attributes, dst.path) : dst.kind === 'tag' ? log.tags[dst.key] : readField(log, dst.name);
    if (isSet(current) && !override) return false;
    if (!keepSource) {
      if (source.kind === 'reserved') setLogReserved(log, source.name, null);
      else if (source.kind === 'tag') delete log.tags[source.key];
      else deletePath(log.attributes, source.path);
    }
    if (dst.kind === 'attr') setPath(log.attributes, dst.path, value);
    else if (dst.kind === 'tag') log.tags[dst.key] = tagText(value);
    else setLogReserved(log, dst.name, value);
    return true;
  },
};

function spanRef(field: string): FieldRef {
  const f = field.trim();
  if (f.startsWith('@')) return { kind: 'attr', path: attrPath(f) };
  if (f.startsWith('tags.')) return { kind: 'attr', path: f.slice(5) };
  if (SPAN_FIELDS[f]) return { kind: 'reserved', name: f };
  return { kind: 'attr', path: f };
}

function setSpanReserved(s: SpanInput, name: string, value: unknown): void {
  const text = value === null || value === undefined ? null : tagText(value).slice(0, 200) || null;
  if (name === 'host') s.host = text;
  else if (name === 'env') s.env = text;
  else if (name === 'version') s.version = text;
  else if (name === 'status_message') s.statusMessage = text;
}

export const SPAN_ADAPTER: SignalAdapter<SpanWork> = {
  signal: 'spans',
  compile: (query) => {
    const m = compileSpanQuery(query ?? '');
    return m ? (w) => m(w.span) : null;
  },
  read: (w, field) => readSpanField(w.span, field),
  service: (w) => w.span.service ?? '',
  isError: (w) => w.span.status === 'error',
  traceId: (w) => w.span.traceId ?? null,
  content: (w) => `${w.span.service}\u0000${w.span.name}\u0000${w.span.resource ?? ''}\u0000${w.span.status}`,
  size: (w) => estimateSpanSize(w.span),
  checkField(field, use) {
    const ref = spanRef(field);
    if (ref.kind === 'attr' && !ref.path) throw new PipelineConfigError(`"${field}" is not a field`);
    if (ref.kind === 'reserved') {
      const ok = use === 'rename_to' ? SPAN_SETTABLE.has(ref.name) : use === 'remove' ? SPAN_CLEARABLE.has(ref.name) : SPAN_CLEARABLE.has(ref.name) || SPAN_SETTABLE.has(ref.name);
      if (!ok) throw new PipelineConfigError(`"${ref.name}" cannot be ${use === 'remove' ? 'removed' : 'renamed'} on spans`);
    }
  },
  // Spans have no separate tags: tags are span attributes.
  addTag(w, key, value, override) {
    return SPAN_ADAPTER.addAttribute(w, key, value, override);
  },
  addAttribute(w, path, value, override) {
    const p = attrPath(path);
    const current = getAttribute(w.span.attributes, p);
    if (current === value || (!override && isSet(current))) return false;
    return setPath(mutableSpan(w).attributes, p, value);
  },
  remove(w, field) {
    const ref = spanRef(field);
    if (ref.kind === 'reserved') {
      if (!SPAN_CLEARABLE.has(ref.name) || !isSet(readSpanField(w.span, ref.name))) return false;
      setSpanReserved(mutableSpan(w), ref.name, null);
      return true;
    }
    if (ref.kind !== 'attr') return false;
    const inAttrs = getAttribute(w.span.attributes, ref.path) !== undefined;
    const inResource = getAttribute(w.span.resourceAttributes, ref.path) !== undefined;
    if (!inAttrs && !inResource) return false;
    const s = mutableSpan(w);
    if (inAttrs) deletePath(s.attributes, ref.path);
    if (inResource) deletePath(s.resourceAttributes, ref.path);
    return true;
  },
  rename(w, from, to, keepSource, override) {
    const src = spanRef(from);
    const value = src.kind === 'reserved' ? readSpanField(w.span, src.name) : src.kind === 'attr' ? spanAttribute(w.span, src.path) : undefined;
    if (!isSet(value)) return false;
    const dst = spanRef(to);
    const current = dst.kind === 'reserved' ? readSpanField(w.span, dst.name) : dst.kind === 'attr' ? getAttribute(w.span.attributes, dst.path) : undefined;
    if (isSet(current) && !override) return false;
    const s = mutableSpan(w);
    if (!keepSource) {
      if (src.kind === 'reserved') setSpanReserved(s, src.name, null);
      else if (src.kind === 'attr' && !deletePath(s.attributes, src.path)) deletePath(s.resourceAttributes, src.path);
    }
    if (dst.kind === 'reserved') setSpanReserved(s, dst.name, value);
    else if (dst.kind === 'attr') setPath(s.attributes, dst.path, value);
    return true;
  },
};

function spanAttribute(s: SpanInput, path: string): unknown {
  const v = getAttribute(s.attributes, path);
  return v !== undefined ? v : getAttribute(s.resourceAttributes, path);
}

export function adapterFor(signal: 'logs'): SignalAdapter<WorkingLog>;
export function adapterFor(signal: 'spans'): SignalAdapter<SpanWork>;
export function adapterFor(signal: PipelineSignal): SignalAdapter<WorkingLog> | SignalAdapter<SpanWork>;
export function adapterFor(signal: PipelineSignal) {
  return signal === 'logs' ? LOG_ADAPTER : SPAN_ADAPTER;
}

// ---------------------------------------------------------------- sizes

/** Rough JSON size of a value (cheap: no serialization; capped walk). */
export function estimateSize(v: unknown, depth = 0): number {
  switch (typeof v) {
    case 'string':
      return v.length + 2;
    case 'number':
      return 8;
    case 'boolean':
      return 5;
    case 'undefined':
      return 0;
    default:
      break;
  }
  if (v === null) return 4;
  if (depth > 8) return 16;
  if (Array.isArray(v)) {
    let n = 2;
    for (const x of v) n += estimateSize(x, depth + 1) + 1;
    return n;
  }
  if (typeof v === 'object') {
    let n = 2;
    for (const [k, x] of Object.entries(v as Attrs)) n += k.length + 4 + estimateSize(x, depth + 1);
    return n;
  }
  return 8;
}

export function estimateLogSize(log: WorkingLog): number {
  let n = 80 + log.message.length;
  for (const v of [log.service, log.host, log.source, log.env, log.traceId, log.spanId]) if (v) n += v.length + 12;
  return n + estimateSize(log.attributes) + estimateSize(log.tags);
}

export function estimateSpanSize(s: SpanInput): number {
  let n = 160 + (s.name?.length ?? 0) + (s.resource?.length ?? 0) + (s.service?.length ?? 0) + (s.statusMessage?.length ?? 0);
  n += estimateSize(s.attributes) + estimateSize(s.resourceAttributes);
  if (Array.isArray(s.events) && s.events.length) n += estimateSize(s.events);
  return n;
}

/** A field value as text for grouping keys ('' when absent). */
export function keyText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  return stringify(v);
}
