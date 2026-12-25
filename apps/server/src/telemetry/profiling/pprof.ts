// pprof (profile.proto) decoding into Opsvorn's upload shape, and encoding for downloads.
// https://github.com/google/pprof/blob/main/proto/profile.proto
import { gzipSync } from 'node:zlib';
import { HttpError } from '../../lib/util';
import { decimalIdToHex, normalizeSpanId } from '../intake/common';
import { ProtoError, ProtoReader, WireType } from '../intake/protobuf';
import { type DecodedProfile, type DecodedUpload, type LocalFrame, mapSampleType, type ProfileHint, type SpanSampleGroup, type TypeMapping } from './types';

export const PPROF_LIMITS = {
  samples: 2_000_000,
  locations: 1_000_000,
  functions: 1_000_000,
  strings: 2_000_000,
  /** Distinct stacks kept per upload; the smallest are folded into one "[truncated stacks]" stack. */
  stacks: 20_000,
  /** Frames kept per stack (leaf-most); deeper stacks get a "[truncated]" root frame. */
  depth: 256,
  /** Distinct (span, local root span, endpoint) groups kept per upload for code hotspots. */
  spanGroups: 4_000,
};

export class ProfileLimitError extends HttpError {
  constructor(message: string) {
    super(413, message);
  }
}

interface ValueType {
  type: number;
  unit: number;
}

interface PLabel {
  key: number;
  str: number;
  num: bigint;
}

interface PSample {
  locs: number[];
  values: number[];
  labels: PLabel[] | null;
}

interface PLine {
  functionId: number;
  line: number;
}

interface PLocation {
  mappingId: number;
  address: number;
  lines: PLine[];
}

interface PFunction {
  name: number;
  systemName: number;
  filename: number;
  startLine: number;
}

/** A decoded profile.proto message (string indices still unresolved where noted). */
export interface Pprof {
  sampleTypes: Array<{ type: string; unit: string }>;
  samples: PSample[];
  locations: Map<number, PLocation>;
  functions: Map<number, PFunction>;
  mappings: Map<number, { filename: number }>;
  strings: string[];
  dropFrames: string;
  keepFrames: string;
  timeNanos: number;
  durationNanos: number;
  periodType: { type: string; unit: string } | null;
  period: number;
  comments: string[];
  defaultSampleType: string;
}

/** Packed (or single) varints; values above 2^49 take an exact BigInt path. */
function readVarints(r: ProtoReader, wire: number, out: number[], signed: boolean): void {
  if (wire === WireType.VARINT) {
    out.push(signed ? r.int64() : r.uint64());
    return;
  }
  r.expect(wire, WireType.LEN);
  const sub = r.message();
  const buf = sub.buf;
  let pos = sub.pos;
  const end = sub.end;
  while (pos < end) {
    const start = pos;
    let b = buf[pos++]!;
    if (b < 0x80) {
      out.push(b);
      continue;
    }
    let result = b & 0x7f;
    let mul = 0x80;
    let n = 1;
    for (;;) {
      if (pos >= end) throw new ProtoError('truncated varint');
      b = buf[pos++]!;
      if (++n > 10) throw new ProtoError('varint longer than 10 bytes');
      result += (b & 0x7f) * mul;
      if (b < 0x80) break;
      mul *= 0x80;
    }
    if (n >= 8) {
      let big = 0n;
      let shift = 0n;
      for (let p = start; p < pos; p++) {
        big |= BigInt(buf[p]! & 0x7f) << shift;
        shift += 7n;
      }
      result = Number(signed ? BigInt.asIntN(64, big) : BigInt.asUintN(64, big));
    }
    out.push(result);
  }
}

function decodeValueType(r: ProtoReader): ValueType {
  const v: ValueType = { type: 0, unit: 0 };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === WireType.VARINT) v.type = r.int64();
    else if (f === 2 && w === WireType.VARINT) v.unit = r.int64();
    else r.skip(w, f);
  }
  return v;
}

