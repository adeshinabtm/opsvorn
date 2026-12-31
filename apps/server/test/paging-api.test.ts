import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, contactMethods, notifications } from '../src/db/schema';
import { dispatchOnce } from '../src/engine/dispatcher';
import { processEscalation } from '../src/engine/escalation';
import { twilioSignature } from '../src/lib/crypto';
import { canaryTick } from '../src/paging/canary';
import { cascadeParent } from '../src/paging/cascade';
import { recordFailed } from '../src/paging/delivery';
import { replyTokenFor } from '../src/paging/interactive';
import { PRESETS } from '../src/paging/mapping';
import { grandfatherContactMethods } from '../src/paging/runtime';
import { slackSignature } from '../src/paging/slack';

type Json = Record<string, any>;
interface Account {
  id: string;
  name: string;
  email: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account;
  headers?: Record<string, string>;
}
interface Hit {
  path: string;
  form: Record<string, string>;
  json: Json | null;
  sid: string | null;
}

const BASE = 'http://opsvorn.test';
const TWILIO = { accountSid: 'AC00000000000000000000000000000000', authToken: 'twilio-auth-token', fromNumber: '+15550000000' };
const SLACK_SECRET = 'slack-signing-secret';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let fake: http.Server;
let fakeUrl: string;
const hits: Hit[] = [];
let sidSeq = 0;

let owner: Account;
let rita: Account;
let fay: Account;
let lena: Account;
let ritaPhone: Json;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/inbound/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: { ...(opts.as ? { cookie: opts.as.cookie } : {}), ...opts.headers },
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { body: { email, password } });
  return { id: user.id, name, email, cookie: cookieOf(res) };
}

/** A service whose escalation policy pages the given users in step 1. */
async function service(name: string, userIds: string[]): Promise<string> {
  const policy = await ok('POST', '/escalation-policies', {
    as: owner,
    body: { name: `${name} policy`, repeat: 0, steps: [{ delayMinutes: 5, targets: userIds.map((id) => ({ type: 'user', id })) }] },
  });
  return (await ok('POST', '/services', { as: owner, body: { name, escalationPolicyId: policy.id } })).id;
}

/** A service whose policy has one step per list of targets, 15 minutes apart. */
async function policyService(name: string, repeat: number, steps: Json[][]): Promise<string> {
  const policy = await ok('POST', '/escalation-policies', {
    as: owner,
    body: { name: `${name} policy`, repeat, steps: steps.map((targets) => ({ delayMinutes: 15, targets })) },
  });
  return (await ok('POST', '/services', { as: owner, body: { name, escalationPolicyId: policy.id } })).id;
}

const raise = (serviceId: string, summary: string, extra: Json = {}) =>
  ok('POST', '/alerts', { as: owner, body: { serviceId, summary, dedupKey: summary, ...extra } });

const alertRow = async (id: number) => (await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
const logs = async (id: number) => opsvorn.ctx.db.select().from(alertLogs).where(eq(alertLogs.alertId, id));
const logOf = async (id: number, event: string) => (await logs(id)).filter((l) => l.event === event).map((l) => l.message);
const notesFor = (alertId: number) => opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alertId));

/** Verify the number with the code received by the loopback Twilio stand-in. */
async function verifiedPhone(account: Account, phone: string, type: 'twilio_sms' | 'twilio_voice' = 'twilio_sms'): Promise<Json> {
  const cm = await ok('POST', `/users/${account.id}/contact-methods`, { as: account, body: { name: `Phone ${phone.slice(-4)}`, type, config: { phone } } });
  expect(cm.verification).toBe('unverified');
  const before = hits.length;
  const sent = await ok('POST', `/contact-methods/${cm.id}/send-verification`, { as: account });
  expect(sent).toMatchObject({ ok: true, sentTo: phone });
  const hit = hits.slice(before).find((h) => h.path.endsWith(type === 'twilio_voice' ? '/Calls.json' : '/Messages.json') && h.form.To === phone);
  const code = type === 'twilio_voice'
    ? /code is ((?:\d, ){5}\d)/.exec(hit?.form.Twiml ?? '')?.[1]?.replace(/\D/g, '')
    : /(\d{6})/.exec(hit?.form.Body ?? '')?.[1];
  expect(code).toBeDefined();
  const verified = await ok('POST', `/contact-methods/${cm.id}/verify`, { as: account, body: { code } });
  expect(verified.verification).toBe('verified');
  return verified;
}

/** Nothing listens there: tests look at what is queued, not at what arrives. */
const setSmtp = (host: string) => ok('PUT', '/settings', { as: owner, body: { smtp: { host, port: 9 } } });

/** Only page this contact method (no other methods at the same time). */
const onlyVia = (account: Account, cmId: string) => ok('POST', `/users/${account.id}/notification-rules`, { as: account, body: { contactMethodId: cmId, delayMinutes: 0 } });

function twilioPost(path: string, params: Record<string, string>, signature?: string) {
  const url = `/api/v1${path}`;
  return opsvorn.app.inject({
    method: 'POST',
    url,
    payload: new URLSearchParams(params).toString(),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': signature ?? twilioSignature(TWILIO.authToken, `${BASE}${url}`, params),
    },
  });
}

function slackPost(payload: Json, secret = SLACK_SECRET) {
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  return opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/integrations/slack/interactions',
    payload: raw,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': slackSignature(secret, ts, raw) },
  });
}

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = req.url ?? '';
      let json: Json | null = null;
      try {
        json = JSON.parse(body) as Json;
      } catch {
        json = null;
      }
      const twilio = path.includes('/2010-04-01/Accounts/');
      const sid = twilio ? `${path.endsWith('/Calls.json') ? 'CA' : 'SM'}${String(++sidSeq).padStart(32, '0')}` : null;
      hits.push({ path, form: Object.fromEntries(new URLSearchParams(body)), json, sid });
      if (twilio) {
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ sid }));
        return;
      }
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.OPSVORN_TWILIO_API_URL = fakeUrl;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: BASE, engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, name: 'Olive Owner', email: 'owner@example.com', cookie: cookieOf(res) };
  await ok('PUT', '/settings', { as: owner, body: { twilio: TWILIO } });
  rita = await addUser('Rita', 'responder');
  fay = await addUser('Fay', 'responder');
  lena = await addUser('Lena', 'responder');
  ritaPhone = await verifiedPhone(rita, '+15550001001');
});

afterAll(async () => {
  delete process.env.OPSVORN_TWILIO_API_URL;
  await opsvorn?.close();
  fake?.closeAllConnections();
  await new Promise((resolve) => fake?.close(resolve));
});

