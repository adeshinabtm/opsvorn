// CloudWatch Metric Streams records (as delivered by Data Firehose) → CloudWatchDatum.
//
// JSON format: newline-delimited objects
//   {"metric_stream_name","account_id","region","namespace","metric_name","dimensions":{…},
//    "timestamp":ms,"value":{"max","min","sum","count", "p99"…},"unit":"Seconds"}
// OpenTelemetry 1.0.0 / 0.7.0 formats: varint-length-delimited ExportMetricsServiceRequest
// messages with one Summary metric per CloudWatch metric (quantile 0 = Minimum, 1 = Maximum).
// 1.0.0 carries Namespace/MetricName/Dimensions as KeyValue attributes (field 7); 0.7.0 uses
// StringKeyValue labels (field 1) with the dimensions flattened next to Namespace and MetricName.
import { decodeAnyValue } from '../intake/otlp-proto';
import { ProtoError, ProtoReader, WireType } from '../intake/protobuf';
import type { CloudWatchDatum } from './metrics';

export interface StreamDecode {
  data: CloudWatchDatum[];
  invalid: number;
  errors: string[];
}

const MAX_ERRORS = 5;

function noteError(out: StreamDecode, msg: string): void {
  out.invalid++;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** True when the record looks like a JSON metric stream line. */
export function isJsonMetricRecord(obj: Record<string, unknown>): boolean {
  return typeof obj.metric_stream_name === 'string' || (typeof obj.namespace === 'string' && typeof obj.metric_name === 'string' && typeof obj.value === 'object');
}

/** Converts one parsed JSON metric stream object. */
export function jsonMetricDatum(o: Record<string, unknown>): CloudWatchDatum | string {
  const namespace = typeof o.namespace === 'string' ? o.namespace.trim() : '';
  const metricName = typeof o.metric_name === 'string' ? o.metric_name.trim() : '';
  if (!namespace || !metricName) return 'missing namespace or metric_name';
  const timestamp = num(o.timestamp);
  if (timestamp === undefined) return 'missing timestamp';
  const value = o.value && typeof o.value === 'object' ? (o.value as Record<string, unknown>) : null;
  if (!value) return 'missing value';
  const dimensions: Record<string, string> = {};
  if (o.dimensions && typeof o.dimensions === 'object') {
    for (const [k, v] of Object.entries(o.dimensions as Record<string, unknown>)) if (v !== null && v !== undefined) dimensions[k] = String(v);
  }
  const extra: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'max' || k === 'min' || k === 'sum' || k === 'count') continue;
    const n = num(v);
    if (n !== undefined) extra[k] = n;
  }
  return {
    namespace,
    metricName,
    dimensions,
    timestamp: timestamp < 1e11 ? timestamp * 1000 : timestamp,
    account: typeof o.account_id === 'string' ? o.account_id : o.account_id != null ? String(o.account_id) : null,
    region: typeof o.region === 'string' ? o.region : null,
    unit: typeof o.unit === 'string' ? o.unit : null,
    count: num(value.count),
    sum: num(value.sum),
    min: num(value.min),
    max: num(value.max),
    extra: Object.keys(extra).length ? extra : undefined,
  };
}

/** Decodes a JSON-format record (one or more JSON objects separated by newlines). */
export function decodeJsonMetricRecord(text: string, out: StreamDecode): void {
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let o: unknown;
    try {
      o = JSON.parse(t);
    } catch {
      noteError(out, 'metric stream record is not valid JSON');
      continue;
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      noteError(out, 'metric stream record is not a JSON object');
      continue;
    }
    const d = jsonMetricDatum(o as Record<string, unknown>);
    if (typeof d === 'string') noteError(out, d);
    else out.data.push(d);
  }
}

// ---------------------------------------------------------------- OpenTelemetry

const { VARINT, I64, LEN } = WireType;

/** True when the buffer starts with a length-delimited protobuf message (field 1, wire type LEN). */
export function looksLikeOtelStream(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  try {
    const r = new ProtoReader(buf);
    const n = r.uint32();
    if (n === 0 || n > buf.length - r.pos) return false;
    return buf[r.pos] === 0x0a;
  } catch {
    return false;
  }
}

/** Formats an OpenTelemetry quantile as a CloudWatch percentile statistic (0.99 → p99, 0.999 → p99.9). */
export function quantileStat(q: number): string {
  return `p${Number((q * 100).toFixed(6))}`;
}

function readKeyValue(r: ProtoReader): [string, unknown] {
  let key = '';
  let value: unknown = null;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) key = r.string();
    else if (f === 2 && w === LEN) value = decodeAnyValue(r.message());
    else r.skip(w, f);
  }
  return [key, value];
}

function readStringKeyValue(r: ProtoReader): [string, string] {
  let key = '';
  let value = '';
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) key = r.string();
    else if (f === 2 && w === LEN) value = r.string();
    else r.skip(w, f);
  }
  return [key, value];
}

interface ResourceInfo {
  account: string | null;
  region: string | null;
}

