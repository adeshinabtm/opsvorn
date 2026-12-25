// Synthetics API end to end: global variables, "Run now", CI batches (retries, flaky runs, execution
// rules, JUnit), suites, previews, tests as code, the runner context of private locations, and what
// read-only users can see. Tests run in the server's task runner against a local shop on port 0.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { monitors } from '../src/db/schema';
import { sleep } from '../src/lib/util';
import type { Organization } from '../src/shared/hosting';
import { MASK } from '../src/telemetry/synthetics/secrets';
import { totpCode } from '../src/telemetry/synthetics/totp';

type Json = Record<string, any>;
type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;
let runnerToken: string;
let builtin: string;
let shop: { url: string; seen: Array<{ path: string; authorization?: string; env?: string }>; close: () => void };
let staging: { url: string; seen: Array<{ path: string; authorization?: string; env?: string }>; close: () => void };

function startShop() {
  const seen: Array<{ path: string; authorization?: string; env?: string }> = [];
  const flaky = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: url.pathname + url.search, authorization: req.headers.authorization, env: req.headers['x-env'] as string | undefined });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      switch (url.pathname) {
        case '/api/health':
          return json(200, { ok: true, version: '1.4.2' });
        case '/api/login': {
          const body = JSON.parse(raw || '{}') as { password?: string };
          return body.password === 'hunter2' ? json(200, { token: 'tok-123' }) : json(401, { error: 'bad credentials' });
        }
        case '/api/cart':
          return req.headers.authorization === 'Bearer tok-123' ? json(201, { items: 1 }) : json(401, { error: 'no token' });
        case '/api/flaky': {
          const key = url.searchParams.get('id') ?? '';
          const n = (flaky.get(key) ?? 0) + 1;
          flaky.set(key, n);
          return n === 1 ? json(503, { error: 'warming up' }) : json(200, { ok: true });
        }
        case '/api/fail':
          return json(500, { error: 'payment provider down' });
        case '/api/slow':
          return void setTimeout(() => json(200, { ok: true }), 3000);
        default:
          return json(404, { error: 'not found' });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  const port = () => (server.address() as AddressInfo).port;
  return new Promise<typeof shop>((resolve) =>
    server.once('listening', () =>
      resolve({
        url: `http://127.0.0.1:${port()}`,
        seen,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      }),
    ),
  );
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: { as?: string; token?: string; body?: unknown } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : { cookie: opts.as ?? owner }),
    },
  });
}

async function ok<T = Json>(method: string, url: string, opts: { as?: string; token?: string; body?: unknown } = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return res.json() as T;
}

async function fails(method: string, url: string, status: number, opts: { as?: string; token?: string; body?: unknown } = {}): Promise<string> {
  const res = await call(method, url, opts);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(status);
  return (res.json() as { error?: string; message?: string }).error ?? (res.json() as { message?: string }).message ?? '';
}

async function createTest(body: Json): Promise<Json> {
  return ok('POST', '/monitors', { body: { intervalSeconds: 300, ...body } });
}

const finished = async (batchId: string) => {
  const res = await ok(`GET`, `/synthetics/ci/batches/${batchId}?wait=20`);
  expect(res.batch.status).not.toBe('running');
  return res;
};

