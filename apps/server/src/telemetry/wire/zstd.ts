// zstd decompression (RFC 8878) in plain TypeScript. The Datadog Agent zstd-compresses the trace
// payloads it forwards and the OpenTelemetry Collector can zstd-compress OTLP/gRPC, but Node.js only
// ships a native zstd decoder from 22.15 (production runs Node 20), so the wire intake decodes zstd
// itself where the runtime cannot. Covers raw, RLE and compressed blocks, Huffman and FSE entropy
// coding with every table mode, repeat offsets, concatenated and skippable frames and the XXH64
// content checksum. Dictionaries are rejected as unsupported. Malformed input throws ZstdError and
// the output is capped, so hostile input can neither hang nor exhaust memory.

export type ZstdErrorCode = 'corrupt' | 'too_large' | 'unsupported';

export class ZstdError extends Error {
  readonly code: ZstdErrorCode;
  constructor(message: string, code: ZstdErrorCode = 'corrupt') {
    super(message);
    this.name = 'ZstdError';
    this.code = code;
  }
}

const corrupt = (what: string): ZstdError => new ZstdError(`corrupt zstd data: ${what}`);

export const ZSTD_DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;
const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50;
const BLOCK_MAX = 128 * 1024;
const HUF_MAX_BITS = 11;

