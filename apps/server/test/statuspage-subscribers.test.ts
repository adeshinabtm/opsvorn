import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { monitors, statusPageDeliveries, statusPageEvents, statusPageSubscribers } from '../src/db/schema';
import { invalidateSettingsCache, setSetting } from '../src/engine/context';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { processDeliveries, setTwilioBase, webhookSignature } from '../src/statuspages/delivery';
import { runStatusEvents } from '../src/statuspages/runtime';

type Json = Record<string, any>;
interface Account {
  id: string;
  cookie: string;
}
interface Mail {
  to: string;
  headers: Map<string, string>;
  body: string;
}
interface Hit {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const OPTED_OUT = '+14155550199';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let rita: Account;
let monitorA: string;
let monitorB: string;
let smtp: net.Server;
let receiver: http.Server;
let base: string;
const mails: Mail[] = [];
const hits: Hit[] = [];
const replies = new Map<string, number>();

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: { body?: unknown; as?: Account; ip?: string } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: /^\/(status-pages|public|incidents|maintenance)\b/.test(url) ? `/api/v1${url}` : url,
    payload: opts.body as string | undefined,
    headers: opts.as ? { cookie: opts.as.cookie } : {},
    ...(opts.ip ? { remoteAddress: opts.ip } : {}),
  });
}

async function ok<T = Json>(method: string, url: string, opts: { body?: unknown; as?: Account; ip?: string } = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function addUser(name: string, role: 'admin' | 'responder'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/api/v1/users', { as: owner, body: { name, email, role, password } });
  return { id: user.id, cookie: cookieOf(await call('POST', '/api/v1/auth/login', { body: { email, password } })) };
}

async function newMonitor(name: string): Promise<string> {
  const [m] = await opsvorn.ctx.db
    .insert(monitors)
    .values({ name, type: 'http', config: { url: `https://${name.toLowerCase()}.example.com` }, status: 'up' })
    .returning({ id: monitors.id });
  return m!.id;
}

const createPage = (body: Json) => ok('POST', '/status-pages', { as: admin, body: { published: true, ...body } });
const addSubscriber = (pageId: string, body: Json) => ok('POST', `/status-pages/${pageId}/subscribers`, { as: admin, body });
const declare = (body: Json) => ok('POST', '/incidents', { as: rita, body });
const postUpdate = (id: string, status: string, message: string) => ok('POST', `/incidents/${id}/updates`, { as: rita, body: { status, message } });

/** Turns new incident updates and maintenance milestones into deliveries and sends them. */
async function drain(): Promise<number> {
  await runStatusEvents(opsvorn.ctx);
  return processDeliveries(opsvorn.ctx);
}

const hitsTo = (p: string) => hits.filter((h) => h.path === p);
const payloads = (p: string) => hitsTo(p).map((h) => JSON.parse(h.body) as Json);
const texts = () => hits.filter((h) => h.path.startsWith('/2010-04-01/')).map((h) => Object.fromEntries(new URLSearchParams(h.body)));
const subscriberRow = async (id: string) => (await opsvorn.ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.id, id)))[0]!;
const deliveriesOf = (subscriberId: string) => opsvorn.ctx.db.select().from(statusPageDeliveries).where(eq(statusPageDeliveries.subscriberId, subscriberId));

/** Splits a raw message into unfolded headers and a quoted-printable-decoded body. */
function parseMail(raw: string, to: string): Mail {
  const split = raw.indexOf('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of raw.slice(0, split).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
  }
  const body = raw
    .slice(split + 4)
    .replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  return { to, headers, body };
}

