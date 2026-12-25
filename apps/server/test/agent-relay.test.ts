import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox, Unacceptable } from '../src/agent/outbox';
import { changeEvents } from '../src/db/schema';
import { flowAggregator } from '../src/telemetry/network/aggregate';
import { encodeNetflowV5 } from '../src/telemetry/network/netflow';
import { frameMessage } from '../src/telemetry/wire/grpc';
import { bootIntake, cat, type Harness, nanos, otlp as otlpPb, pb } from './intake-helpers';
import { stores } from './intake-stores';
import { tcpSend, udpSend } from './shippers-helpers';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

let h: Harness;
let url = '';
beforeAll(async () => {
  h = await bootIntake();
  url = await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(() => h.close());
beforeEach(() => stores.reset());

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** The agent as its own process on the host edge-1, with every port turned off that `env` does not set. */
async function startAgent(env: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'opsvorn-agent-'));
  const agent = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/agent/main.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      PATH: process.env.PATH, OPSVORN_URL: url, OPSVORN_INGEST_KEY: h.key, OPSVORN_HOSTNAME: 'edge-1', OPSVORN_ENV: 'staging', OPSVORN_STATE_DIR: dir,
      OPSVORN_GRPC_PORT: '0', OPSVORN_TRACING_PORT: '0', OPSVORN_STATSD_PORT: '0', ...env,
    },
  });
  let output = '';
  agent.stdout.on('data', (d) => (output += d));
  agent.stderr.on('data', (d) => (output += d));
  const remove = async () => {
    agent.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  };
  return { agent, output: () => output, remove };
}

/** Calls OpenTelemetry's trace service over gRPC and returns the status of the call. */
async function exportTrace(port: number, message: Buffer): Promise<{ status: string; message: string }> {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  try {
    const call = session.request({ ':method': 'POST', ':path': '/opentelemetry.proto.collector.trace.v1.TraceService/Export', 'content-type': 'application/grpc', te: 'trailers' });
    let last: http2.IncomingHttpHeaders = {};
    call.on('response', (headers) => (last = { ...last, ...headers }));
    call.on('trailers', (headers) => (last = { ...last, ...headers }));
    call.resume().end(frameMessage(message));
    await once(call, 'close');
    return { status: String(last['grpc-status']), message: String(last['grpc-message'] ?? '') };
  } finally {
    session.close();
  }
}

const spanMessage = (service: string) => {
  const span = cat(pb.hex(1, '5b8efff798038103d269b633813fc60c'), pb.hex(2, 'eee19b7ec3c1b174'), pb.string(5, 'GET /cart'), pb.uint(6, 2), pb.fixed64(7, nanos(Date.now() - 100)), pb.fixed64(8, nanos(Date.now())));
  return pb.msg(1, otlpPb.resource({ 'service.name': service }), pb.msg(2, otlpPb.scope('checkout', '1'), pb.msg(2, span)));
};