async function runFinished(id: string, ms = 20_000): Promise<Json> {
  const deadline = Date.now() + ms;
  for (;;) {
    const run = await ok('GET', `/synthetics/runs/${id}`);
    if (!['queued', 'running'].includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${run.status}`);
    await sleep(50);
  }
}

const shopSteps = () => [
  { name: 'Health', method: 'GET', url: '{{ SHOP_URL }}/api/health', assertions: [{ source: 'json', property: '$.ok', operator: 'eq', target: 'true' }] },
  {
    name: 'Log in',
    method: 'POST',
    url: '{{ SHOP_URL }}/api/login',
    bodyType: 'json',
    body: '{"email":"ana@example.com","password":"{{ SHOP_PASSWORD }}"}',
    assertions: [{ source: 'status', operator: 'eq', target: 200 }],
    extract: [{ name: 'TOKEN', source: 'json', path: '$.token', secure: true }],
  },
  { name: 'Add to cart', method: 'POST', url: '{{ SHOP_URL }}/api/cart', headers: { Authorization: 'Bearer {{ TOKEN }}' }, assertions: [{ source: 'status', operator: 'eq', target: 201 }] },
];

let checkout: Json;
let flaky: Json;
let payments: Json;
const vars: Record<string, Json> = {};

beforeAll(async () => {
  [shop, staging] = await Promise.all([startShop(), startShop()]);
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  opsvorn.ctx.isLeader = () => true;
  builtin = opsvorn.ctx.config.locationId;
  const res = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  owner = cookieOf(res);
  await ok('POST', '/users', { body: { name: 'Vic', email: 'vic@example.com', role: 'viewer', password: 'vic-password' } });
  viewer = cookieOf(await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'vic@example.com', password: 'vic-password' } }));
  runnerToken = (await ok('POST', '/locations', { body: { id: 'lab', name: 'Lab' } })).token;
});

afterAll(async () => {
  await opsvorn?.close();
  shop?.close();
  staging?.close();
});

describe('global variables', () => {
  it('stores text, secret and TOTP variables and masks secrets', async () => {
    vars.url = await ok('POST', '/synthetics/variables', { body: { name: 'SHOP_URL', value: shop.url, description: 'Storefront' } });
    vars.password = await ok('POST', '/synthetics/variables', { body: { name: 'SHOP_PASSWORD', kind: 'secret', value: 'hunter2' } });
    vars.totp = await ok('POST', '/synthetics/variables', { body: { name: 'SHOP_TOTP', kind: 'totp', value: 'otpauth://totp/Acme:ana?secret=JBSWY3DPEHPK3PXP&issuer=Acme&digits=8' } });
    expect(vars.url).toMatchObject({ value: shop.url, secure: false, kind: 'text' });
    expect(vars.password).toMatchObject({ value: MASK, secure: true });
    expect(vars.totp).toMatchObject({ value: MASK, secure: true, totp: { digits: 8, period: 30, algorithm: 'SHA1' } });

    const list = await ok<Json[]>('GET', '/synthetics/variables', { as: viewer });
    expect(JSON.stringify(list)).not.toContain('hunter2');
    expect(JSON.stringify(list)).not.toContain('JBSWY3DPEHPK3PXP');

    const before = Date.now();
    const { code, remaining } = await ok('GET', `/synthetics/variables/${vars.totp.id}/totp`);
    const spec = { secret: 'JBSWY3DPEHPK3PXP', digits: 8, period: 30, algorithm: 'SHA1' as const };
    expect([totpCode(spec, before), totpCode(spec, Date.now())]).toContain(code);
    expect(remaining).toBeGreaterThan(0);
    await fails('GET', `/synthetics/variables/${vars.totp.id}/totp`, 403, { as: viewer });
  });

  it('validates names, seeds and duplicates, and keeps masked values on update', async () => {
    await fails('POST', '/synthetics/variables', 400, { body: { name: 'lower_case', value: 'x' } });
    expect(await fails('POST', '/synthetics/variables', 400, { body: { name: 'BAD_SEED', kind: 'totp', value: 'not base32!' } })).toMatch(/base32/);
    expect(await fails('POST', '/synthetics/variables', 400, { body: { name: 'SHORT_SEED', kind: 'totp', value: 'JBSWY3DP' } })).toMatch(/too short/);
    await fails('POST', '/synthetics/variables', 409, { body: { name: 'SHOP_URL', value: 'x' } });
    await fails('POST', '/synthetics/variables', 403, { as: viewer, body: { name: 'NOPE', value: 'x' } });

    const updated = await ok('PUT', `/synthetics/variables/${vars.password.id}`, { body: { value: MASK, description: 'Ana’s password' } });
    expect(updated).toMatchObject({ value: MASK, description: 'Ana’s password' });
    // The secret still decrypts to the original value (checked through a run below).
  });
});

describe('Run now', () => {
  it('runs a multistep API test with global variables, masking secrets in the results', async () => {
    checkout = await createTest({ type: 'api', name: 'Checkout API', tags: ['checkout', 'env:prod'], config: { steps: shopSteps() } });
    const { batch, runs } = await ok('POST', `/synthetics/tests/${checkout.id}/run`, { body: {} });
    expect(batch).toMatchObject({ source: 'manual', status: 'running' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ testId: checkout.id, trigger: 'manual', locationId: builtin, blocking: true });

    const done = await finished(batch.id);
    expect(done.batch).toMatchObject({ status: 'passed', counts: { total: 1, passed: 1, failed: 0 }, testNames: ['Checkout API'] });
    const run = await ok('GET', `/synthetics/runs/${runs[0].id}`);
    expect(run.status).toBe('passed');
    expect(run.details.steps.map((s: Json) => [s.name, s.status])).toEqual([
      ['Health', 'passed'],
      ['Log in', 'passed'],
      ['Add to cart', 'passed'],
    ]);
    expect(run.batch).toMatchObject({ id: batch.id, status: 'passed' });
    expect(run.logs.some((l: Json) => l.message.includes('Add to cart'))).toBe(true);
    const text = JSON.stringify(run);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('tok-123');
    expect(shop.seen.filter((s) => s.path === '/api/cart').at(-1)?.authorization).toBe('Bearer tok-123');

    const results = await ok('GET', `/synthetics/tests/${checkout.id}/results`);
    expect(results.items.map((r: Json) => r.id)).toContain(runs[0].id);
    await fails('POST', `/synthetics/tests/${checkout.id}/run`, 403, { as: viewer, body: {} });
  });

  it('runs on chosen locations and cancels a running batch', async () => {
    const slow = await createTest({ type: 'api', name: 'Slow API', tags: ['slow'], config: { steps: [{ name: 'Slow', url: `${shop.url}/api/slow` }] } });
    await fails('POST', `/synthetics/tests/${slow.id}/run`, 400, { body: { locations: ['mars'] } });
    const { batch, runs } = await ok('POST', `/synthetics/tests/${slow.id}/run`, { body: {} });
    for (let i = 0; i < 100 && (await ok('GET', `/synthetics/runs/${runs[0].id}`)).status !== 'running'; i++) await sleep(20);
    const cancelled = await ok('POST', `/synthetics/ci/batches/${batch.id}/cancel`, { body: {} });
    expect(cancelled.batch.status).toBe('cancelled');
    const run = await runFinished(runs[0].id);
    expect(run.status).toBe('cancelled');
    expect(run.message).toMatch(/Cancelled by Olive Owner/);
    await fails('POST', `/synthetics/ci/batches/${batch.id}/cancel`, 409, { body: {} });
    await ok('DELETE', `/monitors/${slow.id}`);
  });
});

describe('CI batches', () => {
  beforeAll(async () => {
    flaky = await createTest({ type: 'api', name: 'Search API', tags: ['checkout', 'search'], config: { steps: [{ name: 'Search', url: '{{ SHOP_URL }}/api/flaky?id={{ RUN_ID }}' }], variables: { RUN_ID: 'ci-1' } } });
    payments = await createTest({ type: 'api', name: 'Payments API', tags: ['payments'], config: { steps: [{ name: 'Payments health', url: '{{ SHOP_URL }}/api/fail' }] } });
  });

  it('runs tests by key and id with retries, flaky detection and execution rules', async () => {
    const res = await ok('POST', '/synthetics/ci/batches', {
      body: {
        tests: [{ key: 'checkout-api' }, { id: flaky.id }, { id: payments.id, executionRule: 'non_blocking' }],
        overrides: { retries: { count: 1, intervalMs: 0 } },
        metadata: { provider: 'github', repository: 'acme/shop', branch: 'feature/cart', commit: 'abc1234', pullRequest: '42' },
      },
    });
    expect(res.url).toBe(`http://opsvorn.test/synthetics/ci/${res.batch.id}`);
    expect(res.runs).toHaveLength(3);
    const done = await finished(res.batch.id);
    expect(done.batch.status).toBe('passed');
    expect(done.batch.counts).toMatchObject({ total: 3, passed: 2, failed: 1, blockingFailed: 0, nonBlockingFailed: 1, flaky: 1 });
    const byName = Object.fromEntries(done.runs.map((r: Json) => [r.testName, r]));
    expect(byName['Search API']).toMatchObject({ status: 'passed', flaky: true, attempt: 2 });
    expect(byName['Payments API']).toMatchObject({ status: 'failed', blocking: false, attempt: 2 });
    expect(done.batch.metadata).toMatchObject({ branch: 'feature/cart', pullRequest: '42' });

    const junit = await call('GET', `/synthetics/ci/batches/${res.batch.id}/junit`);
    expect(junit.headers['content-type']).toMatch(/application\/xml/);
    expect(junit.body).toContain('<testsuites name="Opsvorn synthetics" tests="3" failures="0"');
    expect(junit.body).toContain('Non-blocking failure');
    expect(junit.body).toContain('flaky: passed on retry');
    expect(junit.body).toContain('<property name="ci.branch" value="feature/cart"/>');

    const listed = await ok('GET', '/synthetics/ci/batches?source=ci&branch=feature%2Fcart', { as: viewer });
    expect(listed.items.map((b: Json) => b.id)).toEqual([res.batch.id]);
  });

  it('fails the batch on a blocking failure and reports it in JUnit', async () => {
    const res = await ok('POST', '/synthetics/ci/batches', { body: { tagQuery: 'payments' } });
    const done = await finished(res.batch.id);
    expect(done.batch).toMatchObject({ status: 'failed', counts: { blockingFailed: 1 } });
    const junit = (await call('GET', `/synthetics/ci/batches/${res.batch.id}/junit`)).body;
    expect(junit).toContain('<failure message="');
    expect(junit).toContain(`/synthetics/runs/${done.runs[0].id}`);
  });

  it('points tests at another environment with variable, start URL and header overrides', async () => {
    const before = staging.seen.length;
    const res = await ok('POST', '/synthetics/ci/batches', {
      body: { tests: [{ id: checkout.id }], overrides: { variables: { SHOP_URL: staging.url }, headers: { 'X-Env': 'preview-42' } } },
    });
    expect((await finished(res.batch.id)).batch.status).toBe('passed');
    const hits = staging.seen.slice(before);
    expect(hits.map((h) => h.path)).toEqual(['/api/health', '/api/login', '/api/cart']);
    expect(hits.every((h) => h.env === 'preview-42')).toBe(true);

    const port = new URL(staging.url).port;
    const sub = await ok('POST', '/synthetics/ci/batches', {
      body: { tests: [{ id: payments.id }], overrides: { startUrlSubstitution: { pattern: ':\\d+/api/fail', replacement: `:${port}/api/health` } } },
    });
    expect((await finished(sub.batch.id)).batch.status).toBe('passed');
  });

  it('rejects unknown tests, empty selections and invalid overrides', async () => {
    expect(await fails('POST', '/synthetics/ci/batches', 400, { body: { tests: [{ key: 'nope' }] } })).toMatch(/Unknown test key/);
    await fails('POST', '/synthetics/ci/batches', 400, { body: { tests: [{ id: '00000000-0000-4000-8000-000000000000' }] } });
    await fails('POST', '/synthetics/ci/batches', 400, { body: {} });
    await fails('POST', '/synthetics/ci/batches', 400, { body: { tagQuery: 'no-such-tag' } });
    await fails('POST', '/synthetics/ci/batches', 400, { body: { tagQuery: 'checkout', overrides: { startUrlSubstitution: { pattern: '(', replacement: '' } } } });
    await fails('POST', '/synthetics/ci/batches', 403, { as: viewer, body: { tagQuery: 'checkout' } });
  });

  it('accepts API keys, so pipelines need no session', async () => {
    const { token } = await ok('POST', '/api-keys', { body: { name: 'github-actions', role: 'responder' } });
    const res = await ok('POST', '/synthetics/ci/batches', { token, body: { tests: [{ key: 'checkout-api' }] } });
    expect(res.batch.createdBy).toBeTruthy();
    expect((await ok('GET', `/synthetics/ci/batches/${res.batch.id}?wait=20`, { token })).batch.status).toBe('passed');
  });
});

