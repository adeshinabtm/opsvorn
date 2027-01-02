// Fault implementations, the fault lease and the chaos task handler, against local fakes only:
// HTTP/TCP servers on 127.0.0.1, an in-memory Kubernetes API, a fake AWS binding and a `sleep` child
// this test spawns itself. No database, no real cluster or cloud.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { rm, statfs } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ChaosCloudApi, setChaosCloudApi } from '../src/chaos/cloud';
import { awsFault, k8sFault, type K8sSpec } from '../src/chaos/faults/cloud';
import { cpuStress, diskFill, diskFillPath, findProcesses, memoryPressure, processKill, processPause } from '../src/chaos/faults/host';
import { closeRunnerProxies, proxyFault, type RouteSpec, runnerProxy } from '../src/chaos/faults/proxy';
import type { FaultEnv, JournalInput } from '../src/chaos/faults/types';
import { type ChaosTaskPayload, type ChaosTaskResult, handleTask } from '../src/chaos/handler';
import { KubeClient, KubeError } from '../src/chaos/k8s';
import { httpLeaseClient, LeaseWatchdog } from '../src/chaos/lease';
import { type ChaosTaskUpdate, type LeaseReply, type ServerBridge, serverBridge, setServerBridge } from '../src/chaos/local';
import { createProxy, type FaultableProxy, INJECTED_HEADER } from '../src/chaos/proxy-core';
import type { Ctx } from '../src/engine/context';
import type { RunnerTask, TaskIO } from '../src/runner/tasks';
import type { OpenCloudAccount } from '../src/telemetry/cloud/registry';
import { closeServer, type FakeKube, freePort, listen, startFakeKube, waitFor } from './chaos-fakes';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, statfs: vi.fn(actual.statfs) };
});

const ENV_KEYS = [
  'OPSVORN_CHAOS_ALLOW_LOCAL',
  'OPSVORN_CHAOS_PROCESS_ALLOWLIST',
  'OPSVORN_CHAOS_PROCESS_SCOPE',
  'OPSVORN_CHAOS_ALLOW_TERMINATE',
  'OPSVORN_CHAOS_DISK_DIR',
  'OPSVORN_URL',
  'OPSVORN_RUNNER_TOKEN',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const DISK_DIR = fileURLToPath(new URL(`../.chaos-test-disk-${process.pid}`, import.meta.url));
const MB = 1024 * 1024;

async function diskAvailable(available: number): Promise<void> {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const stats = await actual.statfs(tmpdir());
  vi.mocked(statfs).mockResolvedValueOnce({ ...stats, bsize: MB, blocks: 100, bfree: available, bavail: available });
}

// ---------------------------------------------------------------- local fakes

let upstream: http.Server;
let upstreamUrl = '';
let echo: net.Server;
let echoPort = 0;

/** The lease endpoint a runner talks to: answers according to `leaseMode`. */
let leaseMode: 'ok' | 'halt' | '404' | '500' = 'ok';
const leaseRequests: Array<{ authorization: string | undefined; body: unknown }> = [];
let leaseServer: http.Server;
let leaseUrl = '';

beforeAll(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  upstream = http.createServer((req, res) => {
    if (req.url?.startsWith('/big')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(8 * 1024, 97));
      return;
    }
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
    });
  });
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
  echo = net.createServer((s) => {
    s.on('error', () => undefined);
    s.pipe(s);
  });
  echoPort = await listen(echo);
  leaseServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      leaseRequests.push({ authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url !== '/api/v1/chaos/lease') return send(404, { error: 'Not found' });
      if (leaseMode === 'ok') return send(200, { ok: true, ttlMs: 3000 } satisfies LeaseReply);
      if (leaseMode === 'halt') return send(200, { ok: false, halt: true, reason: 'Run halted by test' } satisfies LeaseReply);
      if (leaseMode === '404') return send(404, { error: 'Unknown lease' });
      send(500, { error: 'boom' });
    });
  });
  leaseUrl = `http://127.0.0.1:${await listen(leaseServer)}`;
});

afterAll(async () => {
  await closeRunnerProxies();
  setChaosCloudApi(null);
  await Promise.all([closeServer(upstream), closeServer(echo), closeServer(leaseServer)]);
  await rm(DISK_DIR, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  ms: number;
}

/** One request on a fresh connection (no keep-alive), so faults can't leak between requests. */
function request(port: number, path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - started }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

interface TcpClient {
  socket: net.Socket;
  data(): string;
  closed(): boolean;
}

function tcpClient(port: number): Promise<TcpClient> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let data = '';
    let closed = false;
    socket.on('error', () => undefined);
    socket.on('data', (c: Buffer) => (data += c.toString('utf8')));
    socket.on('close', () => {
      closed = true;
      reject(new Error('closed before connecting'));
    });
    socket.once('connect', () => resolve({ socket, data: () => data, closed: () => closed }));
  });
}

