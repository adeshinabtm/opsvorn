import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, contactMethods, notifications } from '../src/db/schema';
import { invalidateSettingsCache } from '../src/engine/context';
import { dispatchOnce } from '../src/engine/dispatcher';
import { escalationTick, processEscalation } from '../src/engine/escalation';
import { expireSilentMonitors, ingestResult } from '../src/engine/ingest';
import { signToken } from '../src/lib/crypto';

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
let admin: Account;
let responder: Account;
let viewer: Account;
let ana: Account;
let ben: Account;

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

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
  return res.json() as T;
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
async function pagingService(steps: Array<Array<{ type: 'user' | 'schedule' | 'channel'; id: string }>>, repeat = 0): Promise<string> {
  const policy = await ok('POST', '/escalation-policies', {
    as: owner,
    body: { name: `Policy ${Math.random().toString(36).slice(2, 8)}`, repeat, steps: steps.map((targets) => ({ delayMinutes: 5, targets })) },
  });
  const service = await ok('POST', '/services', { as: owner, body: { name: `Service ${policy.id.slice(0, 8)}`, escalationPolicyId: policy.id } });
  return service.id;
}

async function openAlert(serviceId: string, summary: string): Promise<Json> {
  return ok('POST', '/alerts', { as: responder, body: { serviceId, summary, dedupKey: summary } });
}

/** Makes the alert's next escalation step due and processes it, as the engine tick would. */
async function advance(alertId: number): Promise<void> {
  await opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: new Date(Date.now() - 1000) }).where(eq(alerts.id, alertId));
  await processEscalation(opsvorn.ctx, alertId);
}

async function pagedUsers(alertId: number): Promise<string[]> {
  const rows = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alertId));
  return rows.flatMap((n) => (n.userId ? [n.userId] : []));
}

async function markPagesSent(alertId: number): Promise<void> {
  await opsvorn.ctx.db.update(notifications).set({ status: 'sent', sentAt: new Date() }).where(and(eq(notifications.alertId, alertId), eq(notifications.kind, 'alert'), eq(notifications.status, 'pending')));
}

async function snoozeLog(alertId: number) {
  const [row] = await opsvorn.ctx.db.select().from(alertLogs).where(and(eq(alertLogs.alertId, alertId), eq(alertLogs.event, 'snoozed'))).orderBy(desc(alertLogs.id)).limit(1);
  if (!row) throw new Error(`no snooze for alert ${alertId}`);
  return row;
}

async function expireSnooze(alertId: number): Promise<void> {
  const row = await snoozeLog(alertId);
  const past = new Date(Date.now() - 1000);
  await opsvorn.ctx.db.update(alertLogs).set({ meta: { ...row.meta, until: past.toISOString() } }).where(eq(alertLogs.id, row.id));
  await opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: past }).where(eq(alerts.id, alertId));
  await processEscalation(opsvorn.ctx, alertId);
}

const count = (ids: string[], id: string) => ids.filter((x) => x === id).length;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme', timezone: 'Africa/Lagos' },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().user.timezone).toBe('Africa/Lagos');
  owner = { id: res.json().user.id, email: 'owner@example.com', password: 'owner-password', cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  responder = await addUser('Rita', 'responder');
  viewer = await addUser('Vic', 'viewer');
  ana = await addUser('Ana', 'responder');
  ben = await addUser('Ben', 'responder');
});

afterAll(async () => {
  await opsvorn?.close();
});

describe('setup and authentication', () => {
  it('allows first-run setup only once', async () => {
    expect((await ok('GET', '/auth/status')).setupRequired).toBe(false);
    expect(await status('POST', '/auth/setup', { body: { name: 'Mallory', email: 'mallory@example.com', password: 'mallory-password' } })).toBe(409);
  });

  it('rejects anonymous requests and bad credentials', async () => {
    expect(await status('GET', '/monitors')).toBe(401);
    expect(await status('GET', '/monitors', { headers: { cookie: 'opsvorn_session=forged.token' } })).toBe(401);
    expect(await status('GET', '/monitors', { token: 'vgl_not-a-real-key' })).toBe(401);
    expect(await status('POST', '/auth/login', { body: { email: owner.email, password: 'wrong-password' } })).toBe(401);
  });

  it('invalidates existing sessions when the password changes', async () => {
    const erin = await addUser('Erin', 'responder');
    expect(await status('PATCH', '/auth/me', { as: erin, body: { currentPassword: 'nope', newPassword: 'erin-new-password' } })).toBe(400);
    const res = await call('PATCH', '/auth/me', { as: erin, body: { currentPassword: erin.password, newPassword: 'erin-new-password' } });
    expect(res.statusCode).toBe(200);
    const fresh = { ...erin, cookie: cookieOf(res) };
    expect(await status('GET', '/auth/me', { as: erin })).toBe(401);
    expect(await status('GET', '/auth/me', { as: fresh })).toBe(200);
    expect(await status('POST', '/auth/login', { body: { email: erin.email, password: erin.password } })).toBe(401);
    await login(erin.email, 'erin-new-password');
  });
});

