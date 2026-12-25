// App builder API: templates, editing and versions, access, runs, on-call actions, approvals,
// HTTP and Kubernetes connections, launchers, analytics and the run-time guards.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { expireApprovals } from '../src/appbuilder/approvals';
import { capResult } from '../src/appbuilder/execute';
import { assertAllowedHost, confinedUrl, isBlockedAddress } from '../src/appbuilder/providers-net';
import { stopSandbox } from '../src/appbuilder/sandbox';
import { settleApp } from '../src/appbuilder/state';
import { launchMatches } from '../src/appbuilder/store';
import { alertLogs, alerts, appApprovals, auditLog, services, teamMembers, teams } from '../src/db/schema';
import { createAlert } from '../src/engine/alerts';
import { redactValue } from '../src/shared/appbuilder';
import type { ResolvedConnection } from '../src/workflows/connections';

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
let checkout: { id: string };
let payments: { id: string };
let paymentsTeam: { id: string };
let shopApi: Json;
let cluster: Json;
let alertSeq = 0;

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

// ---------------------------------------------------------------- app fixtures

const comp = (id: string, type: string, layout: [number, number, number, number] = [0, 0, 4, 1], props: Json = {}, extra: Json = {}) => ({
  id,
  type,
  layout: { x: layout[0], y: layout[1], w: layout[2], h: layout[3] },
  props,
  ...extra,
});
const query = (id: string, provider: string, inputs: Json = {}, extra: Json = {}) => ({ id, provider, inputs, trigger: 'manual', ...extra });
const definition = (queries: Json[], components: Json[] = [], extra: Json = {}) => ({ version: 1, components, queries, state: [], ...extra });
const picker = comp('picker', 'textInput', [0, 0, 4, 1], { label: 'Alert' });

