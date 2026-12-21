import { describe, expect, it } from 'vitest';
import {
  MsgpackError,
  MsgpackExt,
  MsgpackFramer,
  MsgpackReader,
  MsgpackTruncatedError,
  decodeMsgpack,
  decodeMsgpackSequence,
  encodeMsgpack,
} from '../src/telemetry/wire/msgpack';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const be16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const be32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

describe('msgpack decoding: every type', () => {
  const cases: Array<[string, Buffer, unknown]> = [
    ['positive fixint', hex('00'), 0],
    ['positive fixint max', hex('7f'), 127],
    ['negative fixint', hex('ff'), -1],
    ['negative fixint min', hex('e0'), -32],
    ['nil', hex('c0'), null],
    ['false', hex('c2'), false],
    ['true', hex('c3'), true],
    ['uint8', hex('cc ff'), 255],
    ['uint16', hex('cd ffff'), 65535],
    ['uint32', hex('ce ffffffff'), 4294967295],
    ['uint64 small', hex('cf 0000000000000001'), 1],
    ['uint64 2^53-1', hex('cf 001fffffffffffff'), Number.MAX_SAFE_INTEGER],
    ['uint64 2^53', hex('cf 0020000000000000'), 2n ** 53n],
    ['uint64 max', hex('cf ffffffffffffffff'), 2n ** 64n - 1n],
    ['int8', hex('d0 80'), -128],
    ['int16', hex('d1 8000'), -32768],
    ['int32', hex('d2 80000000'), -2147483648],
    ['int64 -1', hex('d3 ffffffffffffffff'), -1],
    ['int64 -2^53', hex('d3 ffe0000000000000'), -(2 ** 53)],
    ['int64 min', hex('d3 8000000000000000'), -(2n ** 63n)],
    ['int64 positive', hex('d3 0000000100000000'), 4294967296],
    ['float32', hex('ca 3fc00000'), 1.5],
    ['float64', hex('cb 400921fb54442d18'), Math.PI],
    ['fixstr', hex('a3 616263'), 'abc'],
    ['fixstr empty', hex('a0'), ''],
    ['str8', hex('d9 03 616263'), 'abc'],
    ['str16', Buffer.concat([hex('da'), be16(300), Buffer.alloc(300, 0x61)]), 'a'.repeat(300)],
    ['str32', Buffer.concat([hex('db'), be32(70_000), Buffer.alloc(70_000, 0x62)]), 'b'.repeat(70_000)],
    ['utf8 string', Buffer.concat([hex('a6'), Buffer.from('日本')]), '日本'],
    ['fixarray', hex('93 01 02 03'), [1, 2, 3]],
    ['array16', Buffer.concat([hex('dc'), be16(2), hex('c3 c2')]), [true, false]],
    ['array32', Buffer.concat([hex('dd'), be32(1), hex('c0')]), [null]],
    ['fixmap', hex('82 a1 61 01 a1 62 92 02 03'), { a: 1, b: [2, 3] }],
    ['map16', Buffer.concat([hex('de'), be16(1), hex('a1 6b a1 76')]), { k: 'v' }],
    ['map32', Buffer.concat([hex('df'), be32(1), hex('a1 6b c0')]), { k: null }],
    ['map with integer and nil keys', hex('82 01 a1 61 c0 a1 62'), { 1: 'a', null: 'b' }],
  ];
  for (const [name, bytes, expected] of cases) {
    it(name, () => {
      expect(decodeMsgpack(bytes)).toEqual(expected);
    });
  }

  it('bin8/16/32 decode to buffers', () => {
    expect(decodeMsgpack(hex('c4 02 0102'))).toEqual(Buffer.from([1, 2]));
    expect(decodeMsgpack(Buffer.concat([hex('c5'), be16(3), hex('010203')]))).toEqual(Buffer.from([1, 2, 3]));
    expect(decodeMsgpack(Buffer.concat([hex('c6'), be32(1), hex('ff')]))).toEqual(Buffer.from([0xff]));
  });

  it('fixext and ext types keep their type and data', () => {
    const exts: Array<[string, number, number]> = [
      ['d4 05 aa', 5, 1],
      ['d5 05 aaaa', 5, 2],
      ['d6 ff aaaaaaaa', -1, 4],
      ['d7 00 aaaaaaaaaaaaaaaa', 0, 8],
      [`d8 7f ${'aa'.repeat(16)}`, 127, 16],
      ['c7 03 80 aaaaaa', -128, 3],
      [`c8 0100 01 ${'aa'.repeat(256)}`, 1, 256],
      ['c9 00000002 02 aaaa', 2, 2],
    ];
    for (const [bytes, type, len] of exts) {
      const v = decodeMsgpack(hex(bytes)) as MsgpackExt;
      expect(v).toBeInstanceOf(MsgpackExt);
      expect(v.type).toBe(type);
      expect(v.data.length).toBe(len);
      expect([...v.data].every((b) => b === 0xaa)).toBe(true);
    }
  });

  it('does not let a "__proto__" key replace the prototype', () => {
    const v = decodeMsgpack(hex('81 a9 5f5f70726f746f5f5f 81 a1 78 01')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.keys(v)).toEqual(['__proto__']);
    expect((v as { x?: number }).x).toBeUndefined();
    expect(({} as { x?: number }).x).toBeUndefined();
  });

  it('round-trips through the encoder', () => {
    const value = {
      service: 'checkout',
      ints: [0, 127, 128, 255, 256, 65535, 65536, 4294967295, 4294967296, -1, -32, -33, -128, -129, -32768, -32769, -2147483648, -2147483649],
      big: 18446744073709551615n,
      neg: -9223372036854775808n,
      float: 0.25,
      nested: { deep: [[[{ ok: true, none: null }]]] },
      long: 'x'.repeat(40_000),
      bin: Buffer.from('bytes'),
      ext: new MsgpackExt(0, Buffer.from([0, 0, 0, 1, 0, 0, 0, 2])),
      map: new Map<unknown, unknown>([['a', 1]]),
    };
    const decoded = decodeMsgpack(encodeMsgpack(value)) as Record<string, unknown>;
    expect(decoded).toEqual({ ...value, map: { a: 1 } });
    expect(encodeMsgpack(1.5, { float32: true })).toEqual(hex('ca 3fc00000'));
    expect(encodeMsgpack('a'.repeat(40))[0]).toBe(0xd9);
    expect(encodeMsgpack(new Array(16).fill(0))[0]).toBe(0xdc);
  });

  it('decodes repeated short strings exactly, ASCII or not, past the cache size', () => {
    const names = ['env', 'énv', 'e\u0000v', 'ÿ', '', '日本', 'x'.repeat(16), 'x'.repeat(17), ...Array.from({ length: 40 }, (_, i) => `k${String(i).padStart(3, '0')}`)];
    const value = Object.fromEntries(names.map((n, i) => [n, names[(i + 1) % names.length]]));
    for (let round = 0; round < 3; round++) expect(decodeMsgpack(encodeMsgpack(value))).toEqual(value);
    // Invalid UTF-8 decodes to U+FFFD every time: {"\xff": "\xff"}
    for (let round = 0; round < 2; round++) expect(decodeMsgpack(hex('81 a1 ff a1 ff'))).toEqual({ '\ufffd': '\ufffd' });
    expect(decodeMsgpack(hex('82 a1 61 a1 ff a1 ff a1 61'))).toEqual({ a: '\ufffd', '\ufffd': 'a' });
  });
});

