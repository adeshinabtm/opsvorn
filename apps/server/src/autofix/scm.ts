// GitHub and GitLab REST clients for autofix: read code at a commit, create a branch, commit the patch,
// open a draft pull (merge) request and follow its CI, merge and revert. Only the calls autofix needs;
// every request has a timeout and goes through the outbound guard (tests swap the fetch).

import type { AutofixCiCheck, AutofixCiState, AutofixPrState, AutofixScmProvider } from '../shared/autofix';
import { DEFAULT_SCM_API } from '../shared/autofix';
import { guardedFetch } from '../lib/outbound';
import { errorMessage, sleep } from '../lib/util';

export const SCM_TIMEOUT_MS = 15_000;
const SCM_RETRY_MS = 1000;
const MAX_TREE_PAGES = 50;

let fetchImpl: typeof fetch = guardedFetch;

/** Replaces the HTTP client (tests); null restores the guarded one. */
export function setAutofixFetch(f: typeof fetch | null): void {
  fetchImpl = f ?? guardedFetch;
}

export class ScmError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

export interface ScmRepoInfo {
  defaultBranch: string;
  webUrl: string;
}

export interface ScmTree {
  sha: string;
  paths: string[];
  truncated: boolean;
}

export interface ScmCommit {
  sha: string;
  message: string;
  author: string | null;
  at: string | null;
  url: string | null;
}

export interface ScmFileWrite {
  path: string;
  /** null deletes the file. */
  content: string | null;
  /** True when the file exists at the parent commit. */
  exists: boolean;
}

export interface ScmPullRequest {
  number: number;
  url: string;
  state: AutofixPrState;
  draft: boolean;
  title: string;
  branch: string;
  base: string;
  headSha: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  mergeSha: string | null;
}

export interface ScmCi {
  state: AutofixCiState;
  checks: AutofixCiCheck[];
  url: string | null;
}

export interface ScmClient {
  provider: AutofixScmProvider;
  whoami(): Promise<string>;
  repoInfo(repo: string): Promise<ScmRepoInfo>;
  /** Commit sha of a branch, tag or (short) sha. */
  resolveRef(repo: string, ref: string): Promise<string>;
  tree(repo: string, sha: string): Promise<ScmTree>;
  readFile(repo: string, path: string, ref: string): Promise<string | null>;
  commits(repo: string, q: { ref?: string; path?: string; since?: string; limit?: number }): Promise<ScmCommit[]>;
  /** Creates the branch at `sha`; a taken name gets a -2 ... -5 suffix. Returns the name used. */
  createBranch(repo: string, name: string, sha: string): Promise<string>;
  /** One commit on `branch` (whose head is `parent`); returns its sha. */
  commitFiles(repo: string, branch: string, parent: string, message: string, files: ScmFileWrite[]): Promise<string>;
  openPullRequest(repo: string, pr: { title: string; body: string; head: string; base: string; labels: string[] }): Promise<ScmPullRequest>;
  pullRequest(repo: string, number: number): Promise<ScmPullRequest>;
  ci(repo: string, sha: string): Promise<ScmCi>;
  /** A commit on `base` after `since` that reverts the merged fix. */
  findRevert(repo: string, base: string, q: { mergeSha: string | null; title: string; since: string }): Promise<{ sha: string; at: string | null } | null>;
  /** Browsable URL of a file. */
  fileUrl(webUrl: string, ref: string, path: string, line: number | null): string;
}

export interface ScmConfig {
  provider: AutofixScmProvider;
  apiUrl: string;
  token: string;
}

// ---------------------------------------------------------------- HTTP

const trimSlash = (s: string) => s.replace(/\/+$/, '');
const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

function hint(status: number): string {
  if (status === 401) return 'the token was rejected (expired or revoked?)';
  if (status === 403) return 'the token lacks permission (it needs read and write access to contents and pull requests)';
  if (status === 404) return 'not found, or the token cannot see it';
  if (status === 429) return 'rate limited, try again later';
  return `HTTP ${status}`;
}

