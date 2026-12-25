// Continuous profiler end to end on PGlite: the Datadog, Pyroscope and native intake endpoints
// (auth, limits, usage), and the /api/v1/profiles queries (merge, prune, focus, top functions,
// diff, timeline, list, downloads, endpoints, code hotspots), rollups, retention, derived metrics,
// merge performance and Opsvorn self-profiling.
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseFolded } from '../src/telemetry/profiling/folded';
import { decodePprof, encodePprof, pprofToUpload } from '../src/telemetry/profiling/pprof';
import { rollupProfiles } from '../src/telemetry/profiling/rollup';
import { applyProfileRetention } from '../src/telemetry/profiling/retention';
import { SELF_SERVICE, SelfProfiler } from '../src/telemetry/profiling/selfprofile';
import { type ProfileMeta, writeProfiles } from '../src/telemetry/profiling/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { newSpanId, newTraceId, span } from './apm-fixtures';
import { bootIntake, cat, type Harness, type Json, pb } from './intake-helpers';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const FROM = NOW - 2 * HOUR;
const TO = NOW + MIN;
const T50 = NOW - 50 * MIN;
const T20 = NOW - 20 * MIN;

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

  /** One function per name with a location of the same id. */
  fns(...names: string[]): this {
    names.forEach((name, i) => {
      this.parts.push(pb.msg(5, pb.uint(1, i + 1), pb.uint(2, this.s(name)), pb.uint(4, this.s(`${name.split('.')[0]}.go`))));
      this.parts.push(pb.msg(4, pb.uint(1, i + 1), pb.msg(4, pb.uint(1, i + 1), pb.uint(2, 10))));
    });
    return this;
  }

  /** `locs`: leaf first. */
  sample(locs: number[], values: number[], labels: Record<string, string> = {}): this {
    const encoded = Object.entries(labels).map(([k, v]) => pb.msg(3, pb.uint(1, this.s(k)), pb.uint(2, this.s(v))));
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

  build(): Buffer {
    return cat(...this.strings.map((s) => pb.string(6, s)), ...this.parts);
  }

  gzip(): Buffer {
    return gzipSync(this.build());
  }
}

interface Part {
  name: string;
  filename?: string;
  type?: string;
  data: Buffer | string;
}

