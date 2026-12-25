import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, incidentTasks, incidentUpdates, incidents, monitors, notifications, services } from '../src/db/schema';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { backfillIncidents } from '../src/engine/incidents';
import { durationStats, ruleMatches, tagMatches, transitionStatus, type IncidentRule, type Lifecycle } from '../src/shared/incidents';

type Json = Record<string, any>;
interface Account {
  id: string;
  email: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let rita: Account;
let viewer: Account;
let ana: Account;
let ben: Account;
let policy: Json;
let alertService: string;
let hookServer: http.Server;
let hookUrl: string;
const hooks: Json[] = [];

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const idle = () => incidentWorkIdle(opsvorn.ctx);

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
    headers: opts.as ? { cookie: opts.as.cookie } : {},
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function fails(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; message: string }> {
  const res = await call(method, url, opts);
  return { status: res.statusCode, message: String(res.json<Json>().message ?? res.json<Json>().error ?? '') };
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { body: { email, password } });
  return { id: user.id, email, cookie: cookieOf(res) };
}

const declare = (body: Json, as: Account = rita) => ok('POST', '/incidents', { as, body });
const timeline = (id: string, query = '', as: Account = rita) => ok<Json[]>('GET', `/incidents/${id}/timeline${query}`, { as });
const patch = (id: string, body: Json, as: Account = rita) => ok('PATCH', `/incidents/${id}`, { as, body });
const ofType = (entries: Json[], type: string) => entries.filter((e) => e.type === type);

async function openAlert(summary: string, severity = 'high'): Promise<Json> {
  return ok('POST', '/alerts', { as: rita, body: { serviceId: alertService, summary, dedupKey: summary, severity } });
}

async function newPolicy(name: string, userId: string): Promise<Json> {
  return ok('POST', '/escalation-policies', {
    as: owner,
    body: { name, repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: userId }] }] },
  });
}

async function newService(name: string): Promise<string> {
  return (await ok('POST', '/services', { as: owner, body: { name } })).id;
}

async function pagedUsers(alertId: number): Promise<string[]> {
  const rows = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alertId));
  return rows.flatMap((n) => (n.userId ? [n.userId] : []));
}

beforeAll(async () => {
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        hooks.push(JSON.parse(body));
      } catch {
        hooks.push({ raw: body });
      }
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  rita = await addUser('Rita', 'responder');
  viewer = await addUser('Vic', 'viewer');
  ana = await addUser('Ana', 'responder');
  ben = await addUser('Ben', 'responder');
  policy = await newPolicy('Checkout on-call', ana.id);
  alertService = (await ok('POST', '/services', { as: owner, body: { name: 'Checkout', escalationPolicyId: policy.id } })).id;
});

afterAll(async () => {
  await idle();
  await opsvorn?.close();
  hookServer?.closeAllConnections();
  await new Promise((resolve) => hookServer?.close(resolve));
});

describe('declaring and running an incident', () => {
  it('numbers incidents sequentially and records who declared them', async () => {
    const first = await declare({ title: 'Checkout errors', severity: 'SEV-2' });
    const second = await declare({ title: 'Search is slow' });
    expect(second.number).toBe(first.number + 1);
    expect(first.key).toBe(`INC-${first.number}`);
    expect(first).toMatchObject({
      title: 'Checkout errors',
      severity: 'SEV-2',
      state: 'active',
      status: 'investigating',
      private: false,
      commander: { id: rita.id },
      declaredBy: { id: rita.id },
      acknowledgedAt: null,
      resolvedAt: null,
    });
    expect(second.severity).toBe('unknown');
    // Nothing linked: detected when declared.
    expect(first.detectedAt).toBe(first.declaredAt);

    expect((await ok('GET', `/incidents/${first.key}`, { as: viewer })).id).toBe(first.id);
    expect((await ok('GET', `/incidents/${first.number}`, { as: viewer })).id).toBe(first.id);
    expect((await fails('GET', '/incidents/INC-999999', { as: viewer })).status).toBe(404);

    const entries = await timeline(first.id);
    expect(entries.map((e) => e.type)).toEqual(['declared']);
    expect(entries[0]).toMatchObject({ system: true, author: { id: rita.id } });
    expect(entries[0]!.body).toContain('Rita declared the incident');
  });

  it('moves between states and stamps the lifecycle timestamps', async () => {
    const inc = await declare({ title: 'Payments latency', severity: 'SEV-3' });

    const stable = await patch(inc.id, { state: 'stable' });
    expect(stable).toMatchObject({ state: 'stable', status: 'investigating', resolvedAt: null });
    expect(stable.stabilizedAt).toBeTruthy();

    const resolved = await patch(inc.id, { state: 'resolved' });
    expect(resolved).toMatchObject({ state: 'resolved', status: 'resolved', stabilizedAt: stable.stabilizedAt });
    expect(resolved.resolvedAt).toBeTruthy();

    const reopened = await patch(inc.id, { state: 'active' });
    expect(reopened).toMatchObject({ state: 'active', status: 'investigating', resolvedAt: null, stabilizedAt: null });

    const changes = ofType(await timeline(inc.id), 'state');
    expect(changes.map((e) => [e.meta.from, e.meta.to])).toEqual([
      ['active', 'stable'],
      ['stable', 'resolved'],
      ['resolved', 'active'],
    ]);
    expect(changes[0]!.body).toBe('Rita changed the state from Active to Stable');
  });

  it('lets status updates drive the state', async () => {
    const inc = await declare({ title: 'Login failures' });
    const monitoring = await ok('POST', `/incidents/${inc.id}/updates`, { as: rita, body: { status: 'monitoring', message: 'Fix deployed' } });
    expect(monitoring).toMatchObject({ state: 'stable', status: 'monitoring' });
    const resolved = await ok('POST', `/incidents/${inc.id}/updates`, { as: rita, body: { status: 'resolved', message: 'All good' } });
    expect(resolved).toMatchObject({ state: 'resolved', status: 'resolved' });
    expect(resolved.resolvedAt).toBeTruthy();
    const reopened = await ok('POST', `/incidents/${inc.id}/updates`, { as: rita, body: { status: 'investigating', message: 'It is back' } });
    expect(reopened).toMatchObject({ state: 'active', status: 'investigating', resolvedAt: null });
    expect(reopened.updates.map((u: Json) => u.message)).toEqual(['It is back', 'All good', 'Fix deployed']);
    expect(ofType(await timeline(inc.id), 'status_update')).toHaveLength(3);
  });

  it('prefills the title, severity, services and detection time from an alert', async () => {
    const alert = await openAlert('Checkout 5xx rate above 5%', 'critical');
    const firedAt = ago(10 * MIN);
    await opsvorn.ctx.db.update(alerts).set({ createdAt: firedAt }).where(eq(alerts.id, alert.id));

    const inc = await declare({ fromAlertId: alert.id });
    expect(inc).toMatchObject({
      title: 'Checkout 5xx rate above 5%',
      severity: 'SEV-2',
      serviceIds: [alertService],
      alertId: alert.id,
      detectedAt: firedAt.toISOString(),
      alertCount: 1,
    });
    expect(inc.alerts).toMatchObject([{ id: alert.id, status: 'triggered', serviceName: 'Checkout' }]);
    const entries = await timeline(inc.id);
    expect(entries[0]).toMatchObject({ type: 'alert', at: firedAt.toISOString(), meta: { alertId: alert.id, event: 'triggered' } });
    expect(entries.find((e) => e.type === 'declared')!.body).toContain(`from alert #${alert.id}`);

    const found = await ok<Json[]>('GET', `/incidents?alertId=${alert.id}`, { as: viewer });
    expect(found.map((i) => i.id)).toEqual([inc.id]);
  });

  it('prefills from a monitor that is down', async () => {
    const serviceId = await newService('Storefront');
    const monitor = await ok('POST', '/monitors', {
      as: owner,
      body: { type: 'heartbeat', name: 'Storefront heartbeat', intervalSeconds: 3600, config: { graceSeconds: 60 }, serviceId },
    });
    const downSince = ago(5 * MIN);
    await opsvorn.ctx.db.update(monitors).set({ status: 'down', statusChangedAt: downSince }).where(eq(monitors.id, monitor.id));

    const inc = await declare({ fromMonitorId: monitor.id, severity: 'SEV-1' });
    expect(inc).toMatchObject({ title: 'Storefront heartbeat is down', severity: 'SEV-1', serviceIds: [serviceId], detectedAt: downSince.toISOString() });
    expect(inc.monitors).toMatchObject([{ id: monitor.id, status: 'down' }]);
    expect(ofType(await timeline(inc.id), 'monitor')[0]).toMatchObject({ body: 'Monitor "Storefront heartbeat" is down' });
    expect((await ok<Json[]>('GET', `/incidents?monitorId=${monitor.id}`, { as: viewer })).map((i) => i.id)).toEqual([inc.id]);
  });

  it('rejects incomplete or inconsistent declarations', async () => {
    expect(await fails('POST', '/incidents', { as: rita, body: {} })).toEqual({ status: 400, message: 'Give the incident a title' });
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'x', severity: 'SEV-9' } })).status).toBe(400);
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'x', detectedAt: new Date(Date.now() + 3_600_000).toISOString() } })).status).toBe(400);
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'x', roles: { wizard: ana.id } } })).message).toContain('Unknown incident role');
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'x', fromAlertId: 999_999 } })).message).toBe('Alert not found');
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'x', tags: ['Not A Tag'] } })).status).toBe(400);
    expect((await fails('POST', '/incidents', { as: viewer, body: { title: 'x' } })).status).toBe(403);
  });

  it('records field changes on the timeline', async () => {
    const serviceId = await newService('Inventory');
    const inc = await declare({ title: 'Inventory sync stuck', severity: 'SEV-4' });
    const next = await patch(inc.id, {
      severity: 'SEV-2',
      serviceIds: [serviceId],
      tags: ['Team:Inventory', 'env:prod'],
      commanderId: ana.id,
      roles: { communications_lead: ben.id },
      summary: 'Orders are not syncing.',
      customerImpact: true,
      impactScope: 'EU customers',
    });
    expect(next).toMatchObject({
      severity: 'SEV-2',
      serviceIds: [serviceId],
      tags: ['team:inventory', 'env:prod'],
      commander: { id: ana.id },
      roles: { communications_lead: { id: ben.id } },
      customerImpact: true,
      impactScope: 'EU customers',
    });
    expect(next.impactStartedAt).toBe(next.detectedAt);
    const bodies = (await timeline(inc.id)).map((e) => e.body);
    expect(bodies).toEqual(
      expect.arrayContaining([
        'Rita raised the severity from SEV-4 to SEV-2',
        'Rita set the services to Inventory',
        'Rita updated the tags (+team:inventory, +env:prod)',
        'Rita made Ana the incident commander',
        'Rita assigned Ben as Communications lead',
        'Rita marked the incident as customer-impacting',
      ]),
    );
    // No-op updates add nothing.
    const before = (await timeline(inc.id)).length;
    await patch(inc.id, { severity: 'SEV-2', tags: ['env:prod', 'team:inventory'] });
    expect(await timeline(inc.id)).toHaveLength(before);

    const resolved = await patch(inc.id, { state: 'resolved' });
    expect(resolved.impactEndedAt).toBe(resolved.resolvedAt);
  });
});

