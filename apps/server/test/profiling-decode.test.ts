// Continuous profiler decoders without a database: pprof (hand-built profile.proto messages),
// sample type mapping, folded stacks, V8 CPU profiles, multipart bodies and the Datadog /
// Pyroscope form helpers.
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ProtoError } from '../src/telemetry/intake/protobuf';
import { type CpuProfile, cpuProfileToUpload } from '../src/telemetry/profiling/cpuprofile';
import { parseFolded } from '../src/telemetry/profiling/folded';
import { parsePyroscopeName, parseTagList, parseTimestamp, readDatadogForm } from '../src/telemetry/profiling/intake';
import { type MultipartPart, multipartBoundary, parseMultipart } from '../src/telemetry/profiling/multipart';
import { capStacks, decodePprof, encodePprof, isGzip, pprofToUpload } from '../src/telemetry/profiling/pprof';
import { type DecodedUpload, mapSampleType, normalizeRuntime, runtimeFromSpy } from '../src/telemetry/profiling/types';
import { cat, pb } from './intake-helpers';

/** Builds profile.proto messages; strings are interned into the string table. */
class ProfileBuilder {
  private strings = [''];
  private index = new Map([['', 0]]);
  private parts: Buffer[] = [];

  s(v: string): number {
    let i = this.index.get(v);
    if (i === undefined) {
      i = this.strings.length;
      this.strings.push(v);
      this.index.set(v, i);
    }
    return i;
  }

  sampleType(type: string, unit: string): this {
    this.parts.push(pb.msg(1, pb.uint(1, this.s(type)), pb.uint(2, this.s(unit))));
    return this;
  }

  fn(id: number, name: string, file = '', startLine = 0): this {
    this.parts.push(pb.msg(5, pb.uint(1, id), pb.uint(2, this.s(name)), pb.uint(4, this.s(file)), pb.uint(5, startLine)));
    return this;
  }

  /** `fns`: innermost (inlined) function first, as in profile.proto. */
  loc(id: number, fns: number[], mapping = 0): this {
    this.parts.push(pb.msg(4, pb.uint(1, id), pb.uint(2, mapping), ...fns.map((f, i) => pb.msg(4, pb.uint(1, f), pb.uint(2, 100 + i)))));
    return this;
  }

  mapping(id: number, filename: string): this {
    this.parts.push(pb.msg(3, pb.uint(1, id), pb.uint(5, this.s(filename))));
    return this;
  }

  /** `locs`: leaf first. */
  sample(locs: number[], values: number[], labels: Array<{ key: string; str?: string; num?: number }> = []): this {
    const encoded = labels.map((l) =>
      pb.msg(3, pb.uint(1, this.s(l.key)), ...(l.str !== undefined ? [pb.uint(2, this.s(l.str))] : []), ...(l.num !== undefined ? [pb.uint(3, l.num)] : [])),
    );
    this.parts.push(pb.msg(2, pb.packedUint(1, locs), pb.packedUint(2, values), ...encoded));
    return this;
  }

  period(type: string, unit: string, value: number): this {
    this.parts.push(pb.msg(11, pb.uint(1, this.s(type)), pb.uint(2, this.s(unit))), pb.uint(12, value));
    return this;
  }

  time(startMs: number, durationMs: number): this {
    this.parts.push(pb.uint(9, BigInt(startMs) * 1_000_000n), pb.uint(10, BigInt(durationMs) * 1_000_000n));
    return this;
  }

  dropFrames(re: string): this {
    this.parts.push(pb.uint(7, this.s(re)));
    return this;
  }

  keepFrames(re: string): this {
    this.parts.push(pb.uint(8, this.s(re)));
    return this;
  }

  build(): Buffer {
    return cat(...this.strings.map((s) => pb.string(6, s)), ...this.parts);
  }
}

const decode = (b: ProfileBuilder, opts?: Parameters<typeof pprofToUpload>[1]) => pprofToUpload(decodePprof(b.build()), opts);
/** Stacks as "root;…;leaf" names. */
const named = (u: DecodedUpload) => u.stacks.map((s) => s.map((f) => u.frames[f]!.name).join(';'));