// Sequence codes: baseline and number of extra bits (RFC 8878 3.1.1.3.2.1.1).
const LL_BASE = Uint32Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536);
const LL_BITS = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16);
const ML_BASE = Uint32Array.from([...Array.from({ length: 32 }, (_, i) => i + 3), 35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539]);
const ML_BITS = Uint8Array.from([...Array<number>(32).fill(0), 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

// Predefined FSE distributions for literal lengths, offsets and match lengths.
const LL_DEFAULT = [4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1];
const OF_DEFAULT = [1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1];
const ML_DEFAULT = [1, 4, 3, 2, 2, 2, 2, 2, 2, ...Array<number>(37).fill(1), -1, -1, -1, -1, -1, -1, -1];

/** Per sequence table kind (literal lengths, offsets, match lengths): max symbol and accuracy log. */
const MAX_SYMBOL = [35, 31, 52] as const;
const MAX_LOG = [9, 8, 9] as const;

interface FseTable {
  log: number;
  sym: Uint8Array;
  nb: Uint8Array;
  base: Uint16Array;
}

interface HufTable {
  maxBits: number;
  sym: Uint8Array;
  nb: Uint8Array;
}

function buildFse(norm: ArrayLike<number>, symbols: number, log: number): FseTable {
  const size = 1 << log;
  const sym = new Uint8Array(size);
  const nb = new Uint8Array(size);
  const base = new Uint16Array(size);
  const next = new Uint16Array(symbols);
  // "Less than 1" probabilities get one cell each at the end of the table.
  let high = size - 1;
  for (let s = 0; s < symbols; s++) {
    if (norm[s] === -1) {
      sym[high--] = s;
      next[s] = 1;
    }
  }
  const step = (size >>> 1) + (size >>> 3) + 3;
  const mask = size - 1;
  let pos = 0;
  for (let s = 0; s < symbols; s++) {
    const n = norm[s]!;
    if (n <= 0) continue;
    next[s] = n;
    for (let i = 0; i < n; i++) {
      sym[pos] = s;
      do pos = (pos + step) & mask;
      while (pos > high);
    }
  }
  if (pos !== 0) throw corrupt('invalid FSE distribution');
  for (let i = 0; i < size; i++) {
    const d = next[sym[i]]++;
    const bits = log - (31 - Math.clz32(d));
    nb[i] = bits;
    base[i] = (d << bits) - size;
  }
  return { log, sym, nb, base };
}

const rleTable = (symbol: number): FseTable => ({ log: 0, sym: Uint8Array.of(symbol), nb: Uint8Array.of(0), base: Uint16Array.of(0) });

let predefined: [FseTable, FseTable, FseTable] | null = null;
const predefinedTable = (kind: 0 | 1 | 2): FseTable =>
  (predefined ??= [buildFse(LL_DEFAULT, LL_DEFAULT.length, 6), buildFse(OF_DEFAULT, OF_DEFAULT.length, 5), buildFse(ML_DEFAULT, ML_DEFAULT.length, 6)])[kind];

/** Reads an FSE table description (a forward little-endian bitstream); returns the table and its size in bytes. */
function readFse(src: Uint8Array, start: number, end: number, maxLog: number, maxSymbol: number): { table: FseTable; size: number } {
  const availBits = (end - start) * 8;
  let bit = 0;
  const read = (n: number): number => {
    if (bit + n > availBits) throw corrupt('truncated FSE table description');
    const i = start + (bit >>> 3);
    const v = ((src[i] | (src[i + 1] << 8) | (src[i + 2] << 16)) >>> (bit & 7)) & ((1 << n) - 1);
    bit += n;
    return v;
  };
  const log = read(4) + 5;
  if (log > maxLog) throw corrupt(`FSE accuracy log ${log} exceeds ${maxLog}`);
  const norm = new Int16Array(maxSymbol + 1);
  let remaining = 1 << log;
  let s = 0;
  while (remaining > 0) {
    if (s > maxSymbol) throw corrupt('too many FSE symbols');
    // Values 0..remaining+1 are possible; small ones use one bit less.
    const bits = 32 - Math.clz32(remaining + 1);
    const lowerMask = (1 << (bits - 1)) - 1;
    const threshold = (1 << bits) - 1 - (remaining + 1);
    const low = read(bits - 1);
    let v = low;
    if (low >= threshold) {
      v = low | (read(1) << (bits - 1));
      if (v > lowerMask) v -= threshold;
    }
    const proba = v - 1;
    remaining -= proba < 0 ? -proba : proba;
    norm[s++] = proba;
    if (proba === 0) {
      for (;;) {
        const repeat = read(2);
        s += repeat;
        if (s > maxSymbol + 1) throw corrupt('too many FSE symbols');
        if (repeat !== 3) break;
      }
    }
  }
  if (remaining !== 0) throw corrupt('FSE probabilities do not add up');
  return { table: buildFse(norm, s, log), size: (bit + 7) >>> 3 };
}

/** A backward bitstream (FSE and Huffman streams are read from the end); bits before the start read as zeros. */
class BackBits {
  pos: number;
  constructor(
    private readonly b: Uint8Array,
    private readonly start: number,
    end: number,
  ) {
    if (end <= start) throw corrupt('empty bitstream');
    const last = b[end - 1];
    if (last === 0) throw corrupt('bitstream without an end mark');
    this.pos = (end - start - 1) * 8 + (31 - Math.clz32(last));
  }

  read(n: number): number {
    if (n === 0) return 0;
    if (n > 24) return this.read(n - 16) * 65536 + this.read(16);
    const p = this.pos - n;
    this.pos = p;
    const b = this.b;
    if (p >= 0) {
      const i = this.start + (p >>> 3);
      return ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> (p & 7)) & ((1 << n) - 1);
    }
    const avail = n + p;
    if (avail <= 0) return 0;
    const i = this.start;
    return ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) & ((1 << avail) - 1)) << -p;
  }
}

function buildHuffman(weights: Uint8Array, n: number): HufTable {
  // The last symbol's weight is implied: it completes the sum to the next power of two.
  if (n + 1 > 256) throw corrupt('too many Huffman symbols');
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const w = weights[i];
    if (w > HUF_MAX_BITS) throw corrupt('invalid Huffman weight');
    if (w) sum += 1 << (w - 1);
  }
  if (sum === 0) throw corrupt('empty Huffman table');
  const maxBits = 32 - Math.clz32(sum);
  if (maxBits > HUF_MAX_BITS) throw corrupt('Huffman table too deep');
  const left = (1 << maxBits) - sum;
  if (left & (left - 1)) throw corrupt('invalid Huffman weights');
  const bits = new Uint8Array(n + 1);
  for (let i = 0; i < n; i++) bits[i] = weights[i] ? maxBits + 1 - weights[i] : 0;
  bits[n] = maxBits + 1 - (32 - Math.clz32(left));
  const rankCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i <= n; i++) rankCount[bits[i]]++;
  const size = 1 << maxBits;
  const sym = new Uint8Array(size);
  const nb = new Uint8Array(size);
  // Longest codes first; within a length, symbols in natural order.
  const rankStart = new Uint32Array(maxBits + 2);
  for (let len = maxBits; len >= 1; len--) {
    rankStart[len - 1] = rankStart[len] + rankCount[len] * (1 << (maxBits - len));
    nb.fill(len, rankStart[len], rankStart[len - 1]);
  }
  if (rankStart[0] !== size) throw corrupt('invalid Huffman weights');
  for (let s = 0; s <= n; s++) {
    const len = bits[s];
    if (!len) continue;
    const span = 1 << (maxBits - len);
    sym.fill(s, rankStart[len], rankStart[len] + span);
    rankStart[len] += span;
  }
  return { maxBits, sym, nb };
}