describe('suites', () => {
  it('selects tests by tag, applies per-test rules and runs them', async () => {
    const suite = await ok('POST', '/synthetics/suites', {
      body: { name: 'Checkout', description: 'Cart and search', selector: { tagQuery: 'checkout' }, rules: { [flaky.id]: 'skipped' } },
    });
    expect(suite).toMatchObject({ name: 'Checkout', testCount: 2, lastBatch: null });
    await fails('POST', '/synthetics/suites', 409, { body: { name: 'checkout', selector: { tagQuery: 'x' } } });
    await fails('POST', '/synthetics/suites', 400, { body: { name: 'Ghost', rules: { '00000000-0000-4000-8000-000000000000': 'blocking' } } });

    const run = await ok('POST', `/synthetics/suites/${suite.id}/run`, { body: {} });
    expect(run.skipped).toEqual(['Search API']);
    expect(run.runs.map((r: Json) => r.testName)).toEqual(['Checkout API']);
    expect((await finished(run.batch.id)).batch).toMatchObject({ status: 'passed', suiteName: 'Checkout' });

    const ci = await ok('POST', '/synthetics/ci/batches', { body: { suite: 'CHECKOUT' } });
    expect(ci.batch.suiteId).toBe(suite.id);
    await finished(ci.batch.id);

    const detail = await ok('GET', `/synthetics/suites/${suite.id}`, { as: viewer });
    expect(detail.tests.map((t: Json) => [t.name, t.rule])).toEqual([
      ['Checkout API', 'blocking'],
      ['Search API', 'skipped'],
    ]);
    expect(detail.batches).toHaveLength(2);
    const [listed] = await ok<Json[]>('GET', '/synthetics/suites');
    expect(listed!.lastBatch).toMatchObject({ id: ci.batch.id });
  });
});

