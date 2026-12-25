// Plugins over the API: installing from the bundled sample registry (unknown publisher keys,
// trusting them, approving permissions), upgrades, rollbacks and auto-updates, unsigned uploads
// with settings and secrets, team access, panel files, a registry served over HTTP, developer
// mode, a second instance reconciling, the kill switch, pruning and uninstalling.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { auditLog, pluginKv, pluginLogs, pluginUsage, pluginVersions, teamMembers, teams } from '../src/db/schema';
import { PluginManager, type InstallResult, type PluginDetail, type PluginReview, type PluginSummary } from '../src/plugins/manager';
import { generateSigningKey, writePackage } from '../src/plugins/package';
import type { Marketplace } from '../src/plugins/registry';
import { autoUpdatePlugins, prunePluginData } from '../src/plugins/runtime';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = path.join(ROOT, 'tools/create-opsvorn-plugin/opsvorn-plugin.mjs');
const WORK = fileURLToPath(new URL(`../test-results/plugins-api-${process.pid}-${crypto.randomBytes(3).toString('hex')}/`, import.meta.url));
const JSON_CHECK = 'opsvorn.json-field-check';
const savedEnv = { dev: process.env.OPSVORN_PLUGINS_DEV_DIR, killed: process.env.OPSVORN_PLUGINS_DISABLED };

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;
let member: string;
let server: http.Server;
let serverUrl = '';
const publisher = generateSigningKey();

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 600)}`);
  return (res.body ? res.json() : null) as T;
}

/** The error message of a request that must fail with `status`. */
async function fails(method: Method, url: string, status: number, body?: unknown, cookie = owner): Promise<string> {
  const res = await call(method, url, cookie, body);
  expect(res.statusCode, res.body.slice(0, 400)).toBe(status);
  return (res.json() as { error: string }).error;
}

async function login(name: string, email: string, role: string): Promise<string> {
  const created = await call('POST', '/users', owner, { name, email, password: `${role}-password`, role });
  expect(created.statusCode, created.body).toBeLessThan(300);
  return cookieOf(await call('POST', '/auth/login', null, { email, password: `${role}-password` }));
}

const upload = (buf: Buffer, cookie = owner) =>
  opsvorn.app.inject({ method: 'POST', url: '/api/v1/plugins/review', payload: buf, headers: { 'content-type': 'application/octet-stream', cookie } });

async function reviewUpload(buf: Buffer): Promise<PluginReview> {
  const res = await upload(buf);
  expect(res.statusCode, res.body.slice(0, 400)).toBe(200);
  return res.json() as PluginReview;
}

const summaryOf = async (id: string) => (await ok<{ plugins: PluginSummary[] }>('GET', '/plugins')).plugins.find((p) => p.id === id);
const logsOf = async (id: string, level = 'debug') => (await ok<{ logs: Array<{ level: string; message: string }> }>('GET', `/plugins/${id}/logs?level=${level}`)).logs;

const helloManifest = {
  id: 'acme.hello',
  name: 'Hello',
  version: '1.0.0',
  description: 'Greets people',
  permissions: { secrets: [{ name: 'HELLO_TOKEN', description: 'Token of the greeting service' }], storage: true },
  settings: {
    properties: {
      greeting: { type: 'string', default: 'Hello' },
      apiKey: { type: 'string', format: 'password', title: 'API key' },
    },
    required: ['apiKey'],
  },
  contributes: {
    actions: [
      { id: 'greet', name: 'Greet', input: { properties: { name: { type: 'string' } }, required: ['name'] }, output: ['message'] },
      { id: 'fail', name: 'Fail' },
    ],
    datasources: [{ id: 'numbers', name: 'Numbers', returns: 'series', query: { properties: { count: { type: 'integer', default: 3 } } } }],
  },
};

const helloCode = `
module.exports = {
  actions: {
    async greet(input, ctx) {
      const token = await ctx.secrets.get('HELLO_TOKEN');
      await ctx.kv.set('last', input.name);
      ctx.log.info('greeted ' + input.name);
      return { message: ctx.settings.greeting + ', ' + input.name, keyLength: String(ctx.settings.apiKey || '').length, hasToken: Boolean(token), last: await ctx.kv.get('last') };
    },
    fail() { throw new Error('boom'); },
  },
  datasources: {
    numbers(request) {
      const points = [];
      for (let i = 0; i < request.query.count; i++) points.push([request.range.fromMs + i * 1000, i * 2]);
      return { series: [{ name: 'numbers', tags: { source: 'hello' }, points }] };
    },
  },
};`;

const filesOf = (manifest: unknown, code: string) =>
  new Map<string, Buffer>([
    ['opsvorn-plugin.json', Buffer.from(JSON.stringify(manifest, null, 2))],
    ['index.js', Buffer.from(code)],
  ]);

/** Writes a plugin folder (manifest plus index.js). */
function writeFolder(dir: string, manifest: unknown, code: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of filesOf(manifest, code)) fs.writeFileSync(path.join(dir, name), data);
}

function cli(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd: WORK, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env }, timeout: 15_000 });
  expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  return res.stdout;
}

const relayManifest = (version: string) => ({
  id: 'acme.relay',
  name: 'Relay',
  version,
  description: 'Reports its own version',
  author: 'Acme',
  categories: ['Testing'],
  permissions: { storage: true },
  contributes: { actions: [{ id: 'version', name: 'Version', output: ['version'] }] },
});

beforeAll(async () => {
  fs.mkdirSync(WORK, { recursive: true });
  delete process.env.OPSVORN_PLUGINS_DEV_DIR;
  delete process.env.OPSVORN_PLUGINS_DISABLED;
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  viewer = await login('Vic', 'vic@example.com', 'viewer');
  member = await login('Mia', 'mia@example.com', 'viewer');
  const mia = await ok<{ id: string }>('GET', '/auth/me', undefined, member);
  const [team] = await opsvorn.ctx.db.insert(teams).values({ handle: 'payments', name: 'Payments' }).returning();
  await opsvorn.ctx.db.insert(teamMembers).values({ teamId: team!.id, userId: mia.id, role: 'member' });

  // A registry folder with two signed versions of acme.relay, packed and indexed by the CLI.
  const out = path.join(WORK, 'registry');
  for (const version of ['1.0.0', '1.1.0']) {
    const src = path.join(WORK, 'relay', version);
    writeFolder(src, relayManifest(version), `module.exports = { actions: { version: () => ({ version: '${version}' }) } };`);
    cli(['pack', src, '-o', path.join(out, `acme.relay-${version}.vgp`)], { OPSVORN_PLUGIN_KEY: publisher.privateKeyPem });
  }
  cli(['registry', out]);
  const index = JSON.parse(fs.readFileSync(path.join(out, 'registry.json'), 'utf8')) as { plugins: Array<{ versions: Array<{ version: string; sha256: string }> }> };
  for (const v of index.plugins[0]!.versions) if (v.version === '1.0.0') v.sha256 = 'f'.repeat(64);
  fs.writeFileSync(path.join(out, 'tampered.json'), JSON.stringify(index));
  server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').split('?')[0]!.slice(1));
    const file = path.join(out, name);
    if (!name || name.includes('/') || !fs.existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  for (const [key, value] of [
    ['OPSVORN_PLUGINS_DEV_DIR', savedEnv.dev],
    ['OPSVORN_PLUGINS_DISABLED', savedEnv.killed],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(WORK, { recursive: true, force: true });
});

describe('plugins API', () => {
  it('lists the bundled sample registry in the marketplace', async () => {
    const market = await ok<Marketplace>('GET', '/plugins/marketplace');
    expect(market.registries.find((r) => r.id === 'sample')).toMatchObject({ error: null });
    const item = market.items.find((i) => i.id === JSON_CHECK)!;
    expect(item).toMatchObject({ registry: { id: 'sample' }, latest: { version: '1.1.0', compatible: true }, installed: null, updateAvailable: false });
    expect(item.versions.map((v) => v.version)).toEqual(['1.1.0', '1.0.0']);
    expect(market.categories).toContain('Monitoring');
    const found = await ok<Marketplace>('GET', '/plugins/marketplace?q=clock');
    expect(found.items.map((i) => i.id)).toEqual(['opsvorn.oncall-clock']);
    const listed = await ok<{ plugins: PluginSummary[]; killSwitch: boolean; devMode: boolean; opsvornVersion: string }>('GET', '/plugins');
    expect(listed).toMatchObject({ plugins: [], killSwitch: false, devMode: false });
  });

  it('installs from a registry only after the admin trusts the publisher key and approves the permissions', async () => {
    const review = await ok<PluginReview>('POST', '/plugins/review', { registry: 'sample', pluginId: JSON_CHECK, version: '1.0.0' });
    expect(review).toMatchObject({
      manifest: { id: JSON_CHECK, version: '1.0.0' },
      source: { kind: 'registry', registry: 'sample' },
      signature: { status: 'untrusted' },
      needsTrust: true,
      canInstall: true,
      blockers: [],
      installed: null,
      upgrade: null,
      requested: { network: ['*'], secrets: [], storage: false, metrics: false },
    });
    expect(review.permissions.map((p) => p.text)).toEqual(['Can make HTTP requests to any public host']);
    expect(review.warnings).toEqual(expect.arrayContaining([`Signed by an unknown publisher key (${review.signature.keyId})`, 'The plugin can make HTTP requests to any public host']));
    expect(review.contributions.length).toBeGreaterThan(0);

    expect(await fails('POST', '/plugins/install', 410, { token: 'f'.repeat(64) })).toMatch(/review the plugin again/);
    expect(await fails('POST', '/plugins/install', 409, { token: review.token, permissions: review.requested })).toMatch(/untrusted publisher key/);
    // Trusting the key with the permissions not approved must not leave the key trusted.
    expect(await fails('POST', '/plugins/install', 409, { token: review.token, trustKey: true })).toMatch(/^Approve the plugin's permissions to install it: Can make HTTP requests to any public host/);
    expect((await ok<{ config: { trustedKeys: unknown[] } }>('GET', '/plugins/config')).config.trustedKeys).toEqual([]);

    const res = await ok<InstallResult>('POST', '/plugins/install', { token: review.token, trustKey: true, permissions: review.requested });
    expect(res).toMatchObject({ upgraded: false, from: null, loadError: null, plugin: { id: JSON_CHECK, version: '1.0.0', enabled: true, signature: { status: 'trusted' } } });
    expect(['ready', 'running']).toContain(res.plugin.status);
    const cfg = await ok<{ config: { trustedKeys: Array<{ id: string; name: string; publicKey: string }> } }>('GET', '/plugins/config');
    expect(cfg.config.trustedKeys).toEqual([{ id: review.signature.keyId, name: 'Opsvorn examples', publicKey: review.signature.publicKey }]);
    // The review token is used up.
    await fails('POST', '/plugins/install', 410, { token: review.token, permissions: review.requested });

    const market = await ok<Marketplace>('GET', '/plugins/marketplace');
    expect(market.items.find((i) => i.id === JSON_CHECK)).toMatchObject({ installed: { version: '1.0.0', enabled: true }, updateAvailable: true });
    const audits = await opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.action, 'plugin.install'), eq(auditLog.entityId, JSON_CHECK)));
    expect(audits[0]?.meta).toMatchObject({ version: '1.0.0', trustedKey: true, permissions: ['Can make HTTP requests to any public host'] });
  });

  it('keeps installing and configuring plugins to admins', async () => {
    expect((await ok<{ plugins: PluginSummary[] }>('GET', '/plugins', undefined, viewer)).plugins.map((p) => p.id)).toEqual([JSON_CHECK]);
    expect((await ok<PluginDetail>('GET', `/plugins/${JSON_CHECK}`, undefined, viewer)).checks.map((c) => c.id)).toEqual(['json-field']);
    await fails('POST', '/plugins/review', 403, { registry: 'sample', pluginId: JSON_CHECK }, viewer);
    expect((await upload(Buffer.from('x'), viewer)).statusCode).toBe(403);
    await fails('POST', '/plugins/install', 403, { token: 'f'.repeat(64) }, viewer);
    await fails('GET', '/plugins/config', 403, undefined, viewer);
    await fails('PUT', '/plugins/config', 403, { allowUnsigned: true }, viewer);
    await fails('PATCH', `/plugins/${JSON_CHECK}`, 403, { enabled: false }, viewer);
    await fails('GET', `/plugins/${JSON_CHECK}/logs`, 403, undefined, viewer);
    await fails('DELETE', `/plugins/${JSON_CHECK}`, 403, undefined, viewer);
    await fails('GET', '/plugins/dev', 403, undefined, viewer);
    await fails('POST', `/plugins/${JSON_CHECK}/checks/json-field/test`, 403, {}, viewer);
    expect(await fails('POST', '/plugins/review', 400, { url: 'ftp://example.com/x.vgp' })).toMatch(/valid http\(s\) URL/);
    const empty = await upload(Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({ error: 'The upload is empty' });
    const garbage = await upload(Buffer.from('not a package'));
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json()).toEqual({ error: 'Not a .vgp package (expected a gzip-compressed tar)' });
  });

  it('re-approves added permissions on upgrade and rolls back to a kept version', async () => {
    const review = await ok<PluginReview>('POST', '/plugins/review', { registry: 'sample', pluginId: JSON_CHECK });
    expect(review).toMatchObject({
      manifest: { version: '1.1.0' },
      signature: { status: 'trusted', publisher: 'Opsvorn examples' },
      needsTrust: false,
      installed: { version: '1.0.0', enabled: true },
      upgrade: { from: '1.0.0', to: '1.1.0', kind: 'minor' },
    });
    expect(review.upgrade!.addedPermissions).toEqual([{ kind: 'metrics', value: 'metrics', text: `Can write metrics (tagged plugin:${JSON_CHECK})` }]);
    expect(await fails('POST', '/plugins/install', 409, { token: review.token, permissions: { network: ['*'] } })).toMatch(/Can write metrics/);
    const res = await ok<InstallResult>('POST', '/plugins/install', { token: review.token, permissions: review.requested });
    expect(res).toMatchObject({ upgraded: true, from: '1.0.0', plugin: { version: '1.1.0' } });
    expect(res.plugin.permissions.map((p) => p.kind)).toEqual(['network', 'metrics']);

    const detail = await ok<PluginDetail>('GET', `/plugins/${JSON_CHECK}`);
    expect(detail.versions.map((v) => [v.version, v.active])).toEqual([
      ['1.1.0', true],
      ['1.0.0', false],
    ]);
    expect(await fails('POST', `/plugins/${JSON_CHECK}/rollback`, 400, { version: '1.1.0' })).toBe('Version 1.1.0 is already active');
    await fails('POST', `/plugins/${JSON_CHECK}/rollback`, 404, { version: '9.9.9' });
    const back = await ok<InstallResult>('POST', `/plugins/${JSON_CHECK}/rollback`, { version: '1.0.0' });
    expect(back).toMatchObject({ upgraded: true, from: '1.1.0', plugin: { version: '1.0.0' } });
    expect(back.plugin.permissions.map((p) => p.kind)).toEqual(['network']);
    expect((await ok<PluginDetail>('GET', `/plugins/${JSON_CHECK}`)).approved).toMatchObject({ network: ['*'], metrics: false });
  });

  it('does not auto-update to a version that asks for new permissions', async () => {
    expect(await fails('PATCH', `/plugins/${JSON_CHECK}`, 400, { autoUpdate: 'sometimes' })).toBeTruthy();
    expect((await ok<PluginSummary>('PATCH', `/plugins/${JSON_CHECK}`, { autoUpdate: 'minor' })).autoUpdate).toBe('minor');
    const done = await autoUpdatePlugins(opsvorn.ctx);
    expect(done.filter((d) => d.id === JSON_CHECK)).toEqual([]);
    expect((await summaryOf(JSON_CHECK))!.version).toBe('1.0.0');
    const warns = await logsOf(JSON_CHECK, 'warn');
    expect(warns.map((l) => l.message)).toContain(
      `Version 1.1.0 was not installed automatically: it asks for new permissions (Can write metrics (tagged plugin:${JSON_CHECK})). Review it in Plugins.`,
    );
    // Logged once per version, not on every run.
    await autoUpdatePlugins(opsvorn.ctx);
    expect((await logsOf(JSON_CHECK, 'warn')).filter((l) => l.message.startsWith('Version 1.1.0')).length).toBe(1);
  });

  it('installs an unsigned upload only when allowed, then runs it with its settings and secrets', async () => {
    const buf = writePackage(filesOf(helloManifest, helloCode));
    const blocked = await reviewUpload(buf);
    expect(blocked).toMatchObject({ source: { kind: 'upload' }, signature: { status: 'unsigned' }, canInstall: false });
    expect(blocked.blockers).toEqual(['The package is not signed, and this server only installs signed plugins (Settings → Allow unsigned plugins)']);
    expect(await fails('POST', '/plugins/install', 409, { token: blocked.token, permissions: blocked.requested })).toMatch(/not signed/);

    expect((await ok<{ config: { allowUnsigned: boolean } }>('PUT', '/plugins/config', { allowUnsigned: true })).config.allowUnsigned).toBe(true);
    const review = await reviewUpload(buf);
    expect(review).toMatchObject({ canInstall: true, needsTrust: false, requested: { secrets: ['HELLO_TOKEN'], storage: true } });
    expect(review.warnings).toContain('The package is not signed: nobody vouches for where it came from');
    expect(review.permissions.map((p) => p.text)).toEqual(['Can read secret HELLO_TOKEN', 'Can store data in its own key-value storage']);
    expect(await fails('POST', '/plugins/install', 409, { token: review.token, permissions: { storage: true } })).toMatch(/Can read secret HELLO_TOKEN/);
    const installed = await ok<InstallResult>('POST', '/plugins/install', { token: review.token, permissions: review.requested });
    expect(installed.plugin).toMatchObject({ id: 'acme.hello', status: 'needs-config', signature: { status: 'unsigned' }, source: { kind: 'upload' } });
    expect(installed.plugin.statusText).toMatch(/^Settings: /);

    let detail = await ok<PluginDetail>('PUT', '/plugins/acme.hello/settings', { greeting: 'Hi', apiKey: 'k-12345678' });
    expect(detail.settings.values).toEqual({ greeting: 'Hi', apiKey: '••••••••' });
    expect(detail).toMatchObject({ status: 'needs-config', statusText: 'Set the secret HELLO_TOKEN', secrets: [{ name: 'HELLO_TOKEN', set: false }] });
    // Sending the mask back keeps the stored value.
    detail = await ok<PluginDetail>('PUT', '/plugins/acme.hello/settings', { greeting: 'Hey', apiKey: '••••••••' });
    expect(detail.settings.values).toEqual({ greeting: 'Hey', apiKey: '••••••••' });
    expect(await fails('PUT', '/plugins/acme.hello/settings', 400, { greeting: 42 })).toBeTruthy();
    expect(await fails('PUT', '/plugins/acme.hello/secrets/NOPE', 400, { value: 'x' })).toBe('Hello does not declare the secret NOPE');
    await fails('PUT', '/plugins/acme.hello/secrets/HELLO_TOKEN', 400, { value: '' });
    detail = await ok<PluginDetail>('PUT', '/plugins/acme.hello/secrets/HELLO_TOKEN', { value: 'tok-1' });
    expect(detail.secrets).toEqual([{ name: 'HELLO_TOKEN', description: 'Token of the greeting service', set: true }]);
    expect(detail.status).toBe('ready');
    expect(JSON.stringify(detail)).not.toContain('k-12345678');
    expect(JSON.stringify(detail)).not.toContain('tok-1');

    const run = await ok<{ output: Record<string, unknown>; tookMs: number }>('POST', '/plugins/acme.hello/actions/greet/run', { input: { name: 'Ada' } });
    expect(run.output).toEqual({ message: 'Hey, Ada', keyLength: 10, hasToken: true, last: 'Ada' });
    expect(await fails('POST', '/plugins/acme.hello/actions/greet/run', 422, { input: {} })).toMatch(/^Plugin error: Invalid input/);
    expect(await fails('POST', '/plugins/acme.hello/actions/fail/run', 422, {})).toBe('Plugin error: boom');
    await fails('POST', '/plugins/acme.hello/actions/missing/run', 422, {});
    expect(await fails('POST', '/plugins/acme.nothing/actions/greet/run', 400, {})).toBe('Plugin acme.nothing is not installed or is disabled');

    const from = Date.UTC(2024, 0, 1);
    const query = await ok<{ result: { kind: string; series: Array<{ name: string; tags: Record<string, string>; points: number[][] }> } }>(
      'POST',
      '/plugins/acme.hello/datasources/numbers/query',
      { query: { count: 4 }, from, to: from + 60_000 },
      viewer,
    );
    expect(query.result).toEqual({
      kind: 'series',
      series: [
        {
          name: 'numbers',
          tags: { source: 'hello' },
          points: [
            [from, 0],
            [from + 1000, 2],
            [from + 2000, 4],
            [from + 3000, 6],
          ],
        },
      ],
    });
    expect(await fails('POST', '/plugins/acme.hello/datasources/numbers/query', 400, { from: 'yesterday' })).toMatch(/epoch milliseconds/);
    await fails('POST', '/plugins/acme.hello/datasources/nope/query', 404, {});

    const [kv] = await opsvorn.ctx.db.select().from(pluginKv).where(eq(pluginKv.pluginId, 'acme.hello'));
    expect(kv).toMatchObject({ key: 'last', value: 'Ada', expiresAt: null });
    expect((await logsOf('acme.hello')).map((l) => l.message)).toContain('greeted Ada');
    const usage = await ok<{ byContribution: Array<{ contribution: string; calls: number; errors: number }> }>('GET', '/plugins/acme.hello/usage', undefined, viewer);
    const byName = Object.fromEntries(usage.byContribution.map((u) => [u.contribution, u]));
    // Input rejected before reaching the sandbox is not counted as a call.
    expect(byName['action:greet']).toMatchObject({ calls: 1, errors: 0 });
    expect(byName['action:fail']).toMatchObject({ calls: 1, errors: 1 });
    expect(byName['datasource:numbers']).toMatchObject({ calls: 1, errors: 0 });
    expect((await summaryOf('acme.hello'))!.usage24h).toMatchObject({ calls: 3, errors: 1 });
  });

  it('limits a plugin to teams', async () => {
    expect(await fails('PATCH', '/plugins/acme.hello', 400, { teams: ['payments', 'nope'] })).toBe('Unknown team team:nope');
    expect((await ok<PluginSummary>('PATCH', '/plugins/acme.hello', { teams: ['team:Payments'] })).teams).toEqual(['payments']);
    const q = { query: { count: 1 } };

    await fails('GET', '/plugins/acme.hello', 404, undefined, viewer);
    await fails('GET', '/plugins/acme.hello/usage', 404, undefined, viewer);
    expect(await fails('POST', '/plugins/acme.hello/datasources/numbers/query', 403, q, viewer)).toBe('This plugin is limited to other teams');
    expect((await ok<{ plugins: PluginSummary[] }>('GET', '/plugins', undefined, viewer)).plugins.map((p) => p.id)).not.toContain('acme.hello');
    const theirs = await ok<{ datasources: Array<{ pluginId: string }>; actions: Array<{ pluginId: string }> }>('GET', '/plugins/contributions', undefined, viewer);
    expect(theirs.datasources.map((d) => d.pluginId)).not.toContain('acme.hello');

    expect((await ok<PluginDetail>('GET', '/plugins/acme.hello', undefined, member)).teams).toEqual(['payments']);
    await ok('POST', '/plugins/acme.hello/datasources/numbers/query', q, member);
    const widget = { type: 'plugin_datasource', layout: { x: 0, y: 0, w: 6, h: 6 }, options: { pluginId: 'acme.hello', datasourceId: 'numbers', ...q } };
    const request = { widget, from: Date.now() - 60_000, to: Date.now() };
    await fails('POST', '/dashboards/widget-data', 403, request, viewer);
    expect(await ok('POST', '/dashboards/widget-data', request, member)).toMatchObject({ data: { datasourceId: 'numbers', result: { kind: 'series', series: [{ name: 'numbers' }] } } });
    const mine = await ok<{ datasources: Array<{ key: string }> }>('GET', '/plugins/contributions', undefined, member);
    expect(mine.datasources.map((d) => d.key)).toContain('acme.hello/numbers');
    // Admins see every plugin.
    expect((await ok<{ plugins: PluginSummary[] }>('GET', '/plugins')).plugins.map((p) => p.id)).toContain('acme.hello');

    expect((await ok<PluginSummary>('PATCH', '/plugins/acme.hello', { teams: [] })).teams).toEqual([]);
    await ok('GET', '/plugins/acme.hello', undefined, viewer);
  });

  it('serves panel files from signed URLs with a sandbox CSP and the bridge', async () => {
    const review = await ok<PluginReview>('POST', '/plugins/review', { registry: 'sample', pluginId: 'opsvorn.oncall-clock' });
    expect(review).toMatchObject({ signature: { status: 'trusted' }, permissions: [], canInstall: true });
    await ok('POST', '/plugins/install', { token: review.token, permissions: review.requested });
    const detail = await ok<PluginDetail>('GET', '/plugins/opsvorn.oncall-clock');
    const url = detail.panels.find((p) => p.id === 'clocks')!.url!;
    const widget = { type: 'plugin_panel', layout: { x: 0, y: 0, w: 6, h: 6 }, options: { pluginId: 'opsvorn.oncall-clock', panelId: 'clocks' } };
    const panel = await ok('POST', '/dashboards/widget-data', { widget, from: Date.now() - 60_000, to: Date.now() }, viewer);
    expect(panel).toMatchObject({ data: { url } });
    expect(url).toMatch(/^\/plugins\/opsvorn\.oncall-clock\/ui\/~[0-9a-z]+\.[A-Za-z0-9_-]{32}\/index\.html$/);
    const base = url.slice(0, -'index.html'.length);
    const get = (p: string) => opsvorn.app.inject({ method: 'GET', url: p });

    const page = await get(url);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(String(page.headers['content-security-policy'])).toMatch(/^sandbox allow-scripts; default-src 'none'; script-src 'self'/);
    expect(page.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(page.body).toContain('<head><script src="__opsvorn-bridge.js"></script>');
    expect(page.body.indexOf('__opsvorn-bridge.js')).toBeLessThan(page.body.indexOf('app.js'));

    const script = await get(`${base}app.js`);
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toMatch(/^text\/javascript/);
    const bridge = await get(`${base}__opsvorn-bridge.js`);
    expect(bridge.statusCode).toBe(200);
    expect(bridge.headers['content-type']).toMatch(/^text\/javascript/);
    expect(bridge.body).toContain('postMessage');

    const forged = url.replace(/\.[A-Za-z0-9_-]{32}\//, `.${'A'.repeat(32)}/`);
    for (const bad of [forged, `${base}missing.js`, `${base}..%2Fopsvorn-plugin.json`, '/plugins/opsvorn.oncall-clock/ui/~zz.short/index.html']) {
      const res = await get(bad);
      expect(res.statusCode, bad).toBe(404);
      expect(String(res.headers['content-security-policy']), bad).toMatch(/^sandbox allow-scripts/);
      expect(res.json(), bad).toEqual({ error: 'Not found' });
    }
    // An expired token is refused too.
    const expired = url.replace(/~[0-9a-z]+\./, `~${(Date.now() - 60_000).toString(36)}.`);
    expect((await get(expired)).statusCode).toBe(404);

    // Disabled plugins serve nothing.
    await ok('PATCH', '/plugins/opsvorn.oncall-clock', { enabled: false });
    expect((await get(url)).statusCode).toBe(404);
    expect((await ok<PluginDetail>('GET', '/plugins/opsvorn.oncall-clock')).panels[0]!.url).toBeNull();
    await ok('PATCH', '/plugins/opsvorn.oncall-clock', { enabled: true });
    expect((await get(url)).statusCode).toBe(200);
  });

  it('installs from a registry served over HTTP and applies updates within the channel', async () => {
    await ok('PUT', '/plugins/registries', {
      registries: [
        { id: 'sample', name: 'Opsvorn examples', url: 'builtin:sample' },
        { id: 'acme', name: 'Acme', url: `${serverUrl}/registry.json` },
        { id: 'tampered', name: 'Tampered', url: `${serverUrl}/tampered.json` },
      ],
    });
    expect(await fails('PUT', '/plugins/registries', 400, { registries: [{ id: 'x', name: 'X', url: 'file:///etc/passwd' }] })).toMatch(/http\(s\) URL/);
    let market = await ok<Marketplace>('GET', '/plugins/marketplace?registry=acme');
    expect(market.registries).toHaveLength(1);
    expect(market.registries[0]!.error).toMatch(/private address/);
    expect(market.items).toEqual([]);

    await ok('PUT', '/plugins/config', { privateHosts: ['127.0.0.1'] });
    market = await ok<Marketplace>('GET', '/plugins/marketplace?registry=acme');
    expect(market.registries[0]).toMatchObject({ id: 'acme', error: null, count: 1 });
    const item = market.items[0]!;
    expect(item).toMatchObject({ id: 'acme.relay', author: 'Acme', latest: { version: '1.1.0', url: `${serverUrl}/acme.relay-1.1.0.vgp` } });

    // Signed by a key the server does not know yet: trust it in the settings instead.
    const untrusted = await ok<PluginReview>('POST', '/plugins/review', { registry: 'acme', pluginId: 'acme.relay', version: '1.0.0' });
    expect(untrusted).toMatchObject({ signature: { status: 'untrusted', keyId: publisher.keyId } });
    const { config } = await ok<{ config: { trustedKeys: Array<{ name: string; publicKey: string }> } }>('GET', '/plugins/config');
    await ok('PUT', '/plugins/config', { trustedKeys: [...config.trustedKeys.map((k) => ({ name: k.name, publicKey: k.publicKey })), { name: 'Acme', publicKey: publisher.publicKey }] });
    const review = await ok<PluginReview>('POST', '/plugins/review', { registry: 'acme', pluginId: 'acme.relay', version: '1.0.0' });
    expect(review).toMatchObject({ signature: { status: 'trusted', publisher: 'Acme' }, needsTrust: false, source: { kind: 'registry', registry: 'acme', url: `${serverUrl}/acme.relay-1.0.0.vgp` } });
    await ok('POST', '/plugins/install', { token: review.token, permissions: review.requested });
    expect((await ok<{ output: unknown }>('POST', '/plugins/acme.relay/actions/version/run', {})).output).toEqual({ version: '1.0.0' });

    await ok('PATCH', '/plugins/acme.relay', { autoUpdate: 'patch' });
    expect((await autoUpdatePlugins(opsvorn.ctx)).filter((d) => d.id === 'acme.relay')).toEqual([]);
    await ok('PATCH', '/plugins/acme.relay', { autoUpdate: 'minor' });
    expect((await autoUpdatePlugins(opsvorn.ctx)).filter((d) => d.id === 'acme.relay')).toEqual([{ id: 'acme.relay', from: '1.0.0', to: '1.1.0' }]);
    expect(await summaryOf('acme.relay')).toMatchObject({ version: '1.1.0', autoUpdate: 'minor', source: { kind: 'registry', registry: 'acme' } });
    expect((await ok<{ output: unknown }>('POST', '/plugins/acme.relay/actions/version/run', {})).output).toEqual({ version: '1.1.0' });
    expect((await logsOf('acme.relay', 'info')).map((l) => l.message)).toContain('Updated automatically from 1.0.0 to 1.1.0 (minor updates)');

    expect(await fails('POST', '/plugins/review', 502, { registry: 'tampered', pluginId: 'acme.relay', version: '1.0.0' })).toBe(
      'The download of acme.relay 1.0.0 does not match the sha256 the registry publishes',
    );
    await fails('POST', '/plugins/review', 404, { registry: 'acme', pluginId: 'acme.nothing' });
    await fails('POST', '/plugins/review', 404, { registry: 'nowhere', pluginId: 'acme.relay' });

    const byUrl = await ok<PluginReview>('POST', '/plugins/review', { url: `${serverUrl}/acme.relay-1.0.0.vgp` });
    expect(byUrl).toMatchObject({ source: { kind: 'url', url: `${serverUrl}/acme.relay-1.0.0.vgp` }, upgrade: { from: '1.1.0', to: '1.0.0', kind: 'downgrade' } });
    expect(await fails('POST', '/plugins/review', 502, { url: `${serverUrl}/missing.vgp` })).toBe(`Could not download ${serverUrl}/missing.vgp: HTTP 404`);
  });

  it('loads plugins from the developer folder without a signature', async () => {
    await ok('PUT', '/plugins/config', { allowUnsigned: false });
    expect(await ok('GET', '/plugins/dev')).toEqual({ dir: null, plugins: [] });
    expect(await fails('POST', '/plugins/dev/load', 400, { folder: 'tool' })).toMatch(/^Developer mode is off/);

    const dir = path.join(WORK, 'dev');
    const manifest = { id: 'acme.devtool', name: 'Dev tool', version: '0.1.0', permissions: { storage: true }, contributes: { actions: [{ id: 'hello', name: 'Hello' }] } };
    writeFolder(path.join(dir, 'tool'), manifest, `module.exports = { actions: { hello: () => ({ says: 'one' }) } };`);
    fs.mkdirSync(path.join(dir, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken', 'opsvorn-plugin.json'), JSON.stringify({ id: 'Bad Id' }));
    process.env.OPSVORN_PLUGINS_DEV_DIR = dir;
    try {
      expect((await ok<{ devMode: boolean }>('GET', '/plugins')).devMode).toBe(true);
      const list = await ok<{ dir: string; plugins: Array<{ folder: string; id: string | null; error: string | null; installed: boolean }> }>('GET', '/plugins/dev');
      expect(list.dir).toBe(path.resolve(dir));
      expect(list.plugins.map((p) => [p.folder, p.id, p.installed])).toEqual([
        ['broken', null, false],
        ['tool', 'acme.devtool', false],
      ]);
      expect(list.plugins[0]!.error).toBeTruthy();

      const loaded = await ok<InstallResult>('POST', '/plugins/dev/load', { folder: 'tool' });
      expect(loaded.plugin).toMatchObject({ id: 'acme.devtool', source: { kind: 'dev' }, signature: { status: 'unsigned' } });
      expect((await ok<{ output: unknown }>('POST', '/plugins/acme.devtool/actions/hello/run', {})).output).toEqual({ says: 'one' });
      // Edit and load again: the new code runs right away.
      fs.writeFileSync(path.join(dir, 'tool', 'index.js'), `module.exports = { actions: { hello: () => ({ says: 'two' }) } };`);
      expect((await ok<InstallResult>('POST', '/plugins/dev/load', { folder: 'tool' })).upgraded).toBe(true);
      expect((await ok<{ output: unknown }>('POST', '/plugins/acme.devtool/actions/hello/run', {})).output).toEqual({ says: 'two' });
      expect((await ok<{ plugins: Array<{ folder: string; installed: boolean }> }>('GET', '/plugins/dev')).plugins.find((p) => p.folder === 'tool')!.installed).toBe(true);

      await fails('POST', '/plugins/dev/load', 400, { folder: '../registry' });
      await fails('POST', '/plugins/dev/load', 404, { folder: 'absent' });
      await fails('POST', '/plugins/dev/load', 400, { folder: 'broken' });
    } finally {
      delete process.env.OPSVORN_PLUGINS_DEV_DIR;
    }
  });

  it('reconciles on another instance and honours the kill switch', async () => {
    const other = new PluginManager(opsvorn.ctx);
    try {
      await other.reconcile();
      expect(other.has('acme.hello')).toBe(true);
      const ids = (await other.list(null)).map((p) => p.id);
      expect(ids).toEqual(expect.arrayContaining([JSON_CHECK, 'acme.hello', 'opsvorn.oncall-clock', 'acme.relay', 'acme.devtool']));

      await ok('PATCH', '/plugins/acme.hello', { enabled: false });
      await other.reconcile();
      expect(other.has('acme.hello')).toBe(false);
      expect((await other.list(null)).find((p) => p.id === 'acme.hello')).toMatchObject({ status: 'disabled' });
      await ok('PATCH', '/plugins/acme.hello', { enabled: true });
      await other.reconcile();
      expect(other.has('acme.hello')).toBe(true);
    } finally {
      await other.close();
    }

    process.env.OPSVORN_PLUGINS_DISABLED = '1';
    const killed = new PluginManager(opsvorn.ctx);
    delete process.env.OPSVORN_PLUGINS_DISABLED;
    try {
      await killed.reconcile();
      expect(killed.killed).toBe(true);
      expect(killed.has('acme.hello')).toBe(false);
      expect(killed.panelBase('opsvorn.oncall-clock')).toBeNull();
      const statuses = new Set((await killed.list(null)).map((p) => p.status));
      expect([...statuses]).toEqual(['killswitch']);
      await expect(killed.runAction('acme.hello', 'greet', { name: 'x' }, { timeoutMs: 1000 })).rejects.toThrow(/turned off/);
    } finally {
      await killed.close();
    }
  });

  it('prunes old logs, old usage and expired storage', async () => {
    const day = 86_400_000;
    const now = Date.now();
    await opsvorn.ctx.db.insert(pluginLogs).values([1, 2, 3].map((i) => ({ pluginId: 'acme.hello', level: 'info', message: `old ${i}`, instance: 'test', createdAt: new Date(now - 8 * day - i) })));
    await opsvorn.ctx.db.insert(pluginUsage).values(
      ['action:greet', 'action:fail'].map((contribution) => ({ pluginId: 'acme.hello', contribution, hour: new Date(Math.floor((now - 31 * day) / 3_600_000) * 3_600_000), calls: 1, errors: 0, totalMs: 1 })),
    );
    await opsvorn.ctx.db.insert(pluginKv).values([
      { pluginId: 'acme.hello', key: 'gone', value: 1, expiresAt: new Date(now - 1000) },
      { pluginId: 'acme.hello', key: 'kept', value: 2, expiresAt: new Date(now + day) },
    ]);
    expect(await prunePluginData(opsvorn.ctx, now)).toEqual({ logs: 3, usage: 2, kv: 1 });
    const keys = (await opsvorn.ctx.db.select({ key: pluginKv.key }).from(pluginKv).where(eq(pluginKv.pluginId, 'acme.hello'))).map((k) => k.key).sort();
    expect(keys).toEqual(['kept', 'last']);
    expect((await logsOf('acme.hello')).some((l) => l.message.startsWith('old '))).toBe(false);
    expect((await logsOf('acme.hello')).map((l) => l.message)).toContain('greeted Ada');
  });

  it('refuses to uninstall a plugin that monitors use, unless forced', async () => {
    const mon = await ok<{ id: string }>('POST', '/monitors', {
      type: 'plugin',
      name: 'Orders API JSON',
      enabled: false,
      config: { pluginId: JSON_CHECK, checkType: 'json-field', url: 'http://127.0.0.1:9/health', path: 'status', expected: 'ok' },
    });
    expect((await ok<PluginDetail>('GET', `/plugins/${JSON_CHECK}`)).usedBy.monitors).toEqual([{ id: mon.id, name: 'Orders API JSON' }]);
    expect(await fails('DELETE', `/plugins/${JSON_CHECK}`, 409)).toBe('JSON field check is used by monitor “Orders API JSON”; remove those first or uninstall anyway');
    expect(await ok('DELETE', `/plugins/${JSON_CHECK}?force=1`)).toEqual({ ok: true, id: JSON_CHECK, name: 'JSON field check', version: '1.0.0' });
    await fails('GET', `/plugins/${JSON_CHECK}`, 404);
    expect(await opsvorn.ctx.db.select().from(pluginVersions).where(eq(pluginVersions.pluginId, JSON_CHECK))).toEqual([]);
    const market = await ok<Marketplace>('GET', '/plugins/marketplace?registry=sample');
    expect(market.items.find((i) => i.id === JSON_CHECK)!.installed).toBeNull();

    expect(await ok('DELETE', '/plugins/acme.hello')).toMatchObject({ ok: true, id: 'acme.hello' });
    expect(await opsvorn.ctx.db.select().from(pluginKv).where(eq(pluginKv.pluginId, 'acme.hello'))).toEqual([]);
    await fails('DELETE', '/plugins/acme.hello', 404);
  });
});
