// Snappy decompression: the raw block format (Prometheus remote write, Loki push, OTLP with
// Content-Encoding: snappy) and the framing format (Content-Encoding: x-snappy-framed).
//
// Block format: a varint with the uncompressed length, then elements whose tag byte's low two bits
// select a literal (00) or a back-reference copy with a 1-, 2- or 4-byte offset (01, 10, 11).

export class SnappyError extends Error {}
export class SnappyTooLargeError extends SnappyError {}

/** Uncompressed length announced by a snappy block. */
export function snappyLength(input: Uint8Array): number {
  let len = 0;
  for (let i = 0, shift = 0; i < 5; i++, shift += 7) {
    if (i >= input.length) throw new SnappyError('truncated snappy length header');
    const b = input[i]!;
    len += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) return len;
  }
  throw new SnappyError('invalid snappy length header');
}

export function snappyDecompress(input: Uint8Array, maxOutput: number): Buffer {
  let pos = 0;
  let len = 0;
  for (let shift = 0; ; shift += 7) {
    if (pos >= input.length || shift > 28) throw new SnappyError('invalid snappy length header');
    const b = input[pos++]!;
    len += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) break;
  }
  const corrupt = (why: string) => new SnappyError(`corrupt snappy data: ${why}`);
  // No element expands more than 64 bytes from 3 input bytes, so a larger announced length is corrupt.
  if (len > Math.ceil((input.length - pos) / 3) * 64) throw corrupt(`announced length ${len} cannot come from ${input.length} bytes`);
  if (len > maxOutput) throw new SnappyTooLargeError(`snappy payload expands to ${len} bytes (limit ${maxOutput})`);
  const out = Buffer.allocUnsafe(len);
  let op = 0;

  while (pos < input.length) {
    const tag = input[pos++]!;
    let n: number;
    let offset: number;
    switch (tag & 3) {
      case 0: {
        n = tag >>> 2;
        if (n >= 60) {
          const extra = n - 59;
          if (pos + extra > input.length) throw corrupt('truncated literal length');
          n = 0;
          for (let i = 0; i < extra; i++) n += input[pos + i]! * 2 ** (8 * i);
          pos += extra;
        }
        n += 1;
        if (pos + n > input.length) throw corrupt('literal runs past the input');
        if (op + n > len) throw corrupt('literal runs past the announced length');
        out.set(input.subarray(pos, pos + n), op);
        pos += n;
        op += n;
        continue;
      }
      case 1:
        if (pos + 1 > input.length) throw corrupt('truncated copy');
        n = 4 + ((tag >>> 2) & 7);
        offset = ((tag >>> 5) << 8) | input[pos]!;
        pos += 1;
        break;
      case 2:
        if (pos + 2 > input.length) throw corrupt('truncated copy');
        n = (tag >>> 2) + 1;
        offset = input[pos]! | (input[pos + 1]! << 8);
        pos += 2;
        break;
      default:
        if (pos + 4 > input.length) throw corrupt('truncated copy');
        n = (tag >>> 2) + 1;
        offset = (input[pos]! | (input[pos + 1]! << 8) | (input[pos + 2]! << 16) | (input[pos + 3]! << 24)) >>> 0;
        pos += 4;
    }
    if (offset === 0 || offset > op) throw corrupt('copy offset out of range');
    if (op + n > len) throw corrupt('copy runs past the announced length');
    if (offset >= n) {
      out.copyWithin(op, op - offset, op - offset + n);
      op += n;
    } else {
      // Overlapping copy repeats the last `offset` bytes.
      for (let i = 0; i < n; i++, op++) out[op] = out[op - offset]!;
    }
  }
  if (op !== len) throw corrupt(`decoded ${op} of ${len} bytes`);
  return out;
}

const STREAM_ID = Buffer.from([0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59]);

export function isSnappyFramed(input: Uint8Array): boolean {
  return input.length >= STREAM_ID.length && STREAM_ID.equals(input.subarray(0, STREAM_ID.length));
}

let crcTable: Uint32Array | null = null;

/** CRC-32C (Castagnoli), used by the snappy framing format. */
export function crc32c(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function maskedCrc32c(data: Uint8Array): number {
  const c = crc32c(data);
  return (((c >>> 15) | (c << 17)) + 0xa282ead8) >>> 0;
}

/** Decodes the snappy framing format (stream identifier, then compressed/uncompressed chunks). */
export function snappyFramedDecompress(input: Uint8Array, maxOutput: number): Buffer {
  const parts: Buffer[] = [];
  let total = 0;
  let pos = 0;
  while (pos < input.length) {
    if (pos + 4 > input.length) throw new SnappyError('truncated snappy frame header');
    const type = input[pos]!;
    const len = input[pos + 1]! | (input[pos + 2]! << 8) | (input[pos + 3]! << 16);
    pos += 4;
    if (pos + len > input.length) throw new SnappyError('truncated snappy frame');
    const chunk = input.subarray(pos, pos + len);
    pos += len;
    if (type === 0xff) {
      if (len !== 6 || Buffer.from(chunk).toString('latin1') !== 'sNaPpY') throw new SnappyError('invalid snappy stream identifier');
    } else if (type === 0x00 || type === 0x01) {
      if (len < 4) throw new SnappyError('snappy frame too short');
      const crc = (chunk[0]! | (chunk[1]! << 8) | (chunk[2]! << 16) | (chunk[3]! << 24)) >>> 0;
      const data = chunk.subarray(4);
      const plain = type === 0x00 ? snappyDecompress(data, Math.min(65_536, maxOutput - total)) : Buffer.from(data);
      if (maskedCrc32c(plain) !== crc) throw new SnappyError('snappy frame checksum mismatch');
      total += plain.length;
      if (total > maxOutput) throw new SnappyTooLargeError(`snappy stream expands beyond ${maxOutput} bytes`);
      parts.push(plain);
    } else if (type <= 0x7f) {
      throw new SnappyError(`unsupported snappy frame type 0x${type.toString(16)}`);
    }
    // 0x80–0xfe: padding and reserved skippable frames.
  }
  return Buffer.concat(parts, total);
}

/** Block or framed, detected from the stream identifier. */
export function snappyDecode(input: Uint8Array, maxOutput: number): Buffer {
  return isSnappyFramed(input) ? snappyFramedDecompress(input, maxOutput) : snappyDecompress(input, maxOutput);
}
