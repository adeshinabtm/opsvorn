// GitHub webhooks: https://docs.github.com/en/webhooks/webhook-events-and-payloads
// Deliveries are signed with X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>.
import type { CiStatus, CiStep, DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent, type CommitRecord, type JobRecord, type Normalized, type PipelineRecord } from '../model';
import { header, hmac, verifyHexHmac } from '../signatures';
import { arr, bool, firstLine, get, int, isObj, obj, str, toMs, type Obj } from '../util';
import { changedFiles, fakeHex, fullSha, parseJsonOrForm, personName, plainText, requireObject, sha, splitRef, type ProviderAdapter, type Sample, type SampleOptions } from './common';

function repoOf(p: Obj): { url: string | null; defaultBranch: string | null; name: string | null } {
  const r = obj(p.repository);
  return { url: str(r.html_url) ?? str(r.url), defaultBranch: str(r.default_branch) ?? str(r.master_branch), name: str(r.name, 200) };
}

function commitOf(c: unknown): CommitRecord | null {
  const o = obj(c);
  const id = fullSha(o.id);
  if (!id) return null;
  const ts = toMs(o.timestamp);
  return { sha: id, message: firstLine(o.message), author: personName(o.author), authoredAt: ts, committedAt: ts, url: str(o.url), files: changedFiles(o) };
}

/** Workflow run/job status and conclusion → CI status. */
export function githubCiStatus(status: unknown, conclusion: unknown): CiStatus {
  if (status === 'completed') {
    switch (conclusion) {
      case 'success':
        return 'success';
      case 'cancelled':
        return 'canceled';
      case 'skipped':
      case 'neutral':
        return 'skipped';
      case 'action_required':
      case 'stale':
        return 'blocked';
      default:
        return 'failed';
    }
  }
  return status === 'waiting' ? 'blocked' : 'running';
}

function deploymentStatus(state: unknown): DeploymentStatus | null {
  switch (state) {
    case 'pending':
    case 'queued':
    case 'waiting':
      return 'pending';
    case 'in_progress':
      return 'running';
    case 'success':
      return 'success';
    case 'failure':
    case 'error':
      return 'failed';
    default:
      return null;
  }
}

function steps(v: unknown): CiStep[] {
  return arr(v)
    .map((s) => {
      const o = obj(s);
      const name = str(o.name, 300);
      if (!name) return null;
      return { name, number: int(o.number), status: githubCiStatus(o.status, o.conclusion), startedAt: toMs(o.started_at), finishedAt: toMs(o.completed_at) };
    })
    .filter((s): s is CiStep => s !== null)
    .slice(0, 200);
}

function normalizePush(p: Obj, now: number): Normalized {
  const out = emptyNormalized('push');
  const repo = repoOf(p);
  if (!repo.url) return ignoredEvent('push', 'Payload has no repository');
  const { branch, tag } = splitRef(p.ref);
  const pushedAt = toMs(get(p, 'repository', 'pushed_at')) ?? toMs(get(p, 'head_commit', 'timestamp')) ?? now;
  out.pushes.push({
    repoUrl: repo.url,
    branch,
    tag,
    defaultBranch: branch && repo.defaultBranch ? branch === repo.defaultBranch : null,
    pushedAt,
    headSha: fullSha(p.after),
    deleted: bool(p.deleted) === true,
    commits: arr(p.commits)
      .map(commitOf)
      .filter((c): c is CommitRecord => c !== null),
  });
  return out;
}