describe('role-based access', () => {
  it('enforces the minimum role for each route', async () => {
    expect(await status('GET', '/monitors', { as: viewer })).toBe(200);
    expect(await status('POST', '/monitors', { as: viewer, body: { type: 'tcp', name: 'db', config: { host: 'db.internal', port: 5432 } } })).toBe(403);
    expect(await status('POST', '/alerts', { as: viewer, body: { serviceId: owner.id, summary: 'x' } })).toBe(403);
    expect(await status('POST', '/services', { as: responder, body: { name: 'Billing' } })).toBe(403);
    expect(await status('GET', '/settings', { as: responder })).toBe(403);
    expect(await status('GET', '/audit', { as: admin })).toBe(200);
    expect(await status('POST', '/services', { as: admin, body: { name: 'Billing' } })).toBe(200);
  });

  it('prevents privilege escalation', async () => {
    expect(await status('POST', '/users', { as: admin, body: { name: 'Eve', email: 'eve@example.com', role: 'owner' } })).toBe(403);
    expect(await status('PATCH', `/users/${owner.id}`, { as: admin, body: { name: 'Pwned' } })).toBe(403);
    expect(await status('PATCH', `/users/${responder.id}`, { as: admin, body: { role: 'owner' } })).toBe(403);
    expect(await status('PATCH', `/users/${owner.id}`, { as: owner, body: { role: 'admin' } })).toBe(400);
    expect(await status('POST', '/api-keys', { as: viewer, body: { name: 'sneaky', role: 'admin' } })).toBe(403);
    expect(await status('GET', `/users/${ana.id}/contact-methods`, { as: responder })).toBe(403);
  });

  it('caps API keys at the current role of their owner', async () => {
    const dana = await addUser('Dana', 'admin');
    const { token } = await ok('POST', '/api-keys', { as: dana, body: { name: 'ci', role: 'admin' } });
    expect((await ok('GET', '/auth/me', { token })).role).toBe('admin');
    await ok('PATCH', `/users/${dana.id}`, { as: owner, body: { role: 'viewer' } });
    expect((await ok('GET', '/auth/me', { token })).role).toBe('viewer');
    expect(await status('POST', '/services', { token, body: { name: 'Nope' } })).toBe(403);
  });

  it('only lets admins save scripted browser monitors', async () => {
    const scripted = { type: 'browser', name: 'Checkout journey', config: { script: "await page.goto('https://shop.example.com')" } };
    expect(await status('POST', '/monitors', { as: responder, body: scripted })).toBe(403);
    const steps = { type: 'browser', name: 'Login journey', config: { steps: [{ action: 'goto', value: 'https://shop.example.com/login' }] } };
    expect(await status('POST', '/monitors', { as: responder, body: steps })).toBe(200);
    const monitor = await ok('POST', '/monitors', { as: admin, body: scripted });
    expect(await status('PATCH', `/monitors/${monitor.id}`, { as: responder, body: { name: 'Checkout journey (prod)' } })).toBe(200);
    expect(await status('PATCH', `/monitors/${monitor.id}`, { as: responder, body: { config: { script: 'process.exit(1)' } } })).toBe(403);
  });
});

describe('CSRF protection for cookie sessions', () => {
  it('blocks cross-site writes', async () => {
    expect(await status('POST', '/services', { as: owner, body: { name: 'x' }, headers: { origin: 'https://evil.example' } })).toBe(403);
    expect(await status('POST', '/services', { as: owner, body: { name: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } })).toBe(403);
    expect(await status('POST', '/services', { as: owner, body: { name: 'x' }, headers: { origin: 'null' } })).toBe(403);
  });

  it('allows same-origin writes, including behind a proxy with explicit default ports', async () => {
    expect(await status('POST', '/services', { as: owner, body: { name: 'Same origin' }, headers: { origin: 'http://localhost' } })).toBe(200);
    expect(
      await status('POST', '/services', {
        as: owner,
        body: { name: 'Proxied' },
        headers: { origin: 'https://opsvorn.test', 'x-forwarded-host': 'opsvorn.test:443' },
      }),
    ).toBe(200);
  });

  it('does not apply to API keys, which browsers never send implicitly', async () => {
    const { token } = await ok('POST', '/api-keys', { as: admin, body: { name: 'automation', role: 'admin' } });
    expect(await status('POST', '/services', { token, body: { name: 'From CI' }, headers: { origin: 'https://ci.example' } })).toBe(200);
  });
});

