// OTLP protobuf decoding (ExportTraceServiceRequest, ExportMetricsServiceRequest,
// ExportLogsServiceRequest) into the wire-independent model, and response encoding.
import type { Attrs, AttrValue } from './common';
import type {
  OtlpExpBuckets,
  OtlpExpHistogramPoint,
  OtlpHistogramPoint,
  OtlpLogRecord,
  OtlpLogs,
  OtlpMetric,
  OtlpMetricData,
  OtlpMetrics,
  OtlpNumberPoint,
  OtlpResourceGroup,
  OtlpScope,
  OtlpScoped,
  OtlpSpan,
  OtlpSpanEvent,
  OtlpSpanLink,
  OtlpSummaryPoint,
  OtlpTraces,
} from './otlp-model';
import { ProtoError, ProtoReader, ProtoWriter, WireType } from './protobuf';

const { VARINT, I64, LEN } = WireType;
const MAX_DEPTH = 32;

/** int64 as a number when exact, otherwise as a decimal string. */
function int64Value(r: ProtoReader): number | string {
  const v = r.int64Big();
  return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
}

export function decodeAnyValue(r: ProtoReader, depth = 0): AttrValue {
  if (depth > MAX_DEPTH) throw new ProtoError('attribute values nested too deeply');
  let v: AttrValue = null;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) v = r.string();
    else if (f === 2 && w === VARINT) v = r.bool();
    else if (f === 3 && w === VARINT) v = int64Value(r);
    else if (f === 4 && w === I64) v = r.double();
    else if (f === 5 && w === LEN) {
      const arr: AttrValue[] = [];
      const sub = r.message();
      while (!sub.done) {
        const [af, aw] = sub.tag();
        if (af === 1 && aw === LEN) arr.push(decodeAnyValue(sub.message(), depth + 1));
        else sub.skip(aw, af);
      }
      v = arr;
    } else if (f === 6 && w === LEN) {
      const obj: Attrs = {};
      const sub = r.message();
      while (!sub.done) {
        const [kf, kw] = sub.tag();
        if (kf === 1 && kw === LEN) decodeKeyValue(sub.message(), obj, depth + 1);
        else sub.skip(kw, kf);
      }
      v = obj;
    } else if (f === 7 && w === LEN) v = r.bytes().toString('base64');
    else r.skip(w, f);
  }
  return v;
}

function decodeKeyValue(r: ProtoReader, into: Attrs, depth = 0): void {
  let key = '';
  let value: AttrValue = null;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) key = r.string();
    else if (f === 2 && w === LEN) value = decodeAnyValue(r.message(), depth);
    else r.skip(w, f);
  }
  if (key) into[key] = value;
}

function decodeResource(r: ProtoReader): Attrs {
  const attrs: Attrs = {};
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) decodeKeyValue(r.message(), attrs);
    else r.skip(w, f);
  }
  return attrs;
}

function decodeScope(r: ProtoReader): OtlpScope {
  const scope: OtlpScope = { name: '', version: '', attributes: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) scope.name = r.string();
    else if (f === 2 && w === LEN) scope.version = r.string();
    else if (f === 3 && w === LEN) decodeKeyValue(r.message(), scope.attributes);
    else r.skip(w, f);
  }
  return scope;
}

/** Request → ResourceX (field 1) → ScopeX (field 2, or legacy InstrumentationLibraryX 1000) → items (field 2). */
function decodeRequest<T>(buf: Uint8Array, item: (r: ProtoReader) => T): Array<OtlpResourceGroup<T>> {
  const out: Array<OtlpResourceGroup<T>> = [];
  const r = new ProtoReader(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== LEN) {
      r.skip(w, f);
      continue;
    }
    const rr = r.message();
    const group: OtlpResourceGroup<T> = { resource: {}, scopes: [] };
    while (!rr.done) {
      const [rf, rw] = rr.tag();
      if (rf === 1 && rw === LEN) group.resource = decodeResource(rr.message());
      else if ((rf === 2 || rf === 1000) && rw === LEN) {
        const sr = rr.message();
        const scoped: OtlpScoped<T> = { scope: { name: '', version: '', attributes: {} }, items: [] };
        while (!sr.done) {
          const [sf, sw] = sr.tag();
          if (sf === 1 && sw === LEN) scoped.scope = decodeScope(sr.message());
          else if (sf === 2 && sw === LEN) scoped.items.push(item(sr.message()));
          else sr.skip(sw, sf);
        }
        group.scopes.push(scoped);
      } else rr.skip(rw, rf);
    }
    out.push(group);
  }
  return out;
}