function fakeEnv(over: Partial<FaultEnv> = {}) {
  const journal: JournalInput[] = [];
  const logs: string[] = [];
  const env: FaultEnv = {
    runId: 'run-1',
    stepId: 's1',
    durationMs: 1000,
    signal: new AbortController().signal,
    where: 'runner',
    log: (m) => logs.push(m),
    journal: (e) => journal.push(e),
    ...over,
  };
  return { env, journal, logs };
}

function fakeBridge(over: Partial<ServerBridge> = {}): ServerBridge & { reports: ChaosTaskUpdate[] } {
  const reports: ChaosTaskUpdate[] = [];
  return {
    ctx: {} as Ctx,
    checkLease: async () => ({ ok: true, ttlMs: 3000 }),
    report: (_key, update) => reports.push(update),
    proxy: async () => {
      throw new Error('No proxy in this test');
    },
    cluster: async () => {
      throw new Error('No cluster in this test');
    },
    awsAccount: async () => ({ id: 'acct-1' }) as unknown as OpenCloudAccount,
    terminateAllowed: async () => false,
    reports,
    ...over,
  };
}

// ---------------------------------------------------------------- HTTP proxy

describe('HTTP fault proxy', () => {
  let proxy: FaultableProxy;
  let port = 0;

  beforeAll(async () => {
    proxy = createProxy('http', upstreamUrl);
    await proxy.listen(0, '127.0.0.1');
    port = proxy.port();
  });
  afterEach(() => {
    for (const id of proxy.active()) proxy.remove(id);
    proxy.setUpstream(upstreamUrl);
  });
  afterAll(() => proxy.close());

  it('passes requests through while no fault is applied', async () => {
    const res = await request(port, '/hello?x=1');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, path: '/hello?x=1', method: 'GET' });
    expect(res.headers[INJECTED_HEADER]).toBeUndefined();
  });

  it('injects errors only on matching paths and counts them', async () => {
    proxy.apply('r1', { type: 'http_error', params: { status: 503, pathPrefix: '/api' } });
    const hit = await request(port, '/api/orders?page=2');
    expect(hit.status).toBe(503);
    expect(hit.headers[INJECTED_HEADER]).toBe('http_error');
    expect(JSON.parse(hit.body)).toEqual({ error: 'Injected by Opsvorn chaos (HTTP 503)' });
    expect((await request(port, '/health')).status).toBe(200);
    expect(proxy.stats('r1')).toEqual({ matched: 1, injected: 1 });
    expect(proxy.stats('missing')).toBeNull();
  });

  it('matches on method and header, and clamps the status to 400-599', async () => {
    proxy.apply('m', { type: 'http_error', params: { method: 'post', status: 200 } });
    expect((await request(port, '/x')).status).toBe(200);
    expect((await request(port, '/x', { method: 'POST' })).status).toBe(400);
    proxy.remove('m');
    proxy.apply('h', { type: 'http_error', params: { header: 'x-canary: 1', status: 700 } });
    expect((await request(port, '/x')).status).toBe(200);
    expect((await request(port, '/x', { headers: { 'x-canary': '2' } })).status).toBe(200);
    expect((await request(port, '/x', { headers: { 'x-canary': '1' } })).status).toBe(599);
    proxy.remove('h');
    proxy.apply('p', { type: 'http_error', params: { header: 'x-flag' } });
    expect((await request(port, '/x', { headers: { 'x-flag': 'anything' } })).status).toBe(503);
  });

  it('counts matches but injects nothing at 0 percent', async () => {
    proxy.apply('zero', { type: 'http_error', params: { percent: 0 } });
    expect((await request(port, '/a')).status).toBe(200);
    expect((await request(port, '/b')).status).toBe(200);
    expect(proxy.stats('zero')).toEqual({ matched: 2, injected: 0 });
  });

  it('adds latency', async () => {
    proxy.apply('lat', { type: 'http_latency', params: { latencyMs: 250 } });
    const res = await request(port, '/slow');
    expect(res.status).toBe(200);
    expect(res.ms).toBeGreaterThanOrEqual(240);
    expect(res.headers[INJECTED_HEADER]).toBe('http_latency');
    expect(JSON.parse(res.body).path).toBe('/slow');
  });

  it('aborts connections', async () => {
    proxy.apply('abort', { type: 'http_abort', params: {} });
    await expect(request(port, '/x')).rejects.toThrow();
    expect(proxy.stats('abort')).toEqual({ matched: 1, injected: 1 });
  });

  it('throttles response bandwidth', async () => {
    proxy.apply('slow', { type: 'http_throttle', params: { kbps: 16 } });
    const res = await request(port, '/big');
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(8 * 1024);
    expect(res.ms).toBeGreaterThanOrEqual(400);
  });

  it('answers 502 when the upstream is down, and recovers when the fault is removed', async () => {
    proxy.setUpstream(`http://127.0.0.1:${await freePort()}`);
    const down = await request(port, '/x');
    expect(down.status).toBe(502);
    expect(JSON.parse(down.body).error).toMatch(/^Bad gateway/);
    proxy.setUpstream(upstreamUrl);
    proxy.apply('e', { type: 'http_error', params: {} });
    expect((await request(port, '/x')).status).toBe(503);
    proxy.remove('e');
    expect(proxy.active()).toEqual([]);
    expect((await request(port, '/x')).status).toBe(200);
  });
});