describe('routing rules API', () => {
  it('validates rules before saving them', async () => {
    const svc = await service('Rules check', [owner.id]);
    const bad = async (body: Json) => {
      const res = await call('POST', '/paging/rules', { as: owner, body });
      expect(res.statusCode).toBe(400);
      return res.json().error as string;
    };
    await bad({ name: 'No actions', actions: [] });
    expect(await bad({ name: 'Bad field', conditions: [{ field: 'bogus', op: 'equals', value: 'x' }], actions: [{ type: 'note', text: 'x' }] })).toMatch(/unknown field/);
    expect(await bad({ name: 'Bad op', conditions: [{ field: 'summary', op: 'within', value: 'x' }], actions: [{ type: 'note', text: 'x' }] })).toMatch(/time of day/);
    expect(await bad({ name: 'Bad regex', conditions: [{ field: 'summary', op: 'matches', value: '([' }], actions: [{ type: 'note', text: 'x' }] })).toMatch(/regular expression/);
    expect(await bad({ name: 'Bad extract', actions: [{ type: 'extract', source: 'summary', regex: '(', target: 'team' }] })).toMatch(/regular expression/);
    expect(await bad({ serviceId: svc, name: 'Service route', actions: [{ type: 'route', serviceId: svc }] })).toMatch(/Only global rules/);
    const asResponder = await call('POST', '/paging/rules', { as: rita, body: { name: 'Nope', actions: [{ type: 'note', text: 'x' }] } });
    expect(asResponder.statusCode).toBe(403);
  });

  it('creates, updates, reorders and deletes rules', async () => {
    const svc = await service('Rules CRUD', [owner.id]);
    const a = await ok('POST', '/paging/rules', {
      as: owner,
      body: { serviceId: svc, name: 'First', conditions: [{ field: 'severity', op: 'in', value: 'warning, info' }], actions: [{ type: 'set_urgency', urgency: 'low' }] },
    });
    expect(a.conditions[0].value).toEqual(['warning', 'info']);
    const b = await ok('POST', '/paging/rules', { as: owner, body: { serviceId: svc, name: 'Second', actions: [{ type: 'note', text: 'hello' }] } });
    expect(b.position).toBeGreaterThan(a.position);

    const patched = await ok('PATCH', `/paging/rules/${b.id}`, { as: owner, body: { enabled: false, continueAfter: true } });
    expect(patched).toMatchObject({ enabled: false, continueAfter: true, name: 'Second' });

    const { rules } = await ok('POST', '/paging/rules/reorder', { as: owner, body: { serviceId: svc, ids: [b.id, a.id] } });
    expect(rules.map((r: Json) => r.id)).toEqual([b.id, a.id]);
    const other = await service('Rules other', [owner.id]);
    expect((await call('POST', '/paging/rules/reorder', { as: owner, body: { serviceId: other, ids: [a.id] } })).statusCode).toBe(400);

    const listed = await ok('GET', `/paging/rules?scope=${svc}`, { as: rita });
    expect(listed.rules.map((r: Json) => r.name)).toEqual(['Second', 'First']);
    const everywhere = await ok('GET', '/paging/rules?scope=all', { as: rita });
    expect(everywhere.rules.filter((r: Json) => r.serviceId === svc).map((r: Json) => r.name)).toEqual(['Second', 'First']);
    expect((await ok('GET', '/paging/rules?scope=global', { as: rita })).rules.every((r: Json) => r.serviceId === null)).toBe(true);
    expect((await call('GET', '/paging/rules?scope=nope', { as: rita })).statusCode).toBe(400);
    await ok('DELETE', `/paging/rules/${a.id}`, { as: owner });
    await ok('DELETE', `/paging/rules/${b.id}`, { as: owner });
    expect((await ok('GET', `/paging/rules?scope=${svc}`, { as: owner })).rules).toEqual([]);
  });

  it('previews conditions against recent alerts and simulates a page', async () => {
    const svc = await service('Simulated', [owner.id]);
    await raise(svc, 'Disk 91% full on db-sim-1');
    await raise(svc, 'Checkout latency high (sim)');
    const preview = await ok('POST', '/paging/rules/preview', { as: owner, body: { serviceId: svc, conditions: [{ field: 'summary', op: 'contains', value: 'disk' }] } });
    expect(preview).toMatchObject({ matched: 1, total: 2 });
    expect(preview.examples[0].summary).toBe('Disk 91% full on db-sim-1');

    const rule = await ok('POST', '/paging/rules', {
      as: owner,
      body: { serviceId: svc, name: 'Disks are low urgency', conditions: [{ field: 'summary', op: 'matches', value: '^disk' }], actions: [{ type: 'set_urgency', urgency: 'low' }, { type: 'note', text: 'Check the volume dashboard' }] },
    });
    const sim = await ok('POST', '/paging/simulate', { as: rita, body: { serviceId: svc, summary: 'Disk 97% full on db-sim-2', severity: 'warning' } });
    const step = sim.steps.find((s: Json) => s.ruleId === rule.id);
    expect(step).toMatchObject({ matched: true, scope: 'service' });
    expect(sim.result).toMatchObject({ urgency: 'low', notes: ['Disks are low urgency: Check the volume dashboard'], serviceName: 'Simulated' });
    expect(typeof sim.outcome.pages).toBe('boolean');

    await ok('PUT', `/paging/services/${svc}/settings`, { as: owner, body: { supportHours: { timezone: 'Europe/London', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } } });
    const saturday = await ok('POST', '/paging/simulate', { as: rita, body: { serviceId: svc, summary: 'Disk 97% full on db-sim-2', severity: 'warning', at: '2026-12-12T03:00:00Z' } });
    expect(saturday.outcome).toEqual({
      pages: true,
      later: true,
      reason: 'Pages Simulated later: it is low urgency outside support hours (Mon–Fri 09:00–17:00 Europe/London): a quiet notification now, real paging from Mon 14 Dec 09:00 Europe/London if still open.',
    });
    await ok('DELETE', `/paging/rules/${rule.id}`, { as: owner });
  });
});

