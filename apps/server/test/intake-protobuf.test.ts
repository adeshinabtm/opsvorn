import { describe, expect, it } from 'vitest';
import { decodeLogsProto, decodeMetricsProto, decodeTracesProto, encodeExportResponse, encodeRpcStatus } from '../src/telemetry/intake/otlp-proto';
import { ProtoError, ProtoReader, WireType } from '../src/telemetry/intake/protobuf';
import { crc32c, SnappyError, SnappyTooLargeError, snappyDecode, snappyDecompress, snappyFramedDecompress, snappyLength } from '../src/telemetry/intake/snappy';
import { cat, nanos, otlp, pb, snappyCompress, snappyFrame } from './intake-helpers';

describe('protobuf reader', () => {
  it('reads varints, zigzag, fixed-width and length-delimited fields', () => {
    const buf = cat(
      pb.uint(1, 150),
      pb.uint(2, -2), // int32/int64 negative: ten bytes on the wire
      pb.uint(3, 2n ** 40n + 5n),
      pb.sint(4, -3),
      pb.fixed32(5, 0xdeadbeef),
      pb.fixed64(6, 1_700_000_000_123_456_789n),
      pb.double(7, -12.5),
      pb.string(8, 'héllo'),
      pb.msg(9, pb.uint(1, 7)),
      pb.uint(10, true),
    );
    const r = new ProtoReader(buf);
    const seen: Record<number, unknown> = {};
    while (!r.done) {
      const [f, w] = r.tag();
      if (f === 1) seen[1] = r.uint32();
      else if (f === 2) seen[2] = r.int64();
      else if (f === 3) seen[3] = r.uint64();
      else if (f === 4) seen[4] = r.sint32();
      else if (f === 5) seen[5] = r.fixed32();
      else if (f === 6) seen[6] = r.fixed64();
      else if (f === 7) seen[7] = r.double();
      else if (f === 8) seen[8] = r.string();
      else if (f === 9) {
        const sub = r.message();
        sub.tag();
        seen[9] = sub.uint32();
      } else if (f === 10) seen[10] = r.bool();
      else r.skip(w, f);
    }
    expect(seen).toEqual({
      1: 150,
      2: -2,
      3: 2 ** 40 + 5,
      4: -3,
      5: 0xdeadbeef,
      6: 1_700_000_000_123_456_789n,
      7: -12.5,
      8: 'héllo',
      9: 7,
      10: true,
    });
    const neg = new ProtoReader(pb.uint(1, -1));
    neg.tag();
    expect(neg.int32()).toBe(-1);
  });

  it('reads packed and unpacked repeated fields', () => {
    const buf = cat(pb.packedDouble(1, [0.5, 1, 2.5]), pb.double(1, 10), pb.packedFixed64(2, [1, 2, 3]), pb.fixed64(2, 4), pb.packedUint(3, [1, 300, 70000]), pb.packedSint(4, [-1, 2, -300]));
    const r = new ProtoReader(buf);
    const doubles: number[] = [];
    const fixed: number[] = [];
    const uints: number[] = [];
    const sints: number[] = [];
    while (!r.done) {
      const [f, w] = r.tag();
      if (f === 1) r.packedDouble(w, doubles);
      else if (f === 2) r.packedFixed64(w, fixed);
      else if (f === 3) r.packedUint64(w, uints);
      else if (f === 4) r.packedSint32(w, sints);
    }
    expect(doubles).toEqual([0.5, 1, 2.5, 10]);
    expect(fixed).toEqual([1, 2, 3, 4]);
    expect(uints).toEqual([1, 300, 70000]);
    expect(sints).toEqual([-1, 2, -300]);
  });

  it('skips unknown fields of every wire type, including groups', () => {
    const group = Buffer.from([(9 << 3) | WireType.SGROUP, (1 << 3) | 0, 5, (9 << 3) | WireType.EGROUP]);
    const buf = cat(pb.uint(20, 1), pb.fixed32(21, 1), pb.fixed64(22, 1), pb.string(23, 'x'), group, pb.string(1, 'kept'));
    const r = new ProtoReader(buf);
    let kept = '';
    while (!r.done) {
      const [f, w] = r.tag();
      if (f === 1) kept = r.string();
      else r.skip(w, f);
    }
    expect(kept).toBe('kept');
  });

  it('rejects truncated and malformed input', () => {
    const truncated = pb.string(1, 'hello').subarray(0, 4);
    const r = new ProtoReader(truncated);
    r.tag();
    expect(() => r.string()).toThrow(ProtoError);
    expect(() => new ProtoReader(Buffer.from([0x80, 0x80])).uint64()).toThrow(/truncated varint/);
    expect(() => new ProtoReader(Buffer.from([0x00])).tag()).toThrow(/field number 0/);
    expect(() => new ProtoReader(Buffer.from([0x01, 0x02])).fixed64()).toThrow(ProtoError);
    // An OTLP request that is not protobuf at all.
    expect(() => decodeTracesProto(Buffer.from('{"resourceSpans":[]}'))).toThrow(ProtoError);
  });
});

