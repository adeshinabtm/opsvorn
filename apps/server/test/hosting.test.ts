import { randomBytes } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { statusPages } from '../src/db/schema';
import { createGateway } from '../src/hosting/gateway';
import { loadSystemSettings, setSetting } from '../src/engine/context';
import { hostedMailServer, useHostedMail } from '../src/notify/mail';
import { testMessage } from '../src/notify/build';
import { providers } from '../src/notify/providers';
import { fakeSmtp, listen } from './dashshare-helpers';

it.each([
  { timezone: 'America/Chicago', saved: 'America/Chicago' },
  { timezone: 'Mars/Olympus', saved: 'UTC' },
])('provisions a verified organization in $timezone and restores its hostname after a gateway restart', async ({ timezone, saved }) => {
  const origin = 'http://opsvorn.localhost';
  const key = randomBytes(32).toString('hex');
  const siteDir = await mkdtemp(join(tmpdir(), 'opsvorn-site-'));
  const worker = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' }, { origin, key });
  const url = await worker.app.listen({ host: '127.0.0.1', port: 0 });
  let code = '';
  const open = async () => {
    const server = await createGateway({ origin, siteDir, workers: [{ url, key }], sendCode: async (_to, value) => { code = value; } });
    await server.listen({ host: '127.0.0.1', port: 0 });
    return server;
  };
  let gateway = await open();
  const call = (host: string, path: string, body?: object, source = `http://${host}`, cookie = '') =>
    new Promise<{ status: number; text: string; cookie?: string }>((resolve, reject) => {
      const address = gateway.server.address();
      if (!address || typeof address === 'string') throw new Error('Gateway is not listening on TCP');
      const req = request({
        host: '127.0.0.1', port: address.port, path, method: body ? 'POST' : 'GET',
        headers: { host, origin: source, cookie, 'content-type': 'application/json' },
      }, (res) => {
        let text = '';
        res.on('data', (data) => text += data);
        res.on('end', () => resolve({ status: res.statusCode!, text, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  try {
    const root = 'opsvorn.localhost', host = `north.${root}`;
    const start = '/api/organizations/start', complete = '/api/organizations/complete';
    const input = { name: 'Example Owner', orgName: 'North Group', slug: 'north', email: 'owner@example.test', timezone };
    expect((await worker.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: {} })).statusCode).toBe(421);
    expect((await call(host, '/api/v1/auth/status')).status).toBe(404);
    expect((await call(root, start, input, 'https://example.test')).status).toBe(403);
    expect((await call(root, start, { ...input, slug: 'www' })).status).toBe(400);
    expect((await call(root, start, { ...input, slug: 'bad.name' })).status).toBe(400);
    expect((await call(root, start, { ...input, role: 'admin' })).status).toBe(400);
    const response = await call(root, start, input);
    expect(response.status).toBe(200);
    expect(code).toMatch(/^\d{8}$/);
    const password = randomBytes(18).toString('hex');
    const confirm = { challenge: JSON.parse(response.text).challenge, password, code };
    expect((await call(root, complete, { ...confirm, code: code === '10000000' ? '20000000' : '10000000' })).status).toBe(400);
    expect((await call(host, '/api/v1/auth/status')).status).toBe(404);
    expect(JSON.parse((await call(root, complete, confirm)).text)).toEqual({ workspace: `http://${host}` });
    expect((await call(root, complete, confirm)).status).toBe(400);
    expect((await call(root, start, input)).status).toBe(409);
    expect((await call(host, '/api/v1/auth/setup', input)).status).toBe(403);
    expect((await call(host, '/_opsvorn/assignment')).status).toBe(404);
    expect((await call(`${host}.example.test`, '/api/v1/auth/status')).status).toBe(404);
    const login = await call(host, '/api/v1/auth/login', { email: input.email, password });
    expect(login.status).toBe(200);
    expect(login.cookie).toBeTruthy();
    expect(JSON.parse(login.text).user.timezone).toBe(saved);
    await gateway.close();
    gateway = await open();
    const settings = await call(host, '/api/v1/settings', undefined, `http://${host}`, login.cookie);
    expect(JSON.parse(settings.text)).toMatchObject({
      baseUrl: `http://${host}`, general: { orgName: 'North Group' }, organization: { slug: 'north', createdAt: expect.any(String) },
    });
    expect((await call(root, start, { ...input, slug: 'another' })).status).toBe(503);
  } finally {
    await gateway.close();
    await worker.close();
    await rmdir(siteDir);
  }
}, 60_000);

it('serves status pages at the domains their organizations verified, and nothing at other hosts', async () => {
  const origin = 'http://opsvorn.localhost';
  const siteDir = await mkdtemp(join(tmpdir(), 'opsvorn-site-'));
  const workers: Array<{ url: string; key: string; close(): Promise<void> }> = [];
  const refused: string[] = [];
  for (const slug of ['north', 'harbor']) {
    const key = randomBytes(32).toString('hex');
    const { app, ctx, close } = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' }, { origin, key });
    workers.push({ url: await app.listen({ host: '127.0.0.1', port: 0 }), key, close });
    const post = async (url: string, payload: object, headers = {}) => app.inject({ method: 'POST', url, payload, headers: { host: `${slug}.opsvorn.localhost`, ...headers } });
    const owner = { email: `owner@${slug}.test`, password: randomBytes(18).toString('hex') };
    const claim = { ...owner, name: 'Owner', orgName: slug, slug, timezone: 'UTC' };
    await post('/_opsvorn/assignment', claim, { 'x-opsvorn-provision': key });
    const cookie = String((await post('/api/v1/auth/login', owner)).headers['set-cookie']).split(';')[0]!;
    const page = (customDomain: string, pageSlug = slug) => post('/api/v1/status-pages', { slug: pageSlug, title: `${slug} status`, customDomain }, { cookie });
    expect((await page(`status.${slug}.test`)).statusCode).toBe(200);
    expect((await page(`pending.${slug}.test`, 'pending')).statusCode).toBe(200);
    refused.push((await page('harbor.opsvorn.localhost', 'taken')).body, (await page('opsvorn.localhost', 'root')).body);
    await ctx.db.update(statusPages).set({ domainStatus: 'verified' }).where(eq(statusPages.slug, slug));
  }
  expect(refused).toEqual(Array(4).fill(expect.stringContaining("Opsvorn's own address")));
  const gateway = await createGateway({ origin, siteDir, workers: workers.map(({ url, key }) => ({ url, key })), sendCode: async () => {} });
  const get = async (host: string, url: string) => {
    const { port } = gateway.server.address() as { port: number };
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: url, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (data) => (body += data)).on('end', () => resolve({ status: res.statusCode!, body }));
      }).on('error', reject).end();
    });
  };
  try {
    await gateway.listen({ host: '127.0.0.1', port: 0 });
    for (const slug of ['north', 'harbor']) {
      expect(JSON.parse((await get(`status.${slug}.test`, '/api/v2/summary.json')).body).page.name).toBe(`${slug} status`);
      expect((await get(`status.${slug}.test`, '/_opsvorn/assignment')).status).toBe(404);
      expect((await get(`pending.${slug}.test`, '/api/v2/summary.json')).status).toBe(404);
    }
    expect((await get('opsvorn.localhost', '/demo/')).status).toBe(302);
    const allowed = async (domain: string) => (await get('127.0.0.1:3080', `/api/v1/public/status-domains/allowed?domain=${domain}`)).status;
    expect([await allowed('status.north.test'), await allowed('pending.north.test'), await allowed('example.com')]).toEqual([200, 404, 404]);
    // A worker that is down doesn't take the other organizations' domains with it.
    await workers.pop()!.close();
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    expect((await get('status.north.test', '/api/v2/summary.json')).status).toBe(200);
    expect((await get('status.harbor.test', '/api/v2/summary.json')).status).toBe(502);
  } finally {
    vi.useRealTimers();
    await gateway.close();
    await Promise.all(workers.map((w) => w.close()));
    await rmdir(siteDir);
  }
}, 60_000);

