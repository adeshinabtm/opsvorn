// Fluent Forward events → LogInput. Fluent Bit and Fluentd records carry the line under `log`
// (container runtimes), `message`/`msg` (applications) or `MESSAGE` (journald), next to Kubernetes
// metadata (Fluent Bit's kubernetes filter, Fluentd's kubernetes_metadata), Docker fluentd
// log-driver fields or journald fields. Those become the reserved fields and Datadog-style tags
// (kube_namespace, pod_name, container_name...); everything else stays an attribute, plus the
// event's tag as @fluent.tag.
import { isUtf8 } from 'node:buffer';
import { clip, decimalIdToHex, isObject, parseTagList, parseTimestamp } from '../intake/common';
import { normalizeSpanId, normalizeTraceId, statusFrom } from '../logs/values';
import type { LogInput, LogStatus } from '../types';
import { MsgpackExt, type MsgpackValue } from './msgpack';

const MESSAGE_KEYS = ['log', 'message', 'msg', 'MESSAGE'];
const STATUS_KEYS = ['level', 'severity', 'status', 'loglevel', 'log_level', 'levelname', 'PRIORITY', 'log.level'];
const TIME_KEYS = ['time', 'timestamp', '@timestamp', 'ts', 'date'];
const TRACE_KEYS = ['trace_id', 'traceId', 'traceid', 'trace.id', 'otel.trace_id'];
const SPAN_KEYS = ['span_id', 'spanId', 'spanid', 'span.id', 'otel.span_id'];
const JOURNALD_KEYS = ['_SYSTEMD_UNIT', 'SYSLOG_IDENTIFIER', '_HOSTNAME', '_TRANSPORT', '__CURSOR'];
const STREAMS = new Set(['stdout', 'stderr']);
const MAX_JSON_MESSAGE = 256 * 1024;
const MAX_TAG = 512;
const MAX_RECORD_MESSAGE = 4096;
const MAX_DATE_MS = 8.64e15;

/** Tag segments that name a route or a path rather than an application ("kube.var.log…", "docker.web"). */
const ROUTE_WORDS = new Set(
  (
    'kube kubernetes k8s docker container containers pod pods var log logs lib opt srv home tmp usr local data mnt ' +
    'systemd journal journald syslog tail forward fluent fluentd fluentbit fluent-bit td app apps host hosts system ' +
    'audit default raw input output in out stdout stderr file files'
  ).split(' '),
);

/** kube.var.log.containers.<pod>_<namespace>_<container>-<container id>.log (Fluent Bit tail tags). */
const KUBE_FILE_TAG = /(?:^|\.)containers\.([^_]+)_([^_]+)_(.+)-([0-9a-f]{64})\.log$/;

// ---------------------------------------------------------------- values and times

/** Epoch milliseconds from Fluent's EventTime (ext 0) or the msgpack timestamp (ext -1), else null. */
function extTimeMs(e: MsgpackExt): number | null {
  const d = e.data;
  let ms: number | null = null;
  if (e.type === 0 && d.length === 8) ms = d.readUInt32BE(0) * 1000 + Math.floor(d.readUInt32BE(4) / 1e6);
  else if (e.type === -1 && d.length === 4) ms = d.readUInt32BE(0) * 1000;
  else if (e.type === -1 && d.length === 8) {
    const hi = d.readUInt32BE(0);
    ms = ((hi & 0x3) * 2 ** 32 + d.readUInt32BE(4)) * 1000 + Math.floor((hi >>> 2) / 1e6);
  } else if (e.type === -1 && d.length === 12) ms = Number(d.readBigInt64BE(4)) * 1000 + Math.floor(d.readUInt32BE(0) / 1e6);
  return ms !== null && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

/**
 * A JSON-compatible value: binary → UTF-8 text (base64 when it is not text), integers beyond 2^53
 * → decimal strings, EventTime and msgpack timestamps → ISO dates, other extensions → null.
 */
export function plainValue(v: MsgpackValue): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return isUtf8(v) ? v.toString('utf8') : v.toString('base64');
  if (v instanceof MsgpackExt) {
    const ms = extTimeMs(v);
    return ms === null ? null : new Date(ms).toISOString();
  }
  if (Array.isArray(v)) return v.map(plainValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v)) if (key !== '__proto__') out[key] = plainValue(v[key]!);
  return out;
}

