// Datadog trace payloads → SpanInput. Tracers speak the trace API of the Datadog Agent
// (pkg/trace/api in DataDog/datadog-agent):
//   /v0.3/traces, /v0.4/traces  msgpack (or JSON) array of traces; a trace is an array of span maps
//   /v0.5/traces                msgpack [string table, traces]; a span is a 12-element array whose
//                               strings are indices into the table
//   /v0.7/traces                msgpack TracerPayload (trace chunks carrying their sampling priority)
// The Datadog Agent forwards the same TracerPayloads inside a protobuf AgentPayload (agent-payload.ts).
// Everything is decoded into the model below and converted by convertDdPayload.
import type { IncomingHttpHeaders } from 'node:http';
import type { SamplingMechanism } from '../../shared/sampling';
import { clip, isObject } from '../intake/common';
import type { Converted } from '../intake/otlp-convert';
import type { SpanEventInput, SpanInput, SpanKind, SpanLinkInput } from '../types';
import { decodeMsgpack, type MsgpackLimits } from './msgpack';
import { datadogKeepRate, probability, weightForRate } from './weights';

export const DD_TRACE_VERSIONS = ['v0.3', 'v0.4', 'v0.5', 'v0.7'] as const;
export type DdTraceVersion = (typeof DD_TRACE_VERSIONS)[number];

export class DdDecodeError extends Error {}

export interface DdSpanLink {
  traceId: bigint;
  traceIdHigh: bigint;
  spanId: bigint;
  attributes: Record<string, string>;
  tracestate: string;
  flags: number;
}

export interface DdSpanEvent {
  timeUnixNano: bigint;
  name: string;
  attributes: Record<string, unknown>;
}

/** A Datadog span; ids are unsigned 64-bit integers, start and duration nanoseconds. */
export interface DdSpan {
  service: string;
  name: string;
  resource: string;
  type: string;
  traceId: bigint;
  spanId: bigint;
  parentId: bigint;
  start: bigint;
  duration: bigint;
  error: number;
  meta: Record<string, string>;
  metrics: Record<string, number>;
  links: DdSpanLink[];
  events: DdSpanEvent[];
}

export interface DdChunk {
  /** Sampling priority of the trace (null when unknown: tracer formats carry it on the root span). */
  priority: number | null;
  origin: string;
  spans: DdSpan[];
  tags: Record<string, string>;
  /** The tracer dropped the trace and only sent single-span-sampled spans. */
  droppedTrace: boolean;
}

export interface DdTracerPayload {
  containerId: string;
  languageName: string;
  languageVersion: string;
  tracerVersion: string;
  runtimeId: string;
  chunks: DdChunk[];
  tags: Record<string, string>;
  env: string;
  hostname: string;
  appVersion: string;
}

/** PriorityNone in the Datadog Agent: the chunk's priority is not known. */
const PRIORITY_NONE = -128;
const MAX_ATTR_LENGTH = 32_768;

const MSGPACK_LIMITS: MsgpackLimits = { maxDepth: 32 };

// ---------------------------------------------------------------- value coercion

/** An unsigned 64-bit id from a msgpack/JSON integer or a decimal string (negative ints wrap like Go's uint64). */
function u64(v: unknown): bigint {
  if (typeof v === 'bigint') return BigInt.asUintN(64, v);
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt.asUintN(64, BigInt(Math.trunc(v))) : 0n;
  if (typeof v === 'string' && /^-?\d{1,20}$/.test(v.trim())) return BigInt.asUintN(64, BigInt(v.trim()));
  return 0n;
}

/** A signed 64-bit integer (start/duration nanoseconds). */
function i64(v: unknown): bigint {
  if (typeof v === 'bigint') return BigInt.asIntN(64, v);
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt(Math.trunc(v)) : 0n;
  if (typeof v === 'string' && /^-?\d{1,20}$/.test(v.trim())) return BigInt.asIntN(64, BigInt(v.trim()));
  return 0n;
}

function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  return '';
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  for (const [k, val] of Object.entries(v)) if (k && val !== null && val !== undefined) out[k] = str(val);
  return out;
}

function numberMap(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObject(v)) return out;
  for (const [k, val] of Object.entries(v)) {
    const n = num(val);
    if (k && n !== undefined) out[k] = n;
  }
  return out;
}

// ---------------------------------------------------------------- span links and events

function linkFromMap(m: unknown): DdSpanLink | null {
  if (!isObject(m)) return null;
  return {
    traceId: u64(m.trace_id),
    traceIdHigh: u64(m.trace_id_high),
    spanId: u64(m.span_id),
    attributes: stringMap(m.attributes),
    tracestate: str(m.tracestate),
    flags: num(m.flags) ?? 0,
  };
}