async function newApp(name: string, def: Json, as: Account = rita, extra: Json = {}): Promise<Json> {
  const res = await call('POST', '/apps', { as, body: { name, definition: def, ...extra } });
  if (res.statusCode !== 201) throw new Error(`POST /apps -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return res.json();
}

const publish = (id: string, as: Account = rita, body: Json = {}) => ok('POST', `/apps/${id}/publish`, { as, body });

async function publishedApp(name: string, def: Json, as: Account = rita, extra: Json = {}): Promise<Json> {
  const app = await newApp(name, def, as, extra);
  expect((await publish(app.id, as)).version).toBe(1);
  return app;
}

const run = (appId: string, name: string, body: Json = {}, as: Account = rita) => ok('POST', `/apps/${appId}/run/${name}`, { as, body });
const runFails = (appId: string, name: string, body: Json = {}, as: Account = rita) => fails('POST', `/apps/${appId}/run/${name}`, { as, body });

async function newAlert(summary: string, service: { id: string } = checkout, severity: 'critical' | 'high' | 'warning' | 'info' = 'high'): Promise<Json> {
  const { alert } = await createAlert(opsvorn.ctx, { serviceId: service.id, summary, source: 'test', dedupKey: `appbuilder-${++alertSeq}`, severity });
  return alert as unknown as Json;
}

async function alertRow(id: number): Promise<Json> {
  const [row] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, id));
  return row as unknown as Json;
}

const audits = (action: string, entityId?: string) =>
  opsvorn.ctx.db
    .select()
    .from(auditLog)
    .where(entityId === undefined ? eq(auditLog.action, action) : and(eq(auditLog.action, action), eq(auditLog.entityId, entityId)));

// ---------------------------------------------------------------- fake HTTP API and Kubernetes API server

const ITEMS = [
  { id: 1, name: 'Widget', price: 5 },
  { id: 2, name: 'Gadget', price: 12 },
];

const PODS = [
  {
    metadata: { name: 'checkout-1', namespace: 'shop', labels: { app: 'checkout' }, creationTimestamp: '2026-01-01T00:00:00Z', ownerReferences: [{ kind: 'ReplicaSet', name: 'checkout-abc' }] },
    spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'shop/checkout:1.2' }] },
    status: { phase: 'Running', podIP: '10.0.0.5', startTime: '2026-01-01T00:00:05Z', containerStatuses: [{ name: 'app', ready: true, restartCount: 3, state: { running: {} } }] },
  },
  {
    metadata: { name: 'checkout-2', namespace: 'shop', labels: { app: 'checkout' } },
    spec: { nodeName: 'node-2', containers: [{ name: 'app', image: 'shop/checkout:1.3' }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 7, state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
  },
];

function fakeServer(): http.Server {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const p = url.pathname;
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      if (p.startsWith('/api/v1/')) {
        if (req.headers.authorization !== 'Bearer k8s-t0ken') return json(401, { kind: 'Status', message: 'Unauthorized' });
        if (req.method === 'GET' && p === '/api/v1/namespaces/shop/pods' && url.searchParams.get('limit') === '200') return json(200, { kind: 'PodList', items: PODS });
        if (req.method === 'DELETE' && p === '/api/v1/namespaces/shop/pods/checkout-1') return json(200, { kind: 'Pod', metadata: { name: 'checkout-1' } });
        const pod = /\/pods\/([^/]+)$/.exec(p)?.[1] ?? '?';
        return json(404, { kind: 'Status', message: `pods "${pod}" not found` });
      }
      if (p === '/api/items') return req.headers.authorization === 'Bearer t0ken' ? json(200, ITEMS) : json(401, { error: 'bad token' });
      if (p === '/api/echo') return json(200, { method: req.method, auth: req.headers.authorization ?? null, body: raw ? JSON.parse(raw) : null });
      if (p === '/api/fail') return json(500, { error: 'database is down' });
      if (p === '/api/huge') return res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(1_200_000));
      if (p === '/api/cookie') return json(200, { ok: true }, { 'set-cookie': 'session=abc; HttpOnly', 'x-trace': 'trace-1' });
      json(404, { error: 'not found' });
    });
  });
}

beforeAll(async () => {
  fake = fakeServer();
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

  const db = opsvorn.ctx.db;
  const svc = await db.insert(services).values([{ name: 'Checkout' }, { name: 'Payments' }]).returning();
  checkout = svc[0]!;
  payments = svc[1]!;
  paymentsTeam = (await db.insert(teams).values({ handle: 'payments', name: 'Payments' }).returning())[0]!;
  await db.insert(teamMembers).values({ teamId: paymentsTeam.id, userId: ana.id });
});

afterAll(async () => {
  if (opsvorn) await settleApp(opsvorn.ctx);
  await opsvorn?.close();
  await stopSandbox();
  fake?.closeAllConnections();
  await new Promise((resolve) => fake?.close(resolve));
});

const TEMPLATE_IDS = ['alert-triage', 'incident-commander', 'maintenance-window', 'oncall-override', 'k8s-pod-restarter', 'feature-flags', 'cost-by-team', 'k8s-drain-node'];
const templateApps = new Map<string, string>();

describe('catalog and templates', () => {
  it('lists providers and components', async () => {
    const providers = await ok<Json[]>('GET', '/apps/providers', { as: viewer });
    expect(providers.map((p) => p.id)).toEqual(expect.arrayContaining(['http.request', 'k8s.pods', 'k8s.delete_pod', 'js.transform', 'opsvorn.alert.ack', 'opsvorn.page', 'telemetry.query', 'opsvorn.workflow.run']));
    expect(providers.find((p) => p.id === 'opsvorn.alert.ack')).toMatchObject({ kind: 'action', minRole: 'responder' });
    expect(providers.find((p) => p.id === 'http.request')).toMatchObject({ kind: 'query', connectionKinds: ['http'] });
    const components = await ok<Json[]>('GET', '/apps/components', { as: viewer });
    expect(components.length).toBeGreaterThanOrEqual(20);
    expect(components.map((c) => c.type)).toEqual(expect.arrayContaining(['table', 'button', 'textInput', 'select', 'form', 'modal', 'tabs', 'timeseries', 'stat']));
  });

  it('creates and publishes every template without lint errors', async () => {
    const list = await ok<Json[]>('GET', '/apps/templates', { as: viewer });
    expect(list.map((t) => t.id)).toEqual(TEMPLATE_IDS);
    for (const t of list) {
      expect(t.components).toBeGreaterThan(0);
      expect(t.queries).toBeGreaterThan(0);
      const res = await call('POST', '/apps', { as: rita, body: { templateId: t.id } });
      expect(res.statusCode, `${t.id}: ${res.body.slice(0, 300)}`).toBe(201);
      const app = res.json<Json>();
      expect(app).toMatchObject({ name: t.name, templateId: t.id, canEdit: true, revision: 1, publishedVersion: null });
      expect(app.lint.filter((i: Json) => i.level === 'error'), t.id).toEqual([]);
      expect((await publish(app.id)).version).toBe(1);
      templateApps.set(t.id, app.id);
    }
    const triage = await ok('GET', '/apps/templates/alert-triage', { as: viewer });
    expect(triage.info).toMatchObject({ id: 'alert-triage', name: 'Alert triage console' });
    expect(triage.definition.settings.launch).toEqual({ alerts: true });
    expect((await fails('GET', '/apps/templates/nope', { as: viewer })).status).toBe(404);
    expect(await fails('POST', '/apps', { as: rita, body: { templateId: 'nope' } })).toMatchObject({ status: 400, message: 'Unknown template "nope"' });
  });

  it('validates definitions', async () => {
    const good = definition([query('hello', 'js.transform', { code: 'return 1;' }, { trigger: 'load' })], [picker]);
    expect((await ok('POST', '/apps/validate', { as: rita, body: { definition: good } })).issues.filter((i: Json) => i.level === 'error')).toEqual([]);
    const bad = definition(
      [query('ack', 'opsvorn.alert.ack', {}, { trigger: 'load' }), query('loop', 'js.transform', { code: 'return data;', data: '{{ loop.data }}' }, { trigger: 'load' }), query('odd', 'nope.provider')],
      [comp('wide', 'text', [8, 0, 6, 1], { value: 'Hi' })],
    );
    const issues = (await ok('POST', '/apps/validate', { as: rita, body: { definition: bad } })).issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: 'error', path: 'queries.ack.trigger', message: 'Actions only run when an event runs them (manual trigger)' }),
        expect.objectContaining({ level: 'error', path: 'queries.loop.inputs', message: 'A query cannot read its own result' }),
        expect.objectContaining({ level: 'error', path: 'queries.odd.provider', message: 'Unknown provider "nope.provider"' }),
        expect.objectContaining({ level: 'error', path: 'components.wide.layout', message: 'The component does not fit in 12 columns' }),
      ]),
    );
    const invalid = (await ok('POST', '/apps/validate', { as: rita, body: { definition: { version: 2 } } })).issues;
    expect(invalid).toEqual([{ level: 'error', path: '', message: expect.stringMatching(/^Invalid app definition: /) }]);
    expect(await fails('POST', '/apps', { as: rita, body: { name: 'Broken', definition: { version: 2 } } })).toMatchObject({ status: 400, message: expect.stringMatching(/^Invalid app definition: /) });
    expect((await fails('POST', '/apps/validate', { as: viewer, body: { definition: good } })).status).toBe(403);
    expect((await fails('POST', '/apps', { as: viewer, body: { name: 'Nope', definition: good } })).status).toBe(403);
  });
});

describe('editing, versions and rollback', () => {
  it('saves drafts, detects conflicts, publishes versions and rolls back', async () => {
    const v1 = definition([query('hello', 'js.transform', { code: "return 'one';" }, { trigger: 'load' })], [picker]);
    const app = await newApp('Release notes', v1, rita, { folder: 'Ops', tags: ['release'] });
    expect(app).toMatchObject({ revision: 1, publishedVersion: null, hasDraftChanges: true, ownerId: rita.id, folder: 'Ops', tags: ['release'], canEdit: true });
    // Members who cannot edit only see an app once it is published; other responders can edit it.
    expect((await ok<Json[]>('GET', '/apps', { as: viewer })).map((a) => a.id)).not.toContain(app.id);
    expect((await ok<Json[]>('GET', '/apps', { as: ben })).find((a) => a.id === app.id)).toMatchObject({ canEdit: true });
    expect((await ok<Json[]>('GET', '/apps?q=release&folder=Ops', { as: rita })).map((a) => a.id)).toEqual([app.id]);

    expect(await publish(app.id, rita, { note: 'first', revision: 1 })).toMatchObject({ version: 1, app: { publishedVersion: 1, hasDraftChanges: false, revision: 1 } });
    expect((await ok<Json[]>('GET', '/apps', { as: viewer })).find((a) => a.id === app.id)).toMatchObject({ canEdit: false, publishedVersion: 1 });
    const seen = await ok('GET', `/apps/${app.id}`, { as: viewer });
    expect(seen).toMatchObject({ canEdit: false, lint: [] });
    expect(seen.draft).toEqual(seen.published);

    const v2 = definition([query('hello', 'js.transform', { code: "return 'two';" }, { trigger: 'load' })], [picker]);
    expect(await ok('PUT', `/apps/${app.id}`, { as: rita, body: { revision: 1, draft: v2 } })).toMatchObject({ revision: 2, hasDraftChanges: true, publishedVersion: 1 });
    const stale = await fails('PUT', `/apps/${app.id}`, { as: admin, body: { revision: 1, name: 'Renamed' } });
    expect(stale).toMatchObject({ status: 409, message: 'Someone else saved this app since you opened it; reload to see their changes' });
    expect(stale.body.current).toMatchObject({ id: app.id, revision: 2 });
    expect(await fails('POST', `/apps/${app.id}/publish`, { as: rita, body: { revision: 1 } })).toMatchObject({ status: 409, message: 'The draft changed since you opened it; reload before publishing' });
    expect((await run(app.id, 'hello', {}, viewer)).data).toBe('one');
    expect((await run(app.id, 'hello', { version: 0 })).data).toBe('two');
    expect((await publish(app.id, rita, { note: 'second', revision: 2 })).version).toBe(2);
    expect((await run(app.id, 'hello', {}, viewer)).data).toBe('two');

    // A draft with errors saves, but cannot be published; users keep the live version.
    const broken = definition([query('hello', 'opsvorn.alert.ack', {}, { trigger: 'load' })], [picker]);
    const saved = await ok('PUT', `/apps/${app.id}`, { as: rita, body: { revision: 2, draft: broken } });
    expect(saved.lint).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'error', path: 'queries.hello.trigger' })]));
    const blocked = await fails('POST', `/apps/${app.id}/publish`, { as: rita, body: {} });
    expect(blocked).toMatchObject({ status: 400, message: 'The app has errors: queries.hello.trigger: Actions only run when an event runs them (manual trigger)' });
    expect(blocked.body.issues.length).toBeGreaterThan(0);
    expect((await run(app.id, 'hello', {}, viewer)).data).toBe('two');

    const versions = await ok<Json[]>('GET', `/apps/${app.id}/versions`, { as: rita });
    expect(versions.map((v) => [v.version, v.note, v.createdByName])).toEqual([
      [2, 'second', 'Rita'],
      [1, 'first', 'Rita'],
    ]);
    expect((await ok('GET', `/apps/${app.id}/versions/1`, { as: rita })).definition.queries[0].inputs.code).toBe("return 'one';");
    expect(await fails('GET', `/apps/${app.id}/versions/9`, { as: rita })).toMatchObject({ status: 404, message: 'Version 9 not found' });
    expect((await fails('GET', `/apps/${app.id}/versions`, { as: viewer })).status).toBe(403);

    const back = await ok('POST', `/apps/${app.id}/rollback`, { as: rita, body: { version: 1, restoreDraft: true } });
    expect(back).toMatchObject({ version: 3, app: { publishedVersion: 3, revision: 4, hasDraftChanges: false } });
    expect((await ok<Json[]>('GET', `/apps/${app.id}/versions`, { as: rita }))[0]).toMatchObject({ version: 3, note: 'Rolled back to version 1' });
    expect((await ok('GET', `/apps/${app.id}`, { as: rita })).draft.queries[0].inputs.code).toBe("return 'one';");
    expect((await run(app.id, 'hello', {}, viewer)).data).toBe('one');
    expect(await fails('POST', `/apps/${app.id}/rollback`, { as: rita, body: { version: 42 } })).toMatchObject({ status: 404, message: 'Version 42 not found' });

    // Rita's two draft saves a moment apart (autosaves) are audited once.
    for (const [action, count] of [
      ['app.create', 1],
      ['app.update', 1],
      ['app.publish', 2],
      ['app.rollback', 1],
    ] as const) {
      expect((await audits(action, app.id)).length, action).toBe(count);
    }
  });
});

describe('duplicate, export, import and delete', () => {
  it('copies apps and scrubs references that do not exist on import', async () => {
    const ghostUser = randomUUID();
    const def = definition(
      [
        query('hello', 'js.transform', { code: "return 'hi';" }, { trigger: 'load' }),
        query('call', 'http.request', { method: 'POST', url: '/hook' }, { connectionId: randomUUID(), approval: { required: true, approverIds: [ana.id, ghostUser], channelIds: [randomUUID()] } }),
      ],
      [picker],
      { settings: { launch: { alerts: true, serviceIds: [checkout.id, randomUUID()] } } },
    );
    const source = await newApp('Exportable', def, rita, { folder: 'Shared', tags: ['io'] });
    expect((await ok<Json[]>('GET', '/apps', { as: viewer })).map((a) => a.id)).not.toContain(source.id);

    const copy = await ok('POST', `/apps/${source.id}/duplicate`, { as: rita, body: {} });
    expect(copy).toMatchObject({ name: 'Exportable (copy)', folder: 'Shared', tags: ['io'], publishedVersion: null, revision: 1, ownerId: rita.id });
    expect(copy.draft.queries.map((q: Json) => q.id)).toEqual(['hello', 'call']);
    expect((await ok('POST', `/apps/${source.id}/duplicate`, { as: rita, body: { name: 'Named copy' } })).name).toBe('Named copy');
    expect((await audits('app.duplicate', copy.id)).length).toBe(1);

    const file = await ok('GET', `/apps/${source.id}/export`, { as: rita });
    expect(file).toMatchObject({ opsvornApp: 1, name: 'Exportable', folder: 'Shared', tags: ['io'], sourceVersion: 0 });
    expect(file.definition.queries[1].approval.approverIds).toEqual([ana.id, ghostUser]);
    expect((await fails('GET', `/apps/${source.id}/export?version=1`, { as: rita })).status).toBe(404);
    expect((await fails('GET', `/apps/${source.id}/export`, { as: viewer })).status).toBe(403);

    const res = await call('POST', '/apps/import', { as: ben, body: { app: file, folder: 'Imported' } });
    expect(res.statusCode, res.body).toBe(201);
    const imported = res.json<Json>();
    expect(imported.warnings).toEqual([
      'Query "call": its connection does not exist here; choose one before running it',
      'Query "call": approvers who are not members here were removed',
      'Query "call": approval channels that do not exist here were removed',
      '"Open in app" services that do not exist here were removed',
    ]);
    expect(imported.app).toMatchObject({ name: 'Exportable', folder: 'Imported', ownerId: ben.id, publishedVersion: null });
    const call2 = imported.app.draft.queries[1];
    expect(call2.connectionId).toBeNull();
    expect(call2.approval).toMatchObject({ approverIds: [ana.id], channelIds: [] });
    expect(imported.app.draft.settings.launch.serviceIds).toEqual([checkout.id]);
    expect((await audits('app.import', imported.app.id)).length).toBe(1);

    expect(await fails('POST', '/apps/import', { as: rita, body: { app: { name: 'x' } } })).toMatchObject({ status: 400, message: expect.stringMatching(/^Invalid app file: opsvornApp: Not an Opsvorn app file/) });
    expect(await fails('POST', '/apps/import', { as: rita, body: { app: { ...file, definition: { version: 7 } } } })).toMatchObject({ status: 400, message: expect.stringMatching(/^Invalid app definition: /) });
    expect((await fails('POST', '/apps/import', { as: viewer, body: { app: file } })).status).toBe(403);

    // Only the owner or an admin hands an app over; any editor may delete it.
    expect(await fails('PUT', `/apps/${source.id}`, { as: ben, body: { revision: 1, ownerId: ben.id } })).toMatchObject({ status: 403, message: 'Only the owner or an admin can hand the app over' });
    expect(await ok('PUT', `/apps/${source.id}`, { as: rita, body: { revision: 1, ownerId: ana.id } })).toMatchObject({ ownerId: ana.id, ownerName: 'Ana', revision: 2 });
    expect(await fails('PUT', `/apps/${source.id}`, { as: ana, body: { revision: 2, ownerId: randomUUID() } })).toMatchObject({ status: 400, message: 'User not found' });
    expect((await fails('DELETE', `/apps/${source.id}`, { as: viewer })).status).toBe(403);
    expect((await call('DELETE', `/apps/${source.id}`, { as: ben })).statusCode).toBe(204);
    expect((await fails('GET', `/apps/${source.id}`, { as: rita })).status).toBe(404);
    expect((await audits('app.delete', source.id)).length).toBe(1);
  });
});

describe('access', () => {
  it('restricts who can use and who can edit an app', async () => {
    const app = await publishedApp('Payments desk', definition([query('who', 'js.transform', { code: 'return currentUser.name;' })], [picker]));
    const access = { use: { role: null, userIds: [], teamIds: [paymentsTeam.id] }, edit: { role: null, userIds: [ben.id], teamIds: [] } };
    expect(await ok('PUT', `/apps/${app.id}/access`, { as: rita, body: access })).toEqual(access);
    expect((await audits('app.access', app.id)).length).toBe(1);

    // Ana uses it through the payments team; Vic is not on the team.
    expect(await ok('GET', `/apps/${app.id}`, { as: ana })).toMatchObject({ canEdit: false, publishedVersion: 1 });
    expect((await run(app.id, 'who', {}, ana)).data).toBe('Ana');
    expect(await fails('GET', `/apps/${app.id}`, { as: viewer })).toMatchObject({ status: 403, message: 'You do not have access to this app' });
    expect(await runFails(app.id, 'who', {}, viewer)).toMatchObject({ status: 403, message: 'You do not have access to this app' });
    expect((await ok<Json[]>('GET', '/apps', { as: viewer })).map((a) => a.id)).not.toContain(app.id);
    expect((await ok<Json[]>('GET', '/apps', { as: ana })).find((a) => a.id === app.id)).toMatchObject({ canEdit: false });
    expect((await ok<Json[]>('GET', `/apps?team=${paymentsTeam.id}`, { as: ana })).map((a) => a.id)).not.toContain(app.id);

    // Ben edits because he is listed; the owner and admins always can; Ana cannot.
    const denied = 'You cannot edit this app (ask its owner to share edit access)';
    expect(await fails('PUT', `/apps/${app.id}`, { as: ana, body: { revision: 1, name: 'Mine' } })).toMatchObject({ status: 403, message: denied });
    expect(await fails('PUT', `/apps/${app.id}/access`, { as: ana, body: access })).toMatchObject({ status: 403, message: denied });
    expect((await ok('GET', `/apps/${app.id}`, { as: ana })).access.edit.userIds).toEqual([]);
    expect((await ok('PUT', `/apps/${app.id}`, { as: ben, body: { revision: 1, description: 'For the payments team' } })).revision).toBe(2);
    expect((await ok('PUT', `/apps/${app.id}`, { as: rita, body: { revision: 2, ownerTeamId: paymentsTeam.id } })).ownerTeamName).toBe('Payments');
    expect((await ok('PUT', `/apps/${app.id}`, { as: admin, body: { revision: 3, tags: ['payments'] } })).revision).toBe(4);
    expect((await ok<Json[]>('GET', `/apps?team=${paymentsTeam.id}`, { as: ana })).map((a) => a.id)).toEqual([app.id]);
    expect((await ok<Json[]>('GET', '/apps?editable=true', { as: ben })).map((a) => a.id)).toContain(app.id);

    // Members of the owning team edit too, so Ana can now that payments owns it.
    expect((await ok<Json[]>('GET', '/apps?editable=true', { as: ana })).map((a) => a.id)).toContain(app.id);
    expect((await ok('PUT', `/apps/${app.id}`, { as: ana, body: { revision: 4, description: 'Ours' } })).canEdit).toBe(true);
    expect((await ok('PUT', `/apps/${app.id}`, { as: rita, body: { revision: 5, ownerTeamId: null } })).ownerTeamId).toBeNull();
    expect(await fails('PUT', `/apps/${app.id}`, { as: ana, body: { revision: 6, name: 'Mine' } })).toMatchObject({ status: 403, message: denied });

    expect((await fails('PUT', `/apps/${app.id}/access`, { as: rita, body: { use: { role: 'boss' } } })).status).toBe(400);
  });
});

describe('runs', () => {
  it('runs the live version for users and the draft for editors', async () => {
    const code = [
      "console.log('rows', data.rows.length, { ok: true });",
      "console.warn('careful');",
      'return { who: data.who, role: data.role, user: currentUser.name, app: app.name, version: app.version, alert: context.alert ? context.alert.summary : null, count: data.rows.length };',
    ].join('\n');
    const echo = query('echo', 'js.transform', { code, data: '{{ { rows: rows, who: currentUser.name, role: currentUser.role } }}' });
    const app = await newApp('Context echo', definition([echo], [picker]));
    expect(await runFails(app.id, 'echo', { scope: { rows: [] } }, viewer)).toMatchObject({ status: 409, message: 'This app has not been published yet' });
    expect((await run(app.id, 'echo', { scope: { rows: [1] } })).data).toMatchObject({ who: 'Rita', version: 0, count: 1 });
    await publish(app.id);

    // The server sets currentUser: a spoofed one in the client state is ignored.
    const alert = await newAlert('Checkout latency high');
    const res = await run(app.id, 'echo', { scope: { rows: [1, 2, 3], currentUser: { name: 'Mallory', role: 'admin' } }, context: { alertId: alert.id } }, viewer);
    expect(res).toMatchObject({ status: 'ok', kind: 'query', data: { who: 'Vic', role: 'viewer', user: 'Vic', app: 'Context echo', version: 1, alert: 'Checkout latency high', count: 3 } });
    expect(res.logs).toEqual(['rows 3 {"ok":true}', 'warn: careful']);

    expect(await runFails(app.id, 'echo', { version: 0, scope: { rows: [] } }, viewer)).toMatchObject({ status: 403, message: 'Only editors can run the draft' });
    expect(await runFails(app.id, 'echo', { version: 5, scope: { rows: [] } }, viewer)).toMatchObject({ status: 409, message: 'The app was republished; reload it to get the new version' });
    expect(await runFails(app.id, 'nope', {}, viewer)).toMatchObject({ status: 404, message: 'Query not found' });
    expect(await runFails(app.id, 'echo', { scope: 'rows' }, viewer)).toMatchObject({ status: 400, message: 'scope must be an object' });
    expect((await runFails(randomUUID(), 'echo', {}, viewer)).status).toBe(404);

    // Errors come back as results (and are recorded) rather than failing the request.
    const failing = await run(app.id, 'echo', { scope: { rows: null } }, viewer);
    expect(failing).toMatchObject({ status: 'error', kind: 'query', error: expect.stringMatching(/^TypeError: Cannot read properties of null/) });
    const broken = definition([echo, query('broken', 'js.transform', { code: 'return 1;', data: '{{ nosuch(1) }}' }), query('ackRef', 'opsvorn.alert.ack', { alertIds: ['abc'] })], [picker]);
    await ok('PUT', `/apps/${app.id}`, { as: rita, body: { revision: 1, draft: broken } });
    expect(await run(app.id, 'broken', { version: 0 })).toMatchObject({ status: 'error', error: expect.stringMatching(/^Could not work out the inputs: Unknown function "nosuch"/) });
    expect(await run(app.id, 'ackRef', { version: 0 })).toMatchObject({ status: 'error', kind: 'action', error: '"abc" is not an alert number' });
    const runs = await ok<Json[]>('GET', `/apps/runs?appId=${app.id}`, { as: rita });
    expect(runs.map((r) => [r.queryName, r.status, r.version, r.userName])).toEqual([
      ['ackRef', 'error', 0, 'Rita'],
      ['broken', 'error', 0, 'Rita'],
      ['echo', 'error', 1, 'Vic'],
    ]);
    expect((await ok<Json[]>(`GET`, `/apps/runs?appId=${app.id}&kind=action`, { as: rita })).map((r) => r.queryName)).toEqual(['ackRef']);
  });

  it('lets telemetry queries ask for wider buckets', async () => {
    const spans = (id: string, extra: Json = {}) => query(id, 'telemetry.query', { source: 'spans', query: 'service:checkout', measure: 'error_rate', range: '1h', ...extra });
    const app = await newApp('Buckets', definition([spans('auto'), spans('wide', { stepSeconds: 120 }), spans('tooFine', { stepSeconds: 1 })]));
    const steps = await Promise.all(['auto', 'wide', 'tooFine'].map(async (name) => (await run(app.id, name)).data.step));
    // Below the automatic size (about 300 points over the range) the request is ignored.
    expect(steps).toEqual([20_000, 120_000, 20_000]);
  });
});

describe('on-call actions', () => {
  const noRows = { alertsTable: { selectedRows: [] } };

  it('acknowledges the alert the app was opened from and records who did it', async () => {
    const appId = templateApps.get('alert-triage')!;
    const alert = await newAlert('Checkout 500s');
    const res = await run(appId, 'ack', { context: { alertId: alert.id }, scope: noRows }, ana);
    expect(res).toMatchObject({ status: 'ok', kind: 'action', data: { changed: 1, alerts: [{ id: alert.id, status: 'acknowledged', changed: true }], failed: [] } });
    expect((await alertRow(alert.id)).status).toBe('acknowledged');
    const [entry] = await audits('ack', String(alert.id));
    expect(entry).toMatchObject({ userId: ana.id, entityType: 'alert', via: 'app', meta: { app: { id: appId, name: 'Alert triage console', version: 1, query: 'ack' } } });
    expect((await audits('app.action.run', appId)).find((a) => a.userId === ana.id)).toMatchObject({ via: 'app', meta: { query: 'ack', status: 'ok', version: 1 } });

    // Acknowledging again changes nothing; selected rows win over the launch context.
    const other = await newAlert('Checkout queue backlog');
    const again = await run(appId, 'ack', { context: { alertId: alert.id }, scope: { alertsTable: { selectedRows: [{ id: alert.id }, { id: other.id }] } } }, ana);
    expect(again.data).toMatchObject({ changed: 1, alerts: [{ id: alert.id, changed: false }, { id: other.id, changed: true }] });
    expect(await run(appId, 'ack', { scope: noRows }, ana)).toMatchObject({ status: 'error', error: 'Choose an alert (the app was not opened from one)' });
    expect(await run(appId, 'ack', { scope: { alertsTable: { selectedRows: [{ id: 999999 }] } } }, ana)).toMatchObject({ status: 'error', error: 'Alert #999999: Alert not found' });

    // Viewers can open the console but not act; the attempt is recorded.
    const message = 'Acknowledge alerts needs the responder role or higher';
    expect(await runFails(appId, 'ack', { context: { alertId: other.id }, scope: noRows }, viewer)).toMatchObject({ status: 403, message });
    const denied = await ok<Json[]>('GET', `/apps/runs?appId=${appId}&status=denied`, { as: rita });
    expect(denied[0]).toMatchObject({ userId: viewer.id, queryName: 'ack', kind: 'action', status: 'denied', error: message });
    const listed = await run(appId, 'alerts', { scope: {} }, viewer);
    expect(listed.status).toBe('ok');
    expect(listed.data.map((a: Json) => a.id)).toEqual(expect.arrayContaining([alert.id, other.id]));
  });

  it('requires typed confirmation before resolving and adds the note', async () => {
    const resolve = query('resolve', 'opsvorn.alert.resolve', { alertIds: ['{{ picker.value }}'], note: '{{ note }}' }, { confirm: { required: true, message: 'Resolve #{{ picker.value }}?', typeToConfirm: "{{ 'resolve #' + picker.value }}" } });
    const app = await publishedApp('Resolver', definition([resolve], [picker]));
    const alert = await newAlert('Payments timeouts', payments);
    const scope = { picker: { value: String(alert.id) }, note: 'Fixed by restarting the pool' };
    expect(await runFails(app.id, 'resolve', { scope }, ben)).toMatchObject({ status: 428, message: 'Confirm this action first' });
    expect(await runFails(app.id, 'resolve', { scope, confirmed: true, confirmText: 'resolve' }, ben)).toMatchObject({ status: 428, message: `Type "resolve #${alert.id}" to confirm` });
    expect((await alertRow(alert.id)).status).toBe('triggered');
    const res = await run(app.id, 'resolve', { scope, confirmed: true, confirmText: ` resolve #${alert.id} ` }, ben);
    expect(res).toMatchObject({ status: 'ok', data: { changed: 1, alerts: [{ id: alert.id, status: 'resolved' }] } });
    expect((await alertRow(alert.id)).status).toBe('resolved');
    const notes = await opsvorn.ctx.db.select().from(alertLogs).where(and(eq(alertLogs.alertId, alert.id), eq(alertLogs.event, 'note')));
    expect(notes).toEqual([expect.objectContaining({ message: 'Fixed by restarting the pool', userId: ben.id, meta: { appId: app.id, appName: 'Resolver' } })]);
    expect((await audits('resolve', String(alert.id)))[0]).toMatchObject({ userId: ben.id, via: 'app' });
  });
});

