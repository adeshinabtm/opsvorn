import { randomBytes } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createVigil } from '../src/app';
import { createGateway } from '../src/hosting/gateway';
import { starterQuantities } from '../src/shared/hosting';

it.each([
  { tier: 'team', quantities: { ...starterQuantities, seats: 10, hosts: 2, logs: 100 }, monthlyCents: 18056 },
  { tier: 'free', quantities: { ...starterQuantities, hosts: 1, logs: 1 }, monthlyCents: 0 },
])('provisions a verified $tier organization and restores its hostname and estimate after a gateway restart', async ({ tier, quantities, monthlyCents }) => {
  const origin = 'http://opsvorn.localhost';
  const key = randomBytes(32).toString('hex');
  const siteDir = await mkdtemp(join(tmpdir(), 'opsvorn-site-'));
  const worker = await createVigil({ dataDir: ':memory:', engine: false, logLevel: 'error' }, { origin, key });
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
    const input = {
      name: 'Example Owner', orgName: 'North Group', slug: 'north', email: 'owner@example.test', cycle: 'monthly', quantities,
      // Older clients omit the tier and must retain their Team rates.
      ...(tier === 'free' && { tier }),
    };
    expect((await worker.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: {} })).statusCode).toBe(421);
    expect((await call(host, '/api/v1/auth/status')).status).toBe(404);
    expect((await call(root, start, input, 'https://example.test')).status).toBe(403);
    expect((await call(root, start, { ...input, slug: 'www' })).status).toBe(400);
    expect((await call(root, start, { ...input, slug: 'bad.name' })).status).toBe(400);
    expect((await call(root, start, { ...input, tier: 'free', quantities: { ...quantities, hosts: 2 } })).status).toBe(400);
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
    await gateway.close();
    gateway = await open();
    const settings = await call(host, '/api/v1/settings', undefined, `http://${host}`, login.cookie);
    expect(JSON.parse(settings.text)).toMatchObject({
      baseUrl: `http://${host}`, general: { orgName: 'North Group' }, organization: { slug: 'north', tier, cycle: 'monthly', quantities, estimate: { monthlyCents, termCents: monthlyCents } },
    });
    expect((await call(root, start, { ...input, slug: 'another' })).status).toBe(503);
  } finally {
    await gateway.close();
    await worker.close();
    await rmdir(siteDir);
  }
}, 60_000);
