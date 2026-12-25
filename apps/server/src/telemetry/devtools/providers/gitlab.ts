// GitLab webhooks: https://docs.gitlab.com/user/project/integrations/webhook_events/
// Authenticated with X-Gitlab-Token (the secret token), or with Standard Webhooks headers when the
// integration's secret is a `whsec_` signing token.
import type { CiStatus, DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent, type CommitRecord, type JobRecord, type Normalized } from '../model';
import { bodyHash, header, isStandardWebhooksSecret, standardSignature, verifyStandardWebhook, verifyToken } from '../signatures';
import { arr, bool, firstLine, get, int, num, obj, str, toMs, type Obj } from '../util';
import { changedFiles, fakeHex, fullSha, parseJson, personName, plainText, requireObject, sha, type ProviderAdapter, type Sample, type SampleOptions } from './common';

const HEADER_EVENTS: Record<string, string> = {
  'Push Hook': 'push',
  'Tag Push Hook': 'tag_push',
  'Merge Request Hook': 'merge_request',
  'Pipeline Hook': 'pipeline',
  'Job Hook': 'build',
  'Deployment Hook': 'deployment',
  'Release Hook': 'release',
  'Feature Flag Hook': 'feature_flag',
};

function projectOf(p: Obj): { url: string | null; defaultBranch: string | null; name: string | null; path: string | null; id: string | null; ciConfig: string | null } {
  const pr = obj(p.project);
  return {
    url: str(pr.web_url) ?? str(get(p, 'repository', 'homepage')),
    defaultBranch: str(pr.default_branch),
    name: str(pr.name, 200),
    path: str(pr.path_with_namespace, 300),
    id: str(pr.id) ?? str(p.project_id),
    ciConfig: str(pr.ci_config_path, 300),
  };
}

export function gitlabCiStatus(s: unknown, job = false): CiStatus {
  switch (s) {
    case 'success':
      return 'success';
    case 'failed':
      return 'failed';
    case 'canceled':
    case 'canceling':
      return 'canceled';
    case 'skipped':
      return 'skipped';
    case 'manual':
      return job ? 'skipped' : 'blocked';
    case 'scheduled':
    case 'waiting_for_resource':
    case 'waiting_for_callback':
      return 'blocked';
    default:
      return 'running';
  }
}

function pipelineName(project: { ciConfig: string | null }, source: string | null): string {
  const base = project.ciConfig || '.gitlab-ci.yml';
  return source === 'parent_pipeline' || source === 'pipeline' ? `${base} (downstream)` : base;
}

function commitOf(c: unknown): CommitRecord | null {
  const o = obj(c);
  const id = fullSha(o.id);
  if (!id) return null;
  const ts = toMs(o.timestamp);
  return { sha: id, message: firstLine(o.title ?? o.message), author: personName(o.author), authoredAt: ts, committedAt: ts, url: str(o.url), files: changedFiles(o) };
}