describe('status pages (original incident API)', () => {
  it('publishes incidents and their updates on the public page', async () => {
    const page = await ok('POST', '/status-pages', { as: admin, body: { slug: 'acme', title: 'Acme Status', components: [{ name: 'Checkout' }] } });
    const componentId = page.components[0].id;
    const inc = await declare({ statusPageId: page.id, title: 'Elevated checkout latency', impact: 'major', message: 'We are investigating.', componentIds: [componentId] });
    expect(inc).toMatchObject({ status: 'investigating', impact: 'major', statusPageId: page.id, componentIds: [componentId] });
    expect(inc.updates).toMatchObject([{ status: 'investigating', message: 'We are investigating.' }]);
    expect(inc.statusPage).toMatchObject({ id: page.id, slug: 'acme' });

    let pub = await ok('GET', '/public/status-pages/acme');
    expect(pub.activeIncidents.map((i: Json) => i.title)).toEqual(['Elevated checkout latency']);
    expect(pub.components[0].status).toBe('partial_outage');
    expect(JSON.stringify(pub)).not.toContain('Rita');

    await patch(inc.id, { publicTitle: 'Slow checkout for some customers' });
    pub = await ok('GET', '/public/status-pages/acme');
    expect(pub.activeIncidents.map((i: Json) => i.title)).toEqual(['Slow checkout for some customers']);

    await ok('POST', `/incidents/${inc.id}/updates`, { as: rita, body: { status: 'resolved', message: 'Latency is back to normal.' } });
    pub = await ok('GET', '/public/status-pages/acme');
    expect(pub.activeIncidents).toEqual([]);
    expect(pub.recentIncidents[0]).toMatchObject({ title: 'Slow checkout for some customers', status: 'resolved' });
    expect(pub.recentIncidents[0].updates.map((u: Json) => u.message)).toEqual(['Latency is back to normal.', 'We are investigating.']);

    const listed = await ok<Json[]>('GET', `/incidents?statusPageId=${page.id}`, { as: viewer });
    expect(listed.map((i) => i.id)).toEqual([inc.id]);
    expect((await ok('GET', `/status-pages/${page.id}`, { as: viewer })).incidents.map((i: Json) => i.id)).toEqual([inc.id]);
  });

  it('keeps private incidents off status pages', async () => {
    const page = await ok('POST', '/status-pages', { as: admin, body: { slug: 'private-check', title: 'Private check' } });
    expect((await fails('POST', '/incidents', { as: rita, body: { title: 'Secret', private: true, statusPageId: page.id } })).status).toBe(400);
    const inc = await declare({ title: 'Secret', private: true });
    expect((await fails('PATCH', `/incidents/${inc.id}`, { as: rita, body: { statusPageId: page.id } })).message).toBe(
      "Private incidents can't be published to a status page",
    );
  });

  it('posts a default public update when an incident is published later', async () => {
    const page = await ok('POST', '/status-pages', { as: admin, body: { slug: 'later', title: 'Later' } });
    const inc = await declare({ title: 'Webhooks delayed' });
    expect(inc.updates).toEqual([]);
    const published = await patch(inc.id, { statusPageId: page.id });
    expect(published.updates).toMatchObject([{ status: 'investigating' }]);
    expect((await ok('GET', '/public/status-pages/later')).activeIncidents).toHaveLength(1);
  });

  it('lets only admins delete incidents', async () => {
    const inc = await declare({ title: 'Mistake' });
    expect((await fails('DELETE', `/incidents/${inc.id}`, { as: rita })).status).toBe(403);
    await ok('DELETE', `/incidents/${inc.id}`, { as: admin });
    expect((await fails('GET', `/incidents/${inc.id}`, { as: admin })).status).toBe(404);
  });

  it('brings incidents created before incident management up to date', async () => {
    const alert = await openAlert('Legacy alert');
    const createdAt = ago(120 * MIN);
    const [legacy] = await opsvorn.ctx.db
      .insert(incidents)
      .values({ title: 'Legacy outage', status: 'monitoring', impact: 'major', alertId: alert.id, createdBy: owner.id, createdAt, updatedAt: ago(30 * MIN) })
      .returning();
    await opsvorn.ctx.db.insert(incidentUpdates).values({ incidentId: legacy!.id, status: 'monitoring', message: 'Watching it', createdBy: owner.id, createdAt: ago(30 * MIN) });
    expect(legacy!.state).toBeNull();

    expect(await backfillIncidents(opsvorn.ctx)).toBe(1);
    expect(await backfillIncidents(opsvorn.ctx)).toBe(0);
    const inc = await ok('GET', `/incidents/${legacy!.id}`, { as: viewer });
    expect(inc).toMatchObject({ state: 'stable', status: 'monitoring', alertCount: 1 });
    expect(inc.stabilizedAt).toBe(legacy!.updatedAt.toISOString());
    expect(inc.detectedAt).toBe(createdAt.toISOString());
    const entries = await timeline(legacy!.id);
    expect(entries.map((e) => e.type)).toEqual(expect.arrayContaining(['declared', 'status_update']));
    expect(entries.find((e) => e.type === 'status_update')!.body).toContain('Watching it');
  });
});