// ---------------------------------------------------------------- traces

function decodeEvent(r: ProtoReader): OtlpSpanEvent {
  const e: OtlpSpanEvent = { timeNs: 0n, name: '', attributes: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === I64) e.timeNs = r.fixed64();
    else if (f === 2 && w === LEN) e.name = r.string();
    else if (f === 3 && w === LEN) decodeKeyValue(r.message(), e.attributes);
    else r.skip(w, f);
  }
  return e;
}

function decodeLink(r: ProtoReader): OtlpSpanLink {
  const l: OtlpSpanLink = { traceId: '', spanId: '', traceState: '', attributes: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) l.traceId = r.hex();
    else if (f === 2 && w === LEN) l.spanId = r.hex();
    else if (f === 3 && w === LEN) l.traceState = r.string();
    else if (f === 4 && w === LEN) decodeKeyValue(r.message(), l.attributes);
    else r.skip(w, f);
  }
  return l;
}

function decodeSpan(r: ProtoReader): OtlpSpan {
  const s: OtlpSpan = {
    traceId: '',
    spanId: '',
    traceState: '',
    parentSpanId: '',
    name: '',
    kind: 0,
    startNs: 0n,
    endNs: 0n,
    attributes: {},
    events: [],
    links: [],
    statusCode: 0,
    statusMessage: '',
  };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) s.traceId = r.hex();
    else if (f === 2 && w === LEN) s.spanId = r.hex();
    else if (f === 3 && w === LEN) s.traceState = r.string();
    else if (f === 4 && w === LEN) s.parentSpanId = r.hex();
    else if (f === 5 && w === LEN) s.name = r.string();
    else if (f === 6 && w === VARINT) s.kind = r.int32();
    else if (f === 7 && w === I64) s.startNs = r.fixed64();
    else if (f === 8 && w === I64) s.endNs = r.fixed64();
    else if (f === 9 && w === LEN) decodeKeyValue(r.message(), s.attributes);
    else if (f === 11 && w === LEN) s.events.push(decodeEvent(r.message()));
    else if (f === 13 && w === LEN) s.links.push(decodeLink(r.message()));
    else if (f === 15 && w === LEN) {
      const st = r.message();
      while (!st.done) {
        const [sf, sw] = st.tag();
        if (sf === 2 && sw === LEN) s.statusMessage = st.string();
        else if (sf === 3 && sw === VARINT) s.statusCode = st.int32();
        else st.skip(sw, sf);
      }
    } else r.skip(w, f);
  }
  return s;
}

export function decodeTracesProto(buf: Uint8Array): OtlpTraces {
  return decodeRequest(buf, decodeSpan);
}

// ---------------------------------------------------------------- logs

function decodeLogRecord(r: ProtoReader): OtlpLogRecord {
  const l: OtlpLogRecord = {
    timeNs: 0n,
    observedNs: 0n,
    severityNumber: 0,
    severityText: '',
    body: undefined,
    attributes: {},
    traceId: '',
    spanId: '',
    eventName: '',
  };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === I64) l.timeNs = r.fixed64();
    else if (f === 2 && w === VARINT) l.severityNumber = r.int32();
    else if (f === 3 && w === LEN) l.severityText = r.string();
    else if (f === 5 && w === LEN) l.body = decodeAnyValue(r.message());
    else if (f === 6 && w === LEN) decodeKeyValue(r.message(), l.attributes);
    else if (f === 9 && w === LEN) l.traceId = r.hex();
    else if (f === 10 && w === LEN) l.spanId = r.hex();
    else if (f === 11 && w === I64) l.observedNs = r.fixed64();
    else if (f === 12 && w === LEN) l.eventName = r.string();
    else r.skip(w, f);
  }
  return l;
}