describe('snappy', () => {
  const text = Buffer.from('The quick brown fox jumps over the lazy dog. '.repeat(400) + 'tail');

  it('round-trips block-format data with literals and (overlapping) copies', () => {
    const random = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 251));
    const runs = Buffer.concat([Buffer.alloc(5000, 0x61), Buffer.from('xyz'), Buffer.alloc(3000, 0x62)]);
    for (const input of [text, random, runs, Buffer.alloc(0), Buffer.from('a')]) {
      const compressed = snappyCompress(input);
      expect(snappyLength(compressed)).toBe(input.length);
      expect(snappyDecompress(compressed, 1 << 20).equals(input)).toBe(true);
      expect(snappyDecompress(snappyCompress(input, { literalsOnly: true }), 1 << 20).equals(input)).toBe(true);
    }
    expect(snappyCompress(text).length).toBeLessThan(text.length / 10);
  });

  it('decodes a hand-built block with every element type', () => {
    // literal "abcd", copy-1 (len 4, off 4), copy-2 (len 2, off 3), copy-4 (len 3, off 10), overlapping copy-1 (len 5, off 1)
    const block = Buffer.from([18, 3 << 2, 0x61, 0x62, 0x63, 0x64, 0x01, 0x04, 0x02 | (1 << 2), 0x03, 0x00, 0x03 | (2 << 2), 0x0a, 0, 0, 0, 0x01 | (1 << 2), 0x01]);
    expect(snappyDecompress(block, 100).toString()).toBe('abcdabcdbcabcccccc');
    // A literal with a two-byte length (tag 61).
    const long = Buffer.alloc(300, 0x7a);
    expect(snappyDecompress(Buffer.from([0xac, 0x02, 61 << 2, 299 & 0xff, 299 >> 8, ...long]), 1000).equals(long)).toBe(true);
  });

  it('verifies the CRC-32C check value and decodes the framing format', () => {
    expect(crc32c(Buffer.from('123456789'))).toBe(0xe3069283);
    const big = Buffer.concat([text, Buffer.alloc(100_000, 7)]);
    expect(snappyFramedDecompress(snappyFrame(big), 1 << 20).equals(big)).toBe(true);
    expect(snappyDecode(snappyFrame(text, { uncompressed: true }), 1 << 20).equals(text)).toBe(true);
    expect(snappyDecode(snappyCompress(text), 1 << 20).equals(text)).toBe(true);
    const corrupted = snappyFrame(text);
    corrupted[14] ^= 0xff; // first CRC byte of the first chunk
    expect(() => snappyFramedDecompress(corrupted, 1 << 20)).toThrow(/checksum/);
  });

  it('rejects corrupt data and enforces the output limit', () => {
    expect(() => snappyDecompress(Buffer.from([5, 0x01, 0x01]), 100)).toThrow(SnappyError); // copy before any output
    expect(() => snappyDecompress(Buffer.from([5, 0 << 2, 0x61]), 100)).toThrow(/decoded 1 of 5/);
    expect(() => snappyDecompress(Buffer.from([2, 4 << 2, 1, 2]), 100)).toThrow(SnappyError); // literal past input
    expect(() => snappyDecompress(snappyCompress(text), 1000)).toThrow(SnappyTooLargeError);
    expect(() => snappyFramedDecompress(snappyFrame(text), 1000)).toThrow(SnappyTooLargeError);
  });
});

