/**
 * Autofix demo data: fix sessions that ran through the real pipeline (evidence, root cause, patch,
 * validation, approval, draft pull request, CI, merge) against a fake GitHub served from this
 * process, so every pull request, commit, file and check link in them opens a page:
 *
 * - acme/checkout-api: a checkout TypeError (an expired promotion left a cart without one) fixed by
 *   a null guard that Grace approved two days ago; CI passed and Katherine merged it,
 * - acme/shop-backend: the missing index on orders from database monitoring, a Flyway migration whose
 *   draft pull request is open with the integration tests still running (it opens as soon as the
 *   database history is in, then CI passes a few minutes later), and
 * - acme/deploy: the checkout rightsizing recommendation, a patch to k8s/shop/checkout.yaml awaiting
 *   approval; approving it opens acme/deploy#389.
 *
 * The fake GitHub only listens on 127.0.0.1 and takes the token opsvorn-demo-token.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import type { AuthUser } from '../src/auth';
import { connectionSchema, createConnection } from '../src/autofix/connections';
import { unifiedDiff } from '../src/autofix/diff';
import { approveSession, createSession, pollSession, retrySession } from '../src/autofix/sessions';
import { autofixSessions, autofixSteps, dbmRecommendations, rightsizingRecommendations, users } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage, sleep } from '../src/lib/util';
import type { AutofixPayload, AutofixSession } from '../src/shared/autofix';
import { repoFiles } from '../src/telemetry/optimization/apply';
import type { DemoKit, DemoSeed } from './demo-kit';

const SEC = 1000;
const MINUTE = 60 * SEC;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEMO_SCM_TOKEN = 'opsvorn-demo-token';
const BOT = 'opsvorn-autofix[bot]';
const CHECKOUT_REPO = 'acme/checkout-api';
const BACKEND_REPO = 'acme/shop-backend';
const DEPLOY_REPO = 'acme/deploy';
/** How long the orders index session waits for database monitoring to recommend the index. */
const DBM_WAIT_MS = 10 * MINUTE;

// ------------------------------------------------------------------ the fake GitHub

export interface FakeRepoSeed {
  description: string;
  files: Record<string, string>;
  /** Oldest first. Every commit has the final tree; `touched` lists the files it changed. */
  history: Array<{ message: string; author: string; at: number; touched?: string[] }>;
  /** The checks that run on every pull request, with how long each takes. */
  checks: Array<{ name: string; ms: number }>;
  firstPull: number;
}

export interface FakeGitHub {
  /** Web pages; the REST API is under /api. */
  url: string;
  apiUrl: string;
  addRepo(name: string, seed: FakeRepoSeed): void;
  /** Moves a pull request (its head commit and checks) to when it was opened. */
  shiftPull(repo: string, number: number, openedAt: number): void;
  /** When a check of the pull request's head commit finishes. */
  finishCheck(repo: string, number: number, name: string, doneAt: number): void;
  /** Squash-merges a pull request into its base branch; returns the merge commit. */
  merge(repo: string, number: number, at: number, by: string): string | null;
  close(): Promise<void>;
}

interface FakeCommit {
  sha: string;
  tree: string;
  parents: string[];
  message: string;
  author: string;
  at: number;
  touched: string[];
}

interface FakePull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  baseSha: string;
  author: string;
  openedAt: number;
  labels: string[];
  mergedAt: number | null;
  mergedBy: string | null;
  mergeSha: string | null;
}

interface FakeRepo {
  name: string;
  description: string;
  refs: Map<string, string>;
  commits: Map<string, FakeCommit>;
  pulls: Map<number, FakePull>;
  nextPull: number;
  checks: Array<{ name: string; ms: number }>;
}

interface FakeRun {
  id: number;
  repo: string;
  sha: string;
  name: string;
  ms: number;
  start: number;
  done: number;
}

type Json = Record<string, any>;
type Reply = { status: number; body: unknown };

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();
const ok = (body: unknown, status = 200): Reply => ({ status, body });
const fail = (status: number, message: string): Reply => ({ status, body: { message, documentation_url: 'https://docs.github.com/rest' } });
const notFound = () => fail(404, 'Not Found');