function multipart(parts: Part[], boundary = '------opsvorn-test-boundary'): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n`;
    if (p.type) head += `Content-Type: ${p.type}\r\n`;
    chunks.push(Buffer.from(`${head}\r\n`), Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

const qs = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))).toString();

/** Decimal span id as dd-trace writes it in pprof labels. */
const dec = (hex: string) => BigInt(`0x${hex}`).toString();

interface Tree {
  names: string[];
  parent: number[];
  fn: number[];
  [column: string]: number[] | string[];
}

/** Node values keyed by their "root;a;b" path. */
function byPath(t: Tree, column = 'total'): Record<string, number> {
  const paths: string[] = [];
  const out: Record<string, number> = {};
  const values = t[column] as number[];
  t.parent.forEach((p, i) => {
    const name = t.names[t.fn[i]!]!;
    paths[i] = p < 0 ? name : `${paths[p]};${name}`;
    out[paths[i]!] = values[i]!;
  });
  return out;
}

let h: Harness;
const savedEnv = { body: process.env.OPSVORN_INTAKE_MAX_BODY_MB, decompressed: process.env.OPSVORN_INTAKE_MAX_DECOMPRESSED_MB };

beforeAll(async () => {
  process.env.OPSVORN_INTAKE_MAX_BODY_MB = '1';
  process.env.OPSVORN_INTAKE_MAX_DECOMPRESSED_MB = '1';
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
  for (const [name, value] of [
    ['OPSVORN_INTAKE_MAX_BODY_MB', savedEnv.body],
    ['OPSVORN_INTAKE_MAX_DECOMPRESSED_MB', savedEnv.decompressed],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Writes a folded-stack profile ("a;b;c" → value) straight to the store. */
async function writeFolded(stacks: Record<string, number>, meta: Partial<ProfileMeta> & { service: string; startMs: number }, type = 'cpu', unit = 'nanoseconds') {
  const text = Object.entries(stacks)
    .map(([s, v]) => `${s} ${v}`)
    .join('\n');
  return writeProfiles(h.opsvorn.ctx, parseFolded(text, { type, unit, scale: 1 }), { source: 'pprof', durationMs: 60_000, env: 'prod', runtime: 'go', ...meta });
}

async function usage(): Promise<Record<string, { count: number; rejected: number; signals: string[] }>> {
  const u = await h.api<Json>('GET', `/telemetry/usage?${qs({ from: NOW - 3 * HOUR, to: Date.now() + MIN })}`);
  return Object.fromEntries(u.bySource.map((s: Json) => [s.key, { count: s.count, rejected: s.rejected ?? 0, signals: s.signals }]));
}

async function uploadsOf(service: string, extra: Record<string, string | number> = {}): Promise<Json[]> {
  const list = await h.api<Json>('GET', `/profiles/list?${qs({ service, from: NOW - 6 * HOUR, to: Date.now() + MIN, ...extra })}`);
  return list.uploads;
}

const flame = (params: Record<string, string | number | undefined>) => h.api<Json>('GET', `/profiles/flamegraph?${qs({ from: FROM, to: TO, type: 'cpu', ...params })}`);

// ------------------------------------------------------------------ intake

describe('Datadog profiler intake', () => {
  it('stores a v4 multipart upload with its attachments, tags and warnings', async () => {
    const before = await usage();
    const start = NOW - 70_000;
    const cpu = new ProfileBuilder()
      .sampleType('samples', 'count')
      .sampleType('cpu', 'nanoseconds')
      .period('cpu', 'nanoseconds', 10_000_000)
      .time(start, 60_000)
      .fns('main.main', 'main.handler', 'json.Marshal')
      .sample([3, 2, 1], [5, 50_000_000], { 'span id': '1234', 'local root span id': '1234', 'trace endpoint': 'GET /cart' })
      .sample([2, 1], [1, 10_000_000]);
    const heap = new ProfileBuilder()
      .sampleType('alloc_objects', 'count')
      .sampleType('alloc_space', 'bytes')
      .sampleType('inuse_objects', 'count')
      .sampleType('inuse_space', 'bytes')
      .fns('main.main', 'bytes.growSlice')
      .sample([2, 1], [10, 4096, 2, 1024]);
    const event = {
      attachments: ['cpu.pprof', 'delta-heap.pprof', 'extra-cpu.pprof', 'profile.jfr', 'metrics.json'],
      tags_profiler: 'service:checkout,version:2.0.0,host:web-1,profile_seq:7,team:payments',
      start: new Date(start).toISOString(),
      end: new Date(start + 60_000).toISOString(),
      family: 'go',
      version: '4',
    };
    const form = multipart([
      { name: 'event', filename: 'event.json', type: 'application/json', data: JSON.stringify(event) },
      { name: 'cpu.pprof', filename: 'cpu.pprof', type: 'application/octet-stream', data: cpu.gzip() },
      { name: 'delta-heap.pprof', filename: 'delta-heap.pprof', type: 'application/octet-stream', data: heap.gzip() },
      { name: 'extra-cpu.pprof', filename: 'extra-cpu.pprof', type: 'application/octet-stream', data: cpu.build() },
      { name: 'profile.jfr', filename: 'profile.jfr', type: 'application/octet-stream', data: Buffer.from('FLR\0jfr data') },
      { name: 'metrics.json', filename: 'metrics.json', type: 'application/json', data: '{}' },
    ]);
    const res = await h.send('POST', '/api/v2/profile', form.body, {
      key: null,
      headers: { 'content-type': form.contentType, 'dd-api-key': h.key, 'x-datadog-additional-tags': 'default_env:prod,region:eu,_dd.x:y' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      warnings: ['profile.jfr: JFR recordings are not supported yet; the attachment was skipped', 'extra-cpu.pprof: duplicate cpu profile skipped'],
    });

    const [upload] = await uploadsOf('checkout');
    expect(upload).toMatchObject({ env: 'prod', version: '2.0.0', host: 'web-1', runtime: 'go', source: 'datadog', start, durationMs: 60_000, tags: { team: 'payments', region: 'eu' } });
    expect(upload!.profiles.map((p: Json) => [p.type, p.unit, p.total])).toEqual([
      ['cpu', 'nanoseconds', 60_000_000],
      ['alloc-space', 'bytes', 4096],
      ['alloc-objects', 'count', 10],
      ['inuse-space', 'bytes', 1024],
      ['inuse-objects', 'count', 2],
    ]);

    // Live heap is a snapshot: merged as an average, and shown as bytes on the timeline.
    const heapFlame = await flame({ service: 'checkout', type: 'inuse-space' });
    expect(heapFlame).toMatchObject({ aggregation: 'avg', unit: 'bytes', total: 1024, profiles: 1 });
    expect(byPath(heapFlame.tree)).toEqual({ root: 1024, 'root;main.main': 1024, 'root;main.main;bytes.growSlice': 1024 });

    const after = await usage();
    expect(after.datadog!.count - (before.datadog?.count ?? 0)).toBe(6);
    expect(after.datadog!.rejected - (before.datadog?.rejected ?? 0)).toBe(1);
    expect(after.datadog!.signals).toContain('profiles');
  });

  it('accepts the older form-field layout on the legacy path', async () => {
    const start = NOW - 120_000;
    const pprof = new ProfileBuilder()
      .sampleType('cpu-time', 'nanoseconds')
      .sampleType('wall-time', 'nanoseconds')
      .fns('main', 'search', 'tokenize')
      .sample([3, 2, 1], [2_000_000, 9_000_000])
      .sample([2, 1], [1_000_000, 1_000_000]);
    const form = multipart([
      { name: 'recording-start', data: new Date(start).toISOString() },
      { name: 'recording-end', data: new Date(start + 60_000).toISOString() },
      { name: 'tags[]', data: 'service:legacy' },
      { name: 'tags[]', data: 'env:staging' },
      { name: 'runtime', data: 'python' },
      { name: 'format', data: 'pprof' },
      { name: 'types[auto.pprof]', data: 'cpu,wall' },
      { name: 'data[auto.pprof]', filename: 'pprof-data', type: 'application/octet-stream', data: pprof.gzip() },
    ]);
    // Sent where a profiler pointed at a Datadog Agent uploads (the APM agent port serves the same route).
    const res = await h.send('POST', `/datadog/${h.key}/profiling/v1/input`, form.body, { key: null, headers: { 'content-type': form.contentType } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({});
    const [upload] = await uploadsOf('legacy');
    expect(upload).toMatchObject({ env: 'staging', runtime: 'python', source: 'datadog', start, durationMs: 60_000 });
    expect(upload!.profiles.map((p: Json) => [p.type, p.total])).toEqual([
      ['cpu', 3_000_000],
      ['wall', 10_000_000],
    ]);
  });

  it('rejects bodies that are not multipart or carry a broken pprof', async () => {
    const plain = await h.send('POST', '/api/v2/profile', '{}', { headers: { 'content-type': 'application/json' } });
    expect(plain.statusCode).toBe(415);
    const event = JSON.stringify({ attachments: ['cpu.pprof'], tags_profiler: 'service:broken' });
    const form = multipart([
      { name: 'event', filename: 'event.json', data: event },
      { name: 'cpu.pprof', filename: 'cpu.pprof', data: Buffer.from([0x08, 0x96, 0x01, 0x12, 0x50]) },
    ]);
    const res = await h.send('POST', '/api/v2/profile', form.body, { headers: { 'content-type': form.contentType } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^Profile attachment "cpu\.pprof": invalid pprof/);
  });
});

describe('Pyroscope intake', () => {
  it('stores folded stacks with labels mapped to dimensions (HTTP Basic auth)', async () => {
    const fromS = Math.floor(NOW / 1000) - 10;
    const name = 'search.cpu{service_name=search-api,env=prod,version=1.4.0,hostname=py-1,region=eu,__session_id__=abc}';
    const auth = `Basic ${Buffer.from(`pyroscope:${h.key}`).toString('base64')}`;
    const res = await h.send('POST', `/ingest?${qs({ name, from: fromS, until: fromS + 10, sampleRate: 100, spyName: 'pyspy', format: 'folded' })}`, 'main;search;tokenize 30\nmain;search;rank 70\n', {
      key: null,
      headers: { authorization: auth, 'content-type': 'binary/octet-stream' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    const [upload] = await uploadsOf('search-api');
    expect(upload).toMatchObject({ env: 'prod', version: '1.4.0', host: 'py-1', runtime: 'python', source: 'pyroscope', start: fromS * 1000, durationMs: 10_000, tags: { region: 'eu' } });
    expect(upload!.profiles).toMatchObject([{ type: 'cpu', unit: 'nanoseconds', total: 1e9, stacks: 2 }]);
    const f = await flame({ service: 'search-api' });
    expect(byPath(f.tree)).toEqual({ root: 1e9, 'root;main': 1e9, 'root;main;search': 1e9, 'root;main;search;rank': 7e8, 'root;main;search;tokenize': 3e8 });
  });

  it('stores pprof uploads with a sample_type_config', async () => {
    const pprof = new ProfileBuilder()
      .sampleType('alloc_objects', 'count')
      .sampleType('alloc_space', 'bytes')
      .sampleType('live', 'bytes')
      .fns('main', 'cache.Put')
      .sample([2, 1], [3, 3000, 512]);
    const config = { alloc_space: { units: 'bytes' }, live: { units: 'bytes', aggregation: 'average', 'display-name': 'inuse_space' } };
    const form = multipart([
      { name: 'profile', filename: 'profile.pprof', data: pprof.gzip() },
      { name: 'sample_type_config', filename: 'sample_type_config.json', data: JSON.stringify(config) },
    ]);
    const name = 'pyro-go{service_name=inventory,environment=staging,service_version=3.1.0,host.name=go-7,__name__=memory}';
    const res = await h.send('POST', `/ingest?${qs({ name, from: Math.floor(NOW / 1000) - 15, until: Math.floor(NOW / 1000), spyName: 'gospy' })}`, form.body, {
      headers: { 'content-type': form.contentType },
    });
    expect(res.statusCode).toBe(200);
    const [upload] = await uploadsOf('inventory');
    expect(upload).toMatchObject({ env: 'staging', version: '3.1.0', host: 'go-7', runtime: 'go', tags: {} });
    expect(upload!.profiles.map((p: Json) => [p.type, p.total])).toEqual([
      ['alloc-space', 3000],
      ['inuse-space', 512],
    ]);
  });

  it('rejects missing names, missing parts and unsupported formats', async () => {
    expect((await h.send('POST', '/ingest?from=1', 'a 1', { headers: { 'content-type': 'text/plain' } })).statusCode).toBe(400);
    const noProfile = multipart([{ name: 'other', data: 'x' }]);
    const missing = await h.send('POST', '/ingest?name=x.cpu', noProfile.body, { headers: { 'content-type': noProfile.contentType } });
    expect([missing.statusCode, missing.json().error]).toEqual([400, 'Missing "profile" part in the multipart body']);
    expect((await h.send('POST', '/ingest?name=x.cpu&format=jfr', Buffer.from('FLR\0'), { headers: { 'content-type': 'application/octet-stream' } })).statusCode).toBe(415);
    expect((await h.send('POST', '/ingest?name=x.cpu&format=trie', Buffer.from('x'), { headers: { 'content-type': 'binary/octet-stream+trie' } })).statusCode).toBe(415);
  });
});

describe('native intake', () => {
  it('accepts gzipped pprof with metadata and span labels', async () => {
    const body = encodePprof({
      sampleTypes: [{ type: 'cpu', unit: 'nanoseconds' }],
      samples: [
        { frames: [{ name: 'main', file: 'main.go', line: 1 }, { name: 'work', file: 'work.go', line: 2 }], values: [30_000_000], labels: { 'span id': '77', 'trace endpoint': 'GET /work' } },
        { frames: [{ name: 'main', file: 'main.go', line: 1 }], values: [10_000_000] },
      ],
      startMs: NOW - 90_000,
      durationMs: 60_000,
      period: { type: 'cpu', unit: 'nanoseconds', value: 10_000_000 },
    });
    const res = await h.send('POST', `/v1/profiles?${qs({ service: 'native-go', env: 'dev', version: '0.1.0', host: 'dev-1', runtime: 'golang', tags: 'team:core,tier:1' })}`, body, {
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(res.statusCode).toBe(202);
    const summary = res.json();
    expect(summary).toMatchObject({ start: NOW - 90_000, durationMs: 60_000, spanSamples: 1, skippedTypes: [], warnings: [] });
    expect(summary.profiles).toEqual([{ type: 'cpu', unit: 'nanoseconds', total: 40_000_000, stacks: 2, samples: 2 }]);
    const [upload] = await uploadsOf('native-go');
    expect(upload).toMatchObject({ uploadId: summary.uploadId, env: 'dev', version: '0.1.0', host: 'dev-1', runtime: 'go', source: 'pprof', tags: { team: 'core', tier: '1' } });
  });

  it('accepts folded text with a sample rate or a time unit', async () => {
    const rate = await h.send('POST', `/v1/profiles?${qs({ service: 'native-txt', sampleRate: 50, start: NOW - 60_000 })}`, 'main;a 3\nmain;b 1', { headers: { 'content-type': 'text/plain' } });
    expect(rate.statusCode).toBe(202);
    expect(rate.json().profiles).toMatchObject([{ type: 'cpu', unit: 'nanoseconds', total: 80_000_000 }]);
    const wall = await h.send('POST', `/v1/profiles?${qs({ service: 'native-txt', type: 'wall', unit: 'ms' })}`, 'main;sleep 250', { headers: { 'content-type': 'text/plain' } });
    expect(wall.json().profiles).toMatchObject([{ type: 'wall', unit: 'nanoseconds', total: 250_000_000 }]);
    const allocs = await h.send('POST', `/v1/profiles?${qs({ service: 'native-txt', type: 'alloc-space', unit: 'bytes' })}`, 'main;grow 4096', { headers: { 'content-type': 'text/plain' } });
    expect(allocs.json().profiles).toMatchObject([{ type: 'alloc-space', unit: 'bytes', total: 4096 }]);
    const bad = await h.send('POST', `/v1/profiles?${qs({ service: 'native-txt', type: 'cpu', unit: 'bytes' })}`, 'main 1', { headers: { 'content-type': 'text/plain' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Unsupported unit "bytes"/);
  });

  it('accepts V8 .cpuprofile JSON', async () => {
    const frame = (functionName: string, url = '') => ({ functionName, url, scriptId: '1', lineNumber: 0, columnNumber: 0 });
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('(root)'), children: [2] },
        { id: 2, callFrame: frame('main', 'file:///app/main.js'), children: [3] },
        { id: 3, callFrame: frame('render', 'file:///app/render.js') },
      ],
      startTime: (NOW - 30_000) * 1000,
      endTime: (NOW - 29_000) * 1000,
      samples: [3, 3, 2],
      timeDeltas: [0, 400_000, 400_000],
    };
    const res = await h.send('POST', `/v1/profiles?${qs({ service: 'native-node', runtime: 'nodejs' })}`, JSON.stringify(profile), { headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(202);
    expect(res.json().profiles).toMatchObject([{ type: 'cpu', unit: 'nanoseconds' }]);
    const f = await flame({ service: 'native-node' });
    expect(f.top.map((t: Json) => t.name)).toContain('render');
    const json = await h.send('POST', '/v1/profiles?service=x', '{"not":"a profile"}', { headers: { 'content-type': 'application/json' } });
    expect(json.statusCode).toBe(400);
  });

  it('enforces auth, body limits, media types and validation', async () => {
    const before = await usage();
    const pprof = new ProfileBuilder().sampleType('cpu', 'nanoseconds').fns('main').sample([1], [1]).build();
    expect((await h.send('POST', '/v1/profiles?service=x', pprof, { key: null, headers: { 'content-type': 'application/octet-stream' } })).statusCode).toBe(401);
    expect((await h.send('POST', '/v1/profiles?service=x', pprof, { key: 'vgi_wrong', headers: { 'content-type': 'application/octet-stream' } })).statusCode).toBe(401);

    const big = await h.send('POST', '/v1/profiles?service=x', Buffer.alloc(1_600_000, 0x61), { headers: { 'content-type': 'text/plain' } });
    expect(big.statusCode).toBe(413);
    const bomb = await h.send('POST', '/v1/profiles?service=x', gzipSync(Buffer.alloc(2 * 1024 * 1024)), { headers: { 'content-type': 'application/octet-stream' } });
    expect([bomb.statusCode, bomb.json().error]).toEqual([413, 'Decompressed body exceeds 1 MB']);

    const zstd = await h.send('POST', '/v1/profiles?service=x', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0]), { headers: { 'content-type': 'application/octet-stream' } });
    expect(zstd.statusCode).toBe(415);
    expect((await h.send('POST', '/v1/profiles?service=x', pprof, { headers: { 'content-type': 'image/png' } })).statusCode).toBe(415);

    const invalid = await h.send('POST', '/v1/profiles?service=x', Buffer.from([0x08, 0x96, 0x01, 0x12, 0x50]), { headers: { 'content-type': 'application/octet-stream' } });
    expect([invalid.statusCode, invalid.json().error]).toEqual([400, expect.stringMatching(/^Profile: invalid pprof/)]);
    const empty = await h.send('POST', '/v1/profiles?service=x', Buffer.alloc(0), { headers: { 'content-type': 'application/octet-stream' } });
    expect(empty.statusCode).toBe(400);
    const noService = await h.send('POST', '/v1/profiles', pprof, { headers: { 'content-type': 'application/octet-stream' } });
    expect([noService.statusCode, noService.json().error]).toEqual([400, 'Missing service name']);
    const old = await h.send('POST', `/v1/profiles?service=x&start=${NOW - 8 * DAY}`, pprof, { headers: { 'content-type': 'application/octet-stream' } });
    expect([old.statusCode, old.json().error]).toEqual([400, expect.stringMatching(/is older than the 7-day profile retention$/)]);

    // The seven rejections that reach the route are metered; the body-limit 413 and the 401s are not.
    const after = await usage();
    expect(after.pprof!.rejected - (before.pprof?.rejected ?? 0)).toBe(7);
    expect(after.pprof!.count - (before.pprof?.count ?? 0)).toBe(7);
  });
});

// ------------------------------------------------------------------ queries

describe('profile queries', () => {
  const base = { 'main;serve;handler;json.Marshal': 30e9, 'main;serve;handler;db.Query': 20e9, 'runtime.gcBgMarkWorker': 10e9 };
  const uploads: string[] = [];

  beforeAll(async () => {
    uploads.push((await writeFolded(base, { service: 'shop', version: 'v1', host: 'h1', startMs: T50, tags: { region: 'us' } })).uploadId);
    uploads.push((await writeFolded(base, { service: 'shop', version: 'v1', host: 'h2', startMs: T50, tags: { region: 'us' } })).uploadId);
    uploads.push((await writeFolded({ ...base, 'main;serve;handler;regexp.Compile': 60e9 }, { service: 'shop', version: 'v2', host: 'h1', startMs: T20, tags: { region: 'eu' } })).uploadId);
    const wide: Record<string, number> = {};
    for (let i = 1; i <= 50; i++) wide[`main;f${String(i).padStart(2, '0')}`] = i * 1e6;
    await writeFolded(wide, { service: 'wide', startMs: T20 });
    await writeFolded({ 'main;cache.Fill': 100e6 }, { service: 'mem', host: 'h1', startMs: T50 }, 'inuse-space', 'bytes');
    await writeFolded({ 'main;cache.Fill': 300e6 }, { service: 'mem', host: 'h2', startMs: T50 }, 'inuse-space', 'bytes');
    await writeFolded({ 'main;cache.Fill': 200e6 }, { service: 'mem', host: 'h1', startMs: T20 }, 'inuse-space', 'bytes');
  });

  it('merges profiles into a flame graph', async () => {
    const f = await flame({ service: 'shop' });
    expect(f).toMatchObject({ type: 'cpu', unit: 'nanoseconds', aggregation: 'sum', profiles: 3, durationMs: 180_000, total: 240e9, focusTotal: null, totalNodes: 8 });
    expect(f.tree.parent).toEqual([-1, 0, 1, 2, 3, 3, 3, 0]);
    expect(f.tree.fn.map((i: number) => f.tree.names[i])).toEqual(['root', 'main', 'serve', 'handler', 'json.Marshal', 'db.Query', 'regexp.Compile', 'runtime.gcBgMarkWorker']);
    expect(f.tree.total).toEqual([240e9, 210e9, 210e9, 210e9, 90e9, 60e9, 60e9, 30e9]);
    expect(f.tree.self).toEqual([0, 0, 0, 0, 90e9, 60e9, 60e9, 30e9]);
    expect(f.top[0]).toEqual({ name: 'json.Marshal', file: '', self: 90e9, total: 90e9 });

    // POST takes the same selector as a JSON body.
    const posted = await h.api<Json>('POST', '/profiles/flamegraph', { service: 'shop', type: 'cpu', from: FROM, to: TO, version: 'v2' });
    expect(posted.total).toBe(120e9);
  });

  it('filters by version, host, env, tags and upload', async () => {
    const total = async (params: Record<string, string>) => (await flame({ service: 'shop', ...params })).total;
    expect(await total({ version: 'v1' })).toBe(120e9);
    expect(await total({ host: 'h2' })).toBe(60e9);
    expect(await total({ env: 'prod' })).toBe(240e9);
    expect(await total({ tags: 'region:eu' })).toBe(120e9);
    expect(await total({ tags: 'region:eu,missing:x' })).toBe(0);
    expect(await total({ uploadId: uploads[1]! })).toBe(60e9);
    const none = await flame({ service: 'shop', env: 'staging' });
    expect(none).toMatchObject({ profiles: 0, total: 0, tree: { parent: [-1], total: [0] } });
  });

  it('focuses on a function as callees or callers', async () => {
    const callees = await flame({ service: 'shop', focus: 'handler' });
    expect(callees.focusTotal).toBe(210e9);
    expect(byPath(callees.tree)).toEqual({
      root: 210e9,
      'root;handler': 210e9,
      'root;handler;json.Marshal': 90e9,
      'root;handler;db.Query': 60e9,
      'root;handler;regexp.Compile': 60e9,
    });
    const callers = await flame({ service: 'shop', focus: 'json.Marshal', focusMode: 'callers' });
    expect(byPath(callers.tree)).toEqual({
      root: 90e9,
      'root;json.Marshal': 90e9,
      'root;json.Marshal;handler': 90e9,
      'root;json.Marshal;handler;serve': 90e9,
      'root;json.Marshal;handler;serve;main': 90e9,
    });
    // The top list still covers the whole selection.
    expect(callers.top).toHaveLength(7);
  });

  it('prunes small nodes into [other]', async () => {
    const f = await flame({ service: 'wide', maxNodes: 10 });
    expect(f.totalNodes).toBe(52);
    expect(f.tree.parent).toHaveLength(10);
    const paths = byPath(f.tree);
    expect(paths.root).toBe(1275e6);
    expect(paths['root;main;[other]']).toBe(946e6);
    expect(Object.keys(paths).filter((p) => /;f\d+$/.test(p))).toEqual(['root;main;f50', 'root;main;f49', 'root;main;f48', 'root;main;f47', 'root;main;f46', 'root;main;f45', 'root;main;f44']);
    // pre-order with [other] after its kept siblings
    expect(f.tree.parent.at(-1)).toBe(1);
    expect((await h.apiRaw('GET', `/profiles/flamegraph?${qs({ service: 'wide', type: 'cpu', maxNodes: 5 })}`)).statusCode).toBe(400);
  });

  it('averages snapshot types', async () => {
    const f = await flame({ service: 'mem', type: 'inuse-space' });
    expect(f).toMatchObject({ aggregation: 'avg', unit: 'bytes', profiles: 3, total: 200e6 });
    const t = await h.api<Json>('GET', `/profiles/timeline?${qs({ service: 'mem', type: 'inuse-space', from: FROM, to: TO, step: MIN })}`);
    expect(t.valueUnit).toBe('bytes');
    // hosts are summed within a bucket: 100 MB + 300 MB, then 200 MB
    expect(t.series[0].points).toEqual([
      [Math.floor(T50 / MIN) * MIN, 400e6],
      [Math.floor(T20 / MIN) * MIN, 200e6],
    ]);
  });

  it('lists top functions', async () => {
    const top = async (params: Record<string, string | number>) => (await h.api<Json>('GET', `/profiles/top?${qs({ service: 'shop', type: 'cpu', from: FROM, to: TO, ...params })}`)).functions as Json[];
    const bySelf = await top({});
    expect(bySelf.map((f) => f.name)).toEqual(expect.arrayContaining(['json.Marshal', 'db.Query', 'regexp.Compile', 'runtime.gcBgMarkWorker', 'main', 'serve', 'handler']));
    expect(bySelf[0]).toMatchObject({ name: 'json.Marshal', self: 90e9 });
    expect(bySelf.at(-1)!.self).toBe(0);
    const byTotal = await top({ sort: 'total', limit: 4 });
    expect(byTotal.slice(0, 3).map((f) => f.name).sort()).toEqual(['handler', 'main', 'serve']);
    expect(byTotal[3]).toMatchObject({ name: 'json.Marshal', total: 90e9 });
    expect((await top({ sort: 'name', limit: 2 })).map((f) => f.name)).toEqual(['db.Query', 'handler']);
    expect(await top({ search: 'QUERY' })).toEqual([{ name: 'db.Query', file: '', self: 60e9, total: 60e9 }]);
  });

  it('diffs two selections by share of total', async () => {
    const sel = (version: string) => ({ service: 'shop', type: 'cpu', from: FROM, to: TO, version });
    const d = await h.api<Json>('POST', '/profiles/diff', { a: sel('v1'), b: sel('v2') });
    expect(d.a).toEqual({ profiles: 2, durationMs: 120_000, total: 120e9 });
    expect(d.b).toEqual({ profiles: 1, durationMs: 60_000, total: 120e9 });
    expect(d.regressions.map((c: Json) => [c.name, c.selfA, c.selfB, c.delta])).toEqual([['regexp.Compile', 0, 60e9, 0.5]]);
    expect(d.improvements.map((c: Json) => c.name)).toEqual(['json.Marshal', 'db.Query', 'runtime.gcBgMarkWorker']);
    expect(d.improvements[0]).toMatchObject({ selfShareA: 0.5, selfShareB: 0.25, delta: -0.25 });
    expect(byPath(d.tree, 'totalA')).toMatchObject({ root: 120e9, 'root;main;serve;handler;regexp.Compile': 0 });
    expect(byPath(d.tree, 'totalB')).toMatchObject({ root: 120e9, 'root;main;serve;handler;regexp.Compile': 60e9 });
    const mixed = await h.apiRaw('POST', '/profiles/diff', { a: sel('v1'), b: { ...sel('v2'), type: 'wall' } });
    expect(mixed.statusCode).toBe(400);
  });

  it('computes timelines as cores per bucket, grouped by version or host', async () => {
    const timeline = (params: Record<string, string | number>) => h.api<Json>('GET', `/profiles/timeline?${qs({ service: 'shop', type: 'cpu', from: FROM, to: TO, step: MIN, ...params })}`);
    const b50 = Math.floor(T50 / MIN) * MIN;
    const b20 = Math.floor(T20 / MIN) * MIN;
    const all = await timeline({});
    expect(all).toMatchObject({ step: MIN, valueUnit: 'cores', aggregation: 'sum' });
    expect(all.series).toEqual([{ key: '', points: [[b50, 2], [b20, 2]], avg: 2 }]);
    const hosts = await timeline({ groupBy: 'host' });
    expect(hosts.series).toEqual([
      { key: 'h1', points: [[b50, 1], [b20, 2]], avg: 1.5 },
      { key: 'h2', points: [[b50, 1]], avg: 1 },
    ]);
    const versions = await timeline({ groupBy: 'version', step: 5 * MIN });
    expect(versions.series.map((s: Json) => [s.key, s.points.length])).toEqual([
      ['v1', 1],
      ['v2', 1],
    ]);
    // 120e9 ns over a 5 minute bucket = 0.4 cores
    expect(versions.series[0].points[0][1]).toBe(0.4);
    expect((await h.apiRaw('GET', `/profiles/timeline?${qs({ service: 'shop', type: 'cpu', step: 1000 })}`)).statusCode).toBe(400);
  });

  it('lists services and uploads, with paging', async () => {
    const { services } = await h.api<Json>('GET', `/profiles/services?${qs({ from: FROM, to: TO })}`);
    const shop = services.find((s: Json) => s.service === 'shop');
    expect(shop).toMatchObject({ runtime: 'go', profiles: 3, envs: ['prod'], hosts: ['h1', 'h2'], types: [{ type: 'cpu', unit: 'nanoseconds', profiles: 3 }] });
    expect(shop.versions.map((v: Json) => [v.version, v.profiles])).toEqual([
      ['v1', 2],
      ['v2', 1],
    ]);

    const page1 = await h.api<Json>('GET', `/profiles/list?${qs({ service: 'shop', from: FROM, to: TO, limit: 2 })}`);
    expect(page1.uploads.map((u: Json) => u.uploadId)[0]).toBe(uploads[2]);
    expect(page1.nextCursor).toMatch(/^\d+:[0-9a-f-]{36}$/);
    const page2 = await h.api<Json>('GET', `/profiles/list?${qs({ service: 'shop', from: FROM, to: TO, limit: 2, cursor: page1.nextCursor })}`);
    expect(page2.nextCursor).toBeNull();
    expect([...page1.uploads, ...page2.uploads].map((u: Json) => u.uploadId).sort()).toEqual([...uploads].sort());
    expect(page2.uploads[0].profiles).toMatchObject([{ type: 'cpu', total: 60e9, stacks: 3 }]);
    expect((await h.apiRaw('GET', '/profiles/list?cursor=nope')).statusCode).toBe(400);
  });

  it('downloads an upload or a merged selection as pprof', async () => {
    const one = await h.apiRaw('GET', `/profiles/uploads/${uploads[2]}/pprof`);
    expect(one.statusCode).toBe(200);
    expect(one.headers['content-disposition']).toMatch(/^attachment; filename="shop-\d{4}-\d\d-\d\dT[\d-]+Z\.pb\.gz"$/);
    const p = pprofToUpload(decodePprof(gunzipSync(one.rawPayload)));
    expect(p.profiles.map((x) => [x.type, x.values.reduce((s, v) => s + v, 0)])).toEqual([['cpu', 120e9]]);
    expect(p.startMs).toBe(T20);
    expect(p.stacks.map((s) => s.map((f) => p.frames[f]!.name).join(';')).sort()).toEqual([
      'main;serve;handler;db.Query',
      'main;serve;handler;json.Marshal',
      'main;serve;handler;regexp.Compile',
      'runtime.gcBgMarkWorker',
    ]);

    const merged = await h.apiRaw('GET', `/profiles/download?${qs({ service: 'shop', type: 'cpu', from: FROM, to: TO, version: 'v1' })}`);
    const m = pprofToUpload(decodePprof(gunzipSync(merged.rawPayload)));
    expect(m.profiles[0]!.values.reduce((s, v) => s + v, 0)).toBe(120e9);
    expect((await h.apiRaw('GET', '/profiles/uploads/00000000-0000-4000-8000-000000000000/pprof')).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/profiles/uploads/nope/pprof')).statusCode).toBe(400);
  });

  it('emits profile-derived metrics', async () => {
    const res = await h.api<Json>('POST', '/metrics/query', { query: 'avg:profiling.cpu.cores{service:shop} by {version}', from: FROM, to: TO });
    const max = Object.fromEntries(res.series.map((s: Json) => [s.group.version, s.stats.max]));
    expect(max).toEqual({ v1: 1, v2: 2 });
    const heap = await h.api<Json>('POST', '/metrics/query', { query: 'max:profiling.heap.live_bytes{service:mem}', from: FROM, to: TO });
    expect(heap.series[0].stats.max).toBe(300e6);
  });

  it('validates selectors and requires a session', async () => {
    const bad = async (params: Record<string, string | number>) => (await h.apiRaw('GET', `/profiles/flamegraph?${qs(params)}`)).statusCode;
    expect(await bad({ type: 'cpu' })).toBe(400);
    expect(await bad({ service: 'shop' })).toBe(400);
    expect(await bad({ service: 'shop', type: 'cpu', from: 2000, to: 1000 })).toBe(400);
    expect(await bad({ service: 'shop', type: 'cpu', tags: 'nocolon' })).toBe(400);
    expect(await bad({ service: 'shop', type: 'cpu', uploadId: 'x' })).toBe(400);
    expect((await h.apiRaw('GET', `/profiles/flamegraph?${qs({ service: 'shop', type: 'cpu' })}`, undefined, '')).statusCode).toBe(401);
    const viewer = await h.addUser('Vera', 'viewer');
    const res = await h.apiRaw('GET', `/profiles/flamegraph?${qs({ service: 'shop', type: 'cpu', from: FROM, to: TO })}`, undefined, viewer.cookie);
    expect([res.statusCode, res.json().total]).toEqual([200, 240e9]);
  });
});

describe('code hotspots and endpoints', () => {
  const traceId = newTraceId();
  const root = newSpanId();
  const child = newSpanId();
  const grandchild = newSpanId();
  const remote = newSpanId();
  const otherRoot = newSpanId();

  beforeAll(async () => {
    const startUs = (NOW - 5 * MIN) * 1000;
    await writeSpans(h.opsvorn.ctx, [
      span({ service: 'cart', traceId, spanId: root, kind: 'server', name: 'http.request', resource: 'GET /cart', startUs, durationUs: 80_000 }),
      span({ service: 'cart', traceId, spanId: child, parentSpanId: root, resource: 'loadCart', startUs: startUs + 1000, durationUs: 60_000 }),
      span({ service: 'cart', traceId, spanId: grandchild, parentSpanId: child, resource: 'decode', startUs: startUs + 2000, durationUs: 40_000 }),
      span({ service: 'pricing', traceId, spanId: remote, parentSpanId: child, kind: 'server', resource: 'GET /price', startUs: startUs + 3000, durationUs: 5_000 }),
      span({ service: 'cart', traceId: newTraceId(), spanId: otherRoot, kind: 'server', resource: 'POST /checkout', startUs, durationUs: 50_000 }),
    ]);
    const labels = (spanId: string, rootId: string, endpoint: string) => ({ 'span id': dec(spanId), 'local root span id': dec(rootId), 'trace endpoint': endpoint });
    const f = (...names: string[]) => names.map((name) => ({ name, file: `${name}.go`, line: 1 }));
    const body = encodePprof({
      sampleTypes: [{ type: 'cpu', unit: 'nanoseconds' }],
      samples: [
        { frames: f('main', 'serve', 'handler'), values: [10e6], labels: labels(root, root, 'GET /cart') },
        { frames: f('main', 'serve', 'handler', 'loadCart'), values: [20e6], labels: labels(child, root, 'GET /cart') },
        { frames: f('main', 'serve', 'handler', 'loadCart', 'json.Unmarshal'), values: [30e6], labels: labels(grandchild, root, 'GET /cart') },
        { frames: f('main', 'serve', 'checkout'), values: [40e6], labels: labels(otherRoot, otherRoot, 'POST /checkout') },
        { frames: f('main', 'runtime.gc'), values: [5e6] },
      ],
      startMs: NOW - 5 * MIN,
      durationMs: 60_000,
    });
    const res = await h.send('POST', '/v1/profiles?service=cart&env=prod&runtime=go', body, { headers: { 'content-type': 'application/octet-stream' } });
    expect(res.statusCode).toBe(202);
    expect(res.json().spanSamples).toBe(4);
  });

  const hotspots = (spanId: string, params: Record<string, string> = {}) => h.api<Json>('GET', `/profiles/span/${spanId}?${qs(params)}`);

  it('scopes an entry span to its whole request', async () => {
    const r = await hotspots(root, { traceId });
    expect(r).toMatchObject({ spanId: root, service: 'cart', endpoint: 'GET /cart', scope: 'root', spans: 3, type: 'cpu', unit: 'nanoseconds', total: 60e6 });
    expect(r.types).toEqual([{ type: 'cpu', unit: 'nanoseconds', total: 60e6 }]);
    expect(byPath(r.tree)).toEqual({
      root: 60e6,
      'root;main': 60e6,
      'root;main;serve': 60e6,
      'root;main;serve;handler': 60e6,
      'root;main;serve;handler;loadCart': 50e6,
      'root;main;serve;handler;loadCart;json.Unmarshal': 30e6,
    });
    expect(r.top[0]).toMatchObject({ name: 'json.Unmarshal', self: 30e6 });
  });

  it('scopes inner spans to themselves and their same-service descendants', async () => {
    expect(await hotspots(child, { traceId })).toMatchObject({ scope: 'children', spans: 2, total: 50e6, endpoint: 'GET /cart' });
    expect(await hotspots(grandchild, { traceId, type: 'wall' })).toMatchObject({ scope: 'span', spans: 1, total: 30e6, type: 'cpu' });
    // without the trace: samples labelled with the span (as active or local root span)
    expect(await hotspots(child)).toMatchObject({ scope: 'span', total: 20e6 });
    expect(await hotspots(root)).toMatchObject({ scope: 'span', total: 60e6 });
    expect(await hotspots(newSpanId())).toMatchObject({ types: [], type: null, total: 0, tree: null, top: [] });
    expect((await h.apiRaw('GET', '/profiles/span/not-a-span')).statusCode).toBe(400);
  });

  it('breaks profiles down by endpoint', async () => {
    const e = await h.api<Json>('GET', `/profiles/endpoints?${qs({ service: 'cart', type: 'cpu', from: FROM, to: TO })}`);
    expect(e).toEqual({
      type: 'cpu',
      unit: 'nanoseconds',
      total: 100e6,
      endpoints: [
        { endpoint: 'GET /cart', total: 60e6, share: 0.6, requests: 1 },
        { endpoint: 'POST /checkout', total: 40e6, share: 0.4, requests: 1 },
      ],
    });
    const f = await flame({ service: 'cart', endpoint: 'GET /cart' });
    expect([f.total, f.profiles]).toEqual([60e6, 1]);
    expect((await flame({ service: 'cart' })).total).toBe(105e6);
    const t = await h.api<Json>('GET', `/profiles/timeline?${qs({ service: 'cart', type: 'cpu', from: FROM, to: TO, step: MIN, endpoint: 'POST /checkout' })}`);
    expect(t.series[0].points).toEqual([[Math.floor((NOW - 5 * MIN) / MIN) * MIN, 0.0006667]]);
  });
});

// ------------------------------------------------------------------ storage maintenance

describe('rollups', () => {
  const H0 = Math.floor(NOW / HOUR) * HOUR - 3 * HOUR;
  const range = { service: 'rolled', from: H0 - 30 * MIN, to: H0 + 2 * HOUR + 30 * MIN };

  beforeAll(async () => {
    const w = (stacks: Record<string, number>, startMs: number, version: string, host: string, tags: Record<string, string> = {}) =>
      writeFolded(stacks, { service: 'rolled', startMs, version, host, tags }, 'cpu', 'nanoseconds');
    await w({ 'main;a': 1e9 }, H0 - 10 * MIN, 'r1', 'h1');
    await w({ 'main;a': 2e9, 'main;b': 1e9 }, H0 + 10 * MIN, 'r1', 'h1');
    await w({ 'main;a': 2e9 }, H0 + 20 * MIN, 'r1', 'h2');
    await w({ 'main;a': 1e9 }, H0 + 30 * MIN, 'r1', 'h1');
    await w({ 'main;b': 4e9 }, H0 + 50 * MIN, 'r2', 'h1', { region: 'eu' });
    await w({ 'main;c': 8e9 }, H0 + 65 * MIN, 'r2', 'h1');
  });

  it('answers complete hours from hourly rollups with identical results', async () => {
    const snapshot = async () => {
      const all = await flame(range);
      const pick = ({ profiles, durationMs, total, tree }: Json) => ({ profiles, durationMs, total, tree });
      return {
        all: pick(all),
        r1: pick(await flame({ ...range, version: 'r1' })),
        h1: pick(await flame({ ...range, host: 'h1' })),
        eu: pick(await flame({ ...range, tags: 'region:eu' })),
        hours: pick(await flame({ ...range, from: H0, to: H0 + 2 * HOUR })),
      };
    };
    const before = await snapshot();
    expect(before.all).toMatchObject({ profiles: 6, total: 19e9 });
    expect(before.r1.total).toBe(7e9);
    expect(before.eu.total).toBe(4e9);
    expect(before.hours.total).toBe(18e9);

    // Only hours ending before the cut are rolled up (the other tests' data is more recent).
    expect(await rollupProfiles(h.opsvorn.ctx, H0 + 2 * HOUR + 5 * MIN)).toEqual({ profiles: 6, buckets: 5 });
    expect(await rollupProfiles(h.opsvorn.ctx, H0 + 2 * HOUR + 5 * MIN)).toEqual({ profiles: 0, buckets: 0 });
    expect(await snapshot()).toEqual(before);
    // The individual uploads stay listed and downloadable.
    expect(await uploadsOf('rolled', { from: H0 - HOUR, to: NOW })).toHaveLength(6);
  });
});

describe('merge performance', () => {
  it('merges 60 profiles of 3k stacks quickly', async () => {
    let seed = 42;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    // A layered call graph: each function calls 4 functions of the next layer.
    const layers = 24;
    const width = 60;
    const name = (layer: number, i: number) => `pkg${layer % 12}/sub${i % 7}.Func${layer}_${i}`;
    const callees = Array.from({ length: layers }, () => Array.from({ length: width }, () => Array.from({ length: 4 }, () => Math.floor(rnd() * width))));
    const stacks = new Set<string>();
    while (stacks.size < 3000) {
      const depth = 6 + Math.floor(rnd() * 18);
      let i = Math.floor(rnd() * 3);
      const path = [name(0, i)];
      for (let l = 1; l < depth; l++) {
        i = callees[l - 1]![i]![Math.floor(rnd() * 4)]!;
        path.push(name(l, i));
      }
      stacks.add(path.join(';'));
    }
    const list = [...stacks];
    let expected = 0;
    const t0 = performance.now();
    for (let p = 0; p < 60; p++) {
      const text = list.map((s) => {
        const v = (1 + Math.floor(rnd() * 50)) * 10_000_000;
        expected += v;
        return `${s} ${v}`;
      });
      const upload = parseFolded(text.join('\n'), { type: 'cpu', unit: 'nanoseconds', scale: 1 });
      await writeProfiles(h.opsvorn.ctx, upload, { service: 'perf', source: 'pprof', startMs: NOW - 59 * MIN + p * MIN, durationMs: 60_000, host: `perf-${p % 4}` }, { metrics: false });
    }
    const writeMs = performance.now() - t0;

    const timings: number[] = [];
    let f: Json = {};
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      f = await h.api<Json>('POST', '/profiles/flamegraph', { service: 'perf', type: 'cpu', from: NOW - HOUR, to: NOW + MIN });
      timings.push(Math.round(performance.now() - t));
    }
    expect(f.profiles).toBe(60);
    expect(f.total).toBe(expected);
    expect(f.tree.parent.length).toBeLessThanOrEqual(5000);
    console.info(`profiling perf: wrote 60 x 3000 stacks in ${Math.round(writeMs)} ms; flame graph (cold, warm, warm) ${timings.join(', ')} ms; ${f.totalNodes} nodes`);
    // The target is ~300 ms on PGlite; keep headroom for slow CI machines.
    expect(Math.min(...timings.slice(1))).toBeLessThan(1500);
  }, 120_000);
});

describe('self-profiling', () => {
  function burnCpu(ms: number): number {
    const end = performance.now() + ms;
    let x = 0;
    while (performance.now() < end) x += Math.sqrt(x + 1);
    return x;
  }

  it('records the Opsvorn process and stores it as service "opsvorn"', async () => {
    const profiler = new SelfProfiler(h.opsvorn.ctx, { durationMs: 300, samplingIntervalUs: 1000, firstDelayMs: 60_000 });
    await profiler.start();
    try {
      const recording = profiler.recordOnce();
      await new Promise((r) => setTimeout(r, 20));
      burnCpu(150);
      await recording;
    } finally {
      await profiler.stop();
    }
    expect(profiler.stats).toMatchObject({ profiles: 1, failures: 0, lastError: null });
    expect(profiler.stats.lastCostMs).toBeGreaterThanOrEqual(0);
    const [upload] = await uploadsOf(SELF_SERVICE);
    expect(upload).toMatchObject({ source: 'self', runtime: 'node', tags: { 'process.pid': String(process.pid) } });
    expect(upload!.profiles.map((p: Json) => p.type)).toEqual(['cpu']);
    const f = await flame({ service: SELF_SERVICE, from: NOW - HOUR, to: Date.now() + MIN });
    expect(f.top.map((t: Json) => t.name)).toContain('burnCpu');
  });
});

describe('retention', () => {
  it('deletes expired profiles and garbage-collects frames and stacks', async () => {
    const removed = await applyProfileRetention(h.opsvorn.ctx, Date.now() + 10 * DAY);
    expect(removed.profiles).toBeGreaterThan(60);
    expect(removed.spanSamples).toBe(6);
    expect(removed.rollups).toBe(5);
    expect(removed.stacks).toBeGreaterThan(3000);
    expect(removed.frames).toBeGreaterThan(1000);
    expect(await uploadsOf('shop')).toEqual([]);

    // Frame and stack ids cached before the collection are not reused.
    await writeFolded({ 'main;serve;handler;json.Marshal': 5e9 }, { service: 'shop', startMs: Date.now() - MIN });
    const f = await flame({ service: 'shop', from: NOW - HOUR, to: Date.now() + MIN });
    expect(byPath(f.tree)).toEqual({ root: 5e9, 'root;main': 5e9, 'root;main;serve': 5e9, 'root;main;serve;handler': 5e9, 'root;main;serve;handler;json.Marshal': 5e9 });
  });
});
