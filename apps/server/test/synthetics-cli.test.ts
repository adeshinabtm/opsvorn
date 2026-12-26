// The synthetics CI command line (scripts/synthetics-ci.ts) against a running Opsvorn: suites with
// non-blocking tests, exit codes, JUnit, GitHub Actions metadata, annotations and job summary, and
// tests as code (pull, then push with a dry run).
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { MASK } from '../src/telemetry/synthetics/secrets';
import { fakeAppium } from './fake-appium';

type Json = Record<string, any>;

const require = createRequire(import.meta.url);
const TSX = require.resolve('tsx/cli');
const SCRIPT = path.resolve(__dirname, '../scripts/synthetics-ci.ts');
const OUT = path.resolve(__dirname, '../test-results/synthetics-cli');

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let base = '';
let owner = '';
let apiKey = '';
let shop: http.Server;
let shopUrl = '';

async function ok(method: string, url: string, body?: unknown): Promise<Json> {
  const res = await opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: { cookie: owner } });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json();
}

function cli(args: string[], env: Record<string, string> = {}, script = SCRIPT): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TSX, script, ...args], {
      cwd: OUT,
      // No CI variables from the machine running the tests, and no git repository to read.
      env: { PATH: process.env.PATH ?? '', NO_COLOR: '1', GIT_DIR: path.join(OUT, 'no-git'), OPSVORN_URL: base, OPSVORN_API_KEY: apiKey, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => (out += c));
    child.stderr.on('data', (c: Buffer) => (err += c));
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
}

