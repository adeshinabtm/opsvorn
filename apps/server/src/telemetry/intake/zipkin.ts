// Zipkin v2 span intake (POST /api/v2/spans): the JSON list format and the proto3 ListOfSpans
// encoding, normalized to SpanInput. Zipkin has no resource model: the local endpoint's service
// name is the service, endpoints become network attributes and tags become span attributes.
import { createHash } from 'node:crypto';
import type { SpanInput, SpanKind, SpanStatus } from '../types';
import { clip, isObject, normalizeSpanId, normalizeTraceId } from './common';
import type { Converted } from './otlp-convert';
import { ProtoError, ProtoReader, WireType } from './protobuf';

const { VARINT, I64, LEN } = WireType;
const MAX_ERRORS = 5;
const UNKNOWN_SERVICE = 'unknown_service';

export interface ZipkinEndpoint {
  serviceName?: string;
  ipv4?: string;
  ipv6?: string;
  port?: number;
}

/** A Zipkin v2 span as found on the wire (ids as hex, times in epoch microseconds). */
export interface ZipkinSpan {
  traceId: string;
  id: string;
  parentId?: string;
  kind?: string;
  name?: string;
  timestamp?: number;
  duration?: number;
  localEndpoint?: ZipkinEndpoint;
  remoteEndpoint?: ZipkinEndpoint;
  annotations: Array<{ timestamp: number; value: string }>;
  tags: Record<string, string>;
  shared?: boolean;
}

function noteError(out: Converted<unknown>, msg: string): void {
  out.invalid++;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

// ---------------------------------------------------------------- JSON

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);

function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function endpoint(v: unknown): ZipkinEndpoint | undefined {
  if (!isObject(v)) return undefined;
  return { serviceName: str(v.serviceName), ipv4: str(v.ipv4), ipv6: str(v.ipv6), port: num(v.port) };
}

/** A JSON span list (a single span object is accepted too) → wire spans; malformed entries are counted. */
export function parseZipkinJson(json: unknown): { spans: ZipkinSpan[]; invalid: number; errors: string[] } {
  const out = { spans: [] as ZipkinSpan[], invalid: 0, errors: [] as string[] };
  const list = Array.isArray(json) ? json : isObject(json) ? [json] : null;
  if (!list) return { spans: [], invalid: 1, errors: ['expected a JSON array of spans'] };
  for (const item of list) {
    if (!isObject(item)) {
      out.invalid++;
      if (!out.errors.includes('spans must be JSON objects')) out.errors.push('spans must be JSON objects');
      continue;
    }
    const tags: Record<string, string> = {};
    if (isObject(item.tags)) for (const [k, v] of Object.entries(item.tags)) if (k && v !== null && v !== undefined) tags[k] = str(v) ?? JSON.stringify(v);
    const annotations: ZipkinSpan['annotations'] = [];
    if (Array.isArray(item.annotations)) {
      for (const a of item.annotations) if (isObject(a) && str(a.value) !== undefined) annotations.push({ timestamp: num(a.timestamp) ?? 0, value: str(a.value)! });
    }
    out.spans.push({
      traceId: str(item.traceId) ?? '',
      id: str(item.id) ?? '',
      parentId: str(item.parentId),
      kind: str(item.kind),
      name: str(item.name),
      timestamp: num(item.timestamp),
      duration: num(item.duration),
      localEndpoint: endpoint(item.localEndpoint),
      remoteEndpoint: endpoint(item.remoteEndpoint),
      annotations,
      tags,
      shared: item.shared === true,
    });
  }
  return out;
}

// ---------------------------------------------------------------- proto3 (zipkin.proto3.ListOfSpans)

const PROTO_KINDS = ['', 'CLIENT', 'SERVER', 'PRODUCER', 'CONSUMER'];

function ipv4(b: Buffer): string | undefined {
  return b.length === 4 ? Array.from(b).join('.') : undefined;
}

function ipv6(b: Buffer): string | undefined {
  if (b.length !== 16) return undefined;
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  // Compress the longest run (≥ 2) of zero groups to "::".
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

function decodeEndpoint(r: ProtoReader): ZipkinEndpoint {
  const e: ZipkinEndpoint = {};
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) e.serviceName = r.string();
    else if (f === 2 && w === LEN) e.ipv4 = ipv4(r.bytes());
    else if (f === 3 && w === LEN) e.ipv6 = ipv6(r.bytes());
    else if (f === 4 && w === VARINT) e.port = r.int32();
    else r.skip(w, f);
  }
  return e;
}

