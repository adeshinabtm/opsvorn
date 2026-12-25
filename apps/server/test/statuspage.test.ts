import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { checkResults, monitorDailyStats, monitors, statusPages } from '../src/db/schema';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { flushAnalytics } from '../src/statuspages/analytics';
import { checkDomains, setStatusDnsServers } from '../src/statuspages/domains';
import { refreshExternal } from '../src/statuspages/external';
import { invalidatePublic } from '../src/statuspages/public';

type Json = Record<string, any>;
interface Account {
  id: string;
  cookie: string;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let viewer: Account;
let rita: Account;
let monitorA: string;
let monitorB: string;
let dns: dgram.Socket;
let summary: http.Server;
let summaryUrl: string;
const txt = new Map<string, string[]>();
const HOUR = 3_600_000;
const webDist = path.join(__dirname, `.statuspage-web-${process.pid}`);

function cookieOf(res: LightMyRequestResponse, name = 'opsvorn_session'): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith(`${name}=`));
  if (!found) throw new Error(`no ${name} cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

interface CallOptions {
  body?: unknown;
  as?: Account;
  cookie?: string;
  headers?: Record<string, string>;
  ip?: string;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  const cookie = [opts.as?.cookie, opts.cookie].filter(Boolean).join('; ');
  return opsvorn.app.inject({
    method: method as 'GET',
    url: /^\/(status-pages|public)\//.test(url) || url === '/status-pages' ? `/api/v1${url}` : url,
    payload: opts.body as string | undefined,
    headers: { ...(cookie ? { cookie } : {}), ...opts.headers },
    ...(opts.ip ? { remoteAddress: opts.ip } : {}),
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
  const { user } = await ok('POST', '/api/v1/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/api/v1/auth/login', { body: { email, password } });
  return { id: user.id, cookie: cookieOf(res) };
}

async function newMonitor(name: string, status: string): Promise<string> {
  const [m] = await opsvorn.ctx.db
    .insert(monitors)
    .values({ name, type: 'http', config: { url: `https://${name.toLowerCase()}.example.com` }, status })
    .returning({ id: monitors.id });
  return m!.id;
}

const createPage = (body: Json) => ok('POST', '/status-pages', { as: admin, body: { published: true, ...body } });
const updatePage = (id: string, body: Json) => ok('PUT', `/status-pages/${id}`, { as: admin, body });
const declare = (body: Json) => ok('POST', '/api/v1/incidents', { as: rita, body });

