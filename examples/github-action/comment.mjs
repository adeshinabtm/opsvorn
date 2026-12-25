#!/usr/bin/env node
// Creates or updates one pull request comment (found by a hidden marker) with a Markdown file.
// No dependencies; Node 18 or newer.
//
//   node comment.mjs --file plan.md [--pr NUMBER] [--marker "<!-- opsvorn-plan -->"]
//
// Reads GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL (default https://api.github.com) and the
// pull request number from GITHUB_EVENT_PATH. A token without write access (pull requests from
// forks) only produces a warning.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MARKER = '<!-- opsvorn-plan -->';
/** GitHub rejects comment bodies over 65,536 characters. */
export const MAX_BODY = 65_000;

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The marker on its own line, then the text, shortened to fit in a comment. */
export function commentBody(text, marker = DEFAULT_MARKER, max = MAX_BODY) {
  const note = '\n\n… (truncated; the full output is in the job summary)';
  let body = `${marker}\n${String(text).trimEnd()}`;
  if (body.length > max) body = body.slice(0, max - note.length) + note;
  return body;
}

/** The pull request number of the running workflow, if there is one. */
export function pullRequestNumber(env = process.env) {
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      const n = event.pull_request?.number ?? (event.issue?.pull_request ? event.issue.number : undefined);
      if (Number.isInteger(n)) return n;
    } catch {
      // fall through to GITHUB_REF
    }
  }
  const m = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '');
  return m ? Number(m[1]) : undefined;
}

async function call(fetchImpl, token, method, url, body) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'opsvorn-github-action',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try {
      message = JSON.parse(text).message ?? message;
    } catch {
      // not JSON
    }
    throw new GitHubError(res.status, `${method} ${new URL(url).pathname} returned ${res.status}${message ? `: ${message}` : ''}`);
  }
  return text ? JSON.parse(text) : null;
}

/**
 * Updates the first comment on the pull request that contains `marker`, or creates one.
 * Returns { action: 'created' | 'updated' | 'unchanged', id, url }.
 */
export async function upsertComment({ apiUrl = 'https://api.github.com', repo, token, pr, text, marker = DEFAULT_MARKER, fetchImpl = fetch }) {
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid repository "${repo ?? ''}" (expected OWNER/NAME)`);
  if (!token) throw new Error('A GitHub token is needed to comment');
  if (!Number.isInteger(pr) || pr <= 0) throw new Error('No pull request number (run on pull_request events, or pass --pr)');
  const api = String(apiUrl).replace(/\/+$/, '');
  const body = commentBody(text, marker);
  let existing = null;
  for (let page = 1; page <= 50 && !existing; page++) {
    const list = await call(fetchImpl, token, 'GET', `${api}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(list)) break;
    existing = list.find((cm) => typeof cm.body === 'string' && cm.body.includes(marker)) ?? null;
    if (list.length < 100) break;
  }
  if (existing) {
    if (existing.body === body) return { action: 'unchanged', id: existing.id, url: existing.html_url };
    const updated = await call(fetchImpl, token, 'PATCH', `${api}/repos/${repo}/issues/comments/${existing.id}`, { body });
    return { action: 'updated', id: updated?.id ?? existing.id, url: updated?.html_url ?? existing.html_url };
  }
  const created = await call(fetchImpl, token, 'POST', `${api}/repos/${repo}/issues/${pr}/comments`, { body });
  return { action: 'created', id: created?.id, url: created?.html_url };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--(file|pr|marker|repo)(?:=(.*))?$/.exec(a);
    if (!m) throw new Error(`Unknown argument ${a}`);
    o[m[1]] = m[2] ?? argv[++i];
    if (o[m[1]] === undefined) throw new Error(`${a} needs a value`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.file) throw new Error('Usage: node comment.mjs --file FILE [--pr NUMBER] [--marker TEXT]');
  const text = readFileSync(o.file, 'utf8');
  const pr = o.pr ? Number(o.pr) : pullRequestNumber();
  try {
    const r = await upsertComment({
      apiUrl: process.env.GITHUB_API_URL || undefined,
      repo: o.repo ?? process.env.GITHUB_REPOSITORY,
      token: process.env.GITHUB_TOKEN,
      pr,
      text,
      marker: o.marker || DEFAULT_MARKER,
    });
    console.log(`Pull request comment ${r.action}${r.url ? `: ${r.url}` : ''}`);
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
      // Pull requests from forks get a read-only token; the job summary still has the output.
      console.log(`::warning title=Opsvorn::Could not comment on the pull request (${err.message}). Grant "pull-requests: write", or read the plan in the job summary.`);
      return;
    }
    throw err;
  }
}

const isMain = () => {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  main().catch((err) => {
    console.error(`::error title=Opsvorn::${err.message}`);
    process.exitCode = 1;
  });
}
