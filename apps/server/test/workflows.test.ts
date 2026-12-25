import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, workflows } from '../src/db/schema';
import { workflowsIdle, workflowTick } from '../src/workflows/runtime';
import { onBusEvent, signBody } from '../src/workflows/triggers';

type Json = Record<string, any>;
interface Account {
  id: string;
  email: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account;
  headers?: Record<string, string>;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let rita: Account;
let ana: Account;
let ben: Account;
let viewer: Account;
let fake: http.Server;
let fakeUrl: string;
const hits = new Map<string, number>();
const fixed = new Set<string>();

const FINAL = ['succeeded', 'failed', 'cancelled'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/workflows/hooks/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: { ...(opts.as ? { cookie: opts.as.cookie } : {}), ...opts.headers },
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : null) as T;
}

async function fails(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; message: string; body: Json }> {
  const res = await call(method, url, opts);
  const body = res.body ? res.json<Json>() : {};
  return { status: res.statusCode, message: String(body.message ?? body.error ?? ''), body };
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { body: { email, password } });
  return { id: user.id, email, cookie: cookieOf(res) };
}

const action = (id: string, type: string, inputs: Json = {}, extra: Json = {}) => ({ id, kind: 'action', action: type, inputs, ...extra });
const log = (id: string, message: string, extra: Json = {}) => action(id, 'util.log', { message }, extra);
const manual = (steps: Json[], inputs: Json[] = []) => ({ trigger: { type: 'manual', inputs }, steps });

async function create(name: string, definition: Json, as: Account = rita, extra: Json = {}): Promise<Json> {
  const res = await ok('POST', '/workflows', { as, body: { name, definition, ...extra } });
  return res.workflow;
}

const start = (id: string, body: Json = {}, as: Account = rita) => ok('POST', `/workflows/${id}/run`, { as, body });
const getRun = (id: string, as: Account = owner) => ok('GET', `/workflows/runs/${id}`, { as });
const runsOf = async (workflowId: string, as: Account = owner) => ok<Json[]>('GET', `/workflows/runs?workflowId=${workflowId}`, { as });
const stepOf = (run: Json, path: string) => run.steps.find((s: Json) => s.path === path);

/** Waits for background work, then until the run is final (or the predicate holds). */
async function settle(id: string, done: (r: Json) => boolean = (r) => FINAL.includes(r.status), timeoutMs = 10_000): Promise<Json> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    await workflowsIdle(opsvorn.ctx);
    const run = await getRun(id);
    if (done(run)) return run;
    if (Date.now() > until) throw new Error(`run ${id} is still ${run.status}: ${JSON.stringify(run.steps.map((s: Json) => [s.path, s.status, s.error]))}`);
    await sleep(25);
  }
}

async function idle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sleep(10);
    await workflowsIdle(opsvorn.ctx);
  }
}

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
      const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const [, first, second] = url.pathname.split('/');
      if (url.pathname === '/') return req.headers.authorization === 'Bearer t0ken' ? json(200, { ok: true }) : json(401, { error: 'bad token' });
      if (first === 'flaky') return hits.get(url.pathname) === 1 ? json(503, { error: 'warming up' }) : json(200, { ok: true, hits: hits.get(url.pathname) });
      if (first === 'status') return json(Number(second), { code: Number(second) });
      if (first === 'toggle') return fixed.has(second!) ? json(200, { fixed: true }) : json(500, { error: 'still broken' });
      if (first === 'echo') return json(200, { method: req.method, auth: req.headers.authorization ?? null, body: raw ? JSON.parse(raw) : null });
      json(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  rita = await addUser('Rita', 'responder');
  ana = await addUser('Ana', 'responder');
  ben = await addUser('Ben', 'responder');
  viewer = await addUser('Vic', 'viewer');
});

afterAll(async () => {
  await idle();
  await opsvorn?.close();
  fake?.closeAllConnections();
  await new Promise((resolve) => fake?.close(resolve));
});