/** Decodes FSE-compressed Huffman weights: two interleaved states until the stream is exhausted. */
function fseWeights(t: FseTable, src: Uint8Array, start: number, end: number, out: Uint8Array): number {
  const bits = new BackBits(src, start, end);
  let s1 = bits.read(t.log);
  let s2 = bits.read(t.log);
  let n = 0;
  for (;;) {
    // Every round emits at least two weights; 256 or more cannot form a valid table.
    if (n > 253) throw corrupt('too many Huffman weights');
    out[n++] = t.sym[s1];
    s1 = t.base[s1] + bits.read(t.nb[s1]);
    if (bits.pos < 0) {
      out[n++] = t.sym[s2];
      return n;
    }
    out[n++] = t.sym[s2];
    s2 = t.base[s2] + bits.read(t.nb[s2]);
    if (bits.pos < 0) {
      out[n++] = t.sym[s1];
      return n;
    }
  }
}

function readHuffman(src: Uint8Array, p: number, end: number): { table: HufTable; size: number } {
  if (p >= end) throw corrupt('truncated Huffman table');
  const header = src[p];
  const weights = new Uint8Array(256);
  let n: number;
  let size: number;
  if (header >= 128) {
    n = header - 127;
    size = 1 + ((n + 1) >>> 1);
    if (p + size > end) throw corrupt('truncated Huffman table');
    for (let i = 0; i < n; i += 2) {
      const b = src[p + 1 + (i >>> 1)];
      weights[i] = b >>> 4;
      weights[i + 1] = b & 15;
    }
  } else {
    size = 1 + header;
    if (header === 0 || p + size > end) throw corrupt('truncated Huffman table');
    const fse = readFse(src, p + 1, p + size, 6, 255);
    if (p + 1 + fse.size >= p + size) throw corrupt('missing Huffman weights');
    n = fseWeights(fse.table, src, p + 1 + fse.size, p + size, weights);
  }
  return { table: buildHuffman(weights, n), size };
}

/** Decodes `count` symbols of one Huffman stream src[start, end) into out[at...]. */
function huffStream(src: Uint8Array, start: number, end: number, t: HufTable, out: Uint8Array, at: number, count: number): void {
  if (end <= start) throw corrupt('empty Huffman stream');
  const last = src[end - 1];
  if (last === 0) throw corrupt('Huffman stream without an end mark');
  const { maxBits, sym, nb } = t;
  const mask = (1 << maxBits) - 1;
  let pos = (end - start - 1) * 8 + (31 - Math.clz32(last));
  for (let k = 0; k < count; k++) {
    const p = pos - maxBits;
    let v: number;
    if (p >= 0) {
      const i = start + (p >>> 3);
      v = ((src[i] | (src[i + 1] << 8) | (src[i + 2] << 16)) >>> (p & 7)) & mask;
    } else v = pos > 0 ? ((src[start] | (src[start + 1] << 8)) & ((1 << pos) - 1)) << -p : 0;
    out[at + k] = sym[v];
    pos -= nb[v];
  }
  if (pos !== 0) throw corrupt('Huffman stream size mismatch');
}

class Decoder {
  private out = new Uint8Array(0);
  private len = 0;
  private frameStart = 0;
  private lit: Uint8Array | null = null;
  private litBuf: Uint8Array = this.out;
  private litOff = 0;
  private litLen = 0;
  private huf: HufTable | null = null;
  private tables: [FseTable | null, FseTable | null, FseTable | null] = [null, null, null];
  private rep = [1, 4, 8];

  constructor(
    private readonly src: Uint8Array,
    private readonly max: number,
  ) {}