// ---------------------------------------------------------------- TCP proxy

describe('TCP fault proxy', () => {
  let proxy: FaultableProxy;
  let port = 0;

  beforeAll(async () => {
    proxy = createProxy('tcp', `127.0.0.1:${echoPort}`);
    await proxy.listen(0, '127.0.0.1');
    port = proxy.port();
  });
  afterEach(() => {
    for (const id of proxy.active()) proxy.remove(id);
  });
  afterAll(() => proxy.close());

  async function roundTrip(text: string): Promise<{ data: string; ms: number }> {
    const started = Date.now();
    const c = await tcpClient(port);
    c.socket.write(text);
    await waitFor(() => c.data().length >= text.length || c.closed(), 5000, 'echo');
    c.socket.destroy();
    return { data: c.data(), ms: Date.now() - started };
  }

  it('passes bytes through', async () => {
    expect((await roundTrip('hello')).data).toBe('hello');
  });

  it('delays bytes in both directions', async () => {
    proxy.apply('lat', { type: 'tcp_latency', params: { latencyMs: 200 } });
    const res = await roundTrip('slow!');
    expect(res.data).toBe('slow!');
    expect(res.ms).toBeGreaterThanOrEqual(350);
    expect(proxy.stats('lat')).toMatchObject({ injected: 2, bytes: 10 });
  });

  it('resets open and new connections', async () => {
    const open = await tcpClient(port);
    open.socket.write('a');
    await waitFor(() => open.data() === 'a', 5000, 'first echo');
    proxy.apply('rst', { type: 'tcp_reset', params: {} });
    await waitFor(() => open.closed(), 5000, 'reset of the open connection');
    const fresh = await tcpClient(port).catch(() => null);
    if (fresh) await waitFor(() => fresh.closed(), 5000, 'reset of a new connection');
    expect(proxy.stats('rst')!.injected).toBe(2);
    proxy.remove('rst');
    expect((await roundTrip('back')).data).toBe('back');
  });

  it('holds data while blackholed and flushes it after', async () => {
    proxy.apply('bh', { type: 'tcp_blackhole', params: {} });
    const c = await tcpClient(port);
    c.socket.write('held');
    await new Promise((r) => setTimeout(r, 300));
    expect(c.data()).toBe('');
    expect(proxy.stats('bh')).toMatchObject({ heldBytes: 4 });
    proxy.remove('bh');
    await waitFor(() => c.data() === 'held', 5000, 'flushed data');
    c.socket.destroy();
  });
});

// ---------------------------------------------------------------- lease

describe('fault lease', () => {
  it('expires when the server asks for a halt', async () => {
    let reason = '';
    const dog = new LeaseWatchdog({ client: { renew: async () => ({ ok: false, halt: true, reason: 'Kill switch engaged' }) }, renewMs: 30, ttlMs: 5000, onExpire: (r) => (reason = r) });
    dog.start();
    await waitFor(() => reason, 2000, 'halt');
    expect(reason).toBe('Kill switch engaged');
    expect(dog.lost).toBe(true);
  });

  it('expires when no renewal succeeds within the TTL', async () => {
    let reason = '';
    const logs: string[] = [];
    const dog = new LeaseWatchdog({
      client: {
        renew: async () => {
          throw new Error('connection refused');
        },
      },
      renewMs: 30,
      ttlMs: 300,
      onExpire: (r) => (reason = r),
      log: (m) => logs.push(m),
    });
    dog.start();
    await waitFor(() => reason, 3000, 'expiry');
    expect(reason).toMatch(/^Lease expired: no successful renewal/);
    expect(logs[0]).toBe('Lease renewal failed: connection refused');
  });

  it('stays alive while renewals succeed and stops renewing when stopped', async () => {
    let renewals = 0;
    let expired = false;
    const dog = new LeaseWatchdog({ client: { renew: async () => (renewals++, { ok: true }) }, renewMs: 30, ttlMs: 150, onExpire: () => (expired = true) });
    dog.start();
    await new Promise((r) => setTimeout(r, 500));
    expect(expired).toBe(false);
    expect(renewals).toBeGreaterThan(3);
    dog.stop();
    const after = renewals;
    await new Promise((r) => setTimeout(r, 200));
    expect(renewals).toBe(after);
    expect(expired).toBe(false);
  });

  it('renews over HTTP with the runner token', async () => {
    leaseMode = 'ok';
    leaseRequests.length = 0;
    expect(await httpLeaseClient(`${leaseUrl}/`, 'vgr_test', 'lease-1').renew()).toEqual({ ok: true, ttlMs: 3000 });
    expect(leaseRequests).toEqual([{ authorization: 'Bearer vgr_test', body: { token: 'lease-1' } }]);
    leaseMode = '404';
    expect(await httpLeaseClient(leaseUrl, 'vgr_test', 'lease-1').renew()).toEqual({ ok: false, halt: true, reason: 'The server no longer knows this run (HTTP 404)' });
    leaseMode = '500';
    await expect(httpLeaseClient(leaseUrl, 'vgr_test', 'lease-1').renew()).rejects.toThrow('HTTP 500');
    leaseMode = 'ok';
  });
});

