import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CookieJar } from '../src/loadtest/cookies';
import { DataCursor, parseCsv } from '../src/loadtest/data';
import { runEngine, type EnginePlan } from '../src/loadtest/engine';
import { Histogram, mergeHists } from '../src/loadtest/histogram';
import { buildSummary, evaluateThresholds, RunStats, type SnapshotJson, type TickPoint } from '../src/loadtest/stats';
import { compileTemplate } from '../src/loadtest/template';
import { encodeFrame, FrameParser, OP } from '../src/loadtest/ws';
import {
  arrivalsBy,
  formatThresholdValue,
  hostAllowed,
  parseDuration,
  parseThreshold,
  splitExecutor,
  targetVusAt,
  totalArrivals,
  type ExecutorConfig,
  type FlowStep,
  type LoadTestConfig,
  type Scenario,
} from '../src/shared/loadtest';

// ---------------------------------------------------------------- a local target

let server: http.Server;
let base = '';
let hits = 0;
const loginBodies: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits++;
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const ms = Number(url.searchParams.get('ms') ?? 0);
      const send = (status: number, payload: unknown, headers: Record<string, string | string[]> = {}) =>
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(JSON.stringify(payload));
        }, ms);
      switch (url.pathname) {
        case '/ok':
          return send(200, { ok: true, trace: req.headers.traceparent, run: req.headers['x-opsvorn-loadtest'] });
        case '/login':
          loginBodies.push(body);
          return send(200, { token: `t-${JSON.parse(body || '{}').user ?? 'anon'}` }, { 'set-cookie': ['sid=abc; Path=/; HttpOnly'] });
        case '/me':
          if (req.headers.authorization?.startsWith('Bearer t-') && req.headers.cookie?.includes('sid=abc')) return send(200, { user: req.headers.authorization.slice(9) });
          return send(401, { error: 'unauthorized' });
        case '/fail':
          return send(500, { error: 'boom' });
        case '/slow':
          return setTimeout(() => {
            res.writeHead(200);
            res.end('late');
          }, 3000);
        case '/redirect':
          res.writeHead(302, { location: '/ok' });
          return res.end();
        default:
          return send(404, { error: 'not found' });
      }
    });
  });
  // A minimal echo WebSocket server for the ws step.
  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const parser = new FrameParser((op, payload) => {
      if (op === OP.text) socket.write(encodeFrame(OP.text, Buffer.from(`echo:${payload.toString()}`), false));
      else if (op === OP.close) {
        socket.write(encodeFrame(OP.close, payload, false));
        socket.end();
      }
    });
    socket.on('data', (d: Buffer) => parser.push(d));
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function get(name: string, url: string, extra: Partial<Extract<FlowStep, { kind: 'http' }>> = {}): FlowStep {
  return { kind: 'http', id: name.toLowerCase().replace(/\W+/g, '-'), name, method: 'GET', url, ...extra };
}

function config(scenarios: Scenario[], extra: Partial<LoadTestConfig> = {}): LoadTestConfig {
  return { baseUrl: base, variables: {}, scenarios, thresholds: [], dataFiles: [], options: { maxErrorRate: null }, ...extra };
}

async function run(cfg: LoadTestConfig, over: Partial<EnginePlan> = {}, signal?: AbortSignal) {
  const ticks: TickPoint[] = [];
  const snapshots: SnapshotJson[] = [];
  const logs: string[] = [];
  const result = await runEngine(
    {
      runId: 'run-1',
      testName: 'test',
      location: 'local',
      segment: { index: 0, count: 1 },
      config: cfg,
      secrets: { apiKey: 's3cret' },
      allow: ['127.0.0.1'],
      limits: { maxVus: 100, maxRps: 0 },
      maxErrorRate: null,
      localAbort: true,
      traceIdPrefix: '0123456789abcdef',
      tickHistograms: false,
      snapshotEveryMs: 500,
      ...over,
    },
    {
      signal: signal ?? new AbortController().signal,
      tick: (p) => ticks.push(p),
      snapshot: (s) => snapshots.push(s),
      log: (m) => logs.push(m),
    },
  );
  const stats = RunStats.fromSnapshots([{ snapshot: result.snapshot }]);
  const thresholds = evaluateThresholds(stats, cfg.thresholds, { elapsedSec: result.snapshot.elapsed });
  return { result, ticks, snapshots, logs, stats, summary: buildSummary(stats, { durationSec: result.snapshot.elapsed, thresholds, locations: [] }) };
}

// ---------------------------------------------------------------- pure helpers