  run(): Buffer {
    const src = this.src;
    const n = src.length;
    if (n === 0) throw corrupt('empty input');
    let p = 0;
    while (p < n) {
      if (p + 4 > n) throw corrupt('truncated frame');
      const magic = u32(src, p);
      p += 4;
      if (magic === FRAME_MAGIC) p = this.frame(p);
      else if ((magic & 0xfffffff0) === SKIPPABLE_MAGIC) {
        if (p + 4 > n) throw corrupt('truncated skippable frame');
        const size = u32(src, p);
        p += 4;
        if (size > n - p) throw corrupt('truncated skippable frame');
        p += size;
      } else throw corrupt(p === 4 ? 'not a zstd frame' : 'unexpected data after a frame');
    }
    return Buffer.from(this.out.buffer, this.out.byteOffset, this.len);
  }

  private ensure(n: number, exact = false): void {
    const need = this.len + n;
    if (need <= this.out.length) return;
    if (need > this.max) throw new ZstdError(`decompressed data exceeds ${this.max} bytes`, 'too_large');
    const cap = exact ? need : Math.min(this.max, Math.max(need, this.out.length * 2, 65536));
    const next = new Uint8Array(cap);
    next.set(this.out.subarray(0, this.len));
    this.out = next;
  }

  private frame(start: number): number {
    const src = this.src;
    const n = src.length;
    let p = start;
    if (p >= n) throw corrupt('truncated frame header');
    const fhd = src[p++];
    if (fhd & 0x08) throw corrupt('reserved frame header bit set');
    const single = (fhd >>> 5) & 1;
    const fcsFlag = fhd >>> 6;
    const didFlag = fhd & 3;
    // The whole output stays in memory, so the window size is not needed.
    if (!single) p++;
    const didSize = didFlag === 3 ? 4 : didFlag;
    const fcsSize = fcsFlag === 0 ? single : 1 << fcsFlag;
    if (p + didSize + fcsSize > n) throw corrupt('truncated frame header');
    let dictId = 0;
    for (let i = didSize - 1; i >= 0; i--) dictId = dictId * 256 + src[p + i];
    p += didSize;
    if (dictId !== 0) throw new ZstdError(`zstd dictionaries are not supported (dictionary ${dictId})`, 'unsupported');
    let contentSize = -1;
    if (fcsSize) {
      contentSize = 0;
      for (let i = fcsSize - 1; i >= 0; i--) contentSize = contentSize * 256 + src[p + i];
      if (fcsSize === 2) contentSize += 256;
      p += fcsSize;
      if (contentSize > this.max - this.len) throw new ZstdError(`decompressed data exceeds ${this.max} bytes`, 'too_large');
      // Pre-size for the declared size, but not far beyond what the input could plausibly expand to.
      this.ensure(Math.min(contentSize, Math.max(65536, (n - p) * 16)), true);
    }
    this.frameStart = this.len;
    this.huf = null;
    this.tables = [null, null, null];
    this.rep = [1, 4, 8];
    for (;;) {
      if (p + 3 > n) throw corrupt('truncated block header');
      const bh = src[p] | (src[p + 1] << 8) | (src[p + 2] << 16);
      p += 3;
      const type = (bh >>> 1) & 3;
      const size = bh >>> 3;
      if (size > BLOCK_MAX) throw corrupt('block exceeds 128 KiB');
      if (type === 0) {
        if (p + size > n) throw corrupt('truncated raw block');
        this.ensure(size);
        this.out.set(src.subarray(p, p + size), this.len);
        this.len += size;
        p += size;
      } else if (type === 1) {
        if (p >= n) throw corrupt('truncated RLE block');
        this.ensure(size);
        this.out.fill(src[p], this.len, this.len + size);
        this.len += size;
        p += 1;
      } else if (type === 2) {
        if (p + size > n) throw corrupt('truncated compressed block');
        this.block(p, p + size);
        p += size;
      } else throw corrupt('reserved block type');
      if (bh & 1) break;
    }
    if (contentSize >= 0 && this.len - this.frameStart !== contentSize) throw corrupt('frame content size mismatch');
    if (fhd & 0x04) {
      if (p + 4 > n) throw corrupt('truncated content checksum');
      if (xxh64Low32(this.out, this.frameStart, this.len) !== u32(src, p)) throw corrupt('content checksum mismatch');
      p += 4;
    }
    return p;
  }