/** Just enough SMTP for nodemailer: no TLS, no auth. */
function startSmtp(): Promise<number> {
  smtp = net.createServer((socket) => {
    let buf = '';
    let to = '';
    let inData = false;
    socket.setEncoding('latin1');
    socket.write('220 fake.test ESMTP\r\n');
    socket.on('data', (chunk: string) => {
      buf += chunk;
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mails.push(parseMail(buf.slice(0, end).replace(/^\.\./gm, '.'), to));
          buf = buf.slice(end + 5);
          inData = false;
          socket.write('250 2.0.0 queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250-fake.test\r\n250 8BITMIME\r\n');
        else if (verb === 'RCPT') {
          to = /<([^>]*)>/.exec(line)?.[1] ?? '';
          socket.write('250 2.1.5 OK\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') {
          socket.end('221 bye\r\n');
          return;
        } else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as AddressInfo).port)));
}

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (body += c));
    req.on('end', () => {
      const path = req.url ?? '';
      hits.push({ path, headers: req.headers, body });
      if (path.startsWith('/2010-04-01/')) {
        const optedOut = new URLSearchParams(body).get('To') === OPTED_OUT;
        res.writeHead(optedOut ? 400 : 201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(optedOut ? { code: 21610, message: 'Attempt to send to unsubscribed recipient' } : { sid: `SM${hits.length}` }));
        return;
      }
      res.writeHead(replies.get(path) ?? 200, { 'content-type': 'text/plain' }).end('ok');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  setTwilioBase(base);
  const smtpPort = await startSmtp();

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/api/v1/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  owner = { id: res.json().user.id, cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  rita = await addUser('Rita', 'responder');
  monitorA = await newMonitor('Api');
  monitorB = await newMonitor('Web');
  await setSetting(opsvorn.ctx.db, 'smtp', { host: '127.0.0.1', port: smtpPort, secure: false, from: 'status@acme.test' });
  await setSetting(opsvorn.ctx.db, 'twilio', { accountSid: 'AC123', authToken: 'secret', fromNumber: '+15550000000' });
  invalidateSettingsCache();
});

afterAll(async () => {
  setTwilioBase(null);
  invalidateSettingsCache();
  await incidentWorkIdle(opsvorn.ctx);
  await opsvorn?.close();
  receiver?.closeAllConnections();
  await new Promise((resolve) => receiver?.close(resolve));
  await new Promise((resolve) => smtp?.close(resolve));
});

beforeEach(() => {
  mails.length = 0;
  hits.length = 0;
  replies.clear();
});

describe('subscribing', () => {
  let page: Json;
  beforeAll(async () => {
    page = await createPage({
      slug: 'optin',
      title: 'Opt-in Status',
      components: [{ name: 'API', monitorIds: [monitorA] }, { name: 'Vault', audience: 'internal' }],
      subscriptions: { sms: true },
    });
  });

  it('confirms email addresses with a double opt-in and answers the same whether or not they exist', async () => {
    const subscribe = (target: string) => call('POST', '/public/status-pages/optin/subscribe', { body: { type: 'email', target }, ip: '198.51.100.1' });
    const first = await subscribe(' Pat@Example.com ');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: 'pending', type: 'email' });
    const [sub] = await opsvorn.ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.statusPageId, page.id));
    expect(sub).toMatchObject({ type: 'email', target: 'pat@example.com', status: 'pending', source: 'public', internal: false });

    expect(await processDeliveries(opsvorn.ctx)).toBe(1);
    expect(mails).toHaveLength(1);
    const mail = mails[0]!;
    expect(mail.to).toBe('pat@example.com');
    expect(mail.headers.get('subject')).toBe('Confirm your subscription: Opt-in Status');
    expect(mail.headers.get('from')).toBe('"Opt-in Status" <status@acme.test>');
    expect(mail.body).toContain(`http://opsvorn.test/status/optin?confirm=${sub!.token}`);

    // Asking again within a few minutes does not send another message.
    expect((await subscribe('pat@example.com')).json()).toEqual({ status: 'pending', type: 'email' });
    expect(await processDeliveries(opsvorn.ctx)).toBe(0);

    // The confirmation link activates the subscription; the manage view masks the address.
    const confirmed = await ok('POST', '/public/subscriptions/confirm', { body: { token: sub!.token } });
    expect(confirmed).toMatchObject({ status: 'active', type: 'email', target: 'pa•@example.com', page: { slug: 'optin', url: 'http://opsvorn.test/status/optin' } });
    expect(confirmed.components.map((c: Json) => c.name)).toEqual(['API']);
    expect((await subscribe('pat@example.com')).json()).toEqual({ status: 'pending', type: 'email' });
    expect(await processDeliveries(opsvorn.ctx)).toBe(0);
    expect((await subscriberRow(sub!.id)).status).toBe('active');

    expect((await call('POST', '/public/subscriptions/confirm', { body: { token: 'not-a-real-token-at-all' } })).statusCode).toBe(404);
    expect((await call('POST', '/public/subscriptions/confirm', { body: { token: '../../etc' } })).statusCode).toBe(404);
  });

  it('confirms text message subscriptions by SMS', async () => {
    const res = await call('POST', '/public/status-pages/optin/subscribe', { body: { type: 'sms', target: '+1 (415) 555-0123' }, ip: '198.51.100.2' });
    expect(res.json()).toEqual({ status: 'pending', type: 'sms' });
    await processDeliveries(opsvorn.ctx);
    const [text] = texts();
    expect(text).toMatchObject({ To: '+14155550123', From: '+15550000000' });
    expect(text!.Body).toMatch(/^Opt-in Status: Confirm your subscription\nhttp:\/\/opsvorn\.test\/status\/optin\?confirm=[\w-]+$/);
  });

  it('activates webhooks at once, but only for public https addresses', async () => {
    const subscribe = (type: string, target: string) => call('POST', '/public/status-pages/optin/subscribe', { body: { type, target }, ip: '198.51.100.3' });
    const reject = async (type: string, target: string, error: RegExp) => {
      const res = await subscribe(type, target);
      expect(res.statusCode, target).toBe(400);
      expect(res.json().error).toMatch(error);
    };
    await reject('webhook', 'http://93.184.216.34/hook', /https/);
    await reject('webhook', 'https://127.0.0.1/hook', /public address/);
    await reject('webhook', 'https://10.1.2.3/hook', /public address/);
    await reject('webhook', 'https://[::1]/hook', /public address/);
    await reject('webhook', 'https://status.localhost/hook', /public address/);
    await reject('slack', 'https://example.com/services/T0/B0/x', /hooks\.slack\.com/);

    const created = await subscribe('webhook', 'https://93.184.216.34/hook#frag');
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body).toMatchObject({ status: 'active', type: 'webhook', manageUrl: `http://opsvorn.test/status/optin?manage=${body.token}` });
    expect(body.secret).toMatch(/^[\w-]{20,}$/);
    expect((await subscribe('webhook', 'https://93.184.216.34/hook')).statusCode).toBe(409);

    // Unsubscribing frees the address for a new subscription with a new token and secret.
    await ok('POST', `/public/subscriptions/${body.token}/unsubscribe`);
    const again = await subscribe('webhook', 'https://93.184.216.34/hook');
    expect(again.statusCode).toBe(201);
    expect(again.json().token).not.toBe(body.token);
    expect(again.json().secret).not.toBe(body.secret);
    await ok('POST', `/public/subscriptions/${again.json().token}/unsubscribe`);
  });

  it('only offers the channels a page enables and limits how often one address subscribes', async () => {
    await createPage({ slug: 'emailonly', title: 'Email only', subscriptions: { webhook: false, slack: false } });
    const res = await call('POST', '/public/status-pages/emailonly/subscribe', { body: { type: 'webhook', target: 'https://93.184.216.34/x' }, ip: '198.51.100.4' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not offered/);
    expect((await call('POST', '/public/status-pages/emailonly/subscribe', { body: { type: 'sms', target: '+14155550100' }, ip: '198.51.100.4' })).statusCode).toBe(400);

    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await call('POST', '/public/status-pages/emailonly/subscribe', { body: { type: 'email', target: `user${i}@example.com` }, ip: '198.51.100.5' })).statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    await processDeliveries(opsvorn.ctx);
  });

  it('lets subscribers pick components and language, unsubscribe and come back', async () => {
    const res = await call('POST', '/public/status-pages/optin/subscribe', { body: { type: 'email', target: 'sam@example.com', componentIds: [page.components[1].id] }, ip: '198.51.100.6' });
    expect(res.statusCode).toBe(200);
    // Internal components cannot be picked from the public page.
    const [sub] = await opsvorn.ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.target, 'sam@example.com'));
    expect(sub!.componentIds).toEqual([]);
    await processDeliveries(opsvorn.ctx);
    const token = sub!.token;

    const view = await ok('GET', `/public/subscriptions/${token}`);
    expect(view).toMatchObject({ status: 'pending', target: 'sa•@example.com', locale: null });
    const changed = await ok('PUT', `/public/subscriptions/${token}`, { body: { componentIds: [page.components[0].id, page.components[1].id, 'nope'], locale: 'fr' } });
    expect(changed).toMatchObject({ componentIds: [page.components[0].id], locale: 'fr' });
    expect((await ok('PUT', `/public/subscriptions/${token}`, { body: { locale: 'xx' } })).locale).toBeNull();

    expect((await ok('POST', `/public/subscriptions/${token}/unsubscribe`)).status).toBe('unsubscribed');
    expect((await subscriberRow(sub!.id)).unsubscribedAt).toBeInstanceOf(Date);
    expect((await ok('POST', `/public/subscriptions/${token}/resubscribe`)).status).toBe('active');
    expect((await subscriberRow(sub!.id)).unsubscribedAt).toBeNull();
    expect((await call('GET', '/public/subscriptions/0123456789abcdef0123')).statusCode).toBe(404);
  });
});

