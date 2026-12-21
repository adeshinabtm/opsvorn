// Splunk HTTP Event Collector: JSON event envelopes (concatenated or newline-separated), raw
// line-broken text, metric events and indexer acknowledgements.
import { clip, isObject, parseTimestamp } from '../intake/common';
import type { MetricSampleInput } from '../metrics/store';
import type { LogInput } from '../types';
import { extractLogFields, levelOf, LruMap, mergeJsonMessage, num, str } from './common';

/** Splunk HEC status codes (Splunk docs, "Troubleshoot HTTP Event Collector"). */
export const HEC = {
  success: { status: 200, code: 0, text: 'Success' },
  tokenRequired: { status: 401, code: 2, text: 'Token is required' },
  invalidAuthorization: { status: 401, code: 3, text: 'Invalid authorization' },
  invalidToken: { status: 403, code: 4, text: 'Invalid token' },
  noData: { status: 400, code: 5, text: 'No data' },
  invalidDataFormat: { status: 400, code: 6, text: 'Invalid data format' },
  internalError: { status: 500, code: 8, text: 'Internal server error' },
  serverBusy: { status: 503, code: 9, text: 'Server is busy' },
  channelMissing: { status: 400, code: 10, text: 'Data channel is missing' },
  invalidChannel: { status: 400, code: 11, text: 'Invalid data channel' },
  eventRequired: { status: 400, code: 12, text: 'Event field is required' },
  eventBlank: { status: 400, code: 13, text: 'Event field cannot be blank' },
  healthy: { status: 200, code: 17, text: 'HEC is healthy' },
} as const;

export type HecStatus = (typeof HEC)[keyof typeof HEC];

export interface HecFailure {
  error: HecStatus;
  /** Zero-based number of the offending event. */
  event: number;
}

/** Envelope fields that can also come from the query string (`?sourcetype=&source=&host=&index=`). */
export interface HecDefaults {
  host?: string | null;
  source?: string | null;
  sourcetype?: string | null;
  index?: string | null;
}

export interface HecParseResult {
  logs: LogInput[];
  metrics: MetricSampleInput[];
  /** Events that were understood but could not be used (e.g. a metric event without values). */
  invalid: number;
  errors: string[];
  /** Envelopes read before `failure` (Splunk keeps the events before a bad one). */
  events: number;
  failure: HecFailure | null;
}

const MAX_ERRORS = 5;
const MAX_TAGS = 50;
const SPACE = new Set([9, 10, 13, 32]);
const SEVERITY_FIELDS = ['level', 'severity', 'otel.log.severity.text', 'log.level', 'loglevel'];
const SERVICE_FIELDS = ['service', 'service.name', 'service_name', 'app'];
const ENV_FIELDS = ['env', 'environment', 'deployment.environment', 'deployment.environment.name'];
const VERSION_FIELDS = ['version', 'service.version'];
const TRACE_FIELDS = ['trace_id', 'traceId', 'trace.id'];
const SPAN_FIELDS = ['span_id', 'spanId', 'span.id'];
const HOST_FIELDS = ['host.name', 'hostname'];

/**
 * Splits a body of concatenated JSON values (`{..}{..}` or one per line) into their text. Stops at
 * the first value that is not a complete object (`bad` is its index).
 */
export function splitJsonStream(text: string): { values: string[]; bad: boolean } {
  const values: string[] = [];
  const len = text.length;
  let i = 0;
  for (;;) {
    while (i < len && SPACE.has(text.charCodeAt(i))) i++;
    if (i >= len) return { values, bad: false };
    if (text.charCodeAt(i) !== 123 /* { */) return { values, bad: true };
    const start = i;
    let depth = 0;
    for (; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === 34 /* " */) {
        for (i++; i < len; i++) {
          const d = text.charCodeAt(i);
          if (d === 92 /* \ */) i++;
          else if (d === 34) break;
        }
      } else if (c === 123 || c === 91) depth++;
      else if (c === 125 || c === 93) {
        depth--;
        if (depth === 0) break;
      }
    }
    if (i >= len) return { values, bad: true };
    values.push(text.slice(start, ++i));
  }
}

/** Epoch ms from the envelope `time` (seconds, fractional allowed; ms and ns are recognised). */
export function hecTime(raw: unknown): number | null | 'invalid' {
  if (raw === undefined || raw === null || raw === '') return null;
  // Nanosecond strings are past float precision, so divide them exactly.
  if (typeof raw === 'string' && /^\s*\d{18,19}\s*$/.test(raw)) return Number(BigInt(raw.trim()) / 1_000_000n);
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(raw))) {
    const t = parseTimestamp(typeof raw === 'string' ? raw.trim() : raw);
    return t === null ? 'invalid' : t;
  }
  return 'invalid';
}

function addTag(tags: Record<string, string>, key: string, value: unknown): void {
  if (!key || key === '__proto__' || Object.keys(tags).length >= MAX_TAGS) return;
  const v = Array.isArray(value) ? value.map((x) => str(x, 200)).filter((x): x is string => x !== null).join(',') : str(value, 200);
  if (v) tags[key] = v;
}