function thrown(fn: () => unknown): Error & { statusCode?: number } {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected an error');
}

describe('pprof decoding', () => {
  it('decodes stacks, inlined frames, span labels and timing', () => {
    const start = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    const b = new ProfileBuilder()
      .sampleType('samples', 'count')
      .sampleType('cpu', 'nanoseconds')
      .period('cpu', 'nanoseconds', 10_000_000)
      .time(start, 10_000)
      .fn(1, 'main.main', 'main.go', 10)
      .fn(2, 'main.handler', 'handler.go', 20)
      .fn(3, 'encoding/json.Marshal', 'encode.go', 300)
      .fn(4, 'strings.ToLower', 'strings.go', 5)
      .loc(1, [1])
      .loc(2, [2])
      .loc(3, [4, 3])
      .sample(
        [3, 2, 1],
        [2, 20_000_000],
        [
          { key: 'span id', str: '12345' },
          { key: 'local root span id', num: 255 },
          { key: 'trace endpoint', str: 'GET /checkout' },
          { key: 'goroutine', str: 'ignored' },
        ],
      )
      .sample([2, 1], [1, 10_000_000])
      .sample([3, 1], [0, 0]);
    const u = decode(b);
    expect(named(u)).toEqual(['main.main;main.handler;encoding/json.Marshal;strings.ToLower', 'main.main;main.handler']);
    expect(u.profiles).toEqual([{ type: 'cpu', unit: 'nanoseconds', period: 10_000_000, values: [20_000_000, 10_000_000], samples: 2 }]);
    expect(u.skippedTypes).toEqual(['samples/count']);
    expect(u.frames.find((f) => f.name === 'main.main')).toEqual({ name: 'main.main', file: 'main.go', line: 10 });
    expect(u.spanGroups).toEqual([{ spanId: '0000000000003039', rootSpanId: '00000000000000ff', endpoint: 'GET /checkout', values: [new Map([[0, 20_000_000]])] }]);
    expect([u.startMs, u.durationMs]).toEqual([start, 10_000]);
    expect(u.warnings).toEqual([]);
  });

  it('keeps Pyroscope span_id labels as root spans and span_name as the endpoint', () => {
    const b = new ProfileBuilder()
      .sampleType('cpu', 'nanoseconds')
      .fn(1, 'handler')
      .loc(1, [1])
      .sample([1], [5], [
        { key: 'span_id', str: 'ABCDEF0123456789' },
        { key: 'span_name', str: 'POST /search' },
      ]);
    expect(decode(b).spanGroups).toEqual([{ spanId: '', rootSpanId: 'abcdef0123456789', endpoint: 'POST /search', values: [new Map([[0, 5]])] }]);
  });

  it('scales sample counts by the period when there is no time sample type', () => {
    const b = new ProfileBuilder().sampleType('samples', 'count').period('cpu', 'milliseconds', 10).fn(1, 'work').loc(1, [1]).sample([1], [3]);
    expect(decode(b).profiles).toMatchObject([{ type: 'cpu', unit: 'nanoseconds', values: [30_000_000], samples: 1 }]);
    const plain = new ProfileBuilder().sampleType('samples', 'count').fn(1, 'work').loc(1, [1]).sample([1], [3]);
    expect(decode(plain).profiles).toMatchObject([{ type: 'samples', unit: 'count', values: [3] }]);
  });

  it('applies drop_frames and keep_frames like pprof', () => {
    const build = (keep?: string) => {
      const b = new ProfileBuilder()
        .sampleType('alloc_space', 'bytes')
        .fn(1, 'runtime.goexit')
        .fn(2, 'main.handler')
        .fn(3, 'runtime.mallocgc')
        .fn(4, 'runtime.mmap')
        .loc(1, [1])
        .loc(2, [2])
        .loc(3, [3])
        .loc(4, [4])
        .dropFrames('runtime\\..*')
        .sample([4, 3, 2, 1], [64]);
      if (keep) b.keepFrames(keep);
      return b;
    };
    // the dropped frame and its callees go; frames above the first user frame stay
    expect(named(decode(build()))).toEqual(['runtime.goexit;main.handler']);
    expect(named(decode(build('runtime\\.mallocgc')))).toEqual(['runtime.goexit;main.handler;runtime.mallocgc']);
  });

  it('names unsymbolized and missing locations', () => {
    const b = new ProfileBuilder()
      .sampleType('cpu', 'nanoseconds')
      .mapping(1, '/usr/lib/libc.so.6')
      .fn(1, 'main')
      .loc(1, [1])
      .loc(10, [], 1)
      .loc(11, [], 1)
      .loc(12, [77])
      .sample([10, 11, 1], [7])
      .sample([99, 12, 1], [3]);
    const u = decode(b);
    expect(named(u)).toEqual(['main;[libc.so.6]', 'main;[unknown function 77];[unknown location 99]']);
    expect(u.frames.find((f) => f.name === '[libc.so.6]')?.file).toBe('/usr/lib/libc.so.6');
  });

  it('truncates deep stacks', () => {
    const b = new ProfileBuilder().sampleType('cpu', 'nanoseconds');
    for (let i = 1; i <= 300; i++) b.fn(i, `f${i}`).loc(i, [i]);
    b.sample(Array.from({ length: 300 }, (_, i) => 300 - i), [1]);
    const u = decode(b);
    const [stack] = named(u).map((s) => s.split(';'));
    expect(stack).toHaveLength(256);
    expect([stack![0], stack![1], stack!.at(-1)]).toEqual(['[truncated]', 'f46', 'f300']);
    expect(u.warnings).toEqual(['1 stacks deeper than 256 frames were truncated']);
  });

  it('drops empty sample types of multi-type payloads but keeps one', () => {
    const b = new ProfileBuilder().sampleType('cpu-time', 'nanoseconds').sampleType('wall-time', 'nanoseconds').sampleType('exception-samples', 'count').fn(1, 'f').loc(1, [1]);
    b.sample([1], [0, 9, 0]);
    const u = decode(b);
    expect(u.profiles.map((p) => p.type)).toEqual(['wall']);
    expect(u.skippedTypes).toEqual(['cpu (no samples)', 'exceptions (no samples)']);
    const idle = new ProfileBuilder().sampleType('cpu-time', 'nanoseconds').sampleType('wall-time', 'nanoseconds');
    expect(decode(idle).profiles.map((p) => [p.type, p.values.length])).toEqual([['cpu', 0]]);
  });

  it('honours sample type selection and overrides', () => {
    const b = new ProfileBuilder().sampleType('alloc_objects', 'count').sampleType('alloc_space', 'bytes').fn(1, 'f').loc(1, [1]).sample([1], [2, 64]);
    const u = decode(b, { onlyTypes: new Set(['alloc_space']), typeOverrides: new Map([['alloc_space', { type: 'inuse-space', unit: 'bytes', scale: 1 }]]) });
    expect(u.profiles.map((p) => [p.type, p.values])).toEqual([['inuse-space', [64]]]);
    expect(u.skippedTypes).toEqual(['alloc_objects/count']);
  });

  it('rejects invalid payloads', () => {
    expect(thrown(() => decodePprof(new Uint8Array()))).toBeInstanceOf(ProtoError);
    expect(thrown(() => decodePprof(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0])))).toMatchObject({ statusCode: 415 });
    expect(thrown(() => decodePprof(Buffer.from([0x04, 0x22, 0x4d, 0x18, 0, 0])))).toMatchObject({ statusCode: 415 });
    expect(thrown(() => decodePprof(pb.string(6, '')))).toBeInstanceOf(ProtoError);
    expect(thrown(() => decodePprof(cat(pb.string(6, 'oops'), pb.msg(1, pb.uint(1, 0), pb.uint(2, 0)))))).toBeInstanceOf(ProtoError);
    expect(thrown(() => decodePprof(cat(pb.string(6, ''), pb.msg(1, pb.uint(1, 9), pb.uint(2, 0)))))).toBeInstanceOf(ProtoError);
    expect(thrown(() => decodePprof(Buffer.from('not a protobuf at all')))).toBeInstanceOf(ProtoError);
  });

  it('round-trips encodePprof output', () => {
    const buf = encodePprof({
      sampleTypes: [
        { type: 'cpu', unit: 'nanoseconds' },
        { type: 'alloc-space', unit: 'bytes' },
      ],
      samples: [
        { frames: [{ name: 'main', file: 'main.go', line: 3 }, { name: 'work', file: 'work.go', line: 7 }], values: [5_000_000, 0], labels: { 'span id': '42', 'trace endpoint': 'GET /' } },
        { frames: [{ name: 'main', file: 'main.go', line: 3 }], values: [1_000_000, 2048] },
      ],
      startMs: 1_765_432_100_123,
      durationMs: 60_000,
      period: { type: 'cpu', unit: 'nanoseconds', value: 10_000_000 },
      comments: ['merged by opsvorn'],
    });
    expect(isGzip(buf)).toBe(true);
    const p = decodePprof(gunzipSync(buf));
    expect(p.comments).toEqual(['merged by opsvorn']);
    expect(p.periodType).toEqual({ type: 'cpu', unit: 'nanoseconds' });
    const u = pprofToUpload(p);
    expect(named(u)).toEqual(['main;work', 'main']);
    expect(u.profiles.map((x) => [x.type, x.values])).toEqual([
      ['cpu', [5_000_000, 1_000_000]],
      ['alloc-space', [0, 2048]],
    ]);
    expect(u.frames.find((f) => f.name === 'work')).toEqual({ name: 'work', file: 'work.go', line: 7 });
    expect(u.spanGroups).toEqual([{ spanId: '000000000000002a', rootSpanId: '', endpoint: 'GET /', values: [new Map([[0, 5_000_000]]), new Map()] }]);
    expect([u.startMs, u.durationMs]).toEqual([1_765_432_100_123, 60_000]);
  });

  it('folds the lightest stacks when there are too many', () => {
    const frame = (name: string) => ({ name, file: '', line: 0 });
    const upload: DecodedUpload = {
      frames: ['a', 'b', 'c', 'd'].map(frame),
      stacks: [[0], [1], [2], [3]],
      profiles: [{ type: 'cpu', unit: 'nanoseconds', period: 0, values: [5, 100, 1, 50], samples: 4 }],
      spanGroups: [{ spanId: '1', rootSpanId: '', endpoint: '', values: [new Map([[0, 5], [1, 100]])] }],
      startMs: null,
      durationMs: null,
      skippedTypes: [],
      warnings: [],
    };
    capStacks(upload, 3);
    expect(named(upload)).toEqual(['b', 'd', '[truncated stacks]']);
    expect(upload.profiles[0]!.values).toEqual([100, 50, 6]);
    expect(upload.spanGroups[0]!.values[0]).toEqual(new Map([[2, 5], [0, 100]]));
    expect(upload.warnings).toEqual(['2 of 4 stacks were folded into "[truncated stacks]" (limit 3)']);
  });
});

