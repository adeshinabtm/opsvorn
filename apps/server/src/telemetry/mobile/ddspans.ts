// Datadog mobile SDK traces. The iOS, Android, React Native and Flutter SDKs post to /api/v2/spans
// (the path Opsvorn also serves Zipkin v2 on) as newline-delimited `{"spans":[…],"env":"…"}`
// envelopes: ids are hex strings (the trace id's high 64 bits in `meta._dd.p.tid`), times are
// nanoseconds, and iOS flattens `meta` and `metrics` into dotted top-level keys ("meta.version").
import type { SpanInput, SpanKind } from '../types';
import { clip, decimalIdToHex, isObject, normalizeSpanId, normalizeTraceId, parseTagList } from '../intake/common';
import type { Converted } from '../intake/otlp-convert';

type Obj = Record<string, unknown>;

export const DD_MAX_SPANS = 10_000;
const MAX_ERRORS = 5;
const UNKNOWN_SERVICE = 'unknown_service';
const KINDS: Record<string, SpanKind> = { client: 'client', server: 'server', producer: 'producer', consumer: 'consumer', internal: 'internal' };
/** Meta keys mapped to span fields (not kept as attributes). */
const FIELD_META = new Set(['env', 'version', '_dd.p.tid', 'span.kind', 'error.msg', 'error.message', 'host', 'hostname']);
const RESOURCE_META = /^(device|os)\./;

export interface DdSpanDefaults {
  service?: string | null;
  env?: string | null;
  version?: string | null;
  /** `ddsource` query parameter or the SDK's platform. */
  source?: string | null;
  /** `ddtags` query parameter. */
  tags?: string | null;
}

function firstLine(text: string): string {
  const i = text.indexOf('\n');
  return (i < 0 ? text : text.slice(0, i)).trim();
}

function parseObject(s: string): Obj | null {
  try {
    const v: unknown = JSON.parse(s);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** Whether a /api/v2/spans body is Datadog span envelopes rather than Zipkin (a JSON array of spans). */
export function looksLikeDatadogSpans(buf: Buffer): boolean {
  const text = buf.toString('utf8', 0, Math.min(buf.length, 1 << 20)).replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('{')) return false;
  const first = parseObject(firstLine(text)) ?? (buf.length <= 1 << 20 ? parseObject(text) : null);
  return !!first && Array.isArray(first.spans);
}

/** Nested objects to dotted keys; scalars as strings (Datadog meta values are strings). */
function flatten(o: Obj, prefix: string, into: Record<string, unknown>, depth = 0): void {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isObject(v) && depth < 6) flatten(v, key, into, depth + 1);
    else if (v !== null && v !== undefined) into[key] = v;
  }
}

/** A span's meta and metrics, whether nested (Android) or flattened into top-level keys (iOS). */
function metaOf(s: Obj): { meta: Record<string, string>; metrics: Record<string, number> } {
  const metaRaw: Record<string, unknown> = {};
  const metricsRaw: Record<string, unknown> = {};
  if (isObject(s.meta)) flatten(s.meta, '', metaRaw);
  if (isObject(s.metrics)) flatten(s.metrics, '', metricsRaw);
  for (const [k, v] of Object.entries(s)) {
    if (k.startsWith('meta.')) metaRaw[k.slice(5)] = v;
    else if (k.startsWith('metrics.')) metricsRaw[k.slice(8)] = v;
  }
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(metaRaw)) {
    if (typeof v === 'string') meta[k] = clip(v, 10_000);
    else if (typeof v === 'number' || typeof v === 'boolean') meta[k] = String(v);
    else if (Array.isArray(v)) meta[k] = clip(JSON.stringify(v), 10_000);
  }
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(metricsRaw)) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    if (Number.isFinite(n)) metrics[k] = n;
  }
  return { meta, metrics };
}

/** A 64-bit id: hex string (the mobile SDK format) or a JSON number / long decimal string. */
function id64(v: unknown): string | null {
  if (typeof v === 'number') return decimalIdToHex(v, 16);
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (/^(0x)?[0-9a-f]{1,16}$/.test(s)) return normalizeSpanId(s);
  return /^\d{17,20}$/.test(s) ? decimalIdToHex(s, 16) : null;
}

/** Epoch nanoseconds (number or numeric string) to microseconds. */
function nsToUs(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v / 1000) : null;
  if (typeof v === 'string' && /^\d{1,25}$/.test(v.trim())) {
    const n = BigInt(v.trim());
    return n > 0n ? Number(n / 1000n) : null;
  }
  return null;
}

