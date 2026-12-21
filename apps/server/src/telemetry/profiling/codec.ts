// Compact encoding of profile samples: (stack id, value) pairs sorted by stack id, stored as
//   varint(count), then per pair varint(id - previous id) and zigzag varint(value).
// Values are rounded to integers (nanoseconds, bytes, counts). Plain-number arithmetic keeps
// values exact up to 2^52, which covers years of CPU time per stack.

function writeVarint(out: Uint8Array, pos: number, v: number): number {
  while (v >= 0x80) {
    out[pos++] = (v % 0x80) | 0x80;
    v = Math.floor(v / 0x80);
  }
  out[pos++] = v;
  return pos;
}

const zigzag = (v: number) => (v >= 0 ? v * 2 : -v * 2 - 1);
const unzigzag = (z: number) => (z % 2 === 0 ? z / 2 : -(z + 1) / 2);

/** Encodes pairs; `ids` must be ascending. Zero values are skipped. */
export function encodePairs(ids: ArrayLike<number>, values: ArrayLike<number>): Uint8Array {
  const n = ids.length;
  const out = new Uint8Array(10 + n * 18);
  let count = 0;
  for (let i = 0; i < n; i++) if (Math.round(values[i]!) !== 0) count++;
  let pos = writeVarint(out, 0, count);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.round(values[i]!);
    if (v === 0) continue;
    const id = ids[i]!;
    pos = writeVarint(out, pos, id - prev);
    pos = writeVarint(out, pos, zigzag(v));
    prev = id;
  }
  return out.slice(0, pos);
}

/** Encodes a stack id → value map. */
export function encodeMap(map: Map<number, number>): Uint8Array {
  const ids = [...map.keys()].sort((a, b) => a - b);
  const values = ids.map((id) => map.get(id)!);
  return encodePairs(ids, values);
}

export class CodecError extends Error {}

/**
 * Decodes pairs and adds `value * scale` into `into`. Returns the number of pairs and the sum of
 * the (unscaled) values.
 */
export function decodeInto(buf: Uint8Array, into: Map<number, number>, scale = 1): { pairs: number; total: number } {
  const end = buf.length;
  let pos = 0;
  const read = (): number => {
    let result = 0;
    let mul = 1;
    for (;;) {
      if (pos >= end) throw new CodecError('truncated profile data');
      const b = buf[pos++]!;
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 0x80;
    }
  };
  const count = read();
  let id = 0;
  let total = 0;
  for (let i = 0; i < count; i++) {
    id += read();
    const v = unzigzag(read());
    total += v;
    const cur = into.get(id);
    into.set(id, cur === undefined ? v * scale : cur + v * scale);
  }
  return { pairs: count, total };
}

/** Decodes pairs into parallel arrays (ascending ids). */
export function decodePairs(buf: Uint8Array): { ids: number[]; values: number[] } {
  const map = new Map<number, number>();
  decodeInto(buf, map);
  return { ids: [...map.keys()], values: [...map.values()] };
}
