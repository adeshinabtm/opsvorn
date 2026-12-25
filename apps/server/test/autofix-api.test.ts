// Autofix through the API against a fake GitHub and a fake OpenAI-compatible model: connections
// with write-only tokens, the policy, a production TypeError turned into a validated null-guard
// patch, approval by the policy's role, the draft pull request, CI, the merge and a revert; a
// rejection, suggest-only sessions, a refused pull request and its retry, the model path with
// redaction, and the metrics.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleAutofix } from '../src/autofix/sessions';
import type { AutofixConnection, AutofixMetrics, AutofixOverview, AutofixPolicy, AutofixSession, AutofixSessionList } from '../src/shared/autofix';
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

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const sse = (res: ServerResponse, events: Array<{ event?: string; data: unknown }>) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
  res.end();
};

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({ data: { choices: [{ index: 0, delta: d, finish_reason: finish }] } });
const usage = (prompt: number, completion: number) => ({ data: { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } } });
const DONE = { data: '[DONE]' };

// ------------------------------------------------------------------------------------------ fake GitHub

const TOKEN = 'ghp_autofixTest0123456789abcdefABCDEF';
const BASE = '3f1c2a9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a';
const TOUCHED = '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b';
const TEST_MERGE = '1111111111111111111111111111111111111111';
const MERGE = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';
const REVERT = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const shaOf = (n: number) => n.toString(16).padStart(40, 'a');

const SHIPPING = ['export function shippingFor(order) {', '  const country = order.address.country;', "  return country === 'US' ? 5 : 15;", '}', ''].join('\n');
const CHECKOUT = ["import { shippingFor } from './shipping.js';", '', 'export function quote(order) {', '  return order.subtotal + shippingFor(order);', '}', ''].join('\n');
const STACK = "TypeError: Cannot read properties of undefined (reading 'country')\n    at shippingFor (/usr/src/app/src/shipping.js:2:34)\n    at quote (/usr/src/app/src/checkout.js:4:25)";

interface Pull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  state: 'open' | 'closed';
  merged_at: string | null;
  closed_at: string | null;
  merge_commit_sha: string;
  labels: string[];
}

const gh = {
  files: new Map([
    ['src/shipping.js', SHIPPING],
    ['src/checkout.js', CHECKOUT],
    ['package.json', '{ "name": "shop", "type": "module" }\n'],
  ]),
  commits: [
    { sha: TOUCHED, message: 'Read the country from the shipping address', author: 'Sam Dev', date: new Date(Date.now() - 2 * 86_400_000).toISOString(), files: ['src/shipping.js'] },
  ],
  refs: new Map<string, string>(),
  blobs: [] as string[],
  trees: [] as unknown[],
  made: [] as Array<{ message: string; tree: string; parents: string[] }>,
  pulls: [] as Pull[],
  checks: [] as Array<{ name: string; status: string; conclusion: string | null; html_url: string }>,
  refusePulls: false,
};

const pullJson = (p: Pull) => ({
  number: p.number,
  html_url: `https://github.test/acme/shop/pull/${p.number}`,
  state: p.state,
  draft: p.draft,
  merged: !!p.merged_at,
  merged_at: p.merged_at,
  closed_at: p.closed_at,
  merge_commit_sha: p.merge_commit_sha,
  title: p.title,
  head: { ref: p.head, sha: gh.refs.get(p.head) ?? null },
  base: { ref: p.base },
});