function decodeLabel(r: ProtoReader): PLabel {
  const l: PLabel = { key: 0, str: 0, num: 0n };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === WireType.VARINT) l.key = r.int64();
    else if (f === 2 && w === WireType.VARINT) l.str = r.int64();
    else if (f === 3 && w === WireType.VARINT) l.num = r.int64Big();
    else r.skip(w, f);
  }
  return l;
}

function decodeSample(r: ProtoReader): PSample {
  const s: PSample = { locs: [], values: [], labels: null };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) readVarints(r, w, s.locs, false);
    else if (f === 2) readVarints(r, w, s.values, true);
    else if (f === 3 && w === WireType.LEN) (s.labels ??= []).push(decodeLabel(r.message()));
    else r.skip(w, f);
  }
  return s;
}

function decodeLine(r: ProtoReader): PLine {
  const l: PLine = { functionId: 0, line: 0 };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === WireType.VARINT) l.functionId = r.uint64();
    else if (f === 2 && w === WireType.VARINT) l.line = r.int64();
    else r.skip(w, f);
  }
  return l;
}

function decodeLocation(r: ProtoReader): [number, PLocation] {
  let id = 0;
  const loc: PLocation = { mappingId: 0, address: 0, lines: [] };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === WireType.VARINT) id = r.uint64();
    else if (f === 2 && w === WireType.VARINT) loc.mappingId = r.uint64();
    else if (f === 3 && w === WireType.VARINT) loc.address = r.uint64();
    else if (f === 4 && w === WireType.LEN) loc.lines.push(decodeLine(r.message()));
    else r.skip(w, f);
  }
  return [id, loc];
}

function decodeFunction(r: ProtoReader): [number, PFunction] {
  let id = 0;
  const fn: PFunction = { name: 0, systemName: 0, filename: 0, startLine: 0 };
  while (!r.done) {
    const [f, w] = r.tag();
    if (w !== WireType.VARINT) r.skip(w, f);
    else if (f === 1) id = r.uint64();
    else if (f === 2) fn.name = r.int64();
    else if (f === 3) fn.systemName = r.int64();
    else if (f === 4) fn.filename = r.int64();
    else if (f === 5) fn.startLine = r.int64();
    else r.skip(w, f);
  }
  return [id, fn];
}

function decodeMapping(r: ProtoReader): [number, { filename: number }] {
  let id = 0;
  let filename = 0;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === WireType.VARINT) id = r.uint64();
    else if (f === 5 && w === WireType.VARINT) filename = r.int64();
    else r.skip(w, f);
  }
  return [id, { filename }];
}

/** True for gzip data (pprof files are usually gzipped). */
export const isGzip = (buf: Uint8Array) => buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
export const isZstd = (buf: Uint8Array) => buf.length > 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd;
export const isLz4 = (buf: Uint8Array) => buf.length > 4 && buf[0] === 0x04 && buf[1] === 0x22 && buf[2] === 0x4d && buf[3] === 0x18;

