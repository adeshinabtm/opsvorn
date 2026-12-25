// Jenkins Notification plugin (https://plugins.jenkins.io/notification/) in JSON format over HTTP:
// one POST per build phase (QUEUED, STARTED, COMPLETED, FINALIZED). The plugin cannot sign
// requests, so the secret token in the webhook URL authenticates the delivery.
import type { CiStatus, DeploymentStatus } from '../../../shared/devtools';
import { badRequest } from '../../../lib/util';
import { emptyNormalized, ignoredEvent, type PipelineRecord } from '../model';
import { VERIFIED } from '../signatures';
import { arr, int, num, obj, str, toMs, type Obj } from '../util';
import {
  envInName,
  fakeHex,
  firstOf,
  fullSha,
  guessDefaultBranch,
  isDeployName,
  nameHint,
  parseJson,
  requireObject,
  type ProviderAdapter,
  type Sample,
  type SampleOptions,
} from './common';

const PHASES = new Set(['QUEUED', 'STARTED', 'COMPLETED', 'FINALIZED']);

/** Build results (SUCCESS, UNSTABLE, FAILURE, NOT_BUILT, ABORTED) → CI status. */
export function jenkinsStatus(result: unknown): CiStatus {
  switch (result) {
    case 'SUCCESS':
      return 'success';
    case 'UNSTABLE':
    case 'FAILURE':
      return 'failed';
    case 'ABORTED':
      return 'canceled';
    case 'NOT_BUILT':
      return 'skipped';
    default:
      return 'running';
  }
}

const deployStatus = (s: CiStatus): DeploymentStatus => (s === 'success' ? 'success' : s === 'failed' ? 'failed' : s === 'running' ? 'running' : 'canceled');

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Job path from the job URL: "job/team/job/checkout/job/main/" → ["team", "checkout", "main"]. */
function jobPath(p: Obj): string[] {
  const segs = (str(p.url, 2000) ?? '').split('/').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === 'job') out.push(decode(segs[++i]!));
  }
  if (!out.length) {
    const name = str(p.name, 300);
    if (name) out.push(name);
  }
  return out;
}

