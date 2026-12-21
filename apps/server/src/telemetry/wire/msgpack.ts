// MessagePack (msgpack/msgpack spec.md) for the Datadog tracer payloads and the Fluent Forward
// protocol: a strict decoder, a resumable framer for byte streams, and a small encoder (Fluent
// acks/handshakes and tests). Every declared length is checked against the bytes that remain,
// nesting depth and the number of container elements are bounded, 64-bit integers outside the safe
// range decode to bigint, and maps decode to plain objects whose "__proto__" key is an own property.

export class MsgpackError extends Error {}

/** The input ended inside a value. */
export class MsgpackTruncatedError extends MsgpackError {}

/** An extension value (type -128..127; Fluent's EventTime is type 0, the msgpack timestamp is -1). */
export class MsgpackExt {
  constructor(
    readonly type: number,
    readonly data: Buffer,
  ) {}
}

export type MsgpackValue = null | boolean | number | bigint | string | Buffer | MsgpackExt | MsgpackValue[] | MsgpackMap;
export interface MsgpackMap {
  [key: string]: MsgpackValue;
}

export interface MsgpackLimits {
  /** Deepest container nesting (default 64). */
  maxDepth?: number;
  /** Most array elements plus map entries per reader (default 8,000,000). */
  maxElements?: number;
  /** Longest string, binary or extension payload in bytes (default 64 MiB). */
  maxBytes?: number;
}

const DEFAULT_DEPTH = 64;
const DEFAULT_ELEMENTS = 8_000_000;
const DEFAULT_BYTES = 64 * 1024 * 1024;
const TWO_32 = 4294967296;
const CACHE_LENGTH = 16;
const CACHE_SLOTS = 16;

/**
 * Short strings repeat (every span has `service`, `meta`, `http.method`, `env: prod`…), so recent short
 * ASCII strings are kept by byte length and reused: no decoding, and no interning for keys already seen.
 * A cached string only matches bytes equal to its char codes, which UTF-8 decoding produces for ASCII
 * alone, so a hit is always the exact decoding. Keys and values have separate caches, so one-off values
 * do not evict keys.
 */
class StringCache {
  private readonly buckets: string[][] = Array.from({ length: CACHE_LENGTH + 1 }, () => []);
  private evict = 0;

  get(buf: Buffer, start: number, n: number): string {
    const bucket = this.buckets[n]!;
    search: for (let i = 0; i < bucket.length; i++) {
      const s = bucket[i]!;
      for (let j = 0; j < n; j++) if (s.charCodeAt(j) !== buf[start + j]) continue search;
      return s;
    }
    const s = buf.toString('utf8', start, start + n);
    if (s.length === n) {
      if (bucket.length < CACHE_SLOTS) bucket.push(s);
      else bucket[this.evict++ % CACHE_SLOTS] = s;
    }
    return s;
  }
}

const keyCache = new StringCache();
const valueCache = new StringCache();