describe('sample type mapping', () => {
  const m = (name: string, unit: string, extra: Partial<Parameters<typeof mapSampleType>[2]> = {}) => mapSampleType(name, unit, { names: [name], ...extra });

  it('maps profiler sample types to profile types', () => {
    expect(m('cpu', 'nanoseconds')).toEqual({ type: 'cpu', unit: 'nanoseconds', scale: 1 });
    expect(m('cpu-time', 'milliseconds')).toEqual({ type: 'cpu', unit: 'nanoseconds', scale: 1e6 });
    expect(m('wall', 'microseconds')).toEqual({ type: 'wall', unit: 'nanoseconds', scale: 1e3 });
    expect(m('samples', 'count', { names: ['samples', 'cpu'] })).toBeNull();
    expect(m('sample', 'count', { names: ['sample', 'wall'] })).toBeNull();
    expect(m('samples', 'count', { periodType: { type: 'cpu', unit: 'nanoseconds' }, period: 10_000_000 })).toEqual({ type: 'cpu', unit: 'nanoseconds', scale: 10_000_000 });
    expect(m('alloc_space', 'bytes')).toEqual({ type: 'alloc-space', unit: 'bytes', scale: 1 });
    expect(m('alloc-samples', 'count')).toEqual({ type: 'alloc-objects', unit: 'count', scale: 1 });
    expect(m('heap-live-size', 'bytes')).toEqual({ type: 'inuse-space', unit: 'bytes', scale: 1 });
    expect(m('contentions', 'count', { hint: 'block' })).toEqual({ type: 'block-count', unit: 'count', scale: 1 });
    expect(m('delay', 'nanoseconds', { hint: 'mutex' })).toEqual({ type: 'lock-time', unit: 'nanoseconds', scale: 1 });
    expect(m('lock-acquire-wait', 'nanoseconds')).toEqual({ type: 'lock-time', unit: 'nanoseconds', scale: 1 });
    expect(m('exception-samples', 'count')).toEqual({ type: 'exceptions', unit: 'count', scale: 1 });
    expect(m('goroutine', 'count')).toEqual({ type: 'goroutines', unit: 'count', scale: 1 });
    expect(m('Custom Thing', 'seconds')).toEqual({ type: 'custom-thing', unit: 'nanoseconds', scale: 1e9 });
    expect(m('lock-release', 'count')).toEqual({ type: 'lock-release', unit: 'count', scale: 1 });
  });

  it('normalizes runtimes and Pyroscope spy names', () => {
    expect(['gospy', 'pyspy', 'rbspy', 'nodespy', 'javaspy', 'ebpfspy', 'pyroscope-rs', 'dotnetspy'].map(runtimeFromSpy)).toEqual(['go', 'python', 'ruby', 'node', 'java', 'ebpf', 'rust', 'dotnet']);
    expect(['opsvorn-node', 'opsvorn-nodejs', 'opsvorn-python', 'opsvorn-golang'].map(runtimeFromSpy)).toEqual(['node', 'node', 'python', 'go']);
    expect(['golang', 'nodejs', 'JVM', 'cpython', '.NET', 'ruby'].map(normalizeRuntime)).toEqual(['go', 'node', 'java', 'python', 'dotnet', 'ruby']);
  });
});

