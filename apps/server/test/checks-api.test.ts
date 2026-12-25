// Monitor API behaviour specific to protocol checks: secrets are masked for viewers and survive a round trip,
// configs are validated against the protocol specs, and "Test now" runs against a live (fake) server.
import type { LightMyRequestResponse } from 'fastify';
import YAML from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { checkResults } from '../src/db/schema';
import { fakeRedis } from './checks-fakes';

type Json = Record<string, any>;
interface Account {
  cookie: string;
}

const MASK = '••••••••';
let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let responder: Account;
let viewer: Account;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, as?: Account, body?: unknown) {
  return opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: as ? { cookie: as.cookie } : {} });
}

async function ok<T = Json>(method: string, url: string, as: Account, body?: unknown): Promise<T> {
  const res = await call(method, url, as, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.headers['content-type']?.toString().includes('json') ? res.json() : res.body) as T;
}

async function addUser(name: string, role: 'responder' | 'viewer'): Promise<Account> {
  const email = `${name}@example.com`;
  const password = `${name}-password`;
  await ok('POST', '/users', owner, { name, email, role, password });
  const res = await call('POST', '/auth/login', undefined, { email, password });
  expect(res.statusCode).toBe(200);
  return { cookie: cookieOf(res) };
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', undefined, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(res.statusCode).toBe(200);
  owner = { cookie: cookieOf(res) };
  responder = await addUser('rita', 'responder');
  viewer = await addUser('vic', 'viewer');
});

afterAll(async () => {
  await opsvorn?.close();
});

