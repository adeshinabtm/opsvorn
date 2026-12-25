import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { metricContext, tickSamples } from '../src/loadtest/effects';
import { runEngine, type EnginePlan } from '../src/loadtest/engine';
import { importFrom } from '../src/loadtest/importers';
import { analyzeScript, compileScript, scriptOrigins } from '../src/loadtest/k6';
import { buildSummary, evaluateThresholds, RunStats, type TickPoint } from '../src/loadtest/stats';
import { TaskRunner } from '../src/runner/task-runner';
import { breakpointConfig, MAX_SCRIPT_VUS, type LoadTestConfig } from '../src/shared/loadtest';

type Json = Record<string, any>;

// ---------------------------------------------------------------- a local target

let server: http.Server;
let port = 0;
let base = '';
const goodbyes: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', () => {
      switch (url.pathname) {
        case '/login':
          return json(200, { token: 'tok-1' }, { 'set-cookie': 'sid=abc; Path=/' });
        case '/me':
          return json(200, { cookie: req.headers.cookie ?? '', auth: req.headers.authorization ?? '' });
        case '/fail':
          return json(503, { error: 'nope' });
        case '/bye':
          goodbyes.push(url.searchParams.get('token') ?? '');
          return json(200, {});
        default:
          return json(200, { path: url.pathname });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

/** Runs a script the way a run on one location does: options read at save time, then the engine. */
async function run(script: string, opts: { dataFiles?: LoadTestConfig['dataFiles']; secrets?: Record<string, string>; allow?: string[] } = {}) {
  const program = compileScript(script, { BASE_URL: base });
  expect(program.errors).toEqual([]);
  const config: LoadTestConfig = {
    baseUrl: base,
    variables: {},
    scenarios: program.scenarios,
    thresholds: program.thresholds,
    dataFiles: opts.dataFiles ?? [],
    options: program.options,
    script,
  };
  const plan: EnginePlan = {
    runId: 'run-k6',
    testName: 'k6',
    location: 'local',
    segment: { index: 0, count: 1 },
    config,
    secrets: opts.secrets ?? {},
    allow: opts.allow ?? ['127.0.0.1'],
    limits: { maxVus: 50, maxRps: 0 },
    maxErrorRate: null,
    localAbort: true,
    traceIdPrefix: '0123456789abcdef',
    tickHistograms: false,
  };
  const logs: string[] = [];
  const ticks: TickPoint[] = [];
  const started = Date.now();
  const result = await runEngine(plan, { signal: new AbortController().signal, tick: (p) => ticks.push(p), snapshot: () => {}, log: (m) => logs.push(m) });
  const stats = RunStats.fromSnapshots([{ snapshot: result.snapshot }]);
  const thresholds = evaluateThresholds(stats, config.thresholds, { elapsedSec: result.snapshot.elapsed });
  return { config, result, logs, ticks, took: Date.now() - started, summary: buildSummary(stats, { durationSec: result.snapshot.elapsed, thresholds, locations: [] }) };
}

// ---------------------------------------------------------------- reading scripts

describe('k6 scripts: reading', () => {
  it('maps options to scenarios and thresholds without running the script', () => {
    const a = analyzeScript(
      `import http from 'k6/http';
import { Counter } from 'k6/metrics';
export const options = {
  vus: 5,
  duration: '30s',
  thresholds: { http_req_failed: ['rate<0.01'], http_req_duration: [{ threshold: 'p(95)<300', abortOnFail: true }] },
};
const users = open('./data/users.json');
export function setup() { return {}; }
export default function () { http.get(__ENV.BASE_URL + '/a'); http.get('https://api.shop.test/b?x=1'); }
`,
    );
    expect(a.errors).toEqual([]);
    expect(a.scenarios).toEqual([{ name: 'default', executor: { type: 'constant-vus', vus: 5, duration: 30 }, flow: [], exec: 'default' }]);
    expect(a.thresholds).toEqual([
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<300', abortOnFail: true },
    ]);
    expect(a).toMatchObject({ hasSetup: true, hasTeardown: false, modules: ['k6/http', 'k6/metrics'], urls: ['https://api.shop.test'], files: ['users.json'], requests: 2 });
    expect(a.warnings.map((w) => w.message)).toEqual(['Custom metrics (k6/metrics) are accepted but not recorded yet']);

    const stages = analyzeScript(`import http from 'k6/http';
export const options = { stages: [{ duration: '10s', target: 4 }, { duration: '20s', target: 0 }] };
export default function () { http.get('http://x.test/'); }
`);
    expect(stages.scenarios[0]!.executor).toEqual({ type: 'ramping-vus', startVUs: 1, stages: [{ duration: 10, target: 4 }, { duration: 20, target: 0 }] });

    // __ENV in options reads the test's variables; scenarios keep the function they run.
    const rate = analyzeScript(
      `import http from 'k6/http';
export const options = { scenarios: { api: { executor: 'constant-arrival-rate', rate: __ENV.RATE, timeUnit: '1s', duration: '1m', preAllocatedVUs: 5, maxVUs: 50, exec: 'api' } } };
export function api() { http.get('http://x.test/'); }
export default function () {}
`,
      { RATE: '20' },
    );
    expect(rate.scenarios).toEqual([
      { name: 'api', executor: { type: 'constant-arrival-rate', duration: 60, rate: 20, timeUnit: 1, preAllocatedVUs: 5, maxVUs: 50 }, flow: [], exec: 'api' },
    ]);
  });

  it('reports problems with their line numbers', () => {
    const bad = analyzeScript(`import http from 'k6/http';
import ws from 'k6/ws';
const lib = require('./lib.js');
export default function () {
  http.get('http://x.test/'
}
`);
    expect(bad.errors).toEqual([
      { line: 2, message: 'WebSocket scripts aren’t supported: use a WebSocket step in a flow test' },
      { line: 3, message: 'CommonJS require() isn’t supported: use import … from' },
      { line: 5, message: expect.stringMatching(/^Syntax error/) },
    ]);
    expect(analyzeScript(`import http from 'k6/http';\nexport function helper() {}\n`).errors).toEqual([
      { line: null, message: 'The script has no default function (export default function () { … })' },
    ]);
    expect(analyzeScript('  ').errors).toEqual([{ line: null, message: 'The script is empty' }]);
  });

  it('finds the hosts a script will call, preferring the test’s variables', () => {
    const script = `import http from 'k6/http';
const BASE_URL = __ENV.BASE_URL || 'https://test-api.k6.io';
export default function () { http.get(BASE_URL + '/x'); http.post('https://other.test/y'); }
`;
    expect(scriptOrigins(script).sort()).toEqual(['https://other.test', 'https://test-api.k6.io']);
    expect(scriptOrigins(script, { BASE_URL: 'http://127.0.0.1:5' }).sort()).toEqual(['http://127.0.0.1:5', 'https://other.test']);
  });

  it('imports k6 scripts as script tests', () => {
    const r = importFrom(
      'k6',
      `// Checkout smoke\r\nimport http from 'k6/http';\r\nconst ids = open('ids.csv');\r\nexport const options = { vus: 2, duration: '1m' };\r\nexport default function () { http.get(__ENV.BASE_URL + '/'); }\r\n`,
    );
    expect(r).toMatchObject({ kind: 'script', name: 'Checkout smoke', tags: ['k6'], steps: 1 });
    expect(r.config.script).not.toContain('\r');
    expect(r.config.scenarios).toEqual([expect.objectContaining({ name: 'default', executor: { type: 'constant-vus', vus: 2, duration: 60 } })]);
    expect(r.warnings).toEqual(['The script opens "ids.csv": add a data file with that name before saving']);
    expect(() => importFrom('k6', 'console.log("hi")')).toThrow(/imports nothing from k6/);
    expect(() => importFrom('k6', `import http from 'k6/http';\nexport default function () { http.get( }\n`)).toThrow(/^Line 2: Syntax error/);
  });

  it('caps the breakpoint finder’s VUs for scripts', () => {
    const flow: LoadTestConfig = {
      baseUrl: base,
      variables: {},
      scenarios: [{ name: 'default', executor: { type: 'constant-vus', vus: 1, duration: 10 }, flow: [] }],
      thresholds: [],
      dataFiles: [],
      options: {},
    };
    const bp = { startRate: 50, stepRate: 50, stepDuration: 10, maxRate: 400 };
    const maxVUs = (c: LoadTestConfig) => (c.scenarios[0]!.executor as { maxVUs: number }).maxVUs;
    expect(maxVUs(breakpointConfig(flow, bp))).toBe(800);
    expect(maxVUs(breakpointConfig({ ...flow, script: 'export default function () {}' }, bp))).toBe(MAX_SCRIPT_VUS);
    expect(maxVUs(breakpointConfig({ ...flow, script: 'export default function () {}' }, { ...bp, maxVUs: 20 }))).toBe(20);
  });
});

// ---------------------------------------------------------------- running scripts

const SHOP = `import http from 'k6/http';
import { check, group } from 'k6';
import exec from 'k6/execution';
import encoding from 'k6/encoding';
import { SharedArray } from 'k6/data';

const users = new SharedArray('users', () => open('./users.csv').split('\\n').slice(1).filter(Boolean));

export const options = {
  scenarios: {
    shoppers: { executor: 'per-vu-iterations', vus: 2, iterations: 3 },
    burst: { executor: 'shared-iterations', vus: 2, iterations: 4, exec: 'burst', startTime: '200ms' },
  },
  thresholds: { checks: ['rate>0.99'], http_req_failed: ['rate<0.5'] },
};

export function setup() {
  const res = http.post(__ENV.BASE_URL + '/login', JSON.stringify({ user: 'ann' }), { headers: { 'Content-Type': 'application/json' } });
  return { token: res.json('token') };
}

export default function (data) {
  group('browse', () => {
    http.post(__ENV.BASE_URL + '/login', '{}', { tags: { name: 'login' } });
    const res = http.get(__ENV.BASE_URL + '/me', { headers: { Authorization: 'Bearer ' + data.token } });
    check(res, { 'signed in': (r) => r.json('auth') === 'Bearer ' + data.token && r.json('cookie') === 'sid=abc' });
  });
  const user = users[(exec.vu.idInTest - 1) % users.length];
  const res = http.get(__ENV.BASE_URL + '/items/' + __ITER + '?u=' + user, { tags: { name: 'items' } });
  check(res, { 'item ok': (r) => r.status === 200 && r.json('path') === '/items/' + __ITER });
  if (__VU === 1 && __ITER === 0) console.log('user ' + user + ' ' + encoding.b64encode('hi') + ' key ' + __ENV.API_KEY);
}

export function burst() {
  const [ok, fail] = http.batch([['GET', __ENV.BASE_URL + '/a'], ['GET', __ENV.BASE_URL + '/fail']]);
  check(fail, { 'fail is 503': (r) => r.status === 503 && ok.status === 200 });
}

export function teardown(data) {
  http.get(__ENV.BASE_URL + '/bye?token=' + data.token);
}
`;

describe('k6 scripts: running', () => {
  it('runs scenarios, setup and teardown, groups, checks, data files and secrets', async () => {
    const { config, result, summary, logs, ticks } = await run(SHOP, { dataFiles: [{ name: 'users.csv', content: 'name\nann\nbob\n' }], secrets: { API_KEY: 'sekrit-value' } });
    expect(result.abort).toBeUndefined();
    expect(summary.scenarios.map((s) => [s.name, s.iterations])).toEqual([
      ['shoppers', 6],
      ['burst', 4],
    ]);
    expect(summary.iterations).toBe(10);
    // 1 setup + 6 × 3 shoppers + 4 × 2 burst + 1 teardown.
    expect(summary.reqs).toBe(28);
    expect(summary.failed).toBe(4);
    expect(summary.steps.map((s) => [s.scenario, s.name, s.method, s.reqs])).toEqual([
      ['setup()', `${base}/login`, 'POST', 1],
      ['shoppers', 'login', 'POST', 6],
      ['shoppers', `${base}/me`, 'GET', 6],
      ['shoppers', 'items', 'GET', 6],
      ['burst', `${base}/a`, 'GET', 4],
      ['burst', `${base}/fail`, 'GET', 4],
      ['teardown()', `${base}/bye`, 'GET', 1],
    ]);
    expect(summary.groups).toEqual([expect.objectContaining({ scenario: 'shoppers', name: 'browse', count: 6 })]);
    expect(summary.checks).toEqual({ passes: 16, fails: 0, rate: 1 });
    expect(summary.checkList.map((c) => [c.name, c.group, c.passes])).toEqual([
      ['signed in', '::browse', 6],
      ['item ok', '', 6],
      ['fail is 503', '', 4],
    ]);
    expect(summary.thresholds.map((t) => [t.metric, t.ok])).toEqual([
      ['checks', true],
      ['http_req_failed', true],
    ]);
    expect(goodbyes).toEqual(['tok-1']);
    // Secrets reach the script as __ENV but never its logs.
    expect(logs).toContain('[VU 1] user ann aGk= key ••••');
    expect(logs.join('\n')).not.toContain('sekrit-value');
    // Requests are named as they run, and the per-second metrics carry those names.
    const metrics = tickSamples(metricContext({ id: 't1', name: 'k6', apmService: null }, { id: 'run-k6', config: config as unknown as Record<string, unknown> }), 'local', ticks);
    const tagged = new Set(metrics.filter((m) => m.name === 'loadtest.http.reqs').map((m) => `${m.tags.scenario} ${m.tags.step}`));
    expect([...tagged].sort()).toEqual(
      [`setup() ${base}/login`, 'shoppers login', `shoppers ${base}/me`, 'shoppers items', `burst ${base}/a`, `burst ${base}/fail`, `teardown() ${base}/bye`].sort(),
    );
  }, 30_000);

  it('reports script errors with their line and keeps going', async () => {
    const { result, summary } = await run(`import http from 'k6/http';
export const options = { iterations: 2 };
export default function () {
  http.get(__ENV.BASE_URL + '/ok');
  const x = null;
  x.boom();
}
`);
    expect(result.abort).toBeUndefined();
    expect(summary.reqs).toBe(2);
    expect(summary.errors).toEqual([expect.objectContaining({ class: 'script', count: 2 })]);
    expect(summary.errors[0]!.samples[0]!.message).toMatch(/Cannot read properties of null \(reading 'boom'\) \(line 6\)/);
  }, 30_000);

  it('runs async functions, timers and failed requests', async () => {
    const { summary } = await run(`import http from 'k6/http';
import { check } from 'k6';
export const options = { vus: 1, iterations: 3, thresholds: { http_req_failed: ['rate<0.01'] } };
export default async function () {
  await new Promise((resolve) => setTimeout(resolve, 20));
  const res = await http.asyncRequest('GET', __ENV.BASE_URL + '/async');
  check(res, { 'async 200': (r) => r.status === 200 && r.json('path') === '/async' });
  http.get(__ENV.BASE_URL + '/fail', { tags: { name: 'Fail' } });
}
`);
    expect(summary.iterations).toBe(3);
    expect(summary.checks).toMatchObject({ passes: 3, fails: 0 });
    expect(summary.statuses).toEqual([
      { status: 200, count: 3 },
      { status: 503, count: 3 },
    ]);
    expect(summary.errors).toEqual([expect.objectContaining({ class: 'http_5xx', step: 'Fail', count: 3 })]);
    expect(summary.thresholds).toEqual([expect.objectContaining({ metric: 'http_req_failed', ok: false })]);
  }, 30_000);

  it('aborts on exec.test.abort() and on hosts off the allowlist', async () => {
    const aborted = await run(`import http from 'k6/http';
import exec from 'k6/execution';
export const options = { vus: 1, duration: '20s' };
export default function () {
  http.get(__ENV.BASE_URL + '/ok');
  if (exec.scenario.iterationInTest >= 2) exec.test.abort('enough');
}
`);
    expect(aborted.result.abort).toEqual({ by: 'script', reason: 'The script called exec.test.abort(): enough' });
    expect(aborted.summary.reqs).toBe(3);
    expect(aborted.took).toBeLessThan(10_000);

    // localhost isn't on this allowlist (127.0.0.1 is), so nothing is sent.
    const blocked = await run(`import http from 'k6/http';
export const options = { iterations: 2 };
export default function () { http.get('http://localhost:${port}/ok'); }
`);
    expect(blocked.result.abort).toMatchObject({ by: 'allowlist', reason: expect.stringContaining(`localhost:${port} is not on the load testing allowlist`) });
    expect(blocked.summary.reqs).toBe(0);
  }, 30_000);

  it('interrupts sleeping VUs at the end and terminates ones that never yield', async () => {
    const napping = await run(`import { sleep } from 'k6';
export const options = { scenarios: { nap: { executor: 'constant-vus', vus: 2, duration: '1s', gracefulStop: '0s' } } };
export default function () { sleep(30); }
`);
    expect(napping.summary.interrupted).toBe(2);
    expect(napping.took).toBeLessThan(2_500);

    const spinning = await run(`export const options = { scenarios: { spin: { executor: 'constant-vus', vus: 1, duration: '1s', gracefulStop: '0s' } } };
export default function () { while (true) {} }
`);
    expect(spinning.summary.interrupted).toBe(1);
    expect(spinning.took).toBeLessThan(6_000);
    expect(spinning.logs.join('\n')).toMatch(/spin: a VU didn’t stop within 2s .* so its thread was terminated/);
  }, 30_000);
});

// ---------------------------------------------------------------- through the API

describe('k6 scripts: API', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let cookie = '';
  let labToken = '';
  let testId = '';

  const call = (method: string, url: string, opts: { body?: unknown; bearer?: string } = {}) =>
    opsvorn.app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      payload: opts.body as string | undefined,
      headers: opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : { cookie },
    });

  async function finished(runId: string): Promise<Json> {
    const res = await call('GET', `/load-tests/runs/${runId}?wait=60`);
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  const script = (vus = 2) => `// Shop smoke
import http from 'k6/http';
import { check } from 'k6';
export const options = {
  scenarios: { shoppers: { executor: 'per-vu-iterations', vus: ${vus}, iterations: 2 } },
  thresholds: { http_req_duration: ['p(95)<2000'], checks: ['rate==1'] },
};
export default function () {
  const res = http.get(__ENV.BASE_URL + '/items/' + __ENV.ITEM);
  check(res, { 'is the item': (r) => r.json('path') === '/items/' + __ENV.ITEM });
}
`;

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const res = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
    cookie = String(res.headers['set-cookie']).split(';')[0]!;
    labToken = (await call('POST', '/locations', { body: { id: 'lab', name: 'Lab' } })).json().token;
    opsvorn.ctx.isLeader = () => true;
    expect((await call('POST', '/load-tests/allowlist', { body: { host: '127.0.0.1', method: 'manual' } })).statusCode).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await opsvorn?.close();
  });

  it('analyzes scripts as they are typed', async () => {
    let res = await call('POST', '/load-tests/script/analyze', { body: { script: script(), baseUrl: base, variables: { ITEM: '7' } } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      errors: [],
      warnings: [],
      scenarios: [{ name: 'shoppers', executor: { type: 'per-vu-iterations', vus: 2, iterations: 2 }, exec: 'default' }],
      thresholds: [
        { metric: 'http_req_duration', condition: 'p(95)<2000' },
        { metric: 'checks', condition: 'rate==1' },
      ],
    });

    res = await call('POST', '/load-tests/script/analyze', { body: { script: `import http from 'k6/http';\nconst rows = open('rows.csv');\nexport default function () {}\n` } });
    expect(res.json().errors).toEqual([{ line: null, message: 'The script opens "rows.csv": add a data file with that name' }]);
    res = await call('POST', '/load-tests/script/analyze', {
      body: { script: `import http from 'k6/http';\nconst rows = open('rows.csv');\nexport default function () {}\n`, dataFiles: [{ name: 'rows.csv', content: '' }] },
    });
    expect(res.json().errors).toEqual([]);

    res = await call('POST', '/load-tests/script/analyze', { body: { script: script(500) } });
    expect(res.json().errors).toEqual([{ line: null, message: `Scenario "shoppers": script tests run at most ${MAX_SCRIPT_VUS} VUs per location` }]);
  });

  it('derives scenarios and thresholds from the script on save', async () => {
    const res = await call('POST', '/load-tests', {
      body: {
        name: 'Shop smoke',
        kind: 'script',
        config: {
          baseUrl: base,
          variables: { ITEM: '7' },
          script: script(),
          // Ignored: a script's load comes from its options.
          scenarios: [{ name: 'bogus', executor: { type: 'constant-vus', vus: 99, duration: 600 }, flow: [] }],
          options: { maxErrorRate: 20 },
        },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const test = res.json();
    testId = test.id;
    expect(test.kind).toBe('script');
    expect(test.config.scenarios).toEqual([{ name: 'shoppers', executor: { type: 'per-vu-iterations', vus: 2, iterations: 2 }, flow: [], exec: 'default' }]);
    expect(test.config.thresholds).toHaveLength(2);
    expect(test.config.options).toEqual({ maxErrorRate: 20 });
    expect(test.config.script).toBe(script());

    const bad = await call('POST', '/load-tests', { body: { name: 'Bad', kind: 'script', config: { baseUrl: base, script: `import http from 'k6/http';\nexport default function () {\n  http.get(\n}\n` } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/^Line 4: Syntax error/);
  });

  it('runs scripts on this server only when the owner allows it', async () => {
    let res = await call('POST', `/load-tests/${testId}/runs`, { body: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/k6 scripts run JavaScript, so they run only on private locations/);

    res = await call('PUT', '/load-tests/settings', { body: { allowScriptsOnServer: true } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().settings.allowScriptsOnServer).toBe(true);
    try {
      res = await call('POST', `/load-tests/${testId}/runs`, { body: {} });
      expect(res.statusCode, res.body).toBe(201);
      const run = await finished(res.json().id);
      expect(run).toMatchObject({ status: 'completed', result: 'passed' });
      expect(run.summary).toMatchObject({ reqs: 4, failed: 0, iterations: 4, checks: { passes: 4, fails: 0 } });
      expect(run.summary.steps).toEqual([expect.objectContaining({ scenario: 'shoppers', name: `${base}/items/7`, reqs: 4 })]);
    } finally {
      await call('PUT', '/load-tests/settings', { body: { allowScriptsOnServer: false } });
    }
  }, 60_000);

  it('always runs scripts on private locations', async () => {
    const runner = new TaskRunner({
      concurrency: 1,
      heartbeatMs: 200,
      flushMs: 50,
      log: () => {},
      async send(events) {
        const res = await call('POST', '/runner/task-events', { bearer: labToken, body: { events } });
        if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
        return res.json();
      },
    });
    try {
      const res = await call('POST', `/load-tests/${testId}/runs`, { body: { locations: ['lab'] } });
      expect(res.statusCode, res.body).toBe(201);
      const polled = (await call('POST', '/runner/poll', { bearer: labToken, body: { waitMs: 5000, tasks: runner.free } })).json();
      expect(polled.tasks).toEqual([expect.objectContaining({ kind: 'loadtest', locationId: 'lab' })]);
      for (const t of polled.tasks) runner.start(t);
      const run = await finished(res.json().id);
      expect(run).toMatchObject({ status: 'completed', result: 'passed' });
      expect(run.summary.locations).toEqual([expect.objectContaining({ id: 'lab', status: 'succeeded' })]);
      expect(run.summary.reqs).toBe(4);
    } finally {
      await runner.stop(5000);
    }
  }, 60_000);

  it('previews k6 imports', async () => {
    let res = await call('POST', '/load-tests/import/preview', { body: { source: 'k6', content: script() } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ kind: 'script', name: 'Shop smoke', tags: ['k6'], steps: 1, config: { script: script(), scenarios: [{ name: 'shoppers' }] } });
    res = await call('POST', '/load-tests/import/preview', { body: { source: 'k6', content: '{"not":"k6"}' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/imports nothing from k6/);
  });
});
