// CircleCI outbound webhooks: https://circleci.com/docs/guides/integration/outbound-webhooks/
// "workflow-completed" and "job-completed" events, signed with
// circleci-signature: v1=<hex HMAC-SHA256 of the raw body> (further versions may follow, comma-separated).
import type { CiStatus, DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent, type PipelineRecord } from '../model';
import { header, hmac, reject, safeEqual, VERIFIED, type VerifyResult } from '../signatures';
import { firstLine, get, int, obj, str, toMs, type Obj } from '../util';
import {
  envInName,
  fakeHex,
  fakeUuid,
  fullSha,
  guessDefaultBranch,
  isDeployName,
  parseJson,
  personName,
  requireObject,
  type ProviderAdapter,
  type Sample,
  type SampleOptions,
  type WebhookRequest,
} from './common';

/** Workflow and job statuses (success, failed, error, canceled, unauthorized…) → CI status. */
export function circleciStatus(status: unknown): CiStatus {
  switch (status) {
    case 'success':
      return 'success';
    case 'canceled':
      return 'canceled';
    case 'not_run':
      return 'skipped';
    case 'on_hold':
      return 'blocked';
    case 'running':
    case 'queued':
    case 'not_running':
      return 'running';
    default:
      return 'failed';
  }
}

const deployStatus = (s: CiStatus): DeploymentStatus =>
  s === 'success' ? 'success' : s === 'canceled' || s === 'skipped' ? 'canceled' : s === 'running' || s === 'blocked' ? 'running' : 'failed';

function verify(req: WebhookRequest, secret: string): VerifyResult {
  const value = header(req.headers, 'circleci-signature');
  if (!value) return reject('Missing signature header');
  const given = value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.startsWith('v1='))
    .map((p) => p.slice(3).toLowerCase());
  if (!given.length) return reject('Signature has no v1= entry');
  const expected = hmac('sha256', secret, req.body).toString('hex');
  return given.some((g) => safeEqual(g, expected)) ? VERIFIED : reject('Signature mismatch: check the webhook secret');
}

interface Source {
  repoUrl: string | null;
  sha: string | null;
  branch: string | null;
  tag: string | null;
  message: string | null;
  author: string | null;
  trigger: string | null;
}

/** Repository and commit of a pipeline: `vcs` for GitHub OAuth and Bitbucket projects, `trigger_parameters` for GitLab and GitHub App ones. */
function sourceOf(pipeline: Obj): Source {
  const vcs = obj(pipeline.vcs);
  const tp = obj(pipeline.trigger_parameters);
  const scm = obj(tp.gitlab ?? tp.github_app);
  const git = obj(tp.git);
  const commit = obj(vcs.commit);
  return {
    repoUrl: str(vcs.target_repository_url) ?? str(vcs.origin_repository_url) ?? str(scm.web_url) ?? str(scm.repo_url) ?? str(git.checkout_url) ?? str(git.repo_url),
    sha: fullSha(vcs.revision) ?? fullSha(scm.checkout_sha) ?? fullSha(scm.commit_sha) ?? fullSha(git.checkout_sha),
    branch: str(vcs.branch, 300) ?? str(scm.branch, 300) ?? str(git.branch, 300),
    tag: str(vcs.tag, 300) ?? str(git.tag, 300),
    message: str(commit.subject, 500) ?? str(scm.commit_title, 500),
    author: personName(commit.author) ?? str(scm.commit_author_name, 200) ?? str(scm.user_name, 200) ?? str(scm.user_username, 200),
    trigger: str(get(pipeline, 'trigger', 'type'), 100) ?? str(get(tp, 'circleci', 'trigger_type'), 100),
  };
}

function sample(opts: SampleOptions): Sample {
  const event = opts.event === 'job-completed' ? 'job-completed' : 'workflow-completed';
  const t = (offsetMs: number) => new Date(opts.now + offsetMs).toISOString();
  const url = opts.repoUrl;
  const u = new URL(url);
  const [owner, name] = u.pathname.split('/').filter(Boolean) as [string, string];
  const vcsName = u.hostname.includes('bitbucket') ? 'bitbucket' : 'github';
  const seed = `${url}:circleci:${opts.now}`;
  const number = 1000 + (Math.floor(opts.now / 1000) % 9000);
  const workflowId = fakeUuid(`${seed}:workflow`);
  const workflowUrl = `https://app.circleci.com/pipelines/${vcsName}/${owner}/${name}/${number}/workflows/${workflowId}`;
  const author = { name: 'Opsvorn Test', email: 'test@opsvorn.invalid' };
  const payload: Obj = {
    id: fakeUuid(`${seed}:${event}`),
    type: event,
    happened_at: t(0),
    webhook: { id: fakeUuid('opsvorn-webhook'), name: 'Opsvorn' },
    project: { id: fakeUuid(`${url}:project`), name, slug: `${vcsName === 'github' ? 'gh' : 'bb'}/${owner}/${name}` },
    organization: { id: fakeUuid(`${owner}:org`), name: owner },
    workflow: { id: workflowId, name: 'build-and-deploy', created_at: t(-300_000), stopped_at: t(0), url: workflowUrl, ...(event === 'workflow-completed' ? { status: 'success' } : {}) },
    pipeline: {
      id: fakeUuid(`${seed}:pipeline`),
      number,
      created_at: t(-305_000),
      trigger: { type: 'webhook' },
      vcs: {
        provider_name: vcsName,
        origin_repository_url: url,
        target_repository_url: url,
        revision: fakeHex(`${seed}:head`),
        commit: { subject: 'Test commit sent by Opsvorn', body: '', author, authored_at: t(-400_000), committer: author, committed_at: t(-400_000) },
        branch: 'main',
      },
    },
  };
  if (event === 'job-completed') payload.job = { id: fakeUuid(`${seed}:job`), name: 'deploy-production', number: number * 10 + 3, status: 'success', started_at: t(-120_000), stopped_at: t(0) };
  return { event, payload };
}

