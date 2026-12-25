// Buildkite pipeline webhooks: https://buildkite.com/docs/apis/webhooks/pipelines
// build.* and job.* events. Authenticated with X-Buildkite-Token (the token itself) or, when the
// notification service uses HMAC signatures, X-Buildkite-Signature: timestamp=<unix>,signature=<hex
// HMAC-SHA256(token, "<timestamp>.<body>")>.
import type { CiStatus, DeploymentStatus } from '../../../shared/devtools';
import { emptyNormalized, ignoredEvent, type JobRecord, type PipelineRecord } from '../model';
import { header, hmac, reject, safeEqual, VERIFIED, verifyToken, type VerifyResult } from '../signatures';
import { bool, firstLine, get, int, obj, str, toMs, type Obj } from '../util';
import {
  envInName,
  fakeHex,
  fakeUuid,
  firstOf,
  fullSha,
  isDeployName,
  parseJson,
  personName,
  requireObject,
  type ProviderAdapter,
  type Sample,
  type SampleOptions,
  type WebhookRequest,
} from './common';

const SIGNATURE_TOLERANCE_S = 300;

/** Build states (scheduled, running, passed, failed, blocked, canceled, skipped, not_run…) → CI status. */
export function buildkiteBuildStatus(state: unknown): CiStatus {
  switch (state) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'failed';
    case 'canceled':
    case 'canceling':
      return 'canceled';
    case 'skipped':
    case 'not_run':
      return 'skipped';
    case 'blocked':
      return 'blocked';
    default:
      return 'running';
  }
}

/** Job states (passed, failed, timed_out, broken, expired, blocked, waiting_failed…) → CI status. */
export function buildkiteJobStatus(state: unknown): CiStatus {
  switch (state) {
    case 'passed':
    case 'unblocked':
      return 'success';
    case 'failed':
    case 'timed_out':
    case 'expired':
      return 'failed';
    case 'canceled':
    case 'canceling':
      return 'canceled';
    case 'skipped':
    case 'broken':
    case 'waiting_failed':
      return 'skipped';
    case 'blocked':
    case 'blocked_failed':
      return 'blocked';
    default:
      return 'running';
  }
}

const TERMINAL = new Set<CiStatus>(['success', 'failed', 'canceled', 'skipped']);

const deployStatus = (s: CiStatus): DeploymentStatus =>
  s === 'success' ? 'success' : s === 'canceled' || s === 'skipped' ? 'canceled' : s === 'failed' ? 'failed' : 'running';

function verify(req: WebhookRequest, secret: string): VerifyResult {
  const signature = header(req.headers, 'x-buildkite-signature');
  if (signature) {
    const parts = new Map<string, string>();
    for (const kv of signature.split(',')) {
      const i = kv.indexOf('=');
      if (i > 0) parts.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
    const timestamp = parts.get('timestamp');
    const given = parts.get('signature')?.toLowerCase();
    if (!timestamp || !given) return reject('Malformed X-Buildkite-Signature header');
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(req.now / 1000 - ts) > SIGNATURE_TOLERANCE_S) return reject('X-Buildkite-Signature timestamp is more than 5 minutes off');
    const expected = hmac('sha256', secret, Buffer.concat([Buffer.from(`${timestamp}.`), req.body])).toString('hex');
    return safeEqual(given, expected) ? VERIFIED : reject('Signature mismatch: check the webhook token');
  }
  const token = header(req.headers, 'x-buildkite-token');
  if (token) return verifyToken(token, secret);
  return reject('Missing X-Buildkite-Signature or X-Buildkite-Token header');
}