/** AttributeAnyValue {type, string_value, bool_value, int_value, double_value, array_value: {values}} → plain value. */
function anyValue(v: unknown): unknown {
  if (!isObject(v)) return v === null || v === undefined ? undefined : typeof v === 'bigint' ? Number(v) : v;
  switch (num(v.type) ?? 0) {
    case 1:
      return v.bool_value === true;
    case 2:
      return num(v.int_value) ?? 0;
    case 3:
      return num(v.double_value) ?? 0;
    case 4: {
      const values = isObject(v.array_value) && Array.isArray(v.array_value.values) ? v.array_value.values : [];
      return values.map(anyValue).filter((x) => x !== undefined);
    }
    default:
      return str(v.string_value);
  }
}

function eventFromMap(m: unknown): DdSpanEvent | null {
  if (!isObject(m)) return null;
  const attributes: Record<string, unknown> = {};
  if (isObject(m.attributes)) {
    for (const [k, v] of Object.entries(m.attributes)) {
      const val = anyValue(v);
      if (k && val !== undefined) attributes[k] = val;
    }
  }
  return { timeUnixNano: u64(m.time_unix_nano), name: str(m.name), attributes };
}

// ---------------------------------------------------------------- decoders

/** A span map of the v0.3/v0.4/v0.7 formats (msgpack or JSON). */
export function spanFromMap(m: unknown): DdSpan {
  if (!isObject(m)) throw new DdDecodeError('a span must be a map');
  return {
    service: str(m.service),
    name: str(m.name),
    resource: str(m.resource),
    type: str(m.type),
    traceId: u64(m.trace_id),
    spanId: u64(m.span_id),
    parentId: u64(m.parent_id),
    start: i64(m.start),
    duration: i64(m.duration),
    error: num(m.error) ?? 0,
    meta: stringMap(m.meta),
    metrics: numberMap(m.metrics),
    links: Array.isArray(m.span_links) ? m.span_links.map(linkFromMap).filter((l): l is DdSpanLink => l !== null) : [],
    events: Array.isArray(m.span_events) ? m.span_events.map(eventFromMap).filter((e): e is DdSpanEvent => e !== null) : [],
  };
}

const emptyPayload = (chunks: DdChunk[]): DdTracerPayload => ({
  containerId: '',
  languageName: '',
  languageVersion: '',
  tracerVersion: '',
  runtimeId: '',
  chunks,
  tags: {},
  env: '',
  hostname: '',
  appVersion: '',
});

const chunkOf = (spans: DdSpan[]): DdChunk => ({ priority: null, origin: '', spans, tags: {}, droppedTrace: false });

/** v0.3/v0.4: an array of traces, each an array of span maps. */
function decodeTraceList(root: unknown): DdTracerPayload {
  if (root === null) return emptyPayload([]);
  if (!Array.isArray(root)) throw new DdDecodeError('expected an array of traces');
  const chunks: DdChunk[] = [];
  for (const trace of root) {
    if (!Array.isArray(trace)) throw new DdDecodeError('a trace must be an array of spans');
    if (trace.length) chunks.push(chunkOf(trace.map(spanFromMap)));
  }
  return emptyPayload(chunks);
}

/** v0.5: [string table, traces]; a span is [service, name, resource, trace_id, span_id, parent_id, start, duration, error, meta, metrics, type]. */
function decodeV05(root: unknown): DdTracerPayload {
  if (!Array.isArray(root) || root.length !== 2) throw new DdDecodeError('a v0.5 payload must be a 2-element array [strings, traces]');
  const [dict, traces] = root as [unknown, unknown];
  if (!Array.isArray(dict)) throw new DdDecodeError('the v0.5 string table must be an array');
  if (!Array.isArray(traces)) throw new DdDecodeError('v0.5 traces must be an array');
  const strings = dict.map((s, i) => {
    if (typeof s === 'string') return s;
    if (Buffer.isBuffer(s)) return s.toString('utf8');
    throw new DdDecodeError(`v0.5 string table entry ${i} is not a string`);
  });
  const at = (v: unknown): string => {
    const i = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : typeof v === 'bigint' ? Number(v) : NaN;
    if (!Number.isInteger(i) || i < 0 || i >= strings.length) throw new DdDecodeError(`v0.5 string index ${str(v) || typeof v} is out of range (${strings.length} strings)`);
    return strings[i]!;
  };
  const chunks: DdChunk[] = [];
  for (const trace of traces) {
    if (!Array.isArray(trace)) throw new DdDecodeError('a v0.5 trace must be an array of spans');
    const spans: DdSpan[] = [];
    for (const s of trace) {
      if (!Array.isArray(s) || s.length !== 12) throw new DdDecodeError(`a v0.5 span must be an array of 12 elements${Array.isArray(s) ? ` (got ${s.length})` : ''}`);
      const meta: Record<string, string> = {};
      if (isObject(s[9])) for (const [k, v] of Object.entries(s[9])) meta[at(k)] = at(v);
      else if (s[9] !== null) throw new DdDecodeError('v0.5 span meta must be a map');
      const metrics: Record<string, number> = {};
      if (isObject(s[10])) {
        for (const [k, v] of Object.entries(s[10])) {
          const n = num(v);
          if (n !== undefined) metrics[at(k)] = n;
        }
      } else if (s[10] !== null) throw new DdDecodeError('v0.5 span metrics must be a map');
      spans.push({
        service: at(s[0]),
        name: at(s[1]),
        resource: at(s[2]),
        traceId: u64(s[3]),
        spanId: u64(s[4]),
        parentId: u64(s[5]),
        start: i64(s[6]),
        duration: i64(s[7]),
        error: num(s[8]) ?? 0,
        meta,
        metrics,
        type: at(s[11]),
        links: [],
        events: [],
      });
    }
    if (spans.length) chunks.push(chunkOf(spans));
  }
  return emptyPayload(chunks);
}

