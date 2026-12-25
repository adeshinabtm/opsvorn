// Chaos engineering end to end through the HTTP API, on in-memory PGlite with the engine off: real
// fault proxies on 127.0.0.1, monitors driven by hand (ingestResult), a local webhook receiver for
// pages and an in-memory Kubernetes API. Nothing leaves the machine.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { desc, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { drillTick } from '../src/chaos/drills';
import { CHAOS_TIMING, runSnapshot, waitForRun } from '../src/chaos/orchestrator';
import { drillScheduleTick, experimentScheduleTick } from '../src/chaos/runtime';
import { runCheck, validateConfig } from '../src/checks';
import { chaosDrillRuns, chaosDrills, chaosExperiments, chaosRuns, notifications } from '../src/db/schema';
import { dispatchOnce } from '../src/engine/dispatcher';
import { ingestResult } from '../src/engine/ingest';
import type { Organization } from '../src/shared/hosting';
import { closeServer, type FakeKube, freePort, listen, startFakeKube, waitFor } from './chaos-fakes';

type Json = Record<string, any>;
type Role = 'owner' | 'admin' | 'responder' | 'viewer';
interface Account {
  id: string;
  email: string;
  password: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account;
  token?: string;
  headers?: Record<string, string>;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let adam: Account;
let rita: Account;
let vic: Account;
let ana: Account;
let ben: Account;

let upstream: http.Server;
let upstreamUrl = '';
let receiver: http.Server;
let hookUrl = '';
const hooks: Json[] = [];
let kube: FakeKube | null = null;

const savedTiming = { ...CHAOS_TIMING };

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: {
      ...(opts.as ? { cookie: opts.as.cookie } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : null) as T;
}

async function status(method: string, url: string, opts: CallOptions = {}): Promise<number> {
  return (await call(method, url, opts)).statusCode;
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/auth/login', { body: { email, password } });
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

async function addUser(name: string, role: Exclude<Role, 'owner'>): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  return { id: user.id, email, password, cookie: await login(email, password) };
}

/** Creates an escalation policy and a service that uses it. */
async function pagingService(steps: Array<Array<{ type: 'user'; id: string }>>): Promise<string> {
  const policy = await ok('POST', '/escalation-policies', {
    as: owner,
    body: { name: `Policy ${Math.random().toString(36).slice(2, 8)}`, repeat: 0, steps: steps.map((targets) => ({ delayMinutes: 5, targets })) },
  });
  const service = await ok('POST', '/services', { as: owner, body: { name: `Service ${policy.id.slice(0, 8)}`, escalationPolicyId: policy.id } });
  return service.id;
}

async function createMonitor(name: string, url: string, serviceId?: string): Promise<string> {
  const m = await ok('POST', '/monitors', {
    as: owner,
    body: { type: 'http', name, config: { url }, failureThreshold: 1, recoveryThreshold: 1, ...(serviceId ? { serviceId } : {}) },
  });
  return m.id;
}

/** Records a probe result as the scheduler would (the engine is off in this suite). */
function report(monitorId: string, result: 'up' | 'down'): Promise<void> {
  return ingestResult(opsvorn.ctx, {
    monitorId,
    locationId: opsvorn.ctx.config.locationId,
    outcome: { status: result, latencyMs: 5, message: result === 'up' ? 'OK' : 'HTTP 503' },
  });
}

/** One real HTTP check, the way an HTTP monitor probes. */
async function probe(url: string) {
  const cfg = validateConfig('http', { url });
  if (!cfg.ok) throw new Error(cfg.error);
  return runCheck('http', cfg.config, { timeoutMs: 3000 });
}

async function createRoute(as: Account, body: Json): Promise<Json> {
  const res = await call('POST', '/chaos/routes', { as, body: { protocol: 'http', listenHost: '127.0.0.1', ...body } });
  if (res.statusCode !== 201) throw new Error(`POST /chaos/routes -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json();
}

async function createExperiment(as: Account, body: Json): Promise<Json> {
  const res = await call('POST', '/chaos/experiments', { as, body });
  if (res.statusCode !== 201) throw new Error(`POST /chaos/experiments -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json();
}

async function runExperiment(as: Account, experimentId: string): Promise<Json> {
  const res = await call('POST', `/chaos/experiments/${experimentId}/run`, { as });
  if (res.statusCode !== 201) throw new Error(`run -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json();
}

const faultStarted = (runId: string) => waitFor(() => runSnapshot(opsvorn.ctx, runId)?.faultStartedAt ?? null, 10_000, 'the fault to start');

async function finished(runId: string) {
  const row = await waitForRun(opsvorn.ctx, runId, 40_000);
  if (!row) throw new Error(`run ${runId} not found`);
  return row;
}

const proxyTarget = (routeId: string) => ({ id: 'api', name: 'Checkout API', selector: { kind: 'proxy', routeIds: [routeId] } });

/** Makes every pending notification due now, as time passing would. */
const duePending = () => opsvorn.ctx.db.update(notifications).set({ scheduledAt: new Date() }).where(eq(notifications.status, 'pending'));

beforeAll(async () => {
  Object.assign(CHAOS_TIMING, { saveDebounceMs: 20, pollMs: 50, rollbackWaitMs: 3000, heartbeatMs: 500, pokeMs: 20 });
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        hooks.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        hooks.push({});
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  hookUrl = `http://127.0.0.1:${await listen(receiver)}/hook`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', password: 'owner-password', cookie: cookieOf(res) };
  adam = await addUser('Adam', 'admin');
  rita = await addUser('Rita', 'responder');
  vic = await addUser('Vic', 'viewer');
  ana = await addUser('Ana', 'responder');
  ben = await addUser('Ben', 'responder');

  // Ana is paged by webhook only; Ben keeps his default email, which can't send here (no SMTP).
  const method = await ok('POST', `/users/${ana.id}/contact-methods`, { as: ana, body: { name: 'Pager hook', type: 'webhook', config: { url: hookUrl } } });
  await ok('POST', `/users/${ana.id}/notification-rules`, { as: ana, body: { contactMethodId: method.id, delayMinutes: 0 } });
});

afterAll(async () => {
  Object.assign(CHAOS_TIMING, savedTiming);
  await opsvorn?.close();
  await Promise.all([upstream && closeServer(upstream), receiver && closeServer(receiver), kube?.close()]);
});

describe('chaos API', () => {
  let checkoutService = '';
  let routeId = '';
  let listenPort = 0;
  let drillId = '';

  it('guards chaos by role and validates what it is given', async () => {
    expect(await status('GET', '/chaos/overview', { as: vic })).toBe(200);
    const overview = await ok('GET', '/chaos/overview', { as: vic });
    expect(overview.killSwitch.engaged).toBe(false);
    expect(overview.policy.approvalEnvironments).toEqual(['production']);
    expect(await status('POST', '/chaos/experiments', { as: vic, body: { name: 'Nope' } })).toBe(403);

    const catalog = await ok('GET', '/chaos/faults', { as: vic });
    expect(catalog.faults.map((f: Json) => f.type)).toEqual(expect.arrayContaining(['http_latency', 'http_error', 'k8s_pod_delete']));

    const badTarget = await call('POST', '/chaos/experiments', {
      as: rita,
      body: { name: 'Bad target', definition: { steps: [{ id: 's1', kind: 'fault', fault: 'http_latency', targetId: 'nowhere', durationSec: 5 }] } },
    });
    expect(badTarget.statusCode).toBe(400);
    const missingRoute = randomUUID();
    const badRoute = await call('POST', '/chaos/experiments', {
      as: rita,
      body: {
        name: 'Missing route',
        definition: { targets: [proxyTarget(missingRoute)], steps: [{ id: 's1', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 5 }] },
      },
    });
    expect(badRoute.statusCode).toBe(400);
    expect(badRoute.body).toContain(missingRoute);

    const loc = opsvorn.ctx.config.locationId;
    const route = { name: 'R', protocol: 'http', locationId: loc, listenPort: 18_081, upstream: upstreamUrl };
    expect(await status('POST', '/chaos/routes', { as: rita, body: route })).toBe(403);
    expect(await status('POST', '/chaos/routes', { as: adam, body: { ...route, upstream: 'not a url' } })).toBe(400);
    expect(await status('POST', '/chaos/routes', { as: adam, body: { ...route, listenHost: 'example.com' } })).toBe(400);
    expect(await status('POST', '/chaos/routes', { as: adam, body: { ...route, locationId: 'mars-1' } })).toBe(400);
  });

  it('keeps hosted organizations off Opsvorn\'s own machines', async () => {
    const loc = opsvorn.ctx.config.locationId;
    const route = { name: 'R', protocol: 'http', locationId: loc, listenPort: 18_082, upstream: upstreamUrl };
    opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      const refused = await call('POST', '/chaos/routes', { as: adam, body: route });
      expect(refused.statusCode).toBe(400);
      expect(refused.body).toMatch(/Pick a private location/);
      const options = await ok('GET', '/chaos/target-options', { as: vic });
      expect(options.locations.map((l: Json) => l.id)).not.toContain(loc);
      expect(options.localHostFaults).toBe(false);
    } finally {
      delete opsvorn.ctx.config.organization;
    }
    expect((await ok('GET', '/chaos/target-options', { as: vic })).locations.map((l: Json) => l.id)).toContain(loc);
  });

  it('terminates EC2 instances only once an admin allows it in the policy', async () => {
    const { allowTerminate: before, ...policy } = await ok('GET', '/chaos/policy', { as: vic });
    expect(before).toBe(false);
    const cloudTerminate = async () => (await ok('GET', '/chaos/overview', { as: vic })).guardrails.cloudTerminate;
    expect(await cloudTerminate()).toBe(false);
    expect(await status('PUT', '/chaos/policy', { as: rita, body: { ...policy, allowTerminate: true } })).toBe(403);
    await ok('PUT', '/chaos/policy', { as: adam, body: { ...policy, allowTerminate: true } });
    expect(await cloudTerminate()).toBe(true);
    // Clients that don't know the option leave it alone.
    expect((await ok('PUT', '/chaos/policy', { as: adam, body: policy })).allowTerminate).toBe(true);
    await ok('PUT', '/chaos/policy', { as: adam, body: { ...policy, allowTerminate: false } });
    expect(await cloudTerminate()).toBe(false);
  });

  it('injects an HTTP error through a proxy route, sees the monitor fire and page, and rolls back', async () => {
    checkoutService = await pagingService([[{ type: 'user', id: ana.id }]]);
    listenPort = await freePort();
    const route = await createRoute(adam, { name: 'Checkout API', locationId: opsvorn.ctx.config.locationId, listenPort, upstream: upstreamUrl, serviceId: checkoutService });
    routeId = route.id;
    expect(route.builtin).toBe(true);
    expect(route.status).toMatchObject({ listening: true, port: listenPort });
    const proxied = `http://127.0.0.1:${listenPort}/`;
    expect((await probe(proxied)).status).toBe('up');

    const preview = await ok('POST', '/chaos/targets/preview', { as: rita, body: { target: proxyTarget(routeId) } });
    expect(preview).toMatchObject({ kind: 'proxy', matched: 1, excluded: 0 });
    expect(preview.selected).toHaveLength(1);

    const monitorId = await createMonitor('Checkout via proxy', proxied, checkoutService);
    await report(monitorId, 'up');

    const exp = await createExperiment(rita, {
      name: 'Checkout returns 503',
      hypothesis: 'When checkout fails, its monitor fires and someone is paged within 30 seconds.',
      serviceId: checkoutService,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'errors', kind: 'fault', fault: 'http_error', targetId: 'api', durationSec: 5, params: { status: 503, percent: 100 } }],
        detections: [{ id: 'monitor', kind: 'monitor', monitorId, withinSec: 30, requirePage: true }],
        guardrailIntervalSec: 1,
        observeSec: 0,
        recoverySec: 0,
      },
    });
    expect(exp).toMatchObject({ version: 1, environment: 'staging', faults: ['http_error'] });
    const dry = await ok('POST', `/chaos/experiments/${exp.id}/dry-run`, { as: rita });
    expect(dry.approval).toMatchObject({ required: false });

    const run = await runExperiment(rita, exp.id);
    expect(run).toMatchObject({ status: 'running', trigger: 'manual', steps: 1 });
    await faultStarted(run.id);
    const during = await waitFor(async () => {
      const r = await probe(proxied);
      return r.status === 'down' ? r : null;
    }, 5000, 'the proxy to return errors');
    expect(during.message).toMatch(/503/);
    const live = await ok('GET', `/chaos/runs/${run.id}`, { as: vic });
    expect(live).toMatchObject({ live: true, phase: 'inject' });

    await report(monitorId, 'down');
    await waitFor(
      async () => {
        await duePending();
        await dispatchOnce(opsvorn.ctx);
        return hooks.some((h) => typeof h.alertId === 'number') || null;
      },
      5000,
      'the page to reach the webhook',
    );

    const done = await finished(run.id);
    expect(done).toMatchObject({ status: 'completed', verdict: 'held', haltedBy: null });
    expect(done.detections[0]).toMatchObject({ status: 'fired' });
    expect(done.detections[0]!.pagedAt).toBeTruthy();
    expect(done.detections[0]!.ttdSec).toBeLessThanOrEqual(30);
    expect(done.findings.filter((f) => f.severity === 'critical')).toEqual([]);
    expect(done.journal.length).toBeGreaterThan(0);
    expect(done.journal.every((j) => j.status === 'reverted')).toBe(true);
    expect(done.phases.map((p) => p.status)).not.toContain('running');

    // The fault is gone once the run ends.
    expect((await probe(proxied)).status).toBe('up');
    const view = await ok('GET', `/chaos/runs/${run.id}`, { as: vic });
    expect(view).toMatchObject({ status: 'completed', verdict: 'held', live: false, serviceName: expect.any(String) });
    const detail = await ok('GET', `/chaos/experiments/${exp.id}`, { as: vic });
    expect(detail.runs[0]).toMatchObject({ id: run.id, verdict: 'held' });
    expect(detail.lastVerdict).toBe('held');
    await report(monitorId, 'up');
  }, 45_000);

  it('halts on a guardrail breach and fails the run', async () => {
    const guard = await createMonitor('Checkout SLO', `${upstreamUrl}/health`);
    await report(guard, 'up');
    const exp = await createExperiment(rita, {
      name: 'Slow checkout',
      serviceId: checkoutService,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 20, params: { latencyMs: 50 } }],
        checks: [{ id: 'slo', kind: 'monitor', monitorId: guard }],
        guardrailIntervalSec: 1,
        observeSec: 0,
        recoverySec: 0,
      },
    });
    const run = await runExperiment(rita, exp.id);
    await faultStarted(run.id);
    await report(guard, 'down');
    const done = await finished(run.id);
    expect(done).toMatchObject({ status: 'halted', verdict: 'failed', haltedBy: 'guardrail' });
    expect(done.findings.map((f) => f.kind)).toContain('guardrail_breach');
    expect(done.journal.every((j) => j.status === 'reverted')).toBe(true);
    expect(done.endedAt!.getTime() - done.startedAt!.getTime()).toBeLessThan(15_000);
    await report(guard, 'up');
  }, 45_000);

  it('stops everything with the kill switch, which only an admin can release', async () => {
    const exp = await createExperiment(rita, {
      name: 'Long latency',
      serviceId: checkoutService,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 30, params: { latencyMs: 20 } }],
        guardrailIntervalSec: 1,
        observeSec: 0,
        recoverySec: 0,
      },
    });
    const run = await runExperiment(rita, exp.id);
    await faultStarted(run.id);
    const engaged = await ok('POST', '/chaos/kill-switch', { as: rita, body: { engaged: true, reason: 'Customer impact' } });
    expect(engaged.state).toMatchObject({ engaged: true, source: 'api', byName: 'Rita' });
    expect(engaged.halted).toBeGreaterThanOrEqual(1);

    const done = await finished(run.id);
    expect(done).toMatchObject({ status: 'halted', verdict: 'inconclusive', haltedBy: 'kill_switch' });
    expect(done.journal.every((j) => j.status === 'reverted')).toBe(true);
    expect(done.endedAt!.getTime() - done.startedAt!.getTime()).toBeLessThan(15_000);

    const blocked = await call('POST', `/chaos/experiments/${exp.id}/run`, { as: rita });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body).toMatch(/kill switch/i);
    expect((await ok('GET', '/chaos/overview', { as: vic })).killSwitch.engaged).toBe(true);

    expect(await status('POST', '/chaos/kill-switch', { as: rita, body: { engaged: false } })).toBe(403);
    const released = await ok('POST', '/chaos/kill-switch', { as: adam, body: { engaged: false, reason: 'All clear' } });
    expect(released.state.engaged).toBe(false);
  }, 45_000);

  it('requires another person to approve each version in production', async () => {
    const exp = await createExperiment(rita, {
      name: 'Production latency',
      environment: 'production',
      serviceId: checkoutService,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 10, params: { latencyMs: 100 } }],
      },
    });
    const unapproved = await call('POST', `/chaos/experiments/${exp.id}/run`, { as: rita });
    expect(unapproved.statusCode).toBe(409);
    expect(unapproved.body).toMatch(/approv/i);
    const detail = await ok('GET', `/chaos/experiments/${exp.id}`, { as: rita });
    expect(detail.approvalRequired).toBe(true);
    expect(detail.problems.map((p: Json) => p.code)).toContain('approval');

    expect(await status('POST', `/chaos/experiments/${exp.id}/approve`, { as: rita, body: { version: 1 } })).toBe(403);
    expect(await status('POST', `/chaos/experiments/${exp.id}/approve`, { as: adam, body: { version: 2 } })).toBe(409);
    const approved = await ok('POST', `/chaos/experiments/${exp.id}/approve`, { as: adam, body: { version: 1 } });
    expect(approved).toMatchObject({ approvedVersion: 1, approvedByName: 'Adam' });
    const dry = await ok('POST', `/chaos/experiments/${exp.id}/dry-run`, { as: rita });
    expect(dry.approval).toMatchObject({ required: true, approved: true, version: 1 });

    // Changing what it injects is a new version that needs approving again; renaming is not.
    const renamed = await ok('PATCH', `/chaos/experiments/${exp.id}`, { as: rita, body: { name: 'Production latency (checkout)' } });
    expect(renamed.version).toBe(1);
    const edited = await ok('PATCH', `/chaos/experiments/${exp.id}`, {
      as: rita,
      body: { definition: { ...detail.definition, steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 10, params: { latencyMs: 400 } }] } },
    });
    expect(edited.version).toBe(2);
    expect(await status('POST', `/chaos/experiments/${exp.id}/run`, { as: rita })).toBe(409);

    const copy = await call('POST', `/chaos/experiments/${exp.id}/clone`, { as: rita });
    expect(copy.statusCode).toBe(201);
    expect(copy.json()).toMatchObject({ name: 'Copy of Production latency (checkout)', version: 1, approvedVersion: null });
    expect(await status('DELETE', `/chaos/experiments/${copy.json().id}`, { as: rita })).toBe(204);
    expect(await status('GET', `/chaos/experiments/${copy.json().id}`, { as: rita })).toBe(404);
  });

  it('serves runner routes and leases only to runners with a valid token', async () => {
    const { token } = await ok('POST', '/locations', { as: owner, body: { id: 'chaos-edge', name: 'Chaos edge' } });
    expect(token).toMatch(/^vgr_/);
    const remote = await createRoute(adam, { name: 'Edge cache', locationId: 'chaos-edge', listenPort: await freePort(), upstream: upstreamUrl });
    expect(remote).toMatchObject({ builtin: false, status: null });

    expect(await status('GET', '/chaos/runner/routes')).toBe(401);
    expect(await status('GET', '/chaos/runner/routes', { token: 'vgr_bogus' })).toBe(401);
    const served = await ok('GET', '/chaos/runner/routes', { token });
    expect(served.routes).toEqual([expect.objectContaining({ id: remote.id, protocol: 'http', upstream: upstreamUrl })]);

    expect(await status('POST', '/chaos/lease', { body: { token: 'garbage' } })).toBe(401);
    const lease = await ok('POST', '/chaos/lease', { token, body: { token: 'garbage' } });
    expect(lease).toMatchObject({ ok: false, halt: true });
  });

  it('deletes one pod of three through the Kubernetes API and reports the detection gap', async () => {
    kube = await startFakeKube();
    kube.pods.push(
      ...['web-1', 'web-2', 'web-3'].map((name) => ({ name, namespace: 'shop', labels: { app: 'web' } })),
      { name: 'db-1', namespace: 'shop', labels: { app: 'db' } },
    );
    expect(await status('POST', '/chaos/clusters', { as: adam, body: { name: 'Bad', apiUrl: kube.url, token: kube.token, namespaces: ['kube-system'] } })).toBe(400);
    const clusterRes = await call('POST', '/chaos/clusters', { as: adam, body: { name: 'Staging', apiUrl: kube.url, token: kube.token, namespaces: ['shop'] } });
    expect(clusterRes.statusCode).toBe(201);
    const cluster = clusterRes.json();
    expect(cluster.token).toBeUndefined();
    expect(await ok('POST', `/chaos/clusters/${cluster.id}/test`, { as: adam })).toEqual({ ok: true, version: 'v1.31.0-fake', error: null });
    kube.denied.add('delete pods shop');
    expect(await ok('POST', `/chaos/clusters/${cluster.id}/test`, { as: adam })).toMatchObject({ ok: false, error: expect.stringContaining("token can't delete pods in the namespace shop") });
    kube.denied.clear();

    const target = { id: 'web', name: 'Web pods', selector: { kind: 'kubernetes', clusterId: cluster.id, namespace: 'shop', resource: 'pods', selector: 'app=web' } };
    const preview = await ok('POST', '/chaos/targets/preview', { as: rita, body: { target } });
    expect(preview).toMatchObject({ kind: 'kubernetes', matched: 3, excluded: 2 });

    const never = await createMonitor('Web front door', `${upstreamUrl}/web`);
    await report(never, 'up');
    const exp = await createExperiment(rita, {
      name: 'Kill one web pod',
      definition: {
        targets: [target],
        steps: [{ id: 'kill', kind: 'fault', fault: 'k8s_pod_delete', targetId: 'web', durationSec: 1, params: { maxPods: 1, gracePeriodSec: 0 } }],
        detections: [{ id: 'front', kind: 'monitor', monitorId: never, withinSec: 2 }],
        guardrailIntervalSec: 1,
        observeSec: 0,
        recoverySec: 0,
      },
    });
    const run = await runExperiment(rita, exp.id);
    const done = await finished(run.id);
    expect(done).toMatchObject({ status: 'completed', verdict: 'failed' });
    expect(done.detections[0]).toMatchObject({ status: 'missed' });
    expect(done.findings).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'detection_gap', severity: 'critical' })]));
    expect(kube.deleted).toHaveLength(1);
    expect(kube.deleted[0]).toMatchObject({ namespace: 'shop', gracePeriodSeconds: 0 });
    expect(kube.deleted[0]!.name).toMatch(/^web-/);
    expect(kube.pods.map((p) => p.name)).toContain('db-1');
    expect(done.journal).toEqual([expect.objectContaining({ kind: 'k8s_pods_deleted', status: 'irreversible' })]);
  }, 45_000);

  it('runs a paging fire drill and reports who was unreachable', async () => {
    const service = await pagingService([[{ type: 'user', id: ana.id }, { type: 'user', id: ben.id }]]);
    const drillRes = await call('POST', '/chaos/drills', { as: rita, body: { name: 'Payments on-call', serviceId: service, ackTargetSec: 60 } });
    expect(drillRes.statusCode).toBe(201);
    drillId = drillRes.json().id;

    const before = hooks.length;
    const startRes = await call('POST', `/chaos/drills/${drillId}/run`, { as: rita });
    expect(startRes.statusCode).toBe(201);
    const run = startRes.json();
    expect(run).toMatchObject({ status: 'running', trigger: 'manual' });
    expect(run.alertId).toEqual(expect.any(Number));
    expect(await status('POST', `/chaos/drills/${drillId}/run`, { as: rita })).toBe(409);

    // Ana's webhook lands. Ben only has email, which this workspace cannot send.
    await duePending();
    await dispatchOnce(opsvorn.ctx);
    expect(hooks.slice(before).some((h) => h.alertId === run.alertId)).toBe(true);

    const alert = await ok('POST', `/alerts/${run.alertId}/ack`, { as: ana });
    expect(alert.status).toBe('acknowledged');
    await drillTick(opsvorn.ctx);

    const result = await ok('GET', `/chaos/drill-runs/${run.id}`, { as: vic });
    expect(result).toMatchObject({ status: 'completed', drillName: 'Payments on-call', ackTargetSec: 60 });
    expect(result.report).toMatchObject({ resolution: 'acknowledged', ackedBy: 'Ana' });
    expect(result.report.ttaSec).toEqual(expect.any(Number));
    expect(result.report.ttpSec).toEqual(expect.any(Number));
    const byName = Object.fromEntries(result.report.responders.map((r: Json) => [r.name, r]));
    expect(byName.Ana).toMatchObject({ paged: true, reachable: true, acked: true });
    expect(byName.Ben).toMatchObject({ paged: false, reachable: false, acked: false });
    expect(result.report.readiness).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'critical', kind: 'unreachable', userId: ben.id })]));
    const readiness = await ok('GET', `/chaos/readiness?serviceId=${service}`, { as: rita });
    expect(readiness.issues).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'not_connected', userId: ben.id })]));
    expect(await status('POST', `/chaos/drill-runs/${run.id}/stop`, { as: rita })).toBe(409);
  });

  it('runs a game day item by item and writes the after-action report', async () => {
    const quick = await createExperiment(rita, {
      name: 'Quick latency',
      serviceId: checkoutService,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 1, params: { latencyMs: 10 } }],
        guardrailIntervalSec: 1,
        observeSec: 0,
        recoverySec: 0,
      },
    });
    const created = await call('POST', '/chaos/gamedays', {
      as: rita,
      body: {
        name: 'Checkout game day',
        participants: [ana.id, ben.id],
        items: [
          { kind: 'experiment', refId: quick.id },
          { kind: 'drill', refId: drillId },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const gd = created.json();
    expect(gd).toMatchObject({ status: 'planned', facilitatorName: 'Rita', report: null });
    expect(gd.checklist).toHaveLength(5);
    expect(gd.items.map((i: Json) => i.name)).toEqual(['Quick latency', 'Payments on-call']);
    const [first, second] = gd.items as Json[];
    const drafted = await ok('PATCH', `/chaos/gamedays/${gd.id}/report`, { as: rita, body: { summary: 'Draft' } });
    expect(drafted.report).toMatchObject({ summary: 'Draft', fired: [], missed: [], actionItems: [] });

    expect(await status('POST', `/chaos/gamedays/${gd.id}/run-next`, { as: rita, body: {} })).toBe(409);
    expect((await ok('POST', `/chaos/gamedays/${gd.id}/start`, { as: rita })).status).toBe('running');
    expect(await status('POST', `/chaos/gamedays/${gd.id}/start`, { as: rita })).toBe(409);

    const started = await ok('POST', `/chaos/gamedays/${gd.id}/run-next`, { as: rita, body: {} });
    const item = started.items.find((i: Json) => i.id === first!.id);
    expect(item.runId).toBeTruthy();
    expect(await status('POST', `/chaos/gamedays/${gd.id}/run-next`, { as: rita, body: {} })).toBe(409);

    const done = await finished(item.runId);
    expect(done).toMatchObject({ trigger: 'gameday', gamedayId: gd.id, verdict: 'held' });
    await waitFor(
      async () => (await ok('GET', `/chaos/gamedays/${gd.id}`, { as: vic })).items.find((i: Json) => i.id === first!.id)?.status === 'held',
      5000,
      'the game day to record the result',
    );

    await ok('POST', `/chaos/gamedays/${gd.id}/items/${second!.id}/skip`, { as: rita });
    await ok('POST', `/chaos/gamedays/${gd.id}/notes`, { as: ana, body: { text: 'Latency alert took a while to show up' } });
    const checked = await ok('POST', `/chaos/gamedays/${gd.id}/checklist/${gd.checklist[0].id}`, { as: rita, body: { done: true } });
    expect(checked.checklist[0]).toMatchObject({ done: true, doneBy: 'Rita' });
    expect(checked.timeline.some((n: Json) => n.kind === 'note' && n.userName === 'Ana')).toBe(true);

    const ended = await ok('POST', `/chaos/gamedays/${gd.id}/finish`, { as: rita, body: { outcome: 'completed' } });
    expect(ended.status).toBe('completed');
    expect(ended.report).toMatchObject({ summary: expect.any(String), generatedAt: expect.any(String) });
    expect(ended.items.find((i: Json) => i.id === second!.id).status).toBe('skipped');

    const edited = await ok('PATCH', `/chaos/gamedays/${gd.id}/report`, { as: rita, body: { actionItems: [{ text: 'Page on checkout latency', done: false }] } });
    expect(edited.report.actionItems).toEqual([expect.objectContaining({ text: 'Page on checkout latency', done: false, id: expect.any(String) })]);
    const regenerated = await ok('POST', `/chaos/gamedays/${gd.id}/report`, { as: rita });
    expect(regenerated.report.actionItems.map((a: Json) => a.text)).toContain('Page on checkout latency');

    expect(await status('DELETE', `/chaos/gamedays/${gd.id}`, { as: rita })).toBe(204);
  }, 45_000);

  it('scores services from their runs and drills', async () => {
    const scores = await ok<Json[]>('GET', `/chaos/score?serviceId=${checkoutService}`, { as: vic });
    expect(scores).toHaveLength(1);
    expect(scores[0]).toMatchObject({ serviceId: checkoutService, score: expect.any(Number), grade: expect.any(String) });
    expect(scores[0]!.experiments.held).toBeGreaterThanOrEqual(1);
    expect(scores[0]!.experiments.failed).toBeGreaterThanOrEqual(1);
    expect(scores[0]!.score).toBeLessThan(100);
    const all = await ok<Json[]>('GET', '/chaos/score', { as: vic });
    expect(all.map((s) => s.serviceId)).toContain(checkoutService);
  });

  it('starts scheduled experiments and drills when they are due', async () => {
    const exp = await createExperiment(rita, {
      name: 'Nightly production latency',
      environment: 'production',
      serviceId: checkoutService,
      scheduleCron: '0 3 * * *',
      scheduleEnabled: true,
      definition: {
        targets: [proxyTarget(routeId)],
        steps: [{ id: 'slow', kind: 'fault', fault: 'http_latency', targetId: 'api', durationSec: 5, params: { latencyMs: 100 } }],
      },
    });
    expect(new Date(exp.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    await opsvorn.ctx.db.update(chaosExperiments).set({ nextRunAt: new Date(Date.now() - 60_000) }).where(eq(chaosExperiments.id, exp.id));
    // Production needs an approved version, so the due slot is recorded as a run that did not start.
    expect(await experimentScheduleTick(opsvorn.ctx)).toBe(1);
    expect(await experimentScheduleTick(opsvorn.ctx)).toBe(0);
    const [skipped] = await opsvorn.ctx.db.select().from(chaosRuns).where(eq(chaosRuns.experimentId, exp.id)).orderBy(desc(chaosRuns.createdAt));
    expect(skipped).toMatchObject({ trigger: 'schedule', status: 'halted', verdict: 'inconclusive', haltedBy: 'precheck' });
    const [after] = await opsvorn.ctx.db.select().from(chaosExperiments).where(eq(chaosExperiments.id, exp.id));
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());

    const service = await pagingService([[{ type: 'user', id: ana.id }]]);
    const drill = await ok('POST', '/chaos/drills', { as: rita, body: { name: 'Weekly page test', serviceId: service, scheduleCron: '0 10 * * 1', scheduleEnabled: true } });
    expect(drill.nextRunAt).toBeTruthy();
    await opsvorn.ctx.db.update(chaosDrills).set({ nextRunAt: new Date(Date.now() - 60_000) }).where(eq(chaosDrills.id, drill.id));
    expect(await drillScheduleTick(opsvorn.ctx)).toBe(1);
    const [scheduled] = await opsvorn.ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.drillId, drill.id));
    expect(scheduled).toMatchObject({ status: 'running', trigger: 'schedule' });
    const stopped = await ok('POST', `/chaos/drill-runs/${scheduled!.id}/stop`, { as: rita });
    expect(stopped).toMatchObject({ status: 'cancelled' });
  });
});
