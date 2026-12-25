// Datadog APM intake on the main port: tracers keyed by path (/datadog/<key>), the Datadog Agent's
// forwarding routes (AgentPayload, stats, host metadata), DogStatsD over HTTP and Jaeger remote sampling.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ddStatsTotals } from '../src/telemetry/wire/agent-payload';
import { dogstatsdProxyAggregator } from '../src/telemetry/wire/dogstatsd';
import { encodeMsgpack } from '../src/telemetry/wire/msgpack';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';
import { ddSpan, encodeAgentPayload, SAMPLE_TRACES, sampleAgentPayload, tracerPayload } from './wire-helpers';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

interface TracerFixture {
  tracer: string;
  method: string;
  path: string;
  headers: Record<string, string>;
}

const fixtureDir = new URL('./fixtures/wire/', import.meta.url);
const fixture = (name: string) => fs.readFileSync(new URL(name, fixtureDir));
const manifest = JSON.parse(fixture('dd-tracers.json').toString('utf8')) as Record<string, TracerFixture>;
const tracerFixtures = Object.entries(manifest).filter(([name]) => !name.startsWith('_'));

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

/** A tracer request with the key in the URL only, like DD_TRACE_AGENT_URL=https://opsvorn/datadog/<key>. */
const tracer = (method: string, path: string, payload?: string | Buffer, headers: Record<string, string> = {}) =>
  h.send(method, `/datadog/${h.key}${path}`, payload, { key: null, headers });

/** A Datadog Agent request: key in DD-API-KEY. */
const agent = (path: string, payload: Buffer | string, headers: Record<string, string>) => h.send('POST', path, payload, { key: null, headers: { 'dd-api-key': h.key, ...headers } });

const AGENT_HEADERS = { 'content-type': 'application/x-protobuf', 'x-datadog-reported-languages': 'python,go' };