describe('approvals', () => {
  let appId = '';
  const decide = (id: string, as: Account, decision: 'approve' | 'reject', comment?: string) => ok('POST', `/apps/approvals/${id}/decide`, { as, body: { decision, comment } });
  const decideFails = (id: string, as: Account, decision: 'approve' | 'reject' = 'approve') => fails('POST', `/apps/approvals/${id}/decide`, { as, body: { decision } });
  const request = async (name: string, alertId: number | string, as: Account = rita, extra: Json = {}) => {
    const res = await run(appId, name, { scope: { picker: { value: String(alertId) } }, ...extra }, as);
    expect(res).toMatchObject({ status: 'pending_approval', kind: 'action' });
    return res.approvalId as string;
  };
  const expire = (id: string) => opsvorn.ctx.db.update(appApprovals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(appApprovals.id, id));

  beforeAll(async () => {
    const ack = (id: string, approval: Json) => query(id, 'opsvorn.alert.ack', { alertIds: ['{{ picker.value }}'] }, { approval: { required: true, ...approval } });
    const def = definition([ack('ack', { message: 'Acknowledge #{{ picker.value }}', expiresMinutes: 60 }), ack('named', { approverIds: [ana.id] }), ack('viewerOk', { minRole: 'viewer' })], [picker]);
    appId = (await publishedApp('Approvals', def)).id;
  });

  it('holds an action until someone else approves it, then runs it as the approver', async () => {
    const alert = await newAlert('Needs a second pair of eyes');
    const id = await request('ack', alert.id, rita, { reason: 'Paging storm' });
    expect((await alertRow(alert.id)).status).toBe('triggered');
    const info = await ok('GET', `/apps/approvals/${id}`, { as: rita });
    expect(info).toMatchObject({
      appId,
      appName: 'Approvals',
      version: 1,
      queryName: 'ack',
      provider: 'opsvorn.alert.ack',
      providerLabel: 'Acknowledge alerts',
      requestedBy: { id: rita.id, name: 'Rita' },
      message: `Acknowledge #${alert.id}`,
      reason: 'Paging storm',
      status: 'pending',
      canDecide: false,
      decidedBy: null,
    });
    expect(info.inputs.alertIds.map(String)).toEqual([String(alert.id)]);
    expect(Date.parse(info.expiresAt) - Date.now()).toBeGreaterThan(55 * 60_000);
    expect((await ok<Json[]>(`GET`, `/apps/runs?appId=${appId}`, { as: rita }))[0]).toMatchObject({ status: 'pending_approval', approvalId: id, approvalStatus: 'pending', userId: rita.id });

    expect(await decideFails(id, rita)).toMatchObject({ status: 403, message: 'You cannot approve or reject your own request' });
    expect((await ok<Json[]>('GET', '/apps/approvals?decidable=true', { as: rita })).map((a) => a.id)).not.toContain(id);
    expect((await ok<Json[]>('GET', '/apps/approvals?decidable=true', { as: ana })).map((a) => a.id)).toContain(id);
    expect((await ok('GET', `/apps/approvals/${id}`, { as: viewer })).canDecide).toBe(false);
    expect(await decideFails(id, viewer)).toMatchObject({ status: 403, message: 'You are not an approver for this request' });

    const done = await decide(id, ana, 'approve', 'go ahead');
    expect(done).toMatchObject({ status: 'approved', decidedBy: { id: ana.id, name: 'Ana' }, comment: 'go ahead', result: { changed: 1, alerts: [{ id: alert.id, status: 'acknowledged' }] }, error: null });
    expect(await alertRow(alert.id)).toMatchObject({ status: 'acknowledged', acknowledgedBy: ana.id });
    expect((await audits('ack', String(alert.id)))[0]).toMatchObject({ userId: ana.id, via: 'app', meta: { approvalId: id, requestedBy: 'Rita', app: { id: appId, query: 'ack' } } });
    expect((await audits('app.approval.approve', id))[0]).toMatchObject({ userId: ana.id, entityType: 'app_approval', meta: { query: 'ack', requestedBy: 'Rita', comment: 'go ahead' } });
    const [approvedRun, requestRun] = await ok<Json[]>(`GET`, `/apps/runs?appId=${appId}`, { as: rita });
    expect(approvedRun).toMatchObject({ status: 'ok', approvalId: id, approvalStatus: null, userId: ana.id });
    // The requester's own record follows the request instead of staying "pending approval".
    expect(requestRun).toMatchObject({ status: 'pending_approval', approvalId: id, approvalStatus: 'approved', userId: rita.id });
    expect(await decideFails(id, admin)).toMatchObject({ status: 409, message: 'This request was already approved' });
    expect((await fails('GET', `/apps/approvals/${randomUUID()}`, { as: admin })).status).toBe(404);
  });

  it('limits named approvers, checks the approver can run the action, and lets the requester cancel', async () => {
    const alert = await newAlert('Named approvers only');
    const named = await request('named', alert.id);
    expect(await decideFails(named, ben)).toMatchObject({ status: 403, message: 'You are not an approver for this request' });
    expect((await ok('GET', `/apps/approvals/${named}`, { as: admin })).canDecide).toBe(true);
    expect(await decide(named, ana, 'reject', 'not now')).toMatchObject({ status: 'rejected', decidedBy: { name: 'Ana' }, comment: 'not now', result: null });
    expect((await alertRow(alert.id)).status).toBe('triggered');
    expect((await audits('app.approval.reject', named)).length).toBe(1);

    // A viewer may be an approver, but cannot approve an action viewers cannot run.
    const loose = await request('viewerOk', alert.id);
    expect((await ok('GET', `/apps/approvals/${loose}`, { as: viewer })).canDecide).toBe(true);
    expect(await decideFails(loose, viewer)).toMatchObject({ status: 403, message: 'You cannot approve this request: Acknowledge alerts needs the responder role or higher' });
    expect(await fails('POST', `/apps/approvals/${loose}/cancel`, { as: ben })).toMatchObject({ status: 403, message: 'Only the requester or an admin can cancel this request' });
    expect(await ok('POST', `/apps/approvals/${loose}/cancel`, { as: rita })).toMatchObject({ status: 'cancelled', decidedBy: { id: rita.id } });
    expect(await fails('POST', `/apps/approvals/${loose}/cancel`, { as: rita })).toMatchObject({ status: 409, message: 'This request was already cancelled' });
    expect((await audits('app.approval.cancel', loose)).length).toBe(1);
    expect((await ok<Json[]>(`GET`, `/apps/approvals?status=cancelled&appId=${appId}`, { as: rita })).map((a) => a.id)).toEqual([loose]);
    const requested = await ok<Json[]>(`GET`, `/apps/runs?appId=${appId}&status=pending_approval`, { as: rita });
    expect([named, loose].map((a) => requested.find((r) => r.approvalId === a)?.approvalStatus)).toEqual(['rejected', 'cancelled']);
    expect((await fails('GET', '/apps/approvals?status=bogus', { as: rita })).message).toBe('Unknown approval status');
  });

  it('expires requests nobody decided in time', async () => {
    const alert = await newAlert('Slow approvers');
    const first = await request('ack', alert.id);
    await expire(first);
    expect(await ok('GET', `/apps/approvals/${first}`, { as: ana })).toMatchObject({ status: 'expired', canDecide: false });
    expect((await ok<Json[]>('GET', '/apps/approvals?decidable=true', { as: ana })).map((a) => a.id)).not.toContain(first);
    expect(await decideFails(first, ana)).toMatchObject({ status: 409, message: 'This request expired' });
    expect(await decideFails(first, ana)).toMatchObject({ status: 409, message: 'This request was already expired' });

    const second = await request('ack', alert.id);
    await expire(second);
    expect(await expireApprovals(opsvorn.ctx)).toBeGreaterThanOrEqual(1);
    expect(await decideFails(second, ana)).toMatchObject({ status: 409, message: 'This request was already expired' });
    expect(await fails('POST', `/apps/approvals/${second}/cancel`, { as: rita })).toMatchObject({ status: 409, message: 'This request was already expired' });
    expect((await ok<Json[]>(`GET`, `/apps/approvals?status=expired&appId=${appId}`, { as: rita })).map((a) => a.id)).toEqual([second, first]);
    const requested = await ok<Json[]>(`GET`, `/apps/runs?appId=${appId}&status=pending_approval`, { as: rita });
    expect(requested.filter((r) => r.approvalId === first || r.approvalId === second).map((r) => r.approvalStatus)).toEqual(['expired', 'expired']);
    expect((await alertRow(alert.id)).status).toBe('triggered');
  });

  it('records a failed approved action and lets viewers ask for approval', async () => {
    const failing = await request('ack', 999999);
    expect(await decide(failing, ana, 'approve')).toMatchObject({ status: 'failed', error: 'Alert #999999: Alert not found', result: null });
    expect((await ok<Json[]>(`GET`, `/apps/runs?appId=${appId}&status=error`, { as: rita }))[0]).toMatchObject({ approvalId: failing, userId: ana.id, error: 'Alert #999999: Alert not found' });

    // Viewers cannot acknowledge alerts themselves, but may ask a responder to approve it.
    const alert = await newAlert('Viewer asks for help');
    const asked = await request('ack', alert.id, viewer);
    expect((await ok<Json[]>('GET', '/apps/approvals?status=pending', { as: viewer })).map((a) => a.id)).toContain(asked);
    expect(await decide(asked, ben, 'approve')).toMatchObject({ status: 'approved', requestedBy: { id: viewer.id, name: 'Vic' }, decidedBy: { name: 'Ben' } });
    expect(await alertRow(alert.id)).toMatchObject({ status: 'acknowledged', acknowledgedBy: ben.id });
  });
});