/** A TraceChunk map (v0.7 / AgentPayload JSON-like). */
export function chunkFromMap(m: unknown): DdChunk {
  if (!isObject(m)) throw new DdDecodeError('a trace chunk must be a map');
  const p = num(m.priority);
  return {
    priority: p === undefined || p === PRIORITY_NONE ? null : Math.trunc(p),
    origin: str(m.origin),
    spans: Array.isArray(m.spans) ? m.spans.map(spanFromMap) : [],
    tags: stringMap(m.tags),
    droppedTrace: m.dropped_trace === true,
  };
}

/** v0.7: a TracerPayload map. */
function decodeV07(root: unknown): DdTracerPayload {
  if (!isObject(root)) throw new DdDecodeError('a v0.7 payload must be a TracerPayload map');
  return {
    containerId: str(root.container_id),
    languageName: str(root.language_name),
    languageVersion: str(root.language_version),
    tracerVersion: str(root.tracer_version),
    runtimeId: str(root.runtime_id),
    chunks: Array.isArray(root.chunks) ? root.chunks.map(chunkFromMap).filter((c) => c.spans.length > 0) : [],
    tags: stringMap(root.tags),
    env: str(root.env),
    hostname: str(root.hostname),
    appVersion: str(root.app_version),
  };
}

// 64-bit integers lose precision in JSON.parse: quote the id and time fields before parsing (a key
// inside a JSON string is preceded by an escaped quote, so it never matches).
const BIG_FIELDS = /"(trace_id|trace_id_high|span_id|parent_id|start|duration|time_unix_nano)"(\s*):(\s*)(-?\d{16,})/g;

/** Parses a JSON trace payload (v0.3/v0.4), keeping 64-bit ids exact. */
export function parseDdJson(buf: Buffer): unknown {
  const text = buf.toString('utf8').replace(BIG_FIELDS, '"$1"$2:$3"$4"');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new DdDecodeError(`invalid JSON: ${(err as Error).message}`);
  }
}

function looksLikeJson(buf: Buffer): boolean {
  for (const b of buf) {
    if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) continue;
    return b === 0x5b || b === 0x7b; // [ or {
  }
  return false;
}

/**
 * Decodes a tracer request body. v0.3/v0.4 are JSON when the Content-Type says so (or the body
 * looks like JSON), msgpack otherwise; v0.5 and v0.7 are always msgpack.
 */
export function decodeDdTraces(version: DdTraceVersion, buf: Buffer, mediaType = ''): DdTracerPayload {
  if (!buf.length) return emptyPayload([]);
  const json = (version === 'v0.3' || version === 'v0.4') && (mediaType.includes('json') || (!mediaType.includes('msgpack') && looksLikeJson(buf)));
  const root: unknown = json ? parseDdJson(buf) : decodeMsgpack(buf, MSGPACK_LIMITS);
  if (version === 'v0.5') return decodeV05(root);
  if (version === 'v0.7') return decodeV07(root);
  return decodeTraceList(root);
}

// ---------------------------------------------------------------- request metadata

/** What tracers tell the agent about themselves in Datadog-Meta-* headers. */
export interface DdRequestMeta {
  lang?: string;
  langVersion?: string;
  langInterpreter?: string;
  tracerVersion?: string;
  containerId?: string;
}

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const v = headers[name];
  const s = (Array.isArray(v) ? v[0] : v)?.trim();
  return s ? clip(s, 200) : undefined;
};

