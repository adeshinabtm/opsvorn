// Prometheus remote write 1.0 (POST /api/v1/prom/write): a snappy-compressed protobuf WriteRequest.
//
// Every series is converted on its own, because a sender shards series across requests (the parts
// of one classic histogram may arrive in different requests): counters and the _bucket/_count/_sum
// series of classic histograms and summaries become delta counts (cumulative → delta per series),
// everything else is a gauge, and native histograms (one series holding every bucket) become
// distributions. Senders transmit metric metadata periodically, usually in separate requests, so it
// is remembered per metric family; without metadata, names ending in _total/_count/_sum/_bucket are
// treated as counters.
import type { Ctx } from '../../engine/context';
import type { MetricSample } from '../types';
import { clip } from './common';
import { type CumulativeTracker, type HistSnapshot, summarizeHistogram } from './cumulative';
import type { Converted } from './otlp-convert';
import { familyOf, type PromFamily, type PromType } from './promtext';
import { ProtoError, ProtoReader, WireType } from './protobuf';

const { VARINT, I64, LEN } = WireType;
const MAX_ERRORS = 5;
const MAX_FAMILIES = 50_000;

export interface NativeHistogram {
  count: number;
  sum: number;
  schema: number;
  zeroCount: number;
  negativeSpans: Array<[number, number]>;
  negative: number[];
  positiveSpans: Array<[number, number]>;
  positive: number[];
  /** Integer histograms carry bucket deltas, float histograms absolute counts. */
  isFloat: boolean;
  /** 3 = gauge histogram (no counter semantics). */
  resetHint: number;
  timestampMs: number;
  /** Bucket bounds of custom-bucket histograms (schema -53). */
  customValues: number[];
}

export interface RemoteSeries {
  labels: Record<string, string>;
  samples: Array<{ value: number; timestampMs: number }>;
  histograms: NativeHistogram[];
}

export interface WriteRequest {
  series: RemoteSeries[];
  metadata: PromFamily[];
}

// ---------------------------------------------------------------- decoding

const METADATA_TYPES: PromType[] = ['unknown', 'counter', 'gauge', 'histogram', 'gaugehistogram', 'summary', 'info', 'stateset'];

/** Repeated sint64 (zigzag) values, packed or not. */
function packedSint64(r: ProtoReader, wire: number, out: number[]): void {
  const zigzag = (n: number) => (n % 2 === 0 ? n / 2 : -(n + 1) / 2);
  if (wire === VARINT) {
    out.push(zigzag(r.uint64()));
    return;
  }
  r.expect(wire, LEN);
  const sub = r.message();
  while (!sub.done) out.push(zigzag(sub.uint64()));
}

function decodeBucketSpan(r: ProtoReader): [number, number] {
  let offset = 0;
  let length = 0;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === VARINT) offset = r.sint32();
    else if (f === 2 && w === VARINT) length = r.uint32();
    else r.skip(w, f);
  }
  return [offset, length];
}

function decodeHistogram(r: ProtoReader): NativeHistogram {
  const h: NativeHistogram = {
    count: 0,
    sum: 0,
    schema: 0,
    zeroCount: 0,
    negativeSpans: [],
    negative: [],
    positiveSpans: [],
    positive: [],
    isFloat: false,
    resetHint: 0,
    timestampMs: 0,
    customValues: [],
  };
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        r.expect(w, VARINT);
        h.count = r.uint64();
        break;
      case 2:
        r.expect(w, I64);
        h.count = r.double();
        h.isFloat = true;
        break;
      case 3:
        r.expect(w, I64);
        h.sum = r.double();
        break;
      case 4:
        r.expect(w, VARINT);
        h.schema = r.sint32();
        break;
      case 6:
        r.expect(w, VARINT);
        h.zeroCount = r.uint64();
        break;
      case 7:
        r.expect(w, I64);
        h.zeroCount = r.double();
        h.isFloat = true;
        break;
      case 8:
        r.expect(w, LEN);
        h.negativeSpans.push(decodeBucketSpan(r.message()));
        break;
      case 9:
        packedSint64(r, w, h.negative);
        break;
      case 10:
        r.packedDouble(w, h.negative);
        h.isFloat = true;
        break;
      case 11:
        r.expect(w, LEN);
        h.positiveSpans.push(decodeBucketSpan(r.message()));
        break;
      case 12:
        packedSint64(r, w, h.positive);
        break;
      case 13:
        r.packedDouble(w, h.positive);
        h.isFloat = true;
        break;
      case 14:
        r.expect(w, VARINT);
        h.resetHint = r.uint32();
        break;
      case 15:
        r.expect(w, VARINT);
        h.timestampMs = r.int64();
        break;
      case 16:
        r.packedDouble(w, h.customValues);
        break;
      default:
        r.skip(w, f);
    }
  }
  return h;
}

