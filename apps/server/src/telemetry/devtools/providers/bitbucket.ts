// Bitbucket Cloud webhooks: https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/
// Signed with X-Hub-Signature: sha256=<hex HMAC-SHA256 of the raw body> when the webhook has a
// secret; X-Event-Key names the event and X-Request-UUID identifies the delivery.
import type { CiStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent, type CommitRecord, type Normalized } from '../model';
import { header, hmac, verifyHexHmac } from '../signatures';
import { arr, authorName, bool, firstLine, get, int, isObj, obj, str, toMs, type Obj } from '../util';
import { fakeHex, fakeUuid, fullSha, guessDefaultBranch, parseJson, requireObject, sha, type ProviderAdapter, type Sample, type SampleOptions } from './common';

/** Pipeline name of Bitbucket Pipelines runs (statuses from other build tools keep their own name). */
export const PIPELINES_NAME = 'bitbucket-pipelines.yml';

const PR_ACTIONS = ['created', 'updated', 'fulfilled', 'rejected'];

/** Web URL of a repository entity: bitbucket.org/<workspace>/<slug>. */
function repoUrlOf(r: unknown): string | null {
  const o = obj(r);
  const full = str(o.full_name, 300);
  if (full && /^[^/\s]+\/[^/\s]+$/.test(full)) return `https://bitbucket.org/${full}`;
  return str(get(o, 'links', 'html', 'href'));
}

/** Display name of an Account entity (users, teams and app users). */
function accountName(v: unknown): string | null {
  const o = obj(v);
  return str(o.display_name, 200) ?? str(o.nickname, 200) ?? str(o.username, 200);
}

/** Commit author: the linked Bitbucket account, else the raw "Name <email>" from Git. */
function commitAuthor(v: unknown): string | null {
  const o = obj(v);
  return accountName(o.user) ?? authorName(o.raw) ?? accountName(o);
}

function commitOf(c: unknown): CommitRecord | null {
  const o = obj(c);
  const hash = fullSha(o.hash);
  if (!hash) return null;
  const ts = toMs(o.date);
  return { sha: hash, message: firstLine(o.message), author: commitAuthor(o.author), authoredAt: ts, committedAt: ts, url: str(get(o, 'links', 'html', 'href')) };
}

export function bitbucketCiStatus(state: unknown): CiStatus {
  switch (String(state ?? '').toUpperCase()) {
    case 'SUCCESSFUL':
      return 'success';
    case 'FAILED':
      return 'failed';
    case 'STOPPED':
      return 'canceled';
    default:
      return 'running';
  }
}

function normalizePush(p: Obj, now: number): Normalized {
  const repoUrl = repoUrlOf(p.repository);
  if (!repoUrl) return ignoredEvent('repo:push', 'Payload has no repository');
  const out = emptyNormalized('repo:push');
  for (const change of arr(get(p, 'push', 'changes'))) {
    const c = obj(change);
    const ref = isObj(c.new) ? c.new : obj(c.old);
    const name = str(ref.name, 300);
    if (!name) continue;
    const isTag = ref.type === 'tag' || ref.type === 'annotated_tag';
    const deleted = !isObj(c.new) || bool(c.closed) === true;
    let commits = arr(c.commits)
      .map(commitOf)
      .filter((x): x is CommitRecord => x !== null);
    // A branch moved to an existing commit lists no commits: its head is the one to record.
    if (!deleted && !isTag && !commits.length) {
      const head = commitOf(ref.target);
      if (head) commits = [head];
    }
    out.pushes.push({
      repoUrl,
      branch: isTag ? null : name,
      tag: isTag ? name : null,
      // Webhook payloads do not name the repository's main branch.
      defaultBranch: isTag ? null : guessDefaultBranch(name),
      pushedAt: now,
      headSha: deleted ? null : fullSha(get(ref, 'target', 'hash')),
      deleted,
      commits: deleted ? [] : commits,
    });
  }
  return out.pushes.length ? out : ignoredEvent('repo:push', 'Push lists no branch or tag changes');
}