/** "origin/main", "refs/remotes/origin/main" → "main". */
const localBranch = (b: string | null): string | null => (b ? b.replace(/^refs\/remotes\/[^/]+\//, '').replace(/^refs\/heads\//, '').replace(/^origin\//, '') || null : null);

function sample(opts: SampleOptions): Sample {
  const event = opts.event === 'started' ? 'started' : 'completed';
  const url = opts.repoUrl;
  const name = new URL(url).pathname.split('/').filter(Boolean)[1] ?? 'app';
  const number = 100 + (Math.floor(opts.now / 1000) % 9000);
  const started = opts.now - 240_000;
  const duration = 240_000;
  const build = {
    full_url: `https://jenkins.example.com/job/${name}/job/main/${number}/`,
    number,
    queue_id: number * 3,
    timestamp: event === 'started' ? started : started + duration,
    duration: event === 'started' ? 0 : duration,
    phase: event === 'started' ? 'STARTED' : 'COMPLETED',
    ...(event === 'completed' ? { status: 'SUCCESS' } : {}),
    url: `job/${name}/job/main/${number}/`,
    display_name: `#${number}`,
    scm: { url: `${url}.git`, branch: 'origin/main', commit: fakeHex(`${url}:jenkins:${opts.now}`), changes: [], culprits: ['opsvorn-test'] },
    parameters: {},
    log: '',
    notes: '',
    artifacts: {},
  };
  return { event, payload: { name: 'main', display_name: 'main', url: `job/${name}/job/main/`, build } };
}

export const jenkins: ProviderAdapter = {
  provider: 'jenkins',
  sampleEvents: ['completed', 'started'],
  verify: () => VERIFIED,
  parse(req) {
    if (req.body.subarray(0, 64).toString('utf8').trimStart().startsWith('<')) throw badRequest('XML notifications are not supported: set the endpoint Format to JSON');
    return requireObject(parseJson(req.body));
  },
  eventName: (_req, payload) => str(obj(obj(payload).build).phase, 20)?.toLowerCase() ?? 'unknown',
  deliveryId: () => null,
  normalize(payload, event, req) {
    const p = obj(payload);
    const b = obj(p.build);
    const phase = event.toUpperCase();
    if (!PHASES.has(phase)) return ignoredEvent(event, 'Payload has no build phase: use the Notification plugin JSON format');
    const scm = obj(b.scm);
    const params = obj(b.parameters);
    const repoUrl = str(scm.url) ?? firstOf(params, ['GIT_URL', 'REPO_URL', 'REPOSITORY_URL'], 500);
    if (!repoUrl) return ignoredEvent(event, 'The build has no SCM information (scm.url): check out a Git repository in the job');
    const number = int(b.number);
    if (number === null) return ignoredEvent(event, 'The build has no number yet');
    const path = jobPath(p);
    const branch = localBranch(str(scm.branch, 300)) ?? localBranch(firstOf(params, ['BRANCH_NAME', 'GIT_BRANCH', 'BRANCH'], 300));
    // Multibranch jobs end with the branch name: report the pipeline, not one job per branch.
    const names = path.length > 1 && branch && path[path.length - 1] === branch ? path.slice(0, -1) : path;
    const pipeline = names.join('/') || 'job';
    const runKey = `${path.join('/') || pipeline}#${number}`;
    const ts = toMs(b.timestamp) ?? req.now;
    const duration = num(b.duration);
    const done = phase === 'COMPLETED' || phase === 'FINALIZED';
    let status: CiStatus = 'running';
    let startedAt: number | null = phase === 'STARTED' ? ts : null;
    let finishedAt: number | null = null;
    if (done) {
      status = jenkinsStatus(b.status);
      finishedAt = ts;
      startedAt = duration !== null && duration > 0 ? ts - duration : null;
    }
    const sha = fullSha(scm.commit) ?? fullSha(params.GIT_COMMIT);
    const author = str(arr(scm.culprits)[0], 200);
    const url = str(b.full_url);
    const run: PipelineRecord = {
      repoUrl,
      pipeline,
      runId: runKey,
      attempt: 1,
      number,
      branch,
      tag: null,
      sha,
      trigger: null,
      status,
      queuedAt: startedAt ?? ts,
      startedAt,
      finishedAt,
      url,
      author,
      commitMessage: null,
      prNumber: int(params.CHANGE_ID),
      defaultBranch: guessDefaultBranch(branch),
      jobs: [],
    };
    const out = emptyNormalized(event);
    out.pipelines.push(run);
    if (phase !== 'QUEUED' && path.some(isDeployName)) {
      out.deployments.push({
        externalId: `jenkins:${runKey}`,
        repoUrl,
        service: firstOf(params, ['OPSVORN_SERVICE', 'DD_SERVICE', 'SERVICE']),
        serviceHints: path.map(nameHint).filter((x): x is string => Boolean(x)),
        env: firstOf(params, ['OPSVORN_ENV', 'DD_ENV', 'DEPLOY_ENV', 'TARGET_ENV', 'ENVIRONMENT', 'ENV']) ?? envInName(path.join(' ')),
        envFallback: 'production',
        version: firstOf(params, ['OPSVORN_VERSION', 'DD_VERSION', 'VERSION', 'IMAGE_TAG', 'RELEASE_VERSION']),
        sha,
        ref: branch,
        status: deployStatus(status),
        startedAt,
        finishedAt,
        eventAt: finishedAt ?? startedAt ?? ts,
        url,
        author,
        description: `Jenkins ${pipeline} #${number}`,
        labels: [],
      });
    }
    return out;
  },
  sign: () => ({ 'content-type': 'application/json', 'user-agent': 'Jenkins Notification Plugin (opsvorn-test)' }),
  sample,
};