function setKey(obj: MsgpackMap, key: string, value: MsgpackValue): void {
  if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

const isContainer = (b: number) => (b >= 0x80 && b <= 0x9f) || (b >= 0xdc && b <= 0xdf);

/** Reads msgpack values from a buffer, one at a time. */
export class MsgpackReader {
  readonly buf: Buffer;
  pos: number;
  readonly end: number;
  private readonly view: DataView;
  private readonly maxDepth: number;
  private readonly maxElements: number;
  private readonly maxBytes: number;
  private elements = 0;

  constructor(buf: Uint8Array, start = 0, end = buf.length, limits: MsgpackLimits = {}) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    if (start < 0 || end > this.buf.length || start > end) throw new MsgpackError('invalid reader bounds');
    this.pos = start;
    this.end = end;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    this.maxDepth = limits.maxDepth ?? DEFAULT_DEPTH;
    this.maxElements = limits.maxElements ?? DEFAULT_ELEMENTS;
    this.maxBytes = limits.maxBytes ?? DEFAULT_BYTES;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  private need(n: number): void {
    if (this.pos + n > this.end) throw new MsgpackTruncatedError(`unexpected end of input at byte ${this.pos} (needs ${n} more)`);
  }

  private u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  private u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos);
    this.pos += 2;
    return v;
  }

  private u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos);
    this.pos += 4;
    return v;
  }

  private uint64(): number | bigint {
    this.need(8);
    const hi = this.view.getUint32(this.pos);
    const lo = this.view.getUint32(this.pos + 4);
    this.pos += 8;
    // Below 2^53 a double is exact.
    if (hi < 0x200000) return hi * TWO_32 + lo;
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  private int64(): number | bigint {
    this.need(8);
    const hi = this.view.getInt32(this.pos);
    const lo = this.view.getUint32(this.pos + 4);
    this.pos += 8;
    if (hi >= -0x200000 && hi < 0x200000) return hi * TWO_32 + lo;
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  private count(n: number, perElement: number): number {
    if (n * perElement > this.end - this.pos) throw new MsgpackTruncatedError(`container of ${n} elements exceeds the remaining ${this.end - this.pos} bytes`);
    this.elements += n;
    if (this.elements > this.maxElements) throw new MsgpackError(`more than ${this.maxElements} elements`);
    return n;
  }

  private payload(n: number): number {
    if (n > this.maxBytes) throw new MsgpackError(`a ${n}-byte value exceeds the ${this.maxBytes}-byte limit`);
    this.need(n);
    const start = this.pos;
    this.pos += n;
    return start;
  }

  private str(n: number): string {
    const start = this.payload(n);
    if (n <= CACHE_LENGTH) return valueCache.get(this.buf, start, n);
    return this.buf.toString('utf8', start, start + n);
  }

  private bin(n: number): Buffer {
    const start = this.payload(n);
    return this.buf.subarray(start, start + n);
  }

  private ext(n: number): MsgpackExt {
    this.need(1);
    const type = this.view.getInt8(this.pos++);
    return new MsgpackExt(type, this.bin(n));
  }

  private array(n: number, depth: number): MsgpackValue[] {
    this.count(n, 1);
    const out = new Array<MsgpackValue>(n);
    for (let i = 0; i < n; i++) out[i] = this.value(depth);
    return out;
  }

  private map(n: number, depth: number): MsgpackMap {
    this.count(n, 2);
    const out: MsgpackMap = {};
    for (let i = 0; i < n; i++) {
      const key = this.key(depth);
      setKey(out, key, this.value(depth));
    }
    return out;
  }

  /** A map key: strings as they are; numbers, booleans, nil and binary converted to strings. */
  private key(depth: number): string {
    const b = this.pos < this.end ? this.buf[this.pos]! : -1;
    if (b >= 0xa0 && b <= 0xbf) {
      this.pos++;
      const n = b & 0x1f;
      if (n > CACHE_LENGTH) return this.str(n);
      return keyCache.get(this.buf, this.payload(n), n);
    }
    const at = this.pos;
    const k = this.value(depth);
    if (typeof k === 'string') return k;
    if (typeof k === 'number' || typeof k === 'bigint' || typeof k === 'boolean' || k === null) return String(k);
    if (Buffer.isBuffer(k)) return k.toString('utf8');
    throw new MsgpackError(`unsupported map key type at byte ${at}`);
  }

  /** Reads one value (containers recursively, up to the depth limit). */
  value(depth = 0): MsgpackValue {
    const b = this.u8();
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 0x100;
    if (isContainer(b) && depth >= this.maxDepth) throw new MsgpackError(`nesting deeper than ${this.maxDepth}`);
    if (b <= 0x8f) return this.map(b & 0x0f, depth + 1);
    if (b <= 0x9f) return this.array(b & 0x0f, depth + 1);
    if (b <= 0xbf) return this.str(b & 0x1f);
    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.bin(this.u8());
      case 0xc5:
        return this.bin(this.u16());
      case 0xc6:
        return this.bin(this.u32());
      case 0xc7:
        return this.ext(this.u8());
      case 0xc8:
        return this.ext(this.u16());
      case 0xc9:
        return this.ext(this.u32());
      case 0xca: {
        this.need(4);
        const v = this.view.getFloat32(this.pos);
        this.pos += 4;
        return v;
      }
      case 0xcb: {
        this.need(8);
        const v = this.view.getFloat64(this.pos);
        this.pos += 8;
        return v;
      }
      case 0xcc:
        return this.u8();
      case 0xcd:
        return this.u16();
      case 0xce:
        return this.u32();
      case 0xcf:
        return this.uint64();
      case 0xd0:
        this.need(1);
        return this.view.getInt8(this.pos++);
      case 0xd1: {
        this.need(2);
        const v = this.view.getInt16(this.pos);
        this.pos += 2;
        return v;
      }
      case 0xd2: {
        this.need(4);
        const v = this.view.getInt32(this.pos);
        this.pos += 4;
        return v;
      }
      case 0xd3:
        return this.int64();
      case 0xd4:
        return this.ext(1);
      case 0xd5:
        return this.ext(2);
      case 0xd6:
        return this.ext(4);
      case 0xd7:
        return this.ext(8);
      case 0xd8:
        return this.ext(16);
      case 0xd9:
        return this.str(this.u8());
      case 0xda:
        return this.str(this.u16());
      case 0xdb:
        return this.str(this.u32());
      case 0xdc:
        return this.array(this.u16(), depth + 1);
      case 0xdd:
        return this.array(this.u32(), depth + 1);
      case 0xde:
        return this.map(this.u16(), depth + 1);
      case 0xdf:
        return this.map(this.u32(), depth + 1);
      default:
        throw new MsgpackError(`invalid type byte 0x${b.toString(16)} at byte ${this.pos - 1}`);
    }
  }

  /**
   * The length of the array that starts here (consuming only its header), or null when the next
   * value is not an array. Lets callers walk large top-level arrays element by element.
   */
  arrayHeader(): number | null {
    if (this.pos >= this.end) throw new MsgpackTruncatedError(`unexpected end of input at byte ${this.pos}`);
    const b = this.buf[this.pos]!;
    let n: number;
    if (b >= 0x90 && b <= 0x9f) {
      this.pos++;
      n = b & 0x0f;
    } else if (b === 0xdc) {
      this.pos++;
      n = this.u16();
    } else if (b === 0xdd) {
      this.pos++;
      n = this.u32();
    } else return null;
    return this.count(n, 1);
  }

  /**
   * The raw payload of the string or binary value that starts here, without UTF-8 decoding, or null
   * (consuming nothing) when the next value is neither. Fluent PackedForward entries and handshake
   * salts arrive as either type.
   */
  bytes(): Buffer | null {
    if (this.pos >= this.end) throw new MsgpackTruncatedError(`unexpected end of input at byte ${this.pos}`);
    const b = this.buf[this.pos]!;
    let n: number;
    if (b >= 0xa0 && b <= 0xbf) {
      this.pos++;
      n = b & 0x1f;
    } else if (b === 0xc4 || b === 0xd9) {
      this.pos++;
      n = this.u8();
    } else if (b === 0xc5 || b === 0xda) {
      this.pos++;
      n = this.u16();
    } else if (b === 0xc6 || b === 0xdb) {
      this.pos++;
      n = this.u32();
    } else return null;
    return this.bin(n);
  }

  /**
   * Moves past the value that starts here without decoding it (declared lengths and nesting depth
   * are still checked; skipped elements do not count toward the element limit). Lets callers read
   * what follows a large value first (the option map after Fluent Forward entries).
   */
  skip(): void {
    const open: number[] = [];
    let left = 1;
    for (;;) {
      while (left === 0) {
        if (!open.length) return;
        left = open.pop()!;
      }
      left--;
      const at = this.pos;
      const b = this.u8();
      let children = 0;
      if (b <= 0x7f || b >= 0xe0 || b === 0xc0 || b === 0xc2 || b === 0xc3) continue;
      if (b <= 0x8f) children = (b & 0x0f) * 2;
      else if (b <= 0x9f) children = b & 0x0f;
      else if (b <= 0xbf) this.payload(b & 0x1f);
      else if (FIXED[b] !== undefined) this.payload(FIXED[b]!);
      else {
        switch (b) {
          case 0xc4:
          case 0xd9:
            this.payload(this.u8());
            break;
          case 0xc5:
          case 0xda:
            this.payload(this.u16());
            break;
          case 0xc6:
          case 0xdb:
            this.payload(this.u32());
            break;
          case 0xc7:
            this.payload(this.u8() + 1);
            break;
          case 0xc8:
            this.payload(this.u16() + 1);
            break;
          case 0xc9:
            this.payload(this.u32() + 1);
            break;
          case 0xdc:
            children = this.u16();
            break;
          case 0xdd:
            children = this.u32();
            break;
          case 0xde:
            children = this.u16() * 2;
            break;
          case 0xdf:
            children = this.u32() * 2;
            break;
          default:
            throw new MsgpackError(`invalid type byte 0x${b.toString(16)} at byte ${at}`);
        }
      }
      if (children === 0) continue;
      if (open.length >= this.maxDepth) throw new MsgpackError(`nesting deeper than ${this.maxDepth}`);
      if (children > this.end - this.pos) throw new MsgpackTruncatedError(`container of ${children} values at byte ${at} exceeds the remaining ${this.end - this.pos} bytes`);
      open.push(left);
      left = children;
    }
  }
}