describe('a machine with the agent', () => {
  it('receives StatsD, syslog, Graphite and network flows, and reads Prometheus endpoints only it can reach', async () => {
    const exporter = http.createServer((req, res) => {
      const allowed = req.headers.authorization === `Basic ${Buffer.from('reader:p@ss').toString('base64')}`;
      res.writeHead(allowed ? 200 : 401, { 'content-type': 'text/plain; version=0.0.4' }).end('# TYPE orders_open gauge\norders_open{shop="berlin"} 7\n');
    });
    const taken = net.createServer().listen(0, '127.0.0.1');
    exporter.listen(0, '127.0.0.1');
    await Promise.all([once(taken, 'listening'), once(exporter, 'listening')]);
    const web = (exporter.address() as net.AddressInfo).port;
    const [otlp, statsd, syslog, netflow] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
    const graphite = (taken.address() as net.AddressInfo).port;
    const { agent, output, remove } = await startAgent({
      OPSVORN_TAGS: 'team:shop', OPSVORN_CLOUD_PROVIDER: 'aws', OPSVORN_OTLP_PORT: String(otlp), OPSVORN_STATSD_PORT: String(statsd), OPSVORN_SYSLOG_PORT: String(syslog),
      OPSVORN_NETFLOW_PORT: String(netflow), OPSVORN_GRAPHITE_PORT: String(graphite), OPSVORN_SCRAPE: `orders=http://reader:p%40ss@127.0.0.1:${web}/metrics`,
    });
    try {
      // The port of another program is reported, and everything else works.
      await vi.waitFor(() => {
        for (const what of [`StatsD on port ${statsd}.`, `syslog on port ${syslog}.`, `network flows on port ${netflow}.`]) expect(output()).toContain(`Receiving ${what}`);
        expect(output()).toContain(`another program uses port ${graphite} of 127.0.0.1. Set OPSVORN_GRAPHITE_PORT to a free port, or to 0 to turn this off.`);
      }, { timeout: 20_000, interval: 100 });
      await udpSend(statsd, ['carts:2|c|#page:home\ncarts:3|c|#page:home\nvisitors:ann|s\nvisitors:bo|s\nvisitors:ann|s\nnot a metric', '_e{7,4}:Release|v2.1|t:success|#service:shop']);
      await udpSend(syslog, ['<11>1 2024-05-01T11:00:00Z - shop 42 - - Card declined']);
      await tcpSend(syslog, ['<14>1 - fw-1 kernel - - - Link up\n<14>1 - fw-1 kernel - - - Li', 'nk down\n']);
      await udpSend(netflow, [encodeNetflowV5([{ srcIp: '10.0.0.5', dstIp: '10.0.0.9', srcPort: 50_000, dstPort: 443, protocol: 6, bytes: 9000, packets: 9 }])]);

      await vi.waitFor(() => expect(stores.logs).toHaveLength(3), { timeout: 10_000, interval: 100 });
      const place = { team: 'shop', env: 'staging', cloud_provider: 'aws' };
      expect(stores.logs).toEqual(expect.arrayContaining([
        expect.objectContaining({ message: 'Card declined', status: 'error', service: 'shop', host: 'edge-1', env: 'staging', tags: expect.objectContaining(place) }),
        expect.objectContaining({ message: 'Link up', service: 'kernel', host: 'fw-1' }),
        expect.objectContaining({ message: 'Link down', host: 'fw-1' }),
      ]));
      await vi.waitFor(() => expect(stores.metrics.find((m) => m.name === 'orders_open')).toMatchObject({ value: 7, tags: { shop: 'berlin', job: 'orders', instance: `edge-1:${web}`, ...place } }), { timeout: 5000, interval: 100 });
      expect(stores.metrics.find((m) => m.name === 'up')).toMatchObject({ value: 1 });
      expect(JSON.stringify(stores.metrics)).not.toContain('p@ss');
      expect(flowAggregator(h.opsvorn.ctx).pending.conversations).toBe(1);

      // What arrived since the last window is not lost when the agent stops.
      await udpSend(statsd, ['carts:4|c|#page:home']);
      await new Promise((done) => setTimeout(done, 200));
      agent.kill('SIGTERM');
      await once(agent, 'exit');
      const carts = stores.metrics.filter((m) => m.name === 'carts');
      expect(carts.reduce((sum, m) => sum + m.value, 0)).toBe(9);
      expect(carts[0]).toMatchObject({ host: 'edge-1', tags: { page: 'home', ...place } });
      expect(carts[0]!.tags).not.toHaveProperty('service');
      expect(stores.metrics.find((m) => m.name === 'visitors')).toMatchObject({ value: 2 });
      expect(await h.opsvorn.ctx.db.select().from(changeEvents)).toEqual([expect.objectContaining({ title: 'Release', host: 'edge-1' })]);
      expect(output()).toContain('1 received item was skipped: ');
    } finally {
      await remove();
      taken.close();
      exporter.close();
    }
  }, 60_000);

  it('hands OpenTelemetry over gRPC and Datadog tracing libraries to the workspace, and passes its answers on', async () => {
    const [otlp, grpc, tracing] = await Promise.all([freePort(), freePort(), freePort()]);
    const { agent, output, remove } = await startAgent({ OPSVORN_OTLP_PORT: String(otlp), OPSVORN_GRPC_PORT: String(grpc), OPSVORN_TRACING_PORT: String(tracing), OPSVORN_LISTEN_HOST: '192.0.2.1' });
    const tracer = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${tracing}${path}`, init);
    const traces = JSON.stringify([[{ service: 'till', name: 'web.request', resource: 'GET /pay', trace_id: 11, span_id: 12, start: Date.now() * 1e6, duration: 5e6 }]]);
    const put = (headers: Record<string, string> = {}) => tracer('/v0.4/traces', { method: 'PUT', body: traces, headers: { 'content-type': 'application/json', ...headers } });
    try {
      await vi.waitFor(() => {
        expect(output()).toContain(`Receiving OpenTelemetry over gRPC on port ${grpc}.`);
        expect(output()).toContain(`Receiving traces of Datadog libraries on port ${tracing}.`);
      }, { timeout: 20_000, interval: 100 });
      expect(output().match(/192\.0\.2\.1/g)).toHaveLength(1);

      expect(await exportTrace(grpc, spanMessage('shop'))).toEqual({ status: '0', message: '' });
      expect(stores.spans).toEqual([expect.objectContaining({ service: 'shop', name: 'GET /cart' })]);
      expect(await exportTrace(grpc, Buffer.from([0xff, 0xff]))).toMatchObject({ status: '3' });

      stores.reset();
      expect(await (await tracer('/info')).json()).toMatchObject({ endpoints: expect.arrayContaining(['/v0.4/traces']) });
      const sent = await put();
      expect(sent.status).toBe(200);
      expect(await sent.json()).toHaveProperty('rate_by_service');
      expect(stores.spans).toEqual([expect.objectContaining({ service: 'till', host: 'edge-1' })]);
      expect((await put({ origin: 'https://example.com' })).status).toBe(403);
      expect(stores.spans).toHaveLength(1);

      // Libraries repeat what the workspace could not store, so the agent must not say it was received.
      stores.mode = 'throw';
      expect(await exportTrace(grpc, spanMessage('shop'))).toMatchObject({ status: '14' });
      expect((await put()).status).toBe(503);
      expect(agent.exitCode).toBeNull();
    } finally {
      await remove();
    }
  }, 60_000);
});

it('only takes data from agents, and only in the known form', async () => {
  const graphite = (path: string, more = {}) => ({ protocol: 'graphite', host: 'edge-1', items: [{ from: '10.0.0.7', at: Date.now(), text: path }], ...more });
  const post = (body: object, key?: string) => h.send('POST', '/api/v1/agent/relay', JSON.stringify(body), { key, headers: { 'content-type': 'application/json' } });
  const sent = await post(graphite('servers.web1.cpu 12\nbroken', { templates: ['servers.* .host.measurement*'] }));
  expect(sent.statusCode).toBe(202);
  expect(sent.json()).toMatchObject({ accepted: 1, rejected: 1, errors: [expect.stringContaining('broken')] });
  expect(stores.metrics).toEqual([expect.objectContaining({ name: 'cpu', value: 12, host: 'web1' })]);
  expect((await post({ protocol: 'telnet', host: 'edge-1' })).statusCode).toBe(400);
  const { token } = await h.api('POST', '/api-keys', { name: 'Not an agent', role: 'admin' });
  expect((await post(graphite('a.b 1'), token)).statusCode).toBe(403);
});

describe('data that waits for the workspace', () => {
  const box = () => new Outbox<number>('numbers', (items) => ({ items }), 2, 100);

  it('is sent in order once, also when sending overlaps', async () => {
    const b = box();
    for (const n of [1, 2, 3]) b.add(n, 1);
    const sent: number[] = [];
    let fail = true;
    const post = async (data: Buffer) => {
      await new Promise((done) => setTimeout(done, 5));
      if (fail) throw new Error('unreachable');
      sent.push(data.length);
    };
    await expect(b.send(post)).rejects.toThrow('unreachable');
    fail = false;
    await Promise.all([b.send(post), b.send(post)]);
    expect(sent).toHaveLength(2);
  });

  it('makes room for newer data, and does not repeat what the workspace refuses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const b = box();
    for (let n = 0; n < 20; n++) b.add(n, 1);
    let tries = 0;
    await expect(b.send(async () => { tries++; throw new Unacceptable('no'); })).rejects.toThrow('no');
    await b.send(async () => { tries++; });
    expect(tries).toBeLessThan(5);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^1\d numbers were lost/));
    warn.mockRestore();
  });
});