async function failure(res: Response, what: string): Promise<ScmError> {
  const text = await res.text().catch(() => '');
  let detail = '';
  try {
    const j = JSON.parse(text) as { message?: unknown; error?: unknown; errors?: Array<{ message?: string } | string> };
    const msg = typeof j.message === 'string' ? j.message : typeof j.error === 'string' ? j.error : j.message ? JSON.stringify(j.message) : '';
    const more = (j.errors ?? []).map((e) => (typeof e === 'string' ? e : (e.message ?? ''))).filter(Boolean);
    detail = [msg, ...more].filter(Boolean).join(': ');
  } catch {
    detail = text.slice(0, 200);
  }
  return new ScmError(`${what}: ${hint(res.status)}${detail ? ` (${detail.slice(0, 300)})` : ''}`, res.status);
}

class Http {
  constructor(
    private base: string,
    private headers: Record<string, string>,
  ) {}

  /** Repeats a read once when the host is slow or briefly unavailable. A write may have gone through, so it is not repeated. */
  async raw(method: string, path: string, body?: unknown, accept?: string): Promise<Response> {
    if (method !== 'GET') return this.send(method, path, body, accept);
    try {
      const res = await this.send(method, path, body, accept);
      if (res.status < 502 || res.status > 504) return res;
      await res.body?.cancel().catch(() => {});
    } catch {
      // Tried again below, and that error is the one reported.
    }
    await sleep(SCM_RETRY_MS);
    return this.send(method, path, body, accept);
  }

