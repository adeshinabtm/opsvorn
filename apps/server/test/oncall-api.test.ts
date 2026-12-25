import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alertLogs, notifications } from '../src/db/schema';
import { coverageScan } from '../src/oncall/coverage';
import { deliverHandoffs } from '../src/oncall/handoffs';
import { flushNotices, noticeUsers } from '../src/oncall/notice';
import { decryptPushPayload, fromB64url } from '../src/oncall/push';
import { shadowTick } from '../src/oncall/shadow';
import { expireSwaps } from '../src/oncall/swaps';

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

const HOUR = 3_600_000;
// Every rotation below starts at T0, two to three hours ago, so who is on call "now" is known.
const T0 = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
const at = (hours: number) => new Date(T0 + hours * HOUR).toISOString();

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let adam: Account;
let ana: Account;
let ben: Account;
let cy: Account;
let dee: Account;
let tia: Account;
let vic: Account;
let channelId: string;
let pay: Json;
let desk: Json;
let checkout: Json;
let weekday: Json;
let search: Json;

let fake: http.Server;
let base: string;
const hooks: Json[] = [];
const pushes: Array<{ headers: http.IncomingHttpHeaders; body: Buffer }> = [];
let pushStatus = 201;
const slackCalls: Array<{ method: string; auth: string | undefined; body: Json | null; query: string }> = [];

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

const daily = (name: string, participants: string[], extra: Json = {}) => ({
  name,
  rotationType: 'daily',
  shiftLength: 1,
  startAt: at(0),
  participants,
  ...extra,
});

async function schedule(body: Json): Promise<Json> {
  return ok('POST', '/schedules', { as: owner, body: { timezone: 'UTC', ...body } });
}

/** A policy paging `scheduleId` and a service using it. */
async function pagedBy(name: string, scheduleId: string): Promise<string> {
  const policy = await ok('POST', '/escalation-policies', {
    as: owner,
    body: { name: `${name} policy`, repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'schedule', id: scheduleId }] }] },
  });
  return (await ok('POST', '/services', { as: owner, body: { name, escalationPolicyId: policy.id } })).id;
}