describe('Datadog tracers on the main port', () => {
  it.each(tracerFixtures)('stores %s as recorded from the real tracer', async (name, info) => {
    const res = await tracer(info.method, info.path, fixture(name), info.headers);
    expect(res.statusCode).toBe(200);
    if (info.path.startsWith('/v0.3')) expect(res.body).toBe('OK\n');
    else expect(res.json()).toEqual({ rate_by_service: { 'service:,env:': 1 } });

    const js = name.startsWith('dd-js');
    expect(stores.spans).toHaveLength(js ? 18 : 8);
    // One trace was rejected in code (manual.drop, priority -1): counted for trace metrics, not stored.
    const dropped = stores.spans.filter((s) => !s.keep);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.attributes._sampling_priority_v1).toBe(-1);
    for (const s of stores.spans) {
      expect(s).toMatchObject({ env: 'interop', host: null, sampling: 'datadog' });
      expect(s.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(s.resourceAttributes).toMatchObject({
        'telemetry.sdk.name': 'datadog',
        'telemetry.sdk.language': js ? 'nodejs' : 'python',
        'telemetry.sdk.version': info.headers['datadog-meta-tracer-version'],
      });
    }
    expect(new Set(stores.spans.map((s) => s.service))).toEqual(new Set(js ? ['shop-web', 'shop-web-postgres'] : ['shop-api']));
    expect(stores.spans.some((s) => s.status === 'error')).toBe(true);
  });

  it('reads JSON v0.4 payloads and 128-bit trace ids', async () => {
    const start = (Date.now() - 5_000) * 1e6;
    const traces = [
      [
        {
          trace_id: 7,
          span_id: 1,
          parent_id: 0,
          name: 'rack.request',
          resource: 'GET /cart',
          service: 'storefront',
          type: 'web',
          start,
          duration: 2_500_000,
          error: 0,
          meta: { env: 'prod', 'http.status_code': '200', '_dd.p.tid': '6789abcd00000000' },
          metrics: { _sampling_priority_v1: 1 },
        },
      ],
    ];
    const res = await tracer('PUT', '/v0.4/traces', JSON.stringify(traces), { 'content-type': 'application/json', 'datadog-meta-lang': 'ruby' });
    expect(res.statusCode).toBe(200);
    expect(stores.spans).toHaveLength(1);
    expect(stores.spans[0]).toMatchObject({
      traceId: '6789abcd000000000000000000000007',
      service: 'storefront',
      name: 'rack.request',
      resource: 'GET /cart',
      kind: 'server',
      env: 'prod',
      keep: true,
      attributes: { 'http.response.status_code': 200 },
      resourceAttributes: { 'telemetry.sdk.language': 'ruby' },
    });
  });

  it('serves rates by version: {} while the tracer is current', async () => {
    const body = fixture('dd-py-v04.msgpack');
    const first = await tracer('POST', '/v0.4/traces', body, { 'content-type': 'application/msgpack', 'datadog-rates-payload-version': 'stale' });
    const version = first.headers['datadog-rates-payload-version'];
    expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(first.json()).toHaveProperty('rate_by_service');
    const again = await tracer('POST', '/v0.4/traces', body, { 'content-type': 'application/msgpack', 'datadog-rates-payload-version': String(version) });
    expect(again.headers['datadog-rates-payload-version']).toBe(version);
    expect(again.json()).toEqual({});
    expect(stores.spans).toHaveLength(16);
  });

  it('authenticates with the key in the path, a header or the query string', async () => {
    const body = fixture('dd-py-v05.msgpack');
    const headers = { 'content-type': 'application/msgpack' };
    const bad = await h.send('POST', '/datadog/vgi_nope/v0.5/traces', body, { key: null, headers });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toHaveProperty('error');
    expect((await h.send('POST', '/datadog/-/v0.5/traces', body, { headers })).statusCode).toBe(200);
    expect((await h.send('POST', `/datadog/-/v0.5/traces?api-key=${h.key}`, body, { key: null, headers })).statusCode).toBe(200);
    expect(stores.spans).toHaveLength(16);
  });

  it('rejects malformed payloads with 400 and stores nothing', async () => {
    const res = await tracer('PUT', '/v0.5/traces', Buffer.from([0x92, 0x91, 0xa1]), { 'content-type': 'application/msgpack' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^Invalid payload/);
    const notTraces = await tracer('PUT', '/v0.4/traces', encodeMsgpack({ not: 'a list' }), { 'content-type': 'application/msgpack' });
    expect(notTraces.statusCode).toBe(400);
    expect(stores.calls).toBe(0);
  });

  it('advertises only what it implements in /info', async () => {
    const res = await tracer('GET', '/info');
    expect(res.statusCode).toBe(200);
    const info = res.json();
    expect(info.version).toMatch(/^opsvorn-/);
    expect(info.client_drop_p0s).toBe(false);
    expect(info.endpoints).toEqual(expect.arrayContaining(['/v0.4/traces', '/v0.5/traces', '/v0.7/traces', '/dogstatsd/v2/proxy', '/telemetry/proxy/']));
    expect(info.endpoints).not.toContain('/v0.6/stats');
    expect(info.endpoints).not.toContain('/evp_proxy/v4/');
  });

  it('accepts telemetry and legacy service metadata, and has no remote configuration', async () => {
    const telemetry = await tracer('POST', '/telemetry/proxy/api/v2/apmtelemetry', JSON.stringify({ request_type: 'app-started' }), { 'content-type': 'application/json' });
    expect(telemetry.statusCode).toBe(202);
    const services = await tracer('PUT', '/v0.4/services', JSON.stringify({ web: { app: 'flask' } }), { 'content-type': 'application/json' });
    expect([services.statusCode, services.body]).toEqual([200, 'OK\n']);
    expect((await tracer('POST', '/v0.7/config', JSON.stringify({}), { 'content-type': 'application/json' })).statusCode).toBe(404);
    expect(stores.calls).toBe(0);
  });

  it('counts client stats a tracer sends anyway', async () => {
    const before = ddStatsTotals(h.opsvorn.ctx).hits;
    const stats = encodeMsgpack({
      Hostname: 'web-1',
      Env: 'prod',
      Version: '1.0',
      Stats: [{ Start: 1, Duration: 10_000_000_000, Stats: [{ Service: 'shop-web', Name: 'web.request', Resource: 'GET /', Hits: 12, Errors: 2, Duration: 1e9, TopLevelHits: 12 }] }],
    });
    const res = await tracer('PUT', '/v0.6/stats', stats, { 'content-type': 'application/msgpack' });
    expect(res.statusCode).toBe(200);
    expect(ddStatsTotals(h.opsvorn.ctx).hits - before).toBe(12);
  });

  it('aggregates DogStatsD lines sent over HTTP', async () => {
    const lines = 'shop.checkout.count:3|c|#env:prod,team:payments\nshop.checkout.latency:120|ms|#env:prod\n\0';
    const res = await tracer('POST', '/dogstatsd/v2/proxy', lines, { 'content-type': 'text/plain' });
    expect(res.statusCode).toBe(200);
    expect(stores.metrics).toHaveLength(0);
    await dogstatsdProxyAggregator(h.opsvorn.ctx, false)!.flush();
    const names = new Set(stores.metrics.map((m) => m.name));
    expect(names.has('shop.checkout.count')).toBe(true);
    expect([...names].some((n) => n.startsWith('shop.checkout.latency'))).toBe(true);
    expect(stores.metrics.find((m) => m.name === 'shop.checkout.count')!.tags).toMatchObject({ env: 'prod', team: 'payments' });
  });
});

describe('Datadog Agent forwarding', () => {
  const base = 1767225600000000000n; // the zstd fixture is sampleAgentPayload(2026-01-01T00:00:00Z)

  const weights = () => Object.fromEntries(stores.spans.map((s) => [s.spanId, s.weight ?? 1]));

  it('stores what the Agent kept, weighted by its sampling rates', async () => {
    const res = await agent('/api/v0.2/traces', zlib.gzipSync(sampleAgentPayload(base)), { ...AGENT_HEADERS, 'content-encoding': 'gzip' });
    expect(res.statusCode).toBe(202);
    expect(stores.spans).toHaveLength(6);
    expect(stores.spans.every((s) => s.keep && s.sampling === 'datadog')).toBe(true);
    // 25% priority sampler → 4; manual keep → 1; error sampler (0.2 + 0.8 × 0.5) → 2; single span → 1; no-priority 50% → 2.
    expect(weights()).toEqual({
      '0000000000000100': 4,
      '0000000000000101': 4,
      '0000000000000200': 1,
      '0000000000000300': 2,
      '0000000000000400': 1,
      '0000000000000500': 2,
    });
    const checkout = stores.spans.find((s) => s.service === 'checkout')!;
    expect(checkout).toMatchObject({ env: 'staging', host: 'web-7', traceId: `6789abcd00000000${SAMPLE_TRACES.noPriority.toString(16).padStart(16, '0')}` });
    expect(stores.spans.find((s) => s.service === 'orders')).toMatchObject({ env: 'prod', host: 'dd-agent-1' });
  });

  it('decodes zstd payloads (Agent 7.6x default) to the same spans', async () => {
    const res = await agent('/api/v0.2/traces', fixture('zstd/agent-payload.pb.zst'), { ...AGENT_HEADERS, 'content-encoding': 'zstd' });
    expect(res.statusCode).toBe(202);
    const viaZstd = stores.spans.map((s) => ({ ...s }));
    stores.reset();
    await agent('/api/v0.2/traces', zlib.gzipSync(sampleAgentPayload(base)), { ...AGENT_HEADERS, 'content-encoding': 'gzip' });
    expect(viaZstd).toEqual(stores.spans);
  });

  it('rejects requests without a valid key and corrupt bodies', async () => {
    const payload = zlib.gzipSync(sampleAgentPayload(base));
    const anon = await h.send('POST', '/api/v0.2/traces', payload, { key: null, headers: { ...AGENT_HEADERS, 'content-encoding': 'gzip' } });
    expect(anon.statusCode).toBe(401);
    const corrupt = await agent('/api/v0.2/traces', Buffer.from('not gzip'), { ...AGENT_HEADERS, 'content-encoding': 'gzip' });
    expect(corrupt.statusCode).toBe(400);
    const zstdCorrupt = await agent('/api/v0.2/traces', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 1, 2, 3]), { ...AGENT_HEADERS, 'content-encoding': 'zstd' });
    expect(zstdCorrupt.statusCode).toBe(400);
    expect(stores.calls).toBe(0);
  });

  it('counts APM stats', async () => {
    const before = ddStatsTotals(h.opsvorn.ctx).hits;
    const payload = encodeMsgpack({
      AgentHostname: 'dd-agent-1',
      AgentEnv: 'prod',
      AgentVersion: '7.75.0',
      ClientComputed: false,
      Stats: [
        { Hostname: '', Env: 'prod', Stats: [{ Start: 1, Duration: 10, Stats: [{ Service: 'orders', Name: 'flask.request', Hits: 40, Errors: 1, TopLevelHits: 40 }] }] },
        { Hostname: '', Env: 'prod', Stats: [{ Start: 1, Duration: 10, Stats: [{ Service: 'checkout', Name: 'http.request', Hits: 2, Errors: 0, TopLevelHits: 2 }] }] },
      ],
    });
    const res = await agent('/api/v0.2/stats', zlib.gzipSync(payload), { 'content-type': 'application/msgpack', 'content-encoding': 'gzip' });
    expect(res.statusCode).toBe(202);
    expect(ddStatsTotals(h.opsvorn.ctx).hits - before).toBe(42);
  });

  it('stores the readable tracer payloads and warns once about the indexed format', async () => {
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    try {
      const payload = encodeAgentPayload({
        hostName: 'dd-agent-9',
        env: 'prod',
        tracerPayloads: [
          tracerPayload({
            chunks: [{ priority: 1, origin: '', tags: {}, droppedTrace: false, spans: [ddSpan({ service: 'orders', name: 'flask.request', traceId: 0x77n, spanId: 0x770n, start: base })] }],
          }),
        ],
        idxPayloads: [Buffer.from([0x0a, 0x00]), Buffer.from([0x0a, 0x00])],
      });
      for (let i = 0; i < 2; i++) expect((await agent('/api/v0.2/traces', payload, AGENT_HEADERS)).statusCode).toBe(202);
      expect(stores.spans.map((s) => [s.service, s.host])).toEqual([
        ['orders', 'dd-agent-9'],
        ['orders', 'dd-agent-9'],
      ]);
      const warnings = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('indexed format'));
      expect(warnings).toEqual(['Datadog Agent on dd-agent-9: 2 tracer payloads use the indexed format (trace API v1.0), which Opsvorn does not read; their spans were dropped']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Datadog Agent host metadata', () => {
  const host = (name: string) => h.api<{ host: { tags: Record<string, string>; meta: Record<string, unknown>; sources: string[] } }>('GET', `/infrastructure/hosts/${name}`);

  it('records the v5 host payload (/intake)', async () => {
    const gohai = {
      cpu: { cpu_cores: '2', cpu_logical_processors: '4', model_name: 'Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz' },
      memory: { swap_total: '0kB', total: '16493600768' },
      network: { interfaces: [{ name: 'ens5', ipv4: ['172.31.10.20'], ipv6: ['fe80::1ff:fe23:4567:890a'] }], ipaddress: '172.31.10.20', ipaddressv6: 'fe80::1ff:fe23:4567:890a' },
      platform: { GOOARCH: 'amd64', GOOS: 'linux', hostname: 'ip-172-31-10-20', kernel_name: 'Linux', kernel_release: '6.8.0-1015-aws', machine: 'x86_64' },
    };
    const payload = {
      apiKey: 'ignored',
      agentVersion: '7.75.0',
      internalHostname: 'i-0123456789abcdef0',
      os: 'linux',
      systemStats: { cpuCores: 1, machine: 'amd64', platform: 'linux', processor: 'Intel(R) Xeon(R)', macV: ['', '', ''], nixV: ['ubuntu', '24.04', ''], winV: ['', '', ''] },
      meta: { 'socket-hostname': 'ip-172-31-10-20', hostname: 'i-0123456789abcdef0', 'instance-id': 'i-0123456789abcdef0', 'cluster-name': 'prod-cluster' },
      'host-tags': { system: ['env:prod', 'team:infra', 'availability-zone:us-east-1b', 'instance-type:m5.large'] },
      gohai: JSON.stringify(gohai),
    };
    const res = await agent('/intake/', zlib.deflateSync(JSON.stringify(payload)), { 'content-type': 'application/json', 'content-encoding': 'deflate' });
    expect(res.statusCode).toBe(202);
    const { host: h1 } = await host('i-0123456789abcdef0');
    expect(h1.sources).toContain('datadog-agent');
    expect(h1.tags).toMatchObject({ env: 'prod', team: 'infra', cluster_name: 'prod-cluster' });
    expect(h1.meta).toMatchObject({
      os: 'Ubuntu 24.04',
      platform: 'linux',
      arch: 'x64',
      kernel: '6.8.0-1015-aws',
      cpuCores: 4,
      memoryTotalBytes: 16493600768,
      ips: ['172.31.10.20'],
      agentVersion: '7.75.0',
      cloud: { provider: 'aws', region: 'us-east-1', instanceType: 'm5.large' },
    });
  });

  it('records inventory host metadata and ignores other metadata payloads', async () => {
    const inventory = {
      hostname: 'web-9',
      timestamp: Date.now() * 1e6,
      uuid: 'f1e2d3c4',
      host_metadata: {
        cpu_cores: 4,
        cpu_logical_processors: 8,
        cpu_model: 'AMD EPYC 7R13',
        kernel_release: '6.1.0-28-cloud-arm64',
        os: 'GNU/Linux',
        os_version: 'debian 12.5',
        cpu_architecture: 'aarch64',
        memory_total_kb: 16384000,
        ip_address: '10.0.0.9',
        agent_version: '7.60.1',
        cloud_provider: 'GCP',
        'instance-type': 'n2-standard-4',
      },
    };
    expect((await agent('/api/v1/metadata', zlib.gzipSync(JSON.stringify(inventory)), { 'content-type': 'application/json', 'content-encoding': 'gzip' })).statusCode).toBe(202);
    const { host: web9 } = await host('web-9');
    expect(web9.meta).toMatchObject({ os: 'Debian 12.5', arch: 'arm64', cpuCores: 8, cpuModel: 'AMD EPYC 7R13', memoryTotalBytes: 16_777_216_000, cloud: { provider: 'gcp' } });

    const checks = { hostname: 'web-10', timestamp: 1, check_metadata: { cpu: [{ config_hash: 'x' }] } };
    expect((await agent('/api/v1/metadata', JSON.stringify(checks), { 'content-type': 'application/json' })).statusCode).toBe(202);
    expect((await h.apiRaw('GET', '/infrastructure/hosts/web-10')).statusCode).toBe(404);

    const bad = await agent('/api/v2/host_metadata', '{"hostname":', { 'content-type': 'application/json' });
    expect(bad.statusCode).toBe(400);
  });

  it('keeps the host up from the Agent heartbeat (datadog.agent.up check runs)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    const checkRuns = (sec: number) =>
      agent(
        '/api/v1/check_run',
        JSON.stringify([
          { check: 'datadog.agent.up', host_name: 'db-7', timestamp: sec, status: 0, message: '', tags: [] },
          { check: 'ntp.in_sync', host_name: 'db-8', timestamp: sec, status: 0, message: '', tags: [] },
        ]),
        { 'content-type': 'application/json' },
      );
    const seen = async () => (await h.api<{ host: { sources: string[]; lastSeenAt: string; lastReportAt: string | null } }>('GET', '/infrastructure/hosts/db-7')).host;

    expect((await checkRuns(now - 300)).statusCode).toBe(202);
    expect(await seen()).toMatchObject({ sources: ['datadog-agent'], lastSeenAt: iso(now - 300), lastReportAt: iso(now - 300) });
    expect(stores.metrics.map((m) => `${m.name}@${m.host}`)).toEqual(['datadog.agent.up.status@db-7', 'ntp.in_sync.status@db-8']);

    // At most one sighting a minute per host.
    await checkRuns(now - 285);
    expect((await seen()).lastSeenAt).toBe(iso(now - 300));
    await checkRuns(now - 180);
    expect(await seen()).toMatchObject({ lastSeenAt: iso(now - 180), lastReportAt: iso(now - 180) });

    // Other service checks are stored but are not a heartbeat.
    expect((await h.apiRaw('GET', '/infrastructure/hosts/db-8')).statusCode).toBe(404);
  });
});

describe('Jaeger remote sampling', () => {
  let ruleId = '';
  beforeAll(async () => {
    ({ id: ruleId } = await h.api<{ id: string }>('POST', '/sampling/rules', { service: 'shop-web', mode: 'fixed', sampleRate: 0.5 }));
  });
  afterAll(async () => {
    if (ruleId) await h.api('DELETE', `/sampling/rules/${ruleId}`);
  });

  it('serves the strategy with an ETag and 304 for unchanged strategies', async () => {
    const res = await h.send('GET', '/sampling?service=shop-web');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      strategyType: 'PROBABILISTIC',
      probabilisticSampling: { samplingRate: 0.5 },
      operationSampling: { defaultSamplingProbability: 0.5, defaultLowerBoundTracesPerSecond: 0, perOperationStrategies: [], defaultUpperBoundTracesPerSecond: 0 },
    });
    const etag = String(res.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    expect(res.headers['cache-control']).toBe('private, max-age=30');
    const cached = await h.send('GET', '/sampling?service=shop-web', undefined, { headers: { 'if-none-match': `W/${etag}` } });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
  });

  it('answers 404 while no rule or adaptive target applies, so clients keep their own settings', async () => {
    const res = await h.send('GET', '/sampling?service=billing&env=production', undefined, { headers: { 'if-none-match': '*' } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('No sampling rule or adaptive target applies to service "billing" in environment "production": keep the local sampling settings');
    expect(res.headers['cache-control']).toBe('private, max-age=30');
    expect(res.headers.etag).toBeUndefined();
  });

  it('takes the key from the query string and validates the service', async () => {
    expect((await h.send('GET', `/sampling?service=shop-web&api-key=${h.key}`, undefined, { key: null })).statusCode).toBe(200);
    expect((await h.send('GET', `/datadog/${h.key}/sampling?service=shop-web`, undefined, { key: null })).statusCode).toBe(200);
    expect((await h.send('GET', '/sampling?service=shop-web', undefined, { key: null })).statusCode).toBe(401);
    const missing = await h.send('GET', '/sampling');
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/service/);
  });
});