function decodeSeries(r: ProtoReader): RemoteSeries {
  const s: RemoteSeries = { labels: {}, samples: [], histograms: [] };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) {
      const l = r.message();
      let name = '';
      let value = '';
      while (!l.done) {
        const [lf, lw] = l.tag();
        if (lf === 1 && lw === LEN) name = l.string();
        else if (lf === 2 && lw === LEN) value = l.string();
        else l.skip(lw, lf);
      }
      if (name) s.labels[name] = value;
    } else if (f === 2 && w === LEN) {
      const m = r.message();
      let value = 0;
      let timestampMs = 0;
      while (!m.done) {
        const [mf, mw] = m.tag();
        if (mf === 1 && mw === I64) value = m.double();
        else if (mf === 2 && mw === VARINT) timestampMs = m.int64();
        else m.skip(mw, mf);
      }
      s.samples.push({ value, timestampMs });
    } else if (f === 4 && w === LEN) s.histograms.push(decodeHistogram(r.message()));
    else if (f === 1 || f === 2 || f === 4) throw new ProtoError(`unexpected wire type ${w} for field ${f} of a time series`);
    else r.skip(w, f);
  }
  return s;
}

function decodeMetadata(r: ProtoReader): PromFamily {
  const m: PromFamily = { name: '', type: 'unknown', help: null, unit: null };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === VARINT) m.type = METADATA_TYPES[r.uint32()] ?? 'unknown';
    else if (f === 2 && w === LEN) m.name = r.string();
    else if (f === 4 && w === LEN) m.help = r.string() || null;
    else if (f === 5 && w === LEN) m.unit = r.string() || null;
    else r.skip(w, f);
  }
  return m;
}

/** prometheus.WriteRequest: timeseries = 1, metadata = 3. The body must already be decompressed. */
export function decodeWriteRequest(buf: Buffer): WriteRequest {
  const out: WriteRequest = { series: [], metadata: [] };
  const r = new ProtoReader(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) out.series.push(decodeSeries(r.message()));
    else if (f === 3 && w === LEN) out.metadata.push(decodeMetadata(r.message()));
    else if (f === 1 || f === 3) throw new ProtoError(`unexpected wire type ${w} for field ${f} of a WriteRequest`);
    else r.skip(w, f);
  }
  return out;
}

// ---------------------------------------------------------------- metadata cache

const familyCaches = new WeakMap<Ctx, Map<string, PromFamily>>();

/** Metric families announced by remote-write metadata, per Opsvorn instance (bounded, most recent kept). */
export function remoteWriteFamilies(ctx: Ctx): Map<string, PromFamily> {
  let m = familyCaches.get(ctx);
  if (!m) {
    m = new Map();
    familyCaches.set(ctx, m);
  }
  return m;
}

export function rememberFamilies(cache: Map<string, PromFamily>, metadata: PromFamily[]): void {
  for (const m of metadata) {
    if (!m.name) continue;
    cache.delete(m.name);
    cache.set(m.name, m);
    if (cache.size > MAX_FAMILIES) cache.delete(cache.keys().next().value!);
  }
}

// ---------------------------------------------------------------- conversion

export interface RemoteWriteOptions {
  tracker: CumulativeTracker;
  families: Map<string, PromFamily>;
  now: number;
}

export interface RemoteWriteConverted extends Converted<MetricSample> {
  /** Samples and histograms received (cumulative points may yield no record). */
  points: number;
}

const COUNTER_SUFFIX = /_(total|count|sum|bucket)$/;