export async function fakeGitHub(): Promise<FakeGitHub> {
  const blobs = new Map<string, string>();
  const trees = new Map<string, Map<string, string>>();
  const repos = new Map<string, FakeRepo>();
  const runs: FakeRun[] = [];
  let nextRun = 31_337_001;
  let web = '';

  const putBlob = (content: string) => {
    const sha = sha1(`blob ${Buffer.byteLength(content)}\0${content}`);
    blobs.set(sha, content);
    return sha;
  };
  const putTree = (entries: Map<string, string>) => {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sha = sha1(`tree\0${sorted.map(([p, s]) => `${p}\0${s}`).join('\n')}`);
    trees.set(sha, new Map(sorted));
    return sha;
  };
  const fileAt = (tree: string | null, path: string): string | null => {
    const blob = tree ? trees.get(tree)?.get(path) : undefined;
    return blob === undefined ? null : (blobs.get(blob) ?? null);
  };
  /** Paths whose content differs between two trees. */
  const changed = (from: string | null, to: string): string[] => {
    const a = (from && trees.get(from)) || new Map<string, string>();
    const b = trees.get(to) ?? new Map<string, string>();
    return [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
  };
  const addCommit = (repo: FakeRepo, c: Omit<FakeCommit, 'sha' | 'touched'> & { touched?: string[] }): FakeCommit => {
    const sha = sha1(`commit ${c.tree}\n${c.parents.join(' ')}\n${c.author} ${c.at}\n\n${c.message}`);
    const parent = c.parents[0] ? repo.commits.get(c.parents[0]) : undefined;
    const commit: FakeCommit = { ...c, sha, touched: c.touched ?? changed(parent?.tree ?? null, c.tree) };
    repo.commits.set(sha, commit);
    return commit;
  };
  const resolve = (repo: FakeRepo, ref: string | null | undefined): FakeCommit | null => {
    const name = (ref || 'main').replace(/^refs\/heads\//, '');
    const branch = repo.refs.get(name);
    if (branch) return repo.commits.get(branch) ?? null;
    if (!/^[0-9a-f]{7,40}$/i.test(name)) return null;
    const lc = name.toLowerCase();
    for (const c of repo.commits.values()) if (c.sha.startsWith(lc)) return c;
    return null;
  };
  /** First-parent history, newest first. */
  const historyOf = (repo: FakeRepo, from: FakeCommit | null): FakeCommit[] => {
    const out: FakeCommit[] = [];
    for (let c = from; c && out.length < 500; c = c.parents[0] ? (repo.commits.get(c.parents[0]) ?? null) : null) out.push(c);
    return out;
  };
  const isAncestor = (repo: FakeRepo, ancestor: string, of: string) => historyOf(repo, repo.commits.get(of) ?? null).some((c) => c.sha === ancestor);
  const startRuns = (repo: FakeRepo, sha: string, at: number) => {
    if (runs.some((r) => r.repo === repo.name && r.sha === sha)) return;
    for (const c of repo.checks) runs.push({ id: nextRun++, repo: repo.name, sha, name: c.name, ms: c.ms, start: at + 15 * SEC, done: at + 15 * SEC + c.ms });
  };
  const runsOf = (repo: FakeRepo, sha: string | null) => runs.filter((r) => r.repo === repo.name && r.sha === sha);
  const runState = (r: FakeRun, now = Date.now()) =>
    now >= r.done ? { status: 'completed', conclusion: 'success' } : { status: now >= r.start ? 'in_progress' : 'queued', conclusion: null };
  const repoOf = (name: string) => {
    const repo = repos.get(name.toLowerCase());
    if (!repo) throw new Error(`The fake GitHub has no repository ${name}`);
    return repo;
  };
  const headOf = (repo: FakeRepo, p: FakePull) => repo.refs.get(p.head) ?? null;

  // ---------------------------------------------------------------- REST API (the parts Opsvorn uses)

  const commitJson = (repo: FakeRepo, c: FakeCommit) => ({
    sha: c.sha,
    html_url: `${web}/${repo.name}/commit/${c.sha}`,
    commit: {
      message: c.message,
      author: { name: c.author, email: `${c.author.split(' ')[0]!.toLowerCase().replace(/\W/g, '')}@acme.example`, date: iso(c.at) },
      committer: { name: c.author, date: iso(c.at) },
      tree: { sha: c.tree },
    },
    parents: c.parents.map((sha) => ({ sha })),
    files: c.touched.map((filename) => ({ filename })),
  });
  const pullJson = (repo: FakeRepo, p: FakePull) => {
    const merged = p.mergedAt !== null;
    return {
      number: p.number,
      html_url: `${web}/${repo.name}/pull/${p.number}`,
      state: merged ? 'closed' : 'open',
      draft: !merged,
      merged,
      merged_at: merged ? iso(p.mergedAt!) : null,
      closed_at: merged ? iso(p.mergedAt!) : null,
      merge_commit_sha: p.mergeSha,
      title: p.title,
      body: p.body,
      user: { login: p.author },
      labels: p.labels.map((name) => ({ name })),
      created_at: iso(p.openedAt),
      head: { ref: p.head, sha: headOf(repo, p) },
      base: { ref: p.base, sha: p.baseSha },
    };
  };

  function api(method: string, parts: string[], qs: URLSearchParams, body: Json): Reply {
    if (parts.length === 1 && parts[0] === 'user' && method === 'GET') return ok({ login: BOT, id: 4_100_100, type: 'Bot' });
    if (parts[0] !== 'repos' || parts.length < 3) return notFound();
    const repo = repos.get(`${parts[1]}/${parts[2]}`.toLowerCase());
    if (!repo) return notFound();
    const rest = parts.slice(3);
    const [r0, r1, r2] = rest;
    if (method === 'GET' && !rest.length) {
      return ok({ full_name: repo.name, description: repo.description, private: true, default_branch: 'main', html_url: `${web}/${repo.name}` });
    }
    if (r0 === 'commits' && method === 'GET') {
      if (rest.length === 1) {
        const from = resolve(repo, qs.get('sha'));
        if (!from) return fail(404, `No commit found for SHA: ${qs.get('sha')}`);
        const path = qs.get('path');
        const since = qs.get('since') ? Date.parse(qs.get('since')!) : -Infinity;
        const limit = Math.min(100, Math.max(1, Number(qs.get('per_page')) || 30));
        const list = historyOf(repo, from).filter((c) => c.at >= since && (!path || c.touched.some((t) => t === path || t.startsWith(`${path}/`))));
        return ok(list.slice(0, limit).map((c) => commitJson(repo, c)));
      }
      const c = resolve(repo, r1);
      if (rest.length === 2) return c ? ok(commitJson(repo, c)) : fail(422, `No commit found for SHA: ${r1}`);
      if (rest.length === 3 && r2 === 'check-runs') {
        const list = c ? runsOf(repo, c.sha) : [];
        return ok({
          total_count: list.length,
          check_runs: list.map((r) => ({
            id: r.id,
            name: r.name,
            head_sha: r.sha,
            ...runState(r),
            started_at: Date.now() >= r.start ? iso(r.start) : null,
            completed_at: Date.now() >= r.done ? iso(r.done) : null,
            html_url: `${web}/${repo.name}/runs/${r.id}`,
            details_url: `${web}/${repo.name}/runs/${r.id}`,
          })),
        });
      }
      if (rest.length === 3 && r2 === 'status') return ok({ state: 'pending', statuses: [], total_count: 0, sha: c?.sha ?? r1 });
      return notFound();
    }
    if (r0 === 'git') {
      if (r1 === 'trees' && rest.length === 3 && method === 'GET') {
        const sha = trees.has(r2!) ? r2! : resolve(repo, r2)?.tree;
        const tree = sha ? trees.get(sha) : undefined;
        if (!sha || !tree) return notFound();
        return ok({ sha, truncated: false, tree: [...tree].map(([path, blob]) => ({ path, mode: '100644', type: 'blob', sha: blob, size: blobs.get(blob)?.length ?? 0 })) });
      }
      if (r1 === 'trees' && rest.length === 2 && method === 'POST') {
        const entries = new Map(body.base_tree ? (trees.get(String(body.base_tree)) ?? []) : []);
        if (body.base_tree && !trees.has(String(body.base_tree))) return fail(422, 'Invalid base_tree');
        for (const e of Array.isArray(body.tree) ? (body.tree as Json[]) : []) {
          const path = String(e.path ?? '');
          if (!path) return fail(422, 'Invalid tree entry');
          if (typeof e.content === 'string') entries.set(path, putBlob(e.content));
          else if (e.sha === null) entries.delete(path);
          else if (typeof e.sha === 'string' && blobs.has(e.sha)) entries.set(path, e.sha);
          else return fail(422, `Invalid sha for ${path}`);
        }
        const sha = putTree(entries);
        return ok({ sha, url: `${web}/${repo.name}/tree/${sha}` }, 201);
      }
      if (r1 === 'blobs' && rest.length === 3 && method === 'GET') {
        const content = blobs.get(r2!);
        return content === undefined ? notFound() : ok({ sha: r2, encoding: 'base64', content: Buffer.from(content).toString('base64'), size: content.length });
      }
      if (r1 === 'blobs' && rest.length === 2 && method === 'POST') {
        const raw = String(body.content ?? '');
        return ok({ sha: putBlob(body.encoding === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw) }, 201);
      }
      if (r1 === 'commits' && rest.length === 3 && method === 'GET') {
        const c = repo.commits.get(r2!);
        return c ? ok({ sha: c.sha, message: c.message, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }) : notFound();
      }
      if (r1 === 'commits' && rest.length === 2 && method === 'POST') {
        const tree = String(body.tree ?? '');
        const parents = Array.isArray(body.parents) ? (body.parents as unknown[]).map(String) : [];
        if (!trees.has(tree) || parents.some((p) => !repo.commits.has(p))) return fail(422, 'Invalid tree or parent');
        const c = addCommit(repo, { tree, parents, message: String(body.message ?? ''), author: BOT, at: Date.now() });
        return ok({ sha: c.sha, html_url: `${web}/${repo.name}/commit/${c.sha}`, tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) }, 201);
      }
      if (r1 === 'refs' && rest.length === 2 && method === 'POST') {
        const name = String(body.ref ?? '').replace(/^refs\/heads\//, '');
        const sha = String(body.sha ?? '');
        if (!name || !repo.commits.has(sha)) return fail(422, 'Invalid ref or sha');
        if (repo.refs.has(name)) return fail(422, 'Reference already exists');
        repo.refs.set(name, sha);
        return ok({ ref: `refs/heads/${name}`, object: { type: 'commit', sha } }, 201);
      }
      if (r1 === 'refs' && r2 === 'heads' && rest.length > 3) {
        const name = rest.slice(3).join('/');
        const current = repo.refs.get(name);
        if (!current) return notFound();
        if (method === 'GET') return ok({ ref: `refs/heads/${name}`, object: { type: 'commit', sha: current } });
        if (method !== 'PATCH') return notFound();
        const sha = String(body.sha ?? '');
        if (!repo.commits.has(sha)) return fail(422, 'Object does not exist');
        if (!body.force && !isAncestor(repo, current, sha)) return fail(422, 'Update is not a fast forward');
        repo.refs.set(name, sha);
        const open = [...repo.pulls.values()].find((p) => p.head === name && p.mergedAt === null);
        if (open) startRuns(repo, sha, Date.now());
        return ok({ ref: `refs/heads/${name}`, object: { type: 'commit', sha } });
      }
      return notFound();
    }
    if (r0 === 'contents' && rest.length > 1 && method === 'GET') {
      const path = rest.slice(1).join('/');
      const c = resolve(repo, qs.get('ref'));
      const content = c ? fileAt(c.tree, path) : null;
      if (!c || content === null) return notFound();
      const sha = trees.get(c.tree)!.get(path)!;
      return ok({
        type: 'file',
        name: path.split('/').pop(),
        path,
        sha,
        size: Buffer.byteLength(content),
        encoding: 'base64',
        content: Buffer.from(content).toString('base64'),
        html_url: `${web}/${repo.name}/blob/${c.sha}/${path}`,
      });
    }
    if (r0 === 'pulls') {
      if (rest.length === 1 && method === 'GET') return ok([...repo.pulls.values()].reverse().map((p) => pullJson(repo, p)));
      if (rest.length === 1 && method === 'POST') {
        const head = String(body.head ?? '');
        const base = String(body.base ?? '');
        const headSha = repo.refs.get(head);
        const baseSha = repo.refs.get(base);
        if (!headSha || !baseSha) return fail(422, 'Validation Failed: head or base does not exist');
        if ([...repo.pulls.values()].some((p) => p.head === head && p.mergedAt === null)) return fail(422, `A pull request already exists for ${head}`);
        const p: FakePull = {
          number: repo.nextPull++,
          title: String(body.title ?? head),
          body: String(body.body ?? ''),
          head,
          base,
          baseSha,
          author: BOT,
          openedAt: Date.now(),
          labels: [],
          mergedAt: null,
          mergedBy: null,
          mergeSha: null,
        };
        repo.pulls.set(p.number, p);
        startRuns(repo, headSha, p.openedAt);
        return ok(pullJson(repo, p), 201);
      }
      const p = repo.pulls.get(Number(r1));
      if (rest.length === 2 && method === 'GET') return p ? ok(pullJson(repo, p)) : notFound();
      return notFound();
    }
    if (r0 === 'issues' && r2 === 'labels' && rest.length === 3 && method === 'POST') {
      const p = repo.pulls.get(Number(r1));
      if (!p) return notFound();
      for (const l of Array.isArray(body.labels) ? (body.labels as unknown[]).map(String) : []) if (!p.labels.includes(l)) p.labels.push(l);
      return ok(p.labels.map((name) => ({ name })));
    }
    return notFound();
  }

  // ---------------------------------------------------------------- web pages

  const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const sha7 = (sha: string | null) => (sha ? sha.slice(0, 7) : '');
  const ago = (ms: number) => {
    const d = Date.now() - ms;
    const unit = (n: number, u: string) => `${n} ${u}${n === 1 ? '' : 's'}`;
    if (d < 0) return 'in a moment';
    if (d < MINUTE) return 'just now';
    if (d < HOUR) return `${unit(Math.floor(d / MINUTE), 'minute')} ago`;
    if (d < 2 * DAY) return `${unit(Math.floor(d / HOUR), 'hour')} ago`;
    return `${unit(Math.floor(d / DAY), 'day')} ago`;
  };
  const when = (ms: number) => `<span title="${iso(ms)}">${ago(ms)}</span>`;
  const subject = (message: string) => message.split('\n')[0]!;
  const blobUrl = (repo: FakeRepo, ref: string, path: string) => `/${repo.name}/blob/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`;
  const badge = (p: FakePull) => (p.mergedAt !== null ? '<span class="badge merged">Merged</span>' : '<span class="badge draft">Draft</span>');
  const diffHtml = (diff: string) =>
    `<pre class="diff">${diff
      .replace(/\n$/, '')
      .split('\n')
      .map((l) => {
        const cls = /^(\+\+\+|---) /.test(l) ? 'meta' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : '';
        return `<span class="${cls}">${esc(l) || ' '}</span>`;
      })
      .join('')}</pre>`;
  const filesDiff = (repo: FakeRepo, fromTree: string | null, toTree: string) =>
    changed(fromTree, toTree)
      .map((path) => {
        const after = fileAt(toTree, path);
        return `<div class="box"><div class="head">${esc(path)}${after === null ? ' (deleted)' : ''}</div>${diffHtml(unifiedDiff(path, fileAt(fromTree, path), after))}</div>`;
      })
      .join('');
  const layout = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(title)} · Acme GitHub</title><style>${CSS}</style></head><body><header><a href="/">Acme GitHub</a>` +
    `<span>a fake GitHub served by the Opsvorn autofix demo</span></header><main>${body}</main></body></html>`;
  const crumbs = (repo: FakeRepo, extra = '') => {
    const [owner, name] = repo.name.split('/');
    return `<p class="crumbs"><a href="/">${esc(owner!)}</a> / <a href="/${repo.name}">${esc(name!)}</a>${extra}</p>`;
  };

  function repoPage(repo: FakeRepo): string {
    const head = resolve(repo, 'main');
    const pulls = [...repo.pulls.values()].reverse();
    const files = head ? [...(trees.get(head.tree)?.keys() ?? [])] : [];
    return layout(
      repo.name,
      `${crumbs(repo)}<p class="muted">${esc(repo.description)}</p>` +
        `<div class="box"><div class="head">Pull requests</div><table>${
          pulls
            .map(
              (p) =>
                `<tr><td>${badge(p)}</td><td><a href="/${repo.name}/pull/${p.number}">${esc(p.title)}</a> <span class="muted">#${p.number}</span></td>` +
                `<td class="muted">${esc(p.author)} opened ${when(p.openedAt)}</td></tr>`,
            )
            .join('') || '<tr><td class="muted">No pull requests yet.</td></tr>'
        }</table></div>` +
        `<div class="box"><div class="head">Commits on main</div><table>${historyOf(repo, head)
          .slice(0, 20)
          .map(
            (c) =>
              `<tr><td><a href="/${repo.name}/commit/${c.sha}"><code>${sha7(c.sha)}</code></a></td><td>${esc(subject(c.message))}</td>` +
              `<td class="muted">${esc(c.author)}, ${when(c.at)}</td></tr>`,
          )
          .join('')}</table></div>` +
        `<div class="box"><div class="head">Files</div><table>${files
          .map((p) => `<tr><td><a href="${blobUrl(repo, 'main', p)}">${esc(p)}</a></td></tr>`)
          .join('')}</table></div>`,
    );
  }

  function pullPage(repo: FakeRepo, p: FakePull): string {
    const headSha = headOf(repo, p);
    const head = headSha ? (repo.commits.get(headSha) ?? null) : null;
    const base = repo.commits.get(p.baseSha) ?? null;
    const checks = runsOf(repo, headSha);
    const state =
      p.mergedAt !== null
        ? `${esc(p.mergedBy ?? 'Someone')} merged it ${when(p.mergedAt)} as <a href="/${repo.name}/commit/${p.mergeSha}"><code>${sha7(p.mergeSha)}</code></a>`
        : `${esc(p.author)} wants to merge into <code>${esc(p.base)}</code> from <code>${esc(p.head)}</code>`;
    const checkRows = checks
      .map((r) => {
        const s = runState(r);
        const label = s.status === 'completed' ? '<span class="ok">✓ passed</span>' : s.status === 'in_progress' ? '<span class="run">● running</span>' : '<span class="muted">○ queued</span>';
        return `<tr><td>${label}</td><td><a href="/${repo.name}/runs/${r.id}">${esc(r.name)}</a></td><td class="muted">${s.status === 'completed' ? `${Math.round(r.ms / SEC)} s` : ''}</td></tr>`;
      })
      .join('');
    return layout(
      `${p.title} #${p.number}`,
      `${crumbs(repo, ` / <a href="/${repo.name}/pull/${p.number}">pull/${p.number}</a>`)}` +
        `<h1>${esc(p.title)} <span class="num">#${p.number}</span></h1>` +
        `<p>${badge(p)} ${state} · opened ${when(p.openedAt)}${p.labels.map((l) => ` <span class="label">${esc(l)}</span>`).join('')}</p>` +
        `<div class="box"><div class="head">Checks on <code>${sha7(headSha)}</code></div><table>${checkRows || '<tr><td class="muted">No checks.</td></tr>'}</table></div>` +
        `<div class="box"><div class="head">Description</div><pre class="body">${esc(p.body)}</pre></div>` +
        `<h2>Files changed</h2>${head ? filesDiff(repo, base?.tree ?? null, head.tree) : '<p class="muted">The branch is gone.</p>'}`,
    );
  }

  function commitPage(repo: FakeRepo, c: FakeCommit): string {
    const parent = c.parents[0] ? (repo.commits.get(c.parents[0]) ?? null) : null;
    const [title, ...body] = c.message.split('\n');
    const diff = parent && parent.tree !== c.tree ? filesDiff(repo, parent.tree, c.tree) : '';
    return layout(
      title!,
      `${crumbs(repo, ` / commit <code>${sha7(c.sha)}</code>`)}<h1>${esc(title!)}</h1>` +
        `${body.join('\n').trim() ? `<div class="box"><pre class="body">${esc(body.join('\n').trim())}</pre></div>` : ''}` +
        `<p class="muted">${esc(c.author)} committed ${when(c.at)} · <code>${c.sha}</code>${parent ? ` · parent <a href="/${repo.name}/commit/${parent.sha}"><code>${sha7(parent.sha)}</code></a>` : ''}</p>` +
        `<div class="box"><div class="head">${c.touched.length} changed file${c.touched.length === 1 ? '' : 's'}</div><table>${c.touched
          .map((p) => `<tr><td>${fileAt(c.tree, p) === null ? esc(p) : `<a href="${blobUrl(repo, c.sha, p)}">${esc(p)}</a>`}</td></tr>`)
          .join('')}</table></div>${diff}`,
    );
  }

  function blobPage(repo: FakeRepo, ref: string, path: string): string | null {
    const c = resolve(repo, ref);
    const content = c ? fileAt(c.tree, path) : null;
    if (content === null) return null;
    const lines = content.replace(/\n$/, '').split('\n');
    return layout(
      path,
      `${crumbs(repo, ` / ${esc(path)}`)}<p class="muted">at <code>${esc(ref)}</code></p>` +
        `<div class="box"><div class="head">${esc(path)} · ${lines.length} lines</div><table class="code">${lines
          .map((l, i) => `<tr id="L${i + 1}"><td class="n"><a href="#L${i + 1}">${i + 1}</a></td><td>${esc(l) || ' '}</td></tr>`)
          .join('')}</table></div>`,
    );
  }

  function runPage(repo: FakeRepo, r: FakeRun): string {
    const s = runState(r);
    const pull = [...repo.pulls.values()].find((p) => headOf(repo, p) === r.sha || p.mergeSha === r.sha);
    const log = [
      `Run ${r.name} on ${sha7(r.sha)}`,
      ...(Date.now() >= r.start ? [`${iso(r.start)} started`] : ['waiting for a runner']),
      ...(s.status === 'completed' ? [`${iso(r.done)} finished: success`] : []),
    ];
    return layout(
      r.name,
      `${crumbs(repo, ` / checks / ${esc(r.name)}`)}<h1>${esc(r.name)}</h1>` +
        `<p>${s.status === 'completed' ? '<span class="ok">✓ passed</span>' : s.status === 'in_progress' ? '<span class="run">● running</span>' : '<span class="muted">○ queued</span>'}` +
        ` on <a href="/${repo.name}/commit/${r.sha}"><code>${sha7(r.sha)}</code></a>${pull ? ` for <a href="/${repo.name}/pull/${pull.number}">#${pull.number}</a>` : ''}</p>` +
        `<div class="box"><pre class="body">${esc(log.join('\n'))}</pre></div>`,
    );
  }

  function page(parts: string[]): { status: number; html: string } {
    const missing = { status: 404, html: layout('Not found', '<h1>Not found</h1><p><a href="/">All repositories</a></p>') };
    if (!parts.length) {
      return {
        status: 200,
        html: layout(
          'acme',
          `<h1>acme</h1><div class="box"><table>${[...repos.values()]
            .map((r) => `<tr><td><a href="/${r.name}">${esc(r.name)}</a></td><td class="muted">${esc(r.description)}</td></tr>`)
            .join('')}</table></div>`,
        ),
      };
    }
    const repo = parts.length >= 2 ? repos.get(`${parts[0]}/${parts[1]}`.toLowerCase()) : undefined;
    if (!repo) return missing;
    const [kind, id] = parts.slice(2);
    if (!kind) return { status: 200, html: repoPage(repo) };
    if (kind === 'pull' && id) {
      const p = repo.pulls.get(Number(id));
      return p ? { status: 200, html: pullPage(repo, p) } : missing;
    }
    if (kind === 'commit' && id) {
      const c = resolve(repo, id);
      return c ? { status: 200, html: commitPage(repo, c) } : missing;
    }
    if (kind === 'blob' && id && parts.length > 4) {
      const html = blobPage(repo, id, parts.slice(4).join('/'));
      return html ? { status: 200, html } : missing;
    }
    if (kind === 'runs' && id) {
      const r = runs.find((x) => x.repo === repo.name && x.id === Number(id));
      return r ? { status: 200, html: runPage(repo, r) } : missing;
    }
    return missing;
  }

  // ---------------------------------------------------------------- server

  const readJson = (req: http.IncomingMessage) =>
    new Promise<Json>((resolveBody, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 5_000_000) reject(new Error('Body too large'));
        else chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolveBody(text ? (JSON.parse(text) as Json) : {});
        } catch {
          reject(new Error('Problems parsing JSON'));
        }
      });
      req.on('error', reject);
    });

  const server = http.createServer((req, res) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    void (async () => {
      const url = new URL(req.url ?? '/', web);
      let parts: string[];
      try {
        parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      } catch {
        req.resume();
        return json(400, { message: 'Bad path' });
      }
      if (parts[0] !== 'api') {
        req.resume();
        const out = page(parts);
        res.writeHead(out.status, { 'content-type': 'text/html; charset=utf-8' }).end(out.html);
        return;
      }
      if (req.headers.authorization !== `Bearer ${DEMO_SCM_TOKEN}`) {
        req.resume();
        return json(401, { message: 'Bad credentials' });
      }
      const method = req.method ?? 'GET';
      let body: Json = {};
      if (method === 'POST' || method === 'PATCH' || method === 'PUT') body = await readJson(req);
      else req.resume();
      const out = api(method, parts.slice(1), url.searchParams, body);
      json(out.status, out.body);
    })().catch((err: unknown) => {
      if (!res.headersSent) json(400, { message: errorMessage(err) });
      else res.end();
    });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => done());
  });
  web = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: web,
    apiUrl: `${web}/api`,
    addRepo(name, seed) {
      const repo: FakeRepo = { name, description: seed.description, refs: new Map(), commits: new Map(), pulls: new Map(), nextPull: seed.firstPull, checks: seed.checks };
      repos.set(name.toLowerCase(), repo);
      const tree = putTree(new Map(Object.entries(seed.files).map(([path, content]) => [path, putBlob(content)])));
      const paths = Object.keys(seed.files);
      let parent: string | null = null;
      for (const h of seed.history) {
        const touched = (h.touched ?? paths).filter((p) => paths.includes(p));
        parent = addCommit(repo, { tree, parents: parent ? [parent] : [], message: h.message, author: h.author, at: h.at, touched }).sha;
      }
      if (!parent) parent = addCommit(repo, { tree, parents: [], message: 'Initial commit', author: 'Acme', at: Date.now() - 30 * DAY, touched: paths }).sha;
      repo.refs.set('main', parent);
    },
    shiftPull(name, number, openedAt) {
      const repo = repoOf(name);
      const p = repo.pulls.get(number);
      if (!p) return;
      const delta = openedAt - p.openedAt;
      p.openedAt = openedAt;
      const headSha = headOf(repo, p);
      const head = headSha ? repo.commits.get(headSha) : undefined;
      if (head) head.at += delta;
      for (const r of runsOf(repo, headSha)) {
        r.start += delta;
        r.done += delta;
      }
    },
    finishCheck(name, number, check, doneAt) {
      const repo = repoOf(name);
      const p = repo.pulls.get(number);
      for (const r of p ? runsOf(repo, headOf(repo, p)) : []) {
        if (r.name !== check) continue;
        r.done = doneAt;
        r.start = Math.min(r.start, doneAt - SEC);
        r.ms = r.done - r.start;
      }
    },
    merge(name, number, at, by) {
      const repo = repoOf(name);
      const p = repo.pulls.get(number);
      const headSha = p ? headOf(repo, p) : null;
      const head = headSha ? repo.commits.get(headSha) : undefined;
      const base = p ? repo.refs.get(p.base) : undefined;
      if (!p || !head || !base || p.mergedAt !== null) return null;
      const c = addCommit(repo, { tree: head.tree, parents: [base], message: `${p.title} (#${p.number})\n\n${subject(head.message)}`, author: by, at });
      repo.refs.set(p.base, c.sha);
      Object.assign(p, { mergedAt: at, mergedBy: by, mergeSha: c.sha });
      return c.sha;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

const CSS = `
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#1f2328;background:#fff}
header{background:#24292f;padding:12px 24px;display:flex;gap:16px;align-items:baseline}
header a{color:#fff;font-weight:600;text-decoration:none}header span{color:#9198a1;font-size:12px}
main{max-width:1100px;margin:0 auto;padding:8px 24px 48px}
a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}
h1{font-size:24px;font-weight:400;margin:8px 0}h1 .num{color:#59636e}h2{font-size:16px;margin:24px 0 8px}
.crumbs{font-size:18px;margin:12px 0 4px}.muted{color:#59636e}
.box{border:1px solid #d1d9e0;border-radius:6px;margin:12px 0;overflow:hidden}
.box>.head{background:#f6f8fa;border-bottom:1px solid #d1d9e0;padding:8px 12px;font-weight:600}
table{border-collapse:collapse;width:100%}td{padding:6px 12px;border-top:1px solid #d1d9e0;vertical-align:top}tr:first-child td{border-top:0}
.badge{display:inline-block;padding:2px 10px;border-radius:2em;color:#fff;font-size:12px;font-weight:600}
.draft{background:#59636e}.merged{background:#8250df}
.label{display:inline-block;padding:0 8px;border-radius:2em;background:#ddf4ff;color:#0969da;font-size:12px}
.ok{color:#1a7f37}.run{color:#9a6700}
pre{margin:0;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-x:auto}
pre.body{white-space:pre-wrap;padding:12px}
.diff span{display:block;padding:0 12px;white-space:pre}.diff .add{background:#dafbe1}.diff .del{background:#ffebe9}
.diff .hunk{background:#ddf4ff;color:#59636e}.diff .meta{color:#59636e}
.code td{border:0;padding:0 12px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre}
.code td.n{width:1%;color:#59636e;text-align:right;user-select:none}.code td.n a{color:inherit}
.code tr:target td{background:#fff8c5}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:#f6f8fa;padding:2px 4px;border-radius:4px}
`;

// ------------------------------------------------------------------ the repositories

const CHECKOUT_FILES: Record<string, string> = {
  'README.md': `# checkout-api

Carts, quotes and order placement for the Acme shop.

    pnpm install
    pnpm test
    REDIS_URL=redis://localhost:6379 pnpm start

Production runs \`node --enable-source-maps dist/server.js\` as the \`checkout\` deployment in the \`shop\` namespace.
`,
  'package.json': `{
  "name": "@acme/checkout-api",
  "version": "2.14.1",
  "private": true,
  "scripts": {
    "build": "tsc -p .",
    "start": "node --enable-source-maps dist/server.js",
    "test": "vitest run",
    "lint": "eslint src test"
  },
  "dependencies": {
    "fastify": "^4.28.1",
    "ioredis": "^5.4.1"
  },
  "devDependencies": {
    "eslint": "^9.14.0",
    "typescript": "^5.6.3",
    "vitest": "^2.1.4"
  }
}
`,
  'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "commonjs",
    "strict": true,
    "esModuleInterop": true,
    "sourceMap": true,
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src"]
}
`,
  'src/server.ts': `import Fastify from 'fastify';
import Redis from 'ioredis';
import { checkoutRoutes } from './routes/checkout';

const app = Fastify({ logger: true });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

app.get('/health', async () => ({ status: 'ok' }));
checkoutRoutes(app, redis);

app.listen({ port: Number(process.env.PORT ?? 8080), host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
`,
  'src/lib/money.ts': `export const roundCents = (cents: number): number => Math.round(cents);

export function formatMoney(cents: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}
`,
  'src/cart/types.ts': `export interface Promotion {
  code: string;
  /** Discount in cents. */
  amount: number;
  expiresAt: string | null;
}

export interface CartItem {
  sku: string;
  name: string;
  quantity: number;
  /** Price of one item in cents. */
  unitPrice: number;
}

export interface Cart {
  id: string;
  customerId: string;
  currency: string;
  items: CartItem[];
  /** NO_PROMOTION when the customer has not entered a code. */
  promotion: Promotion;
  updatedAt: string;
}
`,
  'src/cart/store.ts': `import type { Redis } from 'ioredis';
import type { Cart, Promotion } from './types';

export const NO_PROMOTION: Promotion = { code: '', amount: 0, expiresAt: null };

const WEEK_SECONDS = 7 * 24 * 3600;
const key = (id: string) => \`cart:\${id}\`;

/** The cart as the customer left it, without an expired promotion (#509). */
export async function loadCart(redis: Redis, id: string, now = new Date()): Promise<Cart | null> {
  const raw = await redis.get(key(id));
  if (!raw) return null;
  const cart = JSON.parse(raw) as Cart;
  if (!cart.promotion) return { ...cart, promotion: NO_PROMOTION };
  if (cart.promotion.expiresAt && Date.parse(cart.promotion.expiresAt) <= now.getTime()) {
    console.info(\`promotions: code \${cart.promotion.code} expired, removed from cart \${cart.id}\`);
    const { promotion: _expired, ...rest } = cart;
    await redis.set(key(id), JSON.stringify(rest), 'KEEPTTL');
    return rest as Cart;
  }
  return cart;
}

export async function saveCart(redis: Redis, cart: Cart): Promise<void> {
  await redis.set(key(cart.id), JSON.stringify({ ...cart, updatedAt: new Date().toISOString() }), 'EX', WEEK_SECONDS);
}
`,
  'src/cart/totals.ts': `import { roundCents } from '../lib/money';
import type { Cart } from './types';

/** Sales tax of the Austin warehouse; 2.15 takes the rate from the shipping address. */
export const TAX_RATE = 0.0825;

export interface Totals {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

/** Subtotal, promotion, tax and total of a cart in cents. The promotion applies before tax (#497). */
export function cartTotals(cart: Cart): Totals {
  const subtotal = cart.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const discount = cart.promotion.code ? Math.min(subtotal, cart.promotion.amount) : 0;
  const tax = roundCents((subtotal - discount) * TAX_RATE);
  return { subtotal, discount, tax, total: subtotal - discount + tax };
}
`,
  'src/checkout/quote.ts': `import type { Redis } from 'ioredis';
import { loadCart } from '../cart/store';
import { cartTotals, type Totals } from '../cart/totals';
import { formatMoney } from '../lib/money';

export interface Quote extends Totals {
  cartId: string;
  currency: string;
  display: Record<keyof Totals, string>;
}

/** What the customer pays, shown on the payment step and sent with the payment intent (#463). */
export async function quoteOrder(redis: Redis, cartId: string): Promise<Quote | null> {
  const cart = await loadCart(redis, cartId);
  if (!cart) return null;
  const totals = cartTotals(cart);
  const show = (cents: number) => formatMoney(cents, cart.currency);
  return {
    cartId,
    currency: cart.currency,
    ...totals,
    display: { subtotal: show(totals.subtotal), discount: show(totals.discount), tax: show(totals.tax), total: show(totals.total) },
  };
}
`,
  'src/routes/checkout.ts': `import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { quoteOrder } from '../checkout/quote';

export function checkoutRoutes(app: FastifyInstance, redis: Redis): void {
  app.post<{ Params: { cartId: string } }>('/carts/:cartId/quote', async (req, reply) => {
    const quote = await quoteOrder(redis, req.params.cartId);
    if (!quote) return reply.code(404).send({ error: 'cart not found' });
    return quote;
  });
}
`,
  'test/totals.test.ts': `import { describe, expect, it } from 'vitest';
import { NO_PROMOTION } from '../src/cart/store';
import { cartTotals } from '../src/cart/totals';
import type { Cart } from '../src/cart/types';

const cart: Cart = {
  id: 'c_test',
  customerId: 'u_test',
  currency: 'USD',
  items: [{ sku: 'TEE-BLK-M', name: 'T-shirt', quantity: 2, unitPrice: 1800 }],
  promotion: NO_PROMOTION,
  updatedAt: '2026-11-01T00:00:00Z',
};

describe('cartTotals', () => {
  it('adds tax to the subtotal', () => {
    expect(cartTotals(cart)).toEqual({ subtotal: 3600, discount: 0, tax: 297, total: 3897 });
  });

  it('applies the promotion before tax', () => {
    const totals = cartTotals({ ...cart, promotion: { code: 'SPRING25', amount: 500, expiresAt: null } });
    expect(totals).toEqual({ subtotal: 3600, discount: 500, tax: 256, total: 3356 });
  });
});
`,
};

const MIGRATIONS = 'checkout/src/main/resources/db/migration';

const BACKEND_FILES: Record<string, string> = {
  'README.md': `# shop-backend

The shop's Java services. \`checkout/\` owns orders, carts and the daily sales report.

Schema changes are Flyway migrations in \`${MIGRATIONS}\`; they run when the service starts.
`,
  'pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.acme</groupId>
  <artifactId>shop-backend</artifactId>
  <version>2.15.0</version>
  <packaging>pom</packaging>
  <modules>
    <module>checkout</module>
  </modules>
  <properties>
    <java.version>21</java.version>
    <spring-boot.version>3.3.5</spring-boot.version>
    <flyway.version>10.20.1</flyway.version>
  </properties>
</project>
`,
  'checkout/pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>shop-backend</artifactId>
    <version>2.15.0</version>
  </parent>
  <artifactId>checkout</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-jdbc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.flywaydb</groupId>
      <artifactId>flyway-database-postgresql</artifactId>
    </dependency>
    <dependency>
      <groupId>org.postgresql</groupId>
      <artifactId>postgresql</artifactId>
    </dependency>
  </dependencies>
</project>
`,
  'checkout/src/main/java/com/acme/checkout/OrderRepository.java': `package com.acme.checkout;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderRepository {
  private final JdbcClient jdbc;

  public OrderRepository(JdbcClient jdbc) {
    this.jdbc = jdbc;
  }

  public record DailySales(Instant day, long orders, long totalCents) {}

  /** The finance dashboard's daily sales report: paid orders per day since {@code from}. */
  public List<DailySales> dailySales(Instant from) {
    return jdbc.sql("""
        SELECT date_trunc(:unit, created_at) AS day, count(*), sum(total_cents)
        FROM orders
        WHERE status = :status AND created_at >= :from
        GROUP BY 1 ORDER BY 1
        """)
      .param("unit", "day")
      .param("status", "paid")
      .param("from", Timestamp.from(from))
      .query((rs, i) -> new DailySales(rs.getTimestamp(1).toInstant(), rs.getLong(2), rs.getLong(3)))
      .list();
  }

  public void markFulfilling(String id) {
    jdbc.sql("UPDATE orders SET status = :status, updated_at = now() WHERE id = :id::uuid").param("status", "fulfilling").param("id", id).update();
  }
}
`,
  'checkout/src/main/resources/application.yml': `spring:
  datasource:
    url: jdbc:postgresql://shop-primary.internal:5432/shop
    username: checkout
    password: \${CHECKOUT_DB_PASSWORD}
  flyway:
    locations: classpath:db/migration
`,
  [`${MIGRATIONS}/V39__orders_customer_created_idx.sql`]: `-- The order history page lists a customer's orders, newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_created_idx ON orders (customer_id, created_at DESC);
`,
  [`${MIGRATIONS}/V40__coupon_engine_v2.sql`]: `-- Coupon engine v2: one row per redemption, so a code can have a usage cap.
CREATE TABLE coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL,
  order_id uuid NOT NULL REFERENCES orders (id),
  redeemed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coupon_redemptions_code_idx ON coupon_redemptions (code);
`,
  [`${MIGRATIONS}/V41__products_discount_pct.sql`]: `ALTER TABLE products ADD COLUMN discount_pct numeric(5, 2) NOT NULL DEFAULT 0;
`,
  [`${MIGRATIONS}/V42__drop_orders_created_at_idx.sql`]: `-- orders_customer_created_idx (V39) serves the order history page, and every insert into orders
-- pays for this index: drop it.
DROP INDEX CONCURRENTLY IF EXISTS orders_created_at_idx;
`,
};

// ------------------------------------------------------------------ the sessions

type People = Record<'ada' | 'grace' | 'alan' | 'katherine', AuthUser>;

async function authUsers(ctx: Ctx, people: DemoKit['story']['people']): Promise<People> {
  const rows = await ctx.db
    .select({ id: users.id, email: users.email, name: users.name, role: users.role, timezone: users.timezone })
    .from(users)
    .where(inArray(users.id, Object.values(people).map((p) => p.id)));
  const byId = new Map(rows.map((u) => [u.id, { ...u, role: u.role as AuthUser['role'], via: 'session' as const }]));
  const get = (key: keyof People) => {
    const u = byId.get(people[key].id);
    if (!u) throw new Error(`The demo user ${key} is missing`);
    return u;
  };
  return { ada: get('ada'), grace: get('grace'), alan: get('alan'), katherine: get('katherine') };
}

/**
 * Runs `fn` for a session and moves the steps it logged to `when`, keeping their spacing.
 * Returns what `fn` returned and the (moved) time it finished.
 */
async function backdated<T>(ctx: Ctx, when: number, fn: () => Promise<T>, sessionOf: (out: T) => string): Promise<[T, number]> {
  const [last] = await ctx.db.select({ id: autofixSteps.id }).from(autofixSteps).orderBy(desc(autofixSteps.id)).limit(1);
  const t0 = Date.now();
  const out = await fn();
  const end = when + (Date.now() - t0);
  const steps = await ctx.db
    .select({ id: autofixSteps.id, at: autofixSteps.at })
    .from(autofixSteps)
    .where(and(eq(autofixSteps.sessionId, sessionOf(out)), gt(autofixSteps.id, last?.id ?? 0)));
  for (const s of steps) await ctx.db.update(autofixSteps).set({ at: new Date(when + Math.max(0, s.at.getTime() - t0)) }).where(eq(autofixSteps.id, s.id));
  return [out, end];
}

const setRow = (ctx: Ctx, id: string, values: Partial<typeof autofixSessions.$inferInsert>) => ctx.db.update(autofixSessions).set(values).where(eq(autofixSessions.id, id));

/** Moves a new session, and the time its patch was validated, to `at`. */
function moveCreated(ctx: Ctx, session: AutofixSession, at: number, values: Partial<typeof autofixSessions.$inferInsert> = {}) {
  const v = session.validation;
  const validation = v ? { ...v, at: iso(at + Math.max(0, Date.parse(v.at) - Date.parse(session.createdAt))) } : undefined;
  return setRow(ctx, session.id, { createdAt: new Date(at), ...(validation ? { validation } : {}), ...values });
}

/** Approves a session at `at` and moves the draft pull request (and its checks) there too. */
async function approveAt(ctx: Ctx, fake: FakeGitHub, id: string, user: AuthUser, at: number): Promise<AutofixSession> {
  let [session, opened] = await backdated(ctx, at, () => approveSession(ctx, id, user, { wait: true }), () => id);
  // The demo's GitHub shares this process with the history backfill, which can hold up its answers.
  for (let i = 0; i < 5 && session.status === 'failed' && session.actions.retry.includes('pull_request'); i++) {
    await sleep(20_000);
    [session, opened] = await backdated(ctx, at, () => retrySession(ctx, id, user, 'pull_request', { wait: true }), () => id);
  }
  const pr = session.pullRequest;
  if (!pr || session.status !== 'pr_open') throw new Error(session.error ?? `the pull request did not open (${session.status})`);
  fake.shiftPull(pr.repo, pr.number, opened);
  await setRow(ctx, id, { approvedAt: new Date(at), prOpenedAt: new Date(opened), pullRequest: { ...pr, openedAt: iso(opened) } });
  return { ...session, pullRequest: { ...pr, openedAt: iso(opened) } };
}

/** The error the checkout API threw at `at`, as an APM error report with its logs and local variables. */
function checkoutError(at: number): AutofixPayload {
  const where = (path: string, needle: string, token: string) => {
    const lines = CHECKOUT_FILES[path]!.split('\n');
    const i = lines.findIndex((l) => l.includes(needle));
    return `/app/${path}:${i + 1}:${lines[i]!.indexOf(token, lines[i]!.indexOf(needle)) + 1}`;
  };
  const message = "Cannot read properties of undefined (reading 'code')";
  return {
    service: 'checkout',
    env: 'production',
    version: '2.14.1',
    errorType: 'TypeError',
    message,
    stack: [
      `TypeError: ${message}`,
      `    at cartTotals (${where('src/cart/totals.ts', 'cart.promotion.code', 'code ?')})`,
      `    at quoteOrder (${where('src/checkout/quote.ts', 'cartTotals(cart)', 'cartTotals')})`,
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
      `    at async Object.<anonymous> (${where('src/routes/checkout.ts', 'quoteOrder(redis', 'quoteOrder')})`,
    ].join('\n'),
    logs: [
      `${iso(at - 41)} INFO promotions: code SPRING25 expired, removed from cart c_7Hq2LbX9`,
      `${iso(at)} ERROR POST /carts/c_7Hq2LbX9/quote 500 in 4 ms: TypeError: ${message}`,
      `${iso(at + 900)} ERROR POST /carts/c_7Hq2LbX9/quote 500 in 3 ms: TypeError: ${message} (the customer retried)`,
    ],
    variables: [
      { name: 'cart.id', value: "'c_7Hq2LbX9'" },
      { name: 'cart.promotion', value: 'undefined' },
      { name: 'subtotal', value: '7400' },
      { name: 'cart.items.length', value: '3' },
    ],
  };
}

type Outcome = { ok: boolean; text: string };

/** The checkout TypeError of two days ago: fixed, approved, CI green and merged. */
async function checkoutSession(ctx: Ctx, fake: FakeGitHub, people: People, now: number): Promise<Outcome> {
  const t0 = now - (2 * DAY + 4 * HOUR);
  const [created] = await backdated(
    ctx,
    t0,
    () => createSession(ctx, people.alan, { source: 'apm_error', repo: CHECKOUT_REPO, payload: checkoutError(t0 - 2 * MINUTE) }, { wait: true }),
    (r) => r.session.id,
  );
  const id = created.session.id;
  await moveCreated(ctx, created.session, t0);
  if (created.session.status !== 'awaiting_approval') return { ok: false, text: `checkout TypeError stopped at ${created.session.status}` };
  const session = await approveAt(ctx, fake, id, people.grace, t0 + 11 * MINUTE);
  const pr = session.pullRequest!;
  const opened = Date.parse(pr.openedAt);
  const [, ciAt] = await backdated(ctx, opened + 9.5 * MINUTE, () => pollSession(ctx, id, new Date(opened + 9.5 * MINUTE)), () => id);
  const mergedAt = t0 + 2 * HOUR + 26 * MINUTE;
  fake.merge(pr.repo, pr.number, mergedAt, people.katherine.name);
  const [, end] = await backdated(ctx, mergedAt + MINUTE, () => pollSession(ctx, id, new Date(mergedAt + MINUTE)), () => id);
  await setRow(ctx, id, { updatedAt: new Date(Math.max(ciAt, end)), nextCheckAt: new Date(now + 6 * HOUR) });
  return { ok: true, text: `checkout TypeError fixed by ${pr.repo}#${pr.number} (merged)` };
}

/** The checkout rightsizing recommendation: a patch to its manifest, awaiting approval. */
async function rightsizingSession(ctx: Ctx, people: People, now: number): Promise<Outcome> {
  const [rec] = await ctx.db
    .select({ id: rightsizingRecommendations.id })
    .from(rightsizingRecommendations)
    .where(and(eq(rightsizingRecommendations.name, 'checkout'), eq(rightsizingRecommendations.namespace, 'shop'), eq(rightsizingRecommendations.status, 'open')))
    .limit(1);
  if (!rec) return { ok: false, text: 'no open checkout rightsizing recommendation' };
  const t0 = now - 18 * MINUTE;
  const [created] = await backdated(
    ctx,
    t0,
    () => createSession(ctx, people.katherine, { source: 'optimization', sourceRef: rec.id, repo: DEPLOY_REPO }, { wait: true }),
    (r) => r.session.id,
  );
  await moveCreated(ctx, created.session, t0, { updatedAt: new Date(t0 + 20 * SEC) });
  return created.session.status === 'awaiting_approval'
    ? { ok: true, text: 'checkout rightsizing awaiting approval' }
    : { ok: false, text: `checkout rightsizing stopped at ${created.session.status}` };
}

/** The missing index on orders (database monitoring): a migration with CI still running. */
async function indexSession(ctx: Ctx, fake: FakeGitHub, people: People, recId: string): Promise<Outcome> {
  const now = Date.now();
  const t0 = now - 47 * MINUTE;
  const [created] = await backdated(
    ctx,
    t0,
    () => createSession(ctx, people.ada, { source: 'dbm', sourceRef: recId, repo: BACKEND_REPO }, { wait: true }),
    (r) => r.session.id,
  );
  const id = created.session.id;
  await moveCreated(ctx, created.session, t0);
  if (created.session.status !== 'awaiting_approval') return { ok: false, text: `orders index stopped at ${created.session.status}` };
  const session = await approveAt(ctx, fake, id, people.grace, now - 41 * MINUTE);
  const pr = session.pullRequest!;
  // The integration tests take a while: the watcher sees them pass a few minutes from now.
  fake.finishCheck(pr.repo, pr.number, 'integration tests', Date.now() + 4 * MINUTE);
  const [, end] = await backdated(ctx, now - 33 * MINUTE, () => pollSession(ctx, id, new Date(now - 33 * MINUTE)), () => id);
  await setRow(ctx, id, { updatedAt: new Date(end) });
  return { ok: true, text: `orders index ${pr.repo}#${pr.number} open with CI running` };
}

/** Database monitoring's open missing-index recommendation on orders (any table once `any`). */
async function indexRecommendation(ctx: Ctx, any: boolean): Promise<string | null> {
  const recs = await ctx.db
    .select({ id: dbmRecommendations.id, target: dbmRecommendations.target })
    .from(dbmRecommendations)
    .where(and(eq(dbmRecommendations.kind, 'missing_index'), eq(dbmRecommendations.status, 'open')))
    .orderBy(desc(dbmRecommendations.lastSeenAt))
    .limit(50);
  return (recs.find((r) => r.target === 'public.orders') ?? (any ? recs[0] : undefined))?.id ?? null;
}

async function settle(label: string, run: () => Promise<Outcome>, log: (m: string) => void): Promise<Outcome> {
  try {
    const out = await run();
    if (!out.ok) log(`Autofix demo: ${out.text}`);
    return out;
  } catch (err) {
    log(`Autofix demo: the ${label} session failed (${errorMessage(err)})`);
    return { ok: false, text: `${label} failed` };
  }
}

export const seed: DemoSeed = async (kit) => {
  const { ctx } = kit;
  const now = Date.now();
  const fake = await fakeGitHub();
  try {
    /** The story anchor: checkout 2.15.0 (with the dropped index) went out 3h07m before it. */
    const anchor = kit.start;
    fake.addRepo(CHECKOUT_REPO, {
      description: 'Carts, quotes and order placement (TypeScript, Fastify)',
      files: CHECKOUT_FILES,
      history: [
        { message: 'Initial checkout API', author: 'Grace Hopper', at: now - 60 * DAY },
        { message: 'Quote endpoint for the payment intent (#463)', author: 'Alan Turing', at: now - 26 * DAY, touched: ['src/checkout/quote.ts', 'src/routes/checkout.ts'] },
        {
          message: 'Apply promotions before tax (#497)\n\nFinance asked for the discount to reduce the taxable amount.',
          author: 'Katherine Johnson',
          at: now - 12 * DAY,
          touched: ['src/cart/totals.ts', 'src/cart/types.ts', 'test/totals.test.ts'],
        },
        {
          message:
            'Remove expired promotions from carts at quote time (#509)\n\n' +
            'Carts kept expired codes until the payment step, which then refused the discount. loadCart now drops an\n' +
            'expired promotion and saves the cart, so cartTotals no longer checks the expiry itself.',
          author: 'Alan Turing',
          at: now - 3 * DAY,
          touched: ['src/cart/store.ts', 'src/cart/totals.ts', 'test/totals.test.ts'],
        },
        { message: 'Release 2.14.1', author: 'Grace Hopper', at: now - 3 * DAY + 2 * HOUR, touched: ['package.json'] },
      ],
      checks: [
        { name: 'build', ms: 150 * SEC },
        { name: 'test', ms: 510 * SEC },
        { name: 'lint', ms: 72 * SEC },
      ],
      firstPull: 512,
    });
    fake.addRepo(BACKEND_REPO, {
      description: 'The shop services in Java: orders, carts and reports (Spring Boot, Flyway)',
      files: BACKEND_FILES,
      history: [
        { message: 'Import the shop services', author: 'Grace Hopper', at: now - 400 * DAY },
        { message: 'Order history page: index orders by customer (#1168)', author: 'Katherine Johnson', at: now - 21 * DAY, touched: [`${MIGRATIONS}/V39__orders_customer_created_idx.sql`] },
        { message: 'Coupon engine v2 (#1187)', author: 'Alan Turing', at: now - 9 * DAY, touched: [`${MIGRATIONS}/V40__coupon_engine_v2.sql`] },
        { message: 'Products: discount percentage (#1190)', author: 'Katherine Johnson', at: now - 5 * DAY, touched: [`${MIGRATIONS}/V41__products_discount_pct.sql`] },
        {
          message: 'Drop orders_created_at_idx, V39 covers the order history (#1191)',
          author: 'Alan Turing',
          at: anchor - 3 * HOUR - 40 * MINUTE,
          touched: [`${MIGRATIONS}/V42__drop_orders_created_at_idx.sql`],
        },
        { message: 'Release checkout 2.15.0 (#1194)', author: 'Grace Hopper', at: anchor - 3 * HOUR - 20 * MINUTE, touched: ['pom.xml', 'checkout/pom.xml'] },
      ],
      checks: [
        { name: 'build', ms: 180 * SEC },
        { name: 'flyway validate', ms: 120 * SEC },
        { name: 'integration tests', ms: 720 * SEC },
      ],
      firstPull: 1207,
    });
    const deploy = await repoFiles(ctx).catch(() => ({ files: [] as Array<{ path: string; content: string }> }));
    const deployFiles: Record<string, string> = Object.fromEntries(deploy.files.map((f) => [f.path, f.content]));
    if (!deployFiles['README.md']) deployFiles['README.md'] = '# acme/deploy\n\nKubernetes manifests and Helm values for the Acme shop.\n';
    fake.addRepo(DEPLOY_REPO, {
      description: 'Kubernetes manifests and Helm values for the shop',
      files: deployFiles,
      history: [
        { message: 'Shop manifests', author: 'Grace Hopper', at: now - 90 * DAY },
        { message: 'checkout: 16 replicas for the holiday sale (#352)', author: 'Alan Turing', at: now - 34 * DAY, touched: ['k8s/shop/checkout.yaml'] },
        { message: 'payments 5.2.0 (#377)', author: 'Katherine Johnson', at: now - 6 * DAY, touched: ['k8s/shop/payments.yaml'] },
      ],
      checks: [
        { name: 'kubeconform', ms: 50 * SEC },
        { name: 'conftest policies', ms: 75 * SEC },
      ],
      firstPull: 389,
    });

    const ada = kit.story.people.ada.id;
    await createConnection(
      ctx,
      connectionSchema.parse({ name: 'Acme GitHub (demo)', provider: 'github', apiUrl: fake.apiUrl, repos: ['acme/*'], token: DEMO_SCM_TOKEN, enabled: true }),
      ada,
    );
    const people = await authUsers(ctx, kit.story.people);
    const checkout = await settle('checkout error', () => checkoutSession(ctx, fake, people, now), kit.log);
    const rightsizing = await settle('rightsizing', () => rightsizingSession(ctx, people, now), kit.log);

    let stopping = false;
    let waiting: Promise<void> | null = null;
    const parts = [checkout, rightsizing].filter((o) => o.ok).map((o) => o.text);
    return {
      lines: [
        `Autofix:      ${[...parts, 'the orders index PR opens once the database history is in'].join('; ')} (${kit.baseUrl}/autofix)`,
        `              the repositories live on a fake GitHub at ${fake.url} (token ${DEMO_SCM_TOKEN})`,
      ],
      start() {
        if (waiting) return;
        // Database monitoring recommends the index once its history backfill has run.
        waiting = (async () => {
          const deadline = Date.now() + DBM_WAIT_MS;
          while (!stopping) {
            const last = Date.now() >= deadline;
            const rec = await indexRecommendation(ctx, last);
            if (rec) {
              const out = await settle('orders index', () => indexSession(ctx, fake, people, rec), kit.log);
              if (out.ok) kit.log(`Autofix demo: ${out.text}`);
              return;
            }
            if (last) {
              kit.log('Autofix demo: database monitoring has no missing-index recommendation; skipped the orders index session');
              return;
            }
            await new Promise((r) => setTimeout(r, 3 * SEC).unref());
          }
        })().catch((err: unknown) => kit.log(`Autofix demo: ${errorMessage(err)}`));
      },
      async stop() {
        stopping = true;
        if (waiting) await Promise.race([waiting, new Promise((r) => setTimeout(r, 5 * SEC).unref())]);
        await fake.close();
      },
    };
  } catch (err) {
    await fake.close();
    throw err;
  }
};
