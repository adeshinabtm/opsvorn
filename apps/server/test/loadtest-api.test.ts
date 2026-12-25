import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alerts, changeEvents, loadTestRuns, loadTests } from '../src/db/schema';
import { sleep } from '../src/lib/util';
import { reapRuns } from '../src/loadtest/runs';
import { MAX_SCHEDULE_LATENESS_MS, runDueSchedules } from '../src/loadtest/runtime';
import { TaskRunner } from '../src/runner/task-runner';
import { SECRET_MASK } from '../src/shared/intake';

type Json = Record<string, any>;
type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

let opsvorn: Opsvorn;
let cookie = '';
let labToken = '';
let server: http.Server;
let port = 0;
let base = '';
/** What the target serves at /.well-known/opsvorn-loadtest.txt. */
let wellKnown = '';
const authHeaders = new Set<string>();
const hooks: Json[] = [];

function call(method: string, url: string, opts: { body?: unknown; bearer?: string } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : { cookie },
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await sleep(50);
  }
}

/** Long-polls a run until it has finished, the way CI does. */
async function finished(runId: string): Promise<Json> {
  const res = await call('GET', `/load-tests/runs/${runId}?wait=60`);
  expect(res.statusCode).toBe(200);
  const run = res.json();
  expect(['queued', 'running']).not.toContain(run.status);
  return run;
}

const flow = (path = '/ok?ms={{delay}}') => [
  {
    kind: 'http',
    name: 'Home',
    method: 'get',
    url: path,
    headers: [{ name: 'authorization', value: 'Bearer {{secrets.TOKEN}}' }],
    checks: [{ source: 'status', operator: 'eq', target: 200 }],
  },
];

function config(over: Json = {}): Json {
  return {
    baseUrl: base,
    variables: { delay: '0' },
    scenarios: [{ name: 'browse', executor: { type: 'constant-vus', vus: 2, duration: '1s' }, flow: flow() }],
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<100' },
    ],
    ...over,
  };
}

async function createTest(body: Json): Promise<Json> {
  const res = await call('POST', '/load-tests', { body: { config: config(), ...body } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

async function startRun(testId: string, body: Json = {}, bearer?: string): Promise<Json> {
  const res = await call('POST', `/load-tests/${testId}/runs`, { body, bearer });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const ms = Number(url.searchParams.get('ms') ?? 0);
      const send = (status: number, body: string, type = 'application/json') =>
        setTimeout(() => {
          res.writeHead(status, { 'content-type': type });
          res.end(body);
        }, ms);
      if (url.pathname === '/ok') {
        if (req.headers.authorization) authHeaders.add(req.headers.authorization);
        return send(200, JSON.stringify({ ok: true }));
      }
      if (url.pathname === '/fail') return send(500, JSON.stringify({ error: 'boom' }));
      if (url.pathname === '/.well-known/opsvorn-loadtest.txt') return send(200, wellKnown, 'text/plain');
      if (url.pathname === '/hook') {
        hooks.push(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
        return send(204, '');
      }
      return send(404, '{}');
    });
  });
  // Every address, so both 127.0.0.1 and localhost reach it.
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  cookie = String(res.headers['set-cookie']).split(';')[0]!;
  labToken = (await call('POST', '/locations', { body: { id: 'lab', name: 'Lab' } })).json().token;
  // Runs on private locations start on the leader; the test instance runs without the engine.
  opsvorn.ctx.isLeader = () => true;
  const allow = await call('POST', '/load-tests/allowlist', { body: { host: '127.0.0.1', method: 'manual', note: 'Test target' } });
  expect(allow.statusCode, allow.body).toBe(201);
  expect(allow.json()).toMatchObject({ host: '127.0.0.1', verified: true });
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
  await new Promise((resolve) => server?.close(resolve));
});