describe('folded stacks', () => {
  it('parses values, file annotations, comments and invalid lines', () => {
    const text = '# comment\nmain;handler;json.Marshal 3\nmain;handler 2\r\nmain;handler 1\nbroken-line\nmain;idle 0\nfoo (app/foo.py:42);bar (lib/bar.py) 5\n';
    const u = parseFolded(text, { type: 'cpu', unit: 'nanoseconds', scale: 1e7 });
    expect(named(u)).toEqual(['main;handler;json.Marshal', 'main;handler', 'foo;bar']);
    expect(u.profiles).toEqual([{ type: 'cpu', unit: 'nanoseconds', period: 0, values: [3e7, 3e7, 5e7], samples: 4 }]);
    expect(u.frames.filter((f) => f.file)).toEqual([
      { name: 'foo', file: 'app/foo.py', line: 0 },
      { name: 'bar', file: 'lib/bar.py', line: 0 },
    ]);
    expect(u.invalidLines).toBe(1);
    expect(u.warnings).toEqual(['1 invalid lines were skipped']);
  });

  it('counts every line as one sample in lines mode', () => {
    const u = parseFolded('a;b\na;b\nc\n', { type: 'cpu', unit: 'nanoseconds', scale: 1e7, lines: true });
    expect(named(u)).toEqual(['a;b', 'c']);
    expect(u.profiles[0]!.values).toEqual([2e7, 1e7]);
  });

  it('rejects inputs without stacks', () => {
    expect(thrown(() => parseFolded('', { type: 'cpu', unit: 'nanoseconds', scale: 1 }))).toMatchObject({ statusCode: 400, message: 'Empty profile' });
    expect(thrown(() => parseFolded('garbage\n', { type: 'cpu', unit: 'nanoseconds', scale: 1 })).message).toMatch(/No valid folded stacks \(1 invalid lines/);
  });
});

describe('V8 CPU profiles', () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 5, 6] },
      { id: 2, callFrame: { functionName: 'main', url: 'file:///srv/app/main.js', lineNumber: 9 }, children: [3] },
      { id: 3, callFrame: { functionName: 'render', url: 'file:///srv/app/view%20s.js', lineNumber: 41 }, children: [4] },
      { id: 4, callFrame: { functionName: '', url: 'file:///srv/app/view%20s.js', lineNumber: 99 }, children: [] },
      { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
      { id: 6, callFrame: { functionName: '(garbage collector)', url: '', lineNumber: -1 } },
    ],
    startTime: 1_000_000,
    endTime: 1_100_000,
    samples: [3, 4, 5, 6, 3],
    timeDeltas: [0, 10_000, 20_000, 30_000, 15_000],
  };

  it('weights samples by the time to the next sample and drops idle time', () => {
    const u = cpuProfileToUpload(profile, 1_700_000_000_000);
    expect(named(u)).toEqual(['main;render', 'main;render;(anonymous)', '(garbage collector)']);
    expect(u.profiles).toEqual([{ type: 'cpu', unit: 'nanoseconds', period: 0, values: [35_000_000, 20_000_000, 15_000_000], samples: 4 }]);
    const frame = (name: string) => u.frames.find((f) => f.name === name);
    expect(frame('main')).toEqual({ name: 'main', file: '/srv/app/main.js', line: 10 });
    expect(frame('render')).toEqual({ name: 'render', file: '/srv/app/view s.js', line: 42 });
    expect(frame('(garbage collector)')).toEqual({ name: '(garbage collector)', file: '', line: 0 });
    expect([u.startMs, u.durationMs]).toEqual([1_700_000_000_000, 100]);
  });

  it('falls back on hit counts without time deltas', () => {
    const old: CpuProfile = {
      ...profile,
      samples: undefined,
      timeDeltas: undefined,
      nodes: profile.nodes.map((n) => ({ ...n, hitCount: n.id === 3 ? 3 : n.id === 5 ? 1 : 0 })),
    };
    const u = cpuProfileToUpload(old);
    // 100 ms over 4 hits: 25 ms per hit; idle hits are dropped
    expect(named(u)).toEqual(['main;render']);
    expect(u.profiles[0]!.values).toEqual([75_000_000]);
  });

  it('rejects other JSON', () => {
    expect(thrown(() => cpuProfileToUpload({ nodes: 'x' } as unknown as CpuProfile))).toMatchObject({ statusCode: 400 });
  });
});