describe('notifications', () => {
  let page: Json;
  let api: Json;
  let web: Json;
  let vault: Json;
  const subs: Record<string, Json> = {};

  beforeAll(async () => {
    page = await createPage({
      slug: 'acme',
      title: 'Acme Status',
      components: [
        { name: 'API', monitorIds: [monitorA] },
        { name: 'Website', monitorIds: [monitorB] },
        { name: 'Vault', audience: 'internal' },
      ],
      subscriptions: { sms: true, maxPerHour: 50 },
    });
    [api, web, vault] = page.components;
    subs.email = await addSubscriber(page.id, { type: 'email', target: 'ops@example.com', skipConfirmation: true });
    subs.sms = await addSubscriber(page.id, { type: 'sms', target: '+14155550123', skipConfirmation: true });
    subs.hook = await addSubscriber(page.id, { type: 'webhook', target: `${base}/hook` });
    subs.slack = await addSubscriber(page.id, { type: 'slack', target: `${base}/slack` });
    subs.web = await addSubscriber(page.id, { type: 'webhook', target: `${base}/web-only`, componentIds: [web.id] });
    subs.internal = await addSubscriber(page.id, { type: 'webhook', target: `${base}/internal`, internal: true });
  });

  it('sends incident updates to every channel, signed and in order', async () => {
    expect(subs.email.status).toBe('active');
    expect(subs.hook).toMatchObject({ status: 'active', source: 'admin' });
    expect(subs.hook.secret).toBeTruthy();
    expect(subs.sms.manageUrl).toBe(`http://opsvorn.test/status/acme?manage=${(await subscriberRow(subs.sms.id)).token}`);

    const inc = await declare({ statusPageId: page.id, title: 'Checkout errors', impact: 'major', message: 'We are investigating elevated errors.', componentIds: [api.id] });
    expect(await drain()).toBe(5);

    const mail = mails.find((m) => m.to === 'ops@example.com')!;
    expect(mail.headers.get('subject')).toBe('[Acme Status] Investigating: Checkout errors');
    const token = (await subscriberRow(subs.email.id)).token;
    expect(mail.headers.get('list-unsubscribe')).toBe(`<http://opsvorn.test/status/acme/unsubscribe?token=${token}>`);
    expect(mail.headers.get('list-unsubscribe-post')).toBe('List-Unsubscribe=One-Click');
    expect(mail.body).toContain('We are investigating elevated errors.');
    expect(mail.body).toContain(`http://opsvorn.test/status/acme?incident=${inc.id}`);
    expect(mail.body).toContain(`http://opsvorn.test/status/acme?manage=${token}`);

    const [hook] = hitsTo('/hook');
    expect(hook!.headers['x-opsvorn-event']).toBe('incident.created');
    const ts = String(hook!.headers['x-opsvorn-timestamp']);
    expect(hook!.headers['x-opsvorn-signature']).toBe(webhookSignature(subs.hook.secret, ts, hook!.body));
    expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(60);
    const payload = JSON.parse(hook!.body);
    expect(payload).toMatchObject({
      meta: { event: 'incident.created', unsubscribe: expect.stringContaining('/status/acme/unsubscribe?token=') },
      page: { id: page.id, name: 'Acme Status', url: 'http://opsvorn.test/status/acme', status_indicator: 'major' },
      incident: { id: inc.id, name: 'Checkout errors', status: 'investigating', impact: 'major', shortlink: `http://opsvorn.test/status/acme?incident=${inc.id}` },
    });
    expect(payload.incident.components.map((c: Json) => c.name)).toEqual(['API']);

    const slack = JSON.parse(hitsTo('/slack')[0]!.body);
    expect(slack.text).toBe('Investigating: Checkout errors (Acme Status)');
    expect(JSON.stringify(slack.blocks)).toContain(`<http://opsvorn.test/status/acme?incident=${inc.id}|Checkout errors>`);

    const [text] = texts();
    expect(text).toMatchObject({ To: '+14155550123', From: '+15550000000' });
    expect(text!.Body).toBe(`Acme Status: Investigating - Checkout errors - We are investigating elevated errors.\nhttp://opsvorn.test/status/acme?incident=${inc.id}`);

    // Filtered to another component: nothing. Internal subscribers hear about everything.
    expect(hitsTo('/web-only')).toHaveLength(0);
    expect(hitsTo('/internal')).toHaveLength(1);

    // Each update is one event; running again sends nothing twice. Long messages are cut for SMS.
    hits.length = 0;
    await postUpdate(inc.id, 'identified', `A bad deploy. ${'Rolling back the release across every region. '.repeat(12)}`);
    await postUpdate(inc.id, 'resolved', 'Error rates are back to normal.');
    expect(await drain()).toBe(10);
    expect(await drain()).toBe(0);
    expect(payloads('/hook').map((p) => [p.meta.event, p.incident.status])).toEqual([
      ['incident.updated', 'resolved'],
      ['incident.resolved', 'resolved'],
    ]);
    expect(hitsTo('/hook').map((h) => h.headers['x-opsvorn-event'])).toEqual(['incident.updated', 'incident.resolved']);
    const long = texts()[0]!.Body!;
    expect(long.length).toBeLessThanOrEqual(320);
    expect(long).toMatch(/^Acme Status: Identified - Checkout errors - A bad deploy\. Rolling back.*…\nhttp:\/\/opsvorn\.test\/status\/acme\?incident=/s);

    const events = await ok<Json[]>('GET', `/status-pages/${page.id}/events`, { as: admin });
    expect(events.map((e) => [e.kind, e.recipients, e.delivered.sent])).toEqual([
      ['incident.resolved', 5, 5],
      ['incident.updated', 5, 5],
      ['incident.created', 5, 5],
    ]);
    expect((await subscriberRow(subs.hook.id)).lastNotifiedAt).toBeInstanceOf(Date);
  });

  it('keeps incidents on internal components away from public subscribers', async () => {
    const inc = await declare({ statusPageId: page.id, title: 'Vault sealed', impact: 'minor', message: 'Unsealing.', componentIds: [vault.id] });
    expect(await drain()).toBe(1);
    expect(hitsTo('/internal')).toHaveLength(1);
    expect(JSON.parse(hitsTo('/internal')[0]!.body).incident.components.map((c: Json) => c.name)).toEqual(['Vault']);

    // An incident on public and internal components: public subscribers only see the public part.
    hits.length = 0;
    await postUpdate(inc.id, 'resolved', 'Unsealed.');
    const both = await declare({ statusPageId: page.id, title: 'Slow website', impact: 'minor', message: 'Looking into it.', componentIds: [web.id, vault.id] });
    expect(await drain()).toBe(6 + 1);
    expect(payloads('/web-only').map((p) => [p.incident.id, p.incident.components.map((c: Json) => c.name)])).toEqual([[both.id, ['Website']]]);
    expect(payloads('/internal').map((p) => p.incident.components.map((c: Json) => c.name))).toEqual([['Vault'], ['Website', 'Vault']]);
    await postUpdate(both.id, 'resolved', 'Fixed.');
    await drain();
  });

  it('does not notify subscribers of private incidents, unpublished pages or disabled channels', async () => {
    const draft = await createPage({ slug: 'draft', title: 'Draft', published: false, components: [{ name: 'API', monitorIds: [monitorA] }], subscriptions: { webhook: true } });
    const quiet = await createPage({ slug: 'quiet', title: 'Quiet', components: [{ name: 'API', monitorIds: [monitorA] }], subscriptions: { sms: false } });
    await addSubscriber(draft.id, { type: 'webhook', target: `${base}/draft` });
    await addSubscriber(quiet.id, { type: 'sms', target: '+14155550111', skipConfirmation: true });
    await declare({ statusPageId: draft.id, title: 'Unpublished outage', impact: 'major', message: 'Down.' });
    await declare({ statusPageId: quiet.id, title: 'Quiet outage', impact: 'major', message: 'Down.' });
    // Private incidents can't be on a status page at all; their updates never reach subscribers.
    const hidden = await declare({ title: 'Private outage', impact: 'major', message: 'Down.', private: true });
    await postUpdate(hidden.id, 'identified', 'Found it.');
    expect(await drain()).toBe(0);
    expect(hits).toHaveLength(0);
    // The events are still recorded for the page's history.
    const kinds = await opsvorn.ctx.db.select({ kind: statusPageEvents.kind }).from(statusPageEvents).where(eq(statusPageEvents.statusPageId, draft.id));
    expect(kinds).toEqual([{ kind: 'incident.created' }]);
  });

  it('sends test notifications to everyone or to chosen subscribers', async () => {
    const all = await ok('POST', `/status-pages/${page.id}/subscribers/test`, { as: admin, body: {} });
    expect(all.queued).toBe(6);
    await processDeliveries(opsvorn.ctx);
    const test = payloads('/hook')[0]!;
    expect(test).toMatchObject({ meta: { event: 'test' }, test: { message: expect.stringContaining('This is a test') } });
    expect(test).not.toHaveProperty('incident');
    expect(mails.find((m) => m.to === 'ops@example.com')!.headers.get('subject')).toBe('[Acme Status] Test: Test notification from Acme Status');

    hits.length = 0;
    const one = await ok('POST', `/status-pages/${page.id}/subscribers/test`, { as: admin, body: { subscriberIds: [subs.slack.id, 'not-an-id'] } });
    expect(one.queued).toBe(1);
    await processDeliveries(opsvorn.ctx);
    expect(hits.map((h) => h.path)).toEqual(['/slack']);
  });

  it('retries failed deliveries with backoff, then gives up and lets admins retry', async () => {
    const flaky = await addSubscriber(page.id, { type: 'webhook', target: `${base}/flaky` });
    replies.set('/flaky', 500);
    await ok('POST', `/status-pages/${page.id}/subscribers/test`, { as: admin, body: { subscriberIds: [flaky.id] } });
    await processDeliveries(opsvorn.ctx);
    let [d] = await deliveriesOf(flaky.id);
    expect(d).toMatchObject({ status: 'pending', attempts: 1, responseCode: 500, error: 'HTTP 500: ok' });
    expect(d!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(25_000);
    expect(await processDeliveries(opsvorn.ctx)).toBe(0);

    // The last attempt fails for good and counts against the subscriber.
    await opsvorn.ctx.db.update(statusPageDeliveries).set({ attempts: 3, nextAttemptAt: new Date() }).where(eq(statusPageDeliveries.id, d!.id));
    await processDeliveries(opsvorn.ctx);
    [d] = await deliveriesOf(flaky.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 4 });
    expect(await subscriberRow(flaky.id)).toMatchObject({ status: 'active', failureCount: 1, lastError: 'HTTP 500: ok' });

    const list = await ok('GET', `/status-pages/${page.id}/deliveries?subscriber=${flaky.id}`, { as: admin });
    expect(list.deliveries).toEqual([expect.objectContaining({ id: d!.id, status: 'failed', attempts: 4, responseCode: 500, eventKind: 'test' })]);
    expect(list.last7Days.failed).toBe(1);

    replies.set('/flaky', 204);
    await ok('POST', `/status-pages/${page.id}/deliveries/${d!.id}/retry`, { as: admin });
    await processDeliveries(opsvorn.ctx);
    [d] = await deliveriesOf(flaky.id);
    expect(d).toMatchObject({ status: 'sent', attempts: 1, responseCode: 204, error: null });
    expect(await subscriberRow(flaky.id)).toMatchObject({ failureCount: 0, lastError: null });
    expect((await call('POST', `/status-pages/${page.id}/deliveries/${d!.id}/retry`, { as: admin })).statusCode).toBe(400);
    expect((await call('POST', `/status-pages/${page.id}/deliveries/abc/retry`, { as: admin })).statusCode).toBe(404);

    // Too many final failures in a row disable the subscriber.
    replies.set('/flaky', 503);
    await opsvorn.ctx.db.update(statusPageSubscribers).set({ failureCount: 9 }).where(eq(statusPageSubscribers.id, flaky.id));
    await ok('POST', `/status-pages/${page.id}/subscribers/test`, { as: admin, body: { subscriberIds: [flaky.id] } });
    const [, queued] = await deliveriesOf(flaky.id).then((rows) => rows.sort((a, b) => a.id - b.id));
    await opsvorn.ctx.db.update(statusPageDeliveries).set({ attempts: 3 }).where(eq(statusPageDeliveries.id, queued!.id));
    await processDeliveries(opsvorn.ctx);
    expect(await subscriberRow(flaky.id)).toMatchObject({ status: 'disabled', failureCount: 10 });
    expect((await ok('PATCH', `/status-pages/${page.id}/subscribers/${flaky.id}`, { as: admin, body: { status: 'active' } })).failureCount).toBe(0);
    await ok('DELETE', `/status-pages/${page.id}/subscribers/${flaky.id}`, { as: admin });
  });

  it('unsubscribes endpoints that are gone and numbers that opted out', async () => {
    const gone = await addSubscriber(page.id, { type: 'webhook', target: `${base}/gone` });
    const stop = await addSubscriber(page.id, { type: 'sms', target: OPTED_OUT, skipConfirmation: true });
    replies.set('/gone', 410);
    await ok('POST', `/status-pages/${page.id}/subscribers/test`, { as: admin, body: { subscriberIds: [gone.id, stop.id] } });
    await processDeliveries(opsvorn.ctx);
    expect((await deliveriesOf(gone.id))[0]).toMatchObject({ status: 'failed', error: 'HTTP 410: the endpoint no longer exists: unsubscribed' });
    expect((await deliveriesOf(stop.id))[0]!.error).toMatch(/replied STOP.*unsubscribed/);
    expect((await subscriberRow(gone.id)).status).toBe('unsubscribed');
    expect((await subscriberRow(stop.id)).status).toBe('unsubscribed');
  });

  it('skips deliveries over the hourly limit or without a configured transport', async () => {
    const capped = await createPage({ slug: 'capped', title: 'Capped', components: [{ name: 'API', monitorIds: [monitorA] }], subscriptions: { maxPerHour: 1 } });
    const hook = await addSubscriber(capped.id, { type: 'webhook', target: `${base}/capped` });
    const mail = await addSubscriber(capped.id, { type: 'email', target: 'capped@example.com', skipConfirmation: true });
    const one = await declare({ statusPageId: capped.id, title: 'First', impact: 'minor', message: 'One.' });
    await drain();
    await postUpdate(one.id, 'resolved', 'Done.');
    await drain();
    expect(hitsTo('/capped')).toHaveLength(1);
    const statuses = (await deliveriesOf(hook.id)).sort((a, b) => a.id - b.id).map((d) => [d.status, d.error]);
    expect(statuses).toEqual([
      ['sent', null],
      ['skipped', 'Hourly notification limit reached for this subscriber'],
    ]);

    await setSetting(opsvorn.ctx.db, 'smtp', {});
    invalidateSettingsCache();
    try {
      await ok('POST', `/status-pages/${capped.id}/subscribers/test`, { as: admin, body: { subscriberIds: [mail.id] } });
      await processDeliveries(opsvorn.ctx);
      const [d] = (await deliveriesOf(mail.id)).filter((r) => r.kind === 'test');
      expect(d).toMatchObject({ status: 'skipped', error: expect.stringMatching(/SMTP is not configured/) });
      expect((await subscriberRow(mail.id)).failureCount).toBe(0);
    } finally {
      const port = (smtp.address() as AddressInfo).port;
      await setSetting(opsvorn.ctx.db, 'smtp', { host: '127.0.0.1', port, secure: false, from: 'status@acme.test' });
      invalidateSettingsCache();
    }
  });
});