describe('editing workflows', () => {
  it('creates, versions, restores, copies and deletes workflows', async () => {
    const wf = await create('Restart checkout', manual([log('hello', 'Hello')]), rita, { team: 'payments', tags: ['k8s'] });
    expect(wf).toMatchObject({ name: 'Restart checkout', version: 1, enabled: true, team: 'payments', tags: ['k8s'], stepCount: 1, trigger: { type: 'manual' } });
    expect((await fails('POST', '/workflows', { as: viewer, body: { name: 'Nope' } })).status).toBe(403);
    expect((await ok<Json[]>('GET', '/workflows?q=checkout', { as: viewer })).map((w) => w.id)).toContain(wf.id);

    const base = { name: 'Restart checkout', definition: manual([log('hello', 'Hello')]) };
    expect((await ok('PUT', `/workflows/${wf.id}`, { as: rita, body: { ...base, description: 'Rolling restart' } })).workflow.version).toBe(1);
    const two = manual([log('hello', 'Hello'), log('bye', 'Bye')]);
    expect((await ok('PUT', `/workflows/${wf.id}`, { as: rita, body: { ...base, definition: two, baseVersion: 1, note: 'Add bye' } })).workflow.version).toBe(2);
    const stale = await fails('PUT', `/workflows/${wf.id}`, { as: ana, body: { ...base, definition: manual([]), baseVersion: 1 } });
    expect(stale.status).toBe(409);

    const versions = await ok<Json[]>('GET', `/workflows/${wf.id}/versions`, { as: viewer });
    expect(versions.map((v) => [v.version, v.current, v.stepCount, v.note])).toEqual([
      [2, true, 2, 'Add bye'],
      [1, false, 1, 'Created'],
    ]);
    expect((await ok('GET', `/workflows/${wf.id}/versions/1`, { as: viewer })).definition.steps).toHaveLength(1);
    const restored = await ok('POST', `/workflows/${wf.id}/versions/1/restore`, { as: rita });
    expect(restored.workflow).toMatchObject({ version: 3, stepCount: 1 });

    const broken = manual([action('x', 'no.such.action')]);
    const refused = await fails('PUT', `/workflows/${wf.id}`, { as: rita, body: { ...base, definition: broken, enabled: true } });
    expect(refused.status).toBe(400);
    expect(refused.body.issues.some((i: Json) => i.level === 'error' && i.target === 'x')).toBe(true);
    const draft = await ok('PUT', `/workflows/${wf.id}`, { as: rita, body: { ...base, definition: broken, enabled: false } });
    expect(draft.workflow.enabled).toBe(false);
    expect((await fails('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: true } })).status).toBe(400);
    expect((await fails('POST', `/workflows/${wf.id}/run`, { as: rita })).status).toBe(400);

    const copy = await ok('POST', `/workflows/${wf.id}/duplicate`, { as: rita });
    expect(copy.workflow).toMatchObject({ name: 'Restart checkout (copy)', enabled: false, version: 1 });
    expect((await ok('DELETE', `/workflows/${copy.workflow.id}`, { as: rita })) ?? null).toBeNull();
    expect((await fails('GET', `/workflows/${copy.workflow.id}`, { as: rita })).status).toBe(404);
  });

  it('keeps script steps for admins', async () => {
    const def = manual([{ id: 'calc', kind: 'script', code: 'return { total: inputs.n * 2 }' }], [{ key: 'n', label: 'N', type: 'number', required: true }]);
    expect((await fails('POST', '/workflows', { as: rita, body: { name: 'Script', definition: def } })).status).toBe(403);
    const { issues } = await ok('POST', '/workflows/validate', { as: rita, body: { definition: def } });
    expect(issues.some((i: Json) => i.target === 'calc' && /admin/i.test(i.message))).toBe(true);

    const wf = await create('Script', def, admin);
    expect(wf.enabled).toBe(true);
    const put = await fails('PUT', `/workflows/${wf.id}`, { as: rita, body: { name: 'Script', definition: manual([]) } });
    expect(put.status).toBe(403);
    expect((await fails('POST', `/workflows/${wf.id}/duplicate`, { as: rita })).status).toBe(403);

    // Running stored scripts is fine for responders (an admin reviewed them).
    expect((await fails('POST', `/workflows/${wf.id}/run`, { as: rita, body: { inputs: {} } })).message).toMatch(/N is required/);
    const run = await settle((await start(wf.id, { inputs: { n: '21' } })).id);
    expect(run.status).toBe('succeeded');
    expect(stepOf(run, 'calc').output).toEqual({ total: 42 });
  });
});

describe('running workflows', () => {
  it('follows if, switch, for-each, parallel and stop steps', async () => {
    const wf = await create(
      'Control flow',
      manual(
        [
          { id: 'check', kind: 'if', condition: "inputs.level == 'high'", then: [log('loud', 'High')], else: [log('quiet', 'Low')] },
          {
            id: 'route',
            kind: 'switch',
            value: 'inputs.level',
            cases: [
              { value: 'high', steps: [log('page', 'Paging')] },
              { value: 'low', label: 'Low', steps: [log('ticket', 'Ticket')] },
            ],
            default: [],
          },
          { id: 'each', kind: 'foreach', items: 'inputs.hosts', concurrency: 2, steps: [log('ping', 'host {{ index }}: {{ item }}')] },
          {
            id: 'both',
            kind: 'parallel',
            branches: [
              { name: 'A', steps: [action('pa', 'util.set', { values: { x: '{{ 1 }}' } })] },
              { name: 'B', steps: [action('pb', 'util.set', { values: { y: '{{ inputs.level | upper }}' } })] },
            ],
          },
          log('summary', "{{ steps.each.output.count }} hosts, x={{ steps.pa.output.x }}, y={{ steps.pb.output.y }}, {{ steps.each.output.results | pluck('output') | pluck('message') | join('; ') }}"),
          { id: 'halt', kind: 'stop', status: 'succeeded', message: 'Nothing else to do' },
          log('never', 'Unreachable'),
        ],
        [
          { key: 'level', label: 'Level', type: 'select', options: ['low', 'high'], default: 'low' },
          { key: 'hosts', label: 'Hosts', type: 'string' },
        ],
      ),
    );
    const low = await settle((await start(wf.id, { inputs: { hosts: 'web-1, web-2,web-3' } })).id);
    expect(low.status).toBe('succeeded');
    expect(stepOf(low, 'check').output).toEqual({ branch: 'else', value: false });
    expect(stepOf(low, 'check/quiet').status).toBe('succeeded');
    expect(stepOf(low, 'check/loud')).toBeUndefined();
    expect(stepOf(low, 'route').output).toEqual({ value: 'low', case: 'Low' });
    expect(stepOf(low, 'each').output).toMatchObject({ count: 3, succeeded: 3, failed: 0 });
    expect(stepOf(low, 'each[2]/ping').output).toEqual({ message: 'host 2: web-3' });
    expect(stepOf(low, 'both').output.branches).toEqual([
      { name: 'A', status: 'succeeded' },
      { name: 'B', status: 'succeeded' },
    ]);
    expect(stepOf(low, 'summary').output.message).toBe('3 hosts, x=1, y=LOW, host 0: web-1; host 1: web-2; host 2: web-3');
    expect(stepOf(low, 'halt').output).toEqual({ status: 'succeeded', message: 'Nothing else to do' });
    expect(stepOf(low, 'never')).toBeUndefined();
    expect(low.trigger.inputs).toEqual({ level: 'low', hosts: 'web-1, web-2,web-3' });

    const high = await settle((await start(wf.id, { inputs: { level: 'high' } })).id);
    expect(stepOf(high, 'check/loud').status).toBe('succeeded');
    expect(stepOf(high, 'route/page').status).toBe('succeeded');
    expect(stepOf(high, 'each').output.count).toBe(0);
    expect((await fails('POST', `/workflows/${wf.id}/run`, { as: rita, body: { inputs: { level: 'medium' } } })).message).toMatch(/must be one of/);
    expect((await fails('POST', `/workflows/${wf.id}/run`, { as: viewer, body: {} })).status).toBe(403);
  });

  it('retries failed requests and handles errors', async () => {
    const wf = await create(
      'Retries',
      manual([
        action('flaky', 'http.request', { url: `${fakeUrl}/flaky/a` }, { retry: { attempts: 2, backoffSec: 0.05 } }),
        action('broken', 'http.request', { url: `${fakeUrl}/status/500` }, { onError: 'continue' }),
        action('missing', 'http.request', { url: `${fakeUrl}/status/404` }, { onError: 'branch', errorSteps: [log('cleanup', 'handled {{ error.stepId }}: {{ error.message }}')] }),
        log('after', 'flaky={{ steps.flaky.output.status }} broken={{ steps.broken.status }}'),
        action('fatal', 'http.request', { url: `${fakeUrl}/status/400` }),
        log('unreached', 'no'),
      ]),
    );
    const run = await settle((await start(wf.id)).id);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/HTTP 400/);
    const flaky = stepOf(run, 'flaky');
    expect(flaky).toMatchObject({ status: 'succeeded', attempt: 2, output: { status: 200, ok: true, body: { ok: true, hits: 2 } } });
    expect(flaky.logs.map((l: Json) => l.message).join('\n')).toMatch(/Attempt 1 failed: HTTP 503[\s\S]*Retrying/);
    expect(stepOf(run, 'broken')).toMatchObject({ status: 'failed', handled: true, attempt: 1 });
    expect(stepOf(run, 'missing')).toMatchObject({ status: 'failed', handled: true });
    expect(stepOf(run, 'missing!/cleanup').output.message).toMatch(/^handled missing: HTTP 404 \(expected 2xx\)/);
    expect(stepOf(run, 'after').output.message).toBe('flaky=200 broken=failed');
    expect(stepOf(run, 'fatal')).toMatchObject({ status: 'failed', handled: false });
    expect(stepOf(run, 'unreached')).toBeUndefined();
    expect(hits.get('/status/500')).toBe(1);
  });

  it('waits for approvals from the listed approvers', async () => {
    const wf = await create(
      'Approved restart',
      manual([
        { id: 'ask', kind: 'approval', title: 'Restart {{ inputs.service }}?', message: 'Requested by {{ trigger.user.name }}', approverIds: [ana.id] },
        log('go', 'Approved by {{ steps.ask.output.decidedBy }}: {{ steps.ask.output.comment }}'),
      ], [{ key: 'service', label: 'Service', type: 'string', default: 'checkout' }]),
    );
    const first = await settle((await start(wf.id)).id, (r) => r.status === 'waiting');
    expect(first.pendingApprovals).toBe(1);
    const [approval] = first.approvals;
    expect(approval).toMatchObject({ title: 'Restart checkout?', message: 'Requested by Rita', status: 'pending', approvers: [{ id: ana.id, name: 'Ana' }] });

    expect((await ok<Json[]>('GET', '/workflows/approvals?mine=true', { as: ana })).map((a) => a.id)).toContain(approval.id);
    expect((await ok<Json[]>('GET', '/workflows/approvals?mine=true', { as: ben })).map((a) => a.id)).not.toContain(approval.id);
    expect((await fails('POST', `/workflows/approvals/${approval.id}`, { as: ben, body: { decision: 'approve' } })).status).toBe(403);
    expect((await fails('POST', `/workflows/approvals/${approval.id}`, { as: viewer, body: { decision: 'approve' } })).status).toBe(403);

    const decided = await ok('POST', `/workflows/approvals/${approval.id}`, { as: ana, body: { decision: 'approve', comment: 'Go ahead' } });
    expect(decided).toMatchObject({ status: 'approved', decidedBy: 'Ana', canDecide: false });
    expect((await fails('POST', `/workflows/approvals/${approval.id}`, { as: ana, body: { decision: 'reject' } })).status).toBe(409);
    const done = await settle(first.id);
    expect(done.status).toBe('succeeded');
    expect(stepOf(done, 'go').output.message).toBe('Approved by Ana: Go ahead');

    // Admins can decide any approval; a rejection stops the run.
    const second = await settle((await start(wf.id)).id, (r) => r.status === 'waiting');
    await ok('POST', `/workflows/approvals/${second.approvals[0].id}`, { as: admin, body: { decision: 'reject', comment: 'Not now' } });
    const rejected = await settle(second.id);
    expect(rejected.status).toBe('cancelled');
    expect(rejected.error).toMatch(/Rejected by Adam: Not now/);
    expect(stepOf(rejected, 'ask').status).toBe('rejected');
    expect(stepOf(rejected, 'go')).toBeUndefined();
    expect((await ok<Json[]>('GET', '/workflows/approvals?status=decided', { as: viewer })).length).toBeGreaterThanOrEqual(2);
  });

  it('cancels waiting runs and reruns failed ones from a step', async () => {
    const waiting = await create('Wait an hour', manual([log('first', 'One'), { id: 'pause', kind: 'wait', seconds: 3600 }, log('last', 'Three')]));
    const run = await settle((await start(waiting.id)).id, (r) => r.status === 'waiting');
    expect(stepOf(run, 'pause')).toMatchObject({ status: 'waiting' });
    expect((await fails('POST', `/workflows/runs/${run.id}/rerun`, { as: rita, body: {} })).status).toBe(409);
    const cancelled = await ok('POST', `/workflows/runs/${run.id}/cancel`, { as: rita });
    expect(cancelled).toMatchObject({ status: 'cancelled', error: 'Cancelled by Rita' });
    expect((await fails('POST', `/workflows/runs/${run.id}/cancel`, { as: rita })).status).toBe(409);
    expect(stepOf(await getRun(run.id), 'pause').status).toBe('cancelled');
    expect((await fails('POST', `/workflows/runs/${run.id}/rerun`, { as: rita, body: { fromStep: 'last' } })).message).toMatch(/did not finish/);

    const wf = await create(
      'Flag rollback',
      manual([action('prep', 'util.set', { values: { n: '{{ 7 }}' } }), action('call', 'http.request', { url: `${fakeUrl}/toggle/rollback` }), log('after', 'n={{ steps.prep.output.n }} status={{ steps.call.output.status }}')]),
    );
    const failedRun = await settle((await start(wf.id)).id);
    expect(failedRun.status).toBe('failed');
    expect(stepOf(failedRun, 'call').error).toMatch(/HTTP 500/);
    fixed.add('rollback');
    const again = await ok('POST', `/workflows/runs/${failedRun.id}/rerun`, { as: ben, body: { fromStep: 'call' } });
    expect(again).toMatchObject({ triggerKind: 'rerun', rerunOf: failedRun.id, startedBy: 'Ben' });
    const rerun = await settle(again.id);
    expect(rerun.status).toBe('succeeded');
    expect(rerun.rerunFrom).toBe('call');
    expect(stepOf(rerun, 'prep').logs.at(-1).message).toBe(`Copied from run #${failedRun.number}`);
    expect(stepOf(rerun, 'after').output.message).toBe('n=7 status=200');
    expect((await fails('POST', `/workflows/runs/${failedRun.id}/rerun`, { as: rita, body: { fromStep: 'nope' } })).status).toBe(400);
  });

  it('uses connections without ever returning their secrets', async () => {
    const body = { name: 'Flags API', kind: 'http', config: { baseUrl: fakeUrl, authType: 'bearer' }, secrets: { token: 't0ken' } };
    expect((await fails('POST', '/workflows/connections', { as: rita, body })).status).toBe(403);
    expect((await fails('POST', '/workflows/connections', { as: admin, body: { ...body, secrets: {} } })).message).toMatch(/Missing: Token/);
    const created = await ok('POST', '/workflows/connections', { as: admin, body });
    expect(created).toMatchObject({ name: 'Flags API', kind: 'http', config: { baseUrl: fakeUrl, authType: 'bearer' }, secrets: ['token'], usedBy: 0 });
    expect(JSON.stringify(await ok('GET', '/workflows/connections', { as: viewer }))).not.toContain('t0ken');

    expect(await ok('POST', `/workflows/connections/${created.id}/test`, { as: admin })).toMatchObject({ ok: true, message: expect.stringMatching(/answered HTTP 200/) });
    const wrong = await ok('POST', '/workflows/connections/test', { as: admin, body: { ...body, secrets: { token: 'nope' } } });
    expect(wrong).toMatchObject({ ok: false, message: expect.stringMatching(/rejected the credentials/) });
    // Leaving a secret out keeps the saved value.
    const updated = await ok('PUT', `/workflows/connections/${created.id}`, { as: admin, body: { ...body, name: 'Flags', secrets: {} } });
    expect(updated.secrets).toEqual(['token']);
    expect((await ok('POST', '/workflows/connections/test', { as: admin, body: { ...body, id: created.id, secrets: {} } })).ok).toBe(true);

    const wf = await create('Echo', manual([action('send', 'http.request', { method: 'POST', url: '/echo', body: { service: '{{ inputs.service }}' } }, { connectionId: created.id })], [{ key: 'service', label: 'Service', type: 'string' }]));
    const run = await settle((await start(wf.id, { inputs: { service: 'checkout' } })).id);
    expect(stepOf(run, 'send').output.body).toEqual({ method: 'POST', auth: 'Bearer t0ken', body: { service: 'checkout' } });
    expect(JSON.stringify(stepOf(run, 'send').input)).not.toContain('t0ken');
    expect((await ok('GET', `/workflows/connections/${created.id}`, { as: viewer })).usedBy).toBe(1);
    expect((await fails('DELETE', `/workflows/connections/${created.id}`, { as: admin })).status).toBe(409);

    const k8s = await create('Wrong kind', manual([action('restart', 'k8s.restart', { kind: 'deployment', name: 'checkout' }, { connectionId: created.id })]));
    expect(k8s.enabled).toBe(false);
    await ok('DELETE', `/workflows/${k8s.id}`, { as: rita });
    await ok('DELETE', `/workflows/${wf.id}`, { as: rita });
    expect((await call('DELETE', `/workflows/connections/${created.id}`, { as: admin })).statusCode).toBe(204);
  });
});

describe('triggers', () => {
  it('runs alert workflows once per alert event', async () => {
    const service = (await ok('POST', '/services', { as: owner, body: { name: 'Payments' } })).id;
    const other = (await ok('POST', '/services', { as: owner, body: { name: 'Search' } })).id;
    const wf = await create('Triage critical payments alerts', {
      trigger: { type: 'alert', events: ['created'], severities: ['critical'], serviceIds: [service] },
      steps: [action('note', 'opsvorn.alert.note', { message: 'Looked at {{ trigger.alert.summary }} on {{ trigger.service.name }}' }), action('ack', 'opsvorn.alert.ack')],
    });

    const alert = await ok('POST', '/alerts', { as: rita, body: { serviceId: service, summary: 'Card declines spiking', severity: 'critical', dedupKey: 'declines' } });
    await ok('POST', '/alerts', { as: rita, body: { serviceId: service, summary: 'Slow refunds', severity: 'warning', dedupKey: 'refunds' } });
    await ok('POST', '/alerts', { as: rita, body: { serviceId: other, summary: 'Search down', severity: 'critical', dedupKey: 'search' } });
    await idle();

    const runs = await runsOf(wf.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ triggerKind: 'alert', alertId: alert.id, triggerLabel: expect.stringContaining('Card declines spiking') });
    const run = await settle(runs[0].id);
    expect(run.status).toBe('succeeded');
    expect(stepOf(run, 'ack').output).toMatchObject({ alertId: alert.id, changed: true, status: 'acknowledged' });

    const [row] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, alert.id));
    expect(row!.status).toBe('acknowledged');
    const notes = await opsvorn.ctx.db.select().from(alertLogs).where(eq(alertLogs.alertId, alert.id));
    expect(notes.find((n) => n.event === 'note')).toMatchObject({
      message: 'Looked at Card declines spiking on Payments',
      userId: null,
      meta: { workflowId: wf.id, workflowRunId: run.id, workflowName: 'Triage critical payments alerts' },
    });
    expect((await ok<Json[]>('GET', `/workflows/runs?alertId=${alert.id}`, { as: viewer })).map((r) => r.id)).toEqual([run.id]);

    // The same event again (an escalation re-emits "triggered") starts nothing new.
    await onBusEvent(opsvorn.ctx, { type: 'alert', alertId: alert.id, status: 'triggered', summary: 'Card declines spiking', serviceId: service, at: new Date().toISOString() });
    await idle();
    expect(await runsOf(wf.id)).toHaveLength(1);

    const events = await ok<Json[]>('GET', '/workflows/events', { as: viewer });
    const created = events.find((e) => e.kind === 'alert' && e.event === 'created' && e.label.includes('Card declines spiking'));
    expect(created).toMatchObject({ status: 'done', runs: 1 });
    expect(events.find((e) => e.label.includes('Slow refunds'))).toMatchObject({ runs: 0 });
    await ok('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: false } });
  });

  it('reacts to monitor state changes', async () => {
    const monitor = await ok('POST', '/monitors', { as: owner, body: { type: 'tcp', name: 'Primary DB', config: { host: 'db.internal', port: 5432 } } });
    const wf = await create('Database down', {
      trigger: { type: 'monitor', states: ['down'], monitorIds: [monitor.id] },
      steps: [log('say', '{{ trigger.monitor.name }} went {{ trigger.monitor.status }} ({{ trigger.monitor.message }})')],
    });
    const at = new Date().toISOString();
    opsvorn.ctx.bus.emit({ type: 'monitor', monitorId: monitor.id, status: 'down', previous: 'up', message: 'connection refused', at });
    opsvorn.ctx.bus.emit({ type: 'monitor', monitorId: monitor.id, status: 'up', previous: 'down', message: 'ok', at });
    await idle();
    const runs = await runsOf(wf.id);
    expect(runs).toHaveLength(1);
    const run = await settle(runs[0].id);
    expect(stepOf(run, 'say').output.message).toBe('Primary DB went down (connection refused)');
    await ok('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: false } });
  });

  it('fires schedules once per slot', async () => {
    const wf = await create('Daily summary', { trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Berlin' }, steps: [log('say', 'Scheduled at {{ trigger.scheduledAt }}')] });
    const detail = await ok('GET', `/workflows/${wf.id}`, { as: viewer });
    expect(new Date(detail.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    const slot = new Date(Date.now() - 60_000);
    await opsvorn.ctx.db.update(workflows).set({ nextRunAt: slot }).where(eq(workflows.id, wf.id));
    await workflowTick(opsvorn.ctx);
    await workflowTick(opsvorn.ctx);
    await idle();
    const runs = await runsOf(wf.id);
    expect(runs).toHaveLength(1);
    const run = await settle(runs[0].id);
    expect(stepOf(run, 'say').output.message).toBe(`Scheduled at ${slot.toISOString()}`);
    expect(new Date((await ok('GET', `/workflows/${wf.id}`, { as: viewer })).nextRunAt).getTime()).toBeGreaterThan(Date.now());
    await ok('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: false } });
    expect((await ok('GET', `/workflows/${wf.id}`, { as: viewer })).nextRunAt).toBeNull();
  });

  it('does not react to its own incidents or to private incidents', async () => {
    const wf = await create('Follow-up incident', {
      trigger: { type: 'incident', events: ['declared'], condition: "trigger.incident.title | startsWith('Loop')" },
      steps: [action('again', 'opsvorn.incident.declare', { title: 'Loop follow-up of {{ trigger.incident.key }}', severity: 'SEV-3', alertIds: [] })],
    });
    const origin = await ok('POST', '/incidents', { as: rita, body: { title: 'Loop origin', severity: 'SEV-2' } });
    await ok('POST', '/incidents', { as: rita, body: { title: 'Loop secret', severity: 'SEV-2', private: true } });
    await idle();
    await sleep(50);
    await idle();
    const runs = await runsOf(wf.id);
    expect(runs).toHaveLength(1);
    const run = await settle(runs[0].id);
    expect(run.status).toBe('succeeded');
    expect(stepOf(run, 'again').output.key).toMatch(/^[A-Z]+-\d+$/);
    const follow = await ok('GET', `/incidents/${stepOf(run, 'again').output.key}`, { as: rita });
    expect(follow.title).toBe(`Loop follow-up of ${origin.key}`);
    const events = await ok<Json[]>('GET', '/workflows/events', { as: viewer });
    expect(events.some((e) => e.kind === 'incident' && /started by this workflow/.test(e.notes ?? ''))).toBe(true);
    await ok('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: false } });
  });

  it('starts runs from signed webhooks', async () => {
    const wf = await create('Deploy hook', {
      trigger: { type: 'webhook', condition: "trigger.body.env == 'prod'" },
      steps: [log('say', 'Deploying {{ trigger.body.version }} from {{ trigger.headers["x-source"] }}')],
    });
    expect(wf.webhook.url).toMatch(/^http:\/\/opsvorn\.test\/workflows\/hooks\/[A-Za-z0-9_-]{16,}$/);
    const path = new URL(wf.webhook.url).pathname;
    const post = (p: string, body: string, headers: Record<string, string> = {}) => call('POST', p, { body, headers: { 'content-type': 'application/json', ...headers } });

    const first = await post(path, JSON.stringify({ env: 'prod', version: 'v42' }), { 'idempotency-key': 'deploy-42', 'x-source': 'ci', authorization: 'Bearer hidden' });
    expect(first.statusCode).toBe(202);
    const again = await post(path, JSON.stringify({ env: 'prod', version: 'v42' }), { 'idempotency-key': 'deploy-42' });
    expect(again.json()).toMatchObject({ runId: first.json().runId, duplicate: true });
    const run = await settle(first.json().runId);
    expect(stepOf(run, 'say').output.message).toBe('Deploying v42 from ci');
    expect(run.trigger.headers.authorization).toBeUndefined();
    expect(run.triggerKind).toBe('webhook');

    expect((await post(path, JSON.stringify({ env: 'staging' }))).json()).toEqual({ matched: false, reason: 'The condition did not match' });
    expect((await post(path, '{oops')).statusCode).toBe(400);
    expect((await post('/workflows/hooks/aaaaaaaaaaaaaaaaaaaaaaaa', '{}')).statusCode).toBe(404);
    expect((await post('/workflows/hooks/short', '{}')).statusCode).toBe(404);

    const rotated = await ok('POST', `/workflows/${wf.id}/webhook`, { as: rita, body: { signing: true } });
    expect(rotated.secret).toBeTruthy();
    expect((await post(path, '{}')).statusCode).toBe(404);
    const next = new URL(rotated.url).pathname;
    const payload = JSON.stringify({ env: 'prod', version: 'v43' });
    expect((await post(next, payload)).statusCode).toBe(401);
    expect((await post(next, payload, { 'x-opsvorn-signature': signBody('wrong', payload) })).statusCode).toBe(401);
    const signed = await post(next, payload, { 'x-hub-signature-256': signBody(rotated.secret, payload) });
    expect(signed.statusCode).toBe(202);
    expect((await ok('GET', `/workflows/${wf.id}`, { as: viewer })).webhook).toEqual({ url: rotated.url, hasSecret: true });

    await ok('PATCH', `/workflows/${wf.id}`, { as: rita, body: { enabled: false } });
    expect((await post(next, payload, { 'x-opsvorn-signature': signBody(rotated.secret, payload) })).statusCode).toBe(409);
    await settle(signed.json().runId);
  });
});

describe('visibility and setup helpers', () => {
  it('hides runs about private incidents from people who cannot see them', async () => {
    const secret = await ok('POST', '/incidents', { as: rita, body: { title: 'Credential leak', severity: 'SEV-1', private: true } });
    const wf = await create('Incident note', manual([action('note', 'opsvorn.incident.note', { body: 'Checked by automation' })]));
    const started = await start(wf.id, { incidentId: secret.id });
    expect(started.incidentId).toBe(secret.id);
    const run = await settle(started.id);
    expect(run.status).toBe('succeeded');

    const asBen = await runsOf(wf.id, ben);
    expect(asBen).toEqual([expect.objectContaining({ id: run.id, triggerLabel: 'Private incident' })]);
    expect((await fails('GET', `/workflows/runs/${run.id}`, { as: ben })).status).toBe(404);
    expect((await fails('POST', `/workflows/${wf.id}/run`, { as: ben, body: { incidentId: secret.id } })).status).toBe(404);
    expect((await runsOf(wf.id, rita))[0].triggerLabel).not.toBe('Private incident');
    expect((await getRun(run.id, admin)).incidentId).toBe(secret.id);
  });

  it('offers templates and the options of the builder', async () => {
    const templates = await ok<Json[]>('GET', '/workflows/templates', { as: viewer });
    expect(templates.map((t) => t.key)).toEqual(expect.arrayContaining(['restart-on-error-rate', 'alert-enrichment', 'auto-declare-tier1', 'flag-rollback', 'oncall-summary']));
    const made = await ok('POST', '/workflows/templates/alert-enrichment', { as: rita, body: { name: 'Enrich alerts' } });
    expect(made.workflow).toMatchObject({ name: 'Enrich alerts', enabled: false, trigger: { type: 'alert' } });
    expect((await fails('POST', '/workflows/templates/nope', { as: rita, body: {} })).status).toBe(404);

    const options = await ok('GET', '/workflows/options', { as: viewer });
    expect(options.users.map((u: Json) => u.name)).toEqual(expect.arrayContaining(['Ana', 'Ben', 'Rita']));
    expect(options.services.map((s: Json) => s.name)).toEqual(expect.arrayContaining(['Payments', 'Search']));
    expect(options.monitors.map((m: Json) => m.name)).toContain('Primary DB');
    expect(Array.isArray(options.channels) && Array.isArray(options.connections) && Array.isArray(options.schedules)).toBe(true);
  });
});