/** Decodes a raw (already decompressed) profile.proto message. */
export function decodePprof(buf: Uint8Array): Pprof {
  if (!buf.length) throw new ProtoError('empty pprof');
  if (isZstd(buf)) throw new HttpError(415, 'zstd-compressed pprof is not supported; send gzip or uncompressed pprof');
  if (isLz4(buf)) throw new HttpError(415, 'lz4-compressed pprof is not supported; send gzip or uncompressed pprof');
  const r = new ProtoReader(buf);
  const sampleTypes: ValueType[] = [];
  const samples: PSample[] = [];
  const locations = new Map<number, PLocation>();
  const functions = new Map<number, PFunction>();
  const mappings = new Map<number, { filename: number }>();
  const strings: string[] = [];
  const comments: number[] = [];
  let dropFrames = 0;
  let keepFrames = 0;
  let timeNanos = 0;
  let durationNanos = 0;
  let periodType: ValueType | null = null;
  let period = 0;
  let defaultSampleType = 0;
  while (!r.done) {
    const [f, w] = r.tag();
    switch (f) {
      case 1:
        r.expect(w, WireType.LEN);
        sampleTypes.push(decodeValueType(r.message()));
        break;
      case 2:
        r.expect(w, WireType.LEN);
        if (samples.length >= PPROF_LIMITS.samples) throw new ProfileLimitError(`pprof has more than ${PPROF_LIMITS.samples} samples`);
        samples.push(decodeSample(r.message()));
        break;
      case 3: {
        r.expect(w, WireType.LEN);
        const [id, m] = decodeMapping(r.message());
        mappings.set(id, m);
        break;
      }
      case 4: {
        r.expect(w, WireType.LEN);
        if (locations.size >= PPROF_LIMITS.locations) throw new ProfileLimitError(`pprof has more than ${PPROF_LIMITS.locations} locations`);
        const [id, loc] = decodeLocation(r.message());
        locations.set(id, loc);
        break;
      }
      case 5: {
        r.expect(w, WireType.LEN);
        if (functions.size >= PPROF_LIMITS.functions) throw new ProfileLimitError(`pprof has more than ${PPROF_LIMITS.functions} functions`);
        const [id, fn] = decodeFunction(r.message());
        functions.set(id, fn);
        break;
      }
      case 6:
        r.expect(w, WireType.LEN);
        if (strings.length >= PPROF_LIMITS.strings) throw new ProfileLimitError(`pprof has more than ${PPROF_LIMITS.strings} strings`);
        strings.push(r.string());
        break;
      case 7:
        r.expect(w, WireType.VARINT);
        dropFrames = r.int64();
        break;
      case 8:
        r.expect(w, WireType.VARINT);
        keepFrames = r.int64();
        break;
      case 9:
        r.expect(w, WireType.VARINT);
        timeNanos = r.int64();
        break;
      case 10:
        r.expect(w, WireType.VARINT);
        durationNanos = r.int64();
        break;
      case 11:
        r.expect(w, WireType.LEN);
        periodType = decodeValueType(r.message());
        break;
      case 12:
        r.expect(w, WireType.VARINT);
        period = r.int64();
        break;
      case 13:
        readVarints(r, w, comments, true);
        break;
      case 14:
        r.expect(w, WireType.VARINT);
        defaultSampleType = r.int64();
        break;
      default:
        r.skip(w, f);
    }
  }
  if (!sampleTypes.length) throw new ProtoError('pprof has no sample_type (is this a profile.proto message?)');
  if (strings.length && strings[0] !== '') throw new ProtoError('pprof string_table[0] must be the empty string');
  const str = (i: number) => {
    if (i < 0 || i >= strings.length) throw new ProtoError(`string index ${i} out of range (string table has ${strings.length} entries)`);
    return strings[i]!;
  };
  return {
    sampleTypes: sampleTypes.map((t) => ({ type: str(t.type), unit: str(t.unit) })),
    samples,
    locations,
    functions,
    mappings,
    strings,
    dropFrames: dropFrames ? str(dropFrames) : '',
    keepFrames: keepFrames ? str(keepFrames) : '',
    timeNanos,
    durationNanos,
    periodType: periodType ? { type: str(periodType.type), unit: str(periodType.unit) } : null,
    period,
    comments: comments.map(str),
    defaultSampleType: defaultSampleType ? str(defaultSampleType) : '',
  };
}

type LabelRole = 'span' | 'root' | 'endpoint' | 'pyroSpan' | 'pyroName';

const LABEL_ROLES: Record<string, LabelRole> = {
  'span id': 'span',
  'local root span id': 'root',
  'trace endpoint': 'endpoint',
  'trace resource': 'endpoint',
  span_id: 'pyroSpan',
  span_name: 'pyroName',
};

function spanIdFrom(label: PLabel, strings: string[], decimalFirst: boolean): string {
  if (label.str) {
    const raw = strings[label.str] ?? '';
    const id = decimalFirst ? (decimalIdToHex(raw, 16) ?? normalizeSpanId(raw)) : (normalizeSpanId(raw) ?? decimalIdToHex(raw, 16));
    return id ?? '';
  }
  if (label.num) return BigInt.asUintN(64, label.num).toString(16).padStart(16, '0');
  return '';
}

