// OTLP/JSON decoding into the wire-independent model. Follows the protobuf JSON mapping used by
// OTLP: lowerCamelCase names (snake_case accepted too), hex trace/span ids, enums as integers or
// names, 64-bit integers as strings or numbers, AnyValue as {stringValue|boolValue|intValue|…}.
import { HttpError } from '../../lib/util';
import { type Attrs, type AttrValue, isObject } from './common';
import type {
  OtlpExpBuckets,
  OtlpExpHistogramPoint,
  OtlpHistogramPoint,
  OtlpLogRecord,
  OtlpLogs,
  OtlpMetric,
  OtlpMetrics,
  OtlpNumberPoint,
  OtlpResourceGroup,
  OtlpScope,
  OtlpSpan,
  OtlpSummaryPoint,
  OtlpTraces,
} from './otlp-model';

type Obj = Record<string, unknown>;

const MAX_DEPTH = 32;

function field(o: Obj, camel: string): unknown {
  if (camel in o) return o[camel];
  const snake = camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return o[snake];
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Obj => (isObject(v) ? v : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function u64(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return BigInt(v.trim());
  return 0n;
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === 'NaN') return NaN;
    if (s === 'Infinity') return Infinity;
    if (s === '-Infinity') return -Infinity;
    if (s && Number.isFinite(Number(s))) return Number(s);
  }
  return NaN;
}

const optNum = (v: unknown): number | null => (v === undefined || v === null ? null : num(v));
const count = (v: unknown): number => Number(u64(v));

function enumValue(v: unknown, names: Record<string, number>, prefix: string): number {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string') {
    const s = v.trim().toUpperCase();
    if (/^\d+$/.test(s)) return Number(s);
    const n = names[s.startsWith(prefix) ? s.slice(prefix.length) : s];
    if (n !== undefined) return n;
  }
  return 0;
}

const SPAN_KINDS = { UNSPECIFIED: 0, INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 };
const STATUS_CODES = { UNSET: 0, OK: 1, ERROR: 2 };
const TEMPORALITIES = { UNSPECIFIED: 0, DELTA: 1, CUMULATIVE: 2 };
const SEVERITIES: Record<string, number> = { UNSPECIFIED: 0 };
['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'].forEach((name, i) => {
  SEVERITIES[name] = i * 4 + 1;
  for (let k = 2; k <= 4; k++) SEVERITIES[`${name}${k}`] = i * 4 + k;
});

/** Trace/span ids are hex in OTLP/JSON; base64 (the generic protobuf JSON mapping) is accepted too. */
function id(v: unknown, bytes: number): string {
  if (typeof v !== 'string' || !v) return '';
  if (/^[0-9a-fA-F]+$/.test(v)) return v.toLowerCase();
  const b = Buffer.from(v, 'base64');
  return b.length === bytes ? b.toString('hex') : v;
}

function anyValue(v: unknown, depth = 0): AttrValue {
  if (depth > MAX_DEPTH) throw new HttpError(400, 'Attribute values nested too deeply');
  if (!isObject(v)) return null;
  if ('stringValue' in v || 'string_value' in v) return text(field(v, 'stringValue'));
  if ('boolValue' in v || 'bool_value' in v) return Boolean(field(v, 'boolValue'));
  if ('intValue' in v || 'int_value' in v) {
    const raw = field(v, 'intValue');
    if (typeof raw === 'number') return Math.trunc(raw);
    if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
      const n = BigInt(raw.trim());
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
    }
    return null;
  }
  if ('doubleValue' in v || 'double_value' in v) return num(field(v, 'doubleValue'));
  if ('arrayValue' in v || 'array_value' in v) return list(obj(field(v, 'arrayValue')).values).map((x) => anyValue(x, depth + 1));
  if ('kvlistValue' in v || 'kvlist_value' in v) return attributes(obj(field(v, 'kvlistValue')).values, depth + 1);
  if ('bytesValue' in v || 'bytes_value' in v) return text(field(v, 'bytesValue'));
  return null;
}

function attributes(v: unknown, depth = 0): Attrs {
  const out: Attrs = {};
  for (const kv of list(v)) {
    if (!isObject(kv) || typeof kv.key !== 'string' || !kv.key) continue;
    out[kv.key] = anyValue(kv.value, depth);
  }
  return out;
}

function scope(v: unknown): OtlpScope {
  const s = obj(v);
  return { name: text(s.name), version: text(s.version), attributes: attributes(s.attributes) };
}

function root(body: unknown, key: string): unknown[] {
  if (!isObject(body)) throw new HttpError(400, `Expected a JSON object with "${key}"`);
  const v = field(body, key);
  if (v !== undefined && v !== null && !Array.isArray(v)) throw new HttpError(400, `"${key}" must be an array`);
  return list(v);
}

function groups<T>(body: unknown, resourceKey: string, scopeKey: string, legacyScopeKey: string, itemsKey: string, item: (o: Obj) => T): Array<OtlpResourceGroup<T>> {
  return root(body, resourceKey).map((r) => {
    const rr = obj(r);
    return {
      resource: attributes(obj(rr.resource).attributes),
      scopes: [...list(field(rr, scopeKey)), ...list(field(rr, legacyScopeKey))].map((s) => {
        const ss = obj(s);
        return {
          scope: scope(ss.scope ?? field(ss, 'instrumentationLibrary')),
          items: list(field(ss, itemsKey)).map((x) => item(obj(x))),
        };
      }),
    };
  });
}

// ---------------------------------------------------------------- traces

