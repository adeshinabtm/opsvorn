// Git sync of catalog definitions against a fake GitHub API: first sync, unchanged heads and blobs,
// three-way merges with conflicts, resolving them, detaching removed entities and errors.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CatalogGaps, DefinitionImportResult, EntityDetail, GitSource, GitSyncResult } from '../src/shared/catalog';
import { gitSyncTick } from '../src/telemetry/catalog/git';
import { bootApm, type Session } from './apm-fixtures';

const TOKEN = 'ghp_fake_token_for_tests';
const files = new Map<string, string>();
let head = 1;
let requests: string[] = [];
let server: Server;
let apiUrl = '';
let s: Session;
let source: GitSource;

const sha = (content: string) => createHash('sha1').update(content).digest('hex');

function fakeGitHub(): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://github.test');
    requests.push(url.pathname);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: 'Bad credentials' });
    const base = '/repos/acme/platform';
    if (url.pathname.startsWith(`${base}/commits/`)) {
      const branch = decodeURIComponent(url.pathname.slice(`${base}/commits/`.length));
      if (branch !== 'main') return send(404, { message: `No commit found for SHA: ${branch}` });
      return send(200, { sha: `commit-${head}`, commit: { tree: { sha: `tree-${head}` } } });
    }
    if (url.pathname === `${base}/git/trees/tree-${head}` && url.searchParams.get('recursive') === '1') {
      const blobs = [...files].map(([path, content]) => ({ path, type: 'blob', sha: sha(content), size: content.length }));
      return send(200, { tree: [{ path: 'services', type: 'tree', sha: 'dir' }, { path: 'README.md', type: 'blob', sha: sha('readme'), size: 6 }, ...blobs], truncated: false });
    }
    if (url.pathname.startsWith(`${base}/git/blobs/`)) {
      const content = [...files.values()].find((c) => sha(c) === url.pathname.slice(`${base}/git/blobs/`.length));
      if (content === undefined) return send(404, { message: 'Not Found' });
      return send(200, { content: Buffer.from(content).toString('base64'), encoding: 'base64' });
    }
    send(404, { message: 'Not Found' });
  });
}

const paymentsYaml = (o: { tier?: string; owner?: string } = {}) => `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: payments
  title: Payments
  description: Charges cards
  annotations:
    opsvorn.com/tier: ${o.tier ?? 'critical'}
    opsvorn.com/oncall-service: Platform On-call
    opsvorn.com/runbook: https://runbooks.acme.io/payments
spec:
  type: service
  lifecycle: production
  owner: group:${o.owner ?? 'payments'}
  system: shop
  dependsOn:
    - resource:payments-db
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: payments-db
spec:
  type: database
  owner: group:payments
`;

const searchYaml = (tier = 'low') => `apiVersion: v3
kind: service
metadata:
  name: search
  owner: discovery
spec:
  tier: ${tier}
  languages: [python]
`;

/** Pushes a commit: new file contents (null deletes) and a new head. */
function commit(changes: Record<string, string | null>): void {
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) files.delete(path);
    else files.set(path, content);
  }
  head++;
}

async function sync(force = false): Promise<GitSyncResult> {
  requests = [];
  return s.ok<GitSyncResult>('POST', `/catalog/git-sources/${source.id}/sync`, { body: { force } });
}

const entity = (kind: string, name: string) => s.ok<EntityDetail>('GET', `/catalog/entities/${kind}/${name}`);

beforeAll(async () => {
  server = fakeGitHub();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  s = await bootApm();
  await s.ok('POST', '/services', { body: { name: 'Platform On-call' } });
  files.set('services/payments/catalog-info.yaml', paymentsYaml());
  files.set('services/search/service.datadog.yaml', searchYaml());
  // Outside the source's path.
  files.set('docs/catalog-info.yaml', 'kind: team\nname: docs-team\n');
}, 60_000);

afterAll(async () => {
  await s?.opsvorn.close();
  await new Promise((resolve) => server?.close(resolve));
});