describe('routing at alert time', () => {
  it('re-routes alerts with a global rule and pages the destination on-call', async () => {
    const checkout = await service('Checkout', [owner.id]);
    const payments = await service('Payments', [rita.id]);
    const rule = await ok('POST', '/paging/rules', {
      as: owner,
      body: {
        name: 'Card problems go to payments',
        conditions: [{ field: 'summary', op: 'contains', value: 'card declines' }],
        actions: [{ type: 'route', serviceId: payments }, { type: 'set_severity', severity: 'high' }],
      },
    });
    const alert = await raise(checkout, 'Card declines spiking in EU');
    expect(alert).toMatchObject({ serviceId: payments, severity: 'high', created: true });
    expect((await logOf(alert.id, 'rerouted'))[0]).toContain('Re-routed from service "Checkout"');
    expect((await logOf(alert.id, 'routed'))[0]).toContain('Card problems go to payments');
    const paged = (await notesFor(alert.id)).map((n) => n.userId);
    expect(paged).toContain(rita.id);
    expect(paged).not.toContain(owner.id);

    const detail = await ok('GET', `/paging/alerts/${alert.id}`, { as: rita });
    expect(detail.decision).toMatchObject({ routedFrom: checkout, rules: [{ id: rule.id, scope: 'global' }] });
    await ok('DELETE', `/paging/rules/${rule.id}`, { as: owner });
  });

  it('drops, records and delays alerts without paging', async () => {
    const svc = await service('Noisy', [owner.id]);
    const add = (name: string, value: string, action: Json) =>
      ok('POST', '/paging/rules', { as: owner, body: { serviceId: svc, name, conditions: [{ field: 'summary', op: 'contains', value }], actions: [action] } });
    await add('Drop heartbeats', 'heartbeat', { type: 'suppress', mode: 'drop' });
    await add('Record flaky', 'flaky', { type: 'suppress', mode: 'record' });
    await add('Wait on slow', 'slow', { type: 'delay', minutes: 10 });

    const dropped = await raise(svc, 'Cron heartbeat late');
    expect(dropped).toMatchObject({ created: false, status: 'resolved' });
    expect((await logOf(dropped.id, 'suppressed'))[0]).toContain('Dropped by routing rule');
    expect(await notesFor(dropped.id)).toHaveLength(0);

    const recorded = await raise(svc, 'flaky integration test');
    expect(recorded.created).toBe(true);
    expect(await logOf(recorded.id, 'suppressed')).toHaveLength(1);
    expect(await notesFor(recorded.id)).toHaveLength(0);
    expect((await ok('GET', `/paging/alerts/${recorded.id}`, { as: owner })).state).toMatchObject({ suppressed: true });

    const delayed = await raise(svc, 'slow queries on reports');
    expect((await logOf(delayed.id, 'delayed'))[0]).toMatch(/^Paging waits 10 min/);
    expect(await notesFor(delayed.id)).toHaveLength(0);
    const next = (await alertRow(delayed.id)).nextEscalationAt!.getTime();
    expect(next - Date.now()).toBeGreaterThan(9 * 60_000);
  });

  it('groups related alerts under the first one and cascades acks', async () => {
    const svc = await service('Grouped', [owner.id]);
    const settings = await ok('PUT', `/paging/services/${svc}/settings`, { as: owner, body: { groupingMode: 'time', groupingWindowMinutes: 30 } });
    expect(settings).toMatchObject({ groupingMode: 'time', groupingWindowMinutes: 30 });
    const parent = await raise(svc, 'Database primary unreachable');
    const child = await raise(svc, 'API 5xx rate above 20%');
    expect((await notesFor(parent.id)).length).toBeGreaterThan(0);
    expect(await notesFor(child.id)).toHaveLength(0);
    expect((await logOf(child.id, 'grouped'))[0]).toContain(`Grouped into alert #${parent.id}`);
    const detail = await ok('GET', `/paging/alerts/${parent.id}`, { as: owner });
    expect(detail.children.map((c: Json) => c.id)).toEqual([child.id]);
    expect((await ok('GET', `/paging/alerts/${child.id}`, { as: owner })).parent).toMatchObject({ id: parent.id });
    const sample = await ok('POST', '/paging/simulate', { as: owner, body: { serviceId: svc, summary: 'Checkout latency above 2 s', severity: 'high' } });
    expect(sample.outcome).toMatchObject({ pages: false });
    expect(sample.outcome.reason).toContain(`Would be grouped into open alert #${parent.id}`);
    const itself = await ok('POST', '/paging/simulate', { as: owner, body: { alertId: parent.id } });
    expect(itself.outcome).toMatchObject({ pages: true, later: false });

    await ok('POST', `/alerts/${parent.id}/ack`, { as: owner });
    expect(await cascadeParent(opsvorn.ctx, parent.id, 'acknowledged')).toBe(1);
    expect((await alertRow(child.id)).status).toBe('acknowledged');
    await ok('POST', `/alerts/${parent.id}/resolve`, { as: owner });
    expect(await cascadeParent(opsvorn.ctx, parent.id, 'resolved')).toBe(1);
    expect((await alertRow(child.id)).status).toBe('resolved');
  });

  it('pages low-urgency alerts quietly outside support hours', async () => {
    const phone = await verifiedPhone(lena, '+15550003003');
    const svc = await service('Batch jobs', [lena.id]);
    const pad = (n: number) => String(n).padStart(2, '0');
    const h = (new Date().getUTCHours() + 2) % 24;
    await ok('PUT', `/paging/services/${svc}/settings`, {
      as: owner,
      body: { urgency: 'low', supportHours: { timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], start: `${pad(h)}:00`, end: `${pad((h + 1) % 24)}:00` } },
    });
    const alert = await raise(svc, 'Nightly export is late');
    expect((await logOf(alert.id, 'quiet_notified'))[0]).toMatch(new RegExp(`^Low urgency outside support hours .*paging resumes \\w{3} \\d{1,2} \\w{3} ${pad(h)}:00 UTC if still open → Lena`));
    const sent = await notesFor(alert.id);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.map((n) => n.contactMethodId)).not.toContain(phone.id);
    const next = (await alertRow(alert.id)).nextEscalationAt;
    expect(next?.getUTCHours()).toBe(h);
  });
});

describe('escalation steps that reach nobody', () => {
  /** A schedule whose only rotation starts in two days: nobody is on call until then. */
  const gapSchedule = (name: string) =>
    ok('POST', '/schedules', {
      as: owner,
      body: {
        name,
        timezone: 'UTC',
        layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), participants: [owner.id] }],
      },
    });
  it('moves past a coverage gap at once instead of waiting out the step delay', async () => {
    const gap = await gapSchedule('Gap rota');
    const svc = await policyService('Gap service', 0, [[{ type: 'schedule', id: gap.id }], [{ type: 'user', id: rita.id }]]);
    const alert = await raise(svc, 'Orders stuck in pending');
    expect((await notesFor(alert.id)).map((n) => n.userId)).toContain(rita.id);
    expect(await logOf(alert.id, 'escalation_skipped')).toEqual(['Nobody reached in step 1 of 2: nobody on call for "Gap rota". Moving on.']);
    expect((await logOf(alert.id, 'escalated'))[0]).toMatch(/^Paged step 2 of 2: Rita/);
    const row = await alertRow(alert.id);
    expect(row.escalationStep).toBe(1);
    expect(row.nextEscalationAt!.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    // Resolving cancels Rita's queued page so it doesn't join the batched SMS in the reply-code test.
    await ok('POST', `/alerts/${alert.id}/resolve`, { as: owner });
  });

  it('stops after every pass when the whole policy reaches nobody', async () => {
    const gap = await gapSchedule('Empty rota');
    const svc = await policyService('Empty service', 1, [[{ type: 'schedule', id: gap.id }]]);
    const alert = await raise(svc, 'Replica lag above 30 s');
    expect(await notesFor(alert.id)).toHaveLength(0);
    expect(await logOf(alert.id, 'escalation_skipped')).toHaveLength(2);
    expect((await logOf(alert.id, 'escalation_exhausted'))[0]).toMatch(/^Nobody was paged after 2 rounds/);
    expect((await alertRow(alert.id)).nextEscalationAt).toBeNull();
  });
});