function span(o: Obj): OtlpSpan {
  const status = obj(o.status);
  return {
    traceId: id(field(o, 'traceId'), 16),
    spanId: id(field(o, 'spanId'), 8),
    traceState: text(field(o, 'traceState')),
    parentSpanId: id(field(o, 'parentSpanId'), 8),
    name: text(o.name),
    kind: enumValue(o.kind, SPAN_KINDS, 'SPAN_KIND_'),
    startNs: u64(field(o, 'startTimeUnixNano')),
    endNs: u64(field(o, 'endTimeUnixNano')),
    attributes: attributes(o.attributes),
    events: list(o.events).map((e) => {
      const ee = obj(e);
      return { timeNs: u64(field(ee, 'timeUnixNano')), name: text(ee.name), attributes: attributes(ee.attributes) };
    }),
    links: list(o.links).map((l) => {
      const ll = obj(l);
      return { traceId: id(field(ll, 'traceId'), 16), spanId: id(field(ll, 'spanId'), 8), traceState: text(field(ll, 'traceState')), attributes: attributes(ll.attributes) };
    }),
    statusCode: enumValue(status.code, STATUS_CODES, 'STATUS_CODE_'),
    statusMessage: text(status.message),
  };
}

export function decodeTracesJson(body: unknown): OtlpTraces {
  return groups(body, 'resourceSpans', 'scopeSpans', 'instrumentationLibrarySpans', 'spans', span);
}

// ---------------------------------------------------------------- logs

function logRecord(o: Obj): OtlpLogRecord {
  return {
    timeNs: u64(field(o, 'timeUnixNano')),
    observedNs: u64(field(o, 'observedTimeUnixNano')),
    severityNumber: enumValue(field(o, 'severityNumber'), SEVERITIES, 'SEVERITY_NUMBER_'),
    severityText: text(field(o, 'severityText')),
    body: o.body === undefined ? undefined : anyValue(o.body),
    attributes: attributes(o.attributes),
    traceId: id(field(o, 'traceId'), 16),
    spanId: id(field(o, 'spanId'), 8),
    eventName: text(field(o, 'eventName')),
  };
}

export function decodeLogsJson(body: unknown): OtlpLogs {
  return groups(body, 'resourceLogs', 'scopeLogs', 'instrumentationLibraryLogs', 'logRecords', logRecord);
}

// ---------------------------------------------------------------- metrics

function pointBase(o: Obj) {
  return {
    attributes: attributes(o.attributes),
    startNs: u64(field(o, 'startTimeUnixNano')),
    timeNs: u64(field(o, 'timeUnixNano')),
    flags: Number(o.flags) || 0,
  };
}

function numberPoint(o: Obj): OtlpNumberPoint {
  const raw = 'asDouble' in o || 'as_double' in o ? num(field(o, 'asDouble')) : 'asInt' in o || 'as_int' in o ? num(field(o, 'asInt')) : NaN;
  return { ...pointBase(o), value: raw };
}

function histogramPoint(o: Obj): OtlpHistogramPoint {
  return {
    ...pointBase(o),
    count: count(o.count),
    sum: optNum(o.sum),
    bucketCounts: list(field(o, 'bucketCounts')).map(count),
    bounds: list(field(o, 'explicitBounds')).map(num),
    min: optNum(o.min),
    max: optNum(o.max),
  };
}

function expBuckets(v: unknown): OtlpExpBuckets {
  const b = obj(v);
  return { offset: Number(b.offset) || 0, counts: list(field(b, 'bucketCounts')).map(count) };
}

function expHistogramPoint(o: Obj): OtlpExpHistogramPoint {
  return {
    ...pointBase(o),
    count: count(o.count),
    sum: optNum(o.sum),
    scale: Number(o.scale) || 0,
    zeroCount: count(field(o, 'zeroCount')),
    positive: expBuckets(o.positive),
    negative: expBuckets(o.negative),
    min: optNum(o.min),
    max: optNum(o.max),
  };
}

function summaryPoint(o: Obj): OtlpSummaryPoint {
  return {
    ...pointBase(o),
    count: count(o.count),
    sum: num(o.sum ?? 0),
    quantiles: list(field(o, 'quantileValues')).map((q) => {
      const qq = obj(q);
      return { quantile: num(qq.quantile ?? 0), value: num(qq.value ?? 0) };
    }),
  };
}

function metric(o: Obj): OtlpMetric {
  const base = { name: text(o.name), description: text(o.description), unit: text(o.unit) };
  const points = <T>(d: Obj, fn: (p: Obj) => T) => list(field(d, 'dataPoints')).map((p) => fn(obj(p)));
  const temporality = (d: Obj) => enumValue(field(d, 'aggregationTemporality'), TEMPORALITIES, 'AGGREGATION_TEMPORALITY_');
  if (isObject(o.gauge)) return { ...base, data: { type: 'gauge', points: points(o.gauge, numberPoint) } };
  if (isObject(o.sum)) {
    return { ...base, data: { type: 'sum', points: points(o.sum, numberPoint), temporality: temporality(o.sum), monotonic: Boolean(field(o.sum, 'isMonotonic')) } };
  }
  if (isObject(o.histogram)) return { ...base, data: { type: 'histogram', points: points(o.histogram, histogramPoint), temporality: temporality(o.histogram) } };
  const exp = field(o, 'exponentialHistogram');
  if (isObject(exp)) return { ...base, data: { type: 'exponential_histogram', points: points(exp, expHistogramPoint), temporality: temporality(exp) } };
  if (isObject(o.summary)) return { ...base, data: { type: 'summary', points: points(o.summary, summaryPoint) } };
  return { ...base, data: { type: 'empty' } };
}

export function decodeMetricsJson(body: unknown): OtlpMetrics {
  return groups(body, 'resourceMetrics', 'scopeMetrics', 'instrumentationLibraryMetrics', 'metrics', metric);
}