/** Decodes a buffer that holds exactly one value. */
export function decodeMsgpack(buf: Uint8Array, limits?: MsgpackLimits): MsgpackValue {
  const r = new MsgpackReader(buf, 0, buf.length, limits);
  const v = r.value();
  if (!r.done) throw new MsgpackError(`${r.end - r.pos} unexpected bytes after the value`);
  return v;
}

/** Decodes a buffer of concatenated values (e.g. Fluent PackedForward entries). */
export function decodeMsgpackSequence(buf: Uint8Array, limits?: MsgpackLimits): MsgpackValue[] {
  const r = new MsgpackReader(buf, 0, buf.length, limits);
  const out: MsgpackValue[] = [];
  while (!r.done) out.push(r.value());
  return out;
}

// ------------------------------------------------------------------------------------------ framing

/** Bytes in the length field of each variable-length type, and the type's kind. */
const SIZED: Record<number, [bytes: number, kind: 'payload' | 'ext' | 'array' | 'map']> = {
  0xc4: [1, 'payload'],
  0xc5: [2, 'payload'],
  0xc6: [4, 'payload'],
  0xd9: [1, 'payload'],
  0xda: [2, 'payload'],
  0xdb: [4, 'payload'],
  0xc7: [1, 'ext'],
  0xc8: [2, 'ext'],
  0xc9: [4, 'ext'],
  0xdc: [2, 'array'],
  0xdd: [4, 'array'],
  0xde: [2, 'map'],
  0xdf: [4, 'map'],
};