describe('load test executors', () => {
  it('parses k6-style durations', () => {
    expect(parseDuration('1m30s')).toBe(90);
    expect(parseDuration('500ms')).toBe(0.5);
    expect(parseDuration('2h')).toBe(7200);
    expect(parseDuration(45)).toBe(45);
    expect(parseDuration('soon')).toBeNaN();
  });

  it('schedules exactly rate × duration arrivals, front-loaded at t=0', () => {
    const ex: ExecutorConfig = { type: 'constant-arrival-rate', rate: 10, duration: 2 };
    expect(totalArrivals(ex)).toBe(20);
    expect(arrivalsBy(ex, 0)).toBe(1);
    expect(arrivalsBy(ex, 0.95)).toBe(10);
    expect(arrivalsBy(ex, 60)).toBe(20);
    const perMinute: ExecutorConfig = { type: 'constant-arrival-rate', rate: 30, timeUnit: 60, duration: 120 };
    expect(totalArrivals(perMinute)).toBe(60);
    const ramp: ExecutorConfig = { type: 'ramping-arrival-rate', startRate: 0, stages: [{ duration: 10, target: 10 }] };
    expect(totalArrivals(ramp)).toBe(50);
    expect(arrivalsBy(ramp, 5)).toBe(12);
  });

  it('interpolates ramping VUs through stages', () => {
    const ex: ExecutorConfig = { type: 'ramping-vus', startVUs: 0, stages: [{ duration: 10, target: 10 }, { duration: 10, target: 10 }, { duration: 5, target: 0 }] };
    expect(targetVusAt(ex, 0)).toBe(0);
    expect(targetVusAt(ex, 5)).toBe(5);
    expect(targetVusAt(ex, 15)).toBe(10);
    expect(targetVusAt(ex, 22.5)).toBe(5);
    expect(targetVusAt(ex, 25)).toBe(0);
  });

  it('splits load across locations without losing any', () => {
    const vus: ExecutorConfig = { type: 'constant-vus', vus: 10, duration: 60 };
    expect([0, 1, 2].map((i) => splitExecutor(vus, i, 3).vus)).toEqual([4, 3, 3]);
    const shared: ExecutorConfig = { type: 'shared-iterations', vus: 2, iterations: 7 };
    const parts = [0, 1, 2].map((i) => splitExecutor(shared, i, 3));
    expect(parts.reduce((n, p) => n + (p.iterations ?? 0), 0)).toBe(7);
    expect(parts.every((p) => (p.vus ?? 0) >= 1)).toBe(true);
    const rate: ExecutorConfig = { type: 'constant-arrival-rate', rate: 90, duration: 10, preAllocatedVUs: 10, maxVUs: 20 };
    const r = splitExecutor(rate, 1, 3);
    expect(r.rate).toBe(30);
    expect(r.maxVUs).toBe(7);
  });

  it('matches allowlist patterns by host, subdomain and port', () => {
    expect(hostAllowed('api.shop.test', '443', ['shop.test'])).toBe(true);
    expect(hostAllowed('evilshop.test', '443', ['shop.test'])).toBe(false);
    expect(hostAllowed('127.0.0.1', '8080', ['127.0.0.1:8080'])).toBe(true);
    expect(hostAllowed('127.0.0.1', '9090', ['127.0.0.1:8080'])).toBe(false);
    expect(hostAllowed('::1', '80', ['[::1]'])).toBe(true);
  });
});