describe('timeline notes and links', () => {
  let inc: Json;
  beforeAll(async () => {
    inc = await declare({ title: 'Cache stampede' });
  });

  it('adds notes, backdated notes and pinned links', async () => {
    const note = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { body: 'Rolled back **deploy 42**' } });
    expect(note).toMatchObject({ type: 'note', body: 'Rolled back **deploy 42**', system: false, starred: false, author: { id: rita.id } });

    const at = ago(15 * MIN);
    const early = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { type: 'note', body: 'First report in #support', at: at.toISOString() } });
    expect(early.at).toBe(at.toISOString());
    const future = await fails('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { body: 'later', at: new Date(Date.now() + 10 * MIN).toISOString() } });
    expect(future).toEqual({ status: 400, message: 'Timeline entries cannot be dated in the future' });

    const link = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { type: 'link', url: '/dashboards/abc', title: 'Cache dashboard' } });
    expect(link).toMatchObject({ type: 'link', body: 'Cache dashboard', meta: { url: '/dashboards/abc', title: 'Cache dashboard', kind: 'dashboard' } });
    const room = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { type: 'link', url: 'https://acme.zoom.us/j/123' } });
    expect(room.meta.kind).toBe('war_room');
    expect((await fails('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { type: 'link', url: 'javascript:alert(1)' } })).status).toBe(400);

    const detail = await ok('GET', `/incidents/${inc.id}`, { as: viewer });
    expect(detail.links.map((l: Json) => l.kind)).toEqual(['dashboard', 'war_room']);

    const entries = await timeline(inc.id);
    expect(entries[0]!.id).toBe(early.id);
    expect((await timeline(inc.id, '?group=notes')).map((e) => e.type)).toEqual(['note', 'note', 'link', 'link']);
    expect((await timeline(inc.id, '?types=link')).map((e) => e.id)).toEqual([link.id, room.id]);
    expect((await fails('GET', `/incidents/${inc.id}/timeline?types=bogus`, { as: rita })).status).toBe(400);
    expect((await fails('POST', `/incidents/${inc.id}/timeline`, { as: viewer, body: { body: 'hi' } })).status).toBe(403);
  });

  it('stars entries', async () => {
    const declared = (await timeline(inc.id)).find((e) => e.type === 'declared')!;
    expect((await ok('POST', `/incidents/${inc.id}/timeline/${declared.id}/star`, { as: rita, body: {} })).starred).toBe(true);
    expect((await timeline(inc.id, '?starred=1')).map((e) => e.id)).toEqual([declared.id]);
    expect((await ok('POST', `/incidents/${inc.id}/timeline/${declared.id}/star`, { as: rita, body: { starred: false } })).starred).toBe(false);
    expect(await timeline(inc.id, '?starred=1')).toEqual([]);
  });

  it('lets authors edit their notes and admins delete them', async () => {
    const note = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { body: 'Typo hree' } });
    expect((await fails('PATCH', `/incidents/${inc.id}/timeline/${note.id}`, { as: ana, body: { body: 'hijacked' } })).status).toBe(403);
    expect((await fails('PATCH', `/incidents/${inc.id}/timeline/${note.id}`, { as: admin, body: { body: 'hijacked' } })).status).toBe(403);
    const edited = await ok('PATCH', `/incidents/${inc.id}/timeline/${note.id}`, { as: rita, body: { body: 'Typo here' } });
    expect(edited.body).toBe('Typo here');
    expect(edited.meta.editedAt).toBeTruthy();

    const declared = (await timeline(inc.id)).find((e) => e.type === 'declared')!;
    expect((await fails('PATCH', `/incidents/${inc.id}/timeline/${declared.id}`, { as: rita, body: { body: 'rewrite history' } })).status).toBe(403);
    expect((await fails('DELETE', `/incidents/${inc.id}/timeline/${declared.id}`, { as: admin })).status).toBe(403);

    expect((await fails('DELETE', `/incidents/${inc.id}/timeline/${note.id}`, { as: ana })).status).toBe(403);
    await ok('DELETE', `/incidents/${inc.id}/timeline/${note.id}`, { as: admin });
    expect((await timeline(inc.id)).some((e) => e.id === note.id)).toBe(false);
    expect((await fails('DELETE', `/incidents/${inc.id}/timeline/${note.id}`, { as: admin })).status).toBe(404);
  });
});