beforeAll(async () => {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  shop = http.createServer((req, res) => {
    res.writeHead(req.url === '/api/payments/health' ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: req.url !== '/api/payments/health' }));
  });
  await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
  shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  opsvorn.ctx.isLeader = () => true;
  await opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(opsvorn.app.server.address() as AddressInfo).port}`;
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  owner = String(setup.headers['set-cookie']).split(';')[0]!;
  apiKey = (await ok('POST', '/api-keys', { name: 'GitHub Actions', role: 'responder' })).token;

  const status = (target: number) => [{ source: 'status', operator: 'eq', target }];
  const checkout = await ok('POST', '/monitors', {
    type: 'api',
    name: 'Checkout API',
    intervalSeconds: 300,
    tags: ['smoke'],
    config: { steps: [{ name: 'Health', url: `${shopUrl}/api/health`, assertions: status(200) }] },
  });
  const payments = await ok('POST', '/monitors', {
    type: 'api',
    name: 'Payments health',
    intervalSeconds: 300,
    tags: ['smoke'],
    config: { steps: [{ name: 'Payments', url: `${shopUrl}/api/payments/health`, assertions: status(200) }] },
  });
  await ok('POST', '/synthetics/suites', { name: 'Smoke', selector: { tagQuery: 'smoke' }, rules: { [payments.id]: 'non_blocking' } });
  expect(checkout.id).toBeTruthy();
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
  shop?.close();
});

describe('synthetics CI command line', () => {
  it('runs a suite, tolerates non-blocking failures and reports to GitHub Actions', async () => {
    const summary = path.join(OUT, 'summary.md');
    const junit = path.join(OUT, 'reports', 'synthetics.xml');
    const github = {
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_HEAD_REF: 'feature/faster-checkout',
      GITHUB_SHA: '3f2c1e9a5b7d',
      GITHUB_RUN_ID: '9001',
      GITHUB_JOB: 'e2e',
      GITHUB_ACTOR: 'ana',
      GITHUB_STEP_SUMMARY: summary,
    };
    const res = await cli(['run', '--suite', 'smoke', '--junit', junit], github);
    expect(res.err).toBe('');
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/batch [0-9a-f]{8}: 2 test\(s\), 2 run\(s\) from Smoke/);
    expect(res.out).toContain('✓ Checkout API');
    expect(res.out).toMatch(/! Payments health .* non-blocking\n {4}Step "Payments" failed: Assertion failed: status = 200/);
    expect(res.out).toMatch(/PASSED 1 passed, 1 non-blocking failure\(s\) in/);
    expect(res.out).toContain('::warning title=Synthetic test failed: Payments health::');

    expect(readFileSync(junit, 'utf8')).toMatch(/<testsuites name="Opsvorn synthetics · Smoke" tests="2" failures="0"/);
    const md = readFileSync(summary, 'utf8');
    expect(md).toContain('### Opsvorn synthetics: passed · Smoke');
    expect(md).toMatch(/\| ✅ \| \[Checkout API\]\(http:\/\/127\.0\.0\.1:\d+\/synthetics\/runs\/[0-9a-f-]+\)/);
    expect(md).toContain('| ⚠️ | [Payments health]');

    const { items } = await ok('GET', '/synthetics/ci/batches?limit=1');
    expect(items[0]).toMatchObject({
      source: 'ci',
      suiteName: 'Smoke',
      status: 'passed',
      metadata: {
        provider: 'github',
        repository: 'https://github.com/acme/shop',
        branch: 'feature/faster-checkout',
        commit: '3f2c1e9a5b7d',
        author: 'ana',
        pullRequest: 'https://github.com/acme/shop/pull/42',
        pipelineUrl: 'https://github.com/acme/shop/actions/runs/9001',
        jobName: 'e2e',
      },
    });
  });

  it('fails the job on blocking failures, or on any failure when asked', async () => {
    const strict = await cli(['run', '--suite', 'Smoke', '--fail-on-non-blocking', '--meta', 'branch=main']);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain('FAILED 1 passed, 1 non-blocking failure(s)');

    const blocking = await cli(['run', '--test', 'payments-health', '--test', 'checkout-api', '--var', 'REGION=eu']);
    expect(blocking.code).toBe(1);
    expect(blocking.out).toMatch(/✗ Payments health/);
    expect(blocking.out).toContain('FAILED 1 passed, 1 failed');
    // Variable overrides can be credentials: batches keep only their names.
    const { items } = await ok('GET', '/synthetics/ci/batches?limit=1');
    expect(items[0]).toMatchObject({ status: 'failed', metadata: { provider: 'local' }, overrides: { variables: { REGION: MASK } } });
  });

  it('explains usage and connection problems with exit code 2', async () => {
    const none = await cli(['run']);
    expect(none).toMatchObject({ code: 2, err: expect.stringContaining('Select tests with --suite, --tags or --test') });
    const unknown = await cli(['run', '--test', 'nope']);
    expect(unknown).toMatchObject({ code: 2, err: expect.stringContaining('Unknown test key(s): nope') });
    const badKey = await cli(['run', '--tags', 'smoke'], { OPSVORN_API_KEY: 'vgl_nope' });
    expect(badKey).toMatchObject({ code: 2, err: expect.stringContaining('(HTTP 401)') });
    expect(badKey.err).toContain('check OPSVORN_API_KEY');
    const noUrl = await cli(['run', '--tags', 'smoke'], { OPSVORN_URL: '' });
    expect(noUrl).toMatchObject({ code: 2, err: expect.stringContaining('Set OPSVORN_URL') });
  });

  it('is served as one file that runs without an Opsvorn checkout', async () => {
    const url = `${base}/api/v1/synthetics/ci/cli.ts`;
    expect((await fetch(url)).status).toBe(401);
    const res = await fetch(url, { headers: { authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="opsvorn-synthetics.ts"');
    const file = path.join(OUT, 'standalone', 'opsvorn-synthetics.ts');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, await res.text());
    const run = await cli(['run', '--suite', 'Smoke'], {}, file);
    expect(run.err).toBe('');
    expect(run).toMatchObject({ code: 0, out: expect.stringContaining('PASSED 1 passed, 1 non-blocking failure(s)') });
  });

  it('pulls tests as YAML and pushes changes back', async () => {
    const file = path.join(OUT, 'opsvorn-synthetics.yaml');
    const pulled = await cli(['pull', file]);
    expect(pulled).toMatchObject({ code: 0, out: 'Wrote 2 test(s) to ' + file + '\n' });
    const yaml = readFileSync(file, 'utf8');
    expect(yaml).toContain('key: checkout-api');

    // Tests created in the UI are adopted on the first push, and keep their key from then on.
    const plan = await cli(['push', file, '--dry-run']);
    expect(plan.out).toContain('~ checkout-api adopting the existing test\n');
    expect(plan.out).toContain('Dry run: 0 to create, 2 to update, 0 to delete, 0 unchanged');

    writeFileSync(file, yaml.replace('name: Checkout API', 'name: Checkout API v2'));
    const applied = await cli(['push', file]);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('~ checkout-api adopting the existing test; name\n');
    expect(applied.out).toContain('Applied: 0 to create, 2 to update, 0 to delete, 0 unchanged');
    const overview = await ok('GET', '/synthetics/overview');
    expect(overview.tests.map((t: Json) => t.name)).toContain('Checkout API v2');

    const again = await cli(['push', file]);
    expect(again.out).toContain('Applied: 0 to create, 0 to update, 0 to delete, 2 unchanged');
    expect((await cli(['run', '--test', 'checkout-api'])).code).toBe(0);

    writeFileSync(file, 'tests:\n  - key: broken\n    name: Broken\n    type: api\n    config: { steps: [] }\n');
    const broken = await cli(['push', file]);
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/✗ broken: .*steps/);
    expect(broken.out).toContain('Nothing applied: fix the 1 error(s) above.');
  });

  it('passes a mobile build and named device to a CI batch', async () => {
    const cloud = await fakeAppium();
    try {
      const m = await ok('POST', '/monitors', {
        type: 'mobile',
        name: 'Mobile checkout',
        config: {
          platform: 'android',
          server: { url: cloud.url },
          app: 'https://builds.example.com/old.apk',
          devices: [{ name: 'Pixel 9', version: '16' }],
          steps: [{ action: 'assert_visible', locator: { text: 'Welcome back' } }],
        },
      });
      const res = await cli(['run', '--test', m.id, '--app', 'https://builds.example.com/new.apk', '--mobile-device', 'Pixel 9', '--json']);
      expect(res.code).toBe(0);
      const state = JSON.parse(res.out);
      expect(state.batch).toMatchObject({ status: 'passed', overrides: { app: 'https://builds.example.com/new.apk', mobileDevices: [{ name: 'Pixel 9' }] } });
      expect(cloud.sessions[0]?.caps).toMatchObject({ 'appium:app': 'https://builds.example.com/new.apk', 'appium:deviceName': 'Pixel 9', 'appium:platformVersion': '16' });
    } finally {
      await cloud.close();
    }
  });
});