export function ddRequestMeta(headers: IncomingHttpHeaders): DdRequestMeta {
  return {
    lang: header(headers, 'datadog-meta-lang'),
    langVersion: header(headers, 'datadog-meta-lang-version'),
    langInterpreter: header(headers, 'datadog-meta-lang-interpreter'),
    tracerVersion: header(headers, 'datadog-meta-tracer-version'),
    containerId: header(headers, 'datadog-container-id'),
  };
}

const LANGUAGES: Record<string, string> = {
  javascript: 'nodejs',
  node: 'nodejs',
  nodejs: 'nodejs',
  '.net': 'dotnet',
  dotnet: 'dotnet',
  golang: 'go',
  go: 'go',
  jvm: 'java',
  'c++': 'cpp',
};

/** A Datadog language name in OpenTelemetry's telemetry.sdk.language vocabulary. */
export function ddLanguage(raw: string | undefined): string | undefined {
  const s = raw?.trim().toLowerCase();
  if (!s) return undefined;
  return LANGUAGES[s] ?? s;
}

// ---------------------------------------------------------------- error traces

/**
 * Keeps a few priority-0 traces that contain errors (at most `perSecond` per service and
 * environment), like the Datadog Agent's error sampler, so failures stay inspectable when
 * sampling drops their traces. They are counted either way.
 */
export class ErrorKeeper {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(readonly perSecond: number) {}

  take(key: string, now: number): boolean {
    if (!(this.perSecond > 0)) return false;
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= 10_000) this.buckets.clear();
      b = { tokens: this.perSecond, at: now };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.perSecond, b.tokens + (Math.max(0, now - b.at) / 1000) * this.perSecond);
      b.at = now;
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

const ERROR_RATE_TTL_MS = 5 * 60_000;

/**
 * The Datadog Agent's recent error sampler rates (`_dd.errors_sr`) per service and environment.
 * An error trace reaches Opsvorn through the priority sampler (rate p) or, when that dropped it,
 * the error sampler (rate e): it was kept with probability p + (1 - p)·e, whichever sampler kept it.
 */
export class ErrorRateMemory {
  private rates = new Map<string, { rate: number; at: number }>();

  note(key: string, rate: number, now: number): void {
    if (!this.rates.has(key) && this.rates.size >= 10_000) this.rates.clear();
    this.rates.set(key, { rate, at: now });
  }

  get(key: string, now: number): number | undefined {
    const r = this.rates.get(key);
    return r && now - r.at <= ERROR_RATE_TTL_MS ? r.rate : undefined;
  }
}

export interface DdSamplingState {
  keeper: ErrorKeeper;
  errorRates: ErrorRateMemory;
}

const states = new WeakMap<object, DdSamplingState>();

/** Per-instance Datadog sampling state; OPSVORN_APM_ERROR_TPS sets the error keeper's traces per second (default 10, 0 disables). */
export function ddSamplingState(owner: object, env: NodeJS.ProcessEnv = process.env): DdSamplingState {
  let s = states.get(owner);
  if (!s) {
    const raw = Number(env.OPSVORN_APM_ERROR_TPS);
    const tps = env.OPSVORN_APM_ERROR_TPS !== undefined && env.OPSVORN_APM_ERROR_TPS.trim() !== '' && Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 10_000) : 10;
    s = { keeper: new ErrorKeeper(tps), errorRates: new ErrorRateMemory() };
    states.set(owner, s);
  }
  return s;
}

/** The priority sampling rate on a chunk root (1 for manual keeps; the no-priority sampler's rate for traces without priority). */
function priorityRate(metrics: Record<string, number>, priority: number | null): number {
  if (priority !== null && priority >= 2) return 1;
  if (priority === null) return probability(metrics['_dd.no_p_sr']) ?? 1;
  const rule = probability(metrics['_dd.rule_psr']);
  if (rule !== undefined) return rule * (probability(metrics['_dd.limit_psr']) ?? 1);
  return probability(metrics['_dd.agent_psr']) ?? 1;
}

/**
 * The probability a chunk forwarded by the Datadog Agent was kept, for its weight. Priority-kept
 * traces stand for 1/p traces. Error traces were kept with p + (1 - p)·e (see ErrorRateMemory),
 * whichever sampler kept them, so both kinds weigh the same and errors are not counted twice.
 * Chunks kept by the rare sampler or single-span sampling count once.
 */