/** Fixed payload sizes of the numeric and fixext types. */
const FIXED: Record<number, number> = {
  0xca: 4,
  0xcb: 8,
  0xcc: 1,
  0xcd: 2,
  0xce: 4,
  0xcf: 8,
  0xd0: 1,
  0xd1: 2,
  0xd2: 4,
  0xd3: 8,
  0xd4: 2,
  0xd5: 3,
  0xd6: 5,
  0xd7: 9,
  0xd8: 17,
};

/**
 * Finds where top-level values end in a byte stream without decoding them. Scanning resumes where it
 * stopped when more bytes arrive, so a large value that arrives in many chunks is scanned once.
 */
export class MsgpackFramer {
  /** Offset of the next header to scan (runs ahead of the received bytes while a payload arrives). */
  private pos = 0;
  /** Values still expected by each open container. */
  private readonly stack: number[] = [];
  /** End of a scanned top-level value whose last payload has not fully arrived yet, else -1. */
  private completeAt = -1;

  constructor(private readonly maxDepth = DEFAULT_DEPTH) {}

  /** The least number of bytes the value being scanned needs (grows while scanning). */
  get needed(): number {
    return this.completeAt >= 0 ? this.completeAt : this.pos;
  }

  /**
   * The offset just past the first complete top-level value in `buf[0, length)`, or -1 when more
   * bytes are needed. After taking the value, call `consumed(offset)`.
   */
  next(buf: Uint8Array, length: number): number {
    if (this.completeAt >= 0) return length >= this.completeAt ? this.completeAt : -1;
    for (;;) {
      if (this.pos >= length) return -1;
      const b = buf[this.pos]!;
      let advance = 1;
      let children = 0;
      if (b <= 0x7f || b >= 0xe0 || b === 0xc0 || b === 0xc2 || b === 0xc3) {
        // a single-byte value
      } else if (b <= 0x8f) children = (b & 0x0f) * 2;
      else if (b <= 0x9f) children = b & 0x0f;
      else if (b <= 0xbf) advance = 1 + (b & 0x1f);
      else if (FIXED[b] !== undefined) advance = 1 + FIXED[b]!;
      else {
        const sized = SIZED[b];
        if (!sized) throw new MsgpackError(`invalid type byte 0x${b.toString(16)} at byte ${this.pos}`);
        const [bytes, kind] = sized;
        if (this.pos + 1 + bytes > length) return -1;
        let n = 0;
        for (let i = 1; i <= bytes; i++) n = n * 256 + buf[this.pos + i]!;
        advance = 1 + bytes;
        if (kind === 'payload') advance += n;
        else if (kind === 'ext') advance += 1 + n;
        else children = kind === 'map' ? n * 2 : n;
      }
      this.pos += advance;
      if (children > 0) {
        if (this.stack.length >= this.maxDepth) throw new MsgpackError(`nesting deeper than ${this.maxDepth}`);
        this.stack.push(children);
        continue;
      }
      if (this.valueDone()) {
        if (this.pos <= length) return this.pos;
        this.completeAt = this.pos;
        return -1;
      }
    }
  }

