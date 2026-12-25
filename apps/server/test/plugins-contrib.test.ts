// Plugin contributions in Opsvorn's real seams, end to end with the example plugins from the bundled
// sample registry: a check type as a monitor (validation, results, metrics, paging), a notifier as a
// channel type, data sources, workflow actions (with ctx.run), a pack, the network rules (permissions,
// private addresses, credentials), timeouts, crashes and restarts, disabling and uninstalling.
// Every target is a fake server on 127.0.0.1.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { asc, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { runCheck } from '../src/checks/index';
import { metricSeries, monitors, notifications } from '../src/db/schema';
import { dispatchOnce } from '../src/engine/dispatcher';
import { ingestResult } from '../src/engine/ingest';
import type { InstallResult, PluginDetail, PluginReview, PluginSummary } from '../src/plugins/manager';
import { writePackage } from '../src/plugins/package';
import { ACTION_MAP } from '../src/shared/workflows';
import { workflowsIdle } from '../src/workflows/runtime';

type Json = Record<string, any>;
type Outcome = { status: string; message: string; latencyMs: number; details?: Json };

const JSON_CHECK = 'opsvorn.json-field-check';
const MATRIX = 'opsvorn.matrix-notifier';
const MATRIX_TYPE = `plugin:${MATRIX}:matrix`;
const CSV = 'opsvorn.csv-over-http';
const WEBHOOK = 'opsvorn.signed-webhook';
const RELEASES = 'opsvorn.release-notes';
const PACK = 'opsvorn.job-queue-pack';
const PROBE = 'acme.probe';
const savedEnv = { dev: process.env.OPSVORN_PLUGINS_DEV_DIR, killed: process.env.OPSVORN_PLUGINS_DISABLED };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let opsvorn: Opsvorn;
let owner: string;
let fake: http.Server;
let fakeUrl = '';
let fakeHost = '';
let healthy = true;
let csvHits = 0;
const matrixHits: Array<{ method: string; path: string; auth: string; body: Json }> = [];
const hookHits: Array<{ headers: http.IncomingHttpHeaders; raw: string }> = [];
// Shared by the tests below, which run in order.
let matrixChannel = '';
let ordersMonitor = '';