/** Full-match regexp for pprof drop_frames / keep_frames (RE2 syntax is mostly JS-compatible). */
function fullMatch(pattern: string): RegExp | null {
  if (!pattern) return null;
  try {
    return new RegExp(`^(?:${pattern})$`);
  } catch {
    return null;
  }
}

export interface PprofConvertOptions {
  /** Go block/mutex profiles share sample type names; the upload's file name tells them apart. */
  hint?: ProfileHint;
  /** Only keep these sample types (Pyroscope sample_type_config); names as in the pprof. */
  onlyTypes?: Set<string>;
  /** Overrides the stored type for a pprof sample type name (Pyroscope display names). */
  typeOverrides?: Map<string, TypeMapping>;
}

const TRUNCATED = '[truncated]';
const TRUNCATED_STACKS = '[truncated stacks]';

/** Converts a decoded pprof into stacks, per-type values and span sample groups. */
export function pprofToUpload(p: Pprof, opts: PprofConvertOptions = {}): DecodedUpload {
  const names = p.sampleTypes.map((t) => t.type);
  const warnings: string[] = [];
  const skippedTypes: string[] = [];
  // which sample type indices become which profile
  const selected: Array<{ idx: number; map: TypeMapping }> = [];
  const seen = new Set<string>();
  p.sampleTypes.forEach((st, idx) => {
    if (opts.onlyTypes && !opts.onlyTypes.has(st.type)) {
      skippedTypes.push(`${st.type}/${st.unit}`);
      return;
    }
    const map = opts.typeOverrides?.get(st.type) ?? mapSampleType(st.type, st.unit, { names, periodType: p.periodType, period: p.period, hint: opts.hint });
    if (!map || seen.has(map.type)) {
      skippedTypes.push(`${st.type}/${st.unit}`);
      return;
    }
    seen.add(map.type);
    selected.push({ idx, map });
  });

  const strings = p.strings;
  const str = (i: number) => strings[i] ?? '';
  const frames: LocalFrame[] = [];
  const frameIndex = new Map<string, number>();
  const frameOf = (name: string, file: string, line: number) => {
    const key = `${name}\u0000${file}\u0000${line}`;
    let i = frameIndex.get(key);
    if (i === undefined) {
      i = frames.length;
      frames.push({ name, file, line });
      frameIndex.set(key, i);
    }
    return i;
  };

  // leaf-first frame indices per location (inlined frames: line[0] is the innermost)
  const locFrames = new Map<number, number[]>();
  const framesOfLocation = (id: number): number[] => {
    let out = locFrames.get(id);
    if (out) return out;
    out = [];
    const loc = p.locations.get(id);
    if (!loc) out.push(frameOf(`[unknown location ${id}]`, '', 0));
    else if (loc.lines.length) {
      for (const line of loc.lines) {
        const fn = p.functions.get(line.functionId);
        const name = fn ? str(fn.name) || str(fn.systemName) || '[unknown]' : `[unknown function ${line.functionId}]`;
        out.push(frameOf(name, fn ? str(fn.filename) : '', fn && fn.startLine > 0 ? fn.startLine : 0));
      }
    } else {
      // Unsymbolized: one frame per binary keeps cardinality bounded.
      const file = str(p.mappings.get(loc.mappingId)?.filename ?? 0);
      const base = file.split('/').pop() || 'unknown';
      out.push(frameOf(`[${base}]`, file, 0));
    }
    locFrames.set(id, out);
    return out;
  };

  const drop = fullMatch(p.dropFrames);
  const keep = fullMatch(p.keepFrames);
  const dropped = (frame: number) => {
    const name = frames[frame]!.name;
    return Boolean(drop && drop.test(name) && !(keep && keep.test(name)));
  };

  const stacks: number[][] = [];
  const byFrames = new Map<string, number>();
  const byLocs = new Map<string, number>();
  const profiles: DecodedProfile[] = selected.map(({ map }) => ({ type: map.type, unit: map.unit, period: p.period, values: [], samples: 0 }));
  let deepStacks = 0;

  const stackFor = (locs: number[]): number => {
    const locKey = locs.join(',');
    let idx = byLocs.get(locKey);
    if (idx !== undefined) return idx;
    // leaf-first
    let leafFirst: number[] = [];
    for (const id of locs) {
      for (const f of framesOfLocation(id)) {
        // collapse consecutive identical frames from unsymbolized code in the same binary
        if (leafFirst.length && leafFirst[leafFirst.length - 1] === f && frames[f]!.name.startsWith('[')) continue;
        leafFirst.push(f);
      }
    }
    if (drop) {
      let user = false;
      for (let i = leafFirst.length - 1; i >= 0; i--) {
        if (!dropped(leafFirst[i]!)) {
          user = true;
          continue;
        }
        if (user) {
          leafFirst = leafFirst.slice(i + 1);
          break;
        }
      }
    }
    let path = leafFirst.reverse();
    if (path.length > PPROF_LIMITS.depth) {
      deepStacks++;
      path = [frameOf(TRUNCATED, '', 0), ...path.slice(path.length - PPROF_LIMITS.depth + 1)];
    }
    const key = path.join(',');
    idx = byFrames.get(key);
    if (idx === undefined) {
      idx = stacks.length;
      stacks.push(path);
      byFrames.set(key, idx);
      for (const prof of profiles) prof.values.push(0);
    }
    byLocs.set(locKey, idx);
    return idx;
  };

  // span label roles by string index
  const roles = new Map<number, LabelRole>();
  strings.forEach((s, i) => {
    const role = LABEL_ROLES[s];
    if (role) roles.set(i, role);
  });
  const groups = new Map<string, SpanSampleGroup>();
  let droppedGroups = 0;

  for (const sample of p.samples) {
    if (!sample.locs.length) continue;
    let any = false;
    for (const { idx } of selected) {
      if (sample.values[idx]) {
        any = true;
        break;
      }
    }
    if (!any) continue;
    const stack = stackFor(sample.locs);
    for (let t = 0; t < selected.length; t++) {
      const raw = sample.values[selected[t]!.idx];
      if (!raw) continue;
      profiles[t]!.values[stack] += raw * selected[t]!.map.scale;
      profiles[t]!.samples++;
    }
    if (!sample.labels || !roles.size) continue;
    let spanId = '';
    let rootSpanId = '';
    let endpoint = '';
    for (const label of sample.labels) {
      const role = roles.get(label.key);
      if (!role) continue;
      if (role === 'span') spanId = spanIdFrom(label, strings, true);
      else if (role === 'root') rootSpanId = spanIdFrom(label, strings, true);
      else if (role === 'pyroSpan') rootSpanId = rootSpanId || spanIdFrom(label, strings, false);
      else if (role === 'endpoint' || role === 'pyroName') endpoint = endpoint || str(label.str).slice(0, 200);
    }
    if (!spanId && !rootSpanId && !endpoint) continue;
    const key = `${spanId}|${rootSpanId}|${endpoint}`;
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= PPROF_LIMITS.spanGroups) {
        droppedGroups++;
        continue;
      }
      group = { spanId, rootSpanId, endpoint, values: profiles.map(() => new Map()) };
      groups.set(key, group);
    }
    for (let t = 0; t < selected.length; t++) {
      const raw = sample.values[selected[t]!.idx];
      if (!raw) continue;
      const m = group.values[t]!;
      m.set(stack, (m.get(stack) ?? 0) + raw * selected[t]!.map.scale);
    }
  }

  if (deepStacks) warnings.push(`${deepStacks} stacks deeper than ${PPROF_LIMITS.depth} frames were truncated`);
  if (droppedGroups) warnings.push(`span attribution dropped for samples beyond ${PPROF_LIMITS.spanGroups} span groups`);
  // Multi-type payloads (dd-trace-py sends a dozen types) often carry types whose profiler is
  // disabled: drop the empty ones, but keep one profile so idle services still show up.
  let keepIdx = profiles.map((_, i) => i);
  if (profiles.length > 1) {
    keepIdx = keepIdx.filter((i) => profiles[i]!.samples > 0);
    if (!keepIdx.length) keepIdx = [0];
  }
  const spanGroups = [...groups.values()];
  if (keepIdx.length !== profiles.length) {
    for (const i of profiles.keys()) if (!keepIdx.includes(i)) skippedTypes.push(`${profiles[i]!.type} (no samples)`);
    for (const g of spanGroups) g.values = keepIdx.map((i) => g.values[i]!);
  }
  const upload: DecodedUpload = {
    frames,
    stacks,
    profiles: keepIdx.map((i) => profiles[i]!),
    spanGroups,
    startMs: p.timeNanos > 0 ? Math.round(p.timeNanos / 1e6) : null,
    durationMs: p.durationNanos > 0 ? p.durationNanos / 1e6 : null,
    skippedTypes,
    warnings,
  };
  capStacks(upload, PPROF_LIMITS.stacks);
  return upload;
}