function normalizePullRequest(p: Obj): Normalized {
  const action = str(p.action);
  const pr = obj(p.pull_request);
  const repo = repoOf(p);
  const event = `pull_request.${action ?? 'unknown'}`;
  if (!repo.url) return ignoredEvent(event, 'Payload has no repository');
  const number = int(pr.number ?? p.number);
  if (number === null) return ignoredEvent(event, 'Payload has no pull request number');
  if (!['opened', 'reopened', 'closed', 'edited', 'labeled', 'unlabeled', 'synchronize', 'ready_for_review'].includes(action ?? '')) {
    return ignoredEvent(event, `Pull request action "${action}" is not used`);
  }
  const merged = bool(pr.merged) === true || Boolean(pr.merged_at);
  const out = emptyNormalized(event);
  out.pullRequests.push({
    repoUrl: repo.url,
    number,
    title: str(pr.title, 300) ?? `#${number}`,
    author: personName(pr.user),
    url: str(pr.html_url),
    state: merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    openedAt: toMs(pr.created_at),
    mergedAt: merged ? toMs(pr.merged_at) : null,
    closedAt: toMs(pr.closed_at),
    firstCommitAt: null,
    mergeSha: merged ? fullSha(pr.merge_commit_sha) : null,
    headSha: fullSha(get(pr, 'head', 'sha')),
    headBranch: str(get(pr, 'head', 'ref'), 300),
    baseBranch: str(get(pr, 'base', 'ref'), 300),
    labels: arr(pr.labels)
      .map((l) => str(obj(l).name, 100))
      .filter((l): l is string => l !== null),
    commitCount: int(pr.commits),
  });
  return out;
}

function normalizeDeployment(p: Obj, event: string, now: number): Normalized {
  const d = obj(p.deployment);
  const s = isObj(p.deployment_status) ? p.deployment_status : null;
  const repo = repoOf(p);
  const id = int(d.id);
  if (id === null) return ignoredEvent(event, 'Payload has no deployment');
  let status: DeploymentStatus | null = 'pending';
  if (s) {
    status = deploymentStatus(s.state);
    if (!status) return ignoredEvent(`${event}.${String(s.state)}`, `Deployment state "${String(s.state)}" is not tracked`);
  }
  const payload = obj(d.payload);
  const ref = str(d.ref, 300);
  const createdAt = toMs(d.created_at) ?? now;
  const statusAt = s ? (toMs(s.created_at) ?? toMs(s.updated_at) ?? now) : createdAt;
  const terminal = status === 'success' || status === 'failed';
  const out = emptyNormalized(s ? `deployment_status.${String(s.state)}` : 'deployment');
  out.deployments.push({
    externalId: `github:deployment:${id}`,
    repoUrl: repo.url,
    service: str(payload.service, 200),
    serviceHints: [repo.name].filter((x): x is string => Boolean(x)),
    env: str(s?.environment, 200) ?? str(d.environment, 200),
    envFallback: bool(d.production_environment) ? 'production' : null,
    version: str(payload.version, 200),
    sha: fullSha(d.sha) ?? sha(d.sha),
    ref,
    status,
    startedAt: createdAt,
    finishedAt: terminal ? statusAt : null,
    eventAt: statusAt,
    url: str(s?.log_url) ?? str(s?.target_url) ?? str(s?.environment_url) ?? null,
    author: personName(d.creator) ?? personName(s?.creator),
    description: plainText(s?.description, 300) ?? plainText(d.description, 300),
    labels: [],
    meta: { task: str(d.task, 100) },
  });
  return out;
}

function normalizeRelease(p: Obj): Normalized {
  const action = str(p.action);
  const r = obj(p.release);
  const repo = repoOf(p);
  const event = `release.${action ?? 'unknown'}`;
  if (action !== 'published') return ignoredEvent(event, 'Only published releases are recorded');
  const tag = str(r.tag_name, 200);
  if (!repo.url || !tag) return ignoredEvent(event, 'Payload has no repository or tag');
  const out = emptyNormalized(event);
  out.releases.push({
    repoUrl: repo.url,
    tag,
    name: str(r.name, 300),
    sha: fullSha(r.target_commitish),
    url: str(r.html_url),
    author: personName(r.author),
    publishedAt: toMs(r.published_at) ?? toMs(r.created_at) ?? Date.now(),
    prerelease: bool(r.prerelease) === true,
  });
  return out;
}

