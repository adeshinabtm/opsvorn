// Git sync: GitHub repositories (a local fake of the GitHub API), HTTPS archives, local directories, push
// webhooks, approvals, polling, failure alerts and drift reverts. Nothing here talks to the real GitHub.
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { checkDrift } from '../src/gitops/drift';
import { pollSources } from '../src/gitops/runtime';
import { writeTarGz } from '../src/gitops/tar';
import type { Organization } from '../src/shared/hosting';
import { scratchDir, type Json } from './gitops-helpers';
import { bootIntake, type Harness } from './intake-helpers';

const doc = (kind: string, name: string, spec: Json) => YAML.stringify({ apiVersion: 'opsvorn.com/v1', kind, metadata: { name }, spec });
const service = (name: string, title: string, description = 'Managed in Git') => doc('Service', name, { name: title, description });
const httpMonitor = (name: string, title: string, serviceName: string, variable: string, extra: Json = {}) =>
  doc('Monitor', name, { name: title, type: 'http', service: serviceName, failureThreshold: 2, ...extra, config: { url: { envRef: variable } } });

interface Hit {
  method: string;
  path: string;
  auth?: string;
  body: string;
}

/** A local stand-in for the GitHub API (commits and tarballs), plain archive downloads and a notification sink. */
async function fakeGitHub() {
  const heads = new Map<string, string>(); // owner/repo@branch -> sha
  const commits = new Map<string, { message: string; files: Record<string, string> }>();
  const archives = new Map<string, Buffer>();
  const hits: Hit[] = [];
  let counter = 0;

  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await read(req);
    hits.push({ method: req.method ?? 'GET', path: url.pathname, auth: req.headers.authorization, body });
    let m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/commits\/(.+)$/);
    if (m) {
      const sha = heads.get(`${m[1]}/${m[2]}@${decodeURIComponent(m[3]!)}`);
      if (!sha) return json(res, 404, { message: 'Not Found' });
      return json(res, 200, { sha, commit: { message: `${commits.get(sha)!.message}\n\nLonger description`, author: { name: 'Dana Developer', email: 'dana@example.com' } } });
    }
    m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/tarball\/([0-9a-f]+)$/);
    if (m) {
      // Like GitHub: the API redirects to the archive host.
      res.writeHead(302, { location: `/codeload/${m[1]}/${m[2]}/legacy.tar.gz/${m[3]}` });
      return res.end();
    }
    m = url.pathname.match(/^\/codeload\/([^/]+)\/([^/]+)\/legacy\.tar\.gz\/([0-9a-f]+)$/);
    if (m) {
      const c = commits.get(m[3]!);
      if (!c) return json(res, 404, { message: 'Not Found' });
      const prefix = `${m[1]}-${m[2]}-${m[3]!.slice(0, 7)}/`;
      res.writeHead(200, { 'content-type': 'application/x-gzip' });
      return res.end(writeTarGz(Object.entries(c.files).map(([path, content]) => ({ path: prefix + path, content }))));
    }
    m = url.pathname.match(/^\/archives\/(.+)$/);
    if (m && archives.has(m[1]!)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(archives.get(m[1]!));
    }
    if (url.pathname.startsWith('/hooks/') && req.method === 'POST') return json(res, 200, { ok: true });
    json(res, 404, { message: 'Not Found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base,
    hits,
    /** Commits files to a branch and returns the new commit sha. */
    push(repo: string, branch: string, files: Record<string, string>, message = 'Update config') {
      const sha = createHash('sha1').update(`${repo}${branch}${++counter}${JSON.stringify(files)}`).digest('hex');
      commits.set(sha, { message, files });
      heads.set(`${repo}@${branch}`, sha);
      return sha;
    },
    archive(name: string, content: Buffer) {
      archives.set(name, content);
    },
    count: (pred: (h: Hit) => boolean) => hits.filter(pred).length,
    notifications: (hook: string) => hits.filter((h) => h.method === 'POST' && h.path === `/hooks/${hook}`).map((h) => JSON.parse(h.body) as Json),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sign = (secret: string, raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

describe('config as code: Git sources', () => {
  let h: Harness;
  let gh: Awaited<ReturnType<typeof fakeGitHub>>;
  let sourceId: string;
  let hookChannelId: string;
  const WEBHOOK_SECRET = 'a-webhook-secret';
  const URL_A = 'http://127.0.0.1:9/storefront';

  const repoFiles = (monitors: string) => ({
    'README.md': '# Acme configuration\n',
    'opsvorn/services.yaml': service('storefront', 'Storefront', 'Customer-facing web shop'),
    'opsvorn/monitors.yaml': monitors,
    'opsvorn/.drafts/unused.yaml': service('draft-service', 'Draft'),
    'terraform/other.yaml': service('outside-path', 'Outside the configured path'),
  });
  const monitor1 = httpMonitor('storefront-home', 'Storefront home', 'storefront', 'STOREFRONT_URL');

  const webhook = (id: string, payload: unknown, headers: Record<string, string>, query = '') => {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return h.opsvorn.app.inject({ method: 'POST', url: `/gitops/webhooks/github/${id}${query}`, payload: raw, headers: { 'content-type': 'application/json', ...headers } });
  };
  const signed = (id: string, event: string, payload: unknown, query = '', secret = WEBHOOK_SECRET) => {
    const raw = JSON.stringify(payload);
    return webhook(id, raw, { 'x-github-event': event, 'x-hub-signature-256': sign(secret, raw) }, query);
  };
  const monitorByName = async (name: string) => (await h.api<Json[]>('GET', '/monitors')).find((m) => m.name === name);
  const source = async (id = sourceId) => (await h.api('GET', `/gitops/sources/${id}`)).source as Json;

  beforeAll(async () => {
    gh = await fakeGitHub();
    h = await bootIntake();
    const channel = await h.api('POST', '/channels', { name: 'Config hooks', type: 'webhook', config: { url: `${gh.base}/hooks/config` }, enabled: true });
    hookChannelId = channel.id;
  });
  afterAll(async () => {
    await h?.close();
    await gh?.close();
  });

  it('syncs a GitHub repository and applies it automatically', async () => {
    const sha = gh.push('acme/config', 'main', repoFiles(monitor1), 'Add storefront monitoring');
    const created = await h.apiRaw('POST', '/gitops/sources', {
      name: 'acme',
      type: 'github',
      config: { repo: 'acme/config', branch: 'main', path: 'opsvorn/', apiUrl: gh.base, variables: { STOREFRONT_URL: URL_A } },
      token: 'ghp_local_fake_token',
      webhookSecret: WEBHOOK_SECRET,
      autoApply: true,
      prune: true,
      pollMinutes: 0,
    });
    expect(created.statusCode).toBe(201);
    const src = created.json().source as Json;
    sourceId = src.id;
    expect(src).toMatchObject({ hasToken: true, hasWebhookSecret: true, webhookUrl: `http://opsvorn.test/gitops/webhooks/github/${src.id}`, config: { path: 'opsvorn', branch: 'main' } });
    expect(JSON.stringify(src)).not.toContain('ghp_local_fake_token');
    expect(JSON.stringify(src)).not.toContain(WEBHOOK_SECRET);

    const test = await h.api('POST', `/gitops/sources/${sourceId}/test`);
    expect(test).toMatchObject({ ok: true, commit: sha, message: 'Add storefront monitoring', author: 'Dana Developer', documents: 2, kinds: { Service: 1, Monitor: 1 } });
    expect(test.files).toEqual(['opsvorn/monitors.yaml', 'opsvorn/services.yaml']);

    const { result, source: after } = await h.api('POST', `/gitops/sources/${sourceId}/sync`, {});
    expect(result).toMatchObject({ status: 'applied', commit: sha });
    expect(after).toMatchObject({ lastStatus: 'ok', lastCommit: sha, lastError: null, managed: 2, drifted: 0 });
    expect(gh.hits.filter((x) => x.path.startsWith('/repos/')).every((x) => x.auth === 'Bearer ghp_local_fake_token')).toBe(true);

    const home = await monitorByName('Storefront home');
    expect(home?.config.url).toBe(URL_A);
    const services = (await h.api<Json[]>('GET', '/services')).map((s) => s.name);
    expect(services).toContain('Storefront');
    expect(services).not.toContain('Draft');
    expect(services).not.toContain('Outside the configured path');

    const managed = await h.api('GET', `/gitops/managed?kind=Monitor&id=${home!.id}`);
    expect(managed).toMatchObject({ managed: true, name: 'storefront-home', origin: 'sync', commit: sha, path: 'opsvorn/monitors.yaml', source: { id: sourceId, name: 'acme' } });

    const tarballs = gh.count((x) => x.path.startsWith('/codeload/'));
    const again = await h.api('POST', `/gitops/sources/${sourceId}/sync`, {});
    expect(again.result.status).toBe('unchanged');
    expect(gh.count((x) => x.path.startsWith('/codeload/'))).toBe(tarballs);

    const forced = await h.api('POST', `/gitops/sources/${sourceId}/sync`, { force: true });
    expect(forced.result.status).toBe('noop');
    expect(forced.source.lastStatus).toBe('noop');
  });

  it('waits for an admin to approve commits when autoApply is off', async () => {
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { autoApply: false });
    const second = `${httpMonitor('storefront-home', 'Storefront home', 'storefront', 'STOREFRONT_URL', { failureThreshold: 3 })}---\n${doc('Monitor', 'storefront-db', { name: 'Storefront DB', type: 'tcp', service: 'storefront', config: { host: '127.0.0.1', port: 5432 } })}`;
    const sha2 = gh.push('acme/config', 'main', repoFiles(second), 'Tune storefront');
    const first = await h.api('POST', `/gitops/sources/${sourceId}/sync`, {});
    expect(first.result).toMatchObject({ status: 'pending_approval', commit: sha2, summary: { create: 1, update: 1 } });
    expect(first.source.lastStatus).toBe('pending_approval');
    expect(await monitorByName('Storefront DB')).toBeUndefined();

    const third = second.replace('failureThreshold: 3', 'failureThreshold: 4');
    const sha3 = gh.push('acme/config', 'main', repoFiles(third), 'Tune storefront again');
    const latest = await h.api('POST', `/gitops/sources/${sourceId}/sync`, {});
    expect(latest.result).toMatchObject({ status: 'pending_approval', commit: sha3 });
    expect((await h.api('GET', `/gitops/plans/${first.result.planId}`)).plan.status).toBe('superseded');
    expect((await h.apiRaw('POST', `/gitops/plans/${first.result.planId}/apply`)).statusCode).toBe(409);

    const responder = await h.addUser('rhea', 'responder');
    const denied = await h.apiRaw('POST', `/gitops/plans/${latest.result.planId}/apply`, undefined, responder.cookie);
    expect(denied.statusCode).toBe(403);

    const { plan } = await h.api('POST', `/gitops/plans/${latest.result.planId}/apply`);
    expect(plan).toMatchObject({ status: 'applied', commit: sha3, commitMessage: 'Tune storefront again', commitAuthor: 'Dana Developer', appliedByUser: { name: 'Olive Owner' } });
    expect((await monitorByName('Storefront home'))?.failureThreshold).toBe(4);
    expect(await monitorByName('Storefront DB')).toBeDefined();
    expect(await source()).toMatchObject({ lastStatus: 'ok', lastCommit: sha3, managed: 3 });

    const { plans } = await h.api('GET', `/gitops/sources/${sourceId}/history`);
    expect(plans.map((p: Json) => p.status)).toEqual(['applied', 'superseded', 'noop', 'applied']);
  });

  it('accepts only signed push webhooks for the watched branch', async () => {
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { autoApply: true });
    const ping = { zen: 'Keep it logically awesome.', hook_id: 1 };
    expect((await webhook(sourceId, ping, { 'x-github-event': 'ping' })).statusCode).toBe(401);
    const bad = await webhook(sourceId, JSON.stringify(ping), { 'x-github-event': 'ping', 'x-hub-signature-256': sign('wrong-secret', JSON.stringify(ping)) });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error).toBe('Invalid signature');
    expect((await webhook('not-a-uuid', ping, {})).statusCode).toBe(404);
    expect((await webhook('00000000-0000-4000-8000-000000000000', ping, {})).statusCode).toBe(404);

    const pong = await signed(sourceId, 'ping', ping);
    expect(pong.statusCode).toBe(200);
    expect(pong.json()).toEqual({ pong: true, source: 'acme' });

    const other = await signed(sourceId, 'push', { ref: 'refs/heads/feature/x' });
    expect(other.statusCode).toBe(202);
    expect(other.json().ignored).toMatch(/ignored push to refs\/heads\/feature\/x \(watching main\)/);
    expect((await signed(sourceId, 'issues', { ref: 'refs/heads/main' })).json().ignored).toMatch(/ignored issues event/);

    const four = `${httpMonitor('storefront-home', 'Storefront home', 'storefront', 'STOREFRONT_URL', { failureThreshold: 4 })}---\n${httpMonitor('storefront-search', 'Storefront search', 'storefront', 'STOREFRONT_URL')}`;
    const sha4 = gh.push('acme/config', 'main', repoFiles(four), 'Swap the DB check for search');
    const pushed = await signed(sourceId, 'push', { ref: 'refs/heads/main', after: sha4 }, '?wait=true');
    expect(pushed.statusCode).toBe(200);
    expect(pushed.json()).toMatchObject({ accepted: true, result: { status: 'applied', commit: sha4, summary: { create: 1, delete: 1 } } });
    expect(await monitorByName('Storefront DB')).toBeUndefined();
    expect(await monitorByName('Storefront search')).toBeDefined();

    // GitLab sends the secret as a token header; form-encoded GitHub deliveries carry JSON in `payload`.
    const gitlab = await webhook(sourceId, { ref: 'refs/heads/main' }, { 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': WEBHOOK_SECRET }, '?wait=true');
    expect(gitlab.json()).toMatchObject({ accepted: true, result: { status: 'unchanged' } });
    const form = `payload=${encodeURIComponent(JSON.stringify({ ref: 'refs/heads/main' }))}`;
    const formRes = await h.opsvorn.app.inject({
      method: 'POST',
      url: `/gitops/webhooks/github/${sourceId}?wait=true`,
      payload: form,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-github-event': 'push', 'x-hub-signature-256': sign(WEBHOOK_SECRET, form) },
    });
    expect(formRes.json()).toMatchObject({ accepted: true, result: { status: 'unchanged' } });

    await h.api('PATCH', `/gitops/sources/${sourceId}`, { enabled: false });
    expect((await signed(sourceId, 'push', { ref: 'refs/heads/main' })).json()).toEqual({ ignored: 'The source is disabled' });
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { enabled: true, webhookSecret: null });
    const noSecret = await signed(sourceId, 'push', { ref: 'refs/heads/main' });
    expect(noSecret.statusCode).toBe(403);
    expect((await source()).hasWebhookSecret).toBe(false);
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { webhookSecret: WEBHOOK_SECRET });
  });

  it('reverts drift and tells the team when the source asks for it', async () => {
    const pager = await h.api('POST', '/services', { name: 'Config owners', description: 'Paged on configuration drift' });
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { revertDrift: true, notifyOnDrift: true, notifyChannelIds: [hookChannelId], pageServiceId: pager.id });
    const home = (await monitorByName('Storefront home'))!;
    await h.api('PATCH', `/monitors/${home.id}`, { failureThreshold: 9 });

    const result = await checkDrift(h.opsvorn.ctx, { react: true });
    expect(result.changed.map((c) => `${c.kind}/${c.name}`)).toEqual(['Monitor/storefront-home']);
    expect(result.changed[0]!.drift).toEqual([{ path: 'failureThreshold', op: 'replace', before: 4, after: 9 }]);
    expect((await h.api('GET', `/monitors/${home.id}`)).failureThreshold).toBe(4);

    const [notice] = gh.notifications('config');
    expect(notice).toMatchObject({ title: 'Configuration drift in "acme"' });
    expect(notice!.text).toContain('Monitor/storefront-home: failureThreshold: 4 → 9');
    expect(notice!.text).toContain('Opsvorn reverted these changes to match Git.');
    const paged = await h.api('GET', `/alerts?serviceId=${pager.id}`);
    expect(paged.items.map((a: Json) => [a.summary, a.status])).toEqual([['Configuration drift in "acme": 1 resource changed outside of Git', 'triggered']]);

    const { plans } = await h.api('GET', `/gitops/sources/${sourceId}/history?limit=1`);
    expect(plans[0]).toMatchObject({ status: 'applied', trigger: 'drift-revert' });
    const again = await checkDrift(h.opsvorn.ctx, { react: true });
    expect(again).toMatchObject({ drifted: 0, changed: [] });
    // Back in sync: the drift page resolves itself.
    expect((await h.api('GET', `/alerts?serviceId=${pager.id}`)).total).toBe(0);
    expect((await h.api('GET', `/alerts?serviceId=${pager.id}&status=resolved`)).total).toBe(1);
    await h.api('PATCH', `/gitops/sources/${sourceId}`, { pageServiceId: null });
  });

  it('records failed fetches, pages the service and resolves the page once the source is healthy', async () => {
    const pager = await h.api('POST', '/services', { name: 'Platform', description: 'Owns config delivery' });
    const { source: broken } = await h.api('POST', '/gitops/sources', {
      name: 'broken',
      type: 'github',
      config: { repo: 'acme/missing', apiUrl: gh.base },
      autoApply: true,
      pollMinutes: 0,
      pageServiceId: pager.id,
      notifyChannelIds: [hookChannelId],
    });
    const before = gh.notifications('config').length;
    const failed = await h.api('POST', `/gitops/sources/${broken.id}/sync`, {});
    expect(failed.result.status).toBe('error');
    expect(failed.result.error).toBe('GitHub (acme/missing@main) returned HTTP 404: Not Found');
    expect(failed.source).toMatchObject({ lastStatus: 'failed', lastError: 'GitHub (acme/missing@main) returned HTTP 404: Not Found' });
    expect((await h.api('GET', `/gitops/plans/${failed.result.planId}`)).plan).toMatchObject({ status: 'failed', error: failed.result.error });

    const open = await h.api('GET', `/alerts?serviceId=${pager.id}`);
    expect(open.items.map((a: Json) => a.summary)).toEqual(['Config sync failed for "broken"']);
    expect(gh.notifications('config').slice(before).map((n) => n.title)).toEqual(['Config sync failed for "broken"']);
    // The same failure again neither notifies twice nor opens a second alert.
    await h.api('POST', `/gitops/sources/${broken.id}/sync`, {});
    expect(gh.notifications('config').length).toBe(before + 1);
    expect((await h.api('GET', `/alerts?serviceId=${pager.id}`)).total).toBe(1);

    gh.push('acme/missing', 'main', { 'inventory.yaml': service('inventory', 'Inventory') });
    const fixed = await h.api('POST', `/gitops/sources/${broken.id}/sync`, {});
    expect(fixed.result.status).toBe('applied');
    expect((await h.api('GET', `/alerts?serviceId=${pager.id}`)).total).toBe(0);
  });

  it('reads HTTPS archives and single files', async () => {
    gh.archive(
      'release-1.4.tar.gz',
      writeTarGz([
        { path: 'release-1.4/deploy/billing.yaml', content: service('billing', 'Billing') },
        { path: 'release-1.4/docs/notes.yaml', content: service('notes', 'Notes') },
      ]),
    );
    gh.archive('single.yaml', Buffer.from(service('single', 'Single file')));
    const archive = await h.api('POST', '/gitops/sources/test', { type: 'https', config: { url: `${gh.base}/archives/release-1.4.tar.gz`, stripComponents: 1, path: 'deploy' }, token: 'download-token' });
    expect(archive).toMatchObject({ ok: true, files: ['deploy/billing.yaml'], documents: 1, kinds: { Service: 1 } });
    expect(archive.commit).toMatch(/^sha256:[0-9a-f]{40}$/);
    expect(gh.hits.at(-1)).toMatchObject({ path: '/archives/release-1.4.tar.gz', auth: 'Bearer download-token' });

    const single = await h.api('POST', '/gitops/sources/test', { type: 'https', config: { url: `${gh.base}/archives/single.yaml` } });
    expect(single).toMatchObject({ ok: true, files: ['single.yaml'], documents: 1 });
    const missing = await h.api('POST', '/gitops/sources/test', { type: 'https', config: { url: `${gh.base}/archives/nope.tar.gz` } });
    expect(missing).toEqual({ ok: false, error: `127.0.0.1:${new URL(gh.base).port} returned HTTP 404: Not Found` });

    const { source: https } = await h.api('POST', '/gitops/sources', { name: 'release', type: 'https', config: { url: `${gh.base}/archives/release-1.4.tar.gz`, stripComponents: 1, path: 'deploy' }, pollMinutes: 0 });
    const planned = await h.api('POST', `/gitops/sources/${https.id}/sync`, {});
    expect(planned.result).toMatchObject({ status: 'pending_approval', summary: { create: 1 } });
    const { plan } = await h.api('POST', `/gitops/plans/${planned.result.planId}/discard`);
    expect(plan.status).toBe('discarded');
    expect(await source(https.id)).toMatchObject({ lastStatus: 'discarded' });
    expect((await h.api('POST', `/gitops/sources/${https.id}/sync`, {})).result.status).toBe('unchanged');
    expect((await h.api('POST', `/gitops/sources/${https.id}/sync`, { force: true })).result.status).toBe('pending_approval');
  });

  it('syncs a local directory with source variables, and never prunes everything', async () => {
    const { dir, cleanup } = scratchDir('gitops-dir');
    try {
      mkdirSync(join(dir, 'team'), { recursive: true });
      writeFileSync(join(dir, 'team', 'warehouse.yaml'), `${service('warehouse', 'Warehouse')}---\n${httpMonitor('warehouse-api', 'Warehouse API', 'warehouse', 'WAREHOUSE_URL')}`);
      writeFileSync(join(dir, 'outside.yaml'), service('not-synced', 'Not synced'));

      expect((await h.apiRaw('POST', '/gitops/sources', { name: 'relative', type: 'directory', config: { dir: 'config' } })).json().error).toMatch(/must be an absolute path/);
      const { source: local } = await h.api('POST', '/gitops/sources', {
        name: 'local',
        type: 'directory',
        config: { dir, path: 'team', variables: { WAREHOUSE_URL: 'http://127.0.0.1:9/a' } },
        autoApply: true,
        prune: true,
        pollMinutes: 0,
      });
      const first = await h.api('POST', `/gitops/sources/${local.id}/sync`, {});
      expect(first.result).toMatchObject({ status: 'applied', summary: { create: 2 } });
      expect(first.result.commit).toMatch(/^dir:[0-9a-f]{40}$/);
      expect((await monitorByName('Warehouse API'))?.config.url).toBe('http://127.0.0.1:9/a');
      expect((await h.api<Json[]>('GET', '/services')).map((s) => s.name)).not.toContain('Not synced');
      expect((await h.api('POST', `/gitops/sources/${local.id}/sync`, {})).result.status).toBe('unchanged');

      // New variables re-plan the same files.
      await h.api('PATCH', `/gitops/sources/${local.id}`, { config: { dir, path: 'team', variables: { WAREHOUSE_URL: 'http://127.0.0.1:9/b' } } });
      expect((await source(local.id)).lastCommit).toBeNull();
      const second = await h.api('POST', `/gitops/sources/${local.id}/sync`, {});
      expect(second.result).toMatchObject({ status: 'applied', summary: { update: 1 } });
      expect((await monitorByName('Warehouse API'))?.config.url).toBe('http://127.0.0.1:9/b');

      rmSync(join(dir, 'team', 'warehouse.yaml'));
      const empty = await h.api('POST', `/gitops/sources/${local.id}/sync`, {});
      expect(empty.result).toMatchObject({ status: 'error', error: 'No configuration files found; refusing to prune everything this source manages' });
      expect(await monitorByName('Warehouse API')).toBeDefined();

      await h.api('PATCH', `/gitops/sources/${local.id}`, { config: { dir: join(dir, 'gone'), path: 'team' } });
      const gone = await h.api('POST', `/gitops/sources/${local.id}/sync`, {});
      expect(gone.result.error).toMatch(/^Cannot read directory .*gone/);

      const { released } = await h.api('DELETE', `/gitops/sources/${local.id}`);
      expect(released).toBe(2);
      const api = (await monitorByName('Warehouse API'))!;
      expect(await h.api('GET', `/gitops/managed?kind=Monitor&id=${api.id}`)).toMatchObject({ managed: false });
    } finally {
      cleanup();
    }
  });

  it('never reads folders on Opsvorn\'s disk for hosted organizations', async () => {
    const body = { name: 'folder', type: 'directory', config: { dir: '/etc' } };
    h.opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      for (const path of ['/gitops/sources', '/gitops/sources/test']) {
        const res = await h.apiRaw('POST', path, body);
        expect(res.json().error, path).toMatch(/can't read a folder on your computer/);
      }
    } finally {
      delete h.opsvorn.ctx.config.organization;
    }
  });

  it('polls sources whose interval has elapsed', async () => {
    gh.push('acme/polled', 'main', { 'opsvorn.yaml': service('polled', 'Polled service') });
    const { source: polled } = await h.api('POST', '/gitops/sources', { name: 'polled', type: 'github', config: { repo: 'acme/polled', apiUrl: gh.base }, autoApply: true, pollMinutes: 15 });
    expect(await pollSources(h.opsvorn.ctx)).toBe(1);
    const after = await source(polled.id);
    expect(after.lastStatus).toBe('ok');
    expect(new Date(after.nextSyncAt).getTime() - new Date(after.lastSyncAt).getTime()).toBe(15 * 60_000);
    expect(await pollSources(h.opsvorn.ctx)).toBe(0);
    expect((await h.api<Json[]>('GET', '/services')).map((s) => s.name)).toContain('Polled service');
  });

  it('keeps managed resources when their source is deleted', async () => {
    const before = (await source()).managed;
    const { released } = await h.api('DELETE', `/gitops/sources/${sourceId}`);
    expect(released).toBe(before);
    const home = (await monitorByName('Storefront home'))!;
    expect(await h.api('GET', `/gitops/managed?kind=Monitor&id=${home.id}`)).toMatchObject({ managed: false });
    expect((await h.apiRaw('GET', `/gitops/sources/${sourceId}`)).statusCode).toBe(404);
  });
});