describe('load test metrics', () => {
  it('keeps percentiles within 1% and merges histograms exactly', () => {
    const a = new Histogram();
    const b = new Histogram();
    for (let i = 1; i <= 10_000; i++) (i % 2 ? a : b).record(i);
    const all = mergeHists([a.toJSON(), Histogram.fromJSON(b.toJSON()).toJSON()]);
    expect(all.n).toBe(10_000);
    const [p50, p95, p99] = all.percentiles([50, 95, 99]);
    expect(Math.abs(p50! - 5000) / 5000).toBeLessThan(0.01);
    expect(Math.abs(p95! - 9500) / 9500).toBeLessThan(0.01);
    expect(Math.abs(p99! - 9900) / 9900).toBeLessThan(0.01);
    expect(all.min).toBe(1);
    expect(all.max).toBe(10_000);
    expect(all.mean()).toBeCloseTo(5000.5, 0);
  });

  it('parses k6 threshold expressions', () => {
    expect(parseThreshold({ metric: 'http_req_duration{step:"Pay"}', condition: 'p(95)<500' })).toMatchObject({ metric: 'http_req_duration', tags: { step: 'Pay' }, agg: 'p', p: 95, op: '<', value: 500 });
    expect(parseThreshold({ metric: 'http_req_failed', condition: 'rate<1%' })).toMatchObject({ agg: 'rate', value: 0.01 });
    expect(parseThreshold({ metric: 'http_req_duration', condition: 'avg < 1.5s' })).toMatchObject({ agg: 'avg', value: 1500 });
    expect(() => parseThreshold({ metric: 'http_req_failed', condition: 'p(95)<1' })).toThrow();
    expect(() => parseThreshold({ metric: 'nope', condition: 'avg<1' })).toThrow();
  });

  it('evaluates thresholds per step and status', () => {
    const stats = new RunStats();
    const pay = stats.step('default', '', 'pay', 'Pay', 'POST');
    const home = stats.step('default', '', 'home', 'Home', 'GET');
    const rec = (s: typeof pay, duration: number, status = 200) =>
      stats.request(s, { status, failed: status >= 400, duration, blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: duration, receiving: 0, bytesIn: 10, bytesOut: 5 });
    for (let i = 0; i < 100; i++) rec(home, 50);
    for (let i = 0; i < 100; i++) rec(pay, i < 80 ? 100 : 900, i < 95 ? 200 : 503);
    const results = evaluateThresholds(
      stats,
      [
        { metric: 'http_req_duration', condition: 'p(95)<500' },
        { metric: 'http_req_duration{step:"Home"}', condition: 'p(95)<100' },
        { metric: 'http_req_failed', condition: 'rate<0.01' },
        { metric: 'http_reqs{status:"503"}', condition: 'count<10' },
        { metric: 'http_req_duration{step:"Nope"}', condition: 'p(95)<100' },
      ],
      { elapsedSec: 10 },
    );
    expect(results.map((r) => r.ok)).toEqual([false, true, false, true, true]);
    expect(results[2]!.observed).toBeCloseTo(0.025);
    expect(results[4]!.error).toMatch(/No matching samples/);
  });

  it('keeps small observed rates precise', () => {
    const stats = new RunStats();
    const home = stats.step('default', '', 'home', 'Home', 'GET');
    for (let i = 0; i < 1500; i++) {
      stats.request(home, { status: i ? 200 : 500, failed: !i, duration: 20, blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 20, receiving: 0, bytesIn: 10, bytesOut: 5 });
    }
    const [failed] = evaluateThresholds(stats, [{ metric: 'http_req_failed', condition: 'rate<0.001' }], { elapsedSec: 10 });
    expect(failed!.ok).toBe(true);
    expect(failed!.observed).toBeCloseTo(1 / 1500, 6);
    expect(formatThresholdValue(failed!.metric, failed!.condition, failed!.observed)).toBe('0.067%');
  });
});

describe('load test inputs', () => {
  it('renders templates from variables, data rows, secrets and functions', () => {
    const t = compileTemplate('{{user}}:{{secrets.apiKey}}:{{__VU}}:{{$randomInt(7,7)}}:{{city}}:{{missing}}');
    const missing: string[] = [];
    const out = t({ vars: { user: 'ada' }, row: { city: 'Lagos' }, test: {}, secrets: { apiKey: 'k' }, vu: 3, iter: 0, scenario: 's', location: 'l', missing: (n) => missing.push(n) });
    expect(out).toBe('ada:k:3:7:Lagos:');
    expect(missing).toEqual(['missing']);
    expect(() => compileTemplate('{{$explode()}}')).toThrow(/Unknown template function/);
  });

  it('parses CSV and hands out unique rows across locations', () => {
    const csv = parseCsv('\uFEFFuser;pass\n"a;1";x\nb;y\nc;z\nd;w\n');
    expect(csv.rows[0]).toEqual({ user: 'a;1', pass: 'x' });
    const binding = { file: 'users.csv', mode: 'shared' as const, order: 'unique' as const };
    const east = new DataCursor(csv.rows, binding, { index: 0, count: 2 });
    const west = new DataCursor(csv.rows, binding, { index: 1, count: 2 });
    const seen = [east.row(1, 0), east.row(2, 0), east.row(1, 1), west.row(1, 0), west.row(1, 1), west.row(1, 2)];
    expect(seen.filter(Boolean).map((r) => r!.user)).toEqual(['a;1', 'c', 'b', 'd']);
    expect(east.exhausted && west.exhausted).toBe(true);
  });

  it('keeps cookies per domain and path', () => {
    const jar = new CookieJar();
    jar.set('sid=1; Path=/', new URL('http://shop.test/login'));
    jar.set('pref=dark; Domain=shop.test; Path=/account', new URL('http://www.shop.test/'));
    jar.set('gone=1; Max-Age=0', new URL('http://shop.test/'));
    expect(jar.header(new URL('http://shop.test/cart'))).toBe('sid=1');
    expect(jar.header(new URL('http://api.shop.test/account/x'))).toBe('pref=dark');
    expect(jar.header(new URL('http://other.test/'))).toBe('');
  });
});