function github(r: Seen, res: ServerResponse) {
  if (r.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { message: 'Bad credentials' });
  const u = new URL(r.path, 'http://x');
  if (r.method === 'GET' && u.pathname === '/user') return json(res, 200, { login: 'opsvorn-bot' });
  const prefix = '/repos/acme/shop';
  if (!u.pathname.startsWith(prefix)) return json(res, 404, { message: 'Not Found' });
  const rest = u.pathname.slice(prefix.length);
  const at = (re: RegExp, method = 'GET') => (r.method === method ? re.exec(rest) : null);
  let m: RegExpExecArray | null;

  if (at(/^$/)) return json(res, 200, { default_branch: 'main', html_url: 'https://github.test/acme/shop' });
  if (at(/^\/commits$/)) {
    const path = u.searchParams.get('path');
    const list = gh.commits.filter((c) => !path || c.files.includes(path));
    return json(
      res,
      200,
      list.map((c) => ({ sha: c.sha, html_url: `https://github.test/acme/shop/commit/${c.sha}`, commit: { message: c.message, author: { name: c.author, date: c.date } } })),
    );
  }
  if (at(/^\/commits\/[^/]+\/check-runs$/)) return json(res, 200, { total_count: gh.checks.length, check_runs: gh.checks });
  if (at(/^\/commits\/[^/]+\/status$/)) return json(res, 200, { state: 'success', statuses: [] });
  if ((m = at(/^\/commits\/([^/]+)$/))) {
    const ref = decodeURIComponent(m[1]!);
    return ref === 'main' ? json(res, 200, { sha: BASE }) : json(res, 422, { message: `No commit found for SHA: ${ref}` });
  }
  if ((m = at(/^\/git\/trees\/([^/]+)$/))) return json(res, 200, { sha: m[1], truncated: false, tree: [...gh.files.keys()].map((path) => ({ path, type: 'blob', mode: '100644' })) });
  if ((m = at(/^\/contents\/(.+)$/))) {
    const content = gh.files.get(decodeURIComponent(m[1]!));
    return content === undefined ? json(res, 404, { message: 'Not Found' }) : json(res, 200, { type: 'file', encoding: 'base64', content: Buffer.from(content).toString('base64') });
  }
  if (at(/^\/git\/refs$/, 'POST')) {
    const name = String(r.body.ref).replace(/^refs\/heads\//, '');
    if (gh.refs.has(name)) return json(res, 422, { message: 'Reference already exists' });
    gh.refs.set(name, r.body.sha);
    return json(res, 201, { ref: r.body.ref, object: { sha: r.body.sha } });
  }
  if ((m = at(/^\/git\/commits\/([0-9a-f]{40})$/))) return json(res, 200, { sha: m[1], tree: { sha: `tree-${m[1]!.slice(0, 7)}` } });
  if (at(/^\/git\/blobs$/, 'POST')) {
    gh.blobs.push(Buffer.from(r.body.content, 'base64').toString('utf8'));
    return json(res, 201, { sha: `blob-${gh.blobs.length}` });
  }
  if (at(/^\/git\/trees$/, 'POST')) {
    gh.trees.push(r.body);
    return json(res, 201, { sha: `tree-new-${gh.trees.length}` });
  }
  if (at(/^\/git\/commits$/, 'POST')) {
    gh.made.push(r.body);
    return json(res, 201, { sha: shaOf(gh.made.length) });
  }
  if ((m = at(/^\/git\/refs\/heads\/(.+)$/, 'PATCH'))) {
    const name = decodeURIComponent(m[1]!);
    if (!gh.refs.has(name)) return json(res, 422, { message: 'Reference does not exist' });
    gh.refs.set(name, r.body.sha);
    return json(res, 200, { ref: `refs/heads/${name}`, object: { sha: r.body.sha } });
  }
  if (at(/^\/pulls$/, 'POST')) {
    if (gh.refusePulls) return json(res, 403, { message: 'Resource not accessible by integration' });
    const pull: Pull = {
      number: 7 + gh.pulls.length,
      title: r.body.title,
      body: r.body.body,
      head: r.body.head,
      base: r.body.base,
      draft: r.body.draft === true,
      state: 'open',
      merged_at: null,
      closed_at: null,
      merge_commit_sha: TEST_MERGE,
      labels: [],
    };
    gh.pulls.push(pull);
    return json(res, 201, pullJson(pull));
  }
  if ((m = at(/^\/issues\/(\d+)\/labels$/, 'POST'))) {
    const pull = gh.pulls.find((p) => p.number === Number(m![1]));
    pull?.labels.push(...(r.body.labels as string[]));
    return json(res, 200, (pull?.labels ?? []).map((name) => ({ name })));
  }
  if ((m = at(/^\/pulls\/(\d+)$/))) {
    const pull = gh.pulls.find((p) => p.number === Number(m![1]));
    return pull ? json(res, 200, pullJson(pull)) : json(res, 404, { message: 'Not Found' });
  }
  return json(res, 404, { message: `No fake for ${r.method} ${r.path}` });
}

// ------------------------------------------------------------------------------------------ fake model

const SECRET = 'sk-live-4f9a8b7c6d5e4f3a2b1c';
const DISCOUNTS = [
  `const STRIPE_KEY = process.env.STRIPE_KEY || '${SECRET}';`,
  '',
  'export function applyDiscount(cart, code) {',
  '  const item = cart.items[0];',
  '  if (item.onSale) throw new Error(`Discount ${code} cannot be applied to a sale item`);',
  '  return cart.total * 0.9;',
  '}',
  '',
].join('\n');

const MODEL_ANSWER = {
  title: 'Skip the discount for sale items instead of throwing',
  summary: 'applyDiscount throws when the first item is on sale, and checkout does not catch it [E1].',
  rootCause: 'The discount code path throws for sale items [E1], which fails the whole checkout.',
  confidence: 'medium',
  suggestion: null,
  edits: [{ path: 'src/discounts.js', find: '  if (item.onSale) throw new Error(`Discount ${code} cannot be applied to a sale item`);', replace: '  if (item.onSale) return cart.total;' }],
};
let answer: Record<string, unknown> = MODEL_ANSWER;

function openai(r: Seen, res: ServerResponse) {
  if (r.path.endsWith('/models')) return json(res, 200, { data: [{ id: 'gpt-test' }] });
  return sse(res, [delta({ role: 'assistant', content: JSON.stringify(answer) }, 'stop'), usage(420, 90), DONE]);
}

// ------------------------------------------------------------------------------------------ setup

let s: Session;
let ghFake: Fake;
let ai: Fake;
let rita: { id: string; cookie: string };
let vera: { id: string; cookie: string };
let conn: AutofixConnection;

type Created = AutofixSession & { created: boolean };
const create = (body: Record<string, unknown>, cookie?: string) => s.call('POST', '/autofix/sessions?wait=true', { body, cookie });
const session = (id: string, cookie?: string) => s.ok<AutofixSession>('GET', `/autofix/sessions/${id}`, { cookie });
const typeError = (sourceRef: string) => ({ source: 'manual', sourceRef, repo: 'acme/shop', payload: { service: 'checkout', env: 'prod', stack: STACK } });
const discount = () => ({
  source: 'manual',
  payload: {
    title: 'Discount fails for sale items',
    service: 'checkout',
    errorType: 'Error',
    message: 'Discount SAVE10 cannot be applied to a sale item',
    stack: 'Error: Discount SAVE10 cannot be applied to a sale item\n    at applyDiscount (/srv/app/src/discounts.js:5:26)',
    logs: [`charging the card with key ${SECRET} failed`],
    files: [{ path: 'src/discounts.js', content: DISCOUNTS }],
  },
});

beforeAll(async () => {
  [ghFake, ai] = await Promise.all([fakeServer(github), fakeServer(openai)]);
  s = await bootApm();
  rita = await s.addUser('Rita', 'responder');
  vera = await s.addUser('Vera', 'viewer');
});

afterAll(async () => {
  await settleAutofix();
  await s?.opsvorn.close();
  await Promise.all([ghFake?.close(), ai?.close()]);
});

// ------------------------------------------------------------------------------------------ tests

describe('connections and policy', () => {
  it('keeps GitHub tokens write-only and tests connections', async () => {
    const body = { name: 'GitHub', provider: 'github', apiUrl: `${ghFake.url}/`, token: TOKEN };
    expect((await s.call('POST', '/autofix/connections', { body, cookie: rita.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', '/autofix/connections', { body: { ...body, apiUrl: 'ftp://example.com' } })).statusCode).toBe(400);
    const res = await s.call('POST', '/autofix/connections', { body });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain(TOKEN);
    conn = res.json();
    expect(conn).toMatchObject({ name: 'GitHub', provider: 'github', apiUrl: ghFake.url, repos: [], hasToken: true, enabled: true });

    const list = await s.call('GET', '/autofix/connections', { cookie: vera.cookie });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(TOKEN);
    expect(await s.ok('POST', `/autofix/connections/${conn.id}/test`)).toMatchObject({ ok: true, user: 'opsvorn-bot' });
    expect(ghFake.seen.find((r) => r.path === '/user')?.headers.authorization).toBe(`Bearer ${TOKEN}`);

    // A rejected token is reported, not thrown.
    const old = await s.ok<AutofixConnection>('POST', '/autofix/connections', { body: { name: 'Old token', provider: 'github', apiUrl: ghFake.url, token: 'ghp_revoked', enabled: false } });
    const test = await s.ok('POST', `/autofix/connections/${old.id}/test`);
    expect(test.ok).toBe(false);
    expect(test.message).toContain('the token was rejected');
    expect((await s.call('DELETE', `/autofix/connections/${old.id}`)).statusCode).toBe(204);
    expect((await s.ok('GET', '/autofix/connections')).connections).toHaveLength(1);
    const audit = await s.ok('GET', '/audit?entityType=autofix_connection');
    expect(audit.entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });

  it('lets only admins change the policy', async () => {
    const policy = await s.ok<AutofixPolicy>('GET', '/autofix/policy', { cookie: vera.cookie });
    expect(policy).toMatchObject({ enabled: true, requireApproval: true, openRole: 'responder', suggestOnly: false, useModel: true, labels: ['opsvorn-autofix'] });
    expect(policy.deniedPaths).toContain('.github/workflows/**');
    expect((await s.call('PUT', '/autofix/policy', { body: { suggestOnly: true }, cookie: rita.cookie })).statusCode).toBe(403);
    expect((await s.call('PUT', '/autofix/policy', { body: { maxLines: 0 } })).statusCode).toBe(400);
    expect(await s.ok('PUT', '/autofix/policy', { body: { maxLines: 150 } })).toMatchObject({ maxLines: 150, requireApproval: true, suggestOnly: false });
  });
});

describe('a production TypeError becomes a draft pull request', () => {
  let id: string;
  let incidentId: string;

  it('gathers evidence from the repository and waits for approval', async () => {
    incidentId = (await s.ok('POST', '/incidents', { body: { title: 'Checkout quotes failing' } })).id;
    expect((await create(typeError('checkout-err-1'), vera.cookie)).statusCode).toBe(403);
    expect((await create({ source: 'manual' })).statusCode).toBe(400);

    const res = await create({ ...typeError('checkout-err-1'), incidentId });
    expect(res.statusCode).toBe(201);
    const created = res.json<Created>();
    id = created.id;
    expect(created).toMatchObject({
      created: true,
      status: 'awaiting_approval',
      step: 'approval',
      problem: 'exception',
      repo: 'acme/shop',
      baseRef: BASE,
      service: 'checkout',
      fixer: 'null_guard',
      incidentId,
      error: null,
      blockedReason: null,
      connection: { id: conn.id, name: 'GitHub', provider: 'github' },
    });
    const e = created.evidence!;
    expect(e).toMatchObject({ repo: 'acme/shop', ref: BASE, refKind: 'default_branch' });
    expect(e.frames[0]).toMatchObject({ fn: 'shippingFor', path: 'src/shipping.js', line: 2, inApp: true });
    expect(e.frames[0]!.snippet?.lines).toContain('  const country = order.address.country;');
    expect(e.frames[1]).toMatchObject({ fn: 'quote', path: 'src/checkout.js' });
    expect(e.commits.map((c) => c.sha)).toEqual([TOUCHED]);
    expect(created.rootCause).toMatchObject({ via: 'deterministic', confidence: 'high' });
    expect(created.patch).toMatchObject({ fixer: 'null_guard', via: 'deterministic', additions: 1, deletions: 1 });
    expect(created.patch!.diff).toContain('+  const country = order.address?.country;');
    expect(created.validation?.ok).toBe(true);
    expect(created.steps.map((st) => `${st.step}:${st.state}`)).toEqual(['evidence:ok', 'root_cause:ok', 'patch:ok', 'validate:ok', 'approval:info']);
    expect(created.actions).toMatchObject({ approve: true, reject: true, refresh: false });
    expect((await session(id, vera.cookie)).actions).toEqual({ approve: false, reject: false, retry: [], refresh: false });
    // Nothing is written to the repository before the approval.
    expect(gh.refs.size + gh.pulls.length).toBe(0);
  });

  it('returns the active session for the same problem instead of starting another', async () => {
    const again = await create(typeError('checkout-err-1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id, created: false });
    expect(await s.ok('GET', '/autofix/sessions/for?source=manual&sourceRef=checkout-err-1', { cookie: vera.cookie })).toEqual({
      sessions: [{ id, status: 'awaiting_approval', createdAt: expect.any(String) }],
    });
    const list = await s.ok<AutofixSessionList>('GET', '/autofix/sessions?status=active&q=shop');
    expect(list.sessions.map((x) => x.id)).toEqual([id]);
    expect(list).toMatchObject({ total: 1, counts: { awaiting_approval: 1 } });
    expect((await s.call('GET', '/autofix/sessions?status=bogus')).statusCode).toBe(400);
  });

  it("needs the policy's open role to approve, then opens a labelled draft", async () => {
    await s.ok('PUT', '/autofix/policy', { body: { openRole: 'admin' } });
    expect((await session(id, rita.cookie)).actions).toMatchObject({ approve: false, reject: false, retry: ['evidence', 'root_cause', 'validate'] });
    expect((await s.call('POST', `/autofix/sessions/${id}/approve?wait=true`, { cookie: rita.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', `/autofix/sessions/${id}/reject`, { cookie: rita.cookie, body: {} })).statusCode).toBe(403);

    const opened = await s.ok<AutofixSession>('POST', `/autofix/sessions/${id}/approve?wait=true`);
    expect(opened).toMatchObject({ status: 'pr_open', step: 'ci', prState: 'open', ciState: 'pending', approvedBy: { name: 'Olive Owner' }, prNumber: 7 });
    const pr = opened.pullRequest!;
    expect(pr).toMatchObject({ provider: 'github', repo: 'acme/shop', number: 7, url: 'https://github.test/acme/shop/pull/7', base: 'main', draft: true, state: 'open', mergeSha: null });
    expect(pr.branch).toMatch(/^opsvorn\/autofix-[a-z0-9-]+-[0-9a-f]{8}$/);

    // GitHub got a branch from the base commit, one commit with the patched file and a labelled draft.
    expect(gh.refs.get(pr.branch)).toBe(pr.headSha);
    expect(gh.blobs).toEqual([SHIPPING.replace('order.address.country', 'order.address?.country')]);
    expect(gh.made).toHaveLength(1);
    expect(gh.made[0]!.parents).toEqual([BASE]);
    expect(gh.made[0]!.message).toContain(`http://opsvorn.test/autofix/sessions/${id}`);
    const pull = gh.pulls[0]!;
    expect(pull).toMatchObject({ draft: true, base: 'main', head: pr.branch, labels: ['opsvorn-autofix'] });
    expect(pull.body).toContain('src/shipping.js');
    expect(pull.body).toContain('Olive Owner approved the patch');

    expect(JSON.stringify(await s.ok('GET', `/incidents/${incidentId}/timeline`))).toContain('acme/shop#7');
    expect((await s.call('POST', `/autofix/sessions/${id}/approve`)).statusCode).toBe(409);
    await s.ok('PUT', '/autofix/policy', { body: { openRole: 'responder' } });
  });

  it('follows CI, the merge and a revert', async () => {
    gh.checks.push({ name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://github.test/acme/shop/runs/1' });
    expect((await s.call('POST', `/autofix/sessions/${id}/refresh`, { cookie: vera.cookie })).statusCode).toBe(403);
    let cur = await s.ok<AutofixSession>('POST', `/autofix/sessions/${id}/refresh`, { cookie: rita.cookie });
    expect(cur).toMatchObject({ status: 'pr_open', ciState: 'passed', ci: { state: 'passed', checks: [{ name: 'test', state: 'passed', source: 'scm', url: 'https://github.test/acme/shop/runs/1' }] } });

    const pull = gh.pulls[0]!;
    const now = new Date().toISOString();
    Object.assign(pull, { state: 'closed', draft: false, merged_at: now, closed_at: now, merge_commit_sha: MERGE });
    cur = await s.ok('POST', `/autofix/sessions/${id}/refresh`, { cookie: rita.cookie });
    expect(cur).toMatchObject({ status: 'merged', prState: 'merged', pullRequest: { state: 'merged', mergeSha: MERGE, revertedAt: null } });

    gh.commits.unshift({ sha: REVERT, message: `Revert "${pull.title}"\n\nThis reverts commit ${MERGE}.`, author: 'Sam Dev', date: new Date().toISOString(), files: ['src/shipping.js'] });
    cur = await s.ok('POST', `/autofix/sessions/${id}/refresh`, { cookie: rita.cookie });
    expect(cur.pullRequest).toMatchObject({ revertSha: REVERT, revertedAt: expect.any(String) });
    expect(cur.steps.at(-1)).toMatchObject({ step: 'pull_request', state: 'warn' });
    expect(cur.steps.at(-1)!.message).toContain('reverted');
    expect(cur.actions).toMatchObject({ retry: [], refresh: true });
  });
});

describe('rejections, suggestions and failures', () => {
  it('rejects a patch with a reason, and a retry needs a new approval', async () => {
    const created = (await create(typeError('checkout-err-2'))).json<Created>();
    expect(created.status).toBe('awaiting_approval');
    const rejected = await s.ok<AutofixSession>('POST', `/autofix/sessions/${created.id}/reject`, { cookie: rita.cookie, body: { reason: 'Fix it where the address is parsed' } });
    expect(rejected).toMatchObject({ status: 'rejected', approvedBy: null });
    expect(rejected.steps.at(-1)).toMatchObject({ step: 'approval', state: 'warn', actor: 'Rita' });
    expect(rejected.steps.at(-1)!.message).toContain('Fix it where the address is parsed');
    expect(rejected.actions.retry).toEqual(['evidence', 'root_cause', 'validate', 'pull_request']);
    expect((await s.call('POST', `/autofix/sessions/${created.id}/approve`)).statusCode).toBe(409);

    const retried = await s.ok<AutofixSession>('POST', `/autofix/sessions/${created.id}/retry?wait=true`, { cookie: rita.cookie, body: { step: 'pull_request' } });
    expect(retried).toMatchObject({ status: 'awaiting_approval', attempts: 2, pullRequest: null });
    expect((await s.call('POST', `/autofix/sessions/${created.id}/retry`, { cookie: vera.cookie, body: { step: 'evidence' } })).statusCode).toBe(403);
  });

  it('only suggests when the policy says so', async () => {
    await s.ok('PUT', '/autofix/policy', { body: { suggestOnly: true } });
    const created = (await create(typeError('checkout-err-3'))).json<Created>();
    expect(created).toMatchObject({ status: 'suggested', fixer: 'null_guard', pullRequest: null });
    expect(created.blockedReason).toMatch(/suggest only/);
    expect(created.actions.approve).toBe(false);
    await s.ok('PUT', '/autofix/policy', { body: { suggestOnly: false } });
  });

  it('fails when GitHub refuses the pull request, then retries it on a fresh branch', async () => {
    const created = (await create(typeError('checkout-err-4'))).json<Created>();
    gh.refusePulls = true;
    const failed = await s.ok<AutofixSession>('POST', `/autofix/sessions/${created.id}/approve?wait=true`, { cookie: rita.cookie });
    gh.refusePulls = false;
    expect(failed).toMatchObject({ status: 'failed', step: 'pull_request', pullRequest: null });
    expect(failed.error).toContain('Resource not accessible by integration');
    expect(failed.actions.retry).toContain('pull_request');
    expect((await s.ok('GET', '/autofix/connections')).connections[0].lastError).toContain('Resource not accessible');

    const retried = await s.ok<AutofixSession>('POST', `/autofix/sessions/${created.id}/retry?wait=true`, { cookie: rita.cookie, body: { step: 'pull_request' } });
    expect(retried).toMatchObject({ status: 'pr_open', attempts: 2, prNumber: 8, approvedBy: { name: 'Rita' } });
    // The first attempt left its branch behind, so the retry took the next free name.
    expect(retried.pullRequest!.branch).toMatch(/-2$/);
    expect((await s.ok('GET', '/autofix/connections')).connections[0].lastError).toBeNull();
  });
});

describe('when no offline fixer applies', () => {
  it('explains the failure without a patch when no model is configured', async () => {
    const created = (await create(discount())).json<Created>();
    expect(created).toMatchObject({ status: 'suggested', step: 'patch', patch: null, fixer: null, provider: null, blockedReason: null });
    expect(created.rootCause?.summary).toBeTruthy();
    expect(created.evidence!.frames[0]).toMatchObject({ fn: 'applyDiscount', path: 'src/discounts.js', line: 5 });
    expect(created.steps.find((st) => st.step === 'root_cause')?.message).toContain('No offline fixer recognized the failure');
    expect(ai.seen).toHaveLength(0);
  });

  it('asks the configured model and redacts what leaves Opsvorn', async () => {
    const provider = await s.call('POST', '/assistant/providers', { body: { name: 'Fake OpenAI', kind: 'openai', baseUrl: `${ai.url}/v1/`, model: 'gpt-test', apiKey: 'sk-test-openai-1234567890' } });
    expect(provider.statusCode).toBe(201);
    const created = (await create(discount())).json<Created>();
    expect(created).toMatchObject({ status: 'suggested', fixer: 'model', provider: { kind: 'openai', model: 'gpt-test' }, rootCause: { via: 'model', confidence: 'medium' } });
    expect(created.patch).toMatchObject({ via: 'model', summary: MODEL_ANSWER.title, additions: 1, deletions: 1 });
    expect(created.patch!.diff).toContain('+  if (item.onSale) return cart.total;');
    expect(created.validation?.ok).toBe(true);
    // Without a repository there is nowhere to open the pull request.
    expect(created.blockedReason).toMatch(/No repository is linked/);

    const sent = JSON.stringify(ai.seen.filter((r) => r.path.endsWith('/chat/completions')).map((r) => r.body));
    expect(sent).toContain('src/discounts.js');
    expect(sent).toContain('[secret]');
    expect(sent).not.toContain(SECRET);
  });

  it('keeps the root cause but drops a model edit that does not apply', async () => {
    answer = { ...MODEL_ANSWER, edits: [{ path: 'src/discounts.js', find: '  return cart.total * 0.8;', replace: '  return cart.total;' }] };
    try {
      const created = (await create(discount())).json<Created>();
      expect(created).toMatchObject({ status: 'suggested', patch: null, rootCause: { via: 'model' } });
      expect(created.steps.some((st) => st.state === 'warn' && st.message.startsWith("The model's edit was not used"))).toBe(true);
    } finally {
      answer = MODEL_ANSWER;
    }
  });
});

describe('metrics', () => {
  it('counts sessions, pull requests, merges and reverts', async () => {
    const m = await s.ok<AutofixMetrics>('GET', '/autofix/metrics?days=7', { cookie: vera.cookie });
    expect(m).toMatchObject({ days: 7, sessions: 7, patched: 5, suggested: 4, failed: 0, opened: 2, merged: 1, closed: 0, reverted: 1, ciPassed: 1, acceptanceRate: 1 });
    expect(m.byFixer).toEqual([
      { key: 'null_guard', sessions: 4, patched: 4, opened: 2, merged: 1 },
      { key: 'model', sessions: 1, patched: 1, opened: 0, merged: 0 },
    ]);
    expect(m.bySource).toEqual([{ key: 'manual', sessions: 7, patched: 5, opened: 2, merged: 1 }]);
    expect(m.medianToPrMs).toBeGreaterThanOrEqual(0);
    expect(m.daily).toHaveLength(7);
    expect((await s.call('GET', '/autofix/metrics?days=0')).statusCode).toBe(400);

    const o = await s.ok<AutofixOverview>('GET', '/autofix/overview', { cookie: vera.cookie });
    expect(o).toMatchObject({ connections: 1, model: { kind: 'openai', model: 'gpt-test' }, policy: { enabled: true, suggestOnly: false } });
    expect(o.sources.find((x) => x.source === 'manual')).toMatchObject({ available: true, enabled: true });
  });
});