describe('msgpack decoding: malformed input and limits', () => {
  it('rejects the never-used type byte', () => {
    expect(() => decodeMsgpack(hex('c1'))).toThrow(MsgpackError);
  });

  it('reports every truncation as truncated', () => {
    const full = encodeMsgpack({ a: [1, 'two', 3.5, null, Buffer.from('x')], big: 2n ** 60n, s: 'y'.repeat(300), e: new MsgpackExt(3, Buffer.alloc(5)) });
    for (let n = 0; n < full.length; n++) {
      expect(() => decodeMsgpack(full.subarray(0, n)), `prefix of ${n} bytes`).toThrow(MsgpackTruncatedError);
    }
    expect(() => decodeMsgpack(full)).not.toThrow();
  });

  it('rejects trailing bytes', () => {
    expect(() => decodeMsgpack(hex('01 02'))).toThrow(/unexpected bytes/);
  });

  it('checks declared lengths before allocating', () => {
    expect(() => decodeMsgpack(hex('dd ffffffff 01'))).toThrow(MsgpackTruncatedError);
    expect(() => decodeMsgpack(hex('df ffffffff 01 01'))).toThrow(MsgpackTruncatedError);
    expect(() => decodeMsgpack(hex('db ffffffff 61'))).toThrow(MsgpackError);
    expect(() => decodeMsgpack(hex('c6 7fffffff 00'))).toThrow(MsgpackError);
  });

  it('limits nesting depth', () => {
    const deep = Buffer.concat([Buffer.alloc(65, 0x91), hex('01')]);
    expect(() => decodeMsgpack(deep)).toThrow(/nesting deeper than 64/);
    expect(decodeMsgpack(deep, { maxDepth: 70 })).toBeDefined();
  });

  it('limits elements and value sizes', () => {
    expect(() => decodeMsgpack(encodeMsgpack(new Array(100).fill(1)), { maxElements: 99 })).toThrow(/more than 99 elements/);
    expect(() => decodeMsgpack(encodeMsgpack([[1, 2], [3, 4]]), { maxElements: 5 })).toThrow(/elements/);
    expect(decodeMsgpack(encodeMsgpack([[1, 2], [3, 4]]), { maxElements: 6 })).toEqual([[1, 2], [3, 4]]);
    expect(() => decodeMsgpack(encodeMsgpack('z'.repeat(100)), { maxBytes: 99 })).toThrow(/limit/);
  });

  it('rejects container map keys', () => {
    expect(() => decodeMsgpack(hex('81 90 01'))).toThrow(/map key/);
  });

  it('decodes sequences and walks top-level arrays', () => {
    expect(decodeMsgpackSequence(Buffer.concat([encodeMsgpack([1, { a: 2 }]), encodeMsgpack('x'), encodeMsgpack(null)]))).toEqual([[1, { a: 2 }], 'x', null]);
    const r = new MsgpackReader(encodeMsgpack([[1], [2], [3]]));
    expect(r.arrayHeader()).toBe(3);
    expect([r.value(), r.value(), r.value()]).toEqual([[1], [2], [3]]);
    expect(r.done).toBe(true);
    expect(new MsgpackReader(encodeMsgpack({ a: 1 })).arrayHeader()).toBeNull();
  });
});