function pipelineOf(p: Obj, req: WebhookRequest): PipelineRecord | null {
  const b = obj(p.build);
  const pl = obj(p.pipeline);
  const repoUrl = str(pl.repository);
  const runId = str(b.id, 200);
  if (!repoUrl || !runId) return null;
  const branch = str(b.branch, 300);
  const status = buildkiteBuildStatus(b.state);
  const defaultBranch = str(pl.default_branch, 300);
  return {
    repoUrl,
    pipeline: str(pl.name, 300) ?? str(pl.slug, 300) ?? 'pipeline',
    runId,
    attempt: 1,
    number: int(b.number),
    branch,
    tag: str(b.tag, 300),
    sha: fullSha(b.commit),
    trigger: str(b.source, 100),
    status,
    queuedAt: toMs(b.created_at) ?? toMs(b.scheduled_at) ?? req.now,
    startedAt: toMs(b.started_at),
    finishedAt: TERMINAL.has(status) ? (toMs(b.finished_at) ?? req.now) : null,
    url: str(b.web_url),
    author: personName(b.creator) ?? personName(p.sender),
    commitMessage: str(b.message) ? firstLine(b.message) : null,
    prNumber: int(get(b, 'pull_request', 'id')),
    defaultBranch: branch && defaultBranch ? branch === defaultBranch : null,
    jobs: [],
  };
}

function sample(opts: SampleOptions): Sample {
  const event = opts.event === 'job.finished' ? 'job.finished' : 'build.finished';
  const t = (offsetMs: number) => new Date(opts.now + offsetMs).toISOString();
  const url = opts.repoUrl;
  const [owner, name] = new URL(url).pathname.split('/').filter(Boolean) as [string, string];
  const seed = `${url}:buildkite:${opts.now}`;
  const number = 100 + (Math.floor(opts.now / 1000) % 9000);
  const buildUrl = `https://buildkite.com/${owner}/${name}/builds/${number}`;
  const build = {
    id: fakeUuid(`${seed}:build`),
    url: `https://api.buildkite.com/v2/organizations/${owner}/pipelines/${name}/builds/${number}`,
    web_url: buildUrl,
    number,
    state: event === 'build.finished' ? 'passed' : 'running',
    blocked: false,
    message: 'Test commit sent by Opsvorn',
    commit: fakeHex(`${seed}:head`),
    branch: 'main',
    tag: null,
    env: {},
    source: 'webhook',
    creator: { id: fakeUuid('opsvorn-test-user'), name: 'Opsvorn Test', email: 'test@opsvorn.invalid' },
    created_at: t(-300_000),
    scheduled_at: t(-300_000),
    started_at: t(-290_000),
    finished_at: event === 'build.finished' ? t(0) : null,
    meta_data: {},
    pull_request: null,
  };
  const pipeline = { id: fakeUuid(`${url}:pipeline`), name, slug: name, repository: `git@${new URL(url).hostname}:${owner}/${name}.git`, default_branch: 'main', web_url: `https://buildkite.com/${owner}/${name}` };
  const sender = { id: fakeUuid('opsvorn-test-user'), name: 'Opsvorn Test' };
  if (event === 'build.finished') return { event, payload: { event, build, pipeline, sender } };
  const job = {
    id: fakeUuid(`${seed}:job`),
    type: 'script',
    name: ':rocket: Deploy production',
    step_key: 'deploy-production',
    state: 'passed',
    web_url: `${buildUrl}#${fakeUuid(`${seed}:job`)}`,
    soft_failed: false,
    exit_status: 0,
    agent: { name: 'opsvorn-test-agent-1' },
    created_at: t(-200_000),
    scheduled_at: t(-200_000),
    runnable_at: t(-190_000),
    started_at: t(-180_000),
    finished_at: t(-10_000),
    retried: false,
    retries_count: null,
  };
  return { event, payload: { event, build, pipeline, job, sender } };
}