  private valueDone(): boolean {
    while (this.stack.length) {
      const top = this.stack.length - 1;
      if (--this.stack[top]! > 0) return false;
      this.stack.pop();
    }
    return true;
  }

  /** Forgets the first `offset` bytes after a complete value was taken. */
  consumed(offset: number): void {
    if (this.stack.length || offset > this.pos) throw new MsgpackError('consumed() called in the middle of a value');
    this.pos -= offset;
    this.completeAt = -1;
  }

  reset(): void {
    this.pos = 0;
    this.stack.length = 0;
    this.completeAt = -1;
  }
}

// ------------------------------------------------------------------------------------------ encoding

class Writer {
  buf = Buffer.allocUnsafe(256);
  len = 0;

  ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.len + n));
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b;
  }

  typed16(type: number, n: number): void {
    this.ensure(3);
    this.buf[this.len] = type;
    this.buf.writeUInt16BE(n, this.len + 1);
    this.len += 3;
  }

  typed32(type: number, n: number): void {
    this.ensure(5);
    this.buf[this.len] = type;
    this.buf.writeUInt32BE(n, this.len + 1);
    this.len += 5;
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }
}

export interface EncodeOptions {
  /** Encode non-integer numbers as float32 instead of float64. */
  float32?: boolean;
}

function encodeBigint(w: Writer, n: bigint): void {
  w.ensure(9);
  if (n >= 0n) {
    if (n >= 1n << 64n) throw new MsgpackError('integer does not fit in 64 bits');
    w.buf[w.len] = 0xcf;
    w.buf.writeBigUInt64BE(n, w.len + 1);
  } else {
    if (n < -(1n << 63n)) throw new MsgpackError('integer does not fit in 64 bits');
    w.buf[w.len] = 0xd3;
    w.buf.writeBigInt64BE(n, w.len + 1);
  }
  w.len += 9;
}

function encodeInt(w: Writer, n: number): void {
  if (n >= 0) {
    if (n <= 0x7f) w.byte(n);
    else if (n <= 0xff) {
      w.byte(0xcc);
      w.byte(n);
    } else if (n <= 0xffff) w.typed16(0xcd, n);
    else if (n <= 0xffffffff) w.typed32(0xce, n);
    else encodeBigint(w, BigInt(n));
  } else if (n >= -32) w.byte(n + 0x100);
  else if (n >= -0x80) {
    w.byte(0xd0);
    w.byte(n + 0x100);
  } else if (n >= -0x8000) {
    w.ensure(3);
    w.buf[w.len] = 0xd1;
    w.buf.writeInt16BE(n, w.len + 1);
    w.len += 3;
  } else if (n >= -0x80000000) {
    w.ensure(5);
    w.buf[w.len] = 0xd2;
    w.buf.writeInt32BE(n, w.len + 1);
    w.len += 5;
  } else encodeBigint(w, BigInt(n));
}