describe('multipart and form helpers', () => {
  const body = (eol: string) =>
    Buffer.from(
      [
        'preamble',
        '--XyZ',
        'Content-Disposition: form-data; name="event"; filename="event.json"',
        'Content-Type: Application/JSON',
        '',
        '{"a":1}',
        '--XyZ',
        'Content-Disposition: form-data; name="cpu.pprof"; filename="cpu \\"1\\".pprof"',
        '',
        'BIN\r\nARY',
        '--XyZ--',
        '',
      ].join(eol),
    );

  it('parses CRLF and LF bodies', () => {
    for (const eol of ['\r\n', '\n']) {
      const parts = parseMultipart(body(eol), 'XyZ');
      expect(parts.map((p) => [p.name, p.filename, p.contentType, p.data.toString()])).toEqual([
        ['event', 'event.json', 'application/json', '{"a":1}'],
        ['cpu.pprof', 'cpu "1".pprof', '', 'BIN\r\nARY'],
      ]);
    }
    expect(multipartBoundary('multipart/form-data; boundary="a b"')).toBe('a b');
    expect(multipartBoundary('multipart/form-data; charset=utf-8; boundary=abc')).toBe('abc');
    expect(multipartBoundary('application/json; boundary=abc')).toBeNull();
  });

  it('rejects malformed bodies', () => {
    expect(thrown(() => parseMultipart(Buffer.from('nothing here'), 'XyZ'))).toMatchObject({ statusCode: 400 });
    expect(thrown(() => parseMultipart(Buffer.from('--XyZ\r\nContent-Disposition: form-data; name="a"\r\n\r\nno end'), 'XyZ'))).toMatchObject({ statusCode: 400 });
    const many = `${Array.from({ length: 130 }, (_, i) => `--b\r\nContent-Disposition: form-data; name="p${i}"\r\n\r\nx\r\n`).join('')}--b--\r\n`;
    expect(thrown(() => parseMultipart(Buffer.from(many), 'b'))).toMatchObject({ statusCode: 413 });
  });

  const part = (name: string, data: string, filename: string | null = null): MultipartPart => ({ name, filename, contentType: '', data: Buffer.from(data) });

  it('reads the Datadog v4 event layout', () => {
    const event = { attachments: ['cpu.pprof', 'delta-mutex.pprof'], tags_profiler: 'service:checkout,env:prod,version:1.2,host:web-1,profile_seq:3', family: 'go', start: '2026-01-02T03:04:05Z', end: '2026-01-02T03:05:05Z', version: '4' };
    const form = readDatadogForm([
      part('event', JSON.stringify(event), 'event.json'),
      part('cpu.pprof', 'a', 'cpu.pprof'),
      part('delta-mutex.pprof', 'b', 'delta-mutex.pprof'),
      part('stray', 'c'),
    ]);
    expect(form.tags).toEqual({ service: 'checkout', env: 'prod', version: '1.2', host: 'web-1', profile_seq: '3' });
    expect([form.family, form.startMs, form.endMs]).toEqual(['go', Date.parse(event.start), Date.parse(event.end)]);
    expect(form.files.map((f) => [f.name, f.data.toString(), f.hint])).toEqual([
      ['cpu.pprof', 'a', null],
      ['delta-mutex.pprof', 'b', 'mutex'],
    ]);
    expect(thrown(() => readDatadogForm([part('event', '{nope')]))).toMatchObject({ statusCode: 400 });
  });

  it('reads the older form-field layout', () => {
    const form = readDatadogForm([
      part('recording-start', '2026-01-02T03:04:05Z'),
      part('recording-end', '2026-01-02T03:05:05Z'),
      part('tags[]', 'service:legacy'),
      part('tags[]', 'env:staging'),
      part('runtime', 'python'),
      part('types[0]', 'cpu-time,wall-time'),
      part('data[0]', 'x', 'pprof-data'),
      part('types[1]', 'block'),
      part('data[1]', 'y', 'pprof-data'),
    ]);
    expect(form.tags).toEqual({ service: 'legacy', env: 'staging' });
    expect([form.family, form.endMs! - form.startMs!]).toEqual(['python', 60_000]);
    expect(form.files.map((f) => [f.name, f.data.toString(), f.hint])).toEqual([
      ['0.pprof', 'x', null],
      ['1.pprof', 'y', 'block'],
    ]);
  });

  it('parses Pyroscope names, timestamps and tag lists', () => {
    expect(parsePyroscopeName('checkout.cpu{env=prod, region=eu-west ,__session_id__=1}')).toEqual({ app: 'checkout', suffix: 'cpu', labels: { env: 'prod', region: 'eu-west', __session_id__: '1' } });
    expect(parsePyroscopeName('my.app')).toEqual({ app: 'my.app', suffix: '', labels: {} });
    expect(parsePyroscopeName('svc.alloc_space{}').suffix).toBe('alloc_space');

    expect(['1700000000', 1_700_000_000_123, '1700000000123456', '1700000000123456789', '2026-01-02T03:04:05Z'].map(parseTimestamp)).toEqual([
      1_700_000_000_000,
      1_700_000_000_123,
      1_700_000_000_123,
      1_700_000_000_123,
      Date.parse('2026-01-02T03:04:05Z'),
    ]);
    expect(['0', '-5', 'abc', '', null].map(parseTimestamp)).toEqual([null, null, null, null, null]);

    expect(parseTagList('service:a, env:prod,broken,service:b,:x,url:http://x')).toEqual({ service: 'a', env: 'prod', url: 'http://x' });
  });
});