  private block(start: number, end: number): void {
    const blockLimit = this.len + BLOCK_MAX;
    const p = this.literals(start, end);
    this.sequences(p, end, blockLimit);
  }

  private literals(start: number, end: number): number {
    const src = this.src;
    let p = start;
    if (p >= end) throw corrupt('missing literals section');
    const b0 = src[p];
    const type = b0 & 3;
    const sf = (b0 >>> 2) & 3;
    if (type < 2) {
      let regen: number;
      let hs: number;
      if ((sf & 1) === 0) {
        hs = 1;
        regen = b0 >>> 3;
      } else if (sf === 1) {
        hs = 2;
        regen = (b0 >>> 4) | (src[p + 1] << 4);
      } else {
        hs = 3;
        regen = (b0 >>> 4) | (src[p + 1] << 4) | (src[p + 2] << 12);
      }
      if (p + hs > end) throw corrupt('truncated literals header');
      if (regen > BLOCK_MAX) throw corrupt('literals exceed 128 KiB');
      p += hs;
      if (type === 0) {
        if (p + regen > end) throw corrupt('truncated raw literals');
        this.setLiterals(src, p, regen);
        return p + regen;
      }
      if (p >= end) throw corrupt('truncated RLE literals');
      const lit = (this.lit ??= new Uint8Array(BLOCK_MAX));
      lit.fill(src[p], 0, regen);
      this.setLiterals(lit, 0, regen);
      return p + 1;
    }
    let hs: number;
    let regen: number;
    let csize: number;
    if (sf < 2) {
      hs = 3;
      const v = b0 | (src[p + 1] << 8) | (src[p + 2] << 16);
      regen = (v >>> 4) & 0x3ff;
      csize = (v >>> 14) & 0x3ff;
    } else if (sf === 2) {
      hs = 4;
      const v = u32(src, p);
      regen = (v >>> 4) & 0x3fff;
      csize = (v >>> 18) & 0x3fff;
    } else {
      hs = 5;
      const v = u32(src, p);
      regen = (v >>> 4) & 0x3ffff;
      csize = ((v >>> 22) | (src[p + 4] << 10)) & 0x3ffff;
    }
    if (p + hs > end) throw corrupt('truncated literals header');
    if (regen > BLOCK_MAX) throw corrupt('literals exceed 128 KiB');
    p += hs;
    const cend = p + csize;
    if (cend > end) throw corrupt('literals exceed the block');
    if (type === 2) {
      const h = readHuffman(src, p, cend);
      this.huf = h.table;
      p += h.size;
    } else if (!this.huf) throw corrupt('treeless literals without a previous Huffman table');
    const huf = this.huf!;
    const lit = (this.lit ??= new Uint8Array(BLOCK_MAX));
    if (sf === 0) huffStream(src, p, cend, huf, lit, 0, regen);
    else {
      if (p + 6 > cend) throw corrupt('truncated jump table');
      const s2 = p + 6 + (src[p] | (src[p + 1] << 8));
      const s3 = s2 + (src[p + 2] | (src[p + 3] << 8));
      const s4 = s3 + (src[p + 4] | (src[p + 5] << 8));
      if (s4 >= cend) throw corrupt('invalid jump table');
      const seg = (regen + 3) >>> 2;
      const last = regen - 3 * seg;
      if (last < 0) throw corrupt('too few literals for four streams');
      huffStream(src, p + 6, s2, huf, lit, 0, seg);
      huffStream(src, s2, s3, huf, lit, seg, seg);
      huffStream(src, s3, s4, huf, lit, 2 * seg, seg);
      huffStream(src, s4, cend, huf, lit, 3 * seg, last);
    }
    this.setLiterals(lit, 0, regen);
    return cend;
  }

  private setLiterals(buf: Uint8Array, off: number, len: number): void {
    this.litBuf = buf;
    this.litOff = off;
    this.litLen = len;
  }