describe('paging and escalation', () => {
  // These people are only reachable by email. Nothing is sent: the tests look at what gets queued.
  beforeAll(() => ok('PUT', '/settings', { as: owner, body: { smtp: { host: '127.0.0.1', port: 9 } } }));

  it('walks every step, repeats the policy and then stops', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]], 1);
    const alert = await openAlert(serviceId, 'Checkout is down');
    expect(alert.created).toBe(true);
    expect(await pagedUsers(alert.id)).toEqual([ana.id]);

    for (let i = 0; i < 4; i++) await advance(alert.id);

    const paged = await pagedUsers(alert.id);
    expect([count(paged, ana.id), count(paged, ben.id)]).toEqual([2, 2]);
    const detail = await ok('GET', `/alerts/${alert.id}`, { as: viewer });
    expect(detail.logs.filter((l: Json) => l.event === 'escalated').map((l: Json) => l.message.split(':')[0])).toEqual([
      'Paged step 1 of 2',
      'Paged step 2 of 2',
      'Paged step 1 of 2 (round 2)',
      'Paged step 2 of 2 (round 2)',
    ]);
    expect(detail.logs.at(-1).event).toBe('escalation_exhausted');
    expect(detail).toMatchObject({ status: 'triggered', nextEscalationAt: null, escalation: null });
  });

  it('stops escalating once the alert is acknowledged', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]]);
    const alert = await openAlert(serviceId, 'Queue backlog');
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).escalation).toMatchObject({ steps: 2, next: { step: 1, loops: 0 } });
    const acked = await ok('POST', `/alerts/${alert.id}/ack`, { as: ana });
    expect(acked).toMatchObject({ status: 'acknowledged', acknowledgedBy: ana.id, nextEscalationAt: null });
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id]);
    expect((await ok('POST', `/alerts/${alert.id}/resolve`, { as: ana })).status).toBe('resolved');
  });

  it('cancels queued pages and re-pages the current step on early end, while deduplicating an open snooze', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]]);
    const alert = await openAlert(serviceId, 'Snoozed checkout');
    const [initial] = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
    await opsvorn.ctx.db.update(notifications).set({ scheduledAt: new Date(Date.now() + 2 * 60_000) }).where(eq(notifications.id, initial!.id));
    expect(await status('POST', `/alerts/${alert.id}/snooze`, { as: viewer, body: { minutes: 15 } })).toBe(403);
    expect(await status('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 0 } })).toBe(400);
    const snoozed = await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    expect(Date.parse(snoozed.snoozedUntil) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).snoozedUntil).toBe(snoozed.snoozedUntil);
    const list = await ok('GET', `/alerts?q=${encodeURIComponent('Snoozed checkout')}`, { as: viewer });
    expect(list.items[0].snoozedUntil).toBe(snoozed.snoozedUntil);
    const [held] = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.id, initial!.id));
    expect(held!.status).toBe('cancelled');
    expect((await openAlert(serviceId, 'Snoozed checkout')).dedupCount).toBe(1);
    await advance(alert.id);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).escalationStep).toBe(0);
    const resumed = await ok('POST', `/alerts/${alert.id}/unsnooze`, { as: ana });
    expect(resumed).toMatchObject({ snoozedUntil: null, escalationStep: 0 });
    const [fresh] = await opsvorn.ctx.db.select().from(notifications).where(and(eq(notifications.alertId, alert.id), eq(notifications.status, 'pending')));
    expect(fresh!.id).not.toBe(initial!.id);
    expect(fresh!.userId).toBe(ana.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
    const events = (await ok('GET', `/alerts/${alert.id}`, { as: viewer })).logs.filter((l: Json) => l.event.startsWith('snooz'));
    expect(events.map((l: Json) => l.event)).toEqual(['snoozed', 'snooze_ended']);
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 5 } });
    await ok('POST', `/alerts/${alert.id}/ack`, { as: ana });
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).snoozedUntil).toBeNull();
    expect((await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.id, fresh!.id)))[0]!.status).toBe('cancelled');
  });

  it('re-pages the current step when a snooze expires, then continues to the next step', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]]);
    const alert = await openAlert(serviceId, 'Expired snooze');
    await markPagesSent(alert.id);
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    await expireSnooze(alert.id);
    const detail = await ok('GET', `/alerts/${alert.id}`, { as: viewer });
    expect(detail).toMatchObject({ snoozedUntil: null, escalationStep: 0, escalation: { next: { step: 1, loops: 0 } } });
    expect(detail.logs.filter((l: Json) => l.event === 'snooze_ended')).toHaveLength(1);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id, ben.id]);
  });

  it('replaces an active snooze duration without paging or ending it in between', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]]);
    const alert = await openAlert(serviceId, 'Re-snoozed checkout');
    await markPagesSent(alert.id);
    const first = await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    const replaced = await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    expect(replaced.snoozedUntil).toBeTruthy();
    const extended = await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 30 } });
    expect(Date.parse(extended.snoozedUntil) - Date.parse(first.snoozedUntil)).toBeGreaterThan(14 * 60_000);
    expect(Date.parse(extended.snoozedUntil) - Date.parse(replaced.snoozedUntil)).toBeGreaterThan(14 * 60_000);
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id]);
    const detail = await ok('GET', `/alerts/${alert.id}`, { as: viewer });
    expect(detail.snoozedUntil).toBe(extended.snoozedUntil);
    expect(detail.logs.filter((l: Json) => l.event === 'snooze_ended')).toHaveLength(0);
    expect(detail.escalation.next).toEqual({ step: 0, loops: 0 });
    const shortened = await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 5 } });
    expect(Date.parse(shortened.snoozedUntil) - Date.parse(extended.snoozedUntil)).toBeLessThan(-24 * 60_000);
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id]);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).snoozedUntil).toBe(shortened.snoozedUntil);
    await ok('POST', `/alerts/${alert.id}/unsnooze`, { as: ana });
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
  });

  it('re-pages a single-step policy with no repeats after the snooze ends', async () => {
    const alert = await openAlert(await pagingService([[{ type: 'user', id: ana.id }]]), 'Single step snooze');
    await markPagesSent(alert.id);
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    await expireSnooze(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).logs.filter((l: Json) => l.event === 'escalation_exhausted')).toHaveLength(0);
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).logs.at(-1).event).toBe('escalation_exhausted');
  });

  it('re-pages the last step of a two-step policy instead of silently exhausting it', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }], [{ type: 'user', id: ben.id }]]);
    const alert = await openAlert(serviceId, 'Last step snooze');
    await markPagesSent(alert.id);
    await advance(alert.id);
    await markPagesSent(alert.id);
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ben, body: { minutes: 15 } });
    await expireSnooze(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ben.id, ben.id]);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).escalationStep).toBe(1);
    await advance(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ben.id, ben.id]);
  });

  it('revives an already exhausted policy and pages its last step again', async () => {
    const alert = await openAlert(await pagingService([[{ type: 'user', id: ana.id }]]), 'Exhausted snooze');
    await markPagesSent(alert.id);
    await advance(alert.id);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer }))).toMatchObject({ status: 'triggered', nextEscalationAt: null });
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    await expireSnooze(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ana.id]);
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).logs.filter((l: Json) => l.event === 'snooze_ended')).toHaveLength(1);
  });

  it('does not count a canceled pre-snooze page as a delivery when the replay reaches nobody', async () => {
    const user = await addUser('Nora', 'responder');
    const alert = await openAlert(await pagingService([[{ type: 'user', id: user.id }]]), 'Snoozed without coverage');
    const [initial] = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
    expect(initial!.status).toBe('pending');
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: user, body: { minutes: 15 } });
    const methods = await ok<Json[]>('GET', `/users/${user.id}/contact-methods`, { as: user });
    await ok('PATCH', `/contact-methods/${methods[0]!.id}`, { as: user, body: { enabled: false } });
    await expireSnooze(alert.id);
    const detail = await ok('GET', `/alerts/${alert.id}`, { as: viewer });
    expect(detail.logs.find((l: Json) => l.event === 'escalation_skipped')).toBeDefined();
    expect(detail.logs.find((l: Json) => l.event === 'escalation_exhausted').message).toContain('Nobody was paged');
  });

  it('re-pages whoever is on call when the snooze ends', async () => {
    const schedule = await ok('POST', '/schedules', { as: owner, body: {
      name: 'Snooze handoff', timezone: 'UTC', layers: [{ name: 'Daily', rotationType: 'daily', shiftLength: 1, startAt: minutesAgo(1), participants: [ana.id] }],
    } });
    const serviceId = await pagingService([[{ type: 'schedule', id: schedule.id }]]);
    const alert = await openAlert(serviceId, 'Handoff snooze');
    await markPagesSent(alert.id);
    await ok('POST', `/alerts/${alert.id}/snooze`, { as: ana, body: { minutes: 15 } });
    await ok('POST', `/schedules/${schedule.id}/overrides`, { as: ben, body: {
      type: 'replace', userId: ben.id, replacesUserId: ana.id, startAt: minutesAgo(1), endAt: minutesFromNow(60),
    } });
    await expireSnooze(alert.id);
    expect(await pagedUsers(alert.id)).toEqual([ana.id, ben.id]);
  });

  it('persists an expired snooze across a server restart and sends the fresh page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opsvorn-snooze-'));
    const hits: string[] = [];
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => { hits.push(body); res.writeHead(200).end('ok'); });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    let current: Awaited<ReturnType<typeof createOpsvorn>> | undefined;
    const start = () => createOpsvorn({ dataDir: dir, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    try {
      current = await start();
      const request = async (method: string, url: string, body: unknown, cookie?: string) => {
        const res = await current!.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string, headers: cookie ? { cookie } : {} });
        expect(res.statusCode).toBe(200);
        return res;
      };
      const setup = await request('POST', '/auth/setup', { name: 'Restart Owner', email: 'restart@example.com', password: 'restart-password' });
      const cookie = cookieOf(setup);
      const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
      const channel = (await request('POST', '/channels', { name: 'Restart receiver', type: 'webhook', config: { url } }, cookie)).json();
      const policy = (await request('POST', '/escalation-policies', { name: 'Restart policy', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'channel', id: channel.id }] }] }, cookie)).json();
      const service = (await request('POST', '/services', { name: 'Restart service', escalationPolicyId: policy.id }, cookie)).json();
      const alert = (await request('POST', '/alerts', { serviceId: service.id, summary: 'Restart snooze', dedupKey: 'restart-snooze' }, cookie)).json();
      expect(await dispatchOnce(current.ctx)).toBe(1);
      expect(hits).toHaveLength(1);
      await request('POST', `/alerts/${alert.id}/snooze`, { minutes: 15 }, cookie);
      const [late] = await current.ctx.db.insert(notifications).values({ kind: 'alert', alertId: alert.id, channelId: channel.id, scheduledAt: new Date() }).returning();
      expect(await dispatchOnce(current.ctx)).toBe(1);
      expect(hits).toHaveLength(1);
      expect((await current.ctx.db.select().from(notifications).where(eq(notifications.id, late!.id)))[0]!.status).toBe('cancelled');
      const [snooze] = await current.ctx.db.select().from(alertLogs).where(and(eq(alertLogs.alertId, alert.id), eq(alertLogs.event, 'snoozed')));
      const past = new Date(Date.now() - 1000);
      await current.ctx.db.update(alertLogs).set({ meta: { ...snooze!.meta, until: past.toISOString() } }).where(eq(alertLogs.id, snooze!.id));
      await current.ctx.db.update(alerts).set({ nextEscalationAt: past }).where(eq(alerts.id, alert.id));
      await current.close();
      current = undefined;
      current = await start();
      await escalationTick(current.ctx);
      expect(await dispatchOnce(current.ctx)).toBe(1);
      expect(hits).toHaveLength(2);
      expect(hits.map((hit) => JSON.parse(hit).alertId)).toEqual([alert.id, alert.id]);
      const rows = await current.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
      expect(rows.filter((row) => row.status === 'sent')).toHaveLength(2);
      expect(rows.filter((row) => row.status === 'cancelled')).toHaveLength(1);
    } finally {
      await current?.close();
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
      invalidateSettingsCache();
    }
  });

  it('skips browser push in quiet paging but still notifies email', async () => {
    const user = await addUser('Quinn', 'responder');
    const [push] = await opsvorn.ctx.db.insert(contactMethods).values({ userId: user.id, name: 'Browser', type: 'web_push', config: { endpoint: 'http://127.0.0.1:4179/push' } }).returning();
    const serviceId = await pagingService([[{ type: 'user', id: user.id }]]);
    await ok('PUT', `/paging/services/${serviceId}/settings`, { as: owner, body: { urgency: 'low' } });
    const alert = await openAlert(serviceId, 'Quiet browser push');
    const rows = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
    expect(rows.some((r) => r.contactMethodId === push!.id)).toBe(false);
    const email = (await ok<Json[]>('GET', `/users/${user.id}/contact-methods`, { as: user })).find((cm) => cm.type === 'email');
    expect(email).toBeDefined();
    expect(rows.some((r) => r.contactMethodId === email!.id)).toBe(true);
  });

  it('deduplicates repeated alerts while one is open', async () => {
    const serviceId = await pagingService([[{ type: 'user', id: ana.id }]]);
    const first = await openAlert(serviceId, 'Disk almost full');
    const again = await openAlert(serviceId, 'Disk almost full');
    expect(again).toMatchObject({ id: first.id, created: false, dedupCount: 1 });
    expect(await pagedUsers(first.id)).toEqual([ana.id]);
  });

  it('follows personal notification rules and their delays', async () => {
    const carol = await addUser('Carol', 'responder');
    const hook = await ok('POST', `/users/${carol.id}/contact-methods`, {
      as: carol,
      body: { name: 'Pager webhook', type: 'webhook', config: { url: 'https://hooks.example.com/carol' } },
    });
    const methods = await ok<Json[]>('GET', `/users/${carol.id}/contact-methods`, { as: carol });
    const email = methods.find((m) => m.type === 'email')!;
    await ok('POST', `/users/${carol.id}/notification-rules`, { as: carol, body: { contactMethodId: email.id, delayMinutes: 0 } });
    await ok('POST', `/users/${carol.id}/notification-rules`, { as: carol, body: { contactMethodId: hook.id, delayMinutes: 5 } });
    expect(await status('POST', `/users/${ana.id}/notification-rules`, { as: carol, body: { contactMethodId: hook.id, delayMinutes: 0 } })).toBe(403);

    const alert = await openAlert(await pagingService([[{ type: 'user', id: carol.id }]]), 'Payments latency');
    const rows = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
    const at = (id: string) => rows.find((n) => n.contactMethodId === id)!.scheduledAt.getTime();
    expect(rows).toHaveLength(2);
    expect(Math.round((at(hook.id) - at(email.id)) / 60_000)).toBe(5);
  });

  it('pages whoever is on call, honouring overrides', async () => {
    const schedule = await ok('POST', '/schedules', {
      as: owner,
      body: {
        name: 'Primary',
        timezone: 'UTC',
        layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: minutesAgo(24 * 60), participants: [ana.id] }],
      },
    });
    const serviceId = await pagingService([[{ type: 'schedule', id: schedule.id }]]);
    expect(await pagedUsers((await openAlert(serviceId, 'API errors')).id)).toEqual([ana.id]);
    const now = async () => (await ok<Json[]>('GET', '/oncall', { as: viewer })).find((s) => s.scheduleId === schedule.id);
    // Ana is the whole rotation, so there is no handoff to announce.
    expect(await now()).toMatchObject({ until: null });

    const override = { type: 'replace', userId: ben.id, replacesUserId: ana.id, startAt: minutesAgo(60), endAt: minutesFromNow(60) };
    expect(await status('POST', `/schedules/${schedule.id}/overrides`, { as: responder, body: override })).toBe(403);
    const created = await ok('POST', `/schedules/${schedule.id}/overrides`, { as: ben, body: override });
    expect(await pagedUsers((await openAlert(serviceId, 'Search errors')).id)).toEqual([ben.id]);
    expect(await now()).toMatchObject({ until: override.endAt });

    await ok('DELETE', `/overrides/${created.id}`, { as: ben });
    expect(await pagedUsers((await openAlert(serviceId, 'Cache errors')).id)).toEqual([ana.id]);
  });
});