export interface EventTime {
  /** Epoch milliseconds, or null when the client sent no usable time (the record or "now" decides). */
  ms: number | null;
  /** Whole seconds only (an integer time): a time in the record may be more precise. */
  wholeSeconds: boolean;
}

/** Fluent Bit's group start and end markers (times -1 and -2) carry no log. */
export function isGroupMarker(t: MsgpackValue): boolean {
  if (t === -1 || t === -2) return true;
  if (t instanceof MsgpackExt && t.type === 0 && t.data.length === 8) {
    const seconds = t.data.readInt32BE(0);
    return seconds === -1 || seconds === -2;
  }
  return false;
}

/** The time of an event: EventTime, the msgpack timestamp, or integer or float epoch seconds. */
export function eventTime(t: MsgpackValue): EventTime {
  if (t instanceof MsgpackExt) {
    const ms = extTimeMs(t);
    return { ms: ms !== null && ms > 0 ? ms : null, wholeSeconds: false };
  }
  if (typeof t === 'number' || typeof t === 'bigint' || typeof t === 'string') {
    const n = typeof t === 'bigint' ? Number(t) : t;
    const ms = parseTimestamp(n);
    const wholeSeconds = typeof n === 'number' && Number.isInteger(n) && n < 1e11;
    return { ms: ms !== null && ms <= MAX_DATE_MS ? ms : null, wholeSeconds };
  }
  return { ms: null, wholeSeconds: false };
}

// ---------------------------------------------------------------- record helpers

const text = (v: unknown): string | null => {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

/** The first of `keys` holding text (removed from the record). */
function take(o: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = text(o[k]);
    if (v !== null) {
      delete o[k];
      return v;
    }
  }
  return null;
}

/** The log line: strings, numbers and booleans under the message keys (removed from the record). */
function takeMessage(o: Record<string, unknown>): string | null {
  for (const k of MESSAGE_KEYS) {
    const v = o[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      delete o[k];
      return String(v);
    }
  }
  return null;
}