describe('previews', () => {
  it('runs an unsaved test and keeps masked credentials of the saved one', async () => {
    const run = await ok('POST', '/synthetics/preview', { body: { type: 'api', config: { steps: [{ name: 'Health', url: '{{ SHOP_URL }}/api/health' }] } } });
    expect(run).toMatchObject({ trigger: 'preview', testName: 'Unsaved API test', blocking: false, batchId: null });
    expect((await runFinished(run.id)).status).toBe('passed');

    const keyed = await createTest({
      type: 'api',
      name: 'Partner API',
      config: { steps: [{ name: 'Health', url: `${shop.url}/api/cart`, headers: { Authorization: 'Bearer tok-123' }, assertions: [{ source: 'status', operator: 'eq', target: 201 }] }] },
    });
    const shown = await ok('GET', `/synthetics/tests/${keyed.id}`, { as: viewer });
    expect(shown.test.config.steps[0].headers.Authorization).toBe(MASK);
    expect(shown.key).toBe('partner-api');
    const edited = { steps: [{ ...shown.test.config.steps[0], name: 'Cart' }] };
    const preview = await ok('POST', '/synthetics/preview', { body: { type: 'api', testId: keyed.id, config: edited } });
    expect(await runFinished(preview.id)).toMatchObject({ status: 'passed', testId: keyed.id });
    await fails('POST', '/synthetics/preview', 400, { body: { type: 'api', config: edited } });
    await fails('POST', '/synthetics/preview', 400, { body: { type: 'api', config: { steps: [] } } });
    await ok('DELETE', `/monitors/${keyed.id}`);
  });
});