describe('OTLP protobuf decoders', () => {
  const traceId = '5b8efff798038103d269b633813fc60c';
  const spanId = 'eee19b7ec3c1b174';

  it('decodes ExportTraceServiceRequest', () => {
    const span = cat(
      pb.hex(1, traceId),
      pb.hex(2, spanId),
      pb.string(3, 'rojo=00f067aa0ba902b7'),
      pb.hex(4, 'eee19b7ec3c1b173'),
      pb.string(5, 'GET /users/:id'),
      pb.uint(6, 2),
      pb.fixed64(7, nanos(1_700_000_000_000) + 123_456n),
      pb.fixed64(8, nanos(1_700_000_000_250)),
      otlp.attrs(9, { 'http.method': 'GET', 'http.status_code': 200, retry: true, ratio: 0.5, list: ['a', 1], nested: { a: 'b' }, raw: Buffer.from([1, 2]) }),
      pb.msg(11, pb.fixed64(1, nanos(1_700_000_000_100)), pb.string(2, 'exception'), otlp.attrs(3, { 'exception.message': 'boom' })),
      pb.msg(13, pb.hex(1, '0af7651916cd43dd8448eb211c80319c'), pb.hex(2, 'b7ad6b7169203331'), pb.string(3, ''), otlp.attrs(4, { reason: 'retry' })),
      pb.msg(15, pb.string(2, 'not found'), pb.uint(3, 2)),
      pb.uint(99, 1), // unknown field
    );
    // schema_url (3) on ResourceSpans and ScopeSpans is not decoded and must be skipped.
    const schema = pb.string(3, 'https://opentelemetry.io/schemas/1.26.0');
    const req = pb.msg(1, otlp.resource({ 'service.name': 'api', 'host.name': 'web-1' }), schema, pb.msg(2, otlp.scope('io.opentelemetry.http', '1.2.0'), schema, pb.msg(2, span)));
    const [group] = decodeTracesProto(req);
    expect(group!.resource).toEqual({ 'service.name': 'api', 'host.name': 'web-1' });
    const [scoped] = group!.scopes;
    expect(scoped!.scope).toEqual({ name: 'io.opentelemetry.http', version: '1.2.0', attributes: {} });
    expect(scoped!.items[0]).toEqual({
      traceId,
      spanId,
      traceState: 'rojo=00f067aa0ba902b7',
      parentSpanId: 'eee19b7ec3c1b173',
      name: 'GET /users/:id',
      kind: 2,
      startNs: nanos(1_700_000_000_000) + 123_456n,
      endNs: nanos(1_700_000_000_250),
      attributes: { 'http.method': 'GET', 'http.status_code': 200, retry: true, ratio: 0.5, list: ['a', 1], nested: { a: 'b' }, raw: 'AQI=' },
      events: [{ timeNs: nanos(1_700_000_000_100), name: 'exception', attributes: { 'exception.message': 'boom' } }],
      links: [{ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceState: '', attributes: { reason: 'retry' } }],
      statusCode: 2,
      statusMessage: 'not found',
    });
  });

  it('decodes ExportLogsServiceRequest', () => {
    const record = cat(
      pb.fixed64(1, 0n),
      pb.uint(2, 17),
      pb.string(3, 'ERROR'),
      pb.msg(5, otlp.any({ message: 'payment failed', amount: 12 })),
      otlp.attrs(6, { 'user.id': 'u1' }),
      pb.fixed32(8, 1),
      pb.hex(9, traceId),
      pb.hex(10, spanId),
      pb.fixed64(11, nanos(1_700_000_000_500)),
      pb.string(12, 'payment.failed'),
    );
    const req = pb.msg(1, otlp.resource({ 'service.name': 'billing' }), pb.msg(2, otlp.scope('logger'), pb.msg(2, record)));
    const [group] = decodeLogsProto(req);
    expect(group!.scopes[0]!.items[0]).toEqual({
      timeNs: 0n,
      observedNs: nanos(1_700_000_000_500),
      severityNumber: 17,
      severityText: 'ERROR',
      body: { message: 'payment failed', amount: 12 },
      attributes: { 'user.id': 'u1' },
      traceId,
      spanId,
      eventName: 'payment.failed',
    });
  });

  it('decodes every ExportMetricsServiceRequest data type', () => {
    const t = nanos(1_700_000_060_000);
    const s = nanos(1_700_000_000_000);
    const gauge = cat(pb.string(1, 'temp'), pb.string(3, 'Cel'), pb.msg(5, pb.msg(1, pb.fixed64(3, t), pb.double(4, 21.5), otlp.attrs(7, { room: 'a' }))));
    const sum = cat(pb.string(1, 'requests'), pb.msg(7, pb.msg(1, pb.fixed64(2, s), pb.fixed64(3, t), pb.fixed64(6, -5n)), pb.uint(2, 2), pb.uint(3, true)));
    const histogram = cat(
      pb.string(1, 'latency'),
      pb.msg(9, pb.msg(1, pb.fixed64(3, t), pb.fixed64(4, 6), pb.double(5, 1.5), pb.packedFixed64(6, [1, 2, 3]), pb.packedDouble(7, [0.1, 0.5]), pb.double(11, 0.05), pb.double(12, 0.9)), pb.uint(2, 1)),
    );
    const exp = cat(
      pb.string(1, 'size'),
      pb.msg(
        10,
        pb.msg(1, otlp.attrs(1, { k: 'v' }), pb.fixed64(3, t), pb.fixed64(4, 5), pb.double(5, 20), pb.sint(6, -1), pb.fixed64(7, 1), pb.msg(8, pb.sint(1, -2), pb.packedUint(2, [1, 3])), pb.double(13, 9)),
        pb.uint(2, 2),
      ),
    );
    const summary = cat(
      pb.string(1, 'rpc'),
      pb.msg(11, pb.msg(1, pb.fixed64(3, t), pb.fixed64(4, 10), pb.double(5, 4.5), pb.msg(6, pb.double(1, 0.5), pb.double(2, 0.4)), pb.msg(6, pb.double(1, 0.99), pb.double(2, 1.2)))),
    );
    const req = pb.msg(1, otlp.resource({ 'service.name': 'api' }), pb.msg(2, otlp.scope('meter'), ...[gauge, sum, histogram, exp, summary].map((m) => pb.msg(2, m))));
    const metrics = decodeMetricsProto(req)[0]!.scopes[0]!.items;
    expect(metrics.map((m) => [m.name, m.data.type])).toEqual([
      ['temp', 'gauge'],
      ['requests', 'sum'],
      ['latency', 'histogram'],
      ['size', 'exponential_histogram'],
      ['rpc', 'summary'],
    ]);
    expect(metrics[0]).toMatchObject({ unit: 'Cel', data: { points: [{ value: 21.5, timeNs: t, attributes: { room: 'a' } }] } });
    expect(metrics[1]!.data).toMatchObject({ temporality: 2, monotonic: true, points: [{ value: -5, startNs: s }] });
    expect(metrics[2]!.data).toMatchObject({ temporality: 1, points: [{ count: 6, sum: 1.5, bucketCounts: [1, 2, 3], bounds: [0.1, 0.5], min: 0.05, max: 0.9 }] });
    expect(metrics[3]!.data).toMatchObject({
      temporality: 2,
      points: [{ count: 5, sum: 20, scale: -1, zeroCount: 1, positive: { offset: -2, counts: [1, 3] }, max: 9, min: null, attributes: { k: 'v' } }],
    });
    expect(metrics[4]!.data).toMatchObject({ points: [{ count: 10, sum: 4.5, quantiles: [{ quantile: 0.5, value: 0.4 }, { quantile: 0.99, value: 1.2 }] }] });
  });

  it('encodes export responses and rpc statuses', () => {
    expect(encodeExportResponse(0, '').length).toBe(0);
    const r = new ProtoReader(encodeExportResponse(3, 'bad span'));
    expect(r.tag()).toEqual([1, WireType.LEN]);
    const partial = r.message();
    expect(partial.tag()).toEqual([1, WireType.VARINT]);
    expect(partial.uint64()).toBe(3);
    expect(partial.tag()).toEqual([2, WireType.LEN]);
    expect(partial.string()).toBe('bad span');
    const status = new ProtoReader(encodeRpcStatus(3, 'Invalid'));
    status.tag();
    expect(status.uint32()).toBe(3);
    status.tag();
    expect(status.string()).toBe('Invalid');
  });
});