describe('inbound integrations', () => {
  let token = '';
  let serviceId = '';

  beforeAll(async () => {
    serviceId = await pagingService([[{ type: 'user', id: ana.id }]]);
    const key = await ok('POST', `/services/${serviceId}/integration-keys`, { as: admin, body: { name: 'Generic webhook' } });
    expect(key.url).toContain(key.token);
    token = key.token;
  });

  const events = (opts: CallOptions & { method?: string; query?: string } = {}) =>
    call(opts.method ?? 'POST', `/integrations/${token}/events${opts.query ?? ''}`, opts);

  it('triggers, deduplicates, acknowledges and resolves by dedup key', async () => {
    const first = (await events({ body: { summary: 'Disk full on db-1', dedup_key: 'disk-db-1', severity: 'warn' } })).json();
    expect(first).toMatchObject({ created: true, dedupKey: 'disk-db-1' });
    const second = (await events({ body: { title: 'Disk full on db-1', dedup_key: 'disk-db-1' } })).json();
    expect(second).toMatchObject({ alertId: first.alertId, created: false });

    const [row] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, first.alertId));
    expect(row).toMatchObject({ severity: 'warning', dedupCount: 1, source: 'generic' });

    expect((await events({ body: { event_action: 'acknowledge', dedup_key: 'disk-db-1' } })).json()).toMatchObject({ matched: 1 });
    expect((await ok('GET', `/alerts/${first.alertId}`, { as: viewer })).status).toBe('acknowledged');
    expect((await events({ method: 'GET', query: '?action=resolve&dedup_key=disk-db-1' })).statusCode).toBe(200);
    expect((await ok('GET', `/alerts/${first.alertId}`, { as: viewer })).status).toBe('resolved');
  });

  it('accepts plain-text bodies', async () => {
    const res = await events({ body: 'CPU above 95% on web-3\nload average 12.4', headers: { 'content-type': 'text/plain' } });
    expect(res.statusCode).toBe(200);
    const alert = await ok('GET', `/alerts/${res.json().alertId}`, { as: viewer });
    expect(alert).toMatchObject({ summary: 'CPU above 95% on web-3', details: 'CPU above 95% on web-3\nload average 12.4' });
  });

  it('rejects unknown keys and malformed events', async () => {
    expect((await call('POST', '/integrations/not-a-real-key/events', { body: { summary: 'x' } })).statusCode).toBe(404);
    expect((await events({ body: { dedup_key: 'no-summary' } })).statusCode).toBe(400);
    expect((await events({ body: { action: 'explode', summary: 'x' } })).statusCode).toBe(400);
    expect((await events({ body: { action: 'resolve' } })).statusCode).toBe(400);
  });
});