describe('linked alerts and monitors', () => {
  it('mirrors linked alert activity and records the first acknowledgement', async () => {
    const alert = await openAlert('Queue depth critical');
    // Fired a minute before the declaration, so its step-0 escalation stays off the timeline: written
    // in the same millisecond as the declaration, it would be mirrored (logs are kept from then on).
    await opsvorn.ctx.db.update(alerts).set({ createdAt: ago(MIN) }).where(eq(alerts.id, alert.id));
    await opsvorn.ctx.db.update(alertLogs).set({ createdAt: ago(MIN) }).where(eq(alertLogs.alertId, alert.id));
    const inc = await declare({ title: 'Order queue backing up' });
    const linked = await ok('POST', `/incidents/${inc.id}/alerts`, { as: rita, body: { alertId: alert.id } });
    expect(linked.alerts.map((a: Json) => a.id)).toEqual([alert.id]);
    // Linking again is a no-op.
    await ok('POST', `/incidents/${inc.id}/alerts`, { as: rita, body: { alertId: alert.id } });
    expect(ofType(await timeline(inc.id), 'alert_linked')).toHaveLength(1);

    await ok('POST', `/alerts/${alert.id}/ack`, { as: ana });
    await idle();
    const acked = await ok('GET', `/incidents/${inc.id}`, { as: rita });
    expect(acked.acknowledgedAt).toBeTruthy();
    expect(new Date(acked.acknowledgedAt).getTime()).toBeGreaterThanOrEqual(new Date(acked.declaredAt).getTime());
    expect(ofType(await timeline(inc.id), 'alert').map((e) => e.meta.event)).toEqual(['triggered', 'acknowledged']);

    await ok('POST', `/alerts/${alert.id}/resolve`, { as: ana });
    await idle();
    expect(ofType(await timeline(inc.id), 'alert').map((e) => e.meta.event)).toEqual(['triggered', 'acknowledged', 'resolved']);
    // The first acknowledgement sticks.
    expect((await ok('GET', `/incidents/${inc.id}`, { as: rita })).acknowledgedAt).toBe(acked.acknowledgedAt);

    const unlinked = await ok('DELETE', `/incidents/${inc.id}/alerts/${alert.id}`, { as: rita });
    expect(unlinked.alerts).toEqual([]);
    expect(ofType(await timeline(inc.id), 'alert_unlinked')).toHaveLength(1);
    expect(await fails('DELETE', `/incidents/${inc.id}/alerts/${alert.id}`, { as: rita })).toEqual({ status: 404, message: 'Linked alert not found' });
  });

  it('keeps the time an alert was acknowledged before the declaration', async () => {
    const alert = await openAlert('Disk almost full');
    await ok('POST', `/alerts/${alert.id}/ack`, { as: ana });
    await idle();
    await new Promise((r) => setTimeout(r, 5));
    const inc = await declare({ title: 'Disk pressure', alertIds: [alert.id] });
    const ackedAt = new Date(inc.acknowledgedAt).getTime();
    expect(ackedAt).toBeGreaterThanOrEqual(new Date(inc.detectedAt).getTime());
    expect(ackedAt).toBeLessThan(new Date(inc.declaredAt).getTime());
  });

  it('adds monitor state changes while the incident is open', async () => {
    const monitor = await ok('POST', '/monitors', { as: owner, body: { type: 'heartbeat', name: 'Billing cron', intervalSeconds: 3600, config: { graceSeconds: 60 } } });
    const inc = await declare({ title: 'Billing jobs late' });
    await ok('POST', `/incidents/${inc.id}/monitors`, { as: rita, body: { monitorId: monitor.id } });
    const at = new Date().toISOString();
    const event = { type: 'monitor' as const, monitorId: monitor.id, status: 'down' as const, previous: 'up' as const, message: 'No heartbeat for 61s', at };
    opsvorn.ctx.bus.emit(event);
    opsvorn.ctx.bus.emit(event);
    await idle();
    expect(ofType(await timeline(inc.id), 'monitor').map((e) => e.body)).toEqual(['Monitor "Billing cron" changed from up to down: No heartbeat for 61s']);

    await patch(inc.id, { state: 'resolved' });
    opsvorn.ctx.bus.emit({ ...event, status: 'up', previous: 'down', message: '', at: new Date(Date.now() + 1000).toISOString() });
    await idle();
    expect(ofType(await timeline(inc.id), 'monitor')).toHaveLength(1);

    const detail = await ok('DELETE', `/incidents/${inc.id}/monitors/${monitor.id}`, { as: rita });
    expect(detail.monitors).toEqual([]);
    expect((await fails('DELETE', `/incidents/${inc.id}/monitors/${monitor.id}`, { as: rita })).status).toBe(404);
  });
});

describe('paging responders', () => {
  let inc: Json;
  beforeAll(async () => {
    // Everyone here is reached by email, which needs a mail server.
    await ok('PUT', '/settings', { as: admin, body: { smtp: { host: '127.0.0.1', port: 2525, secure: false, from: 'opsvorn@example.com' } } });
    inc = await declare({ title: 'Payments API down', severity: 'SEV-1', summary: 'Card payments fail with 502.' });
  });

  it('pages an escalation policy through the alert pipeline', async () => {
    const res = await ok('POST', `/incidents/${inc.id}/responders`, { as: rita, body: { policyIds: [policy.id], message: 'Need checkout on-call' } });
    expect(res).toMatchObject({ paged: 1, alreadyPaged: 0 });
    expect(res.responders).toHaveLength(1);
    const responder = res.responders[0];
    expect(responder).toMatchObject({ kind: 'policy', policy: { id: policy.id }, message: 'Need checkout on-call', requestedBy: { id: rita.id } });

    const [alert] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, responder.alert.id));
    expect(alert!.dedupKey).toBe(`incident:${inc.id}:policy:${policy.id}`);
    expect(alert!.dedupKey!.startsWith(`incident:${inc.id}`)).toBe(true);
    expect(alert).toMatchObject({ source: 'incident', severity: 'critical', status: 'triggered' });
    expect(alert!.summary).toContain(inc.key);
    const [svc] = await opsvorn.ctx.db.select().from(services).where(eq(services.id, alert!.serviceId));
    expect(svc).toMatchObject({ name: 'Incident paging: Checkout on-call', escalationPolicyId: policy.id });
    expect(await pagedUsers(alert!.id)).toEqual([ana.id]);

    const again = await ok('POST', `/incidents/${inc.id}/responders`, { as: rita, body: { policyIds: [policy.id] } });
    expect(again).toMatchObject({ paged: 0, alreadyPaged: 1 });
    expect(again.responders).toHaveLength(1);

    const paged = ofType(await timeline(inc.id), 'paged');
    expect(paged.map((e) => e.body)).toEqual(['Rita paged Checkout on-call (escalation policy)']);
    expect(ofType(await timeline(inc.id), 'responder').map((e) => e.meta.event)).toEqual(['escalated']);
  });

  it('records the acknowledgement of a page', async () => {
    const [responder] = await ok<Json[]>('GET', `/incidents/${inc.id}/responders`, { as: viewer });
    await ok('POST', `/alerts/${responder!.alert.id}/ack`, { as: ana });
    await idle();
    const detail = await ok('GET', `/incidents/${inc.id}`, { as: rita });
    expect(detail.acknowledgedAt).toBeTruthy();
    const entries = ofType(await timeline(inc.id), 'responder');
    expect(entries.map((e) => e.meta.event)).toEqual(['escalated', 'acknowledged']);
    expect(entries[1]!.body).toMatch(/^Checkout on-call: /);
    const [after] = await ok<Json[]>('GET', `/incidents/${inc.id}/responders`, { as: viewer });
    expect(after!.alert).toMatchObject({ status: 'acknowledged', acknowledgedBy: { id: ana.id } });
  });

  it('pages people directly and pages them again', async () => {
    const res = await ok('POST', `/incidents/${inc.id}/responders`, { as: rita, body: { userIds: [ben.id] } });
    expect(res).toMatchObject({ paged: 1, alreadyPaged: 0 });
    const direct = res.responders.find((r: Json) => r.kind === 'user');
    expect(direct).toMatchObject({ user: { id: ben.id }, message: 'Card payments fail with 502.' });
    const [alert] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, direct.alert.id));
    expect(alert).toMatchObject({ dedupKey: `incident:${inc.id}:user:${ben.id}`, nextEscalationAt: null, source: 'incident' });
    const [svc] = await opsvorn.ctx.db.select().from(services).where(eq(services.id, alert!.serviceId));
    expect(svc).toMatchObject({ name: 'Incident paging', escalationPolicyId: null });
    expect(await pagedUsers(alert!.id)).toEqual([ben.id]);
    expect(direct.notifications).toMatchObject([{ user: { id: ben.id }, status: 'pending' }]);

    await ok('POST', `/incidents/${inc.id}/responders/${direct.id}/repage`, { as: rita });
    expect(await pagedUsers(alert!.id)).toEqual([ben.id, ben.id]);
    expect(ofType(await timeline(inc.id), 'paged').map((e) => e.body)).toEqual([
      'Rita paged Checkout on-call (escalation policy)',
      'Rita paged Ben',
      'Rita paged Ben again',
    ]);
    // Direct pages aren't repeated as responder entries.
    expect(ofType(await timeline(inc.id), 'responder').every((e) => e.meta.responderId !== direct.id)).toBe(true);

    expect((await fails('POST', `/incidents/${inc.id}/responders`, { as: rita, body: {} })).status).toBe(400);
    expect((await fails('POST', `/incidents/${inc.id}/responders`, { as: viewer, body: { userIds: [ben.id] } })).status).toBe(403);
  });

  it('releases pages, and closes all of them when the incident is resolved', async () => {
    const list = await ok<Json[]>('GET', `/incidents/${inc.id}/responders`, { as: rita });
    const direct = list.find((r) => r.kind === 'user')!;
    const released = await ok<Json[]>('POST', `/incidents/${inc.id}/responders/${direct.id}/release`, { as: rita });
    expect(released.find((r) => r.id === direct.id)!.alert.status).toBe('resolved');

    await patch(inc.id, { state: 'resolved' });
    const after = await ok<Json[]>('GET', `/incidents/${inc.id}/responders`, { as: rita });
    expect(after.map((r) => r.alert.status)).toEqual(['resolved', 'resolved']);
    expect(await fails('POST', `/incidents/${inc.id}/responders`, { as: rita, body: { userIds: [ben.id] } })).toEqual({
      status: 400,
      message: 'This incident is resolved; reopen it before paging anyone',
    });
  });

  it('pages responders while declaring', async () => {
    const declared = await declare({ title: 'Inventory DB failover', severity: 'SEV-2', page: { policyIds: [policy.id], userIds: [ben.id], message: 'Join the bridge' } });
    expect(declared.responderCount).toBe(2);
    const list = await ok<Json[]>('GET', `/incidents/${declared.id}/responders`, { as: rita });
    expect(list.map((r) => r.kind).sort()).toEqual(['policy', 'user']);
    expect(list.every((r) => r.message === 'Join the bridge')).toBe(true);
  });

  it('closes pages when an incident is deleted', async () => {
    const doomed = await declare({ title: 'Duplicate of INC-1', page: { userIds: [ben.id] } });
    const [r] = await ok<Json[]>('GET', `/incidents/${doomed.id}/responders`, { as: rita });
    await ok('DELETE', `/incidents/${doomed.id}`, { as: admin });
    const [alert] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, r!.alert.id));
    expect(alert!.status).toBe('resolved');
  });
});