const labelsKey = (labels: Record<string, string>) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}\u0001${labels[k]}`)
    .join('\u0002');

/** Whether a series holds a cumulative counter, a gauge, or should be skipped (`_created` timestamps). */
function seriesKind(name: string, families: Map<string, PromFamily>): { kind: 'cumulative' | 'gauge' | 'skip'; family: PromFamily | null } {
  const { family, suffix } = familyOf(name, families);
  const type = family && family.type !== 'unknown' && family.type !== 'untyped' ? family.type : null;
  if (!type) return { kind: COUNTER_SUFFIX.test(name) ? 'cumulative' : 'gauge', family };
  if (suffix === '_created') return { kind: 'skip', family };
  if (type === 'counter') return { kind: 'cumulative', family };
  if (type === 'histogram' && (suffix === '_bucket' || suffix === '_count' || suffix === '_sum')) return { kind: 'cumulative', family };
  if (type === 'summary' && (suffix === '_count' || suffix === '_sum')) return { kind: 'cumulative', family };
  return { kind: 'gauge', family };
}

/** Bucket counts of a native histogram in the cumulative-tracker layout (exponential or custom bounds). */
export function nativeSnapshot(h: NativeHistogram): HistSnapshot | null {
  const custom = h.schema === -53;
  if (!custom && (h.schema < -4 || h.schema > 8)) return null;
  const buckets = new Map<string, number>();
  const walk = (spans: Array<[number, number]>, values: number[], sign: 'p' | 'n') => {
    let idx = 0;
    let k = 0;
    let running = 0;
    for (const [offset, length] of spans) {
      idx += offset;
      for (let j = 0; j < length; j++, idx++, k++) {
        if (k >= values.length) return;
        const c = h.isFloat ? values[k]! : (running += values[k]!);
        if (!(c > 0)) continue;
        // Prometheus bucket i covers (base^(i-1), base^i]; the snapshot layout uses (base^i, base^(i+1)].
        const key = custom ? String(idx) : `${sign}${idx - 1}`;
        buckets.set(key, (buckets.get(key) ?? 0) + c);
      }
    }
  };
  walk(h.positiveSpans, h.positive, 'p');
  if (!custom) {
    walk(h.negativeSpans, h.negative, 'n');
    if (h.zeroCount > 0) buckets.set('z', h.zeroCount);
  }
  return { count: h.count, sum: h.sum, min: NaN, max: NaN, bounds: custom ? h.customValues : null, scale: custom ? 0 : h.schema, buckets };
}

export function convertWriteRequest(req: WriteRequest, o: RemoteWriteOptions): RemoteWriteConverted {
  const out: RemoteWriteConverted = { records: [], invalid: 0, errors: [], points: 0 };
  const note = (msg: string, n = 1) => {
    out.invalid += n;
    if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
  };
  for (const s of req.series) {
    const name = s.labels.__name__ ?? '';
    // NaN samples are staleness markers (the series ended), not data.
    const samples = s.samples.filter((p) => !Number.isNaN(p.value));
    out.points += samples.length + s.histograms.length;
    if (!name) {
      if (samples.length + s.histograms.length) note('time series without a __name__ label', samples.length + s.histograms.length);
      continue;
    }
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.labels)) if (!k.startsWith('__')) tags[k] = v;
    const { kind, family } = seriesKind(name, o.families);
    const meta = { ...(family?.unit ? { unit: family.unit } : {}), ...(family?.help ? { description: clip(family.help, 500) } : {}) };
    const key = `rw|${name}|${labelsKey(tags)}`;
    if (kind !== 'skip') {
      if (samples.length > 1) samples.sort((a, b) => a.timestampMs - b.timestampMs);
      for (const p of samples) {
        const ts = p.timestampMs > 0 ? p.timestampMs : o.now;
        if (!Number.isFinite(p.value)) {
          note(`"${clip(name, 100)}" has an infinite value`);
          continue;
        }
        if (kind === 'gauge') {
          out.records.push({ name, kind: 'gauge', timestamp: ts, value: p.value, tags: { ...tags }, host: null, ...meta });
          continue;
        }
        if (p.value < 0) {
          note(`counter "${clip(name, 100)}" has a negative value`);
          continue;
        }
        const delta = o.tracker.counter(key, p.value, ts);
        if (delta !== null) out.records.push({ name, kind: 'count', timestamp: ts, value: delta, tags: { ...tags }, host: null, ...meta });
      }
    }
    for (const h of s.histograms) {
      const snap = nativeSnapshot(h);
      if (!snap || !Number.isFinite(snap.count) || snap.count < 0) {
        note(`native histogram "${clip(name, 100)}" has an unsupported schema or invalid count`);
        continue;
      }
      const ts = h.timestampMs > 0 ? h.timestampMs : o.now;
      const window = h.resetHint === 3 ? snap : o.tracker.histogram(`${key}|native`, snap, ts);
      const summary = window && summarizeHistogram(window);
      if (summary) out.records.push({ name, kind: 'distribution', timestamp: ts, value: summary.sum / summary.count, summary, tags: { ...tags }, host: null, ...meta });
    }
  }
  return out;
}