describe('tests as code', () => {
  it('exports with masked credentials and syncs back without losing them', async () => {
    const legacy = await createTest({
      type: 'api',
      name: 'Legacy API',
      tags: ['legacy'],
      config: { steps: [{ name: 'Health', url: `${shop.url}/api/health`, headers: { 'X-Api-Key': 'literal-secret-123' } }] },
    });
    const exported = await ok('GET', `/synthetics/export?format=json&ids=${legacy.id}`);
    expect(exported.version).toBe(1);
    const [doc] = exported.tests;
    expect(doc).toMatchObject({ key: 'legacy-api', name: 'Legacy API', type: 'api' });
    expect(doc.config.steps[0].headers['X-Api-Key']).toBe(MASK);

    const yaml = await call('GET', '/synthetics/export');
    expect(yaml.headers['content-type']).toMatch(/yaml/);
    expect(yaml.body).toContain('key: legacy-api');
    expect(yaml.body).not.toContain('literal-secret-123');

    // First sync pins the key; then the same document is unchanged.
    const pin = await ok('PUT', '/synthetics/sync', { body: { tests: [doc], dryRun: false } });
    expect(pin).toMatchObject({ applied: true, update: [{ key: 'legacy-api', adopted: true, changes: [] }] });
    expect((await ok('PUT', '/synthetics/sync', { body: { tests: [doc], dryRun: true } })).unchanged).toHaveLength(1);

    const changed = { ...doc, description: 'Managed in git', tags: ['legacy', 'git'] };
    const dry = await ok('PUT', '/synthetics/sync', { body: { tests: [changed], dryRun: true, prune: true } });
    expect(dry.applied).toBe(false);
    expect(dry.update[0].changes.sort()).toEqual(['description', 'tags']);
    expect(dry.delete).toEqual([]);
    const applied = await ok('PUT', '/synthetics/sync', { body: { yaml: `tests:\n  - ${JSON.stringify(changed)}\n` } });
    expect(applied.applied).toBe(true);
    const [stored] = await opsvorn.ctx.db.select().from(monitors).where(eq(monitors.id, legacy.id));
    expect(stored!.description).toBe('Managed in git');
    expect((stored!.config as Json).steps[0].headers['X-Api-Key']).toBe('literal-secret-123');

    const created = await ok('PUT', '/synthetics/sync', {
      body: { tests: [changed, { key: 'git-only', name: 'Git only', type: 'api', config: { steps: [{ name: 'Health', url: `${shop.url}/api/health` }] } }] },
    });
    expect(created.create).toEqual([{ key: 'git-only', name: 'Git only' }]);
    const pruned = await ok('PUT', '/synthetics/sync', { body: { tests: [changed], prune: true } });
    expect(pruned.delete.map((d: Json) => d.key)).toEqual(['git-only']);
    expect(await opsvorn.ctx.db.select().from(monitors).where(eq(monitors.id, created.ids['git-only']))).toHaveLength(0);

    const bad = await ok('PUT', '/synthetics/sync', { body: { tests: [{ ...doc, key: 'copy', name: 'Copy' }], dryRun: true } });
    expect(bad.errors[0].error).toMatch(/masked values/);
    await fails('PUT', '/synthetics/sync', 400, { body: { yaml: 'tests: [' } });
    await fails('PUT', '/synthetics/sync', 403, { as: viewer, body: { tests: [] } });
  });

  it('imports Chrome DevTools recordings', async () => {
    const recording = {
      title: 'Log in',
      steps: [
        { type: 'setViewport', width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: false },
        { type: 'navigate', url: 'https://shop.example.com/' },
        { type: 'click', selectors: [['aria/Log in'], ['#login']], offsetX: 5, offsetY: 5 },
        { type: 'change', value: 'ana@example.com', selectors: [['#email']] },
      ],
    };
    const res = await ok('POST', '/synthetics/import-recording', { body: { content: JSON.stringify(recording) } });
    expect(res).toMatchObject({ format: 'chrome_recorder', name: 'Log in', config: { viewport: { width: 1280, height: 720 } } });
    expect(res.config.steps.map((s: Json) => s.action)).toEqual(['goto', 'click', 'fill']);
    expect(await fails('POST', '/synthetics/import-recording', 400, { body: { content: '{"nope":' } })).toMatch(/not valid JSON/);
  });

  it('imports Playwright codegen scripts and lists what it skipped', async () => {
    const script = [
      "import { test, expect } from '@playwright/test';",
      "test('checkout', async ({ page }) => {",
      "  await page.goto('https://shop.example.com/');",
      "  await page.getByRole('button', { name: 'Log in' }).click();",
      "  await page.getByLabel('Email').fill('ana@example.com');",
      "  await expect(page.getByText('Welcome back')).toBeVisible();",
      '  await page.evaluate(() => window.scrollTo(0, 0));',
      '});',
    ].join('\n');
    const res = await ok('POST', '/synthetics/import-recording', { body: { content: script } });
    expect(res.format).toBe('playwright');
    expect(res.config.steps.map((s: Json) => s.action)).toEqual(['goto', 'click', 'fill', 'assert_visible']);
    expect(res.config.steps[1].locator).toEqual({ role: 'button', name: 'Log in' });
    expect(res.skipped).toHaveLength(1);
  });
});