// ---------------------------------------------------------------- host faults

describe('host faults', () => {
  let child: ChildProcess | null = null;
  afterEach(() => {
    delete process.env.OPSVORN_CHAOS_PROCESS_ALLOWLIST;
    delete process.env.OPSVORN_CHAOS_DISK_DIR;
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = null;
  });

  it('fills a disk file and removes it on revert', async () => {
    process.env.OPSVORN_CHAOS_DISK_DIR = DISK_DIR;
    await diskAvailable(100);
    const { env, journal } = fakeEnv();
    const fault = await diskFill(env, { mb: 2 });
    const file = diskFillPath('run-1', 's1', DISK_DIR);
    expect(statSync(file).size).toBe(2 * MB);
    expect(fault.stats!()).toEqual({ mb: 2, file });
    expect(journal[0]).toMatchObject({ id: 's1:disk', kind: 'host', status: 'applied', undo: { file } });
    await fault.revert();
    await fault.revert();
    expect(existsSync(file)).toBe(false);
    expect(journal.map((j) => j.status)).toEqual(['applied', 'reverted']);
  });

  it('keeps five percent of a volume free even when only a small amount is available', async () => {
    process.env.OPSVORN_CHAOS_DISK_DIR = DISK_DIR;
    await diskAvailable(6);
    const { env, logs } = fakeEnv();
    const fault = await diskFill(env, { mb: 2 });
    const file = diskFillPath('run-1', 's1', DISK_DIR);
    try {
      expect(statSync(file).size).toBe(MB);
      expect(fault.stats!()).toEqual({ mb: 1, file });
      expect(logs).toContain('Capped the disk fill at 1 MB to keep 5% of the volume free');
    } finally { await fault.revert(); }
  });

  it('stresses the CPU with worker threads and stops them', async () => {
    const { env, journal } = fakeEnv();
    const fault = await cpuStress(env, { cores: 1, percent: 50 });
    expect(journal[0]).toMatchObject({ id: 's1:cpu', kind: 'host', status: 'applied' });
    expect(journal[0]!.description).toMatch(/1 core\(s\) at 50%/);
    expect(fault.stats!()).toMatchObject({ cores: 1, percent: 50 });
    await new Promise((r) => setTimeout(r, 150));
    await fault.revert();
    expect(journal[1]).toMatchObject({ id: 's1:cpu', status: 'reverted' });
  });

  it('holds memory and releases it', async () => {
    const { env, journal } = fakeEnv();
    const fault = await memoryPressure(env, { mb: 8 });
    expect(fault.stats!()).toEqual({ mb: 8 });
    await fault.revert();
    expect(journal.map((j) => `${j.id}:${j.status}`)).toEqual(['s1:memory:applied', 's1:memory:reverted']);
  });

  it('refuses to signal processes that are not allowlisted', async () => {
    await expect(findProcesses('')).rejects.toThrow('A process name is required');
    await expect(findProcesses('sleep')).rejects.toThrow(/No process may be signalled/);
    process.env.OPSVORN_CHAOS_PROCESS_ALLOWLIST = 'redis-server, nginx';
    await expect(findProcesses('sleep')).rejects.toThrow('"sleep" is not in this host\'s OPSVORN_CHAOS_PROCESS_ALLOWLIST (redis-server, nginx)');
    const { env } = fakeEnv();
    await expect(processKill(env, { name: 'sleep' })).rejects.toThrow(/not in this host/);
  });

  it('pauses, resumes and kills only its own child process', async () => {
    process.env.OPSVORN_CHAOS_PROCESS_ALLOWLIST = 'sleep';
    child = spawn('sleep', ['30'], { stdio: 'ignore' });
    const pid = child.pid!;
    const scope = { scope: 'descendants' as const, pids: [pid] };
    const stat = () => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString().trim();
    await waitFor(async () => (await findProcesses('sleep', scope)).length === 1, 5000, 'the sleep child');

    const { env, journal } = fakeEnv();
    const paused = await processPause(env, { name: 'sleep' }, scope);
    await waitFor(() => /^T/.test(stat()), 3000, 'the process to stop');
    expect(journal[0]).toMatchObject({ id: 's1:pause', kind: 'process', status: 'applied', undo: { pids: [pid], name: 'sleep' } });
    await paused.revert();
    await waitFor(() => !/^T/.test(stat()), 3000, 'the process to continue');
    expect(journal[1]).toMatchObject({ id: 's1:pause', status: 'reverted' });

    const exited = new Promise<NodeJS.Signals | null>((resolve) => child!.once('exit', (_code, signal) => resolve(signal)));
    const killed = await processKill(env, { name: 'sleep', signal: 'SIGKILL' }, scope);
    expect(await exited).toBe('SIGKILL');
    expect(killed.stats!()).toEqual({ killed: 1, pids: [pid] });
    expect(journal[2]).toMatchObject({ id: 's1:kill', kind: 'process', status: 'irreversible' });
    await expect(processKill(env, { name: 'sleep' }, scope)).rejects.toThrow(/No running "sleep" process was found/);
  });
});