function readResource(r: ProtoReader): ResourceInfo {
  const info: ResourceInfo = { account: null, region: null };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) {
      const [k, v] = readKeyValue(r.message());
      if (k === 'cloud.account.id' && v !== null) info.account = String(v);
      else if (k === 'cloud.region' && v !== null) info.region = String(v);
    } else r.skip(w, f);
  }
  return info;
}

function readDataPoint(r: ProtoReader, metric: { name: string; unit: string }, res: ResourceInfo, out: StreamDecode): void {
  let namespace = '';
  let metricName = '';
  const dimensions: Record<string, string> = {};
  let start = 0n;
  let time = 0n;
  let count: number | undefined;
  let sum: number | undefined;
  let min: number | undefined;
  let max: number | undefined;
  const extra: Record<string, number> = {};
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 7 && w === LEN) {
      const [k, v] = readKeyValue(r.message());
      if (k === 'Namespace') namespace = String(v ?? '');
      else if (k === 'MetricName') metricName = String(v ?? '');
      else if (k === 'Dimensions' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [dk, dv] of Object.entries(v as Record<string, unknown>)) if (dv !== null && dv !== undefined) dimensions[dk] = String(dv);
      }
    } else if (f === 1 && w === LEN) {
      // 0.7.0 labels: Namespace, MetricName and one label per dimension.
      const [k, v] = readStringKeyValue(r.message());
      if (k === 'Namespace') namespace = v;
      else if (k === 'MetricName') metricName = v;
      else if (k) dimensions[k] = v;
    } else if (f === 2 && w === I64) start = r.fixed64();
    else if (f === 3 && w === I64) time = r.fixed64();
    else if (f === 4 && w === I64) count = r.fixed64Number();
    else if (f === 4 && w === VARINT) count = r.uint64();
    else if (f === 5 && w === I64) sum = r.double();
    else if (f === 6 && w === LEN) {
      const q = r.message();
      let quantile = 0;
      let value = Number.NaN;
      while (!q.done) {
        const [qf, qw] = q.tag();
        if (qf === 1 && qw === I64) quantile = q.double();
        else if (qf === 2 && qw === I64) value = q.double();
        else q.skip(qw, qf);
      }
      if (!Number.isFinite(value)) continue;
      if (quantile === 0) min = value;
      else if (quantile === 1) max = value;
      else if (quantile > 0 && quantile < 1) extra[quantileStat(quantile)] = value;
    } else r.skip(w, f);
  }
  if (!namespace || !metricName) {
    // Fall back to the metric name: amazonaws.com/<namespace>/<metric>.
    const m = /^amazonaws\.com\/(.+)\/([^/]+)$/.exec(metric.name);
    if (m) {
      namespace ||= m[1]!;
      metricName ||= m[2]!;
    }
  }
  if (!namespace || !metricName) return noteError(out, `data point of "${metric.name.slice(0, 80)}" has no Namespace or MetricName`);
  const ts = start > 0n ? start : time;
  if (ts <= 0n) return noteError(out, `data point of "${metric.name.slice(0, 80)}" has no timestamp`);
  out.data.push({
    namespace,
    metricName,
    dimensions,
    timestamp: Number(ts / 1_000_000n),
    account: res.account,
    region: res.region,
    unit: metric.unit || null,
    count,
    sum,
    min,
    max,
    extra: Object.keys(extra).length ? extra : undefined,
  });
}

function readMetric(r: ProtoReader, res: ResourceInfo, out: StreamDecode): void {
  const metric = { name: '', unit: '' };
  const summaries: ProtoReader[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) metric.name = r.string();
    else if (f === 3 && w === LEN) metric.unit = r.string();
    else if (f === 11 && w === LEN) summaries.push(r.message());
    else r.skip(w, f);
  }
  for (const s of summaries) {
    while (!s.done) {
      const [f, w] = s.tag();
      if (f === 1 && w === LEN) readDataPoint(s.message(), metric, res, out);
      else s.skip(w, f);
    }
  }
}

function readRequest(r: ProtoReader, out: StreamDecode): void {
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== LEN) {
      r.skip(w, f);
      continue;
    }
    const rm = r.message();
    let res: ResourceInfo = { account: null, region: null };
    const scopes: ProtoReader[] = [];
    while (!rm.done) {
      const [rf, rw] = rm.tag();
      if (rf === 1 && rw === LEN) res = readResource(rm.message());
      else if (rf === 2 && rw === LEN) scopes.push(rm.message());
      else rm.skip(rw, rf);
    }
    for (const scope of scopes) {
      while (!scope.done) {
        const [sf, sw] = scope.tag();
        if (sf === 2 && sw === LEN) readMetric(scope.message(), res, out);
        else scope.skip(sw, sf);
      }
    }
  }
}

/** Decodes an OpenTelemetry-format record (one or more varint-length-prefixed requests). */
export function decodeOtelMetricRecord(buf: Buffer, out: StreamDecode): void {
  const r = new ProtoReader(buf);
  try {
    while (!r.done) {
      const msg = r.message();
      readRequest(msg, out);
    }
  } catch (err) {
    noteError(out, err instanceof ProtoError ? `invalid OpenTelemetry metric stream record: ${err.message}` : 'invalid OpenTelemetry metric stream record');
  }
}