export function decodeLogsProto(buf: Uint8Array): OtlpLogs {
  return decodeRequest(buf, decodeLogRecord);
}

// ---------------------------------------------------------------- metrics

function decodeNumberPoint(r: ProtoReader): OtlpNumberPoint {
  const p: OtlpNumberPoint = { attributes: {}, startNs: 0n, timeNs: 0n, flags: 0, value: NaN };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2 && w === I64) p.startNs = r.fixed64();
    else if (f === 3 && w === I64) p.timeNs = r.fixed64();
    else if (f === 4 && w === I64) p.value = r.double();
    else if (f === 6 && w === I64) p.value = Number(r.sfixed64());
    else if (f === 7 && w === LEN) decodeKeyValue(r.message(), p.attributes);
    else if (f === 8 && w === VARINT) p.flags = r.uint32();
    else r.skip(w, f);
  }
  return p;
}

function decodeHistogramPoint(r: ProtoReader): OtlpHistogramPoint {
  const p: OtlpHistogramPoint = { attributes: {}, startNs: 0n, timeNs: 0n, flags: 0, count: 0, sum: null, bucketCounts: [], bounds: [], min: null, max: null };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2 && w === I64) p.startNs = r.fixed64();
    else if (f === 3 && w === I64) p.timeNs = r.fixed64();
    else if (f === 4 && w === I64) p.count = r.fixed64Number();
    else if (f === 5 && w === I64) p.sum = r.double();
    else if (f === 6 && (w === LEN || w === I64)) r.packedFixed64(w, p.bucketCounts);
    else if (f === 7 && (w === LEN || w === I64)) r.packedDouble(w, p.bounds);
    else if (f === 9 && w === LEN) decodeKeyValue(r.message(), p.attributes);
    else if (f === 10 && w === VARINT) p.flags = r.uint32();
    else if (f === 11 && w === I64) p.min = r.double();
    else if (f === 12 && w === I64) p.max = r.double();
    else r.skip(w, f);
  }
  return p;
}

function decodeExpBuckets(r: ProtoReader): OtlpExpBuckets {
  const b: OtlpExpBuckets = { offset: 0, counts: [] };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === VARINT) b.offset = r.sint32();
    else if (f === 2 && (w === LEN || w === VARINT)) r.packedUint64(w, b.counts);
    else r.skip(w, f);
  }
  return b;
}

function decodeExpHistogramPoint(r: ProtoReader): OtlpExpHistogramPoint {
  const p: OtlpExpHistogramPoint = {
    attributes: {},
    startNs: 0n,
    timeNs: 0n,
    flags: 0,
    count: 0,
    sum: null,
    scale: 0,
    zeroCount: 0,
    positive: { offset: 0, counts: [] },
    negative: { offset: 0, counts: [] },
    min: null,
    max: null,
  };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) decodeKeyValue(r.message(), p.attributes);
    else if (f === 2 && w === I64) p.startNs = r.fixed64();
    else if (f === 3 && w === I64) p.timeNs = r.fixed64();
    else if (f === 4 && w === I64) p.count = r.fixed64Number();
    else if (f === 5 && w === I64) p.sum = r.double();
    else if (f === 6 && w === VARINT) p.scale = r.sint32();
    else if (f === 7 && w === I64) p.zeroCount = r.fixed64Number();
    else if (f === 8 && w === LEN) p.positive = decodeExpBuckets(r.message());
    else if (f === 9 && w === LEN) p.negative = decodeExpBuckets(r.message());
    else if (f === 10 && w === VARINT) p.flags = r.uint32();
    else if (f === 12 && w === I64) p.min = r.double();
    else if (f === 13 && w === I64) p.max = r.double();
    else r.skip(w, f);
  }
  return p;
}