/** Writes a length header: the fix form, then the 8-bit form (when the type has one), 16 and 32. */
function encodeLength(w: Writer, n: number, fix: number, fixMax: number, t8: number | null, t16: number, t32: number): void {
  if (n <= fixMax) w.byte(fix | n);
  else if (t8 !== null && n <= 0xff) {
    w.byte(t8);
    w.byte(n);
  } else if (n <= 0xffff) w.typed16(t16, n);
  else w.typed32(t32, n);
}

function encodeValue(w: Writer, v: unknown, opts: EncodeOptions, depth: number): void {
  if (depth > 512) throw new MsgpackError('value nested too deeply to encode');
  if (v === null || v === undefined) w.byte(0xc0);
  else if (v === false) w.byte(0xc2);
  else if (v === true) w.byte(0xc3);
  else if (typeof v === 'number') {
    if (Number.isSafeInteger(v)) encodeInt(w, v);
    else if (opts.float32) {
      w.ensure(5);
      w.buf[w.len] = 0xca;
      w.buf.writeFloatBE(v, w.len + 1);
      w.len += 5;
    } else {
      w.ensure(9);
      w.buf[w.len] = 0xcb;
      w.buf.writeDoubleBE(v, w.len + 1);
      w.len += 9;
    }
  } else if (typeof v === 'bigint') encodeBigint(w, v);
  else if (typeof v === 'string') {
    const data = Buffer.from(v, 'utf8');
    encodeLength(w, data.length, 0xa0, 31, 0xd9, 0xda, 0xdb);
    w.bytes(data);
  } else if (v instanceof Uint8Array) {
    if (v.length <= 0xff) {
      w.byte(0xc4);
      w.byte(v.length);
    } else if (v.length <= 0xffff) w.typed16(0xc5, v.length);
    else w.typed32(0xc6, v.length);
    w.bytes(v);
  } else if (v instanceof MsgpackExt) {
    const n = v.data.length;
    const fixed = n === 1 ? 0xd4 : n === 2 ? 0xd5 : n === 4 ? 0xd6 : n === 8 ? 0xd7 : n === 16 ? 0xd8 : 0;
    if (fixed) w.byte(fixed);
    else if (n <= 0xff) {
      w.byte(0xc7);
      w.byte(n);
    } else if (n <= 0xffff) w.typed16(0xc8, n);
    else w.typed32(0xc9, n);
    w.byte(v.type & 0xff);
    w.bytes(v.data);
  } else if (Array.isArray(v)) {
    encodeLength(w, v.length, 0x90, 15, null, 0xdc, 0xdd);
    for (const item of v) encodeValue(w, item, opts, depth + 1);
  } else if (v instanceof Map) {
    encodeLength(w, v.size, 0x80, 15, null, 0xde, 0xdf);
    for (const [k, item] of v) {
      encodeValue(w, k, opts, depth + 1);
      encodeValue(w, item, opts, depth + 1);
    }
  } else if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, item]) => item !== undefined);
    encodeLength(w, entries.length, 0x80, 15, null, 0xde, 0xdf);
    for (const [k, item] of entries) {
      encodeValue(w, k, opts, depth + 1);
      encodeValue(w, item, opts, depth + 1);
    }
  } else throw new MsgpackError(`cannot encode a ${typeof v}`);
}

/**
 * Encodes a value: integers in their smallest form (bigint for 64-bit), other numbers as float64,
 * strings as str, Uint8Array as bin, arrays, Maps and plain objects as maps, MsgpackExt as ext.
 */
export function encodeMsgpack(value: unknown, opts: EncodeOptions = {}): Buffer {
  const w = new Writer();
  encodeValue(w, value, opts, 0);
  return Buffer.from(w.buf.subarray(0, w.len));
}