function normalizePush(p: Obj, kind: 'push' | 'tag_push', now: number): Normalized {
  const project = projectOf(p);
  if (!project.url) return ignoredEvent(kind, 'Payload has no project');
  const ref = str(p.ref, 300) ?? '';
  const isTag = kind === 'tag_push' || ref.startsWith('refs/tags/');
  const name = ref.replace(/^refs\/(heads|tags)\//, '');
  const after = str(p.after, 80) ?? '';
  const out = emptyNormalized(kind);
  out.pushes.push({
    repoUrl: project.url,
    branch: isTag ? null : name || null,
    tag: isTag ? name || null : null,
    defaultBranch: !isTag && project.defaultBranch ? name === project.defaultBranch : null,
    pushedAt: now,
    headSha: fullSha(p.checkout_sha) ?? fullSha(after),
    deleted: /^0+$/.test(after),
    commits: arr(p.commits)
      .map(commitOf)
      .filter((c): c is CommitRecord => c !== null),
  });
  return out;
}

function normalizeMergeRequest(p: Obj): Normalized {
  const a = obj(p.object_attributes);
  const project = projectOf(p);
  const action = str(a.action) ?? 'update';
  const event = `merge_request.${action}`;
  const number = int(a.iid);
  if (!project.url || number === null) return ignoredEvent(event, 'Payload has no project or merge request');
  if (!['open', 'reopen', 'update', 'merge', 'close'].includes(action)) return ignoredEvent(event, `Merge request action "${action}" is not used`);
  const merged = a.state === 'merged' || action === 'merge';
  const mergedAt = merged ? (toMs(a.merged_at) ?? toMs(a.actioned_at) ?? toMs(a.updated_at)) : null;
  const out = emptyNormalized(event);
  out.pullRequests.push({
    repoUrl: project.url,
    number,
    title: str(a.title, 300) ?? `!${number}`,
    // The payload's user is whoever triggered the event; it is the author only when opening.
    author: action === 'open' ? personName(p.user) : null,
    url: str(a.url),
    state: merged ? 'merged' : a.state === 'closed' ? 'closed' : 'open',
    openedAt: toMs(a.created_at),
    mergedAt,
    closedAt: a.state === 'closed' ? (toMs(a.actioned_at) ?? toMs(a.updated_at)) : null,
    firstCommitAt: null,
    mergeSha: merged ? (fullSha(a.squash_commit_sha) ?? fullSha(a.merge_commit_sha) ?? fullSha(get(a, 'last_commit', 'id'))) : null,
    headSha: fullSha(get(a, 'last_commit', 'id')),
    headBranch: str(a.source_branch, 300),
    baseBranch: str(a.target_branch, 300),
    labels: arr(p.labels ?? a.labels)
      .map((l) => str(obj(l).title ?? obj(l).name, 100))
      .filter((l): l is string => l !== null),
    commitCount: null,
  });
  return out;
}

function normalizePipeline(p: Obj): Normalized {
  const a = obj(p.object_attributes);
  const project = projectOf(p);
  const status = gitlabCiStatus(a.status);
  const event = `pipeline.${String(a.status ?? 'unknown')}`;
  const runId = str(a.id);
  if (!project.url || !runId) return ignoredEvent(event, 'Payload has no project or pipeline');
  const isTag = bool(a.tag) === true;
  const ref = str(a.ref, 300);
  const createdAt = toMs(a.created_at) ?? Date.now();
  const queued = num(a.queued_duration);
  const finished = toMs(a.finished_at);
  const terminal = status === 'success' || status === 'failed' || status === 'canceled' || status === 'skipped';
  const jobs: JobRecord[] = arr(p.builds).flatMap((b) => {
    const o = obj(b);
    const id = str(o.id);
    if (!id) return [];
    const jobStatus = gitlabCiStatus(o.status, true);
    return [
      {
        externalId: id,
        name: str(o.name, 300) ?? `job ${id}`,
        stage: str(o.stage, 200),
        status: jobStatus,
        queuedAt: toMs(o.created_at),
        startedAt: toMs(o.started_at),
        finishedAt: toMs(o.finished_at),
        runner: str(get(o, 'runner', 'description'), 200),
        url: `${project.url}/-/jobs/${id}`,
        steps: [],
        failureReason: jobStatus === 'failed' ? str(o.failure_reason, 200) : null,
        allowFailure: bool(o.allow_failure) === true,
      },
    ];
  });
  const out = emptyNormalized(event);
  out.pipelines.push({
    repoUrl: project.url,
    pipeline: pipelineName(project, str(a.source)),
    runId,
    attempt: 1,
    number: int(a.iid),
    branch: isTag ? null : ref,
    tag: isTag ? ref : null,
    sha: fullSha(a.sha),
    trigger: str(a.source, 100),
    status,
    queuedAt: createdAt,
    startedAt: queued !== null && status !== 'blocked' ? createdAt + Math.round(queued * 1000) : null,
    finishedAt: terminal ? finished : null,
    url: str(a.url),
    author: personName(p.user),
    commitMessage: firstLine(get(p, 'commit', 'title') ?? get(p, 'commit', 'message')) || null,
    prNumber: int(get(p, 'merge_request', 'iid')),
    defaultBranch: bool(a.default_branch) ?? (!isTag && ref && project.defaultBranch ? ref === project.defaultBranch : null),
    jobs,
  });
  return out;
}

function normalizeJob(p: Obj): Normalized {
  const project = projectOf(p);
  const status = gitlabCiStatus(p.build_status, true);
  const event = `build.${String(p.build_status ?? 'unknown')}`;
  const runId = str(p.pipeline_id);
  const jobId = str(p.build_id);
  if (!project.url || !runId || !jobId) return ignoredEvent(event, 'Payload has no project, pipeline or job');
  const isTag = bool(p.tag) === true;
  const ref = str(p.ref, 300);
  const out = emptyNormalized(event);
  out.pipelines.push({
    repoUrl: project.url,
    pipeline: pipelineName(project, str(get(p, 'source_pipeline', 'pipeline_id')) ? 'pipeline' : null),
    runId,
    attempt: 1,
    number: null,
    branch: isTag ? null : ref,
    tag: isTag ? ref : null,
    sha: fullSha(p.sha),
    trigger: null,
    status: 'running',
    queuedAt: toMs(p.build_created_at) ?? Date.now(),
    startedAt: null,
    finishedAt: null,
    url: null,
    author: null,
    commitMessage: firstLine(get(p, 'commit', 'message')) || null,
    prNumber: null,
    defaultBranch: !isTag && ref && project.defaultBranch ? ref === project.defaultBranch : null,
    partial: true,
    jobs: [
      {
        externalId: jobId,
        name: str(p.build_name, 300) ?? `job ${jobId}`,
        stage: str(p.build_stage, 200),
        status,
        queuedAt: toMs(p.build_created_at),
        startedAt: toMs(p.build_started_at),
        finishedAt: toMs(p.build_finished_at),
        runner: str(get(p, 'runner', 'description'), 200),
        url: `${project.url}/-/jobs/${jobId}`,
        steps: [],
        failureReason: status === 'failed' ? str(p.build_failure_reason, 200) : null,
        allowFailure: bool(p.build_allow_failure) === true,
      },
    ],
  });
  return out;
}

function deploymentStatus(s: unknown): DeploymentStatus | null {
  switch (s) {
    case 'created':
    case 'blocked':
      return 'pending';
    case 'running':
      return 'running';
    case 'success':
      return 'success';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'canceled';
    default:
      return null;
  }
}

function normalizeDeployment(p: Obj, now: number): Normalized {
  const project = projectOf(p);
  const event = `deployment.${String(p.status ?? 'unknown')}`;
  const status = deploymentStatus(p.status);
  if (!status) return ignoredEvent(event, `Deployment status "${String(p.status)}" is not tracked`);
  const id = str(p.deployment_id);
  if (!id) return ignoredEvent(event, 'Payload has no deployment id');
  const at = toMs(p.status_changed_at) ?? now;
  const terminal = status === 'success' || status === 'failed' || status === 'canceled';
  const commitUrl = str(p.commit_url) ?? '';
  const out = emptyNormalized(event);
  out.deployments.push({
    externalId: `gitlab:deployment:${project.id ?? project.path ?? 'project'}:${id}`,
    repoUrl: project.url,
    service: null,
    serviceHints: [project.name, project.path?.split('/').pop() ?? null].filter((x): x is string => Boolean(x)),
    env: str(p.environment, 200),
    envFallback: str(p.environment_tier, 100),
    version: null,
    sha: fullSha(commitUrl.split('/').pop()) ?? sha(p.short_sha),
    ref: str(p.ref, 300),
    status,
    startedAt: status === 'running' ? at : null,
    finishedAt: terminal ? at : null,
    eventAt: at,
    url: str(p.deployable_url) ?? str(p.environment_external_url),
    author: personName(p.user),
    description: plainText(p.commit_title, 300),
    labels: [],
  });
  return out;
}

function normalizeRelease(p: Obj, now: number): Normalized {
  const project = projectOf(p);
  const action = str(p.action) ?? 'unknown';
  const event = `release.${action}`;
  if (action !== 'create') return ignoredEvent(event, 'Only created releases are recorded');
  const tag = str(p.tag, 200);
  if (!project.url || !tag) return ignoredEvent(event, 'Payload has no project or tag');
  const out = emptyNormalized(event);
  out.releases.push({
    repoUrl: project.url,
    tag,
    name: str(p.name, 300),
    sha: fullSha(get(p, 'commit', 'id')),
    url: str(p.url),
    author: null,
    publishedAt: toMs(p.released_at) ?? toMs(p.created_at) ?? now,
    prerelease: false,
  });
  return out;
}

function normalizeFeatureFlag(p: Obj, req: { headers: Record<string, string | string[] | undefined>; body: Buffer; now: number }): Normalized {
  const project = projectOf(p);
  const a = obj(p.object_attributes);
  const key = str(a.name, 300);
  if (!key) return ignoredEvent('feature_flag', 'Payload has no flag');
  const active = bool(a.active);
  const actor = personName(p.user);
  const action = active === null ? 'updated' : active ? 'enabled' : 'disabled';
  const out = emptyNormalized('feature_flag');
  out.flags.push({
    externalId: header(req.headers, 'idempotency-key') ?? header(req.headers, 'x-gitlab-event-uuid') ?? bodyHash(req.body),
    ts: req.now,
    kind: 'feature_flag',
    project: project.path,
    key,
    name: key,
    env: null,
    serviceHints: [project.name, project.path?.split('/').pop() ?? null].filter((x): x is string => Boolean(x)),
    action,
    summary: `${actor ?? 'Someone'} ${action} ${key}`,
    author: actor,
    url: project.url ? `${project.url}/-/feature_flags` : null,
    enabled: active,
    tags: [],
  });
  return out;
}

function sample(opts: SampleOptions): Sample {
  const event = opts.event ?? 'push';
  const t = (offsetMs: number) => new Date(opts.now + offsetMs).toISOString();
  const url = opts.repoUrl;
  const path = new URL(url).pathname.replace(/^\/+/, '');
  const name = path.split('/').pop() ?? 'project';
  const project = { id: 4242, name, web_url: url, path_with_namespace: path, default_branch: 'main', ci_config_path: null };
  const user = { id: 1, name: 'Opsvorn Test', username: 'opsvorn-test', email: 'test@opsvorn.invalid' };
  const head = fakeHex(`${url}:head:${opts.now}`);
  const commit = { id: head, message: 'Test commit sent by Opsvorn\n', title: 'Test commit sent by Opsvorn', timestamp: t(-60_000), url: `${url}/-/commit/${head}`, author: { name: 'Opsvorn Test', email: 'test@opsvorn.invalid' } };
  switch (event) {
    case 'merge_request':
      return {
        event,
        payload: {
          object_kind: 'merge_request',
          event_type: 'merge_request',
          user,
          project,
          object_attributes: {
            iid: 4242,
            title: 'Test merge request sent by Opsvorn',
            state: 'merged',
            action: 'merge',
            created_at: t(-3 * 3_600_000),
            merged_at: t(-60_000),
            merge_commit_sha: head,
            source_branch: 'opsvorn-test',
            target_branch: 'main',
            url: `${url}/-/merge_requests/4242`,
            last_commit: { id: fakeHex(`${url}:mr`) },
          },
          labels: [],
        },
      };
    case 'pipeline':
      return {
        event,
        payload: {
          object_kind: 'pipeline',
          object_attributes: { id: 9000001, iid: 42, ref: 'main', tag: false, sha: head, source: 'push', status: 'success', created_at: t(-300_000), finished_at: t(0), duration: 280, queued_duration: 10, url: `${url}/-/pipelines/9000001`, default_branch: true },
          user,
          project,
          commit,
          builds: [
            { id: 9100001, stage: 'test', name: 'unit', status: 'success', created_at: t(-300_000), started_at: t(-290_000), finished_at: t(-100_000), allow_failure: false, runner: { description: 'shared-runner' } },
            { id: 9100002, stage: 'build', name: 'image', status: 'success', created_at: t(-300_000), started_at: t(-100_000), finished_at: t(0), allow_failure: false, runner: { description: 'shared-runner' } },
          ],
        },
      };
    case 'deployment':
      return {
        event,
        payload: {
          object_kind: 'deployment',
          status: 'success',
          status_changed_at: t(0),
          deployment_id: 77,
          deployable_url: `${url}/-/jobs/9100003`,
          environment: 'production',
          environment_tier: 'production',
          project,
          short_sha: head.slice(0, 8),
          user,
          commit_url: `${url}/-/commit/${head}`,
          commit_title: 'Test commit sent by Opsvorn',
        },
      };
    default:
      return {
        event: 'push',
        payload: { object_kind: 'push', event_name: 'push', before: fakeHex(`${url}:before`), after: head, ref: 'refs/heads/main', checkout_sha: head, user_name: user.name, user_username: user.username, project, commits: [commit], total_commits_count: 1 },
      };
  }
}

export const gitlab: ProviderAdapter = {
  provider: 'gitlab',
  sampleEvents: ['push', 'merge_request', 'pipeline', 'deployment'],
  verify(req, secret) {
    if (isStandardWebhooksSecret(secret)) return verifyStandardWebhook(req.headers, secret, req.body, req.now);
    return verifyToken(header(req.headers, 'x-gitlab-token'), secret);
  },
  parse: (req) => requireObject(parseJson(req.body)),
  eventName(req, payload) {
    const kind = str(obj(payload).object_kind, 100);
    if (kind) return kind;
    const h = header(req.headers, 'x-gitlab-event');
    return (h && HEADER_EVENTS[h]) ?? h ?? 'unknown';
  },
  deliveryId: (req) => header(req.headers, 'webhook-id') ?? header(req.headers, 'idempotency-key') ?? header(req.headers, 'x-gitlab-event-uuid'),
  normalize(payload, event, req) {
    const p = obj(payload);
    switch (event) {
      case 'push':
      case 'tag_push':
        return normalizePush(p, event, req.now);
      case 'merge_request':
        return normalizeMergeRequest(p);
      case 'pipeline':
        return normalizePipeline(p);
      case 'build':
        return normalizeJob(p);
      case 'deployment':
        return normalizeDeployment(p, req.now);
      case 'release':
        return normalizeRelease(p, req.now);
      case 'feature_flag':
        return normalizeFeatureFlag(p, req);
      default:
        return ignoredEvent(event, `GitLab event "${event}" is not used by Opsvorn`);
    }
  },
  sign(body, secret, opts) {
    const headerName = Object.entries(HEADER_EVENTS).find(([, v]) => v === opts.event)?.[0] ?? 'Push Hook';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'GitLab/opsvorn-test',
      'x-gitlab-event': headerName,
      'x-gitlab-event-uuid': opts.deliveryId,
      'idempotency-key': opts.deliveryId,
      'x-gitlab-instance': 'https://gitlab.example.com',
    };
    if (secret && isStandardWebhooksSecret(secret)) {
      const ts = String(Math.floor(opts.now / 1000));
      headers['webhook-id'] = opts.deliveryId;
      headers['webhook-timestamp'] = ts;
      headers['webhook-signature'] = standardSignature(secret, opts.deliveryId, ts, body);
    } else if (secret) headers['x-gitlab-token'] = secret;
    return headers;
  },
  sample,
};