describe('contact methods and replies', () => {
  it('preserves the verified destination when toggling a contact method, but rechecks a changed number', async () => {
    const user = await addUser('Emi', 'responder');
    const phone = await verifiedPhone(user, '+15550100105');
    const path = `/contact-methods/${phone.id}`;
    const disabled = await ok('PATCH', path, { as: user, body: { enabled: false } });
    expect(disabled).toMatchObject({ enabled: false, config: phone.config, verification: 'verified' });
    expect((await call('PATCH', path, { as: user, body: { config: {} } })).statusCode).toBe(400);
    const changed = await ok('PATCH', path, { as: user, body: { enabled: true, config: { phone: '+15550100106' } } });
    expect(changed).toMatchObject({ enabled: true, verification: 'unverified' });
  });

  it('requires verification before a phone can be paged', async () => {
    const cm = await ok('POST', `/users/${fay.id}/contact-methods`, { as: fay, body: { name: 'Unverified phone', type: 'twilio_sms', config: { phone: '+15550009999' } } });
    const canary = await call('POST', '/paging/canaries', { as: owner, body: { name: 'Too early', contactMethodId: cm.id } });
    expect(canary.statusCode).toBe(400);
    expect(canary.json().error).toMatch(/not verified/);
    await ok('POST', `/contact-methods/${cm.id}/send-verification`, { as: fay });
    const wrong = await call('POST', `/contact-methods/${cm.id}/verify`, { as: fay, body: { code: '000000' } });
    expect(wrong.statusCode).toBe(400);
    expect((await call('POST', `/contact-methods/${cm.id}/send-verification`, { as: rita })).statusCode).toBe(403);
    await ok('DELETE', `/contact-methods/${cm.id}`, { as: fay });
  });

  it('keeps phones added before verification existed paging, once', async () => {
    const otto = await addUser('Otto', 'responder');
    const [old] = await opsvorn.ctx.db
      .insert(contactMethods)
      .values({ userId: otto.id, name: 'Old phone', type: 'twilio_sms', config: { phone: '+15550004004' }, createdAt: new Date(Date.now() - 86_400_000) })
      .returning();
    const fresh = await ok('POST', `/users/${otto.id}/contact-methods`, { as: otto, body: { name: 'New phone', type: 'twilio_voice', config: { phone: '+15550004005' } } });
    const state = async () => Object.fromEntries((await ok<Json[]>('GET', `/users/${otto.id}/contact-methods`, { as: otto })).map((m) => [m.name, m.verification]));
    expect(await state()).toMatchObject({ 'Old phone': 'unverified', 'New phone': 'unverified' });

    expect(await grandfatherContactMethods(opsvorn.ctx)).toBe(1);
    expect(await state()).toMatchObject({ 'Old phone': 'verified', 'New phone': 'unverified' });
    await opsvorn.ctx.db.update(contactMethods).set({ verifiedAt: null }).where(eq(contactMethods.id, old!.id));
    expect(await grandfatherContactMethods(opsvorn.ctx)).toBe(0);
    expect(await state()).toMatchObject({ 'Old phone': 'unverified' });
    await ok('DELETE', `/contact-methods/${fresh.id}`, { as: otto });
  });

  it('acknowledges from an SMS reply code', async () => {
    await onlyVia(rita, ritaPhone.id);
    const svc = await service('SMS paged', [rita.id]);
    const alert = await raise(svc, 'Queue depth above 10k');
    const before = hits.length;
    await dispatchOnce(opsvorn.ctx);
    const sms = hits.slice(before).find((h) => h.form.To === ritaPhone.config.phone);
    const body = sms?.form.Body ?? '';
    // Rita may still have an unsent page from the re-route test; batched alerts get codes in claim order,
    // so read the code this alert got instead of assuming it came first.
    const code = (body.match(new RegExp(`Codes (?:\\d+=#\\d+ )*(\\d+)=#${alert.id}\\b`)) ?? body.match(/Reply (\d+)a to ack, \1c to close/))?.[1];
    expect(code, body).toMatch(/^\d+$/);
    expect(body).toMatch(/\d+a to ack/);

    const unsigned = await twilioPost('/twilio/sms', { From: '+15550001001', Body: `${code}a` }, 'bad');
    expect(unsigned.statusCode).toBe(403);
    const stranger = await twilioPost('/twilio/sms', { From: '+15550007777', Body: `${code}a` });
    expect(stranger.body).toContain('not registered with Opsvorn');
    const reply = await twilioPost('/twilio/sms', { From: '+15550001001', Body: `${code}a` });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toContain(`<Message>Alert #${alert.id} acknowledged`);
    expect((await alertRow(alert.id)).status).toBe('acknowledged');
    const again = await twilioPost('/twilio/sms', { From: '+15550001001', Body: `${code}a` });
    expect(again.body).toContain('already acknowledged');
  });

  it.each(['keypad', 'no-answer'])('escalates a voice page via %s, then stops on the backup’s 4', async (reason) => {
    const missed = reason === 'no-answer';
    const primary = await addUser(missed ? 'Ari' : 'Noa', 'responder');
    const backup = await addUser(missed ? 'Lee' : 'Kai', 'responder');
    const first = await verifiedPhone(primary, missed ? '+15550100103' : '+15550100101', 'twilio_voice');
    const second = await verifiedPhone(backup, missed ? '+15550100104' : '+15550100102', 'twilio_voice');
    if (missed) {
      // Leave no alternative contact method: only the service policy can reach the backup.
      const methods = await ok<Json[]>('GET', `/users/${primary.id}/contact-methods`, { as: primary });
      const email = methods.find((m) => m.type === 'email')!;
      await ok('PATCH', `/contact-methods/${email.id}`, { as: primary, body: { enabled: false } });
    }
    await onlyVia(primary, first.id);
    await onlyVia(backup, second.id);
    const policy = await ok('POST', '/escalation-policies', {
      as: owner,
      body: { name: `Call tree ${reason}`, repeat: 1, steps: [primary, backup].map((user) => ({ delayMinutes: 5, targets: [{ type: 'user', id: user.id }] })) },
    });
    const svc = await ok('POST', '/services', { as: owner, body: { name: `Voice paging ${reason}`, escalationPolicyId: policy.id } });
    const alert = await raise(svc.id, 'API unreachable');
    const nextCall = async (to: string, callStatus: 'answered' | 'no-answer') => {
      const before = hits.length;
      await dispatchOnce(opsvorn.ctx);
      const calls = hits.slice(before).filter((h) => h.path.endsWith('/Calls.json'));
      expect(calls).toHaveLength(1);
      const { form, sid } = calls[0]!;
      expect(form).toMatchObject({ From: TWILIO.fromNumber, To: to, StatusCallback: `${BASE}/api/v1/twilio/status` });
      expect(form.Twiml).toContain('Opsvorn');
      expect(form.Twiml).toContain('API unreachable');
      expect(form.Twiml).toContain('Press 4 to acknowledge');
      const action = /<Gather [^>]*action="([^"]+)"/.exec(form.Twiml!)?.[1] ?? '';
      expect(action.startsWith(`${BASE}/api/v1/twilio/voice?token=`)).toBe(true);
      const status = await twilioPost('/twilio/status', { CallSid: sid!, CallStatus: callStatus });
      expect(status.json()).toMatchObject({ updated: 1 });
      return (Digits: string, signature?: string) => twilioPost(action.slice(`${BASE}/api/v1`.length), { CallSid: sid!, To: to, Digits }, signature);
    };

    const pressPrimary = await nextCall(first.config.phone, missed ? 'no-answer' : 'answered');
    if (missed) {
      expect((await logOf(alert.id, 'delivery'))[0]).toContain('not delivered (no-answer)');
      await processEscalation(opsvorn.ctx, alert.id);
      expect(await notesFor(alert.id)).toHaveLength(1);
      await opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: new Date(Date.now() - 1000) }).where(eq(alerts.id, alert.id));
      await processEscalation(opsvorn.ctx, alert.id);
      await processEscalation(opsvorn.ctx, alert.id);
    } else {
      expect((await pressPrimary('4', 'invalid')).statusCode).toBe(403);
      expect((await pressPrimary('1')).body).toContain('API unreachable');
      expect((await pressPrimary('8')).body).toContain('Alert escalated');
    }
    const pressBackup = await nextCall(second.config.phone, 'answered');
    expect((await pressBackup('4')).body).toContain('Alert acknowledged');
    expect(await alertRow(alert.id)).toMatchObject({ status: 'acknowledged', acknowledgedBy: backup.id, nextEscalationAt: null });
    expect(await logOf(alert.id, 'acknowledged')).toEqual([`Acknowledged by ${backup.name} by phone`]);
    await processEscalation(opsvorn.ctx, alert.id);
    expect((await notesFor(alert.id)).map((n) => n.userId).sort()).toEqual([primary.id, backup.id].sort());
  });

  it('falls back to the next contact method when Twilio reports a failed SMS', async () => {
    const phone = await verifiedPhone(fay, '+15550002002');
    await onlyVia(fay, phone.id);
    const svc = await service('Fallback', [fay.id]);
    const alert = await raise(svc, 'Payment webhooks failing');
    const before = hits.length;
    await dispatchOnce(opsvorn.ctx);
    const sms = hits.slice(before).find((h) => h.form.To === '+15550002002');
    expect(sms?.sid).toBeTruthy();

    const forged = await twilioPost('/twilio/status', { MessageSid: sms!.sid!, MessageStatus: 'undelivered' }, 'forged');
    expect(forged.statusCode).toBe(403);
    await setSmtp('127.0.0.1');
    const res = await twilioPost('/twilio/status', { MessageSid: sms!.sid!, MessageStatus: 'undelivered', ErrorCode: '30003' });
    await setSmtp('');
    expect(res.json()).toEqual({ ok: true, updated: 1 });
    expect((await logOf(alert.id, 'delivery'))[0]).toBe('SMS to Fay: not delivered (undelivered, Twilio error 30003)');
    expect((await logOf(alert.id, 'fallback'))[0]).toMatch(/falling back to Email/);
    const emailCm = (await ok('GET', `/users/${fay.id}/contact-methods`, { as: fay })).find((c: Json) => c.type === 'email');
    const queued = (await notesFor(alert.id)).filter((n) => n.contactMethodId === emailCm.id);
    expect(queued).toHaveLength(1);
    const detail = await ok('GET', `/paging/alerts/${alert.id}`, { as: fay });
    expect(detail.deliveries.some((d: Json) => d.status === 'failed' && d.provider === 'twilio_sms')).toBe(true);
  });

  it('does not fall back to browser push when a quiet email page fails', async () => {
    const user = await addUser('Quietpush', 'responder');
    const [push] = await opsvorn.ctx.db.insert(contactMethods).values({ userId: user.id, name: 'Browser', type: 'web_push', config: { endpoint: `${fakeUrl}/push/quiet` } }).returning();
    const email = (await ok<Json[]>('GET', `/users/${user.id}/contact-methods`, { as: user })).find((cm) => cm.type === 'email')!;
    const svc = await service('Quiet push fallback', [user.id]);
    await ok('PUT', `/paging/services/${svc}/settings`, { as: owner, body: { urgency: 'low' } });
    await setSmtp('127.0.0.1');
    try {
      const alert = await raise(svc, 'Quiet email failed');
      const rows = await notesFor(alert.id);
      expect(rows.map((n) => n.contactMethodId)).toEqual([email.id]);
      await recordFailed(opsvorn.ctx, { rows, type: 'email', contactMethodId: email.id, channelId: null, userId: user.id, alertIds: [alert.id] }, 'synthetic email failure', true);
      expect((await notesFor(alert.id)).some((n) => n.contactMethodId === push!.id)).toBe(false);
      expect((await logOf(alert.id, 'fallback'))[0]).toMatch(/no other working contact method/);
    } finally {
      await setSmtp('');
    }
  });

  it('ties each receipt of a bundled page to the notification of its own alert', async () => {
    const phone = await verifiedPhone(fay, '+15550002009');
    await onlyVia(fay, phone.id);
    const svc = await service('Bundled', [fay.id]);
    const raised = [await raise(svc, 'Queue depth high'), await raise(svc, 'Consumer lag high')];
    const before = hits.length;
    await dispatchOnce(opsvorn.ctx);
    expect(hits.slice(before).filter((h) => h.form.To === '+15550002009')).toHaveLength(1);
    for (const alert of raised) {
      const own = (await notesFor(alert.id)).filter((n) => n.contactMethodId === phone.id).map((n) => n.id);
      const { deliveries } = await ok('GET', `/paging/alerts/${alert.id}`, { as: fay });
      const receipts = deliveries.filter((d: Json) => d.provider === 'twilio_sms');
      expect(receipts).toHaveLength(1);
      expect(own).toContain(receipts[0].notificationId);
    }
  });

  it('acknowledges from a signed Slack button', async () => {
    await ok('PUT', '/paging/settings', { as: owner, body: { slackSigningSecret: SLACK_SECRET } });
    expect(await ok('PUT', `/paging/identities/${rita.id}`, { as: rita, body: { slack: 'u012ab3cd' } })).toEqual({ slack: 'U012AB3CD' });
    expect((await call('PUT', `/paging/identities/${owner.id}`, { as: owner, body: { slack: 'U012AB3CD' } })).statusCode).toBe(409);
    const svc = await service('Slack paged', [rita.id]);
    const alert = await raise(svc, 'Search index lagging');
    const payload = (user: string) => ({ type: 'block_actions', user: { id: user }, actions: [{ action_id: 'opsvorn_ack', value: `ack:${alert.id}` }] });

    expect((await slackPost(payload('U012AB3CD'), 'wrong-secret')).statusCode).toBe(401);
    const unknown = await slackPost(payload('U999999'));
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toMatchObject({ response_type: 'ephemeral' });
    expect((await alertRow(alert.id)).status).toBe('triggered');

    const res = await slackPost(payload('U012AB3CD'));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    const row = await alertRow(alert.id);
    expect(row).toMatchObject({ status: 'acknowledged', acknowledgedBy: rita.id });
  });
});