function decodeSpan(r: ProtoReader): ZipkinSpan {
  const s: ZipkinSpan = { traceId: '', id: '', annotations: [], tags: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        r.expect(w, LEN);
        s.traceId = r.hex();
        break;
      case 2:
        r.expect(w, LEN);
        s.parentId = r.hex();
        break;
      case 3:
        r.expect(w, LEN);
        s.id = r.hex();
        break;
      case 4:
        r.expect(w, VARINT);
        s.kind = PROTO_KINDS[r.uint32()] || undefined;
        break;
      case 5:
        r.expect(w, LEN);
        s.name = r.string();
        break;
      case 6:
        r.expect(w, I64);
        s.timestamp = r.fixed64Number();
        break;
      case 7:
        r.expect(w, VARINT);
        s.duration = r.uint64();
        break;
      case 8:
        r.expect(w, LEN);
        s.localEndpoint = decodeEndpoint(r.message());
        break;
      case 9:
        r.expect(w, LEN);
        s.remoteEndpoint = decodeEndpoint(r.message());
        break;
      case 10: {
        r.expect(w, LEN);
        const a = r.message();
        const ann = { timestamp: 0, value: '' };
        while (!a.done) {
          const [af, aw] = a.tag();
          if (af === 1 && aw === I64) ann.timestamp = a.fixed64Number();
          else if (af === 2 && aw === LEN) ann.value = a.string();
          else a.skip(aw, af);
        }
        s.annotations.push(ann);
        break;
      }
      case 11: {
        // map<string, string>: entries are messages with key = 1, value = 2.
        r.expect(w, LEN);
        const e = r.message();
        let key = '';
        let value = '';
        while (!e.done) {
          const [ef, ew] = e.tag();
          if (ef === 1 && ew === LEN) key = e.string();
          else if (ef === 2 && ew === LEN) value = e.string();
          else e.skip(ew, ef);
        }
        if (key) s.tags[key] = value;
        break;
      }
      case 13:
        r.expect(w, VARINT);
        s.shared = r.bool();
        break;
      default:
        r.skip(w, f);
    }
  }
  return s;
}

/** zipkin.proto3.ListOfSpans (spans = 1). */
export function decodeZipkinProto(buf: Buffer): ZipkinSpan[] {
  const r = new ProtoReader(buf);
  const spans: ZipkinSpan[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) spans.push(decodeSpan(r.message()));
    else if (f === 1) throw new ProtoError(`unexpected wire type ${w} for spans`);
    else r.skip(w, f);
  }
  return spans;
}

// ---------------------------------------------------------------- conversion

const KINDS: Record<string, SpanKind> = { CLIENT: 'client', SERVER: 'server', PRODUCER: 'producer', CONSUMER: 'consumer' };
const ENV_TAGS = ['deployment.environment.name', 'deployment.environment', 'env'];
const VERSION_TAGS = ['service.version', 'version'];
const HOST_TAGS = ['host.name', 'hostname'];

/**
 * In Zipkin's shared-span mode (B3 "join", the Brave default) a server reuses its client's span id.
 * The server half gets a stable derived id instead, parented to the client span, so ids stay unique.
 */
export function sharedSpanId(traceId: string, spanId: string): string {
  const id = createHash('sha256').update(`${traceId}:${spanId}:shared`).digest('hex').slice(0, 16);
  return /^0+$/.test(id) ? '0000000000000001' : id;
}

function take(tags: Record<string, string>, keys: string[]): string | null {
  let found: string | null = null;
  for (const k of keys) {
    const v = tags[k]?.trim();
    if (v === undefined) continue;
    delete tags[k];
    if (v && found === null) found = v;
  }
  return found;
}