describe('HTTP and Kubernetes connections', () => {
  let appId = '';
  const value = (v: unknown) => ({ scope: { picker: { value: v } } });

  beforeAll(async () => {
    const conn = (body: Json) => ok('POST', '/workflows/connections', { as: admin, body });
    expect((await fails('POST', '/workflows/connections', { as: rita, body: { name: 'Mine', kind: 'http', config: { baseUrl: fakeUrl } } })).status).toBe(403);
    shopApi = await conn({ name: 'Shop API', kind: 'http', config: { baseUrl: `${fakeUrl}/api`, authType: 'bearer' }, secrets: { token: 't0ken' } });
    cluster = await conn({ name: 'Shop cluster', kind: 'kubernetes', config: { apiUrl: fakeUrl, namespace: 'shop' }, secrets: { token: 'k8s-t0ken' } });
    const httpQ = (id: string, inputs: Json, extra: Json = {}) => query(id, 'http.request', inputs, { connectionId: shopApi.id, ...extra });
    const k8sQ = (id: string, provider: string, inputs: Json = {}, extra: Json = {}) => query(id, provider, inputs, { connectionId: cluster.id, ...extra });
    const def = definition(
      [
        httpQ('items', { url: '/items' }, { transform: "console.log('items', data.length); return data.filter((i) => i.price > 10).map((i) => i.name);" }),
        httpQ('echo', { method: 'POST', url: '/echo', body: { password: '{{ picker.value }}', note: 'restock' } }),
        httpQ('probe', { url: '{{ picker.value }}' }),
        httpQ('custom', { url: '/items', headers: '{{ picker.value }}' }),
        httpQ('fail', { url: '/fail' }),
        httpQ('failOk', { url: '/fail', expectStatus: '2xx,500' }),
        httpQ('huge', { url: '/huge' }),
        httpQ('cookie', { url: '/cookie', fullResponse: true }),
        query('noConn', 'http.request', { url: '/items' }),
        httpQ('wrongKind', { url: '/items' }, { connectionId: cluster.id }),
        httpQ('gone', { url: '/items' }, { connectionId: randomUUID() }),
        k8sQ('pods', 'k8s.pods'),
        k8sQ('deletePod', 'k8s.delete_pod', { name: '{{ picker.value }}' }, { confirm: { required: true, typeToConfirm: '{{ picker.value }}' } }),
      ],
      [picker],
    );
    appId = (await publishedApp('Shop tools', def)).id;
  });

  it('lists connections for builders without their secrets', async () => {
    const all = await ok<Json[]>('GET', '/apps/connections', { as: rita });
    expect(all.map((c) => [c.name, c.kind, c.source])).toEqual([
      ['Shop API', 'http', 'workflows'],
      ['Shop cluster', 'kubernetes', 'workflows'],
    ]);
    expect(JSON.stringify(all)).not.toMatch(/t0ken/);
    expect((await ok<Json[]>('GET', '/apps/connections?kind=kubernetes', { as: rita })).map((c) => c.name)).toEqual(['Shop cluster']);
    expect((await fails('GET', '/apps/connections', { as: viewer })).status).toBe(403);
  });

  it('reads through the connection with its credentials and transforms the result', async () => {
    expect(await run(appId, 'items', {}, viewer)).toMatchObject({ status: 'ok', kind: 'query', data: ['Gadget'], logs: ['items 2'] });
    expect(await run(appId, 'failOk')).toMatchObject({ status: 'ok', data: { error: 'database is down' } });
    const failed = await run(appId, 'fail');
    expect(failed).toMatchObject({ status: 'error', error: 'HTTP 500 (expected 2xx): database is down', data: { status: 500, body: { error: 'database is down' }, truncated: false } });
    expect((await run(appId, 'huge')).error).toBe('The response is larger than 1 MB');
    const cookie = await run(appId, 'cookie');
    expect(cookie.data).toMatchObject({ status: 200, body: { ok: true }, truncated: false });
    expect(cookie.data.headers['x-trace']).toBe('trace-1');
    expect(cookie.data.headers['set-cookie']).toBeUndefined();
  });

  it('runs write methods as actions and keeps secrets out of the records', async () => {
    const res = await run(appId, 'echo', value('hunter2'));
    expect(res).toMatchObject({ status: 'ok', kind: 'action', data: { method: 'POST', auth: 'Bearer t0ken', body: { password: 'hunter2', note: 'restock' } } });
    expect(await runFails(appId, 'echo', value('hunter2'), viewer)).toMatchObject({ status: 403, message: 'HTTP request needs the responder role or higher' });
    const runs = await ok<Json[]>('GET', `/apps/runs?appId=${appId}&kind=action`, { as: rita });
    expect(runs.map((r) => [r.queryName, r.status])).toEqual([
      ['echo', 'denied'],
      ['echo', 'ok'],
    ]);
    expect(runs[1]!.inputs.body).toEqual({ password: '••••••', note: 'restock' });
    const exported = await ok('GET', `/apps/${appId}/export`, { as: rita });
    for (const text of [JSON.stringify(runs), JSON.stringify(exported)]) expect(text).not.toMatch(/hunter2|t0ken/);
  });

  it('keeps requests under the connection base URL', async () => {
    const probe = async (url: string) => (await run(appId, 'probe', value(url))).error;
    const base = new URL(fakeUrl);
    expect(await probe('/../admin')).toBe(`Requests of "Shop API" must stay under ${base.origin}/api/`);
    expect(await probe('%2e%2e/admin')).toBe('The path cannot contain encoded dots, slashes or backslashes');
    expect(await probe('..\\admin')).toBe('The path cannot contain encoded dots, slashes or backslashes');
    expect(await probe('/items\u0007')).toBe('The path contains control characters');
    expect(await probe('//evil.example/api')).toBe('Use a path or a full URL');
    expect(await probe('http://evil.example/api/items')).toBe(`Requests of "Shop API" must stay on ${base.origin}`);
    expect(await probe(`http://user:pw@${base.host}/api/items`)).toBe('URLs with credentials are not allowed; put credentials in the connection');
    expect(await run(appId, 'probe', value(`${fakeUrl}/api/items`))).toMatchObject({ status: 'ok', data: ITEMS });

    const header = async (h: Json) => (await run(appId, 'custom', value(h))).error;
    expect(await header({ Host: 'evil.example' })).toBe('The host header cannot be set');
    expect(await header({ 'x-note': 'a\r\nInjected: yes' })).toBe('The x-note header contains a line break');
    expect(await header({ 'bad header': 'x' })).toBe('"bad header" is not a valid header name');
    // App headers cannot replace the connection credentials.
    expect(await run(appId, 'custom', value({ authorization: 'Bearer stolen' }))).toMatchObject({ status: 'ok', data: ITEMS });
  });

  it('explains missing, deleted and mismatched connections and refuses metadata addresses', async () => {
    expect((await run(appId, 'noConn')).error).toBe('Choose a HTTP connection for this query');
    expect((await run(appId, 'wrongKind')).error).toBe('"Shop cluster" is a kubernetes connection; this query needs http');
    expect((await run(appId, 'gone')).error).toBe('The connection no longer exists');

    const metadata = await ok('POST', '/workflows/connections', { as: admin, body: { name: 'Metadata', kind: 'http', config: { baseUrl: 'http://169.254.169.254/latest', authType: 'none' } } });
    const app = await newApp('Metadata probe', definition([query('meta', 'http.request', { url: '/meta-data/iam' }, { connectionId: metadata.id })]));
    expect((await run(app.id, 'meta')).error).toBe('Requests to 169.254.169.254 are not allowed (cloud metadata and link-local addresses are blocked)');
  });

  it('lists and deletes Kubernetes pods', async () => {
    const pods = await run(appId, 'pods', {}, viewer);
    expect(pods.data).toEqual([
      {
        name: 'checkout-1',
        namespace: 'shop',
        status: 'Running',
        phase: 'Running',
        ready: '1/1',
        restarts: 3,
        node: 'node-1',
        ip: '10.0.0.5',
        owner: 'ReplicaSet/checkout-abc',
        images: ['shop/checkout:1.2'],
        labels: { app: 'checkout' },
        createdAt: '2026-01-01T00:00:00Z',
        startedAt: '2026-01-01T00:00:05Z',
      },
      expect.objectContaining({ name: 'checkout-2', status: 'CrashLoopBackOff', ready: '0/1', restarts: 7, ip: null, owner: null }),
    ]);

    const del = (name: string, as: Account = rita) => run(appId, 'deletePod', { ...value(name), confirmed: true, confirmText: name }, as);
    expect(await runFails(appId, 'deletePod', { ...value('checkout-1'), confirmed: true, confirmText: 'checkout-1' }, viewer)).toMatchObject({ status: 403, message: 'Delete pod needs the responder role or higher' });
    expect(await runFails(appId, 'deletePod', { ...value('checkout-1'), confirmed: true, confirmText: 'checkout-2' })).toMatchObject({ status: 428, message: 'Type "checkout-1" to confirm' });
    expect(await del('checkout-1')).toMatchObject({ status: 'ok', data: { name: 'checkout-1', namespace: 'shop', deleted: true } });
    expect(await del('missing')).toMatchObject({ status: 'error', error: 'Kubernetes returned HTTP 404 (pod shop/missing not found): pods "missing" not found', data: { status: 404 } });
    expect((await del('Bad_Name')).error).toBe('"Bad_Name" is not a valid pod name');
  });
});

