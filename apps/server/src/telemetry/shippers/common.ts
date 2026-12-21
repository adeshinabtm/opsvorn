// Helpers shared by the shipper protocols (syslog, Splunk HEC, Elasticsearch, platform drains).
import { isObject, parseTimestamp } from '../intake/common';
import { normalizeSpanId, normalizeTraceId, statusFrom } from '../logs/values';
import type { LogInput, LogStatus } from '../types';

export const MESSAGE_KEYS = ['message', 'msg', 'log'];
const STATUS_KEYS = ['level', 'severity', 'status', 'loglevel', 'log_level', 'levelname', 'log.level', 'severity_text'];
const SERVICE_KEYS = ['service', 'service.name', 'dd.service'];
const ENV_KEYS = ['env', 'environment', 'service.environment', 'deployment.environment', 'dd.env'];
const VERSION_KEYS = ['version', 'service.version', 'dd.version'];
const HOST_KEYS = ['host', 'hostname', 'host.name', 'host.hostname'];
const TRACE_KEYS = ['trace_id', 'traceId', 'trace.id', 'dd.trace_id', 'otel.trace_id'];
const SPAN_KEYS = ['span_id', 'spanId', 'span.id', 'dd.span_id', 'otel.span_id'];
const TIME_KEYS = ['@timestamp', 'timestamp', 'time', 'ts', 'date', 'datetime'];
const MAX_JSON = 256 * 1024;

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Reads `a.b.c` from flat (`{"a.b.c": 1}`), nested (`{a: {b: {c: 1}}}`) or mixed objects. */
export function pathGet(obj: Record<string, unknown>, path: string): unknown {
  if (own(obj, path)) return obj[path];
  for (let i = path.indexOf('.'); i > 0; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i);
    const child = own(obj, head) ? obj[head] : undefined;
    if (isObject(child)) {
      const v = pathGet(child, path.slice(i + 1));
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

/** Like pathGet, but removes the value (and parents left empty). */
export function pathTake(obj: Record<string, unknown>, path: string): unknown {
  if (own(obj, path)) {
    const v = obj[path];
    delete obj[path];
    return v;
  }
  for (let i = path.indexOf('.'); i > 0; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i);
    const child = own(obj, head) ? obj[head] : undefined;
    if (isObject(child)) {
      const v = pathTake(child, path.slice(i + 1));
      if (v !== undefined) {
        if (Object.keys(child).length === 0) delete obj[head];
        return v;
      }
    }
  }
  return undefined;
}

/** A short scalar as a trimmed string (null for objects, arrays and blanks). */
export function str(v: unknown, max = 255): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t.slice(0, max) : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
}

/** Takes the first key that yields a usable value (other matching keys are left in place). */
export function takeFirst<T>(obj: Record<string, unknown>, keys: string[], pick: (v: unknown) => T | null): T | null {
  for (const k of keys) {
    const v = pathGet(obj, k);
    if (v === undefined || v === null) continue;
    const out = pick(v);
    if (out !== null) {
      pathTake(obj, k);
      return out;
    }
  }
  return null;
}

export const levelOf = (v: unknown): LogStatus | null => statusFrom(v, { pino: true });

/** Parses text that is a single JSON object; null otherwise. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (t.length < 2 || t.length > MAX_JSON || t.charCodeAt(0) !== 123 || t.charCodeAt(t.length - 1) !== 125) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** Well-known fields pulled out of a structured log object; whatever is left is `rest`. */
export interface LogFields {
  message: string | null;
  status: LogStatus | null;
  service: string | null;
  env: string | null;
  version: string | null;
  host: string | null;
  timestamp: number | null;
  traceId: string | null;
  spanId: string | null;
  rest: Record<string, unknown>;
}

/** Extracts the common fields from a JSON log object (mutates and returns it as `rest`). */
export function extractLogFields(obj: Record<string, unknown>, messageKeys = MESSAGE_KEYS): LogFields {
  let message: string | null = null;
  for (const k of messageKeys) {
    const v = pathGet(obj, k);
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      message = String(v);
      pathTake(obj, k);
      break;
    }
  }
  return {
    message,
    status: takeFirst(obj, STATUS_KEYS, levelOf),
    service: takeFirst(obj, SERVICE_KEYS, (v) => str(v)),
    env: takeFirst(obj, ENV_KEYS, (v) => str(v)),
    version: takeFirst(obj, VERSION_KEYS, (v) => str(v)),
    host: takeFirst(obj, HOST_KEYS, (v) => str(v)),
    timestamp: takeFirst(obj, TIME_KEYS, parseTimestamp),
    traceId: takeFirst(obj, TRACE_KEYS, normalizeTraceId),
    spanId: takeFirst(obj, SPAN_KEYS, normalizeSpanId),
    rest: obj,
  };
}

/**
 * Merges a message that is a JSON object into the log, like the HTTP log intake: the JSON
 * message replaces the text (the raw JSON stays when it has none), its level, service, env and
 * trace ids win, its host and time fill in only what the envelope lacks, and the remaining keys
 * become attributes. Returns whether the message was JSON.
 */
export function mergeJsonMessage(log: LogInput, opts: { hasTimestamp: boolean }): boolean {
  const obj = parseJsonObject(log.message);
  if (!obj) return false;
  const f = extractLogFields(obj);
  if (f.message !== null) log.message = f.message;
  if (f.status) log.status = f.status;
  if (f.service) log.service = f.service;
  if (f.env) log.env = f.env;
  if (f.version) log.tags.version ??= f.version;
  if (f.host && !log.host) log.host = f.host;
  if (f.timestamp !== null && !opts.hasTimestamp) log.timestamp = f.timestamp;
  if (f.traceId) log.traceId = f.traceId;
  if (f.spanId) log.spanId = f.spanId;
  log.attributes = { ...log.attributes, ...f.rest };
  return true;
}

/** "2xx" style class of an HTTP status code ("other" for anything else). */
export function statusClass(code: number | null | undefined): string {
  if (typeof code !== 'number' || !Number.isFinite(code) || code < 100 || code > 599) return 'other';
  return `${Math.floor(code / 100)}xx`;
}

/** HTTP status → log status (5xx error, 4xx warn). */
export function httpLogStatus(code: number | null | undefined): LogStatus {
  if (typeof code !== 'number') return 'info';
  if (code >= 500) return 'error';
  if (code >= 400) return 'warn';
  return 'info';
}

/** A finite number from a number or numeric string. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Sets an attribute, skipping empty values (and never going through a `__proto__` setter). */
export function setAttr(attrs: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined || value === null || value === '' || key === '__proto__') return;
  attrs[key] = value;
}

/** Bounded map that evicts the least recently used entries beyond `max`. */
export class LruMap<K, V> {
  private map = new Map<K, V>();
  constructor(private max: number) {}
  get size(): number {
    return this.map.size;
  }
  get(key: K): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  has(key: K): boolean {
    return this.map.has(key);
  }
  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }
  delete(key: K): boolean {
    return this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}