const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() ? clip(v.trim(), max) : null);

/** Datadog span envelopes (NDJSON, or one JSON document) to spans; malformed entries are counted. */
export function parseDatadogSpans(buf: Buffer, defaults: DdSpanDefaults = {}): Converted<SpanInput> {
  const out: Converted<SpanInput> = { records: [], invalid: 0, errors: [] };
  const fail = (msg: string) => {
    out.invalid++;
    if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
  };
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  let envelopes: unknown[];
  const whole = text.trim().startsWith('{') ? parseObject(text.trim()) : null;
  if (whole && Array.isArray(whole.spans)) envelopes = [whole];
  else {
    envelopes = [];
    for (const line of text.split('\n')) {
      const l = line.trim();
      if (l) envelopes.push(parseObject(l) ?? undefined);
    }
  }
  const tags = parseTagList(defaults.tags ?? '');
  let count = 0;
  for (const env of envelopes) {
    if (!isObject(env) || !Array.isArray(env.spans)) {
      fail('each line must be a {"spans": [...]} object');
      continue;
    }
    const envName = str(env.env, 100);
    for (const raw of env.spans) {
      if (++count > DD_MAX_SPANS) {
        fail(`at most ${DD_MAX_SPANS} spans per request`);
        continue;
      }
      if (!isObject(raw)) {
        fail('spans must be JSON objects');
        continue;
      }
      const span = convertSpan(raw, envName, defaults, tags);
      if (typeof span === 'string') fail(span);
      else out.records.push(span);
    }
  }
  return out;
}

function convertSpan(s: Obj, envName: string | null, defaults: DdSpanDefaults, tags: Record<string, string>): SpanInput | string {
  const label = clip(str(s.name) ?? str(s.resource) ?? '?', 100);
  const { meta, metrics } = metaOf(s);
  const low = id64(s.trace_id);
  const spanId = id64(s.span_id);
  if (!low || !spanId) return `span "${label}" has an invalid trace_id or span_id`;
  const high = meta['_dd.p.tid'] && /^[0-9a-f]{16}$/i.test(meta['_dd.p.tid']) ? meta['_dd.p.tid'].toLowerCase() : '0'.repeat(16);
  const traceId = normalizeTraceId(high + low);
  if (!traceId) return `span "${label}" has an invalid trace_id`;
  const startUs = nsToUs(s.start);
  if (startUs === null) return `span "${label}" has no start`;
  const durationUs = Math.max(0, nsToUs(s.duration) ?? 0);
  const parent = id64(s.parent_id);
  const isError = s.error === 1 || s.error === true || s.error === '1';
  const source = meta['_dd.source'] ?? str(defaults.source, 40);

  const attributes: Record<string, unknown> = {};
  const resourceAttributes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (FIELD_META.has(k)) continue;
    if (RESOURCE_META.test(k)) resourceAttributes[k] = v;
    else attributes[k] = v;
  }
  for (const [k, v] of Object.entries(metrics)) {
    if (k === '_top_level' || k.startsWith('_dd.')) continue;
    attributes[k] = v;
  }
  const type = str(s.type, 50);
  if (type) attributes['span.type'] = type;
  if (source) resourceAttributes['telemetry.sdk.language'] = source;
  resourceAttributes['telemetry.sdk.name'] = 'datadog';

  const kind = KINDS[(meta['span.kind'] ?? '').toLowerCase()] ?? (meta['http.url'] || meta['http.method'] ? 'client' : 'internal');
  return {
    traceId,
    spanId,
    parentSpanId: parent,
    service: str(s.service, 100) ?? str(defaults.service, 100) ?? tags.service ?? UNKNOWN_SERVICE,
    name: str(s.name, 200) ?? '(unnamed)',
    resource: str(s.resource, 1000),
    kind,
    startUs,
    durationUs,
    status: isError ? 'error' : 'unset',
    statusMessage: isError ? (str(meta['error.message'], 1000) ?? str(meta['error.msg'], 1000) ?? str(meta['error.type'], 1000)) : null,
    env: envName ?? str(meta.env, 100) ?? str(defaults.env, 100) ?? tags.env ?? null,
    host: null,
    version: str(meta.version, 100) ?? str(defaults.version, 100) ?? tags.version ?? null,
    attributes,
    resourceAttributes,
    events: [],
    links: [],
  };
}