describe('signed ack links', () => {
  const link = (payload: Json) => `/actions/${signToken({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }, opsvorn.ctx.secret)}`;

  it('confirms on GET and only acts on POST', async () => {
    const alert = await openAlert(await pagingService([[{ type: 'user', id: ana.id }]]), 'Login errors');
    const url = link({ a: 'ack', id: alert.id, u: ana.id });

    const confirm = await call('GET', url);
    expect(confirm.statusCode).toBe(200);
    expect(confirm.body).toContain('Acknowledge alert');
    expect((await ok('GET', `/alerts/${alert.id}`, { as: viewer })).status).toBe('triggered');

    expect((await call('POST', url)).statusCode).toBe(200);
    expect(await ok('GET', `/alerts/${alert.id}`, { as: viewer })).toMatchObject({ status: 'acknowledged', acknowledgedBy: ana.id });
  });

  it('rejects invalid, forged and expired links', async () => {
    expect((await call('GET', '/actions/not-a-token')).statusCode).toBe(400);
    expect((await call('POST', `/actions/${signToken({ a: 'ack', id: 1, u: null, exp: Math.floor(Date.now() / 1000) + 60 }, 'wrong-secret')}`)).statusCode).toBe(400);
    expect((await call('GET', link({ a: 'ack', id: 1, u: null, exp: Math.floor(Date.now() / 1000) - 1 }))).statusCode).toBe(400);
    expect((await call('GET', link({ a: 'ack', id: 999_999, u: null }))).statusCode).toBe(404);
  });
});