describe('maintenance notices', () => {
  it('announces scheduled maintenance, reminds, and reports its start and end', async () => {
    const page = await createPage({
      slug: 'maint',
      title: 'Maint',
      components: [
        { name: 'API', monitorIds: [monitorA] },
        { name: 'Website', monitorIds: [monitorB] },
      ],
    });
    const hook = await addSubscriber(page.id, { type: 'webhook', target: `${base}/maint` });
    const apiOnly = await addSubscriber(page.id, { type: 'webhook', target: `${base}/maint-api`, componentIds: [page.components[0].id] });
    const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const window = await ok('POST', '/maintenance', { as: rita, body: { title: 'Web upgrade', description: 'Upgrading the web tier.', monitorIds: [monitorB], strategy: 'once', startsAt: soon(20), endsAt: soon(80) } });

    // Not announced on the page yet: nothing to say.
    expect(await drain()).toBe(0);
    const link = await ok('PUT', `/status-pages/${page.id}/maintenance/${window.id}`, { as: admin, body: { title: 'Website upgrade', notifyBeforeMinutes: 30 } });
    expect(link).toMatchObject({ title: 'Website upgrade', notifySchedule: true, notifyBeforeMinutes: 30, notifyStart: true, notifyEnd: true });
    const listed = await ok<Json[]>('GET', `/status-pages/${page.id}/maintenance`, { as: admin });
    expect(listed[0]).toMatchObject({ announced: true, window: { id: window.id }, componentIds: [page.components[1].id], next: { status: 'scheduled' } });

    // Announced 20 minutes ahead: one notice, not a notice and a reminder at once.
    expect(await drain()).toBe(1);
    const [scheduled] = payloads('/maint');
    expect(scheduled).toMatchObject({
      meta: { event: 'maintenance.scheduled' },
      incident: { id: window.id, name: 'Website upgrade', status: 'scheduled', impact: 'maintenance', scheduled_for: expect.any(String) },
    });
    expect(scheduled!.incident.components.map((c: Json) => c.name)).toEqual(['Website']);
    expect(hitsTo('/maint-api')).toHaveLength(0);
    const recorded = await opsvorn.ctx.db.select({ kind: statusPageEvents.kind }).from(statusPageEvents).where(eq(statusPageEvents.statusPageId, page.id));
    expect(recorded.map((e) => e.kind).sort()).toEqual(['maintenance.reminder', 'maintenance.scheduled']);

    // Starts (moved earlier), then ends early.
    hits.length = 0;
    await ok('PUT', `/maintenance/${window.id}`, { as: rita, body: { title: 'Web upgrade', monitorIds: [monitorB], strategy: 'once', startsAt: soon(-1), endsAt: soon(60) } });
    expect(await drain()).toBe(1);
    expect(payloads('/maint').map((p) => [p.meta.event, p.incident.status])).toEqual([['maintenance.started', 'in_progress']]);
    await ok('POST', `/maintenance/${window.id}/end`, { as: rita });
    hits.length = 0;
    expect(await drain()).toBe(1);
    const [completed] = payloads('/maint');
    expect(completed).toMatchObject({ meta: { event: 'maintenance.completed' }, incident: { status: 'completed', resolved_at: expect.any(String) } });
    expect(await drain()).toBe(0);
    expect(hook.status).toBe('active');
    expect(apiOnly.componentIds).toEqual([page.components[0].id]);
  });

  it('sends the reminder on its own when the schedule was not announced', async () => {
    const page = await createPage({ slug: 'remind', title: 'Remind', components: [{ name: 'API', monitorIds: [monitorA] }] });
    await addSubscriber(page.id, { type: 'webhook', target: `${base}/remind` });
    const startsAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const endsAt = new Date(Date.now() + 70 * 60_000).toISOString();
    const window = await ok('POST', '/maintenance', { as: rita, body: { title: 'API restart', monitorIds: [monitorA], strategy: 'once', startsAt, endsAt } });
    await ok('PUT', `/status-pages/${page.id}/maintenance/${window.id}`, { as: admin, body: { notifySchedule: false, notifyBeforeMinutes: 15, notifyStart: false, notifyEnd: false } });
    expect(await drain()).toBe(1);
    expect(payloads('/remind').map((p) => p.meta.event)).toEqual(['maintenance.reminder']);
    await ok('DELETE', `/maintenance/${window.id}`, { as: rita });
  });

  it('tells subscribers about the first occurrence of recurring maintenance, or every one when asked', async () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    // 03:00 UTC at least a day ahead, so the clock only moves forward from the real time.
    const first = new Date(Date.now() + 2 * DAY).setUTCHours(3, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(first - 6 * HOUR);
      const page = await createPage({ slug: 'nightly', title: 'Nightly', components: [{ name: 'API', monitorIds: [monitorA] }] });
      await addSubscriber(page.id, { type: 'webhook', target: `${base}/nightly` });
      const window = await ok('POST', '/maintenance', {
        as: rita,
        body: { title: 'Nightly backup', monitorIds: [monitorA], strategy: 'recurring', cron: '0 3 * * *', durationMinutes: 60, timezone: 'UTC' },
      });
      const link = await ok('PUT', `/status-pages/${page.id}/maintenance/${window.id}`, { as: admin, body: { notifyBeforeMinutes: 30 } });
      expect(link.notifyEveryOccurrence).toBe(false);
      const at = async (t: number) => {
        vi.setSystemTime(t);
        hits.length = 0;
        await drain();
        return payloads('/nightly').map((p) => p.meta.event);
      };

      // The first occurrence: every notice.
      expect(await at(first - 6 * HOUR)).toEqual(['maintenance.scheduled']);
      expect(await at(first - 20 * 60_000)).toEqual(['maintenance.reminder']);
      expect(await at(first + 5 * 60_000)).toEqual(['maintenance.started']);
      expect(await at(first + 65 * 60_000)).toEqual(['maintenance.completed']);

      // The next one shows on the page but nobody is told.
      expect(await at(first + DAY - 20 * 60_000)).toEqual([]);
      expect(await at(first + DAY + 5 * 60_000)).toEqual([]);
      expect(await at(first + DAY + 65 * 60_000)).toEqual([]);
      const recorded = await opsvorn.ctx.db.select({ kind: statusPageEvents.kind, startsAt: statusPageEvents.startsAt }).from(statusPageEvents).where(eq(statusPageEvents.statusPageId, page.id));
      expect(recorded.filter((e) => e.startsAt?.getTime() === first + DAY).map((e) => e.kind).sort()).toEqual([
        'maintenance.completed',
        'maintenance.reminder',
        'maintenance.scheduled',
        'maintenance.started',
      ]);

      await ok('PUT', `/status-pages/${page.id}/maintenance/${window.id}`, { as: admin, body: { notifyEveryOccurrence: true } });
      expect((await ok<Json[]>('GET', `/status-pages/${page.id}/maintenance`, { as: admin }))[0].link.notifyEveryOccurrence).toBe(true);
      expect(await at(first + 2 * DAY - 20 * 60_000)).toEqual(['maintenance.reminder']);
      expect(await at(first + 2 * DAY + 5 * 60_000)).toEqual(['maintenance.started']);
      await ok('DELETE', `/maintenance/${window.id}`, { as: rita });
      await drain();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('importing and exporting subscribers', () => {
  it('imports a CSV after a dry run and exports the list', async () => {
    const page = await createPage({ slug: 'import', title: 'Import', components: [{ name: 'API', monitorIds: [monitorA] }, { name: 'Website' }], subscriptions: { sms: true } });
    await addSubscriber(page.id, { type: 'email', target: 'existing@example.com', skipConfirmation: true });
    const csv = [
      'type,target,components',
      'email,new@example.com,API',
      'email,not-an-address,',
      'sms,+1 415 555 0100,API;Website',
      `webhook,${base}/imported,`,
      'email,EXISTING@example.com,',
      'email,other@example.com,Billing',
      'fax,123,',
    ].join('\n');
    const dry = await ok('POST', `/status-pages/${page.id}/subscribers/import`, { as: admin, body: { csv, dryRun: true } });
    expect(dry).toMatchObject({ dryRun: true, created: 3, pending: 2, skipped: 1 });
    expect(dry.errors.map((e: Json) => [e.line, e.error])).toEqual([
      [3, 'Enter a valid email address'],
      [7, 'Unknown component: Billing'],
      [8, 'Unknown subscriber type'],
    ]);
    expect((await ok('GET', `/status-pages/${page.id}/subscribers`, { as: admin })).total).toBe(1);

    const real = await ok('POST', `/status-pages/${page.id}/subscribers/import`, { as: admin, body: { csv } });
    expect(real).toMatchObject({ created: 3, pending: 2, skipped: 1 });
    const list = await ok('GET', `/status-pages/${page.id}/subscribers`, { as: admin });
    expect(list.total).toBe(4);
    expect(list.counts).toEqual({ byStatus: { active: 2, pending: 2 }, byType: { email: 2, sms: 1, webhook: 1 } });
    const pendingOnly = await ok('GET', `/status-pages/${page.id}/subscribers?status=pending`, { as: admin });
    expect(pendingOnly.counts.byType).toEqual({ email: 1, sms: 1 });
    const sms = list.subscribers.find((s: Json) => s.type === 'sms');
    expect(sms).toMatchObject({ target: '+14155550100', source: 'import', status: 'pending', componentIds: page.components.map((c: Json) => c.id) });
    expect(sms).not.toHaveProperty('token');
    expect(sms).not.toHaveProperty('secret');
    // Pending imports get the double opt-in like everyone else.
    await processDeliveries(opsvorn.ctx);
    expect(mails.map((m) => m.to)).toEqual(['new@example.com']);
    expect(texts().map((t) => t.To)).toEqual(['+14155550100']);
    expect((await ok('GET', `/status-pages/${page.id}/subscribers?type=email&q=new`, { as: admin })).subscribers.map((s: Json) => s.target)).toEqual(['new@example.com']);

    const res = await call('GET', `/status-pages/${page.id}/subscribers/export.csv`, { as: admin });
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="import-subscribers.csv"');
    const lines = res.body.trim().split(/\r?\n/);
    expect(lines[0]).toBe('type,target,components,status,source,internal,created_at,confirmed_at');
    expect(lines).toHaveLength(5);
    expect(lines.find((l) => l.startsWith('sms,'))).toMatch(/^sms,\+14155550100,API;Website,pending,import,no,/);

    // Admins can resend confirmations to pending subscribers only.
    const pending = list.subscribers.find((s: Json) => s.target === 'new@example.com');
    const existing = list.subscribers.find((s: Json) => s.target === 'existing@example.com');
    expect((await call('POST', `/status-pages/${page.id}/subscribers/${pending.id}/resend`, { as: admin })).statusCode).toBe(200);
    expect((await call('POST', `/status-pages/${page.id}/subscribers/${existing.id}/resend`, { as: admin })).statusCode).toBe(400);
  });

  it('is limited to admins and checks targets and duplicates', async () => {
    const page = await createPage({ slug: 'guarded', title: 'Guarded' });
    expect((await call('GET', `/status-pages/${page.id}/subscribers`, { as: rita })).statusCode).toBe(403);
    expect((await call('POST', `/status-pages/${page.id}/subscribers`, { as: rita, body: { type: 'email', target: 'a@example.com' } })).statusCode).toBe(403);
    expect((await call('GET', `/status-pages/${page.id}/subscribers/export.csv`)).statusCode).toBe(401);
    expect((await call('POST', `/status-pages/${page.id}/subscribers`, { as: admin, body: { type: 'email', target: 'nope' } })).statusCode).toBe(400);
    expect((await call('POST', `/status-pages/${page.id}/subscribers`, { as: admin, body: { type: 'pager', target: 'x' } })).statusCode).toBe(400);
    await addSubscriber(page.id, { type: 'email', target: 'a@example.com' });
    expect((await call('POST', `/status-pages/${page.id}/subscribers`, { as: admin, body: { type: 'email', target: 'A@example.com' } })).statusCode).toBe(409);
    expect((await call('PATCH', `/status-pages/${page.id}/subscribers/not-an-id`, { as: admin, body: {} })).statusCode).toBe(404);
  });
});