describe('launchers, runs, analytics and favorites', () => {
  it('offers published apps on matching alerts and incidents', async () => {
    const triageId = templateApps.get('alert-triage')!;
    const commanderId = templateApps.get('incident-commander')!;
    const launch = { alerts: true, incidents: true, serviceIds: [payments.id], severities: ['critical', 'SEV-1'] };
    const launcher = await publishedApp('Payments launcher', definition([query('hello', 'js.transform', { code: 'return 1;' })], [picker], { settings: { launch } }));
    const names = async (q: string, as: Account = viewer) => (await ok<Json[]>('GET', `/apps/launchers?${q}`, { as })).map((l) => l.name as string);

    const checkoutHigh = await newAlert('Checkout latency is high');
    const forAlert = await ok<Json[]>('GET', `/apps/launchers?alertId=${checkoutHigh.id}`, { as: viewer });
    expect(forAlert.find((l) => l.id === triageId)).toEqual({
      id: triageId,
      name: 'Alert triage console',
      icon: expect.any(String),
      description: expect.any(String),
      url: `/app-builder/apps/${triageId}?alertId=${checkoutHigh.id}`,
    });
    expect(forAlert.map((l) => l.id)).not.toContain(commanderId);
    expect(forAlert.map((l) => l.id)).not.toContain(launcher.id);

    const paymentsCritical = await newAlert('Card payments are failing', payments, 'critical');
    expect(await names(`alertId=${paymentsCritical.id}`)).toEqual(expect.arrayContaining(['Alert triage console', 'Payments launcher']));

    // The page loads what expressions see as `context` from the server, never from the URL alone.
    const opened = await ok('GET', `/apps/${triageId}/context?alertId=${paymentsCritical.id}&service=payments&region=eu&bad%20key=x`, { as: viewer });
    expect(opened.context).toMatchObject({ alert: { id: paymentsCritical.id, summary: 'Card payments are failing' }, incident: null, service: { id: payments.id } });
    expect(opened.context.params).toEqual({ region: 'eu' });
    expect(opened.currentUser).toMatchObject({ id: viewer.id, role: 'viewer', teamIds: [] });
    expect((await ok('GET', `/apps/${triageId}/context?alertId=999999`, { as: viewer })).context.alert).toBeNull();
    expect(await names(`alertId=${(await newAlert('Payments are slow', payments, 'high')).id}`)).not.toContain('Payments launcher');
    expect(await names(`alertId=${(await newAlert('Checkout is down', checkout, 'critical')).id}`)).not.toContain('Payments launcher');

    const incident = await ok('POST', '/incidents', { as: rita, body: { title: 'Payments outage', severity: 'SEV-1', serviceIds: [payments.id] } });
    const forIncident = await ok<Json[]>('GET', `/apps/launchers?incidentId=${incident.key}`, { as: viewer });
    expect(forIncident.map((l) => l.name)).toEqual(expect.arrayContaining(['Incident commander panel', 'Payments launcher']));
    expect(forIncident.map((l) => l.name)).not.toContain('Alert triage console');
    expect(forIncident.find((l) => l.id === commanderId)?.url).toBe(`/app-builder/apps/${commanderId}?incidentId=${incident.id}`);

    // Launchers follow the access rules of the app.
    const teamOnly = { use: { role: null, userIds: [], teamIds: [paymentsTeam.id] }, edit: { role: null, userIds: [], teamIds: [] } };
    await ok('PUT', `/apps/${launcher.id}/access`, { as: rita, body: teamOnly });
    expect(await names(`alertId=${paymentsCritical.id}`)).not.toContain('Payments launcher');
    expect(await names(`alertId=${paymentsCritical.id}`, ana)).toContain('Payments launcher');
    expect((await fails('GET', `/apps/${launcher.id}/context`, { as: viewer })).status).toBe(403);

    expect(await fails('GET', '/apps/launchers', { as: viewer })).toMatchObject({ status: 400, message: 'Pass alertId or incidentId' });
    expect((await fails('GET', '/apps/launchers?alertId=abc', { as: viewer })).status).toBe(400);
    expect(await fails('GET', '/apps/launchers?alertId=999999', { as: viewer })).toMatchObject({ status: 404, message: 'Alert not found' });
    expect(await fails('GET', '/apps/launchers?incidentId=INC-999999', { as: viewer })).toMatchObject({ status: 404, message: 'Incident not found' });

    const target = (kind: 'alert' | 'incident', severity: string | null, serviceIds: string[] = []) => ({ kind, serviceIds, severity });
    expect(launchMatches(null, target('alert', 'high'))).toBe(false);
    expect(launchMatches({ alerts: true }, target('incident', 'SEV-1'))).toBe(false);
    expect(launchMatches({ incidents: true, severities: ['SEV-1'] }, target('incident', null))).toBe(false);
    expect(launchMatches({ alerts: true, serviceIds: ['a'] }, target('alert', 'high', ['b', 'a']))).toBe(true);
  });

  it('lists runs by visibility and filters them', async () => {
    const app = await publishedApp(
      'Run log',
      definition([query('boom', 'js.transform', { code: "throw new Error('nope');" }), query('ack', 'opsvorn.alert.ack', { alertIds: ['{{ picker.value }}'] })], [picker]),
    );
    expect(await run(app.id, 'boom', {}, viewer)).toMatchObject({ status: 'error', error: 'Error: nope (line 1)', kind: 'query' });
    expect(await runFails(app.id, 'ack', {}, viewer)).toMatchObject({ status: 403, message: 'Acknowledge alerts needs the responder role or higher' });
    expect(await run(app.id, 'boom')).toMatchObject({ status: 'error', error: 'Error: nope (line 1)' });

    const mine = await ok<Json[]>('GET', '/apps/runs', { as: viewer });
    expect(mine.slice(0, 2)).toEqual([
      expect.objectContaining({ appId: app.id, appName: 'Run log', queryName: 'ack', provider: 'opsvorn.alert.ack', kind: 'action', status: 'denied', userId: viewer.id, userName: 'Vic', version: 1 }),
      expect.objectContaining({ queryName: 'boom', provider: 'js.transform', kind: 'query', status: 'error', error: 'Error: nope (line 1)', userId: viewer.id }),
    ]);
    expect(mine.every((r) => r.userId === viewer.id)).toBe(true);
    // Editors of an app see everyone's runs of it.
    expect((await ok<Json[]>('GET', `/apps/runs?appId=${app.id}`, { as: ben })).map((r) => r.userId)).toEqual([rita.id, viewer.id, viewer.id]);

    const all = await ok<Json[]>('GET', '/apps/runs?limit=500', { as: admin });
    const ids = all.map((r) => r.id as number);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect([rita.id, viewer.id].every((id) => all.some((r) => r.userId === id))).toBe(true);
    const denied = await ok<Json[]>('GET', '/apps/runs?status=denied&kind=action', { as: admin });
    expect(denied.length).toBeGreaterThan(0);
    expect(denied.every((r) => r.status === 'denied' && r.kind === 'action')).toBe(true);
    expect((await ok<Json[]>('GET', '/apps/runs?limit=2', { as: admin })).map((r) => r.id)).toEqual(ids.slice(0, 2));
    expect((await ok<Json[]>('GET', `/apps/runs?limit=2&before=${ids[1]}`, { as: admin })).map((r) => r.id)).toEqual(ids.slice(2, 4));
    expect(await fails('GET', '/apps/runs?appId=nope', { as: admin })).toMatchObject({ status: 400, message: 'Invalid app id' });
  });

  it('counts views and runs for the editors of an app', async () => {
    const app = await publishedApp('Usage probe', definition([query('hello', 'js.transform', { code: "return 'hi';" }), query('boom', 'js.transform', { code: "throw new Error('nope');" })], [picker]));
    await run(app.id, 'hello');
    await run(app.id, 'hello');
    await run(app.id, 'hello', {}, viewer);
    await run(app.id, 'boom', {}, viewer);
    expect((await call('POST', `/apps/${app.id}/views`, { as: viewer })).statusCode).toBe(204);
    expect((await call('POST', `/apps/${app.id}/views`, { as: rita })).statusCode).toBe(204);

    const today = new Date().toISOString().slice(0, 10);
    const stats = await ok('GET', `/apps/analytics?appId=${app.id}&days=7`, { as: rita });
    expect(stats.totals).toEqual({ views: 2, queryRuns: 4, queryErrors: 1, actionRuns: 0, actionErrors: 0, users: 2 });
    expect(stats.days).toHaveLength(7);
    expect(stats.days[6]).toMatchObject({ day: today, views: 2, queryRuns: 4 });
    expect(stats.apps).toEqual([expect.objectContaining({ appId: app.id, name: 'Usage probe', views: 2, queryRuns: 4, lastUsed: today })]);
    expect(stats.users.map((u: Json) => `${u.name}:${u.views}:${u.runs}`).sort()).toEqual(['Rita:1:2', 'Vic:1:2']);

    expect(await fails('GET', `/apps/analytics?appId=${app.id}`, { as: viewer })).toMatchObject({ status: 403, message: 'Only editors of this app can see its analytics' });
    expect((await ok('GET', '/apps/analytics', { as: viewer })).totals).toEqual({ views: 0, queryRuns: 0, queryErrors: 0, actionRuns: 0, actionErrors: 0, users: 0 });
    expect((await ok('GET', '/apps/analytics', { as: admin })).apps.map((a: Json) => a.appId)).toContain(app.id);
    expect(await fails('GET', '/apps/analytics?appId=nope', { as: admin })).toMatchObject({ status: 400, message: 'Invalid app id' });
  });

  it('keeps favorites per member', async () => {
    const app = await publishedApp('Favorite tools', definition([query('hello', 'js.transform', { code: 'return 1;' })], [picker]));
    expect((await call('PUT', `/apps/${app.id}/favorite`, { as: viewer })).statusCode).toBe(204);
    expect((await ok<Json[]>('GET', '/apps?favorites=true', { as: viewer })).map((a) => a.id)).toEqual([app.id]);
    expect((await ok<Json[]>('GET', '/apps', { as: viewer })).find((a) => a.id === app.id)).toMatchObject({ favorite: true, canEdit: false });
    expect((await ok<Json[]>('GET', '/apps?favorites=true', { as: rita })).map((a) => a.id)).not.toContain(app.id);
    expect((await call('DELETE', `/apps/${app.id}/favorite`, { as: viewer })).statusCode).toBe(204);
    expect(await ok('GET', '/apps?favorites=true', { as: viewer })).toEqual([]);
    expect(await ok('GET', '/apps?editable=true', { as: viewer })).toEqual([]);
    expect((await fails('PUT', `/apps/${randomUUID()}/favorite`, { as: viewer })).status).toBe(404);
  });
});