export const buildkite: ProviderAdapter = {
  provider: 'buildkite',
  sampleEvents: ['build.finished', 'job.finished'],
  verify,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (req, payload) => header(req.headers, 'x-buildkite-event') ?? str(obj(payload).event, 100) ?? 'unknown',
  deliveryId: () => null,
  normalize(payload, event, req) {
    if (event === 'ping') return { ...emptyNormalized(event), ping: true };
    const p = obj(payload);
    if (!event.startsWith('build.') && !event.startsWith('job.')) return ignoredEvent(event, `Buildkite "${event}" events are not builds or jobs`);
    const run = pipelineOf(p, req);
    if (!run) return ignoredEvent(event, 'Payload has no pipeline repository or build');
    const out = emptyNormalized(event);
    if (event.startsWith('build.')) {
      out.pipelines.push(run);
      return out;
    }
    const j = obj(p.job);
    const jobId = str(j.id, 200);
    if (!jobId) return ignoredEvent(event, 'Payload has no job');
    const type = str(j.type, 50);
    if (type === 'waiter') return ignoredEvent(event, 'Wait steps are not jobs');
    const status = buildkiteJobStatus(j.state);
    const name = str(j.name, 300) ?? str(j.label, 300) ?? str(j.step_key, 300) ?? `job ${jobId}`;
    const finished = TERMINAL.has(status);
    const startedAt = toMs(j.started_at);
    const finishedAt = finished ? (toMs(j.finished_at) ?? req.now) : null;
    const softFailed = bool(j.soft_failed) === true;
    const exit = int(j.exit_status);
    const job: JobRecord = {
      externalId: jobId,
      name,
      stage: null,
      status,
      queuedAt: toMs(j.runnable_at) ?? toMs(j.scheduled_at) ?? toMs(j.created_at),
      startedAt,
      finishedAt,
      runner: str(get(j, 'agent', 'name'), 200),
      url: str(j.web_url),
      steps: [],
      failureReason: status === 'failed' ? (exit !== null ? `exit status ${exit}` : str(j.state, 100)) : null,
      allowFailure: softFailed,
    };
    out.pipelines.push({ ...run, status: 'running', finishedAt: null, partial: true, jobs: [job] });
    const stepKey = str(j.step_key, 300);
    if (type !== 'manual' && type !== 'trigger' && (isDeployName(name) || isDeployName(stepKey)) && (finished || status === 'running')) {
      const env = obj(get(p, 'build', 'env'));
      const meta = obj(get(p, 'build', 'meta_data'));
      out.deployments.push({
        externalId: `buildkite:job:${jobId}`,
        repoUrl: run.repoUrl,
        service: firstOf(env, ['OPSVORN_SERVICE', 'DD_SERVICE', 'SERVICE']) ?? firstOf(meta, ['service']),
        serviceHints: [str(get(p, 'pipeline', 'slug'), 200)].filter((x): x is string => Boolean(x)),
        env: firstOf(env, ['OPSVORN_ENV', 'DD_ENV', 'DEPLOY_ENV', 'ENVIRONMENT']) ?? firstOf(meta, ['env', 'environment']) ?? envInName(stepKey) ?? envInName(name),
        envFallback: 'production',
        version: firstOf(env, ['OPSVORN_VERSION', 'DD_VERSION', 'VERSION']) ?? firstOf(meta, ['version', 'release-version']),
        sha: run.sha,
        ref: run.tag ?? run.branch,
        status: softFailed && status === 'failed' ? 'failed' : deployStatus(status),
        startedAt,
        finishedAt,
        eventAt: finishedAt ?? startedAt ?? req.now,
        url: job.url,
        author: run.author,
        description: `${name} in Buildkite ${run.pipeline} build #${run.number ?? '?'}`,
        labels: [],
      });
    }
    return out;
  },
  sign(body, secret, opts) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Buildkite-Request', 'x-buildkite-event': opts.event };
    if (secret) {
      const timestamp = String(Math.floor(opts.now / 1000));
      headers['x-buildkite-signature'] = `timestamp=${timestamp},signature=${hmac('sha256', secret, Buffer.concat([Buffer.from(`${timestamp}.`), body])).toString('hex')}`;
    }
    return headers;
  },
  sample,
};
