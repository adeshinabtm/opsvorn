// Datadog Agent forwarding ("dual shipping"): the trace-agent's AgentPayload protobuf (POST
// /api/v0.2/traces) and APM stats payloads in msgpack (a StatsPayload from the Agent on
// /api/v0.2/stats, a ClientStatsPayload from tracers on /v0.6/stats). Field numbers and msgpack keys
// follow datadog-agent pkg/proto/datadog/trace/{agent_payload,tracer_payload,span,stats}.proto and
// the generated msgp codecs.
import { isObject } from '../intake/common';
import { ProtoError, ProtoReader, WireType } from '../intake/protobuf';
import { DdDecodeError, type DdChunk, type DdSpan, type DdSpanEvent, type DdSpanLink, type DdTracerPayload } from './dd-traces';
import { decodeMsgpack } from './msgpack';

export interface DdAgentPayload {
  hostName: string;
  env: string;
  tags: Record<string, string>;
  agentVersion: string;
  /** The Agent's priority sampler target (traces per second). */
  targetTps: number;
  /** The Agent's error sampler target (traces per second). */
  errorTps: number;
  rareSamplerEnabled: boolean;
  tracerPayloads: DdTracerPayload[];
  /** Tracer payloads in the newer indexed format (trace API v1.0), which Opsvorn does not decode. */
  unsupportedPayloads: number;
}

/** PriorityNone in the Agent: the chunk's sampling priority is unknown. */
const PRIORITY_NONE = -128;

// ---------------------------------------------------------------- protobuf fields

function str(r: ProtoReader, wire: number): string {
  r.expect(wire, WireType.LEN);
  return r.string();
}

function u64(r: ProtoReader, wire: number): bigint {
  r.expect(wire, WireType.VARINT);
  return BigInt.asUintN(64, r.int64Big());
}

function i64(r: ProtoReader, wire: number): bigint {
  r.expect(wire, WireType.VARINT);
  return r.int64Big();
}

function int(r: ProtoReader, wire: number): number {
  r.expect(wire, WireType.VARINT);
  return r.int32();
}

function bool(r: ProtoReader, wire: number): boolean {
  r.expect(wire, WireType.VARINT);
  return r.bool();
}

function double(r: ProtoReader, wire: number): number {
  r.expect(wire, WireType.I64);
  return r.double();
}

/** One entry of a map<string, V> field (a message with key = 1 and value = 2). */
function mapEntry<V>(r: ProtoReader, wire: number, value: (r: ProtoReader, wire: number) => V, empty: V): [string, V] {
  r.expect(wire, WireType.LEN);
  const m = r.message();
  let key = '';
  let val = empty;
  while (!m.done) {
    const [f, w] = m.tag();
    if (f === 1) key = str(m, w);
    else if (f === 2) val = value(m, w);
    else m.skip(w, f);
  }
  return [key, val];
}

function stringEntry(r: ProtoReader, wire: number, into: Record<string, string>): void {
  const [k, v] = mapEntry(r, wire, str, '');
  if (k) into[k] = v;
}

/** AttributeArrayValue / AttributeAnyValue: type 0 string, 1 bool, 2 int, 3 double, 4 array (AnyValue only). */
function anyValue(r: ProtoReader, wire: number, nested = false): unknown {
  r.expect(wire, WireType.LEN);
  const m = r.message();
  let type = 0;
  let s = '';
  let b = false;
  let i = 0;
  let d = 0;
  const array: unknown[] = [];
  while (!m.done) {
    const [f, w] = m.tag();
    switch (f) {
      case 1:
        type = int(m, w);
        break;
      case 2:
        s = str(m, w);
        break;
      case 3:
        b = bool(m, w);
        break;
      case 4:
        m.expect(w, WireType.VARINT);
        i = m.int64();
        break;
      case 5:
        d = double(m, w);
        break;
      case 6: {
        if (nested) {
          m.skip(w, f);
          break;
        }
        m.expect(w, WireType.LEN);
        const arr = m.message();
        while (!arr.done) {
          const [af, aw] = arr.tag();
          if (af === 1) array.push(anyValue(arr, aw, true));
          else arr.skip(aw, af);
        }
        break;
      }
      default:
        m.skip(w, f);
    }
  }
  switch (type) {
    case 1:
      return b;
    case 2:
      return i;
    case 3:
      return d;
    case 4:
      return nested ? s : array;
    default:
      return s;
  }
}

function readLink(r: ProtoReader): DdSpanLink {
  const link: DdSpanLink = { traceId: 0n, traceIdHigh: 0n, spanId: 0n, attributes: {}, tracestate: '', flags: 0 };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        link.traceId = u64(r, w);
        break;
      case 2:
        link.traceIdHigh = u64(r, w);
        break;
      case 3:
        link.spanId = u64(r, w);
        break;
      case 4:
        stringEntry(r, w, link.attributes);
        break;
      case 5:
        link.tracestate = str(r, w);
        break;
      case 6:
        r.expect(w, WireType.VARINT);
        link.flags = r.uint32();
        break;
      default:
        r.skip(w, f);
    }
  }
  return link;
}