  private seqTable(kind: 0 | 1 | 2, mode: number, p: number, end: number): number {
    switch (mode) {
      case 0:
        this.tables[kind] = predefinedTable(kind);
        return 0;
      case 1: {
        if (p >= end) throw corrupt('truncated sequences header');
        if (this.src[p] > MAX_SYMBOL[kind]) throw corrupt('invalid RLE sequence code');
        this.tables[kind] = rleTable(this.src[p]);
        return 1;
      }
      case 2: {
        const { table, size } = readFse(this.src, p, end, MAX_LOG[kind], MAX_SYMBOL[kind]);
        this.tables[kind] = table;
        return size;
      }
      default:
        if (!this.tables[kind]) throw corrupt('repeated sequence table without a previous one');
        return 0;
    }
  }

  private sequences(start: number, end: number, blockLimit: number): void {
    const src = this.src;
    let p = start;
    if (p >= end) throw corrupt('missing sequences section');
    let nbSeq = src[p++];
    if (nbSeq >= 128) {
      if (nbSeq < 255) {
        if (p >= end) throw corrupt('truncated sequences header');
        nbSeq = ((nbSeq - 128) << 8) + src[p++];
      } else {
        if (p + 2 > end) throw corrupt('truncated sequences header');
        nbSeq = src[p] + (src[p + 1] << 8) + 0x7f00;
        p += 2;
      }
    }
    const { litBuf, litOff, litLen } = this;
    let litPos = 0;
    if (nbSeq > 0) {
      if (p >= end) throw corrupt('truncated sequences header');
      const modes = src[p++];
      if (modes & 3) throw corrupt('reserved sequences header bits set');
      p += this.seqTable(0, modes >>> 6, p, end);
      p += this.seqTable(1, (modes >>> 4) & 3, p, end);
      p += this.seqTable(2, (modes >>> 2) & 3, p, end);
      const LL = this.tables[0]!;
      const OF = this.tables[1]!;
      const ML = this.tables[2]!;
      const bits = new BackBits(src, p, end);
      let llS = bits.read(LL.log);
      let ofS = bits.read(OF.log);
      let mlS = bits.read(ML.log);
      let [r1, r2, r3] = this.rep as [number, number, number];
      const frameStart = this.frameStart;
      for (let i = 0; i < nbSeq; i++) {
        const ofCode = OF.sym[ofS];
        const mlCode = ML.sym[mlS];
        const llCode = LL.sym[llS];
        let offset = (ofCode < 31 ? 1 << ofCode : 2147483648) + bits.read(ofCode);
        const ml = ML_BASE[mlCode] + bits.read(ML_BITS[mlCode]);
        const ll = LL_BASE[llCode] + bits.read(LL_BITS[llCode]);
        if (offset > 3) {
          offset -= 3;
          r3 = r2;
          r2 = r1;
          r1 = offset;
        } else {
          // Repeat offsets; with no literals they shift by one and the third means "most recent - 1".
          const idx = offset - 1 + (ll === 0 ? 1 : 0);
          if (idx === 0) offset = r1;
          else {
            offset = idx === 1 ? r2 : idx === 2 ? r3 : r1 - 1;
            if (idx > 1) r3 = r2;
            r2 = r1;
            r1 = offset;
          }
        }
        if (i + 1 < nbSeq) {
          llS = LL.base[llS] + bits.read(LL.nb[llS]);
          mlS = ML.base[mlS] + bits.read(ML.nb[mlS]);
          ofS = OF.base[ofS] + bits.read(OF.nb[ofS]);
        }
        if (litPos + ll > litLen) throw corrupt('sequence literals exceed the literals section');
        if (this.len + ll + ml > blockLimit) throw corrupt('block exceeds 128 KiB');
        this.ensure(ll + ml);
        const out = this.out;
        let o = this.len;
        if (ll < 16) for (let k = 0; k < ll; k++) out[o + k] = litBuf[litOff + litPos + k];
        else out.set(litBuf.subarray(litOff + litPos, litOff + litPos + ll), o);
        o += ll;
        litPos += ll;
        if (offset === 0 || offset > o - frameStart) throw corrupt('match offset before the start of the frame');
        const from = o - offset;
        if (offset >= ml && ml >= 32) out.copyWithin(o, from, from + ml);
        else for (let k = 0; k < ml; k++) out[o + k] = out[from + k];
        this.len = o + ml;
      }
      if (bits.pos !== 0) throw corrupt('sequence bitstream size mismatch');
      this.rep = [r1, r2, r3];
    } else if (p !== end) throw corrupt('unexpected data after the sequences header');
    const rest = litLen - litPos;
    if (this.len + rest > blockLimit) throw corrupt('block exceeds 128 KiB');
    this.ensure(rest);
    this.out.set(litBuf.subarray(litOff + litPos, litOff + litLen), this.len);
    this.len += rest;
  }
}

