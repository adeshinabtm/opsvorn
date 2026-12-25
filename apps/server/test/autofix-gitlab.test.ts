// Autofix against a fake GitLab: a bearer-token connection, a minified browser error mapped through the
// release's source map at the deployed commit (found from the service's deployments), a policy that
// keeps the repository out and then lets it in without approval, a draft merge request on the latest
// code of the default branch, pipelines merged with CI visibility runs, a squash merge and a revert.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleAutofix } from '../src/autofix/sessions';
import { ciPipelineRuns, devtoolsDeployments } from '../src/db/schema';
import type { AutofixConnection, AutofixPullRequest, AutofixSession } from '../src/shared/autofix';
import { encodeVlq } from '../src/telemetry/mobile/sourcemap';
import { storeSymbols } from '../src/telemetry/mobile/symbols';
import { bootApm, type Session } from './apm-fixtures';

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: any;
}

interface Fake {
  url: string;
  seen: Seen[];
  close(): Promise<void>;
}

async function fakeServer(handle: (req: Seen, res: ServerResponse) => void): Promise<Fake> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const r: Seen = { method: req.method ?? 'GET', path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null };
      seen.push(r);
      handle(r, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

// ------------------------------------------------------------------------------------------ fake GitLab

const GL_TOKEN = 'glpat-autofixTest0123456789abcdef';
const DEPLOYED = '5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d';
const BROKEN = '0badc0de0badc0de0badc0de0badc0de0badc0de';
const HEAD = '7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e';
const TOUCHED = 'b1a2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SQUASH = '5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a';
const REVERT = 'e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7';
const WEB = 'https://gitlab.test/group/shop';
const BUNDLE = 'https://cdn.shop.test/static/app.min.js';
const commitSha = (n: number) => n.toString(16).padStart(40, 'c');

const CART_V1 = [
  'interface Item { price: number; qty: number }',
  '',
  'export function subtotal(items: Item[]): number {',
  '  let total = 0;',
  '  for (let i = 0; i <= items.length; i++) {',
  '    total += items[i].price * items[i].qty;',
  '  }',
  '  return total;',
  '}',
  '',
].join('\n');
// The default branch moved on after the deploy.
const CART_V2 = `// Prices are in cents.\n${CART_V1}`;
const fixed = (src: string) => src.replace('i <= items.length', 'i < items.length');

// Minified bundle column 1031 (0-based 1030) maps to src/cart.ts line 6, column 5; the 2.5.0 map points elsewhere.
const sourceMap = (line0: number) => ({
  version: 3,
  file: 'app.min.js',
  sources: ['webpack://shop/src/cart.ts'],
  names: [],
  mappings: `${encodeVlq([0, 0, 0, 0])},${encodeVlq([1030, 0, line0, 4])}`,
});
const MINIFIED_STACK = `TypeError: Cannot read properties of undefined (reading 'price')\n    at n (${BUNDLE}:1:1043)\n    at HTMLButtonElement.<anonymous> (${BUNDLE}:1:2210)`;

// More files than one page of the tree listing, with the failing file on the second page.
const FILLER = Array.from({ length: 120 }, (_, i) => `docs/notes-${String(i).padStart(3, '0')}.md`);
const TREE = [{ path: 'docs', type: 'tree' }, ...FILLER.slice(0, 60).map((path) => ({ path, type: 'blob' })), { path: 'package.json', type: 'blob' }, ...FILLER.slice(60).map((path) => ({ path, type: 'blob' })), { path: 'src/cart.ts', type: 'blob' }];

interface Mr {
  iid: number;
  title: string;
  description: string;
  source_branch: string;
  target_branch: string;
  labels: string;
  remove_source_branch: boolean;
  state: 'opened' | 'merged' | 'closed';
  draft: boolean;
  sha: string;
  merged_at: string | null;
  closed_at: string | null;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
}

interface GlCommit {
  id: string;
  message: string;
  author_name: string;
  committed_date: string;
  files: string[];
}

const gl = {
  commits: [{ id: TOUCHED, message: 'Sum the cart in one loop', author_name: 'Sam Dev', committed_date: new Date(Date.now() - 3 * 86_400_000).toISOString(), files: ['src/cart.ts'] }] as GlCommit[],
  branches: new Map<string, string>(),
  made: [] as Array<{ branch: string; commit_message: string; actions: Array<{ action: string; file_path: string; content?: string; encoding?: string }> }>,
  mrs: [] as Mr[],
  pipelines: [] as Array<{ id: number; sha: string; status: string; jobs: Array<{ name: string; status: string }> }>,
};

function fileAt(path: string, ref: string): string | undefined {
  if (path === 'package.json') return '{ "name": "shop", "type": "module" }\n';
  if (path === 'src/cart.ts') return ref === DEPLOYED ? CART_V1 : ref === HEAD ? CART_V2 : undefined;
  return undefined;
}

const mrJson = (m: Mr) => ({
  iid: m.iid,
  web_url: `${WEB}/-/merge_requests/${m.iid}`,
  state: m.state,
  draft: m.draft,
  title: m.title,
  source_branch: m.source_branch,
  target_branch: m.target_branch,
  sha: m.sha,
  merged_at: m.merged_at,
  closed_at: m.closed_at,
  merge_commit_sha: m.merge_commit_sha,
  squash_commit_sha: m.squash_commit_sha,
});

function gitlab(r: Seen, res: ServerResponse) {
  if (r.headers.authorization !== `Bearer ${GL_TOKEN}`) return json(res, 401, { message: '401 Unauthorized' });
  const u = new URL(r.path, 'http://x');
  if (r.method === 'GET' && u.pathname === '/api/v4/user') return json(res, 200, { username: 'opsvorn-bot' });
  const prefix = '/api/v4/projects/group%2Fshop';
  if (!u.pathname.startsWith(prefix)) return json(res, 404, { message: '404 Project Not Found' });
  const rest = u.pathname.slice(prefix.length);
  const q = u.searchParams;
  const at = (re: RegExp, method = 'GET') => (r.method === method ? re.exec(rest) : null);
  let m: RegExpExecArray | null;

  if (at(/^$/)) return json(res, 200, { default_branch: 'main', web_url: WEB });
  if (at(/^\/repository\/tree$/)) {
    const page = Number(q.get('page') ?? 1);
    const per = Number(q.get('per_page') ?? 20);
    const list = TREE.slice((page - 1) * per, page * per);
    const more = page * per < TREE.length;
    return json(res, 200, list, { 'x-next-page': more ? String(page + 1) : '' });
  }
  if ((m = at(/^\/repository\/files\/([^/]+)\/raw$/))) {
    const text = fileAt(decodeURIComponent(m[1]!), q.get('ref') ?? '');
    if (text === undefined) return json(res, 404, { message: '404 File Not Found' });
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end(text);
  }
  if (at(/^\/repository\/commits$/)) {
    const path = q.get('path');
    const since = q.get('since');
    const list = gl.commits.filter((c) => (!path || c.files.includes(path)) && (!since || c.committed_date >= since));
    return json(
      res,
      200,
      list.map((c) => ({ id: c.id, message: c.message, author_name: c.author_name, committed_date: c.committed_date, web_url: `${WEB}/-/commit/${c.id}` })),
    );
  }
  if ((m = at(/^\/repository\/commits\/([^/]+)$/))) {
    return decodeURIComponent(m[1]!) === 'main' ? json(res, 200, { id: HEAD }) : json(res, 404, { message: '404 Commit Not Found' });
  }
  if (at(/^\/repository\/branches$/, 'POST')) {
    const name = q.get('branch')!;
    if (gl.branches.has(name)) return json(res, 400, { message: 'Branch already exists' });
    gl.branches.set(name, q.get('ref')!);
    return json(res, 201, { name, commit: { id: q.get('ref') } });
  }
  if (at(/^\/repository\/commits$/, 'POST')) {
    if (!gl.branches.has(r.body.branch)) return json(res, 400, { message: 'You can only create or edit files when you are on a branch' });
    gl.made.push(r.body);
    const id = commitSha(gl.made.length);
    gl.branches.set(r.body.branch, id);
    return json(res, 201, { id });
  }
  if (at(/^\/merge_requests$/, 'POST')) {
    const b = r.body;
    const mr: Mr = {
      iid: 41 + gl.mrs.length,
      title: b.title,
      description: b.description,
      source_branch: b.source_branch,
      target_branch: b.target_branch,
      labels: b.labels,
      remove_source_branch: b.remove_source_branch,
      state: 'opened',
      draft: /^draft:/i.test(b.title),
      sha: gl.branches.get(b.source_branch)!,
      merged_at: null,
      closed_at: null,
      merge_commit_sha: null,
      squash_commit_sha: null,
    };
    gl.mrs.push(mr);
    return json(res, 201, mrJson(mr));
  }
  if ((m = at(/^\/merge_requests\/(\d+)$/))) {
    const mr = gl.mrs.find((x) => x.iid === Number(m![1]));
    return mr ? json(res, 200, mrJson(mr)) : json(res, 404, { message: '404 Not found' });
  }
  if (at(/^\/pipelines$/)) {
    const list = gl.pipelines.filter((p) => p.sha === q.get('sha')).sort((a, b) => b.id - a.id);
    return json(
      res,
      200,
      list.map((p) => ({ id: p.id, sha: p.sha, status: p.status, web_url: `${WEB}/-/pipelines/${p.id}` })),
    );
  }
  if ((m = at(/^\/pipelines\/(\d+)\/jobs$/))) {
    const p = gl.pipelines.find((x) => x.id === Number(m![1]));
    return json(
      res,
      200,
      (p?.jobs ?? []).map((j, i) => ({ id: p!.id * 100 + i, name: j.name, status: j.status, web_url: `${WEB}/-/jobs/${p!.id * 100 + i}` })),
    );
  }
  return json(res, 404, { message: `No fake for ${r.method} ${r.path}` });
}

// ------------------------------------------------------------------------------------------ setup

let s: Session;
let glFake: Fake;
let rita: { id: string; cookie: string };

const refresh = (id: string) => s.ok<AutofixSession>('POST', `/autofix/sessions/${id}/refresh`, { cookie: rita.cookie });

beforeAll(async () => {
  glFake = await fakeServer(gitlab);
  s = await bootApm();
  rita = await s.addUser('Rita', 'responder');
});

afterAll(async () => {
  await settleAutofix();
  await s?.opsvorn.close();
  await glFake?.close();
});

// ------------------------------------------------------------------------------------------ tests

describe('GitLab, a source-mapped browser error and the deployed commit', () => {
  let conn: AutofixConnection;
  let id: string;
  let pr: AutofixPullRequest;

  it('connects with a bearer token and checks the listed project', async () => {
    const res = await s.call('POST', '/autofix/connections', { body: { name: 'GitLab', provider: 'gitlab', apiUrl: `${glFake.url}/api/v4`, token: GL_TOKEN, repos: ['group/shop'] } });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain(GL_TOKEN);
    conn = res.json();
    expect(conn).toMatchObject({ provider: 'gitlab', apiUrl: `${glFake.url}/api/v4`, repos: ['group/shop'], hasToken: true });
    expect(await s.ok('POST', `/autofix/connections/${conn.id}/test`)).toEqual({
      ok: true,
      user: 'opsvorn-bot',
      message: 'Signed in as opsvorn-bot; group/shop is reachable (default branch main).',
    });
    const asked = glFake.seen.find((r) => r.path === '/api/v4/user')!;
    expect(asked.headers.authorization).toBe(`Bearer ${GL_TOKEN}`);
    expect(asked.headers['private-token']).toBeUndefined();
  });

  it('maps the minified frame through the deployed release source map and stops at the policy', async () => {
    const ctx = s.opsvorn.ctx;
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    // The release that runs: 2.4.1. A later 2.5.0 rollout failed, and 2.4.0 ran before.
    await ctx.db.insert(devtoolsDeployments).values([
      { service: 'cart', env: 'prod', version: '2.4.0', repo: 'group/shop', repoUrl: WEB, sha: '1'.repeat(40), provider: 'gitlab', startedAt: ago(600), status: 'success', statusAt: ago(590) },
      { service: 'cart', env: 'prod', version: '2.4.1', repo: 'group/shop', repoUrl: WEB, sha: DEPLOYED, provider: 'gitlab', startedAt: ago(120), status: 'success', statusAt: ago(110) },
      { service: 'cart', env: 'prod', version: '2.5.0', repo: 'group/shop', repoUrl: WEB, sha: BROKEN, provider: 'gitlab', startedAt: ago(30), status: 'failed', statusAt: ago(25) },
    ]);
    await storeSymbols(ctx, Buffer.from(JSON.stringify(sourceMap(5))), { kind: 'sourcemap', service: 'cart', version: '2.4.1', name: BUNDLE });
    await storeSymbols(ctx, Buffer.from(JSON.stringify(sourceMap(1))), { kind: 'sourcemap', service: 'cart', version: '2.5.0', name: BUNDLE });
    await s.ok('PUT', '/autofix/policy', { body: { repos: ['acme/*'] } });

    // No repository in the request: it comes from the service's deployments.
    const res = await s.call('POST', '/autofix/sessions?wait=true', { body: { source: 'manual', sourceRef: 'cart-err-1', payload: { service: 'cart', env: 'prod', stack: MINIFIED_STACK } }, cookie: rita.cookie });
    expect(res.statusCode).toBe(201);
    const created = res.json<AutofixSession>();
    id = created.id;
    expect(created).toMatchObject({
      status: 'suggested',
      step: 'approval',
      problem: 'exception',
      repo: 'group/shop',
      baseRef: DEPLOYED,
      fixer: 'off_by_one',
      connection: { id: conn.id, provider: 'gitlab' },
      blockedReason: 'group/shop is not one of the repositories the autofix policy allows.',
    });
    expect(created.steps.map((st) => `${st.step}:${st.state}`)).toEqual(['evidence:ok', 'root_cause:ok', 'patch:ok', 'validate:ok', 'approval:skipped']);

    const e = created.evidence!;
    expect(e).toMatchObject({ repo: 'group/shop', ref: DEPLOYED, refKind: 'deployed_commit', version: '2.4.1', env: 'prod' });
    expect(e.frames[0]).toMatchObject({
      file: BUNDLE,
      line: 1,
      column: 1043,
      inApp: true,
      path: 'src/cart.ts',
      mappedBy: 'source_map',
      original: { file: 'webpack://shop/src/cart.ts', line: 6, column: 5 },
    });
    expect(e.frames[0]!.snippet?.lines).toContain('    total += items[i].price * items[i].qty;');
    expect(e.commits).toMatchObject([{ sha: TOUCHED, author: 'Sam Dev', url: `${WEB}/-/commit/${TOUCHED}`, files: ['src/cart.ts'] }]);
    const frame = e.items.find((i) => i.kind === 'frame')!;
    expect(frame.url).toBe(`${WEB}/-/blob/${DEPLOYED}/src/cart.ts#L6`);
    expect(frame.detail).toContain(`mapped from ${BUNDLE}:1 through its source map`);
    expect(e.items.find((i) => i.kind === 'deploy')?.title).toBe(`Deployed version 2.4.1 at commit ${DEPLOYED.slice(0, 7)}`);

    expect(created.patch).toMatchObject({ fixer: 'off_by_one', summary: 'Stop the loop before items.length', additions: 1, deletions: 1 });
    expect(created.patch!.diff).toContain('+  for (let i = 0; i < items.length; i++) {');
    expect(created.rootCause?.markdown).toContain('src/cart.ts');

    // The listing went past its first page, and code was read at the deployed commit.
    expect(glFake.seen.some((r) => r.path.includes('/repository/tree?') && r.path.includes('page=2'))).toBe(true);
    expect(glFake.seen.some((r) => r.path.includes('/repository/files/src%2Fcart.ts/raw') && r.path.includes(`ref=${DEPLOYED}`))).toBe(true);
    expect(gl.branches.size + gl.mrs.length).toBe(0);
  });

  it('opens a draft merge request on the latest code once the policy allows the repository', async () => {
    await s.ok('PUT', '/autofix/policy', { body: { repos: ['acme/*', 'group/*'], requireApproval: false } });
    const before = await s.ok<AutofixSession>('GET', `/autofix/sessions/${id}`, { cookie: rita.cookie });
    expect(before).toMatchObject({ blockedReason: null, actions: { retry: ['evidence', 'root_cause', 'validate', 'pull_request'] } });
    // A branch of the same name is left over from an earlier attempt.
    const taken = `opsvorn/autofix-stop-the-loop-before-items-length-${id.slice(0, 8)}`;
    gl.branches.set(taken, HEAD);

    const retried = await s.ok<AutofixSession>('POST', `/autofix/sessions/${id}/retry?wait=true`, { cookie: rita.cookie, body: { step: 'pull_request' } });
    expect(retried).toMatchObject({ status: 'pr_open', step: 'ci', prState: 'open', ciState: 'pending', prNumber: 41, approvedBy: null, error: null });
    pr = retried.pullRequest!;
    expect(pr).toMatchObject({
      provider: 'gitlab',
      repo: 'group/shop',
      number: 41,
      url: `${WEB}/-/merge_requests/41`,
      branch: `${taken}-2`,
      base: 'main',
      title: 'Draft: Stop the loop before items.length',
      draft: true,
      state: 'open',
      headSha: commitSha(1),
    });
    expect(retried.steps.slice(-2).map((st) => `${st.step}:${st.state}`)).toEqual(['approval:skipped', 'pull_request:ok']);
    expect(retried.steps.at(-2)!.message).toBe('The autofix policy opens draft pull requests without approval.');
    expect(retried.steps.at(-1)!.message).toContain('; the patch was applied again to the latest code');

    // The branch starts at main's head and the commit carries the fix applied to main's newer file.
    expect(gl.branches.get(pr.branch)).toBe(commitSha(1));
    expect(glFake.seen.find((r) => r.method === 'POST' && r.path.includes(`branch=${encodeURIComponent(pr.branch)}`))?.path).toContain(`ref=${HEAD}`);
    expect(gl.made).toHaveLength(1);
    const made = gl.made[0]!;
    expect(made.branch).toBe(pr.branch);
    expect(made.commit_message).toContain(`http://opsvorn.test/autofix/sessions/${id}`);
    expect(made.actions).toMatchObject([{ action: 'update', file_path: 'src/cart.ts', encoding: 'base64' }]);
    expect(Buffer.from(made.actions[0]!.content!, 'base64').toString('utf8')).toBe(fixed(CART_V2));
    const mr = gl.mrs[0]!;
    expect(mr).toMatchObject({ source_branch: pr.branch, target_branch: 'main', labels: 'opsvorn-autofix', remove_source_branch: true, draft: true });
    expect(mr.description).toContain('src/cart.ts');
    expect(mr.description).toContain('Made against the deployed commit');
    expect(mr.description).not.toContain('approved the patch');
    await s.ok('PUT', '/autofix/policy', { body: { repos: [], requireApproval: true } });
  });

  it('merges GitLab pipeline jobs with CI visibility runs', async () => {
    const head = pr.headSha!;
    gl.pipelines.push({ id: 31, sha: head, status: 'failed', jobs: [{ name: 'lint', status: 'success' }, { name: 'test', status: 'failed' }, { name: 'deploy', status: 'manual' }] });
    await s.opsvorn.ctx.db.insert(ciPipelineRuns).values({ provider: 'buildkite', repo: 'group/shop', pipeline: 'e2e', runId: 'e2e-1', status: 'success', queuedAt: new Date(), sha: head, url: 'https://ci.test/e2e/1' });

    let cur = await refresh(id);
    expect(cur).toMatchObject({ status: 'pr_open', ciState: 'failed', ci: { state: 'failed', url: `${WEB}/-/pipelines/31` } });
    expect(cur.ci!.checks).toEqual([
      { name: 'lint', state: 'passed', url: `${WEB}/-/jobs/3100`, source: 'scm' },
      { name: 'test', state: 'failed', url: `${WEB}/-/jobs/3101`, source: 'scm' },
      { name: 'e2e', state: 'passed', url: 'https://ci.test/e2e/1', source: 'devtools' },
    ]);
    expect(cur.steps.at(-1)).toMatchObject({ step: 'ci', state: 'error', message: `CI failed on ${head.slice(0, 7)}: test` });

    // A new pipeline on the same commit passes.
    gl.pipelines.push({ id: 32, sha: head, status: 'success', jobs: [{ name: 'lint', status: 'success' }, { name: 'test', status: 'success' }] });
    cur = await refresh(id);
    expect(cur).toMatchObject({ ciState: 'passed', ci: { url: `${WEB}/-/pipelines/32` } });
    expect(cur.steps.at(-1)).toMatchObject({ step: 'ci', state: 'ok', message: `CI passed on ${head.slice(0, 7)} (3 checks)` });
  });

  it('follows a squash merge and finds the revert by its title', async () => {
    const mr = gl.mrs[0]!;
    const mergedAt = new Date(Date.now() - 60_000).toISOString();
    Object.assign(mr, { state: 'merged', draft: false, title: 'Stop the loop before items.length', merged_at: mergedAt, merge_commit_sha: null, squash_commit_sha: SQUASH });
    let cur = await refresh(id);
    expect(cur).toMatchObject({ status: 'merged', prState: 'merged', pullRequest: { state: 'merged', draft: false, mergeSha: SQUASH, mergedAt, revertSha: null } });
    expect(cur.steps.at(-1)).toMatchObject({ step: 'pull_request', state: 'ok', message: `Pull request #41 was merged as ${SQUASH.slice(0, 7)}` });

    // Nothing reverted it yet.
    cur = await refresh(id);
    expect(cur.pullRequest?.revertSha).toBeNull();

    gl.commits.unshift({ id: REVERT, message: 'Revert "Stop the loop before items.length"\n\nBundles are priced per bundle, not per item.', author_name: 'Sam Dev', committed_date: new Date().toISOString(), files: ['src/cart.ts'] });
    cur = await refresh(id);
    expect(cur.pullRequest).toMatchObject({ revertSha: REVERT, revertedAt: expect.any(String) });
    expect(cur.steps.at(-1)).toMatchObject({ step: 'pull_request', state: 'warn', message: `The fix was reverted on main by ${REVERT.slice(0, 7)}` });
    const lookup = glFake.seen.filter((r) => r.method === 'GET' && r.path.includes('/repository/commits?') && r.path.includes('ref_name=main')).at(-1)!;
    expect(new URL(lookup.path, 'http://x').searchParams.get('since')).toBe(mergedAt);
  });
});