describe('private-location runners', () => {
  it('only serves runner traffic on the leader, where the job queue lives', async () => {
    const { token } = await ok<{ token: string }>('POST', '/locations', { as: admin, body: { id: 'eu-west', name: 'EU West' } });
    const poll = () => call('POST', '/runner/poll', { token, body: { waitMs: 0 } });
    const report = () => call('POST', '/runner/results', { token, body: { results: [{ jobId: 'stale', outcome: { status: 'up', latencyMs: 5 } }] } });

    // The test instance runs without the engine, so it never becomes the leader.
    expect((await poll()).statusCode).toBe(503);
    expect((await report()).statusCode).toBe(503);
    expect((await call('GET', '/health?leader=1')).statusCode).toBe(503);
    expect((await call('GET', '/health')).json()).toMatchObject({ ok: true, leader: false });

    const isLeader = opsvorn.ctx.isLeader;
    opsvorn.ctx.isLeader = () => true;
    try {
      expect((await poll()).json()).toMatchObject({ location: { id: 'eu-west' }, jobs: [] });
      expect((await report()).json()).toEqual({ accepted: 0, rejected: ['stale'] });
      expect((await call('GET', '/health?leader=1')).json()).toMatchObject({ ok: true, leader: true });
    } finally {
      opsvorn.ctx.isLeader = isLeader;
    }
  });

  it('keeps step screenshots only from the runner holding the check, and only images', async () => {
    const { token } = await ok<{ token: string }>('POST', '/locations', { as: admin, body: { id: 'ap-south', name: 'AP South' } });
    const { token: otherToken } = await ok<{ token: string }>('POST', '/locations', { as: admin, body: { id: 'sa-east', name: 'SA East' } });
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 7)]).toString('base64');
    const upload = (jobId: string, opts: { as?: string; ext?: 'jpg' | 'png'; base64?: string } = {}) =>
      call('POST', '/runner/artifacts', { token: opts.as ?? token, body: { jobId, ext: opts.ext ?? 'jpg', base64: opts.base64 ?? jpeg } });

    const isLeader = opsvorn.ctx.isLeader;
    opsvorn.ctx.isLeader = () => true;
    try {
      opsvorn.ctx.runners.enqueue('ap-south', { monitorId: '00000000-0000-4000-8000-00000000c0de', type: 'browser', name: 'Checkout', config: {}, timeoutMs: 30_000 });
      const { jobs } = await ok<{ jobs: Array<{ id: string }> }>('POST', '/runner/poll', { token, body: { waitMs: 0 } });
      const jobId = jobs[0]!.id;

      const res = await upload(jobId);
      expect(res.statusCode).toBe(200);
      const { name } = res.json() as { name: string };
      expect(name).toMatch(/\.jpg$/);
      expect((await opsvorn.ctx.artifacts.read(name))?.toString('base64')).toBe(jpeg);

      expect((await call('POST', '/runner/artifacts', { body: { jobId, ext: 'jpg', base64: jpeg } })).statusCode).toBe(401);
      expect((await upload(jobId, { as: otherToken })).statusCode).toBe(409); // another location's runner
      expect((await upload('not-a-job')).statusCode).toBe(409);
      expect((await upload(jobId, { ext: 'png' })).statusCode).toBe(400); // JPEG bytes named PNG
      expect((await upload(jobId, { base64: Buffer.from('<svg onload=alert(1)>....').toString('base64') })).statusCode).toBe(400);

      // One lease can't fill the artifact store.
      for (let i = 1; i < 200; i++) expect((await upload(jobId)).statusCode).toBe(200);
      expect((await upload(jobId)).statusCode).toBe(429);

      // Reporting the result ends the lease, and with it the uploads.
      const results = { results: [{ jobId, outcome: { status: 'up', latencyMs: 5 } }] };
      expect(await ok('POST', '/runner/results', { token, body: results })).toEqual({ accepted: 1, rejected: [] });
      expect((await upload(jobId)).statusCode).toBe(409);
    } finally {
      opsvorn.ctx.isLeader = isLeader;
    }
  });
});