describe('incident rules', () => {
  let channel: Json;
  let rule: Json;

  beforeAll(async () => {
    channel = await ok('POST', '/channels', { as: owner, body: { name: 'War room', type: 'webhook', config: { url: hookUrl } } });
  });

  it('validates rules and only lets admins manage them', async () => {
    const body = { name: 'Checkout SEV-1', match: { severities: ['SEV-1'], tags: ['team:checkout'] }, actions: { channelIds: [channel.id], pagePolicyIds: [policy.id] } };
    expect((await fails('POST', '/incidents/settings/rules', { as: rita, body })).status).toBe(403);
    expect((await fails('POST', '/incidents/settings/rules', { as: admin, body: { name: 'Nothing to do' } })).message).toBe(
      'A rule needs at least one channel to notify or escalation policy to page',
    );
    expect((await fails('POST', '/incidents/settings/rules', { as: admin, body: { ...body, actions: { channelIds: [crypto.randomUUID()] } } })).message).toBe(
      'Channel not found',
    );
    expect((await fails('POST', '/incidents/settings/rules', { as: admin, body: { ...body, match: { tags: ['Bad Tag'] } } })).status).toBe(400);
    const pd = await ok('POST', '/channels', { as: owner, body: { name: 'PD', type: 'pagerduty', config: { routingKey: 'x'.repeat(32) } } });
    expect((await fails('POST', '/incidents/settings/rules', { as: admin, body: { ...body, actions: { channelIds: [pd.id] } } })).message).toContain(
      "can't receive incident messages",
    );

    rule = await ok('POST', '/incidents/settings/rules', { as: admin, body });
    expect(rule).toMatchObject({ name: 'Checkout SEV-1', enabled: true, match: { includePrivate: false }, actions: { notifyStateChanges: true } });
    expect((await ok('GET', '/incidents/settings', { as: viewer })).rules.map((r: Json) => r.id)).toEqual([rule.id]);
  });

  it('fires matching rules once: notifies channels and pages policies', async () => {
    hooks.length = 0;
    const quiet = await declare({ title: 'Checkout banner typo', severity: 'SEV-4', tags: ['team:checkout'] });
    await idle();
    expect(ofType(await timeline(quiet.id), 'rule')).toEqual([]);
    expect(hooks).toEqual([]);

    const inc = await declare({ title: 'Checkout down', severity: 'SEV-1', tags: ['team:checkout'] });
    await idle();
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ event: 'incident', state: 'triggered', title: `[Opsvorn] ${inc.key} declared: Checkout down`, data: { incident: { id: inc.id, key: inc.key, severity: 'SEV-1' } } });
    expect(hooks[0]!.url).toBe(`http://opsvorn.test/incidents/${inc.key}`);
    const entries = await timeline(inc.id);
    expect(ofType(entries, 'rule').map((e) => e.body)).toEqual(['Rule "Checkout SEV-1" matched']);
    expect(ofType(entries, 'notified')).toMatchObject([{ meta: { ok: true, channelId: channel.id } }]);
    const responders = await ok<Json[]>('GET', `/incidents/${inc.id}/responders`, { as: rita });
    expect(responders).toMatchObject([{ kind: 'policy', policy: { id: policy.id }, requestedBy: null }]);

    // Later changes don't fire the rule again but are announced to its channels.
    await patch(inc.id, { state: 'stable' });
    await idle();
    expect(ofType(await timeline(inc.id), 'rule')).toHaveLength(1);
    expect(hooks).toHaveLength(2);
    expect(hooks[1]).toMatchObject({ state: 'acknowledged', title: `[Opsvorn] ${inc.key} is stable: Checkout down` });
  });

  it('fires when an incident starts matching later, but never for private incidents unless asked to', async () => {
    hooks.length = 0;
    const inc = await declare({ title: 'Checkout slow', severity: 'SEV-3', tags: ['team:checkout'] });
    await patch(inc.id, { severity: 'SEV-1' });
    await idle();
    expect(hooks.map((h) => h.title)).toEqual([`[Opsvorn] ${inc.key} is now SEV-1: Checkout slow`]);

    hooks.length = 0;
    const secret = await declare({ title: 'Checkout card skimming', severity: 'SEV-1', tags: ['team:checkout'], private: true });
    await idle();
    expect(hooks).toEqual([]);
    expect(ofType(await timeline(secret.id), 'rule')).toEqual([]);

    await ok('PATCH', `/incidents/settings/rules/${rule.id}`, { as: admin, body: { match: { includePrivate: true } } });
    await patch(secret.id, { tags: ['team:checkout', 'security'] });
    await idle();
    expect(hooks).toHaveLength(1);
  });

  it('can be disabled and deleted', async () => {
    await ok('PATCH', `/incidents/settings/rules/${rule.id}`, { as: admin, body: { enabled: false } });
    hooks.length = 0;
    await declare({ title: 'Checkout down again', severity: 'SEV-1', tags: ['team:checkout'] });
    await idle();
    expect(hooks).toEqual([]);
    await ok('DELETE', `/incidents/settings/rules/${rule.id}`, { as: admin });
    expect((await fails('DELETE', `/incidents/settings/rules/${rule.id}`, { as: admin })).status).toBe(404);
    expect((await ok('GET', '/incidents/settings', { as: viewer })).rules).toEqual([]);
  });

  it('notifies channels picked while declaring, and keeps them up to date', async () => {
    hooks.length = 0;
    const inc = await declare({ title: 'Email delays', notifyChannelIds: [channel.id] });
    await idle();
    expect(hooks.map((h) => h.title)).toEqual([`[Opsvorn] ${inc.key} declared: Email delays`]);

    await patch(inc.id, { severity: 'SEV-2' });
    await idle();
    await patch(inc.id, { state: 'resolved' });
    await idle();
    expect(hooks.map((h) => [h.state, h.title])).toEqual([
      ['triggered', `[Opsvorn] ${inc.key} declared: Email delays`],
      ['triggered', `[Opsvorn] ${inc.key} escalated to SEV-2: Email delays`],
      ['resolved', `[Opsvorn] ${inc.key} resolved: Email delays`],
    ]);

    hooks.length = 0;
    const quiet = await declare({ title: 'Slow exports' });
    await patch(quiet.id, { state: 'resolved' });
    await idle();
    expect(hooks).toEqual([]);
  });
});