describe('git sources', () => {
  it('needs an admin and never returns the token', async () => {
    const responder = await s.addUser('Rita', 'responder');
    const body = { name: 'Platform repo', repo: 'https://github.com/acme/platform.git', path: '/services/', apiUrl, token: TOKEN, intervalMinutes: 5 };
    expect((await s.call('POST', '/catalog/git-sources', { body, cookie: responder.cookie })).statusCode).toBe(403);
    expect((await s.call('GET', '/catalog/git-sources', { cookie: responder.cookie })).statusCode).toBe(200);
    for (const bad of [{ repo: 'not a repo' }, { path: 'a/../b' }, { apiUrl: 'ftp://x' }, { branch: 'a b' }]) {
      expect((await s.call('POST', '/catalog/git-sources', { body: { ...body, ...bad } })).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const res = await s.call('POST', '/catalog/git-sources', { body });
    expect(res.statusCode).toBe(201);
    source = res.json<GitSource>();
    expect(source).toMatchObject({ repo: 'acme/platform', branch: 'main', path: 'services', hasToken: true, lastStatus: 'never', entities: 0 });
    expect(res.body).not.toContain(TOKEN);
    expect((await s.call('GET', '/catalog/git-sources')).body).not.toContain(TOKEN);
  });

  it('keeps the stored token on its original API host', async () => {
    const other = { apiUrl: 'https://github.example.com/api/v3' };
    const moved = await s.call('PATCH', `/catalog/git-sources/${source.id}`, { body: other });
    expect(moved.statusCode).toBe(400);
    expect(moved.body).toContain('access token again');
    await s.ok('PATCH', `/catalog/git-sources/${source.id}`, { body: { apiUrl: `${apiUrl}/` } });
    expect(await s.ok<GitSource>('GET', `/catalog/git-sources/${source.id}`)).toMatchObject({ apiUrl, hasToken: true });
  });

  it('imports definition files on the first sync', async () => {
    const res = await sync();
    expect(res).toMatchObject({ status: 'ok', commit: 'commit-1', files: 2, created: 3, updated: 0, removed: 0, conflicts: 0, error: null });
    expect(requests.filter((p) => p.includes('/git/blobs/'))).toHaveLength(2);

    const payments = await entity('service', 'payments');
    expect(payments).toMatchObject({
      managedBy: 'git',
      owner: 'payments',
      tier: 'critical',
      system: 'shop',
      runbookUrl: 'https://runbooks.acme.io/payments',
      oncallServiceName: 'Platform On-call',
      relations: [{ type: 'dependsOn', target: 'datastore:payments-db' }],
      git: { repo: 'acme/platform', branch: 'main', path: 'services/payments/catalog-info.yaml', sourceName: 'Platform repo' },
    });
    expect(payments.git?.url).toBe(`${apiUrl}/acme/platform/blob/main/services/payments/catalog-info.yaml`);
    expect(await entity('datastore', 'payments-db')).toMatchObject({ managedBy: 'git', owner: 'payments' });
    expect(await entity('service', 'search')).toMatchObject({ owner: 'discovery', tier: 'low', languages: ['python'] });
    expect((await s.call('GET', '/catalog/entities/team/docs-team')).statusCode).toBe(404);
    expect(await s.ok<GitSource>('GET', `/catalog/git-sources/${source.id}`)).toMatchObject({ lastStatus: 'ok', lastCommit: 'commit-1', entities: 3, lastStats: { files: 2, created: 3 } });

    // Git-managed entities are changed in git, not deleted or imported over.
    expect((await s.call('DELETE', '/catalog/entities/service/payments')).statusCode).toBe(400);
    const imported = await s.ok<DefinitionImportResult>('POST', '/catalog/definitions', { body: { content: 'kind: service\nname: payments\ntier: low' } });
    expect(imported.items[0]).toMatchObject({ action: 'skipped' });
    expect(imported.items[0].warnings.join()).toContain('managed in git');
  });

  it('skips unchanged heads and unchanged files', async () => {
    expect(await sync()).toMatchObject({ status: 'unchanged', commit: 'commit-1' });
    expect(requests).toEqual(['/repos/acme/platform/commits/main']);

    commit({ 'services/search/service.datadog.yaml': searchYaml('high') });
    expect(await sync()).toMatchObject({ status: 'ok', commit: 'commit-2', created: 0, updated: 1, unchanged: 2 });
    expect(requests.filter((p) => p.includes('/git/blobs/'))).toEqual([`/repos/acme/platform/git/blobs/${sha(searchYaml('high'))}`]);
    expect((await entity('service', 'search')).tier).toBe('high');
  });

  it('merges local edits with git changes and reports conflicts', async () => {
    // A local edit git does not touch survives syncs.
    await s.ok('PATCH', '/catalog/entities/service/payments', { body: { docsUrl: 'https://docs.acme.io/payments' } });
    // Both sides change the tier.
    await s.ok('PATCH', '/catalog/entities/service/payments', { body: { tier: 'high' } });
    commit({ 'services/payments/catalog-info.yaml': paymentsYaml({ tier: 'medium' }) });
    const res = await sync();
    expect(res).toMatchObject({ status: 'ok', conflicts: 1 });
    const payments = await entity('service', 'payments');
    expect(payments).toMatchObject({ tier: 'high', docsUrl: 'https://docs.acme.io/payments', conflicts: [{ field: 'tier', local: 'high', remote: 'medium' }] });
    const at = payments.conflicts[0].at;

    const { conflicts } = await s.ok<{ conflicts: { ref: string; field: string }[] }>('GET', '/catalog/conflicts');
    expect(conflicts.map((c) => `${c.ref} ${c.field}`)).toEqual(['service:payments tier']);
    expect((await s.ok<CatalogGaps>('GET', '/catalog/gaps')).conflicts.map((g) => g.ref)).toEqual(['service:payments']);
    expect((await s.ok<GitSource>('GET', `/catalog/git-sources/${source.id}`)).conflicts).toBe(1);

    // The conflict stays (with its first-seen time) until someone settles it.
    expect(await sync(true)).toMatchObject({ conflicts: 1 });
    expect((await entity('service', 'payments')).conflicts).toEqual([expect.objectContaining({ field: 'tier', at })]);

    const viewer = await s.addUser('Vera', 'viewer');
    expect((await s.call('POST', '/catalog/entities/service/payments/conflicts/resolve', { cookie: viewer.cookie, body: { field: 'tier', use: 'git' } })).statusCode).toBe(403);
    expect((await s.call('POST', '/catalog/entities/service/payments/conflicts/resolve', { body: { field: 'owner', use: 'git' } })).statusCode).toBe(404);
    const resolved = await s.ok<EntityDetail>('POST', '/catalog/entities/service/payments/conflicts/resolve', { body: { field: 'tier', use: 'git' } });
    expect(resolved).toMatchObject({ tier: 'medium', conflicts: [] });
    expect(await sync(true)).toMatchObject({ conflicts: 0 });

    // Keeping the local value: later syncs leave it alone until git changes the field again.
    await s.ok('PATCH', '/catalog/entities/service/payments', { body: { owner: 'payments-core' } });
    commit({ 'services/payments/catalog-info.yaml': paymentsYaml({ tier: 'medium', owner: 'payments-platform' }) });
    expect(await sync()).toMatchObject({ conflicts: 1 });
    expect(await s.ok<EntityDetail>('POST', '/catalog/entities/service/payments/conflicts/resolve', { body: { field: 'owner', use: 'local' } })).toMatchObject({ owner: 'payments-core', conflicts: [] });
    expect(await sync(true)).toMatchObject({ conflicts: 0 });
    expect(await entity('service', 'payments')).toMatchObject({ owner: 'payments-core', tier: 'medium', docsUrl: 'https://docs.acme.io/payments' });
  });

  it('detaches entities whose file is removed', async () => {
    commit({ 'services/search/service.datadog.yaml': null });
    expect(await sync()).toMatchObject({ status: 'ok', removed: 1, files: 1 });
    const search = await entity('service', 'search');
    expect(search).toMatchObject({ managedBy: 'ui', git: null, owner: 'discovery', tier: 'high' });
    expect((await s.call('DELETE', '/catalog/entities/service/search')).statusCode).toBe(204);
  });

  it('records errors and syncs due sources on the tick', async () => {
    await s.ok('PATCH', `/catalog/git-sources/${source.id}`, { body: { branch: 'release/2.0' } });
    const res = await sync();
    expect(res.status).toBe('error');
    expect(res.error).toContain('GitHub 404: No commit found for SHA: release/2.0');
    expect(await s.ok<GitSource>('GET', `/catalog/git-sources/${source.id}`)).toMatchObject({ lastStatus: 'error', lastError: res.error });
    // Entities stay as they were; their links follow the branch.
    expect(await entity('service', 'payments')).toMatchObject({ managedBy: 'git', git: { url: `${apiUrl}/acme/platform/blob/release/2.0/services/payments/catalog-info.yaml` } });

    await s.ok('PATCH', `/catalog/git-sources/${source.id}`, { body: { branch: 'main', token: 'wrong' } });
    expect((await sync()).error).toContain('GitHub 401: Bad credentials (invalid token)');
    await s.ok('PATCH', `/catalog/git-sources/${source.id}`, { body: { token: TOKEN } });

    // The failed sync counts as the last attempt; the source is due again after its interval.
    const ctx = s.opsvorn.ctx;
    expect(await gitSyncTick(ctx, Date.now())).toBe(0);
    expect(await gitSyncTick(ctx, Date.now() + 6 * 60_000)).toBe(1);
    expect(await gitSyncTick(ctx, Date.now())).toBe(0);
    expect(await s.ok<GitSource>('GET', `/catalog/git-sources/${source.id}`)).toMatchObject({ lastStatus: 'ok', lastError: null, lastCommit: 'commit-5' });
  });

  it('keeps entities, detached, when a source is deleted', async () => {
    expect(await s.ok('DELETE', `/catalog/git-sources/${source.id}`)).toEqual({ detached: 2 });
    expect(await entity('service', 'payments')).toMatchObject({ managedBy: 'ui', git: null, owner: 'payments-core', conflicts: [] });
    expect((await s.call('GET', `/catalog/git-sources/${source.id}`)).statusCode).toBe(404);
    expect((await s.ok<{ sources: GitSource[] }>('GET', '/catalog/git-sources')).sources).toEqual([]);
  });
});