describe('a private location that stops reporting', () => {
  it('no longer counts as up, but does not end an outage', async () => {
    await ok('POST', '/locations', { as: admin, body: { id: 'plant', name: 'Plant' } });
    const create = async (name: string, status: 'up' | 'down') => {
      const m = await ok('POST', '/monitors', {
        as: owner,
        body: { type: 'tcp', name, intervalSeconds: 60, failureThreshold: 1, locations: ['plant'], config: { host: 'db.plant.internal', port: 5432 } },
      });
      await ingestResult(opsvorn.ctx, { monitorId: m.id, locationId: 'plant', outcome: { status, latencyMs: 5, message: status === 'up' ? 'Connected' : 'Refused' } });
      return m.id as string;
    };
    const healthy = await create('Plant database', 'up');
    const failing = await create('Plant press', 'down');
    const started = new Date(Date.now() - 3_600_000);
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

    expect(await expireSilentMonitors(opsvorn.ctx, started, later(1))).toBe(0);
    // Just after a restart, silence says nothing about the runner.
    expect(await expireSilentMonitors(opsvorn.ctx, later(9), later(10))).toBe(0);
    await expireSilentMonitors(opsvorn.ctx, started, later(10));

    const after = await ok('GET', `/monitors/${healthy}`, { as: owner });
    expect(after).toMatchObject({ status: 'pending', lastMessage: 'No recent results from Plant. Check that its runner is still running.' });
    expect(Date.parse(after.lastCheckAt)).toBeLessThan(later(1).getTime());
    expect((await ok('GET', `/monitors/${failing}`, { as: owner })).status).toBe('down');

    await ingestResult(opsvorn.ctx, { monitorId: healthy, locationId: 'plant', outcome: { status: 'up', latencyMs: 5, message: 'Connected' }, at: later(11) });
    expect((await ok('GET', `/monitors/${healthy}`, { as: owner })).status).toBe('up');
  });
});