describe('contact methods this workspace cannot deliver through', () => {
  const EMAIL_OFF = 'Email is not set up for this workspace';
  const webhook = (account: Account, name: string) =>
    ok('POST', `/users/${account.id}/contact-methods`, { as: account, body: { name, type: 'webhook', config: { url: `${fakeUrl}/hook/${name}` } } });
  const methodsOf = (account: Account) => ok<Json[]>('GET', `/users/${account.id}/contact-methods`, { as: account });
  const steps = (...users: Account[]) => users.map((u) => [{ type: 'user', id: u.id }]);
  let emma: Account; // only has her sign-up address

  beforeAll(async () => {
    emma = await addUser('Emma', 'responder');
  });

  it('says so on the contact method and in the provider list', async () => {
    expect((await methodsOf(emma)).map((m) => [m.type, m.issue])).toEqual([['email', EMAIL_OFF]]);
    const providers = await ok<Json[]>('GET', '/providers', { as: emma });
    const issue = (type: string) => providers.find((p) => p.type === type)!.issue;
    expect([issue('email'), issue('twilio_sms'), issue('webhook')]).toEqual([EMAIL_OFF, null, null]);
    expect((await ok('GET', '/paging/overview', { as: owner })).setup.find((i: Json) => i.id === 'email')).toMatchObject({ done: false });
  });

  it('pages the next step at once instead of waiting on someone it cannot reach', async () => {
    const webb = await addUser('Webb', 'responder');
    await webhook(webb, 'webb');
    const svc = await policyService('Unreachable first', 1, steps(emma, webb));
    const alert = await raise(svc, 'Certificate expired');
    expect(await logOf(alert.id, 'escalation_skipped')).toEqual([`Nobody reached in step 1 of 2: Emma can't be reached (${EMAIL_OFF}). Moving on.`]);
    const rows = await notesFor(alert.id);
    expect(rows.find((n) => n.userId === emma.id)).toMatchObject({ status: 'failed', attempts: 0, error: EMAIL_OFF });
    expect(rows.filter((n) => n.userId === webb.id).map((n) => n.status).sort()).toEqual(['failed', 'pending']);
    // The policy repeats once, so step 1 comes next.
    expect((await ok('GET', `/alerts/${alert.id}`, { as: emma })).escalation).toMatchObject({ steps: 2, next: { step: 0, loops: 1 } });
    await ok('POST', `/alerts/${alert.id}/resolve`, { as: owner });
  });

  it("gives an unusable method's turn to one that works", async () => {
    const hugo = await addUser('Hugo', 'responder');
    const hook = await webhook(hugo, 'hugo');
    const [email] = await methodsOf(hugo);
    await ok('POST', `/users/${hugo.id}/notification-rules`, { as: hugo, body: { contactMethodId: email!.id, delayMinutes: 0 } });
    await ok('POST', `/users/${hugo.id}/notification-rules`, { as: hugo, body: { contactMethodId: hook.id, delayMinutes: 10 } });
    const alert = await raise(await service('Email first', [hugo.id]), 'Payouts delayed');
    const page = (await notesFor(alert.id)).find((n) => n.contactMethodId === hook.id)!;
    expect(page.status).toBe('pending');
    expect(page.scheduledAt.getTime() - Date.now()).toBeLessThan(1000);
    await ok('POST', `/alerts/${alert.id}/resolve`, { as: owner });
  });

  it('gives up on the first attempt when email was disconnected after the page was queued', async () => {
    await setSmtp('127.0.0.1');
    const alert = await raise(await service('Email only', [emma.id]), 'Invoices stuck');
    await setSmtp('');
    await dispatchOnce(opsvorn.ctx);
    expect((await notesFor(alert.id)).map((n) => [n.status, n.attempts])).toEqual([['failed', 1]]);
    const failures = await logOf(alert.id, 'notification_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).not.toMatch(/will retry/);
    expect((await logOf(alert.id, 'fallback'))[0]).toMatch(/no other working contact method/);
  });

  it('remembers a successful test until the destination changes', async () => {
    const iris = await addUser('Iris', 'responder');
    const hook = await webhook(iris, 'iris');
    const verifiedAt = async () => (await methodsOf(iris)).find((m) => m.id === hook.id)!.verifiedAt;
    expect(await verifiedAt()).toBeNull();
    await ok('POST', `/contact-methods/${hook.id}/test`, { as: iris });
    expect(await verifiedAt()).toBeTruthy();
    await ok('PATCH', `/contact-methods/${hook.id}`, { as: iris, body: { name: 'Laptop', config: { url: `${fakeUrl}/hook/iris` } } });
    expect(await verifiedAt()).toBeTruthy();
    await ok('PATCH', `/contact-methods/${hook.id}`, { as: iris, body: { config: { url: `${fakeUrl}/hook/iris-new` } } });
    expect(await verifiedAt()).toBeNull();
  });
});

describe('paging canaries', () => {
  let channelId: string;
  let canaryId: string;

  const runs = async () => (await ok('GET', `/paging/canaries/${canaryId}/runs`, { as: owner })).runs as Json[];

  it('delivers a scheduled test page to a channel', async () => {
    channelId = (await ok('POST', '/channels', { as: owner, body: { name: 'Canary hook', type: 'webhook', config: { url: `${fakeUrl}/hook/canary` } } })).id;
    const canary = await ok('POST', '/paging/canaries', { as: owner, body: { name: 'Webhook canary', channelId } });
    canaryId = canary.id;
    expect(canary).toMatchObject({ intervalMinutes: 60, confirm: 'delivery', failureThreshold: 2 });
    await canaryTick(opsvorn.ctx, new Date(Date.now() + 1000));
    const before = hits.length;
    await dispatchOnce(opsvorn.ctx);
    expect(hits.slice(before).some((h) => h.path === '/hook/canary')).toBe(true);
    expect((await runs())[0]).toMatchObject({ status: 'delivered', provider: 'webhook' });
    const health = await ok('GET', '/paging/health', { as: rita });
    expect(health.canaries.find((c: Json) => c.id === canaryId)).toMatchObject({ lastStatus: 'delivered' });
  });

  it('waits for a person to confirm in confirm mode', async () => {
    await ok('PATCH', `/paging/canaries/${canaryId}`, { as: owner, body: { confirm: 'confirm' } });
    await ok('POST', `/paging/canaries/${canaryId}/run`, { as: owner });
    const before = hits.length;
    await dispatchOnce(opsvorn.ctx);
    const hook = hits.slice(before).find((h) => h.path === '/hook/canary');
    const confirmUrl = String(hook?.json?.confirmUrl ?? '');
    expect(confirmUrl).toMatch(/^http:\/\/opsvorn\.test\/api\/v1\/paging\/canary\/confirm\//);
    expect((await runs())[0]).toMatchObject({ status: 'delivered', confirmedAt: null });

    const path = confirmUrl.slice(BASE.length);
    expect((await call('GET', path)).body).toContain('Confirm receipt');
    expect((await call('GET', `${path}x`)).statusCode).toBe(400);
    const confirmed = await call('POST', path);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).toContain('Thank you');
    expect((await runs())[0]).toMatchObject({ status: 'confirmed' });
  });

  it('raises a paging health alert when the canary fails and resolves it on recovery', async () => {
    await ok('PATCH', `/paging/canaries/${canaryId}`, { as: owner, body: { confirm: 'delivery', failureThreshold: 1 } });
    const hook = { url: `${fakeUrl}/hook/canary` };
    await ok('PATCH', `/channels/${channelId}`, { as: owner, body: { enabled: false, config: hook } });
    const { run } = await ok('POST', `/paging/canaries/${canaryId}/run`, { as: owner });
    expect(run).toMatchObject({ status: 'failed' });
    expect(run.error).toMatch(/disabled/);
    const [health] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `paging:canary:${canaryId}`));
    expect(health).toMatchObject({ status: 'triggered', severity: 'critical', source: 'paging-health' });
    expect(health!.summary).toContain('Paging canary "Webhook canary" is failing');

    await ok('PATCH', `/channels/${channelId}`, { as: owner, body: { enabled: true, config: hook } });
    await ok('POST', `/paging/canaries/${canaryId}/run`, { as: owner });
    await dispatchOnce(opsvorn.ctx);
    expect((await runs())[0]).toMatchObject({ status: 'delivered' });
    expect((await alertRow(health!.id)).status).toBe('resolved');
  });

  it('times out runs that never arrive', async () => {
    await ok('PATCH', `/paging/canaries/${canaryId}`, { as: owner, body: { failureThreshold: 5 } });
    await ok('POST', `/paging/canaries/${canaryId}/run`, { as: owner });
    await opsvorn.ctx.db.update(notifications).set({ status: 'cancelled' }).where(and(eq(notifications.kind, 'canary'), eq(notifications.status, 'pending')));
    await canaryTick(opsvorn.ctx, new Date(Date.now() + 301_000));
    const [latest] = await runs();
    expect(latest).toMatchObject({ status: 'timeout' });
    expect(latest!.error).toMatch(/Not delivered within 300s/);
  });
});