describe('private locations', () => {
  it('gives runners only the variables and subtests their tests use', async () => {
    await createTest({
      type: 'api',
      name: 'Lab API',
      locations: ['lab'],
      config: { steps: [{ name: 'Log in', method: 'POST', url: '{{ SHOP_URL }}/api/login', bodyType: 'raw', body: '{{ SHOP_PASSWORD }}' }] },
    });
    const res = await opsvorn.app.inject({
      method: 'GET',
      url: '/api/v1/synthetics/runner/context?names=SHOP_URL,SHOP_PASSWORD,SHOP_TOTP',
      headers: { authorization: `Bearer ${runnerToken}` },
    });
    expect(res.statusCode).toBe(200);
    const env = res.json();
    expect(env.variables).toEqual({ SHOP_URL: shop.url, SHOP_PASSWORD: 'hunter2' });
    expect(env.totp).toEqual({});
    expect(env.secrets).toContain('hunter2');

    const anon = await opsvorn.app.inject({ method: 'GET', url: '/api/v1/synthetics/runner/context?names=SHOP_URL' });
    expect(anon.statusCode).toBe(401);
    const forged = await opsvorn.app.inject({ method: 'GET', url: '/api/v1/synthetics/runner/context?names=SHOP_URL', headers: { authorization: 'Bearer vgr_forged' } });
    expect(forged.statusCode).toBe(401);
    await fails('GET', '/synthetics/runner/context?names=SHOP_URL', 401);
  });
});