const shifts = (s: Json, from: string, to: string, as: Account = vic) =>
  ok('GET', `/schedules/${s.id}/shifts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { as });

const swap = (body: Json, as: Account) => ok('POST', '/oncall/swaps', { as, body });

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://fake');
      if (url.pathname === '/hook') {
        hooks.push(JSON.parse(body.toString('utf8')));
        res.writeHead(200).end('ok');
      } else if (url.pathname.startsWith('/push/')) {
        pushes.push({ headers: req.headers, body });
        res.writeHead(pushStatus).end();
      } else if (url.pathname.startsWith('/slack/')) {
        const method = url.pathname.slice('/slack/'.length);
        slackCalls.push({ method, auth: req.headers.authorization, body: body.length ? JSON.parse(body.toString('utf8')) : null, query: url.search });
        res.setHeader('content-type', 'application/json');
        if (method === 'users.lookupByEmail') {
          const email = url.searchParams.get('email');
          const known: Record<string, string> = { 'ana@example.com': 'UANA', 'ben@example.com': 'UBEN' };
          res.end(JSON.stringify(known[email ?? ''] ? { ok: true, user: { id: known[email!] } } : { ok: false, error: 'users_not_found' }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', cookie: cookieOf(res) };
  adam = await addUser('Adam', 'admin');
  ana = await addUser('Ana', 'responder');
  ben = await addUser('Ben', 'responder');
  cy = await addUser('Cy', 'responder');
  dee = await addUser('Dee', 'responder');
  tia = await addUser('Tia', 'responder');
  vic = await addUser('Vic', 'viewer');
  channelId = (await ok('POST', '/channels', { as: owner, body: { name: 'Ops hook', type: 'webhook', config: { url: `${base}/hook` } } })).id;

  // Ana is on call now, then Ben (T0+24h), then Cy (T0+48h).
  pay = await schedule({
    name: 'Payments primary',
    layers: [daily('Primary', [ana.id, ben.id, cy.id])],
    ownerIds: [adam.id],
    channelIds: [channelId],
  });
  // Ana's shift ends at T0+3h (within the hour), when Ben takes over.
  desk = await schedule({ name: 'Handoff desk', layers: [daily('Primary', [ana.id, ben.id], { startAt: at(-21) })], channelIds: [channelId] });
  // Cy is on call; Tia shadows.
  checkout = await schedule({
    name: 'Checkout primary',
    layers: [daily('Primary', [cy.id]), daily('Trainee', [tia.id], { shadow: true })],
  });
  // Weekdays 09-17 only: nights and weekends are gaps.
  weekday = await schedule({
    name: 'Weekday desk',
    layers: [daily('Office hours', [ben.id], { restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }] })],
    ownerIds: [adam.id],
    channelIds: [channelId],
  });
  // Ben now, Dee from T0+24h, Ben from T0+48h, Dee from T0+72h.
  search = await schedule({ name: 'Search on-call', layers: [daily('Primary', [ben.id, dee.id])] });
});

afterAll(async () => {
  await flushNotices();
  await opsvorn?.close();
  fake?.closeAllConnections();
  await new Promise((resolve) => fake?.close(resolve));
});

describe('schedule settings', () => {
  it('stores owners, channels and on-call options and lists shadows and owners', async () => {
    expect(pay.ownerIds).toEqual([adam.id]);
    expect(pay.channelIds).toEqual([channelId]);
    expect(pay.handoffReports).toBe(true);
    expect(pay.coverageAlerts).toBe(true);
    const list = await ok<Json[]>('GET', '/schedules', { as: vic });
    const co = list.find((s) => s.id === checkout.id)!;
    expect(co.onCall.map((u: Json) => u.name)).toEqual(['Cy']);
    expect(co.shadows.map((u: Json) => u.name)).toEqual(['Tia']);
    expect(list.find((s) => s.id === pay.id)!.owners.map((u: Json) => u.name)).toEqual(['Adam']);
    expect(list.find((s) => s.id === weekday.id)!.gaps7d).toBeGreaterThan(0);
    expect(list.find((s) => s.id === pay.id)!.gaps7d).toBe(0);
  });

  it('rejects unknown owners and malformed Slack groups', async () => {
    expect((await fails('POST', '/schedules', { as: owner, body: { name: 'X', timezone: 'UTC', ownerIds: [crypto.randomUUID()] } })).status).toBe(400);
    expect((await fails('PATCH', `/schedules/${pay.id}`, { as: owner, body: { slackUserGroupId: 'not-a-group' } })).status).toBe(400);
  });

  it('never makes shadows escalation targets', async () => {
    const detail = await ok('GET', `/schedules/${checkout.id}`, { as: vic });
    expect(detail.onCall.map((u: Json) => u.id)).toEqual([cy.id]);
    expect(detail.shadows.map((u: Json) => u.id)).toEqual([tia.id]);
    const view = await shifts(checkout, at(0), at(24));
    expect(view.final.map((s: Json) => s.userId)).toEqual([cy.id]);
    expect(view.shadow.map((s: Json) => s.userId)).toEqual([tia.id]);
    expect(view.layers.find((l: Json) => l.shadow).shifts[0].userId).toBe(tia.id);
  });

  it('records drag-made overrides', async () => {
    const o = await ok('POST', `/schedules/${search.id}/overrides`, {
      as: ben,
      body: { type: 'replace', userId: dee.id, replacesUserId: ben.id, startAt: at(200), endAt: at(201), source: 'drag' },
    });
    expect(o.source).toBe('drag');
    expect(o.createdBy).toBe(ben.id);
    await ok('DELETE', `/overrides/${o.id}`, { as: ben });
  });
});

describe('swaps and covers', () => {
  let cover: Json;

  it('only lets responders ask', async () => {
    const res = await fails('POST', '/oncall/swaps', { as: vic, body: { scheduleId: pay.id, kind: 'cover', startAt: at(3), endAt: at(5) } });
    expect(res.status).toBe(403);
  });

  it('validates the range against the schedule', async () => {
    expect(await fails('POST', '/oncall/swaps', { as: ben, body: { scheduleId: pay.id, kind: 'cover', startAt: at(6), endAt: at(8) } })).toMatchObject({
      status: 400,
      message: expect.stringContaining('not on call'),
    });
    expect((await fails('POST', '/oncall/swaps', { as: ana, body: { scheduleId: pay.id, kind: 'cover', startAt: at(-10), endAt: at(-9) } })).status).toBe(400);
    expect((await fails('POST', '/oncall/swaps', { as: ana, body: { scheduleId: pay.id, kind: 'cover', startAt: at(24 * 130), endAt: at(24 * 131) } })).status).toBe(400);
    expect((await fails('POST', '/oncall/swaps', { as: ana, body: { scheduleId: pay.id, kind: 'swap', startAt: at(3), endAt: at(5), targetUserId: ben.id } })).status).toBe(400);
  });

  it('suggests available teammates as candidates', async () => {
    const list = await ok<Json[]>('GET', `/oncall/swaps/candidates?scheduleId=${pay.id}&startAt=${encodeURIComponent(at(3))}&endAt=${encodeURIComponent(at(5))}`, { as: ana });
    expect(list.map((c) => c.id).sort()).toEqual([ben.id, cy.id].sort());
    expect(list.every((c) => c.available)).toBe(true);
  });

  it('gives a cover to the first person who accepts', async () => {
    cover = await swap({ scheduleId: pay.id, kind: 'cover', startAt: at(3), endAt: at(5), note: 'Dentist' }, ana);
    expect(cover.status).toBe('requested');
    expect(cover.candidates.map((c: Json) => c.id).sort()).toEqual([ben.id, cy.id].sort());
    expect(new Date(cover.expiresAt).getTime()).toBeLessThanOrEqual(T0 + 3 * HOUR);

    const inbox = await ok<Json[]>('GET', '/oncall/swaps', { as: cy });
    expect(inbox.map((w) => w.id)).toContain(cover.id);
    expect((await fails('POST', `/oncall/swaps/${cover.id}/accept`, { as: adam })).status).toBe(403);

    const accepted = await ok('POST', `/oncall/swaps/${cover.id}/accept`, { as: ben });
    expect(accepted).toMatchObject({ status: 'accepted', acceptedBy: ben.id, acceptedByName: 'Ben' });
    expect(accepted.overrideIds).toHaveLength(1);
    expect(await fails('POST', `/oncall/swaps/${cover.id}/accept`, { as: cy })).toMatchObject({ status: 409, message: expect.stringContaining('already accepted') });

    const view = await shifts(pay, at(2), at(6));
    expect(view.final.find((s: Json) => s.userId === ben.id)).toMatchObject({ start: at(3), end: at(5) });
    expect(view.overrides).toEqual([expect.objectContaining({ type: 'replace', userId: ben.id, replacesUserId: ana.id, source: 'cover', swapId: cover.id })]);
    expect(view.swaps.map((w: Json) => w.id)).toContain(cover.id);

    await flushNotices();
    expect(hooks.some((h) => h.title === 'Shift change on Payments primary' && /Ben covers Ana/.test(h.text))).toBe(true);
  });

  it('refuses a second open request for the same time and closes it when everyone declines', async () => {
    const req = await swap({ scheduleId: pay.id, kind: 'cover', startAt: at(6), endAt: at(8), candidateIds: [ben.id, cy.id] }, ana);
    expect((await fails('POST', '/oncall/swaps', { as: ana, body: { scheduleId: pay.id, kind: 'cover', startAt: at(7), endAt: at(9) } })).status).toBe(409);
    expect((await ok('POST', `/oncall/swaps/${req.id}/decline`, { as: ben })).status).toBe('requested');
    expect((await fails('POST', `/oncall/swaps/${req.id}/accept`, { as: ben })).status).toBe(409);
    const done = await ok('POST', `/oncall/swaps/${req.id}/decline`, { as: cy });
    expect(done.status).toBe('declined');
    expect(done.candidates.every((c: Json) => c.declined)).toBe(true);
  });

  it('swaps two shifts', async () => {
    const req = await swap(
      { scheduleId: pay.id, kind: 'swap', startAt: at(13), endAt: at(14), counterStartAt: at(25), counterEndAt: at(26), targetUserId: ben.id },
      ana,
    );
    expect(req.candidates.map((c: Json) => c.id)).toEqual([ben.id]);
    const accepted = await ok('POST', `/oncall/swaps/${req.id}/accept`, { as: ben });
    expect(accepted.overrideIds).toHaveLength(2);
    const view = await shifts(pay, at(12), at(27));
    const who = (h: number) => view.final.filter((s: Json) => s.start <= at(h) && s.end > at(h)).map((s: Json) => s.userId);
    expect(who(13.5)).toEqual([ben.id]);
    expect(who(25.5)).toEqual([ana.id]);
    expect(view.overrides.filter((o: Json) => o.swapId === req.id).map((o: Json) => o.source)).toEqual(['swap', 'swap']);
  });

  it('lets someone offer to take a shift', async () => {
    const req = await swap({ scheduleId: pay.id, kind: 'offer', startAt: at(30), endAt: at(31), targetUserId: ben.id }, cy);
    await ok('POST', `/oncall/swaps/${req.id}/accept`, { as: ben });
    const view = await shifts(pay, at(29), at(32));
    expect(view.final.find((s: Json) => s.userId === cy.id)).toMatchObject({ start: at(30), end: at(31) });
  });

  it('expires and cancels requests', async () => {
    const late = await swap({ scheduleId: pay.id, kind: 'cover', startAt: at(16), endAt: at(17), candidateIds: [cy.id] }, ana);
    expect(late.expiresAt).toBe(at(16));
    expect(await expireSwaps(opsvorn.ctx, new Date(T0 + 16 * HOUR + 60_000))).toBeGreaterThanOrEqual(1);
    const [row] = await ok<Json[]>('GET', `/oncall/swaps?scope=all&scheduleId=${pay.id}&status=expired`, { as: vic });
    expect(row!.id).toBe(late.id);

    const open = await swap({ scheduleId: pay.id, kind: 'cover', startAt: at(18), endAt: at(19), candidateIds: [cy.id] }, ana);
    expect((await fails('POST', `/oncall/swaps/${open.id}/cancel`, { as: cy })).status).toBe(403);
    expect((await ok('POST', `/oncall/swaps/${open.id}/cancel`, { as: ana })).status).toBe('cancelled');
  });
});

describe('handoff reports', () => {
  let alertId: number;
  let handoffId: string;

  it('only lets the person on call (or an owner) write the notes', async () => {
    const svc = await pagedBy('Ledger', desk.id);
    alertId = (await ok('POST', '/alerts', { as: ana, body: { serviceId: svc, summary: 'Ledger lag', dedupKey: 'ledger-lag', severity: 'high' } })).id;
    expect((await fails('PUT', '/oncall/handoffs/draft', { as: cy, body: { scheduleId: desk.id, notes: 'nope' } })).status).toBe(403);
    const draft = await ok('PUT', '/oncall/handoffs/draft', { as: ana, body: { scheduleId: desk.id, notes: 'Ledger job is flaky; rerun it once.' } });
    expect(draft).toMatchObject({ status: 'draft', boundaryAt: at(3), notesBy: 'Ana' });
    expect(draft.incoming.map((u: Json) => u.name)).toEqual(['Ben']);

    const preview = await ok('GET', `/oncall/handoffs/preview?scheduleId=${desk.id}`, { as: vic });
    expect(preview.boundaryAt).toBe(at(3));
    expect(preview.draftId).toBe(draft.id);
    expect(preview.report).toMatchObject({ preview: true, notes: 'Ledger job is flaky; rerun it once.' });
    expect(preview.report.stats).toMatchObject({ alerts: 1, stillOpen: 1 });
  });

  it('delivers the report at the shift change, once', async () => {
    const after = new Date(T0 + 3 * HOUR + 60_000);
    expect(await deliverHandoffs(opsvorn.ctx, after, { lookbackMs: 5 * 60_000, scheduleIds: [desk.id] })).toEqual({ delivered: 1 });
    expect(await deliverHandoffs(opsvorn.ctx, after, { lookbackMs: 5 * 60_000, scheduleIds: [desk.id] })).toEqual({ delivered: 0 });
    await flushNotices();
    const hook = hooks.find((h) => h.title === 'Handoff on Handoff desk: Ana → Ben');
    expect(hook?.text).toContain('Notes from Ana: Ledger job is flaky');
    expect(hook?.url).toMatch(/^http:\/\/opsvorn\.test\/on-call\/handoffs\//);
    handoffId = hook!.url.split('/').pop();
  });

  it('lists handoffs per person and marks them read', async () => {
    const mine = await ok<Json[]>('GET', '/oncall/handoffs', { as: ben });
    expect(mine).toEqual([expect.objectContaining({ id: handoffId, direction: 'incoming', status: 'delivered', readAt: null })]);
    expect(await ok<Json[]>('GET', '/oncall/handoffs', { as: cy })).toEqual([]);
    expect((await ok<Json[]>('GET', '/oncall/handoffs?scope=all', { as: cy })).map((h) => h.id)).toEqual([handoffId]);

    const detail = await ok('GET', `/oncall/handoffs/${handoffId}`, { as: ben });
    expect(detail.report.stats).toMatchObject({ alerts: 1, stillOpen: 1 });
    expect(detail.report.open[0]).toMatchObject({ id: alertId, summary: 'Ledger lag' });
    expect(detail.liveStatus[alertId]).toBe('triggered');

    await ok('POST', `/oncall/handoffs/${handoffId}/read`, { as: ben });
    expect((await ok('GET', `/oncall/handoffs/${handoffId}`, { as: ben })).readBy).toBe('Ben');
  });
});

describe('coverage gaps', () => {
  it('announces new gaps once and resolves fixed ones', async () => {
    const first = await coverageScan(opsvorn.ctx);
    expect(first.found).toBeGreaterThan(0);
    expect(first.announced).toBe(first.found);
    await flushNotices();
    expect(hooks.some((h) => h.title.startsWith('Nobody is on call for Weekday desk during'))).toBe(true);
    expect(hooks.some((h) => /Nobody is on call for (Payments|Handoff|Checkout|Search)/.test(h.title))).toBe(false);
    expect((await coverageScan(opsvorn.ctx)).announced).toBe(0);

    const view = await ok('GET', '/oncall/coverage', { as: vic });
    const gaps: Json[] = view.schedules.find((s: Json) => s.id === weekday.id).gaps;
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.notifiedAt)).toBe(true);

    const next = gaps.find((g) => new Date(g.start).getTime() > Date.now() + 5 * 60_000)!;
    await ok('POST', `/schedules/${weekday.id}/overrides`, { as: adam, body: { type: 'add', userId: ben.id, startAt: next.start, endAt: next.end } });
    expect((await coverageScan(opsvorn.ctx)).resolved).toBe(1);
  });
});

describe('shadow shifts', () => {
  it('copies pages to the shadow once', async () => {
    const svc = await pagedBy('Checkout', checkout.id);
    const alert = await ok('POST', '/alerts', { as: ana, body: { serviceId: svc, summary: 'Checkout 500s', dedupKey: 'checkout-500', severity: 'high' } });
    expect(await shadowTick(opsvorn.ctx)).toBe(1);
    expect(await shadowTick(opsvorn.ctx)).toBe(0);
    const rows = await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
    expect(rows.filter((n) => n.userId === cy.id && !(n.payload as Json | null)?.shadow).length).toBeGreaterThan(0);
    expect(rows.filter((n) => n.userId === tia.id).map((n) => n.payload)).toEqual([{ shadow: true, scheduleId: checkout.id }]);
    const log = await opsvorn.ctx.db.select().from(alertLogs).where(eq(alertLogs.alertId, alert.id));
    expect(log.some((l) => l.message === 'Shadow copy to Tia (shadowing Checkout primary)')).toBe(true);
  });
});

describe('my on-call', () => {
  it('knows who is on call, shadowing or off', async () => {
    const me = await ok('GET', '/oncall/me', { as: ana });
    expect(me.status).toBe('on_call');
    expect(me.schedules.find((s: Json) => s.id === pay.id)).toMatchObject({ participant: true, shadow: false });
    expect(me.current.length).toBeGreaterThan(0);
    const trainee = await ok('GET', '/oncall/me', { as: tia });
    expect(trainee.status).toBe('shadow');
    expect(trainee.schedules.find((s: Json) => s.id === checkout.id)).toMatchObject({ shadow: true, participant: false });
    expect((await ok('GET', '/oncall/me', { as: vic })).status).toBe('off');
  });
});

describe('time off', () => {
  it('proposes cover and sends requests for a responder', async () => {
    expect((await fails('POST', '/oncall/time-off', { as: ben, body: { userId: dee.id, startAt: at(20), endAt: at(50) } })).status).toBe(403);
    const away = await ok('POST', '/oncall/time-off', { as: dee, body: { startAt: at(20), endAt: at(50), note: 'Conference' } });
    expect((await fails('POST', '/oncall/time-off', { as: dee, body: { startAt: at(40), endAt: at(60) } })).status).toBe(409);

    const { proposals } = await ok('GET', `/oncall/time-off/${away.id}/proposals`, { as: dee });
    expect(proposals).toEqual([expect.objectContaining({ scheduleId: search.id, start: at(24), end: at(48), hours: 24, replacement: expect.objectContaining({ id: ben.id }) })]);

    expect((await fails('POST', `/oncall/time-off/${away.id}/apply`, { as: dee, body: { mode: 'overrides' } })).status).toBe(403);
    const applied = await ok('POST', `/oncall/time-off/${away.id}/apply`, { as: dee, body: { mode: 'requests' } });
    expect(applied.created).toEqual([expect.objectContaining({ kind: 'request', scheduleId: search.id })]);
    expect(applied.timeOff.appliedAt).toBeTruthy();
    const inbox = await ok<Json[]>('GET', '/oncall/swaps', { as: ben });
    expect(inbox.find((w) => w.id === applied.created[0].id)).toMatchObject({ kind: 'cover', requesterId: dee.id, note: 'Time off: Conference' });
  });

  it('lets admins hand the shifts over directly', async () => {
    const away = await ok('POST', '/oncall/time-off', { as: adam, body: { userId: dee.id, startAt: at(70), endAt: at(98) } });
    const applied = await ok('POST', `/oncall/time-off/${away.id}/apply`, { as: adam, body: { mode: 'overrides' } });
    expect(applied.created).toEqual([expect.objectContaining({ kind: 'override', scheduleId: search.id, userId: ben.id })]);
    const view = await shifts(search, at(70), at(98));
    expect(view.final.map((s: Json) => s.userId)).toEqual([ben.id]);
    expect(view.overrides).toEqual([expect.objectContaining({ source: 'time_off', userId: ben.id, replacesUserId: dee.id })]);
    expect(view.timeOff.map((t: Json) => t.name)).toContain('Dee');
    const after = await ok('GET', `/oncall/time-off/${away.id}/proposals`, { as: adam });
    expect(after.proposals).toEqual([]);
  });
});

describe('burden reports', () => {
  it('reports hours and pages as JSON and CSV', async () => {
    const report = await ok('GET', '/oncall/burden', { as: vic });
    const anaRow = report.users.find((u: Json) => u.userId === ana.id);
    expect(anaRow.hours).toBeGreaterThan(0);
    expect(report.schedules.map((s: Json) => s.id)).toContain(pay.id);

    const res = await call('GET', '/oncall/burden?format=csv', { as: vic });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="opsvorn-on-call-burden-/);
    const [header, ...lines] = res.body.split('\r\n');
    expect(header).toBe(
      'user,email,schedule,hours,business_hours,off_hours,weekend_hours,holiday_hours,night_hours,shifts,pages,night_pages,off_hours_pages,acknowledged,mtta_seconds,score',
    );
    expect(lines.some((l) => l.startsWith('Ana,ana@example.com,'))).toBe(true);
    expect((await fails('GET', `/oncall/burden?from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(-1))}`, { as: vic })).status).toBe(400);
  });

  it('keeps counting pages after their notifications are pruned', async () => {
    const svc = await pagedBy('Archive', search.id);
    const alert = await ok('POST', '/alerts', { as: dee, body: { serviceId: svc, summary: 'Archive job stuck', dedupKey: 'archive-stuck' } });
    // What is left of a page 40 days on: the alert log, not the notification rows.
    const day = 24 * HOUR;
    const sent = (days: number, userId: string | null, meta: Json | null = null) => ({
      alertId: alert.id,
      event: 'notified',
      message: 'Notified',
      userId,
      meta,
      createdAt: new Date(Date.now() - days * day),
    });
    await opsvorn.ctx.db.insert(alertLogs).values([
      sent(40, dee.id),
      sent(39.9, dee.id),
      sent(40, null, { shadow: true, scheduleId: checkout.id, userId: tia.id }),
      sent(40, tia.id),
    ]);
    const q = `from=${encodeURIComponent(new Date(Date.now() - 45 * day).toISOString())}&to=${encodeURIComponent(new Date(Date.now() - 35 * day).toISOString())}&userIds=${dee.id},${tia.id}`;
    const report = await ok('GET', `/oncall/burden?${q}`, { as: vic });
    expect(report.users.find((u: Json) => u.userId === dee.id)).toMatchObject({ pages: 1 });
    expect(report.users.find((u: Json) => u.userId === tia.id)?.pages ?? 0).toBe(0);
  });
});

describe('holidays and templates', () => {
  it('lists built-in calendars and manages custom days (admins only)', async () => {
    const calendars = await ok<Json[]>('GET', '/oncall/holidays/calendars', { as: vic });
    expect(calendars.map((c) => c.id)).toEqual(expect.arrayContaining(['us', 'uk']));
    const us = await ok<Json[]>('GET', '/oncall/holidays?calendar=us&from=2026-07-01&to=2026-07-31', { as: vic });
    expect(us.map((h) => h.date)).toEqual(['2026-07-03']);

    const body = { calendar: 'Acme', date: '2026-12-24', name: 'Company day' };
    expect((await fails('POST', '/oncall/holidays', { as: ana, body })).status).toBe(403);
    const row = await ok('POST', '/oncall/holidays', { as: adam, body });
    const [listed] = await ok<Json[]>('GET', '/oncall/holidays?calendar=Acme&from=2026-01-01&to=2026-12-31', { as: vic });
    expect(listed).toMatchObject({ date: '2026-12-24', name: 'Company day', id: row.id });
    await ok('DELETE', `/oncall/holidays/${row.id}`, { as: adam });
    expect(await ok('GET', '/oncall/holidays?calendar=Acme&from=2026-01-01&to=2026-12-31', { as: vic })).toEqual([]);
  });

  it('previews templates and rejects bad parameters', async () => {
    const { templates } = await ok('GET', '/oncall/templates', { as: vic });
    expect(templates.map((t: Json) => t.id)).toEqual(expect.arrayContaining(['weekly', 'follow-the-sun', 'shadow']));
    const preview = await ok('POST', '/oncall/templates/preview', {
      as: vic,
      body: {
        id: 'follow-the-sun',
        params: {
          regions: [
            { name: 'Americas', participants: [ana.id] },
            { name: 'EMEA', participants: [ben.id] },
            { name: 'APAC', participants: [cy.id] },
          ],
        },
      },
    });
    expect(preview.coveragePct).toBe(100);
    expect(preview.layers).toHaveLength(3);
    const bad = await fails('POST', '/oncall/templates/preview', { as: vic, body: { id: 'follow-the-sun', params: { regions: [{ name: 'Solo', participants: [ana.id] }] } } });
    expect(bad).toMatchObject({ status: 400, message: 'Follow the sun needs 2 or 3 regions' });
    expect((await fails('POST', '/oncall/templates/preview', { as: vic, body: { id: 'nope', params: {} } })).status).toBe(400);
  });
});

describe('Slack user groups', () => {
  it('keeps a user group in step with who is on call', async () => {
    expect((await fails('PUT', '/oncall/slack', { as: ana, body: { botToken: 'xoxb-1' } })).status).toBe(403);
    expect((await fails('PUT', '/oncall/slack', { as: owner, body: { botToken: 'not-a-token' } })).status).toBe(400);
    const status = await ok('PUT', '/oncall/slack', { as: owner, body: { botToken: 'xoxb-test-token-1234', apiBase: `${base}/slack` } });
    expect(status).toMatchObject({ configured: true, token: 'xoxb-…1234' });
    // Sending the masked token back keeps the saved one.
    await ok('PUT', '/oncall/slack', { as: owner, body: { botToken: status.token, apiBase: `${base}/slack` } });

    await ok('PATCH', `/schedules/${pay.id}`, { as: owner, body: { slackUserGroupId: 'SPAYMENTS1' } });
    const { results } = await ok('POST', '/oncall/slack/sync', { as: owner, body: {} });
    expect(results).toEqual([expect.objectContaining({ scheduleId: pay.id, userGroupId: 'SPAYMENTS1', members: ['UANA'], changed: true, error: null })]);
    const update = slackCalls.find((c) => c.method === 'usergroups.users.update')!;
    expect(update).toMatchObject({ auth: 'Bearer xoxb-test-token-1234', body: { usergroup: 'SPAYMENTS1', users: 'UANA' } });
    expect(slackCalls.find((c) => c.method === 'users.lookupByEmail')?.query).toBe('?email=ana%40example.com');

    const after = await ok('GET', '/oncall/slack', { as: owner });
    expect(after.schedules).toEqual([expect.objectContaining({ scheduleId: pay.id, members: ['UANA'], error: null })]);
    expect(after.schedules[0].syncedAt).toBeTruthy();
  });
});

describe('web push', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16).toString('base64url');
  const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth };

  it('subscribes a device and delivers encrypted, VAPID-signed pushes', async () => {
    const config = await ok('GET', '/oncall/push/config', { as: ben });
    expect(fromB64url(config.publicKey)).toHaveLength(65);
    expect(config.subject).toMatch(/^(mailto:|https?:)/);

    expect((await fails('POST', '/oncall/push/subscriptions', { as: ben, body: { endpoint: 'http://push.example.com/x', keys } })).status).toBe(400);
    const endpoint = `${base}/push/ben-phone`;
    const sub = await ok('POST', '/oncall/push/subscriptions', { as: ben, body: { endpoint, keys, name: 'Ben phone' } });
    expect(sub).toMatchObject({ name: 'Ben phone', created: true });
    expect((await ok('POST', '/oncall/push/subscriptions', { as: ben, body: { endpoint, keys } })).created).toBe(false);
    expect(await ok<Json[]>('GET', '/oncall/push/subscriptions', { as: ben })).toEqual([
      expect.objectContaining({ id: sub.id, name: 'Ben phone', enabled: true, endpointHost: new URL(base).host }),
    ]);

    const test = await ok('POST', '/oncall/push/test', { as: ben, body: {} });
    expect(test.ok).toBe(true);
    const sent = pushes.at(-1)!;
    expect(sent.headers['content-encoding']).toBe('aes128gcm');
    expect(sent.headers.urgency).toBe('normal');
    const [, jwt, k] = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(String(sent.headers.authorization))!;
    expect(k).toBe(config.publicKey);
    const claims = JSON.parse(fromB64url(jwt!.split('.')[1]!).toString('utf8'));
    expect(claims).toMatchObject({ aud: base, sub: config.subject });
    const payload = JSON.parse(decryptPushPayload(sent.body, ua.getPrivateKey(), auth).toString('utf8'));
    expect(payload).toMatchObject({ title: '[Opsvorn] Test notification', kind: 'test' });

    expect((await ok('GET', '/oncall/me', { as: ben })).devices.push).toBe(1);
  });

  it('turns off a device the push service says is gone', async () => {
    pushStatus = 410;
    try {
      const results = await noticeUsers(opsvorn.ctx, [ben.id], { title: 'Ping', text: 'Hello', url: '/on-call' });
      expect(results.find((r) => r.type === 'web_push')).toMatchObject({ ok: false, error: expect.stringContaining('Push subscription expired') });
    } finally {
      pushStatus = 201;
    }
    const [device] = await ok<Json[]>('GET', '/oncall/push/subscriptions', { as: ben });
    expect(device!.enabled).toBe(false);
    expect((await fails('POST', '/oncall/push/test', { as: ben, body: {} })).status).toBe(400);
    expect(await ok('DELETE', '/oncall/push/subscriptions', { as: ben, body: { endpoint: `${base}/push/ben-phone` } })).toEqual({ ok: true, removed: 1 });
  });
});