function normalizePullRequest(p: Obj, event: string, now: number): Normalized {
  const pr = obj(p.pullrequest);
  const action = event.split(':')[1] ?? '';
  const repoUrl = repoUrlOf(p.repository) ?? repoUrlOf(get(pr, 'destination', 'repository'));
  const number = int(pr.id);
  if (!repoUrl || number === null) return ignoredEvent(event, 'Payload has no repository or pull request');
  if (!PR_ACTIONS.includes(action)) return ignoredEvent(event, `Pull request event "${action}" is not used`);
  const state = String(pr.state ?? '').toUpperCase();
  const merged = state === 'MERGED' || action === 'fulfilled';
  const declined = !merged && (state === 'DECLINED' || state === 'SUPERSEDED' || action === 'rejected');
  // Bitbucket has no merged_on/closed_on: the last update of a merged or declined pull request is when it happened.
  const closedAt = merged || declined ? (toMs(pr.updated_on) ?? now) : null;
  const out = emptyNormalized(event);
  out.pullRequests.push({
    repoUrl,
    number,
    title: str(pr.title, 300) ?? `#${number}`,
    author: accountName(pr.author),
    url: str(get(pr, 'links', 'html', 'href')),
    state: merged ? 'merged' : declined ? 'closed' : 'open',
    openedAt: toMs(pr.created_on),
    mergedAt: merged ? closedAt : null,
    closedAt,
    firstCommitAt: null,
    // Webhooks carry 12-character hashes; the store expands them once the pushed commit is known.
    mergeSha: merged ? sha(get(pr, 'merge_commit', 'hash')) : null,
    headSha: sha(get(pr, 'source', 'commit', 'hash')),
    headBranch: str(get(pr, 'source', 'branch', 'name'), 300),
    baseBranch: str(get(pr, 'destination', 'branch', 'name'), 300),
    labels: bool(pr.draft) === true ? ['draft'] : [],
    commitCount: null,
  });
  return out;
}

