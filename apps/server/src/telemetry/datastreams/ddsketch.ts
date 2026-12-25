/**
 * Datadog DDSketch protobuf (github.com/DataDog/sketches-go/ddsketch/pb/ddsketch.proto), as sent by
 * tracers in Data Streams pipeline stats. Decoding re-buckets the bins into an Opsvorn sketch.
 *
 *   DDSketch     { IndexMapping mapping = 1; Store positiveValues = 2; Store negativeValues = 3; double zeroCount = 4; }
 *   IndexMapping { double gamma = 1; double indexOffset = 2; Interpolation interpolation = 3; }
 *   Store        { map<sint32, double> binCounts = 1; repeated double contiguousBinCounts = 2 [packed]; sint32 contiguousBinIndexOffset = 3; }
 *
 * Go, Java and .NET map a value v to floor(log_γ v) + offset; Python and JavaScript to ceil(log_γ v) + offset.
 */
import { ProtoReader, WireType } from '../intake/protobuf';
import { sketchAddValue, type Sketch } from './sketch';

export type DdIndexing = 'floor' | 'ceil';

const CEIL_LANGS = new Set(['python', 'javascript', 'nodejs', 'node', 'js']);

export function ddIndexingFor(lang: string | null | undefined): DdIndexing {
  return CEIL_LANGS.has(String(lang ?? '').toLowerCase()) ? 'ceil' : 'floor';
}

interface DecodedStore {
  bins: Map<number, number>;
}

function readStore(r: ProtoReader, out: DecodedStore): void {
  const contiguous: number[] = [];
  let contiguousOffset = 0;
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) {
      const entry = r.message();
      let key = 0;
      let value = 0;
      while (!entry.done) {
        const [f, w] = entry.tag();
        if (f === 1 && w === WireType.VARINT) key = entry.sint32();
        else if (f === 2 && w === WireType.I64) value = entry.double();
        else entry.skip(w, f);
      }
      out.bins.set(key, (out.bins.get(key) ?? 0) + value);
    } else if (field === 2) r.packedDouble(wire, contiguous);
    else if (field === 3 && wire === WireType.VARINT) contiguousOffset = r.sint32();
    else r.skip(wire, field);
  }
  contiguous.forEach((count, i) => {
    if (count) out.bins.set(contiguousOffset + i, (out.bins.get(contiguousOffset + i) ?? 0) + count);
  });
}

/** Lower bound of 2^y as approximated by the linearly interpolated mapping (2^⌊y⌋ · (1 + frac y)). */
function linearInverseLog2(y: number): number {
  const e = Math.floor(y);
  return Math.pow(2, e) * (1 + (y - e));
}

/**
 * Decodes a serialized DDSketch and adds its weight to `into`, multiplying values by `scale`
 * (1000 turns tracer seconds into milliseconds). Negative values count as zeros. Returns the count added.
 */
export function decodeDdSketch(bytes: Uint8Array, into: Sketch, opts: { scale?: number; indexing?: DdIndexing } = {}): number {
  const scale = opts.scale ?? 1;
  const indexing = opts.indexing ?? 'floor';
  const r = new ProtoReader(bytes);
  let gamma = 1.02;
  let offset = 0;
  let interpolation = 0;
  const positive: DecodedStore = { bins: new Map() };
  const negative: DecodedStore = { bins: new Map() };
  let zeros = 0;
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) {
      const m = r.message();
      while (!m.done) {
        const [f, w] = m.tag();
        if (f === 1 && w === WireType.I64) gamma = m.double();
        else if (f === 2 && w === WireType.I64) offset = m.double();
        else if (f === 3 && w === WireType.VARINT) interpolation = m.uint32();
        else m.skip(w, f);
      }
    } else if (field === 2 && wire === WireType.LEN) readStore(r.message(), positive);
    else if (field === 3 && wire === WireType.LEN) readStore(r.message(), negative);
    else if (field === 4 && wire === WireType.I64) zeros += r.double();
    else r.skip(wire, field);
  }
  if (!(gamma > 1) || !Number.isFinite(gamma)) throw new Error(`invalid DDSketch gamma ${gamma}`);
  const log2Gamma = Math.log2(gamma);
  const relAcc = (gamma - 1) / (gamma + 1);
  let added = 0;
  for (const [index, count] of positive.bins) {
    if (!(count > 0)) continue;
    let value: number;
    if (interpolation === 1) value = linearInverseLog2((index - offset) * log2Gamma) * (1 + relAcc);
    else if (indexing === 'ceil') value = (Math.pow(gamma, index - offset) * 2) / (1 + gamma);
    else value = (Math.pow(gamma, index - offset) * 2 * gamma) / (1 + gamma);
    sketchAddValue(into, value * scale, count);
    added += count;
  }
  for (const count of negative.bins.values()) zeros += count > 0 ? count : 0;
  if (zeros > 0) {
    sketchAddValue(into, 0, zeros);
    added += zeros;
  }
  return added;
}