describe('inbound sources', () => {
  it('maps Datadog webhooks into alerts and resolves them', async () => {
    const svc = await service('Datadog paged', [owner.id]);
    const source = await ok('POST', '/paging/sources', { as: owner, body: { serviceId: svc, name: 'Datadog prod', preset: 'datadog' } });
    expect(source.url).toBe(`${BASE}/api/v1/integrations/${source.token}/events`);
    const path = source.url.slice(BASE.length);
    const sample = PRESETS.datadog.sample as Json;

    const first = await ok('POST', path, { body: sample });
    expect(first).toMatchObject({ ok: true, action: 'trigger', created: true, severity: 'critical', dedupKey: 'datadog:c0ffee1234' });
    const row = await alertRow(first.alertId);
    expect(row).toMatchObject({ serviceId: svc, summary: '[Triggered] High error rate on checkout-api', source: 'datadog' });
    expect(row.meta).toMatchObject({ monitorId: '48213977' });

    const resolved = await ok('POST', path, { body: { ...sample, alert_transition: 'Recovered' } });
    expect(resolved).toMatchObject({ action: 'resolve', matched: 1 });
    expect((await alertRow(first.alertId)).status).toBe('resolved');

    const test = await ok('POST', `/paging/sources/${source.id}/test`, { as: owner });
    expect(test).toMatchObject({ ok: true, action: 'trigger', created: true });
    const listed = (await ok('GET', '/paging/sources', { as: owner })).sources.find((s: Json) => s.id === source.id);
    expect(listed).toMatchObject({ received: 3, preset: 'datadog', custom: false });
    expect(listed.samples.length).toBeGreaterThan(0);
    expect((await ok('GET', '/paging/sources', { as: (await addUser('Vic', 'viewer')) })).sources.find((s: Json) => s.id === source.id).token).toBe('');
  });

  it('resolves alerts that a routing rule moved to another service', async () => {
    const from = await service('Datadog shared', [owner.id]);
    const to = await service('Web team', [rita.id]);
    const rule = await ok('POST', '/paging/rules', {
      as: owner,
      body: { name: 'Web alerts', conditions: [{ field: 'meta.tags', op: 'contains', value: 'service:web' }], actions: [{ type: 'route', serviceId: to }] },
    });
    const source = await ok('POST', '/paging/sources', { as: owner, body: { serviceId: from, name: 'Datadog shared', preset: 'datadog' } });
    const path = source.url.slice(BASE.length);
    const event = { ...(PRESETS.datadog.sample as Json), aggreg_key: 'web-latency', title: '[Triggered] Web latency', tags: 'env:prod,service:web' };
    const first = await ok('POST', path, { body: event });
    expect((await alertRow(first.alertId)).serviceId).toBe(to);
    const resolved = await ok('POST', path, { body: { ...event, alert_transition: 'Recovered' } });
    expect(resolved).toMatchObject({ action: 'resolve', matched: 1 });
    expect((await alertRow(first.alertId)).status).toBe('resolved');
    await ok('DELETE', `/paging/rules/${rule.id}`, { as: owner });
  });

  it('previews mappings and rejects payloads they cannot use', async () => {
    const preview = await ok('POST', '/paging/sources/preview', { as: rita, body: { preset: 'sentry', body: PRESETS.sentry.sample } });
    expect(preview).toMatchObject({ ok: true, event: { severity: 'high', dedupKey: 'sentry:4210951562' } });
    const failing = await ok('POST', '/paging/sources/preview', { as: rita, body: { mapping: { summary: '{{title}}' }, body: { other: 1 } } });
    expect(failing.ok).toBe(false);

    const svc = await service('Custom paged', [owner.id]);
    const custom = await ok('POST', '/paging/sources', { as: owner, body: { serviceId: svc, name: 'ETL', preset: 'custom', mapping: { summary: '{{job.title}}', dedupKey: 'etl:{{job.id}}' } } });
    const res = await call('POST', custom.url.slice(BASE.length), { body: { job: { id: 7 } } });
    expect(res.statusCode).toBe(400);
    const ok2 = await ok('POST', custom.url.slice(BASE.length), { body: { job: { id: 7, title: 'ETL step 3 failed' } } });
    expect(ok2).toMatchObject({ created: true, dedupKey: 'etl:7', summary: 'ETL step 3 failed' });
  });

  it('turns inbound email into alerts and acts on email replies', async () => {
    const svc = await service('Mail paged', [owner.id]);
    await ok('PUT', '/paging/settings', { as: owner, body: { inboundDomain: 'in.opsvorn.test' } });
    const settings = await ok('GET', '/paging/settings', { as: owner });
    const inbound = `/inbound/email/${settings.inboundToken}`;
    const source = await ok('POST', '/paging/sources', { as: owner, body: { serviceId: svc, name: 'Backups', preset: 'email' } });
    expect(source.email).toMatch(/^src-[0-9a-f]+@in\.opsvorn\.test$/);

    const created = await ok('POST', inbound, { body: { from: 'cron@example.com', to: source.email, subject: 'ALERT: Nightly backup failed on db-prod-02', text: 'Exit code 2' } });
    expect(created.outcomes).toHaveLength(1);
    expect(created.outcomes[0]).toMatchObject({ kind: 'alert', ok: true });
    const alertId = created.outcomes[0].alertId as number;
    expect(created.outcomes[0].message).toBe(`Created alert #${alertId}`);

    const ignored = await ok('POST', inbound, { body: { from: 'x@example.com', to: 'nobody@in.opsvorn.test', subject: 'hi', text: 'hi' } });
    expect(ignored.outcomes[0]).toMatchObject({ kind: 'ignored', ok: false });

    const ownerEmail = (await ok('GET', `/users/${owner.id}/contact-methods`, { as: owner })).find((c: Json) => c.type === 'email');
    const token = await replyTokenFor(opsvorn.ctx, { alertId, userId: owner.id, contactMethodId: ownerEmail.id });
    const replyTo = `r-${token}@in.opsvorn.test`;
    const autoReply = await ok('POST', inbound, { body: { from: 'owner@example.com', to: replyTo, subject: 'Automatic reply: away', text: 'ack' } });
    expect(autoReply.outcomes[0]).toMatchObject({ kind: 'ignored', message: 'Automatic reply ignored' });
    const spoofed = await ok('POST', inbound, { body: { from: 'mallory@example.com', to: replyTo, subject: 'Re: alert', text: 'ack' } });
    expect(spoofed.outcomes[0]).toMatchObject({ kind: 'reply', ok: false });
    expect((await alertRow(alertId)).status).toBe('triggered');
    const reply = await ok('POST', inbound, { body: { from: 'Olive <owner@example.com>', to: replyTo, subject: 'Re: alert', text: 'ack\n\nOn Mon Opsvorn wrote:\n> resolve' } });
    expect(reply.outcomes[0]).toMatchObject({ kind: 'reply', ok: true, message: `Alert #${alertId} acknowledged` });
    expect((await alertRow(alertId)).status).toBe('acknowledged');

    const direct = await ok('POST', `/inbound/email/${source.token}`, { body: { from: 'cron@example.com', to: 'anything@example.com', subject: 'RESOLVED: Nightly backup failed on db-prod-02', text: '' } });
    expect(direct.outcomes[0]).toMatchObject({ kind: 'alert', ok: true });
    expect((await alertRow(alertId)).status).toBe('resolved');

    expect((await call('POST', '/inbound/email/not-a-token', { body: { from: 'a@b.co', to: 'x@y.z', subject: 's' } })).statusCode).toBe(404);
    await ok('PUT', '/paging/settings', { as: owner, body: { mailgunSigningKey: 'mg-key' } });
    const forged = await call('POST', inbound, { body: { sender: 'a@b.co', recipient: source.email, 'body-plain': 'x', timestamp: '1', token: 't', signature: 'f'.repeat(64) } });
    expect(forged.statusCode).toBe(401);
    const unsigned = await call('POST', inbound, { body: { from: 'cron@example.com', to: source.email, subject: 'Nightly backup failed on db-prod-02', text: '' } });
    expect(unsigned.statusCode).toBe(401);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', 'mg-key').update(`${timestamp}mg-token`).digest('hex');
    const signed = await ok('POST', inbound, { body: { sender: 'cron@example.com', recipient: source.email, subject: 'Nightly backup failed on db-prod-02', 'body-plain': '', timestamp, token: 'mg-token', signature } });
    expect(signed.outcomes[0]).toMatchObject({ kind: 'alert', ok: true });
    const stillDirect = await ok('POST', `/inbound/email/${source.token}`, { body: { from: 'cron@example.com', to: 'anything@example.com', subject: 'RESOLVED: Nightly backup failed on db-prod-02', text: '' } });
    expect(stillDirect.outcomes[0]).toMatchObject({ kind: 'alert', ok: true });
  });
});