export function agentChunkRate(root: DdSpan, priority: number | null, sampledOut: boolean, hasError: boolean, learnedErrorRate: number | undefined): number {
  const m = root.metrics;
  const client = (probability(m._sample_rate) ?? 1) * (probability(m['_dd1.sr.rapre']) ?? 1);
  const p = priorityRate(m, priority);
  const own = probability(m['_dd.errors_sr']);
  if (own !== undefined) return client * (p + (1 - p) * own);
  if (sampledOut) return 1;
  if (hasError && learnedErrorRate !== undefined) return client * (p + (1 - p) * learnedErrorRate);
  return client * p;
}

// ---------------------------------------------------------------- conversion

export interface DdConvertOptions {
  meta?: DdRequestMeta;
  /**
   * 'tracer': a tracer talking to Opsvorn as its agent; it sends every trace (client_drop_p0s is
   * false), so priority ≤ 0 traces are counted without being stored.
   * 'agent': a Datadog Agent forwarding what it kept; priority-0 traces were dropped upstream, so
   * the sampling rates on chunk roots weigh the kept ones (see agentChunkRate).
   */
  source: 'tracer' | 'agent';
  /** Host for spans without `_dd.hostname` or a payload hostname (the Agent's, or this machine's for local tracers). */
  defaultHost?: string | null;
  /** Environment for spans without an `env` tag or payload env (the Agent's). */
  defaultEnv?: string | null;
  sampling?: DdSamplingState | null;
  now?: number;
}

export interface DdConverted extends Converted<SpanInput> {
  /** Trace chunks in the payload. */
  traces: number;
  /** Chunks counted but not stored (priority ≤ 0 or dropped by the tracer). */
  droppedTraces: number;
  /** Service and environment of each chunk root (for rate_by_service). */
  roots: Array<{ service: string; env: string }>;
}

const SPAN_KINDS = new Set<SpanKind>(['server', 'client', 'producer', 'consumer', 'internal']);
const CLIENT_TYPES = new Set([
  'http',
  'grpc',
  'sql',
  'db',
  'cassandra',
  'elasticsearch',
  'opensearch',
  'mongodb',
  'redis',
  'valkey',
  'memcached',
  'cache',
  'leveldb',
  'aerospike',
  'dynamodb',
  'aws',
  'storage',
  'graphql-client',
]);
const DB_SYSTEMS: Record<string, string> = { postgres: 'postgresql', sqlserver: 'mssql', 'microsoft sql server': 'mssql', mariadb: 'mariadb', elasticsearch: 'elasticsearch' };
const COMMAND_DB = new Set(['redis', 'valkey', 'memcached', 'mongodb', 'elasticsearch', 'opensearch', 'cassandra', 'aerospike', 'dynamodb', 'couchbase']);
const SQL_START = /^\s*(select|insert|update|delete|with|create|drop|alter|truncate|merge|upsert|replace|call|exec|execute|begin|commit|rollback|show|set|grant|revoke|explain|values)\b/i;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT']);
/** Meta keys turned into SpanInput fields, events or links instead of attributes. */
const MOVED_META = new Set(['env', 'version', '_dd.hostname']);

const hex16 = (v: bigint): string => v.toString(16).padStart(16, '0');

function kindOf(span: DdSpan): SpanKind {
  const k = span.meta['span.kind']?.trim().toLowerCase() as SpanKind | undefined;
  if (k && SPAN_KINDS.has(k)) return k;
  const type = span.type.trim().toLowerCase();
  if (type === 'web' || type === 'serverless') return 'server';
  if (type === 'queue' || type === 'worker') return 'consumer';
  if (CLIENT_TYPES.has(type)) return 'client';
  return 'internal';
}

function intOf(v: unknown): number | undefined {
  const n = num(v);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
}

/** The chunk root: a span whose parent is 0, else one whose parent is not in the chunk. */
function rootOf(spans: DdSpan[]): DdSpan {
  const ids = new Set<bigint>();
  for (const s of spans) ids.add(s.spanId);
  let orphan: DdSpan | undefined;
  for (const s of spans) {
    if (s.parentId === 0n) return s;
    if (!orphan && !ids.has(s.parentId)) orphan = s;
  }
  return orphan ?? spans[0]!;
}

function priorityOf(chunk: DdChunk, root: DdSpan): number | null {
  if (chunk.priority !== null) return chunk.priority;
  const own = root.metrics._sampling_priority_v1;
  if (own !== undefined) return Math.trunc(own);
  for (const s of chunk.spans) if (s.metrics._sampling_priority_v1 !== undefined) return Math.trunc(s.metrics._sampling_priority_v1);
  return null;
}

