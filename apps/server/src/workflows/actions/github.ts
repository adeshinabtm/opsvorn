// GitHub actions: create issues and dispatch GitHub Actions workflows (REST API, token auth).
import { parseBody } from '../httpclient';
import type { ResolvedConnection } from '../connections';
import { errorText, send, statusError, trimSlash, type CallOptions } from './net';
import { ActionError, invalid, kvStrings, list, requireConnection, str, type ActionHandler } from './types';

const apiBase = (conn: ResolvedConnection) => trimSlash(str(conn.config.apiUrl) || 'https://api.github.com');

/** Web address of the GitHub instance behind an API URL. */
export function githubWebUrl(api: string): string {
  const url = new URL(api);
  if (url.hostname === 'api.github.com') return 'https://github.com';
  return trimSlash(`${url.origin}${url.pathname.replace(/\/api\/v3\/?$/, '')}`);
}

const headers = (conn: ResolvedConnection) => ({
  authorization: `Bearer ${conn.secrets.token ?? ''}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'content-type': 'application/json',
});

function repository(v: unknown): string {
  const repo = str(v)
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/\.git$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw invalid(`"${str(v)}" is not a repository (use owner/name)`);
  return repo;
}

const issue: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const repo = repository(inputs.repository);
  const title = str(inputs.title);
  if (!title) throw invalid('Title is required');
  const payload: Record<string, unknown> = { title: title.slice(0, 256), body: str(inputs.body) };
  const labels = list(inputs.labels);
  if (labels.length) payload.labels = labels;
  const assignees = list(inputs.assignees);
  if (assignees.length) payload.assignees = assignees;
  const res = await send({ method: 'POST', url: `${apiBase(conn)}/repos/${repo}/issues`, headers: headers(conn), body: JSON.stringify(payload) }, { signal: ac.signal, timeoutMs: ac.timeoutMs });
  if (res.status !== 201) throw statusError('GitHub', res);
  const created = parseBody(res) as { number?: number; html_url?: string };
  ac.log(`Created ${repo}#${created.number}`);
  return { number: created.number ?? null, url: created.html_url ?? null };
};

const dispatch: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const repo = repository(inputs.repository);
  const workflow = str(inputs.workflow);
  if (!workflow) throw invalid('Workflow file is required');
  const ref = str(inputs.ref) || 'main';
  const res = await send(
    {
      method: 'POST',
      url: `${apiBase(conn)}/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      headers: headers(conn),
      body: JSON.stringify({ ref, inputs: kvStrings(inputs.inputs) }),
    },
    { signal: ac.signal, timeoutMs: ac.timeoutMs },
  );
  if (res.status !== 204 && res.status !== 200) throw statusError('GitHub', res);
  ac.log(`Dispatched ${workflow} on ${repo}@${ref}`);
  return { dispatched: true, url: `${githubWebUrl(apiBase(conn))}/${repo}/actions/workflows/${encodeURIComponent(workflow)}` };
};

export async function testGithub(conn: ResolvedConnection, opts: CallOptions): Promise<string> {
  const res = await send({ method: 'GET', url: `${apiBase(conn)}/user`, headers: headers(conn) }, opts);
  if (res.status === 200) {
    const user = parseBody(res) as { login?: string };
    return `Authenticated as ${user.login ?? 'unknown user'}`;
  }
  if (res.status === 403) {
    // Installation and fine-grained tokens may not read /user; check the token itself instead.
    const rate = await send({ method: 'GET', url: `${apiBase(conn)}/rate_limit`, headers: headers(conn) }, opts);
    if (rate.status === 200) return 'Token accepted';
  }
  throw new ActionError(`GitHub rejected the token (HTTP ${res.status}${errorText(res) ? `: ${errorText(res)}` : ''})`, false);
}

export const GITHUB_ACTIONS: Record<string, ActionHandler> = { 'github.issue': issue, 'github.dispatch': dispatch };