/** Which pipeline and run a commit status belongs to. */
function statusRun(cs: Obj, commit: string): { pipeline: string; runId: string; number: number | null } {
  const name = str(cs.name, 300) ?? str(cs.key, 200) ?? 'build';
  const url = str(cs.url, 2000) ?? '';
  const pipelines = /(?:\/pipelines\/results\/|#!\/results\/)(\d+)/.exec(url) ?? /^Pipeline #(\d+)/i.exec(name);
  if (pipelines) {
    const n = Number(pipelines[1]);
    return { pipeline: PIPELINES_NAME, runId: `pipelines:${n}`, number: n };
  }
  // Other build tools: the status key identifies the build on this commit.
  const key = str(cs.key, 150) ?? name;
  return { pipeline: name.replace(/\s*#\d+\b/g, '').trim() || key, runId: `status:${key}:${commit.slice(0, 12)}`, number: int(/#(\d+)/.exec(name)?.[1]) };
}

function normalizeCommitStatus(p: Obj, event: string): Normalized {
  const cs = obj(p.commit_status);
  const state = String(cs.state ?? 'unknown').toUpperCase();
  const name = `${event}.${state.toLowerCase()}`;
  const repoUrl = repoUrlOf(p.repository) ?? repoUrlOf(cs.repository);
  const commitHref = str(get(cs, 'links', 'commit', 'href'), 1000) ?? '';
  const commit = fullSha(get(cs, 'commit', 'hash')) ?? fullSha(commitHref.split('/').pop());
  if (!repoUrl || !commit) return ignoredEvent(name, 'Payload has no repository or commit');
  if (cs.type !== undefined && cs.type !== 'build') return ignoredEvent(name, `Commit status type "${String(cs.type)}" is not a build`);
  const status = bitbucketCiStatus(state);
  const run = statusRun(cs, commit);
  const created = toMs(cs.created_on) ?? toMs(cs.updated_on) ?? Date.now();
  const updated = toMs(cs.updated_on) ?? created;
  // Pipelines names its statuses "Pipeline #42 for main"; other tools may set refname.
  const branch = str(cs.refname, 300) ?? str(/^Pipeline #\d+ for (.+)$/i.exec(str(cs.name, 300) ?? '')?.[1], 300);
  const out = emptyNormalized(name);
  out.pipelines.push({
    repoUrl,
    pipeline: run.pipeline,
    runId: run.runId,
    attempt: 1,
    number: run.number,
    branch,
    tag: null,
    sha: commit,
    trigger: null,
    status,
    queuedAt: created,
    startedAt: created,
    finishedAt: status === 'running' ? null : updated,
    url: str(cs.url),
    author: accountName(p.actor),
    commitMessage: null,
    prNumber: null,
    defaultBranch: guessDefaultBranch(branch),
    jobs: [],
  });
  return out;
}

function eventFromShape(p: Obj): string {
  if (isObj(p.push)) return 'repo:push';
  if (isObj(p.commit_status)) return 'repo:commit_status_updated';
  if (isObj(p.pullrequest)) return `pullrequest:${String(obj(p.pullrequest).state ?? '').toUpperCase() === 'MERGED' ? 'fulfilled' : 'updated'}`;
  return 'unknown';
}

function sample(opts: SampleOptions): Sample {
  const event = opts.event ?? 'repo:push';
  const t = (offsetMs: number) => new Date(opts.now + offsetMs).toISOString().replace('Z', '+00:00');
  const url = opts.repoUrl;
  const fullName = new URL(url).pathname.replace(/^\/+|\/+$/g, '');
  const [workspace = 'acme', slug = 'checkout'] = fullName.split('/');
  const actor = { type: 'user', display_name: 'Opsvorn Test', nickname: 'opsvorn-test', uuid: `{${fakeUuid('opsvorn-test')}}`, account_id: '000000:opsvorn-test' };
  const repository = { type: 'repository', name: slug, full_name: `${workspace}/${slug}`, uuid: `{${fakeUuid(url)}}`, scm: 'git', is_private: true, links: { html: { href: `https://bitbucket.org/${workspace}/${slug}` } } };
  const head = fakeHex(`${url}:head:${opts.now}`);
  const commit = { type: 'commit', hash: head, date: t(-60_000), message: 'Test commit sent by Opsvorn\n', author: { type: 'author', raw: 'Opsvorn Test <test@opsvorn.invalid>', user: actor }, links: { html: { href: `https://bitbucket.org/${workspace}/${slug}/commits/${head}` } } };
  switch (event) {
    case 'pullrequest:fulfilled':
      return {
        event,
        payload: {
          actor,
          repository,
          pullrequest: {
            type: 'pullrequest',
            id: 4242,
            title: 'Test pull request sent by Opsvorn',
            state: 'MERGED',
            draft: false,
            author: actor,
            source: { branch: { name: 'opsvorn-test' }, commit: { hash: fakeHex(`${url}:pr`).slice(0, 12) }, repository },
            destination: { branch: { name: 'main' }, commit: { hash: fakeHex(`${url}:base`).slice(0, 12) }, repository },
            merge_commit: { hash: head.slice(0, 12) },
            close_source_branch: true,
            closed_by: actor,
            created_on: t(-3 * 3_600_000),
            updated_on: t(-60_000),
            links: { html: { href: `https://bitbucket.org/${workspace}/${slug}/pull-requests/4242` } },
          },
        },
      };
    case 'repo:commit_status_updated':
      return {
        event,
        payload: {
          actor,
          repository,
          commit_status: {
            type: 'build',
            key: fakeHex(`${url}:status`, 32),
            name: 'Pipeline #42 for main',
            description: 'Successful in 4m 40s',
            state: 'SUCCESSFUL',
            refname: 'main',
            url: `https://bitbucket.org/${workspace}/${slug}/pipelines/results/42`,
            created_on: t(-280_000),
            updated_on: t(0),
            commit: { type: 'commit', hash: head },
            links: { commit: { href: `https://api.bitbucket.org/2.0/repositories/${workspace}/${slug}/commit/${head}` } },
          },
        },
      };
    default:
      return {
        event: 'repo:push',
        payload: {
          actor,
          repository,
          push: {
            changes: [
              {
                new: { type: 'branch', name: 'main', target: commit },
                old: { type: 'branch', name: 'main', target: { type: 'commit', hash: fakeHex(`${url}:before`) } },
                created: false,
                forced: false,
                closed: false,
                truncated: false,
                commits: [commit],
              },
            ],
          },
        },
      };
  }
}

export const bitbucket: ProviderAdapter = {
  provider: 'bitbucket',
  sampleEvents: ['repo:push', 'pullrequest:fulfilled', 'repo:commit_status_updated'],
  verify: (req, secret) => verifyHexHmac(header(req.headers, 'x-hub-signature'), secret, req.body, 'sha256='),
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (req, payload) => str(header(req.headers, 'x-event-key'), 100) ?? eventFromShape(obj(payload)),
  deliveryId: (req) => header(req.headers, 'x-request-uuid'),
  normalize(payload, event, req) {
    const p = obj(payload);
    if (event === 'repo:push') return normalizePush(p, req.now);
    if (event === 'repo:commit_status_created' || event === 'repo:commit_status_updated') return normalizeCommitStatus(p, event);
    if (event.startsWith('pullrequest:')) return normalizePullRequest(p, event, req.now);
    return ignoredEvent(event, `Bitbucket event "${event}" is not used by Opsvorn`);
  },
  sign(body, secret, opts) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'Bitbucket-Webhooks/2.0',
      'x-event-key': opts.event,
      'x-request-uuid': opts.deliveryId,
      'x-hook-uuid': fakeUuid('opsvorn-test-hook'),
      'x-attempt-number': '1',
    };
    if (secret) headers['x-hub-signature'] = `sha256=${hmac('sha256', secret, body).toString('hex')}`;
    return headers;
  },
  sample,
};