function readEvent(r: ProtoReader): DdSpanEvent {
  const event: DdSpanEvent = { timeUnixNano: 0n, name: '', attributes: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) {
      r.expect(w, WireType.I64);
      event.timeUnixNano = r.fixed64();
    } else if (f === 2) event.name = str(r, w);
    else if (f === 3) {
      const [k, v] = mapEntry<unknown>(r, w, (m, mw) => anyValue(m, mw), '');
      if (k) event.attributes[k] = v;
    } else r.skip(w, f);
  }
  return event;
}

function readSpan(r: ProtoReader): DdSpan {
  const s: DdSpan = {
    service: '',
    name: '',
    resource: '',
    type: '',
    traceId: 0n,
    spanId: 0n,
    parentId: 0n,
    start: 0n,
    duration: 0n,
    error: 0,
    meta: {},
    metrics: {},
    links: [],
    events: [],
  };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        s.service = str(r, w);
        break;
      case 2:
        s.name = str(r, w);
        break;
      case 3:
        s.resource = str(r, w);
        break;
      case 4:
        s.traceId = u64(r, w);
        break;
      case 5:
        s.spanId = u64(r, w);
        break;
      case 6:
        s.parentId = u64(r, w);
        break;
      case 7:
        s.start = i64(r, w);
        break;
      case 8:
        s.duration = i64(r, w);
        break;
      case 9:
        s.error = int(r, w);
        break;
      case 10:
        stringEntry(r, w, s.meta);
        break;
      case 11: {
        const [k, v] = mapEntry(r, w, double, NaN);
        if (k && Number.isFinite(v)) s.metrics[k] = v;
        break;
      }
      case 12:
        s.type = str(r, w);
        break;
      case 14:
        r.expect(w, WireType.LEN);
        s.links.push(readLink(r.message()));
        break;
      case 15:
        r.expect(w, WireType.LEN);
        s.events.push(readEvent(r.message()));
        break;
      default:
        // 13 meta_struct (msgpack-encoded AppSec/IAST data) is not used, as with tracer payloads.
        r.skip(w, f);
    }
  }
  return s;
}

function readChunk(r: ProtoReader): DdChunk {
  // proto3 omits zero values: an absent priority is 0 (auto reject), -128 means unknown.
  let priority = 0;
  const chunk: DdChunk = { priority: null, origin: '', spans: [], tags: {}, droppedTrace: false };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        priority = int(r, w);
        break;
      case 2:
        chunk.origin = str(r, w);
        break;
      case 3:
        r.expect(w, WireType.LEN);
        chunk.spans.push(readSpan(r.message()));
        break;
      case 4:
        stringEntry(r, w, chunk.tags);
        break;
      case 5:
        chunk.droppedTrace = bool(r, w);
        break;
      default:
        r.skip(w, f);
    }
  }
  chunk.priority = priority === PRIORITY_NONE ? null : priority;
  return chunk;
}

function readTracerPayload(r: ProtoReader): DdTracerPayload {
  const p: DdTracerPayload = {
    containerId: '',
    languageName: '',
    languageVersion: '',
    tracerVersion: '',
    runtimeId: '',
    chunks: [],
    tags: {},
    env: '',
    hostname: '',
    appVersion: '',
  };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        p.containerId = str(r, w);
        break;
      case 2:
        p.languageName = str(r, w);
        break;
      case 3:
        p.languageVersion = str(r, w);
        break;
      case 4:
        p.tracerVersion = str(r, w);
        break;
      case 5:
        p.runtimeId = str(r, w);
        break;
      case 6: {
        r.expect(w, WireType.LEN);
        const chunk = readChunk(r.message());
        if (chunk.spans.length) p.chunks.push(chunk);
        break;
      }
      case 7:
        stringEntry(r, w, p.tags);
        break;
      case 8:
        p.env = str(r, w);
        break;
      case 9:
        p.hostname = str(r, w);
        break;
      case 10:
        p.appVersion = str(r, w);
        break;
      default:
        // 11 containerDebug
        r.skip(w, f);
    }
  }
  return p;
}