export const circleci: ProviderAdapter = {
  provider: 'circleci',
  sampleEvents: ['workflow-completed', 'job-completed'],
  verify,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (req, payload) => header(req.headers, 'circleci-event-type') ?? str(obj(payload).type, 100) ?? 'unknown',
  deliveryId: (_req, payload) => str(obj(payload).id, 200),
  normalize(payload, event, req) {
    if (event === 'ping') return { ...emptyNormalized(event), ping: true };
    if (event !== 'workflow-completed' && event !== 'job-completed') return ignoredEvent(event, `CircleCI "${event}" events are not workflow or job completions`);
    const p = obj(payload);
    const wf = obj(p.workflow);
    const pl = obj(p.pipeline);
    const src = sourceOf(pl);
    const runId = str(wf.id, 200);
    if (!src.repoUrl || !runId) return ignoredEvent(event, 'Payload has no repository or workflow');
    const createdAt = toMs(wf.created_at) ?? toMs(pl.created_at) ?? req.now;
    const happenedAt = toMs(p.happened_at) ?? req.now;
    const base: PipelineRecord = {
      repoUrl: src.repoUrl,
      pipeline: str(wf.name, 300) ?? 'workflow',
      runId,
      attempt: 1,
      number: int(pl.number),
      branch: src.branch,
      tag: src.tag,
      sha: src.sha,
      trigger: src.trigger,
      status: 'running',
      queuedAt: createdAt,
      startedAt: createdAt,
      finishedAt: null,
      url: str(wf.url),
      author: src.author,
      commitMessage: src.message ? firstLine(src.message) : null,
      prNumber: null,
      defaultBranch: src.tag ? null : guessDefaultBranch(src.branch),
      jobs: [],
    };
    const out = emptyNormalized(event);
    if (event === 'workflow-completed') {
      out.pipelines.push({ ...base, status: circleciStatus(wf.status), finishedAt: toMs(wf.stopped_at) ?? happenedAt });
      return out;
    }
    const j = obj(p.job);
    const jobId = str(j.id, 200);
    if (!jobId) return ignoredEvent(event, 'Payload has no job');
    const status = circleciStatus(j.status);
    const name = str(j.name, 300) ?? `job ${jobId}`;
    const number = int(j.number);
    const url = base.url && number !== null ? `${base.url}/jobs/${number}` : base.url;
    const startedAt = toMs(j.started_at);
    const finishedAt = toMs(j.stopped_at) ?? happenedAt;
    out.pipelines.push({
      ...base,
      partial: true,
      jobs: [{ externalId: jobId, name, stage: null, status, queuedAt: null, startedAt, finishedAt, runner: null, url, steps: [], failureReason: status === 'failed' ? str(j.status, 100) : null, allowFailure: false }],
    });
    if (isDeployName(name)) {
      out.deployments.push({
        externalId: `circleci:job:${jobId}`,
        repoUrl: src.repoUrl,
        service: null,
        serviceHints: [str(get(p, 'project', 'name'), 200)].filter((x): x is string => Boolean(x)),
        env: envInName(name),
        envFallback: 'production',
        version: null,
        sha: src.sha,
        ref: src.tag ?? src.branch,
        status: deployStatus(status),
        startedAt,
        finishedAt,
        eventAt: finishedAt,
        url,
        author: src.author,
        description: `${name} in CircleCI workflow ${base.pipeline}${base.number !== null ? ` (pipeline ${base.number})` : ''}`,
        labels: [],
      });
    }
    return out;
  },
  sign(body, secret, opts) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'CircleCI-Webhook/1.0', 'circleci-event-type': opts.event };
    if (secret) headers['circleci-signature'] = `v1=${hmac('sha256', secret, body).toString('hex')}`;
    return headers;
  },
  sample,
};