/** Takes the first of `keys` from the indexed fields (so it does not become a tag as well). */
function takeField(fields: Record<string, unknown>, keys: string[], max = 255): string | null {
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
    const v = str(fields[k], max);
    if (v) {
      delete fields[k];
      return v;
    }
  }
  return null;
}

interface Envelope {
  host: string | null;
  /** The `?host=` default, weaker than a host inside the event. */
  defaultHost: string | null;
  source: string | null;
  sourcetype: string | null;
  index: string | null;
  time: number | null;
  fields: Record<string, unknown>;
}

function envelopeOf(obj: Record<string, unknown>, d: HecDefaults, time: number | null): Envelope {
  return {
    host: str(obj.host),
    defaultHost: d.host ?? null,
    source: str(obj.source) ?? d.source ?? null,
    sourcetype: str(obj.sourcetype, 100) ?? d.sourcetype ?? null,
    index: str(obj.index, 100) ?? d.index ?? null,
    time,
    fields: isObject(obj.fields) ? { ...obj.fields } : {},
  };
}

function baseLog(env: Envelope, message: string, now: number, eventHost: string | null = null): LogInput {
  const fields = env.fields;
  const log: LogInput = {
    timestamp: env.time ?? now,
    status: 'info',
    message,
    source: env.sourcetype ?? 'splunk',
    attributes: {},
    tags: {},
  };
  for (const k of SEVERITY_FIELDS) {
    const status = Object.prototype.hasOwnProperty.call(fields, k) ? levelOf(fields[k]) : null;
    if (status) {
      log.status = status;
      delete fields[k];
      break;
    }
  }
  log.service = takeField(fields, SERVICE_FIELDS);
  log.env = takeField(fields, ENV_FIELDS);
  const version = takeField(fields, VERSION_FIELDS);
  const traceId = takeField(fields, TRACE_FIELDS, 64);
  const spanId = takeField(fields, SPAN_FIELDS, 64);
  if (traceId) log.traceId = traceId;
  if (spanId) log.spanId = spanId;
  log.host = env.host ?? takeField(fields, HOST_FIELDS) ?? eventHost;
  if (env.source) log.attributes['splunk.source'] = env.source;
  if (env.index) log.tags.index = env.index;
  for (const [k, v] of Object.entries(fields)) addTag(log.tags, k, v);
  if (version) log.tags.version = version;
  return log;
}

/** One `event` (string or object) as a log, with the JSON message merge applied to strings. */
function eventLog(event: unknown, env: Envelope, now: number): LogInput {
  if (typeof event === 'string') {
    const log = baseLog(env, event, now);
    mergeJsonMessage(log, { hasTimestamp: env.time !== null });
    log.host ??= env.defaultHost;
    return log;
  }
  if (isObject(event)) {
    const original = clip(JSON.stringify(event), 2000);
    let obj: Record<string, unknown> = { ...event };
    // splunk-logging and Winston transports send {message: {...}, severity}: lift the inner object.
    if (isObject(obj.message)) {
      const { message: inner, ...outer } = obj;
      obj = { ...(inner as Record<string, unknown>), ...outer };
    }
    const f = extractLogFields(obj, ['message', 'msg', 'log', 'event']);
    const log = baseLog(env, f.message ?? original, now, f.host);
    if (f.status) log.status = f.status;
    if (f.service) log.service = f.service;
    if (f.env) log.env = f.env;
    if (f.version) log.tags.version ??= f.version;
    if (f.timestamp !== null && env.time === null) log.timestamp = f.timestamp;
    if (f.traceId) log.traceId = f.traceId;
    if (f.spanId) log.spanId = f.spanId;
    log.attributes = { ...f.rest, ...log.attributes };
    log.host ??= env.defaultHost;
    return log;
  }
  const log = baseLog(env, typeof event === 'number' || typeof event === 'boolean' ? String(event) : clip(JSON.stringify(event), 2000), now);
  log.host ??= env.defaultHost;
  return log;
}

/** Samples of a metric event (`metric_name` + `_value`, or `metric_name:<name>` keys). */
function metricSamples(env: Envelope, now: number): MetricSampleInput[] {
  const fields = env.fields;
  const values: Array<[string, number]> = [];
  const tags: Record<string, string> = {};
  const single = str(fields.metric_name, 200);
  for (const [k, v] of Object.entries(fields)) {
    if (k.startsWith('metric_name:')) {
      const n = num(v);
      if (n !== null && k.length > 12) values.push([k.slice(12), n]);
    } else if (k !== 'metric_name' && k !== '_value' && k !== 'metric_type') addTag(tags, k, v);
  }
  if (single) {
    const n = num(fields._value);
    if (n !== null) values.push([single, n]);
  }
  if (env.index) tags.index ??= env.index;
  if (env.sourcetype) tags.sourcetype ??= env.sourcetype;
  const host = env.host ?? (tags.host || null) ?? env.defaultHost;
  return values.map(([name, value]) => {
    const s: MetricSampleInput = { name, kind: 'gauge', timestamp: env.time ?? now, value, tags: { ...tags } };
    if (host) s.host = host;
    return s;
  });
}