describe('overview and read-only users', () => {
  it('lists tests with keys and recent batches, and hides credentials from viewers', async () => {
    const overview = await ok('GET', '/synthetics/overview', { as: viewer });
    const names = overview.tests.map((t: Json) => t.name);
    expect(names).toEqual(expect.arrayContaining(['Checkout API', 'Search API', 'Payments API', 'Legacy API', 'Lab API']));
    expect(overview.tests.find((t: Json) => t.name === 'Checkout API')).toMatchObject({ key: 'checkout-api', type: 'api', steps: 3 });
    expect(overview.batches.length).toBeGreaterThan(3);
    expect(overview.locations.map((l: Json) => l.id)).toEqual(expect.arrayContaining([builtin, 'lab']));

    const detail = await ok('GET', `/synthetics/tests/${checkout.id}?window=7d`, { as: viewer });
    expect(detail).toMatchObject({ key: 'checkout-api', window: '7d', suites: [{ name: 'Checkout', rule: 'blocking' }] });
    // Only literal credentials are masked: a header that names a variable stays readable.
    expect(detail.test.config.steps[2].headers.Authorization).toBe('Bearer {{ TOKEN }}');

    const legacy = overview.tests.find((t: Json) => t.name === 'Legacy API');
    const viewerExport = await ok('GET', `/synthetics/export?format=json&ids=${legacy.id}`, { as: viewer });
    expect(JSON.stringify(viewerExport)).not.toContain('literal-secret-123');

    await fails('DELETE', `/synthetics/variables/${vars.url.id}`, 409);
    await fails('DELETE', `/synthetics/variables/${vars.url.id}`, 403, { as: viewer });
    expect(await fails('PUT', `/synthetics/variables/${vars.url.id}`, 409, { body: { name: 'STORE_URL' } })).toMatch(/used by/);
  });
});

describe('hosted organizations', () => {
  it('run scripted tests only on their own private locations', async () => {
    const body = { name: 'Scripted', type: 'browser', intervalSeconds: 300, config: { script: "await page.goto('https://shop.example.com');" } };
    opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      expect(await fails('POST', '/monitors', 400, { body })).toMatch(/private location/);
      const test = await ok('POST', '/monitors', { body: { ...body, locations: ['lab'] } });
      expect(await fails('PATCH', `/monitors/${test.id}`, 400, { body: { locations: ['lab', builtin] } })).toMatch(/private location/);
      expect(await fails('PATCH', `/monitors/${test.id}`, 400, { body: { locations: [] } })).toMatch(/private location/);
      await ok('PATCH', `/monitors/${test.id}`, { body: { locations: [], config: { steps: [{ action: 'goto', value: 'https://shop.example.com' }] } } });

      expect(await ok('PUT', '/load-tests/settings', { body: { allowScriptsOnServer: true } })).toMatchObject({ settings: { allowScriptsOnServer: false } });
    } finally {
      delete opsvorn.ctx.config.organization;
    }
  });
});