it('sends email for an organization that has no mail server of its own', async () => {
  const mails: string[] = [];
  const smtp = fakeSmtp(mails);
  const own = fakeSmtp(mails);
  vi.stubEnv('OPSVORN_MAIL_URL', `smtp://127.0.0.1:${await listen(smtp)}`);
  vi.stubEnv('OPSVORN_MAIL_FROM', 'Opsvorn <alerts@mail.test>');
  const key = randomBytes(32).toString('hex');
  const worker = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' }, { origin: 'http://opsvorn.localhost', key });
  const { ctx } = worker;
  let cookie = '';
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, extra = {}) => {
    const res = await worker.app.inject({ method, url, payload, headers: { host: 'north.opsvorn.localhost', cookie, ...extra } });
    expect(res.statusCode, res.body).toBe(200);
    return res;
  };
  const sendTest = async () => (await call('POST', '/api/v1/settings/test-email', { to: 'rita@example.test' })).json();
  const email = async () => (await call('GET', '/api/v1/settings')).json().email;
  try {
    const owner = { email: 'owner@example.test', password: randomBytes(18).toString('hex') };
    const claim = { ...owner, name: 'Owner', orgName: 'Mail Group', slug: 'north', timezone: 'UTC' };
    await call('POST', '/_opsvorn/assignment', claim, { 'x-opsvorn-provision': key });
    cookie = String((await call('POST', '/api/v1/auth/login', owner)).headers['set-cookie']).split(';')[0]!;

    const settings = await call('GET', '/api/v1/settings');
    expect(settings.json()).toMatchObject({ smtp: {}, email: { ready: true, builtIn: { sent: 0, limit: 2_000, active: true } } });
    expect(settings.body).not.toMatch(/127\.0\.0\.1|mail\.test/);

    expect(await sendTest()).toEqual({ ok: true });
    expect(mails.at(-1)).toMatch(/^From: Opsvorn <alerts@mail\.test>$/m);
    expect((await email()).builtIn.sent).toBe(1);

    await setSetting(ctx.db, 'built_in_mail_usage', { day: new Date().toISOString().slice(0, 10), sent: 2_000 });
    expect(await sendTest()).toMatchObject({ ok: false, error: expect.stringContaining('emails for today are used up') });
    await providers.email!.send({ to: 'rita@example.test' }, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), { settings: await loadSystemSettings(ctx.db), baseUrl: ctx.config.baseUrl, page: true });
    expect(mails).toHaveLength(2);

    await call('PUT', '/api/v1/settings', { smtp: { host: '127.0.0.1', port: await listen(own), secure: false, from: 'ops@north.test' } });
    expect((await email()).builtIn.active).toBe(false);
    expect(await sendTest()).toEqual({ ok: true });
    expect(mails.at(-1)).toMatch(/^From: ops@north\.test$/m);
  } finally {
    vi.unstubAllEnvs();
    useHostedMail(null, null);
    await worker.close();
    smtp.close();
    own.close();
  }
});

it('only accepts an encrypted mail server for organizations on the internet', () => {
  const from = 'Opsvorn <alerts@mail.test>';
  expect(hostedMailServer('https://opsvorn.com', 'smtps://key:p%40ss@smtp.mail.test', from)).toEqual({ host: 'smtp.mail.test', port: 465, secure: true, user: 'key', pass: 'p@ss', from });
  expect(() => hostedMailServer('https://opsvorn.com', 'smtp://127.0.0.1:2525', from)).toThrow(/smtps/);
  expect(() => hostedMailServer('http://opsvorn.localhost', 'smtp://smtp.mail.test:587', from)).toThrow(/smtps/);
  expect(() => hostedMailServer('https://opsvorn.com', 'smtps://smtp.mail.test', undefined)).toThrow(/together/);
  expect(hostedMailServer('https://opsvorn.com', undefined, undefined)).toBeNull();
});