function workflowName(run: Obj): string {
  const name = str(run.name, 300);
  if (name) return name;
  const path = str(run.path, 300);
  return path ? path.replace(/^.*\//, '') : 'workflow';
}

function normalizeWorkflowRun(p: Obj): Normalized {
  const run = obj(p.workflow_run);
  const repo = repoOf(p);
  const action = str(p.action) ?? 'unknown';
  const event = `workflow_run.${action}`;
  const runId = str(run.id);
  if (!repo.url || !runId) return ignoredEvent(event, 'Payload has no repository or run');
  const branch = str(run.head_branch, 300);
  const status = githubCiStatus(run.status, run.conclusion);
  const attempt = int(run.run_attempt) ?? 1;
  const runStartedAt = toMs(run.run_started_at);
  // Re-run attempts keep the original created_at; their own queue starts when the attempt does.
  const queuedAt = (attempt > 1 ? runStartedAt : null) ?? toMs(run.created_at) ?? Date.now();
  const pipeline: PipelineRecord = {
    repoUrl: repo.url,
    pipeline: workflowName(run),
    runId,
    attempt,
    number: int(run.run_number),
    branch,
    tag: null,
    sha: fullSha(run.head_sha),
    trigger: str(run.event, 100),
    status,
    queuedAt,
    startedAt: runStartedAt,
    finishedAt: run.status === 'completed' ? toMs(run.updated_at) : null,
    url: str(run.html_url),
    author: personName(run.triggering_actor) ?? personName(run.actor),
    commitMessage: firstLine(get(run, 'head_commit', 'message')) || str(run.display_title, 200),
    prNumber: int(get(run, 'pull_requests', 0, 'number')),
    defaultBranch: branch && repo.defaultBranch ? branch === repo.defaultBranch : null,
    jobs: [],
  };
  const out = emptyNormalized(event);
  out.pipelines.push(pipeline);
  return out;
}

function normalizeWorkflowJob(p: Obj): Normalized {
  const j = obj(p.workflow_job);
  const repo = repoOf(p);
  const action = str(p.action) ?? 'unknown';
  const event = `workflow_job.${action}`;
  const runId = str(j.run_id);
  const jobId = str(j.id);
  if (!repo.url || !runId || !jobId) return ignoredEvent(event, 'Payload has no repository, run or job');
  const status = githubCiStatus(j.status, j.conclusion);
  const job: JobRecord = {
    externalId: jobId,
    name: str(j.name, 300) ?? `job ${jobId}`,
    stage: null,
    status,
    queuedAt: toMs(j.created_at),
    startedAt: j.status === 'queued' || j.status === 'waiting' ? null : toMs(j.started_at),
    finishedAt: j.status === 'completed' ? toMs(j.completed_at) : null,
    runner: str(j.runner_name, 200),
    url: str(j.html_url),
    steps: steps(j.steps),
    failureReason: status === 'failed' ? (str(j.conclusion, 100) ?? null) : null,
    allowFailure: false,
  };
  const branch = str(j.head_branch, 300);
  const out = emptyNormalized(event);
  out.pipelines.push({
    repoUrl: repo.url,
    pipeline: str(j.workflow_name, 300) ?? 'workflow',
    runId,
    attempt: int(j.run_attempt) ?? 1,
    number: null,
    branch,
    tag: null,
    sha: fullSha(j.head_sha),
    trigger: null,
    status: 'running',
    queuedAt: toMs(j.created_at) ?? Date.now(),
    startedAt: null,
    finishedAt: null,
    url: null,
    author: null,
    commitMessage: null,
    prNumber: null,
    defaultBranch: branch && repo.defaultBranch ? branch === repo.defaultBranch : null,
    jobs: [job],
    partial: true,
  });
  return out;
}

function sample(opts: SampleOptions): Sample {
  const event = opts.event ?? 'push';
  const t = (offsetMs: number) => new Date(opts.now + offsetMs).toISOString();
  const url = opts.repoUrl;
  const [owner, name] = new URL(url).pathname.split('/').filter(Boolean) as [string, string];
  const repository = { id: 1, name, full_name: `${owner}/${name}`, html_url: url, default_branch: 'main', pushed_at: Math.floor(opts.now / 1000) };
  const sender = { login: 'opsvorn-test', type: 'User' };
  const head = fakeHex(`${url}:head:${opts.now}`);
  const commit = { id: head, message: 'Test commit sent by Opsvorn', timestamp: t(-60_000), author: { name: 'Opsvorn Test', email: 'test@opsvorn.invalid', username: 'opsvorn-test' }, url: `${url}/commit/${head}`, distinct: true };
  switch (event) {
    case 'ping':
      return { event, payload: { zen: 'Keep it logically awesome.', hook_id: 1, hook: { type: 'Repository', events: ['*'] }, repository, sender } };
    case 'pull_request':
      return {
        event,
        payload: {
          action: 'closed',
          number: 4242,
          pull_request: {
            number: 4242,
            title: 'Test pull request sent by Opsvorn',
            state: 'closed',
            merged: true,
            html_url: `${url}/pull/4242`,
            user: { login: 'opsvorn-test' },
            created_at: t(-3 * 3_600_000),
            merged_at: t(-60_000),
            closed_at: t(-60_000),
            merge_commit_sha: head,
            head: { ref: 'opsvorn-test', sha: fakeHex(`${url}:pr`) },
            base: { ref: 'main' },
            labels: [],
            commits: 1,
          },
          repository,
          sender,
        },
      };
    case 'deployment_status':
      return {
        event,
        payload: {
          action: 'created',
          deployment_status: { id: 2, state: 'success', environment: 'production', log_url: `${url}/actions`, created_at: t(0), creator: sender },
          deployment: { id: 1, sha: head, ref: 'main', task: 'deploy', environment: 'production', payload: {}, creator: sender, created_at: t(-120_000) },
          repository,
          sender,
        },
      };
    case 'workflow_run':
      return {
        event,
        payload: {
          action: 'completed',
          workflow_run: {
            id: 9000001,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            run_number: 42,
            run_attempt: 1,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            head_branch: 'main',
            head_sha: head,
            created_at: t(-300_000),
            run_started_at: t(-290_000),
            updated_at: t(0),
            html_url: `${url}/actions/runs/9000001`,
            actor: sender,
            head_commit: commit,
            pull_requests: [],
          },
          repository,
          sender,
        },
      };
    default:
      return {
        event: 'push',
        payload: { ref: 'refs/heads/main', before: fakeHex(`${url}:before`), after: head, created: false, deleted: false, forced: false, commits: [commit], head_commit: commit, pusher: { name: 'opsvorn-test' }, repository, sender },
      };
  }
}

export const github: ProviderAdapter = {
  provider: 'github',
  sampleEvents: ['push', 'pull_request', 'deployment_status', 'workflow_run', 'ping'],
  verify: (req, secret) => verifyHexHmac(header(req.headers, 'x-hub-signature-256'), secret, req.body, 'sha256='),
  parse: (req) => requireObject(parseJsonOrForm(req)),
  eventName: (req) => header(req.headers, 'x-github-event') ?? 'unknown',
  deliveryId: (req) => header(req.headers, 'x-github-delivery'),
  normalize(payload, event, req) {
    const p = obj(payload);
    switch (event) {
      case 'ping':
        return { ...emptyNormalized('ping'), ping: true };
      case 'push':
        return normalizePush(p, req.now);
      case 'pull_request':
        return normalizePullRequest(p);
      case 'deployment':
      case 'deployment_status':
        return normalizeDeployment(p, event, req.now);
      case 'release':
        return normalizeRelease(p);
      case 'workflow_run':
        return normalizeWorkflowRun(p);
      case 'workflow_job':
        return normalizeWorkflowJob(p);
      default:
        return ignoredEvent(event, `GitHub event "${event}" is not used by Opsvorn`);
    }
  },
  sign(body, secret, opts) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'GitHub-Hookshot/opsvorn-test',
      'x-github-event': opts.event,
      'x-github-delivery': opts.deliveryId,
    };
    if (secret) {
      headers['x-hub-signature-256'] = `sha256=${hmac('sha256', secret, body).toString('hex')}`;
      headers['x-hub-signature'] = `sha1=${hmac('sha1', secret, body).toString('hex')}`;
    }
    return headers;
  },
  sample,
};