/** High 64 bits of a 128-bit trace id (`_dd.p.tid`, set on the chunk root), as 16 hex digits. */
function traceIdHigh(chunk: DdChunk, root: DdSpan): string {
  const candidates = [root.meta['_dd.p.tid'], chunk.tags['_dd.p.tid'], ...chunk.spans.map((s) => s.meta['_dd.p.tid'])];
  for (const c of candidates) {
    const v = c?.trim().toLowerCase();
    if (v && /^[0-9a-f]{16}$/.test(v)) return v;
  }
  return '0000000000000000';
}

function parseJsonList(raw: string | undefined): unknown[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** A trace or span id in `_dd.span_links` / span links: hex string or integer. */
function linkHexId(v: unknown, chars: 16 | 32): string | null {
  if (typeof v === 'string' && /^[0-9a-fA-F]+$/.test(v) && v.length <= chars) return v.toLowerCase().padStart(chars, '0');
  if (typeof v === 'number' || typeof v === 'bigint') {
    const n = u64(v);
    return n ? n.toString(16).padStart(chars, '0') : null;
  }
  return null;
}

function linksOf(span: DdSpan): SpanLinkInput[] {
  const out: SpanLinkInput[] = [];
  for (const l of span.links) {
    if (!l.traceId || !l.spanId) continue;
    const attributes: Record<string, unknown> = { ...l.attributes };
    if (l.tracestate) attributes['w3c.tracestate'] = l.tracestate;
    out.push({ traceId: hex16(l.traceIdHigh) + hex16(l.traceId), spanId: hex16(l.spanId), attributes });
  }
  // Tracers that do not send native links put them in the `_dd.span_links` meta as JSON.
  for (const l of parseJsonList(span.meta['_dd.span_links'])) {
    if (!isObject(l)) continue;
    const traceId = linkHexId(l.trace_id, 32);
    const spanId = linkHexId(l.span_id, 16);
    if (!traceId || !spanId || /^0+$/.test(traceId) || /^0+$/.test(spanId)) continue;
    const attributes: Record<string, unknown> = isObject(l.attributes) ? { ...l.attributes } : {};
    if (typeof l.tracestate === 'string' && l.tracestate) attributes['w3c.tracestate'] = l.tracestate;
    out.push({ traceId, spanId, attributes });
  }
  return out;
}

const nsToUs = (ns: bigint): number => Number(ns / 1000n) + Number(ns % 1000n) / 1000;

function eventsOf(span: DdSpan, startUs: number): SpanEventInput[] {
  const out: SpanEventInput[] = [];
  for (const e of span.events) out.push({ timeUs: e.timeUnixNano ? nsToUs(e.timeUnixNano) : startUs, name: e.name || 'event', attributes: e.attributes });
  // Tracers that do not send native span events put them in the `events` meta as JSON.
  for (const e of parseJsonList(span.meta.events)) {
    if (!isObject(e)) continue;
    const t = u64(e.time_unix_nano);
    out.push({ timeUs: t ? nsToUs(t) : startUs, name: str(e.name) || 'event', attributes: isObject(e.attributes) ? { ...e.attributes } : {} });
  }
  return out;
}

interface PayloadDefaults {
  env: string;
  host: string | null;
  version: string;
  resourceAttributes: Record<string, unknown>;
}

function payloadDefaults(p: DdTracerPayload, opts: DdConvertOptions): PayloadDefaults {
  const m = opts.meta ?? {};
  const resourceAttributes: Record<string, unknown> = { 'telemetry.sdk.name': 'datadog' };
  const lang = ddLanguage(m.lang ?? p.languageName);
  if (lang) resourceAttributes['telemetry.sdk.language'] = lang;
  const tracerVersion = m.tracerVersion ?? p.tracerVersion;
  if (tracerVersion) resourceAttributes['telemetry.sdk.version'] = tracerVersion;
  const langVersion = m.langVersion ?? p.languageVersion;
  if (langVersion) resourceAttributes['process.runtime.version'] = langVersion;
  if (m.langInterpreter) resourceAttributes['process.runtime.name'] = m.langInterpreter;
  const container = m.containerId ?? p.containerId;
  if (container) resourceAttributes['container.id'] = container;
  if (p.runtimeId) resourceAttributes['service.instance.id'] = p.runtimeId;
  return { env: p.env || opts.defaultEnv || '', host: p.hostname || opts.defaultHost || null, version: p.appVersion, resourceAttributes };
}

function convertSpan(span: DdSpan, traceId: string, d: PayloadDefaults): SpanInput {
  const meta = span.meta;
  const metrics = span.metrics;
  const startUs = Number(span.start / 1000n);
  const durationUs = span.duration > 0n ? nsToUs(span.duration) : 0;
  const kind = kindOf(span);
  const isError = span.error !== 0;

  const attributes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(metrics)) if (k !== 'process_id') attributes[k] = v;
  for (const [k, v] of Object.entries(meta)) if (!MOVED_META.has(k)) attributes[k] = v.length > MAX_ATTR_LENGTH ? clip(v, MAX_ATTR_LENGTH) : v;
  if (span.events.length || meta.events) delete attributes.events;
  if (span.links.length || meta['_dd.span_links']) delete attributes['_dd.span_links'];
  if (span.type) attributes['span.type'] ??= span.type;

  // OpenTelemetry names for well-known Datadog tags, so the APM pages read both alike.
  const alias = (to: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '' && attributes[to] === undefined) attributes[to] = v;
  };
  alias('http.response.status_code', intOf(meta['http.status_code'] ?? metrics['http.status_code']));
  alias('http.request.method', meta['http.method']?.toUpperCase());
  alias('url.full', meta['http.url']);
  alias('user_agent.original', meta['http.useragent']);
  alias('client.address', meta['http.client_ip'] ?? meta['network.client.ip']);
  const dbType = (meta['db.system'] ?? meta['db.type'])?.trim().toLowerCase();
  if (dbType) alias('db.system', DB_SYSTEMS[dbType] ?? dbType);
  alias('db.namespace', meta['db.name'] ?? meta['db.instance']);
  alias('server.address', meta['out.host'] ?? meta['peer.hostname'] ?? meta['network.destination.name']);
  alias('server.port', intOf(meta['out.port'] ?? metrics['out.port'] ?? metrics['network.destination.port'] ?? meta['network.destination.port']));
  const grpc = span.type === 'grpc' || meta['rpc.system'] === 'grpc' || meta['grpc.method.service'] !== undefined;
  if (grpc) alias('rpc.system', 'grpc');
  alias('rpc.service', meta['grpc.method.service'] ?? meta['rpc.service']);
  alias('rpc.method', meta['grpc.method.name'] ?? meta['rpc.method']);
  alias('rpc.grpc.status_code', intOf(meta['grpc.status.code'] ?? metrics['grpc.status.code']));
  if (meta['kafka.topic']) {
    alias('messaging.system', 'kafka');
    alias('messaging.destination.name', meta['kafka.topic']);
  }
  alias('messaging.destination.name', meta['messaging.destination']);

  // Resources: Datadog's are kept, except placeholders (empty, the operation name or a bare HTTP
  // method), which Opsvorn derives instead. Raw SQL resources become db.statement, which is
  // obfuscated before storage and summarised as "SELECT orders".
  let resource: string | null = span.resource.trim() || null;
  if (resource && (resource === span.name || HTTP_METHODS.has(resource.toUpperCase()))) resource = null;
  if (resource && dbType && !COMMAND_DB.has(dbType) && SQL_START.test(resource)) {
    alias('db.statement', resource);
    resource = null;
  } else if (resource && !dbType && span.type === 'sql' && SQL_START.test(resource)) {
    alias('db.statement', resource);
    resource = null;
  }

  const events = eventsOf(span, startUs);
  let statusMessage: string | null = null;
  if (isError) {
    const type = meta['error.type'] ?? meta['error.kind'];
    const message = meta['error.message'] ?? meta['error.msg'];
    const stack = meta['error.stack'];
    statusMessage = message ? clip(message, 1000) : null;
    if (type || message || stack) {
      const exc: Record<string, unknown> = {};
      if (type) exc['exception.type'] = type;
      if (message) exc['exception.message'] = message;
      if (stack) exc['exception.stacktrace'] = stack;
      events.push({ timeUs: startUs + durationUs, name: 'exception', attributes: exc });
      // The stack is stored once, on the exception event.
      delete attributes['error.stack'];
    }
  }

  const resourceAttributes = { ...d.resourceAttributes };
  const pid = metrics.process_id;
  if (pid !== undefined && Number.isInteger(pid)) resourceAttributes['process.pid'] = pid;
  if (!resourceAttributes['telemetry.sdk.language']) {
    const lang = ddLanguage(meta.language);
    if (lang) resourceAttributes['telemetry.sdk.language'] = lang;
  }

  return {
    traceId,
    spanId: hex16(span.spanId),
    parentSpanId: span.parentId ? hex16(span.parentId) : null,
    service: span.service.trim() || 'unknown_service',
    name: span.name.trim() || 'span',
    resource,
    kind,
    startUs,
    durationUs,
    status: isError ? 'error' : 'unset',
    statusMessage,
    env: meta.env?.trim() || d.env || null,
    host: meta['_dd.hostname']?.trim() || d.host,
    version: meta.version?.trim() || d.version || null,
    attributes,
    resourceAttributes,
    events,
    links: linksOf(span),
  };
}