describe('msgpack framing', () => {
  const values = [
    ['tag', 1_700_000_000, { log: 'hello', n: [1, 2, 3] }],
    { big: Buffer.alloc(70_000, 1), ext: new MsgpackExt(0, Buffer.alloc(8)) },
    'plain',
    [],
    {},
    42,
    ['x'.repeat(300), new Map([[1, 2]])],
  ];
  const stream = Buffer.concat(values.map((v) => encodeMsgpack(v)));
  const ends: number[] = [];
  {
    const r = new MsgpackReader(stream);
    while (!r.done) {
      r.value();
      ends.push(r.pos);
    }
  }

  function frame(chunks: Buffer[]): number[] {
    const framer = new MsgpackFramer();
    const found: number[] = [];
    const buf = Buffer.alloc(stream.length);
    let len = 0;
    let start = 0;
    for (const chunk of chunks) {
      chunk.copy(buf, len);
      len += chunk.length;
      for (;;) {
        const end = framer.next(buf.subarray(start), len - start);
        if (end < 0) break;
        found.push(start + end);
        framer.consumed(end);
        start += end;
      }
    }
    return found;
  }

  it('finds value boundaries in one chunk', () => {
    expect(frame([stream])).toEqual(ends);
  });

  it('finds the same boundaries when bytes arrive one at a time', () => {
    const bytes: Buffer[] = [];
    for (let i = 0; i < stream.length; i++) bytes.push(stream.subarray(i, i + 1));
    expect(frame(bytes)).toEqual(ends);
  });

  it('finds the same boundaries with random chunking', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 20; round++) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < stream.length; ) {
        const n = 1 + Math.floor(rand() * 5000);
        chunks.push(stream.subarray(i, i + n));
        i += n;
      }
      expect(frame(chunks)).toEqual(ends);
    }
  });

  it('reports how many bytes a large value needs before it arrives', () => {
    const framer = new MsgpackFramer();
    const big = encodeMsgpack(['tag', Buffer.alloc(1_000_000)]);
    expect(framer.next(big, 100)).toBe(-1);
    expect(framer.needed).toBe(big.length);
    expect(framer.next(big, big.length)).toBe(big.length);
  });

  it('rejects invalid type bytes and deep nesting', () => {
    expect(() => new MsgpackFramer().next(hex('c1'), 1)).toThrow(MsgpackError);
    expect(() => new MsgpackFramer(3).next(Buffer.alloc(10, 0x91), 10)).toThrow(/nesting/);
  });
});