describe('load tests', () => {
  let testId = '';

  it('creates tests with k6 durations, fills in step ids and masks secrets', async () => {
    const test = await createTest({
      name: 'Checkout API',
      tags: ['checkout', 'checkout'],
      apmService: 'checkout',
      secrets: { TOKEN: 's3cret' },
      config: config({ scenarios: [{ name: 'browse', executor: { type: 'ramping-vus', stages: [{ duration: '1m30s', target: 5 }] }, flow: flow() }] }),
    });
    testId = test.id;
    expect(test.tags).toEqual(['checkout']);
    expect(test.kind).toBe('flow');
    expect(test.secrets).toEqual({ TOKEN: SECRET_MASK });
    expect(test.config.scenarios[0].executor.stages).toEqual([{ duration: 90, target: 5 }]);
    const step = test.config.scenarios[0].flow[0];
    expect(step).toMatchObject({ kind: 'http', method: 'GET', name: 'Home' });
    expect(step.id).toMatch(/^[a-z0-9]+$/);
    expect(test.notify).toEqual({ channelIds: [], on: 'failure', page: false });

    const [row] = await opsvorn.ctx.db.select().from(loadTests).where(eq(loadTests.id, testId));
    expect(row!.secrets.TOKEN).toBeTruthy();
    expect(row!.secrets.TOKEN).not.toContain('s3cret');

    const list = (await call('GET', '/load-tests')).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: testId, name: 'Checkout API', scenarios: 1, maxVus: 5, durationSec: 90, lastRun: null, recent: [], running: 0 });
  });

  it('refuses tests that cannot run', async () => {
    const cases: Array<[Json, RegExp]> = [
      [{ config: { scenarios: [] } }, /Add at least one scenario/],
      [{ config: config({ scenarios: [{ name: 'a', executor: { type: 'constant-vus', vus: 0, duration: 10 }, flow: flow() }] }) }, /at least 1 VU/],
      [{ config: config({ scenarios: [{ name: 'a', executor: { type: 'constant-vus', vus: 1, duration: 'soon' }, flow: flow() }] }) }, /not a duration/],
      [{ config: config({ baseUrl: '', scenarios: [{ name: 'a', executor: { type: 'constant-vus', vus: 1, duration: 10 }, flow: flow('/ok') }] }) }, /needs a base URL/],
      [{ config: config({ thresholds: [{ metric: 'http_req_duration', condition: 'p(95)<<3' }] }) }, /Threshold http_req_duration/],
      [{ kind: 'script', config: config() }, /The script is empty/],
      [{ serviceId: '00000000-0000-4000-8000-000000000000' }, /Unknown service/],
      [{ notify: { page: true } }, /Paging needs a service/],
      [{ locations: ['mars'] }, /Unknown location: mars/],
      [{ schedule: { cron: '*/1 * * * *' } }, /at most every 5 minutes/],
      [{ schedule: { cron: 'every day' } }, /five-field cron/],
      [{ schedule: { cron: '0 3 * * *', timezone: 'Mars/Olympus' } }, /Unknown time zone/],
    ];
    for (const [body, error] of cases) {
      const res = await call('POST', '/load-tests', { body: { name: 'Bad', config: config(), ...body } });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error).toMatch(error);
    }
  });

  it('patches only what it is given and keeps masked secrets', async () => {
    let res = await call('PATCH', `/load-tests/${testId}`, { body: { secrets: { TOKEN: SECRET_MASK, OTHER: 'x' }, schedule: { cron: '0 3 * * *', timezone: 'Europe/Berlin' } } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().secrets).toEqual({ TOKEN: SECRET_MASK, OTHER: SECRET_MASK });
    expect(res.json().schedule).toEqual({ enabled: true, cron: '0 3 * * *', timezone: 'Europe/Berlin' });
    expect(new Date(res.json().nextRunAt).getTime()).toBeGreaterThan(Date.now());

    res = await call('PATCH', `/load-tests/${testId}`, { body: { name: 'Checkout API — peak', secrets: { TOKEN: SECRET_MASK } } });
    const test = res.json();
    expect(test.name).toBe('Checkout API — peak');
    expect(test.secrets).toEqual({ TOKEN: SECRET_MASK });
    expect(test.config.scenarios[0].executor.type).toBe('ramping-vus');
    expect(test.schedule.cron).toBe('0 3 * * *');
    expect(test.apmService).toBe('checkout');

    // Back to a short smoke run for the run tests below.
    res = await call('PATCH', `/load-tests/${testId}`, { body: { config: config(), schedule: null } });
    expect(res.json()).toMatchObject({ schedule: null, nextRunAt: null });
  });

  it('clones, exports and imports tests without secrets or live schedules', async () => {
    await call('PATCH', `/load-tests/${testId}`, { body: { schedule: { cron: '30 2 * * 1' } } });
    const clone = await call('POST', `/load-tests/${testId}/clone`);
    expect(clone.statusCode).toBe(201);
    expect(clone.json()).toMatchObject({ name: 'Checkout API — peak (copy)', schedule: { enabled: false, cron: '30 2 * * 1' }, nextRunAt: null, secrets: { TOKEN: SECRET_MASK } });

    const exported = await call('GET', `/load-tests/${testId}/export`);
    expect(exported.headers['content-disposition']).toContain('checkout-api-peak.opsvorn-load-test.json');
    const doc = exported.json();
    expect(doc.format).toBe('opsvorn-load-test');
    expect(JSON.stringify(doc)).not.toContain('s3cret');

    const imported = await call('POST', '/load-tests/import', { body: doc });
    expect(imported.statusCode, imported.body).toBe(201);
    const { test, warnings } = imported.json();
    expect(test).toMatchObject({ name: 'Checkout API — peak', secrets: {}, schedule: { enabled: false }, nextRunAt: null });
    expect(test.config.scenarios[0].flow[0].url).toBe('/ok?ms={{delay}}');
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('TOKEN'), 'The schedule was imported switched off']));

    // The editor's import path (preview, then save) switches the schedule and paging off too.
    const paging = await call('POST', '/load-tests/import/preview', { body: { source: 'opsvorn', content: JSON.stringify({ ...doc, test: { ...doc.test, notify: { on: 'failure', page: true } } }) } });
    expect(paging.statusCode, paging.body).toBe(200);
    expect(paging.json()).toMatchObject({ schedule: { enabled: false, cron: '30 2 * * 1' }, notify: { page: false, channelIds: [] } });
    expect(paging.json().warnings).toEqual(expect.arrayContaining(['The schedule was imported switched off', 'Paging was imported switched off']));

    const preview = await call('POST', '/load-tests/import/preview', {
      body: { source: 'curl', content: `curl -X POST '${base}/login' -H 'content-type: application/json' --data '{"user":"ada"}'` },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ steps: 1, config: { baseUrl: base, scenarios: [{ flow: [{ method: 'POST', url: '/login', bodyType: 'json' }] }] } });
    expect((await call('POST', '/load-tests/import/preview', { body: { source: 'har', content: 'nope' } })).statusCode).toBe(400);

    for (const id of [clone.json().id, test.id]) expect((await call('DELETE', `/load-tests/${id}`)).statusCode).toBe(204);
    await call('PATCH', `/load-tests/${testId}`, { body: { schedule: null } });
  });

  it('refuses targets off the allowlist until the host proves ownership', async () => {
    const local = await createTest({
      name: 'Localhost',
      secrets: { TOKEN: 'local' },
      config: config({ baseUrl: `http://localhost:${port}`, scenarios: [{ name: 'one', executor: { type: 'constant-vus', vus: 1, duration: 1 }, flow: flow() }] }),
    });
    let res = await call('POST', `/load-tests/${local.id}/runs`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain(`localhost:${port} is not on the load testing allowlist`);

    res = await call('POST', '/load-tests/allowlist', { body: { host: `localhost:${port}`, method: 'file' } });
    expect(res.statusCode, res.body).toBe(201);
    const entry = res.json();
    expect(entry).toMatchObject({ verified: false, method: 'file' });
    expect((await call('POST', `/load-tests/${local.id}/runs`)).statusCode).toBe(400);

    wellKnown = 'wrong token';
    res = await call('POST', `/load-tests/allowlist/${entry.id}/verify`);
    expect(res.json()).toMatchObject({ verified: false, lastError: expect.stringContaining('does not contain the token') });
    wellKnown = `opsvorn-loadtest=${entry.token}\n`;
    res = await call('POST', `/load-tests/allowlist/${entry.id}/verify`);
    expect(res.json()).toMatchObject({ verified: true, lastError: null });

    const run = await finished((await startRun(local.id)).id);
    expect(run).toMatchObject({ status: 'completed', result: 'passed' });
    expect(run.summary.reqs).toBeGreaterThan(0);

    expect((await call('DELETE', `/load-tests/allowlist/${entry.id}`)).statusCode).toBe(204);
    expect((await call('POST', `/load-tests/${local.id}/runs`)).statusCode).toBe(400);
    expect((await call('DELETE', `/load-tests/${local.id}`)).statusCode).toBe(204);
  }, 60_000);

  let passId = '';
  let failId = '';

  it('runs from CI with an API key and reports a pass', async () => {
    authHeaders.clear();
    const key = (await call('POST', '/api-keys', { body: { name: 'CI', role: 'responder' } })).json().token;
    const started = await startRun(testId, { version: '1.4.0', overrides: { commit: 'abc1234def', vus: 3, version: 'ignored' } }, key);
    passId = started.id;
    expect(started).toMatchObject({ number: 1, status: expect.stringMatching(/^(queued|running)$/), trigger: 'api', version: '1.4.0', commit: 'abc1234def', url: `http://opsvorn.test/load-tests/runs/${passId}` });
    expect(started.config.scenarios[0].executor.vus).toBe(3);

    const run = await finished(passId);
    expect(run).toMatchObject({ status: 'completed', result: 'passed', ok: true, previous: null, baseline: null });
    const s = run.summary;
    expect(s.reqs).toBeGreaterThan(5);
    expect(s.failed).toBe(0);
    expect(s.vusMax).toBe(3);
    expect(s.checks).toMatchObject({ fails: 0, rate: 1 });
    expect(s.steps).toEqual([expect.objectContaining({ name: 'Home', method: 'GET', scenario: 'browse', failed: 0 })]);
    expect(s.thresholds.map((t: Json) => [t.metric, t.ok])).toEqual([
      ['http_req_failed', true],
      ['http_req_duration', true],
    ]);
    expect(authHeaders).toEqual(new Set(['Bearer s3cret']));
    // API keys act as the user who created them.
    expect(run.logs.map((l: Json) => l.message).join('\n')).toMatch(/Run #1 started by Olive Owner: 3 VUs[\s\S]*Run passed/);

    const junit = await call('GET', `/load-tests/runs/${passId}/junit.xml`);
    expect(junit.headers['content-type']).toContain('application/xml');
    expect(junit.body).toContain('<testsuites name="Opsvorn load test" tests="3" failures="0" errors="0"');
    expect(junit.body).toContain('name="http_req_duration p(95)&lt;100"');
    expect(junit.body).toContain('<property name="version" value="1.4.0"/>');

    const summary = (await call('GET', `/load-tests/runs/${passId}/summary.json`)).json();
    expect(summary.opsvorn).toMatchObject({ result: 'passed', ok: true, number: 1 });
    expect(summary.metrics.http_req_duration.thresholds).toEqual({ 'p(95)<100': false });
    expect(summary.metrics.http_reqs.count).toBe(s.reqs);

    const series = (await call('GET', `/load-tests/runs/${passId}/series`)).json();
    expect(series.points.length).toBeGreaterThan(0);
    expect(series.points.reduce((n: number, p: Json) => n + p.reqs, 0)).toBe(s.reqs);

    const apm = await call('GET', `/load-tests/runs/${passId}/apm`);
    expect(apm.statusCode).toBe(200);
    expect(apm.json()).toMatchObject({ service: 'checkout' });

    const list = (await call('GET', '/load-tests')).json().find((t: Json) => t.id === testId);
    expect(list.lastRun).toMatchObject({ id: passId, result: 'passed' });
    expect(list.recent).toEqual([expect.objectContaining({ id: passId, number: 1, result: 'passed' })]);

    // The finish effects run after the run is stored, so wait for them.
    const titles = await waitFor(async () => {
      const rows = await opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'loadtest'));
      const t = rows.map((e) => e.title);
      return t.includes('Load test passed: Checkout API — peak #1') && t;
    });
    expect(titles).toContain('Load test started: Checkout API — peak #1');
  }, 60_000);

  it('fails thresholds, notifies, and compares with the previous run and the baseline', async () => {
    const hook = await call('POST', '/channels', { body: { name: 'Load hook', type: 'webhook', config: { url: `${base}/hook` } } });
    expect(hook.statusCode, hook.body).toBe(200);
    await call('PATCH', `/load-tests/${testId}`, { body: { notify: { channelIds: [hook.json().id], on: 'failure' } } });

    failId = (await startRun(testId, { variables: { delay: '150' }, version: '1.5.0' })).id;
    const run = await finished(failId);
    expect(run).toMatchObject({ status: 'completed', result: 'failed', ok: false, trigger: 'manual', startedByName: 'Olive Owner', previous: { id: passId, number: 1 } });
    expect(run.summary.thresholds.find((t: Json) => t.metric === 'http_req_duration')).toMatchObject({ ok: false });
    expect(run.summary.timings.duration.p95).toBeGreaterThan(140);

    const junit = (await call('GET', `/load-tests/runs/${failId}/junit.xml`)).body;
    expect(junit).toContain('failures="1"');
    expect(junit).toContain('<failure message="observed');

    const hookBody = await waitFor(() => hooks.find((h) => h.title === 'Load test failed: Checkout API — peak #2'));
    expect(hookBody).toMatchObject({ url: `http://opsvorn.test/load-tests/runs/${failId}`, data: { runId: failId, result: 'failed' } });

    // Without a baseline, a run compares with the previous one.
    let cmp = (await call('GET', `/load-tests/runs/${failId}/compare`)).json();
    expect(cmp.baseline.id).toBe(passId);
    expect(cmp.deltas.find((d: Json) => d.key === 'p95')).toMatchObject({ regression: true });
    expect(cmp.steps).toEqual([expect.objectContaining({ name: 'Home', regression: true })]);
    expect(cmp.thresholds.find((t: Json) => t.metric === 'http_req_duration')).toMatchObject({ base: { ok: true }, current: { ok: false } });
    expect(cmp.regressions).toBeGreaterThan(0);

    expect((await call('PATCH', `/load-tests/runs/${passId}`, { body: { baseline: true, note: 'Known good' } })).json()).toMatchObject({ isBaseline: true, note: 'Known good' });
    const detail = (await call('GET', `/load-tests/runs/${failId}`)).json();
    expect(detail.baseline).toMatchObject({ id: passId, number: 1 });
    cmp = (await call('GET', `/load-tests/runs/${passId}/compare?baseline=${failId}`)).json();
    expect(cmp.baseline.id).toBe(failId);
    expect(cmp.deltas.find((d: Json) => d.key === 'p95')).toMatchObject({ regression: false, improvement: true });

    const trend = (await call('GET', `/load-tests/${testId}/trend`)).json();
    expect(trend.map((p: Json) => [p.number, p.result, p.version])).toEqual([
      [1, 'passed', '1.4.0'],
      [2, 'failed', '1.5.0'],
    ]);
    expect(trend[1].p99).toBeGreaterThan(140);
    expect((await call('GET', `/load-tests/${testId}/runs?limit=1`)).json().map((r: Json) => r.number)).toEqual([2]);
    expect((await call('GET', `/load-tests/${testId}/runs?before=2`)).json().map((r: Json) => r.number)).toEqual([1]);
    await call('PATCH', `/load-tests/${testId}`, { body: { notify: { channelIds: [], on: 'never' } } });
  }, 60_000);

  it('enforces the safety caps and concurrency, and stops runs', async () => {
    let res = await call('PUT', '/load-tests/settings', { body: { maxVus: 1 } });
    expect(res.statusCode, res.body).toBe(200);
    res = await call('POST', `/load-tests/${testId}/runs`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('2 VUs (the limit is 1)');
    await call('PUT', '/load-tests/settings', { body: { maxVus: 500, maxConcurrentRuns: 1 } });

    const long = await startRun(testId, { duration: '2m', vus: 1 });
    await waitFor(async () => (await call('GET', `/load-tests/runs/${long.id}`)).json().status === 'running');
    const active = (await call('GET', '/load-tests/runs?status=active')).json();
    expect(active).toEqual([expect.objectContaining({ id: long.id, testName: 'Checkout API — peak', progress: expect.objectContaining({ planned: 120 }) })]);
    expect((await call('GET', '/load-tests/settings')).json()).toMatchObject({ activeRuns: 1, settings: { maxConcurrentRuns: 1 } });

    res = await call('POST', `/load-tests/${testId}/runs`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('1 load test run is already in progress');
    res = await call('DELETE', `/load-tests/${testId}`);
    expect(res.statusCode).toBe(409);

    res = await call('POST', `/load-tests/runs/${long.id}/stop`);
    expect(res.statusCode, res.body).toBe(200);
    const run = await finished(long.id);
    expect(run).toMatchObject({ status: 'stopped', abortReason: 'Stopped by Olive Owner' });
    expect(run.durationSec).toBeLessThan(60);
    expect((await call('POST', `/load-tests/runs/${long.id}/stop`)).statusCode).toBe(409);
    await call('PUT', '/load-tests/settings', { body: { maxConcurrentRuns: 2 } });
  }, 60_000);

  it('runs on a private location through a runner', async () => {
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
      const started = await startRun(testId, { locations: ['lab'], vus: 1 });
      expect(started.locations).toEqual(['lab']);
      const polled = (await call('POST', '/runner/poll', { bearer: labToken, body: { waitMs: 5000, tasks: runner.free } })).json();
      expect(polled.tasks).toEqual([expect.objectContaining({ kind: 'loadtest', locationId: 'lab' })]);
      // The payload carries the opened secrets only to the location's own runner.
      expect(polled.tasks[0].payload).toMatchObject({ location: 'lab', secrets: { TOKEN: 's3cret' } });
      for (const t of polled.tasks) runner.start(t);
      const run = await finished(started.id);
      expect(run).toMatchObject({ status: 'completed', result: 'passed' });
      expect(run.summary.locations).toEqual([expect.objectContaining({ id: 'lab', name: 'Lab', status: 'succeeded' })]);
      expect(run.summary.reqs).toBeGreaterThan(0);
    } finally {
      await runner.stop(5000);
    }
  }, 60_000);

  it('finds the breaking point', async () => {
    const res = await call('POST', `/load-tests/${testId}/runs`, {
      body: { mode: 'breakpoint', variables: { delay: '150' }, breakpoint: { startRate: 1, stepRate: 1, stepDuration: 2, maxRate: 2 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Each step must hold for at least 5 seconds');

    // One VU at ~150 ms per iteration keeps up with 4 iterations/s but not with 12.
    const started = await startRun(testId, {
      mode: 'breakpoint',
      variables: { delay: '150' },
      breakpoint: { startRate: 4, stepRate: 8, maxRate: 12, stepDuration: '5s', rampDuration: 1, maxVUs: 1 },
    });
    expect(started).toMatchObject({ mode: 'breakpoint' });
    expect(started.config.scenarios[0].executor).toMatchObject({ type: 'ramping-arrival-rate', maxVUs: 1 });
    // The test's own duration threshold would break at once; breakpoint runs judge the thresholds per step.
    const run = await finished(started.id);
    expect(run).toMatchObject({ status: 'completed', result: null });
    expect(run.breakpoint.brokeAtRps).toBe(4);
    expect(run.breakpoint.brokenBy).toContain('http_req_duration p(95)<100');
    expect(run.breakpoint.steps).toEqual([expect.objectContaining({ targetRps: 4, ok: false })]);
    expect(run.breakpoint.maxSustainableRps).toBeNull();
    expect(run.durationSec).toBeLessThan(11);
  }, 60_000);

  it('starts due schedules once, skips late ones, and pages on scheduled failures', async () => {
    const svc = (await call('POST', '/services', { body: { name: 'Checkout' } })).json();
    const test = await createTest({ name: 'Nightly smoke', serviceId: svc.id, schedule: { cron: '0 3 * * *' }, notify: { page: true, on: 'never' }, config: config({ variables: { delay: '150' } }) });
    const ctx = opsvorn.ctx;
    const setNext = (at: Date) => ctx.db.update(loadTests).set({ nextRunAt: at }).where(eq(loadTests.id, test.id));

    await setNext(new Date(Date.now() - 30_000));
    const [a, b] = await Promise.all([runDueSchedules(ctx), runDueSchedules(ctx)]);
    expect(a.started + b.started).toBe(1);
    const [row] = await ctx.db.select().from(loadTests).where(eq(loadTests.id, test.id));
    expect(row!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());

    const [scheduled] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.testId, test.id));
    expect(scheduled).toMatchObject({ trigger: 'schedule', startedByName: 'Schedule' });
    expect(await finished(scheduled!.id)).toMatchObject({ status: 'completed', result: 'failed' });
    const alert = await waitFor(async () => {
      const [x] = await ctx.db
        .select()
        .from(alerts)
        .where(and(eq(alerts.serviceId, svc.id), eq(alerts.dedupKey, `loadtest:${test.id}`)));
      return x;
    });
    expect(alert).toMatchObject({ source: 'loadtest', severity: 'high', status: 'triggered', summary: 'Scheduled load test "Nightly smoke" failed' });
    expect(alert.details).toContain('Threshold failed: http_req_duration p(95)<100');

    // A run due long ago (Opsvorn was down) is skipped rather than started late.
    await setNext(new Date(Date.now() - MAX_SCHEDULE_LATENESS_MS - 60_000));
    expect(await runDueSchedules(ctx)).toEqual({ started: 0, skipped: 1, failed: 0 });

    // A run that cannot start is recorded as failed, so the failure is visible.
    await call('PATCH', `/load-tests/${test.id}`, { body: { config: config({ baseUrl: 'http://not-allowed.example' }) } });
    await setNext(new Date(Date.now() - 1000));
    expect(await runDueSchedules(ctx)).toEqual({ started: 0, skipped: 0, failed: 1 });
    const failedStart = (await call('GET', `/load-tests/runs?testId=${test.id}&status=error`)).json();
    expect(failedStart).toEqual([expect.objectContaining({ trigger: 'schedule', result: 'failed' })]);

    // The next passing scheduled run resolves the page.
    await call('PATCH', `/load-tests/${test.id}`, { body: { config: config() } });
    await setNext(new Date(Date.now() - 1000));
    expect((await runDueSchedules(ctx)).started).toBe(1);
    const [latest] = await ctx.db.select().from(loadTestRuns).where(and(eq(loadTestRuns.testId, test.id), eq(loadTestRuns.number, 3)));
    expect(await finished(latest!.id)).toMatchObject({ result: 'passed' });
    await waitFor(async () => {
      const [x] = await ctx.db.select().from(alerts).where(eq(alerts.id, alert.id));
      return x?.status === 'resolved';
    });
  }, 60_000);

  it('reaps runs whose instance stopped reporting', async () => {
    const old = new Date(Date.now() - 10 * 60_000);
    const [test] = await opsvorn.ctx.db.select().from(loadTests).where(eq(loadTests.id, testId));
    const [row] = await opsvorn.ctx.db
      .insert(loadTestRuns)
      .values({ testId, number: 99, status: 'running', config: test!.config, locations: [opsvorn.ctx.config.locationId], heartbeatAt: old, createdAt: old, startedAt: old })
      .returning();
    expect(await reapRuns(opsvorn.ctx)).toBe(1);
    const run = (await call('GET', `/load-tests/runs/${row!.id}`)).json();
    expect(run).toMatchObject({ status: 'error', result: 'failed', error: expect.stringContaining('Lost contact with the run') });
    expect(await reapRuns(opsvorn.ctx)).toBe(0);
  });

  it('deletes runs and tests', async () => {
    expect((await call('DELETE', `/load-tests/runs/${failId}`)).statusCode).toBe(204);
    expect((await call('GET', `/load-tests/runs/${failId}`)).statusCode).toBe(404);
    expect((await call('DELETE', `/load-tests/${testId}`)).statusCode).toBe(204);
    expect((await call('GET', `/load-tests/runs/${passId}`)).statusCode).toBe(404);
    expect((await call('GET', '/load-tests/runs')).json().some((r: Json) => r.testId === testId)).toBe(false);
  });
});