  private async send(method: string, path: string, body?: unknown, accept?: string): Promise<Response> {
    const url = /^https?:\/\//.test(path) ? path : `${this.base}${path}`;
    try {
      return await fetchImpl(url, {
        method,
        headers: { ...this.headers, ...(accept ? { accept } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(SCM_TIMEOUT_MS),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      throw new ScmError(name === 'TimeoutError' || name === 'AbortError' ? `${new URL(url).host} did not answer within ${SCM_TIMEOUT_MS / 1000}s` : `Could not reach ${new URL(url).host}: ${errorMessage(err)}`);
    }
  }

  async json<T>(method: string, path: string, what: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<T | null> {
    const res = await this.raw(method, path, body);
    if (res.status === 404 && opts.allow404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) throw await failure(res, what);
    if (res.status === 204) return null;
    return (await res.json()) as T;
  }

  async must<T>(method: string, path: string, what: string, body?: unknown): Promise<T> {
    const v = await this.json<T>(method, path, what, body);
    if (v === null) throw new ScmError(`${what}: empty response`);
    return v;
  }
}

/** Merges check states: any failure fails, anything unfinished keeps it running or pending. */
export function overallCi(checks: AutofixCiCheck[]): AutofixCiState {
  if (!checks.length) return 'none';
  if (checks.some((c) => c.state === 'failed')) return 'failed';
  if (checks.some((c) => c.state === 'running')) return 'running';
  if (checks.some((c) => c.state === 'pending')) return 'pending';
  return 'passed';
}

/** A commit message that reverts the fix: git's "This reverts commit <sha>" or a `Revert "<title>"` subject. */
export function isRevertOf(message: string, q: { mergeSha: string | null; title: string }): boolean {
  const m = /This reverts commit ([0-9a-f]{7,40})/i.exec(message);
  if (m && q.mergeSha && (q.mergeSha.startsWith(m[1]!.toLowerCase()) || m[1]!.toLowerCase().startsWith(q.mergeSha.slice(0, 7)))) return true;
  const subject = message.split('\n')[0]!.trim();
  const title = q.title.replace(/^Draft:\s*/i, '').trim();
  return !!title && subject.toLowerCase().startsWith(`revert "${title.toLowerCase()}`);
}

// ---------------------------------------------------------------- GitHub

const GH_CHECK: Record<string, AutofixCiState> = {
  success: 'passed',
  neutral: 'passed',
  skipped: 'passed',
  failure: 'failed',
  timed_out: 'failed',
  cancelled: 'failed',
  action_required: 'failed',
  startup_failure: 'failed',
  stale: 'pending',
};

function github(cfg: ScmConfig): ScmClient {
  const http = new Http(trimSlash(cfg.apiUrl || DEFAULT_SCM_API.github), {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${cfg.token}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'Opsvorn-Autofix',
  });
  const r = (repo: string) => `/repos/${encPath(repo)}`;
  type GhPull = {
    number: number;
    html_url: string;
    state: 'open' | 'closed';
    draft?: boolean;
    merged?: boolean;
    merged_at: string | null;
    closed_at: string | null;
    merge_commit_sha: string | null;
    title: string;
    head: { ref: string; sha: string };
    base: { ref: string };
  };
  const toPr = (p: GhPull): ScmPullRequest => ({
    number: p.number,
    url: p.html_url,
    state: p.merged_at || p.merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    draft: !!p.draft,
    title: p.title,
    branch: p.head.ref,
    base: p.base.ref,
    headSha: p.head.sha ?? null,
    mergedAt: p.merged_at,
    closedAt: p.closed_at,
    mergeSha: p.merged_at || p.merged ? p.merge_commit_sha : null,
  });
  type GhCommit = { sha: string; html_url?: string; commit: { message: string; author?: { name?: string; date?: string } | null; committer?: { date?: string } | null } };
  const toCommit = (c: GhCommit): ScmCommit => ({ sha: c.sha, message: c.commit.message, author: c.commit.author?.name ?? null, at: c.commit.author?.date ?? c.commit.committer?.date ?? null, url: c.html_url ?? null });
  const client: ScmClient = {
    provider: 'github',
    async whoami() {
      const u = await http.must<{ login: string }>('GET', '/user', 'GitHub user');
      return u.login;
    },
    async repoInfo(repo) {
      const j = await http.must<{ default_branch: string; html_url: string }>('GET', r(repo), `GitHub repository ${repo}`);
      return { defaultBranch: j.default_branch, webUrl: j.html_url };
    },
    async resolveRef(repo, ref) {
      if (/^[0-9a-f]{40}$/i.test(ref)) return ref.toLowerCase();
      const j = await http.must<{ sha: string }>('GET', `${r(repo)}/commits/${encodeURIComponent(ref)}`, `Commit ${ref} in ${repo}`);
      return j.sha;
    },
    async tree(repo, sha) {
      const j = await http.must<{ sha: string; truncated: boolean; tree: Array<{ path: string; type: string }> }>('GET', `${r(repo)}/git/trees/${encodeURIComponent(sha)}?recursive=1`, `File list of ${repo}`);
      return { sha: j.sha, paths: j.tree.filter((t) => t.type === 'blob').map((t) => t.path), truncated: !!j.truncated };
    },
    async readFile(repo, path, ref) {
      const j = await http.json<{ type?: string; content?: string; encoding?: string; sha?: string }>('GET', `${r(repo)}/contents/${encPath(path)}?ref=${encodeURIComponent(ref)}`, `${path} in ${repo}`, undefined, { allow404: true });
      if (!j || Array.isArray(j) || (j.type && j.type !== 'file')) return null;
      if (j.encoding === 'base64' && typeof j.content === 'string') return Buffer.from(j.content, 'base64').toString('utf8');
      // Files over 1 MB come without content: read the blob instead.
      if (j.sha) {
        const blob = await http.must<{ content: string; encoding: string }>('GET', `${r(repo)}/git/blobs/${j.sha}`, `${path} in ${repo}`);
        return blob.encoding === 'base64' ? Buffer.from(blob.content, 'base64').toString('utf8') : blob.content;
      }
      return null;
    },
    async commits(repo, q) {
      const qs = new URLSearchParams({ per_page: String(Math.min(100, q.limit ?? 10)) });
      if (q.ref) qs.set('sha', q.ref);
      if (q.path) qs.set('path', q.path);
      if (q.since) qs.set('since', q.since);
      const list = await http.must<GhCommit[]>('GET', `${r(repo)}/commits?${qs}`, `Commits of ${repo}`);
      return list.map(toCommit);
    },
    async createBranch(repo, name, sha) {
      for (let i = 1; i <= 5; i++) {
        const branch = i === 1 ? name : `${name}-${i}`;
        const res = await http.raw('POST', `${r(repo)}/git/refs`, { ref: `refs/heads/${branch}`, sha });
        if (res.ok) {
          await res.body?.cancel().catch(() => {});
          return branch;
        }
        const err = await failure(res, `Branch ${branch} in ${repo}`);
        if (res.status !== 422 || !/already exists/i.test(err.message)) throw err;
      }
      throw new ScmError(`Branches ${name} to ${name}-5 already exist in ${repo}`, 422);
    },
    async commitFiles(repo, branch, parent, message, files) {
      const head = await http.must<{ tree: { sha: string } }>('GET', `${r(repo)}/git/commits/${parent}`, `Commit ${parent} in ${repo}`);
      const tree: Array<{ path: string; mode: string; type: 'blob'; sha: string | null }> = [];
      for (const f of files) {
        if (f.content === null) {
          if (f.exists) tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
          continue;
        }
        const blob = await http.must<{ sha: string }>('POST', `${r(repo)}/git/blobs`, `Upload of ${f.path}`, { content: b64(f.content), encoding: 'base64' });
        tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
      }
      const t = await http.must<{ sha: string }>('POST', `${r(repo)}/git/trees`, `Tree for ${repo}`, { base_tree: head.tree.sha, tree });
      const c = await http.must<{ sha: string }>('POST', `${r(repo)}/git/commits`, `Commit in ${repo}`, { message, tree: t.sha, parents: [parent] });
      await http.must('PATCH', `${r(repo)}/git/refs/heads/${encPath(branch)}`, `Branch ${branch} in ${repo}`, { sha: c.sha, force: false });
      return c.sha;
    },
    async openPullRequest(repo, pr) {
      const res = await http.raw('POST', `${r(repo)}/pulls`, { title: pr.title, body: pr.body, head: pr.head, base: pr.base, draft: true, maintainer_can_modify: true });
      if (!res.ok) {
        const err = await failure(res, `Pull request in ${repo}`);
        if (res.status === 422 && /draft/i.test(err.message)) throw new ScmError(`Draft pull requests are not available in ${repo}, and Opsvorn only opens drafts: ${err.message}`, 422);
        throw err;
      }
      const p = toPr((await res.json()) as GhPull);
      if (pr.labels.length) await http.json('POST', `${r(repo)}/issues/${p.number}/labels`, 'Labels', { labels: pr.labels }).catch(() => null);
      return p;
    },
    async pullRequest(repo, number) {
      return toPr(await http.must<GhPull>('GET', `${r(repo)}/pulls/${number}`, `Pull request #${number} in ${repo}`));
    },
    async ci(repo, sha) {
      const checks: AutofixCiCheck[] = [];
      const runs = await http.json<{ check_runs: Array<{ name: string; status: string; conclusion: string | null; html_url: string | null; details_url?: string | null }> }>(
        'GET',
        `${r(repo)}/commits/${sha}/check-runs?per_page=100`,
        `Checks of ${sha}`,
        undefined,
        { allow404: true },
      );
      for (const c of runs?.check_runs ?? []) {
        const state: AutofixCiState = c.status === 'completed' ? (GH_CHECK[c.conclusion ?? ''] ?? 'failed') : c.status === 'in_progress' ? 'running' : 'pending';
        checks.push({ name: c.name, state, url: c.html_url ?? c.details_url ?? null, source: 'scm' });
      }
      const status = await http.json<{ statuses: Array<{ context: string; state: string; target_url: string | null }> }>('GET', `${r(repo)}/commits/${sha}/status`, `Status of ${sha}`, undefined, { allow404: true });
      for (const s of status?.statuses ?? []) {
        const state: AutofixCiState = s.state === 'success' ? 'passed' : s.state === 'pending' ? 'running' : 'failed';
        checks.push({ name: s.context, state, url: s.target_url, source: 'scm' });
      }
      return { state: overallCi(checks), checks, url: checks.find((c) => c.state === 'failed')?.url ?? checks[0]?.url ?? null };
    },
    async findRevert(repo, base, q) {
      const list = await client.commits(repo, { ref: base, since: q.since, limit: 100 });
      const hit = list.find((c) => isRevertOf(c.message, q));
      return hit ? { sha: hit.sha, at: hit.at } : null;
    },
    fileUrl(webUrl, ref, path, line) {
      return `${trimSlash(webUrl)}/blob/${encodeURIComponent(ref)}/${encPath(path)}${line ? `#L${line}` : ''}`;
    },
  };
  return client;
}

// ---------------------------------------------------------------- GitLab

const GL_STATE: Record<string, AutofixCiState | null> = {
  success: 'passed',
  failed: 'failed',
  canceled: 'failed',
  running: 'running',
  pending: 'pending',
  created: 'pending',
  preparing: 'pending',
  waiting_for_resource: 'pending',
  scheduled: 'pending',
  skipped: null,
  manual: null,
};

function gitlab(cfg: ScmConfig): ScmClient {
  // Bearer works for personal, project and group tokens, and is dropped on cross-origin redirects.
  const http = new Http(trimSlash(cfg.apiUrl || DEFAULT_SCM_API.gitlab), { accept: 'application/json', authorization: `Bearer ${cfg.token}`, 'user-agent': 'Opsvorn-Autofix' });
  const p = (repo: string) => `/projects/${encodeURIComponent(repo)}`;
  type GlMr = {
    iid: number;
    web_url: string;
    state: 'opened' | 'closed' | 'locked' | 'merged';
    draft?: boolean;
    work_in_progress?: boolean;
    title: string;
    source_branch: string;
    target_branch: string;
    sha: string | null;
    merged_at: string | null;
    closed_at: string | null;
    merge_commit_sha: string | null;
    squash_commit_sha?: string | null;
  };
  const toPr = (m: GlMr): ScmPullRequest => ({
    number: m.iid,
    url: m.web_url,
    state: m.state === 'merged' ? 'merged' : m.state === 'opened' || m.state === 'locked' ? 'open' : 'closed',
    draft: !!(m.draft ?? m.work_in_progress),
    title: m.title,
    branch: m.source_branch,
    base: m.target_branch,
    headSha: m.sha,
    mergedAt: m.merged_at,
    closedAt: m.closed_at,
    mergeSha: m.state === 'merged' ? (m.merge_commit_sha ?? m.squash_commit_sha ?? m.sha) : null,
  });
  type GlCommit = { id: string; message: string; author_name?: string | null; committed_date?: string | null; authored_date?: string | null; web_url?: string | null };
  const toCommit = (c: GlCommit): ScmCommit => ({ sha: c.id, message: c.message, author: c.author_name ?? null, at: c.committed_date ?? c.authored_date ?? null, url: c.web_url ?? null });
  const client: ScmClient = {
    provider: 'gitlab',
    async whoami() {
      const u = await http.must<{ username: string }>('GET', '/user', 'GitLab user');
      return u.username;
    },
    async repoInfo(repo) {
      const j = await http.must<{ default_branch: string | null; web_url: string }>('GET', p(repo), `GitLab project ${repo}`);
      return { defaultBranch: j.default_branch ?? 'main', webUrl: j.web_url };
    },
    async resolveRef(repo, ref) {
      if (/^[0-9a-f]{40}$/i.test(ref)) return ref.toLowerCase();
      const j = await http.must<{ id: string }>('GET', `${p(repo)}/repository/commits/${encodeURIComponent(ref)}`, `Commit ${ref} in ${repo}`);
      return j.id;
    },
    async tree(repo, sha) {
      const paths: string[] = [];
      let page = 1;
      for (; page <= MAX_TREE_PAGES; page++) {
        const res = await http.raw('GET', `${p(repo)}/repository/tree?recursive=true&per_page=100&page=${page}&ref=${encodeURIComponent(sha)}`);
        if (!res.ok) throw await failure(res, `File list of ${repo}`);
        const list = (await res.json()) as Array<{ path: string; type: string }>;
        for (const t of list) if (t.type === 'blob') paths.push(t.path);
        const next = res.headers.get('x-next-page');
        if (!next || list.length < 100) return { sha, paths, truncated: false };
      }
      return { sha, paths, truncated: true };
    },
    async readFile(repo, path, ref) {
      const res = await http.raw('GET', `${p(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (!res.ok) throw await failure(res, `${path} in ${repo}`);
      return res.text();
    },
    async commits(repo, q) {
      const qs = new URLSearchParams({ per_page: String(Math.min(100, q.limit ?? 10)) });
      if (q.ref) qs.set('ref_name', q.ref);
      if (q.path) qs.set('path', q.path);
      if (q.since) qs.set('since', q.since);
      const list = await http.must<GlCommit[]>('GET', `${p(repo)}/repository/commits?${qs}`, `Commits of ${repo}`);
      return list.map(toCommit);
    },
    async createBranch(repo, name, sha) {
      for (let i = 1; i <= 5; i++) {
        const branch = i === 1 ? name : `${name}-${i}`;
        const res = await http.raw('POST', `${p(repo)}/repository/branches?branch=${encodeURIComponent(branch)}&ref=${encodeURIComponent(sha)}`);
        if (res.ok) {
          await res.body?.cancel().catch(() => {});
          return branch;
        }
        const err = await failure(res, `Branch ${branch} in ${repo}`);
        if (res.status !== 400 || !/already exists/i.test(err.message)) throw err;
      }
      throw new ScmError(`Branches ${name} to ${name}-5 already exist in ${repo}`, 400);
    },
    async commitFiles(repo, branch, _parent, message, files) {
      const actions = files
        .filter((f) => f.content !== null || f.exists)
        .map((f) =>
          f.content === null
            ? { action: 'delete', file_path: f.path }
            : { action: f.exists ? 'update' : 'create', file_path: f.path, content: b64(f.content), encoding: 'base64' },
        );
      const c = await http.must<{ id: string }>('POST', `${p(repo)}/repository/commits`, `Commit in ${repo}`, { branch, commit_message: message, actions });
      return c.id;
    },
    async openPullRequest(repo, pr) {
      const title = /^draft:/i.test(pr.title) ? pr.title : `Draft: ${pr.title}`;
      const m = await http.must<GlMr>('POST', `${p(repo)}/merge_requests`, `Merge request in ${repo}`, {
        source_branch: pr.head,
        target_branch: pr.base,
        title,
        description: pr.body,
        labels: pr.labels.join(','),
        remove_source_branch: true,
      });
      return toPr(m);
    },
    async pullRequest(repo, number) {
      return toPr(await http.must<GlMr>('GET', `${p(repo)}/merge_requests/${number}`, `Merge request !${number} in ${repo}`));
    },
    async ci(repo, sha) {
      const pipelines = await http.must<Array<{ id: number; status: string; web_url: string }>>('GET', `${p(repo)}/pipelines?sha=${encodeURIComponent(sha)}&per_page=5&order_by=id&sort=desc`, `Pipelines of ${sha}`);
      const latest = pipelines[0];
      if (!latest) return { state: 'none', checks: [], url: null };
      const jobs = await http.must<Array<{ name: string; status: string; web_url: string | null }>>('GET', `${p(repo)}/pipelines/${latest.id}/jobs?per_page=100`, `Jobs of pipeline ${latest.id}`);
      const checks: AutofixCiCheck[] = [];
      for (const j of jobs) {
        const state = GL_STATE[j.status];
        if (state) checks.push({ name: j.name, state, url: j.web_url, source: 'scm' });
      }
      if (!checks.length) {
        const state = GL_STATE[latest.status];
        if (state) checks.push({ name: `pipeline #${latest.id}`, state, url: latest.web_url, source: 'scm' });
      }
      return { state: overallCi(checks), checks, url: latest.web_url };
    },
    async findRevert(repo, base, q) {
      const list = await client.commits(repo, { ref: base, since: q.since, limit: 100 });
      const hit = list.find((c) => isRevertOf(c.message, q));
      return hit ? { sha: hit.sha, at: hit.at } : null;
    },
    fileUrl(webUrl, ref, path, line) {
      return `${trimSlash(webUrl)}/-/blob/${encodeURIComponent(ref)}/${encPath(path)}${line ? `#L${line}` : ''}`;
    },
  };
  return client;
}

export function scmClient(cfg: ScmConfig): ScmClient {
  return cfg.provider === 'gitlab' ? gitlab(cfg) : github(cfg);
}

/** Web URL of a repository from the API URL, for links when the API cannot be asked. */
export function repoWebUrl(provider: AutofixScmProvider, apiUrl: string, repo: string): string {
  const u = new URL(trimSlash(apiUrl || DEFAULT_SCM_API[provider]));
  if (provider === 'github' && u.hostname === 'api.github.com') return `https://github.com/${repo}`;
  const path = u.pathname.replace(/\/api\/v\d+$/i, '').replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path}/${repo}`;
}