describe('public status pages', () => {
  it('lists maintenance in progress or coming up for the components on the page', async () => {
    const heartbeat = (name: string) =>
      ok('POST', '/monitors', { as: owner, body: { type: 'heartbeat', name, intervalSeconds: 3600, config: { graceSeconds: 60 } } });
    const shown = await heartbeat('Shown on page');
    const hidden = await heartbeat('Not on page');
    const page = await ok('POST', '/status-pages', {
      as: owner,
      body: { slug: 'maint-test', title: 'Maintenance test', published: true, components: [{ name: 'API', monitorIds: [shown.id] }] },
    });
    const componentId = page.components[0].id;
    const window = (title: string, body: Json) => ok('POST', '/maintenance', { as: owner, body: { title, monitorIds: [shown.id], ...body } });
    await window('Database failover', { strategy: 'manual' });
    const upgradeAt = minutesFromNow(120);
    await window('Network upgrade', { strategy: 'once', startsAt: upgradeAt, endsAt: minutesFromNow(180) });
    await window('Next quarter', { strategy: 'once', startsAt: minutesFromNow(30 * 24 * 60), endsAt: minutesFromNow(30 * 24 * 60 + 60) });
    await window('Unrelated', { strategy: 'once', monitorIds: [hidden.id], startsAt: minutesFromNow(60), endsAt: minutesFromNow(90) });
    // Daily, but the series only starts in three days.
    const seriesStart = minutesFromNow(3 * 24 * 60);
    await window('Nightly reindex', { strategy: 'recurring', cron: '0 3 * * *', durationMinutes: 30, startsAt: seriesStart });

    const res = await call('GET', '/public/status-pages/maint-test');
    expect(res.statusCode).toBe(200);
    const list = res.json().maintenance as Json[];
    expect(list.map((m) => m.title)).toEqual(['Database failover', 'Network upgrade', 'Nightly reindex']);
    expect(list[0]).toMatchObject({ status: 'in_progress', endsAt: null, componentIds: [componentId] });
    expect(list[1]).toMatchObject({ status: 'scheduled', startsAt: upgradeAt, componentIds: [componentId] });
    const reindex = list[2]!;
    expect(reindex.status).toBe('scheduled');
    expect(Date.parse(reindex.startsAt)).toBeGreaterThanOrEqual(Date.parse(seriesStart));
    expect(Date.parse(reindex.endsAt) - Date.parse(reindex.startsAt)).toBe(30 * 60_000);
  });
});