/** Minimal DNS server answering TXT questions from `txt`. */
function startDns(): Promise<number> {
  dns = dgram.createSocket('udp4');
  dns.on('message', (msg, rinfo) => {
    let off = 12;
    const labels: string[] = [];
    while (msg[off]) {
      labels.push(msg.subarray(off + 1, off + 1 + msg[off]!).toString());
      off += msg[off]! + 1;
    }
    off += 1;
    const qtype = msg.readUInt16BE(off);
    const question = msg.subarray(12, off + 4);
    const records = qtype === 16 ? (txt.get(labels.join('.').toLowerCase()) ?? []) : [];
    const header = Buffer.alloc(12);
    header.writeUInt16BE(msg.readUInt16BE(0), 0);
    header.writeUInt16BE(records.length ? 0x8180 : 0x8183, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(records.length, 6);
    const answers = records.map((value) => {
      const data = Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);
      const rr = Buffer.alloc(12);
      rr.writeUInt16BE(0xc00c, 0);
      rr.writeUInt16BE(16, 2);
      rr.writeUInt16BE(1, 4);
      rr.writeUInt32BE(60, 6);
      rr.writeUInt16BE(data.length, 10);
      return Buffer.concat([rr, data]);
    });
    dns.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => dns.bind(0, '127.0.0.1', () => resolve(dns.address().port)));
}

beforeAll(async () => {
  fs.mkdirSync(webDist, { recursive: true });
  fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><head><title>Opsvorn</title></head><body><div id="root"></div></body></html>');
  setStatusDnsServers([`127.0.0.1:${await startDns()}`]);
  summary = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        page: { name: 'Stripe' },
        status: { indicator: 'minor', description: 'Minor Service Outage' },
        components: [
          { name: 'API', status: 'degraded_performance' },
          { name: 'Dashboard', status: 'operational' },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => summary.listen(0, '127.0.0.1', resolve));
  summaryUrl = `http://127.0.0.1:${(summary.address() as AddressInfo).port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', webDist });
  const res = await call('POST', '/api/v1/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  viewer = await addUser('Vic', 'viewer');
  rita = await addUser('Rita', 'responder');
  monitorA = await newMonitor('Api', 'up');
  monitorB = await newMonitor('Db', 'down');
});

afterAll(async () => {
  setStatusDnsServers(null);
  await incidentWorkIdle(opsvorn.ctx);
  await opsvorn?.close();
  dns?.close();
  summary?.closeAllConnections();
  await new Promise((resolve) => summary?.close(resolve));
  fs.rmSync(webDist, { recursive: true, force: true });
});

describe('managing status pages', () => {
  it('stores groups, internal components, theme, language and subscription settings', async () => {
    const page = await createPage({
      slug: 'settings',
      title: 'Settings',
      components: [
        { name: 'API', group: 'Core', monitorIds: [monitorA] },
        { name: 'Primary DB', group: 'Core', audience: 'internal', monitorIds: [monitorB] },
      ],
      theme: { brandColor: '#2563eb', mode: 'dark', logoUrl: 'https://cdn.example.com/logo.svg', supportUrl: 'mailto:help@example.com' },
      locale: 'es',
      strings: { 'overall.operational': 'Todo bien', 'not.a.key': 'x' },
      subscriptions: { sms: true, maxPerHour: 5 },
      options: { showResponseTime: false },
    });
    expect(page.components.map((c: Json) => [c.name, c.group, c.audience])).toEqual([
      ['API', 'Core', undefined],
      ['Primary DB', 'Core', 'internal'],
    ]);
    expect(page).toMatchObject({ locale: 'es', strings: { 'overall.operational': 'Todo bien' }, theme: { brandColor: '#2563eb', mode: 'dark' }, hasPassword: false });
    expect(page.strings).not.toHaveProperty('not.a.key');
    expect(page.subscriptions).toMatchObject({ sms: true, maxPerHour: 5 });
    expect(page.url).toBe('http://opsvorn.test/status/settings');
    expect(page).not.toHaveProperty('accessPasswordHash');
    expect(page).not.toHaveProperty('domainToken');

    // Settings left out of an update are kept.
    const updated = await updatePage(page.id, { slug: 'settings', title: 'Settings!', components: page.components });
    expect(updated).toMatchObject({ title: 'Settings!', locale: 'es', theme: { brandColor: '#2563eb' }, subscriptions: { sms: true } });
    expect(updated.components.map((c: Json) => c.id)).toEqual(page.components.map((c: Json) => c.id));
  });

  it('rejects unsafe or inconsistent settings', async () => {
    const bad = async (body: Json) => (await call('POST', '/status-pages', { as: admin, body: { slug: 'bad-page', title: 'Bad', ...body } })).statusCode;
    expect(await bad({ slug: 'api' })).toBe(400);
    expect(await bad({ theme: { logoUrl: 'javascript:alert(1)' } })).toBe(400);
    expect(await bad({ theme: { brandColor: 'red;}body{display:none' } })).toBe(400);
    expect(await bad({ access: 'password' })).toBe(400);
    expect(await bad({ access: 'ip' })).toBe(400);
    expect(await bad({ access: 'ip', ipAllowlist: ['10.0.0.0/40'] })).toBe(400);
    expect(await bad({ customDomain: 'opsvorn.test' })).toBe(400);
    expect(await bad({ components: [{ name: 'X', external: { url: 'ftp://example.com' } }] })).toBe(400);
    expect((await call('POST', '/status-pages', { as: viewer, body: { slug: 'nope', title: 'Nope' } })).statusCode).toBe(403);
  });
});

describe('the public page', () => {
  let page: Json;
  beforeAll(async () => {
    page = await createPage({
      slug: 'acme',
      title: 'Acme <Status>',
      components: [
        { name: 'API', group: 'Platform', monitorIds: [monitorA] },
        { name: 'Website', group: 'Platform' },
        { name: 'Primary DB', group: 'Data', audience: 'internal', monitorIds: [monitorB] },
      ],
    });
    const day = new Date().toISOString().slice(0, 10);
    await opsvorn.ctx.db.insert(monitorDailyStats).values([
      { monitorId: monitorA, day, total: 200, up: 199, down: 1, latencySum: 200 * 120, latencyMax: 300 },
      { monitorId: monitorB, day, total: 100, up: 50, down: 50, latencySum: 100 * 80, latencyMax: 200 },
    ]);
    const now = Date.now();
    await opsvorn.ctx.db.insert(checkResults).values(
      [0, 1, 2, 3].map((i) => ({ monitorId: monitorA, locationId: 'local', status: 'up', latencyMs: 100 + i * 10, createdAt: new Date(now - i * 600_000) })),
    );
    invalidatePublic(opsvorn.ctx);
  });

  it('hides internal components from the public and shows them to signed-in people', async () => {
    const anon = await call('GET', '/public/status-pages/acme');
    expect(anon.headers['cache-control']).toBe('public, max-age=15');
    const pub = anon.json();
    expect(pub.components.map((c: Json) => [c.name, c.group, c.status])).toEqual([
      ['API', 'Platform', 'operational'],
      ['Website', 'Platform', 'operational'],
    ]);
    expect(pub.overall).toBe('operational');
    expect(pub.uptime).toBeCloseTo(99.5, 1);
    expect(pub.viewer).toEqual({ signedIn: false, internal: false, canEdit: false, pageId: null });
    expect(JSON.stringify(pub)).not.toContain('Primary DB');

    const inside = await call('GET', '/public/status-pages/acme', { as: viewer });
    expect(inside.headers['cache-control']).toBe('private, no-store');
    const internal = inside.json();
    expect(internal.components.find((c: Json) => c.name === 'Primary DB')).toMatchObject({ internal: true, status: 'major_outage', group: 'Data' });
    expect(internal.overall).toBe('major_outage');
    expect(internal.viewer).toMatchObject({ signedIn: true, internal: true, canEdit: false, pageId: page.id });
    expect((await ok('GET', '/public/status-pages/acme', { as: admin })).viewer.canEdit).toBe(true);
    // Signed-in people can preview what the public sees.
    expect((await ok('GET', '/public/status-pages/acme?audience=public', { as: viewer })).components).toHaveLength(2);
  });

  it('keeps incidents about internal components off the public page', async () => {
    const [api, , db] = page.components;
    const internalOnly = await declare({ statusPageId: page.id, title: 'Replica lag', impact: 'minor', message: 'Replication is behind.', componentIds: [db.id] });
    const visible = await declare({ statusPageId: page.id, title: 'API errors', impact: 'major', message: 'Investigating <b>errors</b>.', componentIds: [api.id, db.id] });
    invalidatePublic(opsvorn.ctx);
    const pub = await ok('GET', '/public/status-pages/acme');
    expect(pub.activeIncidents.map((i: Json) => i.title)).toEqual(['API errors']);
    expect(pub.activeIncidents[0].componentIds).toEqual([api.id]);
    expect(pub.components[0].status).toBe('partial_outage');
    const today = pub.components[0].days.at(-1);
    expect(today.incidents.map((i: Json) => i.title)).toEqual(['API errors']);
    const internal = await ok('GET', '/public/status-pages/acme', { as: viewer });
    expect(internal.activeIncidents.map((i: Json) => i.title).sort()).toEqual(['API errors', 'Replica lag']);

    expect((await ok('GET', `/public/status-pages/acme/incidents/${visible.id}`)).title).toBe('API errors');
    expect((await call('GET', `/public/status-pages/acme/incidents/${internalOnly.id}`)).statusCode).toBe(404);
    expect((await ok('GET', `/public/status-pages/acme/incidents/${internalOnly.id}`, { as: viewer })).title).toBe('Replica lag');
    expect((await call('GET', '/public/status-pages/acme/incidents/not-a-uuid')).statusCode).toBe(404);

    const history = await ok('GET', '/public/status-pages/acme/history');
    expect(history.incidents.map((i: Json) => i.title)).toEqual(['API errors']);

    await ok('POST', `/api/v1/incidents/${visible.id}/updates`, { as: rita, body: { status: 'resolved', message: 'Fixed.' } });
    await ok('POST', `/api/v1/incidents/${internalOnly.id}/updates`, { as: rita, body: { status: 'resolved', message: 'Caught up.' } });
  });

  it('serves response times for public components only', async () => {
    const [api, website, db] = page.components;
    const metrics = await ok('GET', `/public/status-pages/acme/metrics?component=${api.id}&range=24h`);
    expect(metrics.range).toBe('24h');
    expect(metrics.points.some((p: Json) => p.avg !== null)).toBe(true);
    expect((await call('GET', `/public/status-pages/acme/metrics?component=${db.id}`)).statusCode).toBe(404);
    expect((await call('GET', `/public/status-pages/acme/metrics?component=${website.id}`)).statusCode).toBe(404);
  });

  it('answers the Statuspage.io API', async () => {
    const res = await call('GET', '/status/acme/api/v2/summary.json');
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const s = res.json();
    expect(s.page).toMatchObject({ id: page.id, name: 'Acme <Status>', url: 'http://opsvorn.test/status/acme' });
    expect(s.status).toEqual({ indicator: 'none', description: 'All Systems Operational' });
    const names = s.components.filter((c: Json) => !c.group).map((c: Json) => c.name);
    expect(names).toEqual(['API', 'Website']);
    const group = s.components.find((c: Json) => c.group);
    expect(group).toMatchObject({ name: 'Platform', components: expect.arrayContaining(s.components.filter((c: Json) => c.group_id === group.id).map((c: Json) => c.id)) });
    expect(s.components.every((c: Json) => c.status === 'operational')).toBe(true);
    expect(s.incidents).toEqual([]);

    expect((await ok('GET', '/status/acme/api/v2/status.json')).status.indicator).toBe('none');
    const incidents = await ok('GET', '/status/acme/api/v2/incidents.json');
    expect(incidents.incidents.map((i: Json) => [i.name, i.status, i.impact])).toEqual([['API errors', 'resolved', 'major']]);
    expect(incidents.incidents[0].incident_updates.map((u: Json) => u.body)).toEqual(['Fixed.', 'Investigating <b>errors</b>.']);
    expect((await ok('GET', '/status/acme/api/v2/incidents/unresolved.json')).incidents).toEqual([]);
    expect((await ok('GET', '/status/acme/api/v2/scheduled-maintenances/upcoming.json')).scheduled_maintenances).toEqual([]);
    expect((await call('GET', '/status/nope/api/v2/summary.json')).statusCode).toBe(404);
  });

  it('publishes RSS and Atom feeds', async () => {
    const rss = await call('GET', '/status/acme/history.rss');
    expect(rss.headers['content-type']).toContain('application/rss+xml');
    expect(rss.body).toContain('<title>Acme &lt;Status&gt; - Incident history</title>');
    expect(rss.body).toContain('API errors');
    expect(rss.body).not.toContain('Replica lag');
    const atom = await call('GET', '/status/acme/history.atom');
    expect(atom.headers['content-type']).toContain('application/atom+xml');
    expect(atom.body).toContain('<feed xmlns="http://www.w3.org/2005/Atom"');
  });

  it('draws badges for the page and its components', async () => {
    const overall = await call('GET', '/status/acme/badge.svg');
    expect(overall.headers['content-type']).toContain('image/svg+xml');
    expect(overall.body).toContain('operational');
    const uptime = await call('GET', '/status/acme/badge.svg?component=API&style=uptime&days=7');
    expect(uptime.body).toContain('99.50%');
    expect((await call('GET', '/status/acme/badge.svg?component=Primary%20DB')).body).toContain('unknown');
    expect((await call('GET', `/api/v1/badge/${monitorA}/status.svg`)).body).toContain('up');
    // A monitor only on an internal component is not public.
    expect((await call('GET', `/api/v1/badge/${monitorB}/status.svg`)).body).toContain('unknown');
  });

  it('serves an embeddable widget and status card', async () => {
    const js = await call('GET', '/status-widget/acme.js');
    expect(js.headers['content-type']).toContain('application/javascript');
    expect(js.headers['access-control-allow-origin']).toBe('*');
    expect(js.body).toContain('/status/acme/api/v2/summary.json');
    expect(js.body).not.toContain('Acme <Status>');
    expect((await call('GET', '/status-widget/missing.js')).statusCode).toBe(404);

    const card = await call('GET', '/status-embed/acme?theme=dark');
    expect(card.statusCode).toBe(200);
    expect(card.headers['x-frame-options']).toBeUndefined();
    expect(card.headers['content-security-policy']).toContain('frame-ancestors *');
    expect(card.body).toContain('Acme &lt;Status&gt;');
    expect(card.body).not.toContain('Primary DB');
    // Everything else keeps its frame protection.
    expect((await call('GET', '/status/acme/badge.svg')).headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it('counts views, unique visitors and referrers', async () => {
    const view = (ua: string, referrer?: string) =>
      call('POST', '/public/status-pages/acme/view', { body: { referrer }, headers: { 'user-agent': ua, 'x-forwarded-for': '203.0.113.9' } });
    expect((await view('Firefox', 'https://news.example.com/item?id=1')).statusCode).toBe(204);
    await view('Firefox');
    await view('Safari', 'https://news.example.com/other');
    await flushAnalytics(opsvorn.ctx);
    const stats = await ok('GET', `/status-pages/${page.id}/analytics?days=7`, { as: admin });
    expect(stats.totals).toMatchObject({ views: 3, visitors: 2 });
    expect(stats.referrers).toEqual([{ host: 'news.example.com', views: 2 }]);
    expect(stats.totals.apiCalls).toBeGreaterThan(0);
    expect((await call('GET', `/status-pages/${page.id}/analytics`, { as: viewer })).statusCode).toBe(403);
  });
});

describe('private pages', () => {
  it('asks for a password and remembers it until the password changes', async () => {
    const page = await createPage({ slug: 'partners', title: 'Partners', access: 'password', accessPassword: 'open-sesame', components: [{ name: 'API' }] });
    expect(page.hasPassword).toBe(true);
    const denied = await call('GET', '/public/status-pages/partners');
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ access: 'password', title: 'Partners' });
    // The page itself still loads (to show the password form) but asks not to be indexed.
    const html = await call('GET', '/status/partners');
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('<div id="root">');
    expect(html.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect((await call('GET', '/status/partners/api/v2/summary.json')).statusCode).toBe(401);
    expect((await call('GET', '/status/partners/badge.svg')).body).toContain('unknown');
    expect((await call('GET', '/status-widget/partners.js')).statusCode).toBe(404);
    expect((await call('GET', '/status-embed/partners')).statusCode).toBe(401);

    expect((await call('POST', '/public/status-pages/partners/unlock', { body: { password: 'wrong' } })).statusCode).toBe(401);
    const unlocked = await call('POST', '/public/status-pages/partners/unlock', { body: { password: 'open-sesame' } });
    expect(unlocked.statusCode).toBe(200);
    const access = cookieOf(unlocked, `opsvorn_sp_${page.id.replace(/-/g, '').slice(0, 16)}`);
    const pub = await call('GET', '/public/status-pages/partners', { cookie: access });
    expect(pub.statusCode).toBe(200);
    expect(pub.headers['cache-control']).toBe('private, no-store');
    expect(pub.json().viewer.internal).toBe(false);
    expect((await call('GET', '/status/partners/api/v2/status.json', { cookie: access })).statusCode).toBe(200);
    // Signed-in people never need the password.
    expect((await call('GET', '/public/status-pages/partners', { as: viewer })).statusCode).toBe(200);

    await updatePage(page.id, { slug: 'partners', title: 'Partners', components: page.components, accessPassword: 'new-password' });
    expect((await call('GET', '/public/status-pages/partners', { cookie: access })).statusCode).toBe(401);
  });

  it('limits password guesses', async () => {
    await createPage({ slug: 'guarded', title: 'Guarded', access: 'password', accessPassword: 'secret-1' });
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await call('POST', '/public/status-pages/guarded/unlock', { body: { password: 'nope' }, ip: '198.51.100.7' })).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('requires signing in for SSO pages', async () => {
    await createPage({ slug: 'staff', title: 'Staff', access: 'sso' });
    expect((await call('GET', '/public/status-pages/staff')).json()).toMatchObject({ access: 'sso' });
    expect((await call('GET', '/public/status-pages/staff', { as: viewer })).statusCode).toBe(200);
  });

  it('lets allowed networks in and shows them internal components', async () => {
    await createPage({ slug: 'office', title: 'Office', access: 'ip', ipAllowlist: ['10.0.0.0/8'], components: [{ name: 'VPN', audience: 'internal' }] });
    const outside = await call('GET', '/public/status-pages/office', { ip: '203.0.113.5' });
    expect(outside.statusCode).toBe(403);
    expect(outside.json().access).toBe('ip');
    const inside = await ok('GET', '/public/status-pages/office', { ip: '10.4.5.6' });
    expect(inside.components.map((c: Json) => c.name)).toEqual(['VPN']);
    expect(inside.viewer).toMatchObject({ signedIn: false, internal: true });
  });

  it('hides unpublished pages from everyone but signed-in people', async () => {
    await createPage({ slug: 'draft', title: 'Draft', published: false });
    expect((await call('GET', '/public/status-pages/draft')).statusCode).toBe(404);
    expect((await call('GET', '/status/draft/api/v2/status.json')).statusCode).toBe(404);
    expect((await call('GET', '/public/status-pages/draft', { as: viewer })).statusCode).toBe(200);
  });
});

describe('custom domains', () => {
  let page: Json;

  it('verifies ownership with a DNS TXT record', async () => {
    page = await createPage({ slug: 'branded', title: 'Branded', components: [{ name: 'API' }] });
    page = await updatePage(page.id, { slug: 'branded', title: 'Branded', components: page.components, customDomain: 'https://Status.Branded.test/' });
    expect(page.customDomain).toBe('status.branded.test');
    expect(page.domainStatus).toBe('pending');
    expect(page.domain).toMatchObject({ cname: { name: 'status.branded.test', value: 'opsvorn.test' }, txt: { name: '_opsvorn-challenge.status.branded.test' } });
    expect(page.url).toBe('http://opsvorn.test/status/branded');

    let check = await ok('POST', `/status-pages/${page.id}/domain/verify`, { as: admin });
    expect(check).toMatchObject({ status: 'failed', error: 'No TXT record found at _opsvorn-challenge.status.branded.test' });
    // Not answered on the domain (and no certificate for it) until verified.
    expect((await call('GET', '/api/v2/status.json', { headers: { host: 'status.branded.test' } })).statusCode).toBe(404);
    expect((await call('GET', '/public/status-domains/allowed?domain=status.branded.test')).statusCode).toBe(404);

    txt.set('_opsvorn-challenge.status.branded.test', ['opsvorn-verify=wrong']);
    check = await ok('POST', `/status-pages/${page.id}/domain/verify`, { as: admin });
    expect(check.error).toContain('has a different value');

    txt.set('_opsvorn-challenge.status.branded.test', [page.domain.txt.value]);
    check = await ok('POST', `/status-pages/${page.id}/domain/verify`, { as: admin });
    expect(check).toMatchObject({ status: 'verified', error: null });
    expect(await ok('GET', '/public/status-domains/allowed?domain=status.branded.test')).toEqual({ ok: true });
    expect((await call('GET', '/public/status-domains/allowed?domain=opsvorn.test')).statusCode).toBe(404);
    expect((await ok('GET', `/status-pages/${page.id}`, { as: admin })).url).toBe('http://status.branded.test');
  });

  it('serves the page, its API and feeds on the domain', async () => {
    const host = { host: 'status.branded.test' };
    const root = await call('GET', '/', { headers: host });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain(`history.replaceState(null,'',"/status/branded"+location.search+location.hash)`);
    expect(root.headers['x-robots-tag']).toBeUndefined();
    expect((await call('GET', '/status/branded')).headers['x-robots-tag']).toBeUndefined();
    const summaryJson = await ok('GET', '/api/v2/summary.json', { headers: host });
    expect(summaryJson.page).toMatchObject({ name: 'Branded', url: 'http://status.branded.test' });
    expect((await call('GET', '/history.rss', { headers: host })).body).toContain('<rss');
    expect((await call('GET', '/badge.svg', { headers: host })).body).toContain('<svg');
    expect((await call('GET', '/embed', { headers: host })).body).toContain('Branded');
    expect((await call('GET', '/widget.js', { headers: host })).body).toContain('/status/branded/api/v2/summary.json');

    // Opsvorn's own host keeps serving the app.
    const app = await call('GET', '/', { headers: { host: 'opsvorn.test' } });
    expect(app.statusCode).toBe(200);
    expect(app.body).not.toContain('replaceState');
    expect((await call('GET', '/api/v2/summary.json', { headers: { host: 'opsvorn.test' } })).statusCode).toBe(404);
  });

  it('keeps answering for 3 days when the TXT record goes missing, then stops', async () => {
    const record = '_opsvorn-challenge.status.branded.test';
    const host = { host: 'status.branded.test' };
    const ago = (ms: number) => new Date(Date.now() - ms);
    const recheck = async (set: Partial<typeof statusPages.$inferInsert>) => {
      await opsvorn.ctx.db.update(statusPages).set(set).where(eq(statusPages.id, page.id));
      await checkDomains(opsvorn.ctx);
      return (await ok('GET', `/status-pages/${page.id}`, { as: admin })).domain;
    };

    // Verified domains are checked again every 6 hours.
    txt.delete(record);
    let domain = await recheck({ domainCheckedAt: ago(5 * HOUR) });
    expect(domain).toMatchObject({ status: 'verified', lostAt: null });
    domain = await recheck({ domainCheckedAt: ago(7 * HOUR) });
    expect(domain).toMatchObject({ status: 'verified', error: `No TXT record found at ${record}` });
    expect(Date.parse(domain.revokesAt) - Date.parse(domain.lostAt)).toBe(72 * HOUR);
    expect((await call('GET', '/api/v2/status.json', { headers: host })).statusCode).toBe(200);

    // While it is missing, it is checked hourly, and coming back clears the warning.
    txt.set(record, [page.domain.txt.value]);
    domain = await recheck({ domainCheckedAt: ago(2 * HOUR) });
    expect(domain).toMatchObject({ status: 'verified', error: null, lostAt: null, revokesAt: null });

    txt.delete(record);
    expect((await recheck({ domainCheckedAt: ago(7 * HOUR) })).lostAt).toBeTruthy();
    domain = await recheck({ domainCheckedAt: ago(2 * HOUR), domainLostAt: ago(73 * HOUR) });
    expect(domain).toMatchObject({ status: 'failed', lostAt: null });
    expect((await call('GET', '/api/v2/status.json', { headers: host })).statusCode).toBe(404);
    expect((await call('GET', '/public/status-domains/allowed?domain=status.branded.test')).statusCode).toBe(404);

    txt.set(record, [page.domain.txt.value]);
    expect(await ok('POST', `/status-pages/${page.id}/domain/verify`, { as: admin })).toMatchObject({ status: 'verified', lostAt: null });
    expect((await call('GET', '/api/v2/status.json', { headers: host })).statusCode).toBe(200);
  });

  it('starts over when the domain changes and stops answering when it is removed', async () => {
    const changed = await updatePage(page.id, { slug: 'branded', title: 'Branded', components: page.components, customDomain: 'status2.branded.test' });
    expect(changed).toMatchObject({ customDomain: 'status2.branded.test', domainStatus: 'pending' });
    expect(changed.domain.txt.value).not.toBe(page.domain.txt.value);
    const cleared = await updatePage(page.id, { slug: 'branded', title: 'Branded', components: page.components, customDomain: null });
    expect(cleared).toMatchObject({ customDomain: null, domainStatus: 'none', domain: null });
    expect((await call('GET', '/api/v2/status.json', { headers: { host: 'status.branded.test' } })).statusCode).toBe(404);
  });

  it('will not let two pages claim one domain', async () => {
    const other = await createPage({ slug: 'other', title: 'Other' });
    await opsvorn.ctx.db.update(statusPages).set({ customDomain: 'taken.example.test' }).where(eq(statusPages.id, other.id));
    const res = await call('PUT', `/status-pages/${page.id}`, { as: admin, body: { slug: 'branded', title: 'Branded', customDomain: 'taken.example.test' } });
    expect(res.statusCode).toBe(409);
  });
});

describe('third-party components', () => {
  it('shows the state of a component on another Statuspage-compatible page', async () => {
    const page = await createPage({
      slug: 'vendors',
      title: 'Vendors',
      components: [{ name: 'Payments', monitorIds: [monitorA], external: { url: `${summaryUrl}/api/v2/summary.json`, componentName: 'API' } }],
    });
    expect(page.components[0]).toMatchObject({ monitorIds: [], external: { url: summaryUrl, componentName: 'API' } });
    expect(await refreshExternal(opsvorn.ctx)).toBeGreaterThanOrEqual(1);
    invalidatePublic(opsvorn.ctx);
    const pub = await ok('GET', '/public/status-pages/vendors');
    expect(pub.components[0]).toMatchObject({ name: 'Payments', status: 'degraded', external: { url: summaryUrl, name: 'Stripe' } });
    expect(pub.overall).toBe('degraded');
  });
});

describe('one-click unsubscribe', () => {
  it('unsubscribes from a mail client and sends people following links to the manage page', async () => {
    const page = await createPage({ slug: 'unsub', title: 'Unsub' });
    const sub = await ok('POST', `/status-pages/${page.id}/subscribers`, { as: admin, body: { type: 'email', target: 'reader@example.com', skipConfirmation: true } });
    const token = new URL(sub.manageUrl).searchParams.get('manage')!;
    const get = await call('GET', `/status/unsub/unsubscribe?token=${token}`);
    expect(get.statusCode).toBe(302);
    expect(get.headers.location).toBe(`http://opsvorn.test/status/unsub?manage=${token}`);
    const post = await opsvorn.app.inject({
      method: 'POST',
      url: `/status/unsub/unsubscribe?token=${token}`,
      payload: 'List-Unsubscribe=One-Click',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(post.statusCode).toBe(200);
    const list = await ok('GET', `/status-pages/${page.id}/subscribers`, { as: admin });
    expect(list.subscribers[0]).toMatchObject({ target: 'reader@example.com', status: 'unsubscribed' });
    expect((await call('POST', `/status/unsub/unsubscribe?token=${'x'.repeat(32)}`)).statusCode).toBe(404);
  });
});