const CSV_TEXT = `${[
  'time,service,"latency, ms",errors,note',
  '2026-01-01T00:00:00Z,api,120,0,"said ""hi"""',
  '2026-01-01T00:01:00Z,api,130.5,2,"multi, field"',
  '2026-01-01T00:02:00Z,web,99,1,"line one\nline two"',
].join('\r\n')}\r\n`;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T = Json>(method: Method, url: string, body?: unknown): Promise<T> {
  const res = await call(method, url, owner, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 600)}`);
  return (res.body ? res.json() : null) as T;
}

/** The error message of a request that must fail with `status`. */
async function fails(method: Method, url: string, status: number, body?: unknown): Promise<string> {
  const res = await call(method, url, owner, body);
  expect(res.statusCode, res.body.slice(0, 400)).toBe(status);
  return (res.json() as { error: string }).error;
}

/** Installs the latest version of an example from the sample registry, approving what it asks for. */
async function installSample(pluginId: string): Promise<InstallResult> {
  const review = await ok<PluginReview>('POST', '/plugins/review', { registry: 'sample', pluginId });
  expect(review.blockers).toEqual([]);
  return ok<InstallResult>('POST', '/plugins/install', { token: review.token, permissions: review.requested, ...(review.needsTrust ? { trustKey: true } : {}) });
}

const detailOf = (id: string) => ok<PluginDetail>('GET', `/plugins/${id}`);
const summaryOf = async (id: string) => (await ok<{ plugins: PluginSummary[] }>('GET', '/plugins')).plugins.find((p) => p.id === id);
const logsOf = async (id: string, level = 'debug') => (await ok<{ logs: Array<{ level: string; message: string }> }>('GET', `/plugins/${id}/logs?level=${level}`)).logs;
const testCheck = (pluginId: string, item: string, config: Json = {}) => ok<Outcome>('POST', `/plugins/${pluginId}/checks/${item}/test`, { config });
const testChannel = (id: string) => ok<{ ok: boolean; error?: string }>('POST', `/channels/${id}/test`);
const firstLine = (hit: { body: Json }) => String(hit.body.body).split('\n')[0];

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const manual = (steps: Json[]) => ({ trigger: { type: 'manual', inputs: [] }, steps });

async function createWorkflow(name: string, steps: Json[]): Promise<{ id: string; name: string }> {
  return (await ok<{ workflow: { id: string; name: string } }>('POST', '/workflows', { name, definition: manual(steps) })).workflow;
}

/** Starts a manual run and waits until it is final. */
async function runWorkflow(id: string): Promise<Json> {
  const { id: runId } = await ok<{ id: string }>('POST', `/workflows/${id}/run`, {});
  const until = Date.now() + 15_000;
  for (;;) {
    await workflowsIdle(opsvorn.ctx);
    const run = await ok('GET', `/workflows/runs/${runId}`);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    if (Date.now() > until) throw new Error(`run ${runId} is still ${run.status}`);
    await sleep(25);
  }
}

const stepOf = (run: Json, path: string) => run.steps.find((s: Json) => s.path === path);

const probeManifest = {
  id: PROBE,
  name: 'Probe',
  version: '1.0.0',
  description: 'Misbehaves on purpose',
  permissions: { network: ['api.example.com'] },
  contributes: {
    checks: [
      { id: 'ok', name: 'OK', timeoutMs: 1000 },
      { id: 'hang', name: 'Hang', timeoutMs: 1000 },
      { id: 'spin', name: 'Spin', timeoutMs: 1000 },
      { id: 'fetch', name: 'Fetch', timeoutMs: 5000, config: { properties: { url: { type: 'string', title: 'URL' } }, required: ['url'] } },
    ],
  },
};

const probeCode = `
module.exports = {
  checks: {
    ok: () => ({ status: 'up', message: 'fine' }),
    hang: () => new Promise(() => {}),
    spin: () => { for (;;) {} },
    async fetch(config, ctx) {
      const res = await ctx.http.fetch(config.url);
      return { status: res.ok ? 'up' : 'down', message: 'HTTP ' + res.status };
    },
  },
};`;

beforeAll(async () => {
  delete process.env.OPSVORN_PLUGINS_DEV_DIR;
  delete process.env.OPSVORN_PLUGINS_DISABLED;
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0]!;
      const send = (status: number, body: unknown, type = 'application/json') =>
        res.writeHead(status, { 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));
      if (req.method === 'GET' && path === '/health') return send(200, { status: healthy ? 'ok' : 'degraded', queue: { depth: healthy ? 3 : 250 } });
      if (req.method === 'GET' && path === '/report.csv') {
        csvHits++;
        return send(200, CSV_TEXT, 'text/csv');
      }
      if (path.startsWith('/_matrix/client/v3/rooms/')) {
        matrixHits.push({ method: req.method ?? '', path, auth: String(req.headers.authorization ?? ''), body: raw ? (JSON.parse(raw) as Json) : {} });
        if (req.headers.authorization !== 'Bearer matrix-token') return send(401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' });
        return send(200, { event_id: `$event-${matrixHits.length}` });
      }
      if (req.method === 'POST' && path === '/hook') {
        hookHits.push({ headers: req.headers, raw });
        return send(200, { received: true });
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  fakeHost = `127.0.0.1:${(fake.address() as AddressInfo).port}`;
  fakeUrl = `http://${fakeHost}`;
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
  await new Promise<void>((resolve) => (fake ? fake.close(() => resolve()) : resolve()));
  for (const [key, value] of [
    ['OPSVORN_PLUGINS_DEV_DIR', savedEnv.dev],
    ['OPSVORN_PLUGINS_DISABLED', savedEnv.killed],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('plugin contributions', () => {
  it('keeps plugins away from private addresses unless an admin allows them', async () => {
    const installed = await installSample(JSON_CHECK);
    expect(installed.plugin).toMatchObject({ id: JSON_CHECK, version: '1.1.0', enabled: true });
    const health = { url: `${fakeUrl}/health`, path: 'status', expected: 'ok' };

    expect(await testCheck(JSON_CHECK, 'json-field', health)).toMatchObject({
      status: 'down',
      message: 'Plugin error: 127.0.0.1 is a private address; plugins may only reach public hosts',
    });
    await ok('PUT', '/plugins/config', { privateHosts: ['127.0.0.1'], allowUnsigned: true });
    expect(await testCheck(JSON_CHECK, 'json-field', health)).toMatchObject({ status: 'up', message: 'status is "ok"' });
    // Only the listed host: the metadata address stays out of reach, and so do inline credentials.
    expect((await testCheck(JSON_CHECK, 'json-field', { ...health, url: 'http://169.254.169.254/latest/meta-data' })).message).toBe(
      'Plugin error: 169.254.169.254 is a private address; plugins may only reach public hosts',
    );
    expect((await testCheck(JSON_CHECK, 'json-field', { ...health, url: `http://user:pw@${fakeHost}/health` })).message).toBe(
      'Plugin error: URLs may not contain credentials; send an Authorization header instead',
    );
    expect((await testCheck(JSON_CHECK, 'json-field', { url: `${fakeUrl}/health` })).message).toBe('Invalid check settings: Field path is required');
  });

  it('turns a plugin notifier into a channel type that posts to a Matrix room', async () => {
    const installed = await installSample(MATRIX);
    expect(installed.plugin).toMatchObject({ status: 'needs-config', statusText: 'Set the secret MATRIX_TOKEN' });
    const providers = await ok<Array<{ type: string; label: string; category: string; fields: Array<{ key: string; required?: boolean }> }>>('GET', '/providers');
    const info = providers.find((p) => p.type === MATRIX_TYPE);
    expect(info).toMatchObject({ label: 'Matrix', category: 'Chat' });
    expect(info!.fields.map((f) => f.key)).toEqual(['homeserver', 'roomId', 'msgtype']);
    expect((await detailOf(MATRIX)).notifiers).toEqual([expect.objectContaining({ id: 'matrix', name: 'Matrix', type: MATRIX_TYPE })]);

    expect(await fails('POST', '/channels', 400, { name: 'Ops room', type: MATRIX_TYPE, config: { homeserver: fakeUrl } })).toBe('Room ID is required');
    const channel = await ok<{ id: string; type: string }>('POST', '/channels', { name: 'Ops room', type: MATRIX_TYPE, config: { homeserver: fakeUrl, roomId: '!ops:opsvorn.test' } });
    matrixChannel = channel.id;
    expect(await testChannel(channel.id)).toEqual({ ok: false, error: expect.stringMatching(/Set the MATRIX_TOKEN secret on the plugin page first/) });
    expect(matrixHits).toEqual([]);

    expect((await ok<PluginDetail>('PUT', `/plugins/${MATRIX}/secrets/MATRIX_TOKEN`, { value: 'matrix-token' })).status).not.toBe('needs-config');
    expect(await testChannel(channel.id)).toEqual({ ok: true });
    const sent = matrixHits.at(-1)!;
    expect(sent).toMatchObject({ method: 'PUT', auth: 'Bearer matrix-token', body: { msgtype: 'm.notice', format: 'org.matrix.custom.html' } });
    expect(sent.path).toMatch(/^\/_matrix\/client\/v3\/rooms\/!ops%3Aopsvorn\.test\/send\/m\.room\.message\/opsvorn-\d+-[0-9a-f]{8}$/);
    expect(firstLine(sent)).toBe('🔵 [Opsvorn] Test notification');
    expect(sent.body.formatted_body).toContain('<strong>[Opsvorn] Test notification</strong>');

    await ok('PUT', `/plugins/${MATRIX}/secrets/MATRIX_TOKEN`, { value: 'wrong-token' });
    expect(await testChannel(channel.id)).toEqual({ ok: false, error: expect.stringMatching(/Matrix answered HTTP 401: Invalid access token/) });
    await ok('PUT', `/plugins/${MATRIX}/secrets/MATRIX_TOKEN`, { value: 'matrix-token' });

    // The schema's pattern is enforced when the plugin is called.
    const alias = await ok<{ id: string }>('POST', '/channels', { name: 'Alias room', type: MATRIX_TYPE, config: { homeserver: fakeUrl, roomId: '#ops:opsvorn.test' } });
    expect(await testChannel(alias.id)).toEqual({ ok: false, error: expect.stringMatching(/Room ID must match/) });
    await ok('DELETE', `/channels/${alias.id}`);
  });

  it('runs a plugin check type as a monitor and pages through the plugin channel', async () => {
    const base = { type: 'plugin', name: 'Orders API', failureThreshold: 1 };
    const config = { pluginId: JSON_CHECK, checkType: 'json-field', url: `${fakeUrl}/health`, path: 'status', expected: 'ok' };
    expect(await fails('POST', '/monitors', 400, { ...base, config: { ...config, pluginId: 'acme.nope' } })).toMatch(/Plugin acme\.nope is not installed or is disabled/);
    expect(await fails('POST', '/monitors', 400, { ...base, config: { ...config, checkType: 'nope' } })).toMatch(/Plugin opsvorn\.json-field-check has no check type "nope"/);
    const { path: _path, ...withoutPath } = config;
    expect(await fails('POST', '/monitors', 400, { ...base, config: withoutPath })).toMatch(/Field path is required/);

    const monitor = await ok<{ id: string; config: Json; channelIds: string[] }>('POST', '/monitors', { ...base, config, channelIds: [matrixChannel] });
    ordersMonitor = monitor.id;
    expect(monitor.config).toMatchObject({ ...config, method: 'GET', operator: 'equals', writeMetric: true });
    expect(monitor.channelIds).toEqual([matrixChannel]);

    const tick = async () => {
      const [row] = await opsvorn.ctx.db.select().from(monitors).where(eq(monitors.id, monitor.id));
      const outcome = await runCheck('plugin', row!.config, { timeoutMs: 10_000 });
      await ingestResult(opsvorn.ctx, { monitorId: monitor.id, locationId: 'local', outcome });
      return outcome;
    };
    const statusOf = async () => (await opsvorn.ctx.db.select().from(monitors).where(eq(monitors.id, monitor.id)))[0]!.status;

    expect(await tick()).toMatchObject({ status: 'up', message: 'status is "ok"' });
    expect(await statusOf()).toBe('up');
    healthy = false;
    expect(await tick()).toMatchObject({ status: 'down', message: 'Expected status to equal "ok", got "degraded"' });
    expect(await statusOf()).toBe('down');

    let before = matrixHits.length;
    await dispatchOnce(opsvorn.ctx);
    expect(matrixHits.slice(before).map(firstLine)).toEqual(['🔴 [Opsvorn] Orders API is DOWN']);
    expect(matrixHits.at(-1)!.body.body).toContain('Expected status to equal "ok", got "degraded"');

    healthy = true;
    expect(await tick()).toMatchObject({ status: 'up' });
    before = matrixHits.length;
    await dispatchOnce(opsvorn.ctx);
    expect(matrixHits.slice(before).map(firstLine)).toEqual(['✅ [Opsvorn] Orders API is back UP']);
    const sent = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.monitorId, monitor.id)).orderBy(asc(notifications.createdAt));
    expect(sent.map((n) => [n.channelId, (n.payload as Json).state, n.status, n.error])).toEqual([
      [matrixChannel, 'down', 'sent', null],
      [matrixChannel, 'up', 'sent', null],
    ]);

    // Numeric values become the metric json_field.value, tagged with the plugin that wrote it.
    expect(await testCheck(JSON_CHECK, 'json-field', { url: `${fakeUrl}/health`, path: 'queue.depth', operator: 'less-than', expected: '100' })).toMatchObject({
      status: 'up',
      message: 'queue.depth is 3',
    });
    const series = await opsvorn.ctx.db.select().from(metricSeries).where(eq(metricSeries.name, 'json_field.value'));
    expect(series.map((s) => s.tags)).toEqual([{ path: 'queue.depth', plugin: JSON_CHECK, url: fakeHost }]);

    expect(await ok<Outcome>('POST', '/monitors/test', { type: 'plugin', config })).toMatchObject({ status: 'up', message: 'status is "ok"' });
    expect((await detailOf(JSON_CHECK)).usedBy).toEqual({ monitors: [{ id: monitor.id, name: 'Orders API' }], channels: [] });
    expect((await detailOf(MATRIX)).usedBy).toEqual({ monitors: [], channels: [{ id: matrixChannel, name: 'Ops room' }] });
    const usage = (await summaryOf(JSON_CHECK))!.usage24h;
    expect(usage.calls).toBeGreaterThanOrEqual(8);
    expect(usage.errors).toBeGreaterThanOrEqual(1);
  });

  it('queries a plugin data source as a table or as series', async () => {
    await installSample(CSV);
    const query = async (body: Json) => (await ok<{ result: Json; tookMs: number }>('POST', `/plugins/${CSV}/datasources/csv/query`, body)).result;
    const url = `${fakeUrl}/report.csv`;
    const [t0, t1, t2] = ['2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z', '2026-01-01T00:02:00Z'].map((t) => Date.parse(t));

    const table = await query({ query: { url } });
    expect(table.kind).toBe('table');
    expect(table.columns).toEqual([
      { name: 'time', type: 'time' },
      { name: 'service', type: 'string' },
      { name: 'latency, ms', type: 'number' },
      { name: 'errors', type: 'number' },
      { name: 'note', type: 'string' },
    ]);
    expect(table.rows).toEqual([
      ['2026-01-01T00:00:00Z', 'api', 120, 0, 'said "hi"'],
      ['2026-01-01T00:01:00Z', 'api', 130.5, 2, 'multi, field'],
      ['2026-01-01T00:02:00Z', 'web', 99, 1, 'line one\nline two'],
    ]);

    const range = { from: '2026-01-01T00:00:30Z', to: '2026-01-01T00:02:00Z' };
    const series = await query({ query: { url, timeColumn: 'time' }, ...range });
    expect(series).toMatchObject({ kind: 'series' });
    expect(series.series).toEqual([
      { name: 'latency, ms', tags: {}, points: [[t1, 130.5], [t2, 99]] },
      { name: 'errors', tags: {}, points: [[t1, 2], [t2, 1]] },
    ]);
    const errors = await query({ query: { url, timeColumn: 'time', valueColumns: ['errors'], limitToRange: false }, ...range });
    expect(errors.series).toEqual([{ name: 'errors', tags: {}, points: [[t0, 0], [t1, 2], [t2, 1]] }]);

    expect(await fails('POST', `/plugins/${CSV}/datasources/csv/query`, 422, { query: { url, timeColumn: 'when' } })).toBe(
      'Plugin error: There is no column "when" (columns: time, service, latency, ms, errors, note)',
    );
    expect(await fails('POST', `/plugins/${CSV}/datasources/csv/query`, 400, { query: { url, delimiter: 'space' } })).toMatch(/Delimiter/);
    // The download is cached in the plugin's storage.
    expect(csvHits).toBe(1);
  });

  it('runs plugin actions as workflow steps that see the run', async () => {
    const installed = await installSample(WEBHOOK);
    expect(installed.plugin).toMatchObject({ status: 'needs-config', statusText: 'Set the secret WEBHOOK_SECRET' });
    const input = { url: `${fakeUrl}/hook`, event: 'deploy.finished', payload: '{"service":"checkout"}' };
    expect(await fails('POST', `/plugins/${WEBHOOK}/actions/send/run`, 422, { input })).toBe('Plugin error: Set the WEBHOOK_SECRET secret on the plugin page first');
    await ok('PUT', `/plugins/${WEBHOOK}/secrets/WEBHOOK_SECRET`, { value: 'hook-secret' });
    expect(ACTION_MAP[`plugin.${WEBHOOK}.send`]).toMatchObject({ type: `plugin.${WEBHOOK}.send` });

    const wf = await createWorkflow('Announce deploys', [{ id: 'notify', kind: 'action', action: `plugin.${WEBHOOK}.send`, inputs: input }]);
    const run = await runWorkflow(wf.id);
    expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
    expect(hookHits).toHaveLength(1);
    const hit = hookHits[0]!;
    const timestamp = String(hit.headers['x-opsvorn-timestamp']);
    const signature = `sha256=${crypto.createHmac('sha256', 'hook-secret').update(`${timestamp}.${hit.raw}`).digest('hex')}`;
    expect(hit.headers).toMatchObject({ 'content-type': 'application/json', 'x-opsvorn-signature': signature, 'x-opsvorn-event': 'deploy.finished' });
    const body = JSON.parse(hit.raw) as Json;
    expect(body).toMatchObject({
      event: 'deploy.finished',
      deliveryId: hit.headers['x-opsvorn-delivery'],
      payload: { service: 'checkout' },
      run: { id: run.id, workflowId: wf.id, workflowName: 'Announce deploys', step: 'notify', attempt: 1, triggerKind: 'manual' },
    });
    expect(stepOf(run, 'notify')).toMatchObject({ status: 'succeeded', output: { status: 200, deliveryId: body.deliveryId, signature } });
  });

  it('records releases through actions and lists them through a data source', async () => {
    await installSample(RELEASES);
    const publish = (input: Json) => ok<{ output: { id: string; publishedAt: string }; tookMs: number }>('POST', `/plugins/${RELEASES}/actions/publish/run`, { input });
    const first = await publish({ service: 'checkout', version: 'v1.0.0', notes: 'First cut' });
    expect(first.output.id).toMatch(/^[0-9a-f]{12}$/);
    await sleep(5);
    const wf = await createWorkflow('Ship checkout', [{ id: 'record', kind: 'action', action: `plugin.${RELEASES}.publish`, inputs: { service: 'checkout', version: 'v1.1.0' } }]);
    expect((await runWorkflow(wf.id)).status).toBe('succeeded');
    await sleep(5);
    await publish({ service: 'search', version: 'v9.0.0' });

    const query = async (q: Json) => (await ok<{ result: Json }>('POST', `/plugins/${RELEASES}/datasources/releases/query`, { query: q })).result;
    const checkout = await query({ service: 'checkout' });
    expect(checkout.columns).toEqual([
      { name: 'time', type: 'time' },
      { name: 'service', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'notes', type: 'string' },
      { name: 'author', type: 'string' },
      { name: 'url', type: 'string' },
      { name: 'source', type: 'string' },
    ]);
    // Newest first; the author is the workflow only when a workflow published the release.
    expect(checkout.rows.map((r: unknown[]) => r.slice(1))).toEqual([
      ['checkout', 'v1.1.0', '', 'workflow Ship checkout', '', 'opsvorn'],
      ['checkout', 'v1.0.0', 'First cut', '', '', 'opsvorn'],
    ]);
    expect(checkout.rows[1][0]).toBe(Date.parse(first.output.publishedAt));
    expect((await query({})).rows.map((r: unknown[]) => r[2])).toEqual(['v9.0.0', 'v1.1.0', 'v1.0.0']);
    expect((await query({ limit: 1 })).rows).toHaveLength(1);
  });

  it('adds the packs a plugin ships to the catalog while it is installed', async () => {
    const installed = await installSample(PACK);
    expect(installed.plugin).toMatchObject({ status: 'ready', permissions: [] });
    const packIds = async () => (await ok<{ packs: Array<{ id: string }> }>('GET', '/packs')).packs.map((p) => p.id);
    expect(await packIds()).toContain('job-queue');
    expect((await detailOf(PACK)).packs).toEqual(['job-queue']);
    await ok('DELETE', `/plugins/${PACK}`);
    expect(await packIds()).not.toContain('job-queue');
  });

  it('enforces network permissions, timeouts and crash recovery for an unsigned upload', async () => {
    const buf = writePackage(
      new Map([
        ['opsvorn-plugin.json', Buffer.from(JSON.stringify(probeManifest))],
        ['index.js', Buffer.from(probeCode)],
      ]),
    );
    const uploaded = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/plugins/review', payload: buf, headers: { 'content-type': 'application/octet-stream', cookie: owner } });
    expect(uploaded.statusCode, uploaded.body.slice(0, 400)).toBe(200);
    const review = uploaded.json() as PluginReview;
    expect(review).toMatchObject({ canInstall: true, signature: { status: 'unsigned' }, requested: { network: ['api.example.com'] } });
    const installed = await ok<InstallResult>('POST', '/plugins/install', { token: review.token, permissions: review.requested });
    expect(installed).toMatchObject({ loadError: null, plugin: { id: PROBE, enabled: true } });

    expect(await testCheck(PROBE, 'ok')).toMatchObject({ status: 'up', message: 'fine' });
    expect((await testCheck(PROBE, 'fetch', { url: `${fakeUrl}/health` })).message).toBe(
      `Plugin error: Plugin ${PROBE} may not connect to ${fakeHost}: the host is not in its network permission`,
    );
    expect((await testCheck(PROBE, 'fetch', { url: 'file:///etc/passwd' })).message).toMatch(/^Plugin error: Only http and https URLs are allowed \(got file:\)/);

    // A call that only waits is abandoned when it times out; the sandbox keeps running.
    expect(await testCheck(PROBE, 'hang')).toMatchObject({ status: 'down', message: 'Timed out: The plugin check "hang" did not finish within 1000 ms' });
    await sleep(1200);
    expect((await detailOf(PROBE)).sandbox).toMatchObject({ crashes: 0 });
    expect(await testCheck(PROBE, 'ok')).toMatchObject({ status: 'up', message: 'fine' });

    // A busy loop does not answer the probe after the timeout: the worker is terminated.
    expect(await testCheck(PROBE, 'spin')).toMatchObject({ status: 'down', message: 'Timed out: The plugin check "spin" did not finish within 1000 ms' });
    const crashed = await waitFor('the crash', async () => {
      const d = await detailOf(PROBE);
      return d.sandbox && d.sandbox.crashes >= 1 && d.lastError?.includes('stopped responding') ? d : null;
    });
    // The crash is recorded even though the "hang" timeout was stored moments before.
    expect(crashed.sandbox).toMatchObject({ crashes: 1, lastError: expect.stringMatching(/stopped responding/) });
    expect((await logsOf(PROBE, 'error')).map((l) => l.message).join('\n')).toMatch(/stopped responding/);

    const restarted = await ok<PluginSummary>('POST', `/plugins/${PROBE}/restart`);
    expect(restarted).toMatchObject({ id: PROBE, lastError: null });
    expect((await detailOf(PROBE)).sandbox).toMatchObject({ crashes: 0 });
    expect(await testCheck(PROBE, 'ok')).toMatchObject({ status: 'up', message: 'fine' });
  });

  it('removes contributions when a plugin is disabled or uninstalled', async () => {
    await ok('PATCH', `/plugins/${MATRIX}`, { enabled: false });
    expect((await ok<Array<{ type: string }>>('GET', '/providers')).map((p) => p.type)).not.toContain(MATRIX_TYPE);
    expect(await testChannel(matrixChannel)).toEqual({ ok: false, error: `Unknown provider type "${MATRIX_TYPE}"` });
    await ok('PATCH', `/plugins/${MATRIX}`, { enabled: true });
    expect(await testChannel(matrixChannel)).toEqual({ ok: true });

    expect(await fails('DELETE', `/plugins/${JSON_CHECK}`, 409)).toMatch(/used by monitor “Orders API”/);
    await ok('DELETE', `/plugins/${JSON_CHECK}?force=1`);
    const [row] = await opsvorn.ctx.db.select().from(monitors).where(eq(monitors.id, ordersMonitor));
    expect(await runCheck('plugin', row!.config, { timeoutMs: 5000 })).toMatchObject({ status: 'down', message: `Plugin ${JSON_CHECK} is not installed or is disabled` });

    expect(await fails('DELETE', `/plugins/${MATRIX}`, 409)).toMatch(/used by channel “Ops room”/);
    await ok('DELETE', `/plugins/${WEBHOOK}`);
    expect(ACTION_MAP[`plugin.${WEBHOOK}.send`]).toBeUndefined();
    expect(ACTION_MAP[`plugin.${RELEASES}.publish`]).toBeDefined();
    expect((await ok<{ plugins: PluginSummary[] }>('GET', '/plugins')).plugins.map((p) => p.id).sort()).toEqual([PROBE, CSV, MATRIX, RELEASES].sort());
  });
});