describe('run-time guards', () => {
  it('caps results', () => {
    expect(capResult(undefined)).toEqual({ data: null, truncated: false, bytes: 4 });
    expect(capResult({ a: 1 })).toEqual({ data: { a: 1 }, truncated: false, bytes: 7 });
    expect(capResult(['aaaa', 'bbbb', 'cccc'], 16)).toEqual({ data: ['aaaa', 'bbbb'], truncated: true, bytes: 15 });
    expect(() => capResult({ text: 'x'.repeat(100) }, 50)).toThrow(/^The result is larger than .+ MB; filter it in the query or return fewer fields$/);
    const cyclic: Json = {};
    cyclic.self = cyclic;
    expect(() => capResult(cyclic)).toThrow(/^The result is not JSON: /);
  });

  it('blocks metadata and link-local addresses', async () => {
    for (const addr of ['169.254.169.254', '169.254.0.1', '100.100.100.200', '0.0.0.0', 'fe80::1', 'fd00:ec2::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '[::ffff:a9fe:a9fe]', '64:ff9b::a9fe:a9fe', '::a9fe:a9fe']) {
      expect(isBlockedAddress(addr), addr).toBe(true);
    }
    for (const addr of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '::1', '2001:db8::1', '::ffff:127.0.0.1', 'localhost']) {
      expect(isBlockedAddress(addr), addr).toBe(false);
    }
    const refused = (host: string) => `Requests to ${host} are not allowed (cloud metadata and link-local addresses are blocked)`;
    await expect(assertAllowedHost(new URL('http://metadata.google.internal/computeMetadata/v1'))).rejects.toThrow(refused('metadata.google.internal'));
    await expect(assertAllowedHost(new URL('http://METADATA.google.internal./x'))).rejects.toThrow(refused('metadata.google.internal'));
    await expect(assertAllowedHost(new URL('http://2852039166/latest'))).rejects.toThrow(refused('169.254.169.254'));
    await expect(assertAllowedHost(new URL('http://[::ffff:169.254.169.254]/'))).rejects.toThrow(refused('::ffff:a9fe:a9fe'));
    await expect(assertAllowedHost(new URL('http://127.0.0.1:9/'))).resolves.toBeUndefined();
    await expect(assertAllowedHost(new URL('http://localhost:9/'))).resolves.toBeUndefined();
  });

  it('redacts secrets in recorded inputs', () => {
    expect(
      redactValue({ user: 'rita', password: 'hunter2', apiKey: 'k1', 'x-api-key': 'k2', headers: { Authorization: 'Bearer t', cookie: 'a=b' }, token: '', secret: null, list: [{ client_secret: 's' }], count: 3 }),
    ).toEqual({ user: 'rita', password: '••••••', apiKey: '••••••', 'x-api-key': '••••••', headers: { Authorization: '••••••', cookie: '••••••' }, token: '', secret: null, list: [{ client_secret: '••••••' }], count: 3 });
    expect(redactValue({ pin: '1234', note: 'x' }, new Set(['pin']))).toEqual({ pin: '••••••', note: 'x' });
    expect(Object.keys(redactValue(JSON.parse('{"__proto__": {"admin": true}, "constructor": {"x": 1}, "a": 1}')) as Json)).toEqual(['a']);
    expect(({} as Json).admin).toBeUndefined();
    let deep: unknown = 'leaf';
    for (let i = 0; i < 20; i++) deep = { d: deep };
    let out = redactValue(deep) as Json;
    for (let i = 0; i < 13; i++) out = out.d;
    expect(out).toBe('[…]');
    expect((redactValue(new Array(250).fill(1)) as unknown[]).length).toBe(200);
    const long = redactValue('x'.repeat(5000)) as string;
    expect(long).toHaveLength(4001);
    expect(long.endsWith('…')).toBe(true);
  });

  it('keeps HTTP requests under the connection base URL', () => {
    const conn = (baseUrl: string): ResolvedConnection => ({ id: 'c1', name: 'Shop', kind: 'http', config: { baseUrl }, secrets: {} });
    const shop = conn('https://shop.example/api/v2?tenant=acme');
    const url = (raw: string) => confinedUrl(shop, raw).toString();
    const error = (raw: string, c = shop) => {
      try {
        confinedUrl(c, raw);
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(url('/items?limit=5#top')).toBe('https://shop.example/api/v2/items?limit=5&tenant=acme');
    expect(url('items')).toBe('https://shop.example/api/v2/items?tenant=acme');
    expect(url('https://shop.example/api/v2/orders/7')).toBe('https://shop.example/api/v2/orders/7');
    expect(error('../admin')).toBe('Requests of "Shop" must stay under https://shop.example/api/v2/');
    expect(error('https://shop.example/api/v20')).toBe('Requests of "Shop" must stay under https://shop.example/api/v2/');
    expect(error('/%2E%2E/admin')).toBe('The path cannot contain encoded dots, slashes or backslashes');
    expect(error('/a\u0000b')).toBe('The path contains control characters');
    expect(error('//evil.example/x')).toBe('Use a path or a full URL');
    expect(error('https://u:p@shop.example/api/v2/x')).toBe('URLs with credentials are not allowed; put credentials in the connection');
    expect(error('http://shop.example/api/v2/x')).toBe('Requests of "Shop" must stay on https://shop.example');
    expect(error('javascript:alert(1)')).toBe('Requests of "Shop" must stay on https://shop.example');
    expect(error('/x', conn(''))).toBe('The connection "Shop" has no base URL; apps can only call connections with one');
    expect(error('/x', conn('ftp://files.example/'))).toBe('Only http and https connections are supported');
  });
});