// ---------------------------------------------------------------- task handler

describe('chaos task handler', () => {
  const route: RouteSpec = { id: 'route-e2e', name: 'Checkout API', protocol: 'http', listenHost: '127.0.0.1', listenPort: 0, upstream: '' };
  let routePort = 0;

  beforeAll(async () => {
    process.env.OPSVORN_URL = leaseUrl;
    process.env.OPSVORN_RUNNER_TOKEN = 'vgr_test';
    route.upstream = upstreamUrl;
    routePort = (await runnerProxy(route)).port();
  });
  afterEach(() => {
    leaseMode = 'ok';
    delete process.env.OPSVORN_CHAOS_ALLOW_LOCAL;
  });

  const payload = (over: Partial<ChaosTaskPayload> = {}): ChaosTaskPayload => ({
    v: 1,
    runId: 'run-1',
    stepId: 's1',
    fault: 'http_error',
    params: { status: 503 },
    durationMs: 300,
    target: { id: 't1', label: 'Checkout API' },
    lease: { token: 'lease-1', renewMs: 100, ttlMs: 3000 },
    route,
    ...over,
  });
  const task = (p: Record<string, unknown>, key = 'run-1:s1:t1'): RunnerTask => ({
    id: `task-${key}`,
    kind: 'chaos',
    key,
    name: 'chaos test',
    locationId: 'loc-1',
    payload: p,
    timeoutMs: 60_000,
    enqueuedAt: Date.now(),
  });
  function makeIO(where: 'server' | 'runner', signal = new AbortController().signal) {
    const progress: ChaosTaskUpdate[] = [];
    const logs: string[] = [];
    const io: TaskIO = { progress: (d) => progress.push(d as ChaosTaskUpdate), log: (m) => logs.push(m), signal, where };
    const states = () => progress.flatMap((u) => (u.t === 'state' ? [u.state] : []));
    return { io, progress, logs, states };
  }
  const run = (p: Record<string, unknown>, io: TaskIO, key?: string) => handleTask(task(p, key), io) as Promise<ChaosTaskResult>;

  it('refuses malformed or unsafe tasks', async () => {
    const runner = makeIO('runner').io;
    await expect(run({ ...payload() }, makeIO('server').io)).rejects.toThrow('This chaos task was not started by the chaos orchestrator of this server');
    await expect(run({ ...payload(), v: 2 }, runner)).rejects.toThrow('Malformed chaos task payload');
    await expect(run({ ...payload(), fault: 'meteor_strike' }, runner)).rejects.toThrow('Unknown fault "meteor_strike"');
    await expect(run({ ...payload(), lease: undefined }, runner)).rejects.toThrow('The chaos task carries no lease');
    await expect(run({ ...payload(), durationMs: -1 }, runner)).rejects.toThrow('Invalid fault duration');
    await expect(run({ ...payload({ fault: 'k8s_pod_delete' }) }, runner)).rejects.toThrow('Delete pods needs server-side credentials and only runs inside the Opsvorn server');
    await expect(run({ ...payload({ fault: 'aws_ec2_stop' }) }, runner)).rejects.toThrow(/only runs inside the Opsvorn server/);

    setServerBridge('host-key', fakeBridge());
    await expect(run({ ...payload({ fault: 'cpu_stress', params: { cores: 1 } }) }, makeIO('server').io, 'host-key')).rejects.toThrow(
      /would stress the Opsvorn server itself.*OPSVORN_CHAOS_ALLOW_LOCAL=1/,
    );
    expect(serverBridge('host-key')).toBeUndefined();
  });

  it('refuses to start without a valid lease', async () => {
    leaseMode = '404';
    const { io, states } = makeIO('runner');
    await expect(run({ ...payload() }, io)).rejects.toThrow('The server refused the fault lease: The server no longer knows this run (HTTP 404)');
    expect(states()).toEqual([]);
    leaseMode = 'halt';
    await expect(run({ ...payload() }, makeIO('runner').io)).rejects.toThrow('The server refused the fault lease: Run halted by test');
    expect((await request(routePort, '/x')).status).toBe(200);
  });

  it('reports a failed injection', async () => {
    const { io, states } = makeIO('runner');
    await expect(run({ ...payload({ route: undefined }) }, io)).rejects.toThrow('A proxy fault needs a proxy route');
    expect(states()).toEqual(['injecting', 'failed']);
    await expect(run({ ...payload({ fault: 'tcp_reset' }) }, makeIO('runner').io)).rejects.toThrow('TCP reset needs a TCP route; "Checkout API" is HTTP');
  });

  it('injects a proxy fault on a runner for its duration, then reverts it', async () => {
    const { io, progress, states } = makeIO('runner');
    const done = run({ ...payload({ durationMs: 1500 }) }, io);
    const hit = await waitFor(async () => {
      const res = await request(routePort, '/checkout');
      return res.status === 503 ? res : null;
    }, 5000, 'the injected error');
    expect(hit.headers[INJECTED_HEADER]).toBe('http_error');
    const result = await done;
    expect(result).toMatchObject({ fault: 'http_error', target: 'Checkout API', stoppedEarly: null });
    expect(result.injectedAt).toBeTruthy();
    expect(result.revertedAt).toBeTruthy();
    expect(Number(result.stats.injected)).toBeGreaterThanOrEqual(1);
    expect(states()).toEqual(['injecting', 'active', 'reverting', 'reverted']);
    const journal = progress.flatMap((u) => (u.t === 'journal' ? [u.entry] : []));
    expect(journal.map((j) => `${j.id}:${j.status}`)).toEqual(['s1:proxy:route-e2e:applied', 's1:proxy:route-e2e:reverted']);
    expect(journal[0]).toMatchObject({ stepId: 's1', kind: 'proxy', undo: { routeId: 'route-e2e' } });
    expect((await request(routePort, '/checkout')).status).toBe(200);
  });

  it('reverts early when the server halts the lease', async () => {
    const { io, states } = makeIO('runner');
    const done = run({ ...payload({ durationMs: 15_000 }) }, io);
    await waitFor(() => states().includes('active'), 5000, 'the fault to be active');
    leaseMode = 'halt';
    const result = await done;
    expect(result.stoppedEarly).toBe('Run halted by test');
    expect(states().slice(-2)).toEqual(['reverting', 'reverted']);
    expect((await request(routePort, '/x')).status).toBe(200);
  });

  it('reverts early when the task is cancelled', async () => {
    const abort = new AbortController();
    const { io, states } = makeIO('runner', abort.signal);
    const done = run({ ...payload({ fault: 'http_latency', params: { latencyMs: 50 }, durationMs: 15_000 }) }, io);
    await waitFor(() => states().includes('active'), 5000, 'the fault to be active');
    abort.abort(new Error('Cancelled by test'));
    const result = await done;
    expect(result.stoppedEarly).toBe('Cancelled by test');
    expect(states().at(-1)).toBe('reverted');
  });

  it('runs inside the server through the bridge', async () => {
    const proxy = createProxy('http', upstreamUrl);
    await proxy.listen(0, '127.0.0.1');
    try {
      const leases: string[] = [];
      const bridge = fakeBridge({ proxy: async () => proxy, checkLease: async (token) => (leases.push(token), { ok: true, ttlMs: 3000 }) });
      setServerBridge('bridge-key', bridge);
      const { io, progress } = makeIO('server');
      const done = run({ ...payload({ durationMs: 400 }) }, io, 'bridge-key');
      await waitFor(async () => (await request(proxy.port(), '/x')).status === 503, 5000, 'the injected error');
      const result = await done;
      expect(result.revertedAt).toBeTruthy();
      expect(leases[0]).toBe('lease-1');
      expect(progress).toEqual([]);
      expect(bridge.reports.flatMap((u) => (u.t === 'state' ? [u.state] : []))).toEqual(['injecting', 'active', 'reverting', 'reverted']);
      expect(serverBridge('bridge-key')).toBeUndefined();
      expect(proxy.active()).toEqual([]);

      process.env.OPSVORN_CHAOS_ALLOW_LOCAL = '1';
      setServerBridge('memory-key', fakeBridge());
      const mem = await run({ ...payload({ fault: 'memory_pressure', params: { mb: 4 }, durationMs: 200, route: undefined }) }, makeIO('server').io, 'memory-key');
      expect(mem.stats).toEqual({ mb: 4 });
    } finally {
      await proxy.close();
    }
  });
});