function decodeSummaryPoint(r: ProtoReader): OtlpSummaryPoint {
  const p: OtlpSummaryPoint = { attributes: {}, startNs: 0n, timeNs: 0n, flags: 0, count: 0, sum: 0, quantiles: [] };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2 && w === I64) p.startNs = r.fixed64();
    else if (f === 3 && w === I64) p.timeNs = r.fixed64();
    else if (f === 4 && w === I64) p.count = r.fixed64Number();
    else if (f === 5 && w === I64) p.sum = r.double();
    else if (f === 6 && w === LEN) {
      const q = r.message();
      const qv = { quantile: NaN, value: NaN };
      while (!q.done) {
        const [qf, qw] = q.tag();
        if (qf === 1 && qw === I64) qv.quantile = q.double();
        else if (qf === 2 && qw === I64) qv.value = q.double();
        else q.skip(qw, qf);
      }
      p.quantiles.push(qv);
    } else if (f === 7 && w === LEN) decodeKeyValue(r.message(), p.attributes);
    else if (f === 8 && w === VARINT) p.flags = r.uint32();
    else r.skip(w, f);
  }
  return p;
}

/** Gauge/Sum/Histogram/ExponentialHistogram/Summary: data_points 1, aggregation_temporality 2, is_monotonic 3. */
function decodeMetricData<P>(r: ProtoReader, point: (r: ProtoReader) => P): { points: P[]; temporality: number; monotonic: boolean } {
  const out = { points: [] as P[], temporality: 0, monotonic: false };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) out.points.push(point(r.message()));
    else if (f === 2 && w === VARINT) out.temporality = r.int32();
    else if (f === 3 && w === VARINT) out.monotonic = r.bool();
    else r.skip(w, f);
  }
  return out;
}

function decodeMetric(r: ProtoReader): OtlpMetric {
  const m: OtlpMetric = { name: '', description: '', unit: '', data: { type: 'empty' } };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) m.name = r.string();
    else if (f === 2 && w === LEN) m.description = r.string();
    else if (f === 3 && w === LEN) m.unit = r.string();
    else if (w === LEN && (f === 5 || f === 7 || f === 9 || f === 10 || f === 11)) {
      const sub = r.message();
      let data: OtlpMetricData;
      if (f === 5) data = { type: 'gauge', points: decodeMetricData(sub, decodeNumberPoint).points };
      else if (f === 7) {
        const d = decodeMetricData(sub, decodeNumberPoint);
        data = { type: 'sum', points: d.points, temporality: d.temporality, monotonic: d.monotonic };
      } else if (f === 9) {
        const d = decodeMetricData(sub, decodeHistogramPoint);
        data = { type: 'histogram', points: d.points, temporality: d.temporality };
      } else if (f === 10) {
        const d = decodeMetricData(sub, decodeExpHistogramPoint);
        data = { type: 'exponential_histogram', points: d.points, temporality: d.temporality };
      } else data = { type: 'summary', points: decodeMetricData(sub, decodeSummaryPoint).points };
      m.data = data;
    } else r.skip(w, f);
  }
  return m;
}

export function decodeMetricsProto(buf: Uint8Array): OtlpMetrics {
  return decodeRequest(buf, decodeMetric);
}

// ---------------------------------------------------------------- responses

/** Export*ServiceResponse: partial_success (1) { rejected_* (1), error_message (2) }; empty when all accepted. */
export function encodeExportResponse(rejected: number, errorMessage: string): Buffer {
  if (!rejected && !errorMessage) return Buffer.alloc(0);
  const partial = new ProtoWriter();
  if (rejected) partial.uint(1, rejected);
  if (errorMessage) partial.string(2, errorMessage);
  return new ProtoWriter().message(1, partial).finish();
}

/** google.rpc.Status { code (1), message (2) } used for OTLP/HTTP error bodies. */
export function encodeRpcStatus(code: number, message: string): Buffer {
  const w = new ProtoWriter();
  if (code) w.uint(1, code);
  if (message) w.string(2, message);
  return w.finish();
}