/** Folds the least significant stacks into one "[truncated stacks]" stack when there are too many. */
export function capStacks(upload: DecodedUpload, max: number): void {
  const n = upload.stacks.length;
  if (n <= max) return;
  const totals = upload.profiles.map((p) => p.values.reduce((a, b) => a + Math.abs(b), 0) || 1);
  const weight = new Float64Array(n);
  for (let s = 0; s < n; s++) {
    let w = 0;
    upload.profiles.forEach((p, t) => {
      w = Math.max(w, Math.abs(p.values[s]!) / totals[t]!);
    });
    weight[s] = w;
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => weight[b]! - weight[a]!);
  const kept = order.slice(0, max - 1).sort((a, b) => a - b);
  const remap = new Int32Array(n).fill(-1);
  kept.forEach((old, i) => {
    remap[old] = i;
  });
  let foldFrame = upload.frames.findIndex((f) => f.name === TRUNCATED_STACKS);
  if (foldFrame < 0) {
    foldFrame = upload.frames.length;
    upload.frames.push({ name: TRUNCATED_STACKS, file: '', line: 0 });
  }
  const fold = kept.length;
  upload.stacks = [...kept.map((old) => upload.stacks[old]!), [foldFrame]];
  for (const p of upload.profiles) {
    const values = new Array<number>(fold + 1).fill(0);
    for (let s = 0; s < n; s++) {
      const v = p.values[s]!;
      if (!v) continue;
      const to = remap[s]!;
      values[to < 0 ? fold : to] += v;
    }
    p.values = values;
  }
  for (const g of upload.spanGroups) {
    g.values = g.values.map((m) => {
      const out = new Map<number, number>();
      for (const [s, v] of m) {
        const to = remap[s]! < 0 ? fold : remap[s]!;
        out.set(to, (out.get(to) ?? 0) + v);
      }
      return out;
    });
  }
  upload.warnings.push(`${n - max + 1} of ${n} stacks were folded into "${TRUNCATED_STACKS}" (limit ${max})`);
}