const pgConfig = { host: 'db.internal', port: 5432, username: 'app', password: 'pg-secret', database: 'orders', query: 'select 1' };
const httpConfig = {
  url: 'https://api.example.test/health',
  proxy: { url: 'http://proxy.internal:3128', username: 'ops', password: 'proxy-secret' },
  oauth2: { tokenUrl: 'https://auth.example.test/token', clientId: 'opsvorn', clientSecret: 'client-secret' },
  mtls: { cert: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----', key: '-----BEGIN PRIVATE KEY-----\nkey-secret\n-----END PRIVATE KEY-----', passphrase: 'pass-secret' },
};

describe('protocol monitor secrets', () => {
  let pgId: string;
  let httpId: string;

  beforeAll(async () => {
    pgId = (await ok('POST', '/monitors', owner, { name: 'Orders DB', type: 'postgres', intervalSeconds: 60, config: pgConfig })).id;
    httpId = (await ok('POST', '/monitors', owner, { name: 'Partner API', type: 'http', intervalSeconds: 60, config: httpConfig })).id;
  });

  it('stores the spec fields and drops unknown keys', async () => {
    const created = await ok('POST', '/monitors', responder, { name: 'Extra keys', type: 'postgres', config: { ...pgConfig, user: 'legacy', sslmode: 'require' } });
    expect(created.config).toEqual(pgConfig);
    const m = await ok('GET', `/monitors/${pgId}`, responder);
    expect(m.config).toEqual(pgConfig);
  });

  it('masks protocol and HTTP secrets for viewers only', async () => {
    const seen = await ok('GET', `/monitors/${pgId}`, viewer);
    expect(seen.config).toEqual({ ...pgConfig, password: MASK });
    const http = await ok('GET', `/monitors/${httpId}`, viewer);
    expect(http.config.proxy).toEqual({ ...httpConfig.proxy, password: MASK });
    expect(http.config.oauth2.clientSecret).toBe(MASK);
    expect(http.config.mtls).toMatchObject({ cert: httpConfig.mtls.cert, key: MASK, passphrase: MASK });
    const list = await ok<Json[]>('GET', '/monitors', viewer);
    expect(list.find((m) => m.id === pgId)?.config.password).toBe(MASK);
    const yaml = await ok<string>('GET', '/monitors/export', viewer);
    expect(yaml).not.toMatch(/pg-secret|proxy-secret|client-secret|key-secret|pass-secret/);
    expect(YAML.parse(yaml).monitors.find((m: Json) => m.name === 'Orders DB').config.password).toBe(MASK);
    expect((await ok('GET', `/monitors/${httpId}`, responder)).config).toEqual(httpConfig);
  });

  it('keeps stored secrets when a client sends the mask back', async () => {
    const masked = (await ok('GET', `/monitors/${pgId}`, viewer)).config;
    await ok('PATCH', `/monitors/${pgId}`, responder, { config: { ...masked, query: 'select 2' } });
    expect((await ok('GET', `/monitors/${pgId}`, responder)).config).toEqual({ ...pgConfig, query: 'select 2' });
    const http = (await ok('GET', `/monitors/${httpId}`, viewer)).config;
    await ok('PATCH', `/monitors/${httpId}`, responder, { config: { ...http, oauth2: { ...http.oauth2, scope: 'health.read' } } });
    expect((await ok('GET', `/monitors/${httpId}`, responder)).config).toEqual({ ...httpConfig, oauth2: { ...httpConfig.oauth2, scope: 'health.read' } });
    // A new value replaces the stored one.
    await ok('PATCH', `/monitors/${pgId}`, responder, { config: { ...masked, password: 'rotated' } });
    expect((await ok('GET', `/monitors/${pgId}`, responder)).config.password).toBe('rotated');
  });

  it('validates protocol configs with the spec messages', async () => {
    const missing = await call('POST', '/monitors', responder, { name: 'Bad', type: 'postgres', config: { port: 5432 } });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe('Invalid postgres config: Host is required');
    const badPort = await call('POST', '/monitors', responder, { name: 'Bad', type: 'redis', config: { host: 'cache', port: 99_999 } });
    expect(badPort.statusCode).toBe(400);
    expect(badPort.json().error).toMatch(/^Invalid redis config: port: /);
    const badPatch = await call('PATCH', `/monitors/${pgId}`, responder, { config: { host: 'bad host!' } });
    expect(badPatch.statusCode).toBe(400);
  });
});

describe('synthetic test secrets', () => {
  const apiConfig = {
    variables: { REGION: 'eu' },
    steps: [
      {
        name: 'Log in',
        method: 'POST',
        url: 'https://api.example.test/login',
        auth: { type: 'oauth2', tokenUrl: 'https://auth.example.test/token', clientId: 'opsvorn', clientSecret: 'step-secret' },
        clientCert: { cert: 'CERT', key: 'step-key' },
      },
    ],
  };

  it('masks step credentials of API tests for viewers and keeps them on a round trip', async () => {
    const id = (await ok('POST', '/monitors', owner, { name: 'Login API', type: 'api', intervalSeconds: 300, config: apiConfig })).id;
    const seen = (await ok('GET', `/monitors/${id}`, viewer)).config;
    expect(seen.steps[0].auth).toMatchObject({ clientId: 'opsvorn', clientSecret: MASK });
    expect(seen.steps[0].clientCert).toEqual({ cert: 'CERT', key: MASK });
    expect(await ok<string>('GET', '/monitors/export', viewer)).not.toMatch(/step-secret|step-key/);
    await ok('PATCH', `/monitors/${id}`, responder, { config: { ...seen, variables: { REGION: 'us' } } });
    const stored = (await ok('GET', `/monitors/${id}`, responder)).config;
    expect(stored.steps[0].auth.clientSecret).toBe('step-secret');
    expect(stored.steps[0].clientCert.key).toBe('step-key');
    expect(stored.variables).toEqual({ REGION: 'us' });
  });
});

describe('test now', () => {
  it('runs a protocol check against a live server and returns facts and the transcript', async () => {
    const redis = await fakeRedis({ password: 'cache-secret' });
    try {
      const res = await ok('POST', '/monitors/test', responder, { type: 'redis', config: { host: redis.host, port: redis.port, password: 'cache-secret' }, timeoutMs: 3000 });
      expect(res.status).toBe('up');
      expect(res.message).toMatch(/^PONG from Redis /);
      expect(res.details.facts.length).toBeGreaterThan(0);
      expect(res.details.transcript.join('\n')).toContain(`AUTH ${MASK}`);
      expect(JSON.stringify(res)).not.toContain('cache-secret');

      // A saved monitor's masked password is filled in from the stored config.
      const saved = await ok('POST', '/monitors', owner, { name: 'Cache', type: 'redis', config: { host: redis.host, port: redis.port, password: 'cache-secret' } });
      const masked = (await ok('GET', `/monitors/${saved.id}`, viewer)).config;
      expect(masked.password).toBe(MASK);
      const again = await ok('POST', '/monitors/test', responder, { type: 'redis', config: masked, monitorId: saved.id, timeoutMs: 3000 });
      expect(again.status).toBe('up');
      const wrong = await ok('POST', '/monitors/test', responder, { type: 'redis', config: { ...masked, password: 'nope' }, monitorId: saved.id, timeoutMs: 3000 });
      expect(wrong).toMatchObject({ status: 'down', message: expect.stringMatching(/^Authentication failed/) });
    } finally {
      await redis.close();
    }
  });

  it('rejects invalid configs and read-only users', async () => {
    const bad = await call('POST', '/monitors/test', responder, { type: 'mysql', config: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('Invalid mysql config: Host is required');
    expect((await call('POST', '/monitors/test', viewer, { type: 'redis', config: { host: '127.0.0.1' } })).statusCode).toBe(403);
  });
});

describe('response-time percentiles', () => {
  it('reports p50/p95/p99 over the last 24h and over the timeseries window', async () => {
    const { id } = await ok('POST', '/monitors', owner, { name: 'Checkout latency', type: 'tcp', intervalSeconds: 60, config: { host: 'shop.internal', port: 443 } });
    const now = Date.now();
    // 1..100 ms over the last 100 minutes, plus one slow outlier two days ago that only the 7d window sees.
    const samples = Array.from({ length: 100 }, (_, i) => ({
      monitorId: id,
      locationId: 'local',
      status: i % 10 === 0 ? 'down' : 'up',
      latencyMs: i + 1,
      createdAt: new Date(now - (i + 1) * 60_000),
    }));
    await opsvorn.ctx.db.insert(checkResults).values([...samples, { monitorId: id, locationId: 'local', status: 'up', latencyMs: 10_000, createdAt: new Date(now - 2 * 86_400_000) }]);

    const detail = await ok('GET', `/monitors/${id}`, viewer);
    expect(detail.latency24h.avg).toBeCloseTo(50.5, 5);
    expect(detail.latency24h.p50).toBeCloseTo(50.5, 5);
    expect(detail.latency24h.p95).toBeCloseTo(95.05, 5);
    expect(detail.latency24h.p99).toBeCloseTo(99.01, 5);
    expect(detail.uptime['24h']).toBeCloseTo(90, 5);

    const day = await ok('GET', `/monitors/${id}/timeseries?range=24h`, viewer);
    expect(day.latency).toMatchObject({ samples: 100, min: 1, max: 100 });
    expect(day.latency.p99).toBeCloseTo(99.01, 5);

    const week = await ok('GET', `/monitors/${id}/timeseries?range=7d`, viewer);
    expect(week.latency).toMatchObject({ samples: 101, min: 1, max: 10_000 });
    expect(week.latency.p50).toBeCloseTo(51, 5);
    expect(week.latency.p99).toBeCloseTo(100, 5);

    const quiet = await ok('POST', '/monitors', owner, { name: 'Quiet', type: 'tcp', intervalSeconds: 60, config: { host: 'quiet.internal', port: 22 } });
    const empty = await ok('GET', `/monitors/${quiet.id}/timeseries?range=1h`, viewer);
    expect(empty.latency).toEqual({ samples: 0, min: null, avg: null, p50: null, p95: null, p99: null, max: null });
  });
});