// ------------------------------------------------------------------------------------------ encoder

class Writer {
  private parts: number[] = [];

  varint(n: number): this {
    let v = n >>> 0;
    let hi = Math.floor(n / 4294967296);
    while (hi > 0 || v > 0x7f) {
      this.parts.push((v & 0x7f) | 0x80);
      v = ((v >>> 7) | ((hi & 0x7f) << 25)) >>> 0;
      hi = Math.floor(hi / 128);
    }
    this.parts.push(v);
    return this;
  }

  tag(field: number, wire: number): this {
    return this.varint(field * 8 + wire);
  }

  sint32(field: number, n: number): this {
    return this.tag(field, WireType.VARINT).varint(((n << 1) ^ (n >> 31)) >>> 0);
  }

  double(field: number, v: number): this {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v, 0);
    this.tag(field, WireType.I64);
    for (const x of b) this.parts.push(x);
    return this;
  }

  bytes(field: number, data: Uint8Array): this {
    this.tag(field, WireType.LEN).varint(data.length);
    for (const x of data) this.parts.push(x);
    return this;
  }

  finish(): Buffer {
    return Buffer.from(this.parts);
  }
}

/**
 * Encodes values the way a tracer would (relative accuracy 1%, logarithmic mapping, contiguous store).
 * Used by tests and the demo to produce Datadog-compatible pipeline stats.
 */
export function encodeDdSketch(values: number[], opts: { indexing?: DdIndexing; relativeAccuracy?: number; sparse?: boolean } = {}): Buffer {
  const acc = opts.relativeAccuracy ?? 0.01;
  const gamma = (1 + acc) / (1 - acc);
  const indexing = opts.indexing ?? 'floor';
  const logGamma = Math.log(gamma);
  const bins = new Map<number, number>();
  let zeros = 0;
  for (const v of values) {
    if (!(v > 1e-9)) {
      zeros++;
      continue;
    }
    const raw = Math.log(v) / logGamma;
    const index = indexing === 'ceil' ? Math.ceil(raw) : Math.floor(raw);
    bins.set(index, (bins.get(index) ?? 0) + 1);
  }
  const mapping = new Writer().double(1, gamma).double(2, 0).finish();
  const store = new Writer();
  if (bins.size) {
    if (opts.sparse) {
      for (const [k, c] of [...bins].sort((a, b) => a[0] - b[0])) store.bytes(1, new Writer().sint32(1, k).double(2, c).finish());
    } else {
      const keys = [...bins.keys()];
      const lo = Math.min(...keys);
      const hi = Math.max(...keys);
      const counts: number[] = [];
      for (let k = lo; k <= hi; k++) counts.push(bins.get(k) ?? 0);
      const b = Buffer.alloc(counts.length * 8);
      counts.forEach((c, i) => b.writeDoubleLE(c, i * 8));
      store.bytes(2, b);
      store.sint32(3, lo);
    }
  }
  const w = new Writer().bytes(1, mapping).bytes(2, store.finish());
  if (zeros) w.double(4, zeros);
  return w.finish();
}