// ---------------------------------------------------------------- Kubernetes

describe('Kubernetes faults', () => {
  let kube: FakeKube;
  const spec = (over: Partial<K8sSpec> = {}): K8sSpec => ({ clusterId: 'cluster-1', namespace: 'shop', selector: 'app=web', names: [], ...over });

  beforeAll(async () => {
    kube = await startFakeKube();
  });
  afterAll(() => kube.close());

  const envWithCluster = () => fakeEnv({ bridge: fakeBridge({ cluster: async () => ({ apiUrl: kube.url, token: kube.token, namespaces: ['shop'] }) }) });

  it('talks to the API with the cluster token', async () => {
    expect(await new KubeClient({ apiUrl: kube.url, token: kube.token }).version()).toBe('v1.31.0-fake');
    const err = await new KubeClient({ apiUrl: kube.url, token: 'wrong' }).version().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KubeError);
    expect((err as KubeError).status).toBe(401);
    expect((err as KubeError).message).toBe('Kubernetes API GET /version: Unauthorized (HTTP 401)');
  });

  it('deletes running pods, preferring the ones the plan picked', async () => {
    kube.pods.push(
      { name: 'web-1', namespace: 'shop', labels: { app: 'web' } },
      { name: 'web-2', namespace: 'shop', labels: { app: 'web' }, terminating: true },
      { name: 'web-3', namespace: 'shop', labels: { app: 'web' } },
      { name: 'db-1', namespace: 'shop', labels: { app: 'db' } },
    );
    const { env, journal } = envWithCluster();
    const fault = await k8sFault(env, 'k8s_pod_delete', { maxPods: 1, gracePeriodSec: 0 }, spec({ names: ['web-3'] }));
    expect(kube.deleted).toEqual([{ namespace: 'shop', name: 'web-3', gracePeriodSeconds: 0 }]);
    expect(fault.stats!()).toEqual({ deleted: 1, pods: ['web-3'] });
    expect(journal).toEqual([expect.objectContaining({ id: 's1:k8s:pods', kind: 'k8s_pods_deleted', status: 'irreversible' })]);
    await fault.revert();

    await k8sFault(env, 'k8s_pod_delete', { maxPods: 5 }, spec({ names: ['web-1', 'web-2'] }));
    expect(kube.deleted.map((d) => d.name)).toEqual(['web-3', 'web-1']);
    await expect(k8sFault(env, 'k8s_pod_delete', {}, spec({ names: ['web-2'] }))).rejects.toThrow('No running pods match "app=web" in shop');
  });

  it('scales a deployment and restores its replicas', async () => {
    kube.deployments.set('shop/web', { replicas: 3, labels: { app: 'web' } });
    const { env, journal } = envWithCluster();
    kube.requests.length = 0;
    const fault = await k8sFault(env, 'k8s_scale', { replicas: 0 }, spec({ names: ['web'] }));
    expect(kube.deployments.get('shop/web')!.replicas).toBe(0);
    expect(kube.requests.find((r) => r.method === 'PATCH')!.contentType).toBe('application/merge-patch+json');
    expect(journal[0]).toMatchObject({ id: 's1:k8s:scale:web', kind: 'k8s_scale', status: 'applied', undo: { name: 'web', replicas: 3 } });
    await fault.revert();
    expect(kube.deployments.get('shop/web')!.replicas).toBe(3);
    expect(journal[1]).toMatchObject({ id: 's1:k8s:scale:web', status: 'reverted' });
    await expect(k8sFault(env, 'k8s_scale', { replicas: 1 }, spec())).rejects.toThrow('No deployments match "app=web" in shop');
  });

  it('restarts a rollout', async () => {
    kube.deployments.set('shop/api', { replicas: 2, labels: { app: 'api' } });
    const { env, journal } = envWithCluster();
    await k8sFault(env, 'k8s_rollout_restart', {}, spec({ selector: 'app=api', names: ['api'] }));
    expect(kube.deployments.get('shop/api')!.restartedAt).toBeTruthy();
    expect(kube.requests.at(-1)!.contentType).toBe('application/strategic-merge-patch+json');
    expect(journal[0]).toMatchObject({ id: 's1:k8s:restart', kind: 'k8s_restart', status: 'irreversible' });
  });

  it('never touches protected or unlisted namespaces, and needs the server', async () => {
    const before = kube.requests.length;
    const { env } = envWithCluster();
    await expect(k8sFault(env, 'k8s_pod_delete', {}, spec({ namespace: 'kube-system' }))).rejects.toThrow('Namespace "kube-system" is protected and can never be a chaos target');
    await expect(k8sFault(env, 'k8s_pod_delete', {}, spec({ namespace: 'payments' }))).rejects.toThrow(
      'Namespace "payments" is not one of this cluster\'s allowed namespaces (shop)',
    );
    await expect(k8sFault(fakeEnv().env, 'k8s_pod_delete', {}, spec())).rejects.toThrow('This fault needs server-side credentials and only runs inside the Opsvorn server');
    expect(kube.requests.length).toBe(before);
  });
});