describe('tasks and follow-ups', () => {
  it('tracks tasks on the incident and follow-ups across incidents', async () => {
    const inc = await declare({ title: 'Search index corrupt' });
    const due = ago(24 * 60 * MIN).toISOString();
    const task = await ok('POST', `/incidents/${inc.id}/tasks`, {
      as: rita,
      body: { title: 'Add index checksum alerting', followUp: true, assigneeId: ana.id, dueAt: due },
    });
    expect(task).toMatchObject({ title: 'Add index checksum alerting', followUp: true, assignee: { id: ana.id }, dueAt: due, done: false, createdBy: { id: rita.id } });
    const chore = await ok('POST', `/incidents/${inc.id}/tasks`, { as: rita, body: { title: 'Rebuild the index' } });
    expect((await fails('POST', `/incidents/${inc.id}/tasks`, { as: viewer, body: { title: 'nope' } })).status).toBe(403);
    expect((await ok('GET', `/incidents/${inc.id}`, { as: viewer })).openTasks).toBe(2);

    const done = await ok('PATCH', `/incidents/${inc.id}/tasks/${chore.id}`, { as: ana, body: { done: true } });
    expect(done).toMatchObject({ done: true, doneBy: { id: ana.id } });
    expect(done.doneAt).toBeTruthy();
    const reopened = await ok('PATCH', `/incidents/${inc.id}/tasks/${chore.id}`, { as: ana, body: { done: false } });
    expect(reopened).toMatchObject({ done: false, doneAt: null, doneBy: null });

    const mine = await ok<Json[]>('GET', '/incidents/follow-ups?assigneeId=me', { as: ana });
    expect(mine.map((t) => t.id)).toEqual([task.id]);
    expect(mine[0]!.incident).toMatchObject({ id: inc.id, key: inc.key, title: 'Search index corrupt' });
    expect((await ok<Json[]>('GET', '/incidents/follow-ups?assigneeId=me', { as: ben })).map((t) => t.id)).not.toContain(task.id);
    const everything = await ok<Json[]>('GET', '/incidents/follow-ups?all=1', { as: viewer });
    expect(everything.map((t) => t.id)).toEqual(expect.arrayContaining([task.id, chore.id]));

    await ok('PATCH', `/incidents/${inc.id}/tasks/${task.id}`, { as: ana, body: { done: true } });
    expect((await ok<Json[]>('GET', '/incidents/follow-ups?assigneeId=me', { as: ana })).map((t) => t.id)).toEqual([]);
    expect((await ok<Json[]>('GET', '/incidents/follow-ups?assigneeId=me&status=done', { as: ana })).map((t) => t.id)).toEqual([task.id]);

    await ok('DELETE', `/incidents/${inc.id}/tasks/${chore.id}`, { as: rita });
    expect((await ok<Json[]>('GET', `/incidents/${inc.id}/tasks`, { as: viewer })).map((t) => t.id)).toEqual([task.id]);
    const bodies = ofType(await timeline(inc.id), 'task').map((e) => e.body);
    expect(bodies[0]).toContain('Add index checksum alerting');
    expect(bodies.length).toBeGreaterThanOrEqual(5);
  });
});

describe('postmortems', () => {
  it('generates a draft from the incident and keeps edits', async () => {
    const inc = await declare({ title: 'CDN outage', severity: 'SEV-2', summary: 'Static assets failed to load for 20 minutes.' });
    await patch(inc.id, { rootCause: 'An expired TLS certificate on the origin.' });
    const note = await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { body: 'Certificate renewed manually', starred: true } });
    expect(note.starred).toBe(true);
    await ok('POST', `/incidents/${inc.id}/tasks`, { as: rita, body: { title: 'Automate certificate renewal', followUp: true, assigneeId: ana.id } });
    await patch(inc.id, { state: 'resolved' });

    expect(await ok('GET', `/incidents/${inc.id}/postmortem`, { as: viewer })).toMatchObject({ exists: false, content: '' });
    const pm = await ok('POST', `/incidents/${inc.id}/postmortem/generate`, { as: rita, body: {} });
    expect(pm).toMatchObject({ exists: true, status: 'draft', updatedBy: { id: rita.id } });
    expect(pm.content).toContain(`# ${inc.key} postmortem: CDN outage`);
    expect(pm.content).toContain('| Severity | SEV-2 |');
    expect(pm.content).toContain('Static assets failed to load for 20 minutes.');
    expect(pm.content).toContain('An expired TLS certificate on the origin.');
    expect(pm.content).toContain('Key moments starred on the incident timeline.');
    expect(pm.content).toContain('Certificate renewed manually (Rita)');
    expect(pm.content).not.toContain('declared the incident');
    expect(pm.content).toContain('- [ ] Automate certificate renewal (owner: Ana)');

    expect((await fails('POST', `/incidents/${inc.id}/postmortem/generate`, { as: rita, body: {} })).status).toBe(409);
    const saved = await ok('PUT', `/incidents/${inc.id}/postmortem`, { as: rita, body: { content: '# Our postmortem', status: 'in_review' } });
    expect(saved).toMatchObject({ content: '# Our postmortem', status: 'in_review' });
    expect((await fails('PUT', `/incidents/${inc.id}/postmortem`, { as: viewer, body: { content: 'x' } })).status).toBe(403);
    const detail = await ok('GET', `/incidents/${inc.id}`, { as: viewer });
    expect(detail.postmortem).toMatchObject({ status: 'in_review' });

    const res = await call('GET', `/incidents/${inc.id}/postmortem/export`, { as: viewer });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/markdown');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${inc.key}-postmortem.md"`);
    expect(res.body).toBe('# Our postmortem');

    const again = await ok('POST', `/incidents/${inc.id}/postmortem/generate`, { as: rita, body: { overwrite: true } });
    expect(again.status).toBe('draft');
    expect(again.content).toContain('## Action items');
    expect(ofType(await timeline(inc.id), 'postmortem').map((e) => e.meta.action)).toEqual(['generated', 'status', 'regenerated']);
  });
});