describe('msgpack reader: raw payloads and skipping', () => {
  it('reads string and binary payloads without decoding them, and consumes nothing for other types', () => {
    const buf = Buffer.concat([encodeMsgpack('PING'), encodeMsgpack(Buffer.from([1, 2, 3])), encodeMsgpack('x'.repeat(300)), encodeMsgpack(7)]);
    const r = new MsgpackReader(buf);
    expect(r.bytes()).toEqual(Buffer.from('PING'));
    expect(r.bytes()).toEqual(Buffer.from([1, 2, 3]));
    expect(r.bytes()?.toString()).toBe('x'.repeat(300));
    const at = r.pos;
    expect(r.bytes()).toBeNull();
    expect(r.pos).toBe(at);
    expect(r.value()).toBe(7);
    expect(() => r.bytes()).toThrow(MsgpackTruncatedError);
    // Strings that are not UTF-8 come back as they are.
    expect(new MsgpackReader(hex('a2 ff fe')).bytes()).toEqual(hex('ff fe'));
    expect(() => new MsgpackReader(hex('da 00 05 61')).bytes()).toThrow(MsgpackTruncatedError);
  });

  it('skips nested values of every type and lands on the next value', () => {
    const nested = {
      list: [1, -200, 3.5, 'str', Buffer.from([9]), null, true, { deep: [[[]]] }],
      big: 2n ** 63n,
      ext: new MsgpackExt(5, Buffer.alloc(20)),
      fixext: new MsgpackExt(0, Buffer.alloc(8)),
      long: 'y'.repeat(70_000),
      array16: Array(20).fill(1),
    };
    const r = new MsgpackReader(Buffer.concat([encodeMsgpack(nested), encodeMsgpack('next')]));
    r.skip();
    expect(r.value()).toBe('next');
    expect(r.done).toBe(true);
  });

  it('checks nesting, declared sizes and payload limits while skipping, but not the element limit', () => {
    const deep = Buffer.concat([Buffer.alloc(10, 0x91), hex('00')]);
    expect(() => new MsgpackReader(deep, 0, deep.length, { maxDepth: 5 }).skip()).toThrow('nesting deeper than 5');
    const r = new MsgpackReader(deep);
    r.skip();
    expect(r.done).toBe(true);
    expect(() => new MsgpackReader(hex('dc ff ff 01 02')).skip()).toThrow(MsgpackTruncatedError);
    expect(() => new MsgpackReader(hex('92 01')).skip()).toThrow(MsgpackTruncatedError);
    expect(() => new MsgpackReader(hex('c1')).skip()).toThrow('invalid type byte 0xc1');
    expect(() => new MsgpackReader(encodeMsgpack('z'.repeat(100)), 0, undefined, { maxBytes: 50 }).skip()).toThrow('exceeds the 50-byte limit');
    const many = encodeMsgpack(Array(1000).fill(0));
    const limited = new MsgpackReader(many, 0, many.length, { maxElements: 10 });
    limited.skip();
    expect(limited.done).toBe(true);
    expect(() => new MsgpackReader(many, 0, many.length, { maxElements: 10 }).value()).toThrow('more than 10 elements');
  });
});