// ---------------------------------------------------------------- encoding (downloads)

/** Minimal growable protobuf writer for pprof encoding (numbers up to 2^53). */
class PbWriter {
  buf: Uint8Array;
  pos = 0;

  constructor(size = 64) {
    this.buf = new Uint8Array(size);
  }

  private ensure(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  varint(v: number) {
    this.ensure(10);
    if (v < 0) {
      // two's complement, ten bytes
      let big = BigInt.asUintN(64, BigInt(Math.trunc(v)));
      for (let i = 0; i < 9; i++) {
        this.buf[this.pos++] = Number(big & 0x7fn) | 0x80;
        big >>= 7n;
      }
      this.buf[this.pos++] = Number(big);
      return;
    }
    while (v >= 0x80) {
      this.buf[this.pos++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.pos++] = v;
  }

  tag(field: number, wire: number) {
    this.varint(field * 8 + wire);
  }

  uintField(field: number, v: number) {
    if (!v) return;
    this.tag(field, WireType.VARINT);
    this.varint(v);
  }

  bytesField(field: number, data: Uint8Array) {
    this.tag(field, WireType.LEN);
    this.varint(data.length);
    this.ensure(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
  }

  stringField(field: number, s: string) {
    this.bytesField(field, Buffer.from(s, 'utf8'));
  }

  packedField(field: number, values: number[]) {
    if (!values.length) return;
    const sub = new PbWriter();
    for (const v of values) sub.varint(v);
    this.bytesField(field, sub.finish());
  }

  messageField(field: number, build: (w: PbWriter) => void) {
    const sub = new PbWriter();
    build(sub);
    this.bytesField(field, sub.finish());
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

export interface PprofExport {
  sampleTypes: Array<{ type: string; unit: string }>;
  /** Root→leaf frames, one value per sample type and optional pprof labels (numbers as num labels). */
  samples: Array<{ frames: LocalFrame[]; values: number[]; labels?: Record<string, string | number> }>;
  startMs: number;
  durationMs: number;
  period?: { type: string; unit: string; value: number } | null;
  comments?: string[];
}

/** Encodes a gzipped profile.proto (one location and function per distinct frame). */
export function encodePprof(input: PprofExport): Buffer {
  const strings: string[] = [''];
  const stringIdx = new Map<string, number>([['', 0]]);
  const s = (v: string) => {
    let i = stringIdx.get(v);
    if (i === undefined) {
      i = strings.length;
      strings.push(v);
      stringIdx.set(v, i);
    }
    return i;
  };
  const fnIds = new Map<string, number>();
  const fns: LocalFrame[] = [];
  const fnOf = (f: LocalFrame) => {
    const key = `${f.name}\u0000${f.file}\u0000${f.line}`;
    let id = fnIds.get(key);
    if (id === undefined) {
      id = fns.length + 1;
      fns.push(f);
      fnIds.set(key, id);
    }
    return id;
  };
  const w = new PbWriter(1 << 16);
  for (const st of input.sampleTypes) {
    w.messageField(1, (m) => {
      m.uintField(1, s(st.type));
      m.uintField(2, s(st.unit));
    });
  }
  for (const sample of input.samples) {
    const locs: number[] = [];
    for (let i = sample.frames.length - 1; i >= 0; i--) locs.push(fnOf(sample.frames[i]!));
    w.messageField(2, (m) => {
      m.packedField(1, locs);
      m.packedField(2, sample.values.map((v) => Math.round(v)));
      for (const [key, value] of Object.entries(sample.labels ?? {})) {
        m.messageField(3, (l) => {
          l.uintField(1, s(key));
          if (typeof value === 'number') l.uintField(3, Math.round(value));
          else l.uintField(2, s(value));
        });
      }
    });
  }
  fns.forEach((f, i) => {
    const id = i + 1;
    w.messageField(4, (m) => {
      m.uintField(1, id);
      m.messageField(4, (l) => {
        l.uintField(1, id);
        l.uintField(2, f.line);
      });
    });
  });
  fns.forEach((f, i) => {
    const name = s(f.name);
    const file = s(f.file);
    w.messageField(5, (m) => {
      m.uintField(1, i + 1);
      m.uintField(2, name);
      m.uintField(3, name);
      m.uintField(4, file);
      m.uintField(5, f.line);
    });
  });
  const period = input.period ?? null;
  const periodType = period ? [s(period.type), s(period.unit)] : null;
  const comments = (input.comments ?? []).map(s);
  for (const str of strings) w.stringField(6, str);
  w.uintField(9, Math.round(input.startMs * 1e6));
  w.uintField(10, Math.round(input.durationMs * 1e6));
  if (period && periodType) {
    w.messageField(11, (m) => {
      m.uintField(1, periodType[0]!);
      m.uintField(2, periodType[1]!);
    });
    w.uintField(12, Math.round(period.value));
  }
  if (comments.length) w.packedField(13, comments);
  return gzipSync(w.finish());
}