const u32 = (b: Uint8Array, p: number): number => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;

/**
 * Decompresses one or more concatenated zstd frames (skippable frames are skipped). Throws ZstdError
 * with code `too_large` when the output would exceed `maxOutput` bytes, `unsupported` for frames
 * that need a dictionary and `corrupt` for anything malformed.
 */
export function zstdDecompress(input: Uint8Array, maxOutput: number = ZSTD_DEFAULT_MAX_OUTPUT): Buffer {
  return new Decoder(input, maxOutput).run();
}

/** True if the data starts with a zstd frame (or a skippable frame). */
export function isZstd(data: Uint8Array): boolean {
  if (data.length < 4) return false;
  const magic = u32(data, 0);
  return magic === FRAME_MAGIC || (magic & 0xfffffff0) === SKIPPABLE_MAGIC;
}

// ---- XXH64, on 32-bit halves (BigInt would be far too slow per 8-byte lane).

const P1H = 0x9e3779b1, P1L = 0x85ebca87;
const P2H = 0xc2b2ae3d, P2L = 0x27d4eb4f;
const P3H = 0x165667b1, P3L = 0x9e3779f9;
const P4H = 0x85ebca77, P4L = 0xc2b2ae63;
const P5H = 0x27d4eb2f, P5L = 0x165667c5;
const R = new Uint32Array(2); // [high, low] result of the last 64-bit operation

function add64(ah: number, al: number, bh: number, bl: number): void {
  const lo = al + bl;
  R[1] = lo >>> 0;
  R[0] = (ah + bh + (lo > 0xffffffff ? 1 : 0)) >>> 0;
}

/** High 32 bits of the unsigned 32x32 product a*b (16-bit limbs keep every partial product exact). */
function mulHi32(a: number, b: number): number {
  const a0 = a & 0xffff, a1 = a >>> 16, b0 = b & 0xffff, b1 = b >>> 16;
  const p01 = a0 * b1, p10 = a1 * b0;
  const mid = ((a0 * b0) >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  return a1 * b1 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16);
}

/** Low 64 bits of a 64x64 multiplication: lo*lo in full, the cross terms only modulo 2^32. */
function mul64(ah: number, al: number, bh: number, bl: number): void {
  R[1] = Math.imul(al, bl) >>> 0;
  R[0] = (mulHi32(al >>> 0, bl >>> 0) + Math.imul(ah, bl) + Math.imul(al, bh)) >>> 0;
}

function rotl64(h: number, l: number, r: number): void {
  R[0] = ((h << r) | (l >>> (32 - r))) >>> 0;
  R[1] = ((l << r) | (h >>> (32 - r))) >>> 0;
}

/** acc = rotl(acc + input * P2, 31) * P1, fused to keep the hot loop free of intermediate stores. */
function xxRound(aH: number, aL: number, iH: number, iL: number): void {
  const xl = Math.imul(iL, P2L) >>> 0;
  const xh = mulHi32(iL, P2L) + Math.imul(iH, P2L) + Math.imul(iL, P2H);
  const sl = aL + xl;
  const lo = sl >>> 0;
  const hi = (aH + xh + (sl > 0xffffffff ? 1 : 0)) >>> 0;
  const rh = ((hi << 31) | (lo >>> 1)) >>> 0;
  const rl = ((lo << 31) | (hi >>> 1)) >>> 0;
  R[1] = Math.imul(rl, P1L) >>> 0;
  R[0] = (mulHi32(rl, P1L) + Math.imul(rh, P1L) + Math.imul(rl, P1H)) >>> 0;
}

function xxMerge(hH: number, hL: number, vH: number, vL: number): void {
  xxRound(0, 0, vH, vL);
  mul64((hH ^ R[0]) >>> 0, (hL ^ R[1]) >>> 0, P1H, P1L);
  add64(R[0], R[1], P4H, P4L);
}