// ---------------------------------------------------------------- AWS

describe('AWS faults', () => {
  const calls: string[] = [];
  const fis = { state: 'running', reason: null as string | null };
  const fake: ChaosCloudApi = {
    aws: {
      describeInstances: async () => [],
      stopInstances: async (_c, _a, region, ids) => void calls.push(`stop ${region} ${ids.join(',')}`),
      startInstances: async (_c, _a, region, ids) => void calls.push(`start ${region} ${ids.join(',')}`),
      rebootInstances: async (_c, _a, _r, ids) => void calls.push(`reboot ${ids.join(',')}`),
      terminateInstances: async (_c, _a, _r, ids) => void calls.push(`terminate ${ids.join(',')}`),
      startFisExperiment: async (_c, _a, _r, templateId, token) => {
        calls.push(`fis-start ${templateId} ${token}`);
        return { experimentId: 'EXP1', state: 'initiating' };
      },
      getFisExperiment: async (_c, _a, _r, id) => ({ experimentId: id, state: fis.state, reason: fis.reason }),
      stopFisExperiment: async (_c, _a, _r, id) => {
        calls.push(`fis-stop ${id}`);
        return { experimentId: id, state: 'stopping' };
      },
    },
  };
  const aws = { accountId: 'acct-1', region: 'us-east-1' };
  const env = () => fakeEnv({ bridge: fakeBridge() });

  afterEach(() => {
    calls.length = 0;
    fis.state = 'running';
    fis.reason = null;
    setChaosCloudApi(null);
  });

  it('fails clearly while no cloud API is bound', async () => {
    await expect(awsFault(env().env, 'aws_ec2_stop', { ...aws, instanceIds: ['i-1'] })).rejects.toThrow(/No cloud API is bound for chaos faults/);
  });

  it('stops instances and starts them again on revert', async () => {
    setChaosCloudApi(fake);
    const { env: e, journal } = env();
    await expect(awsFault(e, 'aws_ec2_stop', { ...aws, instanceIds: [] })).rejects.toThrow('No instances match the target tags');
    const fault = await awsFault(e, 'aws_ec2_stop', { ...aws, instanceIds: ['i-1', 'i-2'] });
    expect(journal[0]).toMatchObject({ id: 's1:aws:stop', kind: 'aws_stopped', status: 'applied', undo: { instanceIds: ['i-1', 'i-2'] } });
    await fault.revert();
    await fault.revert();
    expect(calls).toEqual(['stop us-east-1 i-1,i-2', 'start us-east-1 i-1,i-2']);
    expect(journal[1]).toMatchObject({ id: 's1:aws:stop', status: 'reverted' });
  });

  it('reboots, and terminates only when the policy allows it', async () => {
    setChaosCloudApi(fake);
    const { env: e, journal } = env();
    await awsFault(e, 'aws_ec2_reboot', { ...aws, instanceIds: ['i-1'] });
    await expect(awsFault(e, 'aws_ec2_terminate', { ...aws, instanceIds: ['i-1'] })).rejects.toThrow(/Terminating EC2 instances is turned off/);
    e.bridge = fakeBridge({ terminateAllowed: async () => true });
    await awsFault(e, 'aws_ec2_terminate', { ...aws, instanceIds: ['i-1'] });
    expect(calls).toEqual(['reboot i-1', 'terminate i-1']);
    expect(journal.map((j) => `${j.kind}:${j.status}`)).toEqual(['aws_rebooted:irreversible', 'aws_terminated:irreversible']);
  });

  it('runs an FIS experiment, follows its state and stops it on revert', async () => {
    setChaosCloudApi(fake);
    const { env: e, journal } = env();
    const done = await awsFault(e, 'aws_fis_experiment', { ...aws, templateId: 'EXTabc123' });
    expect(calls).toEqual(['fis-start EXTabc123 opsvorn-run-1-s1']);
    await done.poll!();
    expect(journal.map((j) => j.status)).toEqual(['applied']);
    fis.state = 'completed';
    await done.poll!();
    await done.revert();
    expect(journal.map((j) => j.status)).toEqual(['applied', 'reverted']);
    expect(calls).not.toContain('fis-stop EXP1');

    fis.state = 'running';
    const failing = await awsFault(e, 'aws_fis_experiment', { ...aws, templateId: 'EXTabc123' });
    fis.state = 'failed';
    fis.reason = 'Target not found';
    await expect(failing.poll!()).rejects.toThrow('FIS experiment EXP1 failed: Target not found');

    fis.state = 'running';
    const stopped = await awsFault(e, 'aws_fis_experiment', { ...aws, templateId: 'EXTabc123' });
    await stopped.revert();
    expect(calls.at(-1)).toBe('fis-stop EXP1');
  });
});

// The proxy fault function on its own: rule ids and journal ids for a runner route.
describe('proxy fault', () => {
  it('applies and removes a rule named after the run and step', async () => {
    const route: RouteSpec = { id: 'route-unit', name: 'Unit', protocol: 'tcp', listenHost: '127.0.0.1', listenPort: 0, upstream: `127.0.0.1:${echoPort}` };
    const proxy = await runnerProxy(route);
    const { env, journal } = fakeEnv({ runId: 'run-9', stepId: 'step-2' });
    const fault = await proxyFault(env, 'tcp_latency', { latencyMs: 10 }, route);
    expect(proxy.active()).toEqual(['run-9:step-2']);
    expect(journal[0]).toMatchObject({ id: 'step-2:proxy:route-unit', kind: 'proxy', status: 'applied', undo: { routeId: 'route-unit' } });
    await fault.revert();
    expect(proxy.active()).toEqual([]);
    expect(journal[1]).toMatchObject({ status: 'reverted' });
    await expect(proxyFault(env, 'http_error', {}, route)).rejects.toThrow('HTTP errors needs a HTTP route; "Unit" is TCP');
  });
});