describe('hotlines and reports', () => {
  it('answers hotline calls, pages the service and bridges the caller', async () => {
    const svc = await service('Hotline paged', [rita.id]);
    const bad = await call('POST', '/paging/hotlines', { as: owner, body: { name: 'Bad', phone: '555-0100', serviceId: svc } });
    expect(bad.statusCode).toBe(400);
    const line = await ok('POST', '/paging/hotlines', { as: owner, body: { name: 'Payments hotline', phone: '+1 (555) 010-0199', serviceId: svc, connect: true } });
    expect(line).toMatchObject({ phone: '+15550100199', reachable: 1, onCall: ['Rita'] });
    expect((await call('POST', '/paging/hotlines', { as: owner, body: { name: 'Dup', phone: '+15550100199', serviceId: svc } })).statusCode).toBe(409);

    const res = await twilioPost('/twilio/hotline', { To: '+15550100199', From: '+15557770000', CallSid: 'CA0001' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Dial');
    expect(res.body).toContain('<Number>+15550001001</Number>');
    const [alert] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, 'hotline:CA0001'));
    expect(alert).toMatchObject({ serviceId: svc, source: 'hotline', severity: 'critical', summary: 'Hotline call from +15557770000' });
    expect((await ok('GET', '/paging/hotlines', { as: rita })).hotlines[0]).toMatchObject({ calls: 1 });

    const unknown = await twilioPost('/twilio/hotline', { To: '+15550100000', From: '+15557770000', CallSid: 'CA0002' });
    expect(unknown.body).toContain('This number is not in service');
    expect((await twilioPost('/twilio/hotline', { To: '+15550100199' }, 'forged')).statusCode).toBe(403);
  });

  it('reports noise and setup progress', async () => {
    const noise = await ok('GET', '/paging/noise?days=7&timezone=UTC', { as: rita });
    expect(noise.days).toBe(7);
    expect(noise.totals.alerts).toBeGreaterThan(5);
    expect(noise.totals.grouped).toBeGreaterThanOrEqual(1);
    expect(noise.totals.suppressed).toBeGreaterThanOrEqual(1);
    expect(noise.sources.length).toBeGreaterThan(0);
    expect(noise.byHour).toHaveLength(24);

    const overview = await ok('GET', '/paging/overview', { as: owner });
    expect(Array.isArray(overview.setup)).toBe(true);
    expect(overview.setup.find((s: Json) => s.id === 'canary')?.done).toBe(true);
  });

  it('drops a rule suggestion once an enabled rule covers it', async () => {
    const svc = await service('Flaky probe', [lena.id]);
    const start = Date.now() - 6 * 3_600_000;
    await opsvorn.ctx.db.insert(alerts).values(
      Array.from({ length: 6 }, (_, i) => ({
        serviceId: svc,
        dedupKey: `probe-${i}`,
        summary: `Probe ${i} timed out`,
        source: 'flaky-probe',
        status: 'resolved',
        createdAt: new Date(start + i * 3_600_000),
        resolvedAt: new Date(start + i * 3_600_000 + 3 * 60_000),
      })),
    );
    const delayFor = async () =>
      ((await ok('GET', '/paging/noise?days=7&timezone=UTC', { as: owner })).suggestions as Json[]).find((s) => s.id.startsWith(`delay:${svc}:`));

    const suggestion = await delayFor();
    expect(suggestion?.rule).toMatchObject({ serviceId: svc, conditions: [{ field: 'source', op: 'equals', value: 'flaky-probe' }], actions: [{ type: 'delay' }] });
    const applied = await ok('POST', '/paging/noise/apply', { as: owner, body: { id: suggestion!.id, days: 7, timezone: 'UTC' } });
    expect(applied.ruleId).toBeDefined();
    expect(await delayFor()).toBeUndefined();
    expect((await call('POST', '/paging/noise/apply', { as: owner, body: { id: suggestion!.id, days: 7, timezone: 'UTC' } })).statusCode).toBe(404);

    await ok('PATCH', `/paging/rules/${applied.ruleId}`, { as: owner, body: { enabled: false } });
    expect((await delayFor())?.id).toBe(suggestion!.id);
    await ok('DELETE', `/paging/rules/${applied.ruleId}`, { as: owner });
  });
});