export function convertZipkinSpans(spans: ZipkinSpan[], pre: { invalid: number; errors: string[] } = { invalid: 0, errors: [] }): Converted<SpanInput> {
  const out: Converted<SpanInput> = { records: [], invalid: pre.invalid, errors: [...pre.errors] };
  // Server halves of shared spans, by "trace|original id|service", to re-parent their children.
  const shared = new Map<string, string>();
  for (const s of spans) {
    const label = clip(s.name || s.id || '?', 100);
    const traceId = normalizeTraceId(s.traceId);
    let spanId = normalizeSpanId(s.id);
    if (!traceId || !spanId) {
      noteError(out, `span "${label}" has an invalid traceId or id`);
      continue;
    }
    if (!s.timestamp || s.timestamp <= 0) {
      noteError(out, `span "${label}" has no timestamp`);
      continue;
    }
    const tags = { ...s.tags };
    const kind = KINDS[(s.kind ?? '').toUpperCase()] ?? 'internal';
    const service = s.localEndpoint?.serviceName?.trim() || UNKNOWN_SERVICE;

    let status: SpanStatus = 'unset';
    let statusMessage: string | null = null;
    if (tags.error !== undefined) {
      status = 'error';
      const msg = tags.error.trim();
      if (msg && msg !== 'true' && msg !== '1') statusMessage = clip(msg, 1000);
      delete tags.error;
    }
    const otelStatus = tags['otel.status_code']?.trim().toUpperCase();
    if (otelStatus !== undefined) {
      if (otelStatus === 'ERROR') status = 'error';
      else if (otelStatus === 'OK' && status !== 'error') status = 'ok';
      delete tags['otel.status_code'];
    }
    if (tags['otel.status_description'] !== undefined) {
      statusMessage ??= clip(tags['otel.status_description'], 1000) || null;
      delete tags['otel.status_description'];
    }
    const env = take(tags, ENV_TAGS);
    const version = take(tags, VERSION_TAGS);
    const host = take(tags, HOST_TAGS);

    const attributes: Record<string, unknown> = {};
    for (const [from, to] of [
      ['otel.library.name', 'otel.scope.name'],
      ['otel.library.version', 'otel.scope.version'],
    ] as const) {
      if (tags[from] !== undefined) {
        attributes[to] = tags[from];
        delete tags[from];
      }
    }
    Object.assign(attributes, tags);
    const setAttr = (k: string, v: unknown) => {
      if (v !== undefined && v !== '' && attributes[k] === undefined) attributes[k] = v;
    };
    const local = s.localEndpoint;
    setAttr('network.local.address', local?.ipv4 || local?.ipv6);
    setAttr('network.local.port', local?.port || undefined);
    const remote = s.remoteEndpoint;
    setAttr('peer.service', remote?.serviceName?.trim());
    setAttr('network.peer.address', remote?.ipv4 || remote?.ipv6);
    setAttr('network.peer.port', remote?.port || undefined);

    let parentSpanId = normalizeSpanId(s.parentId);
    if (s.shared && kind === 'server') {
      const derived = sharedSpanId(traceId, spanId);
      shared.set(`${traceId}|${spanId}|${service}`, derived);
      parentSpanId = spanId;
      spanId = derived;
      attributes['zipkin.shared'] = true;
    }

    const startUs = Math.round(s.timestamp);
    const method = tags['http.method'] ?? tags['http.request.method'];
    const route = tags['http.route'];
    out.records.push({
      traceId,
      spanId,
      parentSpanId,
      service,
      name: s.name?.trim() || '(unnamed)',
      resource: method && route ? `${method.toUpperCase()} ${route}` : null,
      kind,
      startUs,
      durationUs: Math.max(0, Math.round(s.duration ?? 0)),
      status,
      statusMessage,
      env,
      host,
      version,
      attributes,
      resourceAttributes: {},
      events: s.annotations.map((a) => ({ timeUs: a.timestamp > 0 ? Math.round(a.timestamp) : startUs, name: clip(a.value, 1000) || '(annotation)', attributes: {} })),
      links: [],
    });
  }
  // Children of a shared server span (same trace and service) hang under its derived id.
  if (shared.size) {
    for (const r of out.records) {
      if (!r.parentSpanId || r.attributes['zipkin.shared']) continue;
      const derived = shared.get(`${r.traceId}|${r.parentSpanId}|${r.service}`);
      if (derived) r.parentSpanId = derived;
    }
  }
  return out;
}