const MAX_ERRORS = 5;

function noteError(out: Converted<SpanInput>, msg: string): void {
  out.invalid++;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

interface ChunkPlan {
  chunk: DdChunk;
  defaults: PayloadDefaults;
  root: DdSpan;
  priority: number | null;
  env: string;
  key: string;
}

/** Converts decoded tracer payloads (several for an AgentPayload) to spans with keep flags and weights. */
export function convertDdPayloads(payloads: DdTracerPayload[], opts: DdConvertOptions): DdConverted {
  const out: DdConverted = { records: [], invalid: 0, errors: [], traces: 0, droppedTraces: 0, roots: [] };
  const now = opts.now ?? Date.now();
  const agent = opts.source === 'agent';
  const plans: ChunkPlan[] = [];
  for (const p of payloads) {
    const defaults = payloadDefaults(p, opts);
    for (const chunk of p.chunks) {
      if (!chunk.spans.length) continue;
      const root = rootOf(chunk.spans);
      const env = root.meta.env?.trim() || defaults.env;
      const key = `${root.service.trim()}|${env}`;
      plans.push({ chunk, defaults, root, priority: priorityOf(chunk, root), env, key });
      // Learn the Agent's error sampler rates before weighing the payload's error traces.
      const e = agent ? probability(root.metrics['_dd.errors_sr']) : undefined;
      if (e !== undefined) opts.sampling?.errorRates.note(key, e, now);
    }
  }

  for (const { chunk, defaults, root, priority, env, key } of plans) {
    out.traces++;
    out.roots.push({ service: root.service.trim(), env });
    const high = traceIdHigh(chunk, root);
    const hasError = chunk.spans.some((s) => s.error !== 0);
    const sampledOut = chunk.droppedTrace || (priority !== null && priority <= 0);

    // What is stored, and how many traces each one stands for.
    let keepTrace = agent || !sampledOut;
    let rate: number | undefined;
    if (agent) {
      const r = agentChunkRate(root, priority, sampledOut, hasError, opts.sampling?.errorRates.get(key, now));
      rate = r < 1 ? r : undefined;
    } else {
      rate = datadogKeepRate(root.metrics, { droppedPriorityZero: false, priority });
      // Like the Agent's error sampler: a few priority-0 error traces are stored (they count either way).
      if (!keepTrace && priority === 0 && hasError && opts.sampling) keepTrace = opts.sampling.keeper.take(key, now);
    }
    const weight = rate !== undefined ? weightForRate(rate) : undefined;
    const mechanism: SamplingMechanism | undefined = rate !== undefined || priority !== null ? 'datadog' : undefined;
    if (!keepTrace) out.droppedTraces++;

    for (const span of chunk.spans) {
      const label = clip(span.name || '?', 100);
      if (!span.traceId) {
        noteError(out, `span "${label}" has no trace_id`);
        continue;
      }
      if (!span.spanId) {
        noteError(out, `span "${label}" has no span_id`);
        continue;
      }
      if (span.start <= 0n) {
        noteError(out, `span "${label}" has no start time`);
        continue;
      }
      const input = convertSpan(span, high + hex16(span.traceId), defaults);
      if (chunk.origin && input.attributes['_dd.origin'] === undefined) input.attributes['_dd.origin'] = chunk.origin;
      // Single-span sampling keeps chosen spans of dropped traces.
      input.keep = keepTrace || span.metrics['_dd.span_sampling.mechanism'] !== undefined;
      if (weight !== undefined) input.weight = weight;
      if (mechanism) input.sampling = mechanism;
      out.records.push(input);
    }
  }
  return out;
}

// ---------------------------------------------------------------- responses

export interface RatesState {
  /** "service:<name>,env:<env>" → sample rate; "service:,env:" is the default. */
  rates: Record<string, number>;
  /** Changes whenever the rates change (Datadog-Rates-Payload-Version). */
  version: string;
}

export interface TraceReply {
  contentType: string;
  body: string;
  headers: Record<string, string>;
}

/**
 * The trace endpoint response: "OK" for v0.3, rate_by_service JSON for v0.4+. A tracer that sends
 * Datadog-Rates-Payload-Version gets `{}` while its rates are current.
 */
export function traceReply(version: DdTraceVersion, state: RatesState, requestRatesVersion?: string): TraceReply {
  if (version === 'v0.3') return { contentType: 'text/plain; charset=utf-8', body: 'OK\n', headers: {} };
  const headers: Record<string, string> = {};
  if (requestRatesVersion) {
    headers['datadog-rates-payload-version'] = state.version;
    if (requestRatesVersion === state.version) return { contentType: 'application/json', body: '{}', headers };
  }
  return { contentType: 'application/json', body: JSON.stringify({ rate_by_service: state.rates }), headers };
}