// ---------------------------------------------------------------- the engine against a real server

describe('load test engine', () => {
  it('runs constant VUs with ticks, snapshots, trace headers and per-step stats', async () => {
    const { result, ticks, snapshots, summary } = await run(config([{ name: 'browse', executor: { type: 'constant-vus', vus: 3, duration: 1.5 }, flow: [get('Home', '/ok?ms=20')] }]));
    expect(result.abort).toBeUndefined();
    expect(summary.reqs).toBeGreaterThan(20);
    expect(summary.failed).toBe(0);
    expect(summary.vusMax).toBe(3);
    expect(summary.steps[0]).toMatchObject({ name: 'Home', method: 'GET' });
    expect(summary.timings.duration.p95).toBeGreaterThanOrEqual(19);
    expect(summary.statuses).toEqual([{ status: 200, count: summary.reqs }]);
    expect(ticks.length).toBeGreaterThanOrEqual(1);
    expect(ticks.reduce((n, t) => n + t.reqs, 0)).toBe(summary.reqs);
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
  });

  it('holds an open-model arrival rate regardless of latency', async () => {
    const { summary } = await run(
      config([{ name: 'rate', executor: { type: 'constant-arrival-rate', rate: 20, duration: 2, preAllocatedVUs: 2, maxVUs: 30 }, flow: [get('Slowish', '/ok?ms=150')] }]),
    );
    expect(summary.iterations).toBe(40);
    expect(summary.dropped).toBe(0);
    expect(summary.vusMax).toBeGreaterThan(2);
  });

  it('drops iterations when maxVUs are all busy', async () => {
    const { summary, logs } = await run(
      config([{ name: 'starved', executor: { type: 'constant-arrival-rate', rate: 20, duration: 1, preAllocatedVUs: 1, maxVUs: 1 }, flow: [get('Slow', '/ok?ms=300')] }]),
    );
    expect(summary.dropped).toBeGreaterThan(10);
    expect(summary.iterations + summary.dropped).toBe(20);
    expect(logs.some((l) => l.includes('dropped'))).toBe(true);
  });

  it('runs shared iterations exactly', async () => {
    const { summary } = await run(config([{ name: 'once', executor: { type: 'shared-iterations', vus: 3, iterations: 10 }, flow: [get('Home', '/ok')] }]));
    expect(summary.iterations).toBe(10);
    expect(summary.reqs).toBe(10);
  });

  it('chains a login flow with extraction, headers, cookies, checks and data', async () => {
    loginBodies.length = 0;
    const flow: FlowStep[] = [
      {
        kind: 'group',
        id: 'g',
        name: 'Sign in',
        steps: [
          {
            kind: 'http',
            id: 'login',
            name: 'Login',
            method: 'POST',
            url: '/login',
            bodyType: 'json',
            body: '{"user":"{{user}}","key":"{{secrets.apiKey}}"}',
            extract: [{ name: 'token', source: 'json', path: '$.token' }],
            checks: [{ source: 'status', operator: 'eq', target: '200' }],
          },
        ],
      },
      get('Me', '/me', {
        headers: [{ name: 'Authorization', value: 'Bearer {{token}}' }],
        checks: [
          { source: 'json', property: '$.user', operator: 'eq', target: '{{user}}' },
          { source: 'latency', operator: 'lt', target: '5000' },
        ],
      }),
    ];
    const { summary } = await run(
      config([{ name: 'users', executor: { type: 'per-vu-iterations', vus: 2, iterations: 3 }, flow, data: { file: 'users.csv', mode: 'shared', order: 'sequential' } }], {
        dataFiles: [{ name: 'users.csv', content: 'user\nada\ngrace\n' }],
      }),
    );
    expect(summary.iterations).toBe(6);
    expect(summary.failed).toBe(0);
    expect(summary.checks).toMatchObject({ passes: 18, fails: 0 });
    expect(summary.groups.map((g) => g.name)).toEqual(['Sign in']);
    expect(new Set(loginBodies.map((b) => JSON.parse(b).user))).toEqual(new Set(['ada', 'grace']));
    expect(loginBodies.every((b) => JSON.parse(b).key === 's3cret')).toBe(true);
  });

  it('classifies HTTP errors, refused connections and timeouts', async () => {
    const dead = http.createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise((resolve) => dead.close(resolve));
    const { summary } = await run(
      config([
        {
          name: 'bad',
          executor: { type: 'shared-iterations', vus: 1, iterations: 1 },
          flow: [get('Fail', '/fail'), get('Refused', `http://127.0.0.1:${deadPort}/`), get('Slow', '/slow', { timeoutMs: 300 }), get('Missing', '/nope', { expectedStatus: '200-399,404' })],
        },
      ]),
    );
    const classes = Object.fromEntries(summary.errors.map((e) => [e.step, e.class]));
    expect(classes).toEqual({ Fail: 'http_5xx', Refused: 'connection_refused', Slow: 'timeout' });
    expect(summary.failed).toBe(3);
    expect(summary.reqs).toBe(4);
    expect(summary.errors.find((e) => e.step === 'Fail')!.samples[0]!.response).toContain('boom');
  });

  it('follows redirects and records each hop', async () => {
    const { summary } = await run(config([{ name: 'r', executor: { type: 'shared-iterations', vus: 1, iterations: 2 }, flow: [get('Redirect', '/redirect')] }]));
    expect(summary.reqs).toBe(4);
    expect(summary.statuses).toEqual([
      { status: 200, count: 2 },
      { status: 302, count: 2 },
    ]);
  });

  it('refuses hosts outside the allowlist', async () => {
    const before = hits;
    const { result } = await run(config([{ name: 'x', executor: { type: 'constant-vus', vus: 2, duration: 5 }, flow: [get('Home', '/ok')] }]), { allow: ['shop.example'] });
    expect(result.abort).toMatchObject({ by: 'allowlist' });
    expect(hits).toBe(before);
  });

  it('stops promptly when cancelled and interrupts in-flight iterations', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 700);
    const started = Date.now();
    const { summary } = await run(config([{ name: 'long', executor: { type: 'constant-vus', vus: 4, duration: 60 }, flow: [get('Slow', '/ok?ms=400')] }]), {}, ac.signal);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(summary.interrupted).toBeGreaterThan(0);
  });

  it('aborts on a failing abortOnFail threshold', async () => {
    const { result } = await run(
      config([{ name: 'f', executor: { type: 'constant-vus', vus: 2, duration: 20 }, flow: [get('Fail', '/fail?ms=10')] }], {
        thresholds: [{ metric: 'http_req_failed', condition: 'rate<0.1', abortOnFail: true }],
      }),
    );
    expect(result.abort).toMatchObject({ by: 'threshold' });
    expect(result.snapshot.elapsed).toBeLessThan(10);
  });

  it('aborts when the error rate passes the limit', async () => {
    const { result } = await run(config([{ name: 'f', executor: { type: 'constant-vus', vus: 4, duration: 20 }, flow: [get('Fail', '/fail?ms=5')] }]), { maxErrorRate: 50 });
    expect(result.abort).toMatchObject({ by: 'error_rate' });
  });

  it('caps requests per second', async () => {
    const started = performance.now();
    const { summary } = await run(config([{ name: 'fast', executor: { type: 'constant-vus', vus: 5, duration: 2 }, flow: [get('Home', '/ok')] }]), { limits: { maxVus: 100, maxRps: 25 } });
    const elapsedSec = (performance.now() - started) / 1000;
    // 25/s for as long as the run really took (a busy machine stretches it), plus the limiter's burst and one in-flight request per VU.
    expect(summary.reqs).toBeLessThanOrEqual(Math.ceil(25 * elapsedSec) + 10);
    expect(summary.reqs).toBeGreaterThan(30);
  });

  it('runs WebSocket steps', async () => {
    const { summary } = await run(
      config([
        {
          name: 'ws',
          executor: { type: 'shared-iterations', vus: 2, iterations: 4 },
          flow: [{ kind: 'ws', id: 'chat', name: 'Chat', url: '/socket', messages: ['hi {{__VU}}', 'bye'], expect: 'echo:' }],
        },
      ]),
    );
    expect(summary.ws).toMatchObject({ sessions: 4, failed: 0, messagesSent: 8, messagesReceived: 8 });
    expect(summary.ws!.connecting.count).toBe(4);
  });
});