function parseJsonObject(s: string): Record<string, unknown> | null {
  const t = s.trim();
  if (t.length < 2 || t.length > MAX_JSON_MESSAGE || t[0] !== '{' || t[t.length - 1] !== '}') return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** level, severity, ECS log.level (flat or nested), journald PRIORITY... (removed from the record). */
function takeStatus(o: Record<string, unknown>): LogStatus | null {
  for (const k of STATUS_KEYS) {
    if (o[k] === undefined) continue;
    const s = statusFrom(o[k], { pino: true });
    if (s) {
      delete o[k];
      return s;
    }
  }
  if (isObject(o.log) && o.log.level !== undefined) {
    const s = statusFrom(o.log.level);
    if (s) {
      const { level: _level, ...rest } = o.log;
      if (Object.keys(rest).length) o.log = rest;
      else delete o.log;
      return s;
    }
  }
  return null;
}

/** Sets a tag unless it is already set (explicit ddtags win over derived tags). */
function put(tags: Record<string, string>, key: string, value: unknown): void {
  const v = text(value);
  if (v !== null && tags[key] === undefined) tags[key] = v;
}

/** "registry:5000/team/api:1.2@sha256:…" → name "registry:5000/team/api", tag "1.2", short "api". */
export function parseImage(image: string): { name: string; tag: string | null; short: string } {
  let s = image.trim();
  const at = s.indexOf('@');
  if (at >= 0) s = s.slice(0, at);
  const slash = s.lastIndexOf('/');
  const colon = s.lastIndexOf(':');
  let name = s;
  let tag: string | null = null;
  if (colon > slash) {
    name = s.slice(0, colon);
    tag = s.slice(colon + 1) || null;
  }
  return { name, tag, short: name.slice(name.lastIndexOf('/') + 1) };
}

/** The first tag segment that names an application ("shop.checkout" → shop, "docker.web" → web). */
export function serviceFromTag(tag: string): string | null {
  for (const segment of tag.split('.')) {
    const s = segment.trim();
    if (!s || ROUTE_WORDS.has(s.toLowerCase()) || /^[0-9a-f]{12,64}$/.test(s) || !/[a-z]/i.test(s)) continue;
    return s;
  }
  return null;
}

/** Datadog tracers inject decimal ids (dd.trace_id); 128-bit ones may be logged as hex. */
const ddTraceId = (v: unknown) => decimalIdToHex(v, 32) ?? normalizeTraceId(v);
const ddSpanId = (v: unknown) => decimalIdToHex(v, 16) ?? normalizeSpanId(v);

function firstId(o: Record<string, unknown>, keys: string[], normalize: (v: unknown) => string | null): string | null {
  for (const k of keys) {
    if (o[k] === undefined || o[k] === null) continue;
    const id = normalize(o[k]);
    if (id) return id;
  }
  return null;
}

// ---------------------------------------------------------------- events

export interface FluentEvent {
  tag: string;
  time: EventTime;
  /** The record, already plain (see plainValue). */
  record: Record<string, unknown>;
  /** Fluent Bit event metadata ([[time, metadata], record] entries). */
  metadata?: Record<string, unknown> | null;
}

export interface FluentDefaults {
  /** Host for records that name none (this machine, for clients on loopback). */
  host?: string | null;
}

/** One Fluent event → LogInput (normalized and capped later by the logs store). */
export function fluentLog(event: FluentEvent, defaults: FluentDefaults = {}, now = Date.now()): LogInput {
  const tag = clip(event.tag, MAX_TAG);
  let o: Record<string, unknown> = { ...event.record };

  let message = takeMessage(o);
  // Applications that log JSON lines: the line's fields join the record (the record's own win).
  const inner = message === null ? null : parseJsonObject(message);
  if (inner) {
    o = { ...inner, ...o };
    message = takeMessage(o) ?? message;
  }

  // Docker's fluentd log driver names the stream "source".
  if (typeof o.source === 'string' && STREAMS.has(o.source)) {
    if (o.stream === undefined) o.stream = o.source;
    delete o.source;
  }
  const status = takeStatus(o) ?? (o.stream === 'stderr' ? 'error' : 'info');

  const tags: Record<string, string> = {};
  const ddtags = take(o, ['ddtags']);
  if (ddtags) parseTagList(ddtags, tags);
  if (Array.isArray(o.tags) && o.tags.every((t) => typeof t === 'string')) {
    parseTagList(o.tags, tags);
    delete o.tags;
  }
  const fromTags = (key: string): string | null => {
    const v = tags[key]?.trim() || null;
    delete tags[key];
    return v;
  };
  const tagService = fromTags('service');
  const tagEnv = fromTags('env');
  const tagHost = fromTags('host');
  const tagSource = fromTags('source');

  const dd = isObject(o.dd) ? o.dd : {};
  let service = take(o, ['service', 'service.name', 'dd.service']) ?? text(dd.service) ?? (isObject(o.service) ? text(o.service.name) : null) ?? tagService;
  let env = take(o, ['env', 'dd.env']) ?? text(dd.env) ?? tagEnv;
  const version = take(o, ['dd.version']) ?? text(dd.version);
  if (version) put(tags, 'version', version);
  let source = take(o, ['ddsource', 'source']) ?? tagSource;
  let host: string | null = null;
  let containerService: string | null = null;
  let imageSource: string | null = null;

  const k8s = isObject(o.kubernetes) ? o.kubernetes : null;
  const docker = isObject(o.docker) ? o.docker : null;
  if (k8s) {
    put(tags, 'kube_namespace', k8s.namespace_name);
    put(tags, 'pod_name', k8s.pod_name);
    put(tags, 'kube_container_name', k8s.container_name);
    put(tags, 'container_name', k8s.container_name);
    put(tags, 'container_id', k8s.docker_id ?? k8s.container_id ?? docker?.container_id);
    const image = text(k8s.container_image);
    if (image) {
      const parsed = parseImage(image);
      put(tags, 'image_name', parsed.name);
      put(tags, 'short_image', parsed.short);
      put(tags, 'image_tag', parsed.tag);
      imageSource = parsed.short || null;
    }
    host = text(k8s.host);
    const labels = isObject(k8s.labels) ? k8s.labels : {};
    for (const [key, value] of Object.entries(labels)) {
      if (key.startsWith('app.kubernetes.io/')) put(tags, `kube_app_${key.slice(18).replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`, value);
    }
    // Unified service tagging labels, then the usual application labels, then the container.
    service ??= text(labels['tags.datadoghq.com/service']) ?? text(labels['app.kubernetes.io/name']) ?? text(labels.app) ?? text(labels['k8s-app']);
    env ??= text(labels['tags.datadoghq.com/env']);
    put(tags, 'version', labels['tags.datadoghq.com/version']);
    containerService = text(k8s.container_name);
    // Deployment pods are named <deployment>-<pod-template-hash>-<suffix>.
    const hash = text(labels['pod-template-hash']);
    const pod = text(k8s.pod_name);
    const at = hash && pod ? pod.lastIndexOf(`-${hash}-`) : -1;
    if (at > 0) {
      put(tags, 'kube_deployment', pod!.slice(0, at));
      put(tags, 'kube_replica_set', pod!.slice(0, at + hash!.length + 1));
    }
    // Annotations are large and may hold configuration; the rest stays searchable.
    const { annotations: _annotations, ...kept } = k8s;
    o.kubernetes = kept;
  } else {
    const m = KUBE_FILE_TAG.exec(tag);
    if (m) {
      put(tags, 'pod_name', m[1]);
      put(tags, 'kube_namespace', m[2]);
      put(tags, 'kube_container_name', m[3]);
      put(tags, 'container_name', m[3]);
      put(tags, 'container_id', m[4]);
      containerService = m[3]!;
    }
  }
  // Docker's fluentd log driver: container_name ("/web") and container_id.
  const dockerName = text(o.container_name)?.replace(/^\//, '') || null;
  if (dockerName) {
    put(tags, 'container_name', dockerName);
    containerService ??= dockerName;
    delete o.container_name;
  }
  if (text(o.container_id)) {
    put(tags, 'container_id', o.container_id);
    delete o.container_id;
  }
  if (docker) put(tags, 'container_id', docker.container_id);

  const journald = JOURNALD_KEYS.some((k) => o[k] !== undefined);
  const journaldService = journald ? (text(o.SYSLOG_IDENTIFIER) ?? text(o._SYSTEMD_UNIT)?.replace(/\.service$/, '') ?? null) : null;

  host ??= take(o, ['host', 'hostname']) ?? (isObject(o.host) ? text(o.host.name) : null) ?? (journald ? text(o._HOSTNAME) : null) ?? tagHost ?? defaults.host ?? null;
  service ??= containerService ?? journaldService ?? serviceFromTag(tag);
  source ??= journald ? 'journald' : imageSource;

  const traceId = ddTraceId(o['dd.trace_id'] ?? dd.trace_id) ?? firstId(o, TRACE_KEYS, normalizeTraceId) ?? (isObject(o.trace) ? normalizeTraceId(o.trace.id) : null);
  const spanId = ddSpanId(o['dd.span_id'] ?? dd.span_id) ?? firstId(o, SPAN_KEYS, normalizeSpanId) ?? (isObject(o.span) ? normalizeSpanId(o.span.id) : null);

  // The event time, unless it only has whole seconds and the record's own time is within that second.
  let timestamp = event.time.ms;
  if (timestamp === null || event.time.wholeSeconds) {
    for (const k of TIME_KEYS) {
      if (o[k] === undefined) continue;
      const t = parseTimestamp(o[k]);
      if (t === null) continue;
      if (timestamp === null || Math.floor(t / 1000) * 1000 === timestamp) {
        timestamp = t;
        delete o[k];
      }
      break;
    }
  }

  const fluent: Record<string, unknown> = { tag };
  if (event.metadata && Object.keys(event.metadata).length) fluent.metadata = event.metadata;
  if (o.fluent === undefined) o.fluent = fluent;
  else if (isObject(o.fluent)) o.fluent = { ...o.fluent, ...fluent };

  return {
    timestamp: timestamp ?? now,
    status,
    // Records without a line (metrics-like inputs) show their fields instead of an empty message.
    message: message === null ? clip(JSON.stringify(event.record), MAX_RECORD_MESSAGE) : message.replace(/\r?\n$/, ''),
    service,
    host,
    source,
    env,
    attributes: o,
    tags,
    traceId,
    spanId,
  };
}
