// A small protocol buffers wire-format reader (and a minimal writer for responses), enough for the
// telemetry payloads the intake decodes: OTLP, Prometheus remote write, Loki push and Datadog series.
// Unknown fields are skipped, so newer producers stay compatible.

export class ProtoError extends Error {}

export const WireType = { VARINT: 0, I64: 1, LEN: 2, SGROUP: 3, EGROUP: 4, I32: 5 } as const;

const TWO_32 = 4294967296;

export class ProtoReader {
  readonly buf: Buffer;
  pos: number;
  readonly end: number;
  private readonly view: DataView;

  constructor(buf: Uint8Array, start = 0, end = buf.length, view?: DataView) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
    this.end = end;
    this.view = view ?? new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  private need(n: number): void {
    if (this.pos + n > this.end) throw new ProtoError(`unexpected end of message at byte ${this.pos}`);
  }

  /** Reads a field tag; returns [field number, wire type]. */
  tag(): [number, number] {
    const t = this.uint32();
    const field = t >>> 3;
    if (field === 0) throw new ProtoError(`invalid field number 0 at byte ${this.pos}`);
    return [field, t & 7];
  }

  /** Raw 64-bit varint as [low 32 bits, high 32 bits] (both unsigned). */
  private varint64(): [number, number] {
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new ProtoError('truncated varint');
      const b = this.buf[this.pos++]!;
      if (i < 4) lo |= (b & 0x7f) << (7 * i);
      else if (i === 4) {
        lo |= (b & 0x0f) << 28;
        hi |= (b & 0x7f) >> 4;
      } else hi |= (b & 0x7f) << (7 * i - 32);
      if (b < 0x80) return [lo >>> 0, hi >>> 0];
    }
    throw new ProtoError('varint longer than 10 bytes');
  }

  /** uint32 / enum (the low 32 bits of the varint). */
  uint32(): number {
    // Fast path for one-byte values (tags, small enums, lengths).
    if (this.pos < this.end && this.buf[this.pos]! < 0x80) return this.buf[this.pos++]!;
    return this.varint64()[0];
  }

  /** int32 (negative values are sign-extended to ten bytes on the wire). */
  int32(): number {
    return this.varint64()[0] | 0;
  }

  /** sint32 (zigzag). */
  sint32(): number {
    const n = this.varint64()[0];
    return (n >>> 1) ^ -(n & 1);
  }

  /** uint64 as a number (exact below 2^53). */
  uint64(): number {
    const [lo, hi] = this.varint64();
    return hi * TWO_32 + lo;
  }

  /** int64 as a number (exact within ±2^53). */
  int64(): number {
    const [lo, hi] = this.varint64();
    if (hi & 0x80000000) return Number(BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo)));
    return hi * TWO_32 + lo;
  }

  /** int64 as a bigint. */
  int64Big(): bigint {
    const [lo, hi] = this.varint64();
    return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo));
  }

  bool(): boolean {
    const [lo, hi] = this.varint64();
    return lo !== 0 || hi !== 0;
  }

  fixed32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  float(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  /** fixed64 as a bigint (e.g. *_unix_nano timestamps). */
  fixed64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** fixed64 as a number (counts; exact below 2^53). */
  fixed64Number(): number {
    this.need(8);
    const lo = this.view.getUint32(this.pos, true);
    const hi = this.view.getUint32(this.pos + 4, true);
    this.pos += 8;
    return hi * TWO_32 + lo;
  }

  sfixed64(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  double(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  private length(): number {
    const [lo, hi] = this.varint64();
    if (hi !== 0 || lo > this.end - this.pos) throw new ProtoError(`length ${hi ? '> 4GB' : lo} exceeds the remaining ${this.end - this.pos} bytes`);
    return lo;
  }

  /** Length-delimited bytes (a view into the buffer, not a copy). */
  bytes(): Buffer {
    const n = this.length();
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  string(): string {
    const n = this.length();
    const s = this.buf.toString('utf8', this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  /** Lowercase hex of a bytes field (trace and span ids). */
  hex(): string {
    const n = this.length();
    const s = this.buf.toString('hex', this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  /** A reader over an embedded message. */
  message(): ProtoReader {
    const n = this.length();
    const sub = new ProtoReader(this.buf, this.pos, this.pos + n, this.view);
    this.pos += n;
    return sub;
  }

  /** Repeated fixed64 (packed or not) as numbers. */
  packedFixed64(wire: number, out: number[]): void {
    if (wire === WireType.I64) {
      out.push(this.fixed64Number());
      return;
    }
    this.expect(wire, WireType.LEN);
    const sub = this.message();
    if ((sub.end - sub.pos) % 8 !== 0) throw new ProtoError('packed fixed64 length is not a multiple of 8');
    while (!sub.done) out.push(sub.fixed64Number());
  }

  /** Repeated double (packed or not). */
  packedDouble(wire: number, out: number[]): void {
    if (wire === WireType.I64) {
      out.push(this.double());
      return;
    }
    this.expect(wire, WireType.LEN);
    const sub = this.message();
    if ((sub.end - sub.pos) % 8 !== 0) throw new ProtoError('packed double length is not a multiple of 8');
    while (!sub.done) out.push(sub.double());
  }

  /** Repeated uint64 varints (packed or not) as numbers. */
  packedUint64(wire: number, out: number[]): void {
    if (wire === WireType.VARINT) {
      out.push(this.uint64());
      return;
    }
    this.expect(wire, WireType.LEN);
    const sub = this.message();
    while (!sub.done) out.push(sub.uint64());
  }

  /** Repeated sint32 varints (packed or not). */
  packedSint32(wire: number, out: number[]): void {
    if (wire === WireType.VARINT) {
      out.push(this.sint32());
      return;
    }
    this.expect(wire, WireType.LEN);
    const sub = this.message();
    while (!sub.done) out.push(sub.sint32());
  }

  /** Repeated uint32 varints (packed or not). */
  packedUint32(wire: number, out: number[]): void {
    if (wire === WireType.VARINT) {
      out.push(this.uint32());
      return;
    }
    this.expect(wire, WireType.LEN);
    const sub = this.message();
    while (!sub.done) out.push(sub.uint32());
  }

  expect(wire: number, expected: number): void {
    if (wire !== expected) throw new ProtoError(`unexpected wire type ${wire} (expected ${expected}) at byte ${this.pos}`);
  }

  /** Skips a field's value. */
  skip(wire: number, field = 0): void {
    switch (wire) {
      case WireType.VARINT:
        this.varint64();
        return;
      case WireType.I64:
        this.need(8);
        this.pos += 8;
        return;
      case WireType.LEN: {
        // length() advances pos past the length prefix, so it must be read first.
        const n = this.length();
        this.pos += n;
        return;
      }
      case WireType.I32:
        this.need(4);
        this.pos += 4;
        return;
      case WireType.SGROUP: {
        // Deprecated groups: skip nested fields until the matching end-group tag.
        for (;;) {
          if (this.done) throw new ProtoError('unterminated group');
          const [f, w] = this.tag();
          if (w === WireType.EGROUP) {
            if (f !== field) throw new ProtoError('mismatched end group');
            return;
          }
          this.skip(w, f);
        }
      }
      default:
        throw new ProtoError(`invalid wire type ${wire} at byte ${this.pos}`);
    }
  }
}

/** Minimal writer used to encode small response messages. */
export class ProtoWriter {
  private bytes: number[] = [];

  private varint(n: number | bigint): void {
    let v = BigInt.asUintN(64, BigInt(n));
    while (v >= 0x80n) {
      this.bytes.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.bytes.push(Number(v));
  }

  private tag(field: number, wire: number): void {
    this.varint((field << 3) | wire);
  }

  uint(field: number, n: number | bigint): this {
    this.tag(field, WireType.VARINT);
    this.varint(n);
    return this;
  }

  string(field: number, s: string): this {
    return this.raw(field, Buffer.from(s, 'utf8'));
  }

  raw(field: number, data: Uint8Array): this {
    this.tag(field, WireType.LEN);
    this.varint(data.length);
    for (const b of data) this.bytes.push(b);
    return this;
  }

  message(field: number, w: ProtoWriter): this {
    return this.raw(field, w.finish());
  }

  finish(): Buffer {
    return Buffer.from(this.bytes);
  }
}