describe('analytics', () => {
  const at = (s: string) => new Date(s);

  it('computes time to detect, acknowledge and resolve with breakdowns', async () => {
    const svcA = await newService('Analytics A');
    const svcB = await newService('Analytics B');
    const a = await declare({ title: 'Analytics one', severity: 'SEV-1', serviceIds: [svcA], customerImpact: true });
    const b = await declare({ title: 'Analytics two', severity: 'SEV-2', serviceIds: [svcA, svcB] });
    const c = await declare({ title: 'Analytics three', severity: 'SEV-2', serviceIds: [svcB] });
    const set = (id: string, v: Partial<typeof incidents.$inferInsert>) => opsvorn.ctx.db.update(incidents).set(v).where(eq(incidents.id, id));
    await set(a.id, {
      createdAt: at('2020-01-07T10:00:00Z'),
      detectedAt: at('2020-01-07T09:50:00Z'),
      acknowledgedAt: at('2020-01-07T10:05:00Z'),
      resolvedAt: at('2020-01-07T12:00:00Z'),
      state: 'resolved',
      status: 'resolved',
    });
    await set(b.id, {
      createdAt: at('2020-01-08T00:00:00Z'),
      detectedAt: at('2020-01-07T23:30:00Z'),
      acknowledgedAt: at('2020-01-08T00:15:00Z'),
      resolvedAt: at('2020-01-08T01:00:00Z'),
      state: 'resolved',
      status: 'resolved',
    });
    await set(c.id, { createdAt: at('2020-01-15T12:00:00Z'), detectedAt: at('2020-01-15T12:00:00Z') });
    await opsvorn.ctx.db.insert(incidentTasks).values([
      { incidentId: a.id, title: 'Overdue follow-up', followUp: true, dueAt: at('2020-02-01T00:00:00Z') },
      { incidentId: b.id, title: 'Done follow-up', followUp: true, done: true, doneAt: at('2020-01-09T00:00:00Z') },
      { incidentId: c.id, title: 'Not a follow-up' },
    ]);

    const range = 'from=2020-01-06T00:00:00Z&to=2020-01-20T00:00:00Z';
    const r = await ok(`GET`, `/incidents/analytics?${range}`, { as: viewer });
    expect(r).toMatchObject({ total: 3, byState: { active: 1, stable: 0, resolved: 2 }, customerImpact: 1 });
    expect(r.mttd).toMatchObject({ count: 3, median: 10 * MIN });
    expect(r.mttd.mean).toBeCloseTo((40 * MIN) / 3);
    // Measured from detection: 15 and 45 minutes.
    expect(r.mtta).toMatchObject({ count: 2, mean: 30 * MIN, median: 30 * MIN });
    expect(r.mttr).toMatchObject({ count: 2, mean: 90 * MIN, median: 90 * MIN, p90: 114 * MIN });
    expect(r.bySeverity.find((s: Json) => s.severity === 'SEV-1')).toEqual({ severity: 'SEV-1', count: 1, mttr: 120 * MIN });
    expect(r.bySeverity.find((s: Json) => s.severity === 'SEV-2')).toEqual({ severity: 'SEV-2', count: 2, mttr: 60 * MIN });
    expect(r.byService).toEqual([
      { serviceId: svcA, name: 'Analytics A', count: 2, mttr: 90 * MIN },
      { serviceId: svcB, name: 'Analytics B', count: 2, mttr: 60 * MIN },
    ]);
    expect(r.byWeek).toEqual([
      { week: '2020-01-06T00:00:00.000Z', count: 2, bySeverity: { 'SEV-1': 1, 'SEV-2': 1 } },
      { week: '2020-01-13T00:00:00.000Z', count: 1, bySeverity: { 'SEV-2': 1 } },
      { week: '2020-01-20T00:00:00.000Z', count: 0, bySeverity: {} },
    ]);
    expect(r.longest.map((l: Json) => [l.id, l.ongoing])).toEqual([
      [c.id, true],
      [a.id, false],
      [b.id, false],
    ]);
    expect(r.longest[1].durationMs).toBe(120 * MIN);
    expect(r.followUps).toEqual({ open: 1, done: 1, overdue: 1 });

    const onlyB = await ok('GET', `/incidents/analytics?${range}&serviceId=${svcB}`, { as: viewer });
    expect(onlyB.total).toBe(2);
    expect(onlyB.byService.map((s: Json) => s.serviceId)).toEqual([svcB]);
    expect(onlyB.followUps).toEqual({ open: 0, done: 1, overdue: 0 });
    expect((await ok('GET', `/incidents/analytics?${range}&severity=SEV-1`, { as: viewer })).total).toBe(1);

    expect((await fails('GET', '/incidents/analytics?from=2020-02-01T00:00:00Z&to=2020-01-01T00:00:00Z', { as: viewer })).status).toBe(400);
    expect((await fails('GET', '/incidents/analytics?from=2015-01-01T00:00:00Z&to=2020-01-01T00:00:00Z', { as: viewer })).status).toBe(400);
  });

  it('summarizes durations', () => {
    expect(durationStats([])).toEqual({ count: 0, mean: null, median: null, p90: null });
    expect(durationStats([4, 1, 3, 2])).toEqual({ count: 4, mean: 2.5, median: 2.5, p90: 3.7 });
    expect(durationStats([-5, 10]).mean).toBe(5);
  });
});