/** Decodes a (decompressed) AgentPayload; malformed input throws DdDecodeError. */
export function decodeAgentPayload(buf: Uint8Array): DdAgentPayload {
  const out: DdAgentPayload = {
    hostName: '',
    env: '',
    tags: {},
    agentVersion: '',
    targetTps: 0,
    errorTps: 0,
    rareSamplerEnabled: false,
    tracerPayloads: [],
    unsupportedPayloads: 0,
  };
  try {
    const r = new ProtoReader(buf);
    while (!r.done) {
      const [f, w] = r.tag();
      switch (f) {
        case 1:
          out.hostName = str(r, w);
          break;
        case 2:
          out.env = str(r, w);
          break;
        case 5:
          r.expect(w, WireType.LEN);
          out.tracerPayloads.push(readTracerPayload(r.message()));
          break;
        case 6:
          stringEntry(r, w, out.tags);
          break;
        case 7:
          out.agentVersion = str(r, w);
          break;
        case 8:
          out.targetTps = double(r, w);
          break;
        case 9:
          out.errorTps = double(r, w);
          break;
        case 10:
          out.rareSamplerEnabled = bool(r, w);
          break;
        case 11:
          r.skip(w, f);
          out.unsupportedPayloads++;
          break;
        default:
          r.skip(w, f);
      }
    }
  } catch (err) {
    if (err instanceof ProtoError) throw new DdDecodeError(`invalid AgentPayload: ${err.message}`);
    throw err;
  }
  return out;
}

// ---------------------------------------------------------------- stats

/** Counts from an APM stats payload (Opsvorn computes its own trace metrics from spans, so these are only counted). */
export interface DdStatsSummary {
  /** 'agent': a StatsPayload from the Datadog Agent; 'client': a ClientStatsPayload from a tracer. */
  kind: 'agent' | 'client';
  agentHostname: string;
  agentVersion: string;
  /** The tracers computed the stats (the Agent only forwarded them). */
  clientComputed: boolean;
  payloads: number;
  buckets: number;
  groups: number;
  hits: number;
  errors: number;
  topLevelHits: number;
  /** Total span duration in the groups, nanoseconds. */
  durationNs: number;
  /** Distinct services in the groups (at most 100). */
  services: string[];
}

const MAX_STATS_SERVICES = 100;

function sstr(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return '';
}

function snum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'bigint') return Number(v);
  return 0;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function countClientPayload(p: unknown, out: DdStatsSummary, services: Set<string>): void {
  if (!isObject(p)) throw new DdDecodeError('a ClientStatsPayload must be a map');
  out.payloads++;
  const fallback = sstr(p.Service);
  for (const bucket of list(p.Stats)) {
    if (!isObject(bucket)) throw new DdDecodeError('a ClientStatsBucket must be a map');
    out.buckets++;
    for (const g of list(bucket.Stats)) {
      if (!isObject(g)) throw new DdDecodeError('a ClientGroupedStats must be a map');
      out.groups++;
      out.hits += snum(g.Hits);
      out.errors += snum(g.Errors);
      out.topLevelHits += snum(g.TopLevelHits);
      out.durationNs += snum(g.Duration);
      const service = sstr(g.Service) || fallback;
      if (service && services.size < MAX_STATS_SERVICES) services.add(service);
    }
  }
}

/** Decodes a msgpack stats payload of either kind and counts what it holds. */
export function decodeDdStats(buf: Uint8Array): DdStatsSummary {
  const root = decodeMsgpack(buf, { maxDepth: 16 });
  if (!isObject(root)) throw new DdDecodeError('a stats payload must be a msgpack map');
  const agent = 'AgentHostname' in root || 'AgentEnv' in root || 'AgentVersion' in root || 'ClientComputed' in root;
  const out: DdStatsSummary = {
    kind: agent ? 'agent' : 'client',
    agentHostname: sstr(root.AgentHostname),
    agentVersion: sstr(root.AgentVersion),
    clientComputed: root.ClientComputed === true,
    payloads: 0,
    buckets: 0,
    groups: 0,
    hits: 0,
    errors: 0,
    topLevelHits: 0,
    durationNs: 0,
    services: [],
  };
  const services = new Set<string>();
  if (agent) for (const p of list(root.Stats)) countClientPayload(p, out, services);
  else countClientPayload(root, out, services);
  out.services = [...services].sort();
  return out;
}

/** Running totals of the stats payloads an instance received (in memory only; not stored or shown). */
export interface DdStatsTotals {
  payloads: number;
  hits: number;
  errors: number;
  topLevelHits: number;
  /** Epoch ms of the last payload, or null. */
  lastAt: number | null;
}

const totals = new WeakMap<object, DdStatsTotals>();

export function ddStatsTotals(owner: object): DdStatsTotals {
  let t = totals.get(owner);
  if (!t) {
    t = { payloads: 0, hits: 0, errors: 0, topLevelHits: 0, lastAt: null };
    totals.set(owner, t);
  }
  return t;
}

export function recordDdStats(owner: object, s: DdStatsSummary, now = Date.now()): void {
  const t = ddStatsTotals(owner);
  t.payloads += s.payloads;
  t.hits += s.hits;
  t.errors += s.errors;
  t.topLevelHits += s.topLevelHits;
  t.lastAt = now;
}