/** Parses an `/event` body. Events before a malformed one are kept, like Splunk does. */
export function parseHecEvents(text: string, defaults: HecDefaults = {}, now = Date.now()): HecParseResult {
  const out: HecParseResult = { logs: [], metrics: [], invalid: 0, errors: [], events: 0, failure: null };
  const trimmed = text.trim();
  if (!trimmed) {
    out.failure = { error: HEC.noData, event: 0 };
    return out;
  }
  let values: unknown[];
  let tailBad = false;
  if (trimmed.charCodeAt(0) === 91 /* [ */) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      values = Array.isArray(arr) ? arr : [];
    } catch {
      out.failure = { error: HEC.invalidDataFormat, event: 0 };
      return out;
    }
  } else {
    const split = splitJsonStream(trimmed);
    values = split.values;
    tailBad = split.bad;
  }
  for (let n = 0; n < values.length; n++) {
    let obj: unknown = values[n];
    if (typeof obj === 'string') {
      try {
        obj = JSON.parse(obj) as unknown;
      } catch {
        out.failure = { error: HEC.invalidDataFormat, event: n };
        return out;
      }
    }
    if (!isObject(obj)) {
      out.failure = { error: HEC.invalidDataFormat, event: n };
      return out;
    }
    const event = obj.event;
    if (event === undefined || event === null) {
      out.failure = { error: HEC.eventRequired, event: n };
      return out;
    }
    if ((typeof event === 'string' && !event.trim()) || (isObject(event) && !Object.keys(event).length)) {
      out.failure = { error: HEC.eventBlank, event: n };
      return out;
    }
    const time = hecTime(obj.time);
    if (time === 'invalid') {
      out.failure = { error: HEC.invalidDataFormat, event: n };
      return out;
    }
    const env = envelopeOf(obj, defaults, time);
    out.events++;
    if (event === 'metric' && (env.fields.metric_name !== undefined || Object.keys(env.fields).some((k) => k.startsWith('metric_name:')))) {
      const samples = metricSamples(env, now);
      if (samples.length) out.metrics.push(...samples);
      else {
        out.invalid++;
        if (out.errors.length < MAX_ERRORS) out.errors.push(`event ${n}: metric event without a numeric _value or metric_name:<name> value`);
      }
      continue;
    }
    out.logs.push(eventLog(event, env, now));
  }
  if (tailBad) out.failure = { error: HEC.invalidDataFormat, event: values.length };
  else if (!values.length) out.failure = { error: HEC.noData, event: 0 };
  return out;
}

/** Parses a `/raw` body: one event per line (blank lines skipped); JSON lines are merged. */
export function parseHecRaw(text: string, defaults: HecDefaults = {}, now = Date.now()): HecParseResult {
  const out: HecParseResult = { logs: [], metrics: [], invalid: 0, errors: [], events: 0, failure: null };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    out.events++;
    const env = envelopeOf({}, defaults, null);
    const log = baseLog(env, line, now);
    mergeJsonMessage(log, { hasTimestamp: false });
    log.host ??= env.defaultHost;
    out.logs.push(log);
  }
  if (!out.events) out.failure = { error: HEC.noData, event: 0 };
  return out;
}

const CHANNEL_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function validChannel(channel: string): boolean {
  return CHANNEL_RE.test(channel);
}

/**
 * Indexer acknowledgement ids per channel. Data is stored before the response is sent, so every
 * id handed out is acknowledged; a queried `true` is forgotten afterwards, like Splunk does.
 */
export class AckTracker {
  private channels = new LruMap<string, { next: number; done: Set<number> }>(10_000);

  constructor(private perChannel = 10_000) {}

  issue(channel: string): number {
    let ch = this.channels.get(channel);
    if (!ch) {
      ch = { next: 0, done: new Set() };
      this.channels.set(channel, ch);
    }
    const id = ch.next++;
    ch.done.add(id);
    if (ch.done.size > this.perChannel) {
      const oldest = ch.done.values().next();
      if (!oldest.done) ch.done.delete(oldest.value);
    }
    return id;
  }

  query(channel: string, ids: number[]): Record<string, boolean> {
    const ch = this.channels.get(channel);
    const acks: Record<string, boolean> = {};
    for (const id of ids) {
      const ok = Boolean(ch?.done.has(id));
      if (ok) ch!.done.delete(id);
      acks[String(id)] = ok;
    }
    return acks;
  }
}

/** `{"acks":[0,1]}` → ids, or null when the body is not in that shape. */
export function parseAckRequest(text: string): number[] | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || !Array.isArray(body.acks)) return null;
  const ids: number[] = [];
  for (const v of body.acks) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null;
    ids.push(v);
  }
  return ids.slice(0, 10_000);
}