describe('visibility and permissions', () => {
  let secret: Json;
  beforeAll(async () => {
    secret = await declare({ title: 'Payroll data exposure', severity: 'SEV-1', private: true, commanderId: admin.id }, admin);
  });

  const visibleTo = async (who: Account) => {
    const res = await call('GET', `/incidents/${secret.id}`, { as: who });
    const listed = (await ok<Json[]>('GET', '/incidents?limit=500', { as: who })).some((i) => i.id === secret.id);
    expect(listed).toBe(res.statusCode === 200);
    return res.statusCode === 200;
  };

  it('hides private incidents from people who are not involved', async () => {
    expect(await visibleTo(admin)).toBe(true);
    expect(await visibleTo(owner)).toBe(true);
    expect(await visibleTo(rita)).toBe(false);
    expect(await visibleTo(viewer)).toBe(false);
    expect((await fails('GET', `/incidents/${secret.key}/timeline`, { as: rita })).status).toBe(404);
    expect((await fails('PATCH', `/incidents/${secret.id}`, { as: rita, body: { title: 'x' } })).status).toBe(404);
    const counts = async (who: Account) => (await ok('GET', '/incidents/counts?severity=SEV-1', { as: who })).total;
    expect(await counts(admin)).toBe((await counts(rita)) + 1);
  });

  it('shows private incidents to assignees and paged people', async () => {
    await ok('POST', `/incidents/${secret.id}/tasks`, { as: admin, body: { title: 'Rotate credentials', assigneeId: rita.id } });
    expect(await visibleTo(rita)).toBe(true);

    expect(await visibleTo(ben)).toBe(false);
    await ok('POST', `/incidents/${secret.id}/responders`, { as: admin, body: { userIds: [ben.id] } });
    expect(await visibleTo(ben)).toBe(true);

    expect(await visibleTo(ana)).toBe(false);
    await ok('POST', `/incidents/${secret.id}/responders`, { as: admin, body: { policyIds: [policy.id] } });
    expect(await visibleTo(ana)).toBe(true);

    expect(await visibleTo(viewer)).toBe(false);
  });

  it('lets viewers read but not change incidents', async () => {
    const inc = await declare({ title: 'Viewer check' });
    expect((await call('GET', '/incidents', { as: viewer })).statusCode).toBe(200);
    expect((await fails('PATCH', `/incidents/${inc.id}`, { as: viewer, body: { title: 'x' } })).status).toBe(403);
    expect((await fails('POST', `/incidents/${inc.id}/updates`, { as: viewer, body: { status: 'resolved', message: 'x' } })).status).toBe(403);
    expect((await fails('POST', `/incidents/${inc.id}/postmortem/generate`, { as: viewer, body: {} })).status).toBe(403);
    expect((await call('GET', '/incidents')).statusCode).toBe(401);
  });
});

describe('settings', () => {
  it('manages custom roles', async () => {
    const initial = await ok('GET', '/incidents/settings', { as: viewer });
    expect(initial.roles.map((r: Json) => r.key)).toEqual(['communications_lead', 'operations_lead']);
    expect((await fails('PUT', '/incidents/settings/roles', { as: rita, body: { roles: [] } })).status).toBe(403);
    expect((await fails('PUT', '/incidents/settings/roles', { as: admin, body: { roles: [{ name: 'Communications lead' }] } })).status).toBe(400);
    expect((await fails('PUT', '/incidents/settings/roles', { as: admin, body: { roles: [{ name: 'Scribe' }, { name: 'scribe' }] } })).message).toBe(
      'Duplicate role "scribe"',
    );
    const saved = await ok('PUT', '/incidents/settings/roles', { as: admin, body: { roles: [{ name: 'Scribe', description: 'Keeps the timeline tidy' }] } });
    expect(saved.roles.at(-1)).toEqual({ key: 'scribe', name: 'Scribe', description: 'Keeps the timeline tidy', builtin: false });

    const inc = await declare({ title: 'Roles check', roles: { scribe: ana.id } });
    expect(inc.roles.scribe).toMatchObject({ id: ana.id });
    const cleared = await patch(inc.id, { roles: { scribe: null } });
    expect(cleared.roles).toEqual({});
    expect((await fails('PATCH', `/incidents/${inc.id}`, { as: rita, body: { roles: { wizard: ana.id } } })).status).toBe(400);
  });
});

describe('list filters', () => {
  it('filters by state, severity, tags, text and commander', async () => {
    const tagged = await declare({ title: 'Zebra checkout anomaly', severity: 'SEV-5', tags: ['team:zebra', 'region:eu'] });
    const mine = await declare({ title: 'Zebra second', severity: 'SEV-5' }, ben);
    const ids = async (q: string, as: Account = rita) => (await ok<Json[]>('GET', `/incidents?${q}`, { as })).map((i) => i.id);
    expect(await ids('q=zebra')).toEqual([mine.id, tagged.id]);
    expect(await ids(`q=${tagged.key}`)).toEqual([tagged.id]);
    expect(await ids('tag=team:zebra')).toEqual([tagged.id]);
    expect(await ids('tag=region')).toEqual([tagged.id]);
    expect(await ids('q=zebra&commanderId=me', ben)).toEqual([mine.id]);
    expect(await ids('q=zebra&severity=SEV-5,SEV-4&state=active')).toHaveLength(2);
    await patch(mine.id, { state: 'resolved' }, ben);
    expect(await ids('q=zebra&state=resolved')).toEqual([mine.id]);
    expect(await ids('q=zebra&status=open')).toEqual([tagged.id]);
    expect(await ids('q=zebra&sort=oldest')).toEqual([tagged.id, mine.id]);
    const counts = await ok('GET', '/incidents/counts?q=zebra&state=active', { as: rita });
    expect(counts).toMatchObject({ total: 1, byState: { active: 1, stable: 0, resolved: 1 }, bySeverity: { 'SEV-5': 1 } });
    expect((await fails('GET', '/incidents?state=open', { as: rita })).message).toBe('Unknown state "open"');
    expect((await fails('GET', '/incidents?sort=random', { as: rita })).status).toBe(400);
  });
});

describe('incident logic', () => {
  const life = (over: Partial<Lifecycle> = {}): Lifecycle => ({
    state: 'active',
    status: 'investigating',
    resolvedAt: null,
    stabilizedAt: null,
    customerImpact: false,
    impactEndedAt: null,
    ...over,
  });
  const now = new Date('2024-05-01T12:00:00Z');

  it('maps public status updates onto the state', () => {
    expect(transitionStatus(life(), 'identified', now)).toEqual({ status: 'identified' });
    expect(transitionStatus(life(), 'monitoring', now)).toMatchObject({ state: 'stable', status: 'monitoring', stabilizedAt: now });
    expect(transitionStatus(life({ customerImpact: true }), 'resolved', now)).toMatchObject({ state: 'resolved', resolvedAt: now, impactEndedAt: now });
    const resolved = life({ state: 'resolved', status: 'resolved', resolvedAt: now, stabilizedAt: now });
    expect(transitionStatus(resolved, 'identified', now)).toMatchObject({ state: 'active', status: 'identified', resolvedAt: null, stabilizedAt: null });
  });

  it('matches rules and tags', () => {
    const rule: IncidentRule = {
      id: 'r',
      name: 'r',
      enabled: true,
      match: { severities: ['SEV-1', 'SEV-2'], serviceIds: [], tags: ['team:*'], includePrivate: false },
      actions: { channelIds: [], pagePolicyIds: [], notifyStateChanges: true },
    };
    const subject = { severity: 'SEV-1' as const, serviceIds: [], tags: ['team:payments'], private: false };
    expect(ruleMatches(rule, subject)).toBe(true);
    expect(ruleMatches(rule, { ...subject, severity: 'SEV-3' })).toBe(false);
    expect(ruleMatches(rule, { ...subject, tags: ['env:prod'] })).toBe(false);
    expect(ruleMatches(rule, { ...subject, private: true })).toBe(false);
    expect(ruleMatches({ ...rule, enabled: false }, subject)).toBe(false);
    expect(tagMatches('team', ['team'])).toBe(true);
    expect(tagMatches('team:payments', ['team:payments-eu'])).toBe(false);
  });
});