/** XXH64 with seed 0 of b[start, end); the result is left in R[0]/R[1]. */
function xxh64Parts(b: Uint8Array, start: number, end: number): void {
  const len = end - start;
  let p = start;
  let hH: number;
  let hL: number;
  if (len >= 32) {
    add64(P1H, P1L, P2H, P2L);
    let v1H = R[0], v1L = R[1];
    let v2H = P2H, v2L = P2L;
    let v3H = 0, v3L = 0;
    let v4H = 0x61c8864e, v4L = 0x7a143579; // -P1 mod 2^64
    const limit = end - 32;
    do {
      xxRound(v1H, v1L, u32(b, p + 4), u32(b, p));
      v1H = R[0]; v1L = R[1];
      xxRound(v2H, v2L, u32(b, p + 12), u32(b, p + 8));
      v2H = R[0]; v2L = R[1];
      xxRound(v3H, v3L, u32(b, p + 20), u32(b, p + 16));
      v3H = R[0]; v3L = R[1];
      xxRound(v4H, v4L, u32(b, p + 28), u32(b, p + 24));
      v4H = R[0]; v4L = R[1];
      p += 32;
    } while (p <= limit);
    rotl64(v1H, v1L, 1);
    hH = R[0]; hL = R[1];
    rotl64(v2H, v2L, 7);
    add64(hH, hL, R[0], R[1]);
    hH = R[0]; hL = R[1];
    rotl64(v3H, v3L, 12);
    add64(hH, hL, R[0], R[1]);
    hH = R[0]; hL = R[1];
    rotl64(v4H, v4L, 18);
    add64(hH, hL, R[0], R[1]);
    xxMerge(R[0], R[1], v1H, v1L);
    xxMerge(R[0], R[1], v2H, v2L);
    xxMerge(R[0], R[1], v3H, v3L);
    xxMerge(R[0], R[1], v4H, v4L);
    hH = R[0]; hL = R[1];
  } else {
    hH = P5H; hL = P5L;
  }
  add64(hH, hL, Math.floor(len / 4294967296) >>> 0, len >>> 0);
  hH = R[0]; hL = R[1];
  while (p + 8 <= end) {
    xxRound(0, 0, u32(b, p + 4), u32(b, p));
    rotl64((hH ^ R[0]) >>> 0, (hL ^ R[1]) >>> 0, 27);
    mul64(R[0], R[1], P1H, P1L);
    add64(R[0], R[1], P4H, P4L);
    hH = R[0]; hL = R[1];
    p += 8;
  }
  if (p + 4 <= end) {
    mul64(0, u32(b, p), P1H, P1L);
    rotl64((hH ^ R[0]) >>> 0, (hL ^ R[1]) >>> 0, 23);
    mul64(R[0], R[1], P2H, P2L);
    add64(R[0], R[1], P3H, P3L);
    hH = R[0]; hL = R[1];
    p += 4;
  }
  while (p < end) {
    mul64(0, b[p], P5H, P5L);
    rotl64((hH ^ R[0]) >>> 0, (hL ^ R[1]) >>> 0, 11);
    mul64(R[0], R[1], P1H, P1L);
    hH = R[0]; hL = R[1];
    p++;
  }
  hL = (hL ^ (hH >>> 1)) >>> 0; // h ^= h >> 33
  mul64(hH, hL, P2H, P2L);
  hH = R[0];
  hL = (R[1] ^ ((R[1] >>> 29) | (R[0] << 3))) >>> 0; // h ^= h >> 29
  hH = (hH ^ (hH >>> 29)) >>> 0;
  mul64(hH, hL, P3H, P3L);
  R[1] = (R[1] ^ R[0]) >>> 0; // h ^= h >> 32
}

function xxh64Low32(b: Uint8Array, start: number, end: number): number {
  xxh64Parts(b, start, end);
  return R[1];
}

/** XXH64 (seed 0) of the data, as zstd uses for its content checksum. */
export function xxh64(data: Uint8Array): bigint {
  xxh64Parts(data, 0, data.length);
  return (BigInt(R[0]) << 32n) | BigInt(R[1]);
}
